// Pure, DOM-free math behind the right-rail overlay + stat row.
// Kept out of webclient.ts — which is DOM-bound
// and never imported by the suite — so `bun test` can pin the smoothing,
// settled-set selection, weekly-budget segmentation, and stat reducers
// directly. Deterministic given its arguments (no Date.now(), no DOM); the one
// import is a type, erased at build.

import type { Limits, LimitWindow } from "./liveview";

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

// --- Cumulative share of the weekly budget -----------------------------------
//
// The overlay the ≤7d windows draw instead of a $/h burn line: how much of the
// WEEKLY budget has been consumed, restarting at each weekly reset. The `$/H
// NOW` tile already states the burn rate as one number; what the chart is
// actually asked — which models pushed me to 75% of the week — had no line.

/** Milliseconds in a weekly limit window. */
export const WEEK_MS = 7 * 24 * 3600 * 1000;

/** Minutes in one — the widest window this overlay is drawn for. */
export const WEEK_MINUTES = 7 * 24 * 60;

/**
 * The budget the cumulative line divides by: `costBudgetUSD` under the Cost
 * toggle, `tokenBudget` under Tokens (never a silent fall back to the other —
 * they differ by ~5 orders of magnitude). Null means "no overlay": the caller
 * keeps the burn-rate line it has always drawn. Three ways that happens, all of
 * them ordinary states rather than errors:
 *
 *   * NO `sevenDay` WINDOW — `lim` is null, or the snapshot carries no weekly
 *     window. The project page's Stats tab passes `lim: null` deliberately (its
 *     own comment: an all-account allowance "means nothing beside one project's
 *     series"), and that reasoning is stronger here — anchoring one project's
 *     columns to an account-wide gauge would be actively wrong.
 *   * A WINDOW WIDER THAN A WEEK. The line restarts at every reset, so 30 days
 *     is four sawteeth of which only the last one has a gauge to anchor to.
 *   * NO `estimate`. `estimateLimit` (limits.ts) returns null whenever
 *     `usedPercentage` is 0 — early in a week there is no back-extrapolated
 *     budget to divide by at all.
 */
export function weeklyBudgetFor(
  sevenDay: LimitWindow | null,
  metric: "cost" | "tokens",
  windowMinutes: number,
): number | null {
  if (!sevenDay?.estimate || windowMinutes > WEEK_MINUTES) return null;
  const b =
    metric === "cost" ? sevenDay.estimate.costBudgetUSD : sevenDay.estimate.tokenBudget;
  return Number.isFinite(b) && b > 0 ? b : null;
}

/**
 * The weekly window an instant belongs to, as its start in epoch-ms.
 *
 * `currentWeekStart` is the SERVER's effective start for the live week
 * (`sevenDay.windowStartSec`), never a re-derivation: an out-of-band
 * `weeklyWindowStartISO` clamp pushes it forward of `resetMs − WEEK_MS` without
 * moving the reset, and the gauge's own spend is measured from there. Anything
 * at or after it belongs to the live week.
 *
 * Everything before it falls back to the derived 7-day grid marching back from
 * `resetMs` — every PAST boundary is derivable even though no past snapshot was
 * ever stored — so the remainder a clamp cut off becomes its own segment rather
 * than being folded into the week the gauge is counting. `resetMs` is
 * `sevenDay.resetsAt`, and `win()` (limits.ts) drops a window whose reset has
 * passed, so it is always in the future.
 */
export function weekStartOf(ms: number, resetMs: number, currentWeekStart: number): number {
  if (ms >= currentWeekStart) return currentWeekStart;
  return resetMs - Math.ceil((resetMs - ms) / WEEK_MS) * WEEK_MS;
}

/**
 * Where an even burn stands at instant `ms`, in % of budget: 0 at `weekStart`,
 * 100 at `weekEnd`. Those are a whole `WEEK_MS` apart on any ordinary week; a
 * live window an out-of-band clamp has narrowed spends the same 100% over the
 * shorter span, which is why the end is passed rather than assumed.
 */
export function evenBurnPct(ms: number, weekStart: number, weekEnd: number): number {
  return (100 * (ms - weekStart)) / (weekEnd - weekStart);
}

