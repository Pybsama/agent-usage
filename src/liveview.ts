// The LIVE panel's rendering, lifted out of `webclient.ts` (live-nesting PR 2).
//
// WHY IT IS ITS OWN MODULE. `webclient.ts` is the browser ENTRY point, and it
// used to boot at module scope: importing it ran a route render and installed
// two polling timers, so a test that imported it painted a page, started
// fetching `/api/live` every 10s and never let the process exit. That is why
// the panel had no DOM test at all until this split, and why the nesting tree —
// the first part of this panel with real state (an expansion set, a click
// handler that routes four ways across a node the poll keeps) — could not be
// landed without pulling it out first. (The boot has since moved behind
// `mount()`, so the entry point is importable too — but this module stays the
// panel's home, and the one-way rule below is what keeps it testable.)
//
// The rule this module lives by: it imports NOTHING from `webclient.ts`. One
// import back would drag the entry point's module scope into every test that
// touches a row. Everything it needs is either here, in the pure helpers of
// `live-format.ts` / `format.ts`, or passed in as an argument.
//
// The one exception to "no state": the two module-scope Sets below, which are
// the panel's own UI state and survive the 10s re-render on purpose. `liveNode`
// — the panel element currently on screen — is NOT here: it is poll-loop state
// and stays with the poll loop in `webclient.ts`, which reaches back in through
// `setLiveRepaint`.

import { formatUsd, modelLabel, timelineTimeLabel, ymd } from "./format";
import {
  liveContextLeftPct,
  liveDuration,
  liveFolds,
  liveProjectedPct,
  liveQuietMs,
  liveStateLabel,
  reaperNote,
} from "./live-format";
import {
  IDLE_FOLD_MS as LIVE_IDLE_FOLD_MS,
  MAX_AGENTS_SEEN,
  MAX_SIGNAL_SKEW_MS,
  MAX_TOOL_RING,
} from "./livestate";

// --- Payload types (mirrors of the server's JSON) ----------------------------

interface LimitEstimate {
  costBudgetUSD: number;
  costRemainingUSD: number;
  tokenBudget: number;
  tokenRemaining: number;
}
/**
 * The hour-by-hour model's answer for one window (mirror of `Projection` in
 * `projection.ts`), or null on `Pace.projection` when none was run.
 *
 * A FAITHFUL mirror, `p10`/`p90` included — and both are optional because the
 * band is WEEKLY-CARD ONLY. `band()` in `projection.ts` is a separate function
 * from `project()`, and only the weekly call site in `limits.ts` splices its
 * result onto the projection it returns. The Fable gauge deliberately ships
 * without one: every coverage figure behind the band's width was measured on the
 * all-models weekly window, while the Fable curve runs against a calibrated
 * `(budget − offset)/100` divisor whose landing error has never been backtested.
 * So a renderer must treat the pair as present-or-absent, never as guaranteed.
 *
 * TWO SHAPES A RENDERER MUST HANDLE, both documented on the server type and
 * neither one an error case:
 *
 *   * `landing` is UNBOUNDED ABOVE — measured at 176 and 349 against the real
 *     corpus on a window two hours old, and rising without bound as the budget
 *     `usdPerPct` was back-extrapolated from shrinks. Cap the BAR, print the
 *     NUMBER; the payload is deliberately not clamped.
 *   * `points` has a SINGLE entry when the window's reset has already passed —
 *     the anchor at `now` and nothing to draw a segment with.
 */
export interface Projection {
  /** Cumulative percent by instant, `[epochMs, percent]`. `[0]` is `now`. */
  points: Array<[number, number]>;
  /** Cumulative percent at the reset. Not clamped — may exceed 100 by a lot. */
  landing: number;
  /** Whole epoch ms the curve crosses 100%, or null if it never does. */
  emptyAt: number | null;
  status: "ok" | "tight" | "over";
  /** $/h over the hours that actually burned this window. */
  ratePerRunningHour: number;
  /** $/h you may spend per RUNNING hour for the rest of the window. */
  sparePerRunningHour: number;
  /**
   * The hours that normally cost nothing, as merged `[startMs, endMs)` epoch
   * ranges across the window. The chart shades them so a flat stretch in the
   * projection reads as a night rather than as a stalled model. Only the server
   * can compute it — the profile behind it is four weeks of hourly spend.
   *
   * EPOCHS rather than the model's own 168 hour-of-week SLOT flags, so that a
   * browser in a different zone from the server shades the same instants
   * instead of the same array indices (a Los Angeles browser against an Oslo
   * server rotated the slot array by nine and shaded the curve's steepest
   * segments). May be **absent** on a payload written by an older server: treat
   * missing or empty as "no shading", never as a reason not to render.
   */
  dark?: Array<[number, number]>;
  /**
   * The P10 edge of the landing band, `[epochMs, percent]` on the SAME instants
   * as `points`. Present on the weekly card's projection and nowhere else (see
   * the type's header); absent, too, on a payload written by an older server.
   *
   * A measured 0.89 interval labelled 0.80 — the width is the resampler's
   * week-to-week spread convolved with the model's own landing error, and
   * `test/projection.test.ts` gates it (pooled ≥ 0.70, every week and every
   * leave-one-week-out holdout ≥ 0.50, median landing span ≤ 45 pp).
   */
  p10?: Array<[number, number]>;
  /** The P90 edge — see `p10`; the two are always present or absent together. */
  p90?: Array<[number, number]>;
}
/** Burn-rate pacing for one window (see `pace.ts`); null when it can't be projected. */
export interface Pace {
  elapsedSeconds: number;
  elapsedFraction: number;
  remainingSeconds: number;
  avgPctPerHour: number;
  allowancePctPerHour: number;
  recentPctPerHour: number | null;
  /** "recent" = measured over the window's tail; "average" = whole-window mean. */
  basis: "recent" | "average";
  projectedEndPercentage: number;
  /** Same projection off the whole-window average (what the bar's tick implies). */
  averageProjectedEndPercentage: number;
  exhaustsInSeconds: number | null;
  status: "ok" | "tight" | "over";
  allowanceUSDPerHour: number | null;
  recentUSDPerHour: number | null;
  allowanceTokensPerHour: number | null;
  recentTokensPerHour: number | null;
  /**
   * The hour-by-hour model for this window — the weekly all-models window and
   * the Fable gauge (which shares its reset), and null on the 5-hour window,
   * on a weekly window whose budget could not be back-extrapolated yet, and on
   * the Fable gauge whenever the weekly window it borrows its reset from is
   * itself absent.
   *
   * ADDITIVE. Every field above keeps its straight-line-rate value whether or
   * not this is populated, so a card reads it to adopt the model and ignores it
   * to keep drawing what it draws today.
   */
  projection: Projection | null;
}
export interface LimitWindow {
  usedPercentage: number;
  resetsAt: number;
  resetsInSeconds: number;
  estimate: LimitEstimate | null;
  pace: Pace | null;
}
/**
 * The /api/limits envelope.
 *
 * It travels with the live types rather than staying in `webclient.ts` because
 * a live row reads it — the "% by reset" chip projects this session's burn
 * against the account's 5-hour window — and the extraction rule above forbids
 * reaching back for it. `LimitWindow` / `Pace` / `LimitEstimate` come along as
 * its parts; `webclient.ts` imports all four back for the limits panel.
 */
export interface Limits {
  snapshot: {
    host: string;
    capturedAt: string;
    ageSeconds: number;
    /** Server-side judgment: old capture OR a frozen idle-session blob. */
    stale: boolean;
    modelId: string;
    modelDisplay: string;
    fiveHour: LimitWindow | null;
    sevenDay: LimitWindow | null;
  } | null;
  fable: {
    windowStart: string;
    alignedToLimit: boolean;
    totalTokens: number;
    totalCostUSD: number;
    fableTokens: number;
    fableCostUSD: number;
    tokenShare: number;
    costShare: number;
    estimate: {
      budgetUSD: number;
      offsetUSD?: number;
      /** "calibrated" = fitted from GUI points; "config" = static seed values. */
      source?: "calibrated" | "config";
      estimatedUsedPercentage: number;
      estimatedRemainingUSD: number;
      pace: Pace | null;
    } | null;
    /** GUI calibration state for the current window (null before any point). */
    calibration: { points: number; lastAt: string | null; lastPct: number | null } | null;
  };
}
// Mirrors the /api/live envelope (server.ts + livestate.ts). The LIVE layer is
// the only panel that isn't retrospective: it is fed by status-line heartbeats
// from every machine, ~10s apart, and says what is running RIGHT NOW.
export interface LiveSession {
  sessionId: string;
  /** Normalized project path from the session's own rows, or a cwd basename. */
  project: string | null;
  /** The project is the provisional cwd fallback (no ingested rows yet). */
  projectPending: boolean;
  title: string | null;
  model: string | null;
  cwd: string | null;
  /**
   * The zmx/supacode session this row runs inside (live-attach Tier 1), or null
   * for a session that is not under one — and for every row of a payload that
   * predates the field. Half of the attach link; the host's `attachBase` is the
   * other half, and without BOTH the row renders no link at all.
   */
  zmxSession?: string | null;
  /** Percent of the context window CONSUMED (so remaining is 100 - this). */
  contextPct: number | null;
  contextTokens: number | null;
  sessionCostUSD: number | null;
  sessionDurationMs: number | null;
  /**
   * NULLABLE since live-agents v2 PR 6 — a deliberate client-type change, not
   * an additive one. An EVENT-ONLY row is a session the hooks told us about
   * that has never rendered a status line (the normal state of an idle mac pro
   * session), so it has no heartbeat clock at all. Null means "this pipe has
   * never delivered", never "long ago".
   */
  lastHeartbeatIso: string | null;
  lastHeartbeatAgeSeconds: number | null;
  /**
   * When the hooks first told us about this session ("armed since"), or null.
   *
   * NOT optional: the server emits it on every row, and the `· no hooks` marker
   * is rendered on `=== null`. Typed with a `?` it would have compared
   * `undefined === null` — false — on any payload that ever dropped the field,
   * and the marker would have vanished silently rather than failed loudly.
   */
  hooksFirstSeenIso: string | null;
  /** When they last did. Held apart from the above: a quiet armed host emits nothing. */
  lastEventIso: string | null;
  /**
   * This row's `idle` was DECAYED rather than told — every event that would have
   * ended the turn was lost, so the verdict is this dashboard's guess again.
   */
  inferred?: boolean;
  /**
   * `PreCompact` fired and nothing has closed it out yet — the compaction chip.
   *
   * Told, not guessed. It replaced a chip that fired on "context ≤ 15%
   * remaining", which was a guess at a threshold this dashboard does not know,
   * built on a number an event-only row does not report at all.
   */
  compactionPending?: boolean;
  /**
   * The tool this session's main loop is on, and a one-line summary of its
   * input (`Bash` / `bun test`) — PR 8's tool tail. Null between turns.
   */
  toolName?: string | null;
  toolSummary?: string | null;
  /**
   * The last thing this session's main loop SAID — the model's own words, one
   * line, server-sanitized and capped at 240 chars — with the instant it wrote
   * them.
   *
   * Served ONLY for a block the SERVER judges to nest (`!folded &&
   * agents.length > 0`), since that is the only one with a `main loop` row to
   * put it on, and prose over an unauthenticated route is not shipped to rows
   * that cannot render it. Same rule as `nests` here, not the same verdict —
   * the two `folded`s run on different clocks and can disagree at the fold
   * boundary — so a nesting block with `said: null` is ordinary.
   *
   * NULL is the honest and ordinary answer, not an error: a session with no
   * ingested prose yet, one whose last line survived sanitizing as nothing at
   * all, one whose stored timestamp is unparseable, and any row the server did
   * not judge to nest. A null narration falls down the ladder to the tool tail.
   *
   * Optional: absent entirely from a payload that predates this field.
   */
  said?: { text: string; atIso: string } | null;
  /**
   * How many MAIN-LOOP tool calls the server has seen at or after `said.atIso`
   * — the honesty counter beside the narration, since a sentence said a second
   * ago and one said twenty tool calls ago read identically.
   *
   * NULL is UNKNOWN and nothing else: no sentence to count from (`said` null,
   * same gate), a ring that cannot vouch for the sentence's aftermath (the
   * minutes after a restart — the ring is memory-only, the tail beside it is
   * restored from disk), or a sender clock too far from the server's to
   * compare. **A null is not a zero**: `0` is a claim — the ring was watching
   * and the loop did nothing — and it is the reading that would justify calling
   * the row blocked. Render the two differently or the field is pointless.
   *
   * A LOWER BOUND by construction (hook POSTs are fire-and-forget) and capped
   * at 64, the size of the ring behind it — draw a 64 as `64+`.
   *
   * Optional: absent entirely from a payload that predates this field.
   */
  toolsSince?: number | null;
  /**
   * How many tool calls this session's main loop has made SINCE ITS CURRENT
   * PROMPT — the count the tool tail draws INSTEAD of the input summary.
   *
   * Anchored server-side to the session's last `UserPromptSubmit`, in the
   * sender's own clock. NOT to `stateSinceIso` beside it, which is what the
   * first version used and is a state-transition stamp on the server's clock:
   * a permission prompt or a decay to idle re-anchored it, so blocked and
   * decayed rows read `0 tools` by construction, and a clock-skewed sender read
   * a wrong number rather than none. The row's `working 4m` and this count are
   * therefore near-siblings rather than the same span — close enough to read
   * together, and not claimed to be identical.
   *
   * Unlike `toolsSince` it costs no database read (a memory ring against a
   * memory stamp), which is why it is present on every live session rather than
   * only the delegating ones.
   *
   * NULL is UNKNOWN, never zero — a dashboard restarted mid-turn (ring and
   * anchor are both dropped on restart), a session that has not yet been seen
   * to take a prompt, or a sender whose clock puts its turn before this
   * server's record of it. The row falls back to the input summary rather than
   * drawing a count it cannot stand behind. Saturates at 64.
   *
   * Optional: absent entirely from a payload that predates this field.
   */
  toolsThisTurn?: number | null;
  state: "needs-attention" | "working" | "idle";
  /** When the CURRENT state began — what "working 4m" counts from. */
  stateSinceIso: string;
  /**
   * The CLI hook's own message, sanitized and capped, while the session is
   * waiting for a human ("Claude needs your permission to use Bash"). Null in
   * every other state, and absent from a payload that predates PR 4.
   */
  attentionMessage?: string | null;
  /**
   * This session was working for a while and then stopped — a hint shown for
   * the first few minutes of the idle spell, never a claim that it finished.
   */
  finishedHint?: boolean;
  /** Server-clock ms of the last counter movement; null if never observed. */
  lastAdvancedAtMs: number | null;
  /**
   * Server-clock ms when ANY signal last vouched for this session; null when
   * this server process has never observed it move. Null is the ghost profile,
   * not a fresh age — see `liveQuietMs`.
   */
  lastActiveAtMs: number | null;
  /**
   * Measured $/h over the last 15 min; null when the session is younger, has no
   * ingested rows at all, or is a folded-away ghost the server didn't measure.
   */
  burnPerHour: number | null;
  /**
   * Subagents this session is running right now, plus the ones that returned in
   * the last few minutes (live-agents PR 3). Transcript-derived, so it lags the
   * host's ingest like every other DB-derived figure on this panel — the host
   * group's "synced host" note already covers that for the whole group.
   * Optional: a payload from a server that predates PR 3 has no field at all.
   */
  agents?: LiveAgentRow[];
}
/** One delegated subagent of a live session, as a row in its parent's tree. */
export interface LiveAgentRow {
  agentId: string;
  /** Null only pre-ingest, or for a legacy transcript with no link yet. */
  agentType: string | null;
  skill: string | null;
  /**
   * What the launching call asked this agent to do ("review:correctness") —
   * the one thing that tells three simultaneous `opus-finder` rows apart.
   * Null is ordinary, not an error: the column is forward-only, and a
   * SYNCHRONOUS agent is not linked to its launch line until it returns. A
   * missing label renders as NOTHING — never a placeholder, never an empty
   * quoted string; the row is complete without it. Absent entirely from a
   * payload that predates live-nesting PR 5.
   */
  description?: string | null;
  model: string | null;
  state: "running" | "just-finished";
  tokens: number;
  costUSD: number;
  startedAt: string;
  /**
   * This agent's OWN tool tail (live-nesting PR 1), from the hook events its
   * parent's session id delivered. Null for an agent on an unarmed host, for
   * one whose `SubagentStop` has landed, and for one nothing has been heard
   * from in half an hour (the read-side age-out) — never "stale but shown".
   */
  toolName: string | null;
  toolSummary: string | null;
  /**
   * How many tool calls this agent has been observed making since this server
   * first heard from it (live-row v3 PR 2) — the count `liveCountChip` draws.
   *
   * NULL IS UNKNOWN AND DRAWS NOTHING: an agent on an unarmed host, one whose
   * first call has not arrived, one nothing has been heard from in half an hour,
   * and every agent in the minutes after a dashboard restart (the counter is
   * memory-only and stripped from the disk mirror). Never `0` — the entry
   * behind the number is created BY a call — and never an em dash: a row with
   * no count says nothing rather than saying "unknown" in the space where a
   * number goes. Absent entirely from a payload that predates this PR.
   */
  toolCount?: number | null;
}
export interface LiveHost {
  host: string;
  sessions: LiveSession[];
  /** How late this host's DB-derived figures are (never 0 — local ingest lags too). */
  signalLagSeconds: number;
  /** True only for an rsync'd remote: the case worth a caveat in the panel. */
  synced: boolean;
  /**
   * This machine's ttyd base URL (`config.liveAttach`), or null when the
   * dashboard knows of none — in which case no row in this group gets an attach
   * link, however many of them are under zmx. Absent on a payload that predates
   * live-attach.
   */
  attachBase?: string | null;
  /**
   * The PR 7 pid sweep's last pass on this host — null on every field until one
   * reports, and absent entirely from a payload that predates the reaper. The
   * panel's only witness to a sweep that has stopped running, a refused >50%
   * valve, or an exempted mass reap; see `reaperNote`.
   */
  lastReaperIso?: string | null;
  reaperExamined?: number | null;
  reaperReaped?: number | null;
  reaperRefused?: boolean | null;
  reaperExemption?: string | null;
  /** This host's own told-idle retention (24 h covered, ~90 min uncovered). */
  toldIdleAfterSeconds?: number | null;
}
export interface Live {
  generatedAt: string;
  /** How long an UNARMED (no hook events ever) row survives heartbeat silence. */
  staleAfterSeconds: number;
  /** The sibling bound: how long a row the HOOKS told us about survives silence. */
  toldIdleAfterSeconds?: number;
  /**
   * The shorter told-idle bound the server applies on a host with NO reaper
   * covering it (routes.ts). Nothing on this panel reads it — it is here
   * because `/api/live` sends it and this interface is the client's statement
   * of the wire shape; a fixture typed against it (scripts/measure-live-row.ts)
   * would otherwise have to drop a field the real payload carries.
   */
  toldIdleNoReaperSeconds?: number;
  unaliasedHosts: string[];
  hosts: LiveHost[];
}

