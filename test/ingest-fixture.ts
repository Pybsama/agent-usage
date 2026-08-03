// Shared ingest test support: one fixture tree, plus a normalized dump of
// everything a scan produced, readable off either sink family.
//
// One transcript tree that exercises EVERY scanner sink in a single scan:
// rows, cursors, agent links (both halves + a description), self-declared agent
// types (+ a completion instant), skill/MCP tags, and a harvested session title.
//
// Shared by the differential test (Map* sinks vs SQLite sinks over this tree)
// and the CLI test (`usage ingest` vs the serve path over this tree). It has to
// be ONE tree for both: the sessionMeta omission the factory closes was only
// visible when a path that writes titles and a path that does not read the same
// bytes, so a fixture that covers five of the six sinks would have proved
// nothing about the sixth.
//
// The main transcript is split HEAD / TAIL so the same tree can also be written
// half-way and then appended to. Every merge rule the two sink families share
// is first-write-wins or greatest-wins ACROSS writes, and inside a single scan
// `scanFile`'s own `seenSessions` / `seenAgentTypes` guards suppress the second
// write before any sink sees it — so the rules are only actually exercised when
// the two halves land in different scans. The split is chosen for that: the
// title and the first completion are in the HEAD, a second title-eligible prose
// line and a LATER completion are in the TAIL.
//
// Written to a temp dir rather than committed under test/fixtures/ because
// several existing suites assert on the exact contents of those trees.

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { UsageScanner } from "../src/scan";
import { AGENT_DESCRIPTION_MAX_CHARS, type SqliteStore } from "../src/store";
import { sanitizeOneLine } from "../src/heartbeat";

export const FIXTURE_CWD = "/Users/rune/source/private/torrent-manager";
export const FIXTURE_SESSION = "s_ingest";
/** `a` + 16 hex — the shape `AGENT_ID_RE` requires of a real subagent id. */
export const FIXTURE_AGENT_ID = "a0123456789abcdef";
export const FIXTURE_TITLE = "wire every ingest sink through one factory";
export const FIXTURE_AGENT_TYPE = "opus-finder";
/**
 * Deliberately MULTI-LINE and past `AGENT_DESCRIPTION_MAX_CHARS` (96 chars):
 * `SqliteStore.upsertLink` runs the description through `sanitizeOneLine`
 * while `MapLinkStore` stores it raw, and a short single-line description hides
 * that asymmetry behind two identical strings. See `dumpScanner`.
 */
export const FIXTURE_DESCRIPTION =
  "review:correctness\n  and every other angle that is worth a second pass over this particular diff";
/**
 * ...as the DB stores it: newline and run of spaces collapsed, then cut to 80
 * with the ellipsis. Spelled out as a literal rather than computed with
 * `sanitizeOneLine`, so the expectation is independent of the function under
 * test.
 */
export const FIXTURE_DESCRIPTION_STORED =
  "review:correctness and every other angle that is worth a second pass over this …";
/** Billable rows the whole tree yields: im_1, im_2, im_3, im_sub. */
export const FIXTURE_ROW_COUNT = 4;
/** The LATEST terminal instant for the agent — the TAIL's, not the HEAD's. */
export const FIXTURE_FINISHED_AT = "2026-07-04T09:07:00.000Z";

const line = (obj: object) => JSON.stringify(obj) + "\n";

const base = { cwd: FIXTURE_CWD, sessionId: FIXTURE_SESSION };

