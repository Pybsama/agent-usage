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

import { isInternalSubagentStop, SESSION_END_GONE_REASONS, type HookEvent } from "./events";
import { agentIdFromPath, AGENT_ID_RE } from "./parse";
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

/** An exact, hook-told subagent finish, ready for `agent_types` (PR 8). */
export interface SubagentFinish {
  /** From the PAYLOAD's `agent_id`, never from the transcript path. */
  agentId: string;
  /** Non-empty by construction — the empty-type filter runs first. */
  agentType: string;
  /** The finish instant, ISO, from the SENDER's clock. See below. */
  finishedAtIso: string;
  /**
   * `agentIdFromPath(agent_transcript_path)`, or null when the path was absent
   * or in the flat layout. CORROBORATION ONLY — nothing branches on it.
   */
  pathAgentId: string | null;
}

/**
 * The exact agent-finish marker a `SubagentStop` carries, or null (PR 8).
 *
 * WHY THIS EXISTS NEXT TO A WORKING PATH. `agent_types.finished_at` is fed
 * today by the parent transcript's terminal notification, measured at 99.3%
 * coverage — which is the other 0.7% rendering as "still running" until it ages
 * off the panel, and every finish arriving as late as ingest is (a pushed
 * remote: minutes). `SubagentStop` is the CLI saying it, within a second. The
 * notification path STAYS: this is a second writer to a greatest-wins column,
 * not a replacement, and a host with no hooks pasted still gets its finishes.
 *
 * THREE FILTERS, all of them measured rather than defensive:
 *
 *   1. EMPTY `agent_type` — an internal title/summary agent trails almost every
 *      `Stop` by ~2 s with a fresh `agent_id` (both hosts). Already dropped at
 *      the ingress; re-tested here because this function is also callable by
 *      anything else that has an event.
 *   2. NO `agent_id` — nothing to file the finish under. The id comes from the
 *      PAYLOAD, which is what rescues the ~8% of agents whose transcripts sit
 *      in the flat project-level layout that `agentIdFromPath` yields nothing
 *      for; a path-shape rule would drop exactly those.
 *   3. AN AGENT THIS SESSION NEVER RAN A TOOL FOR — see `agentSeen`. Writing a
 *      `finished_at` for an unknown id would mint an `agent_types` row keyed on
 *      something no transcript will ever type, which is the rule `parse.ts`
 *      already keeps on the scan side.
 *
 * THE CLOCK IS THE SENDER'S (`capturedAt`), falling back to this server's.
 * `finished_at` is compared against the agent's own transcript timestamps —
 * which the same machine wrote — so a cross-host comparison against the
 * dashboard's clock would be the wrong pairing, and MAX() over the two writers
 * only means anything if they measure the same thing.
 */
export function subagentFinish(
  prev: LiveSessionState | null,
  ev: HookEvent,
  nowMs: number,
): SubagentFinish | null {
  if (ev.event !== "SubagentStop") return null;
  // `isInternalSubagentStop` is exactly `!ev.agentType` for a `SubagentStop`,
  // and the event check above has already been made — so naming both would
  // read as two filters where there is one.
  if (!ev.agentType || !ev.agentId) return null;
  // THE VOCABULARY GATE, and the reason this ingress can write to the DB at
  // all. `agent_types` is an UNAUTHENTICATED persistent table: anything that
  // reaches this line mints a permanent row keyed on whatever string arrived.
  // `idish` only proves the id is session-id-shaped, which admits `constructor`
  // and every other Object.prototype key; `AGENT_ID_RE` is `parse.ts`'s own
  // rule for what an agent id IS (662 of 662 in the corpus), and it exists
  // precisely to keep junk out of this vocabulary on the scan side. The writer
  // that takes its id off the wire needs it more, not less.
  if (!AGENT_ID_RE.test(ev.agentId)) return null;
  if (!prev || !hasKey(prev.agentSeen, ev.agentId)) return null;
  return {
    agentId: ev.agentId,
    agentType: ev.agentType,
    // CLAMPED to the same skew allowance every other clock comparison here
    // uses. `finished_at` is greatest-wins across two writers, so a sender
    // whose clock reads 2096 does not merely file one wrong finish — it pins
    // the column at a value nothing can ever beat, and `agentLiveState` then
    // renders a genuinely running agent as just-finished for seventy years.
    // Trusting the sender to ORDER its own events is cheap; trusting it to
    // bound a persisted timestamp is not.
    finishedAtIso: new Date(
      Math.min(ev.capturedAtMs ?? nowMs, nowMs + MAX_SIGNAL_SKEW_MS),
    ).toISOString(),
    pathAgentId: ev.agentTranscriptPath ? agentIdFromPath(ev.agentTranscriptPath) : null,
  };
}

/**
 * Own-property membership — never `in`.
 *
 * Both maps this file keys off the wire (`inTool` by `tool_use_id`, `agentSeen`
 * by `agent_id`) are plain objects reconstructed by `JSON.parse` and by object
 * spread, so they carry `Object.prototype`. `"constructor" in map` is TRUE on
 * an empty one, and `constructor` passes the id charset — which is how a
 * membership test meant as a gate answers yes for a key nobody ever added. The
 * repo already keeps a test for a HOST named `toString` for the same reason.
 */
function hasKey(map: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(map, key);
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
 *
 * TOLD state (PR 6) changes the arithmetic without changing the constant. A
 * told `Stop` dates the idle flip to the instant the CLI said the turn ended,
 * with no window to backdate through, so the effective floor on an ARMED record
 * is a true 5 minutes of work rather than ~3.5 — a small tightening, in the
 * direction that makes the hint mean more. The floor and the window are left
 * alone deliberately: both readings still sit far from "a turn boundary", and
 * moving a user-visible threshold in the same PR that changes what feeds it
 * would make a regression impossible to attribute.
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
 * How long a told-`working` session with an EMPTY in-tool set survives with no
 * corroborating evidence before it decays to `idle` with the `inferred` marker.
 *
 * The missed-event backstop. Every POST is fire-and-forget, so a turn whose
 * `Stop` was dropped on the network would otherwise stay working forever. Ten
 * minutes is far above any gap a real turn produces (the probe's longest
 * event-free stretch inside a turn was a 131 s Bash call, and that one is
 * covered by the in-tool set instead) and far below the point where a stuck row
 * stops being obviously stuck.
 *
 * Corroboration is the demoted inference machinery doing its remaining job: a
 * counter advance, a transcript signal, or any hook event at all resets it.
 */
export const TOLD_DECAY_MS = 10 * 60_000;

/**
 * How fresh a told-`working` claim has to be before it is allowed to OUTRANK an
 * incoming `idle_prompt` notification (see `toldWorkingCorroborated`).
 *
 * Half the decay, deliberately, and it is the decay's own logic rather than a
 * new rule: a told `working` with no in-tool arm and no event for this long is
 * already in the half of its life where the record is more guess than fact, and
 * `TOLD_DECAY_MS` later this module will call it idle-by-inference anyway. A
 * lost `Stop` leaves exactly that shape — told-working, empty set, a pulse from
 * before the turn ended — and the CLI's own 60-second idle timer firing into it
 * is corroboration of the loss, not a contradiction to be discarded.
 *
 * Above it, the told state wins and the timer is dropped (Hazard 2: a
 * backgrounded shell still running while `idle_prompt` fires). Below it, the
 * stamp is accepted, because the alternative measured here is worse: a record
 * stuck told-working for the full ten minutes swallows the ONE `idle_prompt`
 * the CLI ever sends for that turn, and the row never goes red at all.
 */
export const TOLD_WORKING_TRUST_MS = TOLD_DECAY_MS / 2;

/**
 * Age bound on ONE outstanding in-tool arm.
 *
 * Measured evidence that this matters more than the design assumed: an ESC
 * interrupt mid-tool emits NOTHING — no `Stop`, no `PostToolUse`, no
 * `PostToolUseFailure` (both hosts) — so the arm is left dangling with no
 * clearing event. The overwhelmingly common recovery is the next
 * `UserPromptSubmit` (the user interrupts in order to type something else),
 * which clears the whole set; this bound is what covers the case where they
 * interrupt and then walk away. 30 minutes is above any tool call this codebase
 * has ever seen finish and below the told-idle retention bound.
 */
export const IN_TOOL_MAX_AGE_MS = 30 * 60_000;

/**
 * The transitions a hook event can produce, as reported by `applyHookEvent`.
 *
 * `stale` and `ignored` are NOT errors: the first is the ordering rule doing its
 * job on a raced or post-tombstone event, the second is the empty-`agent_type`
 * `SubagentStop` filter. Both answer 200 upstream.
 */
export type HookEventOutcome = "applied" | "stale" | "ignored";

/** Whether this session is tombstoned — hidden from `/api/live`, aged out fast. */
export function isGone(s: LiveSessionState | null): boolean {
  return goneAtMs(s) !== null;
}

/**
 * WHEN this session was tombstoned, or null. The value half of `isGone`, so the
 * store's eviction bounds (which need the instant, not the verdict) read the
 * tombstone through the same accessor as everything that only needs the verdict.
 */
export function goneAtMs(s: LiveSessionState | null): number | null {
  return s?.toldGoneAtMs ?? null;
}

/**
 * Whether a told-`working` claim is CORROBORATED right now — i.e. whether the
 * record has any live reason to believe the turn is still going.
 *
 * Two ways to qualify, and they are the same two the decay reads:
 *
 *   * a live in-tool arm. A tool call the CLI started and has not ended is the
 *     strongest statement there is that the session is mid-turn — it is what
 *     carries a 20-minute Bash — and it is exactly the shape of the measured
 *     false red (a backgrounded shell still running when `idle_prompt` fires).
 *   * a hook pulse newer than `TOLD_WORKING_TRUST_MS`.
 *
 * Uncorroborated told-working is the LOST-`Stop` shape, and reading it as
 * authoritative is what dropped the only `idle_prompt` a turn ever sends.
 */
export function toldWorkingCorroborated(s: LiveSessionState | null, nowMs: number): boolean {
  if (!s || s.toldState !== "working") return false;
  for (const armedAtMs of Object.values(s.inTool)) {
    if (nowMs - armedAtMs <= IN_TOOL_MAX_AGE_MS) return true;
  }
  const pulse = s.toldPulseAtMs ?? s.toldAtMs;
  return pulse !== null && nowMs - pulse <= TOLD_WORKING_TRUST_MS;
}

/**
 * Whether told-`idle` is the CLI'S OWN WORD, recently enough to be the verdict
 * an arriving idle timer belongs to.
 *
 * The sibling of `toldWorkingCorroborated`, and bounded for the mirror-image
 * reason. Two tests, and neither is redundant:
 *
 *   * NOT INFERRED. The decay also produces `toldState === "idle"` — for a
 *     record whose every turn-ending event was lost — and that verdict is a
 *     guess, which is why it carries the `inferred` marker onto the panel.
 *     "The CLI told us the turn ended" and "nothing has said anything for ten
 *     minutes and we drew the obvious conclusion" must not read alike.
 *   * FRESH. `inferred` alone is not enough, and assuming it was is the hole a
 *     review found. The decay only ever fires FROM told-`working` (its guard is
 *     `toldState === "working"`), so a record that is ALREADY authoritatively
 *     idle and then loses an entire subsequent turn never decays and keeps
 *     `inferred: false`. Its stale verdict would then swallow the new turn's
 *     timer. The bound closes that without new state, because the timer's own
 *     timing gives it away: the CLI fires it 60 s after the `Stop` it belongs
 *     to, so a told-idle much older than that CANNOT be the verdict this timer
 *     came from — it must belong to a turn whose events went missing, and those
 *     are exactly the ones that must keep their timer.
 *
 * `TOLD_WORKING_TRUST_MS` is the bound: the same window its sibling trusts a
 * told-`working` pulse for, and generous by an order of magnitude against the
 * 60 s it has to cover. It expires the SUPPRESSION, never the state — a session
 * legitimately reads idle for days, and all this decides is whether an
 * `idle_prompt` arriving now is the one this `Stop` already accounted for.
 *
 * The CLI sends exactly ONE idle timer per turn (measured on both hosts,
 * replicated ×3 on the mini: `Stop`, then one `Notification{idle_prompt}` 60 s
 * later, then total silence), which is why swallowing one wrongly is not a
 * missed notification but the ONLY notification that turn will ever produce.
 *
 * NOT `Stop`-EXCLUSIVE, despite what a turn-ending story would suggest:
 * `SessionStart` on an unarmed record also calls `told("idle")`, so a session
 * the CLI just opened at its prompt qualifies too. That is intended — a fresh
 * session sitting at a prompt is idle by the CLI's own word — and the freshness
 * bound is what keeps it from answering for a later turn.
 */
export function toldIdleAuthoritative(s: LiveSessionState | null, nowMs: number): boolean {
  if (!s || s.toldState !== "idle" || s.inferred) return false;
  return s.toldAtMs !== null && nowMs - s.toldAtMs <= TOLD_WORKING_TRUST_MS;
}

/** The in-tool arms that are still within `IN_TOOL_MAX_AGE_MS`. */
function liveArms(inTool: Record<string, number>, nowMs: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(inTool)) {
    if (nowMs - v <= IN_TOOL_MAX_AGE_MS) out[k] = v;
  }
  return out;
}

