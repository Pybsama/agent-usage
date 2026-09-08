// Pure formatting + chart-scaling helpers, shared by the server (for the
// date-boundary math behind /api/summary) and the browser client (compiled by
// Bun's bundler, so there is a single tested source of truth). Everything here
// is deterministic given its arguments — no `Date.now()`, no DOM — so it is
// exercised directly by `bun test`.
//
// TYPE-ONLY import, exactly as `ribbon.ts` does it: the story fold at the end of
// this file describes `AgentStep`s, and a value import would drag the server's
// transcript reader into the browser bundle.
import type { AgentStep } from "./transcripts";
// A VALUE import, and the only one here: two regexes and nothing else. Every
// place this file cuts a string it can cut an emoji in half, and the guards for
// that already existed one module over — a second copy of the same two character
// ranges is how the two would drift.
import { LONE_HIGH_SURROGATE_END, LONE_LOW_SURROGATE_START } from "./webshared";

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

/**
 * The whole cents `formatUsd` DRAWS for `n`, read back off its own output.
 *
 * For anything that has to add up a column of drawn money and stay equal to it —
 * today that is the live panel's fan-out chip, which sums the agent rows it
 * folds. The obvious `Math.round(n * 100)` is NOT that number: `toLocaleString`
 * rounds the shortest decimal that round-trips ("0.145"), half away from zero,
 * while `n * 100` rounds the binary double (0.145 * 100 === 14.499999999999998).
 * Measured in this runtime — rail vs chip, per literal:
 *   0.145 -> "$0.15" but round(x*100) = 14   (3 agents: rails $0.45, chip $0.42)
 *   1.005 -> "$1.01" but round(x*100) = 100
 *   8.575 -> "$8.58" but round(x*100) = 857
 * `Number(n.toFixed(2)) * 100` does not fix it either — `toFixed` rounds the
 * binary value too, and disagrees with `toLocaleString` in BOTH directions
 * (0.015 -> "0.02" vs "0.01"; 2.675 -> "2.68" vs "2.67"). Only reading the
 * drawn string is equal by construction, which is the property the chip needs.
 *
 * Non-finite is 0, because that is what `formatUsd` draws ("$0.00").
 */
