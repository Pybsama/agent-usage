// The subagent DRILL-DOWN SHEET: the full-screen overlay a timeline bar opens.
//
// WHY IT IS ITS OWN MODULE, and not another 400 lines of `webclient.ts`: the
// same reason `liveview.ts` is (see its header). The entry point is already
// 6800 lines, and everything interesting about this overlay — a focus trap, a
// body scroll lock, document-level key bindings, a staleness guard over an
// in-flight fetch — is invisible in a screenshot and obvious in a key press.
// None of it could be tested while it lived inside the timeline's render
// closure. Here it is one importable surface with one entry (`openAgentSheet`)
// and one exit (`closeAgentSheet`), and happy-dom can drive both.
//
// THE ONE-WAY IMPORT RULE. This module imports NOTHING from `webclient.ts`. The
// five things it needs that only the entry point has — the hash writer, the
// ability to open another agent, the order of the session's agents, their
// effort and their launching prompt rows — come in the way `liveview.ts` gets
// its repaint: injected through a seam (`setAgentSheetHost`), registered from
// the timeline that owns them. One import back would drag the entry point's
// module scope into every test that opens a sheet.
//
// WHERE IT MOUNTS, and why it matters more than it looks. The sheet is a child
// of `#app`, so a ROUTE CHANGE (`app.replaceChildren`) tears the node out by
// itself and the staleness guard below — which asks `sheetRoot.isConnected` —
// self-invalidates. `document.body` would have been wrong: nothing on the page
// ever removes a body child, so a response for the session you just left would
// still have a live node to paint into. But the `#app` mount only disposes the
// NODE: the scroll lock, the `inert` attributes and the keydown listener are all
// document-level and survive it, which is why `closeAgentSheet` exists as an
// export and why both teardown paths in `webclient.ts` call it.

import {
  formatDurationMinutes,
  formatRowEffort,
  formatTokens,
  formatUsd,
  modelLabel,
  spanMinutes,
  timelineTimeLabel,
  type RowEffort,
} from "./format";
import { el } from "./liveview";
import { LOCAL_SIGNAL_LAG_MS, WORKING_WINDOW_MS } from "./livestate";
import type { TimelineSpan } from "./store";
import {
  errorText,
  getJSON,
  gutterAgentType,
  LONE_HIGH_SURROGATE_END,
} from "./webshared";

// --- The payload -------------------------------------------------------------

/**
 * Mirrors the `/api/session-agent` envelope (server.ts). `available: false` means
 * only one thing: the agent's transcript is gone. A readable file with no real
 * delegation prompt is `available: true` + `prompt: null` + a `reason`.
 *
 * `reason` is genuinely optional and not just "usually there": one of the three
 * `available: false` paths in `transcripts.ts` (the unresolvable relative key)
 * sets none at all, which is why every reader here goes through
 * `agentReasonText` rather than indexing `AGENT_REASONS` directly.
 */
export interface AgentDetail {
  agentId: string;
  prompt: string | null;
  result: string | null;
  toolCounts: Record<string, number>;
  available: boolean;
  reason?: string;
  promptTruncated: boolean;
  resultTruncated: boolean;
}

// --- The host seam -----------------------------------------------------------

/**
 * What the sheet needs from the page it opened over, injected rather than
 * imported (see the one-way rule in the header).
 *
 * Registered by `renderSessionTimeline`, which is the only thing that knows all
 * five: the session's id, its agents in start order, the module-level open hook,
 * and the prompt-bucket list the launching-row flash keys on. A rebuild
 * re-registers it, so the seam is never stale for longer than the panel is.
 */
export interface AgentSheetHost {
  /** `openAgentHook` — absolute, `null` closes. Drops the 40-row cap by itself. */
  openAgent(agentId: string | null, opts?: { preserveExpanded?: boolean; flash?: boolean }): void;
  /** `pushSessionHash` for this session: entering pushes, moving REPLACES. */
  pushHash(agentId: string | null): void;
  /**
   * Every agent that can be opened, in start order — the J/K traversal set.
   *
   * Deliberately NOT "the rows on screen" (the 40-row cap hides rows without
   * shrinking the session) and NOT "all agents" (the main-loop row has no
   * transcript to open, and a subagent row can carry a null id).
   */
  agentOrder(): string[];
  /** This agent's reasoning effort, or `known: false` while extras are pending. */
  effortFor(agentId: string): RowEffort;
  /** Flash the prompt row this agent was LAUNCHED from (start-of-span ownership). */
  flashPrompt(startIso: string): void;
}

let host: AgentSheetHost | null = null;
export function setAgentSheetHost(h: AgentSheetHost | null): void {
  host = h;
}

// --- Response cache (moved here with the content it feeds) -------------------

/**
 * `/api/session-agent` responses, keyed `<sessionId>:<agentId>` — an agent id is
 * NOT unique on its own (4 real ids recur across sessions). Module-scope so
 * re-opening a bar (or coming back to the page) is instant; it is a pure
 * response cache, and the transcript it mirrors is immutable history.
 */
const agentDetailCache = new Map<string, AgentDetail>();
/**
 * Most agent details kept. A long browsing session across many drill-downs
 * would otherwise grow the map without bound, and each entry holds up to 200k
 * chars of prose. FIFO on Map insertion order — recency of USE is not tracked,
 * because a re-read costs one small file read.
 */
const AGENT_CACHE_MAX = 100;

