// PR 1 of the wiki-provenance slate: `session_files` + `session_jira`, from
// both providers, through both ingest seams, out of the four routes and back in
// through the one-shot backfill.
//
// EVERY FIXTURE HERE IS BUILT IN PROCESS. The two committed opencode fixtures
// (`test/fixtures/opencode/*.sql`) are deliberately not reused for the Jira half
// — `test/opencode-ingest.test.ts`'s hygiene check REFUSES any issue-key-shaped
// token in them, which is the right rule for a file that mirrors a real
// database's shape and the wrong one for a test whose subject is issue keys.
//
// Host labels are `mini` / `macpro` throughout, the two `messages.host` must
// stay (see the store's `knownHosts` guard and CLAUDE.md).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, parseConfig, type SyncConfig } from "../src/config";
import { opencodeLine, opencodeSource, serve } from "../src/main";
import {
  OPENCODE_TOOL_OPS,
  OPENCODE_TOUCHES_SQL,
  readOpencodeTouches,
} from "../src/opencode-ingest";
import { opencodeTypedTurn } from "../src/opencode-drilldown";
import { ingestOpencode } from "../src/opencode-scan";
import type { ParseContext } from "../src/parse";
import { makeScanner, UsageScanner } from "../src/scan";
import { startServer, type RunningServer } from "../src/server";
import {
  bashWriteTargets,
  jiraKeysFromEntry,
  jiraKeysInText,
  JIRA_KEY_PREFIXES,
  SessionFileAggregate,
  sessionFilesFromEntry,
} from "../src/session-files";
import { SqliteStore } from "../src/store";
import {
  FILES_PATH_LIMIT,
  FILES_ROOT_LIMIT,
  FILES_SUMMARY_LIMIT,
  JIRA_SESSIONS_LIMIT,
  SESSION_IDS_MAX,
} from "../src/routes";
import {
  backfill,
  countTargets,
  parseLimit,
  runReplace,
  touchesFromFile,
} from "../scripts/backfill-session-files";
import {
  applyReplace,
  openDryRun,
  planReplace,
  replayTrees,
  type ReplacePlan,
} from "../scripts/replace-session-files";
import { appendFileSync, chmodSync, renameSync, symlinkSync, utimesSync } from "node:fs";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-session-files-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const CWD = "/repo/example";
const ctx = (sourceFile: string): ParseContext => ({
  sourceFile,
  isProjectRoot: (p: string) => p === CWD,
  fallbackProject: CWD,
  host: "macpro",
});

/** One assistant entry carrying the given tool_use blocks. */
function assistantEntry(
  blocks: Array<{ name: string; input: Record<string, unknown> }>,
  extra: Record<string, unknown> = {},
): unknown {
  return {
    type: "assistant",
    uuid: `u-${Math.random().toString(36).slice(2)}`,
    sessionId: "s-main",
    timestamp: "2026-09-15T10:00:00.000Z",
    cwd: CWD,
    message: {
      role: "assistant",
      content: blocks.map((b) => ({ type: "tool_use", id: "t1", name: b.name, input: b.input })),
    },
    ...extra,
  };
}

// ---------------------------------------------------------------- the extractor

describe("sessionFilesFromEntry: the ops, and the sidechain the search corpus drops", () => {
  test("Read is a read, Edit and Write are writes, and the path is kept VERBATIM", () => {
    const rows = sessionFilesFromEntry(
      assistantEntry([
        { name: "Read", input: { file_path: "/repo/example/docs/a-page.md" } },
        { name: "Edit", input: { file_path: "/repo/example/docs/a-page.md" } },
        { name: "Write", input: { file_path: "/repo/example/docs/b_page.mdx" } },
      ]),
      ctx("/t/s-main.jsonl"),
    );
    expect(rows.map((r) => [r.op, r.path])).toEqual([
      ["read", "/repo/example/docs/a-page.md"],
      ["write", "/repo/example/docs/a-page.md"],
      ["write", "/repo/example/docs/b_page.mdx"],
    ]);
    // THE POINT OF THE TABLE, against `toolPathsFromEntry`'s normalization:
    // that extractor turns `/`, `.`, `-` and `_` into spaces for the snippet, so
    // its text can never be matched against a real path.
    expect(rows.every((r) => !r.path.includes(" "))).toBe(true);
    expect(rows.every((r) => r.provider === "claude" && r.host === "macpro")).toBe(true);
  });

  test("a SIDECHAIN write yields a row, and it carries the agent id", () => {
    // The blind spot this table exists to close: `toolPathsFromEntry` returns
    // null for this entry, so an implementer subagent writing a wiki page leaves
    // no trace at all in the search corpus.
    const rows = sessionFilesFromEntry(
      assistantEntry([{ name: "Write", input: { file_path: "/repo/example/docs/from-agent.md" } }], {
        isSidechain: true,
        agentId: "a0123456789abcdef",
      }),
      ctx("/t/s-main.jsonl"),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.agentId).toBe("a0123456789abcdef");
    expect(rows[0]!.op).toBe("write");
  });

  test("a subagent TRANSCRIPT takes its agent id from the path, like rowFromEntry", () => {
    const rows = sessionFilesFromEntry(
      assistantEntry([{ name: "Write", input: { file_path: "/repo/example/docs/x.md" } }]),
      ctx("/t/projects/p/subagents/agent-a0123456789abcdef.jsonl"),
    );
    expect(rows[0]!.agentId).toBe("a0123456789abcdef");
  });

  test("the main loop's own row carries a null agent id", () => {
    const rows = sessionFilesFromEntry(
      assistantEntry([{ name: "Read", input: { file_path: "/repo/example/x.ts" } }]),
      ctx("/t/s-main.jsonl"),
    );
    expect(rows[0]!.agentId).toBeNull();
  });

  test("isMeta, a non-assistant entry and a session-less entry all yield nothing", () => {
    const c = ctx("/t/s-main.jsonl");
    expect(
      sessionFilesFromEntry(
        assistantEntry([{ name: "Read", input: { file_path: "/x" } }], { isMeta: true }),
        c,
      ),
    ).toEqual([]);
    expect(
      sessionFilesFromEntry({ type: "user", message: { role: "user" }, sessionId: "s" }, c),
    ).toEqual([]);
    expect(
      sessionFilesFromEntry(
        assistantEntry([{ name: "Read", input: { file_path: "/x" } }], { sessionId: undefined }),
        c,
      ),
    ).toEqual([]);
  });
});

describe("jiraKeysFromEntry: a skill body is the skill's text, not the session's work", () => {
  const SKILL_TAIL =
    "Base directory for this skill: /Users/x/.claude/skills/create-pr\n" +
    "Relative paths in this skill (e.g., scripts/, references/) are relative to this base directory.";

  test("an isMeta skill body is dropped, in the array and the string form", () => {
    // The live shape: the marker opens the FIRST text block of an array content.
    const arrayForm = {
      type: "user",
      isMeta: true,
      sessionId: "s-main",
      message: {
        role: "user",
        content: [{ type: "text", text: `Base directory for this skill: /x\n\nTitle: MEADOW-99999 fix` }],
      },
    };
    expect(jiraKeysFromEntry(arrayForm)).toEqual([]);
    const stringForm = { ...arrayForm, message: { role: "user", content: `Base directory for this skill: /x\nMEADOW-99999` } };
    expect(jiraKeysFromEntry(stringForm)).toEqual([]);
  });

  test("an isMeta inter-session message keeps its key", () => {
    const channel = {
      type: "user",
      isMeta: true,
      sessionId: "s-main",
      message: {
        role: "user",
        content: [{ type: "text", text: `<channel source="claude-hivemind">working on MEADOW-99999</channel>` }],
      },
    };
    expect(jiraKeysFromEntry(channel)).toEqual([{ sessionId: "s-main", key: "MEADOW-99999" }]);
  });

  test("the marker quoted mid-text, or a non-meta STRING, is not a skill body", () => {
    const handBack = {
      type: "user",
      isMeta: true,
      sessionId: "s-main",
      message: { role: "user", content: [{ type: "text", text: `done: MEADOW-99999\n${SKILL_TAIL}` }] },
    };
    expect(jiraKeysFromEntry(handBack)).toEqual([{ sessionId: "s-main", key: "MEADOW-99999" }]);
    const typed = {
      type: "user",
      sessionId: "s-main",
      message: { role: "user", content: `Base directory for this skill: is it MEADOW-99999?` },
    };
    expect(jiraKeysFromEntry(typed)).toEqual([{ sessionId: "s-main", key: "MEADOW-99999" }]);
  });

  const keysOf = (e: unknown) => jiraKeysFromEntry(e).map((t) => t.key).sort();
  const BODY = `Base directory for this skill: /x\n\nTitle: MEADOW-99990 fix`;

  test("an isMeta skill body behind an image block is still dropped", () => {
    // Live shape (3 entries): `[image, text-marker]` — the body is not block 0.
    const e = {
      type: "user",
      isMeta: true,
      sessionId: "s-main",
      message: { role: "user", content: [{ type: "image", source: {} }, { type: "text", text: BODY }] },
    };
    expect(keysOf(e)).toEqual([]);
  });

  test("a channel block keeps its key when a skill body rides in the same entry", () => {
    const e = {
      type: "user",
      isMeta: true,
      sessionId: "s-main",
      message: {
        role: "user",
        content: [
          { type: "text", text: `<channel source="claude-hivemind">on MEADOW-99991</channel>` },
          { type: "text", text: BODY },
        ],
      },
    };
    expect(keysOf(e)).toEqual(["MEADOW-99991"]);
  });

  test("the pre-isMeta CLI shape drops the body block and keeps the rest", () => {
    // Some CLI versions (seen 2.1.2–2.1.47) wrote the body as a NON-meta user entry, second block.
    const cmd = {
      type: "user",
      sessionId: "s-main",
      message: {
        role: "user",
        content: [
          { type: "text", text: "<command-message>create-pr</command-message>\n<command-args>MEADOW-99992</command-args>" },
          { type: "text", text: BODY },
        ],
      },
    };
    expect(keysOf(cmd)).toEqual(["MEADOW-99992"]);
    const launched = {
      type: "user",
      sessionId: "s-main",
      message: {
        role: "user",
        content: [
          { type: "tool_result", content: "Launching skill: commit" },
          { type: "text", text: BODY },
        ],
      },
    };
    expect(keysOf(launched)).toEqual([]);
  });

  test("a non-meta sidechain STRING that opens with the marker is scanned (forked-skill residual)", () => {
    const e = {
      type: "user",
      isSidechain: true,
      sessionId: "s-main",
      message: {
        role: "user",
        content: `Base directory for this skill: /x/docker-build-push\n\nARGUMENTS: med tag MEADOW-99993-v1`,
      },
    };
    expect(keysOf(e)).toEqual(["MEADOW-99993"]);
  });

  test("the body's ARGUMENTS tail is dropped; the command-args entry carries the arg key", () => {
    const body = {
      type: "user",
      isMeta: true,
      sessionId: "s-main",
      message: {
        role: "user",
        content: [{ type: "text", text: `${BODY}\n\nARGUMENTS: MEADOW-99994` }],
      },
    };
    const args = {
      type: "user",
      sessionId: "s-main",
      message: {
        role: "user",
        content: "<command-message>create-pr</command-message>\n<command-name>/create-pr</command-name>\n<command-args>MEADOW-99994</command-args>",
      },
    };
    expect(keysOf(body)).toEqual([]);
    expect([...keysOf(body), ...keysOf(args)]).toEqual(["MEADOW-99994"]);
  });
});

describe("bashWriteTargets: the pinned marker list", () => {
  const targets = (cmd: string, cwd: string | null = null) => bashWriteTargets(cmd, cwd);

  test("the five shapes that carry their destination in the argv", () => {
    expect(targets("echo hi > /repo/example/out.txt")).toEqual(["/repo/example/out.txt"]);
    expect(targets("echo hi >> /repo/example/out.txt")).toEqual(["/repo/example/out.txt"]);
    // No space around the operator — the shape a whitespace split would miss.
    expect(targets("echo hi>/repo/example/out.txt")).toEqual(["/repo/example/out.txt"]);
    expect(targets("cat x | tee /repo/example/a.md /repo/example/b.md")).toEqual([
      "/repo/example/a.md",
      "/repo/example/b.md",
    ]);
    expect(targets("sed -i '' s/a/b/ /repo/example/page.md")).toEqual(["/repo/example/page.md"]);
    expect(targets("mv /tmp/draft.md /repo/example/page.md")).toEqual(["/repo/example/page.md"]);
    expect(targets("cp /tmp/draft.md /repo/example/page.md")).toEqual(["/repo/example/page.md"]);
  });

  test("an fd-prefixed redirect is a file, `2>&1` is not, and /dev/null is not", () => {
    expect(targets("make test 2> /repo/example/err.log")).toEqual(["/repo/example/err.log"]);
    expect(targets("make test > /repo/example/out.log 2>&1")).toEqual([
      "/repo/example/out.log",
    ]);
    expect(targets("make test 2>&1")).toEqual([]);
    expect(targets("make test > /dev/null")).toEqual([]);
  });

  test("what it REFUSES to resolve: shell syntax it does not expand", () => {
    // Stored as a literal `$TMP/out.txt` a query can never match, which is worse
    // than no row at all — see `unusableTarget`.
    expect(targets("echo hi > $TMP/out.txt")).toEqual([]);
    expect(targets("echo hi > $(mktemp)")).toEqual([]);
    expect(targets("cp a.md /repo/example/*.md")).toEqual([]);
    // `sed` without -i edits nothing, and `mv -t DIR` names its destination as a
    // flag argument, so the last positional is a SOURCE.
    expect(targets("sed s/a/b/ /repo/example/page.md")).toEqual([]);
    expect(targets("mv -t /repo/example/dst /repo/example/src.md")).toEqual([]);
    // The DESIGNED false negative: a program that opens a file itself.
    expect(targets("python3 write_page.py")).toEqual([]);
  });

  test("the false positives a full corpus replay produced, each one now refused", () => {
    // Every case here was MEASURED on a replay of the 31,886-file corpus, not
    // imagined: they are the top of the `op = 'bash'` noise list.
    // A DIRECTORY is not a page — 36 rows claimed the root was written.
    expect(targets("echo x > /")).toEqual([]);
    expect(targets("mv /tmp/a /")).toEqual([]);
    expect(targets("mv /tmp/x.md /repo/example/docs/")).toEqual([]);
    // A `sed` SCRIPT filed as a file, because `sed -i` was used with no file
    // operand at all inside a pipeline.
    expect(targets(`sed -i "" "s/- /## /"`, CWD)).toEqual([]);
    // Fragments the tokenizer walked off the end of a script into.
    expect(targets("cat a | sed -e 's/foo/bar/g)'", CWD)).toEqual([]);
    expect(targets("cat a | sed -i 's/foo/bar/g,'", CWD)).toEqual([]);
    // ...and the delimiter set is narrow ON PURPOSE, so a real file whose name
    // starts with a letter and a dash survives.
    expect(targets(`sed -i "" "s/a/b/" s-notes.md`, CWD)).toEqual([
      "/repo/example/s-notes.md",
    ]);
  });

  test("`tee` must be the COMMAND, not an argument of something else", () => {
    expect(targets("echo tee /repo/example/not-a-target.md")).toEqual([]);
    expect(targets("cat x | tee /repo/example/real.md")).toEqual(["/repo/example/real.md"]);
    // ...and a path-qualified spelling is the same program.
    expect(targets("/usr/bin/tee /repo/example/real.md")).toEqual(["/repo/example/real.md"]);
  });

  test("quoting is unwrapped one level", () => {
    expect(targets('echo hi > "/repo/example/a page.md"')).toEqual(["/repo/example/a page.md"]);
    expect(targets("echo hi > '/repo/example/a page.md'")).toEqual(["/repo/example/a page.md"]);
  });

  test("a relative target resolves against cwd, and is kept AS WRITTEN without one", () => {
    expect(targets("echo hi > docs/page.md", CWD)).toEqual(["/repo/example/docs/page.md"]);
    // No cwd on the entry: an honest half-answer a prefix query will not match,
    // rather than a path resolved against THIS process's working directory.
    expect(targets("echo hi > docs/page.md")).toEqual(["docs/page.md"]);
  });

  test("a Bash tool_use becomes a `bash` row, resolved against the entry's cwd", () => {
    const rows = sessionFilesFromEntry(
      assistantEntry([{ name: "Bash", input: { command: "cat draft > docs/page.md" } }]),
      ctx("/t/s-main.jsonl"),
    );
    expect(rows.map((r) => [r.op, r.path])).toEqual([["bash", "/repo/example/docs/page.md"]]);
  });

  test("the scan bound keeps a heredoc's payload out of the tokenizer", () => {
    const cmd = `cat > /repo/example/page.md <<'EOF'\n${"x".repeat(20_000)}\nEOF`;
    expect(targets(cmd)).toEqual(["/repo/example/page.md"]);
  });
});

describe("the Jira half", () => {
  test("the prefix constant is what decides, and the generic shape is not", () => {
    expect([...JIRA_KEY_PREFIXES]).toEqual(["MEADOW", "TESTLOOP", "SMOKE"]);
    expect(jiraKeysInText("fixing MEADOW-8045 and TESTLOOP-12 and SMOKE-3")).toEqual([
      "MEADOW-8045",
      "TESTLOOP-12",
      "SMOKE-3",
    ]);
    // Everything the generic `[A-Z][A-Z0-9]+-[0-9]+` would have swept in.
    expect(jiraKeysInText("UTF-8 SHA-1 GPT-4 PR-3 HTTP-2 ABC-123")).toEqual([]);
    // Anchored on a non-key character at both ends.
    expect(jiraKeysInText("XMEADOW-1")).toEqual([]);
    expect(jiraKeysInText("MEADOW-80451")).toEqual(["MEADOW-80451"]);
    expect(jiraKeysInText("(MEADOW-8045)")).toEqual(["MEADOW-8045"]);
  });

  test("a key inside a Bash BRANCH NAME counts — often a session's only mention", () => {
    const refs = jiraKeysFromEntry(
      assistantEntry([
        { name: "Bash", input: { command: "git checkout -b MEADOW-8045-avklaring" } },
      ]),
    );
    expect(refs).toEqual([{ sessionId: "s-main", key: "MEADOW-8045" }]);
  });

  test("user prose and assistant prose both count; a tool RESULT turn does not", () => {
    const user = {
      type: "user",
      sessionId: "s-main",
      message: { role: "user", content: [{ type: "text", text: "start on MEADOW-1" }] },
    };
    expect(jiraKeysFromEntry(user)).toEqual([{ sessionId: "s-main", key: "MEADOW-1" }]);
    const bare = { type: "user", sessionId: "s-main", message: { role: "user", content: "MEADOW-2 please" } };
    expect(jiraKeysFromEntry(bare)).toEqual([{ sessionId: "s-main", key: "MEADOW-2" }]);
    const result = {
      type: "user",
      sessionId: "s-main",
      message: { role: "user", content: [{ type: "tool_result", content: "MEADOW-3 in the output" }] },
    };
    expect(jiraKeysFromEntry(result)).toEqual([]);
  });
});

// ------------------------------------------------------------------- the store

function store(name = "usage.db"): SqliteStore {
  return new SqliteStore(join(dir, name), {
    host: "macpro",
    knownHosts: ["mini", "macpro"],
  });
}

const FILE_ROW = {
  sessionId: "s1",
  provider: "claude",
  host: "macpro",
  agentId: null as string | null,
  path: "/repo/example/page.md",
  op: "write" as const,
  firstTs: "2026-09-15T10:00:00.000Z",
  lastTs: "2026-09-15T10:05:00.000Z",
  n: 3,
};

describe("the sink's conflict rules", () => {
  test("re-offering the same fold is a NO-OP, which is the resume mechanism", () => {
    const s = store();
    s.upsertSessionFile(FILE_ROW);
    s.upsertSessionFile(FILE_ROW);
    s.upsertSessionFile(FILE_ROW);
    const rows = s.sessionFilesForPath(FILE_ROW.path, 10);
    expect(rows).toHaveLength(1);
    // MAX, not SUM: a whole-file backfill replays what the incremental ingest
    // already read, and a summed count would be an artefact of how often a
    // script was run.
    expect(rows[0]!.n).toBe(3);
    s.close();
  });

  test("the span only widens, the count only grows, the first non-null agent stays", () => {
    const s = store();
    s.upsertSessionFile({ ...FILE_ROW, agentId: "a0123456789abcdef" });
    s.upsertSessionFile({
      ...FILE_ROW,
      agentId: null,
      firstTs: "2026-09-15T09:00:00.000Z",
      lastTs: "2026-09-15T10:02:00.000Z",
      n: 1,
    });
    const [row] = s.sessionFilesForPath(FILE_ROW.path, 10);
    expect(row!.firstTs).toBe("2026-09-15T09:00:00.000Z");
    expect(row!.lastTs).toBe("2026-09-15T10:05:00.000Z");
    expect(row!.n).toBe(3);
    // The subagent attribution survives a later main-loop touch of the same
    // (session, path, op) — the column answers "was an agent involved".
    expect(row!.agentId).toBe("a0123456789abcdef");
    s.close();
  });

  test("session_jira follows the same rule", () => {
    const s = store();
    s.upsertSessionJira({ sessionId: "s1", key: "MEADOW-1", refs: 4 });
    s.upsertSessionJira({ sessionId: "s1", key: "MEADOW-1", refs: 4 });
    s.upsertSessionJira({ sessionId: "s1", key: "MEADOW-1", refs: 1 });
    expect(s.sessionsForJira("MEADOW-1", 10)).toEqual([{ sessionId: "s1", refs: 4 }]);
    s.close();
  });

  test("a ?root= prefix is a RANGE, and it does not spill into a sibling directory", () => {
    const s = store();
    for (const p of [
      "/repo/example/docs/a.md",
      "/repo/example/docs/b.md",
      "/repo/example/docs-other/c.md",
      "/repo/example/src/x.ts",
    ]) {
      s.upsertSessionFile({ ...FILE_ROW, path: p });
    }
    const under = s.sessionFilesUnderRoot("/repo/example/docs/", 100, 0);
    expect(under.map((r) => r.path)).toEqual([
      "/repo/example/docs/a.md",
      "/repo/example/docs/b.md",
    ]);
    expect(s.sessionFilesUnderRootCount("/repo/example/docs/")).toBe(2);
    // The upper bound increments the prefix's last BYTE, so a path whose next
    // character is outside the BMP is still inside the range.
    s.upsertSessionFile({ ...FILE_ROW, path: "/repo/example/docs/\u{1F600}.md" });
    expect(s.sessionFilesUnderRootCount("/repo/example/docs/")).toBe(3);
    s.close();
  });
});

// ------------------------------------------------- the Claude scan, end to end

/** A transcript tree with a main loop and a subagent that writes a page. */
function writeTranscripts(root: string): void {
  const proj = join(root, "-repo-example");
  mkdirSync(join(proj, "subagents"), { recursive: true });
  const line = (o: unknown) => `${JSON.stringify(o)}\n`;
  const usage = {
    id: "msg_0123456789012345678901234",
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0 },
    model: "claude-opus-4-8",
  };
  writeFileSync(
    join(proj, "s-main.jsonl"),
    line({
      type: "user",
      uuid: "u0",
      sessionId: "s-main",
      timestamp: "2026-09-15T09:59:00.000Z",
      cwd: CWD,
      message: { role: "user", content: "write the page for MEADOW-8045" },
    }) +
      line({
        type: "assistant",
        uuid: "u1",
        sessionId: "s-main",
        timestamp: "2026-09-15T10:00:00.000Z",
        cwd: CWD,
        requestId: "req_1",
        message: {
          ...usage,
          role: "assistant",
          content: [
            { type: "tool_use", id: "t1", name: "Read", input: { file_path: `${CWD}/docs/page.md` } },
            {
              type: "tool_use",
              id: "t2",
              name: "Bash",
              input: { command: "git checkout -b MEADOW-8045-page && echo x > docs/note.md" },
            },
          ],
        },
      }),
  );
  writeFileSync(
    join(proj, "subagents", "agent-a0123456789abcdef.jsonl"),
    line({
      type: "assistant",
      uuid: "u2",
      sessionId: "s-main",
      timestamp: "2026-09-15T10:01:00.000Z",
      cwd: CWD,
      isSidechain: true,
      message: {
        role: "assistant",
        content: [
          { type: "tool_use", id: "t3", name: "Write", input: { file_path: `${CWD}/docs/page.md` } },
        ],
      },
    }),
  );
}

describe("the Claude scan writes both tables from every file, subagents included", () => {
  test("one scan, and the subagent's write is a row with its agent id", () => {
    const root = join(dir, "projects");
    writeTranscripts(root);
    const s = store();
    makeScanner(s).scan([{ dir: root, host: "macpro" }]);

    const page = s.sessionFilesForPath(`${CWD}/docs/page.md`, 10);
    expect(page.map((r) => [r.op, r.agentId]).sort()).toEqual([
      ["read", null],
      ["write", "a0123456789abcdef"],
    ]);
    // THE SEARCH CORPUS STILL EXCLUDES THAT FILE, which is what makes the two
    // tables different answers rather than a duplicate.
    const paths = s.db
      .query("SELECT COUNT(*) AS n FROM message_text WHERE kind = 'paths'")
      .get() as { n: number };
    expect(paths.n).toBe(1);

    // The write-shaped half of a compound Bash command.
    expect(s.sessionFilesForPath(`${CWD}/docs/note.md`, 10).map((r) => r.op)).toEqual(["bash"]);

    // ...and the ticket, from the branch name AND the typed prompt.
    expect(s.sessionsForJira("MEADOW-8045", 10)).toEqual([{ sessionId: "s-main", refs: 2 }]);
    s.close();
  });

  test("a second scan of an unchanged tree changes nothing", () => {
    const root = join(dir, "projects");
    writeTranscripts(root);
    const s = store();
    makeScanner(s).scan([{ dir: root, host: "macpro" }]);
    const first = countTargets(s);
    makeScanner(s).scan([{ dir: root, host: "macpro" }]);
    expect(countTargets(s)).toEqual(first);
    s.close();
  });
});

// ------------------------------------------------------------ the opencode half

/** A minimal opencode database, built in process. See the file header. */
function writeOpencodeDb(
  path: string,
  opts: { directory?: string; bashCommand?: string } = {},
): void {
  const directory = opts.directory ?? CWD;
  const db = new Database(path, { create: true });
  db.exec(`
    CREATE TABLE session (
      id text PRIMARY KEY, project_id text, parent_id text, slug text,
      directory text NOT NULL, title text, version text,
      time_created integer NOT NULL, time_updated integer NOT NULL);
    CREATE TABLE message (
      id text PRIMARY KEY, session_id text NOT NULL,
      time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
    CREATE TABLE part (
      id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL,
      time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
  `);
  const sess = db.query(
    "INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated) VALUES (?,?,?,?,?,?,?,?,?)",
  );
  sess.run("ses_root", "prj", null, "root", directory, "Root session", "0", 1788163200000, 1788163300000);
  sess.run("ses_child", "prj", "ses_root", "child", directory, "Child", "0", 1788163200000, 1788163300000);
  const msg = db.query(
    "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?)",
  );
  const assistant = JSON.stringify({
    role: "assistant",
    providerID: "anthropic",
    modelID: "claude-opus-4.8",
    path: { cwd: CWD, root: CWD },
    tokens: { input: 1, output: 1, cache: { read: 0, write: 0 } },
    time: { created: 1788163201000 },
  });
  msg.run("msg_a", "ses_root", 1788163201000, 1788163201000, assistant);
  msg.run("msg_b", "ses_child", 1788163202000, 1788163202000, assistant);
  const part = db.query(
    "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?,?)",
  );
  const tool = (tool: string, state: unknown) => JSON.stringify({ type: "tool", tool, state });
  part.run("p1", "msg_a", "ses_root", 1788163201000, 1788163201000,
    tool("edit", {
      status: "completed",
      input: { filePath: `${CWD}/docs/page.md` },
      time: { start: 1788163201000 },
    }));
  // The one that must be SKIPPED: a failed call did not touch the file.
  part.run("p2", "msg_a", "ses_root", 1788163201100, 1788163201100,
    tool("edit", {
      status: "error",
      input: { filePath: `${CWD}/docs/refused.md` },
      error: "Tool execution aborted",
      time: { start: 1788163201100 },
    }));
  // apply_patch: a RELATIVE header in the patch text, an ABSOLUTE metadata path.
  part.run("p3", "msg_a", "ses_root", 1788163201200, 1788163201200,
    tool("apply_patch", {
      status: "completed",
      input: { patchText: "*** Begin Patch\n*** Add File: scripts/anonymize.py\n*** End Patch" },
      metadata: {
        files: [{ filePath: `${CWD}/scripts/anonymize.py`, relativePath: "scripts/anonymize.py" }],
      },
      time: { start: 1788163201200 },
    }));
  part.run("p4", "msg_a", "ses_root", 1788163201300, 1788163201300,
    tool("bash", {
      status: "completed",
      input: { command: opts.bashCommand ?? "git checkout -b MEADOW-8045-page && echo x >> docs/note.md" },
      time: { start: 1788163201300 },
    }));
  // A CHILD session's write — filed under the root, with the child as agent.
  part.run("p5", "msg_b", "ses_child", 1788163202000, 1788163202000,
    tool("write", {
      status: "completed",
      input: { filePath: `${CWD}/docs/from-child.md` },
      time: { start: 1788163202000 },
    }));
  part.run("p6", "msg_b", "ses_child", 1788163202100, 1788163202100,
    JSON.stringify({ type: "text", text: "closing out TESTLOOP-7" }));
  db.close();
}

describe("the opencode half", () => {
  test("every shape the live database actually carries", () => {
    const oc = join(dir, "opencode.db");
    writeOpencodeDb(oc);
    const { files, jira } = readOpencodeTouches(oc, { host: "macpro" });

    const byPath = new Map(files.map((f) => [f.path, f]));
    expect([...byPath.keys()].sort()).toEqual([
      `${CWD}/docs/from-child.md`,
      `${CWD}/docs/note.md`,
      `${CWD}/docs/page.md`,
      `${CWD}/scripts/anonymize.py`,
    ]);
    expect(byPath.get(`${CWD}/docs/page.md`)!.op).toBe("write");
    // `state.status: "error"` is skipped: the write was refused.
    expect(byPath.has(`${CWD}/docs/refused.md`)).toBe(false);
    // apply_patch pins the ABSOLUTE metadata path, not the patch header's
    // relative spelling — the relative one would match no ?path= query.
    expect(byPath.get(`${CWD}/scripts/anonymize.py`)!.op).toBe("write");
    // A write-shaped bash command, from this provider too.
    expect(byPath.get(`${CWD}/docs/note.md`)!.op).toBe("bash");
    // Everything files under the ROOT session; the child is the agent.
    expect(files.every((f) => f.sessionId === "ses_root")).toBe(true);
    expect(byPath.get(`${CWD}/docs/from-child.md`)!.agentId).toBe("ses_child");
    expect(byPath.get(`${CWD}/docs/page.md`)!.agentId).toBeNull();
    expect(files.every((f) => f.provider === "opencode" && f.host === "macpro")).toBe(true);

    expect(jira.map((j) => j.key).sort()).toEqual(["MEADOW-8045", "TESTLOOP-7"]);
    expect(jira.every((j) => j.sessionId === "ses_root")).toBe(true);
  });

  test("ingestOpencode writes them, and a source with no `part` table costs the usage half nothing", () => {
    const oc = join(dir, "opencode.db");
    writeOpencodeDb(oc);
    const s = store();
    const warn: string[] = [];
    const res = ingestOpencode(s, oc, {
      host: "macpro",
      isProjectRoot: (p) => p === CWD,
      warn: (l) => warn.push(l),
    });
    expect(res.skipped).toBeNull();
    expect(res.touches).toBeGreaterThan(0);
    expect(warn).toEqual([]);
    expect(s.sessionFilesForPath(`${CWD}/docs/page.md`, 10)).toHaveLength(1);

    // Now a database with no `part` table at all: the usage rows still land and
    // the failure is a warn, not a throw.
    const bare = join(dir, "bare.db");
    const db = new Database(bare, { create: true });
    db.exec(`
      CREATE TABLE session (id text PRIMARY KEY, parent_id text, directory text, title text);
      CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created integer,
                            time_updated integer, data text);
    `);
    db.close();
    const s2 = store("bare-usage.db");
    const warn2: string[] = [];
    const res2 = ingestOpencode(s2, bare, { host: "macpro", warn: (l) => warn2.push(l) });
    expect(res2.skipped).toBeNull();
    expect(res2.touches).toBe(0);
    expect(warn2.join(" ")).toContain("file-touch read failed");
    s.close();
    s2.close();
  });
});

// ------------------------------------------------- the host label, at the tick

