// WHICH PLAN A RUNNING SESSION IS EXECUTING — the live strip's derivation.
//
// `src/plans.ts` is the pure join (browser-safe, no store, no fs) and
// `src/plandir.ts` reads the mimir directory. This module is the third piece:
// the one that holds STATE — a warm corpus attribution refreshed on the ingest
// tick, the per-slug leg grouping built off it, and the latched rule-2 gate —
// and answers one question per live session, cheaply enough for a 10-second
// poll.
//
// THE FRESHNESS CONTRACT IS ONE CLOCK. Everything the strip renders — the plan
// identity, the step, the round, the legs — is derived from `messages`,
// `message_text`, `session_meta` and `agent_links`, all of which are written by
// transcript INGEST. There is no hook path for any of it: the Task
// `description` a round label comes from reaches the hook layer only as a
// transient `toolSummary`. So the strip is at most one plans refresh old —
// every `plansEveryNTicks`-th ingest tick (default 5, about 5 minutes on the
// shipping host's `--interval 1`), longer under a shed — and refreshing it on
// the 10-second poll instead would spend far more work to display the same
// answer. That is why `refresh` is called from `tick` in `src/server.ts`, beside
// `warmWindowHourly`, and outside the roots guard for the same reason that one
// is: a pure remote receiver ingests nothing itself and is the host most
// dependent on the sync job's out-of-process writes.
//
// ABSENCE IS OFF, NEVER AN ERROR. No `planDir` in the config means no index, no
// refresh and `plan: null` on every session — mimir lives on the mini and macpro
// is producer-only, so this surface is a per-host fact. A refresh that throws is
// logged and dropped: a stale strip is a small wrong, and taking the ingest loop
// down over a wiki directory is a large one.

import { PlanDirCache } from "./plandir";
import type { PlanCorpus } from "./planrollup";
import {
  attributeSessions,
  buildLegs,
  accumulatePlanRefs,
  finalizePlanRefs,
  muninnPlanUrl,
  planAnchors,
  planSlugFromTitle,
  roundForSession,
  stepForSession,
  type DispatchLabel,
  type LivePlanStrip,
  type PlanAttribution,
  type PlanLeg,
  type PlanRecord,
  type PlanRef,
  type PlanRefAccumulator,
} from "./plans";
import type { PlanPathWatermark, SqliteStore } from "./store";

/**
 * The store surface the index reads. Named so a test can hand it a fake — and
 * NARROW ON PURPOSE.
 *
 * `sessionPromptTitle` (the single-session lookup) is deliberately NOT in it.
 * It was, while a session could be resolved on its own outside the batch; that
 * per-session path was the one an ingest tick landing mid-poll pushed every row
 * onto. Leaving it out makes "this index never asks the database about one
 * session's title" a type error rather than a promise.
 */
export type PlanLiveStore = Pick<
  SqliteStore,
  | "planPathRowsSince"
  | "sessionPromptTitles"
  | "sessionsFirstPrompt"
  | "planSessionAggregates"
  | "planDispatches"
  | "sessionsWithImplementerDispatch"
>;