/**
 * Requests already out for a `<sessionId>:<agentId>` key. Opening a sheet,
 * closing it and opening it again (or J-ing past an agent and back) must not
 * fire the same fetch twice — the cache only fills once a response lands, so it
 * cannot dedup the window in between.
 */
const agentDetailInFlight = new Map<string, Promise<AgentDetail>>();

/**
 * Cache a response only if it is FINAL. `available: false` is a transient
 * file-level failure as often as not, and `result === null` usually just means
 * the agent is still running — caching either would make a "no report" answer
 * permanent for the rest of the page's life.
 */
function cacheAgentDetail(key: string, d: AgentDetail): void {
  if (!d.available || d.result === null) return;
  agentDetailCache.set(key, d);
  while (agentDetailCache.size > AGENT_CACHE_MAX) {
    const oldest = agentDetailCache.keys().next();
    if (oldest.done) break;
    agentDetailCache.delete(oldest.value);
  }
}

/**
 * Responses the cache policy declined to KEEP (a still-running agent, an
 * unreadable file — see `cacheAgentDetail`), held only for as long as the page
 * is showing that session.
 *
 * A PAINT BUFFER, NOT A CACHE, and the distinction is the whole point: these are
 * exactly the answers that can change under us. Re-opening such an agent paints
 * this instantly so the sheet never flashes a skeleton over an answer it already
 * has — and then refetches anyway, because the agent may have finished since.
 * Consulting it INSTEAD of fetching pinned "Still running — no final report yet"
 * for the life of the page, however long ago the agent actually filed its
 * report. See `loadDetail`, which is the only reader.
 */
let uncachedDetailsFor: string | null = null;
let uncachedDetails = new Map<string, AgentDetail>();

/** That map for `sessionId`, dropping another session's on the way. */
function uncachedDetailsOf(sessionId: string): Map<string, AgentDetail> {
  if (uncachedDetailsFor !== sessionId) {
    uncachedDetailsFor = sessionId;
    uncachedDetails = new Map();
  }
  return uncachedDetails;
}

// --- Content constants (moved verbatim with the blocks they govern) ----------

/**
 * How much of an agent's PROMPT and REPORT show before "show more".
 *
 * The prompt is clamped hard and the report is not, which is the opposite of
 * what the first version did. A delegation prompt is boilerplate you wrote —
 * rubric, safety rules, file lists, often 3000 chars of it — and burying the
 * report under a screenful of it means the one thing you opened the bar to read
 * (what the agent came back with) starts below the fold every time.
 */
const AGENT_PROMPT_CLAMP = 320;
const AGENT_RESULT_CLAMP = 2000;

/** Why a `/api/session-agent` response has no prompt, in the user's words. */
const AGENT_REASONS: Record<string, string> = {
  "file-missing": "This agent's transcript is no longer on disk.",
  // ONLY this one means "pre-warmed": it is the agent's own file, read in full,
  // with no task in it. The two below are the file failing us, not the agent
  // having done nothing — several of them are long, expensive agents.
  "no-prompt-in-agent-file":
    "This agent was pre-warmed and never given a task — no prompt was recorded.",
  "no-agent-lines-in-transcript":
    "This agent's lines are no longer present in the session transcript — prompt unavailable.",
  "file-too-large":
    "The transcript this agent's messages came from is too large to read on demand.",
};

/** Own-property lookup (server-supplied key), with a generic fallback. */
function agentReasonText(reason: string | undefined): string {
  return reason && Object.hasOwn(AGENT_REASONS, reason)
    ? AGENT_REASONS[reason]!
    : "No prompt recorded for this agent.";
}

/**
 * How recently an agent's last recorded message must be for "it may still be
 * running" to be the honest reading of a missing report.
 *
 * `result === null` on its own does NOT mean running — roughly 2% of agents
 * finish having written no final report at all (`transcripts.ts`), and telling
 * their reader to wait for one is a lie that never resolves. The only evidence
 * this payload carries is the span's own end, so the window is built from the
 * two lags that sit between "the agent wrote a line" and "this page could see
 * it": the ingest loop runs at `serve --interval 1` (`LOCAL_SIGNAL_LAG_MS` is
 * that minute plus margin) and a working turn advances well inside
 * `WORKING_WINDOW_MS`. Inside the sum, silence is indistinguishable from lag and
 * the sheet says "still running"; outside it, the agent has stopped and the
 * sheet says the report is simply absent.
 */
const AGENT_MAYBE_RUNNING_MS = WORKING_WINDOW_MS + LOCAL_SIGNAL_LAG_MS;

function maybeStillRunning(s: TimelineSpan): boolean {
  const end = Date.parse(s.endIso);
  return Number.isFinite(end) && Date.now() - end < AGENT_MAYBE_RUNNING_MS;
}

// --- Blocks ------------------------------------------------------------------

/**
 * A `pre-wrap` block of untrusted transcript prose under a small caption,
 * clamped to `clamp` chars with a "show more" that toggles the caller's state.
 *
 * `expanded`/`onToggle` are optional: a short block (or one the caller wants
 * whole) passes neither and gets no button.
 */
