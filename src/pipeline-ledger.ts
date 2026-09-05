// The shipping-pipeline LEDGER: what the marker events of src/pipeline-markers.ts
// mean once they are put next to each other.
//
// The extractor records atomic, order-independent facts ("this entry contains
// this marker"). Everything relational is deliberately deferred to here: which
// gate belongs to which merge, whether a gate is ABSENT, campaign vs ad-hoc,
// composed-but-never-merged, reviewed vs launched-and-crashed. This module is
// the one place those rules live, and it is PURE — it takes rows and returns a
// ledger, so the association rule can be tested against fixtures without a
// database, a filesystem or a clock.
//
// WHY NOT A SQL VIEW. The plan asked for views. Two of the three rules are
// views and live in `SCHEMA` (`pipeline_merge_event`, `pipeline_gate_event` —
// the merge-ok join and the noise defense). The third is not expressible: the
// gate association is a GLOBAL nearest-first assignment with a direction-weighted
// cost, in which each gate event is consumed by at most one merge and each merge
// takes at most one gate per kind. A correlated subquery cannot express
// consumption, and a per-merge "nearest gate" without it swaps the gates of two
// merges 90 seconds apart — measured on a real session, see
// `PIPELINE_ASSOC_MEASURED` case (2). So the SQL half selects the rows and this
// half assigns them.

// The ONE import, and it does not cost the purity above: `stripWorktree` is a
// string function. It is imported rather than respelled because a repo key and a
// project key must fold worktree copies onto their checkout the SAME way, and
// two regexes agreeing is a coincidence rather than a contract.
import { stripWorktree } from "./project";

/**
 * THE ASSOCIATION WINDOW, in seconds, calibrated 2026-08-07 against the
 * production corpus over 2026-07-30 → 2026-08-07: 91 deduplicated merges in 43
 * sessions carrying 89 before-the-merge and 21 after-the-merge gate events.
 *
 * Both the size and the direction weighting below are measured, not chosen:
 *
 * (1) SIZE — the per-merge gate classification is FLAT from 600 s to 3600 s
 *     (38 merges with a review floor, 41 with a split check, at every W in
 *     between). It is still climbing below 600 s (34/34 at 300 s) and does not
 *     move again until 7200 s. The reason is a bimodal gap: the furthest gate
 *     that changes a merge's classification sits at 452 s, and the next
 *     candidate on either side is at 3775 s. 1200 s is the middle of that empty
 *     band on a log scale, so it is the setting least sensitive to the corpus
 *     growing in either direction.
 *
 * (2) DIRECTION — the mandated shape is "state the gate, then merge", and the
 *     corpus agrees: 81% of gate events PRECEDE their nearest merge. But the
 *     closing summary restates them AFTER the merge tool call in the other 19%,
 *     so the window has to be two-directional, and an after-the-merge gate is
 *     structurally FURTHER from its own merge (median 157 s) than a before-the-
 *     merge one (median 27 s). Two real sessions pin the weight from both sides:
 *       * session f04e659e merged muninn#408 and mimir#1 53 s apart, with each
 *         merge's gate stated in the gap. Unweighted |Δ| gives the "session's
 *         2nd PR" line to #408 (+21 s) instead of mimir#1 (−31 s) and the two
 *         merges end up with each other's gates. Correct only if k > 1.41.
 *       * session efb4704d states #405's closing review floor 53 s after that
 *         merge and 649 s before the next one; a strict before-the-merge
 *         preference gives it to the wrong merge. Correct only if k < 12.2.
 *     k = 2 sits inside (1.41, 12.2) and reads as one sentence: a gate stated
 *     after the merge counts as twice as far away as one stated before it.
 *
 * The penalty applies to the WINDOW as well as to the ranking, so the effective
 * after-the-merge window is `PIPELINE_ASSOC_WINDOW_SEC / PIPELINE_AFTER_PENALTY`
 * = 600 s. Nothing is lost by that: the furthest after-the-merge gate that
 * changes a classification is at 230 s.
 */
export const PIPELINE_ASSOC_WINDOW_SEC = 1200;

/** See `PIPELINE_ASSOC_WINDOW_SEC` (2) — the direction weight, measured. */
export const PIPELINE_AFTER_PENALTY = 2;

/**
 * The corpus the two constants above were calibrated on, so a re-measurement has
 * one date to compare against — the same convention as
 * `PIPELINE_CORPUS_MEASURED` in the extractor.
 *
 * Three further facts measured in the same pass, each of which decided a rule
 * in this file rather than a number:
 *
 * - A gate event NEVER shares a transcript entry with a merge event: 0 of 2,918
 *   rows. The plan's "prefer the same assistant turn" tie-break is therefore
 *   inoperable on the stored columns (the CLI writes one entry per content
 *   block, and `pipeline_event` carries no message id) — and unnecessary, since
 *   same-turn events are seconds apart and already win on distance.
 * - The session-id fallback the plan held in reserve is NOT needed. Of the 623
 *   in-window events that have a `message_text` row for the same uuid, 0 carry a
 *   divergent session id; and of the 53 merges with no in-session review-floor
 *   gate, exactly 1 has a same-host gate in another session within the window —
 *   a different project 989 s away, i.e. a coincidence the fallback would turn
 *   into a false "covered". Session id stays the join key.
 * - 216 review launches in the window resolve to 213 `agent_links` rows and 204
 *   `review_run` verdicts. The 12 launches with no verdict are the
 *   "launched, no verdict" state below; orphan verdicts (a run with no linkable
 *   launch) are 0 today, and are still handled, because that is the direction in
 *   which losing a review would understate the alarm.
 */
export const PIPELINE_ASSOC_MEASURED = "2026-08-07";

/**
 * The skill span that means "this session is running a campaign", used as the
 * FALLBACK for `mode` when no `gate-campaign` line was associated. The marker is
 * primary because a skill span closes at the next real user turn while a
 * campaign runs for hours — so the span proves a campaign started and says
 * nothing about how far it reached.
 */
export const CAMPAIGN_SKILL = "fable-orchestrate";

/**
 * THE TYPED-REVIEW WINDOW, in seconds — how long before a merge a typed
 * `/code-review` still counts as that merge's review. Before the merge ONLY: a
 * review typed after a merge reviewed the next thing, not the one that landed.
 *
 * A separate constant from `PIPELINE_ASSOC_WINDOW_SEC`, because the two measure
 * different objects. A gate is a LINE stated next to the merge (median 27 s
 * before it). A typed `/code-review` is an agent RUN: the user types it, it
 * takes minutes, its findings are then applied, and only then does the merge
 * happen. Measured over the whole local corpus — 43 typed invocations, 42 with a
 * later merge in the same session — the six current-era ones sit 720, 911, 933,
 * 948, 1216 and 2291 s before their merge, so the gate's 1200 s window drops two
 * of them (claude-usage #50 and #49, both merges that WERE reviewed).
 *
 * SIZE, measured the same way the gate window was: over 2026-07-30 → 2026-08-07
 * the number of merges that get a typed review is 5 at 1200 s, 6 at 1800 s, and
 * then FLAT at 7 from 2400 s all the way to 5400 s. The whole-corpus deltas say
 * where the next move is: 2836, 3335, 3505 and 3573 s, and then a jump to 5483 s
 * and beyond — a review typed one day and the PR merged the next, which is not
 * the same review. 3600 s sits inside the plateau and below that jump, and reads
 * as one sentence: a review typed within the hour before a merge is that merge's
 * review.
 *
 * Association is still per merge and consuming, so a wider window cannot spread
 * one typed review across a session — it can only reach further back for the one
 * merge that has no nearer candidate.
 */
export const PIPELINE_REVIEW_TYPED_WINDOW_SEC = 3600;

/**
 * How far back the ledger looks when no window is given — shared by
 * `report --pipeline` and `GET /api/pipeline` so the CLI and the API cannot
 * default to two different reports.
 *
 * 14 days rather than "everything": the ledger audits the CURRENT pipeline,
 * whose gate phrases were standardized in the round-5 fixes, and a report
 * reaching further back would measure the extractor against sessions that
 * predate the rules it looks for.
 */
export const PIPELINE_DEFAULT_DAYS = 14;

/**
 * The furthest back a `?days=` may reach, and why it is not a year.
 *
 * The ledger scores sessions against the gate phrases the round-5 fixes
 * standardized. Reaching further back does not measure compliance, it measures
 * how many sessions predate the rules: `?days=365` on the production corpus
 * reported 666 "silently unreviewed" merges, essentially all of them from before
 * any of these phrases were mandated. 90 days is a quarter — long enough for any
 * real audit question, short enough that the number stays about the current
 * pipeline. A window that still reaches past `PIPELINE_RULES_STANDARDIZED`
 * carries `preStandardization` in the payload rather than being refused.
 */
export const PIPELINE_MAX_DAYS = 90;

/**
 * When the gate phrases this ledger looks for became the mandated ones. Merges
 * before it are scored against rules that did not exist when they happened, so
 * every surface that can reach past it says so.
 *
 * AN INSTANT, not a date, and the timezone is the point: the rules were written
 * on 2026-07-30 in Europe/Oslo (UTC+2 in July), while every timestamp compared
 * against this is UTC. As a bare `2026-07-30` it drew the line two hours late
 * and scored the sessions of that Oslo evening — 22:00 to 24:00 local — against
 * rules that were in force when they ran. `Z`-normalized ISO strings compare
 * lexicographically, which is how every caller uses it.
 */
export const PIPELINE_RULES_STANDARDIZED = "2026-07-29T22:00:00.000Z";

/** ...and the local date it is the start of, for the surfaces that SAY it. */
export const PIPELINE_RULES_STANDARDIZED_DATE = "2026-07-30";

/**
 * When the COMPRESSED CAMPAIGN LINE ("campaign gate PR N/M: reviewed by …;
 * split check: …") became the mandated shape — claude-skills b1f080f, the same
 * commit `PIPELINE_MARKERS_SOURCE` pins.
 *
 * Later than `PIPELINE_RULES_STANDARDIZED`, and the two are different events: the
 * review-floor and split-check phrasings were standardized on 2026-07-30, the
 * campaign line a week after. Campaigns before this wrote "**Pre-merge gate**"
 * and "Landing gate:", so the anchor this ledger looks for scores 1 row EVER
 * (itself a false positive) and the closing gate 0. That is not 0% compliance,
 * it is NO DATA, and every surface that counts campaign gates has to say which
 * one it means — see `CampaignCard.preStandardPhrase`. Widening the anchor to
 * the historical wordings is deliberately NOT the fix: the phrase contract is
 * versioned, and a marker that matches every shape a gate line has ever had
 * cannot tell a compliant campaign from a narrated one.
 *
 * An INSTANT for the same reason as `PIPELINE_RULES_STANDARDIZED`: Europe/Oslo
 * midnight on 2026-08-07 is 22:00Z on the 6th, and the bare date compared
 * against UTC timestamps marked the campaigns of that evening "no data" while
 * the phrase was already mandated.
 */
export const PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED = "2026-08-06T22:00:00.000Z";

/** ...and the local date, for the surfaces that print it. */
export const PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED_DATE = "2026-08-07";

/**
 * Whether the gate-event PRECISION of this extractor has been measured to meet
 * the ≥95% bar — one of the TWO conditions that let a compliance number be shown
 * as a PERCENTAGE. The other is the population, and it lives one constant down:
 * **`PRECISION_BEARING_GATE_KINDS` is the canonical account of this rule**, what
 * was measured and what was left out. Read it rather than this.
 *
 * A percentage is a claim about a denominator. "Review floor stated on 86% of
 * merges" is only true if a gate event means what the extractor says it means:
 * at 90% precision the same corpus is somewhere between 77% and 86% and the
 * page has no way to say so. Counts survive that ("12 of 14 landed merges
 * carried a floor line") because a reader can see the population and disagree
 * with a row; a rounded percentage cannot be disagreed with.
 *
 * While this is false EVERY coverage tile on the Pipeline page renders as a
 * COUNT of a stated population; while it is true, only the tiles whose gate kind
 * is in `PRECISION_BEARING_GATE_KINDS` may render a percentage.
 *
 * The SILENT-UNREVIEWED tile is not gated by this and never will be: it is a
 * count, it is the alarm the audits exist to raise, and gating an alarm behind
 * a measurement of its own precision is how an alarm gets turned off.
 */
export const PIPELINE_PRECISION_BAR_MET = true;

/** The gate kinds this ledger associates with a merge, in report order. */
export const ASSOCIABLE_GATE_KINDS = [
  "gate-review-floor",
  "gate-split-check",
  "gate-campaign",
  "gate-closing",
  "triviality",
  "ceremony-check",
] as const;

export type AssociableGateKind = (typeof ASSOCIABLE_GATE_KINDS)[number];

/**
 * THE CANONICAL ACCOUNT OF THE PERCENTAGE RULE. Every other surface that gates a
 * percentage — `PIPELINE_PRECISION_BAR_MET` above, `coverageBig` below and the
 * tiles in `pipelineview.ts`, `docs/api.md`, `docs/dashboard.md` — points here instead of
 * restating it. Five copies of this rationale is how the arithmetic below drifted
 * out of agreement with the list beside it in the first place.
 *
 * These are the gate kinds a PRECISION measurement was actually taken over, and
 * therefore the only kinds a percentage tile may be rendered for. A STRICT SUBSET
 * of `ASSOCIABLE_GATE_KINDS`, and the two things it leaves out are left out for
 * two different reasons.
 *
 * MEASURED 2026-08-07 (acceptance run, hand-classified against the transcripts):
 *
 *   | kind                | events sampled | strict precision |
 *   |---------------------|---------------:|-----------------:|
 *   | `gate-review-floor` |             14 |             100% |
 *   | `gate-split-check`  |             13 |             100% |
 *   | `triviality`        |              4 |             100% |
 *   | `ceremony-check`    |              6 |             100% |
 *
 * 37 events on this population, all four kinds clean, against a ≥95% bar — so
 * `PIPELINE_PRECISION_BAR_MET` is true and a tile counted over one of these four
 * may print a percentage.
 *
 * LEFT OUT (1) — `ci-paused`, which is not even associable. It is a SESSION fact
 * ("this repo's CI is off, review is the only gate"), stated once and true for
 * every merge in the session, which is why this module never associates it with a
 * merge and why it rides on `PipelineMerge` as its own boolean rather than inside
 * `gates`. It is also the whole of the earlier miss: pooling its 12 events into
 * the same sample takes the 49-event pooled number to 93.8%, under the bar. It
 * scored 33% strict on the round-5 audit's sample (83% on a full re-count of the
 * window's rows, 94% after the phrase was tightened) — three numbers about one
 * marker, which is its own argument for keeping it out of a per-merge population.
 *
 * LEFT OUT (2) — `gate-campaign` and `gate-closing`, which are associable and
 * would belong here on the day they are measured. They have NO MEASURED
 * POPULATION, which is not the same claim as "no population": when this note was
 * written the corpus held 0 real events of either (the compressed campaign line
 * was mandated on 2026-08-07, see `PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED`), and
 * on 2026-08-25 it holds 12 `gate-campaign` and 18 `gate-closing`. NOBODY HAS
 * HAND-CLASSIFIED THEM, so the bar they would be measured against still has no
 * measurement behind it and "100% of nothing" has merely become "100% of
 * something nobody counted". Their absence here is what keeps the campaign-gate
 * tile — and the R7-4 gated tile, two of whose three shapes rest on these two
 * kinds — a COUNT. Do not add them on the strength of an unclassified sample;
 * the population now exists, so the way in is to classify it.
 *
 * THE READERS are the dashboard's compliance TILES (`renderTiles` in
 * `pipelineview.ts`) and the CLI report's compliance table
 * (`renderPipelineMarkdown` below), both through `coverageBig` — which is where a
 * percentage gets a bar to be measured against. Each measure names the gate kind
 * its numerator is counted over and `coverageBig` checks that kind against this
 * list, so neither surface can render a percentage over a population the
 * precision run never covered — they read this list rather than re-deriving one,
 * which is the point of a list that ships with its measurement.
 */
