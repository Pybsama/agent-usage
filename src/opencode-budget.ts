// The opencode provider's monthly budget gauge: measured list-price spend since
// the 1st against a configured monthly allowance.
//
// WHY THIS IS A GAUGE AND NOT AN INVENTED QUOTA. `docs/rate-limits.md` used to
// rule that no Copilot figure could be drawn here, on the grounds that the
// subscription meters premium REQUESTS while every dollar in this database is
// list price folded from `src/pricing.ts` — two units, and a bar mapping one
// onto the other would be a percentage of nothing. The premise is what changed:
// the subscription bills model usage at the vendors' own API list price against
// a monthly dollar allowance, which is the same unit and the same arithmetic
// this repo already does. The evidence is in the corpus — folded at list price,
// opencode's month totals came to $389.04 (2026-07) and $382.62 (2026-08)
// against a $400 allowance, twice landing just under the cap, with no month
// over it and the next-highest at $48.85. Two unrelated units do not produce
// that shape.
//
// WHAT THAT EVIDENCE DOES AND DOES NOT REST ON, because the distinction was not
// obvious until it was measured: BOTH near-cap months are priced entirely from
// the Anthropic block of `pricing.ts` (2026-07 is opus-5 $239.35 + opus-4-8
// $149.69; 2026-08 is opus-5 $382.62). The estimated-rate share of both is
// $0.00 — 0.0%. So the argument is "Copilot charges Anthropic's list price for
// Opus", which those two months evidence directly, and NOT anything about the
// GitHub-confirmed or estimated entries for other vendors' models.
//
// WHAT IS STILL ESTIMATED, and it is not nothing: `pricing.ts` carries three
// `// Estimated —` blocks covering four model entries GitHub does not list
// directly. A month whose spend is dominated by those reads only as well as
// those guesses. The label on the card says "list price", which is the honest
// claim — it is what the tokens WOULD cost at the published rates, not a
// receipt.
//
// THIS MODULE IS SERVER-SIDE. It takes a store, so it may not reach the browser
// bundle; the payload TYPE it builds lives in `liveview.ts` with the rest of the
// `/api/limits` envelope, which is the half `webclient.ts` imports.

import type { OpencodeReportedReading } from "./config";
import { monthEndInstant, monthStartInstant, monthStartStr } from "./format";
import { recentBurn } from "./limits";
import type { OpencodeBudget } from "./liveview";
import { computePace } from "./pace";
import { OPENCODE_PROVIDER } from "./opencode-ingest";
import type { SqliteStore } from "./store";

/**
 * How far back this gauge's burn rate is measured.
 *
 * The Claude windows set the convention loosely — a lookback that is a fraction
 * of the window rather than the whole of it, so the rate averages in the hours
 * you were not working without becoming the whole-window mean. The two are not
 * one ratio: `RECENT_BURN_FIVE_HOUR_SECONDS` is 1 h of 5 (a fifth) and
 * `RECENT_BURN_WEEKLY_SECONDS` is 24 h of 7 d (a seventh), both in `limits.ts`.
 *
 * A seventh or a fifth of a month is four to six days, and that range is
 * measurably wrong HERE: opencode use on this corpus is bursty at a weekly
 * scale, not a daily one — 12 active days across the five weeks to 2026-09-08,
 * with a seven-day gap (2026-09-01 to 2026-09-08) inside it. Measured on
 * 2026-09-08, a four-day slice reaching back into that gap saw $9.92 of spend
 * against the seven-day slice's $36.87, which is $0.103/h against $0.219/h — it
 * halves the measured rate by reaching into a week the reader did not work,
 * and a gap one day longer zeroes it outright.
 *
 * A full week is the shortest slice that spans one of those cycles. At 7 d of a
 * 30-day month that is between a quarter and a fifth of the window, wider than
 * either Claude ratio, which is the point rather than an oversight.
 */
export const RECENT_BURN_MONTHLY_SECONDS = 7 * 24 * 3600;

