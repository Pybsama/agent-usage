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

  for (const [set, want] of [
    [undefined, "127.0.0.1"], // saying nothing is loopback, like the service job
    ["0.0.0.0", "0.0.0.0"], // and widening is still one explicit value away
  ] as const) {
    test(`CLAUDE_USAGE_HOST ${set ?? "unset"}: serve gets --host ${want}`, async () => {
      const home = tempHome();
      const stub = makeStubBun(home);
      const env: Record<string, string> = { ...baseEnv(home, DEAD_PORT), CLAUDE_USAGE_BUN: stub.bin };
      if (set !== undefined) env.CLAUDE_USAGE_HOST = set;
      try {
        await run(env);
        const argv = await argvOf(stub);
        expect(argv[argv.indexOf("--host") + 1]).toBe(want);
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
    // is a value `startServer` refuses. So the hook stops before the spawn
    // rather than starting a bun that can only die.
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

});
