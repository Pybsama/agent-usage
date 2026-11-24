import { expect, test, describe, beforeAll, afterAll } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store";
import { startServer, type RunningServer } from "../src/server";
import {
  buildLimits,
  FABLE_MODEL_PREFIX,
  PROJECTION_AGE_ESCAPE_HOURS,
  PROJECTION_MIN_USED_PCT,
  SEVEN_DAY_SECONDS,
  STALE_SNAPSHOT_SECONDS,
  warmWindowHourly,
  windowHourly,
  type WindowHourly,
} from "../src/limits";
import { MIN_SINGLE_POINT_FIT_PCT, loadCalibrationHistory } from "../src/calibrate";
import { resolveWindow } from "../src/limits";
import { computePace } from "../src/pace";
import { PROFILE_DAYS, project, type HourlyCost } from "../src/projection";
import type { UsageRow } from "../src/parse";
import type { Limits } from "../src/liveview";
import { weeklyOverlayFor, weekSegments } from "../src/series";

// A minimal usage row: only the fields the pricing fold and window filter read
// matter here (model, timestamp, output tokens).
function row(model: string, id: string, output: number, timestamp: string): UsageRow {
  return {
    dedupKey: `${id} `,
    messageId: id,
    requestId: null,
    timestamp,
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
  };
}

let dir: string;
let store: SqliteStore;
let running: RunningServer;
let base: string;
const nowSec = Math.floor(Date.now() / 1000);
const nowIso = new Date().toISOString();

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-limits-"));
  store = new SqliteStore(join(dir, "l.db"), { host: "test" });
  // 1000 Fable output tokens ($50/1M = $0.05) + 1000 Opus ($25/1M = $0.025),
  // both timestamped now so they land inside the weekly window.
  store.upsert(row("claude-fable-5", "m1", 1000, nowIso));
  store.upsert(row("claude-opus-4-8", "m2", 1000, nowIso));
  // An old Fable row well outside the window must be excluded.
  store.upsert(row("claude-fable-5", "m3", 9_000_000, "2020-01-01T00:00:00.000Z"));

  const snapDir = join(dir, "ratelimits");
  mkdirSync(snapDir, { recursive: true });
  writeFileSync(
    join(snapDir, "test.json"),
    JSON.stringify({
      ts: nowSec - 60,
      host: "mini",
      model_id: "claude-opus-4-8",
      model_display: "Opus 4.8",
      five_hour: { used_percentage: 21, resets_at: nowSec + 3 * 3600 },
      seven_day: { used_percentage: 52, resets_at: nowSec + 86400 },
    }),
  );

  running = await startServer({
    heartbeatPath: null,
    store,
    port: 0,
    host: "127.0.0.1",
    roots: [],
    rateLimitsDir: snapDir,
    // Fable consumption is $0.05; a $0.10 budget => estimated 50% used.
    fableWeeklyBudgetUSD: 0.1,
  });
  base = `http://127.0.0.1:${running.port}`;
});

afterAll(() => {
  running.stop();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("GET /api/limits", () => {
  test("returns the freshest snapshot with reset countdowns", async () => {
    const r = await fetch(base + "/api/limits");
    const body = await r.json();
    expect(r.status).toBe(200);
    expect(body.snapshot.host).toBe("mini");
    expect(body.snapshot.modelDisplay).toBe("Opus 4.8");
    expect(body.snapshot.ageSeconds).toBeGreaterThanOrEqual(59);
    expect(body.snapshot.fiveHour.usedPercentage).toBe(21);
    expect(body.snapshot.sevenDay.usedPercentage).toBe(52);
    // resets_at was now+3h / now+1d, so countdowns are close to those.
    expect(body.snapshot.fiveHour.resetsInSeconds).toBeGreaterThan(3 * 3600 - 120);
    expect(body.snapshot.sevenDay.resetsInSeconds).toBeGreaterThan(86400 - 120);
  });

  test("Fable consumption is scoped to the weekly window and priced", async () => {
    const { fable } = await (await fetch(base + "/api/limits")).json();
    expect(fable.alignedToLimit).toBe(true);
    // Only the two in-window rows count: the 9M-token 2020 Fable row is excluded.
    expect(fable.totalTokens).toBe(2000);
    expect(fable.fableTokens).toBe(1000);
    expect(fable.tokenShare).toBeCloseTo(0.5, 5);
    // Fable $0.05 of $0.075 total -> ~0.667 cost share.
    expect(fable.fableCostUSD).toBeCloseTo(0.05, 6);
    expect(fable.costShare).toBeCloseTo(0.05 / 0.075, 4);
  });

  test("estimated limits back-extrapolate from consumption and % used", async () => {
    const body = await (await fetch(base + "/api/limits")).json();
    // Weekly (all-models): $0.075 used at 52% => ~$0.1442 budget, ~$0.0692 left.
    const wk = body.snapshot.sevenDay.estimate;
    expect(wk.costBudgetUSD).toBeCloseTo(0.075 / 0.52, 4);
    expect(wk.costRemainingUSD).toBeCloseTo(0.075 / 0.52 - 0.075, 4);
    expect(wk.tokenBudget).toBe(Math.round(2000 / 0.52));
    // 5-hour window sees the same two recent rows at 21%.
    expect(body.snapshot.fiveHour.estimate.costBudgetUSD).toBeCloseTo(0.075 / 0.21, 4);

    // Fable estimated gauge from the $0.10 calibration: $0.05 => 50% used.
    expect(body.fable.estimate.budgetUSD).toBe(0.1);
    expect(body.fable.estimate.estimatedUsedPercentage).toBeCloseTo(50, 5);
    expect(body.fable.estimate.estimatedRemainingUSD).toBeCloseTo(0.05, 6);
  });
});

describe("GET /api/limits pacing", () => {
  test("the 5-hour window paces against its own reset", async () => {
    const { snapshot } = await (await fetch(base + "/api/limits")).json();
    const p = snapshot.fiveHour.pace;
    // resets_at is now+3h in a 5h window => 2h elapsed, 3h to go.
    expect(p.elapsedFraction).toBeCloseTo(0.4, 2);
    expect(p.remainingSeconds).toBeCloseTo(3 * 3600, -2);
    // 21% used over 2h = 10.5%/h; the 79% left has 3h to fit into = 26.3%/h.
    expect(p.avgPctPerHour).toBeCloseTo(10.5, 1);
    expect(p.allowancePctPerHour).toBeCloseTo(79 / 3, 1);
    // Both rows are timestamped now, so the whole $0.075 lands in the last
    // hour: $0.075/h against a ~$0.357 budget => ~21%/h measured.
    expect(p.basis).toBe("recent");
    expect(p.recentUSDPerHour).toBeCloseTo(0.075, 3);
    expect(p.recentPctPerHour).toBeCloseTo(21, 0);
    expect(p.projectedEndPercentage).toBeGreaterThan(snapshot.fiveHour.usedPercentage);
    expect(p.exhaustsInSeconds).toBeGreaterThan(0);
  });

  test("a weekly burn rate that outruns the reset reads as over", async () => {
    const { snapshot } = await (await fetch(base + "/api/limits")).json();
    const p = snapshot.sevenDay.pace;
    // resets_at is now+1d in a 7d window => 6 days elapsed.
    expect(p.elapsedFraction).toBeCloseTo(6 / 7, 2);
    // The full $0.075 fell inside the 24h burn slice: ~2.2%/h against a 52%
    // gauge with 24h left => it lands past 100%, and empties before the reset.
    expect(p.basis).toBe("recent");
    expect(p.recentPctPerHour).toBeCloseTo(2.17, 1);
    expect(p.projectedEndPercentage).toBeGreaterThan(100);
    expect(p.status).toBe("over");
    expect(p.exhaustsInSeconds).toBeLessThan(p.remainingSeconds);
  });

  test("the estimated Fable gauge paces on the same weekly reset", async () => {
    const { fable } = await (await fetch(base + "/api/limits")).json();
    const p = fable.estimate.pace;
    expect(p.elapsedFraction).toBeCloseTo(6 / 7, 2);
    expect(p.remainingSeconds).toBeCloseTo(86400, -2);
    // Fable-only spend ($0.05 in the last 24h) against the $0.10 budget span.
    expect(p.recentUSDPerHour).toBeCloseTo(0.05 / 24, 4);
    expect(p.recentPctPerHour).toBeCloseTo(2.08, 1);
    expect(["ok", "tight", "over"]).toContain(p.status);
  });

  test("pacing is absent for a window that has no live reset to pace against", async () => {
    // A snapshot carrying only a weekly window: no five_hour => no 5h pacing,
    // and no snapshot-derived reset for Fable either way.
    const d = mkdtempSync(join(tmpdir(), "claude-usage-pace-"));
    writeFileSync(
      join(d, "wk.json"),
      JSON.stringify({
        ts: nowSec - 60,
        host: "mini",
        model_id: "claude-opus-4-8",
        model_display: "Opus 4.8",
        seven_day: { used_percentage: 30, resets_at: nowSec + 86400 },
      }),
    );
    const r = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: d,
      fableWeeklyBudgetUSD: 0.1,
    });
    const body = await (await fetch(`http://127.0.0.1:${r.port}/api/limits`)).json();
    expect(body.snapshot.fiveHour).toBeNull();
    expect(body.snapshot.fiveHourReported).toBe(false);
    expect(body.snapshot.sevenDay.pace).not.toBeNull();
    // The weekly reset still anchors Fable's pacing.
    expect(body.fable.estimate.pace).not.toBeNull();
    r.stop();
    rmSync(d, { recursive: true, force: true });
  });
});

describe("GET /api/limits with a two-point Fable calibration", () => {
  test("offset shifts the gauge off the origin line", async () => {
    // Fable in-window spend is $0.05. With offset $0.02 and budget $0.10 the
    // gauge is (0.05-0.02)/(0.10-0.02) = 0.375 => 37.5%, not the 50% the plain
    // origin model (0.05/0.10) would give. Remaining stays budget-spent = $0.05.
    const r = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(dir, "ratelimits"),
      fableWeeklyBudgetUSD: 0.1,
      fableWeeklyOffsetUSD: 0.02,
    });
    const { fable } = await (await fetch(`http://127.0.0.1:${r.port}/api/limits`)).json();
    expect(fable.estimate.budgetUSD).toBe(0.1);
    expect(fable.estimate.offsetUSD).toBe(0.02);
    expect(fable.estimate.estimatedUsedPercentage).toBeCloseTo(37.5, 4);
    expect(fable.estimate.estimatedRemainingUSD).toBeCloseTo(0.05, 6);
    r.stop();
  });

  test("spend below the offset clamps the gauge at 0%, not negative", async () => {
    // Offset above the $0.05 spend would make (spent-offset) negative.
    const r = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(dir, "ratelimits"),
      fableWeeklyBudgetUSD: 0.1,
      fableWeeklyOffsetUSD: 0.08,
    });
    const { fable } = await (await fetch(`http://127.0.0.1:${r.port}/api/limits`)).json();
    expect(fable.estimate.estimatedUsedPercentage).toBe(0);
    r.stop();
  });
});

describe("GET /api/limits without a Fable calibration", () => {
  test("estimate is null when no budget is configured", async () => {
    const r = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(dir, "ratelimits"),
    });
    const body = await (await fetch(`http://127.0.0.1:${r.port}/api/limits`)).json();
    expect(body.fable.estimate).toBeNull();
    // Measured window estimates still populate (they need no calibration).
    expect(body.snapshot.sevenDay.estimate).not.toBeNull();
    r.stop();
  });
});

describe("GET /api/limits marks a snapshot stale", () => {
  test("a snapshot older than 15 min reads as stale", async () => {
    const staleDir = mkdtempSync(join(tmpdir(), "claude-usage-stale-"));
    writeFileSync(
      join(staleDir, "old.json"),
      JSON.stringify({
        ts: nowSec - 20 * 60, // 20 min old
        host: "mini",
        model_id: "claude-opus-4-8",
        model_display: "Opus 4.8",
        seven_day: { used_percentage: 40, resets_at: nowSec + 86400 },
      }),
    );
    const r = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: staleDir,
    });
    const body = await (await fetch(`http://127.0.0.1:${r.port}/api/limits`)).json();
    expect(body.snapshot.stale).toBe(true);
    r.stop();
    rmSync(staleDir, { recursive: true, force: true });
  });
});

describe("GET /api/limits ignores frozen blobs from idle sessions", () => {
  test("an older live snapshot beats a fresher frozen one", async () => {
    const d = mkdtempSync(join(tmpdir(), "claude-usage-frozen-"));
    // Live: captured 10 min ago, windows reset in the future.
    writeFileSync(
      join(d, "live.json"),
      JSON.stringify({
        ts: nowSec - 600,
        host: "mini",
        model_id: "claude-fable-5",
        model_display: "Fable 5",
        five_hour: { used_percentage: 19, resets_at: nowSec + 3 * 3600 },
        seven_day: { used_percentage: 27, resets_at: nowSec + 86400 },
      }),
    );
    // Frozen: captured just now by an idle session, but its rate_limits date
    // from an API turn two days ago (five_hour reset far in the past).
    writeFileSync(
      join(d, "frozen.json"),
      JSON.stringify({
        ts: nowSec - 5,
        host: "mini-idle",
        model_id: "claude-opus-4-8",
        model_display: "Opus 4.8 (1M context)",
        five_hour: { used_percentage: 25, resets_at: nowSec - 2 * 86400 },
        seven_day: { used_percentage: 53, resets_at: nowSec + 3600 },
      }),
    );
    const r = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: d,
    });
    const body = await (await fetch(`http://127.0.0.1:${r.port}/api/limits`)).json();
    expect(body.snapshot.host).toBe("mini");
    expect(body.snapshot.sevenDay.usedPercentage).toBe(27);
    expect(body.snapshot.stale).toBe(false);
    r.stop();
    rmSync(d, { recursive: true, force: true });
  });

  test("an all-frozen pool serves the freshest frozen blob, marked stale", async () => {
    const d = mkdtempSync(join(tmpdir(), "claude-usage-allfrozen-"));
    writeFileSync(
      join(d, "frozen.json"),
      JSON.stringify({
        ts: nowSec - 5,
        host: "mini-idle",
        model_id: "claude-opus-4-8",
        model_display: "Opus 4.8",
        five_hour: { used_percentage: 25, resets_at: nowSec - 2 * 86400 },
        seven_day: { used_percentage: 53, resets_at: nowSec + 3600 },
      }),
    );
    const r = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: d,
    });
    const body = await (await fetch(`http://127.0.0.1:${r.port}/api/limits`)).json();
    expect(body.snapshot.host).toBe("mini-idle");
    expect(body.snapshot.stale).toBe(true);
    // The expired five_hour window is dropped rather than shown as ghost data.
    expect(body.snapshot.fiveHour).toBeNull();
    expect(body.snapshot.sevenDay.usedPercentage).toBe(53);
    r.stop();
    rmSync(d, { recursive: true, force: true });
  });
});

describe("GET /api/limits rolls an expired weekly reset forward", () => {
  test("cost window pins to the new week; the stale % is dropped", async () => {
    const d = mkdtempSync(join(tmpdir(), "claude-usage-rollover-"));
    // Captured 10 min ago, just before a weekly rollover 5 min ago: live blob
    // (five_hour fine), but the seven_day window it describes has ended.
    writeFileSync(
      join(d, "pre-rollover.json"),
      JSON.stringify({
        ts: nowSec - 600,
        host: "mini",
        model_id: "claude-fable-5",
        model_display: "Fable 5",
        five_hour: { used_percentage: 19, resets_at: nowSec + 3600 },
        seven_day: { used_percentage: 83, resets_at: nowSec - 300 },
      }),
    );
    const r = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: d,
      fableWeeklyBudgetUSD: 0.1,
    });
    const body = await (await fetch(`http://127.0.0.1:${r.port}/api/limits`)).json();
    // Last week's 83% must not be reported against the new window.
    expect(body.snapshot.sevenDay).toBeNull();
    expect(body.snapshot.fiveHour.usedPercentage).toBe(19);
    // The weekly cost window starts at the rollover, not 7 days back, so the
    // rows stamped "now" (after the reset) are all that count.
    const startSec = Math.floor(new Date(body.fable.windowStart).getTime() / 1000);
    expect(startSec).toBe(nowSec - 300);
    expect(body.fable.totalTokens).toBe(2000);
    r.stop();
    rmSync(d, { recursive: true, force: true });
  });
});

