// ONE ROW PER PLAN — the `GET /api/plans` payload, and the warm state it is
// served from.
//
// `src/plans.ts` is the pure join, `src/plandir.ts` reads the mimir directory
// and `src/planlive.ts` holds the warm corpus attribution the ingest tick
// rebuilds. This module is the fourth piece: it takes that attribution, joins
// the shipping-pipeline ledger to it, and folds the result into the payload the
// plan page reads. It holds NO cache of its own beyond the finished payload —
// the plan files are read once per tick by `PlanDirCache` (in `planlive.ts`)
// and this module is handed the records.
//
// WHY THE WHOLE THING IS BUILT ON THE INGEST TICK. Its inputs are all
// ingest-written (`messages`, `message_text`, `session_meta`, `agent_links`,
// `pipeline_event`, `review_run`), so it is at most one tick stale — one MINUTE
// as deployed — and building it costs ~440 ms, which is not a number a request
// may pay. The same argument and the same call site as `warmWindowHourly` and
// `LivePlanIndex.refresh`: the first tick runs synchronously before the server
// answers anything, so the cold build lands in startup rather than in a request.
//
// TWO PROHIBITIONS THIS FILE EXISTS UNDER, both from the plan's route budget:
//
//   * NO `git` IN THE REQUEST PATH, and none on the tick either. A PR link needs
//     `owner/repo`, which `config.repoPaths` cannot supply (it maps a repo key to
//     a CHECKOUT PATH), so the link comes from a new `config.repoUrls` map and
//     from nowhere else. A repo with no entry renders an UNLINKED PR number; a
//     guessed `RuneLind/<dir>` URL is never emitted. Unlinked is the common case,
//     not the exceptional one — 49 of the corpus's 55 distinct merge repo keys
//     are checkout paths, and only 6 are already coordinates.
//   * EVERY COUNT IS A COUNT. This payload carries no percentage, which is what
//     keeps it compatible with `PIPELINE_PRECISION_BAR_MET` without restating
//     it: a client cannot render a compliance percentage off numbers that are
//     not there. `test/planrollup.test.ts` walks the whole payload and asserts
//     it.

import {
  attributeSessions,
  buildPlanRows,
  campaignCardData,
  hoursBetween,
  muninnPlanUrl,
  PLAN_ROUND_GAP_MIN,
  PLANS_MAX_DAYS,
  PLANS_WINDOW_CAVEAT,
  type CampaignCardData,
  type PlanAttribution,
  type PlanMerge,
  type PlanRecord,
  type PlanRef,
  type PlanRollupPr,
  type PlanRollupRow,
  type PlanRow,
  type PlanSessionFacts,
  type PlansPayload,
} from "./plans";
import { stripWorktree } from "./project";
import {
  PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED_DATE,
  PIPELINE_RULES_STANDARDIZED,
  PIPELINE_RULES_STANDARDIZED_DATE,
  buildPipelineLedger,
  repoAliasMap,
  type CampaignCard,
  type PipelineMerge,
  type LedgerPrNodeId,
  type LedgerExportedMerge,
  type PrHeadRef,
} from "./pipeline-ledger";
import { reworkSplit, type ReworkInput } from "./rework";
import type { CampaignCensusRow, CampaignUsage, SqliteStore } from "./store";
import { UNLINKED_AGENT } from "./store";
import { SessionAggregateMemo, type SessionMemoStore } from "./sessionmemo";

// ---------------------------------------------------------------- the window
//
// THE WINDOW CONSTANTS AND THE PAYLOAD TYPES LIVE IN `src/plans.ts` and are
// re-exported here. They moved for a bundle reason, stated at their declaration:
// this module value-imports `UNLINKED_AGENT` from `./store`, and PR 4's
// `src/plansview.ts` renders `PlansPayload` in a browser that has no
// `bun:sqlite`. Re-exported rather than relocated-and-forgotten so that every
// server-side importer — the route, the server, the tests — keeps reading one
// module for "the /api/plans payload".
export {
  PLANS_DEFAULT_DAYS,
  PLANS_MAX_DAYS,
  PLANS_WINDOW_CAVEAT,
  type CampaignCardData,
  type PlanRollupPr,
  type PlanRollupRow,
  type PlansPayload,
} from "./plans";

/**
 * The oldest window `/api/plans` will answer for is `PLANS_MAX_DAYS` — and,
 * because the default IS the maximum, that is the window the warm rollup is
 * built over.
 *
 * `/api/pipeline` clamps at 90 days for a reason that does not apply here: its
 * numbers are scored against gate phrases that did not exist before
 * `PIPELINE_RULES_STANDARDIZED`, so a year-long window reports 666 "silently
 * unreviewed" merges that are simply pre-rules. A PLAN is not scored — it is
 * counted — and a plan built in June is exactly the row this page exists to
 * show. So the default is the full corpus, and the ceiling is a bound on the
 * ledger read rather than a bound on meaning: ten years is longer than the
 * corpus and longer than this dashboard will run.
 */

/**
 * How long the tick's rollup refresh may take before the tick log says so.
 *
 * The ROLLUP's own budget. The attribution refresh beside it is bounded by
 * `PLAN_INDEX_BUDGET_MS` (`src/planlive.ts`), separately: one constant across
 * both let an 8×-slow index print a line blaming this number.
 *
 * **1,450 ms, re-baselined 2026-09-05, replacing 500.** The steady state moved
 * from ~440 ms to a p50 of 670 (1.5×) on a corpus that grew 178 → 210 plans, and
 * over the last 1,440 `[plans]` lines (2026-09-04T10:24Z → 2026-09-05T10:25Z,
 * one per 60 s tick) this term ran p50 670 / p90 1,102 / p95 1,176 / p99 1,722 /
 * max 9,126 ms — bimodal, not jitter, so the retired "ratio of the steady
 * state" rule cannot bound it.
 *
 * **The rule now: the PAIR is chosen so the JOINT print rate is under 100 lines
 * a day**, joint because one line carries both terms and either crossing prints
 * it. 1,450 here with 1,100 in `PLAN_INDEX_BUDGET_MS` measured **80 lines/day**
 * over that sample, against 1,440/day at the retired 150/500 and 114/day at the
 * literal p95 pair. 1,450 is ≈2.2× today's 670 ms p50 and ≈3.3× the ~440 ms this
 * docstring used to quote.
 *
 * The pair is LOG-DERIVED, and the log is a self-censoring sample (see the
 * fuller note on `PLAN_INDEX_BUDGET_MS`); re-deriving it from
 * `claudeusage_tick_stage_seconds{stage="plans"}`, which ships alongside, is a
 * follow-up once that series has a day of data.
 */
