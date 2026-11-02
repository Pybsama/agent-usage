import { expect, test, describe, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseSnapshot,
  readSnapshots,
  bestSnapshotFor,
  bestSnapshots,
  frozenByAnchorWindow,
  predatesCurrentFiveHour,
  type RateLimitSnapshot,
  FIVE_HOUR_SPAN_SECONDS,
  SEVEN_DAY_SPAN_SECONDS,
} from "../src/ratelimits";
import { FIVE_HOUR_SECONDS, SEVEN_DAY_SECONDS } from "../src/limits";

const SNAP = {
  ts: 1783260000,
  host: "mini",
  model_id: "claude-opus-4-8",
  model_display: "Opus 4.8",
  five_hour: { used_percentage: 21, resets_at: 1783260000 },
  seven_day: { used_percentage: 52, resets_at: 1783418400 },
};

describe("parseSnapshot", () => {
  test("parses a full snapshot", () => {
    const s = parseSnapshot(JSON.stringify(SNAP))!;
    expect(s.host).toBe("mini");
    expect(s.modelId).toBe("claude-opus-4-8");
    expect(s.modelDisplay).toBe("Opus 4.8");
    expect(s.fiveHour).toEqual({ usedPercentage: 21, resetsAt: 1783260000 });
    expect(s.sevenDay).toEqual({ usedPercentage: 52, resetsAt: 1783418400 });
  });

  test("tolerates a missing window (only five_hour present)", () => {
    const s = parseSnapshot(JSON.stringify({ ts: 1, five_hour: SNAP.five_hour }))!;
    expect(s.fiveHour).not.toBeNull();
    expect(s.sevenDay).toBeNull();
    expect(s.host).toBe("unknown");
  });

  test("rejects malformed JSON, missing ts, and window-less snapshots", () => {
    expect(parseSnapshot("not json")).toBeNull();
    expect(parseSnapshot("[]")).toBeNull();
    expect(parseSnapshot(JSON.stringify({ host: "x" }))).toBeNull(); // no ts
    // Present ts but no windows (an API-key session) -> no limit info.
    expect(parseSnapshot(JSON.stringify({ ts: 1, host: "x" }))).toBeNull();
  });

  test("rejects a window missing its numeric fields", () => {
    const s = parseSnapshot(
      JSON.stringify({ ts: 1, five_hour: { used_percentage: "nope" } }),
    );
    expect(s).toBeNull(); // its only window was invalid -> no windows
  });
});

describe("readSnapshots / selection", () => {
  // Fold-time "now" sitting inside both of SNAP's windows, so neither blob is
  // frozen and the fold is decided purely by advancement + capture ts.
  const NOW = SNAP.five_hour.resets_at - 60;
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-usage-rl-"));
    writeFileSync(join(dir, "mini.json"), JSON.stringify({ ...SNAP, ts: 100, host: "mini" }));
    writeFileSync(join(dir, "macpro.json"), JSON.stringify({ ...SNAP, ts: 200, host: "macpro" }));
    writeFileSync(join(dir, "broken.json"), "{ not json");
    writeFileSync(join(dir, "notes.txt"), "ignored, not .json");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("reads valid .json snapshots and skips junk", () => {
    const snaps = readSnapshots(dir);
    expect(snaps.length).toBe(2);
    expect(snaps.map((s) => s.host).sort()).toEqual(["macpro", "mini"]);
  });

  test("equal payloads tie-break by capture timestamp", () => {
    const best = bestSnapshotFor(readSnapshots(dir), NOW, "sevenDay")!;
    expect(best.host).toBe("macpro");
    expect(best.ts).toBe(200);
  });

  test("missing dir -> empty, no throw", () => {
    expect(readSnapshots(join(dir, "does-not-exist"))).toEqual([]);
    expect(bestSnapshots([], NOW)).toEqual({ fiveHour: null, sevenDay: null });
  });
});

