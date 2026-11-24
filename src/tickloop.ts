// How the ingest tick is SCHEDULED, and what it drops when it cannot keep up.
//
// Both halves exist because of one production reading (2026-09-06, the box
// swapping 1.7-3.7 GB): `claudeusage_tick_duration_seconds{phase="steady"}`
// 93.8 s on a 60 s interval, of which `{stage="plans"}` was 80.5 s — against a
// quiet-box p50 of 0.67 s for that stage and 2.07 s for the whole tick. Under
// `setInterval` a tick that long has the next one already due when it returns,
// so ticks chain back-to-back and the HTTP loop only runs in the sliver between
// them: `/api/summary` answered in 32 s, and a 5 s probe got nothing at all.
//
// Kept out of `server.ts` so both are testable without a real 60 s clock: the
// loop takes its timer functions, and the backoff is a state machine over tick
// durations.

/** What `startTickLoop` returns: the one thing the caller can do to it. */
export interface TickLoopHandle {
  /** Cancel the pending timer. A tick already running is not interrupted. */
  stop(): void;
}

export interface TickLoopOptions {
  /** The tick body. Synchronous, and may throw — the loop survives either way. */
  tick: () => void;
  /**
   * Where a throw out of `tick` is reported. Injected for tests; defaults to
   * `console.error`, which is where the deployed job's log gets it.
   */
  onError?: (err: unknown) => void;
  /** Wall clock between the END of one tick and the START of the next. */
  intervalMs: number;
  /** Injected for tests; defaults to the globals. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * Run `tick` every `intervalMs`, MEASURED FROM THE END OF THE PREVIOUS TICK.
 *
 * That is the whole difference from the `setInterval` this replaced, and it is
 * the property the loop is for: an overrunning tick is always followed by a
 * full free interval, so the process can never be inside a tick for more than
 * `tickMs / (tickMs + intervalMs)` of wall time however long a tick takes.
 * Under `setInterval` that fraction goes to 1 the moment a tick outlasts the
 * interval, and stays there.
 *
 * The caller runs the first tick itself (synchronously, before the first
 * request is served); this arms the timer for the one after it.
 */
export function startTickLoop(opts: TickLoopOptions): TickLoopHandle {
  const setTimer =
    opts.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer =
    opts.clearTimer ??
    ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let handle: unknown = null;
  let stopped = false;
  const arm = (): void => {
    handle = setTimer(fire, opts.intervalMs);
  };
  const onError = opts.onError ?? ((err: unknown) => console.error("ingest tick threw:", err));
  const fire = (): void => {
    handle = null;
    try {
      opts.tick();
    } catch (err) {
      // CAUGHT, NOT MERELY RE-ARMED AROUND. An uncaught throw out of a timer
      // callback KILLS THE PROCESS on Bun — measured on 1.3.14, `setInterval`
      // and a `setTimeout` chain alike, with and without a live `Bun.serve`:
      // the runtime prints the stack and exits 1, and there is no
      // `uncaughtException` handler anywhere in this repo to stop it. A
      // `finally`-only re-arm therefore bought nothing — the process was gone
      // before the timer it armed could fire. The tick body catches per stage
      // already; this is the backstop for a path that grows a new un-caught
      // throw, and losing one tick's work beats losing the dashboard.
      onError(err);
    } finally {
      // Re-armed from a `finally` so the error path above and the success path
      // arm exactly once between them. `stopped` is what makes a `stop()`
      // called from inside the tick stick.
      if (!stopped) arm();
    }
  };
  arm();
  return {
    stop() {
      stopped = true;
      if (handle !== null) clearTimer(handle);
      handle = null;
    },
  };
}

/**
 * The gap between refreshes, in TICKS, that a capped shed stretches to: 17, the
 * gap N = 1's 16-skip cap gives. The backoff counts DUE ticks (`PlanCadence`),
 * so its skip cap is derived from this per cadence — see `maxPlanShedSkips`.
 */
export const PLAN_SHED_MAX_GAP_TICKS = 17;

/**
 * The most due ticks one shed may skip at cadence N: the fewest whose gap
 * between refreshes, `(skips + 1) × N` ticks, is at least
 * `PLAN_SHED_MAX_GAP_TICKS` — and never below one, or the shed could not shed.
 * N = 1 → 16 (gap 17); N = 5 → 3 (gap 20); N >= 9 → 1 (gap 2N).
 */
export function maxPlanShedSkips(everyN: number): number {
  return Math.max(1, Math.ceil(PLAN_SHED_MAX_GAP_TICKS / everyN) - 1);
}

/**
 * The cap at N = 1: 1, 2, 4, 8, 16 ticks shed, and then 16 forever. A cap
 * because the shed is a load-shedding measure, not a disable switch.
 *
 * WHAT A CAPPED RUN IS IN MINUTES — NOT the gap × the interval, because the
 * interval is measured from the END of a tick, so a tick costs `intervalMs +
 * its own duration`. On the production reading (60 s interval; a 93.842 s tick
 * of which the plan stage was 80.488, so a tick without it is 13.354 s), at
 * N = 1 one capped run is 16 × (60 + 13.354) plus the 60 + 93.842 of the
 * refresh tick — **22.1 min** of plan staleness, after a 28.6 min ramp. At
 * the default N = 5 the cap is 3 due ticks, a 20-tick gap: 19 × 73.354 +
 * 153.842 s = **25.8 min**, after a 10- then 15-tick ramp of 33.2 min. The
 * page says how old its rollup is (`/api/plans` `refreshedAt` and `shed`).
 */
export const MAX_PLAN_SHED_TICKS = maxPlanShedSkips(1);

/**
 * Whether the plan stage runs on this tick, and the backoff when it does not.
 *
 * The trigger is the WHOLE TICK against its own interval, not the plans stage
 * against `PLAN_ROLLUP_BUDGET_MS`: the budget is a 1,450 ms log threshold that
 * already prints ~80 lines a day on a healthy box, so any factor over it would
 * be an invented number, while "the tick did not fit in its interval" is
 * exactly the condition under which the loop starts eating the request path.
 *
 * SHEDDING MUST ALSO HELP. "The tick did not fit" is the condition; "dropping
 * the plan stage is worth doing" is the decision, and they are not the same
 * test. Two different things make it worth doing, and the gate is their UNION —
 * `elapsed − plans <= interval || plans >= elapsed / 2`. Three cells, all on a
 * 60 s interval:
 *
 *   1. REMOVING IT MAKES THE TICK FIT — 70 s of tick, 20 s of it plans. Drop
 *      the rollup and the tick is 50 s, inside its interval, and the loop stops
 *      slipping. SHED.
 *   2. IT IS THE DOMINANT TERM even though removing it does not make the tick
 *      fit — 150 s of tick, 80 s of it plans, which is what a box deep enough
 *      into swap to cost 80 s of rollup does to the SCAN as well. Shedding
 *      leaves 70 s: still over, but 53% off, which is the difference between a
 *      request path that gets a sliver and one that gets nearly half the wall
 *      clock. SHED. Testing only cell 1 refused exactly the deepening case this
 *      class exists for, and the tick loop's parent commit — which sheds on any
 *      overrun at all — would have shed it.
 *   3. NEITHER: the plan stage is small AND removing it does not make the tick
 *      fit — 70.7 s of tick with a 0.7 s rollup behind it, which is a cold boot
 *      (measured 553 s), a slow mirror pre-pass, a swapping box whose plan
 *      corpus is still warm. Shedding takes it from 70.7 s to 70.0 s: still
 *      over, no benefit, and under the doubling the page would saturate at one
 *      rollup per capped gap (17 ticks at N = 1, 20 at N = 5) for a cost the
 *      plan stage never imposed. NOT SHED — but real and worth seeing, so it
 *      gets its own line, once per consecutive run of them rather than once
 *      per tick.
 *
 * The production reading (scan 10.6 + warm 2.8 + plans 80.5 = 93.8 s) is in
 * both sheddable cells at once: 13.3 s without the rollup, and 80.5 of 93.8.
 * A plan stage of exactly half the tick counts as dominant — at that point
 * shedding halves the tick, which is the largest saving cell 2 can describe.
 *
 * A SHED TICK MAKES NO DECISION. Its duration says nothing about the stage that
 * did not run, and letting it re-arm the backoff would double the wait off
 * evidence about something else. So the schedule only moves on ticks that
 * carried the plan refresh — which is also what makes "reset after a tick that
 * ran under the interval" mean anything, and it is why `endTick` takes the plan
 * stage's own duration rather than a boolean: null IS the shed tick.
 */
export class PlanShedBackoff {
  /** Ticks still to shed before the next refresh. */
  private skipsRemaining = 0;
  /** How many to shed at the NEXT overrun — the doubling half of the state. */
  private nextSkips = 1;
  /** Plan stages skipped since this object was made; a monotonic counter. */
  private shedCount = 0;
  /** Shed ticks since the last one that carried the refresh — the page's number. */
  private skippedRun = 0;
  /**
   * A `[plans] overrun` line has already been logged for the run of consecutive
   * not-our-fault overruns in progress. Cleared by any other decision, so a
   * fresh run logs again.
   */
  private overrunLogged = false;

