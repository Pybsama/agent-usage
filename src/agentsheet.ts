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
  boundMarkdown,
  chapterTitle,
  fileOpsLabel,
  foldChapters,
  foldPromptChapters,
  formatDurationMinutes,
  formatMillis,
  formatRowEffort,
  formatTokens,
  formatUsd,
  modelLabel,
  parseMarkdown,
  promptChapterTitle,
  railFilePath,
  runChipText,
  RUN_DUR_TITLE,
  spanMinutes,
  summarizeRun,
  timelineTimeLabel,
  type Chapter,
  type ChapterStep,
  type MdSpan,
  type MdTableGrid,
  type PromptWindow,
  type RowEffort,
} from "./format";
import { el } from "./liveview";
import { LOCAL_SIGNAL_LAG_MS, WORKING_WINDOW_MS } from "./livestate";
import { readPref, writePref } from "./pref";
import {
  RIBBON_H,
  RIBBON_H_NARROW,
  RIBBON_LEGEND,
  RIBBON_NARROW_MAX,
  representative,
  ribbonLabel,
  ribbonPlan,
  stepKind,
  stepOffsetLabel,
  TIME_TICK_W,
} from "./ribbon";
import type { TimelineSpan } from "./store";
import type { AgentFileOps, AgentStep } from "./transcripts";
import {
  errorText,
  getJSON,
  gutterAgentType,
  lockBodyScroll,
  LONE_HIGH_SURROGATE_END,
  MAIN_AGENT,
  MAIN_LOOP_LABEL,
  unlockBodyScroll,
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

  // --- the `?steps=1` half (routes.ts merges it field by field) -------------
  //
  // All optional, and every reader here treats "absent" as "no feed" rather than
  // as an error: the same envelope is what the route returns WITHOUT `steps=1`,
  // and a response that lost its feed half must degrade to the sheet this one
  // was before the feed existed, not to a broken one.

  steps?: AgentStep[];
  files?: AgentFileOps[];
  filesPrefix?: string;
  /** Tool results that came back flagged `is_error`. */
  errors?: number;
  /** THINKING BLOCKS, not turns — `AgentSteps.thinkTurns` in transcripts.ts is
   *  the canonical definition. Rendered as one `⋯ thought ×N` pill, never per
   *  step: a thinking block has no content on the wire to put on a row. */
  thinkTurns?: number;
  textOmitted?: true;
  /**
   * The STEPS half's reason, which is NOT `reason`.
   *
   * Kept apart on the wire precisely because one key cannot answer both "why is
   * there no prompt" and "why is there no feed" — a fallback agent whose prompt
   * was recovered from its launching `Task` call carries a real prompt AND
   * `stepsReason: "no-agent-lines-in-transcript"`. Row 5 keys on THIS field and
   * never on `reason`.
   */
  stepsReason?: string;

  // --- MAIN MODE ONLY (`agent=main`) ----------------------------------------
  //
  // A subagent envelope is byte-identical to what it always was and carries NONE
  // of these, so every reader here has to tolerate their absence rather than
  // treating it as a fact.

  /**
   * The main-loop read hit its byte budget partway.
   *
   * A squeezed read always leaves a chronological PREFIX of the session (reading
   * stops at the first line that would overrun the budget, mid-file), so `true`
   * means "what is here is real, and it stops early" — `available` stays true,
   * which is exactly why the client must not read a full-looking feed as whole.
   * A cut that stopped before the first step also carries `stepsReason:
   * "file-too-large"`, since there is nothing to show.
   */
  truncation?: { byBytes: boolean };
  /** Main transcripts on the session's file list that were not there. */
  filesMissing?: number;
  /** …and how many were read through. */
  filesRead?: number;
}

/**
 * One typed prompt of the session, as the main loop's story chapters by it.
 *
 * STRUCTURAL, and deliberately a subset of `webclient.ts`'s own `SessionPrompt`:
 * that type is not exported and this module may not import the entry point
 * anyway (the one-way rule in the header), so the seam names only the fields the
 * sheet renders.
 */
export interface SheetPrompt {
  timestamp: string;
  text: string;
  kind: "prompt" | "command" | "peer";
  /** The sending session's name on `kind: "peer"`. */
  from?: string | null;
  /**
   * `text` is INCOMPLETE — what the server read is not all of it.
   *
   * The same wire field as `webclient.ts`'s `SessionPrompt.truncated`, with the
   * same two causes and no way to tell them apart: the 100k-char cap every
   * prompt text is served under, and the opencode reader's byte budget stopping
   * inside the prompt's own message. So nothing rendering it may name a cause —
   * the Prompts panel says "cut by a read limit", and so does this heading.
   *
   * Carried because the heading's own "N more chars" is a remainder of `text`,
   * and without this the reader is told how much of the prompt the HEADING hid
   * while the wire's larger cut goes unmentioned — the smaller of the two
   * standing in for both.
   */
  truncated?: boolean;
  /** The main loop's last prose before the NEXT prompt. Null on an interrupted
   *  turn, and on a slash command that produced no prose at all. */
  reply?: string | null;
  replyTruncated?: boolean;
  /** Cost of the work that followed. Null/absent when it could not be
   *  attributed — the heading then shows no money at all, never `$0.00`. */
  cost?: { mainUSD: number } | null;
}

// --- The host seam -----------------------------------------------------------

/**
 * What the sheet needs from the page it opened over, injected rather than
 * imported (see the one-way rule in the header).
 *
 * Registered by `renderSessionTimeline`, which is the only thing that knows all
 * six: the session's id, its agents in start order, the module-level open hook,
 * the prompt-bucket list the launching-row flash keys on, and the typed prompts
 * the MAIN LOOP's story is chaptered by. A rebuild re-registers it, so the seam
 * is never stale for longer than the panel is.
 */
