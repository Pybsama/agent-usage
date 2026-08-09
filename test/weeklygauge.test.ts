import { expect, test, describe, afterEach } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store";
import {
  emptyGaugeRecord,
  loadWeeklyGaugeRecord,
  parseWeeklyGaugeRecord,
  recordGaugePoint,
  sampleWeeklyGauge,
  saveWeeklyGaugeRecord,
  type WeeklyGaugePoint,
  type WeeklyGaugeRecord,
  type WeeklyGaugeWeek,
} from "../src/weeklygauge";
import type { UsageRow } from "../src/parse";

const dirs: string[] = [];
function tmp(tag: string): string {
  const d = mkdtempSync(join(tmpdir(), `claude-usage-${tag}-`));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const pt = (at: string, pct: number, spentUSD: number): WeeklyGaugePoint => ({
  at,
  pct,
  spentUSD,
});

/** A run as it appears on disk, for cases that need a pre-built record. */
const run = (
  windowStart: string,
  points: WeeklyGaugePoint[],
  spendBasis = windowStart,
): WeeklyGaugeWeek => ({ windowStart, resetsAt: RESET, spendBasis, points });

/**
 * `recordGaugePoint` with a stub spend lookup. `spend` is a function of the
 * basis the call chose, so a case can assert WHICH instant the point was
 * measured from — the thing a counter reset changes.
 */
function rec(
  record: WeeklyGaugeRecord,
  windowStart: string,
  at: string,
  pct: number,
  spend: number | ((basis: string) => number) = 0,
) {
  return recordGaugePoint(
    record,
    windowStart,
    RESET,
    { at, pct },
    typeof spend === "function" ? spend : () => spend,
  );
}

const WEEK = "2026-08-03T00:00:00.000Z";
const RESET = "2026-08-10T00:00:00.000Z";
const pcts = (r: WeeklyGaugeRecord) => r.weeks.map((w) => w.points.map((p) => p.pct));

describe("recordGaugePoint", () => {
  test("first point opens the run, carries its reset, and is based at the window", () => {
    const r = emptyGaugeRecord();
    expect(rec(r, WEEK, "2026-08-03T01:00:00.000Z", 0, 4.2)).toEqual(
      pt("2026-08-03T01:00:00.000Z", 0, 4.2),
    );
    expect(r.weeks).toHaveLength(1);
    expect(r.weeks[0]!.windowStart).toBe(WEEK);
    expect(r.weeks[0]!.resetsAt).toBe(RESET);
    expect(r.weeks[0]!.spendBasis).toBe(WEEK);
  });

  test("a repeated percentage is not appended, and costs no spend query", () => {
    const r = emptyGaugeRecord();
    rec(r, WEEK, "2026-08-03T01:00:00.000Z", 7, 100);
    let queried = 0;
    expect(
      rec(r, WEEK, "2026-08-03T01:01:00.000Z", 7, () => {
        queried++;
        return 140;
      }),
    ).toBeNull();
    expect(queried).toBe(0);
    // The ENTRY spend survives — a later capture at the same step must not
    // overwrite the pairing already recorded for it.
    expect(r.weeks[0]!.points).toEqual([pt("2026-08-03T01:00:00.000Z", 7, 100)]);
  });

  test("an appended point is measured from its run's basis, not from the window", () => {
    const r: WeeklyGaugeRecord = {
      weeks: [run(WEEK, [pt("2026-08-03T04:00:00.000Z", 4, 12)], "2026-08-03T03:59:00.000Z")],
    };
    const point = rec(r, WEEK, "2026-08-03T09:00:00.000Z", 60, (basis) =>
      basis === "2026-08-03T03:59:00.000Z" ? 700 : -1,
    );
    expect(point!.spentUSD).toBe(700);
  });

  test("a percentage that goes backwards opens a new run (a counter reset)", () => {
    // Anthropic resets the account's counters mid-window without moving
    // `resets_at`, so the window start is unchanged and the gauge drops. The
    // record must keep recording — refusing would end this week silently.
    const r = emptyGaugeRecord();
    rec(r, WEEK, "2026-08-03T01:00:00.000Z", 81, 2850);
    expect(rec(r, WEEK, "2026-08-03T01:05:00.000Z", 4, 5)).not.toBeNull();
    expect(pcts(r)).toEqual([[81], [4]]);
    // The new run is based at the PREVIOUS run's last capture: spend since the
    // window start measures a quantity the reset percentages are not about.
    expect(r.weeks[1]!.spendBasis).toBe("2026-08-03T01:00:00.000Z");
    expect(r.weeks[1]!.windowStart).toBe(WEEK);
    // ...and the run that keeps growing is the NEW one, not the pre-reset run.
    expect(rec(r, WEEK, "2026-08-03T02:00:00.000Z", 6, 50)).not.toBeNull();
    expect(pcts(r)).toEqual([[81], [4, 6]]);
  });

  test("the operator's clamp after a reset lands in the new run, not the old", () => {
    // `weeklyWindowStartISO` moves the window start forward by hours — inside
    // the ±6h identity tolerance, so it matches the same entry. Readings after
    // it must keep flowing rather than be compared against the pre-reset 81%.
    const r = emptyGaugeRecord();
    rec(r, WEEK, "2026-08-03T01:00:00.000Z", 81, 2850);
    const clamped = "2026-08-03T04:00:00.000Z";
    rec(r, clamped, "2026-08-03T04:05:00.000Z", 4, 12);
    expect(rec(r, clamped, "2026-08-03T09:00:00.000Z", 60, 700)).not.toBeNull();
    expect(pcts(r)).toEqual([[81], [4, 60]]);
  });

  test("a window start that moves BACKWARD does not open a run every tick", () => {
    // The clamp being REMOVED: the derived start drops back by hours, still
    // inside the tolerance, so the run opened after it sorts BEFORE the run it
    // succeeds. Reading array order as recency here opened a new run every
    // single tick — 1 440 a day at the deployed interval.
    const r = emptyGaugeRecord();
    const clamped = "2026-08-03T04:00:00.000Z";
    rec(r, clamped, "2026-08-03T05:00:00.000Z", 50, 1500);
    rec(r, WEEK, "2026-08-03T06:00:00.000Z", 3, 20);
    expect(r.weeks).toHaveLength(2);
    for (let i = 0; i < 8; i++) rec(r, WEEK, `2026-08-03T07:0${i}:00.000Z`, 3, 20);
    expect(r.weeks).toHaveLength(2);
    // ...and the run still growing is the post-shift one.
    rec(r, WEEK, "2026-08-03T08:00:00.000Z", 5, 40);
    expect(pcts(r)).toEqual([[3, 5], [50]]);
  });

  test("a higher pct under an OLDER capture is skipped", () => {
    // `bestSnapshot` orders by advancement, never by capture ts, so with two
    // hosts a higher percentage can arrive stamped earlier. Recording it would
    // pair a bigger pct with a SMALLER spend (measured to the capture).
    const r = emptyGaugeRecord();
    rec(r, WEEK, "2026-08-03T01:00:00.000Z", 40, 1400);
    expect(rec(r, WEEK, "2026-08-03T00:55:00.000Z", 41, 1390)).toBeNull();
    // Self-healing: the next capture that is both higher and fresher lands.
    expect(rec(r, WEEK, "2026-08-03T01:02:00.000Z", 41, 1440)).not.toBeNull();
    expect(pcts(r)).toEqual([[40, 41]]);
  });

  test("a reading below a run's MAX is judged against the max, not the last", () => {
    // Points can only land out of order via a hand-edit or a hand-merge; the
    // rule must still be interpretable there.
    const r: WeeklyGaugeRecord = { weeks: [run(WEEK, [pt("2026-08-03T01:00:00.000Z", 60, 1), pt("2026-08-03T02:00:00.000Z", 20, 2)])] };
    rec(r, WEEK, "2026-08-03T05:00:00.000Z", 30, 3);
    expect(pcts(r)).toEqual([[60, 20], [30]]);
  });

  test("a window-start wobble stays in the same run", () => {
    const r = emptyGaugeRecord();
    rec(r, WEEK, "2026-08-03T01:00:00.000Z", 1, 30);
    // `resets_at - 7d` can move a couple of hours between snapshots; two real
    // windows are 7 days apart, so this must not open a second run.
    rec(r, "2026-08-03T02:30:00.000Z", "2026-08-03T03:00:00.000Z", 2, 70);
    expect(r.weeks).toHaveLength(1);
    expect(r.weeks[0]!.points).toHaveLength(2);
  });

  test("a run opened from a file without one gains the real reset instant", () => {
    const r: WeeklyGaugeRecord = {
      weeks: [
        {
          windowStart: WEEK,
          resetsAt: null,
          spendBasis: WEEK,
          points: [pt("2026-08-03T01:00:00.000Z", 5, 1)],
        },
      ],
    };
    rec(r, WEEK, "2026-08-03T05:00:00.000Z", 6, 2);
    expect(r.weeks[0]!.resetsAt).toBe(RESET);
  });

  test("a rollover freezes the old week and opens a new one", () => {
    const r = emptyGaugeRecord();
    rec(r, WEEK, "2026-08-09T20:00:00.000Z", 81, 2850);
    const next = "2026-08-10T00:00:00.000Z";
    // The new week restarts at a LOW percentage; it opens through the 7-day
    // gap, not through the counter-reset rule, so it is based at its window.
    expect(
      recordGaugePoint(r, next, "2026-08-17T00:00:00.000Z", { at: next, pct: 0 }, () => 0),
    ).not.toBeNull();
    expect(r.weeks).toHaveLength(2);
    expect(r.weeks[0]!.points).toEqual([pt("2026-08-09T20:00:00.000Z", 81, 2850)]);
    expect(r.weeks[0]!.resetsAt).toBe(RESET);
    expect(r.weeks[1]!.spendBasis).toBe(next);
  });
});

describe("parse / load / save", () => {
  test("round-trips through the file", () => {
    const path = join(tmp("wg-rt"), "nested", "weekly-gauge.json");
    const r = emptyGaugeRecord();
    rec(r, WEEK, "2026-08-03T01:00:00.000Z", 3, 105.5);
    saveWeeklyGaugeRecord(path, r);
    expect(loadWeeklyGaugeRecord(path)).toEqual(r);
    // Atomic write leaves no temp behind.
    expect(readFileSync(path, "utf8").endsWith("\n")).toBe(true);
  });

  test("a missing file loads as empty", () => {
    expect(loadWeeklyGaugeRecord(join(tmp("wg-missing"), "nope.json"))).toEqual(
      emptyGaugeRecord(),
    );
  });

  test("a corrupt file degrades to empty and its BYTES SURVIVE a later write", () => {
    const dir = tmp("wg-bad");
    const path = join(dir, "weekly-gauge.json");
    writeFileSync(path, '{"weeks":[{"windowStart":5}]}');
    expect(loadWeeklyGaugeRecord(path)).toEqual(emptyGaugeRecord());
    // The load moved it aside, so the record that starts over cannot bury it —
    // this history is not re-derivable from anything.
    const aside = readdirSync(dir).filter((f) => f.includes(".corrupt-"));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(dir, aside[0]!), "utf8")).toContain('"windowStart":5');
    expect(existsSync(path)).toBe(false);

    const r = emptyGaugeRecord();
    rec(r, WEEK, "2026-08-03T01:00:00.000Z", 1, 30);
    saveWeeklyGaugeRecord(path, r);
    expect(readFileSync(join(dir, aside[0]!), "utf8")).toContain('"windowStart":5');
  });

  test("a run written before spendBasis existed defaults to its window start", () => {
    // The deployed record predates the field; those runs were keyed to their
    // window start, which is exactly what the default restores.
    const old = '{"weeks":[{"windowStart":"2026-08-04T10:00:00.000Z","resetsAt":null,"points":[{"at":"2026-08-09T08:36:44.000Z","pct":81,"spentUSD":2854.063888}]}]}';
    expect(parseWeeklyGaugeRecord(old).weeks[0]!.spendBasis).toBe("2026-08-04T10:00:00.000Z");
  });

  test("parse rejects what it cannot vouch for", () => {
    expect(() => parseWeeklyGaugeRecord("[]")).toThrow();
    expect(() => parseWeeklyGaugeRecord('{"weeks":[{"windowStart":"x"}]}')).toThrow();
    expect(() =>
      parseWeeklyGaugeRecord('{"weeks":[{"windowStart":"x","points":[{"at":"y","pct":1}]}]}'),
    ).toThrow();
  });
});

