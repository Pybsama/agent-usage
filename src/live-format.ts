// Pure numeric/formatting helpers behind the LIVE panel.
//
// They live here rather than inline in `webclient.ts` for one reason: the web
// client has no test file at all (it is DOM-bound end to end), and the panel's
// arithmetic is exactly the part that must not be wrong — a projected share of
// the 5-hour limit, a state age, a context-remaining threshold. Everything in
// here takes numbers and returns numbers or strings, so `test/live-format.test.ts`
// can pin the boundaries the panel renders on.
//
// `format.ts` is the same idea for the retrospective panels; this is its live
// counterpart rather than an addition to it, because these helpers are only
// meaningful next to `livestate.ts`'s vocabulary (state ages, quiet sessions).

import { IDLE_FOLD_MS } from "./livestate";

/**
 * Compact duration for a state age: seconds under a minute, then minutes, then
 * hours, then days.
 *
 * `formatCountdown` can't be reused — it collapses everything under 30s to
 * "now", which is most of a working session's dot.
 */
export function liveDuration(ms: number): string {
  if (!Number.isFinite(ms)) return "—";
  const secs = Math.max(0, Math.round(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/**
 * How long a session has been quiet, or null when nothing has EVER seen it
 * move.
 *
 * Null is not "zero". `lastActiveAtMs` is null for a session this server
 * process has never observed advancing — a cold start, or a mirror-less restart
 * — which is the exact profile of the days-old ghosts the fold exists for (PR 0
 * found 4 of 6 beating sessions were re-rendering ghosts). Reading that as a
 * fresh age is what made those ghosts render "idle 3s" and stay unfolded for
 * the first 30 minutes of every server's life. Callers must render null as
 * indefinite quiet, never as a duration.
 */
export function liveQuietMs(lastActiveAtMs: number | null, nowMs: number): number | null {
  if (lastActiveAtMs === null || !Number.isFinite(lastActiveAtMs)) return null;
  return Math.max(0, nowMs - lastActiveAtMs);
}

/**
 * Whether a session folds into the host's "N idle sessions" line.
 *
 * Mirrors `isFoldedIdle` in livestate.ts (the server applies the same test to
 * decide whether the burn query is worth running), including its fallback for
 * the never-observed case: judged on the session's own wall-clock age, so a
 * brand-new session stays visible and a tab open for days does not.
 */
export function liveFolds(
  state: string,
  quietMs: number | null,
  sessionDurationMs: number | null,
): boolean {
  // `state !== "idle"` is what keeps a needs-attention row out of the fold, and
  // it has to: that row is quiet BECAUSE it is blocked on a human, so folding
  // it on quiet time would collapse the most important row on the panel exactly
  // when it starts to matter. The server decays a forgotten stamp back to
  // `idle` after 30 minutes (`ATTENTION_STALE_MS`), which is where the fold
  // gets it back.
  if (state !== "idle") return false;
  if (quietMs === null) return (sessionDurationMs ?? 0) > IDLE_FOLD_MS;
  return quietMs > IDLE_FOLD_MS;
}

/**
 * The "working 4m" / "idle 2h" label, or a state word alone when the age is
 * not knowable.
 *
 * Two ways it isn't: a `stateSinceIso` that doesn't parse (which rendered
 * "working NaNs"), and a never-observed-moving session, whose `stateSinceIso`
 * is only when this process first laid eyes on it. Both render as bare
 * "quiet" — the honest statement is that the session is not doing anything and
 * nobody here knows for how long.
 */
export function liveStateLabel(
  state: string,
  stateSinceMs: number,
  everActive: boolean,
  nowMs: number,
): string {
  // `needs-attention` is judged FIRST, before the never-observed guard: its
  // instant is the stamp the hook delivered, which is a known server-clock
  // moment whether or not this process ever saw the session's counters move. A
  // session that has been waiting eight minutes must say so — dropping it to
  // "quiet" would hide the one row on the panel that has a person waiting.
  // "waiting", not the state word: the row is waiting for the HUMAN, and
  // "needs-attention 8m" reads like a status code.
  if (state === "needs-attention") {
    return Number.isFinite(stateSinceMs)
      ? `waiting ${liveDuration(nowMs - stateSinceMs)}`
      : "waiting";
  }
  if (!everActive) return "quiet";
  if (!Number.isFinite(stateSinceMs)) return state;
  return `${state} ${liveDuration(nowMs - stateSinceMs)}`;
}

/**
 * Projected share of the 5-hour limit a session's current burn eats before the
 * reset, or null.
 *
 * Gated on the ACCOUNT pace having a `recent` basis — i.e. the account-level
 * window has enough measured burn to project from at all — and on a budget
 * being known. Younger sessions and quiet windows render nothing rather than a
 * projection built on a rate nobody measured.
 */
export function liveProjectedPct(
  burnPerHour: number | null,
  paceBasis: string | null | undefined,
  resetsInSeconds: number | null | undefined,
  costBudgetUSD: number | null | undefined,
): number | null {
  if (burnPerHour === null || paceBasis !== "recent") return null;
  if (!costBudgetUSD || typeof resetsInSeconds !== "number") return null;
  const pct = ((burnPerHour * (resetsInSeconds / 3600)) / costBudgetUSD) * 100;
  return Number.isFinite(pct) ? pct : null;
}

/**
 * Context remaining, ROUNDED — the same number the chip prints.
 *
 * Rounding lives here rather than at the call site so every consumer of the
 * figure sees the value the panel shows. It used to matter more: a warn
 * threshold was compared against the UNROUNDED number while the ROUNDED one was
 * printed, so "15% ctx" rendered with or without the urgent styling depending
 * on which side of 15.5 it fell — two rows claiming the same percentage and
 * disagreeing about whether it was urgent. That threshold is gone (PR 8: the
 * panel is TOLD about compaction by `PreCompact` instead of guessing from a
 * percentage), and this stays a plain rounded percentage.
 */
export function liveContextLeftPct(contextPct: number): number {
  return Math.round(Math.max(0, 100 - contextPct));
}