export interface AgentSheetHost {
  /** `openAgentHook` — absolute, `null` closes. Drops the 40-row cap by itself. */
  openAgent(agentId: string | null, opts?: { preserveExpanded?: boolean; flash?: boolean }): void;
  /** `pushSessionHash` for this session: entering pushes, moving REPLACES. */
  pushHash(agentId: string | null): void;
  /**
   * Every row that can be opened, in start order — the J/K traversal set.
   *
   * Deliberately NOT "the rows on screen": the 40-row cap hides rows without
   * shrinking the session, and stepping onto a hidden one drops the cap. It also
   * is not `t.agents` — the MAIN LOOP leads the set as `MAIN_AGENT`, and a
   * subagent row carrying a null id has no URL, no fetch and nothing to open.
   */
  agentOrder(): string[];
  /** This row's reasoning effort, or `known: false` while extras are pending.
   *  Takes the SENTINEL for the main loop and maps it back itself. */
  effortFor(agentId: string): RowEffort;
  /** Flash the prompt row this agent was LAUNCHED from (start-of-span ownership). */
  flashPrompt(startIso: string): void;
  /**
   * The session's typed prompts, in order — what the main loop's story is
   * chaptered by.
   *
   * `null` means the list cannot be trusted to chapter anything (the read
   * failed, more than 500 prompts shed the oldest, a byte budget cut it short),
   * and the sheet falls back to the narration fold with a line saying so. A
   * chaptering built over a list missing one prompt does not lose that chapter —
   * it silently merges it into the one before, which is worse than not offering
   * the layer at all.
   */
  sessionPrompts(): readonly SheetPrompt[] | null;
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
 * would otherwise grow the map without bound. FIFO on Map insertion order —
 * recency of USE is not tracked, because a re-read costs one small file read.
 *
 * WAS 100, sized against "each entry holds up to 200k chars of prose" — the
 * prompt and report caps, so ~400 KB per entry and a ~40 MB ceiling. `?steps=1`
 * broke that argument rather than stretching it: an entry now also carries the
 * feed, whose own cap is `STEP_TEXT_BUDGET` (1 MiB of preview CHARS, so ~2 MB
 * more per entry) — six times the ceiling the old number was chosen for, and
 * the comment asserting it would have been the only thing left saying otherwise.
 *
 * 30 puts the worst case back under that same ~40 MB with the feed aboard.
 * Measured 2026-08-04 over a random 250-agent sample on this box, the merged
 * response is 33 KB on average, 105 KB at p99 and 170 KB at its largest — and
 * the largest feed here at all (the 892-step agent) is 271 KB — so 30 entries is
 * about 1 MB in practice and no real browsing session gets near the bound.
 */
const AGENT_CACHE_MAX = 30;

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
 *
 * NOTHING ABOUT THE MAIN LOOP IS EVER FINAL, and the predicate below cannot see
 * it: "available with a report" means immutable history for a SUBAGENT, whose
 * `agent-<id>.jsonl` stops being written when it returns. `agent=main` reads the
 * session's OWN transcript, which for the session you are working in is being
 * appended to while the sheet is open — so a cached answer froze the counts, and
 * every prompt typed after that first open rendered as a chapter with no steps
 * in it. Excluded here, it takes the refetch-on-every-open path a still-running
 * agent takes (`loadDetail`), paint buffer and all.
 */
function cacheAgentDetail(key: string, d: AgentDetail): void {
  if (d.agentId === MAIN_AGENT) return;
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

/**
 * Remember a non-final response, under the SAME bound as the final cache.
 *
 * "It is dropped on a session change" was the whole argument for leaving this
 * one unbounded, and `?steps=1` retired it: entries now carry the feed (271 KB
 * for the 892-step agent), and a J/K walk of a long live session — where
 * `cacheAgentDetail` declines every still-running answer, so EVERY agent lands
 * here — grows it one fat entry per press without ever changing session. The
 * 30-entry reasoning in `AGENT_CACHE_MAX` was about entry size, not about which
 * map the entry sits in, so it applies here unchanged.
 */
function rememberUncached(map: Map<string, AgentDetail>, key: string, d: AgentDetail): void {
  map.set(key, d);
  while (map.size > AGENT_CACHE_MAX) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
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
  // opencode's subagents ARE readable — they are separate sessions in its own
  // database — so this says "not served here", never "not recorded".
  "opencode-agent-not-served":
    "This is an opencode subagent. Its dollars are in the session's totals; its own transcript is not read here yet.",
};

/**
 * The same question about the MAIN LOOP. Its own table because the KEYS OVERLAP
 * and mean different files — `file-missing` is an `agent-<id>.jsonl` above and
 * the session's own transcripts here — so one entry cannot serve both.
 *
 * The keys are the four `agent=main` can emit: `file-missing`, `file-too-large`
 * and `no-transcript` from the route's file-list and budget branches, and
 * `no-main-loop-lines-in-transcript` from a read that succeeded and found
 * nothing the main loop recorded — a Claude transcript holding only delegated
 * agents' lines, or an opencode session whose rows produced no feed step (9 of
 * 78 live opencode sessions).
 */
const MAIN_REASONS: Record<string, string> = {
  "file-missing": "This session's transcript is no longer on disk.",
  // Provider-neutral on purpose: an opencode session has no transcript FILE at
  // all — its budget is spent over rows — and "transcript is too large to read"
  // named a thing that does not exist for it.
  "file-too-large": "This session's history is too large to read on demand.",
  "no-transcript": "No transcript file was found for this session's main loop.",
  // Provider-neutral for the same reason `file-too-large` is: the opencode
  // sessions that reach this key have no transcript FILE and no delegated
  // agent's lines to blame — their history simply holds nothing the main loop
  // recorded. That is the half both corpora share, so it is all this says.
  "no-main-loop-lines-in-transcript":
    "This session's history holds nothing the main loop recorded of its own.",
};

/**
 * Own-property lookup (server-supplied key), with a generic fallback.
 *
 * THE FALLBACK IS HALF THE SURFACE, which is why it branches too: a table edit
 * reaches neither of the two hard-coded sentences here and in `stepsReasonText`,
 * and the likeliest main-loop empty state (a reason key nothing recognises)
 * renders through exactly them.
 *
 * `isMain` is a PARAMETER and not `sheetIsMain`: every caller has the answer in
 * hand, and reading the module global from inside a pure string function made it
 * untestable without opening a sheet first.
 */
function agentReasonText(reason: string | undefined, isMain: boolean): string {
  const table = isMain ? MAIN_REASONS : AGENT_REASONS;
  if (reason && Object.hasOwn(table, reason)) return table[reason]!;
  return isMain
    ? "Nothing was recorded for this session's main loop."
    : "No prompt recorded for this agent.";
}

/**
 * Why a response has no STEPS — the same reason KEYS, in the feed's words.
 *
 * A separate table rather than a reuse of `AGENT_REASONS`, and the duplication
 * is the point: those sentences all end in a claim about the PROMPT ("prompt
 * unavailable"), which is exactly the wrong thing to say under a report that is
 * sitting right there. The server keeps the two reasons apart on the wire
 * (`stepsReason` vs `reason`); saying the same thing twice here would put them
 * back together.
 */
const STEP_REASONS: Record<string, string> = {
  "no-agent-lines-in-transcript":
    "This agent's lines are no longer in the transcript this session recorded — no steps to show.",
  "file-missing": "This agent's transcript is no longer on disk — no steps to show.",
  "file-too-large":
    "The transcript this agent's steps would come from is too large to read on demand.",
  "opencode-agent-not-served": "This is an opencode subagent — its steps are not read here yet.",
};

/** …and the main loop's, on the same argument `MAIN_REASONS` carries. */
const MAIN_STEP_REASONS: Record<string, string> = {
  "file-missing": "This session's transcript is no longer on disk — no steps to show.",
  // Provider-neutral for the reason `MAIN_REASONS`' entry is — the opencode feed
  // emits this key for a byte-squeezed read of a corpus with no transcript file.
  "file-too-large": "This session's history is too large to read on demand — no steps to show.",
  "no-transcript":
    "No transcript file was found for this session's main loop — no steps to show.",
  // Provider-neutral for the reason `MAIN_REASONS`' entry is — and this is the
  // sentence the 9 opencode sessions actually render, since the route mirrors
  // `reason` into `stepsReason` and row 5 wins over row 1.
  "no-main-loop-lines-in-transcript":
    "This session's history holds nothing the main loop recorded of its own — no steps to show.",
};

/** …with `isMain` a parameter for the reason `agentReasonText` takes one. */
function stepsReasonText(reason: string | undefined, isMain: boolean): string {
  const table = isMain ? MAIN_STEP_REASONS : STEP_REASONS;
  if (reason && Object.hasOwn(table, reason)) return table[reason]!;
  return isMain
    ? "No main-loop steps recorded for this session."
    : "No steps recorded for this agent.";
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

// --- Markdown, rendered as NODES ---------------------------------------------

/**
 * Agent prose as a `DocumentFragment` — the only markdown renderer in this app.
 *
 * IT RETURNS NODES, AND IT COULD NOT RETURN A STRING IF IT WANTED TO. Transcript
 * prose is untrusted (see the invariant restated all over this file and
 * webclient.ts) and the prototype's `md()` — which built HTML strings and handed
 * them to innerHTML — was never portable here for that reason. The parse half
 * lives in format.ts and yields plain tokens whose payload is always literal
 * text; this half turns those tokens into elements and TEXT NODES. `<script>` in
 * a report therefore arrives on screen as the eight characters a reader typed,
 * and there is no code path in either half that could make it anything else.
 *
 * BOUNDED (`boundMarkdown`): past `MD_PARSE_MAX` the tail is printed verbatim
 * instead of parsed, so a 100k report cannot become a long parse on the main
 * thread before first paint. Nothing is dropped — the tail is on screen, plain.
 */
export function renderMarkdown(src: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  const { head, tail } = boundMarkdown(src);
  for (const b of parseMarkdown(head)) {
    if (b.t === "hr") {
      frag.append(el("hr", { class: "md-hr" }));
      continue;
    }
    if (b.t === "table" && b.grid) {
      frag.append(renderTable(b.grid));
      continue;
    }
    if (b.t === "pre" || b.t === "table") {
      const pre = el("pre", { class: b.t === "table" ? "md-pre md-pipes" : "md-pre" }, b.v);
      // The fence's info string, as an ATTRIBUTE the stylesheet prints in the
      // corner (`content: attr(data-lang)`). An attribute rather than a node so
      // it cannot be selected into a copy of the code, and CSS `content` renders
      // text — it has no markup to be talked into, same as everything else here.
      if (b.t === "pre" && b.lang) pre.dataset.lang = b.lang;
      frag.append(pre);
      continue;
    }
    if (b.t === "list") {
      const list = el(b.ordered ? "ol" : "ul", { class: "md-list" });
      // The list's OWN first number. An interrupted `1. / prose / 2.` is two
      // lists here, and without this the second one restarted at 1 — two items
      // both labelled 1, which is worse than not parsing the list at all.
      if (b.ordered && b.start !== 1) list.setAttribute("start", String(b.start));
      for (const item of b.items) {
        const li = el("li", {});
        appendSpans(li, item);
        list.append(li);
      }
      frag.append(list);
      continue;
    }
    // #–###### land as h3–h6: the sheet's own <h2> is the dialog's heading, and a
    // report that opens with `# Result` must not outrank the agent's name. The
    // four tags carry four SIZES (see the stylesheet) — every level below ##
    // used to render as the same h5, so a report's whole structure below its
    // top two levels was flat.
    const node = b.t === "h" ? el(MD_HEADING_TAG[b.level], { class: "md-h" }) : el("p", {});
    appendSpans(node, b.spans);
    frag.append(node);
  }
  if (tail) frag.append(el("pre", { class: "md-pre md-tail" }, tail));
  return frag;
}

const MD_HEADING_TAG = { 1: "h3", 2: "h4", 3: "h5", 4: "h6", 5: "h6", 6: "h6" } as const;

/** A column's alignment as a CLASS, never an inline style — see `renderTable`. */
const MD_ALIGN_CLASS = { left: "", center: " md-al-c", right: " md-al-r" } as const;

/**
 * A parsed pipe table as a real `<table>`, wrapped in its own scroller.
 *
 * THE WRAPPER IS LOAD-BEARING, not decoration: the sheet's report card is a
 * fixed-width column with `overflow: hidden` (the same clip that ate a 228-char
 * path — see `.md` in the stylesheet), and a table is the one block here whose
 * min-content width can exceed it without any single long word in it. Scrolling
 * the wrapper keeps the overflow reachable; scrolling the card would move the
 * prose too.
 *
 * CELLS ARE SPAN RUNS, so `appendSpans` renders them and the file's standing
 * invariant carries over unchanged: a cell holding `<script>` arrives as eight
 * characters, because nothing here has a markup path either.
 */
function renderTable(grid: MdTableGrid): HTMLElement {
  const table = el("table", { class: "md-table" });
  const headRow = el("tr", {});
  for (const [i, cell] of grid.head.entries()) {
    const th = el("th", { class: `md-th${MD_ALIGN_CLASS[grid.align[i] ?? "left"]}` });
    appendSpans(th, cell);
    headRow.append(th);
  }
  table.append(el("thead", {}, headRow));
  const body = el("tbody", {});
  for (const cells of grid.rows) {
    const tr = el("tr", {});
    for (const [i, cell] of cells.entries()) {
      const td = el("td", { class: `md-td${MD_ALIGN_CLASS[grid.align[i] ?? "left"]}` });
      appendSpans(td, cell);
      tr.append(td);
    }
    body.append(tr);
  }
  table.append(body);
  return el("div", { class: "md-tablewrap" }, table);
}

/** One block's inline runs, appended in order. Text arrives as text nodes. */
function appendSpans(node: HTMLElement, spans: readonly MdSpan[]): void {
  for (const s of spans) {
    if (s.t === "text") node.append(s.v);
    else if (s.t === "br") node.append(el("br", {}));
    else if (s.t === "code") node.append(el("code", {}, s.v));
    else if (s.t === "strong" || s.t === "em") {
      // RECURSIVE, because bold is a wrapper and not a leaf: `**see `x`**` used
      // to print its own backticks and `**[x](url)**` used to lose the link
      // entirely — both visible on the acceptance agent's own report.
      const wrap = el(s.t === "strong" ? "strong" : "em", {});
      appendSpans(wrap, s.spans);
      node.append(wrap);
    }
    // `href` is safe by CONSTRUCTION, not by inspection here: the parser only
    // ever emits a link token when the source matched `https?://…`, so no other
    // scheme can reach this attribute.
    else node.append(el("a", { href: s.href, target: "_blank", rel: "noopener noreferrer" }, s.v));
  }
}

// --- The layout choice: Story or Log -----------------------------------------

/**
 * Which of the two layouts the sheet renders — the reader's, remembered.
 *
 * A PREFERENCE AND NOT A URL PARAMETER, deliberately. The hash carries WHICH
 * AGENT is open (`#/session/…/agent/…`), because that is what a shared link is
 * about; how you like to read one is about you. Putting the layout in the hash
 * would mean every link anyone sends re-decides the recipient's layout for them,
 * and a reader who prefers the Log would be dropped back into the Story by every
 * link a colleague pastes.
 *
 * STORY WINS EVERY TIE, including a browser that will not keep preferences:
 * `readPref` answers `null` for both "nothing stored" and "storage is blocked"
 * (see pref.ts), so a boot with `localStorage` throwing renders the Story and
 * nothing else about the page notices.
 */
const SHEET_LAYOUT_PREF = "agentSheetLayout";
type SheetLayout = "story" | "log";
let sheetLayout: SheetLayout = readPref(SHEET_LAYOUT_PREF) === "log" ? "log" : "story";

/**
 * Switch layouts: persist, restate the buttons, and repaint the BODY alone.
 *
 * Not `paintDetail`: the header's counts, the error pill and the ribbon are
 * facts about the run and identical in both layouts, and repainting the ribbon
 * would drop the tick the reader had just clicked on their way here.
 */
function pickLayout(next: SheetLayout): void {
  // THE NO-OP HALF of `aria-disabled` (see `paintLayoutButtons`): the buttons
  // stay focusable so their `title` can be read, which means the click and the
  // Enter key still arrive here and this is the thing that has to refuse them.
  // Same predicate the buttons are painted from.
  if (!stepRowsRender(sheetDetail)) return;
  if (next === sheetLayout) return;
  sheetLayout = next;
  writePref(SHEET_LAYOUT_PREF, next);
  const actions = sheetRoot?.querySelector<HTMLElement>(".sheet-actions");
  if (actions) paintLayoutButtons(actions, sheetDetail, sheetError);
  paintBody(sheetDetail, sheetError);
  // An ARRIVAL, not a return — the same rule `paintBody` applies to a J/K step.
  // A scroll position 40 chapters into the Story means nothing in a flat list of
  // 226 rows, and restoring it drops the reader somewhere neither of them chose.
  if (sheetBody) sheetBody.scrollTop = 0;
}

/**
 * Restate the two layout buttons: which is on, and whether either can be used.
 *
 * DEAD WHEN THERE IS NO FEED TO LAY OUT. Both layouts render the same body for
 * an agent whose steps could not be read (there is nothing to lay out either
 * way), and a pair of buttons that visibly do nothing when pressed is worse than
 * a pair that says why. `stepRowsRender` is the same predicate the body and the
 * ribbon branch on, so the three cannot disagree.
 *
 * `aria-disabled`, NOT `disabled`, and the difference is the whole point of the
 * `title`: a `disabled` button is not focusable, so the one sentence saying why
 * the control is dead could be read with a pointer and by no other means. The
 * buttons stay in the Tab cycle, announce as dimmed, and `pickLayout` refuses
 * (see its guard) — so pressing one still does nothing, on purpose.
 *
 * AND THREE REASONS, NOT ONE. "No steps to lay out for this agent" is a claim
 * about the transcript, and it was being made about a response that had not
 * arrived yet (`d === null` at open, every time) and about one that failed on
 * the wire. Neither is evidence about what the agent did.
 */
function paintLayoutButtons(
  actions: HTMLElement,
  d: AgentDetail | null,
  error: unknown = null,
): void {
  const usable = stepRowsRender(d);
  const why =
    error !== null
      ? "couldn't load this agent's feed"
      : d === null
        ? "loading the feed…"
        : "no steps to lay out for this agent";
  for (const btn of actions.querySelectorAll<HTMLButtonElement>(".sheet-btn[data-layout]")) {
    const on = usable && btn.dataset.layout === sheetLayout;
    btn.classList.toggle("on", on);
    // NO PRESSED STATE AT ALL while the pair is dead. `aria-pressed="true"`
    // asserts that this layout is what is on screen, and on a feedless agent
    // neither layout is rendered — the body is the Result/Prompt pair. The
    // attribute comes back with the feed.
    if (usable) btn.setAttribute("aria-pressed", String(on));
    else btn.removeAttribute("aria-pressed");
    if (usable) btn.removeAttribute("aria-disabled");
    else btn.setAttribute("aria-disabled", "true");
    btn.title = usable ? LAYOUT_TITLE[btn.dataset.layout === "log" ? "log" : "story"] : why;
  }
}

const LAYOUT_TITLE: Record<SheetLayout, string> = {
  story: "chapters, with the outline and the rails",
  log: "every step as one filterable list",
};

// --- The STORY: chapters, folded runs, and the two rails ---------------------
//
// The layout the campaign is for. A narration line opens a chapter; the tool
// calls beneath it collapse into ONE chip that says what the run did (how many
// calls, of which tools, how long, how many errors) with a swatch strip
// previewing its texture. Opening a run lists its steps; opening a step fetches
// the call in full. The left rail is the outline, the right rail the run's
// standing facts, and the report card sits above all of it.
//
// The step INDEX contract is untouched from the flat feed this replaces: every
// row still carries `data-step` = its index into `steps[]`, which is the same
// number the ribbon's ticks and `/api/session-agent-step` use. What is new is
// that a step can be inside a COLLAPSED run, so `revealStep` opens the run on
// its way in.

/**
 * The response gave up on step previews partway (`STEP_TEXT_BUDGET`), in the
 * reader's words — ONE sentence, said in both layouts.
 *
 * It used to be two ("previews stop partway" in the Story's heading, "step
 * previews stop partway down" beside the Log's list) for one fact about one
 * response, so switching layouts appeared to change what the server had done.
 * And the Story only said it when the fold produced CHAPTERS, which has nothing
 * to do with whether the previews were cut — a chapterless agent with a starved
 * feed said nothing at all. One string, one condition (`textOmitted`), one
 * place: directly under the report block in both layouts.
 */
const PREVIEWS_CUT = "step previews stop partway down";

/**
 * The MAIN LOOP's two admissions, in the same slot and the same voice as the one
 * above — one line, muted, directly under the head of the feed.
 *
 * `FEED_CUT` is `truncation.byBytes`: the read stopped partway through a file,
 * so what is on screen is a chronological PREFIX of the session and the counts
 * beside it are the prefix's. The note names the last step's clock, and the
 * Story marks every prompt typed after it as not read (`feedCutAt`). It is deliberately NOT a `stepsReason` on
 * the wire — the response stays `available` and ships what it read — so this
 * sentence is the only thing that can say so.
 *
 * `PROMPTS_UNCHAPTERED` is the fallback: `/api/session-prompts` could not give a
 * list worth cutting the story at, so the story is the narration fold every
 * subagent gets. Said out loud because the difference is otherwise invisible —
 * the same feed, chaptered a different way.
 */
const FEED_CUT = "this session's transcript was too large to read whole — the feed stops";
/** What a prompt chapter past the cut says instead of its (absent) work and reply. */
const PROMPT_UNREAD = "not read — the feed stops before this prompt";
/** What the chapter holding the cut's last step says in place of its whole-turn reply. */
const PROMPT_PARTIAL = "partly read — the feed stops inside this turn";
const PROMPTS_UNCHAPTERED =
  "the prompt list is incomplete — showing the main loop's own narration instead of prompt chapters";

/** That sentence as the node both layouts append, or null when it does not apply. */
function previewsCutNote(d: AgentDetail): HTMLElement | null {
  return d.textOmitted === true ? el("div", { class: "muted previews-cut" }, PREVIEWS_CUT) : null;
}

/**
 * …and the byte-squeeze one, decided from the PAYLOAD alone: `truncation` is a
 * main-mode-only field (a subagent envelope has never carried it), so the flag
 * being true is already the statement that this is a main-loop response. Asking
 * `sheetIsMain` as well answered a question about the payload with a fact about
 * which sheet happened to be open.
 */
function feedCutNote(d: AgentDetail): HTMLElement | null {
  if (d.truncation?.byBytes !== true) return null;
  const at = feedCutAt(d);
  const where =
    at === null ? " partway" : ` at ${timelineTimeLabel(new Date(at), SHEET_CLOCK_WITH_DATE)}`;
  return el("div", { class: "muted previews-cut" }, FEED_CUT + where);
}

/**
 * The last returned step's time (ms) on a CUT feed, else null. A prompt typed
 * after it has no steps here only because the read stopped — while
 * `/api/session-prompts` read the whole file and still carries its reply.
 */
function feedCutAt(d: AgentDetail): number | null {
  if (d.truncation?.byBytes !== true || !d.steps?.length) return null;
  const at = Date.parse(d.steps[d.steps.length - 1]!.ts);
  return Number.isFinite(at) ? at : null;
}

/**
 * How many swatches a run chip's strip has.
 *
 * A BUDGET AND NOT A CUT: past this the marks BUCKET, `ribbon.ts`'s own
 * `representative` picking each bucket's colour so an error still wins its mark.
 * Clipping at 60 was the alternative and it was worse than useless on the shape
 * that matters — a run of 198 calls whose one failure was call 100 drew sixty
 * clean marks and said nothing, in the chip built to show exactly that.
 */
const RUN_SWATCH_MAX = 60;
/** How many file rows the right rail lists before "+N more". */
const RAIL_FILES_MAX = 40;
/**
 * How many chapters the outline lists before "+N more".
 *
 * The rails' rule applied to the left one. Every entry is a BUTTON, and this
 * PR's own principle is that a dialog does not hold hundreds of tab stops (it is
 * why a collapsed run builds no rows at all); the longest agent in this corpus
 * has 78 chapters, which would be 78 of them. 40 mirrors `RAIL_FILES_MAX` and
 * covers the 27-chapter acceptance agent whole.
 */
const OUTLINE_MAX = 40;

/**
 * What the response's last message is CALLED, and it is not one name.
 *
 * `d.result` is a subagent's report BACK to whoever delegated it; on the main
 * loop it is the last thing the model said to the reader. Same field, two
 * different acts — and "Final report" heading the main loop's sign-off is
 * delegation vocabulary about the one row that was never delegated.
 */
const REPORT_LABEL = "Final report";
const MAIN_REPORT_LABEL = "Final reply";
function reportLabel(isMain: boolean): string {
  return isMain ? MAIN_REPORT_LABEL : REPORT_LABEL;
}

/**
 * How the scrolling body announces itself (see `mountSheet`, which explains why
 * it has a name at all). Substituted at OPEN, like `statusText`'s subject: the
 * node is created once and lives across every J/K step.
 */
const SHEET_BODY_LABEL = "Agent report";
const MAIN_SHEET_BODY_LABEL = "Main loop";

/**
 * Whether a clock in this sheet carries its date.
 *
 * ONE DECISION for the header's stat strip and the prompt chapter headings under
 * it, because they are read together: on a session spanning two days, prompt 12
 * and prompt 31 both said "14:07" while the strip above them showed the dates
 * that made those two different instants. The strip has printed the date
 * unconditionally since it shipped and goes on doing so; what changed is that
 * the headings now agree with it instead of deciding separately.
 */
const SHEET_CLOCK_WITH_DATE = true;

/** The chapters on screen, for the outline and for `revealStep`'s run-opening. */
let sheetChapters: Chapter[] = [];
/** `steps[0].ts` of the feed on screen — every offset label is against it. */
let sheetStepT0 = 0;
/** Runs the reader has opened, by chapter index; steps, by step index. */
const openRuns = new Set<number>();
const openSteps = new Set<number>();

/** The single-step route's envelope (`/api/session-agent-step`, routes.ts). */
interface AgentStepFull {
  agentId: string;
  index: number;
  available: boolean;
  reason?: string;
  step: AgentStep | null;
  filesPrefix?: string;
}

/**
 * Full steps already fetched, keyed `<sessionId>:<agentId>:<index>`.
 *
 * BOUNDED AT 20, and the arithmetic is the reason. An entry holds one call's
 * input AND its result, each capped at `PROMPT_TEXT_MAX` = 100k characters, so
 * one worst-case entry is 200k UTF-16 code units ≈ 400 kB and twenty of them ≈
 * 8 MB. (The old comment claimed 40 was "the same order as the 30 merged
 * responses beside it"; 40 is ~16 MB, which is not that order, and nothing was
 * measured to say it was.) Typical entries are a few kB — this is the ceiling a
 * reader who opens twenty greps in a row can reach, not the normal size.
 *
 * A transcript is immutable history, so a hit is always current — but only
 * ANSWERS are stored: see `loadStepFull`.
 */
const stepFullCache = new Map<string, AgentStepFull>();
const STEP_FULL_CACHE_MAX = 20;

function rememberStepFull(key: string, full: AgentStepFull): void {
  stepFullCache.set(key, full);
  while (stepFullCache.size > STEP_FULL_CACHE_MAX) {
    const oldest = stepFullCache.keys().next();
    if (oldest.done) break;
    stepFullCache.delete(oldest.value);
  }
}

/** The chapter index whose RUN holds step `i`, or null (a narration, or gone). */
function chapterOfStep(i: number): number | null {
  for (const [ci, ch] of sheetChapters.entries())
    if (ch.steps.some((s) => s.index === i)) return ci;
  return null;
}

/**
 * One narration line's prose into `box`, as markdown.
 *
 * Shared by the Story's chapter heading and the Log's expanded narration row —
 * the same step, said in two layouts, and the budget-starved case below is the
 * kind of sentence that must not come out differently depending on which one the
 * reader picked.
 */
function narrationInto(box: HTMLElement, say: AgentStep): void {
  if (say.text !== undefined && say.text.trim() !== "") box.append(renderMarkdown(say.text));
  else if (say.textChars)
    // KEYED ON `textChars`, NOT on `!text`: a step with no prose and no count of
    // prose never had any, and "narration omitted (0 chars)" is an omission
    // announced about text that was never there.
    box.append(
      el("div", { class: "muted" }, `narration omitted (${say.textChars.toLocaleString()} chars)`),
    );
}

/** One narration line: the agent's own prose, as markdown. */
function renderChapterSay(say: AgentStep): HTMLElement {
  const box = el("div", { class: "chapter-say md" });
  narrationInto(box, say);
  return box;
}

/** One tool call as a row, and its expansion panel when it is open. */
function renderStepRow(cs: ChapterStep, t0: number): HTMLElement {
  const s = cs.step;
  const line = el("div", { class: "step-line" });
  const row = el("button", {
    class: s.err ? "step-row step-err" : "step-row",
    type: "button",
    "aria-expanded": String(openSteps.has(cs.index)),
  });
  row.dataset.step = String(cs.index);
  row.append(el("span", { class: "step-dot k-" + stepKind(s) }));
  row.append(el("span", { class: "step-t" }, stepOffsetLabel(s.ts, t0)));
  row.append(el("b", { class: "step-tool" }, s.tool ?? "tool"));
  // Text node (el() appends strings as text) — a tool summary is transcript
  // prose and never touches innerHTML.
  row.append(el("span", { class: "step-what" }, s.summary ?? ""));
  const right: string[] = [];
  if (s.durMs !== undefined) right.push(formatMillis(s.durMs));
  if (s.outChars !== undefined) right.push(`${s.outChars.toLocaleString()} ch`);
  if (right.length) row.append(el("span", { class: "step-r" }, right.join(" · ")));
  if (s.err) row.append(el("span", { class: "step-flag" }, "error"));
  row.addEventListener("click", () => toggleStep(cs.index));
  line.append(row);
  if (openSteps.has(cs.index)) line.append(renderStepExpand(cs.index));
  return line;
}

/** Open/close one step's full call, in place — no repaint of anything else. */
function toggleStep(i: number): void {
  const row = sheetBody?.querySelector<HTMLElement>(`.step-row[data-step="${i}"]`);
  const line = row?.parentElement;
  if (!row || !line) return;
  if (openSteps.delete(i)) {
    line.querySelector(".step-expand")?.remove();
    row.setAttribute("aria-expanded", "false");
    return;
  }
  openSteps.add(i);
  row.setAttribute("aria-expanded", "true");
  line.append(renderStepExpand(i));
}

/**
 * The panel under an open step: its input and its result, at full length.
 *
 * Fetched per step rather than carried in the list payload, which is the whole
 * point of the single-step route: the list ships 600-char previews for hundreds
 * of steps, and the two or three a reader opens are the only ones worth 100k
 * chars apiece.
 */
function renderStepExpand(i: number): HTMLElement {
  const box = el("div", { class: "step-expand" });
  const cached = sheetOpenKey === null ? undefined : stepFullCache.get(`${sheetOpenKey}:${i}`);
  if (cached) fillStepExpand(box, cached);
  else {
    box.append(el("div", { class: "muted" }, "loading the full call…"));
    void loadStepFull(i, box);
  }
  return box;
}

function fillStepExpand(box: HTMLElement, full: AgentStepFull): void {
  const s = full.step;
  if (!s) {
    // An index past the end is an ordinary answer, not an error: the list came
    // from a file that may still be being written. See the route's comment.
    box.append(
      el(
        "div",
        { class: "muted" },
        full.available
          ? "This step is not in the transcript any more."
          : stepsReasonText(full.reason, sheetIsMain),
      ),
    );
    return;
  }
  // A NARRATION step has no input and no result — it has prose, and the
  // single-step route serves it at 100k chars rather than the list's 600. Only
  // the Log can get here (the Story renders narration as a chapter heading, and
  // headings do not expand), but the branch is on the STEP's kind rather than on
  // the layout: what a step expands to is a fact about the step.
  if (s.kind === "say") {
    box.append(el("div", { class: "step-lbl" }, "narration"));
    const prose = el("div", { class: "md" });
    narrationInto(prose, s);
    box.append(prose);
    return;
  }
  box.append(el("div", { class: "step-lbl" }, "input"));
  box.append(el("pre", { class: "md-pre" }, s.input ?? "(no input recorded)"));
  if (s.out !== undefined) {
    const label = el("div", { class: s.err ? "step-lbl step-lbl-err" : "step-lbl" });
    label.append(s.err ? "result — error" : "result");
    if (s.outChars !== undefined)
      label.append(el("span", { class: "step-lbl-n" }, `${s.outChars.toLocaleString()} chars`));
    box.append(label);
    box.append(el("pre", { class: "md-pre" }, s.out));
  } else {
    box.append(el("div", { class: "muted" }, "No result was recorded for this call."));
  }
  // The path this step's `path` was shortened against — without it a deep-linked
  // step says `store.ts` and nothing says which `store.ts`.
  if (s.path && full.filesPrefix)
    box.append(el("div", { class: "muted step-path" }, full.filesPrefix + s.path));
}

/**
 * Step fetches already out on the wire, keyed exactly as the cache is.
 *
 * The same guard `loadDetail` puts on `/api/session-agent`, for the same reason:
 * a reader who toggles a step open/closed/open fires three identical requests
 * for one immutable answer, and only the last of them can win. Cleared on settle
 * so a failure can be retried by reopening the step.
 */
const stepFullInFlight = new Map<string, Promise<AgentStepFull>>();

/** Fetch one step and paint it into `box`, behind the sheet's staleness guard. */
async function loadStepFull(i: number, box: HTMLElement): Promise<void> {
  const key = sheetOpenKey;
  const sessionId = sheetSessionId;
  // The sentinel, so `?agent=main&step=N` selects the step the main-loop LIST
  // showed at N — the route reads the same file list through the same collector.
  const agentId = sheetAgentKey;
  if (!key || !sessionId || !agentId) return;
  const cacheKey = `${key}:${i}`;
  let req = stepFullInFlight.get(cacheKey);
  if (!req) {
    req = getJSON<AgentStepFull>(
      "/api/session-agent-step?id=" + encodeURIComponent(sessionId) +
        "&agent=" + encodeURIComponent(agentId) + "&step=" + i,
    );
    stepFullInFlight.set(cacheKey, req);
    void req.then(
      () => stepFullInFlight.delete(cacheKey),
      () => stepFullInFlight.delete(cacheKey),
    );
  }
  try {
    const full = await req;
    // ONLY AN ANSWER IS CACHED. `step: null` is the route's way of saying "not
    // there — the list is a snapshot of a file that may still be being written"
    // (its own comment), which is a fact about this MOMENT and not about the
    // transcript. Cached, it became permanent: the step landed on disk a second
    // later and the sheet went on saying it was missing for the rest of the
    // page's life. Every other answer is immutable history and keeps.
    if (full.step !== null) rememberStepFull(cacheKey, full);
    if (sheetOpenKey !== key || !box.isConnected) return;
    box.replaceChildren();
    fillStepExpand(box, full);
  } catch (err) {
    if (sheetOpenKey !== key || !box.isConnected) return;
    // NOT the raw URL. `getJSON` rejects with `<url>: <status>`, and a reader
    // shown `/api/session-agent-step?id=…&agent=…&step=7: 500` has been handed
    // the app's plumbing instead of a next move. The status stays — it is the
    // one part worth quoting back — and the sentence says what to do.
    const status = /:\s*(\d{3})$/.exec(errorText(err))?.[1];
    box.replaceChildren(
      el(
        "div",
        { class: "warn" },
        "Couldn't load this step — close it and open it again to retry." +
          (status ? ` (HTTP ${status})` : ""),
      ),
    );
  }
}

/**
 * What a run says about itself in one node — the head, then its TITLED duration
 * and its error count, each in the span that gives it its own treatment.
 *
 * `cls` is the only thing that differs between the two callers: a chapter's own
 * run wears `.run-chip`, and the prompt layer's summary of a whole window wears
 * `.pc-chip` one level up. `.run-dur` and `.run-errs` inside are the same either
 * way, which is the reason this is worth having once.
 */
function runChipLabel(cls: string, steps: readonly ChapterStep[]): HTMLElement {
  const chip = runChipText(summarizeRun(steps));
  const label = el("span", { class: cls }, chip.head);
  // The duration in its own titled span, because it is TOOL TIME and it sits a
  // few pixels from `.run-t`, which is a wall-clock offset, in the same grey.
  if (chip.dur) {
    label.append(" · ");
    label.append(el("span", { class: "run-dur", title: RUN_DUR_TITLE }, chip.dur));
  }
  if (chip.errors) {
    label.append(" · ");
    label.append(el("span", { class: "run-errs" }, chip.errors));
  }
  return label;
}

/** One chapter's folded run: the chip, and its steps when it is open. */
function renderRun(ci: number, ch: Chapter, t0: number): HTMLElement {
  const box = el("div", { class: "run" });
  box.dataset.run = String(ci);
  const open = openRuns.has(ci);
  const head = el("button", { class: "run-head", type: "button", "aria-expanded": String(open) });
  head.append(el("span", { class: "chev" }, open ? "▾" : "▸"));
  // The run's TEXTURE, in the ribbon's own palette, so a folded run still shows
  // whether it was eight reads or eight failures. BUCKETED past RUN_SWATCH_MAX
  // on the ribbon's own rule (`representative`: an error wins its bucket, then
  // the longest step) — the strip used to stop at 60 marks with nothing saying
  // so, which hid the 100th call's error inside the very chip meant to show it.
  const raw = ch.steps.map((cs) => cs.step);
  const per = Math.max(1, Math.ceil(raw.length / RUN_SWATCH_MAX));
  const swatches = el("span", { class: "swatches", "aria-hidden": "true" });
  for (let from = 0; from < raw.length; from += per) {
    const to = Math.min(raw.length, from + per);
    swatches.append(el("i", { class: "k-" + stepKind(raw[representative(raw, from, to)]!) }));
  }
  if (per > 1) swatches.title = `1 mark = ${per.toLocaleString()} calls`;
  head.append(swatches);
  head.append(runChipLabel("run-chip", ch.steps));
  const at = el("span", { class: "run-t" }, stepOffsetLabel(ch.steps[0]!.step.ts, t0));
  at.title = "when this run started, from the agent's first step";
  head.append(at);
  head.addEventListener("click", () => toggleRun(ci));
  box.append(head);
  const list = el("div", { class: "run-steps" });
  // The steps are BUILT ONLY WHEN OPEN, not built and hidden: a hidden button is
  // still a `button:not([disabled])` to the focus trap, and an agent with 226
  // steps would put 226 of them in a dialog's Tab cycle for nothing.
  if (open) for (const cs of ch.steps) list.append(renderStepRow(cs, t0));
  box.append(list);
  return box;
}

/** Repaint one run in place — what a toggle and a tick's reveal each need. */
function paintRun(ci: number): void {
  const ch = sheetChapters[ci];
  const box = sheetBody?.querySelector<HTMLElement>(`.run[data-run="${ci}"]`);
  if (!ch || !box) return;
  box.replaceWith(renderRun(ci, ch, sheetStepT0));
}

function toggleRun(ci: number): void {
  if (!openRuns.delete(ci)) openRuns.add(ci);
  paintRun(ci);
  // The head that was clicked has just been replaced; without this a keyboard
  // reader who opened a run lands on <body>, outside the dialog.
  sheetBody?.querySelector<HTMLElement>(`.run[data-run="${ci}"] .run-head`)?.focus();
}

/**
 * One chapter: its narration, then its folded run.
 *
 * `lead: false` drops the headless chapter's "opening moves" label — what the
 * FIRST sub-chapter of a prompt window gets, because the prompt's own heading is
 * the thing directly above it and two headings for one boundary is one too many.
 * Per-window folding opens such a chapter whenever a turn starts by working
 * rather than talking, which is most of them.
 *
 * `reply: true` marks this chapter as the window's SIGN-OFF — see
 * `replyEchoesTail`, which is the only thing that ever passes it. It is an
 * affordance and not a second copy: the prose is already here, and the label
 * says what it is so that a reader scanning the feed still sees each prompt
 * window ending in the model's answer.
 */
function renderChapter(
  ci: number,
  ch: Chapter,
  t0: number,
  opts: { lead?: boolean; reply?: boolean } = {},
): HTMLElement {
  const box = el("div", { class: opts.reply ? "chapter chapter-reply" : "chapter" });
  box.dataset.chapter = String(ci);
  // A tick for the NARRATION step reveals the chapter itself — the narration is
  // not a row in the feed any more, it is the chapter's own heading.
  if (ch.sayIndex !== null) box.dataset.step = String(ch.sayIndex);
  if (ch.say) {
    if (opts.reply) box.append(el("div", { class: "agent-block-label pc-reply-lbl" }, "Reply"));
    box.append(renderChapterSay(ch.say));
  }
  // The 15.3% of agents that work before they speak. Labelled rather than left
  // headless, so the run underneath does not read as belonging to the chapter
  // above it (there isn't one).
  else if (opts.lead !== false) box.append(el("div", { class: "chapter-lead" }, "opening moves"));
  if (ch.steps.length) box.append(renderRun(ci, ch, t0));
  return box;
}

/** How much of a typed prompt its chapter heading shows. */
const PROMPT_CHAPTER_CLAMP = 400;

/**
 * ONE typed prompt as a chapter heading: when it was sent, what it cost the main
 * loop, the prompt itself, and one chip summing the window under it.
 *
 * IT IS THE SCROLL TARGET. `data-prompt` is what the outline scrolls to, and it
 * has to be this node rather than a chapter index: an EMPTY window (a bare
 * `/reload-skills` folds to zero sub-chapters) has `fromCi === toCi`, which
 * points at the NEXT prompt's first chapter.
 *
 * NO MONEY AT ALL when the cost is absent, which is not the same as `$0.00`:
 * `/api/session-prompts` withholds the costs wholesale when the list is too
 * incomplete to bucket, and a zero printed there would state a fact nobody
 * measured. (A genuinely free window — `/reload-skills` — does print `$0.00`,
 * because that one IS measured.)
 */
/**
 * What the chapter chip's money is, spelled out — the `.run-dur` treatment,
 * applied to the one number on this heading that names a different total than
 * the panel behind the sheet does.
 *
 * The Prompts panel's chip for the same prompt is `totalUSD`, which INCLUDES the
 * subagents that prompt launched; this one is `mainUSD` and cannot include them,
 * because this sheet is the main loop's own feed. On prompt 7 of the acceptance
 * session that is $19.22 here against $36.86 there, and nothing on either said
 * they were answering different questions.
 */
const PC_COST_TITLE =
  "what the MAIN LOOP spent on this prompt — subagent runs it launched are not included";

/**
 * `from <name>` on a prompt another Claude session sent (`kind: "peer"`). The
 * ONE label for every place a peer prompt shows — the prompts panel, the
 * opening-prompt card, the H1 and this sheet's chapters — exported to
 * `webclient.ts` the way the sheet's other shared pieces are.
 */
export function peerLabel(p: { from?: string | null }): string {
  return p.from ? `from ${p.from}` : "from another session";
}

/** `peerLabel` as a pill, with the tooltip that says what it means. */
export function peerPill(p: { from?: string | null }): HTMLElement {
  return el("span", { class: "pill", title: PEER_PILL_TITLE }, peerLabel(p));
}

export const PEER_PILL_TITLE = "Sent by another Claude session, not typed";

function renderPromptHead(pi: number, p: SheetPrompt, run: ChapterStep[]): HTMLElement {
  const box = el("div", { class: "prompt-chapter" });
  box.dataset.prompt = String(pi);
  const meta = el("div", { class: "pc-meta" });
  meta.append(el("span", { class: "pc-n" }, String(pi + 1)));
  if (p.kind === "command") meta.append(el("span", { class: "pill" }, "/command"));
  if (p.kind === "peer") meta.append(peerPill(p));
  const at = Date.parse(p.timestamp);
  if (Number.isFinite(at))
    meta.append(
      el("span", { class: "pc-t" }, timelineTimeLabel(new Date(at), SHEET_CLOCK_WITH_DATE)),
    );
  const cost = p.cost;
  if (cost && Number.isFinite(cost.mainUSD))
    meta.append(
      el("span", { class: "pc-cost", title: PC_COST_TITLE }, formatUsd(cost.mainUSD)),
    );
  box.append(meta);

  // Text node (el() appends strings as text) — a typed prompt is untrusted
  // transcript prose, exactly like everything else this file renders.
  const long = p.text.length > PROMPT_CHAPTER_CLAMP;
  // `trimEnd` and the surrogate strip before the ellipsis, and neither is
  // cosmetic: this block is `pre-wrap`, so a cut landing inside a run of blank
  // lines rendered the "…" floating alone half a screen to the right of the last
  // word, and a cut between the halves of an emoji renders the replacement glyph.
  const kept = long
    ? p.text.slice(0, PROMPT_CHAPTER_CLAMP).replace(LONE_HIGH_SURROGATE_END, "").trimEnd()
    : p.text;
  box.append(el("div", { class: "pc-text" }, long ? kept + "…" : kept));
  // How much is hidden, the same fact `agentTextBlock`'s caption states — but on
  // a line of its own rather than inline, for the `pre-wrap` reason above. No
  // "show more" button: this is a HEADING, and the whole prompt is on the page
  // behind the sheet in the Prompts panel that owns it. Eleven expanders in a
  // dialog's Tab cycle would buy a second copy of text the reader can reach.
  //
  // COUNTED AGAINST WHAT IS ACTUALLY ON SCREEN (`kept`), not against the clamp:
  // the strip and the trim take back characters the clamp had allowed, and
  // `length - CLAMP` under-reported the remainder by every one of them. And
  // `truncated` is a cut the SERVER already made, so the count is a remainder of
  // the text we were given and not of what the reader typed — which is a
  // different sentence and gets one. It does not name the 100k cap: that is one
  // of the flag's two causes and the payload never says which (see
  // `SessionPrompt.truncated` in `webclient.ts`).
  if (long || p.truncated)
    box.append(
      el(
        "div",
        { class: "muted pc-more" },
        `${(p.text.length - kept.length).toLocaleString()} more chars` +
          (p.truncated ? ", and the prompt itself was cut by a read limit" : ""),
      ),
    );

  // The window's own chip, summed over its sub-chapters — the prompt-layer
  // equivalent of a run chip, and absent (not `0 calls`) for a window that did
  // no work at all.
  if (run.length) box.append(runChipLabel("pc-chip", run));
  return box;
}

/**
 * Does this window's closing narration ALREADY say what the reply card would?
 *
 * It nearly always does, and by construction: `p.reply` is the last assistant
 * prose before the next prompt, which is the same message the fold made the
 * window's last narration chapter out of. Main mode folds with a `null` echo on
 * purpose (popping it would delete a `data-step` node the ribbon still ticks),
 * so the card printed that prose a second time — byte-identical on the 10/11,
 * 46/47 and 24-chapter sessions this was measured over.
 *
 * PREFIX COUNTS AS DUPLICATE. `replyTruncated` means the wire reply is a capped
 * prefix (4k) of the same prose, so the narration is the FULLER of the two — it
 * stays, and the card that would have shown less goes.
 *
 * NOT duplicate, and the card renders as before: a budget-omitted narration
 * (`text` absent, only `textChars`), and a reply that genuinely differs —
 * several text blocks in one message fold to several chapters, and the reply is
 * their join, so it says more than the last one alone.
 */
function replyEchoesTail(p: SheetPrompt, tail: Chapter | undefined): boolean {
  const reply = p.reply;
  const said = tail?.say?.text;
  if (!reply || said === undefined) return false;
  const a = said.trim();
  const b = reply.trim();
  return p.replyTruncated === true ? b !== "" && a.startsWith(b) : a === b;
}

/**
 * The main loop's reply to one prompt, closing that chapter.
 *
 * CONDITIONAL, because `reply: null` is a real answer and not a gap: a bare
 * slash command routinely produces no prose at all (`/reload-skills` on the
 * acceptance session), and an empty card under it would read as a card that
 * failed to render. It is conditional a second way now — see `replyEchoesTail`,
 * which is where a card that would only repeat the chapter above it is dropped.
 */
function renderReplyCard(p: SheetPrompt): HTMLElement | null {
  const reply = p.reply;
  if (!reply) return null;
  const card = el("div", { class: "card reply-card" });
  // The same `.card-head` bar the report card uses, minus its expand button:
  // there is nothing to expand (the reply is capped at 4k on the wire), but the
  // bar is the same bar and restating its rules in a `.reply-card >` selector
  // was three CSS declarations claiming to be a different thing.
  const head = el("div", { class: "card-head" });
  head.append(el("span", { class: "agent-block-label" }, "Reply"));
  card.append(head);
  const body = el("div", { class: "card-body md" });
  body.append(renderMarkdown(reply));
  if (p.replyTruncated) body.append(el("div", { class: "muted pc-cut" }, "cut at 4k chars"));
  card.append(body);
  return card;
}

/** One entry of the left rail, whichever layer the story was chaptered by. */
interface OutlineEntry {
  /** The 1-based number the entry prints. */
  n: number;
  /** Its one line of title, already cut to the rail's width. */
  title: string;
  /** Tool calls under it — not printed when 0. */
  calls: number;
  /** `data-<name>="<n - 1>"` on the button, and the feed node it scrolls to. */
  anchor: { name: string; selector: string };
}

/**
 * THE left rail, fed by an entry-mapper.
 *
 * The two layers differ in three lines each — what an entry is called, how many
 * calls it covers, and which feed node it scrolls to — and in nothing else: the
 * count heading, the `OUTLINE_MAX` cut, the "+N more below" tail, the `.on`
 * mark and its non-scroll-spy contract are one copy for both.
 *
 * `entry` is called ONLY for the entries that survive the cut, not for all
 * `count` of them: `chapterTitle` runs a markdown parse per entry, and a
 * 1,185-step agent has ~78 chapters of which 40 are ever rendered.
 */
function renderOutlineNav(
  count: number,
  entry: (i: number) => OutlineEntry | null,
): HTMLElement {
  const nav = el("nav", { class: "story-outline", "aria-label": "Chapters" });
  nav.append(
    el(
      "div",
      { class: "agent-block-label" },
      `${count.toLocaleString()} chapter${count === 1 ? "" : "s"}`,
    ),
  );
  for (let i = 0; i < Math.min(count, OUTLINE_MAX); i++) {
    const e = entry(i);
    if (!e) continue;
    const item = el("button", { class: "out-item", type: "button" });
    item.setAttribute(`data-${e.anchor.name}`, String(e.n - 1));
    item.append(el("span", { class: "n" }, String(e.n)));
    item.append(e.title);
    if (e.calls) item.append(el("span", { class: "muted" }, ` · ${e.calls}`));
    item.addEventListener("click", () => {
      // The `.on` mark is a "you clicked this" and NOT a scroll spy: nothing
      // watches the feed's position, so it goes stale the moment the reader
      // scrolls past the chapter it points at. It also does not survive a
      // repaint — `paintBody` rebuilds this nav from scratch on every show-more
      // toggle — which is the honest behaviour for a mark that means "the last
      // entry you pressed", and is why the ribbon's own `.step-flash` (which
      // DOES persist, deliberately) is restored there and this is not.
      for (const n of nav.querySelectorAll(".out-item.on")) n.classList.remove("on");
      item.classList.add("on");
      sheetBody?.querySelector<HTMLElement>(e.anchor.selector)?.scrollIntoView?.({ block: "start" });
    });
    nav.append(item);
  }
  // The rails' rule, on the left one: 78 chapters would be 78 buttons in the
  // dialog's Tab cycle, against this sheet's own no-226-tab-stops principle.
  // The chapters themselves are all still in the feed, and scrollable to.
  if (count > OUTLINE_MAX)
    nav.append(
      el(
        "div",
        { class: "muted out-more" },
        `+${(count - OUTLINE_MAX).toLocaleString()} more below`,
      ),
    );
  return nav;
}

/** The narration layer's entries: one per chapter, scrolling to that chapter. */
function renderOutline(chapters: Chapter[]): HTMLElement {
  return renderOutlineNav(chapters.length, (ci) => {
    const ch = chapters[ci];
    if (!ch) return null;
    return {
      n: ci + 1,
      title: chapterTitle(ch),
      calls: ch.steps.length,
      anchor: { name: "ch", selector: `.chapter[data-chapter="${ci}"]` },
    };
  });
}

/**
 * The PROMPT layer's entries — the main loop's outline.
 *
 * Its own mapper rather than a reuse of the one above, because on this feed the
 * chapter list is the narration fold: 70 entries on the acceptance session,
 * headed "70 chapters … +30 more below", for a story whose reader thinks in the
 * 11 things they typed.
 *
 * THE SCROLL TARGET IS THE PROMPT HEADING, by `data-prompt` — see
 * `renderPromptHead`. `fromCi`/`toCi` are here only to sum the entry's count,
 * and an EMPTY window has `fromCi === toCi`, which as a chapter index would
 * point at the next prompt's first chapter.
 *
 * The LEADING window gets no entry: it has no prompt and therefore no heading to
 * scroll to, and it is the top of the feed anyway.
 */
function renderPromptOutline(
  windows: readonly PromptWindow[],
  prompts: readonly SheetPrompt[],
  chapters: readonly Chapter[],
): HTMLElement {
  const entries = windows.filter((w) => w.prompt !== null);
  return renderOutlineNav(entries.length, (i) => {
    const w = entries[i];
    const pi = w?.prompt;
    const p = pi === null || pi === undefined ? undefined : prompts[pi];
    if (!w || pi === null || pi === undefined || !p) return null;
    let calls = 0;
    for (let ci = w.fromCi; ci < w.toCi; ci++) calls += chapters[ci]?.steps.length ?? 0;
    return {
      n: pi + 1,
      title: promptChapterTitle(p.text),
      calls,
      anchor: { name: "prompt", selector: `.prompt-chapter[data-prompt="${pi}"]` },
    };
  });
}

/** One labelled rail block — a heading and whatever it has to say under it. */
function railBlock(label: string, body: (Node | string)[]): HTMLElement {
  const box = el("div", { class: "rail-block" });
  box.append(el("div", { class: "agent-block-label" }, label));
  for (const n of body) box.append(n);
  return box;
}

/**
 * The right rail: what this agent used, thought and touched.
 *
 * BOTH BLOCKS ARE LABELLED WHEN EMPTY rather than dropped — row 4 of the
 * empty-state table, on the rails rather than on the ribbon. A rail that simply
 * disappears for a narration-only agent reads as a rail that failed to render;
 * "this agent called no tools" is the finding.
 *
 * `cls` is the one thing the two layouts disagree about: in the Story this node
 * IS the sticky right column, in the Log it is one block inside one. Same
 * content, different box — passed rather than branched on the layout, so nothing
 * here has to know which one asked.
 */
function renderRail(d: AgentDetail, cls = "story-rail"): HTMLElement {
  const rail = el("aside", { class: cls });
  const tools = Object.entries(d.toolCounts ?? {}).sort((x, y) => y[1] - x[1]);
  const think = d.thinkTurns ?? 0;
  const pills = el("div", { class: "agent-tools" });
  for (const [name, n] of tools) pills.append(el("span", { class: "pill" }, `${name} ×${n}`));
  // ONE pill for the whole run, never a row per block — this route does not
  // serve thinking prose, so there would be nothing on the row but the word.
  if (think) pills.append(el("span", { class: "pill" }, `⋯ thought ×${think.toLocaleString()}`));
  // The labelled empty keys on the HISTOGRAM alone, and the thought pill rides
  // alongside it rather than instead of it: an agent that only thought and spoke
  // still called no tools, and a lone `⋯ thought ×1` under a "Tools" heading is
  // the one arrangement that states neither fact.
  const toolBody: (Node | string)[] = [];
  if (!tools.length)
    toolBody.push(el("div", { class: "agent-empty rail-none" }, "this agent called no tools"));
  if (tools.length || think) toolBody.push(pills);
  rail.append(railBlock("Tools", toolBody));

  const files = d.files ?? [];
  const body: (Node | string)[] = [];
  if (!files.length) {
    body.push(el("div", { class: "agent-empty rail-none" }, "no files touched"));
  } else {
    // `filesPrefix`'s ONE consumer: the directory the server cut off every path
    // below, said once here instead of repeated on 27 rows.
    if (d.filesPrefix)
      body.push(el("div", { class: "rail-sub" }, "all under ", el("code", {}, d.filesPrefix)));
    const list = el("div", { class: "rail-files" });
    for (const f of files.slice(0, RAIL_FILES_MAX)) {
      const row = el("div", { class: "file-row" });
      const path = el("span", { class: "file-p" }, railFilePath(f.path));
      path.title = (d.filesPrefix ?? "") + f.path;
      row.append(path);
      row.append(el("span", { class: "file-c" }, fileOpsLabel(f)));
      list.append(row);
    }
    body.push(list);
    if (files.length > RAIL_FILES_MAX)
      body.push(
        el("div", { class: "muted" }, `+${(files.length - RAIL_FILES_MAX).toLocaleString()} more`),
      );
  }
  rail.append(
    railBlock(
      `Files touched${files.length ? " · " + files.length.toLocaleString() : ""}`,
      body,
    ),
  );
  return rail;
}

/**
 * The report card, pinned at the top of the feed: markdown, clamped, expandable.
 *
 * CLAMPED IN CSS AND NOT BY CHARACTERS, unlike the prompt block below it: the
 * report is rendered markdown, and cutting the SOURCE at 2,000 chars routinely
 * cut inside a fenced block, so the clamped view showed a code fence that never
 * closed. A max-height with a fade cuts the picture instead of the document.
 *
 * The toggle keeps `data-block="result"` and `.show-more`, because `paintBody`
 * restores focus onto exactly that selector after the repaint destroys it.
 */
function renderReportCard(result: string, cut: boolean, onToggle: () => void): HTMLElement {
  const card = el("div", { class: "card report-card" });
  const head = el("div", { class: "card-head" });
  head.append(el("span", { class: "agent-block-label" }, reportLabel(sheetIsMain)));
  const btn = el("button", { class: "show-more", type: "button" }, agentResultExpanded ? "collapse" : "expand");
  btn.dataset.block = "result";
  btn.addEventListener("click", onToggle);
  head.append(btn);
  card.append(head);
  const body = el("div", { class: agentResultExpanded ? "card-body md" : "card-body md clamped" });
  body.append(renderMarkdown(result));
  if (cut) body.append(el("div", { class: "muted prompt-cut" }, "cut at 100k chars"));
  card.append(body);
  return card;
}

/**
 * The report card, or the sentence that stands in for one. `null` when the
 * payload has nothing to say either way (row 1's case, which never gets here).
 *
 * SHARED BY BOTH LAYOUTS — pinned at the top of the Story's feed, and at the top
 * of the Log's side column. Rows 2 and 3 of the empty-state table are still
 * written twice in this file, but the second copy is `renderSheetBody`'s
 * feedless branch and not the other layout: a Story and a Log of the SAME agent
 * disagreeing about whether it filed a report would be a fact that depends on a
 * button press.
 */
function renderReportBlock(
  d: AgentDetail,
  s: TimelineSpan,
  onToggle: (which: "prompt" | "result") => void,
): HTMLElement | null {
  if (d.result) return renderReportCard(d.result, d.resultTruncated, () => onToggle("result"));
  // ROW 3, or the ~2% that simply never wrote a report.
  if (d.available)
    return el(
      "div",
      { class: "agent-empty" },
      maybeStillRunning(s)
        ? "Still running — no final report yet."
        : "No final report recorded (async agents sometimes have none).",
    );
  return null;
}

/** The delegation prompt, clamped — or ROW 2, the reason there is none. */
function renderPromptBlock(
  d: AgentDetail,
  onToggle: (which: "prompt" | "result") => void,
): HTMLElement {
  if (d.prompt)
    return agentTextBlock("Prompt", d.prompt, {
      clamp: AGENT_PROMPT_CLAMP,
      expanded: agentPromptExpanded,
      onToggle: () => onToggle("prompt"),
      cut: d.promptTruncated,
    });
  // ROW 2, inside a labelled Prompt block so the sentence is visibly ABOUT the
  // prompt and not about the agent.
  const block = el("div", { class: "agent-block" });
  block.append(el("div", { class: "agent-block-label" }, "Prompt"));
  block.append(el("div", { class: "agent-empty" }, agentReasonText(d.reason, sheetIsMain)));
  return block;
}

/**
 * The whole story for one agent: report card, chapters, prompt, and the rails.
 *
 * The chapter list is kept in module scope on the way out, because `revealStep`
 * has to be able to find the run a tick's step lives in without re-folding.
 *
 * The report and the prompt come from `renderReportBlock` / `renderPromptBlock`,
 * which the LOG renders too — so rows 2 and 3 of the empty-state table are one
 * copy across both layouts. The second copy of those sentences is
 * `renderSheetBody`'s feedless branch, which no agent with a feed reaches; its
 * comment carries the matching note.
 */
function renderStory(
  d: AgentDetail,
  s: TimelineSpan,
  onToggle: (which: "prompt" | "result") => void,
): HTMLElement {
  const steps = d.steps!;
  sheetStepT0 = Date.parse(steps[0]!.ts);
  // THE MAIN LOOP'S STORY IS CUT AT EVERY TYPED PROMPT, and only the main
  // loop's: a subagent got one delegation prompt and its narration IS its
  // structure. `null` from the host is the fallback — the list could not be
  // trusted — and lands on exactly the fold that shipped before this existed.
  //
  // NO HOST IS NOT A REFUSED LIST. `host` is null only before
  // `renderSessionTimeline` has registered the seam; there is no list for it to
  // be incomplete, so it takes the empty path (fold by narration, say nothing)
  // rather than the apology that names an incompleteness nobody measured.
  const offered = !sheetIsMain || !host ? [] : host.sessionPrompts();
  // AN EMPTY LIST IS NOT A REFUSAL EITHER. A session with no typed prompt at all
  // — only machine-injected turns, 4.9% of this corpus — has nothing to cut the
  // story at, and the narration fold is the right answer for it; the refusal
  // note below must not fire, since nothing about that list is incomplete.
  // `null` is the refusal, and only `promptChapterList` produces one.
  const prompts = offered && offered.length ? offered : null;
  // LOCALS, not module state. Nothing outside this function has ever read them —
  // `revealStep` and the tick handlers key on the flat chapter list, which is
  // what `sheetChapters` is for — and holding them at module scope bought four
  // teardown sites that had to remember to clear two more things.
  let windows: readonly PromptWindow[] = [];
  if (prompts) {
    const folded = foldPromptChapters(steps, prompts);
    sheetChapters = folded.chapters;
    windows = folded.windows;
  } else {
    sheetChapters = foldChapters(steps, d.result);
  }
  const wrap = el("div", { class: "story" });
  // NO OUTLINE COLUMN AT ALL when the fold produced nothing — which is a real
  // shape, not a degenerate one: four agents in this corpus are a single
  // narration line that IS their report, so every step they have is folded away
  // into the card. "0 chapters" over an empty list, under an empty "What it did"
  // heading, was three pieces of furniture for a story with no chapters in it.
  const chaptered = sheetChapters.length > 0;
  if (prompts) wrap.append(renderPromptOutline(windows, prompts, sheetChapters));
  else if (chaptered) wrap.append(renderOutline(sheetChapters));
  else wrap.classList.add("story-solo");

  const feed = el("div", { class: "story-feed" });
  // NO REPORT CARD IN PROMPT-CHAPTERED MODE. `d.result` is the main loop's last
  // assistant text, which is also the LAST prompt chapter's reply — pinning it
  // at the top prints the same prose twice, once with no question above it. It
  // stays on the wire and in use: the live region, the Log's side column and the
  // narration fallback all still read it.
  const report = prompts ? null : renderReportBlock(d, s, onToggle);
  if (report) feed.append(report);
  // Under the report and above the chapters, which is the same slot the Log puts
  // it in — see `PREVIEWS_CUT`. It used to ride inside the "What it did" heading
  // in different words, and only when there were chapters to head.
  for (const note of [previewsCutNote(d), feedCutNote(d)]) if (note) feed.append(note);
  // …and the fallback's own line, in the same slot and the same voice: main
  // mode with a REFUSED list, which is the only case that has anything to admit.
  if (sheetIsMain && offered === null)
    feed.append(el("div", { class: "muted previews-cut" }, PROMPTS_UNCHAPTERED));

  if (prompts) {
    const cutAt = feedCutAt(d);
    // The window holding the cut's last step: the last one with any chapter.
    let cutWindow = -1;
    if (cutAt !== null)
      for (const [wi, w] of windows.entries()) if (w.toCi > w.fromCi) cutWindow = wi;
    for (const [wi, w] of windows.entries()) {
      const p = w.prompt === null ? undefined : prompts[w.prompt];
      if (w.prompt !== null && p) {
        const run: ChapterStep[] = [];
        for (let ci = w.fromCi; ci < w.toCi; ci++) run.push(...(sheetChapters[ci]?.steps ?? []));
        const head = renderPromptHead(w.prompt, p, run);
        // PAST THE CUT: no steps by construction, and its reply would read as an
        // answer to work this feed has no record of — say so instead.
        const at = Date.parse(p.timestamp);
        if (cutAt !== null && Number.isFinite(at) && at > cutAt) {
          head.append(el("div", { class: "muted pc-unread" }, PROMPT_UNREAD));
          feed.append(head);
          continue;
        }
        feed.append(head);
      }
      // THE SIGN-OFF IS THE CHAPTER, NOT A CARD, whenever the two hold the same
      // prose — which is the ordinary case. See `replyEchoesTail`.
      const tail = w.toCi > w.fromCi ? sheetChapters[w.toCi - 1] : undefined;
      const echoed = p !== undefined && replyEchoesTail(p, tail);
      for (let ci = w.fromCi; ci < w.toCi; ci++) {
        const ch = sheetChapters[ci];
        // The window's FIRST sub-chapter gives up its "opening moves" label to
        // the prompt heading directly above it — but only inside a window that
        // has one. The pre-first-prompt chapters keep theirs.
        if (ch)
          feed.append(
            renderChapter(ci, ch, sheetStepT0, {
              lead: w.prompt === null || ci !== w.fromCi,
              reply: echoed && ci === w.toCi - 1,
            }),
          );
      }
      // CUT INSIDE THIS TURN: the reply is the end of the whole turn, and the
      // feed holds only its start — so the marker stands where the card would.
      if (wi === cutWindow) {
        feed.append(el("div", { class: "muted pc-unread pc-partial" }, PROMPT_PARTIAL));
        continue;
      }
      const reply = p && !echoed ? renderReplyCard(p) : null;
      if (reply) feed.append(reply);
    }
  } else if (chaptered) {
    const what = el("div", { class: "agent-block-label story-lbl" }, "What it did");
    feed.append(what);
    for (const [ci, ch] of sheetChapters.entries())
      feed.append(renderChapter(ci, ch, sheetStepT0));
  }

  // NO PROMPT BLOCK FOR THE MAIN LOOP, in either layout: it was not delegated,
  // so `prompt: null` is the design and `renderPromptBlock` would answer it with
  // `agentReasonText`'s "nothing recorded" — a failure reported about a thing
  // that was never supposed to exist.
  if (!sheetIsMain) feed.append(renderPromptBlock(d, onToggle));
  wrap.append(feed);
  wrap.append(renderRail(d));
  return wrap;
}

// --- The LOG: every step as one flat, filterable list ------------------------
//
// The other half of the layout choice. Where the Story asks "what was this run
// ABOUT", the Log answers "what exactly did it do, in order" — one row per step
// with its offset into the run, its tool, its summary, how long it took and how
// much came back, filterable down to the four calls that failed. Nothing is
// folded: a step's row is on screen whether or not the reader has opened
// anything, which is the property the Story trades away for its chapters.
//
// THE STEP INDEX CONTRACT IS THE SAME ONE, and that is what makes the two
// layouts interchangeable: a row still carries `data-step` = its index into
// `steps[]`, which is the number the ribbon's ticks and `/api/session-agent-step`
// use. `renderStepRow`, `toggleStep`, `renderStepExpand` and the whole
// in-flight/cache path underneath them are PR 4's, unchanged — a Log row and a
// Story row are literally the same node, in a different list.

/** Filter keys that are not a tool name. Prefixed keys (`tool:Bash`) are. */
const LOG_ALL = "all";
const LOG_SAY = "say";
const LOG_ERR = "err";
const LOG_EDIT = "edit";
/**
 * PREFIXED, so a tool cannot collide with one of the four above. Tool names are
 * third-party strings (MCP servers name their own), and a tool called `err`
 * would otherwise have silently become the error filter.
 */
const LOG_TOOL = "tool:";

/**
 * The chip in force, over the steps on screen. Reset per AGENT (see
 * `openAgentSheet`) and not per layout: switching to the Story and back is the
 * reader looking at the same run another way, and the chip row states which
 * filter is on at the top of the list, so it is never hidden state.
 */
let logFilter = LOG_ALL;

/**
 * What `edit/write` means, and it is `ribbon.ts`'s own list of edit-coloured
 * tools rather than a shorter one.
 *
 * NOTEBOOKEDIT WAS THE DISAGREEMENT. The ribbon paints its ticks in the edit
 * colour (`stepKind`), so a reader who sees three edit-coloured ticks and
 * presses the chip that names that colour must get three rows — and with
 * NotebookEdit left out they got two, with nothing on screen saying which tick
 * was not counted. A chip and a tick that mean different things by the same word
 * is the one thing this pair cannot afford.
 *
 * It keeps its OWN chip as well, unlike Edit and Write: those two are one
 * question ("where did this agent change the tree") and a notebook cell is a
 * different place to have changed it, so the reader can still ask for exactly
 * that. The counts overlap on purpose — the chips are filters, not a partition.
 */
const LOG_EDIT_TOOLS = new Set(["Edit", "Write", "NotebookEdit"]);
/** …and the two of those that get no chip of their own. */
const LOG_EDIT_ONLY = new Set(["Edit", "Write"]);

function passesLogFilter(s: AgentStep, f: string): boolean {
  if (f === LOG_ALL) return true;
  if (f === LOG_SAY) return s.kind === "say";
  if (f === LOG_ERR) return s.err === true;
  if (f === LOG_EDIT) return s.tool !== undefined && LOG_EDIT_TOOLS.has(s.tool);
  return s.tool === f.slice(LOG_TOOL.length);
}

interface LogChip {
  key: string;
  label: string;
  n: number;
}

/**
 * The chips, with live counts — and NONE that would match nothing.
 *
 * A chip whose count is zero is a control that empties the list, which is the
 * one thing a filter must never do; `errors` in particular is the chip a reader
 * reaches for first, and rendering a dead `errors 0` on the 96% of agents that
 * had none would make its presence meaningless on the ones that did.
 *
 * NOT CAPPED, unlike the rails. Censused 2026-08-04 over all 8,613 agent
 * transcripts on this box: a median agent produces 2 tool chips, p99 is 6 and
 * the widest in the whole corpus is 14 — a wrapping row, not a wall, so a `+N
 * more` would hide a filter the reader can reach in exchange for nothing.
 */
function logChips(steps: AgentStep[]): LogChip[] {
  let say = 0;
  let err = 0;
  let editWrite = 0;
  const perTool = new Map<string, number>();
  for (const s of steps) {
    if (s.kind === "say") say++;
    if (s.err) err++;
    if (s.tool !== undefined && LOG_EDIT_TOOLS.has(s.tool)) editWrite++;
    // NotebookEdit is in BOTH — see `LOG_EDIT_TOOLS`. Only Edit and Write give
    // up their own chip to the combined one, which is why this is a second `if`
    // against a second set rather than the `else` it used to be.
    if (s.tool && !LOG_EDIT_ONLY.has(s.tool))
      perTool.set(s.tool, (perTool.get(s.tool) ?? 0) + 1);
  }
  const chips: LogChip[] = [{ key: LOG_ALL, label: "everything", n: steps.length }];
  if (say) chips.push({ key: LOG_SAY, label: "narration", n: say });
  // Busiest tool first, ties by name so two equal counts do not swap places
  // between two paints of the same feed. The label is the tool's VERBATIM name,
  // as the right rail's histogram writes it — `Bash 102` here and `Bash ×102`
  // there are visibly the same fact about the same run.
  for (const [name, n] of [...perTool].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)))
    chips.push({ key: LOG_TOOL + name, label: name, n });
  if (editWrite) chips.push({ key: LOG_EDIT, label: "edit/write", n: editWrite });
  if (err) chips.push({ key: LOG_ERR, label: "errors", n: err });
  return chips.filter((c) => c.n > 0);
}

/** One chip's accessible name: `Bash, 102 steps`, never the run-on `Bash102`. */
function logChipName(c: LogChip): string {
  return `${c.label}, ${c.n.toLocaleString()} step${c.n === 1 ? "" : "s"}`;
}

/** The chip row: one button per filter, the live one pressed. */
function renderLogChips(chips: LogChip[]): HTMLElement {
  // A NAMED GROUP, so the row announces as one control with a purpose rather
  // than as seven loose buttons. Not a radiogroup: these are `aria-pressed`
  // toggles and a radiogroup would promise arrow-key traversal between them.
  const row = el("div", { class: "log-filters", role: "group", "aria-label": "filter steps" });
  for (const c of chips) {
    const on = c.key === logFilter;
    const btn = el("button", {
      class: on ? "log-chip on" : "log-chip",
      type: "button",
      "aria-pressed": String(on),
      // The label and the count are two nodes with no separator between them,
      // so the accessible name computed from the content was "Bash102". Said
      // outright here; the visible text is unchanged.
      "aria-label": logChipName(c),
    });
    btn.dataset.chip = c.key;
    // The label in its own span so the CSS can ellipsize IT and leave the count
    // standing — an MCP tool name is a third-party string and the longest in
    // this corpus is 41 chars. The full name goes in `title`, which is where a
    // clipped label's text belongs.
    const label = el("span", { class: "l" }, c.label);
    label.title = c.label;
    btn.append(label);
    btn.append(el("span", { class: "n" }, c.n.toLocaleString()));
    btn.addEventListener("click", () => pickLogFilter(c.key));
    row.append(btn);
  }
  row.append(
    el("span", { class: "muted log-hint" }, "click a row for its full input and result"),
  );
  return row;
}

/**
 * Say what the filter just did, in the live region.
 *
 * 226 rows becoming 4 is the single biggest change this layout can make, and it
 * happened in total silence: `aria-pressed` states which chip is on, and nothing
 * at all stated what that did to the list. It is announced for the tick's
 * involuntary drop back to `everything` too (`revealStep`) — that one is a
 * filter the reader did NOT press coming off, which is if anything the case that
 * needs saying.
 *
 * LAYOUT SWITCHES ARE NOT ANNOUNCED HERE, deliberately: `aria-pressed` on the
 * Story/Log pair already says which is on, and re-announcing the counts on every
 * press would talk over the report the reader switched layouts to read.
 */
function announceLogFilter(steps: AgentStep[]): void {
  if (!sheetStatus) return;
  const chip = logChips(steps).find((c) => c.key === logFilter);
  const shown = steps.reduce((n, s) => n + (passesLogFilter(s, logFilter) ? 1 : 0), 0);
  sheetStatus.textContent =
    `${shown.toLocaleString()} of ${steps.length.toLocaleString()} steps · ` +
    (chip ? chip.label : "everything");
}

/** Switch the filter and repaint the list alone — the side column has not moved. */
function pickLogFilter(key: string): void {
  logFilter = key;
  paintLogList();
  const steps = sheetDetail?.steps;
  if (steps) announceLogFilter(steps);
  // The chip that was clicked has just been replaced by the repaint. Walked
  // rather than selected, for the reason `focusOriginatingBar` is: a key can
  // carry a third-party tool name, and building a selector out of one is how a
  // quote in the data becomes a thrown SyntaxError.
  for (const n of sheetBody?.querySelectorAll<HTMLElement>(".log-chip") ?? [])
    if (n.dataset.chip === key) {
      n.focus();
      return;
    }
}

/**
 * One step as a Log row.
 *
 * A TOOL row is `renderStepRow` — the Story's row, the same node with the same
 * `data-step` and the same expansion. A NARRATION row is this function's only
 * addition: the Story has nowhere to put one (a narration IS a chapter heading
 * there), and a flat list of every step that quietly dropped the 28 things the
 * agent said would not be a flat list of every step.
 */
function renderLogRow(s: AgentStep, i: number, t0: number): HTMLElement {
  if (s.kind !== "say") return renderStepRow({ step: s, index: i }, t0);
  const line = el("div", { class: "step-line" });
  const row = el("button", {
    class: "step-row step-say",
    type: "button",
    "aria-expanded": String(openSteps.has(i)),
  });
  row.dataset.step = String(i);
  // `stepKind`, not a hardcoded `k-say`: it is the one source of colour truth
  // (the ticks and the run swatches both ask it), and it answers `err` for a
  // narration step flagged as one — which the literal could not.
  row.append(el("span", { class: "step-dot k-" + stepKind(s) }));
  row.append(el("span", { class: "step-t" }, stepOffsetLabel(s.ts, t0)));
  row.append(el("b", { class: "step-tool" }, "says"));
  // PLAIN TEXT, on one clipped line — and a text node either way (el() appends
  // strings as text), because this is transcript prose. The markdown renderer
  // gets its turn when the row is opened; a heading's `##` markers and a fenced
  // block inside a 12px row would be noise where a first line is wanted.
  row.append(el("span", { class: "step-what step-say-what" }, logSayLine(s)));
  row.addEventListener("click", () => toggleStep(i));
  line.append(row);
  if (openSteps.has(i)) line.append(renderStepExpand(i));
  return line;
}

/** How much of a narration a row shows before the CSS clips it. */
const LOG_SAY_LINE = 300;

/** A narration's first line, whitespace collapsed — or its size when the
 *  response budget kept only that (`AgentStep.textChars`). */
function logSayLine(s: AgentStep): string {
  const text = s.text?.trim();
  if (!text)
    return s.textChars ? `narration omitted (${s.textChars.toLocaleString()} chars)` : "";
  // Collapsed BEFORE the cut, so a step whose prose opens with a blank line or a
  // 40-space indent does not spend its whole row on whitespace. The lone-surrogate
  // guard is the same one the tooltip and the text blocks use.
  const flat = text.replace(/\s+/g, " ");
  return flat.length > LOG_SAY_LINE
    ? flat.slice(0, LOG_SAY_LINE).replace(LONE_HIGH_SURROGATE_END, "") + "…"
    : flat;
}

/** The chips and the rows that pass the filter, into `list`. */
function fillLogList(list: HTMLElement, steps: AgentStep[]): void {
  const nodes: HTMLElement[] = [renderLogChips(logChips(steps))];
  for (const [i, s] of steps.entries())
    if (passesLogFilter(s, logFilter)) nodes.push(renderLogRow(s, i, sheetStepT0));
  list.replaceChildren(...nodes);
}

/** Repaint the list in place — what a chip press and a tick's reveal each need. */
function paintLogList(): void {
  const list = sheetBody?.querySelector<HTMLElement>(".log-list");
  const steps = sheetDetail?.steps;
  if (list && steps) fillLogList(list, steps);
}

/**
 * The Log for one agent: the filtered list, and the report sticky beside it.
 *
 * THE REPORT IS IN THE SIDE COLUMN AND NOT ABOVE THE LIST, which is the whole
 * point of this layout being a second one. The Story pins the report at the top
 * of a feed the reader scrolls away from; here the list is the thing being
 * scrolled — 226 rows of it — and a report that scrolled off after the first
 * screen would leave the reader matching rows against something they can no
 * longer see. Sticky, it stays the question every row is being read against.
 */
function renderLog(
  d: AgentDetail,
  s: TimelineSpan,
  onToggle: (which: "prompt" | "result") => void,
): HTMLElement {
  const steps = d.steps!;
  sheetStepT0 = Date.parse(steps[0]!.ts);
  // The Log has no chapters, and saying so is load-bearing: `revealStep` opens
  // the run a step is folded into, and a stale chapter list from the Story would
  // have it open a run in a list that is not on screen.
  sheetChapters = [];

  const wrap = el("div", { class: "log" });

  // THE SIDE COLUMN IS APPENDED FIRST, and the stylesheet moves it right with
  // `order` (see `.log-side`). Reading order and focus order come from the DOM
  // whatever the grid does with the boxes: with the list first, the report's own
  // `expand` was focus stop 233 of 236 — 226 step rows between a keyboard reader
  // and the thing they opened the sheet to read (WCAG 1.3.2 / 2.4.3). This is
  // also the order the Story reads in, and the order the narrow layout stacks
  // in, so all three now agree.
  const side = el("div", {
    class: "log-side",
    // A SCROLLER AND THEREFORE A CONTROL, on exactly the argument `.sheet-body`
    // carries: it is sticky, so the body cannot scroll it, and it holds a
    // report + a 40-file rail + a delegation prompt (3,245px, measured, inside a
    // 660px port). Without a tab stop its lower two thirds were reachable by
    // pointer alone.
    tabindex: "0",
    role: "region",
    // Named after what is IN it, so the main loop's column is not announced as
    // holding a report it never filed — same substitution `statusText` makes.
    "aria-label": `${reportLabel(sheetIsMain)} and standing facts`,
  });
  // The report card STAYS in the Log: this layout has no prompt chapters and so
  // no reply card for it to repeat, and it is the question every row here is
  // being read against.
  const report = renderReportBlock(d, s, onToggle);
  if (report) side.append(report);
  // The same notes the Story puts under its report, in the same words — see
  // `PREVIEWS_CUT`.
  for (const note of [previewsCutNote(d), feedCutNote(d)]) if (note) side.append(note);
  side.append(renderRail(d, "log-rail"));
  // Suppressed for the main loop in BOTH layouts — see `renderStory`.
  if (!sheetIsMain) side.append(renderPromptBlock(d, onToggle));
  wrap.append(side);

  const list = el("div", { class: "log-list" });
  fillLogList(list, steps);
  wrap.append(list);
  return wrap;
}

// --- The ribbon --------------------------------------------------------------

/** `pref.ts` key for the spacing mode — the only sanctioned localStorage path. */
const RIBBON_TIME_PREF = "agentRibbonTime";
/** Even spacing (one tick each) vs real-time spacing. Toggled by `T`. */
let ribbonTimeMode = readPref(RIBBON_TIME_PREF) === "1";
/** The strip's slot, so `T` and a resize can repaint it and nothing else. */
let sheetRibbon: HTMLElement | null = null;
/** The detail on screen, for those same repaints. */
let sheetDetail: AgentDetail | null = null;
/**
 * …and the failure that came with it, held for the same reason.
 *
 * A layout switch repaints the body from what is already in hand, and the body
 * an error paints is not the body `null` paints ("Error: …" versus "Loading
 * prompt…"). Without this, switching layouts over a failed fetch replaced the
 * error with a skeleton that would never resolve.
 *
 * THAT SWITCH IS UNREACHABLE TODAY, and the field is kept anyway. The pair goes
 * `aria-disabled` whenever `stepRowsRender` is false — which a failed fetch
 * always is, since `d` is null — and `pickLayout` refuses on the same predicate,
 * so no press can reach `paintBody` over an error. What the field buys is that
 * the two arguments `paintBody` takes stay the pair the body is actually painted
 * from: any future repaint that is not a button press (a retry, a live refresh)
 * gets the error rather than a skeleton, without having to rediscover this.
 * `paintLayoutButtons` also reads it, to tell a transport failure apart from a
 * transcript that could not be read.
 */
let sheetError: unknown = null;
/** The step a tick last revealed, so the tick stays marked across repaints. */
let sheetSelStep = -1;

/** `.ribbon-wrap`'s own padding per side, wide and narrow, and the sheet border. */
const RIBBON_PAD = 16;
const RIBBON_PAD_NARROW = 10;
const SHEET_BORDER = 1;
/** The smallest strip worth laying ticks in — the floor under every estimate. */
const RIBBON_MIN_W = 120;

/**
 * The strip's own box, measured off the node the ticks go into.
 *
 * THE STRIP, NOT THE SHEET, and that is the fix rather than an implementation
 * detail: the sheet-minus-padding version hardcoded a 16px pad while
 * `.ribbon-wrap` drops to 10px under the stylesheet's 560px media query, so
 * every phone-width plan was computed against 12px more room than existed and
 * the comment claiming it was "measured off the live sheet" was measuring
 * something else. `.ribbon` carries no padding and no border of its own, so its
 * rect IS the tick canvas, in both themes and at every width, with no arithmetic
 * to get wrong.
 *
 * THE HEIGHT IS MEASURED FOR THE SAME REASON. It is the range the duration
 * encoding is drawn in (`tickHeight`), the stylesheet gives it two values, and
 * the strip is `overflow: hidden` — so a plan built for the wrong one does not
 * error, it silently flattens every step past a third of `maxDur` onto the same
 * clipped mark.
 *
 * The RECT and not `clientWidth`, because the width is a bound and `clientWidth`
 * ROUNDS: at a 1440px window the strip is 1342.66px and `clientWidth` reports
 * 1343, so a time-mode tick placed at the far end landed 0.34px past the edge
 * and was clipped. Floored, always.
 *
 * The fallbacks are for a DOM with no layout (happy-dom measures everything as
 * 0): the sheet is `inset: 2.2vh 2.2vw`, so the viewport gives the same answer
 * the browser will — and the padding and height it subtracts key on the same
 * breakpoint the stylesheet does, so the estimate is narrow when the real one is.
 */
function ribbonBox(strip: HTMLElement): { width: number; height: number } {
  const rect = strip.getBoundingClientRect?.();
  if (rect && rect.width && rect.height)
    return { width: Math.max(RIBBON_MIN_W, Math.floor(rect.width)), height: Math.floor(rect.height) };
  const vw = window.innerWidth || 1200;
  const narrow = vw <= RIBBON_NARROW_MAX;
  const pad = narrow ? RIBBON_PAD_NARROW : RIBBON_PAD;
  const outer = Math.round(vw * 0.956) - SHEET_BORDER * 2;
  return {
    width: Math.max(RIBBON_MIN_W, outer - pad * 2),
    height: narrow ? RIBBON_H_NARROW : RIBBON_H,
  };
}

/**
 * Whether the STORY a tick reveals into is on screen for this response.
 *
 * `renderSheetBody` branches on this same call, so the two cannot disagree: the
 * ribbon draws exactly when there are chapters to scroll to, because a tick with
 * nothing to reveal is a control that does nothing — a pointer cursor, a hover outline
 * and a click that silently no-ops. Two paths in `renderSheetBody` reach that:
 * the row-1 early return (no prompt and no report, which returns before the feed
 * however many steps came back) and `stepsReason` winning while `steps[]` is
 * non-empty. Both are latent on this corpus and neither is guarded by "are there
 * steps", which is why the ribbon asks the body's question instead of its own.
 */
function stepRowsRender(d: AgentDetail | null): boolean {
  if (!d || d.stepsReason !== undefined) return false;
  // THE PROMPT/REPORT TEST DOES NOT APPLY TO THE MAIN LOOP, which is the one
  // relaxation this predicate takes. Main mode is `prompt: null` BY DESIGN (it
  // was not delegated) and a session whose last turn ended on a tool call has no
  // `result` either — so the row-1 early return would refuse a 387-step feed on
  // the grounds that a delegation prompt it can never have is missing.
  //
  // Keyed on the RESPONSE's `agentId`, which the route echoes, so the answer is
  // a fact about the payload rather than about which sheet is open. The
  // `stepsReason` clause above is untouched on purpose: a read that failed still
  // has no story, and relaxing that one would paint a Story over a partial feed
  // instead of the empty state that explains it.
  if (d.agentId !== MAIN_AGENT && !d.prompt && !d.result) return false;
  return (d.steps?.length ?? 0) > 0;
}

/** A tick's tooltip: when, what, and how many steps it stands for. */
function tickTitle(steps: AgentStep[], index: number, count: number, t0: number): string {
  const s = steps[index];
  if (!s) return "";
  const what = s.kind === "tool" ? `${s.tool ?? "tool"} ${s.summary ?? ""}` : `says ${s.text ?? ""}`;
  // The same lone-surrogate guard the other two slices in this file use: a cut
  // at 70 UTF-16 units can land inside a surrogate pair, and half a pair is a
  // replacement glyph in the tooltip of a step whose summary contains an emoji.
  const cut = what.trim().slice(0, 70).replace(LONE_HIGH_SURROGATE_END, "");
  const head = `${stepOffsetLabel(s.ts, t0)} · ${cut}`;
  return count > 1 ? `${head} (+${count - 1} more steps)` : head;
}

/**
 * The strip: one tick per step (or per bucket), colour by work kind, height by
 * duration.
 *
 * THE TICKS ARE NOT CONTROLS, and the `aria-hidden` on their row is deliberate.
 * They are a graphic shortcut into the feed, and putting 226 buttons in a modal
 * dialog's tab cycle would mean a keyboard reader Tabs 226 times to reach the
 * report — while everything the ribbon encodes (kind, order, duration, errors)
 * is already a row in the feed below, which IS reachable. The caption above them
 * stays readable, because "1 tick = 3 steps" is a fact about the chart that a
 * reader who cannot see it still needs.
 *
 * BUILT IN TWO PHASES, and it has to be: the plan is computed from the strip's
 * MEASURED box (see `ribbonBox`), and a detached node has no box. So the shell —
 * caption slot, legend, empty strip — goes into the document first, and
 * `fillRibbon` measures it and writes the ticks and the caption text, which is
 * the one part of the caption that depends on the plan (`1 tick = 3 steps`).
 *
 * Nothing flashes in between: both phases run inside the same task, before the
 * browser paints.
 */
function renderRibbonShell(steps: AgentStep[]): {
  wrap: HTMLElement;
  caption: HTMLElement;
  strip: HTMLElement;
} {
  const wrap = el("div", { class: "ribbon-wrap" });

  const top = el("div", { class: "ribbon-top" });
  const caption = el("span", {});
  top.append(caption);
  // ROW 4 of the empty-state table: steps, but not one tool call among them (739
  // agents corpus-wide). The ticks still draw — a narration-only agent has a
  // shape, and they are still the way into its rows — but the legend would be
  // six colours for a ribbon that can only ever be one, so it is replaced by the
  // fact it is hiding.
  const hasTools = steps.some((s) => s.kind === "tool");
  if (!hasTools) {
    top.append(el("span", { class: "ribbon-none" }, "this agent called no tools"));
  } else {
    const legend = el("span", { class: "ribbon-legend" });
    for (const { kind, label } of RIBBON_LEGEND) {
      const item = el("span", {});
      item.append(el("i", { class: "k-" + kind }), label);
      legend.append(item);
    }
    top.append(legend);
  }
  wrap.append(top);

  const strip = el("div", {
    class: ribbonTimeMode ? "ribbon ribbon-time" : "ribbon",
    "aria-hidden": "true",
  });
  // One delegated listener for up to ~470 ticks, bound to the strip once.
  strip.addEventListener("click", (e) => {
    const hit = (e.target as HTMLElement | null)?.closest?.("[data-step]") as HTMLElement | null;
    if (!hit) return;
    const i = Number(hit.dataset.step);
    if (Number.isInteger(i)) revealStep(i);
  });
  wrap.append(strip);
  return { wrap, caption, strip };
}

/** Phase two: measure the strip, plan against it, write the ticks and caption. */
function fillRibbon(steps: AgentStep[], caption: HTMLElement, strip: HTMLElement): void {
  const box = ribbonBox(strip);
  const plan = ribbonPlan(steps, box.width, ribbonTimeMode, box.height);
  caption.textContent = ribbonLabel(plan, steps.length);
  const t0 = Date.parse(steps[0]!.ts);
  const ticks: HTMLElement[] = [];
  for (const t of plan.ticks) {
    const tick = el("div", { class: "tick k-" + t.kind });
    tick.dataset.step = String(t.step);
    tick.style.height = t.height + "px";
    if (t.left !== undefined) {
      tick.style.left = t.left + "px";
      tick.style.width = TIME_TICK_W + "px";
    }
    // BY BUCKET RANGE, not by representative. A repaint after a resize re-plans
    // with a different `perTick`, so every bucket has a new representative and
    // `t.step === sheetSelStep` matched nothing — the reader's selection just
    // disappeared mid-drag. The tick whose range CONTAINS the selected step is
    // the same tick in any plan.
    if (sheetSelStep >= 0 && t.from <= sheetSelStep && sheetSelStep < t.to)
      tick.classList.add("sel");
    tick.title = tickTitle(steps, t.step, t.count, t0);
    ticks.push(tick);
  }
  strip.replaceChildren(...ticks);
}

/**
 * Show step `i` where it LIVES — the click a tick answers.
 *
 * Not "open a pane": the ribbon's job is to be an index into the feed, and
 * swapping the reader into a detail view would lose the surroundings that make
 * the tick they clicked mean anything. A bucketed tick reveals the step that
 * decided its colour (`representative` in ribbon.ts).
 *
 * EACH LAYOUT HIDES ITS TARGET DIFFERENTLY, which is what the work before the
 * lookup is for.
 *
 * In the STORY a tool step lives inside a run that is collapsed by default, so
 * the run is opened first — a tick whose step has no node is a control that does
 * nothing. A NARRATION step is not a row at all there: it is the chapter's own
 * heading, which carries the same `data-step`. And the one narration the fold
 * drops (the trailing chapter that IS the report) still has a tick, so it lands
 * on the report card, where its text is.
 *
 * In the LOG every step has a row, so the only thing that can hide one is the
 * reader's own filter — and THE FILTER GIVES WAY: a tick is a reader pointing at
 * that step, which is a stronger statement of intent than a chip they pressed
 * earlier, and the alternative is a tick that silently does nothing. Dropping
 * back to `everything` is also the one move that cannot fail, whatever the step
 * is: picking "the chip this step would pass" would put the reader on a filter
 * they never chose, and there is often more than one.
 */
function revealStep(i: number): void {
  sheetSelStep = i;
  for (const n of sheetRibbon?.querySelectorAll<HTMLElement>(".tick") ?? [])
    n.classList.toggle("sel", n.dataset.step === String(i));
  const filtered = sheetDetail?.steps?.[i];
  if (sheetLayout === "log" && filtered && !passesLogFilter(filtered, logFilter)) {
    logFilter = LOG_ALL;
    paintLogList();
    // SAID OUT LOUD, like a chip press — and this one more than a chip press: the
    // reader did not ask for the filter to come off, so a screen reader that is
    // not told is a reader whose list silently went back to 226 rows.
    const steps = sheetDetail?.steps;
    if (steps) announceLogFilter(steps);
  }
  const ci = chapterOfStep(i);
  if (ci !== null && !openRuns.has(ci)) {
    openRuns.add(ci);
    paintRun(ci);
  }
  const row =
    sheetBody?.querySelector<HTMLElement>(
      `.step-row[data-step="${i}"], .chapter[data-step="${i}"]`,
    ) ?? sheetBody?.querySelector<HTMLElement>(".report-card");
  if (!row) return;
  for (const n of sheetBody!.querySelectorAll(".step-flash")) n.classList.remove("step-flash");
  if (typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "center" });
  // Reading a layout property between the remove and the add restarts the
  // animation when the SAME row is revealed twice; without it the second click
  // does nothing visible.
  void row.offsetHeight;
  row.classList.add("step-flash");
}

