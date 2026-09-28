import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBuildInfo, serveCommitLine, type BuildInfo } from "../src/buildinfo";
import { serve } from "../src/main";
import { startServer, type RunningServer } from "../src/server";
import { SqliteStore } from "../src/store";

function git(dir: string, ...args: string[]): string {
  const r = Bun.spawnSync(
    ["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

describe("readBuildInfo", () => {
  let repo: string;
  let plain: string;
  let head: string;

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "buildinfo-repo-"));
    git(repo, "init", "-q");
    writeFileSync(join(repo, "a.txt"), "one\n");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-q", "-m", "init");
    head = git(repo, "rev-parse", "HEAD");
    plain = mkdtempSync(join(tmpdir(), "buildinfo-plain-"));
  });
  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(plain, { recursive: true, force: true });
  });
  afterEach(() => {
    git(repo, "checkout", "-q", "--", "a.txt");
    rmSync(join(repo, "untracked.txt"), { force: true });
  });

  test("a clean checkout: the full HEAD sha, not dirty", () => {
    expect(readBuildInfo(repo)).toEqual({ sha: head, dirty: false });
    expect(head).toMatch(/^([0-9a-f]{40}|[0-9a-f]{64})$/);
  });

  test("an edited tracked file is dirty", () => {
    writeFileSync(join(repo, "a.txt"), "two\n");
    expect(readBuildInfo(repo)).toEqual({ sha: head, dirty: true });
  });

  test("an untracked file alone is NOT dirty", () => {
    writeFileSync(join(repo, "untracked.txt"), "x\n");
    expect(readBuildInfo(repo)).toEqual({ sha: head, dirty: false });
  });

  test("a directory that is not a repo yields nulls, not a throw", () => {
    expect(readBuildInfo(plain)).toEqual({ sha: null, dirty: null });
  });

  test("a directory that does not exist yields nulls", () => {
    expect(readBuildInfo(join(plain, "missing"))).toEqual({ sha: null, dirty: null });
  });

  test("never rewrites .git/index (a boot must not take index.lock in a shared checkout)", () => {
    // Same content, newer mtime: the cached stat is stale, so a locking
    // `git status` would refresh and rewrite the index.
    writeFileSync(join(repo, "a.txt"), "one\n");
    const future = new Date(Date.now() + 60_000);
    utimesSync(join(repo, "a.txt"), future, future);
    const index = join(repo, ".git", "index");
    const past = new Date(Date.now() - 3_600_000);
    utimesSync(index, past, past);
    const before = statSync(index).mtimeMs;
    expect(readBuildInfo(repo)).toEqual({ sha: head, dirty: false });
    expect(statSync(index).mtimeMs).toBe(before);
  });

  test("an unborn repo answers status but not HEAD: {null, false}, not the no-git cell", () => {
    const r = mkdtempSync(join(tmpdir(), "buildinfo-unborn-"));
    try {
      git(r, "init", "-q");
      expect(readBuildInfo(r)).toEqual({ sha: null, dirty: false });
    } finally {
      rmSync(r, { recursive: true, force: true });
    }
  });

  test("a SHA-256 repository's 64-hex HEAD is a sha, not an unresolved HEAD", () => {
    const r = mkdtempSync(join(tmpdir(), "buildinfo-sha256-"));
    try {
      git(r, "init", "-q", "--object-format=sha256");
      writeFileSync(join(r, "a.txt"), "one\n");
      git(r, "add", "a.txt");
      git(r, "commit", "-q", "-m", "init");
      const h = git(r, "rev-parse", "HEAD");
      expect(h).toMatch(/^[0-9a-f]{64}$/);
      expect(readBuildInfo(r)).toEqual({ sha: h, dirty: false });
    } finally {
      rmSync(r, { recursive: true, force: true });
    }
  });
});

describe("serveCommitLine", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  test("first 12 of the sha, with the dirty suffix only when dirty", () => {
    expect(serveCommitLine({ sha, dirty: false })).toBe("Serving commit 0123456789ab");
    expect(serveCommitLine({ sha, dirty: true })).toBe(
      "Serving commit 0123456789ab (uncommitted changes)",
    );
  });
  test("no sha", () => {
    expect(serveCommitLine({ sha: null, dirty: null })).toBe(
      "Serving commit unknown (git unavailable or not a checkout)",
    );
  });
  // Every (sha, dirty) cell readBuildInfo can produce; each banner must be true.
  test("no sha, status answered: HEAD has no commit (unborn repo or orphan branch)", () => {
    for (const dirty of [false, true]) {
      expect(serveCommitLine({ sha: null, dirty })).toBe("Serving commit unknown (HEAD has no commit)");
    }
  });
  test("a sha whose status failed says the dirty state is unknown, not clean", () => {
    expect(serveCommitLine({ sha, dirty: null })).toBe(
      "Serving commit 0123456789ab (dirty state unknown)",
    );
  });
});

