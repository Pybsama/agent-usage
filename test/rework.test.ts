import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isPlanReviewLabel } from "../src/plans";
import {
  RATIO_MIN_BUILD_USD,
  classifyDispatch,
  dispatchedUSD,
  reworkReading,
  reworkSplit,
  type ReworkInput,
} from "../src/rework";

const d = (description: string | null, agentType: string | null, costUSD = 1): ReworkInput => ({
  description,
  agentType,
  costUSD,
});

describe("classifyDispatch — what a dispatch was for", () => {
  test("the two review-only agent types answer without reading the prose", () => {
    // They exist to review and do nothing else. `opus-finder` labels are often
    // one word ("Bugs", "Perf") and would fall through every verb test.
    expect(classifyDispatch("correctness", "opus-finder")).toBe("review");
    expect(classifyDispatch(null, "code-reviewer")).toBe("review");
  });

  test("`opus-implementer` is a build type — EXCEPT when its label says fix OR review", () => {
    // The one type that gets both treatments, and the reason the label is read
    // first: a fix round dispatches the implementer too, and counting those as
    // build is the exact error this module exists to prevent. The type is the
    // DEFAULT for the labels the two rework tests have declined, which is what
    // the module header has always said and what the code now does — an
    // implementer sent to read a diff is a review however it is spelled.
    expect(classifyDispatch("Implement PR 2 uniform row", "opus-implementer")).toBe("build");
    expect(classifyDispatch(null, "opus-implementer")).toBe("build");
    expect(classifyDispatch("PR 4: the sticky bar", "opus-implementer")).toBe("build");
    expect(classifyDispatch("Apply review fixes to live-attach-tier1", "opus-implementer")).toBe("fix");
    expect(classifyDispatch("Fix PR #3 review findings", "opus-implementer")).toBe("fix");
    expect(classifyDispatch("Review PR 3 diff", "opus-implementer")).toBe("review");
    expect(classifyDispatch("Audit the plan's join keys", "opus-implementer")).toBe("review");
  });

  test("FIX IS TESTED BEFORE REVIEW, which is the whole ordering rule", () => {
    // Corpus labels: nearly every fix round names the thing it is fixing, so a
    // review-first order files all of them as reviews and the two halves of
    // rework stop being separable.
    expect(classifyDispatch("Fix-verification review round 3", "general-purpose")).toBe("fix");
    expect(classifyDispatch("Apply PR #2 review fixes", "general-purpose")).toBe("fix");
    // ...and a plain review stays a review.
    expect(classifyDispatch("Full-blind gate review", "general-purpose")).toBe("review");
  });

  test("BUILD IS TESTED LAST, and a build label that names a fix is the KNOWN limit", () => {
    // The mirror of the rule above. `fix` wins on this label and the module
    // accepts it, because the alternative order breaks every real fix-round
    // label to rescue a handful of ambiguous build ones — a documented,
    // measured trade, pinned here so it cannot be "fixed" without reading it.
    expect(classifyDispatch("Implement PR 5 fixes the axis", "general-purpose")).toBe("fix");
    expect(classifyDispatch("Implement PR 2 uniform row", "general-purpose")).toBe("build");
    expect(classifyDispatch("Write SED A004 wiki page", "general-purpose")).toBe("build");
  });

  test("`fix` is word-bounded — `prefix` is not a fix round", () => {
    // The measured failure `STEP_REVIEW_VERB` in plans.ts carries the same
    // guard for: unbounded, this fired inside ordinary words.
    expect(classifyDispatch("Implement PR 3 prefix guard", "general-purpose")).toBe("build");
    expect(classifyDispatch("Extract the suffix helper", "general-purpose")).toBe("build");
  });

  test("a plan review is its OWN class, and beats every other test", () => {
    // Hardening a plan before anything is built is design cost. Counting it as
    // rework says a plan reviewed carefully and then built cleanly did badly.
    expect(classifyDispatch("Plan review round 4", "general-purpose")).toBe("plan-review");
    expect(classifyDispatch("Round 3 blind plan review", "opus-finder")).toBe("plan-review");
    // The shape is `plan review` and nothing else — a gate review that happens
    // to carry the word "round" is a real review of a real diff.
    expect(classifyDispatch("Full-blind gate review round 5", "general-purpose")).toBe("review");
  });

  test("the plan-review SHAPE is defined once, and both readers ask that one", () => {
    // This module shipped a byte-identical copy of `plans.ts`'s regex, under a
    // comment that CITED `plans.ts` for the reasoning — two definitions of one
    // rule, each with its own passing tests, which is how they drift. The round
    // count and the split must agree on what a plan review is or the page says
    // "no rounds" beside a plan-review dollar figure, or the reverse.
    const srcDir = join(import.meta.dir, "..", "src");
    const defs = readdirSync(srcDir)
      .filter((f) => f.endsWith(".ts"))
      .filter((f) => readFileSync(join(srcDir, f), "utf8").includes("plan\\s+review"));
    expect(defs).toEqual(["plans.ts"]);
    // ...and they agree on the labels the shape is awkward on, including the
    // hyphenated spelling NEITHER of them catches (a known residual).
    for (const label of [
      "Round 3 blind plan review",
      "Full-blind gate review round 5",
      "PLAN  REVIEW of the split",
      "plan-review loop round 2",
      "Plan\treview round 4",
    ]) {
      expect(classifyDispatch(label, "general-purpose") === "plan-review").toBe(isPlanReviewLabel(label));
    }
  });

  test("BARE `gate` IS NOT A REVIEW VERB — builds and fixes use the word too", () => {
    // MEASURED over the attributed set, 2026-08-17: `\bgate\b` and no other
    // review verb matched 13 dispatches / $62.91, of which only 5 were gate
    // ROUNDS. These four are real labels off that list, and the two builds among
    // them biased the ratio twice over — leaving its denominator to join its
    // numerator.
    expect(classifyDispatch("Implement PR 3: resolve-first gate", "general-purpose")).toBe("build");
    expect(classifyDispatch("Implement PR 2 + gate", "general-purpose")).toBe("build");
    expect(classifyDispatch("Step 1: gate prompt fix", "general-purpose")).toBe("fix");
    expect(classifyDispatch("PR1: gate outcome calibration", "general-purpose")).toBe("untyped");
    // ...and a scout label the word would have made a review of.
    expect(classifyDispatch("Map watcher framework + wiki graph/gate", "general-purpose")).toBe("scout");
  });

  test("...but `blind gate` is, which is how the 5 real gate rounds survive it", () => {
    // Every gate round in the corpus is spelled `full-blind gate` — 58
    // dispatches over 12 distinct labels, all reviews of a diff, no false
    // positives. Most of them say `review` too and were never at risk; these are
    // the ones that do not, and bare `gate` was in the alternation for them.
    expect(classifyDispatch("Round 4: full-blind gate PR C", "general-purpose")).toBe("review");
    expect(classifyDispatch("Round 5 full-blind gate", "general-purpose")).toBe("review");
    expect(classifyDispatch("Round 3 full-blind gate", "general-purpose")).toBe("review");
    // Still a review the ordinary way, on `review` — the narrowing did not make
    // these depend on the new alternative.
    expect(classifyDispatch("Full-blind gate review round 5", "general-purpose")).toBe("review");
    expect(classifyDispatch("Gate review of PR 6", "general-purpose")).toBe("review");
    // `blind` ALONE is not enough: a blind PLAN review is design cost and keeps
    // its own class, and the two words have to be adjacent.
    expect(classifyDispatch("Blind plan review round 1", "general-purpose")).toBe("plan-review");
    expect(classifyDispatch("Blind design pass on the gate config", "general-purpose")).toBe("untyped");
  });

  test("a SCOUT verb in the prose types a dispatch no agent type would", () => {
    // `Explore` types itself, so every scout assertion beside this one is
    // really an agent-type assertion — the description arm went untested and
    // blanking `SCOUT` to a never-matching regex left the suite green.
    expect(classifyDispatch("Investigate the ledger gap", "general-purpose")).toBe("scout");
    expect(classifyDispatch("Research how muninn reads wikilinks", null)).toBe("scout");
    expect(classifyDispatch("Trace the attribution for s-1234", "general-purpose")).toBe("scout");
  });

  test("no label and no decisive type is `untyped`, never a guess", () => {
    expect(classifyDispatch(null, "general-purpose")).toBe("untyped");
    expect(classifyDispatch(null, null)).toBe("untyped");
    expect(classifyDispatch("Sync mimir for day-2 arc", "general-purpose")).toBe("untyped");
    // `Explore` types itself when it says nothing.
    expect(classifyDispatch(null, "Explore")).toBe("scout");
  });
});