describe("opencodeSource: which machine an opencode snapshot's rows belong to", () => {
  const miniCfg = (opencodeDb: unknown): SyncConfig =>
    parseConfig(
      JSON.stringify({
        localHost: "mini",
        remotes: [{ host: "macpro", sshTarget: "rune@macpro:/Users/rune/.claude/projects/" }],
        opencodeDb,
      }),
    );

  test("the object form pins the host; the bare string keeps opencodeHostLabel", () => {
    expect(opencodeSource(miniCfg({ path: "/data/opencode/macpro.db", host: "macpro" }))).toEqual({
      path: "/data/opencode/macpro.db",
      host: "macpro",
    });
    // The v1 spelling on a mini-shaped config resolves to the label that names
    // THIS machine, which is exactly why the object form had to exist.
    expect(opencodeSource(miniCfg("/data/opencode/macpro.db"))).toEqual({
      path: "/data/opencode/macpro.db",
      host: "mini",
    });
    expect(opencodeSource(parseConfig("{}"))).toBeNull();
  });

  test("a host label the config does not know is REFUSED, not stored", () => {
    expect(() => opencodeSource(miniCfg({ path: "/x.db", host: "laptop" }))).toThrow(
      /not one of this config's host labels/,
    );
  });

  test("parseConfig rejects a malformed object and a typo'd key", () => {
    expect(() => parseConfig(JSON.stringify({ opencodeDb: { path: "/x.db" } }))).toThrow(
      /opencodeDb\.host/,
    );
    expect(() => parseConfig(JSON.stringify({ opencodeDb: { host: "macpro" } }))).toThrow(
      /opencodeDb\.path/,
    );
    expect(() =>
      parseConfig(JSON.stringify({ opencodeDb: { path: "/x.db", host: "macpro", hosts: "x" } })),
    ).toThrow(/has no key "hosts"/);
    expect(() => parseConfig(JSON.stringify({ opencodeDb: 7 }))).toThrow(/string or an object/);
  });

  test("THE TICK: a mini-shaped config files the snapshot under macpro", async () => {
    // Pinned at `startServer`'s own ingest — the tick that runs on the dashboard
    // host under launchd — rather than at `ingestSources`, because serve is the
    // seam where the ingesting machine's label would otherwise win.
    const oc = join(dir, "opencode.db");
    writeOpencodeDb(oc);
    const s = new SqliteStore(join(dir, "serve.db"), {
      host: "mini",
      knownHosts: ["mini", "macpro"],
    });
    const src = opencodeSource(miniCfg({ path: oc, host: "macpro" }))!;
    let running: RunningServer | null = null;
    try {
      running = await startServer({
        store: s,
        port: 0,
        host: "127.0.0.1",
        roots: [],
        heartbeatPath: null,
        intervalMinutes: 0,
        opencodeDbPath: src.path,
        opencodeHost: src.host,
      });
      const hosts = s.db
        .query("SELECT DISTINCT host FROM messages WHERE provider = 'opencode'")
        .all() as { host: string }[];
      expect(hosts).toEqual([{ host: "macpro" }]);
      // ...and the provenance rows the same tick wrote.
      const fileHosts = s.db
        .query("SELECT DISTINCT host FROM session_files")
        .all() as { host: string }[];
      expect(fileHosts).toEqual([{ host: "macpro" }]);
    } finally {
      running?.stop();
      s.close();
    }
  });

  test("THE TICK: the string form still files under the running host", async () => {
    const oc = join(dir, "opencode.db");
    writeOpencodeDb(oc);
    const s = new SqliteStore(join(dir, "serve-string.db"), {
      host: "mini",
      knownHosts: ["mini", "macpro"],
    });
    const src = opencodeSource(miniCfg(oc))!;
    let running: RunningServer | null = null;
    try {
      running = await startServer({
        store: s,
        port: 0,
        host: "127.0.0.1",
        roots: [],
        heartbeatPath: null,
        intervalMinutes: 0,
        opencodeDbPath: src.path,
        opencodeHost: src.host,
      });
      expect(
        s.db.query("SELECT DISTINCT host FROM messages WHERE provider = 'opencode'").all(),
      ).toEqual([{ host: "mini" }]);
    } finally {
      running?.stop();
      s.close();
    }
  });

  // The source-text grep that used to stand here is GONE. It asserted that
  // `src/main.ts` contained three literal strings, which a one-line reflow
  // escapes — proven by reintroducing this PR's headline defect with `make test`
  // green. `fix round 1 — a bad opencodeDb refuses BEFORE the store opens`
  // drives `serve` itself with an injected `startServer` instead.
});

// ------------------------------------------------------------------ the routes

describe("the four provenance routes", () => {
  let running: RunningServer;
  let base: string;
  let s: SqliteStore;

  beforeEach(async () => {
    s = store("routes.db");
    // Two sessions with real usage rows, so `cost` is `sessionDetail`'s own.
    const row = (sessionId: string, messageId: string, ts: string) =>
      s.upsert({
        dedupKey: `${messageId} r`,
        messageId,
        requestId: "r",
        timestamp: ts,
        model: "claude-opus-4-8",
        project: CWD,
        host: "macpro",
        sessionId,
        sourceFile: `/t/${sessionId}.jsonl`,
        input: 1000,
        output: 500,
        cacheRead: 0,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        agentId: null,
      });
    row("s1", "msg_0123456789012345678901", "2026-09-15T10:00:00.000Z");
    row("s2", "msg_0123456789012345678902", "2026-09-15T11:00:00.000Z");
    s.upsertSessionMeta({ sessionId: "s1", title: "wrote the page", createdAt: "2026-09-15T09:00:00.000Z" });

    s.upsertSessionFile({ ...FILE_ROW, sessionId: "s1", path: `${CWD}/docs/page.md`, op: "write" });
    s.upsertSessionFile({ ...FILE_ROW, sessionId: "s2", path: `${CWD}/docs/page.md`, op: "read", n: 1 });
    s.upsertSessionFile({ ...FILE_ROW, sessionId: "s2", path: `${CWD}/docs/other.md`, op: "bash", n: 1 });
    s.upsertSessionJira({ sessionId: "s1", key: "MEADOW-8045", refs: 3 });
    s.upsertSessionJira({ sessionId: "s2", key: "MEADOW-8045", refs: 1 });

    // Two merge-shaped events for ONE PR in one session — the normal shape —
    // plus a second repo with no `repoUrls` entry.
    const ev = (
      sessionId: string,
      kind: string,
      repo: string,
      prNumber: number | null,
      uuid: string,
      ts: string,
    ) =>
      s.upsertPipelineEvent({
        host: "macpro",
        sessionId,
        uuid,
        toolUseId: `tu-${uuid}`,
        seq: 0,
        timestamp: ts,
        project: CWD,
        kind: kind as never,
        prNumber,
        repo,
        quote: "gh pr merge",
        markersVersion: 1,
      });
    ev("s1", "squash-composed", "RuneLind/muninn", 548, "e1", "2026-09-15T10:10:00.000Z");
    ev("s1", "merge-cmd", "RuneLind/muninn", 548, "e2", "2026-09-15T10:11:00.000Z");
    ev("s2", "merge-cmd", "/repo/unmapped", 7, "e3", "2026-09-15T11:10:00.000Z");
    s.upsertMergeConfirm({
      project: "RuneLind/muninn",
      prNumber: 548,
      sha: "deadbeef",
      subject: "Clear every npm finding",
      confirmedAt: "2026-09-20T00:00:00.000Z",
    });

    running = await startServer({
      store: s,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      intervalMinutes: 0,
      repoUrls: { "RuneLind/muninn": "RuneLind/muninn" },
    });
    base = `http://127.0.0.1:${running.port}`;
  });
  afterEach(() => {
    running.stop();
    s.close();
  });

  const get = async (path: string) => {
    const res = await fetch(`${base}${path}`);
    return { status: res.status, body: (await res.json()) as any };
  };

  test("GET /api/files?path= returns the sessions with cost, and the ops beside them", async () => {
    const { body } = await get(`/api/files?path=${encodeURIComponent(`${CWD}/docs/page.md`)}`);
    expect(body.path).toBe(`${CWD}/docs/page.md`);
    expect(body.truncated).toBe(false);
    const byId = new Map<string, any>(body.sessions.map((x: any) => [x.sessionId, x]));
    expect([...byId.keys()].sort()).toEqual(["s1", "s2"]);
    expect(byId.get("s1").title).toBe("wrote the page");
    expect(byId.get("s1").ops).toEqual([
      { op: "write", agentId: null, firstTs: FILE_ROW.firstTs, lastTs: FILE_ROW.lastTs, n: 3 },
    ]);
    expect(byId.get("s2").ops[0].op).toBe("read");

    // THE ALIGNMENT CONTRACT (acceptance item 2): the cost this route reports
    // for a session is the number the drill-down reports for it.
    const detail = await get("/api/session?id=s1");
    const drilldown = detail.body.models.reduce((a: number, m: any) => a + m.costUSD, 0);
    expect(byId.get("s1").cost).toBeCloseTo(drilldown, 12);
    expect(byId.get("s1").cost).toBeGreaterThan(0);
  });

  test("every provenance route names a session by the display rule", async () => {
    // s1: a descriptive `/rename` name over its prompt title. s2: no prompt
    // title, renamed to its own folder's name, which never shows.
    s.upsertCustomTitle("s1", "page-writer");
    s.upsertCustomTitle("s2", "example");
    const titles = (rows: any[]) =>
      Object.fromEntries(rows.map((x: any) => [x.sessionId, x.title ?? null]));
    const want = { s1: "page-writer", s2: null };
    const path = await get(`/api/files?path=${encodeURIComponent(`${CWD}/docs/page.md`)}`);
    expect(titles(path.body.sessions)).toEqual(want);
    const jira = await get("/api/jira?key=MEADOW-8045");
    expect(titles(jira.body.sessions)).toEqual(want);
    const byIds = await get("/api/sessions-by-id?ids=s1,s2");
    expect(titles(byIds.body.sessions)).toEqual(want);
  });

  test("GET /api/files?root= sweeps a whole tree and reports its total", async () => {
    const { body } = await get(`/api/files?root=${encodeURIComponent(`${CWD}/docs`)}`);
    expect(body.root).toBe(`${CWD}/docs`);
    expect(body.total).toBe(3);
    expect(body.offset).toBe(0);
    expect(body.sessions).toHaveLength(3);
    // A trailing slash is the same request.
    const slashed = await get(`/api/files?root=${encodeURIComponent(`${CWD}/docs/`)}`);
    expect(slashed.body.total).toBe(3);
  });

  test("GET /api/files refuses both forms and neither", async () => {
    expect((await get("/api/files")).status).toBe(400);
    expect((await get("/api/files?path=/a&root=/b")).status).toBe(400);
  });

  test("GET /api/jira? returns the sessions and the issue's total cost", async () => {
    const { body } = await get("/api/jira?key=MEADOW-8045");
    expect(body.key).toBe("MEADOW-8045");
    expect(body.sessions.map((x: any) => [x.sessionId, x.refs])).toEqual([
      ["s1", 3],
      ["s2", 1],
    ]);
    const sum = body.sessions.reduce((a: number, x: any) => a + x.cost, 0);
    expect(body.totalCost).toBeCloseTo(sum, 12);
    expect(body.totalCost).toBeGreaterThan(0);
    expect((await get("/api/jira")).status).toBe(400);
    expect((await get("/api/jira?key=NOPE-1")).body.sessions).toEqual([]);
  });

  test("GET /api/sessions-by-id returns an unknown id as `missing`, not an error", async () => {
    const { status, body } = await get("/api/sessions-by-id?ids=s1,nope,s2");
    expect(status).toBe(200);
    expect(body.sessions.map((x: any) => x.sessionId)).toEqual(["s1", "nope", "s2"]);
    expect(body.sessions[1]).toEqual({ sessionId: "nope", missing: true });
    expect(body.sessions[0].cost).toBeGreaterThan(0);
    expect((await get("/api/sessions-by-id")).status).toBe(400);
  });

  test("GET /api/merges dedupes the two rows per PR, links the mapped repo, and nulls the rest", async () => {
    const { body } = await get("/api/merges?sessions=s1,s2");
    expect(body.merges).toHaveLength(2);
    const [mapped] = body.merges.filter((m: any) => m.sessionId === "s1");
    expect(mapped).toEqual({
      sessionId: "s1",
      repo: "RuneLind/muninn",
      prNumber: 548,
      url: "https://github.com/RuneLind/muninn/pull/548",
      subject: "Clear every npm finding",
      // The EVENT's timestamp, not merge_confirm's `confirmed_at` (2026-09-20),
      // which is when the refresher last scraped the repo.
      mergedAt: "2026-09-15T10:10:00.000Z",
      mergeOk: false,
      queued: false,
      // The ledger claims the row and reports no gate line for it; the merge is
      // after the standardization date, so the "no gate data" caveat does not
      // apply. See `test/provenance-facts.test.ts` for the gate union's cases.
      gate: { matched: true, gated: false, gatedBy: null, gates: {} },
      preStandardization: false,
    });
    const [unmapped] = body.merges.filter((m: any) => m.sessionId === "s2");
    // No `repoUrls` entry: a null link, never a guessed coordinate. And no
    // confirmation: a null subject, which means UNCONFIRMED.
    expect(unmapped.url).toBeNull();
    expect(unmapped.subject).toBeNull();
    expect((await get("/api/merges")).status).toBe(400);
    expect((await get("/api/merges?sessions=nope")).body.merges).toEqual([]);
  });
});

// ----------------------------------------------------------------- the backfill

describe("the one-shot backfill", () => {
  test("--limit parses, and rejects what is not a positive integer", () => {
    expect(parseLimit(["--config", "x", "--limit", "200"])).toEqual({
      limit: 200,
      opencode: false,
      replace: false,
      dryRun: false,
      rest: ["--config", "x"],
    });
    expect(parseLimit(["--limit=5"]).limit).toBe(5);
    expect(() => parseLimit(["--limit", "0"])).toThrow(/positive integer/);
    expect(() => parseLimit(["--limit", "x"])).toThrow(/positive integer/);
    expect(() => parseLimit(["--limit"])).toThrow(/positive integer/);
  });

  test("RESUMABILITY: two runs over one tree leave identical counts", () => {
    const root = join(dir, "projects");
    writeTranscripts(root);
    const oc = join(dir, "opencode.db");
    writeOpencodeDb(oc);
    const s = store("backfill.db");
    const roots = [{ dir: root, host: "macpro" }];
    const opencode = { path: oc, host: "macpro" };

    const first = backfill(s, roots, { opencode });
    const afterFirst = countTargets(s);
    expect(afterFirst.files).toBeGreaterThan(0);
    expect(afterFirst.jira).toBeGreaterThan(0);
    expect(first.filesWritten).toBe(afterFirst.files);

    const second = backfill(s, roots, { opencode });
    expect(countTargets(s)).toEqual(afterFirst);
    // ...and the second run wrote NOTHING, which is the stronger claim: the
    // counts could match while every row was rewritten with a doubled `n`.
    expect(second.filesWritten).toBe(0);
    expect(second.jiraWritten).toBe(0);
    expect(second.filesOffered).toBe(first.filesOffered);

    const rows = s.db
      .query("SELECT path, op, n FROM session_files ORDER BY path, op")
      .all() as { path: string; op: string; n: number }[];
    // Every count is still the first run's, not twice it.
    expect(rows.every((r) => r.n >= 1 && r.n <= 3)).toBe(true);
    s.close();
  });

  test("--limit bounds the walk, and a later unbounded run completes it", () => {
    const root = join(dir, "projects");
    writeTranscripts(root);
    const s = store("limited.db");
    const roots = [{ dir: root, host: "macpro" }];
    const bounded = backfill(s, roots, { limit: 1 });
    expect(bounded.files).toBe(1);
    const partial = countTargets(s);
    const full = backfill(s, roots, {});
    expect(full.files).toBe(2);
    expect(countTargets(s).files).toBeGreaterThan(partial.files);
    s.close();
  });

  test("a live ingest and a backfill agree about the same tree", () => {
    // The claim the shared extractor is FOR: a backfilled row and a scanned row
    // cannot differ, because both come from `sessionFilesFromEntry`.
    const root = join(dir, "projects");
    writeTranscripts(root);
    const scanned = store("scanned.db");
    makeScanner(scanned).scan([{ dir: root, host: "macpro" }]);
    const filled = store("filled.db");
    backfill(filled, [{ dir: root, host: "macpro" }], {});
    const dump = (s: SqliteStore) =>
      s.db
        .query("SELECT session_id, path, op, agent_id, first_ts, last_ts, n FROM session_files ORDER BY path, op")
        .all();
    expect(dump(filled)).toEqual(dump(scanned));
    scanned.close();
    filled.close();
  });
});

// ------------------------------------------------------------- the aggregation

describe("SessionFileAggregate: the per-read fold", () => {
  test("folds repeats into one row, widens the span and keeps the agent", () => {
    const agg = new SessionFileAggregate();
    const base = {
      sessionId: "s",
      provider: "claude",
      host: "macpro",
      path: "/p",
      op: "write" as const,
    };
    agg.addFile({ ...base, agentId: null, timestamp: "2026-09-15T10:00:00.000Z" });
    agg.addFile({ ...base, agentId: "a1", timestamp: "2026-09-15T09:00:00.000Z" });
    agg.addFile({ ...base, agentId: null, timestamp: "2026-09-15T11:00:00.000Z" });
    expect(agg.fileRows()).toEqual([
      {
        ...base,
        agentId: "a1",
        firstTs: "2026-09-15T09:00:00.000Z",
        lastTs: "2026-09-15T11:00:00.000Z",
        n: 3,
      },
    ]);
    agg.addJira({ sessionId: "s", key: "MEADOW-1" });
    agg.addJira({ sessionId: "s", key: "MEADOW-1" });
    expect(agg.jiraRows()).toEqual([{ sessionId: "s", key: "MEADOW-1", refs: 2 }]);
    expect(agg.size).toBe(2);
  });
});

// ===========================================================================
// FIX ROUND 1. Everything below pins a defect the review of a0286c8 found; the
// section is kept together so the round's evidence is readable as one block.
// ===========================================================================

describe("fix round 1 — the bash extractor's cwd", () => {
  const targets = (cmd: string, cwd: string | null = null) => bashWriteTargets(cmd, cwd);

  test("a `cd` earlier in the command moves the cwd a later relative target resolves against", () => {
    // MEASURED: 101 of 294 redirect targets on the corpus sit in a command that
    // `cd`s first, and the entry's own cwd filed them under the wrong worktree.
    expect(targets("cd /other/repo && echo x > docs/page.md", CWD)).toEqual([
      "/other/repo/docs/page.md",
    ]);
    expect(targets("cd /other/repo; echo x > docs/page.md", CWD)).toEqual([
      "/other/repo/docs/page.md",
    ]);
    // ...and the segments BEFORE the cd still resolve against the entry's cwd.
    expect(targets("echo a > first.md && cd /other/repo && echo b > second.md", CWD)).toEqual([
      "/repo/example/first.md",
      "/other/repo/second.md",
    ]);
  });

  test("a cd this cannot resolve REFUSES the relative targets after it", () => {
    // A relative cd, an unexpanded one, and a bare `cd` (the home directory)
    // all leave the cwd unknown. Storing `<entry cwd>/docs/page.md` then is a
    // path that names a real file somebody else's session wrote.
    expect(targets("cd sub && echo x > docs/page.md", CWD)).toEqual([]);
    expect(targets("cd $REPO && echo x > docs/page.md", CWD)).toEqual([]);
    expect(targets("cd && echo x > docs/page.md", CWD)).toEqual([]);
    expect(targets("cd - && echo x > docs/page.md", CWD)).toEqual([]);
    // An ABSOLUTE target is unaffected — it needs no cwd.
    expect(targets("cd sub && echo x > /abs/page.md", CWD)).toEqual(["/abs/page.md"]);
  });
});

describe("fix round 1 — what counts as a redirect", () => {
  const targets = (cmd: string, cwd: string | null = null) => bashWriteTargets(cmd, cwd);

  test("only a redirect OPERATOR redirects, not any word that ends in `>`", () => {
    // `t.endsWith(">")` filed the word after a quoted `>` as written. MEASURED
    // on the corpus as rows for `…/med`, `…/cmd`, `…/list` and `…/=`.
    expect(targets('grep "^>" README.md', CWD)).toEqual([]);
    expect(targets('echo "a -> b" cmd', CWD)).toEqual([]);
    expect(targets("echo \\> notes.md", CWD)).toEqual([]);
    // ...while the real operator still redirects.
    expect(targets("grep x README.md > out.md", CWD)).toEqual(["/repo/example/out.md"]);
  });

  test("`>|` is a redirection", () => {
    expect(targets("echo x >| /repo/example/page.md")).toEqual(["/repo/example/page.md"]);
  });

  test("punctuation and `~` are not paths this may resolve", () => {
    // Resolved as relative, `~` gave 115 corpus rows spelled
    // `<cwd>/~/source/…/log.md`. CWD names no home, so it is not expanded.
    expect(targets("echo x > ~/source/notes.md", CWD)).toEqual([]);
    expect(targets("echo x > ~", CWD)).toEqual([]);
    // Single-character junk a tokenizer walked into.
    expect(targets("echo x > =", CWD)).toEqual([]);
    expect(targets("echo x > ›", CWD)).toEqual([]);
    expect(targets("echo x > .", CWD)).toEqual([]);
    expect(targets("echo x > ..", CWD)).toEqual([]);
  });
});

describe("fix round 1 — the mv/cp and sed operand rules", () => {
  const targets = (cmd: string, cwd: string | null = null) => bashWriteTargets(cmd, cwd);

  test("a mv/cp with more than two operands, or a recursive one, names a DIRECTORY", () => {
    // Three operands means the last one is a directory whatever it is spelled
    // like, and `-r` means it is one even with two.
    expect(targets("mv /tmp/a.md /tmp/b.md /repo/example/docs", CWD)).toEqual([]);
    expect(targets("cp -r /tmp/tree /repo/example/docs", CWD)).toEqual([]);
    expect(targets("cp -R /tmp/tree /repo/example/docs", CWD)).toEqual([]);
    // Two operands and no recursion is still the shape that carries a file.
    expect(targets("mv -v /tmp/a.md /repo/example/page.md", CWD)).toEqual([
      "/repo/example/page.md",
    ]);
  });

  test("`sed -i` with several file operands records EVERY one of them", () => {
    expect(targets(`sed -i "" "s/a/b/" one.md two.md`, CWD)).toEqual([
      "/repo/example/one.md",
      "/repo/example/two.md",
    ]);
    expect(targets(`sed -i -e "s/a/b/" one.md two.md`, CWD)).toEqual([
      "/repo/example/one.md",
      "/repo/example/two.md",
    ]);
  });
});

describe("fix round 1 — a heredoc body is payload, not command text", () => {
  const targets = (cmd: string, cwd: string | null = null) => bashWriteTargets(cmd, cwd);

  test("a SMALL heredoc's body is skipped — the 8 KB scan bound is not what does it", () => {
    // The existing bound test uses a 20 KB payload, so it passes on the cap
    // alone. This one fits inside the cap: without a heredoc-aware tokenizer the
    // body's own `>` files a row, and its apostrophe opens a quote that swallows
    // the rest of the command.
    const cmd =
      `cat > /repo/example/page.md <<'EOF'\n` +
      `don't run: echo boom > /repo/example/OOPS.md\n` +
      `EOF\n` +
      `echo done > /repo/example/after.md`;
    expect(targets(cmd, CWD)).toEqual(["/repo/example/page.md", "/repo/example/after.md"]);
  });

  test("the redirect BESIDE a heredoc on the same line still counts", () => {
    const cmd = `cat <<EOF > /repo/example/page.md\nbody > /tmp/no.md\nEOF`;
    expect(targets(cmd, CWD)).toEqual(["/repo/example/page.md"]);
  });
});

describe("fix round 1 — the Claude tool inputs", () => {
  test("NotebookEdit reads `notebook_path`, which is the parameter it has", () => {
    const rows = sessionFilesFromEntry(
      assistantEntry([{ name: "NotebookEdit", input: { notebook_path: "/repo/example/nb.ipynb" } }]),
      ctx("/t/s-main.jsonl"),
    );
    expect(rows.map((r) => [r.op, r.path])).toEqual([["write", "/repo/example/nb.ipynb"]]);
  });

  test("a RELATIVE file_path resolves against the entry's cwd, like the bash op", () => {
    const rows = sessionFilesFromEntry(
      assistantEntry([{ name: "Write", input: { file_path: "docs/page.md" } }]),
      ctx("/t/s-main.jsonl"),
    );
    expect(rows.map((r) => r.path)).toEqual(["/repo/example/docs/page.md"]);
  });
});

describe("fix round 1 — the Jira key shape", () => {
  test("a key is matched case-insensitively and STORED uppercase", () => {
    // `meadow-8045` is the kode-wiki's own tag spelling and yielded nothing.
    expect(jiraKeysInText("ferdig med meadow-8045")).toEqual(["MEADOW-8045"]);
    expect(jiraKeysInText("Meadow-8045 and MEADOW-8045")).toEqual(["MEADOW-8045"]);
  });

  test("the boundaries are alphanumeric on both sides", () => {
    expect(jiraKeysInText("xMEADOW-2")).toEqual([]);
    expect(jiraKeysInText("MEADOW-5a")).toEqual([]);
    expect(jiraKeysInText("branch MEADOW-8045-fix")).toEqual(["MEADOW-8045"]);
    expect(jiraKeysInText("(MEADOW-3)")).toEqual(["MEADOW-3"]);
  });

  test("a key NESTED in a tool input is found, not only a top-level string", () => {
    const rows = jiraKeysFromEntry(
      assistantEntry([
        { name: "Task", input: { prompt: { brief: "fix meadow-99" }, files: ["MEADOW-100.md"] } },
      ]),
    );
    expect(rows.map((r) => r.key).sort()).toEqual(["MEADOW-100", "MEADOW-99"]);
  });
});

describe("fix round 1 — the opencode part reader", () => {
  /** An opencode database with the live one's INDEXES, so a plan test is honest. */
  function writeFixDb(path: string, parts: Array<[string, unknown, ("user" | "assistant")?]>): void {
    const db = new Database(path, { create: true });
    db.exec(`
      CREATE TABLE session (
        id text PRIMARY KEY, project_id text, parent_id text, slug text,
        directory text NOT NULL, title text, version text,
        time_created integer NOT NULL, time_updated integer NOT NULL);
      CREATE TABLE message (
        id text PRIMARY KEY, session_id text NOT NULL,
        time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
      CREATE TABLE part (
        id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL,
        time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
      CREATE INDEX part_message_id_id_idx ON part (message_id, id);
      CREATE INDEX message_session_time_created_id_idx ON message (session_id, time_created, id);
    `);
    db.query(
      "INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated) VALUES (?,?,?,?,?,?,?,?,?)",
    ).run("ses_root", "prj", null, "root", CWD, "Root", "0", 1788163200000, 1788163300000);
    db.query(
      "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?)",
    ).run("msg_a", "ses_root", 1788163201000, 1788163201000, JSON.stringify({ role: "assistant" }));
    db.query(
      "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?)",
    ).run("msg_u", "ses_root", 1788163201000, 1788163201000, JSON.stringify({ role: "user" }));
    const part = db.query(
      "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?,?)",
    );
    let i = 0;
    for (const [_name, data, role] of parts) {
      const msg = role === "user" ? "msg_u" : "msg_a";
      part.run(`p${i++}`, msg, "ses_root", 1788163201000, 1788163201000, JSON.stringify(data));
    }
    db.close();
  }
  const tool = (name: string, state: unknown) => ({ type: "tool", tool: name, state });

  test("a `/skill args` text part keeps the ARG key and drops the template's", () => {
    // The live shape: template, marker line, `Relative paths …` sentence, args.
    const oc = join(dir, "skill.db");
    writeFixDb(oc, [
      [
        "text",
        {
          type: "text",
          text:
            "# Create PR\nExample title: MEADOW-99998 Fiks noe\n\n" +
            "Base directory for this skill: /Users/x/.claude/skills/create-pr\n" +
            "Relative paths in this skill (e.g., scripts/, references/) are relative to this base directory.\n\n" +
            "MEADOW-99999 draft",
        },
        "user",
      ],
      // A part without the preamble is scanned whole, as before.
      ["text", { type: "text", text: "Base directory for this skill: MEADOW-99997 mid-thought" }, "user"],
      // The marker quoted mid-line is not a preamble, even with the next line.
      [
        "text",
        {
          type: "text",
          text:
            "MEADOW-99996 quoted: Base directory for this skill: /x\n" +
            "Relative paths in this skill (e.g., scripts/, references/) are relative to this base directory.",
        },
        "user",
      ],
      // A footer whose sentence differs from the exact one is not a footer.
      [
        "text",
        {
          type: "text",
          text:
            "MEADOW-99995 template\nBase directory for this skill: /x\n" +
            "Relative paths in this skill are relative to this base directory.\n\nargs",
        },
        "user",
      ],
    ]);
    expect(readOpencodeTouches(oc, { host: "macpro" }).jira.map((j) => j.key).sort()).toEqual([
      "MEADOW-99995",
      "MEADOW-99996",
      "MEADOW-99997",
      "MEADOW-99999",
    ]);
  });

  const footer = (base: string) =>
    `\nBase directory for this skill: ${base}\n` +
    "Relative paths in this skill (e.g., scripts/, references/) are relative to this base directory.\n";

  test("the Jira cut follows the LAST footer, the one the drill-down's typed tail follows", () => {
    // A prompt quoting a skill file carries the quoted footer before opencode's
    // own. Everything before the LAST footer is template, as `opencodeTypedTurn`
    // reads it.
    const text =
      "Review this:\n# Quoted\nMEADOW-99995 example" + footer("/h/.claude/skills/quoted") +
      "# Review\nMEADOW-99994 example" + footer("/h/.claude/skills/review") + "MEADOW-99993 tail";
    const oc = join(dir, "last.db");
    writeFixDb(oc, [["text", { type: "text", text }, "user"]]);
    expect(readOpencodeTouches(oc, { host: "macpro" }).jira.map((j) => j.key)).toEqual(["MEADOW-99993"]);
    expect(opencodeTypedTurn(text)).toEqual({ kind: "command", text: "/review MEADOW-99993 tail" });
  });

  test("an ASSISTANT text part carrying the footer is scanned whole", () => {
    // opencode writes the expansion under `role: user`; the model quoting a
    // skill back is its own prose.
    const text = "# Skill\nMEADOW-99992 example" + footer("/h/.claude/skills/x") + "MEADOW-99991 tail";
    const oc = join(dir, "asst.db");
    writeFixDb(oc, [["text", { type: "text", text }, "assistant"]]);
    expect(readOpencodeTouches(oc, { host: "macpro" }).jira.map((j) => j.key).sort()).toEqual([
      "MEADOW-99991",
      "MEADOW-99992",
    ]);
  });

  test("`patch` is not an opencode tool, so it records nothing", () => {
    // The registered set is apply_patch/edit/glob/grep/lsp/plan_exit/question/
    // read/skill/todowrite/webfetch/write. `patch` was never in it, and an entry
    // for a tool that does not exist reads as coverage this does not have.
    const oc = join(dir, "patch.db");
    writeFixDb(oc, [
      ["patch", tool("patch", { status: "completed", input: { filePath: `${CWD}/ghost.md` } })],
    ]);
    expect(readOpencodeTouches(oc, { host: "macpro" }).files).toEqual([]);
    expect(OPENCODE_TOOL_OPS.patch).toBeUndefined();
  });

  test("apply_patch: a DELETE is not a write, and a MOVE files the new path", () => {
    const oc = join(dir, "patch2.db");
    writeFixDb(oc, [
      [
        "apply_patch",
        tool("apply_patch", {
          status: "completed",
          time: { start: 1788163201000 },
          metadata: {
            files: [
              { filePath: `${CWD}/gone.md`, type: "delete" },
              { filePath: `${CWD}/old.md`, movePath: `${CWD}/new.md`, type: "move" },
              { filePath: `${CWD}/kept.md`, type: "update" },
            ],
          },
        }),
      ],
    ]);
    const { files } = readOpencodeTouches(oc, { host: "macpro" });
    expect(files.map((f) => f.path).sort()).toEqual([`${CWD}/kept.md`, `${CWD}/new.md`]);
  });

  test("one part contributes one Jira reference per key, like one Claude entry does", () => {
    // `refs` has to mean the same thing on both sides or the number is not
    // comparable: the Claude half dedupes per ENTRY (a Set), and this pushed one
    // touch per input FIELD, so a bash call naming its ticket in the command and
    // in the description counted two.
    const oc = join(dir, "jira.db");
    writeFixDb(oc, [
      [
        "bash",
        tool("bash", {
          status: "completed",
          time: { start: 1788163201000 },
          input: {
            command: "git checkout -b MEADOW-77-fix",
            description: "MEADOW-77 branch for MEADOW-77",
          },
        }),
      ],
    ]);
    expect(readOpencodeTouches(oc, { host: "macpro" }).jira).toEqual([
      { sessionId: "ses_root", key: "MEADOW-77" },
    ]);
  });

  test("a padded filePath is trimmed, like the Claude side trims", () => {
    const oc = join(dir, "pad.db");
    writeFixDb(oc, [
      [
        "write",
        tool("write", {
          status: "completed",
          time: { start: 1788163201000 },
          input: { filePath: `  ${CWD}/padded.md  ` },
        }),
      ],
    ]);
    expect(readOpencodeTouches(oc, { host: "macpro" }).files.map((f) => f.path)).toEqual([
      `${CWD}/padded.md`,
    ]);
  });

  test("the windowed read SEEKS the part table instead of scanning every blob", () => {
    // MEASURED on the live 30,652-part database: the old plan was `SCAN p` with
    // the `m.time_updated > ?` window applied AFTER the join, so every serve
    // tick put 98 MB of blobs through `json_extract` even when the window was
    // empty — 62.3 ms against 0.3 ms for the windowed plan.
    const oc = join(dir, "plan.db");
    writeFixDb(oc, []);
    const db = new Database(oc, { readonly: true });
    const plan = (db.query(`EXPLAIN QUERY PLAN ${OPENCODE_TOUCHES_SQL}`).all(0) as Array<{
      detail: string;
    }>).map((r) => r.detail);
    db.close();
    expect(plan.join(" | ")).toContain("SEARCH p USING INDEX part_message_id_id_idx");
    expect(plan.some((d) => /^SCAN p\b/.test(d))).toBe(false);
  });
});