describe("POST /api/limits/calibrate (GUI calibration)", () => {
  test("records a point, refits, persists, and overrides the config seed", async () => {
    const d = mkdtempSync(join(tmpdir(), "claude-usage-cal-"));
    const calPath = join(d, "fable-calibration.json");
    const codexDir = join(d, "codex", "2026", "08", "09");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, "rollout.jsonl"),
      JSON.stringify({
        timestamp: nowIso,
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            primary: {
              used_percent: 12,
              window_minutes: 10080,
              resets_at: nowSec + 6 * 86400,
            },
          },
        },
      }) + "\n",
    );
    const r = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(dir, "ratelimits"),
      fableWeeklyBudgetUSD: 0.1, // config seed: $0.05 spend => 50%
      calibrationPath: calPath,
      codexSessionsDir: join(d, "codex"),
    });
    const b = `http://127.0.0.1:${r.port}`;

    // Before any point the gauge runs on the config seed.
    let { fable } = await (await fetch(b + "/api/limits")).json();
    expect(fable.estimate.source).toBe("config");
    expect(fable.calibration).toBeNull();

    // Desktop says 25%: with $0.05 measured spend the fit is a $0.20 budget.
    const post = await fetch(b + "/api/limits/calibrate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pct: 25 }),
    });
    expect(post.status).toBe(200);
    const calibrated = await post.json();
    ({ fable } = calibrated);
    expect(calibrated.codex.usedPercentage).toBe(12);
    expect(fable.estimate.source).toBe("calibrated");
    expect(fable.estimate.budgetUSD).toBeCloseTo(0.2, 6);
    expect(fable.estimate.estimatedUsedPercentage).toBeCloseTo(25, 4);
    expect(fable.calibration.points).toBe(1);
    expect(fable.calibration.lastPct).toBe(25);

    // The fit survives a fresh GET (persisted to the calibration file).
    ({ fable } = await (await fetch(b + "/api/limits")).json());
    expect(fable.estimate.source).toBe("calibrated");
    expect(fable.estimate.budgetUSD).toBeCloseTo(0.2, 6);

    // The history endpoint reports the current week with its window spend.
    const { weeks } = await (await fetch(b + "/api/limits/calibration")).json();
    expect(weeks.length).toBe(1);
    expect(weeks[0].current).toBe(true);
    expect(weeks[0].points.length).toBe(1);
    expect(weeks[0].fit.budgetUSD).toBeCloseTo(0.2, 6);
    expect(weeks[0].fableCostUSD).toBeCloseTo(0.05, 6);
    expect(weeks[0].totalCostUSD).toBeCloseTo(0.075, 6);

    r.stop();
    rmSync(d, { recursive: true, force: true });
  });

  test("a first point below the single-point floor is refused, with a reason", async () => {
    const d = mkdtempSync(join(tmpdir(), "claude-usage-calfloor-"));
    const calPath = join(d, "fable-calibration.json");
    const r = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(dir, "ratelimits"),
      fableWeeklyBudgetUSD: 0.1,
      calibrationPath: calPath,
    });
    const b = `http://127.0.0.1:${r.port}`;
    const post = (pct: number) =>
      fetch(b + "/api/limits/calibrate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pct }),
      });

    // A lone 3% reading would set the budget by dividing by 3 whole percent —
    // refused rather than recorded-and-silently-unfitted, so the click says why.
    const low = await post(3);
    expect(low.status).toBe(409);
    const { error } = await low.json();
    expect(error).toContain(String(MIN_SINGLE_POINT_FIT_PCT));
    expect(error).toContain("3%");
    // Nothing was written: the gauge is still on the config seed.
    let { fable } = await (await fetch(b + "/api/limits")).json();
    expect(fable.estimate.source).toBe("config");
    expect(fable.calibration).toBeNull();

    // Once a real point exists, a low SECOND reading is welcome — it is a
    // second anchor for the least-squares path, not a lone divisor. Accepted
    // and recorded is the whole claim: this store's Fable spend is fixed at
    // $0.05, so 25% and 3% against the SAME spend are contradictory readings
    // and `fitCalibration` rightly refuses to draw a line through them (a
    // non-positive slope) — which is the two-point path's own gate doing its
    // job, not the floor.
    expect((await post(25)).status).toBe(200);
    const second = await post(3);
    expect(second.status).toBe(200);
    ({ fable } = await second.json());
    expect(fable.calibration.points).toBe(2);
    expect(fable.calibration.lastPct).toBe(3);

    r.stop();
    rmSync(d, { recursive: true, force: true });
  });

  test("a corrupt calibration file degrades to the config seed and self-repairs", async () => {
    const d = mkdtempSync(join(tmpdir(), "claude-usage-calcorrupt-"));
    const calPath = join(d, "cal.json");
    writeFileSync(calPath, '{"weeks": [truncated'); // mid-write / bad edit
    const r = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(dir, "ratelimits"),
      fableWeeklyBudgetUSD: 0.1,
      calibrationPath: calPath,
    });
    const b = `http://127.0.0.1:${r.port}`;

    // The whole limits payload must survive (not 500) on the config seed.
    const res = await fetch(b + "/api/limits");
    expect(res.status).toBe(200);
    let { fable } = await res.json();
    expect(fable.estimate.source).toBe("config");

    // The GUI repair path works: a calibrate POST overwrites the bad file.
    const post = await fetch(b + "/api/limits/calibrate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pct: 25 }),
    });
    expect(post.status).toBe(200);
    ({ fable } = await (await fetch(b + "/api/limits")).json());
    expect(fable.estimate.source).toBe("calibrated");

    r.stop();
    rmSync(d, { recursive: true, force: true });
  });

  test("rejects bad input and unconfigured persistence", async () => {
    const d = mkdtempSync(join(tmpdir(), "claude-usage-calbad-"));
    const r = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(dir, "ratelimits"),
      calibrationPath: join(d, "cal.json"),
    });
    const b = `http://127.0.0.1:${r.port}`;
    const post = (body: string) =>
      fetch(b + "/api/limits/calibrate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
    expect((await post("not json")).status).toBe(400);
    expect((await post(JSON.stringify({ pct: 0 }))).status).toBe(400);
    expect((await post(JSON.stringify({ pct: 101 }))).status).toBe(400);

    // OVERSIZED BODIES ARE REFUSED ON THE HEADER, not buffered and then judged
    // — the same `readBoundedJson` door the live ingresses use. The payload is
    // otherwise perfectly valid, so a 413 here can only come from the cap.
    const fat = await post(
      JSON.stringify({ pct: 25, pad: "x".repeat(2048) }),
    );
    expect(fat.status).toBe(413);
    expect((await fat.json()).error).toContain("bytes");
    // ...and it did not persist anything: the gauge is still on the config seed.
    const after = await (await fetch(b + "/api/limits")).json();
    expect(after.fable?.estimate?.source ?? "config").toBe("config");
    r.stop();

    // No calibrationPath (tests/legacy setups): the endpoint is disabled.
    const r2 = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(dir, "ratelimits"),
    });
    const p2 = await fetch(`http://127.0.0.1:${r2.port}/api/limits/calibrate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pct: 50 }),
    });
    expect(p2.status).toBe(400);
    // ...and the history endpoint degrades to an empty list.
    const hist = await (
      await fetch(`http://127.0.0.1:${r2.port}/api/limits/calibration`)
    ).json();
    expect(hist.weeks).toEqual([]);
    r2.stop();
    rmSync(d, { recursive: true, force: true });
  });
});

describe("GET /api/limits folds in remote-host snapshots", () => {
  test("a fresher snapshot synced under a remote root wins", async () => {
    // The dashboard host's own dir has an older snapshot; a push-only machine's
    // snapshot rides its transcript rsync into
    // data/remote/<host>/.claude-usage-ratelimits/ and, being fresher, wins.
    const local = mkdtempSync(join(tmpdir(), "claude-usage-local-"));
    writeFileSync(
      join(local, "mini.json"),
      JSON.stringify({
        ts: nowSec - 600, // 10 min old
        host: "mini",
        model_id: "claude-opus-4-8",
        model_display: "Opus 4.8",
        seven_day: { used_percentage: 52, resets_at: nowSec + 86400 },
      }),
    );

    const remoteRoot = mkdtempSync(join(tmpdir(), "claude-usage-remote-"));
    const remoteSnap = join(remoteRoot, ".claude-usage-ratelimits");
    mkdirSync(remoteSnap, { recursive: true });
    writeFileSync(
      join(remoteSnap, "macpro.json"),
      JSON.stringify({
        ts: nowSec - 30, // fresher than the mini's
        host: "macpro",
        model_id: "claude-opus-4-8",
        model_display: "Opus 4.8",
        seven_day: { used_percentage: 70, resets_at: nowSec + 86400 },
      }),
    );

    const r = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [{ dir: remoteRoot, host: "macpro", remote: true }],
      rateLimitsDir: local,
    });
    const body = await (await fetch(`http://127.0.0.1:${r.port}/api/limits`)).json();
    // The macpro snapshot is freshest across both dirs, so it drives the gauge.
    expect(body.snapshot.host).toBe("macpro");
    expect(body.snapshot.sevenDay.usedPercentage).toBe(70);
    expect(body.snapshot.stale).toBe(false);
    r.stop();
    rmSync(local, { recursive: true, force: true });
    rmSync(remoteRoot, { recursive: true, force: true });
  });
});

// An out-of-band reset restarts Anthropic's counters mid-window without moving
// seven_day.resets_at, so the derived start (resets_at - 7d) predates the reset
// and we keep counting spend they discarded. weeklyWindowStartISO clamps the
// start forward to the reset instant.
describe("weeklyWindowStartISO (out-of-band reset override)", () => {
  let d: string;
  let s: SqliteStore;
  const snapDir = () => join(d, "rl");

  // seven_day resets at now+1d => derived window start is now-6d.
  const derivedStartSec = nowSec + 86400 - 7 * 86400;

  beforeAll(() => {
    d = mkdtempSync(join(tmpdir(), "claude-usage-wstart-"));
    s = new SqliteStore(join(d, "w.db"), { host: "test" });
    // $0.05 of Fable 3 days ago: inside the derived window, before the reset.
    s.upsert(row("claude-fable-5", "pre", 1000, new Date((nowSec - 3 * 86400) * 1000).toISOString()));
    // $0.05 of Fable now: after the reset.
    s.upsert(row("claude-fable-5", "post", 1000, nowIso));
    mkdirSync(snapDir(), { recursive: true });
    writeFileSync(
      join(snapDir(), "t.json"),
      JSON.stringify({
        ts: nowSec - 60,
        host: "mini",
        five_hour: { used_percentage: 5, resets_at: nowSec + 3600 },
        seven_day: { used_percentage: 0, resets_at: nowSec + 86400 },
      }),
    );
  });
  afterAll(() => {
    s.close();
    rmSync(d, { recursive: true, force: true });
  });

  const serve = (weeklyWindowStartISO?: string) =>
    startServer({
      heartbeatPath: null,
      store: s,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: snapDir(),
      fableWeeklyBudgetUSD: 0.1,
      weeklyWindowStartISO,
    });

  test("without the override, pre-reset spend inflates the weekly figures", async () => {
    const r = await serve();
    const { fable } = await (await fetch(`http://127.0.0.1:${r.port}/api/limits`)).json();
    // Both rows counted: $0.10 of $0.10 budget => 100%.
    expect(fable.fableCostUSD).toBeCloseTo(0.1, 6);
    expect(fable.estimate.estimatedUsedPercentage).toBeCloseTo(100, 4);
    expect(fable.windowStartOverridden).toBe(false);
    r.stop();
  });

  test("the override clamps the start forward, dropping pre-reset spend", async () => {
    // Reset 1 day ago: excludes the 3-days-ago row, keeps the one from now.
    const resetIso = new Date((nowSec - 86400) * 1000).toISOString();
    const r = await serve(resetIso);
    const { fable } = await (await fetch(`http://127.0.0.1:${r.port}/api/limits`)).json();
    expect(fable.windowStart).toBe(resetIso);
    expect(fable.windowStartOverridden).toBe(true);
    // Only the post-reset $0.05 counts => 50%, matching what Anthropic reports.
    expect(fable.fableCostUSD).toBeCloseTo(0.05, 6);
    expect(fable.estimate.estimatedUsedPercentage).toBeCloseTo(50, 4);
    r.stop();
  });

  test("an override older than the derived start is a no-op (self-expires)", async () => {
    // Once a real rollover carries the derived start past the override, the
    // knob must stop narrowing the window rather than widen it.
    const stale = new Date((derivedStartSec - 86400) * 1000).toISOString();
    const r = await serve(stale);
    const { fable } = await (await fetch(`http://127.0.0.1:${r.port}/api/limits`)).json();
    expect(fable.windowStartOverridden).toBe(false);
    expect(fable.windowStart).toBe(new Date(derivedStartSec * 1000).toISOString());
    expect(fable.fableCostUSD).toBeCloseTo(0.1, 6); // full window again
    r.stop();
  });

  test("the weekly burn slice is capped at the override start, not 7d elapsed", async () => {
    // The bug: after an out-of-band reset, the 24h burn slice reached back into
    // discarded pre-reset spend, so the weekly gauge paced hotter than the
    // percentage it sits under. With the override putting the reset 1h ago, the
    // slice must see only that 1h — the 12h-ago row is pre-reset and gone.
    const dir2 = mkdtempSync(join(tmpdir(), "claude-usage-wcap-"));
    const store2 = new SqliteStore(join(dir2, "w.db"), { host: "test" });
    // $0.10 of Opus now (post-reset), $10 of Opus 12h ago (pre-reset).
    store2.upsert(row("claude-opus-4-8", "post", 4000, nowIso));
    store2.upsert(
      row("claude-opus-4-8", "pre", 400_000, new Date((nowSec - 12 * 3600) * 1000).toISOString()),
    );
    const sd = join(dir2, "rl");
    mkdirSync(sd, { recursive: true });
    writeFileSync(
      join(sd, "t.json"),
      JSON.stringify({
        ts: nowSec - 60,
        host: "mini",
        seven_day: { used_percentage: 50, resets_at: nowSec + 86400 },
      }),
    );
    const resetIso = new Date((nowSec - 3600) * 1000).toISOString(); // reset 1h ago
    const r = await startServer({
      heartbeatPath: null,
      store: store2,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: sd,
      weeklyWindowStartISO: resetIso,
    });
    const { snapshot } = await (await fetch(`http://127.0.0.1:${r.port}/api/limits`)).json();
    const p = snapshot.sevenDay.pace;
    // Only the post-reset $0.10 over the 1h slice => ~$0.10/h. Uncapped it would
    // fold in the $10 pre-reset row over 24h and read ~$0.42/h.
    expect(p.basis).toBe("recent");
    expect(p.recentUSDPerHour).toBeCloseTo(0.1, 2);
    expect(p.recentUSDPerHour).toBeLessThan(0.2);
    r.stop();
    store2.close();
    rmSync(dir2, { recursive: true, force: true });
  });
});

// --- The hour-by-hour projection in the payload ------------------------------

/**
 * A fixed instant, so every figure below is arithmetic rather than a race.
 * 12:01 UTC is deliberately just past the hour: `REMOTE_SIGNAL_LAG_MS` is 150 s,
 * so `now - lag` is 11:58:30 and the 11:00 hour has NOT ended before it — the
 * freeze boundary sits at 11:00 and the last two hours are live. Moving this to
 * 12:30 would freeze 11:00 and quietly change what the cache tests assert.
 */
const PROJ_NOW = new Date("2026-07-15T12:01:00.000Z");
const PROJ_NOW_MS = PROJ_NOW.getTime();
const PROJ_NOW_SEC = Math.floor(PROJ_NOW_MS / 1000);
const HOUR = 3_600_000;
/** The window `projSnapshotDir` implies: its reset is two days out, seven back. */
const RESET_MS = (PROJ_NOW_SEC + 2 * 86400) * 1000;
const WINDOW_START_MS = RESET_MS - SEVEN_DAY_SECONDS * 1000;

/** $5 of Opus output (200k tokens at $25/1M) — well over the $1 "burning" bar. */
function burnRow(id: string, at: string): UsageRow {
  return row("claude-opus-4-8", id, 200_000, at);
}

function projStore(dir: string, name: string): SqliteStore {
  const s = new SqliteStore(join(dir, name), { host: "test" });
  // 33 local days of a rigid 09:00-11:00 habit, ending a full day before
  // PROJ_NOW. Two things come out of it: four weeks of prefix for the burst
  // chain to learn "09:00 follows 08:00 idle, 10:00 follows 09:00 burning"
  // from, and a 24 h trailing slice that is EMPTY — so the straight-line rate
  // says "stopped, lands where it is" while the model says "you always work at
  // 09:00, and there are two more mornings before the reset". The two answers
  // have to be far apart or "the old fields were not overwritten" proves
  // nothing.
  for (let d = 33; d >= 1; d--) {
    const day = new Date(PROJ_NOW_MS - d * 24 * HOUR);
    const ymdUtc = day.toISOString().slice(0, 10);
    for (const h of ["09", "10", "11"]) {
      s.upsert(burnRow(`p-${ymdUtc}-${h}`, `${ymdUtc}T${h}:00:00.000Z`));
    }
  }
  return s;
}

/**
 * `elapsedHours` is the AGE of the weekly window, expressed through the only
 * thing the snapshot carries: its reset instant, `now + (168 - age)` hours. The
 * default 120 h is the two-days-out reset the projection tests were written
 * against — every caller that does not care about age reads exactly as before.
 *
 * Age matters because the projection gate is `percentage OR age`
 * (`PROJECTION_AGE_ESCAPE_HOURS`), so a test about the percentage half has to
 * pin a young window or it is testing nothing.
 */
function projSnapshotDir(
  parent: string,
  sevenDayPct: number,
  elapsedHours = 120,
): string {
  const d = mkdtempSync(join(parent, "snap-"));
  writeFileSync(
    join(d, "mini.json"),
    JSON.stringify({
      ts: PROJ_NOW_SEC - 60,
      host: "mini",
      model_id: "claude-opus-4-8",
      model_display: "Opus 4.8",
      five_hour: { used_percentage: 12, resets_at: PROJ_NOW_SEC + 3 * 3600 },
      seven_day: {
        used_percentage: sevenDayPct,
        resets_at: PROJ_NOW_SEC + Math.round((168 - elapsedHours) * 3600),
      },
    }),
  );
  return d;
}

/**
 * A window young enough that only the percentage can open the gate: 30 h old,
 * so it is under `PROJECTION_AGE_ESCAPE_HOURS` and still contains one whole
 * 09:00-11:00 morning of the fixture habit ($15) — the spend `estimateLimit`
 * needs before the question "is there a curve?" is even reachable.
 */
const YOUNG_HOURS = 30;
/** Comfortably past the escape hatch, and still two habit mornings of spend. */
const OLD_HOURS = 60;

