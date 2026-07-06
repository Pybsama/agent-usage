// Realtime Claude usage-limit snapshots (5-hour + 7-day windows).
//
// This data does NOT live in the transcripts the rest of the dashboard parses.
// The only machine-readable source is the JSON blob Claude Code pipes to the
// status-line command on each refresh: `rate_limits.five_hour` and
// `rate_limits.seven_day`, each `{ used_percentage, resets_at }`. Both are
// account-wide across models — there is no separate Fable-5 bucket; Fable 5 just
// drains these windows ~2x faster (see README). `scripts/capture-ratelimits.sh`,
// wired into the status line, writes one snapshot file per host into a snapshots
// dir; this module reads them back and picks the freshest. Because the limit is
// account-global, any one machine's fresh snapshot is authoritative for the
// whole account.
//
// Parsing is pure (tested directly); only `readSnapshots` touches the disk.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface RateWindow {
  /** 0–100: percent of this window's limit consumed. */
  usedPercentage: number;
  /** Unix epoch seconds when the window resets. */
  resetsAt: number;
}

export interface RateLimitSnapshot {
  /** Capture time (unix epoch seconds) — drives staleness. */
  ts: number;
  /** Machine that reported it (informational; the limit is account-wide). */
  host: string;
  /** Active model id when captured, e.g. "claude-opus-4-8". */
  modelId: string;
  /** Display name when captured, e.g. "Opus 4.8". */
  modelDisplay: string;
  fiveHour: RateWindow | null;
  sevenDay: RateWindow | null;
}

function parseWindow(v: unknown): RateWindow | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (typeof o.used_percentage !== "number" || typeof o.resets_at !== "number") {
    return null;
  }
  return { usedPercentage: o.used_percentage, resetsAt: o.resets_at };
}

/**
 * Parse one snapshot file's text. Returns null when malformed, missing a
 * capture timestamp, or carrying no window at all (API-key sessions).
 */
export function parseSnapshot(text: string): RateLimitSnapshot | null {
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;
  const o = obj as Record<string, unknown>;
  if (typeof o.ts !== "number") return null;
  const fiveHour = parseWindow(o.five_hour);
  const sevenDay = parseWindow(o.seven_day);
  if (!fiveHour && !sevenDay) return null;
  return {
    ts: o.ts,
    host: typeof o.host === "string" ? o.host : "unknown",
    modelId: typeof o.model_id === "string" ? o.model_id : "",
    modelDisplay: typeof o.model_display === "string" ? o.model_display : "",
    fiveHour,
    sevenDay,
  };
}

/** Read every `*.json` snapshot in `dir` (missing/unreadable -> skipped). */
export function readSnapshots(dir: string): RateLimitSnapshot[] {
  if (!existsSync(dir)) return [];
  const out: RateLimitSnapshot[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const snap = parseSnapshot(readFileSync(join(dir, name), "utf8"));
      if (snap) out.push(snap);
    } catch {
      // Ignore unreadable/partial files (e.g. a snapshot mid-write).
    }
  }
  return out;
}

/**
 * Read snapshots across several dirs at once (missing/unreadable dirs skipped).
 * The rate limit is account-wide, so the freshest snapshot from ANY machine is
 * authoritative — this is how the dashboard host folds in snapshots that other
 * machines sync in (e.g. `data/remote/<host>/…`) alongside its own local ones.
 */
export function readSnapshotsFrom(dirs: Iterable<string>): RateLimitSnapshot[] {
  const out: RateLimitSnapshot[] = [];
  for (const dir of dirs) out.push(...readSnapshots(dir));
  return out;
}

/** The most recently captured snapshot, or null if there are none. */
export function freshestSnapshot(
  snaps: RateLimitSnapshot[],
): RateLimitSnapshot | null {
  let best: RateLimitSnapshot | null = null;
  for (const s of snaps) if (!best || s.ts > best.ts) best = s;
  return best;
}
