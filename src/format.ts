// Pure formatting + chart-scaling helpers, shared by the server (for the
// date-boundary math behind /api/summary) and the browser client (compiled by
// Bun's bundler, so there is a single tested source of truth). Everything here
// is deterministic given its arguments — no `Date.now()`, no DOM — so it is
// exercised directly by `bun test`.

/**
 * Compact token count: 1234 -> "1.2k", 1_200_000 -> "1.2M". Values below 1000
 * are shown as-is. One decimal, trailing ".0" trimmed. Negatives are clamped to
 * 0 (token counts are never negative, but guard anyway).
 */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  const units: [number, string][] = [
    [1_000_000_000, "B"],
    [1_000_000, "M"],
    [1_000, "k"],
  ];
  for (const [factor, suffix] of units) {
    if (n >= factor) {
      const v = n / factor;
      const s = v >= 100 ? v.toFixed(0) : v.toFixed(1);
      return trimZero(s) + suffix;
    }
  }
  return String(Math.round(n));
}

function trimZero(s: string): string {
  return s.replace(/\.0$/, "");
}

/** USD with two decimals and a thousands separator: 1234.5 -> "$1,234.50". */
export function formatUsd(n: number): string {
  if (!Number.isFinite(n)) return "$0.00";
  const neg = n < 0;
  const abs = Math.abs(n);
  const s = abs.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${neg ? "-" : ""}$${s}`;
}

/** Relative "time ago" for an ISO timestamp, against `now` (default: real now). */
export function formatRelative(iso: string, now: Date = new Date()): string {
  if (!iso) return "never";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "never";
  const secs = Math.round((now.getTime() - then) / 1000);
  if (secs < 0) return "just now";
  if (secs < 60) return "just now";
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.round(months / 12)}y ago`;
}

/**
 * Compact countdown for a number of seconds until a reset: "2d 4h", "3h 12m",
 * "5m". Sub-minute (or non-positive) reads "now". Mirrors the status line's
 * `Nh Mm` / `Nd Nh` style so the dashboard and prompt agree.
 */