/**
 * The per-agent tool tails that are still within `IN_TOOL_MAX_AGE_MS`.
 *
 * `liveArms`'s sibling, and aged out on the same bound for the same reason: an
 * ESC interrupt mid-tool emits nothing at all, so an agent's last `PreToolUse`
 * can be the last thing this server ever hears about it. Unlike the arms this
 * ages out ON READ rather than on write — the map has no clearing event of its
 * own besides `SubagentStop`, and an agent that stopped emitting is one whose
 * tail should stop being narrated rather than one whose stored entry must be
 * rewritten on every poll.
 *
 * A FUNCTION rather than a filter inlined into the `/api/live` literal: that
 * literal is a `Record<string, unknown>[]`, so nothing type-checks it, and it
 * is the one place in this codebase where the only read-side logic would have
 * had no test able to name it.
 *
 * NULL-PROTOTYPE result, and load-bearing. Its one caller reads it by INDEX —
 * `agentTools[a.agentId]` — with an agent id that came off `messages.agent_id`,
 * which the scanner takes VERBATIM from a transcript (`parse.ts`) and never
 * gates on `AGENT_ID_RE`. On a plain `{}` the lookup for an agent literally
 * named `constructor` resolves up the prototype chain to `Object`, and the
 * panel serves `toolName: "Object"` for an agent nothing was ever heard from.
 * `hasKey` is this file's answer wherever a map is TESTED for membership; here
 * the value itself is wanted, so the prototype is removed instead of guarded
 * around — one fix, at the only place the map is built for reading.
 */
export function liveAgentTools(
  agentTool: Record<string, AgentToolTail>,
  nowMs: number,
): Record<string, AgentToolTail> {
  const out: Record<string, AgentToolTail> = Object.create(null);
  for (const [k, v] of Object.entries(agentTool)) {
    if (nowMs - v.atMs <= IN_TOOL_MAX_AGE_MS) out[k] = v;
  }
  return out;
}

/**
 * The per-agent tool COUNTS that are still within `IN_TOOL_MAX_AGE_MS`.
 *
 * `liveAgentTools`'s sibling, aged out on the same bound and for the same
 * reason — an ESC interrupt mid-tool emits no closing event, so a counter that
 * were cleared only by `SubagentStop` would inherit that leak — with ONE
 * difference that is load-bearing: this filters a COPY and never deletes from
 * the stored map. The tail can be deleted because re-deriving it costs one
 * event; a count cannot, because an entry that is dropped and then re-created
 * restarts at `n = 1` and reports a confident wrong number for an agent that
 * has been working for an hour. Aged out of the READ, kept in the STATE.
 *
 * SAFE FOR ANY ROW ACTUALLY DRAWN: `agentWindowMs` bounds a visible agent to
 * `max(WORKING_WINDOW_MS, AGENT_LINGER_MS)` — 3 min — plus that host's signal
 * lag, so **4.25 min on the local machine (75 s) and 5.5 min on a pushed remote
 * (150 s)**. A counter can therefore never age out from under a row still on
 * screen. The 30-minute bound is about agents nothing will draw again.
 *
 * NULL-PROTOTYPE for the reason `liveAgentTools` is: the caller indexes it with
 * an `agentId` taken verbatim off a transcript, and an agent named
 * `constructor` must read as absent rather than as `Object`.
 */
export function liveAgentToolCounts(
  agentToolCount: Record<string, AgentToolCount>,
  nowMs: number,
): Record<string, AgentToolCount> {
  const out: Record<string, AgentToolCount> = Object.create(null);
  for (const [k, v] of Object.entries(agentToolCount)) {
    if (nowMs - v.lastAtMs <= IN_TOOL_MAX_AGE_MS) out[k] = v;
  }
  return out;
}

/**
 * Ceiling on outstanding arms held for one session.
 *
 * The set is fed by an unauthenticated ingress and mirrored to disk, so it needs
 * a bound that does not depend on the CLI behaving. Far above any real turn (the
 * widest parallel burst measured was three) and low enough that a sender
 * inventing `tool_use_id`s cannot grow the mirror.
 */
const MAX_IN_TOOL = 64;

/**
 * Ceiling on the main loop's tool-call ring — the `toolsSince` honesty counter.
 *
 * The ring is a WINDOW, not a history, and this number is the whole contract:
 * the count it feeds saturates here, so a session that has made 200 calls since
 * its last sentence reports 64, which renders as `64+` once a row lands that
 * draws it (no client does yet). The cap is therefore a rendering fact and not
 * merely an internal bound — the count and the label cannot disagree if there
 * is only one number behind them.
 *
 * 64 is `MAX_IN_TOOL`'s reasoning applied to a different quantity: the ring is
 * fed by the same unauthenticated ingress, and while it is stripped from the
 * mirror (see `mirror()` in heartbeat.ts) it still lives in a per-session map
 * with a per-host ceiling. Anything past 64 is the same sentence to a reader —
 * "it has been busy and has not said anything since" — so a bigger ring would
 * buy memory and no information.
 */
export const MAX_TOOL_RING = 64;

/**
 * How many main-loop tool calls this server has seen at-or-after `anchorMs` —
 * or NULL when the ring cannot honestly answer.
 *
 * NAMED FOR ITS ANCHOR, not for prose. It was built for `said.atIso` and called
 * `toolsSinceProse`, which read as a prose-only facility it never was — see
 * `toolsThisTurn` below for the sibling that counts from the turn instead. This
 * one keeps the cross-clock guards, because ITS anchor is cross-clock: a
 * transcript stamp written by the sending machine, against a ring filled from
 * this server's receipts.
 *
 * The count itself is EXACT — no skew window in either direction. A grace
 * period was tried and measured: 30 s of it counted work done BEFORE the
 * sentence on 78% of lines, which turns the honesty counter into the thing it
 * exists to detect.
 *
 * TWO ways to get a NULL, and they are one statement: the anchor sits outside
 * the stretch of time this ring can vouch for, so the answer is "unknown"
 * rather than a zero — see `proseRingSinceMs` for what a false zero costs.
 * (That field is the RING's observation start and serves both anchors; it kept
 * its name because it is mirrored state, and renaming mirrored state is a
 * migration rather than a rename.)
 *
 *  - COLD RING, the restart case: `anchorMs` is not provably at-or-after
 *    `proseRingSinceMs`. The skew allowance is ADDED to the window's start, not
 *    subtracted, and that direction is the whole guard — these are two
 *    machines' clocks, so only a sentence a full `MAX_SIGNAL_SKEW_MS` inside
 *    the window certainly had its aftermath watched. Subtracting admitted a
 *    anchor up to 30 s OLDER than the ring's start, which then scored 0
 *    against an empty ring: precisely the false idle-blocked reading this
 *    exists to prevent. The cost is the safe one — an anchor within 30 s of a
 *    ring's birth reads `null` for that window.
 *  - FUTURE ANCHOR: `anchorMs` is more than `MAX_SIGNAL_SKEW_MS` past this
 *    server's own clock. Ring entries are clamped to `nowMs +
 *    MAX_SIGNAL_SKEW_MS` on the way in and `anchorMs` is not clamped at all, so
 *    a sender running minutes fast parks every entry below every sentence and a
 *    busy loop reads a PERMANENT 0 — which the cold-ring test cannot catch,
 *    since a future sentence is trivially inside the window. A sentence
 *    claiming a future this server cannot verify is unknown.
 *
 * The allowance is in both guards and in NEITHER direction of the count, which
 * is not an inconsistency: the guards are cross-CLOCK "is this sentence inside
 * our window" tests, where a hard edge flips on ordinary NTP drift; the count
 * is a same-clock comparison, where a window can only manufacture calls.
 *
 * The result is a LOWER BOUND by construction — events can be shed by a
 * fire-and-forget POST, and the ring saturates at `MAX_TOOL_RING`. That is the
 * right direction to be wrong in for a counter whose job is to say "it has been
 * busy since it spoke".
 */
export function toolsSinceAnchor(
  s: LiveSessionState,
  anchorMs: number,
  nowMs: number,
): number | null {
  if (!anchorInRingWindow(s, anchorMs, nowMs)) return null;
  return countRingAtOrAfter(s.toolRing, anchorMs);
}

/**
 * The two cross-clock guards, extracted so the MAIN LOOP's counter and the
 * per-agent one below cannot answer them differently.
 *
 * `proseRingSinceMs` serves both rings on the RESTART path, and that is a fact
 * about the mirror rather than a convenience: `toolRing` and `agentToolCount`
 * are stripped TOGETHER on the way to disk (see `forMirror` in heartbeat.ts), so
 * both start observing at the same instant — the one this field records.
 *
 * IT DOES NOT SERVE THE REBIRTH PATH, and that is why `since` is a parameter
 * rather than always `s.proseRingSinceMs`. A per-agent entry can be born LONG
 * after the session's ring: `bumpAgentToolCount` evicts at `MAX_AGENTS_SEEN`,
 * and an evicted agent that is sighted again gets a FRESH entry with an empty
 * ring while `proseRingSinceMs` still dates from process start. A sentence
 * written before that eviction is then trivially "inside the session's window",
 * scores against a one-entry ring, and the row reads "1 call since" for an agent
 * that has made forty — a CONFIDENT UNDERCOUNT, which is the exact error class
 * this guard exists to refuse. The session-keyed field cannot see per-entry
 * rebirth, so each entry stamps its own `bornMs` and the caller passes the LATER
 * of the two. Both are this server's receive clock and the skew allowance is the
 * same one, so this stays one cross-clock comparison and not a new class of it.
 */
function anchorInRingWindow(
  s: LiveSessionState,
  anchorMs: number,
  nowMs: number,
  /** The ring's own observation start, when it is later than the session's. */
  since = s.proseRingSinceMs,
): boolean {
  if (!Number.isFinite(anchorMs)) return false;
  if (anchorMs < Math.max(s.proseRingSinceMs, since) + MAX_SIGNAL_SKEW_MS) return false;
  return anchorMs <= nowMs + MAX_SIGNAL_SKEW_MS;
}

/**
 * Count a ring's entries at or after an anchor — A FILTER, NEVER A SEARCH.
 *
 * Both rings are APPEND-ORDERED BY ARRIVAL, not sorted by their stamps: an
 * entry carries the SENDER's `capturedAt` and the POSTs that deliver them are
 * fire-and-forget, so a straggler parks an old stamp at the END of the array.
 * Anything that assumed order — a binary search, `findIndex` plus
 * `length - i` — would answer a confident wrong number on exactly the
 * out-of-order delivery this dashboard sees every day.
 */
