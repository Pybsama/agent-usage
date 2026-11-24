import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UsageRow } from "../src/parse";
import { SessionAggregateMemo } from "../src/sessionmemo";
import { SqliteStore } from "../src/store";
import { LivePlanIndex } from "../src/planlive";
import { PlanRollupIndex, type PlansPayload } from "../src/planrollup";
import { EXEC, PRIOR, seedPlanMerges, seedPlanStore, writePlanDir } from "./plan-fixture";

// The differential: the memo and the unmemoized store methods, on ONE store,
// after every write in a sequence that exercises each invalidation path.

let dir: string;
let path: string;
let store: SqliteStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-sessionmemo-"));
  path = join(dir, "u.db");
  store = new SqliteStore(path, { host: "h" });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function row(over: Partial<UsageRow> & { messageId: string }): UsageRow {
  return {
    dedupKey: `${over.messageId} req`,
    requestId: "req",
    timestamp: "2026-11-01T10:00:00.000Z",
    model: "claude-opus-4-8",
    project: "/p/alpha",
    sessionId: "s1",
    sourceFile: "/tmp/a.jsonl",
    input: 100,
    output: 10,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    agentId: null,
    ...over,
  };
}

/** A row shaped like the plan fixture's (same project and request id). */
function planRow(over: Partial<UsageRow> & { messageId: string }): UsageRow {
  return row({ project: "/Users/rune/source/private/claude-usage", timestamp: "2026-08-14T09:00:00.000Z", ...over });
}

const ALL = ["s1", "s2", "s3"];
const SUBSET = ["s1", "s3"];

/** Every memoized read equals its unmemoized twin, for the full set and a subset. */
function expectAgrees(memo: SessionAggregateMemo): void {
  for (const ids of [ALL, SUBSET]) {
    expect([...memo.planSessionAggregates(ids)]).toEqual([...store.planSessionAggregates(ids)]);
    expect(memo.planDispatchSpend(ids)).toEqual(store.planDispatchSpend(ids));
    expect([...memo.campaignUsage(ids)]).toEqual([...store.campaignUsage(ids)]);
  }
}

function seed(): void {
  store.upsert(row({ messageId: "m1", sessionId: "s1" }));
  store.upsert(row({ messageId: "m2", sessionId: "s1", agentId: "a1", timestamp: "2026-11-01T10:01:00.000Z" }));
  store.upsert(row({ messageId: "m3", sessionId: "s1", agentId: "a2", model: "claude-sonnet-4-6", timestamp: "2026-11-01T10:02:00.000Z" }));
  store.upsert(row({ messageId: "m4", sessionId: "s2", project: "/p/beta", timestamp: "2026-11-02T09:00:00.000Z" }));
  store.upsert(row({ messageId: "m5", sessionId: "s2", agentId: "b1", timestamp: "2026-11-02T09:05:00.000Z" }));
  store.upsert(row({ messageId: "m6", sessionId: "s3", agentId: "c1", timestamp: "2026-11-03T08:00:00.000Z" }));
  store.upsertLink({ toolUseId: "t1", agentId: "a1", agentType: "opus-implementer", description: "Implement PR 1" });
  store.upsertLink({ toolUseId: "t2", agentId: "a2", description: "Round 1 review" });
  store.upsertAgentType({ agentId: "b1", agentType: "code-reviewer" });
}

