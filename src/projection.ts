// Where the weekly window is going to land — a forward projection over an
// hourly cost series, plus the spread around it.
//
// `pace.ts` answers "at the rate I'm going", and a rate is a straight line: it
// spreads the last 24 hours evenly over every hour that is left, including the
// eight you spend asleep. That is why the shipped card can say "empty in 22 h"
// at 23:00 and mean 03:00. The projection here answers a different question —
// WHEN the money leaves — by predicting each remaining hour separately.
//
// The model is a two-state Markov chain over hours: an hour is either burning
// (at least $1 of priced spend) or idle, and what the data actually knows is
// that a burst in progress tends to continue. Measured over the checked-in
// backtest fixture (`test/fixtures/projection-hourly.ts`, 1176 hours):
// P(next hour burns | burning now) = 81%, P(next hour burns | idle now) = 19%.
// Whether something is running RIGHT NOW is a 4x stronger signal than what
// o'clock it is. But the clock is still a hard veto — between 00:00 and 06:00,
// from idle, the measured probability of the next hour burning is 0% across 285
// observations. So the transitions are learned per local hour of day:
// persistence makes the positive prediction, the clock vetoes.
//
// Expected spend for a future hour is then `P(active at that hour) x $ per
// RUNNING hour this window` — a rate whose denominator is hours you were
// actually working, not wall-clock hours, so it does not get diluted by the
// night the way a 24 h trailing average does.
//
// Everything here is pure and takes its instant as an argument (`nowMs` on the
// context, `anchorMs` on the learners). Nothing reads the clock, opens the
// store, or imports `limits.ts`. That is what lets `test/projection.test.ts`
// re-run the whole model at 81 past instants through recorded weeks without a
// second code path — the backtest IS the acceptance test.
//
// LOCAL TIME IS THE UNIT, and a local day is 23, 24 or 25 hours long. Every day
// walk below steps through `setHours(24, 0, 0, 0)` and every lookback steps whole
// local days — never a fixed 24 h or 672 h of milliseconds. Twenty-four buckets
// laid over Oslo's 2026-03-29 under-bill that day's shape by 4.2%, and a fixed
// 672 h lookback from the Sunday after it reaches an hour past its own boundary,
// giving the slot at that edge a fifth sample where every other slot has four.
// `test/projection.test.ts` measures both against a synthetic Oslo March.

import { TIGHT_END_PCT } from "./pace";

const HOUR_MS = 3_600_000;

/**
 * An hour counts as "burning" at or above this many dollars. Low enough that a
 * single real turn clears it, high enough that a stray background heartbeat or
 * a status-line poll does not make 03:00 look like work.
 */
export const ACTIVE_USD_PER_HOUR = 1;

/**
 * How much history the profile and the transitions are learned from. Module
 * constant rather than a parameter: every call site wants the same four weeks,
 * and a per-call override would be a second unmeasured model.
 */
const PROFILE_WEEKS = 4;

/**
 * The same four weeks in local days — the exact lookback both learners clamp
 * to, and what `limits.ts` has to materialise into `HourlyCost` for them.
 */
export const PROFILE_DAYS = PROFILE_WEEKS * 7;

/**
 * Pseudo-observations pulling each hour's transition probability toward the
 * pooled rate. Four weeks is ~28 samples per hour of day BEFORE splitting them
 * by state, so the thin cells need the shrinkage or a single 04:00 outlier
 * becomes a 100% probability.
 */
const SMOOTHING_ALPHA = 3;

/** Resampled paths behind the band, and the PRNG seed that makes them repeat. */
const BAND_DRAWS = 500;
const BAND_SEED = 1337;
/** Local days of history the band resamples whole days from (4 weeks, as above). */
const BAND_DAYS = 28;

/**
 * The model's own landing error, as SIGNED quantiles in PP OF THE WEEKLY CAP
 * (`err = model − actual`). The resampler knows how much a week varies; it does
 * not know how wrong THIS model is, and left alone it covered 0.593 of a nominal
 * 0.80. These two numbers are the missing half, convolved into the resampler's
 * width by `band()` (quadrature, per edge).
 *
 * Measured over the 81 backtest instants in `test/fixtures/projection-hourly.ts`
 * (three completed weekly windows, every 6 h): mean −6.89, sd 15.20, P10 −24.98,
 * P90 +8.31 — the model UNDER-predicts, which is why the −24.98 tail widens the
 * band's UPPER edge (see `band()`). Re-derive with `deriveBandSpread` whenever
 * the fixture is regenerated; `test/projection.test.ts` asserts these two against
 * a live derivation so a regenerated fixture cannot silently strand them.
 *
 * WEEKLY-WINDOW ONLY. They are the error distribution of the all-models weekly
 * projection; the Fable gauge runs the same model against a calibrated
 * `(budget − offset)/100` divisor that has never been backtested.
 */
export const BAND_ERR_P10_PP = -24.9763628808;
export const BAND_ERR_P90_PP = 8.3084913994;

/** The two signed landing-error quantiles `band()` convolves in, in pp. */
export interface BandSpread {
  /** The under-prediction tail, ≤ 0. Widens the band's UPPER edge. */
  errP10: number;
  /** The over-prediction tail, ≥ 0. Widens the band's LOWER edge. */
  errP90: number;
}

const SHIPPED_BAND_SPREAD: BandSpread = {
  errP10: BAND_ERR_P10_PP,
  errP90: BAND_ERR_P90_PP,
};

