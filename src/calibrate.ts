// Fable weekly-gauge calibration from Claude Desktop readings (GUI-driven).
//
// The Fable weekly cap is Desktop-only — the status line never reports it — so
// the dashboard's Fable gauge maps our measured list-price spend onto
// Anthropic's % via a fitted line (see `SyncConfig.fableWeeklyBudgetUSD`).
// Instead of hand-editing that config, the GUI posts calibration points
// `(spent $, Desktop %)`; this module accumulates them PER WEEKLY WINDOW and
// refits the line on every new point:
//
//   - 1 point  -> line through the inherited offset (previous week's fitted
//                 offset, else the config offset, else the origin).
//   - 2+ points with real % spread -> least-squares fit of spent on used
//                 fraction; its intercept IS the offset, intercept+slope the
//                 budget (the config's documented two-point model, generalized).
//
// Past windows are kept, never refit — a per-week record of what $ mapped to
// 100%, so a week-over-week change in the fitted budget exposes Anthropic
// changing the cap. Parsing/fitting is pure (tested directly); only the
// load/save helpers touch the disk.

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

/** One Desktop reading: our measured Fable spend when Desktop showed `pct`%. */
export interface CalibrationPoint {
  /** When the reading was taken (ISO 8601). */
  at: string;
  /** Fable weekly spend at that instant, in this dashboard's list-price USD. */
  spentUSD: number;
  /** The Fable weekly % Claude Desktop showed (0–100]. */
  pct: number;
}

/** The fitted line: gauge = (spent - offset) / (budget - offset). */
export interface CalibrationFit {
  budgetUSD: number;
  offsetUSD: number;
}

/** All calibration points taken within one weekly window, plus their fit. */
export interface CalibrationWeek {
  /** Start of the weekly window these points belong to (ISO 8601). */
  windowStart: string;
  /** The window's reset instant when known (ISO 8601). */
  resetsAt: string | null;
  points: CalibrationPoint[];
  fit: CalibrationFit | null;
}

export interface CalibrationHistory {
  weeks: CalibrationWeek[];
}

export function emptyHistory(): CalibrationHistory {
  return { weeks: [] };
}

/**
 * Two windows are "the same" when their starts are within this tolerance.
 * The derived start (`resets_at - 7d`) can wobble a little between snapshots
 * (and an out-of-band `weeklyWindowStartISO` clamp shifts it), but successive
 * real windows are 7 days apart — hours of slack cannot cross windows.
 */
const WINDOW_MATCH_TOLERANCE_SECONDS = 6 * 3600;

/** The week entry whose window contains `windowStartISO`, if any. */
export function findWeek(
  history: CalibrationHistory,
  windowStartISO: string,
): CalibrationWeek | null {
  const target = Date.parse(windowStartISO) / 1000;
  for (const w of history.weeks) {
    const start = Date.parse(w.windowStart) / 1000;
    if (Math.abs(start - target) <= WINDOW_MATCH_TOLERANCE_SECONDS) return w;
  }
  return null;
}

/** Minimum % spread below which two points can't support a stable slope. */
const MIN_PCT_SPREAD = 2;

/**
 * Minimum Desktop reading a SINGLE point may be fitted through. Below it the
 * point is still recorded — it is real data, and it feeds the two-point
 * least-squares path perfectly well — but it cannot define the line on its own.
 *
 * The single-point fit divides by the reading: `budget = offset + (spent −
 * offset) / (pct / 100)`. Desktop reports whole percent, so that divisor carries
 * the same quantisation as the status line's weekly gauge, and the same
 * `1 / pct` bound on the error it propagates — a day-1 calibration at 1% can
 * hand the Fable gauge a budget half or double the real one. Everything
 * downstream of `budgetUSD` inherits it: the bar, the pace lines, and — unlike
 * the weekly window — Fable's hour-by-hour projection, which is deliberately
 * NOT gated on a percentage (see `PROJECTION_MIN_USED_PCT` in `limits.ts`)
 * precisely because this budget is supposed to be a calibrated one rather than
 * a quantised one. This is what keeps that promise true.
 *
 * Same number and same measurement as `PROJECTION_MIN_USED_PCT`; declared here
 * rather than imported because `limits.ts` imports THIS module, and an edge back
 * would make an import cycle out of a constant. `test/calibrate.test.ts` pins
 * the two equal, so a retune of either fails loudly.
 */
export const MIN_SINGLE_POINT_FIT_PCT = 10;

