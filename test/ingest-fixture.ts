// Shared ingest test support: one fixture tree, plus a normalized dump of
// everything a scan produced, readable off either sink family.
//
// One transcript tree that exercises EVERY scanner sink in a single scan:
// rows, cursors, agent links (both halves + a description), self-declared agent
// types (+ a completion instant), skill/MCP tags, a harvested session title,
// searchable text (typed prompt, model prose, tool paths), shipping-pipeline
// marker events (both merge halves, a composed squash subject, three gate kinds,
// a reviewer launch — beside an `Edit` block full of marker text that must yield
// nothing) and one reviewer verdict from the subagent's own transcript.
//
// Shared by the differential test (Map* sinks vs SQLite sinks over this tree)
// and the CLI test (`usage ingest` vs the serve path over this tree). It has to
// be ONE tree for both: the sessionMeta omission the factory closes was only
// visible when a path that writes titles and a path that does not read the same
// bytes, so a fixture that covers eight of the nine sinks would have proved
// nothing about the ninth.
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

/**
 * The model prose on the HEAD's first billable line — the `kind: 'assistant'`
 * text row. The same line also carries a `Read` and a `Bash` tool_use, so it is
 * the one entry that yields TWO text rows (prose and paths), which is why the
 * text sink is keyed on (uuid, kind) rather than uuid.
 */
export const FIXTURE_ASSISTANT_TEXT = "Reading the store, then committing.";
/** ...and the two tool inputs that line's `paths` row is built from. */
export const FIXTURE_READ_PATH = "/Users/rune/source/private/claude-usage/src/store.ts";
export const FIXTURE_BASH_COMMAND = "git status --short";
/**
 * The `paths` row as STORED: `/`, `.`, `-` and `_` pre-split to spaces and runs
 * collapsed. A literal, not computed with the function under test.
 */
export const FIXTURE_PATHS_TEXT =
  "Users rune source private claude usage src store ts git status short";
/**
 * The uuid the TAIL REPLAYS from the HEAD, carrying different text — a resumed
 * session re-writing an earlier turn. The text sink must keep the HEAD's, which
 * is only actually decided when the two land in different scans.
 */
export const FIXTURE_REPLAYED_UUID = "u-title";
/** The text that replay carries and the first-seen rule must REJECT. */
export const FIXTURE_REPLAYED_TEXT = "wire every ingest sink through one factory (resumed)";

const line = (obj: object) => JSON.stringify(obj) + "\n";

const base = { cwd: FIXTURE_CWD, sessionId: FIXTURE_SESSION };

