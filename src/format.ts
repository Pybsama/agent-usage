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

/**
 * `modelLabel` sized for the session timeline's gutter: the release-date suffix
 * dropped, so `claude-sonnet-4-5-20250929` reads `sonnet-4-5`.
 *
 * The gutter is ~160px of 10px type shared between the agent type, the model and
 * the effort, and the date is the one part of an id that never separates two
 * rows of the SAME session from each other — where a legend has room to print
 * the id whole, this does not. The full id stays in the row's tooltip.
 *
 * The context-variant bracket STAYS (`opus-5[1m]`): unlike the date it IS a real
 * difference between two rows, and it costs four characters.
 */
export function modelShortLabel(model: string): string {
  return modelLabel(model).replace(/-\d{8}(?!\d)/, "");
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
 * NOT the deleted layout prototype's `floor(n * p)`: that lands on the last index for every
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
 * the pre-promotion layout prototype (deleted in #58). `high` is "big by any standard" — $50, 4 h, 500 messages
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

// --- Session-timeline gutter: agent type · model · effort ---------------------
//
// The waterfall's gutter reads `gp · opus-5 · med` — an abbreviated agent type
// in foreground ink, then the row's model and (only when it is worth printing)
// its reasoning effort, muted beside it.
//
// Every DECISION behind that line lives here rather than in the renderer, and
// deliberately so: `webclient.ts` is DOM-bound (testing anything through it
// means standing up a DOM first), and these functions carry the panel's whole
// honesty contract — "we
// could not read this" must never render as "this ran at no effort". Silence in
// the effort segment means exactly one thing, that the transcript was read and
// nothing in it named an effort; everything else says so out loud.

/**
 * The longest abbreviation the gutter will print.
 *
 * A HARD cap, because the derivation has no natural one: a nine-word agent type
 * initials to nine characters, and `a-b-c-d-e-f-g-h-i-j-k-l` measured 198px in
 * the gutter — wider than the whole 190px column, painting over the plot. Eight
 * covers every type in this corpus with room to spare (the widest, a slashed
 * `code-review/empirical-finder`, is five) and the legend spells out whatever
 * the cap cut.
 */
const ABBREV_MAX_CHARS = 8;

/** One word of an agent type, reduced to gutter size. */
function abbrevWord(word: string): string {
  // `-`, `_`, `:` and whitespace all separate words: `general-purpose`,
  // `understand-anything:article-analyzer` and `Explore` are all real spellings
  // in this corpus.
  const parts = word.split(/[-_:\s]+/).filter((p) => p !== "");
  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0]!.slice(0, 3).toLowerCase();
  return parts.map((p) => p[0]!).join("").toLowerCase();
}

/**
 * A gutter-sized abbreviation of ONE agent type, DERIVED and not tabled — a
 * hardcoded map goes stale the day someone adds an agent, and would then print
 * a wrong-but-plausible label rather than an obviously derived one.
 *
 * - A multi-word name is its words' initials: `general-purpose` -> `gp`,
 *   `claude-code-guide` -> `ccg`.
 * - A single word is its first three letters: `Explore` -> `exp`.
 * - A `/` is STRUCTURE, not a separator to be eaten: each side is abbreviated on
 *   its own and the slash survives, so a skill's `plugin/reviewer` reads
 *   `plu/rev` and stays recognisable as a two-part name.
 * - Lowercased throughout — the gutter is 10px type and `GP` shouts.
 *
 * Never returns "" for a name with any character in it: a name made only of
 * separators falls back to the (lowercased) name itself, which is at least
 * honest about what it is. Only a blank name yields a blank abbreviation.
 *
 * Capped at `ABBREV_MAX_CHARS` — see there for why the derivation needs one.
 * Cut plainly rather than with an ellipsis: this is already a lossy label whose
 * expansion is in the legend, and an `…` would spend one of the eight characters
 * saying so.
 */
export function abbreviateAgentType(type: string): string {
  const name = type.trim();
  if (!name) return "";
  const out = name.includes("/")
    ? name
        .split("/")
        .filter((p) => p !== "")
        .map((p) => abbrevWord(p))
        .join("/")
    : abbrevWord(name);
  return (out || name.toLowerCase()).slice(0, ABBREV_MAX_CHARS);
}

/**
 * Abbreviations for a whole session's agent types, keyed by type and
 * DISAMBIGUATED: two types that reduce to the same letters get a numeric suffix
 * (`gp`, `gp2`) in first-appearance order, so the first type listed keeps the
 * clean form.
 *
 * Per session on purpose, and this is the reason the collision rule exists at
 * all: `gp` is unambiguous in a session of general-purpose agents and ambiguous
 * in one that also ran `git-push`, and only the session knows which it is. A
 * global table would have to be pessimistic in every session to be right in one.
 *
 * The map's SIZE is also the "does this session mix agent types" verdict — one
 * key means the head can say `all general-purpose` once instead of the chart
 * carrying a legend (see `uniformAgentType` / `abbrevLegend`).
 */
export function agentTypeAbbrevs(types: readonly string[]): Record<string, string> {
  // Prototype-less: the keys are agent types out of a transcript, and one
  // spelling `constructor` must land as an own key rather than shadow anything.
  const out: Record<string, string> = Object.create(null);
  const used = new Set<string>();
  for (const type of types) {
    if (Object.hasOwn(out, type)) continue;
    const base = abbreviateAgentType(type);
    if (!base) continue;
    let abbrev = base;
    for (let n = 2; used.has(abbrev); n++) abbrev = base + n;
    used.add(abbrev);
    out[type] = abbrev;
  }
  return out;
}

/** The one agent type a session ran, or null when it ran more than one. */
export function uniformAgentType(abbrevs: Record<string, string>): string | null {
  const keys = Object.keys(abbrevs);
  return keys.length === 1 ? keys[0]! : null;
}

/** One `gp = general-purpose` pair of the chart's legend. */
export interface AbbrevLegendEntry {
  abbrev: string;
  type: string;
}

/**
 * The legend under the chart — EMPTY when the session ran a single agent type,
 * because then the panel head says `all general-purpose` once and a legend
 * repeating it for forty identical rows is noise.
 */
export function abbrevLegend(abbrevs: Record<string, string>): AbbrevLegendEntry[] {
  const entries = Object.entries(abbrevs);
  return entries.length > 1 ? entries.map(([type, abbrev]) => ({ abbrev, type })) : [];
}

/**
 * The `/api/session-extras` fields that decide what the gutter says about
 * effort. Structural rather than the client's whole `SessionExtras`, so a test
 * can state the case it is about without fabricating an envelope.
 *
 * INCOMPLETENESS IS PER READ, which is the whole reason these are three separate
 * facts: `main` ABSENT means the MAIN transcript read fell short, an agent
 * ABSENT from `agents` means that one agent's own file did not read, and
 * `available: false` means there was no transcript to read at all. None of them
 * is `{}` — `{}` is the positive statement "read fine, nothing named an effort".
 */
export interface EffortExtras {
  available: boolean;
  main?: Record<string, number>;
  agents: Record<string, Record<string, number>>;
  effortUnavailable?: string;
}

/**
 * What the page knows about `/api/session-extras` for the session on screen.
 *
 * FOUR states, not three: `pending` is first paint, before the fetch has
 * answered, and it is NOT the same as `failed`. The page paints the timeline
 * immediately and upgrades it when the payload lands (that request is a
 * streaming pass over a transcript that reaches ~100 MB), so a panel that
 * announced "effort unknown — no transcript read" on the way up would be
 * accusing a request that is still in flight.
 */
export type EffortSource =
  | { state: "pending" }
  | { state: "failed" }
  | { state: "loaded"; extras: EffortExtras };

/** How much of the effort read succeeded — what the panel head has to say. */
export type EffortAvailability = "pending" | "ok" | "partial" | "none";

/**
 * The three ways an effort read fails, plus the two ways it does not.
 *
 * `available: false` (no transcript at all) and a REJECTED fetch are the same
 * fact to a reader — nothing was read — and both read `none`. An incomplete main
 * read is `partial`: some of it was counted, so per-agent maps that DID read
 * through stay printable, and only the session-wide claim is withheld.
 */
export function effortAvailability(src: EffortSource): EffortAvailability {
  if (src.state === "pending") return "pending";
  if (src.state === "failed") return "none";
  const x = src.extras;
  if (x.available === false) return "none";
  // Both spellings of the same fact: the route sets `effortUnavailable` and
  // omits `main` together, but a reader of this must not have to know that.
  if (x.effortUnavailable || !x.main) return "partial";
  return "ok";
}

/** One reasoning-effort level and how many assistant turns ran at it. */
export interface EffortLevel {
  level: string;
  count: number;
}

/**
 * One row's efforts, most-used first (ties broken alphabetically, so a repaint
 * never reorders them).
 *
 * `known: false` is the row whose OWN read failed — the main row when `main` is
 * absent, an agent absent from `agents` — and is the difference between a `—` in
 * the gutter and silence. Silence would say "this ran at no effort", which is
 * what `known: true` with no levels says, and they are not the same claim.
 */
export interface RowEffort {
  known: boolean;
  levels: EffortLevel[];
}

/** `null` agentId is the main-loop row, which reads `main` rather than `agents`. */
export function rowEffort(agentId: string | null, src: EffortSource): RowEffort {
  if (src.state !== "loaded") return { known: false, levels: [] };
  const x = src.extras;
  // Own-property only: `agents` is a server-supplied object, and a plain lookup
  // would answer "constructor" with a stringified function.
  const map =
    agentId === null
      ? x.main
      : x.agents && Object.hasOwn(x.agents, agentId)
        ? x.agents[agentId]
        : undefined;
  if (!map) return { known: false, levels: [] };
  const levels = Object.entries(map)
    .filter(([, n]) => Number.isFinite(n) && n > 0)
    .map(([level, count]) => ({ level, count }))
    .sort((a, b) => b.count - a.count || (a.level < b.level ? -1 : a.level > b.level ? 1 : 0));
  return { known: true, levels };
}

/** Whether the session's rows agree on one effort level, and whether any read. */
export interface EffortVerdict {
  /**
   * The payload's own availability, DOWNGRADED to `partial` when a row the chart
   * expects has no effort of its own — see `effortVerdict`.
   */
  availability: EffortAvailability;
  /** Rows whose own read succeeded — the only ones with a vote. */
  voters: number;
  /** Expected rows whose own read did NOT succeed: `rowIds.length - voters`. */
  unreadRows: number;
  /** True when the voters do NOT all sit at exactly one shared level. */
  mixed: boolean;
  /** The level every voter sat at; null when mixed, or when none named one. */
  uniformLevel: string | null;
  /** Some voter named at least one level — there is an effort mix to show. */
  anyLevels: boolean;
}

/**
 * Does this session mix effort levels? Over the rows given (`null` for the main
 * loop, an agent id for each subagent row).
 *
 * A row whose own read failed DOES NOT VOTE. That is the point of counting
 * `voters` separately: one aged-out `agent-<id>.jsonl` out of 363 must not be
 * able to turn a uniform session into a mixed one, nor a mixed one into a
 * uniform one — it knows nothing, and a thing that knows nothing gets no say.
 *
 * A voter with NO levels (`{}` — read fine, nothing named an effort) is not
 * uniform with a voter at `medium`: mixing them would let the head claim "all
 * medium effort" over rows that ran at no recorded effort at all. It counts as
 * its own answer, which makes the session mixed and pushes the levels down onto
 * the rows, where each row states its own case.
 *
 * …but a non-voter is still an INCOMPLETE READ, and that is what the returned
 * `availability` is for. It is the payload's own answer downgraded to `partial`
 * whenever `voters < rowIds.length`, because only this function knows both
 * halves of that comparison: `/api/session-extras` reports `main` and each agent
 * separately and has no idea which rows the chart will draw, so a session whose
 * one agent aged off disk arrives as a perfectly healthy `available: true`. Left
 * at `ok` it let the head say "all medium effort" over a row nobody could read —
 * AND, in `auto`, suppressed the `—` that would have shown it. `none` (nothing
 * read at all) and `pending` (nothing read YET) are already truer than "partly
 * read" and are never downgraded.
 */
export function effortVerdict(
  rowIds: readonly (string | null)[],
  src: EffortSource,
): EffortVerdict {
  const payload = effortAvailability(src);
  const union = new Set<string>();
  let voters = 0;
  let silentVoter = false;
  for (const id of rowIds) {
    const e = rowEffort(id, src);
    if (!e.known) continue;
    voters++;
    if (e.levels.length === 0) silentVoter = true;
    for (const l of e.levels) union.add(l.level);
  }
  const unreadRows = rowIds.length - voters;
  const uniformLevel = union.size === 1 && !silentVoter ? [...union][0]! : null;
  const anyLevels = union.size > 0;
  return {
    availability: payload === "ok" && unreadRows > 0 ? "partial" : payload,
    voters,
    unreadRows,
    mixed: voters > 0 && anyLevels && uniformLevel === null,
    uniformLevel,
    anyLevels,
  };
}

/** `medium` -> `med`; every other level verbatim (`high`, `low`, `none`). */
export function effortShort(level: string): string {
  return level === "medium" ? "med" : level;
}

/**
 * The gutter's effort segment for one row: `med`, `med·high` (most-used first),
 * `—` when the row's own read failed, or "" when it read fine and nothing named
 * an effort.
 *
 * Capped at `maxLevels` with an ellipsis — the gutter has room for two, and the
 * row's tooltip lists them all with their counts anyway.
 */
export function formatRowEffort(e: RowEffort, maxLevels = 2): string {
  if (!e.known) return "—";
  if (e.levels.length === 0) return "";
  const shown = e.levels.slice(0, maxLevels).map((l) => effortShort(l.level));
  return shown.join("·") + (e.levels.length > maxLevels ? "…" : "");
}

/**
 * The row tooltip's effort line — every level with its turn count, unabbreviated
 * — or null when there is nothing to say. A row that could not be read says so
 * HERE rather than leaving the reader to guess what the `—` in the gutter meant.
 *
 * WHY it could not be read is a session-wide question, which is why the
 * availability comes in: with `none` nothing was read at ALL (no transcript, or
 * the fetch rejected), and blaming the row — "this row's transcript could not be
 * read" — would send the reader looking for a broken `agent-<id>.jsonl` that is
 * sitting on disk perfectly intact. Only under a `partial` read is the failure
 * this row's own. `pending` says nothing: the request has not answered yet, and
 * "could not be read" would be an accusation rather than a fact.
 */
export function effortTooltipLine(e: RowEffort, availability: EffortAvailability): string | null {
  if (availability === "pending") return null;
  if (!e.known)
    return availability === "none"
      ? "effort: unknown — no transcript was read for this session"
      : "effort: unknown — this row's transcript could not be read in full";
  if (e.levels.length === 0) return null;
  return "effort: " + e.levels.map((l) => `${l.level} ${l.count}`).join(" · ");
}

/** How the gutter treats the effort segment. Persisted by the client. */
export type EffortDisplay = "auto" | "always" | "off";

/**
 * Does the gutter print a per-row effort segment?
 *
 * `auto` prints it exactly when the head CANNOT say it once: the session mixes
 * levels, or part of the read failed, so there is no single true statement to
 * put up top. A uniform session gets it once in the head and forty clean rows.
 *
 * Two states ignore the mode entirely, because in neither is there anything a
 * row could honestly print: `pending` (the payload has not landed — the first
 * paint has no effort segment by design) and `none` (nothing was read at all, so
 * every row would carry an identical `—` under a head that already said why).
 */
export function showRowEffort(v: EffortVerdict, mode: EffortDisplay): boolean {
  if (v.availability === "pending" || v.availability === "none") return false;
  if (mode === "off") return false;
  if (mode === "always") return true;
  return v.mixed || v.availability === "partial";
}

/**
 * Does the effort toggle have anything to do? Derived from the SAME verdict the
 * segment is, so the button and the thing it controls can never disagree.
 *
 * They did: the button used to render on `anyLevels || partial` while the
 * segment asked `showRowEffort`, which put an inert control in the head of a
 * session whose payload said `available: false` (nothing any mode can reveal),
 * and left a session whose rows were all unread with no way to see the `—` it
 * was hiding. Two conditions, one for each half: a mode must EXIST that shows
 * the segment (`always` is the most permissive there is), and there must be
 * something for it to show — a level, or a row that will print `—`.
 */
export function showEffortToggle(v: EffortVerdict): boolean {
  return showRowEffort(v, "always") && (v.anyLevels || v.unreadRows > 0);
}

/** The head's effort clause, or null when the head has nothing to add. */
export function effortHeadClause(v: EffortVerdict): string | null {
  switch (v.availability) {
    // Nothing has failed — the request is still in flight.
    case "pending":
      return null;
    case "none":
      return "effort unknown — no transcript read";
    case "partial":
      return "effort unknown — transcript only partly read";
    case "ok":
      // Mixed levels go on the rows; a session where nothing named an effort
      // stays silent, which is what silence means here.
      if (!v.uniformLevel) return null;
      // `none` is a LEVEL — a real, recorded "this model reasoned at no effort"
      // — and "all none effort" reads as a failure to determine it, which is the
      // one thing this panel must never be mistaken about. Say it as the fact it
      // is instead, in wording no unavailable state uses.
      return v.uniformLevel === "none"
        ? "all turns at effort none"
        : `all ${v.uniformLevel} effort`;
  }
}

/**
 * The line beside the panel's `Session timeline` heading:
 * `29 agents · all general-purpose · all medium effort`.
 *
 * Each clause is a statement the head is allowed to make ONCE instead of the
 * chart repeating it on every row — and each is dropped the moment it stops
 * being true of the whole session, at which point the rows (and the legend) say
 * it individually. The count is over the session's subagents, not the rendered
 * rows: the 40-row cap hides rows, it does not shrink the session.
 */
export function timelineHeadSummary(input: {
  agentCount: number;
  uniformType: string | null;
  verdict: EffortVerdict;
}): string {
  const n = input.agentCount;
  const parts = [n === 0 ? "no subagents" : n === 1 ? "1 agent" : `${n} agents`];
  if (input.uniformType) parts.push(`all ${input.uniformType}`);
  const effort = effortHeadClause(input.verdict);
  if (effort) parts.push(effort);
  return parts.join(" · ");
}

/**
 * Would this payload change what the timeline draws? The predicate the arrival
 * of `/api/session-extras` rebuilds on.
 *
 * A rebuild is not free: it re-renders the SVG and hands focus to the first bar.
 * On a session whose transcript predates the effort field the payload adds
 * nothing to the chart — same gutter, same head — and rebuilding for it would
 * yank focus in exchange for byte-identical output.
 *
 * Answered from the VERDICT, over the rows the chart is actually drawing, and
 * that argument is the whole correctness of it: an agent missing from `agents`
 * is not a fact about the payload at all until you know a row expected it. Read
 * off the payload alone this said `false` for the real session
 * `f9278761` — `available: true`, an empty `main`, its one agent absent — so the
 * `—` and its tooltip did not paint until an unrelated resize happened to
 * rebuild the panel.
 *
 * The three things a loaded payload can add to a panel that was rendered
 * `pending`, all of which the verdict already decides: a head clause, the
 * toggle, and the per-row segments (with the tooltip lines that come with them).
 * The last needs no term of its own — a row can only print a level or a `—` when
 * `showEffortToggle` is true as well, since that asks the same question of the
 * most permissive mode there is. Which is also why the reader's `auto | always |
 * off` does not enter into it: `always` cannot reveal anything the toggle's own
 * predicate has not already found.
 */
export function effortChangesTimeline(
  extras: EffortExtras,
  rowIds: readonly (string | null)[],
): boolean {
  const v = effortVerdict(rowIds, { state: "loaded", extras });
  return effortHeadClause(v) !== null || showEffortToggle(v);
}

/**
 * The longest gutter line the chart will print, in characters.
 *
 * Measured, not guessed: the gutter is `padL` (190px) wide and its text is
 * anchored 6px in from the plot, so a line has 184px before it paints over the
 * card's left edge — which is what `main loop · sonnet-4-5 · med·high` did at
 * the old 168px gutter, its bounding box starting at x = -11. The strings this
 * function can assemble measure 5.0-5.4px per character at 10px in the page's UI
 * font (a real `gp · opus-5` row: 56.1px over 11 characters), and the widest
 * 33-character line it can produce — a maxed-out abbreviation, a clipped model
 * and two levels, `abcdefgh · some-enor… · med·high…` — measures 176px. Inside
 * 184px, with the slack going to whatever font the next OS ships.
 *
 * Not a px bound, though, and deliberately not sold as one: 33 characters of
 * `m` measure 291px. Nothing this assembles is that dense (lowercase model
 * names, digits, dashes and the separator are the alphabet), and a per-glyph
 * width table to bound the pathological case would be a lot of machinery for a
 * label that has a legend under it.
 *
 * A character budget rather than a measured fit because the SVG is composed
 * DETACHED — `getComputedTextLength` returns 0 until the panel is on the page,
 * and a first paint that overflows and then corrects itself is worse than one
 * that was conservative.
 */
export const GUTTER_MAX_CHARS = 33;

/**
 * The longest model label the gutter prints. The longest real one is
 * `sonnet-4-5[1m]` at exactly 14; anything longer is a model this app has never
 * seen and is not worth the width it would take from the row's identity.
 */
const GUTTER_MODEL_MAX_CHARS = 14;

/** `s` cut to `max` characters with a trailing ellipsis when it had to cut. */
function clipChars(s: string, max: number): string {
  if (max <= 0) return "";
  if (s.length <= max) return s;
  return max === 1 ? "…" : s.slice(0, max - 1) + "…";
}

/**
 * The gutter's muted tail — ` · opus-5 · med` — sized to what will fit beside
 * `ink`, and EMPTY when there is nothing to say rather than a dangling ` · `
 * (a row whose model is `''` used to render `gp · `, which reads as a label that
 * failed to load).
 *
 * The model is what gives up characters when the line is too long. The effort
 * segment does not: `—` is this panel's honesty contract and `med·high` is the
 * thing the column exists for, and neither survives being cut to `me…`.
 */
export function gutterTail(input: {
  ink: string;
  model: string;
  effort?: string;
  maxChars?: number;
}): string {
  const sep = " · ";
  const effort = (input.effort ?? "").trim();
  const max = input.maxChars ?? GUTTER_MAX_CHARS;
  const room = max - input.ink.length - sep.length - (effort ? sep.length + effort.length : 0);
  const model = clipChars(input.model.trim(), Math.min(room, GUTTER_MODEL_MAX_CHARS));
  const parts = [model, effort].filter((p) => p !== "");
  return parts.length === 0 ? "" : sep + parts.join(sep);
}
