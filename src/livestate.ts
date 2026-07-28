// LIVE layer (live-agents PR 2): the working/idle state machine.
//
// A heartbeat says a session EXISTS — the status line renders every ~10s for
// every open session forever, working or not, visible or not (PR 0 measured a
// 23-day-old session still beating). So "is a heartbeat arriving" answers
// nothing about activity; what answers it is which of the blob's numbers MOVED
// between two beats, plus a couple of signals the heartbeat itself cannot carry.
//
// This module is PURE, like `pace.ts`, and for the same reason: the decision is
// timing-sensitive and easy to get subtly wrong, so it must be testable at fixed
// instants without a server, a DB or a clock. Everything the decision needs
// arrives as an argument — including `nowMs`, which callers must take from the
// SERVER's clock (the heartbeat's own `capturedAt` is a different machine's
// clock and is never a time source here; see heartbeat.ts).
//
// WHERE THE FOLD HAPPENS is as load-bearing as what it decides. The counter
// signal folds on the INGEST path, once per accepted beat (~10s), because it
// needs nothing but the beat itself; the DB/agent signals fold at POLL time,
// because that is the only place they exist. Doing all of it at poll time (the
// first cut) meant a session's clock only advanced while a browser tab was
// looking at it — so the first poll after a gap would date a long-dead session
// `working` from NOW, and with the poller's own `document.hidden` guard that
// made every tab refocus fabricate a fresh "working 0s" on dead sessions.
//
// The three signals, and why each is shaped the way it is:
//
//   1. COUNTER ADVANCE (`sessionCostUSD`, `contextTokens`). The primary signal.
//      PR 0 measured these advancing every ~7-10s during streaming work, p95
//      62s between moves — hence a 90s working window, comfortably above p95
//      without turning a finished turn into minutes of phantom "working".
//      Deliberately NOT `total_duration_ms`, which advances on every render and
//      is therefore a liveness signal for the STATUS LINE, not for the session.
//   2. TRANSCRIPT GROWTH, from the DB (`transcriptMaxTsMs`) — the MAIN LOOP's
//      rows only. This covers TURN BOUNDARIES and sessions whose heartbeats
//      went missing — NOT, despite an earlier claim here, a single long tool
//      call. A 30-minute Bash writes one `tool_use` row when it starts and one
//      `tool_result` row when it ends and NOTHING in between, so the transcript
//      is exactly as frozen as the counters for the whole call. Long-tool
//      false-idle remains a known, accepted gap for a tool the MAIN loop runs;
//      signal 3 covers the delegated case.
//   3. RUNNING AGENTS (`runningAgentCount`, PR 3). A session whose work is
//      entirely delegated moves no counters and grows no MAIN transcript while
//      its subagent runs. The subagent's OWN transcript is growing the whole
//      time, and that is what this counts (see `agentLiveState`) — same
//      lag-compensated window, same extend-only rule.
//
// Why signal 2 is scoped to the main loop: a subagent's rows carry its PARENT's
// `session_id`, so an unscoped `MAX(timestamp)` fires signal 2 on exactly the
// rows that make signal 3 fire, at the same lag. Measured on the real corpus,
// the two were the same signal (all-rows max 18:37:13 vs main-only 18:32:58 for
// a delegating session), which made this a THREE-signal machine with two of them
// welded together — and made the delegation case read `working` for a reason the
// code did not claim. Scoped, each says what its name says, and a session doing
// all its work in subagents reaches `working` through signal 3 alone.
//
// A FOURTH input (live-agents PR 4) is not a signal at all but an EVENT: the
// CLI's `Notification` hook fires when it needs the human — a permission
// prompt left unanswered a few seconds, or a turn left idle-waiting past the
// CLI's (configurable, 60s by default) timeout — and `POST /api/attention`
// delivers that as a stamp. It outranks both verdicts above while it stands,
// because a session blocked on a person is neither working nor merely idle,
// and it is the one row on the panel that is a request rather than a report.
// (Only the REQUEST-shaped notification types are subscribed to; `Notification`
// also carries informational ones like `agent_completed`, and a stamp for one
// of those would paint a working session red. The hook matcher and the capture
// script each filter them out — see scripts/capture-needs-attention.sh.)
// Nothing fires
// when the prompt is ANSWERED, so it is cleared by evidence the session moved
// again and, failing that, by a 30-minute bound; see the needs-attention block
// in `liveState` for why each clear is shaped the way it is.
//
// Signals 2 and 3 may only ever EXTEND `working`. That is not a stylistic
// choice: DB-derived signals are late by construction (a mac pro's rows reach
// this DB after an rsync push plus an ingest pass), so their SILENCE means
// nothing at all. `signalLagMs` is the per-host allowance for that lateness —
// ~75s for the dashboard's own machine (its own ingest loop runs once a minute,
// so even LOCAL rows are up to a minute stale), ~2.5 min for a pushed remote —
// and it widens the window for those signals only. A remote session that is
// hammering away shows a transcript max-timestamp minutes old at all times;
// without the allowance it would never once satisfy a 90s recency test, and the
// panel would call the busiest machine in the house idle.