describe("frozen-blob demotion", () => {
  const ts = 1_783_418_000;
  /** Mirrors FROZEN_BLOB_GRACE_SECONDS in src/ratelimits.ts (module-private). */
  const FROZEN_GRACE = 15 * 60;
  const live = (host: string, t: number) =>
    parseSnapshot(
      JSON.stringify({
        ts: t,
        host,
        five_hour: { used_percentage: 10, resets_at: t + 3600 },
        seven_day: { used_percentage: 27, resets_at: t + 86400 },
      }),
    )!;
  // An idle session's status line re-renders with rate_limits from its last
  // API turn: capture ts is NOW, but the five_hour reset is days in the past.
  const frozen = (host: string, t: number) =>
    parseSnapshot(
      JSON.stringify({
        ts: t,
        host,
        five_hour: { used_percentage: 25, resets_at: t - 2 * 86400 },
        seven_day: { used_percentage: 53, resets_at: t + 3600 },
      }),
    )!;

  test("a dead five_hour does not condemn the live weekly beside it", () => {
    // `frozen()` has a dead five_hour beside a LIVE weekly one. Judging the
    // blob by its shortest window condemned that weekly reading too — the
    // 2026-09-01 incident. Selection judges each window on its own schedule, so
    // the weekly reading survives and only the five-hour one is dropped.
    const f = frozen("mini", ts);
    expect(predatesCurrentFiveHour(f, ts)).toBe(true);
    expect(bestSnapshotFor([f], ts, "sevenDay")).toBe(f);
    expect(bestSnapshotFor([f], ts, "fiveHour")).toBe(f); // ...but `win()` drops it
  });

  test("an ABSENT five_hour is not evidence of age", () => {
    // The macpro shape. Treating "no five_hour" as OLD would permanently
    // condemn every blob from a host that reports it that way — and that is
    // the blob that held the true reading on 2026-09-01's sibling case.
    const noFive = parseSnapshot(
      JSON.stringify({ ts, host: "macpro", seven_day: { used_percentage: 82, resets_at: ts + 86400 } }),
    )!;
    expect(predatesCurrentFiveHour(noFive, ts)).toBe(false);
  });

  test("provenance is judged on the payload, never on the capture ts", () => {
    // A fresh ts over a dead five_hour (an idle session re-rendering its last
    // API turn) and a ts as old as the reading are the SAME judgement. The ts
    // is the last status-line render, not the last API turn, so it can only be
    // newer than the reading and can never rehabilitate one.
    expect(predatesCurrentFiveHour(frozen("mini", ts), ts)).toBe(true);
    expect(predatesCurrentFiveHour(frozen("mini", ts - 2 * 86400), ts)).toBe(true);
  });

  test("a reset just barely in the past stays within grace", () => {
    const s = parseSnapshot(
      JSON.stringify({
        ts,
        host: "mini",
        five_hour: { used_percentage: 10, resets_at: ts - 120 },
      }),
    )!;
    expect(frozenByAnchorWindow(s, ts)).toBe(false);
    expect(predatesCurrentFiveHour(s, ts)).toBe(false);
  });

  test("a weekly-only blob whose weekly has expired is judged dead by the anchor rule", () => {
    const s = parseSnapshot(
      JSON.stringify({
        ts,
        host: "mini",
        seven_day: { used_percentage: 53, resets_at: ts - 86400 },
      }),
    )!;
    expect(frozenByAnchorWindow(s, ts)).toBe(true);
  });

  // The fossil shape: a blob whose window was still (barely) live at capture,
  // but expired hours ago in wall-clock time. Judged against its own ts it
  // looks live forever; judged against now it is plainly dead.
  test("a window live at capture but long expired by now is dead by wall clock", () => {
    const s = parseSnapshot(
      JSON.stringify({
        ts,
        host: "mini",
        // Clears the grace against its own capture ts by 5 seconds...
        five_hour: { used_percentage: 12, resets_at: ts - FROZEN_GRACE + 5 },
        seven_day: { used_percentage: 7, resets_at: ts + 5 * 86400 },
      }),
    )!;
    expect(predatesCurrentFiveHour(s, ts)).toBe(false); // ...live at capture time,
    expect(predatesCurrentFiveHour(s, ts + 19 * 3600)).toBe(true); // ...dead 19h later.
  });

  test("a live blob beats a fresher one whose five_hour has reset", () => {
    // Provenance: the live blob was produced inside the current five-hour
    // window, so it strictly postdates the other however the percentages sit.
    const best = bestSnapshotFor([live("mini", ts - 600), frozen("idle", ts)], ts, "sevenDay")!;
    expect(best.ts).toBe(ts - 600);
    expect(best.sevenDay!.usedPercentage).toBe(27);
  });

  test("a pool with no CURRENT payload still yields the most advanced of it", () => {
    const best = bestSnapshotFor([frozen("a", ts - 600), frozen("b", ts)], ts, "sevenDay")!;
    // `frozen()` derives its weekly reset from the capture ts, so b's weekly
    // window is the LATER one and it wins on advancement — not on the ts
    // tie-break, which needs identical windows (see the tie-break test above).
    expect(best.host).toBe("b");
  });

  test("a window nobody carries selects null without disturbing the other", () => {
    const weeklyOnly = parseSnapshot(
      JSON.stringify({ ts, host: "macpro", seven_day: { used_percentage: 82, resets_at: ts + 86400 } }),
    )!;
    expect(bestSnapshots([weeklyOnly], ts)).toEqual({
      fiveHour: null,
      sevenDay: weeklyOnly,
    });
  });

  // The incident: an interactive session on an otherwise-headless host left a
  // fossil that was live at ITS capture ts and reports a HIGHER weekly % than
  // the live remote blob under an identical weekly reset — so it won on
  // advancement and, its own 5h window having expired, suppressed the
  // 5-hour gauge entirely. Wall-clock freezing demotes it before that compare.
  test("a fossil never outranks a live blob on weekly %", () => {
    const weekReset = ts + 5 * 86400;
    const fossil = parseSnapshot(
      JSON.stringify({
        ts: ts - 19 * 3600,
        host: "example-mini",
        five_hour: { used_percentage: 12, resets_at: ts - 19 * 3600 - FROZEN_GRACE + 5 },
        seven_day: { used_percentage: 7, resets_at: weekReset },
      }),
    )!;
    const liveRemote = parseSnapshot(
      JSON.stringify({
        ts,
        host: "example-laptop",
        five_hour: { used_percentage: 1, resets_at: ts + 2 * 3600 },
        seven_day: { used_percentage: 0, resets_at: weekReset },
      }),
    )!;
    const best = bestSnapshots([fossil, liveRemote], ts);
    expect(best.sevenDay!.host).toBe("example-laptop");
    expect(best.fiveHour!.fiveHour!.resetsAt).toBeGreaterThan(ts); // a LIVE 5h gauge
  });
});