describe("serve() wiring", () => {
  const repoRoot = join(import.meta.dir, "..");
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "buildinfo-serve-"));
    mkdirSync(join(dir, "roots"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("hands startServer this checkout's HEAD and a boot time taken before the store opens, and prints the banner", async () => {
    const r = Bun.spawnSync(["git", "-C", repoRoot, "rev-parse", "HEAD"], { stdout: "pipe" });
    const head = r.stdout.toString().trim();
    expect(head).toMatch(/^([0-9a-f]{40}|[0-9a-f]{64})$/);

    const dbPath = join(dir, "u.db");
    const seen: Array<Record<string, unknown>> = [];
    const fake = (async (o: Record<string, unknown>) => {
      seen.push(o);
      (o.store as SqliteStore).close();
      return { url: "http://127.0.0.1:0", port: 0, stop: () => {} };
    }) as never;
    const logs: string[] = [];
    const realLog = console.log;
    console.log = (...a: unknown[]) => void logs.push(a.join(" "));
    try {
      await serve(
        ["--no-config", "--db", dbPath, "--port", "0", "--interval", "0", join(dir, "roots")],
        { startServer: fake },
      );
    } finally {
      console.log = realLog;
    }
    const opts = seen[0]!;
    const build = opts.build as { sha: string | null };
    expect(build.sha).toBe(head);
    expect(logs.filter((l) => l.startsWith("Serving commit "))).toEqual([
      expect.stringMatching(new RegExp(`^Serving commit ${head.slice(0, 12)}( \\(uncommitted changes\\))?$`)),
    ]);
    // Taken before openStore created the database file, so a long migration
    // does not push the reported start past the moment the code loaded.
    expect(typeof opts.startedAtMs).toBe("number");
    const st = statSync(dbPath);
    expect(opts.startedAtMs as number).toBeLessThanOrEqual(st.birthtimeMs || st.mtimeMs);
  });
});

describe("GET /api/version and the /metrics build series", () => {
  const SHA = "fedcba9876543210fedcba9876543210fedcba98";
  let dir: string;
  let store: SqliteStore;
  let running: RunningServer | null = null;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "buildinfo-srv-"));
    store = new SqliteStore(join(dir, "u.db"));
  });
  afterEach(() => {
    running?.stop();
    running = null;
  });
  afterAll(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function boot(build?: BuildInfo, extra: Record<string, unknown> = {}): Promise<string> {
    running = await startServer({
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      intervalMinutes: 0,
      ...(build ? { build } : {}),
      ...extra,
    });
    return `http://127.0.0.1:${running.port}`;
  }

  test("reports the build passed in, the start time and the pid", async () => {
    const before = Date.now();
    const base = await boot({ sha: SHA, dirty: true });
    const after = Date.now();
    const res = await fetch(`${base}/api/version`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.sha).toBe(SHA);
    expect(body.dirty).toBe(true);
    expect(body.pid).toBe(process.pid);
    const started = Date.parse(body.startedAt);
    expect(new Date(started).toISOString()).toBe(body.startedAt);
    expect(started).toBeGreaterThanOrEqual(before);
    expect(started).toBeLessThanOrEqual(after);

    const metrics = await (await fetch(`${base}/metrics`)).text();
    expect(metrics).toContain(`claudeusage_build_info{sha="${SHA}",dirty="true"} 1`);
    expect(metrics.split("\n")).toContain(
      `claudeusage_process_start_time_seconds ${Math.floor(started / 1000)}`,
    );
  });

  test("no build passed: 200 with null sha/dirty, and no build_info sample", async () => {
    const base = await boot();
    const res = await fetch(`${base}/api/version`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.sha).toBeNull();
    expect(body.dirty).toBeNull();
    expect(typeof body.startedAt).toBe("string");

    const metrics = await (await fetch(`${base}/metrics`)).text();
    expect(metrics).not.toMatch(/^claudeusage_build_info\{/m);
    expect(metrics).toMatch(/^claudeusage_process_start_time_seconds \d+$/m);
  });

  test("a boot time passed in by serve() is the one reported", async () => {
    const base = await boot(undefined, { startedAtMs: 1_700_000_000_000 });
    const body = await (await fetch(`${base}/api/version`)).json();
    expect(body.startedAt).toBe("2023-11-14T22:13:20.000Z");
    const metrics = await (await fetch(`${base}/metrics`)).text();
    expect(metrics.split("\n")).toContain("claudeusage_process_start_time_seconds 1700000000");
  });

  test("POST is a 405, HEAD answers like GET (the table's own handling)", async () => {
    const base = await boot();
    expect((await fetch(`${base}/api/version`, { method: "POST" })).status).toBe(405);
    expect((await fetch(`${base}/api/version`, { method: "HEAD" })).status).toBe(200);
  });
});
