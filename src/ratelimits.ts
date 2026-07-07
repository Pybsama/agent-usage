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

/**
 * Grace before an already-expired window brands its blob as frozen (seconds).
 * Wide enough that a session that simply hasn't spoken to the API since a
 * reset a few minutes ago isn't misread as frozen.
 */
const FROZEN_BLOB_GRACE_SECONDS = 15 * 60;

/**
 * True when the snapshot's rate-limit payload is provably older than its
 * capture time. Claude Code re-renders the status line of an IDLE session
 * using the rate_limits from that session's last API turn, so a days-old
 * blob can arrive stamped with a fresh capture ts. The tell: a window whose
 * reset already lay well in the past at capture — five_hour resets every 5h,
 * so an expired five_hour means the blob predates the whole current 5h
 * window. Without this check, one idle session overwriting the host's
 * snapshot makes the limits gauge flap between live and days-old values.
 */
export function isFrozenBlob(s: RateLimitSnapshot): boolean {
  const w = s.fiveHour ?? s.sevenDay;
  return !!w && w.resetsAt < s.ts - FROZEN_BLOB_GRACE_SECONDS;
}

/**
 * The most recently captured LIVE snapshot — frozen blobs (see
 * `isFrozenBlob`) lose to any live one regardless of capture time. Falls
 * back to the freshest frozen blob when nothing live exists (callers should
 * surface that as stale), or null when there are no snapshots at all.
 */
export function freshestSnapshot(
  snaps: RateLimitSnapshot[],
): RateLimitSnapshot | null {
  const live = snaps.filter((s) => !isFrozenBlob(s));
  let best: RateLimitSnapshot | null = null;
  for (const s of live.length ? live : snaps) if (!best || s.ts > best.ts) best = s;
  return best;
}
