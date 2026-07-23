import { expect, test, describe } from "bun:test";
import { computePace, MIN_RECENT_SECONDS } from "../src/pace";

const FIVE_HOUR = 5 * 3600;

describe("computePace", () => {
  test("splits the window into elapsed/remaining and rates them", () => {
    // Half a 5h window gone, 40% used: 16%/h so far, and the remaining 60% has
    // 2.5h to fit into => 24%/h of headroom.
    const p = computePace({
      usedPercentage: 40,
      windowSeconds: FIVE_HOUR,
      remainingSeconds: FIVE_HOUR / 2,
    })!;
    expect(p.elapsedSeconds).toBe(FIVE_HOUR / 2);
    expect(p.elapsedFraction).toBeCloseTo(0.5, 6);
    expect(p.avgPctPerHour).toBeCloseTo(16, 6);
    expect(p.allowancePctPerHour).toBeCloseTo(24, 6);
  });

  test("with no measured slice it projects off the whole-window average", () => {
    const p = computePace({
      usedPercentage: 40,
      windowSeconds: FIVE_HOUR,
      remainingSeconds: FIVE_HOUR / 2,
    })!;
    expect(p.basis).toBe("average");
    expect(p.recentPctPerHour).toBeNull();
    // 16%/h for the remaining 2.5h => 40 + 40 = 80%.
    expect(p.projectedEndPercentage).toBeCloseTo(80, 6);
    // 60% left at 16%/h = 3.75h, longer than the 2.5h to reset => still ok.
    expect(p.exhaustsInSeconds).toBe(Math.round(3.75 * 3600));
    expect(p.status).toBe("ok");
  });

  test("a measured slice takes over as the basis and can flip the verdict", () => {
    // $10 of budget = 100%. $1/h burn = 10%/h, well over the 24%/h... no:
    // burn $3 in the last hour = 30%/h, above the 24%/h allowance => over.
    const p = computePace({
      usedPercentage: 40,
      windowSeconds: FIVE_HOUR,
      remainingSeconds: FIVE_HOUR / 2,
      budgetUSD: 10,
      tokenBudget: 1_000_000,
      recent: { costUSD: 3, totalTokens: 300_000, seconds: 3600 },
    })!;
    expect(p.basis).toBe("recent");
    expect(p.recentPctPerHour).toBeCloseTo(30, 6);
    expect(p.recentUSDPerHour).toBeCloseTo(3, 6);
    expect(p.recentTokensPerHour).toBeCloseTo(300_000, 6);
    // 40 + 30 * 2.5 = 115% at the reset; 60% left at 30%/h = 2h.
    expect(p.projectedEndPercentage).toBeCloseTo(115, 6);
    expect(p.exhaustsInSeconds).toBe(2 * 3600);
    expect(p.status).toBe("over");
    // Allowance in $ / tokens: 24%/h of a $10 / 1M-token window.
    expect(p.allowanceUSDPerHour).toBeCloseTo(2.4, 6);
    expect(p.allowanceTokensPerHour).toBeCloseTo(240_000, 6);
  });

  test("the average projection is reported alongside the recent one", () => {
    // The shape that made the bar look wrong: comfortably ahead on the window
    // average (40% used at the halfway mark => lands at 80%) while the recent
    // rate is hot enough to blow past the cap. Both numbers must be available,
    // because the bar's even-burn tick shows the average story.
    const p = computePace({
      usedPercentage: 40,
      windowSeconds: FIVE_HOUR,
      remainingSeconds: FIVE_HOUR / 2,
      budgetUSD: 10,
      recent: { costUSD: 3, totalTokens: 0, seconds: 3600 },
    })!;
    expect(p.basis).toBe("recent");
    expect(p.projectedEndPercentage).toBeCloseTo(115, 6);
    expect(p.averageProjectedEndPercentage).toBeCloseTo(80, 6);
    expect(p.status).toBe("over");
  });

  test("without a recent slice both projections agree", () => {
    const p = computePace({
      usedPercentage: 40,
      windowSeconds: FIVE_HOUR,
      remainingSeconds: FIVE_HOUR / 2,
    })!;
    expect(p.averageProjectedEndPercentage).toBeCloseTo(p.projectedEndPercentage, 9);
  });

  test("a slice shorter than the minimum is ignored (too noisy to project)", () => {
    const p = computePace({
      usedPercentage: 40,
      windowSeconds: FIVE_HOUR,
      remainingSeconds: FIVE_HOUR / 2,
      budgetUSD: 10,
      recent: { costUSD: 3, totalTokens: 300_000, seconds: MIN_RECENT_SECONDS - 1 },
    })!;
    expect(p.basis).toBe("average");
    expect(p.recentPctPerHour).toBeNull();
    expect(p.recentUSDPerHour).toBeNull();
  });

  test("without a budget the $ rate still reports but the % rate cannot", () => {
    const p = computePace({
      usedPercentage: 40,
      windowSeconds: FIVE_HOUR,
      remainingSeconds: FIVE_HOUR / 2,
      recent: { costUSD: 3, totalTokens: 300_000, seconds: 3600 },
    })!;
    expect(p.recentUSDPerHour).toBeCloseTo(3, 6);
    expect(p.recentPctPerHour).toBeNull();
    expect(p.allowanceUSDPerHour).toBeNull();
    expect(p.basis).toBe("average");
  });

  test("a projection landing just under the cap reads as tight", () => {
    // 30% used at the halfway mark => 12%/h => lands at 60%... push it up:
    // 45% used at halfway => 18%/h => 45 + 45 = 90% at reset.
    const p = computePace({
      usedPercentage: 45,
      windowSeconds: FIVE_HOUR,
      remainingSeconds: FIVE_HOUR / 2,
    })!;
    expect(p.projectedEndPercentage).toBeCloseTo(90, 6);
    expect(p.status).toBe("tight");
  });

  test("an idle window projects flat and never exhausts", () => {
    const p = computePace({
      usedPercentage: 0,
      windowSeconds: FIVE_HOUR,
      remainingSeconds: FIVE_HOUR / 2,
      budgetUSD: 10,
      recent: { costUSD: 0, totalTokens: 0, seconds: 3600 },
    })!;
    expect(p.recentPctPerHour).toBe(0);
    expect(p.projectedEndPercentage).toBe(0);
    expect(p.exhaustsInSeconds).toBeNull();
    expect(p.status).toBe("ok");
  });

  test("an already-full window is empty now, not at some future instant", () => {
    const p = computePace({
      usedPercentage: 100,
      windowSeconds: FIVE_HOUR,
      remainingSeconds: 1800,
    })!;
    expect(p.allowancePctPerHour).toBe(0);
    expect(p.exhaustsInSeconds).toBe(0);
    expect(p.status).toBe("over");
  });

  test("a fresh window has no elapsed time to average over", () => {
    const p = computePace({
      usedPercentage: 0,
      windowSeconds: FIVE_HOUR,
      remainingSeconds: FIVE_HOUR,
    })!;
    expect(p.elapsedSeconds).toBe(0);
    expect(p.avgPctPerHour).toBe(0);
    expect(p.allowancePctPerHour).toBeCloseTo(20, 6);
    expect(p.status).toBe("ok");
  });

  test("returns null when there is nothing left to project over", () => {
    expect(computePace({ usedPercentage: 50, windowSeconds: FIVE_HOUR, remainingSeconds: 0 })).toBeNull();
    expect(computePace({ usedPercentage: 50, windowSeconds: 0, remainingSeconds: 100 })).toBeNull();
  });

  test("remaining time is clamped into the window (skewed reset)", () => {
    // A reset further out than the window span can't imply negative elapsed.
    const p = computePace({
      usedPercentage: 10,
      windowSeconds: FIVE_HOUR,
      remainingSeconds: FIVE_HOUR * 2,
    })!;
    expect(p.remainingSeconds).toBe(FIVE_HOUR);
    expect(p.elapsedSeconds).toBe(0);
  });
});
