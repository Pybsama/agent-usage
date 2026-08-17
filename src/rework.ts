/**
 * THE BUILD-VS-REWORK SPLIT: what a plan's dispatched agents were sent to do.
 *
 * The plans page can already say how many review ROUNDS a merge took. Rounds
 * count waves; they do not say what the waves cost, and the question behind the
 * count is *did we spend more getting this past review than we spent building
 * it* — the reading that says the code underneath wants a refactor rather than
 * another fix round.
 *
 * The classifier reads `agent_links.description` — the launching call's own
 * words for the job — because the agent TYPE cannot answer it. `general-purpose`
 * is the single largest slice of dispatched spend (RE-DERIVED 2026-08-17 over
 * the 297 attributed sessions: **$4,043 of $8,299**) and it was the implementer,
 * the reviewer and the scout depending on the month. Only two types are decisive
 * on their own, and those two skip the prose.
 *
 * THE CORPUS, RE-DERIVED 2026-08-17 over 297 attributed sessions and 2,908
 * dispatches — $8,299 dispatched, and every figure below is from that one pass:
 *
 *   review $2,469 (1,191) · build $2,202 (241) · fix $1,844 (280) ·
 *   untyped $1,256 (894) · plan-review $414 (191) · scout $113 (111)
 *
 * HOW GOOD IS IT — hand-checked, because this page already carries one estimate
 * whose caveat is "that has never been checked against a hand count" (the
 * inferred round), and shipping a second unchecked one beside it would make the
 * caveat furniture.
 *
 * SAMPLE, re-run 2026-08-17 after the classifier's fix round: 48 labels — a
 * deterministic every-Nth stride through each class's distinct labels, 8 apiece
 * — read one by one. The full list and every verdict are in the PR.
 *
 *   * THE BUILD/REWORK SIDE — the side a reader reports — was right on **45 of
 *     48**, and the three misses are the SAME three labels the first pass found.
 *     All are one shape: a REVIEW ANGLE whose label never says review. `Angle E:
 *     persistence/migration correctness` files as build (on `migration`); `Angle
 *     A line-by-line scan` and `Simplify: simplification + altitude` file as
 *     scout, which is on neither side — and they file as scout only because both
 *     were dispatched to `Explore`; the same convention on a `general-purpose`
 *     lands in untyped instead. The magnitude, since three sampled dispatches do
 *     not have one: `^(Angle|Simplify)` labels are **51 dispatches / $41.15**
 *     corpus-wide, of which **23 / $32.09** end up untyped. Nothing here can read
 *     the convention.
 *   * REVIEW VERSUS FIX, INSIDE REWORK, IS NOT TRUSTWORTHY, and this is counted
 *     rather than sampled: **162 of the 280 `fix` dispatches carry a review verb
 *     in the same label** (`Fix C1 review findings`, `Audit post-fix plan-review
 *     loops`), so which of the two they are is a coin-flip on wording. BOTH stay
 *     on the rework side, which is why the split survives it; nothing here
 *     divides review by fix, and no caller should start.
 *   * THE UNTYPED RESIDUAL REALLY DOES HOLD BOTH KINDS. Of its eight sampled
 *     labels, `Angle E: state/wrapper correctness` and `Round 4 diff-scoped` are
 *     reviews by convention and `PR 2: envelope-trust docs`, `PR 5: summarizer
 *     markdown structure`, `PR5: wiki-page bundled client JS` are builds —
 *     identifiable to a reader who knows the campaign, never from their own
 *     words. That is the **$1,256 across 894 dispatches** above, which the split
 *     can neither assign nor discard, and it is exactly why it is reported as its
 *     own number rather than spread across the others.
 *
 * EVERY FIGURE IN THIS HEADER DRIFTS, and fast. They were derived on 2026-08-17
 * over the attributed session set, and that set grows with every ingest tick AND
 * with every plan file written: within one evening it went 294 -> 297 sessions
 * and 184 -> 185 plans, because three sessions became attributable when a plan
 * file appeared. They are quoted to say what kind of number this is, not as a
 * fixture; re-derive before citing one.
 *
 * WHAT THIS DELIBERATELY DOES NOT CLAIM: the main loop is not on either side.
 * It plans, applies fixes itself, and writes prose in one undifferentiated
 * stream, and nothing in the schema separates them — **$6,739 of the $15,038 on
 * plan-bearing legs, against $8,299 dispatched** — so folding it into either
 * side would decide the answer by assumption. `ReworkSplit.mainLoopUSD` carries
 * it as its own number and every ratio is over the typed remainder.
 */

