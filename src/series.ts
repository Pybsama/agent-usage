// Pure, DOM-free math behind the right-rail burn-rate overlay + stat row.
// Kept out of webclient.ts — which is DOM-bound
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

/** One local day's run of columns: `[from, to)` indices, `from` the day's first. */
export interface DaySegment {
  from: number;
  to: number;
  startMs: number;
}

/** An hour label under the axis: which column it sits at, and the local hour. */
export interface HourTick {
  index: number;
  hour: number;
}

/** The day-grid x-axis furniture (see `dayAxisTicks`). */
export interface DayAxis {
  /** Column indices where a new local day begins — one separator line each. */
  separators: number[];
  /** Day runs wide enough to name; narrower ones are dropped, not squeezed. */
  days: DaySegment[];
  hourTicks: HourTick[];
}

/**
 * The bucket rungs whose grid spans enough of a day for a day axis to mean
 * anything: the 24h window (30-min) and the 3-day/weekly ones (60-min). The
 * finer rungs — 2/5/10/15 min, i.e. the 1h/3h/6h/12h windows — keep their five
 * `HH:MM` quartile labels, because a 1h chart that happens to straddle midnight
 * would otherwise trade all five for two weekday names and one hour tick, every
 * night, for an hour.
 */
const DAY_AXIS_BUCKET_MINUTES: readonly number[] = [30, 60];

/** Hours between hour ticks on those rungs. */
const HOUR_TICK_STEP = 6;

/**
 * How much room a weekday label needs, in the chart's own viewBox units.
 *
 * Measured in the running dashboard against the real `.series-dayname` rule
 * (10px/600): the widest short weekday across en/nb/de/fr/es/ja/ru/pt is 27.95
 * (`pt-BR` "DOM."; en-US "MON" is 24.72), so 32 leaves ~2 units of gutter each
 * side of the widest one. A COLUMN COUNT cannot stand in for this — at 169
 * columns a 3-column day is an 11-unit slot for a 24-unit word, which overruns
 * the separator into the next day.
 *
 * Units cancel, so this is scale-correct at every rendered width: `W` is floored
 * at `CHART_MIN_WIDTH`, and below that the whole SVG (label and column pitch
 * alike) scales down together, so a width-vs-width comparison holds where an
 * absolute px threshold would not.
 */
const DAY_NAME_MIN_UNITS = 32;

/**
 * X-axis furniture for a day-spanning grid: separators, weekday runs, hour ticks.
 *
 * The ≤7d rung is 60-min buckets, so a full week is 169 columns — five quartile
 * timestamps under that many columns cannot tell Thursday from Friday.
 *
 * Everything here is selected from each column's LOCAL CALENDAR POSITION, by
 * threshold crossing, and never by testing for an exact local `:00`. The grid is
 * floored from the EPOCH (`store.recentByModelBuckets`, `concurrency.ts`), so at
 * 60-min buckets every column starts on a UTC hour — which is local `:30` in
 * India and Adelaide, `:45` in Nepal and Chatham. An equality test rejected every
 * column in those zones and served them a day axis with ZERO hour labels. The
 * crossing rule also covers the two DST shapes equality got wrong: a half-hour
 * transition mid-grid (Lord Howe), which moves the local minute partway through,
 * and a transition AT local midnight (Santiago, Havana), where the day has no
 * 00:00 to match.
 *
 * `stepPx` is the column pitch in viewBox units; it only decides which day runs
 * are wide enough to name (`DAY_NAME_MIN_UNITS`). Hour ticks are never thinned:
 * at the densest grid this can produce — 169 columns, pitch 3.80 — a 6-hourly
 * tick sits every 22.8 units under an 11.73-unit `"06"`, both measured.
 *
 * Returns `null` — the caller keeps its quartile labels — for a rung off the
 * list, a grid that never crosses a midnight, or a result that would carry no
 * day names AND no hour ticks (the caller pays a taller bottom padding for this
 * axis, and an empty second line is not worth it). Pure: indices and numbers
 * out, formatting left to the caller.
 */
export function dayAxisTicks(
  startsMs: number[],
  bucketMinutes: number,
  stepPx: number,
  minDayUnits = DAY_NAME_MIN_UNITS,
): DayAxis | null {
  if (!DAY_AXIS_BUCKET_MINUTES.includes(bucketMinutes) || startsMs.length < 2) return null;

  // Each column as minutes of LOCAL wall clock, on a scale where a calendar day
  // is exactly 1440 and midnight a multiple of it. `Date.UTC` of the local
  // fields is the reading of the viewer's clock, not an instant — which is the
  // point: a 23- and a 25-hour local day both come out as one day's worth of
  // ordinal, and the repeated hour of a fall-back repeats a value rather than
  // going backwards past a boundary.
  const wall = startsMs.map((ms) => {
    const d = new Date(ms);
    return (
      Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()) / 60_000
    );
  });

  // A separator on the first column of each new local day — the column edge is
  // the closest thing the grid has to the midnight inside the previous column.
  const separators: number[] = [];
  for (let i = 1; i < wall.length; i++) {
    if (Math.floor(wall[i]! / 1440) !== Math.floor(wall[i - 1]! / 1440)) separators.push(i);
  }
  if (separators.length === 0) return null;

  const edges = [0, ...separators, startsMs.length];
  const days: DaySegment[] = [];
  for (let k = 0; k < edges.length - 1; k++) {
    const from = edges[k]!;
    const to = edges[k + 1]!;
    if ((to - from) * stepPx < minDayUnits) continue;
    days.push({ from, to, startMs: startsMs[from]! });
  }

  // One tick per 6-hourly local boundary, at the first column to reach or pass
  // it. `last` is that boundary's wall value, so a boundary already behind the
  // grid's left edge is never labelled and a repeated hour never labels twice.
  const stepMinutes = HOUR_TICK_STEP * 60;
  const hourTicks: HourTick[] = [];
  let last = Math.floor(wall[0]! / stepMinutes) * stepMinutes;
  if (last === wall[0]) hourTicks.push({ index: 0, hour: (last / 60) % 24 });
  for (let i = 1; i < wall.length; i++) {
    const boundary = Math.floor(wall[i]! / stepMinutes) * stepMinutes;
    if (boundary <= last) continue;
    last = boundary;
    hourTicks.push({ index: i, hour: (boundary / 60) % 24 });
  }

  if (days.length === 0 && hourTicks.length === 0) return null;
  return { separators, days, hourTicks };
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