function countRingAtOrAfter(ring: readonly number[], anchorMs: number): number {
  let n = 0;
  for (const atMs of ring) if (atMs >= anchorMs) n++;
  return n;
}

/**
 * How many of ONE SUBAGENT's tool calls this server has seen at or after
 * `anchorMs` — the per-agent sibling of `toolsSinceAnchor`, and the number the
 * live panel's sentence tooltip prints on a subagent row ("12 calls since").
 *
 * SAME GUARDS, SAME NULL CONTRACT, DIFFERENT RING. The anchor is that agent's
 * own sentence stamp, read off its `agent-<id>.jsonl` by `AgentProseReader`;
 * the ring is `AgentToolCount.ring`, filled from the agent's `PreToolUse`
 * events. Both are the sending machine's clock — the transcript stamp and the
 * hook's `capturedAt` are written by the same CLI on the same host, including
 * for an rsync'd remote (rsync moves bytes, it does not restamp them) — so the
 * comparison is same-clock and exact, exactly as the main loop's is.
 *
 * NULL IS UNKNOWN, and there are three ways to it, all of which must NOT render
 * as "0 calls since":
 *
 *  - NO ENTRY AT ALL (`count` undefined here): this server has not seen this
 *    agent make a call. That is the ordinary post-restart reading — the counter
 *    map is stripped from the mirror — and the ordinary reading for an unarmed
 *    host.
 *  - COLD RING: the sentence predates the window this ENTRY has been watching.
 *    Two starts, and the guard takes the LATER of them: the session's
 *    `proseRingSinceMs` (the restart case — a restarted dashboard would
 *    otherwise score an hour-old sentence against a ring born a minute ago and
 *    report a confident zero for an agent that has been working the whole time)
 *    and the entry's own `bornMs` (the REBIRTH case — `bumpAgentToolCount`
 *    evicts at `MAX_AGENTS_SEEN`, and a re-sighted agent gets a fresh empty ring
 *    while the session-level field still dates from process start, so a
 *    pre-eviction sentence would read "1 call since" for an agent that has made
 *    forty). Both are receive-clock instants under the same skew allowance.
 *  - FUTURE ANCHOR: a sender running further ahead than skew explains.
 *
 * THE WHOLE ENTRY IS THE PARAMETER, not its `ring`. The ring and the birth
 * instant have to be read from the SAME entry or the guard is checking one
 * agent's window against another's stamps — and a caller that had to remember to
 * pass both is a caller that will eventually pass one.
 *
 * SATURATION IS THE CALLER'S TO RENDER, and it is reachable here in a way the
 * loop's is not: the ring holds at most `MAX_TOOL_RING` stamps, so an agent that
 * has made 200 calls since it last spoke returns exactly 64 — every stamp in the
 * ring is at-or-after the sentence. A `MAX_TOOL_RING` is therefore "64 or more",
 * never a count, and the panel draws it that way.
 */
export function agentToolsSinceAnchor(
  s: LiveSessionState,
  count: AgentToolCount | undefined,
  anchorMs: number,
  nowMs: number,
): number | null {
  if (!count) return null;
  if (!anchorInRingWindow(s, anchorMs, nowMs, count.bornMs)) return null;
  return countRingAtOrAfter(count.ring, anchorMs);
}

/**
 * How many main-loop tool calls this turn has made — the `toolsThisTurn` field,
 * and the count the live panel's tool tail draws instead of an input summary.
 *
 * IT HAS NO COLD-RING GUARD, and that is not an omission — it is what makes the
 * field correct. `toolsSinceAnchor` above must ask "was the ring watching when
 * this anchor happened?" because its anchor comes from the database and can
 * predate the process. This one cannot: `turnStartMs` is set ONLY by an
 * observed `UserPromptSubmit` and is STRIPPED FROM THE DISK MIRROR alongside
 * the ring, so a non-null value already proves this process saw the prompt and
 * has therefore been watching ever since. The nullability IS the guard.
 *
 * SPELLING THAT GUARD OUT IN TIME INSTEAD WAS A BUG, and it shipped as far as a
 * live probe. Comparing `turnStartMs` (the sender's capture instant) against
 * `proseRingSinceMs` (this server's receive instant) is cross-clock even when
 * both machines are the same machine — capture necessarily precedes receipt —
 * so the prompt that CREATES a record always looks a few milliseconds "older
 * than the ring". Every session's first turn read `null` on the real dashboard
 * while every unit test passed, because the tests seeded the two stamps equal.
 *
 * The FUTURE guard below is DEFENCE IN DEPTH, not a live case, and is labelled
 * as such because a guard whose doc oversells it is a guard the next reader
 * trusts for the wrong reason. The anchor is clamped to `now + skew` at set
 * time and `now` only grows, so no value this code writes can trip it — a
 * sender running a minute ahead counts correctly rather than returning null
 * (measured). It costs one comparison and covers a hand-forged state.
 *
 * A LOWER BOUND, like its sibling: POSTs are fire-and-forget and the ring
 * saturates at `MAX_TOOL_RING`, which the panel draws as `64+`.
 *
 * AND THE EVICTION ARGUMENT IS WEAKER HERE THAN IT IS THERE, which the ring's
 * own comment does not say because it was written for the prose anchor. Entries
 * are dropped from the FRONT, and a turn's surviving entries are a small tail
 * rather than a slice of a large number: enough late-arriving stragglers from a
 * previous turn can evict this turn's entirely, and the count then reads a
 * confident `0` rather than a shrug. Review measured the contrived shape of it
 * (60 calls, a prompt, 4 calls, then 64 out-of-order stragglers → `0` for a
 * turn of 4); at realistic straggler counts the error is proportional and
 * small. Worth knowing before trusting a `0` from a session that has just
 * saturated the ring.
 */
export function toolsThisTurn(s: LiveSessionState, nowMs: number): number | null {
  const anchorMs = s.turnStartMs;
  if (anchorMs === null || !Number.isFinite(anchorMs)) return null;
  if (anchorMs > nowMs + MAX_SIGNAL_SKEW_MS) return null;
  return countRingAtOrAfter(s.toolRing, anchorMs);
}

/**
 * Ceiling on remembered subagent ids per session (PR 8) — and, since, on the
 * two per-agent maps beside that set (`agentTool`, `agentToolCount`).
 *
 * THE SET it was written for exists to answer one question — "did this session
 * ever launch the agent whose `SubagentStop` just arrived?" — and entries leave
 * it the moment that question is answered, so it is normally the number of
 * agents running at once. The cap is the bound for the case where it isn't: an
 * agent that never stops, on a session that keeps launching more.
 *
 * THAT RATIONALE DOES NOT DESCRIBE `agentToolCount`, which shares the number
 * and not the lifecycle. `SubagentStop` deliberately leaves a count in place
 * (see the field), so the counter map has NO shrinking event at all: it fills
 * and then sits full for the rest of a long session, and eviction is its only
 * removal. The number is therefore doing real work there rather than guarding a
 * pathological case.
 *
 * MEASURED on this machine's corpus (`messages.agent_id`, the transcript-side
 * proxy for what the hooks deliver — 1,395 agent-bearing sessions): the busiest
 * single session holds **363** distinct agents, and **29** sessions (2.1%) hold
 * more than 32. Over the last 30 days the busiest **10-minute** window of any
 * one session held **34** distinct agents, and exactly one window exceeded 32.
 * So eviction is rare but not hypothetical, and what it costs is stated where
 * it is visible: an evicted agent that is sighted again restarts at `n = 1`,
 * which the chip's tooltip says out loud.
 */
export const MAX_AGENTS_SEEN = 32;

/**
 * The zero state for a record that has never been folded — used when an event
 * creates a record before any heartbeat has.
 */
export function emptyLiveState(nowMs: number): LiveSessionState {
  return {
    state: "idle",
    sinceMs: nowMs,
    lastCounters: {},
    lastAdvancedAtMs: null,
    lastSignalAtMs: null,
    needsAttentionAtMs: null,
    attentionMessage: null,
    finishedHintUntilMs: null,
    toldState: null,
    toldAtMs: null,
    toldPulseAtMs: null,
    inTool: {},
    toldWatermarkMs: null,
    toldTerminalWmMs: null,
    toldGoneAtMs: null,
    inferred: false,
    compactionPending: false,
    lastToolName: null,
    lastToolSummary: null,
    agentSeen: {},
    agentTool: {},
    agentToolCount: {},
    toolRing: [],
    turnStartMs: null,
    // This record's ring starts observing NOW — which is the honest statement
    // for a record created by an event just as much as for one restored from
    // the mirror, and is what makes a sentence older than this instant read as
    // "outside our window" rather than as "nothing has happened since".
    proseRingSinceMs: nowMs,
  };
}

/**
 * Fold ONE hook event into a session's told state — the transition table.
 *
 * Ordering first, meaning second — but ordering gates the TRANSITION, not the
 * whole event. An event whose `capturedAt` is OLDER than the last applied one
 * may not move the told state (it reports `stale`), and that is what makes the
 * terminal-precedence rule mostly fall out for free: `Stop` and `SessionEnd` set
 * the watermark like everything else, so a `PostToolUse` that overtakes them
 * loses on the comparison rather than on a special case. Equal watermarks are
 * ACCEPTED — two `PreToolUse` at the identical millisecond were measured on the
 * mac pro, and server receive order is the documented tie-break — EXCEPT against
 * a terminal event, which needs a strictly newer watermark to be overridden
 * (`toldTerminalWmMs`): a `PostToolUse` stamped the same millisecond as the
 * `Stop` and received after it would otherwise flip a finished turn back to
 * working until the decay noticed. `UserPromptSubmit`/`SessionStart` are exempt
 * from that extra strictness — a queued prompt legitimately ties its `Stop`.
 *
 * IN-TOOL SET MEMBERSHIP IS NOT GATED BY THE WATERMARK, and that is a bug fix
 * rather than an inconsistency. Discarding a whole stale event threw away its
 * arm, and the sequence that produces is ordinary rather than exotic:
 * `PreToolUse` A, `PostToolUse` A (watermark now A's end), then A's SIBLING
 * `PreToolUse` B — stamped BEFORE A finished — arriving late off a racing
 * fire-and-forget POST. Dropping B's arm leaves a 20-minute Bash with nothing
 * holding it, and the decay flips the session idle mid-tool. So adds and removes
 * apply unconditionally; removes are keyed by `toolUseId` and therefore
 * idempotent, and an add for a tool that already ended is bounded by
 * `IN_TOOL_MAX_AGE_MS` in the worst case.
 *
 * The one exception is resurrection: a `SessionStart` (any source) or a
 * `UserPromptSubmit` newer than a TOMBSTONE clears the terminal marker. Claude
 * Code reuses the session id on `--resume` (measured), so without this a
 * `SessionEnd` would brick that session for the tombstone's whole TTL.
 *
 * The transitions themselves:
 *
 *   * `SessionStart` — EXISTENCE ONLY. No state reset when the record exists,
 *     which is what a resume needs (`SessionEnd{resume}` then
 *     `SessionStart{resume}` on the same id must not blank a working session),
 *     and what makes `source` irrelevant to state. `source:compact` closes the
 *     compaction chip, since it arrives on the same id as the `PreCompact`.
 *   * `UserPromptSubmit` — working, AND CLEARS THE WHOLE IN-TOOL SET. A new turn
 *     means every outstanding arm is stale, and this is the reliable clear for
 *     both miss classes measured in PR 0h: a denial (which can end with no
 *     `Stop` at all — mini) and an ESC interrupt (which emits nothing — both
 *     hosts).
 *   * `PreToolUse` — working + arm, keyed by `toolUseId`.
 *   * `PostToolUse` / `PostToolUseFailure` — working pulse + disarm that id.
 *   * `Stop` — idle, UNCONDITIONALLY, and clears the set. Never paired against a
 *     preceding `UserPromptSubmit`: a backgrounded task's completion was
 *     measured waking a session into a full assistant turn and a `Stop` with no
 *     user prompt at all, and a paired implementation would underflow there.
 *   * `SubagentStop` — a pulse, unless `agent_type` is empty, in which case it
 *     is IGNORED ENTIRELY. An internal title/summary agent trails almost every
 *     `Stop` by ~2 s with a fresh `agent_id`; without the filter every told-idle
 *     session would flip back to working two seconds after each turn.
 *   * `SessionEnd` — tombstone on a gone-reason, existence upsert otherwise.
 *   * `Reaped` — the PR 7 reaper's `gone`: a tombstone on the same terms as a
 *     gone-reason `SessionEnd`, which is why it is the same branch shape. It is
 *     the only transition here that no hook produces; the handler additionally
 *     refuses to CREATE or ARM a record for it (see `/api/event`).
 *   * `PreCompact` / `PostCompact` — the chip only; neither is a state claim.
 *
 * "NOT A STATE CLAIM" IS LITERAL for the last three. They used to bootstrap a
 * told `idle` on an UNARMED record (`if (toldState === null) told("idle")`),
 * which reads as harmless and is not: told state outranks inference, so a
 * `PreCompact` on a session the counters correctly showed as `working` pinned it
 * idle for the whole compaction window — the one moment it is most obviously
 * busy. A record is armed by the event's arrival (the store stamps
 * `hooksFirstSeenMs`); it does not need a fabricated verdict to prove it.
 * `SessionStart` keeps its bootstrap: a session that has only just started, and
 * has submitted no prompt, genuinely is idle.
 *
 * Events carrying `agentId` are working PULSES and never set members, on both
 * halves: a subagent's `PreToolUse` does not arm, and its `PostToolUse` does not
 * disarm (there is nothing of its to disarm, and the id space is the parent's).
 */
