// scripts/reap-sessions.sh — THE SHELL REAPER, tested against the real script.
//
// This file exists because of an asymmetry: `src/reaper.ts` is the algorithm the
// DASHBOARD host runs, and it had a test file from the start — while this script
// is what the mac pro actually runs under launchd, is the only reaper on that
// machine, and had none. Every rule below is duplicated between the two
// implementations by necessity (one host has a server process, the other does
// not), and duplication with tests on only one side is how the two drift.
//
// Everything is driven through the real script with a stubbed `PATH`: the script
// calls `ps`, `pgrep`, `sysctl` and `hostname` bare precisely so this seam
// exists. The registry is a scratch dir and the dashboard is a one-shot Bun
// server, so nothing here touches the machine's own state.

import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "scripts", "reap-sessions.sh");

const BOOT_SEC = 1783110258;
const LSTART = "Fri Jul  3 22:26:02 2026";
/** ...as the registry records it: whitespace-collapsed. */
const LSTART_COLLAPSED = "Fri Jul 3 22:26:02 2026";

interface Stubs {
  /** pids the fake `ps` calls live claudes, with the shared start time. */
  alive?: number[];
  /** Exit status the fake `ps` uses instead of reporting anything. */
  psStatus?: number;
  /** Exit status of the fake `pgrep`: 0 = claude running, 1 = none, else broken. */
  pgrepStatus?: number;
  /** A bash line the fake `ps` runs first: something landing mid-judgement. */
  psSideEffect?: string;
}

/**
 * A bin dir the script will find before the real one.
 *
 * The `ps` stub takes the same batched form the script now uses — one call with
 * a comma list — and prints one line per pid it knows about, which is exactly
 * what the real `ps -p` does.
 */
function fakeBin(stubs: Stubs): string {
  const bin = mkdtempSync(join(tmpdir(), "cu-reapbin-"));
  const alive = stubs.alive ?? [];
  const psStatus = stubs.psStatus ?? 0;
  writeFileSync(
    join(bin, "ps"),
    `#!/bin/bash
echo "$*" >>"${bin}/ps.calls"
${stubs.psSideEffect ?? ""}
${psStatus !== 0 ? `exit ${psStatus}` : ""}
for p in ${alive.length ? alive.join(" ") : '""'}; do
  [ -n "$p" ] || continue
  case ",$*," in
    *"$p"*) echo "$p ${LSTART}     claude" ;;
  esac
done
exit 0
`,
  );
  writeFileSync(
    join(bin, "pgrep"),
    `#!/bin/bash\necho "$*" >>"${bin}/pgrep.calls"\nexit ${stubs.pgrepStatus ?? 1}\n`,
  );
  writeFileSync(
    join(bin, "sysctl"),
    `#!/bin/bash\necho "{ sec = ${BOOT_SEC}, usec = 673437 } Fri Jul  3 22:24:18 2026"\n`,
  );
  writeFileSync(join(bin, "hostname"), `#!/bin/bash\necho test-box\n`);
  for (const n of ["ps", "pgrep", "sysctl", "hostname"]) chmodSync(join(bin, n), 0o755);
  return bin;
}

interface Recorded {
  reaped: string[];
  reports: Record<string, unknown>[];
  /** The stub bin dir this pass ran with — its `*.calls` files are assertions. */
  bin: string;
}

/**
 * Run one pass against a scratch dashboard, and report what it POSTed.
 *
 * `eventResponse` is the dashboard's answer to a `Reaped`, which is the whole
 * point of several cases below: every one of them is a 200, and only some of
 * them mean the session was actually tombstoned.
 */
async function pass(
  regDir: string,
  stubs: Stubs = {},
  eventResponse: Record<string, unknown> = {
    ok: true,
    host: "test-box",
    outcome: "accepted",
    transition: "applied",
  },
  extraEnv: Record<string, string> = {},
  /** Runs while the dashboard holds a `Reaped`, before it answers. */
  onReap: (sessionId: string) => void = () => {},
): Promise<Recorded> {
  const bin = fakeBin(stubs);
  const got: Recorded = { reaped: [], reports: [], bin };
  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = (await req.json()) as Record<string, unknown>;
      if (new URL(req.url).pathname === "/api/event") {
        got.reaped.push(String(body.sessionId));
        onReap(String(body.sessionId));
        return Response.json(eventResponse);
      }
      got.reports.push(body);
      return Response.json({ ok: true });
    },
  });
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const proc = Bun.spawn({
      cmd: ["/bin/bash", SCRIPT],
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        HOME: regDir,
        CLAUDE_USAGE_EVENT_URL: `${base}/api/event`,
        CLAUDE_USAGE_REAPER_URL: `${base}/api/reaper`,
        CLAUDE_USAGE_REGISTRY_DIR: regDir,
        ...extraEnv,
      },
    });
    // The script's own contract: it fails quietly and exits 0, always.
    expect(await proc.exited).toBe(0);
    return got;
  } finally {
    srv.stop(true);
  }
}