describe("advancement ordering (idle blobs lagging WITHIN the current windows)", () => {
  const ts = 1_783_418_000;
  const fiveReset = ts + 3600;
  const weekReset = ts + 5 * 86400;
  const snap = (opts: {
    host: string;
    t: number;
    five?: { pct: number; resets?: number };
    week?: { pct: number; resets?: number };
  }) =>
    parseSnapshot(
      JSON.stringify({
        ts: opts.t,
        host: opts.host,
        five_hour: opts.five
          ? { used_percentage: opts.five.pct, resets_at: opts.five.resets ?? fiveReset }
          : undefined,
        seven_day: opts.week
          ? { used_percentage: opts.week.pct, resets_at: opts.week.resets ?? weekReset }
          : undefined,
      }),
    )!;

  test("a lagging blob with a FRESHER ts loses to the more advanced one", () => {
    // The incident shape: an idle session re-renders with 0%/6% from earlier
    // in the same windows and writes it AFTER the live 41%/14% snapshot.
    const liveSnap = snap({ host: "mini", t: ts - 300, five: { pct: 41 }, week: { pct: 14 } });
    const idle = snap({ host: "macpro", t: ts, five: { pct: 0 }, week: { pct: 6 } });
    expect(bestSnapshotFor([liveSnap, idle], ts, "sevenDay")!.host).toBe("mini");
    expect(bestSnapshotFor([idle, liveSnap], ts, "sevenDay")!.host).toBe("mini");
    // Order-independence is the property the pairwise rule lacked, so it is
    // asserted on the 5-hour window too rather than assumed to travel.
    expect(bestSnapshotFor([liveSnap, idle], ts, "fiveHour")!.host).toBe("mini");
    expect(bestSnapshotFor([idle, liveSnap], ts, "fiveHour")!.host).toBe("mini");
  });

  test("weekly % dominates the 5h window (5h resets don't mask weekly lag)", () => {
    // After a 5h rollover the live blob's 5h % is LOWER than the idle blob's,
    // but its later 5h reset + higher weekly % still mark it as newer. (The
    // idle blob's rolled-over 5h window is also expired at `ts`, so frozen
    // demotion independently reaches the same verdict — belt and braces.)
    const idle = snap({
      host: "a",
      t: ts,
      five: { pct: 80, resets: fiveReset - 5 * 3600 + 60 },
      week: { pct: 10 },
    });
    const liveSnap = snap({ host: "b", t: ts - 60, five: { pct: 2 }, week: { pct: 12 } });
    expect(bestSnapshotFor([idle, liveSnap], ts, "sevenDay")!.host).toBe("b");
  });

  test("a new weekly window beats any percentage from the old one", () => {
    const oldWeek = snap({ host: "a", t: ts, week: { pct: 96, resets: weekReset - 7 * 86400 + 60 } });
    const newWeek = snap({ host: "b", t: ts - 120, week: { pct: 1 } });
    expect(bestSnapshotFor([oldWeek, newWeek], ts, "sevenDay")!.host).toBe("b");
  });

  test("the 5-hour window is ordered by its OWN percentage", () => {
    // The old single-snapshot key read weekly first and fell through to the
    // five-hour figures only on an exact weekly tie. Per window there is no
    // fall-through: the 5-hour card is decided by the 5-hour reading alone,
    // and the weekly card by the weekly one.
    const behind = snap({ host: "a", t: ts, five: { pct: 10 }, week: { pct: 20 } });
    const ahead = snap({ host: "b", t: ts - 200, five: { pct: 41 }, week: { pct: 14 } });
    expect(bestSnapshotFor([behind, ahead], ts, "fiveHour")!.host).toBe("b");
    expect(bestSnapshotFor([behind, ahead], ts, "sevenDay")!.host).toBe("a");
  });

  // THE CYCLE THAT ENDED THE SINGLE-SNAPSHOT APPROACH, as a regression harness.
  // A > B by advancement, B > C by advancement, C > A by provenance — no total
  // order over the three, so "the single best blob" was not a well-defined
  // question. Each pair is asserted within ONE window, where the answer is.
  describe("the 3x3 provenance matrix", () => {
    const A = snap({ host: "A-old", t: ts, five: { pct: 61, resets: ts - 6 * 3600 }, week: { pct: 95 } });
    const B = snap({ host: "B-unknown", t: ts - 3000, week: { pct: 82 } });
    const C = snap({ host: "C-current", t: ts - 30, five: { pct: 4 }, week: { pct: 40 } });

    test("OLD beats UNKNOWN on advancement — the 2026-09-01 incident", () => {
      expect(bestSnapshotFor([A, B], ts, "sevenDay")!.host).toBe("A-old");
      expect(bestSnapshotFor([B, A], ts, "sevenDay")!.host).toBe("A-old");
    });

    test("UNKNOWN beats CURRENT on advancement", () => {
      expect(bestSnapshotFor([B, C], ts, "sevenDay")!.host).toBe("B-unknown");
      expect(bestSnapshotFor([C, B], ts, "sevenDay")!.host).toBe("B-unknown");
    });

    test("CURRENT beats OLD on provenance — a mid-window counter reset", () => {
      expect(bestSnapshotFor([A, C], ts, "sevenDay")!.host).toBe("C-current");
      expect(bestSnapshotFor([C, A], ts, "sevenDay")!.host).toBe("C-current");
    });

    test("all three together resolve to ONE answer, whatever the file order", () => {
      // The pairwise rule had no answer here. The filter form does: C is
      // CURRENT, so A (which provably predates the current 5h window) is
      // dropped, and B and C are then ordered by weekly advancement.
      for (const order of [
        [A, B, C],
        [C, B, A],
        [B, A, C],
        [A, C, B],
      ]) {
        expect(bestSnapshotFor(order, ts, "sevenDay")!.host).toBe("B-unknown");
      }
    });

    test("a blob carrying no weekly cannot change the weekly answer", () => {
      // Round 3's blocker. `anyCurrent` was read off every snapshot on disk, so
      // this 5h-only payload demoted A and moved the weekly card 95 -> 82.
      const fiveOnly = snap({ host: "D-fiveonly", t: ts - 10, five: { pct: 4 } });
      expect(bestSnapshotFor([A, B, fiveOnly], ts, "sevenDay")!.host).toBe("A-old");
      // ...and it still supplies the 5-hour card, which A cannot.
      expect(bestSnapshotFor([A, B, fiveOnly], ts, "fiveHour")!.host).toBe("D-fiveonly");
    });
  });
});