/**
 * How long the tick's ATTRIBUTION refresh may take before the tick log says so.
 *
 * Its own budget, not the rollup's: borrowing `PLAN_ROLLUP_BUDGET_MS` for this
 * term meant a refresh could go 8× slow and the line would blame the rollup's
 * budget (observed: "index 750 ms, rollup 371 ms, OVER the 500 ms budget").
 *
 * **1,100 ms, re-baselined 2026-09-05. The old "~1.6× the steady state" rule is
 * retired**, along with the 150 ms it produced. Two things broke it. The steady
 * state moved — p50 90 ms when 150 was chosen, 221 ms now (2.5×), on a corpus
 * that grew from 178 plans to 210. And the distribution turned out to be
 * BIMODAL, not jittery around a p50: over the last 1,440 `[plans]` lines
 * (2026-09-04T10:24Z → 2026-09-05T10:25Z, one line per 60 s tick) this term ran
 * p50 221 / p90 1,053 / p95 1,097 / p99 1,633 / max 4,414 ms. A ratio-of-p50
 * rule cannot bound that: any multiple small enough to catch the slow mode
 * fires on the fast one all day.
 *
 * **The rule that replaced it: pick the PAIR so the JOINT print rate is under
 * 100 lines a day.** Joint, because one line carries both terms and either one
 * crossing prints it, so neither budget can be chosen alone. Measured over that
 * same day, 1,100 here with 1,450 in `PLAN_ROLLUP_BUDGET_MS` prints **80
 * lines/day** (73 overruns + 7 counts-changed) — against 1,440/day at the
 * retired 150/500, and 114/day at the literal p95 pair (1,090/1,174), which is
 * why the p95s themselves were not the answer. 1,100 is ≈5× today's 221 ms p50
 * and ≈12× the ~90 ms this docstring used to quote.
 *
 * **Log-derived, and that sample is self-censoring.** `planTickLine` prints only
 * on an overrun, a counts change or a failure, so the log is a sample of the
 * ticks that printed — usable for this measurement only because at 150/500
 * every tick was an overrun, i.e. the sample WAS the population. It will not be
 * after this change. The re-derivation is a follow-up off
 * `claudeusage_tick_stage_seconds{stage="plans"}`, which ships with this pair
 * and is not self-censoring, once it has a day of data.
 *
 * The BOOT refresh is documented expected-high, and a DISTRIBUTION rather than
 * bounds because what dominates it is the page cache and whatever else the
 * machine is doing.
 *
 * **HOW A BOOT LINE IS IDENTIFIED IN THE LOG**, because fix round 1 got this
 * wrong and measured the next tick instead. The boot `[plans]` line is printed
 * SYNCHRONOUSLY inside `startServer` — the first tick runs before it returns —
 * and `main.ts` prints its `Claude Usage dashboard on …` banner only after that
 * `await` resolves. So a boot line is the LAST `[plans]` line BEFORE a banner,
 * never the first one after it; the first line after the banner is the process's
 * SECOND tick. The discriminator, if the ordering is ever in doubt, is in
 * `planTickLine` itself: it suppresses both budget notes on `s.boot`, so a line
 * carrying one is not a boot line (pinned in `test/server.test.ts`). Over the
 * whole log, 0 of the 75 lines the before-the-banner rule picks carry a note,
 * against 61 of the 76 the after-the-banner rule picks.
 *
 * Over those 75 boots (2026-08-14 to 2026-09-05, a corpus growing 177 -> 210
 * plan files; re-derived 2026-09-05):
 *
 *   index : min 104  p50 165  p75 567  p90 915  p95 1,260  max 10,851
 *   rollup: min 379  p50 430  max 2,294
 *
 * 5 of the 75 cross the 1,100 ms index budget and 2 cross the 1,450 ms rollup
 * budget — which is what the exemption is for. The p50 is BELOW the 221 ms
 * steady state above, and that is a sampling artefact rather than a finding: the
 * boots span three weeks of corpus growth while the steady-state p50 is the last
 * 24 hours at 210 plans. On a like-for-like footing the last 15 boots
 * (2026-09-01 onward) run 206-1,571 ms with a median of 399. The three fastest
 * of the 75 — 104, 105 and 106 ms — are restarts a minute or two apart on
 * 2026-08-14 and 2026-08-15, with the page cache still warm from the process
 * just killed. The exemption is applied by the caller, not by this constant.
 *
 * **Since the refs went incremental (2026-11-24) only a FULL RESCAN comes near
 * it**: ~780-880 ms median on a copy of the production db against ~45 ms for
 * the incremental steady state. The 221 ms the derivation above starts from was
 * a full refresh; a budget line now mostly means a rescan (first refresh, slug
 * set change, failed watermark check) or a busy machine. Not re-derived.
 */
export const PLAN_INDEX_BUDGET_MS = 1_100;

export interface LivePlanIndexOptions {
  /** The mimir `plans/` directory. Absent/empty turns the whole surface off. */
  planDir?: string | null;
  /** muninn's base URL, for the reader link. Absent means a strip with no link. */
  muninnUrl?: string | null;
}

/**
 * The warm plan index: refreshed on the ingest tick, read per live session.
 *
 * ONE INSTANCE PER SERVER, built in `startServer` and shared by the tick and the
 * `/api/live` handler — the same shape `AgentProseReader` has, and for the same
 * reason: the caches are the object.
 */
export class LivePlanIndex {
  private readonly planDir: string | null;
  private readonly muninnUrl: string | null;
  private readonly dirCache = new PlanDirCache();

  private plans: PlanRecord[] = [];
  private bySlug = new Map<string, PlanRecord>();
  private slugs: string[] = [];
  /**
   * session -> the plans its tool paths named, strongest first. Held as well as
   * the attribution below because the strip's gate needs the two signals APART:
   * `attributeSessions` resolves them against each other, and the shipped rule
   * asks whether they agree.
   */
  private refs = new Map<string, PlanRef[]>();
  /** session -> its plan, over the whole corpus (`attributeSessions`' rules). */
  private attribution = new Map<string, PlanAttribution>();
  /**
   * THE INCREMENTAL HALF of `refs`: the running counts, the highest
   * `message_text` id folded into them, and the slug set they were matched
   * against. A refresh reads only rows above `watermark`, and rescans from zero
   * on the first refresh, on a changed slug set (a plan added, renamed, archived
   * or deleted — macpro's plans often arrive by a later mimir pull, after their
   * rows were scanned), and when the table no longer matches the watermark (a
   * hand delete, a reused id, another database — `planPathRowsSince` checks).
   */
  private refAcc: PlanRefAccumulator = new Map();
  private watermark: PlanPathWatermark | null = null;
  private indexedSlugs = "";
  private sessionsBySlug = new Map<string, string[]>();
  /**
   * The rule-2 gate, LATCHED PER SESSION and only in the direction that matters:
   * a `true` is never re-queried (a session that dispatched an implementer half
   * an hour ago still did), a `false` is dropped on every refresh so a campaign
   * that has just launched its first executor picks the strip up on the next
   * plans refresh (`plansEveryNTicks`). Latching the negative would make the gate a race against the first
   * dispatch; not latching the positive would make it a query per session per
   * poll for an answer that cannot change.
   *
   * PRUNED TO THE LIVE SET whenever that set changes (`observeLive`), which is
   * what keeps the positives from accumulating for the life of a process that
   * runs for weeks — the discipline `saidMemo` and `planMemo` follow in
   * `routes.ts`, and the same argument: the map's only readers are live sessions,
   * so an entry for a session nobody is asking about is a leak and nothing else.
   * A session that comes back costs one batched query, not a permanent row.
   */
  private gate = new Map<string, boolean>();