const MAIN_HEAD = [
  // 1. The prose line the title is harvested from. FIRST, so a later prose line
  //    can't win — which is what both sinks' insert-if-absent rule promises.
  //    Also the tree's `kind: 'user'` text row, and the uuid the TAIL replays.
  line({
    ...base,
    uuid: FIXTURE_REPLAYED_UUID,
    type: "user",
    timestamp: "2026-07-04T09:00:00.000Z",
    message: { role: "user", content: FIXTURE_TITLE },
  }),
  // 2. A typed slash command: opens a skill span (and is NOT title material —
  //    it starts with `<`). It IS a text row though: the prompt path keeps
  //    typed commands, which is the one place the title and prompt extractors
  //    disagree.
  line({
    ...base,
    uuid: "u-commit",
    type: "user",
    timestamp: "2026-07-04T09:00:05.000Z",
    message: { role: "user", content: "<command-name>/commit</command-name>" },
  }),
  // 3. A billable row inside the span that also calls an MCP tool: one row, one
  //    skill tag, one mcp tag. It ALSO carries prose and two path-bearing tool
  //    calls, so it is the entry that yields both an `assistant` and a `paths`
  //    text row — the reason that sink is keyed on (uuid, kind).
  line({
    ...base,
    uuid: "u-asst",
    type: "assistant",
    timestamp: "2026-07-04T09:00:10.000Z",
    requestId: "rq_1",
    message: {
      id: "im_1",
      role: "assistant",
      model: "claude-opus-4-8",
      content: [
        { type: "text", text: FIXTURE_ASSISTANT_TEXT },
        { type: "tool_use", id: "toolu_mcp", name: "mcp__github__search_issues", input: { q: "x" } },
        { type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: FIXTURE_READ_PATH } },
        { type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: FIXTURE_BASH_COMMAND } },
      ],
      usage: { input_tokens: 100, output_tokens: 20 },
    },
  }),
  // 4. The launch half of an agent link — type, description, and (implicitly)
  //    the innermost open skill. No usage block, so no row. `Agent` is NOT one
  //    of the tools the paths extractor reads, so no text row either.
  line({
    ...base,
    uuid: "u-launch",
    type: "assistant",
    timestamp: "2026-07-04T09:00:20.000Z",
    message: {
      id: "im_launch",
      // Spelled out because the pipeline extractor gates on it (as the two prose
      // extractors already do): a `role`-less assistant entry is not the model
      // speaking as far as those are concerned, and real transcripts always
      // carry it.
      role: "assistant",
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
  //    differential test holds both link stores to. A tool_result user line is
  //    not a typed turn, so it yields no text row.
  line({
    ...base,
    uuid: "u-async",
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
    uuid: "u-im2",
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
    uuid: "u-done1",
    type: "user",
    timestamp: "2026-07-04T09:05:00.000Z",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_ag", content: "done" }],
    },
    toolUseResult: { agentId: FIXTURE_AGENT_ID, agentType: FIXTURE_AGENT_TYPE, status: "completed" },
  }),
  // 7b. THE MERGE TURN, and the whole of the pipeline sink's block-level rule in
  //     one entry: gate prose, an `Edit` whose payload is full of marker text
  //     that must yield NOTHING, and a `gh pr merge` beside it that must be
  //     kept. No usage block, so no row — the pipeline sinks are independent of
  //     billability like every other extractor here.
  line({
    ...base,
    uuid: "u-merge",
    type: "assistant",
    timestamp: "2026-07-04T09:05:30.000Z",
    message: {
      id: "im_merge",
      role: "assistant",
      content: [
        {
          type: "text",
          text:
            "- **Review floor:** reviewed by the code-reviewer agent, empirical pass done.\n" +
            "- **Split check: 1 PR this session / ~2h** — continuing, no split needed.\n" +
            "CI paused — review is the only gate.",
        },
        {
          type: "tool_use",
          id: "toolu_edit",
          name: "Edit",
          input: {
            file_path: "/Users/rune/source/private/mimir/log.md",
            old_string: "Review floor: not stated",
            new_string: "Review floor: stated",
          },
        },
        {
          type: "tool_use",
          id: "toolu_merge",
          name: "Bash",
          input: {
            command:
              'gh pr merge 42 --squash --subject "Wire every ingest sink through one factory (#42)"',
          },
        },
      ],
    },
  }),
  // 7c. ...and its result half, a DIFFERENT entry, joined on tool_use_id — never
  //     on time proximity. Not a turn boundary, so the skill span survives.
  line({
    ...base,
    uuid: "u-mergeok",
    type: "user",
    timestamp: "2026-07-04T09:05:40.000Z",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_merge",
          content: "c0ffee1 Wire every ingest sink through one factory (#42)",
        },
      ],
    },
    toolUseResult: { stdout: "c0ffee1 …", stderr: "", interrupted: false },
  }),
].join("");

/**
 * The closing gate line #9b states, and #9c re-offers with different text under
 * the same event key. Named because both the write and the replay assertion
 * have to mean the same string.
 */
export const FIXTURE_CLOSING_GATE_QUOTE = "**Closing gate:** both PRs landed.";

