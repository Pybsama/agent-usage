// The standalone search backfill (scripts/backfill-search.ts).
//
// NEVER against data/usage.db: every case builds its own tree and store in a
// temp dir. Three of the properties asserted here are the ones a comment cannot
// enforce — the mtime-ascending walk order the rowid-window sampling downstream
// rests on, the subagent exclusion, and the promise that this script does not
// touch `cursors`.

import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { SqliteStore } from "../src/store";
import {
  assertSchemaCurrent,
  backfill,
  checkCursors,
  collectFiles,
  parseArgs,
  recordsFromFile,
  snapshotCursors,
  verifyCursors,
} from "../scripts/backfill-search";
import type { RootConfig } from "../src/scan";
import { ftsIntegrityCheck } from "./fts-integrity";

const CWD = "/Users/rune/source/private/torrent-manager";
const line = (obj: object) => JSON.stringify(obj) + "\n";

let dir: string;
let root: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-backfill-"));
  root = join(dir, "projects");
  mkdirSync(root, { recursive: true });
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Write one main transcript with the given typed turns, stamped with `mtime`
 * (seconds since epoch) — the ordering key the whole walk turns on.
 */
function writeSession(session: string, texts: string[], mtime: number): string {
  const project = join(root, "-Users-rune-source-private-torrent-manager");
  mkdirSync(project, { recursive: true });
  const file = join(project, `${session}.jsonl`);
  writeFileSync(
    file,
    texts
      .map((t, i) =>
        line({
          uuid: `${session}-u${i}`,
          sessionId: session,
          cwd: CWD,
          type: "user",
          timestamp: `2026-08-0${i + 1}T10:00:00.000Z`,
          message: { role: "user", content: t },
        }),
      )
      .join(""),
  );
  utimesSync(file, mtime, mtime);
  return file;
}

/** A subagent transcript in each of the two layouts the corpus contains. */
function writeSubagents(mtime: number): void {
  const project = join(root, "-Users-rune-source-private-torrent-manager");
  const nested = join(project, "s1", "subagents");
  mkdirSync(nested, { recursive: true });
  const body = line({
    uuid: "sub-u0",
    sessionId: "s1",
    cwd: CWD,
    type: "assistant",
    timestamp: "2026-08-01T10:00:00.000Z",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "subagent prose that must never be searchable" }],
    },
  });
  // The nested layout, and the FLAT one the rsync'd macpro tree still uses.
  for (const f of [join(nested, "agent-a01.jsonl"), join(project, "agent-a02.jsonl")]) {
    writeFileSync(f, body);
    utimesSync(f, mtime, mtime);
  }
  // ...and a `subagents/` file that is NOT named agent-*, which only the path
  // half of the rule catches.
  const odd = join(nested, "chain-1.jsonl");
  writeFileSync(odd, body);
  utimesSync(odd, mtime, mtime);
}

const roots = (): RootConfig[] => [{ dir: root, host: "mini" }];
const openStore = () => new SqliteStore(join(dir, "t.db"), { host: "mini" });

/** Rows as stored, in id order — the order the walk is supposed to produce. */
function storedTexts(store: SqliteStore): string[] {
  return (
    store.db.query("SELECT text FROM message_text ORDER BY id").all() as { text: string }[]
  ).map((r) => r.text);
}

describe("backfill walk order", () => {
  test("files are read in ASCENDING MTIME, so ids come out chronological", () => {
    // Written newest-first on purpose: a walk that trusted readdir order (which
    // is what the live scanner uses, and what this script deliberately does not)
    // would produce the reverse of what the assertion below wants.
    writeSession("c-newest", ["third session"], 3_000_000);
    writeSession("a-oldest", ["first session"], 1_000_000);
    writeSession("b-middle", ["second session"], 2_000_000);

    expect(collectFiles(roots()).map((f) => f.file.split("/").pop())).toEqual([
      "a-oldest.jsonl",
      "b-middle.jsonl",
      "c-newest.jsonl",
    ]);

    const store = openStore();
    backfill(store, roots());
    expect(storedTexts(store)).toEqual(["first session", "second session", "third session"]);
    store.close();
  });

  test("equal mtimes fall back to path order, so a re-run walks the same way", () => {
    writeSession("b", ["b"], 1_000_000);
    writeSession("a", ["a"], 1_000_000);
    expect(collectFiles(roots()).map((f) => f.file.split("/").pop())).toEqual([
      "a.jsonl",
      "b.jsonl",
    ]);
  });
});