  /**
   * THE SNAPSHOT THE LAST POLL RESOLVED, and the live-set signature it was built
   * from.
   *
   * The index's own state is MUTABLE — `refresh` replaces all of it, on the
   * ingest tick, which is synchronous and can run at any await. So a poll does
   * not read
   * this state as it goes: `observeLive` freezes what it needs into a
   * `PlanPollSnapshot` synchronously, and the row loop reads only that. The
   * snapshot below is kept solely so that a poll whose set and generation have
   * not moved gets the SAME object back and inherits its caches (see
   * `observeLive`); a refresh drops it, and any poller still holding a reference
   * keeps rendering the universe it opened with.
   */
  private snapshot: PlanPollSnapshot | null = null;
  private liveKey = "";

  /**
   * Bumped by every successful refresh — the first half of a snapshot's `key`.
   */
  private generation = 0;
  /** Bumped whenever the live set moves — the second half of a snapshot's `key`. */
  private liveGeneration = 0;
  /**
   * How long the last refresh took — read by the tick log (`src/server.ts`),
   * which is the one place this term is visible at all: the tick's own duration
   * (`ingestStats.lastDurationMs`) is taken BEFORE the warm calls run, so a
   * regression in here would not move the ingest gauge by a millisecond.
   */
  lastDurationMs: number | null = null;

  constructor(opts: LivePlanIndexOptions = {}) {
    this.planDir = opts.planDir || null;
    this.muninnUrl = opts.muninnUrl || null;
  }

  /**
   * Is a plan directory CONFIGURED? Deliberately not "is the surface usable" —
   * a configured directory that is missing or empty answers true here and null
   * to every lookup, which is the right shape for the caller this exists for
   * (the tick, deciding whether the host has the feature at all, and the tick
   * log, which stays silent on a host that has no plans directory).
   */
  get configured(): boolean {
    return this.planDir !== null;
  }

  /** How many plan files the last refresh read — the tick log's first count. */
  get planCount(): number {
    return this.plans.length;
  }

  /** How many sessions the last refresh attributed — the tick log's second count. */
  get attributedCount(): number {
    return this.attribution.size;
  }

  /**
   * THE WARM CORPUS, handed to the plan ROLLUP (`src/planrollup.ts`) on the same
   * tick that built it — the plan files, their slugs, and the session→plan map.
   *
   * It exists so there is ONE attribution on the host. The rollup could read the
   * directory and run the anchored match itself, and then a second
   * `PlanDirCache`, a second 152k-row scan and a second answer to "which plan is
   * this session on" would be a minute apart from these — the live strip saying
   * `leg 2 of 2` about a plan whose page says three. Null when the surface is
   * off (no `planDir`) or the directory held no plan files at the last refresh,
   * which is the same "absence is off" rule the rest of this module follows.
   *
   * WHERE THE TWO CAN STILL DIFFER, stated precisely because "they cannot
   * disagree" would be too strong. The rollup EXTENDS this map (into its own
   * copy — this one is never mutated) with title attributions for sessions the
   * ledger names as merging and this map has never seen, so a plan's page can
   * count a leg the strip does not know about. And a live session attributed
   * between two ticks moves the leg universe for both readers at different
   * instants: they can disagree by one leg until the next plans refresh, every
   * `plansEveryNTicks`-th tick (about 5 minutes at the default 5). What is ruled out is the thing worth ruling out — a SECOND
   * attribution, computed by different code, disagreeing about which plan a
   * session is on and staying wrong indefinitely.
   *
   * The maps are handed out BY REFERENCE and are safe to hold: `publish`
   * replaces all of this state wholesale and never mutates it in place, so a
   * reader keeps a consistent snapshot of the refresh it read.
   */
  corpus(): PlanCorpus | null {
    if (!this.planDir || !this.plans.length) return null;
    // `refs` RIDES ALONG rather than being recomputed downstream, for the same
    // reason the attribution does: it is the map the attribution was resolved
    // FROM, and the rollup's shared-session marker is a statement about that
    // resolution ("this session also cleared the bar on another plan"). Derived
    // a second time from a second scan it could disagree with the very
    // attribution it annotates.
    return {
      plans: this.plans,
      slugs: this.slugs,
      attribution: this.attribution,
      refs: this.refs,
    };
  }

