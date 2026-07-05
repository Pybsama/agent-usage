// Per-line JSONL parsing: turn a raw transcript line into a normalized usage
// row, or null when the line carries no billable usage.

import { normalizeProject, type IsProjectRoot } from "./project";

/** A single de-duplicated usage record — the per-message row of PLAN.md B2. */
export interface UsageRow {
  /** Dedup key: `${messageId} ${requestId ?? ""}`. Latest occurrence wins. */
  dedupKey: string;
  messageId: string;
  requestId: string | null;
  timestamp: string;
  model: string;
  /** Normalized project root (from `cwd`), or the fallback below when absent. */
  project: string;
  /**
   * Host label this row is attributed to (which machine's transcript tree it
   * came from). Undefined when the scanner didn't set a per-root host — the
   * SQLite store then falls back to its own default host. See PLAN.md B3.
   */
  host?: string;
  sessionId: string | null;
  sourceFile: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

// The synthetic model marks entries with no real inference (e.g. injected
// errors); PLAN.md B1 says skip them.
const SYNTHETIC_MODEL = "<synthetic>";

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export interface ParseContext {
  sourceFile: string;
  isProjectRoot: IsProjectRoot;
  /**
   * Project to attribute to when an entry has no `cwd` (subagent files inherit
   * from their parent session, and a missing cwd falls back to the dir name).
   */
  fallbackProject: string;
  /** Host label to stamp on every row from this root (PLAN.md B3). */
  host?: string;
}

/**
 * Parse one JSONL line into a UsageRow, or null if it is not a billable usage
 * entry (no `message.usage`, or a `<synthetic>` model, or unparseable).
 */
export function parseLine(line: string, ctx: ParseContext): UsageRow | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  let obj: any;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }

  const message = obj?.message;
  const usage = message?.usage;
  if (!message || !usage || typeof usage !== "object") return null;

  const model: string = message.model ?? "";
  if (!model || model === SYNTHETIC_MODEL) return null;

  const messageId: string = message.id ?? "";
  // Without a message id there is nothing to dedup on; skip rather than
  // risk double counting. (Real usage entries always carry message.id.)
  if (!messageId) return null;

  const requestId: string | null =
    typeof obj.requestId === "string" && obj.requestId ? obj.requestId : null;

  // Split cache-creation tokens into 5m / 1h buckets (priced differently). Fall
  // back to treating all cache-creation as 5m when the sub-object is absent.
  const cacheCreation = usage.cache_creation;
  let cacheWrite5m = 0;
  let cacheWrite1h = 0;
  if (cacheCreation && typeof cacheCreation === "object") {
    cacheWrite5m = num(cacheCreation.ephemeral_5m_input_tokens);
    cacheWrite1h = num(cacheCreation.ephemeral_1h_input_tokens);
  } else {
    cacheWrite5m = num(usage.cache_creation_input_tokens);
  }

  const cwd: string | undefined =
    typeof obj.cwd === "string" && obj.cwd ? obj.cwd : undefined;
  const project = cwd
    ? normalizeProject(cwd, ctx.isProjectRoot)
    : ctx.fallbackProject;

  return {
    dedupKey: `${messageId} ${requestId ?? ""}`,
    messageId,
    requestId,
    timestamp: typeof obj.timestamp === "string" ? obj.timestamp : "",
    model,
    project,
    host: ctx.host,
    sessionId: typeof obj.sessionId === "string" ? obj.sessionId : null,
    sourceFile: ctx.sourceFile,
    input: num(usage.input_tokens),
    output: num(usage.output_tokens),
    cacheRead: num(usage.cache_read_input_tokens),
    cacheWrite5m,
    cacheWrite1h,
  };
}