describe("backfill exclusions and content", () => {
  test("no row originates from a subagent transcript, in either layout", () => {
    writeSession("s1", ["a real typed prompt"], 1_000_000);
    writeSubagents(2_000_000);

    expect(collectFiles(roots()).map((f) => f.file.split("/").pop())).toEqual(["s1.jsonl"]);
    // ...and the opt-in that the pipeline backfill runs on (`review_run` rows
    // exist ONLY in these files) takes the same walk the other way, so the two
    // halves of the rule are pinned in the module that owns them.
    expect(
      collectFiles(roots(), { includeSubagents: true })
        .map((f) => f.file.split("/").pop())
        .sort(),
    ).toEqual(["agent-a01.jsonl", "agent-a02.jsonl", "chain-1.jsonl", "s1.jsonl"]);

    const store = openStore();
    backfill(store, roots());
    expect(storedTexts(store)).toEqual(["a real typed prompt"]);
    expect(
      store.db
        .query("SELECT COUNT(*) n FROM message_text WHERE text LIKE '%subagent prose%'")
        .get(),
    ).toEqual({ n: 0 });
    store.close();
  });

  test("rows carry the root's host and the entry's project", () => {
    writeSession("s1", ["hello"], 1_000_000);
    const store = openStore();
    backfill(store, roots());
    expect(
      store.db.query("SELECT session_id, host, project, kind FROM message_text").get(),
    ).toEqual({ session_id: "s1", host: "mini", project: CWD, kind: "user" });
    store.close();
  });

  test("a file that vanished between the walk and the read is skipped, not fatal", () => {
    const f = writeSession("s1", ["hello"], 1_000_000);
    const pending = collectFiles(roots());
    rmSync(f);
    expect(recordsFromFile(pending[0]!)).toEqual([]);
  });

  test("a root that is not on disk is an ERROR, not an empty walk", () => {
    // `walkJsonl` swallows ENOENT because live ingest needs it (a remote root
    // whose rsync has not run yet must not fail the tick). A one-shot backfill
    // inheriting that tolerance indexed 0 of 26k macpro files and exited 0,
    // because a relative `data/remote/macpro` resolved against a non-repo cwd.
    writeSession("s1", ["hello"], 1_000_000);
    expect(() => collectFiles([{ dir: join(dir, "nope"), host: "mini" }])).toThrow(
      /not a directory on disk/,
    );
    // ...and a FILE passed as a root is the same mistake with a different typo.
    const f = join(root, "-Users-rune-source-private-torrent-manager", "s1.jsonl");
    expect(() => collectFiles([{ dir: f, host: "mini" }])).toThrow(/not a directory on disk/);
    // One bad root fails the run rather than quietly halving it.
    expect(() => collectFiles([{ dir: root, host: "mini" }, { dir: join(dir, "nope") }])).toThrow(
      /not a directory on disk/,
    );
  });
});

