/**
 * MARKERS v24 — the fix loop, scoped (round-13 R13-5, issue #243, rulings
 * C1-C2 of 2026-10-06). The `#243` defect tests use only APIs that exist at
 * e9efdc7, so each one runs red there for the reason it names.
 */
import { describe, expect, test } from "bun:test";
import { newPipelineScanState, pipelineEventsFromEntry } from "../src/pipeline-markers";
import * as ledgerModule from "../src/pipeline-ledger";
import {
  buildPipelineLedger,
  parseFixLoopStatement,
  parseVerifyStatements,
  type LedgerEvent,
  type LedgerInput,
  type LedgerReview,
} from "../src/pipeline-ledger";

// Read off the namespace so this file still loads at e9efdc7, where the
// export does not exist: the #243 defect tests then fail for their own reason.
const silenceFlags: typeof ledgerModule.silenceFlags = (...a) => ledgerModule.silenceFlags(...a);

// After both silence flags' start dates (fix round 1): 2026-10-02 and 2026-09-03.
const T0 = Date.parse("2026-10-03T12:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();

let seq = 0;
function ev(kind: string, sec: number, over: Partial<LedgerEvent> = {}): LedgerEvent {
  seq++;
  return {
    host: "mini",
    sessionId: "s1",
    uuid: `u${seq}`,
    toolUseId: kind === "merge-cmd" ? `tu${seq}` : "",
    seq: 0,
    timestamp: at(sec),
    project: "/repo",
    kind,
    prNumber: null,
    repo: "/repo",
    quote: `${kind} quote ${seq}`,
    ...over,
  };
}
const merged = (sec: number, pr: number) => ev("merge-cmd", sec, { prNumber: pr, mergeOk: 1 });
const ledger = (over: Partial<LedgerInput> = {}) =>
  buildPipelineLedger({ merges: [], gates: [], reviewTyped: [], reviews: [], confirms: [], campaignSessions: new Set(), ...over });

/** The rows the extractor mints for one assistant text block. */
const mint = (text: string) =>
  pipelineEventsFromEntry(
    {
      type: "assistant",
      uuid: "probe",
      timestamp: "2026-10-01T00:00:00.000Z",
      sessionId: "probe",
      message: { role: "assistant", content: [{ type: "text", text }] },
    },
    { sourceFile: "probe", isProjectRoot: () => false, fallbackProject: "p", host: "h" },
    newPipelineScanState(),
  );
/** The class or rebuild check minted for `line`, re-read from its stored quote as the ledger reads it. */
const minted = (kind: "class-check" | "rebuild-check", line: string) => {
  const row = mint(line).find((e) => e.kind === kind);
  return row ? parseFixLoopStatement(kind, row.quote) : null;
};

describe("#243 defect 1: a closing recap mints no phantom round", () => {
  const sv = (quote: string, sec: number) => ({ sessionId: "s1", quote, timestamp: at(sec) });
  const a1 = "verify pass (fix round 1): 5 findings, 2 defects (1 injected) — red→green 2/2 — fixing";
  const a2 = "verify pass (fix round 2): 3 findings, 0 defects (0 injected) — red→green 1/1 — merging";
  const b1 = "verify pass (fix round 1): 4 findings, 1 defect (1 injected) — red→green 1/1 — merging";

  test("A r1, A r2, merge, B r1, merge, then a recap of all three: three rounds", () => {
    const l = ledger({
      merges: [merged(100, 10), merged(300, 11)],
      verifyEvents: [sv(a1, 0), sv(a2, 50), sv(b1, 200), sv(a1, 400), sv(a2, 400), sv(b1, 400)],
    });
    expect(l.compliance.verifyRounds).toBe(3);
  });

  test("...and scoped, the same recap is still three", () => {
    const s = (scope: string, line: string) => line.replace("(fix round", `(${scope} fix round`);
    const l = ledger({
      merges: [merged(100, 10), merged(300, 11)],
      verifyEvents: [
        sv(s("repo #10", a1), 0),
        sv(s("repo #10", a2), 50),
        sv(s("repo #11", b1), 200),
        sv(s("repo #10", a1), 400),
        sv(s("repo #10", a2), 400),
        sv(s("repo #11", b1), 400),
      ],
    });
    expect(l.compliance.verifyRounds).toBe(3);
  });
});

describe("#243 defect 2: a surface with a code span or parenthetical", () => {
  test.each([
    ["class check: round 3 on the `quote()` cut — enumerating the state space", ["quote", "cut"]],
    ["class check: round 3 on the `a: b` slot — enumerating the state space", ["a_b", "slot"]],
    ["class check: round 3 on the `x, y` pair — enumerating the state space", ["x_y", "pair"]],
    [
      "class check: round 3 on the slot rule (DECISION_SLOT) in the ledger — enumerating the state space",
      ["slot", "rule", "decision_slot", "ledger"],
    ],
  ] as const)("mints and reads: %p", (line, surface) => {
    const st = minted("class-check", line);
    expect(st).toMatchObject({ round: 3, decision: "enumerate" });
    expect(st!.surface).toEqual([...surface]);
  });

  test("a surface over 120 characters", () => {
    const surface = Array.from({ length: 16 }, (_, i) => `surfaceword${i}`).join(" ");
    expect(surface.length).toBeGreaterThan(120);
    const st = minted("class-check", `class check: round 3 on ${surface} — enumerating the state space`);
    expect(st).toMatchObject({ round: 3, decision: "enumerate" });
    expect(st!.surface).toHaveLength(16);
  });

  test("two code spans that differ are two surfaces", () => {
    const a = parseFixLoopStatement("class-check", "class check: round 3 on `quote()` — enumerating");
    const b = parseFixLoopStatement("class-check", "class check: round 3 on `slice()` — enumerating");
    expect(a!.surface).not.toEqual(b!.surface);
  });
});

describe("#243 defect 3: minted on the line, not on its 512-byte quote", () => {
  const gloss = `(${"g".repeat(380)})`;
  const clause = `, ${"c".repeat(100)}`;
  const line = `class check: round 3 on the lexer seam ${gloss}${clause} — enumerating the state space`;

  test("a statement whose verb lies past 512 bytes mints, and its stored quote re-reads", () => {
    expect(Buffer.byteLength(line)).toBeGreaterThan(512);
    expect(minted("class-check", line)).toMatchObject({ round: 3, decision: "enumerate" });
  });

  test("a rebuild check the same way", () => {
    const rb = `Rebuild check: PR 4 — 3 decisions, 0 slice-changing ${gloss}${clause} — patching.`;
    expect(minted("rebuild-check", rb)).toMatchObject({ decision: "patch", decisions: 3, sliceChanging: 0 });
  });
});

describe("#243 defect 4: D is the number directly before `decisions`", () => {
  test.each([
    ["Rebuild check: PR #594 has 4 decisions, 0 slice-changing — patching.", 4],
    ["Rebuild check: PR 626 round 2 declares 5 decisions, 0 slice-changing — patching.", 5],
    ["Rebuild check: P1 has 6 decisions, 0 slice-changing. I'm patching, not rebuilding.", 6],
    ["Rebuild check: PR 643 has 9 decisions, 0 slice-changing — patching.", 9],
  ] as const)("%p reads D = %p", (line, d) => {
    expect(minted("rebuild-check", line)?.decisions).toBe(d);
  });

  test("a number glued to a word or `#` is not D", () => {
    expect(parseFixLoopStatement("rebuild-check", "Rebuild check: PR #7 decisions recorded, 0 slice-changing — patching.")).toBeNull();
    expect(parseFixLoopStatement("rebuild-check", "Rebuild check: P7 decisions recorded, 0 slice-changing — patching.")).toBeNull();
  });

  test("so a restatement of one rebuild check folds", () => {
    const fx = (quote: string, sec: number) => ({ sessionId: "s1", kind: "rebuild-check" as const, quote, timestamp: at(sec) });
    const l = ledger({
      fixLoopEvents: [
        fx("Rebuild check: PR #594 has 4 decisions, 0 slice-changing — patching.", 0),
        fx("Rebuild check: PR #594 — 4 decisions, 0 slice-changing — patching.", 60),
      ],
    });
    expect(l.compliance.rebuildChecks).toBe(1);
  });
});

describe("v24: the scoped verify line (ruling C2)", () => {
  const one = (line: string) => {
    const s = parseVerifyStatements(line);
    expect(s).toHaveLength(1);
    return s[0]!;
  };

  test.each([
    ["verify pass (claude-usage #250 fix round 1, 3 items): 5 findings, 1 defect (1 injected) — red→green 3/3 — fixing", "claude-usage #250", 1, 3],
    ["verify pass (plan-card fix round 2, 2 items): 2 findings, 0 defects (0 injected) — red→green 2/2 — merging", "plan-card", 2, 2],
    ["verify pass (P3 fix round 1, 1 item): 1 finding, 0 defects (0 injected) — red→green 1/1 — merging", "p3", 1, 1],
  ] as const)("%p", (line, scope, round, items) => {
    expect(one(line)).toMatchObject({ skip: false, scope, round, items });
    expect(mint(line).map((e) => e.kind)).toContain("gate-verify");
  });

  test("the v23 shapes parse, scope and items null where unstated", () => {
    expect(one("verify pass (fix round 2): 4 findings, 2 defects (1 injected) — red→green 3/3 — merged.")).toMatchObject({
      scope: null,
      round: 2,
      items: null,
    });
    expect(one("verify pass (P8 fix round 2): 4 findings, 0 defects — red→green 3/3 — merged.")).toMatchObject({
      scope: "p8",
      round: 2,
      items: null,
    });
  });

  // Session 34e229d1's seven rounds v23 did not read.
  test.each([
    ["verify pass (class-check sweep, P1): 2 findings, 0 defects (0 injected) — red→green 0/0 — landing P1.", "p1", 3],
    ["verify pass (plan-card fix round 1): 26 findings, 6 defects (5 injected) — red→green 55/55 (1 existence) — fix round 2.", "plan-card", 1],
    ["verify pass (plan-card fix round 2): 10 findings, 3 defects (2 injected) — red→green 21/21 (2 existence) — class check.", "plan-card", 2],
    ["verify pass (orientation-cost fix round 2): 12 findings, 3 defects (3 injected) — red→green 87/87 — class check.", "orientation-cost", 2],
    ["verify pass (P3 class-check sweep, closing): 8 findings, 3 defects (3 injected) — red→green 8/8 — deferred.", "p3", 3],
    ["verify pass (plan-card class-check sweep, closing): 6 findings, 0 defects (0 injected) — red→green 6/6 — landing.", "plan-card", 3],
    ["verify pass (orientation-cost class-check sweep, closing): 6 findings, 2 defects (2 injected, both partial remedies) — red→green 57/57 — deferred.", "orientation-cost", 3],
  ] as const)("34e229d1: %p", (line, scope, round) => {
    expect(mint(line).map((e) => e.kind)).toContain("gate-verify");
    expect(one(line)).toMatchObject({ scope, round });
  });

  test.each([
    "verify pass (huginn fix round 1): 7 findings — red→green 24/24 (6 existence).",
    "verify pass (omitted fix round 2): 0 findings",
    "verify pass (rerun, later fix round 3): 0 findings",
    "verify pass (class-check sweep): pending",
  ])("a bare word with no items, or a promise, still mints nothing: %p", (line) => {
    expect(mint(line).map((e) => e.kind)).not.toContain("gate-verify");
  });

  test("any name scopes the round when the bracket states its items", () => {
    expect(one("verify pass (huginn fix round 1, 4 items): 7 findings, 0 defects (0 injected) — red→green 2/2 — ok")).toMatchObject({
      scope: "huginn",
      items: 4,
    });
  });

  // D7 (overnight ruling 2026-10-19): a scoped re-tally is a second round,
  // merge or none; only an identical tally restates it.
  test("a scoped re-tally is a second round", () => {
    const sv = (quote: string, sec: number) => ({ sessionId: "s1", quote, timestamp: at(sec) });
    const l = ledger({
      verifyEvents: [
        // A STRONG scope (fix round 2): a weak `plan-card` re-tally is two rounds.
        sv("verify pass (P3 fix round 1, 3 items): 5 findings, 2 defects (1 injected) — red→green 3/3 — fixing", 0),
        sv("verify pass (P3 fix round 1, 3 items): 5 findings, 1 defect (1 injected) — red→green 3/3 — fixing", 60),
      ],
    });
    expect(l.compliance.verifyRounds).toBe(2);
    expect(l.compliance.verifyDefectRounds).toBe(2);
    expect(l.compliance.verifyScoped).toBe(2);
    expect(l.compliance.verifyWithItems).toBe(2);
  });

  test("two slices that number their rounds alike are two rounds", () => {
    const sv = (quote: string, sec: number) => ({ sessionId: "s1", quote, timestamp: at(sec) });
    const l = ledger({
      verifyEvents: [
        // Two STRONG slices (fix round 2): a weak `plan-card` folds into `P3` at one tally.
        sv("verify pass (P4 fix round 1): 5 findings, 2 defects (1 injected) — red→green 3/3 — fixing", 0),
        sv("verify pass (P3 fix round 1): 5 findings, 2 defects (1 injected) — red→green 3/3 — fixing", 10),
      ],
    });
    expect(l.compliance.verifyRounds).toBe(2);
  });
});

describe("v24: the five class checks and the rebuild line v23 missed", () => {
  test.each([
    ["Class check, round 3 on `shell_words`/stdin: I'm enumerating the state space, not patching findings one by one.", 3, "enumerate"],
    [
      "Class check: a 4th behavior patch on `shell_words`/stdin is the round the rule forbids, so I'm deferring F1–F4 to follow-up.",
      4,
      "defer",
    ],
    // Fix round 1 (item 9): replacing the patches WITH a map is the enumeration.
    ["Class check (round 3 on the Makefile `REF` surface): I'm replacing the per-finding patches with a full map.", 3, "enumerate"],
    [
      "Class check, again: `make` gives too many ways around a guard. So I'm removing that surface instead of patching it a fourth time:",
      4,
      "rebuild",
    ],
    ["Klassesjekk runde 3: Dependabot-jobben er rettet i tre runder. Jeg slutter å lappe enkeltfunn og skriver kravlista.", 3, "enumerate"],
    ["Class check: a third fix round on the lexer — deferring to follow-up.", 3, "defer"],
  ] as const)("%p", (line, round, decision) => {
    expect(minted("class-check", line)).toMatchObject({ round, decision });
  });

  test("\"so any fix rounds patch it\" is patching (ef5fa7ab)", () => {
    const line =
      "Rebuild check: PR 643 has 9 decisions, 0 slice-changing (all are choices the corrected slice left open, plus the rebase onto main after #641 merged), so any fix rounds patch it.";
    expect(minted("rebuild-check", line)).toMatchObject({ decision: "patch", decisions: 9, sliceChanging: 0, target: "#643" });
  });

  test.each([
    // The mandate's own sentence, pasted: no subject, so no decision.
    "- **Class check at round 3:** at the third fix round touching the SAME surface, stop patching findings and state one line — enumerate the state space or defer to follow-up — then do that, not a fourth per-finding patch.",
    "Class check: not needed, only round 2; I'm patching.",
    "Class check, round 3 on the lexer: I'm not enumerating yet.",
    "Klassesjekken erstattet lappingen med en fullstendig kravliste.",
    "class check: round 3 on the lexer — enumeration of the state space comes later.",
    "Class check: I'm deferring the rest.",
  ])("states no decision: %p", (line) => {
    expect(minted("class-check", line)).toBeNull();
  });
});

describe("v24: issue #243's surviving mutants, pinned", () => {
  test.each([
    // DECISION_SLOT's `jeg` subject: a rebuild check has no subject-anywhere path.
    ["rebuild-check", "Rebuild check: PR 2 — 5 decisions, 0 slice-changing — jeg lapper resten.", { decision: "patch" }],
    // The slot's `[)\]]?` close: the counts end inside a bracket.
    ["rebuild-check", "Rebuild check: PR 2 (5 decisions, 0 slice-changing): patching.", { decision: "patch" }],
    ["rebuild-check", "Rebuild check: PR 2 [5 decisions, 0 slice-changing]: patching.", { decision: "patch" }],
    ["class-check", "class check: runde 3 på lekseren — enumerert tilstandsrommet", { decision: "enumerate" }],
    ["rebuild-check", "Rebuild check: PR 2 — 5 decisions, 0 slice-changing — patcher videre.", { decision: "patch" }],
    ["rebuild-check", "Rebuild check: PR 2 — 5 decisions, 1 slice-changing — bygger om slicen.", { decision: "rebuild" }],
    ["class-check", "Class check, round 3 on the lexer: jeg utsetter resten.", { decision: "defer" }],
    ["class-check", "Class check: runde 3 på lekseren, jeg utsetter resten.", { decision: "defer", round: 3 }],
    ["class-check", "Class check: the 3rd round on the lexer — removed the surface.", { decision: "rebuild", round: 3 }],
  ] as const)("%p %p", (kind, line, want) => {
    expect(parseFixLoopStatement(kind, line)).toMatchObject(want);
  });

  test("the noun `enumeration` in the slot is not the decision", () => {
    expect(parseFixLoopStatement("class-check", "class check: round 3 on the lexer — enumeration of the state space")).toBeNull();
  });
});

describe("v24: silence flags", () => {
  const brief = (target: string) =>
    `Review target: ${target}\n\nAdversarial verify of fix round 1 on #12. Scope: ONLY the fix diff.`;
  const review = (id: string, sec: number, target: string, over: Partial<LedgerReview> = {}): LedgerReview => ({
    toolUseId: id,
    sessionId: "s1",
    timestamp: at(sec),
    prNumber: 12,
    agentId: null,
    findingsCount: null,
    empirical: false,
    verdictQuote: "",
    hasVerdict: false,
    quote: brief(target),
    ...over,
  });
  // Scoped to the launch's PR (v30): an unscoped line pairs as unmatched.
  const sv = (sec: number, sessionId = "s1") => ({
    sessionId,
    quote: "verify pass (#12 fix round 1): 1 finding, 0 defects (0 injected) — red→green 1/1 — ok",
    timestamp: at(sec),
  });
  const URL_A = "https://github.com/RuneLind/x/pull/12";
  const URL_B = "https://github.com/RuneLind/x/pull/13";
  const flags = (reviews: LedgerReview[], verify: ReturnType<typeof sv>[]) =>
    silenceFlags([], reviews, verify, []).map((f) => [f.kind, f.timestamp]);

  test("a verify brief with its line after it is not flagged", () => {
    expect(flags([review("a", 0, URL_A)], [sv(100)])).toEqual([]);
  });
  test("a verify brief with no line before the session ends is", () => {
    expect(flags([review("a", 0, URL_A)], [])).toEqual([["verify-unstated", at(0)]]);
  });
  test("a line from another session does not count", () => {
    expect(flags([review("a", 0, URL_A)], [sv(100, "s2")])).toEqual([["verify-unstated", at(0)]]);
  });
  test("a line stated before the launch does not count", () => {
    expect(flags([review("a", 100, URL_A)], [sv(50)])).toEqual([["verify-unstated", at(100)]]);
  });
  test("the next verify launch on the same target closes the window", () => {
    expect(flags([review("a", 0, URL_A), review("b", 200, URL_A)], [sv(300)])).toEqual([["verify-unstated", at(0)]]);
  });
  test("...a launch on another target does not", () => {
    // #13's launch is not answered by #12's line, and does not close #12's window.
    expect(flags([review("a", 0, URL_A), review("b", 200, URL_B)], [sv(300)])).toEqual([["verify-unstated", at(200)]]);
  });
  test("a review brief that is not the verify template is not a verify launch", () => {
    expect(flags([review("a", 0, URL_A, { quote: `Review target: ${URL_A}\n\nReview this PR.` })], [])).toEqual([]);
  });
  test("an orphan run (no launch) is not a verify launch", () => {
    expect(flags([review("", 0, URL_A)], [])).toEqual([]);
  });
  test("one launch naming two PRs is one launch", () => {
    expect(flags([review("a", 0, URL_A), review("a", 0, URL_A, { prNumber: 13 })], [])).toHaveLength(1);
  });

  const campaignMerge = (sec: number, pr: number, idx: number) => [
    merged(sec, pr),
    ev("gate-campaign", sec - 5, { prNumber: idx, quote: `campaign gate PR ${idx}/3: reviewed` }),
  ];
  const fx = (quote: string, sec: number) => ({ sessionId: "s1", kind: "rebuild-check" as const, quote, timestamp: at(sec) });
  // Each PR had a fix round (fix round 1: the flag reads only those), scoped
  // to its campaign index (v30: an unscoped line is unmatched evidence).
  const fixRounds = [50, 150].map((sec, i) => ({
    sessionId: "s1",
    quote: `verify pass (P${i + 1} fix round 1): 1 finding, 0 defects (0 injected) — red→green 1/1 — ok`,
    timestamp: at(sec),
  }));
  const missing = (rebuild: ReturnType<typeof fx>[], ...m: LedgerEvent[][]) => {
    const l = ledger({ merges: m.map((x) => x[0]!), gates: m.map((x) => x[1]!), fixLoopEvents: rebuild, verifyEvents: fixRounds });
    return l.merges
      .filter((x) => x.rebuildCheckMissing)
      .map((x) => x.prNumber)
      .sort();
  };
  const RB = (t: string) => `Rebuild check: ${t} — 3 decisions, 0 slice-changing — patching.`;

  test("a campaign merge with a rebuild check naming its PR, index or slice is not flagged", () => {
    expect(missing([fx(RB("PR #40"), 0)], campaignMerge(100, 40, 1))).toEqual([]);
    expect(missing([fx(RB("PR 1"), 0)], campaignMerge(100, 40, 1))).toEqual([]);
    expect(missing([fx(RB("P1"), 0)], campaignMerge(100, 40, 1))).toEqual([]);
  });
  test("one with none, or with one after it, or naming another PR, is", () => {
    expect(missing([], campaignMerge(100, 40, 1))).toEqual([40]);
    expect(missing([fx(RB("PR #40"), 200)], campaignMerge(100, 40, 1))).toEqual([40]);
    expect(missing([fx(RB("PR #41"), 0)], campaignMerge(100, 40, 1))).toEqual([40]);
  });
  test("an untargeted check covers the next campaign merge only", () => {
    const l = missing(
      [fx("Rebuild check: 3 decisions, 0 slice-changing — patching.", 0)],
      campaignMerge(100, 40, 1),
      campaignMerge(200, 41, 2),
    );
    expect(l).toEqual([41]);
    expect(ledger({ merges: [merged(100, 40)] }).compliance.rebuildCheckMissing).toBe(0);
  });
  test("the count and the flag list agree", () => {
    const l = ledger({ merges: [campaignMerge(100, 40, 1)[0]!], gates: [campaignMerge(100, 40, 1)[1]!], verifyEvents: fixRounds });
    expect(l.compliance.rebuildCheckMissing).toBe(1);
    expect(l.silences.map((f) => f.kind)).toEqual(["rebuild-check-missing"]);
  });
});

test("v24: a dash inside a surface's bracket does not end the surface (aad4e93d)", () => {
  const line =
    "class check: round 3 on the merge-gate hook's wrapped-command lexing (the hang session's rounds 1–3 already touched it) — deferring to follow-up, merging.";
  expect(minted("class-check", line)).toMatchObject({ round: 3, decision: "defer" });
});

// D7 (v34, issue #260): "a mixed restatement counts as a second round" — the
// unscoped lines are their own keys, so 0d42c638's shape reads 4 rounds.
test("D7: an unscoped recap of a scoped round is its own round (0d42c638)", () => {
  const sv = (quote: string, sec: number) => ({ sessionId: "s1", quote, timestamp: at(sec) });
  const l = ledger({
    merges: [merged(100, 10)],
    verifyEvents: [
      sv("verify pass (fix round 1, PR 1): 6 findings, 2 defects — red→green 6/6 — fix round 2", 0),
      sv("verify pass (fix round 2, PR 1): 8 findings, 0 defects — red→green 1/1 — merging", 50),
      sv(
        "Fix-round lines already stated: verify pass (fix round 1): 6 findings, 2 defects — red→green 6/6; verify pass (fix round 2): 8 findings, 0 defects — red→green 1/1",
        200,
      ),
      sv("verify pass (fix round 1): 6 findings, 2 defects — red→green 6/6 — restated", 80),
    ],
  });
  expect(l.compliance.verifyRounds).toBe(4);
  expect(l.compliance.verifyScoped).toBe(2);
});

test("v24: ...but an unscoped line after a merge that tallies like a scoped round is still a new round (7f774028)", () => {
  const sv = (quote: string, sec: number) => ({ sessionId: "s1", quote, timestamp: at(sec) });
  const l = ledger({
    merges: [merged(100, 10)],
    verifyEvents: [
      sv("verify pass (fix round 2, PR 2): 9 findings, 0 defects — red→green 1/1 — merging", 0),
      sv("verify pass (fix round 2, PR 4a): 9 findings, 0 defects — red→green 1/1 — merging", 200),
    ],
  });
  expect(l.compliance.verifyRounds).toBe(2);
});

test("v24: a surface closed by the round's own bracket", () => {
  expect(parseFixLoopStatement("class-check", "Class check (runde 3 på samme flate): enumererer klassen.")).toMatchObject({
    round: 3,
    decision: "enumerate",
    surface: [], // `samme flate` is all stopwords
  });
  expect(parseFixLoopStatement("class-check", "Class check (round 3 on the lexer seam): enumerating.")?.surface).toEqual([
    "lexer",
    "seam",
  ]);
});
