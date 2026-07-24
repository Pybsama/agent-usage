import { expect, test, describe } from "bun:test";
import {
  cacheHitRatio,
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
