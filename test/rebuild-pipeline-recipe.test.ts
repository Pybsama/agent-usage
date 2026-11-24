// `make rebuild-pipeline`'s recipe (review 5 P7 fix round 1 batch 1, finding C),
// run by real make against a mock Makefile: the rule is copied verbatim out of
// the repo's Makefile, and stop/start/smoke/backup and bun are stubs that log.
// Nothing here can reach the real service: the mock defines every target the
// recipe recurses into, and $(MAKE) recursion reads the mock.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAKEFILE = join(import.meta.dir, "..", "Makefile");

/** The Makefile's `SHELL :=` line, so the mock runs the recipe in the shell the repo does. */
function shellLine(): string {
  const line = readFileSync(MAKEFILE, "utf8")
    .split("\n")
    .find((l) => /^SHELL\s*:?=/.test(l));
  expect(line).toBeDefined();
  return line!;
}

/** The `rebuild-pipeline:` rule, header through its last recipe line. */
function rule(): string {
  const lines = readFileSync(MAKEFILE, "utf8").split("\n");
  const at = lines.findIndex((l) => l.startsWith("rebuild-pipeline:"));
  expect(at).toBeGreaterThan(-1);
  const out = [lines[at]!];
  for (let i = at + 1; i < lines.length && lines[i]!.startsWith("\t"); i++) out.push(lines[i]!);
  return out.join("\n");
}

let dir: string;
let log: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rebuild-recipe-"));
  log = join(dir, "log");
  writeFileSync(
    join(dir, "Makefile"),
    [
      shellLine(),
      `REPO := ${dir}`,
      `BUN := ${dir}/bun`,
      `DB ?= ${dir}/default.db`,
      `LOG := ${log}`,
      `require-bun :=`,
      `.PHONY: assert-service-mgr stop start smoke backup rebuild-pipeline`,
      `assert-service-mgr: ;`,
      `stop: ; @echo stop >> $(LOG)`,
      `start: ; @touch ${dir}/starting; [ -z "$\${START_SLEEP}" ] || echo start-begin >> $(LOG); sleep $\${START_SLEEP:-0}; echo start >> $(LOG); exit $\${START_RC:-0}`,
      `smoke: ; @echo smoke >> $(LOG); exit $\${SMOKE_RC:-0}`,
      `backup: ; @echo "backup $(DB)" >> $(LOG); exit $\${BACKUP_RC:-0}`,
      rule(),
      "",
    ].join("\n"),
  );
  const bun = join(dir, "bun");
  writeFileSync(
    bun,
    `#!/bin/sh\necho "rebuild $*" >> ${log}\ntouch ${dir}/started\nsleep "\${REBUILD_SLEEP:-0}"\nexit "\${REBUILD_RC:-0}"\n`,
  );
  chmodSync(bun, 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const steps = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
const make = (env: Record<string, string> = {}, args: string[] = []) =>
  spawnSync("make", ["--no-print-directory", "-C", dir, "rebuild-pipeline", ...args], {
    env: { ...process.env, ...env },
    encoding: "utf8",
  });

test("the happy path: stop, backup, rebuild on the backed-up DB, start, smoke; exit 0", () => {
  const r = make({}, [`DB=${dir}/x.db`]);
  expect(r.status).toBe(0);
  expect(steps()).toEqual([
    "stop",
    `backup ${dir}/x.db`,
    `rebuild run ${dir}/scripts/backfill-pipeline.ts --config ${dir}/claude-usage.json --db ${dir}/x.db --force --rebuild`,
    "start",
    "smoke",
  ]);
});

test("a failed start or smoke after a good rebuild exits non-zero", () => {
  const start = make({ START_RC: "1" });
  expect(start.status).not.toBe(0);
  expect(steps().at(-1)).toBe("start");
  rmSync(log);
  const smoke = make({ SMOKE_RC: "1" });
  expect(smoke.status).not.toBe(0);
  expect(steps().slice(-2)).toEqual(["start", "smoke"]);
});

test("a failed rebuild still starts and smokes serve, and make's Error line carries the rebuild's status", () => {
  const r = make({ REBUILD_RC: "3" });
  expect(r.status).toBe(2);
  expect(r.stderr).toMatch(/\[rebuild-pipeline\] Error 3/);
  expect(steps().slice(-2)).toEqual(["start", "smoke"]);
});

// Fix round 2: make exits 2 for a failed recipe; the recipe's status is the
// `Error <n>`, here the backup sub-make's own 2.
test("a failed backup skips the rebuild, still starts and smokes serve, and fails", () => {
  const r = make({ BACKUP_RC: "4" });
  expect(r.status).toBe(2);
  expect(r.stderr).toMatch(/\[backup\] Error 4/);
  expect(r.stderr).toMatch(/\[rebuild-pipeline\] Error 2/);
  expect(steps()).toEqual(["stop", `backup ${dir}/default.db`, "start", "smoke"]);
});

test("--db in ARGS is refused before serve is stopped", () => {
  const r = make({}, ["ARGS=--db /elsewhere.db"]);
  expect(r.status).not.toBe(0);
  expect(r.stderr).toMatch(/--db in ARGS is refused/);
  expect(steps()).toEqual([]);
});

const waitFor = async (file: string) => {
  for (let i = 0; i < 100 && !existsSync(file); i++) await Bun.sleep(50);
  expect(existsSync(file)).toBe(true);
};
const spawnGroup = (env: Record<string, string>) => {
  // Its own process group, as a terminal's Ctrl-C reaches make and all it runs.
  const child = spawn("make", ["--no-print-directory", "-C", dir, "rebuild-pipeline"], {
    env: { ...process.env, ...env },
    detached: true,
    stdio: "ignore",
  });
  const exited = new Promise<number | null>((res) => child.on("exit", (code, signal) => res(code ?? (signal ? -1 : null))));
  return { pid: child.pid!, exited };
};

// Run under the Makefile's own SHELL, copied above (fix round 2: the mock used
// to run /bin/sh and /bin/dash, neither of which the repo's recipes run under).
// Measured on macOS /bin/bash 3.2: these stay green with the INT, TERM and HUP
// traps all removed (the EXIT trap alone runs `finish`) and go red without it.
{
  const shell = shellLine().replace(/^SHELL\s*:?=\s*/, "");
  for (const sig of ["SIGINT", "SIGHUP", "SIGTERM"] as const) {
    test(`${shell}: ${sig} to the process group mid-rebuild still starts serve, exactly once`, async () => {
      const { pid, exited } = spawnGroup({ REBUILD_SLEEP: "30" });
      await waitFor(join(dir, "started"));
      process.kill(-pid, sig);
      expect(await exited).not.toBe(0);
      expect(steps().filter((s) => s === "start")).toEqual(["start"]);
      expect(steps().at(-1)).toBe("smoke");
    }, 15_000);
  }

  test(`${shell}: a second Ctrl-C during the start interrupts it and does not run it again`, async () => {
    const { pid, exited } = spawnGroup({ REBUILD_SLEEP: "30", START_SLEEP: "1" });
    await waitFor(join(dir, "started"));
    process.kill(-pid, "SIGINT");
    await waitFor(join(dir, "starting"));
    process.kill(-pid, "SIGINT");
    expect(await exited).not.toBe(0);
    await Bun.sleep(1_500);
    expect(steps().filter((s) => s === "start-begin")).toEqual(["start-begin"]);
  }, 15_000);
}
