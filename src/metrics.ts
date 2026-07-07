// Prometheus text-format exporter for the Track B store (PLAN-trackB-grafana).
//
// Why this exists: Track A (Claude Code's native OTel) can't carry a `project`
// dimension and needs a fragile delta/deltatocumulative pipeline to produce
// correct totals. Here a SINGLE producer (the serve process) reads cumulative
// token/cost totals straight from SQLite, so the emitted counters are monotonic
// in practice (modulo rare row reattribution/rescan — see PLAN Q3) and native
// `increase()`/`rate()` just work. The counter value at any instant equals the
// store's own aggregates, so Grafana and `:8787` can't disagree on totals.
//
// Token counters split by `type`; cost is folded per model into one series per
// `(project, model, host)`. Rate-limit gauges (optional) are point-in-time %s —
// GAUGES, never counters — so `increase()`/`rate()` must never touch them.
//
// Pure and dependency-free: takes already-aggregated data and returns text, so
// it's tested directly against fixed inputs (see test/metrics.test.ts).

import type { MetricsRow } from "./store";

/** The five token-type buckets, each mapped to its `MetricsRow` field. */
const TOKEN_TYPES: Array<{ type: string; field: keyof MetricsRow }> = [
  { type: "input", field: "input" },
  { type: "output", field: "output" },
  { type: "cacheRead", field: "cacheRead" },
  { type: "cacheWrite5m", field: "cacheWrite5m" },
  { type: "cacheWrite1h", field: "cacheWrite1h" },
];

/** One realtime usage-limit window, as a gauge (never a counter). */
export interface RateLimitGauge {
  /** Window label, e.g. "five_hour" | "seven_day". */
  window: string;
  /** Fraction (0-1) of this window's limit consumed. */
  usedRatio: number;
  /** Seconds until the window resets. */
  resetsInSeconds: number;
}

/** Optional rate-limit gauge block appended after the token/cost counters. */
export interface RateLimitGaugeInput {
  /** The freshest snapshot is older than the staleness threshold. */
  stale: boolean;
  windows: RateLimitGauge[];
}

/**
 * Escape a Prometheus label value per the exposition format: backslash,
 * double-quote and newline are the only characters that must be escaped.
 */
function escapeLabelValue(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

/** Render `{k="v",…}`, or "" when there are no labels. */
function labelSet(pairs: Array<[string, string]>): string {
  if (!pairs.length) return "";
  return `{${pairs.map(([k, v]) => `${k}="${escapeLabelValue(v)}"`).join(",")}}`;
}

/**
 * Render the store's `(project, model, host)` rollup — plus optional rate-limit
 * gauges — as Prometheus text-format v0.0.4. No retained state; the emitted
 * values are exactly what the store held at read time.
 */
export function renderMetrics(
  rows: MetricsRow[],
  limits?: RateLimitGaugeInput,
): string {
  const out: string[] = [];

  out.push(
    "# HELP claudeusage_tokens_total Cumulative tokens ingested, by type (from SQLite).",
    "# TYPE claudeusage_tokens_total counter",
  );
  for (const r of rows) {
    for (const { type, field } of TOKEN_TYPES) {
      const labels = labelSet([
        ["project", r.project],
        ["model", r.model],
        ["host", r.host],
        ["type", type],
      ]);
      out.push(`claudeusage_tokens_total${labels} ${r[field] as number}`);
    }
  }

  out.push(
    "# HELP claudeusage_cost_usd_total Cumulative USD cost, pricing-folded (from SQLite).",
    "# TYPE claudeusage_cost_usd_total counter",
  );
  for (const r of rows) {
    const labels = labelSet([
      ["project", r.project],
      ["model", r.model],
      ["host", r.host],
    ]);
    out.push(`claudeusage_cost_usd_total${labels} ${r.costUSD}`);
  }

  if (limits) {
    out.push(
      "# HELP claudeusage_ratelimit_used_ratio Fraction (0-1) of a usage-limit window consumed.",
      "# TYPE claudeusage_ratelimit_used_ratio gauge",
    );
    for (const w of limits.windows) {
      out.push(
        `claudeusage_ratelimit_used_ratio${labelSet([["window", w.window]])} ${w.usedRatio}`,
      );
    }
    out.push(
      "# HELP claudeusage_ratelimit_resets_seconds Seconds until the window resets.",
      "# TYPE claudeusage_ratelimit_resets_seconds gauge",
    );
    for (const w of limits.windows) {
      out.push(
        `claudeusage_ratelimit_resets_seconds${labelSet([["window", w.window]])} ${w.resetsInSeconds}`,
      );
    }
    // A separate stale flag so a dashboard can mask a lagging % instead of
    // charting it as current (the exact failure the cross-host merge fixed).
    out.push(
      "# HELP claudeusage_ratelimit_stale 1 when the freshest snapshot is stale (age over threshold).",
      "# TYPE claudeusage_ratelimit_stale gauge",
      `claudeusage_ratelimit_stale ${limits.stale ? 1 : 0}`,
    );
  }

  return out.join("\n") + "\n";
}
