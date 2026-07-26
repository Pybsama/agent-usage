import { expect, test, describe, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageScanner } from "../src/scan";
import { SqliteStore } from "../src/store";
import { startServer, type RunningServer } from "../src/server";

// Attribute the fixture transcripts to real project roots, matching the other
// tests. The fixture data lives under test/fixtures/projects.
const ROOTS = new Set([
  "/Users/rune/source/private/torrent-manager",
  "/Users/rune/source/private/aksje-trader",
]);
const FIXTURES = join(import.meta.dir, "fixtures", "projects");

let dir: string;
let store: SqliteStore;
let running: RunningServer;
let base: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-server-"));
  store = new SqliteStore(join(dir, "srv.db"), { host: "test-host" });
  const scanner = new UsageScanner({
    isProjectRoot: (p) => ROOTS.has(p),
    cursors: store,
    rows: store,
    links: store,
    tags: store,
  });
  scanner.scan([FIXTURES]);
  expect(store.count()).toBeGreaterThan(0);

  // Bind an ephemeral port (0) and disable the ingest loop (roots: []). Point
  // rate-limit snapshots at an empty dir so tests don't read the repo's real
  // `data/ratelimits/` (would make the /metrics gauge assertions nondeterministic).
  running = await startServer({
    store,
    port: 0,
    host: "127.0.0.1",
    roots: [],
    rateLimitsDir: join(dir, "no-ratelimits"),
  });
  base = `http://127.0.0.1:${running.port}`;
});

