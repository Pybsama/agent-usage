// scripts/capture-ratelimits.sh — the ONLY source of the limit gauges.
//
// The 5-hour and 7-day percentages exist nowhere in the transcripts: they
// arrive once per status-line render, in a blob this script is handed on stdin,
// and what it leaves in data/ratelimits/<host>.json is the entire input to the
// dashboard's limit gauges. Every interesting behaviour here is a REFUSAL — a
// frozen blob, a regressing blob — so a test that only drove the happy path
// would be testing the least of it.
//
// HERMETIC BY CONSTRUCTION. This script writes to `$CLAUDE_USAGE_RATELIMITS_DIR`
// and its default is `<repo>/data/ratelimits`, which on the dashboard host is
// the LIVE directory the running server reads. `run()` below always points it at
// a fresh mkdtemp, so no test can reach it. (It makes no network calls at all,
// which is the one hygiene hazard this script does not have.)

import { afterAll, describe, expect, test } from "bun:test";
import {
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { cleanupTempDirs, HOST, tempDir } from "./capture-env.ts";

const SCRIPT = join(import.meta.dir, "..", "scripts", "capture-ratelimits.sh");

const nowSec = () => Math.floor(Date.now() / 1000);

/** A throwaway snapshot dir, deleted with the rest in `afterAll`. */
const freshSnapshotDir = () => tempDir("cu-rl-");

afterAll(cleanupTempDirs);

/**
 * Run the script over a throwaway snapshot dir and return it alongside the
 * exit status. The dir is ALWAYS overridden — see the header.
 */
async function run(
  stdin: string,
  env: Record<string, string> = {},
  dir = freshSnapshotDir(),
): Promise<{ code: number; stdout: string; stderr: string; dir: string }> {
  const proc = Bun.spawn({
    cmd: ["/bin/bash", SCRIPT],
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      CLAUDE_USAGE_RATELIMITS_DIR: dir,
      ...env,
    },
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code: await proc.exited, stdout, stderr, dir };
}

/** The snapshot the script wrote, or null if it wrote nothing. */
function snapshot(dir: string): Record<string, unknown> | null {
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  if (files.length === 0) return null;
  expect(files).toEqual([`${HOST}.json`]);
  return JSON.parse(readFileSync(join(dir, files[0]!), "utf8"));
}

/** A status-line blob whose windows are live (reset in the future). */
function liveBlob(over: Record<string, unknown> = {}) {
  const t = nowSec();
  return JSON.stringify({
    model: { id: "claude-opus-5", display_name: "Opus 5" },
    rate_limits: {
      five_hour: { used_percentage: 42, resets_at: t + 3600 },
      seven_day: { used_percentage: 17, resets_at: t + 86400 },
    },
    ...over,
  });
}

describe("capture-ratelimits.sh writes the snapshot", () => {
  test("a live blob lands as <host>.json with the fields the server reads", async () => {
    const r = await run(liveBlob());
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    const snap = snapshot(r.dir)!;
    expect(snap).not.toBeNull();
    expect(snap.host).toBe(HOST);
    expect(typeof snap.ts).toBe("number");
    expect(snap.model_id).toBe("claude-opus-5");
    expect(snap.model_display).toBe("Opus 5");
    // Both windows are hoisted to the top level AND kept whole under
    // `rate_limits`: the server reads the former, the latter is the raw record.
    expect((snap.five_hour as Record<string, unknown>).used_percentage).toBe(42);
    expect((snap.seven_day as Record<string, unknown>).used_percentage).toBe(17);
    expect(snap.rate_limits).not.toBeNull();
  });

  test("a seven_day-only blob is still accepted", async () => {
    // API plans differ, and the freshness check reads `five_hour // seven_day`
    // precisely so a payload carrying only the weekly window is not thrown away.
    const t = nowSec();
    const r = await run(
      JSON.stringify({ rate_limits: { seven_day: { used_percentage: 3, resets_at: t + 86400 } } }),
    );
    const snap = snapshot(r.dir)!;
    expect(snap).not.toBeNull();
    expect(snap.five_hour).toBeNull();
    expect((snap.seven_day as Record<string, unknown>).used_percentage).toBe(3);
  });
});

describe("...and refuses to write when the blob cannot be trusted", () => {
  test("NO rate_limits at all (API-key auth) writes nothing", async () => {
    const r = await run(JSON.stringify({ model: { id: "claude-opus-5" } }));
    expect(r.code).toBe(0);
    expect(readdirSync(r.dir)).toEqual([]);
  });

  test("a FROZEN blob — a window that reset long ago — writes nothing", async () => {
    // Claude Code re-renders an IDLE session's status line with the rate_limits
    // from that session's last API turn, so a days-old blob can arrive right
    // now. Writing it would clobber a live session's snapshot and make the gauge
    // flap, because there is only one file per host.
    const t = nowSec();
    const r = await run(
      JSON.stringify({
        rate_limits: {
          five_hour: { used_percentage: 99, resets_at: t - 7200 },
          seven_day: { used_percentage: 99, resets_at: t - 7200 },
        },
      }),
    );
    expect(r.code).toBe(0);
    expect(readdirSync(r.dir)).toEqual([]);
  });

  test("...but the 15-minute grace keeps a just-reset window", async () => {
    // The boundary matters: a window that reset 60 seconds ago is the normal
    // state of a live session, not a frozen blob.
    const t = nowSec();
    const r = await run(
      JSON.stringify({ rate_limits: { five_hour: { used_percentage: 1, resets_at: t - 60 } } }),
    );
    expect(snapshot(r.dir)).not.toBeNull();
  });

  test("a REGRESSING blob does not overwrite a fresher snapshot", async () => {
    // The other half of the frozen problem, and the one the reset check cannot
    // see: an idle re-render can carry rate_limits from earlier in the CURRENT
    // window, so `resets_at` is still in the future but the percentages are
    // stale. Percentages are monotonic within a window, so a lower tuple is
    // older — and writing it would wipe an active session's real numbers.
    const t = nowSec();
    const dir = freshSnapshotDir();
    await run(
      JSON.stringify({
        rate_limits: {
          five_hour: { used_percentage: 80, resets_at: t + 3600 },
          seven_day: { used_percentage: 50, resets_at: t + 86400 },
        },
      }),
      {},
      dir,
    );
    expect((snapshot(dir)!.five_hour as Record<string, unknown>).used_percentage).toBe(80);

    await run(
      JSON.stringify({
        rate_limits: {
          five_hour: { used_percentage: 20, resets_at: t + 3600 },
          seven_day: { used_percentage: 50, resets_at: t + 86400 },
        },
      }),
      {},
      dir,
    );
    expect((snapshot(dir)!.five_hour as Record<string, unknown>).used_percentage).toBe(80);

    // ...and an ADVANCING one goes straight through.
    await run(
      JSON.stringify({
        rate_limits: {
          five_hour: { used_percentage: 91, resets_at: t + 3600 },
          seven_day: { used_percentage: 50, resets_at: t + 86400 },
        },
      }),
      {},
      dir,
    );
    expect((snapshot(dir)!.five_hour as Record<string, unknown>).used_percentage).toBe(91);
  });

  test("a STALE-BY-TS existing file is overwritten even by a lower tuple", async () => {
    // The escape hatch on the regression guard: if the account's limit is
    // recalculated downward (a plan change), every subsequent live write is a
    // "regression" and the snapshot would freeze forever. An existing `ts` older
    // than 30 minutes means nothing fresher is coming, so the guard stands down.
    const t = nowSec();
    const dir = freshSnapshotDir();
    writeFileSync(
      join(dir, `${HOST}.json`),
      JSON.stringify({
        ts: t - 3600,
        host: HOST,
        five_hour: { used_percentage: 80, resets_at: t + 3600 },
        seven_day: { used_percentage: 50, resets_at: t + 86400 },
      }),
    );
    await run(
      JSON.stringify({
        rate_limits: {
          five_hour: { used_percentage: 5, resets_at: t + 3600 },
          seven_day: { used_percentage: 2, resets_at: t + 86400 },
        },
      }),
      {},
      dir,
    );
    expect((snapshot(dir)!.five_hour as Record<string, unknown>).used_percentage).toBe(5);
  });

  test("a blob with NO five_hour carries the file's five_hour as five_hour_last beside a non-regressing weekly", async () => {
    // Measured 2026-09-06: an idle mini session re-rendered its status line
    // after its 5-hour window rolled, carrying `seven_day` 49 % and no
    // `five_hour`. The file was >30 min old, so the stale-by-ts hatch let the
    // equal tuple through with `five_hour: null` — and the server's
    // reset-provenance filter, which can only read a five-hour window, then
    // dropped the mini's 49 % for macpro's proven, day-old 30 %. The last real
    // five_hour is carried under its own key: proof for that filter, and not a
    // five_hour, so the selector's currentness step and the stale rule never
    // see an expired window they would demote.
    const t = nowSec();
    const dir = freshSnapshotDir();
    const last = { used_percentage: 16, resets_at: t - 1200 };
    const seed = () =>
      writeFileSync(
        join(dir, `${HOST}.json`),
        JSON.stringify({
          ts: t - 3600,
          host: HOST,
          five_hour: last,
          seven_day: { used_percentage: 49, resets_at: t + 86400 },
        }),
      );
    const weekly = (used_percentage: number, resets_at = t + 86400) =>
      JSON.stringify({ rate_limits: { seven_day: { used_percentage, resets_at } } });
    seed();
    // Same weekly reading, no five_hour: written (fresh ts), five_hour moved.
    await run(weekly(49), {}, dir);
    expect(snapshot(dir)!.five_hour).toBeNull();
    expect(snapshot(dir)!.five_hour_last).toEqual(last);
    expect(snapshot(dir)!.ts as number).toBeGreaterThanOrEqual(t);
    // The next identical re-render carries it on from five_hour_last — and is
    // written again, so ts stays fresh across an idle stretch.
    writeFileSync(
      join(dir, `${HOST}.json`),
      JSON.stringify({ ...snapshot(dir), ts: t - 3600 }),
    );
    await run(weekly(49), {}, dir);
    expect(snapshot(dir)!.five_hour_last).toEqual(last);
    expect(snapshot(dir)!.ts as number).toBeGreaterThanOrEqual(t);
    // A HIGHER weekly reading, still no five_hour: the limit is account-wide,
    // so another machine's spend moves this number without this host making
    // a turn — carried here too, or one macpro tick would re-open the incident.
    await run(weekly(50), {}, dir);
    expect((snapshot(dir)!.seven_day as Record<string, unknown>).used_percentage).toBe(50);
    expect(snapshot(dir)!.five_hour_last).toEqual(last);
    // A blob WITH its own five_hour: written as it came, nothing carried.
    await run(
      JSON.stringify({
        rate_limits: {
          five_hour: { used_percentage: 3, resets_at: t + 3600 },
          seven_day: { used_percentage: 50, resets_at: t + 86400 },
        },
      }),
      {},
      dir,
    );
    expect(snapshot(dir)!.five_hour).toEqual({ used_percentage: 3, resets_at: t + 3600 });
    expect(snapshot(dir)!.five_hour_last).toBeNull();
    // A LOWER weekly reading past the 30-minute hatch is a possible counter
    // reset (the #190 drop signal) that the old five_hour predates: written
    // plain, so the drop reaches the gauge record unproven.
    seed();
    await run(weekly(42), {}, dir);
    expect((snapshot(dir)!.seven_day as Record<string, unknown>).used_percentage).toBe(42);
    expect(snapshot(dir)!.five_hour).toBeNull();
    expect(snapshot(dir)!.five_hour_last).toBeNull();
    // A NEW weekly window, even at a higher percentage: the old five_hour says
    // nothing about it, so it is not carried either.
    seed();
    await run(weekly(50, t + 86400 + 7 * 86400), {}, dir);
    expect((snapshot(dir)!.seven_day as Record<string, unknown>).used_percentage).toBe(50);
    expect(snapshot(dir)!.five_hour_last).toBeNull();
  });

  test("a LATER five-hour window beats a higher weekly % — the post-reset reading lands", async () => {
    // Measured 2026-10-19: after a mid-window counter reset the live turn
    // reported weekly 3 % in a fresh 5h window, beside a pre-reset 100 % whose
    // 5h window was still running and whose session kept the ts fresh.
    const t = nowSec();
    const dir = freshSnapshotDir();
    writeFileSync(
      join(dir, `${HOST}.json`),
      JSON.stringify({
        ts: t - 60,
        host: HOST,
        five_hour: { used_percentage: 3, resets_at: t + 600 },
        seven_day: { used_percentage: 100, resets_at: t + 86400 },
      }),
    );
    await run(
      JSON.stringify({
        session_id: "live",
        rate_limits: {
          five_hour: { used_percentage: 12, resets_at: t + 4 * 3600 },
          seven_day: { used_percentage: 3, resets_at: t + 86400 },
        },
      }),
      {},
      dir,
    );
    expect((snapshot(dir)!.seven_day as Record<string, unknown>).used_percentage).toBe(3);
    expect(snapshot(dir)!.five_hour_session).toBe("live");
  });

  test("the 2026-10-19 file shape: live window carried, fossils refused, legacy files unchanged", async () => {
    const t = nowSec();
    const dir = freshSnapshotDir();
    const live = { used_percentage: 12, resets_at: t + 4 * 3600 };
    const weekly = (used_percentage: number, resets_at = t + 86400) => ({ used_percentage, resets_at });
    const blob = (session_id: string | undefined, sd: object, fh?: object) =>
      JSON.stringify({ session_id, rate_limits: fh ? { five_hour: fh, seven_day: sd } : { seven_day: sd } });
    const held = {
      ts: t - 3600,
      host: HOST,
      five_hour: null,
      five_hour_last: live,
      five_hour_session: "live",
      seven_day: weekly(3),
    };
    writeFileSync(join(dir, `${HOST}.json`), JSON.stringify(held));
    for (const pct of [90, 64, 62, 58]) await run(blob("idle", weekly(pct)), {}, dir);
    expect(snapshot(dir)).toEqual(held);
    // A NEW weekly window is not this holder's to defend.
    await run(blob("idle", weekly(1, t + 8 * 86400)), {}, dir);
    expect((snapshot(dir)!.seven_day as Record<string, unknown>).used_percentage).toBe(1);
    // A session-less fossil over a stale file goes through on the tuple rule,
    // but claims no holder it cannot prove.
    writeFileSync(join(dir, `${HOST}.json`), JSON.stringify(held));
    await run(blob(undefined, weekly(90)), {}, dir);
    expect((snapshot(dir)!.seven_day as Record<string, unknown>).used_percentage).toBe(90);
    expect(snapshot(dir)!.five_hour_session).toBeNull();
    // A LEGACY file (no holder recorded): a session-bearing five_hour-less
    // blob is judged on the tuple alone, and does not become the holder.
    const legacy = { ...held, five_hour_session: undefined };
    writeFileSync(join(dir, `${HOST}.json`), JSON.stringify(legacy));
    await run(blob("idle", weekly(90)), {}, dir);
    expect((snapshot(dir)!.seven_day as Record<string, unknown>).used_percentage).toBe(90);
    expect(snapshot(dir)!.five_hour_session).toBeNull();
  });

  describe("a five_hour-less blob is dated by its session's last API turn", () => {
    // Ultra has no 5-hour limit, so blobs carry no five_hour and only the
    // holder could write, and macpro's file sat at 72 % through nine hours of
    // active use. A running session also touches its transcript hourly, so
    // mtime dates nothing: the last assistant row does.
    const iso = (sec: number) => new Date(sec * 1000).toISOString();
    const assistant = (sec: number, over: Record<string, unknown> = {}) =>
      JSON.stringify({
        type: "assistant",
        timestamp: iso(sec),
        message: { model: "claude-opus-5-5", content: [] },
        ...over,
      });
    const transcript = (rows: string[]) => {
      const path = join(tempDir("cu-rl-tr-"), "session.jsonl");
      writeFileSync(path, rows.join("\n") + "\n");
      return path;
    };
    const setup = (over: Record<string, unknown> = {}) => {
      const t = nowSec();
      const dir = freshSnapshotDir();
      const held = {
        ts: t - 60,
        host: HOST,
        five_hour: null,
        five_hour_last: { used_percentage: 8, resets_at: t - 3600 },
        five_hour_session: "holder",
        turned_at: t - 100,
        seven_day: { used_percentage: 74, resets_at: t + 86400 },
        ...over,
      };
      writeFileSync(join(dir, `${HOST}.json`), JSON.stringify(held));
      const blob = (session_id: string, used_percentage: number, rows: string[], resets_at = t + 86400) =>
        JSON.stringify({
          session_id,
          transcript_path: transcript(rows),
          rate_limits: { seven_day: { used_percentage, resets_at } },
        });
      return { t, dir, held, blob };
    };
    const pct = (dir: string) => (snapshot(dir)!.seven_day as Record<string, unknown>).used_percentage;

    test("a newer turn writes even when LOWER: a mid-window counter reset lands at once", async () => {
      const { t, dir, blob } = setup();
      await run(blob("live", 3, [assistant(t - 10)]), {}, dir);
      expect(pct(dir)).toBe(3);
      expect(snapshot(dir)!.turned_at).toBe(t - 10);
      expect(snapshot(dir)!.five_hour_last).toBeNull();
    });

    test("an older turn is refused, higher or lower, fresh ts or past the 30-minute override", async () => {
      const { t, dir, held, blob } = setup();
      for (const reading of [90, 58]) {
        await run(blob("idle", reading, [assistant(t - 5000)]), {}, dir);
        expect(snapshot(dir)).toEqual(held);
      }
      const stale = { ...held, ts: t - 3600 };
      writeFileSync(join(dir, `${HOST}.json`), JSON.stringify(stale));
      for (const reading of [90, 58]) {
        await run(blob("idle", reading, [assistant(t - 5000)]), {}, dir);
        expect(snapshot(dir)).toEqual(stale);
      }
    });

    test("a transcript's fresh mtime proves nothing: only the row's timestamp counts", async () => {
      const { t, dir, held, blob } = setup();
      // writeFileSync gave the transcript a current mtime; its last turn is old.
      await run(blob("touched", 90, [assistant(t - 5000)]), {}, dir);
      expect(snapshot(dir)).toEqual(held);
    });

    test("the same turn re-rendered refreshes ts; a newer turn at the same reading carries the window", async () => {
      const { t, dir, held, blob } = setup();
      await run(blob("holder", 74, [assistant(t - 100)]), {}, dir);
      expect(snapshot(dir)!.ts as number).toBeGreaterThanOrEqual(t);
      await run(blob("second", 74, [assistant(t - 5)]), {}, dir);
      expect(snapshot(dir)!.five_hour_last).toEqual(held.five_hour_last);
      expect(snapshot(dir)!.five_hour_session).toBe("second");
      expect(snapshot(dir)!.turned_at).toBe(t - 5);
    });

    test("a file with no clock: a lower turn newer than the file writes, so a reset cannot wedge it", async () => {
      const { t, dir, blob } = setup({ turned_at: undefined });
      await run(blob("live", 60, [assistant(t - 10)]), {}, dir);
      expect(pct(dir)).toBe(60);
      expect(snapshot(dir)!.turned_at).toBe(t - 10);
      expect(snapshot(dir)!.five_hour_last).toBeNull();
    });

    test("a file with no clock: an idle higher reading seeds one without the window's proof, and the next turn heals it", async () => {
      const { t, dir, blob } = setup({ turned_at: undefined });
      await run(blob("idle", 90, [assistant(t - 5000)]), {}, dir);
      expect(pct(dir)).toBe(90);
      expect(snapshot(dir)!.turned_at).toBe(t - 5000);
      expect(snapshot(dir)!.five_hour_last).toBeNull();
      await run(blob("live", 60, [assistant(t - 10)]), {}, dir);
      expect(pct(dir)).toBe(60);
    });

    test("a written undated blob over no clock starts none; a dated one over a clock keeps the newest", async () => {
      const { t, dir, blob } = setup();
      await run(blob("second", 75, [assistant(t - 5)]), {}, dir);
      expect(snapshot(dir)!.turned_at).toBe(t - 5);
      const bare = setup({ turned_at: undefined, five_hour_session: null, five_hour_last: null });
      await run(
        JSON.stringify({
          session_id: "x",
          rate_limits: { seven_day: { used_percentage: 80, resets_at: bare.t + 86400 } },
        }),
        {},
        bare.dir,
      );
      expect(pct(bare.dir)).toBe(80);
      expect(snapshot(bare.dir)!.turned_at).toBeNull();
    });

    test("a turn exactly at the window's end inherits it; a session-less blob keeps it too", async () => {
      const edge = setup({ turned_at: undefined });
      const end = (edge.held.five_hour_last as { resets_at: number }).resets_at;
      await run(edge.blob("x", 75, [assistant(end)]), {}, edge.dir);
      expect(snapshot(edge.dir)!.five_hour_last).toEqual(edge.held.five_hour_last);
      const noSession = setup({ turned_at: undefined });
      writeFileSync(join(noSession.dir, `${HOST}.json`), JSON.stringify({ ...noSession.held, ts: noSession.t - 3600 }));
      await run(
        JSON.stringify({ rate_limits: { seven_day: { used_percentage: 80, resets_at: noSession.t + 86400 } } }),
        {},
        noSession.dir,
      );
      expect(snapshot(noSession.dir)!.five_hour_last).toEqual(noSession.held.five_hour_last);
    });

    test("synthetic, API-error and sidechain rows are not turns, so the older real row dates the blob", async () => {
      const { t, dir, held, blob } = setup();
      const old = assistant(t - 5000);
      for (const row of [
        assistant(t - 5, { message: { model: "<synthetic>", content: [] } }),
        assistant(t - 5, { isApiErrorMessage: true }),
        assistant(t - 5, { isSidechain: true }),
      ]) {
        await run(blob("idle", 90, [old, row]), {}, dir);
        expect(snapshot(dir)).toEqual(held);
      }
    });

    test("the turn is found behind more trailing bytes than the first read covers", async () => {
      const { t, dir, blob } = setup();
      const filler = JSON.stringify({ type: "attachment", body: "x".repeat(200_000) });
      await run(blob("live", 80, [assistant(t - 10), filler]), {}, dir);
      expect(pct(dir)).toBe(80);
    });

    test("the clock reads the NEWEST real row, past trailing non-turns", async () => {
      const { t, dir, blob } = setup();
      const synthetic = assistant(t - 5, { message: { model: "<synthetic>" } });
      await run(blob("live", 75, [assistant(t - 50), assistant(t - 10), synthetic]), {}, dir);
      expect(snapshot(dir)!.turned_at).toBe(t - 10);
    });

    test("a lower reading at the clock's own second writes: a reset can arrive with no new row", async () => {
      const { t, dir, blob } = setup();
      await run(blob("holder", 3, [assistant(t - 100)]), {}, dir);
      expect(pct(dir)).toBe(3);
    });

    test("a running window passes to a newer turn over a clock, and to its holder with none", async () => {
      const running = { used_percentage: 8, resets_at: nowSec() + 3600 };
      const clocked = setup({ five_hour_last: running });
      await run(clocked.blob("second", 75, [assistant(clocked.t - 5)]), {}, clocked.dir);
      expect(snapshot(clocked.dir)!.five_hour_last).toEqual(running);
      const own = setup({ five_hour_last: running, turned_at: undefined });
      await run(own.blob("holder", 75, [assistant(own.t - 5)]), {}, own.dir);
      expect(snapshot(own.dir)!.five_hour_last).toEqual(running);
      // No clock and another session: its turn inside the window proves nothing.
      const other = setup({ five_hour_last: running, turned_at: undefined });
      await run(other.blob("other", 75, [assistant(other.t - 5)]), {}, other.dir);
      expect(snapshot(other.dir)!.five_hour_last).toBeNull();
    });

    test("a real five_hour goes through the tuple rule and cannot move the clock back", async () => {
      const { t, dir } = setup();
      await run(
        JSON.stringify({
          session_id: "windowed",
          transcript_path: transcript([assistant(t - 9000)]),
          rate_limits: {
            five_hour: { used_percentage: 4, resets_at: t + 3600 },
            seven_day: { used_percentage: 80, resets_at: t + 86400 },
          },
        }),
        {},
        dir,
      );
      expect(pct(dir)).toBe(80);
      expect(snapshot(dir)!.turned_at).toBe(t - 100);
    });

    test("a new weekly window restarts the clock, and a real five_hour records one", async () => {
      const { t, dir, blob } = setup();
      await run(blob("idle", 1, [assistant(t - 5000)], t + 8 * 86400), {}, dir);
      expect(pct(dir)).toBe(1);
      expect(snapshot(dir)!.turned_at).toBe(t - 5000);
      await run(
        JSON.stringify({
          session_id: "live",
          transcript_path: transcript([assistant(t - 2)]),
          rate_limits: {
            five_hour: { used_percentage: 4, resets_at: t + 3600 },
            seven_day: { used_percentage: 2, resets_at: t + 8 * 86400 },
          },
        }),
        {},
        dir,
      );
      expect(snapshot(dir)!.turned_at).toBe(t - 2);
    });
  });

  test("a CORRUPT existing file is replaced by a live blob", async () => {
    // The carry reads the existing file; a file it cannot parse must not wedge
    // the host (jq aborting on a bad --argjson would exit 2 and write nothing).
    const t = nowSec();
    const dir = freshSnapshotDir();
    writeFileSync(join(dir, `${HOST}.json`), "not json");
    const r = await run(
      JSON.stringify({ rate_limits: { seven_day: { used_percentage: 7, resets_at: t + 86400 } } }),
      {},
      dir,
    );
    expect(r.code).toBe(0);
    expect((snapshot(dir)!.seven_day as Record<string, unknown>).used_percentage).toBe(7);
  });
});

describe("it survives everything the status line can hand it", () => {
  test("malformed, empty and binary stdin all exit 0 and write nothing", async () => {
    // This runs backgrounded off ~/.claude/statusline.sh on every render. A
    // non-zero exit is noise in the user's shell at best; what it must never do
    // is leave a partial file behind.
    for (const bad of ["", "{", "not json", "null", "[]", '{"rate_limits": 7}', " ÿ\u0000x"]) {
      const r = await run(bad);
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
      expect(readdirSync(r.dir)).toEqual([]);
    }
  });

});