// ---------------------------------------------------------------------------
// Properties of the four-step selection that the incident fixtures above do NOT
// pin. Each was added after a mutation of the shipped code left the whole suite
// green — the step's absence has to be visible from the outside, or the four
// steps are prose.
// ---------------------------------------------------------------------------
describe("the selection steps are individually load-bearing", () => {
  const ts = 1_783_418_000;
  const GRACE = 15 * 60;
  const mk = (
    host: string,
    t: number,
    five: { pct: number; resets: number } | null,
    week: { pct: number; resets: number } | null,
  ) =>
    parseSnapshot(
      JSON.stringify({
        ts: t,
        host,
        five_hour: five ? { used_percentage: five.pct, resets_at: five.resets } : undefined,
        seven_day: week ? { used_percentage: week.pct, resets_at: week.resets } : undefined,
      }),
    )!;

  test("step 2 (LIVE): an expired copy of the window cannot vote on provenance", () => {
    // X carries a live five_hour but a weekly window that ENDED two hours ago;
    // Y carries the live weekly reading and a five_hour that reset 25 min ago.
    // If the expired weekly stayed in the pool it would make the pool
    // "CURRENT" through X, dropping Y as OLD — and `win()` then discards X's
    // dead weekly, blanking the card entirely.
    const X = mk("X", ts, { pct: 3, resets: ts + 3600 }, { pct: 99, resets: ts - 2 * 3600 });
    const Y = mk("Y", ts, { pct: 80, resets: ts - 25 * 60 }, { pct: 12, resets: ts + 5 * 86400 });
    expect(bestSnapshotFor([X, Y], ts, "sevenDay")!.sevenDay!.usedPercentage).toBe(12);
    expect(bestSnapshotFor([Y, X], ts, "sevenDay")!.sevenDay!.usedPercentage).toBe(12);
  });

  test("step 4 (ADVANCEMENT): a newer window outranks a higher percentage", () => {
    // Both survive step 2 — the old window's reset is 10 minutes ago, inside
    // the grace band — so this reaches the compare instead of being filtered
    // out first. Ordering by percentage before reset would pick the 96%, whose
    // window `win()` then drops.
    const old = mk("old", ts, null, { pct: 96, resets: ts - 600 });
    const now = mk("now", ts, null, { pct: 1, resets: ts + 7 * 86400 });
    expect(bestSnapshotFor([old, now], ts, "sevenDay")!.host).toBe("now");
    expect(bestSnapshotFor([now, old], ts, "sevenDay")!.host).toBe("now");
    // Same shape one window over, where a 10-minute-old reset happens every
    // five hours in production.
    const o5 = mk("old5", ts, { pct: 96, resets: ts - 600 }, null);
    const n5 = mk("new5", ts, { pct: 1, resets: ts + 5 * 3600 }, null);
    expect(bestSnapshotFor([o5, n5], ts, "fiveHour")!.host).toBe("new5");
    expect(bestSnapshotFor([n5, o5], ts, "fiveHour")!.host).toBe("new5");
  });

  test("the grace band is a freshness tolerance, NOT a proof of provenance", () => {
    // `fossil`'s five_hour reset ten minutes ago: inside the grace band, but it
    // was plainly not produced in the current window. Reading grace as
    // provenance made it CURRENT, which demoted `mini` — the MORE ADVANCED
    // reading, whose own five_hour is equally expired — and so reproduced the
    // 2026-09-01 answer for the first fifteen minutes of every five-hour
    // window. (Neither payload here is live; the filter never drops one that
    // is.)
    const mini = mk("mini", ts - 40 * 60, { pct: 90, resets: ts - 3 * 3600 }, { pct: 95, resets: ts + 2 * 86400 });
    const fossil = mk("fossil", ts - 8 * 3600, { pct: 70, resets: ts - 600 }, { pct: 82, resets: ts + 2 * 86400 });
    for (let dt = 0; dt <= GRACE; dt += 300) {
      expect(bestSnapshotFor([mini, fossil], ts + dt, "sevenDay")!.sevenDay!.usedPercentage).toBe(95);
    }
    // A payload whose window is genuinely still running DOES prove provenance.
    const live = mk("live", ts, { pct: 4, resets: ts + 4 * 3600 }, { pct: 40, resets: ts + 2 * 86400 });
    expect(bestSnapshotFor([mini, live], ts, "sevenDay")!.sevenDay!.usedPercentage).toBe(40);
  });

  test("a float tail in used_percentage does not outrank the capture ts", () => {
    // The live mini file has carried `7.000000000000001`. Comparing the raw
    // floats let an 8.9e-16 tail hand the window to a six-hour-old payload.
    const fossil = mk("fossil", ts - 6 * 3600, null, { pct: 7.000000000000001, resets: ts + 2 * 86400 });
    const live = mk("live", ts, null, { pct: 7, resets: ts + 2 * 86400 });
    expect(bestSnapshotFor([fossil, live], ts, "sevenDay")!.host).toBe("live");
    expect(bestSnapshotFor([live, fossil], ts, "sevenDay")!.host).toBe("live");
  });

  test("an exact tie still resolves deterministically", () => {
    // Two hosts reporting the same window at the same percentage in the same
    // second is ordinary. The winner is not merely a number — it supplies
    // `host`, `capturedAt` and `stale` to the card — so without a deterministic
    // final key the badge flips with `readdirSync` order, and RENAMING a
    // snapshot file could change whether the dashboard says "stale".
    const week = { pct: 50, resets: ts + 2 * 86400 };
    const a = mk("mini", ts - 60, null, week);
    const b = mk("macpro", ts - 60, null, week);
    expect(bestSnapshotFor([a, b], ts, "sevenDay")!.host).toBe("macpro");
    expect(bestSnapshotFor([b, a], ts, "sevenDay")!.host).toBe("macpro");
  });

  test("the winning OBJECT is order-independent through every filter", () => {
    // `laptop` is CURRENT, so `mini` is correctly dropped as OLD and `macpro`
    // (UNKNOWN, undatable) supplies the weekly reading. The assertion is that
    // all six permutations agree on the OBJECT, not just on 50%.
    const week = { pct: 50, resets: ts + 2 * 86400 };
    const a = mk("mini", ts - 60, { pct: 5, resets: ts - 3 * 3600 }, week);
    const b = mk("macpro", ts - 60, null, week);
    const c = mk("laptop", ts, { pct: 1, resets: ts + 2 * 3600 }, null);
    const hosts = new Set(
      [[a, b, c], [b, a, c], [c, a, b], [c, b, a], [b, c, a], [a, c, b]].map(
        (p) => bestSnapshotFor(p, ts, "sevenDay")!.host,
      ),
    );
    expect([...hosts]).toEqual(["macpro"]);
  });
});

