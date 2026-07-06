import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageScanner } from "../src/scan";
import { SqliteStore } from "../src/store";
import { costForTokens } from "../src/pricing";
import type { UsageRow } from "../src/parse";

const ROOTS = new Set([
  "/Users/rune/source/private/torrent-manager",
  "/Users/rune/source/private/aksje-trader",
]);
const scanOpts = { isProjectRoot: (p: string) => ROOTS.has(p) };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-store-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function row(over: Partial<UsageRow> = {}): UsageRow {
  return {
    dedupKey: `${over.messageId ?? "m1"} ${over.requestId ?? ""}`,
    messageId: "m1",
    requestId: "req_1",
    timestamp: "2026-07-03T10:00:00.000Z",
    model: "claude-opus-4-8",
    project: "/Users/rune/source/private/torrent-manager",
    sessionId: "s1",
    sourceFile: "/tmp/a.jsonl",
    input: 100,
    output: 10,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    ...over,
  };
}

describe("SqliteStore.upsert conflict resolution", () => {
  test("newer timestamp overwrites older", () => {
    const store = new SqliteStore(join(dir, "u.db"), { host: "h" });
    store.upsert(row({ timestamp: "2026-07-03T10:00:00.000Z", input: 40 }));
    store.upsert(row({ timestamp: "2026-07-03T10:00:01.000Z", input: 100 }));
    expect(store.count()).toBe(1);
    expect(store.grandTotals().input).toBe(100);
    store.close();
  });

  test("older timestamp never clobbers a newer row", () => {
    const store = new SqliteStore(join(dir, "u.db"), { host: "h" });
    // Newer first, then an out-of-order older streaming write arrives.
    store.upsert(row({ timestamp: "2026-07-03T10:00:01.000Z", input: 100 }));
    store.upsert(row({ timestamp: "2026-07-03T10:00:00.000Z", input: 40 }));
    expect(store.count()).toBe(1);
    expect(store.grandTotals().input).toBe(100);
    store.close();
  });

  test("re-upserting identical rows adds 0 new rows (idempotent)", () => {
    const store = new SqliteStore(join(dir, "u.db"), { host: "h" });
    store.upsert(row());
    const before = store.count();
    store.upsert(row());
    store.upsert(row());
    expect(store.count()).toBe(before);
    store.close();
  });

  test("missing requestId dedups via empty-string key (no NULL split)", () => {
    const store = new SqliteStore(join(dir, "u.db"), { host: "h" });
    store.upsert(row({ requestId: null, timestamp: "2026-07-03T10:00:00.000Z", input: 5 }));
    store.upsert(row({ requestId: null, timestamp: "2026-07-03T10:00:01.000Z", input: 7 }));
    expect(store.count()).toBe(1);
    expect(store.grandTotals().input).toBe(7);
    store.close();
  });
});

describe("host column default", () => {
  test("explicit host is stored", () => {
    const store = new SqliteStore(join(dir, "u.db"), { host: "mac-pro" });
    store.upsert(row());
    const r = store.db.query("SELECT host FROM messages").get() as { host: string };
    expect(r.host).toBe("mac-pro");
    store.close();
  });

  test("defaults to this machine's short hostname", () => {
    const store = new SqliteStore(join(dir, "u.db"));
    expect(store.host.length).toBeGreaterThan(0);
    expect(store.host).not.toContain(".");
    store.upsert(row());
    const r = store.db.query("SELECT host FROM messages").get() as { host: string };
    expect(r.host).toBe(store.host);
    store.close();
  });
});

describe("local-time day bucketing", () => {
  test("a UTC timestamp falling on a different local day buckets locally", () => {
    // Compute a UTC instant that is a different calendar day locally, whatever
    // the test machine's tz. 12:00 local on 2026-07-03 -> take the UTC iso of a
    // moment guaranteed to cross midnight in some direction.
    const localMidday = new Date(2026, 6, 3, 12, 0, 0); // local 2026-07-03
    const iso = localMidday.toISOString(); // may be 07-03 or a neighbor in UTC
    const store = new SqliteStore(join(dir, "d.db"), { host: "h" });
    store.upsert(row({ timestamp: iso, input: 1 }));
    const days = store.dayTotals();
    expect(days).toHaveLength(1);
    // Bucketed by LOCAL date, which is 2026-07-03 by construction.
    expect(days[0]!.date).toBe("2026-07-03");
    store.close();
  });

  test("explicit cross-boundary UTC instant lands on the local day", () => {
    // 2026-07-03T23:30 UTC is 2026-07-04 in CEST (+2); assert it does not stay
    // on the UTC day. We only assert the two rows do NOT share a local day if
    // and only if the local offset moves them apart — so compare against JS.
    const store = new SqliteStore(join(dir, "d.db"), { host: "h" });
    const iso = "2026-07-03T23:30:00.000Z";
    store.upsert(row({ timestamp: iso, requestId: "r", input: 1 }));
    const expected = (() => {
      const d = new Date(iso);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    })();
    expect(store.dayTotals()[0]!.date).toBe(expected);
    store.close();
  });
});

