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
const minted = (kind: "class-check" | "rebuild-check", text: string) => {
  const row = mint(text).find((e) => e.kind === kind);
  return row ? lg.parseFixLoopStatement(kind, row.quote) : null;
};

describe("item 1: a scope with no digit is WEAK and keys like no scope", () => {
  test.each([
    ["verify pass (the fix round 1, 3 items)", "the"],
    ["verify pass (closing fix round 2, 3 items)", "closing"],
    ["verify pass (follow-up fix round 1)", "follow-up"],
  ])("%p mints, scope kept for display", (head, scope) => {
    const text = `${head}: 2 findings, 1 defect (0 injected) — red→green 1/1 — fixing`;
    expect(mint(text).some((e) => e.kind === "gate-verify")).toBe(true);
    expect(lg.parseVerifyStatements(text)[0]?.scope).toBe(scope);
  });

  test.each([
    "verify pass (skipped fix round 2, 2 items)",
    "verify pass (never fix round 1, 2 items)",
    "verify pass (no fix round 1, 2 items)",
    "verify pass (not-run fix round 1)",
    "verify pass (no-op fix round 1)",
  ])(
    "a negation still mints nothing: %p",
    (head) => {
      expect(lg.parseVerifyStatements(`${head}: 2 findings, 1 defect — fixing`)).toEqual([]);
    },
  );

  test("two weak names, one round and one tally: one round", () => {
    expect(rounds([sv(line("follow-up "), 0), sv(line("post-merge "), 30)])).toBe(1);
  });
  test("a letter campaign index `PR A` is weak too", () => {
    expect(rounds([sv(line("PR A "), 0), sv(line("PR B "), 30)])).toBe(1);
  });
  test.each([
    ["strong first", "P3 ", "follow-up "],
    ["weak first", "follow-up ", "P3 "],
  ])("weak and strong, one tally (%s): two slices, two rounds", (_, a, b) => {
    expect(rounds([sv(line(a), 0), sv(line(b), 30)])).toBe(2);
  });
  test.each([
    ["unscoped first", "", "follow-up "],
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
  test("34e229d1's shape: two weak slices with different tallies stay two", () => {
    expect(rounds([sv(line("plan-card ", 4, 1), 0), sv(line("orientation-cost ", 3, 2), 30)])).toBe(2);
  });
});

describe("item 2: `PR#250` and `claude-usage#250` key like their spaced spellings", () => {
  test.each([
    ["pr#250", "#250"],
    ["claude-usage#250", "claude-usage#250"],
    ["claude-usage pr#250", "claude-usage#250"],
    ["claude-usage pr #250", "claude-usage#250"],
  ])("%p keys as %p", (scope, key) => {
    expect(lg.normalizeVerifyScope(scope)).toBe(key);
  });
  test("`claude-usage#250` + `claude-usage #250`: one round", () => {
    expect(rounds([sv(line("claude-usage#250 "), 0), sv(line("claude-usage #250 "), 30)])).toBe(1);
  });
  test("`PR#250` + `#250` + `claude-usage PR 250`: one round", () => {
    expect(
      rounds([sv(line("PR#250 "), 0), sv(line("#250 "), 30), sv(line("claude-usage PR 250 "), 60)]),
    ).toBe(1);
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
    ["P2 ", [0, 0]],
    ["P1 ", [1, 0]],
    ["#41 ", [0, 0]],
    ["#40 ", [1, 0]],
    ["follow-up ", [0, 1]],
    ["", [0, 1]],
  ])("a fix round scoped %p before merge #40 (PR 1/3): [missing, unmatched] %p", (scope, want) => {
    expect(both([m40], [], [sv(line(scope), -600)])).toEqual(want);
  });
  test("an unscoped round before the session's previous campaign merge is not #40's", () => {
    expect(both([merge(-300, 39, 1), merge(0, 40, 2)], [], [sv(line(""), -600)])).toEqual([0, 0]);
    expect(both([merge(-300, 39, 1), merge(0, 40, 2)], [], [sv(line(""), -100)])).toEqual([0, 1]);
  });
  // v30 retired the "another PR in flight" premise: an unscoped round is
  // unmatched for #40 with or without one, never #40's own fix round.
  test("an unscoped round reads unmatched for #40, with or without another PR's round in flight", () => {
    expect(both([m40], [], [sv(line(""), -600)])).toEqual([0, 1]);
    expect(both([m40], [], [sv(line(""), -600), sv(line("#41 "), -500)])).toEqual([0, 1]);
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
  test("...and a verify launch on another PR beside it changes nothing", () => {
    const other = launch(-500, "Review target: https://github.com/RuneLind/x/pull/41\n\n");
    expect(both([m40], [], [sv(line(""), -600)])).toEqual([0, 1]);
    expect(both([m40], [other], [sv(line(""), -600)])).toEqual([0, 1]);
  });
  test("a targetless verify launch is unmatched evidence, and only after the previous campaign merge", () => {
    const two = [merge(-300, 39, 1), merge(0, 40, 2)];
    expect(both(two, [launch(-600, "")], [])).toEqual([0, 0]);
    expect(both(two, [launch(-100, "")], [])).toEqual([0, 1]);
  });
});

describe("item 4: a hedge refuses a class check only when it governs the decision", () => {
  test("8f3ea723 2026-09-30T16:54: `would` hedges the round, not the deferral", () => {
    const text =
      "class check: a third round would still be on the same retry code. The cases that matter are now each tested: exit code (0 / 101 / other) × where the 403 appears (fatal line / warning line / none) × time left (≥10 s / <10 s). I'm deferring the two remaining nits (skip-log wording in a near-unreachable case, and the budget test's ~2 s timing margin) instead of patching them. Checking CI.";
    expect(minted("class-check", text)).toMatchObject({ round: 3, decision: "defer" });
  });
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

describe("cleanup: the flags read from the rule's landing commit", () => {
  const brief = "Review target: https://github.com/RuneLind/x/pull/12\n\nAdversarial verify of fix round 1 on #12.";
  const launch = (iso: string): LedgerReview => ({
    toolUseId: iso,
    sessionId: "s1",
    timestamp: iso,
    prNumber: 12,
    agentId: null,
    findingsCount: null,
    empirical: false,
    verdictQuote: "",
    hasVerdict: false,
    quote: brief,
  });
  test.each([
    ["2026-10-02T20:23:00.000Z", 0],
    ["2026-10-02T20:24:00.000Z", 1],
  ])("verify-unstated: a launch at %s gives %p flags (16b2888 landed 20:23:23Z)", (iso, n) => {
    expect(lg.silenceFlags([], [launch(iso)], [], []).length).toBe(n);
  });
  test.each([
    ["2026-09-03T11:10:00.000Z", 0],
    ["2026-09-03T11:11:00.000Z", 1],
  ])("rebuild-check-missing: a merge at %s gives %p flags (f1379d8 landed 11:10:25Z)", (iso, n) => {
    const m = {
      sessionId: "s1",
      timestamp: iso,
      prNumber: 40,
      campaignIndex: 1,
      gates: { "gate-campaign": {} } as unknown as Parameters<typeof lg.silenceFlags>[0][number]["gates"],
    };
    const v = { sessionId: "s1", timestamp: "2026-09-03T10:00:00.000Z", quote: line("P1 ") };
    expect(lg.silenceFlags([m], [], [v], []).length).toBe(n);
  });
});

describe("mutant pins the round-1 verify pass left alive", () => {
  test("a launch with no target is paired by no statement: unmatched (v30)", () => {
    const r: LedgerReview = {
      toolUseId: "a",
      sessionId: "s1",
      timestamp: at(0),
      prNumber: null,
      agentId: null,
      findingsCount: null,
      empirical: false,
      verdictQuote: "",
      hasVerdict: false,
      quote: "Adversarial verify of fix round 1. Scope: ONLY the fix diff.",
    };
    expect(lg.silenceFlags([], [r], [sv(line("x #13 "), 100)], []).map((f) => f.kind)).toEqual(["verify-unmatched"]);
  });

  test("the stored quote is the raw line when it re-reads alike", () => {
    const rows = mint("Class check: round 3 on the `quote()` seam — enumerating the state space.");
    expect(rows.find((e) => e.kind === "class-check")?.quote).toContain("`quote()`");
  });

  test("...else the normalized text, whitespace kept", () => {
    const gloss = `(${"a long gloss on the seam ".repeat(4)})`;
    const filler = Array.from({ length: 30 }, (_, i) => `note${i}`).join(" ");
    const text = `Class check, round 3 on the lexer seam ${gloss}: ${filler},  then more ${filler} ${gloss} so I'm enumerating the state space.`;
    expect(Buffer.byteLength(text)).toBeGreaterThan(512);
    const row = mint(text).find((e) => e.kind === "class-check");
    expect(row?.quote).toContain(",  then more");
    expect(row?.quote).toContain("(…)");
  });

  test("a branch after the items is the scope", () => {
    const [st] = lg.parseVerifyStatements(
      "verify pass (fix round 1, 2 items, RuneLind/x@feat-a): 1 finding, 0 defects (0 injected) — red→green 1/1 — ok",
    );
    expect(st?.scope).toBe("runelind/x@feat-a");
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