export const PLAN_ROLLUP_BUDGET_MS = 1_450;

// -------------------------------------------------------------- the PR links

/** `owner/repo`, which is the only thing a GitHub PR URL can be built from. */
export const OWNER_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/**
 * `config.repoUrls`, keyed **exactly the way the ledger keys a MERGE**.
 *
 * The ledger canonicalizes every merge's repo before the row reaches this module
 * — `stripWorktree` first, then `repoAliasMap` (`buildPipelineLedger`'s `canon`,
 * `src/pipeline-ledger.ts`) — so a `repoUrls` entry keyed any other way is
 * SILENTLY INERT: the entry exists, the config validates, and every PR of that
 * repo renders unlinked with nothing to say why. This function is that
 * canonicalization applied to the config keys, and it is the same two steps in
 * the same order rather than a paraphrase of them. Three key shapes it therefore
 * accepts as one key:
 *
 *   * `…/muninn/` — a trailing slash, which `parseConfig` strips off every
 *     `repoPaths` VALUE (`src/config.ts`) and shells' tab-completion adds.
 *   * `…/muninn/.claude/worktrees/agent-7` — a worktree copy, which the ledger
 *     folds onto its checkout before ANY keying.
 *   * `example-org/meadow-e2e-tests` — the coordinate spelling of a repo whose
 *     canonical key is the checkout path (that is what `repoAliasMap` is).
 *
 * DUPLICATES RESOLVE BY WHICH KEY IS CANONICAL, not by which came first. Two
 * config keys naming one repo with two different coordinates is an operator
 * error either way, but "first wins" made the answer depend on the order the
 * operator's JSON happens to be typed in, which is not a rule anybody can
 * reason about; an entry whose key IS the canonical key beats one that merely
 * canonicalizes onto it. Both spellings then resolve to that one coordinate, so
 * the map cannot answer two different things about one repository.
 *
 * WHERE CANONICALITY CANNOT DECIDE, first still wins, and only two degenerate
 * shapes get there: two keys that are each self-canonical and collide only after
 * `stripWorktree` (two worktree paths off one checkout), and two distinct alias
 * keys pointing at one canonical with no canonical-keyed entry to beat them.
 * Both are one repo written twice with no spelling that outranks the other, so
 * the tie is arbitrary rather than resolvable — the claim above is that JSON
 * order does not decide a duplicate a canonical key COULD have decided.
 *
 * Done ONCE, at construction: config does not change under a running process.
 */
export function canonicalRepoUrls(
  repoUrls?: Record<string, string>,
  repoPaths?: Record<string, string>,
): Map<string, string> {
  const aliases = repoAliasMap(repoPaths);
  const entries = Object.entries(repoUrls ?? {}).map(([key, coordinate]) => {
    const own = stripWorktree(key);
    return { own, canonical: aliases.get(own) ?? own, coordinate };
  });
  const out = new Map<string, string>();
  const claim = (key: string, coordinate: string): void => {
    if (!out.has(key)) out.set(key, coordinate);
  };
  // Pass 1: the entries that are already canonical. Pass 2: the alias-keyed ones
  // fill whatever is still unclaimed. The two passes ARE the precedence rule.
  for (const e of entries) if (e.own === e.canonical) claim(e.canonical, e.coordinate);
  for (const e of entries) claim(e.canonical, e.coordinate);
  // ...and the raw key too, for the merges whose repo the aliases do not
  // canonicalize at all (the common case: a checkout path that is its own key).
  // With the WINNING coordinate, so one repo has one answer under both spellings.
  for (const e of entries) claim(e.own, out.get(e.canonical) ?? e.coordinate);
  return out;
}

/**
 * The PR's URL, or null — and null is a normal answer, not a failure.
 *
 * NEVER GUESSED. The one thing this function may not do is turn
 * `/Users/rune/source/private/muninn` into `RuneLind/muninn`: 35 of the corpus's
 * 49 path-shaped repo keys name directories that no longer exist and 3 more name
 * directories that are not git checkouts at all (measured 2026-08-14), and a
 * plausible-looking link to somebody else's repository is the worst output an
 * audit page can have.
 */
export function planPrUrl(
  repoUrls: ReadonlyMap<string, string>,
  repo: string,
  prNumber: number | null,
): string | null {
  if (prNumber === null) return null;
  const coordinate = repoUrls.get(repo);
  if (!coordinate || !OWNER_REPO_RE.test(coordinate)) return null;
  return `https://github.com/${coordinate}/pull/${prNumber}`;
}

// ------------------------------------------------------------ the pure build

/** Everything `buildPlansRollup` needs, already fetched. */
export interface PlansRollupInput {
  plans: readonly PlanRecord[];
  attribution: ReadonlyMap<string, PlanAttribution>;
  /** The reference map behind that attribution — see `PlanCorpus.refs`. */
  refs: ReadonlyMap<string, PlanRef[]>;
  facts: ReadonlyMap<string, PlanSessionFacts>;
  mergesBySession: ReadonlyMap<string, readonly PlanMerge[]>;
  verdictTimesBySession: ReadonlyMap<string, readonly string[]>;
  /**
   * The ledger's campaign cards, ALL of them — attributed and not.
   *
   * `buildPlansRollup` splits them on CONSUMPTION, not on `attribution`: a
   * card that a rendered leg picks up hangs off that leg, and every card no
   * leg consumed goes into `unplannedCampaigns` — including an attributed
   * session that `buildPlanRows` dropped for having no usage rows yet, which
   * an attribution-keyed split made vanish from both pages.
   */
  campaigns: readonly CampaignCard[];
  /**
   * `campaignUsage` over the MERGE-BEARING attributed sessions — see below —
   * unioned with EVERY ledger campaign session, so a card that ends up in
   * `unplannedCampaigns` (whichever way it got there) still has a census.
   */
  census: ReadonlyMap<string, CampaignUsage>;
  /**
   * Every dispatch of every attributed session — label, type and cost — for the
   * build-vs-rework split (`src/rework.ts`).
   *
   * The FULL attributed set, and deliberately not the census's merge-bearing
   * restriction: a fix round that landed nothing is exactly the spend this split
   * exists to find, and a session that spent an evening reviewing and merged
   * nothing is invisible to a merge-keyed map. It costs nothing extra to be the
   * full set — these rows are the round reading's rows, already read.
   */
  spendBySession: ReadonlyMap<string, readonly ReworkInput[]>;
  muninnUrl: string | null;
  repoUrls: ReadonlyMap<string, string>;
  /** `config.planDir` is set on this host — see `PlansPayload.configured`. */
  configured: boolean;
  refreshedAt: string;
  refreshMs: number;
}