describe("cursor persistence across scanner instances", () => {
  const line = (id: string, input: number) =>
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-07-03T10:00:00.000Z",
      cwd: "/Users/rune/source/private/torrent-manager",
      requestId: `req_${id}`,
      message: {
        id,
        model: "claude-opus-4-8",
        usage: { input_tokens: input, output_tokens: 0 },
      },
    }) + "\n";

  test("a fresh scanner reuses persisted cursors and skips unchanged files", () => {
    const proj = join(dir, "projects");
    const sub = join(proj, "p");
    require("node:fs").mkdirSync(sub, { recursive: true });
    const file = join(sub, "a.jsonl");
    writeFileSync(file, line("m1", 10) + line("m2", 20));

    const dbPath = join(dir, "c.db");
    const store1 = new SqliteStore(dbPath, { host: "h" });
    const s1 = new UsageScanner({ ...scanOpts, cursors: store1, rows: store1 });
    s1.scan([proj]);
    expect(store1.count()).toBe(2);
    store1.close();

    // New store + scanner instance over the SAME db: the cursor for the
    // unchanged file is loaded from SQLite, so nothing is re-read and no rows
    // are re-inserted.
    const store2 = new SqliteStore(dbPath, { host: "h" });
    const before = store2.count();
    const s2 = new UsageScanner({ ...scanOpts, cursors: store2, rows: store2 });
    s2.scan([proj]);
    expect(store2.count()).toBe(before); // 0 new rows
    expect(store2.count()).toBe(2);

    // Appending is still picked up by the fresh instance from the saved offset.
    writeFileSync(file, line("m1", 10) + line("m2", 20) + line("m3", 30));
    const later = Date.now() / 1000 + 5;
    utimesSync(file, later, later);
    s2.scan([proj]);
    expect(store2.count()).toBe(3);
    store2.close();
  });
});

describe("aged-out file rows survive re-ingest", () => {
  const line = (id: string) =>
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-07-03T10:00:00.000Z",
      cwd: "/Users/rune/source/private/torrent-manager",
      requestId: `req_${id}`,
      message: {
        id,
        model: "claude-opus-4-8",
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    }) + "\n";

  test("rows from a deleted source file are never removed on re-scan", () => {
    const proj = join(dir, "projects");
    const sub = join(proj, "p");
    require("node:fs").mkdirSync(sub, { recursive: true });
    const aged = join(sub, "old.jsonl");
    const fresh = join(sub, "new.jsonl");
    writeFileSync(aged, line("old1"));
    writeFileSync(fresh, line("new1"));

    const dbPath = join(dir, "a.db");
    const store1 = new SqliteStore(dbPath, { host: "h" });
    const s1 = new UsageScanner({ ...scanOpts, cursors: store1, rows: store1 });
    s1.scan([proj]);
    expect(store1.count()).toBe(2);
    store1.close();

    // Simulate cleanupPeriodDays aging out the old transcript.
    rmSync(aged);

    const store2 = new SqliteStore(dbPath, { host: "h" });
    const s2 = new UsageScanner({ ...scanOpts, cursors: store2, rows: store2 });
    s2.scan([proj]);
    // The aged-out row is still present — rows are never deleted.
    expect(store2.count()).toBe(2);
    const ids = (
      store2.db.query("SELECT message_id FROM messages ORDER BY message_id").all() as {
        message_id: string;
      }[]
    ).map((r) => r.message_id);
    expect(ids).toEqual(["new1", "old1"]);
    store2.close();
  });
});

