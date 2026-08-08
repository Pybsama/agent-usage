import { expect, test, describe } from "bun:test";
import {
  cacheHitRatio,
  dayAxisTicks,
  fillingFlags,
  firstBucketPartial,
  fmtMsgsPerMin,
  fmtPct,
  msgsPerMin,
  outputShare,
  rateNow,
  settledIndices,
  smoothedPerHour,
  smoothingSpanMinutes,
  smoothingWindowBuckets,
  sumSettled,
  type BucketComponents,
} from "../src/series";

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

describe("rateNow (item 6)", () => {
  const smoothed = [null, 100, 200, 999];
  test("value at the newest settled bucket", () => {
    expect(rateNow(smoothed, [1, 2])).toBe(200); // last settled = index 2
  });
  test("→ null when there is no settled bucket (never a filling fallback)", () => {
    expect(rateNow(smoothed, [])).toBeNull();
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
