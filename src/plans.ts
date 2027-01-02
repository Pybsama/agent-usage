// The plan <-> session join, as a PURE derivation.
//
// The ledger records MERGES; the unit work is actually planned in is the PLAN —
// a mimir `plans/<slug>.mdx` file. A plan built over three sessions and two
// handovers is three unrelated campaign cards to the ledger. This module is the
// join that makes those three read as one thing — it is why the Plans page can
// draw them inside one row's disclosure, which the Pipeline page could never do
// — plus the label extractions (`step`, `round`) the live strip needs.
//
// WHY THIS FILE HAS NO DIRECT `node:*` AND NO `bun:sqlite` IMPORT. It imports
// only `./pipeline-ledger`, which the browser bundle already carries
// (`src/pipelineview.ts`); the same bar applies here, because `liveview.ts` and a
// future `plansview.ts` take `import type` from THIS module. To be exact about
// what that bar is: `pipeline-ledger.ts` reaches `node:fs`'s `existsSync`
// TRANSITIVELY through `./project`, and the bundler stubs it — so the rule is
// "nothing here forces a node builtin into the bundle that pipelineview.ts has
// not already accepted", not "no node code is reachable". The `node:fs` half that
// really is privileged — turning a mimir directory into `PlanRecord`s — lives in
// `src/plandir.ts`. `parsePlanFile` below is the text half of that parse and
// stays here, because text is not a file.
//
// Every rule in here was measured against the real corpus on 2026-08-14 and each
// one is a defect that was found the hard way; the measurements are quoted at the
// rule they justify, and `test/plans.test.ts` pins all seven by name.

import { PIPELINE_RULES_STANDARDIZED, type CampaignCard, type MergeState } from "./pipeline-ledger";
// TYPE-ONLY, and it must stay that way: a value import here would put
// `bun:sqlite` in the browser bundle. See "the `/api/plans` body" below.
import type { ReworkSplit } from "./rework";
import type { CampaignCensusRow, CampaignUsage } from "./store";

// ---------------------------------------------------------------- the constants

/**
 * How many times a session must reference a plan file before the PATH signal
 * attributes it to that plan.
 *
 * THREE, and the value is the rule every attribution number derives from —
 * measured over the corpus on 2026-08-14: refs >= 1 -> 345 sessions, >= 2 -> 296,
 * **>= 3 -> 258**, >= 4 -> 233. A session that opened a plan once was reading it;
 * a session that opened it three times was working it. (The corpus grows; the
 * shape of the curve is the argument, not the last digit.)
 *
 * It governs the path signal ONLY. A TITLE hit attributes unconditionally (with
 * `refs` possibly 0) — the user naming the plan in the opening prompt is stronger
 * evidence than any number of reads — so the full attributed population is larger
 * than the path-only one. Say which is which wherever either appears.
 */
export const PLAN_MIN_PATH_REFS = 3;

/**
 * The largest ordinal a `round n` / `PR n` LABEL may carry before it is read as a
 * GitHub coordinate rather than a plan ordinal. 649 dispatch descriptions in the
 * corpus carry a PR number above 20 (`Review PR #22`, `Fix gate findings on PR
 * 414`); `Fix round PR428` was read as 428 review rounds, which is how this
 * constant was found.
 */
export const PLAN_MAX_LABEL_ORDINAL = 20;

/**
 * The agent types that make a session an EXECUTOR of a plan rather than a reader
 * of one — the live strip's rule-2 gate.
 *
 * `opus-implementer` and nothing else, and the narrowness is measured rather
 * than cautious: only 34 SESSIONS of the corpus's 18,655 have ever dispatched
 * one (re-measured 2026-08-14), which is the accepted resting scope of the strip
 * (a `/fable-orchestrate`-shaped surface — an ad-hoc session that implements
 * directly shows nothing). The obvious widenings are all wrong at this gate:
 * `general-purpose` is 2,715 dispatches of everything from a grep to a build,
 * and `code-reviewer`/`opus-finder` are review-class — a session that only
 * reviewed someone else's diff did not execute the plan.
 */
export const PLAN_IMPLEMENTER_AGENT_TYPES = ["opus-implementer"] as const;

/**
 * Minutes between reviewer verdicts below which they belong to the SAME review
 * round. A PR reviewed by a 5-finder fan-out is one round; the same PR sent back
 * after fixes is a second. Only the fallback — an explicit round LABEL always
 * wins (see `reviewRounds`).
 */
export const PLAN_ROUND_GAP_MIN = 12;

/** A joinable slug needs at least this many hyphen-separated parts. */
export const PLAN_SLUG_MIN_PARTS = 3;
/** ...and at least this many characters. */
export const PLAN_SLUG_MIN_CHARS = 14;

// ------------------------------------------------------------------- the types

/** One mimir plan file, parsed. `plandir.ts` reads them; this module derives. */
export interface PlanRecord {
  /** Filename without the `.md`/`.mdx` extension — the join key. */
  slug: string;
  /** `plans/<file>`, for display and for the mimir reader link. */
  relPath: string;
  title: string;
  description: string;
  tags: string[];
  planStatus: string | null;
  statusNote: string | null;
  /** The PR ordinals the plan's own slate names, ascending. Often empty. */
  slate: number[];
  /**
   * How many PRs the plan says it has, or **null** when it says nothing.
   * Measured after the table gate below: only 51 of 177 plan files carry a slate
   * in any of its spellings, so null is the majority case and the renderer must
   * degrade to a bare `PR n`.
   *
   * The GREATEST ordinal, not the count. A plan that documents PRs 2-4 (its PR 1
   * having shipped elsewhere) has four, and `slate.length` would render the very
   * label it is the denominator of as "PR 4 of 3".
   */
  total: number | null;
  mtimeIso: string;
}

/** One `message_text(kind='paths')` row, as the join reads it. */
export interface PlanPathRow {
  sessionId: string;
  text: string;
  timestamp: string;
}

/** One session's references to one plan. */
export interface PlanRef {
  slug: string;
  refs: number;
  firstAt: string;
  lastAt: string;
}

/** Which signal attributed a session to its plan. */
export type PlanSignal = "path" | "title";

export interface PlanAttribution {
  slug: string;
  /** Path references. 0 is legal and means the TITLE carried the attribution. */
  refs: number;
  via: PlanSignal;
}

/** One subagent dispatch's description, in launch order. */
export interface DispatchLabel {
  at: string;
  agentType: string | null;
  description: string;
}

/** What the store knows about one session, folded. */
export interface PlanSessionFacts {
  sessionId: string;
  /**
   * The DISPLAY name (`pickDisplayName`) — the leg's label only. The join reads
   * the raw prompt title through `attributeSessions`' `titles`, never this.
   */
  title: string | null;
  project: string;
  host: string;
  startedAt: string;
  endedAt: string;
  costUSD: number;
  totalTokens: number;
  /** Dispatch count by resolved agent type. */
  dispatches: Record<string, number>;
  labels: DispatchLabel[];
}

/** The merge fields this module needs — a structural subset of `PipelineMerge`. */
export interface PlanMerge {
  sessionId: string | null;
  repo: string;
  prNumber: number | null;
  timestamp: string;
  /** The compose of a row dated by its merge (`PipelineMerge.composedAt`). */
  composedAt?: string;
  state: MergeState;
  mode: "campaign" | "ad-hoc";
  reviewed: boolean;
  unreviewed: boolean;
  silentUnreviewed: boolean;
  findings: number;
  /** Verdicts with no closing `Verdict:` line — `ReviewState.verdictMissing`. */
  verdictMissing: number;
  empirical: boolean;
  indexInSession: number;
  campaignIndex: number | null;
  subject: string | null;
}

/**
 * ONE CAMPAIGN CARD — the ledger's `CampaignCard` joined to the spend half
 * `store.campaignUsage` supplies, and the single input of `renderCampaignCard`.
 *
 * HERE and not in `pipelineview.ts` (where it was `PipelineCampaign`, now an
 * alias of this) because a card is a field of the `/api/plans` payload and this
 * file is that payload's browser-safe type home; not in `pipeline-ledger.ts`,
 * which imports nothing at all and could not spell `census`.
 */
export interface CampaignCardData extends CampaignCard {
  census: CampaignCensusRow[];
  /** Null when the session's usage rows are not on this machine yet. */
  totalTokens: number | null;
  costUSD: number | null;
}

/**
 * The join itself, in ONE place — `/api/pipeline` and the plans rollup both
 * build cards, and two copies of it is the cheapest way to break the rule that
 * a card reads the same on both.
 *
 * NULL AND NOT ZERO when `campaignUsage` has no entry (markers synced ahead of
 * usage rows): "$0.00" would read as a campaign that cost nothing.
 */
export function campaignCardData(
  card: CampaignCard,
  usage: CampaignUsage | undefined,
): CampaignCardData {
  return {
    ...card,
    census: usage?.census ?? [],
    totalTokens: usage?.totals.totalTokens ?? null,
    costUSD: usage?.totals.costUSD ?? null,
  };
}