describe("SqliteStore.recentByProjectModel", () => {
  const SINCE = "2026-07-03T10:00:00.000Z";
  const NOW = "2026-07-03T11:00:00.000Z"; // 60-min window
  const PA = "/Users/rune/source/private/torrent-manager";
  const PB = "/Users/rune/source/private/aksje-trader";

  test("groups by project then model, sorted cost-desc", () => {
    const store = new SqliteStore(join(dir, "r.db"), { host: "h" });
    // Project A: a big Opus spend + a little Sonnet. Project B: only Sonnet.
    store.upsert(row({ messageId: "a", timestamp: "2026-07-03T10:10:00.000Z", project: PA, model: "claude-opus-4-8", input: 100000, output: 20000 }));
    store.upsert(row({ messageId: "b", timestamp: "2026-07-03T10:20:00.000Z", project: PA, model: "claude-sonnet-5", input: 1000, output: 100 }));
    store.upsert(row({ messageId: "c", timestamp: "2026-07-03T10:30:00.000Z", project: PB, model: "claude-sonnet-5", input: 2000, output: 200 }));

    const r = store.recentByProjectModel(SINCE, NOW);
    expect(r.window).toEqual({ sinceIso: SINCE, nowIso: NOW, windowMinutes: 60 });
    // Project A (bigger cost) comes first.
    expect(r.projects.map((p) => p.project)).toEqual([PA, PB]);
    // Within A, Opus (bigger) before Sonnet.
    expect(r.projects[0]!.byModel.map((m) => m.model)).toEqual([
      "claude-opus-4-8",
      "claude-sonnet-5",
    ]);
    // Project totals fold both models.
    expect(r.projects[0]!.tokens).toBe(100000 + 20000 + 1000 + 100);
    store.close();
  });

  test("folds cost per (project, model) via costForTokens; window models total", () => {
    const store = new SqliteStore(join(dir, "r.db"), { host: "h" });
    const t = { input: 5000, output: 800, cacheRead: 3000, cacheWrite5m: 200, cacheWrite1h: 10 };
    store.upsert(row({ messageId: "a", timestamp: "2026-07-03T10:10:00.000Z", project: PA, model: "claude-opus-4-8", ...t }));
    store.upsert(row({ messageId: "b", timestamp: "2026-07-03T10:20:00.000Z", project: PB, model: "claude-opus-4-8", ...t }));

    const r = store.recentByProjectModel(SINCE, NOW);
    const per = costForTokens("claude-opus-4-8", t);
    expect(r.projects[0]!.byModel[0]!.costUSD).toBeCloseTo(per, 10);
    // The window model totals aggregate across projects.
    expect(r.models).toHaveLength(1);
    expect(r.models[0]!.model).toBe("claude-opus-4-8");
    expect(r.models[0]!.costUSD).toBeCloseTo(per * 2, 10);
    store.close();
  });

  test("filter is inclusive on both ends; out-of-window rows are excluded", () => {
    const store = new SqliteStore(join(dir, "r.db"), { host: "h" });
    store.upsert(row({ messageId: "before", timestamp: "2026-07-03T09:59:00.000Z", project: PA }));
    store.upsert(row({ messageId: "atSince", timestamp: SINCE, project: PA }));
    store.upsert(row({ messageId: "atNow", timestamp: NOW, project: PA }));
    store.upsert(row({ messageId: "after", timestamp: "2026-07-03T11:01:00.000Z", project: PA }));

    const r = store.recentByProjectModel(SINCE, NOW);
    // Only the two boundary rows count (110 tokens each = 220).
    expect(r.projects).toHaveLength(1);
    expect(r.projects[0]!.tokens).toBe(220);
    const modelSum = r.models.reduce((n, m) => n + m.tokens, 0);
    expect(modelSum).toBe(220);
    store.close();
  });

  test("an unpriced model contributes tokens but $0 cost (activity != priced)", () => {
    // The client distinguishes "no activity" from "nothing priced" using this:
    // a project can have real tokens while its cost is 0 (unknown/unpriced model).
    const store = new SqliteStore(join(dir, "r.db"), { host: "h" });
    store.upsert(row({ messageId: "u", timestamp: "2026-07-03T10:10:00.000Z", project: PA, model: "made-up-model-x", input: 1000, output: 100 }));
    const r = store.recentByProjectModel(SINCE, NOW);
    expect(r.projects).toHaveLength(1);
    expect(r.projects[0]!.tokens).toBe(1100);
    expect(r.projects[0]!.costUSD).toBe(0); // unpriced → $0
    expect(r.models[0]!.tokens).toBe(1100);
    expect(r.models[0]!.costUSD).toBe(0);
    store.close();
  });

  test("empty window yields no projects or models", () => {
    const store = new SqliteStore(join(dir, "r.db"), { host: "h" });
    store.upsert(row({ messageId: "old", timestamp: "2026-07-03T09:00:00.000Z", project: PA }));
    const r = store.recentByProjectModel(SINCE, NOW);
    expect(r.projects).toEqual([]);
    expect(r.models).toEqual([]);
    store.close();
  });
});

describe("full ingest via scanner matches in-memory aggregates", () => {
  const FIXTURES = join(import.meta.dir, "fixtures", "projects");

  test("SqliteStore day/project totals equal the in-memory scan", async () => {
    const { grandTotals, totalsByDay, totalsByProject } = await import("../src/aggregate");

    const mem = new UsageScanner(scanOpts);
    mem.scan([FIXTURES]);
    const memRows = [...mem.rows.values()];

    const store = new SqliteStore(join(dir, "f.db"), { host: "h" });
    const scanner = new UsageScanner({ ...scanOpts, cursors: store, rows: store });
    scanner.scan([FIXTURES]);

    expect(store.count()).toBe(mem.rowCount);
    expect(store.grandTotals()).toEqual(grandTotals(memRows));
    expect(store.dayTotals()).toEqual(totalsByDay(memRows));
    expect(store.projectTotals()).toEqual(totalsByProject(memRows));
    store.close();
  });
});
