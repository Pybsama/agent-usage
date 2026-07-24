// Pure, DOM-free math behind the right-rail burn-rate overlay + stat row
// (PLAN-right-rail-charts PR 2). Kept out of webclient.ts — which is DOM-bound
// and never imported by the suite — so `bun test` can pin the smoothing,
// settled-set selection, and stat reducers directly. Deterministic given its
// arguments (no Date.now(), no DOM); zero dependencies.

/**
 * Trailing buckets averaged into each rolling mean, spanning ~`targetMinutes`
 * (default 15). Always ≥1. NB in the 24h view (30-min buckets) this rounds to
 * 1 — i.e. NO cross-bucket smoothing — so the caption must reflect the ACTUAL
 * span, `winBuckets * bucketMinutes` min, not a hardcoded 15 (see
 * `smoothingSpanMinutes`).
 */
export function smoothingWindowBuckets(
  bucketMinutes: number,
  targetMinutes = 15,
): number {
  return Math.max(1, Math.round(targetMinutes / bucketMinutes));
}

/** The real smoothing span in minutes, for the series-note caption (item 1). */
export function smoothingSpanMinutes(
  bucketMinutes: number,
  targetMinutes = 15,
): number {
  return smoothingWindowBuckets(bucketMinutes, targetMinutes) * bucketMinutes;
}

/**
 * Per-hour smoothed rate for each column: at point `i`, the metric total over
 * the trailing `winBuckets` (clamped to the data) divided by that window's real
 * elapsed hours.
 *
 * When `dropFirst` is set the oldest bucket is a PARTIAL span (the dense grid
 * floors its start below `sinceIso`, so it holds less than `bucketMinutes` of
 * data — see `firstBucketPartial`). Averaging it over a full `bucketHours`
 * understates the left edge, so it is excluded entirely: it never contributes
 * to any window's sum/denominator and its own point is `null` (the caller skips
 * null points when drawing the line). Every later point is unaffected.
 */
export function smoothedPerHour(
  colTotals: number[],
  bucketMinutes: number,
  winBuckets: number,
  dropFirst: boolean,
): (number | null)[] {
  const bucketHours = bucketMinutes / 60;
  const start = dropFirst ? 1 : 0;
  return colTotals.map((_, i) => {
    if (i < start) return null;
    const lo = Math.max(start, i - winBuckets + 1);
    let sum = 0;
    for (let j = lo; j <= i; j++) sum += colTotals[j]!;
    const hrs = (i - lo + 1) * bucketHours;
    return hrs > 0 ? sum / hrs : 0;
  });
}

/**
 * Which columns are still "filling in" — remote-host rows arrive up to
 * `lagMinutes` (~10) late, so a bucket whose end reaches past
 * (`generatedAtMs − lagMinutes`) may still gain rows. Matches the freshness
 * shading exactly (same predicate) so the line, shading, and stats agree on the
 * settled boundary. `starts` are bucket-start epoch-ms, oldest→newest.
 */
export function fillingFlags(
  starts: number[],
  generatedAtMs: number,
  bucketMinutes: number,
  lagMinutes = 10,
): boolean[] {
  const bucketMs = bucketMinutes * 60_000;
  const cutoff = generatedAtMs - lagMinutes * 60_000;
  return starts.map((s) => s + bucketMs > cutoff);
}

/**
 * True when the dense grid's first bucket is a partial span: the grid floors
 * the oldest slot's start below `sinceMs`, so unless `sinceIso` lands exactly
 * on a slot boundary the first bucket covers less than a full `bucketMinutes`
 * (item 2). Drives the `dropFirst` exclusion in smoothing and the stat set.
 */
export function firstBucketPartial(
  firstStartMs: number,
  sinceMs: number,
): boolean {
  return firstStartMs < sinceMs;
}