/** One weekly window's run of columns, with its own 0-based cumulative curve. */
export interface WeekSegment {
  /** Epoch-ms start of the weekly window these columns fall in. */
  weekStart: number;
  /**
   * Epoch-ms end of that window — the reported reset for the live week (which a
   * clamp can leave less than `WEEK_MS` after `weekStart`), `weekStart +
   * WEEK_MS` for an older one. The even-burn diagonal's 100% mark.
   */
  weekEnd: number;
  /** Column index range, inclusive both ends. */
  from: number;
  to: number;
  /** Cumulative % of the weekly budget at each column in `[from..to]`. */
  cum: number[];
  /** Where the week already stood when this segment's first column opened. */
  offset: number;
  /** True for the CURRENT week — the only segment tied to the gauge. */
  anchored: boolean;
  /** An older week the window opens partway into: starts at 0, de-emphasised. */
  partial: boolean;
}

/**
 * Split the columns into weekly windows and give each its own cumulative curve.
 *
 * THE ANCHOR — the one full statement of it; `drawWeeklyPctOverlay`
 * (webclient.ts) and the docs point here rather than repeating it. For a window
 * shorter than a week the current segment does not start at zero: it starts
 * where the week already stood when the window opened, and so lands on the
 * gauge's own number:
 *
 *     offset = gauge% − (in-window spend ÷ weekly budget × 100)   // clamped ≥ 0
 *
 * That landing is structural, not luck: `costBudgetUSD` is back-extrapolated as
 * `spend ÷ used%` (`estimateLimit`), so over a full weekly window our own spend
 * divided by that budget IS the gauge percentage — provided both are measured
 * over the same window, which is why `o.weekStartMs` must be the server's
 * effective start (`sevenDay.windowStartSec`) and not `resetMs − WEEK_MS`.
 *
 * The clamp at 0 is the one case where the endpoint can MISS the gauge: when
 * in-window spend already exceeds it, the offset would be negative, and a line
 * that dips below the axis is a worse lie than one that reads high. It happens
 * when the two are measured over different windows — the pre-clamp case above,
 * or a snapshot lagging its own spend.
 *
 * NEVER RE-DERIVE THE PERCENTAGE FROM SPEND while the gauge is available. The
 * gauge PRINTS a whole number, so the line's absolute level inherits its ±0.5%
 * (`weeklyOverlayFor` rounds to that same integer); agreeing with the gauge is
 * the entire point of the anchor, and a re-derived level would put the two
 * panels exactly that rounding apart.
 *
 * An OLDER segment gets no anchor: that week's `used %` was never recorded
 * anywhere, so it starts at 0 and is flagged `partial` whenever the window opens
 * after the week did — which is every straddling case except one that happens to
 * open on the reset. A `partial` curve is REBASED, so it may not be compared
 * with anything absolute (see `drawWeeklyPctOverlay`).
 *
 * `colTotals` is in the metric's own units and must match `budget`'s.
 *
 * AFTER A CONFIRMED FABLE-ONLY RESET (`o.discard`) the gauge counts in-window
 * spend minus the Fable spend the reset discarded, and so does the budget. The
 * anchored curve subtracts that amount in the column holding the reset
 * instant, so its END lands on the gauge again. A view that opens after the
 * reset has nothing discarded in it and takes no drop. Before the drop the
 * level is spend ÷ the reduced budget, which need not match what the counter
 * read then (replayed at 11-16 18:00Z: the cost line stood above it, the token
 * line below), and the hover readout prints values over 100 unclamped.
 */