/** One session's stint on a plan. */
export interface PlanLeg {
  index: number;
  sessionId: string;
  title: string | null;
  host: string;
  project: string;
  startedAt: string;
  endedAt: string;
  hours: number;
  costUSD: number;
  totalTokens: number;
  merges: number;
  refs: number;
  via: PlanSignal;
  dispatches: Record<string, number>;
  role: LegRole;
  /** Hours from the LATEST end so far. Negative means the two overlapped. */
  gapHours: number | null;
  /** Started before everything ahead of it had finished — parallel work. */
  concurrent: boolean;
  /** Started after everything ahead of it had ended — a handover. */
  handover: boolean;
  /**
   * The OTHER plans this session's tool paths named at or above
   * `PLAN_MIN_PATH_REFS`, sorted — a session is attributed to exactly ONE plan
   * (the argmax), and this is what that choice cost.
   *
   * 39 merge-bearing corpus sessions reference two or more plans at the
   * threshold and carry 21.1% of the ledger's plan-attributed merges (83 of 393,
   * re-measured on the running dashboard 2026-08-15; the plan's own figures,
   * 44 and 23.6%, predate the title-anchored join of #156), so a leg with a
   * non-empty list is a leg whose hours and dollars were not spent on this plan
   * alone. A page that shows a per-plan cost without saying so is
   * quietly claiming the whole session. Empty on every leg the caller has no
   * reference map for — the strip's `legsFor`, which fetches spans and nothing
   * else — and empty is the honest value there: not "we checked and it is
   * alone", but "nothing to mark", which renders the same as unmarked.
   *
   * NOT NAMED `sharedWith`, which is what the page calls it on screen. The
   * payload guard walks every key against `/percent|pct|ratio|share|coverage/i`
   * (`test/planrollup.test.ts`, the rule that keeps this route compatible with
   * `PIPELINE_PRECISION_BAR_MET`), and `sharedWith` trips it. Loosening a guard
   * against fraction-shaped keys to admit a field that is a list of names is a
   * worse trade than one honest key name, so the KEY is `otherPlans` and the
   * word "shared" lives in the label the reader sees.
   */
  otherPlans: string[];
  /**
   * This leg's CAMPAIGN CARD, when the session ran one — absent otherwise.
   *
   * THE CANONICAL STATEMENT of why the card rides here and rides WHOLE; every
   * other mention (`docs/api.md`) points at this one.
   *
   * A leg IS a session and a campaign IS a session, so the card hangs off the
   * leg rather than off the plan. Only `PlanRollupRow` legs carry it; the live
   * strip's `legsFor` builds spans and nothing else.
   *
   * THE WHOLE CARD, not the fields the leg lacks: of the five keys that look
   * like restatements only three are (`sessionId`, `sessionTitle` = `title`,
   * both the session's display name, `pickDisplayName`, and `project`). A card's `startedAt`/`endedAt` are its FIRST and LAST MERGE
   * while a leg's are the session's first and last usage row; its
   * `totalTokens`/`costUSD` come from `store.campaignUsage` while a leg's come
   * from `store.planSessionAggregates`. Their agreement is a property worth
   * being able to check, not a definition — so the card keeps its own, and
   * `#/plans` draws and `/api/pipeline` serves the same card byte for byte. `merges`
   * is not a restatement either: the card counts CAMPAIGN-MODE merges of the
   * session, the leg every merge of it attributed to this plan.
   */
  campaign?: CampaignCardData;
}

/** One merge of one plan, with its review-round reading. */
export interface PlanPr {
  repo: string;
  prNumber: number | null;
  subject: string | null;
  mergedAt: string;
  state: MergeState;
  mode: "campaign" | "ad-hoc";
  legIndex: number;
  indexInSession: number;
  campaignIndex: number | null;
  reviewed: boolean;
  unreviewed: boolean;
  silentUnreviewed: boolean;
  findings: number;
  /** Verdicts with no closing `Verdict:` line: their findings are unknown, not 0. */
  verdictMissing: number;
  empirical: boolean;
  rounds: number;
  roundsSource: RoundSource;
}

/** One plan's row: every session that worked it, and everything they landed. */
export interface PlanRow {
  slug: string;
  plan: PlanRecord;
  legs: PlanLeg[];
  prs: PlanPr[];
  firstAt: string | null;
  lastAt: string | null;
  activeHours: number;
  costUSD: number;
  totalTokens: number;
  merges: number;
  /**
   * Merges the repo's own `git log` confirmed — `state === "merged"` and nothing
   * else. `merge-unconfirmed` is NOT landed, however likely it is: the ledger
   * keeps the two apart deliberately (`pipeline-ledger.ts`, the "200%" bug, where
   * counting a state twice made a compliance percentage exceed its denominator),
   * and 41 corpus merges are in it.
   */
  landed: number;
  /** Merges whose `gh pr merge` succeeded but which no `git log` has confirmed. */
  mergeUnconfirmed: number;
  /** Legs that started after everything before them ended (trap 5). */
  handovers: number;
  /** Legs that overlapped something ahead of them. */
  concurrentLegs: number;
  /** Legs whose session also worked another plan — see `PlanLeg.otherPlans`. */
  otherPlanLegs: number;
  buildLegs: number;
  findings: number;
  verdictMissing: number;
  maxRounds: number;
  /** Nothing has executed this plan — the backlog. */
  backlog: boolean;
  /**
   * Every merge landed BEFORE the gate phrases were standardized, so an
   * "unreviewed" count over them is NO DATA, not a violation: the phrase the
   * extractor looks for did not exist yet (trap 6).
   */
  preStandard: boolean;
}

// ------------------------------------------------------- the `/api/plans` body
//
// THE PAYLOAD TYPES LIVE HERE, not beside the builder that fills them
// (`src/planrollup.ts`), and the reason is a bundle: `planrollup.ts` VALUE-imports
// `UNLINKED_AGENT` from `./store`, so anything importing it can drag `bun:sqlite`
// into `/app.js`, which does not resolve in a browser. `src/plansview.ts` (PR 4)
// reads this payload, and it reads its shape from here. The builder re-exports
// every name below, so a server-side caller need not know they moved.
//
// `test/planrollup.test.ts` guards the rule at declaration level: this file's
// only `./store` import may be an `import type`.

/** The oldest window `/api/plans` will answer for — see `PLANS_DEFAULT_DAYS`. */
export const PLANS_MAX_DAYS = 3650;

/**
 * The window with no `?since` at all: the FULL CORPUS.
 *
 * Spelled as its own constant because the trap is real and silent.
 * `parsePipelineSince(undefined, now)` returns now − 14 days
 * (`PIPELINE_DEFAULT_DAYS`), so an unconditional call would delete this decision
 * without erroring — the page would show the last fortnight's plans and nothing
 * would say so. The route therefore calls the parser ONLY when `?since` is
 * present, and `test/routes.test.ts` pins the absent case against a plan whose
 * activity is months old.
 */
export const PLANS_DEFAULT_DAYS: number | null = null;

/**
 * WHAT `?since` DOES, in one sentence the payload carries so the page can print
 * it rather than guess.
 *
 * The memo is a FULL-CORPUS rollup and `?since` is a FILTER over it, at PLAN
 * granularity. A plan with no leg and no merge in the window is hidden; a plan
 * that has one is shown WHOLE — its legs, PRs, cost, tokens and span are its
 * entire history, not the window's slice. The alternative (memoizing per-merge
 * rows and re-aggregating per request) buys a windowed cost column at the price
 * of re-running the leg grouping, the round reading and the census fold inside
 * the request, which is the budget this route does not have.
 */
export const PLANS_WINDOW_CAVEAT =
  "`since` selects which PLANS are shown (those with a leg or a merge in the " +
  "window). Every count, cost, token total and span on a shown plan is its " +
  "FULL history, not the window's slice.";

/** One merged PR of a plan, plus the link `repoUrls` could or could not build. */
export interface PlanRollupPr extends PlanPr {
  /**
   * `https://github.com/<owner>/<repo>/pull/<n>`, or **null**.
   *
   * Null whenever `config.repoUrls` has no entry for the merge's canonical repo
   * key, or the merge carries no PR number (a bare `gh pr merge` on the current
   * branch). The client renders an unlinked number in both cases and must not
   * guess: a wrong link on an audit page is worse than no link. The two cases
   * are counted APART — see `PlansPayload.totals.unlinkedPrs`.
   */
  url: string | null;
}

/** One plan's row: the plan file, everything that worked it, everything it landed. */
export interface PlanRollupRow {
  slug: string;
  title: string;
  description: string;
  tags: string[];
  /** `plan_status` frontmatter, or null on the plans that predate it. */
  planStatus: string | null;
  statusNote: string | null;
  relPath: string;
  /** The muninn reader link, or null with no configured `muninnUrl`. */
  url: string | null;
  mtimeIso: string;
  /** The PR ordinals the plan's own slate names, and the greatest of them. */
  slate: number[];
  total: number | null;

  /** Every attributed session, oldest first — see `PlanRow.legs`. */
  legs: PlanRow["legs"];
  prs: PlanRollupPr[];

  firstAt: string | null;
  lastAt: string | null;
  activeHours: number;
  /** Hours from the first leg's start to the last leg's end, overlaps included. */
  spanHours: number;
  costUSD: number;
  totalTokens: number;

  merges: number;
  landed: number;
  mergeUnconfirmed: number;
  handovers: number;
  concurrentLegs: number;
  /**
   * How many of this plan's legs were worked by a session that ALSO referenced
   * another plan at the path threshold — see `PlanLeg.otherPlans`, which names
   * them per leg. A COUNT, never a fraction of the plan's cost: the join
   * assigns a session to one plan and this says how often that choice was made
   * on this row, not how much of the money belongs elsewhere.
   */
  otherPlanLegs: number;
  buildLegs: number;
  findings: number;
  verdictMissing: number;
  maxRounds: number;
  /**
   * What this plan's dispatches were spent DOING — building against
   * reviewing-and-fixing — plus the main loop, which is on neither side.
   *
   * A ROLLUP-ONLY field, like `url` and `census`: `PlanRow` is the join's own
   * output and knows nothing about money per dispatch. `src/rework.ts` states
   * what the classifier can and cannot claim, and carries the rule that DOLLARS
   * go on the wire and the quotient is computed on the way to a screen.
   */
  rework: ReworkSplit;
  /**
   * Σ max(0, rounds − 1) across this plan's merges — the review waves that would
   * not have happened had round 1 passed. See `toRollupRow`.
   *
   * `maxRounds` says how bad the worst merge was; this says how much of it there
   * was. A plan with one four-round PR and a plan with one four-round PR and six
   * more that came back read identically as `maxRounds: 4`. Measured on the
   * production corpus 2026-08-17: 22 of ~185 rows carry a non-zero
   * `reworkRounds`, and the largest is 10.
   */
  reworkRounds: number;
  backlog: boolean;
  preStandard: boolean;

