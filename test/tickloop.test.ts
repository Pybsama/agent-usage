// The ingest loop under pressure: when the next tick is scheduled, and what a
// tick drops when the last one did not fit in its interval.
//
// These drive `src/tickloop.ts` on a FAKE CLOCK — the deployed interval is
// 60 s and the production overrun was 93.8 s, neither of which a test can wait
// for.

import { describe, expect, test } from "bun:test";
import {
  MAX_PLAN_SHED_TICKS,
  PlanCadence,
  PlanShedBackoff,
  startTickLoop,
} from "../src/tickloop";
import * as tickloopModule from "../src/tickloop";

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

  test("an interval of Infinity — `--interval 0` — never sheds", () => {
    // There is no second tick to shed and no interval to overrun, so the one
    // tick that runs must not log a decision nothing can act on.
    const { ran, lines, shedTotal } = drive(overs(3), Infinity);
    expect(ran).toEqual([true, true, true]);
    expect(lines).toEqual([]);
    expect(shedTotal).toBe(0);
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

  test("N = 5 runs plans on ticks 1, 6, 11 and skips 2-5, 7-10", () => {
    expect(drive(5, 12).ran).toEqual([1, 6, 11]);
  });

  test("the boot tick always runs plans, whatever N is", () => {
    for (const n of [1, 2, 5, 60]) expect(drive(n, 1).ran).toEqual([1]);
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

