// The ingest loop under pressure: when the next tick is scheduled, and what a
// tick drops when the last one did not fit in its interval.
//
// The unit half drives `src/tickloop.ts` on a FAKE CLOCK — the deployed
// interval is 60 s and the production overrun was 93.8 s, neither of which a
// test can wait for. The integration half runs the real `startServer` on a
// 0.5 s interval with a tick made to overrun it, so the wiring (the stage
// gauge, the shed counter, the log line) is measured on the deployed path
// rather than asserted about.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PLANS_EVERY_N_TICKS,
  MAX_PLAN_SHED_TICKS,
  PlanCadence,
  PlanShedBackoff,
  startTickLoop,
} from "../src/tickloop";
import * as tickloopModule from "../src/tickloop";
import { startServer } from "../src/server";
import { SqliteStore } from "../src/store";
import { seedPlanStore, writePlanDir } from "./plan-fixture";

/**
 * A virtual clock with a timer queue. `fireNext` jumps to the earliest pending
 * timer and runs it, so a 93 s tick costs the suite nothing.
 */
class FakeClock {
  now = 0;
  private seq = 0;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();

  setTimer = (fn: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.timers.set(id, { at: this.now + ms, fn });
    return id;
  };
  clearTimer = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };

  /** When the earliest pending timer is due, or null when none is armed. */
  get pendingAt(): number | null {
    let earliest: number | null = null;
    for (const t of this.timers.values()) {
      if (earliest === null || t.at < earliest) earliest = t.at;
    }
    return earliest;
  }
  get pendingCount(): number {
    return this.timers.size;
  }

  /** Advance to the earliest pending timer and run it. */
  fireNext(): void {
    let id: number | null = null;
    let at = Infinity;
    for (const [k, t] of this.timers) {
      if (t.at < at) {
        at = t.at;
        id = k;
      }
    }
    if (id === null) throw new Error("no timer armed");
    const t = this.timers.get(id)!;
    this.timers.delete(id);
    this.now = t.at;
    t.fn();
  }
}

