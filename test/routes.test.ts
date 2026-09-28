// The bucket ladder, which until now was untested at every layer: an unexported
// function whose rungs nothing asserted, feeding TWO charts that must share a
// grid (`/api/recent-series` and `/api/concurrency`). Moving the ≤7d rung from
// 3h to 1h — a one-token change — was invisible to the whole suite.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seriesBucketMinutes } from "../src/routes";
import { LivePlanIndex } from "../src/planlive";
import {
  filterPlansSince,
  PlanRollupIndex,
  PLANS_MAX_DAYS,
  type PlansPayload,
} from "../src/planrollup";
import { startServer, type RunningServer } from "../src/server";
import { SqliteStore } from "../src/store";
import {
  ANCIENT_SLUG,
  EXEC,
  LINKED_REPO,
  NOSTEP,
  OVERSTEP,
  READER,
  SLATED_SLUG,
  SLATELESS,
  SLATELESS_SLUG,
  STALEROUND,
  STALEROUND_SLUG,
  UNLINKED_REPO,
  seedAncientLeg,
  seedPlanMerges,
  seedPlanStore,
  writeAncientPlanFile,
  writePlanDir,
  WINDOW_SINCE,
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

  test("no `planDir` turns the live surface off rather than half on", async () => {
    const s = await liveSession(EXEC, unconfiguredBase);
    expect(s).toBeDefined();
    // The KEY is present and null — a client that reads `s.plan` gets the same
    // answer it gets for an unattributed session, so the renderer needs no
    // second branch for an unconfigured host.
    expect(s!.plan).toBeNull();
    expect("plan" in s!).toBe(true);
  });
});

