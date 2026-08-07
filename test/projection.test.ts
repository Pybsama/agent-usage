// The projection's acceptance test: a backtest, not a set of unit assertions.
//
// `src/projection.ts` is a model, and the only honest question about a model is
// whether it beats the thing it replaces on data it has never seen. So this file
// re-runs the whole model every 6 hours through the three completed weekly
// windows before 2026-08-04 — 81 instants — each time seeing only the hourly
// costs that existed at that instant, and scores it against the 24 h-trailing-
// rate baseline the card ships today, computed in the same run from the same
// fixture. The baseline is measured here, never hard-coded: the gate is a
// RELATION ("the model beats it"), which survives a fixture regeneration in a
// way that a pasted number does not.
//
// "ONLY DATA THAT EXISTED AT THAT INSTANT" IS STRUCTURAL, not a convention the
// model is trusted to honour. `contextAt` hands each run a map truncated to the
// buckets that had already started, so an hour that has not happened cannot be
// read even by accident. Every scored instant is hour-aligned, so the truncation
// is exact. It is not decorative: seeded from `floorHour(now)`, the chain used to
// read its active/idle state off a bucket lying entirely in the future at all 81
// instants, and 36 of those read "burning" from spend that had not happened yet.
//
// TIMEZONE. The fixture is bucketed by LOCAL hour in Europe/Oslo and every slot,
// weekday and day boundary in the model is local, so the suite pins TZ rather
// than inheriting the machine's — under TZ=Asia/Tokyo the hour-of-week slots
// shift by 7 and the dark-hour assertions fail on a correct model.
//
// METRIC HONESTY. "Actual landing" here is the week's cumulative priced cost
// divided by a single $/pp constant taken from the current snapshot's budget,
// applied to all three weeks. That makes this a valid relative ranking and a
// solid regression guard — it is NOT a measurement against Anthropic's recorded
// percentage. Drift in the cost-to-limit ratio between weeks is invisible to it,
// and if the ratio moved a lot mid-July every number below moved with it.
//
// NOISE FLOOR. `sevenDay.usedPercentage` arrives quantised to whole percent, and
// one percent of this account's weekly cap is $33.47. No estimator, this one
// included, can be meaningfully accurate below ~1 pp; errors in that range are
// the gauge's rounding, not the model's skill.

process.env.TZ = "Europe/Oslo";

import { describe, expect, test } from "bun:test";
import { TIGHT_END_PCT } from "../src/pace";
import {
  ACTIVE_USD_PER_HOUR,
  BAND_ERR_P10_PP,
  BAND_ERR_P90_PP,
  band,
  darkHours,
  darkRanges,
  deriveBandSpread,
  hourProfile,
  learnTransitions,
  percentAt,
  project,
  quantile,
  slotOfWeek,
  sumHourly,
  type Band,
  type HourlyCost,
  type Projection,
  type ProjectionContext,
} from "../src/projection";
import {
  HOURLY_COST,
  HOURLY_HOURS,
  HOURLY_START_MS,
  WEEKLY_BUDGET_USD,
  WEEKLY_RESETS_AT,
} from "./fixtures/projection-hourly";

const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;
const USD_PER_PCT = WEEKLY_BUDGET_USD / 100;

const byHour = new Map<number, number>();
for (const [i, usd] of HOURLY_COST) byHour.set(HOURLY_START_MS + i * HOUR, usd);
/** The whole series — ground truth, only ever used to score a prediction. */
const hourly: HourlyCost = { byHour, startMs: HOURLY_START_MS };

/** The series as it existed at `nowMs`: the buckets that had already started. */
function hourlyAt(nowMs: number): HourlyCost {
  const m = new Map<number, number>();
  for (const [t, v] of byHour) if (t < nowMs) m.set(t, v);
  return { byHour: m, startMs: HOURLY_START_MS };
}

/** The three scored windows, newest first. */
const WEEKS = [1, 2, 3].map((k) => {
  const resetMs = WEEKLY_RESETS_AT - k * WEEK;
  return { k, resetMs, windowStartMs: resetMs - WEEK };
});

function contextAt(windowStartMs: number, resetMs: number, nowMs: number): ProjectionContext {
  const seen = hourlyAt(nowMs);
  const spentUSD = sumHourly(seen, windowStartMs, nowMs);
  return {
    hourly: seen,
    nowMs,
    windowStartMs,
    resetMs,
    usdPerPct: USD_PER_PCT,
    // In a backtest the measured percentage IS the priced one — there is no
    // status line for a past week. Production passes the status line's figure
    // here instead, and the projection's offset construction is what makes the
    // two interchangeable without a second code path.
    usedPercentage: spentUSD / USD_PER_PCT,
    spentUSD,
  };
}

/** `project` is null only on an unusable context; every fixture context is usable. */
function projected(c: ProjectionContext): Projection {
  const p = project(c);
  if (!p) throw new Error("project() returned null for a fixture context");
  return p;
}

/** What the shipped card draws: last 24 h of spend / 24, held flat to the reset. */
function baselineLanding(c: ProjectionContext): number {
  const perHour = sumHourly(hourly, c.nowMs - 24 * HOUR, c.nowMs) / 24;
  const remainingHours = (c.resetMs - c.nowMs) / HOUR;
  return c.usedPercentage + (perHour * remainingHours) / c.usdPerPct;
}

const median = (xs: number[]) => quantile(xs, 0.5);

interface Run {
  week: number;
  nowMs: number;
  ctx: ProjectionContext;
  actualLanding: number;
  modelLanding: number;
  baseLanding: number;
  pr: Projection;
  points: Array<[number, number]>;
  /** The band as shipped: `band(ctx, pr)` on the default (shipped) spread. */
  bnd: Band;
  bandLoLanding: number;
  bandHiLanding: number;
  /** SIGNED landing error in pp, `model − actual` — what `deriveBandSpread` eats. */
  err: number;
}