describe("fix round 1 — /api/merges keys a merge the way the ledger keys it", () => {
  let running: RunningServer;
  let base: string;
  let s: SqliteStore;
  const CHECKOUT = "/repo/checkout/e2e";

  const ev = (
    kind: string,
    repo: string,
    prNumber: number | null,
    uuid: string,
    toolUseId: string,
    ts: string,
  ) =>
    s.upsertPipelineEvent({
      host: "macpro",
      sessionId: "s1",
      uuid,
      toolUseId,
      seq: 0,
      timestamp: ts,
      project: CWD,
      kind: kind as never,
      prNumber,
      repo,
      quote: "gh pr merge",
      markersVersion: 1,
    });

  beforeEach(async () => {
    s = store("merge-canon.db");
    // The corpus's own shape (session 0773d604…, PR 313): the composition names
    // the CHECKOUT PATH and the command names the GitHub COORDINATE, and only
    // the command is confirmed.
    ev("squash-composed", CHECKOUT, 313, "e1", "tu-1", "2026-07-31T12:21:41.959Z");
    ev("merge-cmd", "org/e2e", 313, "e2", "tu-2", "2026-07-31T13:59:58.892Z");
    ev("merge-ok", "org/e2e", 313, "e3", "tu-2", "2026-07-31T13:59:59.000Z");
    s.upsertMergeConfirm({
      project: "org/e2e",
      prNumber: 313,
      sha: "cafe",
      subject: "Land the e2e suite",
      confirmedAt: "2026-09-15T00:00:00.000Z",
    });
    running = await startServer({
      store: s,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      intervalMinutes: 0,
      repoPaths: { "org/e2e": CHECKOUT },
      repoUrls: { "org/e2e": "org/e2e" },
    });
    base = `http://127.0.0.1:${running.port}`;
  });
  afterEach(() => {
    running.stop();
    s.close();
  });

  const get = async (path: string) => {
    const res = await fetch(`${base}${path}`);
    return { status: res.status, body: (await res.json()) as any };
  };

  test("two spellings of ONE repo fold into one row, with the url and the confirmation", async () => {
    const { body } = await get("/api/merges?sessions=s1");
    expect(body.merges).toHaveLength(1);
    expect(body.merges[0]).toEqual({
      sessionId: "s1",
      // The CANONICAL key — `stripWorktree` then the `repoPaths` alias map,
      // which is what `buildPipelineLedger` files the same merge under.
      repo: CHECKOUT,
      prNumber: 313,
      url: "https://github.com/org/e2e/pull/313",
      // The confirmation is keyed on `canon(project)` too, so a confirm written
      // under the coordinate reaches an event written under the path.
      subject: "Land the e2e suite",
      mergedAt: "2026-07-31T12:21:41.959Z",
      mergeOk: true,
      queued: false,
      // The gate half (see `test/provenance-facts.test.ts` for its own cases):
      // this session stated no gate line, so the ledger's row for the merge is
      // matched and ungated. 2026-07-31 is two days AFTER the gate phrases were
      // standardized, so the "no gate data before that date" caveat does not
      // apply to it.
      gate: { matched: true, gated: false, gatedBy: null, gates: {} },
      preStandardization: false,
    });
  });

  test("a WORKTREE copy of the checkout is the same repo", async () => {
    ev(
      "merge-cmd",
      `${CHECKOUT}/.claude/worktrees/agent-7`,
      313,
      "e4",
      "tu-4",
      "2026-07-31T14:10:00.000Z",
    );
    const { body } = await get("/api/merges?sessions=s1");
    expect(body.merges).toHaveLength(1);
    expect(body.merges[0].repo).toBe(CHECKOUT);
  });

  test("two merges with NO pr number stay two rows", () => {
    const s2 = store("merge-bare.db");
    const bare = (uuid: string, toolUseId: string, ts: string) =>
      s2.upsertPipelineEvent({
        host: "macpro",
        sessionId: "s9",
        uuid,
        toolUseId,
        seq: 0,
        timestamp: ts,
        project: CWD,
        kind: "merge-cmd" as never,
        prNumber: null,
        repo: CHECKOUT,
        quote: "gh pr merge",
        markersVersion: 1,
      });
    bare("b1", "tu-b1", "2026-07-31T10:00:00.000Z");
    bare("b2", "tu-b2", "2026-07-31T11:00:00.000Z");
    // `dedupeMerges` falls back to the BLOCK key when `pr_number` is null, so
    // two unrelated merges cannot collapse into one row that claims to be both.
    expect(s2.mergesForSessions(["s9"])).toHaveLength(2);
    s2.close();
  });

  test("/api/merges and /api/sessions-by-id say when they capped the id list", async () => {
    const { body } = await get("/api/merges?sessions=s1");
    expect(body.limit).toBe(SESSION_IDS_MAX);
    expect(body.truncated).toBe(false);
    const many = Array.from({ length: SESSION_IDS_MAX + 5 }, (_, i) => `x${i}`).join(",");
    expect((await get(`/api/merges?sessions=${many}`)).body.truncated).toBe(true);
    const byId = await get(`/api/sessions-by-id?ids=${many}`);
    expect(byId.body.truncated).toBe(true);
    expect(byId.body.sessions).toHaveLength(SESSION_IDS_MAX);
  });
});

describe("fix round 1 — the provenance routes' remaining edges", () => {
  let running: RunningServer;
  let base: string;
  let s: SqliteStore;

  beforeEach(async () => {
    s = store("routes-edges.db");
    for (let i = 0; i < 5; i++) {
      s.upsertSessionFile({
        ...FILE_ROW,
        sessionId: `s${i}`,
        n: 1,
        firstTs: `2026-09-15T10:0${i}:00.000Z`,
        lastTs: `2026-09-15T10:0${i}:00.000Z`,
      });
    }
    s.upsertSessionJira({ sessionId: "s0", key: "MEADOW-8045", refs: 2 });
    running = await startServer({
      store: s,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      intervalMinutes: 0,
    });
    base = `http://127.0.0.1:${running.port}`;
  });
  afterEach(() => {
    running.stop();
    s.close();
  });

  const get = async (path: string) => {
    const res = await fetch(`${base}${path}`);
    return { status: res.status, body: (await res.json()) as any };
  };

  test("/api/files?path= HONOURS offset — it was parsed and thrown away", async () => {
    const p = encodeURIComponent(FILE_ROW.path);
    const all = await get(`/api/files?path=${p}`);
    expect(all.body.sessions).toHaveLength(5);
    expect(all.body.offset).toBe(0);
    const skipped = await get(`/api/files?path=${p}&offset=2`);
    expect(skipped.body.offset).toBe(2);
    expect(skipped.body.sessions).toHaveLength(3);
    // `last_ts DESC`, so an offset drops the NEWEST touches first.
    expect(skipped.body.sessions.map((x: any) => x.sessionId)).toEqual(["s2", "s1", "s0"]);
  });

  test("a session with no messages left is flagged `missing`, not costed at 0", async () => {
    const files = await get(`/api/files?path=${encodeURIComponent(FILE_ROW.path)}`);
    expect(files.body.sessions.every((x: any) => x.missing === true)).toBe(true);
    const jira = await get("/api/jira?key=MEADOW-8045");
    expect(jira.body.sessions[0].missing).toBe(true);
    // ...and a fabricated 0 does not enter the accounting total.
    expect(jira.body.totalCost).toBe(0);
    expect(jira.body.costedSessions).toBe(0);
  });

  test("/api/jira normalizes the key and refuses what is not one", async () => {
    // The kode-wiki's own tag spelling reaches the same rows as the uppercase
    // one — the table stores uppercase.
    const lower = await get("/api/jira?key=meadow-8045");
    expect(lower.body.key).toBe("MEADOW-8045");
    expect(lower.body.sessions.map((x: any) => x.sessionId)).toEqual(["s0"]);
    expect((await get("/api/jira?key=%20meadow-8045%20")).body.key).toBe("MEADOW-8045");
    // Not a key shape at all: a 400 rather than an empty answer that reads as
    // "this issue cost nothing".
    expect((await get("/api/jira?key=not+a+key")).status).toBe(400);
    expect((await get("/api/jira?key=MEADOW")).status).toBe(400);
    expect((await get("/api/jira?key=-5")).status).toBe(400);
  });

  test("/api/jira reports its own cap rather than under-reporting totalCost in silence", async () => {
    const s2 = store("jira-cap.db");
    for (let i = 0; i <= JIRA_SESSIONS_LIMIT; i++) {
      s2.upsertSessionJira({ sessionId: `j${i}`, key: "MEADOW-1", refs: 1 });
    }
    const r = await startServer({
      store: s2,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      intervalMinutes: 0,
    });
    try {
      const res = await fetch(`http://127.0.0.1:${r.port}/api/jira?key=MEADOW-1`);
      const body = (await res.json()) as any;
      expect(body.limit).toBe(JIRA_SESSIONS_LIMIT);
      expect(body.truncated).toBe(true);
      expect(body.sessions).toHaveLength(JIRA_SESSIONS_LIMIT);
    } finally {
      r.stop();
      s2.close();
    }
  });

  test("an empty root prefix is a bug, not a query that matches nothing", () => {
    // String.fromCharCode(NaN) made the upper bound U+0000, so the range matched
    // nothing and the caller read "no session touched anything".
    expect(() => s.sessionFilesUnderRoot("", 10, 0)).toThrow(/prefix/i);
    expect(() => s.sessionFilesUnderRootCount("")).toThrow(/prefix/i);
  });
});

describe("fix round 1 — a bad opencodeDb refuses BEFORE the store opens", () => {
  /** A mini-shaped deployment written to disk, so `serve` loads it for real. */
  function writeCfg(opencodeDb: unknown): { cfgPath: string; dbPath: string } {
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    const cfgPath = join(dir, "claude-usage.json");
    // NO `hostAliases` here on purpose: `opencodeHostLabel` resolves the machine
    // the test runs on through that map, so a config carrying one would make the
    // string-form assertion below say `macpro` on the laptop and `mini` on the
    // mini. With none, neither machine's raw hostname is a known label and both
    // fall back to `localHost`.
    writeFileSync(
      cfgPath,
      JSON.stringify({
        localHost: "mini",
        localRoot: home,
        remotes: [{ host: "macpro", sshTarget: "macpro:.claude/projects/", root: join(dir, "rem") }],
        opencodeDb,
      }),
    );
    return { cfgPath, dbPath: join(dir, "never-opened.db") };
  }

  class Exited extends Error {
    constructor(readonly code: number) {
      super(`exit ${code}`);
    }
  }
  const exit = ((code: number) => {
    throw new Exited(code);
  }) as (code: number) => never;

  test("an unknown host label is ONE line and exit 1, with no database opened", async () => {
    const { cfgPath, dbPath } = writeCfg({ path: join(dir, "oc.db"), host: "laptop" });
    const errs: string[] = [];
    const realError = console.error;
    console.error = (...a: unknown[]) => void errs.push(a.join(" "));
    let code: number | null = null;
    try {
      await serve(["--config", cfgPath, "--db", dbPath, "--port", "0"], {
        exit,
        startServer: (() => {
          throw new Error("startServer must not be reached");
        }) as never,
      });
    } catch (e) {
      if (e instanceof Exited) code = e.code;
      else throw e;
    } finally {
      console.error = realError;
    }
    expect(code).toBe(1);
    // A DIRECTED LINE, not a stack trace: under the serve LaunchAgent a throw is
    // a KeepAlive loop printing a stack every few seconds — the exact shape
    // `assertNarrowRoots` exists to keep out.
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain("config.opencodeDb.host");
    expect(errs[0]).toContain("hostAliases");
    expect(errs[0]).not.toContain("\n");
    // ...and the refusal happens before ANY database is opened, so a pod that
    // crash-loops on this has not migrated a schema on the way past.
    expect(existsSync(dbPath)).toBe(false);
  });

  test("a RAW machine name resolves through hostAliases, like the string form does", () => {
    const cfg = parseConfig(
      JSON.stringify({
        localHost: "mini",
        hostAliases: { "example-laptop": "macpro" },
        remotes: [{ host: "macpro", sshTarget: "macpro:x/" }],
        opencodeDb: { path: "/x.db", host: "example-laptop" },
      }),
    );
    // The string form has always resolved the raw hostname through this map;
    // the object form refused it and steered the operator toward inventing a
    // `remotes[]` entry for a machine that already has one.
    expect(opencodeSource(cfg)).toEqual({ path: "/x.db", host: "macpro" });
  });

  test("`serve` hands startServer the RESOLVED source, both spellings", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const fake = (async (o: Record<string, unknown>) => {
      seen.push(o);
      (o.store as SqliteStore).close();
      return { url: "http://127.0.0.1:0", port: 0, stop: () => {} };
    }) as never;
    const oc = join(dir, "oc.db");
    writeFileSync(oc, "");

    const objCfg = writeCfg({ path: oc, host: "macpro" });
    await serve(["--config", objCfg.cfgPath, "--db", join(dir, "a.db"), "--port", "0"], {
      exit,
      startServer: fake,
    });
    expect(seen[0]!.opencodeDbPath).toBe(oc);
    expect(seen[0]!.opencodeHost).toBe("macpro");

    rmSync(objCfg.cfgPath);
    const strCfg = writeCfg(oc);
    await serve(["--config", strCfg.cfgPath, "--db", join(dir, "b.db"), "--port", "0"], {
      exit,
      startServer: fake,
    });
    // The bare string keeps `opencodeHostLabel` — on this config that is the
    // label of the machine RUNNING the ingest, which is what the object form
    // exists to override.
    expect(seen[1]!.opencodeHost).toBe("mini");
  });

  test("the opencode line names the host on every verb, not just the path", () => {
    const cfg = parseConfig(
      JSON.stringify({
        localHost: "mini",
        remotes: [{ host: "macpro", sshTarget: "macpro:x/" }],
        opencodeDb: { path: "/srv/macpro.db", host: "macpro" },
      }),
    );
    expect(
      opencodeLine(opencodeSource(cfg), { claude: 0, opencode: 3, opencodeSkipped: null, opencodePipeline: 0 }, 12),
    ).toBe("opencode message rows: 12 total, 3 new (/srv/macpro.db as host macpro)");
  });
});

describe("fix round 1 — the opencodeDb config shapes", () => {
  test("the object form's path is absolutized against the CONFIG FILE's directory", () => {
    // The deployed operator step writes a RELATIVE path
    // (`data/opencode/macpro.db`), so this is the only thing between it and a
    // path resolved against whichever directory launchd happened to start in.
    const cfgDir = join(dir, "deploy");
    mkdirSync(cfgDir, { recursive: true });
    const cfgPath = join(cfgDir, "claude-usage.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        localHost: "mini",
        remotes: [{ host: "macpro", sshTarget: "macpro:x/" }],
        opencodeDb: { path: "data/opencode/macpro.db", host: "macpro" },
      }),
    );
    const cfg = loadConfig(cfgPath)!;
    expect(typeof cfg.opencodeDb).toBe("object");
    expect((cfg.opencodeDb as { path: string }).path).toBe(
      join(cfgDir, "data/opencode/macpro.db"),
    );
    expect(opencodeSource(cfg)!.path).toBe(join(cfgDir, "data/opencode/macpro.db"));
  });

  test("an EMPTY opencodeDb is refused, not silently no-opencode", () => {
    // `""` passed the string branch and then read as "no database configured",
    // so a config that meant to name one ingested nothing and said nothing.
    expect(() => parseConfig(JSON.stringify({ opencodeDb: "" }))).toThrow(/opencodeDb/);
  });
});

