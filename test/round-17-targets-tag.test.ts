/**
 * MARKERS v37 — round-17 R17-3 and ruling D2: targets that name no merge, target
 * lines that parse to nothing, and the `page correction` tag. The briefs are the
 * audit's (mimir #11 in session 450c6bc3, the b87969ef launches).
 */
import { describe, expect, test } from "bun:test";
import {
  branchTargetPr,
  buildPipelineLedger,
  dedupVerifyStatements,
  parseVerifyStatements,
  renderPipelineMarkdown,
  TARGET_DECLARES_NOTHING,
  type LedgerEvent,
  type LedgerInput,
  type LedgerReview,
  type PrHeadRef,
} from "../src/pipeline-ledger";
import { codeReviewArgsTarget, newPipelineScanState, pipelineEventsFromEntry, type PipelineEvent } from "../src/pipeline-markers";

const T0 = Date.parse("2026-11-01T07:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const MIMIR = "/Users/rune/source/private/mimir";

let n = 0;
const merged = (sec: number, pr: number, repo = MIMIR): LedgerEvent => ({
  host: "macpro",
  sessionId: "s1",
  uuid: `e${++n}`,
  toolUseId: `tu${n}`,
  seq: 0,
  timestamp: at(sec),
  project: repo,
  kind: "merge-cmd",
  prNumber: pr,
  repo,
  quote: `gh pr merge ${pr}`,
  mergeOk: 1,
});
const launch = (repo: string | null, prNumber: number | null = null, sec = 0): LedgerReview => ({
  toolUseId: "tu_r",
  sessionId: "s1",
  timestamp: at(sec),
  prNumber,
  repo,
  project: MIMIR,
  agentId: "ag1",
  findingsCount: 2,
  empirical: true,
  verdictQuote: "Verdict: 2 findings",
  hasVerdict: true,
});
const ledger = (over: Partial<LedgerInput>) =>
  buildPipelineLedger({
    merges: [],
    gates: [],
    reviewTyped: [],
    reviews: [],
    confirms: [],
    campaignSessions: new Set(),
    repoUrls: { [MIMIR]: "RuneLind/mimir" },
    ...over,
  });
const reviewed = (l: ReturnType<typeof ledger>) => l.merges.filter((m) => m.reviewed).map((m) => m.prNumber);
const clockCredits = (l: ReturnType<typeof ledger>) => l.merges.reduce((c, m) => c + (m.review.placedBy.clock ?? 0), 0);

/** One `Agent` launch through the real extractor. */
const launchEvents = (prompt: string, type = "code-reviewer"): PipelineEvent[] =>
  pipelineEventsFromEntry(
    {
      type: "assistant",
      uuid: "u-l",
      sessionId: "s1",
      timestamp: at(0),
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu_l", name: "Agent", input: { subagent_type: type, prompt } }],
      },
    },
    { sourceFile: "main", isProjectRoot: () => false, fallbackProject: MIMIR, host: "h" },
    newPipelineScanState(),
  );
const launched = (prompt: string) =>
  launchEvents(prompt)
    .filter((e) => e.kind === "review-launch")
    .map((e) => [e.prNumber, e.repo]);

/** The stored launches of a brief, as the ledger's input. */
const asReviews = (prompt: string, sec = 0): LedgerReview[] =>
  launchEvents(prompt)
    .filter((e) => e.kind === "review-launch")
    .map((e, k) => ({ ...launch(e.repo ?? null, e.prNumber ?? null, sec), seq: k, quote: prompt }));