function registry(entries: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), "cu-shellreg-"));
  for (const [sid, body] of Object.entries(entries)) writeFileSync(join(d, sid), body);
  return d;
}

const entry = (pid: number, over: { start?: string | null; boot?: number } = {}) =>
  [
    `pid=${pid}`,
    `start=${over.start === undefined ? LSTART_COLLAPSED : (over.start ?? "")}`,
    `boot=${over.boot ?? BOOT_SEC}`,
  ].join("\n") + "\n";

describe("reap-sessions.sh judges the registry", () => {
  test("a dead pid is reaped and its entry deleted; a live one is left alone", async () => {
    const d = registry({ "dead-one": entry(1), "live-one": entry(2) });
    const got = await pass(d, { alive: [2] });
    expect(got.reaped).toEqual(["dead-one"]);
    expect(readdirSync(d)).toEqual(["live-one"]);
    expect(got.reports[0]).toMatchObject({ host: "test-box", examined: 2, reaped: 1 });
  });

  test("PID REUSE: a live pid with a different start time is not the same session", async () => {
    // The fake `ps` reports one fixed start time, so an entry recording a
    // different one is the pid-reuse case: same number, different process.
    const d = registry({ "reused": entry(2, { start: "Sat Jul 5 09:00:00 2026" }) });
    const got = await pass(d, { alive: [2], pgrepStatus: 1 });
    expect(got.reaped).toEqual(["reused"]);
  });

  test("ONE `ps` for the whole pass, not one per entry", async () => {
    // It was one fork per registry entry, every 60 s, on a machine whose only
    // job is to ask which of these pids exist. `ps -p` takes a comma list.
    const d = registry({ a: entry(1), b: entry(2), c: entry(3), e: entry(4) });
    const got = await pass(d, { alive: [1, 2, 3, 4] });
    const calls = (await Bun.file(join(got.bin, "ps.calls")).text()).trim().split("\n");
    expect(calls.length).toBe(1);
    expect(calls[0]).toContain("1,2,3,4");
    expect(got.reaped).toEqual([]);
  });

  test("a reap does NOT delete an entry a --resume rewrote in the same mtime second", async () => {
    // `stat -f %m` is whole seconds, so an mtime-only re-check reads a rewrite
    // inside the same second as "unchanged" and deletes a live registration.
    // Same case as src/reaper.ts's test of the same shape.
    const d = registry({ "dead-one": entry(1) });
    const p = join(d, "dead-one");
    const tick = Math.floor(Date.now() / 1000) - 5;
    utimesSync(p, tick, tick);
    const got = await pass(d, { alive: [777] }, undefined, {}, () => {
      writeFileSync(p, entry(777));
      utimesSync(p, tick, tick);
    });
    expect(got.reaped).toEqual(["dead-one"]);
    expect(readdirSync(d)).toEqual(["dead-one"]);
    expect(readFileSync(p, "utf8")).toContain("pid=777");
  });

  test("a reap does NOT delete an entry a --resume rewrote before the POST", async () => {
    // The rewrite lands while the pass is still judging (here, inside `ps`), so
    // it predates any stat taken around the POST. Only a comparison with what
    // pass 1 read can tell.
    const d = registry({ "dead-one": entry(1) });
    const p = join(d, "dead-one");
    const staged = join(mkdtempSync(join(tmpdir(), "cu-staged-")), "entry");
    writeFileSync(staged, entry(777));
    const got = await pass(d, { alive: [777], psSideEffect: `cp "${staged}" "${p}"` });
    expect(got.reaped).toEqual(["dead-one"]);
    expect(readdirSync(d)).toEqual(["dead-one"]);
    expect(readFileSync(p, "utf8")).toContain("pid=777");
  });

  test("a rewrite before the POST that keeps the pid but changes start or boot is kept", async () => {
    // pid reuse, and the same pid across a reboot: the pid alone is not the
    // process the pass judged.
    for (const body of [entry(1, { start: "Sat Jul 5 09:00:00 2026" }), entry(1, { boot: BOOT_SEC + 60 })]) {
      const d = registry({ "dead-one": entry(1) });
      const p = join(d, "dead-one");
      const staged = join(mkdtempSync(join(tmpdir(), "cu-staged-")), "entry");
      writeFileSync(staged, body);
      await pass(d, { psSideEffect: `cp "${staged}" "${p}"` });
      expect(readFileSync(p, "utf8")).toBe(body);
    }
  });

  test("a reap does NOT delete an entry touched during the POST", async () => {
    // A same-body touch (the hook's cached path) means a hook fired: the mtime
    // is the only thing that changed, and it is enough to keep the entry.
    const d = registry({ "dead-one": entry(1) });
    const p = join(d, "dead-one");
    const tick = Math.floor(Date.now() / 1000) - 5;
    utimesSync(p, tick, tick);
    const got = await pass(d, {}, undefined, {}, () => utimesSync(p, tick + 2, tick + 2));
    expect(got.reaped).toEqual(["dead-one"]);
    expect(readdirSync(d)).toEqual(["dead-one"]);
  });
});