// --- DOM + label helpers -----------------------------------------------------

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else node.setAttribute(k, v);
  }
  for (const c of children) node.append(c);
  return node;
}

/** Short project label: last path segment (keep it readable in the table). */
export function projectLabel(p: string): string {
  const parts = p.split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1]! : p;
}

/**
 * How long this session has been quiet, or null when nothing has ever seen it
 * move. Sorting, folding and the fold header all read this ONE clock, so the
 * "quiet up to 3h" summary and the rows underneath it cannot contradict each
 * other the way they did when the header counted from `lastAdvancedAtMs` and
 * the rows from `stateSinceIso`.
 */
export function quietMs(s: LiveSession, nowMs: number): number | null {
  return liveQuietMs(s.lastActiveAtMs, nowMs);
}

/** Projection wrapper: pulls the four numbers `liveProjectedPct` needs off the limits payload. */
export function projectedPct(s: LiveSession, lim: Limits | null): number | null {
  const w = lim?.snapshot?.fiveHour;
  return liveProjectedPct(
    s.burnPerHour,
    w?.pace?.basis ?? null,
    w?.resetsInSeconds ?? null,
    w?.estimate?.costBudgetUSD ?? null,
  );
}

/**
 * A projected percentage as this panel prints it: one decimal under 1 %, whole
 * numbers above.
 *
 * Two places render this figure — the row's cost tooltip and the panel head's
 * summed chip — and they were formatting it with the same inline ternary twice.
 * The row's copy then had to `replace(" by reset", "")` its own suffix back off
 * a string it had just built, which is a good sign the FORMAT and the LABEL had
 * been welded together. They are separate here: this returns the number.
 */
function livePctText(p: number): string {
  return p < 1 ? p.toFixed(1) : String(Math.round(p));
}

/**
 * This row's attach URL — the host's ttyd, opened straight onto the session's
 * own zmx window — or null when the row cannot have one.
 *
 * BOTH halves are required and neither is guessable: the base is the host's
 * `config.liveAttach` entry, the name is what that session's heartbeat carried.
 * Missing either renders NOTHING — no placeholder and no dead link, because a
 * link to a ttyd that isn't running is worse than no link.
 *
 * `encodeURIComponent` even though the server already holds the name to
 * `[A-Za-z0-9._-]`: this is the one string on this panel that becomes part of a
 * URL rather than a text node, and the escaping belongs where the URL is built
 * rather than one validator away in another process.
 *
 * The SCHEME is checked here for the same reason, and the check is deliberately
 * the crude one. `parseConfig` already refuses anything that is not an http(s)
 * URL — but that is a rule in another process, enforced at a different time,
 * and this function is what actually produces an `href`. A client that is safe
 * only while a server-side validator stays exactly as strict as it is today is
 * not safe; `javascript:`, `data:` and `vbscript:` all fail `startsWith("http")`
 * whatever the config ever comes to allow.
 *
 * CASE-FOLDED FIRST, and that is not decoration: URL schemes are
 * case-insensitive, and `parseConfig` now parses with `new URL` instead of a
 * lowercase-only regex, so `HTTP://host:7681` is a base this function will
 * really be handed. A bare `startsWith("http")` would drop the link for it and
 * the row would render nothing, with a correct config, for no stated reason.
 */
export function liveAttachUrl(
  base: string | null | undefined,
  zmxSession: string | null | undefined,
): string | null {
  if (!base || !zmxSession || !base.toLowerCase().startsWith("http")) return null;
  return `${base.replace(/\/+$/, "")}/?arg=${encodeURIComponent(zmxSession)}`;
}

/** Row order within a host: waiting for a human, then working, then idle. */
export function liveStateRank(state: LiveSession["state"]): number {
  return state === "needs-attention" ? 0 : state === "working" ? 1 : 2;
}

// --- Panel state that survives the 10s swap ----------------------------------

/** Which host groups have their idle fold open (per host, survives re-renders). */
export const liveFoldOpen = new Set<string>();

/**
 * Which sessions have their subagent list expanded past the cap — the `+N more`
 * row's state, keyed by session id and pruned against every payload (see
 * `pruneLiveExpansion`).
 */
export const liveAgentsExpanded = new Set<string>();

/**
 * Which sessions the reader has TOUCHED the twisty on, and what they chose
 * (live-nesting PR 4). Pruned against every payload, like the set above.
 *
 * A MAP, and the value is the whole point — this state has THREE values, not
 * two:
 *
 *   * absent  — untouched, so the block follows the default below;
 *   * `true`  — the reader opened it;
 *   * `false` — the reader closed it.
 *
 * A membership Set cannot tell "absent because nobody has touched it" from
 * "absent because the reader closed it", so a collapsed block whose session
 * still has a running agent would re-open on the next 10s render — the reader's
 * click undone by the poll, four times a minute. (`liveFoldOpen` gets away with
 * a Set because its default is uniformly closed, so absent and closed mean the
 * same thing there. This default is not uniform.)
 *
 * THREE THINGS RETURN AN ENTRY TO "untouched", and between them they are why a
 * choice cannot outlive the thing it was made about:
 *
 *   * the session leaves the payload (`pruneLiveExpansion`);
 *   * the session reports NO agents at all — the wave boundary, in `liveRow`:
 *     the choice was made about a fan-out that has since been torn down, and
 *     the next one, hours later, must not start silently folded;
 *   * the reader toggles back to what the default would have given anyway (the
 *     block handler) — an exact undo is an undo, not a new standing order.
 *
 * KEYED BY SESSION ID, so the corrupt-mirror case where two hosts report the
 * SAME session id draws two blocks that share one entry: collapsing either
 * collapses both. Left as is — a duplicated id is a broken payload the panel
 * already renders twice, and the alternative (keying by host+id) would make the
 * duplicate look like two independent sessions, which is worse.
 */
export const liveTreeOpen = new Map<string, boolean>();

/** One line of a session's narration log — a row of `GET /api/session-prose`. */
export interface ProseLine {
  text: string;
  atIso: string;
}

/**
 * Which sessions have their NARRATION LOG open (live-prose PR 4). Closed is the
 * default and a Set is therefore enough, exactly as `liveFoldOpen`'s is and
 * unlike `liveTreeOpen`'s three-valued map: nothing here ever opens by itself,
 * so absent and closed mean the same thing.
 */
export const liveProseOpen = new Set<string>();

/**
 * THE LOG'S ROWS, cached per session — and a cache is not an optimisation here,
 * it is the only way rows survive at all.
 *
 * The panel is a PURE FUNCTION of the payload plus this module's state, and the
 * poll swap replaces every child of every block (`swapLivePanel`:
 * `existing.replaceChildren(...fresh.childNodes)`). Rows fetched straight into
 * the DOM would therefore be deleted by the next tick — within 10 s, while the
 * reader is still reading them. So the fetch fills this map, every paint
 * renders from it, and the rows outlive the nodes that showed them.
 *
 * NEWEST FIRST, the route's own order, and the head row is what the staleness
 * test compares against `said.atIso`.
 *
 * An EMPTY array is a real answer ("this session has said nothing this log can
 * show") and is also what a failed fetch leaves behind — deliberately, since a
 * missing entry would make the staleness test below true forever and turn a
 * broken route into one fetch per paint, six a minute per open log. The cost of
 * conflating them is that a transient failure shows an empty log until the
 * reader closes and re-opens it, which is a gesture they already have.
 */
export const liveProseLines = new Map<string, ProseLine[]>();

/** Sessions with a prose fetch in flight — the "one fetch per expand" guard. */
export const liveProseFetching = new Set<string>();

/**
 * THE STALE-REFETCH BUDGET: the `said.atIso` each session has already been
 * asked about, so the same sentence is never asked about twice.
 *
 * `liveProseFetching` alone does NOT bound the stale path, and the gap is a
 * loop rather than a leak. `fetchProse`'s `finally` releases the in-flight
 * guard and then repaints; the paint re-runs `proseStale`; if the route's
 * answer never catches up to the payload's `said` — a query divergence, a
 * cursor reset, a session whose newest row this server cannot date — the
 * condition is still true and the whole thing goes round again, as fast as the
 * network answers. Measured on the real page against a deliberately lagging
 * route: **1,768 requests in 35 s from one tab.**
 *
 * So the trigger is armed by the SENTENCE, not by the outcome: a fetch issued
 * for a given `said.atIso` disarms it for that value forever, and only a NEW
 * sentence on the row above re-arms it. That keeps the useful case whole (every
 * new head is still re-read in full, which is the point of the re-fetch) while
 * a route that cannot satisfy the condition costs exactly one request per
 * sentence instead of one per paint.
 *
 * The reader's own click is NOT gated on this — see the click branch in
 * `liveRow`. An expand is the gesture that recovers a log whose fetch failed,
 * and a marker left behind by a failure must not take that away.
 */
export const liveProseFetchedFor = new Map<string, string>();

/**
 * Sessions whose last prose fetch FAILED, as opposed to came back empty.
 *
 * Both land as `[]` in `liveProseLines` — deliberately, since a missing entry
 * would make the staleness test true forever (see `liveProseFetchedFor` for
 * what that cost). But they are not the same thing to a READER: "nothing
 * written yet" under a row that is visibly showing a sentence is the panel
 * calling itself a liar. This set is the one bit that tells the empty state
 * which sentence to use, and nothing else keys on it.
 */
export const liveProseFailed = new Set<string>();

/**
 * Fetch one session's narration log into the cache, then repaint.
 *
 * FIRED FROM TWO PLACES and no others: the twisty's own click (one fetch per
 * expand) and the paint that notices the payload's `said` is newer than the
 * cached head. Never from the poll — an open log costs nothing until the loop
 * says something new.
 *
 * A WHOLE RE-READ rather than a prepend of the newest line, and that is the
 * decision this function exists to record. `/api/live` carries only the head
 * sentence while the ingest tick is about a minute, so a tick routinely lands
 * SEVERAL sentences at once — measured over the corpus's main-loop prose, 63.5 %
 * of consecutive sentences are less than one tick apart. Prepending the head
 * would silently drop every sentence in between, and the reader would have no
 * way to know the log had holes in it. The re-read is a single indexed seek and
 * a sort of one session's rows — 338 at the corpus's worst, 1 ms — see
 * `SqliteStore.sessionProse`.
 *
 * `forAtIso` is the sentence this fetch is being issued FOR, recorded in
 * `liveProseFetchedFor` so the stale path can never re-issue for the same one.
 *
 * FAILURES ARE CACHED AS EMPTY plus a flag in `liveProseFailed`. A non-2xx is
 * thrown into the same `catch` as the offline tab and the malformed body: this
 * end validates the shape rather than trusting it, because the rows are
 * model-authored prose arriving over an unauthenticated route and are rendered
 * as text nodes on that basis.
 */
function fetchProse(sessionId: string, forAtIso: string | null): void {
  if (liveProseFetching.has(sessionId)) return;
  liveProseFetching.add(sessionId);
  // Armed before the request rather than after it, so an answer that never
  // satisfies the condition still spends its one budgeted request.
  if (forAtIso) liveProseFetchedFor.set(sessionId, forAtIso);
  fetch(`/api/session-prose?id=${encodeURIComponent(sessionId)}`)
    .then((r) => {
      // A 500 used to resolve to `{ lines: [] }`, which rendered as "nothing
      // written yet" under a row showing a sentence. A failed read is a failed
      // read whichever layer noticed it.
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    })
    .then((d: unknown) => {
      const raw = (d as { lines?: unknown } | null)?.lines;
      const lines = Array.isArray(raw)
        ? raw.flatMap((l: unknown) => {
            const line = l as { text?: unknown; atIso?: unknown } | null;
            return typeof line?.text === "string" && typeof line?.atIso === "string"
              ? [{ text: line.text, atIso: line.atIso }]
              : [];
          })
        : [];
      liveProseFailed.delete(sessionId);
      liveProseLines.set(sessionId, lines);
    })
    .catch(() => {
      liveProseFailed.add(sessionId);
      liveProseLines.set(sessionId, []);
    })
    .finally(() => {
      liveProseFetching.delete(sessionId);
      liveRepaint();
    });
}

/**
 * Is this session's cached log missing the sentence the payload is showing —
 * and has that sentence not already been asked about?
 *
 * The re-fetch trigger, in two comparisons. The row above the log draws `said`,
 * the log's head is the same query's newest row, so a head OLDER than `said`
 * means the log is behind the row it hangs under — which a reader can see, and
 * which is the only state that justifies going back to the server while the log
 * is open. The second comparison is what makes it a trigger rather than a loop:
 * this runs on every paint, and the paint that follows a fetch is one of them,
 * so a route whose answer never catches up would otherwise spin (see
 * `liveProseFetchedFor` — 1,768 requests in 35 s, measured).
 *
 * An EMPTY cache is never stale: it is either a genuinely empty log or a failed
 * fetch, and neither is fixed by asking again on a 10 s timer.
 */
function proseStale(sessionId: string, said: { atIso: string } | null): boolean {
  const lines = liveProseLines.get(sessionId);
  if (!lines || !lines.length || !said) return false;
  if (liveProseFetchedFor.get(sessionId) === said.atIso) return false;
  const head = Date.parse(lines[0]!.atIso);
  const now = Date.parse(said.atIso);
  return Number.isFinite(head) && Number.isFinite(now) && now > head;
}