/**
 * The derivation behind `BAND_ERR_P10_PP` / `BAND_ERR_P90_PP`, shipped as a
 * function rather than only as its output — the band's width is derived, not
 * tuned, and a derivation that only exists in a scratch script cannot be
 * validated out of sample.
 *
 * Input is an array of SIGNED landing errors in pp (`model − actual`); the
 * server never has ground truth, so what a caller can supply is errors, not
 * fixture rows. Output is the P10/P90 of that distribution, in the same pp.
 *
 * `test/projection.test.ts` calls this three times per run on two-weeks-out-of-
 * three subsets and scores the held-out third: leave-one-week-out is the only
 * evidence here that the width is not fitted to the three weeks the gate scores.
 *
 * THROWS on an empty input rather than deriving `{0, 0}` from it. `quantile([])`
 * is 0 by convention, and a `{0, 0}` spread satisfies `band()`'s
 * `errP10 ≤ 0 ≤ errP90` precondition — so an empty error set would have shipped
 * a bare-resampler band (measured coverage 0.395) under a P10–P90 label, which
 * is the exact failure that precondition exists to catch. `band()` still admits
 * `{0, 0}` from a caller that passes it EXPLICITLY: there it means "no model
 * error", a degenerate but stated choice, not an empty derivation nobody noticed.
 */
export function deriveBandSpread(errors: number[]): BandSpread {
  if (errors.length === 0) {
    throw new Error("deriveBandSpread: cannot derive an error spread from zero errors");
  }
  return { errP10: quantile(errors, 0.1), errP90: quantile(errors, 0.9) };
}

/**
 * Priced cost per hour, keyed by the epoch ms of the hour's start. A missing key
 * means an hour that cost nothing; `startMs` is the boundary before which the
 * series has nothing to say at all, which is a different claim and is why the
 * learners clamp their lookback to it rather than averaging in phantom zeros.
 */
export interface HourlyCost {
  byHour: ReadonlyMap<number, number>;
  startMs: number;
}

export interface Transitions {
  /** P(next hour burns | this hour burns), by local hour of day. 24 entries. */
  aa: number[];
  /** P(next hour burns | this hour is idle), by local hour of day. 24 entries. */
  ia: number[];
}

/** Everything the projection is allowed to know at one instant. */
export interface ProjectionContext {
  /**
   * The ACCOUNT's hourly spend, and the only series this model reads. It backs
   * the transition chain, the seed state, the four-week profile behind `dark`
   * — and the running hours `spentUSD` is divided by.
   *
   * ONE series for all four on purpose, even where `spentUSD` counts a subset
   * of it (the Fable gauge passes Fable's spend alone). The projection's future
   * spend is `P(the ACCOUNT is running this hour) × ratePerRunningHour`, so the
   * rate has to be "per account running hour" or the two factors are quoted in
   * different populations and the product means nothing: Fable runs in a strict
   * subset of the hours the account does, so a Fable-per-Fable-hour rate gets
   * spent in every hour the account runs and the curve lands ~2x hot (measured
   * on the fixture in `test/limits.test.ts`: 73.5% against a truth of 36.7%).
   * Numerator subsets the account, denominator counts the account: the rate
   * then reads "Fable dollars per hour you are at the keyboard", which is
   * exactly what the chain is predicting hours of.
   */
  hourly: HourlyCost;
  /** The instant being projected from. */
  nowMs: number;
  /**
   * Accounting start of the window. May be later than `resetMs - 7d` when the
   * window has been narrowed, in which case it lands mid-hour and the hourly
   * grid's first bucket straddles it — every loop below prorates that edge.
   */
  windowStartMs: number;
  resetMs: number;
  /** Dollars that map to one percentage point of the cap. */
  usdPerPct: number;
  /** The measured percentage (status line). The whole curve is offset onto it. */
  usedPercentage: number;
  /** Priced dollars spent in [windowStartMs, nowMs). */
  spentUSD: number;
}

export interface Projection {
  /**
   * Cumulative percent by instant. `points[0]` is the measured percentage, and
   * on a window whose `resetMs` has already passed it is the ONLY point — the
   * hour loop below never runs. Renderers must handle a single-point path
   * (nothing to draw but the anchor), not assume a segment.
   */
  points: Array<[number, number]>;
  /**
   * Cumulative percent at the reset. UNBOUNDED ABOVE, and deliberately not
   * clamped to 100: it is `usedPercentage + projected spend / usdPerPct`, and
   * `usdPerPct` is the back-extrapolated `costBudgetUSD / 100` — so a window
   * that has just opened divides a nearly-full week of projected spend by a
   * budget extrapolated from two hours of it. Measured against the production
   * corpus at a window two hours old: **176** at a $21/point budget and **349**
   * at $6.91, rising without bound as the budget shrinks. Clamping here would
   * erase the difference between "you will finish the week just over" and "you
   * are burning at three times the cap", which is exactly what a reader needs to
   * see — so the CLAMP BELONGS TO THE RENDERER (cap the bar, keep the number),
   * never to the payload.
   *
   * Both of those figures were measured on a two-hour-old window, i.e. BEFORE
   * `PROJECTION_MIN_USED_PCT` / `PROJECTION_AGE_ESCAPE_HOURS` (`limits.ts`)
   * stopped the weekly window from asking for a curve that early at all. The
   * field is still unbounded — a Fable curve off a small configured budget, or a
   * genuine 3x week, reaches past 100 with the gate fully satisfied — and every
   * renderer still has to cap its own drawing.
   */
  landing: number;
  /** Whole epoch ms the curve crosses 100%, or null if it never does. */
  emptyAt: number | null;
  status: "ok" | "tight" | "over";
  /**
   * Dollars per hour that actually burned, this window. The numerator is ALL
   * priced spend in the window; the denominator counts only the hours at or
   * above the $1 threshold — so the drips that land in a sub-$1 hour are billed
   * to the hours that were working. That asymmetry is the prototype's
   * construction and is kept deliberately: the question is "what does an hour of
   * work cost me", and the background trickle around a session is part of the
   * cost of working. Putting the sub-$1 hours into the denominator too would
   * dilute the rate back toward the wall-clock average this model exists to
   * replace.
   */
  ratePerRunningHour: number;
  /**
   * Dollars you may spend per RUNNING hour for the rest of the window. Shares a
   * denominator with `ratePerRunningHour`, so "what I burn" and "what I may
   * burn" are finally the same kind of number.
   */
  sparePerRunningHour: number;
  /**
   * The hours this window that normally cost nothing, as merged EPOCH ranges
   * `[startMs, endMs)` covering [windowStartMs, resetMs) — the set the chart
   * shades so a flat stretch in the curve reads as "a night you never work"
   * rather than "the projection stalled".
   *
   * It rides on the projection because it is the only way a browser can have
   * it: the profile behind it is four weeks of hourly spend, and no payload
   * carries that.
   *
   * EPOCHS, NOT SLOT INDICES, and that is the whole point of the shape. The
   * model's own artifact is `darkHours()` — 168 flags indexed by LOCAL
   * hour-of-week — and shipping those made the renderer re-derive the index in
   * ITS zone: a browser in America/Los_Angeles against a server in Europe/Oslo
   * rotated the array by nine slots and shaded the steepest segments of the
   * curve (measured: 0.536 %/h under the shading against 0.310 %/h outside it,
   * the inversion of the truth) with nothing anywhere reporting an error. A
   * range is the same instants in every zone. It also merges a night into one
   * rect instead of eight abutting ones, which under `preserveAspectRatio:
   * none` used to leave hairline seams between them.
   */
  dark: Array<[number, number]>;
  /**
   * The band's P10 path, `[instant, percent]` — `band().lo`, spliced on by the
   * WEEKLY call site in `limits.ts` and by nothing else. Optional because it is
   * the only projection field a caller chooses: the Fable gauge deliberately
   * ships without one (every coverage number behind the width was measured on
   * the weekly window), and `band()` returns an empty pair on a context it
   * cannot answer for, which is spliced on as nothing rather than as `[]`.
   *
   * Plain `[number, number][]`, like `points` and `dark`: a typed array
   * serialises to `{"0":…}` and the payload has been bitten by that before.
   */
  p10?: Array<[number, number]>;
  /** The band's P90 path — see `p10`; the two are always present together. */
  p90?: Array<[number, number]>;
}