function singlePointFit(
  p: CalibrationPoint,
  fallbackOffsetUSD: number,
): CalibrationFit | null {
  if (!(p.spentUSD > 0)) return null;
  if (p.pct < MIN_SINGLE_POINT_FIT_PCT) return null;
  const offset =
    fallbackOffsetUSD > 0 && fallbackOffsetUSD < p.spentUSD ? fallbackOffsetUSD : 0;
  const budget = offset + (p.spentUSD - offset) / (p.pct / 100);
  return Number.isFinite(budget) && budget > offset
    ? { budgetUSD: budget, offsetUSD: offset }
    : null;
}

/**
 * Fit the calibration line from a window's points. Least-squares of spent ($)
 * on used fraction when the points carry a usable % spread; otherwise the
 * latest point alone, through `fallbackOffsetUSD` (see module header). Returns
 * null when no point can support a fit (e.g. all zero spend).
 */
export function fitCalibration(
  points: CalibrationPoint[],
  fallbackOffsetUSD = 0,
): CalibrationFit | null {
  const valid = points
    .filter((p) => p.pct > 0 && p.pct <= 100 && Number.isFinite(p.spentUSD) && p.spentUSD >= 0)
    .sort((a, b) => a.at.localeCompare(b.at));
  if (!valid.length) return null;
  const latest = valid[valid.length - 1]!;

  const pcts = valid.map((p) => p.pct);
  const spread = Math.max(...pcts) - Math.min(...pcts);
  if (valid.length >= 2 && spread >= MIN_PCT_SPREAD) {
    const fs = valid.map((p) => p.pct / 100);
    const ss = valid.map((p) => p.spentUSD);
    const fMean = fs.reduce((a, b) => a + b, 0) / fs.length;
    const sMean = ss.reduce((a, b) => a + b, 0) / ss.length;
    let num = 0;
    let den = 0;
    for (let i = 0; i < fs.length; i++) {
      num += (fs[i]! - fMean) * (ss[i]! - sMean);
      den += (fs[i]! - fMean) ** 2;
    }
    const slope = num / den;
    if (slope > 0) {
      let offset = sMean - slope * fMean;
      if (offset < 0) {
        // A negative intercept is unphysical (Desktop's meter can't be ahead
        // of $0 spend) — refit the slope through the origin instead.
        let sf = 0;
        let ff = 0;
        for (let i = 0; i < fs.length; i++) {
          sf += ss[i]! * fs[i]!;
          ff += fs[i]! ** 2;
        }
        const originSlope = sf / ff;
        return originSlope > 0 ? { budgetUSD: originSlope, offsetUSD: 0 } : null;
      }
      return { budgetUSD: offset + slope, offsetUSD: offset };
    }
    // Non-positive slope (contradictory readings): trust the latest point.
  }
  return singlePointFit(latest, fallbackOffsetUSD);
}

/**
 * Record one Desktop reading into its weekly window (created if this is the
 * window's first point) and refit that window's line. A single-point fit
 * inherits its offset from the PREVIOUS week's fit when available — early-week
 * cache-heavy spend skews the origin the same way every week — else from
 * `configOffsetUSD`. Returns the updated week (mutates `history` in place).
 */
export function recordCalibrationPoint(
  history: CalibrationHistory,
  windowStartISO: string,
  resetsAtISO: string | null,
  point: CalibrationPoint,
  configOffsetUSD = 0,
): CalibrationWeek {
  let week = findWeek(history, windowStartISO);
  if (!week) {
    week = { windowStart: windowStartISO, resetsAt: resetsAtISO, points: [], fit: null };
    history.weeks.push(week);
    history.weeks.sort((a, b) => a.windowStart.localeCompare(b.windowStart));
  }
  if (resetsAtISO) week.resetsAt = resetsAtISO;
  week.points.push(point);

  const idx = history.weeks.indexOf(week);
  const prevOffset = idx > 0 ? history.weeks[idx - 1]!.fit?.offsetUSD : undefined;
  week.fit = fitCalibration(week.points, prevOffset ?? configOffsetUSD);
  return week;
}