  /** The skip cap for this cadence — `maxPlanShedSkips`. */
  private readonly maxSkips: number;

  /**
   * `everyN` is the plans cadence this backoff sits behind (`PlanCadence`): it
   * sets the skip cap and lets the decision line give the real tick count.
   */
  constructor(
    private readonly intervalMs: number,
    private readonly everyN = 1,
  ) {
    this.maxSkips = maxPlanShedSkips(everyN);
  }

  /**
   * Plan stages skipped since this object was made.
   *
   * READ-ONLY: it is a counter, and `/metrics` publishes it as one. It was a
   * public mutable field, which is a `claudeusage_tick_stage_shed_total` any
   * caller could walk backwards.
   */
  get shedTotal(): number {
    return this.shedCount;
  }

  /**
   * Shed ticks since the last refresh — 0 when the last tick carried one. In
   * DUE ticks: behind a cadence the page reads `PlanCadence.ticksSinceRefresh`
   * instead, which equals this at N = 1.
   */
  get skippedSinceRefresh(): number {
    return this.skippedRun;
  }

  /**
   * Due ticks until the next refresh: the skips still owed PLUS the tick that
   * then carries it, so 1 means "the next due tick runs it" (the page reads
   * `PlanCadence.nextRefreshInTicks`, in real ticks). Served from the tick that
   * arms the shed onward (`shedding`), so it can read 2 while
   * `skippedSinceRefresh` is still 0 — the page says a refresh is coming
   * before one has been skipped.
   */
  get nextRefreshInTicks(): number {
    return this.skipsRemaining + 1;
  }