import type { Heartbeat } from "./heartbeat";
import type { RootConfig } from "./scan";

/**
 * How long after the last observed advance a session still reads `working`.
 *
 * PR 0: counters move every ~7-10s during streaming work, p95 gap ~62s. 90s
 * clears p95 with margin while keeping the "went quiet" verdict inside the
 * acceptance target (working -> idle within 90s).
 */
export const WORKING_WINDOW_MS = 90_000;

/**
 * Default per-host allowance for DB-derived signals from a PUSHED remote:
 * rsync push (60s) + ingest (60s) + margin. Only ever ADDED to the working
 * window, and only for signals that come from the DB (see the file header).
 */
export const REMOTE_SIGNAL_LAG_MS = 150_000;

/**
 * Per-host allowance for the LOCAL machine's own DB-derived signals.
 *
 * Not 0, which is what this was and what it looks like it should be: the
 * dashboard's ingest loop runs on `serve --interval 1`, so a row written to a
 * local transcript file lands in the DB anywhere from a second to a full minute
 * later. 75s is that minute plus margin. The cost of getting it wrong in this
 * direction is one late idle; the cost of 0 was a local session whose
 * transcript signal could only fire in the ~30s of each ingest cycle when the
 * data happened to be fresh.
 */
export const LOCAL_SIGNAL_LAG_MS = 75_000;

/**
 * How far into the future a DB timestamp may sit before it is read as clock
 * skew rather than evidence.
 *
 * Rows carry the WRITING machine's clock, so a remote whose clock runs a few
 * seconds ahead legitimately produces small negative ages. A host running S
 * seconds ahead, though, makes `now - transcriptMaxTs` negative for every one
 * of its sessions — which sails through an upper-bound-only recency test and
 * pins the whole machine `working`, ghosts included, escaping the idle fold.
 * So ages below `-MAX_SIGNAL_SKEW_MS` are no evidence at all.
 */
export const MAX_SIGNAL_SKEW_MS = 30_000;

/**
 * How long a RETURNED subagent stays on its session's row as "just finished"
 * before it drops out of the payload.
 *
 * Long enough to answer "what did that session just do" after looking away for
 * a moment, short enough that a row's chips describe the present. It is also an
 * upper bound on how far back the agent query has to look, which is what keeps
 * that query off a session's full history.
 */
export const AGENT_LINGER_MS = 3 * 60_000;

/**
 * Slack allowed when comparing an agent's last ROW against its recorded FINISH.
 *
 * The two instants come from different FILES written by different processes —
 * the agent's own transcript and its parent's — so the ordering between them is
 * only approximate. Without any tolerance a 1 ms inversion (a last row stamped
 * a millisecond after the notification the parent had already written) reads as
 * "resumed", and the finished agent goes back to `running` for a full window:
 * a pulsing chip and a session held `working` for ~4 minutes after it stopped.
 *
 * 1.5 s is wide enough for that cross-file write ordering and far too narrow to
 * mask a real resume, which is measured in tens of seconds at minimum (the
 * smallest genuine resume gap in the corpus is over a minute).
 */
export const AGENT_FINISH_TOLERANCE_MS = 1_500;