  /**
   * Rebuild the corpus attribution. Called from the ingest tick, never from a
   * request.
   *
   * TWO COSTS SINCE THE REFS WENT INCREMENTAL (2026-11-24, a copy of the
   * production db, 302 plans, 443k `message_text` rows): an incremental refresh,
   * the steady state, is ~45-50 ms median (47-51 ms measured with the watermark
   * check, whose two watermark reads cost ~6.5 ms of it); a full rescan is
   * ~780-880 ms median, and runs on the first refresh, on a changed slug set
   * and when the watermark check fails. The
   * anchored match over every narrowed `paths` row is most of a rescan, and the
   * incremental pass is what skips it. The p50 221 ms the docs quoted before
   * (2026-09-05, the last 1,440 `[plans]` lines, 210 plan files) was a full
   * refresh on a smaller corpus; `PLAN_INDEX_BUDGET_MS` still owns that
   * distribution. Both are off the 10 s poll, which is why it does not ride it.
   *
   * THE FIRST REFRESH IN A PROCESS IS NOT THAT NUMBER, and it is the one that
   * runs on the BOOT tick, before the server has served anything: it parses
   * every plan file (the mtime cache starts empty, so an unchanged `plans/`
   * directory costs a `readdir` and ~210 `stat`s only from the second refresh
   * on) and pays whatever the OS page cache is missing. Over the 75 boots in the
   * deployed server's log (re-derived 2026-09-05 in fix round 2, off the last
   * `[plans]` line BEFORE each startup banner — see `PLAN_INDEX_BUDGET_MS`,
   * which owns the identification rule and the full distribution): median
   * 165 ms, and a TAIL that the old "roughly 0.1-1 s" range did not admit —
   * 3,364 ms next-worst and 10,851 ms worst, on a machine that was busy. It is
   * on the tick and inside the try/catch either way, so the cost lands on ingest
   * and never on a request. The p50 above is the steady state on today's corpus
   * and this one is three weeks of a growing one, so the two are not a
   * like-for-like pair; the boot's TAIL is what the exemption exists for.
   *
   * NO PLAN FILES MEANS NO CORPUS QUERY. A configured directory that is missing
   * or empty used to scan all 281k text rows once a minute for as long as the
   * dashboard ran, to build an attribution against zero slugs that `agreedSlug`
   * could only ever answer null from. It is not the "off" case — that is
   * `planDir` absent — it is the one a fresh checkout, a renamed wiki or an
   * unmounted volume puts the host in, silently and for as long as nobody looks.
   */
  refresh(store: PlanLiveStore): void {
    if (!this.planDir) return;
    const startedMs = Date.now();
    try {
      const plans = this.dirCache.read(this.planDir);
      if (!plans.length) {
        this.publish([], new Map(), new Map());
        this.lastDurationMs = Date.now() - startedMs;
        return;
      }
      const slugs = plans.map((p) => p.slug);
      const slugKey = [...slugs].sort().join("\n");
      const read = store.planPathRowsSince(slugKey === this.indexedSlugs ? this.watermark : null);
      const acc = read.full ? new Map() : this.refAcc;
      accumulatePlanRefs(acc, read.rows, planAnchors(slugs));
      this.refAcc = acc;
      this.watermark = read.watermark;
      this.indexedSlugs = slugKey;
      const refs = finalizePlanRefs(acc);
      // TITLES ONLY FOR SESSIONS THAT REFERENCED A PLAN AT ALL, which is a
      // deliberate narrowing of `attributeSessions`' title signal and the one
      // place this index is smaller than the historical join: reading all 18,431
      // stored titles to find the 83 that name a slug (2026-08-14) would be a
      // table scan per tick. What it can miss is a session that named a plan in its
      // opening prompt and then never opened the file — and the LIVE case
      // recovers exactly that, per session, in `observeLive`. What it must not miss
      // is the conflict resolution (title vs. a stronger path argmax), and it
      // does not: any session with path rows is in this map.
      const titles = store.sessionPromptTitles([...refs.keys()]);
      const attribution = attributeSessions({ refs, titles, slugs });

      const sessionsBySlug = new Map<string, string[]>();
      for (const [sessionId, a] of attribution) {
        const list = sessionsBySlug.get(a.slug) ?? [];
        list.push(sessionId);
        sessionsBySlug.set(a.slug, list);
      }

      this.publish(plans, refs, attribution, sessionsBySlug);
      this.lastDurationMs = Date.now() - startedMs;
    } catch (err) {
      // The strip going stale must never take the ingest loop with it — same
      // rule `warmWindowHourly` and the weekly-gauge sample follow on this tick.
      console.error("plan index refresh failed:", err);
    }
  }