describe("R17-3: a target naming no head branch credits no merge", () => {
  const NO_MERGE = [
    ["a short commit", "RuneLind/mimir@31b748c"],
    ["uncommitted work", "RuneLind/mimir@uncommitted"],
    ["a no-remote repo's feature branch", "local/mimir@feat-x"],
  ] as const;

  test.each(NO_MERGE)("%s: no credit on the session's next merge of that repo", (_name, target) => {
    const l = ledger({ merges: [merged(5178, 11)], reviews: [launch(`=${target}`)] });
    expect(reviewed(l)).toEqual([]);
    expect(clockCredits(l)).toBe(0);
  });

  test.each(NO_MERGE)("%s: no credit on a merge 400 s before the launch", (_name, target) => {
    const l = ledger({ merges: [merged(-400, 11)], reviews: [launch(`=${target}`)] });
    expect(reviewed(l)).toEqual([]);
  });

  test("`local/` in any case, whatever the repo resolves to and whatever head names the branch", () => {
    const heads: PrHeadRef[] = [{ repo: MIMIR, prNumber: 11, headRef: "feat-x", mergedAt: at(600) }];
    const pr = branchTargetPr(heads, () => MIMIR, (r) => r, T0 + 3600_000);
    for (const t of ["local/mimir@feat-x", "LOCAL/mimir@feat-x", "Local/mimir@feat-x"]) expect(pr(t, T0)).toBeUndefined();
  });

  // THE STATE SPACE (class check, #282): what heads say about the target's ref ×
  // what kind of ref it is. A clock pick, merge #11 in the launch's session, is in
  // every row and never changes the answer.
  const DAY = 86_400;
  const NOW = 3600;
  const HEADS: [string, (ref: string) => PrHeadRef[], number | null][] = [
    ["a merged head in reach", (r) => [{ repo: MIMIR, prNumber: 20, headRef: r, mergedAt: at(600) }], 20],
    ["a merged head past the reach", (r) => [{ repo: MIMIR, prNumber: 20, headRef: r, mergedAt: at(30 * DAY) }], null],
    ["a stale open head", (r) => [{ repo: MIMIR, prNumber: 20, headRef: r, mergedAt: null, seenAt: at(-30 * DAY) }], null],
  ];
  const REFS = ["feat-x"];
  for (const ref of REFS) {
    for (const [name, heads, want] of HEADS) {
      test(`@${ref}, ${name} → ${want === null ? "nothing" : `#${want}`}`, () => {
        const pr = branchTargetPr(heads(ref), (t) => (t === "RuneLind/mimir" ? MIMIR : undefined), (r) => r, T0 + NOW * 1000);
        expect(pr(`RuneLind/mimir@${ref}`, T0)?.prNumber ?? null).toBe(want);
      });
      test(`the ledger credits the same for @${ref}, ${name}, with the clock's pick at hand`, () => {
        const merges = want === null ? [merged(600, 11)] : [merged(600, 11), merged(700, want)];
        const l = ledger({ merges, prHeads: heads(ref), nowIso: at(NOW), reviews: [launch(`=RuneLind/mimir@${ref}`)] });
        expect(reviewed(l)).toEqual(want === null ? [] : [want]);
        expect(clockCredits(l)).toBe(0);
      });
    }
  }

  test("a head credits its own repo's row when the session merged the same number in another repo", () => {
    const heads: PrHeadRef[] = [{ repo: MIMIR, prNumber: 77, headRef: "feat-x", mergedAt: at(600) }];
    const l = ledger({
      merges: [merged(300, 77, "/Users/x/huginn"), merged(600, 77)],
      prHeads: heads,
      reviews: [launch("=RuneLind/mimir@feat-x")],
    });
    expect(l.merges.filter((m) => m.reviewed).map((m) => m.repo)).toEqual([MIMIR]);
  });

  test("an unresolved repo credits nothing, whatever its heads say", () => {
    const heads: PrHeadRef[] = [{ repo: MIMIR, prNumber: 20, headRef: "feat-x", mergedAt: at(600) }];
    expect(branchTargetPr(heads, () => undefined, (r) => r, T0 + 3600_000)("nobody/nothing@feat-x", T0)).toBeUndefined();
  });

  test("a PR URL beside a commit target still credits that PR, and only by the URL", () => {
    const brief = "Review target: RuneLind/mimir@31b748c\nReview target: https://github.com/RuneLind/mimir/pull/11\n\nReview.";
    const l = ledger({ merges: [merged(600, 11), merged(1200, 12)], reviews: asReviews(brief) });
    expect(reviewed(l)).toEqual([11]);
    expect(clockCredits(l)).toBe(0);
  });
});

