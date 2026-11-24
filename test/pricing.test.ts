import { expect, test, describe } from "bun:test";
import { PRICING, priceForModel, costForTokens } from "../src/pricing";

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

  test("a key matches only up to a boundary: end of string, `-` or `[`", () => {
    // `claude-opus-5-50` starts with the `claude-opus-5-5` key, but the next
    // character is `0`, so it must fall back to `claude-opus-5` ($5 / $25).
    expect(priceForModel("claude-opus-5-50")).toEqual({ input: 5, output: 25 });
    expect(priceForModel("claude-opus-5-5-20261101")).toEqual(PRICING["claude-opus-5-5"]!);
    // A dated Fable 5 id resolves to Fable 5 — and must keep doing so once a
    // `claude-fable-5-2` key exists.
    expect(priceForModel("claude-fable-5-20261101")).toEqual({ input: 10, output: 50 });
    // Stand in a sentinel `claude-fable-5-2` key, restoring whatever was there.
    const saved = PRICING["claude-fable-5-2"];
    PRICING["claude-fable-5-2"] = { input: 1, output: 1 };
    try {
      expect(priceForModel("claude-fable-5-20261101")).toEqual({ input: 10, output: 50 });
      expect(priceForModel("claude-fable-5-2[1m]")).toEqual({ input: 1, output: 1 });
    } finally {
      if (saved) PRICING["claude-fable-5-2"] = saved;
      else delete PRICING["claude-fable-5-2"];
    }
  });

  test("Fable 5.2 / Mythos 5.2 have their own keys at Fable 5's quota-equivalent rates", () => {
    for (const id of ["claude-fable-5-2", "claude-mythos-5-2"]) {
      expect(PRICING[id]).toBeDefined();
      expect(priceForModel(id)).toBe(PRICING[id]!);
      expect(priceForModel(`${id}[1m]`)).toBe(PRICING[id]!);
      expect(priceForModel(id)).toEqual({ input: 10, output: 50 });
    }
    // Dated base ids still resolve to the base key, not to the 5.2 key.
    expect(priceForModel("claude-fable-5-20261101")).toBe(PRICING["claude-fable-5"]!);
    expect(priceForModel("claude-mythos-5-20261101")).toBe(PRICING["claude-mythos-5"]!);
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

  test("opus 5.5 uses its own $4 / $20 rate and a $0.20 cache read (0.05x, not 0.1x)", () => {
    // opencode's model catalog; the dash spelling must not fall through to the
    // `claude-opus-5` prefix ($5 / $25, 0.1x cache read).
    expect(priceForModel("claude-opus-5-5")).toEqual({ input: 4, output: 20, cacheRead: 0.2 });
    expect(priceForModel("claude-opus-5-5[1m]")).toEqual({ input: 4, output: 20, cacheRead: 0.2 });
    const m = 1_000_000;
    expect(costForTokens("claude-opus-5-5", { ...empty, input: m, output: m })).toBeCloseTo(24, 10);
    expect(costForTokens("claude-opus-5-5", { ...empty, cacheRead: m })).toBeCloseTo(0.2, 10);
    expect(costForTokens("claude-opus-5-5", { ...empty, cacheWrite5m: m })).toBeCloseTo(5, 10);
    // The override is per model: opus 5 keeps the 0.1x multiplier.
    expect(costForTokens("claude-opus-5", { ...empty, cacheRead: m })).toBeCloseTo(0.5, 10);
  });

  test("sonnet 5 is $2 / $10 with the default 0.1x cache read", () => {
    const m = 1_000_000;
    for (const model of ["claude-sonnet-5", "claude-sonnet-5[1m]"]) {
      expect(priceForModel(model)).toEqual({ input: 2, output: 10 });
      expect(costForTokens(model, { ...empty, input: m, output: m })).toBeCloseTo(12, 10);
      expect(costForTokens(model, { ...empty, cacheRead: m })).toBeCloseTo(0.2, 10);
    }
    // Older sonnets keep $3 / $15.
    expect(priceForModel("claude-sonnet-4-6")).toEqual({ input: 3, output: 15 });
  });

  test("sonnet 5.5 is $2 / $10 with a $0.10 cache read (0.05x, not 0.1x)", () => {
    const m = 1_000_000;
    for (const model of ["claude-sonnet-5-5", "claude-sonnet-5-5[1m]"]) {
      expect(priceForModel(model)).toEqual({ input: 2, output: 10, cacheRead: 0.1 });
      expect(costForTokens(model, { ...empty, input: m, output: m })).toBeCloseTo(12, 10);
      expect(costForTokens(model, { ...empty, cacheRead: m })).toBeCloseTo(0.1, 10);
    }
  });

  test("gpt-6-astra bills uncached input at the $12.50 cache-write rate", () => {
    // A real opencode message (2026-09-08): opencode's `cost` is 0.3810925,
    // $0.0000075 under ours, the same gap on every gpt-6-astra message.
    const c = costForTokens("gpt-6-astra", { ...empty, input: 30172, output: 79 });
    expect(c).toBeCloseTo(0.3811, 10); // 30172 * 12.5 + 79 * 50, per 1M
    expect(Math.abs(c - 0.3810925)).toBeLessThan(0.00001);
    // Cached input stays at $1, not 0.1x of the $12.50 input rate.
    expect(costForTokens("gpt-6-astra", { ...empty, cacheRead: 1_000_000 })).toBeCloseTo(1, 10);
  });

  test("unknown model costs $0 (bucketed elsewhere)", () => {
    expect(
      costForTokens("claude-zeta-9", { ...empty, input: 1_000_000 }),
    ).toBe(0);
  });
});