// `readSnapshots` sorts, and that is load-bearing rather than cosmetic:
// `compareWithin` is a total PREORDER, so payloads identical on every ordering
// key tie and the first one seen wins. The winner supplies `host`,
// `capturedAt`, `stale` and the model to the card.
describe("step 3b (RESET PROVENANCE): a declared mid-window counter reset", () => {
  // The 2026-09-05 shape, as measured on the production files: the counters
  // restarted ~19:50Z the evening before; the mini rendered a live 10% inside
  // a five-hour window that opened after the reset, while an idle macpro
  // session kept re-rendering the pre-reset 48% — no five_hour (UNKNOWN), a
  // fresh ts — for eleven hours. Same weekly resets_at on both.
  const weekReset = 1_788_861_600; // 2026-09-08T10:00Z
  const resetAt = "2026-09-04T19:49:48Z"; // 1_788_551_388
  const now = 1_788_593_848; // 2026-09-05T07:37Z
  const mk = (o: {
    host: string;
    t: number;
    five?: { pct: number; resets: number };
    week: { pct: number; resets?: number };
  }) =>
    parseSnapshot(
      JSON.stringify({
        ts: o.t,
        host: o.host,
        five_hour: o.five ? { used_percentage: o.five.pct, resets_at: o.five.resets } : undefined,
        seven_day: { used_percentage: o.week.pct, resets_at: o.week.resets ?? weekReset },
      }),
    )!;
  const mk5 = (o: { host: string; t: number; five: { pct: number; resets: number } }) =>
    parseSnapshot(
      JSON.stringify({
        ts: o.t,
        host: o.host,
        five_hour: { used_percentage: o.five.pct, resets_at: o.five.resets },
      }),
    )!;
  const mini = mk({ host: "mini", t: now - 60, five: { pct: 34, resets: 1_788_595_200 }, week: { pct: 10 } });
  const macpro = mk({ host: "macpro", t: now - 30, week: { pct: 48 } });

  test("without a declared reset the pre-reset 48% wins on advancement (the bug)", () => {
    expect(bestSnapshotFor([mini, macpro], now, "sevenDay")!.host).toBe("macpro");
  });

  test("with it, a payload that provably postdates the reset beats one that cannot", () => {
    expect(bestSnapshotFor([mini, macpro], now, "sevenDay", resetAt)!.host).toBe("mini");
    expect(bestSnapshotFor([macpro, mini], now, "sevenDay", resetAt)!.host).toBe("mini");
    // The reading itself, not just the host: the card shows the post-reset number.
    expect(bestSnapshotFor([mini, macpro], now, "sevenDay", resetAt)!.sevenDay!.usedPercentage).toBe(10);
  });

  test("the proof is the five-hour window, and it must have OPENED after the reset", () => {
    // Two hours after the reset, two live five-hour windows: one that opened
    // an hour BEFORE the reset (a pre-reset render — 58% — still inside its
    // window, so CURRENT and not touched by step 3) and one that opened after
    // it. Only the second proves anything.
    const r = Date.parse(resetAt) / 1000;
    const now2 = r + 2 * 3600;
    const straddling = mk({ host: "mini-old", t: now2 - 40, five: { pct: 90, resets: r + 4 * 3600 }, week: { pct: 58 } });
    const proven = mk({ host: "mini-new", t: now2 - 50, five: { pct: 3, resets: r + 5 * 3600 + 900 }, week: { pct: 10 } });
    expect(bestSnapshotFor([straddling, proven], now2, "sevenDay", resetAt)!.host).toBe("mini-new");
    expect(bestSnapshotFor([proven, straddling], now2, "sevenDay", resetAt)!.host).toBe("mini-new");
    // The grid grace is the boundary: 899 s short of it the window is not
    // proof, and the pre-reset percentage wins on advancement as before.
    const shy = mk({ host: "mini-shy", t: now2 - 50, five: { pct: 3, resets: r + 5 * 3600 + 899 }, week: { pct: 10 } });
    expect(bestSnapshotFor([straddling, shy], now2, "sevenDay", resetAt)!.host).toBe("mini-old");
  });

  test("the step is NOT bounded in time: the fossil outlives any horizon", () => {
    // Fix round 1 bounded the step at 24 h; the verify pass executed the
    // measured shape past it and watched the fossil win again, the record take
    // its 48, and the next live reading open a second false drop-run. Nothing
    // reaps the fossil and its ts refreshes while idle, so the filter holds for
    // as long as the reset sits inside the window.
    const r = Date.parse(resetAt) / 1000;
    for (const hours of [11, 25, 60]) {
      const t = r + hours * 3600;
      const fossil = mk({ host: "macpro", t: t - 30, week: { pct: 48 } });
      // Below the fossil's 48% in every arm, or advancement alone would decide.
      const live = mk({ host: "mini", t: t - 60, five: { pct: 3, resets: t + 3600 }, week: { pct: Math.min(5 + hours, 40) } });
      expect(bestSnapshotFor([fossil, live], t, "sevenDay", resetAt)!.host).toBe("mini");
    }
  });

  test("the five-hour window never reads the reset, even beside a weekly-less blob", () => {
    const fiveOnly = mk5({ host: "five-only", t: now - 10, five: { pct: 60, resets: 1_788_595_200 } });
    expect(bestSnapshotFor([mini, fiveOnly, macpro], now, "fiveHour", resetAt)!.host).toBe("five-only");
  });

  test("with no proof in the pool, nothing is dropped", () => {
    const other = mk({ host: "other", t: now - 10, week: { pct: 12 } });
    expect(bestSnapshotFor([other, macpro], now, "sevenDay", resetAt)!.host).toBe("macpro");
  });

  test("a reset outside this weekly window is not this window's business", () => {
    // The July clamp still in the config: long before resets_at - 7d.
    expect(bestSnapshotFor([mini, macpro], now, "sevenDay", "2026-07-15T14:40:00Z")!.host).toBe(
      "macpro",
    );
    // ...and the five-hour window never reads it.
    expect(bestSnapshotFor([mini, macpro], now, "fiveHour", resetAt)!.host).toBe("mini");
  });

  test("bestSnapshots threads it to the weekly window only", () => {
    const both = bestSnapshots([mini, macpro], now, resetAt);
    expect(both.sevenDay!.host).toBe("mini");
    expect(both.fiveHour!.host).toBe("mini");
    expect(bestSnapshots([mini, macpro], now).sevenDay!.host).toBe("macpro");
  });

  test("the spans are limits.ts's, spelled locally to avoid the import cycle", () => {
    expect(SEVEN_DAY_SPAN_SECONDS).toBe(SEVEN_DAY_SECONDS);
    expect(FIVE_HOUR_SPAN_SECONDS).toBe(FIVE_HOUR_SECONDS);
  });
});

