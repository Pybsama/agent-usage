import { expect, test, describe } from "bun:test";
import {
  cacheHitRatio,
  columnFacts,
  cumPctAt,
  darkSpansIn,
  dayAxisTicks,
  evenBurnPct,
  fillingFlags,
  firstBucketPartial,
  fmtMsgsPerMin,
  fmtPct,
  msgsPerMin,
  outputShare,
  rateNowSpanMinutes,
  rateNowTrailing,
  settledIndices,
  smoothedPerHour,
  smoothingSpanMinutes,
  smoothingWindowBuckets,
  sumSettled,
  trailingRateBuckets,
  weekBasisAt,
  weeklyBudgetFor,
  weeklyOverlayFor,
  weekSegments,
  weekStartOf,
  DARK_SHADING_MAX_BUCKET_MINUTES,
  RATE_NOW_SPAN_MINUTES,
  WEEK_MS,
  WEEK_MINUTES,
  type BucketComponents,
} from "../src/series";
import type { Limits, LimitWindow } from "../src/liveview";

const ms = (iso: string) => Date.parse(iso);

describe("smoothingWindowBuckets / smoothingSpanMinutes", () => {
  test("1h view (2-min buckets): ~15 min → 8 buckets, 16-min span", () => {
    expect(smoothingWindowBuckets(2)).toBe(8); // round(15/2) = round(7.5) = 8
    expect(smoothingSpanMinutes(2)).toBe(16);
  });
  test("24h view (30-min buckets): rounds to 1 — NO cross-bucket smoothing", () => {
    expect(smoothingWindowBuckets(30)).toBe(1); // round(0.5) = 1
    // The actual span is then a single 30-min bucket, not the hardcoded 15 the
    // old caption claimed (item 1).
    expect(smoothingSpanMinutes(30)).toBe(30);
  });
  test("never below 1", () => {
    expect(smoothingWindowBuckets(60)).toBe(1); // round(0.25) = 0 → clamped to 1
  });
});

describe("smoothedPerHour: per-hour conversion", () => {
  test("2-min buckets, per-bucket rate: a $6 bucket over 2 min → $180/h", () => {
    expect(smoothedPerHour([6, 12], 2, 1, false)).toEqual([180, 360]);
  });
  test("2-min buckets smoothed over 8: constant input → constant rate", () => {
    // Two $6 buckets: i=0 is 6 over 2min (180/h); i=1 averages 12 over 4min
    // (also 180/h). The rolling mean over real elapsed hours stays flat.
    expect(smoothedPerHour([6, 6], 2, 8, false)).toEqual([180, 180]);
  });
  test("30-min buckets, per-bucket: $10 over 30 min → $20/h", () => {
    expect(smoothedPerHour([10, 20, 0], 30, 1, false)).toEqual([20, 40, 0]);
  });
});

describe("smoothedPerHour: partial-first-bucket rule (item 2)", () => {
  test("dropFirst excludes bucket 0 from its own point AND every window", () => {
    // The oversized [0] value (a partial span the grid floored below sinceIso)
    // must never inflate a later rolling mean, and its own point is null.
    const out = smoothedPerHour([100, 10, 20], 2, 8, true);
    expect(out[0]).toBeNull();
    // i=1: only bucket 1 (10) over 2 min → 300/h; bucket 0 excluded.
    expect(out[1]).toBe(300);
    // i=2: buckets 1+2 (30) over 4 min → 450/h; still no bucket 0.
    expect(out[2]).toBe(450);
  });
  test("dropFirst=false keeps bucket 0 (contrast)", () => {
    const out = smoothedPerHour([100, 10, 20], 2, 8, false);
    expect(out[0]).toBe(3000); // 100 over 2 min = 3000/h
  });
});

describe("fillingFlags + settledIndices share one boundary (with the shading)", () => {
  const gen = ms("2026-07-03T12:00:00.000Z");
  const starts = [
    ms("2026-07-03T11:00:00.000Z"),
    ms("2026-07-03T11:30:00.000Z"), // ends 12:00 > 11:50 → filling
    ms("2026-07-03T11:20:00.000Z"), // ends 11:50, NOT > 11:50 → settled
  ];
  test("a bucket is 'filling' iff its end reaches past generatedAt − 10 min", () => {
    // Sorted example for clarity: only the bucket whose end passes the cutoff.
    const flags = fillingFlags(
      [ms("2026-07-03T11:00:00.000Z"), ms("2026-07-03T11:20:00.000Z"), ms("2026-07-03T11:30:00.000Z")],
      gen,
      30,
    );
    expect(flags).toEqual([false, false, true]);
  });
  test("cutoff is strict: a bucket ending exactly at the cutoff is settled", () => {
    expect(fillingFlags([starts[2]!], gen, 30)).toEqual([false]);
  });
  test("settledIndices drops the filling tail — the same flags feed the shading", () => {
    const flags = [false, false, true];
    expect(settledIndices(flags, false)).toEqual([0, 1]);
  });
  test("settledIndices also drops the partial first bucket when dropFirst", () => {
    expect(settledIndices([false, false, true], true)).toEqual([1]);
  });
  test("all-filling window → no settled buckets", () => {
    expect(settledIndices([true, true, true], false)).toEqual([]);
  });
});

describe("firstBucketPartial", () => {
  test("true when the floored slot start precedes sinceIso", () => {
    expect(firstBucketPartial(ms("2026-07-03T11:58:00.000Z"), ms("2026-07-03T12:00:00.000Z"))).toBe(true);
  });
  test("false when the window starts exactly on a slot boundary", () => {
    const t = ms("2026-07-03T12:00:00.000Z");
    expect(firstBucketPartial(t, t)).toBe(false);
  });
});