  /**
   * A shed is on RIGHT NOW — what `/api/plans` gates its `shed` field on.
   *
   * TWO TERMS, because the two halves of the state machine move at opposite
   * ends of a tick. `endTick` arms `skipsRemaining` at the BOTTOM of the tick
   * that overran, and `beginTick` turns that into `skippedRun` at the TOP of
   * the next one — so between them, for a whole interval, "ticks skipped so
   * far" is still 0 while the decision to skip has already been taken.
   * `skippedSinceRefresh > 0` alone therefore told the page the loop was
   * keeping up for the first 60 s of every shed run, which is the window the
   * field exists for.
   */
  get shedding(): boolean {
    return this.skipsRemaining > 0 || this.skippedRun > 0;
  }

  /** Call at the top of a tick: true = run the plan refresh this tick. */
  beginTick(): boolean {
    if (this.skipsRemaining <= 0) {
      this.skippedRun = 0;
      return true;
    }
    this.skipsRemaining--;
    this.shedCount++;
    this.skippedRun++;
    return false;
  }

  /**
   * Call at the bottom of the tick with its wall clock and the plan stage's own
   * duration — **null on a tick that shed it**, which is what makes a shed tick
   * decide nothing.
   *
   * Returns the ONE line to log for this tick's decision, or null: null on a
   * tick that kept up, null on every skipped tick, and null on the second and
   * later ticks of a run of overruns the plan stage did not cause. So the log
   * carries one line per decision rather than one per tick that went without.
   */
  endTick(elapsedMs: number, plansMs: number | null): string | null {
    if (plansMs === null) return null;
    // SECONDS TO ONE DECIMAL, on both lines below and deliberately NOT the
    // integer milliseconds `planTickLine` prints beside them. That line reports
    // two sub-second budgets (1,100 / 1,450 ms), where ms is the readable unit;
    // these two report a whole tick against a 60,000 ms interval, where it is
    // not — "93800 ms > 60000 ms" is the same fact with the magnitude buried.
    // One convention per magnitude, and both new lines take the same one.
    const sec = (ms: number) => (ms / 1000).toFixed(1);
    if (elapsedMs <= this.intervalMs) {
      this.nextSkips = 1;
      this.overrunLogged = false;
      return null;
    }
    // Cell 1 of the enumeration on the class: without the plan stage the tick
    // would have fitted, so shedding it stops the loop slipping outright.
    const removingItFits = elapsedMs - plansMs <= this.intervalMs;
    // Cell 2: it would still not fit, but the plan stage is at least half of
    // it, so shedding at least halves the overrun. `>=` and not `>` — see the
    // class docstring's last line.
    const plansDominant = plansMs >= elapsedMs / 2;
    if (!removingItFits && !plansDominant) {
      // Cell 3. Over the interval without the plan stage AND the plan stage is
      // a minor term, so shedding it neither makes the tick fit nor meaningfully
      // shortens it, and arming the backoff would buy a stale page for nothing.
      // The doubling is left exactly where it was: this tick is evidence about
      // the scan, not about the rollup.
      if (this.overrunLogged) return null;
      this.overrunLogged = true;
      return (
        `[plans] overrun (tick ${sec(elapsedMs)} s > ${sec(this.intervalMs)} s interval, ` +
        `plan refresh is not the cause — not shed)`
      );
    }
    // CLEARED BY A SHED DECISION TOO, not only by a tick that fits: the dedupe
    // above is per consecutive RUN of cell-3 overruns, and a shed decision ends
    // that run. Without this line a box that logs one cell-3 overrun, then
    // sheds, then goes back to cell-3 overruns never logs the second run —
    // pinned by "an overrun line, a shed, and then an overrun line again".
    this.overrunLogged = false;
    const skips = this.nextSkips;
    this.skipsRemaining = skips;
    this.nextSkips = Math.min(skips * 2, this.maxSkips);
    // A decision is only ever taken on a due tick, so the refresh it defers to
    // is `skips + 1` due ticks — `(skips + 1) × N` ticks — away.
    const plural = (n: number) => (n === 1 ? "" : "s");
    const what =
      this.everyN === 1
        ? `the next ${skips} tick${plural(skips)}`
        : `the next ${skips} due tick${plural(skips)}, next refresh in ` +
          `${(skips + 1) * this.everyN} ticks`;
    return (
      `[plans] shed (tick ${sec(elapsedMs)} s > ${sec(this.intervalMs)} s interval, ` +
      `skipping the plan refresh on ${what})`
    );
  }
}

/** `plansEveryNTicks` when the config leaves it out. */
export const DEFAULT_PLANS_EVERY_N_TICKS = 5;

/**
 * The plans stage's CADENCE, composed with its overrun shed: the stage is due
 * on ticks 1, 1 + N, 1 + 2N, … of the process, and only a due tick reaches the
 * shed at all. So the boot tick always runs the stage (it is tick 1 and the
 * shed has decided nothing yet), and a shed skip is spent only on a tick that
 * would otherwise have run plans — a cadence-skipped tick calls neither
 * `beginTick` nor `endTick`. N = 1 is every tick, the behaviour before the
 * cadence existed.
 *
 * The count is of ticks, not of plan runs: a shed skip on a due tick does not
 * move the next due tick, so under a 1-tick shed the stage next runs 2N ticks
 * after the last one. The backoff counts due ticks; what this class SERVES
 * (`ticksSinceRefresh`, `nextRefreshInTicks`) is in real ticks.
 */
export class PlanCadence {
  /** Ticks begun so far — the 1-based number of the tick in progress. */
  private tickNo = 0;
  /** The 1-based tick that last ran the stage; 0 before the first. */
  private lastRunTick = 0;
  /** Whether the tick in progress is a due one — what `endTick` reads. */
  private due = false;