  /**
   * Swap in a new warm state — the only place `generation` moves, so that every
   * cache derived from it is dropped in one statement and none can outlive it.
   */
  private publish(
    plans: PlanRecord[],
    refs: Map<string, PlanRef[]>,
    attribution: Map<string, PlanAttribution>,
    sessionsBySlug = new Map<string, string[]>(),
  ): void {
    this.plans = plans;
    this.slugs = plans.map((p) => p.slug);
    this.bySlug = new Map(plans.map((p) => [p.slug, p]));
    this.refs = refs;
    this.attribution = attribution;
    this.sessionsBySlug = sessionsBySlug;
    // The live set is resolved AGAINST this state (titles and path refs both
    // move with it), so it is re-resolved by the next `observeLive` rather than
    // carried across the swap. Dropping the reference is all this does: a poll
    // that is mid-flight holds its own and finishes against the state it opened
    // with, which is the whole point of handing one out.
    this.liveKey = "";
    this.snapshot = null;
    for (const [id, ok] of [...this.gate]) if (!ok) this.gate.delete(id);
    this.generation++;
  }

  /**
   * Name the sessions the payload being built holds, resolve all of them at
   * once, and hand back an IMMUTABLE snapshot of the answer — called by
   * `/api/live` before its row loop, once per poll.
   *
   * THE SNAPSHOT IS THE FIX FOR A RACE, not a convenience. `/api/live` names its
   * live set, then AWAITS the per-agent sentence read before its row loop, and
   * the ingest tick is synchronous and runs at that await (a `setTimeout` chain
   * since `startTickLoop`, and the timer it is armed on changes nothing here).
   * While this index answered out of its own mutable fields, that tick's
   * `refresh` dropped the live set the poll had just resolved: every row then
   * took the per-session fallback the batch exists to replace, and rendered a
   * leg universe that had grown underneath it. Two concurrent pollers did the
   * same to each other with no tick involved — the second one's `observeLive`
   * reshaped the first one's rows mid-payload. Freezing the answer here, at call
   * time and synchronously, makes both impossible by construction rather than by
   * a comment promising there are no awaits in the loop.
   *
   * WHAT IS FROZEN is exactly what the row loop reads: this poll's resolved
   * slugs, plus the warm state they were resolved against (`bySlug`,
   * `attribution`, `sessionsBySlug` — all replaced wholesale by `publish`, never
   * mutated in place, so a captured reference stays valid forever). A tick
   * landing mid-poll therefore affects the NEXT poll and nothing else.
   *
   * THE POINT OF THE BATCH IS AGREEMENT, and it is unchanged. The leg count is a
   * property of the PLAN, and a session the warm corpus attribution has not seen
   * yet (its title was harvested between two ticks) is still a leg of it.
   * Resolving the whole set at once makes the leg universe one fact per payload,
   * instead of `leg 2 of 2` and `leg 3 of 3` in one response.
   *
   * AN UNCHANGED SET AT AN UNCHANGED GENERATION RETURNS THE SAME OBJECT, caches
   * and all, which is what makes the 10 s poll free between two ingest ticks: a
   * string compare, and then map lookups for every row.
   */
  observeLive(store: PlanLiveStore, sessionIds: readonly string[]): LivePlanSnapshot {
    // The count leads so that an EMPTY payload has a key of its own: `""` is the
    // pre-first-poll state, and a host whose last session ended has to reach the
    // prune below rather than read as "nothing has changed".
    const key = `${sessionIds.length}|${[...sessionIds].sort().join(" ")}`;
    if (key === this.liveKey && this.snapshot !== null) return this.snapshot;
    // `liveKey` is assigned TOGETHER WITH `snapshot` at the end, never before the
    // queries: a throw in between (SQLITE_BUSY against the WAL writer) would
    // otherwise leave the key pointing at this set while the cached snapshot
    // still holds the previous set's universe — and every later poll with this
    // set would take the fast path above into those wrong numbers until the
    // next ingest tick.
    this.liveGeneration++;
    // The gate map's only readers are live sessions — see `gate`.
    const beating = new Set(sessionIds);
    for (const id of [...this.gate.keys()]) if (!beating.has(id)) this.gate.delete(id);
    const liveSlug = new Map<string, string | null>();
    const legless = new Set<string>();
    if (this.planDir && this.plans.length && sessionIds.length) {
      // AT MOST THREE BATCHED QUERIES, cheapest first, so the gate is asked
      // only about sessions the title-or-first-prompt and path signals agree on.
      // The first prompt is read only where the title names no plan and a path
      // ref exists (rule 2 rejects every other session without it).
      const titles = store.sessionPromptTitles([...sessionIds]);
      const titleSlug = new Map(
        sessionIds.map((id) => [id, planSlugFromTitle(titles.get(id), this.slugs)] as const),
      );
      const prompts = store.sessionsFirstPrompt(
        sessionIds.filter((id) => this.refs.has(id) && titleSlug.get(id) === null),
      );
      const agreed = (id: string) =>
        this.agreedSlug(titleSlug.get(id) ?? null, prompts.get(id) ?? null, id);
      const candidates = sessionIds.filter((id) => agreed(id) !== null);
      const unlatched = candidates.filter((id) => this.gate.get(id) === undefined);
      if (unlatched.length) {
        const yes = store.sessionsWithImplementerDispatch([...unlatched]);
        for (const id of unlatched) this.gate.set(id, yes.has(id));
      }
      for (const id of sessionIds) {
        const slug = this.gate.get(id) ? agreed(id) : null;
        liveSlug.set(id, slug);
        // Found through the first prompt and absent from the corpus under this
        // slug: `/api/plans` never counts it, so neither may the strip.
        if (slug !== null && titleSlug.get(id) === null && this.attribution.get(id)?.slug !== slug) {
          legless.add(id);
        }
      }
    }
    this.snapshot = new PlanPollSnapshot({
      key: `${this.generation}:${this.liveGeneration}`,
      muninnUrl: this.muninnUrl,
      bySlug: this.bySlug,
      attribution: this.attribution,
      sessionsBySlug: this.sessionsBySlug,
      liveSlug,
      legless,
    });
    this.liveKey = key;
    return this.snapshot;
  }

