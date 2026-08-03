// The CLI (src/main.ts) driven as a subprocess over a fixture tree.
//
// main.ts had no test at all, and that is exactly where the defect this file
// pins down lived: `ingest` and `sync` each hand-wrote the scanner's sink
// object and both omitted `sessionMeta`, so a CLI ingest harvested every
// session title into a Map that died with the process — while persisting the
// cursor that stops the next scan from re-reading those bytes. The title was
// gone for good, and every in-process test passed, because every in-process
// test built its own scanner.
//
// So the assertion that matters is not "the CLI runs": it is that the CLI's
// ingest and the serve path's ingest (`runIngest`) leave the SAME six tables
// behind. Never against the real data/usage.db — the subprocess is run with its
// cwd in a temp dir, so even a dropped `--db` could not reach it.

import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, existsSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store";
import { runIngest } from "../src/server";
// Importable because src/main.ts guards its own `main()` behind
// `import.meta.main` — see the note there.
import { IDLE_INGEST_LOG_MS, makeIngestLogger } from "../src/main";
import {
  dumpSqlite,
  writeIngestFixture,
  FIXTURE_ROW_COUNT,
  FIXTURE_SESSION,
  FIXTURE_TITLE,
} from "./ingest-fixture";

const MAIN = join(import.meta.dir, "..", "src", "main.ts");

/** Roughly 10x the observed cold-start cost of one `usage ingest` run. */
const CLI_TIMEOUT_MS = 30_000;

let dir: string;
let root: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-main-"));
  root = writeIngestFixture(dir);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Run the CLI as a subprocess, cwd'd into the temp dir.
 *
 * `process.execPath` rather than a PATH-resolved "bun": the same discipline the
 * capture/reap suites apply with `/bin/bash`, and here it also guarantees the
 * child is the interpreter running this test rather than whichever bun a CI
 * PATH happens to offer. The env is minimal and explicit for the same reason —
 * ingest reads no configuration, so anything inherited could only introduce
 * machine-dependence.
 */
function cli(...args: string[]): { code: number; out: string; err: string } {
  const proc = Bun.spawnSync({
    cmd: [process.execPath, "run", MAIN, ...args],
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "", HOME: dir },
    timeout: CLI_TIMEOUT_MS,
  });
  return {
    code: proc.exitCode,
    out: proc.stdout.toString(),
    err: proc.stderr.toString(),
  };
}

/**
 * Nothing on stderr that reads like a failure.
 *
 * Not `toBe("")`: a toolchain is free to write an install or deprecation notice
 * there, and a suite that fails on that is a suite people learn to ignore. The
 * exit code is asserted separately, so this is the second, narrower net.
 */
function expectNoErrors(err: string): void {
  expect(err).not.toMatch(/error|Error|ERROR|not found|Traceback/);
}

describe("usage ingest", () => {
  test("persists the harvested session title (the sessionMeta omission)", () => {
    const db = join(dir, "cli.db");
    const r = cli("ingest", "--db", db, root);
    expectNoErrors(r.err);
    expect(r.code).toBe(0);

    const store = new SqliteStore(db, { host: "h" });
    // Fails on pre-factory main.ts: the scan harvested this title into the
    // scanner's discarded in-memory Map instead of the store.
    expect(store.sessionTitle(FIXTURE_SESSION)).toBe(FIXTURE_TITLE);
    store.close();
  });

  test("writes exactly what the serve-path ingest writes", () => {
    const cliDb = join(dir, "cli.db");
    expect(cli("ingest", "--db", cliDb, root).code).toBe(0);

    const serveDb = join(dir, "serve.db");
    // No explicit host on EITHER side: the CLI opens its store with the default
    // (`usage ingest <root>` takes bare-string roots, so rows carry the store's
    // own host), and `messages.host` is part of the dump, so the reference side
    // has to default it the same way.
    const serveStore = new SqliteStore(serveDb);
    runIngest(serveStore, [root]);

    const cliStore = new SqliteStore(cliDb);
    expect(dumpSqlite(cliStore)).toEqual(dumpSqlite(serveStore));
    cliStore.close();
    serveStore.close();
  });

  test("reports row counts and is idempotent on a second run", () => {
    const db = join(dir, "cli.db");
    const first = cli("ingest", "--db", db, root);
    expect(first.out).toContain(`Rows: ${FIXTURE_ROW_COUNT} total, ${FIXTURE_ROW_COUNT} new`);

    const second = cli("ingest", "--db", db, root);
    expect(second.code).toBe(0);
    expect(second.out).toContain(`Rows: ${FIXTURE_ROW_COUNT} total, 0 new`);

    // "0 new" is NOT evidence the cursors were persisted: message-id dedup
    // makes a full re-read report 0 new just as happily, which is exactly how a
    // dropped `cursors` sink would hide here. The cursors themselves have to be
    // read back — and they have to be at EOF, or the next ingest re-reads bytes
    // this one already charged for.
    const store = new SqliteStore(db);
    const cursors = store.db
      .query("SELECT file, offset FROM cursors")
      .all() as { file: string; offset: number }[];
    expect(cursors.length).toBe(2); // the main transcript and the subagent's
    for (const c of cursors) expect(c.offset).toBe(statSync(c.file).size);
    store.close();
  });

  test("never touches the default DB when --db is given", () => {
    const db = join(dir, "cli.db");
    expect(cli("ingest", "--db", db, root).code).toBe(0);
    expect(existsSync(join(dir, "data", "usage.db"))).toBe(false);
    expect(existsSync(db)).toBe(true);
  });
});