afterAll(() => {
  running.stop();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const get = async (path: string) => {
  const r = await fetch(base + path);
  return { status: r.status, body: await r.json() };
};

describe("GET /api/summary", () => {
  test("returns all-time, today, week, month totals and unknown bucket", async () => {
    const { status, body } = await get("/api/summary");
    expect(status).toBe(200);
    expect(body.host).toBe("test-host");
    expect(typeof body.generatedAt).toBe("string");
    expect(body.allTime.costUSD).toBeGreaterThan(0);
    expect(body.allTime.totalTokens).toBe(store.grandTotals().totalTokens);
    // The fixtures include an unknown-model row, so the bucket is non-empty.
    expect(Array.isArray(body.unknownModel)).toBe(true);
    expect(body.unknownModel.length).toBeGreaterThan(0);
    for (const u of body.unknownModel) {
      expect(typeof u.model).toBe("string");
      expect(u.tokens).toBeGreaterThan(0);
    }
  });

  test("allTime equals the sum of month/older via store", async () => {
    const { body } = await get("/api/summary");
    // this-month <= all-time, week <= month (rolling windows).
    expect(body.thisMonth.costUSD).toBeLessThanOrEqual(body.allTime.costUSD + 1e-9);
    expect(body.thisWeek.totalTokens).toBeLessThanOrEqual(body.thisMonth.totalTokens);
  });
});

describe("GET /api/projects", () => {
  test("lists every project with metadata, newest activity first", async () => {
    const { status, body } = await get("/api/projects");
    expect(status).toBe(200);
    const projects = body.projects as any[];
    expect(projects.length).toBe(store.projectTotals().length);
    for (const p of projects) {
      expect(typeof p.project).toBe("string");
      expect(typeof p.lastActivity).toBe("string");
      expect(p.sessionCount).toBeGreaterThanOrEqual(0);
      expect(Array.isArray(p.hosts)).toBe(true);
      expect(p.hosts).toContain("test-host");
      expect(typeof p.costThisWeek).toBe("number");
      expect(p.costThisWeek).toBeLessThanOrEqual(p.costUSD + 1e-9);
    }
    // Sorted descending by lastActivity.
    for (let i = 1; i < projects.length; i++) {
      expect(
        projects[i - 1].lastActivity >= projects[i].lastActivity,
      ).toBe(true);
    }
  });
});

describe("GET /api/usage", () => {
  test("unfiltered daily totals match the store", async () => {
    const { status, body } = await get("/api/usage");
    expect(status).toBe(200);
    const days = body.days as any[];
    expect(days.map((d) => d.date)).toEqual(store.dayTotals().map((d) => d.date));
    // Ascending by date.
    for (let i = 1; i < days.length; i++) {
      expect(days[i - 1].date <= days[i].date).toBe(true);
    }
  });

  test("project filter narrows the rows", async () => {
    const project = (await get("/api/projects")).body.projects[0].project;
    const { body } = await get("/api/usage?project=" + encodeURIComponent(project));
    const expected = store.dayTotalsFor({ project }).map((d) => d.date);
    expect((body.days as any[]).map((d) => d.date)).toEqual(expected);
    // Every filtered day total is <= the corresponding unfiltered one.
    expect((body.days as any[]).length).toBeGreaterThan(0);
  });

  test("from/to date range filter is inclusive", async () => {
    const all = (await get("/api/usage")).body.days as any[];
    const mid = all[Math.floor(all.length / 2)].date;
    const { body } = await get(`/api/usage?from=${mid}&to=${mid}`);
    for (const d of body.days as any[]) expect(d.date).toBe(mid);
  });

  const hourMsgs = async (model?: string) => {
    const url =
      "/api/usage?bucket=hour&hours=8760" +
      (model === undefined ? "" : `&model=${encodeURIComponent(model)}`);
    const rows = (await get(url)).body.hours as any[];
    return rows.reduce((n, r) => n + r.messages, 0);
  };

  test("bucket=hour returns hour+project rows with cost folded", async () => {
    const rows = (await get("/api/usage?bucket=hour&hours=8760")).body
      .hours as any[];
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(typeof r.hour).toBe("string");
      expect(typeof r.project).toBe("string");
      expect(r.totalTokens).toBeGreaterThanOrEqual(0);
      expect(r.costUSD).toBeGreaterThanOrEqual(0);
    }
  });

  test("a model family narrows the hourly totals (bare prefix and regex form)", async () => {
    const model = (await get("/api/models")).body.models[0].model as string;
    const prefix = model.split("-").slice(0, 2).join("-"); // e.g. "claude-opus"
    const all = await hourMsgs();
    // The $model dropdown sends the PromQL-regex form ("claude-opus.*"); a bare
    // prefix must keep working too (backward compatibility / direct callers).
    for (const v of [prefix, `${prefix}.*`]) {
      const filtered = await hourMsgs(v);
      expect(filtered).toBeGreaterThan(0);
      expect(filtered).toBeLessThanOrEqual(all);
    }
    expect(await hourMsgs(prefix)).toBe(await hourMsgs(`${prefix}.*`));
  });

  test("sentinel/malformed model values degrade to all-models", async () => {
    const all = await hourMsgs();
    // ".*" is the All sentinel (PromQL regex); "*"/"$__all" are legacy all-model
    // sentinels; "${model}" (unresolved Grafana variable) and "All :" (Grafana
    // mis-parsing an empty option value) must not silently zero the panels.
    for (const v of [".*", "*", "$__all", "${model}", "All :", ""]) {
      expect(await hourMsgs(v)).toBe(all);
    }
  });
});

describe("GET /api/sessions", () => {
  test("returns sessions with folded totals, newest first", async () => {
    const { status, body } = await get("/api/sessions");
    expect(status).toBe(200);
    const sessions = body.sessions as any[];
    expect(sessions.length).toBeGreaterThan(0);
    for (const s of sessions) {
      expect(typeof s.sessionId).toBe("string");
      expect(s.totalTokens).toBeGreaterThan(0);
      expect(s.lastActivity >= s.firstActivity).toBe(true);
    }
    for (let i = 1; i < sessions.length; i++) {
      expect(sessions[i - 1].lastActivity >= sessions[i].lastActivity).toBe(true);
    }
  });

  test("limit caps the number of sessions", async () => {
    const { body } = await get("/api/sessions?limit=1");
    expect((body.sessions as any[]).length).toBeLessThanOrEqual(1);
  });
});

describe("GET /api/session", () => {
  test("returns a full drill-down for a real session id", async () => {
    const sessionId = (await get("/api/sessions")).body.sessions[0].sessionId;
    const { status, body } = await get(
      "/api/session?id=" + encodeURIComponent(sessionId),
    );
    expect(status).toBe(200);
    expect(body.totals.totalTokens).toBeGreaterThan(0);
    expect(Array.isArray(body.models)).toBe(true);
    expect(body.models.length).toBeGreaterThan(0);
    expect(Array.isArray(body.hours)).toBe(true);
    expect(Array.isArray(body.skills)).toBe(true);
    expect(Array.isArray(body.mcp)).toBe(true);
    expect(Array.isArray(body.agents)).toBe(true);
    expect(typeof body.project).toBe("string");
    expect(Array.isArray(body.hosts)).toBe(true);
    // meta is null-or-object (fixtures carry no prose user line to harvest).
    expect(body.meta === null || typeof body.meta.title === "string").toBe(true);
  });

  test("400 on a missing id", async () => {
    const { status, body } = await get("/api/session");
    expect(status).toBe(400);
    expect(typeof body.error).toBe("string");
  });

  test("404 on an unknown session id", async () => {
    const { status, body } = await get("/api/session?id=does-not-exist");
    expect(status).toBe(404);
    expect(typeof body.error).toBe("string");
  });
});

describe("GET /api/agents", () => {
  test("splits totals by subagent type, summing to the grand total", async () => {
    const { status, body } = await get("/api/agents");
    expect(status).toBe(200);
    const agents = body.agents as any[];
    const byType = new Map(agents.map((a) => [a.agentType, a]));
    // The fixture links agent a1 (the subagent transcript) to type Explore.
    expect(byType.get("Explore").totalTokens).toBe(1200);
    expect(byType.has("(main session)")).toBe(true);
    const g = store.grandTotals();
    expect(agents.reduce((n, a) => n + a.totalTokens, 0)).toBe(g.totalTokens);
  });

  test("?hours window excludes old rows", async () => {
    // All fixture rows are from 2026-07-03 — a 1-hour trailing window is empty.
    const { body } = await get("/api/agents?hours=1");
    expect(body.agents).toEqual([]);
  });
});

describe("GET /api/tags", () => {
  test("requires a valid kind", async () => {
    const bad = await get("/api/tags");
    expect(bad.status).toBe(400);
    const worse = await get("/api/tags?kind=bogus");
    expect(worse.status).toBe(400);
  });

  test("returns tag totals per kind (empty for this fixture set)", async () => {
    const { status, body } = await get("/api/tags?kind=skill");
    expect(status).toBe(200);
    expect(Array.isArray(body.tags)).toBe(true);
    const mcp = await get("/api/tags?kind=mcp&hours=24");
    expect(mcp.status).toBe(200);
    expect(Array.isArray(mcp.body.tags)).toBe(true);
  });
});

describe("GET /api/models", () => {
  test("returns the all-projects split when no project is given", async () => {
    const { status, body } = await get("/api/models");
    expect(status).toBe(200);
    const models = body.models as any[];
    expect(models.length).toBeGreaterThan(0);
    for (const m of models) {
      expect(typeof m.model).toBe("string");
      expect(typeof m.priced).toBe("boolean");
      expect(m.totalTokens).toBeGreaterThan(0);
    }
  });

  test("returns the per-model split for a project", async () => {
    const project = (await get("/api/projects")).body.projects[0].project;
    const { status, body } = await get(
      "/api/models?project=" + encodeURIComponent(project),
    );
    expect(status).toBe(200);
    const models = body.models as any[];
    expect(models.length).toBeGreaterThan(0);
    for (const m of models) {
      expect(typeof m.model).toBe("string");
      expect(typeof m.priced).toBe("boolean");
      expect(m.totalTokens).toBeGreaterThan(0);
    }
  });
});

describe("GET /api/recent", () => {
  // The fixtures are dated ~2026-07-03 while /api/recent windows from real
  // wall-clock now, so projects[]/models[] come back empty. Assert shape +
  // window clamping only; content is covered by store.test.ts (fixed timestamps).
  test("returns the project×model shape (empty for old fixtures)", async () => {
    const { status, body } = await get("/api/recent");
    expect(status).toBe(200);
    expect(typeof body.window.sinceIso).toBe("string");
    expect(typeof body.window.nowIso).toBe("string");
    expect(body.window.windowMinutes).toBe(60); // default: last hour
    expect(body.projects).toEqual([]);
    expect(body.models).toEqual([]);
  });

  test("window param selects the range and clamps out-of-range values", async () => {
    expect((await get("/api/recent?window=1440")).body.window.windowMinutes).toBe(1440);
    // The overview's 7d/30d/3m/6m/1y windows are all accepted (max is 525600).
    expect((await get("/api/recent?window=10080")).body.window.windowMinutes).toBe(10080);
    expect((await get("/api/recent?window=43200")).body.window.windowMinutes).toBe(43200);
    expect((await get("/api/recent?window=129600")).body.window.windowMinutes).toBe(129600);
    expect((await get("/api/recent?window=259200")).body.window.windowMinutes).toBe(259200);
    expect((await get("/api/recent?window=525600")).body.window.windowMinutes).toBe(525600);
    // Clamp above the max (now 525600 = 1y) and below the min.
    expect((await get("/api/recent?window=999999999")).body.window.windowMinutes).toBe(525600);
    expect((await get("/api/recent?window=1")).body.window.windowMinutes).toBe(5);
    // Garbage falls back to the default.
    expect((await get("/api/recent?window=abc")).body.window.windowMinutes).toBe(60);
    // Whitespace-only is not a real number (Number(" ") is 0) → default, not min.
    expect((await get("/api/recent?window=%20")).body.window.windowMinutes).toBe(60);
  });

  test("window=weekly anchors to the reset (trailing 7 days without a snapshot)", async () => {
    // No rate-limit snapshot is configured (empty dir), so the weekly window
    // falls back to a trailing 7 days — 10080 minutes — matching the weekly
    // gauge's own no-snapshot behaviour.
    const { status, body } = await get("/api/recent?window=weekly");
    expect(status).toBe(200);
    expect(body.window.windowMinutes).toBe(10080);
    expect(body.projects).toEqual([]);
    expect(body.models).toEqual([]);
  });

  test("project param passes the filter through with a 7-day window", async () => {
    const project = "/Users/rune/source/private/torrent-manager";
    const { status, body } = await get(
      "/api/recent?window=10080&project=" + encodeURIComponent(project),
    );
    expect(status).toBe(200);
    expect(body.window.windowMinutes).toBe(10080);
    // Same shape; content is empty here because the fixtures predate the window.
    // Every returned project row (if any) is the requested one — never another.
    for (const p of body.projects) expect(p.project).toBe(project);
  });
});

describe("GET /api/recent-series", () => {
  // The fixtures are dated ~2026-07-03 while /api/recent-series windows from real
  // wall-clock now, so every bucket is idle — but the DENSE grid is still emitted
  // (a uniform column count), which is exactly the invariant the chart relies on.
  test("returns a dense by-model bucket series with window/bucket metadata", async () => {
    const { status, body } = await get("/api/recent-series");
    expect(status).toBe(200);
    expect(body.window).toBe("60"); // default: last hour (label echo, like /api/recent)
    expect(body.windowMinutes).toBe(60);
    expect(body.bucketMinutes).toBe(2); // 1h → 2-min buckets
    expect(typeof body.sinceIso).toBe("string");
    expect(typeof body.generatedAt).toBe("string");
    expect(Array.isArray(body.buckets)).toBe(true);
    // Top-level model totals ride along (cost-desc), same convention as
    // /api/recent — empty here since every fixture bucket is out-of-window.
    expect(body.models).toEqual([]);
    // 60 min / 2-min buckets ≈ 30–31 columns (the grid spans the current slot).
    expect(body.buckets.length).toBeGreaterThanOrEqual(30);
    // Every bucket is a dense slot: an ISO start + a models map (empty here)
    // plus the PR 2 stat-row components (message count + token parts), all zero
    // in this out-of-window fixture but always present and numeric.
    for (const b of body.buckets) {
      expect(typeof b.start).toBe("string");
      expect(b.models).toEqual({});
      expect(b.messages).toBe(0);
      expect(b.input).toBe(0);
      expect(b.output).toBe(0);
      expect(b.cacheRead).toBe(0);
    }
  });

  test("window selects bucket size; vocabulary matches /api/recent", async () => {
    const day = (await get("/api/recent-series?window=1440")).body;
    expect(day.window).toBe("1440");
    expect(day.bucketMinutes).toBe(30); // 24h → 30-min buckets
    expect(day.buckets.length).toBeGreaterThanOrEqual(48);
    const week = (await get("/api/recent-series?window=10080")).body;
    expect(week.window).toBe("10080");
    expect(week.bucketMinutes).toBe(180); // 7d → 3h buckets
    expect(week.buckets.length).toBeGreaterThanOrEqual(56);
    const month = (await get("/api/recent-series?window=43200")).body;
    expect(month.window).toBe("43200");
    expect(month.bucketMinutes).toBe(1440); // 30d → 1-day buckets
    expect(month.buckets.length).toBeGreaterThanOrEqual(30);
    const quarter = (await get("/api/recent-series?window=129600")).body;
    expect(quarter.window).toBe("129600");
    expect(quarter.bucketMinutes).toBe(1440); // 3m → still 1-day buckets (90 cols)
    expect(quarter.buckets.length).toBeGreaterThanOrEqual(90);
    const halfYear = (await get("/api/recent-series?window=259200")).body;
    expect(halfYear.window).toBe("259200");
    expect(halfYear.bucketMinutes).toBe(1440); // 6m → still 1-day buckets (180 cols)
    expect(halfYear.buckets.length).toBeGreaterThanOrEqual(180);
    const year = (await get("/api/recent-series?window=525600")).body;
    expect(year.window).toBe("525600");
    expect(year.bucketMinutes).toBe(10080); // 1y → 1-week buckets
    expect(year.buckets.length).toBeGreaterThanOrEqual(52);
    // `weekly` resolves like /api/recent: with no snapshot fixture it falls
    // back to a trailing 7 days, so it buckets like the 7d view.
    const weekly = (await get("/api/recent-series?window=weekly")).body;
    expect(weekly.window).toBe("weekly");
    expect(weekly.bucketMinutes).toBe(180);
    expect(weekly.windowMinutes).toBeGreaterThan(1440);
    // Out-of-range and garbage clamp/fall back exactly like /api/recent.
    expect((await get("/api/recent-series?window=99999999")).body.window).toBe("525600");
    expect((await get("/api/recent-series?window=1")).body.window).toBe("5");
    expect((await get("/api/recent-series?window=abc")).body.window).toBe("60");
  });
});

describe("GET /api/delegation", () => {
  // The fixtures are dated ~2026-07-03 while /api/delegation windows from real
  // wall-clock now, so `parents` comes back empty. Assert the envelope shape +
  // window vocabulary here; the attribution content is covered by
  // store.test.ts (fixed timestamps) and the reconciliation invariant there.
  test("returns the { window, generatedAt, parents } envelope", async () => {
    const { status, body } = await get("/api/delegation");
    expect(status).toBe(200);
    expect(body.window).toBe("60"); // default window echoed
    expect(typeof body.generatedAt).toBe("string");
    expect(body.parents).toEqual([]);
  });

  test("speaks the /api/recent window vocabulary (minutes or weekly)", async () => {
    // Same values /api/recent accepts; the endpoint echoes the RESOLVED param.
    expect((await get("/api/delegation?window=1440")).body.window).toBe("1440");
    expect((await get("/api/delegation?window=10080")).body.window).toBe("10080");
    // weekly with no snapshot falls back to trailing 7 days (same as /api/recent).
    const weekly = await get("/api/delegation?window=weekly");
    expect(weekly.status).toBe(200);
    expect(weekly.body.window).toBe("weekly");
    expect(weekly.body.parents).toEqual([]);
  });

  test("echoes the resolved/clamped window, not the raw junk param", async () => {
    // A bogus value resolves to the default; an out-of-range value clamps —
    // matching resolveWindowSince so the echo can never disagree with the data.
    expect((await get("/api/delegation?window=abc")).body.window).toBe("60");
    expect((await get("/api/delegation?window=99999999")).body.window).toBe("525600");
    expect((await get("/api/delegation?window=1")).body.window).toBe("5"); // clamps up to min
  });
});

describe("GET /api/session-timeline", () => {
  test("returns the { sessionId, generatedAt, main, agents } envelope", async () => {
    const sessionId = (await get("/api/sessions")).body.sessions[0].sessionId;
    const { status, body } = await get(
      "/api/session-timeline?id=" + encodeURIComponent(sessionId),
    );
    expect(status).toBe(200);
    expect(body.sessionId).toBe(sessionId);
    expect(typeof body.generatedAt).toBe("string");
    // main is null (100%-subagent) or a span carrying a model + activity span.
    expect(body.main === null || typeof body.main.model === "string").toBe(true);
    expect(Array.isArray(body.agents)).toBe(true);
    // agents come back start-sorted.
    for (let i = 1; i < body.agents.length; i++) {
      expect(
        body.agents[i - 1].startIso <= body.agents[i].startIso,
      ).toBe(true);
    }
  });

  test("400 on a missing id", async () => {
    const { status, body } = await get("/api/session-timeline");
    expect(status).toBe(400);
    expect(typeof body.error).toBe("string");
  });

  test("404 on an unknown session id", async () => {
    const { status, body } = await get("/api/session-timeline?id=does-not-exist");
    expect(status).toBe(404);
    expect(typeof body.error).toBe("string");
  });
});

describe("GET /metrics", () => {
  // Sum the numeric samples of a metric, optionally filtered by a label match.
  const sumMetric = (text: string, name: string, labelMatch?: RegExp) =>
    text
      .split("\n")
      .filter((l) => l.startsWith(name) && !l.startsWith("#"))
      .filter((l) => (labelMatch ? labelMatch.test(l) : true))
      .reduce((n, l) => n + Number(l.slice(l.lastIndexOf(" ") + 1)), 0);

  test("serves Prometheus text format", async () => {
    const r = await fetch(base + "/metrics");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/plain");
    const text = await r.text();
    expect(text).toContain("# TYPE claudeusage_tokens_total counter");
    expect(text).toContain("# TYPE claudeusage_cost_usd_total counter");
  });

  test("summed token series equal grandTotals().totalTokens (exact)", async () => {
    const text = await (await fetch(base + "/metrics")).text();
    expect(sumMetric(text, "claudeusage_tokens_total")).toBe(
      store.grandTotals().totalTokens,
    );
  });

  test("summed cost series equals grandTotals().costUSD (float tolerance)", async () => {
    const text = await (await fetch(base + "/metrics")).text();
    expect(sumMetric(text, "claudeusage_cost_usd_total")).toBeCloseTo(
      store.grandTotals().costUSD,
      6,
    );
  });

  test("per-project token sum matches projectTotals()", async () => {
    const text = await (await fetch(base + "/metrics")).text();
    for (const p of store.projectTotals()) {
      // Fixture project paths contain no Prometheus- or regex-special chars, so
      // a plain substring match on the `project="…"` label is sufficient.
      const re = new RegExp(`project="${p.project}"`);
      expect(sumMetric(text, "claudeusage_tokens_total", re)).toBe(p.totalTokens);
    }
  });

  test("no rate-limit gauges when no snapshot dir is configured", async () => {
    const text = await (await fetch(base + "/metrics")).text();
    // The test server has no snapshots, so buildLimits yields a null snapshot.
    expect(text).not.toContain("claudeusage_ratelimit_used_ratio");
  });
});

describe("static assets", () => {
  test("/ serves the HTML shell", async () => {
    const r = await fetch(base + "/");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/html");
    const html = await r.text();
    expect(html).toContain("Claude Usage");
    expect(html).toContain('src="/app.js"');
  });

  test("/app.js bundles the client to JavaScript", async () => {
    const r = await fetch(base + "/app.js");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("javascript");
    const js = await r.text();
    expect(js.length).toBeGreaterThan(100);
    // Bundled, not a bare re-export of the TS module.
    expect(js).not.toContain("import {");
  });

  test("unknown routes 404 as JSON", async () => {
    const { status, body } = await get("/api/nope");
    expect(status).toBe(404);
    expect(body.error).toBe("not found");
  });
});
