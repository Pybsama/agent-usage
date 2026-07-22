import { expect, test, describe } from "bun:test";
import {
  emptyHistory,
  findWeek,
  fitCalibration,
  parseCalibrationHistory,
  recordCalibrationPoint,
  type CalibrationPoint,
} from "../src/calibrate";

const pt = (at: string, spentUSD: number, pct: number): CalibrationPoint => ({
  at,
  spentUSD,
  pct,
});

describe("fitCalibration", () => {
  test("no usable points -> null", () => {
    expect(fitCalibration([])).toBeNull();
    // Zero spend can't anchor a line; zero/out-of-range pct is invalid.
    expect(fitCalibration([pt("2026-07-20T10:00:00Z", 0, 50)])).toBeNull();
    expect(fitCalibration([pt("2026-07-20T10:00:00Z", 10, 0)])).toBeNull();
  });

  test("single point fits the origin line", () => {
    const fit = fitCalibration([pt("2026-07-20T10:00:00Z", 50, 25)]);
    expect(fit).toEqual({ budgetUSD: 200, offsetUSD: 0 });
  });

  test("single point inherits a fallback offset below the spend", () => {
    // (spent 50, 25%) through offset 10: budget = 10 + 40/0.25 = 170.
    const fit = fitCalibration([pt("2026-07-20T10:00:00Z", 50, 25)], 10);
    expect(fit).toEqual({ budgetUSD: 170, offsetUSD: 10 });
    // A fallback offset at/above the spend is unusable -> origin model.
    expect(fitCalibration([pt("2026-07-20T10:00:00Z", 50, 25)], 60)).toEqual({
      budgetUSD: 200,
      offsetUSD: 0,
    });
  });

  test("two points recover the documented two-point model exactly", () => {
    // Line: spent = 20 + 180*frac -> offset 20, budget 200.
    const fit = fitCalibration([
      pt("2026-07-20T10:00:00Z", 65, 25), // 20 + 180*0.25
      pt("2026-07-21T10:00:00Z", 110, 50), // 20 + 180*0.50
    ]);
    expect(fit!.offsetUSD).toBeCloseTo(20, 6);
    expect(fit!.budgetUSD).toBeCloseTo(200, 6);
  });

  test("three noisy points least-squares onto one line", () => {
    // Exact line spent = 10 + 90*frac with symmetric ±1 noise on the ends.
    const fit = fitCalibration([
      pt("2026-07-20T10:00:00Z", 28 + 1, 20),
      pt("2026-07-21T10:00:00Z", 55, 50),
      pt("2026-07-22T10:00:00Z", 82 - 1, 80),
    ]);
    // Least squares: slope 86.67, intercept 11.67 -> budget 98.33.
    expect(fit!.offsetUSD).toBeCloseTo(11.67, 1);
    expect(fit!.budgetUSD).toBeCloseTo(98.33, 1);
  });

  test("negligible % spread degrades to the latest point", () => {
    // 91 -> 91.5% is measurement noise, not slope signal; latest point wins.
    const fit = fitCalibration([
      pt("2026-07-20T10:00:00Z", 100, 91),
      pt("2026-07-20T14:00:00Z", 110, 91.5),
    ]);
    expect(fit!.offsetUSD).toBe(0);
    expect(fit!.budgetUSD).toBeCloseTo(110 / 0.915, 4);
  });

  test("a negative intercept refits through the origin", () => {
    // Steep spend growth vs % would put the intercept below zero — unphysical.
    const fit = fitCalibration([
      pt("2026-07-20T10:00:00Z", 5, 40),
      pt("2026-07-21T10:00:00Z", 100, 80),
    ]);
    expect(fit!.offsetUSD).toBe(0);
    expect(fit!.budgetUSD).toBeGreaterThan(0);
  });

  test("contradictory (negative-slope) readings trust the latest point", () => {
    const fit = fitCalibration([
      pt("2026-07-20T10:00:00Z", 100, 80),
      pt("2026-07-21T10:00:00Z", 50, 90),
    ]);
    expect(fit!.budgetUSD).toBeCloseTo(50 / 0.9, 4);
  });
});

