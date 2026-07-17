// Realtime Claude usage-limit snapshots (5-hour + 7-day windows).
//
// This data does NOT live in the transcripts the rest of the dashboard parses.
// The only machine-readable source is the JSON blob Claude Code pipes to the
// status-line command on each refresh: `rate_limits.five_hour` and
// `rate_limits.seven_day`, each `{ used_percentage, resets_at }`. Both are
// account-wide across models — there is no separate Fable-5 bucket; Fable 5 just
// drains these windows ~2x faster (see README). `scripts/capture-ratelimits.sh`,
// wired into the status line, writes one snapshot file per host into a snapshots
// dir; this module reads them back and picks the most advanced (see bestSnapshot). Because the limit is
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
 * The rate limit is account-wide, so the most advanced snapshot from ANY machine is
 * authoritative — this is how the dashboard host folds in snapshots that other
 * machines sync in (e.g. `data/remote/<host>/…`) alongside its own local ones.
 */
export function readSnapshotsFrom(dirs: Iterable<string>): RateLimitSnapshot[] {
  const out: RateLimitSnapshot[] = [];
  for (const dir of dirs) out.push(...readSnapshots(dir));
  return out;
}

/**
 * Grace after a window's reset before it brands its blob as frozen (seconds).
 * Wide enough that a session that simply hasn't spoken to the API since a
 * reset a few minutes ago isn't misread as frozen.
 */
const FROZEN_BLOB_GRACE_SECONDS = 15 * 60;

/**
 * True when the snapshot's rate-limit payload describes a window that has
 * already expired in WALL-CLOCK time. Claude Code re-renders the status line
 * of an IDLE session using the rate_limits from that session's last API turn,
 * so a days-old blob can arrive stamped with a fresh capture ts. The tell: a
 * window whose reset now lies well in the past — five_hour resets every 5h, so
 * an expired five_hour means the payload predates the whole current 5h window
 * and its percentage describes a dead one. Without this check, one idle
 * session's snapshot makes the limits gauge flap between live and days-old
 * values — or, once it out-advances the live blobs, suppresses the gauge
 * entirely.
 *
 * Judged against `nowSec`, NOT the capture ts: a window that has expired in
 * real time is dead regardless of when it was written. A blob whose window was
 * still barely live at capture but expired hours ago (a snapshot left behind by
 * the last interactive session on an otherwise-headless host) is exactly the
 * fossil this must catch.
 */
export function isFrozenBlob(s: RateLimitSnapshot, nowSec: number): boolean {
  const w = s.fiveHour ?? s.sevenDay;
  return !!w && w.resetsAt < nowSec - FROZEN_BLOB_GRACE_SECONDS;
}

/**
 * How far into the account's usage a snapshot's payload reaches, as a
 * lexicographic sort key. Limit windows are account-wide and back-to-back,
 * and used_percentage only grows within a window, so a later `resets_at`
 * (newer window) and then a higher percentage within the same window strictly
 * order two payloads by WHEN THEY WERE PRODUCED by the API — regardless of
 * the capture timestamp stamped on the file. Weekly window first: it rolls
 * least often, and its percentage keeps growing across 5h-window rollovers.
 */
function advancementKey(s: RateLimitSnapshot): number[] {
  return [
    s.sevenDay?.resetsAt ?? -1,
    s.sevenDay?.usedPercentage ?? -1,
    s.fiveHour?.resetsAt ?? -1,
    s.fiveHour?.usedPercentage ?? -1,
  ];
}

function compareAdvancement(a: RateLimitSnapshot, b: RateLimitSnapshot): number {
  const ka = advancementKey(a);
  const kb = advancementKey(b);
  for (let i = 0; i < ka.length; i++) {
    if (ka[i] !== kb[i]) return ka[i] < kb[i] ? -1 : 1;
  }
  return 0;
}

/**
 * The MOST ADVANCED live snapshot — not the most recently written one.
 * Claude Code re-renders an idle session's status line with the rate_limits
 * from that session's last API turn, so a stale payload can carry a
 * brand-new capture ts; `isFrozenBlob` (judged against `nowSec`) only catches
 * it once its window has expired in real time, not while it lags WITHIN the
 * current windows (e.g. 0% five-hour from just after the reset, overwriting a
 * live 41%). Because percentages are monotonic within a window (see
 * `advancementKey`), the most advanced payload is the temporally latest
 * information, so an idle blob can never beat a live one no matter when it
 * lands on disk. Capture ts only breaks exact ties. Frozen blobs still lose to
 * any live one; an all-frozen pool falls back to the most advanced of them
 * (callers surface staleness via the `stale` flag). Null when there are no
 * snapshots at all.
 */
export function bestSnapshot(
  snaps: RateLimitSnapshot[],
  nowSec: number,
): RateLimitSnapshot | null {
  const live = snaps.filter((s) => !isFrozenBlob(s, nowSec));
  let best: RateLimitSnapshot | null = null;
  for (const s of live.length ? live : snaps) {
    if (!best) {
      best = s;
      continue;
    }
    const c = compareAdvancement(s, best);
    if (c > 0 || (c === 0 && s.ts > best.ts)) best = s;
  }
  return best;
}
