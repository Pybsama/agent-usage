// Round-14 R14-3, fix round 1 batch 2: the verdict-line shapes reviewers
// really write (V4), the quote a verdict-missing report stores (V10), and the
// launch openers the role family missed or wrongly admitted (V3). Since v35
// the role family is the frozen v34 classifier, read only for a Claude launch
// before `CLAUDE_REVIEWER_TYPE_CUTOFF` (ruling N4 revised); every brief it
// admits is no review after the cut-off (D6).
import { describe, expect, test } from "bun:test";
import { CLAUDE_REVIEWER_TYPE_CUTOFF, isReviewLaunch, parseVerdict } from "../src/pipeline-markers";

/** One minute before and exactly at the cut-off: pinned to the constant, not to a date. */
const PRE = { at: new Date(Date.parse(CLAUDE_REVIEWER_TYPE_CUTOFF) - 60_000).toISOString() };
const POST = { at: CLAUDE_REVIEWER_TYPE_CUTOFF };

const F = "```";
const count = (t: string) => parseVerdict(t)?.findingsCount ?? null;

describe("V4: a verdict-labelled line in the shapes reviewers write", () => {
  test.each<[string, number]>([
    ["**Verdict:** verify pass (https://github.com/RuneLind/muninn/pull/653 fix round 2, 6 items): 5 findings, 2 defects (1 injected)", 5],
    ["## Verdict: 3 findings — ran tests", 3],
    ["Verdict: **3** findings", 3],
  ])("%s", (t, n) => {
    expect(parseVerdict(t)).toMatchObject({ findingsCount: n, verdictMissing: false });
  });

  test.each([
    "The 1-arg sweep reported 60 defects.",
    "Verdict: approve with nits.",
  ])("no count on a verdict-labelled line stays verdict-missing: %s", (t) => {
    expect(parseVerdict(t)).toMatchObject({ findingsCount: null, verdictMissing: true });
  });

  test("a fenced or quoted line never counts, and the last accepted line still wins", () => {
    expect(count(`Verdict: 2 findings — ran\n\n${F}\nVerdict: 9 findings\n${F}`)).toBe(2);
    expect(count(`Verdict: 7 findings — draft\nVerdict: 2 findings — ran\n~~~\nVerdict: 9 findings\n~~~`)).toBe(2);
    expect(count(`Report.\n${F}text\nVerdict: 9 findings — ran\n${F}`)).toBeNull();
    expect(count("Report.\n> Verdict: 9 findings — ran")).toBeNull();
    expect(count(`## Verdict\n${F}\n4 findings\n${F}`)).toBeNull();
    expect(count("## Verdict\n> 4 findings")).toBeNull();
    // The heading's NEXT non-empty line is the fence or the quote, not what follows it.
    expect(count(`## Verdict\n${F}\n4 findings\n${F}\n5 findings`)).toBeNull();
    expect(count("## Verdict\n> 4 findings\n5 findings")).toBeNull();
    // An opener that never closes fences only itself: abaf5951's report nests
    // a ```ts block in a ``` block, closing early and leaving a stray opener.
    expect(count(`${F}\nouter\n${F}ts\nconst x = 1;\n${F}\n</Callout>\n${F}\n\n**Verdict: 7 findings (2 major).**`)).toBe(7);
    expect(count(`${F}x\n${F}y\n\nVerdict: 4 findings — ran`)).toBe(4);
    // ...and a narrower block after it still closes and still fences.
    expect(count(`${F}\`x\nVerdict: 2 findings — ran\n${F}\nVerdict: 9 findings\n${F}`)).toBe(2);
  });
});

describe("V10: a verdict-missing report's quote is a prose line", () => {
  test.each<[string, string]>([
    ["## Findings\n1. a race\n]", "1. a race"],
    ["Quoted below.\n> a quoted line", "Quoted below."],
  ])("%#", (t, q) => {
    expect(parseVerdict(t)).toMatchObject({ findingsCount: null, verdictMissing: true, quote: q });
  });
});