function agentTextBlock(
  label: string,
  text: string,
  opts: { clamp?: number; expanded?: boolean; onToggle?: () => void; cut?: boolean } = {},
): HTMLElement {
  const box = el("div", { class: "agent-block" });
  const clamp = opts.clamp ?? Infinity;
  const long = text.length > clamp;
  const shown =
    long && !opts.expanded
      ? text.slice(0, clamp).replace(LONE_HIGH_SURROGATE_END, "") + "…"
      : text;
  const head = el("div", { class: "agent-block-label" }, label);
  // How much is hidden, in the caption — "show more" alone doesn't say whether
  // it is two more lines or forty.
  if (long && !opts.expanded)
    head.append(
      el("span", { class: "agent-block-more" }, `${(text.length - clamp).toLocaleString()} more chars`),
    );
  box.append(head);
  // Text node only (el() appends strings as text) — transcript prose is
  // untrusted and never touches innerHTML.
  box.append(el("div", { class: "prompt-body" }, shown));
  // The 100k-char server cap is only worth mentioning once the whole (capped)
  // text is actually on screen — under the clamp it says nothing.
  if (opts.cut && (!long || opts.expanded))
    box.append(el("div", { class: "muted prompt-cut" }, "cut at 100k chars"));
  if (long && opts.onToggle) {
    const btn = el("button", { class: "show-more" }, opts.expanded ? "show less" : "show more");
    btn.dataset.block = label.toLowerCase();
    btn.onclick = opts.onToggle;
    box.append(btn);
  }
  return box;
}

/** Whether that block's result/prompt is showing past its clamp. */
let agentResultExpanded = false;
let agentPromptExpanded = false;

/**
 * The sheet's BODY for one agent: its report, its delegation prompt, and the
 * five empty states.
 *
 * EMPTY-STATE PRECEDENCE — 5 → 1 → 2 → 3 → 4, first match wins. Rows 4 and 5
 * are about the step list and arrive with `?steps=1` in a later PR; they are
 * checked ABOVE row 1 when they do, which is why this function's first test is
 * row 1 rather than "the first test". The three implemented here:
 *
 *  1. No prompt AND no report, whatever the cause (`available: false` included)
 *     → the `AGENT_REASONS` line IS the body. That copy is the one place in this
 *     payload that says honestly why there is nothing, so with nothing else on
 *     screen it gets to be the whole answer instead of a footnote under two
 *     other "nothing here" lines.
 *  2. A `reason` set but a report present → the report renders normally and the
 *     reason is scoped to the PROMPT block alone. Never the body: the
 *     `no-prompt-in-agent-file` copy ("pre-warmed and never given a task") is
 *     falsified by the report sitting above it.
 *  3. Genuinely still running → its own line. See `maybeStillRunning` for why
 *     `result === null` is not that predicate.
 */
function renderSheetBody(
  s: TimelineSpan,
  d: AgentDetail | null,
  error: unknown,
  onToggle: (which: "prompt" | "result") => void,
): HTMLElement {
  const box = el("div", { class: "agent-detail" });

  if (error !== null) {
    box.append(el("div", { class: "warn" }, `Error: ${errorText(error)}`));
    return box;
  }
  if (!d) {
    box.append(el("div", { class: "muted" }, "Loading prompt…"));
    return box;
  }

  const tools = Object.entries(d.toolCounts ?? {}).sort((x, y) => y[1] - x[1]);
  if (tools.length) {
    const row = el("div", { class: "agent-tools" });
    for (const [name, n] of tools) row.append(el("span", { class: "pill" }, `${name} ×${n}`));
    box.append(row);
  }

  // ROW 1. The tool histogram above still stands (it is a fact about the run,
  // read from the parent's transcript, and survives the agent's own file being
  // gone) — but nothing else is said, so the reason is not competing with a
  // "no final report" line for the reader's attention.
  if (!d.prompt && !d.result) {
    box.append(el("div", { class: "agent-empty" }, agentReasonText(d.reason)));
    return box;
  }

  // Result FIRST: it is the answer, the prompt is the question you already
  // asked. (The blocks were the other way round in v1, which put a 3000-char
  // rubric between the click and the finding.)
  if (d.result) {
    box.append(
      agentTextBlock("Result", d.result, {
        clamp: AGENT_RESULT_CLAMP,
        expanded: agentResultExpanded,
        onToggle: () => onToggle("result"),
        cut: d.resultTruncated,
      }),
    );
  } else if (d.available) {
    // ROW 3, or the ~2% that simply never wrote one.
    box.append(
      el(
        "div",
        // `.agent-empty` alone: an `.agent-empty-running` rode along here with no
        // rule anywhere in the stylesheet to give it a look of its own, and a
        // class that styles nothing is a claim that the two empty states differ
        // when they do not. Both are the same sentence in the same place.
        { class: "agent-empty" },
        maybeStillRunning(s)
          ? "Still running — no final report yet."
          : "No final report recorded (async agents sometimes have none).",
      ),
    );
  }

  if (d.prompt) {
    box.append(
      agentTextBlock("Prompt", d.prompt, {
        clamp: AGENT_PROMPT_CLAMP,
        expanded: agentPromptExpanded,
        onToggle: () => onToggle("prompt"),
        cut: d.promptTruncated,
      }),
    );
  } else {
    // ROW 2. Inside a labelled Prompt block, so the sentence is visibly ABOUT
    // the prompt and not about the agent.
    const block = el("div", { class: "agent-block" });
    block.append(el("div", { class: "agent-block-label" }, "Prompt"));
    block.append(el("div", { class: "agent-empty" }, agentReasonText(d.reason)));
    box.append(block);
  }
  return box;
}