export const PRECISION_BEARING_GATE_KINDS = [
  "gate-review-floor",
  "gate-split-check",
  "triviality",
  "ceremony-check",
] as const satisfies readonly AssociableGateKind[];

/**
 * The subset union — a kind a percentage may be rendered for. `AssociableGateKind`
 * minus the two above, expressed as a type so a call site cannot quietly widen it.
 */
export type PrecisionBearingGateKind = (typeof PRECISION_BEARING_GATE_KINDS)[number];

/**
 * Whether a percentage may be rendered over this gate kind — the membership check
 * as a type guard, so the caller's `kind` narrows instead of being asserted.
 * MODULE-PRIVATE since `coverageBig` moved in beside it: it was exported for the
 * tiles, and the tiles now ask the question through `coverageBig` instead.
 */
function isPrecisionBearing(kind: AssociableGateKind): kind is PrecisionBearingGateKind {
  return (PRECISION_BEARING_GATE_KINDS as readonly AssociableGateKind[]).includes(kind);
}

/**
 * The BIG number of a coverage tile — AND the Share cell of the same measure in
 * `renderPipelineMarkdown`: a percentage only when the precision bar has been met
 * FOR THE GATE KIND THIS MEASURE COUNTS, a bare `n/of` count until then, and
 * `n/a` over an empty population. `kind` is a parameter and not a comment because
 * that second condition is per-kind; `PRECISION_BEARING_GATE_KINDS` above is the
 * one account of it, and this is only where the check is made. FLOORED, never
 * rounded — `Math.round` prints "100%" at 199/200.
 *
 * IT LIVES HERE, not beside the tiles that were its first caller, because the CLI
 * report renders the same compliance measures and used to divide them by hand.
 * One helper, two readers.
 */
export function coverageBig(
  n: number,
  of: number,
  precisionBarMet: boolean,
  kind: AssociableGateKind,
): string {
  if (of <= 0) return "n/a";
  if (!precisionBarMet || !isPrecisionBearing(kind)) return `${n}/${of}`;
  return `${Math.floor((n / of) * 100)}%`;
}

/**
 * A measure that is a COUNT on every surface, whatever the precision bar says —
 * `n/of`, or `n/a` over an empty population.
 *
 * Two measures read it, for two different reasons. The R7-4 `gatedMerges` verdict
 * folds three shapes, two of which rest on gate kinds `PRECISION_BEARING_GATE_KINDS`
 * leaves out, so `coverageBig` would refuse it whatever the window; dividing it by
 * hand is that same refusal with the check taken out. The SILENTLY UNREVIEWED
 * alarm is a count because it is the alarm: one is a finding, "3%" is not.
 */
export function coverageCount(n: number, of: number): string {
  return of > 0 ? `${n}/${of}` : "n/a";
}

/**
 * THE WINDOW HALF of the percentage gate, for both surfaces at once. A window
 * reaching back past the day a gate phrase was standardized has a denominator
 * partly made of merges that could not have obeyed the rule: that is NO DATA
 * rather than a violation, so the measure renders as a count.
 *
 * TWO booleans because there are two standardization dates — `rules` for the
 * review-floor and split-check phrasings, `campaignPhrase` for the compressed
 * campaign line a week later. One function so `renderTiles` in `pipelineview.ts`
 * and `renderPipelineMarkdown` below cannot answer it differently: the report
 * grew its own copy, and a copy whose only caller is a kind no percentage is
 * allowed for anyway is a copy nothing can observe going wrong.
 *
 * PRECONDITION: `sinceIso` is full `Date.prototype.toISOString()` output, which is
 * what both callers pass. The comparisons are LEXICOGRAPHIC on the string, not on
 * a parsed instant, so they are only an ordering over that one spelling — a bare
 * `2026-08-01`, a `+00:00` offset or a year outside 0000-9999 (`toISOString` then
 * emits the expanded `+275760-…` form, the trap `docs/api.md` documents) sorts by
 * its first differing character rather than by time.
 */
export function coverageWindowGates(sinceIso: string): {
  rules: boolean;
  campaignPhrase: boolean;
} {
  return {
    rules: sinceIso >= PIPELINE_RULES_STANDARDIZED,
    campaignPhrase: sinceIso >= PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED,
  };
}

/** One row of `pipeline_merge_event` / `pipeline_gate_event`, as read. */
export interface LedgerEvent {
  host: string;
  sessionId: string | null;
  uuid: string;
  toolUseId: string;
  seq: number;
  timestamp: string;
  project: string;
  kind: string;
  prNumber: number | null;
  repo: string | null;
  quote: string;
  /** `pipeline_merge_event.merge_ok` — 0/1 as SQLite stores it. */
  mergeOk?: number;
}

/** A reviewer launch joined through `agent_links` to its verdict, if any. */
export interface LedgerReview {
  /** The launching `review-launch` event's tool_use_id; "" for an orphan run. */
  toolUseId: string;
  sessionId: string | null;
  /** The launch's own timestamp, or the verdict's for an orphan run. */
  timestamp: string;
  /** The PR the launch prompt named (`#N`), or null when it named none. */
  prNumber: number | null;
  agentId: string | null;
  /** Null when the launch produced no verdict — see `ReviewState`. */
  findingsCount: number | null;
  empirical: boolean;
  verdictQuote: string;
  /** Whether a `review_run` row exists at all. False = crashed / 529'd. */
  hasVerdict: boolean;
}

/** A `merge_confirm` row, keyed the same way the table is. */
export interface LedgerConfirm {
  project: string;
  prNumber: number;
  sha: string;
  subject: string;
  confirmedAt: string;
}

/**
 * How OLD the rows this ledger read are, in extractor terms.
 *
 * `pipeline_event.markers_version` and (since the same round) `review_run`'s
 * have always been WRITTEN and never READ, so a table half-filled by a v2
 * extractor reported byte-identically to one rebuilt at v4 — measured on a
 * deliberately mixed database: 2/3/4 rows in `pipeline_event`, and a report that
 * said nothing about it. The stamp only means something if a reader compares it,
 * so every surface that shows these numbers shows this too.
 *
 * A NULL floor means "no rows at all". A row with no stamp counts as 0: the
 * column post-dates it, which is exactly the case the caveat is for.
 */
export interface MarkersVersionSpread {
  /** Lowest `markers_version` among the `pipeline_event` rows in the window. */
  events: number | null;
  /** ...and among the `review_run` rows. */
  runs: number | null;
  /** `PIPELINE_MARKERS_VERSION` in the code that produced this report. */
  current: number;
}

/**
 * The one-line caveat for a ledger built from rows an older extractor wrote, or
 * null when every row is current. Spelled once so the report, the API and (next)
 * the dashboard cannot each phrase it differently.
 */
export function markersVersionCaveat(v: MarkersVersionSpread | null): string | null {
  if (!v) return null;
  const stale = [
    v.events !== null && v.events < v.current ? `pipeline_event at v${v.events}` : "",
    v.runs !== null && v.runs < v.current ? `review_run at v${v.runs}` : "",
  ].filter(Boolean);
  if (!stale.length) return null;
  return (
    `Some rows below were extracted by an OLDER marker version (${stale.join(", ")}; ` +
    `this code is v${v.current}). Insert-if-absent means a re-walk does not ` +
    `re-extract them — run \`make backup && make backfill-pipeline ` +
    `ARGS="--force --rebuild"\` to bring them up to date.`
  );
}

/** Everything the ledger is built from. Rows in, ledger out; no I/O. */
export interface LedgerInput {
  merges: LedgerEvent[];
  gates: LedgerEvent[];
  /** `review-typed` events — the typed `/code-review`, associated like a gate. */
  reviewTyped: LedgerEvent[];
  reviews: LedgerReview[];
  confirms: LedgerConfirm[];
  /** Sessions with a fable-orchestrate skill span — the campaign fallback. */
  campaignSessions: Set<string>;
  /**
   * Repo key → the key it is an ALIAS of, from `config.repoPaths`. One real
   * merge is routinely recorded under two keys — `gh pr merge 313 --repo
   * acme-org/acme-platform-e2e` in one Bash block and the squash message composed
   * in `/Users/rune/source/work/acme-platform-e2e` in another — and keying on the
   * raw string then splits it into two rows, one of which holds all the gates
   * and the other none. Applied before ANY keying, including `merge_confirm`'s.
   */
  repoAliases?: Map<string, string>;
  /** session_id -> harvested title, for the report's session column. */
  sessionTitles?: Map<string, string>;
  /** See `MarkersVersionSpread` — the age of the rows, carried to every surface. */
  markersVersion?: MarkersVersionSpread;
  /** Merges before this instant are context only and are not reported. */
  sinceIso?: string;
}

/**
 * How a merge ended up in the ledger, and how sure we are that it landed.
 *
 * `merged` — a `gh pr merge` whose own tool_use_id got a non-error result, or a
 *   composition whose subject is in the repo's git history.
 * `merge-unconfirmed` — the command ran, no result was paired with it and git
 *   confirms nothing. Usually the command and its result fell either side of a
 *   scan increment; occasionally the merge really did fail.
 * `composed-unconfirmed` — a squash message was composed and nothing else. Never
 *   rendered as a merge: it is either a UI merge this box cannot see or an
 *   abandoned PR, and the two are only told apart by `merge_confirm`.
 */
export type MergeState = "merged" | "merge-unconfirmed" | "composed-unconfirmed";

/** An associated gate, with the signed distance that won it. */
export interface AssociatedGate {
  kind: AssociableGateKind;
  quote: string;
  /** Gate timestamp minus merge timestamp, in seconds. Negative = stated first. */
  deltaSec: number;
  /** The campaign INDEX for `gate-campaign` (from "PR 3/6"), else null. */
  campaignIndex: number | null;
}

/** What is known about the reviews aimed at one merge. */
export interface ReviewState {
  /** Verdicts that actually landed — the only positive evidence of a review. */
  verdicts: number;
  /** Launches with no verdict: crashed, 529'd, or still running. NOT reviewed. */
  launchedNoVerdict: number;
  /** Total findings across the verdicts (null-count verdicts contribute 0). */
  findings: number;
  /** Whether any verdict claimed the mandated empirical pass. */
  empirical: boolean;
  /**
   * A typed `/code-review` was ASSOCIATED WITH THIS MERGE — counts as reviewed.
   *
   * Per merge, never per session. A session fact here would mean one typed
   * review at 09:00 clears the alarm on every merge of the day, which is
   * precisely the silence the floor exists to catch; the event carries a
   * timestamp and is associated and consumed like a gate.
   */
  typed: boolean;
  /** The typed review's distance from the merge, in seconds (always ≤ 0). */
  typedDeltaSec: number | null;
}

/** One row of the ledger: a merge, and everything the pipeline said around it. */
export interface PipelineMerge {
  /** The repo key: an owner/repo coordinate, or a normalized checkout path. */
  repo: string;
  prNumber: number | null;
  sessionId: string | null;
  sessionTitle: string | null;
  host: string;
  project: string;
  timestamp: string;
  /** Which marker kind this row was built from (the precedence winner). */
  via: "merge-cmd" | "squash-composed";
  state: MergeState;
  /** Present when git confirmed the PR number in the repo's history. */
  confirm: LedgerConfirm | null;
  mode: "campaign" | "ad-hoc";
  /** "PR 3/6" from an associated campaign gate — an INDEX, never a PR number. */
  campaignIndex: number | null;
  gates: Partial<Record<AssociableGateKind, AssociatedGate>>;
  /**
   * HOW the review floor was stated for this merge, or null for not at all.
   *
   * `floor` — the long form, a `review floor:` line.
   * `campaign` — the MANDATED COMPRESSED campaign line, which states the
   *   mechanism inside itself ("campaign gate PR 3/6: reviewed by …"). It is
   *   the sanctioned shape for a campaign merge, so scoring it "floor not
   *   stated" would mark every compliant campaign merge a violation and fire
   *   the alarm on any of them whose reviewer crashed.
   * `skip` — a stated triviality ("review skipped: docs-only"), the floor's own
   *   exemption, which is a decision and not a silence.
   * `closing` — the PR-PER-SESSION combined line: a campaign session with exactly
   *   ONE merge that stated a closing gate. Narrow on purpose, because this is
   *   the only value here that widens what suppresses the alarm. The shape is
   *   `claude-skills global/CLAUDE.md` mandated (see `PIPELINE_MARKERS_SOURCE`):
   *   in a single-merge session the per-merge gate and the closing gate ARE the
   *   same statement, and it states the mechanism inside itself exactly as the
   *   compressed campaign line does — "Closing gate (campaign session): PR 2/4 —
   *   muninn #468 — reviewed by 3-angle opus-finder fan-out … CI paused". Without
   *   it that sanctioned line reads as a violation, which is the R7-3b defect
   *   class over again: a compliant statement scored as silence. The three
   *   conditions are all required, and each removes a way of being wrong — two
   *   merges and one closing gate cannot say WHICH merge it covers, and an
   *   ad-hoc session's closing gate is not the sanctioned combined line at all.
   *
   *   IT CLEARS NO ALARM, which is worth stating because it is the only value
   *   here that widens what suppresses one. All SEVEN corpus merges that reach
   *   `closing` (muninn #426, #428, #467, #468, #469, #470, #476 — measured
   *   2026-09-05 over the ledger's 90-day ceiling; four when this note was
   *   written) are `reviewed: true` and so were never `silentUnreviewed`; the
   *   window's one cleared alarm comes from the PR-scoped rescue, not from this.
   *   What it buys against the alarm is that the shape cannot raise a false one
   *   as the practice keeps moving toward it — not a row it fixes.
   *
   *   It does MOVE A DISPLAYED NUMBER, since the shared `reviewFloorStated`
   *   predicate: the campaign cards count it now instead of keeping their own
   *   copy that dropped it, and five of the live dashboard's cards went from
   *   "Floor stated 0/1" to "1/1" — measured 2026-09-05 on the default 14-day
   *   window, seven on the 90-day ceiling. A PR-per-session campaign was
   *   reporting the mandated combined line as an unstated floor while the
   *   window's own tile counted it.
   */
  floorStatedBy: "floor" | "campaign" | "skip" | "closing" | null;
  /**
   * WHETHER A GATE WAS STATED FOR THIS MERGE AT ALL, in any of the three shapes
   * the practice actually uses — the round-7 R7-4 metric, and the number the
   * round-8 target (≥80%) is set on.
   *
   * It exists because the per-merge counters beside it measured a shape the
   * practice evolved past. `campaignGateStated` counts the compressed
   * `campaign gate PR N/M:` line and nothing else, and scored 6 of 43 campaign
   * merges over 2026-08-13..25 — while adjudication of those same transcripts
   * found the gates' entire CONTENT present, moved into closing gates by a
   * topology change: the dominant campaign form is now ONE PR PER SESSION,
   * chained by `/checkpoint-handoff`, and in a single-merge session the per-merge
   * gate and the closing gate are the same statement, reasonably said once.
   *
   * The three shapes, in the order `gatedBy` reports them — see there for what
   * each one is and why it counts.
   *
   * THE PER-MERGE COUNTERS ARE KEPT, not replaced: `campaignGateStated` and
   * `splitCheckStated` are how rounds 5 through 7 are comparable to round 8, and
   * a metric that changes definition and name in the same round cannot be
   * compared to its own history. This is a fourth number, not a redefinition.
   */
  gated: boolean;
  /**
   * WHICH of the three shapes gated this merge, or null for none.
   *
   * `gate` — an ASSOCIATED per-merge gate line: `gate-campaign`,
   *   `gate-review-floor` or `gate-split-check`. The mandated per-merge form,
   *   and what the existing counters count.
   * `closing-single` — the merge is the ONLY merge of its session, the session
   *   is a campaign, and it stated a CLOSING gate. The PR-per-session form: one
   *   combined line ("Closing gate (campaign session): PR 2/4 — muninn #468 …
   *   reviewed by 3-angle opus-finder fan-out … Only PR landed this session"),
   *   which is a sanctioned shape rather than a waiver — claude-skills'
   *   `global/CLAUDE.md` mandates it for these sessions, see
   *   `PIPELINE_MARKERS_SOURCE`. Session-scoped by construction: with two merges
   *   in the session a single closing gate cannot say which one it is for, so it
   *   counts for NEITHER and both fall back to the associated line.
   *   `rows.length` is the session's WHOLE merge history, not the window's slice
   *   of it — the same population `indexInSession` is counted over, so a window
   *   boundary cannot turn a two-merge session into a one-merge one.
   * `triviality` — an associated triviality line. The floor's own stated
   *   exemption is a decision about this merge, which is what a gate is.
   *
   * `ceremony-check` is NOT one of them, for the reason it is a separate kind at
   * all: "ceremony check: 11 lines of behavior" is a CHANGE-SIZE decision and
   * says nothing about whether this merge was gated.
   */
  gatedBy: "gate" | "closing-single" | "triviality" | null;
  /** A session-level fact, not an associated one — see `buildPipelineLedger`. */
  ciPaused: boolean;
  review: ReviewState;
  /** A verdict landed, or a typed /code-review was associated with this merge. */
  reviewed: boolean;
  /** Landed with no review evidence and no stated exemption. */
  unreviewed: boolean;
  /**
   * `unreviewed` AND the review floor was never stated in any of its forms. The
   * alarm — and the only number here that must never be wrong in the quiet
   * direction, which is why every input to it is a per-merge association.
   */
  silentUnreviewed: boolean;
  /**
   * 1-based position of this merge within its session's WHOLE merge history, by
   * time — not within the report's window. "The session's 2nd PR" is what the
   * split check is triggered by, and a window-relative index made the same merge
   * the session's 6th under one `--since` and its 4th under another.
   */
  indexInSession: number;
}