/**
 * The full-corpus payload — one row per plan file, backlog rows included.
 *
 * WHICH NUMBERS COME FROM WHICH QUERY, stated here because the plan required it
 * to be stated somewhere a reader will find:
 *
 *   * `costUSD`, `totalTokens`, the span, and EVERY leg come from
 *     `planSessionAggregates` over the FULL attributed set. 132 of today's 297
 *     attributed sessions merge nothing and carry 19.9% of the $15,038
 *     plan-attributed spend (re-derived 2026-08-17), and they are real legs —
 *     `a82ed10a` is leg 1 of `claude-usage-live-panel-phone`, the row that has
 *     to render "5 PRs, 2 legs".
 *   * `census` alone comes from `campaignUsage`, over the MERGE-BEARING
 *     attributed sessions PLUS every campaign session the ledger names — the
 *     second half so an unplanned card has a census, since it is on no leg.
 *     That call is the unbounded `IN`-query the pipeline route's 90-day clamp
 *     exists to contain and the single biggest term in this build, so it is
 *     asked only about the sessions a census is worth having for: 174 ids
 *     against 162 merge-bearing ones, measured 2026-08-15. THE ROW FOLD IS
 *     UNCHANGED BY THAT WIDENING — an ATTRIBUTED campaign session has
 *     campaign-mode merges, so it is already merge-bearing and in the row set;
 *     the 12 extra ids are the unattributed ones, which no row folds. `censusLegs` says how many legs the census covered, so a page
 *     can never present a partial census as a whole one.
 */
export function buildPlansRollup(input: PlansRollupInput): PlansPayload {
  const rows = buildPlanRows({
    plans: input.plans,
    attribution: input.attribution,
    refs: input.refs,
    facts: input.facts,
    mergesBySession: input.mergesBySession,
    verdictTimesBySession: input.verdictTimesBySession,
  });

  // THE CARDS, JOINED TO THEIR SPEND ONCE and then handed to whichever surface
  // claims them — `campaignCardData` is the same join `/api/pipeline` builds its
  // `campaigns[]` with, so a card reads identically on both.
  const cards = new Map<string, CampaignCardData>();
  for (const c of input.campaigns) {
    cards.set(c.sessionId, campaignCardData(c, input.census.get(c.sessionId)));
  }

  // THE PARTITION IS MADE ON CONSUMPTION, NOT ON ATTRIBUTION, and the difference
  // is a card that used to vanish. Splitting on `attribution.has(sessionId)`
  // assumes every attributed session is a leg; `buildPlanRows` drops an
  // attributed session that has NO `messages` rows (no span, no spend, no host —
  // 2 such sessions on the corpus today, and the live cause is cross-machine
  // sync lag, where markers arrive before usage rows). Such a card was on no leg
  // and in no list. So `toRollupRow` marks the ids the legs actually TAKE, and
  // whatever is left over is unplanned — which makes "on a leg or in this list,
  // never both and never neither" true by construction rather than by argument.
  //
  // Order is the ledger's, newest last-merge first, because the map preserves
  // `input.campaigns`' order and the filter preserves the map's.
  const consumed = new Set<string>();
  const plans = rows.map((row) => toRollupRow(row, input, cards, consumed));
  const unplannedCampaigns = [...cards.values()].filter((c) => !consumed.has(c.sessionId));
  return {
    generatedAt: input.refreshedAt,
    refreshedAt: input.refreshedAt,
    refreshMs: input.refreshMs,
    refreshError: null,
    // The ROUTE overwrites this from the live backoff — see `PlansPayload.shed`.
    // It cannot be filled here: this build only ever runs on a tick that did
    // NOT shed, so a value stamped in would be `null` for every shed run.
    shed: null,
    // The INDEX's flag, plumbed through — not `true` because a rollup exists.
    // The two are configured apart in one real case and one test one: a
    // `PlanRollupIndex` built with no `planDir` and handed a corpus by the tick
    // reported "this host has a plans directory" about a host that has none.
    configured: input.configured,
    since: null,
    maxDays: PLANS_MAX_DAYS,
    windowCaveat: PLANS_WINDOW_CAVEAT,
    censusScope: "merge-bearing-legs",
    muninnUrl: input.muninnUrl,
    preStandardization: true,
    rulesStandardized: PIPELINE_RULES_STANDARDIZED,
    rulesStandardizedDate: PIPELINE_RULES_STANDARDIZED_DATE,
    campaignPhraseStandardizedDate: PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED_DATE,
    roundGapMin: PLAN_ROUND_GAP_MIN,
    ...summarize(plans),
    plans,
    unplannedCampaigns,
  };
}