/** Every 6 h through each scored week, using only data available at that instant. */
const RUNS: Run[] = [];
for (const w of WEEKS) {
  const actualLanding = sumHourly(hourly, w.windowStartMs, w.resetMs) / USD_PER_PCT;
  for (let h = 6; h < 168; h += 6) {
    const nowMs = w.windowStartMs + h * HOUR;
    const ctx = contextAt(w.windowStartMs, w.resetMs, nowMs);
    if (ctx.spentUSD <= 0) continue;
    const pr = projected(ctx);
    const b = band(ctx, pr);
    RUNS.push({
      week: w.k,
      nowMs,
      ctx,
      actualLanding,
      modelLanding: pr.landing,
      baseLanding: baselineLanding(ctx),
      pr,
      points: pr.points,
      bnd: b,
      bandLoLanding: b.lo[b.lo.length - 1]![1],
      bandHiLanding: b.hi[b.hi.length - 1]![1],
      err: pr.landing - actualLanding,
    });
  }
}

/** The terminal [lo, hi] of a band — the landing interval the card quotes. */
const landingInterval = (b: Band): [number, number] => [
  b.lo[b.lo.length - 1]![1],
  b.hi[b.hi.length - 1]![1],
];

describe("projection fixture", () => {
  test("covers seven weeks of hourly cost and three scorable windows", () => {
    let maxIndex = -1;
    for (const [i] of HOURLY_COST) maxIndex = Math.max(maxIndex, i);
    expect(maxIndex).toBeLessThan(HOURLY_HOURS);
    expect(byHour.size).toBe(HOURLY_COST.length);
    // The oldest scored window still has its full four warm-up weeks behind it.
    expect(WEEKS[2]!.windowStartMs - 4 * WEEK).toBe(HOURLY_START_MS);
    expect(RUNS.length).toBe(81);
  });

  test("each run sees only the hours that had started", () => {
    for (const r of RUNS) {
      for (const t of r.ctx.hourly.byHour.keys()) expect(t).toBeLessThan(r.nowMs);
    }
  });
});

describe("learnTransitions", () => {
  test("persistence dominates the cold start, and every cell is a probability", () => {
    const T = learnTransitions(hourly, WEEKS[0]!.windowStartMs);
    expect(T.aa.length).toBe(24);
    expect(T.ia.length).toBe(24);
    let aa = 0;
    let ia = 0;
    for (let h = 0; h < 24; h++) {
      expect(T.aa[h]!).toBeGreaterThanOrEqual(0);
      expect(T.aa[h]!).toBeLessThanOrEqual(1);
      expect(T.ia[h]!).toBeGreaterThanOrEqual(0);
      expect(T.ia[h]!).toBeLessThanOrEqual(1);
      aa += T.aa[h]!;
      ia += T.ia[h]!;
    }
    // The claim the whole model rests on: a burning hour is far more likely to
    // be followed by another than an idle one is to start up.
    expect(aa / 24).toBeGreaterThan(2 * (ia / 24));
  });

  test("an empty history yields the smoothing prior, not NaN", () => {
    const empty: HourlyCost = { byHour: new Map(), startMs: HOURLY_START_MS };
    const T = learnTransitions(empty, HOURLY_START_MS + WEEK);
    for (let h = 0; h < 24; h++) {
      expect(Number.isFinite(T.aa[h]!)).toBe(true);
      expect(T.ia[h]!).toBe(0);
    }
  });

  test("a history with no burst continuation still lets a burst continue", () => {
    // Two days of strictly alternating hours: every active hour is followed by an
    // idle one, so the pooled CONDITIONAL rate is exactly 0 and shrinking toward
    // it would put `aa[h]` on the floor for all 24 hours — the chain asserting
    // that a run in progress always stops, on two days of evidence. The
    // unconditional active fraction is 0.5 here and holds the thin cells up.
    const m = new Map<number, number>();
    for (let i = 0; i < 48; i += 2) m.set(HOURLY_START_MS + i * HOUR, 50);
    const T = learnTransitions({ byHour: m, startMs: HOURLY_START_MS }, HOURLY_START_MS + 48 * HOUR);
    for (let h = 0; h < 24; h++) {
      expect(T.aa[h]!).toBeGreaterThan(0.1);
      expect(T.aa[h]!).toBeLessThanOrEqual(1);
    }
  });
});

