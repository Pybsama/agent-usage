// Review 5 P7: the rebuild guard (D5), the serve pidfile registry, the
// repo-key drift report (B2) and the closing-gate grammar (finding 12).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertRebuildNotServed,
  countTargets,
  lockAndGuardRebuild,
  ownFlags,
  repoKeyDriftLines,
  serveDbFromArgs,
  snapshotRepoKeys,
  type ServeGuardProbes,
} from "../scripts/backfill-pipeline";
import {
  enumeratedClosingPrs,
  PIPELINE_QUOTE_MAX_BYTES,
  quoteMayBeTruncated,
  soleClosingItem,
  soleNamedPr,
} from "../src/pipeline-ledger";
import {
  acquireRebuildLock,
  canonicalDbPath,
  etimeSeconds,
  probeProcess,
  rebuildLockHolder,
  rebuildLockPath,
  registerServe,
  releaseRebuildLock,
  servePidfilePath,
  serveRegistrations,
  unregisterAll,
  type ProcessProbe,
} from "../src/serve-registry";
import { serve } from "../src/main";
import { SqliteStore } from "../src/store";
import fixture from "./fixtures/closing-gates-review5.json";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "p7-"));
});
afterEach(() => {
  unregisterAll();
  releaseRebuildLock();
  rmSync(dir, { recursive: true, force: true });
});

const SERVE_CMD = "/x/bun run /x/claude-usage/src/main.ts serve --port 8787";
const probes = (over: Partial<ServeGuardProbes> = {}): ServeGuardProbes => ({
  registrations: () => ({ live: [], stale: [] }),
  port: async () => "closed",
  job: () => ({ loaded: false, name: "job", db: null }),
  ...over,
});