describe("the read is deterministic, so a tie cannot depend on directory layout", () => {
  test("two payloads alike but for their model resolve the same way", () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-usage-tie-"));
    const ts = 1_783_418_000;
    const blob = (model: string) => ({
      ts,
      host: "mini",
      model_id: model,
      model_display: model,
      seven_day: { used_percentage: 50, resets_at: ts + 86400 },
    });
    // Same host, same window, same percentage, same capture second: every
    // ordering key ties, so only the read order can decide.
    //
    // THE FILENAMES ARE THE TEST. An earlier version used `a-opus.json` and
    // `b-fable.json`, which this filesystem returns in sorted order whatever
    // order they were created in — so removing `.sort()` changed nothing and
    // the test could not fail. These two are created in reverse-sorted order
    // and the guard below asserts `readdirSync` really does hand them back that
    // way, so the sort is the only thing that can put `aa` first. The guard
    // makes this test's redness a property of the filesystem: on one that
    // returns entries already sorted it fails loudly here rather than passing
    // vacuously, which is the right way round. CI is macOS-only.
    writeFileSync(join(dir, "zz.json"), JSON.stringify(blob("Fable")));
    writeFileSync(join(dir, "aa.json"), JSON.stringify(blob("Opus")));
    expect(readdirSync(dir)).not.toEqual([...readdirSync(dir)].sort());
    expect(bestSnapshotFor(readSnapshots(dir), ts, "sevenDay")!.modelDisplay).toBe("Opus");
    rmSync(dir, { recursive: true, force: true });
  });
});

// The record's gate is main's pre-per-window rule, held while the provenance
// question goes to its own plan. Selection does NOT use it — it judges each
// window on its own schedule — and that difference is why both exist.
describe("frozenByAnchorWindow is main's rule, held", () => {
  const ts = 1_783_418_000;
  const mk = (five: unknown, week: unknown) =>
    parseSnapshot(JSON.stringify({ ts, host: "h", five_hour: five, seven_day: week }))!;

  test("a dead five_hour condemns the payload even beside a live weekly", () => {
    const s = mk(
      { used_percentage: 3, resets_at: ts - 4 * 3600 },
      { used_percentage: 55, resets_at: ts + 86400 },
    );
    expect(frozenByAnchorWindow(s, ts)).toBe(true);
    // ...which is exactly where it differs from selection, which reads that
    // live weekly window happily.
    expect(bestSnapshotFor([s], ts, "sevenDay")).toBe(s);
  });

  test("with no five_hour it falls back to the weekly window", () => {
    expect(frozenByAnchorWindow(mk(null, { used_percentage: 55, resets_at: ts - 86400 }), ts)).toBe(true);
    expect(frozenByAnchorWindow(mk(null, { used_percentage: 55, resets_at: ts + 86400 }), ts)).toBe(false);
  });

  test("a live five_hour clears it however old the weekly is", () => {
    expect(
      frozenByAnchorWindow(
        mk({ used_percentage: 3, resets_at: ts + 3600 }, { used_percentage: 55, resets_at: ts - 86400 }),
        ts,
      ),
    ).toBe(false);
  });
});

