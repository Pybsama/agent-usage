// Codex-native rollout ingest for ~/.codex/sessions/**/*.jsonl.
//
// Rollout token_count entries are cumulative snapshots, not billable events.
// This adapter therefore derives component-wise deltas and attributes them to
// the active payload.turn_id established by task_started. Repeated snapshots
// contribute nothing. A decrease in any component opens a new session-level
// epoch. On that transition only the decreased components restart from zero;
// the others still contribute their ordinary non-negative delta.

import { existsSync, readFileSync, readdirSync, statSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { jsonlEntryTest } from "./walk";
import type { SqliteStore } from "./store";
import type {
  CodexRolloutRecord,
  CodexSessionRecord,
  CodexTurnRecord,
  CodexTurnStatus,
} from "./codex-types";

interface NativeUsage {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

interface TurnState {
  turnId: string;
  timestamp: string;
  startedAt: string | null;
  completedAt: string | null;
  status: CodexTurnStatus;
  cwd: string;
  model: string;
  modelProvider: string;
  contextWindow: number | null;
  reasoningEffort: string | null;
}

const ZERO_USAGE: NativeUsage = {
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteInputTokens: 0,
  outputTokens: 0,
  reasoningOutputTokens: 0,
};

const COMPONENTS = [
  "inputTokens",
  "cachedInputTokens",
  "cacheWriteInputTokens",
  "outputTokens",
  "reasoningOutputTokens",
] as const;

function text(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}

function count(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0
    ? Math.floor(v)
    : null;
}

function instant(v: unknown): string | null {
  if (typeof v === "string" && !Number.isNaN(Date.parse(v))) return v;
  if (typeof v === "number" && Number.isFinite(v)) {
    // Lifecycle timestamps are observed as Unix seconds; *_ms variants are ms.
    const ms = v < 10_000_000_000 ? v * 1000 : v;
    return new Date(ms).toISOString();
  }
  return null;
}

function nativeUsage(v: unknown): NativeUsage | null {
  const o = v as any;
  const inputTokens = count(o?.input_tokens);
  const cachedInputTokens = count(o?.cached_input_tokens);
  const cacheWriteInputTokens = count(o?.cache_write_input_tokens);
  const outputTokens = count(o?.output_tokens);
  const reasoningOutputTokens = count(o?.reasoning_output_tokens);
  if (
    inputTokens === null ||
    cachedInputTokens === null ||
    cacheWriteInputTokens === null ||
    outputTokens === null ||
    reasoningOutputTokens === null
  ) {
    return null;
  }
  return {
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    outputTokens,
    reasoningOutputTokens,
  };
}

function addUsage(a: NativeUsage, b: NativeUsage): NativeUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    cacheWriteInputTokens: a.cacheWriteInputTokens + b.cacheWriteInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    reasoningOutputTokens: a.reasoningOutputTokens + b.reasoningOutputTokens,
  };
}

function usageDelta(next: NativeUsage, previous: NativeUsage): NativeUsage {
  const componentDelta = (current: number, prior: number) =>
    current < prior ? current : current - prior;
  return {
    inputTokens: componentDelta(next.inputTokens, previous.inputTokens),
    cachedInputTokens: componentDelta(next.cachedInputTokens, previous.cachedInputTokens),
    cacheWriteInputTokens: componentDelta(
      next.cacheWriteInputTokens,
      previous.cacheWriteInputTokens,
    ),
    outputTokens: componentDelta(next.outputTokens, previous.outputTokens),
    reasoningOutputTokens: componentDelta(
      next.reasoningOutputTokens,
      previous.reasoningOutputTokens,
    ),
  };
}

function isZero(u: NativeUsage): boolean {
  return COMPONENTS.every((k) => u[k] === 0);
}

function projectCwd(v: unknown, fallback: string): string {
  return text(v) ?? fallback;
}

