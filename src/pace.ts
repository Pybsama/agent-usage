// Burn-rate pacing for a usage-limit window ("will I have enough left?").
//
// The status line answers "how much have I used" (a percentage) and "when does
// it reset" (a countdown). It does NOT answer the question you actually care
// about mid-session: at the rate I'm going, do I run dry before the reset? That
// needs a rate, and two of them are worth knowing:
//
//   * the ALLOWANCE — remaining % spread evenly over the remaining time, i.e.
//     the fastest you can burn from now on and still land exactly at 100%; and
//   * your ACTUAL rate — measured, so it can be compared against the allowance.
//
// The actual rate comes from the dashboard's own measured spend over a recent
// slice of the window (last hour for the 5-hour window, last day for the weekly
// ones), converted into the window's % via the back-extrapolated budget. That
// conversion is the same list-price model `estimateLimit` uses, so it inherits
// the same caveat: the units are self-consistent projections, not Anthropic's
// quota unit. When there isn't enough elapsed window to measure a recent rate,
// the whole-window average stands in — flagged via `basis`, because the two say
// different things (average includes the hours you weren't working).
//
// Everything here is pure: `now` enters only as `remainingSeconds`, so the
// projections are deterministic and directly testable.
//
// Since the projection PR this block also CARRIES a second, richer answer to the
// same question — `projection`, the hour-by-hour model in `projection.ts` — but
// it does not compute it and never lets it touch the fields above. See the
// `Pace.projection` note below for why the straight-line numbers stay put.

import type { Projection } from "./projection";

/** Recent measured consumption over a slice of the window, from the store. */
export interface RecentUsageSlice {
  costUSD: number;
  totalTokens: number;
  /** Length of the measured slice (seconds). */
  seconds: number;
}

export interface PaceInput {
  /** 0–100, measured (status line) or estimated (Fable). */
  usedPercentage: number;
  /** Full span of the window in seconds (5h, 7d, or a narrowed weekly window). */
  windowSeconds: number;
  /** Seconds until this window resets. */
  remainingSeconds: number;
  /**
   * List-price $ that maps to 100% of the window (from `estimateLimit`, or
   * `budget - offset` for the two-point Fable line). Null disables every
   * $-derived figure, including the measured recent rate.
   */
  budgetUSD?: number | null;
  /** Raw tokens that map to 100% of the window; null when unknown. */
  tokenBudget?: number | null;
  /** Measured spend over the tail of the window; null when too short to trust. */
  recent?: RecentUsageSlice | null;
  /**
   * The hour-by-hour projection for this window, when the caller computed one.
   * Passed THROUGH untouched — no figure below is derived from it, and none of
   * them changes when it is present. It rides here rather than being stapled on
   * by the caller so that every `Pace` in the payload has the field (null where
   * no model was run), which is what lets the client mirror declare it
   * non-optional instead of guessing per window.
   */
  projection?: Projection | null;
}

export interface Pace {
  elapsedSeconds: number;
  /** 0–1 position of "now" within the window — where an even burn would sit. */
  elapsedFraction: number;
  remainingSeconds: number;
  /** % of the window consumed per hour, averaged over the elapsed window. */
  avgPctPerHour: number;
  /** % per hour from now on that lands exactly at 100% at the reset. */
  allowancePctPerHour: number;
  /** %/h implied by `recent`; null without a budget or a long enough slice. */
  recentPctPerHour: number | null;
  /** Which rate drives the projection below. */
  basis: "recent" | "average";
  /** Projected % used at the reset if the basis rate holds. */
  projectedEndPercentage: number;
  /**
   * Projected % at the reset from the whole-window average instead. Equals
   * `projectedEndPercentage` when the average IS the basis; when it isn't, the
   * gap between the two is the story ("the week as a whole is fine, but the
   * last day is hot") — which is exactly what the even-burn tick on the bar
   * shows, so the two must be readable side by side.
   */
  averageProjectedEndPercentage: number;
  /** Seconds until 100% at the basis rate; null when the rate is ~0. */
  exhaustsInSeconds: number | null;
  /** ok = lands under the line, tight = close, over = runs dry before reset. */
  status: "ok" | "tight" | "over";
  /** $/h you may spend for the rest of the window; null without a budget. */
  allowanceUSDPerHour: number | null;
  /** $/h measured over `recent`; null without a slice (budget not required). */
  recentUSDPerHour: number | null;
  /** tokens/h you may spend for the rest of the window; null without a budget. */
  allowanceTokensPerHour: number | null;
  /** tokens/h measured over `recent`; null without a slice. */
  recentTokensPerHour: number | null;
  /**
   * The hour-by-hour model's answer for the same window (`projection.ts`), or
   * null when it wasn't run or couldn't be: today only the weekly all-models
   * window carries one, and only once the status line has reported a percentage
   * to back-extrapolate a budget from.
   *
   * IT IS A SECOND OPINION, NOT A REPLACEMENT. `status`,
   * `projectedEndPercentage`, `exhaustsInSeconds` and
   * `averageProjectedEndPercentage` are the straight-line rate's numbers and
   * keep their values exactly whether or not this field is populated — four
   * renderings read them (the ghost segment and its colour, the
   * `lands ~N% at reset` verdict, the `empty in …` branch, and the
   * whole-window-average hover), and the cards that have not been taught the
   * model yet must keep drawing what they draw today. A card adopts the
   * projection by reading THIS field; nothing is taken away from one that
   * doesn't.
   */
  projection: Projection | null;
}