describe("reworkSplit", () => {
  test("sums per class and keeps review and fix apart", () => {
    const split = reworkSplit(
      [
        d("Implement PR 1", "opus-implementer", 40),
        d("correctness", "opus-finder", 12),
        d("Apply PR #1 review fixes", "opus-implementer", 8),
        d("Plan review round 2", "general-purpose", 5),
        d(null, "Explore", 2),
        d(null, "general-purpose", 3),
      ],
      100,
    );
    expect(split.buildUSD).toBe(40);
    expect(split.reviewUSD).toBe(12);
    expect(split.fixUSD).toBe(8);
    expect(split.reworkUSD).toBe(20);
    expect(split.planReviewUSD).toBe(5);
    expect(split.scoutUSD).toBe(2);
    expect(split.untypedUSD).toBe(3);
    expect(split.mainLoopUSD).toBe(100);
    // `dispatchedUSD` is the six classes and NOTHING else — the main loop is not
    // a dispatch, and `reworkUSD` is already inside `review + fix`.
    expect(dispatchedUSD(split)).toBe(70);
  });

  test("PLAN REVIEW AND SCOUT ARE IN NEITHER HALF", () => {
    // Not build, not rework. A split that quietly added them to one side would
    // move every ratio on the page and nothing would say so.
    const split = reworkSplit([d("Plan review round 1", null, 50), d("Explore the store", "Explore", 50)], 0);
    expect(split.buildUSD).toBe(0);
    expect(split.reworkUSD).toBe(0);
    expect(reworkReading(split).basis).toBe("no-build");
    // ...but they ARE dispatched money, so the total still holds them.
    expect(dispatchedUSD(split)).toBe(100);
  });

  test("a negative main loop is clamped, not reported", () => {
    // Why, in `reworkSplit`'s own doc comment. 0 of 295 real legs are negative
    // today (`test/planrollup.test.ts` checks the per-leg invariant on the
    // fixture), so this is the only place the branch is exercised at all.
    expect(reworkSplit([], -12).mainLoopUSD).toBe(0);
  });
});