export interface Band {
  /**
   * P10 path, [instant, percent]. Emitted at the PROJECTION's own instants when
   * there is one (so the polygon's linear interior cannot let the curve escape
   * it), and at day edges only on the `projection === null` read.
   */
  lo: Array<[number, number]>;
  /** P90 path, [instant, percent]. Same grid as `lo`, same length. */
  hi: Array<[number, number]>;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const floorHour = (t: number) => Math.floor(t / HOUR_MS) * HOUR_MS;
const ceilHour = (t: number) => Math.ceil(t / HOUR_MS) * HOUR_MS;

/** Local midnight at or before `ms`. */
const startOfLocalDay = (ms: number) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

/** The local midnight that ends the local day containing `ms` (23, 24 or 25 h on). */
const endOfLocalDay = (ms: number) => {
  const d = new Date(ms);
  d.setHours(24, 0, 0, 0);
  return d.getTime();
};

/**
 * `days` local days before `ms`, keeping the wall clock across a DST shift.
 *
 * Exported for the cache in `limits.ts`, which has to materialise EXACTLY the
 * span the learners below will read (`PROFILE_DAYS`) and would otherwise
 * re-derive it as a fixed 672 h — the one arithmetic this module's header says
 * is wrong, and a mismatch that would silently starve `learnTransitions` of its
 * oldest hour on the two DST weekends a year.
 */
export const localDaysBefore = (ms: number, days: number) => {
  const d = new Date(ms);
  d.setDate(d.getDate() - days);
  return d.getTime();
};

/** Hour-of-week slot 0-167 for an instant, in local time (Sunday 00:00 = 0). */
export function slotOfWeek(ms: number): number {
  const d = new Date(ms);
  return d.getDay() * 24 + d.getHours();
}

/** Priced dollars in [fromMs, toMs), prorating the partial buckets at both ends. */
export function sumHourly(hourly: HourlyCost, fromMs: number, toMs: number): number {
  if (!(toMs > fromMs)) return 0;
  let sum = 0;
  for (let t = floorHour(fromMs); t < toMs; t += HOUR_MS) {
    const v = hourly.byHour.get(t);
    if (!v) continue;
    const lo = Math.max(t, fromMs);
    const hi = Math.min(t + HOUR_MS, toMs);
    sum += v * ((hi - lo) / HOUR_MS);
  }
  return sum;
}

/** Linear read of a [instant, percent] path at an arbitrary instant. */
export function percentAt(points: Array<[number, number]>, t: number): number {
  if (points.length === 0) return 0;
  if (t <= points[0]![0]) return points[0]![1];
  for (let i = 1; i < points.length; i++) {
    const [t1, y1] = points[i]!;
    if (t1 >= t) {
      const [t0, y0] = points[i - 1]!;
      return t1 === t0 ? y1 : y0 + ((t - t0) / (t1 - t0)) * (y1 - y0);
    }
  }
  return points[points.length - 1]![1];
}

/**
 * Linear-interpolated quantile, symmetric by construction: p = 0 and p = 1 land
 * on the extremes and everything between sits at index `(n - 1) * p`.
 *
 * `sorted[floor(p * n)]` is not symmetric. At n = 500 it returns the 51st value
 * for p = 0.10 and the 451st for p = 0.90 — 50 draws below the low edge but only
 * 49 above the high one, both edges biased up by half an order statistic. This is
 * also the helper behind the band's re-centring median, so that bias moved the
 * whole band and not just its width.
 */
export function quantile(values: readonly number[], p: number): number {
  return quantileSorted([...values].sort((x, y) => x - y), p);
}

/**
 * `quantile` on an ALREADY-SORTED array. The band reads three quantiles off each
 * of ~170 columns of 500 draws, and `quantile` sorts a fresh copy every call —
 * 510 sorts per request where 170 will do, on the per-request `/api/limits`
 * path. Same arithmetic, so the two cannot disagree about an edge.
 */
function quantileSorted(sorted: ArrayLike<number>, p: number): number {
  if (sorted.length === 0) return 0;
  const idx = clamp(p, 0, 1) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo);
}

