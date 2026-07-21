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
  /**
   * Skill turn the launch happened inside (launch side; the innermost open
   * span). Lets subagent rows inherit the skill that spawned them — most of a
   * skill like /code-review's cost is in its subagents, not the main turn.
   */
  skill?: string;
}

/**
 * A direct tag on one message row: the skill turn it was part of, or the MCP
 * server it called. Unlike agent types these are OVERLAPPING slices (a row
 * can carry several tags), so tag totals do not sum to the grand total.
 */
export interface MessageTag {
  messageId: string;
  requestId: string | null;
  kind: "skill" | "mcp";
  name: string;
}

/**
 * A human-readable session title harvested from a transcript's first prose
 * user line. `createdAt` is that line's timestamp. First-non-empty-prose wins,
 * enforced by the INSERT OR IGNORE in the session_meta store.
 */
export interface SessionMeta {
  sessionId: string;
  title: string;
  createdAt: string;
}

/** Agent/Task launches with no explicit subagent_type run this agent type. */
export const DEFAULT_AGENT_TYPE = "general-purpose";

/** Longest session title we keep (chars); longer prose is truncated. */
export const SESSION_TITLE_MAX = 120;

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

/** `<command-name>/foo</command-name>` markers in typed slash-command prompts. */
const COMMAND_NAME_RE = /<command-name>\/?([^<\s]+)<\/command-name>/g;

/**
 * Skill turns this entry OPENS: a `Skill` tool_use's `input.skill`, or the
 * `<command-name>` marker a typed slash command leaves in the user prompt.
 * A span stays open until the next real user turn (see `isUserTurnBoundary`);
 * the scanner tags every usage row inside it.
 */
export function skillInvocationsFromEntry(entry: unknown): string[] {
  const obj = entry as any;
  const content = obj?.message?.content;
  const names: string[] = [];

  if (Array.isArray(content)) {
    for (const block of content) {
      if (
        block?.type === "tool_use" &&
        block.name === "Skill" &&
        typeof block.input?.skill === "string" &&
        block.input.skill
      ) {
        names.push(block.input.skill);
      }
    }
  } else if (typeof content === "string" && content.includes("<command-name>")) {
    for (const m of content.matchAll(COMMAND_NAME_RE)) names.push(m[1]!);
  }
  return names;
}

/**
 * MCP servers this entry's own tool_use blocks call (`mcp__<server>__<tool>`).
 * Tags the calling message only — the request that carried the tool schemas
 * and produced the call.
 */
export function mcpServersFromEntry(entry: unknown): string[] {
  const content = (entry as any)?.message?.content;
  if (!Array.isArray(content)) return [];
  const servers = new Set<string>();
  for (const block of content) {
    if (block?.type === "tool_use" && typeof block.name === "string") {
      const m = /^mcp__(.+?)__/.exec(block.name);
      if (m) servers.add(m[1]!);
    }
  }
  return [...servers];
}

/**
 * The prose text of a REAL typed user line, whitespace-collapsed and length-
 * capped for use as a session title — or null when the entry is not such a
 * line. Skips: non-user entries, sidechain/meta lines (subagent + injected
 * system turns), tool-result turns (the model's own loop, not a typed prompt),
 * empty text, and XML-ish tool noise (`<command-name>…`, `<local-command-
 * stdout>…`, caveats). The scanner keeps the FIRST such line per session (the
 * session_meta store's INSERT OR IGNORE), so a later prose line never wins.
 */
export function firstUserTextFromEntry(entry: unknown): string | null {
  const obj = entry as any;
  if (obj?.type !== "user" || obj?.message?.role !== "user") return null;
  if (obj.isSidechain || obj.isMeta) return null;

  const content = obj.message.content;
  let text: string | null = null;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    // A tool-result turn is the model's tool loop, not a typed prompt.
    if (content.some((b: any) => b?.type === "tool_result")) return null;
    const block = content.find(
      (b: any) => b?.type === "text" && typeof b.text === "string",
    );
    text = block ? (block.text as string) : null;
  }
  if (text === null) return null;

  const collapsed = text.replace(/\s+/g, " ").trim();
  // XML-ish tool noise: slash-command markers, local-command stdout/caveats.
  if (!collapsed || collapsed.startsWith("<")) return null;
  // System pseudo-user lines injected when a turn is cancelled — "[Request
  // interrupted by user]" / "[... for tool use]". Bracket-wrapped, not a typed
  // prompt, so skip them and let the scan fall through to the next prose line.
  if (/^\[Request interrupted/.test(collapsed)) return null;
  return collapsed.length > SESSION_TITLE_MAX
    ? collapsed.slice(0, SESSION_TITLE_MAX - 1) + "…"
    : collapsed;
}

/**
 * Whether this entry is a REAL user turn (typed prompt / queued message), the
 * boundary that closes open skill spans. Tool-result user lines are the
 * model's own tool loop, not a new turn, and never close a span.
 */
export function isUserTurnBoundary(entry: unknown): boolean {
  const obj = entry as any;
  if (obj?.type !== "user" || obj?.message?.role !== "user") return false;
  const content = obj.message.content;
  if (typeof content === "string") return true;
  if (!Array.isArray(content)) return false;
  return !content.some((b: any) => b?.type === "tool_result");
}
