import { expect, test, describe, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store";
import { startServer, type RunningServer } from "../src/server";
import { buildOpencodeBudget, PACE_MIN_ELAPSED_SECONDS } from "../src/opencode-budget";
import { monthEndInstant, monthStartInstant } from "../src/format";
import { OPENCODE_PROVIDER } from "../src/opencode-ingest";
import { parseConfig } from "../src/config";
import type { UsageRow } from "../src/parse";

// $50/1M output on claude-fable-5, $25/1M on claude-opus-4-8 — so a row's cost
// is a round number the assertions can name rather than approximate.
function row(
  id: string,
  output: number,
  timestamp: Date,
  provider?: string,
  model = "claude-opus-4-8",
): UsageRow {
  return {
    dedupKey: `${id} `,
    messageId: id,
    requestId: null,
    timestamp: timestamp.toISOString(),
    model,
    project: "/tmp/p",
    sessionId: "s1",
    sourceFile: "f.jsonl",
    input: 0,
    output,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    agentId: null,
    ...(provider ? { provider } : {}),
  };
}

/** A local wall-clock instant, so the month boundaries under test are the real ones. */
const at = (y: number, m: number, d: number, h = 12) => new Date(y, m, d, h, 0, 0, 0);

/**
 * Run `body` in a named zone, and put the zone back afterwards.
 *
 * `bun test` resolves to **UTC**, where a DST-crossing month is a whole number
 * of days and a local midnight is a UTC midnight — so both properties this file
 * exists to pin are invisible under the default. They passed anyway on the first
 * revision, but only because `test/projection.test.ts:38` sets
 * `process.env.TZ = "Europe/Oslo"` at module scope and never restores it: the
 * full run leaked a zone into this file, while `bun test
 * test/opencode-budget.test.ts` — the single-suite invocation CLAUDE.md
 * documents — was red. A test whose discriminating power comes from another
 * file's global is not pinning anything.
 *
 * RESTORED BY NAME off `Intl`, not by deleting `process.env.TZ`: that var is
 * unset in a normal run and unset is not a value that can be put back (a delete
 * leaves bun on whichever zone was last set), and by the time this file runs
 * another suite may already have set one. Same shape as `inZone` in
 * `test/webclient.test.ts` and the helper in `test/provider-switch.test.ts`.
 */
function inZone<T>(tz: string, body: () => T): T {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  process.env.TZ = tz;
  try {
    return body();
  } finally {
    process.env.TZ = zone;
  }
}

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-ocbudget-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let dbSeq = 0;
function freshStore(): SqliteStore {
  return new SqliteStore(join(dir, `b${dbSeq++}.db`), { host: "test" });
}

describe("the month boundary", () => {
  test("monthEndInstant is the 1st of the NEXT month, local midnight", () => {
    expect(monthEndInstant(at(2026, 8, 8)).getTime()).toBe(new Date(2026, 9, 1).getTime());
  });

  // The one case an arithmetic `+1 month` gets wrong without a branch. `Date`
  // normalizes month 12 into January of the next year, which is why there is
  // no branch in `monthEndInstant` to test around.
  test("December rolls into January of the next year", () => {
    expect(monthEndInstant(at(2026, 11, 20)).getTime()).toBe(new Date(2027, 0, 1).getTime());
  });

  // The reason the window is not `monthStart + 30d`: three consecutive months
  // here span 28, 31 and 30 days, and each one is the divisor of its own
  // "% of the month elapsed" tick.
  // THE CASE THE HELPER EXISTS FOR. `monthStart + 30d` is wrong for every month
  // here, but a DST month is wrong by a non-integer number of days, which is
  // the failure no day-count arithmetic can express. Europe/Oslo springs
  // forward on 2027-03-28 and falls back on 2026-10-25.
  test("a DST-crossing month is not a whole number of days", () => {
    inZone("Europe/Oslo", () => {
      const days = (y: number, m: number) =>
        (monthEndInstant(at(y, m, 5)).getTime() - monthStartInstant(at(y, m, 5)).getTime()) /
        86_400_000;
      // March loses an hour: 31 days minus 1 h.
      expect(days(2027, 2)).toBeCloseTo(31 - 1 / 24, 9);
      // October gains one: 31 days plus 1 h.
      expect(days(2026, 9)).toBeCloseTo(31 + 1 / 24, 9);
      // ...and UTC, where the same months ARE whole days — which is why this
      // test has to name a zone rather than trust the runner's.
      return null;
    });
    inZone("UTC", () => {
      const days = (y: number, m: number) =>
        (monthEndInstant(at(y, m, 5)).getTime() - monthStartInstant(at(y, m, 5)).getTime()) /
        86_400_000;
      expect(days(2027, 2)).toBe(31);
      return null;
    });
  });

  test("month length follows the calendar, leap year included", () => {
    const days = (y: number, m: number) =>
      (monthEndInstant(at(y, m, 5)).getTime() - monthStartInstant(at(y, m, 5)).getTime()) /
      86_400_000;
    expect(days(2028, 1)).toBe(29); // February 2028 is a leap February
    expect(days(2026, 1)).toBe(28);
    expect(days(2026, 0)).toBe(31);
    expect(days(2026, 3)).toBe(30);
  });
});

describe("buildOpencodeBudget", () => {
  test("no budget configured means no block at all", () => {
    const s = freshStore();
    expect(buildOpencodeBudget(s, at(2026, 8, 8), undefined)).toBeNull();
    // Zero and negative are refused rather than divided by: a budget of 0 makes
    // `spent / budget` Infinity, which renders as a full red bar on a month
    // nobody has configured a limit for.
    expect(buildOpencodeBudget(s, at(2026, 8, 8), 0)).toBeNull();
    expect(buildOpencodeBudget(s, at(2026, 8, 8), -400)).toBeNull();
    expect(buildOpencodeBudget(s, at(2026, 8, 8), Number.NaN)).toBeNull();
    s.close();
  });

  test("the gauge is spend-since-the-1st over the configured allowance", () => {
    const s = freshStore();
    // 2M output tokens at $25/1M = $50.00, inside the month.
    s.upsert(row("m1", 2_000_000, at(2026, 8, 3), OPENCODE_PROVIDER));
    const b = buildOpencodeBudget(s, at(2026, 8, 8), 400)!;
    expect(b.spentUSD).toBeCloseTo(50, 6);
    expect(b.budgetUSD).toBe(400);
    expect(b.usedPercentage).toBeCloseTo(12.5, 6);
    expect(b.remainingUSD).toBeCloseTo(350, 6);
    expect(b.totalTokens).toBe(2_000_000);
    expect(b.windowStart).toBe(new Date(2026, 8, 1).toISOString());
    expect(b.windowEnd).toBe(new Date(2026, 9, 1).toISOString());
    s.close();
  });

  // THE LOAD-BEARING ONE. `usageSince` is Claude-only by default, so a builder
  // that forgot its provider argument would draw the account's Claude spend
  // under a heading that says Copilot — and on this machine that is a number
  // roughly an order of magnitude larger, which reads as a blown budget rather
  // than as a bug.
  test("Claude rows in the same month are not counted", () => {
    const s = freshStore();
    s.upsert(row("oc", 2_000_000, at(2026, 8, 3), OPENCODE_PROVIDER));
    s.upsert(row("cl", 40_000_000, at(2026, 8, 3))); // $1000 of Claude spend
    const b = buildOpencodeBudget(s, at(2026, 8, 8), 400)!;
    expect(b.spentUSD).toBeCloseTo(50, 6);
    s.close();
  });

  // The window is the CALENDAR's, not a trailing 30 days: a row six days before
  // `now` but in the previous month has already been paid for out of the
  // previous month's allowance.
  test("last month's spend is outside the window", () => {
    const s = freshStore();
    s.upsert(row("prev", 2_000_000, at(2026, 8, 26), OPENCODE_PROVIDER));
    s.upsert(row("this", 400_000, at(2026, 9, 1, 1), OPENCODE_PROVIDER)); // $10
    const b = buildOpencodeBudget(s, at(2026, 9, 2), 400)!;
    expect(b.spentUSD).toBeCloseTo(10, 6);
    s.close();
  });

  // Unclamped past the cap, deliberately: a bar pinned at exactly 100% cannot be
  // told apart from a month that landed precisely on its allowance.
  test("a month past its allowance reads past 100% and reports the overrun", () => {
    const s = freshStore();
    s.upsert(row("m1", 20_000_000, at(2026, 8, 3), OPENCODE_PROVIDER)); // $500
    const b = buildOpencodeBudget(s, at(2026, 8, 20), 400)!;
    expect(b.usedPercentage).toBeCloseTo(125, 6);
    expect(b.remainingUSD).toBeCloseTo(-100, 6);
    s.close();
  });

  test("resetsInSeconds counts down to the 1st of the next month", () => {
    const s = freshStore();
    const now = at(2026, 8, 30, 12);
    const b = buildOpencodeBudget(s, now, 400)!;
    // 2026-09-30 12:00 local to 2026-10-01 00:00 local = 12 hours.
    expect(b.resetsInSeconds).toBe(12 * 3600);
    s.close();
  });
});

describe("the pacing block", () => {
  test("elapsedFraction is measured over the calendar month, not a 30-day span", () => {
    const s = freshStore();
    s.upsert(row("m1", 2_000_000, at(2026, 0, 2), OPENCODE_PROVIDER));
    // Noon on 16 January: 15.5 of January's 31 days have elapsed — exactly half.
    const b = buildOpencodeBudget(s, at(2026, 0, 16, 12), 400)!;
    expect(b.pace!.elapsedFraction).toBeCloseTo(0.5, 6);
    s.close();
  });

  // The projection is deliberately withheld: `project()`'s chain and its band
  // were backtested on Claude's weekly window only. `paceNotes` branches on
  // this field, so a non-null one here would silently print clock-time
  // "empty ~tomorrow 09:12" verdicts off an unbacktested model.
  test("no hour-by-hour projection rides along", () => {
    const s = freshStore();
    s.upsert(row("m1", 2_000_000, at(2026, 8, 3), OPENCODE_PROVIDER));
    expect(buildOpencodeBudget(s, at(2026, 8, 8), 400)!.pace!.projection).toBeNull();
    s.close();
  });

  // THE SLICE WIDTH IS PINNED TO SEVEN DAYS, and the expected value is a
  // LITERAL. Computing it from `RECENT_BURN_MONTHLY_SECONDS` — which the first
  // draft did — makes the assertion self-referential: it then passes at 3, 4 or
  // 9 days, so the one production constant this card's design argues hardest
  // for was the one thing no test could hold. Proven vacuous by mutation before
  // this rewrite.
  test("the burn slice is exactly a week wide", () => {
    const s = freshStore();
    const now = at(2026, 8, 20, 12);
    // 5 DAYS BACK: inside a 7-day slice, outside a 4-, 5- or 6-day one. This is
    // the row that makes the test discriminate — without it any slice from ~3
    // to ~9 days passes.
    s.upsert(row("five-days", 1_000_000, at(2026, 8, 15, 12), OPENCODE_PROVIDER)); // $25
    // 6.5 days back: inside a 7-day slice, outside anything shorter.
    s.upsert(row("almost-seven", 400_000, at(2026, 8, 14, 0), OPENCODE_PROVIDER)); // $10
    // 10 days back: in the month, outside the slice at any plausible width.
    s.upsert(row("older", 1_000_000, at(2026, 8, 10), OPENCODE_PROVIDER)); // $25
    const b = buildOpencodeBudget(s, now, 400)!;
    expect(b.spentUSD).toBeCloseTo(60, 6); // the gauge sees all three
    // $35 over exactly 604800 s. Literal, not derived: 35 / 168 h.
    expect(b.pace!.recentUSDPerHour).toBeCloseTo(0.20833333333, 8);
    expect(b.pace!.basis).toBe("recent");
    s.close();
  });

  test("the burn slice is opencode-scoped, like the fold it sits beside", () => {
    const s = freshStore();
    const now = at(2026, 8, 20, 12);
    s.upsert(row("oc", 1_000_000, at(2026, 8, 18), OPENCODE_PROVIDER)); // $25
    // A Claude row inside the slice. ~40x the opencode spend, so a missing
    // provider argument is not a rounding difference.
    s.upsert(row("claude", 40_000_000, at(2026, 8, 18)));
    const b = buildOpencodeBudget(s, now, 400)!;
    expect(b.spentUSD).toBeCloseTo(25, 6);
    expect(b.pace!.recentUSDPerHour).toBeCloseTo(25 / 168, 8);
    s.close();
  });

  // The slice cannot reach before the 1st. Without the cap, a month three days
  // old divides three days of spend by a seven-day denominator and reads low.
  test("early in the month the slice is capped by what has elapsed", () => {
    const s = freshStore();
    const now = at(2026, 8, 3, 12); // 2.5 days into September — just past the gate
    s.upsert(row("m1", 1_000_000, at(2026, 8, 2), OPENCODE_PROVIDER)); // $25
    const elapsed = 2.5 * 86400;
    expect(buildOpencodeBudget(s, now, 400)!.pace!.recentUSDPerHour).toBeCloseTo(
      25 / (elapsed / 3600),
      6,
    );
    s.close();
  });
});

describe("the first 48 hours report no pace", () => {
  // The gate exists because `computePace` extrapolates across up to 744 hours,
  // so a slice with no night in it lands absurdly. This is the measured case
  // from the docs: $30 by 09:00 on the 1st of a $400 month is 7.5% of the
  // allowance on 3.2% of the month — comfortably on pace — and rendered
  // `running out` before the gate.
  test("an ordinary first morning ships no pace at all", () => {
    const s = freshStore();
    s.upsert(row("m1", 1_200_000, at(2026, 8, 1, 8), OPENCODE_PROVIDER)); // $30
    const b = buildOpencodeBudget(s, at(2026, 8, 1, 9), 400)!;
    expect(b.pace).toBeNull();
    // ...and everything that is a POSITION rather than a forecast survives it.
    expect(b.usedPercentage).toBeCloseTo(7.5, 6);
    expect(b.spentUSD).toBeCloseTo(30, 6);
    expect(b.elapsedFraction).toBeCloseTo(9 / (30 * 24), 6);
    s.close();
  });

  test("the gate opens exactly at PACE_MIN_ELAPSED_SECONDS", () => {
    const s = freshStore();
    s.upsert(row("m1", 1_200_000, at(2026, 8, 1, 8), OPENCODE_PROVIDER));
    const start = monthStartInstant(at(2026, 8, 1)).getTime();
    const atGate = new Date(start + PACE_MIN_ELAPSED_SECONDS * 1000);
    // EXACTLY the boundary instant, which is what pins `<` against `<=`. The
    // first revision probed +/- 1000 ms, so both spellings passed it.
    expect(buildOpencodeBudget(s, atGate, 400)!.pace).not.toBeNull();
    expect(buildOpencodeBudget(s, new Date(atGate.getTime() - 1), 400)!.pace).toBeNull();
    s.close();
  });

  // 48 h, not 15 min. `MIN_RECENT_SECONDS` was calibrated against a 5-hour
  // window (5% of it); against a month it is 0.03%, so it gates nothing here.
  test("the gate is two days, not the shared recent-slice floor", () => {
    expect(PACE_MIN_ELAPSED_SECONDS).toBe(48 * 3600);
  });

  // elapsedFraction is top-level precisely so it outlives the gate; a card that
  // read it off `pace` would lose its even-burn tick for the first two days.
  test("elapsedFraction is present whether or not pace is", () => {
    const s = freshStore();
    const early = buildOpencodeBudget(s, at(2026, 8, 1, 12), 400)!;
    const later = buildOpencodeBudget(s, at(2026, 8, 16, 12), 400)!;
    expect(early.pace).toBeNull();
    expect(early.elapsedFraction).toBeCloseTo(0.5 / 30, 6);
    expect(later.pace).not.toBeNull();
    expect(later.elapsedFraction).toBeCloseTo(15.5 / 30, 6);
    s.close();
  });
});

describe("the window is bounded on both ends", () => {
  // `usageSince` would fold this row into September while the burn slice, which
  // ends at `now`, excluded it — the gauge and the rate disagreeing with
  // neither looking wrong. A skewed clock on an ingest source is all it takes.
  test("a row stamped after the month does not inflate the gauge", () => {
    const s = freshStore();
    s.upsert(row("inside", 1_000_000, at(2026, 8, 3), OPENCODE_PROVIDER)); // $25
    s.upsert(row("future", 4_000_000, at(2026, 11, 5), OPENCODE_PROVIDER)); // $100, December
    const b = buildOpencodeBudget(s, at(2026, 8, 20), 400)!;
    expect(b.spentUSD).toBeCloseTo(25, 6);
    expect(b.usedPercentage).toBeCloseTo(6.25, 6);
    s.close();
  });
});

describe("windowStartDate is the LOCAL calendar date", () => {
  // `windowStart` is a UTC rendering of a local midnight, so east of UTC its
  // first ten characters name the last day of the PREVIOUS month. Anything a
  // reader sees has to come from `windowStartDate` instead.
  // IN A ZONE AHEAD OF UTC, unconditionally — the skew IS the property, so a
  // guard that skips the assertion when the runner happens to be on UTC (which
  // `bun test` is) leaves the fix unpinned. The first revision had exactly that
  // guard and passed only on a zone another test file leaked in.
  test("it names the 1st, where slicing the ISO instant would not", () => {
    const s = freshStore();
    inZone("Europe/Oslo", () => {
      const b = buildOpencodeBudget(s, at(2026, 8, 16), 400)!;
      expect(b.windowStartDate).toBe("2026-09-01");
      // The trap the field exists for: the ISO instant names AUGUST.
      expect(b.windowStart.slice(0, 10)).toBe("2026-08-31");
      expect(b.windowStartDate).not.toBe(b.windowStart.slice(0, 10));
      return null;
    });
    // ...and west of UTC the skew runs the other way, where slicing would name
    // the right month for the wrong reason.
    inZone("America/Los_Angeles", () => {
      const b = buildOpencodeBudget(s, at(2026, 8, 16), 400)!;
      expect(b.windowStartDate).toBe("2026-09-01");
      expect(b.windowStart.slice(0, 10)).toBe("2026-09-01");
      return null;
    });
    s.close();
  });

  test("it tracks the month, not the run date", () => {
    const s = freshStore();
    inZone("Europe/Oslo", () => {
      expect(buildOpencodeBudget(s, at(2026, 0, 31), 400)!.windowStartDate).toBe("2026-01-01");
      expect(buildOpencodeBudget(s, at(2026, 11, 1), 400)!.windowStartDate).toBe("2026-12-01");
      return null;
    });
    s.close();
  });
});

describe("/api/limits carries the block", () => {
  let store: SqliteStore;
  let running: RunningServer;

  afterAll(() => {
    running?.stop();
    store?.close();
  });

  test("configured: the payload gauges opencode spend against the allowance", async () => {
    store = freshStore();
    store.upsert(row("m1", 2_000_000, new Date(), OPENCODE_PROVIDER)); // $50, this month
    running = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(dir, "no-snapshots"),
      opencodeMonthlyBudgetUSD: 400,
    });
    const b = (await (await fetch(`http://127.0.0.1:${running.port}/api/limits`)).json())
      .opencodeBudget;
    expect(b.budgetUSD).toBe(400);
    expect(b.spentUSD).toBeCloseTo(50, 6);
    expect(b.usedPercentage).toBeCloseTo(12.5, 6);
    running.stop();
    store.close();
  });

  // The normal state on every host but the one running opencode: nothing new in
  // the payload, and the provider switch draws the three `n/a` cards it always
  // did.
  test("unconfigured: the block is null", async () => {
    store = freshStore();
    store.upsert(row("m1", 2_000_000, new Date(), OPENCODE_PROVIDER));
    running = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(dir, "no-snapshots"),
    });
    const body = await (await fetch(`http://127.0.0.1:${running.port}/api/limits`)).json();
    expect(body.opencodeBudget).toBeNull();
  });
});