describe("D5 guard: --rebuild refuses while a serve may write the target", () => {
  test("served DB with the port bound: refused, naming the port", async () => {
    const db = join(dir, "usage.db");
    await expect(assertRebuildNotServed(db, db, 8787, probes({ port: async () => "bound" }))).rejects.toThrow(
      /--rebuild refused[\s\S]*Nothing was deleted\.\n {2}port: 127\.0\.0\.1:8787 accepts connections\n/,
    );
  });

  test("a probe that neither connects nor refuses counts as a serve (bound, silent boot)", async () => {
    const db = join(dir, "usage.db");
    await expect(assertRebuildNotServed(db, db, 8787, probes({ port: async () => "timeout" }))).rejects.toThrow(
      /port: the probe of 127\.0\.0\.1:8787 did not refuse \(timeout\)/,
    );
  });

  test("served DB with the job loaded and the port silent: refused, naming the job", async () => {
    const db = join(dir, "usage.db");
    const job = () => ({ loaded: true, name: "gui/501/com.rune.claude-usage-serve", db });
    await expect(assertRebuildNotServed(db, db, 8787, probes({ job }))).rejects.toThrow(
      /job loaded: gui\/501\/com\.rune\.claude-usage-serve serves/,
    );
    // Arguments unreadable: the job is taken to serve this config's DB.
    const blind = () => ({ loaded: true, name: "j", db: null });
    await expect(assertRebuildNotServed(db, db, 8787, probes({ job: blind }))).rejects.toThrow(/job loaded: j/);
  });

  test("a --db copy is allowed though the served DB's port is bound and its job loaded", async () => {
    const served = join(dir, "usage.db");
    const copy = join(dir, "copy.db");
    const p = probes({ port: async () => "bound", job: () => ({ loaded: true, name: "j", db: served }) });
    expect(await assertRebuildNotServed(copy, served, 8787, p)).toEqual([]);
  });

  test("the job refuses a copy it serves itself, whatever this config says", async () => {
    const copy = join(dir, "copy.db");
    const p = probes({ job: () => ({ loaded: true, name: "j", db: copy }) });
    await expect(assertRebuildNotServed(copy, join(dir, "usage.db"), 8787, p)).rejects.toThrow(/job loaded/);
  });

  test("a live registration refuses ANY target, port and job aside", async () => {
    const copy = join(dir, "copy.db");
    const file = servePidfilePath(copy, 4242);
    const p = probes({ registrations: () => ({ live: [{ pid: 4242, port: 8799, startedAtMs: 1, file }], stale: [] }) });
    await expect(assertRebuildNotServed(copy, join(dir, "usage.db"), 8787, p)).rejects.toThrow(
      /pidfile: serve pid 4242 \(port 8799\) is registered on it/,
    );
  });

  test("the CLI refuses before opening the store: rows unchanged, port named", async () => {
    const dbPath = join(dir, "served.db");
    const seed = new SqliteStore(dbPath, { host: "mini" });
    seed.upsertPipelineEvent({
      host: "mini", sessionId: "s", uuid: "u1", toolUseId: "", seq: 0, timestamp: "2026-11-01T00:00:00.000Z",
      project: "/r", kind: "gate-review-floor", prNumber: null, repo: "/r", quote: "q", markersVersion: 2,
    });
    const before = countTargets(seed);
    seed.close();
    mkdtempSync(join(dir, "root-"));
    const cfgPath = join(dir, "cfg.json");
    writeFileSync(cfgPath, JSON.stringify({ db: dbPath, localRoot: dir, localHost: "mini" }));
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    try {
      const proc = Bun.spawnSync({
        cmd: [process.execPath, "run", join(import.meta.dir, "..", "scripts", "backfill-pipeline.ts"),
          "--config", cfgPath, "--force", "--rebuild", "--port", String(listener.port)],
      });
      expect(proc.exitCode).toBe(1);
      expect(proc.stderr.toString()).toContain(`port: 127.0.0.1:${listener.port} accepts connections`);
    } finally {
      listener.stop(true);
    }
    const after = new SqliteStore(dbPath, { host: "mini" });
    expect(countTargets(after)).toEqual(before);
    after.close();
  });

  test("--port is taken out before the shared parser, with serve's default", () => {
    expect(ownFlags(["--force", "--rebuild"])).toEqual({ rebuild: true, port: 8787, rest: ["--force"] });
    expect(ownFlags(["--port", "8799", "--force"])).toEqual({ rebuild: false, port: 8799, rest: ["--force"] });
    expect(() => ownFlags(["--port", "x"])).toThrow(/--port needs a TCP port/);
    expect(() => ownFlags(["--port"])).toThrow(/--port needs a TCP port/);
  });

  test("the job's DB comes from its own --db, else its --config's db, else the checkout default", () => {
    const repo = join(dir, "checkout");
    const main = join(repo, "src", "main.ts");
    expect(serveDbFromArgs(["bun", "run", main, "serve", "--db", "x.db"])).toBe(join(repo, "x.db"));
    const cfg = join(dir, "c.json");
    writeFileSync(cfg, JSON.stringify({ db: "elsewhere/u.db" }));
    expect(serveDbFromArgs(["bun", "run", main, "serve", "--config", cfg, "--port", "8787"])).toBe(join(dir, "elsewhere/u.db"));
    expect(serveDbFromArgs(["bun", "run", main, "serve", "--no-config"])).toBe(join(repo, "data", "usage.db"));
    expect(serveDbFromArgs(["something", "else"])).toBeNull();
  });
});