/**
 * Is this session's tree drawn open?
 *
 * THE DEFAULT IS THE STATE OF ITS AGENTS, not a constant: a session with
 * something still running is the thing this panel exists to show, and a fan-out
 * that has entirely returned is history — it collapses to one line and says how
 * many it was. The reader's own choice overrides it from the first click and
 * for as long as the session lives.
 *
 * The default costs nothing to be generous with because expansion does no work:
 * every agent row is already in the payload and already rendered by
 * `renderLivePanel`, so an open block fetches nothing an open block would not.
 */
export function liveTreeExpanded(sessionId: string, agents: LiveAgentRow[]): boolean {
  const chosen = liveTreeOpen.get(sessionId);
  if (chosen !== undefined) return chosen;
  return liveTreeDefaultOpen(agents);
}

/**
 * The default half of `liveTreeExpanded`, on its own — what an UNTOUCHED block
 * of these agents draws as.
 *
 * Split out because the toggle needs it too: a click that lands back on the
 * default deletes the entry instead of writing it, so an exact undo restores
 * "untouched" rather than pinning the block for the life of the session. It is
 * carried to the handler through the twisty's own `data-twisty-default` (this
 * render's answer), never recomputed from the closure's stale payload.
 */
export function liveTreeDefaultOpen(agents: LiveAgentRow[]): boolean {
  return agents.some((a) => a.state === "running");
}

/**
 * How many subagent rows a block shows before the rest collapse behind `+N more`.
 *
 * Six, not the four the old chip row fit: these are full-width rows now, and an
 * orchestrator's fan-out of six is the exact shape this panel exists to show in
 * one piece.
 */
export const LIVE_AGENT_ROW_MAX = 6;

/**
 * The ceiling on the EXPANDED list — "show me all of them" still has a floor
 * under the page.
 *
 * `+N more` used to expand to `agents` with no bound at all, on the assumption
 * that the server's own per-session cap (32) was the limit. It isn't this
 * panel's limit: the payload is another machine's, the cap there has been raised
 * once already, and one pathological session must not be able to push every
 * other host off the screen. Above this the `+N more` row says how many it is
 * not drawing rather than quietly stopping.
 */
export const LIVE_AGENT_EXPANDED_MAX = 40;

/**
 * Repaint the panel from the payload already in hand.
 *
 * Registered by `webclient.ts`, which owns `liveNode` (the element on screen)
 * and therefore owns the swap. The `+N more` toggle needs a repaint and cannot
 * do it itself: rebuilding the block with a hand-rolled `replaceWith` would
 * detach the node the poll loop holds, and the poll's `.live-panel` guard would
 * then never adopt a new one — the panel freezes for the life of the page.
 */
let liveRepaint: () => void = () => {};
export function setLiveRepaint(fn: () => void): void {
  liveRepaint = fn;
}

/**
 * Drop expansion state for sessions the payload no longer carries — BOTH kinds:
 * the `+N more` set and the per-session twisty's map.
 *
 * Called at the TOP of `renderLivePanel`, before its `return null` guard: a
 * pruning pass inside the per-session loop never runs on a quiet night (the
 * guard returns first), so the set would grow for the life of the tab and — the
 * part that shows — a recycled session id would inherit a stranger's expansion.
 *
 * A stale entry in the MAP is the worse of the two, which is why it is pruned
 * on the same pass rather than left to age out: a `false` there is a standing
 * instruction to keep a block closed, so a recycled id would inherit a stranger's
 * collapse and the reader would have to open a fan-out they never closed.
 */
export function pruneLiveExpansion(l: Live): void {
  const present = new Set<string>();
  for (const h of l.hosts) for (const s of h.sessions) present.add(s.sessionId);
  for (const id of liveAgentsExpanded) if (!present.has(id)) liveAgentsExpanded.delete(id);
  for (const id of [...liveTreeOpen.keys()]) if (!present.has(id)) liveTreeOpen.delete(id);
  // ...and the narration log's OBSERVABLE state, on the same pass. The cache is
  // the one that would show: it holds a departed session's model prose for the
  // life of the tab, and a recycled id would open its twisty onto someone
  // else's sentences before the fetch replaced them. The failure flag and the
  // re-fetch marker are the cache's own annotations and go with it.
  for (const id of liveProseOpen) if (!present.has(id)) liveProseOpen.delete(id);
  for (const id of [...liveProseLines.keys()]) if (!present.has(id)) liveProseLines.delete(id);
  for (const id of liveProseFailed) if (!present.has(id)) liveProseFailed.delete(id);
  for (const id of [...liveProseFetchedFor.keys()])
    if (!present.has(id)) liveProseFetchedFor.delete(id);
  // `liveProseFetching` is DELIBERATELY NOT PRUNED, and it is the one piece of
  // this state that must not be. It is not a record of anything on screen — it
  // is a live claim that a request is outstanding, owned by the request itself
  // and cleared by its own `finally`. Dropping the id while the request is
  // still running re-opens the very window the guard exists to close: a session
  // that leaves the payload and comes back one poll later (a fold, a reap that
  // undoes itself, a host that misses a beat) would clear the guard, let the
  // re-open fire a SECOND concurrent fetch, and the two would land in whichever
  // order the network chose — measured, with the older answer overwriting the
  // newer. There is nothing to reclaim by pruning it: an entry lives for the
  // life of one request, and its late write into the cache is harmless because
  // nothing renders a block the payload has dropped.
}

// --- Rows --------------------------------------------------------------------

/**
 * Running agents first, then by start time, then by id.
 *
 * The id tiebreak is not decoration: the whole panel is re-rendered every 10s,
 * and without a TOTAL order two agents with the same state and timestamp can
 * trade places between renders — so a click that straddles the swap lands on a
 * different agent's drill-down.
 *
 * `startedAt` is compared as a TIMESTAMP, not as a string. The server spells it
 * as an ISO instant today, where the two orders happen to agree, but any offset
 * form (`+02:00`) or a differing fractional precision sorts wrong lexically —
 * and `agentAge` right below already reads the same field through `Date.parse`.
 * An unparseable stamp contributes 0 rather than NaN (which sorts as "equal" in
 * every direction and would break the total order), so the id tiebreak decides.
 */
export function sortLiveAgents(agents: LiveAgentRow[]): LiveAgentRow[] {
  const started = (a: LiveAgentRow): number => {
    const t = Date.parse(a.startedAt);
    return Number.isFinite(t) ? t : 0;
  };
  return [...agents].sort(
    (a, b) =>
      (a.state === b.state ? 0 : a.state === "running" ? -1 : 1) ||
      started(a) - started(b) ||
      a.agentId.localeCompare(b.agentId),
  );
}

/** "running 4m" / "just finished" — an agent's own age line. */
function agentAge(a: LiveAgentRow, nowMs: number): string {
  if (a.state !== "running") return "just finished";
  const started = Date.parse(a.startedAt);
  return Number.isFinite(started) ? `running ${liveDuration(nowMs - started)}` : "running";
}

/**
 * The tool tail, as text nodes.
 *
 * `el` appends TEXT, never HTML, and that is load-bearing rather than stylistic:
 * a `Bash` summary is the command line verbatim, so it is prompt-authored
 * content arriving from another machine. `<script>` in a command has to render
 * as the characters of a command.
 *
 * TWO SHAPES, and `n` picks. The tail was built to name the call and then say
 * WHICH one by spending the rest of the cell on a scalar out of `tool_input`.
 * That is right for `Edit /src/server.ts` and wrong for `Bash`, whose scalar is
 * the command line: an observed row read `Bash curl -s
 * "http://127.0.0.1:8787/api/live" -o /tmp/live.json -w "http %{ht…` — 120
 * characters of shell, clipped mid-format-string, to say the session is busy.
 *
 *  - `n` is a NUMBER — draw `Bash · 12 tools`: how many calls this loop has made
 *    in the span the row already shows as `working 4m`. Eight characters for the
 *    same fact, and a better one (it says busy-ness, which a single command
 *    never did). The summary is not lost, it moves into the tooltip.
 *  - `n` is null/absent — draw the summary, exactly as before. Two callers land
 *    here: subagent rows, whose calls this ring does not count (it is fed by the
 *    session's own `PreToolUse`), and any row whose count came back UNKNOWN,
 *    which is what a dashboard restarted mid-turn reports. Falling back to the
 *    old tail beats drawing a bare tool name.
 *
 * The count is a LOWER BOUND that saturates at `MAX_TOOL_RING`, drawn `64+` for
 * the same reason `liveCountChip` does it one rung up: the label is the ring's
 * own size, so the number and the label cannot disagree.
 */
function toolTail(
  name: string,
  summary: string | null | undefined,
  title: string,
  n?: number | null,
): HTMLElement {
  const tool = el("span", { class: "live-tool" });
  tool.append(el("span", { class: "live-tool-name" }, name));
  // `Number.isInteger`, not truthiness and not merely `>= 0`. A zero is a CLAIM
  // (the ring was watching this turn and has seen nothing yet — the ordinary
  // reading two seconds into a prompt) and `0 tools` is the honest way to draw
  // it. A negative is not a claim, and neither is a FRACTION: nothing here
  // manufactures either, but the field crosses a network boundary as a plain
  // JSON number and `12.5 tools` is not a thing a ring can report.
  const counted = Number.isInteger(n) && (n as number) >= 0;
  if (counted) {
    const capped = (n as number) >= MAX_TOOL_RING;
    tool.append(
      el(
        "span",
        { class: "live-tool-n" },
        capped ? `${MAX_TOOL_RING}+ tools` : `${n} tool${n === 1 ? "" : "s"}`,
      ),
    );
  } else if (summary) {
    tool.append(el("span", { class: "live-tool-arg" }, summary));
  }
  // THE SUMMARY SURVIVES HERE whichever shape drew. It costs nothing — the field
  // is already on the wire — and it is the answer to "yes, but WHICH bash call",
  // which the count deliberately stops answering on the row itself.
  tool.title = summary ? `${title} — ${summary}` : title;
  return tool;
}

/**
 * The per-session twisty (live-nesting PR 4): the one control that opens and
 * closes a block's tree.
 *
 * IT CARRIES ITS OWN STATE IN THE DOM (`data-twisty="open" | "closed"`), and
 * that is not decoration either. The block's click handler is a closure over
 * the payload the block was BORN with — `swapLivePanel` keeps the node and
 * replaces its contents, so a block created ten minutes ago is still routing
 * clicks with a ten-minute-old `LiveSession` in scope. A handler that recomputed
 * "am I open?" from that stale object would toggle against a default derived
 * from agents that have long since finished. This element is rebuilt on every
 * render, so what it says is always this render's answer.
 *
 * It carries THE DEFAULT alongside the current state (`data-twisty-default`),
 * for the same staleness reason: the handler deletes the reader's entry when a
 * toggle lands back on what an untouched block would have drawn, and that
 * comparison has to be made against THIS render's agents rather than the ones
 * the closure was born with.
 *
 * The glyph matches the idle fold's summary marker (▸ / ▾) — the same gesture
 * one level down, so it should not look like a different one.
 *
 * The titles say SUBAGENTS, not "subagent rows". A 12-agent session expands to
 * six rows and a `+6 more`, so promising twelve rows would be a promise the
 * block does not keep.
 */
function liveTwisty(expanded: boolean, agentCount: number, defaultOpen: boolean): HTMLElement {
  const tw = el("span", { class: "live-twisty" }, expanded ? "▾" : "▸");
  tw.dataset.twisty = expanded ? "open" : "closed";
  tw.dataset.twistyDefault = defaultOpen ? "open" : "closed";
  const subs = `${agentCount} subagent${agentCount === 1 ? "" : "s"}`;
  tw.title = expanded
    ? `collapse this session — its ${subs} become a count on this line`
    : `expand this session's ${subs}`;
  return tw;
}

/**
 * The twisty's EMPTY SLOT: the same 12px column on a session that has no tree.
 *
 * Every parent line in this panel gets one of these two elements, and that is
 * the whole point. The twisty was appended CONDITIONALLY when it shipped, so a
 * session with subagents started 20px (12 of column, 8 of `.live-main`'s gap)
 * right of a session without them — and a reader does not measure an indent
 * against an absent baseline, they measure it against the row above. Two
 * unrelated projects on one host read as parent and child: `muninn` appeared to
 * be a subagent of `meadow-e2e-tests`, and the panel's own children sat 4px
 * further right than the "parent" it had invented.
 *
 * The indent was deliberate — an indented line was meant to say "something is
 * folded here". The glyph already says that. What the indent added was the one
 * ambiguity this panel cannot carry, on the one axis that means containment.
 *
 * TWO PLACES ALREADY SETTLED THIS ARGUMENT. The projects tree does exactly this
 * (`renderTree` in `webclient.ts`: `n.children.length ? "twisty" : "twisty
 * empty"`, "so labels line up whether or not a row can expand") — same idea,
 * same class suffix, and the closer precedent of the two. And `.live-rail` puts
 * puts the cost in a fixed column on every row of THIS panel precisely so a
 * row's x cannot depend on that row's own contents; an `auto` track there was
 * rejected in the same words. (It was four such columns — cost, burn, % by
 * reset, ctx — until live-row v3 cut it to one; the argument is about the track
 * being FIXED, not about how many there are.) This is that rule applied to the left edge.
 *
 * NO `data-twisty`, and that is load-bearing rather than tidy: the block's click
 * handler routes on the control's presence, and the DOM tests read a block's
 * twisty as `[data-twisty]` and assert NULL on a treeless one. A slot that
 * carried the attribute would be a control that toggles nothing. Via `.empty` in
 * the stylesheet it is also `pointer-events: none` — a click in this column
 * belongs to the row, which is a link.
 *
 * `aria-hidden` is belt-and-braces rather than load-bearing: the slot has no
 * text and no role, so there is nothing to announce either way. It is here so
 * the intent survives someone later giving the slot content.
 */
function liveTwistySlot(): HTMLElement {
  const slot = el("span", { class: "live-twisty empty" });
  slot.setAttribute("aria-hidden", "true");
  return slot;
}

/**
 * The collapsed block's one chip: `3 agents · 2 running`.
 *
 * A STATUS INDICATOR, not a second control. The twisty toggles; this says what
 * is behind it, and a click on it navigates to the session like a click on the
 * title beside it — which is what the handler's positive routing does with any
 * target that is neither a control nor a child row, since it sits inside
 * `[data-parent-row]`. Two adjacent things that toggle, one of which also looks
 * like a label, is how a reader learns not to trust either.
 *
 * TWO VOICES, and the split is the running count. While anything is still
 * running the chip is drawn in the accent the working dot uses — it is standing
 * in for rows that are doing something, and it should read as live. Once
 * nothing is, it drops to the muted/border pair: collapsed is the DEFAULT for a
 * fan-out that has entirely returned, so most of these chips are history, and
 * history in the panel's live colour would make every collapsed block look busy.
 */
function liveAgentsSummary(agents: LiveAgentRow[]): HTMLElement {
  const running = agents.filter((a) => a.state === "running").length;
  const many = agents.length !== 1;
  const chip = el(
    "span",
    { class: running ? "live-agents-sum" : "live-agents-sum idle" },
    `${agents.length} agent${many ? "s" : ""} · ${running} running`,
  );
  const see = many ? "see them as rows" : "see it as a row";
  chip.title =
    running > 0
      ? `this session has ${running} of ${agents.length} subagent${many ? "s" : ""} ` +
        `still running — open the twisty to ${see}`
      : `this session's ${agents.length} subagent${many ? "s" : ""} ` +
        `${many ? "have all returned" : "has returned"} — open the twisty to ${see}`;
  return chip;
}

