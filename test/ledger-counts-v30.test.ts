/**
 * MARKERS v30 — the ledger's count gaps (round-14 R14-4), issue #251's class
 * fix, and four items from issue #260. Every `red:` test fails at 84cdf0a for
 * the reason its name gives; every `pin:` test kills the mutant it names,
 * which 84cdf0a already resisted.
 */
import { describe, expect, test } from "bun:test";
import { newPipelineScanState, pipelineEventsFromEntry } from "../src/pipeline-markers";
import * as lg from "../src/pipeline-ledger";
import type { LedgerEvent, LedgerInput, LedgerReview } from "../src/pipeline-ledger";

const T0 = Date.parse("2026-10-10T12:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const sv = (quote: string, sec: number, sessionId = "s1") => ({ sessionId, quote, timestamp: at(sec) });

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
const ledger = (over: Partial<LedgerInput> = {}) =>
  lg.buildPipelineLedger({ merges: [], gates: [], reviewTyped: [], reviews: [], confirms: [], campaignSessions: new Set(), ...over });

/** The `gate-verify` rows the extractor mints for one assistant text block. */
const mint = (text: string) =>
  pipelineEventsFromEntry(
    {
      type: "assistant",
      uuid: "probe",
      timestamp: "2026-10-10T00:00:00.000Z",
      sessionId: "probe",
      message: { role: "assistant", content: [{ type: "text", text }] },
    },
    { sourceFile: "probe", isProjectRoot: () => false, fallbackProject: "p", host: "h" },
    newPipelineScanState(),
  );
const mintedVerify = (text: string) => mint(text).filter((e) => e.kind === "gate-verify").length;

const launch = (id: string, sec: number, target: string, open: string): LedgerReview => ({
  toolUseId: id,
  sessionId: "s1",
  timestamp: at(sec),
  prNumber: null,
  agentId: null,
  findingsCount: null,
  empirical: false,
  verdictQuote: "",
  hasVerdict: false,
  quote: `${target ? `Review target: ${target}\n\n` : ""}${open} Scope: ONLY the fix diff.`,
});

type M = Parameters<typeof lg.silenceFlags>[0][number];
const merge = (sec: number, pr: number, idx: number, gate = `campaign gate PR ${idx}/4: reviewed`): M => ({
  sessionId: "s1",
  timestamp: at(sec),
  prNumber: pr,
  campaignIndex: idx,
  gates: { "gate-campaign": { quote: gate } } as unknown as M["gates"],
});
const kinds = (merges: M[], reviews: LedgerReview[], verify: ReturnType<typeof sv>[], fix: lg.LedgerFixLoopEvent[] = []) =>
  lg.silenceFlags(merges, reviews, verify, fix).map((f) => [f.kind, f.target]);

const URL12 = "https://github.com/RuneLind/x/pull/12";
const tally = "1 finding, 0 defects (0 injected) — red→green 1/1 — ok";

// --- item 1: `<repo>@<sha>` -------------------------------------------------

describe("item 1: `<repo>@<sha>` is a strong scope on both ends", () => {
  // Session e4966355's three kode-wiki rounds (uuids 41c7abd8, aa5858db, 1c9ca9ea).
  const E4966355 = [
    "verify pass (meadow-kode-wiki@fcfb201 fix round 1, 17 items): 11 findings, 12 defects (12 injected) — red→green 0/0 — fixing in round 2",
    "verify pass (meadow-kode-wiki@3e51722 fix round 2, 18 items): 7 findings, 1 defects (1 injected) — red→green 0/0 — minor findings, applying per documentation stop rule",
    "verify pass (meadow-kode-wiki@3a9f964 fix round 3, 7 items): 4 findings, 3 defects (3 injected) — red→green no test surface: documentation — deferred to follow-up",
  ];

  test("red: e4966355's three rounds mint, parse with their scope and count as three rounds", () => {
    expect(E4966355.map(mintedVerify)).toEqual([1, 1, 1]);
    expect(E4966355.map((q) => lg.parseVerifyStatements(q).map((s) => [s.scope, s.round, s.items]))).toEqual([
      [["meadow-kode-wiki@fcfb201", 1, 17]],
      [["meadow-kode-wiki@3e51722", 2, 18]],
      [["meadow-kode-wiki@3a9f964", 3, 7]],
    ]);
    expect(ledger({ verifyEvents: E4966355.map((q, i) => sv(q, i * 100)) }).compliance.verifyRounds).toBe(3);
  });

  test("red: the scope keys strong as `rev:<repo>@<sha>`, after the items too; a ref that is not 7–40 hex is no scope", () => {
    expect(lg.normalizeVerifyScope("meadow-kode-wiki@3a9f964")).toBe("rev:meadow-kode-wiki@3a9f964");
    expect(lg.strongVerifyScope("meadow-kode-wiki@3a9f964")).toBe("rev:meadow-kode-wiki@3a9f964");
    const [st] = lg.parseVerifyStatements(`verify pass (fix round 1, 3 items, meadow-kode-wiki@fcfb201): ${tally}`);
    expect(st?.scope).toBe("meadow-kode-wiki@fcfb201");
    for (const ref of ["main", "3a9f96", "3a9f964x"]) {
      const q = `verify pass (meadow-kode-wiki@${ref} fix round 1, 3 items): ${tally}`;
      expect([mintedVerify(q), lg.parseVerifyStatements(q).length]).toEqual([0, 0]);
    }
  });

  test("red: a launch on `local/meadow-kode-wiki@<sha>` is answered by its rev line", () => {
    const l = launch("a", 0, "local/meadow-kode-wiki@3a9f964", "Adversarial verify of fix round 3 on the kode-wiki page.");
    expect(kinds([], [l], [sv(E4966355[2]!, 100)])).toEqual([]);
    // ...and not by another sha's line.
    expect(kinds([], [l], [sv(E4966355[1]!, 100)])).toEqual([["verify-unstated", "local/meadow-kode-wiki@3a9f964"]]);
  });
});

// --- item 2: plan PR N -------------------------------------------------------

describe("item 2: a rebuild check naming the plan's PR number matches the gate that states it", () => {
  // d4f589bc's #663: the gate says `(plan PR 6, …)`, the rebuild line `PR 6`.
  const RB6 = {
    sessionId: "s1",
    kind: "rebuild-check" as const,
    timestamp: at(-900),
    quote: "Rebuild check: PR 6 has 9 decisions, S = 0 slice-changing, so I'm patching rather than rebuilding.",
  };
  const own = [launch("a", -600, "https://github.com/RuneLind/muninn/pull/663", "Adversarial verify of fix round 1 on #663.")];
  test("red: `(plan PR 6, muninn half)` in the gate answers `PR 6`; the ordinal alone does not", () => {
    const plan = merge(0, 663, 4, "campaign gate PR 4/4 (plan PR 6, muninn half): reviewed by 3 opus-finders");
    const rebuild = (m: M) => kinds([m], own, [], [RB6]).filter(([k]) => k!.startsWith("rebuild"));
    expect(rebuild(plan)).toEqual([]);
    // Without it, `PR 6` places on no merge: unmatched, not silence (fix round 1 S3).
    expect(rebuild(merge(0, 663, 4))).toEqual([["rebuild-unmatched", "#663"]]);
  });
  test("red: a `P6` verify line is the merge's own fix round through the plan number", () => {
    const plan = merge(0, 663, 4, "campaign gate PR 4/4 (plan PR 6): reviewed");
    expect(kinds([plan], [], [sv(`verify pass (P6 fix round 1): ${tally}`, -600)])).toEqual([["rebuild-check-missing", "#663"]]);
  });
});

// --- item 3: class grammar ---------------------------------------------------

describe("item 3: the class check's round away from the phrase, and `replacing that patch`", () => {
  const D6 =
    "Class check (D6 has needed a fix in three rounds in a row): the closing grammar keeps leaking because it tries to read every free-text form people have used. I'm replacing that patch with a narrower rule. Cards exist only on questions written as `<Question>` from now on, so only one canonical closing form needs to work.";
  test("red: f21a0a96's D6 line is round 3, a rebuild, and mints", () => {
    expect(lg.parseFixLoopStatement("class-check", D6)).toMatchObject({ round: 3, decision: "rebuild" });
    expect(mint(D6).filter((e) => e.kind === "class-check")).toHaveLength(1);
    // The count is read in the phrase's own sentence only.
    expect(lg.parseFixLoopStatement("class-check", "Class check: I'm deferring. It took three rounds.")).toBeNull();
    // Replacing the patches with an enumeration is still the enumeration.
    expect(
      lg.parseFixLoopStatement("class-check", "Class check (three rounds on the lexer): I'm replacing the patches with a table of cases.")
        ?.decision,
    ).toBe("enumerate");
  });
  test("red: the phrase-less statements stay statements no parser reads", () => {
    // Enumerated in the PR body: the audit's two phrase-less class decisions.
    const phraseless = [
      "Because it was the third round on the same section, I stopped fixing single findings. Instead I rechecked every factual claim in the section.",
      "Verifiseringsrunde 2 fant ingen produksjonsfeil, men 7 mindre funn. Siden dette var tredje runde på samme side, rettet jeg dem i én gjennomgang av alle sidene, i stedet for å lappe ett og ett funn.",
    ];
    for (const p of phraseless) expect(mint(p).filter((e) => e.kind === "class-check")).toEqual([]);
    // ...while the same decision with the phrase reads (the red half).
    expect(lg.parseFixLoopStatement("class-check", `Class check: ${phraseless[0]}`)).toBeNull();
    expect(lg.parseFixLoopStatement("class-check", "Class check (three rounds on this section): I'm replacing that patch with a rule.")).toMatchObject({
      round: 3,
      decision: "rebuild",
    });
  });
});

// --- item 4: rebuild grammar -------------------------------------------------

describe("item 4: `0 of them change what the slice asked for` is S = 0", () => {
  test("red: ee024db6's #678 line (uuid db944023) reads 4/0, patching, on #678", () => {
    const line = "Rebuild check for muninn #678: 4 decisions, 0 of them change what the slice asked for, so I'm patching rather than rebuilding.";
    expect(lg.parseFixLoopStatement("rebuild-check", line)).toMatchObject({ decision: "patch", target: "#678", decisions: 4, sliceChanging: 0 });
    expect(mint(line).filter((e) => e.kind === "rebuild-check")).toHaveLength(1);
    // Only behind the phrase: the same words with no `rebuild check` mint nothing.
    expect(mint("4 decisions, 0 of them change what the slice asked for, so I'm patching.").filter((e) => e.kind === "rebuild-check")).toEqual([]);
  });
});

// --- item 5: triviality inside the campaign gate -----------------------------

describe("item 5: `campaign gate PR N/M: review skipped: …` is the exemption", () => {
  const run = (gate: string) => {
    const l = ledger({
      merges: [ev("merge-cmd", 100, { prNumber: 11, mergeOk: 1 })],
      gates: [ev("gate-campaign", 95, { prNumber: 4, quote: gate })],
    });
    return [l.merges[0]!.floorStatedBy, l.merges[0]!.unreviewed, l.compliance.reviewFloorSkipped];
  };
  test("red: example-org meadow-muninn #11's gate reads stated (skip), not unreviewed", () => {
    expect(
      run(
        "# gate: campaign gate PR 4/4: review skipped: config-only (two env values and a comment in cloud/app.yaml), YAML parsed; split check: 4 PRs / ~4.8h — split trigger hit",
      ),
    ).toEqual(["skip", false, 1]);
    expect(run("campaign gate PR 4/4 (plan PR 7): **review skipped:** docs-only; split check: 4 PRs")).toEqual(["skip", false, 1]);
    // A skip named later in the gate is not its first clause.
    expect(run("campaign gate PR 4/4: reviewed by 3 finders; the e2e review skipped: flaky")).toEqual(["campaign", true, 0]);
  });
});

// --- item 6: issue #251 ------------------------------------------------------

describe("item 6: #251 — silence flags pair strong to strong; the rest is unmatched", () => {
  test("red: defect 1 — a branch or digit-slice round in a campaign session is unmatched, not silence", () => {
    for (const scope of ["RuneLind/x@feat-a ", "S1 ", "v24 "]) {
      expect(kinds([merge(0, 40, 1)], [], [sv(`verify pass (${scope}fix round 1): ${tally}`, -600)])).toEqual([
        ["rebuild-unmatched", "#40"],
      ]);
    }
  });
  test("red: defect 3 — a targetless launch with another PR in flight is unmatched, not #40's fix round", () => {
    const l = launch("a", -100, "", "Adversarial verify of fix round 1.");
    expect(kinds([merge(0, 40, 1)], [l], [sv(`verify pass (#41 fix round 1): ${tally}`, -50)])).toEqual([
      ["verify-unmatched", ""],
      ["rebuild-unmatched", "#40"],
    ]);
  });
  test("red: an unscoped or weak line answers a targeted launch only as unmatched", () => {
    const l = launch("a", 0, URL12, "Adversarial verify of fix round 1 on #12.");
    for (const scope of ["", "plan-card ", "follow-up "]) {
      expect(kinds([], [l], [sv(`verify pass (${scope}fix round 1): ${tally}`, 100)])).toEqual([["verify-unmatched", URL12.toLowerCase()]]);
    }
    expect(kinds([], [l], [sv(`verify pass (#12 fix round 1): ${tally}`, 100)])).toEqual([]);
  });
  test("red: a rebuild check stated for the merge answers it, whatever its evidence", () => {
    const rb = { sessionId: "s1", kind: "rebuild-check" as const, timestamp: at(-700), quote: "Rebuild check: PR 1 — 3 decisions, 0 slice-changing — patching." };
    expect(kinds([merge(0, 40, 1)], [], [sv(`verify pass (fix round 1): ${tally}`, -600)], [rb])).toEqual([]);
    expect(kinds([merge(0, 40, 1)], [], [sv(`verify pass (fix round 1): ${tally}`, -600)], [])).toEqual([["rebuild-unmatched", "#40"]]);
  });

  test.each([
    ["Class check: if round 3 fails again, e.g. on the lexer, I'm deferring it."],
    ["Class check: round 3 would hit the parser again vs. now, I'm deferring."],
    ["Class check: round 3 would hit the parser again, i.e. the lexer, I'm deferring."],
    ["Class check: round 3 would hit the parser, the lexer etc. and so I'm deferring."],
  ])("red: defect 2 — an abbreviation is no sentence end: %p", (line) => {
    expect(lg.parseFixLoopStatement("class-check", line)).toBeNull();
  });

  test("pin M14: unmatched evidence before the session's previous campaign merge is that merge's", () => {
    const two = [merge(-300, 39, 1), merge(0, 40, 2)];
    const at40 = (sec: number) =>
      kinds(two, [], [sv(`verify pass (fix round 1): ${tally}`, sec)]).filter(([, t]) => t === "#40");
    expect(at40(-600)).toEqual([]);
    expect(at40(-100)).toEqual([["rebuild-unmatched", "#40"]]);
  });
  test("pin M15: evidence after the merge is not its fix round", () => {
    expect(kinds([merge(0, 40, 1)], [], [sv(`verify pass (fix round 1): ${tally}`, 100)])).toEqual([]);
    expect(kinds([merge(0, 40, 1)], [], [sv(`verify pass (fix round 1): ${tally}`, -100)])).toEqual([["rebuild-unmatched", "#40"]]);
  });
  test("pin M16: a launch on another PR is neither evidence nor unmatched; a targetless one is unmatched", () => {
    const other = launch("a", -100, "https://github.com/RuneLind/x/pull/41", "Adversarial verify of fix round 1 on #41.");
    expect(kinds([merge(0, 40, 1)], [other], [sv(`verify pass (#41 fix round 1): ${tally}`, -50)])).toEqual([]);
    const none = launch("b", -100, "", "Adversarial verify of fix round 1.");
    expect(kinds([merge(0, 40, 1)], [none], [sv(`verify pass (#41 fix round 1): ${tally}`, -50)])).toContainEqual([
      "rebuild-unmatched",
      "#40",
    ]);
  });
  test("pin M18, M19: `non-` and a standalone `not` refuse the scope slot on both ends", () => {
    for (const scope of ["non-blocking", "not", "never", "no"]) {
      const q = `verify pass (${scope} fix round 2, 3 items): ${tally}`;
      expect([scope, mintedVerify(q), lg.parseVerifyStatements(q).length]).toEqual([scope, 0, 0]);
    }
  });
  test("pin M20: a stop with no space after it is no sentence end", () => {
    expect(lg.parseFixLoopStatement("class-check", "Class check: if round 3 recurs on v1.2 I'm deferring.")).toBeNull();
  });
});

// --- item 7: issue #260 ------------------------------------------------------

describe("item 7a: the skip branch needs the parser's terminator on both ends", () => {
  test("red: extractor and parser agree on every skip line", () => {
    const x = (n: number) => "x".repeat(n);
    const rows: [string, number][] = [
      ["verify pass skipped because the e2e tests were skipped", 0],
      ["The verify pass skipped the e2e suite, and the PR is now closed", 0],
      ["verify pass skipped, pending the fix round; the issue stays closed", 0],
      [`verify pass skipped ${x(119)}: comments only`, 1],
      [`verify pass skipped ${x(120)}: comments only`, 0],
      [`verify pass skipped ${x(158)}: comments only`, 0],
      ["verify pass skipped: comments only", 1],
      ["verify pass skipped because the e2e tests were skipped: comments only", 1],
      ["verify pass skipped — docs only", 1],
      ["verify pass skipped: pending a decision", 0],
    ];
    expect(rows.map(([q]) => [mintedVerify(q), lg.parseVerifyStatements(q).length])).toEqual(rows.map(([, n]) => [n, n]));
  });
});

// v34 (R15-3): a batchless and a batched launch no longer fold into one
// "mixed" fan-out; each needs its own line, and a line answers one launch.
describe("item 7b: a mixed fan-out keeps its batch evidence (v34: no fold)", () => {
  const L = (id: string, sec: number, batch: number | null) =>
    launch(id, sec, URL12, `Adversarial verify of fix round 1${batch === null ? "" : ` batch ${batch}`} on #12.`);
  const line = (batch: number | null, sec: number) =>
    sv(`verify pass (#12 fix round 1${batch === null ? "" : ` batch ${batch}`}, 3 items): ${tally}`, sec);
  const flagged = (reviews: LedgerReview[], verify: ReturnType<typeof sv>[]) =>
    lg.silenceFlags([], reviews, verify, []).map((f): (string | number)[] => [f.kind, (Date.parse(f.timestamp) - T0) / 1000]);
  // [launches, lines, flags]: every order the issue names.
  const TABLE: [string, LedgerReview[], ReturnType<typeof sv>[], (string | number)[][]][] = [
    ["#260: batchless, b1, b2 later, b1 then b2 lines: the batchless launch is silent", [L("a", 0, null), L("b", 10, 1), L("c", 400, 2)], [line(1, 600), line(2, 700)], [["verify-unstated", 0]]],
    ["...only b2's line: the batchless launch and b1 are silent", [L("a", 0, null), L("b", 10, 1), L("c", 400, 2)], [line(2, 700)], [["verify-unstated", 0], ["verify-unstated", 10]]],
    ["...only b1's line: the batchless launch and b2 are silent", [L("a", 0, null), L("b", 10, 1), L("c", 400, 2)], [line(1, 600)], [["verify-unstated", 0], ["verify-unstated", 400]]],
    ["batchless+b1, a batchless line answers the batchless launch only", [L("a", 0, null), L("b", 10, 1)], [line(null, 300)], [["verify-unstated", 10]]],
    ["batchless+b1+b2, both batch lines: the batchless launch is silent", [L("a", 0, null), L("b", 10, 1), L("c", 20, 2)], [line(1, 300), line(2, 400)], [["verify-unstated", 0]]],
    ["batchless+b1+b2, b1's line only: the batchless launch and b2 are silent", [L("a", 0, null), L("b", 10, 1), L("c", 20, 2)], [line(1, 300)], [["verify-unstated", 0], ["verify-unstated", 20]]],
    ["batchless+b1+b2, three lines: none silent", [L("a", 0, null), L("b", 10, 1), L("c", 20, 2)], [line(1, 300), line(2, 400), line(null, 500)], []],
    ["all batched, b2 launched before b1's line", [L("b", 0, 1), L("c", 400, 2)], [line(1, 600), line(2, 700)], []],
    ["batchless alone, a batch line answers it", [L("a", 0, null)], [line(1, 300)], []],
    ["batchless alone, no line", [L("a", 0, null)], [], [["verify-unstated", 0]]],
  ];
  test("red: the enumerated launch/line orders", () => {
    expect(TABLE.map(([name, r, v]) => [name, flagged(r, v)])).toEqual(TABLE.map(([name, , , want]) => [name, want]));
  });
});

describe("item 7d: the unpinned silenceFlags mutants", () => {
  test("pin: launches are sorted after the fold (a batched launch before a later batchless group)", () => {
    const r = [
      launch("b", 0, URL12, "Adversarial verify of fix round 1 batch 1 on #12."),
      launch("a", 300, URL12, "Adversarial verify of fix round 1 on #12."),
    ];
    const v = [sv(`verify pass (#12 fix round 1 batch 1, 3 items): ${tally}`, 100), sv(`verify pass (#12 fix round 1): ${tally}`, 400)];
    expect(lg.silenceFlags([], r, v, [])).toEqual([]);
  });
  test("pin: the fold keeps the group's first launch time and opening", () => {
    const first = launch("a", 0, URL12, "Adversarial verify of P3 fix round 1 on the lexer.");
    const last = launch("b", 60, URL12, "Adversarial verify of fix round 1 on #12.");
    // A line between the two launches answers the group (first launch's time)...
    expect(lg.silenceFlags([], [first, last], [sv(`verify pass (#12 fix round 1): ${tally}`, 30)], [])).toEqual([]);
    // ...and a P3 line answers it through the first launch's opening.
    expect(lg.silenceFlags([], [first, last], [sv(`verify pass (P3 fix round 1): ${tally}`, 100)], [])).toEqual([]);
  });
  test("pin: a quote mark or backtick ends the run before the terminator", () => {
    for (const q of ["verify pass (fix round 1) in 'note: 3 findings, 0 defects'", "verify pass (fix round 1) in `note: 3 findings, 0 defects`"]) {
      expect([mintedVerify(q), lg.parseVerifyStatements(q).length]).toEqual([0, 0]);
    }
  });
});

// --- fix round 1, batch 1 ------------------------------------------------------

describe("fix round 1 S1: a later batchless + batch pair does not swallow an earlier batch launch (v34)", () => {
  const L = (id: string, sec: number, batch: number | null) =>
    launch(id, sec, URL12, `Adversarial verify of fix round 1${batch === null ? "" : ` batch ${batch}`} on #12.`);
  const flagged = (verify: ReturnType<typeof sv>[]) =>
    lg
      .silenceFlags([], [L("a", 0, 1), L("b", 1000, null), L("c", 1010, 1)], verify, [])
      .map((f): (string | number)[] => [f.kind, (Date.parse(f.timestamp) - T0) / 1000]);
  test("red: the t=0 batch-1 launch stays its own launch; the line goes to the latest batch-1 launch", () => {
    expect(flagged([])).toEqual([
      ["verify-unstated", 0],
      ["verify-unstated", 1000],
      ["verify-unstated", 1010],
    ]);
    expect(flagged([sv(`verify pass (#12 fix round 1 batch 1, 3 items): ${tally}`, 1200)])).toEqual([
      ["verify-unstated", 0],
      ["verify-unstated", 1000],
    ]);
  });
});

describe("fix round 1 S2: a later launch that reads a line the earlier one reads closes its window", () => {
  // Earlier launches at 0 (mixed = batchless at 0 + batch 1 at 5), a later one
  // at 3000, one line at 3100. Every row's earlier launch is unstated: the
  // line is the later launch's, unless only the earlier brief states the
  // line's batch (fix round 1 batch 1).
  const L = (id: string, sec: number, batch: number | null) =>
    launch(id, sec, URL12, `Adversarial verify of fix round 1${batch === null ? "" : ` batch ${batch}`} on #12.`);
  const line = (batch: number | null, sec: number) =>
    sv(`verify pass (#12 fix round 1${batch === null ? "" : ` batch ${batch}`}, 3 items): ${tally}`, sec);
  const EARLY: Record<string, LedgerReview[]> = {
    batched: [L("e1", 0, 1)],
    batchless: [L("e1", 0, null)],
    mixed: [L("e1", 0, null), L("e2", 5, 1)],
  };
  const LATE: Record<string, LedgerReview[]> = {
    "later batched b1": [L("l1", 3000, 1)],
    "later batchless": [L("l1", 3000, null)],
    "later mixed b2": [L("l1", 3000, null), L("l2", 3005, 2)],
  };
  const flagged = (reviews: LedgerReview[], verify: ReturnType<typeof sv>[]) =>
    lg.silenceFlags([], reviews, verify, []).map((f): (string | number)[] => [f.kind, (Date.parse(f.timestamp) - T0) / 1000]);
  const rows: [string, string, number | null, (string | number)[][]][] = [
    ["batched", "later batched b1", 1, [["verify-unstated", 0]]],
    // Fix round 1 batch 1: a batch line goes to the brief stating its batch.
    ["batched", "later batchless", 1, [["verify-unstated", 3000]]],
    ["batched", "later batchless", null, [["verify-unstated", 0]]],
    // v34: a "mixed" side is two launches, each needing its own line; the one
    // line goes to the later batchless launch, which reads b1's line too.
    ["batched", "later mixed b2", 1, [["verify-unstated", 3000], ["verify-unstated", 3005]]],
    ["batchless", "later batched b1", 1, [["verify-unstated", 0]]],
    ["batchless", "later batchless", null, [["verify-unstated", 0]]],
    ["batchless", "later mixed b2", null, [["verify-unstated", 0], ["verify-unstated", 3005]]],
    ["mixed", "later batched b1", 1, [["verify-unstated", 0], ["verify-unstated", 5]]],
    ["mixed", "later batchless", null, [["verify-unstated", 0], ["verify-unstated", 5]]],
    ["mixed", "later batchless", 1, [["verify-unstated", 0], ["verify-unstated", 3000]]],
    ["mixed", "later mixed b2", null, [["verify-unstated", 0], ["verify-unstated", 5], ["verify-unstated", 3005]]],
  ];
  test("red: every earlier × later launch order", () => {
    const got = rows.map(([e, l, b]) => [e, l, b, flagged([...EARLY[e]!, ...LATE[l]!], [line(b, 3100)])]);
    expect(got).toEqual(rows.map(([e, l, b, want]) => [e, l, b, want]));
  });
  test("pin: a later batch of another round does not close a batch", () => {
    const r2 = launch("l1", 3000, URL12, "Adversarial verify of fix round 2 batch 1 on #12.");
    expect(flagged([L("e1", 0, 1), r2], [line(1, 3100)])).toEqual([["verify-unstated", 3000]]);
  });
  // v34: single-launch sides only; a mixed side is two launches (7b above).
  test("pin: a line inside the earlier window still answers it", () => {
    for (const [e, b] of [["batched", 1], ["batchless", null]] as const) {
      for (const l of ["later batched b1", "later batchless"]) {
        const lateLine = l === "later batched b1" ? 1 : null;
        expect([e, l, flagged([...EARLY[e]!, ...LATE[l]!], [line(b, 100), line(lateLine, 3100)])]).toEqual([e, l, []]);
      }
    }
  });
});

describe("fix round 1 S3: a rebuild check is the merge's by literal evidence, else unmatched", () => {
  const rb = (sec: number, k: number) => ({
    sessionId: "s1",
    kind: "rebuild-check" as const,
    timestamp: at(sec),
    quote: `rebuild check: PR ${k} — 10 decisions, S = 0 slice-changing — patching path if needed.`,
  });
  const unscoped = (sec: number) => sv(`verify pass (fix round 1): ${tally}`, sec);
  // Session 4cbce525: #217 (CU-2) then muninn #589 (PR 4), the check `PR 4` between them.
  const m217 = merge(-7000, 217, 1, "campaign gate PR 1/3: claude-usage #217 (CU-2) — reviewed by 3 opus-finders");
  test("red: `#589 (PR 4)` in the gate makes `rebuild check: PR 4` the merge's", () => {
    const m589 = merge(0, 589, 2, "campaign gate PR 2/3: muninn #589 (PR 4) — reviewed by 6 opus-finders");
    expect(kinds([m217, m589], [], [unscoped(-3000)], [rb(-6900, 4)])).toEqual([]);
    // ...and `PR 4 (#589)` reads the same.
    const rev = merge(0, 589, 2, "campaign gate PR 2/3: PR 4 (#589) — reviewed");
    expect(kinds([m217, rev], [], [unscoped(-3000)], [rb(-6900, 4)])).toEqual([]);
  });
  test("pin: the gate must name the merge's own number beside `PR K`", () => {
    const other = merge(0, 589, 2, "campaign gate PR 2/3: muninn #588 (PR 4) — reviewed");
    expect(kinds([m217, other], [], [unscoped(-3000)], [rb(-6900, 4)])).toEqual([["rebuild-unmatched", "#589"]]);
  });
  test("red: an unattributable check stands beside a fix round as unmatched, not missing", () => {
    const own = launch("a", -600, "https://github.com/RuneLind/x/pull/40", "Adversarial verify of fix round 1 on #40.");
    expect(kinds([merge(0, 40, 1)], [own], [sv(`verify pass (#40 fix round 1): ${tally}`, -500)], [rb(-300, 3)])).toEqual([
      ["rebuild-unmatched", "#40"],
    ]);
  });
  test("pin: the brief's probe — an unscoped line and `PR 3` on #40 (index 1) — is unmatched", () => {
    expect(kinds([merge(0, 40, 1)], [], [unscoped(-500)], [rb(-300, 3)])).toEqual([["rebuild-unmatched", "#40"]]);
  });
  test("pin: a check another merge of the session answers to is that merge's, not unmatched", () => {
    const own = launch("a", -600, "https://github.com/RuneLind/x/pull/40", "Adversarial verify of fix round 1 on #40.");
    const flags = kinds([merge(0, 40, 1), merge(500, 41, 2)], [own], [sv(`verify pass (#40 fix round 1): ${tally}`, -500)], [rb(-300, 2)]);
    expect(flags).toEqual([["rebuild-check-missing", "#40"]]);
  });
  test("pin: an unattributable check before the previous campaign merge is not this merge's", () => {
    const own = launch("a", -600, "https://github.com/RuneLind/x/pull/40", "Adversarial verify of fix round 1 on #40.");
    const flags = kinds([merge(-400, 39, 1), merge(0, 40, 2)], [own], [sv(`verify pass (#40 fix round 1): ${tally}`, -100)], [rb(-500, 7)]);
    expect(flags.filter(([, t]) => t === "#40")).toEqual([["rebuild-check-missing", "#40"]]);
  });
  test("pin: no fix round and no weak evidence — an unattributable check flags nothing", () => {
    expect(kinds([merge(0, 40, 1)], [], [], [rb(-300, 3)])).toEqual([]);
  });
});

describe("fix round 1 S3: a check naming a PR by number is that PR's, never unattributable", () => {
  test("red: `PR 3` with no merge answering to 3 is unmatched; `PR #3` and a PR URL are another PR's check", () => {
    const own = launch("a", -600, "https://github.com/RuneLind/x/pull/40", "Adversarial verify of fix round 1 on #40.");
    const at40 = (quote: string) =>
      kinds([merge(0, 40, 1)], [own], [sv(`verify pass (#40 fix round 1): ${tally}`, -500)], [
        { sessionId: "s1", kind: "rebuild-check", timestamp: at(-300), quote },
      ]);
    expect(at40("Rebuild check: PR 3 — 4 decisions, S = 0 slice-changing — patching.")).toEqual([["rebuild-unmatched", "#40"]]);
    expect(at40("Rebuild check: PR #3 — 4 decisions, S = 0 slice-changing — patching.")).toEqual([["rebuild-check-missing", "#40"]]);
    expect(at40("Rebuild check: https://github.com/RuneLind/x/pull/3 — 4 decisions, S = 0 slice-changing — patching.")).toEqual([
      ["rebuild-check-missing", "#40"],
    ]);
  });
});

// --- fix round 1, batch 3 ----------------------------------------------------

describe("F1: a campaign gate that opens on `review skipped:` reads as skip on every floor surface", () => {
  const SKIP = "campaign gate PR 4/4: review skipped: config-only; split check: 4 PRs";
  const build = (gate: string) =>
    ledger({
      merges: [ev("merge-cmd", 100, { prNumber: 11, mergeOk: 1 })],
      gates: [ev("gate-campaign", 95, { prNumber: 4, quote: gate })],
      campaignSessions: new Set(["s1"]),
    });
  const row = (md: string) => md.split("\n").find((r) => /\| #11 \|/.test(r)) ?? "";
  test("red: the report's floor cell reads `campaign + skip`, not —", () => {
    const md = lg.renderPipelineMarkdown(build(SKIP), { generatedAt: at(0), sinceIso: at(-3600) });
    expect(row(md)).toContain("| campaign + skip |");
    // An ordinary campaign gate keeps its one-word cell.
    const plain = lg.renderPipelineMarkdown(build("campaign gate PR 4/4: reviewed"), { generatedAt: at(0), sinceIso: at(-3600) });
    expect(row(plain)).toContain("| campaign |");
  });
  test("red: the campaign card counts it as review skipped, beside the floor", () => {
    const l = build(SKIP);
    expect(l.campaigns.map((c) => [c.reviewFloorStated, c.reviewFloorSkipped])).toEqual([[0, 1]]);
    const md = lg.renderPipelineMarkdown(l, { generatedAt: at(0), sinceIso: at(-3600) });
    expect(md).toContain("review floor stated 0/1, review skipped 1/1, ");
    expect(build("campaign gate PR 4/4: reviewed").campaigns.map((c) => c.reviewFloorSkipped)).toEqual([0]);
  });
  test("red: `campaignGateSkipped` holds only for the skip read off the campaign gate", () => {
    expect(lg.campaignGateSkipped(build(SKIP).merges[0]!)).toBe(true);
    expect(lg.campaignGateSkipped(build("campaign gate PR 4/4: reviewed").merges[0]!)).toBe(false);
  });
});

describe("F2: `merges[].rebuildUnmatched` carries the per-merge rebuild-unmatched flag", () => {
  const build = (scope: string) =>
    ledger({
      merges: [ev("merge-cmd", 100, { prNumber: 40, mergeOk: 1 })],
      gates: [ev("gate-campaign", 95, { prNumber: 1, quote: "campaign gate PR 1/4: reviewed" })],
      campaignSessions: new Set(["s1"]),
      verifyEvents: [sv(`verify pass (${scope}fix round 1): ${tally}`, -600)],
    });
  test("red: a weakly scoped round flags the merge rebuildUnmatched, not rebuildCheckMissing", () => {
    const l = build("S1 ");
    expect(l.silences.map((f) => f.kind)).toEqual(["rebuild-unmatched"]);
    expect(l.merges.map((m) => [m.rebuildCheckMissing, m.rebuildUnmatched])).toEqual([[false, true]]);
  });
  test("pin: a round naming the PR flags rebuildCheckMissing and leaves rebuildUnmatched false", () => {
    const l = build("#40 ");
    expect(l.silences.map((f) => f.kind)).toEqual(["rebuild-check-missing"]);
    expect(l.merges.map((m) => [m.rebuildCheckMissing, m.rebuildUnmatched])).toEqual([[true, false]]);
  });
});
