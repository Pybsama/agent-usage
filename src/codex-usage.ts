// Best-effort reader for the usage snapshots Codex CLI appends to its local
// rollout JSONL files. This is deliberately separate from the Claude transcript
// scanner: Codex reports cumulative per-session totals and an account-wide
// rate-limit snapshot, not one final usage object per assistant message.

import { existsSync, openSync, closeSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { jsonlEntryTest } from "./walk";

/** Only the tail is needed: token_count is emitted repeatedly as a turn runs. */
const FILE_TAIL_BYTES = 4 * 1024 * 1024;
/** Bound a request even when years of rollout files are present. */
const MAX_RECENT_FILES = 100;

export interface CodexWeeklyUsage {
  capturedAt: string;
  ageSeconds: number;
  stale: boolean;
  usedPercentage: number;
  resetsAt: number;
  resetsInSeconds: number;
  windowMinutes: number;
  planType: string | null;
  model: string | null;
  tokens: {
    input: number;
    cachedInput: number;
    output: number;
    reasoningOutput: number;
    total: number;
  } | null;
}

interface Candidate extends CodexWeeklyUsage {
  capturedMs: number;
}

function number(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function jsonLinesFromTail(file: string): unknown[] {
  let fd: number | null = null;
  try {
    const size = statSync(file).size;
    const start = Math.max(0, size - FILE_TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    fd = openSync(file, "r");
    readSync(fd, buf, 0, buf.length, start);
    let text = buf.toString("utf8");
    // A bounded tail normally begins inside a JSON object. Drop that fragment;
    // every complete following line remains independently parseable.
    if (start > 0) text = text.slice(text.indexOf("\n") + 1);
    const out: unknown[] = [];
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // Rollouts are append-only; an in-flight final line may be partial.
      }
    }
    return out;
  } catch {
    return [];
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function recentRollouts(root: string): string[] {
  if (!existsSync(root)) return [];
  // Built once, before the first entry: this is where the root's realpath is
  // taken, and a link is contained against THIS walk's answer (see `walk.ts`).
  const isEntry = jsonlEntryTest(root);
  const files: { file: string; mtimeMs: number }[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (isEntry(entry, file)) {
        try {
          files.push({ file, mtimeMs: statSync(file).mtimeMs });
        } catch {
          // A rollout can disappear between readdir and stat.
        }
      }
    }
  };
  walk(root);
  return files
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_RECENT_FILES)
    .map((x) => x.file);
}

function candidateFrom(rows: unknown[], nowSec: number, windowMinutes: number): Candidate | null {
  let model: string | null = null;
  let best: Candidate | null = null;
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const payload = row.payload;
    if (!payload || typeof payload !== "object") continue;
    const p = payload as Record<string, unknown>;
    if (row.type === "turn_context" && typeof p.model === "string") model = p.model;
    if (p.type !== "token_count") continue;

    const rateLimits = p.rate_limits;
    if (!rateLimits || typeof rateLimits !== "object") continue;
    const rl = rateLimits as Record<string, unknown>;
    const windows = [rl.primary, rl.secondary];
    const weekly = windows.find((w) => {
      if (!w || typeof w !== "object") return false;
      return number((w as Record<string, unknown>).window_minutes) === windowMinutes;
    }) as Record<string, unknown> | undefined;
    if (!weekly) continue;

    const usedPercentage = number(weekly.used_percent);
    const resetsAt = number(weekly.resets_at);
    const capturedAt = typeof row.timestamp === "string" ? row.timestamp : "";
    const capturedMs = Date.parse(capturedAt);
    if (usedPercentage === null || resetsAt === null || !Number.isFinite(capturedMs)) continue;

    const info = p.info && typeof p.info === "object" ? p.info as Record<string, unknown> : null;
    const total = info?.total_token_usage && typeof info.total_token_usage === "object"
      ? info.total_token_usage as Record<string, unknown>
      : null;
    const tokens = total
      ? {
          input: number(total.input_tokens) ?? 0,
          cachedInput: number(total.cached_input_tokens) ?? 0,
          output: number(total.output_tokens) ?? 0,
          reasoningOutput: number(total.reasoning_output_tokens) ?? 0,
          total: number(total.total_tokens) ?? 0,
        }
      : null;
    const next: Candidate = {
      capturedAt,
      capturedMs,
      ageSeconds: Math.max(0, Math.floor(nowSec - capturedMs / 1000)),
      stale: nowSec - capturedMs / 1000 > 15 * 60 || resetsAt <= nowSec,
      usedPercentage,
      resetsAt,
      resetsInSeconds: Math.max(0, Math.floor(resetsAt - nowSec)),
      windowMinutes,
      planType: typeof rl.plan_type === "string" ? rl.plan_type : null,
      model,
      tokens,
    };
    if (!best || next.capturedMs > best.capturedMs) best = next;
  }
  return best;
}

/** Latest locally persisted seven-day Codex limit snapshot, or null. */
export function readCodexWeeklyUsage(
  sessionsDir: string | null | undefined,
  now: Date = new Date(),
): CodexWeeklyUsage | null {
  return readCodexUsage(sessionsDir, now).codex;
}

/** Read both quota windows from the same bounded set of local rollouts. */
export function readCodexUsage(
  sessionsDir: string | null | undefined,
  now: Date = new Date(),
): { codex: CodexWeeklyUsage | null; codexFiveHour: CodexWeeklyUsage | null } {
  const result: ReturnType<typeof readCodexUsage> = { codex: null, codexFiveHour: null };
  if (!sessionsDir) return result;
  const nowSec = now.getTime() / 1000;
  for (const file of recentRollouts(sessionsDir)) {
    const rows = jsonLinesFromTail(file);
    for (const [key, minutes] of [["codex", 10080], ["codexFiveHour", 300]] as const) {
      if (result[key]) continue;
      const next = candidateFrom(rows, nowSec, minutes);
      if (next) {
        const { capturedMs: _, ...usage } = next;
        result[key] = usage;
      }
    }
    if (result.codex && result.codexFiveHour) break;
  }
  return result;
}
