import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeScanner } from "../src/scan";
import { SqliteStore } from "../src/store";
import { collectFiles, snapshotCursors } from "../scripts/backfill-search";
import { apply, asPreFix, plan, replay, run, selectFiles, serveRunning } from "../scripts/rederive-api-request";
import { API_CWD, API_SESSION, BLOB_ONLY_JIRA, REAL_JIRA, apiRequestLines, writeApiRequestTranscript } from "./api-request-fixture";

let dir: string;
let root: string;
let db: string;
let port: number;
const portWas = process.env.CLAUDE_USAGE_PORT;
/** A port nothing listens on, so the real serve check passes unless a test listens on it. */
function freePort(): number {
  const l = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const n = l.port;
  l.stop(true);
  return n;
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-rederive-"));
  root = join(dir, "projects");
  db = join(dir, "usage.db");
  port = freePort();
  process.env.CLAUDE_USAGE_PORT = String(port);
});
afterEach(() => {
  if (portWas === undefined) delete process.env.CLAUDE_USAGE_PORT;
  else process.env.CLAUDE_USAGE_PORT = portWas;
  rmSync(dir, { recursive: true, force: true });
});

/** Run `code` in a child bun with `DB` set; resolves once the child prints `ready`. */
async function child(code: string): Promise<Bun.Subprocess<"ignore", "pipe", "inherit">> {
  const proc = Bun.spawn([process.execPath, "-e", code], {
    env: { ...process.env, DB: db }, stdin: "ignore", stdout: "pipe", stderr: "inherit",
  });
  const reader = proc.stdout.getReader();
  let out = "";
  while (!out.includes("ready")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`child exited before ready: ${out}`);
    out += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return proc;
}

const openStoreAt = () => new SqliteStore(db, { host: "macpro", knownHosts: ["mini", "macpro"] });

const OTHER = "0ther000-0000-4000-8000-000000000002";

/**
 * A database as the pre-fix ingest left it: the fixture is ingested from its
 * pre-fix copy (api lines parsed), then the file on disk is the real one again
 * and its cursor is moved to the real file's bytes — the pre-fix ingest read
 * the real file, the copy is only how this test makes today's parser read it
 * that way. A second session without blob lines carries rows that must survive.
 * `lines` truncates the transcript (the default is all of it).
 */
function pollutedStore(lines = apiRequestLines()): string {
  const file = writeApiRequestTranscript(root);
  const real = lines.join("\n") + "\n";
  writeFileSync(file, asPreFix(real));
  const otherDir = join(root, "-Users-rune-source-private-muninn");
  const skillTurn = [
    { type: "user", sessionId: OTHER, uuid: "o1", timestamp: "2026-10-17T09:00:00.000Z", cwd: "/x",
      message: { role: "user", content: "MEADOW-1234 please" } },
    { type: "assistant", sessionId: OTHER, uuid: "o2", requestId: "req_o", timestamp: "2026-10-17T09:00:05.000Z", cwd: "/x",
      message: { id: "msg_other", role: "assistant", model: "claude-opus-5-5", usage: { input_tokens: 1, output_tokens: 1 },
        content: [{ type: "tool_use", id: "toolu_o", name: "Skill", input: { skill: "commit" } }] } },
  ].map((o) => JSON.stringify(o)).join("\n") + "\n";
  mkdirSync(otherDir, { recursive: true });
  writeFileSync(join(otherDir, `${OTHER}.jsonl`), skillTurn);
  const s = new SqliteStore(db, { host: "macpro", knownHosts: ["mini", "macpro"] });
  makeScanner(s).scan([{ dir: root, host: "macpro" }]);
  writeFileSync(file, real);
  const st = statSync(file);
  s.db.query("UPDATE cursors SET offset = ?, size = ?, mtime_ms = ? WHERE file = ?").run(st.size, st.size, st.mtimeMs, file);
  s.close();
  return file;
}