export function weekSegments(
  startsMs: number[],
  colTotals: number[],
  o: {
    budget: number;
    gaugePct: number;
    resetMs: number;
    weekStartMs: number;
    bucketMinutes: number;
    discard?: { atMs: number; amount: number } | null;
  },
): WeekSegment[] {
  const bucketMs = o.bucketMinutes * 60_000;
  const segs: WeekSegment[] = [];
  for (let i = 0; i < startsMs.length; i++) {
    // QUANTISED BY ONE BUCKET, deliberately: a column is placed by its START,
    // while a reset is an arbitrary instant and the grid is epoch-floored. The
    // column CONTAINING a reset therefore goes to the outgoing week, taking its
    // post-reset spend with it — so the seam is drawn up to one bucket late and
    // the new week's first level is understated by up to one bucket's spend.
    // Bounded by exactly that (≤1 h at the ≤7d rung this overlay runs on), and
    // the anchor absorbs it at the right-hand end, which is computed from
    // whatever the segment actually holds. Splitting a column proportionally
    // would misreport the columns themselves, which are not split.
    const ws = weekStartOf(startsMs[i]!, o.resetMs, o.weekStartMs);
    let g = segs[segs.length - 1];
    if (!g || g.weekStart !== ws) {
      const anchored = ws === o.weekStartMs;
      g = {
        weekStart: ws,
        weekEnd: anchored ? o.resetMs : ws + WEEK_MS,
        from: i,
        to: i,
        cum: [],
        offset: 0,
        anchored,
        partial: false,
      };
      segs.push(g);
    }
    g.to = i;
    const prev = g.cum.length ? g.cum[g.cum.length - 1]! : 0;
    let add = colTotals[i]!;
    const d = o.discard;
    if (
      d &&
      g.anchored &&
      startsMs[g.from]! < d.atMs &&
      startsMs[i]! <= d.atMs &&
      d.atMs < startsMs[i]! + bucketMs
    ) {
      add -= d.amount;
    }
    g.cum.push(prev + (add / o.budget) * 100);
  }
  for (const g of segs) {
    if (g.anchored) {
      // `cum` still holds the un-offset in-window share here, so its last entry
      // is exactly the "total in-window spend ÷ budget × 100" term.
      g.offset = Math.max(0, o.gaugePct - g.cum[g.cum.length - 1]!);
    } else {
      g.partial = startsMs[g.from]! > g.weekStart + o.bucketMinutes * 60_000;
    }
    if (g.offset !== 0) g.cum = g.cum.map((v) => v + g.offset);
  }
  return segs;
}

/** Everything the cumulative overlay needs from `/api/limits`, or null for none. */
export interface WeeklyOverlay {
  /** `costBudgetUSD` or `tokenBudget`, matching the active metric's units. */
  budget: number;
  /** The gauge's printed INTEGER — see `weekSegments`' anchor note. */
  gaugePct: number;
  /** Epoch-ms of the reported reset. */
  resetMs: number;
  /** Epoch-ms of the week's EFFECTIVE start (`sevenDay.windowStartSec`). */
  weekStartMs: number;
  /**
   * The spend a confirmed Fable-only reset took out of the gauge, in the
   * metric's units, and its instant (`sevenDay.fableDiscard`); null otherwise.
   */
  discard: { atMs: number; amount: number } | null;
}

/**
 * The one seam between `/api/limits` and the overlay: metric selection, the
 * gauge's rounding, seconds→ms, and the effective week start, all in a place the
 * suite can reach (the call site in `renderSeriesPanel` is DOM-bound and was
 * where every one of those four silently lived). Null means "draw the burn line
 * instead" — the caller's single null check; `weeklyBudgetFor` documents the
 * three ways that happens.
 */