describe("hourProfile and darkHours", () => {
  test("the profile is 168 non-negative slots", () => {
    const p = hourProfile(hourly, WEEKS[0]!.windowStartMs);
    expect(p.length).toBe(168);
    for (const v of p) expect(v).toBeGreaterThanOrEqual(0);
  });

  test("dark hours are the sub-threshold slots, per hour of week", () => {
    const p = hourProfile(hourly, WEEKS[0]!.windowStartMs);
    const dark = darkHours(p, ACTIVE_USD_PER_HOUR);
    expect(dark.length).toBe(168);
    let n = 0;
    for (let slot = 0; slot < 168; slot++) {
      expect(dark[slot]).toBe(p[slot]! < ACTIVE_USD_PER_HOUR);
      if (dark[slot]) n++;
    }
    // Nights exist and so do working hours: a set that is all-or-nothing would
    // mean the threshold or the slot indexing is wrong.
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThan(168);
    // 03:00 on every day of the week is dark on this account.
    for (let day = 0; day < 7; day++) expect(dark[day * 24 + 3]).toBe(true);
  });

  test("slotOfWeek agrees with local weekday and hour", () => {
    const t = WEEKS[0]!.windowStartMs;
    const d = new Date(t);
    expect(slotOfWeek(t)).toBe(d.getDay() * 24 + d.getHours());
  });

  test("darkRanges merges contiguous dark hours and keeps the gaps", () => {
    // Hand-built slot set so the expected ranges can be written down rather than
    // re-derived by the same loop the function uses. Anchored on a local Sunday
    // 00:00 (slot 0) so slot arithmetic and epoch arithmetic start together.
    const sunday = new Date(2026, 6, 26, 0, 0, 0, 0).getTime();
    expect(slotOfWeek(sunday)).toBe(0);
    const dark = new Array<boolean>(168).fill(false);
    for (const slot of [0, 1, 2, 5]) dark[slot] = true;
    const got = darkRanges(dark, sunday, sunday + 8 * HOUR);
    // 00:00-03:00 is ONE range, not three: eight abutting rects under
    // `preserveAspectRatio: none` show hairline seams where one does not.
    expect(got).toEqual([
      [sunday, sunday + 3 * HOUR],
      [sunday + 5 * HOUR, sunday + 6 * HOUR],
    ]);
  });

  test("the projection carries the profile's dark set, as epoch ranges", () => {
    // The chart is a browser and cannot recompute this: four weeks of hourly
    // spend is not in any payload. So it rides on the projection, and what it
    // has to be is the profile anchored at the WINDOW START — the same anchor
    // both learners use, not `now`, or the shading would move under a reader
    // between two refreshes of the same window.
    //
    // Ranges, not the 168 slot flags: a flag array is indexed in whatever zone
    // the READER is in, and a browser nine hours west of the server shaded the
    // curve's steepest segments off it. Instants are the same everywhere.
    for (const w of WEEKS) {
      const ctx = contextAt(w.windowStartMs, w.resetMs, w.windowStartMs + 60 * HOUR);
      const got = projected(ctx).dark;
      expect(got).toEqual(
        darkRanges(
          darkHours(hourProfile(ctx.hourly, ctx.windowStartMs)),
          ctx.windowStartMs,
          ctx.resetMs,
        ),
      );
      // Inside the window, ordered, non-overlapping, and never zero-width.
      expect(got.length).toBeGreaterThan(0);
      let prevEnd = -Infinity;
      for (const [from, to] of got) {
        expect(to).toBeGreaterThan(from);
        expect(from).toBeGreaterThanOrEqual(prevEnd);
        expect(to).toBeLessThanOrEqual(ctx.resetMs + 3600_000);
        prevEnd = to;
      }
      // Merged: a week of nights is nowhere near one range per dark hour.
      const hours = got.reduce((a, [from, to]) => a + (to - from) / HOUR, 0);
      expect(hours).toBeGreaterThan(got.length);
    }
  });
});

