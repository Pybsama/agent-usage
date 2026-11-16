// Out-of-band weekly counter resets, declared from the GUI.
//
// Anthropic sometimes restarts the account's weekly counters MID-WINDOW: the
// percentages drop back toward 0 while `seven_day.resets_at` stays put. The
// dashboard derives the weekly window start as `resets_at - 7d`, which after
// such a reset predates it, so every weekly figure (the all-models estimate,
// the Fable gauge, the calibration window) keeps counting spend Anthropic has
// discarded. The fix was always the `weeklyWindowStartISO` clamp — an
// operator hand-editing the config file after confirming the drop against
// Claude Desktop. This module is that clamp as a RUNTIME record instead:
//
//   - the seven-day gauge record already sees the drop (`recordGaugePoint`
//     opens a fresh run whose `spendBasis` is the last pre-drop capture);
//     `detectCounterReset` turns that run into a suggestion for the card;
//   - `POST /api/limits/reset` records the instant here, append-only, and
//     `effectiveWindowStartISO` folds it into the same clamp the config field
//     feeds, so nothing downstream learns a second mechanism.
//
// Parsing is pure (tested directly); only the load/save helpers touch the disk.

import { existsSync, readFileSync } from "node:fs";
import { writeJsonAtomic } from "./jsonfile";
import { isCounterReset, latestRun, type WeeklyGaugeWeek } from "./weeklygauge";

/** One declared reset: the instant the counters restarted, and when it was recorded. */
export interface WeeklyReset {
  /** The reset instant (ISO 8601) — the window start from here on. */
  at: string;
  /** When the operator confirmed it (ISO 8601). */
  declaredAt: string;
  /** The window's reported `resets_at` at the time, when known (ISO 8601). */
  resetsAt: string | null;
}

export interface WeeklyResetHistory {
  resets: WeeklyReset[];
}

export const DEFAULT_WEEKLY_RESET_PATH = "data/weekly-reset.json";
/**
 * Fable-only resets, same schema: Anthropic can restart the Fable meter alone,
 * which narrows the Fable gauge's window (`fableWindowFor`) and nothing else.
 */
export const DEFAULT_FABLE_RESET_PATH = "data/fable-reset.json";

export function emptyResetHistory(): WeeklyResetHistory {
  return { resets: [] };
}

/**
 * The reset most recently DECLARED among those that have already happened —
 * by `declaredAt`, not by `at` and not by array position. The file is
 * append-only, so a correction is a newer declaration of an earlier instant
 * (the operator declared 20:37, then found the last pre-drop capture was
 * 19:49), and ordering by `at` made that a silent no-op that still answered
 * 200. A second drop in the same window is a newer declaration too, with a
 * later `at`, so both shapes read the same way. Position is not recency: a
 * hand-merge or an rsynced copy can hold entries out of order.
 */
export function latestDeclaredReset(
  history: WeeklyResetHistory | null,
  nowSec: number,
): WeeklyReset | null {
  let best: WeeklyReset | null = null;
  for (const r of history?.resets ?? []) {
    if (!(Date.parse(r.at) / 1000 <= nowSec)) continue;
    if (!best || Date.parse(r.declaredAt) > Date.parse(best.declaredAt)) best = r;
  }
  return best;
}

/**
 * The window-start clamp `weeklyWindowFor` should apply: the LATER of the
 * config's `weeklyWindowStartISO` and the newest declared reset. Both only
 * narrow the window (`weeklyWindowFor` takes `max(derived, override)`), so the
 * later one is the binding one and the other is a no-op — and a declared reset
 * self-expires exactly the way the config clamp does, once a real rollover
 * carries `resets_at - 7d` past it.
 */
export function effectiveWindowStartISO(
  configISO: string | undefined,
  history: WeeklyResetHistory | null,
  nowSec: number,
): string | undefined {
  const declared = latestDeclaredReset(history, nowSec);
  if (!declared) return configISO;
  if (!configISO) return declared.at;
  return Date.parse(declared.at) > Date.parse(configISO) ? declared.at : configISO;
}