/**
 * How one recently-active subagent reads right now, or null when it should not
 * be shown at all.
 *
 * Same shape of rule as the DB-derived session signals above, and for the same
 * reason: an agent's rows reach this DB late (local ingest ~1 min, a pushed
 * remote minutes), so recency is measured with the host's `signalLagMs`
 * allowance and future-dated rows past the skew bound are no evidence at all.
 *
 * - `running` — still writing rows inside the (lag-compensated) working window,
 *   with no recorded finish AFTER its last row. This is what feeds
 *   `runningAgentCount`.
 * - `just-finished` — its parent recorded it returning; kept briefly, then gone.
 * - `null` — dropped: too old to be either. That includes an agent that stopped
 *   writing without ever returning (a crashed or cancelled one), and every
 *   agent of a long-idle session. The bound is deliberate — a stale agent must
 *   never vouch for a session, or a ghost row would unfold itself.
 *
 * `finishedAtMs` is compared against the agent's last row rather than simply
 * believed: a notified agent can be RESUMED (the CLI says so in the
 * notification itself), and rows written WELL after the recorded finish are the
 * agent plainly still working. Trusting the flag outright would render a
 * resumed agent as finished until it dropped off the row entirely; trusting the
 * comparison to the millisecond would do the opposite, since the two instants
 * are written by different processes into different files — hence
 * `AGENT_FINISH_TOLERANCE_MS`.
 */
export function agentLiveState(
  lastActivityMs: number,
  finishedAtMs: number | null,
  signalLagMs: number,
  nowMs: number,
): "running" | "just-finished" | null {
  if (!Number.isFinite(lastActivityMs)) return null;
  const lag = Math.max(0, signalLagMs);
  const age = nowMs - lastActivityMs;
  if (age < -MAX_SIGNAL_SKEW_MS) return null;
  const stopped =
    finishedAtMs !== null &&
    Number.isFinite(finishedAtMs) &&
    lastActivityMs <= finishedAtMs + AGENT_FINISH_TOLERANCE_MS;
  if (!stopped) return age <= WORKING_WINDOW_MS + lag ? "running" : null;
  return age <= AGENT_LINGER_MS + lag ? "just-finished" : null;
}

/**
 * How far back the live-agent query has to look for ONE host, given its signal
 * lag: the widest window either verdict above can still fire in. Anything older
 * can only ever be dropped, so it never has to leave the DB.
 *
 * The `Math.max` is redundant at today's constants (`AGENT_LINGER_MS` is 3 min,
 * `WORKING_WINDOW_MS` 90 s) and is kept deliberately: it states that the bound
 * is "whichever verdict reaches furthest back", so tuning either constant
 * independently cannot silently truncate the query behind the other one.
 */
export function agentWindowMs(signalLagMs: number): number {
  return Math.max(WORKING_WINDOW_MS, AGENT_LINGER_MS) + Math.max(0, signalLagMs);
}

/**
 * Idle age past which a session is a GHOST — a terminal tab left open for days,
 * whose status line still renders every 10s (PR 0: 4 of 6 beating sessions).
 * The panel folds these away, and the server skips their burn query.
 */
export const IDLE_FOLD_MS = 30 * 60_000;

/**
 * How long an unanswered needs-attention stamp keeps a session RED.
 *
 * The CLI's `Notification` hook fires once, at prompt time, and NOTHING fires
 * when the prompt is answered — so the only positive clears are evidence the
 * session moved again (a counter advance, or main-transcript growth after the
 * stamp; see `liveState`). Without an upper bound, a prompt answered on a
 * machine whose heartbeats then stopped — the terminal closed, the laptop shut
 * — would leave a permanent red row at the top of the panel, and because a
 * red row never folds it would outrank every real session forever.
 *
 * 30 minutes is deliberately the SAME bound as `IDLE_FOLD_MS`: a stamp that
 * old decays straight to `idle` with an activity clock that is already past the
 * fold, so a forgotten prompt lands in the collapsed ghost line in one step
 * rather than sitting amber for another half hour first.
 */
export const ATTENTION_STALE_MS = 30 * 60_000;

/**
 * Grace after a stamp before a latched COUNTER advance is allowed to clear it.
 *
 * A permission prompt is raised by a tool call the assistant just emitted, and
 * emitting it cost tokens — so the first heartbeat after the stamp routinely
 * carries the advance from the work that LED to the prompt, not from work done
 * after answering it. Clearing on that beat made the red dot live for less than
 * one heartbeat period, which is indistinguishable from not implementing it.
 * 15s covers one full beat interval (~10s, self-throttled to >=8s) plus jitter,
 * so the row is always visible for at least one beat.
 *
 * It is a DELAY on acting, not a filter on the evidence: an advance that lands
 * inside the grace is remembered (`lastAdvancedAtMs`) and clears the row at the
 * first fold past the grace. Treating it as a filter instead is what left a
 * fast-approved session red for half an hour — see `liveState`.
 */
