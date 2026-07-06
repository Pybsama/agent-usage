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

describe("GET /api/limits without a Fable calibration", () => {
  test("estimate is null when no budget is configured", async () => {
    const r = await startServer({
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