// ONE VALUE IMPORT, and the direction matters. `plans.ts` owns the label rules
// (`roundInLabel`, `prCoordinateInLabel` and five more, all measured against the
// corpus on 2026-08-14) and the plan-review shape is one of them; this module
// read the same rule off a byte-identical copy of the regex until 2026-08-17.
// The dependency runs THIS WAY round because `plans.ts` takes only `import type`
// from here — see the note on that import — so there is no runtime cycle, and
// `plans.ts` carries no `bun:sqlite`/`node:*` this file has not already accepted.
import { isPlanReviewLabel } from "./plans";

/** What one dispatch was for. */
export type DispatchClass = "build" | "review" | "fix" | "plan-review" | "scout" | "untyped";

/**
 * Review/fix/build/scout verbs, WORD-BOUNDED — the same discipline as
 * `STEP_REVIEW_VERB` in `plans.ts`, arrived at there by measurement: unbounded,
 * `fix` fires inside `prefix` and `review` inside nothing useful.
 *
 * BARE `gate` IS NOT A REVIEW VERB, and it was one. It is the fable-orchestrate
 * word for a gate ROUND, so it read like the review noun such a label is
 * missing. MEASURED over the attributed set 2026-08-17: **13 dispatches /
 * $62.91** matched `\bgate\b` and no other review verb, and only 5 of them
 * ($16.71) were gate rounds. The other 8 ($46.20) are 2 builds ($11.65:
 * `Implement PR 3: resolve-first gate`, `Implement PR 2 + gate`), 3 fixes
 * ($19.39: `Step 1: gate prompt fix`) and 3 that read as nothing in particular
 * ($15.16: `PR1: gate outcome calibration`, `Run PR1 acceptance gate`). The two
 * builds biased the headline ratio TWICE over, leaving its denominator to join
 * its numerator; the fixes were already on the rework side, so for them the word
 * only blurred the review/fix line this module says not to read.
 *
 * `blind\s+gate` REPLACES IT, and the narrowing is why the 5 real ones are not
 * collateral. Every gate round in the corpus is spelled `full-blind gate` or
 * `Round 4: full-blind gate PR C` — 58 dispatches / $138.57 over 12 distinct
 * labels, ALL of them reviews of a diff, ZERO false positives — because
 * "full-blind" is what the orchestration calls a reviewer that has not seen the
 * conversation. Most of those say `review` as well and were never at risk; the
 * five that do not are exactly what bare `gate` was there for, and the two words
 * together catch them without catching a build.
 *
 * A PLAN review is `isPlanReviewLabel` — imported, not restated; see that
 * import. It is its own class rather than `review` for the reason `plans.ts`
 * excludes it from the round count: hardening a plan before anything is built is
 * design cost, and counting it as rework says a plan that was reviewed carefully
 * and then built cleanly did badly.
 */
const FIX = /\b(fix|fixes|fixing|refix|repair\w*|remediat\w*|address(?:es|ing)?|blocker\w*)\b/i;
const REVIEW = /\b(review\w*|verif\w*|finder\w*|critic\w*|judge|audit\w*|refute|blind\s+gate)\b/i;
const BUILD = /\b(implement\w*|build\w*|write|writes|add|adds|port|migrat\w*|refactor\w*|wire|render|extract|ship)\b/i;
const SCOUT = /\b(explore|scout|research|survey|investigat\w*|measure|probe|locate|map|trace|diagnos\w*)\b/i;