/** A real typed turn naming the blob-only key, appended as the serve job would see it. */
const typedBlobKey = JSON.stringify({ type: "user", sessionId: API_SESSION, uuid: "u3", cwd: API_CWD,
  timestamp: "2026-10-17T10:06:00.000Z", message: { role: "user", content: `now look at ${BLOB_ONLY_JIRA}` } }) + "\n";

function snapshot() {
  const s = new SqliteStore(db, { host: "macpro", knownHosts: ["mini", "macpro"] });
  const all = (sql: string) => s.db.query(sql).all();
  const out = {
    jira: all("SELECT session_id AS s, key, refs FROM session_jira ORDER BY s, key"),
    tags: all("SELECT message_id AS m, name FROM message_tags WHERE kind = 'skill' ORDER BY m, name"),
    link: s.db.query("SELECT skill FROM agent_links WHERE tool_use_id = 'toolu_agent'").get(),
    messages: all("SELECT message_id AS m, host FROM messages ORDER BY m"),
  };
  s.close();
  return out;
}

const args = () => ["--root", root, "--host", "macpro", "--db", db];
const collectAll = () => collectFiles([{ dir: root, host: "macpro" }], { includeSubagents: true });

describe("selectFiles", () => {
  test("an old file of a recently active session is replayed; an old session is not", () => {
    const f = (file: string, mtimeMs: number) => ({ file, mtimeMs, host: "macpro", isProjectRoot: () => false, root: "/r" });
    const picked = selectFiles(
      [
        f("/r/p/s1.jsonl", 2_000),
        f("/r/p/s1/subagents/agent-a.jsonl", 500),
        f("/r/p/s2.jsonl", 500),
        f("/r/p/s2/subagents/agent-b.jsonl", 600),
      ],
      1_000,
    ).map((x) => x.file);
    expect(picked).toEqual(["/r/p/s1.jsonl", "/r/p/s1/subagents/agent-a.jsonl"]);
  });
});

