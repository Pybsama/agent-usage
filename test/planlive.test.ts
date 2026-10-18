// THE WARM PLAN INDEX — the state half of the live strip.
//
// `test/plans.test.ts` pins the pure join, `test/routes.test.ts` pins the payload
// and `test/webclient.test.ts` pins the line. What none of them can see is what
// this module exists to get right: that two sessions on ONE plan agree inside one
// payload, and that a poll which changes nothing asks the database nothing. Both
// are properties of the CACHING, so both are tested against a store that counts
// its queries — a real `SqliteStore` answers correctly either way.
//
// EVERY TEST GETS ITS OWN STORE, because the race the index is built around is a
// race with the ingest tick: `LATE`'s title is harvested AFTER the index warms,
// which is the only reason it is not already in the corpus attribution. A store
// shared across tests would have it titled before the second refresh, and every
// assertion below would pass for the wrong reason.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LivePlanIndex, type LivePlanSnapshot, type PlanLiveStore } from "../src/planlive";
import { SqliteStore } from "../src/store";
import {
  EXEC,
  LATE,
  PRIOR,
  READER,
  SLATED_SLUG,
  seedExtraLeg,
  seedPlanStore,
  titleTheLateSession,
  writePlanDir,
} from "./plan-fixture";

/** A real store wearing a counter per method — the queries, not the answers. */
type Counted = PlanLiveStore & { counts: Record<string, number> };
function counting(store: SqliteStore): Counted {
  const counts: Record<string, number> = {};
  const bump = (name: string) => {
    counts[name] = (counts[name] ?? 0) + 1;
  };
  return {
    counts,
    planPathRows: (opts) => (bump("planPathRows"), store.planPathRows(opts)),
    sessionPromptTitles: (ids) => (bump("sessionPromptTitles"), store.sessionPromptTitles(ids)),
    planSessionAggregates: (ids) => (
      bump("planSessionAggregates"), store.planSessionAggregates(ids)
    ),
    planDispatches: (ids) => (bump("planDispatches"), store.planDispatches(ids)),
    sessionsWithImplementerDispatch: (ids) => (
      bump("sessionsWithImplementerDispatch"), store.sessionsWithImplementerDispatch(ids)
    ),
  };
}