describe("fix round 1 batch 1: every spelling that names no head, and /code-review's arguments", () => {
  test.each([
    "RuneLind/mimir@develop",
    "RuneLind/mimir@origin/main",
    "RuneLind/mimir@Uncommitted",
  ])("%s takes no merge", (target) => {
    const l = ledger({ merges: [merged(600, 11)], reviews: [launch(`=${target}`)] });
    expect(reviewed(l)).toEqual([]);
    expect(clockCredits(l)).toBe(0);
  });

  test.each([
    ["a commit", "high Review target: RuneLind/mimir@31b748c"],
    ["an owner-less line", "high Review target: meadow-kode-wiki@main"],
    ["a bare number on the line, which a launch reads as malformed too", "high Review target: #12"],
  ])("/code-review args, a target block with %s: declares nothing, opening no prose", (_name, args) => {
    expect(codeReviewArgsTarget(args)).toEqual({ kind: "none" });
  });

  const URL = "https://github.com/RuneLind/mimir/pull/11";
  test.each([
    ["on the target line", `high Review target: ${URL}`],
    ["after a malformed line", `high Review target: meadow-kode-wiki@main\nsee ${URL}`],
    ["with no label", `high ${URL}`],
  ])("/code-review args, a PR URL %s wins", (_name, args) => {
    expect(codeReviewArgsTarget(args)).toEqual({ kind: "prs", prs: [{ pr: 11, repo: "RuneLind/mimir" }] });
  });

  // THE STATE SPACE (class check, round 3): every block shape × every later ref.
  // A block that PARSED says what was reviewed, so nothing later overrides it; one
  // that parsed to nothing lets a strong ref stand, since `/code-review` takes its
  // PR as an argument; no block keeps the ruled free-text path.
  const BLOCKS = [
    ["a PR line", "Review target: https://github.com/o/r/pull/7", "pr"],
    ["a commit line", "Review target: o/r@31b748c", "parsed"],
    ["an owner-less line", "Review target: r@main", "unparsed"],
  ] as const;
  const LATER = [
    ["nothing later", "", "none"],
    ["a later URL", "see https://github.com/a/b/pull/9", "strong"],
    ["a later bare ref", "see #9", "weak"],
  ] as const;
  const KEPT = ["a PR line + nothing later", "a commit line + a later URL", "an owner-less line + a later bare ref"];
  const expected = (block: string, later: string): string => {
    if (block === "pr") return "7";
    if (block === "parsed") return "none";
    if (later === "strong") return "9";
    if (block === "unparsed") return "none";
    return later === "weak" ? "9" : "clock";
  };
  const read = (args: string) => {
    const t = codeReviewArgsTarget(args);
    return t.kind === "prs" ? t.prs.map((p) => p.pr).join(",") : t.kind;
  };
  for (const [bn, block, bk] of BLOCKS) {
    for (const [ln, later, lk] of LATER) {
      if (!KEPT.includes(`${bn} + ${ln}`)) continue;
      test(`/code-review args: ${bn} + ${ln} → ${expected(bk, lk)}`, () => {
        expect(read(`high ${[block, later].filter(Boolean).join("\n")}`)).toBe(expected(bk, lk));
      });
    }
  }

  test.each([
    ["no target at all", "high"],
    ["a range, a real corpus call", "high a2b641e..c9a5cb2"],
  ])("/code-review args with no label keep the clock ruled 2026-10-03: %s", (_name, args) => {
    expect(codeReviewArgsTarget(args)).toEqual({ kind: "clock" });
  });

  test("/code-review args with no label keep the prose rules", () => {
    expect(codeReviewArgsTarget("high the diff for #632")).toMatchObject({ kind: "prs" });
    expect(codeReviewArgsTarget("high meadow-kode-wiki@main fix #12")).toMatchObject({ kind: "prs" });
  });

  const skillEvent = (over: Partial<LedgerEvent>): LedgerEvent => ({
    host: "macpro",
    sessionId: "s1",
    uuid: "u-skill",
    toolUseId: "tu_skill",
    seq: 0,
    timestamp: at(0),
    project: MIMIR,
    kind: "review-skill",
    prNumber: null,
    repo: null,
    quote: "/code-review",
    ...over,
  });
  const typedEvents = (typed: string): LedgerEvent[] =>
    pipelineEventsFromEntry(
      { type: "user", uuid: "u-t", sessionId: "s1", timestamp: at(0), message: { role: "user", content: typed } },
      { sourceFile: "main", isProjectRoot: () => false, fallbackProject: MIMIR, host: "h" },
      newPipelineScanState(),
    )
      .filter((e) => e.kind === "review-typed")
      .map((e) => skillEvent({ ...e, kind: "review-typed", uuid: "u-t", toolUseId: "", seq: e.seq ?? 0, prNumber: e.prNumber ?? null, repo: e.repo ?? null }));

  test("a typed run declaring nothing is stored and credits nothing", () => {
    const events = typedEvents("/code-review high Review target: RuneLind/mimir@31b748c");
    expect(events).toHaveLength(1);
    const l = ledger({ merges: [merged(600, 11)], reviewTyped: events });
    expect(reviewed(l)).toEqual([]);
    expect(clockCredits(l)).toBe(0);
  });

  test("a model-run declaring nothing credits nothing, and neither does its fork's verdict", () => {
    const orphan: LedgerReview = { ...launch(null), toolUseId: "", parentAgentId: "ag-run", agentId: "ag-fork" };
    const l = ledger({
      merges: [merged(600, 11)],
      reviewSkill: [skillEvent({ agentId: "ag-run" })],
      reviewSkillTargets: [skillEvent({ kind: "review-skill-target", repo: TARGET_DECLARES_NOTHING })],
      reviews: [orphan],
    });
    expect(reviewed(l)).toEqual([]);
    expect(clockCredits(l)).toBe(0);
  });

  test("a typed run's fork, declaring nothing, credits nothing", () => {
    const orphan: LedgerReview = { ...launch(null, null, 5), toolUseId: "", agentId: "ag-fork" };
    const fork = skillEvent({ kind: "review-fork", toolUseId: "ag-fork", timestamp: at(1) });
    const l = ledger({
      merges: [merged(600, 11)],
      reviewTyped: typedEvents("/code-review high Review target: RuneLind/mimir@main"),
      reviewForks: [fork],
      reviews: [orphan],
    });
    expect(reviewed(l)).toEqual([]);
    expect(clockCredits(l)).toBe(0);
  });

  test("the extractor stores a model-run declaring nothing, and no target at all for one with no target", () => {
    const skill = (args: string) =>
      pipelineEventsFromEntry(
        {
          type: "assistant",
          uuid: "u-s",
          sessionId: "s1",
          timestamp: at(0),
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "tu_s", name: "Skill", input: { skill: "code-review", args } }],
          },
        },
        { sourceFile: "main", isProjectRoot: () => false, fallbackProject: MIMIR, host: "h" },
        newPipelineScanState(),
      )
        .filter((e) => e.kind === "review-skill-target")
        .map((e) => [e.toolUseId, e.prNumber ?? null, e.repo]);
    expect(skill("high Review target: RuneLind/mimir@31b748c")).toEqual([["tu_s", null, TARGET_DECLARES_NOTHING]]);
    expect(skill("high")).toEqual([]);
  });

  test("a typed run with no target still takes the clock", () => {
    const l = ledger({ merges: [merged(600, 11)], reviewTyped: typedEvents("/code-review high") });
    expect(reviewed(l)).toEqual([11]);
  });
});