describe("rederive-api-request", () => {
  test("the fixture DB really holds the blob-derived rows", () => {
    pollutedStore();
    const before = snapshot();
    expect(before.jira).toContainEqual({ s: API_SESSION, key: BLOB_ONLY_JIRA, refs: 1 });
    expect(before.jira).toContainEqual({ s: API_SESSION, key: REAL_JIRA, refs: 2 });
    expect(before.tags).toContainEqual({ m: "msg_after", name: "mdx-explainer" });
    expect(before.link).toEqual({ skill: "mdx-explainer" });
  });

  test("--dry-run prints the exact rows and writes nothing", () => {
    const file = pollutedStore();
    const before = snapshot();
    const lines: string[] = [];
    run([...args(), "--dry-run"], (l) => lines.push(l));
    expect(lines).toContain(`  DELETE session_jira ${API_SESSION}: ${BLOB_ONLY_JIRA}`);
    expect(lines).toContain(`  UPDATE session_jira ${API_SESSION} ${REAL_JIRA}: refs 2 -> 1`);
    expect(lines).toContain("  DELETE message_tags msg_after req_2 skill mdx-explainer");
    expect(lines).toContain("  UPDATE agent_links toolu_agent: skill mdx-explainer -> NULL");
    expect(lines).toContain(`  UPDATE cursors ${file}: open_skills ["mdx-explainer"] -> NULL`);
    expect(lines.filter((l) => l.startsWith("  "))).toHaveLength(5);
    expect(snapshot()).toEqual(before);
  });

  test("a real run deletes only the blob-derived rows, and a second run changes nothing", () => {
    pollutedStore();
    const before = snapshot();
    run(args(), () => {});
    const after = snapshot();
    expect(after.jira).toEqual([
      { s: OTHER, key: "MEADOW-1234", refs: 1 },
      { s: API_SESSION, key: REAL_JIRA, refs: 1 },
    ]);
    expect(after.tags).toEqual([
      { m: "msg_other", name: "commit" },
      { m: "msg_skill", name: "mdx-explainer" },
    ]);
    expect(after.link).toEqual({ skill: null });
    expect(after.messages).toEqual(before.messages);

    const lines: string[] = [];
    run(args(), (l) => lines.push(l));
    expect(lines).toContain(
      "Plan: session_jira delete 0, refs lowered 0; message_tags delete 0; agent_links skill reset 0; " +
        "cursors open_skills reset 0",
    );
    expect(snapshot()).toEqual(after);
  });

  test("a key a blob-free file of the same session really names is kept", () => {
    // NEW reads every file of the session, not only the blob files: this
    // subagent file has no blob line, and its real prompt names the blob key.
    const sub = join(root, "-Users-rune-source-private-muninn", API_SESSION, "subagents");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "agent-k.jsonl"), JSON.stringify({ type: "user", sessionId: API_SESSION, uuid: "k1",
      cwd: API_CWD, isSidechain: true, timestamp: "2026-10-17T10:07:00.000Z",
      message: { role: "user", content: `check ${BLOB_ONLY_JIRA}` } }) + "\n");
    pollutedStore();
    expect(snapshot().jira).toContainEqual({ s: API_SESSION, key: BLOB_ONLY_JIRA, refs: 1 });
    run(args(), () => {});
    expect(snapshot().jira).toContainEqual({ s: API_SESSION, key: BLOB_ONLY_JIRA, refs: 1 });
  });

  test("a session ingest moved between the replay and the apply is skipped, so a key typed meanwhile stays", () => {
    // The race: the key exists only in a blob (refs 1); while the replay runs
    // the user types it, and the serve job's MAX(refs) upsert leaves refs at 1,
    // so `refs = ?` cannot tell. The moved cursor can.
    const file = pollutedStore();
    const before = snapshotCursors(db);
    const r = replay(selectFiles(collectAll(), 0));
    const s = new SqliteStore(db, { host: "macpro", knownHosts: ["mini", "macpro"] });
    const p = plan(s.db, r);
    expect(p.jiraDelete.map((x) => x.key)).toEqual([BLOB_ONLY_JIRA]);
    appendFileSync(file, typedBlobKey);
    makeScanner(s).scan([{ dir: root, host: "macpro" }]);
    const done = apply(s.db, p, before);
    const row = s.db.query("SELECT refs FROM session_jira WHERE session_id = ? AND key = ?").get(API_SESSION, BLOB_ONLY_JIRA);
    s.close();
    expect(row).toEqual({ refs: 1 });
    expect(done.jiraDeleted).toBe(0);
    expect(done.sessionsSkipped).toBe(1);
  });

  test("a row whose refs differ from OLD's (a reading outside the replay) is left alone", () => {
    pollutedStore();
    const s = new SqliteStore(db, { host: "macpro", knownHosts: ["mini", "macpro"] });
    // OLD yields refs 1 and 2; production holds more than the replay can explain.
    s.db.query("UPDATE session_jira SET refs = 5 WHERE key = ?").run(BLOB_ONLY_JIRA);
    s.db.query("UPDATE session_jira SET refs = 3 WHERE key = ?").run(REAL_JIRA);
    s.close();
    const lines: string[] = [];
    run(args(), (l) => lines.push(l));
    expect(snapshot().jira).toContainEqual({ s: API_SESSION, key: BLOB_ONLY_JIRA, refs: 5 });
    expect(snapshot().jira).toContainEqual({ s: API_SESSION, key: REAL_JIRA, refs: 3 });
    expect(lines).toContain("  (2 session_jira rows left alone: production's refs differ from OLD's)");
  });

  test("a blob-reopened skill span saved in the cursor is reset, so appended turns are not tagged", () => {
    // Ingested by the pre-fix code up to just before the post-blob turn: the
    // blob reopened `mdx-explainer`, and the cursor saved it open.
    const all = apiRequestLines();
    const file = pollutedStore(all.slice(0, -1));
    const open = () => {
      const s = new SqliteStore(db, { host: "macpro", knownHosts: ["mini", "macpro"] });
      const row = s.db.query("SELECT open_skills AS o FROM cursors WHERE file = ?").get(file);
      s.close();
      return row;
    };
    expect(open()).toEqual({ o: JSON.stringify(["mdx-explainer"]) });
    const lines: string[] = [];
    run(args(), (l) => lines.push(l));
    // The fixed scanner now reads the appended turn from a closed span.
    appendFileSync(file, all.at(-1)! + "\n");
    const s = new SqliteStore(db, { host: "macpro", knownHosts: ["mini", "macpro"] });
    makeScanner(s).scan([{ dir: root, host: "macpro" }]);
    s.close();
    expect(snapshot().tags).not.toContainEqual({ m: "msg_after", name: "mdx-explainer" });
    expect(snapshot().link).toEqual({ skill: null });
    expect(lines).toContain(`  UPDATE cursors ${file}: open_skills ["mdx-explainer"] -> NULL`);
    const again: string[] = [];
    run([...args(), "--dry-run"], (l) => again.push(l));
    expect(again).toContain(
      "Plan: session_jira delete 0, refs lowered 0; message_tags delete 0; agent_links skill reset 0; " +
        "cursors open_skills reset 0",
    );
  });

  test("a cursor behind the bytes the replay read keeps its open_skills", () => {
    // NEW's end-of-file set describes the replayed offset, not this cursor's,
    // so writing it would seed the next read from the wrong place.
    const all = apiRequestLines();
    const file = pollutedStore(all.slice(0, -1));
    appendFileSync(file, all.at(-1)! + "\n");
    const lines: string[] = [];
    run(args(), (l) => lines.push(l));
    const s = new SqliteStore(db, { host: "macpro", knownHosts: ["mini", "macpro"] });
    const row = s.db.query("SELECT open_skills AS o FROM cursors WHERE file = ?").get(file);
    s.close();
    expect(row).toEqual({ o: JSON.stringify(["mdx-explainer"]) });
  });

  test("a real run's cursor line counts the open_skills reset apart from the unchanged rows", () => {
    pollutedStore();
    const lines: string[] = [];
    run(args(), (l) => lines.push(l));
    expect(lines).toContain("Cursors: 1 of 2 snapshotted rows unchanged, as required; 1 open_skills reset by this run (allowed)");
  });
});