// --- The sheet itself --------------------------------------------------------

/**
 * `<sessionId>:<agentId>` of the agent on screen, or null when closed.
 *
 * BOTH halves of the staleness guard live on this pair, and both are
 * load-bearing. The id half alone would let a slow response for session A paint
 * into a sheet the reader has since opened over session B (4 real agent ids
 * recur across sessions). The node half alone would not survive a rebuild:
 * before this module existed the guard hung off a per-render slot node that a
 * resize destroyed, and it only self-healed because the rebuild re-issued the
 * open. It cannot self-heal here — the REBUILD RULE below says a rebuild does
 * nothing to an open sheet — so a guard that went stale on resize would strand
 * a cold-opened agent on its skeleton forever. That is the exact deep-link +
 * extras race, and it is what acceptance test 6 drives.
 */
let sheetOpenKey: string | null = null;
let sheetRoot: HTMLElement | null = null;
let sheetScrim: HTMLElement | null = null;
let sheetBody: HTMLElement | null = null;
let sheetSpan: TimelineSpan | null = null;
/**
 * The key `sheetBody` was last painted FOR — what tells a re-paint of the same
 * agent (a "show more") apart from a paint of a different one (a J/K step).
 *
 * They share a node, so `paintBody`'s scroll restore fired for both and the
 * reader arrived at the next agent's report already scrolled to wherever they
 * had been in the previous one's. Only the same-agent case is a restore; the
 * other is an arrival, and an arrival starts at the top.
 */
let sheetBodyKey: string | null = null;
/** `id` of the sheet's title row — what `aria-labelledby` on the dialog names. */
const SHEET_TITLE_ID = "agent-sheet-title";
/**
 * WHICH BAR TO PUT FOCUS BACK ON, as an id and never as a node reference: a
 * rebuild (a resize, a late extras payload) replaces every bar node in the
 * chart, so a held reference would restore focus into a detached SVG. Re-queried
 * from the document at close time.
 */
let sheetRestoreAgentId: string | null = null;
let sheetKeyHandler: ((e: KeyboardEvent) => void) | null = null;
let sheetInerted: Element[] = [];
let savedBodyOverflow: string | null = null;