describe("the serve pidfile registry", () => {
  const live: ProcessProbe = () => ({ alive: true, command: SERVE_CMD, startedAtMs: 1_000 });

  test("registerServe writes <db>.serve-<pid>.pid beside the DB; unregisterAll removes it", () => {
    const db = join(dir, "usage.db");
    const r = registerServe(db, 8799, 4242, 5_000);
    expect(r).toEqual({ file: join(canonicalDbPath(dir), "usage.db.serve-4242.pid") });
    const body = JSON.parse(readFileSync((r as { file: string }).file, "utf8"));
    expect(body).toMatchObject({ pid: 4242, port: 8799, startedAtMs: 5_000 });
    expect(serveRegistrations(db, () => ({ alive: true, command: SERVE_CMD, startedAtMs: 4_000 })).live).toHaveLength(1);
    unregisterAll();
    expect(existsSync((r as { file: string }).file)).toBe(false);
  });

  test("only this DB's pidfiles count, not a sibling DB's", () => {
    registerServe(join(dir, "usage.db"), 1, 11, 5_000);
    registerServe(join(dir, "usage.db.bak"), 1, 12, 5_000);
    expect(serveRegistrations(join(dir, "usage.db"), live).live.map((r) => r.pid)).toEqual([11]);
  });

  test("a dead pid, a reused pid, and an untimed non-serve are stale, not blocking", () => {
    const db = join(dir, "usage.db");
    for (const pid of [21, 22, 23, 24, 25]) registerServe(db, 1, pid, 10_000);
    const probe: ProcessProbe = (pid) =>
      pid === 21
        ? { alive: false }
        : pid === 22
          ? { alive: true, command: "/usr/sbin/cupsd -l", startedAtMs: 60_000 }
          : pid === 23
            ? { alive: true, command: "/usr/sbin/cupsd -l", startedAtMs: null }
            : pid === 24
              ? { alive: true, command: "bun run wrapper.ts", startedAtMs: 9_000 }
              : { alive: true, command: null, startedAtMs: null };
    const r = serveRegistrations(db, probe);
    // 24: started before its file, whatever its command line; 25: unreadable, kept.
    expect(r.live.map((x) => x.pid)).toEqual([24, 25]);
    expect(r.stale.map((s) => s.reason)).toEqual([
      "pid 21 is not running",
      "pid 22 started after the pidfile was written (reused)",
      "pid 23 is now `/usr/sbin/cupsd -l`, not a serve",
    ]);
  });

  test("the real probe: a pidfile older than its process is reused; an exited child is dead", () => {
    const me = probeProcess(process.pid);
    expect(me.alive).toBe(true);
    const child = Bun.spawnSync(["true"]);
    expect(child.success).toBe(true);
    expect(probeProcess(child.pid).alive).toBe(false);
    const db = join(dir, "usage.db");
    registerServe(db, 1, process.pid, 0);
    expect(serveRegistrations(db).stale[0]!.reason).toMatch(/reused/);
    unregisterAll();
    registerServe(db, 1, process.pid);
    expect(serveRegistrations(db).live.map((r) => r.pid)).toEqual([process.pid]);
  });

  test("etime parses all three ps shapes", () => {
    expect(etimeSeconds("21:09")).toBe(21 * 60 + 9);
    expect(etimeSeconds("01:02:03")).toBe(3723);
    expect(etimeSeconds("2-01:02:03")).toBe(2 * 86_400 + 3723);
    expect(etimeSeconds("junk")).toBeNull();
  });

  test("serve() registers beside its DB before it boots", async () => {
    const db = join(dir, "wiring.db");
    const cfgPath = join(dir, "cfg.json");
    writeFileSync(cfgPath, JSON.stringify({ db, localRoot: join(dir, "no-roots"), remotes: [] }));
    let seenAtBoot = false;
    const fake = (async (o: Record<string, unknown>) => {
      seenAtBoot = existsSync(servePidfilePath(db, process.pid));
      (o.store as SqliteStore).close();
      return { url: "http://127.0.0.1:0", port: 0, stop: () => {} };
    }) as never;
    const realLog = console.log;
    console.log = () => {};
    try {
      await serve(["--config", cfgPath, "--port", "8799", "--interval", "0"], { startServer: fake });
    } finally {
      console.log = realLog;
    }
    expect(seenAtBoot).toBe(true);
    expect(JSON.parse(readFileSync(servePidfilePath(db, process.pid), "utf8")).port).toBe(8799);
  });
});