describe("the tick loop schedules from the END of a tick", () => {
  const INTERVAL_MS = 60_000;
  const OVERRUN_MS = 93_800;

  test("a 93.8 s tick on a 60 s interval is followed by a FULL free interval", () => {
    // The production reading (2026-09-06): `tick_duration_seconds{phase=
    // "steady"} 93.842` on the 60 s interval. Under `setInterval` the next tick
    // was already due when this one returned, so it started immediately and the
    // request path got nothing between them.
    const clock = new FakeClock();
    const starts: number[] = [];
    const loop = startTickLoop({
      tick: () => {
        starts.push(clock.now);
        clock.now += OVERRUN_MS;
      },
      intervalMs: INTERVAL_MS,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    // Armed on construction, one interval out.
    expect(clock.pendingAt).toBe(60_000);
    clock.fireNext();
    // The tick ran 60_000 -> 153_800; the next one is armed a whole interval
    // after it ENDED, not after it started.
    expect(starts).toEqual([60_000]);
    expect(clock.now).toBe(153_800);
    expect(clock.pendingAt).toBe(153_800 + INTERVAL_MS);
    // The failure this replaces: with the interval measured from the START, the
    // next tick is due at 120_000 — in the past by the time the tick returns —
    // and fires the instant the loop is free.
    expect(clock.pendingAt).not.toBe(60_000 + INTERVAL_MS);
    clock.fireNext();
    expect(starts).toEqual([60_000, 213_800]);
    loop.stop();
  });

  test("the loop is inside a tick for at most tick/(tick+interval) of the time", () => {
    // The bound the whole mechanism buys, over ten ticks rather than one.
    const clock = new FakeClock();
    let busyMs = 0;
    const loop = startTickLoop({
      tick: () => {
        clock.now += OVERRUN_MS;
        busyMs += OVERRUN_MS;
      },
      intervalMs: INTERVAL_MS,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    for (let i = 0; i < 10; i++) clock.fireNext();
    expect(busyMs / clock.now).toBeLessThanOrEqual(
      OVERRUN_MS / (OVERRUN_MS + INTERVAL_MS),
    );
    loop.stop();
  });

  test("a tick that throws is CAUGHT, reported, and followed by another tick", () => {
    // The throw must not reach the timer callback's caller. On Bun 1.3.14 an
    // uncaught throw out of a timer callback exits the process (measured, and
    // pinned on the real runtime by the suite below) — so a chain that merely
    // re-armed in a `finally` armed a timer for a process that was already
    // gone. `fire` catches instead.
    const clock = new FakeClock();
    let calls = 0;
    const errors: unknown[] = [];
    const loop = startTickLoop({
      tick: () => {
        calls++;
        throw new Error("boom");
      },
      intervalMs: INTERVAL_MS,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onError: (e) => errors.push(e),
    });
    // NOT `toThrow`: nothing comes back out of the timer callback at all.
    clock.fireNext();
    expect(calls).toBe(1);
    expect(errors.map((e) => (e as Error).message)).toEqual(["boom"]);
    expect(clock.pendingAt).toBe(120_000);
    clock.fireNext();
    expect(calls).toBe(2);
    expect(errors).toHaveLength(2);
    loop.stop();
  });

  test("stop() cancels the pending timer, from outside a tick and from inside one", () => {
    const clock = new FakeClock();
    let calls = 0;
    const loop = startTickLoop({
      tick: () => {
        calls++;
      },
      intervalMs: INTERVAL_MS,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    loop.stop();
    expect(clock.pendingCount).toBe(0);

    // ...and a `stop()` called from INSIDE the tick sticks, rather than being
    // undone by the re-arm that runs after the tick body returns. `startServer`
    // does not do this today, but a `stop()` on a tick's own error path would.
    const clock2 = new FakeClock();
    let inner: { stop(): void } | null = null;
    inner = startTickLoop({
      tick: () => {
        calls++;
        inner!.stop();
      },
      intervalMs: INTERVAL_MS,
      setTimer: clock2.setTimer,
      clearTimer: clock2.clearTimer,
    });
    clock2.fireNext();
    expect(calls).toBe(1);
    expect(clock2.pendingCount).toBe(0);
  });
});

/**
 * THE THROW, ON THE REAL RUNTIME — no fake clock, no injected timers.
 *
 * The comment this pins used to claim "`setInterval` kept firing after one",
 * which is FALSE on Bun 1.3.14: an uncaught throw out of a timer callback prints
 * the stack and exits the process, `setInterval` and a `setTimeout` chain alike,
 * with and without a live `Bun.serve`, and this repo installs no
 * `uncaughtException` handler anywhere. Under `bun test` the same throw is
 * attributed to whichever test is running and fails it — which is what makes
 * this test's red readable rather than a vanished process.
 */
describe("a throw out of the tick on the REAL timer", () => {
  test("tick 2 runs, the error is reported, and the process is still here", async () => {
    const ticks: number[] = [];
    const errors: string[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };
    let loop: { stop(): void } | null = null;
    try {
      // The DEFAULT error path, so the `console.error` the deployed job reads is
      // the one under test — only the sink is swapped.
      loop = startTickLoop({
        tick: () => {
          ticks.push(Date.now());
          if (ticks.length === 1) throw new Error("first tick blew up");
        },
        intervalMs: 50,
      });
      // ~5 intervals of real wall clock. If the throw escaped, `bun test` fails
      // this test on it and nothing below runs.
      await new Promise((r) => setTimeout(r, 260));
    } finally {
      loop?.stop();
      console.error = realError;
    }
    expect(ticks.length).toBeGreaterThanOrEqual(2);
    expect(errors[0]).toContain("ingest tick threw:");
    expect(errors[0]).toContain("first tick blew up");
    // One report, from the one tick that threw — the ticks after it are clean.
    expect(errors).toHaveLength(1);
    // ...and the loop is still armed on a real timer, which is the survival the
    // comment claims: a second tick landed at least an interval after the first.
    expect(ticks[1]! - ticks[0]!).toBeGreaterThanOrEqual(40);
  });
});

describe("the plan stage's overrun backoff", () => {
  const INTERVAL_MS = 60_000;
  /**
   * The production tick: 93.8 s of which the plan stage was 80.5 s, so the tick
   * WOULD have fitted its 60 s interval without it (13.4 s). The shed-able
   * shape, and the only one the backoff may arm on.
   */
  const OVER = 93_800;
  const OVER_PLANS = 80_500;
  const UNDER = 2_070;
  const UNDER_PLANS = 670;

  /**
   * Drive a sequence of ticks through the backoff and report, per tick, whether
   * the plan stage ran and what was logged.
   *
   * A tick is `[wall clock, plan-stage duration]` — the second number is what
   * the loop measured for the plan stage, and it is what `endTick` uses to ask
   * whether shedding could have made this tick fit. On a tick the backoff SHED,
   * `server.ts` sets the plan stage to null, which is what `drive` passes.
   */
  const drive = (
    ticks: Array<[elapsedMs: number, plansMs: number]>,
    intervalMs = INTERVAL_MS,
  ) => {
    const shed = new PlanShedBackoff(intervalMs);
    const ran: boolean[] = [];
    const lines: string[] = [];
    const skippedSince: number[] = [];
    const nextIn: number[] = [];
    // `shedding` READ TWICE PER TICK, at both ends, because that is where the
    // state machine moves and the gap between them is a whole interval on the
    // deployed loop — see "the shed is visible the moment it is decided".
    const shedding: boolean[] = [];
    const sheddingAfter: boolean[] = [];
    for (const [ms, plansMs] of ticks) {
      const runPlans = shed.beginTick();
      ran.push(runPlans);
      skippedSince.push(shed.skippedSinceRefresh);
      nextIn.push(shed.nextRefreshInTicks);
      shedding.push(shed.shedding);
      const line = shed.endTick(ms, runPlans ? plansMs : null);
      sheddingAfter.push(shed.shedding);
      if (line) lines.push(line);
    }
    return {
      ran,
      lines,
      skippedSince,
      nextIn,
      shedding,
      sheddingAfter,
      shedTotal: shed.shedTotal,
    };
  };
  /** `n` ticks of the production shape — the shed-able overrun. */
  const overs = (n: number): Array<[number, number]> =>
    Array(n).fill([OVER, OVER_PLANS]) as Array<[number, number]>;

  test("consecutive overruns shed 1, 2, 4, 8 ticks — and every tick in between runs", () => {
    // Every tick overruns, so each tick that carries the refresh doubles the
    // wait behind it. `true` is a tick that ran the plan stage.
    const { ran } = drive(overs(20));
    expect(ran).toEqual([
      true, // overrun #1 -> shed 1
      false,
      true, // overrun #2 -> shed 2
      false,
      false,
      true, // overrun #3 -> shed 4
      false,
      false,
      false,
      false,
      true, // overrun #4 -> shed 8
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      true,
    ]);
  });

  test("the doubling caps rather than growing without bound", () => {
    // 1+2+4+8+16 shed ticks plus the five that ran them arms the cap; from
    // there each refresh is followed by exactly 16 skipped ticks, forever.
    const { ran } = drive(overs(90));
    const gaps: number[] = [];
    let since = -1;
    ran.forEach((r, i) => {
      if (!r) return;
      if (since >= 0) gaps.push(i - since - 1);
      since = i;
    });
    expect(gaps).toEqual([1, 2, 4, 8, 16, 16, 16, 16]);
    expect(MAX_PLAN_SHED_TICKS).toBe(16);
  });

  test("a tick that fits, WITH the plan stage, resets the backoff to one", () => {
    // Overrun, shed, recover, overrun again: the second overrun sheds ONE tick,
    // not two, because the recovery tick reset the doubling.
    const { ran } = drive([
      [OVER, OVER_PLANS],
      [OVER, OVER_PLANS],
      [UNDER, UNDER_PLANS],
      [OVER, OVER_PLANS],
      [OVER, OVER_PLANS],
      [OVER, OVER_PLANS],
    ]);
    //                     ^run  ^shed ^run   ^run  ^shed ^run
    expect(ran).toEqual([true, false, true, true, false, true]);
  });

  test("a SHED tick makes no decision, however long it takes", () => {
    // The tick that skipped the refresh says nothing about the stage that did
    // not run — letting it re-arm the backoff would double the wait off
    // evidence about something else. Here the shed tick still overruns (the
    // scan alone is over budget) and the schedule does not move: the next tick
    // that carries the refresh sheds 2, which is overrun #2's number, not #3's.
    const { ran, lines } = drive(overs(6));
    expect(ran).toEqual([true, false, true, false, false, true]);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain("next 2 ticks");
  });

  test("one line per DECISION, not one per tick that went without", () => {
    const { lines } = drive(overs(5));
    // Five ticks, two of which carried the refresh and overran: two lines.
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      "[plans] shed (tick 93.8 s > 60.0 s interval, " +
        "skipping the plan refresh on the next 1 tick)",
    );
    expect(lines[1]).toBe(
      "[plans] shed (tick 93.8 s > 60.0 s interval, " +
        "skipping the plan refresh on the next 2 ticks)",
    );
  });

  test("a tick inside its interval logs nothing and sheds nothing", () => {
    const { ran, lines, shedTotal } = drive([
      [UNDER, UNDER_PLANS],
      [UNDER, UNDER_PLANS],
      [UNDER, UNDER_PLANS],
    ]);
    expect(ran).toEqual([true, true, true]);
    expect(lines).toEqual([]);
    expect(shedTotal).toBe(0);
  });

  test("the counter counts every skipped tick, not every decision", () => {
    // Four decisions (1 + 2 + 4 skipped, and a fourth armed by the last tick)
    // against seven skipped ticks: the counter has to be the second number for
    // `increase()` to mean anything.
    const { lines, shedTotal } = drive(overs(11));
    expect(lines).toHaveLength(4);
    expect(shedTotal).toBe(7);
  });

  test("a SCAN-bound overrun sheds nothing — shedding could not make it fit", () => {
    // THE CAUSAL GATE. Any tick over the interval used to arm the backoff, so a
    // 70 s scan with a 0.7 s rollup behind it — a cold boot (553 s measured), a
    // slow mirror pre-pass, a swapping box — shed the plan refresh for a saving
    // of 0.7 s on a tick that was 10 s over. Under the doubling that saturated
    // at one rollup per 17 ticks for a cost the plan stage never imposed.
    const SCAN_BOUND: [number, number] = [70_700, 700];
    const { ran, lines, shedTotal } = drive([SCAN_BOUND, SCAN_BOUND, SCAN_BOUND]);
    expect(ran).toEqual([true, true, true]);
    expect(shedTotal).toBe(0);
    // ...and it is not silent: one line per consecutive RUN of them, so an
    // operator sees the overrun without the log carrying one line per tick.
    expect(lines).toEqual([
      "[plans] overrun (tick 70.7 s > 60.0 s interval, " +
        "plan refresh is not the cause — not shed)",
    ]);
  });

  test("the two overruns are told apart by the plan stage's own share", () => {
    // The same wall clock, twice, differing only in what the plan stage cost.
    // 20 s of plans behind a 70 s scan is still 70 s without them, so it does
    // not shed; the production shape (80.5 of 93.8) does.
    const { ran: scanBound, lines: scanLines } = drive([
      [90_000, 20_000],
      [90_000, 20_000],
    ]);
    expect(scanBound).toEqual([true, true]);
    expect(scanLines[0]).toContain("not the cause");
    const { ran: plansBound, lines: planLines } = drive([
      [90_000, 40_000],
      [90_000, 40_000],
    ]);
    expect(plansBound).toEqual([true, false]);
    expect(planLines[0]).toContain("skipping the plan refresh");
  });

  test("the three cells of the shed gate", () => {
    // The gate is a UNION and this is its whole truth table, on one interval.
    //
    // CELL 1 — removing the plan stage makes the tick fit. 70 s of tick, 20 s
    // of plans: drop the rollup and the tick is 50 s, inside its interval.
    const fits: [number, number] = [70_000, 20_000];
    const c1 = drive([fits, fits]);
    expect(c1.ran).toEqual([true, false]);
    expect(c1.lines[0]).toContain("skipping the plan refresh");
    // CELL 2 — it does NOT fit without the rollup, but the rollup is the
    // dominant term. 150 s of tick, 80 s of plans, which is what a box deep
    // enough into swap to cost 80 s of rollup does to the scan as well: 150 −
    // 80 = 70 s, still over the 60 s interval, but shedding takes 53% off. The
    // gate that tested cell 1 alone refused this — the deepening swap case the
    // backoff exists for — and the tick loop's parent commit would have shed it.
    const dominant: [number, number] = [150_000, 80_000];
    const c2 = drive([dominant, dominant]);
    expect(c2.ran).toEqual([true, false]);
    expect(c2.lines[0]).toBe(
      "[plans] shed (tick 150.0 s > 60.0 s interval, " +
        "skipping the plan refresh on the next 1 tick)",
    );
    // CELL 3 — small AND removing it does not make the tick fit. 70.7 s of tick
    // behind a 0.7 s rollup: shedding saves 0.7 s of a 10.7 s overrun.
    const neither: [number, number] = [70_700, 700];
    const c3 = drive([neither, neither]);
    expect(c3.ran).toEqual([true, true]);
    expect(c3.shedTotal).toBe(0);
    expect(c3.lines).toEqual([
      "[plans] overrun (tick 70.7 s > 60.0 s interval, " +
        "plan refresh is not the cause — not shed)",
    ]);
  });

  test("a plan stage of exactly half the tick is dominant", () => {
    // `plans >= elapsed / 2`, not `>`: at exactly half, shedding halves the
    // tick, which is the largest saving cell 2 can describe — so the boundary
    // belongs on the shedding side. Both arms carry the SAME wall clock, so
    // nothing but the plan stage's share can be what decides them.
    expect(drive([[150_000, 75_000], [150_000, 75_000]]).ran).toEqual([true, false]);
    const under = drive([[150_000, 74_999], [150_000, 74_999]]);
    expect(under.ran).toEqual([true, true]);
    expect(under.lines[0]).toContain("not the cause");
  });

  test("a shed decision ends the overrun run, so the next one logs again", () => {
    // The once-per-run dedupe is cleared by a SHED decision too, not only by a
    // tick that fits — and nothing pinned that, so the line could be deleted
    // with the whole suite green. A box that stalls on its scan, then stalls on
    // its rollup, then stalls on its scan again is told about the second scan
    // run.
    const NEITHER: [number, number] = [70_700, 700];
    const SHEDS: [number, number] = [OVER, OVER_PLANS];
    const { lines } = drive([NEITHER, SHEDS, SHEDS, NEITHER]);
    //                       ^overrun ^shed  ^(shed tick) ^overrun AGAIN
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("not the cause");
    expect(lines[1]).toContain("skipping the plan refresh");
    expect(lines[2]).toContain("not the cause");
  });

  test("the shed is visible the moment it is decided, not one tick later", () => {
    // `endTick` arms the run at the BOTTOM of the tick that overran; `beginTick`
    // does not skip anything until the TOP of the next one. Between them — a
    // whole interval on the deployed loop — the count of skipped ticks is still
    // 0, so gating `/api/plans` on it reported a loop that was keeping up for
    // the first 60 s of every shed run.
    const { shedding, sheddingAfter, skippedSince } = drive(overs(4));
    // Tick 1 carries the refresh and overruns: nothing shed at its top...
    expect(shedding[0]).toBe(false);
    // ...and the decision is taken by its bottom.
    expect(sheddingAfter[0]).toBe(true);
    // The number the old gate read is still 0 right there, which IS the bug.
    expect(skippedSince[0]).toBe(0);
    // Ticks 2 and 4 are the shed ones; 3 carries the refresh again and clears
    // the flag at its top, before it has decided anything about itself.
    expect(shedding).toEqual([false, true, false, true]);
    expect(sheddingAfter).toEqual([true, true, true, true]);
  });

  test("`shedding` is false while the loop keeps up, at both ends of the tick", () => {
    // The other edge, and the one that keeps the flag from becoming permanent
    // furniture on the page: a healthy tick reports nothing at either end.
    const healthy = drive([[UNDER, UNDER_PLANS], [UNDER, UNDER_PLANS]]);
    expect(healthy.shedding).toEqual([false, false]);
    expect(healthy.sheddingAfter).toEqual([false, false]);
    // ...and a cell-3 overrun, which is not shed, does not raise it either.
    const scanBound = drive([[70_700, 700], [70_700, 700]]);
    expect(scanBound.sheddingAfter).toEqual([false, false]);
    // ...and a run that RECOVERS clears it — the edge back to null on the page,
    // which no persistently overrunning load can produce.
    const recovers = drive([
      [OVER, OVER_PLANS], // overrun -> arms 1 skip at the bottom
      [OVER, OVER_PLANS], // the shed tick, still inside the run
      [UNDER, UNDER_PLANS], // carries the refresh and fits: the run is over
    ]);
    expect(recovers.ran).toEqual([true, false, true]);
    expect(recovers.sheddingAfter).toEqual([true, true, false]);
  });

  test("a fresh run of scan-bound overruns logs again", () => {
    // The once-per-run dedupe is cleared by any other decision, so an operator
    // whose box recovers and stalls again is told the second time too.
    const SCAN_BOUND: [number, number] = [70_700, 700];
    const { lines } = drive([
      SCAN_BOUND,
      SCAN_BOUND,
      [UNDER, UNDER_PLANS],
      SCAN_BOUND,
      SCAN_BOUND,
    ]);
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(l).toContain("not the cause");
  });

  test("a scan-bound overrun leaves the doubling exactly where it was", () => {
    // It is evidence about the scan, not about the rollup, so it neither arms
    // the backoff nor resets it: the shed after it is the SECOND overrun's 2
    // ticks, not a first overrun's 1.
    const SCAN_BOUND: [number, number] = [70_700, 700];
    const { ran } = drive([
      [OVER, OVER_PLANS], // overrun #1 -> shed 1
      [OVER, OVER_PLANS], // (shed)
      SCAN_BOUND, //         no decision either way
      [OVER, OVER_PLANS], // overrun #2 -> shed 2, not 1
      [OVER, OVER_PLANS],
      [OVER, OVER_PLANS],
      [OVER, OVER_PLANS],
    ]);
    expect(ran).toEqual([true, false, true, true, false, false, true]);
  });

  test("a tick EXACTLY equal to its interval fits, and resets the backoff", () => {
    // The boundary `elapsedMs <= intervalMs`, pinned because `<` reads as
    // equally correct and is not: a tick that lands on the interval has kept up
    // — the next one is armed the moment it returns and nothing has slipped.
    // First half: it does not arm the backoff.
    expect(drive([[INTERVAL_MS, 500], [INTERVAL_MS, 500]]).ran).toEqual([true, true]);
    expect(drive([[INTERVAL_MS, 500]]).lines).toEqual([]);
    // Second half: it RESETS one, so the overrun after it sheds 1 and not 2.
    const { ran } = drive([
      [OVER, OVER_PLANS], // overrun #1 -> shed 1
      [OVER, OVER_PLANS], // (shed)
      [INTERVAL_MS, 500], // exactly the interval -> reset
      [OVER, OVER_PLANS], // -> shed 1 again, not 2
      [OVER, OVER_PLANS], // (shed)
      [OVER, OVER_PLANS],
    ]);
    expect(ran).toEqual([true, false, true, true, false, true]);
  });

  test("the page's two numbers: ticks shed so far, and ticks until the next refresh", () => {
    // What `/api/plans` renders. Read at the TOP of each tick, after
    // `beginTick` — which is where `server.ts` mirrors them.
    const { ran, skippedSince, nextIn } = drive(overs(8));
    expect(ran).toEqual([true, false, true, false, false, true, false, false]);
    // 0 on every tick that carries the refresh (which is what makes the field
    // null on the page), and counting up through a run of shed ones.
    expect(skippedSince).toEqual([0, 1, 0, 1, 2, 0, 1, 2]);
    // ...and "1" means the next tick runs it: the last shed tick of the 2-run
    // reads 1, and the tick after it did run.
    expect(nextIn).toEqual([1, 1, 1, 2, 1, 1, 4, 3]);
  });

  test("an interval of Infinity — `--interval 0` — never sheds", () => {
    // There is no second tick to shed and no interval to overrun, so the one
    // tick that runs must not log a decision nothing can act on.
    const { ran, lines, shedTotal } = drive(overs(3), Infinity);
    expect(ran).toEqual([true, true, true]);
    expect(lines).toEqual([]);
    expect(shedTotal).toBe(0);
  });

  test("the trigger is the tick's own interval, not a fixed number of seconds", () => {
    // A 2.07 s tick, 1.5 s of it the plan stage, is healthy on the deployed 60 s
    // interval and a shed-able overrun on a 1 s one — the same tick, two
    // verdicts, from the interval alone. Nothing here is written against
    // `PLAN_ROLLUP_BUDGET_MS`.
    const tick: [number, number] = [UNDER, 1_500];
    expect(drive([tick, tick], 1_000).ran).toEqual([true, false]);
    expect(drive([tick, tick], INTERVAL_MS).ran).toEqual([true, true]);
  });
});

describe("`--interval 0`: one tick, no loop, no shed", () => {
  test("the single tick logs no shed decision", async () => {
    // `intervalMinutes: 0` makes the tick interval 0 ms, so EVERY tick is
    // longer than it — the backoff has to be told there is no interval, or the
    // one-shot server prints a shed decision about a loop that does not exist.
    const dir = mkdtempSync(join(tmpdir(), "claude-usage-tickloop0-"));
    const store = new SqliteStore(join(dir, "tick.db"), { host: "test-host" });
    seedPlanStore(store);
    const logged: string[] = [];
    const realLog = console.log;
    console.log = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    try {
      const srv = await startServer({
        store,
        port: 0,
        host: "127.0.0.1",
        roots: [],
        planDir: writePlanDir(dir),
        rateLimitsDir: join(dir, "no-ratelimits"),
        heartbeatPath: null,
        intervalMinutes: 0,
      });
      srv.stop();
    } finally {
      console.log = realLog;
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
    expect(logged.filter((l) => l.startsWith("[plans] shed ("))).toEqual([]);
    // ...and the plan refresh DID run on that one tick.
    expect(logged.some((l) => l.startsWith("[plans] "))).toBe(true);
  });
});

/**
 * THE WIRING, on the real server: an ingest tick made to overrun its own
 * interval BECAUSE OF THE PLAN STAGE, and what `/metrics`, the log and
 * `/api/plans` then say.
 *
 * `intervalMinutes` is multiplied by 60_000 and never rounded, so a fraction is
 * the seam — the timer under test is the deployed one, with no test-only option
 * in production code.
 *
 * WHERE THE BURN GOES IS THE WHOLE POINT, and it is why the store below is a
 * subclass rather than the burn sitting in `onIngest`. The shed arms only when
 * `elapsed − plans <= interval`, so a tick made long by the ingest callback
 * (which is the WARM stage) must NOT shed — that is the scan-bound case, pinned
 * in the unit suite. To exercise the shed on the real server the plan stage
 * itself has to be the expensive one, so each stage gets its own burn through a
 * store method only that stage calls:
 *
 *   * `pipelineLedgerInput` — `PlanRollupIndex.refresh` and `/api/pipeline`, and
 *     this test hits no such route: one call per PLAN stage.
 *   * `count` — `runIngest`'s own row count, inside the pass `scanMs` measures.
 *
 * The result is a tick of roughly `SCAN_BURN + WARM_BURN + PLAN_BURN` that is
 * over its interval, and about `SCAN_BURN + WARM_BURN` — comfortably inside it —
 * once the plan stage is shed. Which is the production shape (10.6 scan + 2.8
 * warm + 80.5 plans against a 60 s interval), three orders of magnitude down.
 */
describe("an overrunning tick on the real server", () => {
  const INTERVAL_MS = 500;
  /** In `store.count()`, so it lands inside `scanMs`. */
  const SCAN_BURN_MS = 20;
  /** In `onIngest`, so it lands inside `warmMs`. */
  const WARM_BURN_MS = 40;
  /** In `store.pipelineLedgerInput()`, so it lands inside `plansMs`. */
  const PLAN_BURN_MS = 500;

  /**
   * The real store, with one stage's worth of wall clock added to two methods
   * that belong to one stage each — and a call count for both, because "the
   * stage ran" is an operation, not a duration.
   */
  class BurningStore extends SqliteStore {
    scanCalls = 0;
    planCalls = 0;
    override count(): number {
      this.scanCalls++;
      Bun.sleepSync(SCAN_BURN_MS);
      return super.count();
    }
    override pipelineLedgerInput(
      sinceIso: string,
      opts: { repoPaths?: Record<string, string> } = {},
    ): ReturnType<SqliteStore["pipelineLedgerInput"]> {
      this.planCalls++;
      Bun.sleepSync(PLAN_BURN_MS);
      return super.pipelineLedgerInput(sinceIso, opts);
    }
  }

  let dir: string;
  let store: BurningStore;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let base = "";
  /** `Date.now()` at the top of every tick's `onIngest` — one entry per TICK. */
  const tickStarts: number[] = [];
  /**
   * `store.planCalls` as each tick's `onIngest` saw it — one entry per tick,
   * read BEFORE that tick's plan stage. Tick `i` carried the refresh exactly
   * when entry `i+1` is larger than entry `i`, which is how the assertions below
   * name a tick shed without racing a scrape against it.
   */
  const planCallsAtTick: number[] = [];
  /**
   * One entry per `/metrics` scrape taken while the loop ran: the stage labels
   * that carried a sample, the shed counter, and the scan/warm readings.
   * Scraped across several ticks because which state a single scrape lands on is
   * a race — the point is that BOTH states occur.
   */
  const scrapes: Array<{
    stages: string[];
    shed: number | null;
    scanMs: number;
    warmMs: number;
  }> = [];
  /** Everything the server logged while the loop ran — the shed decisions. */
  const logged: string[] = [];
  /** `/api/plans` bodies, scraped alongside `/metrics`. */
  const planShedFields: Array<{ skippedTicks: number; nextRefreshInTicks: number } | null> = [];
  /**
   * The same `shed` field paired with a shed COUNTER read strictly after it.
   * The pair is what dates the field: a non-null `shed` beside a counter still
   * at 0 is a run that has been decided and has not yet skipped anything.
   */
  const shedPairs: Array<{
    shed: { skippedTicks: number; nextRefreshInTicks: number } | null;
    shedTotalAfter: number;
  }> = [];
  const realLog = console.log;

  beforeAll(async () => {
    console.log = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
      realLog(...args);
    };
    dir = mkdtempSync(join(tmpdir(), "claude-usage-tickloop-"));
    store = new BurningStore(join(dir, "tick.db"), { host: "test-host" });
    seedPlanStore(store);
    const planDir = writePlanDir(dir);
    const root = join(dir, "roots");
    mkdirSync(root, { recursive: true });
    const writeRow = (n: number) =>
      writeFileSync(
        join(root, `a${n}.jsonl`),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-09-01T10:00:00.000Z",
          cwd: "/Users/pro/app",
          sessionId: "tickloop-sess",
          requestId: `req_TL${n}`,
          message: {
            id: `TL${n}`,
            model: "claude-opus-4-8",
            usage: { input_tokens: 10, output_tokens: 2 },
          },
        }) + "\n",
      );
    writeRow(0);
    srv = await startServer({
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [root],
      planDir,
      rateLimitsDir: join(dir, "no-ratelimits"),
      heartbeatPath: null,
      intervalMinutes: INTERVAL_MS / 60_000,
      // Every tick: this suite pins the SHED, and the cadence would put four
      // unrelated skipped ticks between each pair of shed decisions.
      plansEveryNTicks: 1,
      onIngest: () => {
        tickStarts.push(Date.now());
        planCallsAtTick.push(store.planCalls);
        Bun.sleepSync(WARM_BURN_MS);
      },
    });
    base = `http://127.0.0.1:${srv.port}`;
    // Long enough for two decisions and the 1- and 2-tick shed runs behind
    // them — three skipped ticks against two lines, which is the count the
    // "one line per DECISION" test needs: ~0.8 s per tick that carries the
    // refresh, ~0.4 s per shed one, and a cold boot tick ahead of both.
    const until = Date.now() + 7_000;
    while (Date.now() < until) {
      // `/api/plans` FIRST and `/metrics` after it, which is what makes the
      // pair below sound: the shed counter only ever goes up, so a counter read
      // AFTER the payload bounds what it was when the payload was built. The
      // other order would let a tick land between the two and turn a stale 0
      // into evidence.
      const plans = (await (await fetch(base + "/api/plans")).json()) as {
        shed: { skippedTicks: number; nextRefreshInTicks: number } | null;
      };
      const text = await (await fetch(base + "/metrics")).text();
      const stages = Object.fromEntries(
        [...text.matchAll(/^claudeusage_tick_stage_seconds\{stage="(\w+)"\} (\S+)$/gm)].map(
          (m) => [m[1]!, Number(m[2]) * 1000],
        ),
      );
      const shedM = /^claudeusage_tick_stage_shed_total\{stage="plans"\} (\S+)$/m.exec(text);
      scrapes.push({
        stages: Object.keys(stages).sort(),
        shed: shedM ? Number(shedM[1]) : null,
        scanMs: stages.scan ?? -1,
        warmMs: stages.warm ?? -1,
      });
      planShedFields.push(plans.shed);
      shedPairs.push({
        shed: plans.shed,
        shedTotalAfter: shedM ? Number(shedM[1]) : -1,
      });
      await new Promise((r) => setTimeout(r, 100));
    }
  }, 40_000);

  afterAll(() => {
    console.log = realLog;
    srv.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("consecutive ticks are a whole interval apart, not back-to-back", () => {
    expect(tickStarts.length).toBeGreaterThanOrEqual(3);
    const gaps = tickStarts.slice(1).map((t, i) => t - tickStarts[i]!);
    for (const gap of gaps) {
      // Under `setInterval` the next tick was already due when this one
      // returned, so the gap was the tick's own cost and the loop was never
      // free. The chain adds a whole interval to that — measured from the START
      // of `onIngest`, so the floor is the interval plus what the tick spends
      // after the callback, which on a SHED tick is almost nothing.
      expect(gap).toBeGreaterThanOrEqual(INTERVAL_MS - 50);
    }
  });

  test("a shed tick publishes NO plan stage — not a 0 ms one", () => {
    // The plan stage is what makes this tick overrun, so the backoff sheds from
    // tick 2 on and the scrapes cover both states. A 0 s `plans` sample would
    // read as a rollup that ran and cost nothing, which is the reading this
    // omission avoids.
    const shedScrapes = scrapes.filter((s) => !s.stages.includes("plans"));
    expect(shedScrapes.length).toBeGreaterThan(0);
    for (const s of shedScrapes) expect(s.stages).toEqual(["prepass", "scan", "warm"]);
    // ...and a tick that DID carry the refresh still publishes all four.
    const ranScrapes = scrapes.filter((s) => s.stages.includes("plans"));
    expect(ranScrapes.length).toBeGreaterThan(0);
    for (const s of ranScrapes) {
      expect(s.stages).toEqual(["plans", "prepass", "scan", "warm"]);
    }
  });

  test("a shed tick still runs the SCAN and the warm stage", () => {
    // The shed drops ONE stage. Three ways of saying the other two ran, because
    // a stage's absence is exactly what a wrong shed would look like:
    //
    //   * the reported durations still carry both burns;
    //   * `store.count()` — inside `runIngest`, so scan-only — was called on
    //     every tick, while the plan stage's own store call was not;
    //   * and the scan did real WORK on a shed tick: more ticks ingested a new
    //     row than ran the plan stage, so by pigeonhole at least one shed tick
    //     ingested one.
    const shedScrapes = scrapes.filter((s) => !s.stages.includes("plans"));
    expect(shedScrapes.length).toBeGreaterThan(0);
    for (const s of shedScrapes) {
      expect(s.scanMs).toBeGreaterThanOrEqual(SCAN_BURN_MS);
      expect(s.warmMs).toBeGreaterThanOrEqual(WARM_BURN_MS);
    }
    // TWICE per tick: `runIngest` counts rows before the pass and again after
    // it. What matters is the multiplier is the TICK count and not the
    // plan-stage count — a shed that took the scan with it would land short.
    expect(store.scanCalls).toBe(tickStarts.length * 2);
    expect(store.planCalls).toBeLessThan(tickStarts.length);
    // ...and named per TICK rather than per scrape: at least one tick did not
    // advance the plan stage's own store call, and the scan's did advance
    // across it.
    const shedTicks = planCallsAtTick
      .slice(0, -1)
      .filter((n, i) => planCallsAtTick[i + 1] === n);
    expect(shedTicks.length).toBeGreaterThanOrEqual(1);
  });

  test("the shed counter counts every skipped tick, monotonically", () => {
    const sheds = scrapes.map((s) => s.shed);
    expect(sheds.every((n) => n !== null)).toBe(true);
    expect(sheds.at(-1)!).toBeGreaterThanOrEqual(1);
    for (let i = 1; i < sheds.length; i++) {
      expect(sheds[i]!).toBeGreaterThanOrEqual(sheds[i - 1]!);
    }
    // The counter is TICKS, not decisions, and this run has more of the first
    // than the second — which is the whole reason the two are separate numbers.
    const shedLines = logged.filter((l) => l.startsWith("[plans] shed ("));
    expect(sheds.at(-1)!).toBeGreaterThanOrEqual(shedLines.length);
  });

  test("the server logs ONE line per shed decision, not one per skipped tick", () => {
    // The operator's only warning that the plan page has gone stale on purpose,
    // and the one thing about the shed that is not on `/metrics`. Pinned HERE on
    // the counts, not just the shape: the tick passes the plan stage's own
    // duration to `endTick`, and a wiring that passed a constant instead would
    // let every skipped tick log its own line.
    const shedLines = logged.filter((l) => l.startsWith("[plans] shed ("));
    expect(shedLines.length).toBeGreaterThanOrEqual(2);
    for (const line of shedLines) {
      // The interval is read off the constant, not typed in: the two spellings
      // drifted apart the moment the harness was retuned.
      expect(line).toMatch(
        new RegExp(
          `^\\[plans\\] shed \\(tick \\d+\\.\\d s > ${(INTERVAL_MS / 1000).toFixed(1)} s interval, ` +
            "skipping the plan refresh on the next \\d+ ticks?\\)$",
        ),
      );
    }
    // Decisions against skipped ticks. `lines < skipped` is NOT the assertion,
    // and it flaked as one: the k-th line is printed at the BOTTOM of the tick
    // that decides on it, before any of the ticks it arms have gone without, so
    // the two are momentarily equal at k = 3 (three lines, 1 + 2 skipped) and
    // the window ended there about one run in three. The deterministic form is
    // the doubling itself — by the time line k has been printed, 2^(k-1) − 1
    // ticks have already been skipped, and one line per skipped TICK instead of
    // per decision inflates k far past what its own counter could support.
    const skipped = scrapes.at(-1)!.shed!;
    expect(skipped).toBeGreaterThanOrEqual(2);
    expect(skipped).toBeGreaterThanOrEqual(2 ** (shedLines.length - 1) - 1);
  });

  test("`/api/plans` says the rollup is stale ON PURPOSE", () => {
    // The shed's user-visible cost, and the field that stops "Rolled up 17
    // minutes ago on the ingest tick" reading as a dead loop. Null while the
    // loop is keeping up, so the healthy page carries nothing extra.
    const shedding = planShedFields.filter((s) => s !== null);
    expect(shedding.length).toBeGreaterThan(0);
    for (const s of shedding) {
      // `skippedTicks` is 0 for the first interval of a run — the decision is
      // taken at the bottom of a tick and the first skip happens at the top of
      // the next one — so the floor here is 0, and "the run has been decided"
      // is the assertion below, not this one.
      expect(s!.skippedTicks).toBeGreaterThanOrEqual(0);
      expect(s!.nextRefreshInTicks).toBeGreaterThanOrEqual(1);
    }
    // ...and at least one scrape saw a run that had skipped nothing YET: a
    // non-null `shed` beside a shed counter, read strictly after it, still at
    // 0. Gated on `skippedSinceRefresh > 0` that state is unreachable by
    // construction, and the page reported "keeping up" for a whole interval
    // after the loop had committed to shedding.
    const armedButNotYetSkipped = shedPairs.filter(
      (p) => p.shed !== null && p.shedTotalAfter === 0,
    );
    expect(armedButNotYetSkipped.length).toBeGreaterThan(0);
    // The run is named in full while it is in that state: nothing skipped, and
    // the refresh more than one tick away.
    for (const p of armedButNotYetSkipped) {
      expect(p.shed!.skippedTicks).toBe(0);
      expect(p.shed!.nextRefreshInTicks).toBeGreaterThanOrEqual(2);
    }
    // ...and once the run has started it does NOT go null again, because the
    // overrun here never stops. Every plan tick in this harness overruns, so
    // the refresh tick that ends one run arms the next at its own bottom, and
    // the only window in which the loop is not shedding is INSIDE that
    // synchronous tick — when `Bun.serve` cannot answer at all. Gated on
    // `skippedSinceRefresh > 0` the field went null for that whole tick AND the
    // interval after it: a page reporting a healthy loop between two shed runs
    // that never stopped. The edge back to null is a recovery, and a recovery
    // is what the unit suite drives (`shedding` is false while the loop keeps
    // up) — it cannot be produced by a load that never lets up.
    const firstShed = planShedFields.findIndex((s) => s !== null);
    expect(firstShed).toBeGreaterThanOrEqual(0);
    // ...over a slice long enough to have covered several ticks, or `every`
    // would be the vacuous shape its `some` predecessor was.
    expect(planShedFields.length - firstShed).toBeGreaterThanOrEqual(5);
    expect(planShedFields.slice(firstShed).every((s) => s !== null)).toBe(true);
  });

  test("the plan page can still say how old its rollup is", async () => {
    // `/api/plans` keeps serving the last rollup, and `refreshedAt` is what the
    // page renders as "Rolled up N ago on the ingest tick" (`plansview.ts`). A
    // GUARD, not a pin of the shed: it says the payload survives a shed tick
    // intact, which is what the `shed` field above is rendered beside.
    const payload = (await (await fetch(base + "/api/plans")).json()) as {
      refreshedAt: string | null;
      plans: unknown[];
    };
    expect(payload.refreshedAt).not.toBeNull();
    expect(Date.parse(payload.refreshedAt!)).toBeLessThanOrEqual(Date.now());
    expect(payload.plans.length).toBeGreaterThan(0);
  });
});

/**
 * A THROW THAT ESCAPES THE TICK BODY ALTOGETHER, on the real server — the case
 * `startTickLoop`'s catch exists for, and what the deployed loop then reports.
 *
 * Two test-side injections, both needed and neither a production change,
 * because the tick body is well defended: every store call on it sits inside a
 * `try` that logs and swallows. The one seam that is not is the tick's OWN
 * catch — `console.error("ingest failed:", err)` runs outside every try above
 * it — so this arms a throwing `console.error` for exactly that message and
 * makes `onIngest` throw to reach it. That is an EPIPE on a service job whose
 * log pipe has closed, on a tick whose callback had already failed; the point
 * is where the throw LANDS, which is after the ingest block and before the plan
 * stage.
 *
 * The loop's own report (`ingest tick threw:`) must not throw: it runs inside
 * `fire`'s catch, and a throw there leaves the timer callback and Bun exits the
 * process.
 */
describe("a throw out of the whole tick on the real server", () => {
  const INTERVAL_MS = 400;
  let dir: string;
  let store: SqliteStore;
  let srv: Awaited<ReturnType<typeof startServer>>;
  /**
   * Both injections are off until `startServer` has returned. The BOOT tick is
   * called directly, not through the loop, so a throw out of it would reject
   * `startServer` rather than exercise anything.
   */
  let armed = false;
  /** Ticks whose `onIngest` ran with the injections armed. */
  let throwingTicks = 0;
  /**
   * One entry per scrape that no tick landed inside — the tick count is read
   * before AND after the fetch and a scrape that saw them differ is discarded,
   * which is what lets the error count be pinned exactly rather than bounded.
   */
  const reads: Array<{ ticks: number; errors: number; plansSample: string | null }> = [];
  const stderr: string[] = [];
  const realError = console.error;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "claude-usage-tickthrow-"));
    store = new SqliteStore(join(dir, "throw.db"), { host: "test-host" });
    seedPlanStore(store);
    const planDir = writePlanDir(dir);
    const root = join(dir, "roots");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "a0.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-09-01T10:00:00.000Z",
        cwd: "/Users/pro/app",
        sessionId: "tickthrow-sess",
        requestId: "req_TT0",
        message: {
          id: "TT0",
          model: "claude-opus-4-8",
          usage: { input_tokens: 10, output_tokens: 2 },
        },
      }) + "\n",
    );
    console.error = (...args: unknown[]) => {
      stderr.push(args.map(String).join(" "));
      if (armed && String(args[0]) === "ingest failed:") throw new Error("stderr is gone");
    };
    srv = await startServer({
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [root],
      planDir,
      rateLimitsDir: join(dir, "no-ratelimits"),
      heartbeatPath: null,
      intervalMinutes: INTERVAL_MS / 60_000,
      onIngest: () => {
        if (!armed) return;
        throwingTicks++;
        throw new Error("onIngest blew up");
      },
    });
    const base = `http://127.0.0.1:${srv.port}`;
    armed = true;
    const until = Date.now() + 3_000;
    while (Date.now() < until) {
      const before = throwingTicks;
      const text = await (await fetch(base + "/metrics")).text();
      if (throwingTicks === before) {
        reads.push({
          ticks: before,
          errors: Number(/^claudeusage_ingest_errors_total (\d+)$/m.exec(text)![1]),
          plansSample:
            /^claudeusage_tick_stage_seconds\{stage="plans"\} (\S+)$/m.exec(text)?.[1] ?? null,
        });
      }
      await new Promise((r) => setTimeout(r, 40));
    }
  }, 40_000);

  afterAll(() => {
    armed = false;
    console.error = realError;
    srv.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("a throw out of the tick moves the error counter, and the loop keeps ticking", () => {
    // Two increments per tick here, and that is the pin: one from the tick's
    // own catch (the callback threw) and one from the loop's, for the throw that
    // then escaped the whole tick. Without the second, a tick lost from its
    // ingest catch onwards moved nothing on `/metrics` at all — the failure was
    // in the log and nowhere else, and `time() - last_success` beside a flat
    // error count is exactly the pair that was supposed to catch it.
    expect(throwingTicks).toBeGreaterThanOrEqual(3);
    expect(reads.filter((r) => r.ticks >= 1).length).toBeGreaterThanOrEqual(3);
    for (const r of reads) expect(r.errors).toBe(2 * r.ticks);
    // ...and the loop survived every one of them: the ticks kept coming, which
    // is what the counter is counting.
    expect(reads.at(-1)!.ticks).toBeGreaterThanOrEqual(3);
  });

  test("a tick that threw publishes NO plan stage — not the top-of-tick 0", () => {
    // The throw lands after the ingest block and BEFORE the plan stage, so the
    // only thing that has ever written `plansMs` on this tick is the reset at
    // the top. Published, that 0 reads as a rollup that ran and cost nothing —
    // a stage that is not merely fast but absent, on a tick that did not finish.
    const afterThrow = reads.filter((r) => r.ticks >= 1);
    expect(afterThrow.length).toBeGreaterThanOrEqual(3);
    for (const r of afterThrow) expect(r.plansSample).toBeNull();
    // ...and the throw really is the reason: the BOOT tick ran with the
    // injections off, and every scrape taken before the first throwing tick
    // carries the sample it wrote.
    const beforeThrow = reads.filter((r) => r.ticks === 0);
    for (const r of beforeThrow) expect(r.plansSample).not.toBeNull();
  });

  test("the throw is reported once per tick, through the loop's own channel", () => {
    // `startTickLoop`'s default reporter is replaced by `server.ts`, so this is
    // what says the replacement still reports rather than swallowing.
    const reported = stderr.filter((l) => l.startsWith("ingest tick threw:"));
    expect(reported.length).toBe(throwingTicks);
    expect(reported[0]).toContain("stderr is gone");
  });
});