describe("project", () => {
  test("the first point is the measured percentage and the curve never falls", () => {
    for (const r of RUNS) {
      // `points[0]` is pushed verbatim, so this pair is documentation of the
      // contract PR 3's cache depends on rather than a discovery. The
      // monotonicity loop under it is the real content: the curve is one offset
      // over the whole series, and a cumulative-spend chart that steps backwards
      // is drawing a refund.
      expect(r.points[0]![0]).toBe(r.nowMs);
      expect(r.points[0]![1]).toBe(r.ctx.usedPercentage);
      for (let i = 1; i < r.points.length; i++) {
        expect(r.points[i]![1]).toBeGreaterThanOrEqual(r.points[i - 1]![1]);
        expect(r.points[i]![0]).toBeGreaterThan(r.points[i - 1]![0]);
      }
      expect(r.points[r.points.length - 1]![0]).toBe(r.ctx.resetMs);
      expect(r.modelLanding).toBe(r.points[r.points.length - 1]![1]);
    }
  });

  test("the offset holds when the status line disagrees with the priced cost", () => {
    // Production's `usedPercentage` comes from the status line and its
    // `spentUSD` from the store; the two do not have to agree. The curve must
    // still start exactly on the measurement and keep the model's SHAPE.
    const base = contextAt(WEEKS[0]!.windowStartMs, WEEKS[0]!.resetMs, WEEKS[0]!.windowStartMs + 60 * HOUR);
    const shifted: ProjectionContext = { ...base, usedPercentage: base.usedPercentage + 9 };
    const a = projected(base);
    const b = projected(shifted);
    expect(b.points[0]![1]).toBe(base.usedPercentage + 9);
    expect(b.landing).toBeCloseTo(a.landing + 9, 9);
    for (let i = 0; i < a.points.length; i++) {
      expect(b.points[i]![1] - a.points[i]![1]).toBeCloseTo(9, 9);
    }
  });

  test("a narrowed window start prorates the straddling first bucket", () => {
    const w = WEEKS[0]!;
    const aligned = w.windowStartMs;
    const narrowed = aligned + 30 * 60_000; // half past the hour: mid-bucket
    const nowMs = aligned + 60 * HOUR;
    const wide = projected(contextAt(aligned, w.resetMs, nowMs));
    const narrow = projected(contextAt(narrowed, w.resetMs, nowMs));
    // Half an hour less window means at most half an hour less running time, so
    // the rate per running hour moves — but only a little, and never by the
    // whole first bucket, which is what dropping the proration would do.
    expect(narrow.ratePerRunningHour).toBeGreaterThan(wide.ratePerRunningHour * 0.9);
    expect(narrow.ratePerRunningHour).toBeLessThan(wide.ratePerRunningHour * 1.1);
    expect(sumHourly(hourly, narrowed, narrowed + HOUR)).toBeCloseTo(
      sumHourly(hourly, aligned, aligned + HOUR) / 2 +
        sumHourly(hourly, aligned + HOUR, aligned + 2 * HOUR) / 2,
      9,
    );
  });

  test("the chain is seeded from the last complete hour, not the one in progress", () => {
    // A window whose final observed hour burned hard, and whose bucket AT `now`
    // is empty because that hour has not happened yet. Seeding from `now`'s
    // bucket would read idle and project a stopped burst.
    const start = HOURLY_START_MS + 24 * HOUR;
    const nowMs = start + 12 * HOUR;
    const hot = new Map<number, number>();
    for (let t = HOURLY_START_MS; t < nowMs; t += HOUR) hot.set(t, 60);
    const c: ProjectionContext = {
      hourly: { byHour: hot, startMs: HOURLY_START_MS },
      nowMs,
      windowStartMs: start,
      resetMs: nowMs + 6 * HOUR,
      usdPerPct: USD_PER_PCT,
      usedPercentage: 0,
      spentUSD: sumHourly({ byHour: hot, startMs: HOURLY_START_MS }, start, nowMs),
    };
    // 12 solid burning hours in and one hour ahead: the very next hour must be
    // predicted well over half the running rate.
    const p = projected(c);
    const firstHour = (p.points[1]![1] - p.points[0]![1]) * USD_PER_PCT;
    expect(firstHour).toBeGreaterThan(0.5 * p.ratePerRunningHour);
  });

  test("status uses pace's tight threshold, and emptyAt sits on the crossing", () => {
    for (const r of RUNS) {
      const expected =
        r.modelLanding >= 100 ? "over" : r.modelLanding >= TIGHT_END_PCT ? "tight" : "ok";
      expect(projected(r.ctx).status).toBe(expected);
      const e = projected(r.ctx).emptyAt;
      if (e === null) {
        expect(r.modelLanding).toBeLessThan(100);
      } else {
        expect(percentAt(r.points, e)).toBeCloseTo(100, 6);
      }
    }
  });

  test("a window with nothing left to project returns only the measurement", () => {
    const w = WEEKS[0]!;
    const c = contextAt(w.windowStartMs, w.resetMs, w.resetMs);
    const p = projected(c);
    expect(p.points.length).toBe(1);
    expect(p.landing).toBe(c.usedPercentage);
    expect(p.emptyAt).toBe(null);
    expect(Number.isFinite(p.sparePerRunningHour)).toBe(true);
  });

  test("an already-empty window reports emptyAt on both sides of the reset", () => {
    // Over the cap is over the cap: a spent window used to answer `nowMs` while
    // the reset was ahead and `null` once it had passed, which is the same state
    // described two different ways.
    const w = WEEKS[0]!;
    const over = { ...contextAt(w.windowStartMs, w.resetMs, w.windowStartMs + 60 * HOUR), usedPercentage: 104 };
    expect(projected(over).emptyAt).toBe(over.nowMs);
    const past = { ...contextAt(w.windowStartMs, w.resetMs, w.resetMs), usedPercentage: 104 };
    expect(projected(past).emptyAt).toBe(past.nowMs);
  });

  test("an unusable context is null, not a payload of NaN", () => {
    const base = contextAt(WEEKS[0]!.windowStartMs, WEEKS[0]!.resetMs, WEEKS[0]!.windowStartMs + 60 * HOUR);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(project({ ...base, usdPerPct: bad })).toBe(null);
      expect(band({ ...base, usdPerPct: bad }, null)).toEqual({ lo: [], hi: [] });
    }
    expect(project({ ...base, usedPercentage: Number.NaN })).toBe(null);
    expect(project({ ...base, spentUSD: Number.NaN })).toBe(null);
  });
});