/**
 * THE MAIN LOOP'S OWN SENTENCE, as the main-loop row's tail.
 *
 * `class="live-tool said"` is a MODIFIER on the shipped tail cell rather than a
 * `.live-said` twin, so it inherits every rule that sizes and clips the tail —
 * including the phone one, which is the rule a twin always forgets. Which rules
 * those are, and the one declaration the modifier adds, is the stylesheet's own
 * business: see the `.live-tool.said` comment in `server.ts`.
 *
 * The text is appended as a TEXT NODE: it is model-authored prose arriving over
 * an unauthenticated route from another machine. The server sanitizes it and
 * caps it at 240 chars; this end renders it as characters and never as markup.
 *
 * THE TOOLTIP IS THE CELL'S OTHER HALF and lives only here, carrying three
 * things the row itself cannot: the sentence's own CLOCK (a quotation with no
 * timestamp is a claim about now, and this one can be twenty tool calls old),
 * the full text the ellipsis took, and THE LIVE TOOL NAME the sentence
 * displaced — carrying that name on the row instead cost the sentence ~90px of
 * clip at 1100px, measured against the prototype, to repeat the word "Bash"
 * down four rows of five.
 *
 * NEITHER THE CLOCK NOR THE TOOL CLAUSE GUESSES. A stamp this server cannot
 * verify — unparseable, or further ahead of its clock than `MAX_SIGNAL_SKEW_MS`
 * explains — is DROPPED rather than clamped, because `liveDuration` floors at
 * zero and a fast-clocked sender would otherwise read a permanent "0s ago" on a
 * sentence `toolsSince` has already declared unknown for that same reason. And
 * "between tool calls" is only said of a loop that is between them: a blocked
 * or idle row with no live tool gets no tool clause at all, since its parent
 * line already says it is stopped at a prompt.
 */
function saidTail(
  said: { text: string; atIso: string },
  s: LiveSession,
  waiting: number,
  nowMs: number,
): HTMLElement {
  const cell = el("span", { class: "live-tool said" }, said.text);
  const clauses: string[] = [];
  const atMs = Date.parse(said.atIso);
  const datable = Number.isFinite(atMs) && atMs <= nowMs + MAX_SIGNAL_SKEW_MS;
  clauses.push(
    datable
      ? `the last thing this session's own loop said, ${liveDuration(nowMs - atMs)} ago`
      : "the last thing this session's own loop said",
  );
  // THE SENTENCE'S OWN COUNTER, and since live-row v3 PR 2 it is the only place
  // this number appears. It is `toolsSince` — calls made at or after THIS
  // SENTENCE — while the chip beside it on the row is `toolsThisTurn`, calls
  // made since the last prompt. Two denominators over the same ring, so the row
  // and the tooltip can legitimately read 3 and 12 at the same moment; spelling
  // the clause out in words ("3 tool calls since") is what keeps that from
  // looking like a contradiction. NULL says nothing at all: the ring cannot
  // vouch for this sentence's aftermath, and a tooltip that guessed would be the
  // one thing this field exists to prevent.
  const n = s.toolsSince;
  if (n !== null && n !== undefined) {
    clauses.push(
      n === 0
        ? "no tool call since"
        : `${n >= MAX_TOOL_RING ? `${MAX_TOOL_RING} or more` : n} tool call${n === 1 ? "" : "s"} since`,
    );
  }
  if (s.toolName) {
    clauses.push(s.state === "working" ? `now on ${s.toolName}` : `last tool call ${s.toolName}`);
  } else if (waiting > 0) {
    clauses.push(`between tool calls, ${waiting} subagent${waiting === 1 ? "" : "s"} still running`);
  } else if (s.state === "working") {
    clauses.push("between tool calls");
  }
  cell.title = `${clauses.join(" — ")}: “${said.text}”`;
  return cell;
}

/**
 * HOW MUCH THIS ACTOR HAS DONE, as a chip: `12 tools`.
 *
 * ONE SHAPE FOR EVERY ACTOR ON THE PANEL (live-row v3), and the denominator is
 * always "this actor's current stretch of work" — which is a different clause
 * for each of them and the same sentence to a reader:
 *  - `"loop"` — the session's own loop, counted over its CURRENT PROMPT
 *    (`toolsThisTurn`). A LOWER BOUND that SATURATES at the ring's own size and
 *    is drawn `64+` there: hook POSTs are fire-and-forget, and a flat "64" would
 *    be the only number on this panel pretending to be exact.
 *  - `"agent"` — one subagent, counted from THIS SERVER'S FIRST SIGHTING of it.
 *    A lower bound that does NOT saturate: it is fed by a per-agent counter
 *    whose bound is on how many agents are tracked, not on how busy one was.
 *    Two different structures behind one chip shape, which is why the tooltips
 *    say which is which rather than leaving `64+` to imply a shared ceiling.
 *
 * NULL DRAWS NOTHING AT ALL — no chip, no em dash, no `0 tools`. Null is
 * UNKNOWN: the minutes after a restart (both counters are memory-only and
 * stripped from the disk mirror while the tails beside them are restored), an
 * agent whose first call has not landed, a turn whose prompt event was lost. The
 * prototype drew an italic `— tools` for this and it was declined: a placeholder
 * in the space where a number goes is read as a number that is somehow zero, and
 * this counter's whole value is that it never claims idleness it did not watch.
 *
 * `Number.isInteger` and `>= 0`, the same guard `toolTail` states: the value
 * crosses a network boundary as a plain JSON number, and neither `-1 tools` nor
 * `12.5 tools` is a thing a counter can report.
 */
function liveCountChip(n: number | null | undefined, who: "loop" | "agent"): HTMLElement | null {
  if (!Number.isInteger(n) || (n as number) < 0) return null;
  const count = n as number;
  // Only the loop's count can saturate — see above.
  const capped = who === "loop" && count >= MAX_TOOL_RING;
  const chip = el(
    "span",
    { class: "live-since" },
    capped ? `${MAX_TOOL_RING}+ tools` : `${count} tool${count === 1 ? "" : "s"}`,
  );
  if (who === "loop") {
    chip.title = capped
      ? `this session's own loop has made at least ${MAX_TOOL_RING} tool calls this turn — ` +
        `the ring behind this counter holds ${MAX_TOOL_RING}`
      : `this session's own loop has made ${count} tool call${count === 1 ? "" : "s"} this ` +
        "turn — at least, since a hook POST can be lost";
  } else {
    // THE RE-SIGHT CAVEAT, said on the row rather than left in a comment. The
    // counter's map evicts the least-recently-active agent past
    // `MAX_AGENTS_SEEN`, and an evicted agent that is then sighted again starts
    // over at 1 — a confident wrong number rather than a null. It is rare (32
    // tracked agents per session) and it is not detectable from the entry, so
    // the honest place for it is the tooltip of the number it can be wrong in.
    chip.title =
      `this subagent has made at least ${count} tool call${count === 1 ? "" : "s"} since this ` +
      `dashboard first saw it — at least, since a hook POST can be lost, and since the ` +
      `dashboard tracks ${MAX_AGENTS_SEEN} agents per session and this one may have been ` +
      "re-sighted after being dropped";
  }
  return chip;
}

/**
 * THE WAIT, as the count chip's neighbour: `waiting on 4`.
 *
 * ITS OWN RULE SINCE live-row v3 PR 2, and it needs one. It used to be the other
 * branch of a single chip that `toolsSince` picked between: `> 0` drew the
 * count, `=== 0` with agents running drew the wait, and the two were exclusive
 * because a loop that had made no call since it last spoke was exactly the loop
 * worth describing as blocked. The count beside it is `toolsThisTurn` now, and
 * that exclusivity silently became unreachability — a `Task` dispatch is itself
 * a counted `PreToolUse`, so a delegating turn has `>= 1` by construction and
 * the zero the wait branch tested for can no longer happen on the only kind of
 * row that could show it.
 *
 * So the wait is drawn on its own terms: agents of this session are running,
 * therefore the row says so, whatever the count beside it reads. Both chips on
 * one row is the ordinary shape of delegation ("12 tools · waiting on 4"), and
 * the pair is more informative than either was alone.
 *
 * AND THAT IS NOT THE NULL-AS-ZERO HAZARD THE OLD CHIP DOCUMENTED, which was
 * the one reason to fear an independent wait. The old worry was that a `null`
 * count read as a zero would draw a confident `waiting on 4` on every delegating
 * session seconds after a deploy — but the wait was being INFERRED FROM THE
 * COUNT there. Here it is read off `agents`, which comes from the transcripts
 * rather than from a memory-only ring and survives a restart intact. A wait
 * drawn beside an unknown count is two honest statements, not one guess.
 *
 * `waiting` is already gated on the session being `working` by its one caller —
 * a blocked or idle row does not claim a wait, since its parent line has
 * already said it is stopped.
 */
function liveWaitChip(waiting: number): HTMLElement | null {
  if (!Number.isInteger(waiting) || waiting <= 0) return null;
  const chip = el("span", { class: "live-since wait" }, `waiting on ${waiting}`);
  chip.title =
    `${waiting} of this session's subagents ${waiting === 1 ? "is" : "are"} still running — ` +
    "the rows below are what is working";
  return chip;
}

/**
 * The session's own main loop, as the first child row of its block.
 *
 * It carries `data-parent-row`, not `data-agent`: clicking "what the session
 * itself is doing" is clicking the session.
 *
 * ALWAYS RENDERED once the tree renders, tail or no tail — it is a FIXED row,
 * not a tail-shaped one. Gating it on `toolName` made the row blink in and out
 * on the parent's own turn boundary: the tail is null between tool calls, so
 * every ~10s poll that caught the gap dropped the first child row and shifted
 * every agent under it up one line. A click aimed at row N then landed on row
 * N−1 — the exact misroute the whole swap machinery exists to prevent. A quiet
 * main loop says so, in the same muted voice the parent row uses for idle.
 */
function liveMainRow(s: LiveSession, agents: LiveAgentRow[], nowMs: number): HTMLElement {
  const kid = el("div", { class: "live-kid" });
  const row = el("div", { class: "live-krow main" });
  row.dataset.parentRow = "";
  row.append(el("span", { class: "live-kdot main" }));
  row.append(el("span", { class: "live-ktype" }, "main loop"));
  // THE MODEL, so the tier split of a delegating session (a Fable main loop
  // over four Opus finders) is legible inside the block rather than off the
  // pill at the far right of the row above. It is NOT a column and must not be
  // described as one: these rows are flex, with no shared track, so this label
  // sits at whatever x `main loop` leaves it and a child's sits after a type
  // and an optional launch label. Near its children's, not aligned with them.
  //
  // TWO VOCABULARIES meet here and neither is wrong. This value is
  // the status line's display name ("Fable 5", "Opus 5 (1M context)"), the only
  // form a heartbeat carries; a child's is a raw model id with `claude-`
  // stripped ("opus-5"), the only form its usage rows carry. Normalizing either
  // way would mean inventing a name for a model this dashboard was told about
  // rather than one it read.
  if (s.model) {
    const model = el("span", { class: "live-kmodel" }, s.model);
    model.title = `this session's main loop is running ${s.model}`;
    row.append(model);
  }
  // THE WAIT, computed once for all three rungs below and for the tooltip.
  //
  // ONLY while the session is working, and the two other states are why. A
  // `needs-attention` row is stopped at a permission prompt: its parent line
  // says "waiting for you", and this row claiming a wait on the fan-out one
  // line below it would be two contradictory accounts of the same blocked
  // loop. An `idle` row is not waiting on anything either — a background
  // agent may still be running under a session whose turn has ended. Neither
  // gets a wait, in the tail or in a chip.
  //
  // THE GATE IS ON THE WAIT, NOT ON THE SENTENCE. A blocked session that has
  // said something still says it: the sentence is a quotation carrying its own
  // clock, and an idle loop showing what it signed off with is right rather
  // than stale. Only the claim "it is waiting on these agents" needs the loop
  // to actually be running.
  //
  // Counted over EVERY agent the payload carries, not over the ones this
  // block happens to draw: the `+N more` cap is a rendering limit, and a main
  // loop waiting on 9 agents with 6 rows shown is still waiting on 9.
  const waiting = s.state === "working" ? agents.filter((a) => a.state === "running").length : 0;
  // THE TAIL LADDER, first match wins:
  //   1. a sentence is known                     -> the sentence  (+ up to two
  //                                                  chips: count, wait)
  //   2. no sentence, a live tool tail           -> the tool tail, as before
  //   3. neither, working, agents running        -> `waiting on N subagents`
  //   4. otherwise                               -> `—`
  //
  // RUNG 2 IS THE INGEST WINDOW and is why the tool tail keeps its place rather
  // than being replaced. `said` is read from ingested transcript rows, which
  // arrive on a ~1-minute tick; a session younger than that tick has said
  // plenty and this dashboard has read none of it. A live tool call is a worse
  // answer than prose and a much better one than a blank.
  //
  // A BLANK SENTENCE IS NOT A SENTENCE, and the guard trims because a truthiness
  // test does not: `"   "` is truthy, and it would take rung 1 — a bright empty
  // cell where a live tool name was available, with a `12 tools` chip hung on
  // nothing. The server's `sanitizeOneLine` nulls whitespace-only text today, so
  // this is a latent coupling rather than a live bug; the ladder should not
  // depend on a sanitizer two modules away to know what it is rendering.
  const said = s.said && s.said.text.trim() ? s.said : null;
  if (said) {
    // THE LOG'S CONTROL, before the sentence it opens the history of.
    //
    // GATED ON THE SENTENCE, not on the row: a `said` is proof this session has
    // at least one ingested assistant line, so a twisty drawn beside one always
    // opens onto something. On rungs 2-4 there is no sentence — no ingested
    // prose at all, or none this server could date — and a control there would
    // be one whose only possible answer is "nothing written yet".
    //
    // BEFORE the sentence and after the model, which is where the prototype put
    // it (variant C) and the only place on this row that stays put: the
    // sentence is the elastic cell and the rail is a fixed grid, so a control
    // appended after either would move under the reader as the sentence grows.
    // It also keeps the control in the default flex group at ≤560px, so the
    // twisty stays on the row's first line while the sentence takes its own.
    row.append(liveProseTwisty(s.sessionId));
    row.append(saidTail(said, s, waiting, nowMs));
    // The chips go AFTER the sentence in the DOM: on a desktop row they read in
    // that order, and at ≤560px they land on the row's first line rather than
    // their own, because the sentence takes `order: 3` from the tail rule there
    // and they stay in the default group with the type and the model.
    //
    // TWO CHIPS NOW, NOT ONE OF TWO. The count is `toolsThisTurn` — this row's
    // share of the campaign's one uniform answer, the same question the agent
    // rows below it answer — and the wait is drawn independently beside it (see
    // `liveWaitChip` for why the old exclusivity had to go). `toolsSince` is no
    // longer drawn on this row at all; the "how stale is that sentence" question
    // it answers lives in the sentence's own tooltip.
    const count = liveCountChip(s.toolsThisTurn, "loop");
    if (count) row.append(count);
    const wait = liveWaitChip(waiting);
    if (wait) row.append(wait);
  } else if (s.toolName) {
    // AND NO COUNT CHIP ON THIS RUNG, deliberately. `toolTail` renders the count
    // itself (`Bash · 12 tools`), from the same `toolsThisTurn` the chip one rung
    // up draws — appending a chip here as well would print the number twice on
    // one row. Dropping the argument instead was the other option and is worse:
    // `toolTail` falls through to the raw `tool_input` scalar when `n` is
    // absent, which is the 120-characters-of-shell rendering #113 removed. The
    // tail goes when the sentence lands on every row (PR 4), and the chip
    // becomes unconditional then.
    row.append(
      toolTail(
        s.toolName,
        s.toolSummary,
        s.state === "working"
          ? "the tool call this session's own loop is on, from its hook events"
          : "the last tool call of this session's turn",
        s.toolsThisTurn,
      ),
    );
  } else {
    // NO TOOL TAIL AND NO SENTENCE, and the row says WHY rather than drawing a
    // dash. A null tail on a WORKING session that has fanned out is the
    // ordinary shape of delegation — the loop dispatched its agents and is
    // waiting on them, which is a fact worth reading, not an absence.
    const many = waiting !== 1;
    const idle = el(
      "span",
      { class: "live-tool idle" },
      waiting > 0 ? `waiting on ${waiting} subagent${many ? "s" : ""}` : "—",
    );
    idle.title =
      waiting > 0
        ? `this session's own loop is between tool calls while ${waiting} of its ` +
          `subagents ${many ? "run" : "runs"} — the rows below are what is working`
        : "this session's own loop is between tool calls — its subagents below are " +
          "what is running";
    row.append(idle);
  }
  // AN EMPTY RAIL, and it is not decoration. `liveRail`'s invariant is that
  // every row of this panel draws the same track list; this was the one row
  // that drew none, so its tool tail — `flex: 1 1 auto` — ran straight through
  // the money column and out to the panel's right edge, crossing under the
  // costs of every row above and below it. An empty cell gives the tail the
  // same right boundary its siblings have. It carries no figures of its own
  // (the session's cost is on the parent line above it, and this row is a part
  // of that session rather than a second one), so every cell stays empty.
  row.append(liveRail());
  kid.append(row);
  // THE LOG, under the row and INSIDE the same `.live-kid` — so it inherits the
  // child column's indent (36px, 20px on a phone) instead of restating it, and
  // the tree's own elbow at `left: 13px` runs down past it to the agent rows
  // below rather than stopping at a gap. A second indent here would be a second
  // level of nesting on the one axis this panel uses to mean containment, and
  // the log is not a child of the row — it is the same row's history.
  if (said && liveProseOpen.has(s.sessionId)) kid.append(liveProseLog(s.sessionId, said));
  return kid;
}