export const ATTENTION_CLEAR_GRACE_MS = 15_000;

/**
 * How long a session must have been `working` before going quiet earns a
 * "probably finished" hint.
 *
 * Below this it is a turn boundary, not a finish: a session flips working/idle
 * several times a minute during an ordinary conversation, and hinting on each
 * would make the marker meaningless (and, with `notifyCommand` set, a
 * notification stream nobody could read).
 *
 * What is measured is the STATE's duration (`idle.sinceMs - working.sinceMs`),
 * and an idle flip is backdated to when the working window EXPIRED — which is
 * `WORKING_WINDOW_MS` after the last evidence. So the spell always carries 90 s
 * of window on top of the real work, and the effective floor on real work is
 * ~3.5 min rather than 5. That is deliberate and is why the constant is not
 * corrected for it: the floor's job is to separate a turn boundary (seconds of
 * work) from a long run, and both readings sit far from either.
 */
export const FINISHED_HINT_MIN_WORK_MS = 5 * 60_000;

/**
 * How long the "probably finished" hint stays on a row once the idle spell
 * begins.
 *
 * Counted from the idle state's own (BACKDATED) `sinceMs` — the instant the
 * working window expired, i.e. `WORKING_WINDOW_MS` after the last evidence —
 * not from when anything noticed. So the hint is visible from roughly 90 s
 * after the session actually went quiet until ~6.5 min after, and a session
 * that finished twenty minutes ago while no browser was open never announces
 * itself as freshly finished at the next poll.
 */
export const FINISHED_HINT_WINDOW_MS = 5 * 60_000;

/**
 * Derived activity state for one (host, sessionId), carried across heartbeats
 * and across server restarts (the heartbeat store mirrors it to disk).
 *
 * `sinceMs` is when the CURRENT state began — it is what "working 4m" counts
 * from — so it survives every heartbeat that doesn't flip the state, including
 * the flat ones. When a state flips to `idle` because the window EXPIRED it is
 * BACKDATED to the expiry instant, never set to now: a session that went quiet
 * five minutes ago must not read "idle 0s" the first time anything looks at it.
 */
export interface LiveSessionState {
  state: "needs-attention" | "working" | "idle";
  /** Server-clock ms at which `state` last CHANGED (backdated on expiry). */
  sinceMs: number;
  /** The counter values the last decision was made against. */
  lastCounters: Record<string, number>;
  /** Server-clock ms when a counter last moved; null if never observed. */
  lastAdvancedAtMs: number | null;
  /**
   * Server-clock ms when a DB/agent signal last vouched for `working`; null if
   * never. Held separately from `lastAdvancedAtMs` because the two fold on
   * different paths (ingest vs poll) — merging them would make an ingest-only
   * fold between two polls forget the transcript evidence the last poll saw.
   */
  lastSignalAtMs: number | null;
  /**
   * Server-clock ms of the OUTSTANDING needs-attention stamp, or null when
   * there isn't one. Set by the `Notification` hook's POST, cleared by evidence
   * the session moved again (or by `ATTENTION_STALE_MS`); see `liveState`.
   */
  needsAttentionAtMs: number | null;
  /** Sanitized one-line excerpt of the hook's message, for the row's label. */
  attentionMessage: string | null;
  /**
   * Server-clock ms until which this session shows "probably finished", or null
   * when it doesn't. Set on a working -> idle flip that ended a long enough
   * working spell, and never refreshed within one idle spell.
   */
  finishedHintUntilMs: number | null;
}

/** One needs-attention stamp, as delivered by `POST /api/attention`. */
export interface AttentionStamp {
  /** SERVER receive time, like every other clock in this module. */
  atMs: number;
  /** Sanitized excerpt of the hook's `message`, or null when it carried none. */
  message: string | null;
}

/**
 * Whether a session's "probably finished" hint is still showing.
 *
 * A function rather than a stored boolean because the hint expires on the
 * CLOCK, not on an event: nothing fires when it runs out, and a stored flag
 * would stay true until the next fold happened to notice.
 */