const MAIN_HEAD = [
  // 1. The prose line the title is harvested from. FIRST, so a later prose line
  //    can't win — which is what both sinks' insert-if-absent rule promises.
  line({
    ...base,
    type: "user",
    timestamp: "2026-07-04T09:00:00.000Z",
    message: { role: "user", content: FIXTURE_TITLE },
  }),
  // 2. A typed slash command: opens a skill span (and is NOT title material —
  //    it starts with `<`).
  line({
    ...base,
    type: "user",
    timestamp: "2026-07-04T09:00:05.000Z",
    message: { role: "user", content: "<command-name>/commit</command-name>" },
  }),
  // 3. A billable row inside the span that also calls an MCP tool: one row, one
  //    skill tag, one mcp tag.
  line({
    ...base,
    type: "assistant",
    timestamp: "2026-07-04T09:00:10.000Z",
    requestId: "rq_1",
    message: {
      id: "im_1",
      model: "claude-opus-4-8",
      content: [
        { type: "tool_use", id: "toolu_mcp", name: "mcp__github__search_issues", input: { q: "x" } },
      ],
      usage: { input_tokens: 100, output_tokens: 20 },
    },
  }),
  // 4. The launch half of an agent link — type, description, and (implicitly)
  //    the innermost open skill. No usage block, so no row.
  line({
    ...base,
    type: "assistant",
    timestamp: "2026-07-04T09:00:20.000Z",
    message: {
      id: "im_launch",
      model: "claude-opus-4-8",
      content: [
        {
          type: "tool_use",
          id: "toolu_ag",
          name: "Agent",
          input: {
            subagent_type: FIXTURE_AGENT_TYPE,
            description: FIXTURE_DESCRIPTION,
            prompt: "review",
          },
        },
      ],
    },
  }),
  // 5. The result half, async: carries the agent id and nothing else. Merging
  //    this into #4 without erasing its type/description is the invariant the
  //    differential test holds both link stores to.
  line({
    ...base,
    type: "user",
    timestamp: "2026-07-04T09:00:21.000Z",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_ag", content: "Async agent launched successfully." }],
    },
    toolUseResult: { agentId: FIXTURE_AGENT_ID, isAsync: true, status: "running" },
  }),
  // 6. A second row still inside the span.
  line({
    ...base,
    type: "assistant",
    timestamp: "2026-07-04T09:00:30.000Z",
    requestId: "rq_2",
    message: {
      id: "im_2",
      model: "claude-opus-4-8",
      usage: { input_tokens: 200, output_tokens: 40 },
    },
  }),
  // 7. The agent returning — a terminal status, so this is the `finishedAt`
  //    half of the agent_types merge. A tool_result user line is not a turn
  //    boundary, so the skill span survives it.
  line({
    ...base,
    type: "user",
    timestamp: "2026-07-04T09:05:00.000Z",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_ag", content: "done" }],
    },
    toolUseResult: { agentId: FIXTURE_AGENT_ID, agentType: FIXTURE_AGENT_TYPE, status: "completed" },
  }),
].join("");

// The appended half. Everything here is a SECOND observation of something the
// head already wrote, which is the point: read as one scan the scanner's own
// per-file guards swallow these, read as an append they reach the sinks and the
// merge rules decide.
const MAIN_TAIL = [
  // 8. A real typed turn: closes the span — and is itself title-eligible prose,
  //    so it is the second candidate the insert-if-absent rule must REJECT in
  //    favour of #1.
  line({
    ...base,
    type: "user",
    timestamp: "2026-07-04T09:06:00.000Z",
    message: { role: "user", content: "thanks" },
  }),
  // 9. A row AFTER the span — must carry no skill tag.
  line({
    ...base,
    type: "assistant",
    timestamp: "2026-07-04T09:06:10.000Z",
    requestId: "rq_3",
    message: {
      id: "im_3",
      model: "claude-opus-4-8",
      usage: { input_tokens: 50, output_tokens: 10 },
    },
  }),
  // 10. The agent returning a SECOND time (a notified agent can be resumed).
  //     Later than #7, so this is the instant both sides' greatest-wins finish
  //     rule must keep — SQLite's `MAX(...)`, the Map store's `>` compare.
  line({
    ...base,
    type: "user",
    timestamp: FIXTURE_FINISHED_AT,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_ag", content: "done again" }],
    },
    toolUseResult: { agentId: FIXTURE_AGENT_ID, agentType: FIXTURE_AGENT_TYPE, status: "completed" },
  }),
].join("");

// The subagent's own transcript: it states its type from its first assistant
// line, long before the parent writes the completion above.
const SUBAGENT = line({
  ...base,
  type: "assistant",
  timestamp: "2026-07-04T09:01:00.000Z",
  requestId: "rq_sub",
  attributionAgent: FIXTURE_AGENT_TYPE,
  agentId: FIXTURE_AGENT_ID,
  message: {
    id: "im_sub",
    model: "claude-haiku-4-5-20251001",
    usage: { input_tokens: 1000, output_tokens: 100 },
  },
});