  constructor(
    private readonly everyN: number,
    private readonly shed: Pick<
      PlanShedBackoff,
      "beginTick" | "endTick" | "nextRefreshInTicks" | "shedTotal" | "shedding"
    >,
  ) {
    if (!Number.isSafeInteger(everyN) || everyN < 1) {
      throw new Error(`plansEveryNTicks must be a positive integer, got ${everyN}`);
    }
  }

  /** Call at the top of a tick: true = run the plan refresh this tick. */
  beginTick(): boolean {
    this.due = this.tickNo % this.everyN === 0;
    this.tickNo++;
    const run = this.due && this.shed.beginTick();
    if (run) this.lastRunTick = this.tickNo;
    return run;
  }

  /**
   * Ticks since the one that last ran the stage, counting the tick in progress
   * — 0 on a tick that ran it. `/api/plans` `shed.skippedTicks`.
   */
  get ticksSinceRefresh(): number {
    return this.tickNo - this.lastRunTick;
  }

  /**
   * Ticks until the one that will next run the stage, 1 = the next tick: the
   * distance to the next due tick, plus N for every due tick the shed still
   * owes a skip. `/api/plans` `shed.nextRefreshInTicks`.
   */
  get nextRefreshInTicks(): number {
    const toNextDue = Math.ceil(this.tickNo / this.everyN) * this.everyN + 1 - this.tickNo;
    return toNextDue + (this.shed.nextRefreshInTicks - 1) * this.everyN;
  }

  /** `PlanShedBackoff.shedTotal`: due ticks the shed skipped, ever. */
  get shedTotal(): number {
    return this.shed.shedTotal;
  }

  /** `PlanShedBackoff.shedding`. */
  get shedding(): boolean {
    return this.shed.shedding;
  }

  /**
   * Call at the bottom of the tick, as `PlanShedBackoff.endTick`. A tick the
   * cadence skipped returns null without consulting the shed: its duration has
   * no plans stage in it and says nothing about whether the stage fits.
   */
  endTick(elapsedMs: number, plansMs: number | null): string | null {
    return this.due ? this.shed.endTick(elapsedMs, plansMs) : null;
  }
}