// --- sampleWeeklyGauge, against a real store and real snapshot files ---------

function row(id: string, output: number, timestamp: string): UsageRow {
  return {
    dedupKey: `${id} `,
    messageId: id,
    requestId: null,
    timestamp,
    model: "claude-opus-4-8",
    project: "/tmp/p",
    sessionId: "s1",
    sourceFile: "f.jsonl",
    input: 0,
    output,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    agentId: null,
  };
}

interface Rig {
  store: SqliteStore;
  snapDir: string;
  path: string;
  nowSec: number;
}

function rig(tag: string, sevenDay: unknown, snapTsOffset = -60): Rig {
  const d = tmp(tag);
  const store = new SqliteStore(join(d, "g.db"), { host: "test" });
  const nowSec = Math.floor(Date.now() / 1000);
  const snapDir = join(d, "ratelimits");
  mkdirSync(snapDir, { recursive: true });
  writeFileSync(
    join(snapDir, "t.json"),
    JSON.stringify({
      ts: nowSec + snapTsOffset,
      host: "mini",
      model_id: "claude-opus-4-8",
      model_display: "Opus 4.8",
      five_hour: { used_percentage: 3, resets_at: nowSec + 3600 },
      seven_day: sevenDay,
    }),
  );
  return { store, snapDir, path: join(d, "weekly-gauge.json"), nowSec };
}