// Fix round 1 batch 1, finding B: the guard is read once, and a serve started
// during the delete-and-walk (131.7-219.6 s on production copies) wrote anyway. The rebuild now holds a lock
// beside the DB, which serve refuses on; each side writes its own file before
// it reads the other's.
describe("the rebuild lock", () => {
  const serveCfg = (db: string) => {
    const cfgPath = join(dir, "cfg.json");
    writeFileSync(cfgPath, JSON.stringify({ db, localRoot: join(dir, "no-roots"), remotes: [] }));
    return cfgPath;
  };
  class Exited extends Error {
    constructor(readonly code: number) {
      super(`exit ${code}`);
    }
  }
  const runServe = async (db: string) => {
    let booted = false;
    const fake = (async (o: Record<string, unknown>) => {
      booted = true;
      (o.store as SqliteStore).close();
      return { url: "http://127.0.0.1:0", port: 0, stop: () => {} };
    }) as never;
    const errors: string[] = [];
    const realLog = console.log;
    const realErr = console.error;
    console.log = () => {};
    console.error = (...a: unknown[]) => void errors.push(a.join(" "));
    let code: number | null = null;
    try {
      await serve(["--config", serveCfg(db), "--port", "8799", "--interval", "0"], {
        startServer: fake,
        exit: ((c: number) => {
          throw new Exited(c);
        }) as never,
      });
    } catch (e) {
      if (!(e instanceof Exited)) throw e;
      code = e.code;
    } finally {
      console.log = realLog;
      console.error = realErr;
    }
    return { booted, code, errors };
  };

  test("a serve started while a live rebuild holds the lock refuses, before it opens the DB", async () => {
    const db = join(dir, "locked.db");
    // Written by hand, in the lock's documented shape: this process is the holder.
    writeFileSync(
      join(canonicalDbPath(dir), "locked.db.rebuild.lock"),
      JSON.stringify({ pid: process.pid, startedAtMs: Date.now(), db: canonicalDbPath(db) }) + "\n",
    );
    const r = await runServe(db);
    expect(r.code).toBe(1);
    expect(r.booted).toBe(false);
    expect(r.errors.join("\n")).toMatch(/serve refused: a rebuild \(pid \d+\) holds .*locked\.db/);
    expect(existsSync(servePidfilePath(db, process.pid))).toBe(false);
    expect(existsSync(db)).toBe(false);
  });

  test("a stale lock (dead pid) does not block serve, and a new rebuild replaces it", async () => {
    const db = join(dir, "stale.db");
    const child = Bun.spawnSync(["true"]);
    const lock = rebuildLockPath(db);
    writeFileSync(lock, JSON.stringify({ pid: child.pid, startedAtMs: Date.now(), db: canonicalDbPath(db) }) + "\n");
    expect(rebuildLockHolder(db)).toBeNull();
    const r = await runServe(db);
    expect([r.code, r.booted]).toEqual([null, true]);
    unregisterAll();
    expect(acquireRebuildLock(db)).toEqual({ file: lock });
    expect(JSON.parse(readFileSync(lock, "utf8")).pid).toBe(process.pid);
    releaseRebuildLock();
    expect(existsSync(lock)).toBe(false);
  });

  test("serve writes its pidfile BEFORE it reads the lock, and takes it back when refused", () => {
    const db = join(dir, "order.db");
    writeFileSync(rebuildLockPath(db), JSON.stringify({ pid: 777, startedAtMs: 5_000 }) + "\n");
    let pidfileAtRead = false;
    const probe: ProcessProbe = () => {
      pidfileAtRead = existsSync(servePidfilePath(db, 4343));
      return { alive: true, command: "bun scripts/backfill-pipeline.ts --rebuild", startedAtMs: 4_000 };
    };
    expect(registerServe(db, 1, 4343, 6_000, probe)).toEqual({
      refused: expect.stringMatching(/^a rebuild \(pid 777\) holds .*order\.db\.rebuild\.lock/),
    });
    expect(pidfileAtRead).toBe(true);
    expect(existsSync(servePidfilePath(db, 4343))).toBe(false);
  });

  test("a second rebuild is refused while the first holds the lock", () => {
    const db = join(dir, "u.db");
    writeFileSync(rebuildLockPath(db), JSON.stringify({ pid: process.pid, startedAtMs: Date.now() }) + "\n");
    expect(() => acquireRebuildLock(db)).toThrow(/a rebuild \(pid \d+\) already holds/);
  });

  test("the rebuild takes the lock BEFORE it reads the registry: a serve registering in between is refused", async () => {
    const db = join(dir, "race.db");
    let lockHeldAtRead = false;
    const p = probes({
      registrations: (t) => {
        // The serve that registered after the lock was written, before the read.
        lockHeldAtRead = existsSync(rebuildLockPath(t));
        return { live: [{ pid: 4242, port: 8799, startedAtMs: 1, file: servePidfilePath(t, 4242) }], stale: [] };
      },
    });
    await expect(lockAndGuardRebuild(db, join(dir, "usage.db"), 8787, p)).rejects.toThrow(/pidfile: serve pid 4242/);
    expect(lockHeldAtRead).toBe(true);
    // A refused rebuild gives the lock back at once.
    expect(existsSync(rebuildLockPath(db))).toBe(false);
    // Allowed: the lock stays held for the delete and the walk.
    expect(await lockAndGuardRebuild(db, join(dir, "usage.db"), 8787, probes())).toEqual([]);
    expect(rebuildLockHolder(db)?.pid).toBe(process.pid);
    releaseRebuildLock();
  });
});