  /**
   * THE TWO CHEAP HALVES OF THE SHIPPED IDENTIFICATION RULE: the DB title names
   * a plan AND the strongest anchored path match names the same one. The third
   * half — an implementation-class dispatch — is asked separately in
   * `observeLive`, because it is the expensive one and is worth asking only
   * about a session these two already agree on.
   *
   * THE RULE AS SHIPPED IS THE PLAN'S OWN SKIP TRIGGER, FIRED. The design was
   * "the DB title, else the strongest anchored path match gated on an
   * implementation-class dispatch", with a hand-check of the last ten campaign
   * sessions as the condition: *if rule 2 misidentifies the plan on any of them,
   * ship the strip gated to sessions where rules 1 and 2 AGREE, and accept the
   * reduced coverage.* It misidentified one, so this is the gated rule.
   *
   * THE SESSION THAT FIRED IT: `8411ef45`, a muninn session whose own subject was
   * a review of the `/fable-orchestrate` skill. It read
   * `plans/muninn-share-summary.mdx` six times — while WRITING it and composing
   * the handover prompt for its next slice — and dispatched an
   * `opus-implementer` at work that landed elsewhere. Rule 2 alone calls it a leg
   * of the share-summary campaign; the three sessions that actually executed that
   * plan are `3faa1d1c`, `4fa6e99c` and `f2529a6c`. The strip would have said
   * "PR n · round r" about a plan the session was authoring, which is the plan's
   * own stop trigger ("a wrong attribution is worse than no page") in the one
   * place it is most visible.
   *
   * SO THE STRIP NEEDS BOTH SIGNALS TO NAME THE SAME PLAN:
   *
   * 1. The **DB** title (`session_meta.title`) names a plan — explicitly not
   *    `/api/live`'s composite `title`, which puts Claude Code's auto-generated
   *    `sessionName` first. This is the half that says the session was STARTED to
   *    work this plan, and it is the half the misidentifying session lacked.
   *    A title that names no plan falls back to the session's FIRST PROMPT
   *    (`sessionsFirstPrompt`), live only — `refresh` does not read it. Why, and
   *    what it measured: docs/live-sessions.md, "first-prompt fallback".
   * 2. ...and the strongest ANCHORED `paths` match names the same one — the half
   *    that says the session actually opened the file.
   * 3. ...and the session has dispatched an implementation-class subagent
   *    (the `gate` map) — the half that separates executing from reading.
   *
   * THE PRICE, MEASURED RATHER THAN GUESSED (2026-08-14, production corpus): 34
   * SESSIONS of the corpus's 18,655 have ever dispatched an implementer; the
   * ungated rule identifies a plan for 34 of them and this one for 12.
   * Twenty-two lose their strip to a prose opening prompt (`"This repo proves a
   * bit hard to work in…"`) or to a title truncated at `SESSION_TITLE_MAX` before
   * the path. That is the trade the trigger names, and it is the safe direction:
   * every one of the 12 is a session that both named the plan and worked it.
   *
   * NO `PLAN_MIN_PATH_REFS` HERE, deliberately. The three-reference threshold is
   * what makes the path signal safe ALONE; corroborated by the title it is
   * already the second witness, and requiring three reads as well would drop a
   * campaign's first hour — its most valuable moment on this panel — for no
   * evidence gained. The threshold still governs the corpus attribution that the
   * leg grouping is built from (`refresh`), which is where it belongs.
   */
  private agreedSlug(
    titleSlug: string | null,
    firstPrompt: string | null,
    sessionId: string,
  ): string | null {
    const fromTitle = titleSlug ?? planSlugFromTitle(firstPrompt, this.slugs);
    if (fromTitle === null) return null;
    const fromPath = this.refs.get(sessionId)?.[0] ?? null;
    if (fromPath === null || fromPath.slug !== fromTitle) return null;
    return this.bySlug.has(fromTitle) ? fromTitle : null;
  }
}