describe("stat reducers", () => {
  const b = (o: Partial<BucketComponents>): BucketComponents => ({
    input: 0, output: 0, cacheRead: 0, messages: 0, tokens: 0, ...o,
  });
  const buckets = [
    b({ input: 100, output: 10, cacheRead: 900, messages: 2, tokens: 1010 }),
    b({ input: 200, output: 20, cacheRead: 1800, messages: 4, tokens: 2020 }),
    b({ input: 999, output: 999, cacheRead: 999, messages: 99, tokens: 9999 }), // filling, excluded
  ];

  test("sumSettled folds only the settled indices, with elapsed minutes", () => {
    const t = sumSettled(buckets, [0, 1], 30);
    expect(t).toEqual({ input: 300, output: 30, cacheRead: 2700, messages: 6, tokens: 3030, minutes: 60 });
  });

  test("cacheHitRatio = cacheRead / (input + cacheRead)", () => {
    const t = sumSettled(buckets, [0, 1], 30);
    expect(cacheHitRatio(t)).toBeCloseTo(2700 / 3000, 12); // 0.9
  });
  test("cacheHitRatio → null when there are no reads (divide-by-zero)", () => {
    expect(cacheHitRatio(sumSettled([], [], 30))).toBeNull();
  });

  test("outputShare = output / tokens", () => {
    const t = sumSettled(buckets, [0, 1], 30);
    expect(outputShare(t)).toBeCloseTo(30 / 3030, 12);
  });
  test("outputShare → null with no tokens", () => {
    expect(outputShare(sumSettled([], [], 30))).toBeNull();
  });

  test("msgsPerMin = messages / settled minutes", () => {
    const t = sumSettled(buckets, [0, 1], 30);
    expect(msgsPerMin(t)).toBeCloseTo(6 / 60, 12); // 0.1
  });
  test("msgsPerMin → null over an empty settled window", () => {
    expect(msgsPerMin(sumSettled([], [], 30))).toBeNull();
  });
});

describe("rateNowTrailing: the now-rate over a fixed 3h", () => {
  test("the bucket ladder's sub-day rungs all resolve to exactly 3 h", () => {
    // 2/5/10/15/30/60 are `seriesBucketMinutes`' rungs for the ≤7d windows.
    for (const [bucket, n] of [
      [2, 90],
      [5, 36],
      [10, 18],
      [15, 12],
      [30, 6],
      [60, 3],
    ] as const) {
      expect(trailingRateBuckets(bucket)).toBe(n);
      expect(n * bucket).toBe(RATE_NOW_SPAN_MINUTES);
    }
  });

  test("THE GUARD: a bucket wider than the span keeps the last settled bucket", () => {
    // Unguarded this is `round(180/1440) = 0` buckets — and `slice(-0)` is
    // `slice(0)`, i.e. the WHOLE settled array, so the failure is a plausible
    // wrong number rather than a visible $0.00/h: the 30d/1y views would quote
    // the mean over the entire window as "now" ($17.08/h against the last
    // settled day's $21.93/h, measured on the real 30d window 2026-08-09).
    expect(trailingRateBuckets(1440)).toBe(1);
    expect(trailingRateBuckets(10080)).toBe(1);
    // $24 in the last settled day = $1/h, and the day before it is not averaged
    // in — which is exactly what the unguarded whole-array form would do
    // ($72 over 2 days = $1.50/h).
    expect(rateNowTrailing([48, 24], [0, 1], 1440)).toBeCloseTo(1, 12);
  });

  test("one quiet hour cannot swing the figure by an order of magnitude", () => {
    // THE REASON THIS EXISTS, as a made-up grid in the shape the real one had:
    // hourly buckets, two busy hours and then a quiet one. Last-settled-bucket
    // reads the quiet hour alone; the trailing 3 h reads what the last three
    // hours actually cost. (The measurement itself is on the real week and
    // lives in `RATE_NOW_SPAN_MINUTES`' docblock.)
    const cols = [1, 1, 1, 4.62, 4.61, 0.1];
    const settled = [0, 1, 2, 3, 4, 5];
    expect(rateNowTrailing(cols, settled, 60)).toBeCloseTo(9.33 / 3, 6);
    // The OLD form, expressed in this same function by shrinking the span to
    // one bucket: the quiet hour alone, $0.10/h — 31x under the trailing 3 h.
    expect(rateNowTrailing(cols, settled, 60, 60)).toBeCloseTo(0.1, 12);
  });

  test("only SETTLED columns count, and only the trailing ones of those", () => {
    // Index 5 is still filling and index 0 is the partial oldest bucket: both
    // are absent from `settled`, so neither reaches the sum or the divisor.
    const cols = [99, 1, 2, 3, 4, 99];
    expect(rateNowTrailing(cols, [1, 2, 3, 4], 60)).toBeCloseTo((2 + 3 + 4) / 3, 12);
  });

  test("a window shorter than the span divides by what it HAS", () => {
    // Two settled hours, not three: $6 over 2 h is $3/h, never $2/h.
    expect(rateNowTrailing([3, 3], [0, 1], 60)).toBeCloseTo(3, 12);
    expect(rateNowSpanMinutes(60, 2)).toBe(120);
    expect(rateNowSpanMinutes(60, 9)).toBe(180);
    expect(rateNowSpanMinutes(1440, 9)).toBe(1440);
  });

  test("→ null when there is no settled bucket (never a filling fallback)", () => {
    expect(rateNowTrailing([1, 2, 3], [], 60)).toBeNull();
  });
});