describe("reworkReading — the quotient, computed on the way to a screen", () => {
  test("a ratio needs a denominator worth dividing by", () => {
    // These are the real numbers off the plan that set the floor;
    // `RATIO_MIN_BUILD_USD`'s own doc says which plan and what it printed.
    const thin = reworkSplit([d("Implement it", "opus-implementer", 0.23), d(null, "opus-finder", 9)], 0);
    expect(reworkReading(thin)).toEqual({ value: null, basis: "thin-build" });

    const none = reworkSplit([d(null, "opus-finder", 9)], 0);
    expect(reworkReading(none)).toEqual({ value: null, basis: "no-build" });
  });

  test("at the floor exactly, the ratio is reported", () => {
    const at = reworkSplit(
      [d("Implement", "opus-implementer", RATIO_MIN_BUILD_USD), d(null, "opus-finder", 30)],
      0,
    );
    expect(reworkReading(at)).toEqual({ value: 3, basis: "ratio" });
  });

  test("THE SPLIT ITSELF CARRIES NO QUOTIENT — the payload rule", () => {
    // `/api/plans` is asserted to hold no key matching percent|pct|ratio|share|
    // coverage at any depth (test/planrollup.test.ts, test/routes.test.ts). This
    // type is on that wire, so the guard belongs here too rather than only at
    // the far end — and `basis: "ratio"` is a VALUE on a reading that never
    // ships, not a key on the split.
    const split = reworkSplit([d("Implement", "opus-implementer", 20)], 5);
    for (const key of Object.keys(split)) {
      expect(key).not.toMatch(/percent|pct|ratio|share|coverage/i);
    }
  });
});
