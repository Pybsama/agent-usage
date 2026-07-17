import { expect, test, describe, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseSnapshot,
  readSnapshots,
  bestSnapshot,
  isFrozenBlob,
} from "../src/ratelimits";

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

describe("readSnapshots / bestSnapshot", () => {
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
    const best = bestSnapshot(readSnapshots(dir), NOW)!;
    expect(best.host).toBe("macpro");
    expect(best.ts).toBe(200);
  });

  test("missing dir -> empty, no throw", () => {
    expect(readSnapshots(join(dir, "does-not-exist"))).toEqual([]);
    expect(bestSnapshot([], NOW)).toBeNull();
  });
});

describe("isFrozenBlob / frozen-blob demotion", () => {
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

  test("detects a blob whose anchor window has expired by now", () => {
    expect(isFrozenBlob(frozen("mini", ts), ts)).toBe(true);
    expect(isFrozenBlob(live("mini", ts), ts)).toBe(false);
  });

  test("a reset just barely in the past stays within grace", () => {
    const s = parseSnapshot(
      JSON.stringify({
        ts,
        host: "mini",
        five_hour: { used_percentage: 10, resets_at: ts - 120 },
      }),
    )!;
    expect(isFrozenBlob(s, ts)).toBe(false);
  });

  test("falls back to seven_day as the anchor when five_hour is absent", () => {
    const s = parseSnapshot(
      JSON.stringify({
        ts,
        host: "mini",
        seven_day: { used_percentage: 53, resets_at: ts - 86400 },
      }),
    )!;
    expect(isFrozenBlob(s, ts)).toBe(true);
  });

  // The fossil shape: a blob whose window was still (barely) live at capture,
  // but expired hours ago in wall-clock time. Judged against its own ts it
  // looks live forever; judged against now it is plainly dead.
  test("a window live at capture but long expired by now is frozen", () => {
    const s = parseSnapshot(
      JSON.stringify({
        ts,
        host: "mini",
        // Clears the grace against its own capture ts by 5 seconds...
        five_hour: { used_percentage: 12, resets_at: ts - FROZEN_GRACE + 5 },
        seven_day: { used_percentage: 7, resets_at: ts + 5 * 86400 },
      }),
    )!;
    expect(isFrozenBlob(s, ts)).toBe(false); // ...live at capture time,
    expect(isFrozenBlob(s, ts + 19 * 3600)).toBe(true); // ...dead 19h later.
  });

  test("bestSnapshot: any live blob beats a fresher frozen one", () => {
    const best = bestSnapshot([live("mini", ts - 600), frozen("mini", ts)], ts)!;
    expect(best.ts).toBe(ts - 600);
    expect(best.sevenDay!.usedPercentage).toBe(27);
  });

  test("bestSnapshot: all-frozen pool still yields the most advanced of them", () => {
    const best = bestSnapshot([frozen("a", ts - 600), frozen("b", ts)], ts)!;
    expect(best.host).toBe("b");
  });

  // The incident: an interactive session on an otherwise-headless host left a
  // fossil that was live at ITS capture ts and reports a HIGHER weekly % than
  // the live remote blob under an identical weekly reset — so it won
  // advancementKey and, its own 5h window having expired, suppressed the
  // 5-hour gauge entirely. Wall-clock freezing demotes it before that compare.
  test("bestSnapshot: a fossil never outranks a live blob on weekly %", () => {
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
    const best = bestSnapshot([fossil, liveRemote], ts)!;
    expect(best.host).toBe("example-laptop");
    expect(best.fiveHour!.resetsAt).toBeGreaterThan(ts); // a LIVE 5h gauge
  });
});

describe("bestSnapshot advancement ordering (idle blobs lagging WITHIN the current windows)", () => {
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
    expect(bestSnapshot([liveSnap, idle], ts)!.host).toBe("mini");
    expect(bestSnapshot([idle, liveSnap], ts)!.host).toBe("mini");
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
    expect(bestSnapshot([idle, liveSnap], ts)!.host).toBe("b");
  });

  test("a new weekly window beats any percentage from the old one", () => {
    const oldWeek = snap({ host: "a", t: ts, week: { pct: 96, resets: weekReset - 7 * 86400 + 60 } });
    const newWeek = snap({ host: "b", t: ts - 120, week: { pct: 1 } });
    expect(bestSnapshot([oldWeek, newWeek], ts)!.host).toBe("b");
  });

  test("same weekly window, higher 5h percentage wins on the tie", () => {
    const behind = snap({ host: "a", t: ts, five: { pct: 10 }, week: { pct: 14 } });
    const ahead = snap({ host: "b", t: ts - 200, five: { pct: 41 }, week: { pct: 14 } });
    expect(bestSnapshot([behind, ahead], ts)!.host).toBe("b");
  });
});