describe("the seat's own reading (opencodeReportedUSD)", () => {
  const sep = (usd: number, atDate: Date) => ({
    "2026-09": { usd, at: atDate.toISOString() },
  });

  // The gap is measured AT the reading. Spend after it is not in the seat's
  // figure yet, so it must land on top of the gap rather than cancel it.
  test("adds the gap at the reading, and later spend on top", () => {
    const s = freshStore();
    s.upsert(row("before", 2_000_000, at(2026, 8, 3), OPENCODE_PROVIDER)); // $50
    s.upsert(row("after", 400_000, at(2026, 8, 20), OPENCODE_PROVIDER)); // $10
    const b = buildOpencodeBudget(s, at(2026, 8, 24), 800, sep(64, at(2026, 8, 10)))!;
    expect(b.measuredUSD).toBeCloseTo(60, 6);
    expect(b.reported!.gapUSD).toBeCloseTo(14, 6);
    expect(b.spentUSD).toBeCloseTo(74, 6);
    expect(b.usedPercentage).toBeCloseTo((74 / 800) * 100, 6);
    expect(b.remainingUSD).toBeCloseTo(726, 6);
    s.close();
  });

  test("a reading under the fold pulls the gauge down", () => {
    const s = freshStore();
    s.upsert(row("m1", 2_000_000, at(2026, 8, 3), OPENCODE_PROVIDER)); // $50
    const b = buildOpencodeBudget(s, at(2026, 8, 24), 800, sep(45, at(2026, 8, 10)))!;
    expect(b.reported!.gapUSD).toBeCloseTo(-5, 6);
    expect(b.spentUSD).toBeCloseTo(45, 6);
    s.close();
  });

  test("another month's reading is ignored", () => {
    const s = freshStore();
    s.upsert(row("m1", 2_000_000, at(2026, 9, 3), OPENCODE_PROVIDER)); // $50
    const b = buildOpencodeBudget(s, at(2026, 9, 8), 800, sep(500, at(2026, 8, 10)))!;
    expect(b.reported).toBeNull();
    expect(b.spentUSD).toBeCloseTo(50, 6);
    s.close();
  });

  // A reading stamped ahead of this clock must not fold in rows from after now.
  test("a reading dated after now is measured at now", () => {
    const s = freshStore();
    s.upsert(row("m1", 2_000_000, at(2026, 8, 3), OPENCODE_PROVIDER)); // $50
    s.upsert(row("future", 400_000, at(2026, 8, 28), OPENCODE_PROVIDER)); // $10, skewed clock
    const now = at(2026, 8, 24);
    const b = buildOpencodeBudget(s, now, 800, sep(64, at(2026, 8, 29)))!;
    expect(b.reported!.at).toBe(now.toISOString());
    expect(b.reported!.gapUSD).toBeCloseTo(14, 6);
    s.close();
  });

  test("no reading leaves the block null and spend unchanged", () => {
    const s = freshStore();
    s.upsert(row("m1", 2_000_000, at(2026, 8, 3), OPENCODE_PROVIDER));
    const b = buildOpencodeBudget(s, at(2026, 8, 8), 800)!;
    expect(b.reported).toBeNull();
    expect(b.spentUSD).toBe(b.measuredUSD);
    s.close();
  });

  test("parseConfig refuses a malformed reading", () => {
    const parse = (r: unknown) => () => parseConfig(JSON.stringify({ opencodeReportedUSD: r }));
    expect(parse([])).toThrow(/keyed by YYYY-MM/);
    expect(parse({ "2026-9": { usd: 1, at: "2026-09-24T14:00" } })).toThrow(/YYYY-MM/);
    expect(parse({ "2026-09": { usd: -1, at: "2026-09-24T14:00" } })).toThrow(/non-negative/);
    expect(parse({ "2026-09": { usd: 1 } })).toThrow(/YYYY-MM-DDTHH:MM/);
    expect(parse({ "2026-09": { usd: 1, at: "2026-10-02T14:00" } })).toThrow(/falls in 2026-10/);
    // Only the zoneless local form: a date-only string parses as UTC midnight,
    // and an offset can land in another local month than its key.
    expect(parse({ "2026-09": { usd: 1, at: "2026-09-30" } })).toThrow(/YYYY-MM-DDTHH:MM/);
    expect(parse({ "2026-09": { usd: 1, at: "2026-09-24T14:00Z" } })).toThrow(/YYYY-MM-DDTHH:MM/);
    expect(parse({ "2026-09": { usd: 1, at: "2026-09-24 14:00" } })).toThrow(/YYYY-MM-DDTHH:MM/);
    // `Date` rolls these over rather than refusing them.
    expect(parse({ "2026-09": { usd: 1, at: "2026-09-24T24:00" } })).toThrow(/not a real local time/);
    expect(parse({ "2026-09": { usd: 1, at: "2026-09-31T10:00" } })).toThrow(/not a real local time/);
    // Same-day, minute-level rollover: Oslo skips 02:00-03:00 on 2027-03-28.
    inZone("Europe/Oslo", () =>
      expect(parse({ "2027-03": { usd: 1, at: "2027-03-28T02:30" } })).toThrow(
        /not a real local time/,
      ),
    );
    expect(() =>
      parseConfig(
        JSON.stringify({ opencodeReportedUSD: { "2026-09": { usd: 1, at: "2026-09-24T14:00:30" } } }),
      ),
    ).not.toThrow();
    expect(
      parseConfig(
        JSON.stringify({ opencodeReportedUSD: { "2026-09": { usd: 214, at: "2026-09-24T14:00" } } }),
      ).opencodeReportedUSD,
    ).toEqual({ "2026-09": { usd: 214, at: "2026-09-24T14:00" } });
  });
});