describe("the weekly window's hour-by-hour projection", () => {
  let d: string;
  let s: SqliteStore;

  beforeAll(() => {
    d = mkdtempSync(join(tmpdir(), "claude-usage-proj-"));
    s = projStore(d, "proj.db");
  });
  afterAll(() => {
    s.close();
    rmSync(d, { recursive: true, force: true });
  });

  test("rides on sevenDay.pace and leaves the straight-line fields alone", () => {
    const body = buildLimits(s, [projSnapshotDir(d, 40)], PROJ_NOW, 0.1);
    const pace = body.snapshot!.sevenDay!.pace!;
    const proj = pace.projection!;
    expect(proj).not.toBeNull();

    // The window opened at reset - 7d = 07-10T12:01, so it holds the 09-11
    // habit of the 11th through the 14th: 12 running hours, $60, $5 an hour.
    expect(proj.ratePerRunningHour).toBeCloseTo(5, 6);
    // Nothing at all in the trailing 24 h, so the shipped rate projects a flat
    // line and the model still sees two more mornings before the reset. All
    // THREE answers are distinct here, which is the point of the fixture.
    expect(pace.recentUSDPerHour).toBe(0);
    expect(pace.projectedEndPercentage).toBeCloseTo(40, 6);
    expect(proj.landing).toBeCloseTo(59.3, 1);

    // THE CONTRACT: four renderings read the fields below and none of them has
    // been taught the model yet, so all four keep the 24 h-rate's answer.
    expect(pace.status).toBe("ok");
    expect(pace.exhaustsInSeconds).toBeNull();
    // The hover's whole-window-average line is its own third answer, and it is
    // untouched too: 40% over the 5 elapsed days is 0.333%/h over 48 more.
    expect(pace.averageProjectedEndPercentage).toBeCloseTo(56, 6);
    // ... while the projection carries its own verdict, off its own landing.
    expect(proj.status).toBe("ok");
    expect(proj.emptyAt).toBeNull();
    expect(proj.sparePerRunningHour).toBeGreaterThan(0);
    // points[0] is `now` at the MEASURED percentage — the curve is offset onto
    // the gauge rather than re-derived from spend/usdPerPct.
    expect(proj.points[0]![0]).toBe(PROJ_NOW_MS);
    expect(proj.points[0]![1]).toBeCloseTo(40, 6);
    expect(proj.points[proj.points.length - 1]![1]).toBeCloseTo(proj.landing, 6);
    // THE BAND, spliced on at this site and nowhere else. Same instants as
    // `points` (the polygon's linear interior cannot then let the curve escape
    // it), ordered, and pinched onto the measurement at `now` — the value there
    // is measured, not predicted.
    expect(proj.p10!.map((p) => p[0])).toEqual(proj.points.map((p) => p[0]));
    expect(proj.p90!.map((p) => p[0])).toEqual(proj.points.map((p) => p[0]));
    expect(proj.p10![0]![1]).toBeCloseTo(40, 6);
    expect(proj.p90![0]![1]).toBeCloseTo(40, 6);
    for (let i = 0; i < proj.points.length; i++) {
      expect(proj.p90![i]![1]).toBeGreaterThanOrEqual(proj.p10![i]![1]);
      expect(proj.p10![i]![1]).toBeLessThanOrEqual(proj.points[i]![1] + 1e-9);
      expect(proj.p90![i]![1]).toBeGreaterThanOrEqual(proj.points[i]![1] - 1e-9);
    }
    // JSON-safe: plain arrays of pairs, not a typed array (which serialises to
    // `{"0":…}` and has bitten this payload before).
    expect(Array.isArray(proj.p10)).toBe(true);
    expect(JSON.parse(JSON.stringify(proj)).p10[0]).toEqual(proj.p10![0]);
  });

  test("a landing past the cap reads 'over' on the projection, not on the pace", () => {
    // The same habit against a gauge already at 88%: the flat 24 h rate still
    // lands at 88 ("tight"), the model's two mornings carry it over 100.
    const body = buildLimits(s, [projSnapshotDir(d, 88)], PROJ_NOW, 0.1);
    const pace = body.snapshot!.sevenDay!.pace!;
    expect(pace.projectedEndPercentage).toBeCloseTo(88, 6);
    expect(pace.status).toBe("tight");
    expect(pace.exhaustsInSeconds).toBeNull();
    expect(pace.projection!.landing).toBeGreaterThan(100);
    expect(pace.projection!.status).toBe("over");
    expect(pace.projection!.emptyAt).not.toBeNull();
    expect(pace.projection!.emptyAt!).toBeGreaterThan(PROJ_NOW_MS);
    // A WHOLE millisecond: the crossing is interpolated inside an hour-wide
    // grid, and unrounded it serialises as `…68102.9646` — four decimal places
    // on an instant, which reads as a bug to anyone who opens the JSON.
    expect(Number.isInteger(pace.projection!.emptyAt!)).toBe(true);
  });

  test("the 5-hour gauge carries no projection", () => {
    const body = buildLimits(s, [projSnapshotDir(d, 40)], PROJ_NOW, 0.1);
    // Five hours is too short a horizon for a persistence chain over HOURS —
    // the model predicts which hours burn, and five of them is not a shape.
    // (The Fable gauge does carry one; see its own describe below.)
    expect(body.snapshot!.fiveHour!.pace!.projection).toBeNull();
  });

  test("no projection before the status line reports a percentage to anchor on", () => {
    // `estimateLimit` returns null at 0% — there is no budget to back-
    // extrapolate, so no `$ per percentage point`, so no curve. This is the
    // ROUTINE case, not an error one: every weekly window is here from its
    // reset until the first reported 1%.
    const body = buildLimits(s, [projSnapshotDir(d, 0)], PROJ_NOW, 0.1);
    const win = body.snapshot!.sevenDay!;
    expect(win.estimate).toBeNull();
    expect(win.pace).not.toBeNull();
    // The pace block still renders — only the projection is absent.
    expect(win.pace!.projection).toBeNull();
    expect(win.pace!.avgPctPerHour).toBe(0);
  });

  // --- the first-day rule ----------------------------------------------------
  //
  // `usedPercentage` is quantised to whole percent, and `usdPerPct` is
  // `spentUSD / usedPercentage` — so at a reported 1-3% the divisor's rounding
  // scales everything derived from it by up to `1 / usedPct`. Measured on the
  // projection fixture: the part of the landing that is that rounding rather
  // than the model is a median 14.3 pp (max 38.4) at a reported 1%, against
  // 3.9 pp (max 5.3) at 10%. So a YOUNG window waits for
  // `PROJECTION_MIN_USED_PCT` before it draws a curve, and an old one stops
  // waiting whatever the gauge reads (`PROJECTION_AGE_ESCAPE_HOURS`).
  test("a 1-3% gauge on a young window is quantisation, not a budget: no curve", () => {
    for (const pct of [1, 2, 3]) {
      const body = buildLimits(s, [projSnapshotDir(d, pct, YOUNG_HOURS)], PROJ_NOW, 0.1);
      const win = body.snapshot!.sevenDay!;
      // Everything else the window had, it still has — but NOT because those
      // figures are immune to the divisor. They are not: `budgetUSD` is
      // `spentUSD / usedPct`, `recentPctPerHour` is `recentUSDPerHour /
      // budgetUSD`, and `projectedEndPercentage` is `usedPct + rate × hours`,
      // so the straight line scales LINEARLY with the same rounded integer
      // (pinned directly in the test below). The gate is not "keep the accurate
      // numbers, drop the inaccurate curve" — it is "do not ADD a detailed
      // curve and a clock-time verdict on top of an error that was already
      // there", so the pre-existing lines keep their pre-existing error.
      expect(win.estimate).not.toBeNull();
      expect(win.estimate!.costBudgetUSD).toBeGreaterThan(0);
      expect(win.pace).not.toBeNull();
      expect(win.pace!.projectedEndPercentage).not.toBeNull();
      expect(win.pace!.projection).toBeNull();
    }
  });

  test("the straight line it falls back to scales with the same rounded gauge", () => {
    // The claim above, measured rather than asserted — and the reason the
    // rationale is written the way it is. One reported point apart, nothing
    // else changed: the fallback's landing DOUBLES. (`recentPctPerHour` needs a
    // measured slice, so this one uses the old window, which has spend in its
    // trailing 24 h; the scaling is a property of the divisor, not of the age.)
    const at = (pct: number) =>
      buildLimits(s, [projSnapshotDir(d, pct)], PROJ_NOW, 0.1).snapshot!.sevenDay!.pace!;
    const one = at(1);
    const two = at(2);
    expect(two.averageProjectedEndPercentage).toBeCloseTo(
      2 * one.averageProjectedEndPercentage,
      6,
    );
    expect(two.projectedEndPercentage).toBeCloseTo(2 * one.projectedEndPercentage, 6);
    // ... and it is the budget doing it: half the budget, twice the %/h.
    const budget = (pct: number) =>
      buildLimits(s, [projSnapshotDir(d, pct)], PROJ_NOW, 0.1).snapshot!.sevenDay!.estimate!
        .costBudgetUSD;
    expect(budget(1)).toBeCloseTo(2 * budget(2), 6);
  });

  test("the wait does not end early because history exists", () => {
    // The rejected alternative was to carry the PREVIOUS window's settled budget
    // through the quantised stretch. `s` holds 33 local days — four full prior
    // weeks, i.e. exactly the settled history that rule would have read — and the
    // answer at 2% is still no curve, because a better budget does not fix the
    // model's own first-day error (median 19.3 pp with the gauge taken out
    // entirely). Nothing in the payload may depend on that history.
    const body = buildLimits(s, [projSnapshotDir(d, 2, YOUNG_HOURS)], PROJ_NOW, 0.1);
    expect(body.snapshot!.sevenDay!.pace!.projection).toBeNull();
  });

  test("the floor is inclusive, and one point below it is still silent", () => {
    const below = buildLimits(
      s,
      [projSnapshotDir(d, PROJECTION_MIN_USED_PCT - 1, YOUNG_HOURS)],
      PROJ_NOW,
      0.1,
    );
    expect(below.snapshot!.sevenDay!.pace!.projection).toBeNull();
    const at = buildLimits(
      s,
      [projSnapshotDir(d, PROJECTION_MIN_USED_PCT, YOUNG_HOURS)],
      PROJ_NOW,
      0.1,
    );
    const proj = at.snapshot!.sevenDay!.pace!.projection;
    expect(proj).not.toBeNull();
    // A real curve, anchored on the gauge — not an empty shell that happens to
    // be non-null.
    expect(proj!.points[0]![1]).toBeCloseTo(PROJECTION_MIN_USED_PCT, 6);
    expect(proj!.points.length).toBeGreaterThan(1);
  });

  // --- the age escape --------------------------------------------------------
  //
  // The floor keys on percent alone, so without this a genuinely quiet week —
  // one heading for 8% — would never draw a curve for the whole seven days. (It
  // cost the night shading too until `quietHours` left the block; that half of
  // the case is gone, and the escape stands on the curve alone.) The fixture's
  // $/pp error is bucketed by window AGE too
  // (median 9.6% in the first 24 h, 3.0% at 24-48 h, 1.0% after), so age is its
  // own sufficient ticket and the two conditions are OR'd.
  test("a week past the escape age draws its curve however low the gauge reads", () => {
    for (const pct of [1, 3, 5]) {
      const body = buildLimits(s, [projSnapshotDir(d, pct, OLD_HOURS)], PROJ_NOW, 0.1);
      const proj = body.snapshot!.sevenDay!.pace!.projection;
      expect(proj).not.toBeNull();
      expect(proj!.points[0]![1]).toBeCloseTo(pct, 6);
      expect(proj!.points.length).toBeGreaterThan(1);
      // The projection keeps filling its own `dark` — the field a rolled-back
      // client still reads, and the copy `quietHours` is pinned equal to.
      expect(proj!.dark.length).toBeGreaterThan(0);
    }
  });

  test("the escape is inclusive, and one hour short of it is still silent", () => {
    const shy = buildLimits(
      s,
      [projSnapshotDir(d, 5, PROJECTION_AGE_ESCAPE_HOURS - 1)],
      PROJ_NOW,
      0.1,
    );
    expect(shy.snapshot!.sevenDay!.pace!.projection).toBeNull();
    const at = buildLimits(
      s,
      [projSnapshotDir(d, 5, PROJECTION_AGE_ESCAPE_HOURS)],
      PROJ_NOW,
      0.1,
    );
    expect(at.snapshot!.sevenDay!.pace!.projection).not.toBeNull();
  });

  test("the two conditions are OR'd, not AND'd", () => {
    // Each one alone is enough, and the pair that fails both is the only null.
    const proj = (pct: number, age: number) =>
      buildLimits(s, [projSnapshotDir(d, pct, age)], PROJ_NOW, 0.1).snapshot!.sevenDay!.pace!
        .projection;
    expect(proj(PROJECTION_MIN_USED_PCT, YOUNG_HOURS)).not.toBeNull(); // pct only
    expect(proj(1, OLD_HOURS)).not.toBeNull(); // age only
    expect(proj(PROJECTION_MIN_USED_PCT, OLD_HOURS)).not.toBeNull(); // both
    expect(proj(1, YOUNG_HOURS)).toBeNull(); // neither
  });

  test("the constants are pinned, so a silent retune fails here", () => {
    // Both are read off the same fixture replay and neither is arbitrary:
    // 10% is where the rounding's share of the landing first drops below the
    // model's own error (3.9 pp median / 5.3 pp max, against 14.3 / 38.4 at 1%)
    // AND where the `1 / usedPct` bound lands; 48 h is where the $/pp error
    // settles at a median 1.0% / max 3.5% whatever the gauge reads. Changing
    // either without re-running that measurement is the failure this catches.
    expect(PROJECTION_MIN_USED_PCT).toBe(10);
    expect(PROJECTION_AGE_ESCAPE_HOURS).toBe(48);
  });

  test("the Fable gauge keeps its curve while the weekly window waits", () => {
    // Fable's `usdPerPct` is `(budget − offset) / 100` from a configured or
    // calibrated budget — it never passes through the status line, so it is not
    // quantised and the gate above must not reach it. Same request, two
    // different answers, on purpose. (`calibrate.ts` carries the floor for the
    // one place that budget divides by a whole-percent Desktop reading.)
    const body = buildLimits(s, [projSnapshotDir(d, 2, YOUNG_HOURS)], PROJ_NOW, 40, 10);
    expect(body.snapshot!.sevenDay!.pace!.projection).toBeNull();
    expect(body.fable.estimate!.pace!.projection).not.toBeNull();
  });

  test("computePace passes the projection through and changes nothing else", () => {
    // The literal additivity claim, on the one function that builds a Pace:
    // same input twice, once carrying a projection, and every other field is
    // byte-identical.
    const input = {
      usedPercentage: 62,
      windowSeconds: SEVEN_DAY_SECONDS,
      remainingSeconds: 2 * 86400,
      budgetUSD: 200,
      tokenBudget: 4_000_000,
      recent: { costUSD: 40, totalTokens: 800_000, seconds: 24 * 3600 },
    };
    const without = computePace(input)!;
    const passStore = projStore(d, "pass.db");
    const projection = buildLimits(
      passStore,
      [projSnapshotDir(d, 40)],
      PROJ_NOW,
    ).snapshot!.sevenDay!.pace!.projection!;
    passStore.close();
    const with_ = computePace({ ...input, projection })!;
    expect(with_.projection).toBe(projection);
    expect(without.projection).toBeNull();
    const strip = (p: typeof with_) => ({ ...p, projection: null });
    expect(strip(with_)).toEqual(strip(without));
  });
});

// --- a confirmed Fable-only reset and the all-models estimate ----------------
//
// 2026-11-16: Anthropic restarted the Fable meter alone and the all-models
// counter fell by Fable's share. From then on the reported percentage counts
// total − Fable's pre-reset spend, so the estimate divides THAT by it; the
// projection's rate still divides ALL spend by the running hours since the
// window start, or the landing comes in under the real one.
describe("a confirmed Fable-only reset narrows the all-models estimate", () => {
  let d: string;
  let s: SqliteStore;
  // Fixture shaped like 11-16: Fable spend early in the window, a Fable-only
  // reset mid-window, more Fable after it, and a gauge close to the limit.
  const PCT = 90;
  const FABLE_RESET = "2026-07-12T00:00:00.000Z";

  beforeAll(() => {
    d = mkdtempSync(join(tmpdir(), "cu-fable-reset-est-"));
    s = projStore(d, "fable-reset.db");
    for (const h of ["14", "15", "16", "17"]) {
      s.upsert(row(`${FABLE_MODEL_PREFIX}-5`, `f-pre-${h}`, 300_000, `2026-07-11T${h}:00:00.000Z`));
    }
    s.upsert(row(`${FABLE_MODEL_PREFIX}-5`, "f-post", 300_000, "2026-07-13T15:00:00.000Z"));
  });
  afterAll(() => {
    s.close();
    rmSync(d, { recursive: true, force: true });
  });

  const limitsAt = (confirmed: boolean) =>
    buildLimits(
      s,
      [projSnapshotDir(d, PCT)],
      PROJ_NOW,
      0.1,
      undefined,
      undefined,
      undefined,
      undefined,
      FABLE_RESET,
      confirmed,
    );

  test("the estimate drops the discarded Fable spend; the landing keeps the full rate", () => {
    const week = limitsAt(true).snapshot!.sevenDay!;
    const startIso = new Date(week.windowStartSec * 1000).toISOString();
    const total = s.usageSince(startIso);
    const discarded = s.usageBetween(startIso, FABLE_RESET, `${FABLE_MODEL_PREFIX}%`);
    // The fixture must actually discard something, or nothing below is tested.
    expect(discarded.costUSD).toBeGreaterThan(10);
    expect(discarded.totalTokens).toBe(1_200_000);

    const f = PCT / 100;
    const counted = total.costUSD - discarded.costUSD;
    const countedTokens = total.totalTokens - discarded.totalTokens;
    expect(week.estimate!.costBudgetUSD).toBeCloseTo(counted / f, 9);
    expect(week.estimate!.costRemainingUSD).toBeCloseTo(counted / f - counted, 9);
    expect(week.estimate!.tokenBudget).toBe(Math.round(countedTokens / f));
    expect(week.estimate!.tokenRemaining).toBe(Math.round(countedTokens / f - countedTokens));

    const ctx = {
      hourly: windowHourly(s, week.windowStartSec * 1000, PROJ_NOW_MS).hourly,
      nowMs: PROJ_NOW_MS,
      windowStartMs: week.windowStartSec * 1000,
      resetMs: week.resetsAt * 1000,
      usdPerPct: counted / f / 100,
      usedPercentage: PCT,
    };
    const want = project({ ...ctx, spentUSD: total.costUSD })!;
    const short = project({ ...ctx, spentUSD: counted })!;
    // Spent to the limit, and the two rates land at different instants — the
    // fixture tells the shipped under-prediction apart from the fix.
    expect(want.emptyAt).not.toBeNull();
    expect(short.landing).toBeLessThan(want.landing - 10);
    expect(short.emptyAt === null || short.emptyAt > want.emptyAt! + 30 * 60_000).toBe(true);

    const proj = week.pace!.projection!;
    expect(proj.landing).toBeCloseTo(want.landing, 9);
    expect(proj.emptyAt).toBe(want.emptyAt);
    expect(proj.ratePerRunningHour).toBeCloseTo(want.ratePerRunningHour, 9);
  });

  test("an unconfirmed Fable reset leaves every all-models figure on total spend", () => {
    const off = limitsAt(false);
    const week = off.snapshot!.sevenDay!;
    const total = s.usageSince(new Date(week.windowStartSec * 1000).toISOString());
    expect(week.estimate!.costBudgetUSD).toBeCloseTo(total.costUSD / (PCT / 100), 9);
    expect(week.estimate!.tokenBudget).toBe(Math.round(total.totalTokens / (PCT / 100)));
    // The Fable gauge narrows either way: confirmation is about the all-models
    // counter, not about whether the Fable meter restarted.
    expect(off.fable.fableReset).toBe(true);
    // And with no Fable reset at all, the flag changes nothing.
    const none = buildLimits(s, [projSnapshotDir(d, PCT)], PROJ_NOW, 0.1);
    expect(none.snapshot!.sevenDay!.estimate).toEqual(week.estimate);
  });
});