/**
 * The narration log's twisty: `▸` on the main-loop row, beside the sentence.
 *
 * `data-prose-twisty`, NOT `data-twisty`, and the distinction is the whole
 * routing argument. The block's click handler matches with `closest()`, which
 * matches the element itself — so a control carrying `data-twisty` inside a
 * child row would take the TREE's branch, collapse the whole block, and delete
 * the row the control sits on. Its own attribute gets its own branch, ordered
 * above `[data-parent-row]` (which this row carries, and which would otherwise
 * swallow the click and navigate away from a control that toggles).
 *
 * The state is read from the module, not from the DOM: unlike the tree twisty
 * there is no default to undo — closed is closed — so there is nothing to carry
 * on the element.
 */
function liveProseTwisty(sessionId: string): HTMLElement {
  const open = liveProseOpen.has(sessionId);
  const tw = el("span", { class: "live-ptwisty" }, open ? "▾" : "▸");
  tw.dataset.proseTwisty = "";
  tw.title = open
    ? "hide what this session's loop has been saying"
    : "show what this session's loop has been saying, newest first";
  return tw;
}

/**
 * The log itself: one line per sentence, newest first, each with its clock.
 *
 * RENDERED FROM THE CACHE, never from the DOM it drew last time — see
 * `liveProseLines`. Three states, and they are told apart on purpose: no cache
 * entry with a fetch in flight is a wait, an empty list is an answer, and a
 * list is the log. A wait rendered as an empty log is how a reader learns to
 * distrust the panel.
 *
 * THE FETCH IS KICKED FROM HERE for the stale case only. The expand's own fetch
 * is fired by the click handler, because "the reader asked" is an event and not
 * a state; this one is a state — the row's sentence is newer than the log's
 * head — and it has to be re-checked on every paint, since the payload that
 * makes it true arrives on the poll.
 *
 * CLOCKS, not ages. The rows on the panel are all "3m ago" because they are
 * about now; a log is a column of moments, and relative ages down a column are
 * unreadable (five rows of "12m ago" that were minutes apart). The absolute
 * time is also what a reader compares against the transcript.
 */
function liveProseLog(sessionId: string, said: { text: string; atIso: string }): HTMLElement {
  if (proseStale(sessionId, said)) fetchProse(sessionId, said.atIso);
  const log = el("div", { class: "live-prose" });
  const lines = liveProseLines.get(sessionId);
  if (!lines) {
    log.append(el("div", { class: "live-prose-line muted" }, "reading this session's lines…"));
    return log;
  }
  if (!lines.length) {
    // AN EMPTY LOG AND A BROKEN ONE READ DIFFERENTLY, though both are cached as
    // `[]`. "nothing written yet" under a row that is visibly showing a
    // sentence is the panel contradicting itself in the space of two lines, and
    // a reader who sees that once stops believing the empty state anywhere.
    // Closing and re-opening is the retry, and it is a gesture they already
    // have — so the message names the failure rather than offering a button.
    const why = liveProseFailed.has(sessionId)
      ? "couldn't read this session's lines"
      : "nothing written yet";
    log.append(el("div", { class: "live-prose-line muted" }, why));
    return log;
  }
  // THE NEWEST LINE'S DAY, which decides whether the whole column carries
  // dates. A log is 50 lines of one session and sessions are resumed: 2.5 % of
  // the corpus's 50-line windows span more than a calendar day, the worst 122
  // of them, and a bare "12:35" in that column is a time with no day attached.
  const headDay = dayKey(lines[0]!.atIso);
  for (const [i, line] of lines.entries()) {
    // THE HEAD LINE IS MARKED BY POSITION, not by stamp. The list is the same
    // query `said` came off, newest first, so its first row IS the row above
    // the log — matching `line.atIso === said.atIso` instead marked every line
    // that happened to share the stamp (the real corpus has 4-way duplicate
    // stamps inside a served 50, a loop emitting several sentences in the same
    // second), and marked NOTHING for the one poll where the payload's `said`
    // was newer than a log that had not re-fetched yet.
    const div = el("div", { class: i === 0 ? "live-prose-line now" : "live-prose-line" });
    const at = Date.parse(line.atIso);
    const stamp = new Date(at);
    const clock = el(
      "span",
      { class: "live-prose-at" },
      // `timelineTimeLabel`, the app's own instant label, rather than
      // `toLocaleTimeString`: that was the only such call in `src/`, and it
      // rendered seconds, at the visitor's locale, at a width that changed from
      // row to row — three things a column of clocks cannot afford. The route
      // drops undatable rows, so the fallback is the client refusing to trust a
      // route it did not write rather than a case it expects.
      Number.isFinite(at) ? timelineTimeLabel(stamp, dayKey(line.atIso) !== headDay) : "—",
    );
    if (Number.isFinite(at)) clock.title = stamp.toLocaleString();
    div.append(clock);
    // A TEXT NODE, exactly as the row's sentence is: model-authored prose off
    // an unauthenticated route, rendered as characters and never as markup.
    div.append(el("span", { class: "live-prose-text" }, line.text));
    log.append(div);
  }
  return log;
}

/** A line's LOCAL calendar day, for "does this column need dates on it". */
function dayKey(atIso: string): string {
  const t = Date.parse(atIso);
  return Number.isFinite(t) ? ymd(new Date(t)) : "";
}

/**
 * THE RAIL (live-nesting PR 3, cut to one track by live-row v3): the fixed money
 * column every row on this panel ends with.
 *
 * A GRID, not the tail of a flex row, and every row — a parent's line, the `main
 * loop` row and each subagent's — draws the same track list. That is what lets
 * the money be read straight down the panel instead of hunted for at a different
 * x on every line.
 *
 * THE INVARIANT IS "A CHILD ROW FILLS EXACTLY THE COST CELL", NOT "FOUR CELLS",
 * and the distinction is what this function's padding loop is for. It shipped as
 * four (cost, burn, % by reset, ctx) and the padding was `< 4`; v3 moved burn and
 * % by reset into the cost cell's tooltip and `ctx` out to `.live-main`, so the
 * list is one — but the rule is unchanged: a rail is padded to the FULL track
 * list, empty cells included, because a rail that emitted only the cells it had
 * figures for would slide the next figure one column left. Grow the track list
 * again and this loop's bound grows with it; it is `RAIL_CELLS` rather than a
 * literal so the two cannot drift.
 *
 * EVERY row means every row, including the `main loop` row, whose one cell is
 * empty. It has no figure to show — but a row with no rail has no right boundary
 * either, and its `flex: 1 1 auto` tool tail ran the full width of the panel,
 * straight through the money column the rest of the block lines up in. An empty
 * rail is a reserved column, which is exactly what the alignment invariant is
 * made of.
 */
const RAIL_CELLS = 1;

function liveRail(...cells: HTMLElement[]): HTMLElement {
  // BOTH BOUNDS, and the upper one is the half that was missing. The padding
  // loop below makes a SHORT rail correct; nothing made a long one fail. The
  // grid declares exactly `RAIL_CELLS` tracks, so an extra cell does not widen
  // the rail — it wraps onto an implicit second grid ROW, which makes that one
  // row of the panel taller than every other and puts a figure under the money
  // column instead of in it. A caller passing more cells than the track list has
  // is a change to the LAYOUT that forgot the stylesheet, which is exactly the
  // kind of drift this constant exists to catch.
  if (cells.length > RAIL_CELLS) {
    throw new Error(`liveRail: ${cells.length} cells for ${RAIL_CELLS} tracks`);
  }
  const rail = el("div", { class: "live-rail" });
  for (const c of cells) rail.append(c);
  while (rail.childElementCount < RAIL_CELLS) rail.append(el("span", {}));
  return rail;
}

/**
 * One rail cell: its text and its tooltip, or an em dash standing in for a
 * figure this row does not have.
 *
 * THE TOOLTIP IS NOT PART OF THE TEXT, and this function used to treat it as if
 * it were: a `null` text returned early, BEFORE the title was assigned. That was
 * harmless while the only tooltip on the rail described the figure printed in
 * the cell — and stopped being harmless the moment live-row v3 moved burn and
 * "% by reset" INTO the cost cell's tooltip. An event-only session (hook-born,
 * no status line yet — `sessionCostUSD` is `rec.latest?.sessionCostUSD ?? null`
 * in routes.ts) has no cost and can perfectly well have a DB-derived burn, so
 * the row rendered an empty cell and silently dropped both figures the panel had
 * for it.
 *
 * THE EM DASH IS THE OTHER HALF OF THE FIX, and it is required rather than
 * decorative. ".live-rail" is a grid with "align-items: baseline": an empty span
 * has no line box, so it is a zero-height item and a tooltip on it can never be
 * hovered. A cell carrying a tooltip therefore has to paint something. It says
 * "—" rather than "$0.00", which would be a figure this row does not have.
 *
 * A cell with NO tooltip and no text stays genuinely empty — that is the
 * `main loop` row's reserved column (see `liveRail`), which must draw nothing.
 */
function railCell(cls: string, text: string | null, title?: string): HTMLElement {
  const cell = el("span", { class: cls });
  if (text !== null) cell.append(text);
  else if (title) cell.append("—");
  if (title) cell.title = title;
  return cell;
}

/**
 * One delegated subagent as a row: dot, type, model, age, tool tail, cost.
 *
 * A FINISHED agent does not narrate a live tool. Its tail is only ever cleared
 * by `SubagentStop` plus a 30-minute read-side age-out, so a `just-finished`
 * row showing "Grep …" would be claiming an agent that returned two minutes ago
 * is still grepping. The tail moves into the row's tooltip as what it is — the
 * last thing that agent was seen doing.
 *
 * A typeless row is not an error state: for a few seconds after an agent starts
 * its transcript hasn't been ingested, so nothing on this machine knows its type
 * yet. It says so in the tooltip rather than rendering an alarming label.
 */
function liveAgentRow(a: LiveAgentRow, nowMs: number): HTMLElement {
  const running = a.state === "running";
  const kid = el("div", { class: "live-kid" });
  const row = el("div", { class: running ? "live-krow" : "live-krow done" });
  // The click target's identity: never `data-session`, which would collide with
  // its own parent in `swapLivePanel`'s keep map and delete rows.
  row.dataset.agent = a.agentId;
  row.append(el("span", { class: running ? "live-kdot" : "live-kdot done" }));
  const type = el("span", { class: a.agentType ? "live-ktype" : "live-ktype untyped" },
    a.agentType ?? "agent");
  row.append(type);
  // THE LAUNCH LABEL, and the reason this row is worth reading at all when six
  // of them say `opus-finder · Opus 5`. Absent means ABSENT: no placeholder, no
  // empty quotes, no "(no description)" — the row already says everything else
  // it knows, and a synchronous agent simply has no link to its launch line
  // yet. Appending it as a text node, like every other untrusted string on this
  // panel (it is prompt-authored; it is sanitized and capped on the way into
  // the DB, not escaped, because escaping here would print `&amp;` on the row).
  //
  // RECOVERABLE WHEN CLIPPED, on this panel's standing rule: anything that can
  // ellipsise carries its untruncated value in a tooltip (the model pill, the
  // project name, every rail cell). A clipped label is otherwise unreadable,
  // and this is the one cell on the row whose whole job is to be read. It is
  // tooltipped BOTH on the span (hovering the label itself) and in the row
  // tooltip below (hovering anywhere else on the row) — the span's own title
  // wins over the row's inside its box, which is the behaviour wanted.
  if (a.description) {
    row.append(el("span", { class: "live-kdesc", title: a.description }, a.description));
  }
  if (a.model) row.append(el("span", { class: "live-kmodel" }, modelLabel(a.model)));
  row.append(el("span", { class: "live-kage" }, agentAge(a, nowMs)));
  if (running && a.toolName) {
    row.append(toolTail(a.toolName, a.toolSummary, "the tool call this subagent is on"));
  }
  // HOW MUCH THIS AGENT HAS DONE — the row's half of the uniform answer, and the
  // first thing on a subagent row that is about the agent's WORK rather than
  // about its identity or its cost.
  //
  // NOT GATED ON `running`, unlike the tail above it. A finished agent is not on
  // a tool, so narrating one would be a false claim about the present; a
  // finished agent HAS made its calls, and a `done` row — which this panel keeps
  // drawing for the whole just-finished window — is exactly where the total is
  // worth reading. (The counter's own lifecycle is what makes this possible:
  // `SubagentStop` clears the tail and deliberately leaves the count.)
  //
  // Null draws nothing, which is most agents most of the time: unarmed hosts,
  // the seconds before a first call, and every row for a few minutes after a
  // dashboard restart.
  const count = liveCountChip(a.toolCount, "agent");
  if (count) row.append(count);
  // The child's own rail: its cost, in the same column as its parent's. It fills
  // the whole track list now that the list is one cell long — which is what
  // #62's invariant always asked for, stated the other way round: the child
  // fills EXACTLY the cost cell, and the cell it fills is the parent's.
  //
  // MUTED AT ZERO on the same rule as the parent's, and for the reason the
  // shared column exists: an agent that has cost nothing yet is the same figure
  // as a session that has, one line up and one size down. Muting only the
  // parent gave two `$0.00`s in one column two different emphases, which reads
  // as a difference in the numbers rather than a difference in the rows.
  row.append(
    liveRail(
      railCell(
        a.costUSD === 0 ? "live-cost live-kcost zero" : "live-cost live-kcost",
        formatUsd(a.costUSD),
        "this subagent's cost so far",
      ),
    ),
  );
  // Composed from independent clauses rather than branched on `agentType`: a
  // ternary over the type dropped the "last tool call" line for an UNTYPED
  // finished agent, which is the row that needs it most — its type is the one
  // thing the tooltip cannot say, so the tool it was last on is all the reader
  // has to recognise it by.
  const parts: string[] = [
    a.agentType
      ? `${running ? "running" : "just finished"} subagent`
      : "subagent type not known yet — its transcript hasn't been ingested " +
        "(or it predates the type field)",
  ];
  // The label again, in full. It is on the span too, but the span is exactly
  // the box that gets narrow: at the widths where the row is worth hovering the
  // label may be a few characters and an ellipsis, and hitting it is a smaller
  // target than the row it sits in.
  if (a.description) parts.push(`asked to: ${a.description}`);
  if (a.skill) parts.push(`launched inside /${a.skill}`);
  if (!running && a.toolName) {
    parts.push(`last tool call: ${a.toolName}${a.toolSummary ? " " + a.toolSummary : ""}`);
  }
  parts.push(`started ${a.startedAt}`);
  row.title = parts.join(" · ");
  kid.append(row);
  return kid;
}

/**
 * One session as a BLOCK: its own line, then an indented row per subagent.
 *
 * THE CLICK CONTRACT, which is the whole reason this is one node and one
 * handler. `swapLivePanel` keeps the block whose `data-session` matches across
 * the 10s re-render and copies the fresh children into it — so the handler a
 * block was BORN with is the handler it dies with, while its contents are
 * replaced wholesale every poll. A session rendered flat that later fans out
 * therefore cannot be given a "flat" handler now and a "tree" handler later: it
 * would keep the flat one and send every child click to the session. Hence one
 * handler shape for every block on this panel, agents or none, and no handler
 * at all on the rows inside it.
 *
 * The routing is POSITIVE — each branch matches a target it recognises, and an
 * unmatched target is DROPPED. The tempting inverse ("navigate unless this is a
 * child") is wrong for the case the swap exists to handle: a press that
 * straddles a swap releases on the block itself, matches no child selector, and
 * would navigate somewhere nobody clicked. A dropped click, never a wrong one.
 */
