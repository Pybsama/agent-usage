import { expect, test, describe } from "bun:test";
import { priceForModel, costForTokens } from "../src/pricing";

describe("priceForModel", () => {
  test("exact match", () => {
    expect(priceForModel("claude-opus-4-8")).toEqual({ input: 5, output: 25 });
  });

  test("date-suffixed id resolves via prefix", () => {
    expect(priceForModel("claude-haiku-4-5-20251001")).toEqual({
      input: 1,
      output: 5,
    });
  });

  test("opus 5 priced same as opus 4.8", () => {
    expect(priceForModel("claude-opus-5")).toEqual({ input: 5, output: 25 });
  });

  test("context-variant suffix resolves via prefix", () => {
    expect(priceForModel("claude-opus-5[1m]")).toEqual({ input: 5, output: 25 });
  });

  test("fable priced above opus", () => {
    expect(priceForModel("claude-fable-5")).toEqual({ input: 10, output: 50 });
  });

  test("unknown model returns null", () => {
    expect(priceForModel("claude-zeta-9")).toBeNull();
  });
});

describe("costForTokens", () => {
  const empty = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
  };

  test("base input/output at listed rate", () => {
    const c = costForTokens("claude-opus-4-8", {
      ...empty,
      input: 1_000_000,
      output: 1_000_000,
    });
    expect(c).toBeCloseTo(30, 10); // $5 + $25
  });

  test("5m cache writes cost 1.25x base input, 1h cost 2x", () => {
    const c5 = costForTokens("claude-opus-4-8", {
      ...empty,
      cacheWrite5m: 1_000_000,
    });
    const c1h = costForTokens("claude-opus-4-8", {
      ...empty,
      cacheWrite1h: 1_000_000,
    });
    expect(c5).toBeCloseTo(6.25, 10); // 5 * 1.25
    expect(c1h).toBeCloseTo(10, 10); // 5 * 2
    expect(c1h).toBeGreaterThan(c5);
  });

  test("cache reads cost 0.1x base input", () => {
    const c = costForTokens("claude-opus-4-8", {
      ...empty,
      cacheRead: 1_000_000,
    });
    expect(c).toBeCloseTo(0.5, 10); // 5 * 0.1
  });

  test("unknown model costs $0 (bucketed elsewhere)", () => {
    expect(
      costForTokens("claude-zeta-9", { ...empty, input: 1_000_000 }),
    ).toBe(0);
  });
});
