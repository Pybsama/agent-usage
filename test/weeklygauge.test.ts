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
  interpolateGaugePct,
  latestRun,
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

  test("only a RESET-SIZED drop opens a run: 10 points or more, or down to half by 3 or more", () => {
    // Measured 2026-10-19: the production record held 26 stale drops of 1–7
    // points (99→98, 100→93), each re-basing the week's spend.
    const cases: Array<[number, number, boolean]> = [
      [99, 98, false],
      [100, 93, false],
      [100, 91, false],
      [100, 90, true],
      [58, 1, true],
      [12, 7, false],
      [12, 6, true],
      // The half rule needs 3 points too: at low % a one-point stale dip is
      // "half" (review of 98cc8a1).
      [2, 1, false],
      [3, 1, false],
      [4, 2, false],
      [4, 1, true],
      [6, 1, true],
      [1, 0, false],
      [3, 0, true],
      [5, 2, true],
    ];
    for (const [from, to, opens] of cases) {
      const r = emptyGaugeRecord();
      rec(r, WEEK, "2026-08-03T01:00:00.000Z", from, 100);
      const p = rec(r, WEEK, "2026-08-03T01:05:00.000Z", to, 101);
      expect([from, to, p !== null, r.weeks.length]).toEqual([from, to, opens, opens ? 2 : 1]);
    }
  });

  test("a drop under an OLDER capture opens no run, however often it repeats", () => {
    // The 139 duplicate runs on the production record: a stale reading
    // stamped before the run's last point. Its run never became the latest,
    // so every tick saw the same drop again and opened another.
    const r = emptyGaugeRecord();
    rec(r, WEEK, "2026-08-03T05:00:00.000Z", 38, 100);
    for (let i = 0; i < 5; i++) expect(rec(r, WEEK, "2026-08-03T03:29:00.000Z", 3, 50)).toBeNull();
    // ...nor under the SAME capture as the run's last point.
    expect(rec(r, WEEK, "2026-08-03T05:00:00.000Z", 3, 50)).toBeNull();
    expect(pcts(r)).toEqual([[38]]);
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
    // The selector orders by advancement, never by capture ts, so with two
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
  test("declaring the drop keeps writing to the run that recorded it — no third run", () => {
    // The 2026-09-05 shape: a run from the window start to 58%, then the run
    // the drop opened, based at the last pre-drop capture. Declaring that
    // instant moves the window start onto the basis; the tick must find the
    // drop-run there and append, not open a duplicate beside it.
    const resetsAtSec = Math.floor(Date.now() / 1000) + 86400;
    const { store, snapDir, path, nowSec } = rig("wg-declare", {
      used_percentage: 12,
      resets_at: resetsAtSec,
    });
    const iso = (s: number) => new Date(s * 1000).toISOString();
    const windowStart = iso(resetsAtSec - 7 * 86400);
    const basis = iso(nowSec - 7200);
    saveWeeklyGaugeRecord(path, {
      weeks: [
        { windowStart, resetsAt: iso(resetsAtSec), spendBasis: windowStart, points: [pt(basis, 58, 900)] },
        { windowStart, resetsAt: iso(resetsAtSec), spendBasis: basis, points: [pt(iso(nowSec - 3600), 8, 40)] },
      ],
    });
    store.upsert(row("m1", 1000, new Date((nowSec - 600) * 1000).toISOString()));
    const held = loadWeeklyGaugeRecord(path);
    const point = sampleWeeklyGauge(store, [snapDir], new Date(), held, path, basis);
    expect(point!.pct).toBe(12);
    const rec = loadWeeklyGaugeRecord(path);
    expect(rec.weeks).toHaveLength(2);
    expect(rec.weeks[1]!.points.map((p) => p.pct)).toEqual([8, 12]);
    // ...and the one-decimal reading survives the key change for the same reason.
    expect(interpolateGaugePct(rec, basis, 12, () => point!.spentUSD)).toBe(12);
    store.close();
  });

  test("the basis match stays inside the run's own window across a rollover", () => {
    // A drop 3 h before the weekly rollover: the drop-run's basis is within the
    // ±6 h tolerance of the NEXT window's start. The new window's first run
    // must still be based at its own start, not at a capture in the old one
    // (fix round 1 of #190 shipped that; the verify pass caught it).
    const nowSec = Math.floor(Date.now() / 1000);
    const newStart = nowSec - 600;
    const oldStart = newStart - 7 * 86400;
    const iso = (s: number) => new Date(s * 1000).toISOString();
    const rec: WeeklyGaugeRecord = {
      weeks: [
        { windowStart: iso(oldStart), resetsAt: iso(newStart), spendBasis: iso(oldStart), points: [pt(iso(newStart - 3 * 3600), 58, 900)] },
        { windowStart: iso(oldStart), resetsAt: iso(newStart), spendBasis: iso(newStart - 3 * 3600), points: [pt(iso(newStart - 3600), 2, 30)] },
      ],
    };
    // Inside its own window the basis names the drop-run...
    expect(latestRun(rec.weeks, iso(newStart - 3 * 3600))!.spendBasis).toBe(iso(newStart - 3 * 3600));
    // ...and across the rollover it does not.
    const bases: string[] = [];
    const point = recordGaugePoint(rec, iso(newStart), iso(newStart + 7 * 86400), { at: iso(nowSec), pct: 1 }, (b) => {
      bases.push(b);
      return 5;
    });
    expect(point).not.toBeNull();
    expect(bases).toEqual([iso(newStart)]);
    expect(rec.weeks).toHaveLength(3);
    expect(rec.weeks[2]!.spendBasis).toBe(iso(newStart));
  });

  test("the basis match needs the run's own window: below its start, and a week long when resetsAt is unknown", () => {
    const iso = (s: number) => new Date(s * 1000).toISOString();
    const start = 1_788_000_000;
    // A hand-edited run based well BEFORE its own window start (outside the
    // key tolerance too): the basis must not answer to a target sitting there.
    const early: WeeklyGaugeWeek = { windowStart: iso(start), resetsAt: iso(start + 7 * 86400), spendBasis: iso(start - 8 * 3600), points: [pt(iso(start + 60), 1, 0)] };
    expect(latestRun([early], iso(start - 7 * 3600))).toBeNull();
    // ...and with no resetsAt on file the window still ends a week after it
    // starts, so a drop 3 h before the rollover does not reach the next window.
    const drop: WeeklyGaugeWeek = { windowStart: iso(start), resetsAt: null, spendBasis: iso(start + 7 * 86400 - 3 * 3600), points: [pt(iso(start + 7 * 86400 - 3600), 2, 0)] };
    expect(latestRun([drop], iso(start + 7 * 86400))).toBeNull();
    expect(latestRun([drop], iso(start + 7 * 86400 - 3 * 3600))).toBe(drop);
  });

  test("a declared reset steers the tick to the host that provably postdates it", () => {
    // The 2026-09-05 pair: the live mini (five-hour window opened after the
    // reset, weekly 10%) beside an idle macpro re-rendering the pre-reset 48%
    // with no five_hour. Without the override the tick records 48 — into the
    // post-reset run, which is exactly how the production record was
    // corrupted; with it, the 10.
    const { store, snapDir, path, nowSec } = rig("wg-reset", {
      used_percentage: 10,
      resets_at: Math.floor(Date.now() / 1000) + 86400,
    });
    writeFileSync(
      join(snapDir, "t.json"),
      JSON.stringify({
        ts: nowSec - 60,
        host: "mini",
        five_hour: { used_percentage: 3, resets_at: nowSec + 5 * 3600 },
        seven_day: { used_percentage: 10, resets_at: nowSec + 86400 },
      }),
    );
    writeFileSync(
      join(snapDir, "idle.json"),
      JSON.stringify({
        ts: nowSec - 30,
        host: "macpro",
        seven_day: { used_percentage: 48, resets_at: nowSec + 86400 },
      }),
    );
    store.upsert(row("m1", 1000, new Date((nowSec - 600) * 1000).toISOString()));
    const resetAt = new Date((nowSec - 3600) * 1000).toISOString();
    const point = sampleWeeklyGauge(store, [snapDir], new Date(), emptyGaugeRecord(), path, resetAt);
    expect(point!.pct).toBe(10);
    const run = loadWeeklyGaugeRecord(path).weeks[0]!;
    expect(run.windowStart).toBe(resetAt);
    expect(run.spendBasis).toBe(resetAt);
    // The same pool with no reset declared records the 48 — the bug, pinned
    // so the override's effect above is not mistaken for file order.
    const bare = tmp("wg-reset-bare");
    expect(
      sampleWeeklyGauge(store, [snapDir], new Date(), emptyGaugeRecord(), join(bare, "w.json"))!.pct,
    ).toBe(48);
    store.close();
  });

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
    // which is `frozenByAnchorWindow`'s tell. Selection would read this blob's
    // live weekly happily; the record holds the stricter rule on purpose.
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

describe("interpolateGaugePct", () => {
  const START = "2026-08-04T10:00:00.000Z";
  /** A run whose $/pp is exactly 10: the arithmetic is checkable by eye. */
  const run = (points: WeeklyGaugePoint[]): WeeklyGaugeRecord => ({
    weeks: [{ windowStart: START, resetsAt: null, spendBasis: START, points }],
  });
  const at = (pct: number, spentUSD: number): WeeklyGaugePoint => ({
    at: `2026-08-0${Math.min(9, 4 + Math.floor(pct / 40))}T00:00:00.000Z`,
    pct,
    spentUSD,
  });

  test("reads the reported integer exactly at the tick", () => {
    const rec = run([at(40, 400), at(41, 410)]);
    expect(interpolateGaugePct(rec, START, 41, () => 410)).toBe(41);
  });

  test("climbs with spend between two ticks", () => {
    const rec = run([at(40, 400), at(41, 410)]);
    // $/pp = 410/41 = 10, so $5 past the anchor is half a step.
    expect(interpolateGaugePct(rec, START, 41, () => 415)).toBe(41.5);
    expect(interpolateGaugePct(rec, START, 41, () => 412)).toBe(41.2);
  });

  test("never contradicts the reported integer in either direction", () => {
    const rec = run([at(40, 400), at(41, 410)]);
    // The record LAGS the snapshot (the tick that would append 42 has not run
    // yet): the anchor is the 41 step, but the floor is what the gauge says.
    expect(interpolateGaugePct(rec, START, 42, () => 415)).toBe(42);
    // And it may not run into the next integer when spend has moved past the
    // last recorded step (an idle machine, a missed refresh) — up to the point
    // where the overshoot stops being lag and becomes disagreement, which is
    // refused instead of pinned (see the disagreement case below).
    expect(interpolateGaugePct(rec, START, 41, () => 425)).toBe(41.9);
    expect(interpolateGaugePct(rec, START, 41, () => 900)).toBeNull();
  });

  test("a NON-INTEGER reported value cannot push the reading over 100", () => {
    // `usedPercentage` is not an integer by type: `parseWindow` passes whatever
    // the status line sent, unrounded and unclamped, and a real snapshot on
    // disk carries 7.000000000000001. The same producer arithmetic at magnitude
    // 100 gives 99.99999999999999, which is under 100 by less than a ULP — so a
    // bare `>= 100` gate lets it through to a clamp whose ceiling is
    // `reported + 0.9`, and the card prints "100.9% used" beside a bar pinned
    // at 100.
    const rec = run([at(98, 980), at(99, 990)]);
    for (const reported of [99.99999999999999, 99.9, 99.5, 100.4]) {
      expect(interpolateGaugePct(rec, START, reported, () => 1100)).toBeNull();
    }
    // Below the round-to-100 boundary it still refines, off the ROUNDED step —
    // the same integer `limitCard` colors and sizes from, so the digit cannot
    // disagree with the card it sits on.
    expect(interpolateGaugePct(rec, START, 99.4, () => 995)).toBe(99.5);
    // And ordinary float noise is absorbed rather than refused.
    expect(interpolateGaugePct(run([at(40, 400)]), START, 40.000000000000006, () => 405)).toBe(40.5);
  });

  test("the output is ALWAYS inside [round(reported), min(+0.9, 99.9)]", () => {
    // The invariant itself, fuzzed — not a sample of cases. The 100.9 leak
    // survived two reviews precisely because every test passed whole numbers.
    const rec = run([at(10, 100), at(50, 505), at(98, 980), at(99, 990)]);
    for (let r = 95; r <= 101; r += 0.1) {
      for (const spend of [0, 500, 990, 991, 1000, 1050, 1200, 5000]) {
        const v = interpolateGaugePct(rec, START, r, () => spend);
        if (v === null) continue;
        const step = Math.round(r);
        expect(v).toBeGreaterThanOrEqual(step);
        expect(v).toBeLessThanOrEqual(Math.min(step + 0.9, 99.9));
        expect(Math.round(v * 10)).toBe(v * 10); // one decimal, exactly
      }
    }
  });

  test("withholds the digit at a full gauge rather than capping it", () => {
    // The clamp ceiling alone would emit 100.9 — a share of a bounded allowance
    // larger than the allowance — beside a bar pinned at 100 saying otherwise.
    // Capping to a flat 100 is the other wrong answer: `toFixed(1)` renders it
    // "100.0% used", a constant for the rest of the week AND the widest string
    // the card can produce (93.2px against an 88px column at 393px).
    const rec = run([at(99, 990), at(100, 1000)]);
    expect(interpolateGaugePct(rec, START, 100, () => 1005)).toBeNull();
    expect(interpolateGaugePct(rec, START, 100, () => 1000)).toBeNull();
    // 99 still refines — the withholding is about a FULL gauge, not about the
    // top of the range.
    expect(interpolateGaugePct(rec, START, 99, () => 995)).toBe(99.5);
  });

  test("refuses a reading the record disagrees with, rather than pinning it", () => {
    // A recorder gap: the anchor is an early cheap step, so its cumulative $/pp
    // is a fraction of the week's and the raw figure lands far past the
    // ceiling. Clamping would emit a hard `reported + 0.9` — and then 11.9,
    // 12.9, … for the whole gap — which is a fabricated constant wearing the
    // shape of a measurement.
    // ...and it must cost nothing, since nothing can rescue it.
    let queried = 0;
    expect(
      interpolateGaugePct(run([at(1, 23.15)]), START, 10, () => {
        queried++;
        return 350;
      }),
    ).toBeNull();
    expect(queried).toBe(0);
    // A re-priced DB is the other half, and distance cannot see it: the anchor
    // is perfectly adjacent, but live spend has been inflated against a record
    // frozen at capture time.
    expect(interpolateGaugePct(run([at(40, 400)]), START, 40, () => 440)).toBeNull();
    // Ordinary lag is NOT disagreement: one whole step behind, at the top of
    // that step, still refines.
    expect(interpolateGaugePct(run([at(40, 400), at(41, 410)]), START, 42, () => 424)).toBe(42.4);
    // Nor is an expensive step. The real record's 96->97 costs 1.68x the
    // weekly average, which a magnitude-only guard cut off partway through.
    expect(interpolateGaugePct(run([at(96, 3334.9)]), START, 96, () => 3393.19)).toBe(96.9);
  });

  test("is gated below the low-gauge floor", () => {
    const rec = run([at(5, 50), at(9, 90)]);
    expect(interpolateGaugePct(rec, START, 9, () => 95)).toBeNull();
    // The floor is inclusive — 10 is the first refined reading.
    expect(interpolateGaugePct(run([at(10, 100)]), START, 10, () => 105)).toBe(10.5);
  });

  test("refuses when there is nothing sound to anchor on", () => {
    expect(interpolateGaugePct(null, START, 50, () => 500)).toBeNull();
    // No run for this window.
    expect(interpolateGaugePct(run([at(40, 400)]), "2026-07-01T10:00:00.000Z", 50, () => 500))
      .toBeNull();
    // A 0% point is not a divisor, and it is the only point there is.
    expect(interpolateGaugePct(run([at(0, 0)]), START, 50, () => 500)).toBeNull();
    // Spend below the anchor's: the two reads are not measuring the same thing
    // (a re-priced DB, a re-ingest) — an integer beats a decimal running
    // backwards.
    expect(interpolateGaugePct(run([at(40, 400)]), START, 40, () => 399)).toBeNull();
  });

  test("anchors at or below the reported integer, never above it", () => {
    // The record is AHEAD of the snapshot (a per-hit snapshot read served while
    // the ingest tick has already appended 42). Anchoring on 42 would
    // extrapolate from a step the card is not showing, so 41 is the anchor and
    // the answer stays inside [41, 41.9].
    const rec = run([at(40, 400), at(41, 410), at(42, 460)]);
    expect(interpolateGaugePct(rec, START, 41, () => 415)).toBe(41.5);
  });

  test("measures spend from the RUN's basis, not the window start", () => {
    // A mid-window counter reset opens a second run based at the previous
    // run's last capture — its percentages are about spend since THAT instant.
    const basis = "2026-08-06T00:00:00.000Z";
    // `latestRun` picks by the newest READING, so the reset run's point must be
    // the later one — which is exactly what it is in life.
    const rec: WeeklyGaugeRecord = {
      weeks: [
        {
          windowStart: START,
          resetsAt: null,
          spendBasis: START,
          points: [{ at: "2026-08-05T23:00:00.000Z", pct: 90, spentUSD: 900 }],
        },
        {
          windowStart: START,
          resetsAt: null,
          spendBasis: basis,
          points: [{ at: "2026-08-06T01:00:00.000Z", pct: 20, spentUSD: 200 }],
        },
      ],
    };
    const bases: string[] = [];
    // $/pp on the reset run is 200/20 = 10, so $205 is 20.5 — the pre-reset
    // run's 900 would have produced something else entirely.
    expect(
      interpolateGaugePct(rec, START, 20, (b) => {
        bases.push(b);
        return 205;
      }),
    ).toBe(20.5);
    expect(bases).toEqual([basis]);
  });

  test("replays the production window it was fitted on", () => {
    // The 2026-08-04 window's real ticks (81% -> 99%, `data/weekly-gauge.json`).
    // At each tick the reading is the integer; carried forward to the spend at
    // which the NEXT step was reported, it lands in that step's upper half —
    // which is the whole point, and the only property worth pinning: the digit
    // has to move most of the way across a step over the spend that step took.
    const real: [number, number][] = [
      [81, 2854.063888], [82, 2867.85], [83, 2904.17], [84, 2932.13], [85, 2966.89],
      [86, 2999.93], [87, 3026.61], [88, 3063.54], [89, 3101.92], [90, 3122.85],
      [91, 3144.77], [92, 3173.07], [93, 3210.15], [94, 3251.15], [95, 3294.60],
      [96, 3334.90], [97, 3393.19], [98, 3410.66], [99, 3443.96],
    ];
    const rec = run(real.map(([p, s]) => at(p, s)));
    for (const [pct, spent] of real) {
      expect(interpolateGaugePct(rec, START, pct, () => spent)).toBe(pct);
    }
    let inUpperHalf = 0;
    for (let i = 0; i < real.length - 1; i++) {
      const shown = interpolateGaugePct(rec, START, real[i]![0], () => real[i + 1]![1])!;
      expect(shown).toBeGreaterThanOrEqual(real[i]![0]);
      expect(shown).toBeLessThanOrEqual(real[i]![0] + 0.9);
      if (shown - real[i]![0] >= 0.5) inUpperHalf++;
    }
    expect(inUpperHalf).toBeGreaterThanOrEqual(17); // 17 of 18, measured on the shipped rule
  });
});

// The record must read the WEEKLY-bearing pool, the same one `/api/limits`
// reads for that card — otherwise the gauge on screen and the record behind it
// disagree about the account's percentage. See the 2026-09-01 incident.
describe("sampleWeeklyGauge reads the per-window weekly selection", () => {
  test("the incident shape records NOTHING rather than the fossil's 82%", () => {
    const d = tmp("wg-perwindow");
    const store = new SqliteStore(join(d, "g.db"), { host: "test" });
    const nowSec = Math.floor(Date.now() / 1000);
    const snapDir = join(d, "ratelimits");
    mkdirSync(snapDir, { recursive: true });
    const weekReset = nowSec + 2 * 86400;
    // The mini: the TRUE weekly reading, its five_hour reset while it was idle.
    writeFileSync(
      join(snapDir, "mini.json"),
      JSON.stringify({
        ts: nowSec - 40 * 60,
        host: "mini",
        five_hour: { used_percentage: 61, resets_at: nowSec - 25 * 60 },
        seven_day: { used_percentage: 95, resets_at: weekReset },
      }),
    );
    // macpro: no five_hour at all, and a weekly fossil.
    writeFileSync(
      join(snapDir, "macpro.json"),
      JSON.stringify({
        ts: nowSec - 53 * 60,
        host: "macpro",
        five_hour: null,
        seven_day: { used_percentage: 82, resets_at: weekReset },
      }),
    );
    // A session inside the current five-hour window carrying no weekly.
    writeFileSync(
      join(snapDir, "fresh.json"),
      JSON.stringify({
        ts: nowSec - 30,
        host: "macpro",
        five_hour: { used_percentage: 4, resets_at: nowSec + 4 * 3600 },
        seven_day: null,
      }),
    );
    store.upsert(row("m1", 1000, new Date((nowSec - 3600) * 1000).toISOString()));
    const path = join(d, "weekly-gauge.json");
    // Per-window selection hands the record the MINI's 95% — the true reading —
    // instead of macpro's 82% fossil. The record's own gate (held at main's
    // rule) then refuses it, because the mini's five_hour has expired.
    //
    // Refusing is the fix. What shipped before recorded the 82%, and the gauge
    // reads a drop as a mid-window counter reset: six phantom resets in 24
    // hours, twice to 0%, each re-basing that run's spend. A skipped step costs
    // one reading; a recorded fossil costs the week.
    expect(sampleWeeklyGauge(store, [snapDir], new Date(), emptyGaugeRecord(), path)).toBeNull();
    expect(existsSync(path)).toBe(false);
    store.close();
  });
});

// The record's gate is judged on the PAYLOAD, never on the capture ts. `ts` is
// the last status-line render, not the last API turn, so it can only ever be
// newer than the reading it sits over — it can never rehabilitate one.
describe("the record's gate is held at main's rule", () => {
  function ghostRig(tag: string, fiveResetOffset: number, tsOffset: number) {
    const d = tmp(tag);
    const store = new SqliteStore(join(d, "g.db"), { host: "test" });
    const nowSec = Math.floor(Date.now() / 1000);
    const snapDir = join(d, "ratelimits");
    mkdirSync(snapDir, { recursive: true });
    writeFileSync(
      join(snapDir, "ghost.json"),
      JSON.stringify({
        ts: nowSec + tsOffset,
        host: "ghost",
        five_hour: { used_percentage: 12, resets_at: nowSec + fiveResetOffset },
        seven_day: { used_percentage: 41, resets_at: nowSec + 2 * 86400 },
      }),
    );
    store.upsert(row("m1", 1000, new Date((nowSec - 7200) * 1000).toISOString()));
    return { store, snapDir, path: join(d, "weekly-gauge.json") };
  }

  test("a dead five_hour under an hour-old ts is refused, not recorded", () => {
    // The gate this replaced also required the ts to be FRESH (within 15 min),
    // so this payload — five_hour dead three days, ts 60 minutes old — sailed
    // through and wrote a three-day-old percentage against spend measured to
    // an hour ago. That poisons the `$/pp` anchor for the rest of the week, in
    // the one file nothing can rebuild.
    const { store, snapDir, path } = ghostRig("wg-ghost", -3 * 86400, -3600);
    expect(sampleWeeklyGauge(store, [snapDir], new Date(), emptyGaugeRecord(), path)).toBeNull();
    expect(existsSync(path)).toBe(false);
    store.close();
  });

  test("a dead five_hour is refused whatever the ts says", () => {
    // Held at main's rule, which judges the payload by its five_hour and not by
    // the capture ts at all. Three sharper rules were tried in one sitting and
    // each was refuted by a boundary case; the question went to its own plan
    // rather than to a fourth attempt, and until it lands the record accepts
    // exactly what it accepts today.
    const fresh = ghostRig("wg-fresh-ts", -3 * 86400, -60);
    expect(sampleWeeklyGauge(fresh.store, [fresh.snapDir], new Date(), emptyGaugeRecord(), fresh.path)).toBeNull();
    fresh.store.close();
    const consistent = ghostRig("wg-consistent", -25 * 60, -40 * 60);
    expect(
      sampleWeeklyGauge(consistent.store, [consistent.snapDir], new Date(), emptyGaugeRecord(), consistent.path),
    ).toBeNull();
    consistent.store.close();
  });

  test("a blob carrying no five_hour at all still records", () => {
    // Absence proves nothing about age, and it is the ordinary shape of a host
    // that reports the window that way. Refusing it would silence the record.
    const d = tmp("wg-nofive");
    const store = new SqliteStore(join(d, "g.db"), { host: "test" });
    const nowSec = Math.floor(Date.now() / 1000);
    const snapDir = join(d, "ratelimits");
    mkdirSync(snapDir, { recursive: true });
    writeFileSync(
      join(snapDir, "macpro.json"),
      JSON.stringify({
        ts: nowSec - 60,
        host: "macpro",
        five_hour: null,
        seven_day: { used_percentage: 41, resets_at: nowSec + 2 * 86400 },
      }),
    );
    store.upsert(row("m1", 1000, new Date((nowSec - 7200) * 1000).toISOString()));
    const path = join(d, "weekly-gauge.json");
    expect(sampleWeeklyGauge(store, [snapDir], new Date(), emptyGaugeRecord(), path)!.pct).toBe(41);
    store.close();
  });
});