/**
 * Mean spend for each of the 168 hour-of-week slots over the four local weeks
 * before `anchorMs` — "when in the week do I normally work?".
 *
 * Anchored at the window start rather than at `now`, deliberately: see
 * `learnTransitions`. Bounded at `floorHour(anchorMs)`, so a mid-hour anchor
 * does not pull in the whole bucket that straddles it — "before `anchorMs`" has
 * to mean what it says or the profile is reading the future at every narrowed
 * window.
 *
 * This loses the landing backtest to the chain below and is kept anyway: the
 * band reads a day's internal SHAPE off it (what fraction of a Thursday falls
 * after 14:00) and its level factor off it, and the dark-hour shading derives
 * its slot set from it. None of those three is answerable from a chain that
 * only knows the hour of day.
 */
export function hourProfile(hourly: HourlyCost, anchorMs: number): number[] {
  const sum = new Array<number>(168).fill(0);
  const count = new Array<number>(168).fill(0);
  const end = floorHour(anchorMs);
  const from = Math.max(hourly.startMs, localDaysBefore(anchorMs, PROFILE_DAYS));
  for (let t = floorHour(from); t < end; t += HOUR_MS) {
    const slot = slotOfWeek(t);
    sum[slot]! += hourly.byHour.get(t) ?? 0;
    count[slot]! += 1;
  }
  const out = new Array<number>(168).fill(0);
  for (let i = 0; i < 168; i++) out[i] = count[i]! > 0 ? sum[i]! / count[i]! : 0;
  return out;
}

/**
 * The two-state chain: P(next hour burns | burning) and P(next hour burns |
 * idle) for each local hour of day, over the four local weeks before `anchorMs`,
 * each cell smoothed toward the pooled UNCONDITIONAL active fraction by
 * `SMOOTHING_ALPHA` observations.
 *
 * Unconditional, not per-state pooled: with a history that happens to contain no
 * active-to-active transition at all, the pooled `aa` rate is 0 and every cell
 * shrinks toward "a burst in progress always stops next hour" — the exact
 * opposite of the claim the model is built on. The marginal "what fraction of
 * hours burn" is the honest know-nothing prior for both directions, and alpha = 3
 * against ~28 samples per hour keeps it a nudge rather than a vote.
 *
 * ANCHORED AT THE WINDOW START, NOT AT `now`, and that is deliberate rather than
 * an oversight. This four-week prefix is the half of the model's input that
 * cannot change inside a window, so PR 3's cache computes it once per weekly
 * reset and appends only the in-window hours. A learner anchored on `now` would
 * have to be rebuilt on every request and there would be nothing left to cache.
 *
 * Both bounds are `floorHour(anchorMs)`: the pair loop reads `t + HOUR_MS`, so an
 * unclamped end let the transition INTO the straddling bucket be learned from a
 * bucket that extends past the anchor.
 */
export function learnTransitions(hourly: HourlyCost, anchorMs: number): Transitions {
  const aaN = new Array<number>(24).fill(0);
  const aaK = new Array<number>(24).fill(0);
  const iaN = new Array<number>(24).fill(0);
  const iaK = new Array<number>(24).fill(0);
  const end = floorHour(anchorMs);
  const from = floorHour(Math.max(hourly.startMs, localDaysBefore(anchorMs, PROFILE_DAYS)));
  // `t < end - HOUR_MS` because the pair is (t, t + 1h) and both have to lie
  // entirely before the anchor.
  for (let t = from; t < end - HOUR_MS; t += HOUR_MS) {
    const h = new Date(t).getHours();
    const active = (hourly.byHour.get(t) ?? 0) >= ACTIVE_USD_PER_HOUR;
    const next = (hourly.byHour.get(t + HOUR_MS) ?? 0) >= ACTIVE_USD_PER_HOUR;
    if (active) {
      aaN[h]! += 1;
      if (next) aaK[h]! += 1;
    } else {
      iaN[h]! += 1;
      if (next) iaK[h]! += 1;
    }
  }
  let hours = 0;
  let activeHours = 0;
  for (let t = from; t < end; t += HOUR_MS) {
    hours += 1;
    if ((hourly.byHour.get(t) ?? 0) >= ACTIVE_USD_PER_HOUR) activeHours += 1;
  }
  const pActive = hours > 0 ? activeHours / hours : 0;
  const out: Transitions = { aa: new Array<number>(24).fill(0), ia: new Array<number>(24).fill(0) };
  for (let h = 0; h < 24; h++) {
    out.aa[h] = (aaK[h]! + SMOOTHING_ALPHA * pActive) / (aaN[h]! + SMOOTHING_ALPHA);
    out.ia[h] = (iaK[h]! + SMOOTHING_ALPHA * pActive) / (iaN[h]! + SMOOTHING_ALPHA);
  }
  return out;
}

/**
 * The hour-of-week slots that normally cost nothing — 168 flags, one per slot,
 * set where the profile's mean spend is under the threshold. This is what the
 * chart shades: "you have never worked here, so the flat stretch is your rhythm,
 * not a stalled projection".
 *
 * Deliberately NOT read off the chain's `ia[h]`. Twenty-four flags cannot say
 * "Saturday afternoon is dark but Tuesday afternoon is not", and `ia[h]` is a
 * probability where the shading needs a dollars-per-hour threshold.
 *
 * `ACTIVE_USD_PER_HOUR` is reused here against a four-week MEAN, which is a
 * different statistic from the instantaneous "did this hour burn" test it was
 * chosen for. Deliberate: a slot whose average across four Tuesdays is under a
 * dollar is a slot you essentially never work, and giving the shading its own
 * threshold would be a second unmeasured constant to keep in step with the one
 * the chain already uses. The mean is the stricter reading of the two — a slot
 * that burned once in four weeks needs $4 that hour to clear it.
 */
