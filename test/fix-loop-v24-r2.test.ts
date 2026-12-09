/**
 * MARKERS v24, FIX ROUND 2 — the five defects the round-1 verify pass of #248
 * found, and pins for the mutants it left alive. Reads every API through the
 * module namespace so the file loads at b01dcb2, where each defect test runs
 * red for the behaviour it names.
 */
import { describe, expect, test } from "bun:test";
import { newPipelineScanState, pipelineEventsFromEntry } from "../src/pipeline-markers";
import * as lg from "../src/pipeline-ledger";
import type { LedgerInput, LedgerReview } from "../src/pipeline-ledger";

const T0 = Date.parse("2026-10-03T12:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();

const ledger = (over: Partial<LedgerInput> = {}) =>
  lg.buildPipelineLedger({ merges: [], gates: [], reviewTyped: [], reviews: [], confirms: [], campaignSessions: new Set(), ...over });
const sv = (quote: string, sec: number, sessionId = "s1") => ({ sessionId, quote, timestamp: at(sec) });
const rounds = (verifyEvents: ReturnType<typeof sv>[]) => ledger({ verifyEvents }).compliance.verifyRounds;
const line = (scope: string, findings = 2, defects = 1) =>
  `verify pass (${scope}fix round 1): ${findings} findings, ${defects} defects (0 injected) — red→green 1/1 — fixing`;

const mint = (text: string) =>
  pipelineEventsFromEntry(
    {
      type: "assistant",
      uuid: "probe",
      timestamp: "2026-10-03T00:00:00.000Z",
      sessionId: "probe",
      message: { role: "assistant", content: [{ type: "text", text }] },
    },
    { sourceFile: "probe", isProjectRoot: () => false, fallbackProject: "p", host: "h" },
    newPipelineScanState(),
  );

describe("item 1: a scope with no digit is WEAK and keys like no scope", () => {
  test.each([
    ["verify pass (follow-up fix round 1)", "follow-up"],
  ])("%p mints, scope kept for display", (head, scope) => {
    const text = `${head}: 2 findings, 1 defect (0 injected) — red→green 1/1 — fixing`;
    expect(mint(text).some((e) => e.kind === "gate-verify")).toBe(true);
    expect(lg.parseVerifyStatements(text)[0]?.scope).toBe(scope);
  });

  test.each([
    ["strong first", "P3 ", "follow-up "],
    ["weak first", "follow-up ", "P3 "],
  ])("weak and strong, one tally (%s): two slices, two rounds", (_, a, b) => {
    expect(rounds([sv(line(a), 0), sv(line(b), 30)])).toBe(2);
  });
  test.each([
    ["weak first", "follow-up ", ""],
  ])("weak and unscoped, one tally (%s): one round", (_, a, b) => {
    expect(rounds([sv(line(a), 0), sv(line(b), 30)])).toBe(1);
  });
  test("a weak re-tally is a second round, not a correction", () => {
    expect(rounds([sv(line("follow-up ", 2, 1), 0), sv(line("follow-up ", 3, 2), 30)])).toBe(2);
  });
  // D7 (overnight ruling 2026-10-19): a strong re-tally is a second round too.
  test("a strong re-tally is a second round", () => {
    expect(rounds([sv(line("P3 ", 2, 1), 0), sv(line("P3 ", 3, 2), 30)])).toBe(2);
  });
  // D7 (v34): a strong scope takes no unscoped round, with or without a merge.
  test("a STRONG scope does not take an unscoped round, across a merge or not", () => {
    const l = ledger({
      merges: [
        {
          host: "mini", sessionId: "s1", uuid: "m1", toolUseId: "tm1", seq: 0, timestamp: at(15),
          project: "/repo", kind: "merge-cmd", prNumber: 10, repo: "/repo", quote: "gh pr merge 10", mergeOk: 1,
        },
      ],
      verifyEvents: [sv(line(""), 0), sv(line("P3 "), 30)],
    });
    expect(l.compliance.verifyRounds).toBe(2);
    expect(rounds([sv(line(""), 0), sv(line("P3 "), 30)])).toBe(2);
  });
});

describe("item 2: `PR#250` and `claude-usage#250` key like their spaced spellings", () => {
  test.each([
    ["claude-usage#250", "claude-usage#250"],
    ["claude-usage pr #250", "claude-usage#250"],
  ])("%p keys as %p", (scope, key) => {
    expect(lg.normalizeVerifyScope(scope)).toBe(key);
  });
});

describe("item 3: rebuild-check-missing counts only this PR's fix rounds", () => {
  type M = Parameters<typeof lg.silenceFlags>[0][number];
  const merge = (sec: number, pr: number, idx: number): M => ({
    sessionId: "s1",
    timestamp: at(sec),
    prNumber: pr,
    campaignIndex: idx,
    gates: { "gate-campaign": {} } as unknown as M["gates"],
  });
  // v30 (issue #251): [missing, unmatched] for #40 — a weak or unscoped line is
  // reported unmatched, never read as #40's fix round.
  const both = (merges: M[], reviews: LedgerReview[], verify: ReturnType<typeof sv>[]) => {
    const f = lg.silenceFlags(merges, reviews, verify, []).filter((x) => x.target === "#40");
    return [f.filter((x) => x.kind === "rebuild-check-missing").length, f.filter((x) => x.kind === "rebuild-unmatched").length];
  };
  const m40 = merge(0, 40, 1);

  test.each([
    ["P1 ", [1, 0]],
    ["#40 ", [1, 0]],
    ["follow-up ", [0, 1]],
  ])("a fix round scoped %p before merge #40 (PR 1/3): [missing, unmatched] %p", (scope, want) => {
    expect(both([m40], [], [sv(line(scope), -600)])).toEqual(want);
  });
  test("an unscoped round before the session's previous campaign merge is not #40's", () => {
    expect(both([merge(-300, 39, 1), merge(0, 40, 2)], [], [sv(line(""), -600)])).toEqual([0, 0]);
    expect(both([merge(-300, 39, 1), merge(0, 40, 2)], [], [sv(line(""), -100)])).toEqual([0, 1]);
  });
  const launch = (sec: number, target: string): LedgerReview => ({
    toolUseId: `l${sec}`,
    sessionId: "s1",
    timestamp: at(sec),
    prNumber: null,
    agentId: null,
    findingsCount: null,
    empirical: false,
    verdictQuote: "",
    hasVerdict: false,
    quote: `${target}Adversarial verify of fix round 1. Scope: ONLY the fix diff.`,
  });
  test("a targetless verify launch is unmatched evidence, and only after the previous campaign merge", () => {
    const two = [merge(-300, 39, 1), merge(0, 40, 2)];
    expect(both(two, [launch(-600, "")], [])).toEqual([0, 0]);
    expect(both(two, [launch(-100, "")], [])).toEqual([0, 1]);
  });
});

describe("item 4: a hedge refuses a class check only when it governs the decision", () => {
  test.each([
    "Class check: a third round on the lexer. If needed I'm deferring it.",
    "Class check: a third round on the lexer. I don't think so, I'm deferring.",
  ])("a hedge in the verb's sentence refuses: %p", (text) => {
    expect(lg.parseFixLoopStatement("class-check", text)).toBeNull();
  });
});

describe("item 5: a verify fan-out is one target, one round, 120 s from its first launch", () => {
  const URL_A = "https://github.com/RuneLind/x/pull/12";
  const review = (id: string, sec: number, round: number): LedgerReview => ({
    toolUseId: id,
    sessionId: "s1",
    timestamp: at(sec),
    prNumber: 12,
    agentId: null,
    findingsCount: null,
    empirical: false,
    verdictQuote: "",
    hasVerdict: false,
    quote: `Review target: ${URL_A}\n\nAdversarial verify of fix round ${round} on #12. Scope: ONLY the fix diff.`,
  });
  const flags = (reviews: LedgerReview[], verify: ReturnType<typeof sv>[]) =>
    lg.silenceFlags([], reviews, verify, []).filter((f) => f.kind === "verify-unstated").map((f) => f.timestamp);
  const stated = (round: number, sec: number) =>
    sv(`verify pass (fix round ${round}): 1 finding, 0 defects (0 injected) — red→green 1/1 — ok`, sec);

  test("four launches 100 s apart are two groups, not one", () => {
    const four = [0, 100, 200, 300].map((t, i) => review(`r${i}`, t, 1));
    expect(flags(four, [stated(1, 400)])).toEqual([at(0)]);
  });
  test("a round-1 and a round-2 launch 90 s apart, only round 2 stated: one flag", () => {
    expect(flags([review("a", 0, 1), review("b", 90, 2)], [stated(2, 300)])).toEqual([at(0)]);
  });
});

describe("mutant pins the round-1 verify pass left alive", () => {

  test("the stored quote is the raw line when it re-reads alike", () => {
    const rows = mint("Class check: round 3 on the `quote()` seam — enumerating the state space.");
    expect(rows.find((e) => e.kind === "class-check")?.quote).toContain("`quote()`");
  });

  test("a `#N` after the counts is not the rebuild check's PR", () => {
    expect(
      lg.parseFixLoopStatement("rebuild-check", "Rebuild check: PR 3 — 4 decisions, 0 slice-changing — patching; see #649.")?.target,
    ).toBe("#3");
  });

  test("replacing with no `with` is a patch, not an enumeration", () => {
    expect(lg.parseFixLoopStatement("class-check", "Class check: round 3 on the lexer — replacing the list parser.")?.decision).toBe(
      "patch",
    );
  });
});