/**
 * How much of the month must have elapsed before this card reports a PACE.
 *
 * Not a stylistic threshold — without it the card is wrong for the first days
 * of every month, which is measured rather than feared. `computePace`
 * extrapolates a rate across the whole remaining window, and this window is up
 * to 744 hours long, so the lever arm on a short slice is enormous: an ordinary
 * $30 morning on the 1st of a $400 month rendered `running out — empty in 4d
 * 15h`, and 40 seconds into a month $10 of spend rendered `empty in 26m`. Both
 * are burst rates measured over a slice containing no night, projected across a
 * month that is mostly nights and weekends.
 *
 * `MIN_RECENT_SECONDS` (15 min) cannot carry this: it was calibrated against a
 * 5-hour window, where it is 5% of the span, and against a month it is 0.03%.
 * Two days is the shortest span that puts whole day/night cycles on BOTH sides
 * of the ratio — the recent slice and the whole-window average alike, since the
 * average has the same lever arm and would otherwise stand in and be just as
 * wrong. It is deliberately the same 48 hours as
 * `PROJECTION_AGE_ESCAPE_HOURS`, which exists for the neighbouring problem (a
 * young window's figures scaling with a divisor measured over too little of
 * it).
 *
 * WHAT IS NOT WITHHELD: the gauge, the spend line and the even-burn tick, which
 * are positions rather than forecasts and are exactly right on day one. Only
 * the projection ghost and the verdict wait. See `OpencodeBudget.pace`.
 *
 * ONE CONSEQUENCE, stated because it is not obvious: past this gate the slice
 * is always at least 48 h, which is far above `MIN_RECENT_SECONDS` (15 min), so
 * `computePace` can no longer fall back to the whole-window average — `basis`
 * on this card is always `"recent"`. An idle first week therefore measures $0/h
 * and reads `on pace · lands ~0% at reset`, which is true (nothing spent, no
 * rate) but is the same "$0/h reads as on pace" shape
 * `RECENT_BURN_MONTHLY_SECONDS` argues against above. It is left as-is
 * deliberately: there the zero was an ARTEFACT of a slice too narrow to see the
 * work, and here it is the measurement.
 */
export const PACE_MIN_ELAPSED_SECONDS = 48 * 3600;

/**
 * The month-to-date opencode budget block for `/api/limits`, or **null** when
 * no budget is configured.
 *
 * Null is the whole feature switch: without `config.opencodeMonthlyBudgetUSD`
 * the payload carries nothing new and the provider switch draws its `n/a` cards
 * as it did before this existed. OMITTING THE KEY is how a host turns the gauge
 * off — a zero is rejected by `parseConfig` before it reaches here (it must be
 * a positive number), so the guard below is defence against a programmatic
 * caller, never a documented off switch.
 *
 * THE WINDOW IS THE CALENDAR'S, not a snapshot's — local midnight on the 1st to
 * local midnight on the next 1st (`monthStartInstant` / `monthEndInstant`). It
 * is the same boundary the provider switch's "Since reset" activity window
 * already resolves under opencode (`resolveWindow` in `limits.ts`), spelled
 * through the same two helpers so the gauge and that window cannot drift.
 */