describe("rederive-api-request with the serve job up", () => {
  test("another process holding the database open is refused before the replay", async () => {
    pollutedStore();
    const before = snapshot();
    const holder = await child(
      `const { Database } = require("bun:sqlite"); const d = new Database(process.env.DB); d.query("SELECT 1").get(); console.log("ready"); await Bun.sleep(30000);`,
    );
    try {
      expect(serveRunning(db, port)).toEqual([`pid ${holder.pid} has ${db} open`]);
      const lines: string[] = [];
      expect(() => run(args(), (l) => lines.push(l))).toThrow(`refusing before the replay: pid ${holder.pid} has ${db} open`);
      expect(lines.some((l) => l.startsWith("Replayed"))).toBe(false);
    } finally {
      holder.kill();
      await holder.exited;
    }
    expect(snapshot()).toEqual(before);
  });

  test("a listener on the serve port is refused before the replay, dry run included", () => {
    pollutedStore();
    const before = snapshot();
    const l = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
    try {
      for (const extra of [[], ["--dry-run"]]) {
        const lines: string[] = [];
        expect(() => run([...args(), ...extra], (x) => lines.push(x))).toThrow(
          `refusing before the replay: pid ${process.pid} listens on port ${port}`,
        );
        expect(lines.some((x) => x.startsWith("Replayed"))).toBe(false);
      }
    } finally {
      l.stop(true);
    }
    expect(snapshot()).toEqual(before);
  });

  test("a serve job that starts after the replay is refused inside the transaction, and nothing is written", () => {
    pollutedStore();
    const before = snapshot();
    let calls = 0;
    const lines: string[] = [];
    expect(() => run(args(), (l) => lines.push(l), () => (++calls >= 2 ? ["pid 4242 has the database open"] : []))).toThrow(
      "refusing inside the apply transaction; nothing was written: pid 4242 has the database open",
    );
    expect(calls).toBe(2);
    expect(lines.some((l) => l.startsWith("Replayed"))).toBe(true);
    expect(snapshot()).toEqual(before);
  });

  test("a check that fails after the last write rolls every write back", () => {
    pollutedStore();
    const before = snapshot();
    const cursors = snapshotCursors(db);
    const file = join(root, "-Users-rune-source-private-muninn", `${API_SESSION}.jsonl`);
    const s = openStoreAt();
    const p = plan(s.db, replay(selectFiles(collectAll(), 0)));
    let calls = 0;
    expect(() => apply(s.db, p, cursors, () => {
      if (++calls === 2) throw new Error("serve came up");
    })).toThrow("serve came up");
    const open = s.db.query("SELECT open_skills AS o FROM cursors WHERE file = ?").get(file);
    s.close();
    expect(calls).toBe(2);
    expect(open).toEqual({ o: JSON.stringify(["mdx-explainer"]) });
    expect(snapshot()).toEqual(before);
  });
});