/**
 * The class of one dispatch.
 *
 * ORDER IS THE RULE, and both halves of it were measured on the corpus.
 *
 * `fix` IS TESTED BEFORE `review` because most fix labels name the thing they
 * are fixing — "Apply PR #2 review fixes", "Fix-verification review round 3" —
 * so a review-first order files most of them as reviews and leaves the two
 * halves of rework unseparable. The count is in this module's header.
 *
 * `build` IS TESTED LAST for the mirror reason: "Implement PR 5 fixes the axis"
 * is a build and "Fix PR #3 review findings" is not, and only the labels the two
 * rework tests have already declined can be read for a build verb. The accepted
 * cost is that the first of those lands in `fix` — a known, tested limit
 * (`test/rework.test.ts`), taken because the alternative order breaks every real
 * fix round to rescue a handful of ambiguous build labels. `review` sits above
 * `build` for the same reason and at the same cost, disclosed here rather than
 * discovered: a label carrying BOTH verbs (`Review the migration wiring`) is
 * counted as rework, so where the order is wrong it is wrong in the direction
 * that raises the ratio, never the one that flatters it.
 *
 * A PLAN review answers FIRST, ahead of every agent type: `Round 3 blind plan
 * review` is dispatched to an `opus-finder` as often as to anything else, and
 * letting the type answer would file the design cost as rework. After it,
 * `opus-finder` and `code-reviewer` — they exist to review and do nothing else,
 * and their labels are often one word ("Bugs", "Perf") that no verb test reads.
 *
 * `opus-implementer` IS THE DEFAULT AND NOT AN ANSWER: it is read after `fix`
 * AND after `review`, so it decides only the labels both rework tests declined.
 * A fix round dispatches the implementer, and so does a diff read — counting
 * either as build is precisely the error this module exists to avoid.
 */
export function classifyDispatch(description: string | null, agentType: string | null): DispatchClass {
  if (description && isPlanReviewLabel(description)) return "plan-review";
  if (agentType === "opus-finder" || agentType === "code-reviewer") return "review";
  if (description && FIX.test(description)) return "fix";
  if (description && REVIEW.test(description)) return "review";
  if (agentType === "opus-implementer") return "build";
  if (!description) return agentType === "Explore" ? "scout" : "untyped";
  if (BUILD.test(description)) return "build";
  if (SCOUT.test(description) || agentType === "Explore") return "scout";
  return "untyped";
}

/**
 * One plan's spend, split by what it was spent doing. DOLLARS ONLY — see
 * `reworkReading` for why the quotient is not on this type.
 */
export interface ReworkSplit {
  buildUSD: number;
  reviewUSD: number;
  fixUSD: number;
  planReviewUSD: number;
  scoutUSD: number;
  /** Dispatched, but the label does not say what for. Never in a ratio. */
  untypedUSD: number;
  /**
   * The orchestrating session itself — the leg totals minus what the dispatches
   * cost. Not build, not rework, and not a residual to be assigned away; see
   * this module's header.
   */
  mainLoopUSD: number;
  /** `reviewUSD + fixUSD`. */
  reworkUSD: number;
}

/**
 * The build spend below which no ratio is reported.
 *
 * Measured, not chosen: on the corpus (2026-08-18)
 * `muninn-architecture-review-2026-06` has **$9.12 of rework against $0.23** of
 * anything a label calls building, and a floorless reading printed **~40×** —
 * the largest number on the page, on a plan that barely built. Below this floor
 * a reader shows its dollar figures and no ratio, which is the true statement.
 */
export const RATIO_MIN_BUILD_USD = 10;

/** Half a cent: below it `formatUsd` prints `$0.00`, so below it this module
 *  counts zero. See the rounding note in `reworkReading`. */
export const CENT_USD = 0.005;

/**
 * THE SPLIT CARRIES DOLLARS AND NEVER THE QUOTIENT, and that is a payload rule
 * rather than a preference.
 *
 * `/api/plans` is asserted — `test/planrollup.test.ts` and `test/routes.test.ts`
 * both walk the served JSON — to carry no key matching `percent|pct|ratio|share|
 * coverage` at any depth, because the ledger's compliance numbers may only be
 * rendered as rates where an extraction PRECISION was measured
 * (`PIPELINE_PRECISION_BAR_MET`), and the payload stays clear of that argument
 * by holding nothing anyone can quote as a rate. A rework ratio is not a
 * compliance rate — it is dollars over dollars — but "this quotient is a
 * different kind of quotient" is exactly the reasoning that rule exists to stop
 * being made case by case. So the division happens HERE, on the way to a screen,
 * and the wire keeps two numbers a reader can divide themselves.
 */
export interface ReworkReading {
  /** `reworkUSD / buildUSD`, or null when there is no denominator worth one. */
  value: number | null;
  basis: "ratio" | "thin-build" | "no-build";
}

