import { expect, test, describe, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseSnapshot,
  readSnapshots,
  freshestSnapshot,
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