describe("usage report", () => {
  test("prints the totals of an ingested DB", () => {
    const db = join(dir, "cli.db");
    expect(cli("ingest", "--db", db, root).code).toBe(0);

    const r = cli("report", "--db", db);
    expectNoErrors(r.err);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Per-project totals:");
    expect(r.out).toContain("Grand total:");
    expect(r.out).toContain("Per-day totals (local tz):");
    // The fixture's subagent rows give the per-agent-type section something to
    // say, and its /commit span gives the skill section something to say —
    // both of which only exist because ingest wired those sinks.
    expect(r.out).toContain("Per-agent-type totals:");
    expect(r.out).toContain("Per-skill usage (overlapping slices)");
    // The MCP section is the one that actually pins the `tags` sink. The skill
    // section does NOT: `agent_links.skill` feeds the same UNION, so dropping
    // `tags` from `makeScanner` still leaves a /commit line — just a smaller
    // one (1,100 tokens, the subagent's, instead of 1,460). Hence both the
    // heading and the total.
    expect(r.out).toContain("Per-MCP-server usage (overlapping slices)");
    expect(r.out).toMatch(/\n {2}commit\s.*\s1,460 tok/);
    expect(r.out).toMatch(/\n {2}github\s.*\s120 tok/);
  });
});

describe("usage <unknown>", () => {
  test("exits non-zero with usage text", () => {
    const r = cli("nonsense");
    expect(r.code).toBe(1);
    expect(r.err).toContain("Usage: bun run src/main.ts");
  });
});

describe("makeIngestLogger (the quiet serve tick)", () => {
  /** A logger over a fake clock, collecting the lines it would have printed. */
  function harness(idleMs = IDLE_INGEST_LOG_MS) {
    const lines: string[] = [];
    let nowMs = Date.parse("2026-08-03T09:00:00.000Z");
    const log = makeIngestLogger(() => 1000, {
      now: () => nowMs,
      log: (l) => lines.push(l),
      idleMs,
    });
    return { lines, log, advance: (ms: number) => (nowMs += ms) };
  }

  test("a no-change tick logs NOTHING after the first line", () => {
    const h = harness();
    // The first tick after a restart always speaks — a human is looking then.
    h.log(0);
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]).toContain("ingest: 0 new rows (1,000 total)");

    // 59 minutes of once-a-minute idle ticks: silence. This is the 39,000-line
    // log the change exists for — at the deployed `--interval 1` the old
    // logger wrote every one of these.
    for (let i = 0; i < 59; i++) {
      h.advance(60_000);
      h.log(0);
    }
    expect(h.lines).toHaveLength(1);
  });

  test("but says something once an hour, so silence still means 'alive'", () => {
    const h = harness();
    h.log(0);
    h.advance(60 * 60_000);
    h.log(0);
    expect(h.lines).toHaveLength(2);
    // ...and the hourly clock restarts from the line it just wrote.
    h.advance(59 * 60_000);
    h.log(0);
    expect(h.lines).toHaveLength(2);
  });

  test("a tick that ingested rows always logs, and resets the idle clock", () => {
    const h = harness();
    h.log(0); // startup line
    h.advance(60_000);
    h.log(7);
    expect(h.lines).toHaveLength(2);
    expect(h.lines[1]).toContain("ingest: 7 new rows");
    // The work line counts as the hourly heartbeat: an idle tick right after it
    // is still quiet.
    h.advance(60_000);
    h.log(0);
    expect(h.lines).toHaveLength(2);
  });
});