describe("reap-sessions.sh and the safety valve", () => {
  test("REFUSED: a majority dead while claude is still running reaps nothing", async () => {
    const d = registry({ a: entry(1), b: entry(2), c: entry(3) });
    // pgrep exits 0 — a claude IS running, so nothing exempts the mass reap.
    const got = await pass(d, { alive: [1], pgrepStatus: 0 });
    expect(got.reaped).toEqual([]);
    expect(readdirSync(d).sort()).toEqual(["a", "b", "c"]);
    expect(got.reports[0]).toMatchObject({ refused: true, reaped: 0, exemption: null });
  });

  test("PARITY: one process's session ids count once — the mini, 2026-08-05", async () => {
    // The shell copy is the ONLY reaper on a push-only host, so the pid-counting
    // fix in src/reaper.ts's planReap is worthless here unless it is made twice.
    // Same scenario as the TypeScript test of the same name: `/clear` gave pid
    // 6966 three session ids, so its ordinary exit was scored 75% dead and
    // refused, and the corpses then re-refused every later pass. By process it
    // is 1 dead of 2.
    const d = registry({
      "928ccc97": entry(6966),
      "d797c1ce": entry(6966),
      "14ba3141": entry(6966),
      "4a85f365": entry(3286),
    });
    const got = await pass(d, { alive: [3286], pgrepStatus: 0 });
    expect(got.reaped.sort()).toEqual(["14ba3141", "928ccc97", "d797c1ce"]);
    expect(got.reports[0]).toMatchObject({ refused: false, reaped: 3 });
    expect(readdirSync(d)).toEqual(["4a85f365"]);
  });

  test("PARITY: the same count of entries on DISTINCT pids is still refused", async () => {
    // The other half of the pair — the threshold did not move, only the unit.
    const d = registry({ a: entry(6966), b: entry(6967), c: entry(6968), e: entry(3286) });
    const got = await pass(d, { alive: [3286], pgrepStatus: 0 });
    expect(got.reaped).toEqual([]);
    expect(got.reports[0]).toMatchObject({ refused: true, reaped: 0 });
  });

  test("PARITY: a RECYCLED pid with a live entry is not counted dead", async () => {
    // `ps` reports one fixed start time, so the entry recording a different one
    // is the dead predecessor of the pid and the other is its live occupant.
    // Counting pid 2 as dead would score 1/1 and refuse forever.
    const d = registry({
      old: entry(2, { start: "Sat Jul 5 09:00:00 2026" }),
      now: entry(2),
    });
    const got = await pass(d, { alive: [2], pgrepStatus: 0 });
    expect(got.reaped).toEqual(["old"]);
    expect(got.reports[0]).toMatchObject({ refused: false });
  });

  test("EXEMPT: pgrep exit 1 — it RAN and matched nothing — lets an all-dead pass through", async () => {
    const d = registry({ a: entry(1), b: entry(2) });
    const got = await pass(d, { alive: [], pgrepStatus: 1 });
    expect(got.reaped.sort()).toEqual(["a", "b"]);
    expect(got.reports[0]).toMatchObject({ refused: false, exemption: "no-claude" });
  });

  test("FAIL CLOSED: a pgrep that could not RUN (127) exempts nothing", async () => {
    // The bug this replaces: `if ! pgrep …` treats every non-zero status as "no
    // claude on this host", so a PATH without pgrep unlocked the exact wipe the
    // valve exists to block.
    const d = registry({ a: entry(1), b: entry(2) });
    const got = await pass(d, { alive: [], pgrepStatus: 127 });
    expect(got.reaped).toEqual([]);
    expect(got.reports[0]).toMatchObject({ refused: true, exemption: null });
  });

  test("FAIL CLOSED: a `ps` that could not RUN reaps nothing and says so", async () => {
    const d = registry({ a: entry(1), b: entry(2) });
    const got = await pass(d, { psStatus: 2, pgrepStatus: 1 });
    expect(got.reaped).toEqual([]);
    expect(readdirSync(d).sort()).toEqual(["a", "b"]);
    // `unknown` is what tells "saw nothing" apart from "found nothing".
    expect(got.reports[0]).toMatchObject({ examined: 2, reaped: 0, unknown: 2 });
  });

  test("THE REBOOT COHORT is scoped: it reaps, the current-boot majority does not", async () => {
    // One leftover pre-reboot entry used to exempt the WHOLE pass, so a machine
    // rebooted this morning spent the rest of the day with no valve at all.
    const d = registry({
      old1: entry(11, { boot: BOOT_SEC - 90_000 }),
      old2: entry(12, { boot: BOOT_SEC - 90_000 }),
      a: entry(1),
      b: entry(2),
    });
    // Both current-boot entries are dead and a claude IS running.
    const got = await pass(d, { alive: [], pgrepStatus: 0 });
    expect(got.reaped.sort()).toEqual(["old1", "old2"]);
    expect(readdirSync(d).sort()).toEqual(["a", "b"]);
    expect(got.reports[0]).toMatchObject({ refused: true, reaped: 2 });
  });

  test("BOOT DRIFT: a stale boot verdict yields to a pid that proves otherwise", async () => {
    // `kern.boottime` is derived and can move across sleep/wake by more than the
    // tolerance — and a stale-boot verdict reaps unconditionally. A live claude
    // carrying the recorded start time cannot predate the boot it supposedly
    // predates.
    const d = registry({ survivor: entry(2, { boot: BOOT_SEC - 90_000 }) });
    const got = await pass(d, { alive: [2], pgrepStatus: 0 });
    expect(got.reaped).toEqual([]);
    expect(readdirSync(d)).toEqual(["survivor"]);
  });
});