export function darkHours(
  profile: number[],
  usdThreshold: number = ACTIVE_USD_PER_HOUR,
): boolean[] {
  const out = new Array<boolean>(168).fill(false);
  for (let slot = 0; slot < 168; slot++) out[slot] = (profile[slot] ?? 0) < usdThreshold;
  return out;
}

/**
 * `darkHours`' slot flags projected onto a real span: merged `[startMs, endMs)`
 * ranges covering every hour bucket in [fromMs, toMs) whose slot is dark.
 *
 * This is the payload shape — `Limits.quietHours`, and `Projection.dark` behind
 * it as the version-skew fallback (`buildLimits` calls this a second time so the
 * ranges outlive the projection's quantisation gate) — and `darkHours` is the
 * model artifact behind THAT: see `Projection.dark` for why the boolean array
 * must not leave the server. Walked on the same `floorHour` grid the profile was learned on,
 * so a range covers exactly the buckets that were measured, and stepped by
 * `HOUR_MS` in epoch space with `slotOfWeek` doing the local-time lookup — so a
 * DST weekend shifts the slot, never the arithmetic.
 *
 * Contiguous hours are merged, which is not only a size win: eight abutting
 * rects under `preserveAspectRatio: none` render with hairline seams between
 * them where one rect does not.
 */
export function darkRanges(
  dark: boolean[],
  fromMs: number,
  toMs: number,
): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let t = floorHour(fromMs); t < toMs; t += HOUR_MS) {
    if (!dark[slotOfWeek(t)]) continue;
    const last = out[out.length - 1];
    if (last && last[1] === t) last[1] = t + HOUR_MS;
    else out.push([t, t + HOUR_MS]);
  }
  return out;
}

/**
 * Hours this window that burned, up to `nowMs`. An hour's activity is a property
 * of the whole bucket (did tokens move in it), but only the part of the bucket
 * inside the window counts toward the total — which matters at a narrowed
 * window start, where the first bucket straddles the accounting boundary.
 */
function runningHoursSoFar(
  hourly: HourlyCost,
  windowStartMs: number,
  nowMs: number,
  threshold: number,
): number {
  let hours = 0;
  for (let t = floorHour(windowStartMs); t < nowMs; t += HOUR_MS) {
    const lo = Math.max(t, windowStartMs);
    const hi = Math.min(t + HOUR_MS, nowMs);
    if (hi <= lo) continue;
    if ((hourly.byHour.get(t) ?? 0) >= threshold) hours += (hi - lo) / HOUR_MS;
  }
  return hours;
}

/**
 * The projection: expected spend for every remaining hour, from the chain seeded
 * on whether the last COMPLETE hour was burning.
 *
 * The curve is `usedPercentage + (spend since now) / usdPerPct` — one offset
 * applied to the WHOLE curve, so `points[0]` is the measured percentage by
 * construction. Pinning only `points[0]` would move the discontinuity to
 * `points[1]` and let a cumulative-spend chart draw a refund.
 *
 * The learners anchor at `windowStartMs`, not `nowMs` — see `learnTransitions`
 * for why that is the cache's requirement and not an oversight.
 *
 * Returns null on a context the model cannot answer for, the way `computePace`
 * does: without a finite positive `usdPerPct` every point, the landing and both
 * rates would be Infinity or NaN, and a payload of NaNs is worse than no field.
 */
