import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, appendFileSync, rmSync, utimesSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageScanner } from "../src/scan";
import { SqliteStore } from "../src/store";

const FIXTURES = join(import.meta.dir, "fixtures", "skills");
const ROOTS = new Set(["/Users/rune/source/private/torrent-manager"]);
const scanOpts = { isProjectRoot: (p: string) => ROOTS.has(p) };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-tags-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("skill spans and MCP tags over the fixture", () => {
  test("tags rows inside the span; a tool-result user line does not close it", () => {
    const s = new UsageScanner(scanOpts);
    s.scan([FIXTURES]);

    const tags = [...s.messageTags.values()].map(
      (t) => `${t.messageId}:${t.kind}:${t.name}`,
    );
    // sk_a: inside /commit's turn, and it called an MCP tool itself.
    expect(tags).toContain("sk_a:skill:commit");
    expect(tags).toContain("sk_a:mcp:github");
    // sk_b: after the Skill invocation and the (non-boundary) tool_result
    // line — carries BOTH open spans.
    expect(tags).toContain("sk_b:skill:commit");
    expect(tags).toContain("sk_b:skill:code-review");
    // sk_c: after the real user turn — untagged.
    expect(tags.filter((t) => t.startsWith("sk_c"))).toEqual([]);
  });

  test("an agent launched inside a span inherits the innermost skill", () => {
    const s = new UsageScanner(scanOpts);
    s.scan([FIXTURES]);
    expect(s.agentLinks.get("toolu_x")).toEqual({
      toolUseId: "toolu_x",
      agentType: "general-purpose",
      agentId: "a9",
      skill: "code-review",
    });
  });
});

describe("SqliteStore.tagTotals", () => {
  test("skill totals fold direct tags plus inherited subagent rows", () => {
    const store = new SqliteStore(join(dir, "t.db"), { host: "h" });
    const s = new UsageScanner({ ...scanOpts, cursors: store, rows: store, links: store, tags: store });
    s.scan([FIXTURES]);

    const skills = new Map(store.tagTotals("skill").map((t) => [t.name, t]));
    // commit: sk_a (120) + sk_b (240).
    expect(skills.get("commit")!.totalTokens).toBe(120 + 240);
    // code-review: sk_b (240) + the subagent's sk_d (1100), inherited via the
    // launch link's skill.
    expect(skills.get("code-review")!.totalTokens).toBe(240 + 1100);
    expect(skills.get("code-review")!.messages).toBe(2);

    const mcp = store.tagTotals("mcp");
    expect(mcp).toHaveLength(1);
    expect(mcp[0]!.name).toBe("github");
    expect(mcp[0]!.totalTokens).toBe(120);

    // sinceIso filters.
    expect(store.tagTotals("skill", "2026-07-03T10:00:15.000Z").find((t) => t.name === "commit")!.totalTokens).toBe(240);
    store.close();
  });
});

