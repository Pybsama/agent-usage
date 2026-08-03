import { expect, test, describe, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store";
import { startServer, type RunningServer } from "../src/server";
import type { UsageRow } from "../src/parse";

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
    const r = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(dir, "ratelimits"),
      fableWeeklyBudgetUSD: 0.1, // config seed: $0.05 spend => 50%
      calibrationPath: calPath,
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
    ({ fable } = await post.json());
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