describe("band", () => {
  test("is deterministic, ordered, and never dips below the measurement", () => {
    const w = WEEKS[1]!;
    const c = contextAt(w.windowStartMs, w.resetMs, w.windowStartMs + 54 * HOUR);
    const pr = projected(c);
    const a = band(c, pr);
    const b = band(c, pr);
    expect(a).toEqual(b);
    expect(a.lo.length).toBe(a.hi.length);
    for (let i = 0; i < a.lo.length; i++) {
      expect(a.lo[i]![0]).toBe(a.hi[i]![0]);
      expect(a.hi[i]![1]).toBeGreaterThanOrEqual(a.lo[i]![1]);
      expect(a.lo[i]![1]).toBeGreaterThanOrEqual(c.usedPercentage);
    }
    expect(a.lo[0]![1]).toBe(c.usedPercentage);
    // …and so does the upper edge: the error term is TAPERED by the resampler's
    // own growth fraction, which is 0 at `now`, so the band still pinches to the
    // measurement rather than opening ~25 pp of claimed uncertainty about a
    // number the status line just reported.
    expect(a.hi[0]![1]).toBe(c.usedPercentage);
    // Re-centred: the projection's landing sits inside its own band, which is
    // the whole point — an un-shifted resampler routinely lands outside it.
    expect(pr.landing).toBeGreaterThanOrEqual(a.lo[a.lo.length - 1]![1] - 1e-9);
    expect(pr.landing).toBeLessThanOrEqual(a.hi[a.hi.length - 1]![1] + 1e-9);
    // Emitted at the PROJECTION's instants, not at the ≤ 9 day edges — the whole
    // reason the curve can no longer escape its own polygon.
    expect(a.lo.map((p) => p[0])).toEqual(pr.points.map((p) => p[0]));
  });

  test("the shipped constants ARE the derivation, over all 81 fixture errors", () => {
    // A tripwire, not a restatement: `BAND_ERR_P10_PP`/`_P90_PP` are pasted
    // numbers, and a regenerated fixture would otherwise leave them describing
    // an error distribution that no longer exists, silently.
    const derived = deriveBandSpread(RUNS.map((r) => r.err));
    expect(derived.errP10).toBeCloseTo(BAND_ERR_P10_PP, 6);
    expect(derived.errP90).toBeCloseTo(BAND_ERR_P90_PP, 6);
    // Signed, and straddling zero — the precondition below is about exactly this.
    expect(BAND_ERR_P10_PP).toBeLessThan(0);
    expect(BAND_ERR_P90_PP).toBeGreaterThan(0);
  });

  test("a one-sided error spread is rejected rather than applied", () => {
    // The quadrature enters MAGNITUDES, which is only meaningful for a
    // distribution that straddles zero: with both quantiles positive the
    // construction would widen the upper edge with an over-prediction tail and
    // still be unable to express the narrowing that a one-sided error implies.
    const w = WEEKS[1]!;
    const c = contextAt(w.windowStartMs, w.resetMs, w.windowStartMs + 54 * HOUR);
    const pr = projected(c);
    expect(band(c, pr, { errP10: 1, errP90: 5 })).toEqual({ lo: [], hi: [] });
    expect(band(c, pr, { errP10: -9, errP90: -1 })).toEqual({ lo: [], hi: [] });
    // The boundary case is admitted: a spread of exactly zero is a degenerate
    // but well-defined "no model error", i.e. the resampler alone.
    expect(band(c, pr, { errP10: 0, errP90: 0 }).lo.length).toBe(pr.points.length);
  });

  test("an empty error set is refused, not derived into a zero spread", () => {
    // `quantile([])` is 0 by convention, so the derivation used to hand back
    // `{0, 0}` — which SATISFIES `band()`'s `errP10 ≤ 0 ≤ errP90` precondition
    // and would have shipped a bare-resampler band (0.395 coverage, measured
    // below) wearing a P10–P90 label. That is the exact hazard the precondition
    // exists for, so the derivation refuses the input instead of laundering it.
    expect(() => deriveBandSpread([])).toThrow();
    // Still fine from one error upward — the refusal is about emptiness, not
    // about a sample size the derivation has no way to judge.
    expect(deriveBandSpread([-3])).toEqual({ errP10: -3, errP90: -3 });
  });

  test("a single-point projection is read as no curve at all", () => {
    // ONE BINDING for the grid and the error term. These used to be two
    // different tests — the grid fell back on `points.length <= 1`, the error
    // term gated on `projection !== null` — so a non-null single-point
    // projection got the day-edge grid WITH a full error term applied around a
    // curve it had not been centred on. Unreachable through `project()` today
    // (a one-point projection means `resetMs <= nowMs`, which `band()` rejects
    // outright above), so this is a guard on the binding, not on a live path.
    const w = WEEKS[1]!;
    const c = contextAt(w.windowStartMs, w.resetMs, w.windowStartMs + 54 * HOUR);
    const pr = projected(c);
    const onePoint: Projection = { ...pr, points: [pr.points[0]!] };
    // Identical to the null read, edge for edge: same day-edge grid, same
    // resampler-alone construction, no error term.
    expect(band(c, onePoint)).toEqual(band(c, null));
  });

  test("neither edge ever steps backwards", () => {
    // Both edges are quantile paths of a CUMULATIVE quantity, so a decreasing
    // step is a claim that spend was refunded. The resampler's own columns are
    // monotone by construction, but the re-centring shift and the tapered error
    // term are read per column: before the running max in `band()`, `lo` stepped
    // backwards at 13 of 99 instants on a median run (worst −1.54 pp) and `hi`
    // at 5.
    for (const r of RUNS) {
      for (let i = 1; i < r.bnd.lo.length; i++) {
        expect(r.bnd.lo[i]![1]).toBeGreaterThanOrEqual(r.bnd.lo[i - 1]![1]);
        expect(r.bnd.hi[i]![1]).toBeGreaterThanOrEqual(r.bnd.hi[i - 1]![1]);
      }
    }
  });

  test("subdividing a day changes where the band is drawn, never what it says", () => {
    // THE SUBDIVISION RULE, asserted on the path that subdivides. One pool draw
    // per CALENDAR DAY, unchanged — the added instants take that day's single
    // draw scaled by the profile fraction of the day elapsed. Sub-day instants
    // drawing independently would collapse the resampler's variance by ~√24 and
    // silently invalidate every coverage figure in the gate below, while leaving
    // the `projection === null` assertions (which never subdivide) green.
    for (const r of RUNS) {
      const dayEdges = [r.nowMs];
      const d = new Date(r.nowMs);
      d.setHours(24, 0, 0, 0);
      for (; d.getTime() < r.ctx.resetMs; d.setDate(d.getDate() + 1)) dayEdges.push(d.getTime());
      dayEdges.push(r.ctx.resetMs);
      // The same projection read on the OLD grid: same centres, same re-centring,
      // same error term — only the emission instants differ.
      const coarse: Projection = {
        ...r.pr,
        points: dayEdges.map((t) => [t, percentAt(r.pr.points, t)] as [number, number]),
      };
      const [cLo, cHi] = landingInterval(band(r.ctx, coarse));
      // NOT equality any more, and the reason is the running max each edge
      // carries. The two grids agree column for column where they share an
      // instant (the day edges are a subset of the projection's hour grid), so
      // pre-monotone the terminals were identical to 1e-9 — but a max taken over
      // 163 columns can pick up an interior peak that a max over 9 never sees.
      // The subdivided terminal can therefore only sit HIGHER, never lower, and
      // only by as much as the interior overshoot: measured across all 81 runs,
      // the `hi` edge is still bit-identical and `lo` is up by at most 1.71 pp.
      expect(r.bandLoLanding).toBeGreaterThanOrEqual(cLo - 1e-9);
      expect(r.bandHiLanding).toBeGreaterThanOrEqual(cHi - 1e-9);
      expect(r.bandLoLanding - cLo).toBeLessThanOrEqual(2);
      expect(r.bandHiLanding - cHi).toBeLessThanOrEqual(2);
      // The variance tripwire the equality used to be, stated directly. Drawing
      // per EMITTED INSTANT instead of per segment would accumulate ~163
      // independent draws where 8 belong, shrinking the terminal spread by
      // ~√(163/8) ≈ 4.5x — a ~31 pp move on a ~40 pp span, which this 2 pp bound
      // catches by more than an order of magnitude.
      const fineSpan = r.bandHiLanding - r.bandLoLanding;
      expect(Math.abs(fineSpan - (cHi - cLo))).toBeLessThanOrEqual(2);
    }
  });

  test("a single-valued weekday pool still produces a finite, widening band", () => {
    // The degenerate taper. With every day of history identical, the resampler's
    // terminal half-width is exactly 0 on both edges and the growth fraction is
    // a 0/0 quotient — production-reachable on a young install. The fallback is
    // elapsed time. This needs a NON-NULL projection: the DST fixture below has
    // such a pool but takes the null-projection path, which has no error term
    // and therefore never reaches this branch.
    const lm = (y: number, mo: number, day: number) => new Date(y, mo, day, 0, 0, 0, 0).getTime();
    // May, deliberately: 28 local days before the window start must not reach
    // Oslo's 23-hour 2026-03-29, which would give that Sunday $230 against its
    // siblings' $240 and make the pool two-valued.
    const from = lm(2026, 3, 1);
    const m = new Map<number, number>();
    for (let t = from; t < lm(2026, 5, 1); t += HOUR) m.set(t, 10);
    const windowStartMs = lm(2026, 4, 11);
    const nowMs = windowStartMs + 40 * HOUR;
    const seen: HourlyCost = {
      byHour: new Map([...m].filter(([t]) => t < nowMs)),
      startMs: from,
    };
    const spentUSD = sumHourly(seen, windowStartMs, nowMs);
    const c: ProjectionContext = {
      hourly: seen,
      nowMs,
      windowStartMs,
      resetMs: lm(2026, 4, 18),
      usdPerPct: 10,
      usedPercentage: spentUSD / 10,
      spentUSD,
    };
    const pr = projected(c);
    const b = band(c, pr);
    expect(b.lo.length).toBe(pr.points.length);
    let prevWidth = -Infinity;
    for (let i = 0; i < b.lo.length; i++) {
      expect(Number.isFinite(b.lo[i]![1])).toBe(true);
      expect(Number.isFinite(b.hi[i]![1])).toBe(true);
      expect(b.hi[i]![1]).toBeGreaterThanOrEqual(b.lo[i]![1]);
      const width = b.hi[i]![1] - b.lo[i]![1];
      expect(width).toBeGreaterThanOrEqual(prevWidth - 1e-9);
      prevWidth = width;
    }
    // Pinched at `now`, and open by exactly the two error magnitudes at the
    // reset — with a zero resampler half-width the quadrature is the error term
    // alone, which is what makes this the branch's fingerprint.
    expect(b.hi[0]![1] - b.lo[0]![1]).toBe(0);
    // FIXTURE-DEPENDENT, and only in one direction: the exact-width equality
    // holds while the `usedPercentage` clamp does not bind on the lower edge. It
    // does not bind here because this fixture spends a flat $10/h forever, so the
    // curve keeps climbing and `centre − errLo` stays above the measurement. A
    // fixture whose lower edge ran into the clamp would report a NARROWER
    // terminal width than the two magnitudes sum to, and this line would have to
    // become an upper bound rather than an equality.
    expect(prevWidth).toBeCloseTo(Math.abs(BAND_ERR_P10_PP) + Math.abs(BAND_ERR_P90_PP), 9);
  });
});

