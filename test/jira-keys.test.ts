// `GET /api/jira/keys` — `/api/jira` for many keys in one call. The contract
// under test: per key, the batch row agrees EXACTLY with the one-key route.
//
// Every key is invented, under the pinned test prefixes (`TESTLOOP`, `SMOKE`)
// or an untracked one (`ZZTEST`). Host labels are `mini` / `macpro`.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JIRA_KEYS_MAX, JIRA_SESSIONS_LIMIT } from "../src/routes";
import { startServer, type RunningServer } from "../src/server";
import { JIRA_KEY_PREFIXES } from "../src/session-files";
import { SqliteStore } from "../src/store";

let dir: string;
let s: SqliteStore;
let running: RunningServer;
let base: string;

const get = async (path: string) => {
  const res = await fetch(`${base}${path}`);
  return { status: res.status, body: (await res.json()) as any };
};

let msgN = 0;
/** One usage row; distinct token counts make every session's cost distinct. */
function usage(sessionId: string, ts: string, model: string, input: number, output: number): void {
  const messageId = `msg_${String(++msgN).padStart(22, "0")}`;
  s.upsert({
    dedupKey: `${messageId} r`,
    messageId,
    requestId: "r",
    timestamp: ts,
    model,
    project: "/repo/example",
    host: "macpro",
    sessionId,
    sourceFile: `/t/${sessionId}.jsonl`,
    input,
    output,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    agentId: null,
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-jira-keys-"));
  s = new SqliteStore(join(dir, "usage.db"), { host: "macpro", knownHosts: ["mini", "macpro"] });

  // `shared` names TESTLOOP-1 and TESTLOOP-2 and counts in full under both.
  usage("shared", "2026-09-10T10:00:00.000Z", "claude-opus-4-8", 1234, 567);
  usage("shared", "2026-09-12T08:00:00.000Z", "claude-sonnet-4-6", 777, 333);
  usage("only-1", "2026-09-14T09:30:00.000Z", "claude-opus-4-8", 4321, 99);
  usage("only-2", "2026-09-01T00:00:00.000Z", "claude-haiku-4-5", 50_000, 1_000);
  s.upsertSessionJira({ sessionId: "shared", key: "TESTLOOP-1", refs: 5 });
  s.upsertSessionJira({ sessionId: "only-1", key: "TESTLOOP-1", refs: 2 });
  s.upsertSessionJira({ sessionId: "shared", key: "TESTLOOP-2", refs: 1 });
  s.upsertSessionJira({ sessionId: "only-2", key: "TESTLOOP-2", refs: 3 });
  // Missing: a `session_jira` row with no usage rows behind it.
  s.upsertSessionJira({ sessionId: "reaped", key: "TESTLOOP-2", refs: 9 });

  // SMOKE-9 sits AT the session cap. The costed sessions carry the lowest refs,
  // so the cap cuts one of them on both routes alike.
  for (let i = 0; i < JIRA_SESSIONS_LIMIT - 1; i++) {
    s.upsertSessionJira({ sessionId: `gone-${String(i).padStart(4, "0")}`, key: "SMOKE-9", refs: 10 });
  }
  usage("cap-a", "2026-09-20T00:00:00.000Z", "claude-opus-4-8", 10, 10);
  usage("cap-b", "2026-09-21T00:00:00.000Z", "claude-opus-4-8", 20, 20);
  s.upsertSessionJira({ sessionId: "cap-a", key: "SMOKE-9", refs: 2 });
  s.upsertSessionJira({ sessionId: "cap-b", key: "SMOKE-9", refs: 1 });

  running = await startServer({
    store: s,
    port: 0,
    host: "127.0.0.1",
    roots: [],
    heartbeatPath: null,
    intervalMinutes: 0,
  });
  base = `http://127.0.0.1:${running.port}`;
});

afterEach(() => {
  running.stop();
  s.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("GET /api/jira/keys", () => {
  test("the fixture's prefixes are pinned ones, and ZZTEST is not", () => {
    expect(JIRA_KEY_PREFIXES).toContain("TESTLOOP");
    expect(JIRA_KEY_PREFIXES).toContain("SMOKE");
    expect(JIRA_KEY_PREFIXES as readonly string[]).not.toContain("ZZTEST");
  });

  test("every row agrees exactly with /api/jira for its key", async () => {
    const keys = ["TESTLOOP-1", "TESTLOOP-2", "SMOKE-9", "SMOKE-404", "ZZTEST-1"];
    const { status, body } = await get(`/api/jira/keys?keys=${keys.join(",")}`);
    expect(status).toBe(200);
    expect(body.keys.map((r: any) => r.key)).toEqual(keys);
    for (const row of body.keys) {
      const one = (await get(`/api/jira?key=${row.key}`)).body;
      expect(row.sessionCount).toBe(one.sessions.length);
      expect(row.totalCost).toBe(one.totalCost);
      expect(row.splitCost).toBe(one.splitCost);
      expect(typeof row.splitCost).toBe("number");
      expect(row.costedSessions).toBe(one.costedSessions);
      expect(row.truncated).toBe(one.truncated);
      const lasts = one.sessions.filter((x: any) => !x.missing).map((x: any) => x.last).sort();
      expect(row.lastSeen).toBe(lasts.at(-1) ?? null);
    }
    expect(body.sessionsLimit).toBe(JIRA_SESSIONS_LIMIT);
    // No outer total: `totalCost` counts a shared session under each key; a
    // caller wanting one sums `splitCost`.
    expect(Object.keys(body).sort()).toEqual(["keys", "limit", "sessionsLimit", "truncated"]);
  });

  test("a shared session counts in full under both keys; a reaped one adds nothing", async () => {
    const { body } = await get("/api/jira/keys?keys=TESTLOOP-1,TESTLOOP-2");
    const [k1, k2] = body.keys;
    const shared = s.sessionFacts(["shared"]).get("shared")!.costUSD;
    const only1 = s.sessionFacts(["only-1"]).get("only-1")!.costUSD;
    const only2 = s.sessionFacts(["only-2"]).get("only-2")!.costUSD;
    expect(shared).toBeGreaterThan(0);
    expect(k1).toMatchObject({ sessionCount: 2, costedSessions: 2, tracked: true, truncated: false });
    expect(k1.totalCost).toBeCloseTo(shared + only1, 12);
    expect(k1.lastSeen).toBe("2026-09-14T09:30:00.000Z");
    expect(k2).toMatchObject({ sessionCount: 3, costedSessions: 2, tracked: true });
    expect(k2.totalCost).toBeCloseTo(shared + only2, 12);
    expect(k2.lastSeen).toBe("2026-09-12T08:00:00.000Z");
  });

  test("splitCost spreads each session over every key it names, the same on both routes", async () => {
    // `triple` names three keys; the first call asks only about TESTLOOP-1, so
    // its divisor must count the keys nobody queried.
    usage("triple", "2026-09-15T00:00:00.000Z", "claude-opus-4-8", 9_000, 900);
    for (const key of ["TESTLOOP-1", "TESTLOOP-2", "TESTLOOP-3"]) {
      s.upsertSessionJira({ sessionId: "triple", key, refs: 1 });
    }
    const cost = (id: string) => s.sessionFacts([id]).get(id)!.costUSD;
    const [shared, only1, only2, triple] = ["shared", "only-1", "only-2", "triple"].map(cost);

    const one = (await get("/api/jira?key=TESTLOOP-1")).body;
    const named = Object.fromEntries(one.sessions.map((x: any) => [x.sessionId, x.keysNamed]));
    expect(named).toEqual({ shared: 2, "only-1": 1, triple: 3 });
    expect(one.splitCost).toBeCloseTo(shared / 2 + only1 + triple / 3, 12);
    expect(one.splitCost).toBeLessThan(one.totalCost);
    // A missing session still names its keys, and adds nothing to splitCost.
    const two = (await get("/api/jira?key=TESTLOOP-2")).body;
    expect(two.sessions.find((x: any) => x.sessionId === "reaped")).toMatchObject({ missing: true, keysNamed: 1 });
    expect(two.splitCost).toBeCloseTo(shared / 2 + only2 + triple / 3, 12);

    const batch = (await get("/api/jira/keys?keys=TESTLOOP-1")).body.keys[0];
    expect(batch.splitCost).toBe(one.splitCost);
    const all = (await get("/api/jira/keys?keys=TESTLOOP-3,TESTLOOP-2,TESTLOOP-1")).body.keys;
    for (const row of all) {
      expect(row.splitCost).toBe((await get(`/api/jira?key=${row.key}`)).body.splitCost);
    }
    // Summed over every key, each session counts once: that is what totalCost cannot do.
    const sum = all.reduce((a: number, r: any) => a + r.splitCost, 0);
    expect(sum).toBeCloseTo(shared + only1 + only2 + triple, 12);
    expect(all.reduce((a: number, r: any) => a + r.totalCost, 0)).toBeGreaterThan(sum + shared / 2);
  });

  test("the session cap is reported per key, at /api/jira's limit", async () => {
    const { body } = await get("/api/jira/keys?keys=SMOKE-9");
    expect(body.keys[0]).toMatchObject({
      sessionCount: JIRA_SESSIONS_LIMIT,
      costedSessions: 1,
      truncated: true,
      lastSeen: "2026-09-20T00:00:00.000Z",
    });
  });

  test("an unknown key is a zero row; an untracked prefix says tracked: false", async () => {
    const { body } = await get("/api/jira/keys?keys=SMOKE-404,ZZTEST-1");
    const zero = { sessionCount: 0, totalCost: 0, splitCost: 0, costedSessions: 0, lastSeen: null, truncated: false };
    expect(body.keys).toEqual([
      { key: "SMOKE-404", tracked: true, ...zero },
      { key: "ZZTEST-1", tracked: false, ...zero },
    ]);
  });

  test("keys are normalized, then deduped, in first-seen order", async () => {
    const { body } = await get(
      `/api/jira/keys?keys=${encodeURIComponent(" testloop-2 ,TESTLOOP-1,TESTLOOP-2,,testloop-1")}`,
    );
    expect(body.keys.map((r: any) => r.key)).toEqual(["TESTLOOP-2", "TESTLOOP-1"]);
    expect(body.truncated).toBe(false);
  });

  test("past the key cap: the first JIRA_KEYS_MAX distinct keys, and truncated", async () => {
    const keys = Array.from({ length: JIRA_KEYS_MAX + 1 }, (_, i) => `SMOKE-${i + 1000}`);
    // A duplicate does not count toward the cap.
    const { body } = await get(`/api/jira/keys?keys=SMOKE-1000,${keys.join(",")}`);
    expect(body.limit).toBe(JIRA_KEYS_MAX);
    expect(body.truncated).toBe(true);
    expect(body.keys.length).toBe(JIRA_KEYS_MAX);
    expect(body.keys.at(-1).key).toBe(`SMOKE-${JIRA_KEYS_MAX - 1 + 1000}`);
    const atCap = await get(`/api/jira/keys?keys=${keys.slice(0, JIRA_KEYS_MAX).join(",")}`);
    expect(atCap.body.truncated).toBe(false);
  });

  test("a malformed key fails the whole request; no keys is a 400", async () => {
    const bad = await get("/api/jira/keys?keys=TESTLOOP-1,not+a+key");
    expect(bad.status).toBe(400);
    expect(bad.body.error).toContain('"not a key"');
    expect((await get("/api/jira/keys?keys=TESTLOOP")).status).toBe(400);
    expect((await get("/api/jira/keys")).status).toBe(400);
    expect((await get("/api/jira/keys?keys=,,")).status).toBe(400);
  });

  test("keys= spelled twice is a 400, never an answer for one of them", async () => {
    // `q.get` reads the first: `keys=A&keys=B` answered A alone, and
    // `keys=&keys=B` answered "keys is required".
    for (const qs of ["keys=TESTLOOP-1&keys=TESTLOOP-2", "keys=&keys=TESTLOOP-2"]) {
      const res = await get(`/api/jira/keys?${qs}`);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("keys may be given once — separate keys with commas");
    }
  });

  test("a tie in refs straddling the session cap keeps /api/jira's sessions", async () => {
    // Every session names SMOKE-77 once, so which JIRA_SESSIONS_LIMIT of them
    // are kept is decided among equal refs. The window's `, session_id` pins it;
    // dropping it still passes here (the index already yields session_id order
    // on the default single-threaded sorter), `, session_id DESC` fails. The
    // only costed sessions are the first id (inside the cap) and the last
    // (past it).
    for (let i = JIRA_SESSIONS_LIMIT; i >= 0; i--) {
      s.upsertSessionJira({ sessionId: `tie-${String(i).padStart(4, "0")}`, key: "SMOKE-77", refs: 1 });
    }
    usage("tie-0000", "2026-09-02T00:00:00.000Z", "claude-opus-4-8", 11, 11);
    usage(`tie-${JIRA_SESSIONS_LIMIT}`, "2026-09-25T00:00:00.000Z", "claude-opus-4-8", 99, 99);
    const row = (await get("/api/jira/keys?keys=SMOKE-77")).body.keys[0];
    const one = (await get("/api/jira?key=SMOKE-77")).body;
    expect(one.sessions.map((x: any) => x.sessionId)).not.toContain(`tie-${JIRA_SESSIONS_LIMIT}`);
    expect(row).toMatchObject({
      sessionCount: one.sessions.length,
      costedSessions: one.costedSessions,
      totalCost: one.totalCost,
      truncated: true,
      lastSeen: "2026-09-02T00:00:00.000Z",
    });
    expect(one.costedSessions).toBe(1);
  });
});
