/**
 * MARKERS v34, fix round 2 batch 1 (PR #281): the re-run rule beats the batch
 * preference, `silenceFlags` keys a restatement on the dedup's scope key, and
 * the E4 openers make no review (ruling N7).
 */
import { describe, expect, test } from "bun:test";
import * as lg from "../src/pipeline-ledger";
import type { LedgerReview } from "../src/pipeline-ledger";
import { isReviewLaunch, isReviewLaunchPrompt } from "../src/pipeline-markers";

const T0 = Date.parse("2026-10-16T12:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const sec = (iso: string) => (Date.parse(iso) - T0) / 1000;
const sv = (quote: string, s: number) => ({ sessionId: "s1", quote, timestamp: at(s) });
let id = 0;
const launch = (s: number, quote: string): LedgerReview =>
  ({ toolUseId: `t${++id}`, sessionId: "s1", timestamp: at(s), quote }) as LedgerReview;
const flags = (reviews: LedgerReview[], lines: ReturnType<typeof sv>[]) =>
  lg.silenceFlags([], reviews, lines, []).map((f) => [f.kind, sec(f.timestamp)]);

describe("item 1: a restatement goes to a later re-run, whatever an older launch states", () => {
  test("an older batch-2 launch cannot take the restatement from a batchless re-run", () => {
    const T = "Review target: https://github.com/RuneLind/widget/pull/12\n\n";
    const reviews = [
      launch(0, `${T}Adversarial verify of fix round 1 batch 2 on #12.`), // never answered
      launch(2000, `${T}Adversarial verify of fix round 1 batch 2 on #12.`), // its re-run
      launch(4000, `${T}Adversarial verify of fix round 1 on #12.`), // a batchless re-run
    ];
    const line = "verify pass (#12 fix round 1 batch 2, 3 items): 4 findings, 1 defects (1 injected)";
    // The line answers the 2000 s re-run; its restatement after the 4000 s
    // re-run answers that one. Only the dead 0 s launch has no line.
    expect(flags(reviews, [sv(line, 2500), sv(line, 4500)])).toEqual([["verify-unstated", 0]]);
  });
});

describe("item 2: `#700` and `muninn #700` are one restatement key, as in the dedup", () => {
  test("the restatement answers the launch the first line answered", () => {
    const T = "Review target: https://github.com/RuneLind/muninn/pull/700\n\n";
    const reviews = [launch(0, `${T}Adversarial verify of fix round 1 on #700.`), launch(1000, `${T}Adversarial verify of fix round 1 on #700.`)];
    const lines = [
      sv("verify pass (#700 fix round 1, 3 items): 5 findings, 2 defects (1 injected)", 1200),
      sv("verify pass (muninn #700 fix round 1, 3 items): 5 findings — recap", 1300),
    ];
    expect(lg.dedupVerifyStatements(lines, []).rounds.length).toBe(1);
    expect(flags(reviews, lines)).toEqual([["verify-unstated", 0]]);
  });
});

describe("item 3 (ruling N7): the E4 openers count for silence flags only", () => {
  test.each([
    // opencode ses_f1e221c0, ses_f0e9a28b
    "You are a fresh verifier. Research only — do NOT edit files in the repo (you may copy to /tmp for mutation checks).",
    "You are a fresh verifier for a fix round. Do NOT edit, commit, stash or switch branches in the repo. Research and running tests only.",
  ])("`%s` gives no review credit, and a reviewer type's launch it opens is still a verify launch", (brief) => {
    expect(isReviewLaunchPrompt(brief)).toBe(false);
    expect(isReviewLaunch("general", brief)).toBe(false);
    // The type still makes the review, and the opener still opens a verify launch.
    expect(isReviewLaunch("code-reviewer", brief)).toBe(true);
    expect(flags([launch(0, `Review target: https://github.com/example-org/meadow-api/pull/3566\n\n${brief}`)], [])).toEqual([["verify-unstated", 0]]);
  });
});