describe("columnFacts: what the hover readout is told", () => {
  const cols = [1, 2, 3, 4];
  // Every column settled and no partial edge — the plain case the older
  // assertions were written against.
  const all = { settled: [0, 1, 2, 3], dropFirst: false };

  test("the running total is inclusive of the hovered column", () => {
    expect(columnFacts(cols, 2, { budget: null, ...all }).running).toBe(6);
    expect(columnFacts(cols, 0, { budget: null, ...all }).running).toBe(1);
    expect(columnFacts(cols, 3, { budget: null, ...all }).running).toBe(10);
  });

  test("with a weekly budget the share is OF THE WEEK — the line's own divisor", () => {
    const f = columnFacts(cols, 3, { budget: 1000, ...all });
    expect(f.basis).toBe("week");
    expect(f.sharePct).toBeCloseTo(0.4, 12); // 4 of a 1000 budget
  });

  test("without one it falls back to the visible window's total", () => {
    const f = columnFacts(cols, 3, { budget: null, ...all });
    expect(f.basis).toBe("window");
    expect(f.sharePct).toBeCloseTo(40, 12); // 4 of 10 in the window
  });

  test("a zero denominator is null, not a division by zero", () => {
    expect(
      columnFacts([0, 0], 1, { budget: null, settled: [0, 1], dropFirst: false }).sharePct,
    ).toBeNull();
    // a 0 budget is no budget
    expect(columnFacts(cols, 1, { budget: 0, ...all }).basis).toBe("window");
  });

  test("the window denominator is the SETTLED total, not the whole grid", () => {
    // Index 3 is still filling, so the four header stats never see it. If the
    // readout's denominator did, a column's share would shrink under the reader
    // as the tail landed: 3 of 10 (30%) drifting to 3 of 6 (50%) is the same
    // column reported two ways within one refresh.
    const f = columnFacts(cols, 2, { budget: null, settled: [0, 1, 2], dropFirst: false });
    expect(f.basis).toBe("window");
    expect(f.sharePct).toBeCloseTo(50, 12); // 3 of the settled 1+2+3
  });

  test("a still-filling column is still quoted at its OWN value", () => {
    // Hovering the filling tail has to say something; the readout's "faded:
    // still filling in" clause is what qualifies it, not a blank.
    const f = columnFacts(cols, 3, { budget: null, settled: [0, 1, 2], dropFirst: false });
    expect(f.value).toBe(4);
    expect(f.running).toBe(10);
    expect(f.sharePct).toBeCloseTo((4 / 6) * 100, 12);
  });

  test("dropFirst: the running total skips the partial oldest bucket", () => {
    // The panel excludes that bucket from the line, the settled set and every
    // stat — a running total that counted it would be the one figure on the
    // page that did.
    const f = columnFacts(cols, 2, { budget: null, settled: [1, 2, 3], dropFirst: true });
    expect(f.running).toBe(5); // 2 + 3, never the dropped 1
    expect(f.sharePct).toBeCloseTo((3 / 9) * 100, 12); // 2 + 3 + 4 settled
  });

  test("dropFirst: hovering the dropped column itself gets NO derived figures", () => {
    // The column is still drawn and still hoverable. Quoting it like any other
    // one printed its own value beside a running total that starts AFTER it,
    // and a share of a denominator it is not in: this exact call returned
    // {value: 100, running: 0, sharePct: 1666.67} — "$100.00 · $0.00 so far ·
    // 1666.7% of the window" under one cursor.
    const f = columnFacts([100, 1, 2, 3], 0, { budget: null, settled: [1, 2, 3], dropFirst: true });
    expect(f.value).toBe(100); // its own value is the one honest figure
    expect(f.running).toBeNull();
    expect(f.sharePct).toBeNull();
  });

  test("dropFirst: a weekly budget does not resurrect the dropped column's share", () => {
    // The week basis has a denominator that does not depend on the settled set,
    // so an early return is the only thing keeping the share off this column.
    const f = columnFacts([100, 1, 2, 3], 0, { budget: 1000, settled: [1, 2, 3], dropFirst: true });
    expect(f.sharePct).toBeNull();
    expect(f.running).toBeNull();
  });
});

describe("weekBasisAt: which columns may be quoted 'of the week'", () => {
  // A 7d window straddling a reset: an older REBASED segment, then the live one.
  const segs = [
    { weekStart: 0, weekEnd: 1, from: 0, to: 1, cum: [10, 20], offset: 0, anchored: false, partial: true },
    { weekStart: 0, weekEnd: 1, from: 2, to: 3, cum: [5, 9], offset: 0, anchored: true, partial: false },
  ];
  test("a rebased segment's columns get the WINDOW basis, like `cumPctAt`", () => {
    expect(weekBasisAt(segs, 0)).toBe(false);
    expect(weekBasisAt(segs, 1)).toBe(false);
    // The two agree column for column — the share and the "week at N%" clause
    // appear and disappear together, never one without the other.
    expect(cumPctAt(segs, 0)).toBeNull();
  });
  test("the anchored week's columns keep it", () => {
    expect(weekBasisAt(segs, 2)).toBe(true);
    expect(weekBasisAt(segs, 3)).toBe(true);
  });
  test("no segments, or a column outside them all, is not a week", () => {
    expect(weekBasisAt(null, 0)).toBe(false);
    expect(weekBasisAt([], 0)).toBe(false);
    expect(weekBasisAt(segs, 9)).toBe(false);
  });
});

describe("cumPctAt: the level the drawn line is at", () => {
  const segs = [
    { weekStart: 0, weekEnd: 1, from: 0, to: 1, cum: [10, 20], offset: 0, anchored: false, partial: true },
    { weekStart: 0, weekEnd: 1, from: 2, to: 3, cum: [5, 9], offset: 0, anchored: true, partial: false },
  ];
  test("reads the segment's own curve at that column", () => {
    expect(cumPctAt(segs, 2)).toBe(5);
    expect(cumPctAt(segs, 3)).toBe(9);
  });
  test("a REBASED segment reports nothing — its level is not an absolute %", () => {
    expect(cumPctAt(segs, 0)).toBeNull();
    expect(cumPctAt(segs, 1)).toBeNull();
  });
  test("a column in no segment is null", () => {
    expect(cumPctAt(segs, 9)).toBeNull();
    expect(cumPctAt([], 0)).toBeNull();
  });
});