export function liveRow(
  s: LiveSession,
  nowMs: number,
  lim: Limits | null,
  folded = false,
  /** This host's ttyd base, or null — see `liveAttachUrl`. */
  attachBase: string | null = null,
  /**
   * The project label of the row DIRECTLY ABOVE this one inside the same host
   * group, or null when this row starts a group. Only ever compared for
   * equality — see the project-once rule below, which is scoped to CONSECUTIVE
   * rows and to nothing else.
   */
  prevProject: string | null = null,
): HTMLElement {
  const block = el("div", { class: "live-row" });
  block.dataset.session = s.sessionId;
  const sessionHash = "#/session/" + encodeURIComponent(s.sessionId);
  block.onclick = (ev) => {
    const t = ev.target as HTMLElement | null;
    if (!t || typeof t.closest !== "function") return;
    // CONTROLS FIRST, then links, and the order is load-bearing rather than
    // stylistic. Every branch uses `closest`, so a control drawn INSIDE a row —
    // which is exactly what live-nesting PR 4's per-row twisty is — matches both
    // its own selector and the row's. Whichever branch is tested first wins, so
    // testing `[data-agent]` first would navigate away from a button whose only
    // job is to toggle. A control must never be a link, at any nesting depth.
    //
    // THE NARRATION LOG'S TWISTY, and it is FIRST because it is the deepest
    // control on the block: it sits inside the `main loop` row, which carries
    // `[data-parent-row]`, so every branch below would match it. Its own
    // attribute is what keeps it out of the TREE twisty's branch — `closest()`
    // matches the element itself, so re-using `data-twisty` here would collapse
    // the whole block and delete the row the control is drawn on.
    //
    // THE FETCH IS FIRED ON THE OPENING CLICK, not on the paint that follows
    // it: "the reader asked" is an event, and a state-driven fetch would have
    // to invent a condition that is true exactly once. It runs even when the
    // session is already cached — an expand is also the reader's own refresh,
    // and it is the only gesture that recovers a log whose fetch failed.
    const proseTwisty = t.closest("[data-prose-twisty]");
    if (proseTwisty) {
      if (liveProseOpen.has(s.sessionId)) liveProseOpen.delete(s.sessionId);
      else {
        liveProseOpen.add(s.sessionId);
        // Armed for the sentence the row is showing, so the paint that follows
        // this fetch does not fire a second one for the same head — and so a
        // route that answers with something older than `said` costs one
        // request here rather than one per paint forever (`proseStale`).
        fetchProse(s.sessionId, s.said?.atIso ?? null);
      }
      liveRepaint();
      return;
    }
    // THE PER-SESSION TWISTY (PR 4). It reads the state it is toggling off the
    // ELEMENT rather than recomputing it from `s`: this closure holds the
    // payload the block was born with, which the 10s swap does not refresh, so
    // a default recomputed here would be derived from agents that may have
    // finished several polls ago. The twisty itself is rebuilt every render.
    //
    // AN EXACT UNDO IS AN UNDO. Writing the new state unconditionally made the
    // state one-way: collapse then re-open turned "untouched" into a standing
    // `true`, and there was no gesture left that returned the block to
    // following the default — so a block the reader opened once kept drawing
    // its finished fan-out for days. When the new state equals what an
    // untouched block would draw right now, the entry is DELETED instead.
    // (`data-twisty-default` is this render's default, written by `liveTwisty`;
    // recomputing it from `s` here would read agents that finished long ago.)
    const twisty = t.closest<HTMLElement>("[data-twisty]");
    if (twisty) {
      const want = twisty.dataset.twisty !== "open";
      if (want === (twisty.dataset.twistyDefault === "open")) liveTreeOpen.delete(s.sessionId);
      else liveTreeOpen.set(s.sessionId, want);
      liveRepaint();
      return;
    }
    if (t.closest("[data-more]")) {
      if (liveAgentsExpanded.has(s.sessionId)) liveAgentsExpanded.delete(s.sessionId);
      else liveAgentsExpanded.add(s.sessionId);
      liveRepaint();
      return;
    }
    // THE ATTACH LINK, and this branch exists only to get OUT of the way. It is
    // a real `<a target="_blank">`, so the browser's default action is what
    // opens the terminal; without the early return the same click would also
    // route the page behind it to the session's drill-down, and the reader would
    // come back from the terminal to a page they never navigated.
    if (t.closest("[data-attach]")) return;
    const agent = t.closest<HTMLElement>("[data-agent]");
    if (agent?.dataset.agent) {
      location.hash = sessionHash + "/agent/" + encodeURIComponent(agent.dataset.agent);
      return;
    }
    if (t.closest("[data-parent-row]")) location.hash = sessionHash;
  };

  // THE TREE, OR NOT, decided before anything is drawn — the parent line's own
  // contents depend on it (the twisty, the collapsed chip and where the tool
  // tail goes).
  //
  // A session with subagents moves its own tool tail down to a `main loop` child
  // row, so "who is running what" reads as one column of rows rather than a
  // sentence wedged between the title and the money. A session WITHOUT them
  // keeps the shipped one-line shape — and so does a FOLDED ghost, whatever it
  // has running: the fold's whole job is one line per dead-looking session, and
  // a tree inside it (or a twisty offering one) would defeat it. THE FOLD WINS.
  //
  // A COLLAPSED block renders exactly like a session with no agents, plus the
  // chip: tail back on the parent line, no `.live-kids`, no main-loop row.
  const agents = sortLiveAgents(s.agents ?? []);
  const nests = !folded && agents.length > 0;
  const tree = nests && liveTreeExpanded(s.sessionId, agents);

  // THE WAVE BOUNDARY, and both kinds of expansion state are reset on it.
  //
  // An interval in which the session reports NO agents is the end of the
  // fan-out every choice on this block was made about. `pruneLiveExpansion`
  // does not cover it — the SESSION is still here, it is merely between waves —
  // so without this a block collapsed at 09:00 was still collapsed when a
  // brand-new fan-out arrived at 14:00, silently folded away with no twisty
  // ever drawn in between to say why. Same argument the `+N more` state has
  // made since it shipped: state whose subject is gone is a state the reader
  // never asked for and cannot see the cause of.
  if (agents.length === 0) {
    liveTreeOpen.delete(s.sessionId);
    // THE NARRATION LOG GOES WITH THEM, for the same reason and at the same
    // moment. Its twisty only exists on the `main loop` row, which only exists
    // inside a tree — so between waves the log has no control on screen, and an
    // open one left in the set springs back hours later with a cache of what
    // the loop was saying before the last fan-out ended. That stale column gets
    // one paint before the re-fetch replaces it, which is one paint of a
    // confident wrong answer. The marker goes too: the sentence it was armed
    // for belongs to the wave that just ended.
    liveProseOpen.delete(s.sessionId);
    liveProseLines.delete(s.sessionId);
    liveProseFailed.delete(s.sessionId);
    liveProseFetchedFor.delete(s.sessionId);
  }
  // STICKY EXPANSION, dropped here — ABOVE the `!tree` return below and not
  // inside the tree, which is where it sat when the twisty landed. A session
  // expanded at 8 agents that shrinks back under the cap has no `+N more` row
  // left to collapse it, so its id would sit in the set for the life of the tab
  // and a later fan-out would re-expand by itself; a COLLAPSED block returns
  // before the tree renders, so gating the cleanup on the tree meant exactly
  // the sessions whose rows nobody can see never got cleaned. Under the cap
  // there is nothing to expand, so the state has no meaning: forget it.
  // (Folded ghosts are left alone: their rows are unreachable either way, and
  // this is the shape the state had before the fold existed.)
  if (!folded && agents.length <= LIVE_AGENT_ROW_MAX) liveAgentsExpanded.delete(s.sessionId);

  const row = el("div", { class: "live-parent" });
  row.dataset.parentRow = "";
  // THREE CELLS, in this order and no other (live-nesting PR 3): who this row
  // is (`.live-main`, and the only cell that grows), what qualifies it
  // (`.live-marks`), and the money (`.live-rail`, one fixed column since
  // live-row v3 — it shipped as four). The
  // split is what gives the TITLE the elastic width — before it, the title
  // shared one flex row with the chips and lost, so a 60-character title was
  // cut to 30 while a `$0.00` sat at full width beside it.
  const main = el("span", { class: "live-main" });
  // The twisty column leads the line — the ONLY thing before the state dot, and
  // present on EVERY parent row: the control on a block that has a tree, an
  // inert slot of the same width on one that doesn't (`liveTwistySlot`, which
  // carries the argument). One left edge for every session, whatever it happens
  // to be running; only real children indent past it. It lives inside
  // `.live-main` rather than as a fourth cell of the parent row so the
  // three-cell structure PR 3 established (who / what qualifies / the numbers)
  // is not widened by a control.
  main.append(
    nests ? liveTwisty(tree, agents.length, liveTreeDefaultOpen(agents)) : liveTwistySlot(),
  );
  main.append(el("span", { class: `live-dot ${s.state}` }));

  const proj = s.project ? projectLabel(s.project) : "—";
  // THE TITLE IS DECIDED BEFORE THE PROJECT IS DRAWN, because the project's own
  // rule depends on the answer. See the two comments below, which are one rule
  // read in two halves.
  const title = s.title ?? s.sessionId.slice(0, 8);
  const titleText = title === proj ? "" : title;
  // THE PROJECT, ONCE PER RUN OF CONSECUTIVE ROWS THAT SHARE IT (live-row v3,
  // cheap win 2). Under `mini` three rows in a row read `claude-usage`, at up to
  // 20ch each, in the cell the whole row is starved of — it is the GROUP's
  // label, repeated per row. #99 did this for one case (an untitled session
  // whose title IS the project name) and the rule generalises.
  //
  // CONSECUTIVE, never "seen anywhere on the panel": the panel is ordered by
  // state and recency, not grouped by project, so hiding a project's second
  // appearance three rows below its first would read as a different session
  // rather than as the same one. `prevProject` is the row directly above inside
  // this host group, and the caller resets it per group and per list.
  //
  // AND ONLY WHILE THE ROW STILL HAS A TITLE. The two suppressions compose: an
  // untitled session already renders an EMPTY title cell (#99, just above), so
  // suppressing its project too would leave a row identified by nothing at all —
  // a dot, a model pill and an age, on a panel whose job is to say which session
  // is which. The blank-title rule wins; this one stands down for that row, and
  // the row after it compares against the project that row still shows.
  const repeatProj = prevProject !== null && prevProject === proj && titleText !== "";
  // SUPPRESSED IN CSS, NOT BY BLANKING THE TEXT, and the phone is why. The
  // prototype emitted the cell empty; on a 393px screen that leaves a row whose
  // first line is a dot and a chip, because the phone layout makes the PROJECT
  // the identity (it gives the title a line of its own and hides the model
  // outright — see "THE PHONE LAYOUT" in server.ts). A row is not the same
  // shape at both widths, so the decision cannot be baked into the text.
  // The class carries it instead: ".live-proj.repeat" is capped to zero width on
  // the desktop sheet and the phone block's own ".live-main .live-proj" rule —
  // same specificity, later in source — hands the name straight back.
  const projEl = el("span", { class: repeatProj ? "live-proj repeat" : "live-proj" }, proj);
  // The FULL label in the tooltip, because the cell is capped in CSS now
  // (`meadow-contribution-beregning` is 190px of nowrap, unshrinkable width and
  // it took that width out of the title) and an ellipsised project name must
  // still be identifiable. Set unconditionally, then overwritten below for a
  // pending one — that row's tooltip has something more important to say, and
  // it names the directory the label came from anyway.
  projEl.title = s.project ?? proj;
  if (s.projectPending) {
    // Provisional: derived from the heartbeat's cwd because the session has no
    // ingested rows yet. Marked, never silently presented as the real thing.
    projEl.classList.add("muted");
    projEl.title = `${s.project ?? proj} — project not ingested yet, showing the session's working dir`;
  }
  main.append(projEl);
  // THE TITLE, unless it would print the project name a second time.
  //
  // `/api/live`'s title precedence ends in the basename of the session's cwd
  // (routes.ts), which is the string `projectLabel` just rendered one cell to
  // the left — so an UNTITLED session drew `claude-usage  claude-usage` and
  // told the reader nothing twice. Untitled is not a rare state: 1018 of the
  // 17.7k sessions in the corpus have no harvested title, because
  // `firstUserTextFromEntry` skips a `<command-name>` line and a session
  // launched as `/fable-orchestrate …` never types a prose prompt for the
  // scanner to keep.
  //
  // Blanked rather than substituted: this panel has no second name for a
  // session, and the row is still identified by the project — which is why the
  // project-once rule stands down on exactly this row (see `repeatProj` above).
  // The list used to read "the project, the model and the attach chip"; neither
  // of the other two is a guarantee. Live-row v3 hides the model pill while the
  // tree is open, and the attach glyph is drawn only for a zmx session on a host
  // with a ttyd. On a blank-titled row with an open tree and no attach, the
  // project name is the whole of the row's identity.
  //
  // But the CELL STAYS, empty, and that is the part worth stating. `.live-title`
  // is the only growing child of `.live-main`, so removing it entirely let the
  // model pill and the age slide left against the project name — untitled rows
  // then carried their `working 2m` at a different x than every titled row
  // above and below them, on a panel whose whole layout argument is that a
  // reader scans one column. An empty elastic cell holds the column.
  // (On a phone that cell is a LINE of its own — `.live-main .live-title` is
  // `flex: 1 1 100%` there — so the stylesheet hides it at `:empty`, where an
  // empty line would be pure scroll.)
  main.append(el("span", { class: "live-title" }, titleText));
  // THE ATTACH LINK (live-attach Tier 1): this session's terminal, one click
  // away, served by the host's own ttyd. Drawn only when the host has a ttyd
  // base AND the session reported a zmx name; neither half is guessable, so a
  // row missing either shows nothing — no placeholder, no dead link.
  //
  // WHERE IT SITS is the whole of what this comment has to say, and the first
  // version of it claimed a guarantee it did not have. It said the chip was put
  // in `.live-main` rather than `.live-marks` because the marks cell clips from
  // the right — true, and useless, because `.live-main` CLIPS FROM THE RIGHT
  // TOO. Appended last it was simply the first thing main dropped, and
  // `flex-shrink: 0` cannot help with that: the loss is the cell's clip, not
  // the chip's sizing.
  //
  // So it goes HERE, between the title and the trailing info (the model pill and
  // the age). DOM order is what a clipping cell drops in, so order IS the
  // priority: everything after this point is a fact the reader can get from the
  // drill-down, while this is the one thing on the row that DOES something.
  // Narrowing now eats the age, then the model, and the chip survives both.
  //
  // Measured rather than asserted — headless Chrome, this module's real output
  // under the real stylesheet, on the widest row this panel draws (a 20ch
  // project label, `Opus 5 (1M context)`, a 65-character title):
  //
  //   appended last:  whole at >= 860px of window, partial 850-810, GONE <= 800
  //   here:           whole at >= 690px,           partial 680-640, gone <= 630
  //
  // i.e. it now survives 170px further down, and stays whole through 800 and 760
  // where it used to be invisible. Below ~630px nothing survives in this cell
  // but the twisty, the dot and the title's own 12ch floor, which already
  // overruns main's box — that is far under the 1100px this panel supports (see
  // the `.live-main` note in server.ts) and is not a width the chip can be
  // rescued at without taking the title's place.
  const attachUrl = liveAttachUrl(attachBase, s.zmxSession);
  if (attachUrl) {
    // A GLYPH, NOT THE WORD (live-row v3, cheap win 3). This chip is a CONTROL,
    // not information — the only thing on the row that does something — and the
    // word cost ~60px of `.live-main` on every zmx session, in the cell every
    // other change in this PR is feeding. A terminal prompt says the same thing
    // in ~26px, and it is a shape a reader recognises without reading.
    //
    // NOTHING IS LOST TO THE CUT, which is the condition for making it: the
    // sentence the word used to imply is now the ACCESSIBLE NAME (`aria-label`,
    // which wins over the glyph's own text for a screen reader) and the tooltip
    // still names the zmx session. A glyph with no accessible name would be a
    // link announced as "❯_".
    const attach = el(
      "a",
      { class: "live-attach", href: attachUrl, target: "_blank", rel: "noopener noreferrer" },
      "❯_",
    );
    attach.dataset.attach = "";
    attach.title = `open this session's terminal (zmx ${s.zmxSession}) in a new tab`;
    // THE ACCESSIBLE NAME CARRIES THE SESSION NAME TOO, and it did not when the
    // glyph landed. A row of identical "attach to this session's terminal" links
    // is exactly the ambiguity the tooltip already avoids for a sighted reader —
    // a screen reader listing the page's links needs the same discriminator, and
    // "this session" resolves to nothing out of the row's context.
    attach.setAttribute("aria-label", `attach to this session's terminal (zmx ${s.zmxSession})`);
    main.append(attach);
  }
  // NO MODEL PILL WHILE THE TREE IS OPEN (live-row v3, cheap win 1). The `main
  // loop` row one line below prints the same model for the same actor, so the
  // pill is the row saying twice what one line of the block already says once —
  // and it is the largest fixed item in this cell after the title's floor
  // (124.6px at its 20ch ceiling, measured; see the stylesheet's `.live-model`).
  //
  // A COLLAPSED OR TREELESS ROW KEEPS IT, and that is the whole condition: there
  // is no second row to read the model off, so dropping it there would delete
  // the fact rather than de-duplicate it. `tree` is exactly "is a `main loop`
  // row drawn", which is the same test the tool tail already makes below.
  if (s.model && !tree) {
    // Its own column, and it may not wrap: `Opus 5 (1M context)` breaking over
    // two lines is what made the shipped row twice as tall as it needed to be.
    // Ellipsised past its ceiling rather than allowed to grow, with the full
    // label in the tooltip so nothing is lost by the cut.
    const model = el("span", { class: "pill live-model" }, s.model);
    model.title = s.model;
    main.append(model);
  }

  const age = el(
    "span",
    { class: `live-age ${s.state}` },
    liveStateLabel(s.state, Date.parse(s.stateSinceIso), s.lastActiveAtMs !== null, nowMs),
  );
  // HONESTY MARKERS (live-agents v2, PR 6). Three provenances now reach this
  // row and they are not equally trustworthy, so the panel says which one it is
  // rather than presenting all three as the same dot:
  //
  //   * TOLD — the CLI's hook events said so. The default, and unmarked: an
  //     unmarked row is the exact case, which is what the rewrite bought.
  //   * INFERRED — this row was told `working` and then every event that would
  //     have ended the turn was lost, so the dashboard decayed it to idle on a
  //     10-minute timer. Marked, because "we guessed" and "the CLI said" must
  //     not look identical.
  //   * UNARMED — no hook event has EVER reached this session, so it is running
  //     on the pre-v2 counter/transcript inference entirely. Marked per ROW and
  //     not per host, deliberately: the hooks arm a machine going forward, so a
  //     host can legitimately have both kinds of row at once, and a host-level
  //     label would be wrong about half of them.
  //
  // They live in `.live-marks` — the SECOND of the parent line's three cells,
  // between the age (the last thing in `.live-main`) and the rail — along with
  // the "probably finished" hint, the waiting session's message and the
  // `compacting` chip. Everything in it either qualifies the state to its left
  // or is the tool call the row is on; nothing in it is a number. Before the
  // rail these were loose children of one flex row and the markers rendered on
  // the WRONG SIDE of the age they qualify ("· inferred idle 4m").
  //
  // The cell CLIPS FROM THE RIGHT, so the append order below is a priority
  // order, most important first: the `compacting` chip (above), then these
  // markers, then the attention message or finished hint, then the tool tail.
  // The tail is the longest thing here and the one whose loss costs least — it
  // is 120 characters of someone else's command line, and its first word (the
  // tool's name) survives the clip.
  const marks = el("span", { class: "live-marks" });

  // THE COMPACTING CHIP, and it is FIRST in this cell rather than last.
  //
  // TOLD, not guessed: `PreCompact` fired and neither `PostCompact`, a
  // `SessionStart{source:compact}` nor the turn's `Stop` has closed it. It sits
  // in `.live-marks` and not in the rail because it is not a figure — it is the
  // one chip that explains a session about to spend a minute doing nothing the
  // user asked for, and the rail's column is reserved for the one number that
  // must line up down the panel.
  //
  // Its POSITION is the second half of the same argument. This cell clips from
  // the right (`overflow: hidden`), so the last child in it is the first thing
  // to disappear on a narrow window — and appended last, the chip was fully
  // invisible by ~460px of row width. The one element that explains why a row
  // has been sitting still cannot be the one the row drops first: it goes ahead
  // of the honesty markers and the tool tail, both of which qualify a state the
  // reader can already see.
  if (s.compactionPending) {
    marks.append(
      el(
        "span",
        {
          class: "pill warn-pill",
          title:
            "the CLI raised PreCompact for this session — it is compacting its " +
            "context now, and clears when the compaction finishes or the turn ends",
        },
        "compacting",
      ),
    );
  }
  if (s.inferred) {
    const mark = el("span", { class: "live-infer" }, "· inferred");
    mark.title =
      "no hook event ended this turn — the dashboard decayed it to idle after " +
      "10 minutes without corroboration, rather than the CLI telling it";
    marks.append(mark);
  } else if (s.hooksFirstSeenIso === null) {
    const mark = el("span", { class: "live-infer" }, "· no hooks");
    mark.title =
      "this session has never sent a hook event, so its state is inferred from " +
      "counter movement and transcript growth (the pre-v2 behaviour). Paste the " +
      "hooks block from deploy/install-capture-scripts.sh on this machine.";
    marks.append(mark);
  }
  if (s.lastActiveAtMs === null && s.state !== "needs-attention") {
    // Not "idle 3s": this server has never seen this session move, so it has no
    // idea how long it has been quiet — most often a tab left open for days
    // that only outlived the last restart. Excluded for a waiting session,
    // whose age is the prompt's, and is known exactly.
    age.title = "no activity observed since the dashboard started";
  }
  if (s.state === "needs-attention") {
    age.title =
      "this session is waiting for you — it clears when the session moves " +
      "again (or after 30 minutes)";
  }
  // AGE AND `ctx` ARE ONE GROUP, NOT TWO SIBLINGS (`.live-when`), and the phone
  // is the whole reason. On the desktop this wrapper is invisible: it is a flex
  // box with the same 8px gap `.live-main` uses, holding two nowrap children
  // that neither grow nor shrink, so the row measures and clips exactly as it
  // did when both were direct children — the floor arithmetic in server.ts is
  // unchanged.
  //
  // Down in the phone block `.live-main` WRAPS. Line 1 carries the twisty, the
  // dot, the project and this trailing pair, and a long project
  // (`meadow-contribution-beregning`, 190px) makes that line overflow 393px.
  // Flex breaks lines by item, so the two figures were split: the age stayed on
  // line 1 and `% ctx` wrapped alone onto a line of its own, between the project
  // and the title — an orphan figure with nothing beside it to say what it
  // qualifies, and a whole extra line per row on the panel with the least
  // vertical room there is. As one item the pair breaks together and stays
  // readable as "working 10m · 75% ctx".
  const when = el("span", { class: "live-when" });
  when.append(age);
  // `ctx` BESIDE THE AGE IT QUALIFIES (live-row v3, cheap win 4), out of the
  // money rail. It is the one rail figure that is not money: "how much room this
  // turn has left" is a fact about the session's STATE, which is exactly what
  // `working 10m` says one gap to its left, and in the rail it was being read
  // down a column against three costs it has nothing to do with.
  //
  // IT COSTS `.live-main` ~55px AND GIVES THE RAIL BACK 8ch + a gap, which is
  // close to a wash in pixels and a clear win in meaning — but it does RAISE
  // main's hard floor, so the stylesheet's arithmetic block counts it (see the
  // `.live-main` note in server.ts). It goes AFTER the age rather than before
  // it: main clips from the right, and between the two the age is the one a
  // reader scans down the panel.
  if (s.contextPct !== null) {
    const ctx = el("span", { class: "live-ctx" }, `${liveContextLeftPct(s.contextPct)}% ctx`);
    ctx.title = "context window remaining";
    when.append(ctx);
  }
  main.append(when);
  // THE COLLAPSED BLOCK'S CHIP, and its place in this cell is the same priority
  // argument as everything else here. It goes AFTER the honesty markers, which
  // are glued to the age they qualify one cell to the left, and BEFORE the
  // attention message and the tool tail — it is the only thing on a collapsed
  // line that says what the line is hiding, so it must outlive the prose beside
  // it when the cell clips from the right. It is short (`3 agents · 2 running`,
  // nowrap, ~90px) and it is drawn only while the block is collapsed, so the
  // expanded case pays nothing for it.
  if (nests && !tree) marks.append(liveAgentsSummary(agents));
  if (s.state === "needs-attention" && s.attentionMessage) {
    // The hook's own words. Appended as a TEXT node by `el`, never as HTML: it
    // is CLI-authored but quotes whatever the prompt asked to run.
    marks.append(el("span", { class: "live-attn-msg" }, s.attentionMessage));
  } else if (s.finishedHint) {
    marks.append(
      el(
        "span",
        {
          class: "live-finished",
          title:
            "was working for a while and then went quiet — a guess from the " +
            "shape of the activity, not something the transcript states",
        },
        "· probably finished",
      ),
    );
  }

  // THE TOOL TAIL (PR 8): what this row is actually doing. `working 4m` alone
  // could equally be a test run and a hung `curl`, and telling them apart meant
  // switching to the terminal — which is the thing this panel exists to save.
  //
  // It comes BACK here whenever there is no `main loop` row to hold it — a
  // session with no agents, a folded ghost, and (PR 4) a collapsed block. The
  // condition is "is a tree drawn", never "does this session have agents": the
  // one thing a collapsed line must not do is lose the sentence saying what the
  // session itself is doing.
  if (!tree && s.toolName) {
    marks.append(
      toolTail(
        s.toolName,
        s.toolSummary,
        s.state === "working"
          ? "the tool call this session is on, from its hook events"
          : "the last tool call of this session's turn",
        // THE ROW THE COUNT WAS BUILT FOR. This is the parent line — the one a
        // treeless session keeps, and the one the observed `Bash curl -s …` row
        // was. It is also the most width-starved cell on the panel (`.live-marks`
        // is capped at 30% of the row and shared with the compaction chip and
        // the attention message), so trading 120 characters of shell for eight
        // pays here before it pays anywhere else.
        s.toolsThisTurn,
      ),
    );
  }

  row.append(main, marks);

  // THE RAIL, and as of live-row v3 it is ONE COLUMN: the session's cost.
  //
  // Burn, % by reset and ctx were `.pill`s in a flex tail until live-nesting
  // PR 3, which made all four right-aligned cells of a fixed grid so each is
  // read as a column rather than as a chip whose x depends on what else the row
  // happened to carry. That argument still holds for the money; what changed is
  // the WIDTH the argument is spending. The rail measured 329px of a row that,
  // since the split landed (#111/#112), is 722px of content at a 1600px window
  // — 46% of the row, against 30% in the panel's original full-width life — and
  // it is what pushed `.live-main` to render the project name as `clau…`.
  // (722 = P − 46 at the 768px panel a 1600px window's default split gives; this
  // comment said "~754px" and "44%", which was half the window with neither the
  // page's padding nor the split handle taken off it.)
  //
  // WHAT LEFT, AND WHERE EACH WENT (nothing is deleted):
  //   * `ctx`  — beside the age, in `.live-main`, which is what it qualifies.
  //   * burn and `% by reset` — into this cell's TOOLTIP, and summed once in the
  //     panel head (`renderLivePanel`). "$52.88/h" on one row answers nothing a
  //     reader acts on: four sessions each show their own share of ONE shared
  //     5-hour bucket, so the four figures had to be added mentally before they
  //     meant anything — in the panel's widest track (13ch).
  //
  // STILL A GRID, with one track, and that is deliberate rather than left over.
  // A child row fills exactly the cost cell (#62's alignment invariant), which
  // is a statement about the FIRST cell of every rail on the panel; a flex child
  // here would size to its own row's content and the costs would stop sharing an
  // x, which is the one thing this structure exists to prevent.
  const pct = s.burnPerHour !== null ? projectedPct(s, lim) : null;
  const burn = s.burnPerHour !== null ? `${formatUsd(s.burnPerHour)}/h` : null;
  row.append(
    liveRail(
      railCell(
        // Muted at zero AND at null, on one argument: neither is a figure worth
        // shouting. Zero is the mockup's rule (a session that has cost nothing
        // yet should not be the loudest number in its own column); null is the
        // em-dash placeholder below, which must not be drawn at 13px/650 in --fg
        // as if it were money.
        s.sessionCostUSD === 0 || s.sessionCostUSD === null ? "live-cost zero" : "live-cost",
        s.sessionCostUSD !== null ? formatUsd(s.sessionCostUSD) : null,
        // The two figures that left the rail, on the cell they were beside.
        // Composed from clauses rather than a template with holes in it: a row
        // with no burn yet (the first minute of a session, and every remote row
        // between syncs) must say what it knows, not "— /h · — by reset".
        //
        // THE FIRST CLAUSE IS CONDITIONAL TOO. An event-only row has no cost at
        // all, and "session cost (subagents included)" over an em dash would be
        // labelling a figure that is not there instead of saying why.
        [
          s.sessionCostUSD !== null
            ? "session cost (subagents included)"
            : "no cost yet — this session has never rendered a status line",
          burn ? `${burn} measured over the last 15 minutes of this session` : null,
          // The percentage is formatted ONCE, here, and the " by reset" suffix
          // belongs to the head's chip rather than to this sentence. This used
          // to build the chip's string and then `replace(" by reset", "")` its
          // own suffix back off.
          pct !== null ? `${livePctText(pct)}% of the 5-hour limit by the reset` : null,
        ]
          .filter((p) => p !== null)
          .join(" · "),
      ),
    ),
  );
  block.append(row);

  if (!tree) return block;

  const kids = el("div", { class: "live-kids" });
  kids.append(liveMainRow(s, agents, nowMs));
  // Sticky expansion was already dropped up by the tree decision, where it runs
  // for a collapsed block too (`pruneLiveExpansion` only covers sessions that
  // left the payload entirely; that one is the same session, merely smaller).
  const expanded = liveAgentsExpanded.has(s.sessionId);
  // The expanded path is CAPPED too. The server sends every agent in the window
  // and the map is bounded at 32 per session there — but "the server currently
  // bounds it" is not a bound this panel has, and one runaway session must not
  // be able to render an unbounded column of rows over the rest of the page.
  const shown = expanded
    ? agents.slice(0, LIVE_AGENT_EXPANDED_MAX)
    : agents.slice(0, LIVE_AGENT_ROW_MAX);
  for (const a of shown) kids.append(liveAgentRow(a, nowMs));
  if (agents.length > LIVE_AGENT_ROW_MAX) {
    const kid = el("div", { class: "live-kid" });
    // When even the expanded list is capped the row says so rather than
    // implying "show fewer" is the whole story — a silent truncation would be
    // this panel claiming a fan-out is smaller than it is.
    const hidden = agents.length - shown.length;
    const label = expanded
      ? hidden > 0
        ? `show fewer · ${hidden} not shown`
        : "show fewer"
      : `+${agents.length - LIVE_AGENT_ROW_MAX} more`;
    const more = el(
      "div",
      {
        class: "live-krow live-kmore",
        title: expanded
          ? hidden > 0
            ? `collapse back to the first ${LIVE_AGENT_ROW_MAX} subagents — this session has ` +
              `${agents.length}, more than the ${LIVE_AGENT_EXPANDED_MAX} rows this panel will draw`
            : `collapse back to the first ${LIVE_AGENT_ROW_MAX} subagents`
          : "show every subagent this session has running",
      },
      label,
    );
    more.dataset.more = "";
    kid.append(more);
    kids.append(kid);
  }
  block.append(kids);
  return block;
}