/**
 * WHETHER THE REVIEW FLOOR WAS STATED FOR THIS MERGE — the one predicate behind
 * every "floor stated" number, on every surface.
 *
 * It exists because there were two copies of it. The compliance tile counted
 * `floor`, `campaign` and `closing`; the campaign CARD counted `floor` and
 * `campaign` and silently omitted the third, so a PR-per-session campaign whose
 * combined closing gate the ledger accepted read "Floor stated 0/1" on its card
 * while the same merge sat inside the window's numerator. Two numbers, one
 * question, and the card's was the one an auditor reads per campaign.
 *
 * STATED-OR-NOT, and `skip` is deliberately not stated: a triviality line is the
 * floor's own EXEMPTION, a decision not to review rather than the floor being
 * met. Folding it in here would make "floor stated" unable to distinguish a
 * reviewed merge from a merge someone decided not to review. The window-level
 * surfaces give it a bucket of its own (`PipelineCompliance.reviewFloorSkipped`,
 * the tile and the report row beside the floor's); the CARD has no exemption
 * field at all, so a session whose one merge was exempted renders "Floor stated
 * 0/1" with nothing beside it saying why — a follow-up, not this predicate's to
 * fix.
 *
 * The three forms and why each one counts are on `PipelineMerge.floorStatedBy`.
 * Not every `floorStatedBy` comparison in this codebase is this question:
 * `renderPipelineMarkdown`'s floor CELL and `pipelineview.ts`'s `byCampaign` both
 * ask which FORM was used, which is a different question with a different answer.
 */
export function reviewFloorStated(m: Pick<PipelineMerge, "floorStatedBy">): boolean {
  return (
    m.floorStatedBy === "floor" || m.floorStatedBy === "campaign" || m.floorStatedBy === "closing"
  );
}

/** One campaign's card: the merges of one fable-orchestrate session. */
export interface CampaignCard {
  sessionId: string;
  sessionTitle: string | null;
  project: string;
  startedAt: string;
  endedAt: string;
  merges: number;
  /** The highest "PR N/M" index and its stated total, when one was stated. */
  campaignIndex: number | null;
  campaignTotal: number | null;
  /**
   * This campaign's merges that stated the floor — counted with the SAME
   * predicate as the window-level number beside it (`reviewFloorStated`), which
   * is the point: the card omitted the `closing` form until PR5 and read 0/1 on
   * exactly the PR-per-session campaigns the compliance tile counted as stated.
   */
  reviewFloorStated: number;
  splitCheckStated: number;
  reviewed: number;
  silentUnreviewed: number;
  /**
   * Findings across every verdict associated with this campaign's merges.
   *
   * A verdict that reported no count contributes 0 (see `ReviewState.findings`),
   * so a low number is "the reviewers found little OR did not say", never
   * "nobody reviewed" — `reviewed` is the field that answers that.
   */
  findings: number;
  closingGate: boolean;
  /**
   * Whether this campaign ran entirely BEFORE the compressed campaign line was
   * standardized (`PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED`). While true, "no
   * campaign gate" and "no closing gate" mean the phrase did not exist yet, and
   * every surface must render them as NO DATA rather than as a violation.
   */
  preStandardPhrase: boolean;
  ciPaused: boolean;
}

/** The three compliance numbers the audit rounds were spent computing by hand. */
export interface PipelineCompliance {
  merges: number;
  /**
   * Merges the ledger knows landed — the DENOMINATOR for every review number
   * below it. A composition that was never confirmed and a merge whose result
   * was lost cannot be reviewed-or-not; counting them in the denominator
   * understated every review percentage by whatever share of the window they
   * happened to be.
   */
  landed: number;
  /** Same as `landed`; kept because callers and tests already read this name. */
  merged: number;
  mergeUnconfirmed: number;
  composedUnconfirmed: number;
  /** The floor stated in any of its forms — see `reviewFloorStated`, the predicate. */
  reviewFloorStated: number;
  /** ...and the floor's stated EXEMPTION ("review skipped: docs-only"), separately. */
  reviewFloorSkipped: number;
  splitCheckStated: number;
  reviewed: number;
  unreviewed: number;
  silentUnreviewed: number;
  /** Sessions that reached a 2nd merge — the split check's countable trigger. */
  sessionsPast2ndPR: number;
  /** ...of which stated a split check at or after that 2nd merge. */
  sessionsWithSplitCheck: number;
  /**
   * Landed merges made in campaign mode — the DENOMINATOR of the campaign gate
   * line, which is a rule about campaign merges only. An ad-hoc merge that never
   * stated one is compliant, so counting it here would make every ad-hoc week
   * look like a campaign violation.
   */
  campaignLanded: number;
  /**
   * ...of which carried the mandated compressed campaign line (`gate-campaign`).
   * Counted from the ASSOCIATED gate rather than from `floorStatedBy`, which
   * reports `floor` when a campaign merge stated the long form as well — both
   * are compliant for the review floor, but only the compressed line satisfies
   * the per-merge campaign statement this counts.
   */
  campaignGateStated: number;
  /**
   * Landed merges with a gate stated in ANY of its three shapes — see
   * `PipelineMerge.gated`, which is the canonical account. Counted over
   * `landed`, like every other review-side number here.
   *
   * A COUNT and not a percentage on any surface, and `gatedMerges` beside
   * `landed` is what a tile prints. Two of the three shapes rest on
   * `gate-campaign` and `gate-closing`, which are the two associable kinds with
   * NO measured precision population — see `PRECISION_BEARING_GATE_KINDS` for
   * why that bars a percentage, and note that a derived verdict cannot borrow a
   * bar its own inputs were never measured against.
   */
  gatedMerges: number;
}

export interface PipelineLedger {
  merges: PipelineMerge[];
  campaigns: CampaignCard[];
  compliance: PipelineCompliance;
  windowSec: number;
  afterPenalty: number;
  /** Null only when the caller did not measure it — see `MarkersVersionSpread`. */
  markersVersion: MarkersVersionSpread | null;
}

/**
 * How a merge's gate/review classification reads in one cell of the report.
 * Exported so the CLI and (later) the dashboard cannot invent two vocabularies
 * for the same three states.
 */
export const GATE_MARKS = {
  present: "yes",
  absent: "—",
  exempt: "skip",
} as const;

const CAMPAIGN_TOTAL_RE = /\bPR\s*\d+\s*(?:\/|\s+of\s+)\s*(\d+)\b/i;

/**
 * The merge VERB as the three words it is — spelled once, and read both as the
 * locator regexes derived from it (where the scan below starts) and as the span
 * the scan skips before it looks at anything.
 *
 * Deliberately NOT the contract regex: that one is `GH_PR_MERGE_RE` in
 * `pipeline-markers.ts`, which also captures the number, and which cannot live
 * here (this module is the one the markers module imports, not the other way
 * round). What IS mirrored is its COMMAND-POSITION anchor, because the ledger
 * needs the same rule for the same reason — see `MERGE_VERB_AT_CMD_RE`.
 */
const MERGE_VERB = ["gh", "pr", "merge"] as const;
/** The verb starting exactly at the offset a caller handed in. */
const MERGE_VERB_HERE_RE = new RegExp(`^${MERGE_VERB.join("\\s+")}`);
/**
 * The verb at COMMAND POSITION — line start, or after `;` `&&` `||` `|` `(`
 * `` ` `` — the same anchor `GH_PR_MERGE_RE` spells, mirrored rather than
 * imported.
 *
 * Used only when no `verbAt` was handed in, i.e. by the ledger's own confirm
 * side over a stored 512-byte quote. Taking the FIRST literal `gh pr merge` in
 * that window instead took PROSE: a quote whose ~64-byte lead reads "…the row a
 * gh pr merge writes" made the real verb look like a SECOND merge, the walk
 * stopped on it, and the subject was lost — which drops `confirmMerge` back to
 * `(repo, prNumber)` alone, exactly the reuse class the subject comparison
 * exists to catch. Latent when found (0 of the 751 stored quotes are affected)
 * and wrong regardless.
 */
const MERGE_VERB_AT_CMD_RE = new RegExp(
  `(?:^|[\\n;&|(\`])[ \\t]*${MERGE_VERB.join("\\s+")}`,
);

/** Whitespace, the token separator of the scan below. */
const WS_RE = /\s/;

/** Shell metacharacters that END one command stage and begin the next. */
const STAGE_BREAK_CHARS = ";&|";

/**
 * `text` with the CONTENTS of every quoted span — and its quote characters —
 * replaced by spaces, LENGTH PRESERVED, so an offset found in the mask is an
 * offset in the original.
 *
 * A double-quoted span runs to the next `"` THAT IS NOT BACKSLASH-ESCAPED; a
 * single-quoted one runs to the next `'`, full stop, because `sh` has no escape
 * inside single quotes. Both run to the end of the text when they never close.
 *
 * THE ESCAPE HALF IS NOT A REFINEMENT — it is the difference between a mask that
 * is desynced and one that is not, and it fails OPEN. `echo "a \" ; gh pr create
 * --fill \" b" && gh pr merge --squash --subject "Revert the ledger change
 * (#118)"` is one double-quoted argument, one `&&`, and one merge; masked
 * without escapes it closes at the `\"`, re-opens at the next one, and hands
 * `subjectPrNumber`'s scope gate a ` ; gh pr create --fill ` at command
 * position that no shell ever ran — numbering the merge 118 off a
 * reference-shaped subject, which is the exact class the scope exists to refuse.
 * 69 of the corpus's 771 merge-bearing commands contain a real `\"` (2026-08-13,
 * the extractor's own predicate — `PIPELINE_CORPUS_MEASURED` names the three
 * populations these counts used to get quoted against interchangeably).
 *
 * ...AND ITS CALLER MUST SURVIVE A DESYNC THIS CANNOT FIX. A single quote has
 * no escape in `sh`, so an apostrophe in a bare word (`echo don't && gh pr merge
 * …`) opens a span that runs to the end of the text and blanks a real command
 * behind it. That is why the verb locator in `pipeline-markers.ts` falls back to
 * the raw command when the mask DESYNCED: losing the row loses the merge from
 * the ledger entirely, which is worse than reading it unmasked. Which span ran
 * off is not knowable from the masked string — a blanked span and a run of real
 * spaces are the same characters — so `maskQuoted` below reports it, and the
 * fallback is gated on that answer rather than on "the mask found nothing"
 * (which is ALSO what a correctly-masked quoted command looks like: `echo "\ngh
 * pr merge 999 --squash"` minted a phantom merge of a PR nobody merged).
 *
 * ONLY SOUND ON A WHOLE COMMAND, which is why this is exported for
 * `pipeline-markers.ts` (handed the extractor's whole command) and NOT used by
 * this module's own confirm side: the mask reads quote state left to right from
 * byte 0, so pointed at a stored 512-byte WINDOW it reads the closing quote of a
 * truncated string as an opening one and blanks the real command after it.
 *
 * Masking can only REMOVE text, never manufacture a command position — spaces
 * are not separators — so every caller's failure direction is a missed match.
 *
 * WHERE IT DELIBERATELY DIVERGES FROM `nextToken` BELOW, which used to be the
 * same model spelled once: the token scan still ends a token at an escaped
 * quote. The two answer different questions and fail in the same direction from
 * opposite rules — the mask decides WHAT IS COMMAND (so it must swallow the
 * whole quoted argument, or text becomes a command), the token scan decides
 * WHERE THIS MERGE'S ARGUMENTS END (so a value it cannot read cleanly must end
 * the scan, and `argValue`'s escape-blind reading, pinned by its own test, is
 * what makes an escaped subject NULL rather than half-read).
 *
 * IT RETURNS ITS DESYNC SIGNAL WITH THE MASK, because the caller cannot
 * re-derive it: a blanked span and a run of real spaces are the same characters.
 * `unterminated` is true when a quote opened a span that never closed — exactly
 * when the mask blanked the rest of the text on a guess — and it is a property
 * of THIS scan's rules (single quotes take no escape, double quotes do), so it
 * is spelled here rather than beside the caller that branches on it.
 */
export function maskQuoted(text: string): { masked: string; unterminated: boolean } {
  let out = "";
  let i = 0;
  let unterminated = false;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"' || c === "'") {
      let j = i + 1;
      let closed = false;
      while (j < text.length) {
        if (c === '"' && text[j] === "\\") {
          j += 2;
          continue;
        }
        if (text[j] === c) {
          j++;
          closed = true;
          break;
        }
        j++;
      }
      if (!closed) unterminated = true;
      const end = Math.min(j, text.length);
      out += " ".repeat(end - i);
      i = end;
      continue;
    }
    out += c;
    i++;
  }
  return { masked: out, unterminated };
}

/**
 * The end of the command SUBSTITUTION starting at `at` (`$(…)` or a backtick
 * pair), or null when nothing starts there.
 *
 * A substitution is ONE word to the shell however many stage characters,
 * newlines and quotes it contains, so both the token scan and the stage test
 * have to jump it whole. `--body $(git log | head -1) --subject "Real (#9)"`
 * otherwise reads the `|` as the end of the merge's arguments and answers NULL
 * for a subject that is plainly there — the fail-to-NULL direction, found in the
 * round-6 audit's extractor review (FD1).
 *
 * `$(` NESTS and quotes inside it are still quotes, so both are tracked;
 * backticks do not nest (`sh` requires `\``-escaping to nest them) and are read
 * as a flat pair. Unterminated either way runs to the end of the text, which
 * ends the scan rather than pretending the rest is arguments.
 */
function substitutionEnd(text: string, at: number): number | null {
  const c = text[at]!;
  if (c === "`") {
    const close = text.indexOf("`", at + 1);
    return close < 0 ? text.length : close + 1;
  }
  if (c !== "$" || text[at + 1] !== "(") return null;
  let depth = 0;
  let i = at + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'") {
      const close = text.indexOf(ch, i + 1);
      i = close < 0 ? text.length : close + 1;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i + 1;
    i++;
  }
  return text.length;
}