describe("V3: launch openers (the frozen v34 classifier, before the cut-off; D6 after it)", () => {
  const T = "Review target: https://github.com/x/y/pull/3\n\n";
  test.each<[string, string]>([
    ["general-purpose", "You are a fresh reviewer. Verify the fix round."],
    ["general", "Read-only review with an EMPIRICAL angle — execute the changed code."],
    ["general-purpose", "Review this PR for correctness bugs: https://github.com/x/y/pull/3"],
  ])("a review: %s %s", (type, brief) => {
    expect(isReviewLaunch(type, T + brief, PRE)).toBe(true);
    expect(isReviewLaunch(type, T + brief, POST)).toBe(false);
  });

  test.each([
    "Code-review fix round 1: apply findings F1 and F2.",
    "Code reviewer brief. Fix round 1: implement the findings and push.",
    "You are the code reviewer's fixer: fix the three findings.",
  ])("not a review: %s", (brief) => {
    expect(isReviewLaunch("general-purpose", T + brief, PRE)).toBe(false);
  });

  test("a reviewer told not to apply findings is still a review", () => {
    expect(isReviewLaunch("general-purpose", `${T}You are a fresh reviewer. Do NOT apply the findings; report only.`, PRE)).toBe(true);
    expect(isReviewLaunch("general-purpose", `${T}You are a fresh reviewer. Do NOT apply the findings; report only.`, POST)).toBe(false);
  });

  test("a review imperative whose object is a PR URL needs no target block", () => {
    expect(isReviewLaunch("general-purpose", "Review this PR for correctness bugs: https://github.com/x/y/pull/3", PRE)).toBe(true);
    expect(isReviewLaunch("general-purpose", "Review this PR for correctness bugs: https://github.com/x/y/pull/3", POST)).toBe(false);
  });

  test("a possessive is not the role", () => {
    expect(isReviewLaunch("general-purpose", `${T}You are the reviewer's assistant. Summarize the report.`, PRE)).toBe(false);
  });

  test("without a target block, a bare role noun is no review (plan-review-loop's opener)", () => {
    expect(isReviewLaunch("general-purpose", "You are an independent, skeptical reviewer. You have NO prior context on this plan.", PRE)).toBe(false);
  });
});

// Fix round 2, batch 2: the findings veto reads the brief's task, not what it
// describes (C1); a contraction is a negation (C2); a review opener and a role
// noun count only as the brief's opening (C3).
describe("fix round 2: the findings veto and the opener read the brief's opening (frozen v34, before the cut-off)", () => {
  const T = "Review target: https://github.com/x/y/pull/5\n\n";
  test.each([
    "Code review of PR #5 (diff at /tmp/x.diff). The round was meant to fix F2 and F3; check it did.",
    "You are a fresh reviewer. Don't apply the findings; report only.",
  ])("C1/C2, a review: %s", (brief) => {
    expect(isReviewLaunch("general-purpose", T + brief, PRE)).toBe(true);
    expect(isReviewLaunch("general-purpose", T + brief, POST)).toBe(false);
  });

  test.each([
    "Code-review fix round 1: apply findings F1 and F2.",
    "Implement fix round 1 on the branch.\n\nThe code review found two defects:",
    "You are the implementer for this code review. Push when done.",
  ])("C1/C3, not a review: %s", (brief) => {
    expect(isReviewLaunch("general-purpose", T + brief, PRE)).toBe(false);
  });

  test("a verify pass under a context paragraph is context, not the opening", () => {
    expect(isReviewLaunch("general-purpose", `${T}Context: the PR changes the parser.\n\nScoped verify pass of fix round 1.`, PRE)).toBe(false);
  });
});

// Fix round 2, batch 3: three verdict-grammar rules no test pinned (P2).
describe("fix round 2 batch 3: verdict-grammar pins", () => {
  test("a heading reads only its next non-empty line", () => {
    expect(parseVerdict("## Verdict\nAll good.\n\n3 findings — ran bun test")).toMatchObject({
      findingsCount: null,
      verdictMissing: true,
    });
  });

  test("a verify scope may hold one nested parenthesis pair", () => {
    expect(count("Verdict: verify pass (claude-usage #259 (fix round 2), 3 items): 2 findings, 0 defects (0 injected)")).toBe(2);
  });

  test.each([`${F}json\n[{"file": "a.ts"}]\n${F}`, `${F}\n[]\n${F}`, "[]"])(
    "a report with no quotable line is verdict-missing with an empty quote: %#",
    (t) => {
      expect(parseVerdict(t)).toEqual({ findingsCount: null, quote: "", verdictMissing: true });
    },
  );
});
