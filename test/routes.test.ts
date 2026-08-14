// The bucket ladder, which until now was untested at every layer: an unexported
// function whose rungs nothing asserted, feeding TWO charts that must share a
// grid (`/api/recent-series` and `/api/concurrency`). Moving the ≤7d rung from
// 3h to 1h — a one-token change — was invisible to the whole suite.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seriesBucketMinutes } from "../src/routes";
import { startServer, type RunningServer } from "../src/server";
import { SqliteStore } from "../src/store";
import {
  EXEC,
  NOSTEP,
  OVERSTEP,
  READER,
  SLATED_SLUG,
  SLATELESS,
  SLATELESS_SLUG,
  STALEROUND,
  STALEROUND_SLUG,
  seedPlanStore,
  writePlanDir,
} from "./plan-fixture";

describe("seriesBucketMinutes: the shared bucket ladder", () => {
  test("each rung, at its own boundary", () => {
    expect(seriesBucketMinutes(60)).toBe(2); // ≤1h
    expect(seriesBucketMinutes(180)).toBe(5); // ≤3h
    expect(seriesBucketMinutes(360)).toBe(10); // ≤6h
    expect(seriesBucketMinutes(720)).toBe(15); // ≤12h
    expect(seriesBucketMinutes(1440)).toBe(30); // ≤24h
    expect(seriesBucketMinutes(10080)).toBe(60); // ≤7d — hourly since PR 1
    expect(seriesBucketMinutes(259_200)).toBe(1440); // ≤6m
    expect(seriesBucketMinutes(525_600)).toBe(10080); // 1y
  });

  test("the ≤7d rung is hourly across its whole span, and its neighbours hold", () => {
    // Either side of the 24h boundary the rung opens on…
    expect(seriesBucketMinutes(1441)).toBe(60);
    expect(seriesBucketMinutes(4320)).toBe(60); // a 3-day window
    expect(seriesBucketMinutes(10079)).toBe(60);
    // …and either side of the 7-day boundary it closes on.
    expect(seriesBucketMinutes(10081)).toBe(1440);
  });

  // The 169 columns this rung produces are pinned where they are PRODUCED —
  // against the real store in `store.test.ts` and against both routes in
  // `server.test.ts`. Restating them here as arithmetic on the rung would assert
  // that 10080/60 + 1 is 169, which is true of the constants and not of the grid.
});