describe("backfill is idempotent and leaves cursors alone", () => {
  test("a second run inserts nothing and the index stays consistent", () => {
    writeSession("s1", ["one", "two"], 1_000_000);
    const store = openStore();

    const first = backfill(store, roots());
    expect(first.inserted).toBe(2);
    const second = backfill(store, roots());
    expect(second.offered).toBe(2);
    expect(second.inserted).toBe(0);
    expect(storedTexts(store)).toEqual(["one", "two"]);
    ftsIntegrityCheck(store);
    store.close();
  });

  test("the cursors table is untouched — the 2026-07-07 shape this avoids", () => {
    writeSession("s1", ["one"], 1_000_000);
    const store = openStore();
    // A cursor as a live ingest would have left it: at EOF, which is precisely
    // why an ordinary ingest can never backfill this table and why resetting
    // them (the obvious alternative) would replay all of history through every
    // other sink.
    store.set(join(root, "-Users-rune-source-private-torrent-manager", "s1.jsonl"), {
      offset: 999,
      size: 999,
      mtimeMs: 1_000_000_000,
    });
    const before = store.db.query("SELECT * FROM cursors ORDER BY file").all();

    backfill(store, roots());

    expect(store.db.query("SELECT * FROM cursors ORDER BY file").all()).toEqual(before);
    // ...and the backfill still wrote its rows, cursor at EOF notwithstanding.
    expect(storedTexts(store)).toEqual(["one"]);
    store.close();
  });

  test("the guard SNAPSHOTS the rows, so a wipe cannot look like a clean run", () => {
    // The check the script actually runs, in the order it runs it: the snapshot
    // is taken through its own connection BEFORE any store is constructed,
    // because `new SqliteStore(...)` migrates in its constructor and two of
    // those migrations DELETE FROM cursors on a version-behind DB. A baseline
    // taken after that reads 0 before and 0 after — "untouched, as required",
    // describing the 2026-07-07 incident as a clean run.
    const path = join(dir, "t.db");
    const seed = new SqliteStore(path, { host: "mini" });
    seed.set("/a.jsonl", { offset: 1, size: 1, mtimeMs: 1 });
    seed.set("/b.jsonl", { offset: 2, size: 2, mtimeMs: 2, openSkills: ["commit"] });
    seed.close();

    const before = snapshotCursors(path);
    expect([...before.rows.keys()].sort()).toEqual(["/a.jsonl", "/b.jsonl"]);

    const store = new SqliteStore(path, { host: "mini" });
    expect(verifyCursors(before, store.db)).toEqual({
      missing: [],
      changed: [],
      advanced: [],
      added: 0,
    });

    // A wipe is caught by name, not by a count that a concurrent insert could
    // have balanced back out.
    store.db.exec("DELETE FROM cursors WHERE file = '/a.jsonl'");
    expect(verifyCursors(before, store.db).missing).toEqual(["/a.jsonl"]);
    // ...as is a row that stayed but MOVED. A forward offset counts as a benign
    // concurrent ingest only for a file that still EXISTS (see the two tests
    // below); `/b.jsonl` is a fixture path with nothing behind it, so this one
    // is still fatal.
    store.db.exec("UPDATE cursors SET offset = 99 WHERE file = '/b.jsonl'");
    expect(verifyCursors(before, store.db).changed).toEqual(["/b.jsonl"]);
    store.close();
  });

  test("a cursor the LIVE ingest ADVANCED mid-run is benign, not a failure", () => {
    // Measured on a real backfill: the serve job ingested more of 3 live-session
    // transcripts while the script ran, their offsets moved FORWARD, and the
    // guard called that "CURSORS WERE MODIFIED" and exited 1 on a correct run.
    // Forward-only, file still on disk => reported as concurrent ingest.
    const path = join(dir, "adv.db");
    const live = join(dir, "live.jsonl");
    writeFileSync(live, "{}\n");
    const seed = new SqliteStore(path, { host: "mini" });
    seed.set(live, { offset: 10, size: 10, mtimeMs: 10 });
    seed.close();

    const before = snapshotCursors(path);
    const store = new SqliteStore(path, { host: "mini" });
    // What the serve job's next tick writes: more bytes read, new size/mtime,
    // and an open skill span it ended inside.
    store.set(live, { offset: 40, size: 40, mtimeMs: 40, openSkills: ["commit"] });
    const verdict = verifyCursors(before, store.db);
    expect(verdict).toEqual({ missing: [], changed: [], advanced: [live], added: 0 });
    const claim = checkCursors(before, store.db);
    expect(claim.ok).toBe(true);
    expect(claim.line).toContain("advanced by concurrent ingest (benign)");
    // ...and the count it still vouches for excludes the advanced one — said as
    // grammar rather than as "0 of 1 snapshotted rows unchanged, as required",
    // which read as a failed claim on a run that had passed.
    expect(claim.line).toContain("none of the 1 snapshotted rows was modified");
    expect(claim.line).not.toContain("as required");
    store.close();
  });

  test("a TRUNCATE-and-rewrite is fatal even though the offset went up", () => {
    // The one shape that looks like an advance and is a data loss: the file was
    // replaced, so the bytes the old offset accounted for are gone. Probed
    // against the first version of the guard, offset up with size 5000 -> 10
    // was reported as benign concurrent ingest.
    const path = join(dir, "trunc.db");
    const live = join(dir, "trunc.jsonl");
    writeFileSync(live, "{}\n");
    const seed = new SqliteStore(path, { host: "mini" });
    seed.set(live, { offset: 4000, size: 5000, mtimeMs: 100 });
    seed.close();

    const before = snapshotCursors(path);
    const store = new SqliteStore(path, { host: "mini" });
    store.set(live, { offset: 4200, size: 10, mtimeMs: 200 });
    expect(verifyCursors(before, store.db).changed).toEqual([live]);
    expect(checkCursors(before, store.db).ok).toBe(false);
    store.close();
  });

  test("an offset that ran past the file's own size is fatal", () => {
    const path = join(dir, "past.db");
    const live = join(dir, "past.jsonl");
    writeFileSync(live, "{}\n");
    const seed = new SqliteStore(path, { host: "mini" });
    seed.set(live, { offset: 10, size: 100, mtimeMs: 100 });
    seed.close();

    const before = snapshotCursors(path);
    const store = new SqliteStore(path, { host: "mini" });
    store.set(live, { offset: 500, size: 100, mtimeMs: 100 });
    expect(verifyCursors(before, store.db).changed).toEqual([live]);
    store.close();
  });

  test("a cursor that moved BACKWARDS stays fatal, file on disk or not", () => {
    // The direction is the whole distinction: a regressed offset is what makes
    // the next ingest re-read a transcript through every sink, which is the
    // 2026-07-07 shape this guard exists for.
    const path = join(dir, "back.db");
    const live = join(dir, "back.jsonl");
    writeFileSync(live, "{}\n");
    const seed = new SqliteStore(path, { host: "mini" });
    seed.set(live, { offset: 100, size: 100, mtimeMs: 100 });
    seed.close();

    const before = snapshotCursors(path);
    const store = new SqliteStore(path, { host: "mini" });
    store.set(live, { offset: 0, size: 100, mtimeMs: 100 });
    expect(verifyCursors(before, store.db).changed).toEqual([live]);
    expect(checkCursors(before, store.db).ok).toBe(false);
    // A row whose offset did NOT move but whose other columns did is not an
    // ingest either — only `offset` may move, and only upward.
    store.set(live, { offset: 100, size: 999, mtimeMs: 999 });
    expect(verifyCursors(before, store.db).changed).toEqual([live]);
    store.close();
  });

  test("a cursor the LIVE ingest added mid-run is reported, not a failure", () => {
    // A count-only comparison failed a correct run this way: the serve job
    // ingested a file the backfill had not seen, `cursors` grew by one, and the
    // script exited 1 on a database it had not touched.
    const path = join(dir, "t.db");
    const seed = new SqliteStore(path, { host: "mini" });
    seed.set("/a.jsonl", { offset: 1, size: 1, mtimeMs: 1 });
    seed.close();

    const before = snapshotCursors(path);
    const store = new SqliteStore(path, { host: "mini" });
    store.set("/new-from-serve.jsonl", { offset: 5, size: 5, mtimeMs: 5 });
    expect(verifyCursors(before, store.db)).toEqual({
      missing: [],
      changed: [],
      advanced: [],
      added: 1,
    });
    store.close();
  });

  test("snapshotting a database that does not exist yet is empty, not fatal", () => {
    // `--db <newdir>/x.db` is a legitimate scratch invocation; the store creates
    // the file (and its directory) moments later.
    const snap = snapshotCursors(join(dir, "does-not-exist.db"));
    expect(snap.rows.size).toBe(0);
    expect(snap.columns).toEqual([]);
  });

  test("a VERSION-BEHIND cursors table is snapshotted over the columns it has", () => {
    // The DB most in need of this guard is exactly the one whose schema predates
    // `open_skills` — the migration that ADDS that column is one of the two that
    // DELETE FROM cursors. A hardcoded column list made the guard itself die
    // with `no such column: open_skills` on the real 2026-07-07 backup.
    const path = join(dir, "old.db");
    const db = new Database(path, { create: true });
    db.exec(
      `CREATE TABLE cursors (file TEXT PRIMARY KEY, offset INTEGER NOT NULL,
         size INTEGER NOT NULL, mtime_ms REAL NOT NULL)`,
    );
    db.run("INSERT INTO cursors VALUES ('/a.jsonl', 10, 10, 10)");
    db.close();

    const before = snapshotCursors(path);
    expect(before.columns).toEqual(["file", "offset", "size", "mtime_ms"]);

    // Opening the store here MIGRATES: it adds `open_skills` and — this is the
    // whole point — wipes the table.
    const store = new SqliteStore(path, { host: "mini" });
    const verdict = verifyCursors(before, store.db);
    expect(verdict.missing).toEqual(["/a.jsonl"]);
    store.close();
  });

  test("a version-behind database is REFUSED before it is opened", () => {
    // The prevention half of the case above, which the guard could only detect
    // — after a full corpus walk's worth of writes, and after the migrations had
    // already taken the cursors. `prepareBackfill` runs this on the snapshot,
    // before `openStore`.
    const path = join(dir, "behind.db");
    const seed = new SqliteStore(path, { host: "mini" });
    seed.set("/a.jsonl", { offset: 1, size: 1, mtimeMs: 1 });
    seed.db.exec("PRAGMA user_version = 1");
    seed.close();

    const behind = snapshotCursors(path);
    expect(behind.userVersion).toBe(1);
    expect(() => assertSchemaCurrent(behind, path)).toThrow(
      /user_version 1, behind this code's/,
    );
    // The count of rows at stake is in the message: it is what the operator is
    // being asked not to lose.
    expect(() => assertSchemaCurrent(behind, path)).toThrow(/all 1 cursor row/);
  });

  test("a current database, and one that does not exist yet, both pass", () => {
    const path = join(dir, "current.db");
    const seed = new SqliteStore(path, { host: "mini" });
    seed.set("/a.jsonl", { offset: 1, size: 1, mtimeMs: 1 });
    seed.close();
    const snap = snapshotCursors(path);
    expect(snap.userVersion).toBe(SqliteStore.latestVersion());
    expect(() => assertSchemaCurrent(snap, path)).not.toThrow();

    // A scratch `--db` the run is about to create has no schema and nothing to
    // lose; refusing it would break every scratch invocation.
    const fresh = join(dir, "nope.db");
    expect(() => assertSchemaCurrent(snapshotCursors(fresh), fresh)).not.toThrow();
  });

  test("an open_skills reset is counted apart from the unchanged rows", () => {
    const path = join(dir, "reset.db");
    const store = new SqliteStore(path, { host: "mini" });
    store.set("/a.jsonl", { offset: 1, size: 1, mtimeMs: 1, openSkills: ["commit"] });
    store.set("/b.jsonl", { offset: 1, size: 1, mtimeMs: 1 });
    const before = snapshotCursors(path);
    store.db.query("UPDATE cursors SET open_skills = NULL WHERE file = '/a.jsonl'").run();
    const reset = new Map([["/a.jsonl", null]]);
    expect(checkCursors(before, store.db, reset)).toEqual({
      ok: true,
      line: "Cursors: 1 of 2 snapshotted rows unchanged, as required; 1 open_skills reset by this run (allowed)",
    });
    store.db.exec("DELETE FROM cursors WHERE file = '/b.jsonl'");
    const onlyReset = { ...before, rows: new Map([...before.rows].filter(([f]) => f === "/a.jsonl")) };
    expect(checkCursors(onlyReset, store.db, reset).line).toBe(
      "Cursors: none of the 1 snapshotted rows was otherwise modified; 1 open_skills reset by this run (allowed)",
    );
    store.close();
  });

  test("with no cursors to compare, the line says so instead of claiming a check", () => {
    // "all 0 snapshotted rows unchanged, as required" is what a run against a
    // fresh or mistyped `--db` printed: a verified-sounding claim about nothing.
    const path = join(dir, "empty.db");
    const store = new SqliteStore(path, { host: "mini" });
    const none = checkCursors(snapshotCursors(path), store.db);
    expect(none.ok).toBe(true);
    expect(none.line).toMatch(/none to verify/);

    store.set("/a.jsonl", { offset: 1, size: 1, mtimeMs: 1 });
    const before = snapshotCursors(path);
    expect(checkCursors(before, store.db).line).toMatch(/1 of 1 snapshotted rows unchanged/);

    store.db.exec("DELETE FROM cursors");
    const wiped = checkCursors(before, store.db);
    expect(wiped.ok).toBe(false);
    expect(wiped.line).toMatch(/CURSORS WERE MODIFIED/);
    store.close();
  });
});