// --- a confirmed Fable reset: the overlay, a pre-drop reading, the floor -----
//
// PR #307 fix round 1. The estimate after a confirmed Fable-only reset divides
// total − discarded by the gauge, so three things must agree with it: the
// chart's weekly-% overlay (whose anchor is "spend ÷ budget IS the gauge"), the
// snapshot the card shows (a reading taken before the drop still counts the
// discarded spend), and a remainder that is not positive (no budget at all).
describe("a confirmed Fable reset: overlay, pre-drop readings and the floor", () => {
  let d: string;
  const FABLE = `${FABLE_MODEL_PREFIX}-5`;
  const isoMs = (ms: number) => new Date(ms).toISOString();
  // A weekly window with all its Fable spend in the last day, a Fable reset
  // half an hour into an hour column, and Opus after it — so the 24 h view
  // spans the reset and the discarded spend is mostly inside it.
  const IN_VIEW_RESET = "2026-07-15T00:30:00.000Z";
  const PCT = 10;
  let s: SqliteStore;

  /** One payload per file: `extra` carries `turned_at` or a `five_hour`. */
  function snapDir(files: Record<string, Record<string, unknown>>): string {
    const out = mkdtempSync(join(d, "snap-"));
    for (const [name, body] of Object.entries(files)) {
      writeFileSync(
        join(out, `${name}.json`),
        JSON.stringify({ ts: PROJ_NOW_SEC - 60, host: name, ...body }),
      );
    }
    return out;
  }
  const weekly = (pct: number) => ({ used_percentage: pct, resets_at: RESET_MS / 1000 });
  // The five-hour window opened two hours ago: after every reset used here.
  const liveFive = { used_percentage: 12, resets_at: PROJ_NOW_SEC + 3 * 3600 };

  beforeAll(() => {
    d = mkdtempSync(join(tmpdir(), "cu-fable-reset-fix1-"));
    s = new SqliteStore(join(d, "f.db"), { host: "test" });
    s.upsert(row(FABLE, "f-early", 400_000, "2026-07-11T10:00:00.000Z"));
    s.upsert(row(FABLE, "f-view", 2_000_000, "2026-07-14T20:00:00.000Z"));
    s.upsert(row(FABLE, "f-col", 100_000, "2026-07-15T00:10:00.000Z"));
    s.upsert(row("claude-opus-4-8", "o-post", 200_000, "2026-07-15T06:00:00.000Z"));
  });
  afterAll(() => {
    s.close();
    rmSync(d, { recursive: true, force: true });
  });

  const limitsFor = (dir: string, confirmed: boolean, store = s, reset = IN_VIEW_RESET) =>
    buildLimits(store, [dir], PROJ_NOW, 0.1, undefined, undefined, undefined, undefined, reset, confirmed);
  const live = () => snapDir({ mini: { five_hour: liveFive, seven_day: weekly(PCT) } });
  const windowTotals = (store = s) => {
    const startIso = isoMs(WINDOW_START_MS);
    const total = store.usageSince(startIso);
    const discarded = store.usageBetween(startIso, IN_VIEW_RESET, `${FABLE_MODEL_PREFIX}%`);
    return { total, discarded };
  };

  /**
   * The real overlay path: `weeklyOverlayFor` on the payload, then
   * `weekSegments` over hourly columns of the store's own spend — the columns
   * the overview chart sums — for a view of `hours` ending now.
   */
  function anchoredEnd(lim: ReturnType<typeof buildLimits>, metric: "cost" | "tokens", hours: number) {
    const lastStart = Math.floor(PROJ_NOW_MS / HOUR) * HOUR;
    const starts: number[] = [];
    for (let t = lastStart - (hours - 1) * HOUR; t <= lastStart; t += HOUR) starts.push(t);
    const totals = starts.map((t) => {
      const u = s.usageBetween(isoMs(t), isoMs(t + HOUR));
      return metric === "cost" ? u.costUSD : u.totalTokens;
    });
    const o = weeklyOverlayFor(lim as unknown as Limits, metric, hours * 60)!;
    expect(o).not.toBeNull();
    const segs = weekSegments(starts, totals, { ...o, bucketMinutes: 60 });
    const seg = segs.find((g) => g.anchored)!;
    return { seg, end: seg.cum[seg.cum.length - 1]!, starts };
  }

  test("the overlay's anchored segment ends on the gauge, cost and tokens, 7 d and 24 h", () => {
    const lim = limitsFor(live(), true);
    const { total, discarded } = windowTotals();
    // The estimate really did narrow, or the overlay below proves nothing.
    expect(lim.snapshot!.sevenDay!.estimate!.costBudgetUSD).toBeCloseTo(
      (total.costUSD - discarded.costUSD) / (PCT / 100),
      9,
    );
    for (const metric of ["cost", "tokens"] as const) {
      for (const hours of [168, 24]) {
        const { end } = anchoredEnd(lim, metric, hours);
        expect({ metric, hours, end: Number(end.toFixed(4)) }).toEqual({ metric, hours, end: PCT });
      }
    }
  });

  test("the 24 h line stands at the pre-drop counter before the reset and drops in its column", () => {
    const lim = limitsFor(live(), true);
    const { seg, starts } = anchoredEnd(lim, "cost", 24);
    const { total, discarded } = windowTotals();
    const budget = (total.costUSD - discarded.costUSD) / (PCT / 100);
    const col = starts.indexOf(Date.parse("2026-07-15T00:00:00.000Z")) - seg.from;
    // Just before the reset the counter still held every dollar spent so far.
    const spentBefore = s.usageBetween(isoMs(WINDOW_START_MS), "2026-07-15T00:00:00.000Z").costUSD;
    expect(seg.cum[col - 1]!).toBeCloseTo((spentBefore / budget) * 100, 6);
    expect(seg.cum[col]!).toBeLessThan(seg.cum[col - 1]!);
  });

  test("an unconfirmed Fable reset ships no discard and the overlay is unchanged", () => {
    const lim = limitsFor(live(), false);
    expect(lim.snapshot!.sevenDay!.fableDiscard ?? null).toBeNull();
    expect(weeklyOverlayFor(lim as unknown as Limits, "cost", 168 * 60)!.discard).toBeNull();
  });

  test("a reading the selector shows from before the drop is not discounted twice", () => {
    // The idle host's fossil: no five_hour, no turned_at, a fresh ts, and the
    // pre-drop percentage — it wins on advancement.
    const dir = snapDir({
      mini: { five_hour: liveFive, seven_day: weekly(PCT) },
      macpro: { ts: PROJ_NOW_SEC - 30, seven_day: weekly(95) },
    });
    const week = limitsFor(dir, true).snapshot!.sevenDay!;
    expect(week.usedPercentage).toBe(95);
    const { total } = windowTotals();
    expect(week.estimate!.costBudgetUSD).toBeCloseTo(total.costUSD / 0.95, 9);
    expect(week.estimate!.tokenBudget).toBe(Math.round(total.totalTokens / 0.95));
    expect(week.fableDiscard ?? null).toBeNull();
  });

  test("a carried five_hour_last does not date a pre-drop reading as post-reset", () => {
    // The capture script carries the last window beside a higher re-render on
    // the premise of a monotone counter, which a Fable-only reset breaks: this
    // 99% blob was rendered before the drop but carries a post-reset window.
    const dir = snapDir({
      mini: { five_hour: liveFive, seven_day: weekly(PCT) },
      macpro: { ts: PROJ_NOW_SEC - 30, seven_day: weekly(99), five_hour_last: liveFive, turned_at: null },
    });
    const week = limitsFor(dir, true).snapshot!.sevenDay!;
    expect(week.usedPercentage).toBe(99);
    const { total } = windowTotals();
    expect(week.estimate!.costBudgetUSD).toBeCloseTo(total.costUSD / 0.99, 9);
    expect(week.fableDiscard ?? null).toBeNull();
  });

  test("with no five_hour (Ultra), turned_at dates the reading against the reset", () => {
    const resetSec = Date.parse(IN_VIEW_RESET) / 1000;
    const { total, discarded } = windowTotals();
    const at = (turned: number) =>
      limitsFor(snapDir({ mini: { turned_at: turned, seven_day: weekly(PCT) } }), true).snapshot!
        .sevenDay!.estimate!.costBudgetUSD;
    expect(at(resetSec + 60)).toBeCloseTo((total.costUSD - discarded.costUSD) / (PCT / 100), 9);
    expect(at(resetSec - 60)).toBeCloseTo(total.costUSD / (PCT / 100), 9);
  });

  test("a remainder that is not positive gives no estimate rather than a $0 budget", () => {
    // Every in-window dollar was Fable before the reset: the counter counts
    // nothing we can see, and 5% of nothing is no budget.
    const own = new SqliteStore(join(d, "only-fable.db"), { host: "test" });
    try {
      own.upsert(row(FABLE, "f-only", 400_000, "2026-07-11T10:00:00.000Z"));
      const week = limitsFor(
        snapDir({ mini: { five_hour: liveFive, seven_day: weekly(5) } }),
        true,
        own,
      ).snapshot!.sevenDay!;
      expect(week.usedPercentage).toBe(5);
      expect(week.estimate).toBeNull();
      expect(week.pace?.projection ?? null).toBeNull();
      expect(weeklyOverlayFor({ snapshot: { sevenDay: week } } as unknown as Limits, "cost", 1440)).toBeNull();
    } finally {
      own.close();
    }
  });
});

// --- the nights, outside the gate --------------------------------------------
//
// `quietHours` exists because the gate above used to take the shading with it:
// `Projection.dark` shipped inside the block, so a week under 10% and under 48 h
// old lost its nights on the two charts that read this window's projection (the
// weekly burn-up and the overview's by-model series — the Fable card has its own
// ungated projection and kept them). Nothing about which hours are dark depends
// on the gauge — it is four weeks of hourly spend and a $/h threshold — so the
// loss was collateral, and this block is what pins it as fixed.
describe("quiet hours ship outside the projection", () => {
  let d: string;
  let s: SqliteStore;

  beforeAll(() => {
    d = mkdtempSync(join(tmpdir(), "cu-quiet-"));
    s = projStore(d, "quiet.db");
  });
  afterAll(() => {
    s.close();
    rmSync(d, { recursive: true, force: true });
  });

  test("a window the gate silences still ships its nights", () => {
    // The exact state that lost them: 1% on a 30 h-old window fails BOTH halves
    // of the gate. No curve — and the nights all the same.
    const body = buildLimits(s, [projSnapshotDir(d, 1, YOUNG_HOURS)], PROJ_NOW, 0.1);
    expect(body.snapshot!.sevenDay!.pace!.projection).toBeNull();
    expect(body.quietHours.length).toBeGreaterThan(0);
    // And they cover THIS window, not some other one. The bounds are the hour
    // GRID the profile was learned on, which is why they are floored and why the
    // last range may end up to an hour past the reset: `darkRanges` walks whole
    // buckets from `floorHour(windowStart)`, and the window's own edges sit at
    // :01 (`PROJ_NOW` is 12:01). The charts clip to their own axis.
    const resetMs = (PROJ_NOW_SEC + (168 - YOUNG_HOURS) * 3600) * 1000;
    const startMs = resetMs - SEVEN_DAY_SECONDS * 1000;
    for (const [from, to] of body.quietHours) {
      expect(to).toBeGreaterThan(from);
      expect(from).toBeGreaterThanOrEqual(startMs - HOUR);
      expect(to).toBeLessThanOrEqual(resetMs + HOUR);
    }
  });

  test("the payload's copy and the projection's are the same ranges", () => {
    // Two call sites compute them (`buildLimits` for the field, `project()` for
    // its own `dark`) off the same hourly series, window start and reset. They
    // are one claim about the account, so they must never disagree — a renderer
    // preferring one over the other is the whole design.
    const body = buildLimits(s, [projSnapshotDir(d, 40)], PROJ_NOW, 0.1);
    const proj = body.snapshot!.sevenDay!.pace!.projection!;
    expect(body.quietHours).toEqual(proj.dark);
    expect(body.quietHours.length).toBeGreaterThan(0);
  });

  test("they agree across an out-of-band reset, where the window is narrowed", () => {
    // The equality above cannot see the one way these two CAN disagree: both
    // read `weeklyStartSec`, and with no `weeklyWindowStartISO` that is the
    // derived `resetsAt − 7 d`, so a call site that wrongly used the derived
    // start would still match. `weeklyWindowStartISO` clamps the accounting
    // window forward, `project()` builds its curve from the clamped start, and
    // this field must be anchored there too — otherwise it shades hours the
    // window does not contain and the copies drift.
    const narrowed = new Date(PROJ_NOW_MS - 30 * HOUR).toISOString();
    const body = buildLimits(s, [projSnapshotDir(d, 40)], PROJ_NOW, 0.1, 0, narrowed);
    const proj = body.snapshot!.sevenDay!.pace!.projection!;
    expect(body.quietHours).toEqual(proj.dark);
    expect(body.quietHours.length).toBeGreaterThan(0);
    // And it is the NARROWED window they cover, not the derived seven days:
    // nothing may be shaded more than an hour before the clamp (`darkRanges`
    // walks whole buckets from `floorHour(windowStart)`).
    const clampMs = Date.parse(narrowed);
    for (const [from] of body.quietHours) expect(from).toBeGreaterThanOrEqual(clampMs - HOUR);
  });

  test("the Fable curve's copy agrees too, since the rhythm is account-level", () => {
    const body = buildLimits(s, [projSnapshotDir(d, 40)], PROJ_NOW, 40, 10);
    expect(body.fable.estimate!.pace!.projection!.dark).toEqual(body.quietHours);
  });

  test("no live weekly window is an empty list, never a missing field", () => {
    // Without a snapshot the window start is a trailing seven days that moves
    // every hour: `weeklyHourly()` would build five weeks against a cache key
    // nothing asks for twice, for a chart that is not drawn. `[]` because every
    // renderer already treats empty as "no shading".
    expect(buildLimits(s, [], PROJ_NOW, 0.1).quietHours).toEqual([]);
  });
});

// --- the Fable gauge's own projection ----------------------------------------
//
// Two of its inputs differ from the weekly window's — `usdPerPct` and
// `spentUSD`, both dollar figures — and each is wrong in a way that still
// produces a plausible-looking curve. The fixture below is built so that every
// wrong wiring lands on a DIFFERENT number from the right one, and so that the
// right one can be checked against WHAT THE FIXTURE ACTUALLY GOES ON TO SPEND,
// because "a projection appeared" proves nothing at all here.
describe("the Fable gauge's hour-by-hour projection", () => {
  let d: string;
  let s: SqliteStore;
  /** $40 at 100%, minus a $10 calibration offset: $30 maps 0→100%, $0.30/point. */
  const BUDGET = 40;
  const OFFSET = 10;

  beforeAll(() => {
    d = mkdtempSync(join(tmpdir(), "claude-usage-fableproj-"));
    // The account's rigid 09-11 habit (Opus, $5/h), plus Fable in exactly ONE
    // of those three hours each day, at $3. So inside the window: 12 account
    // running hours against 4 Fable ones, and $12 of Fable spend.
    //
    // That 3:1 split is the whole point. The chain predicts ACCOUNT hours, so
    // the rate it multiplies has to be per account hour: $12/12 = $1/h, and the
    // habit's own next two days then come to $6 more of Fable — which is
    // exactly what the fixture would write if it kept going (see `TRUTH_PCT`).
    // Billed against Fable's own 4 hours it is $12/4 = $3/h, spent in every
    // hour the ACCOUNT runs, and the curve lands ~2.6x too high.
    s = projStore(d, "fable.db");
    for (let day = 33; day >= 1; day--) {
      const ymdUtc = new Date(PROJ_NOW_MS - day * 24 * HOUR).toISOString().slice(0, 10);
      // 60k Fable output tokens at $50/1M = $3.
      s.upsert(row("claude-fable-5", `f-${ymdUtc}`, 60_000, `${ymdUtc}T11:00:00.000Z`));
    }
  });
  afterAll(() => {
    s.close();
    rmSync(d, { recursive: true, force: true });
  });

  const build = () =>
    buildLimits(s, [projSnapshotDir(d, 40)], PROJ_NOW, BUDGET, OFFSET);

  /**
   * Where the fixture ACTUALLY ends up, if its own generator keeps running to
   * the reset: two more 11:00 days at $3 (07-16 and 07-17, both before the
   * 12:01 reset), so $12 + $6 = $18 of Fable spend, which on the
   * (offset, 0%)–(budget, 100%) line is (18 − 10) / 30 = 26.67%.
   *
   * The one number in this file the projection can be judged AGAINST rather
   * than compared to another projection. It is not a tolerance the model has to
   * hit exactly — the chain spreads probability over hours the habit never uses
   * — but a projection on the right side of it is the difference between a
   * useful card and one that cries wolf.
   */
  const TRUTH_PCT = ((12 + 6 - OFFSET) / (BUDGET - OFFSET)) * 100;

  /** Fable's own hours folded out of the account series — the wrong chain. */
  function fableOnlyHourly(w: WindowHourly): HourlyCost {
    const byHour = new Map<number, number>();
    for (const [hour, models] of w.byModel) {
      let sum = 0;
      for (const [m, cost] of models) if (m.startsWith(FABLE_MODEL_PREFIX)) sum += cost;
      if (sum > 0) byHour.set(hour, sum);
    }
    return { byHour, startMs: w.hourly.startMs };
  }

  /** The projection the payload SHOULD carry, assembled from the parts here. */
  function reference(over: Partial<Parameters<typeof project>[0]> = {}) {
    const w = windowHourly(s, WINDOW_START_MS, PROJ_NOW_MS);
    return project({
      hourly: w.hourly,
      nowMs: PROJ_NOW_MS,
      windowStartMs: WINDOW_START_MS,
      resetMs: RESET_MS,
      usdPerPct: (BUDGET - OFFSET) / 100,
      usedPercentage: ((12 - OFFSET) / (BUDGET - OFFSET)) * 100,
      spentUSD: 12,
      ...over,
    })!;
  }

  test("it rides on fable.estimate.pace, wired to the estimate's own numbers", () => {
    const est = build().fable.estimate!;
    // The gauge itself: $12 of Fable spend on the (offset, 0%)–(budget, 100%)
    // line is (12 − 10) / 30 = 6.67%.
    expect(est.estimatedUsedPercentage).toBeCloseTo(6.667, 3);
    const proj = est.pace!.projection!;
    expect(proj).not.toBeNull();
    // points[0] is `now` at the ESTIMATED percentage, not the all-models one.
    expect(proj.points[0]![0]).toBe(PROJ_NOW_MS);
    expect(proj.points[0]![1]).toBeCloseTo(est.estimatedUsedPercentage, 6);
    expect(proj).toEqual(reference());
  });

  test("the Fable projection carries NO band, and that is the safety decision", () => {
    const proj = build().fable.estimate!.pace!.projection!;
    // Every coverage figure behind the band's width (pooled 0.889, worst
    // leave-one-week-out holdout 0.74 — `test/projection.test.ts`) was measured
    // on the all-models WEEKLY window. This curve runs the same model against a
    // calibrated `(budget − offset)/100` divisor whose landing error has never
    // been backtested, so `likely X–Y%` here would be a number with nothing
    // behind it. "It hangs off `pace.projection`" establishes reachability, not
    // validity. A Fable band is a follow-up that needs its own backtest arm.
    expect(proj).not.toHaveProperty("p10");
    expect(proj).not.toHaveProperty("p90");
    // …while the weekly window in the SAME payload does carry one, so this is a
    // deliberate exclusion rather than a band that failed to compute.
    const weekly = buildLimits(s, [projSnapshotDir(d, 40)], PROJ_NOW, 0.1)
      .snapshot!.sevenDay!.pace!.projection!;
    expect(weekly.p10!.length).toBeGreaterThan(0);
  });

  test("the rate is Fable's spend over the ACCOUNT's running hours", () => {
    const proj = build().fable.estimate!.pace!.projection!;
    // $12 of Fable over the account's twelve running hours. The numerator is a
    // subset of the account's spend; the denominator counts the account, the
    // same population `P(active)` is a probability over.
    expect(proj.ratePerRunningHour).toBeCloseTo(1, 6);
    // And it lands where the fixture actually goes: the habit has two mornings
    // left, they cost $6 of Fable, and $6 is 20 points of a $30 span. 25.96
    // against a truth of 26.67, measured — the shortfall is the chain hedging
    // its two mornings, not a wiring error.
    expect(Math.abs(proj.landing - TRUTH_PCT)).toBeLessThan(1);
  });

  test("Fable's own running hours as the denominator lands ~2.5x hot", () => {
    // The wrong wiring that looks most like the right one: $12 over the FOUR
    // hours Fable ran is $3/h, and the chain then spends $3 in every hour the
    // ACCOUNT is expected to run — three times as many hours as Fable has ever
    // used. Reproduced here by tripling the numerator over the same twelve
    // account hours, which is the same $3/h against the same anchor.
    const hot = reference({ spentUSD: 36 });
    expect(hot.ratePerRunningHour).toBeCloseTo(3, 6);
    const right = build().fable.estimate!.pace!.projection!;
    // 64.5% against 26.0%, measured.
    expect(hot.landing / right.landing).toBeGreaterThan(2.4);
    // Against the TRUTH, not just against each other: the shipped curve lands
    // within a point of where the fixture ends up, the hot one 38 points over.
    expect(Math.abs(right.landing - TRUTH_PCT)).toBeLessThan(1);
    expect(hot.landing - TRUTH_PCT).toBeGreaterThan(35);
  });

  test("`usdPerPct` is budget MINUS the offset, the same $ the pace line maps", () => {
    const proj = build().fable.estimate!.pace!.projection!;
    // The identity the whole curve rests on: the rise from `now` to the reset,
    // in points, is the projected spend over $ per point. At $0.30/point rather
    // than the raw budget's $0.40 the same spend is 1/3 more of the cap.
    const raw = reference({ usdPerPct: BUDGET / 100 });
    const rise = (p: typeof proj) => p.landing - p.points[0]![1];
    expect(rise(proj) / rise(raw)).toBeCloseTo(BUDGET / (BUDGET - OFFSET), 6);
    expect(proj.landing).not.toBeCloseTo(raw.landing, 1);
  });

  test("the chain and the dark hours are the ACCOUNT's, not Fable's", () => {
    const body = build();
    const proj = body.fable.estimate!.pace!.projection!;
    // Byte-identical dark ranges: whether you are at the keyboard is a fact
    // about you, and both cards shade the same nights from the same profile.
    expect(proj.dark).toEqual(body.snapshot!.sevenDay!.pace!.projection!.dark);
    expect(proj.dark.length).toBeGreaterThan(0);
    // Learned from Fable's own hours instead, the chain sees one burning hour a
    // day against 23 idle ones and predicts a far quieter week — a different
    // path, on identical rows. Read off `sparePerRunningHour`, which is the
    // same remaining $ over each chain's expected running hours: 5.8 hours left
    // for the account chain against 2.0 for Fable's, measured.
    const w = windowHourly(s, WINDOW_START_MS, PROJ_NOW_MS);
    const fableChain = reference({ hourly: fableOnlyHourly(w) });
    expect(fableChain.sparePerRunningHour).toBeGreaterThan(2 * proj.sparePerRunningHour);
    expect(fableChain.dark).not.toEqual(proj.dark);
  });

  test("no live weekly window ⇒ no projection, even though the pace survives", () => {
    // `currentResetAt` rolls an expired reset forward, so Fable keeps pacing
    // against the next boundary — but `win()` drops the weekly window itself,
    // and the card reads THAT to decide whether to draw a chart. A projection
    // here would print running-hour lines under a flat bar.
    const dir = mkdtempSync(join(d, "expired-"));
    writeFileSync(
      join(dir, "mini.json"),
      JSON.stringify({
        ts: PROJ_NOW_SEC - 60,
        host: "mini",
        model_id: "claude-opus-4-8",
        model_display: "Opus 4.8",
        seven_day: { used_percentage: 40, resets_at: PROJ_NOW_SEC - 60 },
      }),
    );
    const body = buildLimits(s, [dir], PROJ_NOW, BUDGET, OFFSET);
    expect(body.snapshot!.sevenDay).toBeNull();
    expect(body.fable.estimate!.pace).not.toBeNull();
    expect(body.fable.estimate!.pace!.projection).toBeNull();
  });

  test("no budget ⇒ no estimate, so nothing to project onto", () => {
    expect(buildLimits(s, [projSnapshotDir(d, 40)], PROJ_NOW).fable.estimate).toBeNull();
  });
});