// ---------------------------------------------------------------------------
// Daylight saving. Everything in the model is local-time, and a local day is 23,
// 24 or 25 hours long. Oslo springs forward on 2026-03-29, so that day has 23
// buckets — laying a fixed 24 h over it under-bills its shape by 4.2%, and a
// fixed 672 h lookback from the Sunday after it reaches an hour past its own
// boundary and hands the slots either side of the transition a fifth sample.
// ---------------------------------------------------------------------------

describe("local days across a DST transition", () => {
  /** $`usd` in every local hour of [fromMs, toMs). */
  const uniform = (fromMs: number, toMs: number, usd: number): Map<number, number> => {
    const m = new Map<number, number>();
    for (let t = fromMs; t < toMs; t += HOUR) m.set(t, usd);
    return m;
  };
  const localMidnight = (y: number, mo: number, d: number) => new Date(y, mo, d, 0, 0, 0, 0).getTime();

  const FEB1 = localMidnight(2026, 1, 1);
  const MAR29 = localMidnight(2026, 2, 29);
  const MAR30 = localMidnight(2026, 2, 30);
  const APR5 = localMidnight(2026, 3, 5);
  const APR6 = localMidnight(2026, 3, 6);

  test("2026-03-29 is a 23-hour Sunday in Oslo", () => {
    expect(new Date(MAR29).getDay()).toBe(0);
    expect((MAR30 - MAR29) / HOUR).toBe(23);
    expect(new Date(APR5).getDay()).toBe(0);
  });

  test("a day's shape is billed over its own length, not a fixed 24 h", () => {
    const h: HourlyCost = { byHour: uniform(FEB1, MAR30, 10), startMs: FEB1 };
    const c: ProjectionContext = {
      hourly: h,
      nowMs: MAR29,
      windowStartMs: MAR29,
      resetMs: MAR30,
      usdPerPct: 1,
      usedPercentage: 0,
      spentUSD: 0,
    };
    // One segment covering the whole local Sunday, level 1, and a pool of four
    // ordinary 24 h Sundays at $240. The segment IS the day, so it must be billed
    // the whole $240 — spreading it over a 24-bucket day charges 23/24 of it.
    const b = band(c, null);
    expect(b.hi.length).toBe(2);
    expect(b.hi[1]![1]).toBeCloseTo(240, 6);
    expect(b.lo[1]![1]).toBeCloseTo(240, 6);
  });

  test("the four-week lookback is 28 local days, not 672 hours", () => {
    const m = uniform(FEB1, APR6, 10);
    // Saturday 23:00 the hour before the correct boundary (Sunday 2026-03-08
    // 00:00). A 672 h subtraction from 2026-04-05 00:00 lands an hour early, on
    // this bucket, because the interval contains the spring-forward hour.
    const spike = localMidnight(2026, 2, 7) + 23 * HOUR;
    m.set(spike, 1000);
    const p = hourProfile({ byHour: m, startMs: FEB1 }, APR5);
    expect(p[6 * 24 + 23]).toBeCloseTo(10, 9);
  });
});