describe("rederive-api-request apply guards", () => {
  test("apply checks the serve job under the lock before the first write and after the last", () => {
    pollutedStore();
    const before = snapshotCursors(db);
    const s = openStoreAt();
    const p = plan(s.db, replay(selectFiles(collectAll(), 0)));
    const blobKey = s.db.query("SELECT COUNT(*) AS n FROM session_jira WHERE key = ?");
    const seen: number[] = [];
    apply(s.db, p, before, () => seen.push((blobKey.get(BLOB_ONLY_JIRA) as { n: number }).n));
    s.close();
    expect(seen).toEqual([1, 0]);
  });


  /** A polluted store, its pre-replay cursor snapshot, and a plan with one row in each of the five kinds. */
  function planned() {
    const file = pollutedStore();
    const before = snapshotCursors(db);
    const r = replay(selectFiles(collectAll(), 0));
    const s = openStoreAt();
    const p = plan(s.db, r);
    expect([p.jiraDelete.length, p.jiraRefs.length, p.tagDelete.length, p.linkSkill.length, p.openSkills.length]).toEqual([1, 1, 1, 1, 1]);
    return { file, before, r, s, p };
  }
  const zero = { jiraDeleted: 0, jiraRefs: 0, tagsDeleted: 0, linksSet: 0, openSkillsReset: 0 };

  test("rows that changed since the plan with no cursor moving are left alone, and counted as not written", () => {
    const { file, before, s, p } = planned();
    s.db.query("UPDATE session_jira SET refs = 3 WHERE key = ?").run(BLOB_ONLY_JIRA);
    s.db.query("UPDATE session_jira SET refs = 4 WHERE key = ?").run(REAL_JIRA);
    s.db.query("UPDATE agent_links SET skill = 'commit' WHERE tool_use_id = 'toolu_agent'").run();
    s.db.query("DELETE FROM message_tags WHERE message_id = 'msg_after' AND kind = 'skill'").run();
    s.db.query("UPDATE cursors SET open_skills = '[\"commit\"]' WHERE file = ?").run(file);
    const { reset, ...done } = apply(s.db, p, before);
    const open = s.db.query("SELECT open_skills AS o FROM cursors WHERE file = ?").get(file);
    s.close();
    expect(done).toEqual({ ...zero, sessionsSkipped: 0 });
    expect(reset.size).toBe(0);
    expect(open).toEqual({ o: JSON.stringify(["commit"]) });
    const after = snapshot();
    expect(after.jira).toContainEqual({ s: API_SESSION, key: BLOB_ONLY_JIRA, refs: 3 });
    expect(after.jira).toContainEqual({ s: API_SESSION, key: REAL_JIRA, refs: 4 });
    expect(after.link).toEqual({ skill: "commit" });
  });

  test("an open_skills reset needs the cursor at the planned offset", () => {
    const { file, s, p } = planned();
    s.db.query("UPDATE cursors SET offset = offset - 1 WHERE file = ?").run(file);
    // Snapshot after the move, so only the SQL guard can see it.
    const done = apply(s.db, p, snapshotCursors(db));
    const open = s.db.query("SELECT open_skills AS o FROM cursors WHERE file = ?").get(file);
    s.close();
    expect(done.openSkillsReset).toBe(0);
    expect(open).toEqual({ o: JSON.stringify(["mdx-explainer"]) });
  });

  test("a session that gains a subagent file after the replay is skipped in every kind", () => {
    const { file, before, s, p } = planned();
    const before2 = snapshot();
    const sub = join(root, "-Users-rune-source-private-muninn", API_SESSION, "subagents");
    mkdirSync(sub, { recursive: true });
    const agent = join(sub, "agent-new.jsonl");
    writeFileSync(agent, JSON.stringify({ type: "user", sessionId: API_SESSION, uuid: "n1", cwd: API_CWD, isSidechain: true,
      timestamp: "2026-10-17T10:08:00.000Z", message: { role: "user", content: "a new agent" } }) + "\n");
    makeScanner(s).scan([{ dir: root, host: "macpro" }]);
    expect(s.db.query("SELECT 1 AS hit FROM cursors WHERE file = ?").get(agent)).toEqual({ hit: 1 });
    const { reset, ...done } = apply(s.db, p, before);
    const open = s.db.query("SELECT open_skills AS o FROM cursors WHERE file = ?").get(file);
    s.close();
    expect(done).toEqual({ ...zero, sessionsSkipped: 1 });
    expect(open).toEqual({ o: JSON.stringify(["mdx-explainer"]) });
    const after = snapshot();
    expect({ ...after, messages: undefined }).toEqual({ ...before2, messages: undefined });
  });

  test("a session whose cursor row vanished after the replay is skipped", () => {
    const { file, before, s, p } = planned();
    s.db.query("DELETE FROM cursors WHERE file = ?").run(file);
    const done = apply(s.db, p, before);
    s.close();
    expect(done.jiraDeleted).toBe(0);
    expect(done.sessionsSkipped).toBe(1);
    expect(snapshot().jira).toContainEqual({ s: API_SESSION, key: BLOB_ONLY_JIRA, refs: 1 });
  });

  test("movedSessions is read under the write lock, so a cursor moved while apply waits for it is seen", async () => {
    const { file, before, s, p } = planned();
    const locker = await child(
      `const { Database } = require("bun:sqlite"); const d = new Database(process.env.DB);` +
        `d.exec("PRAGMA busy_timeout = 60000; BEGIN IMMEDIATE"); console.log("ready"); Bun.sleepSync(400);` +
        `d.query("UPDATE cursors SET offset = offset + 1 WHERE file = ?").run(${JSON.stringify(file)}); d.exec("COMMIT");`,
    );
    const done = apply(s.db, p, before);
    await locker.exited;
    s.close();
    expect(locker.exitCode).toBe(0);
    expect(done.sessionsSkipped).toBe(1);
    expect(done.jiraDeleted).toBe(0);
    expect(snapshot().jira).toContainEqual({ s: API_SESSION, key: BLOB_ONLY_JIRA, refs: 1 });
  });

  test("open_skills is not planned from a NEW read of more bytes than the OLD copy", () => {
    pollutedStore();
    const r = replay(selectFiles(collectAll(), 0));
    const s = openStoreAt();
    expect(plan(s.db, r).openSkills).toHaveLength(1);
    r.blobFiles[0]!.bytes -= 1;
    const p = plan(s.db, r);
    s.close();
    expect(p.openSkills).toHaveLength(0);
  });
});