describe("parseArgs", () => {
  test("flags resolve to absolute paths and --root repeats", () => {
    const a = parseArgs(["--db", "/tmp/x.db", "--root", "/a", "--root", "/b", "--host", "mini"]);
    expect(a.db).toBe("/tmp/x.db");
    expect(a.dbExplicit).toBe(true);
    expect(a.roots).toEqual(["/a", "/b"]);
    expect(a.config).toBeNull();
    expect(a.host).toBe("mini");
    expect(a.remote).toBe(false);
    expect(a.force).toBe(false);
  });

  test("--root REQUIRES --host: an unlabelled root is a permanent mislabel", () => {
    // Bare `--root data/remote/macpro` stamps every macpro row with this
    // machine's own hostname (241k rows, measured) and first-seen-wins makes it
    // unrepairable without a manual DELETE — a later, correct run's writes are
    // the ones that get ignored.
    expect(() => parseArgs(["--root", "/a"])).toThrow(/--root needs --host/);
    expect(parseArgs(["--root", "/a", "--host", "macpro", "--remote"])).toMatchObject({
      roots: ["/a"],
      host: "macpro",
      remote: true,
    });
  });

  test("--host/--remote without --root is a usage error, not a no-op", () => {
    // Config roots carry their own labels; a --host next to --config would read
    // like it overrode them, and does not.
    expect(() => parseArgs(["--config", "/c.json", "--host", "mini"])).toThrow(/only apply/);
    expect(() => parseArgs(["--remote"])).toThrow(/only apply/);
  });

  test("a flag with no value is a usage error, not a silent default", () => {
    // The `argv[++i] ?? default` shape swallows the next flag as a path; see
    // scripts/backup-db.ts, where that cost a confusing failure message.
    expect(() => parseArgs(["--db"])).toThrow(/--db needs a path/);
    expect(() => parseArgs(["--db", "--config", "/x"])).toThrow(/--db needs a path/);
    expect(() => parseArgs(["--nope"])).toThrow(/unknown argument/);
  });

  test("no --db means the repo default, and it is not marked explicit", () => {
    const a = parseArgs([]);
    expect(a.dbExplicit).toBe(false);
    expect(a.db.endsWith("/data/usage.db")).toBe(true);
  });
});