function toRollupRow(
  row: PlanRow,
  input: PlansRollupInput,
  cards: ReadonlyMap<string, CampaignCardData>,
  consumed: Set<string>,
): PlanRollupRow {
  const prs: PlanRollupPr[] = row.prs.map((pr) => ({
    ...pr,
    url: planPrUrl(input.repoUrls, pr.repo, pr.prNumber),
  }));
  // THE CAMPAIGN CARD HANGS OFF THE LEG, because a leg is a session and so is a
  // campaign. Copied onto a new leg object rather than assigned into the one
  // `buildPlanRows` returned: that function is pure and its output is read by
  // the tests that pin the join, and a rollup-only field mutated into it would
  // make "the legs" mean two things depending on who asked.
  const legs = row.legs.map((leg) => {
    const c = cards.get(leg.sessionId);
    if (!c) return leg;
    // The other half of the partition: taking a card is what makes it claimed.
    consumed.add(leg.sessionId);
    return { ...leg, campaign: c };
  });

  // The census, folded across the plan's merge-bearing legs. Merging by agent
  // type rather than concatenating: a campaign that ran over three sessions
  // dispatched `opus-implementer` in all three, and three rows called the same
  // thing is a list, not a census.
  //
  // `models` IS RE-SORTED FROM THE SUMMED WEIGHTS, not appended to. Appending
  // each leg's missing models in LEG order put a 200-token model from leg 1
  // ahead of a 2M-token one from leg 2 on a field `CampaignCensusRow` documents
  // as "most tokens first" — which is why the row carries `modelTokens` at all.
  const byType = new Map<string, CampaignCensusRow>();
  let censusLegs = 0;
  for (const leg of row.legs) {
    const u = input.census.get(leg.sessionId);
    if (!u) continue;
    censusLegs++;
    for (const r of u.census) {
      const prev = byType.get(r.agentType);
      if (!prev) {
        // The accumulator is PROTOTYPE-LESS: its keys are model names read out
        // of transcripts, and `prev.modelTokens["constructor"] ?? 0` on an
        // ordinary object reads a function, not a number. `JSON.stringify`
        // serializes a null-prototype object exactly the same way.
        byType.set(r.agentType, {
          ...r,
          models: [...r.models],
          modelTokens: Object.assign(Object.create(null) as Record<string, number>, r.modelTokens),
        });
        continue;
      }
      prev.dispatches += r.dispatches;
      prev.totalTokens += r.totalTokens;
      prev.costUSD += r.costUSD;
      for (const [model, tokens] of Object.entries(r.modelTokens)) {
        prev.modelTokens[model] = (prev.modelTokens[model] ?? 0) + tokens;
      }
    }
  }
  for (const r of byType.values()) {
    r.models = Object.entries(r.modelTokens)
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .map(([m]) => m);
  }

  const hosts = [...new Set(row.legs.map((l) => l.host))].sort();
  const projects = [...new Set(row.legs.map((l) => l.project))].sort();

  // THE SPLIT, over every leg — and the main loop as the LEG TOTAL MINUS the
  // dispatches, which is the only place that number can be computed: the leg
  // aggregate is all of a session's messages and the dispatch rows are the ones
  // that carry an `agent_id`, so the difference is exactly the orchestrator's own
  // stream. The zero clamp is `reworkSplit`'s and its reasoning lives there.
  const dispatched: ReworkInput[] = [];
  let mainLoopUSD = 0;
  for (const leg of row.legs) {
    const spend = input.spendBySession.get(leg.sessionId) ?? [];
    dispatched.push(...spend);
    mainLoopUSD += leg.costUSD - spend.reduce((a, d) => a + d.costUSD, 0);
  }
  return {
    slug: row.slug,
    title: row.plan.title,
    description: row.plan.description,
    tags: row.plan.tags,
    planStatus: row.plan.planStatus,
    statusNote: row.plan.statusNote,
    relPath: row.plan.relPath,
    url: muninnPlanUrl(input.muninnUrl, row.slug),
    mtimeIso: row.plan.mtimeIso,
    slate: row.plan.slate,
    total: row.plan.total,
    legs,
    prs,
    firstAt: row.firstAt,
    lastAt: row.lastAt,
    activeHours: row.activeHours,
    // WALL-CLOCK span, which `activeHours` deliberately is not: two legs running
    // in parallel for an hour are two active hours and one hour of calendar, and
    // a plan page that showed only the sum would say a one-evening campaign took
    // two days.
    spanHours: row.firstAt && row.lastAt ? hoursBetween(row.firstAt, row.lastAt) : 0,
    costUSD: row.costUSD,
    totalTokens: row.totalTokens,
    merges: row.merges,
    landed: row.landed,
    mergeUnconfirmed: row.mergeUnconfirmed,
    handovers: row.handovers,
    concurrentLegs: row.concurrentLegs,
    otherPlanLegs: row.otherPlanLegs,
    buildLegs: row.buildLegs,
    findings: row.findings,
    verdictMissing: row.verdictMissing,
    maxRounds: row.maxRounds,
    rework: reworkSplit(dispatched, mainLoopUSD),
    // Σ (rounds − 1) over the merges whose rounds were readable: the review waves
    // that would not have happened had round 1 passed. Derived here from `prs`,
    // which is already on the row — no query of its own. A merge with no readable
    // round contributes 0 rather than −1, which is what the `max` guards.
    reworkRounds: row.prs.reduce((a, pr) => a + Math.max(0, pr.rounds - 1), 0),
    backlog: row.backlog,
    preStandard: row.preStandard,
    hosts,
    projects,
    census: [...byType.values()].sort(
      (a, b) => b.costUSD - a.costUSD || b.totalTokens - a.totalTokens,
    ),
    censusLegs,
  };
}

/** The response-level counts, over whichever plans the response actually holds. */
function summarize(
  plans: readonly PlanRollupRow[],
): Pick<PlansPayload, "totals" | "unlinkedRepos"> {
  const unlinked = new Set<string>();
  let unlinkedPrs = 0;
  let numberlessMerges = 0;
  const totals = {
    plans: plans.length,
    executed: 0,
    backlog: 0,
    legs: 0,
    handovers: 0,
    merges: 0,
    landed: 0,
    mergeUnconfirmed: 0,
    findings: 0,
    verdictMissing: 0,
    costUSD: 0,
    totalTokens: 0,
    unlinkedPrs: 0,
    numberlessMerges: 0,
  };
  for (const p of plans) {
    if (p.backlog) totals.backlog++;
    else totals.executed++;
    totals.legs += p.legs.length;
    totals.handovers += p.handovers;
    totals.merges += p.merges;
    totals.landed += p.landed;
    totals.mergeUnconfirmed += p.mergeUnconfirmed;
    totals.findings += p.findings;
    totals.verdictMissing += p.verdictMissing;
    totals.costUSD += p.costUSD;
    totals.totalTokens += p.totalTokens;
    for (const pr of p.prs) {
      // A MERGE WITH NO NUMBER IS NOT A CONFIG GAP. `planPrUrl` answers null for
      // both "no `repoUrls` entry" and "this merge carries no PR number" (a bare
      // `gh pr merge` on the current branch), and counting the second here put
      // fully-configured repos on an operator to-do list nothing could ever
      // clear: 14 of the production ledger's 1,065 merges are numberless, two of
      // them in muninn, which is the docs' own example of a linked repo.
      if (pr.prNumber === null) {
        numberlessMerges++;
        continue;
      }
      if (pr.url !== null) continue;
      unlinkedPrs++;
      unlinked.add(pr.repo);
    }
  }
  totals.unlinkedPrs = unlinkedPrs;
  totals.numberlessMerges = numberlessMerges;
  return { totals, unlinkedRepos: [...unlinked].sort() };
}

/**
 * `?since` applied to the warm payload — the whole of what a request computes.
 *
 * A plan is kept when it has ACTIVITY in the window: a leg that ended at or
 * after `since`, or a merge that landed at or after it. A backlog plan (no legs
 * at all) has no activity and is therefore hidden by any window — which is the
 * honest reading of "what happened since X" and is why the unfiltered default is
 * the full corpus, where the backlog is exactly what a plan page should show.
 *
 * `since === null` returns the payload UNCHANGED, object identity included: the
 * default case must not pay a copy of 177 rows.
 */