describe("R17-3: a target line that parses to nothing reaches neither the clock nor the prose", () => {
  const OWNERLESS = "Review target: meadow-kode-wiki@main (uncommitted working-tree edit to wiki pages)\n\nAdversarial verify of how-we-build-1 fix round 1.";
  test.each([
    ["an owner-less branch", OWNERLESS],
    ["the unfilled template", "Review target: <PR URL>\n\nReview muninn #5."],
    ["free text", "Review target: the local branch\nReview muninn #5."],
  ])("%s: one launch declaring nothing, and no credit", (_name, brief) => {
    expect(launched(brief)).toEqual([[null, "="]]);
    expect(launchEvents(brief).filter((e) => e.kind === "review-target-malformed")).toHaveLength(1);
    const l = ledger({ merges: [merged(600, 11), merged(1200, 799)], reviews: asReviews(brief) });
    expect(reviewed(l)).toEqual([]);
    expect(clockCredits(l)).toBe(0);
  });

  test("one parsed line among malformed ones stands alone: the malformed line opens nothing", () => {
    const brief = "Review target: meadow-kode-wiki@genre-pictures-sweep\nReview target: https://github.com/RuneLind/mimir/pull/11\n\nCompare with #799.";
    expect(launched(brief)).toEqual([[11, "=RuneLind/mimir"]]);
    expect(launchEvents(brief).filter((e) => e.kind === "review-target-malformed")).toHaveLength(1);
  });

  test("a brief with no target block keeps the prose rules and the clock", () => {
    expect(launched("Review muninn #5 for the reader.")).toEqual([[5, "muninn"]]);
    const noRefs = "Review the wiki edit for accuracy.";
    expect(launched(noRefs)).toEqual([[null, null]]);
    expect(reviewed(ledger({ merges: [merged(600, 11)], reviews: asReviews(noRefs) }))).toEqual([11]);
  });

  test("a target line further down is no block: the prose rules still run", () => {
    expect(launched("Review muninn #5.\n\nReview target: <PR URL>")).toEqual([[5, "muninn"]]);
  });
});