export function formatCountdown(secs: number): string {
  if (!Number.isFinite(secs) || secs <= 30) return "now";
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${Math.max(1, m)}m`;
}

// --- Local-date boundary helpers (drive /api/summary buckets) ----------------
//
// All buckets are in LOCAL time, matching the store's `local_date` column.

/** Local YYYY-MM-DD for a Date. */
export function ymd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Local date of `now` (default: today). */
export function todayStr(now: Date = new Date()): string {
  return ymd(now);
}

/** Local date of the Monday starting the week containing `now`. */
export function weekStartStr(now: Date = new Date()): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dow = d.getDay(); // 0=Sun..6=Sat
  const backToMonday = (dow + 6) % 7; // Mon->0, Sun->6
  d.setDate(d.getDate() - backToMonday);
  return ymd(d);
}

/** Local date of the first day of the month containing `now`. */
export function monthStartStr(now: Date = new Date()): string {
  return ymd(new Date(now.getFullYear(), now.getMonth(), 1));
}

// --- Chart scaling (hand-rolled SVG bars, no chart library) -------------------

/** Round `v` up to a "nice" 1/2/2.5/5 * 10^k value for a clean axis top. */
export function niceMax(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 1;
  const exp = Math.floor(Math.log10(v));
  const pow = Math.pow(10, exp);
  const frac = v / pow;
  let niceFrac: number;
  if (frac <= 1) niceFrac = 1;
  else if (frac <= 2) niceFrac = 2;
  else if (frac <= 2.5) niceFrac = 2.5;
  else if (frac <= 5) niceFrac = 5;
  else niceFrac = 10;
  return niceFrac * pow;
}

export interface ChartScale {
  /** Axis top (a nice round number >= max data value). */
  max: number;
  /** Evenly spaced tick values from 0 to `max`, inclusive. */
  ticks: number[];
}

/**
 * Compute an axis top and tick values for a set of bar values. `tickCount` is
 * the number of intervals (so `ticks.length === tickCount + 1`).
 */
export function chartScale(values: number[], tickCount = 4): ChartScale {
  const peak = values.reduce((m, v) => (v > m ? v : m), 0);
  const max = niceMax(peak);
  const ticks: number[] = [];
  for (let i = 0; i <= tickCount; i++) ticks.push((max / tickCount) * i);
  return { max, ticks };
}

/**
 * Pixel heights for bars given the data, an axis top, and the plot height.
 * A zero value yields a zero-height bar; values are clamped to [0, max].
 */
export function barHeights(values: number[], max: number, height: number): number[] {
  if (max <= 0) return values.map(() => 0);
  return values.map((v) => {
    const clamped = Math.max(0, Math.min(v, max));
    return (clamped / max) * height;
  });
}

// --- Session hourly-bucket prep (drives the session drill-down chart) ---------

const HOUR_MS = 3_600_000;
/** ~14 days. Beyond this we skip zero-filling to avoid absurd bar counts. */
export const SESSION_HOUR_FILL_CAP = 336;

/** One UTC hour bucket as the store emits it (hour = "…T10:00:00Z"). */
export interface SessionHourInput {
  hour: string;
  totalTokens: number;
  costUSD: number;
  messages: number;
}

/** A chart-ready hour bucket: values plus local-time labels. */
export interface PreparedSessionHour {
  /** Unambiguous full local timestamp for the per-bar tooltip, "YYYY-MM-DD HH:MM". */
  tooltip: string;
  /** X-axis label: "HH:MM" for a single local day, "MM-DD HH:MM" across days. */
  label: string;
  totalTokens: number;
  costUSD: number;
  messages: number;
}

/** Local "HH:MM" for a Date. */
export function localHm(d: Date): string {
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * Whether a session-timeline axis/tooltip must carry the local date (MM-DD)
 * rather than a bare "HH:MM". True when the span touches more than one local
 * calendar day, or when the tick step is a whole day or more — a resumed
 * session can put two ticks a day apart, and both reading "09:00" (or a
 * tooltip reading "09:00–14:00" across 28 h) is ambiguous. Mirrors the
 * multi-day label switch in prepSessionHours. `t0`/`t1` are epoch ms.
 */
export function timelineSpansDays(t0: number, t1: number, stepMs: number): boolean {
  if (stepMs >= HOUR_MS * 24) return true;
  return ymd(new Date(t0)) !== ymd(new Date(t1));
}

/**
 * Whitespace-collapsed one-liner — the shape session titles are harvested in
 * (`firstUserTextFromEntry` in parse.ts). Newlines, tabs and runs of spaces all
 * become a single space, and the result is trimmed, so a multi-line prompt can
 * sit on one line of chrome.
 */
export function collapseWs(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** A timeline instant as "HH:MM", or "MM-DD HH:MM" when dates are needed. */
export function timelineTimeLabel(d: Date, withDate: boolean): string {
  return withDate ? `${ymd(d).slice(5)} ${localHm(d)}` : localHm(d);
}

/**
 * Turn the store's UTC hour buckets into chart-ready buckets labelled in LOCAL
 * time (every other surface in the app is local), zero-filling idle hours so a
 * gap between two active hours is visible rather than collapsed into adjacent
 * bars. The store's UTC bucketing stays untouched — this is a display-only
 * transform.
 *
 * - Each bucket's UTC instant is converted to local time for its label. When
 *   the buckets span more than one local day the label carries the date too
 *   ("07-03 10:00") so repeated "HH:MM" across days aren't ambiguous.
 * - Missing hours between the first and last bucket are filled with zeros — but
 *   only up to `SESSION_HOUR_FILL_CAP` (~14 days). A longer span renders its
 *   sparse buckets as-is instead of thousands of empty bars.
 *
 * Pure and deterministic given the machine's timezone; labels are derived via
 * the standard local Date getters so tests can reproduce them TZ-robustly.
 */
export function prepSessionHours(hours: SessionHourInput[]): PreparedSessionHour[] {
  if (hours.length === 0) return [];

  const parsed = hours
    .map((h) => ({ t: new Date(h.hour).getTime(), h }))
    .filter((p) => Number.isFinite(p.t))
    .sort((a, b) => a.t - b.t);
  if (parsed.length === 0) return [];

  const byHour = new Map<number, SessionHourInput>();
  for (const p of parsed) byHour.set(p.t, p.h);

  const first = parsed[0]!.t;
  const last = parsed[parsed.length - 1]!.t;
  const spanBuckets = Math.floor((last - first) / HOUR_MS) + 1;

  // Instants to render: a dense hour-by-hour fill within the cap, else the
  // sparse set of active buckets we actually have.
  const instants: number[] =
    spanBuckets <= SESSION_HOUR_FILL_CAP
      ? Array.from({ length: spanBuckets }, (_, i) => first + i * HOUR_MS)
      : parsed.map((p) => p.t);

  // Multi-day iff the rendered buckets touch more than one local calendar day.
  const days = new Set(instants.map((t) => ymd(new Date(t))));
  const multiDay = days.size > 1;

  return instants.map((t) => {
    const d = new Date(t);
    const hm = localHm(d);
    const dateStr = ymd(d);
    const bucket = byHour.get(t);
    return {
      tooltip: `${dateStr} ${hm}`,
      label: multiDay ? `${dateStr.slice(5)} ${hm}` : hm,
      totalTokens: bucket?.totalTokens ?? 0,
      costUSD: bucket?.costUSD ?? 0,
      messages: bucket?.messages ?? 0,
    };
  });
}