describe("sampleWeeklyGauge", () => {
  test("records the reported pct against spend measured to the CAPTURE", () => {
    const { store, snapDir, path, nowSec } = rig("wg-sample", {
      used_percentage: 40,
      resets_at: Math.floor(Date.now() / 1000) + 86400,
    });
    // 1000 Opus output tokens = $25/1M = $0.025, an hour ago (inside the
    // window and before the capture)...
    store.upsert(row("m1", 1000, new Date((nowSec - 3600) * 1000).toISOString()));
    // ...and 1000 more AFTER the capture ts, which must be excluded: the pct
    // was reported before that spend existed.
    store.upsert(row("m2", 1000, new Date((nowSec - 30) * 1000).toISOString()));

    const rec = emptyGaugeRecord();
    const point = sampleWeeklyGauge(store, [snapDir], new Date(), rec, path);
    expect(point).not.toBeNull();
    expect(point!.pct).toBe(40);
    expect(point!.spentUSD).toBeCloseTo(0.025, 6);
    expect(existsSync(path)).toBe(true);
    expect(loadWeeklyGaugeRecord(path).weeks[0]!.points).toEqual([point!]);

    // Second call, same snapshot: nothing new, and no rewrite of the file.
    expect(sampleWeeklyGauge(store, [snapDir], new Date(), rec, path)).toBeNull();
    expect(loadWeeklyGaugeRecord(path).weeks[0]!.points).toHaveLength(1);
    store.close();
  });

  test("no seven-day window -> nothing recorded", () => {
    const { store, snapDir, path } = rig("wg-none", null);
    expect(sampleWeeklyGauge(store, [snapDir], new Date(), emptyGaugeRecord(), path)).toBeNull();
    expect(existsSync(path)).toBe(false);
    store.close();
  });

  test("an expired weekly window is not recorded (its pct is last week's)", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const { store, snapDir, path } = rig("wg-expired", {
      used_percentage: 90,
      resets_at: nowSec - 60,
    });
    expect(sampleWeeklyGauge(store, [snapDir], new Date(), emptyGaugeRecord(), path)).toBeNull();
    expect(existsSync(path)).toBe(false);
    store.close();
  });

  test("a frozen blob is not recorded even with a fresh capture ts", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    // Fresh ts, live weekly window — but the five-hour window died hours ago,
    // which is `isFrozenBlob`'s tell for an idle session's replayed payload.
    const { store, snapDir, path } = rig(
      "wg-frozen",
      { used_percentage: 55, resets_at: nowSec + 86400 },
      -5,
    );
    writeFileSync(
      join(snapDir, "t.json"),
      JSON.stringify({
        ts: nowSec - 5,
        host: "mini",
        model_id: "claude-opus-4-8",
        model_display: "Opus 4.8",
        five_hour: { used_percentage: 3, resets_at: nowSec - 4 * 3600 },
        seven_day: { used_percentage: 55, resets_at: nowSec + 86400 },
      }),
    );
    expect(sampleWeeklyGauge(store, [snapDir], new Date(), emptyGaugeRecord(), path)).toBeNull();
    expect(existsSync(path)).toBe(false);
    store.close();
  });

  test("a SECOND writer's points are merged, not clobbered", () => {
    // The repo's standing gotcha: a hand-started `bun run` beside the launchd
    // job. Two records, both loaded before the other wrote.
    const nowSec = Math.floor(Date.now() / 1000);
    const { store, snapDir, path } = rig("wg-two-writers", {
      used_percentage: 40,
      resets_at: nowSec + 86400,
    });
    const a = emptyGaugeRecord();
    const b = emptyGaugeRecord();
    sampleWeeklyGauge(store, [snapDir], new Date(), a, path);

    const bump = (pct: number, ts: number) =>
      writeFileSync(
        join(snapDir, "t.json"),
        JSON.stringify({
          ts,
          host: "mini",
          model_id: "claude-opus-4-8",
          model_display: "Opus 4.8",
          five_hour: { used_percentage: 4, resets_at: nowSec + 3600 },
          seven_day: { used_percentage: pct, resets_at: nowSec + 86400 },
        }),
      );
    bump(41, nowSec - 40);
    sampleWeeklyGauge(store, [snapDir], new Date(), a, path);
    // Writer B has never seen either point; its own append must not erase them.
    bump(42, nowSec - 20);
    expect(sampleWeeklyGauge(store, [snapDir], new Date(), b, path)!.pct).toBe(42);
    expect(loadWeeklyGaugeRecord(path).weeks[0]!.points.map((p) => p.pct)).toEqual([40, 41, 42]);
    store.close();
  });

  test("a hand-restored file is not overwritten by the cached record", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const { store, snapDir, path } = rig("wg-restore", {
      used_percentage: 40,
      resets_at: nowSec + 86400,
    });
    const held = emptyGaugeRecord();
    sampleWeeklyGauge(store, [snapDir], new Date(), held, path);
    // The operator restores a backup holding an older week while we run.
    const restored: WeeklyGaugeRecord = {
      weeks: [run("2026-07-01T00:00:00.000Z", [pt("2026-07-01T02:00:00.000Z", 9, 1)])],
    };
    saveWeeklyGaugeRecord(path, restored);
    writeFileSync(
      join(snapDir, "t.json"),
      JSON.stringify({
        ts: nowSec - 10,
        host: "mini",
        model_id: "claude-opus-4-8",
        model_display: "Opus 4.8",
        five_hour: { used_percentage: 4, resets_at: nowSec + 3600 },
        seven_day: { used_percentage: 41, resets_at: nowSec + 86400 },
      }),
    );
    sampleWeeklyGauge(store, [snapDir], new Date(), held, path);
    const starts = loadWeeklyGaugeRecord(path).weeks.map((w) => w.windowStart);
    expect(starts).toContain("2026-07-01T00:00:00.000Z");
    expect(starts).toHaveLength(2);
    store.close();
  });

  test("a failed write leaves the cache stale, so the next tick RETRIES", () => {
    // The gauge passes each percentage exactly once. Adopting the merged record
    // before the save meant one EACCES dropped that step for good.
    const nowSec = Math.floor(Date.now() / 1000);
    const d = tmp("wg-failwrite");
    const store = new SqliteStore(join(d, "g.db"), { host: "test" });
    const snapDir = join(d, "ratelimits");
    const locked = join(d, "locked");
    mkdirSync(snapDir, { recursive: true });
    mkdirSync(locked, { recursive: true });
    const path = join(locked, "weekly-gauge.json");
    writeFileSync(
      join(snapDir, "t.json"),
      JSON.stringify({
        ts: nowSec - 30,
        host: "mini",
        model_id: "claude-opus-4-8",
        model_display: "Opus 4.8",
        five_hour: { used_percentage: 4, resets_at: nowSec + 3600 },
        seven_day: { used_percentage: 41, resets_at: nowSec + 86400 },
      }),
    );
    const held = emptyGaugeRecord();
    chmodSync(locked, 0o555);
    expect(() => sampleWeeklyGauge(store, [snapDir], new Date(), held, path)).toThrow();
    expect(held.weeks).toHaveLength(0);
    chmodSync(locked, 0o755);
    // Same reading, same snapshot — it must land now, not be skipped as seen.
    expect(sampleWeeklyGauge(store, [snapDir], new Date(), held, path)!.pct).toBe(41);
    expect(loadWeeklyGaugeRecord(path).weeks[0]!.points.map((p) => p.pct)).toEqual([41]);
    store.close();
  });

  test("the cache adopts another writer's state instead of re-querying forever", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const { store, snapDir, path } = rig("wg-adopt", {
      used_percentage: 40,
      resets_at: nowSec + 86400,
    });
    const held = emptyGaugeRecord();
    // Someone else recorded this very reading first.
    const other = emptyGaugeRecord();
    sampleWeeklyGauge(store, [snapDir], new Date(), other, path);
    expect(sampleWeeklyGauge(store, [snapDir], new Date(), held, path)).toBeNull();
    // Without adoption the cache stays empty and every later tick pays the file
    // read and the week-long spend query again.
    expect(held.weeks.map((w) => w.points.map((p) => p.pct))).toEqual([[40]]);
    store.close();
  });

  test("an UNREADABLE file throws rather than renaming an intact record aside", () => {
    // Only an unPARSEable file is moved aside. This runs every recording tick,
    // so an EACCES blip must not turn into an operator chore.
    const d = tmp("wg-eacces");
    const path = join(d, "weekly-gauge.json");
    writeFileSync(
      path,
      JSON.stringify({ weeks: [run(WEEK, [pt("2026-08-03T01:00:00.000Z", 5, 1)])] }),
    );
    chmodSync(path, 0o000);
    expect(() => loadWeeklyGaugeRecord(path)).toThrow();
    chmodSync(path, 0o644);
    expect(readdirSync(d)).toEqual(["weekly-gauge.json"]);
    expect(loadWeeklyGaugeRecord(path).weeks[0]!.points).toHaveLength(1);
  });

  test("two asides in the same millisecond do not overwrite each other", () => {
    const d = tmp("wg-aside2");
    const path = join(d, "weekly-gauge.json");
    writeFileSync(path, "first-bad");
    writeFileSync(join(d, `weekly-gauge.json.corrupt-${Date.now()}`), "already-here");
    loadWeeklyGaugeRecord(path);
    const asides = readdirSync(d).filter((f) => f.includes(".corrupt-"));
    expect(asides).toHaveLength(2);
    expect(asides.map((f) => readFileSync(join(d, f), "utf8")).sort()).toEqual([
      "already-here",
      "first-bad",
    ]);
  });

  test("a step up appends a second point to the same week", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const { store, snapDir, path } = rig("wg-step", {
      used_percentage: 40,
      resets_at: nowSec + 86400,
    });
    const rec = emptyGaugeRecord();
    expect(sampleWeeklyGauge(store, [snapDir], new Date(), rec, path)).not.toBeNull();
    writeFileSync(
      join(snapDir, "t.json"),
      JSON.stringify({
        ts: nowSec - 5,
        host: "mini",
        model_id: "claude-opus-4-8",
        model_display: "Opus 4.8",
        five_hour: { used_percentage: 4, resets_at: nowSec + 3600 },
        seven_day: { used_percentage: 41, resets_at: nowSec + 86400 },
      }),
    );
    expect(sampleWeeklyGauge(store, [snapDir], new Date(), rec, path)!.pct).toBe(41);
    const weeks = loadWeeklyGaugeRecord(path).weeks;
    expect(weeks).toHaveLength(1);
    expect(weeks[0]!.points.map((p) => p.pct)).toEqual([40, 41]);
    store.close();
  });
});