describe("recordCalibrationPoint", () => {
  test("creates a week, accumulates points, and refits", () => {
    const h = emptyHistory();
    const start = "2026-07-17T08:00:00.000Z";
    const w1 = recordCalibrationPoint(h, start, null, pt("2026-07-20T10:00:00Z", 65, 25));
    expect(h.weeks.length).toBe(1);
    expect(w1.fit).toEqual({ budgetUSD: 260, offsetUSD: 0 });

    // Same window (start wobbles by 2h — within tolerance): same week entry.
    const w2 = recordCalibrationPoint(
      h,
      "2026-07-17T10:00:00.000Z",
      "2026-07-24T08:00:00.000Z",
      pt("2026-07-21T10:00:00Z", 110, 50),
    );
    expect(h.weeks.length).toBe(1);
    expect(w2.points.length).toBe(2);
    expect(w2.resetsAt).toBe("2026-07-24T08:00:00.000Z");
    expect(w2.fit!.offsetUSD).toBeCloseTo(20, 6);
    expect(w2.fit!.budgetUSD).toBeCloseTo(200, 6);
  });

  test("a new window starts a new week that inherits the fitted offset", () => {
    const h = emptyHistory();
    recordCalibrationPoint(h, "2026-07-10T08:00:00.000Z", null, pt("2026-07-11T10:00:00Z", 65, 25));
    recordCalibrationPoint(h, "2026-07-10T08:00:00.000Z", null, pt("2026-07-12T10:00:00Z", 110, 50));
    // Next week's FIRST point: single-point fit through last week's offset (20).
    const w = recordCalibrationPoint(
      h,
      "2026-07-17T08:00:00.000Z",
      null,
      pt("2026-07-18T10:00:00Z", 60, 20),
    );
    expect(h.weeks.length).toBe(2);
    expect(w.fit!.offsetUSD).toBeCloseTo(20, 6);
    expect(w.fit!.budgetUSD).toBeCloseTo(20 + 40 / 0.2, 6);
  });
});

describe("parseCalibrationHistory / findWeek", () => {
  test("round-trips and matches windows within tolerance only", () => {
    const h = emptyHistory();
    recordCalibrationPoint(h, "2026-07-17T08:00:00.000Z", "2026-07-24T08:00:00.000Z", pt("2026-07-20T10:00:00Z", 65, 25));
    const parsed = parseCalibrationHistory(JSON.stringify(h));
    expect(parsed).toEqual(h);
    expect(findWeek(parsed, "2026-07-17T09:30:00.000Z")).not.toBeNull();
    expect(findWeek(parsed, "2026-07-18T08:00:00.000Z")).toBeNull();
  });

  test("rejects fits violating the config invariants (finite, 0 <= offset < budget)", () => {
    const week = (fit: unknown) => ({
      weeks: [{ windowStart: "2026-07-17T08:00:00.000Z", resetsAt: null, points: [], fit }],
    });
    // JSON.parse("1e400") === Infinity — typeof "number", but not a real budget.
    const inf = parseCalibrationHistory(
      JSON.stringify(week({ budgetUSD: 1, offsetUSD: 0 })).replace('"budgetUSD":1', '"budgetUSD":1e400'),
    );
    expect(inf.weeks[0]!.fit).toBeNull();
    expect(parseCalibrationHistory(JSON.stringify(week({ budgetUSD: -5, offsetUSD: 0 }))).weeks[0]!.fit).toBeNull();
    expect(parseCalibrationHistory(JSON.stringify(week({ budgetUSD: 5, offsetUSD: -1 }))).weeks[0]!.fit).toBeNull();
    expect(parseCalibrationHistory(JSON.stringify(week({ budgetUSD: 5, offsetUSD: 5 }))).weeks[0]!.fit).toBeNull();
    // A valid fit still round-trips.
    expect(parseCalibrationHistory(JSON.stringify(week({ budgetUSD: 5, offsetUSD: 4 }))).weeks[0]!.fit)
      .toEqual({ budgetUSD: 5, offsetUSD: 4 });
  });

  test("skips malformed weeks and throws on non-JSON", () => {
    const parsed = parseCalibrationHistory(
      JSON.stringify({ weeks: [{ nope: true }, null, { windowStart: "bad-date" }] }),
    );
    expect(parsed.weeks).toEqual([]);
    expect(() => parseCalibrationHistory("{")).toThrow("not valid JSON");
    expect(() => parseCalibrationHistory('"weeks"')).toThrow("weeks array");
  });
});