describe("reap-sessions.sh and the dashboard's answer", () => {
  test("a `stale` transition KEEPS the entry — 200 is not a tombstone", async () => {
    // Demonstrated end to end, because this is the one that silently lost a
    // session: `transition: "stale"` means a later event outranked the reap, so
    // nothing was tombstoned — and deleting the entry threw away the only thing
    // that could ever notice this session again.
    const d = registry({ ghost: entry(1) });
    const got = await pass(d, { alive: [], pgrepStatus: 1 }, {
      ok: true,
      host: "test-box",
      outcome: "accepted",
      transition: "stale",
    });
    expect(got.reaped).toEqual(["ghost"]);
    expect(readdirSync(d)).toEqual(["ghost"]);
    expect(got.reports[0]).toMatchObject({ reaped: 0 });
  });

  test("a `refused` outcome KEEPS the entry too", async () => {
    const d = registry({ ghost: entry(1) });
    const got = await pass(d, { alive: [], pgrepStatus: 1 }, { ok: true, outcome: "refused" });
    expect(readdirSync(d)).toEqual(["ghost"]);
    expect(got.reports[0]).toMatchObject({ reaped: 0 });
  });

  test("an `unknown` session DROPS the entry — there is nothing left to tell", async () => {
    const d = registry({ ghost: entry(1) });
    const got = await pass(d, { alive: [], pgrepStatus: 1 }, {
      ok: true,
      host: null,
      outcome: "unknown",
    });
    expect(readdirSync(d)).toEqual([]);
    expect(got.reports[0]).toMatchObject({ reaped: 1 });
  });

  test("an already-`tombstoned` record also drops the entry", async () => {
    const d = registry({ ghost: entry(1) });
    await pass(d, { alive: [], pgrepStatus: 1 }, {
      ok: true,
      outcome: "accepted",
      transition: "tombstoned",
    });
    expect(readdirSync(d)).toEqual([]);
  });
});