// `/api/live`'s `plan` field, END TO END: a real store, a real mimir-shaped plan
// directory, a real server, and the payload the browser actually receives.
//
// It is here rather than in a unit test of the join because the join is already
// unit-tested (`test/plans.test.ts`) and that is not what this can get wrong.
// What it can get wrong is the wiring — the warm index never refreshed, the
// field never emitted, the gate consulted on the wrong signal — and none of
// those is visible to a test that hands a `plan` object to a renderer.
describe("GET /api/live: the plan strip", () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-usage-plan-live-"));
  let store: SqliteStore;
  let running: RunningServer;
  let unconfigured: RunningServer;
  let base = "";
  let unconfiguredBase = "";

  beforeAll(async () => {
    store = new SqliteStore(join(dir, "usage.db"), { host: "mini" });
    seedPlanStore(store);
    const planDir = writePlanDir(dir);
    // `intervalMinutes: 0` still runs the tick ONCE, synchronously, before the
    // first request is served — which is exactly the property the warm index
    // rides on in production, so the test exercises it rather than working
    // around it.
    running = await startServer({
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      intervalMinutes: 0,
      planDir,
      muninnUrl: "http://muninn.test:3010",
    });
    base = `http://127.0.0.1:${running.port}`;
    // The same store and the same rows with NO `planDir`: the per-host off
    // switch, which is the state macpro and every test server is in.
    unconfigured = await startServer({
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      intervalMinutes: 0,
    });
    unconfiguredBase = `http://127.0.0.1:${unconfigured.port}`;
  });

  afterAll(() => {
    running.stop();
    unconfigured.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Beat once as `sessionId`, then read that session back off `/api/live`. */
  async function liveSession(
    sessionId: string,
    from = base,
  ): Promise<Record<string, unknown> | undefined> {
    await fetch(`${from}/api/heartbeat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        host: "mini",
        sessionId,
        cwd: "/Users/rune/source/private/claude-usage",
        model: "Opus 5",
        capturedAt: new Date().toISOString(),
      }),
    });
    const payload = (await (await fetch(`${from}/api/live`)).json()) as {
      hosts: { sessions: Record<string, unknown>[] }[];
    };
    return payload.hosts
      .flatMap((h) => h.sessions)
      .find((s) => s.sessionId === sessionId);
  }

  test("a campaign session carries its plan, step, round and legs", async () => {
    const s = await liveSession(EXEC);
    expect(s).toBeDefined();
    expect(s!.plan).toEqual({
      slug: SLATED_SLUG,
      title: "The live strip demo plan",
      // The muninn reader link, built from the configured base and nothing else.
      url: `http://muninn.test:3010/wiki?wiki=mimir&page=${SLATED_SLUG}`,
      // From `Implement PR 2: the live strip` — the latest label with a PR
      // ordinal and no review verb.
      step: 2,
      // From the plan document's own at-a-glance table.
      total: 3,
      // From `Fix round 3 PR 156`, whose PR coordinate is a GitHub number the
      // live rule does not match against a merge, because there is no merge.
      round: 3,
      // The prior session ended a day before this one began: two legs, and the
      // second of them a handover.
      leg: 2,
      legs: 2,
      handovers: 1,
    });
  });

  test("`total` is null for a plan with no slate, and the step still ships", async () => {
    const s = await liveSession(SLATELESS);
    expect(s!.plan).toMatchObject({ slug: SLATELESS_SLUG, step: 1, total: null, leg: 1, legs: 1 });
  });

  test("a step past the slate keeps both numbers — the renderer decides", async () => {
    // The payload does not pre-render: `PR 5` against a slate of 2 is a fact
    // about the corpus (a plan slate is what was foreseen, not a contract),
    // and dropping `total` here would take the same decision in the wrong place.
    const s = await liveSession(OVERSTEP);
    expect(s!.plan).toMatchObject({ step: 5, total: 2 });
  });

  test("labels that never number a PR leave `step` null, not the strip absent", async () => {
    const s = await liveSession(NOSTEP);
    expect(s!.plan).toMatchObject({ step: null, round: 2, leg: 1, legs: 1 });
  });

  test("a round from the PREVIOUS PR does not ride along into this one", async () => {
    // The defect this campaign's own session showed on the live dashboard: `Fix
    // round 2 PR 156` at 09:50, then `Implement PR 2` at 10:20, rendered as
    // `PR 2 · round 2`. The round is scoped to the step now, so PR 2 opens with
    // no round until its own review wave is labelled.
    const s = await liveSession(STALEROUND);
    expect(s!.plan).toMatchObject({ slug: STALEROUND_SLUG, step: 2, total: 3, round: null });
  });

  test("a session that only READ the plan gets no strip", async () => {
    // Both signals name the plan and it read the file five times. It never
    // dispatched an implementation-class subagent, and that is the whole of the
    // difference between an executor and a reader.
    const s = await liveSession(READER);
    expect(s).toBeDefined();
    expect(s!.plan).toBeNull();
  });

  test("no `planDir` turns the surface off rather than half on", async () => {
    const s = await liveSession(EXEC, unconfiguredBase);
    expect(s).toBeDefined();
    // The KEY is present and null — a client that reads `s.plan` gets the same
    // answer it gets for an unattributed session, so the renderer needs no
    // second branch for an unconfigured host.
    expect(s!.plan).toBeNull();
    expect("plan" in s!).toBe(true);
  });
});
