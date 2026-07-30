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

// --- Model identity (colour + label) -----------------------------------------

/**
 * The model families this module knows how to colour. Every family named here
 * must also have a version ladder (`MODEL_VERSION_LADDERS` is a `Record` over
 * this union), so adding a sixth family without a ladder is a compile error
 * rather than a silent fall-through.
 */
type ModelFamily = "opus" | "sonnet" | "haiku" | "fable" | "mythos";

/** A family's versions, newest first — non-empty, so `[0]` is always a version. */
type VersionLadder = readonly [number, ...number[]];

/**
 * Per-family colour anchor. The hex literal is the single source of truth: hue
 * and saturation for the family's darker shades are derived from it, and the
 * family's newest shipped version returns it verbatim (see `modelColor`).
 * Matched in order, first `includes` hit wins — an array rather than a `Record`
 * because that match order is part of the contract.
 */
const MODEL_FAMILIES: [family: ModelFamily, hex: string][] = [
  ["opus", "#4c9aff"],
  ["sonnet", "#7ee787"],
  ["haiku", "#d2a8ff"],
  ["fable", "#f0a35e"],
  ["mythos", "#ff7b9c"],
];

/**
 * Each family's version ladder, newest first. A version's INDEX here is its
 * rank, which picks its lightness — so these hold exactly the versions that
 * exist in the corpus and nothing else. A speculative head (say `haiku: [50,
 * 45]` for an unshipped haiku-5) would demote the shipped haiku to rank 1 and,
 * on a two-entry ladder, hand it the whole range in one step — the current
 * `claude-haiku-4-5-*` would go from #d2a8ff to the darkest shade. With
 * single-entry ladders it stays rank 0 and byte-identical to before.
 *
 * Versions are the two-digit form from `modelVersion` (5 -> 50, 4-8 -> 48).
 * Newest first, so the head doubles as "the current generation" (see
 * `modelVersion`) — the tuple type keeps a ladder from being empty, which is
 * what makes that head lookup total.
 */
export const MODEL_VERSION_LADDERS: Record<ModelFamily, VersionLadder> = {
  opus: [50, 48, 47, 46, 45],
  sonnet: [50, 46, 45, 40],
  haiku: [45],
  fable: [50],
  mythos: [50],
};

/** Lightness (%) of a family's oldest ranked version — the bottom of the ramp. */
const MODEL_OLDEST_L = 38;
/** Saturation/lightness (%) for a version missing from its family's ladder. */
const MODEL_UNRANKED_S = 45;
const MODEL_UNRANKED_L = 55;

/** An HSL triple in CSS units: h in degrees, s and l in percent. */
export interface Hsl {
  h: number;
  s: number;
  l: number;
}

/**
 * Convert a `#rrggbb` literal to HSL. Used to derive the family shade ramps.
 *
 * The six-digit form is the whole contract: anything else throws rather than
 * returning a plausible-looking wrong colour. `#fff` would otherwise parse as
 * 0x000fff (a blue), and a non-hex string as NaN (black).
 */
export function hexToHsl(hex: string): Hsl {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) {
    throw new Error(`hexToHsl expects a #rrggbb literal, got ${JSON.stringify(hex)}`);
  }
  const n = parseInt(hex.replace("#", ""), 16);
  const r = ((n >> 16) & 0xff) / 255;
  const g = ((n >> 8) & 0xff) / 255;
  const b = (n & 0xff) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l: l * 100 };
  const s = d / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === r) h = 60 * (((g - b) / d + 6) % 6);
  else if (max === g) h = 60 * ((b - r) / d + 2);
  else h = 60 * ((r - g) / d + 4);
  return { h, s: s * 100, l: l * 100 };
}

/** Version digits of one side of the family name, date/bracket noise removed. */
function versionDigits(part: string): string {
  return part
    .replace(/\[[^\]]*\]/g, "")
    .replace(/(?<!\d)\d{8}(?!\d)/g, "")
    .replace(/\D/g, "");
}

/** Sentinel from `modelVersion`: no ladder rank, so `modelColor` washes it out. */
const MODEL_VERSION_UNRANKED = -1;

/**
 * The two-digit version encoded in a model id, relative to its family name:
 * `opus-5` -> 50, `opus-4-8` -> 48, `haiku-4-5-20251001` -> 45.
 *
 * A trailing date token and a bracketed context variant are stripped FIRST, so
 * `claude-sonnet-4-20250514` does not read "42" out of the date and
 * `claude-opus-5[1m]` reduces to `claude-opus-5`. Without that, the dated and
 * bracketed spellings of a model would get a different colour from the plain
 * one.
 *
 * Two id shapes carry no version AFTER the family name, and they must not be
 * conflated:
 * - Nothing before it either (`claude-opus`, `claude-haiku-latest`) reads as
 *   the family's current generation — the HEAD of its ladder, whatever that is:
 *   50 for opus, but 45 for haiku, whose newest shipped version is 4-5.
 * - Legacy pre-4 ids put the version BEFORE the family name
 *   (`claude-3-opus-20240229`, `claude-3-5-sonnet-20241022`). Those are the
 *   OLDEST ids in the corpus, so reading them as the current generation would
 *   paint claude-3-opus the same blue as claude-opus-5 — and each other. They
 *   get no rank, which routes them to the washout shade.
 */