// The two remaining judgement calls in the compare, each stated as a test
// because each is a one-character change that nothing else would catch.
describe("selection boundaries that are choices, not accidents", () => {
  const ts = 1_783_418_000;
  const mk = (h: string, t: number, five: unknown, week: unknown) =>
    parseSnapshot(JSON.stringify({ ts: t, host: h, five_hour: five, seven_day: week }))!;

  test("a five_hour resetting EXACTLY now is not evidence of the current window", () => {
    // `> nowSec`, matching `win()`'s `resetsAt <= nowSec -> drop`: a window that
    // has reached its reset is over, and an over window cannot witness the
    // window we are in. With `>=` the edge blob would count as CURRENT and
    // demote the fossil, changing the weekly answer on the strength of one
    // second.
    const edge = mk("edge", ts, { used_percentage: 4, resets_at: ts }, { used_percentage: 40, resets_at: ts + 2 * 86400 });
    const fossil = mk("fossil", ts - 8 * 3600, { used_percentage: 70, resets_at: ts - 6 * 3600 }, { used_percentage: 88, resets_at: ts + 2 * 86400 });
    expect(bestSnapshotFor([edge, fossil], ts, "sevenDay")!.sevenDay!.usedPercentage).toBe(88);
    // One second earlier the window IS still running, and the fossil goes.
    expect(bestSnapshotFor([edge, fossil], ts - 1, "sevenDay")!.sevenDay!.usedPercentage).toBe(40);
  });

  test("percentages are compared to two decimals, not rounded to whole percent", () => {
    // The status line reports whole percent today, so this only ever bites if
    // that changes — but rounding to 0dp would merge two genuinely different
    // readings and hand the window to the capture ts instead. 2dp is past
    // anything the status line distinguishes and clear of float noise (a live
    // file has carried `7.000000000000001`).
    const week = (pct: number) => ({ used_percentage: pct, resets_at: ts + 2 * 86400 });
    // Both round to 7 at whole percent, so 0dp would merge them and fall
    // through to the capture ts — which favours `lower`, the older reading.
    const lower = mk("lower", ts, null, week(7.2));
    const higher = mk("higher", ts - 600, null, week(7.4));
    expect(bestSnapshotFor([lower, higher], ts, "sevenDay")!.host).toBe("higher");
    expect(bestSnapshotFor([higher, lower], ts, "sevenDay")!.host).toBe("higher");
  });
});

describe("a carried five_hour_last: proof for step 3b, no currentness claim", () => {
  // The 2026-09-06 shape, on a fixture clock: the mini's 5-hour window rolled
  // at 03:50Z, an idle session re-rendered at 05:39Z with seven_day 49% and no
  // five_hour, and the capture script carried the file's last real five_hour
  // under `five_hour_last`. It proves this host's last turn was post-reset, and
  // says nothing about whether the host is current — the one payload class
  // step 3 demotes is exactly what a carried EXPIRED five_hour would be.
  const weekReset = 1_788_861_600; // 2026-09-08T10:00Z
  const resetAt = "2026-09-04T19:49:48Z";
  const now = 1_788_673_200; // 2026-09-06T05:40Z
  const idle = parseSnapshot(
    JSON.stringify({
      ts: now - 60,
      host: "mini",
      five_hour: null,
      five_hour_last: { used_percentage: 16, resets_at: now - 6600 },
      seven_day: { used_percentage: 49, resets_at: weekReset },
    }),
  )!;
  const macproProven = parseSnapshot(
    JSON.stringify({
      ts: now - 17 * 3600,
      host: "macpro",
      five_hour: { used_percentage: 81, resets_at: now - 12 * 3600 },
      seven_day: { used_percentage: 30, resets_at: weekReset },
    }),
  )!;

  test("parses, and is neither OLD nor frozen", () => {
    expect(idle.fiveHourLast).toEqual({ usedPercentage: 16, resetsAt: now - 6600 });
    expect(predatesCurrentFiveHour(idle, now)).toBe(false);
    expect(frozenByAnchorWindow(idle, now)).toBe(false);
  });

  test("proves post-reset production at step 3b (the 2026-09-06 outage)", () => {
    expect(bestSnapshotFor([idle, macproProven], now, "sevenDay", resetAt)!.host).toBe("mini");
    expect(bestSnapshotFor([macproProven, idle], now, "sevenDay", resetAt)!.host).toBe("mini");
  });

  test("one that opened BEFORE the reset proves nothing", () => {
    const r = Date.parse(resetAt) / 1000;
    const fossil = parseSnapshot(
      JSON.stringify({
        ts: now - 60,
        host: "mini",
        five_hour_last: { used_percentage: 16, resets_at: r - 3600 },
        seven_day: { used_percentage: 49, resets_at: weekReset },
      }),
    )!;
    expect(bestSnapshotFor([fossil, macproProven], now, "sevenDay", resetAt)!.host).toBe("macpro");
  });

  test("step 3 still reads the payload as UNKNOWN: a peer's running window with an older, lower weekly does not displace it", () => {
    const peerRunning = parseSnapshot(
      JSON.stringify({
        ts: now - 2 * 3600,
        host: "macpro",
        five_hour: { used_percentage: 20, resets_at: now + 3 * 3600 },
        seven_day: { used_percentage: 30, resets_at: weekReset },
      }),
    )!;
    expect(bestSnapshotFor([idle, peerRunning], now, "sevenDay")!.host).toBe("mini");
    expect(bestSnapshotFor([idle, peerRunning], now, "sevenDay", resetAt)!.host).toBe("mini");
  });

  test("it never bears the five-hour window", () => {
    expect(bestSnapshotFor([idle], now, "fiveHour")).toBeNull();
  });

  test("a carried window still RUNNING is not currentness either: step 3 does not use it to demote an OLD peer", () => {
    // Reachable: a real turn writes a five_hour, the next idle render moves it
    // to five_hour_last while it is still running. If `hasCurrentFiveHour`
    // read it, this idle 20% would demote a peer's OLD 95% — the 2026-09-01
    // incident class, re-opened from the other side.
    const running = parseSnapshot(
      JSON.stringify({
        ts: now - 60,
        host: "mini",
        five_hour_last: { used_percentage: 3, resets_at: now + 3600 },
        seven_day: { used_percentage: 20, resets_at: weekReset },
      }),
    )!;
    const oldPeer = parseSnapshot(
      JSON.stringify({
        ts: now - 3 * 3600,
        host: "macpro",
        five_hour: { used_percentage: 70, resets_at: now - 7200 },
        seven_day: { used_percentage: 95, resets_at: weekReset },
      }),
    )!;
    expect(bestSnapshotFor([running, oldPeer], now, "sevenDay")!.host).toBe("macpro");
    expect(bestSnapshotFor([oldPeer, running], now, "sevenDay")!.host).toBe("macpro");
  });
});