// `GET /api/plans`, END TO END: the same discipline as the live-strip block
// above — a real store, real plan files, a real server, and the JSON a client
// actually receives. What this can get wrong is the WIRING (a rollup never
// warmed on the tick, a window silently defaulted to a fortnight, a PR link
// guessed), and none of that is visible to a test of the pure builder.
describe("GET /api/plans: the rollup route", () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-usage-plans-route-"));
  let store: SqliteStore;
  let running: RunningServer;
  let unconfigured: RunningServer;
  let base = "";
  let planDir = "";

  beforeAll(async () => {
    store = new SqliteStore(join(dir, "usage.db"), { host: "mini" });
    seedPlanStore(store);
    seedPlanMerges(store);
    seedAncientLeg(store);
    planDir = writePlanDir(dir);
    writeAncientPlanFile(planDir);
    running = await startServer({
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      // The tick still runs ONCE, synchronously, before the first request — the
      // property the whole memo rests on, exercised rather than worked around.
      intervalMinutes: 0,
      planDir,
      muninnUrl: "http://muninn.test:3010",
      repoUrls: { [LINKED_REPO]: "RuneLind/claude-usage" },
    });
    base = `http://127.0.0.1:${running.port}`;
    unconfigured = await startServer({
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      intervalMinutes: 0,
    });
  });

  afterAll(() => {
    running.stop();
    unconfigured.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const plans = async (query = "", from = base): Promise<PlansPayload> =>
    (await (await fetch(`${from}/api/plans${query}`)).json()) as PlansPayload;

  test("the route serves the warm rollup: one row per plan file, links and all", async () => {
    const p = await plans();
    expect(p.configured).toBe(true);
    expect(p.refreshedAt).not.toBeNull();
    expect(p.plans.length).toBe(7);
    const row = p.plans.find((r) => r.slug === SLATED_SLUG)!;
    expect(row.merges).toBe(2);
    expect(row.prs.find((pr) => pr.repo === LINKED_REPO)!.url).toBe(
      "https://github.com/RuneLind/claude-usage/pull/41",
    );
    // No `repoUrls` entry → an unlinked number. Never a guessed coordinate.
    expect(row.prs.find((pr) => pr.repo === UNLINKED_REPO)!.url).toBeNull();
    expect(p.unlinkedRepos).toEqual([UNLINKED_REPO]);
  });

  test("NO `?since` MEANS THE FULL CORPUS — not `parsePipelineSince`'s 14 days", async () => {
    // THE TRAP THIS PIN EXISTS FOR. `parsePipelineSince(undefined, now)` returns
    // now − 14 days, so calling it unconditionally would give this route the
    // pipeline page's fortnight silently: no error, no caveat, just every plan
    // older than two weeks missing from a page about plans. The ancient plan's
    // only leg ran on 2025-11-22 (`ANCIENT_AT`) and it is here.
    const p = await plans();
    expect(p.since).toBeNull();
    expect(p.plans.map((r) => r.slug)).toContain(ANCIENT_SLUG);
    expect(p.maxDays).toBe(PLANS_MAX_DAYS);
    // ...and it is exactly what a 14-day window WOULD have dropped, so the two
    // answers are distinguishable rather than accidentally equal.
    const fortnight = await plans(
      `?since=${new Date(Date.now() - 14 * 86_400_000).toISOString()}`,
    );
    expect(fortnight.plans.map((r) => r.slug)).not.toContain(ANCIENT_SLUG);
  });

  test("`?since` composes with the memo: the same answer as a cold build", async () => {
    // The memo is a FULL-CORPUS rollup and `?since` is a filter over it, so the
    // windowed response must equal what a from-scratch build of the same store
    // filtered to the same instant produces. Built here through the tick's own
    // path (`LivePlanIndex.refresh` → `corpus()` → `PlanRollupIndex.refresh`).
    // FIXED, not now-relative: the fixture's legs carry fixed dates, and a
    // window that holds none of them compares an empty list to an empty list.
    const since = WINDOW_SINCE;
    const warm = await plans(`?since=${encodeURIComponent(since)}`);
    const index = new LivePlanIndex({ planDir, muninnUrl: "http://muninn.test:3010" });
    const cold = new PlanRollupIndex({
      muninnUrl: "http://muninn.test:3010",
      repoUrls: { [LINKED_REPO]: "RuneLind/claude-usage" },
    });
    index.refresh(store);
    cold.refresh(store, index.corpus());
    const expected = filterPlansSince(cold.payload(), since);
    expect(warm.plans).toEqual(expected.plans);
    expect(warm.totals).toEqual(expected.totals);
    expect(warm.since).toBe(since);
    expect(warm.plans.map((r) => r.slug)).not.toContain(ANCIENT_SLUG);
    expect(warm.plans.map((r) => r.slug)).toContain(SLATED_SLUG);
    // ...and two warm requests are the same answer, which is what makes the
    // filter a filter rather than a rebuild.
    expect((await plans(`?since=${encodeURIComponent(since)}`)).plans).toEqual(warm.plans);
  });

  test("an unparseable `?since` is a 400, and a prehistoric one is clamped", async () => {
    const bad = await fetch(`${base}/api/plans?since=2026-99-99`);
    expect(bad.status).toBe(400);
    const wide = await plans("?since=1970-01-01");
    // Clamped to now − `maxDays`, and compared with a tolerance rather than
    // `>=`: the route takes its own `Date.now()` and this line takes another one
    // milliseconds later, so an exact comparison is a clock race that fails
    // whenever the two land on different milliseconds.
    const floorMs = Date.now() - PLANS_MAX_DAYS * 86_400_000;
    expect(Math.abs(Date.parse(wide.since!) - floorMs)).toBeLessThan(10_000);
  });

  test("the LARGEST representable `?since` returns nothing — it is not read as ancient", async () => {
    // The clamp compared ISO STRINGS, and the expanded-year form (`+275760-…`)
    // begins with a `+`, which sorts below every digit — so the largest instant
    // there is looked older than the floor, was clamped to it, and the narrowest
    // possible window answered with the ENTIRE corpus. Compared as instants it
    // is what it says it is: a window starting after everything.
    const p = await plans("?since=%2B275760-09-13");
    expect(Date.parse(p.since!)).toBeGreaterThan(Date.now());
    expect(p.plans).toEqual([]);
    expect(p.totals.plans).toBe(0);
  });

  test("the served JSON carries no percentage", async () => {
    // Same invariant as `planrollup.test.ts`, asserted on the WIRE: the guard
    // has to hold for what a client parses, not only for what a builder returns.
    const raw = await (await fetch(`${base}/api/plans`)).text();
    const offenders: string[] = [];
    const walk = (value: unknown, path: string): void => {
      if (Array.isArray(value)) return value.forEach((v, i) => walk(v, `${path}[${i}]`));
      if (value && typeof value === "object") {
        for (const [k, v] of Object.entries(value)) {
          if (/percent|pct|ratio|share|coverage/i.test(k)) offenders.push(`${path}.${k}`);
          walk(v, `${path}.${k}`);
        }
      }
    };
    walk(JSON.parse(raw), "$");
    expect(offenders).toEqual([]);
  });

  test("no `planDir` answers 200 with `configured: false`, not an error", async () => {
    // Absence is the per-host off switch (macpro has no mimir checkout), so the
    // page renders an explanation rather than a failed fetch.
    const p = await plans("", `http://127.0.0.1:${unconfigured.port}`);
    expect(p.configured).toBe(false);
    expect(p.plans).toEqual([]);
    expect(p.refreshedAt).toBeNull();
  });
});