describe("the /api/limits hourly cache", () => {
  let d: string;

  beforeAll(() => {
    d = mkdtempSync(join(tmpdir(), "claude-usage-hourly-"));
  });
  afterAll(() => rmSync(d, { recursive: true, force: true }));

  /** Record every hourly scan a store is asked for, and its range. */
  function spyScans(s: SqliteStore): Array<{ from: number; until: number }> {
    const seen: Array<{ from: number; until: number }> = [];
    const orig = s.recentByModelBuckets.bind(s);
    s.recentByModelBuckets = ((since, until, bucket, project) => {
      seen.push({ from: Date.parse(since), until: Date.parse(until) });
      return orig(since, until, bucket, project);
    }) as SqliteStore["recentByModelBuckets"];
    return seen;
  }

  const WINDOW_START = Date.parse("2026-07-10T12:01:00.000Z");
  /** `floorHour(now - REMOTE_SIGNAL_LAG_MS)` for PROJ_NOW — see the note there. */
  const FROZEN_THROUGH = Date.parse("2026-07-15T11:00:00.000Z");

  test("appends only the hours since the last call, and never freezes the tail", () => {
    const s = projStore(d, "append.db");
    const seen = spyScans(s);
    windowHourly(s, WINDOW_START, PROJ_NOW_MS);
    // Cold: the four-week prefix, the frozen in-window span, and the live tail.
    expect(seen.length).toBe(3);
    expect(seen[0]!.until).toBe(Date.parse("2026-07-10T12:00:00.000Z"));
    expect(seen[1]!.from).toBe(Date.parse("2026-07-10T12:00:00.000Z"));
    expect(seen[1]!.until).toBe(FROZEN_THROUGH);
    // The freeze boundary is `now - REMOTE_SIGNAL_LAG_MS` floored to the hour,
    // NOT the last hour that ended: the 11:00 hour closed 61 s ago and a pushed
    // remote's last ~2.5 min are structurally missing from this DB.
    expect(seen[2]!).toEqual({ from: FROZEN_THROUGH, until: PROJ_NOW_MS });

    seen.length = 0;
    windowHourly(s, WINDOW_START, PROJ_NOW_MS);
    // Warm, same instant: nothing to append, so only the live tail is re-read.
    expect(seen).toEqual([{ from: FROZEN_THROUGH, until: PROJ_NOW_MS }]);

    // An hour later, exactly one hour is appended — the prefix is not re-scanned.
    seen.length = 0;
    windowHourly(s, WINDOW_START, PROJ_NOW_MS + HOUR);
    expect(seen).toEqual([
      { from: FROZEN_THROUGH, until: FROZEN_THROUGH + HOUR },
      { from: FROZEN_THROUGH + HOUR, until: PROJ_NOW_MS + HOUR },
    ]);
    s.close();
  });

  test("a row landing in the live tail is picked up without an invalidation", () => {
    const s = projStore(d, "tail.db");
    const before = windowHourly(s, WINDOW_START, PROJ_NOW_MS);
    expect(before.hourly.byHour.get(Date.parse("2026-07-15T11:00:00.000Z"))).toBeUndefined();
    // 11:00 is inside the lag boundary, so it was never cached in the first place.
    s.upsert(burnRow("tail-1", "2026-07-15T11:40:00.000Z"));
    const after = windowHourly(s, WINDOW_START, PROJ_NOW_MS);
    expect(after.hourly.byHour.get(Date.parse("2026-07-15T11:00:00.000Z"))).toBeCloseTo(5, 6);
    s.close();
  });

  test("a late row inside a FROZEN hour drops the frozen span and rebuilds it", () => {
    // The Mac Pro is a laptop: asleep or off the tailnet, its rows land an hour
    // or more after the fact, inside hours this cache has already settled.
    const s = projStore(d, "late.db");
    const hour = Date.parse("2026-07-13T09:00:00.000Z");
    const before = windowHourly(s, WINDOW_START, PROJ_NOW_MS);
    expect(before.hourly.byHour.get(hour)).toBeCloseTo(5, 6);

    const seen = spyScans(s);
    s.upsert(burnRow("late-1", "2026-07-13T09:30:00.000Z"));
    const after = windowHourly(s, WINDOW_START, PROJ_NOW_MS);
    expect(after.hourly.byHour.get(hour)).toBeCloseTo(10, 6);
    // The generation key changed, so the whole in-window span was re-read —
    // and the four-week prefix, which nothing arriving now can reach, was not.
    expect(seen).toEqual([
      { from: Date.parse("2026-07-10T12:00:00.000Z"), until: FROZEN_THROUGH },
      { from: FROZEN_THROUGH, until: PROJ_NOW_MS },
    ]);
    s.close();
  });

  test("two stores in one process keep separate tables for the same window", () => {
    // `bun test` builds several servers over different temp DBs in one process.
    // Keyed per module rather than per store, the first store's five weeks of
    // history would be served to the second one for the whole shared window.
    const a = projStore(d, "two-a.db");
    const b = new SqliteStore(join(d, "two-b.db"), { host: "test" });
    b.upsert(burnRow("b-1", "2026-07-13T09:00:00.000Z"));

    const ra = windowHourly(a, WINDOW_START, PROJ_NOW_MS);
    const rb = windowHourly(b, WINDOW_START, PROJ_NOW_MS);
    expect(ra.hourly.byHour.size).toBeGreaterThan(50);
    expect(rb.hourly.byHour.size).toBe(1);
    // ...and re-reading the first one does not now see the second one's rows.
    expect(windowHourly(a, WINDOW_START, PROJ_NOW_MS).hourly.byHour.size).toBe(
      ra.hourly.byHour.size,
    );
    a.close();
    b.close();
  });

  test("the per-model split survives caching", () => {
    // Free from the `(hour, model)` GROUP BY, and kept because the Fable card
    // needs a Fable-only rate off this cache rather than a second five-week scan.
    const s = projStore(d, "models.db");
    s.upsert(row("claude-fable-5", "mix-1", 100_000, "2026-07-13T09:20:00.000Z"));
    const hour = Date.parse("2026-07-13T09:00:00.000Z");
    for (const r of [
      windowHourly(s, WINDOW_START, PROJ_NOW_MS),
      windowHourly(s, WINDOW_START, PROJ_NOW_MS),
    ]) {
      const models = r.byModel.get(hour)!;
      expect(models.get("claude-opus-4-8")).toBeCloseTo(5, 6);
      expect(models.get("claude-fable-5")).toBeCloseTo(5, 6);
      expect(r.hourly.byHour.get(hour)).toBeCloseTo(10, 6);
    }
    s.close();
  });

  test("the series starts exactly where the transition learner's lookback does", () => {
    // `learnTransitions` clamps to `max(hourly.startMs, windowStart - 28 local
    // days)`. A series that began later would silently shorten the chain's
    // training set instead of failing.
    const s = projStore(d, "start.db");
    const r = windowHourly(s, WINDOW_START, PROJ_NOW_MS);
    const expected = new Date(WINDOW_START);
    expected.setDate(expected.getDate() - PROFILE_DAYS);
    expect(r.hourly.startMs).toBe(
      Math.floor(expected.getTime() / HOUR) * HOUR,
    );
    s.close();
  });

  test("a young corpus starts the series at its first row, not four weeks back", () => {
    // `HourlyCost.startMs` is "the boundary before which this series has nothing
    // to say" — NOT "nothing happened here". Handing back `prefixStartMs`
    // unconditionally made that clamp a no-op and let `learnTransitions` read
    // every hour before the first ingested row as MEASURED IDLE, which on a
    // young database is most of the four weeks.
    const s = new SqliteStore(join(d, "young.db"), { host: "test" });
    const firstIso = "2026-07-13T09:00:00.000Z";
    s.upsert(burnRow("young-1", firstIso));
    s.upsert(burnRow("young-2", "2026-07-14T09:00:00.000Z"));
    const r = windowHourly(s, WINDOW_START, PROJ_NOW_MS);
    expect(r.hourly.startMs).toBe(Date.parse(firstIso));
    // ...and the prefix's own start is still four weeks back — the clamp is on
    // what the series CLAIMS, not on which hours were scanned.
    expect(r.hourly.startMs).toBeGreaterThan(WINDOW_START);
    s.close();

    // An empty corpus has nothing to say about any hour at all.
    const e = new SqliteStore(join(d, "empty.db"), { host: "test" });
    expect(windowHourly(e, WINDOW_START, PROJ_NOW_MS).hourly.startMs).toBe(
      Math.floor(PROJ_NOW_MS / HOUR) * HOUR,
    );
    e.close();
  });

  test("an upsert that rewrites a frozen hour's tokens invalidates it", () => {
    // The case a `COUNT(*)` generation key is structurally blind to: same key,
    // same row count, different tokens. Ingest does this routinely — a streaming
    // row is re-emitted with its final usage — and the store's write mark
    // catches it because it keys on WHEN the write reached, not how many.
    const s = projStore(d, "mutate.db");
    const hour = Date.parse("2026-07-13T09:00:00.000Z");
    expect(windowHourly(s, WINDOW_START, PROJ_NOW_MS).hourly.byHour.get(hour)).toBeCloseTo(
      5,
      6,
    );
    // Same (message_id, request_id) as the fixture's row for that hour, twice
    // the tokens, and a timestamp that is >= the stored one so the upsert's
    // latest-wins guard lets it through.
    s.upsert(row("claude-opus-4-8", "p-2026-07-13-09", 400_000, "2026-07-13T09:00:00.000Z"));
    expect(windowHourly(s, WINDOW_START, PROJ_NOW_MS).hourly.byHour.get(hour)).toBeCloseTo(
      10,
      6,
    );
    s.close();
  });

  test("a row landing in the PRE-WINDOW prefix rebuilds the prefix", () => {
    // A weekend away puts the Mac Pro's backlog not merely behind the freeze
    // boundary but before the window opened — inside the four weeks the chain
    // learns from. Keyed only on the in-window span, that row stayed invisible
    // for the rest of the week: measured on this fixture with two days of
    // afternoon backlog landing in the prefix, 17.79 against a freshly built
    // 18.24 — 0.45 pp of landing divergence from rows already on disk.
    const s = projStore(d, "prefix.db");
    const hour = Date.parse("2026-07-08T14:00:00.000Z");
    expect(windowHourly(s, WINDOW_START, PROJ_NOW_MS).hourly.byHour.get(hour)).toBeUndefined();
    s.upsert(burnRow("prefix-late", "2026-07-08T14:20:00.000Z"));
    expect(windowHourly(s, WINDOW_START, PROJ_NOW_MS).hourly.byHour.get(hour)).toBeCloseTo(
      5,
      6,
    );
    s.close();
  });

  test("another connection's late row is caught, and does not wedge the cache", () => {
    // The serve job is NOT the only writer to this file — the `sync` LaunchAgent
    // runs `main.ts sync` in its own process every 600 s. Its writes never touch
    // this store's in-process write mark, so `PRAGMA data_version` is what
    // notices them and `messageCountBetween` is what says where.
    //
    // The second half is the wedge: the row below carries a timestamp SQLite's
    // `unixepoch` cannot parse (minute 99), so the bucket query drops it while a
    // lexical `COUNT(*)` over the same range keeps it. A generation key folded
    // out of the bucket rows would disagree with that count forever — rebuilding
    // the whole in-window span on EVERY request, silently. Taking both sides of
    // the comparison from `messageCountBetween` makes that impossible.
    const s = projStore(d, "external.db");
    const hour = Date.parse("2026-07-13T09:00:00.000Z");
    expect(windowHourly(s, WINDOW_START, PROJ_NOW_MS).hourly.byHour.get(hour)).toBeCloseTo(
      5,
      6,
    );

    const other = new SqliteStore(join(d, "external.db"), { host: "test" });
    other.upsert(burnRow("ext-1", "2026-07-13T09:40:00.000Z"));
    other.upsert(row("claude-opus-4-8", "ext-bad", 200_000, "2026-07-13T09:99:00.000Z"));
    other.close();

    const seen = spyScans(s);
    expect(windowHourly(s, WINDOW_START, PROJ_NOW_MS).hourly.byHour.get(hour)).toBeCloseTo(
      10,
      6,
    );
    // One rebuild of the in-window span (plus the live tail), and the prefix
    // untouched — the count over its four weeks did not move.
    expect(seen).toEqual([
      { from: Date.parse("2026-07-10T12:00:00.000Z"), until: FROZEN_THROUGH },
      { from: FROZEN_THROUGH, until: PROJ_NOW_MS },
    ]);

    // ...and it SETTLES. Two more reads, only the live tail each time.
    seen.length = 0;
    windowHourly(s, WINDOW_START, PROJ_NOW_MS);
    windowHourly(s, WINDOW_START, PROJ_NOW_MS);
    expect(seen).toEqual([
      { from: FROZEN_THROUGH, until: PROJ_NOW_MS },
      { from: FROZEN_THROUGH, until: PROJ_NOW_MS },
    ]);
    s.close();
  });

  test("two window keys alternating cost one build each, not one per flip", () => {
    // The key floors `weeklyStart` to the hour, and `weeklyStart` follows
    // whichever host's snapshot is currently freshest; two hosts reporting
    // `resets_at` minutes apart across an hour boundary make it alternate. With
    // one entry every flip is a full five-week rebuild.
    const s = projStore(d, "jitter.db");
    windowHourly(s, WINDOW_START, PROJ_NOW_MS);
    windowHourly(s, WINDOW_START + HOUR, PROJ_NOW_MS);
    const seen = spyScans(s);
    for (let i = 0; i < 3; i++) {
      windowHourly(s, WINDOW_START, PROJ_NOW_MS);
      windowHourly(s, WINDOW_START + HOUR, PROJ_NOW_MS);
    }
    // Six calls, six live-tail reads, and nothing else: both windows stayed warm.
    expect(seen.length).toBe(6);
    expect(seen.every((r) => r.from === FROZEN_THROUGH)).toBe(true);
    s.close();
  });

  test("the per-model maps handed out are copies, not the cache's own", () => {
    // `ReadonlyMap` erases at runtime. A consumer that reached in and `set` one
    // of these would rewrite the cached five weeks for every later request in
    // the process.
    const s = projStore(d, "copies.db");
    const hour = Date.parse("2026-07-13T09:00:00.000Z");
    const first = windowHourly(s, WINDOW_START, PROJ_NOW_MS);
    (first.byModel.get(hour) as Map<string, number>).set("claude-opus-4-8", 999);
    expect(
      windowHourly(s, WINDOW_START, PROJ_NOW_MS).byModel.get(hour)!.get("claude-opus-4-8"),
    ).toBeCloseTo(5, 6);
    s.close();
  });

  test("no weekly snapshot, no warm-up", () => {
    // Without `seven_day` there is no reported reset, so `weeklyWindowFor` falls
    // back to a TRAILING seven days — a start that moves with the clock, and
    // therefore a different cache key every hour. Warming it builds five weeks
    // nothing will ask for again, on every ingest tick of every test server in
    // the suite; and `buildLimits` cannot serve a projection in that state
    // anyway.
    const s = projStore(d, "nowarm.db");
    const empty = mkdtempSync(join(d, "nosnap-"));
    const seen = spyScans(s);
    warmWindowHourly(s, [empty], PROJ_NOW);
    expect(seen).toEqual([]);
    // With one, it builds.
    warmWindowHourly(s, [projSnapshotDir(d, 40)], PROJ_NOW);
    expect(seen.length).toBe(3);
    s.close();
  });
});