export function project(ctx: ProjectionContext): Projection | null {
  const { hourly, nowMs, windowStartMs, resetMs, usdPerPct, usedPercentage, spentUSD } = ctx;
  if (!Number.isFinite(usdPerPct) || usdPerPct <= 0) return null;
  if (!Number.isFinite(usedPercentage) || !Number.isFinite(spentUSD)) return null;

  const T = learnTransitions(hourly, windowStartMs);
  // The account's running hours — the same population `pA` below is the
  // probability of. See `hourly`.
  const activeH = runningHoursSoFar(hourly, windowStartMs, nowMs, ACTIVE_USD_PER_HOUR);
  // max(1, ...) keeps a window that has barely started from turning one $40 hour
  // into a $2000/h rate.
  const ratePerRunningHour = spentUSD / Math.max(1, activeH);

  // Seeded from the last COMPLETE hour and then advanced one transition to reach
  // the hour in progress. Seeding from `floorHour(nowMs)` reads a bucket that is
  // partly (production) or entirely (an hour-aligned backtest instant) in the
  // future: all 81 backtest seeds were future-only and 36 of them read "burning"
  // off spend that had not happened yet. Live, the same bucket reads idle until
  // the hour in progress clears $1, so the first minutes of every burst project
  // as if it had already stopped.
  let cursor = floorHour(nowMs) - HOUR_MS;
  let pA = (hourly.byHour.get(cursor) ?? 0) >= ACTIVE_USD_PER_HOUR ? 1 : 0;
  const advanceTo = (t: number): number => {
    while (cursor < t) {
      const h = new Date(cursor).getHours();
      pA = pA * T.aa[h]! + (1 - pA) * T.ia[h]!;
      cursor += HOUR_MS;
    }
    return pA;
  };

  const points: Array<[number, number]> = [[nowMs, usedPercentage]];
  let sinceUSD = 0;
  let runningHours = 0;
  const pushAt = (t: number) => points.push([t, usedPercentage + sinceUSD / usdPerPct]);

  if (resetMs > nowMs) {
    // The stub of the hour in progress, if `now` is not on an hour boundary.
    const firstEdge = Math.min(ceilHour(nowMs), resetMs);
    if (firstEdge > nowMs) {
      const frac = (firstEdge - nowMs) / HOUR_MS;
      const p = advanceTo(floorHour(nowMs));
      sinceUSD += p * ratePerRunningHour * frac;
      runningHours += p * frac;
      pushAt(firstEdge);
    }
    for (let t = ceilHour(nowMs); t < resetMs; t += HOUR_MS) {
      const edge = Math.min(t + HOUR_MS, resetMs);
      const frac = (edge - t) / HOUR_MS;
      const p = advanceTo(t);
      sinceUSD += p * ratePerRunningHour * frac;
      runningHours += p * frac;
      pushAt(edge);
    }
  }

  const landing = points[points.length - 1]![1];
  // Already at or past the cap: the window emptied at or before `now`, whether or
  // not there is any curve left to walk. The loop below reports exactly that for
  // a mid-window context, and an over-cap window whose reset has passed used to
  // disagree with it by returning null.
  let emptyAt: number | null = usedPercentage >= 100 ? nowMs : null;
  if (emptyAt === null) {
    for (let i = 1; i < points.length; i++) {
      const [t0, y0] = points[i - 1]!;
      const [t1, y1] = points[i]!;
      if (y1 >= 100) {
        // Rounded: this is an INSTANT, and the interpolation lands on a
        // fractional millisecond that serialises into the payload as
        // `1754...102.9646` — a timestamp with four decimal places, which reads
        // as a bug to anyone who opens the JSON and is sub-millisecond precision
        // on a curve whose grid is one hour wide.
        emptyAt = Math.round(t0 + ((100 - y0) / (y1 - y0)) * (t1 - t0));
        break;
      }
    }
  }

  const remainingUSD = usdPerPct * Math.max(0, 100 - usedPercentage);
  // Anchored at `windowStartMs` like both learners above, and for the same
  // reason: it is the half of the input that cannot change inside a window.
  // Resolved to epoch ranges HERE, in the server's zone, rather than shipping
  // the slot flags for a browser to re-index in its own — see `Projection.dark`.
  const dark = darkRanges(darkHours(hourProfile(hourly, windowStartMs)), windowStartMs, resetMs);
  return {
    points,
    landing,
    emptyAt,
    status: landing >= 100 ? "over" : landing >= TIGHT_END_PCT ? "tight" : "ok",
    ratePerRunningHour,
    dark,
    // max(0.5, ...) so a window with almost no expected running time left reports
    // a large-but-finite allowance instead of Infinity.
    sparePerRunningHour: remainingUSD / Math.max(0.5, runningHours),
  };
}

/**
 * mulberry32: a correct 32-bit PRNG, seeded so the band repeats exactly (a band
 * that shimmers between renders is a bug, not texture).
 *
 * The textbook LCG this replaces (`seed * 1103515245 + 12345`) is broken under
 * float64 — the product exceeds 2^53, so the low bits it then masks off are
 * rounding artefacts rather than state. Measured from this seed: it walks a
 * 4,871-value tail and then cycles with a period of 10,466, against the 2^31 the
 * construction is supposed to give. One band call already draws 500 x up-to-8 =
 * 4,000 values, so it was running at the edge of that cycle rather than inside a
 * long stream — a wider window or more draws walks straight into it.
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * P10/P90 of where the window finishes: whole local days resampled from the same
 * weekday over the last four weeks, `BAND_DRAWS` draws from a seeded PRNG, scaled
 * by how heavy this window is running against the same four-week shape — and
 * then widened by the model's OWN measured landing error.
 *
 * The resampler contributes only the WIDTH. Its median is shifted onto the
 * projection at every point, because the two are different models — the
 * resampler knows how much week-to-week variation there is, the projection knows
 * what is happening right now — and left alone they argue: on the prototype's
 * Fable card the line landed at 29% inside a band of 16-27%. Clamped below by
 * the measured percentage, since cumulative spend cannot go backwards.
 *
 * THE RESAMPLER ALONE IS NOT AN INTERVAL. Re-centred on the projection it
 * measured 0.593 coverage against a nominal 0.80 on the 81-instant backtest —
 * an interval that would be labelled "likely 51-78%" and be wrong two times in
 * five. What it is missing is the model's own error, and `spread` supplies it:
 *
 *   * combined in QUADRATURE per edge, not added — the resampler's week-to-week
 *     variation and the model's error are not the same disagreement, and linear
 *     addition measured 53.6 pp of median landing span (against a registered
 *     45 pp usefulness bar) for 0.963 coverage;
 *   * with the TAILS CROSSED, because `err = model − actual` and the model
 *     under-predicts: the −24.98 P10 tail is "the week came in HIGHER than the
 *     curve", so it widens the UPPER edge. The reversed pairing measured pooled
 *     0.691 with week −3 at 0.33 — a fail;
 *   * TAPERED across the interior by the resampler's own growth fraction (this
 *     instant's half-width over the terminal one, per edge), so the error term
 *     is 0 at `now` — where the value is MEASURED and the band pinches to it —
 *     and full at the landing. Untapered it would claim ~25 pp of uncertainty
 *     about a number the status line just reported.
 *
 * With the shipped spread the construction measures pooled 0.889 (per week
 * 0.89 / 0.93 / 0.85, leave-one-week-out holdouts 0.89 / 0.93 / 0.74) at a
 * median landing span of 40.2 pp — see `test/projection.test.ts`, which gates
 * all of those.
 *
 * `spread` defaults to the SHIPPED weekly-window constants and a caller on a
 * differently-scaled window must not silently inherit them: `band()` is
 * exported, and a Fable band needs its own backtest arm before it can have a
 * spread. The precondition is executable rather than documentary — quadrature
 * on magnitudes is only defined for an error distribution that STRADDLES ZERO
 * (for one-sided quantiles the magnitude form widens the wrong edge and cannot
 * express narrowing), so a spread that does not gets the empty band.
 */
