// Review 5 P7, fix round 1 batch 2: the systemd arm of the job check (D), a
// serve whose DB directory does not exist yet (E), and the instructions that
// still named the refused `backfill-pipeline ARGS="--force --rebuild"` (F).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeServeJob } from "../scripts/backfill-pipeline";
import { markersVersionCaveat } from "../src/pipeline-ledger";
import { releaseRebuildLock, serveRegistrations, servePidfilePath, unregisterAll } from "../src/serve-registry";
import { serve } from "../src/main";
import type { SqliteStore } from "../src/store";

const REPO = join(import.meta.dir, "..");
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "p7b2-"));
});
afterEach(() => {
  unregisterAll();
  releaseRebuildLock();
  rmSync(dir, { recursive: true, force: true });
});

// A `systemctl` on PATH that answers from a state file the way systemd does:
// `is-active` exits 0 only for active/reloading, `show -p` prints `Key=Value`
// (bare values under `--value`). The driver runs in a subprocess that claims
// to be Linux, so the arm runs here on macOS through its real command runner.
describe("D: the systemd arm refuses unless the unit is stopped and will not restart itself", () => {
  const STATES: [string, string, string][] = [
    ["loaded", "activating", "auto-restart"], // between Restart=always restarts
    ["loaded", "failed", "auto-restart"],
    ["loaded", "active", "running"],
    ["loaded", "reloading", "reload"],
    ["loaded", "deactivating", "stop-sigterm"],
    ["loaded", "activating", "start"],
    ["masked", "active", "running"], // masked while it runs: still running
    ["loaded", "inactive", "dead"], // `make stop`
    ["loaded", "failed", "failed"], // start limit hit: systemd will not restart it
    ["not-found", "inactive", "dead"],
  ];

  test("each state, through a fake systemctl and the real runner", () => {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const state = join(dir, "state");
    const served = join(dir, "served.db");
    writeFileSync(
      join(bin, "systemctl"),
      [
        "#!/bin/sh",
        'case "$*" in',
        '  *is-active*) grep -qE "^ActiveState=(active|reloading)$" "$FAKE_STATE" && exit 0; exit 3;;',
        "  *show*)",
        '    { cat "$FAKE_STATE"; printf "ExecStart={ path=/usr/bin/bun ; argv[]=/usr/bin/bun run /srv/cu/src/main.ts serve --db %s --port 8787 ; ignore_errors=no }\\n" "$FAKE_DB"; } |',
        '      { case "$*" in *--value*) sed "s/^[A-Za-z]*=//";; *) cat;; esac; };;',
        "  *) exit 1;;",
        "esac",
      ].join("\n") + "\n",
    );
    chmodSync(join(bin, "systemctl"), 0o755);
    const driver = join(dir, "driver.ts");
    writeFileSync(
      driver,
      `import { writeFileSync } from "node:fs";
Object.defineProperty(process, "platform", { value: "linux" });
const { probeServeJob, assertRebuildNotServed } = await import(${JSON.stringify(join(REPO, "scripts", "backfill-pipeline.ts"))});
const out = [];
for (const [l, a, s] of ${JSON.stringify(STATES)}) {
  writeFileSync(process.env.FAKE_STATE, "LoadState=" + l + "\\nActiveState=" + a + "\\nSubState=" + s + "\\n");
  const job = probeServeJob();
  let verdict = "allowed";
  try {
    await assertRebuildNotServed(process.env.FAKE_DB, process.env.FAKE_DB, 1, {
      registrations: () => ({ live: [], stale: [] }),
      port: async () => "closed",
      job: () => job,
    });
  } catch (e) {
    verdict = String(e.message).includes("job loaded:") ? "refused" : "other: " + e.message;
  }
  out.push({ state: l + "/" + a + "/" + s, loaded: job.loaded, db: job.db, verdict });
}
console.log(JSON.stringify(out));
`,
    );
    const p = Bun.spawnSync({
      cmd: [process.execPath, "run", driver],
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_STATE: state, FAKE_DB: served },
    });
    expect(p.stderr.toString()).toBe("");
    const rows = JSON.parse(p.stdout.toString()) as { state: string; loaded: boolean; db: string | null; verdict: string }[];
    expect(rows.map((r) => `${r.state} ${r.verdict}`)).toEqual([
      "loaded/activating/auto-restart refused",
      "loaded/failed/auto-restart refused",
      "loaded/active/running refused",
      "loaded/reloading/reload refused",
      "loaded/deactivating/stop-sigterm refused",
      "loaded/activating/start refused",
      "masked/active/running refused",
      "loaded/inactive/dead allowed",
      "loaded/failed/failed allowed",
      "not-found/inactive/dead allowed",
    ]);
    // ExecStart's own --db still names the job's database whenever it may run.
    for (const r of rows.filter((x) => x.verdict === "refused")) expect(r.db).toBe(served);
  });

  test("the runner is injectable: a host with no systemctl reads as not loaded", () => {
    const calls: string[][] = [];
    const none = probeServeJob((cmd) => {
      calls.push(cmd);
      return { ok: false, out: "" };
    }, "linux");
    expect(none.loaded).toBe(false);
    expect(probeServeJob(() => ({ ok: true, out: "" }), "linux").loaded).toBe(false);
    expect(calls[0]?.[0]).toBe("systemctl");
    const up = probeServeJob(
      () => ({
        ok: true,
        out: "LoadState=loaded\nActiveState=activating\nSubState=auto-restart\nExecStart={ argv[]=/b/bun run /c/src/main.ts serve --db /d/x.db ; }\n",
      }),
      "linux",
    );
    expect(up).toEqual({ loaded: true, name: "claude-usage-serve (systemd --user)", db: "/d/x.db" });
  });
});

