// The plan <-> session join. Table-driven, and every one of the seven traps the
// plan review loop found is pinned BY NAME below — each was a review blocker, and
// each is a rule a future change should have to argue with rather than drift past.
//
// The corpus numbers these rules produce live in the PR body and in
// `scripts/plan-join-acceptance.ts`, which runs the same code against the real
// database. A test cannot: `data/usage.db` is production and gitignored, so the
// fixture beside this file stands in for it.
import { describe, expect, test } from "bun:test";
import {
  attributeSessions,
  buildLegs,
  isJoinableSlug,
  isPlanReviewLabel,
  legRole,
  muninnPlanUrl,
  normalizePathText,
  parsePlanFile,
  parsePlanSlate,
  planAnchor,
  planRefsBySession,
  planSlugFromTitle,
  reviewRounds,
  roundForSession,
  roundOrdinalFromLabel,
  stepForSession,
  stepFromLabel,
  buildPlanRows,
  PLAN_MAX_LABEL_ORDINAL,
  PLAN_MIN_PATH_REFS,
  type DispatchLabel,
  type PlanMerge,
  type PlanPathRow,
  type PlanRecord,
  type PlanSessionFacts,
} from "../src/plans";
import fixture from "./fixtures/plan-path-rows.json";
import { PIPELINE_RULES_STANDARDIZED } from "../src/pipeline-ledger";
import { toolPathsFromEntry } from "../src/parse";

const ROWS = fixture.rows as PlanPathRow[];
const SLUGS = fixture.slugs as string[];
const TITLES = new Map<string, string>(Object.entries(fixture.titles));

/**
 * What `WHERE message_text_fts MATCH 'plans'` returns, simulated: unicode61
 * splits on every non-alphanumeric, so a row qualifies iff one of its TOKENS is
 * exactly `plans`. `workplans` is one token and is therefore NOT returned — which
 * is the whole reason the anchor needs a word boundary.
 */
function narrowLikeFts(rows: PlanPathRow[]): PlanPathRow[] {
  return rows.filter((r) => r.text.toLowerCase().split(/[^a-z0-9]+/).includes("plans"));
}

/** The join, run over a set of rows. */
function joinOver(rows: PlanPathRow[], opts: { titles?: Map<string, string> } = {}) {
  const refs = planRefsBySession(rows, SLUGS);
  return attributeSessions({
    refs,
    slugs: SLUGS,
    titles: opts.titles,
    extraSessionIds: opts.titles?.keys(),
  });
}

const slugOf = (m: Map<string, { slug: string }>, id: string) => m.get(id)?.slug ?? null;

describe("trap 1 — extension anchoring (not prefix suppression)", () => {
  test("a child slug's sessions are not swallowed by its parent", () => {
    const attributed = joinOver(ROWS);
    // The regression case: this plan is a completed campaign and rendered as an
    // EMPTY row under a bare-substring match, because every one of its rows also
    // contains the parent slug.
    expect(slugOf(attributed, "s-nesting")).toBe("claude-usage-live-agents-nesting");
    expect(slugOf(attributed, "s-hooks")).toBe("claude-usage-live-agents-hooks");
  });

  test("the parent keeps the sessions whose evidence is the parent's", () => {
    // The second regression case, and the one non-emptiness cannot see: prefix
    // SUPPRESSION also makes the child non-empty, by handing it a session that
    // read the parent three times and the child once. Anchoring does not.
    const attributed = joinOver(ROWS);
    expect(slugOf(attributed, "s-parent")).toBe("claude-usage-live-agents");
  });

  test("the spec-driven parent keeps MORE sessions than its -handover", () => {
    // The plan states this half of trap 1 as its own regression case — prefix
    // suppression inverted the family (1 / 9 instead of 8 / 4) while leaving both
    // rows non-empty, so counting is the only assertion that can see it. It was
    // script output until this fix round; now it is committed.
    const attributed = joinOver(ROWS, { titles: TITLES });
    const count = (slug: string) =>
      [...attributed.values()].filter((a) => a.slug === slug).length;
    expect(count("muninn-spec-driven-dev-loop")).toBe(4);
    expect(count("muninn-spec-driven-dev-loop-handover")).toBe(3);
    expect(count("muninn-spec-driven-dev-loop")).toBeGreaterThan(
      count("muninn-spec-driven-dev-loop-handover"),
    );
  });

  test("the anchor cannot occur inside a longer sibling slug", () => {
    const parent = planAnchor("claude-usage-live-agents");
    const child = ` plans ${normalizePathText("claude-usage-live-agents-nesting")} mdx`;
    expect(child.includes(parent)).toBe(false);
    expect(parent).toBe(" plans claude usage live agents md");
  });

  test("the `md` anchor matches both .md and .mdx references", () => {
    const anchor = planAnchor("claude-usage-live-agents-hooks");
    expect(` mimir plans claude usage live agents hooks md`.includes(anchor)).toBe(true);
    expect(` mimir plans claude usage live agents hooks mdx`.includes(anchor)).toBe(true);
  });

  test("the same anchoring governs the title signal, and the longest slug wins", () => {
    expect(planSlugFromTitle(TITLES.get("s-title"), SLUGS)).toBe(
      "muninn-spec-driven-dev-loop-handover",
    );
    // A BARE slug in a title: directory order used to decide between a parent and
    // its child here. Length is the structural rule that replaces it.
    expect(planSlugFromTitle(TITLES.get("s-title-bare"), SLUGS)).toBe(
      "muninn-spec-driven-dev-loop-handover",
    );
    expect(planSlugFromTitle("nothing to see here", SLUGS)).toBeNull();
  });
});