export function hasFinishedHint(s: LiveSessionState, nowMs: number): boolean {
  return (
    s.state === "idle" && s.finishedHintUntilMs !== null && nowMs < s.finishedHintUntilMs
  );
}

/**
 * The non-heartbeat inputs, gathered per request by the `/api/live` handler.
 * They live out here rather than on the heartbeat because they are DB- and
 * config-derived: a heartbeat-only function could not see them, and a store
 * that fetched them itself would stop being pure.
 */
export interface LiveSignals {
  /**
   * Server-clock ms of the newest `messages` row for this session, or null when
   * the session has no rows yet (brand new, or ingest hasn't caught up).
   */
  transcriptMaxTsMs: number | null;
  /**
   * Delegated agents currently running (`agentLiveState` === "running" for this
   * session). A session whose main loop is blocked waiting on a subagent moves
   * no counters and grows no main transcript, so this is the signal that keeps
   * it out of a false `idle`. Bounded by the same lag-compensated window as the
   * transcript signal, so it can only ever EXTEND `working` — a finished or
   * stale agent contributes nothing.
   */
  runningAgentCount: number;
  /** Per-host allowance for the lateness of the two DB-derived signals. */
  signalLagMs: number;
}

/** The counters whose movement means "this session did something". */
function countersOf(hb: Heartbeat): Record<string, number> {
  const c: Record<string, number> = {};
  if (typeof hb.sessionCostUSD === "number") c.sessionCostUSD = hb.sessionCostUSD;
  if (typeof hb.contextTokens === "number") c.contextTokens = hb.contextTokens;
  return c;
}

/**
 * True when any counter present in either sample differs between them.
 *
 * A counter APPEARING or DISAPPEARING counts as a change: both mean the blob
 * said something different from last time, and the alternative (ignoring
 * absent keys) would let a torn status-line write mask a real advance.
 */
function advanced(prev: Record<string, number>, next: Record<string, number>): boolean {
  for (const k of new Set([...Object.keys(prev), ...Object.keys(next)])) {
    if (prev[k] !== next[k]) return true;
  }
  return false;
}

/**
 * The most recent instant ANY signal vouched for this session, or null when
 * nothing ever has — which is a genuinely different thing from "idle since
 * now", and the whole reason the null survives to the payload. A cold server
 * (or a session first seen after a mirror-less restart) knows only that this
 * session has never been observed moving; dating that as fresh idleness is what
 * kept the 30-minute fold from ever hiding a 23-day-old ghost.
 */
export function lastActiveAtMs(s: LiveSessionState): number | null {
  const seen = [s.lastAdvancedAtMs, s.lastSignalAtMs].filter(
    (v): v is number => typeof v === "number",
  );
  return seen.length ? Math.max(...seen) : null;
}

/**
 * Whether a session is a long-idle ghost: folded away in the panel, and skipped
 * by the server's per-session burn query.
 *
 * The never-observed-moving case (`lastActiveAtMs === null`) can't be judged on
 * an activity clock there isn't one of, so it falls back to the session's own
 * AGE from the blob's wall-clock `total_duration_ms`. A session open for days
 * that this process has never seen move is exactly the ghost profile; one open
 * for two minutes is a session that just started, and stays visible.
 *
 * A `needs-attention` session is never folded, however long it has been quiet —
 * quiet is the POINT, it is blocked waiting for a human — and that falls out of
 * the `state !== "idle"` test rather than needing a case of its own. The bound
 * on how long that can hide a ghost is `ATTENTION_STALE_MS`, after which the
 * stamp decays and the session folds on its (already old) activity clock.
 */
export function isFoldedIdle(
  s: LiveSessionState,
  sessionDurationMs: number | null,
  nowMs: number,
): boolean {
  if (s.state !== "idle") return false;
  const active = lastActiveAtMs(s);
  if (active === null) return (sessionDurationMs ?? 0) > IDLE_FOLD_MS;
  return nowMs - active > IDLE_FOLD_MS;
}

