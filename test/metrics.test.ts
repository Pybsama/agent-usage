import { expect, test, describe } from "bun:test";
import { renderMetrics } from "../src/metrics";
import type { MetricsRow } from "../src/store";

function mrow(over: Partial<MetricsRow> = {}): MetricsRow {
  return {
    project: "/Users/rune/source/private/claude-usage",
    model: "claude-opus-4-8",
    host: "mini",
    input: 100,
    output: 10,
    cacheRead: 5,
    cacheWrite5m: 2,
    cacheWrite1h: 1,
    costUSD: 1.23,
    ...over,
  };
}

/** Collect the numeric samples for a metric name as [labelString, value]. */
function samples(text: string, name: string): Array<[string, number]> {
  return text
    .split("\n")
    .filter((l) => l.startsWith(name) && !l.startsWith("#"))
    .map((l) => {
      const sp = l.lastIndexOf(" ");
      return [l.slice(name.length, sp), Number(l.slice(sp + 1))] as [string, number];
    });
}

describe("renderMetrics token/cost counters", () => {
  test("emits five typed token series per row plus one cost series", () => {
    const text = renderMetrics([mrow()]);
    const tokens = samples(text, "claudeusage_tokens_total");
    expect(tokens).toHaveLength(5);
    // Each token type present with its row value.
    const byType = Object.fromEntries(
      tokens.map(([lbl, v]) => [lbl.match(/type="(\w+)"/)![1], v]),
    );
    expect(byType).toEqual({
      input: 100,
      output: 10,
      cacheRead: 5,
      cacheWrite5m: 2,
      cacheWrite1h: 1,
    });
    const cost = samples(text, "claudeusage_cost_usd_total");
    expect(cost).toHaveLength(1);
    expect(cost[0]![1]).toBe(1.23);
  });

  test("declares HELP/TYPE once and ends with a trailing newline", () => {
    const text = renderMetrics([mrow(), mrow({ model: "claude-sonnet-5" })]);
    expect(text.match(/# TYPE claudeusage_tokens_total counter/g)).toHaveLength(1);
    expect(text.match(/# TYPE claudeusage_cost_usd_total counter/g)).toHaveLength(1);
    expect(text.endsWith("\n")).toBe(true);
  });

  test("summed token series equal the summed row token fields (the invariant)", () => {
    const rows = [
      mrow(),
      mrow({ project: "/p/b", model: "claude-sonnet-5", input: 7, output: 3, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, costUSD: 0.02 }),
      mrow({ host: "macpro", input: 1, output: 1, cacheRead: 1, cacheWrite5m: 1, cacheWrite1h: 1 }),
    ];
    const text = renderMetrics(rows);
    const tokenSum = samples(text, "claudeusage_tokens_total").reduce((n, [, v]) => n + v, 0);
    const expectTokens = rows.reduce(
      (n, r) => n + r.input + r.output + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h,
      0,
    );
    expect(tokenSum).toBe(expectTokens);
    const costSum = samples(text, "claudeusage_cost_usd_total").reduce((n, [, v]) => n + v, 0);
    expect(costSum).toBeCloseTo(rows.reduce((n, r) => n + r.costUSD, 0), 10);
  });

  test("empty input still emits well-formed HELP/TYPE headers, no samples", () => {
    const text = renderMetrics([]);
    expect(text).toContain("# TYPE claudeusage_tokens_total counter");
    expect(samples(text, "claudeusage_tokens_total")).toHaveLength(0);
  });
});

describe("renderMetrics label escaping", () => {
  test("escapes backslash, double-quote and newline in label values", () => {
    const text = renderMetrics([
      mrow({ project: 'a\\b"c\nd' }),
    ]);
    // Backslash -> \\, quote -> \", newline -> \n (literal two chars).
    expect(text).toContain('project="a\\\\b\\"c\\nd"');
    // The raw newline must not leak into the exposition (would break parsing).
    const line = text.split("\n").find((l) => l.startsWith("claudeusage_tokens_total"))!;
    expect(line).toContain("claudeusage_tokens_total{project=");
  });
});

describe("renderMetrics rate-limit gauges", () => {
  test("emits gauges only when limits are supplied", () => {
    expect(renderMetrics([mrow()])).not.toContain("claudeusage_ratelimit_used_ratio");
    const text = renderMetrics([mrow()], {
      stale: false,
      windows: [
        { window: "five_hour", usedRatio: 0.07, resetsInSeconds: 1200 },
        { window: "seven_day", usedRatio: 0.7, resetsInSeconds: 300000 },
      ],
    });
    expect(text).toContain('claudeusage_ratelimit_used_ratio{window="five_hour"} 0.07');
    expect(text).toContain('claudeusage_ratelimit_used_ratio{window="seven_day"} 0.7');
    expect(text).toContain('claudeusage_ratelimit_resets_seconds{window="five_hour"} 1200');
    // Gauge TYPE, never counter — increase()/rate() must not apply.
    expect(text).toContain("# TYPE claudeusage_ratelimit_used_ratio gauge");
    expect(text).toContain("claudeusage_ratelimit_stale 0");
  });

  test("stale flag flips to 1 when the snapshot is stale", () => {
    const text = renderMetrics([mrow()], { stale: true, windows: [] });
    expect(text).toContain("claudeusage_ratelimit_stale 1");
  });
});