/** Parse one rollout without retaining any prompt, response, or reasoning text. */
export function parseCodexRollout(content: string, sourceFile: string): CodexRolloutRecord | null {
  const entries: any[] = [];
  for (const raw of content.split("\n")) {
    if (!raw.trim()) continue;
    try {
      entries.push(JSON.parse(raw));
    } catch {
      // In-progress rollouts often end in a partial JSON object. It is ignored
      // now and re-read after the file grows; no state is advanced past it.
      // Keep its slot so explicit subagent history ordinals still address the
      // original JSONL record positions.
      entries.push(null);
    }
  }

  // The first session_meta owns the rollout. Observed subagent rollouts can
  // later embed a second (parent/CLI) session_meta; changing identity there
  // would attach the file's earlier native ancestry to the wrong thread.
  const metaEntry = entries.find(
    (e) => e?.type === "session_meta" && text(e?.payload?.id),
  );
  if (!metaEntry) return null;
  const p = metaEntry.payload as any;
  const sessionId = text(p.id)!;
  const spawn = p.source?.subagent?.thread_spawn;
  const historyStartOrdinal = spawn ? count(p.subagent_history_start_ordinal) : null;
  const sessionCwd = projectCwd(p.cwd, "(unknown)");
  const sessionTimestamp = text(p.timestamp) ?? text(metaEntry.timestamp) ?? "";
  const modelProvider = text(p.model_provider) ?? "unknown";

  const session: CodexSessionRecord = {
    sessionId,
    sourceFile,
    timestamp: sessionTimestamp,
    cwd: sessionCwd,
    gitBranch: text(p.git?.branch),
    gitCommit: text(p.git?.commit_hash),
    gitRepository: text(p.git?.repository_url),
    modelProvider,
    contextWindow: count(p.context_window?.tokens ?? p.context_window),
    // Both spellings are explicit native metadata. The direct fields are the
    // compatibility shape; the structured source is the current shape.
    parentThreadId: text(p.parent_thread_id) ?? text(spawn?.parent_thread_id),
    depth: count(spawn?.depth),
    agentPath: text(p.agent_path) ?? text(spawn?.agent_path),
    agentNickname: text(p.agent_nickname) ?? text(spawn?.agent_nickname),
  };

  const turns = new Map<string, TurnState>();
  const usage = new Map<string, { tokens: NativeUsage; timestamp: string }>();
  let activeTurnId: string | null = null;
  let previous = ZERO_USAGE;
  let epoch = 0;
  // Tokens observed but attributable to no turn — see the accumulation site.
  let orphan = ZERO_USAGE;

  const turn = (turnId: string, at: string): TurnState => {
    let t = turns.get(turnId);
    if (!t) {
      t = {
        turnId,
        timestamp: at,
        startedAt: null,
        completedAt: null,
        status: "in_progress",
        cwd: session.cwd,
        model: "unknown",
        modelProvider: session.modelProvider,
        contextWindow: session.contextWindow,
        reasoningEffort: null,
      };
      turns.set(turnId, t);
    }
    return t;
  };

  for (let ordinal = 0; ordinal < entries.length; ordinal++) {
    const entry = entries[ordinal];
    // A subagent rollout can embed the parent's prior CLI history after the
    // child session_meta. The explicit ordinal is the ownership boundary: do
    // not create lifecycle rows or advance accounting baselines from parent
    // history. Rollouts without it retain the ordinary whole-file behavior.
    if (historyStartOrdinal !== null && ordinal < historyStartOrdinal) continue;
    const at = text(entry?.timestamp) ?? session.timestamp;
    if (entry?.type === "turn_context") {
      const c = entry.payload as any;
      const turnId = text(c?.turn_id);
      if (!turnId) continue;
      const t = turn(turnId, at);
      t.cwd = projectCwd(c.cwd, t.cwd);
      t.model = text(c.model) ?? t.model;
      t.contextWindow = count(c.model_context_window) ?? t.contextWindow;
      t.reasoningEffort = text(c.effort) ?? t.reasoningEffort;
      continue;
    }
    if (entry?.type !== "event_msg") continue;
    const event = entry.payload as any;
    const kind = text(event?.type);
    const eventTurnId = text(event?.turn_id);
    if (kind === "task_started" && eventTurnId) {
      const t = turn(eventTurnId, at);
      t.startedAt = instant(event.started_at) ?? at;
      t.contextWindow = count(event.model_context_window) ?? t.contextWindow;
      t.status = "in_progress";
      activeTurnId = eventTurnId;
      continue;
    }
    if ((kind === "task_complete" || kind === "turn_aborted") && eventTurnId) {
      const t = turn(eventTurnId, at);
      t.completedAt = instant(event.completed_at) ?? at;
      t.status = kind === "task_complete" ? "completed" : "aborted";
      if (activeTurnId === eventTurnId) activeTurnId = null;
      continue;
    }
    if (kind !== "token_count") continue;
    const next = nativeUsage(event?.info?.total_token_usage);
    if (!next) continue;

    if (COMPONENTS.some((k) => next[k] < previous[k])) {
      epoch++;
    }
    const delta = usageDelta(next, previous);
    previous = next;
    // Even an unassociated snapshot advances the baseline: otherwise its
    // tokens would be charged to the next task_started turn. It remains absent
    // from per-turn accounting because there is no explicit turn_id to own it.
    // Tokens that advanced the baseline but belong to no turn. Today this set
    // is empty on every rollout in the corpus — Codex emits the final snapshot
    // BEFORE `task_complete` — but the ordering is Codex's to change, and if it
    // flips, per-turn totals under-report with nothing to say so. Counting them
    // is what lets a caller tell "this session cost 500" from "this session
    // cost 500 that we could attribute, plus 400 we could not".
    if (!isZero(delta) && !activeTurnId) orphan = addUsage(orphan, delta);
    if (!activeTurnId || isZero(delta)) continue;
    const key = `${activeTurnId}\u0000${epoch}`;
    usage.set(key, {
      tokens: addUsage(usage.get(key)?.tokens ?? ZERO_USAGE, delta),
      timestamp: at,
    });
  }

  const records: CodexTurnRecord[] = [];
  const emittedTurns = new Set<string>();
  for (const [key, accepted] of usage) {
    const [turnId, epochText] = key.split("\u0000");
    const t = turns.get(turnId!);
    if (!t) continue;
    const u = accepted.tokens;
    emittedTurns.add(turnId!);
    records.push({
      sessionId,
      turnId: turnId!,
      epoch: Number(epochText),
      timestamp: accepted.timestamp,
      startedAt: t.startedAt,
      completedAt: t.completedAt,
      status: t.status,
      cwd: t.cwd,
      model: t.model,
      modelProvider: t.modelProvider,
      contextWindow: t.contextWindow,
      reasoningEffort: t.reasoningEffort,
      inputTokens: u.inputTokens,
      cachedInputTokens: u.cachedInputTokens,
      cacheWriteInputTokens: u.cacheWriteInputTokens,
      outputTokens: u.outputTokens,
      reasoningOutputTokens: u.reasoningOutputTokens,
      totalTokens: u.inputTokens + u.outputTokens,
    });
  }
  // Lifecycle is durable even when a turn has no safe token snapshot (or only
  // repeats the prior cumulative value). A zero accounting row says exactly
  // that; it is not projected into messages by the store.
  for (const t of turns.values()) {
    if (emittedTurns.has(t.turnId)) continue;
    records.push({
      sessionId,
      turnId: t.turnId,
      epoch: 0,
      timestamp: t.timestamp,
      startedAt: t.startedAt,
      completedAt: t.completedAt,
      status: t.status,
      cwd: t.cwd,
      model: t.model,
      modelProvider: t.modelProvider,
      contextWindow: t.contextWindow,
      reasoningEffort: t.reasoningEffort,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0,
    });
  }
  records.sort((a, b) => a.epoch - b.epoch || a.turnId.localeCompare(b.turnId));
  return { session, turns: records, orphan };
}