export function weeklyOverlayFor(
  lim: Limits | null,
  metric: "cost" | "tokens",
  windowMinutes: number,
): WeeklyOverlay | null {
  const sevenDay = lim?.snapshot?.sevenDay ?? null;
  if (!sevenDay) return null;
  const budget = weeklyBudgetFor(sevenDay, metric, windowMinutes);
  if (budget === null) return null;
  return {
    budget,
    // The gauge renders `Math.round(usedPct)`, and the promise the docs make is
    // that the line lands on the integer the reader SEES.
    gaugePct: Math.round(sevenDay.usedPercentage),
    resetMs: sevenDay.resetsAt * 1000,
    weekStartMs: sevenDay.windowStartSec * 1000,
    discard: sevenDay.fableDiscard
      ? {
          atMs: sevenDay.fableDiscard.atSec * 1000,
          amount:
            metric === "cost" ? sevenDay.fableDiscard.costUSD : sevenDay.fableDiscard.totalTokens,
        }
      : null,
  };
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
 * The span the "now" rate averages over. THREE HOURS, and it is not cosmetic:
 * the ≤7d rung went to 60-min buckets (PR 1), so "the last settled bucket" —
 * what this figure used to be — became one hour of wall clock, and the tile
 * reported whichever hour the page happened to be loaded on.
 *
 * MEASURED on the real weekly series (169 hourly columns, 2026-08-09) by
 * replaying every settled hour as if it were "now": of the 126 hours where
 * there was a burn worth quoting at all (≥ $1/h over the trailing three), the
 * two forms disagree by 3x or more on 24 of them, worst case $0.00/h against a
 * real $37.96/h. The jump the figure makes from one hour to the next falls with
 * it — median $9.65/h → $6.77/h, max $73.19/h → $27.50/h.
 */
export const RATE_NOW_SPAN_MINUTES = 180;

/**
 * How many trailing buckets the "now" rate averages, and THE GUARD: a bucket
 * wider than the span rounds to 0 and is floored back to 1, i.e. the last
 * settled bucket alone.
 *
 * WHAT THE UNGUARDED FORM ACTUALLY DOES, since the obvious guess is wrong and a
 * previous version of this comment made it: `round(180 / 1440)` is 0, and
 * `settled.slice(-0)` is `slice(0)` — the WHOLE settled array, not an empty one
 * (verified in bun: `[1,2,3].slice(-0)` → `[1,2,3]`). So the failure is not a
 * visible $0.00/h; it is a PLAUSIBLE WRONG NUMBER — the 30d/1y rungs would
 * quote the mean over the ENTIRE window and label it "now", with nothing on
 * screen to say so. Measured on the real 30d window (2026-08-09, 31 daily
 * columns, 29 of them settled): the unguarded form reads $17.08/h — the 29-day
 * mean — against the $21.93/h the last settled day actually cost.
 *
 * `round` on the ladder's rungs (2/5/10/15/30/60/1440/10080) is exact at 180
 * min for every sub-day rung — 90/36/18/12/6/3 buckets — and lands on the floor
 * for the two above it.
 */
export function trailingRateBuckets(
  bucketMinutes: number,
  spanMinutes = RATE_NOW_SPAN_MINUTES,
): number {
  return Math.max(1, Math.round(spanMinutes / bucketMinutes));
}

/**
 * The "now" rate: total over the trailing `RATE_NOW_SPAN_MINUTES` of SETTLED
 * columns, per hour. `null` when there is no settled bucket at all (the header
 * stat then reads "—" like the others, rather than falling back to a
 * still-filling bucket's depressed value).
 *
 * Takes its columns off `settled` rather than off a slice of the grid, so the
 * still-filling tail and a partial oldest bucket are excluded here exactly as
 * they are everywhere else on this panel — and the divisor is the number of
 * buckets actually taken, so a window holding fewer than the full span reports
 * the rate over what it has instead of dividing three hours into one.
 */
export function rateNowTrailing(
  colTotals: number[],
  settled: number[],
  bucketMinutes: number,
  spanMinutes = RATE_NOW_SPAN_MINUTES,
): number | null {
  if (settled.length === 0) return null;
  const take = settled.slice(-trailingRateBuckets(bucketMinutes, spanMinutes));
  let sum = 0;
  for (const i of take) sum += colTotals[i] ?? 0;
  const hrs = (take.length * bucketMinutes) / 60;
  return hrs > 0 ? sum / hrs : null;
}

/** The real span `rateNowTrailing` averaged over, in minutes — for the caption. */
export function rateNowSpanMinutes(
  bucketMinutes: number,
  settledCount: number,
  spanMinutes = RATE_NOW_SPAN_MINUTES,
): number {
  return (
    Math.min(settledCount, trailingRateBuckets(bucketMinutes, spanMinutes)) * bucketMinutes
  );
}

/** What the hover readout says about one column, before any formatting. */
export interface ColumnFacts {
  /** The hovered bucket's own total, in the metric's units. */
  value: number;
  /**
   * Running total from the window's first COUNTED column through this one — or
   * null for a `dropFirst` partial oldest bucket, which is counted nowhere else
   * on the panel and so has no honest running total to quote. The caller words
   * the null ("partial oldest bucket") rather than printing a number.
   */
  running: number | null;
  /** `value` as a percentage of `basis`' denominator; null when it is 0. */
  sharePct: number | null;
  /**
   * WHICH DENOMINATOR `sharePct` used, so the caller can word it rather than
   * guess: the weekly budget when the panel has one (the same divisor the
   * cumulative line uses, so "0.6% of the week" and the line agree), otherwise
   * the visible window's own total.
   */
  basis: "week" | "window";
}

/**
 * The hovered column's facts. One place for the two denominators, because the
 * readout's share and the drawn line have to divide by the SAME budget — a
 * readout quoting a share of the window beside a line measuring the week is two
 * different percentages under one cursor.
 *
 * BOTH TOTALS ARE THE SETTLED ONES, matching the four header stats exactly: the
 * window denominator sums only `settled`, so a column's share does not shrink
 * from under the reader as the still-filling tail lands, and `running` starts
 * past a `dropFirst` partial oldest bucket, which the panel excludes everywhere
 * else. The hovered column itself is always quoted at its own value even when
 * it is still filling — the readout's "faded: still filling in" clause is what
 * flags that, not a missing number.
 *
 * THE DROPPED PARTIAL EDGE IS THE ONE COLUMN WITH NO DERIVED FIGURES. It is
 * still drawn and still hoverable, but it is out of the running sum, out of the
 * settled denominator and out of all four header stats — so quoting it like any
 * other column printed its own value beside a running total that starts after
 * it, plus a share of a denominator it is not in:
 * `columnFacts([100,1,2,3], 0, {budget: null, settled: [1,2,3], dropFirst: true})`
 * gave `{value: 100, running: 0, sharePct: 1666.67}`. It now returns its own
 * value and nulls, which the readout words as "partial oldest bucket".
 */
export function columnFacts(
  colTotals: number[],
  i: number,
  o: {
    /**
     * The weekly budget, or null for the window basis. Null is also the right
     * answer for a column whose own week has no absolute level — see
     * `weekBasisAt`, which the caller consults before passing one.
     */
    budget: number | null;
    /** The settled column indices (`settledIndices`), the shared denominator. */
    settled: number[];
    /** True when the oldest bucket is a partial span excluded panel-wide. */
    dropFirst: boolean;
  },
): ColumnFacts {
  const value = colTotals[i] ?? 0;
  if (o.dropFirst && i === 0) return { value, running: null, sharePct: null, basis: "window" };
  let running = 0;
  for (let k = o.dropFirst ? 1 : 0; k <= i && k < colTotals.length; k++) running += colTotals[k]!;
  const week = o.budget !== null && o.budget > 0;
  let denom = o.budget ?? 0;
  if (!week) {
    denom = 0;
    for (const k of o.settled) denom += colTotals[k] ?? 0;
  }
  return {
    value,
    running,
    sharePct: denom > 0 ? (value / denom) * 100 : null,
    basis: week ? "week" : "window",
  };
}

/**
 * Whether column `i` may be quoted as a share "of the week" at all.
 *
 * Only the segments whose cumulative curve is an ABSOLUTE percentage qualify —
 * the same test `cumPctAt` applies, so the readout's share and its "week at N%"
 * clause appear and disappear together. A REBASED (`partial`) segment is an
 * older week the window merely opens partway into: its own `used %` was never
 * recorded, and dividing its columns by the CURRENT week's budget quotes one
 * week's spend against another week's allowance. Measured on the live 7d window
 * straddling a reset: 51 of 169 columns were reporting "% of the week" that way.
 *
 * A column in no segment at all (there should be none — `weekSegments` covers
 * every index) falls back to the window basis rather than to a wrong week.
 */
export function weekBasisAt(segments: WeekSegment[] | null, i: number): boolean {
  if (!segments) return false;
  for (const s of segments) {
    if (i < s.from || i > s.to) continue;
    return !s.partial;
  }
  return false;
}

/**
 * The cumulative line's own value at column `i` — the level the reader can see
 * — or null for a column in a REBASED segment, whose curve was zeroed because
 * that week's `used %` was never recorded (see `weekSegments`) and so means
 * nothing as an absolute percentage.
 */
export function cumPctAt(segments: WeekSegment[], i: number): number | null {
  for (const s of segments) {
    if (i < s.from || i > s.to) continue;
    return s.partial ? null : s.cum[i - s.from] ?? null;
  }
  return null;
}

/**
 * The widest bucket the quiet-hours shading is drawn at. Above it — the 30d and
 * longer windows, on 1440- and 10080-min buckets — a night is a fraction of one
 * column, so the shading would be a wash over the whole plot that says nothing
 * about any column in it.
 *
 * THE VALUE ITSELF IS UNREACHABLE on the shipped ladder: `seriesBucketMinutes`
 * (routes.ts) only ever returns 2/5/10/15/30/60/1440/10080, so the boundary a
 * reader can actually observe is "on at 60, off at 1440". 720 is the midpoint
 * that states the INTENT (a bucket up to half a day can still hold a night) and
 * keeps the rule correct for the `?bucket=` override, which is not restricted to
 * the ladder.
 */
export const DARK_SHADING_MAX_BUCKET_MINUTES = 720;

/**
 * The projection's quiet hours (`Projection.dark`, already merged `[from, to)`
 * epoch ranges), TILED ACROSS WHOLE WEEKS and then clipped to the visible
 * window. Ranges outside it drop; one straddling an edge is cut at the edge.
 * Undefined/empty in → empty out: an older server's payload carries no `dark`
 * at all, and that is "no shading", never an error.
 *
 * WHY TILE. The payload spans only the CURRENT weekly limit window —
 * `projection.dark` is built as `darkRanges(…, windowStartMs, resetMs)`
 * (projection.ts), because its other consumer is the limit card's burn-up chart,
 * which draws exactly that window. This chart's grid is a TRAILING window ending
 * now, so on the 7d view everything older than the weekly window start had no
 * shading at all: measured on the live dashboard, the first 63 of 169 hours —
 * two whole nights — were unshaded while later, identical nights were shaded,
 * under a caption promising "shaded columns = hours you rarely work".
 *
 * The model behind the ranges is weekly-periodic by construction (`darkHours`
 * is 168 hour-of-week flags, `darkRanges` looks each hour up with `slotOfWeek`),
 * so shifting a range by a whole week lands it on the same slots it came from.
 * KNOWN IMPRECISION: tiling by an exact 168 h drifts by an hour across a DST
 * boundary inside the grid, so a tiled night can sit an hour off its true local
 * position there. Accepted — the bands are advisory background, and the
 * alternative is shipping the 168 flags to the browser to re-index in its own
 * zone, which `Projection.dark` exists specifically to avoid.
 *
 * Output is sorted and merged, for the same reason `darkRanges` merges:
 * abutting rects render with hairline seams between them where one does not.
 */
export function darkSpansIn(
  dark: Array<[number, number]> | undefined,
  fromMs: number,
  toMs: number,
): Array<[number, number]> {
  const clipped: Array<[number, number]> = [];
  for (const [a, b] of dark ?? []) {
    if (!(b > a)) continue;
    // The whole-week shifts whose copy of [a, b) can still touch the grid; both
    // ends are inclusive bounds on k, and an empty range simply never iterates.
    const kLo = Math.ceil((fromMs - b) / WEEK_MS);
    const kHi = Math.floor((toMs - a) / WEEK_MS);
    for (let k = kLo; k <= kHi; k++) {
      const lo = Math.max(a + k * WEEK_MS, fromMs);
      const hi = Math.min(b + k * WEEK_MS, toMs);
      if (hi > lo) clipped.push([lo, hi]);
    }
  }
  clipped.sort((p, q) => p[0] - q[0]);
  const out: Array<[number, number]> = [];
  for (const [lo, hi] of clipped) {
    const last = out[out.length - 1];
    if (last && lo <= last[1]) last[1] = Math.max(last[1], hi);
    else out.push([lo, hi]);
  }
  return out;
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