/**
 * The LIVE panel: one block per beating session, grouped by host, hidden when
 * nothing is beating.
 *
 * The idle fold is the load-bearing bit. In the real corpus most beating
 * sessions are ghosts — terminal tabs left open for days, whose status line
 * still renders every 10s forever. Listing them flat buries the two sessions
 * that are actually doing something, so anything idle longer than 30 minutes
 * collapses into one expandable line per host.
 */
export function renderLivePanel(l: Live | null, lim: Limits | null): HTMLElement | null {
  // Pruning happens HERE, above the guard, and against the whole payload: the
  // guard below is the normal overnight outcome, so anything pruned inside the
  // per-host loop is pruned only on the nights it doesn't matter.
  if (l) pruneLiveExpansion(l);
  // Still gated on a session existing SOMEWHERE, even though a reaper-only host
  // now renders as an empty group below. A house with nothing running is the
  // common overnight state, and turning the panel into a permanent "no live
  // sessions · reaper 30s ago" fixture would cost the one thing its absence
  // says clearly. The empty group earns its place beside a host that IS busy —
  // which is when "that machine went quiet" is a claim worth doubting.
  if (!l || !l.hosts.length || !l.hosts.some((h) => h.sessions.length)) return null;
  // One reference instant for the render, taken from the SERVER's clock: every
  // age in this panel is server-relative, and the browser's clock may not agree.
  const nowMs = Date.parse(l.generatedAt) || Date.now();

  const panel = el("div", { class: "panel live-panel" });
  const head = el("div", { class: "panel-head" });
  // ONE PASS over the payload for everything in the head. It was five reduces
  // (working, total, waiting, the burn sum and the projected sum), each walking
  // every session of every host, on a panel that repaints every 10 seconds — and
  // the projection was recomputed per row inside its own.
  //
  // THE COUNTS SPAN EVERY ROW, THE MONEY SPANS THE VISIBLE ONES, and that split
  // is the point rather than an accident of where the code sits. "5 open" is a
  // census: a ghost idle for six hours is still an open session and still shows
  // in the fold's own summary line. The two figures beside it are not a census —
  // they are what the reader can see burning right now, and a folded ghost's
  // burn added into a total whose rows are behind a closed `<details>` is a
  // number with no visible source. Near the 30-minute boundary that difference
  // is live: a row folds itself out of the list on one repaint and its burn
  // would have kept counting in the sum on the next.
  //
  // The fold test is the SAME call the per-host loop below makes (`liveFolds`
  // over the same `nowMs`), not a second rule that happens to agree today.
  let working = 0;
  let total = 0;
  let waiting = 0;
  // NULL IS "NOT MEASURED", NOT ZERO — the distinction the comment below has
  // always claimed and `> 0` did not keep. A house whose sessions have all
  // genuinely measured $0.00/h is not the same as a house nothing has a burn
  // for yet, and the second is the normal state for the first minute after a
  // restart. Only a real figure moves these off null.
  let burnSum: number | null = null;
  let pctSum: number | null = null;
  for (const h of l.hosts) {
    for (const s of h.sessions) {
      total++;
      if (s.state === "working") working++;
      else if (s.state === "needs-attention") waiting++;
      if (liveFolds(s.state, quietMs(s, nowMs), s.sessionDurationMs)) continue;
      if (s.burnPerHour !== null) burnSum = (burnSum ?? 0) + s.burnPerHour;
      const p = projectedPct(s, lim);
      if (p !== null) pctSum = (pctSum ?? 0) + p;
    }
  }
  const counts = el(
    "span",
    {
      class: "muted",
      style: "font-size:12px",
      // Says what the dot means NOW that hooks are the signal: the CLI's own
      // events, with the counter/transcript inference behind them only for
      // rows the hooks have never reached (marked "no hooks") and for turns
      // whose end events were lost (marked "inferred").
      title:
        "working / idle is what the CLI's hook events said — working from " +
        "the prompt or an outstanding tool call, idle from the turn's Stop; " +
        "waiting = the CLI asked for a human and nothing has moved since. " +
        'Rows marked "no hooks" or "inferred" fall back to counter and ' +
        "transcript movement instead.",
    },
    // The waiting count leads when there is one: it is the only number here
    // that is a request rather than a report.
    `${waiting ? `${waiting} waiting · ` : ""}${working} working · ${total} open`,
  );
  // THE TWO FIGURES THAT LEFT THE RAIL, SUMMED ONCE WHERE THE SUM MEANS
  // SOMETHING (live-row v3).
  //
  // `$52.88/h` on one row answers nothing a reader acts on. What matters is the
  // house's burn against ONE shared 5-hour limit — the bucket is account-wide
  // (see docs/rate-limits.md: there is no per-model bucket), so a session's
  // share of it is only readable added to every other session's. Four rows each
  // shouting their own share, in the panel's widest track, was four numbers that
  // had to be added mentally before they meant anything.
  //
  // ADDED ACROSS HOSTS ON PURPOSE, for the same reason: both machines spend the
  // same account's limit. `null` is "not measured yet" and contributes nothing —
  // it is not zero, and the row-level tooltips still say which rows had a figure
  // at all. When NO row has a figure the chip is not drawn at all, which is a
  // different statement from "$0.00/h" and the one that is true.
  //
  // ADDED OVER THE ROWS THE PANEL DRAWS UNFOLDED, though — see the pass above.
  // The counts beside it are a census and the money is not.
  //
  // The per-row values are NOT deleted: each one is in its own cost cell's
  // tooltip (`liveRow`). One number stops being shouted four times; no number
  // stops being available.
  //
  // INSIDE the counts span, not beside it: `.panel-head` is
  // `justify-content: space-between`, which with two children pins the title
  // left and the summary right and with four would spread all four evenly
  // across the head. Each figure keeps its OWN `title` — a nested span's
  // tooltip wins over its parent's inside its own box, which is the same trick
  // the subagent row's launch label already uses.
  if (burnSum !== null) {
    counts.append(" · ");
    counts.append(
      el(
        "span",
        {
          class: "live-head-burn",
          title:
            "every unfolded session's measured burn, added — the 5-hour limit " +
            "is account-wide, so one session's share only reads against the rest",
        },
        `${formatUsd(burnSum)}/h`,
      ),
    );
  }
  if (pctSum !== null) {
    counts.append(" · ");
    counts.append(
      el(
        "span",
        {
          class: "live-head-reset",
          title:
            "share of the 5-hour limit these sessions eat by the reset, at their " +
            "measured burn — the projection is uncapped, so it can exceed 100%",
        },
        `${livePctText(pctSum)}% by reset`,
      ),
    );
  }
  head.append(el("h2", {}, "Live sessions"), counts);
  panel.append(head);

  // A COPY, because `l` is the payload `webclient.ts` retains between polls and
  // hands back to every repaint: `Array.prototype.sort` mutates in place, so
  // rendering was reordering the caller's own state as a side effect. Harmless
  // while the only consumer sorts it the same way every time, and precisely the
  // kind of harmless that stops being true when a second reader appears.
  for (const h of [...l.hosts].sort((a, b) => a.host.localeCompare(b.host))) {
    // A host with no sessions used to be skipped outright. It can't be: the
    // server seeds an EMPTY GROUP for every host that has a reaper report
    // precisely so a machine whose rows were all wiped still says something,
    // and skipping it collapsed "reaper ran away with this host" back into
    // "this host is quiet" — the ambiguity the report exists to remove.
    const note = reaperNote(
      h,
      nowMs,
      h.sessions.some((s) => s.hooksFirstSeenIso !== null),
      l.toldIdleAfterSeconds,
    );
    if (!h.sessions.length && !note) continue;
    const hostHead = el("div", { class: "live-host" });
    hostHead.append(el("span", { class: "pill" }, h.host));
    if (h.synced) {
      // Same note pattern as the retrospective panels' freshness caveats: this
      // machine pushes its transcripts, so anything DB-derived for it (the $/h
      // chip, and the transcript signal behind the dot) lags by about this much.
      // Gated on `synced`, not on a non-zero lag — the local host has one too
      // (its own ingest runs once a minute), and calling this machine a "synced
      // host" was exactly the mislabel a missing lag map used to produce.
      hostHead.append(
        el(
          "span",
          { class: "muted", style: "font-size:11px" },
          `synced host — costs up to ~${Math.round(h.signalLagSeconds / 60)} min behind`,
        ),
      );
    }
    if (note) {
      hostHead.append(
        el(
          "span",
          {
            class: `live-reaper${note.warn ? " alarm" : ""}`,
            title: note.title,
          },
          note.text,
        ),
      );
    }
    panel.append(hostHead);

    if (!h.sessions.length) {
      // The empty group's body, and it names WHY the group is here. A group with
      // no rows exists for exactly one reason — a sweep reported under this
      // name — and `POST /api/reaper` resolves that name through alias-or-raw
      // without feeding the `unaliasedHosts` diagnostic (deliberately: that set
      // is bounded, and an unauthenticated ingress must not be able to crowd out
      // a real config gap with invented names). So a typo'd or unmapped sender
      // can put a host on this panel that nothing else explains — unless the
      // group explains itself, which is what this line is for.
      panel.append(
        el(
          "div",
          {
            class: "muted",
            style: "font-size:12px; padding: 2px 6px 4px",
            title:
              "This host group has no live sessions at all — it is here because " +
              "a reaper sweep reported under this name. Either the machine is " +
              "genuinely empty, or its rows were wiped; if the name itself is " +
              "unfamiliar, some sender is posting reports under it.",
          },
          "no live sessions — group shown because its reaper reported",
        ),
      );
      continue;
    }

    const live: LiveSession[] = [];
    const folded: LiveSession[] = [];
    for (const s of h.sessions) {
      (liveFolds(s.state, quietMs(s, nowMs), s.sessionDurationMs) ? folded : live).push(s);
    }
    // Waiting-for-a-human first, then working, then the freshly-idle, newest
    // activity first within each — and `sessionId` last, always. Every key
    // above it changes on its own schedule while the whole panel is swapped
    // every 10s, so without a total order two rows can trade places between
    // renders; a click that straddles the swap then lands on a DIFFERENT
    // session's drill-down. (A rank function, not the two-way ternary this
    // used to be: with three states that comparator ordered `idle` ahead of
    // `working` whenever it met a red row.)
    live.sort(
      (a, b) =>
        liveStateRank(a.state) - liveStateRank(b.state) ||
        Date.parse(b.stateSinceIso) - Date.parse(a.stateSinceIso) ||
        a.sessionId.localeCompare(b.sessionId),
    );
    const attachBase = h.attachBase ?? null;
    // THE PROJECT-ONCE RULE'S SCOPE, and it is spelled here rather than inside
    // the row because only this loop knows what "the row above" is. It resets at
    // the top of every host group — a group is a heading, so its first row is
    // never a repeat of the row above the heading — the folded list below starts
    // its own run (the ghosts are behind a `<details>` that is closed by
    // default, so the row above the first ghost is often not on screen at all),
    // and it resets again after any row that drew an open tree (see below: a
    // tree puts child lines between the two labels).
    let prevProject: string | null = null;
    for (const s of live) {
      const block = liveRow(s, nowMs, lim, false, attachBase, prevProject);
      panel.append(block);
      // AN OPEN TREE BREAKS THE RUN, and this is the difference between
      // "consecutive sessions" (which is what this loop iterates) and
      // "consecutive LINES" (which is what a reader sees). A session whose tree
      // is open draws a `main loop` row and one row per subagent underneath
      // itself, so the next session's suppressed name refers to a label four or
      // more lines up, with a column of indented rows in between. The rule the
      // suppression is sold on is that the name is still on screen DIRECTLY
      // ABOVE; past a tree it stops being true, so the run restarts.
      //
      // Read off the rendered block rather than recomputed from `s`: what
      // matters is whether child rows were actually drawn, which is exactly what
      // `.live-kids` being present means. A second copy of `liveRow`'s tree
      // decision here could drift from the one that did the drawing.
      prevProject = block.querySelector(".live-kids")
        ? null
        : s.project
          ? projectLabel(s.project)
          : "—";
    }

    if (folded.length) {
      const fold = el("details", { class: "live-fold" });
      if (liveFoldOpen.has(h.host)) fold.open = true;
      fold.addEventListener("toggle", () => {
        if (fold.open) liveFoldOpen.add(h.host);
        else liveFoldOpen.delete(h.host);
      });
      // The header counts from the SAME clock as the rows it hides, so the two
      // can't disagree. A session nothing has ever seen move has no age at all,
      // so the summary drops to a floor ("30m+") rather than inventing one.
      const ages = folded.map((s) => quietMs(s, nowMs));
      const known = ages.filter((v): v is number => v !== null);
      const oldest =
        known.length === ages.length
          ? `quiet up to ${liveDuration(Math.max(...known))}`
          : `quiet ${liveDuration(LIVE_IDLE_FOLD_MS)}+`;
      fold.append(
        el(
          "summary",
          {},
          `${folded.length} idle session${folded.length > 1 ? "s" : ""} · ${oldest}`,
        ),
      );
      // Freshest first; never-observed (null) sorts last, then session id to
      // keep the order total.
      folded.sort((a, b) => {
        const qa = quietMs(a, nowMs);
        const qb = quietMs(b, nowMs);
        if (qa === null || qb === null) {
          if (qa !== qb) return qa === null ? 1 : -1;
        } else if (qa !== qb) return qa - qb;
        return a.sessionId.localeCompare(b.sessionId);
      });
      let prevFoldedProject: string | null = null;
      for (const s of folded) {
        fold.append(liveRow(s, nowMs, lim, true, attachBase, prevFoldedProject));
        prevFoldedProject = s.project ? projectLabel(s.project) : "—";
      }
      panel.append(fold);
    }
  }

  if (l.unaliasedHosts.length) {
    panel.append(
      el(
        "div",
        { class: "muted", style: "font-size:11px;margin-top:8px" },
        `unmapped sender${l.unaliasedHosts.length > 1 ? "s" : ""}: ${l.unaliasedHosts.join(", ")} — add config.hostAliases`,
      ),
    );
  }
  return panel;
}