describe("trap 2 — anchored matching is attribution-neutral under FTS narrowing", () => {
  test("the narrowed and unnarrowed joins produce the same session->plan map", () => {
    const full = joinOver(ROWS, { titles: TITLES });
    const narrowed = joinOver(narrowLikeFts(ROWS), { titles: TITLES });
    expect([...narrowed.entries()].sort()).toEqual([...full.entries()].sort());
    expect(narrowed.size).toBe(full.size);
  });

  test("the fixture can SEE the failure: without the word boundary the two disagree", () => {
    // `workplans …` satisfies a boundary-less matcher and does not tokenize to
    // `plans`, so FTS never returns it. 4 rows of the real corpus are this shape.
    // Without this check the equality above is a lucky 0/0 rather than a property.
    const boundaryless = (rows: PlanPathRow[]) => {
      const out = new Map<string, string>();
      const counts = new Map<string, Map<string, number>>();
      for (const r of rows) {
        for (const slug of SLUGS) {
          if (!isJoinableSlug(slug)) continue;
          if (!r.text.toLowerCase().includes(planAnchor(slug).trimStart())) continue;
          const m = counts.get(r.sessionId) ?? new Map<string, number>();
          m.set(slug, (m.get(slug) ?? 0) + 1);
          counts.set(r.sessionId, m);
        }
      }
      for (const [sessionId, m] of counts) {
        const [best] = [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
        if (best && best[1] >= PLAN_MIN_PATH_REFS) out.set(sessionId, best[0]);
      }
      return out;
    };
    expect(boundaryless(ROWS).has("s-workplans")).toBe(true);
    expect(boundaryless(narrowLikeFts(ROWS)).has("s-workplans")).toBe(false);
    // ...and the anchored matcher attributes it under neither.
    expect(joinOver(ROWS).has("s-workplans")).toBe(false);
  });
});

describe("trap 3 — a slug is joinable only at >= 3 parts and >= 14 characters", () => {
  const table: [string, boolean][] = [
    ["claude-usage-live-agents", true],
    ["muninn-spec-driven-dev-loop-handover", true],
    // `index` matched 1038 sessions as a bare substring. Both clauses reject it.
    ["index", false],
    // The known, deliberate exclusion: a real plan file that cannot be joined on,
    // listed here rather than discovered later as a silent zero row.
    ["yggdrasil-roadmap", false],
    // 3 parts but 13 characters.
    ["a-b-cdefghijk", false],
    // 14 characters but 2 parts.
    ["abcdefg-hijklmn", false],
  ];
  for (const [slug, joinable] of table) {
    test(`${slug} -> ${joinable ? "joinable" : "excluded"}`, () => {
      expect(isJoinableSlug(slug)).toBe(joinable);
    });
  }

  test("an unjoinable slug attributes nothing, however many references there are", () => {
    const attributed = joinOver(ROWS);
    expect(attributed.has("s-index")).toBe(false);
    expect(attributed.has("s-ygg")).toBe(false);
  });
});

describe("trap 4 — a PR coordinate is never read as a review round", () => {
  const table: [string, number | null][] = [
    // Acceptance 7, verbatim: this was reported as 428 review rounds.
    ["Fix round PR428", null],
    ["Fix round PR105", null],
    ["Fix-verification review round 4", 4],
    ["Fix round 2: focus defect", 2],
    ["Verify pass on fix round 2", 2],
    // Plan-review-shaped: the /plan-review-loop reviewing a DOCUMENT, which would
    // otherwise report "round 5" on a plan that has landed nothing.
    ["Round 3 blind plan review", null],
    ["Plan review round 2", null],
    // ...but the fable-orchestrate gate on a DIFF is exactly what should count,
    // and it says "blind". Filtering on `blind` would have discarded both.
    ["Full-blind gate review round 5", 5],
    ["Round 4: full-blind gate PR C", 4],
    // Above the bound: a GitHub coordinate wearing an ordinal's clothes.
    ["review round 42", null],
    ["no ordinal here", null],
  ];
  for (const [description, expected] of table) {
    test(`${description} -> ${expected}`, () => {
      expect(roundOrdinalFromLabel(description)).toBe(expected);
    });
  }

  test("`Fix round PR428` yields 1 round, not 428", () => {
    const labels: DispatchLabel[] = [
      { at: "2026-08-01T10:00:00.000Z", agentType: "opus-finder", description: "Fix round PR428" },
    ];
    const rr = reviewRounds([], labels);
    expect(rr.rounds).toBe(1);
    expect(rr.rounds).toBeLessThanOrEqual(PLAN_MAX_LABEL_ORDINAL);
    // ...and so do THREE of them: an unnumbered fix label counts per WAVE, not per
    // dispatch. A fan-out fixes in parallel — session f04e659e dispatched "A fix
    // round" and "C fix round" as one round — so counting dispatches reported
    // three rounds for one. Flat 1, deliberately: the simpler of the two options,
    // since the verdict clustering below already separates genuine waves in time
    // and `max` picks it up.
    expect(
      reviewRounds([], [
        ...labels,
        { ...labels[0]!, at: "2026-08-01T10:01:00.000Z", description: "A fix round" },
        { ...labels[0]!, at: "2026-08-01T10:02:00.000Z", description: "C fix round" },
      ]).rounds,
    ).toBe(1);
  });

  test("plan-review labels are excluded by shape, not by the presence of a coordinate", () => {
    expect(isPlanReviewLabel("Round 3 blind plan review")).toBe(true);
    expect(isPlanReviewLabel("Full-blind gate review round 5")).toBe(false);
    // ~58 corpus round labels carry no coordinate and are genuine code reviews; a
    // coordinate requirement would have demoted every one of them.
    expect(roundOrdinalFromLabel("Fix round 2: focus defect")).toBe(2);
  });

  test("a coordinate is only matched against the merge when it CANNOT be a plan ordinal", () => {
    // The spec's coordinate-match clause, refined by measurement. A campaign label
    // writes the PLAN ordinal (`PR2 fix round (opus)`, `Implement PR 2 …`) and the
    // merge carries GitHub's number, so an unconditional match discarded 37
    // distinct labels across 44 dispatches — session 7495f3ce, the limit-projection
    // build leg, rendered every one of its six PRs as rounds=1.
    expect(roundOrdinalFromLabel("PR 2 review round 3", { prNumber: 155 })).toBe(3);
    // Above the bound a coordinate cannot be a plan ordinal, so a mismatch really
    // does mean the label is about another PR. That is where the clause survives.
    expect(roundOrdinalFromLabel("PR 428 review round 3", { prNumber: 429 })).toBeNull();
    expect(roundOrdinalFromLabel("PR 428 review round 3", { prNumber: 428 })).toBe(3);
    // LIVE (PR 2): the session has not merged yet, so there is nothing to match
    // against and the label is accepted. Baking the merge requirement into the
    // shared rule would null `round` at the strip's most valuable moment.
    expect(roundOrdinalFromLabel("PR 428 review round 3", { prNumber: null })).toBe(3);
    // Acceptance 7 survives the refinement: read against its own merge, the
    // coordinate is still stripped rather than counted.
    expect(reviewRounds([], [
      { at: "2026-08-01T10:00:00.000Z", agentType: null, description: "Fix round PR428" },
    ], { prNumber: 428 }).rounds).toBe(1);
  });

  test("an explicit label beats the time-clustering estimate", () => {
    const times = ["2026-08-01T10:00:00.000Z", "2026-08-01T10:02:00.000Z"];
    const labels: DispatchLabel[] = [
      { at: "2026-08-01T09:50:00.000Z", agentType: null, description: "review round 4" },
    ];
    expect(reviewRounds(times, labels)).toMatchObject({
      rounds: 4,
      labelled: 4,
      inferred: 1,
      source: "labelled",
    });
  });

  test("unlabelled verdicts cluster: 12 minutes apart is a new round", () => {
    const rr = reviewRounds(
      [
        "2026-08-01T10:00:00.000Z",
        "2026-08-01T10:05:00.000Z",
        "2026-08-01T10:40:00.000Z",
      ],
      [],
    );
    expect(rr).toMatchObject({ rounds: 2, labelled: 0, inferred: 2, source: "inferred" });
  });
});

describe("trap 4b — `step` gets its own extraction, not the round rule's stripping", () => {
  const table: [string, number | null][] = [
    ["PR 4: weekly card", 4],
    // The dominant orchestrator label: the coordinate is NOT leading, and
    // requiring leading position dropped availability from 17 of 34 sessions to 6.
    ["Implement PR 2 uniform row", 2],
    ["Review PR #18", null],
    ["Fix round PR428", null],
    ["Verify pass on PR 3", null],
    ["Finder: PR 5 empirical", null],
    ["PR 22 of the other repo", null],
    ["no coordinate at all", null],
    // The verbs need word boundaries: without them `prefix` and `fixes` contain
    // `fix` and nulled legitimate implement steps.
    ["Implement PR 3 prefix guard", 3],
    ["Implement PR 5 fixes the axis", 5],
    ["Reviewer PR 6 sweep", null],
    // ...but a real verb still rejects, including inside parentheses — that is the
    // spec's rule and it stays.
    ["Implement PR 2 (fix the layout)", null],
    // The `P<n>` slice token is a step too; its review and fix labels still reject.
    ["Implement P3 theme page", 3],
    ["P3 fix round 1", null],
    ["P3 review: correctness", null],
    ["Implement P2P relay", null],
    ["Implement PR 2 (P3)", 2],
  ];
  for (const [description, expected] of table) {
    test(`${description} -> ${expected}`, () => {
      expect(stepFromLabel(description)).toBe(expected);
    });
  }

  test("many qualifying labels: the latest dispatch wins", () => {
    const labels: DispatchLabel[] = [
      { at: "2026-08-01T10:00:00.000Z", agentType: "opus-implementer", description: "Implement PR 1 join" },
      { at: "2026-08-01T12:00:00.000Z", agentType: "opus-implementer", description: "Implement PR 3 route" },
      { at: "2026-08-01T11:00:00.000Z", agentType: "opus-implementer", description: "Implement PR 2 strip" },
      { at: "2026-08-01T13:00:00.000Z", agentType: "opus-finder", description: "Review PR #155" },
    ];
    expect(stepForSession(labels)).toBe(3);
    expect(stepForSession([])).toBeNull();
  });

  test("two dispatches at the SAME instant give the same answer in either order", () => {
    // `planDispatches` orders by `at` alone, so a fan-out launched inside one
    // millisecond arrived in whatever order SQLite chose and `>=` then took the
    // last slot. Same wave, same answer: the further-along ordinal wins.
    const a: DispatchLabel = {
      at: "2026-08-01T10:00:00.000Z",
      agentType: "opus-implementer",
      description: "Implement PR 2 strip",
    };
    const b: DispatchLabel = { ...a, description: "Implement PR 3 route" };
    expect(stepForSession([a, b])).toBe(3);
    expect(stepForSession([b, a])).toBe(3);
  });
});

test("a P-labelled campaign reports its step and that step's round", () => {
  // muninn-wiki-theme-map leg 2 read `round 1 · leg 2 of 2` with no step: the
  // round of an unnamed PR.
  const labels: DispatchLabel[] = [
    { at: "2026-10-31T13:58:40.000Z", agentType: "opus-implementer", description: "P2 fix round 2 batch 2" },
    { at: "2026-10-31T14:16:26.000Z", agentType: "opus-implementer", description: "Implement P3 theme page" },
    { at: "2026-10-31T14:54:53.000Z", agentType: "opus-implementer", description: "P3 fix round 1" },
  ];
  expect(stepForSession(labels)).toBe(3);
  expect(roundForSession(labels)).toBe(1);
  expect(roundForSession(labels.slice(0, 2))).toBeNull();
});

describe("a P-labelled campaign's round belongs to its own slice", () => {
  const at = (m: number) => `2026-10-31T14:${String(m).padStart(2, "0")}:00.000Z`;
  const d = (m: number, description: string): DispatchLabel => ({ at: at(m), agentType: "opus-implementer", description });

  test("a pipelined round naming the PREVIOUS slice is not the new step's round", () => {
    // Session 34e229d1: `P3 merge stamp` then `P2 fix round 1` read `PR 3 · round 1`.
    const labels = [d(1, "Implement P2 card"), d(2, "Implement P3 stamp"), d(3, "P2 fix round 1")];
    expect(stepForSession(labels)).toBe(3);
    expect(roundForSession(labels)).toBeNull();
    expect(roundForSession([...labels, d(4, "P3 fix round 1")])).toBe(1);
  });

  test("a same-slice label after a round does not blank it", () => {
    // Session 48de5adc: `P1 class check` after `Verify P1 fix round 2` dropped the round.
    const labels = [d(1, "Implement P1 run"), d(2, "Verify P1 fix round 2"), d(3, "P1 class check: dry-run guard")];
    expect(roundForSession(labels)).toBe(2);
  });

  test("returning to an earlier slice still drops that slice's old round", () => {
    const labels = [d(1, "Implement P1 a"), d(2, "P1 fix round 2"), d(3, "Implement P2 b"), d(4, "Rebuild P1 c")];
    expect(stepForSession(labels)).toBe(1);
    expect(roundForSession(labels)).toBeNull();
  });

  test("the next sub-slice starts its own round", () => {
    // Session b6f1b7e0: `Implement PR 1b` read `PR 1 · round 2`, PR 1a's round.
    const labels = [d(1, "Implement PR 1a reader"), d(2, "PR 1a fix round 2"), d(3, "Implement PR 1b header")];
    expect(stepForSession(labels)).toBe(1);
    expect(roundForSession(labels)).toBeNull();
    expect(roundForSession([d(1, "Implement muninn PR 5"), d(2, "Fix round 2 PR 5"), d(3, "Implement PR 5b sweep")])).toBeNull();
  });

  test("a same-instant fan-out and any array order give the step's own round", () => {
    const labels = [d(1, "Implement P3 c"), d(1, "Implement P2 b"), d(5, "P3 fix round 1")];
    expect(stepForSession(labels)).toBe(3);
    expect(roundForSession(labels)).toBe(1);
    expect(roundForSession([...labels].reverse())).toBe(1);
    const ordered = [d(1, "Implement P1 a"), d(2, "P1 fix round 2"), d(3, "Implement P2 b")];
    expect(roundForSession([ordered[2], ordered[0], ordered[1]])).toBeNull();
  });

  test("class check: slice identity is one token, number and letter together", () => {
    const step = (labels: DispatchLabel[]) => [stepForSession(labels), roundForSession(labels)];
    // P-form sub-slice (session 8cafb312: `Implement P4b` read P4's round 2).
    expect(step([d(1, "Implement P4 rail"), d(2, "P4 fix round 2"), d(3, "Implement P4b rail")])).toEqual([4, null]);
    expect(step([d(1, "Implement P4b rail"), d(2, "P4b fix round 1")])).toEqual([4, 1]);
    // A pipelined round naming a sibling sub-slice is skipped; one naming only the number is kept.
    expect(step([d(1, "Implement PR 1a"), d(2, "Implement PR 1b"), d(3, "PR 1a fix round 2")])).toEqual([1, null]);
    expect(step([d(1, "Implement PR 1b"), d(2, "Fix round 2 PR 1")])).toEqual([1, 2]);
    // Same-instant sub-slices give one answer in either order.
    const tie = [d(1, "Implement PR 1a x"), d(1, "Implement PR 1b y"), d(2, "Fix round 2 PR 1"), d(3, "Implement PR 1a again")];
    expect(roundForSession(tie)).toBe(roundForSession([tie[1], tie[0], tie[2], tie[3]]));
    // The letter comes from the token the number came from, never another one.
    expect(step([d(1, "Implement PR 2 (after PR 1a)"), d(2, "Fix round 2 PR 2"), d(3, "Implement PR 2 rebuild")])).toEqual([2, 2]);
    expect(step([d(1, "Implement P3 (PR #312a)"), d(2, "P3 fix round 1"), d(3, "Rebuild P3 (PR #312)")])).toEqual([3, 1]);
    expect(step([d(1, "Implement P2 x"), d(2, "P2 fix round 1"), d(3, "Rebuild P2 per p1a notes")])).toEqual([2, 1]);
    expect(step([d(1, "Implement PR 2 x"), d(2, "PR 2 fix round 1"), d(3, "Implement PR 2a11y pass")])).toEqual([2, 1]);
  });

  test("a slice label that also carries a GitHub PR number keeps its slice", () => {
    expect(stepFromLabel("Implement P3 (PR #312)")).toBe(3);
  });
});

describe("the live round belongs to the step, not to the session", () => {
  // THE PRODUCTION DEFECT this pins (found in PR 2's review, on the live
  // dashboard): the strip read `PR 2 of 6 · round 2` for this very session, and
  // round 2 was PR 1's. The session dispatched `Fix round 2 PR 156` at 17:34 and
  // then `Implement PR 2: live strip` at 18:02; the round was the newest labelled
  // ordinal over the session's WHOLE life, so advancing the step left the
  // previous PR's round behind on the line. A round is a coordinate *within* a
  // step, so its candidates start where the current step does.
  const implement = (at: string, description: string): DispatchLabel => ({
    at,
    agentType: "opus-implementer",
    description,
  });
  const review = (at: string, description: string): DispatchLabel => ({
    at,
    agentType: "opus-finder",
    description,
  });

  test("a round labelled BEFORE the newest step label does not survive it", () => {
    const labels = [
      review("2026-08-14T17:34:00.000Z", "Fix round 2 PR 156"),
      implement("2026-08-14T18:02:00.000Z", "Implement PR 2: live strip"),
    ];
    expect(stepForSession(labels)).toBe(2);
    expect(roundForSession(labels)).toBeNull();
  });

  test("...and a round labelled after it renders as itself", () => {
    const labels = [
      review("2026-08-14T17:34:00.000Z", "Fix round 2 PR 156"),
      implement("2026-08-14T18:02:00.000Z", "Implement PR 2: live strip"),
      review("2026-08-14T19:10:00.000Z", "Fix round 1 PR 157"),
    ];
    expect(roundForSession(labels)).toBe(1);
  });

  test("a round at the SAME instant as the step label is kept", () => {
    // At-or-after, not after — the same tie rule the rest of this file runs on: a
    // fan-out is launched inside one millisecond, so an equal `at` is the same
    // wave and not a stale one.
    const at = "2026-08-14T18:02:00.000Z";
    expect(
      roundForSession([
        implement(at, "Implement PR 2: live strip"),
        review(at, "Fix round 3 PR 157"),
      ]),
    ).toBe(3);
  });

  test("with no step label at all, the whole session's rounds stay candidates", () => {
    // The majority shape — only 17 of 34 sessions ever number a PR — and the one
    // the strip renders as `round 2 · leg 1 of 1`. Scoping to a step that does not
    // exist would blank the round for most of the sessions that have one.
    expect(roundForSession([review("2026-08-14T09:15:00.000Z", "Fix round 2: the axis")])).toBe(2);
  });
});

describe("trap 5 — a handover started after everything before it ENDED", () => {
  const session = (
    id: string,
    startedAt: string,
    endedAt: string,
    merges = 1,
    refs = 5,
  ): PlanSessionFacts & { merges: number; refs: number; via: "path" } => ({
    sessionId: id,
    title: null,
    project: "p",
    host: "mini",
    startedAt,
    endedAt,
    costUSD: 1,
    totalTokens: 1,
    dispatches: {},
    labels: [],
    merges,
    refs,
    via: "path",
  });

  test("a short session inside a long one is PARALLEL, not a handover", () => {
    const legs = buildLegs([
      session("long", "2026-08-01T08:00:00.000Z", "2026-08-01T20:00:00.000Z"),
      session("short", "2026-08-01T10:00:00.000Z", "2026-08-01T11:00:00.000Z"),
      // Starts after the SHORT one ended but while the LONG one is still running:
      // comparing against the previous array slot called this a handover, which is
      // how one long day became thirteen of them.
      session("also-inside", "2026-08-01T12:00:00.000Z", "2026-08-01T13:00:00.000Z"),
    ]);
    expect(legs.map((l) => l.handover)).toEqual([false, false, false]);
    expect(legs.map((l) => l.concurrent)).toEqual([false, true, true]);
  });

  test("a leg after the latest end so far is a handover", () => {
    const legs = buildLegs([
      session("first", "2026-08-01T08:00:00.000Z", "2026-08-01T12:00:00.000Z"),
      session("overlap", "2026-08-01T11:00:00.000Z", "2026-08-01T18:00:00.000Z"),
      session("after", "2026-08-01T19:00:00.000Z", "2026-08-01T22:00:00.000Z"),
    ]);
    expect(legs.map((l) => l.handover)).toEqual([false, false, true]);
    expect(legs[2]!.gapHours).toBeCloseTo(1, 5);
  });

  test("the role is a LABEL on every attributed session, never a filter", () => {
    expect(legRole({ merges: 1, dispatches: {}, refs: 0 })).toBe("build");
    expect(legRole({ merges: 0, dispatches: { Plan: 1, Explore: 1 }, refs: 1 })).toBe("plan");
    expect(legRole({ merges: 0, dispatches: {}, refs: 8 })).toBe("plan");
    // Was null, and the null was a DROP: 49 of 277 attributed sessions produced no
    // leg at all, taking ~$515 (3.7% of attributed spend) off the plan rows. The
    // plan's route-budget callout is explicit that these are real legs — "keep the
    // full attributed set for anything the page reports per plan".
    expect(legRole({ merges: 0, dispatches: {}, refs: 3 })).toBe("read");
  });

  test("a read-only session is still a leg, and still carries its spend", () => {
    const legs = buildLegs([
      session("builder", "2026-08-01T08:00:00.000Z", "2026-08-01T12:00:00.000Z", 1),
      session("reader", "2026-08-01T13:00:00.000Z", "2026-08-01T14:00:00.000Z", 0, 3),
    ]);
    expect(legs.map((l) => l.sessionId)).toEqual(["builder", "reader"]);
    expect(legs.map((l) => l.role)).toEqual(["build", "read"]);
    expect(legs[1]!.handover).toBe(true);
  });

  test("an unparsable timestamp is not a handover and does not poison the hours", () => {
    const legs = buildLegs([
      session("first", "2026-08-01T08:00:00.000Z", "2026-08-01T12:00:00.000Z"),
      session("broken", "not a date", "also not a date"),
    ]);
    expect(legs[1]!.gapHours).toBeNull();
    expect(legs[1]!.handover).toBe(false);
    expect(legs[1]!.concurrent).toBe(false);
    expect(legs[1]!.hours).toBe(0);
    expect(legs.reduce((a, l) => a + l.hours, 0)).toBe(4);
  });
});

describe("trap 6 — preStandard is NO DATA, not a violation", () => {
  const plan: PlanRecord = {
    slug: "some-old-plan-here",
    relPath: "plans/some-old-plan-here.mdx",
    title: "Old",
    description: "",
    tags: [],
    planStatus: "shipped",
    statusNote: null,
    slate: [],
    total: null,
    mtimeIso: "2026-07-01T00:00:00.000Z",
  };
  const merge = (timestamp: string): PlanMerge => ({
    sessionId: "s1",
    repo: "owner/repo",
    prNumber: 1,
    timestamp,
    state: "merged",
    mode: "ad-hoc",
    reviewed: false,
    unreviewed: true,
    silentUnreviewed: true,
    findings: 0,
    verdictMissing: 0,
    empirical: false,
    indexInSession: 1,
    campaignIndex: null,
    subject: null,
  });
  const rowFor = (timestamps: string[]) =>
    buildPlanRows({
      plans: [plan],
      attribution: new Map([["s1", { slug: plan.slug, refs: 5, via: "path" as const }]]),
      facts: new Map([
        [
          "s1",
          {
            sessionId: "s1",
            title: null,
            project: "p",
            host: "mini",
            startedAt: timestamps[0]!,
            endedAt: timestamps[timestamps.length - 1]!,
            costUSD: 1,
            totalTokens: 1,
            dispatches: {},
            labels: [],
          },
        ],
      ]),
      mergesBySession: new Map([["s1", timestamps.map(merge)]]),
      verdictTimesBySession: new Map(),
    })[0]!;

  test("every merge before the standardization instant -> preStandard", () => {
    expect(PIPELINE_RULES_STANDARDIZED).toBe("2026-07-29T22:00:00.000Z");
    const row = rowFor(["2026-07-20T10:00:00.000Z", "2026-07-28T10:00:00.000Z"]);
    expect(row.preStandard).toBe(true);
    expect(row.prs.length).toBe(2);
  });

  test("one merge after it is enough to make the counts real", () => {
    expect(rowFor(["2026-07-20T10:00:00.000Z", "2026-08-01T10:00:00.000Z"]).preStandard).toBe(false);
  });

  test("a plan with no merges is not preStandard — it is backlog", () => {
    const row = buildPlanRows({
      plans: [plan],
      attribution: new Map(),
      facts: new Map(),
      mergesBySession: new Map(),
      verdictTimesBySession: new Map(),
    })[0]!;
    expect(row.preStandard).toBe(false);
    expect(row.backlog).toBe(true);
  });
});

describe("one merge's rounds, and what `landed` counts", () => {
  const plan: PlanRecord = {
    slug: "claude-usage-limit-projection",
    relPath: "plans/claude-usage-limit-projection.mdx",
    title: "Limit projection",
    description: "",
    tags: [],
    planStatus: "shipped",
    statusNote: null,
    slate: [],
    total: null,
    mtimeIso: "2026-08-07T00:00:00.000Z",
  };
  const merge = (over: Partial<PlanMerge> & { timestamp: string }): PlanMerge => ({
    sessionId: "s1",
    repo: "owner/repo",
    prNumber: 1,
    state: "merged",
    mode: "campaign",
    reviewed: true,
    unreviewed: false,
    silentUnreviewed: false,
    findings: 0,
    verdictMissing: 0,
    empirical: true,
    indexInSession: 1,
    campaignIndex: 1,
    subject: null,
    ...over,
  });
  const rowFor = (merges: PlanMerge[], labels: DispatchLabel[] = [], verdicts: string[] = []) =>
    buildPlanRows({
      plans: [plan],
      attribution: new Map([["s1", { slug: plan.slug, refs: 9, via: "path" as const }]]),
      facts: new Map([
        [
          "s1",
          {
            sessionId: "s1",
            title: null,
            project: "p",
            host: "mini",
            startedAt: "2026-08-06T20:52:00.000Z",
            endedAt: "2026-08-07T06:17:00.000Z",
            costUSD: 10,
            totalTokens: 100,
            dispatches: {},
            labels,
          },
        ],
      ]),
      mergesBySession: new Map([["s1", merges]]),
      verdictTimesBySession: new Map([["s1", verdicts]]),
    })[0]!;

  test("a label window stops at the previous merge — consecutive merges do not share rounds", () => {
    // The real pair: limit-projection merged #104 at 22:21 and #105 at 22:28. The
    // ±window has no nearest-merge exclusivity, so #105 reached back an hour, swept
    // up #104's round labels and reported their max as its own.
    const row = rowFor(
      [
        merge({ prNumber: 104, timestamp: "2026-08-06T22:21:00.000Z" }),
        merge({ prNumber: 105, timestamp: "2026-08-06T22:28:00.000Z", indexInSession: 2 }),
      ],
      [
        {
          at: "2026-08-06T21:50:00.000Z",
          agentType: "opus-finder",
          description: "review round 3",
        },
      ],
    );
    expect(row.prs.map((p) => [p.prNumber, p.rounds, p.roundsSource])).toEqual([
      [104, 3, "labelled"],
      [105, 1, "assumed"],
    ]);
    expect(row.maxRounds).toBe(3);
  });

  test("a label has ONE owner: the nearest merge at or after it", () => {
    // Clamping the lower edge is not exclusivity. #104 merged 22:21 and #105 22:28,
    // seven minutes apart, so #104's ten-minute AFTER-window still overhung the
    // clamp — and the clamp was inclusive — leaving a label at 22:21 or at 22:24
    // counted by BOTH merges. Ownership is by nearest merge instead: a review is
    // dispatched to gate the merge that FOLLOWS it.
    const at = (hhmm: string) => `2026-08-06T${hhmm}:00.000Z`;
    const merges = [
      merge({ prNumber: 104, timestamp: at("22:21") }),
      merge({ prNumber: 105, timestamp: at("22:28"), indexInSession: 2 }),
    ];
    const roundsFor = (labelAt: string) =>
      rowFor(merges, [
        { at: labelAt, agentType: "opus-finder", description: "review round 3" },
      ]).prs.map((p) => [p.prNumber, p.rounds, p.roundsSource]);
    // Exactly at #104's own instant: #104's, and only #104's.
    expect(roundsFor(at("22:21"))).toEqual([
      [104, 3, "labelled"],
      [105, 1, "assumed"],
    ]);
    // Between two merges closer together than the after-window: the LATER one's,
    // and only its. The direction is measured — agent-sheet-v3 dispatched
    // `Fix round for PR #78` at 07:49, seven minutes after #77 merged at 07:42 and
    // well inside #77's after-window, and it is #78's round.
    expect(roundsFor(at("22:24"))).toEqual([
      [104, 1, "assumed"],
      [105, 3, "labelled"],
    ]);
    // An hour-ish before #104 is still #104's alone — the ordinary case the
    // before-window is for.
    expect(roundsFor(at("21:50"))).toEqual([
      [104, 3, "labelled"],
      [105, 1, "assumed"],
    ]);
  });

  test("an unparsable merge timestamp does not blank the LATER merges' labels", () => {
    // `previousMergeAt` took the NaN, `Math.max(x, NaN)` is NaN, and every
    // comparison against it is false — so one unparsable merge silently emptied the
    // label window of every merge after it in the session.
    const row = rowFor(
      [
        merge({ prNumber: 1, timestamp: "2026-08-06T22:60:00.000Z" }),
        merge({ prNumber: 2, timestamp: "2026-08-06T23:30:00.000Z", indexInSession: 2 }),
      ],
      [{ at: "2026-08-06T23:20:00.000Z", agentType: "opus-finder", description: "Round 5 fix" }],
    );
    expect(row.prs.map((p) => [p.prNumber, p.rounds, p.roundsSource])).toEqual([
      [1, 1, "assumed"],
      [2, 5, "labelled"],
    ]);
  });

  test("`reviewed` with nothing naming a round is ASSUMED, not exact and not unsourced", () => {
    // `rounds: rr.rounds || (m.reviewed ? 1 : 0)` desynced from `roundsSource`,
    // leaving 49 corpus PRs reading "1 round" with source `none` — a number a
    // renderer could present as either measured or missing.
    const reviewed = rowFor([merge({ timestamp: "2026-08-06T22:21:00.000Z" })]);
    expect(reviewed.prs[0]).toMatchObject({ rounds: 1, roundsSource: "assumed" });
    const unreviewed = rowFor([
      merge({ timestamp: "2026-08-06T22:21:00.000Z", reviewed: false, unreviewed: true }),
    ]);
    expect(unreviewed.prs[0]).toMatchObject({ rounds: 0, roundsSource: "none" });
  });

  test("`landed` is `merged` only; `merge-unconfirmed` is its own count", () => {
    // `pipeline-ledger.ts` keeps the two apart deliberately — conflating them is
    // the "200%" bug — and 41 corpus merges are unconfirmed.
    const row = rowFor([
      merge({ prNumber: 1, timestamp: "2026-08-06T22:21:00.000Z" }),
      merge({ prNumber: 2, timestamp: "2026-08-06T23:21:00.000Z", state: "merge-unconfirmed" }),
      merge({ prNumber: 3, timestamp: "2026-08-07T00:21:00.000Z", state: "composed-unconfirmed" }),
    ]);
    expect(row.merges).toBe(3);
    expect(row.landed).toBe(1);
    expect(row.mergeUnconfirmed).toBe(1);
  });
});

describe("trap 7 — the minimum-reference threshold is 3, for the path signal only", () => {
  test("the constant is 3, so changing it is a decision and not a drift", () => {
    expect(PLAN_MIN_PATH_REFS).toBe(3);
  });

  test("the threshold table over the fixture", () => {
    const refs = planRefsBySession(ROWS, SLUGS);
    const at = (minRefs: number) => attributeSessions({ refs, slugs: SLUGS, minRefs }).size;
    // Monotone, and 3 is where the two-reference reader (`s-below`) drops out.
    expect([at(1), at(2), at(3), at(4)]).toEqual([10, 10, 9, 2]);
    expect(attributeSessions({ refs, slugs: SLUGS, minRefs: 2 }).has("s-below")).toBe(true);
    expect(attributeSessions({ refs, slugs: SLUGS }).has("s-below")).toBe(false);
  });

  test("a title hit is exempt: it attributes with zero path references", () => {
    const attributed = joinOver(ROWS, { titles: TITLES });
    expect(attributed.get("s-title")).toEqual({
      slug: "muninn-spec-driven-dev-loop-handover",
      refs: 0,
      via: "title",
    });
    expect(attributed.get("s-below")).toBeUndefined();
  });

  test("a CONFLICTING path argmax at >= 3 refs beats the title", () => {
    // The exemption covers sessions BELOW the path threshold; it is not a licence
    // to overrule a strong path signal that names a different plan. 8 corpus
    // sessions were misattributed that way — e6eb8ead's title names
    // muninn-hivemind-correlation-followups while 22 path references name
    // claude-hivemind-reply-correlation — and the plan's own stop trigger says a
    // wrong attribution is worse than none.
    const attributed = joinOver(ROWS, { titles: TITLES });
    expect(attributed.get("s-conflict")).toEqual({
      slug: "claude-usage-live-agents-hooks",
      refs: 4,
      via: "path",
    });
  });

  test("a TIED path argmax does NOT beat the title — alphabetics are not evidence", () => {
    // The conflict rule is "a STRONGER path signal wins", and a tie is not
    // stronger: the argmax's tie-break is `localeCompare`, so on equal reference
    // counts `strongPath.slug !== fromTitle` handed the session to whichever slug
    // sorts first — a readdir-alphabetical answer beating the name the user typed
    // into the opening prompt. Three references each, `claude-…` sorting above
    // `muninn-…`, and the title names the second.
    const rowsFor = (slug: string, n: number): PlanPathRow[] =>
      Array.from({ length: n }, (_, i) => ({
        sessionId: "s-tie",
        timestamp: `2026-08-1${i}T00:00:00.000Z`,
        text: `Users rune source private mimir plans ${slug.replace(/-/g, " ")} mdx`,
      }));
    const refs = planRefsBySession(
      [
        ...rowsFor("claude-usage-live-agents-hooks", 3),
        ...rowsFor("muninn-spec-driven-dev-loop-handover", 3),
      ],
      SLUGS,
    );
    expect(refs.get("s-tie")!.map((r) => [r.slug, r.refs])).toEqual([
      ["claude-usage-live-agents-hooks", 3],
      ["muninn-spec-driven-dev-loop-handover", 3],
    ]);
    const attributed = attributeSessions({
      refs,
      slugs: SLUGS,
      titles: new Map([["s-tie", "/fable-orchestrate muninn-spec-driven-dev-loop-handover — PR 3"]]),
    });
    expect(attributed.get("s-tie")).toEqual({
      slug: "muninn-spec-driven-dev-loop-handover",
      refs: 3,
      via: "title",
    });
  });

  test("a title still attributes when the path signal AGREES or is too weak", () => {
    const attributed = joinOver(ROWS, { titles: TITLES });
    // 0 refs: the exemption, unchanged.
    expect(attributed.get("s-title-bare")?.via).toBe("title");
    // The parent's own title names no plan, so the path signal stands alone.
    expect(attributed.get("s-parent")?.via).toBe("path");
  });

  test("the bare-slug title fallback needs a word boundary on both sides", () => {
    // `title.includes(slug)` matched INSIDE a longer token, so a session titled
    // for a hypothetical `-v2` plan was attributed to the `-nesting` plan whose
    // slug is its prefix.
    expect(planSlugFromTitle("claude-usage-live-agents-nesting-v2 rebuild", SLUGS)).toBeNull();
    expect(joinOver(ROWS, { titles: TITLES }).has("s-title-suffix")).toBe(false);
    // A slug at either string edge, or fenced by punctuation, still matches.
    expect(planSlugFromTitle("claude-usage-live-agents-nesting", SLUGS)).toBe(
      "claude-usage-live-agents-nesting",
    );
    expect(planSlugFromTitle("(claude-usage-live-agents-nesting)", SLUGS)).toBe(
      "claude-usage-live-agents-nesting",
    );
  });
});

describe("the plan file parse", () => {
  test("a slate in all three spellings, deduped and bounded", () => {
    expect(parsePlanSlate("### PR 1 — the join\n### PR 2 — the strip\n")).toEqual([1, 2]);
    expect(parsePlanSlate("**PR 1 — the join.** Two modules.\n")).toEqual([1]);
    // EVERY table spelling is gated on a header whose first cell is `PR` — bold
    // cells and explicit `PR n` cells included. That header is the only thing that
    // licenses reading a leading number in a table as an ordinal at all.
    expect(
      parsePlanSlate(
        ["| PR | Scope |", "|---|---|", "| **1 — the join** | one sentence |", "| **2 — strip** | x |"].join("\n"),
      ),
    ).toEqual([1, 2]);
    expect(
      parsePlanSlate(["| PR | Scope |", "|---|---|", "| PR 1 — the join | x |"].join("\n")),
    ).toEqual([1]);
    expect(
      parsePlanSlate(
        ["| PR | Scope | Risk |", "|---|---|---|", "| 1 — shared | x | Low |", "| 2 — pages | y | Med |"].join("\n"),
      ),
    ).toEqual([1, 2]);
    expect(
      parsePlanSlate(
        ["| Finding | Verdict |", "|---|---|", "| 14 — duplicate timeout logic | keep |"].join("\n"),
      ),
    ).toEqual([]);
    // The regression the gate exists for, from the real `muninn-factcheck-claim-
    // retry.mdx`: a fact-check RESULTS table with one bold row fabricated a slate
    // of [2] and a `total` of 2 for a plan that names no PRs at all.
    expect(
      parsePlanSlate(
        [
          "| Claim | Outcome | Duration |",
          "|---|---|---|",
          "| 1 — lymphatic pump | verified | 45.9s |",
          "| **2 — Bouncing practice duration** | **timeout** | **90.014s** |",
        ].join("\n"),
      ),
    ).toEqual([]);
    // A second table AFTER a real slate must close it. Its header starts with `|`
    // too, so "the line is not a table row" could not see the boundary.
    expect(
      parsePlanSlate(
        [
          "| PR | Scope |",
          "|---|---|",
          "| 1 — the join | x |",
          "",
          "| Metric | Value |",
          "|---|---|",
          "| 3 — claims verified | 70 |",
        ].join("\n"),
      ),
    ).toEqual([1]);
    // A dash-less NUMERIC first cell is skipped, not slate-closing. The close rule
    // is "a foreign first cell", and a bare ordinal is not foreign: a real slate
    // whose middle row is written `| 2 | the strip | 30 |` truncated the whole
    // table to [1] and lost every PR under it.
    expect(
      parsePlanSlate(
        [
          "| PR | What | Lines |",
          "|---|---|---|",
          "| 1 — the join | plans.ts | 400 |",
          "| 2 | the strip | 30 |",
          "| 3 — the route | server.ts | 120 |",
        ].join("\n"),
      ),
    ).toEqual([1, 3]);
    // A BLANK LINE still closes the table, and that is the decision rather than an
    // accident: a blank line ends a markdown table, so what follows is a new table
    // and needs its own `| PR |` header to be read as a slate.
    expect(
      parsePlanSlate(
        ["| PR | Scope |", "|---|---|", "| 1 — the join | x |", "", "| 2 — the strip | y |"].join(
          "\n",
        ),
      ),
    ).toEqual([1]);
    // ...and an INDENTED table is the same table. The header/row regexes were
    // `^\|`-anchored while the reset test used `trimStart`, so indentation put the
    // three rules on different lines.
    expect(
      parsePlanSlate(["  | PR | Scope |", "  |---|---|", "  | 1 — the join | x |"].join("\n")),
    ).toEqual([1]);
    // The same PR named as a heading AND a bold lead is one PR.
    expect(parsePlanSlate("### PR 3 — x\n**PR 3 — x.**\n")).toEqual([3]);
    // A data table whose first column is a number is not a slate — measured, the
    // looser rule fabricated a `total` for 7 of 57 plans off wall-clock and
    // findings tables like these.
    expect(parsePlanSlate("| drilldown | 8 | 3 |\n| 2026 | 4 |")).toEqual([]);
    expect(parsePlanSlate("| 08:00 | `com.huginn.mimir-index` | mimir |")).toEqual([]);
    expect(parsePlanSlate("| 14 — duplicate executor timeout logic | ~11% overlap |")).toEqual([]);
    expect(parsePlanSlate("| 2026-03-12 #4 — abbreviateToolInput | Trivial. |")).toEqual([]);
    // A GitHub coordinate is not an ordinal.
    expect(parsePlanSlate("### PR 428 — nope\n")).toEqual([]);
  });

  test("`total` is the greatest ordinal, so `PR n of total` can never invert", () => {
    const of = (body: string) => parsePlanFile("a-b-c-plan.mdx", body, "2026-08-14T00:00:00.000Z");
    expect(of("### PR 1 — x\n### PR 2 — y\n").total).toBe(2);
    // A plan documenting PRs 2-4 has four, not three: `slate.length` would render
    // the label it is the denominator of as "PR 4 of 3".
    expect(of("### PR 2 — x\n### PR 3 — y\n### PR 4 — z\n").total).toBe(4);
    expect(of("no slate at all\n").total).toBeNull();
  });

  test("frontmatter, and the h1 fallback for pre-frontmatter plans", () => {
    const rec = parsePlanFile(
      "claude-usage-plan-overview.mdx",
      [
        "---",
        'title: "Plan overview — one row per plan"',
        "plan_status: ready",
        "tags: [claude-usage, mimir]",
        "---",
        "",
        "# Plan overview",
        "",
        "### PR 1 — the join",
        "### PR 2 — the strip",
      ].join("\n"),
      "2026-08-14T00:00:00.000Z",
    );
    expect(rec.slug).toBe("claude-usage-plan-overview");
    expect(rec.relPath).toBe("plans/claude-usage-plan-overview.mdx");
    expect(rec.title).toBe("Plan overview — one row per plan");
    expect(rec.planStatus).toBe("ready");
    expect(rec.tags).toEqual(["claude-usage", "mimir"]);
    expect(rec.total).toBe(2);

    const old = parsePlanFile("huginn-r6-dismantling.md", "# Dismantle R6\n\nbody\n", "2026-07-01T00:00:00.000Z");
    expect(old.title).toBe("Dismantle R6");
    // Blocker 3: most plans have no slate at all, so `total` is nullable and the
    // renderer degrades to a bare `PR n`.
    expect(old.total).toBeNull();
    expect(old.slate).toEqual([]);
  });

  test("the muninn link is config-driven and absent without a base", () => {
    expect(muninnPlanUrl("http://example-mini:3010", "claude-usage-plan-overview")).toBe(
      "http://example-mini:3010/wiki?wiki=mimir&page=claude-usage-plan-overview",
    );
    expect(muninnPlanUrl("http://example-mini:3010/", "a-b-c")).toBe(
      "http://example-mini:3010/wiki?wiki=mimir&page=a-b-c",
    );
    expect(muninnPlanUrl(null, "a-b-c")).toBeNull();
  });
});

describe("normalization agrees with the ingest-time one", () => {
  /** An assistant entry with one `Read` of `path` — what ingest actually sees. */
  const readEntry = (path: string) => ({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", name: "Read", input: { file_path: path } }],
    },
  });

  test("the anchor's normalization matches `toolPathsFromEntry`'s on a real entry", () => {
    // Asserted against the ingest function itself, not against a hand-copied
    // string: the two ran independently and only a call can see them drift.
    const path = "/Users/rune/source/private/mimir/plans/a-b_c.mdx";
    const stored = toolPathsFromEntry(readEntry(path))!;
    expect(stored).toBe("Users rune source private mimir plans a b c mdx");
    expect(normalizePathText(path)).toBe(stored.toLowerCase());
    // TWO REAL DIFFERENCES, and neither can reach the join. Ingest splits on
    // `[/._-]+` and preserves case; `normalizePathText` splits on `[^A-Za-z0-9]+`
    // and lowercases. Case is handled at match time (`pathTextHaystack`
    // lowercases the row), and the wider character class only matters for
    // characters a SLUG cannot contain — slugs are `[a-z0-9-]`, which both
    // expressions normalize identically. A Bash command keeps its `&&` on the
    // stored side, and no anchor contains one.
    const bash = {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "tool_use", name: "Bash", input: { command: "cd /x/mimir && wc -l plans/a-b-c.mdx" } },
        ],
      },
    };
    expect(toolPathsFromEntry(bash)).toBe("cd x mimir && wc l plans a b c mdx");
    expect(normalizePathText("cd /x/mimir && wc -l plans/a-b-c.mdx")).toBe(
      "cd x mimir wc l plans a b c mdx",
    );
  });

  test("every fixture row is a string `toolPathsFromEntry` could have produced", () => {
    // The fixture stands in for `data/usage.db`; it is only evidence if its rows
    // are shaped the way ingest shapes them. Round-tripping each row back through
    // the extractor must be a no-op.
    for (const r of ROWS) {
      expect(toolPathsFromEntry(readEntry(r.text))).toBe(r.text);
    }
  });
});