/** Where the main transcript lands under a root written by the writers below. */
function mainTranscript(root: string): string {
  return join(
    root,
    "-Users-rune-source-private-torrent-manager",
    `${FIXTURE_SESSION}.jsonl`,
  );
}

/**
 * Write the tree under `dir` and return the ROOT to hand the scanner (i.e. the
 * `~/.claude/projects` equivalent). `head` writes only the first half of the
 * main transcript, to be completed later with `appendIngestFixtureTail`.
 */
export function writeIngestFixture(dir: string, head = false): string {
  const root = join(dir, "projects");
  const project = join(root, "-Users-rune-source-private-torrent-manager");
  const subagents = join(project, FIXTURE_SESSION, "subagents");
  mkdirSync(subagents, { recursive: true });
  writeFileSync(mainTranscript(root), head ? MAIN_HEAD : MAIN_HEAD + MAIN_TAIL);
  writeFileSync(join(subagents, `agent-${FIXTURE_AGENT_ID}.jsonl`), SUBAGENT);
  return root;
}

/**
 * Append the rest of the main transcript to a tree written with `head: true` —
 * a live session growing between two ingests, which is the only way the sinks'
 * merge rules are reached at all (see the header note on the split).
 */
export function appendIngestFixtureTail(root: string): void {
  appendFileSync(mainTranscript(root), MAIN_TAIL);
}

// --- Normalized dump -------------------------------------------------------

/**
 * Everything one scan produced, in a shape both sink families can be read into
 * and compared with `toEqual`. Sorted, `undefined` folded to `null`, and keyed
 * identically on both sides so a missing field shows up as a diff rather than
 * as two objects that merely disagree about optionality.
 *
 * ONE column is deliberately not dumped: `messages.local_date`, which the store
 * derives from the timestamp on write and which has no in-memory counterpart to
 * equal. `messages.host` IS dumped — callers scan with an explicit per-root
 * host so both sides carry the scanner's stamp rather than the store's default
 * (that column is the one the 2026-07-07 corruption hit).
 *
 * And ONE deliberate normalization runs on the in-memory side before comparing:
 * `agent_links.description` goes through `sanitizeOneLine` there, because the
 * SQLite side applies it inside `upsertLink` — see `dumpScanner`.
 */
export interface IngestDump {
  rows: Record<string, unknown>[];
  cursors: Record<string, unknown>[];
  links: Record<string, unknown>[];
  agentTypes: Record<string, unknown>[];
  tags: Record<string, unknown>[];
  sessionMeta: Record<string, unknown>[];
}

const nn = (v: unknown) => v ?? null;
const by =
  (...keys: string[]) =>
  (a: Record<string, unknown>, b: Record<string, unknown>) => {
    const k = (r: Record<string, unknown>) => keys.map((x) => String(r[x] ?? "")).join("\u0000");
    return k(a) < k(b) ? -1 : k(a) > k(b) ? 1 : 0;
  };

