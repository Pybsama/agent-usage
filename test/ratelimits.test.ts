import { expect, test, describe, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseSnapshot,
  readSnapshots,
  freshestSnapshot,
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

describe("readSnapshots / freshestSnapshot", () => {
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

  test("freshest wins by capture timestamp", () => {
    const best = freshestSnapshot(readSnapshots(dir))!;
    expect(best.host).toBe("macpro");
    expect(best.ts).toBe(200);
  });

  test("missing dir -> empty, no throw", () => {
    expect(readSnapshots(join(dir, "does-not-exist"))).toEqual([]);
    expect(freshestSnapshot([])).toBeNull();
  });
});

describe("isFrozenBlob / frozen-blob demotion", () => {
  const ts = 1_783_418_000;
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

  test("detects a blob whose anchor window expired long before capture", () => {
    expect(isFrozenBlob(frozen("mini", ts))).toBe(true);
    expect(isFrozenBlob(live("mini", ts))).toBe(false);
  });

  test("a reset just barely in the past stays within grace", () => {
    const s = parseSnapshot(
      JSON.stringify({
        ts,
        host: "mini",
        five_hour: { used_percentage: 10, resets_at: ts - 120 },
      }),
    )!;
    expect(isFrozenBlob(s)).toBe(false);
  });

  test("falls back to seven_day as the anchor when five_hour is absent", () => {
    const s = parseSnapshot(
      JSON.stringify({
        ts,
        host: "mini",
        seven_day: { used_percentage: 53, resets_at: ts - 86400 },
      }),
    )!;
    expect(isFrozenBlob(s)).toBe(true);
  });

  test("freshestSnapshot: any live blob beats a fresher frozen one", () => {
    const best = freshestSnapshot([live("mini", ts - 600), frozen("mini", ts)])!;
    expect(best.ts).toBe(ts - 600);
    expect(best.sevenDay!.usedPercentage).toBe(27);
  });

  test("freshestSnapshot: all-frozen pool still yields the freshest of them", () => {
    const best = freshestSnapshot([frozen("a", ts - 600), frozen("b", ts)])!;
    expect(best.host).toBe("b");
  });
});
