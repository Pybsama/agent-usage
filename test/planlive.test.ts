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
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { LivePlanIndex, type LivePlanSnapshot, type PlanLiveStore } from "../src/planlive";
import { PlanRollupIndex } from "../src/planrollup";
import { planRefsBySession, type PlanRef } from "../src/plans";
import { SqliteStore, type PlanPathWatermark } from "../src/store";
import {
  EXEC,
  LATE,
  PARALLEL_LONG,
  PARALLEL_SHORT,
  PARALLEL_SLUG,
  seedParallelLegs,
  writeParallelPlanFile,
  NOSTEP_SLUG,
  OVERSTEP,
  OVERSTEP_SLUG,
  PRIOR,
  READER,
  READER_SLUG,
  SLATED_SLUG,
  seedDispatch,
  seedExtraLeg,
  seedPlanStore,
  orchestrateTitle,
  seedSession,
  titleTheLateSession,
  writePlanDir,
} from "./plan-fixture";

/** A real store wearing a counter per method — the queries, not the answers. */
type Counted = PlanLiveStore & { counts: Record<string, number>; promptAsks: string[][] };
function counting(store: SqliteStore): Counted {
  const counts: Record<string, number> = {};
  const promptAsks: string[][] = [];
  const bump = (name: string) => {
    counts[name] = (counts[name] ?? 0) + 1;
  };
  return {
    counts,
    promptAsks,
    planPathRowsSince: (after) => (bump("planPathRowsSince"), store.planPathRowsSince(after)),
    sessionPromptTitles: (ids) => (bump("sessionPromptTitles"), store.sessionPromptTitles(ids)),
    sessionsFirstPrompt: (ids) => (
      bump("sessionsFirstPrompt"), promptAsks.push([...ids].sort()), store.sessionsFirstPrompt(ids)
    ),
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
  function warm(opts: { titleLate?: boolean; seed?: (store: SqliteStore) => void } = {}): {
    store: SqliteStore;
    s: Counted;
    index: LivePlanIndex;
  } {
    const store = new SqliteStore(join(dir, `usage-${n++}.db`), { host: "mini" });
    opened.push(store);
    seedPlanStore(store);
    opts.seed?.(store);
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

  describe("a title that names no plan reads the first prompt — live rule only", () => {
    // The title is the session's first prompt capped at `SESSION_TITLE_MAX`
    // (120); here the plan path sits in a peer's launch message past char 120. Two path refs each: under
    // `PLAN_MIN_PATH_REFS`, so the corpus attribution can only name these
    // sessions through a title signal.
    const P_EXEC = "prompt-exec-000001";
    const P_MISMATCH = "prompt-mismatch-001";
    const P_NOGATE = "prompt-nogate-00001";
    const launch = (slug: string) =>
      `<peer-message from="orchestrator">You are an implementation executor. ${"Read the brief closely and work on the branch it names. ".repeat(2)}` +
      `The plan: ~/source/private/mimir/plans/${slug}.mdx</peer-message>`;
    function seedPromptOnly(
      store: SqliteStore,
      o: {
        id: string;
        promptSlug: string;
        pathSlug: string;
        agentType: string;
        refs?: number;
        title?: string;
        /** Hour of 2026-08-14 the session starts; it runs two hours. */
        hour?: number;
      },
    ): void {
      const h = o.hour ?? 9;
      const at = (dh: number, m = 0) =>
        `2026-08-14T${String(h + dh).padStart(2, "0")}:${String(m).padStart(2, "0")}:00.000Z`;
      seedSession(store, {
        sessionId: o.id,
        slug: o.pathSlug,
        startedAt: at(0),
        endedAt: at(2),
        refs: o.refs ?? 2,
        title: o.title ?? "keep going with the next step",
      });
      for (const [i, text, ts] of [
        [0, launch(o.promptSlug), at(0)],
        // A LATER prompt naming another plan: the rule reads the FIRST one.
        [1, `now look at plans/${READER_SLUG}.mdx`, at(1)],
      ] as const) {
        store.upsertText({
          sessionId: o.id,
          uuid: `${o.id}-u${i}`,
          kind: "user",
          project: "/Users/rune/source/private/claude-usage",
          timestamp: ts,
          text,
        });
      }
      seedDispatch(store, {
        sessionId: o.id,
        agentId: `${o.id}-a1`,
        at: at(0, 10),
        type: o.agentType,
        description: "Implement PR 1: the thing",
      });
    }
    const seed = (store: SqliteStore) => {
      seedPromptOnly(store, {
        id: P_EXEC, promptSlug: OVERSTEP_SLUG, pathSlug: OVERSTEP_SLUG, agentType: "opus-implementer",
      });
      seedPromptOnly(store, {
        id: P_MISMATCH, promptSlug: OVERSTEP_SLUG, pathSlug: NOSTEP_SLUG, agentType: "opus-implementer",
      });
      seedPromptOnly(store, {
        id: P_NOGATE, promptSlug: OVERSTEP_SLUG, pathSlug: OVERSTEP_SLUG, agentType: "general-purpose",
      });
    };

    test("the fixture's plan path really is past the title cap", () => {
      expect(launch(OVERSTEP_SLUG).indexOf("plans/")).toBeGreaterThan(120);
    });

    test("first prompt and paths agree, implementer dispatched: strip", () => {
      const { s, index } = warm({ seed });
      const strip = index.observeLive(s, [P_EXEC]).strip(s, P_EXEC);
      expect(strip?.slug).toBe(OVERSTEP_SLUG);
    });

    test("title names plan A, first prompt names plan B, paths name A: strip A", () => {
      const P_TITLED = "prompt-titled-00001";
      const { s, index } = warm({
        seed: (store) =>
          seedPromptOnly(store, {
            id: P_TITLED, promptSlug: NOSTEP_SLUG, pathSlug: OVERSTEP_SLUG,
            agentType: "opus-implementer", title: orchestrateTitle(OVERSTEP_SLUG),
          }),
      });
      expect(index.observeLive(s, [P_TITLED]).strip(s, P_TITLED)?.slug).toBe(OVERSTEP_SLUG);
    });

    describe("legs: a first-prompt-only session never adds a leg /api/plans lacks", () => {
      // A session found only through the first prompt and NOT in the corpus
      // attribution (production: c5000e3d, two path refs) never reaches
      // `/api/plans`, so it must not reach any strip's leg universe either.
      // `P_LONE` starts after `OVERSTEP` ended, so it would also add a handover;
      // `P_HELD` has three refs, so the corpus holds it by path.
      const P_LONE = "prompt-lone-000001";
      const P_HELD = "prompt-held-000001";
      const seedLegs = (store: SqliteStore) => {
        seedPromptOnly(store, {
          id: P_LONE, promptSlug: OVERSTEP_SLUG, pathSlug: OVERSTEP_SLUG,
          agentType: "opus-implementer", hour: 12,
        });
        seedPromptOnly(store, {
          id: P_HELD, promptSlug: OVERSTEP_SLUG, pathSlug: OVERSTEP_SLUG,
          agentType: "opus-implementer", refs: 3,
        });
      };
      function rollupRow(store: SqliteStore, index: LivePlanIndex) {
        const rollup = new PlanRollupIndex({ planDir });
        rollup.refresh(store, index.corpus());
        return rollup.payload().plans.find((p) => p.slug === OVERSTEP_SLUG)!;
      }

      test("the fixture: the corpus holds P_HELD and not P_LONE", () => {
        const { index } = warm({ seed: seedLegs });
        const a = index.corpus()!.attribution;
        expect(a.get(P_HELD)?.slug).toBe(OVERSTEP_SLUG);
        expect(a.has(P_LONE)).toBe(false);
      });

      test("a fallback session the corpus does not hold: plan named, no leg", () => {
        const { s, index } = warm({ seed: seedLegs });
        const strip = index.observeLive(s, [P_LONE]).strip(s, P_LONE);
        expect(strip?.slug).toBe(OVERSTEP_SLUG);
        expect([strip?.leg, strip?.legs, strip?.handovers]).toEqual([null, null, null]);
      });

      test("...and its live siblings' legs equal /api/plans'", () => {
        const { store, s, index } = warm({ seed: seedLegs });
        const row = rollupRow(store, index);
        const poll = index.observeLive(s, [OVERSTEP, P_HELD, P_LONE]);
        for (const id of [OVERSTEP, P_HELD]) {
          const strip = poll.strip(s, id)!;
          expect(strip.legs).toBe(row.legs.length);
          expect(strip.handovers).toBe(row.handovers);
          expect(strip.leg).toBe(row.legs.findIndex((l) => l.sessionId === id) + 1);
        }
        expect(row.legs.length).toBe(2);
      });

      test("a fallback session the corpus holds keeps its leg", () => {
        const { store, s, index } = warm({ seed: seedLegs });
        const row = rollupRow(store, index);
        const strip = index.observeLive(s, [P_HELD]).strip(s, P_HELD)!;
        expect(strip.leg).toBe(row.legs.findIndex((l) => l.sessionId === P_HELD) + 1);
        expect(strip.legs).toBe(2);
      });
    });

    test("first prompt names plan A, paths name plan B: no strip", () => {
      const { s, index } = warm({ seed });
      expect(index.observeLive(s, [P_MISMATCH]).strip(s, P_MISMATCH)).toBeNull();
    });

    test("no implementer dispatch: no strip", () => {
      const { s, index } = warm({ seed });
      expect(index.observeLive(s, [P_NOGATE]).strip(s, P_NOGATE)).toBeNull();
    });

    test("the corpus attribution does not read the first prompt", () => {
      // The live gate is what makes the first prompt safe; the corpus has none.
      // Production measurement: docs/live-sessions.md, "first-prompt fallback".
      const { s, index } = warm({ seed });
      const corpus = index.corpus()!;
      for (const id of [P_EXEC, P_MISMATCH, P_NOGATE]) expect(corpus.attribution.has(id)).toBe(false);
      expect(s.counts.sessionsFirstPrompt ?? 0).toBe(0);
    });

    test("one batched first-prompt read per poll, only for sessions whose title names no plan, with path refs", () => {
      const { s, index } = warm({ seed });
      const poll = index.observeLive(s, [EXEC, P_EXEC, P_MISMATCH, P_NOGATE, "no-refs-session-01"]);
      for (const id of [EXEC, P_EXEC, P_MISMATCH, P_NOGATE]) poll.strip(s, id);
      expect(s.counts.sessionsFirstPrompt).toBe(1);
      // EXEC's title names its plan; the last id has no path ref.
      expect(s.promptAsks).toEqual([[P_EXEC, P_MISMATCH, P_NOGATE].sort()]);
      expect(poll.strip(s, P_EXEC)?.slug).toBe(OVERSTEP_SLUG);
      expect(poll.strip(s, EXEC)?.slug).toBe(SLATED_SLUG);
    });
  });
});

// THE INCREMENTAL INDEX against a from-scratch join over the same store: every
// refresh must publish exactly the refs a full unnarrowed scan computes now.
describe("LivePlanIndex incremental refresh", () => {
  const root = mkdtempSync(join(tmpdir(), "claude-usage-planlive-incr-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const plain = (m: ReadonlyMap<string, PlanRef[]>) =>
    Object.fromEntries([...m].sort(([a], [b]) => a.localeCompare(b)));
  /** The oracle: the pre-incremental join, recomputed from every row. */
  const fullJoin = (store: SqliteStore, index: LivePlanIndex) =>
    plain(planRefsBySession(store.planPathRows({ narrow: false }), index.corpus()!.slugs));
  const moreRefs = (store: SqliteStore, sessionId: string, slug: string, n: number, tag: string) => {
    for (let i = 0; i < n; i++) {
      store.upsertText({
        sessionId,
        uuid: `${sessionId}-${tag}${i}`,
        kind: "paths",
        project: "/Users/rune/source/private/claude-usage",
        timestamp: `2026-08-15T0${i}:00:00.000Z`,
        text: `Users rune source private mimir plans ${slug.replace(/-/g, " ")} mdx`,
      });
    }
  };

  test("matches a full rescan across new rows, a plan that arrives late and a plan removed", () => {
    const planDir = writePlanDir(root);
    const store = new SqliteStore(join(root, "usage.db"), { host: "mini" });
    try {
      seedPlanStore(store);
      const sinceArgs: (PlanPathWatermark | null)[] = [];
      const fulls: boolean[] = [];
      const s: PlanLiveStore = {
        ...counting(store),
        planPathRowsSince: (after) => {
          sinceArgs.push(after);
          const read = store.planPathRowsSince(after);
          fulls.push(read.full);
          return read;
        },
      };
      const index = new LivePlanIndex({ planDir });
      index.refresh(s);
      const first = index.corpus()!.refs;
      const firstExec = first.get(EXEC)!.map((r) => ({ ...r }));
      expect(fullJoin(store, index)).toEqual(plain(first));

      // New rows for a known plan: an incremental pass, folded into the counts.
      moreRefs(store, EXEC, SLATED_SLUG, 3, "x");
      moreRefs(store, "incr-new-session-1", OVERSTEP_SLUG, 2, "x");
      index.refresh(s);
      expect(sinceArgs.at(-1)).not.toBeNull();
      // ...and the watermark check does not fire on a plain append.
      expect(fulls.at(-1)).toBe(false);
      expect(index.corpus()!.refs.get(EXEC)![0]!.refs).toBe(firstExec[0]!.refs + 3);
      expect(plain(index.corpus()!.refs)).toEqual(fullJoin(store, index));
      // The refresh before it published its own copy, untouched by the fold.
      expect(first.get(EXEC)).toEqual(firstExec);

      // Rows naming a plan the directory does not hold yet are read and match
      // nothing; the file arriving later must rescan them from zero.
      seedParallelLegs(store);
      index.refresh(s);
      expect(index.corpus()!.refs.has(PARALLEL_LONG)).toBe(false);
      writeParallelPlanFile(planDir);
      index.refresh(s);
      expect(sinceArgs.at(-1)).toBeNull();
      expect(index.corpus()!.refs.get(PARALLEL_LONG)![0]!.slug).toBe(PARALLEL_SLUG);
      expect(plain(index.corpus()!.refs)).toEqual(fullJoin(store, index));

      // A plan removed: a full rescan, and its sessions' refs go with it.
      rmSync(join(planDir, `${READER_SLUG}.mdx`));
      index.refresh(s);
      expect(sinceArgs.at(-1)).toBeNull();
      expect(index.corpus()!.refs.has(READER)).toBe(false);
      expect(plain(index.corpus()!.refs)).toEqual(fullJoin(store, index));

      // ...and back to incremental once the slug set is steady again.
      moreRefs(store, PARALLEL_SHORT, PARALLEL_SLUG, 2, "y");
      index.refresh(s);
      expect(sinceArgs.at(-1)).not.toBeNull();
      expect(fulls.at(-1)).toBe(false);
      expect(plain(index.corpus()!.refs)).toEqual(fullJoin(store, index));
    } finally {
      store.close();
    }
  });

  test("a corpus below the watermark is rescanned, not trusted", () => {
    const planDir = join(root, "shrink", "plans");
    writePlanDir(join(root, "shrink"));
    const big = new SqliteStore(join(root, "big.db"), { host: "mini" });
    const small = new SqliteStore(join(root, "small.db"), { host: "mini" });
    try {
      seedPlanStore(big);
      seedExtraLeg(big);
      seedSession(small, {
        sessionId: "shrunk-session-001",
        slug: SLATED_SLUG,
        startedAt: "2026-08-14T09:00:00.000Z",
        endedAt: "2026-08-14T10:00:00.000Z",
        refs: 3,
      });
      const index = new LivePlanIndex({ planDir });
      index.refresh(big);
      index.refresh(small);
      expect(plain(index.corpus()!.refs)).toEqual(fullJoin(small, index));
    } finally {
      big.close();
      small.close();
    }
  });

  // HAND DELETES. No code deletes from `message_text`, but production has 146
  // missing ids in 5 gaps (hand data fixes, 2026-10-19 and 10-27/28). Two shapes:
  // a band below the watermark with MAX(id) unchanged, and the newest rows gone
  // with ingest then reusing their ids (`id INTEGER PRIMARY KEY`, no AUTOINCREMENT).
  const maxTextId = (store: SqliteStore) =>
    (store.db.query("SELECT MAX(id) AS m FROM message_text").get() as { m: number }).m;

  test("rows hand-deleted below the watermark drop out of the refs", () => {
    const planDir = writePlanDir(join(root, "del-band"));
    const store = new SqliteStore(join(root, "del-band.db"), { host: "mini" });
    try {
      seedPlanStore(store);
      moreRefs(store, EXEC, SLATED_SLUG, 3, "band");
      moreRefs(store, "del-band-top-session", OVERSTEP_SLUG, 1, "top");
      const index = new LivePlanIndex({ planDir });
      index.refresh(store);
      const top = maxTextId(store);
      store.db.run(`DELETE FROM message_text WHERE uuid LIKE '${EXEC}-band%'`);
      expect(maxTextId(store)).toBe(top);
      index.refresh(store);
      expect(plain(index.corpus()!.refs)).toEqual(fullJoin(store, index));
    } finally {
      store.close();
    }
  });

  test("the newest rows hand-deleted and their ids reused by ingest are read", () => {
    const planDir = writePlanDir(join(root, "del-top"));
    const store = new SqliteStore(join(root, "del-top.db"), { host: "mini" });
    try {
      seedPlanStore(store);
      moreRefs(store, "del-top-old-session", SLATED_SLUG, 2, "old");
      const index = new LivePlanIndex({ planDir });
      index.refresh(store);
      const top = maxTextId(store);
      store.db.run("DELETE FROM message_text WHERE id > ?", [top - 2]);
      moreRefs(store, "del-top-new-session", OVERSTEP_SLUG, 4, "new");
      // Two of the four new rows took ids at or under the old watermark.
      expect(maxTextId(store)).toBe(top + 2);
      index.refresh(store);
      expect(plain(index.corpus()!.refs)).toEqual(fullJoin(store, index));
    } finally {
      store.close();
    }
  });

  // A DELETE FROM ANOTHER CONNECTION MID-CALL, landing after the check and
  // before the new watermark is read. One read snapshot keeps it out of this
  // call's watermark, so the next call's check sees the count drop.
  test("a hand delete landing between the check and the MAX read is caught", () => {
    const planDir = writePlanDir(join(root, "del-race"));
    const path = join(root, "del-race.db");
    const store = new SqliteStore(path, { host: "mini" });
    const other = new Database(path);
    other.exec("PRAGMA busy_timeout = 5000;");
    try {
      seedPlanStore(store);
      moreRefs(store, EXEC, SLATED_SLUG, 3, "race");
      moreRefs(store, "del-race-top-session", OVERSTEP_SLUG, 1, "top");
      const index = new LivePlanIndex({ planDir });
      index.refresh(store);
      moreRefs(store, "del-race-new-session", OVERSTEP_SLUG, 1, "new");
      const query = store.db.query.bind(store.db);
      let fired = 0;
      store.db.query = ((sql: string) => {
        if (sql.includes("COALESCE(MAX(id), 0)") && fired++ === 0)
          other.run(`DELETE FROM message_text WHERE uuid LIKE '${EXEC}-race%'`);
        return query(sql);
      }) as typeof store.db.query;
      index.refresh(store);
      expect(fired).toBeGreaterThan(0);
      index.refresh(store);
      expect(plain(index.corpus()!.refs)).toEqual(fullJoin(store, index));
    } finally {
      other.close();
      store.close();
    }
  });

  // The full read stops at the MAX(id) the watermark names, so a row past it
  // is left to the next call's range read rather than counted by both.
  test("a full read is capped at the watermark it returns", () => {
    const store = new SqliteStore(join(root, "cap.db"), { host: "mini" });
    try {
      seedPlanStore(store);
      const caps: (number | undefined)[] = [];
      const planPathRows = store.planPathRows.bind(store);
      store.planPathRows = (opts = {}) => {
        caps.push(opts.upToId);
        return planPathRows(opts);
      };
      const read = store.planPathRowsSince(null);
      expect(read.full).toBe(true);
      expect(caps).toEqual([read.watermark.id]);
      expect(read.watermark.id).toBe(maxTextId(store));
    } finally {
      store.close();
    }
  });

  test("a non-paths row above the watermark naming a plan is not a ref", () => {
    const planDir = writePlanDir(join(root, "kind"));
    const store = new SqliteStore(join(root, "kind.db"), { host: "mini" });
    try {
      seedPlanStore(store);
      const index = new LivePlanIndex({ planDir });
      index.refresh(store);
      store.upsertText({
        sessionId: EXEC,
        uuid: `${EXEC}-prose`,
        kind: "assistant",
        project: "/Users/rune/source/private/claude-usage",
        timestamp: "2026-08-15T05:00:00.000Z",
        text: `Users rune source private mimir plans ${SLATED_SLUG.replace(/-/g, " ")} mdx`,
      });
      moreRefs(store, "kind-top-session", OVERSTEP_SLUG, 1, "top");
      index.refresh(store);
      expect(plain(index.corpus()!.refs)).toEqual(fullJoin(store, index));
    } finally {
      store.close();
    }
  });
});