  hosts: string[];
  projects: string[];
  /**
   * The per-agent-type census — from the RESTRICTED `campaignUsage` call, so it
   * covers this plan's MERGE-BEARING legs only. See `PlansPayload.censusScope`.
   *
   * FOLDED ACROSS THOSE LEGS by agent type, `modelTokens` summed and `models`
   * re-sorted from the sum — so the row's "most tokens first" is the plan's
   * ordering and not the first leg's.
   */
  census: CampaignCensusRow[];
  /** How many of `legs` the census above covers. Never more than `legs.length`. */
  censusLegs: number;
}

/** The `GET /api/plans` body. */
export interface PlansPayload {
  /** When this RESPONSE was built. See `refreshedAt` for the data's own age. */
  generatedAt: string;
  /**
   * When the warm rollup last finished rebuilding on the ingest tick, or null.
   *
   * Stamped when the build ENDS, not when it starts: the build is ~440 ms and
   * the field is the data's age, so a start stamp is that age plus a lie the
   * size of the number the same payload reports as `refreshMs`.
   */
  refreshedAt: string | null;
  /**
   * How long that rebuild took, in ms — the tick-budget term. **Null when the
   * last refresh THREW**: the rows below are the previous build's, and no
   * duration describes them any more (`refreshError` says what happened).
   */
  refreshMs: number | null;
  /**
   * The last refresh failed, and this is the error — otherwise null.
   *
   * Carried in the payload because the alternative is invisibility: `refresh`
   * swallows the throw (right: a stale rollup is a small wrong, taking the
   * ingest loop down is a large one) and keeps serving the last good rows, so
   * without this field a rollup failing every tick renders as a perfectly
   * healthy page whose data is quietly hours old.
   */
  refreshError: string | null;
  /**
   * The ingest loop is SHEDDING this rollup's refresh under load, or null when
   * it is not — the counterpart to `refreshedAt`, which alone reads as a dead
   * loop. At the shed's cap (a 20-tick gap at the default cadence of 5)
   * `refreshedAt` sits ~26 min back (`src/tickloop.ts`) with nothing on the
   * page saying why; this is what says why.
   *
   * Filled by the ROUTE, not by the rollup build: it is the loop's state at the
   * moment of the request, and a field stamped into the memo would be the state
   * at the last refresh — which is by definition the last tick that did NOT
   * shed, so it would read `null` for the whole of every shed run.
   */
  shed: {
    /** Ticks since the last one that ran the refresh — real ticks, not due ones. */
    skippedTicks: number;
    /** Ticks until the one that runs the next refresh; 1 means "the next tick runs it". */
    nextRefreshInTicks: number;
  } | null;
  /**
   * A `planDir` is configured on this host — a CONFIG fact, not a data one.
   *
   * Deliberately not "there are plans to show": `refreshedAt` answers that, and
   * conflating the two would tell an operator whose plans directory has been
   * renamed or unmounted that the feature is switched off. `configured: true`
   * with `refreshedAt: null` and an empty list is exactly that state, and it is
   * the one worth being able to see.
   */
  configured: boolean;
  /** The effective window start, or **null** for the full corpus (the default). */
  since: string | null;
  /** The ceiling `since` is clamped to, in days. */
  maxDays: number;
  /** What `since` does — see `PLANS_WINDOW_CAVEAT`. */
  windowCaveat: string;
  /** Which legs the per-plan `census` covers — see `PlanRollupRow.census`. */
  censusScope: "merge-bearing-legs";
  muninnUrl: string | null;
  /**
   * The window reaches back past the day the gate phrases were standardized, so
   * a client must caveat any review-shaped number over it. Always true for the
   * full-corpus default; carried anyway so the page reads one field.
   */
  preStandardization: boolean;
  rulesStandardized: string;
  rulesStandardizedDate: string;
  /**
   * The LATER boundary that belongs to the compressed campaign line alone —
   * `/api/pipeline` carries the same field for the same reason. A card whose
   * `preStandardPhrase` is true has NO DATA about its campaign-line gates
   * rather than a violation, and this is the date it prints.
   */
  campaignPhraseStandardizedDate: string;
  /** The verdict-clustering gap the `inferred` round source was read with. */
  roundGapMin: number;
  /** Sums over the plans in THIS response — recomputed when `since` filters. */
  totals: {
    plans: number;
    executed: number;
    backlog: number;
    legs: number;
    handovers: number;
    merges: number;
    landed: number;
    mergeUnconfirmed: number;
    findings: number;
    verdictMissing: number;
    costUSD: number;
    totalTokens: number;
    /**
     * Merges carrying a PR NUMBER that `config.repoUrls` cannot link — the
     * operator's backlog, and the count `unlinkedRepos` names the repos for.
     *
     * Deliberately NOT "every PR with no url": a merge with no number
     * (`numberlessMerges`) is unlinkable whatever the operator does, and
     * counting it here put a fully-configured repo on a to-do list that nothing
     * could ever clear.
     */
    unlinkedPrs: number;
    /**
     * Merges with no PR number at all — a bare `gh pr merge` on the current
     * branch. 14 of the production ledger's 1,065 merges (2026-08-14). Not a
     * config gap and never linkable; kept as its own count so the information
     * survives being separated from `unlinkedPrs`.
     */
    numberlessMerges: number;
  };
  /**
   * The repo keys this response holds NUMBERED merges for that
   * `config.repoUrls` cannot link, sorted — the operator's to-do list, and the
   * reason `unlinkedPrs` is not a mystery. A COUNT and a list of names; never a
   * coverage percentage.
   */
  unlinkedRepos: string[];
  plans: PlanRollupRow[];
  /**
   * THE CAMPAIGNS NO PLAN ROW SHOWS — every campaign card the ledger built
   * that no rendered leg consumed, newest last-merge first. Usually that means
   * the plan join could not attribute the session; it also catches a session
   * attributed by title whose usage rows have not arrived yet (no leg to hang
   * on), so the two lists partition the ledger's campaigns by construction.
   *
   * It exists because the cards moved here from `#/pipeline` and a card must
   * not be able to lose its only surface in the move. Measured on the full
   * production corpus 2026-08-15: 94 campaign sessions, 82 attributed to a plan
   * (their cards hang off `PlanLeg.campaign`), **12 unattributed** — all of them
   * between 2026-07-07 and 2026-07-25, before the campaign phrase existed, so
   * every one carries `preStandardPhrase` and renders as no data rather than as
   * a violation.
   *
   * FILTERED BY `?since` ON ITS OWN LAST MERGE (see `filterPlansSince` — NOT
   * the rule a plan row takes, which also counts usage activity, and NOT the
   * rule a leg card takes, which rides its row): a card whose last merge
   * predates the window drops WHOLE, and a card that survives is shown whole —
   * its counts are the session's entire campaign history, not the window's
   * slice. Under a 14-day window this list is empty on today's corpus because
   * the 12 last merged in July, not because every recent campaign has a plan.
   *
   * NOT narrowed by anything else the page offers: the facet chips filter plan
   * rows, and a campaign with no plan row is not one.
   */
  unplannedCampaigns: CampaignCardData[];
}

// -------------------------------------------------------------- the slug rules

/**
 * The ingest-time normalization of a `paths` row, re-implemented for the MATCH
 * side of the join.
 *
 * `toolPathsFromEntry` (`src/parse.ts`) turns `/`, `.`, `-` and `_` into spaces
 * and collapses whitespace runs BEFORE the row is stored, so
 * `plans/claude-usage-live-agents.mdx` is on disk as
 * `plans claude usage live agents mdx`. That ingest normalization — not FTS
 * tokenization — is what the match has to agree with, and this function is the
 * agreement.
 */
export function normalizePathText(text: string): string {
  return text.replace(/[^A-Za-z0-9]+/g, " ").trim().toLowerCase();
}

/**
 * Is this slug specific enough to be a join key at all?
 *
 * `index` matched 1038 sessions as a bare substring, which is what this rule
 * exists to refuse. `yggdrasil-roadmap` (2 parts) is the known, deliberate
 * exclusion — a real plan file that this rule makes unjoinable, listed in the
 * test table rather than discovered later as a silent zero row.
 */
export function isJoinableSlug(slug: string): boolean {
  return (
    slug.split("-").filter(Boolean).length >= PLAN_SLUG_MIN_PARTS &&
    slug.length >= PLAN_SLUG_MIN_CHARS
  );
}

/**
 * The anchor a `paths` row must contain for the session to have read this plan:
 * `" plans <normalized slug> md"`.
 *
 * TWO properties, and both were review blockers.
 *
 * **Extension anchoring, not prefix suppression.** Nine slugs in `plans/` are
 * strict prefixes of another, so a bare-substring match hands every child's
 * session to its parent as well: measured, 43 sessions hit a prefix collision and
 * the parent won or tied in 43 of 43, and `claude-usage-live-agents-nesting` —
 * seven landed PRs — rendered as an EMPTY row. Suppressing the parent whenever a
 * child matches is not the fix either: it is evidence-blind, flipped 8 of 260
 * sessions to the wrong plan and inverted the spec-driven family. Anchoring on
 * the extension instead makes the two STRUCTURALLY distinguishable —
 * `plans claude usage live agents md` cannot occur inside
 * `plans claude usage live agents nesting mdx` — so no suppression rule is
 * needed at all.
 *
 * The trailing `md` is a PREFIX of both `md` and `mdx` (the normalization has
 * already split the dot off), which is deliberate: three sessions work plans that
 * were renamed `.md` -> `.mdx` mid-flight, and a `mdx`-only anchor loses them.
 *
 * **The leading space is the word boundary,** and callers must pad the row (see
 * `pathTextHaystack`). FTS narrowing matches the TOKEN `plans`; a substring
 * matcher does not, so `%plans %` is also satisfied by `workplans …` — 4 corpus
 * rows do exactly that (re-measured 2026-08-14 over all 152,486 `paths` rows; the
 * 7 quoted here before counted rows that ALSO contain the token).
 * Without the boundary "the narrowed rows are a superset of
 * the matched rows" is not a property, and the narrowed and unnarrowed joins are
 * only equal by luck.
 */