describe("D2: `page correction` as a verify line's disposition", () => {
  const LINE = "verify pass (how-we-build-1 fix round 1, 14 items): 5 findings, 2 defects (2 injected) — no test surface: documentation — page correction";
  const sv = (quote: string, s: number, sessionId = "s1") => ({ sessionId, quote, timestamp: at(s) });
  const compliance = (events: ReturnType<typeof sv>[]) =>
    ledger({ verifyEvents: events, sinceIso: at(-3600) }).compliance;

  test.each([
    ["the mandated shape", LINE],
    ["0f97a4fd's semicolon", "verify pass (round17-page fix round 3, 6 items): 7 findings, 6 defects (5 injected) — red→green 0/0 — no test surface: documentation; page correction, deferred"],
    ["past the stored disposition's 60 characters", LINE.replace("no test surface: documentation", `no test surface: documentation, every claim read against ${"x".repeat(40)}`)],
  ])("reads %s", (_name, line) => {
    expect(parseVerifyStatements(line)[0]!.pageCorrection).toBe(true);
  });

  test.each([
    ["no tag", "verify pass (how-we-build-1 fix round 1, 3 items): 5 findings, 2 defects (2 injected) — red→green 3/3 — patched"],
    ["a denial", LINE.replace("— page correction", "— not a page correction")],
    ["the words on the next line", `${LINE.replace("— page correction", "— patched")}\n— page correction`],
  ])("does not read %s", (_name, line) => {
    expect(parseVerifyStatements(line)[0]!.pageCorrection).toBeUndefined();
  });

  test("the rounds count apart: out of ΣK, ΣI and both breakdowns, in every per-round count", () => {
    const c = compliance([
      sv(LINE, 0),
      sv("verify pass (P3 fix round 1, 3 items): 4 findings, 1 defects (1 injected) — red→green 3/3 — patched", 100),
    ]);
    expect([c.verifyPageCorrectionRounds, c.verifyPageCorrectionItems, c.verifyPageCorrectionInjected]).toEqual([1, 14, 2]);
    expect([c.verifyItemRounds, c.verifyItemsSum, c.verifyInjectedSum]).toEqual([1, 3, 1]);
    expect(c.verifyByBatch.reduce((k, b) => k + b.items, 0)).toBe(3);
    expect(c.verifyByItems.reduce((k, b) => k + b.items, 0)).toBe(3);
    expect(c.verifyByItems.find((b) => b.bucket === "7+")!.rounds).toBe(0);
    expect([c.verifyRounds, c.verifyWithDefectSlot, c.verifyWithInjectedSlot, c.verifyInjectedRounds]).toEqual([2, 2, 2, 2]);
  });

  test("round 2 of a sweep, untagged, counts as any round does", () => {
    const c = compliance([
      sv(LINE, 0),
      sv("verify pass (how-we-build-1 fix round 2, 2 items): 1 findings, 1 defects (1 injected) — no test surface: documentation — patched", 100),
    ]);
    expect(c.verifyPageCorrectionRounds).toBe(1);
    expect([c.verifyItemsSum, c.verifyInjectedSum]).toEqual([2, 1]);
  });

  const RESTATED = "verify pass (how-we-build-1 fix round 1, 14 items): 5 findings, 2 defects (2 injected) — closed";
  test.each([
    ["tagged, then an untagged restatement", [LINE, RESTATED]],
    ["untagged, then a tagged restatement", [RESTATED, LINE]],
  ])("the dedup keeps the tag: %s", (_name, [a, b]) => {
    const events = [sv(a!, 0), sv(b!, 600)];
    const { rounds } = dedupVerifyStatements(events, []);
    expect(rounds).toHaveLength(1);
    expect(rounds[0]!.pageCorrection).toBe(true);
    expect(compliance(events).verifyItemsSum).toBe(0);
  });

  test("...on an unscoped key too, and a line of another tally is another round", () => {
    const tagged = "verify pass (fix round 1, 14 items): 5 findings, 2 defects (2 injected) — page correction";
    const restated = "verify pass (fix round 1, 14 items): 5 findings, 2 defects (2 injected) — closed";
    expect(dedupVerifyStatements([sv(tagged, 0), sv(restated, 60)], []).rounds.map((r) => r.pageCorrection)).toEqual([true]);
    const other = "verify pass (how-we-build-1 fix round 1, 14 items): 4 findings, 1 defects (1 injected) — closed";
    expect(dedupVerifyStatements([sv(LINE, 0), sv(other, 60)], []).rounds.map((r) => r.pageCorrection ?? false)).toEqual([true, false]);
  });

  test("a skip stays untagged, and a line stating no K or no I still counts its round", () => {
    expect(parseVerifyStatements("verify pass skipped (how-we-build-1 fix round 1, 14 items): page correction")[0]!.pageCorrection).toBeUndefined();
    const c = compliance([sv("verify pass (how-we-build-1 fix round 1): 5 findings, 2 defects — page correction", 0)]);
    expect([c.verifyPageCorrectionRounds, c.verifyPageCorrectionItems, c.verifyPageCorrectionInjected]).toEqual([1, 0, 0]);
  });

  test("the report states them on their own row", () => {
    const l = ledger({ verifyEvents: [sv(LINE, 0)], sinceIso: at(-3600) });
    const md = renderPipelineMarkdown(l, { generatedAt: at(0), sinceIso: at(-3600), configPath: null, dbPath: "x", refresh: null });
    expect(md).toContain("| ...page corrections, outside ΣI over ΣK | 1 | | 2 injected over 14 claims |");
  });
});