/**
 * Put a freshly rendered live panel on screen, KEEPING the element identity of
 * every block whose session is still there.
 *
 * The whole panel is re-rendered every 10s, and a plain `replaceWith` destroys
 * every node in it. A pointer press that straddles that swap then releases over
 * a brand-new element: the click either resolves to whatever row now occupies
 * that spot — a different session's drill-down — or is dropped on the common
 * ancestor. Transplanting the original block nodes into the new tree and
 * refreshing their contents in place means the element under the pointer is the
 * same object before and after, and its handler is a closure over its OWN
 * session id, so the worst case is a dropped click rather than a wrong one.
 *
 * Only `.live-row[data-session]` — the BLOCKS — take part. Nothing inside a
 * block may carry `data-session`: a second match per session would collide in
 * the keep map here, and the loser would be dropped from the document.
 *
 * AMBIGUOUS IDS LOSE IDENTITY, NEVER A ROW. The rule above is a rule about this
 * module's own markup, and it holds — but the id itself comes from a payload
 * this dashboard does not author. A corrupt disk mirror can restore the same
 * session under two host groups (`heartbeat.ts` restores without deduping), and
 * a last-wins map plus `replaceWith` — which MOVES a node rather than copying
 * it — would then transplant the one kept block into the first slot, leave the
 * second slot's fresh node replaced by a node that has since moved away, and
 * delete a row from the page. So a duplicated id is dropped from the keep map
 * entirely: both rows render fresh, both are clickable, and the only thing lost
 * is the element identity of a session the payload is already lying about.
 */
export function swapLivePanel(oldPanel: HTMLElement, next: HTMLElement): void {
  const keep = new Map<string, HTMLElement>();
  const seen = new Set<string>();
  for (const r of oldPanel.querySelectorAll<HTMLElement>(".live-row[data-session]")) {
    const id = r.dataset.session;
    if (!id) continue;
    if (seen.has(id)) {
      keep.delete(id); // ambiguous: keep neither, so neither can be moved
      continue;
    }
    seen.add(id);
    keep.set(id, r);
  }
  // `delete` after the first use, for the same reason from the other side: two
  // FRESH nodes sharing an id must not both claim the one kept block.
  for (const fresh of [...next.querySelectorAll<HTMLElement>(".live-row[data-session]")]) {
    const id = fresh.dataset.session;
    if (!id) continue;
    const existing = keep.get(id);
    if (!existing) continue;
    keep.delete(id);
    existing.replaceChildren(...fresh.childNodes);
    existing.className = fresh.className;
    fresh.replaceWith(existing);
  }
  oldPanel.replaceWith(next);
}