/**
 * Projected end-of-window % at or above this reads as "tight" — close enough to
 * the cap that a normal burst tips you over, even though the straight-line
 * projection lands under it.
 */
export const TIGHT_END_PCT = 85;

/**
 * Shortest measured slice that yields a usable recent rate. Below this a single
 * cache-heavy turn dominates the average and the projection swings wildly.
 */
export const MIN_RECENT_SECONDS = 15 * 60;

function perHour(amount: number, seconds: number): number {
  return seconds > 0 ? amount / (seconds / 3600) : 0;
}

/**
 * Pace figures for one window. Returns null when the window has no span left to
 * project over (already reset, or a nonsense span) — callers render the plain
 * gauge in that case.
 */
export function computePace(input: PaceInput): Pace | null {
  const { windowSeconds } = input;
  if (!(windowSeconds > 0)) return null;
  const remainingSeconds = Math.max(0, Math.min(windowSeconds, input.remainingSeconds));
  if (remainingSeconds <= 0) return null;

  const elapsedSeconds = windowSeconds - remainingSeconds;
  const used = Math.max(0, input.usedPercentage);
  const left = Math.max(0, 100 - used);

  const avgPctPerHour = perHour(used, elapsedSeconds);
  const allowancePctPerHour = perHour(left, remainingSeconds);

  // The measured slice needs a budget to become a percentage — but its $ and
  // token rates stand on their own, so surface those either way.
  const recent = input.recent && input.recent.seconds >= MIN_RECENT_SECONDS ? input.recent : null;
  const budgetUSD = input.budgetUSD && input.budgetUSD > 0 ? input.budgetUSD : null;
  const tokenBudget = input.tokenBudget && input.tokenBudget > 0 ? input.tokenBudget : null;
  const recentUSDPerHour = recent ? perHour(recent.costUSD, recent.seconds) : null;
  const recentTokensPerHour = recent ? perHour(recent.totalTokens, recent.seconds) : null;
  const recentPctPerHour =
    recentUSDPerHour !== null && budgetUSD !== null
      ? (recentUSDPerHour / budgetUSD) * 100
      : null;

  // Prefer the measured rate: "if I keep working like this" is the question
  // being asked. The whole-window average answers a different one (it averages
  // in the hours you were asleep), so it's only the fallback.
  const basis: Pace["basis"] = recentPctPerHour !== null ? "recent" : "average";
  const rate = recentPctPerHour !== null ? recentPctPerHour : avgPctPerHour;

  const remainingHours = remainingSeconds / 3600;
  const projectedEndPercentage = used + rate * remainingHours;
  const averageProjectedEndPercentage = used + avgPctPerHour * remainingHours;
  const exhaustsInSeconds =
    used >= 100 ? 0 : rate > 0 ? Math.round((left / rate) * 3600) : null;

  const status: Pace["status"] =
    projectedEndPercentage >= 100
      ? "over"
      : projectedEndPercentage >= TIGHT_END_PCT
        ? "tight"
        : "ok";

  return {
    elapsedSeconds,
    elapsedFraction: elapsedSeconds / windowSeconds,
    remainingSeconds,
    avgPctPerHour,
    allowancePctPerHour,
    recentPctPerHour,
    basis,
    projectedEndPercentage,
    averageProjectedEndPercentage,
    exhaustsInSeconds,
    status,
    allowanceUSDPerHour: budgetUSD !== null ? allowancePctPerHour * (budgetUSD / 100) : null,
    recentUSDPerHour,
    allowanceTokensPerHour:
      tokenBudget !== null ? allowancePctPerHour * (tokenBudget / 100) : null,
    recentTokensPerHour,
    projection: input.projection ?? null,
  };
}