describe("reap-sessions.sh hygiene", () => {
  test("a MISSING registry dir still POSTs the examined=0 report", async () => {
    // It used to `exit 0` before the report, so a host where the hooks were
    // never pasted looked EXACTLY like a host whose launchd job had been dead
    // for a week — which is the one distinction the report exists to make.
    const d = join(tmpdir(), `cu-absent-${Date.now()}`);
    const got = await pass(d);
    expect(got.reaped).toEqual([]);
    expect(got.reports[0]).toMatchObject({ host: "test-box", examined: 0, reaped: 0 });
  });

  test("temp files and off-charset names are never sent, and over-long ids are refused", async () => {
    const d = registry({
      good: entry(1),
      ".good.4242": entry(1),
      [`${"x".repeat(200)}`]: entry(1),
    });
    writeFileSync(join(d, "not a session id"), entry(1));
    const got = await pass(d, { alive: [], pgrepStatus: 1 });
    expect(got.reaped).toEqual(["good"]);
    expect(got.reports[0]).toMatchObject({ examined: 1 });
  });

  test("the entry cap bounds the probe set and reports what it skipped", async () => {
    // `~/.local/state` is ours, so this is not an adversarial bound — it is the
    // promise that a runaway writer cannot turn a 60 s timer into an unbounded
    // sweep. The count is reported so a capped pass is never silent.
    const bodies: Record<string, string> = {};
    for (let i = 0; i < 6; i++) bodies[`s${i}`] = entry(1);
    const d = registry(bodies);
    const got = await pass(d, { alive: [1], pgrepStatus: 1 }, undefined, {
      CLAUDE_USAGE_REGISTRY_MAX_ENTRIES: "2",
    });
    expect(got.reports[0]).toMatchObject({ examined: 2, skipped: 4 });
    // The age sweep is NOT capped: it runs over the whole directory before any
    // of this, so nothing past the cap becomes immortal.
    expect(readdirSync(d).length).toBe(6);
  });

  test("a pid outside the host's range is a malformed entry, not a batch poisoner", async () => {
    // `ps -p` rejects the whole invocation for a number above the host maximum,
    // with the same exit status it uses for "none of these exist" — so one
    // garbage entry would otherwise make every session on the host look dead.
    const d = registry({ garbage: entry(999999), live: entry(2) });
    const got = await pass(d, { alive: [2], pgrepStatus: 0 });
    expect(got.reaped).toEqual([]);
    expect(got.reports[0]).toMatchObject({ examined: 1 });
    const calls = await Bun.file(join(got.bin, "ps.calls")).text();
    expect(calls).not.toContain("999999");
  });

  test("a hostile hostname never reaches the JSON body", async () => {
    // `HOST` is interpolated into two JSON payloads, so a quote in it would
    // produce a malformed body (a silently dropped report) and a newline would
    // forge a log line at the far end.
    const bin = fakeBin({ alive: [], pgrepStatus: 1 });
    writeFileSync(join(bin, "hostname"), `#!/bin/bash\necho 'evil","x":"y'\n`);
    chmodSync(join(bin, "hostname"), 0o755);
    const d = registry({ ghost: entry(1) });
    const reports: Record<string, unknown>[] = [];
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const body = (await req.json()) as Record<string, unknown>;
        reports.push(body);
        return Response.json({ ok: true, outcome: "unknown" });
      },
    });
    try {
      const proc = Bun.spawn({
        cmd: ["/bin/bash", SCRIPT],
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          HOME: d,
          CLAUDE_USAGE_EVENT_URL: `http://127.0.0.1:${srv.port}/api/event`,
          CLAUDE_USAGE_REAPER_URL: `http://127.0.0.1:${srv.port}/api/reaper`,
          CLAUDE_USAGE_REGISTRY_DIR: d,
        },
      });
      expect(await proc.exited).toBe(0);
    } finally {
      srv.stop(true);
    }
    expect(reports.length).toBeGreaterThan(0);
    for (const r of reports) expect(r.host).toBe("unknown");
  });
});