/**
 * Fold one observation into the session's derived state.
 *
 * Called from BOTH paths, and which one it is decides what is passed:
 *
 *   - INGEST (`POST /api/heartbeat`), once per accepted beat: `next` is the
 *     beat, `signals` is null. No DB access is needed or wanted here, which is
 *     the point — the counter clock then advances on the sender's cadence
 *     instead of on whether a browser tab happens to be open.
 *   - POLL (`GET /api/live`): `next` is null (the latest beat is already
 *     folded) and `signals` carries the DB/agent evidence. Also re-ages the
 *     counter window against the current instant, so a session that went quiet
 *     between polls is idle — and backdated — the moment anything looks.
 *
 * Both are idempotent: re-folding with no new evidence returns the same state
 * with the same `sinceMs`, which is what lets the poll path persist its result.
 *
 * `prev` is the previous DERIVED record (not the previous heartbeat) — the
 * counters it carries are what a beat is compared against. The first heartbeat
 * for a session has nothing to compare against, so it can only read `working`
 * if a signal says so; otherwise it starts `idle` and flips on the next beat
 * that moves a counter (~10s later — inside the acceptance target of
 * "idle -> working within ~30s").
 *
 * `attention` is the fourth input and the only one that is an EVENT rather than
 * an observation: `POST /api/attention` passes the stamp it just received (see
 * the needs-attention block below), and every other caller passes null, which
 * means "no new stamp" and never "clear the one you have".
 */
export function liveState(
  prev: LiveSessionState | null,
  next: Heartbeat | null,
  signals: LiveSignals | null,
  nowMs: number,
  attention: AttentionStamp | null = null,
): LiveSessionState {
  const counters = next ? countersOf(next) : (prev?.lastCounters ?? {});
  const moved = prev && next ? advanced(prev.lastCounters, counters) : false;
  const lastAdvancedAtMs = moved ? nowMs : (prev?.lastAdvancedAtMs ?? null);

  // Signal 1 — the session's own counters, on the plain window: this number
  // came from the machine that is doing the work, in the beat we last received.
  const counterWorking =
    lastAdvancedAtMs !== null && nowMs - lastAdvancedAtMs <= WORKING_WINDOW_MS;

  // Signals 2 and 3 — DB-derived, so lag-compensated, and OR'd in: they can
  // only ever turn `working` ON. Their silence is never evidence of idleness
  // (see the file header), so nothing below ever reads a missing DB signal as
  // a reason to fall out of `working`. A signal seen at one poll keeps vouching
  // for a full window afterwards, so the ingest-path folds in between (which
  // cannot see the DB at all) don't drop the evidence on the floor.
  const lag = Math.max(0, signals ? signals.signalLagMs : 0);
  let lastSignalAtMs = prev?.lastSignalAtMs ?? null;
  if (signals) {
    const age =
      signals.transcriptMaxTsMs === null ? null : nowMs - signals.transcriptMaxTsMs;
    const transcriptWorking =
      age !== null && age >= -MAX_SIGNAL_SKEW_MS && age <= WORKING_WINDOW_MS + lag;
    if (transcriptWorking || signals.runningAgentCount > 0) lastSignalAtMs = nowMs;
  }
  const signalWorking =
    lastSignalAtMs !== null && nowMs - lastSignalAtMs <= WORKING_WINDOW_MS;

  // NEEDS-ATTENTION. The CLI's `Notification` hook fires when it needs the
  // human — a permission prompt, or a turn left waiting past the idle timeout —
  // and fires NOTHING when the human answers. So the stamp is set by an event and
  // cleared only by EVIDENCE THAT THE SESSION MOVED AGAIN:
  //
  //   * a COUNTER advance, latched and acted on once a short grace has passed
  //     since the stamp. The beat that straddles the prompt usually carries the
  //     advance from the tool call that RAISED it, so acting on it immediately
  //     would make the red dot shorter-lived than one beat interval — but the
  //     advance is never DISCARDED, or a fast approve would go unnoticed (see
  //     ATTENTION_CLEAR_GRACE_MS).
  //   * MAIN-TRANSCRIPT growth stamped after the prompt. This is an instant vs
  //     instant comparison, so it is naturally lag-tolerant: a Mac Pro's answer
  //     row carries the moment it was WRITTEN and clears the dot whenever it
  //     eventually lands, ~2.5 min later. `MAX_SIGNAL_SKEW_MS` of margin is
  //     required on top, because the row's timestamp is the REMOTE's clock and
  //     the stamp is this server's: a host running seconds ahead would
  //     otherwise have the prompt's own tool_use row clear the prompt.
  //   * ATTENTION_STALE_MS, the backstop for a prompt answered on a machine
  //     whose heartbeats then stopped. Time alone never clears it before then —
  //     a session waiting for a human is quiet by definition, so reading its
  //     silence as an answer would defeat the feature.
  //
  // Remote SILENCE is deliberately not a clear either (same rule as signals 2
  // and 3): it can only ever be the stale bound that ends a red row, never a
  // missing beat.
  let needsAttentionAtMs = prev?.needsAttentionAtMs ?? null;
  let attentionMessage = prev?.attentionMessage ?? null;
  if (attention) {
    needsAttentionAtMs = attention.atMs;
    attentionMessage = attention.message;
  }
  if (needsAttentionAtMs !== null) {
    const stampedAtMs = needsAttentionAtMs;
    // The advance is LATCHED (an instant compared against an instant, like the
    // transcript clear below), and the grace delays when the latch is acted on
    // rather than deciding whether the advance counts at all.
    //
    // The previous form asked "did a counter move on THIS fold, and is this
    // fold at least a grace after the stamp" — which DISCARDED a fast approve.
    // An advance at stamp+8s failed the test, and nothing ever looked at it
    // again, so a session that was approved quickly and then went quiet stayed
    // red — sort-first and unfoldable — for the full ATTENTION_STALE_MS.
    const counterCleared =
      lastAdvancedAtMs !== null &&
      lastAdvancedAtMs >= stampedAtMs &&
      nowMs - stampedAtMs >= ATTENTION_CLEAR_GRACE_MS;
    const transcriptCleared =
      !!signals &&
      signals.transcriptMaxTsMs !== null &&
      signals.transcriptMaxTsMs > stampedAtMs + MAX_SIGNAL_SKEW_MS;
    const stale = nowMs - stampedAtMs > ATTENTION_STALE_MS;
    if (counterCleared || transcriptCleared || stale) {
      needsAttentionAtMs = null;
      attentionMessage = null;
    }
  }

  const base: "working" | "idle" = counterWorking || signalWorking ? "working" : "idle";
  // Precedence: a session blocked on a human outranks both other verdicts. It
  // can legitimately coincide with `working` — a subagent keeps writing rows
  // while the main loop waits at a prompt — and when it does, the thing the
  // human needs to see is the prompt.
  const state: LiveSessionState["state"] = needsAttentionAtMs !== null ? "needs-attention" : base;

  const sinceMs = sinceFor(
    prev,
    state,
    needsAttentionAtMs,
    counterWorking,
    signalWorking,
    lastAdvancedAtMs,
    lastSignalAtMs,
    nowMs,
  );

  return {
    state,
    sinceMs,
    lastCounters: counters,
    lastAdvancedAtMs,
    lastSignalAtMs,
    needsAttentionAtMs,
    attentionMessage,
    finishedHintUntilMs: finishedHintFor(prev, state, sinceMs),
  };
}