describe("SessionAggregateMemo — differential against the unmemoized reads", () => {
  test("agrees after every write, and recomputes only what was written", () => {
    seed();
    const memo = new SessionAggregateMemo(store);
    expectAgrees(memo);

    // Nothing written: every read is a hit.
    memo.planSessionAggregates(ALL);
    expect(memo.lastMisses).toBe(0);
    memo.planDispatchSpend(ALL);
    expect(memo.lastMisses).toBe(0);

    // (1) Tokens rewritten in place — same key, same session, no new rowid.
    store.upsert(row({ messageId: "m2", sessionId: "s1", agentId: "a1", timestamp: "2026-11-01T10:01:00.000Z", output: 90_000 }));
    memo.planSessionAggregates(ALL);
    expect(memo.lastMisses).toBe(1);
    expectAgrees(memo);

    // (2) A row's session_id moves s1 -> s2: BOTH sessions must recompute.
    store.upsert(row({ messageId: "m3", sessionId: "s2", agentId: "a2", model: "claude-sonnet-4-6", timestamp: "2026-11-01T10:02:00.000Z" }));
    memo.planSessionAggregates(ALL);
    expect(memo.lastMisses).toBe(2);
    expectAgrees(memo);

    // (3) A newer agent_links row retypes a dispatch (a2 has no agent_types row).
    store.upsertLink({ toolUseId: "t3", agentId: "a2", agentType: "general-purpose", description: "Round 2 fix wave" });
    expectAgrees(memo);

    // (4) A link row re-pointed from one agent to another: both agents' latest
    //     link changes.
    store.upsertLink({ toolUseId: "t1", agentId: "c1" });
    expectAgrees(memo);

    // (5) A new agent_types row overrides the link type.
    store.upsertAgentType({ agentId: "a1", agentType: "opus-finder" });
    expectAgrees(memo);

    // (6) An OLDER row for an existing key is refused by the upsert's guard:
    //     nothing changed, nothing recomputes.
    store.upsert(row({ messageId: "m1", sessionId: "s3", timestamp: "2026-10-01T00:00:00.000Z", output: 1 }));
    memo.planSessionAggregates(ALL);
    expect(memo.lastMisses).toBe(0);
    expectAgrees(memo);

    // (7) A brand-new session enters the set.
    store.upsert(row({ messageId: "m7", sessionId: "s3", project: "/p/gamma", timestamp: "2026-11-04T08:00:00.000Z" }));
    expectAgrees(memo);
  });

  test("a commit by ANOTHER connection drops the memo at the next read", () => {
    seed();
    const memo = new SessionAggregateMemo(store);
    expectAgrees(memo);
    const other = new Database(path);
    other.exec("PRAGMA busy_timeout = 5000");
    other.query("UPDATE messages SET output = output + 50000 WHERE message_id = 'm6'").run();
    other.close();
    memo.planSessionAggregates(ALL);
    expect(memo.lastMisses).toBe(3);
    expectAgrees(memo);
  });

  test("a store with no memo listening skips the pre-reads", () => {
    // Nothing subscribed: the upsert must not pay for dirt nobody reads.
    const preReads = () => (store as unknown as { dirtPreReads?: { session: { get: unknown } } }).dirtPreReads;
    store.upsert(row({ messageId: "m1" }));
    expect(preReads()).toBeUndefined();
    new SessionAggregateMemo(store);
    let gets = 0;
    const st = preReads()!.session as { get: (...a: unknown[]) => unknown };
    const get = st.get.bind(st);
    st.get = (...a: unknown[]) => {
      gets++;
      return get(...a);
    };
    store.upsert(row({ messageId: "m1" }));
    expect(gets).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Fix round 1 (PR #316 review).

/**
 * The real store behind a double whose miss query commits through a SECOND
 * connection before it reads — the foreign commit lands after the memo's
 * `data_version` check and before its query, which is the race.
 */
function racingStore(commitsLeft: { n: number }, calls: { n: number }) {
  const other = new Database(path);
  other.exec("PRAGMA busy_timeout = 5000");
  let bump = 0;
  const commit = () => {
    if (commitsLeft.n <= 0) return;
    commitsLeft.n--;
    other.query("UPDATE messages SET output = output + ? WHERE message_id = 'm6'").run(10_000 + ++bump);
  };
  const double = {
    planSessionAggregates: (ids: string[]) => (calls.n++, commit(), store.planSessionAggregates(ids)),
    planDispatchSpend: (ids: string[]) => (calls.n++, commit(), store.planDispatchSpend(ids)),
    campaignUsage: (ids: string[]) => (calls.n++, commit(), store.campaignUsage(ids)),
    sessionAgentIds: (ids: string[]) => store.sessionAgentIds(ids),
    subscribeSessionDirt: () => store.subscribeSessionDirt(),
    dataVersion: () => store.dataVersion(),
  };
  return { double, close: () => other.close() };
}

describe("a foreign commit landing DURING a memoized read", () => {
  const READS = ["planSessionAggregates", "planDispatchSpend", "campaignUsage"] as const;
  const plain = (r: unknown) => (r instanceof Map ? [...r] : r);

  for (const method of READS) {
    test(`${method}: never mixes cached sessions with a post-commit query`, () => {
      seed();
      const commitsLeft = { n: 0 };
      const calls = { n: 0 };
      const { double, close } = racingStore(commitsLeft, calls);
      const memo = new SessionAggregateMemo(double as never);
      memo[method](ALL); // s1, s2, s3 cached
      // A local write makes s1 a miss; the miss query's foreign commit then
      // rewrites s3 (m6), which the memo still holds from before the commit.
      store.upsert(row({ messageId: "m1", sessionId: "s1", output: 777 }));
      commitsLeft.n = 1;
      const got = memo[method](ALL);
      close();
      expect(plain(got)).toEqual(plain(store[method](ALL)));
    });
  }

  test("the retry is bounded: one re-read, then the answer is accepted and the next read starts cold", () => {
    seed();
    const commitsLeft = { n: 0 };
    const calls = { n: 0 };
    const { double, close } = racingStore(commitsLeft, calls);
    const memo = new SessionAggregateMemo(double as never);
    commitsLeft.n = 100; // a foreign writer committing before every query
    const got = memo.planSessionAggregates(ALL);
    expect(calls.n).toBe(2);
    commitsLeft.n = 0;
    // The accepted answer is ONE query's: a whole, post-commit snapshot.
    expect([...got]).toEqual([...store.planSessionAggregates(ALL)]);
    // The second commit moved data_version past what the memo recorded.
    memo.planSessionAggregates(ALL);
    expect(memo.lastMisses).toBe(3);
    // No commit since: the rebuilt memo serves the next read whole.
    memo.planSessionAggregates(ALL);
    expect(memo.lastMisses).toBe(0);
    close();
  });

  test("a retry with no second commit records the new data_version: the next read is all hits", () => {
    seed();
    const commitsLeft = { n: 1 }; // one foreign commit, inside the first miss query only
    const calls = { n: 0 };
    const { double, close } = racingStore(commitsLeft, calls);
    const memo = new SessionAggregateMemo(double as never);
    memo.planSessionAggregates(ALL);
    expect(calls.n).toBe(2); // retried once
    close();
    memo.planSessionAggregates(ALL);
    expect(calls.n).toBe(2);
    expect(memo.lastMisses).toBe(0);
  });

  test("sessions re-read by a retry are still evicted when they go idle", () => {
    seed();
    const commitsLeft = { n: 1 };
    const calls = { n: 0 };
    const { double, close } = racingStore(commitsLeft, calls);
    const memo = new SessionAggregateMemo(double as never);
    memo.planSessionAggregates(ALL); // read 1, retried: s2 cached by the retry
    close();
    expect(calls.n).toBe(2);
    for (let r = 2; r <= 129; r++) memo.planSessionAggregates(["s1"]); // sweeps at 64 and 128
    memo.planSessionAggregates(["s2"]);
    expect(memo.lastMisses).toBe(1);
  });
});

describe("dirt sinks are released", () => {
  const sinkCount = (s: SqliteStore) =>
    ((s as unknown as { sessionDirtSinks?: unknown[] }).sessionDirtSinks ?? []).length;

  test("refreshing with A, B, A and the null-corpus path leave no stray sink", () => {
    const fixDir = mkdtempSync(join(tmpdir(), "claude-usage-sessionmemo-sinks-"));
    const a = new SqliteStore(join(fixDir, "a.db"), { host: "mini" });
    const b = new SqliteStore(join(fixDir, "b.db"), { host: "mini" });
    try {
      seedPlanStore(a);
      seedPlanStore(b);
      const planDir = writePlanDir(fixDir);
      const live = new LivePlanIndex({ planDir });
      live.refresh(a);
      const corpus = live.corpus();
      const rollup = new PlanRollupIndex({ planDir });
      rollup.refresh(a, corpus);
      rollup.refresh(b, corpus);
      rollup.refresh(a, corpus);
      for (let i = 0; i < 20; i++) a.upsert(row({ messageId: `w${i}`, sessionId: `w${i}` }));
      expect(sinkCount(a)).toBe(1);
      expect(sinkCount(b)).toBe(0);
      // A null corpus drops the payload AND the memo listening to the store.
      rollup.refresh(a, null);
      expect(sinkCount(a)).toBe(0);
      // ...and with nobody listening, the upserts stop paying for the pre-read.
      expect((a as unknown as { dirtPreReads?: unknown }).dirtPreReads).toBeUndefined();
    } finally {
      a.close();
      b.close();
      rmSync(fixDir, { recursive: true, force: true });
    }
  });

  test("a memo subscribed after the last one was disposed still sees local writes", () => {
    seed();
    new SessionAggregateMemo(store).dispose(); // pre-reads off: nobody listens
    const memo = new SessionAggregateMemo(store);
    expectAgrees(memo);
    // Tokens rewritten AND session_id moved s1 -> s2: both sessions must recompute.
    store.upsert(row({ messageId: "m3", sessionId: "s2", agentId: "a2", model: "claude-sonnet-4-6", timestamp: "2026-11-01T10:02:00.000Z", output: 55_000 }));
    expect([...memo.planSessionAggregates(ALL)]).toEqual([...store.planSessionAggregates(ALL)]);
    expect(memo.lastMisses).toBe(2);
    expectAgrees(memo);
  });

  test("refreshing with A, B, A leaves A's memo fed by A's local writes", () => {
    const fixDir = mkdtempSync(join(tmpdir(), "claude-usage-sessionmemo-aba-"));
    const a = new SqliteStore(join(fixDir, "a.db"), { host: "mini" });
    const b = new SqliteStore(join(fixDir, "b.db"), { host: "mini" });
    try {
      seedPlanStore(a);
      seedPlanStore(b);
      const planDir = writePlanDir(fixDir);
      const live = new LivePlanIndex({ planDir });
      live.refresh(a);
      const corpus = live.corpus();
      const on = new PlanRollupIndex({ planDir });
      const off = new PlanRollupIndex({ planDir, memoizeSessionReads: false });
      const strip = (p: PlansPayload) => ({ ...p, refreshedAt: null, refreshMs: null, generatedAt: null });
      const now = new Date("2026-11-24T00:00:00.000Z");
      on.refresh(a, corpus);
      on.refresh(b, corpus);
      on.refresh(a, corpus); // warm on A
      off.refresh(a, corpus);
      const before = strip(off.payload(now));
      expect(strip(on.payload(now))).toEqual(before);
      // Rewrite A's dispatch rows in place: tokens, and one moved to another session.
      a.upsert(planRow({ messageId: "exec-a1-m", sessionId: EXEC, timestamp: "2026-08-14T09:10:00.000Z", agentId: "exec-a1", output: 900_000 }));
      a.upsert(planRow({ messageId: "exec-a2-m", sessionId: PRIOR, timestamp: "2026-08-14T10:30:00.000Z", agentId: "exec-a2", output: 400_000 }));
      on.refresh(a, corpus);
      off.refresh(a, corpus);
      expect(on.lastError).toBeNull();
      const after = strip(off.payload(now));
      expect(after).not.toEqual(before); // the rewrite is visible to the payload
      expect(strip(on.payload(now))).toEqual(after);
    } finally {
      a.close();
      b.close();
      rmSync(fixDir, { recursive: true, force: true });
    }
  });
});

describe("PlanRollupIndex wiring, over a real SqliteStore", () => {
  test("the second refresh reads no clean session, and the payload equals the memo-off one", () => {
    const fixDir = mkdtempSync(join(tmpdir(), "claude-usage-sessionmemo-wire-"));
    const real = new SqliteStore(join(fixDir, "u.db"), { host: "mini" });
    try {
      seedPlanStore(real);
      seedPlanMerges(real);
      const planDir = writePlanDir(fixDir);
      const live = new LivePlanIndex({ planDir });
      live.refresh(real);
      const corpus = live.corpus();
      // Count the per-session queries on the REAL store instance: the index
      // keys its memo on the store's identity, so it must stay the same object.
      const asked: Record<string, string[][]> = { planSessionAggregates: [], planDispatchSpend: [], campaignUsage: [] };
      for (const m of Object.keys(asked)) {
        const orig = ((real as unknown as Record<string, (ids: string[]) => unknown>)[m]!).bind(real);
        (real as unknown as Record<string, unknown>)[m] = (ids: string[]) => (asked[m]!.push(ids), orig(ids));
      }
      const on = new PlanRollupIndex({ planDir });
      on.refresh(real, corpus);
      for (const calls of Object.values(asked)) expect(calls.flat().length).toBeGreaterThan(0);
      for (const k of Object.keys(asked)) asked[k] = [];
      on.refresh(real, corpus);
      expect(on.lastError).toBeNull();
      expect(asked).toEqual({ planSessionAggregates: [], planDispatchSpend: [], campaignUsage: [] });

      const off = new PlanRollupIndex({ planDir, memoizeSessionReads: false });
      off.refresh(real, corpus);
      const strip = (p: PlansPayload) => ({ ...p, refreshedAt: null, refreshMs: null, generatedAt: null });
      const now = new Date("2026-11-24T00:00:00.000Z");
      expect(strip(on.payload(now))).toEqual(strip(off.payload(now)));
      expect(on.payload(now).plans.some((p) => p.legs.length > 0)).toBe(true);
    } finally {
      real.close();
      rmSync(fixDir, { recursive: true, force: true });
    }
  });
});

describe("SessionAggregateMemo — order, reverse index, eviction, set changes", () => {
  test("unsorted, duplicated ids come back in the unmemoized order", () => {
    seed();
    // An early dispatch in the LAST session: concatenating cached sessions in
    // id order is not the dispatch order.
    store.upsert(row({ messageId: "m8", sessionId: "s3", agentId: "c0", timestamp: "2026-10-01T00:00:00.000Z" }));
    const memo = new SessionAggregateMemo(store);
    const ids = ["s3", "s1", "s3", "s2"];
    expect([...memo.planSessionAggregates(ids)]).toEqual([...store.planSessionAggregates(ids)]);
    expect([...memo.campaignUsage(ids)]).toEqual([...store.campaignUsage(ids)]);
    expect(memo.planDispatchSpend(ids)).toEqual(store.planDispatchSpend(ids));
    expect(memo.planDispatchSpend(ids)[0]!.agentId).toBe("c0");
  });

  test("a session read ONLY through campaignUsage is invalidated by its agent's retype", () => {
    seed();
    const memo = new SessionAggregateMemo(store);
    const before = [...memo.campaignUsage(["s1"])];
    // a2 has no `agent_types` row (that column is first-write-wins), so this
    // one really retypes it.
    store.upsertAgentType({ agentId: "a2", agentType: "opus-finder" });
    const after = [...store.campaignUsage(["s1"])];
    expect(after).not.toEqual(before);
    expect([...memo.campaignUsage(["s1"])]).toEqual(after);
  });

  test("a session read ONLY through planDispatchSpend is invalidated by its agent's relink", () => {
    seed();
    const memo = new SessionAggregateMemo(store);
    memo.planDispatchSpend(["s3"]);
    store.upsertLink({ toolUseId: "t9", agentId: "c1", agentType: "general-purpose", description: "Fix round 1" });
    expect(memo.planDispatchSpend(["s3"])).toEqual(store.planDispatchSpend(["s3"]));
  });

  test("a session idle for 64 reads is evicted, and one read every time never is", () => {
    seed();
    const memo = new SessionAggregateMemo(store);
    memo.planSessionAggregates(ALL); // read 1
    for (let r = 2; r <= 64; r++) {
      memo.planSessionAggregates(["s1"]);
      expect(memo.lastMisses).toBe(0); // s1 survives every sweep, the one at read 64 included
    }
    memo.planSessionAggregates(["s2"]); // read 65: 63 reads idle at the read-64 sweep, kept
    expect(memo.lastMisses).toBe(0);
    for (let r = 66; r <= 129; r++) memo.planSessionAggregates(["s1"]); // sweep at 128
    memo.planSessionAggregates(["s3", "s1"]); // read 130: s3 idle since read 1, evicted
    expect(memo.lastMisses).toBe(1);
    memo.planSessionAggregates(["s2"]); // read 131: 63 idle at the 128 sweep, kept
    expect(memo.lastMisses).toBe(0);
  });

  test("a genuinely new session enters the set, and a session leaving it leaves the answer", () => {
    seed();
    const memo = new SessionAggregateMemo(store);
    const withNew = ["s1", "s2", "s9"];
    // s9 has no rows yet: it is remembered as absent, not re-asked.
    expect([...memo.planSessionAggregates(withNew)]).toEqual([...store.planSessionAggregates(withNew)]);
    memo.planSessionAggregates(withNew);
    expect(memo.lastMisses).toBe(0);
    store.upsert(row({ messageId: "m9", sessionId: "s9", agentId: "n1", timestamp: "2026-11-05T08:00:00.000Z" }));
    for (const ids of [withNew, ["s1", "s9"]]) {
      expect([...memo.planSessionAggregates(ids)]).toEqual([...store.planSessionAggregates(ids)]);
      expect(memo.planDispatchSpend(ids)).toEqual(store.planDispatchSpend(ids));
      expect([...memo.campaignUsage(ids)]).toEqual([...store.campaignUsage(ids)]);
    }
  });
});