function modelVersion(lowerId: string, family: string, ladder: VersionLadder): number {
  const parts = lowerId.split(family);
  const after = versionDigits(parts[1] ?? "").slice(0, 2);
  if (after !== "") return Number(after.padEnd(2, "0"));
  return versionDigits(parts[0] ?? "") === "" ? ladder[0] : MODEL_VERSION_UNRANKED;
}

/**
 * Stable per-model colour: the family fixes hue and saturation, and the
 * version's rank within that family's ladder fixes lightness, so the newest
 * version of a family is its brightest and superseded versions step darker.
 * Nothing depends on what else is on screen, and nothing depends on the id's
 * date suffix or context-variant bracket.
 *
 * - Rank 0 (the family's newest shipped version) returns the hex literal
 *   verbatim rather than a recomputed HSL: the round trip is lossy (#4c9aff ->
 *   hsl(214 100% 65%) -> #4d97ff), and every model in the corpus today is a
 *   rank-0 or older version, so recomputing would nudge live colours.
 * - A version ABSENT from the ladder — a model that shipped after this table
 *   was written, or a legacy pre-4 id whose version precedes the family name —
 *   renders as the family hue washed out (lower saturation, mid lightness):
 *   recognisably in the family, deliberately not a ranked shade. It gets no
 *   rank in either direction; ranking it below the tail would twin the oldest
 *   version and ranking it at 0 would twin the newest, and a new major release
 *   is the likelier case. All un-laddered versions of one family share this one
 *   shade, so two of them are family-distinct but not version-distinct.
 * - An unknown FAMILY still falls back to a deterministic hash -> hue so it
 *   stays consistent across repaints.
 *
 * Shared by the chart segments, timeline bars and legend swatches.
 */
export function modelColor(model: string): string {
  const m = model.toLowerCase();
  const fam = MODEL_FAMILIES.find(([family]) => m.includes(family));
  if (!fam) {
    let h = 0;
    for (let i = 0; i < model.length; i++) h = (h * 31 + model.charCodeAt(i)) >>> 0;
    return `hsl(${h % 360} 55% 60%)`;
  }
  const [family, hex] = fam;
  const ladder = MODEL_VERSION_LADDERS[family];
  const rank = ladder.indexOf(modelVersion(m, family, ladder));
  if (rank === 0) return hex;
  const { h, s, l } = hexToHsl(hex);
  if (rank < 0) return `hsl(${Math.round(h)} ${MODEL_UNRANKED_S}% ${MODEL_UNRANKED_L}%)`;
  const step = (l - MODEL_OLDEST_L) / Math.max(1, ladder.length - 1);
  return `hsl(${Math.round(h)} ${Math.round(s)}% ${Math.round(l - rank * step)}%)`;
}