// ---------------------------------------------------------------------------
// The gates.
// ---------------------------------------------------------------------------

describe("backtest", () => {
  const modelErrors = RUNS.map((r) => Math.abs(r.modelLanding - r.actualLanding));
  const baseErrors = RUNS.map((r) => Math.abs(r.baseLanding - r.actualLanding));

  test("landing error beats the 24 h-rate baseline on median AND P90", () => {
    const modelMed = median(modelErrors);
    const modelP90 = quantile(modelErrors, 0.9);
    const baseMed = median(baseErrors);
    const baseP90 = quantile(baseErrors, 0.9);
    // P90 of 81 numbers is one order statistic, not a decile average — it moves
    // in visible steps and should be read as "the bad end", not as a precise
    // quantity.
    console.log(
      `landing error over ${RUNS.length} predictions (pp of the weekly cap):\n` +
        `  burst persistence  median ${modelMed.toFixed(1)}  P90 ${modelP90.toFixed(1)}\n` +
        `  24 h-rate baseline median ${baseMed.toFixed(1)}  P90 ${baseP90.toFixed(1)}`,
    );
    expect(modelMed).toBeLessThanOrEqual(10.0);
    expect(modelP90).toBeLessThanOrEqual(28.0);
    expect(modelMed).toBeLessThan(baseMed);
    expect(modelP90).toBeLessThan(baseP90);
  });

  test("the projected curve tracks the week at +24 h and +72 h", () => {
    const horizon = (hours: number) => {
      const errs: number[] = [];
      for (const r of RUNS) {
        const t = r.nowMs + hours * HOUR;
        if (t > r.ctx.resetMs) continue;
        const actual = sumHourly(hourly, r.ctx.windowStartMs, t) / USD_PER_PCT;
        errs.push(Math.abs(percentAt(r.points, t) - actual));
      }
      return { med: median(errs), n: errs.length };
    };
    const h24 = horizon(24);
    const h72 = horizon(72);
    console.log(
      `horizon error (median |projected - actual| cumulative pp):\n` +
        `  +24 h ${h24.med.toFixed(1)} (n=${h24.n})   +72 h ${h72.med.toFixed(1)} (n=${h72.n})`,
    );
    expect(h24.n).toBe(72);
    expect(h72.n).toBe(48);
    expect(h24.med).toBeLessThanOrEqual(8);
    expect(h72.med).toBeLessThanOrEqual(18);
  });

  // THE BAND'S GATE, and it is a gate now: the band ships in the weekly
  // payload, so `likely X–Y%` is a claim a reader acts on.
  //
  // Read the three numbers in the right order. Pooled coverage and the per-week
  // table are computed on the SHIPPED constants, which were fitted to these same
  // three weeks — they are in-sample regression guards, not evidence. The
  // evidence is the leave-one-week-out block: derive the two error quantiles
  // from two weeks, score the third, rotate. Only that one bounds the derivation
  // step. And with three week-clusters the standard error on a pooled figure is
  // of order 0.19, so a pooled number scraping past 0.70 proves little on its
  // own — hence the worst-week and worst-holdout floors beside it.
  test("the band covers its nominal interval, in sample and out, at a usable width", () => {
    const hit = (r: Run, lo: number, hi: number) =>
      r.actualLanding >= lo && r.actualLanding <= hi;
    const coverage = (rows: Run[]) =>
      rows.filter((r) => hit(r, r.bandLoLanding, r.bandHiLanding)).length / rows.length;

    const pooled = coverage(RUNS);
    const perWeek = WEEKS.map((w) => ({ k: w.k, cov: coverage(RUNS.filter((r) => r.week === w.k)) }));
    // Which side the misses fall on. A band that covers from one side only is a
    // one-tailed interval wearing a two-tailed label, and the asymmetry here is
    // the whole reason the two edges take different error quantiles.
    let missLo = 0;
    let missHi = 0;
    for (const r of RUNS) {
      if (r.actualLanding < r.bandLoLanding) missLo += 1;
      else if (r.actualLanding > r.bandHiLanding) missHi += 1;
    }
    const spans = RUNS.map((r) => r.bandHiLanding - r.bandLoLanding);
    const medianSpan = median(spans);

    // Out of sample. The folds are DERIVED HERE, live, from the held-out split's
    // own errors — a pasted fold literal would be the in-sample number wearing a
    // holdout's name.
    const lowo = WEEKS.map((w) => {
      const spread = deriveBandSpread(RUNS.filter((r) => r.week !== w.k).map((r) => r.err));
      const rows = RUNS.filter((r) => r.week === w.k);
      const hits = rows.filter((r) => {
        const [lo, hi] = landingInterval(band(r.ctx, r.pr, spread));
        return hit(r, lo, hi);
      }).length;
      return { k: w.k, spread, cov: hits / rows.length };
    });

    // The resampler alone, unchanged and still printed: it is the `projection ===
    // null` read (no error term, day-edge grid), and it is the number that says
    // how much of the interval the error term is carrying.
    //
    // PER WEEK AS WELL AS POOLED, because the pooled 0.395 is not the pathology
    // — week −3's 0.07 is, and it is the figure on record in the plan. A pooled
    // line alone would let that week drift back toward the others (or away from
    // them) with nothing printed to notice it.
    const rawHit = (r: Run) => {
      const [lo, hi] = landingInterval(band(r.ctx, null));
      return hit(r, lo, hi);
    };
    const rawCov = RUNS.filter(rawHit).length / RUNS.length;
    const rawPerWeek = WEEKS.map((w) => {
      const rows = RUNS.filter((r) => r.week === w.k);
      return `week -${w.k} ${(rows.filter(rawHit).length / rows.length).toFixed(2)}`;
    });

    // Non-gating: the gate validates the TERMINAL landing interval only. The
    // interior shares the construction (same draws, same quadrature, tapered by
    // the resampler's growth fraction) but the error quantiles it is widened by
    // are a landing spread, so the interior claim is printed rather than gated.
    const interior = (hours: number) => {
      let n = 0;
      let inside = 0;
      for (const r of RUNS) {
        const t = r.nowMs + hours * HOUR;
        if (t > r.ctx.resetMs) continue;
        const actual = sumHourly(hourly, r.ctx.windowStartMs, t) / USD_PER_PCT;
        n += 1;
        if (actual >= percentAt(r.bnd.lo, t) && actual <= percentAt(r.bnd.hi, t)) inside += 1;
      }
      return `${(inside / n).toFixed(2)} (n=${n})`;
    };

    console.log(
      `band coverage — actual landing inside P10-P90, ${RUNS.length} predictions.\n` +
        `construction: per-instant emission on the projection's own grid; one pool draw per\n` +
        `  calendar day; resampler median shifted onto the curve; half-widths taken AFTER the\n` +
        `  usedPercentage clamp; error term (P10 ${BAND_ERR_P10_PP.toFixed(2)} on hi, ` +
        `P90 ${BAND_ERR_P90_PP.toFixed(2)} on lo) tapered by\n` +
        `  the resampler's growth fraction and combined in quadrature; clamp re-applied;\n` +
        `  running max per edge (both edges are quantile paths of a cumulative quantity).\n` +
        `  in sample: pooled ${pooled.toFixed(3)}  ` +
        perWeek.map((w) => `week -${w.k} ${w.cov.toFixed(2)}`).join("  ") +
        `\n  leave-one-week-out: ` +
        lowo
          .map(
            (w) =>
              `holdout -${w.k} ${w.cov.toFixed(2)} ` +
              `(from P10 ${w.spread.errP10.toFixed(2)} / P90 ${w.spread.errP90.toFixed(2)})`,
          )
          .join("  ") +
        `\n  resampler alone: pooled ${rawCov.toFixed(3)}  ${rawPerWeek.join("  ")}\n` +
        `  misses: ${missLo} below lo, ${missHi} above hi   ` +
        `median landing span ${medianSpan.toFixed(1)} pp\n` +
        `  interior (NOT gated): +24 h ${interior(24)}   +72 h ${interior(72)}`,
    );

    expect(pooled).toBeGreaterThanOrEqual(0.7);
    for (const w of perWeek) expect(w.cov).toBeGreaterThanOrEqual(0.5);
    for (const w of lowo) expect(w.cov).toBeGreaterThanOrEqual(0.5);
    // The registered width bar: wider than this on a 0-100 gauge and `likely
    // 40-81%` is a claim nobody can act on.
    expect(medianSpan).toBeLessThanOrEqual(45);
  });

  test("the band contains its own curve, between the vertices as well as on them", () => {
    // Measured before per-instant emission: 49 of the 81 runs had a projection
    // point outside its own band, by up to 2.79 pp, because the polygon's linear
    // interior cut the corner of a flat night into a steep morning.
    //
    // The vertex check alone is tautological now that lo/hi are emitted at the
    // curve's own instants — which is exactly why the interpolated sample is
    // here too: it is the assertion that fails if the grid ever coarsens back.
    let worstVertex = 0;
    let worstInterior = 0;
    for (const r of RUNS) {
      for (const [t, pct] of r.pr.points) {
        worstVertex = Math.max(
          worstVertex,
          percentAt(r.bnd.lo, t) - pct,
          pct - percentAt(r.bnd.hi, t),
        );
      }
      for (let i = 1; i < r.pr.points.length; i++) {
        const t0 = r.pr.points[i - 1]![0];
        const t1 = r.pr.points[i]![0];
        // Five sub-hour probes per segment: the grid is hourly, so these are
        // 10-minute samples of the drawn polygon against the drawn curve.
        for (let f = 1; f < 6; f++) {
          const t = t0 + ((t1 - t0) * f) / 6;
          const y = percentAt(r.pr.points, t);
          worstInterior = Math.max(
            worstInterior,
            percentAt(r.bnd.lo, t) - y,
            y - percentAt(r.bnd.hi, t),
          );
        }
      }
    }
    expect(worstVertex).toBeLessThanOrEqual(1e-9);
    expect(worstInterior).toBeLessThanOrEqual(1e-9);
  });
});