/**
 * The SETTLED column indices: not still-filling, and — when the first bucket is
 * partial — never the partial edge either. The stat reducers and the "now" rate
 * average over exactly these, so a half-empty current bucket (or a partial
 * oldest bucket) can't drag the rates.
 */
export function settledIndices(
  filling: boolean[],
  dropFirst: boolean,
): number[] {
  const out: number[] = [];
  for (let i = 0; i < filling.length; i++) {
    if (filling[i]) continue;
    if (dropFirst && i === 0) continue;
    out.push(i);
  }
  return out;
}

/** Per-bucket components the stat reducers fold (same names as TokenCounts). */
export interface BucketComponents {
  input: number;
  output: number;
  cacheRead: number;
  messages: number;
  tokens: number;
}

/** Settled-window sums plus the elapsed settled minutes (the rate denominator). */
export interface SettledTotals {
  input: number;
  output: number;
  cacheRead: number;
  messages: number;
  tokens: number;
  minutes: number;
}

/** Fold the components of the settled buckets (by `indices`) into one total. */
export function sumSettled(
  buckets: BucketComponents[],
  indices: number[],
  bucketMinutes: number,
): SettledTotals {
  const t: SettledTotals = {
    input: 0,
    output: 0,
    cacheRead: 0,
    messages: 0,
    tokens: 0,
    minutes: indices.length * bucketMinutes,
  };
  for (const i of indices) {
    const b = buckets[i]!;
    t.input += b.input;
    t.output += b.output;
    t.cacheRead += b.cacheRead;
    t.messages += b.messages;
    t.tokens += b.tokens;
  }
  return t;
}

/** Cache-read share of all reads (cacheRead / (input + cacheRead)); null if no reads. */
export function cacheHitRatio(t: SettledTotals): number | null {
  const denom = t.input + t.cacheRead;
  return denom > 0 ? t.cacheRead / denom : null;
}

/** Output-token share of total tokens; null if no tokens. */
export function outputShare(t: SettledTotals): number | null {
  return t.tokens > 0 ? t.output / t.tokens : null;
}

/** Messages per minute over the settled window; null if the window is empty. */
export function msgsPerMin(t: SettledTotals): number | null {
  return t.minutes > 0 ? t.messages / t.minutes : null;
}

/**
 * The "now" rate: the smoothed line's value at the newest SETTLED bucket — the
 * same figure the overlay's right edge (pre-shading) shows. `null` when there
 * is no settled bucket (item 6: the tile then reads "—" like the others, rather
 * than falling back to a still-filling bucket's depressed value).
 */
export function rateNow(
  smoothed: (number | null)[],
  settled: number[],
): number | null {
  if (settled.length === 0) return null;
  return smoothed[settled[settled.length - 1]!] ?? null;
}

/**
 * Percentage label with a false-100% guard (item 8). A ratio that rounds to
 * ≥99.5% but is not EXACTLY 1 would otherwise print a permanently
 * uninformative "100%" (real cache-hit here is essentially always >99%). In
 * that band we truncate (never round up) to two decimals, trimming trailing
 * zeros, so "99.993%" shows "99.99%" and only an exact 1 ever reads "100%".
 * Values below the band use plain integer percent. `null`/non-finite → "—".
 */
export function fmtPct(x: number | null): string {
  if (x === null || !Number.isFinite(x)) return "—";
  if (x >= 1) return "100%";
  const pct = x * 100;
  if (pct <= 0) return "0%";
  if (pct >= 99.5) {
    // Truncate to 2 decimals: floor can never carry <100 up to 100.
    const t = Math.floor(pct * 100) / 100;
    return `${t.toFixed(2).replace(/\.?0+$/, "")}%`;
  }
  return `${Math.round(pct)}%`;
}

/** msgs/min display: one decimal under 10, whole number above; null → "—". */
export function fmtMsgsPerMin(x: number | null): string {
  if (x === null || !Number.isFinite(x)) return "—";
  return x.toFixed(x < 10 ? 1 : 0);
}