/**
 * Repaint the strip alone — what `T` and a window resize each need.
 *
 * The slot is emptied rather than left holding an empty strip when there is
 * nothing to draw: an empty `.ribbon-wrap` is a bordered zero-height box, which
 * reads as a chart that failed to render rather than as an absence.
 */
function paintRibbon(): void {
  if (!sheetRibbon) return;
  const steps = sheetDetail?.steps;
  if (!stepRowsRender(sheetDetail) || !steps) {
    sheetRibbon.replaceChildren();
    return;
  }
  const { wrap, caption, strip } = renderRibbonShell(steps);
  // Into the document BEFORE the plan: `ribbonBox` measures this strip.
  sheetRibbon.replaceChildren(wrap);
  fillRibbon(steps, caption, strip);
}

/**
 * The sheet's BODY for one agent: its report, its delegation prompt, and the
 * five empty states.
 *
 * EMPTY-STATE PRECEDENCE — 5 → 1 → 2 → 3 → 4, first match wins:
 *
 *  5. `stepsReason` set → the STEPS half's own sentence, never `AGENT_REASONS`'s
 *     prompt-shaped one. It takes the place of the feed; when there is no prompt
 *     and no report either it takes the place of row 1 as well, which is the
 *     order above and is the real fallback agent
 *     (`aside_question-f369fdb0eea526ca`) exactly. What it must NOT do is
 *     swallow a report: an agent whose prompt was recovered from its launching
 *     `Task` call carries both a prompt and this reason, so "first match wins"
 *     is scoped to the case where row 1 would have been the answer anyway.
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
 *  4. Steps but no TOOL steps — the ribbon's own labelled state, and the one row
 *     of the table that is not in this function (see `renderRibbon`).
 */