/**
 * The instant a "probably finished" hint should stay visible until, or null.
 *
 * Armed on exactly one transition — `working` -> `idle` after a working spell
 * of at least `FINISHED_HINT_MIN_WORK_MS` — and carried unchanged through every
 * other fold, so the hint expires on the clock instead of being re-armed by the
 * next poll. Any other state change clears it: a session that started working
 * again, or that is now waiting on a human, is not one that just finished.
 *
 * Both instants are the states' own (backdated) `sinceMs`, so a session that
 * went quiet while nothing was watching gets a hint window measured from when
 * it ACTUALLY stopped — which, if that was long enough ago, is already over.
 */
function finishedHintFor(
  prev: LiveSessionState | null,
  state: LiveSessionState["state"],
  sinceMs: number,
): number | null {
  if (prev && prev.state === state) return prev.finishedHintUntilMs;
  if (state !== "idle") return null;
  if (prev?.state !== "working") return null;
  return sinceMs - prev.sinceMs >= FINISHED_HINT_MIN_WORK_MS
    ? sinceMs + FINISHED_HINT_WINDOW_MS
    : null;
}

/**
 * When the CURRENT state began.
 *
 * Three cases, and the middle one is the one that was wrong:
 *   - unchanged state keeps its original instant (a flat heartbeat must not
 *     restart the "working 4m" clock, and a re-poll must not restart it either
 *     — that idempotence is what lets the poll path persist its result);
 *   - a flip to `idle` is dated to when the last evidence EXPIRED, not to now:
 *     a session whose counters stopped five minutes ago is "idle 5m" the first
 *     time anything folds it, however long the gap since the last fold;
 *   - a flip to `working` is dated to the OLDEST still-valid evidence, which is
 *     within one window by construction.
 *
 * With no evidence ever (`lastAdvancedAtMs` and `lastSignalAtMs` both null) the
 * first observation instant is kept and never refreshed. It is not a claim that
 * the session went idle then — nothing here knows when it did — and the UI is
 * required to render such a session as indefinitely quiet rather than as an age.
 *
 * `needs-attention` is dated to the STAMP, not to the fold that first saw it:
 * the panel's "waiting 3m" has to be the age of the prompt (that is the whole
 * number the human is reacting to), and the stamp is a server-clock instant
 * already, so no backdating estimate is involved.
 */