// The appended half. Everything here is a SECOND observation of something the
// head already wrote, which is the point: read as one scan the scanner's own
// per-file guards swallow these, read as an append they reach the sinks and the
// merge rules decide.
const MAIN_TAIL = [
  // 8. A real typed turn: closes the span — and is itself title-eligible prose,
  //    so it is the second candidate the insert-if-absent rule must REJECT in
  //    favour of #1. (It is a text row of its own: unlike the title, every
  //    typed turn is searchable, not just the first.)
  line({
    ...base,
    uuid: "u-thanks",
    type: "user",
    timestamp: "2026-07-04T09:06:00.000Z",
    message: { role: "user", content: "thanks" },
  }),
  // 8b. The SAME uuid as #1 carrying different text — a resumed/forked session
  //     replaying an earlier turn into a later file. First-seen wins, so both
  //     text sinks must keep #1's text and ignore this. Only decided when the
  //     two land in different scans, which is what the head/tail split is for.
  line({
    ...base,
    uuid: FIXTURE_REPLAYED_UUID,
    type: "user",
    timestamp: "2026-07-04T09:06:05.000Z",
    message: { role: "user", content: FIXTURE_REPLAYED_TEXT },
  }),
  // 8c. A SIDECHAIN assistant line with prose and a path-bearing tool call, in a
  //     file the file-level subagent rule allows. Nothing may come of it: the
  //     flag drop inside the extractors is the second of the two exclusion
  //     rules, and this is the only place it is under test on its own. No usage
  //     block, so no row either.
  line({
    ...base,
    uuid: "u-sidechain",
    type: "assistant",
    isSidechain: true,
    timestamp: "2026-07-04T09:06:06.000Z",
    message: {
      id: "im_sidechain",
      role: "assistant",
      model: "claude-opus-4-8",
      content: [
        { type: "text", text: "sidechain prose that must never be searchable" },
        { type: "tool_use", id: "toolu_side", name: "Read", input: { file_path: "/never/indexed.ts" } },
      ],
    },
  }),
  // 9. A row AFTER the span — must carry no skill tag.
  line({
    ...base,
    uuid: "u-im3",
    type: "assistant",
    timestamp: "2026-07-04T09:06:10.000Z",
    requestId: "rq_3",
    message: {
      id: "im_3",
      model: "claude-opus-4-8",
      usage: { input_tokens: 50, output_tokens: 10 },
    },
  }),
  // 9b. The closing summary: TWO review-floor lines (one per landed PR) plus a
  //     closing gate, and a pbcopy heredoc carrying a squash SUBJECT. The two
  //     same-kind prose markers are the reason `seq` is in the event key — they
  //     must land as two rows, not one. The pbcopy is `squash-composed`: the
  //     subject shape plus the heredoc, no skill span required (see
  //     `pipeline-markers.ts` for why the span rule was measured inoperable).
  line({
    ...base,
    uuid: "u-closing",
    type: "assistant",
    timestamp: "2026-07-04T09:06:20.000Z",
    message: {
      id: "im_closing",
      role: "assistant",
      content: [
        {
          type: "text",
          text:
            FIXTURE_CLOSING_GATE_QUOTE +
            "\n- **Review floor:** PR 42 — code-reviewer, empirical pass.\n" +
            "- **Review floor:** PR 43 — three opus-finders, empirical pass.",
        },
        {
          type: "tool_use",
          id: "toolu_pbcopy",
          name: "Bash",
          input: {
            command:
              "pbcopy <<'EOF'\nHold the fixture tree to nine sinks (#43)\n\nBody prose that is not a subject.\nEOF",
          },
        },
      ],
    },
  }),
  // 9c. The SAME (uuid, kind, tool_use_id, seq) as #9b's first prose line,
  //     carrying DIFFERENT text — a resumed session replaying an earlier turn,
  //     the same thing #8b does to the text sink. Nothing about the pipeline
  //     sink's key is under test without it: both sides collapse this to one
  //     row either way, and only the QUOTE says which of the two writes won.
  //     `pipeline_event` is insert-if-absent on both sides, so #9b's text must
  //     survive; flip either side to last-wins and this is the assertion that
  //     goes red.
  line({
    ...base,
    uuid: "u-closing",
    type: "assistant",
    timestamp: "2026-07-04T09:06:25.000Z",
    message: {
      id: "im_closing_replay",
      role: "assistant",
      content: [{ type: "text", text: "**Closing gate:** the replay that must LOSE." }],
    },
  }),
  // 10. The agent returning a SECOND time (a notified agent can be resumed).
  //     Later than #7, so this is the instant both sides' greatest-wins finish
  //     rule must keep — SQLite's `MAX(...)`, the Map store's `>` compare.
  line({
    ...base,
    uuid: "u-done2",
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
//
// It carries PROSE and a path-bearing tool call, and deliberately does NOT set
// `isSidechain` — so the only thing that can keep this text out of the search
// corpus is the FILE-level rule (`agent-*.jsonl` / `subagents/`). That is the
// belt half of the belt-and-braces exclusion, under test on its own here the
// way the braces half is on the main transcript's #8c.
// It is also a REVIEWER (`opus-finder`), so its prose is where `review_run`
// comes from — the one sink fed by subagent transcripts, and the exact inverse
// of the text sink's file-level exclusion. Split head/tail like the main
// transcript: an interim verdict first, the closing one in the appended half, so
// latest-timestamp-wins is actually asked to decide rather than being swallowed
// by a single scan.
const SUBAGENT_HEAD = line({
  ...base,
  uuid: "u-sub",
  type: "assistant",
  isSidechain: true,
  timestamp: "2026-07-04T09:01:00.000Z",
  requestId: "rq_sub",
  attributionAgent: FIXTURE_AGENT_TYPE,
  agentId: FIXTURE_AGENT_ID,
  message: {
    id: "im_sub",
    role: "assistant",
    model: "claude-haiku-4-5-20251001",
    content: [
      {
        type: "text",
        text:
          "subagent prose that must never be searchable\n" +
          "**Verdict: 2 findings so far**, still reading.",
      },
      { type: "tool_use", id: "toolu_sub", name: "Read", input: { file_path: "/never/indexed.ts" } },
      // The reviewer RUNNING code — what `empirical` is read from (v16). In
      // the HEAD, so the appended-tail scan that finds the verdict has to read
      // the whole file for it, as a resumed read of a real transcript does.
      { type: "tool_use", id: "toolu_sub_run", name: "Bash", input: { command: "bun test" } },
    ],
    usage: { input_tokens: 1000, output_tokens: 100 },
  },
});

/** The reviewer's CLOSING verdict — later, so it must supersede the interim one. */
export const FIXTURE_REVIEW_TS = "2026-07-04T09:04:00.000Z";
export const FIXTURE_REVIEW_FINDINGS = 5;
export const FIXTURE_REVIEW_QUOTE =
  "**Verdict: 5 findings (1 blocker, 4 minor). Empirical pass executed** — full suite, 1523 pass.";

const SUBAGENT_TAIL = [
  line({
    ...base,
    uuid: "u-sub2",
    type: "assistant",
    isSidechain: true,
    timestamp: FIXTURE_REVIEW_TS,
    attributionAgent: FIXTURE_AGENT_TYPE,
    agentId: FIXTURE_AGENT_ID,
    message: {
      id: "im_sub2",
      role: "assistant",
      // The report as a handback (v29: only a handback or the transcript's LAST
      // assistant entry is a report, so the closing verdict travels this way).
      content: [{ type: "tool_use", id: "toolu_hb", name: "SubagentHandback", input: { message: FIXTURE_REVIEW_QUOTE } }],
    },
  }),
  // The transcript's LAST entry, at the same instant: a final-text report with
  // no closing `Verdict:` line. The handback's line beats it on every sink
  // (v29 fix round 1: a report with the line beats one without).
  line({
    ...base,
    uuid: "u-sub3",
    type: "assistant",
    isSidechain: true,
    timestamp: FIXTURE_REVIEW_TS,
    attributionAgent: FIXTURE_AGENT_TYPE,
    agentId: FIXTURE_AGENT_ID,
    message: {
      id: "im_sub3",
      role: "assistant",
      content: [{ type: "text", text: "Report delivered: 99 findings, the closer that loses." }],
    },
  }),
].join("");

/** Where the main transcript lands under a root written by the writers below. */
function mainTranscript(root: string): string {
  return join(
    root,
    "-Users-rune-source-private-torrent-manager",
    `${FIXTURE_SESSION}.jsonl`,
  );
}

/** ...and the subagent's, which grows across the same two writes. */
function subagentTranscript(root: string): string {
  return join(
    root,
    "-Users-rune-source-private-torrent-manager",
    FIXTURE_SESSION,
    "subagents",
    `agent-${FIXTURE_AGENT_ID}.jsonl`,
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
  writeFileSync(
    subagentTranscript(root),
    head ? SUBAGENT_HEAD : SUBAGENT_HEAD + SUBAGENT_TAIL,
  );
  return root;
}

/**
 * Append the rest of the main transcript to a tree written with `head: true` —
 * a live session growing between two ingests, which is the only way the sinks'
 * merge rules are reached at all (see the header note on the split).
 */
export function appendIngestFixtureTail(root: string): void {
  appendFileSync(mainTranscript(root), MAIN_TAIL);
  appendFileSync(subagentTranscript(root), SUBAGENT_TAIL);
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
  text: Record<string, unknown>[];
  pipelineEvents: Record<string, unknown>[];
  reviewRuns: Record<string, unknown>[];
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
    // `id` is NOT dumped: it is the SQLite rowid, and the Map sink has no
    // counterpart to equal — the same reason `messages.local_date` is excluded.
    // What the id is FOR (ordering) is asserted separately, in the store suite.
    text: all(
      "SELECT session_id, uuid, kind, project, host, timestamp, text FROM message_text",
    )
      .map((r) => ({
        sessionId: nn(r.session_id),
        uuid: r.uuid,
        kind: r.kind,
        project: r.project,
        host: r.host,
        timestamp: r.timestamp,
        text: r.text,
      }))
      .sort(by("uuid", "kind")),
    pipelineEvents: all(
      `SELECT host, session_id, uuid, tool_use_id, seq, timestamp, project, kind,
              pr_number, repo, quote, markers_version
       FROM pipeline_event`,
    )
      .map((r) => ({
        host: r.host,
        sessionId: nn(r.session_id),
        uuid: r.uuid,
        toolUseId: r.tool_use_id,
        seq: r.seq,
        timestamp: r.timestamp,
        project: r.project,
        kind: r.kind,
        prNumber: nn(r.pr_number),
        repo: nn(r.repo),
        quote: r.quote,
        markersVersion: r.markers_version,
      }))
      .sort(by("uuid", "kind", "toolUseId", "seq")),
    reviewRuns: all(
      `SELECT agent_id, host, session_id, timestamp, findings_count, empirical,
              verdict_quote
       FROM review_run`,
    )
      .map((r) => ({
        agentId: r.agent_id,
        host: r.host,
        sessionId: nn(r.session_id),
        timestamp: r.timestamp,
        findingsCount: nn(r.findings_count),
        // SQLite has no boolean: stored 0/1, compared as the boolean the
        // extractor produced. The only normalization on this side.
        empirical: !!r.empirical,
        verdictQuote: r.verdict_quote,
      }))
      .sort(by("agentId")),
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
    text: [...s.messageText.values()]
      .map((t) => ({
        sessionId: nn(t.sessionId),
        uuid: t.uuid,
        kind: t.kind,
        project: t.project,
        host: t.host,
        timestamp: t.timestamp,
        text: t.text,
      }))
      .sort(by("uuid", "kind")),
    pipelineEvents: [...s.pipelineEvents.values()]
      .map((e) => ({
        host: e.host,
        sessionId: nn(e.sessionId),
        uuid: e.uuid,
        toolUseId: e.toolUseId,
        seq: e.seq,
        timestamp: e.timestamp,
        project: e.project,
        kind: e.kind,
        prNumber: nn(e.prNumber),
        repo: nn(e.repo),
        quote: e.quote,
        markersVersion: e.markersVersion,
      }))
      .sort(by("uuid", "kind", "toolUseId", "seq")),
    reviewRuns: [...s.reviewRuns.values()]
      .map((r) => ({
        agentId: r.agentId,
        host: r.host,
        sessionId: nn(r.sessionId),
        timestamp: r.timestamp,
        findingsCount: nn(r.findingsCount),
        empirical: r.empirical,
        verdictQuote: r.verdictQuote,
      }))
      .sort(by("agentId")),
  };
}