export function applyHookEvent(
  prev: LiveSessionState | null,
  ev: HookEvent,
  nowMs: number,
): { next: LiveSessionState; outcome: HookEventOutcome } {
  const base = prev ?? emptyLiveState(nowMs);

  // The empty-`agent_type` `SubagentStop` filter, applied before ANYTHING —
  // including the watermark — so an internal agent cannot even advance the
  // ordering clock and thereby discard a real event that raced it. The ingress
  // now drops these before the store is touched at all (see
  // `isInternalSubagentStop`); this is the defence in depth for any other
  // caller, and the reason the predicate is shared rather than re-spelled.
  if (isInternalSubagentStop(ev)) {
    return { next: base, outcome: "ignored" };
  }

  /**
   * The event's ORDERING clock — the sender's capture instant, RAW. Every
   * comparison it takes part in is against another stamp from the same sender,
   * so clamping it to this server's clock is the one thing that would make the
   * comparison cross-clock (a sender legitimately minutes fast has all of its
   * stamps clamped to one value, which manufactures ties and degrades ordering
   * to arrival order — see the two tests named below).
   */
  const wm = ev.capturedAtMs;
  /**
   * A remembered watermark more than `MAX_SIGNAL_SKEW_MS` past this server's
   * clock is not evidence about ordering, and may not refuse an event that is
   * itself inside that allowance — which is how one hook carrying a jumped
   * clock stops parking the row (`a forward-skewed sender cannot pin the told
   * state…`). Against a sender whose whole stream is beyond the horizon the
   * bound applies as always, so its stragglers are still refused (`a
   * persistently fast sender still refuses its own straggler`).
   */
  const horizonMs = nowMs + MAX_SIGNAL_SKEW_MS;
  const boundApplies = (stamp: number, bound: number): boolean =>
    bound <= horizonMs || stamp > horizonMs;
  const reviving =
    base.toldGoneAtMs !== null &&
    (ev.event === "SessionStart" || ev.event === "UserPromptSubmit");
  // A tombstoned record accepts NOTHING but its two revival events. Without
  // this, a straggler pulse with no `capturedAt` at all (a sender whose `perl`
  // is missing) would sail past the watermark test and un-kill the session.
  if (base.toldGoneAtMs !== null && !reviving) {
    return { next: base, outcome: "stale" };
  }
  // A revival must still be NEWER than the tombstone it clears. `capturedAt` is
  // the sender's clock and the tombstone's watermark is the same sender's, so
  // this is a like-for-like comparison; an event with no watermark at all is
  // allowed through, since refusing it would make a `perl`-less host unable to
  // ever resume a session. `boundApplies` for the reason it guards the ordering
  // rule below: a tombstone stamped hours ahead would otherwise refuse every
  // revival this session could ever send.
  if (
    reviving &&
    wm !== null &&
    base.toldWatermarkMs !== null &&
    boundApplies(wm, base.toldWatermarkMs) &&
    wm < base.toldWatermarkMs
  ) {
    return { next: base, outcome: "stale" };
  }

  // ORDERING, applied to the TRANSITION half of the event only (see the doc
  // comment): older than the last applied event, or not strictly newer than the
  // last TERMINAL one, and this event may not move the told state. Its in-tool
  // membership still applies below.
  const outOfOrder =
    !reviving &&
    wm !== null &&
    ((base.toldWatermarkMs !== null &&
      boundApplies(wm, base.toldWatermarkMs) &&
      wm < base.toldWatermarkMs) ||
      (base.toldTerminalWmMs !== null &&
        boundApplies(wm, base.toldTerminalWmMs) &&
        wm <= base.toldTerminalWmMs &&
        // Turn-openers may TIE a terminal event: a queued prompt (typed while
        // working, submitted the instant the turn ends) can carry the same
        // millisecond as its `Stop`, and dropping it would hold the row idle
        // until the first `PreToolUse`. Strictly-older openers still lose on
        // the plain-watermark clause above.
        ev.event !== "UserPromptSubmit" &&
        ev.event !== "SessionStart"));

  const next: LiveSessionState = {
    ...base,
    inTool: liveArms(base.inTool, nowMs),
    // A stale event is not a pulse and never rewinds the watermark: both of
    // those are statements about the LATEST thing this session did, and a
    // straggler is by definition not it.
    toldPulseAtMs: outOfOrder ? base.toldPulseAtMs : nowMs,
    toldWatermarkMs: outOfOrder ? base.toldWatermarkMs : (wm ?? base.toldWatermarkMs),
    // Cleared by every APPLIED event and re-set by the terminal ones below, so
    // the extra-strict comparison only ever guards the state a terminal event
    // actually put the record in.
    toldTerminalWmMs: outOfOrder ? base.toldTerminalWmMs : null,
  };
  if (reviving) next.toldGoneAtMs = null;

  /** Move to a told state, remembering WHEN it changed (for "working 4m"). */
  const told = (state: "working" | "idle") => {
    if (outOfOrder) return;
    if (next.toldState !== state) next.toldAtMs = nowMs;
    next.toldState = state;
    // Any told transition is fresh evidence, so a previous decay verdict is no
    // longer what is being shown.
    next.inferred = false;
  };
  /**
   * Told evidence the session moved — the exact needs-attention clear.
   *
   * `fromTool` is the PR 4 latch discipline restated for told events. A
   * permission prompt is raised by ONE tool call, and its siblings keep running
   * and keep reporting: a 3-way parallel burst was measured, so a `PostToolUse`
   * for the sibling that finished a second after the dialog appeared would wipe
   * a red row with the dialog still on screen. Such an event is recognisable —
   * it was CAPTURED before the stamp — so a tool clear whose watermark predates
   * the stamp is not evidence of anything and is refused. The two clocks differ:
   * the stamp is this SERVER's receive time for the host's `Notification` POST,
   * the watermark is the SENDER's capture instant. Both POSTs are direct HTTP
   * with `--max-time 1` (never the minutes-scale DB-sync lag), so the gap is
   * capture-to-receive latency plus NTP skew — sub-second on the mini, small
   * either way cross-host. A host clock running behind biases toward keeping
   * the row red, which `ATTENTION_STALE_MS` bounds; one running ahead can defeat
   * this guard within the skew, which the next `Stop`/`UserPromptSubmit` heals.
   * `UserPromptSubmit` and `Stop` clear unconditionally — a new prompt or an
   * ended turn is the human having moved on either way.
   */
  const clearAttention = (fromTool = false) => {
    if (outOfOrder) return;
    const stampedAtMs = next.needsAttentionAtMs;
    if (stampedAtMs === null) return;
    if (fromTool && wm !== null && wm < stampedAtMs) return;
    next.needsAttentionAtMs = null;
    next.attentionMessage = null;
  };
  /**
   * Remember the tool this session is on, for the row's tool tail (PR 8).
   *
   * MAIN-LOOP EVENTS ONLY. A subagent's tool hooks carry the PARENT's
   * `session_id` (measured on both hosts), so without the `agentId` test a
   * delegating session's row would narrate its subagent's `Read` calls as its
   * own — the same misattribution the in-tool set is guarded against, and more
   * visible here because this one is rendered as a sentence.
   *
   * Ordering applies: the tail is a claim about the LATEST thing, which a
   * straggler by definition is not. An event with no `tool_name` at all leaves
   * the previous tail alone rather than blanking it — the field is optional to
   * this server by construction, and a null is not evidence the tool ended.
   */
  const setToolTail = () => {
    if (outOfOrder || ev.agentId || !ev.toolName) return;
    next.lastToolName = ev.toolName;
    next.lastToolSummary = ev.toolSummary;
  };
  /**
   * The SAME tool tail for a SUBAGENT — the exact events `setToolTail` above
   * refuses, kept instead of dropped.
   *
   * Its guard is not weakened by this and must not be: the parent's row still
   * may not narrate its subagent's `Read` calls as its own. What changes is
   * only that such an event now lands somewhere, keyed by the agent it is
   * actually about, so a nested rendering can say what each delegated agent is
   * on. Ordering applies for the same reason it does to the main tail — this is
   * a claim about the LATEST thing that agent did.
   *
   * `AGENT_ID_RE` gates the key exactly as `noteAgent` does: the map is
   * mirrored to disk off an unauthenticated ingress, and a key that could never
   * be a real agent id has no business being remembered as one (it is also what
   * keeps `constructor` and friends out of the map entirely).
   */
  const setAgentToolTail = () => {
    if (outOfOrder || !ev.agentId || !ev.toolName) return;
    if (!AGENT_ID_RE.test(ev.agentId)) return;
    const tails = { ...next.agentTool };
    // RE-SIGHT REFRESHES RECENCY, the `noteAgent` discipline restated: delete
    // then set, so insertion order is least-recently-ACTIVE first and the slice
    // below sheds that end rather than the longest-running agent's tail.
    delete tails[ev.agentId];
    tails[ev.agentId] = { name: ev.toolName, summary: ev.toolSummary, atMs: nowMs };
    const keys = Object.keys(tails);
    if (keys.length <= MAX_AGENTS_SEEN) {
      next.agentTool = tails;
      return;
    }
    next.agentTool = Object.fromEntries(
      keys.slice(keys.length - MAX_AGENTS_SEEN).map((k) => [k, tails[k]!]),
    );
  };
  /**
   * COUNT one subagent tool call — the per-agent sibling of the `toolRing`
   * append, and called from exactly one place for exactly that reason.
   *
   * NOT CALLED BESIDE `setAgentToolTail` ABOVE, which is where it would
   * naturally go and where it would be wrong: that helper runs from `PreToolUse`
   * AND both `PostToolUse` variants, and overwriting a tail twice is idempotent
   * while incrementing a counter twice is not. The main-loop ring measured
   * exactly this — +14 for a run of 7 calls — and its separate, `PreToolUse`-
   * only branch is what fixed it. This is that branch, keyed by agent instead
   * of by session.
   *
   * WHAT THAT DEDUPES AND WHAT IT DOES NOT, said exactly, because "the branch IS
   * the dedupe" reads as more than it is. The branch dedupes PRE AGAINST POST —
   * one call, three possible events, one increment. It does NOT dedupe a
   * RE-DELIVERED `PreToolUse` carrying a `tool_use_id` already counted: the gate
   * below is on the id's PRESENCE, not on its identity, so a redelivery
   * increments a second time (confirmed at the ingress). That is the same trade
   * `toolRing` states and declined for the same reason — dedupe by identity
   * means keeping a set of ids per agent, unbounded on a session's busiest
   * axis, to correct an over-count on a number documented as a lower bound.
   * The chip's tooltip says "at least N" and that clause covers the loss in the
   * other direction (a shed POST); this is the one way the number can be too
   * HIGH, and it is why the field's doc says so too.
   *
   * GATED ON `toolUseId` like the ring and the arm set: an event with no tool id
   * is not a tool call this server can account for.
   *
   * AND ON `toolName`, which the ring does NOT require and this map must — the
   * two gates are set by what the row draws, not by symmetry. The ring's number
   * stands alone on the loop's own row; this one stands beside a tail that
   * `setAgentToolTail` refuses to write without a `tool_name`. Counting a
   * name-less `PreToolUse` therefore raised `n` on a row that had no other
   * evidence of the call at all, which is a chip claiming work no cell beside it
   * can corroborate. The field is optional to this server by construction (the
   * sender may cap or drop it), so the honest reading of an event without it is
   * "something happened that this server cannot describe" — and an undercount is
   * this counter's declared failure direction anyway.
   *
   * NOT GATED ON `outOfOrder`, like the ring and unlike the tail: a straggler
   * `PreToolUse` is a call that really happened, and this is a count of calls
   * rather than a claim about the latest one.
   *
   * THE LRU REFRESH READS BEFORE IT DELETES. `setAgentToolTail` and `noteAgent`
   * both refresh recency by `delete` then a FRESH object literal, which is
   * correct for a value that is fully re-derived from the event; copying that
   * shape here would reset `n` to 1 on every call and pin the counter at 1
   * forever. The delete is still needed — it is what moves the key to the end of
   * the insertion order the eviction slice sheds from — so the previous entry is
   * read first and the new one is built from it.
   */
  const bumpAgentToolCount = () => {
    if (!ev.agentId || !ev.toolUseId || !ev.toolName) return;
    if (!AGENT_ID_RE.test(ev.agentId)) return;
    const counts = { ...next.agentToolCount };
    const prev = hasKey(counts, ev.agentId) ? counts[ev.agentId]! : null;
    delete counts[ev.agentId];
    // The SENDER's clock, clamped exactly as the main-loop ring's entries are:
    // the ring's only consumer compares it against a transcript stamp written
    // by that same machine. Bounded at `MAX_TOOL_RING`, dropping from the front
    // — a window, not a history — while `n` beside it keeps counting.
    const atMs = Math.min(ev.capturedAtMs ?? nowMs, nowMs + MAX_SIGNAL_SKEW_MS);
    const ring = [...(prev?.ring ?? []), atMs];
    counts[ev.agentId] = {
      n: (prev?.n ?? 0) + 1,
      // The RECEIVE clock, like `AgentToolTail.atMs`: its only reader is the
      // read-side age-out, which compares it against this server's `nowMs`.
      lastAtMs: nowMs,
      // THIS ENTRY'S OWN BIRTH, receive clock, stamped once and carried. `prev`
      // is null both for a genuinely new agent AND for one that was evicted at
      // `MAX_AGENTS_SEEN` and is being sighted again — which is the case that
      // matters: the new entry's ring starts empty, and only this field can tell
      // `agentToolsSinceAnchor` that the session's much older
      // `proseRingSinceMs` does not vouch for it.
      bornMs: prev?.bornMs ?? nowMs,
      ring: ring.length > MAX_TOOL_RING ? ring.slice(ring.length - MAX_TOOL_RING) : ring,
    };
    const keys = Object.keys(counts);
    if (keys.length <= MAX_AGENTS_SEEN) {
      next.agentToolCount = counts;
      return;
    }
    next.agentToolCount = Object.fromEntries(
      keys.slice(keys.length - MAX_AGENTS_SEEN).map((k) => [k, counts[k]!]),
    );
  };
  /** A finished turn has no current tool call. See `UserPromptSubmit`/`Stop`. */
  const clearToolTail = () => {
    if (outOfOrder) return;
    next.lastToolName = null;
    next.lastToolSummary = null;
  };
  /**
   * END THE TURN — drop the anchor `toolsThisTurn` counts from.
   *
   * PAIRED WITH `clearToolTail()`, and for the same reason it exists: a stale
   * anchor reads exactly like a live one. The anchor moves only on an APPLIED
   * `UserPromptSubmit`, and that POST is a backgrounded `curl --max-time 1` to
   * a dashboard this script's own banner says is often asleep — so "the next
   * prompt will fix it" is not a guarantee, it is a hope.
   *
   * WITHOUT THIS THE COUNT INFLATES SILENTLY AND WITHOUT BOUND. Review measured
   * it: turn one makes 5 calls, its `Stop` lands, turn two's prompt POST is
   * lost, turn two makes 2 — and the row draws `Bash · 7 tools`. Same shape when
   * the prompt merely loses the race to its own turn's first tool
   * (`outOfOrder`, so the anchor does not move), and again after a
   * `Reaped` → `SessionStart` revival, which restores a record without ever
   * passing through a prompt. The inflation persists for the rest of the
   * session and saturates at `64+`.
   *
   * That is a CONFIDENT OVERCOUNT, which is the one thing this field's contract
   * refuses: it may be a lower bound, and it may say `null`, but it may not
   * make something up. Clearing here converts every one of those cases to the
   * honest `null` — the row falls back to its input summary, exactly as it does
   * after a restart.
   */
  const endTurn = () => {
    next.turnStartMs = null;
  };

  /**
   * Record that this session really did launch the subagent an event names.
   *
   * The discriminator PR 8's finish-marking needs (plan: ignore a
   * `SubagentStop` whose `agent_id` was never seen on a `PreToolUse`). The
   * empty-`agent_type` filter catches the internal summariser that is KNOWN to
   * trail every `Stop`; this catches the general shape of it — any agent this
   * server never watched do any work — so a future internal agent that arrives
   * with a type filled in cannot write a finish for an id nothing else refers
   * to. `PostToolUse` counts too: the id is proof either way, and requiring the
   * arm half would lose the agents whose `PreToolUse` was the one event that
   * raced or got shed.
   */
  const noteAgent = () => {
    if (outOfOrder || !ev.agentId) return;
    // The same vocabulary gate `subagentFinish` applies, applied a step
    // earlier: this map is the ONLY thing standing between the wire and an
    // `agent_types` row, so a key that could never be a real agent id has no
    // business being remembered as one. It also means the map cannot hold
    // `constructor` or `toString` at all, which is belt to `hasKey`s braces.
    if (!AGENT_ID_RE.test(ev.agentId)) return;
    const seen = { ...next.agentSeen };
    // RE-SIGHT REFRESHES RECENCY: delete then set, so insertion order is
    // least-recently-ACTIVE first and the slice below sheds that end. The old
    // early-return kept first-seen order instead, which evicted the
    // longest-RUNNING agent — precisely the one whose `SubagentStop` is still
    // to come, and whose finish the eviction would then throw away.
    delete seen[ev.agentId];
    seen[ev.agentId] = nowMs;
    const keys = Object.keys(seen);
    if (keys.length <= MAX_AGENTS_SEEN) {
      next.agentSeen = seen;
      return;
    }
    next.agentSeen = Object.fromEntries(
      keys.slice(keys.length - MAX_AGENTS_SEEN).map((k) => [k, seen[k]!]),
    );
  };

  switch (ev.event) {
    case "SessionStart":
      // Existence only. A brand-new record already starts told-idle below.
      if (next.toldState === null) told("idle");
      if (ev.source === "compact" && !outOfOrder) next.compactionPending = false;
      break;
    case "UserPromptSubmit":
      // The set clear is a claim about the TURN ("everything outstanding is
      // stale now"), so unlike a single tool's arm it follows the ordering rule.
      if (!outOfOrder) next.inTool = {};
      // ...and so is the tool tail: a new turn has no current tool call, and a
      // row that still said `Bash: bun test` under a fresh prompt would be
      // describing the previous turn.
      clearToolTail();
      // THE TURN ANCHOR, and this is the only place it moves. It follows the
      // ordering rule for the same reason the set clear does — a late-arriving
      // prompt event must not re-anchor a turn that has already moved on.
      //
      // CLAMPED EXACTLY AS RING ENTRIES ARE, which is the point of the field:
      // both sides of `atMs >= anchorMs` then live in the same clamped
      // sender-clock space, so the count is exact rather than a cross-clock
      // guess. (`sinceMs`, which this replaced, is the server's receive clock —
      // see `turnStartMs` on the state type for what that cost.)
      //
      // NO `?? nowMs` FALLBACK, unlike the ring's append. `perl` is invoked per
      // hook and can fail per hook, so the absence of a stamp is per EVENT, not
      // per host — and an anchor that quietly falls back to the server's clock
      // while the ring stays on the sender's is the cross-clock comparison this
      // whole field was rebuilt to remove. Review measured it: prompt unstamped
      // (anchor = receive time), tools stamped by a sender 25 s behind, every
      // entry sorting below the anchor, `0 tools` on a turn that made two.
      // Unstamped prompt => no anchor => `null`, and the row keeps its summary.
      if (!outOfOrder)
        next.turnStartMs =
          ev.capturedAtMs === undefined || ev.capturedAtMs === null
            ? null
            : Math.min(ev.capturedAtMs, nowMs + MAX_SIGNAL_SKEW_MS);
      told("working");
      clearAttention();
      break;
    case "PreToolUse":
      told("working");
      clearAttention(true);
      noteAgent();
      setToolTail();
      setAgentToolTail();
      // ...and the per-agent COUNT, here and only here — see the helper for why
      // it is not a line inside `setAgentToolTail`, which runs from `PostToolUse`
      // too.
      bumpAgentToolCount();
      // UNCONDITIONAL, watermark or no watermark: see the doc comment.
      if (!ev.agentId && ev.toolUseId && Object.keys(next.inTool).length < MAX_IN_TOOL) {
        next.inTool = { ...next.inTool, [ev.toolUseId]: nowMs };
      }
      // The `toolsSince` ring, appended HERE AND ONLY HERE — see `toolRing`.
      // This branch IS the dedupe against the Pre/Post pair the tool tail is
      // written from twice: appending beside that tail counted +14 for a run of
      // 7 calls. `!ev.agentId` is the same subagent guard `setToolTail` applies
      // two lines up.
      //
      // Gated on `ev.toolUseId` the way `next.inTool` is — an event with no
      // tool id is not a tool call this server can account for. NOT the same
      // population past that: the arm set above is capacity-gated at
      // `MAX_IN_TOOL` and this append is not, so beyond 64 concurrent arms the
      // ring keeps counting calls the set has stopped tracking. That is the
      // right split — the set is "what is outstanding", the ring is "what
      // happened".
      //
      // Deliberately NOT gated on `outOfOrder`. The ring is a multiset of
      // instants, not a claim about the latest thing, so a straggler
      // `PreToolUse` is a call that really happened and belongs in the count —
      // the same argument that makes in-tool membership ungated, and here it is
      // stronger, since the entry carries its own instant and is compared
      // against the sentence rather than against the ring's own order.
      if (!ev.agentId && ev.toolUseId) {
        const atMs = Math.min(ev.capturedAtMs ?? nowMs, nowMs + MAX_SIGNAL_SKEW_MS);
        // Drop from the FRONT at the cap: the count saturates at
        // `MAX_TOOL_RING` either way, and keeping the most recently ARRIVED
        // entries is what lets the ring stay right about a fresher sentence
        // after a long silent burst. Arrival order, not timestamp order — an
        // out-of-order straggler can evict an entry newer than itself, which
        // costs one from the count and never adds one. Undercount only, on a
        // number that is already a lower bound.
        const ring = [...next.toolRing, atMs];
        next.toolRing = ring.length > MAX_TOOL_RING ? ring.slice(ring.length - MAX_TOOL_RING) : ring;
      }
      break;
    case "PostToolUse":
    case "PostToolUseFailure":
      told("working");
      clearAttention(true);
      noteAgent();
      setToolTail();
      setAgentToolTail();
      // Also unconditional, and idempotent by construction — the key is the
      // tool's own id, so a duplicate or reordered clear removes the same arm.
      if (!ev.agentId && ev.toolUseId && hasKey(next.inTool, ev.toolUseId)) {
        const { [ev.toolUseId]: _drop, ...rest } = next.inTool;
        next.inTool = rest;
      }
      break;
    case "Stop":
      if (!outOfOrder) {
        next.inTool = {};
        next.compactionPending = false;
        next.toldTerminalWmMs = wm;
      }
      clearToolTail();
      // THE RULE, SAID EXACTLY: a `Stop` ends the turn it belongs to, and a
      // `Stop` belongs to this turn when it is stamped at-or-after this turn's
      // anchor. Both halves are load-bearing and both were got wrong once:
      //
      //  - unguarded (the first draft) let a STALE `Stop` — a re-delivery, or a
      //    turn-N `Stop` that lost the race to turn N+1's prompt — drop the
      //    anchor of a turn that had already legitimately started, leaving a
      //    tool tail with no count for the rest of a live turn.
      //  - `!outOfOrder` alone (the second) made the turn-end hostage to the
      //    watermark. One event carrying a clock a few seconds ahead of its
      //    siblings parks `toldWatermarkMs` past them and every later event is
      //    out of order, including the turn's real `Stop` AND the next prompt —
      //    so the anchor stayed on the previous turn and the ring counted
      //    straight across the boundary. Measured at 4 for a turn of 2,
      //    saturating at `64+`, which is the confident overcount `endTurn`
      //    exists to prevent.
      //
      // THIS CLAUSE STAYS, AND ITS CASE IS NARROWER THAN IT WAS. `boundApplies`
      // at the top of this function now refuses a watermark parked more than
      // `MAX_SIGNAL_SKEW_MS` past this server's clock, so a jumped clock no
      // longer strands anything. What is left for this clause is every ordering
      // case that bound does not touch, because the watermark there is honest:
      // a sender running BEHIND, a genuine re-delivery, a straggler that raced
      // the turn's `Stop`, and the within-allowance skew above. Those are the
      // first failure, which this clause has always been the answer to.
      //
      // Comparing against the anchor answers the question the ordering rule was
      // only approximating. `outOfOrder` still governs everything else in this
      // case: this is a claim about which TURN the event belongs to, not about
      // whether the event may move the told state.
      if (!outOfOrder || (wm !== null && next.turnStartMs !== null && wm >= next.turnStartMs))
        endTurn();
      told("idle");
      clearAttention();
      break;
    case "SubagentStop":
      // A pulse, nothing more: it carries `agentId` by construction, and the
      // subagent rule is that such an event never touches the set. The parent's
      // own told state is whatever its own events last said.
      if (next.toldState === null) told("working");
      // The agent has returned, so the question this entry existed to answer
      // has been answered (see `subagentFinish`, which the endpoint calls with
      // the PREVIOUS state, before this removal). Dropping it here is what
      // keeps the map the size of the running set rather than of the session's
      // whole history.
      // UNCONDITIONAL, watermark or no watermark — the same argument
      // `PostToolUse` disarming makes. The removal is keyed on the agent id
      // the event carries about ITSELF, so it is idempotent and cannot touch a
      // sibling: applying it out of order removes exactly the entry that would
      // have been removed in order. Gating it on the watermark leaked an entry
      // every time a `SubagentStop` lost the race to a straggler from the
      // parent turn, and the map that leaks is the one whose LRU then evicts a
      // live agent.
      if (ev.agentId && hasKey(next.agentSeen, ev.agentId)) {
        const { [ev.agentId]: _done, ...rest } = next.agentSeen;
        next.agentSeen = rest;
      }
      // The agent's tool tail goes with it — a finished agent is not "on" a
      // tool. DELIBERATELY OUTSIDE the `agentSeen` guard above rather than
      // nested in it: the two maps' LRUs diverge (`noteAgent` refreshes on
      // every agent-bearing event, `setAgentToolTail` only on the ones carrying
      // a `tool_name`), so an entry can be in one and not the other — and a
      // RE-DELIVERED `SubagentStop` finds no `agentSeen` key the second time
      // at all. Nested, either case would leak a finished agent's tail onto the
      // panel until the 30-minute read-time age-out cleared it.
      if (ev.agentId && hasKey(next.agentTool, ev.agentId)) {
        const { [ev.agentId]: _tail, ...restTails } = next.agentTool;
        next.agentTool = restTails;
      }
      // AND `agentToolCount` DOES NOT GO WITH IT. The omission is the decision,
      // so it is stated here rather than left to be inferred from the absence
      // of three lines: the tail is a claim about the present and a returned
      // agent is not on a tool, but the count is a claim about a stretch of
      // work that has just ENDED, and the panel keeps drawing that agent as a
      // `done` row for the whole just-finished window. Copying the removal
      // above would blank the count on most of a landed fan-out — the rows a
      // reader is looking at precisely then. See the field's own comment for
      // the only two things that do remove an entry.
      break;
    case "SessionEnd":
      if (!outOfOrder) {
        next.inTool = {};
        clearToolTail();
        // NOT unconditionally, which the first draft of this line was. A
        // `resume` really is the end of whatever turn this record was carrying
        // — it immediately precedes a `SessionStart{source:resume}` that reuses
        // the id, and a prompt follows — so it belongs here. But
        // `bypass_permissions_disabled` is documented one file over as "a mode
        // change, not an exit", and the session goes on making tool calls in
        // the SAME turn: ending the turn there was measured leaving a working
        // row with a permanent null count until its next prompt. An unknown
        // reason is treated as the mode change rather than the exit, since that
        // is the reading that only costs a stale anchor if it is wrong, and
        // `Stop` or the next prompt will end the turn anyway.
        if (ev.reason && (SESSION_END_GONE_REASONS.has(ev.reason) || ev.reason === "resume"))
          endTurn();
        if (ev.reason && SESSION_END_GONE_REASONS.has(ev.reason)) {
          next.toldGoneAtMs = nowMs;
          next.toldTerminalWmMs = wm;
          told("idle");
        }
        // A NON-gone reason (`resume`, `bypass_permissions_disabled`, an
        // unknown one) is an existence upsert and nothing else — see the doc
        // comment on why it must not bootstrap a told `idle`.
      }
      break;
    case "Reaped":
      // THE REAPER'S `gone` (PR 7). Deliberately the same three lines as a
      // gone-reason `SessionEnd`, because it is the same claim from a different
      // witness: this session's process no longer exists. Sharing the branch's
      // shape is what makes it inherit the ordering rule (a straggler pulse is
      // refused against the tombstone above), the terminal watermark (a
      // `PostToolUse` stamped before the reap cannot undo it) and the
      // resurrection rule (a `SessionStart`/`UserPromptSubmit` stamped AFTER it
      // revives the record) rather than re-deriving all three.
      //
      // The reaper is not a witness to what the session was DOING, only that it
      // has stopped, so `told("idle")` here is about the row being tombstoned
      // out of the payload — the same thing `SessionEnd` means by it.
      if (!outOfOrder) {
        next.inTool = {};
        // ...and the turn, which is why this matters beyond tidiness: a
        // `Reaped` record REVIVES on a later `SessionStart`, a path that never
        // passes through `UserPromptSubmit`, so an anchor left here is one the
        // revived session's first turn would be counted against.
        endTurn();
        next.toldGoneAtMs = nowMs;
        next.toldTerminalWmMs = wm;
        told("idle");
      }
      break;
    case "PreCompact":
      // The chip, and only the chip. A compacting session is the busiest thing
      // on the panel; claiming it idle is the one reading that cannot be right.
      if (!outOfOrder) next.compactionPending = true;
      break;
    case "PostCompact":
      if (!outOfOrder) next.compactionPending = false;
      break;
  }

  // `state`/`sinceMs` are recomputed by `liveState` on the very next fold, but
  // an event ingress is also the moment a notification fires, so they are
  // brought into agreement here rather than one poll later.
  //
  // `stale` is still reported for an out-of-order event even though its in-tool
  // membership was applied: the word describes the ORDERING verdict, which is
  // what a caller inspecting `transition` is asking about.
  return { next: settleToldState(next, nowMs), outcome: outOfOrder ? "stale" : "applied" };
}