export function planAnchor(slug: string): string {
  return ` plans ${normalizePathText(slug)} md`;
}

/**
 * The row text an anchor is matched against: lowercased and padded with one
 * leading space, so `planAnchor`'s boundary is satisfied at position 0 too.
 * Stored `paths` text has already had every whitespace run collapsed to a single
 * space by `toolPathsFromEntry`, so one space is the whole boundary vocabulary.
 */
export function pathTextHaystack(text: string): string {
  return ` ${text.toLowerCase()}`;
}

/** The anchor table for a set of slugs, unjoinable ones dropped. */
export function planAnchors(slugs: Iterable<string>): { slug: string; anchor: string }[] {
  const out: { slug: string; anchor: string }[] = [];
  for (const slug of slugs) {
    if (isJoinableSlug(slug)) out.push({ slug, anchor: planAnchor(slug) });
  }
  return out;
}

/**
 * session -> the plans its tool paths named, strongest first.
 *
 * Order-independent and streaming: the caller decides whether the rows arrived
 * from a full `message_text` scan or from the FTS-narrowed one, and the answer
 * must be the same either way. `test/plans.test.ts` pins that (trap 2) and
 * `scripts/plan-join-acceptance.ts` measures it over the corpus.
 */
export function planRefsBySession(
  rows: Iterable<PlanPathRow>,
  slugs: Iterable<string>,
): Map<string, PlanRef[]> {
  const acc: PlanRefAccumulator = new Map();
  accumulatePlanRefs(acc, rows, planAnchors(slugs));
  return finalizePlanRefs(acc);
}

/** session -> slug -> running ref count: `planRefsBySession`'s state, kept by
 * `LivePlanIndex` across refreshes so a pass can fold in only the new rows. */
export type PlanRefAccumulator = Map<string, Map<string, PlanRef>>;

/** Fold `rows` into `acc`. Additive, so rows split across passes give the same
 * counts as one pass over all of them. */
export function accumulatePlanRefs(
  acc: PlanRefAccumulator,
  rows: Iterable<PlanPathRow>,
  anchors: readonly { slug: string; anchor: string }[],
): void {
  for (const row of rows) {
    if (!row.sessionId) continue;
    const hay = pathTextHaystack(row.text);
    for (const { slug, anchor } of anchors) {
      if (!hay.includes(anchor)) continue;
      let plans = acc.get(row.sessionId);
      if (!plans) acc.set(row.sessionId, (plans = new Map()));
      const prev = plans.get(slug);
      if (!prev) {
        plans.set(slug, { slug, refs: 1, firstAt: row.timestamp, lastAt: row.timestamp });
      } else {
        prev.refs++;
        if (row.timestamp < prev.firstAt) prev.firstAt = row.timestamp;
        if (row.timestamp > prev.lastAt) prev.lastAt = row.timestamp;
      }
    }
  }
}

/** The sorted per-session lists. COPIES each ref, because the accumulator keeps
 * mutating after the result is published. */
export function finalizePlanRefs(acc: PlanRefAccumulator): Map<string, PlanRef[]> {
  const out = new Map<string, PlanRef[]>();
  for (const [sessionId, plans] of acc) {
    out.set(
      sessionId,
      [...plans.values()]
        .map((r) => ({ ...r }))
        .sort((a, b) => b.refs - a.refs || a.slug.localeCompare(b.slug)),
    );
  }
  return out;
}

/**
 * The plan named in a session's TITLE, or null.
 *
 * Two spellings, in order:
 *
 * 1. **Extension-anchored path** — `plans/<slug>.md`/`.mdx` in the title, the
 *    same structural anchor the path join uses, so a child slug in the title
 *    cannot be read as its parent.
 * 2. **A bare slug**, which is how `/fable-orchestrate <slug> — …` names it. The
 *    LONGEST containing slug wins, never the first one the directory listing
 *    happened to yield: `muninn-spec-driven-dev-loop` is contained in
 *    `muninn-spec-driven-dev-loop-handover`, so directory order decided which of
 *    the two a title meant. Length is the same structural disambiguation the
 *    extension anchor performs on the path side.
 *
 *    ...and the containment needs a WORD BOUNDARY, which a bare `includes` does
 *    not have: a title naming `claude-usage-live-agents-nesting-v2` contains the
 *    `-nesting` slug as a strict prefix and was attributed to it. Both sides must
 *    be a non-`[A-Za-z0-9-]` character or the string edge. This is the same
 *    structural argument as the path side's extension anchor, applied to the one
 *    place on the title side that had no anchor to lean on.
 *
 * This is the WEAKER signal by coverage — only 83 of the 18,431 stored titles
 * contain a joinable slug (re-measured 2026-08-14 against the production corpus
 * and 177 plan files), and `/api/live` shows Claude Code's auto-generated name
 * rather than this one — but it is the STRONGER signal per hit, because it is
 * what the user typed. Hence `attributeSessions` lets it win with zero path
 * references.
 */
export function planSlugFromTitle(
  title: string | null | undefined,
  slugs: Iterable<string>,
): string | null {
  if (!title) return null;
  const known = new Set<string>();
  for (const s of slugs) if (isJoinableSlug(s)) known.add(s);

  for (const m of title.matchAll(/plans\/([A-Za-z0-9._-]+?)\.mdx?\b/g)) {
    if (known.has(m[1]!)) return m[1]!;
  }
  let best: string | null = null;
  for (const slug of known) {
    if (!containsSlugAsToken(title, slug)) continue;
    if (best === null || slug.length > best.length || (slug.length === best.length && slug < best)) {
      best = slug;
    }
  }
  return best;
}

/** Slug characters — what may NOT sit against a bare-slug title match. */
const SLUG_CHAR = /[A-Za-z0-9-]/;

/** Does `title` contain `slug` fenced by a non-slug character or a string edge? */
function containsSlugAsToken(title: string, slug: string): boolean {
  for (let i = title.indexOf(slug); i >= 0; i = title.indexOf(slug, i + 1)) {
    const before = i === 0 ? "" : title[i - 1]!;
    const after = title[i + slug.length] ?? "";
    if (!SLUG_CHAR.test(before) && !SLUG_CHAR.test(after)) return true;
  }
  return false;
}

/**
 * session -> its plan, from both signals.
 *
 * A title hit attributes with zero path references — the user naming the plan in
 * the opening prompt is stronger evidence than any number of reads — but it does
 * NOT overrule a conflicting path argmax that already clears
 * `PLAN_MIN_PATH_REFS`. That exemption is for sessions BELOW the threshold, and
 * reading it as an unconditional override misattributed 8 corpus sessions:
 * `e6eb8ead`'s title names `muninn-hivemind-correlation-followups` while 22 path
 * references name `claude-hivemind-reply-correlation`, and this plan's own stop
 * trigger is that a wrong attribution is worse than none. So: when the argmax
 * names a DIFFERENT plan at >= minRefs AND STRICTLY MORE references than the
 * title's own plan, the path signal wins; the title attributes in every other
 * case, including a tie, refs below the threshold and refs of 0.
 *
 * Ties inside the path signal break alphabetically so the answer does not depend
 * on iteration order — which is exactly why a tie may not overrule the title: the
 * winner would be a `localeCompare`, not evidence.
 */
export function attributeSessions(input: {
  refs: ReadonlyMap<string, PlanRef[]>;
  titles?: ReadonlyMap<string, string | null>;
  slugs: Iterable<string>;
  /** Sessions to consider even if they have no path refs (e.g. the ledger's). */
  extraSessionIds?: Iterable<string>;
  minRefs?: number;
}): Map<string, PlanAttribution> {
  const minRefs = input.minRefs ?? PLAN_MIN_PATH_REFS;
  const slugs = [...input.slugs];
  const sessionIds = new Set<string>(input.refs.keys());
  for (const id of input.extraSessionIds ?? []) sessionIds.add(id);

  const out = new Map<string, PlanAttribution>();
  for (const sessionId of sessionIds) {
    const list = input.refs.get(sessionId) ?? [];
    const top = list[0];
    const strongPath = top && top.refs >= minRefs ? top : null;
    const fromTitle = planSlugFromTitle(input.titles?.get(sessionId) ?? null, slugs);
    const titleRefs = list.find((r) => r.slug === fromTitle)?.refs ?? 0;
    // STRICTLY out-refs, not merely "is a different slug". The argmax breaks ties
    // with `localeCompare`, so on equal reference counts the old test handed the
    // session to whichever slug sorts first — readdir alphabetics beating the name
    // the user typed. A tie is not a stronger signal, so the title keeps it.
    const pathBeatsTitle =
      !!strongPath && strongPath.slug !== fromTitle && strongPath.refs > titleRefs;
    if (fromTitle && !pathBeatsTitle) {
      out.set(sessionId, { slug: fromTitle, refs: titleRefs, via: "title" });
      continue;
    }
    if (strongPath) {
      out.set(sessionId, { slug: strongPath.slug, refs: strongPath.refs, via: "path" });
    }
  }
  return out;
}

// ------------------------------------------------------------- the label rules

/**
 * A PLAN-review label: the `/plan-review-loop` reviewing a DOCUMENT, not a diff.
 *
 * ~25 distinct corpus labels are these (`Round 3 blind plan review`), and reading
 * them as review rounds reports "round 5" on a plan that has landed nothing.
 *
 * The shape is `plan review` and NOTHING ELSE — deliberately not `blind`, which
 * would also discard `Full-blind gate review round 5` and
 * `Round 4: full-blind gate PR C`. Those are the fable-orchestrate gate on a
 * DIFF, i.e. exactly the rounds this count should include.
 */
export function isPlanReviewLabel(description: string): boolean {
  return /plan\s+review/i.test(description);
}