/** Short model label for the legend (drop the "claude-" prefix). */
export function modelLabel(model: string): string {
  return model.replace(/^claude-/, "");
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

// --- Project session list (Sessions tab) --------------------------------------
//
// Each row carries three measures (cost, duration, messages) in TWO encodings
// answering two different questions, and the split is the whole design:
//
//   - the BAR is RELATIVE — this session's share of what is listed, scaled by
//     `sessionBarScale` below (p95, or the max where p95 has collapsed);
//   - the COLOUR and WEIGHT are ABSOLUTE — `magnitudeTier` against fixed
//     thresholds, so "this was an expensive/long/chatty session" never changes
//     meaning because of what else happens to be on screen.

/**
 * The `p`-quantile (0–1) of `values`, by nearest-rank on the sorted sample.
 * Non-finite entries are dropped.
 *
 * The session list scales its bars to p95 and NOT to the max, because the max is
 * routinely an outlier that flattens the rest of the list: one resumed session
 * spans 213 h against a 23 h runner-up, and against that every other duration
 * bar is a 2px stub. Anything above the scale simply pins the bar at full —
 * "off the scale" is the honest reading, and the exact number is printed beside
 * it either way.
 *
 * Never returns 0: the result is a divisor, so an empty or all-zero sample
 * yields a tiny positive floor and the bars come out empty rather than
 * NaN/Infinity wide.
 *
 * The rank is `floor((n - 1) * p)`, so p=0 is the minimum and p=1 the maximum.
 * NOT the prototype's `floor(n * p)`: that lands on the last index for every
 * n ≤ 20 (`floor(20 * 0.95) === 19`), which makes p95 mean "the max" for exactly
 * the short lists where a single outlier is most visible — the thing this is
 * here to avoid. The two agree to within one index once a list is long enough
 * for it not to matter.
 */
export function percentile(values: number[], p: number): number {
  const v = values.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (!v.length) return 1;
  const rank = Math.floor((v.length - 1) * Math.min(1, Math.max(0, p)));
  return Math.max(v[rank]!, 1e-4);
}

/**
 * The bar scale for one measure of the session list: p95 normally, the MAX when
 * p95 is degenerate.
 *
 * p95 is the right divisor for a spread-out sample (see `percentile`), but on a
 * bot-heavy project the sample isn't spread out at all — 95% of the rows carry
 * the identical value and the interesting sessions are the thin tail above it.
 * Measured: `capra` has messages p95 = 1, so every one of its 200 rows pinned at
 * a full bar and the column said nothing; `muninn` floored 161 of 200 rows on
 * all three measures for the mirror-image reason. Both are the failure the p95
 * scale exists to prevent, arrived at from the other side.
 *
 * Degenerate means p95 has collapsed onto the bottom of the sample: at or below
 * the minimum (so the majority of the list is "full"), or at `percentile`'s
 * positive floor (an empty or all-zero sample). Then the max is the only divisor
 * that still separates the rows, and nothing is pinned. Otherwise p95 stands,
 * and values above it pin at 100% exactly as before.
 */
export function sessionBarScale(values: number[]): number {
  const v = values.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (!v.length) return 1;
  const p95 = percentile(v, 0.95);
  const min = v[0]!;
  const max = v[v.length - 1]!;
  if (p95 <= min || p95 <= 1e-4) return Math.max(max, 1e-4);
  return p95;
}

/**
 * The thresholds the session list emphasises against, inherited verbatim from
 * the layout prototype. `high` is "big by any standard" — $50, 4 h, 500 messages
 * — and `mid` is the "worth noticing" step below it: $10, 90 minutes, 150
 * messages. The mids are hand-picked round numbers a reader can hold, NOT a
 * fixed ratio of `high` (they work out to a fifth, three eighths and three
 * tenths of it respectively).
 *
 * Fixed on purpose: a 900-message session must not stop looking big just because
 * a bigger one happens to be listed beside it. Only the BAR is relative.
 */
export const SESSION_MAGNITUDE: Record<"costUSD" | "minutes" | "messages", { mid: number; high: number }> = {
  costUSD: { mid: 10, high: 50 },
  minutes: { mid: 90, high: 240 },
  messages: { mid: 150, high: 500 },
};

/** How much emphasis one measure of a session row gets. */
export type MagnitudeTier = 0 | 1 | 2;

/**
 * ABSOLUTE magnitude of one measure: 2 = the emphasis tier, 1 = normal ink,
 * 0 = muted. Non-finite values are tier 0 (nothing to shout about).
 *
 * Keyed on the measure rather than taking a mid/high pair, so a call site cannot
 * spell the thresholds out — and cannot pair `messages`' value with `minutes`'
 * thresholds. SESSION_MAGNITUDE is the only table there is.
 */
export function magnitudeTier(
  value: number,
  measure: keyof typeof SESSION_MAGNITUDE,
): MagnitudeTier {
  if (!Number.isFinite(value)) return 0;
  const { mid, high } = SESSION_MAGNITUDE[measure];
  return value >= high ? 2 : value >= mid ? 1 : 0;
}

/**
 * Minutes between two ISO instants, floored at 0. Either side unparseable
 * (or the pair inverted) yields 0 rather than NaN — a row with a broken
 * timestamp gets an empty bar, not a missing one.
 */
export function spanMinutes(fromIso: string, toIso: string): number {
  const a = Date.parse(fromIso);
  const b = Date.parse(toIso);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.max(0, (b - a) / 60000);
}

/** Compact duration from minutes: "45 min" under an hour, else "3.2 h". */
export function formatDurationMinutes(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return "0 min";
  const m = Math.round(minutes);
  return m < 60 ? `${m} min` : `${trimZero((m / 60).toFixed(1))} h`;
}

/**
 * Day-group heading for a session's activity: "Today", "Yesterday", else a
 * short local date ("Mon, Jul 27"). Local-day comparison against `now`, matching
 * every other date bucket in the app.
 *
 * A day in a different calendar year carries the year ("Mon, Jul 27, 2025"): a
 * project's session list scrolls back years, and two "Jul 27" headings a screen
 * apart otherwise read as the same day.
 */
export function dayBucketLabel(iso: string, now: Date = new Date()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "Unknown date";
  const d = new Date(t);
  const key = ymd(d);
  if (key === todayStr(now)) return "Today";
  const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (key === ymd(y)) return "Yesterday";
  return d.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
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