/**
 * Bring `state`/`sinceMs` into agreement with the told verdict.
 *
 * Told-idle is dated to the instant it was TOLD, not backdated by the working
 * window the way an inferred idle is: the CLI said the turn ended, so there is
 * nothing to estimate. That is also what changes the "probably finished" hint's
 * arithmetic — see `FINISHED_HINT_MIN_WORK_MS`.
 *
 * A TOMBSTONED record never carries a hint. `SessionEnd{clear|logout|
 * prompt_input_exit|other}` routes through the same told `idle` as a `Stop`, so
 * without this a `/clear`, a logout or a SIGHUP'd terminal would push "probably
 * finished" about a session that was killed — and the row it refers to leaves
 * the payload in the same fold, so the push points at nothing. A finish is
 * something a turn does; an exit is not one.
 */
function settleToldState(s: LiveSessionState, nowMs: number): LiveSessionState {
  if (s.toldState === null) return s;
  const state: LiveSessionState["state"] =
    s.needsAttentionAtMs !== null ? "needs-attention" : s.toldState;
  const sinceMs =
    state === "needs-attention"
      ? (s.needsAttentionAtMs ?? nowMs)
      : s.state === state
        ? s.sinceMs
        : (s.toldAtMs ?? nowMs);
  return {
    ...s,
    state,
    sinceMs,
    finishedHintUntilMs: isGone(s) ? null : finishedHintFor(s, state, sinceMs),
  };
}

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
/**
 * One subagent's tool tail: the tool it was last seen on, the one-line summary
 * of what it was given, and when that was observed (server clock, for the
 * read-side age-out).
 */