/** The first `PR <n>` coordinate in a label, or null. */
export function prCoordinateInLabel(description: string): number | null {
  const m = /PR\s*#?(\d+)/i.exec(description);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

/**
 * Context for reading a round label off a dispatch description.
 *
 * `prNumber` is the PR the label is being read FOR: a merge's own number
 * historically, and **null for a session that has not merged yet**, which is the
 * live case and the strip's most valuable moment ("PR 1, round 2" before there is
 * anything to match against). 6 corpus round-labels sit in sessions with no merge
 * at all — the historical shadow of exactly that case.
 */
export interface RoundLabelContext {
  prNumber: number | null;
}

/**
 * The review-round ordinal a dispatch label states, or null.
 *
 * Three rules, each a measured defect:
 *
 * - **Strip the PR coordinate before reading the ordinal.** `Fix round PR428` has
 *   one number in it and it is a GitHub coordinate; reading `round\s*#?(\d+)` off
 *   the raw string reported 428 review rounds.
 * - **Bound the ordinal at `PLAN_MAX_LABEL_ORDINAL`**, for what the strip misses.
 * - **Match the coordinate against the merge only when the coordinate cannot be a
 *   PLAN ordinal** — that is, only above `PLAN_MAX_LABEL_ORDINAL`. This refines
 *   the spec's coordinate-match clause, and the refinement is the measurement:
 *   campaign labels write the plan's own ordinal (`PR2 fix round (opus)`,
 *   `Round 4: full-blind gate PR 3`) while the merge carries GitHub's number, so
 *   the two collide by construction. Unconditional matching discarded **37
 *   distinct labels across 44 dispatches** — session `7495f3ce`, the
 *   limit-projection build leg, rendered all six of its PRs as `rounds=1`. Above
 *   20 there is no such collision: a coordinate that large is a GitHub number on
 *   both sides, so a mismatch really is evidence of another PR, and that is where
 *   the clause keeps its value. Still gated on `ctx.prNumber` being non-null,
 *   which is the live case PR 2 needs.
 */
export function roundOrdinalFromLabel(
  description: string,
  ctx: RoundLabelContext = { prNumber: null },
): number | null {
  if (isPlanReviewLabel(description)) return null;
  if (coordinateNamesAnotherPr(description, ctx)) return null;
  const stripped = description.replace(/PR\s*#?\d+/gi, " ");
  const m = /round\s*#?(\d+)/i.exec(stripped);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 1 && n <= PLAN_MAX_LABEL_ORDINAL ? n : null;
}

/**
 * Is this label's `PR n` a GitHub coordinate for a DIFFERENT merge?
 *
 * Only above `PLAN_MAX_LABEL_ORDINAL`, and only when the merge has a number of its
 * own — see `roundOrdinalFromLabel` for the 37-label measurement that scoped it.
 */
function coordinateNamesAnotherPr(description: string, ctx: RoundLabelContext): boolean {
  const coordinate = prCoordinateInLabel(description);
  return (
    coordinate !== null &&
    coordinate > PLAN_MAX_LABEL_ORDINAL &&
    ctx.prNumber !== null &&
    coordinate !== ctx.prNumber
  );
}

/** A `fix round` label carrying no ordinal — evidence of a round without a number. */
export function isUnnumberedFixRound(
  description: string,
  ctx: RoundLabelContext = { prNumber: null },
): boolean {
  if (roundOrdinalFromLabel(description, ctx) !== null) return false;
  if (isPlanReviewLabel(description)) return false;
  if (coordinateNamesAnotherPr(description, ctx)) return false;
  return /\bfix round\b/i.test(description.replace(/PR\s*#?\d+/gi, " "));
}

/**
 * Where a round count came from — the page must be able to say `~`.
 *
 * `assumed` is its own value on purpose. A REVIEWED merge had at least one round
 * even when nothing named it, and folding that into the count while leaving the
 * source at `none` desynced the two: 49 corpus PRs read "1 round, source none",
 * which a renderer can present either as exact or as missing and neither is true.
 */
export type RoundSource = "labelled" | "inferred" | "assumed" | "none";

export interface ReviewRoundInfo {
  rounds: number;
  /** From an explicit `round n` / `fix round` label. Exact. */
  labelled: number;
  /** From time-clustering verdicts. A proxy, never validated by hand. */
  inferred: number;
  source: RoundSource;
}

/**
 * How many review rounds one merge went through.
 *
 * A round is a WAVE of reviewer dispatches, not a reviewer: a PR reviewed by a
 * 5-finder fan-out is one round, and the same PR re-reviewed after fixes is two.
 * An explicit label WINS; the clustering below is only the fallback for merges
 * whose reviewers were dispatched unlabelled.
 */
export function reviewRounds(
  verdictTimes: readonly string[],
  labels: readonly DispatchLabel[],
  ctx: RoundLabelContext = { prNumber: null },
): ReviewRoundInfo {
  const ordinals = new Set<number>();
  let fixRounds = 0;
  for (const l of labels) {
    const n = roundOrdinalFromLabel(l.description, ctx);
    if (n !== null) ordinals.add(n);
    else if (isUnnumberedFixRound(l.description, ctx)) fixRounds++;
  }
  // A numbered "round 3" means three rounds happened. Unnumbered "fix round"
  // labels count as ONE BETWEEN THEM — not one each, and deliberately not "one
  // plus the round it is fixing", which the prototype assumed.
  //
  // Per WAVE rather than per DISPATCH, because a fix round is a fan-out: session
  // f04e659e dispatched "A fix round" and "C fix round" as one round of fixes, and
  // counting dispatches reported three rounds for merges that had one. A flat 1 is
  // the simpler of the two available rules (the other being to time-cluster them
  // like the verdict fallback below) and it costs nothing: genuinely separate
  // waves leave verdicts minutes apart, which the clustering sees and `max` picks
  // up. `Fix round PR428` must still yield 1 round — acceptance 7.
  const labelled = ordinals.size ? Math.max(...ordinals) : fixRounds ? 1 : 0;

  const times = [...verdictTimes].sort();
  let inferred = 0;
  let last = -Infinity;
  for (const t of times) {
    const ms = Date.parse(t);
    if (!Number.isFinite(ms)) continue;
    if (ms - last > PLAN_ROUND_GAP_MIN * 60_000) inferred++;
    last = ms;
  }
  const rounds = Math.max(labelled, inferred);
  return {
    rounds,
    labelled,
    inferred,
    source: labelled ? "labelled" : inferred ? "inferred" : "none",
  };
}

/**
 * Review verbs that make a `PR n` in a label a COORDINATE rather than a step.
 *
 * WORD-BOUNDED on both sides, and the two sides do different work. Unbounded, the
 * pattern fired inside ordinary words: `Implement PR 3 prefix guard` and
 * `Implement PR 5 fixes the axis` both contain `fix` and both had their step
 * nulled. A leading `\b` alone fixes `prefix`; the inflections need the trailing
 * one, which is why `review`/`verif`/`finder` carry a `\w*` — `Reviewer`,
 * `reviews` and `verifies` are review labels and must still reject, while `fix`
 * stays exact so `fixes` and `fixed` do not. `Implement PR 2 (fix the layout)`
 * still nulls, which is the spec's rule and is deliberate.
 */
const STEP_REVIEW_VERB = /\b(review\w*|verif\w*|fix|finder\w*)\b/i;

/**
 * The plan STEP a dispatch label states — "which PR of the plan is being built".
 *
 * `step` gets its OWN extraction and deliberately not `round`'s. That rule works
 * by DELETING the `PR <n>` token before reading an ordinal; applied here it would
 * delete the only number `step` has and `step` would be permanently null. So:
 *
 * - **No review verb** (`review`, `verify`, `fix`, `finder`) anywhere in the
 *   label — that is what rejects `Review PR #18`, the leak the bound alone
 *   misses, and `Fix round PR428`.
 * - **Bounded at `PLAN_MAX_LABEL_ORDINAL`** — 649 descriptions carry a PR number
 *   above 20, and those are GitHub coordinates.
 * - **Position is deliberately NOT part of the rule.** The dominant orchestrator
 *   label is `Implement PR 2 uniform row`, where the coordinate is not leading;
 *   requiring leading position dropped availability from 17 of 34 sessions to 6.
 * - **`P<n>` counts when no in-bound `PR n` does** (`Implement P3 theme page`).
 *
 * The verb clause is a per-LABEL guard, not a coverage lever: at session level
 * `bound` and `verb+bound` both give 17 of 34 (`PR n` labels only, 2026-08-14).
 */
export function stepFromLabel(description: string): number | null {
  if (STEP_REVIEW_VERB.test(description)) return null;
  return sliceInLabel(description)?.n ?? null;
}

/** A plan slice a label names: `PR 3` / `P3` → { n: 3, sub: "" }, `P4b` → { n: 4, sub: "b" }. */
interface LabelSlice {
  n: number;
  sub: string;
}

/**
 * THE ONE PARSER for which slice a label names, so the step, the round's change
 * point and its other-slice skip cannot disagree: the number and its letter come
 * from ONE match. The first `PR n` wins when in bound; an out-of-bound one is a
 * GitHub number, so `Implement P3 (PR #312a)` falls back to `P3`. `P<n>` is
 * case-sensitive and word-bounded, so `P2P` and `p1a` stay out; a letter counts
 * only when a non-alphanumeric follows it, so `PR 2a11y` is plain 2.
 */
function sliceInLabel(description: string): LabelSlice | null {
  const inBound = (m: RegExpExecArray | null): LabelSlice | null => {
    const n = m ? Number(m[1]) : NaN;
    return n >= 1 && n <= PLAN_MAX_LABEL_ORDINAL ? { n, sub: (m?.[2] ?? "").toLowerCase() } : null;
  };
  return (
    inBound(/PR\s*#?(\d+)(?:([a-z])(?![a-z0-9]))?/i.exec(description)) ??
    inBound(/\bP(\d+)(?:([a-z])(?![a-z0-9]))?\b/.exec(description))
  );
}

/**
 * The step a session is on: the LATEST qualifying label by dispatch time. A
 * campaign dispatches many, and the newest is where it has got to. Null when no
 * label qualifies — an even split, not a corner: 17 of the 34 implementer
 * sessions carry a step and 17 do not (measured 2026-08-14) — which is why PR 2
 * renders the step fragment as optional rather than as a blank.
 *
 * TIE-BROKEN IN JS, not in SQL. `planDispatches` orders by `at` alone and a
 * fan-out is launched inside one millisecond, so `>=` on equal `at` took whichever
 * row SQLite happened to return last and the answer moved between runs. Same
 * instant means the same wave, so the greater ordinal wins: it is where the
 * session has got to, and it does not depend on array order. (The query's ORDER BY
 * carries `agent_id` as well now, so the rows are stable too — but the rule here
 * is what makes the answer independent of them.)
 */
export function stepForSession(labels: readonly DispatchLabel[]): number | null {
  let best: { at: string; step: number } | null = null;
  for (const l of labels) {
    const step = stepFromLabel(l.description);
    if (step === null) continue;
    if (best === null || l.at > best.at || (l.at === best.at && step > best.step)) {
      best = { at: l.at, step };
    }
  }
  return best?.step ?? null;
}

/**
 * The review round a session is on RIGHT NOW: the latest labelled ordinal by
 * dispatch time.
 *
 * The live twin of `stepForSession`, and deliberately not `reviewRounds`. That
 * one answers "how many rounds did this merge go through", folding in the
 * time-clustered verdict fallback; asked of a whole running session it would
 * count every review wave the session has ever launched — five PRs' worth of
 * fan-outs reported as "round 12" on the PR being built now. The strip's
 * question is smaller and has an exact answer or none: what did the orchestrator
 * call the wave it is in.
 *
 * NO `prNumber` IS PASSED, and that is the live half of trap 4's rule. The
 * coordinate-must-match-the-merge clause is scoped to the historical join
 * (`RoundLabelContext.prNumber`); a running campaign has labelled rounds BEFORE
 * its first merge — "PR 1, round 2" is the strip's most valuable moment — and
 * there is nothing to match against. `roundOrdinalFromLabel`'s default context
 * is exactly that, so the clause simply does not fire here.
 *
 * NULL FOR AN UNNUMBERED `fix round` LABEL, which `reviewRounds` counts as 1.
 * "A round is happening" and "this is round 1" are different claims, and the
 * strip renders an ordinal: printing `round 1` for the third unnumbered fix wave
 * of the day would be the strip's only confident lie.
 *
 * Same tie-break as `stepForSession` and for the same reason: a fan-out is
 * launched inside one millisecond, so on an equal `at` the greater ordinal wins
 * rather than whichever row the query returned last.
 *
 * SCOPED TO THE STEP, which is the whole of what makes it "right now" rather
 * than "at some point". A round is a coordinate INSIDE a PR, so only the labels
 * at or after the instant the step last CHANGED value are candidates: this session dispatched
 * `Fix round 2 PR 156` at 17:34 and `Implement PR 2: live strip` at 18:02, and
 * the live dashboard then read `PR 2 of 6 · round 2` — round 2 of the PR before
 * it, on the line that says which PR this is. When the session has NO step label
 * (half the population: 17 of the 34 sessions that have ever dispatched an
 * implementer number a PR, 17 do not) every label stays a candidate, since
 * scoping to a step that does not exist would blank the round for half the
 * sessions that have one.
 *
 * A same-slice label (`P1 class check`, `Rebuild P2 v3`, a second implementer on
 * PR 2) does not move the boundary, so the round survives it. A sub-slice letter
 * does (`PR 1b` after `PR 1a`), and so does a return to an earlier slice: the
 * change point is the newest one, so that slice's old round stays dropped.
 *
 * A round label naming ANOTHER slice is skipped: pipelined campaigns dispatch
 * `P2 fix round 1` after `Implement P3`, or `PR 1a fix round 2` after
 * `Implement PR 1b`. Every slice reading goes through `sliceInLabel`. A round
 * label the skip cannot tell apart from the current slice still counts and can
 * OVER-report: one naming no slice (`Verify orientation-cost round 2`), or a
 * letter on only one side (`Fix round 2 PR 1` while on 1b).
 */
export function roundForSession(labels: readonly DispatchLabel[]): number | null {
  // At-or-AFTER, not after: an orchestrator that launches the next implement and
  // a review wave in one fan-out writes both inside a millisecond, and the tie
  // rule everywhere else here is that the same instant is the same wave.
  // The boundary is where the step last CHANGED to its current value, so a
  // same-slice label (`P1 class check`, `Rebuild P2 v3`) does not blank the round.
  // The sub-slice letter is part of that value: `PR 1b` is a new slice after `PR 1a`.
  // Ties sort by number then letter, so the answer does not depend on row order.
  const steps = labels
    .map((l) => ({ at: l.at, slice: stepFromLabel(l.description) === null ? null : sliceInLabel(l.description) }))
    .filter((l): l is { at: string; slice: LabelSlice } => l.slice !== null)
    .sort((a, b) =>
      a.at < b.at ? -1 : a.at > b.at ? 1 : a.slice.n - b.slice.n || (a.slice.sub < b.slice.sub ? -1 : a.slice.sub > b.slice.sub ? 1 : 0),
    );
  let stepAt: string | null = null;
  let current: LabelSlice | null = null;
  for (const l of steps) {
    if (current === null || l.slice.n !== current.n || l.slice.sub !== current.sub) stepAt = l.at;
    current = l.slice;
  }
  let best: { at: string; round: number } | null = null;
  for (const l of labels) {
    if (stepAt !== null && l.at < stepAt) continue;
    // A round label naming ANOTHER slice belongs to it: pipelined campaigns
    // dispatch `P2 fix round 1` after `Implement P3`, and `PR 1a fix round 2`
    // after `Implement PR 1b`. A bare number (`Fix round 2 PR 1`) matches any letter.
    const names = sliceInLabel(l.description);
    if (current !== null && names !== null) {
      if (names.n !== current.n) continue;
      if (names.sub && current.sub && names.sub !== current.sub) continue;
    }
    const round = roundOrdinalFromLabel(l.description);
    if (round === null) continue;
    if (best === null || l.at > best.at || (l.at === best.at && round > best.round)) {
      best = { at: l.at, round };
    }
  }
  return best?.round ?? null;
}

/**
 * What a LIVE session says about the plan it is executing — the `/api/live`
 * payload's `plan` field, and the whole of what the strip renders.
 *
 * Every ordinal here is nullable except the leg pair, and each null is a
 * measured majority rather than an error state: `total` is absent for the 126 of
 * 177 plan files that carry no slate at all (Blocker 3), `step` for the sessions
 * whose dispatch labels never numbered a PR (17 of 34 carry one), and `round`
 * until the first review wave is labelled. The renderer degrades per field —
 * `PR 2 of 6`, `PR 2`, or no step fragment at all — and `leg`/`legs`/`round`
 * render independently of that fragment, because the majority case has no
 * bounded step and would otherwise render nothing.
 */
export interface LivePlanStrip {
  slug: string;
  /** The plan's own title, from frontmatter or its `# ` heading. */
  title: string;
  /** The muninn reader link, or null with no configured `muninnUrl`. */
  url: string | null;
  /** Which PR of the plan this session is building (`PR 2`), or null. */
  step: number | null;
  /** How many PRs the plan's own slate names, or null when it names none. */
  total: number | null;
  /** The review round the latest dispatch label states, or null. */
  round: number | null;
  /**
   * This session's ordinal among the plan's legs, oldest first. Null (with
   * `legs` and `handovers`) for a session identified only by its first prompt
   * that the corpus attribution does not hold, which `/api/plans` never counts.
   */
  leg: number | null;
  /** How many legs the plan has had, this one included. */
  legs: number | null;
  /** How many of those legs began after everything before them had ended. */
  handovers: number | null;
  // NO `via` FIELD, and its absence is a decision rather than an omission: the
  // shipped identification rule requires the title and the path match to name
  // the SAME plan (see `LivePlanIndex.agreedSlug` and the skip trigger it records),
  // so a signal field could only ever say "both". If the rule is ever widened
  // back to "title else path", this is where the discriminator goes.
}

// -------------------------------------------------------------- the plan parse

/**
 * Hours between two ISO instants, floored at 0 — and **0 for anything
 * unparsable**, which the floor alone does not give you: `Math.max(0, NaN)` is
 * NaN, and one NaN leg turns a plan's whole `activeHours` into NaN.
 */
export function hoursBetween(a: string, b: string): number {
  const ms = Date.parse(b) - Date.parse(a);
  return Number.isFinite(ms) ? Math.max(0, ms / 3_600_000) : 0;
}

function stripMarkup(s: string): string {
  return s
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[\[([^\]|]*)(?:\|[^\]]*)?\]\]/g, "$1")
    .replace(/\*\*/g, "")
    .trim();
}

/**
 * The PR ordinals a plan document's own slate names.
 *
 * THREE spellings, because one is not enough and four would be guessing. Measured
 * across `plans/`: `### PR n —` headings alone reach 42 of 177 files; adding
 * `**PR n — …**` bold leads and at-a-glance table rows reaches 51. Among plans
 * that actually ran as campaigns it is 30 of 70 — and the plan-overview document
 * itself has zero headings, because its slate is a table plus bold leads, which
 * is precisely why the other two spellings are here.
 *
 * Broadening further is not the fix: the slate is genuinely ABSENT for the
 * majority, so `total` is nullable and the renderer degrades.
 *
 * THE TABLE RULE IS GATED ON THE HEADER, all of it. Every table spelling — a bold
 * leading cell, an explicit `| PR 1 — …` cell, a bare `| 1 — …` cell — only counts
 * inside a table whose first header cell is `PR`, because that header is the only
 * thing in a document that says "this column is PR ordinals". Ungated, the bold
 * and explicit forms read other tables as slates: the real
 * `muninn-factcheck-claim-retry.mdx` has a fact-check RESULTS table with one bold
 * row (`| **2 — Bouncing practice duration** | **timeout** |`) and was given a
 * slate of `[2]` and a `total` of 2 for a plan that names no PRs at all. Wall-clock
 * tables (`| 08:00 | com.huginn.mimir-index |`) and findings tables
 * (`| 14 — duplicate executor timeout logic |`) are the same shape.
 *
 * The table also has to CLOSE. `inSlateTable` used to survive until a non-table
 * line, so a second table right after a real slate kept reading — its header
 * starts with `|` like every other row. Any table row whose first cell is neither
 * a number nor `PR` ends the slate; a `|---|` separator does not, and neither does
 * a DASH-LESS ordinal (`| 2 | the strip |`). The close rule is "a foreign first
 * cell", and a bare number is not foreign: reading it as one truncated a real
 * slate to `[1]` and lost every PR written below that row. It contributes nothing
 * of its own — an ordinal with no scope after it is as likely to be a count as a
 * PR — so it is SKIPPED, which is what the close rule already claimed to do.
 *
 * A BLANK LINE closes the table, deliberately: a blank line ends a markdown table,
 * so the rows after it are a different table and need their own `| PR |` header.
 *
 * Every line is trimmed ONCE, at the top. The header and row patterns were
 * `^\|`-anchored while the close test used `trimStart`, so an indented table put
 * the three rules on different lines from each other.
 */
export function parsePlanSlate(markdown: string): number[] {
  const ordinals = new Set<number>();
  const add = (raw: string | undefined) => {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 1 && n <= PLAN_MAX_LABEL_ORDINAL) ordinals.add(n);
  };
  /** `| PR | …` — the header that licenses reading a leading number as an ordinal. */
  const SLATE_HEADER = /^\|\s*\*{0,2}PR\*{0,2}\s*\|/i;
  /** `|---|---|`, which carries no cell of its own. */
  const SEPARATOR_ROW = /^\|[\s:|-]*\|?\s*$/;
  /** `| 1 — …`, `| **1 — …`, `| PR 1 — …` — a slate row's first cell. */
  const SLATE_ROW = /^\|\s*\*{0,2}\s*(?:PR\s*#?)?(\d+)\s*[—–\-:]/i;
  /** `| 2 | the strip |` — an ordinal first cell with no `— scope` after it. */
  const BARE_ORDINAL_ROW = /^\|\s*\*{0,2}\s*(?:PR\s*#?)?\d+\s*\*{0,2}\s*\|/i;

  let inSlateTable = false;
  for (const raw of markdown.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("|")) {
      const row = SLATE_ROW.exec(line);
      if (SLATE_HEADER.test(line)) inSlateTable = true;
      else if (row) {
        if (inSlateTable) add(row[1]);
      } else if (!SEPARATOR_ROW.test(line) && !BARE_ORDINAL_ROW.test(line)) inSlateTable = false;
      continue;
    }
    inSlateTable = false;
    // "### PR 1 — the join", "## PR 1: the join"
    let m = /^#{2,4}\s+PR\s*(\d+)\s*[—–\-:]\s*\S/.exec(line);
    if (m) add(m[1]);
    // "**PR 1 — the join.**" as a paragraph lead
    m = /^\*\*PR\s*(\d+)\s*[—–\-:]/.exec(line);
    if (m) add(m[1]);
  }
  return [...ordinals].sort((a, b) => a - b);
}

/**
 * Parse one plan file's TEXT into a record. The filename supplies the slug; the
 * frontmatter supplies the metadata; the body supplies the slate.
 *
 * The title falls back to the first `# ` heading before it falls back to the
 * filename: older `.md` plans predate the frontmatter convention, and printing
 * the slug as the plan's name next to its own slug pill is twice the same string
 * and neither of them a title.
 */
export function parsePlanFile(
  filename: string,
  raw: string,
  mtimeIso: string,
): PlanRecord {
  const slug = filename.replace(/\.mdx?$/, "");
  const fm = /^---\n([\s\S]*?)\n---/.exec(raw);
  const front = fm ? fm[1]! : "";
  const field = (k: string): string | null => {
    const m = new RegExp(`^${k}:\\s*(.*)$`, "m").exec(front);
    return m ? m[1]!.trim().replace(/^["']|["']$/g, "") : null;
  };
  const body = raw.replace(/^---\n[\s\S]*?\n---\n/, "");
  const h1 = /^#\s+(.+)$/m.exec(body);
  const tags = (field("tags") ?? "")
    .replace(/^\[|\]$/g, "")
    .split(",")
    .map((t) => t.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
  const slate = parsePlanSlate(body);
  return {
    slug,
    relPath: `plans/${filename}`,
    title: stripMarkup(field("title") ?? h1?.[1] ?? slug),
    description: stripMarkup(field("description") ?? ""),
    tags,
    planStatus: field("plan_status"),
    statusNote: stripMarkup(field("status_note") ?? "") || null,
    slate,
    total: slate.length ? Math.max(...slate) : null,
    mtimeIso,
  };
}

/**
 * The muninn reader link for a plan, or null with no configured base.
 *
 * muninn is tailscale-served (`https://example-mini.tailnet0000.ts.net`) because
 * its own port 3010 is 127.0.0.1-only — the tailnet FQDN IS the address, which
 * makes it a per-host fact and therefore config (`muninnUrl`), never a literal.
 */
export function muninnPlanUrl(base: string | null | undefined, slug: string): string | null {
  if (!base) return null;
  return `${base.replace(/\/+$/, "")}/wiki?wiki=mimir&page=${encodeURIComponent(slug)}`;
}

// --------------------------------------------------------------- the plan rows

/** What one leg was doing. A LABEL on the leg, never a filter over legs. */
export type LegRole = "plan" | "build" | "read";

/**
 * What kind of stint this session had on the plan.
 *
 * Execution evidence is a merge; planning evidence is either two planning-class
 * dispatches or a session that lived in the file (>= 8 refs); anything else is a
 * `read`.
 *
 * IT CLASSIFIES, IT DOES NOT ADMIT. This returned `null` for a `read` and
 * `buildLegs` dropped those sessions, which cost the page real work: 49 of 277
 * attributed sessions produced no leg at all and took **~$515 — 3.7% of
 * plan-attributed spend** — off the plan rows with them. The plan's route-budget
 * callout is explicit the other way: 102 attributed sessions merge nothing, carry
 * 17.7% of the spend, "are real legs", and "keep the full attributed set for
 * anything the page reports per plan" — `a82ed10a` is leg 1 of
 * `claude-usage-live-panel-phone`, the row acceptance 1 requires to render two
 * legs. Attribution is the admission rule; this is only the label on the row.
 */
export function legRole(input: {
  merges: number;
  dispatches: Readonly<Record<string, number>>;
  refs: number;
}): LegRole {
  if (input.merges > 0) return "build";
  const planners = (input.dispatches["Plan"] ?? 0) + (input.dispatches["Explore"] ?? 0);
  if (planners >= 2 || input.refs >= 8) return "plan";
  return "read";
}

/**
 * Order a plan's sessions into legs, marking handovers.
 *
 * TRAP 5: "previous" is the LATEST END SO FAR, not the previous array slot. Legs
 * are ordered by START, so a short session can open and close entirely inside a
 * long one; comparing against the slot before it called that a handover and
 * turned one long day of parallel work into thirteen of them. A leg that started
 * after everything ahead of it had ENDED is a handover; one that overlaps
 * anything is parallel.
 *
 * Every session handed in becomes a leg — see `legRole`. Unparsable timestamps are
 * guarded rather than propagated: `Date.parse` returns NaN, `NaN < 0` is false but
 * `gapHours !== null && !concurrent` was TRUE, so one bad row read as a handover
 * and NaN-poisoned the plan's `activeHours` at the same time. An unreadable gap is
 * `null` — the same value the first leg has, which is honest for both.
 */
export function buildLegs(
  sessions: readonly (PlanSessionFacts & {
    merges: number;
    refs: number;
    via: PlanSignal;
    /** See `PlanLeg.otherPlans`. Absent means "not computed", which renders as unmarked. */
    otherPlans?: readonly string[];
  })[],
): PlanLeg[] {
  const ordered = [...sessions].sort(
    (a, b) => a.startedAt.localeCompare(b.startedAt) || a.sessionId.localeCompare(b.sessionId),
  );
  const legs: PlanLeg[] = [];
  let latestEnd: string | null = null;
  for (const s of ordered) {
    const role = legRole({ merges: s.merges, dispatches: s.dispatches, refs: s.refs });
    const rawGap =
      latestEnd === null ? null : (Date.parse(s.startedAt) - Date.parse(latestEnd)) / 3_600_000;
    const gapHours = rawGap !== null && Number.isFinite(rawGap) ? rawGap : null;
    const concurrent = gapHours !== null && gapHours < 0;
    legs.push({
      index: legs.length + 1,
      sessionId: s.sessionId,
      title: s.title,
      host: s.host,
      project: s.project,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      hours: hoursBetween(s.startedAt, s.endedAt),
      costUSD: s.costUSD,
      totalTokens: s.totalTokens,
      merges: s.merges,
      refs: s.refs,
      via: s.via,
      dispatches: s.dispatches,
      role,
      gapHours,
      concurrent,
      handover: gapHours !== null && !concurrent,
      otherPlans: [...(s.otherPlans ?? [])],
    });
    // ...and an unreadable END must not become the baseline every later leg is
    // compared against, which would spread one bad row across the whole plan.
    if (Number.isFinite(Date.parse(s.endedAt)) && (latestEnd === null || s.endedAt > latestEnd)) {
      latestEnd = s.endedAt;
    }
  }
  return legs;
}

/** Everything `buildPlanRows` needs, already fetched. */
export interface PlanRowsInput {
  plans: readonly PlanRecord[];
  attribution: ReadonlyMap<string, PlanAttribution>;
  facts: ReadonlyMap<string, PlanSessionFacts>;
  mergesBySession: ReadonlyMap<string, readonly PlanMerge[]>;
  verdictTimesBySession: ReadonlyMap<string, readonly string[]>;
  /**
   * session -> every plan its tool paths named — the SAME map the attribution
   * was resolved from. Optional: without it every leg's `otherPlans` is empty,
   * which is what a caller that never computed references should render.
   */
  refs?: ReadonlyMap<string, PlanRef[]>;
  /** The path threshold `refs` is read at. Defaults to `PLAN_MIN_PATH_REFS`. */
  minRefs?: number;
}

/**
 * The OTHER plans one session referenced at the threshold — see
 * `PlanLeg.otherPlans`.
 *
 * READ AT `PLAN_MIN_PATH_REFS`, the same bar `attributeSessions` admits a path
 * signal at, and not at "referenced at all": every campaign session opens a
 * handful of unrelated plan files while reading the wiki, and marking a leg
 * shared on one incidental read would mark nearly every leg — a marker that is
 * always on says nothing. Measured: dropping the bar to 1 takes the marker from
 * 66 corpus sessions to 135 (of the 279 then attributed; measured 2026-08-15). `test/plansview.test.ts` seeds a leg with two
 * references to a second plan so that change cannot ship green.
 *
 * THE BAR IS >= THE ARGMAX'S OWN COUNT ON ANOTHER PLAN, NOT MORE THAN IT. A
 * title-attributed session can be marked as sharing a plan its paths name MORE
 * often than the one it is attributed to — that is not a bug: the title is the
 * stronger signal for the attribution, and this list is what that choice cost.
 * The argmax's own plan is excluded because a plan is never shared with itself.
 */
export function otherPlansForSession(
  refs: readonly PlanRef[] | undefined,
  slug: string,
  /** TEST-ONLY PLUMBING. Production callers take `PLAN_MIN_PATH_REFS`; the
   * parameter exists so a test can prove the bar is load-bearing without
   * mutating the constant. Same for `PlanRowsInput.minRefs`. */
  minRefs: number = PLAN_MIN_PATH_REFS,
): string[] {
  if (!refs) return [];
  return refs
    .filter((r) => r.slug !== slug && r.refs >= minRefs)
    .map((r) => r.slug)
    .sort();
}

/**
 * A merge's review labels: the dispatches inside its association window.
 *
 * Asymmetric on purpose — a review is dispatched BEFORE the merge it gates (up to
 * an hour before, for a fan-out that found things) and a closing statement can
 * land minutes after.
 */
const LABEL_WINDOW_BEFORE_MS = 3_600_000;
const LABEL_WINDOW_AFTER_MS = 600_000;
/** Verdicts belonging to one merge — the ledger's own association window. */
const VERDICT_WINDOW_BEFORE_MS = 1_200_000;
const VERDICT_WINDOW_AFTER_MS = 600_000;

/** Where a merge sits among its session's events: its compose, when its `timestamp` is the later merge (#14). */
const sessionTime = (m: PlanMerge): string => m.composedAt ?? m.timestamp;

/**
 * Which merge each label belongs to — ONE owner per label, by nearest merge.
 *
 * A label belongs to the first merge AT OR AFTER it within `BEFORE`; failing that,
 * to the last merge before it within `AFTER`; failing both, to no merge. Reviews
 * are dispatched to gate the merge they precede, so the following merge is the
 * primary claim and the after-window is only the dispatch-time skew of a merge
 * that nothing follows closely.
 *
 * Two windows around each merge is NOT this rule, and clamping one edge of them
 * does not become it. An hour is longer than a campaign's merge cadence, so:
 * limit-projection merged #104 at 22:21 and #105 at 22:28, and #105 reached an
 * hour back, swept up #104's labels and reported their max as its own. Clamping
 * #105's lower edge to 22:21 leaves the clamp INCLUSIVE and leaves #104's
 * ten-minute after-window overhanging it, so a label at 22:21 or at 22:24 was
 * still counted by BOTH. Ownership has no edges to line up.
 *
 * The direction is measured, not assumed: agent-sheet-v3 merged #77 at 07:42 and
 * #78 at 08:28, and `Fix round for PR #78` was dispatched at 07:49 — seven minutes
 * after #77 merged and inside its after-window. It is #78's round, which is what
 * "the first merge at or after it" says and what "the earlier merge keeps its
 * after-window" gets wrong.
 *
 * UNPARSABLE timestamps take no part: a NaN merge owns nothing (rather than
 * poisoning a running boundary, which used to blank the labels of every merge
 * after it), and a NaN label is owned by nothing.
 */
function ownLabelsByMerge(
  labels: readonly DispatchLabel[],
  merges: readonly PlanMerge[],
): Map<PlanMerge, DispatchLabel[]> {
  const out = new Map<PlanMerge, DispatchLabel[]>();
  const dated = merges
    .map((m) => ({ m, at: Date.parse(sessionTime(m)) }))
    .filter((x) => Number.isFinite(x.at))
    .sort((a, b) => a.at - b.at);
  if (!dated.length) return out;
  for (const l of labels) {
    const t = Date.parse(l.at);
    if (!Number.isFinite(t)) continue;
    const nextIdx = dated.findIndex((x) => x.at >= t);
    const next = nextIdx === -1 ? null : dated[nextIdx]!;
    const prev =
      nextIdx === -1 ? dated[dated.length - 1]! : nextIdx > 0 ? dated[nextIdx - 1]! : null;
    let owner: PlanMerge | null = null;
    if (next && next.at - t <= LABEL_WINDOW_BEFORE_MS) owner = next.m;
    else if (prev && t - prev.at <= LABEL_WINDOW_AFTER_MS) owner = prev.m;
    if (!owner) continue;
    const list = out.get(owner) ?? [];
    list.push(l);
    out.set(owner, list);
  }
  return out;
}

/** One row per plan, including the ones nothing has executed yet. */
export function buildPlanRows(input: PlanRowsInput): PlanRow[] {
  const bySlug = new Map<string, string[]>();
  for (const [sessionId, a] of input.attribution) {
    const list = bySlug.get(a.slug) ?? [];
    list.push(sessionId);
    bySlug.set(a.slug, list);
  }

  const rows: PlanRow[] = [];
  for (const plan of input.plans) {
    const sessionIds = bySlug.get(plan.slug) ?? [];
    const sessions = sessionIds
      .map((sessionId) => {
        const f = input.facts.get(sessionId);
        // No facts means no `messages` rows at all — a title harvested from a
        // session whose usage never ingested. There is no span, no spend and no
        // host to put on a leg, so there is nothing to roll up; 2 corpus sessions
        // are in this state and they carry $0. This is the ONE drop left, and it
        // is a data absence rather than a rule.
        if (!f) return null;
        const a = input.attribution.get(sessionId)!;
        return {
          ...f,
          merges: (input.mergesBySession.get(sessionId) ?? []).length,
          refs: a.refs,
          via: a.via,
          otherPlans: otherPlansForSession(input.refs?.get(sessionId), plan.slug, input.minRefs),
        };
      })
      .filter((s): s is NonNullable<typeof s> => s !== null);

    const legs = buildLegs(sessions);
    const prs: PlanPr[] = [];
    for (const leg of legs) {
      const facts = input.facts.get(leg.sessionId)!;
      const verdicts = input.verdictTimesBySession.get(leg.sessionId) ?? [];
      const sessionMerges = [...(input.mergesBySession.get(leg.sessionId) ?? [])].sort((a, b) =>
        a.timestamp.localeCompare(b.timestamp),
      );
      const labelsByMerge = ownLabelsByMerge(facts.labels, sessionMerges);
      for (const m of sessionMerges) {
        const at = Date.parse(sessionTime(m));
        const near = verdicts.filter((v) => {
          const d = Date.parse(v) - at;
          return d >= -VERDICT_WINDOW_BEFORE_MS && d <= VERDICT_WINDOW_AFTER_MS;
        });
        const labels = labelsByMerge.get(m) ?? [];
        const rr = reviewRounds(near, labels, { prNumber: m.prNumber });
        // A reviewed merge had at least one round even when nothing named it —
        // recorded as its own SOURCE so no renderer can present it as exact.
        const assumed = rr.rounds === 0 && m.reviewed;
        prs.push({
          repo: m.repo,
          prNumber: m.prNumber,
          subject: m.subject,
          mergedAt: m.timestamp,
          state: m.state,
          mode: m.mode,
          legIndex: leg.index,
          indexInSession: m.indexInSession,
          campaignIndex: m.campaignIndex,
          reviewed: m.reviewed,
          unreviewed: m.unreviewed,
          silentUnreviewed: m.silentUnreviewed,
          findings: m.findings,
          verdictMissing: m.verdictMissing,
          empirical: m.empirical,
          rounds: assumed ? 1 : rr.rounds,
          roundsSource: assumed ? "assumed" : rr.source,
        });
      }
    }
    prs.sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));

    const lastAt = legs.reduce<string | null>(
      (acc, l) => (acc === null || l.endedAt > acc ? l.endedAt : acc),
      null,
    );
    rows.push({
      slug: plan.slug,
      plan,
      legs,
      prs,
      firstAt: legs[0]?.startedAt ?? null,
      lastAt,
      activeHours: legs.reduce((a, l) => a + l.hours, 0),
      costUSD: legs.reduce((a, l) => a + l.costUSD, 0),
      totalTokens: legs.reduce((a, l) => a + l.totalTokens, 0),
      merges: prs.length,
      landed: prs.filter((p) => p.state === "merged").length,
      // A queued merge (markers v27) has not landed either.
      mergeUnconfirmed: prs.filter((p) => p.state === "merge-unconfirmed" || p.state === "queued").length,
      handovers: legs.filter((l) => l.handover).length,
      concurrentLegs: legs.filter((l) => l.concurrent).length,
      otherPlanLegs: legs.filter((l) => l.otherPlans.length > 0).length,
      buildLegs: legs.filter((l) => l.role === "build").length,
      findings: prs.reduce((a, p) => a + p.findings, 0),
      verdictMissing: prs.reduce((a, p) => a + p.verdictMissing, 0),
      maxRounds: prs.reduce((a, p) => Math.max(a, p.rounds), 0),
      backlog: legs.length === 0,
      preStandard: prs.length > 0 && prs.every((p) => p.mergedAt < PIPELINE_RULES_STANDARDIZED),
    });
  }
  return rows;
}