describe("B2 repo-key drift report", () => {
  test("reports moved, lost and new rows; samples are capped", () => {
    const before = new Map<string, string | null>([
      ["a\u0000merge-cmd\u0000t\u00000", "/r/one"],
      ["b\u0000merge-cmd\u0000t\u00000", "/r/two"],
      ["c\u0000gate-closing\u0000\u00000", null],
    ]);
    const after = new Map<string, string | null>([
      ["a\u0000merge-cmd\u0000t\u00000", "/r/one"],
      ["b\u0000merge-cmd\u0000t\u00000", "/r/two-moved"],
      ["d\u0000merge-ok\u0000t\u00000", "/r/one"],
    ]);
    expect(repoKeyDriftLines(before, after)).toEqual([
      "Repo-key drift (report only): 1 of 3 rows changed repo, 1 not re-derived, 1 new.",
      "  b merge-cmd: /r/two → /r/two-moved",
    ]);
    const many = new Map([...Array(12).keys()].map((i) => [`k${i}\u0000x\u0000\u00000`, "/a"] as [string, string]));
    const moved = new Map([...many.keys()].map((k) => [k, "/b"] as [string, string]));
    const lines = repoKeyDriftLines(many, moved);
    expect(lines).toHaveLength(1 + 10 + 1);
    expect(lines.at(-1)).toBe("  … and 2 more");
  });

  test("snapshotRepoKeys reads only the rebuilt hosts' rows", () => {
    const store = new SqliteStore(join(dir, "s.db"), { host: "mini" });
    const ev = (host: string, uuid: string, repo: string) =>
      store.upsertPipelineEvent({
        host, sessionId: "s", uuid, toolUseId: "", seq: 0, timestamp: "2026-11-01T00:00:00.000Z",
        project: "/r", kind: "merge-cmd", prNumber: 1, repo, quote: "q", markersVersion: 2,
      });
    ev("mini", "u1", "/r/a");
    ev("other", "u2", "/r/b");
    expect([...snapshotRepoKeys(store, ["mini"]).values()]).toEqual(["/r/a"]);
    store.close();
  });
});