function renderSheetBody(
  s: TimelineSpan,
  d: AgentDetail | null,
  error: unknown,
  onToggle: (which: "prompt" | "result") => void,
): HTMLElement {
  const box = el("div", { class: "agent-detail" });
  // A body that is not the story owns no chapters — left set, a tick clicked
  // after a J step onto a feedless agent would open a run in a list that is no
  // longer on screen.
  sheetChapters = [];

  if (error !== null) {
    box.append(el("div", { class: "warn" }, `Error: ${errorText(error)}`));
    return box;
  }
  if (!d) {
    box.append(el("div", { class: "muted" }, "Loading prompt…"));
    return box;
  }

  // THE READER'S LAYOUT, on exactly the predicate the ribbon draws on
  // (`stepRowsRender`): the two must agree, or a tick is a control that scrolls
  // to nothing. Which of the two it is is `sheetLayout`'s to say and nothing
  // else's — the choice is the same for every agent in the session.
  if (stepRowsRender(d)) {
    const log = sheetLayout === "log";
    box.classList.add(log ? "log-layout" : "story-layout");
    box.append(log ? renderLog(d, s, onToggle) : renderStory(d, s, onToggle));
    return box;
  }

  // Everything below is the sheet WITHOUT a feed — the four remaining rows of
  // the empty-state table, plus the plain report/prompt pair they sit around.
  //
  // ROWS 2 AND 3 ARE WRITTEN TWICE, here and in `renderReportBlock` /
  // `renderPromptBlock` (which the Story and the Log share), and neither copy
  // can be deleted: an agent WITH a feed never reaches this code and an agent
  // without one never reaches those. Same sentences on purpose — change one
  // wording and you have to change the other, or the same absence gets two
  // different names depending on whether the agent happened to call a tool.
  const tools = Object.entries(d.toolCounts ?? {}).sort((x, y) => y[1] - x[1]);
  const think = d.thinkTurns ?? 0;
  if (tools.length || think) {
    const row = el("div", { class: "agent-tools" });
    for (const [name, n] of tools) row.append(el("span", { class: "pill" }, `${name} ×${n}`));
    // ONE pill for the whole run, never a row per block: `thinkTurns` counts
    // thinking LINES, and this route deliberately does not serve their prose —
    // there would be nothing on the row but the word "thought".
    if (think) row.append(el("span", { class: "pill" }, `⋯ thought ×${think.toLocaleString()}`));
    box.append(row);
  }

  // ROW 5 as the whole body — above row 1, and only where row 1 would otherwise
  // have answered. See the precedence note.
  const stepsGone = d.stepsReason !== undefined;
  if (stepsGone && !d.prompt && !d.result) {
    box.append(
      el("div", { class: "agent-empty step-empty" }, stepsReasonText(d.stepsReason, sheetIsMain)),
    );
    return box;
  }

  // ROW 1. The tool histogram above still stands (it is a fact about the run,
  // read from the parent's transcript, and survives the agent's own file being
  // gone) — but nothing else is said, so the reason is not competing with a
  // "no final report" line for the reader's attention.
  if (!d.prompt && !d.result) {
    box.append(el("div", { class: "agent-empty" }, agentReasonText(d.reason, sheetIsMain)));
    return box;
  }

  // Result FIRST: it is the answer, the prompt is the question you already
  // asked. (The blocks were the other way round in v1, which put a 3000-char
  // rubric between the click and the finding.)
  //
  // …and the main loop's is a REPLY, not a result filed for anyone — the same
  // substitution `renderReportCard` makes one layout over.
  if (d.result) {
    box.append(
      agentTextBlock(sheetIsMain ? MAIN_REPORT_LABEL : "Result", d.result, {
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
  } else if (!sheetIsMain) {
    // ROW 2. Inside a labelled Prompt block, so the sentence is visibly ABOUT
    // the prompt and not about the agent.
    //
    // SUPPRESSED FOR THE MAIN LOOP, on the argument `renderStory` makes for both
    // its layouts: it was not delegated, so `prompt: null` is the design and a
    // "Prompt" heading over a reason line is a failure reported about a thing
    // that was never supposed to exist. Latent today — the route nulls `result`
    // in every branch that sets a `reason` — but this is the one seam that would
    // print it, and it is a main response with a reply and no feed away.
    const block = el("div", { class: "agent-block" });
    block.append(el("div", { class: "agent-block-label" }, "Prompt"));
    block.append(el("div", { class: "agent-empty" }, agentReasonText(d.reason, sheetIsMain)));
    box.append(block);
  }

  // Row 5's sentence in the story's place. There is no third case here: a
  // response that HAS steps took the story path at the top of this function.
  if (stepsGone) {
    const block = el("div", { class: "agent-block" });
    block.append(el("div", { class: "agent-block-label" }, "Steps"));
    block.append(
      el("div", { class: "agent-empty step-empty" }, stepsReasonText(d.stepsReason, sheetIsMain)),
    );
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
/**
 * The agent half of that key, as a STRING — `MAIN_AGENT` for the main loop.
 *
 * `sheetSpan.agentId` is not it, and the difference is the seam this whole
 * feature turns on: the span's id stays `null` for the main loop (the chart's
 * `isMain` test and `rowEffort`'s main-row lookup are both that null), while
 * every place that needs a KEY — the two fetch URLs, the detail and step caches,
 * the hash, `data-agent-bar`, the effort pill, the J/K order — needs a string.
 * Derived once here, at open, so no call site has to remember to derive it.
 */
let sheetAgentKey: string | null = null;
/** Whether the sheet on screen is the MAIN LOOP rather than a subagent. */
let sheetIsMain = false;
/**
 * The session half of that key on its own — what the single-step fetch needs.
 *
 * Split out rather than parsed back off `sheetOpenKey`: a session id is a
 * server-supplied string and splitting on `:` is the kind of thing that works
 * until one contains a colon.
 */
let sheetSessionId: string | null = null;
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
let sheetResizeHandler: (() => void) | null = null;
/** Coalesce a window drag into one ribbon re-plan per settled size. */
const RIBBON_RESIZE_MS = 150;
let ribbonResizeTimer: ReturnType<typeof setTimeout> | undefined;
let sheetInerted: Element[] = [];
/**
 * Whether THIS sheet is one of the holders of the shared scroll lock.
 *
 * A boolean, not the saved overflow string it used to be: the page's own value
 * belongs to whichever dialog locked FIRST, and is `webshared.ts`'s to keep.
 * All this needs to know is whether it owes a release — which makes the open
 * path idempotent, where the old unconditional capture would have stamped
 * `"hidden"` over the outer value on a re-open without a close.
 */
let sheetHoldsScrollLock = false;
/**
 * THE LIVE REGION, and it is a node of its own rather than the body.
 *
 * `aria-live` used to sit on `.sheet-body`, which announced the ENTIRE report on
 * every change — and J/K changes it per press, so walking ten agents queued ten
 * reports at a screen reader. A live region has to be small enough to be worth
 * interrupting for: this one carries the agent's type and its headline counts,
 * which is what actually changed. The report itself is read on demand, from the
 * body, which the reader can reach and scroll.
 *
 * Visually hidden, and created ONCE in `mountSheet` — a live region that is
 * replaced rather than rewritten is a new node with content, which assistive
 * technology is not obliged to announce at all.
 */
let sheetStatus: HTMLElement | null = null;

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
 *
 * EXCEPT THE SEARCH PALETTE, which is a dialog ABOVE this one and mounts on
 * `document.body` — so the walk to `<body>` finds it as a sibling and marks it
 * `inert`. Not hypothetical: ⌘K over an open sheet, then any timeline rebuild
 * (a poll, a resize), and the palette the reader was typing into went dead —
 * field unfocusable, chips unclickable, nothing on screen saying why. The sheet
 * is not the top layer while the palette is up, and a modal must not disable the
 * modal over it.
 *
 * THE WINDOW PICKER IS NOT CARVED OUT, mutually — see `applyPickerInert` in
 * `webclient.ts`, which does not carve this sheet out either. Safe today only
 * because the two cannot coexist (the picker's chip never renders on the routes
 * this sheet opens from); if that ever changes, add each other's classes to
 * both walks or the two modals inert each other.
 */
function applyInert(): void {
  clearInert();
  let cur: Element | null = sheetRoot;
  while (cur && cur.parentElement) {
    const parent: HTMLElement = cur.parentElement;
    for (const sib of [...parent.children]) {
      if (sib === cur || sib === sheetScrim || sib === sheetRoot) continue;
      if (sib.classList.contains("sp-palette") || sib.classList.contains("sp-scrim")) continue;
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
  // The KEY and not the span's id, or J/K would refuse to move off the main loop
  // — whose `agentId` is null — while the traversal set that leads with it says
  // otherwise.
  const current = sheetAgentKey;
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
    // Re-stated at every open (see `openAgentSheet`), because the main loop and
    // a subagent are not announced the same way and this node outlives both.
    "aria-label": SHEET_BODY_LABEL,
    // NO `aria-live` HERE. Loading → content and one agent → the next are both
    // silent DOM swaps under a dialog that never re-opens, so something has to
    // announce them — but announcing them from this node means announcing a
    // 25,700-char report, and a J/K walk queues one per press. `sheetStatus`
    // below is that announcement, cut down to what changed.
  });
  sheetStatus = el("div", { class: "sheet-status", "aria-live": "polite" });
  // The slot the ribbon paints into. Created empty and kept across paints so
  // `T`, a resize and a late response all have somewhere to write.
  sheetRibbon = el("div", { class: "sheet-ribbon" });

  mount.append(sheetScrim, sheetRoot);

  if (!sheetHoldsScrollLock) {
    lockBodyScroll();
    sheetHoldsScrollLock = true;
  }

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
    // NOR WITH A MODIFIER HELD. Every binding below is a bare letter, and a bare
    // letter is what they mean: Cmd+T / Ctrl+T is "new tab" in every browser on
    // this page, and it was flipping the ribbon's spacing mode AND persisting
    // that flip to localStorage on the way out — so the reader came back to a
    // page whose chart had silently re-spaced itself. Cmd+K, Ctrl+J and Alt+J
    // are all bound by something (browsers, the OS, extensions) too.
    if (e.metaKey || e.ctrlKey || e.altKey) return;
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
      return;
    }
    // T: even spacing ↔ real time. The ribbon alone repaints — the report under
    // it has not changed, and rebuilding it would drop the reader's scroll.
    if (e.key === "t" || e.key === "T") {
      e.preventDefault();
      ribbonTimeMode = !ribbonTimeMode;
      writePref(RIBBON_TIME_PREF, ribbonTimeMode ? "1" : "0");
      paintRibbon();
    }
  };
  document.addEventListener("keydown", sheetKeyHandler);

  // A resize changes how many ticks fit, which changes the BUCKETING — and in
  // time mode the tick positions are px measured against a width that has just
  // moved. The timeline's own resize rebuild cannot do this for us: the rebuild
  // rule (see `openAgentSheet`) makes it a deliberate no-op for an open sheet.
  //
  // DEBOUNCED, on the same constant and for the same reason the chart's own
  // resize path is (`observeChartWidth` in chartwidth.ts): a window drag fires
  // this dozens of times a second, and each call re-plans 892 steps and rebuilds
  // up to ~470 nodes. Coalesced into one repaint per settled size. No
  // leading-edge call — unlike the chart there is no first-measurement
  // correction to make, because the strip is already drawn at the old width and
  // stays legible while the drag is in flight.
  sheetResizeHandler = () => {
    clearTimeout(ribbonResizeTimer);
    ribbonResizeTimer = setTimeout(() => {
      if (!sheetRoot?.isConnected) return;
      paintRibbon();
      // The report card's clamp is measured, so a resize can change the answer.
      // Re-asked here rather than left at whatever the width at open time said —
      // in the one direction it can still answer. See `fitReportClamp`.
      fitReportClamp();
    }, RIBBON_RESIZE_MS);
  };
  window.addEventListener("resize", sheetResizeHandler);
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
  // The TEXT is tested, not the whole label: `formatRowEffort` returns "" for a
  // `known: true` effort it has no word for, and `"" + " effort"` is a truthy
  // string — so that case rendered a pill reading just " effort", which is the
  // wrong pill rather than no pill.
  const text = eff && eff.known ? formatRowEffort(eff) : "";
  const label = text ? text + " effort" : "";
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
  // The <h2>, not its wrapper row: the effort pill is part of the agent's
  // identity and belongs inside the node `aria-labelledby` names.
  const heading = sheetRoot.querySelector<HTMLElement>(".sheet-heading");
  // The SENTINEL, not `sheetSpan.agentId`: the span's id is null for the main
  // loop, and `null` here means "no pill at all" rather than "the main row's
  // effort" — which `/api/session-extras` does carry, as `main`.
  if (heading) paintEffortPill(heading, sheetAgentKey);
}

/** One label/value pair of the header's stat strip. */
function stat(k: string, v: string): HTMLElement {
  return el("div", { class: "sheet-stat" }, el("div", { class: "k" }, k), el("div", { class: "v" }, v));
}

/**
 * How many tool calls this agent made, from the DETAIL half's histogram.
 *
 * `toolCounts` and not `steps.filter(kind === "tool")`, even though the ribbon
 * is drawn from the steps: the route makes the detail half authoritative for
 * this key (the two collectors agreed on 297 of 297 real agents, so it is a
 * tie-break), and it is the only one of the two that still has a number when the
 * feed is missing — a fallback agent's histogram comes from the parent's
 * transcript and survives its own lines being gone.
 */
function toolCallCount(d: AgentDetail): number {
  let n = 0;
  for (const v of Object.values(d.toolCounts ?? {})) if (Number.isFinite(v)) n += v;
  return n;
}

/**
 * Whether the FEED's counts — steps and files — are facts about this agent.
 *
 * `d.steps` alone is not that question, and answering it that way is how the
 * header came to state "0 steps · 0 files" over a body saying the steps were
 * unreadable: the route always ships `steps: []`, so an unreadable feed arrives
 * as an empty array with a `stepsReason` beside it, and an empty array read as
 * "zero steps" turns "we do not know" into a measurement. The header does not
 * get to be more confident than the body.
 */
function feedCountsKnown(d: AgentDetail): boolean {
  return d.stepsReason === undefined && Array.isArray(d.steps);
}

/**
 * Whether the TOOL-CALL count is a fact, which is a different question again.
 *
 * It is sourced from `toolCounts`, and the route makes the DETAIL half
 * authoritative for that key (see its merge comment) — a histogram read from the
 * PARENT's transcript, which survives the agent's own lines being gone. So it
 * outlives the feed, and gating it on the feed would hide a number that is
 * known. What it cannot survive is having nothing to say: an empty histogram
 * with no feed to corroborate it is "unknown", not "zero".
 */
function toolCallsKnown(d: AgentDetail): boolean {
  return feedCountsKnown(d) || Object.keys(d.toolCounts ?? {}).length > 0;
}

/**
 * The stat strip. The span's own numbers always; the feed's three — steps, tool
 * calls, files — only once the response is in hand.
 *
 * Rebuilt rather than patched when the detail lands, because those three arrive
 * in the MIDDLE of the strip (messages · steps · tool calls · files · duration ·
 * cost · …) and appending them would have put the feed's counts after the clock.
 */
function statStrip(s: TimelineSpan, d: AgentDetail | null): HTMLElement {
  const a = Date.parse(s.startIso);
  const b = Date.parse(s.endIso);
  // One duration formatter across the app: the session list said "2 h" where
  // this said "2.0 h" for the same span. "instant" stays a special case — a
  // zero-length agent run is a fact about the run, not a rounded duration.
  const dur = b <= a ? "instant" : formatDurationMinutes(spanMinutes(s.startIso, s.endIso));
  const stats = el("div", { class: "sheet-stats" });
  stats.append(stat("messages", s.messages.toLocaleString()));
  if (d && feedCountsKnown(d)) stats.append(stat("steps", d.steps!.length.toLocaleString()));
  if (d && toolCallsKnown(d)) stats.append(stat("tool calls", toolCallCount(d).toLocaleString()));
  if (d && feedCountsKnown(d)) stats.append(stat("files", (d.files?.length ?? 0).toLocaleString()));
  stats.append(
    stat("duration", dur),
    stat("cost", formatUsd(s.costUSD)),
    stat("tokens", formatTokens(s.totalTokens)),
    stat(
      "clock",
      `${timelineTimeLabel(new Date(a), SHEET_CLOCK_WITH_DATE)}–` +
        `${timelineTimeLabel(new Date(b), SHEET_CLOCK_WITH_DATE)}`,
    ),
  );
  return stats;
}

/**
 * The error pill: how many tool results came back flagged, in red, on the title
 * row.
 *
 * A pill and not a stat, because it is not a measure of the run — it is the one
 * thing in this header a reader might act on, and four errors among 198 tool
 * calls is invisible as the fourth number in a strip of eight. Idempotent and
 * removable, like the effort pill beside it, since it is written again whenever
 * the detail is repainted.
 *
 * `row` is the WRAPPER, never the <h2> — see `renderSheetHead`. This pill lands
 * after the dialog has opened, and inside the labelled node that is a rename.
 */
function paintErrorPill(row: HTMLElement, d: AgentDetail | null): void {
  const existing = row.querySelector<HTMLElement>(".sheet-errs");
  const n = d?.errors ?? 0;
  if (!n) {
    existing?.remove();
    return;
  }
  const label = `${n.toLocaleString()} tool error${n === 1 ? "" : "s"}`;
  if (existing) existing.textContent = label;
  else row.append(el("span", { class: "pill pill-err sheet-errs" }, label));
}

/**
 * What the live region says. Small on purpose — see `sheetStatus`.
 *
 * It names the agent as well as the counts because J/K swaps agents without
 * re-opening the dialog, so "226 steps" alone would be a number with no subject.
 */
function statusText(s: TimelineSpan, d: AgentDetail | null, error: unknown): string {
  // Spelled out for the main loop rather than run through `gutterAgentType`,
  // which would announce the session's biggest row as "unknown agent".
  const who = sheetIsMain ? MAIN_LOOP_LABEL : gutterAgentType(s.agentType);
  if (error !== null) return `${who} — report failed to load.`;
  if (!d) return `${who} — loading.`;
  const parts = [who];
  // The same two predicates the stat strip uses, and for a stronger reason: this
  // is SPOKEN. "0 steps, 0 tool calls" announced over an agent whose feed could
  // not be read is a claim a screen-reader user has no way to check against the
  // body they have not reached yet.
  if (feedCountsKnown(d)) parts.push(`${d.steps!.length.toLocaleString()} steps`);
  if (toolCallsKnown(d)) parts.push(`${toolCallCount(d).toLocaleString()} tool calls`);
  const errs = d.errors ?? 0;
  if (errs) parts.push(`${errs.toLocaleString()} tool error${errs === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

/**
 * The header: who this agent is, the numbers this payload can state, and the
 * controls.
 *
 * Painted twice per agent — once at open from the timeline span alone (so a
 * deep-linked sheet has messages, duration and cost before its own fetch lands)
 * and once from `paintDetail` when the feed arrives with the other three.
 */
function renderSheetHead(s: TimelineSpan, d: AgentDetail | null): HTMLElement {
  const head = el("div", { class: "sheet-head" });
  const title = el("div", { class: "sheet-title" });

  // ONE VISUAL ROW, TWO NODES, and the split is what keeps the dialog's name
  // still. The <h2> is the dialog's heading and the thing `aria-labelledby`
  // names — a <div> named the dialog just as well but left the sheet with no
  // heading at all, so a reader jumping by heading landed nowhere inside it. It
  // holds the agent's IDENTITY and only that, in a fixed order that does not
  // depend on which payload landed first: type, skill, workflow, model, effort.
  //
  // The ERROR PILL is a sibling of it rather than a child. It arrives with the
  // detail fetch, and appending it into the labelled node RENAMED the dialog
  // half a second after it opened — announcing "…4 tool errors" a second time,
  // right after the live region had just said it. It is a fact about the run,
  // not part of who this agent is.
  //
  // Every child sets its own size (.agent-type 15px, .pill 11px); the
  // stylesheet's `.sheet-title-row, .sheet-heading` rule holds the h2's margin
  // and weight, so nothing about the look moves.
  const row = el("div", { class: "sheet-title-row" });
  const heading = el("h2", { class: "sheet-heading", id: SHEET_TITLE_ID });
  // The main loop is named, never typed: it has no `agent_type` and
  // `gutterAgentType(null)` answers "unknown agent" — the wrong name for the one
  // row on the chart whose identity is never in doubt. Same words the gutter
  // label uses.
  heading.append(
    el(
      "span",
      { class: "agent-type" },
      sheetIsMain ? MAIN_LOOP_LABEL : gutterAgentType(s.agentType),
    ),
  );
  if (s.skill) heading.append(el("span", { class: "pill" }, "skill: " + s.skill));
  if (s.workflowId) heading.append(el("span", { class: "pill" }, s.workflowId));
  heading.append(el("span", { class: "pill" }, modelLabel(s.model)));
  // The SENTINEL — see `refreshAgentSheetHeader`, which paints the same pill.
  paintEffortPill(heading, sheetAgentKey);
  row.append(heading);
  paintErrorPill(row, d);
  title.append(row);

  title.append(statStrip(s, d));
  head.append(title);

  const actions = el("div", { class: "sheet-actions" });
  // THE PAIR IS ONE CONTROL, and both halves are always rendered: whichever is
  // pressed, the other is the answer to "what else can this be". They carry
  // `aria-pressed` on both and not just on the live one — a lone
  // `aria-pressed="true"` announced "pressed" with no unpressed partner
  // anywhere, which reads as a toggle that is stuck rather than as one of two
  // layouts. Their on/off, disabled and title states are all written by
  // `paintLayoutButtons`, from `data-layout`, so the open state and the repaint
  // cannot drift apart.
  const story = el("button", { class: "sheet-btn", type: "button" }, "Story");
  story.dataset.layout = "story";
  const log = el("button", { class: "sheet-btn", type: "button" }, "Log");
  log.dataset.layout = "log";
  for (const btn of [story, log])
    btn.addEventListener("click", () =>
      pickLayout(btn.dataset.layout === "log" ? "log" : "story"),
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
  // After the append, because it walks the row: at open `d` is null, so the pair
  // starts disabled and gains its state when the feed lands (`paintDetail`).
  paintLayoutButtons(actions, d);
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
  const same = sheetBodyKey === sheetOpenKey;
  const top = same ? sheetBody.scrollTop : 0;
  // …AND THE LOG'S SIDE COLUMN, which is the sheet's other scroller (see the
  // stated exception on `.sheet-body` in the stylesheet). It holds the report,
  // so the report's own "show more" is the very repaint that used to throw the
  // reader back to the top of it: measured, a side column scrolled to 300px
  // came back at 0. Same-agent rule as the body's, for the same reason.
  const sideTop = same
    ? (sheetBody.querySelector<HTMLElement>(".log-side")?.scrollTop ?? 0)
    : 0;
  sheetBody.replaceChildren(
    renderSheetBody(s, d, error, (which) => {
      if (which === "result") agentResultExpanded = !agentResultExpanded;
      else agentPromptExpanded = !agentPromptExpanded;
      paintBody(d, error);
      // The toggle destroyed the button that was pressed: without this, keyboard
      // focus falls to <body> — outside the dialog — and the reader cannot
      // collapse what they just expanded.
      //
      // `preventScroll`, because the two scroll positions were restored three
      // lines up and the browser's own "bring the focus target into view" undid
      // one of them: in the Log this button lives INSIDE `.log-side`, so
      // focusing it scrolled that column back to the card head — a side column
      // parked at 300px came back at 0 however carefully `paintBody` had saved
      // it. Nothing is hidden by this: the card grows BELOW its head, so a
      // button that was on screen when it was pressed is in the same place
      // afterwards, which is the only way it can have been pressed at all.
      sheetBody
        ?.querySelector<HTMLElement>(`.show-more[data-block="${which}"]`)
        ?.focus({ preventScroll: true });
    }),
  );
  sheetBody.scrollTop = top;
  if (sideTop) {
    const side = sheetBody.querySelector<HTMLElement>(".log-side");
    if (side) side.scrollTop = sideTop;
  }
  sheetBodyKey = sheetOpenKey;
  fitReportClamp();
}

/**
 * Drop the report card's clamp when there is nothing under it.
 *
 * MEASURED, because CSS cannot ask this question: `max-height` with a fade is
 * how the card clamps, and a two-line report renders under a 56px gradient that
 * washes the only sentence it has — with an "expand" button that expands
 * nothing. Run after the body is in the document, which is the first moment
 * `scrollHeight` means anything.
 *
 * A zero height is "no layout" (happy-dom measures everything as 0), not "it
 * fits": treated as unknown, so the clamp stays, which is the safe side.
 *
 * ONE-WAY, AND THAT ASYMMETRY IS DELIBERATE. It can drop a clamp and it can
 * never put one back, because dropping it also removes the `expand` button that
 * would be needed to undo it. So the debounced resize below re-runs this — a
 * window WIDENED after open re-flows the report shorter and the clamp goes — but
 * a window NARROWED after open leaves an already-unclamped report rendering at
 * its full length. That is the safe direction to be wrong in: the alternative is
 * a repaint that would reset the body's scroll position and collapse whatever
 * the reader had opened, on every drag of a window edge.
 */
function fitReportClamp(): void {
  const body = sheetBody?.querySelector<HTMLElement>(".report-card .card-body.clamped");
  if (!body || !body.scrollHeight || body.scrollHeight > body.clientHeight + 2) return;
  body.classList.remove("clamped");
  sheetBody?.querySelector(".report-card .show-more")?.remove();
}

/**
 * Paint EVERYTHING the response drives: the header's three feed counts and its
 * error pill, the ribbon, the live region, and the body.
 *
 * The clamp toggles inside the body call `paintBody` alone, which is the whole
 * reason these are two functions: a "show more" has not changed a single number
 * in the header, and repainting the ribbon under it would drop the tick the
 * reader had just clicked.
 */
function paintDetail(d: AgentDetail | null, error: unknown): void {
  const s = sheetSpan;
  if (!s) return;
  sheetDetail = d;
  sheetError = error;
  // A different agent's ribbon, so the previous one's selection is not carried
  // onto a tick that now means something else.
  sheetSelStep = -1;
  const head = sheetRoot?.querySelector<HTMLElement>(".sheet-head");
  if (head) {
    const row = head.querySelector<HTMLElement>(".sheet-title-row");
    if (row) paintErrorPill(row, d);
    head.querySelector(".sheet-stats")?.replaceWith(statStrip(s, d));
    // The layouts become usable exactly when the feed does — see
    // `paintLayoutButtons`. The error rides along because a transport failure
    // and an unreadable transcript are two different sentences.
    const actions = head.querySelector<HTMLElement>(".sheet-actions");
    if (actions) paintLayoutButtons(actions, d, error);
  }
  paintRibbon();
  if (sheetStatus) sheetStatus.textContent = statusText(s, d, error);
  paintBody(d, error);
}

/** Fetch (or reuse) this agent's detail and paint it behind the staleness guard. */
function loadDetail(sessionId: string, agentKey: string): void {
  const key = sessionId + ":" + agentKey;
  const uncached = uncachedDetailsOf(sessionId);
  // ONLY the FINAL cache short-circuits the fetch. It holds answers that cannot
  // change (an available agent with a report — immutable transcript history), so
  // re-asking the server for one would be a request whose answer is known.
  const cached = agentDetailCache.get(key);
  if (cached) {
    paintDetail(cached, null);
    return;
  }
  // Everything else REFETCHES on every open, which is what the panel this sheet
  // replaced did. The non-final answer already in hand is painted first so the
  // re-open is instant, but it is a starting picture and not the answer: an
  // agent that was still running when the reader last looked may have filed its
  // report since, and consulting this map instead of the network told them
  // "Still running" for the rest of the page's life. `null` here is the
  // skeleton — never a flash of empty sheet.
  paintDetail(uncached.get(key) ?? null, null);

  let req = agentDetailInFlight.get(key);
  if (!req) {
    // ONE fetch for both halves, on the SAME finality predicate the detail half
    // already decided (`cacheAgentDetail`): the merged response cannot be cached
    // on a rule of its own, and a second endpoint for the feed would have needed
    // one. See the route's own comment in routes.ts.
    req = getJSON<AgentDetail>(
      "/api/session-agent?id=" + encodeURIComponent(sessionId) +
        "&agent=" + encodeURIComponent(agentKey) + "&steps=1",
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
      if (!agentDetailCache.has(key)) rememberUncached(uncached, key, d);
      if (!stillOurs()) return;
      paintDetail(d, null);
    })
    .catch((err) => {
      if (!stillOurs()) return;
      paintDetail(null, err);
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
  opts: { preserveExpanded?: boolean; flash?: boolean; agent?: string } = {},
): void {
  // THE SENTINEL ENTERS HERE AND NOWHERE ELSE. `opts.agent` is what the chart
  // passes for the MAIN-LOOP row, whose span carries `agentId: null` and must go
  // on carrying it (`rowEffort` and the chart's own `isMain` both key on that
  // null). Everything downstream — the cache keys, the two fetch URLs, the hash,
  // `data-agent-bar`, the effort pill — uses the string derived once here.
  //
  // A span with no id and no `opts.agent` is a subagent row the payload could
  // not link: there is no transcript to fetch and nothing to open, which is what
  // this guard has always said.
  const agentKey = opts.agent ?? s.agentId;
  if (agentKey === null) return;
  const key = sessionId + ":" + agentKey;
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
  // The story's folds are per-AGENT and never preserved across one, rebuild or
  // not: they are sets of INDICES, and index 7 in the next agent's feed is a
  // different call entirely. (The rebuild rule means a rebuild does not get here
  // for the agent already open, so nothing collapses under the reader.)
  openRuns.clear();
  openSteps.clear();
  sheetChapters = [];
  // …and so is the Log's filter, for a reason of its own: the chips are built
  // from THIS agent's steps, so `tool:Skill` carried onto an agent that called
  // no Skill would be a filter with no chip to un-press and an empty list under
  // it. The LAYOUT is not per-agent and is not touched here — it is the reader's
  // and it is persisted.
  logFilter = LOG_ALL;
  sheetOpenKey = key;
  sheetSessionId = sessionId;
  sheetSpan = s;
  sheetAgentKey = agentKey;
  sheetIsMain = agentKey === MAIN_AGENT;
  sheetRestoreAgentId = agentKey;

  if (!sheetRoot) mountSheet();
  // The body node is mounted once and lives across every J/K step, so the name
  // it is announced under is re-stated here rather than at mount — the same
  // reason `statusText` re-derives its subject on every paint.
  sheetBody!.setAttribute("aria-label", sheetIsMain ? MAIN_SHEET_BODY_LABEL : SHEET_BODY_LABEL);
  // After the mount, so the sheet's own node is in the tree to be skipped — and
  // on a switch between agents too, since the chart behind may have been rebuilt
  // to get here (a J step onto a row the 40-row cap was hiding).
  applyInert();
  // `sheetStatus` first and out of flow (it is `position: absolute`), so the
  // grid still lays out head / ribbon / body as three rows. The header is built
  // from the SPAN alone here; `paintDetail` fills in the feed's counts.
  sheetRoot!.replaceChildren(sheetStatus!, renderSheetHead(s, null), sheetRibbon!, sheetBody!);
  sheetRoot!.focus();
  loadDetail(sessionId, agentKey);

  // Bar → prompt: light up the prompt row this agent was LAUNCHED from. It fires
  // at OPEN now rather than when the fetch lands: the reason it used to wait was
  // that the inline panel grew by hundreds of px under the chart when the
  // response arrived, and a flash before that growth pointed at a row about to
  // move. The sheet is an overlay and the page underneath it does not move.
  //
  // NOT FOR THE MAIN LOOP: its span starts when the SESSION starts, so
  // `promptBucketForSpan` would answer "prompt 1" on every open — a row flashing
  // to say the main loop was launched by the first thing you typed, which is
  // true of nothing and points at nothing.
  if (opts.flash !== false && !sheetIsMain) host?.flashPrompt(s.startIso);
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
  sheetSessionId = null;
  sheetSpan = null;
  sheetAgentKey = null;
  sheetIsMain = false;
  sheetRestoreAgentId = null;
  // The story's folds belong to the sheet that is going away, exactly as the
  // clamp toggles below do. The step CACHE does not: it mirrors immutable
  // transcript history and a re-open should not re-fetch what it already has.
  openRuns.clear();
  openSteps.clear();
  sheetChapters = [];
  logFilter = LOG_ALL;
  // The body node goes with the sheet, so the key it was painted for has to go
  // too — left set, the next open of that same agent would "restore" a scroll
  // position belonging to a node that no longer exists.
  sheetBodyKey = null;
  // The clamp toggles are the sheet's state now, and a closed sheet has none:
  // re-opening the same agent must start collapsed, exactly as opening any other
  // one does.
  agentResultExpanded = false;
  agentPromptExpanded = false;
  // The response the ribbon was drawn from, and the tick the reader had picked
  // out of it. Both belong to the sheet that is going away — the SPACING MODE
  // does not, which is why `ribbonTimeMode` is untouched here and persisted.
  sheetDetail = null;
  sheetError = null;
  sheetSelStep = -1;

  if (sheetKeyHandler) {
    document.removeEventListener("keydown", sheetKeyHandler);
    sheetKeyHandler = null;
  }
  if (sheetResizeHandler) {
    window.removeEventListener("resize", sheetResizeHandler);
    sheetResizeHandler = null;
  }
  // A debounced repaint outlives its sheet: resize, then close inside the
  // window, and this would fire against a torn-down slot.
  clearTimeout(ribbonResizeTimer);
  ribbonResizeTimer = undefined;
  clearInert();
  if (sheetHoldsScrollLock) {
    unlockBodyScroll();
    sheetHoldsScrollLock = false;
  }
  sheetScrim?.remove();
  sheetRoot?.remove();
  sheetScrim = null;
  sheetRoot = null;
  sheetBody = null;
  sheetRibbon = null;
  sheetStatus = null;

  if (wasOpen && opts.restoreFocus !== false && restoreId) focusOriginatingBar(restoreId);
}