/**
 * A token that is nothing but a REDIRECTION — `2>&1`, `>/dev/null`, `<in.txt`,
 * `&>log`, `2>>err`. Optional source fd (or `&` for both), the operator, an
 * optional `&`-duplication target, and an optional glued file word that may not
 * itself contain a stage character.
 *
 * It exists because `&` is in `STAGE_BREAK_CHARS` and `2>&1` is not a stage
 * break: merges in this corpus are routinely run as `gh pr merge … 2>&1 | tail
 * -3`, and reading the redirect as the end of the arguments dropped the
 * `--subject` of anything written after it (FD2, the fail-to-NULL twin of the
 * substitution case above). The trailing character class is what keeps
 * `2>&1|tee` a break: a real break glued to a redirect is still a break.
 */
const REDIRECT_TOKEN_RE = /^(?:\d+|&)?(?:>>?|<)(?:&\d*-?)?[^\s;&|]*$/;

/**
 * Does this raw argument token carry a stage break — a `;`, `&` or `|` outside
 * quotes? `--squash&&gh` does; `--subject "a && b (#1)"`, `$(git log | head -1)`
 * and `2>&1` do not.
 *
 * `(` and `` ` `` are deliberately NOT in the set even though they open a
 * command position: `--body $(pbpaste)` does not END the merge's arguments, and
 * treating it as a break would drop a `--subject` written after it.
 */
function opensNewStage(raw: string): boolean {
  if (REDIRECT_TOKEN_RE.test(raw)) return false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (c === '"' || c === "'") {
      const close = raw.indexOf(c, i + 1);
      // Unterminated: everything after it is quoted text, not shell syntax.
      if (close < 0) return false;
      i = close;
      continue;
    }
    const sub = substitutionEnd(raw, i);
    if (sub !== null) {
      i = sub - 1;
      continue;
    }
    if (STAGE_BREAK_CHARS.includes(c)) return true;
  }
  return false;
}

/**
 * One shell-ish argument token of `text` starting at `at`, as a raw span.
 *
 * Quote-aware only for the BOUNDARY: a quoted region cannot end a token, which
 * is the whole point — `--body "… --subject 'x (#42)' …"` is ONE token, so the
 * `--subject` inside it is text and not a flag. The VALUE rule is
 * `argValue` below and is deliberately dumber.
 *
 * Command SUBSTITUTIONS bound a token the same way, and for the same reason:
 * `$(git log | head -1)` is one word, whitespace and pipe and all. See
 * `substitutionEnd`.
 */
function nextToken(text: string, at: number): { start: number; end: number } | null {
  let i = at;
  while (i < text.length && WS_RE.test(text[i]!)) i++;
  if (i >= text.length) return null;
  const start = i;
  while (i < text.length && !WS_RE.test(text[i]!)) {
    const c = text[i]!;
    if (c === '"' || c === "'") {
      const close = text.indexOf(c, i + 1);
      // An unterminated quote runs to the end — the token, and the scan, stop
      // there rather than pretending the rest is a separate argument.
      if (close < 0) return { start, end: text.length };
      i = close + 1;
      continue;
    }
    const sub = substitutionEnd(text, i);
    if (sub !== null) {
      i = sub;
      continue;
    }
    i++;
  }
  return { start, end: i };
}

/**
 * The VALUE a flag's argument token carries: the first quoted segment when it
 * opens with a quote, and the bare word otherwise. Null when a quote never
 * closes.
 *
 * This is the pre-existing `--subject[= ]\s*(?:"([^"]*)"|'([^']*)'|(\S+))`
 * reading, kept deliberately: it knows nothing about backslash escapes, so
 * `--subject "Fix the \"quote\" bug (#77)"` yields `Fix the \` — not
 * subject-shaped, so the merge stays unnumbered and unmatched. That is the SAFE
 * direction for both readers, and the alternative (unescaping) would start
 * numbering merges from a value the confirm side reads differently.
 */
function argValue(raw: string): string | null {
  const q = raw[0];
  if (q !== '"' && q !== "'") return raw;
  const close = raw.indexOf(q, 1);
  return close < 0 ? null : raw.slice(1, close);
}

/**
 * The `--subject "…"` of ONE merge — the merge's own claim about which commit it
 * is about to write, and the only subject a `merge-cmd` row has. Absent from two
 * thirds of them (the subject is routinely a shell substitution or read from a
 * file), which is why the confirm rule below can only REQUIRE a subject match
 * when there is a subject to match.
 *
 * THE SCAN IS POSITIONAL, and that is the fix it exists for. A regex for the
 * first `--subject` in the command takes one that is TEXT INSIDE another
 * argument — `gh pr merge --squash --body "docs mention --subject 'Land the
 * thing (#42)'" --subject "Real subject (#150)"` answered 42 — so `--subject` is
 * honoured only as a whole, unquoted argument token.
 *
 * ...AND IT IS BOUNDED BY THE MERGE'S OWN STAGE. The walk starts after the verb
 * and stops at the first STAGE BREAK — an unquoted `;`/`&`/`|`, or a newline
 * that is not a `\` continuation — so nothing a later stage says is read as this
 * merge's argument. The bound this replaces was "the next `gh pr merge` token",
 * which was both too narrow in two directions and too wide in one: it could not
 * see a merge glued to its separator (`--squash&&gh pr merge 7 --subject "…"`
 * handed this merge the SECOND one's subject), and it let a `--subject` in a
 * later NON-merge stage through (`&& echo --subject "Fake (#42)"`). A stage
 * break precedes every second merge verb, so the narrower rule is subsumed
 * rather than merely repaired. (5 of the corpus's 771 merge-bearing Bash blocks
 * carry two merge verbs; over the 751 stored quotes the stage bound finds 187
 * subjects and agrees with the pre-v7 reading 751 times of 751 — re-measured
 * 2026-08-13, and it agreed 746 of 746 on the smaller sweep it landed against.)
 *
 * WHAT IS NOT A STAGE BREAK, both added in markers v7 after the round-6 audit
 * found them reading NULL over a subject that is plainly present: a stage
 * character inside a command SUBSTITUTION (`--body $(git log | head -1)`, see
 * `substitutionEnd`) and one inside a REDIRECTION token (`2>&1`, see
 * `REDIRECT_TOKEN_RE`). Both are one word to the shell.
 *
 * EXPORTED for `pipeline-markers.ts`, which reads the same argument to number a
 * merge whose verb carries no number (`subjectPrNumber`). What sharing this
 * buys, exactly: ONE rule for which token is the subject and what its value is,
 * for two facts about the same merge — its commit subject here, its PR number
 * there — so a merge cannot be confirmed against a subject it was numbered from
 * a different reading of. What it does NOT buy is the same INPUT: the markers
 * side hands in the whole command with the verb offset its contract regex found,
 * while this side hands in a stored 512-byte quote and lets `verbAt` default to
 * `MERGE_VERB_AT_CMD_RE` — the same command-position rule, over a window whose
 * lead may be prose. The dependency runs markers → ledger, as `CAMPAIGN_SKILL`
 * already does, because this module imports only `stripWorktree` (a string
 * function, from a module that imports nothing of this pipeline) and so cannot
 * close a cycle.
 */
export function mergeSubjectArg(text: string, verbAt?: number): string | null {
  let at = verbAt;
  if (at === undefined) {
    const m = MERGE_VERB_AT_CMD_RE.exec(text);
    if (!m) return null;
    // The offset of the VERB, not of the match: the anchor CONSUMES the
    // separator it hangs off, the same way `GH_PR_MERGE_RE`'s caller unpicks it.
    at = m.index + m[0].indexOf("gh");
  }
  // The verb itself, skipped by LENGTH rather than by counting three tokens —
  // otherwise `gh pr merge&&gh pr merge 7 …` spends its whole opening skip on
  // the glued token and never sees the second merge at all.
  const verb = MERGE_VERB_HERE_RE.exec(text.slice(at));
  let prevEnd = at + (verb ? verb[0].length : 0);
  let wantValue = false;
  for (let tok = nextToken(text, prevEnd); tok; tok = nextToken(text, tok.end)) {
    if (endsTheStage(text, prevEnd, tok.start)) return null;
    const raw = text.slice(tok.start, tok.end);
    if (opensNewStage(raw)) return null;
    if (wantValue) return argValue(raw);
    if (raw === "--subject") wantValue = true;
    else if (raw.startsWith("--subject=")) return argValue(raw.slice("--subject=".length));
    prevEnd = tok.end;
  }
  return null;
}

/**
 * Does the whitespace GAP between two tokens end the stage? A newline does —
 * unless the line was CONTINUED (`\` last on it), which is how a long
 * `gh pr merge … \` is written across lines. The exception is not a nicety:
 * measured 2026-08-12, 25 of the 182 subject-bearing stored quotes (13.7%) state
 * their `--subject` on a continued line, and a rule that broke on any newline
 * would drop every one of them.
 */
function endsTheStage(text: string, from: number, to: number): boolean {
  const nl = text.indexOf("\n", from);
  if (nl < 0 || nl >= to) return false;
  // A second newline in the same gap is a blank line: nothing continues it.
  const next = text.indexOf("\n", nl + 1);
  if (next >= 0 && next < to) return true;
  // The gap up to the newline is whitespace by construction, so what remains
  // after trimming it is the previous TOKEN's last character.
  return !text.slice(0, nl).replace(/[ \t]+$/, "").endsWith("\\");
}

/**
 * Milliseconds of an ISO instant, or NaN. Every caller must check: a malformed
 * timestamp otherwise PASSES the window comparisons (every arithmetic
 * comparison against NaN is false, including the `> windowSec` rejection) and
 * then renders as `NaN s` in the report.
 */
const msOf = (iso: string) => Date.parse(iso);

/** Two ISO instants, in order, both parseable. */
const bothTimed = (a: number, b: number) => !Number.isNaN(a) && !Number.isNaN(b);

/**
 * A commit subject reduced to what two spellings of the same subject share:
 * whitespace collapsed, case folded. Nothing else — the `(#N)` suffix is part of
 * the identity (it is what the squash merge mints), and stripping punctuation
 * would let two different one-word subjects for the same PR number match.
 */