/**
 * Every `*.jsonl` path under `root`, sorted. The entry predicate is built once
 * per walk — that build is where the root's realpath is taken — and threaded
 * down the recursion; see `walk.ts`.
 */
function walkJsonl(root: string): string[] {
  // Sorted ONCE, at the top: the old spelling sorted at every level too, which
  // this outermost sort of the complete list makes redundant rather than
  // different.
  return walkFrom(root, jsonlEntryTest(root)).sort();
}

function walkFrom(dir: string, isEntry: (entry: Dirent, fullPath: string) => boolean): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkFrom(path, isEntry));
    else if (isEntry(entry, path)) files.push(path);
  }
  return files;
}

/**
 * Whether two paths name the SAME file on disk, by device + inode rather than
 * by string.
 *
 * String equality is not path identity: this volume is case-insensitive, `/tmp`
 * is a symlink to `/private/tmp`, `~` can be reached through a symlinked home,
 * and `absolutizeConfig` exists in this repo precisely because roots get
 * respelled. Under a string compare, one rollout reached through two spellings
 * of its root reads as a rival to ITSELF — which took the whole Codex ingest
 * permanently offline, a failure far easier to reach than the two-files-one-id
 * case the conflict check is for.
 *
 * False when either path is gone: the caller has already established that the
 * incumbent exists, and "gone" is the relocation case, not a conflict.
 */
