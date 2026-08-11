/** Durable, prompt-free facts extracted from one Codex rollout JSONL file. */
export interface CodexSessionRecord {
  sessionId: string;
  sourceFile: string;
  timestamp: string;
  cwd: string;
  gitBranch: string | null;
  gitCommit: string | null;
  gitRepository: string | null;
  modelProvider: string;
  contextWindow: number | null;
  parentThreadId: string | null;
  depth: number | null;
  agentPath: string | null;
  agentNickname: string | null;
}

export type CodexTurnStatus = "in_progress" | "completed" | "aborted";

/**
 * One turn's contribution inside one monotonic counter epoch. The native
 * counters are deliberately kept as separate facts: cached input is a subset
 * of input, and reasoning output is a subset of output in observed rollouts.
 */
export interface CodexTurnRecord {
  sessionId: string;
  turnId: string;
  epoch: number;
  timestamp: string;
  startedAt: string | null;
  completedAt: string | null;
  status: CodexTurnStatus;
  cwd: string;
  model: string;
  modelProvider: string;
  contextWindow: number | null;
  reasoningEffort: string | null;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
}

export interface CodexRolloutRecord {
  session: CodexSessionRecord;
  turns: CodexTurnRecord[];
  /**
   * Tokens the rollout reported that belong to no turn — a `token_count`
   * arriving while no turn is open. They advance the cumulative baseline (so
   * they are never charged to the NEXT turn) but appear in no `codex_turns`
   * row, which means the per-turn sum can be less than the file's own final
   * cumulative. Zero on every rollout in the current corpus, because Codex
   * emits the final snapshot before `task_complete`; counted rather than
   * assumed, so that if the ordering ever changes the shortfall is visible
   * instead of silent.
   */
  orphan: NativeTokenUsage;
}

/** The five native counters, as Codex reports them. */
export interface NativeTokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}
