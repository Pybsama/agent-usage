// scripts/ensure-serve.sh — the SessionStart auto-starter.
//
// Two contracts under test. The first is the EXIT-CODE INVARIANT it shares
// with capture-hook-event.sh — always exit 0, never a byte on stdout or
// stderr — with the extra teeth that a `SessionStart` hook's stdout is
// INJECTED INTO THE MODEL'S CONTEXT, so a chatty success is as much a bug as
// a noisy failure. The second is idempotence: a port that already answers
// must mean "probe and stop" (no spawn, no pidfile), and a quiet port must
// mean a spawn — one, in the ordinary case; see the concurrency tests for why
// no exact count is promised.
//
// The spawn tests never start the real server: CLAUDE_USAGE_BUN points at a
// stub that records its argv and sleeps, which is enough to assert both what
// would run and that the pidfile tracks it.

import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "scripts", "ensure-serve.sh");
const REPO_ROOT = join(import.meta.dir, "..");

/** A port nothing listens on: connection refused immediately, no timeout. */
const DEAD_PORT = "1";

/**
 * Where the script keeps state under a given fake HOME — the same per-platform
 * split the script spells (macOS: ~/Library/Logs, elsewhere: XDG state dir).
 * The tests set XDG_STATE_HOME to <home>/state so both arms are deterministic.
 */
function stateDir(home: string): string {
  return process.platform === "darwin"
    ? join(home, "Library", "Logs", "claude-usage")
    : join(home, "state", "claude-usage");
}

const cleanups: string[] = [];
const cleanupProcs: Array<() => void> = [];
afterEach(() => {
  for (const kill of cleanupProcs.splice(0)) {
    try {
      kill();
    } catch {
      // already gone
    }
  }
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "ensure-serve-"));
  cleanups.push(home);
  return home;
}

async function run(
  env: Record<string, string>,
  script: string = SCRIPT,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn({
    cmd: ["/bin/bash", script],
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code: await proc.exited, stdout, stderr };
}

function baseEnv(home: string, port: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    CLAUDE_USAGE_PORT: port,
  };
}

/**
 * The tail every stub bun `exec`s into: a process that stays alive AND whose
 * argv carries `$2` — the `<repo>/src/main.ts` it was asked to run — so the
 * script's `alive()` recognises it as the server it started. A bare `sleep`
 * does not look like the server to `ps`, and a concurrent session would then
 * judge the pidfile stale and start a second one.
 *
 * `exec` so the pid the script recorded is the pid that is actually blocking.
 * The trailing marker is per-test-home and exists only so `reapStubs` can find
 * every stub a test started, including the extras the concurrency cases spawn.
 */
const stubMarker = (home: string): string => `ensure-serve-stub-${basename(home)}`;
const stubTail = (home: string): string =>
  `exec /bin/sh -c 'while :; do sleep 1; done' "$2" '${stubMarker(home)}'\n`;

/** A fake bun that records its argv (one arg per line) and stays alive. */
function makeStubBun(home: string): { bin: string; argvFile: string } {
  const bin = join(home, "stub-bun");
  const argvFile = join(home, "stub-bun.argv");
  writeFileSync(bin, `#!/bin/bash\nprintf '%s\\n' "$@" > "${argvFile}"\n${stubTail(home)}`);
  chmodSync(bin, 0o755);
  return { bin, argvFile };
}

/**
 * A checkout-shaped directory holding a copy of the script, so a test can
 * control what `REPO` contains — the script derives it from its own location,
 * and the real checkout's `claude-usage.json` is gitignored: present on a
 * developer's machine, absent in CI. Asserting either way against the real repo
 * would be a test that passes for reasons that vary by host.
 */
function fakeRepo(home: string, opts: { config?: boolean } = {}): string {
  const repo = join(home, "repo");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  // The script refuses to act unless REPO looks like the checkout.
  writeFileSync(join(repo, "src", "main.ts"), "");
  const script = join(repo, "scripts", "ensure-serve.sh");
  writeFileSync(script, readFileSync(SCRIPT, "utf8"));
  chmodSync(script, 0o755);
  if (opts.config) writeFileSync(join(repo, "claude-usage.json"), "{}\n");
  return script;
}

/**
 * A live process whose command line contains `<repo>/src/main.ts`, i.e. one the
 * script's `alive()` accepts as the dashboard it started. A bare `sleep` will
 * not do: since the pid-reuse fix, liveness alone is deliberately not enough.
 */
function fakeServer(repo: string): { pid: number; kill: () => void } {
  // The path is passed as $0 so it lands in the process's argv, which is what
  // `ps -o command=` reports and what alive() matches on.
  const proc = Bun.spawn({
    cmd: ["/bin/sh", "-c", "while :; do sleep 1; done", `${repo}/src/main.ts`],
  });
  return { pid: proc.pid, kill: () => proc.kill("SIGKILL") };
}