describe("darkSpansIn: quiet hours clipped to the visible window", () => {
  const H = 3600_000;
  test("ranges outside the window drop; a straddling one is cut at the edge", () => {
    const dark: Array<[number, number]> = [
      [0, 2 * H], // wholly before
      [4 * H, 6 * H], // straddles the left edge
      [8 * H, 9 * H], // inside
      [11 * H, 20 * H], // straddles the right edge
      [30 * H, 31 * H], // wholly after
    ];
    expect(darkSpansIn(dark, 5 * H, 12 * H)).toEqual([
      [5 * H, 6 * H],
      [8 * H, 9 * H],
      [11 * H, 12 * H],
    ]);
  });
  test("a range touching an edge with zero width is dropped, not drawn", () => {
    expect(darkSpansIn([[2 * H, 5 * H]], 5 * H, 9 * H)).toEqual([]);
  });
  test("an older server's payload carries no `dark` at all — that is no shading", () => {
    expect(darkSpansIn(undefined, 0, H)).toEqual([]);
    expect(darkSpansIn([], 0, H)).toEqual([]);
  });
  test("the shading rung stops below the 30d window's 1440-min buckets", () => {
    // Pinned exactly, plus the boundary a reader can actually reach: the ladder
    // (`seriesBucketMinutes`) only emits 2/5/10/15/30/60/1440/10080, so nothing
    // on the overview ever lands between 60 and 1440 and the constant's own
    // value is only observable through the `?bucket=` override.
    expect(DARK_SHADING_MAX_BUCKET_MINUTES).toBe(720);
    expect(60).toBeLessThanOrEqual(DARK_SHADING_MAX_BUCKET_MINUTES); // on at 60-min
    expect(1440).toBeGreaterThan(DARK_SHADING_MAX_BUCKET_MINUTES); // off at 1440-min
  });

  // --- weekly tiling (the shading covered only the current weekly window) ----
  const WEEK = 7 * 24 * H;
  test("the pattern tiles BACKWARD: a grid older than the payload is still shaded", () => {
    // The payload spans one weekly limit window. This grid ends inside it and
    // reaches a week further back — where every column used to go unshaded
    // under a caption promising the opposite (measured live: the first 63 of
    // 169 hours, two whole nights).
    const dark: Array<[number, number]> = [[100 * H, 108 * H]]; // one night in the live week
    expect(darkSpansIn(dark, 100 * H - WEEK, 109 * H)).toEqual([
      [100 * H - WEEK, 108 * H - WEEK], // the same night, one week earlier
      [100 * H, 108 * H],
    ]);
  });
  test("a tiled copy is clipped at the grid's edges exactly as the original is", () => {
    const dark: Array<[number, number]> = [[100 * H, 108 * H]];
    // Left edge cuts into last week's copy; right edge cuts into this week's.
    expect(darkSpansIn(dark, 104 * H - WEEK, 102 * H)).toEqual([
      [104 * H - WEEK, 108 * H - WEEK],
      [100 * H, 102 * H],
    ]);
  });
  test("a tiled copy that only TOUCHES an edge is dropped, like an untiled one", () => {
    const dark: Array<[number, number]> = [[100 * H, 108 * H]];
    // The grid starts exactly where last week's copy ends: zero width, no rect.
    expect(darkSpansIn(dark, 108 * H - WEEK, 109 * H - WEEK)).toEqual([]);
  });
  test("abutting tiles merge, so no hairline seam is drawn between them", () => {
    // A range covering a whole week: its copies meet end-to-end.
    const dark: Array<[number, number]> = [[0, WEEK]];
    expect(darkSpansIn(dark, -WEEK, WEEK)).toEqual([[-WEEK, WEEK]]);
  });
});

describe("fmtPct: false-100% guard (item 8)", () => {
  test("ordinary values: plain integer percent", () => {
    expect(fmtPct(0)).toBe("0%");
    expect(fmtPct(0.5)).toBe("50%");
    expect(fmtPct(0.99)).toBe("99%");
    expect(fmtPct(0.994)).toBe("99%"); // rounds to 99, below the guard band
  });
  test("only an exact 1 ever prints 100%", () => {
    expect(fmtPct(1)).toBe("100%");
  });
  test("≥99.5% but <100 never rounds up to a false 100%", () => {
    expect(fmtPct(0.995)).toBe("99.5%"); // Math.round would say 100%
    expect(fmtPct(0.999)).toBe("99.9%");
    expect(fmtPct(0.9999)).toBe("99.99%");
    expect(fmtPct(0.99993)).toBe("99.99%"); // truncated, never carried to 100
    expect(fmtPct(0.9999999)).toBe("99.99%");
  });
  test("null / non-finite → the em-dash placeholder", () => {
    expect(fmtPct(null)).toBe("—");
    expect(fmtPct(NaN)).toBe("—");
  });
});

describe("fmtMsgsPerMin", () => {
  test("one decimal under 10, whole number at/above 10", () => {
    expect(fmtMsgsPerMin(5.5)).toBe("5.5");
    expect(fmtMsgsPerMin(0.1)).toBe("0.1");
    expect(fmtMsgsPerMin(12.3)).toBe("12");
  });
  test("null → em-dash", () => {
    expect(fmtMsgsPerMin(null)).toBe("—");
  });
});