/** Parse a history file's text; throws a descriptive error on malformed input. */
export function parseCalibrationHistory(text: string): CalibrationHistory {
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    throw new Error(`calibration file is not valid JSON: ${(e as Error).message}`);
  }
  if (!obj || typeof obj !== "object" || !Array.isArray((obj as any).weeks)) {
    throw new Error("calibration file must be an object with a weeks array");
  }
  const weeks: CalibrationWeek[] = [];
  for (const w of (obj as any).weeks as unknown[]) {
    if (!w || typeof w !== "object") continue;
    const o = w as Record<string, unknown>;
    if (typeof o.windowStart !== "string" || Number.isNaN(Date.parse(o.windowStart))) {
      continue;
    }
    const points: CalibrationPoint[] = [];
    for (const p of Array.isArray(o.points) ? o.points : []) {
      const po = p as Record<string, unknown>;
      if (
        po &&
        typeof po.at === "string" &&
        typeof po.spentUSD === "number" &&
        typeof po.pct === "number"
      ) {
        points.push({ at: po.at, spentUSD: po.spentUSD, pct: po.pct });
      }
    }
    // Same invariants parseConfig enforces on the static seed (finite positive
    // budget, 0 <= offset < budget): a fitted line drives the gauge exactly
    // like the config values, so a hand-edited/corrupt fit (e.g. 1e400 ->
    // Infinity, which IS typeof "number") must not slip past to render
    // "$Infinity left" as a calibrated estimate. Bad fit -> null (config seed).
    const f = o.fit as Record<string, unknown> | null | undefined;
    const fit: CalibrationFit | null =
      f &&
      typeof f.budgetUSD === "number" &&
      Number.isFinite(f.budgetUSD) &&
      f.budgetUSD > 0 &&
      typeof f.offsetUSD === "number" &&
      Number.isFinite(f.offsetUSD) &&
      f.offsetUSD >= 0 &&
      f.offsetUSD < f.budgetUSD
        ? { budgetUSD: f.budgetUSD, offsetUSD: f.offsetUSD }
        : null;
    weeks.push({
      windowStart: o.windowStart,
      resetsAt: typeof o.resetsAt === "string" ? o.resetsAt : null,
      points,
      fit,
    });
  }
  weeks.sort((a, b) => a.windowStart.localeCompare(b.windowStart));
  return { weeks };
}

/**
 * Load a history file, or an empty history when it doesn't exist yet — or when
 * it is unreadable/corrupt (truncated write, partial rsync, bad hand-edit).
 * Never throws: this is read on every /api/limits hit, and a malformed file
 * must degrade the Fable gauge to its config seed, not 500 the whole
 * dashboard. Falling back to empty also lets the next calibrate POST simply
 * overwrite the bad file, so the GUI can self-repair.
 */
export function loadCalibrationHistory(path: string): CalibrationHistory {
  try {
    if (!existsSync(path)) return emptyHistory();
    return parseCalibrationHistory(readFileSync(path, "utf8"));
  } catch (e) {
    console.error(`ignoring unreadable calibration file ${path}:`, e);
    return emptyHistory();
  }
}

/**
 * Persist the history (pretty-printed; creates the parent dir on first save).
 *
 * TEMP + RENAME, not a plain write. A truncating `writeFileSync` is visible to
 * readers in its half-written state, and this file has two kinds of reader that
 * both hit it at arbitrary moments: `loadCalibrationHistory` runs on EVERY
 * `/api/limits` request, and the file rides the transcript rsync to other hosts.
 * A torn read is survivable — the loader falls back to an empty history — but
 * "survivable" there means the Fable gauge silently drops to its config seed
 * until the next POST. `rename(2)` is atomic within a filesystem, so a reader
 * sees either the old file or the new one and never a prefix of the new one.
 *
 * The temp lives in the SAME DIRECTORY as the target, which is what makes the
 * rename atomic rather than a cross-device copy that EXDEVs. It is named off the
 * target and the pid so two writers cannot collide on it, and is cleaned up on a
 * failed write so a full disk does not leave litter next to the real file.
 *
 * AND IT IS fsync'ed BEFORE THE RENAME. Atomicity and durability are different
 * properties: `rename(2)` guarantees a reader never sees a prefix, but it says
 * nothing about the temp's CONTENTS having reached the disk. On a power loss
 * between the write and the flush, macOS can replay the metadata (the rename)
 * over data that never landed — and what the reader then finds at `path` is a
 * zero-length file. Which is precisely the silent fallback-to-config-seed this
 * function's whole design is arguing against, arrived at by the other door.
 */
export function saveCalibrationHistory(path: string, history: CalibrationHistory): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(path)}.${process.pid}.tmp`);
  try {
    const fd = openSync(tmp, "w");
    try {
      writeFileSync(fd, JSON.stringify(history, null, 2) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // Never written, or already renamed into place — nothing to clean up.
    }
    throw e;
  }
}