export function usdCentsDrawn(n: number): number {
  const s = formatUsd(n);
  // The output is `[-]$1,234.50` — every remaining digit is a cent digit once
  // the separator and the point are gone, so no second float parse is needed.
  const cents = Number(s.replace(/\D/g, ""));
  return s.startsWith("-") ? -cents : cents;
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

/**
 * Local midnight on the 1st of the month containing `now` — the INSTANT
 * `monthStartStr` names.
 *
 * Both forms are needed and they must be the same moment: `/api/summary`'s
 * `thisMonth` compares the local DATE string, while the provider switch's
 * "Since reset" window compares an ISO instant (`resolveWindow` under
 * opencode — that subscription's quota resets on the 1st, not on a weekday).
 * `monthStartStr` is written in terms of this function rather than beside it so
 * a month boundary cannot be defined twice and drift by a timezone.
 */
export function monthStartInstant(now: Date = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

/** Local date of the first day of the month containing `now`. */
export function monthStartStr(now: Date = new Date()): string {
  return ymd(monthStartInstant(now));
}

/**
 * Local midnight on the 1st of the month AFTER the one containing `now` — the
 * instant the monthly window `monthStartInstant` opens closes again.
 *
 * Written as `(year, month + 1, 1)` and not by adding a day count: `Date`
 * normalizes month 12 into January of the next year, so December needs no
 * branch, and no month length is ever assumed. It is also the reason this is a
 * function rather than `monthStart + 30d` at the call site. Measured over
 * 2024-2030 in Europe/Oslo, real month lengths run from 48 h SHORT of 30 days
 * (February) to 25 h LONG (an October, whose fall-back adds an hour to a
 * 31-day month) — a 73 h spread, and DST moves the ends by an hour in each
 * direction on top of the calendar. That error lands directly in the "% of the
 * month elapsed" tick.
 */
export function monthEndInstant(now: Date = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth() + 1, 1);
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

/**
 * The rungs `niceMax` rounds up to, per decade. Wider than the classic
 * 1/2/2.5/5, whose 1→2, 2.5→5 and 5→10 gaps each cost up to HALF the plot in
 * headroom — and on real data routinely did: a $131 peak week drew a $200 axis
 * top and left 34% of the by-model chart empty. No gap here exceeds 4/3, so the
 * worst case is 25%. (Measurements per window: the PR body.)
 *
 * Every rung must also survive the tick formatters at the scales these charts
 * actually draw, which is why 1.75 and 3.5 are absent where 1.5 and 3 are
 * present: `formatTokens` keeps one decimal, so a 1.75M step prints 1.8M / 3.5M
 * / 5.3M / 7M — visibly uneven gridlines on a linear axis. `test/format.test.ts`
 * pins that. It cannot hold all the way down: at `formatUsd`'s own resolution a
 * 1.2-cent step rounds to $0.01/$0.02/$0.04/$0.05, which is a limit of two
 * decimals rather than of the ladder (see `chartScale`).
 */
export const NICE_RUNGS = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];

/** Round `v` up to the nearest `NICE_RUNGS` * 10^k value. */
export function niceMax(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 1;
  const exp = Math.floor(Math.log10(v));
  const pow = Math.pow(10, exp);
  const frac = v / pow;
  // The `??` is a guard on `Math.log10` drift (subnormals can push `frac` past
  // the last rung), not a ladder rung of its own.
  return (NICE_RUNGS.find((r) => frac <= r) ?? 10) * pow;
}

export interface ChartScale {
  /**
   * Axis top: `tickCount` nice steps, so >= the peak and not NECESSARILY a rung
   * itself (`chartScale([3,7,42], 4).max` is 48; about half of all tops do land
   * on a rung anyway).
   */
  max: number;
  /** Evenly spaced tick values from 0 to `max`, inclusive. */
  ticks: number[];
}

/**
 * Compute an axis top and tick values for a set of bar values. `tickCount` is
 * the number of intervals (so `ticks.length === tickCount + 1`).
 *
 * The nice number is the tick STEP, not the axis top — the same choice
 * `countAxis` in `concurrency.ts` makes, for the same reason: rounding the TOP
 * throws away every rung finer than `tickCount`, so a peak a hair over a rung
 * jumps the whole axis to the next one. Ticks are `step * i` rather than
 * `max / tickCount * i` so the top tick is exactly `max` in floating point.
 *
 * BELOW ABOUT $0.05 THIS AXIS IS UNREADABLE, and always has been: `formatUsd`
 * prints two decimals, so a step under half a cent labels several gridlines
 * `$0.00`. Rounding the step reaches a little further into that range than
 * rounding the top did — over the 18379 sessions in `data/usage.db`, drill-down
 * charts with a duplicated label go from 4706 to 5488. Flooring the step at a
 * cent was tried and reverted: it makes a $0.003 session draw its tallest bar at
 * 7.5% of the plot, trading a cosmetic label fault for the exact geometry fault
 * this function exists to fix. The real fix is more decimals on a small axis,
 * in the tick formatter, and it is not this change.
 */
export function chartScale(values: number[], tickCount = 4): ChartScale {
  const peak = values.reduce((m, v) => (v > m ? v : m), 0);
  // An empty (or all-zero) chart keeps the unit axis it has always drawn: with
  // no data there is no detail to win, and 0..1 reads better than 0..tickCount.
  const step = peak > 0 ? niceMax(peak / tickCount) : 1 / tickCount;
  const max = peak > 0 ? step * tickCount : 1;
  const ticks: number[] = [];
  for (let i = 0; i < tickCount; i++) ticks.push(step * i);
  ticks.push(max);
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

/**
 * The first non-empty LINE of `text`, whitespace collapsed — uncut.
 *
 * The split runs on the RAW text and has to: `collapseWs` turns every newline
 * into a space, so a caller that collapsed first and split afterwards found no
 * line breaks left at all and got the whole prompt back as one "line". That was
 * the session H1's bug — it showed 150 characters of run-together prompt.
 *
 * Lives here rather than in `webclient.ts` because the drill-down's prompt
 * chapters need the same first line, cut to a rail's width instead of an H1's
 * (`promptChapterTitle`), and a second hand-rolled copy of it rendered tabs raw.
 */
export function firstLine(text: string): string {
  return collapseWs(text.split("\n").find((l) => l.trim()) ?? text);
}

/**
 * How much of a headline the session H1 shows before it is cut. An ai-title is a
 * dozen words; a prompt's first line can be a whole paragraph that never hit a
 * newline, and an H1 that wraps four times is not a headline.
 */
export const HEADLINE_MAX = 150;

/** `firstLine`, cut at `HEADLINE_MAX` — an H1, not a body. */
export function headline(text: string): string {
  const one = firstLine(text);
  return one.length > HEADLINE_MAX ? one.slice(0, HEADLINE_MAX) + "…" : one;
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

/**
 * `s` cut to `max` characters with a trailing ellipsis when it had to cut.
 *
 * The cut is by UTF-16 code unit, so it can land between the two halves of an
 * emoji; the orphaned high surrogate is dropped rather than rendered as the
 * replacement glyph. Same guard the sheet's own clamps use — a chapter title
 * ending on an emoji is not a hypothetical, agent prose is full of them.
 */
function clipChars(s: string, max: number): string {
  if (max <= 0) return "";
  if (s.length <= max) return s;
  return max === 1 ? "…" : s.slice(0, max - 1).replace(LONE_HIGH_SURROGATE_END, "") + "…";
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

// --- The agent sheet's STORY fold (src/agentsheet.ts renders it) -------------
//
// Everything below is the SHAPE of the story layout with no DOM in it: which
// steps belong to which chapter, what a folded run of tool calls says about
// itself, and what markdown prose decomposes into. The renderer turns the last
// of those into nodes; this file must never turn any of it into a string of
// HTML, because it is imported by the server (routes.ts) and because the token
// array is the whole reason the sheet can render untrusted prose at all.

/** One step of an agent's feed, with the index every other surface knows it by. */
export interface ChapterStep {
  step: AgentStep;
  /** Index into `steps[]` — the SAME number a ribbon tick and
   *  `/api/session-agent-step` use. */
  index: number;
}

/** A narration line and the tool calls it led to. */
export interface Chapter {
  /** The narration that opens it — `null` only for a LEADING chapter. */
  say: AgentStep | null;
  /** `steps[]` index of that narration, or `null` for a leading chapter. */
  sayIndex: number | null;
  /** The run: every tool step between this narration and the next one. */
  steps: ChapterStep[];
}

/**
 * How much of the trailing narration is compared against the report.
 *
 * A prefix and not the whole string because the two fields are capped
 * INDEPENDENTLY on the wire (`STEP_SAY_MAX` for a step's prose,
 * `PROMPT_TEXT_MAX` for the report), so the same paragraph arrives at two
 * lengths and an equality test on the full text would never fire.
 */
export const REPORT_ECHO_PREFIX = 200;

/**
 * Fold a feed into chapters: each narration line opens one, the tool calls under
 * it are its run.
 *
 * TWO RULES, and both were measured rather than assumed:
 *
 * A LEADING CHAPTER when the feed opens with a tool call. 1,299 of the 8,471
 * agents on this box start working before they say anything — 15.3%, censused
 * 2026-08-04 — so "the first step opens the first chapter" would have silently
 * dropped every one of those calls out of the story. Its `say` is `null`, which
 * is the renderer's cue to give it a preamble heading rather than prose.
 *
 * THE TRAILING CHAPTER IS DROPPED WHEN IT *IS* THE REPORT. An agent's last
 * assistant text is both the last thing it said and the report card pinned at
 * the top of the sheet, and printing both read as the agent repeating itself
 * (caught in the prototype screenshot review). Scoped hard: only a trailing
 * chapter that did NO work after speaking can be the report — a narration
 * followed by tool calls is a chapter whatever its prose says.
 */
function isReportEcho(say: AgentStep, result: string): boolean {
  // THE BUDGET-DROPPED CASE, and it is the dominant one: 97% of long agents end
  // in narration, and a feed long enough to run out of `STEP_TEXT_BUDGET` is
  // exactly a feed that long. Such a step keeps `textChars` and loses `text`, so
  // there is nothing to compare — and the old `text !== undefined` guard let it
  // through as a ghost chapter reading "narration omitted (4,211 chars)",
  // directly underneath the card holding those very characters. With a report in
  // hand the card IS the content, so the chapter goes.
  if (say.text === undefined) return (say.textChars ?? 0) > 0;
  return say.text.slice(0, REPORT_ECHO_PREFIX) === result.slice(0, REPORT_ECHO_PREFIX);
}

export function foldChapters(
  steps: readonly AgentStep[],
  result?: string | null,
  startIndex = 0,
): Chapter[] {
  const out: Chapter[] = [];
  let cur: Chapter | null = null;
  for (const [offset, step] of steps.entries()) {
    // `startIndex` is what lets a SLICE of a feed be folded and still address
    // the feed: every index this emits is an index into the whole `steps[]`,
    // which is the number `data-step`, the ribbon's ticks, `chapterOfStep` and
    // `/api/session-agent-step` all agree on. Folding a slice without it
    // restarted at 0 and misaddressed every chapter past the first window.
    const index = startIndex + offset;
    if (step.kind === "say") {
      cur = { say: step, sayIndex: index, steps: [] };
      out.push(cur);
      continue;
    }
    if (!cur) {
      cur = { say: null, sayIndex: null, steps: [] };
      out.push(cur);
    }
    cur.steps.push({ step, index });
  }
  const last = out[out.length - 1];
  if (last && last.say && last.steps.length === 0 && result && isReportEcho(last.say, result))
    out.pop();
  return out;
}

/**
 * One typed prompt's slice of a MAIN-LOOP feed — the grouping layer the session
 * drill-down's main row reads its story through.
 *
 * A LAYER OVER `Chapter[]`, NOT A REPLACEMENT FOR IT, and that is the whole
 * design: every piece of the sheet's state (the open-run set, `data-run`,
 * `data-chapter`, `chapterOfStep`, `revealStep`) keys on a flat index into one
 * chapter list, and the main loop's 62 narration lines are chapters in exactly
 * the sense a subagent's are. So the narration fold keeps its shape and this
 * says which RUN of it each prompt owns.
 */
export interface PromptWindow {
  /** Index into the prompts array — `null` for the steps before the first one. */
  prompt: number | null;
  /** Half-open range into the chapter list: `[fromCi, toCi)`. Equal when the
   *  window folded to nothing, which is a real shape (a bare `/reload-skills`
   *  emits no step at all). */
  fromCi: number;
  toCi: number;
}

/**
 * Fold a main-loop feed into narration chapters, CUT AT EVERY TYPED PROMPT.
 *
 * FOLDED PER WINDOW AND CONCATENATED, never folded whole and sliced afterwards.
 * A main-loop turn ends with a narration and the next prompt arrives after it,
 * so one fold over everything gives the last chapter of window N the opening
 * tool calls of window N+1 — measured on session 92757cdc at the 7→8 boundary,
 * where five calls between 12:47:36 and 12:48:14 belong to `/checkpoint-handoff`
 * and land under the previous window's sign-off. A slash command emits no step
 * of its own, so nothing in the feed itself marks the seam.
 *
 * The cuts come from ONE FORWARD SCAN — `si` never moves backwards — which makes
 * the windows contiguous by construction rather than by trusting the two lists
 * to be sorted. Plain string compare on ISO timestamps, the same one
 * `collectMainLoopFeed` sorts the merged feed with.
 *
 * The prompts arrive STRUCTURALLY (`{ timestamp }`), because this file is
 * imported by the server and must not learn the browser's prompt type.
 */
export function foldPromptChapters(
  steps: readonly AgentStep[],
  prompts: readonly { timestamp: string }[],
): { chapters: Chapter[]; windows: PromptWindow[] } {
  const cuts: number[] = [];
  let si = 0;
  for (const p of prompts) {
    const at = typeof p.timestamp === "string" ? p.timestamp : "";
    // Marked, not cut. An undated prompt cannot open a window of its own, and
    // the two ways of not opening one are not equivalent: see the backfill.
    if (at === "") {
      cuts.push(-1);
      continue;
    }
    while (si < steps.length && steps[si]!.ts < at) si++;
    cuts.push(si);
  }
  // AN UNDATED PROMPT OWNS THE EMPTY WINDOW — its cut is the NEXT dated one, so
  // the dated prompt BEFORE it keeps the steps that ran while it was the only
  // prompt anyone could date. Taking `si` as it stood instead handed those steps
  // to the undated prompt and left the dated one empty, which inverts both the
  // reading ("the steps ran after the prompt you can see") and the server:
  // `bucketPromptCosts` charges that stretch to the preceding dated prompt and
  // reports its cost as null (poisoned), never to the undated one.
  let nextCut = steps.length;
  for (let pi = cuts.length - 1; pi >= 0; pi--) {
    if (cuts[pi]! < 0) cuts[pi] = nextCut;
    else nextCut = cuts[pi]!;
  }
  const chapters: Chapter[] = [];
  const windows: PromptWindow[] = [];
  const add = (prompt: number | null, from: number, to: number): void => {
    const fromCi = chapters.length;
    // `null` and never a report: the trailing-narration pop exists to stop the
    // report card repeating itself, and a prompt-chaptered story has no report
    // card — the last window's reply IS that text. Popping here would delete a
    // `data-step` node the ribbon still has a tick for.
    chapters.push(...foldChapters(steps.slice(from, to), null, from));
    windows.push({ prompt, fromCi, toCi: chapters.length });
  };
  add(null, 0, cuts[0] ?? steps.length);
  for (let pi = 0; pi < prompts.length; pi++) add(pi, cuts[pi]!, cuts[pi + 1] ?? steps.length);
  return { chapters, windows };
}

/**
 * What a prompt chapter is called in the outline — its first non-empty line.
 *
 * `firstLine` and not `chapterTitle`'s markdown parse: this is what the reader
 * typed, and a prompt opening with `/checkpoint-handoff` or a `#` must read back
 * as itself. It COLLAPSES whitespace, which the hand-rolled `trim()` this used
 * to do did not — an indented first line arrived in the rail with its tabs.
 */
export function promptChapterTitle(text: string): string {
  const one = firstLine(text);
  return one === "" ? "(empty prompt)" : clipChars(one, CHAPTER_TITLE_MAX);
}

/** What a folded run says about itself before it is opened. */
export interface RunSummary {
  calls: number;
  /** `[tool, count]`, commonest first; ties broken by name so it is stable. */
  tools: [string, number][];
  /** Summed `durMs` over the run — time spent IN tools, not wall clock. */
  durMs: number;
  errors: number;
}

export function summarizeRun(steps: readonly ChapterStep[]): RunSummary {
  // Prototype-less: a tool named `__proto__` is a third-party string landing in
  // a key, exactly as in `collectAgentSteps`'s histogram.
  const counts: Record<string, number> = Object.create(null);
  let durMs = 0;
  let errors = 0;
  for (const { step } of steps) {
    const name = step.tool ?? "tool";
    counts[name] = (counts[name] ?? 0) + 1;
    if (Number.isFinite(step.durMs)) durMs += step.durMs!;
    if (step.err) errors++;
  }
  const tools = Object.entries(counts).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  return { calls: steps.length, tools, durMs, errors };
}

/**
 * Compact duration from MILLISECONDS: `740ms`, `9.9s`, `3.4m`, `1h 20m`.
 *
 * Not `formatDurationMinutes`, which starts at minutes: a tool call is a
 * sub-second event most of the time (the median on this box is 63 ms), and
 * rounding the acceptance agent's second chapter to "0 min" would be the whole
 * number gone.
 *
 * EVERY UNIT TEST IS AGAINST THE ROUNDED VALUE, not the raw one. Testing the raw
 * value and rounding afterwards is how a formatter prints the next unit's floor
 * in this one's clothes: 59,999 ms rendered "60s", 3,599,999 ms rendered "60m"
 * and 999.6 ms rendered "1000ms" — three numbers that do not exist.
 */
export function formatMillis(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  if (Math.round(ms) < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (Number(s.toFixed(1)) < 60) return `${trimZero(s.toFixed(1))}s`;
  const m = s / 60;
  const digits = m < 10 ? 1 : 0;
  if (Number(m.toFixed(digits)) < 60) return `${trimZero(m.toFixed(digits))}m`;
  // From the ROUNDED minute count, so 3,599,999 ms is `1h 0m` and not `0h 60m`.
  const total = Math.round(m);
  const h = Math.floor(total / 60);
  return `${h}h ${total - h * 60}m`;
}

/**
 * The run chip's three parts — `"28 calls · Bash×21, Read×6, Write×1"`, `"9.9s"`
 * and `"2 errors"`, which the renderer joins with ` · ` back into
 * `28 calls · Bash×21, Read×6, Write×1 · 9.9s · 2 errors`.
 *
 * Split rather than one string because each part gets its own treatment and the
 * renderer must not have to re-derive (or re-parse) what this function decided:
 * the error count is the piece rendered in the danger colour, and the DURATION
 * is the piece that needs saying out loud. It is summed tool time, and it sits
 * inches from the run's wall-clock offset in the same muted grey — so the
 * renderer hangs `DUR_TITLE` on it rather than letting a reader assume the two
 * numbers measure the same thing.
 */
export const RUN_DUR_TITLE = "time spent inside tools, summed — not wall clock";

export function runChipText(sum: RunSummary): {
  head: string;
  dur: string | null;
  errors: string | null;
} {
  const parts = [`${sum.calls.toLocaleString()} call${sum.calls === 1 ? "" : "s"}`];
  if (sum.tools.length) parts.push(sum.tools.map(([t, n]) => `${t}×${n}`).join(", "));
  return {
    head: parts.join(" · "),
    dur: sum.durMs > 0 ? formatMillis(sum.durMs) : null,
    errors: sum.errors ? `${sum.errors.toLocaleString()} error${sum.errors === 1 ? "" : "s"}` : null,
  };
}

/** How much of a narration line the left rail's outline entry shows. */
export const CHAPTER_TITLE_MAX = 46;

/**
 * What a chapter is called in the outline — its first line, markdown stripped.
 *
 * "(opening moves)" is the LEADING chapter's title and stays unconditional here:
 * inside a prompt window the renderer suppresses that heading (the prompt's own
 * is directly above it), which is a rendering decision and not a naming one.
 */
export function chapterTitle(ch: Chapter): string {
  const say = ch.say;
  if (!say) return "(opening moves)";
  // Through the parser rather than a second stripping regex: the outline and the
  // prose must agree about what the text SAYS, and `**Branch:** x` reading as
  // `**Branch:** x` in the rail and as bold in the feed is the drift that costs.
  const text = say.text;
  if (text === undefined || text.trim() === "")
    // THE SAME RULE `renderChapterSay` USES, which is the whole point of writing
    // it twice: `textChars` is the evidence there was prose to lose. Without it
    // nothing was omitted, and titling the entry "(narration omitted)" is an
    // omission claimed about text that never existed — the exact sentence the
    // renderer stopped printing, still being printed by the rail.
    return say.textChars ? "(narration omitted)" : "—";
  const first = parseMarkdown(text)[0];
  // The FIRST LINE and not the first block: a paragraph keeps its own line
  // breaks now (see `parseMarkdown`), and an outline entry is one row tall.
  const flat = first === undefined ? "" : blockText(first).split("\n")[0]!.trim();
  return flat === "" ? "(untitled)" : clipChars(flat, CHAPTER_TITLE_MAX);
}

/** `w1 e11 r8`, zero counts left out — the right rail's per-file tally. */
export function fileOpsLabel(f: { reads: number; edits: number; writes: number }): string {
  const parts: string[] = [];
  if (f.writes) parts.push(`w${f.writes}`);
  if (f.edits) parts.push(`e${f.edits}`);
  if (f.reads) parts.push(`r${f.reads}`);
  return parts.join(" ");
}

// --- Markdown, as TOKENS ------------------------------------------------------
//
// THE SECURITY-CRITICAL PART OF THIS FILE, and the reason it is a parser rather
// than the two-line `replace()` chain the prototype used. Agent prose is
// untrusted transcript text: it contains whatever the model wrote and whatever
// a tool result put in front of it, and this repo's standing invariant is that
// it NEVER touches innerHTML. A markdown renderer that emits HTML strings breaks
// that invariant by construction, however carefully it escapes — one missed
// branch and a report renders an <img onerror>.
//
// So the split is: this function decides what the prose MEANS, and knows nothing
// about HTML; `renderMarkdown` in agentsheet.ts turns the tokens into element
// and text nodes. Neither half can be talked into emitting markup, because
// neither half ever handles markup.

/**
 * One run of inline prose. `v` is ALWAYS the literal text the run reads as —
 * never markup, and never the source's markers. `strong` and `em` additionally
 * carry their parsed insides, so `**see `x`**` is bold with code in it rather
 * than bold with two backticks in it.
 */
export type MdSpan =
  | { t: "text"; v: string }
  | { t: "code"; v: string }
  | { t: "strong"; v: string; spans: MdSpan[] }
  | { t: "em"; v: string; spans: MdSpan[] }
  /** A single newline INSIDE a paragraph. `v` is `"\n"`, so `blockText` reads right. */
  | { t: "br"; v: string }
  | { t: "link"; v: string; href: string };

/**
 * One block. `pre` and `table` hold their lines verbatim; the rest hold spans.
 *
 * `h.level` is the SOURCE's level (1–6, `####+` clamped to 6) and not a tag —
 * the renderer maps it down, because how many `#` a report used is a fact about
 * the report and where it lands in the sheet's own outline is a fact about the
 * sheet.
 */
export type MdBlock =
  | { t: "p"; spans: MdSpan[] }
  | { t: "h"; level: 1 | 2 | 3 | 4 | 5 | 6; spans: MdSpan[] }
  /** `start` is the first item's own number, so `3.` renders as 3. */
  | { t: "list"; ordered: boolean; start: number; items: MdSpan[][] }
  /** A fenced block. `lang` is its info string when it had one. */
  | { t: "pre"; v: string; lang?: string }
  /**
   * A run of `|`-prefixed lines. `v` is those lines VERBATIM and is always
   * present; `grid` is present only when the run is actually a table (see
   * `parseTable`). A run without a delimiter row keeps the old preformatted
   * rendering, which is the failure mode that cannot hurt: the reader sees
   * exactly what the model wrote.
   */
  | { t: "table"; v: string; grid?: MdTableGrid }
  | { t: "hr" };

/** A column's alignment, from the delimiter row's colons. `null` = unstated. */
export type MdAlign = "left" | "center" | "right" | null;

/**
 * A parsed pipe table. Every body row is padded or truncated to `head.length`,
 * so `align[i]` addresses a column of every row and the renderer never has to
 * ask whether a cell exists.
 */
export interface MdTableGrid {
  head: MdSpan[][];
  rows: MdSpan[][][];
  align: MdAlign[];
}

/**
 * THE SAME GRID ONE STEP EARLIER: cells as raw source text, before any inline
 * parse. `parseTableText` builds it and `parseTable` maps it into the shape
 * above; the padding guarantee documented there is this one's, since it is
 * where the rows are squared off. See `parseTableText` for why the split.
 */
export interface MdTableText {
  head: string[];
  rows: string[][];
  align: MdAlign[];
}

/**
 * A URL, balancing ONE level of parentheses.
 *
 * For `https://en.wikipedia.org/wiki/Fold_(higher-order_function)`, which a flat
 * `[^)\s]+` cut at the first inner `)` and left the rest as prose. One level and
 * not a counter, because the two alternatives have disjoint first characters —
 * a `(` can only start the second — so the scan has no choice to backtrack over
 * and stays linear. That property is the reason this is written out rather than
 * nested: see `MD_INLINE`.
 */
const MD_URL_SRC = "https?:\\/\\/(?:[^\\s<>()]|\\([^\\s<>()]*\\))+";

/**
 * The inside of a `*`/`**` pair, with markdown's tight-flanking rule.
 *
 * It must not START or END on whitespace, which is the whole guard: without it
 * `2 ** 3 ** 4` is a bolded `3` and every power expression in a report is a
 * typographic accident. Either two-or-more characters that begin and end tight,
 * or exactly one character (`**a**`).
 */
const MD_TIGHT_SRC = "[^\\s*][^*\\n]*?[^\\s*]|[^\\s*]";

/**
 * Inline markers, in priority order at any given position.
 *
 * Code first, so `` `**not bold**` `` stays literal. `**` before `*`, so bold is
 * never read as two italics. The bare-URL arm last, and it cannot swallow a
 * `[text](url)` link: the scan takes the EARLIEST match, and at that index the
 * link arm is tried first.
 *
 * Only `http:` and `https:` are ever recognised as links — the one place a
 * scheme reaches an `href` — so `javascript:` prose stays prose.
 *
 * EVERY ARM IS LINEAR, and that is a security property rather than a nicety. The
 * link arm used to read `\[([^\]\n]+)\]` — a class that admits `[` — so on a
 * report full of unmatched brackets each one started a scan to the end of the
 * string: 100k of them froze the tab for 5.4 seconds (measured 2026-08-04, and
 * agent prose does contain such reports — a TODO list, a stack trace). Excluding
 * `[` from the class makes each attempt die at the next bracket: the same input
 * now parses in 2.9 ms, and doubling it to 200k doubles that to 5.9 ms rather
 * than quadrupling it, which is the linearity itself. The `*` arms exclude `*`, the code arm
 * excludes a backtick, and the URL arm is the disjoint alternation above; none
 * of them can be made to re-scan the same span twice.
 */
const MD_INLINE = new RegExp(
  "`([^`\\n]+)`" +
    `|\\*\\*(${MD_TIGHT_SRC})\\*\\*` +
    `|\\*(${MD_TIGHT_SRC})\\*` +
    `|\\[([^\\[\\]\\n]+)\\]\\((${MD_URL_SRC})\\)` +
    `|(${MD_URL_SRC})`,
  "g",
);

/**
 * `text` as spans. `depth` stops the recursion into bold/italic at one level,
 * which is already one more than the grammar can produce (the inside of a `**`
 * pair cannot contain a `*`) — belt and braces on the one function here that
 * calls itself.
 */
function parseInline(text: string, depth = 0): MdSpan[] {
  // MATCHED FIRST, BUILT SECOND. `MD_INLINE` is a module-level `/g` regex with
  // one `lastIndex`, and the span-building loop below RE-ENTERS this function
  // for the inside of a bold run — which would reset that index out from under
  // an outer scan still in progress. Collecting the matches before any recursion
  // is what keeps one shared regex safe here.
  const hits: RegExpExecArray[] = [];
  MD_INLINE.lastIndex = 0;
  for (let m = MD_INLINE.exec(text); m !== null; m = MD_INLINE.exec(text)) hits.push(m);
  const spans: MdSpan[] = [];
  let at = 0;
  for (const m of hits) {
    if (m.index > at) spans.push({ t: "text", v: text.slice(at, m.index) });
    const inner = m[2] ?? m[3];
    if (m[1] !== undefined) spans.push({ t: "code", v: m[1] });
    else if (inner !== undefined) {
      const kids = depth === 0 ? parseInline(inner, depth + 1) : [{ t: "text" as const, v: inner }];
      // `v` is the RESOLVED text of the insides, not the raw source between the
      // markers — the type says every span's `v` is what the run reads as, and
      // with nesting the two stopped being the same string (`**see `x`**` reads
      // "see x" and its source says "see `x`").
      spans.push({ t: m[2] !== undefined ? "strong" : "em", v: spansText(kids), spans: kids });
    } else if (m[4] !== undefined) spans.push({ t: "link", v: m[4], href: m[5]! });
    else spans.push({ t: "link", v: m[6]!, href: m[6]! });
    at = m.index + m[0].length;
  }
  if (at < text.length) spans.push({ t: "text", v: text.slice(at) });
  return spans;
}

/** The literal text of a span run — every `v` is already marker-free by type. */
function spansText(spans: readonly MdSpan[]): string {
  return spans.map((s) => s.v).join("");
}

/** The literal text of a block — what it reads as with every marker resolved. */
export function blockText(b: MdBlock): string {
  if (b.t === "hr") return "";
  if (b.t === "pre" || b.t === "table") return b.v;
  if (b.t === "list") return b.items.map(spansText).join("\n");
  return spansText(b.spans);
}

const MD_FENCE = /^\s*```(.*)$/;
const MD_HEADING = /^(#{1,6})\s+(.*)$/;
const MD_BULLET = /^\s*[-*+]\s+(.*)$/;
const MD_ORDERED = /^\s*(\d+)[.)]\s+(.*)$/;
/** A thematic break: a line that is nothing but three or more `-`, `*` or `_`. */
const MD_HR = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
/**
 * A table row, recognised by the leading pipe agent tables are always written
 * with.
 *
 * EXPORTED BECAUSE TWO COLLECTORS FEED ONE PARSER. This file's own
 * `parseMarkdown` and the live panel's `liveProseFragment` each gather the run
 * they hand to `parseTableText`, and a second copy of this literal would decide
 * which lines reach the shared half — so widening it (GFM allows a table with
 * no leading pipe; the pipe here is a corpus assumption, not a rule) would fix
 * one page and silently leave the other mashing its tables onto one line.
 * Stateless without `/g`, so sharing the object is safe.
 */
export const MD_TABLE = /^\s*\|/;
/** A delimiter cell: `-`, `--`, `:-`, `-:`, `:-:`. At least one dash, as GFM requires. */
const MD_DELIM_CELL = /^:?-+:?$/;

/**
 * The most CELLS a pipe run may become before it is left preformatted.
 *
 * `MD_PARSE_MAX` bounds the input in CHARACTERS, and that stopped being enough
 * the moment rows were padded to the header's width: cell count is
 * `columns × rows`, which is quadratic in the input, so a 20,000-character
 * report — exactly at the bound — can ask for millions of cells. Measured on
 * this box (Bun 1.3.14, M-series): a header of 1,000 empty columns over the
 * ~7,000 one-pipe lines that fit inside the bound is 7.0M cells and 381 ms in
 * the parser alone, and 2,000 columns is 8.0M cells and 559 ms. Rendering is
 * worse — 1M cells took 3.35 s and 2.2 GB of DOM, and the 8M case did not
 * finish. That is the frozen tab `MD_PARSE_MAX` exists to prevent, arriving by
 * a route it cannot see.
 *
 * 4,096 is 13.6x the largest real table in this corpus. Censused 2026-08-14
 * over 1,701 transcript files: the AGENT PROSE this renderer actually sees —
 * narration and reports, not tool output — holds 526 unique pipe runs, of
 * which 522 (99.2%) become grids; the widest is 9 columns and the biggest 300
 * cells (p99: 7 columns, 60 cells). So nothing a person has actually written
 * comes near the budget, and the check is a multiply against a line count
 * rather than any per-cell work: a run over budget costs nothing before it
 * falls back.
 *
 * PER RUN, NOT PER DOCUMENT, and that is a deliberate limit rather than an
 * oversight. Packing many budget-sized runs into one report defeats it — the
 * densest shape found is ~37 columns, where a 19,716-character report (still
 * inside `MD_PARSE_MAX`) yields 53 grids and 215,710 cells: 15 ms to parse,
 * 98 ms to build and 439 ms to lay out. Real, but ~6x under the case this
 * budget exists to stop, and nothing a model writes looks like it. A
 * per-document counter would be the fix if that ever changes.
 */
const MD_TABLE_MAX_CELLS = 4_096;

/**
 * One `|` row's cells, trimmed, with the outer pipes' empty ends dropped.
 *
 * SPLITS ON EVERY UNESCAPED PIPE, INCLUDING INSIDE A CODE SPAN, which is GFM's
 * rule and not an oversight: GFM says a pipe is escaped with `\|` "including
 * inside other inline spans", and the cell split happens BEFORE any inline
 * parse. Being code-span-aware instead reads better on `` `a|b` `` and then
 * fails hard on the far commoner input — a cell holding ONE backtick, where the
 * span never closes and every remaining pipe on the line is swallowed into a
 * single cell. Splitting first has no such cliff, and it is what the model was
 * writing for.
 */
function splitRow(line: string): string[] {
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    // `\|` is a literal pipe in the cell. Every OTHER backslash is left alone —
    // agent prose is full of Windows paths and regexes, and consuming their
    // backslashes here would silently rewrite the text.
    if (ch === "\\" && line[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    // A BACKSLASH PAIR, consumed together so the second one cannot escape the
    // pipe after it: in `x\\| y` the `|` is a REAL cell boundary, where
    // pairing-blind code had the second `\` eat it and merge two cells into
    // one. Both characters are KEPT, per the rule above that every backslash
    // other than `\|` is left exactly as written — resolving `\\` to one `\`
    // would be inline-escape handling, which this parser does nowhere else.
    if (ch === "\\" && line[i + 1] === "\\") {
      cur += "\\\\";
      i++;
      continue;
    }
    if (ch === "|") {
      cells.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur);
  // The leading and trailing pipes each manufacture one empty cell. Dropped by
  // POSITION and only when empty, so a genuinely blank first column survives as
  // long as the row was written with its outer pipes (which is how every table
  // in this corpus is written).
  if (cells.length > 1 && cells[0]!.trim() === "") cells.shift();
  if (cells.length > 1 && cells[cells.length - 1]!.trim() === "") cells.pop();
  return cells.map((c) => c.trim());
}

/**
 * A `|` run as a grid, or `undefined` when it is not a table after all.
 *
 * THE DELIMITER ROW IS WHAT MAKES IT A TABLE, and its column count must match
 * the header's — both are GFM's rules, and both are here for the same practical
 * reason: agent prose contains plenty of pipe-prefixed text that is not tabular
 * (an ASCII diagram, a shell pipeline pasted one command per line, a wrapped
 * log). Rendering those as a one-column table would be strictly worse than the
 * preformatted block they get today, so the fallback stays.
 */
function parseTable(lines: readonly string[]): MdTableGrid | undefined {
  const text = parseTableText(lines);
  if (!text) return undefined;
  return {
    head: text.head.map((c) => parseInline(c)),
    rows: text.rows.map((cells) => cells.map((c) => parseInline(c))),
    align: text.align,
  };
}

/**
 * The same grid, one step earlier: cells as RAW TEXT rather than span runs.
 *
 * TWO RENDERERS SHARE THIS SHAPE AND NOT AN INLINE VOCABULARY. The sheet's
 * report (`renderMarkdown`) parses cells with `parseInline`, which is this
 * file's full inline grammar. The live panel's narration renderer has its own,
 * deliberately smaller one (`liveProseInline` in liveview.ts) — a link there is
 * a LABEL and never an anchor, on an unauthenticated route drawing another
 * machine's output. Handing it span runs would either import that decision from
 * here or force a second table parser beside this one, and the table half is
 * where the corpus-measured edge cases live (escaped pipes, code-span
 * over-splitting, the cell budget). So the shape splits at the cells and each
 * renderer keeps its own inline half.
 */
export function parseTableText(lines: readonly string[]): MdTableText | undefined {
  if (lines.length < 2) return undefined;
  const head = splitRow(lines[0]!);
  const delim = splitRow(lines[1]!);
  if (delim.length !== head.length) return undefined;
  if (!delim.every((c) => MD_DELIM_CELL.test(c))) return undefined;
  // A HEADER THAT IS ITSELF A DELIMITER ROW is ASCII art, not a table — a box
  // drawn with `|-----|-----|` twice over would otherwise render as a table
  // whose column names are runs of dashes.
  if (head.every((c) => MD_DELIM_CELL.test(c))) return undefined;
  // BEFORE any `parseInline`, so an over-budget run costs one multiply rather
  // than the millions of cells it asked for.
  if (head.length * (lines.length - 1) > MD_TABLE_MAX_CELLS) return undefined;
  const align = delim.map((c): MdAlign => {
    const l = c.startsWith(":");
    const r = c.endsWith(":");
    return l && r ? "center" : r ? "right" : l ? "left" : null;
  });
  // PADDED to the header's width — a short row gets empty cells, per GFM,
  // because a ragged <tr> makes the browser shift every later column left and
  // one typo'd row would silently misalign the table under it.
  //
  // BUT AN OVERFLOW THAT WOULD DELETE TEXT SENDS THE WHOLE RUN BACK TO
  // PREFORMATTED, and this is the one place this parser departs from GFM on
  // purpose. GFM drops a long row's excess cells. Here the excess is not noise:
  // the split is code-span-blind (see `splitRow`), so a cell holding `` `a|b` ``
  // over-splits and the "excess" is real report text. Dropping it would delete
  // characters off the screen — which this renderer never does, and which the
  // preformatted block it replaced never did either. Measured on the real
  // corpus (~/.claude/projects): 4 distinct runs take this path, every one of
  // them from a code-span pipe, and each would otherwise have lost text AND
  // shifted its remaining cells under the wrong headers. A count that grows
  // with the corpus, not a constant — one of the four is the transcript of the
  // session that wrote this line.
  //
  // Scoped to overflow that is actually LOSSY: trailing empty cells (a row
  // written `| a | b ||`) truncate silently, since dropping "" deletes nothing.
  const rows: string[][] = [];
  for (const line of lines.slice(2)) {
    const cells = splitRow(line);
    if (cells.length > head.length && cells.slice(head.length).some((c) => c !== ""))
      return undefined;
    cells.length = Math.min(cells.length, head.length);
    while (cells.length < head.length) cells.push("");
    rows.push(cells);
  }
  return { head, rows, align };
}

/**
 * Agent prose (a narration line, a final report) as a flat block list.
 *
 * A SUBSET on purpose — headings, bold, italics, inline code, fenced code,
 * lists, links, tables, rules — because that is what agent reports in this
 * corpus are made of, and every construct added here is one more thing the
 * renderer has to be able to draw safely. Anything unrecognised stays literal
 * text, which is the failure mode that cannot hurt: a blockquote renders as its
 * own `>` rather than as nothing.
 *
 * CRLF IS STRIPPED PER LINE, before anything looks at it. Transcript prose comes
 * from wherever the model read it, and a report pasted out of a Windows tool
 * arrives with `\r` at the end of every line — which `(.*)$` happily captures,
 * so the `\r` ended up inside heading text, list items and fenced code, and a
 * closing fence never matched its opener.
 */
export function parseMarkdown(src: string): MdBlock[] {
  const out: MdBlock[] = [];
  let para: string[] = [];
  let fence: string[] | null = null;
  let fenceLang = "";
  let list: { ordered: boolean; start: number; items: MdSpan[][] } | null = null;
  let table: string[] | null = null;
  const flushPara = (): void => {
    if (!para.length) return;
    // LINE BREAKS ARE KEPT, one `br` span per newline. Markdown's own rule is
    // that a single newline is a space, but agent prose is not prose written for
    // markdown: `Files:` followed by eleven bare paths is the commonest shape in
    // this corpus, and joining it with spaces collapsed eleven rows onto one
    // unreadable line — a regression against the plain `pre-wrap` rendering this
    // parser replaced. Each line is parsed on its OWN, which also bounds every
    // inline scan to one line.
    const spans: MdSpan[] = [];
    for (const [i, line] of para.entries()) {
      if (i) spans.push({ t: "br", v: "\n" });
      spans.push(...parseInline(line));
    }
    out.push({ t: "p", spans });
    para = [];
  };
  const flushList = (): void => {
    if (!list) return;
    out.push({ t: "list", ordered: list.ordered, start: list.start, items: list.items });
    list = null;
  };
  const flushTable = (): void => {
    if (!table) return;
    const v = table.join("\n");
    const grid = parseTable(table);
    out.push(grid ? { t: "table", v, grid } : { t: "table", v });
    table = null;
  };
  for (const raw of src.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (fence !== null) {
      if (MD_FENCE.test(line)) {
        out.push(fenceLang ? { t: "pre", v: fence.join("\n"), lang: fenceLang } : { t: "pre", v: fence.join("\n") });
        fence = null;
        fenceLang = "";
      } else fence.push(line);
      continue;
    }
    const f = MD_FENCE.exec(line);
    if (f) {
      flushPara();
      flushList();
      flushTable();
      fence = [];
      // The info string, KEPT. Dropping it silently is the one thing this parser
      // is not allowed to do: every other character of the source survives to
      // the screen, and `ts` is the difference between a code block and a code
      // block someone can tell the language of.
      fenceLang = f[1]!.trim();
      continue;
    }
    if (MD_TABLE.test(line)) {
      // A `|`-prefixed run, collected as ONE block and parsed in `flushTable`
      // — which needs the whole run, since the SECOND line is what decides
      // whether this is a table at all. A run with a delimiter row becomes a
      // grid; one without keeps the preformatted rendering this block had
      // before tables were parsed, which is still the right answer for the
      // pipe-prefixed prose that is not tabular.
      flushPara();
      flushList();
      (table ??= []).push(line);
      continue;
    }
    flushTable();
    if (MD_HR.test(line)) {
      flushPara();
      flushList();
      out.push({ t: "hr" });
      continue;
    }
    const h = MD_HEADING.exec(line);
    if (h) {
      flushPara();
      flushList();
      const level = Math.min(6, h[1]!.length) as 1 | 2 | 3 | 4 | 5 | 6;
      out.push({ t: "h", level, spans: parseInline(h[2]!) });
      continue;
    }
    const bullet = MD_BULLET.exec(line);
    const ordered = bullet ? null : MD_ORDERED.exec(line);
    if (bullet || ordered) {
      flushPara();
      const isOrdered = bullet === null;
      if (list && list.ordered !== isOrdered) flushList();
      if (!list) {
        // The list's OWN first number, so `3.` renders as 3 and an interrupted
        // list resumes at 2 instead of starting a second list back at 1. A count
        // that will not fit a safe integer is a typo, not a start.
        const n = ordered ? Number(ordered[1]) : 1;
        list = { ordered: isOrdered, start: Number.isSafeInteger(n) ? n : 1, items: [] };
      }
      list.items.push(parseInline(bullet ? bullet[1]! : ordered![2]!));
      continue;
    }
    if (line.trim() === "") {
      flushPara();
      flushList();
      continue;
    }
    // A non-blank line under a list is that list's continuation in markdown, but
    // treating it so would need lookahead the sheet has no use for: it closes
    // the list and starts a paragraph, which is what it looks like on screen.
    flushList();
    para.push(line.trim());
  }
  if (fence)
    out.push(fenceLang ? { t: "pre", v: fence.join("\n"), lang: fenceLang } : { t: "pre", v: fence.join("\n") });
  flushPara();
  flushList();
  flushTable();
  return out;
}

/**
 * The most prose the sheet parses as markdown before it prints the rest verbatim.
 *
 * A BUDGET THE OLD CODE HAD BY ACCIDENT AND THE STORY REMOVED. The flat feed
 * clamped a report at ~2,000 characters before it rendered anything; the story's
 * report card clamps by CSS height instead (so a fence is never cut mid-block),
 * and with that clamp went the only thing bounding how much text the parser saw.
 * A 100k-character report is now parsed in full on open, on the main thread,
 * before first paint of the sheet.
 *
 * 20,000 is measured on this box (2026-08-04, Bun 1.x, M-series): the worst
 * pathological input found for the hardened `MD_INLINE` — `"a*"` repeated, every
 * other character opening an emphasis scan — parses in 1.4 ms at 20k and 6.6 ms
 * at 100k, and a realistic 20k report in 0.5 ms. So the cap is not there to fix
 * a slow parser; it is there so that a future arm added to `MD_INLINE` with a
 * subtler cost cannot turn a 100k report into a frozen tab, and it costs a
 * reader nothing they can see (the tail is still on screen, just plain).
 */
export const MD_PARSE_MAX = 20_000;

/**
 * `src` split into the part that gets parsed and the tail that is printed as-is.
 *
 * The tail is not DROPPED — every character still reaches the screen, just
 * unstyled and line-preserving, which is the same failure mode as an
 * unrecognised construct. Cut on a line boundary when one is near, so the tail
 * begins at the start of a line rather than mid-word, and never between the two
 * halves of an astral character.
 */
export function boundMarkdown(src: string): { head: string; tail: string } {
  if (src.length <= MD_PARSE_MAX) return { head: src, tail: "" };
  let cut = MD_PARSE_MAX;
  const nl = src.lastIndexOf("\n", cut);
  if (nl > cut - 500) cut = nl + 1;
  if (LONE_HIGH_SURROGATE_END.test(src.slice(0, cut))) cut -= 1;
  return { head: src.slice(0, cut), tail: src.slice(cut) };
}

/**
 * How wide a file path may read in the right rail before it is cut.
 *
 * MEASURED IN THE BROWSER, and against the OPS COLUMN as well as the rail —
 * which is what the previous 34 missed. The rail is 270px and a character is
 * 6.92px at 11.5px monospace, but `.file-p` does not get all 270: it shares the
 * row with the `w/e/r` tally and an 8px gap. What fits, per tally (Chromium,
 * 1440px, both themes, 2026-08-04):
 *
 *     r1            14px  →  35 chars
 *     e11 r8        43px  →  31
 *     w1 e11 r8     66px  →  28
 *     w9 e99 r99    75px  →  27
 *
 * At 34 the four `deploy/com.rune.claude-usage-*.plist` rows of the acceptance
 * agent overflowed by 2px and CSS added its own tail ellipsis — so a path cut
 * from the FRONT to save its file name lost that file name anyway, which is the
 * one thing this cut exists to prevent. 28 is the budget for the tally in this
 * function's own worked example (`w1 e11 r8`); a rarer four-digit tally can
 * still push CSS over, and that is the case the ellipsis is a safety net for
 * rather than the common one it had become.
 */
export const RAIL_PATH_MAX = 28;

/**
 * A rail path, cut from the FRONT when it is too long.
 *
 * The end of a path is the part that tells two of them apart: this agent's file
 * list contains seven paths under one 46-char scratch directory, and cutting
 * them from the right rendered seven rows reading `/private/tmp/claude-501/-Us…`
 * — identical, and identically useless. Cut from the front they are their own
 * file names.
 *
 * Done here and not with `direction: rtl` + `text-overflow`, which is the CSS
 * trick for this: the bidi algorithm moves a trailing separator to the visual
 * end, so a path ending in `.sh` renders as `.sh/`. The full path stays on the
 * row's `title` either way.
 */
export function railFilePath(path: string, max = RAIL_PATH_MAX): string {
  if (max <= 1 || path.length <= max) return path;
  // The mirror of `clipChars`'s guard, for a cut at the other end: slicing from
  // the front can leave the LOW half of an emoji as the first character, which
  // renders as the replacement glyph. Both ends of a pair get orphaned; both
  // ends need a guard.
  return "…" + path.slice(path.length - (max - 1)).replace(LONE_LOW_SURROGATE_START, "");
}