function normalizeSubject(s: string): string {
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Working copies a merge is RUN from that are not the repo it was run ON: the
 * per-session scratch checkouts this pipeline's own agents merge out of.
 *
 * Measured on the production corpus (2026-08-07): one such key, and it cost a
 * whole row — claude-usage #88 was merged as `cd /private/tmp/claude-501/…/
 * scratchpad/ci-lint-fix && gh pr merge 88`, so the ledger keyed the merge on
 * `ci-lint-fix`, reported it as a repo of that name and could not confirm it
 * against claude-usage's git history. A `-R owner/repo` coordinate and an
 * ordinary checkout path are both ANCHORED; a path under a temp root names a
 * directory that no longer exists and never named a repository.
 *
 * `/.claude/worktrees/<id>` needs no entry here: `stripWorktree` folds those
 * onto the checkout they belong to, which is the right answer rather than an
 * unusable one, and `canonRepo` applies it to every key.
 */
const EPHEMERAL_REPO_RE = /^(?:\/private)?\/(?:tmp\/|var\/folders\/)/;

/**
 * Does this repo key name a repository one could point at? See
 * `EPHEMERAL_REPO_RE`. A configured `repoPaths` key is anchored by definition —
 * the operator named it — whatever it looks like.
 */
function repoAnchored(repo: string, aliases?: Map<string, string>): boolean {
  return aliases?.has(repo) === true || !EPHEMERAL_REPO_RE.test(repo);
}

/**
 * `config.repoPaths` as the ledger's ALIAS map: every key that names the same
 * checkout resolves to one canonical key.
 *
 * The corpus needs it because one real merge is recorded under two keys — `gh pr
 * merge 313 --repo acme-org/acme-platform-e2e` in one Bash block and the squash
 * message composed in `/Users/rune/source/work/acme-platform-e2e` in another. The
 * CHECKOUT PATH is the canonical side, because it is what the majority of rows
 * already carry and what `merge_confirm` scrapes.
 */
export function repoAliasMap(repoPaths?: Record<string, string>): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const [key, path] of Object.entries(repoPaths ?? {})) {
    const canonical = path.replace(/\/+$/, "");
    aliases.set(key, canonical);
    aliases.set(canonical, canonical);
  }
  return aliases;
}

/** One deduplicated merge: everything one PR's Bash blocks said about it. */
interface MergeRow {
  key: string;
  /** The precedence winner, for timestamp/host/project/session. */
  ev: LedgerEvent;
  /** The CANONICAL repo key — aliases resolved, one per Bash block. */
  repo: string;
  prNumber: number | null;
  mergeOk: boolean;
  /** The composed or announced subject, when the events carry one. */
  subject: string | null;
  via: "merge-cmd" | "squash-composed";
  /**
   * Whether the repo was read out of the COMMAND (a `-R` flag or a `cd`) rather
   * than fallen back to the entry's own project. The discriminator the
   * cross-block reconciliation below runs on — see `reconcileRepos`.
   */
  repoExplicit: boolean;
}

/**
 * The repo ONE Bash block was aimed at.
 *
 * A block that composes a squash message and runs `gh pr merge` in the same
 * command produces two events, and the extractor derived their `repo` columns by
 * two different rules — so one real merge could be recorded as two repos and
 * split into two ledger rows, one holding the verdicts and the other holding the
 * alarm. Measured on the production corpus: 27 (session, PR) groups disagreed,
 * among them session 05c4a046's mimir#3, whose SAME `tool_use_id` produced a
 * muninn row with a verdict and a mimir row with none.
 *
 * The rule is EXPLICIT-WINS: an event whose `repo` differs from the entry's own
 * `project` had a `-R` flag or a `cd` to read, and one that equals it may simply
 * have fallen back. The merge command is asked first, because its rule (the last
 * `cd` BEFORE the verb) is the one that describes where the merge ran.
 *
 * ...ANCHORED-first, though: WHERE the command ran is not WHICH repo it merged.
 * A `cd` into a per-session scratch checkout (`EPHEMERAL_REPO_RE`) is explicit
 * about a directory that names no repository, and the entry's own project is
 * then the better answer — claude-usage #88, merged out of a `ci-lint-fix`
 * worktree under `/private/tmp`, is the corpus's one case.
 */
function blockRepo(
  cmd: LedgerEvent | undefined,
  comp: LedgerEvent | undefined,
  anchored: (repo: string) => boolean,
): { repo: string; explicit: boolean } {
  const explicit = [cmd, comp].find(
    (e) => e && e.repo && e.repo !== e.project && anchored(e.repo),
  );
  if (explicit) return { repo: explicit.repo!, explicit: true };
  const any = cmd ?? comp!;
  const own = any.repo && anchored(any.repo) ? any.repo : any.project;
  return { repo: own, explicit: false };
}

/**
 * ...and the same rule ACROSS blocks: one merge whose halves landed in two
 * different Bash blocks is still one merge.
 *
 * The same-block fix (PR #116) unified two events sharing a `tool_use_id`. It
 * did not reach the shape one block further apart, which the corpus has: session
 * 05c4a046 composed mimir#2's squash message in one block, standing in muninn,
 * and ran `cd /Users/rune/source/private/mimir && gh pr merge 2` in the next.
 * The composition falls back to the session's own project and the command reads
 * the `cd`, so the two rows key on two repos — and the ledger reported a mimir
 * merge as muninn#2, with the confirmed merge and the composition split apart.
 * `gh` confirms mimir#2 landed at 2026-07-31T10:31:43Z, inside that 15-second
 * span.
 *
 * PRECEDENCE, in order, and each step is a fact about the corpus rather than a
 * preference:
 *
 * 1. CANDIDATES: rows of the same session and the same PR NUMBER whose
 *    timestamps are within `PIPELINE_ASSOC_WINDOW_SEC`, of which AT MOST ONE is
 *    a `merge-cmd`. Two commands naming the same number in two repos are two
 *    merges (repos mint `#N` independently), and a number reused hours apart is
 *    not one merge either.
 * 2. ...and NOR are two blocks that each NAMED a repo of their own, when those
 *    repos are still different after the aliases have resolved. A `-R` flag and
 *    a `cd` are statements, so two of them disagreeing is two merges rather than
 *    one merge described twice — a session that merges `#118` in one repo and
 *    composes `#118`'s message in another inside the same 20 minutes is exactly
 *    the shape a fold would collapse into a single wrong row.
 * 3. ANCHORED repos first: a row whose key names a repository one can point at
 *    beats one whose key is a per-session scratch checkout, whatever else is
 *    true of it (`EPHEMERAL_REPO_RE`).
 * 4. Then CONFIRMED-AND-EXPLICIT, then EXPLICIT, then CONFIRMED, then the
 *    earliest row so the result does not depend on map order. Explicit outranks
 *    a bare `merge-ok` on purpose: a result proves WHERE the command ran, which
 *    is not the same claim as which repo it was aimed at, and the ordering used
 *    to make step 3 unreachable — a confirmed command whose repo had fallen back
 *    to the session's project beat a composition that named one outright.
 *
 * The rows are then FOLDED into one, exactly as two events of one block are:
 * the `merge-cmd` half carries the row, and the composition contributes its
 * subject.
 */
function reconcileRepos(rows: MergeRow[], anchored: (repo: string) => boolean): MergeRow[] {
  const byPr = new Map<number, MergeRow[]>();
  for (const r of rows) {
    if (r.prNumber === null) continue;
    const list = byPr.get(r.prNumber);
    if (list) list.push(r);
    else byPr.set(r.prNumber, [r]);
  }
  const folded = new Map<MergeRow, MergeRow>();
  const dropped = new Set<MergeRow>();
  for (const group of byPr.values()) {
    if (group.length < 2) continue;
    if (new Set(group.map((r) => r.repo)).size < 2) continue;
    if (group.filter((r) => r.via === "merge-cmd").length > 1) continue;
    // Step 2: two blocks that each named their own, still-different repo.
    const named = new Set(
      group.filter((r) => r.repoExplicit && anchored(r.repo)).map((r) => r.repo),
    );
    if (named.size > 1) continue;
    const sorted = [...group].sort((a, b) =>
      a.ev.timestamp.localeCompare(b.ev.timestamp) || a.ev.uuid.localeCompare(b.ev.uuid),
    );
    const first = msOf(sorted[0]!.ev.timestamp);
    const last = msOf(sorted.at(-1)!.ev.timestamp);
    if (!bothTimed(first, last) || last - first > PIPELINE_ASSOC_WINDOW_SEC * 1000) continue;
    // Steps 3 and 4.
    const pool = sorted.filter((r) => anchored(r.repo));
    const cands = pool.length ? pool : sorted;
    const winner =
      cands.find((r) => r.mergeOk && r.repoExplicit) ??
      cands.find((r) => r.repoExplicit) ??
      cands.find((r) => r.mergeOk) ??
      cands[0]!;
    const cmd = sorted.find((r) => r.via === "merge-cmd");
    const keep = cmd ?? sorted[0]!;
    folded.set(keep, {
      ...keep,
      repo: winner.repo,
      repoExplicit: keep.repoExplicit || winner.repoExplicit,
      key: `${winner.repo}\x1f${keep.prNumber}`,
      mergeOk: sorted.some((r) => r.mergeOk),
      subject: sorted.map((r) => r.subject).find((s) => s) ?? null,
    });
    for (const r of sorted) if (r !== keep) dropped.add(r);
  }
  return rows.filter((r) => !dropped.has(r)).map((r) => folded.get(r) ?? r);
}

/**
 * Deduplicate the merge-shaped events of ONE session into one row per merge.
 *
 * TWO STAGES, and the order is the fix: `tool_use_id` FIRST, then (repo, PR).
 * Two events sharing a `tool_use_id` are two readings of ONE Bash block and
 * cannot be two merges whatever their columns say — so they are collapsed before
 * anything is keyed on a repo that one of them may have derived wrongly.
 *
 * PRECEDENCE across blocks, measured: the normal flow fires BOTH kinds for the
 * same PR — the squash message is composed onto the clipboard and the `gh pr
 * merge` that follows carries it as `--subject`. `merge-cmd` wins outright,
 * because it is the event that says a merge was ATTEMPTED; `squash-composed`
 * contributes a row only when its PR has no merge command in the session at all,
 * and that row can never be `merged` without a git confirmation. Facts are
 * UNIONED across the blocks that survive: a composition in one block and the
 * merge in the next is one merge with a subject and a result.
 *
 * A bare `gh pr merge` (current branch) carries no PR number, and two of them in
 * one session are two merges — so a null number keys on the block's own uuid
 * rather than collapsing them into one row.
 */
function dedupeMerges(
  evs: LedgerEvent[],
  canon: (repo: string) => string,
  anchored: (repo: string) => boolean,
): MergeRow[] {
  const blocks = new Map<string, LedgerEvent[]>();
  for (const e of evs) {
    if (e.kind !== "merge-cmd" && e.kind !== "squash-composed") continue;
    // A prose-side row would carry no tool_use_id; these never do, but the
    // fallback keeps two such events from collapsing into one merge.
    const bk = e.toolUseId ? `id\x1f${e.toolUseId}` : `uuid\x1f${e.uuid}\x1f${e.seq}`;
    const list = blocks.get(bk);
    if (list) list.push(e);
    else blocks.set(bk, [e]);
  }

  const byKey = new Map<string, MergeRow>();
  for (const [bk, list] of blocks) {
    const cmd = list.find((e) => e.kind === "merge-cmd");
    const comp = list.find((e) => e.kind === "squash-composed");
    const ev = cmd ?? comp!;
    const block = blockRepo(cmd, comp, anchored);
    const repo = canon(block.repo);
    const prNumber = cmd?.prNumber ?? comp?.prNumber ?? null;
    // The stored quote is a 512-byte window around the verb, so `mergeSubjectArg`
    // is left to find the verb itself — see its header for what the two callers
    // do and do not share.
    const subjectArg = cmd ? mergeSubjectArg(cmd.quote) : null;
    const row: MergeRow = {
      key: `${repo}\x1f${prNumber ?? bk}`,
      ev,
      repo,
      prNumber,
      mergeOk: list.some((e) => !!e.mergeOk),
      subject: comp?.quote ?? subjectArg ?? null,
      via: cmd ? "merge-cmd" : "squash-composed",
      repoExplicit: block.explicit,
    };
    const prev = byKey.get(row.key);
    if (!prev) {
      byKey.set(row.key, row);
      continue;
    }
    // A command beats a composition; between two commands the CONFIRMED one
    // wins, and otherwise the earlier one (already held) stays. The FACTS union
    // either way — the key is the same merge.
    const take =
      row.via === "merge-cmd" && (prev.via !== "merge-cmd" || (!prev.mergeOk && row.mergeOk));
    const winner = take ? row : prev;
    byKey.set(row.key, {
      ...winner,
      mergeOk: prev.mergeOk || row.mergeOk,
      subject: prev.subject ?? row.subject,
    });
  }
  // Deterministic order for everything downstream, including the exact
  // assignment's tie-break: time first, then the entry uuid. Two merges with the
  // SAME timestamp are real (PR #104 merged two in one second), and the gate-side
  // keys alone cannot tell them apart.
  //
  // The cross-block repo reconciliation runs BEFORE the sort and AFTER the
  // keying: it can only see disagreements between finished rows — see
  // `reconcileRepos`.
  return reconcileRepos([...byKey.values()], anchored).sort(
    (a, b) => a.ev.timestamp.localeCompare(b.ev.timestamp) || a.ev.uuid.localeCompare(b.ev.uuid),
  );
}

/**
 * The direction-weighted cost of associating `gate` with a merge at `mergeMs`,
 * or null when it is outside the window. See `PIPELINE_ASSOC_WINDOW_SEC`.
 *
 * `beforeOnly` is what the typed-review association uses: a `/code-review` typed
 * AFTER a merge did not review it.
 */
function assocCost(
  gateMs: number,
  mergeMs: number,
  windowSec: number,
  afterPenalty: number,
  beforeOnly = false,
): { cost: number; deltaSec: number } | null {
  // NaN in, nothing out. Without this a malformed timestamp passes every
  // comparison below (all of them are false against NaN, including the
  // rejection) and renders as `NaN s` on a row that was never really scored.
  if (!bothTimed(gateMs, mergeMs)) return null;
  const deltaSec = (gateMs - mergeMs) / 1000;
  if (beforeOnly && deltaSec > 0) return null;
  const cost = deltaSec > 0 ? deltaSec * afterPenalty : -deltaSec;
  if (cost > windowSec) return null;
  return { cost, deltaSec };
}

/**
 * Above this many candidate events of one kind in one session, the exact
 * assignment falls back to the greedy walk. Chosen with room to spare: the
 * busiest session in the production corpus states 4 gates of a kind, so the DP
 * below runs at 2^4 states and the fallback has never been reached. It exists so
 * a pathological session degrades in cost rather than in memory.
 */
const EXACT_ASSIGN_MAX_EVENTS = 12;

/** One legal (merge, event) pairing and what it costs. */
interface AssocCandidate {
  merge: number;
  event: number;
  cost: number;
  deltaSec: number;
}

/**
 * THE ASSIGNMENT: which event of one kind goes to which merge, exactly.
 *
 * Each event is taken by at most one merge and each merge takes at most one
 * event, so this is a bipartite assignment and greedy nearest-first is not the
 * same thing. Greedy can STRAND a gate: a merge with two candidates takes the
 * globally cheapest one, which happens to be the only candidate the next merge
 * had, and that merge is then reported as having stated nothing — a false
 * `silentUnreviewed`, the one direction this ledger must not be wrong in.
 *
 * The objective is lexicographic: cover as MANY merges as possible first, then
 * minimize the total distance. Sessions are tiny (16 merges and 4 gates of a
 * kind at the corpus maximum), so this is an exhaustive DP over the subset of
 * events already used — exact, not a heuristic — with the greedy walk kept as
 * the fallback above `EXACT_ASSIGN_MAX_EVENTS`.
 *
 * DETERMINISM. Candidates are pre-sorted by cost and then by the event's own
 * (timestamp, uuid, seq) AND the merge's (timestamp, uuid): gate-side keys alone
 * do not disambiguate two merges competing at equal cost, and merges sharing a
 * timestamp to the second are real (PR #104 landed two of them).
 */
function assignExact(
  mergeCount: number,
  eventCount: number,
  cands: AssocCandidate[],
): Map<number, AssocCandidate> {
  const out = new Map<number, AssocCandidate>();
  if (!cands.length) return out;
  if (eventCount > EXACT_ASSIGN_MAX_EVENTS) {
    const used = new Set<number>();
    for (const c of cands) {
      if (used.has(c.event) || out.has(c.merge)) continue;
      used.add(c.event);
      out.set(c.merge, c);
    }
    return out;
  }

  const byMerge: AssocCandidate[][] = Array.from({ length: mergeCount }, () => []);
  for (const c of cands) byMerge[c.merge]!.push(c);

  // best(i, mask) — the best (pairs, cost) achievable from merge i onward with
  // `mask` of the events already spent. `pick` records the choice so the walk
  // back down is the same one the values were computed from.
  const memo = new Map<number, { pairs: number; cost: number; pick: AssocCandidate | null }>();
  const best = (i: number, mask: number): { pairs: number; cost: number; pick: AssocCandidate | null } => {
    if (i >= mergeCount) return { pairs: 0, cost: 0, pick: null };
    const memoKey = i * (1 << eventCount) + mask;
    const hit = memo.get(memoKey);
    if (hit) return hit;
    // Leaving this merge unassigned is always legal, and is the last option
    // considered so that an equal-value assignment wins over a skip.
    let bestVal = { ...best(i + 1, mask), pick: null as AssocCandidate | null };
    for (const c of byMerge[i]!) {
      const bit = 1 << c.event;
      if (mask & bit) continue;
      const rest = best(i + 1, mask | bit);
      const val = { pairs: rest.pairs + 1, cost: rest.cost + c.cost, pick: c };
      if (val.pairs > bestVal.pairs || (val.pairs === bestVal.pairs && val.cost < bestVal.cost)) {
        bestVal = val;
      }
    }
    memo.set(memoKey, bestVal);
    return bestVal;
  };

  let mask = 0;
  for (let i = 0; i < mergeCount; i++) {
    const pick = best(i, mask).pick;
    if (!pick) continue;
    out.set(i, pick);
    mask |= 1 << pick.event;
  }
  return out;
}

/**
 * Score every legal pairing of these merges with these events, in the
 * deterministic order `assignExact` relies on.
 */
function candidatesFor(
  rows: MergeRow[],
  events: LedgerEvent[],
  windowSec: number,
  afterPenalty: number,
  beforeOnly = false,
): AssocCandidate[] {
  const cands: AssocCandidate[] = [];
  for (let m = 0; m < rows.length; m++) {
    const mergeMs = msOf(rows[m]!.ev.timestamp);
    for (let g = 0; g < events.length; g++) {
      const scored = assocCost(msOf(events[g]!.timestamp), mergeMs, windowSec, afterPenalty, beforeOnly);
      if (scored) cands.push({ merge: m, event: g, ...scored });
    }
  }
  cands.sort(
    (x, y) =>
      x.cost - y.cost ||
      events[x.event]!.timestamp.localeCompare(events[y.event]!.timestamp) ||
      events[x.event]!.uuid.localeCompare(events[y.event]!.uuid) ||
      events[x.event]!.seq - events[y.event]!.seq ||
      rows[x.merge]!.ev.timestamp.localeCompare(rows[y.merge]!.ev.timestamp) ||
      rows[x.merge]!.ev.uuid.localeCompare(rows[y.merge]!.ev.uuid),
  );
  return cands;
}

/**
 * Longest quote kept per `pipeline_event` / `review_run` row, in UTF-8 bytes.
 *
 * IT LIVES HERE, on the QUERY side, though the extractor is what applies it —
 * the same direction `CAMPAIGN_SKILL` and `mergeSubjectArg` already run, and for
 * the same reason: `pipeline-markers.ts` imports this module and this module
 * imports only `stripWorktree`, so a constant placed here can be spelled ONCE
 * and read by both ends, while one placed there could only reach this side as a
 * second copy. `soleNamedPr` needs it because a stored quote may be a PREFIX and
 * the cut leaves no marker.
 */
export const PIPELINE_QUOTE_MAX_BYTES = 512;

/**
 * A `#N` the gate line NAMES, when it names exactly one AND the quote is in a
 * state to answer — the key the PR-SCOPED association below is made on. Null for
 * a line that names none, a line that names several, and a quote that was
 * TRUNCATED before it could say.
 *
 * WHY EXACTLY ONE. This is the whole precision story of that association: a gate
 * that names two PRs (a closing gate enumerating a campaign's four merges is the
 * common shape) says nothing about WHICH merge it is the gate for, and handing
 * it to one of them arbitrarily is the fail-OPEN direction — the alarm cleared
 * on a merge nobody stated a gate for. Several-means-null keeps the time-window
 * assignment as the only rule for those, which is what it was calibrated for.
 *
 * ...AND WHY A QUOTE AT THE CAP ANSWERS NOTHING. `quote` is head-capped at
 * `PIPELINE_QUOTE_MAX_BYTES` with no marker, so a long line's second `#N` can be
 * on the far side of the cut and the several-means-null guard never sees it.
 *
 * MEASURED AT THE RIGHT UNIT, which took two goes and is the whole point of
 * stating it: a gate quote is a prefix of a LINE, not of the turn, so only a
 * second `#N` ON THE SAME LINE can hide past the cut. 27 of the 88 sole-named
 * gate quotes in production (2026-08-25) sit at the cap; 19 resolve back to a
 * live transcript; 4 of those 19 sit in a TURN that names several PRs, but only
 * ONE of the 19 has a second `#N` inside its own quoted line — session
 * `6a83b6fc`'s `2026-08-19T19:57:26` split-check/campaign line, which names #107
 * and #112 and retains only #112. One real case, not four. The guard is kept for
 * it and because a prefix genuinely cannot answer the question, not because the
 * class is common; declining costs only the scoping, since the event still goes
 * to the clock, which is exactly where it was before this rule existed.
 *
 * NOTE WHAT THIS DOES NOT SAY. The `#438` turn is the reason this round exists
 * and it is NOT an instance: its `#438` line is 603 bytes naming that PR and no
 * other, and the turn's five other references live on three other lines the
 * quote could never have reached. What keeps that earlier, truncated statement
 * off the row is the CLOCK — the real statement 18 s later is nearer — and not
 * this guard. An earlier draft of this comment called it "a three-PR line",
 * which is the flagship number of the round measured at the wrong unit.
 *
 * ...AND WHY AN ORDINAL `#N` IS NOT A PR. `applies round 3's own finding #1
 * verbatim` names a FINDING, and the sole-name rule read it as muninn#1. Harmless
 * only because that session merged nothing numbered 1 — in a young repo whose PRs
 * are #1 and #2 it hands #2's floor line to #1 at any distance and can leave #2
 * reading `silentUnreviewed`. One of the corpus's 88 sole-named quotes (1.1%) is
 * this shape and the denylist below is measured from it; every other 87 name a
 * real PR and all 87 survive the guard.
 *
 * That one instance is ALSO a 512-byte quote, so the cap guard refuses it first
 * and this rule changes 0 answers on today's corpus. It is kept because the two
 * guards are independent — a short ordinal line is one transcript away — and
 * because "0 today" is a fact about the corpus, not about the rule.
 *
 * `(?<![\w#])#(\d{1,5})(?![\w#])` and not `#(\d+)`: the negative lookarounds are
 * what keep a `#438abc` colour, a `##4` heading and a `#4#` out, and the digit
 * cap is what keeps a 12-digit id from reading as a PR number.
 */
const GATE_PR_RE = /(?<![\w#])#(\d{1,5})(?![\w#])/g;

/**
 * A word that makes the `#N` after it an ORDINAL rather than a PR — measured,
 * see `soleNamedPr`. Possessive and plural forms included because the corpus
 * shape is `round 3's own finding #1`; `round` is here as well as `finding`
 * because a review ROUND is numbered the same way.
 *
 * Declining is the safe direction whichever way a borderline word falls: a
 * declined gate is handed to pass 2, which is what placed it before this rule.
 */
const ORDINAL_BEFORE_RE =
  /\b(?:finding|item|step|issue|point|comment|note|bug|question|attempt|option|case|round|line|row)s?['’]?s?[ \t]+$/i;

export function soleNamedPr(quote: string): number | null {
  // A head-capped quote cannot be asked whether it names ONE PR. The threshold
  // is the cap minus the widest UTF-8 code unit, because the cut backs off to a
  // character boundary and a 4-byte glyph can leave the string three bytes short.
  //
  // It OVER-REFUSES by design: a quote that is genuinely 509-512 bytes and was
  // never cut is refused too, because nothing in the stored row can tell the two
  // apart. The cost today is zero — every at-cap sole-named gate quote in the
  // corpus is exactly 512 bytes, and the 509-511 byte gate quotes that exist name
  // no sole PR — and the direction is the safe one: an over-refusal hands the
  // event to the clock, which is where it was before this rule.
  if (Buffer.byteLength(quote, "utf8") >= PIPELINE_QUOTE_MAX_BYTES - 3) return null;
  const seen = new Set<number>();
  GATE_PR_RE.lastIndex = 0;
  for (let m = GATE_PR_RE.exec(quote); m; m = GATE_PR_RE.exec(quote)) {
    if (ORDINAL_BEFORE_RE.test(quote.slice(0, m.index))) continue;
    seen.add(Number(m[1]));
    if (seen.size > 1) return null;
  }
  const only = [...seen][0];
  return only === undefined ? null : only;
}

/**
 * Build the ledger.
 *
 * The gate association runs per SESSION and is GLOBAL NEAREST-FIRST within it:
 * every (merge, gate) pair inside the window is scored, the pairs are walked in
 * ascending cost, and a pair is taken when its gate is still unconsumed and its
 * merge has no gate of that kind yet. Walking merge-by-merge instead lets the
 * session's FIRST merge claim a gate that belongs to its second — the shape that
 * a session merging two repos 53 s apart actually produces.
 *
 * `ci-paused` is deliberately NOT associated. "The repo's CI is paused" is a
 * fact about the session, stated once and true for every merge in it, and
 * associating it would hand it to whichever merge happened to be nearest and
 * report the others as running under CI.
 */
export function buildPipelineLedger(input: LedgerInput): PipelineLedger {
  const {
    merges: mergeEvents,
    gates,
    reviewTyped,
    reviews,
    confirms,
    campaignSessions,
    repoAliases,
    sessionTitles,
    sinceIso,
  } = input;

  // The canonical repo key: a `/.claude/worktrees/<id>` copy folded onto the
  // checkout it belongs to (the same rule project attribution uses), then the
  // configured aliases. Applied before ANY keying, `merge_confirm`'s included.
  const canon = (repo: string) => {
    const base = stripWorktree(repo);
    return repoAliases?.get(base) ?? base;
  };
  const anchored = (repo: string) => repoAnchored(repo, repoAliases);
  const confirmByKey = new Map<string, LedgerConfirm>();
  for (const c of confirms) confirmByKey.set(`${canon(c.project)}\x1f${c.prNumber}`, c);

  const sessions = new Map<
    string,
    { merges: LedgerEvent[]; gates: LedgerEvent[]; typed: LedgerEvent[] }
  >();
  const bucket = (sid: string | null) => {
    const key = sid ?? "";
    let b = sessions.get(key);
    if (!b) sessions.set(key, (b = { merges: [], gates: [], typed: [] }));
    return b;
  };
  for (const e of mergeEvents) bucket(e.sessionId).merges.push(e);
  for (const e of gates) bucket(e.sessionId).gates.push(e);
  for (const e of reviewTyped) bucket(e.sessionId).typed.push(e);

  const out: PipelineMerge[] = [];
  /** Split-check compliance, scored per session from the RAW gate list. */
  const splitCompliance = new Map<string, { past2nd: boolean; stated: boolean }>();

  for (const [sessionKey, b] of sessions) {
    if (!b.merges.length) continue;
    const sessionId = sessionKey || null;
    // The session's WHOLE merge history, not the window's slice — see
    // `PipelineMerge.indexInSession`. The store reads merges by session
    // membership for exactly this reason.
    const rows = dedupeMerges(b.merges, canon, anchored);
    if (!rows.length) continue;

    // --- gate association ----------------------------------------------------
    // Per KIND, in TWO passes: the time-window assignment first, then a PR-SCOPED
    // RESCUE over what it left uncovered.
    //
    // PASS 1 — THE CLOCK, unchanged and still first. A merge takes at most one
    // gate of a kind, a gate is taken by at most one merge, and the assignment
    // maximizes coverage before it minimizes distance. See `assignExact`.
    //
    // PASS 2 — THE NAME, for a merge the clock could not cover. A gate line that
    // names one PR (`**Review floor:** review skipped — #438 is config-only …`)
    // is a gate for THAT merge however far from it the session stated it, and
    // where the window reaches nothing there is no competing reading. muninn #438
    // (session 7f6f07b1, 2026-08-14) stated its exemption at 13:54:27 and merged
    // at 14:55:22 — 3,655 s against a 1,200 s window — and was reported SILENTLY
    // UNREVIEWED for the gap. That is the R7-3b finding, and it is the one
    // direction this ledger must not be wrong in.
    //
    // THE ORDER IS THE WHOLE DESIGN, and it was the other way round first. Name
    // BEFORE clock reads better — the name is a fact, the clock a heuristic — and
    // it is wrong, because a session's later correction is routinely the one that
    // does NOT repeat the number. Measured over the audit window, scoping-first
    // moved 5 real rows onto statements their own session had superseded: huginn
    // #106's floor evidence became "**Review floor: NOT met.** PR #106 has had no
    // real review" where the session said "**Review floor: NOW MET**" 492 s later
    // and, saying it second, said it without the `#106`. Same for meadow
    // #157 (twice), huginn #120 and claude-usage #153. The counts never moved —
    // the quote is what moved, and the quote IS this ledger's evidence surface.
    //
    // Rescue-only is also STRICTLY ADDITIVE, which is worth more here than
    // elegance: pass 2 can only fill a hole pass 1 left, so it cannot move an
    // association, cannot strand a gate that was some other merge's only
    // candidate, and cannot make any number worse than it was before this rule
    // existed. Measured by diffing every (merge, kind) ASSOCIATION against
    // `main`: 7 gained, 0 moved, 0 lost over the audit window, 8/0/0 over the
    // whole corpus. The claim is about associations — a rescued `gate-campaign`
    // would also flip its merge's `mode` to campaign and feed `campaignLanded`
    // and `closingCovers` — but every such movement is in the widening direction
    // and 0 rows take it today. What it deliberately does NOT fix is a gate the clock hands to a
    // merge it does not name (muninn #456's triviality names #455) — that
    // predates this rule, and buying it costs the five rows above.
    //
    // NEITHER PASS MINTS ANYTHING. Both route events the extractor already wrote,
    // so the v7 quotation and self-certification guards (`PHRASE_TAIL`,
    // `quoteOpenBefore`, the `GATE_LABEL` allowlist) are upstream of this and
    // unchanged: a session that PASTES the rule text produces no gate event for
    // either pass to place. What pass 2 could do wrong is fill a hole from the
    // wrong statement, which is why it demands a SOLE named PR (`soleNamedPr`,
    // which also refuses a truncated quote and an ordinal `#N`) and a SOLE merge
    // of that number in the session.
    const assigned = rows.map(() => ({}) as Partial<Record<AssociableGateKind, AssociatedGate>>);
    for (const kind of ASSOCIABLE_GATE_KINDS) {
      const events = b.gates.filter((g) => g.kind === kind);
      if (!events.length) continue;
      const takenEvent = new Set<number>();
      const place = (m: number, gi: number, deltaSec: number) => {
        const gate = events[gi]!;
        takenEvent.add(gi);
        assigned[m]![kind] = {
          kind,
          quote: gate.quote,
          deltaSec: Math.round(deltaSec),
          // Unchanged: `gate-campaign` carries the campaign INDEX from "PR 3/6"
          // in its `prNumber` column, which is not a PR number and is not what
          // `soleNamedPr` reads — that reads the `#N` in the line's TEXT.
          campaignIndex: kind === "gate-campaign" ? gate.prNumber : null,
        };
      };
      const picks = assignExact(
        rows.length,
        events.length,
        candidatesFor(rows, events, PIPELINE_ASSOC_WINDOW_SEC, PIPELINE_AFTER_PENALTY),
      );
      for (const [m, c] of picks) place(m, c.event, c.deltaSec);
      // ...and the rescue, over unconsumed events and uncovered merges only.
      // NEAREST-FIRST among the candidates for one merge, by the same weighting
      // pass 1 uses, so a session that names the same PR twice is read as having
      // superseded itself rather than as having spoken in array order.
      const scoped = new Map<number, { gi: number; delta: number; cost: number }>();
      for (let gi = 0; gi < events.length; gi++) {
        if (takenEvent.has(gi)) continue;
        const named = soleNamedPr(events[gi]!.quote);
        if (named === null) continue;
        const hits = rows.flatMap((r, i) => (r.prNumber === named ? [i] : []));
        if (hits.length !== 1) continue;
        const m = hits[0]!;
        if (assigned[m]![kind]) continue;
        const delta = (msOf(events[gi]!.timestamp) - msOf(rows[m]!.ev.timestamp)) / 1000;
        // An unparseable timestamp on either end is reported as a 0 distance
        // rather than as `NaN s` — the association was made on the NAME, and the
        // clock is a detail of the row, not its reason — but it sorts LAST among
        // candidates, since a row with no clock cannot be shown to be nearer.
        const timed = Number.isFinite(delta);
        const cost = timed
          ? delta > 0
            ? delta * PIPELINE_AFTER_PENALTY
            : -delta
          : Number.MAX_SAFE_INTEGER;
        const best = scoped.get(m);
        // Deterministic on a tie, in the order `candidatesFor` sorts by, so a
        // replayed scan cannot pick differently from the first one.
        if (
          !best ||
          cost < best.cost ||
          (cost === best.cost &&
            (events[gi]!.timestamp.localeCompare(events[best.gi]!.timestamp) ||
              events[gi]!.uuid.localeCompare(events[best.gi]!.uuid) ||
              events[gi]!.seq - events[best.gi]!.seq) < 0)
        ) {
          scoped.set(m, { gi, delta: timed ? delta : 0, cost });
        }
      }
      // One event may be the cheapest candidate for only one merge (its sole
      // named PR identifies one row), so no event can be placed twice here.
      for (const [m, pick] of [...scoped].sort((a, b) => a[0] - b[0])) place(m, pick.gi, pick.delta);
    }

    // --- typed-review association --------------------------------------------
    // Same machinery, its own window, and BEFORE the merge only. A session fact
    // here — "someone typed /code-review at some point today" — would clear the
    // alarm on every merge of the session, which is the silence the floor exists
    // to catch.
    const typedFor = assignExact(
      rows.length,
      b.typed.length,
      candidatesFor(rows, b.typed, PIPELINE_REVIEW_TYPED_WINDOW_SEC, PIPELINE_AFTER_PENALTY, true),
    );

    // Session-level facts: see the note on `buildPipelineLedger` for ci-paused.
    const ciPaused = b.gates.some((g) => g.kind === "ci-paused");
    // ...and the two the PR-per-session closing gate is read from, both over the
    // session's WHOLE merge history — see `PipelineMerge.gatedBy`.
    const closingStated = b.gates.some((g) => g.kind === "gate-closing");
    const soleMergeOfSession = rows.length === 1;
    const isCampaignSession = sessionId !== null && campaignSessions.has(sessionId);
    // MODE. The campaign MARKER is primary per merge; the skill span is only the
    // fallback for a session that stated no campaign line at all. A session that
    // ran a campaign and then merged something ad-hoc would otherwise have every
    // one of its merges stamped `campaign` by the span.
    const hasCampaignMarker = b.gates.some((g) => g.kind === "gate-campaign");

    // --- review association --------------------------------------------------
    // By PR NUMBER first — the launch prompt names one in 147 of 152 real briefs
    // — and only then by nearest merge, which is what an UNNUMBERED brief or an
    // orphan verdict has to fall back to. A review that names a PR this session
    // never merged falls back to NOTHING: attaching it to the nearest merge is
    // how a review of #51 came to clear the alarm on #52.
    const sessionReviews = reviews.filter((r) => (r.sessionId ?? "") === sessionKey);
    const reviewByRow = new Map<number, LedgerReview[]>();
    const windowMs = PIPELINE_ASSOC_WINDOW_SEC * 1000;
    for (const r of sessionReviews) {
      const at = msOf(r.timestamp);
      let target: number | undefined;
      if (r.prNumber !== null) {
        // Two repos, one PR number, one session: the nearest in time. `repo` is
        // the discriminator one would want, and `review-launch` rows do not
        // carry one — the launch names a PR, not a checkout. A review that names
        // a PR this session did NOT merge attaches to nothing.
        const byPr = rows.flatMap((row, i) => (row.prNumber === r.prNumber ? [i] : []));
        if (byPr.length && !Number.isNaN(at)) {
          target = byPr.reduce((best, i) =>
            Math.abs(msOf(rows[i]!.ev.timestamp) - at) <
            Math.abs(msOf(rows[best]!.ev.timestamp) - at)
              ? i
              : best,
          );
        } else {
          target = byPr[0];
        }
      } else if (!Number.isNaN(at)) {
        // The UNNUMBERED fallback, bounded by ORDER rather than by a window. A
        // review reviews what comes after it, so it attaches to the first merge
        // at or after it — which is a real bound (no merge can hold a review
        // stated after a later merge) and does not cut off the legitimate long
        // waits: a real fan-out runs 10 to 337 minutes before its merge, so a
        // ±20-minute window would have dropped most of them. The only reach
        // BACKWARDS is a review with no merge after it at all, which is
        // window-bounded because there is nothing else to bound it.
        const after = rows.findIndex((row) => msOf(row.ev.timestamp) >= at);
        if (after >= 0) target = after;
        else {
          const last = rows.length - 1;
          if (Math.abs(msOf(rows[last]!.ev.timestamp) - at) <= windowMs) target = last;
        }
      }
      if (target === undefined) continue;
      const list = reviewByRow.get(target);
      if (list) list.push(r);
      else reviewByRow.set(target, [r]);
    }

    // Split-check compliance, from the RAW session gate list rather than from
    // the associations. A compliant three-merge session whose single split-check
    // line was consumed by its first merge scored a violation for the other two.
    if (sessionId) {
      const second = rows[1];
      const secondMs = second ? msOf(second.ev.timestamp) : NaN;
      splitCompliance.set(sessionId, {
        past2nd: !!second,
        stated:
          !!second &&
          b.gates.some(
            (g) =>
              g.kind === "gate-split-check" &&
              bothTimed(msOf(g.timestamp), secondMs) &&
              // "at or after the 2nd merge", with the association window's own
              // tolerance: the mandated order is state-then-merge, so the line
              // that covers the 2nd PR is routinely seconds BEFORE it.
              msOf(g.timestamp) >= secondMs - windowMs,
          ),
      });
    }

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const e = row.ev;
      const confirm = confirmOf(row, confirmByKey);
      const state: MergeState =
        row.via === "merge-cmd"
          ? row.mergeOk || confirm
            ? "merged"
            : "merge-unconfirmed"
          : confirm
            ? "merged"
            : "composed-unconfirmed";

      const gatesFor = assigned[i]!;
      const campaignGate = gatesFor["gate-campaign"];
      const rs = reviewByRow.get(i) ?? [];
      const typedPick = typedFor.get(i);
      const review: ReviewState = {
        verdicts: rs.filter((r) => r.hasVerdict).length,
        launchedNoVerdict: rs.filter((r) => !r.hasVerdict).length,
        findings: rs.reduce((n, r) => n + (r.hasVerdict ? (r.findingsCount ?? 0) : 0), 0),
        empirical: rs.some((r) => r.hasVerdict && r.empirical),
        typed: !!typedPick,
        typedDeltaSec: typedPick ? Math.round(typedPick.deltaSec) : null,
      };
      const reviewed = review.verdicts > 0 || review.typed;
      // A merge that never landed cannot be an unreviewed MERGE. The composed-
      // unconfirmed rows are still reported — as their own state — but they do
      // not inflate the alarm with PRs that may have been abandoned on purpose.
      // `merge-unconfirmed` is the same class for the same reason: the command
      // ran and its result was lost across a scan increment, so the ledger does
      // not know that anything landed.
      const landed = state === "merged";
      const exempt = gatesFor["triviality"] !== undefined;
      const unreviewed = landed && !reviewed && !exempt;
      // The review floor being STATED is what makes an unreviewed merge a
      // deliberate one rather than a silent one. The MANDATED COMPRESSED
      // campaign line counts: it states the mechanism inside itself, and keying
      // only on the long form scores every compliant campaign merge a violation.
      // A launch that produced no verdict never counts: its presence must not
      // suppress the alarm.
      // MODE, hoisted: both the closing-gate floor form and the gated verdict are
      // rules about CAMPAIGN sessions, so it has to be read before either.
      const mode: "campaign" | "ad-hoc" =
        (hasCampaignMarker ? !!campaignGate : isCampaignSession) ? "campaign" : "ad-hoc";
      // The PR-per-session combined line — see `PipelineMerge.floorStatedBy`.
      const closingCovers = soleMergeOfSession && mode === "campaign" && closingStated;
      const floorStatedBy = exempt
        ? "skip"
        : gatesFor["gate-review-floor"]
          ? "floor"
          : campaignGate
            ? "campaign"
            : closingCovers
              ? "closing"
              : null;
      // THE GATED VERDICT (R7-4). Three shapes, tried in the order they are
      // documented on `PipelineMerge.gatedBy`; `null` means no gate was stated
      // for this merge in any of them.
      const perMergeGate =
        !!campaignGate || !!gatesFor["gate-review-floor"] || !!gatesFor["gate-split-check"];
      const gatedBy: PipelineMerge["gatedBy"] = perMergeGate
        ? "gate"
        : closingCovers
          ? "closing-single"
          : exempt
            ? "triviality"
            : null;
      out.push({
        repo: row.repo,
        prNumber: row.prNumber,
        sessionId,
        sessionTitle: (sessionId && sessionTitles?.get(sessionId)) || null,
        host: e.host,
        project: e.project,
        timestamp: e.timestamp,
        via: row.via,
        state,
        confirm,
        mode,
        campaignIndex: campaignGate?.campaignIndex ?? null,
        gates: gatesFor,
        floorStatedBy,
        gated: gatedBy !== null,
        gatedBy,
        ciPaused,
        review,
        reviewed,
        unreviewed,
        silentUnreviewed: unreviewed && floorStatedBy === null,
        indexInSession: i + 1,
      });
    }
  }

  out.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  const reported = sinceIso ? out.filter((m) => m.timestamp >= sinceIso) : out;
  return {
    merges: reported,
    campaigns: campaignCards(reported, gates, sessionTitles),
    compliance: complianceOf(reported, splitCompliance),
    windowSec: PIPELINE_ASSOC_WINDOW_SEC,
    afterPenalty: PIPELINE_AFTER_PENALTY,
    markersVersion: input.markersVersion ?? null,
  };
}

/**
 * The git confirmation for one merge, or null.
 *
 * The PR NUMBER alone is not enough, and the corpus says so twice: a mimir wiki
 * commit titled "muninn: source-drafter attempt ledger … (#416)" confirmed
 * mimir#416, and a 2026-03 commit confirmed a muninn#3 that a 2026-07 session
 * had never merged. `(#N)` is minted per repo and reused forever, so the SUBJECT
 * is the identity and the number is only the index.
 *
 * The subject is compared when the merge has one — always for a composition
 * (whose quote IS the composed subject line, and which is the only row a
 * confirmation can promote to "merged"), and for a merge command whenever its
 * `--subject` survived into the quote. A command whose subject was a shell
 * substitution has nothing to compare, and falls back to the number: its own
 * `merge-ok` is the evidence that it landed, and a confirmation can only move it
 * from `merge-unconfirmed`, which is already excluded from the alarm.
 */
function confirmOf(row: MergeRow, confirmByKey: Map<string, LedgerConfirm>): LedgerConfirm | null {
  if (row.prNumber === null) return null;
  const confirm = confirmByKey.get(`${row.repo}\x1f${row.prNumber}`);
  if (!confirm) return null;
  if (row.subject && normalizeSubject(confirm.subject) !== normalizeSubject(row.subject)) {
    return null;
  }
  return confirm;
}

/** One card per campaign session, newest first. */
function campaignCards(
  merges: PipelineMerge[],
  gates: LedgerEvent[],
  sessionTitles?: Map<string, string>,
): CampaignCard[] {
  const bySession = new Map<string, PipelineMerge[]>();
  for (const m of merges) {
    if (m.mode !== "campaign" || !m.sessionId) continue;
    const list = bySession.get(m.sessionId);
    if (list) list.push(m);
    else bySession.set(m.sessionId, [m]);
  }
  const closingBySession = new Set(
    gates.filter((g) => g.kind === "gate-closing").map((g) => g.sessionId ?? ""),
  );
  // The campaign's stated SIZE ("PR 3/6" -> 6) is only in the gate line's text;
  // the extractor stores the index in its own column and leaves the total in the
  // quote, so this is the one place it is re-read, and only from a gate quote.
  // `PR 3 of 6` is accepted alongside `PR 3/6`: the mandated form is the slash,
  // but the prose form appears in real lines and used to null the total silently.
  const totalBySession = new Map<string, number>();
  for (const g of gates) {
    if (g.kind !== "gate-campaign") continue;
    const m = CAMPAIGN_TOTAL_RE.exec(g.quote);
    if (m) totalBySession.set(g.sessionId ?? "", Number(m[1]));
  }
  const cards: CampaignCard[] = [];
  for (const [sessionId, rows] of bySession) {
    const sorted = [...rows].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    cards.push({
      sessionId,
      sessionTitle: sessionTitles?.get(sessionId) ?? null,
      project: sorted[0]!.project,
      startedAt: sorted[0]!.timestamp,
      endedAt: sorted.at(-1)!.timestamp,
      merges: sorted.length,
      campaignIndex: sorted.reduce<number | null>(
        (max, m) =>
          m.campaignIndex !== null && (max === null || m.campaignIndex > max)
            ? m.campaignIndex
            : max,
        null,
      ),
      campaignTotal: totalBySession.get(sessionId) ?? null,
      // THE SHARED PREDICATE, not a copy of it: this card and the window's
      // compliance tile answer the same question and drifted apart on `closing`
      // — see `reviewFloorStated`.
      reviewFloorStated: sorted.filter(reviewFloorStated).length,
      splitCheckStated: sorted.filter((m) => m.gates["gate-split-check"]).length,
      reviewed: sorted.filter((m) => m.reviewed).length,
      silentUnreviewed: sorted.filter((m) => m.silentUnreviewed).length,
      findings: sorted.reduce((n, m) => n + m.review.findings, 0),
      closingGate: closingBySession.has(sessionId),
      // Wholly before the boundary — its LAST merge is still earlier than the
      // day the phrase was standardized. A campaign straddling the boundary is
      // scored normally: it had the rule for part of its run and the honest
      // reading of a missing line is then "not stated".
      preStandardPhrase: sorted.at(-1)!.timestamp < PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED,
      ciPaused: sorted.some((m) => m.ciPaused),
    });
  }
  return cards.sort((a, b) => b.endedAt.localeCompare(a.endedAt));
}

/**
 * The compliance counts.
 *
 * The split-check number is the only one that is not a per-merge sum: the rule
 * is "state it when the session lands its 2nd PR", so the denominator is
 * SESSIONS that reached a 2nd merge and the numerator is those that stated a
 * split check at or after it. Counting per merge would score a compliant
 * three-merge session at 2/3 forever.
 */
function complianceOf(
  merges: PipelineMerge[],
  splitCompliance: Map<string, { past2nd: boolean; stated: boolean }>,
): PipelineCompliance {
  // Only sessions that put a merge in the REPORTED window are scored; the map
  // itself is built from each session's whole history, so a session that reached
  // its 2nd PR before the window still counts as having reached it.
  const reportedSessions = new Set(merges.map((m) => m.sessionId).filter((s): s is string => !!s));
  let sessionsPast2ndPR = 0;
  let sessionsWithSplitCheck = 0;
  for (const sid of reportedSessions) {
    const s = splitCompliance.get(sid);
    if (!s?.past2nd) continue;
    sessionsPast2ndPR++;
    if (s.stated) sessionsWithSplitCheck++;
  }
  // The review numbers are counted over merges that LANDED, numerator and
  // denominator alike. A floor stated for a composition that was never confirmed
  // is not a compliance fact about a merge, and counting it produced a review
  // floor "stated on 2 of 1 landed merges" — 200%.
  const landedRows = merges.filter((m) => m.state === "merged");
  return {
    merges: merges.length,
    landed: landedRows.length,
    merged: landedRows.length,
    mergeUnconfirmed: merges.filter((m) => m.state === "merge-unconfirmed").length,
    composedUnconfirmed: merges.filter((m) => m.state === "composed-unconfirmed").length,
    // The floor STATED, in each of the forms that states a mechanism rather than
    // an exemption — `closing` among them since R7-4, for the reason on
    // `PipelineMerge.floorStatedBy`. `skip` is counted separately below because
    // it is the floor's exemption, not the floor being met. THE SAME PREDICATE
    // the campaign cards count with; see `reviewFloorStated`.
    reviewFloorStated: landedRows.filter(reviewFloorStated).length,
    reviewFloorSkipped: landedRows.filter((m) => m.floorStatedBy === "skip").length,
    splitCheckStated: merges.filter((m) => m.gates["gate-split-check"]).length,
    reviewed: landedRows.filter((m) => m.reviewed).length,
    unreviewed: merges.filter((m) => m.unreviewed).length,
    silentUnreviewed: merges.filter((m) => m.silentUnreviewed).length,
    sessionsPast2ndPR,
    sessionsWithSplitCheck,
    // Over LANDED merges, like every other review-side number here: a
    // composition nobody confirmed is not a campaign merge that skipped its gate
    // line, it is a merge the ledger cannot say happened.
    campaignLanded: landedRows.filter((m) => m.mode === "campaign").length,
    campaignGateStated: landedRows.filter(
      (m) => m.mode === "campaign" && !!m.gates["gate-campaign"],
    ).length,
    gatedMerges: landedRows.filter((m) => m.gated).length,
  };
}

// --- The round-N report starter --------------------------------------------

/**
 * The ledger as markdown: a merges table, one card per campaign, and the three
 * compliance counts.
 *
 * This is the artifact five pipeline audits in a row produced by hand, each at
 * the cost of a multi-agent transcript-archaeology run. It is deliberately a
 * STARTER and not a verdict: every row carries the quote and the delta that put
 * it there, so the reader can disagree with an association without re-deriving
 * the whole thing.
 *
 * PURE — takes the ledger and an optional refresh report, returns a string. No
 * clock (the caller passes `generatedAt`), no store, no git.
 */
export function renderPipelineMarkdown(
  ledger: PipelineLedger,
  opts: {
    generatedAt: string;
    sinceIso: string;
    /**
     * The config this report was built with, or null for none. Echoed in the
     * header because every number below depends on it — the repo ALIASES come
     * from `repoPaths` and the database from `db` — and a report that does not
     * say which config it used is a report two machines cannot compare.
     */
    configPath?: string | null;
    /** The database it read, for the same reason. */
    dbPath?: string;
    /** The `merge_confirm` refresh that ran before this, if one did. */
    refresh?: { ranAt: string; caveat: string; lines: string[] } | null;
  },
): string {
  const c = ledger.compliance;
  // FLOORED, like the page's tiles (`coverageBig`): rounding prints "100%" at
  // 199/200, and the one thing an audit share must not do is report a population
  // clean while a member of it is not. Every row here carries its own count
  // beside the share, so flooring can only ever understate a number the reader
  // can already check.
  //
  // FOR THE STATE ROWS ONLY — how many of the window's merges landed, and how
  // they split. Those are not coverage over a gate kind, so no precision bar
  // applies to them: the denominator is the ledger's own account of what it saw.
  // Every GATE row below divides through `coverageBig`/`coverageCount` instead,
  // with the same arguments the tile passes.
  const pct = (n: number, d: number) => (d ? `${Math.floor((n / d) * 100)}%` : "n/a");
  // THE TILES' OWN GATE, on the report's window — the same call `renderTiles` in
  // `pipelineview.ts` makes, because the CLI report is the artifact an audit round
  // is written from and a percentage the page refuses is one an auditor would
  // quote without knowing the page disagreed.
  const met = PIPELINE_PRECISION_BAR_MET;
  const win = coverageWindowGates(opts.sinceIso);
  const out: string[] = [];
  out.push(`# Shipping-pipeline ledger — since ${opts.sinceIso}`);
  out.push("");
  // WHAT THIS REPORT WAS BUILT FROM, before anything it says: the config decides
  // the database and the repo aliases, and the same command run in two
  // directories used to produce two different reports without either saying so.
  if (opts.dbPath || opts.configPath !== undefined) {
    out.push(
      `Source: ${opts.dbPath ? `\`${opts.dbPath}\`` : "(database unstated)"}, ` +
        `config ${opts.configPath ? `\`${opts.configPath}\`` : "**none** (no repo aliases)"}.`,
    );
    out.push("");
  }
  const stale = markersVersionCaveat(ledger.markersVersion);
  if (stale) {
    out.push(`> **Marker versions:** ${stale}`);
    out.push("");
  }
  out.push(
    `Generated ${opts.generatedAt}. Gate association: ±${ledger.windowSec}s of the ` +
      `merge, with a gate stated AFTER the merge counting ${ledger.afterPenalty}× ` +
      `its distance (so ${Math.round(ledger.windowSec / ledger.afterPenalty)}s ` +
      `after, ${ledger.windowSec}s before) — and then a gate line naming exactly ` +
      `one \`#N\` rescues that merge, at any distance inside the session, if the ` +
      `window reached nothing. Every number below is derived from ` +
      `marker events, never from prose read at report time.`,
  );
  out.push("");

  out.push("## Compliance");
  out.push("");
  out.push("| Measure | Count | Of | Share |");
  out.push("|---|---:|---:|---:|");
  /**
   * One compliance row: measure, count, the population it is counted over, and
   * its Share cell. `share` is passed for every GATE row, from the same helper
   * and with the same arguments the matching tile passes; the default is for the
   * state rows, which no precision bar applies to.
   */
  const row = (label: string, n: number | string, of: number, ofLabel = "", share?: string) =>
    out.push(`| ${label} | ${n} | ${of}${ofLabel} | ${share ?? pct(Number(n) || 0, of)} |`);
  out.push(`| Merges in window | ${c.merges} | | |`);
  row("...landed (merge-ok or git-confirmed)", c.landed, c.merges);
  row("...merged, result unconfirmed", c.mergeUnconfirmed, c.merges);
  row("...composed, unconfirmed", c.composedUnconfirmed, c.merges);
  // The review rows are counted over LANDED merges, numerator and denominator
  // alike — see `PipelineCompliance.landed`.
  // The label names all THREE forms the numerator counts. It said "long form or
  // campaign line" while `complianceOf` had begun adding the closing form, and
  // this report is the artifact the audit rounds are written from: a numerator
  // whose label omits one of its shapes is a number an auditor cannot check.
  // The floor's own kind bears the precision measurement, so this share MAY be a
  // percentage — but only inside the window its phrase was standardized in, the
  // same `win.rules` term the split-check row below takes. Without it `--since
  // 2026-06-07` printed "18%" over 746 landed merges most of which predate the
  // rule, beside a split-check row that degraded to a count on the same window.
  // (The numerator does fold a `closing` minority whose kind is unmeasured; left
  // as it stands rather than widened here — the page has no floor tile for it to
  // disagree with, and this row's series runs back through five audit rounds.)
  row(
    "Review floor stated (long form, campaign line, or single-PR closing gate)",
    c.reviewFloorStated,
    c.landed,
    " landed",
    coverageBig(c.reviewFloorStated, c.landed, met && win.rules, "gate-review-floor"),
  );
  row(
    "...or exempted (stated triviality)",
    c.reviewFloorSkipped,
    c.landed,
    " landed",
    coverageBig(c.reviewFloorSkipped, c.landed, met && win.rules, "triviality"),
  );
  row(
    "Split check stated by the 2nd PR",
    c.sessionsWithSplitCheck,
    c.sessionsPast2ndPR,
    " sessions",
    coverageBig(c.sessionsWithSplitCheck, c.sessionsPast2ndPR, met && win.rules, "gate-split-check"),
  );
  // Campaign-mode merges only — the compressed line is a rule about them, and an
  // ad-hoc merge with no campaign line is compliant. A COUNT whatever the window:
  // `gate-campaign` has no measured precision population, so the tile refuses this
  // division. Measured 2026-09-05 on the default 14-day window, this row printed
  // "9%" beside a tile reading "3/33" — the tile's denominator is `campaignLanded`,
  // never `landed`.
  //
  // `win.campaignPhrase` is therefore INERT here (`coverageBig` returns the count
  // for every value of its third argument once `isPrecisionBearing(kind)` is
  // false) and rides along only for symmetry with the tile, which must already
  // have it in place on the day that kind is measured.
  row(
    "Campaign gate line stated (campaign merges)",
    c.campaignGateStated,
    c.campaignLanded,
    " campaign",
    coverageBig(
      c.campaignGateStated,
      c.campaignLanded,
      met && win.campaignPhrase,
      "gate-campaign",
    ),
  );
  // ...and the R7-4 verdict BESIDE the two per-merge counters above, never
  // instead of them: those are the series rounds 5..7 are compared on. See
  // `PipelineMerge.gated` for the three shapes this folds, and `coverageCount`
  // for why folding them makes it a count on every surface.
  row(
    "Gated (per-merge line, single-PR campaign closing gate, or triviality)",
    c.gatedMerges,
    c.landed,
    " landed",
    coverageCount(c.gatedMerges, c.landed),
  );
  row("Reviewed (a verdict landed, or /code-review typed)", c.reviewed, c.landed, " landed");
  row("Unreviewed (no verdict, no stated triviality)", c.unreviewed, c.landed, " landed");
  // THE ALARM, never a percentage under any flag, for the reason it is never one
  // on the page: one silently unreviewed merge is a finding and "3%" is not. The
  // shape differs — the tile has one number slot and prints the bare integer,
  // this table has a Share column and prints `n/of` in it — but neither surface
  // can divide it, which is the agreement that matters.
  out.push(
    `| **Silently unreviewed** (unreviewed AND no review floor stated) | ` +
      `**${c.silentUnreviewed}** | ${c.landed} landed | ` +
      `${coverageCount(c.silentUnreviewed, c.landed)} |`,
  );
  out.push("");
  // The tiles print `· no data before <date>` under a number the WINDOW degraded;
  // the report printed the bare count with no reason, which is the same number
  // without the sentence that makes it readable.
  //
  // `win.rules` ALONE gates this line, and the campaign-phrase boundary is
  // deliberately not a second branch: the three rows this names are the only ones
  // on the table a WINDOW can degrade. The campaign-gate row is a count on every
  // window — `gate-campaign` is not in `PRECISION_BEARING_GATE_KINDS`, so
  // `coverageBig` refuses the division whatever `win.campaignPhrase` says — and
  // naming it here promised a later window would turn it into a share, which is a
  // promise this code cannot keep and the sentence's own last clause denied.
  if (!win.rules) {
    out.push(
      `**No data, not 0%**: this window reaches back past ` +
        `${PIPELINE_RULES_STANDARDIZED_DATE}, the day those gate phrases were ` +
        `standardized — a count rather than a share on the review-floor row, the ` +
        `stated-triviality row and the split-check row. That is the caveat the page ` +
        `prints under the same tiles. Rows counted for the other reason (an unmeasured ` +
        `gate KIND) are counts on every window.`,
    );
    out.push("");
  }
  out.push(
    "A reviewer LAUNCH with no verdict (crashed, 529'd, still running) counts as " +
      "NOT reviewed — its presence must never suppress the alarm. The review rows " +
      "are counted over merges the ledger knows LANDED: a composition that was " +
      "never confirmed cannot be a reviewed-or-not merge.",
  );
  out.push("");

  out.push("## Merges");
  out.push("");
  out.push("| When | Repo | PR | State | Mode | Gate: floor | Gate: split | Reviews | Session |");
  out.push("|---|---|---:|---|---|---|---|---|---|");
  for (const m of ledger.merges) {
    const gate = (k: AssociableGateKind) => {
      const g = m.gates[k];
      return g ? `${GATE_MARKS.present} (${signed(g.deltaSec)})` : GATE_MARKS.absent;
    };
    // Both facts, never one standing in for the other: a stated triviality and a
    // stated floor are different statements and a merge can carry both.
    const floor = [
      m.floorStatedBy === "campaign" ? "campaign" : gate("gate-review-floor"),
      m.gates["triviality"] ? GATE_MARKS.exempt : "",
    ]
      .filter(Boolean)
      .join(" + ");
    const reviews =
      m.review.verdicts || m.review.launchedNoVerdict || !m.review.typed
        ? `${m.review.verdicts} verdict${m.review.verdicts === 1 ? "" : "s"}` +
          (m.review.launchedNoVerdict ? `, ${m.review.launchedNoVerdict} no verdict` : "") +
          (m.review.verdicts && m.review.empirical ? ", empirical" : "") +
          (m.review.typed ? ", /code-review typed" : "")
        : `/code-review typed (${m.review.typedDeltaSec}s)`;
    out.push(
      `| ${m.timestamp.slice(0, 16).replace("T", " ")} | ${short(m.repo)} | ` +
        `${m.prNumber === null ? "—" : `#${m.prNumber}`} | ${m.state}` +
        `${m.silentUnreviewed ? " ⚠︎" : ""} | ${m.mode}` +
        `${m.campaignIndex === null ? "" : ` ${m.campaignIndex}`} | ${floor} | ` +
        `${gate("gate-split-check")} | ${reviews} | ` +
        `${m.sessionId ? m.sessionId.slice(0, 8) : "—"} #${m.indexInSession}` +
        `${m.ciPaused ? " · CI paused" : ""} |`,
    );
  }
  out.push("");

  if (ledger.campaigns.length) {
    out.push("## Campaigns");
    out.push("");
    for (const card of ledger.campaigns) {
      const size =
        card.campaignIndex === null
          ? ""
          : ` · stated PR ${card.campaignIndex}${card.campaignTotal ? `/${card.campaignTotal}` : ""}`;
      out.push(
        `### ${card.sessionTitle ?? short(card.project)} — ${card.sessionId.slice(0, 8)}${size}`,
      );
      out.push("");
      out.push(
        `- ${card.merges} merge${card.merges === 1 ? "" : "s"}, ` +
          `${card.startedAt.slice(0, 16).replace("T", " ")} → ${card.endedAt.slice(11, 16)}` +
          (card.ciPaused ? " · CI paused, review is the only gate" : ""),
      );
      // The floor line carries the SAME caveat as the two below it, and it has
      // to: inside a campaign the compressed line IS the floor statement, so on
      // a pre-phrase card "review floor stated 0/3" and "campaign gate line: no
      // data" are the same absence stated twice — once as no-data and once as a
      // zero. The long-form floor still counts, which is why the number is
      // printed rather than suppressed.
      const noPhrase = card.preStandardPhrase
        ? ` (campaign-line channel: no data before ` +
          `${PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED_DATE}; long-form floors still counted)`
        : "";
      out.push(
        `- review floor stated ${card.reviewFloorStated}/${card.merges}${noPhrase}, ` +
          `split check ${card.splitCheckStated}/${card.merges}, ` +
          `reviewed ${card.reviewed}/${card.merges}` +
          (card.silentUnreviewed ? `, **${card.silentUnreviewed} silently unreviewed**` : ""),
      );
      out.push(`- findings across the reviews: ${card.findings}`);
      // NO DATA, not a violation, for a campaign that ran before the compressed
      // line existed — see `PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED`.
      out.push(
        `- campaign gate line: ` +
          (card.preStandardPhrase
            ? `no data before ${PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED_DATE} (phrase standardized)`
            : card.campaignIndex !== null
              ? "stated"
              : "**not stated**"),
      );
      out.push(
        `- closing gate: ` +
          (card.preStandardPhrase
            ? `no data before ${PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED_DATE} (phrase standardized)`
            : card.closingGate
              ? "stated"
              : "**not stated**"),
      );
      out.push("");
    }
  }

  if (opts.refresh) {
    out.push("## merge_confirm refresh");
    out.push("");
    out.push(`Ran ${opts.refresh.ranAt}.`);
    out.push("");
    for (const line of opts.refresh.lines) out.push(`- ${line}`);
    out.push("");
    out.push(`> ${opts.refresh.caveat}`);
    out.push("");
  }

  out.push("## Quotes");
  out.push("");
  out.push("The line that put each gate on the row above, in merge order.");
  out.push("");
  for (const m of ledger.merges) {
    const gates = ASSOCIABLE_GATE_KINDS.map((k) => m.gates[k]).filter(
      (g): g is AssociatedGate => !!g,
    );
    if (!gates.length) continue;
    out.push(`- **${short(m.repo)}${m.prNumber === null ? "" : ` #${m.prNumber}`}**`);
    for (const g of gates) {
      out.push(`  - \`${g.kind}\` ${signed(g.deltaSec)}: ${oneLine(g.quote)}`);
    }
  }
  out.push("");
  return out.join("\n");
}

/**
 * The last instant that is still ordered correctly by a plain string compare.
 * Past it, `Date#toISOString` switches to the expanded-year form — see
 * `parsePipelineSince`, which is the only place this is used.
 */
const MAX_SORTABLE_ISO = "9999-12-31T23:59:59.999Z";

/**
 * `--since` / `?since=` as an instant — ONE parser, shared by the CLI and the
 * route.
 *
 * They had drifted into two, and measurably: the CLI accepted `--since
 * 2026-99-99`, silently reported a window starting in 2034 and exited 0, while
 * the route 400'd the same string. A bare `--since` with no value was dropped on
 * the floor and the report covered the default 14 days without saying so.
 *
 * A bare `YYYY-MM-DD` means the start of that LOCAL day, matching every other
 * date the dashboard shows (day buckets are local, to match ccusage). The
 * ROUND-TRIP check is the one `parseSearchBound` already writes for the same
 * reason: `new Date` rolls a bad date over rather than rejecting it, so
 * `2026-02-30` becomes March 2 unless the parse is checked against the input.
 *
 * Throws `RangeError` — a report silently covering the wrong window is worse
 * than an error, because its numbers look exactly as authoritative.
 *
 * WHAT COMES BACK IS ALWAYS STRING-SORTABLE against a stored timestamp, which is
 * a contract and not an accident: every consumer compares it as a STRING —
 * SQLite's `timestamp >= ?` in `pipelineLedgerInput`, `filterPlansSince`'s plan
 * filter, `preStandardization`. ISO 8601's expanded-year form breaks that
 * (`+275760-09-13` starts with a `+`, which sorts below every digit), so the
 * largest instant JavaScript can represent read as older than every row in the
 * database and the narrowest possible window returned the entire corpus at three
 * separate layers. Anything past `MAX_SORTABLE_ISO` therefore comes back AS that
 * ceiling — still after every row, so the window still selects nothing, and now
 * it says so in a form the comparisons can read.
 */
export function parsePipelineSince(raw: string | undefined, nowMs: number): string {
  if (raw === undefined) {
    return new Date(nowMs - PIPELINE_DEFAULT_DAYS * 86_400_000).toISOString();
  }
  const since = raw.trim();
  if (!since) throw new RangeError("since is empty (use YYYY-MM-DD or an ISO instant)");
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(since);
  if (dateOnly) {
    const [, y, m, d] = dateOnly as unknown as [string, string, string, string];
    const at = new Date(Number(y), Number(m) - 1, Number(d), 0, 0, 0, 0);
    if (
      Number.isNaN(at.getTime()) ||
      at.getFullYear() !== Number(y) ||
      at.getMonth() !== Number(m) - 1 ||
      at.getDate() !== Number(d)
    ) {
      throw new RangeError(`since ${since} is not a real date`);
    }
    return at.toISOString();
  }
  const at = Date.parse(since);
  if (!Number.isFinite(at)) {
    throw new RangeError(`since ${since} is not a date (use YYYY-MM-DD or an ISO instant)`);
  }
  const iso = new Date(at).toISOString();
  // The expanded-year ceiling — see the docblock. Only the UPPER end needs it: a
  // negative year renders as `-000900-…`, which sorts below every stored row,
  // and "older than everything" is what an ancient `since` should mean.
  return iso.startsWith("+") ? MAX_SORTABLE_ISO : iso;
}

/**
 * A signed distance in seconds, as the report writes it everywhere: a leading
 * `+` only for a gate stated AFTER the merge. Spelled once, because the three
 * places that wrote it by hand are three places to disagree about the sign.
 */
const signed = (deltaSec: number) => `${deltaSec > 0 ? "+" : ""}${deltaSec}s`;

/** The last path segment of a checkout path; an owner/repo coordinate whole. */
function short(repo: string): string {
  return repo.startsWith("/") ? (repo.split("/").at(-1) ?? repo) : repo;
}

/**
 * A quote flattened onto one line and capped.
 *
 * No pipe escaping: the only caller renders quotes as list items inside a code
 * span, where `\|` is two literal characters rather than an escape. (It used to
 * escape them for a table it is not in, and the backslashes showed.)
 */
function oneLine(s: string): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > 200 ? `${flat.slice(0, 199)}…` : flat;
}