export function band(
  ctx: ProjectionContext,
  projection: Projection | null,
  spread: BandSpread = SHIPPED_BAND_SPREAD,
): Band {
  const { hourly, nowMs, windowStartMs, resetMs, usdPerPct, usedPercentage, spentUSD } = ctx;
  if (!(resetMs > nowMs)) return { lo: [], hi: [] };
  // Same precondition as `project`, same reason.
  if (!Number.isFinite(usdPerPct) || usdPerPct <= 0) return { lo: [], hi: [] };
  if (!Number.isFinite(usedPercentage) || !Number.isFinite(spentUSD)) return { lo: [], hi: [] };
  // See the header: the magnitude quadrature below is undefined off a one-sided
  // error distribution.
  if (!(spread.errP10 <= 0 && spread.errP90 >= 0)) return { lo: [], hi: [] };
  const profile = hourProfile(hourly, windowStartMs);

  // Whole-day totals by weekday, over the four local weeks before the window
  // opened.
  const byDow: number[][] = Array.from({ length: 7 }, () => []);
  {
    const d = new Date(Math.max(hourly.startMs, localDaysBefore(windowStartMs, BAND_DAYS)));
    d.setHours(0, 0, 0, 0);
    for (; d.getTime() < windowStartMs; d.setDate(d.getDate() + 1)) {
      const t0 = d.getTime();
      const t1 = endOfLocalDay(t0);
      if (t1 > windowStartMs) break;
      // Flooring to local midnight can reach before the series exists, and a
      // half-observed day is not a sample of that weekday: the fixture's first
      // Tuesday entered the Tuesday pool at $129 against siblings of $307-801.
      if (t0 < hourly.startMs) continue;
      byDow[d.getDay()]!.push(sumHourly(hourly, t0, t1));
    }
  }

  // How heavy this window is running against the same shape so far.
  let predictedElapsed = 0;
  for (let t = floorHour(windowStartMs); t < nowMs; t += HOUR_MS) {
    const lo = Math.max(t, windowStartMs);
    const hi = Math.min(t + HOUR_MS, nowMs);
    if (hi <= lo) continue;
    predictedElapsed += profile[slotOfWeek(t)]! * ((hi - lo) / HOUR_MS);
  }
  const level = predictedElapsed > 0 ? clamp(spentUSD / predictedElapsed, 0.15, 6) : 1;

  // Day edges from now to the reset, and for each the fraction of that weekday's
  // typical spend that falls inside the remaining slice — so a Thursday that
  // starts at 09:00 is not billed for its morning twice.
  const edges = [nowMs];
  {
    const d = new Date(nowMs);
    d.setHours(24, 0, 0, 0);
    for (; d.getTime() < resetMs; d.setDate(d.getDate() + 1)) edges.push(d.getTime());
  }
  edges.push(resetMs);
  /**
   * The share of one weekday's typical spend that falls in `[a, b)`, where `a`
   * and `b` lie in the same local day. This is what lets a day's single draw be
   * read at an arbitrary instant inside it — see the subdivision note below.
   */
  const spendFrac = (a: number, b: number): number => {
    const dayStart = startOfLocalDay(a);
    const dayEnd = endOfLocalDay(dayStart);
    let inSeg = 0;
    let inDay = 0;
    for (let t = dayStart; t < dayEnd; t += HOUR_MS) {
      const v = profile[slotOfWeek(t)]!;
      inDay += v;
      if (t + HOUR_MS > a && t < b) {
        inSeg += v * ((Math.min(t + HOUR_MS, b) - Math.max(t, a)) / HOUR_MS);
      }
    }
    return inDay > 0 ? inSeg / inDay : (b - a) / (dayEnd - dayStart);
  };
  const segments: Array<{ frac: number; pool: number[] }> = [];
  for (let i = 0; i < edges.length - 1; i++) {
    segments.push({
      frac: spendFrac(edges[i]!, edges[i + 1]!),
      pool: byDow[new Date(edges[i]!).getDay()]!,
    });
  }

  /**
   * WHERE THE BAND IS EMITTED, which is not the same grid it is DRAWN from.
   *
   * The draws are per calendar day and stay that way. What changed is the
   * output: at day edges only (≤ 9 vertices) the polygon's linear interior let
   * the flat-nights/steep-mornings curve escape its own band — 49 of the 81
   * backtest runs had a projection point outside [lo, hi], by up to 2.79 pp, and
   * that is a visible excursion on the live chart. So lo/hi come out at the
   * PROJECTION's own instants instead.
   *
   * The added instants are cut INSIDE a day and take that day's single draw
   * scaled by `spendFrac` of the day elapsed at that instant. They must NOT draw
   * independently: 24 independent sub-draws where there was one would collapse
   * the resampler's variance by ~sqrt(24) and silently invalidate every coverage
   * figure this band was built against. One rnd() per segment per draw, in
   * segment order, exactly as before — so the terminal column is the day-edge
   * construction's to within float re-association.
   */
  // ONE binding for the grid AND the error term. They used to be two tests —
  // `points.length <= 1` chose the grid, `projection !== null` chose the error
  // term — so a non-null single-point projection got the day-edge grid (a curve
  // it was not centred on) WITH the full error term applied to it. Everything
  // downstream that means "there is a curve here" reads this one name.
  const curve = projection && projection.points.length > 1 ? projection : null;
  const times = curve ? curve.points.map((p) => p[0]!) : edges;
  /** For each emitted instant: its segment, and the share of that segment run. */
  const emitSeg: number[] = [];
  const emitFrac: number[] = [];
  {
    let si = 0;
    for (const t of times) {
      while (si < segments.length - 1 && t > edges[si + 1]!) si++;
      emitSeg.push(si);
      // At `t === edges[si + 1]` this is `spendFrac(edges[si], edges[si + 1])`,
      // i.e. `segments[si].frac` recomputed by the same call — which is what
      // makes a subdivided column land on the day-edge one rather than near it.
      emitFrac.push(t <= edges[si]! ? 0 : spendFrac(edges[si]!, t));
    }
  }

  const rnd = mulberry32(BAND_SEED);
  // `Float64Array` for the columns, and INTERNAL ONLY — the returned `Band` is
  // plain pairs, because a typed array serialises to `{"0":…}` and this payload
  // has been bitten by that. Here it is worth it: `.sort()` on a Float64Array is
  // numeric by default, so the ~163 column sorts skip a comparator call per
  // comparison. Same order, same values, same quantiles — measured over 163
  // columns of 500 draws (the widest window a weekly card asks for), THE SORTS
  // ALONE: 15.9 ms as `Float64Array`s against 61.2 ms as `number[]` with an
  // `(x, y) => x - y` comparator, ~4x, on the per-request `/api/limits` path.
  // (Three separate `quantile()` calls per column instead of one sort would have
  // been 510 sorts rather than 163 on top of that.)
  const cols: Float64Array[] = times.map(() => new Float64Array(BAND_DRAWS));
  for (let k = 0; k < BAND_DRAWS; k++) {
    let since = 0;
    let ei = 0;
    for (let i = 0; i < segments.length; i++) {
      const s = segments[i]!;
      const pool = s.pool.length ? s.pool : [0];
      const drawn = pool[Math.floor(rnd() * pool.length)]!;
      while (ei < times.length && emitSeg[ei] === i) {
        cols[ei]![k] = usedPercentage + (since + drawn * emitFrac[ei]! * level) / usdPerPct;
        ei++;
      }
      since += drawn * s.frac * level;
    }
  }

  // Pass one: the resampler's own edges, and its half-widths about the centre.
  // The half-widths are taken AFTER the `usedPercentage` clamp, so the error
  // term below is convolved into the width the reader will actually see rather
  // than into one the clamp is about to eat.
  const centres: number[] = [];
  const hwLo: number[] = [];
  const hwHi: number[] = [];
  const loRaw: number[] = [];
  const hiRaw: number[] = [];
  for (let i = 0; i < times.length; i++) {
    const col = cols[i]!;
    // Sorted ONCE, three quantiles read off it — see `quantileSorted`.
    col.sort();
    const q50 = quantileSorted(col, 0.5);
    const centre = curve ? percentAt(curve.points, times[i]!) : q50;
    const shift = centre - q50;
    const l = Math.max(usedPercentage, quantileSorted(col, 0.1) + shift);
    const h = quantileSorted(col, 0.9) + shift;
    centres.push(centre);
    loRaw.push(l);
    hiRaw.push(h);
    hwLo.push(Math.max(0, centre - l));
    hwHi.push(Math.max(0, h - centre));
  }

  // Pass two: the error term, tapered onto the interior and combined in
  // quadrature. Skipped entirely without a `curve` — that read is the resampler
  // alone by definition (it is the "resampler alone" diagnostic and the DST
  // fixture's path), and there is no curve for an error about the curve to be an
  // error about.
  const last = times.length - 1;
  const errHi = Math.abs(spread.errP10);
  const errLo = Math.abs(spread.errP90);
  const lo: Array<[number, number]> = [];
  const hi: Array<[number, number]> = [];
  // Running maxima, one per edge. BOTH EDGES ARE QUANTILE PATHS OF A CUMULATIVE
  // QUANTITY, so neither may step backwards — the same claim that makes the
  // curve itself non-decreasing. The resampler's own columns satisfy it by
  // construction (every draw is a running sum, and a pointwise quantile over
  // monotone paths is monotone), but the re-centring shift and the tapered error
  // term are read per column and can dip: measured on the fixture before this
  // guard, `lo` stepped backwards at 13 of 99 instants (worst −1.54 pp) and `hi`
  // at 5. This is a shape constraint on the estimator, not a tuning knob — it
  // can only raise a column, and only to a value the band already claimed
  // earlier, so it moves the terminal pair exactly where an interior column had
  // already exceeded it (measured: by ≤ 0.94 pp, all gates still clear).
  let runLo = -Infinity;
  let runHi = -Infinity;
  for (let i = 0; i < times.length; i++) {
    let l: number;
    let h: number;
    if (curve) {
      // The growth fraction: how far this instant's resampler spread has opened
      // toward its terminal one, per edge. The `> 0` test is a plain
      // divide-by-zero guard on ANY zero terminal half-width, not only the
      // degenerate-pool case that motivated it (an empty or single-valued
      // weekday pool, production-reachable on a young install): a zero also
      // shows up whenever the `usedPercentage` clamp has eaten the whole lower
      // edge, i.e. when the resampler projects no further spend at all. Falling
      // back to elapsed time is right in both — the taper is still 0 at `now`
      // and 1 at the reset instead of 0/0 — and harmless in the clamped case,
      // because the clamp below re-applies and swallows whatever the taper let
      // through.
      const elapsed = clamp((times[i]! - nowMs) / (resetMs - nowMs), 0, 1);
      const gHi = hwHi[last]! > 0 ? clamp(hwHi[i]! / hwHi[last]!, 0, 1) : elapsed;
      const gLo = hwLo[last]! > 0 ? clamp(hwLo[i]! / hwLo[last]!, 0, 1) : elapsed;
      const eHi = gHi * errHi;
      const eLo = gLo * errLo;
      h = centres[i]! + Math.sqrt(hwHi[i]! * hwHi[i]! + eHi * eHi);
      // Re-clamped: the offset is applied to the clamped edge, and pushing it
      // out again can take it back below the measurement.
      l = Math.max(usedPercentage, centres[i]! - Math.sqrt(hwLo[i]! * hwLo[i]! + eLo * eLo));
    } else {
      l = loRaw[i]!;
      h = hiRaw[i]!;
    }
    runLo = Math.max(runLo, l);
    runHi = Math.max(runHi, h);
    lo.push([times[i]!, runLo]);
    hi.push([times[i]!, runHi]);
  }
  return { lo, hi };
}