function isSameFile(a: string, b: string): boolean {
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}

/**
 * Files already reported as claiming a session another live file owns.
 *
 * MODULE level, not an instance field: `runIngest` builds a fresh scanner on
 * every serve tick, so an instance-scoped throttle resets each minute — 1,440
 * identical lines a day per conflicting file, into the same log the ingest
 * logger was written to stop flooding.
 */
const conflictsSeen = new Set<string>();

/** Incremental filesystem adapter; each changed Codex file is derived afresh. */
export class CodexRolloutScanner {
  /**
   * Running total of input+output tokens this scanner saw that belonged to no
   * turn (see `CodexRolloutRecord.orphan`). Zero on the current corpus; a
   * caller that wants to state "these totals are complete" can check it rather
   * than assume it.
   */
  orphanTokens = 0;

  constructor(private readonly store: SqliteStore) {}

  scan(root: string): void {
    for (const file of walkJsonl(root)) this.scanFile(file);
  }

  private scanFile(file: string): void {
    let stat;
    try {
      stat = statSync(file);
    } catch {
      return;
    }
    const prev = this.store.get(file);
    if (prev && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs) return;

    let content: string;
    try {
      content = readFileSync(file, "utf8");
    } catch {
      return;
    }
    const rollout = parseCodexRollout(content, file);
    if (rollout) {
      // Two rollouts must never claim one session id: the stale-turn prune is
      // scoped by `session_id`, so the second file to be scanned would delete
      // the first one's turns, the first would delete the second's on its next
      // change, and each one's cursor is written immediately afterwards — so a
      // rescan does not restore them. An OWNERSHIP CHANGE is only legitimate
      // when the previous owner is gone (a rollout that moved on disk, which
      // the suite covers); while both files exist it is a conflict, and the
      // honest answer is to leave the incumbent alone and say so rather than
      // to let the two silently consume each other. Returning WITHOUT setting
      // the cursor is deliberate: if the conflict resolves, the next scan
      // picks this file up instead of skipping it as unchanged forever.
      const owner = this.store.codexSessionSourceFile(rollout.session.sessionId);
      if (owner !== null && existsSync(owner) && !isSameFile(owner, file)) {
        if (!conflictsSeen.has(file)) {
          conflictsSeen.add(file);
          console.warn(
            `[codex] ${file} claims session ${rollout.session.sessionId}, which ` +
              `${owner} already owns and still exists — skipping this rollout. ` +
              `Its turns are NOT counted. Remove or rename one of the two files.`,
          );
        }
        return;
      }
      this.store.syncCodexRollout(rollout);
      // Never seen on the current corpus. If it ever fires, the per-turn totals
      // this ingest produces are LOWER than the rollout's own cumulative by
      // exactly this much, and that is worth a line rather than a silence.
      if (!isZero(rollout.orphan)) {
        this.orphanTokens += rollout.orphan.inputTokens + rollout.orphan.outputTokens;
        console.warn(
          `[codex] ${file}: ${rollout.orphan.inputTokens} input + ` +
            `${rollout.orphan.outputTokens} output tokens belong to no turn ` +
            `(a token_count arrived with no turn open); per-turn totals for ` +
            `this session are short by that much.`,
        );
      }
    }

    const lastNewline = content.lastIndexOf("\n");
    this.store.set(file, {
      offset: lastNewline < 0 ? 0 : Buffer.byteLength(content.slice(0, lastNewline + 1)),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    });
  }
}
