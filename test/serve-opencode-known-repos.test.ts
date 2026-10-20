import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../src/server";
import { SqliteStore } from "../src/store";

/**
 * The serve tick forwards `StartServerOptions.opencodeKnownRepos` to
 * `runIngest`, as the one-shot `ingest`/`sync` do through `ingestSources`: a
 * nested checkout the config knows keys its own composition on the serve path
 * too, not only after a `backfill-pipeline --rebuild`.
 */

const NESTED = "/repo/app/nested";
let dir: string;
let ocPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-serve-oc-known-"));
  ocPath = join(dir, "opencode.db");
  const db = new Database(ocPath, { create: true });
  db.exec(`CREATE TABLE session (id text PRIMARY KEY, parent_id text, directory text, title text, time_created int);
           CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created int, time_updated int, data text);
           CREATE TABLE part (id text PRIMARY KEY, message_id text, session_id text,
                              time_created int, time_updated int, data text);`);
  db.query("INSERT INTO session VALUES (?, ?, ?, ?, ?)").run("ses_root", null, NESTED, "root", 0);
  const T = Date.UTC(2026, 9, 15, 12, 0, 0);
  ["gh pr checks 77 -R acme/app", "pbcopy <<'EOF'\nJarvis fix (#77)\nEOF"].forEach((command, i) => {
    const at = T + i * 60_000;
    db.query("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
      `msg_${i}`,
      "ses_root",
      at,
      at + 1000,
      JSON.stringify({ role: "assistant", path: { cwd: NESTED, root: NESTED }, time: { created: at } }),
    );
    db.query("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)").run(
      `prt_${i}`,
      `msg_${i}`,
      "ses_root",
      at,
      at + 1000,
      JSON.stringify({
        type: "tool",
        tool: "bash",
        callID: `toolu_${i}`,
        state: {
          status: "completed",
          input: { command },
          output: "",
          metadata: { exit: 0 },
          time: { start: at, end: at + 2000 },
        },
      }),
    );
  });
  db.close();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function composedOnServeTick(known?: ReadonlySet<string>): Promise<unknown[]> {
  const store = new SqliteStore(join(dir, `usage-${known ? "known" : "bare"}.db`), { host: "macpro" });
  const srv = await startServer({
    store,
    port: 0,
    host: "127.0.0.1",
    roots: [],
    heartbeatPath: null,
    opencodeDbPath: ocPath,
    opencodeHost: "macpro",
    ...(known ? { opencodeKnownRepos: known } : {}),
    rateLimitsDir: join(dir, "no-ratelimits"),
  });
  try {
    return store.db
      .query("SELECT pr_number, repo FROM pipeline_event WHERE kind = 'squash-composed' AND provider = 'opencode'")
      .all();
  } finally {
    srv.stop();
    store.close();
  }
}

test("the serve tick passes opencodeKnownRepos to the opencode ingest", async () => {
  expect(await composedOnServeTick(new Set([NESTED]))).toEqual([{ pr_number: 77, repo: NESTED }]);
  // Control: without the set the hint names the parent repo, so the set is what moved it.
  expect(await composedOnServeTick()).toEqual([{ pr_number: 77, repo: "acme/app" }]);
});
