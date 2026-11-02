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
  chmodSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { cleanupTempDirs, HOST, posixBinWithout, tempDir } from "./capture-env.ts";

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

  test("the write is atomic — no temp file is left in the dir", async () => {
    // The dashboard server reads this dir on its own schedule; a half-written
    // `<host>.json` is a JSON parse failure, i.e. a blank gauge.
    const r = await run(liveBlob());
    expect(readdirSync(r.dir)).toEqual([`${HOST}.json`]);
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

  test("ANOTHER session's five_hour-less blob never replaces the file's window holder, stale ts or not", async () => {
    // The 2026-10-19 fossils: idle sessions re-render the weekly % of their
    // last turn, with no five_hour, every 10 s. The 30-minute hatch must not
    // let them in either: the holder's file goes stale whenever it idles.
    const t = nowSec();
    const dir = freshSnapshotDir();
    const held = {
      ts: t - 3600,
      host: HOST,
      five_hour: { used_percentage: 12, resets_at: t + 3600 },
      five_hour_session: "live",
      seven_day: { used_percentage: 3, resets_at: t + 86400 },
    };
    writeFileSync(join(dir, `${HOST}.json`), JSON.stringify(held));
    const fossil = (session_id: string | undefined, used_percentage: number) =>
      JSON.stringify({ session_id, rate_limits: { seven_day: { used_percentage, resets_at: t + 86400 } } });
    await run(fossil("idle", 90), {}, dir);
    expect(snapshot(dir)).toEqual(held);
    // The holder itself, its window gone from the blob: written, window carried.
    await run(fossil("live", 3), {}, dir);
    expect((snapshot(dir)!.seven_day as Record<string, unknown>).used_percentage).toBe(3);
    expect(snapshot(dir)!.five_hour_last).toEqual(held.five_hour);
    expect(snapshot(dir)!.five_hour_session).toBe("live");
    // ...and the carried window still bars the fossil.
    const carried = snapshot(dir)!;
    writeFileSync(join(dir, `${HOST}.json`), JSON.stringify({ ...carried, ts: t - 3600 }));
    await run(fossil("idle", 90), {}, dir);
    expect((snapshot(dir)!.seven_day as Record<string, unknown>).used_percentage).toBe(3);
    // A blob with no session_id falls back to the tuple rule (stale ts: written).
    await run(fossil(undefined, 90), {}, dir);
    expect((snapshot(dir)!.seven_day as Record<string, unknown>).used_percentage).toBe(90);
  });

  test("the file's CARRIED window ranks too: an older turn's blob cannot displace the holder's", async () => {
    // Review of a4cc14d: the old-file side of the tuple read five_hour alone,
    // so a carried file ranked at -1 there, and an idle session still showing
    // the same (just-expired, inside the grace) window at a LOWER weekly %
    // replaced it — and then, as the new holder, locked the real one out.
    const t = nowSec();
    const dir = freshSnapshotDir();
    const w = { used_percentage: 20, resets_at: t - 300 };
    const held = {
      ts: t - 60,
      host: HOST,
      five_hour: null,
      five_hour_last: w,
      five_hour_session: "A",
      seven_day: { used_percentage: 50, resets_at: t + 86400 },
    };
    writeFileSync(join(dir, `${HOST}.json`), JSON.stringify(held));
    await run(
      JSON.stringify({
        session_id: "C",
        rate_limits: { five_hour: w, seven_day: { used_percentage: 40, resets_at: t + 86400 } },
      }),
      {},
      dir,
    );
    expect(snapshot(dir)).toEqual(held);
    // The holder's own five_hour-less re-render is that window continuing:
    // written at once (fresh ts), window and holder carried.
    await run(
      JSON.stringify({ session_id: "A", rate_limits: { seven_day: { used_percentage: 50, resets_at: t + 86400 } } }),
      {},
      dir,
    );
    expect(snapshot(dir)!.ts as number).toBeGreaterThanOrEqual(t);
    expect(snapshot(dir)!.five_hour_last).toEqual(w);
    expect(snapshot(dir)!.five_hour_session).toBe("A");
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

    test("a file with no clock: a lower turn older than the file is refused, however stale", async () => {
      const { t, dir, held, blob } = setup({ turned_at: undefined });
      await run(blob("idle", 60, [assistant(t - 5000)]), {}, dir);
      expect(snapshot(dir)).toEqual(JSON.parse(JSON.stringify(held)));
      const stale = { ...JSON.parse(JSON.stringify(held)), ts: t - 3600 };
      writeFileSync(join(dir, `${HOST}.json`), JSON.stringify(stale));
      await run(blob("idle", 50, [assistant(t - 5000)]), {}, dir);
      expect(snapshot(dir)).toEqual(stale);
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

    // The write decision for one weekly window with no five_hour in the blob or
    // the file. Each row runs the real script, and `decide` restates the rule.
    // `turned_at` and `five_hour_last` after a write have their own tests.
    describe("the decision table", () => {
      type Row = {
        clock: boolean;
        turn: "newer" | "same" | "older" | "none";
        reading: "higher" | "equal" | "lower";
        age: "fresh" | "stale";
        session: "holder" | "other" | "absent";
        heldBy: "someone" | "nobody";
      };
      const decide = (r: Row): boolean => {
        const lower = r.reading === "lower";
        const stale = r.age === "stale";
        if (r.turn !== "none") {
          // A dated blob: the newest turn wins whatever its percentage.
          if (r.clock) return r.turn !== "older";
          // No clock: a lower reading needs a turn newer than the file's last write.
          if (!lower) return true;
          if (r.turn === "older") return false;
          return r.turn === "newer" || stale;
        }
        // An undated blob never replaces a clocked file.
        if (r.clock) return false;
        // Undated over no clock: the rules from before the clock.
        if (r.heldBy === "someone") {
          if (r.session === "other") return false;
          if (r.session === "absent") return stale;
        }
        return !lower || stale;
      };
      const rows: Row[] = [];
      for (const clock of [true, false])
        for (const turn of ["newer", "same", "older", "none"] as const)
          for (const reading of ["higher", "equal", "lower"] as const)
            for (const age of ["fresh", "stale"] as const)
              for (const session of ["holder", "other", "absent"] as const)
                for (const heldBy of ["someone", "nobody"] as const)
                  rows.push({ clock, turn, reading, age, session, heldBy });

      test(`${rows.length} rows match the rule`, async () => {
        const wrong: string[] = [];
        // Eight at a time: 288 concurrent script runs each wrote nothing on the CI runner.
        const check = async (r: Row) => {
            const t = nowSec();
            const dir = freshSnapshotDir();
            const held = {
              ts: r.age === "fresh" ? t - 60 : t - 3600,
              host: HOST,
              five_hour: null,
              five_hour_last: r.heldBy === "someone" ? { used_percentage: 8, resets_at: t - 7200 } : null,
              five_hour_session: r.heldBy === "someone" ? "holder" : null,
              ...(r.clock ? { turned_at: t - 100 } : {}),
              seven_day: { used_percentage: 74, resets_at: t + 86400 },
            };
            writeFileSync(join(dir, `${HOST}.json`), JSON.stringify(held));
            const turnAt = { newer: t - 10, same: t - 100, older: t - 5000 };
            const rowsIn =
              r.turn === "none"
                ? [JSON.stringify({ type: "user", timestamp: iso(t - 5) })]
                : [assistant(turnAt[r.turn])];
            const used = { higher: 90, equal: 74, lower: 40 }[r.reading];
            await run(
              JSON.stringify({
                session_id: r.session === "absent" ? undefined : r.session,
                transcript_path: transcript(rowsIn),
                rate_limits: { seven_day: { used_percentage: used, resets_at: t + 86400 } },
              }),
              {},
              dir,
            );
            const after = snapshot(dir)!;
            const wrote = (after.ts as number) !== held.ts;
            if (wrote !== decide(r)) wrong.push(`${JSON.stringify(r)} wrote=${wrote}`);
            if (!wrote) expect(after).toEqual(held);
            else expect(pct(dir)).toBe(used);
        };
        for (let i = 0; i < rows.length; i += 8) await Promise.all(rows.slice(i, i + 8).map(check));
        expect(wrong).toEqual([]);
      }, 120_000);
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

    test("the 30-minute override: an undated lower reading over no clock waits for it", async () => {
      const lower = (t: number) =>
        JSON.stringify({ rate_limits: { seven_day: { used_percentage: 40, resets_at: t + 86400 } } });
      const bare = { turned_at: undefined, five_hour_session: null, five_hour_last: null };
      const inside = setup({ ...bare });
      writeFileSync(join(inside.dir, `${HOST}.json`), JSON.stringify({ ...inside.held, ts: inside.t - 1790 }));
      await run(lower(inside.t), {}, inside.dir);
      expect(pct(inside.dir)).toBe(74);
      const past = setup({ ...bare });
      writeFileSync(join(past.dir, `${HOST}.json`), JSON.stringify({ ...past.held, ts: past.t - 1810 }));
      await run(lower(past.t), {}, past.dir);
      expect(pct(past.dir)).toBe(40);
    });

    test("a file with no clock: a lower turn in the file's own second is refused, one second later writes", async () => {
      const refused = setup({ turned_at: undefined });
      await run(refused.blob("x", 60, [assistant(refused.t - 60)]), {}, refused.dir);
      expect(pct(refused.dir)).toBe(74);
      const written = setup({ turned_at: undefined });
      await run(written.blob("x", 60, [assistant(written.t - 59)]), {}, written.dir);
      expect(pct(written.dir)).toBe(60);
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

    test("a file with no clock past its holder's window: a later turn inherits the window", async () => {
      const { t, dir, held, blob } = setup({ turned_at: undefined });
      await run(blob("live", 77, [assistant(t - 10)]), {}, dir);
      expect(pct(dir)).toBe(77);
      expect(snapshot(dir)!.five_hour_last).toEqual(held.five_hour_last);
      expect(snapshot(dir)!.five_hour_session).toBe("live");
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

    test("a transcript with no real turn is refused by a clocked file", async () => {
      const { t, dir, held, blob } = setup();
      await run(blob("idle", 90, [assistant(t - 5, { message: { model: "<synthetic>" } })]), {}, dir);
      expect(snapshot(dir)).toEqual(held);
      await run(JSON.stringify({ session_id: "gone", transcript_path: join(dir, "missing.jsonl"), rate_limits: { seven_day: { used_percentage: 90, resets_at: t + 86400 } } }), {}, dir);
      expect(snapshot(dir)).toEqual(held);
    });

    test("the clock reads the NEWEST real row, past trailing non-turns", async () => {
      const { t, dir, blob } = setup();
      const synthetic = assistant(t - 5, { message: { model: "<synthetic>" } });
      await run(blob("live", 75, [assistant(t - 50), assistant(t - 10), synthetic]), {}, dir);
      expect(snapshot(dir)!.turned_at).toBe(t - 10);
    });

    test("a non-assistant row that merely mentions the type is not a turn", async () => {
      const { t, dir, held, blob } = setup();
      const mention = JSON.stringify({ type: "progress", timestamp: iso(t - 5), data: { type: "assistant" } });
      await run(blob("idle", 90, [assistant(t - 5000), mention]), {}, dir);
      expect(snapshot(dir)).toEqual(held);
    });

    test("the last rung of the read reaches a turn behind more than a megabyte", async () => {
      const { t, dir, blob } = setup();
      const filler = JSON.stringify({ type: "attachment", body: "x".repeat(2_000_000) });
      await run(blob("live", 80, [assistant(t - 10), filler]), {}, dir);
      expect(pct(dir)).toBe(80);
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

  test("NO JQ on PATH is a silent no-op", async () => {
    // A POSIX userland MINUS jq, rather than a PATH holding only a shell: this
    // script resolves its own path with `dirname` before it ever looks for jq,
    // and its header only ever claimed to survive a missing jq — not a stripped
    // PATH. See posixBinWithout().
    const r = await run(liveBlob(), { PATH: posixBinWithout("jq") });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    expect(readdirSync(r.dir)).toEqual([]);
  });

  test("it sweeps its OWN leaked temp files, and only the old ones", async () => {
    // The script is backgrounded, so a status-line refresh can kill one
    // mid-write and leave `.<host>.json.tmp.<pid>` behind forever. The sweep is
    // bounded to >5 minutes so a concurrent live write is never touched, and to
    // this host's prefix so a shared synced dir is not a cross-host delete.
    const dir = freshSnapshotDir();
    const old = join(dir, `.${HOST}.json.tmp.111`);
    const fresh = join(dir, `.${HOST}.json.tmp.222`);
    const foreign = join(dir, ".otherhost.json.tmp.333");
    for (const p of [old, fresh, foreign]) writeFileSync(p, "");
    const longAgo = new Date(Date.now() - 30 * 60_000);
    utimesSync(old, longAgo, longAgo);
    utimesSync(foreign, longAgo, longAgo);

    await run(liveBlob(), {}, dir);
    const left = readdirSync(dir).sort();
    expect(left).toContain(`${HOST}.json`);
    expect(left).toContain(`.${HOST}.json.tmp.222`);
    expect(left).toContain(".otherhost.json.tmp.333");
    expect(left).not.toContain(`.${HOST}.json.tmp.111`);
  });

  test("a snapshot dir it cannot create costs nothing", async () => {
    const r = await run(liveBlob(), { CLAUDE_USAGE_RATELIMITS_DIR: "/dev/null/nope" });
    // `mkdir -p` fails under `set -e`, so the status is non-zero — but it is a
    // BACKGROUNDED child of the status line with its output discarded, so what
    // matters is that it wrote nothing and said nothing to the terminal.
    expect(r.stdout).toBe("");
  });

  test("the script is reached through a SYMLINK without changing where it writes", async () => {
    // The installer links this into ~/.claude/ and the status line invokes it
    // through that link. `$0` is resolved through symlinks precisely so REPO
    // does not become $HOME — which would drop every snapshot into
    // ~/data/ratelimits/, a dir the server never reads, and stale the gauge
    // silently and forever. With the dir given explicitly the resolution is not
    // load-bearing, so this asserts the link path merely still works.
    const bin = tempDir("cu-rl-link-");
    const link = join(bin, "capture-ratelimits.sh");
    symlinkSync(SCRIPT, link);
    chmodSync(bin, 0o755);
    const dir = freshSnapshotDir();
    const proc = Bun.spawn({
      cmd: ["/bin/bash", link],
      stdin: new TextEncoder().encode(liveBlob()),
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "", CLAUDE_USAGE_RATELIMITS_DIR: dir },
    });
    expect(await proc.exited).toBe(0);
    expect(snapshot(dir)).not.toBeNull();
  });
});