/** A PATH holding exactly the listed binaries — everything else is absent. */
function pathWith(home: string, names: string[]): string {
  const bin = join(home, "sparse-bin");
  mkdirSync(bin, { recursive: true });
  for (const name of names) {
    const real = Bun.which(name);
    if (real) symlinkSync(real, join(bin, name));
  }
  return bin;
}

async function waitFor(pred: () => boolean, ms = 3000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (pred()) return true;
    await Bun.sleep(25);
  }
  return pred();
}

/**
 * Kill every stub this test started, not just the one in the pidfile.
 *
 * The pidfile records ONE pid, and the concurrency cases deliberately spawn
 * more than one — so reaping by pidfile left 2-3 immortal `while :; do sleep 1`
 * processes behind per suite run, forever. They carry `<repo>/src/main.ts` in
 * their argv, which is exactly the shape the script's `alive()` accepts as a
 * running dashboard: leftover test processes could convince a real hook that
 * the server was already starting. Match on the stub's own marker instead.
 */
function reapStubs(home: string): void {
  const marker = stubMarker(home);
  const out = Bun.spawnSync({ cmd: [Bun.which("pgrep") ?? "/usr/bin/pgrep", "-f", marker] }).stdout.toString();
  for (const line of out.trim().split("\n")) {
    const pid = Number(line.trim());
    if (!Number.isInteger(pid) || pid <= 1) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

/**
 * The stub's argv, once it is completely written.
 *
 * `> file` truncates at open, so waiting only for the file to EXIST read it in
 * the empty window before the stub's `printf` lands: an intermittent
 * `argv[indexOf("--port") + 1]` of undefined. Waiting for "serve" closes that
 * window because the stub writes every argument in ONE printf — it is not a
 * general guarantee that the line is whole, and would stop guarding if the stub
 * ever split its write.
 */
async function argvOf(stub: { argvFile: string }): Promise<string[]> {
  const read = () =>
    existsSync(stub.argvFile)
      ? readFileSync(stub.argvFile, "utf8").trim().split("\n").filter(Boolean)
      : [];
  const ok = await waitFor(() => read().includes("serve"));
  expect(ok).toBe(true);
  return read();
}

describe("ensure-serve.sh", () => {
  test("port already answering: exit 0, silent, no pidfile, no spawn", async () => {
    const home = tempHome();
    // CLAUDE_USAGE_BUN even though nothing should spawn: without it, a probe
    // regression here would run the REAL bun against the real checkout, whose
    // gitignored claude-usage.json is present on a developer machine — i.e. a
    // failing unit test would migrate the production data/usage.db.
    const stub = makeStubBun(home);
    const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    try {
      const r = await run({ ...baseEnv(home, String(server.port)), CLAUDE_USAGE_BUN: stub.bin });
      expect(existsSync(stub.argvFile)).toBe(false);
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("");
      expect(existsSync(join(stateDir(home), "ensure-serve.pid"))).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  test("quiet port: spawns the configured bun with serve argv, writes pidfile", async () => {
    const home = tempHome();
    const stub = makeStubBun(home);
    try {
      const r = await run({ ...baseEnv(home, DEAD_PORT), CLAUDE_USAGE_BUN: stub.bin });
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("");
      const argv = await argvOf(stub);
      expect(argv[0]).toBe("run");
      // The FULL path, not a suffix: `//src/main.ts` also ends with
      // "/src/main.ts", and that is exactly what a mis-derived REPO produces.
      expect(argv[1]).toBe(join(import.meta.dir, "..", "src", "main.ts"));
      expect(argv[2]).toBe("serve");
      expect(argv).toContain("--port");
      expect(argv[argv.indexOf("--port") + 1]).toBe(DEAD_PORT);
      const pidfile = join(stateDir(home), "ensure-serve.pid");
      expect(existsSync(pidfile)).toBe(true);
      expect(readFileSync(pidfile, "utf8").trim()).toMatch(/^\d+$/);
    } finally {
      reapStubs(home);
    }
  });

  test("stale pidfile (dead pid) is cleared and the spawn proceeds", async () => {
    const home = tempHome();
    const stub = makeStubBun(home);
    const dir = stateDir(home);
    mkdirSync(dir, { recursive: true });
    // A pid that is certainly dead: spawn-and-reap a real process for its pid.
    // The process is bun itself — `/bin/true` is `/usr/bin/true` on macOS, and
    // a hardcoded path here is exactly the portability bug the script avoids.
    const dead = Bun.spawn({ cmd: [process.execPath, "-e", ""] });
    await dead.exited;
    writeFileSync(join(dir, "ensure-serve.pid"), `${dead.pid}\n`);
    try {
      const r = await run({ ...baseEnv(home, DEAD_PORT), CLAUDE_USAGE_BUN: stub.bin });
      expect(r.code).toBe(0);
      expect((await argvOf(stub)).length).toBeGreaterThan(0);
    } finally {
      reapStubs(home);
    }
  });

  /**
   * The same file with no trailing newline, which is a different code path and
   * not a cosmetic variation: `read` returns non-zero on a final line without
   * one WHILE STILL ASSIGNING, so any `|| fallback` on the stale-check re-read
   * blanks a value it had just read correctly, the comparison never matches,
   * and the script defers — every session, forever, behind an exit code of 0.
   * Measured while reviewing that re-read: one `|| now=""` turned this exact
   * case from one spawn into none, with the dead pid left in place.
   *
   * Nothing in the script writes the file this way (both writers are `echo`),
   * which is the point — it takes one `printf` in a future helper, and the
   * failure is the silent-forever shape this whole file exists to catch.
   */
  test("stale pidfile with no trailing newline is still cleared", async () => {
    const home = tempHome();
    const stub = makeStubBun(home);
    const dir = stateDir(home);
    mkdirSync(dir, { recursive: true });
    const dead = Bun.spawn({ cmd: [process.execPath, "-e", ""] });
    await dead.exited;
    writeFileSync(join(dir, "ensure-serve.pid"), `${dead.pid}`);
    try {
      const r = await run({ ...baseEnv(home, DEAD_PORT), CLAUDE_USAGE_BUN: stub.bin });
      expect(r.code).toBe(0);
      expect((await argvOf(stub)).length).toBeGreaterThan(0);
    } finally {
      reapStubs(home);
    }
  });

  test("live pidfile: exit 0 silently without a second spawn", async () => {
    const home = tempHome();
    const stub = makeStubBun(home);
    const dir = stateDir(home);
    mkdirSync(dir, { recursive: true });
    const server = fakeServer(REPO_ROOT);
    cleanupProcs.push(server.kill);
    writeFileSync(join(dir, "ensure-serve.pid"), `${server.pid}\n`);
    const r = await run({ ...baseEnv(home, DEAD_PORT), CLAUDE_USAGE_BUN: stub.bin });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    expect(existsSync(stub.argvFile)).toBe(false);
  });

  test("no usable bun anywhere: exit 0, silent, pidfile not left behind", async () => {
    const home = tempHome();
    const r = await run({
      ...baseEnv(home, DEAD_PORT),
      CLAUDE_USAGE_BUN: join(home, "no-such-bun"),
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    expect(existsSync(join(stateDir(home), "ensure-serve.pid"))).toBe(false);
  });

  // Two halves of the same regression. Without curl the script used to `exit 0`
  // before doing anything, so on a slim Linux image the hook silently never
  // started the dashboard — and the exit-code invariant guarantees nobody would
  // ever see that. bash's own /dev/tcp replaces it, which is only a fix if it
  // gets BOTH answers right: quiet port must still spawn (the bug), live port
  // must still be recognised as live (or a curl-less host double-spawns every
  // session). macOS ships curl, so the Bun.which symlinks make its absence here
  // deliberate rather than a matter of which platform CI runs on.
  test("no curl on PATH, quiet port: /dev/tcp probe fails and the spawn proceeds", async () => {
    const home = tempHome();
    const stub = makeStubBun(home);
    try {
      const r = await run({
        ...baseEnv(home, DEAD_PORT),
        PATH: pathWith(home, ["mkdir", "uname", "rm", "nohup"]),
        CLAUDE_USAGE_BUN: stub.bin,
      });
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("");
      expect((await argvOf(stub)).length).toBeGreaterThan(0);
      // Asserting the ARGV, not merely that something spawned: `dirname` is not
      // on this PATH, and the version of this test that only checked "a spawn
      // happened" was green while the script was spawning `bun run //src/main.ts`
      // — a server that cannot start, once per session, forever.
      const argv = readFileSync(stub.argvFile, "utf8").trim().split("\n");
      expect(argv[1]).toBe(join(REPO_ROOT, "src", "main.ts"));
    } finally {
      reapStubs(home);
    }
  });

  test("no curl on PATH, live port: /dev/tcp probe sees it, no second spawn", async () => {
    const home = tempHome();
    const stub = makeStubBun(home);
    const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    try {
      const r = await run({
        ...baseEnv(home, String(server.port)),
        PATH: pathWith(home, ["mkdir", "uname", "rm", "nohup"]),
        CLAUDE_USAGE_BUN: stub.bin,
      });
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("");
      expect(existsSync(stub.argvFile)).toBe(false);
      expect(existsSync(join(stateDir(home), "ensure-serve.pid"))).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  test("server answering 500: still 'up', no doomed second spawn", async () => {
    // `curl -f` used to make any >=400 look like a dead port, so a dashboard
    // still warming up bought a spawn that could only lose the bind and leave a
    // pidfile pointing at the corpse. The question the probe asks is whether
    // anything is LISTENING.
    const home = tempHome();
    const stub = makeStubBun(home);
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response("boom", { status: 500 }),
    });
    try {
      const r = await run({ ...baseEnv(home, String(server.port)), CLAUDE_USAGE_BUN: stub.bin });
      expect(r.code).toBe(0);
      expect(existsSync(stub.argvFile)).toBe(false);
      expect(existsSync(join(stateDir(home), "ensure-serve.pid"))).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  test("hostile PATH (nothing at all): still exit 0 and silent", async () => {
    const home = tempHome();
    const emptyBin = join(home, "empty-bin");
    mkdirSync(emptyBin);
    const r = await run({ ...baseEnv(home, DEAD_PORT), PATH: emptyBin });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });

  test("a checkout with claude-usage.json: --config is passed", async () => {
    const home = tempHome();
    const stub = makeStubBun(home);
    const script = fakeRepo(home, { config: true });
    try {
      await run({ ...baseEnv(home, DEAD_PORT), CLAUDE_USAGE_BUN: stub.bin }, script);
      const argv = await argvOf(stub);
      expect(argv).toContain("--config");
      expect(argv[argv.indexOf("--config") + 1]).toBe(join(home, "repo", "claude-usage.json"));
    } finally {
      reapStubs(home);
    }
  });

  test("a checkout without claude-usage.json: no --config, serve stays configless", async () => {
    const home = tempHome();
    const stub = makeStubBun(home);
    const script = fakeRepo(home);
    try {
      await run({ ...baseEnv(home, DEAD_PORT), CLAUDE_USAGE_BUN: stub.bin }, script);
      const argv = await argvOf(stub);
      expect(argv).not.toContain("--config");
      // Nor a --host: absent means serve's own default, the same bind the
      // launchd plist gets. CLAUDE_USAGE_HOST is the only way this path moves it.
      expect(argv).not.toContain("--host");
    } finally {
      reapStubs(home);
    }
  });

  test("http_proxy set: the probe still asks the loopback, quiet port still spawns", async () => {
    // curl has no implicit no-proxy for 127.0.0.1. With a proxy in the
    // environment the probe went THROUGH it, and a proxy's own 502 for a dead
    // port reads as exit 0 once `-f` is gone — "the dashboard is up", on a
    // machine where it never started. This proxy answers 502 to everything.
    const home = tempHome();
    const stub = makeStubBun(home);
    const proxy = Bun.serve({ port: 0, fetch: () => new Response("bad gateway", { status: 502 }) });
    try {
      const r = await run({
        ...baseEnv(home, DEAD_PORT),
        CLAUDE_USAGE_BUN: stub.bin,
        http_proxy: `http://127.0.0.1:${proxy.port}`,
        HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
        all_proxy: `http://127.0.0.1:${proxy.port}`,
      });
      expect(r.code).toBe(0);
      expect((await argvOf(stub)).length).toBeGreaterThan(0);
    } finally {
      reapStubs(home);
      proxy.stop(true);
    }
  });

  test("pid recycled onto an unrelated process: treated as stale, not as the server", async () => {
    // The pidfile outlives a reboot and the number gets handed to some other
    // daemon. `kill -0` says "alive" and the hook would then never start the
    // dashboard again — silently, forever. alive() checks what the pid IS.
    const home = tempHome();
    const stub = makeStubBun(home);
    const dir = stateDir(home);
    mkdirSync(dir, { recursive: true });
    const impostor = Bun.spawn({ cmd: ["/bin/sh", "-c", "while :; do sleep 1; done"] });
    cleanupProcs.push(() => impostor.kill("SIGKILL"));
    writeFileSync(join(dir, "ensure-serve.pid"), `${impostor.pid}\n`);
    try {
      const r = await run({ ...baseEnv(home, DEAD_PORT), CLAUDE_USAGE_BUN: stub.bin });
      expect(r.code).toBe(0);
      expect((await argvOf(stub)).length).toBeGreaterThan(0);
    } finally {
      reapStubs(home);
    }
  });

  /**
   * The clean-state race, STAGED rather than raced for.
   *
   * The concurrency tests below drive the real thing and are therefore
   * probabilistic — they caught this at roughly one run in three, which is a
   * red CI on somebody else's pull request. This one stages the interleaving
   * instead: it freezes the script inside `alive()` and moves the pidfile
   * underneath it, which is exactly what the traced failure showed —
   *
   *   970 READ=[972]                          # 972's claim, its own script pid
   *   972 SPAWNED child=1017                  # file now holds the server
   *   970 STALE-RM pid=[972] file_now=[1017]  # deletes a claim it never read
   *
   * The freeze is a fake `ps` on PATH: the script shells out to it inside
   * `alive()`, so a `ps` that sleeps hands the test a window of known length,
   * and one that prints nothing recognisable makes the verdict `stale` —
   * setting up precisely the delete this guards.
   *
   * The fake `ps` announces itself and the test WAITS for that, rather than
   * sleeping a guessed fraction of the window. Measured start-to-`ps`: 36-44ms
   * warm but 444ms on a cold first run, i.e. either side of any fixed sleep
   * short enough to sit inside the window. Landing the write too early is not a
   * near miss but an inverted test — the script would read 999999 as its own
   * `pid`, find it dead, re-read the same value, and correctly delete it.
   */
  test("a claim replaced between the read and the check is not deleted", async () => {
    const home = tempHome();
    const dir = stateDir(home);
    mkdirSync(dir, { recursive: true });
    const pidfile = join(dir, "ensure-serve.pid");

    // A pid that is alive (so `kill -0` passes) but that `ps` will not describe
    // as the server, i.e. the "stale" verdict this test needs.
    writeFileSync(pidfile, `${process.pid}\n`);

    // The freeze. `ps` is also what `alive()` uses to decide, so printing
    // nothing keeps the verdict stale while the sleep holds the window open.
    // It touches `entered` first: that file is the signal that the script is
    // now inside the window, and 2s is long enough that a cold runner reaching
    // it late still leaves room to write before it closes.
    const binDir = join(home, "bin");
    mkdirSync(binDir);
    const entered = join(home, "ps-entered");
    writeFileSync(join(binDir, "ps"), `#!/bin/bash\n: >"${entered}"\nsleep 2\n`);
    chmodSync(join(binDir, "ps"), 0o755);

    const script = fakeRepo(home);
    const env = {
      ...baseEnv(home, DEAD_PORT),
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      // No bun: with the guard working the script exits before this matters,
      // and without it the script stops at the `-x` check rather than spawning.
      // Either way the pidfile is what this asserts on.
      CLAUDE_USAGE_BUN: join(home, "no-such-bun"),
    };

    const finished = run(env, script);
    // Wait for the script to be inside the frozen `ps`, then replace the claim
    // underneath it — which is what a winner's spawn does at this same moment.
    expect(await waitFor(() => existsSync(entered))).toBe(true);
    writeFileSync(pidfile, "999999\n");

    const r = await finished;
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    // THE ASSERTION: the replacement claim is still there. Before the re-read,
    // this file was unlinked — the script deleted a claim it had never looked
    // at, and the next session spawned a second server.
    expect(existsSync(pidfile)).toBe(true);
    expect(readFileSync(pidfile, "utf8").trim()).toBe("999999");
  });

  /**
   * The concurrency contract: the pidfile COLLAPSES concurrent sessions, it does
   * not serialise them. Sessions read it at the same moment and then diverge
   * across tens of milliseconds of external forks, so more than one can conclude
   * that nothing is running; the port bind is the real mutual exclusion and the
   * extra bun exits there. What must hold is that eight sessions do not become
   * eight servers, and never become zero.
   */
  for (const [label, seed, ceiling] of [
    ["from a clean state", false, 2],
    ["from a stale pidfile", true, 8],
  ] as Array<[string, boolean, number]>) {
    test(`concurrent sessions ${label}: collapses, never wedges`, async () => {
      // The regression underneath this: the old unconditional `rm -f "$PIDFILE"`
      // also ran when the file did not exist yet, so a loser deleted the
      // winner's fresh claim and both spawned — 80 spawns from an expected 25 at
      // 10x25.
      //
      // The ceilings are measured, not guessed. 10 rounds of 8 sessions, spawn
      // counts with the fix and with that `rm -f` restored:
      //
      //   clean state    fixed 1,1,1,1,1,1,1,1,1,1   regressed 2,3,3,3,4,4,4,5,5,2
      //   stale pidfile  fixed 1,2,2,2,2,2,3,4,4     regressed 1,2,3,3,3,3,3,4,4
      //
      // So the clean state gets a real bound at 2 — one above the single 2 CI
      // has produced with the fix in, and below most of the regressed range. The
      // stale distributions overlap completely, so any number there would encode
      // the runner's timing rather than the contract; that arm only asserts the
      // two things that are always true. An earlier version of this asserted
      // `exactly 1` (CI refuted it) and then `< 8` for both, which a fully
      // regressed script passed 8 times out of 8 — a bound that cannot fail is
      // not a test.
      const home = tempHome();
      const marker = join(home, "spawns");
      // Appends one line per spawn; a single short write is atomic enough to count.
      const bin = join(home, "counting-bun");
      writeFileSync(bin, `#!/bin/bash\necho spawn >>"${marker}"\n${stubTail(home)}`);
      chmodSync(bin, 0o755);
      const dir = stateDir(home);
      mkdirSync(dir, { recursive: true });
      if (seed) {
        const dead = Bun.spawn({ cmd: [process.execPath, "-e", ""] });
        await dead.exited;
        writeFileSync(join(dir, "ensure-serve.pid"), `${dead.pid}\n`);
      }
      try {
        const env = { ...baseEnv(home, DEAD_PORT), CLAUDE_USAGE_BUN: bin };
        await Promise.all(Array.from({ length: 8 }, () => run(env)));
        // Wait for a 300 ms quiet window rather than returning on the first
        // spawn line, which is what `waitFor(exists)` did — a second spawn still
        // in flight was invisible and the exactly-one assertion could pass while
        // the invariant was broken. Not a proof of quiescence; a spawn arriving
        // later than the window would still be missed. Bounded: the eight script
        // processes are all awaited first, so at most eight lines can appear.
        const count = () =>
          existsSync(marker)
            ? readFileSync(marker, "utf8").trim().split("\n").filter(Boolean).length
            : 0;
        await waitFor(() => count() > 0);
        let settled = count();
        for (;;) {
          await Bun.sleep(300);
          const now = count();
          if (now === settled) break;
          settled = now;
        }
        // Never zero: a pidfile that wedges the hook is the silent-forever
        // failure this whole file exists to prevent.
        expect(settled).toBeGreaterThanOrEqual(1);
        expect(settled).toBeLessThanOrEqual(ceiling);
      } finally {
        reapStubs(home);
      }
    });
  }

  test("CLAUDE_USAGE_HOST: passed through to serve", async () => {
    const home = tempHome();
    const stub = makeStubBun(home);
    const script = fakeRepo(home);
    try {
      await run(
        { ...baseEnv(home, DEAD_PORT), CLAUDE_USAGE_BUN: stub.bin, CLAUDE_USAGE_HOST: "127.0.0.1" },
        script,
      );
      const argv = await argvOf(stub);
      expect(argv[argv.indexOf("--host") + 1]).toBe("127.0.0.1");
    } finally {
      reapStubs(home);
    }
  });

  test("CLAUDE_USAGE_HOST as a comma list: probes the FIRST address, passes the list on", async () => {
    // `--host a,b` binds one listener per address. The probe can only ask one,
    // and it has to be the same one serve reports as its url — probing the whole
    // string reaches nothing, and this script answers "nothing is listening" by
    // spawning a second server on a port that already has one.
    const home = tempHome();
    const stub = makeStubBun(home);
    const script = fakeRepo(home);
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("up") });
    try {
      const r = await run(
        {
          ...baseEnv(home, String(server.port)),
          CLAUDE_USAGE_BUN: stub.bin,
          // 100.64.0.1 is CGNAT space (Tailscale's range) and is deliberately
          // NOT bound here: if the probe used it, or used the whole string, it
          // would miss the live server and spawn.
          CLAUDE_USAGE_HOST: "127.0.0.1,100.64.0.1",
        },
        script,
      );
      expect(r.code).toBe(0);
      // The pidfile, not the stub's argv file: the spawn is backgrounded, so an
      // argv file that has not appeared yet proves nothing. The pidfile is
      // written by this script itself, before it returns.
      expect(existsSync(join(stateDir(home), "ensure-serve.pid"))).toBe(false);
      expect(existsSync(stub.argvFile)).toBe(false);
    } finally {
      server.stop(true);
      reapStubs(home);
    }

    // ...and on a dead port it spawns with the list INTACT: the probe narrows,
    // the bind does not.
    const home2 = tempHome();
    const stub2 = makeStubBun(home2);
    const script2 = fakeRepo(home2);
    try {
      await run(
        {
          ...baseEnv(home2, DEAD_PORT),
          CLAUDE_USAGE_BUN: stub2.bin,
          CLAUDE_USAGE_HOST: "127.0.0.1,100.64.0.1",
        },
        script2,
      );
      const argv = await argvOf(stub2);
      expect(argv[argv.indexOf("--host") + 1]).toBe("127.0.0.1,100.64.0.1");
    } finally {
      reapStubs(home2);
    }
  });

  test("a list normalises PER ELEMENT: '*' inside it, and the whitespace people type", async () => {
    // Both normalisations used to be exact-match on the whole value, which a
    // comma list walks straight past:
    //   `*,<ip>`      -> passed through -> Bun.serve({hostname:"*"}) THROWS,
    //                    every session, forever, pidfile on the corpse.
    //   ` 127.0.0.1`  -> probe asks `http:// 127.0.0.1:PORT/` and never answers,
    //                    while serve's parseHostList trims and binds fine — so
    //                    the probe can never see the server it just started.
    const home = tempHome();
    const stub = makeStubBun(home);
    const script = fakeRepo(home);
    try {
      await run(
        {
          ...baseEnv(home, DEAD_PORT),
          CLAUDE_USAGE_BUN: stub.bin,
          CLAUDE_USAGE_HOST: "*, 100.64.0.1 ,,100.64.0.2",
        },
        script,
      );
      const argv = await argvOf(stub);
      // What serve is handed: every element normalised, blanks gone. Passing the
      // raw string here is what `Bun.serve` rejects.
      expect(argv[argv.indexOf("--host") + 1]).toBe("0.0.0.0,100.64.0.1,100.64.0.2");
    } finally {
      reapStubs(home);
    }

    // ...and the probe follows the SAME normalisation: a live server on loopback
    // is found through a leading blank and a space, so no second server spawns.
    const home2 = tempHome();
    const stub2 = makeStubBun(home2);
    const script2 = fakeRepo(home2);
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("up") });
    try {
      const r = await run(
        {
          ...baseEnv(home2, String(server.port)),
          CLAUDE_USAGE_BUN: stub2.bin,
          CLAUDE_USAGE_HOST: ", 127.0.0.1 ,100.64.0.1",
        },
        script2,
      );
      expect(r.code).toBe(0);
      expect(existsSync(join(stateDir(home2), "ensure-serve.pid"))).toBe(false);
    } finally {
      server.stop(true);
      reapStubs(home2);
    }
  });

  test("a CLAUDE_USAGE_HOST that names no address starts nothing — it does not widen", async () => {
    // The half of "fail loud, not open" that lives out here. Normalising per
    // element means `,` and `"   "` survive as nothing, and an empty BIND_HOST
    // omits `--host` at the spawn — where serve's own default is 0.0.0.0. So the
    // fat-fingered value would have started an unauthenticated dashboard on
    // every interface by the one route `startServer`'s own check cannot see.
    // `""` FIRST, and it is not a fourth spelling of the same case: the guard
    // has to read set-ness rather than emptiness to see it (`${VAR+x}`, not
    // `${VAR:-}`), and a list of three non-empty degenerate values passed a
    // mutation check straight over that gap.
    for (const spec of ["", ",", "   ", " , "]) {
      const home = tempHome();
      const stub = makeStubBun(home);
      const script = fakeRepo(home);
      try {
        const r = await run(
          { ...baseEnv(home, DEAD_PORT), CLAUDE_USAGE_BUN: stub.bin, CLAUDE_USAGE_HOST: spec },
          script,
        );
        // Exit 0 always: a hook that fails a session is worse than one that
        // declines to start a server.
        expect(r.code).toBe(0);
        expect(existsSync(stub.argvFile)).toBe(false);
        expect(existsSync(join(stateDir(home), "ensure-serve.pid"))).toBe(false);
        // ...and it is not silent, which is the whole discipline of this script.
        const log = readFileSync(join(stateDir(home), "ensure-serve.guard.log"), "utf8");
        expect(log).toContain("names no address");
      } finally {
        reapStubs(home);
      }
    }
  });

  test("a ~/.curlrc with 'fail' does not put -f back", async () => {
    // curl reads $HOME/.curlrc unless told not to, so a user's `fail` line
    // reintroduced the exact bug the 500 test above guards: a live server
    // answering 500 exited 22, "port is down", and the hook spawned a doomed
    // second bun every session. `-q` is the fix.
    const home = tempHome();
    const stub = makeStubBun(home);
    writeFileSync(join(home, ".curlrc"), "fail\n");
    const server = Bun.serve({ port: 0, fetch: () => new Response("nope", { status: 500 }) });
    try {
      const r = await run({ ...baseEnv(home, String(server.port)), CLAUDE_USAGE_BUN: stub.bin });
      expect(r.code).toBe(0);
      expect(existsSync(stub.argvFile)).toBe(false);
      expect(existsSync(join(stateDir(home), "ensure-serve.pid"))).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  test("CLAUDE_USAGE_HOST='*': normalised to 0.0.0.0, which Bun.serve accepts", async () => {
    // `*` used to be treated as a wildcard by the probe and passed through
    // verbatim to serve — but `Bun.serve({hostname:"*"})` throws, so it meant
    // spawning a bun that dies, once per session, forever, with the pidfile
    // left on the corpse. The assertion below is the fix; the one above it is
    // why the fix has to be a translation and not a pass-through.
    expect(() => Bun.serve({ hostname: "*", port: 0, fetch: () => new Response("x") })).toThrow();
    const home = tempHome();
    const stub = makeStubBun(home);
    const script = fakeRepo(home);
    try {
      await run(
        { ...baseEnv(home, DEAD_PORT), CLAUDE_USAGE_BUN: stub.bin, CLAUDE_USAGE_HOST: "*" },
        script,
      );
      const argv = await argvOf(stub);
      expect(argv[argv.indexOf("--host") + 1]).toBe("0.0.0.0");
    } finally {
      reapStubs(home);
    }
  });

  test("a directory that is not the checkout: no spawn, and it says why", async () => {
    // The `[ -f "$REPO/src/main.ts" ]` guard. Exiting silently here would be the
    // same shape as the bugs it was added to catch, so it must leave a line.
    const home = tempHome();
    const stub = makeStubBun(home);
    const notARepo = join(home, "not-a-repo");
    mkdirSync(join(notARepo, "scripts"), { recursive: true });
    const script = join(notARepo, "scripts", "ensure-serve.sh");
    writeFileSync(script, readFileSync(SCRIPT, "utf8"));
    chmodSync(script, 0o755);
    const r = await run({ ...baseEnv(home, DEAD_PORT), CLAUDE_USAGE_BUN: stub.bin }, script);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    expect(existsSync(stub.argvFile)).toBe(false);
    expect(existsSync(join(stateDir(home), "ensure-serve.pid"))).toBe(false);
    const log = join(stateDir(home), "ensure-serve.guard.log");
    expect(existsSync(log)).toBe(true);
    expect(readFileSync(log, "utf8")).toContain("does not look like the checkout");
  });

  test("a symlinked script still resolves to the real checkout", async () => {
    // Registering ~/bin/x.sh -> <checkout>/scripts/ensure-serve.sh is an obvious
    // thing to do, and BASH_SOURCE is the path as invoked: without resolving the
    // link, REPO lands in ~/bin, the guard fires and the hook never runs again.
    const home = tempHome();
    const stub = makeStubBun(home);
    const link = join(home, "linked-ensure-serve.sh");
    symlinkSync(SCRIPT, link);
    try {
      await run({ ...baseEnv(home, DEAD_PORT), CLAUDE_USAGE_BUN: stub.bin }, link);
      const argv = await argvOf(stub);
      expect(argv[1]).toBe(join(REPO_ROOT, "src", "main.ts"));
    } finally {
      reapStubs(home);
    }
  });

  test("a claim made through a symlink is recognised, not broken", async () => {
    // Between winning the pidfile and writing the child's pid, the file holds
    // the HOOK's own pid — and `ps` reports argv, so under the symlinked
    // registration the README advertises, a sibling's claim reads as
    // `/bin/bash <link>` while the script's resolved `$_self` is the real path
    // in the checkout. Matching only `$_self` judges that claim foreign, breaks
    // it, and both sessions spawn.
    //
    // ASSERT ON THE PIDFILE, not on the spawn. The spawn is backgrounded and the
    // hook exits before the stub runs, so reading the stub's marker straight
    // after `run()` returns reports "no spawn" whether or not the bug is present
    // — which is how an earlier attempt at this test came back green against
    // both variants and got this defect written off as unreproducible. The
    // pidfile is written by the hook itself, synchronously, before it exits.
    const home = tempHome();
    const stub = makeStubBun(home);
    const link = join(home, "linked-ensure-serve.sh");
    symlinkSync(SCRIPT, link);
    const dir = stateDir(home);
    mkdirSync(dir, { recursive: true });
    const pidfile = join(dir, "ensure-serve.pid");
    // A live process whose command line is what a sibling hook looks like mid-claim.
    const claimer = Bun.spawn({
      cmd: ["/bin/sh", "-c", "while :; do sleep 1; done", `/bin/bash ${link} ${stubMarker(home)}`],
    });
    cleanupProcs.push(() => claimer.kill("SIGKILL"));
    expect(
      await waitFor(() =>
        Bun.spawnSync({ cmd: ["/bin/ps", "-o", "command=", "-p", String(claimer.pid)] })
          .stdout.toString()
          .includes(link),
      ),
    ).toBe(true);
    writeFileSync(pidfile, `${claimer.pid}\n`);
    try {
      const r = await run({ ...baseEnv(home, DEAD_PORT), CLAUDE_USAGE_BUN: stub.bin }, link);
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("");
      // Untouched: the hook deferred. Any other value means it broke the claim
      // and issued a spawn.
      expect(readFileSync(pidfile, "utf8").trim()).toBe(String(claimer.pid));
    } finally {
      reapStubs(home);
    }
  });

  test("setsid where it exists: the spawn goes through it and $! is still the child", async () => {
    // The Linux arm, which macOS never executes and macOS-only CI therefore
    // never covers. A shim on PATH stands in for util-linux setsid (which execs
    // rather than forks when the caller is not a process-group leader, so the
    // recorded pid is the server's either way).
    const home = tempHome();
    const stub = makeStubBun(home);
    const bin = join(home, "setsid-bin");
    mkdirSync(bin, { recursive: true });
    const witness = join(home, "setsid.used");
    writeFileSync(join(bin, "setsid"), `#!/bin/sh\necho used >"${witness}"\nexec "$@"\n`);
    chmodSync(join(bin, "setsid"), 0o755);
    try {
      await run({
        ...baseEnv(home, DEAD_PORT),
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        CLAUDE_USAGE_BUN: stub.bin,
      });
      expect((await argvOf(stub)).length).toBeGreaterThan(0);
      expect(existsSync(witness)).toBe(true);
      const pid = Number(readFileSync(join(stateDir(home), "ensure-serve.pid"), "utf8").trim());
      const cmd = Bun.spawnSync({ cmd: ["/bin/ps", "-o", "command=", "-p", String(pid)] })
        .stdout.toString();
      expect(cmd).toContain(join(REPO_ROOT, "src", "main.ts"));
    } finally {
      reapStubs(home);
    }
  });

  test("CLAUDE_USAGE_HOST=0.0.0.0: a wildcard bind is probed on loopback", async () => {
    // The probe follows the bind address, or the script starts a server it
    // cannot then see and starts another one next session. A wildcard is the
    // one value that must NOT be probed literally.
    const home = tempHome();
    const stub = makeStubBun(home);
    const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    try {
      const r = await run({
        ...baseEnv(home, String(server.port)),
        CLAUDE_USAGE_BUN: stub.bin,
        CLAUDE_USAGE_HOST: "0.0.0.0",
      });
      expect(r.code).toBe(0);
      expect(existsSync(stub.argvFile)).toBe(false);
    } finally {
      server.stop(true);
    }
  });
});