/** Everything inside the sheet that can take focus, in document order. */
function sheetFocusables(): HTMLElement[] {
  if (!sheetRoot) return [];
  return [
    ...sheetRoot.querySelectorAll<HTMLElement>(
      'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ];
}

/** Drop every `inert` this module put on. */
function clearInert(): void {
  for (const n of sheetInerted) n.removeAttribute("inert");
  sheetInerted = [];
}

/**
 * Mark everything OUTSIDE the sheet inert, level by level up to `<body>`.
 *
 * `aria-modal` is an announcement, not an enforcement: without this the reader
 * can Tab straight out of the dialog and onto the bars behind the scrim, which
 * are focusable controls by design and stay that way whenever the sheet is
 * closed. `inert` is the modern half of the answer and the keydown handler's Tab
 * cycle is the other — together they hold in browsers that have `inert` and in
 * the ones (and the test DOM) that do not.
 *
 * RE-APPLIED ON EVERY OPEN, including the rebuild rule's early return, and that
 * is the whole reason it clears first: a timeline rebuild REPLACES the chart
 * panel behind the scrim (`replaceChartPanel`), so the node this marked is
 * detached and the fresh one that took its place carries nothing. Every rebuild
 * that happens while the sheet is open re-issues `applyAgent` for the open agent
 * — which is what gets us back here in time.
 */
function applyInert(): void {
  clearInert();
  let cur: Element | null = sheetRoot;
  while (cur && cur.parentElement) {
    const parent: HTMLElement = cur.parentElement;
    for (const sib of [...parent.children]) {
      if (sib === cur || sib === sheetScrim || sib === sheetRoot) continue;
      // Never take over an `inert` somebody else set — it is not ours to clear.
      if (sib.hasAttribute("inert")) continue;
      sib.setAttribute("inert", "");
      sheetInerted.push(sib);
    }
    if (parent === document.body) break;
    cur = parent;
  }
}

/**
 * Put focus back on the bar that opened this, re-queried by id.
 *
 * Walked rather than selected (`[data-agent-bar="…"]`) because an agent id is a
 * server-supplied string and building a selector out of one is how a quote in
 * the data becomes a thrown `SyntaxError`. There are at most 40 bars.
 *
 * FALLS BACK TO THE FIRST BAR when that one is gone. The bar is re-queried and
 * not held precisely because it need not still exist — a rebuild between open
 * and close can drop it (the reader pressed "show all" and the cap came back on
 * a redraw, or the payload no longer carries that agent) — and dropping focus to
 * `<body>` on close means a keyboard reader restarts from the top of the
 * document, which is a worse answer than "the top of the chart you were in".
 */
function focusOriginatingBar(agentId: string): void {
  // An SVG <rect>, not an HTML element. Every browser this page runs in gives
  // `SVGElement` a `focus()`; the guard is for a DOM implementation that does
  // not, where the honest outcome is "focus stays put", not a thrown error.
  const put = (n: Element | null | undefined): boolean => {
    const target = n as Partial<HTMLElement> | null | undefined;
    if (!target || typeof target.focus !== "function") return false;
    target.focus();
    return true;
  };
  for (const n of document.querySelectorAll("[data-agent-bar]")) {
    if (n.getAttribute("data-agent-bar") !== agentId) continue;
    put(n);
    return;
  }
  // Not "any focusable thing on the page": the first BAR of the chart is the
  // one place that keeps the reader where they were, and it is where a rebuild
  // hands focus for the same reason (see `rebuild` in webclient.ts).
  put(document.querySelector("rect.tl-click"));
}

/**
 * Walk to another agent. The set and its order come from the host — see
 * `agentOrder` — and the move REPLACES the hash entry rather than pushing one,
 * so inspecting ten agents still costs one press of Back.
 */
function stepAgent(delta: number): void {
  const current = sheetSpan?.agentId;
  if (!current || !host) return;
  const order = host.agentOrder();
  if (order.length < 2) return;
  const i = order.indexOf(current);
  // The open agent is not in the traversal set at all — a deep link to an agent
  // the payload has since stopped carrying, or a host re-registered from a
  // different timeline. Anchor on the END THE READER IS HEADED FOR: J enters at
  // the first agent, K at the last. Treating a missing index as 0 sent K
  // FORWARDS to the second agent, which is the one thing "previous" cannot mean.
  const raw = i < 0 ? (delta > 0 ? 0 : order.length - 1) : i + delta;
  const next = order[((raw % order.length) + order.length) % order.length]!;
  if (next === current) return;
  // Through the host's `openAgentHook`, not straight into `openAgentSheet`: the
  // target may be a row the 40-row cap left out, and only the timeline can drop
  // the cap. That path rebuilds the chart, which re-applies the CURRENT agent —
  // harmless precisely because of the rebuild rule.
  host.openAgent(next);
  host.pushHash(next);
}

/**
 * A close the READER asked for (Escape, the scrim, the ✕). Goes out through the
 * host so the bar's highlight clears and the URL drops back to the bare session
 * in one move; `closeAgentSheet` is the mechanical half and runs from inside
 * that (`applyAgent(null)`).
 */
function requestClose(): void {
  const was = sheetOpenKey;
  host?.openAgent(null);
  host?.pushHash(null);
  // A page with no timeline hook (nothing registered, or it was reset out from
  // under us) would otherwise leave the overlay up with no way to dismiss it.
  if (sheetOpenKey === was && sheetRoot) closeAgentSheet();
}

/** Install the overlay, the document-level bindings and the scroll lock. */
function mountSheet(): void {
  const mount = document.getElementById("app") ?? document.body;

  sheetScrim = el("div", { class: "agent-scrim" });
  sheetScrim.addEventListener("click", requestClose);

  sheetRoot = el("div", {
    class: "agent-sheet",
    role: "dialog",
    "aria-modal": "true",
    // NAMED BY ITS TITLE ROW, not by a constant "Subagent detail". The name is
    // what a screen reader announces when the dialog takes focus — and J/K
    // change WHICH agent is on screen without ever re-opening the dialog, so a
    // constant name announced "Subagent detail" for every agent walked through.
    // Pointing at the row makes the announcement the agent's own identity
    // (type, skill, model, effort), and it re-announces on every step.
    "aria-labelledby": SHEET_TITLE_ID,
    // Focus lands HERE on open, not on the first button: the reader asked to
    // read something, and starting them on a control means a screen reader
    // announces "Story, button" instead of the dialog they just opened.
    tabindex: "-1",
  });
  sheetBody = el("div", {
    class: "sheet-body",
    // THE SCROLL CONTAINER IS A CONTROL. `overflow-y: auto` alone gives a
    // keyboard reader nothing: Space, PageDown and the arrows scroll whatever
    // has focus, and focus was on the dialog itself, whose own box does not
    // scroll. Chrome only makes a scroller keyboard-reachable on its own when
    // the page has no author focus management at all, which this one very much
    // has. `tabindex="0"` puts it in the sheet's Tab cycle as the first stop
    // after the buttons, and `role="region"` + a name keep it from being
    // announced as an unlabelled group.
    tabindex: "0",
    role: "region",
    "aria-label": "Agent report",
    // Loading → content, and one agent's report → the next one's, are both
    // silent DOM swaps under a dialog that never re-opens. Polite so it waits
    // for a pause rather than cutting off the title announcement above it.
    "aria-live": "polite",
  });

  mount.append(sheetScrim, sheetRoot);

  savedBodyOverflow = document.body.style.overflow;
  document.body.style.overflow = "hidden";

  sheetKeyHandler = (e: KeyboardEvent) => {
    // A sheet whose NODE left the document without going through
    // `closeAgentSheet` (a route that replaced `#app` some other way) leaves
    // this listener, the scroll lock and the `inert` marks behind: the node is
    // gone but nothing document-level is. Until they are cleared a stray `j`
    // would step the departed session's agents and resurrect a sheet into a
    // foreign page, so this both refuses and self-heals rather than waiting for
    // the next `openAgentSheet` to notice.
    if (!sheetRoot?.isConnected) {
      if (sheetRoot) closeAgentSheet({ restoreFocus: false });
      return;
    }
    // A held key would fire dozens of opens a second, each one a fetch.
    if (e.repeat && e.key !== "Tab") return;
    if (e.key === "Escape") {
      e.preventDefault();
      requestClose();
      return;
    }
    if (e.key === "Tab") {
      trapTab(e);
      return;
    }
    // Nothing in the sheet takes typed input today, but the page around it does
    // and this listener is on the document: a `j` typed into a field must be a
    // `j`, not a jump to the next agent.
    const t = e.target as HTMLElement | null;
    const tag = t?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t?.isContentEditable) return;
    // J/K ONLY — the arrows are the reader's, and they scroll the REPORT.
    //
    // They used to walk agents too, `preventDefault`ed on the stated grounds
    // that "ArrowDown would scroll the page behind the scrim". That was false:
    // `body { overflow: hidden }` (set two blocks up) already makes the page
    // behind unscrollable, measured. What the binding actually did was take away
    // the only keyboard way to read a report — 25,700 chars of it on the widest
    // agent here — since the sheet body is the scroll container and Arrow/Page/
    // Space are how a keyboard scrolls one. Vim-style j/k stays because it is
    // the thing this dialog adds; the arrows go back to meaning what they mean
    // everywhere else on the page.
    if (e.key === "j" || e.key === "J") {
      e.preventDefault();
      stepAgent(1);
      return;
    }
    if (e.key === "k" || e.key === "K") {
      e.preventDefault();
      stepAgent(-1);
    }
  };
  document.addEventListener("keydown", sheetKeyHandler);
}

/** The Tab half of the focus trap — see `applyInert`. */
function trapTab(e: KeyboardEvent): void {
  const f = sheetFocusables();
  if (!f.length || !sheetRoot) {
    e.preventDefault();
    sheetRoot?.focus();
    return;
  }
  const first = f[0]!;
  const last = f[f.length - 1]!;
  const active = document.activeElement;
  const inside = active instanceof Node && sheetRoot.contains(active);
  if (e.shiftKey) {
    // The dialog ITSELF (where focus lands on open) counts as the top of the
    // cycle: it sits before every control in the sheet, so backwards from it is
    // the last one — not out of the dialog entirely.
    if (!inside || active === first || active === sheetRoot) {
      e.preventDefault();
      last.focus();
    }
    return;
  }
  if (!inside || active === last) {
    e.preventDefault();
    first.focus();
  }
}

/**
 * Put (or update, or drop) the effort pill on a title row.
 *
 * The effort pill or NO pill — never a wrong one. `/api/session-extras` lands
 * after first paint, so a deep-linked sheet asks before the answer exists, and
 * `known: false` is the honest "not yet" as much as it is "could not read".
 *
 * Idempotent and addressable by class, because it is written from TWO places: at
 * open, and again from `refreshAgentSheetHeader` when the payload lands under an
 * already-open sheet. The rebuild rule keeps a late payload out of the sheet
 * wholesale, which is right for the report and its clamp toggles and wrong for
 * this one pill — a deep-linked sheet is exactly the case that opens BEFORE the
 * effort read finishes, so under the rule alone it was the one sheet that could
 * never show the pill the README promises.
 */
function paintEffortPill(row: HTMLElement, agentId: string | null): void {
  const existing = row.querySelector<HTMLElement>(".sheet-effort");
  const eff = agentId ? host?.effortFor(agentId) : null;
  const label = eff && eff.known ? formatRowEffort(eff) + " effort" : "";
  if (!label) {
    existing?.remove();
    return;
  }
  if (existing) existing.textContent = label;
  else row.append(el("span", { class: "pill sheet-effort" }, label));
}

/**
 * Re-read the open sheet's effort and update its pill. Nothing else — see
 * `paintEffortPill` for why this one field is exempt from the rebuild rule.
 *
 * Called by the session route when `/api/session-extras` lands. A no-op when no
 * sheet is open, when its node has left the document, or when the payload still
 * has nothing to say about this agent.
 */
export function refreshAgentSheetHeader(): void {
  if (!sheetRoot?.isConnected || !sheetSpan) return;
  const row = sheetRoot.querySelector<HTMLElement>(".sheet-title-row");
  if (row) paintEffortPill(row, sheetSpan.agentId);
}

/** One label/value pair of the header's stat strip. */
function stat(k: string, v: string): HTMLElement {
  return el("div", { class: "sheet-stat" }, el("div", { class: "k" }, k), el("div", { class: "v" }, v));
}

/**
 * The header: who this agent is, the numbers this payload can state, and the
 * controls.
 *
 * The strip is deliberately short of what the prototype shows — steps, tool
 * calls and files are counted from the step list, which does not exist yet.
 * What is here comes from the timeline span and needs no second fetch, so a
 * deep-linked sheet has it before the detail lands.
 */
function renderSheetHead(s: TimelineSpan): HTMLElement {
  const head = el("div", { class: "sheet-head" });
  const title = el("div", { class: "sheet-title" });

  // An <h2>, because it is the dialog's heading and the thing `aria-labelledby`
  // names — a <div> named the dialog just as well but left the sheet with no
  // heading at all, so a reader jumping by heading landed nowhere inside it.
  // Every child of the row sets its own size (.agent-type 15px, .pill 11px), and
  // the stylesheet's own `.sheet-title-row` rule holds the h2's margin and
  // weight, so nothing about the look moves.
  const row = el("h2", { class: "sheet-title-row", id: SHEET_TITLE_ID });
  row.append(el("span", { class: "agent-type" }, gutterAgentType(s.agentType)));
  if (s.skill) row.append(el("span", { class: "pill" }, "skill: " + s.skill));
  if (s.workflowId) row.append(el("span", { class: "pill" }, s.workflowId));
  row.append(el("span", { class: "pill" }, modelLabel(s.model)));
  paintEffortPill(row, s.agentId);
  title.append(row);

  const a = Date.parse(s.startIso);
  const b = Date.parse(s.endIso);
  // One duration formatter across the app: the session list said "2 h" where
  // this said "2.0 h" for the same span. "instant" stays a special case — a
  // zero-length agent run is a fact about the run, not a rounded duration.
  const dur = b <= a ? "instant" : formatDurationMinutes(spanMinutes(s.startIso, s.endIso));
  const stats = el("div", { class: "sheet-stats" });
  stats.append(
    stat("messages", s.messages.toLocaleString()),
    stat("duration", dur),
    stat("cost", formatUsd(s.costUSD)),
    stat("tokens", formatTokens(s.totalTokens)),
    stat(
      "clock",
      `${timelineTimeLabel(new Date(a), true)}–${timelineTimeLabel(new Date(b), true)}`,
    ),
  );
  title.append(stats);
  head.append(title);

  const actions = el("div", { class: "sheet-actions" });
  const story = el("button", { class: "sheet-btn on", "aria-pressed": "true" }, "Story");
  // The Log layout is the same steps rendered as one flat list and lands with
  // the step payload; rendered now and disabled so the pair reads as a choice
  // that exists rather than as a control that appeared later. It carries
  // `aria-pressed="false"` and not nothing: a lone `aria-pressed="true"` on
  // Story announced "pressed" with no unpressed partner anywhere, which reads as
  // a toggle that is stuck rather than as one of two layouts.
  const log = el(
    "button",
    { class: "sheet-btn", "aria-pressed": "false", disabled: "", title: "not built yet" },
    "Log",
  );
  // GLYPH BUTTONS NEED NAMES. `title` is a tooltip, not an accessible name for
  // a button that has text content — the content wins, so these announced as
  // "↑", "↓" and "✕", which a screen reader reads as "up arrow" or as nothing
  // at all. `aria-label` overrides the glyph; `title` stays for the pointer.
  const prev = el(
    "button",
    { class: "sheet-btn", "aria-label": "Previous agent", title: "previous agent (K)" },
    "↑",
  );
  prev.addEventListener("click", () => stepAgent(-1));
  const next = el(
    "button",
    { class: "sheet-btn", "aria-label": "Next agent", title: "next agent (J)" },
    "↓",
  );
  next.addEventListener("click", () => stepAgent(1));
  const close = el(
    "button",
    { class: "sheet-btn sheet-x", "aria-label": "Close", title: "close (Esc)" },
    "✕",
  );
  close.addEventListener("click", requestClose);
  actions.append(story, log, prev, next, close);
  head.append(actions);
  return head;
}

/** Paint the body for the agent on screen, keeping where the reader had scrolled. */
function paintBody(d: AgentDetail | null, error: unknown): void {
  const s = sheetSpan;
  if (!sheetBody || !s) return;
  // A "show more" rebuilds this whole block, and without this the reader is
  // thrown back to the top of a report they had scrolled halfway down — the
  // sheet's body is its own scroll container, which the inline panel was not.
  //
  // …but ONLY for the same agent. A J/K step paints a different agent into the
  // same node, and carrying the scroll over dropped the reader 2,000px into the
  // next report — or, when it was shorter, at its very end. A different agent is
  // an arrival, not a return, and an arrival starts at the top.
  const top = sheetBodyKey === sheetOpenKey ? sheetBody.scrollTop : 0;
  sheetBody.replaceChildren(
    renderSheetBody(s, d, error, (which) => {
      if (which === "result") agentResultExpanded = !agentResultExpanded;
      else agentPromptExpanded = !agentPromptExpanded;
      paintBody(d, error);
      // The toggle destroyed the button that was pressed: without this, keyboard
      // focus falls to <body> — outside the dialog — and the reader cannot
      // collapse what they just expanded.
      sheetBody?.querySelector<HTMLElement>(`.show-more[data-block="${which}"]`)?.focus();
    }),
  );
  sheetBody.scrollTop = top;
  sheetBodyKey = sheetOpenKey;
}

/** Fetch (or reuse) this agent's detail and paint it behind the staleness guard. */
function loadDetail(sessionId: string, s: TimelineSpan): void {
  const key = sessionId + ":" + s.agentId;
  const uncached = uncachedDetailsOf(sessionId);
  // ONLY the FINAL cache short-circuits the fetch. It holds answers that cannot
  // change (an available agent with a report — immutable transcript history), so
  // re-asking the server for one would be a request whose answer is known.
  const cached = agentDetailCache.get(key);
  if (cached) {
    paintBody(cached, null);
    return;
  }
  // Everything else REFETCHES on every open, which is what the panel this sheet
  // replaced did. The non-final answer already in hand is painted first so the
  // re-open is instant, but it is a starting picture and not the answer: an
  // agent that was still running when the reader last looked may have filed its
  // report since, and consulting this map instead of the network told them
  // "Still running" for the rest of the page's life. `null` here is the
  // skeleton — never a flash of empty sheet.
  paintBody(uncached.get(key) ?? null, null);

  let req = agentDetailInFlight.get(key);
  if (!req) {
    req = getJSON<AgentDetail>(
      "/api/session-agent?id=" + encodeURIComponent(sessionId) +
        "&agent=" + encodeURIComponent(s.agentId!),
    );
    agentDetailInFlight.set(key, req);
    // Clear the slot on settle whoever else is awaiting it, so a failed fetch
    // can be retried by opening the agent again.
    void req.then(
      () => agentDetailInFlight.delete(key),
      () => agentDetailInFlight.delete(key),
    );
  }
  const stillOurs = () => sheetOpenKey === key && sheetRoot !== null && sheetRoot.isConnected;
  req
    .then((d) => {
      cacheAgentDetail(key, d);
      if (!agentDetailCache.has(key)) uncached.set(key, d);
      if (!stillOurs()) return;
      paintBody(d, null);
    })
    .catch((err) => {
      if (!stillOurs()) return;
      paintBody(null, err);
    });
}

/**
 * Open the sheet on one agent — the whole entry point, called from
 * `webclient.ts`'s `applyAgent`.
 *
 * THE REBUILD RULE. `applyAgent` is re-issued by every timeline rebuild (a
 * resize, a late `/api/session-extras`, a deep link racing that payload) with
 * `preserveExpanded: true, flash: false`, because the chart's nodes are new and
 * everything it paints imperatively has to be re-applied to them. The SHEET is
 * not one of those things — it is not in the timeline's DOM and nothing about it
 * was thrown away — so while it is already open on this agent a rebuild must
 * refresh the bar highlight and STOP. Re-rendering here instead would collapse
 * the clamp toggles, reset the body scroll and, on a cold agent, re-enter the
 * fetch path on every window drag.
 */
export function openAgentSheet(
  sessionId: string,
  s: TimelineSpan,
  opts: { preserveExpanded?: boolean; flash?: boolean } = {},
): void {
  if (s.agentId === null) return;
  const key = sessionId + ":" + s.agentId;
  if (sheetOpenKey === key && sheetRoot !== null && sheetRoot.isConnected) {
    // The one thing a rebuild-driven re-open still has to do: the panel behind
    // the scrim is a NEW node, and the `inert` this put on the old one went with
    // it. Everything else about the sheet is untouched, on purpose.
    applyInert();
    return;
  }

  // A sheet whose node left the document without going through `closeAgentSheet`
  // (a route that replaced `#app` some other way): the node is gone but the
  // scroll lock, the `inert` marks and the key listener are not. Clear them
  // before installing a second set.
  if (sheetRoot !== null && !sheetRoot.isConnected) closeAgentSheet({ restoreFocus: false });

  // Opening an agent starts it collapsed — but a rebuild is not an opening.
  if (!opts.preserveExpanded) {
    agentResultExpanded = false;
    agentPromptExpanded = false;
  }
  sheetOpenKey = key;
  sheetSpan = s;
  sheetRestoreAgentId = s.agentId;

  if (!sheetRoot) mountSheet();
  // After the mount, so the sheet's own node is in the tree to be skipped — and
  // on a switch between agents too, since the chart behind may have been rebuilt
  // to get here (a J step onto a row the 40-row cap was hiding).
  applyInert();
  sheetRoot!.replaceChildren(renderSheetHead(s), sheetBody!);
  sheetRoot!.focus();
  loadDetail(sessionId, s);

  // Bar → prompt: light up the prompt row this agent was LAUNCHED from. It fires
  // at OPEN now rather than when the fetch lands: the reason it used to wait was
  // that the inline panel grew by hundreds of px under the chart when the
  // response arrived, and a flash before that growth pointed at a row about to
  // move. The sheet is an overlay and the page underneath it does not move.
  if (opts.flash !== false) host?.flashPrompt(s.startIso);
}

/**
 * Tear the sheet down — node, scroll lock, `inert` marks, key bindings and the
 * clamp flags.
 *
 * Exported because the `#app` mount only takes care of the NODE. Both teardown
 * paths in `webclient.ts` call it: `resetAgentSelection` (every route change) and
 * `applyAgent(null)` — which is the one that matters, because `renderRoute`'s
 * same-session fast path returns before `resetAgentSelection` ever runs, so
 * browser Back from `#/session/X/agent/Y` to `#/session/X` reaches this ONLY
 * through there.
 *
 * `restoreFocus: false` for the route paths: the bar that opened the sheet is
 * being replaced along with the rest of the page, and there is nothing to go
 * back to. Safe to call when nothing is open.
 */
export function closeAgentSheet(opts: { restoreFocus?: boolean } = {}): void {
  const wasOpen = sheetRoot !== null;
  const restoreId = sheetRestoreAgentId;

  sheetOpenKey = null;
  sheetSpan = null;
  sheetRestoreAgentId = null;
  // The body node goes with the sheet, so the key it was painted for has to go
  // too — left set, the next open of that same agent would "restore" a scroll
  // position belonging to a node that no longer exists.
  sheetBodyKey = null;
  // The clamp toggles are the sheet's state now, and a closed sheet has none:
  // re-opening the same agent must start collapsed, exactly as opening any other
  // one does.
  agentResultExpanded = false;
  agentPromptExpanded = false;

  if (sheetKeyHandler) {
    document.removeEventListener("keydown", sheetKeyHandler);
    sheetKeyHandler = null;
  }
  clearInert();
  if (savedBodyOverflow !== null) {
    document.body.style.overflow = savedBodyOverflow;
    savedBodyOverflow = null;
  }
  sheetScrim?.remove();
  sheetRoot?.remove();
  sheetScrim = null;
  sheetRoot = null;
  sheetBody = null;

  if (wasOpen && opts.restoreFocus !== false && restoreId) focusOriginatingBar(restoreId);
}