describe("fix round 1 — the sinks, the migration and the backfill's bounds", () => {
  test("the two SESSION-FILE SINKS agree field for field on one tree", () => {
    // The Map sink's docblock claimed "the differential test compares the two
    // sinks' output directly". No such test existed — the one that did compares
    // two SQLITE stores (a scan against a backfill), which never runs the Map
    // sink at all. This is that test.
    const root = join(dir, "projects");
    writeTranscripts(root);
    // A SECOND FILE RE-OFFERING ONE KEY, so the conflict rules are in play and
    // not just the insert path: the two sinks fold per read, so a (session,
    // path, op) that appears in two files reaches each sink twice. Without this
    // the `n` rule — MAX on both sides, never a sum — is never exercised and
    // this test cannot tell the two sinks apart on the field most likely to
    // drift.
    writeFileSync(
      join(root, "-repo-example", "s-main-again.jsonl"),
      `${JSON.stringify({
        type: "assistant",
        uuid: "u9",
        sessionId: "s-main",
        timestamp: "2026-09-15T10:30:00.000Z",
        cwd: CWD,
        requestId: "req_9",
        message: {
          id: "msg_0123456789012345678999",
          usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0 },
          model: "claude-opus-4-8",
          role: "assistant",
          content: [
            { type: "tool_use", id: "t9", name: "Read", input: { file_path: `${CWD}/docs/page.md` } },
          ],
        },
      })}\n`,
    );
    const sqlite = store("sink-sqlite.db");
    makeScanner(sqlite).scan([{ dir: root, host: "macpro" }]);
    const inMemory = new UsageScanner();
    inMemory.scan([{ dir: root, host: "macpro" }]);

    const fromSqlite = (
      sqlite.db
        .query(
          `SELECT session_id, provider, host, agent_id, path, op, first_ts, last_ts, n
             FROM session_files ORDER BY session_id, path, op`,
        )
        .all() as Array<Record<string, unknown>>
    ).map((r) => ({
      sessionId: r.session_id,
      provider: r.provider,
      host: r.host,
      agentId: r.agent_id,
      path: r.path,
      op: r.op,
      firstTs: r.first_ts,
      lastTs: r.last_ts,
      n: r.n,
    }));
    const fromMap = [...inMemory.sessionFiles.values()].sort((a, b) =>
      `${a.sessionId}${a.path}${a.op}` < `${b.sessionId}${b.path}${b.op}` ? -1 : 1,
    );
    expect(fromMap.length).toBeGreaterThan(0);
    expect(fromMap).toEqual(fromSqlite as never);

    const jiraSqlite = sqlite.db
      .query("SELECT session_id AS sessionId, key, refs FROM session_jira ORDER BY session_id, key")
      .all();
    const jiraMap = [...inMemory.sessionJira.values()].sort((a, b) =>
      `${a.sessionId}${a.key}` < `${b.sessionId}${b.key}` ? -1 : 1,
    );
    expect(jiraMap).toEqual(jiraSqlite as never);
    sqlite.close();
  });

  test("a sink that THROWS costs one file's provenance, not the file forever", () => {
    // The opencode half already catches here; the Claude half did not, so a
    // throwing sink left the cursor unset and the same file was re-read on every
    // tick for the rest of time.
    const root = join(dir, "projects");
    writeTranscripts(root);
    const s = store("throwing-sink.db");
    const warn: string[] = [];
    const scanner = makeScanner(s, undefined, undefined, {
      warn: (l) => warn.push(l),
      sessionFiles: {
        upsertSessionFile() {
          throw new Error("disk full");
        },
        upsertSessionJira() {
          throw new Error("disk full");
        },
      },
    });
    scanner.scan([{ dir: root, host: "macpro" }]);
    // The usage rows landed...
    expect(s.count()).toBeGreaterThan(0);
    // ...the cursors moved, so the next tick reads appended bytes only...
    expect((s.db.query("SELECT COUNT(*) AS n FROM cursors").get() as { n: number }).n)
      .toBeGreaterThan(0);
    // ...and the failure is on the record.
    expect(warn.join(" ")).toContain("disk full");
    s.close();
  });

  test("both provenance tables are WITHOUT ROWID, on a fresh DB and a migrated one", () => {
    // 12.9 MB of the corpus footprint, measured — see `SESSION_FILES_SQL`. The
    // pin is behavioural rather than a SQL-text grep: a WITHOUT ROWID table has
    // no `rowid` column to select.
    const fresh = store("without-rowid.db");
    for (const t of ["session_files", "session_jira"]) {
      expect(() => fresh.db.query(`SELECT rowid FROM ${t} LIMIT 1`).all()).toThrow(/rowid/i);
    }
    fresh.close();
  });

  test("migration 12 adds the two tables to a database at 11 and touches no cursor", () => {
    // WHAT THIS PINS is the version advance and the cursor survival, not the
    // `CREATE TABLE` itself: `SCHEMA` runs on every open before any post-schema
    // step and carries the same `SESSION_FILES_SQL`, so the tables would exist
    // even if this migration's body did nothing. The advance is what
    // `assertSchemaCurrent` and the backfill's gate read, and the cursors are
    // what a migration must never clear (2026-07-07).
    const path = join(dir, "migrate12.db");
    const first = new SqliteStore(path, { host: "macpro", knownHosts: ["mini", "macpro"] });
    first.set("/t/a.jsonl", { offset: 10, size: 10, mtimeMs: 1 });
    first.close();
    // Wind it back to the state a deployed database is in before this PR.
    const raw = new Database(path);
    raw.exec("DROP TABLE session_files; DROP TABLE session_jira; PRAGMA user_version = 11;");
    raw.close();

    const migrated = new SqliteStore(path, { host: "macpro", knownHosts: ["mini", "macpro"] });
    expect(
      (migrated.db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(SqliteStore.latestVersion());
    expect(countTargets(migrated)).toEqual({ files: 0, jira: 0 });
    // The cursors are the thing a migration must never clear: clearing them
    // replays all of history through every sink, host relabelling included.
    expect(migrated.db.query("SELECT file, offset FROM cursors").all()).toEqual([
      { file: "/t/a.jsonl", offset: 10 },
    ]);
    migrated.close();
  });

  test("--limit bounds the OPENCODE half too, and says that it did", () => {
    // 81% of a `--limit 300` run's rows came from the opencode read, which
    // `--limit` did not bound at all: the flag exists so a first run can be
    // watched, and it was watching an unbounded one.
    const root = join(dir, "projects");
    writeTranscripts(root);
    const oc = join(dir, "opencode.db");
    writeOpencodeDb(oc);
    const s = store("limit-oc.db");
    const bounded = backfill(s, [{ dir: root, host: "macpro" }], {
      limit: 1,
      opencode: { path: oc, host: "macpro" },
    });
    expect(bounded.opencodeFiles).toBeNull();
    expect(bounded.opencodeSkipped).toContain("--limit");

    const asked = backfill(s, [{ dir: root, host: "macpro" }], {
      limit: 1,
      opencode: { path: oc, host: "macpro" },
      opencodeUnderLimit: true,
    });
    expect(asked.opencodeSkipped).toBeNull();
    expect(asked.opencodeFiles).toBeGreaterThan(0);
    s.close();
  });

  test("the summary counts opencode rows ONCE, in the same unit as the rest", () => {
    // They were added into `filesOffered`/`jiraOffered` AND printed again as a
    // third number that is their SUM — so the line said 100 + 20 + 120.
    const root = join(dir, "projects");
    writeTranscripts(root);
    const oc = join(dir, "opencode.db");
    writeOpencodeDb(oc);
    const s = store("summary-oc.db");
    const transcriptOnly = backfill(s, [{ dir: root, host: "macpro" }], {});
    const s2 = store("summary-oc2.db");
    const withOpencode = backfill(s2, [{ dir: root, host: "macpro" }], {
      opencode: { path: oc, host: "macpro" },
    });
    expect(withOpencode.filesOffered).toBe(transcriptOnly.filesOffered);
    expect(withOpencode.jiraOffered).toBe(transcriptOnly.jiraOffered);
    // THE EXACT COUNTS, not `> 0`: the claim is about the UNIT each number is
    // in, and `agg.fileRows().length` -> `agg.size` (files plus Jira, the very
    // conflation this test is named for) survived the loose assertion.
    expect(withOpencode.opencodeFiles).toBe(4);
    expect(withOpencode.opencodeJira).toBe(2);
    s.close();
    s2.close();
  });

  test("--opencode is a flag of this script, parsed beside --limit", () => {
    expect(parseLimit(["--config", "x", "--limit", "200", "--opencode"])).toEqual({
      limit: 200,
      opencode: true,
      replace: false,
      dryRun: false,
      rest: ["--config", "x"],
    });
  });
});

describe("fix round 1 — the untested branches", () => {
  test("an fd prefix is eaten by the redirect, not filed as a file called `2`", () => {
    expect(bashWriteTargets("cat x | tee out.md 2> err.log", CWD)).toEqual([
      "/repo/example/out.md",
      "/repo/example/err.log",
    ]);
    expect(bashWriteTargets("cat x | tee out.md 2> err.log", CWD)).not.toContain(
      "/repo/example/2",
    );
  });

  test("/api/files?path= says when it capped, and the cap is FILES_PATH_LIMIT", async () => {
    const s = store("path-cap.db");
    for (let i = 0; i <= FILES_PATH_LIMIT; i++) {
      s.upsertSessionFile({ ...FILE_ROW, sessionId: `c${i}`, n: 1 });
    }
    const r = await startServer({
      store: s,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      intervalMinutes: 0,
    });
    try {
      const res = await fetch(
        `http://127.0.0.1:${r.port}/api/files?path=${encodeURIComponent(FILE_ROW.path)}`,
      );
      const body = (await res.json()) as any;
      // The VALUE too, not only "whatever the constant says": read back through
      // the constant alone, this assertion survives the cap being widened to the
      // `?root=` one, which is the mistake it exists to catch.
      expect(FILES_PATH_LIMIT).toBe(500);
      expect(body.limit).toBe(FILES_PATH_LIMIT);
      expect(body.truncated).toBe(true);
      expect(body.sessions).toHaveLength(FILES_PATH_LIMIT);
    } finally {
      r.stop();
      s.close();
    }
  });

  test("the facts block carries the provider and EVERY host a session ran on", async () => {
    const s = store("facts.db");
    const row = (messageId: string, host: string) =>
      s.upsert({
        dedupKey: `${messageId} r`,
        messageId,
        requestId: "r",
        timestamp: "2026-09-15T10:00:00.000Z",
        model: "claude-opus-4-8",
        project: CWD,
        host,
        sessionId: "multi",
        sourceFile: "/t/multi.jsonl",
        input: 100,
        output: 50,
        cacheRead: 0,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        agentId: null,
      });
    row("msg_0123456789012345678911", "macpro");
    row("msg_0123456789012345678912", "mini");
    const r = await startServer({
      store: s,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      intervalMinutes: 0,
    });
    try {
      const res = await fetch(`http://127.0.0.1:${r.port}/api/sessions-by-id?ids=multi`);
      const body = (await res.json()) as any;
      const [f] = body.sessions;
      expect(f.provider).toBe("claude");
      expect([...f.hosts].sort()).toEqual(["macpro", "mini"]);
      // `host` is the first of them — a scalar for a caller that wants one.
      expect(f.hosts).toContain(f.host);
      expect(f.messages).toBe(2);
    } finally {
      r.stop();
      s.close();
    }
  });
});

// ===========================================================================
// FIX ROUND 2, and the LAST one. Everything below pins a defect the independent
// verify pass of fix round 1 reported against a2b14e2. The section is kept
// together so the round's evidence is readable as one block.
// ===========================================================================

describe("fix round 2 — the opencodeDb refusal says WHICH of the two checks failed", () => {
  test("an unknown label no alias touches: the label, the known set, and no alias claim", () => {
    const cfg = parseConfig(
      JSON.stringify({
        localHost: "mini",
        remotes: [{ host: "macpro", sshTarget: "rune@macpro:/Users/rune/.claude/projects/" }],
        opencodeDb: { path: "/x.db", host: "laptop" },
      }),
    );
    let msg = "";
    try {
      opencodeSource(cfg);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain('config.opencodeDb.host "laptop" is not one of this config\'s host labels');
    expect(msg).toContain("(mini, macpro)");
    expect(msg).toContain("hostAliases does not map it");
    // The OTHER message must not be what an unaliased label gets.
    expect(msg).not.toContain("resolves through hostAliases");
  });

  test("an alias whose TARGET is unknown reports the RESOLVED host, not the raw label", () => {
    // Reproduced by the verify pass of a2b14e2: `localHost: example-laptop`,
    // `hostAliases: { example-laptop: macpro }`, no remotes. The old message
    // named the RAW label, listed that same label among the ones it accepts,
    // and said hostAliases mapped it to nothing — three claims that cannot all
    // be true at once, and none of which names the actual failure (the alias
    // TARGET is not a label this config knows).
    const cfg = parseConfig(
      JSON.stringify({
        localHost: "example-laptop",
        remotes: [],
        hostAliases: { "example-laptop": "macpro" },
        opencodeDb: { path: "/x.db", host: "example-laptop" },
      }),
    );
    let msg = "";
    try {
      opencodeSource(cfg);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain('"example-laptop" resolves through hostAliases to "macpro"');
    expect(msg).toContain("is not one of this config's host labels");
    expect(msg).not.toContain("maps it to nothing");
    // The RAW label is not what is missing: it IS `localHost`, so it is in the
    // accepted set the message prints. Reporting it as the unknown one BESIDE a
    // list that contains it is what made the old line self-contradicting.
    expect(msg).not.toContain('"example-laptop" is not one of');
    expect(msg).toContain('to "macpro", which is not one of');
  });
});

describe("fix round 2 — /api/merges ORs mergeOk across rows in BOTH directions", () => {
  test("a LATER row with merge_ok 0 does not clear an earlier confirmed merge", () => {
    // `prev.mergeOk = prev.mergeOk || !!r.mergeOk` rewritten to
    // `= !!r.mergeOk` passed the whole suite: on this corpus the
    // `squash-composed` (merge_ok 0) always sorts BEFORE the `merge-cmd`
    // (merge_ok 1), so last-wins and OR agree everywhere. A re-run of
    // `gh pr merge` on an already-merged PR is the shape that tells them
    // apart — a later command with its own tool_use_id and no merge-ok.
    const s = store("merge-or.db");
    const ev = (kind: string, uuid: string, toolUseId: string, ts: string) =>
      s.upsertPipelineEvent({
        host: "macpro",
        sessionId: "sOr",
        uuid,
        toolUseId,
        seq: 0,
        timestamp: ts,
        project: CWD,
        kind: kind as never,
        prNumber: 207,
        repo: "org/repo",
        quote: "gh pr merge",
        markersVersion: 1,
      });
    ev("merge-cmd", "m1", "tu-ok", "2026-09-15T10:00:00.000Z");
    ev("merge-ok", "m2", "tu-ok", "2026-09-15T10:00:01.000Z");
    // ...and then the re-run, LATER, which never got a merge-ok of its own.
    ev("merge-cmd", "m3", "tu-late", "2026-09-15T11:00:00.000Z");

    const raw = s.db
      .query(
        `SELECT timestamp, merge_ok AS mergeOk FROM pipeline_merge_event
          WHERE session_id = 'sOr' ORDER BY timestamp`,
      )
      .all() as Array<{ timestamp: string; mergeOk: number }>;
    // The fixture is only evidence while the LAST row is the unconfirmed one.
    expect(raw.map((r) => r.mergeOk)).toEqual([1, 0]);

    const merges = s.mergesForSessions(["sOr"]);
    expect(merges).toHaveLength(1);
    expect(merges[0]!.mergeOk).toBe(true);
    s.close();
  });
});

describe("fix round 2 — the cd tracker's whole state space", () => {
  const targets = (cmd: string, cwd: string | null = CWD) => bashWriteTargets(cmd, cwd);

  test("ABSOLUTE cd moves the base; RELATIVE, bare, `cd -`, `$VAR` and `~` refuse it", () => {
    expect(targets("cd /other/repo && echo x > docs/page.md")).toEqual([
      "/other/repo/docs/page.md",
    ]);
    expect(targets("cd sub && echo x > docs/page.md")).toEqual([]);
    expect(targets("cd && echo x > docs/page.md")).toEqual([]);
    expect(targets("cd - && echo x > docs/page.md")).toEqual([]);
    expect(targets("cd $REPO && echo x > docs/page.md")).toEqual([]);
    // CWD (`/repo/example`) names no home, so `~` is not expanded.
    expect(targets("cd ~ && echo x > docs/page.md")).toEqual([]);
    expect(targets("cd ~/source/mimir && echo x > docs/page.md")).toEqual([]);
  });

  test("a SUBSHELL and a BRACE GROUP lose the cwd instead of mis-resolving it", () => {
    // MEASURED by the verify pass: all four of these resolved against the
    // ENTRY's cwd and filed `/repo/example/page.md` — a path some other
    // session really wrote, which is the one failure this module must not have.
    expect(targets("( cd /other && echo x > page.md )")).toEqual([]);
    expect(targets("(cd /other && echo x > page.md)")).toEqual([]);
    expect(targets("{ cd /other; echo x > page.md; }")).toEqual([]);
    // An ABSOLUTE target needs no cwd and survives.
    expect(targets("( cd /other && echo x > /abs/page.md )")).toEqual(["/abs/page.md"]);
  });

  test("`pushd`/`popd` move a cwd this cannot follow", () => {
    expect(targets("pushd /other && echo x > page.md")).toEqual([]);
    expect(targets("cd /other && popd && echo x > page.md")).toEqual([]);
  });

  test("an ASSIGNMENT prefix hiding a `cd` loses the cwd", () => {
    expect(targets("FOO=1 cd /other && echo x > page.md")).toEqual([]);
    expect(targets("FOO=1 BAR=2 cd /other && echo x > page.md")).toEqual([]);
    // An assignment prefix on anything else is not a cwd change at all, and the
    // second segment is what proves it: a rule that lost the cwd on ANY
    // assignment prefix still resolves the FIRST target (the move is applied at
    // the end of the simple command, after its redirections).
    expect(targets("FOO=1 echo x > page.md && echo y > next.md")).toEqual([
      "/repo/example/page.md",
      "/repo/example/next.md",
    ]);
  });

  test("a redirect ON the cd segment resolves against the PRE-cd cwd", () => {
    // The shell opens a simple command's redirections BEFORE it runs the
    // command, so `log.txt` here is written in the directory the shell is
    // standing in when it reads the line, not in `/other`.
    expect(targets("cd /other > log.txt")).toEqual(["/repo/example/log.txt"]);
    expect(targets("cd /other > log.txt && echo x > page.md")).toEqual([
      "/repo/example/log.txt",
      "/other/page.md",
    ]);
  });

  test("a `cd` reached through `||` may never have run, so it loses the cwd", () => {
    expect(targets("test -d /other || cd /fallback; echo x > page.md")).toEqual([]);
    // A `cd` after `&&` DID run whenever anything after it runs at all.
    expect(targets("test -d /other && cd /other && echo x > page.md")).toEqual([
      "/other/page.md",
    ]);
  });

  test("a later ABSOLUTE cd recovers a cwd an earlier construct lost", () => {
    expect(targets("( cd /a ) ; cd /b && echo x > page.md")).toEqual(["/b/page.md"]);
  });
});

describe("fix round 2 — what `=`, `<` and `>` mean in a target position", () => {
  const targets = (cmd: string, cwd: string | null = CWD) => bashWriteTargets(cmd, cwd);

  test("a filename CONTAINING `=` is a filename", () => {
    // Round 1 put `<>=` into TARGET_PUNCTUATION, which refuses any token
    // carrying one. `=` is not shell syntax in a path position, so a real
    // report file was silently dropped and the drop was undeclared.
    expect(targets("echo x > report=2026.md")).toEqual(["/repo/example/report=2026.md"]);
    expect(targets("tee report=2026.md")).toEqual(["/repo/example/report=2026.md"]);
  });

  test("a target that is ONLY punctuation is refused, `=`, `<` and `>` included", () => {
    expect(targets("echo x > =")).toEqual([]);
    expect(targets(`echo x > "<"`)).toEqual([]);
    expect(targets(`echo x > ">"`)).toEqual([]);
    expect(targets(`echo x > "=="`)).toEqual([]);
    expect(targets("echo x > ›")).toEqual([]);
    expect(targets("echo x > ..")).toEqual([]);
    // ...and a non-Latin filename is NOT punctuation.
    expect(targets("echo x > 日本語")).toEqual(["/repo/example/日本語"]);
  });
});

describe("fix round 2 — the push job retries immutable=1 only when it is SAFE", () => {
  const body = readFileSync(
    join(import.meta.dir, "../deploy/com.rune.claude-usage-push-opencode.plist"),
    "utf8",
  )
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");

  test("the retry is gated on the -wal/-shm being ABSENT", () => {
    // `immutable=1` asserts to SQLite that the file cannot change. On a LIVE
    // WAL database that is false and the read is torn — and the snapshot would
    // then be rsynced and ingested with one stderr line the old comment
    // pre-classified as benign. The sidecars being absent is the state that
    // PROVES opencode is not running, and it is the only state that may retry.
    expect(body).toContain('if [ -e "$D/opencode.db-shm" ] || [ -e "$D/opencode.db-wal" ]; then');
    const guard = body.indexOf('if [ -e "$D/opencode.db-shm" ]');
    const retry = body.indexOf('?immutable=1" ".backup');
    expect(guard).toBeGreaterThan(-1);
    expect(retry).toBeGreaterThan(guard);
  });

  test("any other first-open failure exits non-zero with the stamp unmoved", () => {
    // The stamp temp `$T` is removed and `$S` is never written, so the next
    // tick sees the same un-pushed change and retries the whole push.
    // The rm+exit is the line immediately after the refusal, so the assertion
    // cannot be satisfied by the retry's OWN failure branch further down.
    expect(body).toMatch(/sidecars present[^\n]*\n\s*rm -f "\$T"; exit 1\n/);
    // The stamp only moves into place on a successful rsync, and that is the
    // one `mv "$T" "$S"` in the file.
    expect(body.match(/mv "\$T" "\$S"/g)).toHaveLength(1);
  });
});

describe("fix round 2 — the backfill summary's opencode counts are EXACT", () => {
  test("opencodeFiles counts FILE rows, not files plus Jira", () => {
    // `agg.fileRows().length` -> `agg.size` survived the round-1 test, which
    // asserted only `toBeGreaterThan(0)` on a number whose whole point is the
    // unit it is in.
    const root = join(dir, "projects");
    writeTranscripts(root);
    const oc = join(dir, "opencode.db");
    writeOpencodeDb(oc);
    const s = store("exact-oc.db");
    const r = backfill(s, [{ dir: root, host: "macpro" }], { opencode: { path: oc, host: "macpro" } });

    const direct = readOpencodeTouches(oc, { host: "macpro" });
    const agg = new SessionFileAggregate();
    for (const f of direct.files) agg.addFile(f);
    for (const j of direct.jira) agg.addJira(j);
    expect(r.opencodeFiles).toBe(agg.fileRows().length);
    expect(r.opencodeJira).toBe(agg.jiraRows().length);
    // The fixture's own numbers, so neither side can drift into agreement:
    // four file rows (edit, apply_patch, a bash redirect, a child write) and
    // two keys (MEADOW-8045 from the bash command, TESTLOOP-7 from a text part).
    expect(r.opencodeFiles).toBe(4);
    expect(r.opencodeJira).toBe(2);
    expect(agg.size).toBe(6);
    s.close();
  });
});

describe("fix round 2 — an opencode `bash` part DOES contribute bash rows", () => {
  test("state.input.command runs through the same tokenizer, with the session's directory", () => {
    // The verify pass reported this path as dead. It is not: `bash` is absent
    // from OPENCODE_TOOL_OPS on purpose, so the tool falls THROUGH the
    // filePath branch into `bashWriteTargets`. Pinned here on a relative
    // target, which is the half that proves the cwd came from `session.directory`
    // and not from this process.
    const oc = join(dir, "opencode.db");
    writeOpencodeDb(oc);
    const { files } = readOpencodeTouches(oc, { host: "macpro" });
    const bash = files.filter((f) => f.op === "bash");
    expect(bash.map((f) => f.path)).toEqual([`${CWD}/docs/note.md`]);
    expect(OPENCODE_TOOL_OPS.bash).toBeUndefined();
  });
});

// ------------------------------------------- the aggregated form + the discount
//
// PR 2 of the worked-on-recency slate. The subject is `?root=&summary=1`: one
// row per page, the newest write that was not part of a mass pass, and the
// discount that decides which is which. The fixture corpus below is built so
// the PER-SESSION window is the only rule that answers it correctly — the bulk
// session trickles its 10 pages over nearly four hours, one page a minute at
// most, which is the shape a per-minute threshold cannot see (measured on
// meadow-kode-wiki: 112 pages over 135 minutes, median 3 a minute).

describe("GET /api/files?root=&summary=1 — one row per page, bulk passes discounted", () => {
  const ROOT = "/wiki";
  let s: SqliteStore;
  let running: RunningServer;
  let base: string;

  /** The bulk session's ten writes, spread over 3h45m and never two in a minute. */
  const BULK_WRITES: Array<[string, string]> = [
    ["sweep/p0.md", "2026-09-21T06:00:00.000Z"],
    ["sweep/p1.md", "2026-09-21T06:25:00.000Z"],
    ["sweep/p2.md", "2026-09-21T06:50:00.000Z"],
    ["sweep/p3.md", "2026-09-21T07:15:00.000Z"],
    ["sweep/p4.md", "2026-09-21T07:40:00.000Z"],
    ["sweep/p5.md", "2026-09-21T08:05:00.000Z"],
    ["sweep/p6.md", "2026-09-21T08:30:00.000Z"],
    ["sweep/p7.mdx", "2026-09-21T08:55:00.000Z"],
    // The two pages a real session also wrote — this is what makes the bulk
    // pass a DISCOUNT rather than a filter: the page survives, the touch does not.
    ["notes/alpha.md", "2026-09-21T09:20:00.000Z"],
    ["notes/beta.md", "2026-09-21T09:45:00.000Z"],
  ];

  const ms = (iso: string) => Date.parse(iso);

  beforeEach(async () => {
    s = store("summary.db");
    const touch = (
      sessionId: string,
      path: string,
      op: "read" | "write" | "bash",
      ts: string,
    ) =>
      s.upsertSessionFile({
        sessionId,
        provider: "claude",
        host: "macpro",
        agentId: null,
        path: `${ROOT}/${path}`,
        op,
        firstTs: ts,
        lastTs: ts,
        n: 1,
      });

    // Two ordinary authoring sessions.
    touch("norm1", "notes/alpha.md", "write", "2026-09-20T08:00:00.000Z");
    touch("norm1", "notes/beta.md", "write", "2026-09-20T09:00:00.000Z");
    touch("norm2", "notes/beta.md", "write", "2026-09-20T11:00:00.000Z");
    touch("norm2", "notes/beta.md", "bash", "2026-09-20T12:00:00.000Z");
    // A page nobody wrote — only read. Absence is the answer.
    touch("norm2", "notes/gamma.md", "read", "2026-09-20T13:00:00.000Z");

    // The bulk pass: exactly ten pages, which is the threshold itself.
    for (const [path, ts] of BULK_WRITES) touch("bulkA", path, "write", ts);

    // Nine pages — one under the line, so the boundary is pinned from below.
    for (let i = 0; i < 9; i++) {
      touch("edge9", `edge/q${i}.md`, "write", `2026-09-19T12:0${i}:00.000Z`);
    }

    // Five pages and six paths that are not pages. Twelve paths in all, so a
    // rule that counted PATHS instead of pages would discount this session.
    for (let i = 0; i < 5; i++) {
      touch("inflate", `inf/e${i}.md`, "write", `2026-09-18T12:0${i}:00.000Z`);
    }
    for (const extra of ["scripts/x.ts", "flows/y.json", "a.txt", "b.png", "c.sh", "d.sql"]) {
      touch("inflate", extra, "write", "2026-09-18T12:30:00.000Z");
    }

    running = await startServer({
      store: s,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      intervalMinutes: 0,
    });
    base = `http://127.0.0.1:${running.port}`;
  });
  afterEach(() => {
    running.stop();
    s.close();
  });

  const get = async (path: string) => {
    const res = await fetch(`${base}${path}`);
    return { status: res.status, body: (await res.json()) as any };
  };
  const summary = async (qs = "") =>
    (await get(`/api/files?root=${encodeURIComponent(ROOT)}&summary=1${qs}`)).body;
  const byPath = (body: any) => new Map<string, any>(body.pages.map((r: any) => [r.p, r]));

  test("the fixture's bulk pass really is a TRICKLE — the case a per-minute rule misses", () => {
    // Asserted, not asserted-in-prose: this is the property the whole discount
    // rests on, and a later edit that clustered these timestamps would make the
    // test below pass for the wrong reason.
    const minutes = new Set(BULK_WRITES.map(([, ts]) => ts.slice(0, 16)));
    expect(minutes.size).toBe(BULK_WRITES.length);
    const span = ms(BULK_WRITES.at(-1)![1]) - ms(BULK_WRITES[0]![1]);
    expect(span).toBeGreaterThan(3 * 3_600_000);
  });

  test("one row per written page, wiki-relative, newest qualifying write first", async () => {
    const body = await summary();
    expect(body.root).toBe(ROOT);
    expect(body.bulk).toBe(10);
    expect(body.truncated).toBe(false);
    // 2 notes + 9 edge + 5 inflate. NOT the swept pages, NOT the read-only one,
    // NOT the six non-page paths.
    expect(body.pageCount).toBe(16);
    expect(body.pages).toHaveLength(16);
    expect(body.pages.map((r: any) => r.p).slice(0, 2)).toEqual([
      "notes/beta.md",
      "notes/alpha.md",
    ]);
    expect(body.pages.at(-1).p).toBe("inf/e0.md");
    expect(byPath(body).has("notes/gamma.md")).toBe(false);
    expect(body.pages.some((r: any) => r.p.startsWith("scripts/"))).toBe(false);
    // Wiki-relative: the root prefix is gone and no row starts with a slash.
    expect(body.pages.every((r: any) => !r.p.startsWith("/"))).toBe(true);
  });

  test("a page whose only writes came from a bulk session is ABSENT, and bulk=999 brings it back", async () => {
    const strict = byPath(await summary());
    for (const [path] of BULK_WRITES.slice(0, 8)) expect(strict.has(path)).toBe(false);

    const loose = await summary("&bulk=999");
    expect(loose.bulk).toBe(999);
    expect(loose.pageCount).toBe(24);
    const back = byPath(loose).get("sweep/p0.md");
    expect(back).toEqual({ p: "sweep/p0.md", w: ms("2026-09-21T06:00:00.000Z"), s: 1 });
  });

  test("a page both a bulk and a normal session wrote carries the NORMAL session's date", async () => {
    const strict = byPath(await summary());
    // alpha: norm1 09-20, bulkA 09-21. The newer touch is the discounted one.
    expect(strict.get("notes/alpha.md")).toEqual({
      p: "notes/alpha.md",
      w: ms("2026-09-20T08:00:00.000Z"),
      s: 1,
    });
    // beta: norm1 + norm2 write it, bulkA writes it later, norm2 also bashed it.
    expect(strict.get("notes/beta.md")).toEqual({
      p: "notes/beta.md",
      w: ms("2026-09-20T11:00:00.000Z"),
      b: ms("2026-09-20T12:00:00.000Z"),
      s: 2,
    });
    // `b` rides only where a bash touch exists.
    expect(strict.get("notes/alpha.md").b).toBeUndefined();

    // Without the discount both dates move to the pass, and the pass counts.
    const loose = byPath(await summary("&bulk=999"));
    expect(loose.get("notes/alpha.md").w).toBe(ms("2026-09-21T09:20:00.000Z"));
    expect(loose.get("notes/alpha.md").s).toBe(2);
    expect(loose.get("notes/beta.md").s).toBe(3);
  });

  test("a session's non-page paths do not inflate its page count", async () => {
    // Twelve paths, five of them pages: under `bulk=10` this session is
    // authorship, and it stays authorship at `bulk=6` (5 pages < 6) although
    // its path count passed the line long before.
    const strict = byPath(await summary());
    expect(strict.get("inf/e0.md").s).toBe(1);
    const tighter = byPath(await summary("&bulk=6"));
    expect(tighter.has("inf/e0.md")).toBe(true);
    // At 5 the same session IS a sweep — the count that moved is the page one.
    const tightest = byPath(await summary("&bulk=5"));
    expect(tightest.has("inf/e0.md")).toBe(false);
  });

  test("the threshold is `>= bulk`: nine pages survive, and bulk=9 silences them", async () => {
    const strict = byPath(await summary());
    expect(strict.has("edge/q0.md")).toBe(true);
    expect([...strict.keys()].filter((k) => k.startsWith("edge/"))).toHaveLength(9);
    const nine = await summary("&bulk=9");
    expect(byPath(nine).has("edge/q0.md")).toBe(false);
    expect(nine.pageCount).toBe(7);
  });

  test("`truncated` is the grouped read's own, and the cap is FILES_SUMMARY_LIMIT", async () => {
    // The MECHANISM at a test-only limit — the constant is not weakened, it is
    // read back beside it.
    const clipped = s.sessionPagesUnderRoot(`${ROOT}/`, 10, 3);
    expect(clipped.pages).toHaveLength(3);
    expect(clipped.truncated).toBe(true);
    const whole = s.sessionPagesUnderRoot(`${ROOT}/`, 10, 16);
    expect(whole.truncated).toBe(false);
    // The VALUE, and that it is NOT the row form's cap: a corpus of 2,001 pages
    // is past `FILES_ROOT_LIMIT` and nowhere near this one.
    expect(FILES_SUMMARY_LIMIT).toBe(5_000);
    expect(FILES_SUMMARY_LIMIT).toBeGreaterThan(FILES_ROOT_LIMIT);
    for (let i = 0; i < 2_001; i++) {
      s.upsertSessionFile({
        sessionId: `many${i}`,
        provider: "claude",
        host: "macpro",
        agentId: null,
        path: `${ROOT}/many/m${i}.md`,
        op: "write",
        firstTs: "2026-09-22T10:00:00.000Z",
        lastTs: "2026-09-22T10:00:00.000Z",
        n: 1,
      });
    }
    const big = await summary();
    expect(big.pageCount).toBe(2_017);
    expect(big.truncated).toBe(false);
  });

  test("the form refuses what it cannot answer instead of answering something else", async () => {
    const bad = async (qs: string) => (await get(`/api/files?${qs}`)).status;
    const r = encodeURIComponent(ROOT);
    expect(await bad(`root=${r}&summary=yes`)).toBe(400);
    expect(await bad(`root=${r}&summary=0`)).toBe(400);
    expect(await bad(`root=${r}&summary=1&bulk=0`)).toBe(400);
    expect(await bad(`root=${r}&summary=1&bulk=1`)).toBe(400);
    expect(await bad(`root=${r}&summary=1&bulk=-1`)).toBe(400);
    expect(await bad(`root=${r}&summary=1&bulk=1e3`)).toBe(400);
    expect(await bad(`root=${r}&summary=1&bulk=abc`)).toBe(400);
    expect(await bad(`root=${r}&summary=1&offset=10`)).toBe(400);
    expect(await bad(`path=${r}/notes/alpha.md&summary=1`)).toBe(400);
    // The two the route already refused, unchanged.
    expect(await bad("summary=1")).toBe(400);
    expect(await bad(`path=/a&root=${r}&summary=1`)).toBe(400);
    // And `bulk=2` is legal — the smallest threshold that discounts anything.
    expect((await get(`/api/files?root=${r}&summary=1&bulk=2`)).body.bulk).toBe(2);
  });

  test("the RAW `?root=` form is byte-identical — `summary=1` is an additive branch", async () => {
    // The whole-body snapshot lives on its own two-row corpus so the literal is
    // readable; what it pins is that nothing in this PR reached the row form —
    // no new key (the raw form has none named `truncated`), no reordering, no
    // change to the missing-session block.
    const t = store("raw-snapshot.db");
    for (const [op, ts] of [
      ["write", "2026-09-15T10:05:00.000Z"],
      ["read", "2026-09-15T11:05:00.000Z"],
    ] as const) {
      t.upsertSessionFile({
        sessionId: "snap1",
        provider: "claude",
        host: "macpro",
        agentId: null,
        path: "/snap/a.md",
        op,
        firstTs: "2026-09-15T10:00:00.000Z",
        lastTs: ts,
        n: 2,
      });
    }
    const r = await startServer({
      store: t,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      intervalMinutes: 0,
    });
    try {
      const res = await fetch(`http://127.0.0.1:${r.port}/api/files?root=%2Fsnap`);
      expect(await res.text()).toBe(RAW_ROOT_SNAPSHOT);
    } finally {
      r.stop();
      t.close();
    }
  });
});

/** The `?root=` body, verbatim, as `origin/main` answers it. See the test above. */
const RAW_ROOT_SNAPSHOT =
  '{"root":"/snap","sessions":[{"path":"/snap/a.md","sessionId":"snap1","title":null,"provider":"claude","host":"macpro","hosts":["macpro"],"first":"2026-09-15T10:00:00.000Z","last":"2026-09-15T11:05:00.000Z","cost":0,"messages":0,"missing":true,"ops":[{"op":"read","agentId":null,"firstTs":"2026-09-15T10:00:00.000Z","lastTs":"2026-09-15T11:05:00.000Z","n":2},{"op":"write","agentId":null,"firstTs":"2026-09-15T10:00:00.000Z","lastTs":"2026-09-15T10:05:00.000Z","n":2}]}],"total":2,"rows":2,"limit":2000,"offset":0}';

// ---------------------------------------------------------------------------
// Fix round 2 of the summary form. Round 1 of this PR's own review found four
// classes the block above did not cover: a malformed `last_ts` erasing a page's
// good writes, a bash-only sweep never counting as one, three mutations that
// survived, and the refusals the raw form makes that this one did not.
// ---------------------------------------------------------------------------
// PR 2 of the wiki work-threads campaign: `?root=&sessions=1`, the sessions that
// edited anything under a root in a window, with the tokens of their first
// prompt; and `until=` on the summary form, for replaying it as of an instant.

describe("GET /api/files?root=&sessions=1 — sessions, their files and their prompt tokens", () => {
  const ROOT = "/wiki";
  const SINCE = Date.parse("2026-10-07T08:15:00.000Z");
  const UNTIL = Date.parse("2026-10-15T08:15:00.000Z");
  let s: SqliteStore;
  let running: RunningServer;
  let base: string;

  const touch = (
    sessionId: string,
    path: string,
    op: "read" | "write" | "bash",
    firstTs: string,
    lastTs = firstTs,
    n = 1,
    provider = "claude",
  ) =>
    s.upsertSessionFile({
      sessionId,
      provider,
      host: "macpro",
      agentId: null,
      path: path.startsWith("/") ? path : `${ROOT}/${path}`,
      op,
      firstTs,
      lastTs,
      n,
    });
  let uuid = 0;
  const prompt = (sessionId: string, timestamp: string, text: string) =>
    s.upsertText({
      sessionId,
      uuid: `u${++uuid}`,
      kind: "user",
      project: "/repo",
      timestamp,
      text,
    });

  beforeEach(async () => {
    s = store("sessions-form.db");

    // An authoring session: a page, its CSV data, a read that is not work.
    touch("author", "plans/x.mdx", "write", "2026-10-10T09:00:00.000Z", "2026-10-10T10:00:00.000Z", 3);
    touch("author", "plans/x.mdx", "bash", "2026-10-10T09:30:00.000Z", "2026-10-10T09:30:00.000Z", 1);
    touch("author", "plans/q/Q1.csv", "write", "2026-10-10T09:10:00.000Z", "2026-10-10T09:10:00.000Z", 1);
    touch("author", "plans/q/Q2.sql", "bash", "2026-10-10T09:20:00.000Z", "2026-10-10T09:20:00.000Z", 2);
    touch("author", "notes/r.md", "read", "2026-10-10T08:00:00.000Z");
    // A path outside the root is not this answer's business.
    touch("author", "/elsewhere/z.md", "write", "2026-10-10T09:00:00.000Z");
    prompt(
      "author",
      "2026-10-10T08:59:00.000Z",
      "Update ~/source/x/plans/a.mdx and plans/2026-10-03-b.mdx (see src/routes.ts:1537, " +
        "`README.md`, /abs/c.yaml). Reader: http://localhost:3010/wiki?wiki=mimir&relPath=plans%2F2026-10-03-a.mdx, " +
        "legacy http://localhost:3010/wiki?bot=jarvis&relPath=x%2Fy.md and " +
        "http://localhost:3010/wiki?relPath=z.md. Version 3.5, e.g. this.",
    );
    // A LATER prompt: not the first, so its tokens are not read.
    prompt("author", "2026-10-10T09:59:00.000Z", "now later/ignored.md");
    s.upsertSessionMeta({ sessionId: "author", title: "title/unused.md", createdAt: "2026-10-10T08:59:00.000Z" });

    // Ten pages: the bulk threshold. Title only — no prompt row.
    for (let i = 0; i < 10; i++) {
      touch("sweep", `sweep/p${i}.md`, "write", `2026-10-11T12:0${i}:00.000Z`);
    }
    s.upsertSessionMeta({ sessionId: "sweep", title: "Sweep notes/c.mdx and index.md", createdAt: "2026-10-11T12:00:00.000Z" });

    // Nine pages and five data files: under the line, because only pages count.
    for (let i = 0; i < 9; i++) touch("nine", `edge/q${i}.md`, "write", `2026-10-12T12:0${i}:00.000Z`);
    for (let i = 0; i < 5; i++) touch("nine", `edge/d${i}.csv`, "write", `2026-10-12T13:0${i}:00.000Z`);

    // Spans `until`: the row after it is dropped, the session's span is not.
    touch("spans", "a.md", "write", "2026-10-14T10:00:00.000Z");
    touch("spans", "b.md", "write", "2026-10-16T10:00:00.000Z");
    // Only after `until`, only before `since`, only reads: all absent.
    touch("late", "a.md", "write", "2026-10-16T11:00:00.000Z");
    touch("old", "a.md", "write", "2026-10-01T11:00:00.000Z");
    touch("reader", "a.md", "read", "2026-10-10T11:00:00.000Z");
    // Started before `since`, last row inside the window: present, first before since.
    touch("straddle", "s.md", "write", "2026-10-05T10:00:00.000Z", "2026-10-08T10:00:00.000Z");
    // An opencode session: no prompt and no title.
    touch("oc", "o.md", "write", "2026-10-09T10:00:00.000Z", "2026-10-09T10:00:00.000Z", 1, "opencode");

    running = await startServer({
      store: s,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      intervalMinutes: 0,
    });
    base = `http://127.0.0.1:${running.port}`;
  });
  afterEach(() => {
    running.stop();
    s.close();
  });

  const get = async (path: string) => {
    const res = await fetch(`${base}${path}`);
    return { status: res.status, body: (await res.json()) as any };
  };
  const sessions = async (qs = `&since=${SINCE}&until=${UNTIL}`) =>
    (await get(`/api/files?root=${encodeURIComponent(ROOT)}&sessions=1${qs}`)).body;
  const byId = (body: any) => new Map<string, any>(body.sessions.map((r: any) => [r.id, r]));

  test("the envelope, and only sessions with a kept edit inside the window, newest last first", async () => {
    const body = await sessions();
    expect(body.form).toBe("sessions");
    expect(body.root).toBe(ROOT);
    expect(body.since).toBe(SINCE);
    expect(body.until).toBe(UNTIL);
    expect(body.limit).toBe(200);
    expect(body.truncated).toBe(false);
    expect(body.sessions.map((r: any) => r.id)).toEqual([
      "spans",
      "nine",
      "sweep",
      "author",
      "oc",
      "straddle",
    ]);
  });

  test("files: any extension, write + bash summed, reads and other roots out, most edits first", async () => {
    const author = byId(await sessions()).get("author");
    expect(author.provider).toBe("claude");
    expect(author.files).toEqual([
      {
        p: "plans/x.mdx",
        edits: 4,
        firstMs: Date.parse("2026-10-10T09:00:00.000Z"),
        lastMs: Date.parse("2026-10-10T10:00:00.000Z"),
      },
      {
        p: "plans/q/Q2.sql",
        edits: 2,
        firstMs: Date.parse("2026-10-10T09:20:00.000Z"),
        lastMs: Date.parse("2026-10-10T09:20:00.000Z"),
      },
      {
        p: "plans/q/Q1.csv",
        edits: 1,
        firstMs: Date.parse("2026-10-10T09:10:00.000Z"),
        lastMs: Date.parse("2026-10-10T09:10:00.000Z"),
      },
    ]);
    expect(author.first).toBe(Date.parse("2026-10-10T09:00:00.000Z"));
    expect(author.last).toBe(Date.parse("2026-10-10T10:00:00.000Z"));
    expect(author.bulk).toBe(false);
  });

  test("bulk: ten pages is a sweep, nine pages plus data files is not; bulk= overrides", async () => {
    const m = byId(await sessions());
    expect(m.get("sweep").bulk).toBe(true);
    expect(m.get("nine").bulk).toBe(false);
    expect(m.get("nine").files).toHaveLength(14);
    const loose = byId(await sessions(`&since=${SINCE}&until=${UNTIL}&bulk=999`));
    expect(loose.get("sweep").bulk).toBe(false);
    const tight = byId(await sessions(`&since=${SINCE}&until=${UNTIL}&bulk=9`));
    expect(tight.get("nine").bulk).toBe(true);
  });

  test("a row after until is dropped; the session span still reaches past it", async () => {
    const m = byId(await sessions());
    const spans = m.get("spans");
    expect(spans.files.map((f: any) => f.p)).toEqual(["a.md"]);
    expect(spans.last).toBe(Date.parse("2026-10-16T10:00:00.000Z"));
    expect(m.has("late")).toBe(false);
    expect(m.has("old")).toBe(false);
    expect(m.has("reader")).toBe(false);
    expect(m.get("straddle").first).toBe(Date.parse("2026-10-05T10:00:00.000Z"));
    // A later until brings the dropped row and the late session back.
    const later = byId(await sessions(`&since=${SINCE}&until=${Date.parse("2026-10-17T00:00:00.000Z")}`));
    expect(later.get("spans").files.map((f: any) => f.p).sort()).toEqual(["a.md", "b.md"]);
    expect(later.has("late")).toBe(true);
  });

  test("text from the FIRST prompt: paths, decoded reader links, bare file names", async () => {
    const author = byId(await sessions()).get("author");
    expect(author.title).toBe("title/unused.md");
    expect(author.text.from).toBe("prompt");
    expect(author.text.paths).toEqual([
      `${homedir()}/source/x/plans/a.mdx`,
      "plans/2026-10-03-b.mdx",
      "src/routes.ts",
      "/abs/c.yaml",
    ]);
    expect(author.text.links).toEqual([
      { wiki: "mimir", relPath: "plans/2026-10-03-a.mdx" },
      { wiki: "jarvis", relPath: "x/y.md" },
      { wiki: null, relPath: "z.md" },
    ]);
    expect(author.text.files).toEqual(["README.md"]);
  });

  test("text from the title when the session has no prompt row; empty when it has neither", async () => {
    const m = byId(await sessions());
    expect(m.get("sweep").text).toEqual({
      from: "title",
      paths: ["notes/c.mdx"],
      links: [],
      files: ["index.md"],
    });
    expect(m.get("oc").title).toBeNull();
    expect(m.get("oc").provider).toBe("opencode");
    expect(m.get("oc").text).toEqual({ from: "title", paths: [], links: [], files: [] });
  });

  test("`title` is the display name; the tokens read the prompt title before it", async () => {
    // Renamed: shown by its name, tokenized from its prompt title.
    s.upsertCustomTitle("sweep", "sweep-name plans/never.md");
    // Named before any prompt: the name is all there is, so it is tokenized.
    touch("nameonly", "n.md", "write", "2026-10-09T11:00:00.000Z");
    s.upsertCustomTitle("nameonly", "Edit plans/n.md");
    const m = byId(await sessions());
    expect(m.get("sweep").title).toBe("sweep-name plans/never.md");
    expect(m.get("sweep").text).toEqual({
      from: "title",
      paths: ["notes/c.mdx"],
      links: [],
      files: ["index.md"],
    });
    expect(m.get("nameonly").title).toBe("Edit plans/n.md");
    expect(m.get("nameonly").text).toEqual({ from: "title", paths: ["plans/n.md"], links: [], files: [] });
  });

  test("an empty or whitespace-only first prompt falls back to the title", async () => {
    touch("blank", "t.md", "write", "2026-10-09T11:00:00.000Z");
    prompt("blank", "2026-10-09T10:59:00.000Z", "");
    s.upsertSessionMeta({ sessionId: "blank", title: "Edit plans/t.md", createdAt: "2026-10-09T10:59:00.000Z" });
    touch("spaces", "u.md", "write", "2026-10-09T11:00:00.000Z");
    prompt("spaces", "2026-10-09T10:59:00.000Z", " \n\t ");
    s.upsertSessionMeta({ sessionId: "spaces", title: "Edit plans/u.md", createdAt: "2026-10-09T10:59:00.000Z" });
    const m = byId(await sessions());
    expect(m.get("blank").text).toEqual({ from: "title", paths: ["plans/t.md"], links: [], files: [] });
    expect(m.get("spaces").text).toEqual({ from: "title", paths: ["plans/u.md"], links: [], files: [] });
  });

  test("caps: 200 sessions newest first with truncated, 200 files most edits first", async () => {
    for (let i = 0; i < 201; i++) {
      const t = new Date(Date.parse("2026-10-13T00:00:00.000Z") + i * 60_000).toISOString();
      touch(`many${String(i).padStart(3, "0")}`, "m.md", "write", t);
    }
    for (let i = 0; i < 201; i++) {
      touch("wide", `w/f${String(i).padStart(3, "0")}.csv`, "write", "2026-10-09T00:00:00.000Z", "2026-10-09T00:00:00.000Z", i + 1);
    }
    const body = await sessions();
    expect(body.truncated).toBe(true);
    expect(body.sessions).toHaveLength(200);
    // `spans` (10-16) sorts first; then the newest of the 201.
    expect(body.sessions[1].id).toBe("many200");
    const capped = await sessions(`&since=${Date.parse("2026-10-08T00:00:00.000Z")}&until=${Date.parse("2026-10-09T12:00:00.000Z")}`);
    const wide = byId(capped).get("wide");
    expect(wide.files).toHaveLength(200);
    expect(wide.files[0]).toMatchObject({ p: "w/f200.csv", edits: 201 });
    expect(wide.files.at(-1)).toMatchObject({ p: "w/f001.csv", edits: 2 });
  });

  test("until defaults to now", async () => {
    const before = Date.now();
    const body = await sessions(`&since=${before - 86_400_000}`);
    expect(body.until).toBeGreaterThanOrEqual(before);
    expect(body.until).toBeLessThanOrEqual(Date.now());
  });

  test("an old since with no until: the 400 says until defaulted to now", async () => {
    const old = Date.now() - 40 * 86_400_000;
    const res = await get(`/api/files?root=${encodeURIComponent(ROOT)}&sessions=1&since=${old}`);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("until - since may be at most 31 days (until defaults to now)");
    const explicit = await get(
      `/api/files?root=${encodeURIComponent(ROOT)}&sessions=1&since=${SINCE}&until=${SINCE + 32 * 86_400_000}`,
    );
    expect(explicit.body.error).toBe("until - since may be at most 31 days");
  });

  test("refusals", async () => {
    const r = encodeURIComponent(ROOT);
    const bad = async (qs: string) => (await fetch(`${base}/api/files?${qs}`)).status;
    const w = `since=${SINCE}&until=${UNTIL}`;
    expect(await bad(`root=${r}&sessions=1`)).toBe(400);
    expect(await bad(`root=${r}&sessions=1&since=abc`)).toBe(400);
    expect(await bad(`root=${r}&sessions=1&since=${SINCE}&until=${SINCE - 1}`)).toBe(400);
    expect(await bad(`root=${r}&sessions=1&since=${SINCE}&until=${SINCE + 31 * 86_400_000 + 1}`)).toBe(400);
    expect(await bad(`root=${r}&sessions=1&since=${SINCE}&until=${SINCE + 31 * 86_400_000}`)).toBe(200);
    expect(await bad(`root=${r}&sessions=1&summary=1&${w}`)).toBe(400);
    expect(await bad(`root=${r}&sessions=2&${w}`)).toBe(400);
    expect(await bad(`root=${r}&sessions=1&sessions=1&${w}`)).toBe(400);
    expect(await bad(`root=${r}&sessions=1&${w}&since=${SINCE}`)).toBe(400);
    expect(await bad(`root=${r}&sessions=1&${w}&until=${UNTIL}`)).toBe(400);
    expect(await bad(`path=${r}/a.md&sessions=1&${w}`)).toBe(400);
    expect(await bad(`root=${r}&sessions=1&${w}&offset=1`)).toBe(400);
    expect(await bad(`root=${r}&sessions=1&${w}&limit=1`)).toBe(400);
    expect(await bad(`root=${r}&sessions=1&${w}&bulk=1`)).toBe(400);
    expect(await bad(`root=wiki&sessions=1&${w}`)).toBe(400);
    // since/until belong to the forms that read them.
    expect(await bad(`root=${r}&since=${SINCE}`)).toBe(400);
    expect(await bad(`root=${r}&until=${UNTIL}`)).toBe(400);
    expect(await bad(`root=${r}&summary=1&since=${SINCE}`)).toBe(400);
    expect(await bad(`path=${r}/a.md&until=${UNTIL}`)).toBe(400);
  });

  test("summary form: until= drops later rows and is echoed; without it there is no until key", async () => {
    const summary = async (qs = "") =>
      (await get(`/api/files?root=${encodeURIComponent(ROOT)}&summary=1${qs}`)).body;
    const open = await summary();
    expect("until" in open).toBe(false);
    expect(open.pages.map((p: any) => p.p)).toContain("b.md");
    const at = Date.parse("2026-10-15T08:15:00.000Z");
    const bounded = await summary(`&until=${at}`);
    expect(bounded.until).toBe(at);
    const pages = new Map<string, any>(bounded.pages.map((p: any) => [p.p, p]));
    expect(pages.has("b.md")).toBe(false);
    // a.md: `spans` 10-14 survives, `late` 10-16 is cut, `old` 10-01 is older.
    expect(pages.get("a.md").w).toBe(Date.parse("2026-10-14T10:00:00.000Z"));
    expect(pages.get("a.md").s).toBe(2);
    // Before the sweep, its pages are not discounted — they are absent because unwritten.
    const early = await summary(`&until=${Date.parse("2026-10-11T12:04:30.000Z")}`);
    expect(early.pages.filter((p: any) => p.p.startsWith("sweep/"))).toHaveLength(5);
    expect(await (await fetch(`${base}/api/files?root=${ROOT}&summary=1&until=x`)).status).toBe(400);
  });
});

describe("fix round 2 — the summary form's timestamps, sweeps, refusals and roots", () => {
  const ROOT = "/wiki";
  let s: SqliteStore;
  let running: RunningServer;
  let base: string;

  const ms = (iso: string) => Date.parse(iso);
  let touch: (
    sessionId: string,
    path: string,
    op: "read" | "write" | "bash",
    ts: string,
  ) => void;

  beforeEach(async () => {
    s = store("summary-round2.db");
    touch = (sessionId, path, op, ts) =>
      s.upsertSessionFile({
        sessionId,
        provider: "claude",
        host: "macpro",
        agentId: null,
        path: path.startsWith("/") ? path : `${ROOT}/${path}`,
        op,
        firstTs: ts,
        lastTs: ts,
        n: 1,
      });
    running = await startServer({
      store: s,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      intervalMinutes: 0,
    });
    base = `http://127.0.0.1:${running.port}`;
  });
  afterEach(() => {
    running.stop();
    s.close();
  });

  const get = async (path: string) => {
    const res = await fetch(`${base}${path}`);
    return { status: res.status, body: (await res.json()) as any };
  };
  const summary = async (qs = "", root = ROOT) =>
    (await get(`/api/files?root=${encodeURIComponent(root)}&summary=1${qs}`)).body;
  const byPath = (body: any) => new Map<string, any>(body.pages.map((r: any) => [r.p, r]));

  // --- a timestamp the ingest cannot have written is not evidence of a date ---

  test("a malformed `last_ts` does not erase the page's good writes", async () => {
    // `MAX(last_ts)` runs over raw TEXT, and a zone-less string sorts ABOVE
    // every canonical one ('2026-12-01 00:00:00' > '2026-09-...Z' is decided at
    // the space, which is below every digit — but the year carries it here).
    // It won the max, `touchMs` returned null, and the handler dropped the whole
    // page including the zoned write beside it.
    touch("good", "mixed.md", "write", "2026-09-20T08:00:00.000Z");
    touch("bad", "mixed.md", "write", "2026-12-01 00:00:00");
    const body = await summary();
    expect(byPath(body).get("mixed.md")).toEqual({
      p: "mixed.md",
      w: ms("2026-09-20T08:00:00.000Z"),
      s: 1, // the malformed row is not a writing session either
    });
  });

  test("a page whose only write is malformed is absent FROM THE QUERY, not from the handler", async () => {
    touch("bad", "only-bad.md", "write", "2026-12-01 00:00:00");
    touch("bad", "only-bad.md", "bash", "2026-12-02 00:00:00");
    touch("good", "kept.md", "write", "2026-09-20T08:00:00.000Z");
    // ASSERTED ON THE STORE, because the handler's null-drop would hide the
    // difference: the row must never reach it. That is what lets `pageCount`
    // equal `pages.length` by construction, and so what makes `truncated: true`
    // mean "clipped at the cap" rather than "clipped, then thinned".
    const grouped = s.sessionPagesUnderRoot(`${ROOT}/`, 10, 5_000);
    expect(grouped.pages.map((r) => r.path)).toEqual([`${ROOT}/kept.md`]);
    const body = await summary();
    expect(byPath(body).has("only-bad.md")).toBe(false);
    expect(body.pageCount).toBe(1);
    expect(body.pageCount).toBe(body.pages.length);
  });

  test("a malformed `b` is dropped while the page's good `w` stays", async () => {
    touch("good", "bashy.md", "write", "2026-09-20T08:00:00.000Z");
    touch("good", "bashy.md", "bash", "not-a-timestamp");
    // On the store as well as over HTTP: the handler drops an unparseable `b`
    // either way, so only this assertion says the QUERY ignored it.
    const grouped = s.sessionPagesUnderRoot(`${ROOT}/`, 10, 5_000);
    expect(grouped.pages[0]!.bashTs).toBeNull();
    const row = byPath(await summary()).get("bashy.md");
    expect(row.w).toBe(ms("2026-09-20T08:00:00.000Z"));
    expect(row.b).toBeUndefined();
  });

  test("malformed rows do not push a session over the bulk line", async () => {
    // Nine canonical page writes plus three malformed ones. Counting the
    // malformed rows would make this session a sweep at the default threshold
    // and delete nine real dates.
    for (let i = 0; i < 9; i++) {
      touch("nine", `n/p${i}.md`, "write", `2026-09-19T12:0${i}:00.000Z`);
    }
    for (let i = 0; i < 3; i++) touch("nine", `n/bad${i}.md`, "write", "2026-12-01 00:00:00");
    const body = await summary();
    expect(body.pageCount).toBe(9);
    expect(byPath(body).has("n/p0.md")).toBe(true);
  });

  test("a seconds-precision canonical write (no milliseconds) is a qualifying row", async () => {
    // Both GLOBs are load-bearing. Every ingest seam writes milliseconds today,
    // so deleting the seconds-only pattern survived a whole suite run — this
    // row is the one that pins it.
    touch("plain", "sec/page.md", "write", "2026-09-20T08:00:00Z");
    const row = byPath(await summary()).get("sec/page.md");
    expect(row).toBeDefined();
    expect(row.w).toBe(ms("2026-09-20T08:00:00Z"));
  });

  // --- a sweep is a sweep whichever tool it ran through -----------------------

  test("a session that BASHED twelve pages and wrote one is a sweep", async () => {
    // `for f in **/*.md; do sed -i …; done` — 300 bash rows, no Write tool call.
    // Counting `write` alone left the pass undiscounted and stamped its bash
    // touch on every page it swept.
    for (let i = 0; i < 12; i++) {
      touch("sedloop", `swept/s${i}.md`, "bash", `2026-09-21T06:${String(i).padStart(2, "0")}:00.000Z`);
    }
    touch("sedloop", "swept/s0.md", "write", "2026-09-21T07:00:00.000Z");
    touch("author", "kept.md", "write", "2026-09-20T08:00:00.000Z");
    const body = await summary();
    expect(byPath(body).has("swept/s0.md")).toBe(false);
    expect(body.pageCount).toBe(1);
    // And the discount is a threshold, not a ban: raise it and the write returns.
    const loose = byPath(await summary("&bulk=999"));
    expect(loose.get("swept/s0.md").w).toBe(ms("2026-09-21T07:00:00.000Z"));
  });

  test("a session that READ twelve pages and wrote one is NOT a sweep", async () => {
    // The op filter is the whole rule here: `op IS NOT NULL` — a mutation a
    // reviewer's survey found surviving — would make this reader a sweep.
    for (let i = 0; i < 12; i++) {
      touch("reader", `r/p${i}.md`, "read", `2026-09-21T06:${String(i).padStart(2, "0")}:00.000Z`);
    }
    touch("reader", "r/p0.md", "write", "2026-09-21T07:00:00.000Z");
    const row = byPath(await summary()).get("r/p0.md");
    expect(row.w).toBe(ms("2026-09-21T07:00:00.000Z"));
    expect(row.s).toBe(1);
  });

  test("bulky counts DISTINCT pages, so writing and bashing one page is one page", async () => {
    // Eleven rows from eleven paths would be a sweep at the default; six pages
    // touched twice each is not, and the PK cannot collapse them because
    // (session, path, write) and (session, path, bash) are two rows.
    for (let i = 0; i < 6; i++) {
      touch("dual", `d/p${i}.md`, "write", `2026-09-21T06:0${i}:00.000Z`);
      touch("dual", `d/p${i}.md`, "bash", `2026-09-21T07:0${i}:00.000Z`);
    }
    const body = await summary();
    expect(body.pageCount).toBe(6);
    expect(byPath(body).get("d/p0.md").b).toBe(ms("2026-09-21T07:00:00.000Z"));
  });

  // --- the three mutations that survived the reviewer's survey ---------------

  test("the extension match is CASE-SENSITIVE: `.MD` is not a page", async () => {
    // `substr(path, -3) = '.md'` is binary; `path LIKE '%.md'` folds ASCII case
    // and would file this row as a page.
    touch("upper", "UPPER.MD", "write", "2026-09-20T08:00:00.000Z");
    touch("upper", "UPPER.MDX", "write", "2026-09-20T08:10:00.000Z");
    touch("upper", "lower.md", "write", "2026-09-20T08:20:00.000Z");
    const body = await summary();
    expect(body.pages.map((r: any) => r.p)).toEqual(["lower.md"]);
  });

  test("`s` counts WRITING sessions only — a reader and a basher do not raise it", async () => {
    touch("w1", "counted.md", "write", "2026-09-20T08:00:00.000Z");
    touch("r1", "counted.md", "read", "2026-09-20T09:00:00.000Z");
    touch("b1", "counted.md", "bash", "2026-09-20T10:00:00.000Z");
    const row = byPath(await summary()).get("counted.md");
    expect(row.s).toBe(1);
    expect(row.b).toBe(ms("2026-09-20T10:00:00.000Z"));
  });

  test("`b` is discounted with the bulky rule, not exempt from it", async () => {
    // The page's only bash touch comes from a sweep. Reporting it would say
    // "this page's provenance cannot be trusted" on the strength of the very
    // pass the discount exists to ignore.
    touch("author", "quiet.md", "write", "2026-09-20T08:00:00.000Z");
    for (let i = 0; i < 12; i++) {
      touch("sweeper", `sw/p${i}.md`, "write", `2026-09-21T06:${String(i).padStart(2, "0")}:00.000Z`);
    }
    touch("sweeper", "quiet.md", "bash", "2026-09-21T09:00:00.000Z");
    const row = byPath(await summary()).get("quiet.md");
    expect(row.w).toBe(ms("2026-09-20T08:00:00.000Z"));
    expect(row.b).toBeUndefined();
    const loose = byPath(await summary("&bulk=999")).get("quiet.md");
    expect(loose.b).toBe(ms("2026-09-21T09:00:00.000Z"));
  });

  test("an empty prefix throws here too, like its two siblings", () => {
    expect(() => s.sessionPagesUnderRoot("", 10, 10)).toThrow(/prefix/i);
  });

  // --- the refusals ---------------------------------------------------------

  test("the summary form refuses the params that belong to the other form", async () => {
    const bad = async (qs: string) => (await get(`/api/files?${qs}`)).status;
    const r = encodeURIComponent(ROOT);
    // `bulk=` without `summary=1` was parsed by nobody and silently ignored —
    // the raw form's own rule, applied in one direction only.
    expect(await bad(`root=${r}&bulk=10`)).toBe(400);
    // `limit=` is the raw form's cap and this form echoes its own; accepting it
    // would read as a cap the caller chose.
    expect(await bad(`root=${r}&summary=1&limit=10`)).toBe(400);
    // Two `summary=` params: `q.get` takes the first, so `summary=1&summary=0`
    // answered the summary form to a caller who spelled both.
    expect(await bad(`root=${r}&summary=1&summary=0`)).toBe(400);
    expect(await bad(`root=${r}&summary=1&summary=1`)).toBe(400);
    // `bulk=1` makes every writing session a sweep, so the answer is always
    // empty — a threshold below the one write it takes to be a writer.
    expect(await bad(`root=${r}&summary=1&bulk=1`)).toBe(400);
    // Still legal: two is the smallest threshold that discounts anything.
    touch("author", "kept.md", "write", "2026-09-20T08:00:00.000Z");
    const two = await summary("&bulk=2");
    expect(two.bulk).toBe(2);
    expect(two.pageCount).toBe(1);
  });

  test("the answer carries its own cap, like the two forms beside it", async () => {
    touch("author", "kept.md", "write", "2026-09-20T08:00:00.000Z");
    const body = await summary();
    expect(body.limit).toBe(FILES_SUMMARY_LIMIT);
  });

  // --- the root the answer is keyed on --------------------------------------

  test("a trailing slash is accepted and the echoed root is canonical", async () => {
    touch("author", "kept.md", "write", "2026-09-20T08:00:00.000Z");
    const plain = await summary();
    const slashed = await summary("", `${ROOT}/`);
    expect(slashed.root).toBe(ROOT);
    expect(slashed.pages).toEqual(plain.pages);
  });

  test("a root that is not absolute or not normalized is refused", async () => {
    const bad = async (root: string) =>
      (await get(`/api/files?root=${encodeURIComponent(root)}&summary=1`)).status;
    expect(await bad(`${ROOT}//`)).toBe(400);
    expect(await bad("/a//b")).toBe(400);
    expect(await bad("/a/./b")).toBe(400);
    expect(await bad("/a/../b")).toBe(400);
    expect(await bad("relative")).toBe(400);
    expect(await bad("")).toBe(400);
    // The RAW form is untouched: it still answers whatever prefix it is given.
    const raw = await get(`/api/files?root=${encodeURIComponent("/a/../b")}`);
    expect(raw.status).toBe(200);
  });
});

// ------------------------------------ bash write attribution: `~` and python heredocs
//
// The fixtures are real Bash tool calls, cut from transcripts into
// `test/fixtures/session-files/heredoc-targets.jsonl`, one entry per line. Each
// keeps `type`, `uuid` (the lookup key), `sessionId`, `timestamp`, `cwd`,
// `message.role` and the one Bash `tool_use`, whose id is replaced with
// `toolu_fixture`; every other field of the transcript line is dropped. Some
// long single-line string payloads are shortened to 40 characters and `…`, and
// some long lines with no quote character are cut; the statements, quotes and
// heredoc structure are the transcript's own. Cases no transcript carries are
// built inline and say so.

const HEREDOC_FIXTURES = new Map<string, any>(
  readFileSync(join(import.meta.dir, "fixtures/session-files/heredoc-targets.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const e = JSON.parse(l);
      return [String(e.uuid).slice(0, 8), e] as const;
    }),
);
function heredocFixture(id: string): any {
  const e = HEREDOC_FIXTURES.get(id);
  if (!e) throw new Error(`no fixture ${id}`);
  return e;
}
/** `bashWriteTargets` on a fixture's own command and cwd. */
const fixtureTargets = (id: string): string[] => {
  const e = heredocFixture(id);
  return bashWriteTargets(e.message.content[0].input.command, e.cwd);
};
const MIMIR = "/Users/rune/source/private/mimir";
const MUNINN = "/Users/rune/source/private/muninn";

describe("bash write attribution — `~` expands to the home the entry's cwd names", () => {
  const targets = (cmd: string, cwd: string | null = MUNINN) => bashWriteTargets(cmd, cwd);

  test("an unquoted `~/…` target expands (real: `cat >> ~/source/private/mimir/log.md <<'EOF'`)", () => {
    expect(fixtureTargets("d25aa135")).toEqual([`${MIMIR}/log.md`]);
    expect(targets("echo x > ~/notes/a.md", "/home/ci/work")).toEqual(["/home/ci/notes/a.md"]);
  });

  test("`cd ~/…` and bare `cd ~` move the cwd a later relative target resolves against", () => {
    expect(targets("cd ~/source/private/mimir && echo x >> log.md")).toEqual([`${MIMIR}/log.md`]);
    expect(targets("cd ~ && echo x > notes.md")).toEqual(["/Users/rune/notes.md"]);
    // The home itself is a directory, never a written page.
    expect(targets("echo x > ~")).toEqual([]);
  });

  test("a QUOTED or escaped `~` is literal to a shell, so it is not expanded", () => {
    expect(targets('cd "~/source/private/mimir" && echo x > log.md')).toEqual([]);
    expect(targets("cd '~' && echo x > log.md")).toEqual([]);
    expect(targets("echo x > '~/notes.md'")).toEqual([]);
    expect(targets('echo x > "~/notes.md"')).toEqual([]);
    expect(targets("echo x > \\~/notes.md")).toEqual([]);
  });

  test("`~user`, a cwd with no home in it, no cwd, and a bare `cd` keep today's refusal", () => {
    expect(targets("echo x > ~root/notes.md")).toEqual([]);
    expect(targets("cd ~root && echo x > notes.md")).toEqual([]);
    const tmp = "/private/tmp/claude-501/scratch";
    expect(targets("cd ~/source/private/mimir && echo x > log.md", tmp)).toEqual([]);
    expect(targets("echo x > ~/notes.md", tmp)).toEqual([]);
    expect(targets("echo x > ~/notes.md", null)).toEqual([]);
    expect(targets("cd && echo x > log.md")).toEqual([]);
  });
});

describe("bash write attribution — a python stdin heredoc's literal write targets", () => {
  const targets = (cmd: string, cwd: string | null = MUNINN) => bashWriteTargets(cmd, cwd);

  test("`cd /abs && python3 - <<'EOF'`, `p=\"…\"`, `open(p,\"w\")` (real)", () => {
    expect(fixtureTargets("032a838a")).toEqual([`${MIMIR}/plans/muninn-wiki-worked-recency.mdx`]);
  });

  test("a `;`-joined binding and sink after `cd /abs;` (real)", () => {
    expect(fixtureTargets("33a7909c")).toEqual([`${MIMIR}/plans/muninn-wiki-rail-grouping.mdx`]);
  });

  test("a `pathlib.Path(…)` binding written through `p.write_text(s)` (real)", () => {
    // The log.md row is the `printf … >> log.md` after the heredoc, seen today.
    expect(fixtureTargets("c66c3fe0")).toEqual([
      `${MIMIR}/plans/muninn-wiki-rail-grouping.mdx`,
      `${MIMIR}/log.md`,
    ]);
  });

  test("`cd ~/…` followed by the grammar (real)", () => {
    expect(fixtureTargets("dcb9680e")).toEqual([`${MIMIR}/plans/claude-usage-wiki-provenance.mdx`]);
  });

  test("`python3 - \"$S\"` passes sys.argv, not a script; a def helper's params are not `p` (real)", () => {
    expect(fixtureTargets("2898d94b")).toEqual([
      `${MIMIR}/plans/muninn-wiki-rail-grouping.mdx`,
      `${MIMIR}/log.md`,
    ]);
  });

  test("the target resolves where the heredoc's shell stood, not under mimir (real: /tmp/mimir-mut)", () => {
    expect(fixtureTargets("12253814")).toEqual(["/tmp/mimir-mut/plans/muninn-wiki-fact-check.mdx"]);
  });

  test("a sink inside a triple-quoted string is text, and the real sink beside it counts (real)", () => {
    const got = fixtureTargets("91c1186f");
    const scratch =
      "/private/tmp/claude-501/-Users-rune-source-private-muninn/50546367-ea5b-4342-bfc1-0d213c669e57/scratchpad";
    expect(got).toEqual([`${scratch}/probe_delete.py`]);
    expect(got).not.toContain(`${scratch}/probe_out.txt`);
  });

  test("the `open` mode forms and the `Path` sinks the grammar names (built)", () => {
    const run = (body: string) => targets(`cd /w && python3 - <<'EOF'\n${body}\nEOF`);
    expect(run(`open("a.md","a").write(s)`)).toEqual(["/w/a.md"]);
    expect(run(`open("b.md", mode="x")`)).toEqual(["/w/b.md"]);
    expect(run(`open('c.md', 'r+')`)).toEqual(["/w/c.md"]);
    expect(run(`open(r"d.md", "wb")`)).toEqual(["/w/d.md"]);
    expect(run(`from pathlib import Path\nPath("e.md").write_bytes(b)`)).toEqual(["/w/e.md"]);
    expect(run(`q = "f.md"\nPath(q).write_text(s)`)).toEqual(["/w/f.md"]);
    expect(run(`p = Path("/abs/g.md")\np.write_text(s)`)).toEqual(["/abs/g.md"]);
    // A rebinding to ANOTHER literal is a second target, not a lost one.
    expect(run(`p="h.md"; open(p,"w").write(s)\np="i.md"; open(p,"w").write(s)`)).toEqual([
      "/w/h.md",
      "/w/i.md",
    ]);
    // A sink split across lines inside its parentheses is one statement.
    expect(run(`open(\n  "j.md",\n  "w",\n).write(s)`)).toEqual(["/w/j.md"]);
  });

  test("`<<-` strips the body's leading tabs, and every python spelling counts (built)", () => {
    // The tab-indented terminator ends the body; read past it, the next
    // heredoc's DATA would be taken for python code.
    const next = `python3 script.py <<'X'\nopen("z.md","w")\nX`;
    expect(targets(`cd /w && python3 - <<-'EOF'\n\tp = "a.md"\n\topen(p, "w")\n\tEOF\n${next}`)).toEqual([
      "/w/a.md",
    ]);
    expect(targets(`cd /w && python3.12 - <<'EOF'\nopen("b.md","w")\nEOF`)).toEqual(["/w/b.md"]);
    // With no `-`, the next line's words are not python's argv.
    expect(targets(`cd /w && /usr/bin/python3 <<'EOF'\nopen("c.md","w")\nEOF\ngit status`)).toEqual([
      "/w/c.md",
    ]);
    expect(targets(`cd /w && python -u - <<EOF\nopen("d.md","w")\nEOF`)).toEqual(["/w/d.md"]);
    // A redirection's target, and the `&1` of `2>&1`, are not operands.
    expect(targets(`cd /w && python3 <<'EOF' > log.txt 2>&1 | tail -3\nopen("e.md","w")\nEOF`)).toEqual([
      "/w/e.md",
      "/w/log.txt",
    ]);
    // Of `<` and `<<`, the last one is stdin.
    expect(targets(`cd /w && python3 < in.py <<'EOF'\nopen("f.md","w")\nEOF`)).toEqual(["/w/f.md"]);
    expect(targets(`cd /w && python3 - <<'EOF' < in.py\nopen("g.md","w")\nEOF`)).toEqual([]);
  });

  test("a sink past the 8 KB shell scan bound is still read (built)", () => {
    const cmd =
      `cd /w && python3 - <<'EOF'\np="plans/x.mdx"\ns="""${"y".repeat(10_000)}"""\n` +
      `open(p,"w").write(s)\nEOF`;
    expect(targets(cmd)).toEqual(["/w/plans/x.mdx"]);
    // ...and the python reader has a bound of its own.
    expect(targets(cmd.replace("y".repeat(10_000), "y".repeat(70_000)))).toEqual([]);
  });

  test("a relative target after a lost cwd is dropped, an absolute one kept (built)", () => {
    const body = `open("plans/x.mdx","w")\nopen("/abs/y.md","w")`;
    expect(targets(`cd sub && python3 - <<'EOF'\n${body}\nEOF`)).toEqual(["/abs/y.md"]);
    // `os.chdir` in the body moves python's cwd somewhere this does not follow.
    expect(targets(`cd /w && python3 - <<'EOF'\nimport os\nos.chdir("/x")\n${body}\nEOF`)).toEqual([
      "/abs/y.md",
    ]);
  });

  test("the rows are `bash` rows, through sessionFilesFromEntry (real)", () => {
    const rows = sessionFilesFromEntry(heredocFixture("032a838a"), ctx("/t/s-main.jsonl"));
    expect(rows.map((r) => [r.op, r.path])).toEqual([
      ["bash", `${MIMIR}/plans/muninn-wiki-worked-recency.mdx`],
    ]);
  });

  test("an opencode bash part gets the same `~` and heredoc reading from its session directory", () => {
    const oc = join(dir, "opencode-home.db");
    writeOpencodeDb(oc, {
      directory: "/Users/tester/work/repo",
      bashCommand: `cd ~/wiki && python3 - <<'EOF'\np="plans/x.mdx"\nopen(p,"w").write("")\nEOF`,
    });
    const { files } = readOpencodeTouches(oc, { host: "macpro" });
    expect(files.filter((f) => f.op === "bash").map((f) => f.path)).toEqual([
      "/Users/tester/wiki/plans/x.mdx",
    ]);
  });
});

describe("bash write attribution — what the python reader must NOT record", () => {
  const targets = (cmd: string, cwd: string | null = MUNINN) => bashWriteTargets(cmd, cwd);
  const run = (body: string) => targets(`cd /w && python3 - <<'EOF'\n${body}\nEOF`);

  test("a heredoc that only READS a page (real, both under mimir and /tmp/mimir-mut)", () => {
    expect(fixtureTargets("874fe6b5")).toEqual([]);
    expect(fixtureTargets("f5badbfa")).toEqual([]);
    expect(run(`s=open("a.md").read()\nt=open("b.md","r").read()\nu=open("c.md", encoding="utf-8").read()`)).toEqual([]);
    expect(run(`p=Path("d.md"); print(p.read_text())`)).toEqual([]);
  });

  test("a non-literal target stays unattributed (real, verbatim)", () => {
    const cmd: string = heredocFixture("211159d7").message.content[0].input.command;
    expect(bashWriteTargets(cmd, heredocFixture("211159d7").cwd)).toEqual([]);
    // The same command with a LITERAL receiver is read, so the empty answer
    // above is the non-literal refusal and not a reader that never ran.
    const literal = cmd.replace('(wk/"plans/real-plan.md")', 'pathlib.Path("/tmp/wk/plans/real-plan.md")');
    expect(literal).not.toBe(cmd);
    expect(bashWriteTargets(literal, heredocFixture("211159d7").cwd)).toEqual(["/tmp/wk/plans/real-plan.md"]);
  });

  test("a sink inside a string or a comment is not code (built)", () => {
    expect(run(`new='''\nopen("log.md","w").write(s)\n'''`)).toEqual([]);
    expect(run(`new="""open('log.md','w')"""`)).toEqual([]);
    expect(run(`new='open("log.md","w")'`)).toEqual([]);
    expect(run(`# open("log.md","w")`)).toEqual([]);
    // An escaped quote does not end the string: read as the end, the rest of
    // the line would become code.
    expect(run(`new='it\\'s open("log.md","w")'`)).toEqual([]);
  });

  test("a target python would not expand, or that is not a literal, is refused (built)", () => {
    expect(run(`open("~/x.md","w")`)).toEqual([]);
    expect(run(`open(f"plans/x.mdx","w")`)).toEqual([]);
    expect(run(`name="x"\np=f"plans/{name}.mdx"\nopen(p,"w")`)).toEqual([]);
    expect(run(`open("plans/*.mdx","w")`)).toEqual([]);
    expect(run(`open("","w")`)).toEqual([]);
    expect(run(`open(p + ".bak","w")`)).toEqual([]);
    expect(run(`open(os.path.join(root, "x.md"),"w")`)).toEqual([]);
    expect(run(`open("x.md", mode)`)).toEqual([]);
    expect(run(`open("a\\tb.md","w")`)).toEqual([]);
    // Only a bare `open(` is the builtin: `zf.open(name, "w")` writes an archive member.
    expect(run(`zf.open("inner.md","w")`)).toEqual([]);
    expect(run(`p="x.md"\nself.p.write_text(s)`)).toEqual([]);
  });

  test("any other assignment to the name unbinds it (built)", () => {
    const p = `p="plans/x.mdx"\n`;
    expect(run(`${p}p=p.replace("x","y")\nopen(p,"w")`)).toEqual([]);
    expect(run(`${p}p+=".bak"\nopen(p,"w")`)).toEqual([]);
    expect(run(`${p}p, q = a, b\nopen(p,"w")`)).toEqual([]);
    expect(run(`${p}for p in ["plans/a.mdx", "plans/b.mdx"]:\n    open(p,"w").write("")`)).toEqual([]);
    expect(run(`${p}[open(p,"w") for p in paths]`)).toEqual([]);
    expect(run(`${p}with open("y.md") as p:\n    pass\nopen(p,"w")`)).toEqual([]);
    expect(run(`${p}if (p := other()):\n    open(p,"w")`)).toEqual([]);
    expect(run(`${p}del p\nopen(p,"w")`)).toEqual([]);
  });

  test("a def parameter shadows the global for good (built)", () => {
    expect(run(`p="plans/x.mdx"\ndef save(p):\n    open(p,"w").write(s)\nsave("plans/y.mdx")`)).toEqual([]);
    expect(run(`p="plans/x.mdx"\nsave = lambda p: open(p,"w")`)).toEqual([]);
    // For good: a later top-level binding of the name does not revive it.
    expect(run(`f = lambda p: 1\np="plans/x.mdx"\nopen(p,"w")`)).toEqual([]);
  });

  test("a heredoc that feeds a SCRIPT, `-c` or `-m` is data, and `cat > x.py` is a file (built)", () => {
    const body = `open("plans/x.mdx","w")`;
    expect(targets(`cd /w && python3 script.py <<'EOF'\n${body}\nEOF`)).toEqual([]);
    expect(targets(`cd /w && python3 -c "import sys" <<'EOF'\n${body}\nEOF`)).toEqual([]);
    expect(targets(`cd /w && python3 -m json.tool <<'EOF'\n${body}\nEOF`)).toEqual([]);
    // ...including the attached spellings, which leave no operand behind.
    expect(targets(`cd /w && python3 -mjson.tool <<'EOF'\n${body}\nEOF`)).toEqual([]);
    expect(targets(`cd /w && cat > gen.py <<'EOF'\n${body}\nEOF`)).toEqual(["/w/gen.py"]);
    expect(targets(`cd /w && echo python3 - <<'EOF'\n${body}\nEOF`)).toEqual([]);
  });

  test("the shell tokenizer still skips a `cat >>` heredoc body (real)", () => {
    // The body quotes `python3 - <<EOF` and carries an apostrophe; neither is
    // command text, and `cat` is not python.
    expect(fixtureTargets("b5d2419f")).toEqual([`${MIMIR}/log.md`]);
  });
});

// ------------------------------------------------ fix round 1 of #215
//
// Four reviewers found two tokenizer classes (a newline was whitespace, and
// `\"` ended a double-quoted string) and five holes in the python reader.

describe("fix round 1 (#215) — a newline ends a simple command", () => {
  const targets = (cmd: string, cwd: string | null = CWD) => bashWriteTargets(cmd, cwd);

  test("a `cd` on a later line moves the cwd, like one after `;`", () => {
    expect(targets("cd /a\necho x > p.md")).toEqual(["/a/p.md"]);
    // ...and a later-line cd this cannot follow refuses what comes after it.
    expect(targets("cd $SC/m2\necho x > p.md")).toEqual([]);
  });

  test("a later-line `cd $VAR` is not swallowed into the line before (real: filed under live muninn)", () => {
    // `cd $SC/m2` on line 2 was read as arguments of the `cp` on line 1, so the
    // heredoc's relative `src/wiki/integrate-edits.ts` resolved against the
    // entry's cwd: the live muninn checkout, not the scratch copy it edited.
    expect(fixtureTargets("418cf28c")).toEqual([]);
  });

  test("a later-line `cd` is followed (real: MEMORY.md and index.md)", () => {
    expect(fixtureTargets("9adbdf6a")).toEqual([
      `${MIMIR}/log.md`,
      "/Users/rune/.claude/projects/-Users-rune-source-private-muninn/memory/brief-and-fold-campaign-state.md",
      "/Users/rune/.claude/projects/-Users-rune-source-private-muninn/memory/MEMORY.md",
    ]);
    expect(fixtureTargets("71544d60")).toEqual([`${MIMIR}/index.md`]);
  });

  test("`sed -i` operands stop at the end of the line (real: `mimir/sed`, `mimir/grep`)", () => {
    const memory = "/Users/rune/.claude/projects/-Users-rune-source-private-muninn/memory";
    expect(fixtureTargets("0dd9befb")).toEqual([
      `${MIMIR}/log.md`,
      `${MIMIR}/plans/meadow-muninn-q2-deploy.mdx`,
      `${memory}/project_meadow_muninn_q2_deploy.md`,
      `${memory}/MEMORY.md`,
    ]);
  });

  test("a newline after `|`, `&&` or `||` continues the list; `\\`-newline joins the line", () => {
    expect(targets("true &&\n  cd /a\necho x > p.md")).toEqual(["/a/p.md"]);
    expect(targets("test -d /a ||\n  cd /a\necho x > p.md")).toEqual([]);
    expect(targets("echo x > out\\\nfile.md")).toEqual(["/repo/example/outfile.md"]);
    expect(targets("cd /a \\\n  && echo x > p.md")).toEqual(["/a/p.md"]);
  });

  test("a python heredoc on a later line is read, against that line's cwd", () => {
    expect(targets(`cd /w\npython3 - <<'EOF'\nopen("a.md","w")\nEOF`)).toEqual(["/w/a.md"]);
    // A line that is only an assignment has no command word to skip past.
    expect(targets(`X=1\npython3 - <<'EOF'\nopen("/w/b.md","w")\nEOF`)).toEqual(["/w/b.md"]);
  });

  test("a `#` comment is not command text, apostrophes included", () => {
    expect(targets("# don't cd yet\ncd /a && echo x > p.md")).toEqual(["/a/p.md"]);
    // `#` inside a word is an ordinary character.
    expect(targets("echo x > a#b.md")).toEqual(["/repo/example/a#b.md"]);
  });
});

describe("fix round 1 (#215) — a cd inside a block is never followed", () => {
  const targets = (cmd: string, cwd: string | null = CWD) => bashWriteTargets(cmd, cwd);
  const after = "\necho x > p.md";

  test("`if`, loops, `case` and function bodies", () => {
    expect(targets(`if true; then\n  cd /abs\nfi${after}`)).toEqual([]);
    expect(targets(`if true; then cd /abs; fi${after}`)).toEqual([]);
    expect(targets(`for d in a b; do\n  cd /abs\ndone${after}`)).toEqual([]);
    expect(targets(`while false; do cd /abs; done${after}`)).toEqual([]);
    expect(targets(`case $x in\n  a) cd /abs;;\nesac${after}`)).toEqual([]);
    expect(targets(`f() {\n  cd /abs\n}${after}`)).toEqual([]);
    expect(targets(`function f {\n  cd /abs\n}${after}`)).toEqual([]);
  });

  test("subshells and command substitutions, on several lines", () => {
    // A subshell's `)` gives the outer cwd back (fix round 2).
    expect(targets(`(\n  cd /abs\n)${after}`)).toEqual(["/repo/example/p.md"]);
    expect(targets(`x=$(\n  cd /abs\n  pwd)${after}`)).toEqual([]);
    expect(targets(`x=\`\ncd /abs\n\`${after}`)).toEqual([]);
  });

  test("a block with no cd in it leaves the cwd alone, and a closed one ends", () => {
    expect(targets(`cd /a\nif true; then echo y > q.md; fi${after}`)).toEqual(["/a/q.md", "/a/p.md"]);
    expect(targets(`if true; then echo; fi\ncd /b${after}`)).toEqual(["/b/p.md"]);
  });

  test("the command after `then`, `do` or a `case` pattern is still a command", () => {
    expect(targets("if true; then tee out.md; fi")).toEqual(["/repo/example/out.md"]);
    expect(targets("for f in a; do tee out.md; done")).toEqual(["/repo/example/out.md"]);
    expect(targets("case $x in\n  a) tee out.md;;\nesac")).toEqual(["/repo/example/out.md"]);
  });

  test("a cd in a pipeline, in the background, or behind another word runs elsewhere", () => {
    expect(targets(`cd /abs | cat${after}`)).toEqual([]);
    expect(targets(`true | cd /abs${after}`)).toEqual([]);
    expect(targets(`cd /abs &${after}`)).toEqual([]);
    expect(targets(`command cd /abs && echo x > p.md`)).toEqual([]);
    expect(targets(`sudo cd /abs; echo x > p.md`)).toEqual([]);
  });
});

describe("fix round 1 (#215) — double quotes, command substitution and here-strings", () => {
  const targets = (cmd: string, cwd: string | null = CWD) => bashWriteTargets(cmd, cwd);

  test("`\\\"` inside double quotes does not end the string", () => {
    expect(targets(`git commit -m "say \\"hi\\" > x" && echo y > p.md`)).toEqual(["/repo/example/p.md"]);
  });

  test("a heredoc inside `\"$(…)\"` is skipped, stray quotes and all", () => {
    const cmd = `cd /a && git commit -m "$(cat <<'EOF'\nsay "hi > now\nEOF\n)" && echo x > p.md`;
    expect(targets(cmd)).toEqual(["/a/p.md"]);
  });

  test("a python -c string with `\\\"` and a commit heredoc file no junk (real: `mimir/PR`)", () => {
    expect(fixtureTargets("1ecde7b8")).toEqual([`${MIMIR}/plans/huginn-employer-approval-privacy-gate.mdx`]);
  });

  test("a `\"$(…)\"` is one argument of the command around it", () => {
    // Its words are not the outer command's arguments...
    expect(targets(`tee "$(date +%s).log" < in.txt`)).toEqual([]);
    // ...and its separators do not end the outer command.
    expect(targets(`cp "$(ls | head -1)" dest.md`)).toEqual(["/repo/example/dest.md"]);
    // A `cd` inside it runs in a subshell and moves nothing.
    expect(targets(`x="$(true; cd /abs)"\necho x > p.md`)).toEqual(["/repo/example/p.md"]);
  });

  test("`<<<` is a here-string and opens no heredoc", () => {
    expect(targets(`cat <<< "x"\necho y > p.md`)).toEqual(["/repo/example/p.md"]);
  });
});

describe("fix round 1 (#215) — the python reader's argv, scope and bindings", () => {
  const targets = (cmd: string, cwd: string | null = MUNINN) => bashWriteTargets(cmd, cwd);
  const run = (body: string) => targets(`cd /w && python3 - <<'EOF'\n${body}\nEOF`);
  const sink = `open("x.md","w")`;

  test("flags that exit before reading stdin, and an fd-prefixed heredoc, are not code", () => {
    for (const flag of ["--version", "-V", "-VV", "-h", "--help"]) {
      expect(targets(`cd /w && python3 ${flag} <<'EOF'\n${sink}\nEOF`)).toEqual([]);
    }
    expect(targets(`cd /w && python3 - 3<<'EOF'\n${sink}\nEOF`)).toEqual([]);
    expect(targets(`cd /w && python3 - 0<<'EOF'\n${sink}\nEOF`)).toEqual(["/w/x.md"]);
  });

  test("only python itself: not `python3-config`, not `pythonw`", () => {
    expect(targets(`cd /w && python3-config - <<'EOF'\n${sink}\nEOF`)).toEqual([]);
    expect(targets(`cd /w && pythonw - <<'EOF'\n${sink}\nEOF`)).toEqual([]);
  });

  test("`/Users/Shared` is not a home", () => {
    expect(bashWriteTargets("echo x > ~/a.md", "/Users/Shared/work")).toEqual([]);
  });

  test("a name bound at two indentations, or inside a def, is unresolvable", () => {
    expect(run(`p="/x/a.md"\nif False:\n    p="/x/b.md"\nopen(p,"w")`)).toEqual([]);
    expect(run(`p="/x/a.md"\ndef g():\n    p="/x/b.md"\nopen(p,"w")`)).toEqual([]);
    expect(run(`p="/x/a.md"\ndef g(): p="/x/b.md"\nopen(p,"w")`)).toEqual([]);
    // One indentation, outside any def, still binds.
    expect(run(`if True:\n    p="/x/a.md"\n    open(p,"w")`)).toEqual(["/x/a.md"]);
  });

  test("a sink in a def body resolves a name only if nothing rebinds it after the def", () => {
    expect(run(`P="/x/a.md"\ndef save(): open(P,"w")\nP="/x/b.md"\nsave()`)).toEqual([]);
    expect(run(`P="/x/a.md"\ndef save():\n    open(P,"w")\nP="/x/b.md"\nsave()`)).toEqual([]);
    expect(run(`P="/x/a.md"\ndef save():\n    open(P,"w")\nsave()`)).toEqual(["/x/a.md"]);
    expect(run(`P="/x/a.md"\nsave = lambda: open(P,"w")\nP="/x/b.md"\nsave()`)).toEqual([]);
  });

  test("imports, `case` patterns, and a def or class of the same name unbind it", () => {
    const p = `p="plans/x.mdx"\n`;
    for (const stmt of [
      "import p",
      "import os.path as p",
      "from os import p",
      "from os import (sep, p)",
      "match v:\n    case p:\n        pass",
      "def p(): pass",
      "class p: pass",
    ]) {
      expect(run(`${p}${stmt}\nopen(p,"w")`)).toEqual([]);
    }
  });

  test("an attribute, subscript or tuple target does not bind the name", () => {
    expect(run(`p.x = "a.md"\nopen(p,"w")`)).toEqual([]);
    expect(run(`p[0] = "a.md"\nopen(p,"w")`)).toEqual([]);
    expect(run(`p, = "a.md",\nopen(p,"w")`)).toEqual([]);
  });

  test("an unterminated one-line string is a syntax error, so python writes nothing", () => {
    expect(run(`s = 'oops\nx = 1\n'\nopen("c.md","w")`)).toEqual([]);
    // A body cut at the reader's bound is not a syntax error: what came before
    // the cut ran.
    const cut = `open("a.md","w")\ns="""${"y".repeat(70_000)}`;
    expect(targets(`cd /w && python3 - <<'EOF'\n${cut}\nEOF`)).toEqual(["/w/a.md"]);
  });

  test("a string that would pass as a path is still not code", () => {
    expect(run(`msg = "log.md"\nnew = '''open(msg, "w")'''`)).toEqual([]);
    expect(run(`print("log.md")`)).toEqual([]);
  });

  test("a 64 KB pathological body is read in linear time", () => {
    const n = 60_000;
    const bodies = [
      "(" + "as ".repeat(n / 3),
      "def a ".repeat(n / 6),
      "for ".repeat(n / 4),
      "del ".repeat(n / 4),
      "lambda ".repeat(n / 7),
      "open(".repeat(n / 5),
      "x.write_text(".repeat(n / 13),
      "(" .repeat(n / 2) + ")".repeat(n / 2) + ".write_text(".repeat(1000),
    ];
    for (const body of bodies) {
      const t0 = performance.now();
      run(body);
      // Measured on 7d0dc48: 0.6 s to 2.3 s for each of the first six. Now
      // under 20 ms each.
      expect(performance.now() - t0).toBeLessThan(400);
    }
  });
});

// ------------------------------------------------ fix round 2 of #215

describe("fix round 2 (#215) — blocks, subshells and redirections", () => {
  const targets = (cmd: string, cwd: string | null = CWD) => bashWriteTargets(cmd, cwd);
  const after = "\necho x > p.md";

  test("a function header's `{` opens a block, however it is spelled", () => {
    for (const head of ["f(){", "f() {", "f () {", "function f {"]) {
      expect(targets(`${head}\n  cd /tmp/x\n}${after}`)).toEqual([]);
    }
    expect(targets(`f(){ cd /tmp/x; }${after}`)).toEqual([]);
    // Its body's own redirects still count.
    expect(targets(`f() {\n  echo y > a.md\n}`)).toEqual(["/repo/example/a.md"]);
  });

  test("a redirect in `\"$(…)\"` after a cd inside it is refused; before one, it resolves", () => {
    expect(targets(`echo "$(cd /x && echo a > rel.txt)"`)).toEqual([]);
    expect(targets(`echo "$(cd /x && echo a > /abs/r.txt)"`)).toEqual(["/abs/r.txt"]);
    expect(targets(`echo "$(echo a > rel.txt; cd /x)"`)).toEqual(["/repo/example/rel.txt"]);
    // The next substitution starts clean.
    expect(targets(`echo "$(cd /x; true)" "$(echo a > rel.txt)"`)).toEqual(["/repo/example/rel.txt"]);
  });

  test("only an unquoted `{` at command position opens a brace group", () => {
    expect(targets(`X=$(printf '{"a":1}')${after}`)).toEqual(["/repo/example/p.md"]);
    expect(targets(`echo '{'\ncd /b${after}`)).toEqual(["/b/p.md"]);
    expect(targets(`echo {\ncd /b${after}`)).toEqual(["/b/p.md"]);
    // A quoted `{` is a command name even at command position.
    expect(targets(`"{" x; cd /b${after}`)).toEqual(["/b/p.md"]);
  });

  test("a brace group's own redirect opens in the cwd it started in", () => {
    expect(targets("{ echo a; echo b; } > plans/queue.yaml")).toEqual(["/repo/example/plans/queue.yaml"]);
    // A cd inside the group still does not revert.
    expect(targets(`cd /a && { cd /b; echo; } > log.txt${after}`)).toEqual(["/a/log.txt"]);
  });

  test("a subshell inherits the cwd and gives it back at its `)`", () => {
    expect(targets(`(bun srv.ts > srv.log 2>&1 &)${after}`)).toEqual([
      "/repo/example/srv.log",
      "/repo/example/p.md",
    ]);
    expect(targets(`cd /a\n(cd /b && echo y > in.md)\necho y > out.md`)).toEqual(["/a/out.md"]);
    expect(targets(`cd /a\n( cd /b; echo y > in.md ) > outer.log`)).toEqual(["/a/outer.log"]);
  });

  test("the `&` of `2>&1` or `&>` is not a background job", () => {
    expect(targets("cd /abs >/dev/null 2>&1 && echo x > rel.txt")).toEqual(["/abs/rel.txt"]);
    expect(targets("cd /abs &> /dev/null; echo x > rel.txt")).toEqual(["/abs/rel.txt"]);
  });

  test("a `cd` that is an argument moves nothing; one behind `sudo` is still refused", () => {
    expect(targets("grep cd notes.md\necho x > rel.txt")).toEqual(["/repo/example/rel.txt"]);
    expect(targets("git log --grep cd; echo x > rel.txt")).toEqual(["/repo/example/rel.txt"]);
    expect(targets("sudo -u x cd /abs; echo x > rel.txt")).toEqual([]);
  });
});

describe("fix round 2 (#215) — the python reader", () => {
  const targets = (cmd: string, cwd: string | null = MUNINN) => bashWriteTargets(cmd, cwd);
  const run = (body: string) => targets(`cd /w && python3 - <<'EOF'\n${body}\nEOF`);

  test("two sibling blocks binding different literals leave the name unresolvable", () => {
    expect(run(`try:\n    p = "/a/one.md"\nexcept Exception:\n    p = "/a/two.md"\nopen(p,"w")`)).toEqual([]);
    expect(run(`if x:\n    p = "/a/one.md"\nelse:\n    p = "/a/two.md"\nopen(p,"w")`)).toEqual([]);
    // The same literal in both is still one answer.
    expect(run(`if x:\n    p = "/a/one.md"\nelse:\n    p = "/a/one.md"\nopen(p,"w")`)).toEqual(["/a/one.md"]);
  });

  test("a one-line string open at its newline is an error even in a body cut later", () => {
    const tail = `s="""${"y".repeat(70_000)}`;
    expect(targets(`cd /w && python3 - <<'EOF'\nopen("a.md","w")\nt = 'oops\n${tail}\nEOF`)).toEqual([]);
    // A one-line string the CUT left open is the cut's doing.
    const cut = `open("a.md","w")\nt = "${"y".repeat(70_000)}"`;
    expect(targets(`cd /w && python3 - <<'EOF'\n${cut}\nEOF`)).toEqual(["/w/a.md"]);
  });

  test("an unquoted delimiter's body with `\\` or a backtick is not read", () => {
    expect(targets(`cd /w && python3 - <<EOF\nopen("a.md","w").write("x\\\\n")\nEOF`)).toEqual([]);
    expect(targets("cd /w && python3 - <<EOF\nopen(\"a.md\",\"w\")  # `x`\nEOF")).toEqual([]);
    expect(targets(`cd /w && python3 - <<EOF\nopen("b.md","w")\nEOF`)).toEqual(["/w/b.md"]);
    expect(targets(`cd /w && python3 - <<\\EOF\nopen("c.md","w").write("x\\\\n")\nEOF`)).toEqual(["/w/c.md"]);
  });

  test("every `--help…` exits before reading stdin", () => {
    for (const flag of ["--help-env", "--help-xoptions", "--help-all"]) {
      expect(targets(`cd /w && python3 ${flag} <<'EOF'\nopen("x.md","w")\nEOF`)).toEqual([]);
    }
  });
});

// ------------------------------------------------------- the --replace restructure

describe("backfill --replace: a session's rows become exactly its replay", () => {
  const SID = "s-rep";
  const OLD = new Date("2026-09-15T12:00:00.000Z");
  const P = `${CWD}/docs/page.md`;
  const line = (o: unknown) => `${JSON.stringify(o)}\n`;
  const tool = (uuid: string, ts: string, blocks: Array<{ name: string; input: unknown }>) =>
    line({
      type: "assistant",
      uuid,
      sessionId: SID,
      timestamp: ts,
      cwd: CWD,
      message: {
        role: "assistant",
        content: blocks.map((b, i) => ({ type: "tool_use", id: `${uuid}-${i}`, name: b.name, input: b.input })),
      },
    });
  const prompt = (uuid: string, text: string) =>
    line({
      type: "user",
      uuid,
      sessionId: SID,
      timestamp: "2026-09-15T09:59:00.000Z",
      cwd: CWD,
      message: { role: "user", content: text },
    });

  /** A main transcript and one subagent, both reading `P`; mtimes pushed into the past. */
  function tree(body: { main?: string; sub?: string } = {}): {
    root: string; main: string; sub: string; subDir: string; proj: string;
  } {
    const root = join(dir, "projects");
    const proj = join(root, "-repo-example");
    const subDir = join(proj, SID, "subagents");
    mkdirSync(subDir, { recursive: true });
    const main = join(proj, `${SID}.jsonl`);
    const sub = join(subDir, "agent-a0123456789abcdef.jsonl");
    writeFileSync(
      main,
      body.main ??
      prompt("u0", "work on MEADOW-8045") +
        tool("u1", "2026-09-15T10:00:00.000Z", [{ name: "Read", input: { file_path: P } }]) +
        tool("u2", "2026-09-15T10:05:00.000Z", [{ name: "Read", input: { file_path: P } }]),
    );
    writeFileSync(
      sub,
      body.sub ??
      tool("u3", "2026-09-15T10:02:00.000Z", [
        { name: "Read", input: { file_path: P } },
        { name: "Write", input: { file_path: `${CWD}/docs/sub.md` } },
      ]),
    );
    utimesSync(main, OLD, OLD);
    utimesSync(sub, OLD, OLD);
    return { root, main, sub, subDir, proj };
  }

  const roots = (root: string) => [{ dir: root, host: "macpro" }];
  const fileRows = (s: SqliteStore) =>
    s.db
      .query("SELECT session_id, path, op, n, first_ts, last_ts FROM session_files ORDER BY path, op")
      .all() as { session_id: string; path: string; op: string; n: number; first_ts: string; last_ts: string }[];
  const jiraRows = (s: SqliteStore) =>
    s.db.query("SELECT session_id, key, refs FROM session_jira ORDER BY session_id, key").all();
  const stale = (s: SqliteStore, path = `${CWD}/stale.md`, op = "bash") =>
    s.db.run(
      `INSERT INTO session_files (session_id, provider, host, agent_id, path, op, first_ts, last_ts, n)
       VALUES (?, 'claude', 'macpro', NULL, ?, ?, '2026-09-15T10:00:00.000Z', '2026-09-15T10:00:00.000Z', 1)`,
      [SID, path, op],
    );
  const message = (s: SqliteStore, ts: string) =>
    s.db.run(
      `INSERT INTO messages (message_id, request_id, timestamp, local_date, model, provider, host, project,
         session_id, source_file, input, output, cache_read, cache_write_5m, cache_write_1h)
       VALUES (?, '', ?, '2026-09-15', 'claude-opus-4-8', 'claude', 'macpro', ?, ?, 'x.jsonl', 1, 1, 0, 0, 0)`,
      [`msg_${ts}`, ts, CWD, SID],
    );
  // The store's two upserts ride along since fix round 1.
  const apply = (s: SqliteStore, plan: ReplacePlan, hooks: Parameters<typeof applyReplace>[2] = {}) =>
    applyReplace(s, plan, hooks);
  function seeded(body: Parameters<typeof tree>[0] = {}): { s: SqliteStore; t: ReturnType<typeof tree> } {
    const t = tree(body);
    const s = store("replace.db");
    backfill(s, roots(t.root));
    return { s, t };
  }

  test("a stale row is removed and an inflated refs is corrected; a second replay is a no-op", () => {
    const { s, t } = seeded();
    stale(s);
    s.db.run("UPDATE session_jira SET refs = 9 WHERE session_id = ?", [SID]);
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    expect(plan.stats.files.removed).toEqual({ bash: 1 });
    expect(plan.stats.jira).toMatchObject({ changed: 1, refsDown: 1 });
    const res = apply(s, plan);
    expect(res).toMatchObject({ applied: 1, moved: 0, appliedRows: 2, skippedRows: 0 });
    expect(fileRows(s).map((r) => r.path)).not.toContain(`${CWD}/stale.md`);
    expect(jiraRows(s)).toEqual([{ session_id: SID, key: "MEADOW-8045", refs: 1 }]);
    expect(planReplace(s.db, replayTrees(roots(t.root))).stats.rows).toBe(0);
    s.close();
  });

  test("a row only the subagent file yields survives: a session is the union of its files", () => {
    const { s, t } = seeded();
    stale(s);
    apply(s, planReplace(s.db, replayTrees(roots(t.root))));
    expect(fileRows(s).find((r) => r.path === `${CWD}/docs/sub.md`)?.op).toBe("write");
    s.close();
  });

  test("a path in both a main and a subagent file combines by MAX, not by sum", () => {
    const { s, t } = seeded();
    // The live tick's lower bound: one increment's worth.
    s.db.run("UPDATE session_files SET n = 1, first_ts = '2026-09-15T10:05:00.000Z' WHERE path = ?", [P]);
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    expect(plan.stats.files).toMatchObject({ changed: 1, nUp: 1, nDown: 0 });
    apply(s, plan);
    // Main reads it twice, the subagent once: MAX is 2, a sum would be 3.
    const row = fileRows(s).find((r) => r.path === P)!;
    expect(row.n).toBe(2);
    expect([row.first_ts, row.last_ts]).toEqual(["2026-09-15T10:00:00.000Z", "2026-09-15T10:05:00.000Z"]);
    s.close();
  });

  test("a session whose files yield NO rows is still eligible, so its stale rows go", () => {
    const root = join(dir, "projects");
    mkdirSync(join(root, "-repo-example"), { recursive: true });
    const f = join(root, "-repo-example", `${SID}.jsonl`);
    writeFileSync(f, prompt("u0", "nothing here"));
    utimesSync(f, OLD, OLD);
    const s = store("replace.db");
    stale(s);
    const res = apply(s, planReplace(s.db, replayTrees(roots(root))));
    expect(res.appliedRows).toBe(1);
    expect(fileRows(s)).toEqual([]);
    s.close();
  });

  test("a file that GREW between replay and commit skips the session; the new rows survive", () => {
    const { s, t } = seeded();
    stale(s);
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    appendFileSync(
      t.main,
      tool("u9", "2026-09-15T11:00:00.000Z", [{ name: "Read", input: { file_path: `${CWD}/new.md` } }]),
    );
    utimesSync(t.main, OLD, OLD); // same mtime: only the SIZE moved
    stale(s, `${CWD}/new.md`, "read"); // what the tick would have written
    const res = apply(s, plan);
    expect(res).toMatchObject({ applied: 0, moved: 1, appliedRows: 0, skippedRows: 1 });
    expect(fileRows(s).map((r) => r.path)).toContain(`${CWD}/new.md`);
    expect(fileRows(s).map((r) => r.path)).toContain(`${CWD}/stale.md`);
    s.close();
  });

  test("a NESTED workflow agent file that appeared skips the session", () => {
    const { s, t } = seeded();
    stale(s);
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    const wf = join(t.subDir, "workflows", "wf_1");
    mkdirSync(wf, { recursive: true });
    writeFileSync(join(wf, "agent-b0123456789abcdef.jsonl"), tool("u8", "2026-09-15T11:00:00.000Z", []));
    expect(apply(s, plan)).toMatchObject({ applied: 0, moved: 1 });
    expect(fileRows(s).map((r) => r.path)).toContain(`${CWD}/stale.md`);
    s.close();
  });

  test("a messages row newer than the plan (a fork the walk never saw) skips the session", () => {
    const { s, t } = seeded();
    stale(s);
    message(s, "2026-09-15T10:00:00.000Z");
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    message(s, "2026-09-15T13:00:00.000Z");
    expect(apply(s, plan)).toMatchObject({ applied: 0, moved: 1 });
    expect(fileRows(s).map((r) => r.path)).toContain(`${CWD}/stale.md`);
    s.close();
  });

  test("an unreadable contributing file skips the session", () => {
    const { s, t } = seeded();
    stale(s);
    chmodSync(t.sub, 0o000);
    try {
      const plan = planReplace(s.db, replayTrees(roots(t.root)));
      expect(plan.skipped.unreadable).toBe(1);
      expect(plan.sessions).toEqual([]);
    } finally {
      chmodSync(t.sub, 0o644);
    }
    s.close();
  });

  test("an active session is skipped: a recent messages row, or a recent file mtime", () => {
    const { s, t } = seeded();
    stale(s);
    // Newer than both file mtimes (2026-09-15T12:00), so only the message decides.
    message(s, "2026-09-16T20:00:00.000Z");
    const soon = Date.parse("2026-09-17T00:00:00.000Z");
    expect(planReplace(s.db, replayTrees(roots(t.root)), { now: soon }).skipped.active).toBe(1);
    const later = Date.parse("2026-09-18T00:00:00.000Z");
    expect(planReplace(s.db, replayTrees(roots(t.root)), { now: later }).skipped.active).toBe(0);
    const recent = new Date(later - 60_000);
    utimesSync(t.sub, recent, recent);
    expect(planReplace(s.db, replayTrees(roots(t.root)), { now: later }).skipped.active).toBe(1);
    s.close();
  });

  test("the sentinel: a production read/write row the replay lacks REFUSES the session", () => {
    const { s, t } = seeded();
    stale(s);
    stale(s, `${CWD}/deleted-subagent-read.md`, "read");
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    expect(plan.skipped.sentinel).toBe(1);
    expect(plan.sentinel).toEqual([{ sessionId: SID, rows: [`read ${CWD}/deleted-subagent-read.md`] }]);
    apply(s, plan);
    expect(fileRows(s).map((r) => r.path)).toContain(`${CWD}/stale.md`);
    s.close();
  });

  test("the sentinel is re-checked under the lock", () => {
    const { s, t } = seeded();
    stale(s);
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    stale(s, `${CWD}/late-read.md`, "read");
    expect(apply(s, plan)).toMatchObject({ applied: 0, sentinel: 1, appliedRows: 0 });
    expect(fileRows(s).map((r) => r.path)).toContain(`${CWD}/stale.md`);
    s.close();
  });

  test("opencode rows are untouched", () => {
    const { s, t } = seeded();
    const oc = join(dir, "opencode.db");
    writeOpencodeDb(oc);
    backfill(s, [], { opencode: { path: oc, host: "macpro" } });
    s.db.run("INSERT INTO session_jira (session_id, key, refs) VALUES ('ses_root', 'STALE-1', 1)");
    // ...even one filed under a session id the Claude replay knows.
    s.db.run(
      `INSERT INTO session_files (session_id, provider, host, agent_id, path, op, first_ts, last_ts, n)
       VALUES (?, 'opencode', 'macpro', NULL, '/oc/x.md', 'bash', '2026-09-15T10:00:00.000Z', '2026-09-15T10:00:00.000Z', 1)`,
      [SID],
    );
    const ocRows = () => [
      s.db.query("SELECT * FROM session_files WHERE provider = 'opencode' ORDER BY path, op").all(),
      s.db.query("SELECT * FROM session_jira WHERE session_id LIKE 'ses_%' ORDER BY key").all(),
    ];
    const before = ocRows();
    expect(before[0]!.length).toBeGreaterThan(0);
    apply(s, planReplace(s.db, replayTrees(roots(t.root))));
    expect(ocRows()).toEqual(before);
    s.close();
  });

  test("--replace refuses --limit and --opencode; --dry-run needs --replace", () => {
    expect(parseLimit(["--replace", "--dry-run"])).toMatchObject({ replace: true, dryRun: true, rest: [] });
    expect(() => parseLimit(["--replace", "--limit", "5"])).toThrow(/refuses --limit/);
    expect(() => parseLimit(["--replace", "--opencode"])).toThrow(/refuses --opencode/);
    expect(() => parseLimit(["--dry-run"])).toThrow(/--replace only/);
  });

  test("the plan reads through a READ-ONLY handle", () => {
    const { s, t } = seeded();
    stale(s);
    s.close();
    const ro = new Database(join(dir, "replace.db"), { readonly: true });
    expect(planReplace(ro, replayTrees(roots(t.root))).stats.rows).toBe(1);
    ro.close();
  });

  // ------------------------------------------------------------ fix round 1

  const SID2 = "s-two";
  /** A second idle session in the same project, reading one file. */
  function second(t: ReturnType<typeof tree>): string {
    const f = join(t.proj, `${SID2}.jsonl`);
    writeFileSync(
      f,
      line({
        type: "assistant",
        uuid: "v1",
        sessionId: SID2,
        timestamp: "2026-09-15T10:00:00.000Z",
        cwd: CWD,
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "v1-0", name: "Read", input: { file_path: `${CWD}/two.md` } }],
        },
      }),
    );
    utimesSync(f, OLD, OLD);
    return f;
  }
  const has = (s: SqliteStore, sid: string, path: string, op = "bash") =>
    !!s.db.query("SELECT 1 FROM session_files WHERE session_id = ? AND path = ? AND op = ?").get(sid, path, op);

  test("a plan-time sentinel refusal stops the real run before it writes anything", () => {
    const t = tree();
    second(t);
    const s = store("replace.db");
    backfill(s, roots(t.root));
    stale(s); // SID: eligible, one row to delete
    s.db.run(
      `INSERT INTO session_files (session_id, provider, host, agent_id, path, op, first_ts, last_ts, n)
       VALUES (?, 'claude', 'macpro', NULL, ?, 'read', '2026-09-15T10:00:00.000Z', '2026-09-15T10:00:00.000Z', 1)`,
      [SID2, `${CWD}/lost.md`],
    ); // SID2: refused by the sentinel
    const proc = Bun.spawnSync({
      cmd: [
        process.execPath, "run", join(import.meta.dir, "..", "scripts", "backfill-session-files.ts"),
        "--db", join(dir, "replace.db"), "--root", t.root, "--host", "macpro", "--replace",
      ],
      env: { ...process.env, FORCE_COLOR: "0" },
    });
    const out = proc.stdout.toString() + proc.stderr.toString();
    expect(proc.exitCode).toBe(1);
    expect(out).toContain("REFUSED by the sentinel");
    expect(has(s, SID, `${CWD}/stale.md`)).toBe(true);
    s.close();
  });

  test("the sentinel also refuses a read/write row whose n would go DOWN", () => {
    const { s, t } = seeded();
    stale(s);
    s.db.run("UPDATE session_files SET n = 5 WHERE session_id = ? AND path = ? AND op = 'read'", [SID, P]);
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    expect(plan.sentinel).toEqual([{ sessionId: SID, rows: [`read ${P} (n 5 -> 2)`] }]);
    expect(plan.sessions).toEqual([]);
    s.close();
  });

  test("the sentinel also refuses a read/write row whose span would NARROW", () => {
    const { s, t } = seeded();
    stale(s);
    s.db.run(
      "UPDATE session_files SET first_ts = '2026-09-15T09:00:00.000Z' WHERE session_id = ? AND path = ? AND op = 'read'",
      [SID, P],
    );
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    expect(plan.sentinel).toEqual([{ sessionId: SID, rows: [`read ${P} (span narrows)`] }]);
    s.close();
  });

  test("an opencode Jira row that appears under a planned session id after planning survives", () => {
    const { s, t } = seeded();
    stale(s);
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    s.db.run(
      `INSERT INTO session_files (session_id, provider, host, agent_id, path, op, first_ts, last_ts, n)
       VALUES (?, 'opencode', 'macpro', NULL, '/oc/y.md', 'read', '2026-09-15T10:00:00.000Z', '2026-09-15T10:00:00.000Z', 1)`,
      [SID],
    );
    s.db.run("INSERT INTO session_jira (session_id, key, refs) VALUES (?, 'OC-1', 1)", [SID]);
    const res = apply(s, plan);
    expect(s.db.query("SELECT refs FROM session_jira WHERE session_id = ? AND key = 'OC-1'").get(SID)).toEqual({ refs: 1 });
    expect(res).toMatchObject({ applied: 0, opencode: 1 });
    s.close();
  });

  const ocRow = (s: SqliteStore, path: string, op: string) =>
    s.db.run(
      `INSERT INTO session_files (session_id, provider, host, agent_id, path, op, first_ts, last_ts, n)
       VALUES (?, 'opencode', 'macpro', NULL, ?, ?, '2026-09-15T10:00:00.000Z', '2026-09-15T10:00:00.000Z', 1)`,
      [SID, path, op],
    );

  test("a key another provider holds is skipped at plan time, never inserted over", () => {
    const { s, t } = seeded();
    s.db.run("DELETE FROM session_files WHERE session_id = ? AND op = 'write'", [SID]);
    ocRow(s, `${CWD}/docs/sub.md`, "write");
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    expect(() => apply(s, plan)).not.toThrow();
    expect(s.db.query("SELECT provider FROM session_files WHERE op = 'write'").all()).toEqual([{ provider: "opencode" }]);
    expect(plan.skipped.opencode).toBe(1);
    s.close();
  });

  test("a key another provider takes after planning skips the session and the run goes on", () => {
    const t = tree();
    second(t);
    const s = store("replace.db");
    backfill(s, roots(t.root));
    stale(s);
    s.db.run("DELETE FROM session_files WHERE session_id = ? AND op = 'write'", [SID]);
    s.db.run(
      `INSERT INTO session_files (session_id, provider, host, agent_id, path, op, first_ts, last_ts, n)
       VALUES (?, 'claude', 'macpro', NULL, ?, 'bash', '2026-09-15T10:00:00.000Z', '2026-09-15T10:00:00.000Z', 1)`,
      [SID2, `${CWD}/stale-two.md`],
    );
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    expect(plan.sessions.map((p) => p.sessionId).sort()).toEqual([SID, SID2].sort());
    ocRow(s, `${CWD}/docs/sub.md`, "write");
    let res!: ReturnType<typeof apply>;
    expect(() => (res = apply(s, plan))).not.toThrow();
    expect(res).toMatchObject({ applied: 1, opencode: 1 });
    expect(has(s, SID2, `${CWD}/stale-two.md`)).toBe(false);
    s.close();
  });

  test("an inserted row gets the store's host when the replay row has none", () => {
    const t = tree();
    const s = store("replace.db");
    const plan = planReplace(s.db, replayTrees([{ dir: t.root }]));
    expect(plan.stats.files.inserted).toEqual({ read: 1, write: 1 });
    apply(s, plan);
    expect(s.db.query("SELECT DISTINCT host FROM session_files").all()).toEqual([{ host: "macpro" }]);
    s.close();
  });

  test("a subagent file that was EMPTY at walk time and fills later skips the session", () => {
    const t = tree();
    const empty = join(t.subDir, "agent-e0123456789abcdef.jsonl");
    writeFileSync(empty, "");
    utimesSync(empty, OLD, OLD);
    const s = store("replace.db");
    backfill(s, roots(t.root));
    stale(s);
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    appendFileSync(empty, tool("u7", "2026-09-15T11:00:00.000Z", [{ name: "Bash", input: { command: "ls" } }]));
    utimesSync(empty, OLD, OLD);
    stale(s, `${CWD}/late.md`, "bash"); // what the tick would have written
    expect(apply(s, plan)).toMatchObject({ applied: 0, moved: 1 });
    expect(has(s, SID, `${CWD}/late.md`)).toBe(true);
    s.close();
  });

  test("an unreadable top-level agent-*.jsonl marks the sessions beside it unreadable", () => {
    const t = tree();
    const agent = join(t.proj, "agent-a0000000.jsonl");
    // No read/write row, so only the attribution (not the sentinel) can refuse it.
    writeFileSync(agent, prompt("u6", "an agent's prompt"));
    utimesSync(agent, OLD, OLD);
    const s = store("replace.db");
    backfill(s, roots(t.root));
    stale(s);
    chmodSync(agent, 0o000);
    try {
      const plan = planReplace(s.db, replayTrees(roots(t.root)));
      expect(plan.sessions).toEqual([]);
      expect(plan.skipped.unreadable).toBe(1);
    } finally {
      chmodSync(agent, 0o644);
    }
    s.close();
  });

  test("a subagents/ symlink the per-session list refuses is reported as a relist skip", () => {
    const t = tree();
    const real = join(t.proj, "elsewhere.jsonl");
    writeFileSync(real, tool("u5", "2026-09-15T10:04:00.000Z", [{ name: "Read", input: { file_path: P } }]));
    utimesSync(real, OLD, OLD);
    symlinkSync(real, join(t.subDir, "agent-l0123456789abcdef.jsonl"));
    const s = store("replace.db");
    backfill(s, roots(t.root));
    stale(s);
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    expect(plan.skipped.relist).toBe(1);
    expect(plan.relist).toEqual([SID]);
    s.close();
  });

  test("--replace refuses --force", () => {
    expect(() => parseLimit(["--replace", "--force"])).toThrow(/refuses --force/);
  });

  // Guards 97f807c already had, pinned here (mutation-killed, not red).

  test("the apply callback holds the write lock before it writes", () => {
    const { s, t } = seeded();
    stale(s);
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    const errors: string[] = [];
    apply(s, plan, {
      onLocked: () => {
        const other = new Database(join(dir, "replace.db"));
        try {
          other.run("PRAGMA busy_timeout = 0");
          other.run("BEGIN IMMEDIATE");
          other.run("ROLLBACK");
          errors.push("acquired");
        } catch (e) {
          errors.push((e as Error).message);
        } finally {
          other.close();
        }
      },
    });
    expect(errors).toEqual(["database is locked"]);
    s.close();
  });

  test("opencode-only sessions never enter the plan: files by provider, Jira by the opencode set", () => {
    const { s, t } = seeded();
    const oc = join(dir, "opencode.db");
    writeOpencodeDb(oc);
    backfill(s, [], { opencode: { path: oc, host: "macpro" } });
    s.db.run("INSERT INTO session_jira (session_id, key, refs) VALUES ('ses_root', 'STALE-1', 1)");
    const ocFiles = s.db.query("SELECT COUNT(*) AS n FROM session_files WHERE session_id = 'ses_root'").get() as { n: number };
    expect(ocFiles.n).toBeGreaterThan(0);
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    expect(plan.skipped.absent).toBe(0);
    s.close();
  });

  test("an mtime-only change skips the session", () => {
    const { s, t } = seeded();
    stale(s);
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    const later = new Date(OLD.getTime() + 1000);
    utimesSync(t.main, later, later);
    expect(apply(s, plan)).toMatchObject({ applied: 0, moved: 1 });
    s.close();
  });

  test("a subagent file swapped for another name between walk and plan is a relist skip", () => {
    const { s, t } = seeded();
    stale(s);
    const replay = replayTrees(roots(t.root));
    renameSync(t.sub, join(t.subDir, "agent-z0123456789abcdef.jsonl"));
    const plan = planReplace(s.db, replay);
    expect(plan.skipped.relist).toBe(1);
    s.close();
  });

  test("each file is stat'ed BEFORE it is read: bytes after the read skip the session", () => {
    const { s, t } = seeded();
    stale(s);
    const replay = replayTrees(roots(t.root), {
      touches: (f) => {
        const got = touchesFromFile(f);
        if (f.file === t.main) {
          appendFileSync(t.main, tool("u9", "2026-09-15T11:00:00.000Z", [{ name: "Bash", input: { command: "ls" } }]));
          utimesSync(t.main, OLD, OLD);
        }
        return got;
      },
    });
    expect(apply(s, planReplace(s.db, replay))).toMatchObject({ applied: 0, moved: 1 });
    s.close();
  });

  test("files combine by MIN first_ts / MAX last_ts when the extremes are in the subagent file", () => {
    const t = tree({
      sub: tool("u3", "2026-09-15T09:50:00.000Z", [{ name: "Read", input: { file_path: P } }]) +
        tool("u4", "2026-09-15T10:30:00.000Z", [{ name: "Read", input: { file_path: P } }]),
    });
    const row = replayTrees(roots(t.root)).sessions.get(SID)!.files.get(`${P}\u0000read`)!;
    expect([row.firstTs, row.lastTs, row.n]).toEqual(["2026-09-15T09:50:00.000Z", "2026-09-15T10:30:00.000Z", 2]);
  });

  test("Jira refs combine across files by MAX", () => {
    const t = tree({
      main: prompt("u0", "MEADOW-8045") + prompt("u1", "MEADOW-8045 again"),
      sub: prompt("u2", "MEADOW-8045 in the subagent"),
    });
    expect(replayTrees(roots(t.root)).sessions.get(SID)!.jira.get("MEADOW-8045")).toBe(2);
  });

  test("a first_ts-only difference is corrected", () => {
    const { s, t } = seeded();
    s.db.run("UPDATE session_files SET first_ts = '2026-09-15T10:01:00.000Z' WHERE path = ?", [P]);
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    expect(plan.stats.files.changed).toBe(1);
    apply(s, plan);
    expect(fileRows(s).find((r) => r.path === P)!.first_ts).toBe("2026-09-15T10:00:00.000Z");
    s.close();
  });

  test("a last_ts-only difference is corrected", () => {
    const { s, t } = seeded();
    s.db.run("UPDATE session_files SET last_ts = '2026-09-15T10:04:00.000Z' WHERE path = ?", [P]);
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    expect(plan.stats.files.changed).toBe(1);
    apply(s, plan);
    expect(fileRows(s).find((r) => r.path === P)!.last_ts).toBe("2026-09-15T10:05:00.000Z");
    s.close();
  });

  test("a file row, a Jira row and a stale Jira key: insert, insert, delete", () => {
    const { s, t } = seeded();
    s.db.run("DELETE FROM session_files WHERE session_id = ? AND op = 'write'", [SID]);
    s.db.run("DELETE FROM session_jira WHERE session_id = ?", [SID]);
    s.db.run("INSERT INTO session_jira (session_id, key, refs) VALUES (?, 'STALE-2', 1)", [SID]);
    const res = apply(s, planReplace(s.db, replayTrees(roots(t.root))));
    expect(res.appliedRows).toBe(3);
    expect(has(s, SID, `${CWD}/docs/sub.md`, "write")).toBe(true);
    expect(jiraRows(s)).toEqual([{ session_id: SID, key: "MEADOW-8045", refs: 1 }]);
    s.close();
  });

  test("the dry run's handle is read-only", () => {
    const s = store("replace.db");
    s.close();
    const ro = openDryRun(join(dir, "replace.db"));
    try {
      expect(() => ro.run("CREATE TABLE t (x)")).toThrow(/readonly/);
    } finally {
      ro.close();
    }
  });

  // ------------------------------------------------------------ fix round 2

  const script = join(import.meta.dir, "..", "scripts", "backfill-session-files.ts");
  const runScript = (args: string[], env: Record<string, string> = {}) => {
    const proc = Bun.spawnSync({
      cmd: [process.execPath, "run", script, ...args],
      env: { ...process.env, FORCE_COLOR: "0", ...env },
    });
    return { code: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString() };
  };

  test("the sentinel refuses a read/write row whose LAST timestamp would move earlier", () => {
    const { s, t } = seeded();
    stale(s);
    s.db.run(
      "UPDATE session_files SET last_ts = '2026-09-15T11:00:00.000Z' WHERE session_id = ? AND path = ? AND op = 'read'",
      [SID, P],
    );
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    expect(plan.sentinel).toEqual([{ sessionId: SID, rows: [`read ${P} (span narrows)`] }]);
    s.close();
  });

  test("an opencode MESSAGES row alone makes the session opencode", () => {
    const { s, t } = seeded();
    stale(s);
    s.db.run(
      `INSERT INTO messages (message_id, request_id, timestamp, local_date, model, provider, host, project,
         session_id, source_file, input, output, cache_read, cache_write_5m, cache_write_1h)
       VALUES ('msg_oc', '', '2026-09-15T10:00:00.000Z', '2026-09-15', 'gpt-5', 'opencode', 'macpro', ?, ?,
         'x.db', 1, 1, 0, 0, 0)`,
      [CWD, SID],
    );
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    expect(plan.skipped.opencode).toBe(1);
    expect(plan.sessions).toEqual([]);
    s.close();
  });

  test("an n-only difference is corrected", () => {
    const { s, t } = seeded();
    s.db.run("UPDATE session_files SET n = 1 WHERE session_id = ? AND path = ? AND op = 'read'", [SID, P]);
    const plan = planReplace(s.db, replayTrees(roots(t.root)));
    expect(plan.stats.files).toMatchObject({ changed: 1, nUp: 1, spanNarrowed: 0, spanWidened: 0 });
    apply(s, plan);
    expect(fileRows(s).find((r) => r.path === P && r.op === "read")!.n).toBe(2);
    s.close();
  });

  test("a dry run with a sentinel refusal exits 1 and writes nothing", () => {
    const { s, t } = seeded();
    stale(s);
    s.db.run("UPDATE session_files SET n = 5 WHERE session_id = ? AND path = ? AND op = 'read'", [SID, P]);
    s.close();
    const before = readFileSync(join(dir, "replace.db"));
    const r = runScript(["--db", join(dir, "replace.db"), "--root", t.root, "--host", "macpro", "--replace", "--dry-run"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("REFUSED by the sentinel");
    expect(r.out).toContain("a real run writes nothing");
    expect(readFileSync(join(dir, "replace.db")).equals(before)).toBe(true);
  });

  test("a refusal found under the lock applies the rest, then fails the run", () => {
    const t = tree();
    second(t);
    const s = store("replace.db");
    backfill(s, roots(t.root));
    stale(s);
    s.db.run(
      `INSERT INTO session_files (session_id, provider, host, agent_id, path, op, first_ts, last_ts, n)
       VALUES (?, 'claude', 'macpro', NULL, ?, 'bash', '2026-09-15T10:00:00.000Z', '2026-09-15T10:00:00.000Z', 1)`,
      [SID2, `${CWD}/stale2.md`],
    );
    s.close();
    const args = ["--db", join(dir, "replace.db"), "--root", t.root, "--host", "macpro"];
    expect(() =>
      runReplace(args, false, {
        beforeApply: (st) =>
          st.db.run(
            `INSERT INTO session_files (session_id, provider, host, agent_id, path, op, first_ts, last_ts, n)
             VALUES (?, 'claude', 'macpro', NULL, ?, 'read', '2026-09-15T10:00:00.000Z', '2026-09-15T10:00:00.000Z', 1)`,
            [SID2, `${CWD}/lost.md`],
          ),
      }),
    ).toThrow(/1 session\(s\) REFUSED by the sentinel.*left untouched and the rest applied/);
    const after = store("replace.db");
    expect(has(after, SID, `${CWD}/stale.md`)).toBe(false);
    expect(has(after, SID2, `${CWD}/stale2.md`)).toBe(true);
    after.close();
  });

  test("--replace with neither --config nor --root is refused: its rows would get this machine's name", () => {
    const home = join(dir, "home");
    const proj = join(home, ".claude", "projects", "-repo-example");
    mkdirSync(proj, { recursive: true });
    const f = join(proj, `${SID}.jsonl`);
    writeFileSync(f, tool("u1", "2026-09-15T10:00:00.000Z", [{ name: "Read", input: { file_path: P } }]));
    utimesSync(f, OLD, OLD);
    store("replace.db").close();
    const r = runScript(["--db", join(dir, "replace.db"), "--replace"], { HOME: home });
    expect(r.out).toContain("--replace needs --config");
    expect(r.code).toBe(1);
    const s = store("replace.db");
    expect(fileRows(s)).toEqual([]);
    s.close();
  });
});

describe("fix round 1 — promptTokens keeps the tokens a page match needs", () => {
  // Imported here so the block stays self-contained; the module has no side effects.
  const { promptTokens } = require("../src/prompt-tokens") as typeof import("../src/prompt-tokens");
  const tok = (s: string) => promptTokens(s, "/home/u");

  test("a #heading anchor or a :12-20 line range after a path is stripped, not fatal", () => {
    expect(tok("open plans/x.mdx#heading and src/a.ts:12-20").paths).toEqual(["plans/x.mdx", "src/a.ts"]);
    expect(tok("see plans/y.mdx#L5-L9 and src/b.ts:3:7").paths).toEqual(["plans/y.mdx", "src/b.ts"]);
  });

  test("an ellipsis, dash or arrow glued to a path ends the token", () => {
    expect(tok("read plans/a.mdx… then").paths).toEqual(["plans/a.mdx"]);
    expect(tok("move a/a.md→b/b.md now").paths).toEqual(["a/a.md", "b/b.md"]);
    expect(tok("rename a.md→b.md").files).toEqual(["a.md", "b.md"]);
    expect(tok("x/one.ts—x/two.ts").paths).toEqual(["x/one.ts", "x/two.ts"]);
    // `a/…/b/c.md` elides the middle: the tail is a relative path, not an absolute one.
    expect(tok("see service/…/plans/x.mdx").paths).toEqual(["plans/x.mdx"]);
  });

  test("markdown emphasis and quotes around a path are stripped", () => {
    expect(tok("_plans/x.mdx_ and __docs/y.md__ and ~~z/q.ts~~").paths).toEqual([
      "plans/x.mdx",
      "docs/y.md",
      "z/q.ts",
    ]);
  });

  test("a reader link keeps neither markdown wrappers nor a link's closing paren, and balances its own", () => {
    expect(tok("**http://localhost:3010/wiki?wiki=mimir&relPath=plans%2Fx.mdx**").links).toEqual([
      { wiki: "mimir", relPath: "plans/x.mdx" },
    ]);
    expect(tok("_http://localhost:3010/wiki?wiki=mimir&relPath=plans%2Fu.mdx_").links).toEqual([
      { wiki: "mimir", relPath: "plans/u.mdx" },
    ]);
    expect(tok("see http://localhost:3010/wiki?wiki=mimir&relPath=plans%2Fa(b).mdx now").links).toEqual([
      { wiki: "mimir", relPath: "plans/a(b).mdx" },
    ]);
    expect(tok("[t](http://localhost:3010/wiki?wiki=mimir&relPath=plans%2Fa(b).mdx).").links).toEqual([
      { wiki: "mimir", relPath: "plans/a(b).mdx" },
    ]);
    expect(tok("[t](http://localhost:3010/wiki?wiki=mimir&relPath=plans%2Fc.mdx)").links).toEqual([
      { wiki: "mimir", relPath: "plans/c.mdx" },
    ]);
  });

  test("an HTML-escaped &amp; between the parameters keeps the link", () => {
    expect(tok("http://localhost:3010/wiki?wiki=mimir&amp;relPath=plans%2Fx.mdx").links).toEqual([
      { wiki: "mimir", relPath: "plans/x.mdx" },
    ]);
  });

  test("a file:// URL is a decoded absolute path", () => {
    expect(tok("open file:///Users/rune/source/My%20Docs/x.html please").paths).toEqual([
      "/Users/rune/source/My Docs/x.html",
    ]);
  });

  test("an empty wiki= falls back to bot=, else null", () => {
    expect(tok("http://localhost:3010/wiki?wiki=&bot=jarvis&relPath=x.md").links).toEqual([
      { wiki: "jarvis", relPath: "x.md" },
    ]);
    expect(tok("http://localhost:3010/wiki?wiki=&relPath=y.md").links).toEqual([{ wiki: null, relPath: "y.md" }]);
    expect(tok("http://localhost:3010/wiki?wiki=&bot=&relPath=z.md").links).toEqual([{ wiki: null, relPath: "z.md" }]);
  });
});

describe("fix round 2 — promptTokens stays linear and keeps ~/ and Unicode-wrapped links", () => {
  const { promptTokens } = require("../src/prompt-tokens") as typeof import("../src/prompt-tokens");
  const tok = (s: string) => promptTokens(s, "/home/u");
  const ms = (s: string) => {
    const t0 = performance.now();
    promptTokens(s, "/home/u");
    return performance.now() - t0;
  };

  test("a long run of _ or ~ before another character is linear, not a backtracking stall", () => {
    expect(ms("_".repeat(8192) + "a")).toBeLessThan(50);
    expect(ms("~".repeat(8192) + "a")).toBeLessThan(50);
  });

  test("unwrapping keeps the ~ of a ~/ home path", () => {
    expect(tok("_~/source/x.md_").paths).toEqual(["/home/u/source/x.md"]);
    expect(tok("~~~/x/y.md~~").paths).toEqual(["/home/u/x/y.md"]);
    expect(tok("~/x/y.md~").paths).toEqual(["/home/u/x/y.md"]);
  });

  test("Unicode quotes, ellipsis and dashes glued to a reader link end it", () => {
    const want = [{ wiki: "mimir", relPath: "plans/x.mdx" }];
    const link = "http://localhost:3010/wiki?wiki=mimir&relPath=plans%2Fx.mdx";
    expect(tok(`«${link}»`).links).toEqual(want);
    for (const end of ["…", "—", "’", "”", "→"]) expect(tok(`see ${link}${end} now`).links).toEqual(want);
    expect(tok(`“${link}”`).links).toEqual(want);
  });
});

describe("bash write attribution — `python3 - ARGS`: `sys.argv[N]` bound to its shell operand", () => {
  const W = "/w";
  const targets = (cmd: string, cwd: string | null = MUNINN) => bashWriteTargets(cmd, cwd);
  /** `python3 - <ops> <<'EOF'` around `body`, after `pre`. */
  const py = (pre: string, ops: string, body: string): string => `${pre}python3 - ${ops} <<'EOF'\n${body}\nEOF`;
  const WRITE1 = `import sys\np=sys.argv[1]; s=open(p).read()\nopen(p,"w").write(s)`;

  // The five plan-writing commands of two real sessions, paths and text made
  // neutral. Each is the shape it is named for; the bodies keep the real
  // structure (a `def rep` that rebinds a global, asserts, a sink at the end).
  const REAL: Array<[string, string, string[]]> = [
    [
      "`S=…; P=…; python3 - \"$P\" \"$S/final.md\"`, `p,bodyf=sys.argv[1],sys.argv[2]` writes p only",
      `S=/s/scratch; P=${W}/plans/campaign.mdx; ` +
        py(
          "",
          `"$P" "$S/final.md"`,
          [
            "import sys,re",
            "p,bodyf=sys.argv[1],sys.argv[2]",
            "t=open(p).read(); body=open(bodyf).read()",
            'm=re.search(r"^## Decisions\\n(.*?)(?=^## )",body,re.S|re.M)',
            "def rep(old,new,count=1):",
            "    global t",
            "    assert t.count(old)==count, (old[:60], t.count(old))",
            "    t=t.replace(old,new)",
            'rep("\\n</Fold>\\n\\n## Sources", "\\n### Run\\n\\n"+m.group(1)+"\\n\\n</Fold>\\n\\n## Sources")',
            'open(p,"w").write(t)',
          ].join("\n"),
        ),
      [`${W}/plans/campaign.mdx`],
    ],
    [
      "`P=…; python3 - \"$P\"`, `p=sys.argv[1]` and a sink after a `def rep`",
      `P=${W}/plans/campaign.mdx; ` +
        py(
          "",
          `"$P"`,
          [
            "import sys",
            "p=sys.argv[1]; t=open(p).read()",
            "def rep(old,new):",
            "    global t",
            "    assert t.count(old)==1,(old[:60],t.count(old)); t=t.replace(old,new)",
            'rep("one","two")',
            'open(p,"w").write(t)',
          ].join("\n"),
        ),
      [`${W}/plans/campaign.mdx`],
    ],
    [
      "`S=…; cd /abs; python3 - rel.mdx $S/dec.md`: a literal relative operand, an unquoted second one",
      `S=/s/scratch; cd ${W}; ` +
        py(
          "",
          "plans/campaign.mdx $S/dec.md",
          [
            "import sys,re",
            "p,decp=sys.argv[1],sys.argv[2]",
            's=open(p,encoding="utf-8").read()',
            'dec=open(decp,encoding="utf-8").read().strip("\\n")',
            "def rep(old,new,count=1):",
            "    global s",
            "    assert s.count(old)>=1, old[:80]",
            "    s=s.replace(old,new,count)",
            'rep("plan_status: in-flight","plan_status: shipped")',
            'open(p,"w",encoding="utf-8").write(s)',
          ].join("\n"),
        ),
      [`${W}/plans/campaign.mdx`],
    ],
    [
      "`cd /abs; python3 - rel.mdx`, `p=sys.argv[1]` with a pairs loop",
      `cd ${W}; ` +
        py(
          "",
          "plans/campaign.mdx",
          [
            "import sys",
            'p=sys.argv[1]; s=open(p,encoding="utf-8").read()',
            'pairs=[("a","b"),("c","d")]',
            "for a,b in pairs:",
            "    assert s.count(a)==1,a; s=s.replace(a,b)",
            'open(p,"w",encoding="utf-8").write(s)',
          ].join("\n"),
        ),
      [`${W}/plans/campaign.mdx`],
    ],
    [
      "`cd /abs; sed -n …; python3 - log.md`: the log entry written through argv",
      `cd ${W}; sed -n 1,5p log.md | cut -c1-200; ` +
        py(
          "",
          "log.md",
          [
            "import sys",
            'p=sys.argv[1]; s=open(p,encoding="utf-8").read()',
            "e='''## [2026-10-23] build | entry\\n\\n'''",
            'i=s.index("## [")',
            'open(p,"w",encoding="utf-8").write(s[:i]+e+s[i:])',
          ].join("\n"),
        ),
      [`${W}/log.md`],
    ],
  ];
  for (const [name, cmd, want] of REAL) {
    test(`${name} (real, neutral paths)`, () => {
      expect(targets(cmd)).toEqual(want);
    });
  }

  test("`M=…; python3 - $M/a.md $M/b.md`: unquoted values with no space expand, both written", () => {
    const body = `import sys\np,idx=sys.argv[1],sys.argv[2]\ns=open(p).read()\nopen(p,"w").write(s)\nopen(idx,"w").write("")`;
    expect(targets(py("M=/m/memory; ", "$M/a.md $M/b.md", body))).toEqual(["/m/memory/a.md", "/m/memory/b.md"]);
  });

  test("the expansion table", () => {
    const one = (pre: string, ops: string) => targets(py(pre, ops, WRITE1));
    expect(one("P=/abs/x.md; ", `"$P"`)).toEqual(["/abs/x.md"]);
    expect(one("P=/abs/x.md; ", `"\${P}"`)).toEqual(["/abs/x.md"]);
    expect(one("P=/abs/x.md; ", "$P")).toEqual(["/abs/x.md"]);
    expect(one("S=/abs; ", `"$S/x.md"`)).toEqual(["/abs/x.md"]);
    expect(one("P=/abs/x.md\n", `"$P"`)).toEqual(["/abs/x.md"]);
    expect(one("A=/a.md B=/abs/x.md; ", `"$B"`)).toEqual(["/abs/x.md"]);
    expect(one("export P=/abs/x.md; ", `"$P"`)).toEqual(["/abs/x.md"]);
    // The last plain assignment wins.
    expect(one("P=/abs/a.md; P=/abs/b.md; ", `"$P"`)).toEqual(["/abs/b.md"]);
    // Unquoted: split on whitespace and globbed, so only a plain value expands.
    expect(one(`P="/abs/a b.md"; `, "$P")).toEqual([]);
    expect(one(`P="/abs/a\tb.md"; `, "$P")).toEqual([]);
    expect(one(`P="/abs/a\nb.md"; `, "$P")).toEqual([]);
    expect(one("P=/abs/*.md; ", "$P")).toEqual([]);
    expect(one("P=/abs/a?.md; ", "$P")).toEqual([]);
    expect(one("P=/abs/[ab].md; ", "$P")).toEqual([]);
    expect(one(`P="/abs/a b.md"; `, `"$P"`)).toEqual(["/abs/a b.md"]);
    // Not expanded by the shell at all.
    expect(one("P=/abs/x.md; ", `'$P'`)).toEqual([]);
    expect(one("P=/abs/x.md; ", `"\\$P"`)).toEqual([]);
    expect(one("P=/abs/x.md; ", "\\$P")).toEqual([]);
    // A prefix assignment applies after expansion, to the command only.
    expect(targets(`P=/abs/x.md python3 - "$P" <<'EOF'\n${WRITE1}\nEOF`)).toEqual([]);
    expect(targets(`P=/abs/a.md; P=/abs/b.md python3 - "$P" <<'EOF'\n${WRITE1}\nEOF`)).toEqual([]);
    // A value that is not a literal.
    expect(one("P=$(echo /abs/x.md); ", `"$P"`)).toEqual([]);
    expect(one("O=/abs; P=$O/x.md; ", `"$P"`)).toEqual([]);
    expect(one(`P="$(cd /abs && pwd)/x.md"; `, `"$P"`)).toEqual([]);
    expect(one("P=`echo /abs/x.md`; ", `"$P"`)).toEqual([]);
    expect(one("", `"$P"`)).toEqual([]);
    expect(one("", `"$1"`)).toEqual([]);
    expect(one("P=/abs/x.md; ", `"\${P:-/y.md}"`)).toEqual([]);
  });

  test("`P=~/x` expands the `~` as bash does after `NAME=`, from the cwd's home", () => {
    const one = (pre: string, cwd: string | null = MUNINN) => targets(py(pre, `"$P"`, WRITE1), cwd);
    expect(one("P=~/notes/x.md; ")).toEqual(["/Users/rune/notes/x.md"]);
    expect(one(`P="~/notes/x.md"; `)).toEqual([]);
    expect(one("P=~/notes/x.md; ", "/private/tmp/claude-501/scratch")).toEqual([]);
    expect(one("P=~root/x.md; ")).toEqual([]);
  });

  test("refused: an assignment inside a block, a subshell, a pipeline or after `||`", () => {
    const one = (pre: string) => targets(py(pre, `"$P"`, WRITE1));
    expect(one("if true; then P=/abs/x.md; fi; ")).toEqual([]);
    expect(one("while false; do P=/abs/x.md; done; ")).toEqual([]);
    expect(one("{ P=/abs/x.md; }; ")).toEqual([]);
    expect(one("(P=/abs/x.md); ")).toEqual([]);
    expect(one("( P=/abs/x.md ); ")).toEqual([]);
    expect(one("x=$(P=/abs/x.md); ")).toEqual([]);
    expect(one("P=/abs/x.md | cat; ")).toEqual([]);
    expect(one("P=/abs/x.md & ")).toEqual([]);
    expect(one("false || P=/abs/x.md; ")).toEqual([]);
    // A top-level value is forgotten by a block that reassigns it.
    expect(one("P=/abs/x.md; if true; then P=/abs/y.md; fi; ")).toEqual([]);
    // A function body may run at any later call.
    expect(one("f() { P=/abs/y.md; }; P=/abs/x.md; f; ")).toEqual([]);
    // A use inside a block leaves the straight line too.
    expect(targets(`P=/abs/x.md; if true; then ${py("", `"$P"`, WRITE1)}\nfi`)).toEqual([]);
  });

  test("refused: a reassignment this cannot follow forgets the value", () => {
    const one = (mid: string) => targets(py(`P=/abs/x.md; ${mid}; `, `"$P"`, WRITE1));
    for (const mid of [
      "read P",
      "read -r P",
      "local P",
      "declare P=/abs/y.md",
      "typeset P",
      "readonly P",
      "unset P",
      "mapfile P",
      "export -n P",
      "printf -v P %s /abs/y.md",
      "for P in /abs/y.md; do :; done",
      "P=$(echo /abs/y.md)",
      "P+=.bak",
      "eval 'P=/abs/y.md'",
      "source ./env.sh",
      ". ./env.sh",
    ]) {
      expect([mid, one(mid)]).toEqual([mid, []]);
    }
    // `export P` alone changes nothing; another name's reassignment neither.
    expect(one("export P")).toEqual(["/abs/x.md"]);
    expect(one("read Q")).toEqual(["/abs/x.md"]);
  });

  test("refused: an earlier unquoted operand that may split or vanish moves every later index", () => {
    const second = `import sys\nq=sys.argv[2]\nopen(q,"w").write("")`;
    const two = (pre: string, first: string) => targets(py(pre, `${first} /abs/x.md`, second));
    expect(two("", "a.txt")).toEqual(["/abs/x.md"]);
    expect(two("", `"$UNSET"`)).toEqual(["/abs/x.md"]);
    expect(two("", `"$(date)"`)).toEqual(["/abs/x.md"]);
    expect(two("A=/a.txt; ", "$A")).toEqual(["/abs/x.md"]);
    expect(two("", "$UNSET")).toEqual([]);
    expect(two(`A="a b"; `, "$A")).toEqual([]);
    expect(two("", "*.txt")).toEqual([]);
    expect(two("", "a?.txt")).toEqual([]);
    expect(two("", "{a,b}.txt")).toEqual([]);
    expect(two("", "$(echo a b)")).toEqual([]);
    expect(two("", "`echo a b`")).toEqual([]);
    expect(two("", "${A:-x}")).toEqual([]);
    // Only operands at or before N matter.
    expect(targets(py("", "/abs/x.md *.txt", WRITE1))).toEqual(["/abs/x.md"]);
  });

  test("only writes: an operand the script only reads is no target", () => {
    const read = `import sys\np=sys.argv[1]\nprint(open(p).read())`;
    expect(targets(py("P=/abs/x.md; ", `"$P"`, read))).toEqual([]);
    expect(targets(py("", "/abs/x.md", `import sys\nprint(open(sys.argv[1]).read())`))).toEqual([]);
    expect(targets(py("", "/abs/x.md", `import sys\nopen(sys.argv[1], "r")`))).toEqual([]);
    // An index with no operand behind it.
    expect(targets(py("", "/abs/x.md", `import sys\nopen(sys.argv[2],"w")`))).toEqual([]);
    // No `-`: python reads stdin, and `sys.argv[1]` has no operand.
    expect(targets(`python3 <<'EOF'\nimport sys\nopen(sys.argv[1],"w")\nEOF`)).toEqual([]);
  });

  test("the sink forms that take `sys.argv[N]`", () => {
    const run = (body: string, ops = "/abs/a.md /abs/b.md") => targets(py("", ops, `import sys, pathlib\nfrom pathlib import Path\n${body}`));
    expect(run(`open(sys.argv[1], "w").write("")`)).toEqual(["/abs/a.md"]);
    expect(run(`open(sys.argv[2], mode="a")`)).toEqual(["/abs/b.md"]);
    expect(run(`Path(sys.argv[1]).write_text("")`)).toEqual(["/abs/a.md"]);
    expect(run(`pathlib.Path(sys.argv[2]).write_bytes(b"")`)).toEqual(["/abs/b.md"]);
    expect(run(`open(Path(sys.argv[1]), "w")`)).toEqual(["/abs/a.md"]);
    expect(run(`p = Path(sys.argv[1])\np.write_text("")`)).toEqual(["/abs/a.md"]);
    expect(run(`p = pathlib.Path(sys.argv[2])\nopen(p, "w")`)).toEqual(["/abs/b.md"]);
    expect(run(`a, b = sys.argv[1], sys.argv[2]\nopen(b, "w")`)).toEqual(["/abs/b.md"]);
    expect(run(`a, b = sys.argv[1], Path(sys.argv[2])\nb.write_text("")`)).toEqual(["/abs/b.md"]);
    expect(run(`a, b = sys.argv[1:3]\nopen(a, "w")`)).toEqual(["/abs/a.md"]);
    expect(run(`a, b = sys.argv[1:]\nopen(b, "w")`)).toEqual(["/abs/b.md"]);
    // A slice whose length disagrees with the names raises before any sink;
    // python clips `[1:4]` to the operands there are.
    expect(run(`a, b = sys.argv[1:4]\nopen(a, "w")`, "/abs/a.md /abs/b.md /abs/c.md")).toEqual([]);
    expect(run(`a, b = sys.argv[1:4]\nopen(a, "w")`)).toEqual(["/abs/a.md"]);
    // A tuple binds only from argv, and a rebinding still unbinds.
    expect(run(`a, b = "x.md", sys.argv[2]\nopen(a, "w")`)).toEqual([]);
    expect(run(`p = sys.argv[1]\np = p + ".bak"\nopen(p, "w")`)).toEqual([]);
    expect(run(`p = sys.argv[1]\ndef f(p):\n    open(p, "w")`)).toEqual([]);
    expect(run(`open(sys.argv[0], "w")`)).toEqual([]);
    expect(run(`open(sys.argv[-1], "w")`)).toEqual([]);
  });

  test("an operand resolves where the shell stands, and not after the body `chdir`s", () => {
    expect(targets(py("cd /w && ", "a.md", WRITE1))).toEqual(["/w/a.md"]);
    expect(targets(py("", "a.md", WRITE1), "/w")).toEqual(["/w/a.md"]);
    expect(targets(py("cd sub && ", "a.md", WRITE1))).toEqual([]);
    expect(targets(py("cd /w && ", "a.md", `import os, sys\nos.chdir("/x")\nopen(sys.argv[1],"w")`))).toEqual([]);
    expect(targets(py("cd /w && ", "/abs/a.md", `import os, sys\nos.chdir("/x")\nopen(sys.argv[1],"w")`))).toEqual([
      "/abs/a.md",
    ]);
  });

  test("expansion is for `python3 -` operands only: redirects, tee, sed -i, cp, mv keep today's rule", () => {
    expect(targets(`P=/abs/x.md; echo hi > "$P"`)).toEqual([]);
    expect(targets(`P=/abs/x.md; echo hi | tee "$P"`)).toEqual([]);
    expect(targets(`P=/abs/x.md; sed -i '' 's/a/b/' "$P"`)).toEqual([]);
    expect(targets(`P=/abs/x.md; cp /tmp/y.md "$P"`)).toEqual([]);
    expect(targets(`P=/abs/x.md; mv /tmp/y.md "$P"`)).toEqual([]);
  });

  // Fix round 1. Each row is [what, command, targets].
  const UNPACK: Array<[string, string, string[]]> = [
    ["`a, b = sys.argv[1:]` with three operands", py("", "/a/x.md /a/y.md /a/z.md", `import sys\na, b = sys.argv[1:]\nopen(a, "w")`), []],
    ["`a, b = sys.argv[1:3]` with one operand", py("", "/a/x.md", `import sys\na, b = sys.argv[1:3]\nopen(a, "w")`), []],
    ["`a, b = sys.argv[1], sys.argv[2]` with one operand", py("", "/a/x.md", `import sys\na, b = sys.argv[1], sys.argv[2]\nopen(a, "w")`), []],
    ["`a, b = sys.argv[1:]` after an operand that may vanish", py("", "/a/x.md $UNSET", `import sys\na, b = sys.argv[1:]\nopen(a, "w")`), []],
    ["`a, b = sys.argv[1], sys.argv[2]` after an operand that may vanish", py("", "/a/x.md $UNSET", `import sys\na, b = sys.argv[1], sys.argv[2]\nopen(a, "w")`), []],
    ["`a, b = sys.argv[1:]` with two operands", py("", "/a/x.md /a/y.md", `import sys\na, b = sys.argv[1:]\nopen(a, "w")`), ["/a/x.md"]],
    ["`a, b = sys.argv[1:3]` with three operands", py("", "/a/x.md /a/y.md /a/z.md", `import sys\na, b = sys.argv[1:3]\nopen(a, "w")`), ["/a/x.md"]],
    ["`a, b = sys.argv[1], sys.argv[2]` with an unknown third operand", py("", `/a/x.md /a/y.md "$U"`, `import sys\na, b = sys.argv[1], sys.argv[2]\nopen(a, "w")`), ["/a/x.md"]],
  ];
  test.each(UNPACK)("refused: an unpack whose lengths disagree raises before the sink — %s", (_, cmd, want) => {
    expect(targets(cmd)).toEqual(want);
  });

  const MAYBE: Array<[string, string, string[]]> = [
    ["after `&&`, over a known value", `P=/abs/x.md; [ -f q ] && P=/abs/y.md; `, []],
    ["after `false &&`", `P=/abs/x.md; false && P=/abs/y.md; `, []],
    ["after `true &&`, with no earlier value", `true && P=/abs/y.md; `, []],
    ["under `!`", `P=/abs/x.md; ! P=/abs/y.md; `, []],
    ["under `time`", `P=/abs/x.md; time P=/abs/y.md; `, []],
    ["an `export` after `&&`", `P=/abs/x.md; [ -f q ] && export P=/abs/y.md; `, []],
    ["after `&&` and a newline", `P=/abs/x.md; [ -f q ] &&\nP=/abs/y.md; `, []],
    ["after `|| … &&`", `P=/abs/x.md; true || false && P=/abs/y.md; `, []],
    ["first in an `&&` list", `P=/abs/y.md && true; `, ["/abs/y.md"]],
    ["after `&&`, then `||`", `P=/abs/x.md; false && P=/abs/y.md || `, []],
    ["after `&&`, then `&& … ||`", `P=/abs/x.md; false && P=/abs/y.md && true || `, []],
    ["after `&&`, then a background `&`", `P=/abs/x.md; false && P=/abs/y.md & `, []],
    ["after `&&`, then a newline", `P=/abs/x.md; false && P=/abs/y.md\n`, []],
    // Later in the same `&&` chain, the command runs only if the assignment did.
    ["after `&&`, used later in the same chain", `cd /w && P=/abs/y.md && `, ["/abs/y.md"]],
    ["an `export` after `&&`, used later in the same chain", `true && export P=/abs/y.md && true && `, ["/abs/y.md"]],
  ];
  test.each(MAYBE)("refused: an assignment that may not run forgets the name — %s", (_, pre, want) => {
    expect(targets(py(pre, `"$P"`, WRITE1))).toEqual(want);
  });

  const SECOND = `import sys\nq=sys.argv[2]\nopen(q,"w").write("")`;
  const MANY: Array<[string, string, string[]]> = [
    ["`\"$@\"`", `"$@" /abs/y.md /abs/z.md`, []],
    ["`\"\${@}\"`", `"\${@}" /abs/y.md /abs/z.md`, []],
    ["`\"$*\"`", `"$*" /abs/y.md /abs/z.md`, []],
    ["`\"\${*}\"`", `"\${*}" /abs/y.md /abs/z.md`, []],
    ["`$@` unquoted", `$@ /abs/y.md /abs/z.md`, []],
    ["`\"\${arr[@]}\"`", `"\${arr[@]}" /abs/y.md /abs/z.md`, []],
    ["`\"\${arr[*]}\"`", `"\${arr[*]}" /abs/y.md /abs/z.md`, []],
    ["`\"x\${arr[@]}y\"`", `"x\${arr[@]}y" /abs/y.md /abs/z.md`, []],
    ["`\"\${@:2}\"`", `"\${@:2}" /abs/y.md /abs/z.md`, []],
    ["a later `\"$@\"` leaves earlier indices", `/abs/w.md /abs/y.md "$@"`, ["/abs/y.md"]],
  ];
  test.each(MANY)("refused: an operand that expands to any number of words moves every later index — %s", (_, ops, want) => {
    expect(targets(py("", ops, SECOND))).toEqual(want);
  });
  test("an operand that expands to any number of words is no target itself", () => {
    expect(targets(py("", `"$@"`, `import sys\nopen(sys.argv[1],"w")`))).toEqual([]);
    expect(targets(py("arr=/abs/x.md; ", `"\${arr[@]}"`, `import sys\nopen(sys.argv[1],"w")`))).toEqual([]);
  });
});

// Fix round 1, batch 2: a name ends where bash ends it, `${P}` unquoted, and
// compound commands that run an assignment or a `python3 -` at another time.
describe("bash write attribution — `python3 -` operands: quote boundaries, `${P}`, functions and `case`", () => {
  const CWD = "/Users/u/cwd";
  const BODY = `import sys\nopen(sys.argv[1],"w").write("x")`;
  const SECOND = `import sys\nopen(sys.argv[2],"w").write("x")`;
  const py = (ops: string, body = BODY): string => `python3 - ${ops} <<'EOF'\n${body}\nEOF`;
  const run = (cmd: string) => bashWriteTargets(cmd, CWD);

  // [what, command, targets]. A "red" row failed on d8ff1f1 for the reason it names.
  const BOUNDARY: Array<[string, string, string[]]> = [
    ['`"$P"_bak` reads `$P`, not `$P_bak`', `P=/abs/a; P_bak=/abs/zz.md; ${py(`"$P"_bak`)}`, ["/abs/a_bak"]],
    ['`$P"_bak"` reads `$P`', `P=/abs/a; P_bak=/abs/zz.md; ${py(`$P"_bak"`)}`, ["/abs/a_bak"]],
    ["`$P'x'` reads `$P`", `P=/abs/a; Px=/abs/zz.md; ${py(`$P'x'`)}`, ["/abs/ax"]],
    ["`$P\\_bak` reads `$P`", `P=/abs/a; P_bak=/abs/zz.md; ${py("$P\\_bak")}`, ["/abs/a_bak"]],
    ["`${P}_bak` reads `$P`", `P=/abs/a; P_bak=/abs/zz.md; ${py("${P}_bak")}`, ["/abs/a_bak"]],
    ['`$"P"` is a locale string, never `$P`', `P=/abs/x.md; ${py(`$"P"`)}`, []],
    ["`$'P'` is an ANSI-C string, never `$P`", `P=/abs/x.md; ${py(`$'P'`)}`, []],
    ['`"$P"_bak` with no `$P` known', `P_bak=/abs/zz.md; ${py(`"$P"_bak`)}`, []],
  ];
  test.each(BOUNDARY)("a name ends at a quote or an escape — %s", (_, cmd, want) => {
    expect(run(cmd)).toEqual(want);
  });

  const BRACE: Array<[string, string, string[]]> = [
    ["`${P}`", `P=/abs/x.md; ${py("${P}")}`, ["/abs/x.md"]],
    ["`${S}/y.md`", `S=/abs; ${py("${S}/y.md")}`, ["/abs/y.md"]],
    ["`${P}` keeps later operands known", `P=/abs/x.md; ${py("${P} /abs/y.md", SECOND)}`, ["/abs/y.md"]],
    ["`${P}` with a space in the value", `P="/abs/a b.md"; ${py("${P}")}`, []],
    ["`${P}` with a glob in the value", `P=/abs/*.md; ${py("${P}")}`, []],
    ["`${P}` with an empty value", `P=; ${py("${P} /abs/y.md", SECOND)}`, []],
    ["`${P:-x}`", `P=/abs/x.md; ${py("${P:-/abs/q.md} /abs/y.md", SECOND)}`, []],
    ["`${P%.md}`", `P=/abs/x.md; ${py("${P%.md} /abs/y.md", SECOND)}`, []],
    ["`${#P}`", `P=/abs/x.md; ${py("${#P} /abs/y.md", SECOND)}`, []],
    ["`${!P}`", `P=/abs/x.md; ${py("${!P} /abs/y.md", SECOND)}`, []],
    ["`${a[0]}`", `a=/abs/x.md; ${py("${a[0]} /abs/y.md", SECOND)}`, []],
    ["`{a,b}` is still brace expansion", py("{a,b}.md /abs/y.md", SECOND), []],
  ];
  test.each(BRACE)("unquoted `${NAME}` expands like `$NAME`, any operator stays unknown — %s", (_, cmd, want) => {
    expect(run(cmd)).toEqual(want);
  });

  const FN: Array<[string, string, string[]]> = [
    ["`f(){ … }` uses `$F` at call time", `F=/a/x.md; f(){ ${py(`"$F"`)}\n}; F=/b/y.md; f`, []],
    ["`function f { … }` uses `$F` at call time", `F=/a/x.md; function f { ${py(`"$F"`)}\n}; F=/b/y.md; f`, []],
    ["`f()` with `{` on the next line", `F=/a/x.md; f()\n{ ${py(`"$F"`)}\n}; F=/b/y.md; f`, []],
    ["`function f` with `{` on the next line", `F=/a/x.md; function f\n{ ${py(`"$F"`)}\n}; F=/b/y.md; f`, []],
    ["`f()` + next-line `{`: its assignment may run at any call", `f()\n{ F=/b/y.md; }; F=/a/x.md; f; ${py(`"$F"`)}`, []],
    ["`function f` + next-line `{`: its assignment may run at any call", `function f\n{ F=/b/y.md; }; F=/a/x.md; f; ${py(`"$F"`)}`, []],
    ["a literal operand in a function body still counts", `f(){ ${py("/abs/x.md")}\n}; f`, ["/abs/x.md"]],
    ["a plain `{ }` group after a function: off the straight line", `f()\n{ :; }; F=/a/x.md; { ${py(`"$F"`)}\n}`, []],
  ];
  test.each(FN)("a `python3 -` in a function body expands no `$VAR` — %s", (_, cmd, want) => {
    expect(run(cmd)).toEqual(want);
  });

  const CASE: Array<[string, string, string[]]> = [
    ["one-line `a) F=…;;`", `F=/a/x.md; case $X in a) F=/b/y.md;; esac; ${py(`"$F"`)}`, []],
    ["one-line `(a) F=…;;`", `F=/a/x.md; case $X in (a) F=/b/y.md;; esac; ${py(`"$F"`)}`, []],
    ["one-line, second arm", `F=/a/x.md; case $X in a) :;; b) F=/b/y.md;; esac; ${py(`"$F"`)}`, []],
    ["one-line `a|b) F=…;;`", `F=/a/x.md; case $X in a|b) F=/b/y.md;; esac; ${py(`"$F"`)}`, []],
    ["multi-line arm", `F=/a/x.md; case $X in\n  a) F=/b/y.md;;\nesac\n${py(`"$F"`)}`, []],
    // Any `case` leaves the straight line, whatever its arms assign.
    ["an arm that assigns nothing", `F=/a/x.md; case $X in a) :;; esac; ${py(`"$F"`)}`, []],
    ["an arm that assigns another name", `F=/a/x.md; case $X in a) G=/b/y.md;; esac; ${py(`"$F"`)}`, []],
  ];
  test.each(CASE)("an assignment in a `case` arm forgets the name — %s", (_, cmd, want) => {
    expect(run(cmd)).toEqual(want);
  });
});

// Fix round 2, batch 1: a `$VAR` operand expands only on a straight-line path
// from its assignment. Any compound command, function, group, subshell, `!`,
// `time`, pipe or background `&` before the operand forgets every name.
describe("bash write attribution — `python3 -` operands: straight-line variables only", () => {
  const CWD = "/Users/u/cwd";
  const py = (ops: string): string =>
    `python3 - ${ops} <<'EOF'\nimport sys\nopen(sys.argv[1],"w").write("x")\nEOF`;
  const run = (cmd: string) => bashWriteTargets(cmd, CWD);

  // [what, command, targets]. Each row reported the first value on 225e804.
  const ROWS: Array<[string, string, string[]]> = [
    ["`case` arm `a )`", `F=/a/x.md; case $X in a ) F=/b/y.md;; esac; ${py(`"$F"`)}`, []],
    ["`case` arm `a)F=…`", `F=/a/x.md; case $X in a)F=/b/y.md;; esac; ${py(`"$F"`)}`, []],
    ['`case` arm `"a")`', `F=/a/x.md; case $X in "a") F=/b/y.md;; esac; ${py(`"$F"`)}`, []],
    ["`case $(…) in`", `F=/a/x.md; case $(echo a) in a) F=/b/y.md;; esac; ${py(`"$F"`)}`, []],
    ["`case $X` with `in` on the next line", `F=/a/x.md; case $X\nin a) F=/b/y.md;; esac; ${py(`"$F"`)}`, []],
    ["`f() if …; fi`, a body without braces", `F=/a/x.md; f() if true; then ${py(`"$F"`)}\nfi; F=/b/y.md; f`, []],
    ["`f ( )` with `{` on the next line", `F=/a/x.md; f ( )\n{ ${py(`"$F"`)}\n}; F=/b/y.md; f`, []],
    ["the first link of a backgrounded `&&` list", `P=/abs/y.md && true & ${py(`"$P"`)}`, []],
    // Regression (passed on 225e804 too): a block nested in a function body.
    ["a block nested in a function body", `F=/a/x.md; f(){ if true; then ${py(`"$F"`)}\nfi; }; F=/b/y.md; f`, []],
  ];
  test.each(ROWS)("no `$VAR` expands past a non-straight-line construct — %s", (_, cmd, want) => {
    expect(run(cmd)).toEqual(want);
  });

  // The rule itself: each construct between `P=…` and the operand forgets
  // `P`, even one that cannot assign it. The cost is a miss, never a target.
  const OFF = [
    "[[ -f q ]]",
    "((n++))",
    "! true",
    "time true",
    "{ :; }",
    "( : )",
    "(:)",
    "true | cat",
    "if true; then :; fi",
    "while false; do :; done",
    "until true; do :; done",
    "for x in a; do :; done",
    "select x in a; do break; done",
    "case a in a) :;; esac",
    "f(){ :; }",
    "function f { :; }",
    "f() ( : )",
    "x=$(echo a | cat)",
  ];
  test.each(OFF)("`P=…; %s; python3 - \"$P\"` expands nothing", (mid) => {
    expect(run(`P=/abs/x.md; ${mid}; ${py(`"$P"`)}`)).toEqual([]);
  });
  // Straight-line: these keep `P`.
  const ON = [
    "true",
    "true && true",
    "true || true",
    "echo if case { } '|' '&'",
    "x=$(echo a)",
    'x="$(echo a | cat)"',
    "cd /w && ls",
  ];
  test.each(ON)("`P=…; %s; python3 - \"$P\"` expands `$P`", (mid) => {
    expect(run(`P=/abs/x.md; ${mid}; ${py(`"$P"`)}`)).toEqual(["/abs/x.md"]);
  });
  test("a background `&` ending its line forgets `P`", () => {
    expect(run(`P=/abs/x.md; true &\n${py(`"$P"`)}`)).toEqual([]);
  });
  // bash passes `/a/x.md`; an assignment inside a `$(…)` forgets the name,
  // so this is a miss. Following it would report `/b/y.md`.
  test("an assignment inside a `$(…)` is not followed", () => {
    expect(run(`P=/a/x.md; x=$(\nP=/b/y.md\n); ${py(`"$P"`)}`)).toEqual([]);
  });
  test("a pipe or `&` after the `python3 -` leaves its operand alone", () => {
    expect(run(`P=/abs/x.md; ${py(`"$P"`)} | cat`)).toEqual(["/abs/x.md"]);
    expect(run(`P=/abs/x.md; ${py(`"$P"`)} &`)).toEqual(["/abs/x.md"]);
  });
  test("off the straight line for good: a later plain assignment is not followed", () => {
    expect(run(`if true; then :; fi; P=/abs/x.md; ${py(`"$P"`)}`)).toEqual([]);
    expect(run(`true | cat; P=/abs/x.md; ${py(`"$P"`)}`)).toEqual([]);
  });
});

// Fix round 2, batch 2: `${!P@}` is any number of words, an out-of-range
// `sys.argv[N]` raises before a later sink, and an operator `${…}` after a
// quoted unknown still splits its word.
describe("bash write attribution — `python3 -` operands: prefix names, argc, operator braces", () => {
  const CWD = "/Users/u/cwd";
  const SECOND = `import sys\nopen(sys.argv[2],"w").write("x")`;
  const py = (ops: string, body = SECOND): string => `python3 - ${ops} <<'EOF'\n${body}\nEOF`;
  const run = (cmd: string) => bashWriteTargets(cmd, CWD);

  const PREFIX: Array<[string, string, string[]]> = [
    ['`"${!P@}"` moves every later index', py(`"\${!P@}" /abs/y.md`), []],
    ['`"${!P*}"` moves every later index', py(`"\${!P*}" /abs/y.md`), []],
    ["`${!P@}` unquoted moves every later index", py(`\${!P@} /abs/y.md`), []],
    ['`"${!P@}"` is no target itself', py(`"\${!P@}"`, `import sys\nopen(sys.argv[1],"w")`), []],
    ['`"${!P@Q}"`: bash 3.2 refuses it, so it is refused too', py(`"\${!P@Q}" /abs/y.md`), []],
    ['`"${!1@}"`: a bad substitution, so the command never runs', py(`"\${!1@}" /abs/y.md`), []],
    ['a later `"${!P@}"` leaves earlier indices', py(`/abs/w.md /abs/y.md "\${!P@}"`), ["/abs/y.md"]],
  ];
  test.each(PREFIX)("`${!NAME@}` / `${!NAME*}` expand to any number of names — %s", (_, cmd, want) => {
    expect(run(cmd)).toEqual(want);
  });

  // [what, operands, body, targets]. One whole-script rule: a `sys.argv[N]`
  // read ANYWHERE, with N at or past the first operand that may split or
  // vanish (else the operand count), refuses every target of the script.
  const ARGC: Array<[string, string, string, string[]]> = [
    ["a top-level read past argc before the sink", "/abs/a.md", `import sys\na = sys.argv[1]\nb = sys.argv[2]\nopen(a,"w")`, []],
    ["a read past argc before a `def` sink is called", "/abs/a.md", `import sys\np = sys.argv[1]\ndef w():\n    open(p,"w")\nq = sys.argv[2]\nw()`, []],
    ["a read past argc in the sink's own statement", "/abs/a.md", `import sys\nopen(sys.argv[1],"w").write(sys.argv[2])`, []],
    ["the first read past argc counts, not the last", "/abs/a.md", `import sys\nb = sys.argv[2]\nopen(sys.argv[1],"w")\nc = sys.argv[3]`, []],
    ["a read past the count when an operand may vanish", "/abs/a.md $U", `import sys\na = sys.argv[1]\nb = sys.argv[3]\nopen(a,"w")`, []],
    ["the last index that exists", `/abs/a.md "$U"`, `import sys\na = sys.argv[1]\nb = sys.argv[2]\nopen(a,"w")`, ["/abs/a.md"]],
    // A direct-valued sink inside a def or lambda, called after the raise.
    ["a `sys.argv` sink in a `def`", "/abs/a.md", `import sys\ndef w():\n    open(sys.argv[1],"w")\nq = sys.argv[2]\nw()`, []],
    ["a literal sink in a `def`", "/abs/a.md", `import sys\ndef w():\n    open("/abs/a.md","w")\nq = sys.argv[2]\nw()`, []],
    ["a `Path(sys.argv[1]).write_text` sink in a `def`", "/abs/a.md", `import sys\nfrom pathlib import Path\ndef w():\n    Path(sys.argv[1]).write_text("x")\nq = sys.argv[2]\nw()`, []],
    ["a sink in a one-line `def`", "/abs/a.md", `import sys\ndef w(): open(sys.argv[1],"w")\nq = sys.argv[2]\nw()`, []],
    ["a sink in a `lambda`", "/abs/a.md", `import sys\nw = lambda: open(sys.argv[1],"w")\nq = sys.argv[2]\nw()`, []],
    // An operand that may vanish: the read is past the first such index.
    ["an unquoted `$U` that may vanish", "/abs/a.md $U", `import sys\na = sys.argv[1]\nb = sys.argv[2]\nopen(a,"w")`, []],
    ['a `"$@"` that may vanish', '/abs/a.md "$@"', `import sys\na = sys.argv[1]\nb = sys.argv[2]\nopen(a,"w")`, []],
    // Blocks that always run.
    ["a read under `if __name__ == \"__main__\":`", "/abs/a.md", `import sys\nif __name__ == "__main__":\n    b = sys.argv[2]\nopen(sys.argv[1],"w")`, []],
    ["a read under `with`", "/abs/a.md", `import sys\nwith open("/dev/null") as f:\n    b = sys.argv[2]\nopen(sys.argv[1],"w")`, []],
    ["a read under `while True:`", "/abs/a.md", `import sys\nwhile True:\n    b = sys.argv[2]\n    break\nopen(sys.argv[1],"w")`, []],
    ["a read under `if True:`", "/abs/a.md", `import sys\nif True:\n    b = sys.argv[2]\nopen(sys.argv[1],"w")`, []],
    ["a read in a class body", "/abs/a.md", `import sys\nclass C:\n    b = sys.argv[2]\nopen(sys.argv[1],"w")`, []],
    ["a read in a `def` called before the sink", "/abs/a.md", `import sys\ndef f():\n    return sys.argv[2]\nf()\nopen(sys.argv[1],"w")`, []],
    ["a read in a comprehension in a `def`", "/abs/a.md", `import sys\ndef f():\n    return [sys.argv[2] for _ in "x"]\nf()\nopen(sys.argv[1],"w")`, []],
    ["a read in an f-string", "/abs/a.md", `import sys\nb = f"{sys.argv[2]}"\nopen(sys.argv[1],"w")`, []],
    ["a statement that starts with the read", "/abs/a.md", `import sys\nsys.argv[2] = "x"\nopen(sys.argv[1],"w")`, []],
    // Accepted misses: python writes `a.md` in each, the rule refuses it.
    ["miss: a read guarded by `len(sys.argv)`", "/abs/a.md", `import sys\nif len(sys.argv) > 2:\n    b = sys.argv[2]\nopen(sys.argv[1],"w")`, []],
    ["miss: a read under `try`/`except IndexError`", "/abs/a.md", `import sys\ntry:\n    b = sys.argv[2]\nexcept IndexError:\n    pass\nopen(sys.argv[1],"w")`, []],
    ["miss: a read in a guarded conditional expression", "/abs/a.md", `import sys\nb = sys.argv[2] if len(sys.argv) > 2 else None\nopen(sys.argv[1],"w")`, []],
    ["miss: a read in a `def` never called", "/abs/a.md", `import sys\ndef f(): return sys.argv[2]\nopen(sys.argv[1],"w")`, []],
    ["miss: a read after the sink", "/abs/a.md", `import sys\nopen(sys.argv[1],"w")\nb = sys.argv[2]`, []],
    // Not a read past the count: these keep their target.
    ["a read of `sys.argv[0]`", "/abs/a.md", `import sys\nb = sys.argv[0]\nopen(sys.argv[1],"w")`, ["/abs/a.md"]],
    ["a slice past the count does not raise", "/abs/a.md", `import sys\nb = sys.argv[2:]\nopen(sys.argv[1],"w")`, ["/abs/a.md"]],
    ["`sys.argv[2]` in a plain string is no read", "/abs/a.md", `import sys\nb = "sys.argv[2]"\nopen(sys.argv[1],"w")`, ["/abs/a.md"]],
    ["`sys.argv[2]` in a comment is no read", "/abs/a.md", `import sys\n# sys.argv[2]\nopen(sys.argv[1],"w")`, ["/abs/a.md"]],
  ];
  test.each(ARGC)("a `sys.argv[N]` read past the safe count refuses the script — %s", (_, ops, body, want) => {
    expect(run(py(ops, body))).toEqual(want);
  });
  const OPERATOR: Array<[string, string, string[]]> = [
    ['`"$Q"${P:-x}` still splits', py(`"$Q"\${P:-x} /abs/y.md`), []],
    ['`"$Q"${P%.md}` still splits', `P=/abs/x.md; ${py(`"$Q"\${P%.md} /abs/y.md`)}`, []],
  ];
  test.each(OPERATOR)("an operator `${…}` after a quoted unknown moves every later index — %s", (_, cmd, want) => {
    expect(run(cmd)).toEqual(want);
  });
});