// ---------------------------------------------------------------------------
// PER-WINDOW SNAPSHOT SELECTION
//
// The 2026-09-01 incident and the two blockers that the single-snapshot
// selector produced while being patched. All three are decided by WHICH BLOB
// SUPPLIES WHICH WINDOW, so they are asserted on `buildLimits`' payload rather
// than on the selector: the payload is the contract that was wrong on screen.
// See `plans/claude-usage-ratelimit-per-window-selector` in the wiki.
// ---------------------------------------------------------------------------
describe("per-window snapshot selection", () => {
  const FROZEN_GRACE = 15 * 60;
  let pwDir: string;
  let pwStore: SqliteStore;

  beforeAll(() => {
    pwDir = mkdtempSync(join(tmpdir(), "claude-usage-perwindow-"));
    pwStore = new SqliteStore(join(pwDir, "pw.db"), { host: "test" });
    pwStore.upsert(row("claude-opus-4-8", "pw1", 1000, nowIso));
  });
  afterAll(() => {
    pwStore.close();
    rmSync(pwDir, { recursive: true, force: true });
  });

  /** A snapshot dir holding exactly `blobs`, one file each. */
  function snapDir(name: string, blobs: Record<string, unknown>[]): string {
    const d = mkdtempSync(join(tmpdir(), `claude-usage-pw-${name}-`));
    blobs.forEach((b, i) => writeFileSync(join(d, `s${i}.json`), JSON.stringify(b)));
    return d;
  }

  // The mini on 2026-09-01: it holds the TRUE weekly reading, but its session
  // went quiet across a five-hour boundary, so its five_hour has reset.
  const miniTrueWeekly = {
    ts: nowSec - 40 * 60,
    host: "mini",
    model_id: "claude-opus-4-8",
    model_display: "Opus 4.8",
    five_hour: { used_percentage: 61, resets_at: nowSec - 25 * 60 },
    seven_day: { used_percentage: 95, resets_at: nowSec + 2 * 86400 },
  };
  // macpro: carries NO five_hour at all, so nothing can date it, and it holds a
  // 53-minute-old weekly fossil.
  const macproFossil = {
    ts: nowSec - 53 * 60,
    host: "macpro",
    model_id: "claude-fable-5",
    model_display: "Fable 5",
    five_hour: null,
    seven_day: { used_percentage: 82, resets_at: nowSec + 2 * 86400 },
  };
  // A session that started inside the CURRENT five-hour window and has not yet
  // been told a weekly figure. It carries no seven_day at all.
  const freshFiveHourOnly = {
    ts: nowSec - 30,
    host: "macpro",
    model_id: "claude-opus-4-8",
    model_display: "Opus 4.8",
    five_hour: { used_percentage: 4, resets_at: nowSec + 4 * 3600 },
    seven_day: null,
  };

  test("the incident: the weekly reading comes from the best WEEKLY-bearing blob", () => {
    const d = snapDir("incident", [miniTrueWeekly, macproFossil]);
    const body = buildLimits(pwStore, [d], new Date(nowSec * 1000));
    expect(body.snapshot!.sevenDay!.usedPercentage).toBe(95);
    rmSync(d, { recursive: true, force: true });
  });

  test("a 5h-only blob cannot change the WEEKLY answer (round-3 blocker)", () => {
    // Identical to the incident plus one blob that carries no weekly at all.
    // Under a single-snapshot selector its live five_hour made the whole pool
    // "CURRENT", which demoted the mini's expired-five_hour blob and handed the
    // weekly card to the 82% fossil.
    const d = snapDir("r3", [miniTrueWeekly, macproFossil, freshFiveHourOnly]);
    const body = buildLimits(pwStore, [d], new Date(nowSec * 1000));
    expect(body.snapshot!.sevenDay!.usedPercentage).toBe(95);
    rmSync(d, { recursive: true, force: true });
  });

  test("a live 5h blob supplies the 5-hour card while another supplies weekly", () => {
    // On the single-snapshot selector the weekly winner also had to supply the
    // 5-hour window, so a weekly-only blob blanked a live 5-hour reading.
    const d = snapDir("split", [miniTrueWeekly, macproFossil, freshFiveHourOnly]);
    const body = buildLimits(pwStore, [d], new Date(nowSec * 1000));
    expect(body.snapshot!.fiveHour!.usedPercentage).toBe(4);
    expect(body.snapshot!.sevenDay!.usedPercentage).toBe(95);
    rmSync(d, { recursive: true, force: true });
  });

  test("a mid-window counter reset still hands weekly to the CURRENT blob (round-1 blocker)", () => {
    // REGRESSION GUARD, green before this change too: percentages do not only
    // climb — Anthropic can recalculate one downward mid-window — so the
    // highest weekly on disk can be a PRE-reset fossil. A blob produced inside
    // the current five-hour window strictly postdates one whose five_hour has
    // already reset, and that provenance outranks the percentage.
    const d = snapDir("reset", [
      {
        ts: nowSec - 60,
        host: "fossil",
        five_hour: { used_percentage: 61, resets_at: nowSec - 6 * 3600 },
        seven_day: { used_percentage: 95, resets_at: nowSec + 2 * 86400 },
      },
      {
        ts: nowSec - 30,
        host: "live",
        five_hour: { used_percentage: 4, resets_at: nowSec + 4 * 3600 },
        seven_day: { used_percentage: 40, resets_at: nowSec + 2 * 86400 },
      },
    ]);
    const body = buildLimits(pwStore, [d], new Date(nowSec * 1000));
    expect(body.snapshot!.sevenDay!.usedPercentage).toBe(40);
    rmSync(d, { recursive: true, force: true });
  });

  // WHAT THE META LINE MEANS WHEN THE TWO WINDOWS COME FROM DIFFERENT MACHINES.
  // One rule decides all four fields: a top-level field must be a sound claim
  // about EVERY window shipped under it.
  describe("the meta line across two machines", () => {
    const split = () =>
      snapDir("meta", [miniTrueWeekly, macproFossil, freshFiveHourOnly]);

    test("host names every contributing machine", () => {
      const d = split();
      const body = buildLimits(pwStore, [d], new Date(nowSec * 1000));
      // 5-hour from macpro's fresh blob, weekly from the mini's.
      expect(body.snapshot!.host).toBe("macpro + mini");
      rmSync(d, { recursive: true, force: true });
    });

    test("capturedAt is the OLDEST contributor, never the freshest", () => {
      const d = split();
      const body = buildLimits(pwStore, [d], new Date(nowSec * 1000));
      // The mini's 40-minute-old weekly blob, not macpro's 30-second 5h one:
      // the badge must not claim a card is fresher than it is.
      expect(body.snapshot!.capturedAt).toBe(
        new Date(miniTrueWeekly.ts * 1000).toISOString(),
      );
      expect(body.snapshot!.ageSeconds).toBe(40 * 60);
      rmSync(d, { recursive: true, force: true });
    });

    test("stale is the OR over contributors", () => {
      // Both blobs have a FRESH capture ts, so neither is stale by age. The
      // weekly source's five_hour has nonetheless already reset, which dates
      // its payload to before the current window however new the ts looks —
      // an idle session re-rendering its last API turn. The badge over both
      // cards must carry that flag.
      const d = snapDir("staleor", [
        { ...miniTrueWeekly, ts: nowSec - 60 },
        freshFiveHourOnly,
      ]);
      const body = buildLimits(pwStore, [d], new Date(nowSec * 1000));
      expect(body.snapshot!.ageSeconds).toBeLessThan(STALE_SNAPSHOT_SECONDS);
      expect(body.snapshot!.stale).toBe(true);
      rmSync(d, { recursive: true, force: true });
    });

    test("the model is blanked when the contributors disagree", () => {
      const d = snapDir("model", [
        { ...miniTrueWeekly, model_id: "claude-fable-5", model_display: "Fable 5" },
        freshFiveHourOnly,
      ]);
      const body = buildLimits(pwStore, [d], new Date(nowSec * 1000));
      expect(body.snapshot!.modelDisplay).toBe("");
      expect(body.snapshot!.modelId).toBe("");
      rmSync(d, { recursive: true, force: true });
    });

    // REGRESSION GUARD, green before this change too: the whole point of the
    // rule is that the ordinary single-blob case is untouched.
    test("one blob supplying both windows reports exactly what it did before", () => {
      const d = snapDir("single", [
        {
          ts: nowSec - 60,
          host: "mini",
          model_id: "claude-opus-4-8",
          model_display: "Opus 4.8",
          five_hour: { used_percentage: 21, resets_at: nowSec + 3 * 3600 },
          seven_day: { used_percentage: 52, resets_at: nowSec + 86400 },
        },
      ]);
      const s = buildLimits(pwStore, [d], new Date(nowSec * 1000)).snapshot!;
      expect(s.host).toBe("mini");
      expect(s.capturedAt).toBe(new Date((nowSec - 60) * 1000).toISOString());
      expect(s.ageSeconds).toBe(60);
      expect(s.stale).toBe(false);
      expect(s.modelId).toBe("claude-opus-4-8");
      expect(s.modelDisplay).toBe("Opus 4.8");
      rmSync(d, { recursive: true, force: true });
    });
  });

  test("the 5-hour cost window is anchored to the 5h source, not the weekly one", () => {
    // `fiveHourWindowFor` read the single winner's five_hour; with the windows
    // split it must read the blob that actually supplied the 5-hour card, or
    // the card's usage figure is measured over a window it does not describe.
    const d = snapDir("anchor", [miniTrueWeekly, macproFossil, freshFiveHourOnly]);
    const body = buildLimits(pwStore, [d], new Date(nowSec * 1000));
    expect(body.snapshot!.fiveHour!.windowStartSec).toBe(
      freshFiveHourOnly.five_hour.resets_at - 5 * 3600,
    );
    rmSync(d, { recursive: true, force: true });
  });

  test("a blob whose five_hour died inside the grace band still speaks for weekly", () => {
    // REGRESSION GUARD, green before this change too.
    // The write gate in `scripts/capture-ratelimits.sh` is anchored to CAPTURE
    // time and this grace to READ time, so a payload whose five_hour died
    // seconds ago IS on disk and is not evidence of anything.
    const d = snapDir("grace", [
      {
        ts: nowSec - 60,
        host: "mini",
        five_hour: { used_percentage: 61, resets_at: nowSec - FROZEN_GRACE + 30 },
        seven_day: { used_percentage: 95, resets_at: nowSec + 2 * 86400 },
      },
      { ...freshFiveHourOnly, seven_day: { used_percentage: 82, resets_at: nowSec + 2 * 86400 } },
    ]);
    const body = buildLimits(pwStore, [d], new Date(nowSec * 1000));
    expect(body.snapshot!.sevenDay!.usedPercentage).toBe(95);
    rmSync(d, { recursive: true, force: true });
  });
});

