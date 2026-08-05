// scripts/ensure-serve.sh — the SessionStart auto-starter.
//
// Two contracts under test. The first is the EXIT-CODE INVARIANT it shares
// with capture-hook-event.sh — always exit 0, never a byte on stdout or
// stderr — with the extra teeth that a `SessionStart` hook's stdout is
// INJECTED INTO THE MODEL'S CONTEXT, so a chatty success is as much a bug as
// a noisy failure. The second is idempotence: a port that already answers
// must mean "probe and stop" (no spawn, no pidfile), and a quiet port must
// mean exactly one spawn even from the stale-pidfile state.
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
import { join } from "node:path";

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
 * `exec` so the pid the script recorded is the pid that is actually blocking,
 * and reaping the pidfile takes the whole stub with it.
 */
const STUB_TAIL = `exec /bin/sh -c 'while :; do sleep 1; done' "$2"\n`;

/** A fake bun that records its argv (one arg per line) and stays alive. */
function makeStubBun(home: string): { bin: string; argvFile: string } {
  const bin = join(home, "stub-bun");
  const argvFile = join(home, "stub-bun.argv");
  writeFileSync(bin, `#!/bin/bash\nprintf '%s\\n' "$@" > "${argvFile}"\n${STUB_TAIL}`);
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

/** Kill whatever pid the script recorded, so no stub outlives its test. */
function reapPidfile(home: string): void {
  const pidfile = join(stateDir(home), "ensure-serve.pid");
  if (!existsSync(pidfile)) return;
  const pid = Number(readFileSync(pidfile, "utf8").trim());
  if (Number.isInteger(pid) && pid > 1) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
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
      expect(await waitFor(() => existsSync(stub.argvFile))).toBe(true);
      const argv = readFileSync(stub.argvFile, "utf8").trim().split("\n");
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
      reapPidfile(home);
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
      expect(await waitFor(() => existsSync(stub.argvFile))).toBe(true);
    } finally {
      reapPidfile(home);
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
      expect(await waitFor(() => existsSync(stub.argvFile))).toBe(true);
      // Asserting the ARGV, not merely that something spawned: `dirname` is not
      // on this PATH, and the version of this test that only checked "a spawn
      // happened" was green while the script was spawning `bun run //src/main.ts`
      // — a server that cannot start, once per session, forever.
      const argv = readFileSync(stub.argvFile, "utf8").trim().split("\n");
      expect(argv[1]).toBe(join(REPO_ROOT, "src", "main.ts"));
    } finally {
      reapPidfile(home);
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
      expect(await waitFor(() => existsSync(stub.argvFile))).toBe(true);
      const argv = readFileSync(stub.argvFile, "utf8").trim().split("\n");
      expect(argv).toContain("--config");
      expect(argv[argv.indexOf("--config") + 1]).toBe(join(home, "repo", "claude-usage.json"));
    } finally {
      reapPidfile(home);
    }
  });

  test("a checkout without claude-usage.json: no --config, serve stays configless", async () => {
    const home = tempHome();
    const stub = makeStubBun(home);
    const script = fakeRepo(home);
    try {
      await run({ ...baseEnv(home, DEAD_PORT), CLAUDE_USAGE_BUN: stub.bin }, script);
      expect(await waitFor(() => existsSync(stub.argvFile))).toBe(true);
      const argv = readFileSync(stub.argvFile, "utf8").trim().split("\n");
      expect(argv).not.toContain("--config");
      // Nor a --host: absent means serve's own default, the same bind the
      // launchd plist gets. CLAUDE_USAGE_HOST is the only way this path moves it.
      expect(argv).not.toContain("--host");
    } finally {
      reapPidfile(home);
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
      expect(await waitFor(() => existsSync(stub.argvFile))).toBe(true);
    } finally {
      reapPidfile(home);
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
      expect(await waitFor(() => existsSync(stub.argvFile))).toBe(true);
    } finally {
      reapPidfile(home);
    }
  });

  /**
   * The concurrency contract, which is deliberately not "exactly one" in both
   * states — see the long note in the script. Clean state is exact and is what
   * runs on a machine whose sessions start together. From a stale pidfile the
   * `ps` that judges staleness costs ~10ms, and a session finishing it late
   * drops a file the earlier one re-created; the port bind is the real mutual
   * exclusion, so an extra bun loses it and exits. What must hold is that the
   * pidfile still collapses eight sessions to a small number, and never to
   * zero — a stale file must not wedge the hook.
   */
  for (const [label, seed, exact] of [
    ["from a clean state", false, true],
    ["from a stale pidfile", true, false],
  ] as Array<[string, boolean, boolean]>) {
    test(`concurrent sessions ${label}: ${exact ? "exactly one spawn" : "collapses, never wedges"}`, async () => {
      // The regression underneath this: the old unconditional `rm -f "$PIDFILE"`
      // also ran when the file did not exist yet, so a loser deleted the
      // winner's fresh claim and both spawned. Measured before the fix at 10x25:
      // 80 spawns where 25 were expected; the clean-state case below is 0/40
      // deviations after it.
      const home = tempHome();
      const marker = join(home, "spawns");
      // Appends one line per spawn; a single short write is atomic enough to count.
      const bin = join(home, "counting-bun");
      writeFileSync(bin, `#!/bin/bash\necho spawn >>"${marker}"\n${STUB_TAIL}`);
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
        await waitFor(() => existsSync(marker));
        const spawns = existsSync(marker)
          ? readFileSync(marker, "utf8").trim().split("\n").filter(Boolean).length
          : 0;
        if (exact) {
          expect(spawns).toBe(1);
        } else {
          // No upper bound asserted on purpose: the script does not promise one
          // from this state and a number here would only encode today's timing.
          // What must never happen is zero — a stale pidfile wedging the hook is
          // the silent-forever failure this whole file exists to prevent.
          expect(spawns).toBeGreaterThanOrEqual(1);
        }
      } finally {
        reapPidfile(home);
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
      expect(await waitFor(() => existsSync(stub.argvFile))).toBe(true);
      const argv = readFileSync(stub.argvFile, "utf8").trim().split("\n");
      expect(argv[argv.indexOf("--host") + 1]).toBe("127.0.0.1");
    } finally {
      reapPidfile(home);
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