export function reworkReading(s: ReworkSplit): ReworkReading {
  // ROUNDED TO THE PRINTED CENT FIRST. A rework of $0.004 against $15 of build
  // is a real quotient (0.00027) that a reader renders `<0.1×` — "there was
  // rework, too little to state" — while the same dollars printed alone are
  // `$0.00`, which says the opposite. Both are the formatter's noise, so the
  // branch is taken on the number the page can actually show.
  const rework = s.reworkUSD >= CENT_USD ? s.reworkUSD : 0;
  if (s.buildUSD >= RATIO_MIN_BUILD_USD) return { value: rework / s.buildUSD, basis: "ratio" };
  return { value: null, basis: s.buildUSD > 0 ? "thin-build" : "no-build" };
}

/**
 * What the plan's DISPATCHES cost, all six classes summed — the split's total
 * minus the main loop. Includes the unlabelled residual, so it answers "was
 * anything dispatched at all"; `typedUSD` answers the narrower question a claim
 * about rework needs.
 *
 * A DERIVATION AND NOT A PAYLOAD FIELD, deliberately — see `typedUSD`, which
 * carries the argument for both.
 */
export function dispatchedUSD(s: ReworkSplit): number {
  return typedUSD(s) + s.untypedUSD;
}

/**
 * What the plan's dispatches cost MINUS the unlabelled ones — the five classes a
 * label actually placed.
 *
 * THE THREE TIERS IT DEFINES, one of which every rework cell prints:
 *   * TYPED AND REWORKED — a ratio, or the rework dollars where there is no
 *     denominator worth dividing by;
 *   * TYPED AND CLEAN — dispatches were read and classified and none of them was
 *     review or fix: `0×`, ranked 0 rather than off the ladder, because it is a
 *     measurement;
 *   * NO TYPED DISPATCH — `—` and an unrankable null, WHETHER OR NOT unlabelled
 *     dollars exist. That last clause is the whole point of this function. This
 *     module's header measured the untyped residual as holding builds and
 *     reviews alike ($1,256 over 894 dispatches, each identifiable only to a
 *     reader who knows the campaign), so `0×` on a row whose only dispatches are
 *     unlabelled asserts "this plan did not rework" exactly where nothing here
 *     can tell. Six of the ten `0×` rows on the 2026-08-18 corpus were that row,
 *     `huginn-employer-wiki-followup-2026-05` among them — $33.33 unlabelled and $0
 *     of anything else.
 *
 * ONE HELPER FOR EVERY READER, and this is the argument for `dispatchedUSD` as
 * well: a cell that prints a tier and a sort key that ranks it must not compute
 * the tier two different ways, or a row prints `0×` and sorts as unknown. For
 * the same reason neither is a payload field — the six numbers are already on
 * the wire, and a stored copy is one more thing that can disagree with them.
 */
export function typedUSD(s: ReworkSplit): number {
  return s.buildUSD + s.reviewUSD + s.fixUSD + s.planReviewUSD + s.scoutUSD;
}

/**
 * THE GATE the rework cell and the `rework spend` order share — spelled once so
 * they cannot drift, and cents-rounded so a sub-cent typed total is not a typed
 * dispatch. One predicate rather than a `> 0` at each site: two spellings of the
 * same threshold (an `=== 0` against a `> 0`, say) answer differently on a NaN
 * cost, which is the one input that would split the cell from the order.
 */
export function hasTypedDispatch(s: ReworkSplit): boolean {
  return typedUSD(s) >= CENT_USD;
}

/** One dispatch, as the split reads it. */
export interface ReworkInput {
  description: string | null;
  agentType: string | null;
  costUSD: number;
}

/**
 * Fold a plan's dispatches into its split.
 *
 * `mainLoopUSD` is passed in rather than derived here: it is the leg totals
 * minus what the dispatches cost, and only the caller holds the leg totals. It
 * is CLAMPED AT ZERO — a negative would be two queries disagreeing about price,
 * not a fact about a plan.
 */
export function reworkSplit(dispatches: readonly ReworkInput[], mainLoopUSD: number): ReworkSplit {
  const cost: Record<DispatchClass, number> = {
    build: 0,
    review: 0,
    fix: 0,
    "plan-review": 0,
    scout: 0,
    untyped: 0,
  };
  for (const d of dispatches) cost[classifyDispatch(d.description, d.agentType)] += d.costUSD;
  return {
    buildUSD: cost.build,
    reviewUSD: cost.review,
    fixUSD: cost.fix,
    planReviewUSD: cost["plan-review"],
    scoutUSD: cost.scout,
    untypedUSD: cost.untyped,
    mainLoopUSD: Math.max(0, mainLoopUSD),
    reworkUSD: cost.review + cost.fix,
  };
}
