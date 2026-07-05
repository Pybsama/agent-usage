// Aggregation views over the de-duplicated usage rows. Aggregates are derived
// on demand (PLAN.md B2: day/project/model rollups are views, not stored
// state). Unknown-model tokens are tracked in an explicit bucket so unpriced
// usage is visible, never silently $0.

import { costForTokens, priceForModel, UNKNOWN_MODEL } from "./pricing";
import type { UsageRow } from "./parse";

export interface Totals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  /** Sum of all token fields — the figure ccusage reports per day. */
  totalTokens: number;
  costUSD: number;
  messages: number;
}

export interface ProjectTotals extends Totals {
  project: string;
}

export interface DayTotals extends Totals {
  /** Local-timezone date, YYYY-MM-DD. */
  date: string;
}

export function emptyTotals(): Totals {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    totalTokens: 0,
    costUSD: 0,
    messages: 0,
  };
}

function addRow(t: Totals, row: UsageRow): void {
  t.input += row.input;
  t.output += row.output;
  t.cacheRead += row.cacheRead;
  t.cacheWrite5m += row.cacheWrite5m;
  t.cacheWrite1h += row.cacheWrite1h;
  t.totalTokens +=
    row.input + row.output + row.cacheRead + row.cacheWrite5m + row.cacheWrite1h;
  t.costUSD += costForTokens(row.model, row);
  t.messages += 1;
}

/** Local-timezone YYYY-MM-DD for an ISO timestamp; "" if unparseable. */
export function localDate(timestamp: string): string {
  if (!timestamp) return "";
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function grandTotals(rows: Iterable<UsageRow>): Totals {
  const t = emptyTotals();
  for (const row of rows) addRow(t, row);
  return t;
}

export function totalsByProject(rows: Iterable<UsageRow>): ProjectTotals[] {
  const map = new Map<string, Totals>();
  for (const row of rows) {
    let t = map.get(row.project);
    if (!t) map.set(row.project, (t = emptyTotals()));
    addRow(t, row);
  }
  return [...map.entries()]
    .map(([project, t]) => ({ project, ...t }))
    .sort((a, b) => b.costUSD - a.costUSD || b.totalTokens - a.totalTokens);
}

export function totalsByDay(rows: Iterable<UsageRow>): DayTotals[] {
  const map = new Map<string, Totals>();
  for (const row of rows) {
    const date = localDate(row.timestamp);
    let t = map.get(date);
    if (!t) map.set(date, (t = emptyTotals()));
    addRow(t, row);
  }
  return [...map.entries()]
    .map(([date, t]) => ({ date, ...t }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Tokens attributed to models with no known price, keyed by raw model id.
 * These are the tokens counted at $0 by `costForTokens` and must be surfaced.
 */
export function unknownModelTokens(
  rows: Iterable<UsageRow>,
): Map<string, number> {
  const map = new Map<string, number>();
  for (const row of rows) {
    if (priceForModel(row.model)) continue;
    const tokens =
      row.input +
      row.output +
      row.cacheRead +
      row.cacheWrite5m +
      row.cacheWrite1h;
    map.set(row.model, (map.get(row.model) ?? 0) + tokens);
  }
  return map;
}

export { UNKNOWN_MODEL };