/**
 * ONE POLL'S FROZEN ANSWER — the only thing `/api/live`'s row loop reads about
 * plans.
 *
 * Handed out by `observeLive` and IMMUTABLE in everything that decides an
 * answer: which sessions the payload holds, which plan each of them resolved to,
 * and the warm corpus state they were resolved against. The two maps inside are
 * caches of work that is a pure function of those inputs, so a snapshot's answer
 * for a session never changes once given.
 *
 * WHY THIS IS AN OBJECT AND NOT INDEX STATE. The ingest tick is synchronous —
 * whichever timer arms it — and `/api/live` awaits the per-agent sentence between
 * naming its live set and rendering its rows. A tick landing at that await used
 * to drop the resolved set out from under the loop: every row fell back to the
 * per-session path the batch exists to replace, and the leg universe grew
 * mid-payload. Two browsers polling 10 s apart did the same to each other with
 * no tick involved. A snapshot cannot be reshaped by either, and does not need a
 * comment promising the loop stays await-free.
 */
export interface LivePlanSnapshot {
  /**
   * The warm generation and the live set this snapshot froze — stable for as
   * long as the object is, which is what makes it usable as a cache key.
   */
  readonly key: string;
  /**
   * This session's strip, or null. Null for a session OUTSIDE the poll's live
   * set too, with no query: the snapshot is the universe, and a caller asking
   * about a row it did not name is a bug rather than a case to serve.
   */
  strip(store: PlanLiveStore, sessionId: string): LivePlanStrip | null;
}

class PlanPollSnapshot implements LivePlanSnapshot {
  readonly key: string;
  private readonly muninnUrl: string | null;
  private readonly bySlug: ReadonlyMap<string, PlanRecord>;
  private readonly attribution: ReadonlyMap<string, PlanAttribution>;
  private readonly sessionsBySlug: ReadonlyMap<string, readonly string[]>;
  /** Every observed session's answer: a slug, or an explicit null. */
  private readonly liveSlug: ReadonlyMap<string, string | null>;
  /** Strip sessions the corpus attribution does not count as a leg — see `liveBySlug`. */
  private readonly legless: ReadonlySet<string>;
  /**
   * The same thing inverted — the extra legs a plan has that the warm corpus
   * attribution has not seen yet, because their titles were harvested between
   * two ticks: the next refresh reads that title and counts the leg too.
   *
   * `legless` SESSIONS ARE NOT IN HERE. A session found only through its first
   * prompt is one the corpus never reads that way, so no later tick counts it
   * (c5000e3d on 2026-10-18: two path refs, under `PLAN_MIN_PATH_REFS`).
   * Folding it in made its siblings say `leg 2 of 5` while `/api/plans` said
   * 4 legs, for good; its own strip shows no leg instead.
   *
   * FOLDED GHOSTS ARE IN HERE, DELIBERATELY. `/api/live` names its whole live
   * set, ghosts included, and the row loop then throws a folded row's strip away
   * (a folded block is one quiet line). What it does NOT throw away is the
   * ghost's membership of its plan's leg universe — and that is right rather
   * than sloppy: a ghost is a real session that really worked the plan, the
   * corpus attribution will count it as a leg the moment the next plans refresh
   * runs anyway, and excluding it would make `leg 2 of 3` become `leg 2 of 2` because
   * a sibling session's tab went quiet for half an hour. The cost is bounded and
   * already paid before this point: one batched `sessionPromptTitles` entry and one
   * batched gate query per ghost in `observeLive`. What a ghost does not pay is
   * the per-session `planDispatches` — the row loop's `folded` check runs above
   * `strip`, so no ghost ever reaches `compute`.
   */
  private readonly liveBySlug = new Map<string, string[]>();
  /**
   * Legs per SLUG — not per (slug, caller). The key used to carry the ASKING
   * session and fold in only that one, so `/api/live` reported `leg 2 of 2` and
   * `leg 3 of 3` about the same plan in the same response. One entry per plan
   * per snapshot is one answer per plan.
   */
  private readonly legsCache = new Map<string, PlanLeg[]>();
  /**
   * The per-session memo. It lives HERE rather than in `routes.ts` because a
   * memo keyed on a snapshot is a memo that cannot outlive the state it was
   * computed from, and because its size is bounded by construction: the snapshot
   * is rebuilt whenever the live set moves, so an entry for a session nobody is
   * asking about cannot accumulate and there is nothing to prune.
   */
  private readonly strips = new Map<string, LivePlanStrip | null>();

  constructor(o: {
    key: string;
    muninnUrl: string | null;
    bySlug: ReadonlyMap<string, PlanRecord>;
    attribution: ReadonlyMap<string, PlanAttribution>;
    sessionsBySlug: ReadonlyMap<string, readonly string[]>;
    liveSlug: ReadonlyMap<string, string | null>;
    legless: ReadonlySet<string>;
  }) {
    this.key = o.key;
    this.muninnUrl = o.muninnUrl;
    this.bySlug = o.bySlug;
    this.attribution = o.attribution;
    this.sessionsBySlug = o.sessionsBySlug;
    this.liveSlug = o.liveSlug;
    this.legless = o.legless;
    for (const [sessionId, slug] of o.liveSlug) {
      if (slug === null || o.legless.has(sessionId)) continue;
      this.liveBySlug.set(slug, [...(this.liveBySlug.get(slug) ?? []), sessionId]);
    }
  }