// `/metrics` builds its rate-limit gauges from `limitsGauges`, NOT from
// `buildLimits`, so the per-window selection has to reach it separately. It had
// no test of its own, which is how `claudeusage_ratelimit_stale` could go quiet
// with the suite green.
describe("GET /metrics rate-limit gauges are selected per window", () => {
  test("both windows are emitted when they come from different blobs", async () => {
    const d = mkdtempSync(join(tmpdir(), "claude-usage-metrics-pw-"));
    // Weekly source: true reading, five_hour already reset (idle across the
    // boundary), fresh capture ts.
    writeFileSync(
      join(d, "mini.json"),
      JSON.stringify({
        ts: nowSec - 60,
        host: "mini",
        five_hour: { used_percentage: 61, resets_at: nowSec - 25 * 60 },
        seven_day: { used_percentage: 95, resets_at: nowSec + 2 * 86400 },
      }),
    );
    // 5-hour source: live, and carries no weekly at all.
    writeFileSync(
      join(d, "fresh.json"),
      JSON.stringify({
        ts: nowSec - 30,
        host: "macpro",
        five_hour: { used_percentage: 4, resets_at: nowSec + 4 * 3600 },
        seven_day: null,
      }),
    );
    const r = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: d,
    });
    const text = await (await fetch(`http://127.0.0.1:${r.port}/metrics`)).text();
    expect(text).toContain('claudeusage_ratelimit_used_ratio{window="five_hour"} 0.04');
    expect(text).toContain('claudeusage_ratelimit_used_ratio{window="seven_day"} 0.95');
    // Both capture timestamps are inside the staleness threshold, so this flag
    // can only come from the weekly source predating the current 5h window.
    //
    // ANCHORED TO A LINE. `toContain("claudeusage_ratelimit_stale 1")` is
    // satisfied by the HELP line — "# HELP claudeusage_ratelimit_stale 1 when
    // the freshest snapshot is stale…" — so it passes with the gauge hard-wired
    // to 0 and cannot fail. That is the assertion this whole block exists to
    // make, and it was vacuous.
    expect(text).toMatch(/^claudeusage_ratelimit_stale 1$/m);
    r.stop();
    rmSync(d, { recursive: true, force: true });
  });

  test("the weekly gauge is selected under the same declared reset as /api/limits", async () => {
    // Measured 2026-09-06: the card read macpro's day-old 30 % (the reset
    // filter had dropped the mini's five_hour-less 49 %) while Prometheus kept
    // graphing 0.49, because `/metrics` selected without the reset — so the
    // history could not even show the outage. The gauge exported is the gauge
    // shown, `stale` included: it rides with the weekly winner and goes to 1
    // here because that winner is 17 h old.
    const d = mkdtempSync(join(tmpdir(), "claude-usage-metrics-reset-"));
    const weeklyResetsAt = nowSec + 2 * 86400;
    const declaredReset = nowSec - 36 * 3600;
    writeFileSync(
      join(d, "mini.json"),
      JSON.stringify({
        ts: nowSec - 60,
        host: "mini",
        five_hour: null,
        seven_day: { used_percentage: 49, resets_at: weeklyResetsAt },
      }),
    );
    writeFileSync(
      join(d, "macpro.json"),
      JSON.stringify({
        ts: nowSec - 17 * 3600,
        host: "macpro",
        // A window that opened well after the declared reset: proven post-reset.
        five_hour: { used_percentage: 81, resets_at: nowSec - 12 * 3600 },
        seven_day: { used_percentage: 30, resets_at: weeklyResetsAt },
      }),
    );
    const r = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: d,
      weeklyWindowStartISO: new Date(declaredReset * 1000).toISOString(),
    });
    const base = `http://127.0.0.1:${r.port}`;
    const limits = await (await fetch(base + "/api/limits")).json();
    const text = await (await fetch(base + "/metrics")).text();
    expect(limits.snapshot.sevenDay.usedPercentage).toBe(30);
    expect(text).toContain('claudeusage_ratelimit_used_ratio{window="seven_day"} 0.3');
    expect(text).toMatch(/^claudeusage_ratelimit_stale 1$/m);
    r.stop();
    rmSync(d, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// EVERY consumer of the split sources, pinned. With one snapshot supplying both
// windows a crossed wire was invisible; with two it silently reads the wrong
// machine. Each of these was added after mutating its call site from `weekSrc`
// to `fiveSrc` (or `"sevenDay"` to `"fiveHour"`) left the full suite green.
//
// The shared fixture is the incident shape: the WEEKLY reading lives on a blob
// that carries no live five-hour window, and the 5-hour reading lives on a blob
// that carries no weekly window at all — so a consumer reading the wrong source
// gets `null` where it needs a window, and says so loudly.
// ---------------------------------------------------------------------------
describe("consumers read the source belonging to their own window", () => {
  const WEEK_RESET = nowSec + 3 * 86400;
  let d: string;
  let cStore: SqliteStore;
  let cDir: string;

  beforeAll(() => {
    cDir = mkdtempSync(join(tmpdir(), "claude-usage-consumers-"));
    d = join(cDir, "ratelimits");
    mkdirSync(d, { recursive: true });
    // Weekly source: live weekly window, five_hour already reset.
    writeFileSync(
      join(d, "weekly.json"),
      JSON.stringify({
        ts: nowSec - 60,
        host: "mini",
        five_hour: { used_percentage: 61, resets_at: nowSec - 25 * 60 },
        seven_day: { used_percentage: 40, resets_at: WEEK_RESET },
      }),
    );
    // 5-hour source: live five_hour, NO weekly window.
    writeFileSync(
      join(d, "five.json"),
      JSON.stringify({
        ts: nowSec - 30,
        host: "macpro",
        five_hour: { used_percentage: 4, resets_at: nowSec + 4 * 3600 },
        seven_day: null,
      }),
    );
    cStore = new SqliteStore(join(cDir, "c.db"), { host: "test" });
    cStore.upsert(row("claude-fable-5", "c1", 1000, nowIso));
  });
  afterAll(() => {
    cStore.close();
    rmSync(cDir, { recursive: true, force: true });
  });

  test("resolveWindow('weekly') anchors to the weekly source's reset", () => {
    const r = resolveWindow("weekly", new Date(nowSec * 1000), [d]);
    expect(r.label).toBe("weekly");
    // The weekly source's real window, not a trailing seven days from a blob
    // that reports no weekly window at all.
    expect(r.sinceIso).toBe(new Date((WEEK_RESET - SEVEN_DAY_SECONDS) * 1000).toISOString());
  });

  test("resolveWindow('fivehour') anchors to the 5-hour source's reset", () => {
    const r = resolveWindow("fivehour", new Date(nowSec * 1000), [d]);
    expect(r.label).toBe("fivehour");
    expect(r.sinceIso).toBe(new Date((nowSec + 4 * 3600 - 5 * 3600) * 1000).toISOString());
  });

  test("warmWindowHourly warms the weekly window rather than bailing out", () => {
    // Reading the 5-hour source here finds no `sevenDay` and returns early, so
    // the warm-up silently stops happening — the cost lands on the first
    // request after every weekly rollover instead.
    const seen: number[] = [];
    const orig = cStore.recentByModelBuckets.bind(cStore);
    cStore.recentByModelBuckets = ((since, until, bucket, project) => {
      seen.push(Date.parse(since));
      return orig(since, until, bucket, project);
    }) as SqliteStore["recentByModelBuckets"];
    try {
      warmWindowHourly(cStore, [d], new Date(nowSec * 1000));
    } finally {
      cStore.recentByModelBuckets = orig;
    }
    // THAT it warmed is the property: `warmWindowHourly` returns early on a
    // source with no `sevenDay`, so reading the 5-hour one turns the whole
    // warm-up into a silent no-op. The scan's own start is the five-week
    // profile origin, which sits well BEFORE the weekly window — it is not the
    // window start and asserting it as such would be describing the wrong
    // mechanism.
    expect(seen.length).toBeGreaterThan(0);
    expect(Math.min(...seen)).toBeLessThanOrEqual((WEEK_RESET - SEVEN_DAY_SECONDS) * 1000);
  });

  test("the Fable card still claims limit alignment", () => {
    // `alignedToLimit` asks whether the weekly cost window is pinned to a real
    // reported reset. It is — by the weekly source. Reading the 5-hour source
    // makes the card quietly drop the claim.
    expect(buildLimits(cStore, [d], new Date(nowSec * 1000)).fable.alignedToLimit).toBe(true);
  });

  test("the weekly gauge's one-decimal refinement is still offered", () => {
    // `weeklyFinePct` is only consulted when the WEEKLY source has a live
    // window. Gated on the 5-hour source it is never called, and
    // `usedPercentageFine` goes permanently null with nothing to show for it.
    const calls: Array<{ start: string; pct: number }> = [];
    const body = buildLimits(
      cStore,
      [d],
      new Date(nowSec * 1000),
      undefined,
      undefined,
      undefined,
      undefined,
      (windowStartISO, reportedPct) => {
        calls.push({ start: windowStartISO, pct: reportedPct });
        return reportedPct + 0.5;
      },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.pct).toBe(40);
    expect(body.snapshot!.sevenDay!.usedPercentageFine).toBe(40.5);
  });

  test("a calibration point is filed under the weekly source's window", () => {
    const calPath = join(cDir, "cal.json");
    return (async () => {
      const r = await startServer({
        heartbeatPath: null,
        store: cStore,
        port: 0,
        host: "127.0.0.1",
        roots: [],
        rateLimitsDir: d,
        calibrationPath: calPath,
        fableWeeklyBudgetUSD: 0.1,
      });
      const res = await fetch(`http://127.0.0.1:${r.port}/api/limits/calibrate`, {
        method: "POST",
        body: JSON.stringify({ pct: 50 }),
      });
      expect(res.status).toBe(200);
      // Filed under the reported weekly window. Read off the 5-hour source,
      // `weeklyWindowFor` sees no `sevenDay` and falls back to a TRAILING seven
      // days, so the point lands in a window the gauge never reads back.
      const weeks = loadCalibrationHistory(calPath).weeks.map((w) => w.windowStart);
      expect(weeks).toEqual([
        new Date((WEEK_RESET - SEVEN_DAY_SECONDS) * 1000).toISOString(),
      ]);
      r.stop();
    })();
  });
});

// ---------------------------------------------------------------------------
// A SOURCE THAT SHIPS NO WINDOW DESCRIBES NOTHING. `bestSnapshotFor` returns
// the best payload BEARING a window even when every copy has expired, and
// `win()` independently drops a window whose reset has passed. In the gap sits
// a source that contributes nothing to the payload yet would still set `host`,
// `capturedAt`, `stale` and the model agreement.
// ---------------------------------------------------------------------------
describe("the meta line describes only the windows that shipped", () => {
  /** The 15-minute grace band after a 5-hour reset, two ordinary hosts. */
  function graceBandDir(): string {
    const d = mkdtempSync(join(tmpdir(), "claude-usage-graceband-"));
    // Fresh, and the only blob that supplies anything: a live weekly 90%.
    writeFileSync(
      join(d, "mini.json"),
      JSON.stringify({
        ts: nowSec - 20,
        host: "mini",
        model_id: "claude-opus-5",
        model_display: "Opus 5",
        five_hour: { used_percentage: 80, resets_at: nowSec - 6 * 60 },
        seven_day: { used_percentage: 90, resets_at: nowSec + 2 * 86400 },
      }),
    );
    // Two hours old. Wins the 5-hour compare on the later reset — and then
    // `win()` throws that window away, so it ships nothing at all.
    writeFileSync(
      join(d, "macpro.json"),
      JSON.stringify({
        ts: nowSec - 7200,
        host: "macpro",
        model_id: "claude-fable-5",
        model_display: "Fable 5",
        five_hour: { used_percentage: 70, resets_at: nowSec - 60 },
        seven_day: { used_percentage: 88, resets_at: nowSec + 2 * 86400 },
      }),
    );
    return d;
  }

  test("a source whose window win() dropped does not colour the badge", () => {
    const d = graceBandDir();
    const s = buildLimits(store, [d], new Date(nowSec * 1000)).snapshot!;
    expect(s.fiveHour).toBeNull(); // nothing shipped from macpro
    expect(s.sevenDay!.usedPercentage).toBe(90); // ...the one number is mini's
    expect(s.host).toBe("mini");
    expect(s.ageSeconds).toBe(20);
    expect(s.stale).toBe(false);
    expect(s.modelDisplay).toBe("Opus 5");
    rmSync(d, { recursive: true, force: true });
  });

  test("/metrics does not flag stale off a source that emits no gauge", () => {
    const d = graceBandDir();
    return (async () => {
      const r = await startServer({
        heartbeatPath: null,
        store,
        port: 0,
        host: "127.0.0.1",
        roots: [],
        rateLimitsDir: d,
      });
      const text = await (await fetch(`http://127.0.0.1:${r.port}/metrics`)).text();
      expect(text).toMatch(/^claudeusage_ratelimit_used_ratio\{window="seven_day"\} 0\.9$/m);
      expect(text).not.toMatch(/^claudeusage_ratelimit_used_ratio\{window="five_hour"\}/m);
      // The only gauge came from a 20-second-old blob. Flagging stale here
      // would false-alert for as long as the fossil sat on disk.
      expect(text).toMatch(/^claudeusage_ratelimit_stale 0$/m);
      r.stop();
      rmSync(d, { recursive: true, force: true });
    })();
  });

  test("when NO window ships, the line still describes what was found", () => {
    // Both windows dead. Rather than dropping to "no rate-limit snapshot yet",
    // the card keeps saying "as of <when> · <host>", flagged — which is what it
    // said before the per-window split.
    const d = mkdtempSync(join(tmpdir(), "claude-usage-alldead-"));
    writeFileSync(
      join(d, "dead.json"),
      JSON.stringify({
        ts: nowSec - 3 * 3600,
        host: "mini",
        model_id: "claude-opus-5",
        model_display: "Opus 5",
        five_hour: { used_percentage: 80, resets_at: nowSec - 3 * 3600 },
        seven_day: { used_percentage: 90, resets_at: nowSec - 2 * 3600 },
      }),
    );
    const s = buildLimits(store, [d], new Date(nowSec * 1000)).snapshot!;
    expect(s.fiveHour).toBeNull();
    expect(s.sevenDay).toBeNull();
    expect(s.host).toBe("mini");
    expect(s.stale).toBe(true);
    rmSync(d, { recursive: true, force: true });
  });

  test("a weekly-only blob whose weekly has expired is still flagged stale", () => {
    // `sourceIsStale`'s two terms are not interchangeable. This blob has a
    // FRESH ts, so the age term is silent, and only `frozenByAnchorWindow`
    // catches it — falling back to the weekly window because it carries no
    // five_hour. That is the macpro shape the whole incident is about, and it
    // is why the badge holds the anchor rule rather than selection's
    // per-window one, which would read this blob's window and say nothing.
    const d = mkdtempSync(join(tmpdir(), "claude-usage-weeklyonly-"));
    writeFileSync(
      join(d, "macpro.json"),
      JSON.stringify({
        ts: nowSec - 30,
        host: "macpro",
        five_hour: null,
        seven_day: { used_percentage: 90, resets_at: nowSec - 2 * 3600 },
      }),
    );
    const s = buildLimits(store, [d], new Date(nowSec * 1000)).snapshot!;
    expect(s.ageSeconds).toBeLessThan(STALE_SNAPSHOT_SECONDS);
    expect(s.stale).toBe(true);
    rmSync(d, { recursive: true, force: true });
  });
});

// The `shipped` gate is itself a re-threaded call site — `ships(fiveSrc?.fiveHour)`
// / `ships(weekSrc?.sevenDay)` — and swapping its two sources left the whole
// suite green when it was added. It also has to agree with `win()`'s publish
// rule EXACTLY: it exists so the two cannot drift, which is only true if a
// one-character difference is visible.
describe("the shipped gate matches win()'s rule and reads its own source", () => {
  /** 5h from macpro, weekly from mini, with mini in the neutral band. */
  function splitDir(): string {
    const d = mkdtempSync(join(tmpdir(), "claude-usage-shipped-"));
    writeFileSync(
      join(d, "mini.json"),
      JSON.stringify({
        ts: nowSec - 600,
        host: "mini",
        model_id: "claude-opus-5",
        model_display: "Week",
        five_hour: { used_percentage: 50, resets_at: nowSec - 600 },
        seven_day: { used_percentage: 40, resets_at: nowSec + 2 * 86400 },
      }),
    );
    writeFileSync(
      join(d, "macpro.json"),
      JSON.stringify({
        ts: nowSec - 600,
        host: "macpro",
        model_id: "claude-fable-5",
        model_display: "Five",
        five_hour: { used_percentage: 4, resets_at: nowSec + 4 * 3600 },
        seven_day: null,
      }),
    );
    return d;
  }

  test("both windows shipping from two machines names both", () => {
    const d = splitDir();
    const s = buildLimits(store, [d], new Date(nowSec * 1000)).snapshot!;
    expect(s.fiveHour!.usedPercentage).toBe(4);
    expect(s.sevenDay!.usedPercentage).toBe(40);
    expect(s.host).toBe("macpro + mini");
    expect(s.modelDisplay).toBe("");
    rmSync(d, { recursive: true, force: true });
  });

  test("each source is gated on ITS OWN window, not the other's", () => {
    // THE FIXTURE IS THE TEST, and the obvious one does not work: when both
    // windows ship, crossing the two sources makes `shipped` {false, false},
    // `gated` empties, and the card's fallback rebuilds the SAME contributor
    // list — so host, model, age and stale all come out identical and the swap
    // is invisible.
    //
    // It shows only where the two lists DIFFER, which needs exactly one window
    // to ship. Here the 5-hour source is live and the weekly source's window
    // has expired, so `gated` is [macpro] alone; crossed, `shipped` goes
    // {false, false}, the fallback puts the two-hour-old mini back, and the
    // badge ages by two hours and flags stale over a card showing one live
    // 5-hour reading.
    const d = mkdtempSync(join(tmpdir(), "claude-usage-gatecross-"));
    writeFileSync(
      join(d, "macpro.json"),
      JSON.stringify({
        ts: nowSec - 30,
        host: "macpro",
        model_id: "claude-fable-5",
        model_display: "Five",
        five_hour: { used_percentage: 4, resets_at: nowSec + 4 * 3600 },
        seven_day: null,
      }),
    );
    writeFileSync(
      join(d, "mini.json"),
      JSON.stringify({
        ts: nowSec - 7200,
        host: "mini",
        model_id: "claude-opus-5",
        model_display: "Week",
        five_hour: { used_percentage: 50, resets_at: nowSec - 3 * 3600 },
        seven_day: { used_percentage: 90, resets_at: nowSec - 2 * 3600 },
      }),
    );
    const s = buildLimits(store, [d], new Date(nowSec * 1000)).snapshot!;
    expect(s.fiveHour!.usedPercentage).toBe(4);
    expect(s.sevenDay).toBeNull();
    expect(s.host).toBe("macpro");
    expect(s.ageSeconds).toBe(30);
    expect(s.stale).toBe(false);
    expect(s.modelDisplay).toBe("Five");
    rmSync(d, { recursive: true, force: true });
  });

  test("a window resetting exactly NOW ships from neither the card nor /metrics", () => {
    // `win()` is `resetsAt <= nowSec -> null`, so `resetsAt === nowSec` does NOT
    // ship. The hoisted `ships`/`emits` must use the same boundary; `>=` there
    // would credit a source for a window nobody rendered.
    const d = mkdtempSync(join(tmpdir(), "claude-usage-boundary-"));
    writeFileSync(
      join(d, "edge.json"),
      JSON.stringify({
        ts: nowSec - 30,
        host: "edge",
        model_id: "m",
        model_display: "Edge",
        five_hour: { used_percentage: 9, resets_at: nowSec },
        seven_day: { used_percentage: 9, resets_at: nowSec },
      }),
    );
    writeFileSync(
      join(d, "live.json"),
      JSON.stringify({
        ts: nowSec - 7200,
        host: "live",
        model_id: "m2",
        model_display: "Live",
        five_hour: null,
        seven_day: { used_percentage: 8, resets_at: nowSec + 86400 },
      }),
    );
    const s = buildLimits(store, [d], new Date(nowSec * 1000)).snapshot!;
    expect(s.fiveHour).toBeNull(); // edge's 5h resets exactly now
    expect(s.fiveHourReported).toBe(true); // ...which is expired, not unreported
    expect(s.sevenDay!.usedPercentage).toBe(8); // ...so only `live` ships
    expect(s.host).toBe("live");
    rmSync(d, { recursive: true, force: true });
  });

  test("a five_hour long past its window still counts as reported", () => {
    const d = mkdtempSync(join(tmpdir(), "cu-limits-"));
    const store = new SqliteStore(join(d, "usage.db"));
    const nowSec = 1_800_000_000;
    writeFileSync(
      join(d, "idle.json"),
      JSON.stringify({
        ts: nowSec - 60,
        host: "idle",
        model_id: "m",
        model_display: "M",
        five_hour: { used_percentage: 40, resets_at: nowSec - 7200 },
        seven_day: { used_percentage: 50, resets_at: nowSec + 86400 },
      }),
    );
    const s = buildLimits(store, [d], new Date(nowSec * 1000)).snapshot!;
    expect(s.fiveHour).toBeNull();
    expect(s.fiveHourReported).toBe(true);
    store.close();
    rmSync(d, { recursive: true, force: true });
  });
});

// `/metrics` and the card part company on one point, deliberately.
describe("/metrics emits nothing rather than a bare stale sample", () => {
  test("an all-dead pool produces no rate-limit gauges at all", async () => {
    const d = mkdtempSync(join(tmpdir(), "claude-usage-nogauge-"));
    writeFileSync(
      join(d, "fossil.json"),
      JSON.stringify({
        ts: nowSec - 3 * 3600,
        host: "mini",
        five_hour: { used_percentage: 80, resets_at: nowSec - 3 * 3600 },
        seven_day: { used_percentage: 90, resets_at: nowSec - 2 * 3600 },
      }),
    );
    const r = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: d,
    });
    const text = await (await fetch(`http://127.0.0.1:${r.port}/metrics`)).text();
    // A `stale` sample with no gauge beside it is a false alert that fires for
    // as long as the fossil sits on disk. The CARD still prints its "as of … ·
    // mini, stale" line over two blank cards — see the sibling test — and that
    // difference is the point of `whenNothingShipped`.
    expect(text).not.toMatch(/^claudeusage_ratelimit_stale/m);
    expect(text).not.toMatch(/^claudeusage_ratelimit_used_ratio/m);
    expect(buildLimits(store, [d], new Date(nowSec * 1000)).snapshot!.stale).toBe(true);
    r.stop();
    rmSync(d, { recursive: true, force: true });
  });

  test("a window resetting exactly now emits no gauge and no stale flag", async () => {
    const d = mkdtempSync(join(tmpdir(), "claude-usage-edgegauge-"));
    // Its 5-hour window reaches its reset exactly now, so no gauge comes from
    // it — and a two-hour-old capture must not flag stale on the strength of a
    // window nobody rendered.
    writeFileSync(
      join(d, "edge.json"),
      JSON.stringify({
        ts: nowSec - 7200,
        host: "edge",
        five_hour: { used_percentage: 9, resets_at: nowSec },
        seven_day: null,
      }),
    );
    writeFileSync(
      join(d, "live.json"),
      JSON.stringify({
        ts: nowSec - 30,
        host: "live",
        five_hour: null,
        seven_day: { used_percentage: 8, resets_at: nowSec + 86400 },
      }),
    );
    const r = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: d,
    });
    const text = await (await fetch(`http://127.0.0.1:${r.port}/metrics`)).text();
    expect(text).not.toMatch(/^claudeusage_ratelimit_used_ratio\{window="five_hour"\}/m);
    expect(text).toMatch(/^claudeusage_ratelimit_stale 0$/m);
    r.stop();
    rmSync(d, { recursive: true, force: true });
  });
});