describe("LivePlanIndex", () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-usage-planlive-"));
  const opened: SqliteStore[] = [];
  let planDir: string;
  let n = 0;

  beforeAll(() => {
    planDir = writePlanDir(dir);
  });

  afterAll(() => {
    for (const s of opened) s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * A warmed index over a freshly seeded store, in the state the ingest tick
   * leaves production in. `titleLate` runs AFTER the refresh, which is the race:
   * `session_meta` and the warm index are written by the same tick, so a title
   * can land between two of them while the strip is being read.
   */
  function warm(opts: { titleLate?: boolean } = {}): {
    store: SqliteStore;
    s: Counted;
    index: LivePlanIndex;
  } {
    const store = new SqliteStore(join(dir, `usage-${n++}.db`), { host: "mini" });
    opened.push(store);
    seedPlanStore(store);
    const index = new LivePlanIndex({ planDir });
    const s = counting(store);
    index.refresh(s);
    if (opts.titleLate !== false) titleTheLateSession(store);
    return { store, s, index };
  }

  test("two live sessions on one plan report the SAME legs in one payload", () => {
    // THE DEFECT: the leg set was built per CALLING session — the corpus
    // attribution plus whoever asked — so one `/api/live` response carried `leg 2
    // of 2` on one session and `leg 3 of 3` on another, about the same plan at
    // the same instant. A payload that contradicts itself is worse than either
    // half, since a reader has no way to tell which is the stale one.
    const { s, index } = warm();
    const poll = index.observeLive(s, [EXEC, LATE]);
    const exec = poll.strip(s, EXEC);
    const late = poll.strip(s, LATE);
    expect(exec!.legs).toBe(3);
    expect(late!.legs).toBe(3);
    expect(exec!.handovers).toBe(late!.handovers);
    // ...and they are still DIFFERENT legs of it, in start order.
    expect(exec!.leg).toBe(2);
    expect(late!.leg).toBe(3);
    // One aggregate query for the plan, not one per session asking about it.
    expect(s.counts.planSessionAggregates).toBe(1);
  });

  test("a throw mid-observe does not poison the snapshot cache", () => {
    // THE DEFECT (verify pass on e15b413): `liveKey` was assigned BEFORE the
    // batched queries ran, so a throw between the two (SQLITE_BUSY against the
    // WAL writer) left the key naming the new live set while `snapshot` still
    // held the previous set's universe — and every later poll with that set hit
    // the fast path into confidently wrong leg counts until the next tick.
    const { s, index } = warm();
    const snapA = index.observeLive(s, [EXEC]);
    expect(snapA.strip(s, EXEC)!.legs).toBe(2);
    const throwing: PlanLiveStore = {
      ...s,
      sessionPromptTitles: () => {
        throw new Error("db is locked");
      },
    };
    expect(() => index.observeLive(throwing, [EXEC, LATE])).toThrow("db is locked");
    // The same set with a healthy store must be resolved FRESH, not served from
    // the cache the failed poll never filled.
    const snapB = index.observeLive(s, [EXEC, LATE]);
    expect(snapB).not.toBe(snapA);
    expect(snapB.strip(s, LATE)).not.toBeNull();
    expect(snapB.strip(s, EXEC)!.legs).toBe(3);
  });

  test("a session outside the poll's live set answers null without growing the memo", () => {
    // The bounded-by-construction claim on `strips` is only true with the guard:
    // an id the poll never named must not occupy a memo slot on a snapshot that
    // lives until the next tick.
    const { s, index } = warm();
    const snap = index.observeLive(s, [EXEC]);
    snap.strip(s, EXEC);
    const size = (snap as unknown as { strips: Map<string, unknown> }).strips.size;
    expect(snap.strip(s, "never-named-session-id")).toBeNull();
    expect(
      (snap as unknown as { strips: Map<string, unknown> }).strips.size,
    ).toBe(size);
  });

  test("a second poll at the same generation asks the database nothing", () => {
    // The one-clock contract, modelled the way `/api/live` runs it: name the live
    // set, render every row off the snapshot, twice, with no ingest tick between.
    // Step, round and legs all ride the tick, so the second poll must be map
    // lookups — and it is the SAME snapshot object, which is what carries the
    // first poll's caches into it.
    const { s, index } = warm();
    const poll = (ids: string[]): LivePlanSnapshot => {
      const snap = index.observeLive(s, ids);
      for (const id of ids) snap.strip(s, id);
      return snap;
    };
    const first = poll([EXEC, LATE]);
    const after = { ...s.counts };
    const second = poll([EXEC, LATE]);
    expect(s.counts).toEqual(after);
    expect(second).toBe(first);
    // ...and the answers are still there to serve.
    expect(second.strip(s, EXEC)!.legs).toBe(3);
  });

  test("a session joining the payload builds a new snapshot, so the legs are re-read", () => {
    // The other half of the same contract: the leg universe is part of what a
    // snapshot froze, so a session joining has to invalidate every session's
    // strip and not only its own. Caching on the generation alone would have left
    // the sessions already on the panel saying `of 2` while the newcomer said
    // `of 3`.
    const { s, index } = warm();
    const first = index.observeLive(s, [EXEC]);
    expect(first.strip(s, EXEC)!.legs).toBe(2);
    const second = index.observeLive(s, [EXEC, LATE]);
    expect(second.key).not.toBe(first.key);
    expect(second.strip(s, EXEC)!.legs).toBe(3);
  });

  test("the gate's positives are pruned when a session leaves the live set", () => {
    // `true` is latched per session (one that dispatched an implementer half an
    // hour ago still did), which is right for a running session and a leak for a
    // process that runs for weeks. The map is pruned to the live set whenever
    // that set changes — the discipline `saidMemo` follows in `routes.ts` — so a
    // session that comes back costs one query, not a permanent row.
    const { s, index } = warm();
    index.observeLive(s, [EXEC]);
    expect(s.counts.sessionsWithImplementerDispatch).toBe(1);
    index.observeLive(s, [EXEC]);
    expect(s.counts.sessionsWithImplementerDispatch).toBe(1);
    index.observeLive(s, [PRIOR]);
    index.observeLive(s, [EXEC]);
    expect(s.counts.sessionsWithImplementerDispatch).toBe(3);
  });

  test("a session that only read the plan is still null through the batch path", () => {
    // The gate, seen through `observeLive`: resolving the whole live set at once
    // must not widen the rule each session is resolved by.
    const { s, index } = warm();
    const poll = index.observeLive(s, [EXEC, READER]);
    expect(poll.strip(s, READER)).toBeNull();
    expect(poll.strip(s, EXEC)!.slug).toBe(SLATED_SLUG);
  });

  test("an ingest tick landing mid-poll does not reshape the payload being built", () => {
    // THE RACE, at the exact instant it happens in `/api/live`: the route names
    // the live set, then AWAITS the per-agent sentence read, and the ingest tick
    // is a synchronous `setInterval` that can run at that await. Everything the
    // row loop reads afterwards must still be the universe the poll opened with.
    const { store, s, index } = warm();
    const poll = index.observeLive(s, [EXEC, LATE]);
    const before = { ...s.counts };
    // ...ingest writes a fourth leg of the same plan, and the tick picks it up.
    seedExtraLeg(store);
    index.refresh(s);
    const rows = [EXEC, LATE].map((id) => poll.strip(s, id));
    // ONE UNIVERSE PER PAYLOAD: three legs, the count this poll resolved.
    expect(rows[0]!.legs).toBe(3);
    expect(rows[1]!.legs).toBe(3);
    expect(rows[0]!.handovers).toBe(rows[1]!.handovers);
    // ...and no row fell back to the per-session path the batch exists to
    // replace: one `sessionTitle` plus one gate query per session is exactly
    // what `observeLive` batches away.
    expect(s.counts.sessionTitle ?? 0).toBe(before.sessionTitle ?? 0);
    expect((s.counts.sessionsWithImplementerDispatch ?? 0) - (before.sessionsWithImplementerDispatch ?? 0)).toBe(0);
    // ...and the legs were still one aggregate query for the plan, not one per
    // row that asked.
    expect((s.counts.planSessionAggregates ?? 0) - (before.planSessionAggregates ?? 0)).toBeLessThanOrEqual(1);
  });

  test("two concurrent polls each render their own live set", () => {
    // The second half of the same race, with no tick involved: two browsers poll
    // 10 s apart and a session joins between them. The first poll's rows must not
    // be renumbered by the second poll's universe — they are already half
    // serialized into a response that says `of 2`.
    const { s, index } = warm();
    const a = index.observeLive(s, [EXEC]);
    const b = index.observeLive(s, [EXEC, LATE]);
    expect(a.strip(s, EXEC)!.legs).toBe(2);
    expect(b.strip(s, EXEC)!.legs).toBe(3);
  });

  test("a session outside the poll's live set answers null without a query", () => {
    // The snapshot IS the universe: the row loop only ever asks about rows it
    // named, and an unnamed session gets no per-session fallback — that fallback
    // was the unbatched path a mid-poll refresh used to push every row onto.
    const { s, index } = warm();
    const poll = index.observeLive(s, [EXEC]);
    const before = { ...s.counts };
    expect(poll.strip(s, LATE)).toBeNull();
    expect(s.counts).toEqual(before);
  });

  describe("a configured directory with no plan files in it", () => {
    test("costs no corpus query at all", () => {
      // 281,514 `message_text` rows scanned once a minute, forever, to attribute
      // sessions to zero slugs: `planFor` is null whatever comes back when there
      // is nothing for it to name.
      const { s } = warm();
      const index = new LivePlanIndex({ planDir: join(dir, "no-such-plans-dir") });
      const counts = { ...s.counts };
      index.refresh(s);
      expect(s.counts).toEqual(counts);
      expect(index.observeLive(s, [EXEC]).strip(s, EXEC)).toBeNull();
      // It still ran: the tick's own cost line is not left null.
      expect(index.lastDurationMs).not.toBeNull();
    });

    test("...and an EMPTY directory is the same case, not a different one", () => {
      const empty = mkdtempSync(join(tmpdir(), "claude-usage-planlive-empty-"));
      try {
        const { s } = warm();
        const index = new LivePlanIndex({ planDir: empty });
        const counts = { ...s.counts };
        index.refresh(s);
        expect(s.counts).toEqual(counts);
        expect(index.observeLive(s, [EXEC]).strip(s, EXEC)).toBeNull();
      } finally {
        rmSync(empty, { recursive: true, force: true });
      }
    });
  });
});