export interface AgentToolTail {
  name: string;
  summary: string | null;
  atMs: number;
}

/**
 * One subagent's TOOL COUNT: how many of its calls this server has observed
 * since it first heard from that agent, when the last of them arrived (server
 * clock, for the read-side age-out), and the sender-clock instants behind them.
 *
 * THE DENOMINATOR IS THE ENTRY'S OWN EXISTENCE and nothing else. There is no
 * anchor to compare against and deliberately so: an agent has no
 * `UserPromptSubmit` of its own, so the only honest window is "since this
 * server first saw this agent do anything", and the entry IS that window. No
 * entry means the count is UNKNOWN — never a zero — which is the same
 * nullability guard `toolsThisTurn` states at length, applied to a map instead
 * of to a field. The tempting alternative (compare the agent's `startedAt` from
 * its transcript against `proseRingSinceMs`) is a cross-clock comparison
 * between the sending machine's write and this server's receipt: exactly the
 * bug this repo already shipped once and `toolsThisTurn` documents.
 *
 *  - `n` DOES NOT SATURATE. It is the number a row draws, and unlike the
 *    main-loop ring nothing bounds the quantity it is counting — the bound that
 *    protects this map is `MAX_AGENTS_SEEN`, on the ingress's own axis (how
 *    many agents one session can make this server remember), not on how busy
 *    one of them was. So an agent that made 200 calls reads `200 tools` while
 *    the loop's own counter still reads `64+`: two different structures, and
 *    the chips' tooltips say which.
 *  - `lastAtMs` is the RECEIVE clock (`nowMs`), like `AgentToolTail.atMs`, for
 *    the same reason: its only consumer is the read-side age-out, which
 *    compares it against this server's own `nowMs`.
 *  - `bornMs` is the RECEIVE clock too, stamped ONCE at first sighting and
 *    carried through every later bump — THIS ENTRY'S OWN "since when have I been
 *    watching". It exists because `proseRingSinceMs` is keyed by SESSION and
 *    cannot see a per-entry rebirth: the eviction below (`MAX_AGENTS_SEEN`)
 *    deletes an agent's entry, and a later call from the same agent re-creates
 *    it with an EMPTY ring while the session-level field still dates from
 *    process start. Without this, a sentence written before the eviction is
 *    trivially "inside the session's window" and scores 1 against the fresh ring
 *    — a confident undercount on an agent that has made forty calls, on exactly
 *    the busy session where eviction happens at all. Read by
 *    `agentToolsSinceAnchor`, which takes the LATER of the two starts. It is
 *    mirrored-out with the rest of the entry (the whole `agentToolCount` map is
 *    stripped in `forMirror`), so a restart cannot resurrect a stale birth.
 *  - `ring` is the sender's clock (`capturedAt`, clamped), like `toolRing`, and
 *    bounded at `MAX_TOOL_RING` for the same reason: its consumer (PR 4's
 *    sentence tooltip) compares it against a transcript stamp written by the
 *    sending machine. It has NO consumer yet and is filled from this PR only so
 *    the tooltip is warm on the day the sentence lands. Its bound cannot reach
 *    `n`, which is why the two are separate fields rather than `ring.length`.
 *
 *    ITS STAMPS ARE NOT SORTED, exactly as `toolRing`'s are not, and the day
 *    something reads them is the day that matters. Entries are appended in
 *    ARRIVAL order and dropped from the FRONT at the cap, while the value
 *    stored is the SENDER's instant — so a straggler `PreToolUse` (counted
 *    deliberately: see the bump helper) parks an OLD stamp at the END of the
 *    array, and eviction at the cap can shed an entry newer than the one that
 *    caused it. A consumer must therefore filter or `Math.max` rather than
 *    assume `ring[ring.length - 1]` is the latest or that a scan can stop
 *    early; `ring[0]` is the oldest ARRIVAL, not the oldest instant. The error
 *    is one-directional on a count — it can only drop an entry, never invent
 *    one — which is why the arrangement is kept rather than sorted on write.
 */