export function filterPlansSince(payload: PlansPayload, sinceIso: string | null): PlansPayload {
  if (sinceIso === null) return payload;
  // AS INSTANTS. ISO strings sort chronologically only while both sides have a
  // four-digit year: the expanded-year form (`+275760-09-13`) begins with a `+`,
  // which is below every digit, so every plan in the corpus compared as NEWER
  // than the largest instant there is and a window starting after everything
  // returned all 177 rows. The same defect as the route's own clamp, one layer
  // down and reached only once that clamp stopped hiding it. `Date.parse` per
  // row is ~570 parses on the production corpus: under 0.1 ms of a request
  // measured in tenths.
  const sinceMs = Date.parse(sinceIso);
  const plans = payload.plans.filter(
    (p) =>
      (p.lastAt !== null && Date.parse(p.lastAt) >= sinceMs) ||
      p.prs.some((pr) => Date.parse(pr.mergedAt) >= sinceMs),
  );
  // THE UNPLANNED CARDS ARE FILTERED ON THEIR LAST MERGE, and a card has two
  // dates so it is worth saying which. A card's activity is its MERGES, so it is
  // kept when `endedAt` — its last merge — landed at or after `since`: a
  // campaign that started in June and merged yesterday is exactly the card a
  // "since yesterday" reader wants, and keying on `startedAt` would drop it.
  // Whole or not at all: a kept card's counts are the session's entire campaign
  // history, never the window's slice, on the same terms as
  // `PLANS_WINDOW_CAVEAT` states for a row.
  //
  // IT IS NOT THE SAME RULE THE ROW ABOVE TAKES, and the difference is visible
  // rather than theoretical. A row is kept on `lastAt` (its last USAGE row) or
  // on any merge in the window, and a LEG's card rides its row rather than being
  // filtered itself. So two things follow, both deliberate: a leg card can
  // predate the window and still be drawn, while an equally old unplanned card
  // drops; and a session that merged 40 days ago but ran yesterday is kept as a
  // row and would be dropped as an unplanned card. The alternative — filtering
  // leg cards on their own merges — would draw a plan row whose Campaigns
  // section had a hole in it, which is worse than either rule. THE PARTITION
  // CLAIM ("every campaign is on one of the two surfaces") is therefore a
  // statement about the DEFAULT, full-corpus window; under `?since` the two
  // lists together can be short of the ledger's whole set.
  const unplannedCampaigns = payload.unplannedCampaigns.filter(
    (c) => Date.parse(c.endedAt) >= sinceMs,
  );
  return {
    ...payload,
    since: sinceIso,
    preStandardization: sinceMs < Date.parse(PIPELINE_RULES_STANDARDIZED),
    ...summarize(plans),
    plans,
    unplannedCampaigns,
  };
}

/**
 * The payload a host with no `planDir` — or a configured one whose directory
 * holds no plan files — answers with. `configured` separates the two; both are a
 * 200 with an empty list, because absence is this surface's off switch and a
 * failed fetch is not an explanation a page can render.
 */
export function emptyPlansPayload(
  now: Date,
  muninnUrl: string | null,
  configured = false,
): PlansPayload {
  return {
    generatedAt: now.toISOString(),
    refreshedAt: null,
    refreshMs: null,
    refreshError: null,
    // The ROUTE overwrites this from the live backoff — see `PlansPayload.shed`.
    // Null here because a payload nobody has served has no loop state to report.
    shed: null,
    configured,
    since: null,
    maxDays: PLANS_MAX_DAYS,
    windowCaveat: PLANS_WINDOW_CAVEAT,
    censusScope: "merge-bearing-legs",
    muninnUrl,
    preStandardization: true,
    rulesStandardized: PIPELINE_RULES_STANDARDIZED,
    rulesStandardizedDate: PIPELINE_RULES_STANDARDIZED_DATE,
    campaignPhraseStandardizedDate: PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED_DATE,
    roundGapMin: PLAN_ROUND_GAP_MIN,
    ...summarize([]),
    plans: [],
    unplannedCampaigns: [],
  };
}

// -------------------------------------------------------------- the warm half

/**
 * The warm corpus attribution `LivePlanIndex` rebuilt on this tick — the half of
 * the rollup's input that is already paid for.
 *
 * Handed over rather than recomputed: re-reading the plan directory and
 * re-running the anchored match would be a second `PlanDirCache`, a second
 * 152k-row scan and a second answer to "which plan is this session on", and the
 * two could disagree — the live strip would then say `leg 2 of 2` about a plan
 * whose page says three.
 */
export interface PlanCorpus {
  plans: readonly PlanRecord[];
  slugs: readonly string[];
  attribution: ReadonlyMap<string, PlanAttribution>;
  /**
   * session -> every plan its paths named, the map the attribution was resolved
   * from. The rollup reads it for ONE thing: `PlanLeg.otherPlans`, the sessions
   * that cleared the path bar on more than one plan and could only be given to
   * one of them.
   */
  refs: ReadonlyMap<string, PlanRef[]>;
}

/** The store surface the rollup reads. Named so a test can hand it a fake. */
export type PlanRollupStore = Pick<
  SqliteStore,
  | "pipelineLedgerInput"
  | "sessionNames"
  | "planSessionAggregates"
  // ...and NOT `planDispatches`. The rollup's dispatch read is the widened
  // `planDispatchSpend`, which returns that method's rows plus their money; the
  // live strip still calls the narrow one. Dropping it from this Pick is what
  // makes "one dispatch query per rollup" a type error to undo rather than a
  // comment.
  | "planDispatchSpend"
  | "planVerdictTimes"
  | "campaignUsage"
>;

export interface PlanRollupOptions {
  /** `config.planDir`, for the payload's `configured` flag — see `PlansPayload`. */
  planDir?: string | null;
  muninnUrl?: string | null;
  /** `config.repoUrls` — repo key → `owner/repo`. See `canonicalRepoUrls`. */
  repoUrls?: Record<string, string>;
  /** `config.repoPaths`, for canonicalizing both the ledger and `repoUrls`. */
  repoPaths?: Record<string, string>;
  /**
   * The pushed exports' head refs, (v31) PR node ids and merges, the source
   * `/api/pipeline` reads — ONE read of the exports per refresh. The merges
   * confirm a node-id-resolved enqueue as `/api/pipeline` does (v31 fix round 2).
   */
  pipelineExports?: () => { headRefs: PrHeadRef[]; prNodeIds?: LedgerPrNodeId[]; exportedMerges?: LedgerExportedMerge[] };
  /**
   * Serve the three per-session reads from a `SessionAggregateMemo` when the
   * store can feed one (default true). False is the unmemoized control arm.
   */
  memoizeSessionReads?: boolean;
}

