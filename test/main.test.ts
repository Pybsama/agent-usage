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
import {
  mkdirSync,
  mkdtempSync,
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { shortHostname, SqliteStore } from "../src/store";
import { runIngest } from "../src/server";
import {
  absolutizeConfig,
  knownHostsFromConfig,
  opencodeDbPath,
  parseConfig,
} from "../src/config";
// Importable because src/main.ts guards its own `main()` behind
// `import.meta.main` — see the note there.
import {
  IDLE_INGEST_LOG_MS,
  makeIngestLogger,
  opencodeHostLabel,
  opencodeLine,
  openStore,
  parseArgs,
  parseServeArgs,
  resolveDb,
  serveIngestLogger,
} from "../src/main";
import {
  dumpSqlite,
  FIXTURE_CWD,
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
    runIngest(serveStore, { roots: [root] });

    const cliStore = new SqliteStore(cliDb);
    expect(dumpSqlite(cliStore)).toEqual(dumpSqlite(serveStore));
    cliStore.close();
    serveStore.close();
  });

  test("reports row counts and is idempotent on a second run", () => {
    const db = join(dir, "cli.db");
    const first = cli("ingest", "--db", db, root);
    expect(first.out).toContain(
      `Claude message rows: ${FIXTURE_ROW_COUNT} total, ${FIXTURE_ROW_COUNT} new`,
    );

    const second = cli("ingest", "--db", db, root);
    expect(second.code).toBe(0);
    expect(second.out).toContain(`Claude message rows: ${FIXTURE_ROW_COUNT} total, 0 new`);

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

/**
 * A config file in the temp dir, valid for the fixture tree. `localHost` is a
 * LABEL, deliberately unlike any real `hostname -s` — which is the whole point
 * of the tests below.
 */
function writeConfig(over: Record<string, unknown> = {}): string {
  const path = join(dir, "claude-usage.json");
  writeFileSync(
    path,
    JSON.stringify({
      localRoot: root,
      localHost: "mini",
      remotes: [{ host: "macpro", sshTarget: "macpro:.claude/projects/", root: "data/remote/macpro" }],
      ...over,
    }),
  );
  return path;
}

/**
 * THE THIRD SOURCE, driven through the CLI verbs that build it.
 *
 * This is the pin for the failure the source itself invites: `serve`'s tick,
 * `ingest` and `sync` each used to build their scanners inline, so a source
 * wired into one of them was silently absent from the other two — and `ingest`
 * is the verb a first backfill and `--relink` recovery actually run. All three
 * now go through `runIngest`, and these tests are what would notice if one of
 * them stopped.
 */
describe("the opencode source reaches every verb", () => {
  /** The sanitized opencode corpus, as a database in this test's temp dir. */
  function writeOpencodeDb(): string {
    const path = join(dir, "opencode.db");
    const db = new Database(path, { create: true });
    db.exec(
      readFileSync(
        join(import.meta.dir, "fixtures", "opencode", "opencode-sanitized.sql"),
        "utf8",
      ),
    );
    db.close();
    return path;
  }

  /** Assistant rows the fixture emits — see test/opencode-wire.test.ts. */
  const OPENCODE_ROWS = 13;

  function opencodeCount(dbPath: string): number {
    const s = new SqliteStore(dbPath);
    const n = s.countByProvider("opencode");
    s.close();
    return n;
  }

  test("`ingest` writes opencode rows and counts them SEPARATELY", () => {
    const db = join(dir, "cfg.db");
    const cfg = writeConfig({ opencodeDb: writeOpencodeDb() });
    const r = cli("ingest", "--db", db, "--config", cfg, root);
    expectNoErrors(r.err);
    expect(r.code).toBe(0);

    expect(opencodeCount(db)).toBe(OPENCODE_ROWS);
    // The Claude counter must NOT have absorbed them: this is the line an
    // operator reads to decide whether the Claude ingest worked.
    expect(r.out).toContain(
      `Claude message rows: ${FIXTURE_ROW_COUNT} total, ${FIXTURE_ROW_COUNT} new`,
    );
    expect(r.out).toContain(`opencode message rows: ${OPENCODE_ROWS} total, ${OPENCODE_ROWS} new`);
  });

  test("opencode rows are filed under THIS machine, not the config's localHost", () => {
    // The end-to-end pin for `opencodeHostLabel`, driven through the verb an
    // operator actually runs. This config is the deployed producer's shape: it
    // SERVES nothing (`localHost` names the other machine) and pushes to it, and
    // `hostAliases` is where the two names for this machine already meet. Filing
    // opencode rows under `localHost` put every one of them on a host that has
    // never run opencode.
    const db = join(dir, "hostlabel.db");
    const cfg = writeConfig({
      opencodeDb: writeOpencodeDb(),
      hostAliases: { [shortHostname()]: "macpro" },
    });
    const r = cli("ingest", "--db", db, "--config", cfg, root);
    expectNoErrors(r.err);
    expect(r.code).toBe(0);

    const s = new SqliteStore(db);
    const hosts = s.db
      .query("SELECT DISTINCT host FROM messages WHERE provider = 'opencode'")
      .all() as { host: string }[];
    expect(hosts).toEqual([{ host: "macpro" }]);
    // ...and the Claude rows from the same pass keep the label their ROOT names
    // (`localHost`), so this is about the opencode source and not about the
    // store's default host having moved.
    const claudeHosts = s.db
      .query("SELECT DISTINCT host FROM messages WHERE provider = 'claude'")
      .all() as { host: string }[];
    expect(claudeHosts).toEqual([{ host: "mini" }]);
    s.close();
  });

  test("`sync` writes them too (its own inline scanners are gone)", () => {
    const db = join(dir, "sync.db");
    // No remotes: `sync` says so and runs the local ingest, which is the half
    // this is about. rsync is never invoked.
    const cfg = writeConfig({ opencodeDb: writeOpencodeDb(), remotes: [] });
    const r = cli("sync", "--db", db, "--config", cfg);
    expectNoErrors(r.err);
    expect(r.code).toBe(0);
    expect(opencodeCount(db)).toBe(OPENCODE_ROWS);
    expect(r.out).toContain(`opencode message rows: ${OPENCODE_ROWS} total, ${OPENCODE_ROWS} new`);
  });

  test("a config with no opencodeDb writes none, and SAYS so", () => {
    const db = join(dir, "none.db");
    const cfg = writeConfig();
    const r = cli("ingest", "--db", db, "--config", cfg, root);
    expect(r.code).toBe(0);
    expect(opencodeCount(db)).toBe(0);
    // A LINE EVEN WHEN NOTHING RAN: "not configured" and "the read failed" are
    // indistinguishable in silence.
    expect(r.out).toContain("opencode: no database configured");
  });

  test("a relative opencodeDb resolves against the CONFIG FILE, not the cwd", () => {
    // Same rule as every other path in the config (see `absolutizeConfig`): the
    // base is the config file's own directory. A cwd-relative source path would
    // make the watermark's key — the absolute db path — depend on which
    // directory the ingest was launched from, and each shell would then get its
    // own cursor and its own full re-read.
    const cfg = absolutizeConfig(
      parseConfig(JSON.stringify({ opencodeDb: "state/opencode.db", remotes: [] })),
      "/srv/example",
    );
    expect(cfg.opencodeDb).toBe("/srv/example/state/opencode.db");
    expect(opencodeDbPath(cfg)).toBe("/srv/example/state/opencode.db");
    // An absolute value passes through untouched, and an absent key stays absent
    // — there is deliberately NO default path (see `SyncConfig.opencodeDb`).
    expect(
      absolutizeConfig(
        parseConfig(JSON.stringify({ opencodeDb: "/abs/opencode.db", remotes: [] })),
        "/srv/example",
      ).opencodeDb,
    ).toBe("/abs/opencode.db");
    expect(opencodeDbPath(parseConfig(JSON.stringify({ remotes: [] })))).toBeNull();
    expect(opencodeDbPath(null)).toBeNull();
  });

  test("a configured database that is missing is a SKIP, not a failed ingest", () => {
    const db = join(dir, "missing.db");
    const cfg = writeConfig({ opencodeDb: join(dir, "not-there.db") });
    const r = cli("ingest", "--db", db, "--config", cfg, root);
    expect(r.code).toBe(0);
    // The Claude half still landed — an absent secondary source must not be able
    // to take the ingest down.
    expect(r.out).toContain(
      `Claude message rows: ${FIXTURE_ROW_COUNT} total, ${FIXTURE_ROW_COUNT} new`,
    );
    expect(r.out).toContain("opencode: SKIPPED — no opencode database at ");
    expect(opencodeCount(db)).toBe(0);
  });
});

describe("config + positional roots", () => {
  test("ingest --config X <root> stores rows under the config's own host label", () => {
    // THE DEFECT: with a config, the store gets `knownHosts` = ["mini",
    // "macpro"] but kept defaulting its own `host` to `shortHostname()`
    // ("example-mini"). A positional root carries no per-root host, so every row
    // took that default and the host guard threw on the FIRST one — this whole
    // command was unrunnable, and the same wiring under `serve --config X <dir>`
    // failed every tick forever behind a caught exception.
    const db = join(dir, "cfg.db");
    const cfg = writeConfig();
    const r = cli("ingest", "--db", db, "--config", cfg, root);
    expectNoErrors(r.err);
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      `Claude message rows: ${FIXTURE_ROW_COUNT} total, ${FIXTURE_ROW_COUNT} new`,
    );

    const store = new SqliteStore(db);
    expect(store.hostHistogram()).toEqual([{ host: "mini", messages: FIXTURE_ROW_COUNT }]);
    store.close();
  });

  test("openStore takes the host from the same file as the allow-list", () => {
    const cfg = absolutizeConfig(
      parseConfig(JSON.stringify({ localHost: "mini", remotes: [] })),
      dir,
    );
    const store = openStore(join(dir, "os.db"), cfg);
    expect(store.host).toBe("mini");
    // And the pair is consistent: the store's own default host passes its own
    // guard, which is the invariant that was broken.
    expect(() =>
      store.upsert({
        dedupKey: "k",
        messageId: "k",
        requestId: "r",
        timestamp: "2026-08-03T10:00:00.000Z",
        model: "claude-opus-4-8",
        project: "/p",
        sessionId: "s",
        sourceFile: "/p/s.jsonl",
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        agentId: null,
      }),
    ).not.toThrow();
    store.close();
  });

  test("no config, no opinion: the store keeps its hostname default", () => {
    const store = openStore(join(dir, "os2.db"), null);
    expect(store.host).toBe(new SqliteStore(join(dir, "os3.db")).host);
    store.close();
  });
});

describe("--db resolution", () => {
  test("a TYPED --db wins even when it equals the default string", () => {
    const cfg = absolutizeConfig(parseConfig(JSON.stringify({ db: "/cfg/usage.db" })), dir);
    // The bug: `data/usage.db` typed out and `data/usage.db` defaulted are the
    // same string, and comparing to the default silently threw away the
    // operator's instruction and opened the config's DB instead.
    expect(resolveDb("data/usage.db", cfg, true)).toBe("data/usage.db");
    expect(resolveDb("data/usage.db", cfg, false)).toBe("/cfg/usage.db");
    expect(resolveDb("/elsewhere.db", cfg, true)).toBe("/elsewhere.db");
    expect(resolveDb("data/usage.db", null, false)).toBe("data/usage.db");
  });

  test("both parsers report whether --db was typed", () => {
    expect(parseArgs(["--db", "data/usage.db", "root"])).toMatchObject({
      db: "data/usage.db",
      dbExplicit: true,
      rest: ["root"],
    });
    expect(parseArgs(["root"])).toMatchObject({ db: "data/usage.db", dbExplicit: false });
    expect(parseServeArgs(["--db", "data/usage.db"])).toMatchObject({ dbExplicit: true });
    expect(parseServeArgs([])).toMatchObject({ dbExplicit: false });
  });
});

describe("usage serve --config", () => {
  test("a --config that cannot be loaded exits 1 instead of degrading", () => {
    // `loadConfig` returned null and serve carried on: no host guard, no
    // pathBase, no sourceBase, and `resolveDb` falling back to the cwd-relative
    // data/usage.db — which under the deployed plist IS the live DB. A typo in
    // the plist would have re-ingested history under the raw hostname.
    const r = cli("serve", "--config", join(dir, "does-not-exist.json"));
    expect(r.code).toBe(1);
    expect(r.err).toContain("Config not found");
    expect(existsSync(join(dir, "data", "usage.db"))).toBe(false);
  });

  test("an invalid --config exits 1 too", () => {
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{ not json");
    const r = cli("serve", "--config", bad);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Invalid config");
    expect(existsSync(join(dir, "data", "usage.db"))).toBe(false);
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

describe("usage report --pipeline", () => {
  /**
   * The shipping-pipeline ledger, end to end through the CLI: ingest the
   * fixture tree (which carries a `gh pr merge`, its result, a review floor, a
   * split check and a CI-paused line), then render the report.
   *
   * `--since` is passed as a date BEFORE the fixture's timestamps, and asserted
   * on, because the default window is a trailing 14 days and the fixture is
   * dated 2026-07-04 — a report that silently found nothing would otherwise
   * pass every "does it run" assertion there is.
   */
  /**
   * A throwaway git checkout with one commit, whose subject is a real squash
   * subject — what `merge_confirm` is supposed to find.
   *
   * Built rather than mocked because this is the ONE place `spawnGitLog` runs
   * for real, and because the alternative is worse: the fixture's project path
   * is `/Users/rune/source/private/torrent-manager`, which happens to be a real
   * checkout on the machine this was written on, so a test that let the repo key
   * resolve to itself would read that developer's history and score differently
   * everywhere else. `repoPaths` points the resolver here instead.
   */
  function writeConfirmRepo(subject: string): string {
    const repo = join(dir, "confirm-repo");
    mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) =>
      Bun.spawnSync({
        cmd: ["git", "-C", repo, ...args],
        env: {
          PATH: process.env.PATH ?? "",
          HOME: dir,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.com",
        },
      });
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "f.txt"), "x\n");
    git("add", "f.txt");
    git("commit", "-q", "-m", subject);
    return repo;
  }

  test("emits the audit tables instead of the usage report", () => {
    const db = join(dir, "cli.db");
    expect(cli("ingest", "--db", db, root).code).toBe(0);
    // The fixture composes a squash message for #43 and never merges it — the
    // "composed, unconfirmed" state — so confirming it in git is what proves the
    // refresh step is wired into the report rather than merely printed. The
    // commit subject is the one the fixture COMPOSED, byte for byte: a
    // confirmation must match the subject and not merely the `(#N)`.
    const repo = writeConfirmRepo("Hold the fixture tree to nine sinks (#43)");
    const cfgPath = join(dir, "cfg.json");
    writeFileSync(cfgPath, JSON.stringify({ repoPaths: { [FIXTURE_CWD]: repo } }));

    const r = cli(
      "report",
      "--pipeline",
      "--since",
      "2026-07-01T00:00:00Z",
      "--db",
      db,
      "--config",
      cfgPath,
    );
    expectNoErrors(r.err);
    expect(r.code).toBe(0);
    // The standard report's sections are REPLACED, not appended to.
    expect(r.out).not.toContain("Per-project totals:");
    expect(r.out).toContain("# Shipping-pipeline ledger — since 2026-07-01T00:00:00.000Z");
    expect(r.out).toContain("## Compliance");
    expect(r.out).toContain("## Merges");
    // The fixture's merge, landed, with both gates associated and nothing
    // silently unreviewed...
    expect(r.out).toContain("| #42 | merged |");
    expect(r.out).toMatch(/\| Merges in window \| 2 \|/);
    // Counted over LANDED merges — a composition that was never confirmed is
    // not a reviewed-or-not merge. Both of these landed (#43 via the scrape).
    expect(r.out).toMatch(/\| Review floor stated[^|]*\| 2 \| 2 landed \| 100% \|/);
    expect(r.out).toMatch(/\*\*Silently unreviewed\*\*.*\| \*\*0\*\* \|/);
    expect(r.out).toContain("CI paused");
    // ...and the composition, promoted to `merged` by the git scrape that ran
    // as a step of this report.
    expect(r.out).toContain("| #43 | merged |");
    expect(r.out).toContain("## merge_confirm refresh");
    expect(r.out).toContain("1 confirmation from 1 commit");
    expect(r.out).toContain("git fetch");
    // The quote that put the gate on the row is carried, so a reader can
    // disagree with an association without re-deriving it.
    expect(r.out).toContain("gate-review-floor");
  });

  test("a repo the config cannot resolve is reported, and its merge stays unconfirmed", () => {
    const db = join(dir, "cli.db");
    expect(cli("ingest", "--db", db, root).code).toBe(0);
    // No `repoPaths`, and the fixture's project is not a checkout under this
    // test's HOME — so the scrape has nowhere to look and must say so rather
    // than leave the reader unable to tell "unconfirmed" from "unchecked".
    const cfgPath = join(dir, "empty.json");
    writeFileSync(cfgPath, JSON.stringify({ repoPaths: { "some/other": join(dir, "x") } }));
    const r = cli(
      "report",
      "--pipeline",
      "--since",
      "2026-07-01T00:00:00Z",
      "--db",
      db,
      "--config",
      cfgPath,
    );
    expect(r.code).toBe(0);
    // Only meaningful when the fixture's project really is absent here, which is
    // the case everywhere except the machine that has that checkout.
    if (!existsSync(join(FIXTURE_CWD, ".git"))) {
      expect(r.out).toContain("unresolved");
      expect(r.out).toContain("| #43 | composed-unconfirmed |");
    }
  });

  test("a --since that is not a date fails loudly rather than reporting a guess", () => {
    const db = join(dir, "cli.db");
    expect(cli("ingest", "--db", db, root).code).toBe(0);
    const r = cli("report", "--pipeline", "--since", "last tuesday", "--db", db);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("since last tuesday is not a date");
  });

  test("a rolled-over --since is rejected, not silently moved", () => {
    // `new Date(2026, 98, 99)` does not throw, it lands in 2034. The CLI used to
    // print a confident report about that window and exit 0, while the route
    // 400'd the same string — the drift the shared parser exists to close.
    const db = join(dir, "cli.db");
    expect(cli("ingest", "--db", db, root).code).toBe(0);
    const r = cli("report", "--pipeline", "--since", "2026-99-99", "--db", db);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("is not a real date");
    expect(r.out).not.toContain("Shipping-pipeline ledger");
  });

  test("a bare --since is an error, not a silent default window", () => {
    const db = join(dir, "cli.db");
    expect(cli("ingest", "--db", db, root).code).toBe(0);
    const r = cli("report", "--pipeline", "--since", "--db", db);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("since is empty");
  });

  test("--no-refresh reads the stored confirmations and writes nothing", () => {
    // `report` is a read-only verb everywhere else, and the pipeline report is
    // the one that scrapes git and upserts `merge_confirm`. It says so, and it
    // can be told not to.
    const db = join(dir, "norefresh.db");
    expect(cli("ingest", "--db", db, root).code).toBe(0);
    const repo = writeConfirmRepo("Hold the fixture tree to nine sinks (#43)");
    const cfgPath = join(dir, "norefresh.json");
    writeFileSync(cfgPath, JSON.stringify({ repoPaths: { [FIXTURE_CWD]: repo } }));
    const r = cli(
      "report",
      "--pipeline",
      "--no-refresh",
      "--since",
      "2026-07-01T00:00:00Z",
      "--db",
      db,
      "--config",
      cfgPath,
    );
    expect(r.code).toBe(0);
    expect(r.err).toContain("no merge_confirm refresh");
    expect(r.out).not.toContain("## merge_confirm refresh");
    // Nothing was scraped, so the composition is still unconfirmed.
    expect(r.out).toContain("| #43 | composed-unconfirmed |");
    const db2 = new Database(db, { readonly: true });
    try {
      expect((db2.query("SELECT COUNT(*) n FROM merge_confirm").get() as { n: number }).n).toBe(0);
    } finally {
      db2.close();
    }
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
    /** One tick's counts, spelled the way the serve loop spells them. */
    const tick = (claude: number, opencode = 0, opencodeSkipped: string | null = null) =>
      log({ claude, opencode, opencodeSkipped });
    return { lines, log: tick, advance: (ms: number) => (nowMs += ms) };
  }

  test("a no-change tick logs NOTHING after the first line", () => {
    const h = harness();
    // The first tick after a restart always speaks — a human is looking then.
    h.log(0);
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]).toContain("ingest: 0 new Claude message rows (1,000 total)");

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

  test("the line SPLITS the providers, and a skipped source breaks the silence", () => {
    const h = harness();
    h.log(0); // startup line
    h.advance(60_000);

    // opencode rows are work: a tick that wrote only those must not read as an
    // idle tick, and must not have its rows counted as Claude ones.
    h.log(0, 40);
    expect(h.lines).toHaveLength(2);
    expect(h.lines[1]).toContain("ingest: 0 new Claude message rows");
    expect(h.lines[1]).toContain("40 new opencode rows");

    // A configured source that did not run is exactly what a quiet log hides.
    h.advance(60_000);
    h.log(0, 0, "no opencode database at /gone.db");
    expect(h.lines).toHaveLength(3);
    expect(h.lines[2]).toContain("opencode SKIPPED (no opencode database at /gone.db)");

    // The source coming BACK is news too — the reason changed, from a string to
    // null — so the recovery gets its one line.
    h.advance(60_000);
    h.log(0);
    expect(h.lines).toHaveLength(4);
    expect(h.lines[3]).not.toContain("SKIPPED");

    // ...and a plain idle tick after that is silent again, so the three lines
    // above are about the opencode fields rather than about the quiet policy
    // having been lost.
    h.advance(60_000);
    h.log(0);
    expect(h.lines).toHaveLength(4);
  });

  test("a skip reason that does not CHANGE stops being news after one line", () => {
    // The spam this qualifier exists for. `opencodeSkipped` is recomputed from a
    // persistent condition (a database path that is not there) on every tick, so
    // without the change test every one of them was "notable" — one line a
    // minute under the serve plist's `--interval 1`, 1,440 a day, all saying the
    // same sentence.
    const h = harness();
    const reason = "no opencode database at /gone.db";
    h.log(0, 0, reason); // startup line, which also carries the reason
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]).toContain(`opencode SKIPPED (${reason})`);

    // 59 more minutes of the same failure: nothing more to say.
    for (let i = 0; i < 59; i++) {
      h.advance(60_000);
      h.log(0, 0, reason);
    }
    expect(h.lines).toHaveLength(1);

    // The hourly heartbeat still fires, and still carries the reason — silence
    // must not become "we forgot to mention the source is down".
    h.advance(60_000);
    h.log(0, 0, reason);
    expect(h.lines).toHaveLength(2);
    expect(h.lines[1]).toContain(`opencode SKIPPED (${reason})`);

    // A DIFFERENT reason is news immediately, inside the idle hour.
    h.advance(60_000);
    h.log(0, 0, "cannot open the opencode database read-only at /gone.db");
    expect(h.lines).toHaveLength(3);
    expect(h.lines[2]).toContain("cannot open the opencode database read-only");
  });

  test("a tick that ingested rows always logs, and resets the idle clock", () => {
    const h = harness();
    h.log(0); // startup line
    h.advance(60_000);
    h.log(7);
    expect(h.lines).toHaveLength(2);
    expect(h.lines[1]).toContain("ingest: 7 new Claude message rows");
    // The work line counts as the hourly heartbeat: an idle tick right after it
    // is still quiet.
    h.advance(60_000);
    h.log(0);
    expect(h.lines).toHaveLength(2);
  });
});

describe("opencodeHostLabel (which machine an opencode row is filed under)", () => {
  /** The deployed shape: this checkout serves nothing and pushes to the mini. */
  const producerCfg = () =>
    parseConfig(
      JSON.stringify({
        localHost: "mini",
        hostAliases: { "example-mini": "mini", "example-laptop": "macpro" },
        remotes: [{ host: "macpro", sshTarget: "macpro:.claude/projects/" }],
      }),
    );

  test("is the label of THIS machine, not the config's localHost", () => {
    // THE BUG THIS PINS. `localHost` is the label of the machine that SERVES the
    // dashboard; on a producer host, that is a different machine. Filing
    // opencode rows under it puts every one of them on a host that has never run
    // opencode — the `messages.host` corruption class the 2026-07-07 incident is
    // named for, and one no total can see.
    expect(opencodeHostLabel(producerCfg(), "example-laptop")).toBe("macpro");
    expect(opencodeHostLabel(producerCfg(), "example-laptop")).not.toBe("mini");
  });

  test("`macpro` is a label the store's host guard ACCEPTS", () => {
    // The premise the assertion above rests on, measured rather than assumed:
    // the in-code comment this replaces claimed `localHost` was "the only label
    // that WORKS". `knownHosts` is `[localHost, ...remotes[].host]`, so the
    // remote's own label is accepted too — which is why the true label is
    // storable and the whole fix is possible.
    const cfg = producerCfg()!;
    expect(knownHostsFromConfig(cfg)).toEqual(["mini", "macpro"]);
    const store = new SqliteStore(join(dir, "hostguard.db"), {
      host: cfg.localHost!,
      knownHosts: knownHostsFromConfig(cfg),
    });
    expect(() =>
      store.upsert({
        dedupKey: "oc-1 ",
        messageId: "oc-1",
        requestId: null,
        timestamp: "2026-08-30T10:00:00.000Z",
        model: "claude-opus-4-8",
        project: "/repo/example",
        host: opencodeHostLabel(cfg, "example-laptop"),
        sessionId: "ses_x",
        sourceFile: "/tmp/opencode.db",
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        agentId: null,
        provider: "opencode",
      }),
    ).not.toThrow();
    expect(
      store.db.query("SELECT host FROM messages").all(),
    ).toEqual([{ host: "macpro" }]);
    store.close();
  });

  test("falls back to localHost only when this machine is in no label", () => {
    // A single-machine deployment: no alias, and the raw name is not a label.
    // `localHost` IS this machine there, so it is the right answer — and it is
    // the only one the host guard would accept.
    const solo = parseConfig(JSON.stringify({ localHost: "mac", remotes: [] }));
    expect(opencodeHostLabel(solo, "some-laptop")).toBe("mac");
  });

  test("takes the raw hostname when the config names machines by it", () => {
    // No `hostAliases`, and the raw name is itself a configured label — the
    // alias step finds nothing, and falling through to `localHost` would be the
    // original bug in a config that never needed an alias.
    const cfg = parseConfig(
      JSON.stringify({
        localHost: "mini",
        remotes: [{ host: "example-laptop", sshTarget: "x:y/" }],
      }),
    );
    expect(opencodeHostLabel(cfg, "example-laptop")).toBe("example-laptop");
  });

  test("an alias to a label the config does not know is ignored", () => {
    // `hostAliases` is validated as a map of strings and nothing checks its
    // VALUES against the host labels (see `SyncConfig.hostAliases`), so a typo
    // must not produce a label the store would then refuse.
    const cfg = parseConfig(
      JSON.stringify({
        localHost: "mini",
        hostAliases: { "example-laptop": "macrpo" },
        remotes: [{ host: "macpro", sshTarget: "x:y/" }],
      }),
    );
    expect(opencodeHostLabel(cfg, "example-laptop")).toBe("mini");
  });

  test("configless is the raw hostname", () => {
    expect(opencodeHostLabel(null, "example-laptop")).toBe("example-laptop");
    expect(opencodeHostLabel(undefined, "whatever")).toBe("whatever");
  });
});

describe("serveIngestLogger (the total the unattended verb prints)", () => {
  test("counts CLAUDE rows, not every row in the table", () => {
    // `serve` printed `store.count()`, which is all-providers by design (it is
    // the ingest row counter), into a line that says "Claude message rows". On
    // this machine that silently added 5,723 opencode rows to the Claude total —
    // and it is the verb that runs unattended, so nobody reads it beside a
    // command they just typed.
    const store = new SqliteStore(join(dir, "serve-total.db"), { host: "mini" });
    const row = (id: string, provider?: string) => ({
      dedupKey: `${id} `,
      messageId: id,
      requestId: null,
      timestamp: "2026-08-30T10:00:00.000Z",
      model: "claude-opus-4-8",
      project: "/repo/example",
      sessionId: "s1",
      sourceFile: "/tmp/a.jsonl",
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      agentId: null,
      ...(provider ? { provider } : {}),
    });
    store.upsert(row("c1"));
    store.upsert(row("c2"));
    store.upsert(row("o1", "opencode"));
    store.upsert(row("o2", "opencode"));
    store.upsert(row("o3", "opencode"));
    expect(store.count()).toBe(5);

    const lines: string[] = [];
    const log = serveIngestLogger(store, { log: (l) => lines.push(l) });
    log({ claude: 1, opencode: 3, opencodeSkipped: null });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("1 new Claude message rows (2 total)");
    expect(lines[0]).not.toContain("(5 total)");
    store.close();
  });
});

describe("opencodeLine (the CLI's one opencode line)", () => {
  const cfgWithDb = () =>
    absolutizeConfig(
      parseConfig(JSON.stringify({ opencodeDb: "/srv/opencode.db", remotes: [] }))!,
      "/srv/claude-usage.json",
    );

  test("names the reason when the pass was skipped", () => {
    expect(
      opencodeLine(cfgWithDb(), { claude: 0, opencode: 0, opencodeSkipped: "boom" }, 0),
    ).toBe("opencode: SKIPPED — boom");
  });

  test("an EMPTY skip reason is still a skip, not a caught-up pass", () => {
    // The two readers of `opencodeSkipped` used to disagree: this one tested it
    // for truthiness while `makeIngestLogger` compared it to null, so an empty
    // reason printed a FAILED pass here as a healthy one. Both compare to null
    // now, and `ingestOpencode` coerces an empty reason at the throw site — this
    // pins the reader half, which is the half a future empty string would reach.
    const line = opencodeLine(
      cfgWithDb(),
      { claude: 0, opencode: 0, opencodeSkipped: "" },
      99,
    );
    expect(line).toContain("SKIPPED");
    expect(line).not.toContain("99");
  });

  test("no configured database says so rather than saying nothing", () => {
    expect(
      opencodeLine(null, { claude: 0, opencode: 0, opencodeSkipped: null }, 0),
    ).toBe("opencode: no database configured (config.opencodeDb)");
  });

  test("a pass that ran prints the totals and the path", () => {
    expect(
      opencodeLine(cfgWithDb(), { claude: 0, opencode: 12, opencodeSkipped: null }, 5723),
    ).toBe("opencode message rows: 5,723 total, 12 new (/srv/opencode.db)");
  });
});