export interface AgentToolCount {
  n: number;
  lastAtMs: number;
  bornMs: number;
  ring: number[];
}

export interface LiveSessionState {
  state: "needs-attention" | "working" | "idle";
  /** Server-clock ms at which `state` last CHANGED (backdated on expiry). */
  sinceMs: number;
  /**
   * TOLD state (live-agents v2, PR 6): what the CLI's hook events SAID, or null
   * when this record has never received one.
   *
   * Null is what makes armedness PER RECORD rather than per host, which is the
   * whole reason a session that was already open when the hooks were pasted
   * keeps working: the paste arms future events, and a session that never emits
   * one keeps the inference machinery plus a visible `inferred` marker. A
   * host-level flag would strand every record that predates the paste as
   * permanently idle. (PR 0h Correction 4 measured that hooks HOT-RELOAD into
   * running sessions, so that population is smaller than feared — but "smaller"
   * is not "empty", and a host with no hooks at all still has to work.)
   */
  toldState: "working" | "idle" | null;
  /** Server-clock ms when `toldState` was last SET (not merely re-affirmed). */
  toldAtMs: number | null;
  /** Server-clock ms of the most recent hook event of any kind. */
  toldPulseAtMs: number | null;
  /**
   * Outstanding tool calls, `toolUseId` → server-clock ms it was armed.
   *
   * A SET, not a boolean, on measured evidence: the mac pro probe caught a
   * 3-way parallel `Bash` burst emitting three `PreToolUse` before any
   * `PostToolUse`, so a boolean would be cleared by the first sibling to finish.
   * While it is non-empty the decay is SUSPENDED — this is what holds a session
   * `working` through a 20-minute Bash call that emits nothing at all in the
   * middle. Each entry carries its own age so a lost `PostToolUse` (an ESC
   * interrupt emits nothing — measured on both hosts) cannot pin a session
   * working forever.
   */
  inTool: Record<string, number>;
  /**
   * The sender-side `capturedAt` (ms) of the last APPLIED event, or null.
   *
   * Every POST is fire-and-forget, so a turn's events race; this is what makes
   * a `PostToolUse` that overtakes its `Stop` a discard rather than a
   * resurrection. Server receive order is the tie-break at equal watermarks
   * (there is deliberately no `seq` counter — a per-session counter file is a
   * read-modify-write race under parallel hook processes).
   */
  toldWatermarkMs: number | null;
  /**
   * The `capturedAt` of the last applied TERMINAL event (`Stop`, or a gone
   * `SessionEnd`), or null when the last applied event was not one.
   *
   * The watermark answers "is this event older than what we have"; this answers
   * "is it new enough to overturn an ENDED turn", and the two differ by one
   * millisecond of strictness. Equal watermarks are otherwise accepted (two
   * `PreToolUse` at the identical millisecond were measured), but a
   * `PostToolUse` stamped the same millisecond as the `Stop` it raced — and
   * received after it — is the turn's last tool reporting in, not the turn
   * restarting. Without the stricter test it flipped `idle` back to `working`
   * until the decay caught it ten minutes later.
   */
  toldTerminalWmMs: number | null;
  /**
   * Server-clock ms at which a terminal event TOMBSTONED this session, or null.
   *
   * A tombstone, never a deletion: the record is retained with its watermark so
   * a straggler `PostToolUse` arriving after `SessionEnd` is discarded against
   * it instead of `upsertFromEvent` resurrecting the session. It is hidden from
   * `/api/live` (this is what `gone` means — a removal from the payload, never a
   * rendered `state` value) and aged out on a SHORT TTL. A `SessionStart` or
   * `UserPromptSubmit` with a NEWER watermark revives it, because Claude Code
   * reuses the session id on `--resume` and a tombstone must not brick that.
   */
  toldGoneAtMs: number | null;
  /**
   * True when this session's `working` was ended by the DECAY rather than by a
   * told `Stop` — i.e. every event of the turn's end was lost. The panel labels
   * it, because the honest statement is "we inferred this", not "the CLI said
   * so". Cleared by the next told transition.
   */
  inferred: boolean;
  /**
   * `PreCompact` fired and nothing has closed it out yet. Cleared by
   * `PostCompact`, by `SessionStart{source:compact}`, or by the next `Stop` —
   * belt and braces, because `PostCompact` fired on the mini's probe and not on
   * the mac pro's.
   */
  compactionPending: boolean;
  /**
   * The tool this session's MAIN LOOP last started or finished, and a one-line
   * summary of what it was given (`Bash` / `bun test`) — PR 8's tool tail, or
   * null when the current turn has none.
   *
   * "What is it doing" is the question the panel could not answer before: a row
   * could say `working 4m` and nothing more, and the difference between a
   * 4-minute test run and a 4-minute stuck `curl` is the whole reason anyone
   * looks. Cleared on `UserPromptSubmit`, `Stop` and `SessionEnd`, because a
   * finished turn has no current tool and a stale one would be read as a live
   * one.
   */
  lastToolName: string | null;
  /** The capped, sanitized input summary beside `lastToolName`. */
  lastToolSummary: string | null;
  /**
   * Subagent ids this session was seen running a tool call for, → the
   * server-clock ms they were first seen (PR 8).
   *
   * The gate on `SubagentStop` finish-marking: an `agent_id` that never did any
   * work under this session is not an agent this session launched, and filing a
   * `finished_at` for it would write a row into `agent_types` keyed on an id no
   * transcript will ever type. Entries leave on the agent's own `SubagentStop`,
   * so this is the RUNNING set in the steady state, not a history.
   */
  agentSeen: Record<string, number>;
  /**
   * The tool each RUNNING SUBAGENT of this session was last seen on, by agent
   * id — the per-agent sibling of `lastToolName`/`lastToolSummary`.
   *
   * Written from exactly the events `setToolTail` refuses. A subagent's tool
   * hooks carry the PARENT's `session_id` (measured on both hosts), which is
   * why the main-loop tail must drop them; but they carry the agent's own
   * `agent_id` too, so the information is not lost, only mis-keyed. Keying it
   * by agent is what lets a nested panel say what each delegated agent is
   * doing instead of leaving a fan-out of six rows narrating nothing.
   *
   * Entries leave on the agent's own `SubagentStop`, and stale ones are aged
   * out ON READ by `liveAgentTools` — see there for why the ageing is not done
   * on write. Bounded by `MAX_AGENTS_SEEN`, least-recently-active evicted
   * first, exactly like `agentSeen`; the two maps' LRUs are NOT in lockstep,
   * since `agentSeen` refreshes on every agent-bearing event and this one only
   * on the events that carry a `tool_name`.
   */
  agentTool: Record<string, AgentToolTail>;
  /**
   * How many tool calls each SUBAGENT of this session has been observed making,
   * by agent id — the per-agent answer to the question `toolsThisTurn` answers
   * for the loop (live-row v3 PR 2).
   *
   * ITS LIFECYCLE IS NOT `agentTool`'S, and the difference is the whole point.
   * That map is a claim about the PRESENT ("this agent is on Grep"), so a
   * `SubagentStop` must clear it — a returned agent is not on a tool. This one
   * is a claim about a stretch of work that a `SubagentStop` ENDS rather than
   * invalidates, and the panel keeps drawing a returned agent as a `done` row
   * for the whole just-finished window. Clearing it there would blank the count
   * on most of a finished fan-out, which is precisely the rows a reader is
   * looking at when the fan-out lands.
   *
   * SO ITS ONLY REMOVALS ARE THE TWO THAT ARE NOT ABOUT THE AGENT FINISHING:
   * the read-side age-out (`liveAgentToolCounts`, `IN_TOOL_MAX_AGE_MS`, which
   * FILTERS A COPY and leaves the stored entry alone) and `MAX_AGENTS_SEEN`
   * eviction. The eviction is destructive and is the one wrongness this
   * structure can produce: an evicted agent that is then sighted again restarts
   * at `n = 1`, a confident wrong number rather than a null. The chip's tooltip
   * says so ("at least N; the dashboard tracks 32 agents per session and this
   * one may have been re-sighted"), and the age-out is a filter rather than a
   * delete precisely so a quiet-then-loud agent does not take that path too.
   *
   * INCREMENTED FROM `PreToolUse` ONLY, like `toolRing` and for the identical
   * measured reason: the tool tail beside it is written from Pre AND both Post
   * variants, and counting there scored +14 for a run of 7 calls. That is a
   * dedupe of PRE AGAINST POST and nothing more — a RE-DELIVERED `PreToolUse`
   * with a `tool_use_id` already counted increments again, exactly as
   * `toolRing` documents for itself, because the gate is on the id's presence
   * rather than on its identity. So the number is a lower bound in the usual
   * direction (a shed POST loses a call) and can be too HIGH in that one.
   * Dedupe by identity was priced and declined in both places: a per-agent set
   * of ids, unbounded on a session's busiest axis, to fix a miscount on a
   * counter nothing reads as exact.
   */
  agentToolCount: Record<string, AgentToolCount>;
  /**
   * Sender-clock instants of this session's MAIN-LOOP tool calls, oldest first,
   * capped at `MAX_TOOL_RING` — the evidence behind `toolsSince` on `/api/live`.
   *
   * The question it answers is the one the tool tail cannot: the main-loop row
   * narrates what the model last SAID, and a sentence twenty tool calls old
   * reads exactly like a sentence said a second ago. Counting the calls made
   * at-or-after that sentence is what tells those two apart.
   *
   * THREE properties, each load-bearing and each measured:
   *
   *  1. APPENDED FROM `PreToolUse` ONLY. The tool tail is written from
   *     `PreToolUse` and both `PostToolUse` variants, and is idempotent under
   *     that (it overwrites); a ring is not — see the append site for the
   *     double-count that measured. The branch IS the dedupe — dedupe against
   *     Pre/Post, not against a RE-DELIVERED `PreToolUse` for the same
   *     `tool_use_id`. That was priced and declined: entries would have to
   *     become `{toolUseId, atMs}` and dedupe on the id, for a miscount nothing
   *     has been observed producing on a counter that is already a lower bound.
   *  2. MAIN LOOP ONLY, the `setToolTail` guard restated and for the same
   *     measured reason: a subagent's tool hooks carry the PARENT's
   *     `session_id`, so without the `agentId` test a delegating session's
   *     count would take its finders' `Read` calls as the loop's own — which is
   *     precisely backwards, since the counter exists to say the LOOP has been
   *     busy since it last spoke.
   *  3. THE SENDER'S CLOCK, clamped exactly as `subagentFinish` clamps its
   *     `capturedAt`. The comparison downstream is against a transcript
   *     timestamp, which is that same sender's clock — so holding the server's
   *     receive time here would compare two different machines' clocks and
   *     count the sync lag as work. A `capturedAt`-less event falls back to the
   *     receipt clock, the same trade `subagentFinish` makes.
   *
   * NOT CLEARED BY TURN BOUNDARIES, unlike the tool tail. Entries older than
   * the sentence are already ignored by the comparison, so clearing buys
   * nothing and loses the calls made between the last sentence and the turn's
   * end — the exact interval a reader is asking about.
   *
   * STRIPPED FROM THE MIRROR and not restored (see `mirror()`/`parseDerived` in
   * heartbeat.ts): this is liveness, not history. `proseRingSinceMs` is what
   * keeps the resulting cold ring from being read as a truthful zero.
   */
  toolRing: number[];
  /**
   * When the CURRENT TURN began, in the SENDER's clock — the anchor behind
   * `toolsThisTurn`, and a different quantity from `sinceMs` beside it.
   *
   * IT IS NOT `sinceMs`, AND THE FIRST VERSION OF THIS FEATURE USED `sinceMs`
   * AND WAS WRONG THREE WAYS. That field is a STATE-transition stamp on the
   * SERVER's clock (`told()` sets `toldAtMs = nowMs`), so anchoring a count of
   * ring entries to it meant:
   *
   *  - comparing two different clocks with no allowance. Measured on a branch
   *    server: a sender 25 s behind reported `0 tools` on a turn that had really
   *    made ten — the false idle-blocked reading this counter exists to avoid —
   *    and a sender 25 s ahead leaked the previous turn's calls into the new
   *    one's count.
   *  - a permission prompt re-anchoring mid-turn (`needs-attention` is a state),
   *    so every blocked row read `0 tools` by construction.
   *  - a decay to idle doing the same, on exactly the rows whose tail is kept
   *    for diagnosis.
   *
   * This anchor is set ONLY by `UserPromptSubmit`, which is the event that
   * actually starts a turn, and takes the SENDER's `capturedAt` clamped exactly
   * as ring entries are — so the comparison that produces the number
   * (`atMs >= anchorMs`) is same-clock and exact.
   *
   * NULL until a prompt has been seen, and null after a restart: it is stripped
   * from the mirror alongside the ring, since an anchor whose ring did not
   * survive vouches for nothing. Both nulls render the same way — no count, and
   * the tool tail falls back to its input summary.
   */
  turnStartMs: number | null;
  /**
   * SERVER-clock ms from which `toolRing` has actually been observing, set on
   * record creation and re-dated to the load's clock on every mirror restore.
   *
   * The cold-ring guard, and it exists because the two halves of the main-loop
   * row survive a restart DIFFERENTLY: the tool tail is restored from the mirror
   * and the ring is not. Without this, a working delegating session with twenty
   * calls behind its last sentence would score `toolsSince: 0` for the first
   * minutes after every `make restart` — and a zero is not a neutral answer
   * downstream, it is what will route the row to the "waiting on N" reading. A
   * false claim of idle-blocked on a session that is in fact busy is the one
   * failure this counter must never produce, since being trusted about that is
   * the entire point of it. `toolsSinceAnchor` therefore requires a sentence to
   * be a full `MAX_SIGNAL_SKEW_MS` INSIDE this window before it will count at
   * all: erring toward `null` is free, and erring toward `0` is the failure.
   *
   * Re-dating on load is therefore CORRECTNESS, not tidiness: a restored
   * `proseRingSinceMs` would vouch for a window this process never watched.
   */
  proseRingSinceMs: number;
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
  // `toldPulseAtMs` joined the other two in PR 6, and it is what lets an
  // EVENT-ONLY session fold: such a record has no counters and often no rows
  // yet, so both of the original clocks are null forever and a told-idle row
  // would sit unfolded at the top of the panel for the whole retention bound.
  //
  // Written as a fold rather than a filtered `Math.max(...)` because it runs
  // inside `/api/live`'s per-record scan and inside the store's sort comparator:
  // the array-and-spread form allocated twice per comparison.
  let best = -Infinity;
  if (typeof s.lastAdvancedAtMs === "number" && s.lastAdvancedAtMs > best) best = s.lastAdvancedAtMs;
  if (typeof s.lastSignalAtMs === "number" && s.lastSignalAtMs > best) best = s.lastSignalAtMs;
  if (typeof s.toldPulseAtMs === "number" && s.toldPulseAtMs > best) best = s.toldPulseAtMs;
  return Number.isFinite(best) ? best : null;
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