/**
 * THE MEMO: the full-corpus rollup, rebuilt on the ingest tick and filtered per
 * request.
 *
 * ONE INSTANCE PER SERVER, built in `startServer` beside `LivePlanIndex` and
 * shared by the tick and the `/api/plans` handler. It holds one immutable
 * payload; `refresh` replaces it wholesale, so a request that has already read
 * the reference finishes against a consistent object however the tick lands —
 * the same discipline `LivePlanSnapshot` enforces for the live strip, arrived at
 * here for free because the payload is built and never mutated.
 */
export class PlanRollupIndex {
  private readonly configured: boolean;
  private readonly muninnUrl: string | null;
  private readonly repoUrls: Map<string, string>;
  /** `config.repoUrls` as configured — the ledger input takes the raw map, as `/api/pipeline` passes it. */
  private readonly configRepoUrls?: Record<string, string>;
  private readonly repoPaths?: Record<string, string>;
  private readonly pipelineExports?: () => { headRefs: PrHeadRef[]; prNodeIds?: LedgerPrNodeId[]; exportedMerges?: LedgerExportedMerge[] };
  private warm: PlansPayload | null = null;
  private readonly memoizeSessionReads: boolean;
  /** The per-session memo and the store it listens to — rebuilt if the store changes. */
  private sessionMemo: { store: PlanRollupStore; memo: SessionAggregateMemo } | null = null;

  /**
   * How long the last refresh took, for the tick log. Null until one runs — and
   * null AGAIN after one throws, because the last refresh then has no duration
   * and the previous one's does not describe the rows being served.
   */
  lastDurationMs: number | null = null;
  /**
   * Why the last refresh threw, or null.
   *
   * The state this exists to make visible: `refresh` swallows the throw and the
   * warm payload keeps serving, so before this field a rollup failing on every
   * single tick looked exactly like a healthy one — the counts did not move (the
   * old payload's), the tick log dedupes on the counts, and the only evidence
   * was one stderr line however many hours ago. Read by the tick log, which
   * forces its line when this is set, and carried into the payload as
   * `refreshError` so a page can say the same thing.
   */
  lastError: string | null = null;
  /** How many plan rows the warm payload holds. */
  get planCount(): number {
    return this.warm?.plans.length ?? 0;
  }

  constructor(opts: PlanRollupOptions = {}) {
    this.configured = !!opts.planDir;
    this.muninnUrl = opts.muninnUrl || null;
    this.repoUrls = canonicalRepoUrls(opts.repoUrls, opts.repoPaths);
    if (opts.repoUrls) this.configRepoUrls = opts.repoUrls;
    if (opts.repoPaths) this.repoPaths = opts.repoPaths;
    if (opts.pipelineExports) this.pipelineExports = opts.pipelineExports;
    this.memoizeSessionReads = opts.memoizeSessionReads ?? true;
  }

  /**
   * The store with its three per-session reads answered by the memo. A store
   * that cannot feed one (a test's fake) is read directly.
   */
  private memoized(store: PlanRollupStore): PlanRollupStore {
    if (!this.memoizeSessionReads) return store;
    const s = store as PlanRollupStore & Partial<SessionMemoStore>;
    if (!s.subscribeSessionDirt || !s.sessionAgentIds || !s.dataVersion) return store;
    if (this.sessionMemo?.store !== store) {
      this.dropSessionMemo();
      this.sessionMemo = { store, memo: new SessionAggregateMemo(s as SessionMemoStore) };
    }
    const memo = this.sessionMemo.memo;
    return {
      pipelineLedgerInput: (...a) => store.pipelineLedgerInput(...a),
      sessionNames: (...a) => store.sessionNames(...a),
      planVerdictTimes: (...a) => store.planVerdictTimes(...a),
      planSessionAggregates: (ids) => memo.planSessionAggregates(ids),
      planDispatchSpend: (ids) => memo.planDispatchSpend(ids),
      campaignUsage: (ids) => memo.campaignUsage(ids),
    };
  }

  /** Unsubscribe the memo from its store's dirt feed, and forget it. */
  private dropSessionMemo(): void {
    this.sessionMemo?.memo.dispose();
    this.sessionMemo = null;
  }

  /**
   * Rebuild the whole rollup. Called from the ingest tick, never from a request.
   *
   * A null corpus (no `planDir`, or a configured directory holding no plan
   * files) DROPS the warm payload rather than leaving a stale one: absence is
   * the off switch, and a page that keeps rendering yesterday's plans after the
   * wiki was unmounted is the one failure mode worse than an empty page.
   *
   * A throw is logged and swallowed, exactly as `LivePlanIndex.refresh` does it:
   * a stale rollup is a small wrong and taking the ingest loop down over it is a
   * large one. It is RECORDED as well as logged (`lastError`), because swallowed
   * and invisible are not the same thing — see that field.
   */
  refresh(store: PlanRollupStore, corpus: PlanCorpus | null): void {
    if (!corpus || !corpus.plans.length) {
      this.warm = null;
      this.dropSessionMemo();
      this.lastDurationMs = null;
      this.lastError = null;
      return;
    }
    const startedMs = Date.now();
    try {
      const built = buildPlansRollup(
        readPlansRollupInput(this.memoized(store), corpus, {
          muninnUrl: this.muninnUrl,
          repoUrls: this.repoUrls,
          configured: this.configured,
          // The ledger's own alias map, from the same config key `/api/pipeline`
          // passes it: without it one real merge is recorded under two repo keys
          // and the plan counts it twice.
          ...(this.repoPaths ? { repoPaths: this.repoPaths } : {}),
          ...(this.configRepoUrls ? { configRepoUrls: this.configRepoUrls } : {}),
          // ...and its head refs, so a branch-target review credits the same
          // PR here as on `/api/pipeline`, and its node ids.
          ...(this.pipelineExports?.() ?? {}),
          refreshedAt: new Date(startedMs).toISOString(),
          refreshMs: 0,
        }),
      );
      this.lastDurationMs = Date.now() - startedMs;
      this.lastError = null;
      // The build's own duration and the instant it FINISHED, written onto the
      // payload it produced — the acceptance number this PR is measured against,
      // readable from the route instead of only from a log line. Both are
      // assigned after the fact because the build cannot know either while it is
      // running, and `refreshedAt` is the data's age: stamped at the start it is
      // wrong by exactly the `refreshMs` printed beside it.
      this.warm = {
        ...built,
        refreshedAt: new Date().toISOString(),
        refreshMs: this.lastDurationMs,
      };
    } catch (err) {
      console.error("plan rollup refresh failed:", err);
      this.lastError = String((err as Error)?.message ?? err);
      // The previous build's duration described the previous build. This one
      // did not finish, so there is no duration to report — and reporting the
      // old one is how a rollup that has failed for an hour reads as healthy.
      this.lastDurationMs = null;
      if (this.warm) this.warm = { ...this.warm, refreshMs: null };
    }
  }

