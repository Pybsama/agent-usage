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