describe("closing-gate grammar over review 5's 148 closing gates", () => {
  type Row = (typeof fixture.rows)[number];
  const rows: Row[] = fixture.rows;

  test("the fixture is the review window's 148 rows", () => {
    expect(rows).toHaveLength(148);
  });

  test("every row reads as pinned", () => {
    const misread = rows.filter(
      (r) =>
        JSON.stringify(enumeratedClosingPrs(r.quote)) !== JSON.stringify(r.enumerated) ||
        JSON.stringify(soleClosingItem(r.quote)) !== JSON.stringify(r.sole),
    );
    expect(misread.map((r) => r.ts)).toEqual([]);
  });

  test("the #195/#196 line: a slate fraction is no repo token, a backtick and an adjective keep the mechanism", () => {
    const row = rows.find((r) => r.ts === "2026-09-06T01:38:54.862Z")!;
    const items = enumeratedClosingPrs(row.quote)!;
    expect(items.find((i) => i.pr === 195)).toEqual({ pr: 195, repoTokens: [], mechanism: true });
    expect(items.find((i) => i.pr === 196)).toEqual({ pr: 196, repoTokens: [], mechanism: true });
  });

  test("every row, negated after each PR it names, credits no mechanism", () => {
    const leaked: string[] = [];
    for (const r of rows) {
      const negated = r.quote.replace(/(#\d{1,5}|\/pull\/\d{1,5})(?![\w#])/g, "$1 (not run)");
      if (enumeratedClosingPrs(negated) !== null || soleClosingItem(negated)?.mechanism) leaked.push(r.ts);
    }
    expect(leaked).toEqual([]);
  });

  test("the new noun–unit slot refuses denials and takes one word only", () => {
    const mech = (item: string) => soleClosingItem(`closing gate: PR 1/1 — widget #7 — ${item}`)?.mechanism;
    expect(mech("`code-reviewer` consolidated pass incl. empirical")).toBe(true);
    expect(mech("`opus-finder` parallel angles, two verify passes")).toBe(true);
    for (const denied of [
      "`code-reviewer` skipped pass, docs only",
      "`code-reviewer` planned pass, then merged",
      "code-reviewer failed run, merged anyway",
      "`code-reviewer` consolidated pass pending",
      "no `code-reviewer` consolidated pass ran",
      "`code-reviewer` consolidated pass not run",
      "code-reviewer big consolidated pass, merged",
    ]) {
      expect([denied, mech(denied)]).toEqual([denied, false]);
    }
  });

  // Fix round 1 batch 1, finding A: the adjective sits INSIDE the match, where
  // `itemDenies` never looks, so the slot is an allow-list, not a denylist.
  const NOUN_SLOT_UNIT =
    /\b((?:opus-finder|code-reviewer|finder)s?`?)[ \t]+(?:[a-z][a-z-]{1,24}[ \t]+)??((?:angles?|pass(?:es)?|fan-?outs?|runs?|reviews?|dispatch(?:es)?)\b)/gi;
  const credits = (q: string) =>
    (enumeratedClosingPrs(q) ?? []).some((i) => i.mechanism) || !!soleClosingItem(q)?.mechanism;
  const NOT_HAPPENED = [
    "pending", "unreviewed", "needed", "needs", "awaiting", "without", "no", "not-yet-run", "to", "next",
    "future", "optional", "unrun", "incomplete", "pre-planned", "dropped", "abandoned", "interrupted",
    "timed-out", "crashed", "stalled", "partial", "later", "required", "todo", "killed", "waiting", "unstarted",
  ];

  test("a word outside the allow-list in the noun–adjective–unit slot credits nothing", () => {
    const mech = (item: string) =>
      soleClosingItem(`closing gate (campaign session): PR 2/2 — widget #7 — ${item}`)?.mechanism;
    for (const w of NOT_HAPPENED) {
      for (const item of [`code-reviewer ${w} pass.`, `\`code-reviewer\` ${w} pass`, `opus-finder ${w} angles, merged`]) {
        expect([item, mech(item)]).toEqual([item, false]);
      }
    }
    expect(mech("code-reviewer incomplete run.")).toBe(false);
    expect(mech("opus-finder interrupted fan-out.")).toBe(false);
    for (const w of ["consolidated", "verify", "full", "single", "parallel", "opus", "opus-finder", "agent", "angle"]) {
      expect([w, mech(`\`code-reviewer\` ${w} pass incl. empirical`)]).toEqual([w, true]);
    }
  });

  test("`pending` in every row's noun–unit slot leaks only the 8 rows whose mechanism sits elsewhere", () => {
    const leaked = rows
      .filter((r) => r.quote.replace(NOUN_SLOT_UNIT, "$1 pending $2") !== r.quote)
      .filter((r) => credits(r.quote.replace(NOUN_SLOT_UNIT, "$1 pending $2")))
      .map((r) => r.ts);
    // Each of these credits an item the substitution never touched (`reviewed by
    // 5 opus-finder incl. empirical`, `four angles incl. empirical, two verify
    // passes`): main reads the same 8.
    expect(leaked).toEqual([
      "2026-09-09T18:19:35.008Z", "2026-09-27T20:33:52.046Z", "2026-09-28T21:22:54.657Z",
      "2026-10-27T12:41:03.811Z", "2026-10-31T15:22:36.014Z", "2026-11-01T14:28:40.269Z",
      "2026-11-18T11:54:01.663Z", "2026-11-18T12:10:27.014Z",
    ]);
  });

  test("any non-allowed slot word reads every row as if the unit were not there", () => {
    for (const w of NOT_HAPPENED) {
      const diff = rows
        .filter((r) => credits(r.quote.replace(NOUN_SLOT_UNIT, `$1 ${w} $2`)) !== credits(r.quote.replace(NOUN_SLOT_UNIT, `$1 ${w}`)))
        .map((r) => r.ts);
      expect([w, diff]).toEqual([w, []]);
    }
  });

  test("only a digit-led fraction is refused as a repo token", () => {
    const tokens = (line: string) => soleClosingItem(line)?.repoTokens;
    expect(tokens("closing gate: PR 2b/8 #195 — reviewed by code-reviewer")).toEqual([]);
    expect(tokens("closing gate: PR 3/4 #195 — reviewed by code-reviewer")).toEqual([]);
    expect(tokens("closing gate: RuneLind/widget #195 — reviewed by code-reviewer")).toEqual(["RuneLind/widget"]);
    expect(tokens("closing gate: v2/8 #195 — reviewed by code-reviewer")).toEqual(["v2/8"]);
  });
});

describe("the 512-byte quote cap (documented limit, finding 12)", () => {
  const line = (bytes: number) => {
    const head = "closing gate: muninn #474 — reviewed by a six-angle opus-finder fan-out ";
    return head + "x".repeat(bytes - Buffer.byteLength(head));
  };

  test("soleNamedPr answers below cap − 3 bytes and refuses from it, PR named or not", () => {
    expect(PIPELINE_QUOTE_MAX_BYTES).toBe(512);
    expect(soleNamedPr(line(508))).toBe(474);
    expect(quoteMayBeTruncated(line(509))).toBe(true);
    expect(soleNamedPr(line(509))).toBeNull();
    expect(soleNamedPr(line(512))).toBeNull();
  });

  test("muninn #474's real 512-byte line: soleNamedPr refuses it, soleClosingItem still reads it", () => {
    const row = fixture.rows.find((r) => r.ts === "2026-08-25T21:01:40.706Z")!;
    expect(Buffer.byteLength(row.quote)).toBe(512);
    expect(soleNamedPr(row.quote)).toBeNull();
    expect(soleClosingItem(row.quote)).toEqual({ pr: 474, repoTokens: ["muninn"], mechanism: true });
  });
});