describe("the weekly window picks the newest API turn across hosts", () => {
  const NOW = 1_800_000_000;
  const RESET = NOW + 86400;
  const snap = (
    host: string,
    pct: number,
    turnedAt: number | null,
    resetsAt = RESET,
  ): RateLimitSnapshot => ({
    ts: NOW - 5,
    host,
    modelId: "m",
    modelDisplay: "M",
    fiveHour: null,
    fiveHourLast: null,
    sevenDay: { usedPercentage: pct, resetsAt },
    turnedAt,
  });

  test("parseSnapshot reads turned_at, and anything but a number is no clock", () => {
    const text = (turned_at: unknown) =>
      JSON.stringify({ ts: NOW, seven_day: { used_percentage: 1, resets_at: RESET }, turned_at });
    expect(parseSnapshot(text(NOW - 3))!.turnedAt).toBe(NOW - 3);
    expect(parseSnapshot(text("soon"))!.turnedAt).toBeNull();
    expect(parseSnapshot(text(undefined))!.turnedAt).toBeNull();
  });

  test("a mid-window reset on one host beats an idle host's higher reading", () => {
    const best = bestSnapshotFor([snap("macpro", 72, NOW - 9000), snap("mini", 3, NOW - 10)], NOW, "sevenDay")!;
    expect(best.host).toBe("mini");
  });

  test("a host with no clock suspends the rule, so its higher reading is not hidden during rollout", () => {
    const hosts = [snap("macpro", 85, null), snap("mini", 78, NOW - 10)];
    expect(bestSnapshotFor(hosts, NOW, "sevenDay")!.host).toBe("macpro");
    const lower = [snap("macpro", 70, null), snap("mini", 78, NOW - 9000)];
    expect(bestSnapshotFor(lower, NOW, "sevenDay")!.host).toBe("mini");
  });

  test("a clockless file last written BEFORE the newest turn cannot hold a newer reading, so a reset still lands", () => {
    const idle = { ...snap("macpro", 72, null), ts: NOW - 40000 };
    expect(bestSnapshotFor([idle, snap("mini", 3, NOW - 10)], NOW, "sevenDay")!.host).toBe("mini");
    // In the turn's own second it may have, so the step stands aside.
    const same = { ...snap("macpro", 72, null), ts: NOW - 10 };
    expect(bestSnapshotFor([same, snap("mini", 3, NOW - 10)], NOW, "sevenDay")!.host).toBe("macpro");
    const before = { ...snap("macpro", 72, null), ts: NOW - 11 };
    expect(bestSnapshotFor([before, snap("mini", 3, NOW - 10)], NOW, "sevenDay")!.host).toBe("mini");
  });

  test("a clockless file in an OLDER weekly window does not suspend it", () => {
    const hosts = [
      snap("old", 99, null, RESET - 3600),
      snap("macpro", 72, NOW - 9000),
      snap("mini", 3, NOW - 10),
    ];
    expect(bestSnapshotFor(hosts, NOW, "sevenDay")!.host).toBe("mini");
  });

  test("an older weekly window's newer turn cannot beat the latest window", () => {
    const hosts = [snap("old", 90, NOW - 5, RESET - 3600), snap("mini", 2, NOW - 500)];
    expect(bestSnapshotFor(hosts, NOW, "sevenDay")!.host).toBe("mini");
  });

  test("a newer weekly window still wins, dated or not", () => {
    const best = bestSnapshotFor([snap("mini", 80, NOW - 10), snap("macpro", 1, null, RESET + 7 * 86400)], NOW, "sevenDay")!;
    expect(best.host).toBe("macpro");
  });

  test("the same turn second falls back to the higher reading, and no clocks at all to advancement", () => {
    expect(bestSnapshotFor([snap("a", 70, NOW - 10), snap("b", 71, NOW - 10)], NOW, "sevenDay")!.host).toBe("b");
    expect(bestSnapshotFor([snap("a", 70, null), snap("b", 71, null)], NOW, "sevenDay")!.host).toBe("b");
  });

  test("the five-hour window ignores the clock", () => {
    const five = { usedPercentage: 10, resetsAt: NOW + 3600 };
    const older = { ...snap("a", 70, NOW - 9000), fiveHour: { ...five, usedPercentage: 40 } };
    const newer = { ...snap("b", 71, NOW - 10), fiveHour: five };
    expect(bestSnapshotFor([older, newer], NOW, "fiveHour")!.host).toBe("a");
  });
});