describe("POST /api/limits/reset (declared mid-window counter reset)", () => {
  // The window the shared harness snapshot describes: resets_at = now + 1d,
  // so the derived start is six days ago. The gauge record below holds the
  // 2026-09-04 shape inside it — one run from the start up to 58%, then a run
  // opened by a drop to 1% an hour ago, based at the last pre-drop capture.
  const resetsAtSec = nowSec + 86400;
  const windowStartSec = resetsAtSec - SEVEN_DAY_SECONDS;
  const basisSec = nowSec - 3600;
  const iso = (sec: number) => new Date(sec * 1000).toISOString();
  const record = {
    weeks: [
      {
        windowStart: iso(windowStartSec),
        resetsAt: iso(resetsAtSec),
        spendBasis: iso(windowStartSec),
        points: [
          { at: iso(windowStartSec + 7200), pct: 1, spentUSD: 0.01 },
          { at: iso(basisSec), pct: 58, spentUSD: 0.04 },
        ],
      },
      {
        windowStart: iso(windowStartSec),
        resetsAt: iso(resetsAtSec),
        spendBasis: iso(basisSec),
        points: [{ at: iso(basisSec + 600), pct: 1, spentUSD: 0.001 }],
      },
    ],
  };

  async function serverWithRecord(opts: {
    resetPath?: string;
    record?: unknown;
    fableResetPath?: string;
    calibrationPath?: string;
    store?: SqliteStore;
  }) {
    const d = mkdtempSync(join(tmpdir(), "claude-usage-reset-"));
    const gaugePath = join(d, "weekly-gauge.json");
    writeFileSync(gaugePath, JSON.stringify(opts.record ?? record));
    // The production pair (2026-09-05): a live host whose five-hour window
    // opened after the drop and reads the post-reset 10%, beside an idle host
    // re-rendering the pre-reset 48% with no five_hour. Until the reset is
    // declared the 48% wins on advancement — that is the bug.
    const snapDir = join(d, "ratelimits");
    mkdirSync(snapDir);
    writeFileSync(
      join(snapDir, "live.json"),
      JSON.stringify({
        ts: nowSec - 60,
        host: "mini",
        five_hour: { used_percentage: 34, resets_at: nowSec + 5 * 3600 },
        seven_day: { used_percentage: 10, resets_at: resetsAtSec },
      }),
    );
    writeFileSync(
      join(snapDir, "idle.json"),
      JSON.stringify({
        ts: nowSec - 30,
        host: "macpro",
        seven_day: { used_percentage: 48, resets_at: resetsAtSec },
      }),
    );
    const r = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: snapDir,
      fableWeeklyBudgetUSD: 0.1,
      weeklyGaugePath: gaugePath,
      ...(opts.resetPath ? { weeklyResetPath: opts.resetPath } : {}),
      ...(opts.fableResetPath ? { fableResetPath: opts.fableResetPath } : {}),
      ...(opts.calibrationPath ? { calibrationPath: opts.calibrationPath } : {}),
      ...(opts.store ? { store: opts.store } : {}),
    });
    return { d, r, b: `http://127.0.0.1:${r.port}` };
  }

  test("GET suggests the recorded drop; POST declares it and every weekly figure follows", async () => {
    const resetPath = join(mkdtempSync(join(tmpdir(), "claude-usage-reset-file-")), "weekly-reset.json");
    const { d, r, b } = await serverWithRecord({ resetPath });
    try {
      let body = await (await fetch(b + "/api/limits")).json();
      expect(body.weeklyReset).toEqual({
        declared: null,
        suggested: { at: iso(basisSec), seenAt: iso(basisSec + 600), fromPct: 58, toPct: 1 },
        fableDeclared: null,
      });
      expect(body.fable.windowStartOverridden).toBe(false);
      expect(body.snapshot.sevenDay.windowStartSec).toBe(windowStartSec);
      expect(body.snapshot.sevenDay.usedPercentage).toBe(48);
      // The five-hour window still comes from the live host: "mini + macpro".
      expect(body.snapshot.host).toContain("macpro");

      const post = await fetch(b + "/api/limits/reset", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(post.status).toBe(200);
      body = await post.json();
      expect(body.weeklyReset.suggested).toBeNull();
      expect(body.weeklyReset.declared.at).toBe(iso(basisSec));
      // The declared instant IS the window start now, on both cards' windows.
      expect(body.fable.windowStart).toBe(iso(basisSec));
      expect(body.fable.windowStartOverridden).toBe(true);
      expect(body.snapshot.sevenDay.windowStartSec).toBe(basisSec);
      // ...and the card reads the live host's post-reset percentage, not the
      // idle host's pre-reset one (`bestSnapshotFor` step 3b).
      expect(body.snapshot.sevenDay.usedPercentage).toBe(10);
      expect(body.snapshot.host).toBe("mini");
      // ...and it is on disk, so a restart and the tick see the same window.
      expect(JSON.parse(readFileSync(resetPath, "utf8")).resets[0].at).toBe(iso(basisSec));
      const again = await (await fetch(b + "/api/limits")).json();
      expect(again.fable.windowStart).toBe(iso(basisSec));

      // Declared once, the record has nothing new to suggest: an empty body
      // has no instant to declare.
      const repeat = await fetch(b + "/api/limits/reset", { method: "POST", body: "{}" });
      expect(repeat.status).toBe(409);
      // An explicit instant is validated against the window and the clock.
      const future = await fetch(b + "/api/limits/reset", {
        method: "POST",
        body: JSON.stringify({ at: iso(nowSec + 3600) }),
      });
      expect(future.status).toBe(400);
      const before = await fetch(b + "/api/limits/reset", {
        method: "POST",
        body: JSON.stringify({ at: iso(windowStartSec - 60) }),
      });
      expect(before.status).toBe(409);
      const junk = await fetch(b + "/api/limits/reset", {
        method: "POST",
        body: JSON.stringify({ at: "yesterday-ish" }),
      });
      expect(junk.status).toBe(400);
      // A bare ISO string with no zone parses as LOCAL time and would move the
      // window by the host's offset with a 200; it is refused instead.
      const local = await fetch(b + "/api/limits/reset", {
        method: "POST",
        body: JSON.stringify({ at: iso(basisSec).replace(/Z$/, "") }),
      });
      expect(local.status).toBe(400);
      // A correction — an EARLIER instant, declared later — binds: the newest
      // declaration wins, not the latest instant.
      const earlier = await fetch(b + "/api/limits/reset", {
        method: "POST",
        body: JSON.stringify({ at: iso(basisSec - 1800) }),
      });
      expect(earlier.status).toBe(200);
      expect((await earlier.json()).fable.windowStart).toBe(iso(basisSec - 1800));
    } finally {
      r.stop();
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("a Fable-only reset narrows the Fable gauge alone and retires the suggestion", async () => {
    // 2026-11-16: Anthropic restarted the Fable meter alone; the all-models
    // counter fell by Fable's share. Fable spend $0.05 before the reset and
    // $0.05 after, against a $0.10 budget: 100% before, 50% after.
    const d0 = mkdtempSync(join(tmpdir(), "claude-usage-fable-reset-"));
    const own = new SqliteStore(join(d0, "f.db"), { host: "test" });
    own.upsert(row("claude-fable-5", "pre", 1000, iso(basisSec - 1800)));
    own.upsert(row("claude-fable-5", "post", 1000, iso(nowSec - 60)));
    own.upsert(row("claude-opus-4-8", "opus", 1000, iso(nowSec - 60)));
    const resetPath = join(d0, "weekly-reset.json");
    const fableResetPath = join(d0, "fable-reset.json");
    const calibrationPath = join(d0, "cal.json");
    const { d, r, b } = await serverWithRecord({ resetPath, fableResetPath, calibrationPath, store: own });
    const post = (body: unknown) =>
      fetch(b + "/api/limits/reset", { method: "POST", body: JSON.stringify(body) });
    try {
      let body = await (await fetch(b + "/api/limits")).json();
      expect(body.fable.fableReset).toBe(false);
      expect(body.fable.estimate.estimatedUsedPercentage).toBeCloseTo(100, 6);

      expect((await post({ at: iso(basisSec), scope: "bogus" })).status).toBe(400);
      // At or before the weekly start it would narrow nothing.
      expect((await post({ at: iso(windowStartSec), scope: "fable" })).status).toBe(409);

      const res = await post({ at: iso(basisSec), scope: "fable" });
      expect(res.status).toBe(200);
      body = await res.json();
      expect(body.fable.windowStart).toBe(iso(basisSec));
      expect(body.fable.fableReset).toBe(true);
      expect(body.fable.fableCostUSD).toBeCloseTo(0.05, 9);
      expect(body.fable.estimate.estimatedUsedPercentage).toBeCloseTo(50, 6);
      // The share narrows with it: $0.05 Fable of $0.075 since the reset.
      expect(body.fable.costShare).toBeCloseTo(0.05 / 0.075, 9);
      // The pace spans the narrowed window (~1 h), not the weekly one (~6 d).
      // A range: `nowSec` is fixed at file load and a full suite runs minutes.
      const elapsed = body.fable.estimate.pace.elapsedSeconds;
      expect(elapsed).toBeGreaterThanOrEqual(nowSec - basisSec);
      expect(elapsed).toBeLessThan(nowSec - basisSec + 1800);
      // Every all-models figure is untouched…
      expect(body.snapshot.sevenDay.windowStartSec).toBe(windowStartSec);
      expect(body.fable.windowStartOverridden).toBe(false);
      expect(body.weeklyReset.declared).toBeNull();
      expect(existsSync(resetPath)).toBe(false);
      // …and the drop it explains is no longer offered as a weekly reset.
      expect(body.weeklyReset.suggested).toBeNull();
      expect(body.weeklyReset.fableDeclared.at).toBe(iso(basisSec));
      expect(JSON.parse(readFileSync(fableResetPath, "utf8")).resets[0].at).toBe(iso(basisSec));

      // A Desktop reading now is measured from, and keyed by, the Fable start.
      const cal = await fetch(b + "/api/limits/calibrate", {
        method: "POST",
        body: JSON.stringify({ pct: 50 }),
      });
      expect(cal.status).toBe(200);
      const week = loadCalibrationHistory(calibrationPath).weeks.at(-1)!;
      expect(week.windowStart).toBe(iso(basisSec));
      expect(week.points[0]!.spentUSD).toBeCloseTo(0.05, 9);
    } finally {
      r.stop();
      own.close();
      rmSync(d, { recursive: true, force: true });
      rmSync(d0, { recursive: true, force: true });
    }
  });

  test("the all-models estimate drops pre-reset Fable spend only once the drop is explained", async () => {
    // Confirmation is the route's: a Fable reset declared at or after the
    // recorded drop's basis explains it. One declared BEFORE the basis does
    // not, so the all-models counter is not known to have lost anything.
    const d0 = mkdtempSync(join(tmpdir(), "claude-usage-fable-confirm-"));
    const own = new SqliteStore(join(d0, "f.db"), { host: "test" });
    own.upsert(row("claude-fable-5", "early", 1000, iso(basisSec - 5400)));
    own.upsert(row("claude-fable-5", "pre", 1000, iso(basisSec - 1800)));
    own.upsert(row("claude-fable-5", "post", 1000, iso(nowSec - 60)));
    own.upsert(row("claude-opus-4-8", "opus", 1000, iso(nowSec - 60)));
    const fableResetPath = join(d0, "fable-reset.json");
    const { d, r, b } = await serverWithRecord({ fableResetPath, store: own });
    const declare = (sec: number) =>
      fetch(b + "/api/limits/reset", { method: "POST", body: JSON.stringify({ at: iso(sec), scope: "fable" }) });
    const total = own.usageSince(iso(windowStartSec));
    const f = 48 / 100; // the idle host's pre-drop reading wins until a weekly reset is declared
    try {
      let body = await (await fetch(b + "/api/limits")).json();
      expect(body.snapshot.sevenDay.usedPercentage).toBe(48);
      expect(body.snapshot.sevenDay.estimate.costBudgetUSD).toBeCloseTo(total.costUSD / f, 9);

      // Before the drop's basis: the Fable gauge narrows, the estimate does not.
      expect((await declare(basisSec - 3600)).status).toBe(200);
      body = await (await fetch(b + "/api/limits")).json();
      expect(body.fable.fableReset).toBe(true);
      expect(body.weeklyReset.suggested.at).toBe(iso(basisSec));
      expect(body.snapshot.sevenDay.estimate.costBudgetUSD).toBeCloseTo(total.costUSD / f, 9);

      // At the basis (the card's one-click default): the drop is explained.
      expect((await declare(basisSec)).status).toBe(200);
      body = await (await fetch(b + "/api/limits")).json();
      expect(body.weeklyReset.suggested).toBeNull();
      // ...but the card still shows the idle host's 48%, a reading from before
      // the drop that still counts Fable's pre-reset spend: discounting it
      // again would count that spend out twice.
      expect(body.snapshot.sevenDay.usedPercentage).toBe(48);
      expect(body.snapshot.sevenDay.estimate.costBudgetUSD).toBeCloseTo(total.costUSD / f, 9);

      // Once the idle host's file is gone the live host's post-drop 10% shows
      // (its five-hour window opened after the reset), and the estimate drops
      // the discarded spend.
      rmSync(join(d, "ratelimits", "idle.json"));
      body = await (await fetch(b + "/api/limits")).json();
      expect(body.snapshot.sevenDay.usedPercentage).toBe(10);
      const discarded = own.usageBetween(iso(windowStartSec), iso(basisSec), "claude-fable%");
      expect(discarded.totalTokens).toBe(2000);
      const est = body.snapshot.sevenDay.estimate;
      expect(est.costBudgetUSD).toBeCloseTo((total.costUSD - discarded.costUSD) / 0.1, 9);
      expect(est.tokenBudget).toBe(Math.round((total.totalTokens - discarded.totalTokens) / 0.1));
    } finally {
      r.stop();
      own.close();
      rmSync(d, { recursive: true, force: true });
      rmSync(d0, { recursive: true, force: true });
    }
  });

  test("a Fable reset an all-models reset already covers is refused, not a silent no-op", async () => {
    const d0 = mkdtempSync(join(tmpdir(), "claude-usage-fable-covered-"));
    const resetPath = join(d0, "weekly-reset.json");
    const fableResetPath = join(d0, "fable-reset.json");
    writeFileSync(
      resetPath,
      JSON.stringify({ resets: [{ at: iso(basisSec), declaredAt: iso(basisSec + 900), resetsAt: null }] }),
    );
    const { d, r, b } = await serverWithRecord({ resetPath, fableResetPath });
    try {
      // Inside the derived window, but before the declared weekly start…
      const res = await fetch(b + "/api/limits/reset", {
        method: "POST",
        body: JSON.stringify({ at: iso(basisSec - 1800), scope: "fable" }),
      });
      expect(res.status).toBe(409);
      // …or exactly AT it: still narrows nothing.
      const same = await fetch(b + "/api/limits/reset", {
        method: "POST",
        body: JSON.stringify({ at: iso(basisSec), scope: "fable" }),
      });
      expect(same.status).toBe(409);
      expect(existsSync(fableResetPath)).toBe(false);
    } finally {
      r.stop();
      rmSync(d, { recursive: true, force: true });
      rmSync(d0, { recursive: true, force: true });
    }
  });

  test("a Fable reset from a PAST window lapses, and no path means no Fable scope", async () => {
    const d0 = mkdtempSync(join(tmpdir(), "claude-usage-fable-stale-"));
    const fableResetPath = join(d0, "fable-reset.json");
    const old = iso(windowStartSec - 3 * 86400);
    writeFileSync(fableResetPath, JSON.stringify({ resets: [{ at: old, declaredAt: old, resetsAt: null }] }));
    const { d, r, b } = await serverWithRecord({ fableResetPath });
    const bare = await serverWithRecord({});
    try {
      const body = await (await fetch(b + "/api/limits")).json();
      expect(body.fable.fableReset).toBe(false);
      expect(body.fable.windowStart).toBe(iso(windowStartSec));
      expect(body.weeklyReset.fableDeclared).toBeNull();
      expect(body.weeklyReset.suggested.at).toBe(iso(basisSec));
      const refused = await fetch(bare.b + "/api/limits/reset", {
        method: "POST",
        body: JSON.stringify({ at: iso(basisSec), scope: "fable" }),
      });
      expect(refused.status).toBe(400);
    } finally {
      r.stop();
      bare.r.stop();
      rmSync(d, { recursive: true, force: true });
      rmSync(bare.d, { recursive: true, force: true });
      rmSync(d0, { recursive: true, force: true });
    }
  });

  test("a declaration from a PAST window is history, not this window's clamp", async () => {
    const d0 = mkdtempSync(join(tmpdir(), "claude-usage-reset-stale-"));
    const resetPath = join(d0, "weekly-reset.json");
    writeFileSync(
      resetPath,
      JSON.stringify({
        resets: [{ at: iso(windowStartSec - 3 * 86400), declaredAt: iso(windowStartSec - 3 * 86400), resetsAt: null }],
      }),
    );
    const { d, r, b } = await serverWithRecord({ resetPath });
    try {
      const body = await (await fetch(b + "/api/limits")).json();
      expect(body.weeklyReset.declared).toBeNull();
      expect(body.fable.windowStartOverridden).toBe(false);
      expect(body.snapshot.sevenDay.windowStartSec).toBe(windowStartSec);
      // ...and the drop the record holds is still on offer.
      expect(body.weeklyReset.suggested.at).toBe(iso(basisSec));
    } finally {
      r.stop();
      rmSync(d, { recursive: true, force: true });
      rmSync(d0, { recursive: true, force: true });
    }
  });

  test("a recorded drop whose instant has no zone is refused, not read as local time", async () => {
    const d = mkdtempSync(join(tmpdir(), "claude-usage-reset-nozone-"));
    const gaugePath = join(d, "weekly-gauge.json");
    const zoneless = {
      weeks: record.weeks.map((w) => ({
        ...w,
        spendBasis: w.spendBasis.replace(/Z$/, ""),
        points: w.points.map((p) => ({ ...p, at: p.at.replace(/Z$/, "") })),
      })),
    };
    rmSync(d, { recursive: true, force: true });
    const resetPath = join(mkdtempSync(join(tmpdir(), "claude-usage-reset-nozone-file-")), "weekly-reset.json");
    // The same live/idle snapshot pair as the siblings, so the check is made
    // on the production shape and not on the no-snapshot trailing window.
    const { d: d2, r, b } = await serverWithRecord({ resetPath, record: zoneless });
    try {
      const post = await fetch(b + "/api/limits/reset", { method: "POST", body: "{}" });
      expect(post.status).toBe(409);
      expect((await post.json()).error).toContain("no zone");
      expect(existsSync(resetPath)).toBe(false);
    } finally {
      r.stop();
      rmSync(d2, { recursive: true, force: true });
    }
  });

  test("with no weekly snapshot there is no window to suggest a reset in", async () => {
    const d = mkdtempSync(join(tmpdir(), "claude-usage-reset-nosnap-"));
    const gaugePath = join(d, "weekly-gauge.json");
    // The record's window is keyed where a TRAILING seven days would land, so
    // the window-key match alone would find the drop-run; only the "no
    // snapshot, no window" gate keeps it off the payload.
    const trailing = iso(nowSec - SEVEN_DAY_SECONDS);
    const rekeyed = {
      weeks: record.weeks.map((w) => ({
        ...w,
        windowStart: trailing,
        spendBasis: w.spendBasis === iso(windowStartSec) ? trailing : w.spendBasis,
      })),
    };
    writeFileSync(gaugePath, JSON.stringify(rekeyed));
    const r = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(d, "no-such-dir"),
      weeklyGaugePath: gaugePath,
      weeklyResetPath: join(d, "weekly-reset.json"),
    });
    try {
      const body = await (await fetch(`http://127.0.0.1:${r.port}/api/limits`)).json();
      expect(body.weeklyReset).toEqual({ declared: null, suggested: null, fableDeclared: null });
    } finally {
      r.stop();
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("without a reset path the route refuses and GET carries no suggestion", async () => {
    const { d, r, b } = await serverWithRecord({});
    try {
      const body = await (await fetch(b + "/api/limits")).json();
      // The drop is still detectable from the record; only the declaration
      // has nowhere to live.
      expect(body.weeklyReset.suggested.at).toBe(iso(basisSec));
      const post = await fetch(b + "/api/limits/reset", { method: "POST", body: "{}" });
      expect(post.status).toBe(400);
    } finally {
      r.stop();
      rmSync(d, { recursive: true, force: true });
    }
  });
});