// --- dayAxisTicks -------------------------------------------------------------
//
// THE FIXTURES ARE EPOCH-FLOORED, and that is the whole point of this block.
// Production grids come off `CAST(unixepoch(timestamp)/? AS INTEGER)`
// (`store.recentByModelBuckets`) and `Math.floor(t / step)` (`concurrency.ts`),
// so at 60-min buckets every column starts on a UTC hour — which is a local
// `:30` in India and Adelaide and a `:45` in Nepal and Chatham. The first
// version of this block built its grids by adding a fixed offset to a LOCAL
// midnight, which is wall-clock-aligned in every zone; it passed 35 assertions
// under `TZ=Asia/Kolkata` while the real grid there produced ZERO hour ticks.
describe("dayAxisTicks", () => {
  const HOUR = 3_600_000;

  /** The dense grid a window ending at `endIso` really produces, epoch-floored. */
  const grid = (endIso: string, spanMinutes: number, bucketMinutes: number): number[] => {
    const b = bucketMinutes * 60_000;
    const end = Date.parse(endIso);
    const first = Math.floor((end - spanMinutes * 60_000) / b) * b;
    const cols = Math.floor(end / b) - first / b + 1;
    return Array.from({ length: cols }, (_, i) => first + i * b);
  };

  /**
   * Run `fn` with the process in `tz`, then put the zone back — the same helper
   * `test/webclient.test.ts` uses for its DST axis block, restored by NAME
   * because `process.env.TZ` is unset in a normal run and unset is not a value.
   */
  function inZone<T>(tz: string, fn: () => T): T {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    process.env.TZ = tz;
    try {
      return fn();
    } finally {
      process.env.TZ = zone;
    }
  }

  const WEEK_END = "2026-08-08T11:23:00.000Z";
  /** The pitch a 169-column week gets in the main column: (720−44−34)/169. */
  const WEEK_STEP = 3.8;

  test("a full week at the ≤7d rung: 169 columns, 7 midnights, 6-hourly ticks", () => {
    inZone("Europe/Oslo", () => {
      const g = grid(WEEK_END, 10080, 60);
      expect(g).toHaveLength(169);
      const a = dayAxisTicks(g, 60, WEEK_STEP);
      expect(a).not.toBeNull();
      // Seven local midnights in a week, one separator each, 24 columns apart.
      expect(a!.separators).toHaveLength(7);
      expect(a!.separators.map((s, i) => s - (a!.separators[i - 1] ?? s - 24))).toEqual(
        Array(7).fill(24),
      );
      // 4 ticks a day over 7 days, at the local hours the step names.
      expect(a!.hourTicks).toHaveLength(28);
      expect([...new Set(a!.hourTicks.map((t) => t.hour))].sort((x, y) => x - y)).toEqual([
        0, 6, 12, 18,
      ]);
      // Every separator carries the day's own `00` under it: the two are chosen
      // by the same crossing rule, so the rule and its label cannot drift apart.
      const at = new Map(a!.hourTicks.map((t) => [t.index, t.hour]));
      expect(a!.separators.filter((s) => at.get(s) !== 0)).toEqual([]);
      // Eight runs: six whole local days plus the partial one at each end. At
      // this pitch a name needs ⌈32/3.8⌉ = 9 columns, and all eight clear it, so
      // every run is named — `days` mirrors the runs the separators cut.
      const edges = [0, ...a!.separators, g.length];
      const runs = edges.slice(1).map((to, i) => to - edges[i]!);
      expect(runs.slice(1, -1)).toEqual(Array(6).fill(24));
      expect(a!.days.map((d) => d.to - d.from)).toEqual(runs);
      expect(a!.days[0]!.startMs).toBe(g[a!.days[0]!.from]!);
    });
  });

  // THE BUG THIS BLOCK EXISTS FOR. Every column of an epoch-floored 60-min grid
  // starts on a local :30 in Kolkata and :45 in Kathmandu, so an exact-`:00`
  // test labelled none of them: those viewers got weekday names, separators, and
  // no time of day at all — strictly less than the quartile labels they had.
  test("a half-hour or three-quarter-hour UTC offset still gets its hour ticks", () => {
    for (const tz of ["Asia/Kolkata", "Asia/Kathmandu", "America/St_Johns", "Pacific/Chatham"]) {
      const a = inZone(tz, () => dayAxisTicks(grid(WEEK_END, 10080, 60), 60, WEEK_STEP));
      expect(`${tz}: ${a?.hourTicks.length}`).toBe(`${tz}: 28`);
      expect(`${tz}: ${a?.separators.length}`).toBe(`${tz}: 7`);
    }
  });

  test("a local day of 23 or 25 hours is one run, and still carries its 00", () => {
    // Europe/Oslo 2026-10-25 falls back (02:00 CEST → 01:00 CET, a 25-hour day)
    // and 2026-03-29 springs forward (a 23-hour one). The run lengths are the
    // assertion: a day that is not 24 columns is exactly what a wall-clock rule
    // gets wrong, and `days` must still name it.
    const runs = (endIso: string): number[] =>
      inZone("Europe/Oslo", () => {
        const g = grid(endIso, 10080, 60);
        const a = dayAxisTicks(g, 60, WEEK_STEP)!;
        const edges = [0, ...a.separators, g.length];
        return edges.slice(1).map((to, i) => to - edges[i]!);
      });
    expect(runs("2026-10-28T00:00:00.000Z")).toContain(25);
    expect(runs("2026-04-01T00:00:00.000Z")).toContain(23);
    // A fall-back repeats the local hour 02; with a 6-hourly step no boundary
    // is repeated, and no index is labelled twice either way.
    const a = inZone("Europe/Oslo", () =>
      dayAxisTicks(grid("2026-10-28T00:00:00.000Z", 10080, 60), 60, WEEK_STEP)!,
    );
    expect(new Set(a.hourTicks.map((t) => t.index)).size).toBe(a.hourTicks.length);
  });

  test("a DST transition AT local midnight still labels the day it starts", () => {
    // America/Santiago starts DST at 24:00 and America/Havana at 00:00, so the
    // transition day has no local 00:00 for an equality test to match: those
    // days used to get a separator with nothing under it.
    for (const [tz, end] of [
      ["America/Santiago", "2026-09-10T00:00:00.000Z"],
      ["America/Havana", "2026-03-12T00:00:00.000Z"],
    ] as const) {
      const a = inZone(tz, () => dayAxisTicks(grid(end, 10080, 60), 60, WEEK_STEP))!;
      const at = new Map(a.hourTicks.map((t) => [t.index, t.hour]));
      expect(`${tz}: ${a.separators.filter((s) => at.get(s) !== 0).length}`).toBe(`${tz}: 0`);
    }
  });

  test("a half-hour DST shift mid-grid does not stop the ticks", () => {
    // Australia/Lord_Howe moves by THIRTY minutes, so the local minute of every
    // column changes partway through the week. Equality gave the first four days
    // ticks and then nothing.
    const a = inZone("Australia/Lord_Howe", () =>
      dayAxisTicks(grid("2026-04-08T00:00:00.000Z", 10080, 60), 60, WEEK_STEP),
    );
    expect(a!.hourTicks).toHaveLength(28);
  });

  test("which windows get the day axis, and which keep their quartile labels", () => {
    // The rungs of `seriesBucketMinutes`, each on a span that crosses a local
    // midnight — the case the finer rungs used to take the day axis on. A 1h
    // window at 2-min buckets is not a day, whatever it straddles.
    const MIDNIGHT_CROSSING = "2026-08-05T00:30:00.000Z";
    inZone("UTC", () => {
      for (const [span, bucket] of [
        [60, 2],
        [180, 5],
        [360, 10],
        [720, 15],
      ] as const) {
        const g = grid(MIDNIGHT_CROSSING, span, bucket);
        expect(`${span}m: ${dayAxisTicks(g, bucket, 8)}`).toBe(`${span}m: null`);
      }
      for (const [span, bucket] of [
        [1440, 30],
        [4320, 60],
        [10080, 60],
      ] as const) {
        const a = dayAxisTicks(grid(MIDNIGHT_CROSSING, span, bucket), bucket, 8);
        expect(`${span}m: ${a === null}`).toBe(`${span}m: false`);
      }
      // Above the ladder's ≤7d rung the buckets are days and weeks; a day grid
      // over day columns is one separator per column.
      expect(dayAxisTicks(grid(MIDNIGHT_CROSSING, 43200, 1440), 1440, 8)).toBeNull();
    });
  });

  test("a grid with no midnight in it, and a grid too short to have one", () => {
    inZone("UTC", () => {
      // A 10h span inside one local day at the 30-min rung: no midnight to cut.
      expect(dayAxisTicks(grid("2026-08-05T22:00:00.000Z", 600, 30), 30, 13)).toBeNull();
      expect(dayAxisTicks([], 60, 8)).toBeNull();
      expect(dayAxisTicks([Date.parse("2026-08-05T00:00:00.000Z")], 60, 8)).toBeNull();
    });
  });

  test("no day name and no hour tick is not worth a second axis line", () => {
    inZone("UTC", () => {
      // Two columns across a midnight: one separator, whose own `00` is the one
      // thing on the second line — that earns the taller padding.
      const two = [Date.parse("2026-08-04T23:00:00.000Z"), Date.parse("2026-08-05T00:00:00.000Z")];
      const a = dayAxisTicks(two, 60, 8)!;
      expect(a.days).toEqual([]);
      expect(a.hourTicks).toEqual([{ index: 1, hour: 0 }]);
      // The same pair across a midnight the 6-hourly step does not label — there
      // is no such pair, since every midnight IS a 6-hourly boundary. So the
      // empty case is reached by asking for a day name that cannot fit and an
      // hour step that has already been spent: a run entirely inside one
      // 6-hour block, with the boundary behind the grid's left edge.
      const inside = [
        Date.parse("2026-08-04T01:00:00.000Z"),
        Date.parse("2026-08-04T02:00:00.000Z"),
      ];
      expect(dayAxisTicks(inside, 60, 8)).toBeNull();
    });
  });

  test("a day run too narrow for its own name is left unnamed", () => {
    inZone("UTC", () => {
      // A 24h grid ending at 02:00, so the trailing run is 3 columns. At the
      // weekly pitch a name needs ⌈32/3.8⌉ = 9 columns and that run is dropped;
      // at a 24h window's own pitch (13) it needs 3 and is kept. A COLUMN COUNT
      // cannot express that — the same 3-column run is nameable at one pitch and
      // an overrun at the other, which is the collision `minDayCols` could not
      // see: 3 columns of a 169-column week is an 11-unit slot for a 24-unit
      // "WED", measured against the real `.series-dayname` rule.
      const g = grid("2026-08-05T02:00:00.000Z", 24 * 60, 60);
      const narrow = dayAxisTicks(g, 60, WEEK_STEP)!;
      expect(narrow.days.map((d) => d.to - d.from)).toEqual([22]);
      const wide = dayAxisTicks(g, 60, 13)!;
      expect(wide.days.map((d) => d.to - d.from)).toEqual([22, 3]);
    });
  });
});