function sinceFor(
  prev: LiveSessionState | null,
  state: LiveSessionState["state"],
  needsAttentionAtMs: number | null,
  counterWorking: boolean,
  signalWorking: boolean,
  lastAdvancedAtMs: number | null,
  lastSignalAtMs: number | null,
  nowMs: number,
): number {
  // A REFRESHED stamp re-dates the row even though the state didn't change:
  // the second prompt is the one waiting, and this is the one case where
  // "unchanged state keeps its instant" would show the age of an answered one.
  if (state === "needs-attention" && needsAttentionAtMs !== null) return needsAttentionAtMs;
  if (prev && prev.state === state) return prev.sinceMs;
  if (state === "working") {
    const active: number[] = [];
    if (counterWorking && lastAdvancedAtMs !== null) active.push(lastAdvancedAtMs);
    if (signalWorking && lastSignalAtMs !== null) active.push(lastSignalAtMs);
    return active.length ? Math.min(...active) : nowMs;
  }
  const evidence: number[] = [];
  if (lastAdvancedAtMs !== null) evidence.push(lastAdvancedAtMs);
  if (lastSignalAtMs !== null) evidence.push(lastSignalAtMs);
  if (!evidence.length) return prev?.sinceMs ?? nowMs;
  return Math.max(...evidence) + WORKING_WINDOW_MS;
}

/** Per-host DB-lateness allowance, plus whether that host is a pushed remote. */
export interface HostSignalLag {
  lagMs: number;
  /** True only for an rsync'd remote tree — drives the panel's "synced host" note. */
  remote: boolean;
}

/**
 * Per-host `signalLagMs` map from the ingest roots: every REMOTE root's host
 * label gets the push+ingest allowance, local roots get the local one.
 *
 * Derived from config rather than hardcoded because "which hosts are remote" is
 * exactly what `roots` already knows, and a host that stops being pushed (or
 * starts) must not need a second edit here to keep its dot honest.
 *
 * `roots` is not all `RootConfig`s: a positional root argument, and the
 * no-config default (`~/.claude/projects`), are bare STRINGS with no host at
 * all. Skipping those (the first cut) left the map EMPTY in exactly the common
 * single-machine setup, so every host fell through to the remote default and
 * the panel labelled the local machine a synced host. A string root is by
 * definition this machine's own tree, so it maps to `localHost` — the same
 * label `SqliteStore.host` stamps on the rows it ingests.
 */
export function signalLagByHost(
  roots: Array<string | RootConfig>,
  localHost: string,
  opts: { remoteLagMs?: number; localLagMs?: number; onDuplicate?: (host: string) => void } = {},
): Record<string, HostSignalLag> {
  const remoteLagMs = opts.remoteLagMs ?? REMOTE_SIGNAL_LAG_MS;
  const localLagMs = opts.localLagMs ?? LOCAL_SIGNAL_LAG_MS;
  const lag: Record<string, HostSignalLag> = Object.create(null) as Record<string, HostSignalLag>;
  for (const r of roots) {
    const host = typeof r === "string" ? localHost : (r.host ?? localHost);
    const remote = typeof r === "string" ? false : !!r.remote;
    const entry: HostSignalLag = { lagMs: remote ? remoteLagMs : localLagMs, remote };
    const seen = lag[host];
    // Last write wins, as it always did — but silently, which is how a config
    // that declares one host both locally and as a synced remote ended up with
    // whichever allowance came last in the file.
    if (seen && (seen.lagMs !== entry.lagMs || seen.remote !== entry.remote)) {
      opts.onDuplicate?.(host);
    }
    lag[host] = entry;
  }
  return lag;
}