export function buildOpencodeBudget(
  store: SqliteStore,
  now: Date,
  budgetUSD: number | undefined,
  reported?: Record<string, OpencodeReportedReading>,
): OpencodeBudget | null {
  if (budgetUSD === undefined || !Number.isFinite(budgetUSD) || budgetUSD <= 0) return null;

  const start = monthStartInstant(now);
  const end = monthEndInstant(now);
  const windowStart = start.toISOString();
  const windowEnd = end.toISOString();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const windowSeconds = Math.max(0, (end.getTime() - start.getTime()) / 1000);
  const remainingSeconds = Math.max(0, (end.getTime() - nowMs) / 1000);
  const elapsedSeconds = Math.max(0, (nowMs - start.getTime()) / 1000);

  // BOUNDED ON BOTH ENDS, and the upper bound is not decoration: `usageSince`
  // would fold any row stamped after `windowEnd` into THIS month, while the
  // burn slice below (which ends at `now`) would not, so the gauge and the rate
  // would disagree without either being obviously wrong. A single row dated
  // three months out raised a probed September gauge from 6% to 31%. No such
  // row exists in the corpus today; a skewed clock on an ingest source is all
  // it would take, and the bound costs nothing.
  //
  // The provider argument is the other half of the point: `usageBetween` is
  // Claude-only by default (one of the load-bearing sites
  // `test/provider-scope.test.ts` groups), so a gauge for the other provider
  // has to name it or it silently draws Claude's spend under a Copilot heading.
  const usage = store.usageBetween(windowStart, windowEnd, undefined, OPENCODE_PROVIDER);
  const measuredUSD = usage.costUSD;

  // The seat's own figure for this month, when one was typed in. The gap is
  // measured AT THE READING, not now: opencode spend after `at` is not in the
  // dashboard's figure yet, so subtracting today's fold would cancel it out.
  // Clamped into [month start, now] so a reading stamped a little ahead of
  // this clock cannot fold in spend from the future.
  const reading = reported?.[monthStartStr(now).slice(0, 7)];
  let reportedBlock: OpencodeBudget["reported"] = null;
  if (reading) {
    const atMs = Math.min(Math.max(Date.parse(reading.at), start.getTime()), nowMs);
    const at = new Date(atMs).toISOString();
    const measuredAtReadingUSD = store.usageBetween(
      windowStart,
      at,
      undefined,
      OPENCODE_PROVIDER,
    ).costUSD;
    reportedBlock = {
      usd: reading.usd,
      at,
      gapUSD: reading.usd - measuredAtReadingUSD,
    };
  }
  const spentUSD = measuredUSD + (reportedBlock?.gapUSD ?? 0);
  const usedPercentage = (spentUSD / budgetUSD) * 100;

  return {
    budgetUSD,
    spentUSD,
    measuredUSD,
    reported: reportedBlock,
    totalTokens: usage.totalTokens,
    usedPercentage,
    remainingUSD: budgetUSD - spentUSD,
    windowStart,
    windowEnd,
    // THE LOCAL DATE, resolved here rather than by the client from
    // `windowStart`. That field is a UTC rendering of a LOCAL midnight, so east
    // of UTC its first ten characters are the last day of the PREVIOUS month —
    // the September window reads `2026-08-31` in CEST, and a card labelled
    // "since 2026-08-31" claims a 39-day fold. The same reasoning `limits.ts`
    // gives for keeping `darkHours`' local-hour indices server-side: a client
    // re-deriving a local calendar in ITS zone answers a different question.
    windowStartDate: monthStartStr(now),
    resetsInSeconds: Math.round(remainingSeconds),
    // TOP-LEVEL, not read off `pace`, because the even-burn tick outlives the
    // pace block: it is a POSITION ("where should I be right now"), correct
    // from the first second of the month, where the projection beside it is not.
    elapsedFraction: windowSeconds > 0 ? elapsedSeconds / windowSeconds : 0,
    pace:
      elapsedSeconds < PACE_MIN_ELAPSED_SECONDS
        ? null
        : computePace({
            usedPercentage,
            windowSeconds,
            remainingSeconds,
            budgetUSD,
            // Shared with the three Claude windows rather than copied. The
            // slice is capped by what has elapsed, which past the gate above is
            // always at least two whole days.
            recent: recentBurn(
              store,
              Math.floor(nowMs / 1000),
              nowIso,
              elapsedSeconds,
              RECENT_BURN_MONTHLY_SECONDS,
              undefined,
              OPENCODE_PROVIDER,
            ),
            // No hour-by-hour projection, deliberately. `project()`'s
            // persistence chain and the band around it were fitted and
            // backtested on Claude's weekly window
            // (`test/projection.test.ts`); nothing has measured its landing
            // error over a month of another provider's spend, and a curve
            // drawn from an unbacktested model is the precision this card must
            // not claim. The straight-line rate lines under it are honest
            // about being a rate.
            projection: null,
          }),
  };
}