// --- The cumulative weekly-budget overlay ------------------------------------

/** A `sevenDay` window carrying just the fields the overlay reads. */
const sevenDay = (estimate: LimitWindow["estimate"]): LimitWindow => ({
  usedPercentage: 75,
  usedPercentageFine: null,
  resetsAt: 0,
  resetsInSeconds: 0,
  windowStartSec: 0,
  estimate,
  pace: null,
});
const estimate = (costBudgetUSD: number, tokenBudget: number) => ({
  costBudgetUSD,
  costRemainingUSD: 0,
  tokenBudget,
  tokenRemaining: 0,
});

describe("weeklyBudgetFor: which overlay the panel draws", () => {
  const est = sevenDay(estimate(3520, 8_000_000_000));

  test("Cost divides by costBudgetUSD, Tokens by tokenBudget", () => {
    // Not "Tokens silently falls back to Cost": the two differ by six orders of
    // magnitude here, so the wrong denominator is a flat line or a wall.
    expect(weeklyBudgetFor(est, "cost", 300)).toBe(3520);
    expect(weeklyBudgetFor(est, "tokens", 300)).toBe(8_000_000_000);
  });

  test("null lim / no sevenDay → the burn line (the project Stats tab's case)", () => {
    expect(weeklyBudgetFor(null, "cost", 300)).toBeNull();
  });

  test("a window wider than a week → the burn line", () => {
    // 7d exactly is still the overlay; a minute more is not.
    expect(weeklyBudgetFor(est, "cost", WEEK_MINUTES)).toBe(3520);
    expect(weeklyBudgetFor(est, "cost", WEEK_MINUTES + 1)).toBeNull();
    expect(weeklyBudgetFor(est, "cost", 30 * 24 * 60)).toBeNull();
  });

  test("no estimate (usedPercentage still 0 early in a week) → the burn line", () => {
    expect(weeklyBudgetFor(sevenDay(null), "cost", 300)).toBeNull();
  });

  test("a zero/non-finite budget is not a denominator", () => {
    expect(weeklyBudgetFor(sevenDay(estimate(0, 0)), "cost", 300)).toBeNull();
    expect(weeklyBudgetFor(sevenDay(estimate(0, 0)), "tokens", 300)).toBeNull();
  });
});

describe("weekStartOf: reset instants march back in 7-day steps", () => {
  const reset = ms("2026-08-11T00:00:00.000Z");
  const derived = reset - WEEK_MS;
  test("the current week is the 7 days below the reported reset", () => {
    expect(weekStartOf(ms("2026-08-10T23:00:00.000Z"), reset, derived)).toBe(derived);
    // Inclusive at its own start.
    expect(weekStartOf(derived, reset, derived)).toBe(derived);
  });
  test("an instant a week earlier lands in the previous window", () => {
    expect(weekStartOf(derived - 1, reset, derived)).toBe(reset - 2 * WEEK_MS);
  });

  test("an out-of-band clamp moves the boundary, and is never re-derived", () => {
    // THE DEFECT this argument exists for: `weeklyWindowFor` clamps the weekly
    // start forward to an out-of-band reset while `resetsAt` stays put, and the
    // gauge's spend is measured from the CLAMPED start. Anything before it was
    // discarded by Anthropic and must not join the week the gauge is counting.
    const clamped = ms("2026-08-09T00:00:00.000Z"); // 2 days below the reset
    expect(weekStartOf(clamped, reset, clamped)).toBe(clamped);
    expect(weekStartOf(clamped + 3600_000, reset, clamped)).toBe(clamped);
    // The cut-off remainder is its own window, not the live one.
    expect(weekStartOf(clamped - 1, reset, clamped)).toBe(derived);
    expect(weekStartOf(derived - 1, reset, clamped)).toBe(reset - 2 * WEEK_MS);
  });
});