  // TOLD STATE (live-agents v2, PR 6). On an ARMED record — one that has ever
  // received a hook event — the CLI's word is authoritative and the two
  // extend-only signals above may NO LONGER flip idle -> working. That is the
  // whole point of the rewrite: without it, a told `Stop` on the mac pro is
  // flipped back to `working` at the very next poll by rows still landing from
  // the finished turn, for up to WORKING_WINDOW_MS + REMOTE_SIGNAL_LAG_MS (~4
  // min) — turning the acceptance test's exact server-side idle into a
  // four-minute lie. The signals are DEMOTED, not deleted: they still fold
  // (above), they still feed the agent chips and the burn slice, and here they
  // are the corroboration that holds off the decay.
  //
  // The DECAY is the missed-event backstop. A told `working` whose in-tool set
  // is empty and which nothing has corroborated for TOLD_DECAY_MS becomes idle
  // with the `inferred` marker — the honest reading of "every event that would
  // have ended this turn was lost". While the set is NON-EMPTY the decay is
  // suspended outright, which is what carries a 20-minute Bash call: the CLI
  // emits nothing at all between its `PreToolUse` and its `PostToolUse`, so
  // there is no evidence to decay against and the arm is the evidence.
  let toldState = prev?.toldState ?? null;
  let toldAtMs = prev?.toldAtMs ?? null;
  let inferred = prev?.inferred ?? false;
  /** True only on the fold that DECAYED this record — never on later ones. */
  let decayedNow = false;
  const inTool = prev ? liveArms(prev.inTool, nowMs) : {};
  if (toldState === "working" && !Object.keys(inTool).length) {
    const corroborated = [
      prev?.toldPulseAtMs ?? null,
      toldAtMs,
      lastAdvancedAtMs,
      lastSignalAtMs,
    ].filter((v): v is number => typeof v === "number");
    const freshest = corroborated.length ? Math.max(...corroborated) : null;
    if (freshest === null || nowMs - freshest > TOLD_DECAY_MS) {
      toldState = "idle";
      // Backdated to when the evidence ran out, never to now: a session whose
      // last event was forty minutes ago must not read "idle 0s" at the first
      // fold that notices.
      toldAtMs = freshest === null ? nowMs : freshest + TOLD_DECAY_MS;
      inferred = true;
      decayedNow = true;
    }
  }

  const base: "working" | "idle" =
    toldState !== null ? toldState : counterWorking || signalWorking ? "working" : "idle";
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
    toldState !== null ? toldAtMs : null,
  );

  return {
    state,
    sinceMs,
    lastCounters: counters,
    lastAdvancedAtMs,
    lastSignalAtMs,
    needsAttentionAtMs,
    attentionMessage,
    finishedHintUntilMs: isGone(prev)
      ? null
      : finishedHintFor(prev, state, sinceMs, decayedNow),
    toldState,
    toldAtMs,
    toldPulseAtMs: prev?.toldPulseAtMs ?? null,
    inTool,
    toldWatermarkMs: prev?.toldWatermarkMs ?? null,
    toldTerminalWmMs: prev?.toldTerminalWmMs ?? null,
    toldGoneAtMs: prev?.toldGoneAtMs ?? null,
    inferred,
    compactionPending: prev?.compactionPending ?? false,
    // Told-only, like the two above: nothing a poll can see says which tool a
    // session is on, so these are carried through untouched rather than
    // re-derived. A decay to idle deliberately does NOT clear the tail — the
    // last thing this session was seen doing is exactly the context that makes
    // a decayed row diagnosable ("inferred, last seen on `Bash: ./deploy.sh`").
    lastToolName: prev?.lastToolName ?? null,
    lastToolSummary: prev?.lastToolSummary ?? null,
    agentSeen: prev?.agentSeen ?? {},
    // Carried, not re-derived, and NOT ageing out here: this literal is the
    // whole record, so a field left off it is a field CLEARED. `/api/live`
    // calls `liveState` and persists the result on every poll, so an omission
    // would empty the map every ~10 s and leave every per-agent tail reading
    // null — the failure looks like "the feature does not work" rather than
    // like a bug. The read-side age-out is `liveAgentTools`, at the endpoint.
    agentTool: prev?.agentTool ?? {},
    // The per-agent COUNT, carried on exactly the same terms and for exactly the
    // same reason — this literal is the whole record, `/api/live` persists what
    // it returns on every poll, and a field left off it is a field cleared every
    // ~10 s. Its read-side age-out is `liveAgentToolCounts`, at the endpoint,
    // and unlike the tail's it filters a copy rather than deleting: an entry
    // that is dropped and later re-created restarts at 1.
    agentToolCount: prev?.agentToolCount ?? {},
    // Told-only and carried verbatim, for the reason the line above spells out:
    // this literal IS the record, so an omission here is a CLEAR, and
    // `/api/live` persists what it returns on every poll — a dropped ring would
    // empty itself every ~10 s and the chip would read zero forever.
    toolRing: prev?.toolRing ?? [],
    turnStartMs: prev?.turnStartMs ?? null,
    // A record this fold is seeing for the first time gets `nowMs`: there is no
    // earlier instant this ring could honestly claim to have been watching from.
    proseRingSinceMs: prev?.proseRingSinceMs ?? nowMs,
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
 *
 * `decayed` suppresses it. A told `working` that ran out of corroboration and
 * fell to `idle` by the ten-minute decay is the dashboard admitting it lost the
 * events, and it happens ten minutes AFTER whatever really occurred: pushing
 * "probably finished" off it is a notification that is both a guess and late, on
 * a session that may equally have been killed. The armed hint therefore fires on
 * a told `Stop` — and, on a record no hook has ever reached, on the shipped
 * heartbeat inference, which is a live signal rather than the absence of one.
 */
function finishedHintFor(
  prev: LiveSessionState | null,
  state: LiveSessionState["state"],
  sinceMs: number,
  decayed = false,
): number | null {
  if (prev && prev.state === state) return prev.finishedHintUntilMs;
  if (state !== "idle") return null;
  if (prev?.state !== "working") return null;
  if (decayed) return null;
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
  /**
   * When the TOLD verdict last changed, on an armed record; null on an unarmed
   * one. It replaces every estimate below, because there is nothing to estimate:
   * the CLI said when the turn ended. (A decayed told-idle passes the backdated
   * expiry instant here, so it is honest about that too.)
   */
  toldAtMs: number | null = null,
): number {
  // A REFRESHED stamp re-dates the row even though the state didn't change:
  // the second prompt is the one waiting, and this is the one case where
  // "unchanged state keeps its instant" would show the age of an answered one.
  if (state === "needs-attention" && needsAttentionAtMs !== null) return needsAttentionAtMs;
  if (prev && prev.state === state) return prev.sinceMs;
  if (toldAtMs !== null) return toldAtMs;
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