/** Read a scan back out of the SQLite sinks. */
export function dumpSqlite(store: SqliteStore): IngestDump {
  const all = (sql: string) => store.db.query(sql).all() as Record<string, unknown>[];
  return {
    rows: all(
      `SELECT message_id, request_id, timestamp, model, host, project, session_id, source_file,
              input, output, cache_read, cache_write_5m, cache_write_1h, agent_id
       FROM messages`,
    )
      .map((r) => ({
        messageId: r.message_id,
        requestId: nn(r.request_id),
        timestamp: r.timestamp,
        model: r.model,
        host: r.host,
        project: r.project,
        sessionId: nn(r.session_id),
        sourceFile: r.source_file,
        input: r.input,
        output: r.output,
        cacheRead: r.cache_read,
        cacheWrite5m: r.cache_write_5m,
        cacheWrite1h: r.cache_write_1h,
        agentId: nn(r.agent_id),
      }))
      .sort(by("messageId", "requestId")),
    cursors: all("SELECT file, offset, open_skills FROM cursors")
      .map((r) => ({
        file: r.file,
        offset: r.offset,
        // Stored as a JSON string here and as an array in the Map — normalized
        // to the array both ways round, absent folding to [].
        openSkills: r.open_skills ? JSON.parse(String(r.open_skills)) : [],
      }))
      .sort(by("file")),
    links: all("SELECT tool_use_id, agent_id, agent_type, skill, description FROM agent_links")
      .map((r) => ({
        toolUseId: r.tool_use_id,
        agentId: nn(r.agent_id),
        agentType: nn(r.agent_type),
        skill: nn(r.skill),
        description: nn(r.description),
      }))
      .sort(by("toolUseId")),
    agentTypes: all("SELECT agent_id, agent_type, finished_at FROM agent_types")
      .map((r) => ({
        agentId: r.agent_id,
        agentType: nn(r.agent_type),
        finishedAt: nn(r.finished_at),
      }))
      .sort(by("agentId")),
    tags: all("SELECT message_id, request_id, kind, name FROM message_tags")
      .map((r) => ({
        messageId: r.message_id,
        requestId: nn(r.request_id),
        kind: r.kind,
        name: r.name,
      }))
      .sort(by("messageId", "requestId", "kind", "name")),
    sessionMeta: all("SELECT session_id, title, created_at FROM session_meta")
      .map((r) => ({ sessionId: r.session_id, title: r.title, createdAt: r.created_at }))
      .sort(by("sessionId")),
  };
}

/** Read a scan back out of the scanner's own in-memory (default) sinks. */
export function dumpScanner(s: UsageScanner): IngestDump {
  return {
    rows: [...s.rows.values()]
      .map((r) => ({
        messageId: r.messageId,
        // The store writes `requestId ?? ""`, so the in-memory side has to be
        // read the same way or every request-less row would read as a diff.
        requestId: r.requestId ?? "",
        timestamp: r.timestamp,
        model: r.model,
        host: r.host,
        project: r.project,
        sessionId: nn(r.sessionId),
        sourceFile: r.sourceFile,
        input: r.input,
        output: r.output,
        cacheRead: r.cacheRead,
        cacheWrite5m: r.cacheWrite5m,
        cacheWrite1h: r.cacheWrite1h,
        agentId: nn(r.agentId),
      }))
      .sort(by("messageId", "requestId")),
    cursors: [...s.cursors.entries()]
      .map(([file, c]) => ({ file, offset: c.offset, openSkills: c.openSkills ?? [] }))
      .sort(by("file")),
    links: [...s.agentLinks.values()]
      .map((l) => ({
        toolUseId: l.toolUseId,
        agentId: nn(l.agentId),
        agentType: nn(l.agentType),
        skill: nn(l.skill),
        // THE ONE DELIBERATE NORMALIZATION on this side (see `IngestDump`,
        // where `local_date` is the one excluded column and `host` is compared):
        // `SqliteStore.upsertLink` caps and one-lines the description at the
        // write, `MapLinkStore` keeps the raw string. Applying it here rather
        // than dropping the column keeps the field compared — the fixture's
        // description is multi-line and over-length precisely so this is not a
        // no-op.
        description: nn(sanitizeOneLine(l.description, AGENT_DESCRIPTION_MAX_CHARS)),
      }))
      .sort(by("toolUseId")),
    agentTypes: [...s.agentTypes.values()]
      .map((a) => ({
        agentId: a.agentId,
        agentType: nn(a.agentType),
        finishedAt: nn(a.finishedAt),
      }))
      .sort(by("agentId")),
    tags: [...s.messageTags.values()]
      .map((t) => ({
        messageId: t.messageId,
        requestId: t.requestId ?? "",
        kind: t.kind,
        name: t.name,
      }))
      .sort(by("messageId", "requestId", "kind", "name")),
    sessionMeta: [...s.sessionMeta.values()]
      .map((m) => ({ sessionId: m.sessionId, title: m.title, createdAt: m.createdAt }))
      .sort(by("sessionId")),
  };
}