describe("evenBurnPct: the diagonal the shading is measured against", () => {
  const start = ms("2026-08-04T00:00:00.000Z");
  const end = start + WEEK_MS;
  test("0 at the window's start, 100 at its end, 50 at the midpoint", () => {
    expect(evenBurnPct(start, start, end)).toBeCloseTo(0, 10);
    expect(evenBurnPct(end, start, end)).toBeCloseTo(100, 10);
    expect(evenBurnPct(start + WEEK_MS / 2, start, end)).toBeCloseTo(50, 10);
    // A day in is a seventh of the week — the whole judgment the shading makes.
    expect(evenBurnPct(start + 86_400_000, start, end)).toBeCloseTo(100 / 7, 10);
  });
  test("a clamped week spends the same 100% over a shorter span", () => {
    // An out-of-band clamp two days before the reset: even burn still reaches
    // 100 AT the reset, not at `weekStart + 7d` (which is past it).
    const shortEnd = start + 2 * 86_400_000;
    expect(evenBurnPct(shortEnd, start, shortEnd)).toBeCloseTo(100, 10);
    expect(evenBurnPct(start + 86_400_000, start, shortEnd)).toBeCloseTo(50, 10);
  });
});

describe("weeklyOverlayFor: the one seam between /api/limits and the overlay", () => {
  const RESET_SEC = Math.floor(ms("2026-08-11T00:00:00.000Z") / 1000);
  const START_SEC = RESET_SEC - 7 * 24 * 3600;
  const limits = (w: Partial<LimitWindow> | null): Limits =>
    ({
      snapshot: w && {
        sevenDay: {
          usedPercentage: 78,
          resetsAt: RESET_SEC,
          resetsInSeconds: 3600,
          windowStartSec: START_SEC,
          estimate: estimate(3520, 8_000_000_000),
          pace: null,
          ...w,
        },
      },
    }) as unknown as Limits;

  test("seconds become ms — both the reset and the effective week start", () => {
    // Dropping either `* 1000` puts every column in a week ~55 years in the
    // past, which is invisible to every other assertion in this file.
    const o = weeklyOverlayFor(limits({}), "cost", 360)!;
    expect(o.resetMs).toBe(RESET_SEC * 1000);
    expect(o.weekStartMs).toBe(START_SEC * 1000);
  });

  test("the week start is the SERVER's, not `resetMs − 7d`", () => {
    const clamped = RESET_SEC - 2 * 24 * 3600;
    const o = weeklyOverlayFor(limits({ windowStartSec: clamped }), "cost", 360)!;
    expect(o.weekStartMs).toBe(clamped * 1000);
    expect(o.weekStartMs).not.toBe(o.resetMs - WEEK_MS);
  });

  test("the anchor is the gauge's PRINTED integer", () => {
    // The gauge renders `Math.round(usedPct)`; a raw 74.6 there and 75 on the
    // gauge is exactly the disagreement the anchor exists to prevent.
    expect(weeklyOverlayFor(limits({ usedPercentage: 74.6 }), "cost", 360)!.gaugePct).toBe(75);
    expect(weeklyOverlayFor(limits({ usedPercentage: 78 }), "cost", 360)!.gaugePct).toBe(78);
  });

  test("the metric picks the denominator, and the three fallbacks return null", () => {
    expect(weeklyOverlayFor(limits({}), "cost", 360)!.budget).toBe(3520);
    expect(weeklyOverlayFor(limits({}), "tokens", 360)!.budget).toBe(8_000_000_000);
    expect(weeklyOverlayFor(null, "cost", 360)).toBeNull(); // project Stats tab
    expect(weeklyOverlayFor(limits(null), "cost", 360)).toBeNull(); // no snapshot
    expect(weeklyOverlayFor(limits({}), "cost", 30 * 24 * 60)).toBeNull(); // > a week
    expect(weeklyOverlayFor(limits({ estimate: null }), "cost", 360)).toBeNull(); // 0% week
  });
});

describe("weekSegments: the anchor", () => {
  const reset = ms("2026-08-11T00:00:00.000Z");
  const weekStart = reset - WEEK_MS; // 2026-08-04T00:00Z
  const BUDGET = 1000;
  /** The un-clamped case: the effective start IS `reset − 7d`. */
  const base = { budget: BUDGET, resetMs: reset, weekStartMs: weekStart, bucketMinutes: 60 };

  /** `n` hourly columns of `perCol` each, starting `hoursIn` into the week. */
  const grid5h = (hoursIn: number, n: number, perCol: number) => ({
    starts: Array.from({ length: n }, (_, i) => weekStart + (hoursIn + i) * 3600_000),
    totals: Array.from({ length: n }, () => perCol),
  });

  test("the last point IS the gauge percentage, the first IS the offset", () => {
    // 5 hourly columns of $10 = $50 in-window = 5% of a $1000 budget, under a
    // gauge reading 75% → the line has to run 70% → 75%, not 0% → 5%.
    const { starts, totals } = grid5h(100, 5, 10);
    const [seg] = weekSegments(starts, totals, { ...base, gaugePct: 75 });
    expect(seg!.anchored).toBe(true);
    expect(seg!.offset).toBeCloseTo(70, 10);
    expect(seg!.cum[seg!.cum.length - 1]).toBeCloseTo(75, 10);
    // The first point is the offset plus that column's own spend — the curve is
    // read at each bucket's END, which is where the diagonal is read too.
    expect(seg!.cum[0]).toBeCloseTo(71, 10);
  });

  test("a full weekly window runs 0% → the gauge", () => {
    // Over a whole week our own spend ÷ the back-extrapolated budget IS the
    // gauge, so the anchor is 0 and the line starts at the reset.
    const { starts, totals } = grid5h(0, 10, 7.5); // $75 = 7.5% of $1000
    const [seg] = weekSegments(starts, totals, { ...base, gaugePct: 7.5 });
    expect(seg!.offset).toBeCloseTo(0, 10);
    expect(seg!.cum[seg!.cum.length - 1]).toBeCloseTo(7.5, 10);
  });

  test("the offset clamps at 0 rather than driving the line negative", () => {
    const { starts, totals } = grid5h(100, 5, 10); // 5% in-window
    const [seg] = weekSegments(starts, totals, { ...base, gaugePct: 2 });
    expect(seg!.offset).toBe(0);
    expect(seg!.cum[0]).toBeCloseTo(1, 10);
  });

  test("Tokens mode is the same arithmetic against tokenBudget", () => {
    const starts = [weekStart + 3600_000];
    const [seg] = weekSegments(starts, [200_000_000], {
      ...base,
      budget: 8_000_000_000,
      gaugePct: 40,
    });
    expect(seg!.offset).toBeCloseTo(37.5, 10); // 40 − 2.5
    expect(seg!.cum[0]).toBeCloseTo(40, 10);
  });
});