describe("open spans survive incremental scans", () => {
  const line = (obj: object) => JSON.stringify(obj) + "\n";
  const usage = (id: string, ts: string) =>
    line({
      type: "assistant",
      timestamp: ts,
      cwd: "/Users/rune/source/private/torrent-manager",
      sessionId: "s1",
      requestId: `rq_${id}`,
      message: { id, model: "claude-opus-4-8", usage: { input_tokens: 10, output_tokens: 1 } },
    });
  const cmd = line({
    type: "user",
    timestamp: "2026-07-03T10:00:00.000Z",
    cwd: "/Users/rune/source/private/torrent-manager",
    sessionId: "s1",
    message: { role: "user", content: "<command-name>/commit</command-name>" },
  });
  const close = line({
    type: "user",
    timestamp: "2026-07-03T10:02:00.000Z",
    cwd: "/Users/rune/source/private/torrent-manager",
    sessionId: "s1",
    message: { role: "user", content: "done" },
  });

  test("a row appended after the first scan still gets the span tag (SQLite cursors)", () => {
    const proj = join(dir, "projects", "p");
    mkdirSync(proj, { recursive: true });
    const file = join(proj, "a.jsonl");
    const store = new SqliteStore(join(dir, "s.db"), { host: "h" });

    writeFileSync(file, cmd + usage("m1", "2026-07-03T10:00:10.000Z"));
    const s1 = new UsageScanner({ ...scanOpts, cursors: store, rows: store, links: store, tags: store });
    s1.scan([join(dir, "projects")]);

    // The turn continues in a later scan — with a FRESH scanner instance, so
    // the open span must round-trip through the persisted cursor.
    appendFileSync(file, usage("m2", "2026-07-03T10:01:00.000Z") + close + usage("m3", "2026-07-03T10:03:00.000Z"));
    const later = Date.now() / 1000 + 5;
    utimesSync(file, later, later);
    const s2 = new UsageScanner({ ...scanOpts, cursors: store, rows: store, links: store, tags: store });
    s2.scan([join(dir, "projects")]);

    const tagged = (
      store.db.query("SELECT message_id FROM message_tags WHERE kind = 'skill' AND name = 'commit' ORDER BY message_id").all() as { message_id: string }[]
    ).map((r) => r.message_id);
    expect(tagged).toEqual(["m1", "m2"]); // m3 is after the closing user turn
    store.close();
  });
});

describe("tag-attribution DB migration", () => {
  test("adds open_skills + agent_links.skill and clears all cursors", () => {
    const dbPath = join(dir, "old.db");
    // Hand-build the agent-attribution-era schema (PR #8): agent_id exists,
    // agent_links has no skill column, cursors has no open_skills.
    const { Database } = require("bun:sqlite");
    const raw = new Database(dbPath, { create: true });
    raw.exec(`CREATE TABLE messages (
      message_id TEXT NOT NULL, request_id TEXT NOT NULL DEFAULT '',
      timestamp TEXT NOT NULL, local_date TEXT NOT NULL, model TEXT NOT NULL,
      host TEXT NOT NULL, project TEXT NOT NULL, session_id TEXT,
      source_file TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
      cache_read INTEGER NOT NULL, cache_write_5m INTEGER NOT NULL,
      cache_write_1h INTEGER NOT NULL, agent_id TEXT,
      PRIMARY KEY (message_id, request_id));
      CREATE TABLE cursors (file TEXT PRIMARY KEY, offset INTEGER NOT NULL,
        size INTEGER NOT NULL, mtime_ms REAL NOT NULL);
      CREATE TABLE agent_links (tool_use_id TEXT PRIMARY KEY, agent_id TEXT, agent_type TEXT);
      INSERT INTO agent_links VALUES ('t1', 'a1', 'Explore');`);
    raw.query("INSERT INTO cursors VALUES (?, 10, 10, 1)").run("/tree/p/main.jsonl");
    raw.query("INSERT INTO cursors VALUES (?, 10, 10, 1)").run("/tree/p/s/subagents/agent-a1.jsonl");
    raw.close();

    const store = new SqliteStore(dbPath, { host: "h" });
    // ALL cursors cleared (subagents call MCP tools too).
    expect(store.db.query("SELECT COUNT(*) AS n FROM cursors").get()).toEqual({ n: 0 });
    // Existing link survives with a NULL skill; new columns are writable.
    store.upsertLink({ toolUseId: "t1", skill: "commit" });
    const l = store.db.query("SELECT agent_type, skill FROM agent_links WHERE tool_use_id = 't1'").get();
    expect(l).toEqual({ agent_type: "Explore", skill: "commit" });
    store.set("/f.jsonl", { offset: 1, size: 1, mtimeMs: 1, openSkills: ["commit"] });
    expect(store.get("/f.jsonl")!.openSkills).toEqual(["commit"]);
    // Idempotent on reopen.
    store.close();
    const again = new SqliteStore(dbPath, { host: "h" });
    expect(again.get("/f.jsonl")!.openSkills).toEqual(["commit"]);
    again.close();
  });
});