  strip(store: PlanLiveStore, sessionId: string): LivePlanStrip | null {
    // A session the poll never named answers null WITHOUT a memo entry — this
    // guard is what makes the bounded-by-construction claim above literally
    // true rather than dependent on the caller only asking about its own rows.
    if (!this.liveSlug.has(sessionId)) return null;
    const hit = this.strips.get(sessionId);
    if (hit !== undefined) return hit;
    const value = this.compute(store, sessionId);
    this.strips.set(sessionId, value);
    return value;
  }

  private compute(store: PlanLiveStore, sessionId: string): LivePlanStrip | null {
    const slug = this.liveSlug.get(sessionId) ?? null;
    if (slug === null) return null;
    const plan = this.bySlug.get(slug);
    if (!plan) return null;
    const labels = this.labelsFor(store, sessionId);
    const head = {
      slug: plan.slug,
      title: plan.title,
      url: muninnPlanUrl(this.muninnUrl, plan.slug),
      step: stepForSession(labels),
      total: plan.total,
      round: roundForSession(labels),
    };
    if (this.legless.has(sessionId)) return { ...head, leg: null, legs: null, handovers: null };

    const legs = this.legsFor(store, slug);
    const at = legs.findIndex((l) => l.sessionId === sessionId);
    // NOT IN THE LEG LIST is DEFENSIVE rather than a live case, and saying which
    // is the point: `buildLegs` drops a session with no `messages` rows (no span
    // to place), and the gate this session has already passed requires a
    // `messages` row carrying an `agent_id` — the dispatch. So a gated session
    // always has the aggregate. If that ever stops being true, the session is
    // still a leg (it is running), and counting it as the newest one is the
    // answer that does not renumber the legs before it.
    const leg = at === -1 ? legs.length + 1 : at + 1;
    const legCount = at === -1 ? legs.length + 1 : legs.length;

    return {
      ...head,
      leg,
      legs: legCount,
      handovers: legs.filter((l) => l.handover).length,
    };
  }

  /**
   * This plan's legs: the corpus attribution frozen into this snapshot, plus
   * every LIVE session this poll resolved to the same slug.
   *
   * A live session may not be in the corpus attribution yet (its path references
   * are ingested, the title that identifies it was harvested after the last
   * refresh), so the live set is folded in — otherwise a plan's FIRST session
   * would render "leg 0 of 0".
   *
   * `merges` and `dispatches` ARE NOT FETCHED, and the omission is bounded
   * rather than lazy: inside `buildLegs` those two feed `legRole` alone, which
   * labels a leg `build`/`plan`/`read`. The strip renders no role. What it does
   * render — the ordinal, the count and the handover count — is derived from the
   * session SPANS only, which are fetched. Fetching the ledger to compute a field
   * nothing displays is the ~265 ms term this route is not allowed to have.
   */
  private legsFor(store: PlanLiveStore, slug: string): PlanLeg[] {
    const hit = this.legsCache.get(slug);
    if (hit) return hit;
    const ids = new Set(this.sessionsBySlug.get(slug) ?? []);
    for (const id of this.liveBySlug.get(slug) ?? []) ids.add(id);
    const aggregates = store.planSessionAggregates([...ids]);
    const legs = buildLegs(
      [...ids].flatMap((id) => {
        const agg = aggregates.get(id);
        if (!agg) return [];
        const a = this.attribution.get(id);
        return [
          {
            sessionId: id,
            title: null,
            project: agg.project,
            host: agg.host,
            startedAt: agg.startedAt,
            endedAt: agg.endedAt,
            costUSD: agg.costUSD,
            totalTokens: agg.totalTokens,
            dispatches: {},
            labels: [],
            merges: 0,
            refs: a?.refs ?? 0,
            via: a?.via ?? ("path" as const),
          },
        ];
      }),
    );
    this.legsCache.set(slug, legs);
    return legs;
  }

  /**
   * This session's dispatch labels, newest last — the `step` and `round` source.
   *
   * ONE INDEXED QUERY PER SESSION WITH A STRIP, PER SNAPSHOT. The memo above is
   * what bounds it: a poll that changes neither the ingest generation nor the
   * live set gets the same snapshot object back from `observeLive` and never
   * reaches this method at all. That claim was FALSE until PR 2's fix round —
   * the memo key carried the session's newest row stamp, which moves on every
   * poll for exactly the sessions this is asked about, so a busy campaign
   * re-queried its labels every 10 seconds to render the two numbers the ingest
   * tick had already fixed.
   */
  private labelsFor(store: PlanLiveStore, sessionId: string): DispatchLabel[] {
    return store.planDispatches([sessionId]).flatMap((d) =>
      d.description === null ? [] : [{ at: d.at, agentType: d.agentType, description: d.description }],
    );
  }
}
