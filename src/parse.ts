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
  /**
   * Subagent id this row belongs to (the `agent-<id>.jsonl` file / the line's
   * own `agentId` field), or null for main-session rows. Joined against
   * `AgentLink`s at query time to resolve the subagent type — late-arriving
   * links start resolving without any row rewrite.
   */
  agentId: string | null;
}

/**
 * One half of an `agentId -> subagent type` mapping, keyed by the Agent/Task
 * tool_use id. The launch side (the assistant's tool_use) carries the type;
 * the result side (the tool_result's `toolUseResult.agentId`) carries the
 * agent id. The two lines are merged on `toolUseId` by the link store.
 */
export interface AgentLink {
  toolUseId: string;
  /** From the tool_use `input.subagent_type` (launch side). */
  agentType?: string;
  /** From `toolUseResult.agentId` (result side). */
  agentId?: string;
}

/** Agent/Task launches with no explicit subagent_type run this agent type. */
export const DEFAULT_AGENT_TYPE = "general-purpose";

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

/** Parse one raw JSONL line to its entry object, or null when unparseable. */
export function parseEntry(line: string): unknown | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/**
 * Parse one JSONL line into a UsageRow, or null if it is not a billable usage
 * entry (no `message.usage`, or a `<synthetic>` model, or unparseable).
 */
export function parseLine(line: string, ctx: ParseContext): UsageRow | null {
  const obj = parseEntry(line);
  return obj ? rowFromEntry(obj, ctx) : null;
}

/** The subagent id encoded in a `…/subagents/agent-<id>.jsonl` path, if any. */
export function agentIdFromPath(file: string): string | null {
  const m = /\/subagents\/agent-([^/]+)\.jsonl$/.exec(file);
  return m ? m[1]! : null;
}

/**
 * `parseLine` on an already-parsed entry — the scanner parses each line's JSON
 * once and feeds the object to both this and `agentLinksFromEntry`.
 */
export function rowFromEntry(entry: unknown, ctx: ParseContext): UsageRow | null {
  const obj = entry as any;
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

  // Prefer the line's own agentId (also present in older inline-sidechain
  // transcripts); fall back to the subagents/agent-<id>.jsonl path.
  const agentId: string | null =
    typeof obj.agentId === "string" && obj.agentId
      ? obj.agentId
      : agentIdFromPath(ctx.sourceFile);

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
    agentId,
  };
}

/**
 * Extract the agent-link halves carried by one transcript entry:
 *
 * - An assistant message's Agent/Task `tool_use` blocks yield
 *   `{ toolUseId, agentType }` (from `input.subagent_type`, defaulting to
 *   general-purpose like the tool itself).
 * - A user tool-result line whose `toolUseResult.agentId` names the launched
 *   agent yields `{ toolUseId, agentId }` — Claude Code writes one tool_result
 *   per line, so the line's single tool_result block provides the join key.
 *
 * Merging the halves on `toolUseId` produces the `agentId -> agentType`
 * mapping that attributes subagent transcript files to their type.
 */
export function agentLinksFromEntry(entry: unknown): AgentLink[] {
  const obj = entry as any;
  const content = obj?.message?.content;
  if (!Array.isArray(content)) return [];

  const links: AgentLink[] = [];
  for (const block of content) {
    if (
      block?.type === "tool_use" &&
      (block.name === "Agent" || block.name === "Task") &&
      typeof block.id === "string" &&
      block.id
    ) {
      const st = block.input?.subagent_type;
      links.push({
        toolUseId: block.id,
        agentType: typeof st === "string" && st ? st : DEFAULT_AGENT_TYPE,
      });
    }
  }

  const agentId = obj?.toolUseResult?.agentId;
  if (typeof agentId === "string" && agentId) {
    const result = content.find(
      (b: any) => b?.type === "tool_result" && typeof b.tool_use_id === "string",
    );
    if (result) links.push({ toolUseId: result.tool_use_id, agentId });
  }
  return links;
}