/** A drop the gauge record has seen that no declared reset covers yet. */
export interface ResetSuggestion {
  /** The last capture BEFORE the drop — the earliest instant the reset can have happened. */
  at: string;
  /** The first capture AFTER it — the latest. */
  seenAt: string;
  /**
   * The percentage the window had reached before the drop, or null when the
   * run this one succeeded cannot be found (a hand-merged or restored record).
   */
  fromPct: number | null;
  /** The first percentage reported after it. */
  toPct: number;
}

/**
 * A counter reset the gauge record has recorded but nobody has declared.
 *
 * `recordGaugePoint` opens a new run when a reading drops, and bases that run's
 * spend at the previous run's last capture rather than at the window start
 * (`spendBasis !== windowStart` is the mark). That run IS the detection; this
 * only reads it back: the reset happened somewhere between the run's
 * `spendBasis` and its first point. `spendBasis` is what the suggestion
 * proposes, because it is what the record already measures spend from —
 * declaring it makes the record's post-reset pairs and the window's spend
 * agree on one origin.
 *
 * Null when the run began at the window start (no drop), or when a declared
 * reset already sits at or after the drop — the ordinary state once the
 * operator has confirmed it, and the state a SECOND drop in the same window
 * leaves only until it is confirmed too.
 */
export function detectCounterReset(
  record: { weeks: readonly WeeklyGaugeWeek[] } | null,
  windowStartISO: string,
  declared: WeeklyReset | null,
): ResetSuggestion | null {
  if (!record) return null;
  // The run the record is writing to — `latestRun`'s choice, so this and the
  // tick cannot disagree about which run is current.
  const run = latestRun(record.weeks, windowStartISO);
  if (!run || !run.points.length) return null;
  const basisSec = Date.parse(run.spendBasis) / 1000;
  if (!(basisSec > Date.parse(run.windowStart) / 1000)) return null;
  if (declared && Date.parse(declared.at) / 1000 >= basisSec) return null;
  // The run this one succeeded: its last capture is the basis by construction.
  // Its HIGHEST reading, not its last — the record can hold points out of order
  // (see `verdict`), and the drop is measured from where the window had got to.
  // Exactly one predecessor, or none: a hand-merged record with two runs ending
  // at the same capture is ambiguous, and "dropped to N%" is the honest line.
  const predecessors = record.weeks.filter(
    (w) => w !== run && w.points.length > 0 && w.points[w.points.length - 1]!.at === run.spendBasis,
  );
  const fromPct =
    predecessors.length === 1 ? Math.max(...predecessors[0]!.points.map((p) => p.pct)) : null;
  const first = run.points[0]!;
  // A run a small drop opened before the record learned `isCounterReset` is
  // not a reset to offer.
  if (fromPct !== null && !isCounterReset(fromPct, first.pct)) return null;
  return { at: run.spendBasis, seenAt: first.at, fromPct, toPct: first.pct };
}

export function parseWeeklyResetHistory(text: string): WeeklyResetHistory {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`weekly-reset file is not valid JSON: ${(e as Error).message}`);
  }
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as any).resets)) {
    throw new Error("weekly-reset file must be an object with a resets array");
  }
  const resets: WeeklyReset[] = [];
  for (const r of (raw as any).resets as unknown[]) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    if (typeof o.at !== "string" || !Number.isFinite(Date.parse(o.at))) continue;
    resets.push({
      at: o.at,
      // `declaredAt` orders the entries (`latestDeclaredReset`), so an
      // unparseable one must not survive as NaN — it would never be displaced.
      declaredAt:
        typeof o.declaredAt === "string" && Number.isFinite(Date.parse(o.declaredAt))
          ? o.declaredAt
          : o.at,
      resetsAt: typeof o.resetsAt === "string" ? o.resetsAt : null,
    });
  }
  return { resets };
}

/**
 * Load the history, or an empty one when the file is missing or unreadable.
 * Same bargain as the calibration file: a bad file must not take the limits
 * route down, and falling back to empty lets the next POST rewrite it.
 */
export function loadWeeklyResetHistory(path: string): WeeklyResetHistory {
  if (!existsSync(path)) return emptyResetHistory();
  try {
    return parseWeeklyResetHistory(readFileSync(path, "utf8"));
  } catch (e) {
    console.error(`ignoring unreadable weekly-reset file ${path}:`, e);
    return emptyResetHistory();
  }
}

export function saveWeeklyResetHistory(path: string, history: WeeklyResetHistory): void {
  writeJsonAtomic(path, history);
}