describe("weekSegments: the reset seam", () => {
  const reset = ms("2026-08-11T00:00:00.000Z");
  const weekStart = reset - WEEK_MS;
  const BUDGET = 1000;
  const base = { budget: BUDGET, resetMs: reset, weekStartMs: weekStart, bucketMinutes: 60 };

  test("a window straddling a reset splits, and the new week starts at 0", () => {
    // Three hourly columns before the seam and three after it. The whole of the
    // new week is inside the window, so its in-window spend IS the week's spend
    // and the anchor comes out 0 — the line drops to the axis and starts over.
    const starts = [-3, -2, -1, 0, 1, 2].map((h) => weekStart + h * 3600_000);
    const totals = [50, 50, 50, 10, 10, 10]; // the new week: $30 = 3% of $1000
    const segs = weekSegments(starts, totals, { ...base, gaugePct: 3 });
    expect(segs.length).toBe(2);
    expect(segs[0]!.weekStart).toBe(weekStart - WEEK_MS);
    expect(segs[1]!.weekStart).toBe(weekStart);
    expect(segs.map((s) => [s.from, s.to])).toEqual([
      [0, 2],
      [3, 5],
    ]);
    // The older week has no recorded percentage to anchor to and is flagged for
    // de-emphasis; the current one carries the gauge.
    expect(segs[0]!.anchored).toBe(false);
    expect(segs[0]!.partial).toBe(true);
    expect(segs[0]!.offset).toBe(0);
    expect(segs[0]!.cum[0]).toBeCloseTo(5, 10);
    expect(segs[1]!.anchored).toBe(true);
    expect(segs[1]!.offset).toBeCloseTo(0, 10);
    expect(segs[1]!.cum[0]).toBeCloseTo(1, 10);
    expect(segs[1]!.cum[2]).toBeCloseTo(3, 10);
  });

  test("`partial` tolerates one bucket of grid float, and nothing more", () => {
    // The flag decides whether the older segment gets a diagonal at all, so its
    // ONE-BUCKET tolerance has to be exercised strictly inside and outside.
    // Exactly on the week start is the trivial case both a correct and a
    // tolerance-free implementation agree on, so it is not the test.
    const older = weekStart - WEEK_MS;
    const segsOf = (firstOffsetMs: number) =>
      weekSegments([older + firstOffsetMs, weekStart], [10, 10], { ...base, gaugePct: 1 });
    expect(segsOf(0)[0]!.partial).toBe(false);
    // Half a bucket in — the epoch-floored grid can't land on an arbitrary
    // reset instant, so this is the ordinary "window opened at the week start"
    // case and must not be de-emphasised.
    expect(segsOf(30 * 60_000)[0]!.partial).toBe(false);
    // Two whole buckets in: the window genuinely opened mid-week, and that
    // segment's curve is rebased to 0 with nothing to compare it against.
    expect(segsOf(2 * 3600_000)[0]!.partial).toBe(true);
  });

  test("the anchored segment's `weekEnd` is the RESET, an older one's is +7d", () => {
    // What the even-burn diagonal reaches 100% at. A clamped live week is
    // shorter than 7 days, so assuming `weekStart + WEEK_MS` would put the
    // diagonal's 100% mark past the reset and read every week as under pace.
    const clamped = reset - 2 * 86_400_000;
    const segs = weekSegments([clamped - 3600_000, clamped], [10, 10], {
      ...base,
      weekStartMs: clamped,
      gaugePct: 1,
    });
    expect(segs.map((s) => s.anchored)).toEqual([false, true]);
    expect(segs[1]!.weekStart).toBe(clamped);
    expect(segs[1]!.weekEnd).toBe(reset);
    expect(segs[0]!.weekStart).toBe(weekStart);
    expect(segs[0]!.weekEnd).toBe(weekStart + WEEK_MS);
  });

  test("pre-clamp spend is its own segment, never folded into the gauge's week", () => {
    // THE BLOCKER. An out-of-band reset on 2026-08-09 with `resetsAt` still on
    // the 11th: $100 spent 08-04→08-09 was discarded by Anthropic and is not in
    // `usedPercentage`; $50 since gives a gauge of 50% on a $100 budget. Folding
    // all $150 into the live segment makes its in-window share 150%, clamps the
    // offset to 0 and ends the line at 150 — pinned flat along the 100% rule
    // beside a gauge reading 50.
    const clamped = ms("2026-08-09T00:00:00.000Z");
    const starts = [ms("2026-08-08T00:00:00.000Z"), clamped, clamped + 3600_000];
    const segs = weekSegments(starts, [100, 25, 25], {
      budget: 100,
      gaugePct: 50,
      resetMs: reset,
      weekStartMs: clamped,
      bucketMinutes: 60,
    });
    expect(segs.length).toBe(2);
    expect(segs[0]!.anchored).toBe(false);
    expect(segs[1]!.anchored).toBe(true);
    // The live segment holds only post-clamp spend ($50 = 50% of the budget),
    // so the offset is 0 and the line ends ON the gauge rather than at 150.
    expect(segs[1]!.offset).toBeCloseTo(0, 10);
    expect(segs[1]!.cum[segs[1]!.cum.length - 1]).toBeCloseTo(50, 10);
  });
});