describe("E: a serve whose DB directory does not exist yet still registers", () => {
  const runServe = async (db: string) => {
    const cfgPath = join(dir, "cfg.json");
    writeFileSync(cfgPath, JSON.stringify({ db, localRoot: join(dir, "no-roots"), remotes: [] }));
    let liveAtBoot: number[] | null = null;
    const fake = (async (o: Record<string, unknown>) => {
      liveAtBoot = serveRegistrations(db).live.map((r) => r.pid);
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
      await serve(["--config", cfgPath, "--port", "8799", "--interval", "0"], {
        startServer: fake,
        exit: ((c: number) => {
          throw Object.assign(new Error(`exit ${c}`), { exitCode: c });
        }) as never,
      });
    } catch (e) {
      const c = (e as { exitCode?: number }).exitCode;
      if (c === undefined) throw e;
      code = c;
    } finally {
      console.log = realLog;
      console.error = realErr;
    }
    return { liveAtBoot: liveAtBoot as number[] | null, code, errors };
  };

  test("serve() on a DB in a missing directory: the guard sees its pidfile at boot", async () => {
    const db = join(dir, "fresh", "data", "usage.db");
    const r = await runServe(db);
    expect(r.errors).toEqual([]);
    expect(r.liveAtBoot).toEqual([process.pid]);
    expect(existsSync(servePidfilePath(db, process.pid))).toBe(true);
  });

  test("a pidfile that still cannot be written refuses the serve before it opens the DB", async () => {
    writeFileSync(join(dir, "afile"), "");
    const db = join(dir, "afile", "usage.db");
    const r = await runServe(db);
    expect(r.code).toBe(1);
    expect(r.liveAtBoot).toBeNull();
    expect(r.errors.join("\n")).toMatch(/serve refused: could not write the serve registry pidfile/);
  });
});

describe("F: no instruction names the rebuild the guard refuses", () => {
  test("the user-visible marker-version caveat names make rebuild-pipeline", () => {
    const c = markersVersionCaveat({ events: 2, runs: 4, current: 4 })!;
    expect(c).toContain("`make rebuild-pipeline`");
    expect(c).not.toContain("backfill-pipeline");
    expect(c).not.toContain("make backup");
  });

  test('no src/, scripts/, docs/ (changelog aside), Makefile or README line says ARGS="--force --rebuild" or "add --rebuild"', () => {
    const files: string[] = ["Makefile", "README.md", "CLAUDE.md"];
    for (const d of ["src", "scripts", "docs"]) {
      for (const f of readdirSync(join(REPO, d), { recursive: true }) as string[]) {
        if (/\.(ts|md|sh)$/.test(f) && !f.endsWith("pipeline-markers-changelog.md")) files.push(join(d, f));
      }
    }
    const hits: string[] = [];
    for (const f of files) {
      if (!existsSync(join(REPO, f))) continue;
      // Whitespace collapsed: a markdown paragraph may wrap the phrase, and a
      // `…` + `…` concatenation is joined (fix round 2: the refusal text said
      // "add --rebuild" across one).
      const text = readFileSync(join(REPO, f), "utf8")
        .replace(/`\s*\+\s*`/g, "")
        .replace(/\s+/g, " ");
      if (/ARGS="--force --rebuild|\badd `?--rebuild\b/.test(text)) hits.push(f);
    }
    expect(files.length).toBeGreaterThan(50);
    expect(hits).toEqual([]);
  });
});