  /** The warm payload, or the off/not-yet-built one. Never null. */
  payload(now = new Date()): PlansPayload {
    if (!this.warm) {
      return { ...emptyPlansPayload(now, this.muninnUrl, this.configured), refreshError: this.lastError };
    }
    // Only `generatedAt` and the failure state move per request: everything else
    // is the memo, handed out by reference. `filterPlansSince` is what a windowed
    // request pays.
    return { ...this.warm, generatedAt: now.toISOString(), refreshError: this.lastError };
  }
}

/**
 * The store half: the ledger, the per-session aggregates, the labels, the
 * verdicts and the restricted census.
 *
 * THE WINDOW IS `PLANS_MAX_DAYS`, not the request's. The rollup is built once
 * per tick over the widest window the route will ever answer for, and `?since`
 * filters it — so the ledger read here is the only one, whatever a client asks.
 */
export function readPlansRollupInput(
  store: PlanRollupStore,
  corpus: PlanCorpus,
  opts: {
    muninnUrl: string | null;
    repoUrls: ReadonlyMap<string, string>;
    repoPaths?: Record<string, string>;
    /** `config.repoUrls` as configured, for the ledger — `/api/pipeline` passes the same (review 5 finding 10). */
    configRepoUrls?: Record<string, string>;
    /** The pushed exports' head refs — see `PlanRollupOptions.pipelineExports`. */
    headRefs?: PrHeadRef[];
    /** The pushed exports' PR node ids — see `PlanRollupOptions.pipelineExports`. */
    prNodeIds?: LedgerPrNodeId[];
    /** The pushed exports' merges by their user — see `PlanRollupOptions.pipelineExports`. */
    exportedMerges?: LedgerExportedMerge[];
    /** `config.planDir` is set — see `PlansPayload.configured`. */
    configured?: boolean;
    refreshedAt: string;
    refreshMs: number;
    nowMs?: number;
  },
): PlansRollupInput {
  const nowMs = opts.nowMs ?? Date.now();
  const sinceIso = new Date(nowMs - PLANS_MAX_DAYS * 86_400_000).toISOString();
  const ledger = buildPipelineLedger(
    store.pipelineLedgerInput(sinceIso, {
      ...(opts.repoPaths ? { repoPaths: opts.repoPaths } : {}),
      ...(opts.configRepoUrls ? { repoUrls: opts.configRepoUrls } : {}),
      ...(opts.headRefs?.length ? { headRefs: opts.headRefs } : {}),
      ...(opts.prNodeIds?.length ? { prNodeIds: opts.prNodeIds } : {}),
      ...(opts.exportedMerges?.length ? { exportedMerges: opts.exportedMerges } : {}),
    }),
  );

  // THE ATTRIBUTION IS THE WARM ONE, EXTENDED — never recomputed. What the warm
  // map is missing is an ATTRIBUTION, not references: a session lands here when
  // nothing named a plan for it, which is almost always a session that merged the
  // plan's PRs and never re-opened the file, but is ALSO a session whose reads
  // all fell under `PLAN_MIN_PATH_REFS` (measured 2026-08-15: 478 merge sessions
  // are unattributed and 23 of them do have path references, every one of those
  // at 1 or 2). For all of them the title is the whole signal, which is
  // `attributeSessions`' own rule for a session the path signal does not carry.
  //
  // ...and that rule is APPLIED BY `attributeSessions`, through the
  // `extraSessionIds` parameter it has for exactly this case, rather than
  // re-implemented here. The re-implementation was four lines and identical
  // today; it was also a second copy of "which plan is this session on", which
  // is the one thing this whole module exists to have only one of. THE EMPTY
  // `refs` MAP IS THE POINT, not a shortcut: sub-threshold references are the
  // one case where that function's documented rule is "the title attributes"
  // anyway, so handing it the real map could not change an answer here — and
  // handing it none says which signal this call is about.
  const missing = new Set<string>();
  for (const m of ledger.merges) {
    if (m.sessionId && !corpus.attribution.has(m.sessionId)) missing.add(m.sessionId);
  }
  // ONE `sessionNames` CALL, over the superset. The names of the warm
  // attribution's sessions are needed below for `facts` and the extras' are
  // needed here, and asking twice over overlapping id sets is one unbounded
  // `IN`-query per tick more than the build needs.
  //
  // TWO FIELDS OF IT, never mixed: the JOIN reads the raw prompt title
  // (`titles`), which is what names a plan; the leg LABEL is the display name
  // (`pickDisplayName`), which a `/rename` can change without moving the join.
  const names = store.sessionNames([...new Set([...corpus.attribution.keys(), ...missing])]);
  const titles = new Map<string, string>();
  for (const [id, n] of names) if (n.promptTitle !== null) titles.set(id, n.promptTitle);
  // A COPY: the live index's map is handed out by reference and read by every
  // poll, and the rollup's ledger extension must not appear in it (see
  // `LivePlanIndex.corpus`, which says how far the two may drift).
  const attribution = new Map(corpus.attribution);
  if (missing.size) {
    const extra = attributeSessions({
      refs: new Map(),
      titles,
      slugs: corpus.slugs,
      extraSessionIds: missing,
    });
    for (const [sessionId, a] of extra) attribution.set(sessionId, a);
  }

  const sessionIds = [...attribution.keys()];
  const aggregates = store.planSessionAggregates(sessionIds);
  // ONE dispatch read, feeding BOTH the round reading below and the
  // build-vs-rework split — see `planDispatchSpend`, which is `planDispatches`
  // with the money on it and the same rows in the same order.
  const dispatches = store.planDispatchSpend(sessionIds);
  const verdictTimesBySession = store.planVerdictTimes(sessionIds);

  const facts = new Map<string, PlanSessionFacts>();
  for (const [sessionId, agg] of aggregates) {
    facts.set(sessionId, {
      sessionId,
      title: names.get(sessionId)?.name ?? null,
      project: agg.project,
      host: agg.host,
      startedAt: agg.startedAt,
      endedAt: agg.endedAt,
      costUSD: agg.costUSD,
      totalTokens: agg.totalTokens,
      dispatches: {},
      labels: [],
    });
  }
  // The split's input, over the FULL attributed set — see `spendBySession`.
  const spendBySession = new Map<string, ReworkInput[]>();
  for (const d of dispatches) {
    const spend = spendBySession.get(d.sessionId) ?? [];
    spend.push({ description: d.description, agentType: d.agentType, costUSD: d.costUSD });
    spendBySession.set(d.sessionId, spend);
    const f = facts.get(d.sessionId);
    if (!f) continue;
    const type = d.agentType ?? UNLINKED_AGENT;
    f.dispatches[type] = (f.dispatches[type] ?? 0) + 1;
    if (d.description) {
      f.labels.push({ at: d.at, agentType: d.agentType, description: d.description });
    }
  }

  const mergesBySession = new Map<string, PlanMerge[]>();
  for (const m of ledger.merges) {
    if (!m.sessionId || !attribution.has(m.sessionId)) continue;
    const list = mergesBySession.get(m.sessionId) ?? [];
    list.push(toPlanMerge(m));
    mergesBySession.set(m.sessionId, list);
  }

  // THE RESTRICTED CENSUS — the biggest single term in this build, asked only
  // about the sessions a census is FOR. Not the full attributed set: 132 of
  // today's 297 attributed sessions merged nothing (measured 2026-08-17), and
  // their spend is already in the plan's cost through the aggregates above.
  //
  // THE WHOLE WARM BUILD, and the one measurement this file quotes. RE-MEASURED
  // 2026-08-17 against `763ffce` (the commit this branch left `main` at) — ONE
  // process, ONE database, two independent copies of this module tree, arms
  // ALTERNATED within each pair, because the second arm of a fixed pair runs on
  // a page cache the first just warmed and that is worth more than the effect
  // being measured. Both the arm medians and the median of the PAIRED
  // differences, since one 678 ms outlier on a control arm moves the first and
  // not the second:
  //
  //   * 11 pairs: 763ffce median **426.7 ms**, this shape **440.7 ms**
  //     (+14.0); median of the paired differences **+17.2 ms**.
  //   * a confirming 9 pairs: **421.9** against **450.4** (+28.5); paired
  //     median **+24.7 ms**.
  //
  // So folding the dispatch money into the round reading's own query costs
  // **+17 to +25 ms** paired, on a warm build of ~420 ms — call it +14 to +29
  // if the arm medians are what you want. The alternative, a second query beside
  // `planDispatches`, would have been a second `messages ⋈ agent_links` scan
  // over the same ids: that one measured a median 92 ms on its own the same
  // evening (`planDispatchSpend` carries the query-level halves). That is the
  // whole reason there is one query and a JS collapse under it.
  //
  // A RANGE AND NOT A FIGURE, because what dominates it is what the page cache
  // holds and not the code — and the deployed server is the proof: as of
  // 2026-08-17 23:30 its last 200 `[plans]` ticks ran 391-1019 ms, median
  // **560**, p75 723, p95 882, with **140 of 200 over the then-500 ms budget**
  // and NONE of this code in them. That count is a moving window and moves fast
  // (156, then 148, then 140 across one evening), which is the point: the budget
  // line is a corpus-growth signal on that server, not a regression detector, so
  // do not read a pass or a fail of it as a verdict on a change. That drift is
  // exactly what the 2026-09-05 re-baseline to 1,450 ms answered — the p50 had
  // reached 670 by then; see `PLAN_ROLLUP_BUDGET_MS`. The FIRST pass
  // in a process is a different shape entirely — roughly 0.4-1.4 s, most of it
  // `planSessionAggregates` — which is why the boot tick is exempt from the
  // log's budget line rather than smoothed into this average.
  //
  // ...PLUS EVERY LEDGER CAMPAIGN SESSION, so that a card has a census wherever
  // it ends up. A UNION and not a second predicate: the split between "on a leg"
  // and "unplanned" is `buildPlansRollup`'s and is made on which cards the legs
  // actually take, so re-deriving it here would be a second, subtly different
  // answer to the same question — which is the defect this widening used to
  // have (it asked `!attribution.has(…)`, and an ATTRIBUTED campaign session
  // with no usage rows is unplanned all the same). Measured on the production
  // corpus 2026-08-15: 174 ids in the union against 162 merge-bearing
  // attributed ones and 94 ledger campaigns, i.e. 12 ids added, +7.4%.
  const census = store.campaignUsage([
    ...new Set([...mergesBySession.keys(), ...ledger.campaigns.map((c) => c.sessionId)]),
  ]);

  return {
    spendBySession,
    plans: corpus.plans,
    attribution,
    // EVERY card, not just the unattributed ones: the split is
    // `buildPlansRollup`'s, made from which cards a rendered leg consumed.
    campaigns: ledger.campaigns,
    // The warm map, BY REFERENCE and never extended — and it needs no extending:
    // it already holds the path references of EVERY session the corpus scan saw,
    // including the ones the block above attributed by title (23 of today's 478
    // have references, all under the threshold). What those sessions were missing
    // was an attribution, not a reference set, so there is nothing to add here.
    refs: corpus.refs,
    facts,
    mergesBySession,
    verdictTimesBySession,
    census,
    muninnUrl: opts.muninnUrl,
    repoUrls: opts.repoUrls,
    configured: opts.configured ?? true,
    refreshedAt: opts.refreshedAt,
    refreshMs: opts.refreshMs,
  };
}

/** One ledger merge, as `src/plans.ts`'s structural subset of it. */
function toPlanMerge(m: PipelineMerge): PlanMerge {
  return {
    sessionId: m.sessionId,
    repo: m.repo,
    prNumber: m.prNumber,
    timestamp: m.timestamp,
    ...(m.composedAt ? { composedAt: m.composedAt } : {}),
    state: m.state,
    mode: m.mode,
    reviewed: m.reviewed,
    unreviewed: m.unreviewed,
    silentUnreviewed: m.silentUnreviewed,
    findings: m.review.findings,
    verdictMissing: m.review.verdictMissing,
    empirical: m.review.empirical,
    indexInSession: m.indexInSession,
    campaignIndex: m.campaignIndex,
    subject: m.confirm?.subject ?? null,
  };
}