/**
 * The `plansEveryNTicks` cadence in front of the shed. A spy stands in for
 * `PlanShedBackoff` so "a cadence-skipped tick never reaches the shed" is an
 * observed call log, not an inference from the outcome.
 */
describe("PlanCadence: every Nth tick, composed with the shed", () => {
  class SpyShed {
    calls: string[] = [];
    /** What `beginTick` answers — true = the shed lets the tick run. */
    answers: boolean[] = [];
    beginTick(): boolean {
      this.calls.push("begin");
      return this.answers.shift() ?? true;
    }
    endTick(_elapsedMs: number, plansMs: number | null): string | null {
      this.calls.push(`end:${plansMs === null ? "null" : "ran"}`);
      return null;
    }
    readonly nextRefreshInTicks = 1;
    readonly shedTotal = 0;
    readonly shedding = false;
  }
  /** Drive `n` ticks; returns which ticks (1-based) ran plans, and the spy. */
  const drive = (everyN: number, n: number, answers: boolean[] = []) => {
    const spy = new SpyShed();
    spy.answers = answers;
    const cadence = new PlanCadence(everyN, spy);
    const ran: number[] = [];
    const callsPerTick: string[][] = [];
    for (let t = 1; t <= n; t++) {
      const before = spy.calls.length;
      const run = cadence.beginTick();
      if (run) ran.push(t);
      cadence.endTick(1000, run ? 10 : null);
      callsPerTick.push(spy.calls.slice(before));
    }
    return { ran, callsPerTick, spy };
  };

  test("the default is 5", () => {
    expect(DEFAULT_PLANS_EVERY_N_TICKS).toBe(5);
  });

  test("N = 5 runs plans on ticks 1, 6, 11 and skips 2-5, 7-10", () => {
    expect(drive(5, 12).ran).toEqual([1, 6, 11]);
  });

  test("the boot tick always runs plans, whatever N is", () => {
    for (const n of [1, 2, 5, 60]) expect(drive(n, 1).ran).toEqual([1]);
  });

  test("N = 1 is every tick — the behaviour before the cadence", () => {
    expect(drive(1, 6).ran).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test("a cadence-skipped tick calls neither beginTick nor endTick", () => {
    const { callsPerTick } = drive(5, 11);
    for (const t of [2, 3, 4, 5, 7, 8, 9, 10]) expect(callsPerTick[t - 1]).toEqual([]);
    for (const t of [1, 6, 11]) expect(callsPerTick[t - 1]).toEqual(["begin", "end:ran"]);
  });

  test("shed skips are spent only on ticks that would have run plans", () => {
    // The shed says "skip" on its second and third consultations. Those are
    // the due ticks 6 and 11 (tick 1 is consulted first and answered true), so
    // the stage next runs on 16 — not on 4, which a shed counting every tick
    // would have reached after spending its skips on ticks 2 and 3.
    const { ran, spy } = drive(5, 16, [true, false, false]);
    expect(ran).toEqual([1, 16]);
    // A shed due tick still reaches `endTick`, with null — the shed's own
    // "this tick decided nothing" contract.
    expect(spy.calls).toEqual([
      "begin", "end:ran", "begin", "end:null", "begin", "end:null", "begin", "end:ran",
    ]);
  });

  test("with the real backoff, a shed decision skips due ticks, not cadence ticks", () => {
    // 60 s interval; tick 1 runs plans and overruns because of them (cell 1),
    // so the backoff arms ONE skip. That skip lands on tick 4 (the next due
    // tick at N = 3), and plans run again on tick 7.
    const shed = new PlanShedBackoff(60_000);
    const cadence = new PlanCadence(3, shed);
    const ran: number[] = [];
    for (let t = 1; t <= 8; t++) {
      const run = cadence.beginTick();
      if (run) ran.push(t);
      cadence.endTick(t === 1 ? 70_000 : 5_000, run ? (t === 1 ? 20_000 : 1_000) : null);
    }
    expect(ran).toEqual([1, 7]);
    expect(shed.shedTotal).toBe(1);
  });

  test("a non-integer, zero or negative N is refused", () => {
    const spy = new SpyShed();
    for (const bad of [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new PlanCadence(bad, spy)).toThrow(/positive integer/);
    }
  });
});

/**
 * THE WIRING on the real server: `plansEveryNTicks` from `startServer` reaches
 * the tick. Same seam as the overrun suite above — a fractional
 * `intervalMinutes` — and the same marker for "the plan stage ran":
 * `pipelineLedgerInput`, which only `PlanRollupIndex.refresh` calls here.
 */
describe("plansEveryNTicks on the real server", () => {
  class CountingStore extends SqliteStore {
    planCalls = 0;
    override pipelineLedgerInput(
      sinceIso: string,
      opts: { repoPaths?: Record<string, string> } = {},
    ): ReturnType<SqliteStore["pipelineLedgerInput"]> {
      this.planCalls++;
      return super.pipelineLedgerInput(sinceIso, opts);
    }
  }
  /**
   * Run the server until `ticks` ticks have completed, and return which ticks
   * (1-based) ran the plans stage, plus the stage labels on the `/metrics`
   * scrape taken right after boot.
   */
  const run = async (plansEveryNTicks: number | undefined, ticks: number) => {
    const dir = mkdtempSync(join(tmpdir(), "claude-usage-cadence-"));
    const store = new CountingStore(join(dir, "tick.db"), { host: "test-host" });
    seedPlanStore(store);
    const root = join(dir, "roots");
    mkdirSync(root, { recursive: true });
    /** `store.planCalls` at each tick's `onIngest`, before its plan stage. */
    const atTick: number[] = [];
    try {
      const srv = await startServer({
        store,
        port: 0,
        host: "127.0.0.1",
        roots: [root],
        planDir: writePlanDir(dir),
        rateLimitsDir: join(dir, "no-ratelimits"),
        heartbeatPath: null,
        intervalMinutes: 50 / 60_000,
        ...(plansEveryNTicks !== undefined ? { plansEveryNTicks } : {}),
        onIngest: () => {
          atTick.push(store.planCalls);
        },
      });
      // The boot tick ran synchronously inside `startServer`.
      const bootText = await (await fetch(`http://127.0.0.1:${srv.port}/metrics`)).text();
      const bootStages = [
        ...bootText.matchAll(/^claudeusage_tick_stage_seconds\{stage="(\w+)"\}/gm),
      ].map((m) => m[1]!);
      const until = Date.now() + 15_000;
      while (atTick.length < ticks + 1 && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 20));
      }
      srv.stop();
      // Tick i ran the stage iff the counter moved between its `onIngest` and
      // the next tick's.
      const ran: number[] = [];
      for (let i = 0; i + 1 < atTick.length && i < ticks; i++) {
        if (atTick[i + 1]! > atTick[i]!) ran.push(i + 1);
      }
      return { ran, bootStages, observed: Math.min(atTick.length - 1, ticks) };
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("the default cadence runs the boot tick, then every 5th", async () => {
    const r = await run(undefined, 11);
    expect(r.observed).toBe(11);
    expect(r.ran).toEqual([1, 6, 11]);
    // ...and the boot tick's plan stage is on the scrape.
    expect(r.bootStages).toContain("plans");
  }, 20_000);

  test("plansEveryNTicks: 3 is read from the server options", async () => {
    const r = await run(3, 7);
    expect(r.observed).toBe(7);
    expect(r.ran).toEqual([1, 4, 7]);
  }, 20_000);

  test("plansEveryNTicks: 1 runs plans on every tick", async () => {
    const r = await run(1, 4);
    expect(r.observed).toBe(4);
    expect(r.ran).toEqual([1, 2, 3, 4]);
  }, 20_000);
});

/**
 * What the shed SERVES under the cadence (fix round 1 of #309): the backoff
 * counts due ticks, and everything `/api/plans` and the log say is in real
 * ticks. Driven on the real backoff behind the real cadence, with every tick
 * that runs the stage overrunning because of it (cell 1 of `PlanShedBackoff`).
 */
describe("the shed under the cadence, in real ticks", () => {
  /** Drive `n` ticks; per tick, what the cadence serves after both ends. */
  const drive = (everyN: number, n: number) => {
    const shed = new PlanShedBackoff(60_000, everyN);
    const cadence = new PlanCadence(everyN, shed);
    const ran: number[] = [];
    const lines: string[] = [];
    const after: Array<{ since: number; next: number }> = [];
    for (let t = 1; t <= n; t++) {
      const run = cadence.beginTick();
      if (run) ran.push(t);
      const line = cadence.endTick(run ? 70_000 : 5_000, run ? 20_000 : null);
      if (line) lines.push(`${t}: ${line}`);
      after.push({ since: cadence.ticksSinceRefresh, next: cadence.nextRefreshInTicks });
    }
    return { ran, lines, after, shed, cadence };
  };

  test("N = 5: served counts are the real distances to the last and next run", () => {
    const { ran, after } = drive(5, 40);
    for (let c = 1; c <= 40; c++) {
      const last = Math.max(...ran.filter((r) => r <= c));
      const nextRun = ran.find((r) => r > c);
      expect({ c, since: after[c - 1]!.since }).toEqual({ c, since: c - last });
      if (nextRun !== undefined) {
        expect({ c, next: after[c - 1]!.next }).toEqual({ c, next: nextRun - c });
      }
    }
  });

  test("N = 1: the served counts are exactly the backoff's own", () => {
    const shed = new PlanShedBackoff(60_000);
    const cadence = new PlanCadence(1, shed);
    for (let t = 1; t <= 40; t++) {
      const run = cadence.beginTick();
      expect(cadence.ticksSinceRefresh).toBe(shed.skippedSinceRefresh);
      expect(cadence.nextRefreshInTicks).toBe(shed.nextRefreshInTicks);
      cadence.endTick(70_000, run ? 20_000 : null);
      expect(cadence.ticksSinceRefresh).toBe(shed.skippedSinceRefresh);
      expect(cadence.nextRefreshInTicks).toBe(shed.nextRefreshInTicks);
    }
  });

  test("the shed log line names the real tick distance to the next refresh", () => {
    const { lines } = drive(5, 12);
    // Decided at the bottom of tick 1; due tick 6 is shed; tick 11 runs.
    expect(lines[0]).toBe(
      "1: [plans] shed (tick 70.0 s > 60.0 s interval, skipping the plan refresh " +
        "on the next 1 due tick, next refresh in 10 ticks)",
    );
  });

  test("the cap is the fewest due-tick skips that keep the gap at 17+ ticks", () => {
    // N = 5: skips ramp 1, 2, then cap at 3, so the gaps are 10, 15, 20, 20.
    const { ran } = drive(5, 90);
    expect(ran).toEqual([1, 11, 26, 46, 66, 86]);
    expect([1, 2, 5, 8, 9, 17, 18, 60].map((n) => tickloopModule.maxPlanShedSkips(n))).toEqual([
      16, 8, 3, 2, 1, 1, 1, 1,
    ]);
    // N = 1 is the cap it always was.
    expect(tickloopModule.maxPlanShedSkips(1)).toBe(MAX_PLAN_SHED_TICKS);
  });
});

/**
 * The same, served by the REAL server on the DEFAULT cadence: `/api/plans`
 * `shed` and the `/metrics` plans-stage gauge, read between ticks and checked
 * against which ticks actually ran the stage.
 */
describe("the default cadence on the real server, under a shed", () => {
  const PLAN_BURN_MS = 120;
  class BurningPlanStore extends SqliteStore {
    planCalls = 0;
    override pipelineLedgerInput(
      sinceIso: string,
      opts: { repoPaths?: Record<string, string> } = {},
    ): ReturnType<SqliteStore["pipelineLedgerInput"]> {
      this.planCalls++;
      Bun.sleepSync(PLAN_BURN_MS);
      return super.pipelineLedgerInput(sinceIso, opts);
    }
  }
  /** One between-ticks reading: ticks completed, the shed field, plans gauge present. */
  const samples: Array<{
    c: number;
    shed: { skippedTicks: number; nextRefreshInTicks: number } | null;
    plansGauge: boolean;
  }> = [];
  /** 1-based ticks that ran the plan stage. */
  const ran: number[] = [];
  /** `[plans] shed` decision lines, each with the ticks completed when it was logged. */
  const shedLines: Array<{ c: number; line: string }> = [];

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-usage-cadence-shed-"));
    const store = new BurningPlanStore(join(dir, "tick.db"), { host: "test-host" });
    seedPlanStore(store);
    const root = join(dir, "roots");
    mkdirSync(root, { recursive: true });
    const atTick: number[] = [];
    // The decision line is logged at the bottom of the tick, after `onIngest`
    // has recorded it, so `atTick.length` is the tick that decided.
    const realLog = console.log;
    console.log = (...args: unknown[]) => {
      const line = args.map(String).join(" ");
      if (line.startsWith("[plans] shed")) shedLines.push({ c: atTick.length, line });
    };
    try {
      const srv = await startServer({
        store,
        port: 0,
        host: "127.0.0.1",
        roots: [root],
        planDir: writePlanDir(dir),
        rateLimitsDir: join(dir, "no-ratelimits"),
        heartbeatPath: null,
        // 40 ms: a tick that runs the 120 ms plan stage overruns it.
        intervalMinutes: 40 / 60_000,
        onIngest: () => {
          atTick.push(store.planCalls);
        },
      });
      const base = `http://127.0.0.1:${srv.port}`;
      const until = Date.now() + 15_000;
      while (atTick.length < 30 && Date.now() < until) {
        const before = atTick.length;
        const plans = (await (await fetch(base + "/api/plans")).json()) as {
          shed: { skippedTicks: number; nextRefreshInTicks: number } | null;
        };
        const text = await (await fetch(base + "/metrics")).text();
        // Both reads between the same two ticks, or the pair says nothing.
        if (atTick.length === before) {
          samples.push({
            c: before,
            shed: plans.shed,
            plansGauge: /^claudeusage_tick_stage_seconds\{stage="plans"\}/m.test(text),
          });
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      srv.stop();
      for (let i = 0; i + 1 < atTick.length; i++) {
        if (atTick[i + 1]! > atTick[i]!) ran.push(i + 1);
      }
    } finally {
      console.log = realLog;
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("the server's shed line names the real gap to the next run", () => {
    // Pins the wiring: a backoff built without the server's cadence logs the
    // N = 1 line ("on the next 1 tick"), which this rejects.
    const checked = shedLines.filter((s) => ran.some((r) => r > s.c));
    expect(checked.length).toBeGreaterThan(0);
    for (const s of checked) {
      const next = ran.find((r) => r > s.c)!;
      const m = /on the next (\d+) due ticks?, next refresh in (\d+) ticks\)$/.exec(s.line);
      expect({ c: s.c, line: s.line, ok: m !== null }).toEqual({ c: s.c, line: s.line, ok: true });
      expect({ c: s.c, inTicks: Number(m![2]) }).toEqual({ c: s.c, inTicks: next - s.c });
    }
  });

  test("the shed's tick counts are real ticks to the last and next run", () => {
    const lastTick = ran.length > 0 ? ran[ran.length - 1]! : 0;
    const checked = samples.filter(
      (s) => s.shed !== null && s.c >= 1 && ran.some((r) => r > s.c) && s.c < lastTick,
    );
    // Enough readings inside the 1-skip and 2-skip runs to mean something.
    expect(checked.length).toBeGreaterThan(10);
    for (const s of checked) {
      const last = Math.max(...ran.filter((r) => r <= s.c));
      const next = ran.find((r) => r > s.c)!;
      expect({ c: s.c, ...s.shed }).toEqual({
        c: s.c,
        skippedTicks: s.c - last,
        nextRefreshInTicks: next - s.c,
      });
    }
  });

  test("the plans-stage gauge is absent after a cadence-skipped tick, present after a run", () => {
    const skipped = samples.filter((s) => s.c >= 1 && (s.c - 1) % 5 !== 0);
    const runs = samples.filter((s) => ran.includes(s.c));
    expect(skipped.length).toBeGreaterThan(0);
    expect(runs.length).toBeGreaterThan(0);
    for (const s of skipped) expect({ c: s.c, plansGauge: s.plansGauge }).toEqual({ c: s.c, plansGauge: false });
    for (const s of runs) expect({ c: s.c, plansGauge: s.plansGauge }).toEqual({ c: s.c, plansGauge: true });
  });
});
