/**
 * MARKERS v28 — the fix-round batch (round-14 R14-1, rulings D1, D4 and E1).
 * `verify pass (<scope> fix round N batch B, K items): …`: N counts finding
 * sets, B the batches of a set over 3 findings. The dedup and the
 * `verify-unstated` flag read the batch; the class check and the stop rule read N.
 */
import { describe, expect, test } from "bun:test";
import { isReviewLaunchPrompt, newPipelineScanState, pipelineEventsFromEntry } from "../src/pipeline-markers";
import {
  buildPipelineLedger,
  dedupVerifyStatements,
  parseVerifyStatements,
  silenceFlags,
  VERIFY_BRIEF_ROUND_RE,
  VERIFY_TEMPLATE_OPEN_RE,
  type LedgerInput,
  type LedgerReview,
} from "../src/pipeline-ledger";

const T0 = Date.parse("2026-10-13T12:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const sv = (quote: string, sec: number, sessionId = "s1") => ({ sessionId, quote, timestamp: at(sec) });

const mint = (text: string) =>
  pipelineEventsFromEntry(
    {
      type: "assistant",
      uuid: "probe",
      timestamp: "2026-10-13T00:00:00.000Z",
      sessionId: "probe",
      message: { role: "assistant", content: [{ type: "text", text }] },
    },
    { sourceFile: "probe", isProjectRoot: () => false, fallbackProject: "p", host: "h" },
    newPipelineScanState(),
  ).filter((e) => e.kind === "gate-verify");

const line = (scope: string, batch: string, tally = "2 findings, 1 defect (1 injected)") =>
  `verify pass (${scope}fix round 1 batch ${batch}, 3 items): ${tally} — red→green 2/2 — merged.`;

describe("parse: the batch rides after the round", () => {
  test("the E1 shape reads round, batch, items and scope", () => {
    expect(parseVerifyStatements(line("P3 ", "2"))).toMatchObject([
      { skip: false, scope: "p3", round: 1, batch: 2, items: 3, findings: 2, defects: 1, injected: 1 },
    ]);
  });

  test("a line without a batch reads batch null and everything else as v27", () => {
    expect(
      parseVerifyStatements("verify pass (P3 fix round 1, 3 items): 2 findings, 1 defect — merged."),
    ).toMatchObject([{ scope: "p3", round: 1, batch: null, items: 3, findings: 2 }]);
  });

  test.each([
    ["a PR target", "claude-usage #250 ", "#250"],
    ["a PR URL", "https://github.com/RuneLind/claude-usage/pull/250 ", "pull/250"],
    ["a branch", "RuneLind/claude-usage@r14-p1-batch ", "@r14-p1-batch"],
    ["a weak letters-only slice", "orientation ", "orientation"],
  ])("%s scopes a batch line", (_name, scope, has) => {
    const [st] = parseVerifyStatements(line(scope, "2"));
    expect(st).toMatchObject({ round: 1, batch: 2, items: 3 });
    expect(st!.scope).toContain(has.toLowerCase());
  });

  test("a scope after the items still reads behind the batch", () => {
    expect(
      parseVerifyStatements("verify pass (fix round 1 batch 2, 3 items, claude-usage #250): 1 finding, 0 defects — ok"),
    ).toMatchObject([{ round: 1, batch: 2, items: 3, scope: "claude-usage #250" }]);
  });

  test("a class-check sweep is round 3, whatever its batch", () => {
    expect(
      parseVerifyStatements("verify pass (P1 class-check sweep batch 2, 3 items): 1 finding, 0 defects — ok"),
    ).toMatchObject([{ round: 3, batch: 2, items: 3, scope: "p1" }]);
  });

  test("a skip states its batch in its bracket", () => {
    expect(
      parseVerifyStatements("verify pass skipped (P3 fix round 2 batch 2, 2 items): comments only"),
    ).toMatchObject([{ skip: true, round: 2, batch: 2, items: 2, scope: "p3" }]);
  });

  test("the full template around a skip carries the batch to the skip", () => {
    expect(
      parseVerifyStatements(
        "verify pass (P3 fix round 2 batch 3, 1 item): 0 findings, 0 defects (0 injected) — red→green 0/0 — verify pass skipped: comments only",
      ),
    ).toMatchObject([{ skip: true, round: 2, batch: 3, items: 1 }]);
  });
});

describe("the bound: B is 1–99, and anything else after the round refuses the line on both ends", () => {
  test.each(["1", "9", "10", "99"])("batch %s mints and parses", (b) => {
    expect(mint(line("P3 ", b))).toHaveLength(1);
    expect(parseVerifyStatements(line("P3 ", b))[0]?.batch).toBe(Number(b));
  });

  test.each(["0", "100", "02", "B", "2b", "-1"])("batch %s mints nothing and parses nothing", (b) => {
    expect(mint(line("P3 ", b))).toEqual([]);
    expect(parseVerifyStatements(line("P3 ", b))).toEqual([]);
    expect(mint(line("", b))).toEqual([]);
    expect(parseVerifyStatements(line("", b))).toEqual([]);
  });

  test("`batch` in the disposition is not the token (the one corpus line naming a batch)", () => {
    const l = "verify pass (PR #16, fix round 1): 6 findings — red→green 5/6 — the batch was fine";
    expect(mint(l)).toHaveLength(1);
    expect(parseVerifyStatements(l)).toMatchObject([{ round: 1, batch: null }]);
  });
});

describe("dedup: one key per (session, scope, round, batch)", () => {
  const b = (n: number, tally: string) => line("P3 ", String(n), tally);
  const same = "2 findings, 0 defects (0 injected)";

  test("three batches of round 1, each restated, are three rounds — all round 1", () => {
    const events = [
      sv(b(1, same), 0),
      sv(b(1, same), 30),
      sv(b(2, same), 600),
      sv(`- **${b(2, same)}**`, 640),
      sv(b(3, "1 finding, 1 defect (1 injected)"), 1200),
      sv(b(3, "1 finding, 1 defect (1 injected)"), 1300),
    ];
    const r = dedupVerifyStatements(events, []);
    expect(r.statements).toBe(6);
    expect(r.rounds.map((s) => [s.round, s.batch])).toEqual([
      [1, 1],
      [1, 2],
      [1, 3],
    ]);
  });

  test("unscoped batches with one tally stay apart too", () => {
    const events = [1, 2, 3].map((n, i) => sv(line("", String(n), same), i * 600));
    expect(dedupVerifyStatements(events, []).rounds.map((s) => s.batch)).toEqual([1, 2, 3]);
  });

  test("a batchless scoped re-tally is a second round (D7)", () => {
    const events = [
      sv("verify pass (P3 fix round 1, 3 items): 2 findings, 1 defect — fixing", 0),
      sv("verify pass (P3 fix round 1, 3 items): 2 findings, 0 defects — merged", 60),
    ];
    expect(dedupVerifyStatements(events, []).rounds).toMatchObject([
      { round: 1, batch: null, defects: 1 },
      { round: 1, batch: null, defects: 0 },
    ]);
  });

  test("the compliance counts read three verify rounds", () => {
    const input: LedgerInput = {
      merges: [],
      gates: [],
      reviewTyped: [],
      reviews: [],
      confirms: [],
      campaignSessions: new Set(),
      verifyEvents: [1, 2, 3].map((n, i) => sv(b(n, same), i * 600)),
    };
    expect(buildPipelineLedger(input).compliance.verifyRounds).toBe(3);
  });
});

describe("the silence flags across batches", () => {
  const URL_A = "https://github.com/RuneLind/claude-usage/pull/12";
  const review = (id: string, sec: number, head: string): LedgerReview => ({
    toolUseId: id,
    sessionId: "s1",
    timestamp: at(sec),
    prNumber: 12,
    agentId: null,
    findingsCount: null,
    empirical: false,
    verdictQuote: "",
    hasVerdict: false,
    quote: `Review target: ${URL_A}\n\nAdversarial verify of ${head} on #12. Scope: ONLY the fix diff.`,
  });
  const unstated = (reviews: LedgerReview[], verify: ReturnType<typeof sv>[]) =>
    silenceFlags([], reviews, verify, []).filter((f) => f.kind === "verify-unstated").length;

  test("each batch's verify launch is answered by its batch line", () => {
    const reviews = [1, 2, 3].map((n) => review(`r${n}`, n * 600, `fix round 1 batch ${n}`));
    const verify = [1, 2, 3].map((n) => sv(line("#12 ", String(n)), n * 600 + 300));
    expect(unstated(reviews, verify)).toBe(0);
  });

  test("a campaign merge after batch lines reads one fix round and asks for its rebuild check", () => {
    type M = Parameters<typeof silenceFlags>[0][number];
    const m: M = {
      sessionId: "s1",
      timestamp: at(5000),
      prNumber: 40,
      campaignIndex: 3,
      gates: { "gate-campaign": {} } as unknown as M["gates"],
    };
    const verify = [1, 2, 3].map((n) => sv(line("P3 ", String(n)), n * 600));
    const flags = silenceFlags([m], [], verify, []);
    expect(flags.map((f) => [f.kind, f.target])).toEqual([["rebuild-check-missing", "#40"]]);
  });
});

/**
 * FIX ROUND 1 — one batch reader on both ends (B1), the skip forms read it
 * (B2), and a batchless restatement of a batched round counts no round (B3).
 */
describe("B1: extractor and parser agree on every batch spelling", () => {
  const T = ": 2 findings, 1 defect (1 injected) — red→green 2/2 — ok";
  // [bracket, expected [scope, round, batch, items] or null for a refusal]
  const TABLE: [string, [string | null, number, number, number] | null][] = [
    ["(P3 fix round 1 batch 2, 3 items)", ["p3", 1, 2, 3]],
    ["(P3 fix round 1, batch 2, 3 items)", ["p3", 1, 2, 3]],
    ["(fix round 1 (batch 2), 3 items)", [null, 1, 2, 3]],
    ["(fix round 1 batch 2/3, 3 items)", [null, 1, 2, 3]],
    ["(fix round 1 batch 2 of 3, 3 items)", [null, 1, 2, 3]],
    ["(fix round 1 batch 2, 3 items)", [null, 1, 2, 3]],
    ["(fix round 1 batch 2, 3 items)", [null, 1, 2, 3]],
    ["(P1 class-check sweep batch 2, 3 items)", ["p1", 3, 2, 3]],
    ["(fix round 1 batch-2, 3 items)", null],
    ["(fix round 1 batches 1-2, 3 items)", null],
    ["(fix round 1batch 2, 3 items)", null],
    ["(P3 fix round 1, 3 items, batch 2)", null],
    ["(fix round 1 batch 2.5, 3 items)", null],
    ["(fix round 1 batch 2 batch 3, 3 items)", null],
    ["(fix round 1 batch 2 3 items)", null],
    ["(fix round 1 batch, 3 items)", null],
    ["(fix round 2 batch of 4)", null],
    ["(fix round 1 batch A, 3 items)", null],
    ["(fix round 1 batch 2a, 3 items)", null],
    ["(fix round batch 2, 3 items)", null],
    ["(fix round 1 (batch 0), 3 items)", null],
  ];
  test.each(TABLE)("%s", (bracket, want) => {
    const l = `verify pass ${bracket}${T}`;
    const parsed = parseVerifyStatements(l);
    expect(mint(l)).toHaveLength(parsed.length);
    if (want === null) expect(parsed).toEqual([]);
    else expect(parsed.map((s) => [s.scope, s.round, s.batch, s.items])).toEqual([want]);
  });

  test("a name ending in `batch` is a scope, not a batch", () => {
    const l = "verify pass (fix round 1, 3 items, a/b@x-batch): 2 findings, 0 defects — ok";
    expect(mint(l)).toHaveLength(1);
    expect(parseVerifyStatements(l)).toMatchObject([{ round: 1, batch: null, items: 3, scope: "a/b@x-batch" }]);
  });
});

describe("B2: every skip form reads the batch", () => {
  const skipRounds = (lines: string[]) =>
    dedupVerifyStatements(lines.map((l, i) => sv(l, i * 600)), []).rounds.map((s) => [s.skip, s.round, s.batch]);

  test("two skipped batches named in the reason are two skip rounds", () => {
    expect(
      skipRounds([
        "verify pass skipped: comments only (fix round 1 batch 1)",
        "verify pass skipped: comments only (fix round 1 batch 2)",
      ]),
    ).toEqual([
      [true, 1, 1],
      [true, 1, 2],
    ]);
  });

  test("two skipped batches named in the head are two skip rounds", () => {
    expect(
      skipRounds(["verify pass skipped (fix round 1 batch 1): comments only", "verify pass skipped (fix round 1 batch 2): comments only"]),
    ).toEqual([
      [true, 1, 1],
      [true, 1, 2],
    ]);
  });

  test("the reason form reads the items behind its batch", () => {
    expect(parseVerifyStatements("verify pass skipped: comments only (fix round 1 batch 2, 3 items)")).toMatchObject([
      { skip: true, round: 1, batch: 2, items: 3 },
    ]);
  });

  test.each([
    "verify pass skipped (P3 fix round 2 batch 0, 3 items): comments only",
    "verify pass skipped (fix round 2 batch-2): comments only",
    "verify pass skipped: comments only (fix round 1 batch 2.5)",
    "verify pass skipped: comments only (fiksrunde 1 batch A)",
  ])("a malformed batch refuses the skip on both ends: %s", (l) => {
    expect(mint(l)).toEqual([]);
    expect(parseVerifyStatements(l)).toEqual([]);
  });
});

// D7 (v34, issue #260): a batchless line beside batched ones is its own round.
describe("B3: a batchless line beside batched ones counts its own round (D7)", () => {
  const b = (n: number) => `verify pass (P3 fix round 1 batch ${n}, 3 items): 2 findings, 1 defect (1 injected) — red→green 2/2 — ok`;
  const recap = [
    sv("verify pass (P3 fix round 1): 4 findings, 2 defects (2 injected) — merged", 3000),
    sv("verify pass (P3 fix round 2): 1 finding, 0 defects (0 injected) — merged", 3000),
  ];
  const shape = (rounds: { round: number | null; batch: number | null }[]) => rounds.map((s) => [s.round, s.batch]);

  test("a recap after the batches adds its batchless round 1 and round 2", () => {
    const r = dedupVerifyStatements([sv(b(1), 0), sv(b(2), 600), ...recap], []);
    expect(shape(r.rounds)).toEqual([
      [1, 1],
      [1, 2],
      [1, null],
      [2, null],
    ]);
  });

  test("a batchless line before the batches stays its own round", () => {
    const r = dedupVerifyStatements([recap[0]!, sv(b(1), 3600), sv(b(2), 4200)], []);
    expect(shape(r.rounds)).toEqual([
      [1, null],
      [1, 1],
      [1, 2],
    ]);
    expect(r.rounds[0]).toMatchObject({ findings: 4, defects: 2 });
  });

  test("an unscoped recap of scoped batches is its own round", () => {
    const r = dedupVerifyStatements(
      [sv(b(1), 0), sv(b(2), 600), sv("verify pass (fix round 1): 4 findings, 2 defects — merged", 1200)],
      [],
    );
    expect(shape(r.rounds)).toEqual([
      [1, 1],
      [1, 2],
      [1, null],
    ]);
  });

  test("an unscoped batchless round after a merge is another PR's round", () => {
    const u = (n: number) => `verify pass (fix round 1 batch ${n}, 3 items): 2 findings, 1 defect — ok`;
    const r = dedupVerifyStatements(
      [sv(u(1), 0), sv(u(2), 600), sv("verify pass (fix round 1): 1 finding, 0 defects — ok", 1800)],
      [{ sessionId: "s1", timestamp: at(1200), state: "merged" }],
    );
    expect(shape(r.rounds)).toEqual([
      [1, 1],
      [1, 2],
      [1, null],
    ]);
  });

  test("a batchless round with no batched sibling is unchanged", () => {
    const r = dedupVerifyStatements([sv(b(1), 0), ...recap.slice(1)], []);
    expect(shape(r.rounds)).toEqual([
      [1, 1],
      [2, null],
    ]);
  });
});

/**
 * FIX ROUND 1 BATCH 2 — a verify launch is keyed by its batch (B4), and the
 * template names the line's scope, so a strong slice answers (B5).
 */
describe("B4: a batch's verify launch waits for its own batch line", () => {
  const URL_A = "https://github.com/RuneLind/claude-usage/pull/12";
  const launch = (id: string, sec: number, open: string): LedgerReview => ({
    toolUseId: id,
    sessionId: "s1",
    timestamp: at(sec),
    prNumber: 12,
    agentId: null,
    findingsCount: null,
    empirical: false,
    verdictQuote: "",
    hasVerdict: false,
    quote: `Review target: ${URL_A}\n\n${open} Scope: ONLY the fix diff.`,
  });
  const flagged = (reviews: LedgerReview[], verify: ReturnType<typeof sv>[]) =>
    silenceFlags([], reviews, verify, [])
      .filter((f) => f.kind === "verify-unstated")
      .map((f) => f.timestamp);

  test("batch 2 launching before batch 1's line leaves batch 1 answered", () => {
    const reviews = [
      launch("a", 0, "Adversarial verify of fix round 1 batch 1 on #12."),
      launch("b", 600, "Adversarial verify of fix round 1 batch 2 on #12."),
    ];
    expect(flagged(reviews, [sv(line("#12 ", "1"), 900), sv(line("#12 ", "2"), 1200)])).toEqual([]);
  });

  test("two batch launches inside the fan-out window are two launches", () => {
    const reviews = [
      launch("a", 0, "Adversarial verify of fix round 1 batch 1 on #12."),
      launch("b", 60, "Adversarial verify of fix round 1 batch 2 on #12."),
    ];
    expect(flagged(reviews, [sv(line("#12 ", "1"), 300)])).toEqual([at(60)]);
  });

  test("a batch launch is not answered by another round's line of its batch", () => {
    const reviews = [launch("a", 0, "Adversarial verify of fix round 2 batch 1 on #12.")];
    expect(flagged(reviews, [sv(line("#12 ", "1"), 300)])).toEqual([at(0)]);
  });

  test("a batchless launch is still answered by a batch line", () => {
    const reviews = [launch("a", 0, "Adversarial verify of fix round 1 on #12.")];
    expect(flagged(reviews, [sv(line("#12 ", "1"), 300)])).toEqual([]);
  });

  test.each([
    ["p5 fix round 2 batch 1 on #12.", ["2", 1]],
    ["fix round 1, batch 2 of 3 on #12.", ["1", 2]],
    ["fix round 1 batch 2. scope: only", ["1", 2]],
    ["fix round 1 (batch 2) on #12.", ["1", 2]],
    ["fix round 1 batch 2a on #12.", ["1", null]],
    ["fix round 1 batch-2 on #12.", ["1", null]],
    ["fix round 1 batch 2.5 on #12.", ["1", null]],
    ["fix round 1 on r14-p1-batch.", ["1", null]],
  ])("the brief reader reads %s", (open, [round, batch]) => {
    const m = VERIFY_BRIEF_ROUND_RE.exec(open);
    expect([m?.[1], m?.[2] ? Number(/\d+/.exec(m[2])![0]) : null]).toEqual([round, batch]);
  });

  // v30 fix round 2: a later launch takes only the lines both read, so a
  // round-2 launch leaves round 1's line to round 1.
  test("a batchless launch closes at the next launch of its round on its target", () => {
    const one = "verify pass (#12 fix round 1): 1 finding, 0 defects — ok";
    const two = "verify pass (#12 fix round 2): 1 finding, 0 defects — ok";
    const again = [
      launch("a", 0, "Adversarial verify of fix round 1 on #12."),
      launch("b", 600, "Adversarial verify of fix round 1 on #12."),
    ];
    expect(flagged(again, [sv(one, 900)])).toEqual([at(0)]);
    const next = [
      launch("a", 0, "Adversarial verify of fix round 1 on #12."),
      launch("b", 600, "Adversarial verify of fix round 2 on #12."),
    ];
    expect(flagged(next, [sv(one, 900), sv(two, 1200)])).toEqual([]);
  });
});

describe("B5: the template opening names the line's scope and batch", () => {
  test.each([
    "Adversarial verify of P5 fix round 2 batch 1 on #12.",
    "Adversarial verify of claude-usage #258 fix round 1 on https://github.com/RuneLind/claude-usage/pull/258.",
    "Adversarial verify of RuneLind/claude-usage@r14-p1-batch fix round 1 on the branch.",
    "Adversarial verify of plan-card fix round 1 on #12.",
    "Adversarial verify of orientation fix round 1 on #12.",
    "Adversarial verify of fix round 1 on #12.",
  ])("opens the template: %s", (open) => {
    expect(VERIFY_TEMPLATE_OPEN_RE.test(open)).toBe(true);
    expect(isReviewLaunchPrompt(open)).toBe(true);
  });

  test("a quoted scoped opening is not this brief's", () => {
    expect(VERIFY_TEMPLATE_OPEN_RE.test("> Adversarial verify of P5 fix round 1 on #12.")).toBe(false);
  });

  const URL_A = "https://github.com/RuneLind/claude-usage/pull/12";
  const launch = (id: string, sec: number, open: string): LedgerReview => ({
    toolUseId: id,
    sessionId: "s1",
    timestamp: at(sec),
    prNumber: 12,
    agentId: null,
    findingsCount: null,
    empirical: false,
    verdictQuote: "",
    hasVerdict: false,
    quote: `Review target: ${URL_A}\n\n${open} Scope: ONLY the fix diff.`,
  });
  const p5 = (round: number, batch = "") =>
    `verify pass (P5 fix round ${round}${batch}): 1 finding, 0 defects — red→green 1/1 — ok`;
  const flagged = (reviews: LedgerReview[], verify: ReturnType<typeof sv>[]) =>
    silenceFlags([], reviews, verify, [])
      .filter((f) => f.kind === "verify-unstated")
      .map((f) => f.timestamp);

  test("a P5 session on the template flags only its unstated round", () => {
    const reviews = [1, 2, 3].map((n) => launch(`r${n}`, (n - 1) * 600, `Adversarial verify of P5 fix round ${n} on #12.`));
    expect(flagged(reviews, [sv(p5(1), 300), sv(p5(2), 900)])).toEqual([at(1200)]);
  });

  test("a P5 batch opening is read for its batch", () => {
    const reviews = [
      launch("a", 0, "Adversarial verify of P5 fix round 1 batch 1 on #12."),
      launch("b", 60, "Adversarial verify of P5 fix round 1 batch 2 on #12."),
    ];
    expect(flagged(reviews, [sv(p5(1, " batch 1"), 300)])).toEqual([at(60)]);
  });
});

describe("fix round 2: a batch's siblings are its own scope's", () => {
  const T = "1 finding, 0 defects (0 injected) — ok";
  const L = (head: string) => `verify pass (${head}): ${T}`;
  const merged = (sec: number) => [{ sessionId: "s1", timestamp: at(sec), state: "merged" as const }];
  const rounds = (events: ReturnType<typeof sv>[], merges: ReturnType<typeof merged> = []) =>
    dedupVerifyStatements(events, merges).rounds.map((s) => [s.scope, s.round, s.batch]);

  test("R2-1: another PR's batchless round after its batches is its own round", () => {
    expect(
      rounds([
        sv(L("claude-usage #250 fix round 1 batch 1"), 0),
        sv(L("claude-usage #250 fix round 1 batch 2"), 60),
        sv(L("claude-usage #251 fix round 1"), 120),
      ]),
    ).toEqual([
      ["claude-usage #250", 1, 1],
      ["claude-usage #250", 1, 2],
      ["claude-usage #251", 1, null],
    ]);
  });

  test("R2-1: another PR's batchless round before the batches is not their batch 1", () => {
    expect(
      rounds([
        sv(L("claude-usage #251 fix round 1"), 0),
        sv(L("claude-usage #250 fix round 1 batch 1"), 60),
        sv(L("claude-usage #250 fix round 1 batch 2"), 120),
      ]),
    ).toEqual([
      ["claude-usage #251", 1, null],
      ["claude-usage #250", 1, 1],
      ["claude-usage #250", 1, 2],
    ]);
  });

  test.each([
    ["no merge", []],
    ["a merge between", merged(60)],
  ])("R2-1: a P4 round after P3's batch stays, %s", (_name, merges) => {
    expect(rounds([sv(L("P3 fix round 1 batch 1"), 0), sv(L("P4 fix round 1"), 120)], merges)).toEqual([
      ["p3", 1, 1],
      ["p4", 1, null],
    ]);
  });

  // D7 (v34): every line below that v28–v33 folded across keys is its own round.
  test("D7: an unscoped recap of P3's batches is its own round", () => {
    expect(
      rounds([sv(L("P3 fix round 1 batch 1"), 0), sv(L("P3 fix round 1 batch 2"), 60), sv(L("fix round 1"), 120)]),
    ).toEqual([
      ["p3", 1, 1],
      ["p3", 1, 2],
      [null, 1, null],
    ]);
  });

  test.each([
    ["no merge", []],
    ["a merge between", merged(60)],
  ])("D7: an unscoped round before a scoped batch stays apart, %s", (_name, merges) => {
    expect(rounds([sv(L("fix round 1"), 0), sv(L("P3 fix round 1 batch 1"), 120)], merges)).toEqual([
      [null, 1, null],
      ["p3", 1, 1],
    ]);
  });

  test.each([
    ["no merge", []],
    ["a merge between", merged(60)],
  ])("D7: a scoped batchless line after an unscoped batch stays apart, %s", (_name, merges) => {
    expect(rounds([sv(L("fix round 1 batch 1"), 0), sv(L("P3 fix round 1"), 120)], merges)).toEqual([
      [null, 1, 1],
      ["p3", 1, null],
    ]);
  });

  test("D7: P3's batchless round, an unscoped batch 1 and P3's batch 2 are three rounds", () => {
    expect(
      rounds([sv(L("P3 fix round 1"), 0), sv(L("fix round 1 batch 1"), 30), sv(L("P3 fix round 1 batch 2"), 120)]),
    ).toEqual([
      ["p3", 1, null],
      [null, 1, 1],
      ["p3", 1, 2],
    ]);
  });

  test("D7: a recap after a merge adds its batchless round 1 and folds its round 2", () => {
    expect(
      rounds(
        [
          sv(L("fix round 1 batch 1"), 0),
          sv(L("fix round 1 batch 2"), 60),
          sv(L("fix round 2"), 120),
          sv(`${L("fix round 1")}\n${L("fix round 2")}`, 600),
        ],
        merged(300),
      ),
    ).toEqual([
      [null, 1, 1],
      [null, 1, 2],
      [null, 2, null],
      [null, 1, null],
    ]);
  });

  // Fix round 1 batch 1: the batch-named skip restates the loose one (same reason).
  test("D7: a loose skip restated with its batch, and a batchless one, are two rounds", () => {
    expect(
      rounds([
        sv("verify pass skipped: comments only", 0),
        sv("verify pass skipped (P3 fix round 1 batch 1): comments only", 30),
        sv("verify pass skipped (P3 fix round 1): comments only", 60),
      ]),
    ).toEqual([
      ["p3", 1, 1],
      ["p3", 1, null],
    ]);
  });

  test("D7: P3 round 1, P3 batch 1 and an unscoped batch 1 are three rounds", () => {
    expect(
      rounds([sv(L("P3 fix round 1"), 0), sv(L("P3 fix round 1 batch 1"), 60), sv(L("fix round 1 batch 1"), 120)]),
    ).toEqual([
      ["p3", 1, null],
      ["p3", 1, 1],
      [null, 1, 1],
    ]);
  });
});

describe("fix round 2: the guard sees the whole bracket", () => {
  const T = ": 1 finding, 0 defects (0 injected) — ok";
  test.each([
    ["a batch after a nested scope and a comma", `verify pass (fix round 1 (P3), batch 2, 3 items)${T}`],
    ["a batch after a nested scope", `verify pass (fix round 1 (P3) batch 2)${T}`],
    ["a second batch after a nested bracket", `verify pass (fix round 1 (batch 2), 3 items (x), batch 3)${T}`],
    ["a batch inside a nested bracket", `verify pass (fix round 1 (P3 batch 2), 3 items)${T}`],
    ["a skip's head batch after a nested bracket", "verify pass skipped (fix round 1 (x) batch-2): comments only"],
    ["a skip's reason batch after a dash", "verify pass skipped: comments only (fix round 1 – batch-2)"],
    ["R2-3 M5: a malformed sweep batch", `verify pass (class-check sweep batch-2, 3 items)${T}`],
  ])("%s refuses on both ends", (_name, l) => {
    expect(mint(l)).toEqual([]);
    expect(parseVerifyStatements(l)).toEqual([]);
  });

  test("the refused line restates no batch: batch 1 stays one round", () => {
    const r = dedupVerifyStatements(
      [sv(`verify pass (fix round 1 batch 1)${T}`, 0), sv(`verify pass (fix round 1 (P3), batch 2, 3 items)${T}`, 60)],
      [],
    );
    expect([r.statements, r.rounds.map((s) => s.batch)]).toEqual([1, [1]]);
  });

  test.each([
    ["a nested scope with no batch", `verify pass (fix round 1 (P3), 3 items)${T}`, null],
    ["a nested bracket after a well-formed batch", `verify pass (fix round 1 batch 2, 3 items (x))${T}`, 2],
    ["a skip head with no bracket, batch past the dash", "verify pass skipped for fix round 1 — batch was docs-only", null],
  ])("%s still mints and parses", (_name, l, batch) => {
    expect(mint(l)).toHaveLength(1);
    expect(parseVerifyStatements(l)).toMatchObject([{ round: 1, batch }]);
  });
});

/**
 * FIX ROUND 2 BATCH 2 — one run width on both ends, wide enough for every
 * mandated scope (R2-4), and a fan-out with a batchless launch in it reads as
 * one batchless launch (R2-5, R2-6).
 */
describe("R2-4: every mandated scope fits the run on both ends", () => {
  const SCOPES: [string, string, string][] = [
    ["a PR URL", "https://github.com/RuneLind/claude-usage/pull/258", "https://github.com/runelind/claude-usage/pull/258"],
    ["<repo> #<n>", "claude-usage #258", "claude-usage #258"],
    ["a branch", "RuneLind/claude-usage@r14-p1-batch", "runelind/claude-usage@r14-p1-batch"],
    ["a named slice", "plan-card", "plan-card"],
    ["a slice", "P3", "p3"],
  ];
  const rows = SCOPES.flatMap(([name, sc, key]) =>
    (["pass", "skip"] as const).flatMap((kind) =>
      [null, 2].flatMap((batch) =>
        (["leading", "trailing"] as const).map((pos) => [name, kind, batch, pos, sc, key] as const),
      ),
    ),
  );
  test.each(rows)("%s, %s, batch %p, %s", (_name, kind, batch, pos, sc, key) => {
    const b = batch === null ? "" : ` batch ${batch}`;
    const inner = pos === "leading" ? `${sc} fix round 1${b}, 3 items` : `fix round 1${b}, 3 items, ${sc}`;
    const l =
      kind === "pass"
        ? `verify pass (${inner}): 1 finding, 0 defects (0 injected) — red→green 1/1 — merged`
        : `verify pass skipped (${inner}): comments only`;
    expect(mint(l)).toHaveLength(1);
    const sts = parseVerifyStatements(l);
    expect(sts).toMatchObject([{ skip: kind === "skip", round: 1, batch, items: 3 }]);
    // A skip reads its scope from the head only, as at v27 (a declared residual).
    if (kind === "pass" || pos === "leading") expect(sts[0]!.scope).toBe(key);
    if (kind === "skip") expect(sts[0]!.disposition).toContain("comments only");
  });

  test.each([
    "verify pass (fix round 1 batch 1/2, 3 items, claude-usage #250): 1 finding, 0 defects — ok",
    "verify pass (fix round 1 (batch 2), 3 items, claude-usage #250): 1 finding, 0 defects — ok",
  ])("a total or bracketed batch before a trailing scope mints and parses: %s", (l) => {
    expect(mint(l)).toHaveLength(1);
    expect(parseVerifyStatements(l)).toMatchObject([{ round: 1, scope: "claude-usage #250", items: 3 }]);
  });

  // The run is counted after the round's number: `, x…x)` is n characters.
  test.each([118, 119, 120, 121, 122])("a %i-character run: the ends agree", (n) => {
    const l = `verify pass (fix round 1, ${"x".repeat(n - 3)}): 1 finding, 0 defects — ok`;
    expect(mint(l).length).toBe(parseVerifyStatements(l).length);
    expect(mint(l).length).toBe(n <= 120 ? 1 : 0);
  });

  test("a skip's bracket past the 80-character parenthetical still mints and parses", () => {
    const sc = "RuneLind/claude-usage@r14-p1-batch-with-a-much-longer-branch-name";
    const l = `verify pass skipped (${sc} fix round 1 batch 2, 3 items): comments only`;
    expect(mint(l)).toHaveLength(1);
    expect(parseVerifyStatements(l)).toMatchObject([{ skip: true, scope: sc.toLowerCase(), round: 1, batch: 2, items: 3 }]);
  });

  // DECLARED RESIDUALS of the 120-character run, pinned so closing one is a
  // decision: a second bracket before the colon, and a skip word in a later
  // bracket, are read as this statement's (both refused at 40 by width alone).
  test.each([
    ["a second batch bracket", "verify pass (fix round 1 batch 1, 3 items) and (fix round 1 batch 2, 3 items): 2 findings — ok", false, 1],
    ["a skip word in a later bracket", "verify pass (fix round 1, 0 defects) + round 2 tests-and-comments only (verify skipped: comments only)", true, null],
  ])("residual, still minting: %s", (_name, l, skip, batch) => {
    expect(mint(l)).toHaveLength(1);
    expect(parseVerifyStatements(l)).toMatchObject([{ skip, round: 1, batch }]);
  });

  test("a colon past a quotation mints on neither end", () => {
    const l = `verify pass (fix round 1 "x"): 1 finding, 0 defects — ok`;
    expect(mint(l)).toEqual([]);
    expect(parseVerifyStatements(l)).toEqual([]);
  });
});

// v34 (R15-3): a fan-out folds only launches of one target, round and batch.
describe("R2-5/R2-6: a batchless launch and a batched one are two launches (v34)", () => {
  const URL_A = "https://github.com/RuneLind/claude-usage/pull/12";
  const launch = (id: string, sec: number, open: string): LedgerReview => ({
    toolUseId: id,
    sessionId: "s1",
    timestamp: at(sec),
    prNumber: 12,
    agentId: null,
    findingsCount: null,
    empirical: false,
    verdictQuote: "",
    hasVerdict: false,
    quote: `Review target: ${URL_A}\n\n${open} Scope: ONLY the fix diff.`,
  });
  const flagged = (reviews: LedgerReview[], verify: ReturnType<typeof sv>[]) =>
    silenceFlags([], reviews, verify, [])
      .filter((f) => f.kind === "verify-unstated")
      .map((f) => f.timestamp);

  test("v34: a batchless launch then a batched one, one batch line: the batchless launch is silent", () => {
    const reviews = [
      launch("a", 0, "Adversarial verify of fix round 1 on #12."),
      launch("b", 10, "Adversarial verify of fix round 1 batch 1 on #12."),
    ];
    expect(flagged(reviews, [sv("verify pass (#12 fix round 1 batch 1, 2 items): 1 finding, 0 defects — ok", 300)])).toEqual([
      at(0),
    ]);
  });

  test("v34: a batched launch then a batchless one, one batchless line: the batch launch is silent", () => {
    const reviews = [
      launch("a", 0, "Adversarial verify of fix round 1 batch 1 on #12."),
      launch("b", 10, "Adversarial verify of fix round 1 on #12."),
    ];
    expect(flagged(reviews, [sv("verify pass (#12 fix round 1, 2 items): 1 finding, 0 defects — ok", 300)])).toEqual([
      at(0),
    ]);
  });

  test("v34: two finders of one round and batch fold, and one line answers them", () => {
    const reviews = [
      launch("a", 0, "Adversarial verify of fix round 1 batch 1 on #12."),
      launch("b", 10, "Adversarial verify of fix round 1 batch 1 on #12."),
    ];
    expect(flagged(reviews, [sv("verify pass (#12 fix round 1 batch 1, 2 items): 1 finding, 0 defects — ok", 300)])).toEqual([]);
  });

  test("v34: two launches whose briefs state no round are two, each needing its line", () => {
    const reviews = [launch("a", 0, "Scoped verify pass on ONE fix diff."), launch("b", 30, "Scoped verify pass on ONE fix diff.")];
    const one = sv("verify pass (#12 fix round 1 batch 1, 2 items): 1 finding, 0 defects — ok", 300);
    expect(flagged(reviews, [one])).toEqual([at(0)]);
    // A restatement of the same line answers no second launch...
    expect(flagged(reviews, [one, sv(one.quote, 400)])).toEqual([at(0)]);
    // ...and a second line does.
    expect(flagged(reviews, [one, sv("verify pass (#12 fix round 1 batch 2, 2 items): 2 findings, 0 defects — ok", 400)])).toEqual([]);
  });

  test("R2-6 M3: a batch launch's window is not closed by another round's launch of that batch", () => {
    const reviews = [
      launch("a", 0, "Adversarial verify of fix round 1 batch 1 on #12."),
      launch("b", 600, "Adversarial verify of fix round 2 batch 1 on #12."),
    ];
    expect(flagged(reviews, [sv("verify pass (#12 fix round 1 batch 1, 2 items): 1 finding, 0 defects — ok", 900)])).toEqual([
      at(600),
    ]);
  });

  test("R2-6 M14: `batch 2 of 3` in a brief is batch 2", () => {
    const reviews = [launch("a", 0, "Adversarial verify of fix round 1 batch 2 of 3 on #12.")];
    expect(flagged(reviews, [sv("verify pass (#12 fix round 1 batch 2, 2 items): 1 finding, 0 defects — ok", 300)])).toEqual([]);
  });
});

/**
 * THE DEDUP UNDER D7 (v34, issue #260) — a specification table, every row a
 * test. A statement A and a later statement B of one session share a key only
 * when they name the same strong scope (`P3`), or both a weak or no scope
 * (`plan-card` keys as none), AND the same batch (or both none). Nothing folds
 * across keys: v28–v33's `sameSet`/`sameBatch` absorb is gone. Within a
 * strongly scoped key, another tally is a second round, merge or none (D7,
 * overnight ruling 2026-10-19), and the same tally restates the round; an
 * unscoped key carries its tally (v27), so another tally is another key, and a
 * merge before a line-opening restatement splits it.
 */
describe("D7: the dedup table, A then B", () => {
  const SC: Record<string, string> = { S1: "P3 ", S2: "P4 ", W: "plan-card ", N: "" };
  const BT: Record<string, string> = { b1: " batch 1", b2: " batch 2", "-": "" };
  const TALLY = ["2 findings, 1 defect (1 injected)", "1 finding, 0 defects (0 injected)"];
  const stmt = (scope: string, batch: string, tally: string, round = 1, bullet = false) =>
    `${bullet ? "- " : ""}verify pass (${SC[scope]}fix round ${round}${BT[batch]}, 3 items): ${tally} — ok`;
  const CTX = ["no merge", "a merge, B opens its line", "a merge, B bulleted"] as const;
  /**
   * [A scope, A batch, B scope, B batch, outcomes]. Outcomes: same tally in
   * the three contexts, then a different tally in the three. `2` is two
   * rounds; `1=` one round of the shared tally; `1B` one round of B's tally.
   */
  const STRONG = "1= 1= 1= / 2 2 2";
  const LOOSE = "1= 2 1= / 2 2 2";
  const APART = "2 2 2 / 2 2 2";
  const TABLE: [string, string, string, string, string][] = [
    ["S1", "b1", "S1", "b1", STRONG],
    ["S1", "-", "S1", "-", STRONG],
    ["S1", "b1", "S1", "b2", APART],
    ["S1", "b1", "S1", "-", APART],
    ["S1", "-", "S1", "b1", APART],
    ["S1", "b1", "S2", "b1", APART],
    ["S1", "-", "S2", "-", APART],
    ["S1", "b1", "W", "b1", APART],
    ["S1", "-", "W", "-", APART],
    ["S1", "b1", "N", "b1", APART],
    ["S1", "b1", "N", "-", APART],
    ["S1", "-", "N", "b1", APART],
    ["S1", "-", "N", "-", APART],
    ["W", "b1", "S1", "b1", APART],
    ["W", "-", "S1", "-", APART],
    ["N", "b1", "S1", "b1", APART],
    ["N", "-", "S1", "b1", APART],
    ["N", "b1", "S1", "-", APART],
    ["N", "-", "S1", "-", APART],
    ["W", "b1", "W", "b1", LOOSE],
    ["W", "-", "W", "-", LOOSE],
    ["W", "b1", "N", "b1", LOOSE],
    ["W", "-", "N", "-", LOOSE],
    ["N", "b1", "W", "b1", LOOSE],
    ["N", "-", "W", "-", LOOSE],
    ["N", "b1", "N", "b1", LOOSE],
    ["N", "-", "N", "-", LOOSE],
    ["W", "b1", "W", "b2", APART],
    ["W", "b1", "W", "-", APART],
    ["W", "-", "N", "b1", APART],
    ["N", "b1", "W", "-", APART],
    ["N", "b1", "N", "b2", APART],
    ["N", "b1", "N", "-", APART],
    ["N", "-", "N", "b1", APART],
  ];
  const ROWS = TABLE.flatMap(([a, ba, b, bb, outcomes]) =>
    outcomes
      .replace(" / ", " ")
      .split(" ")
      .map((want, i) => [a, ba, b, bb, i < 3 ? "same tally" : "another tally", CTX[i % 3]!, want] as const),
  );
  const run = (a: string, ba: string, b: string, bb: string, same: boolean, ctx: (typeof CTX)[number], round = 1) =>
    dedupVerifyStatements(
      [sv(stmt(a, ba, TALLY[0]!), 0), sv(stmt(b, bb, TALLY[same ? 0 : 1]!, round, ctx === CTX[2]), 600)],
      ctx === CTX[0] ? [] : [{ sessionId: "s1", timestamp: at(300), state: "merged" }],
    );

  test.each(ROWS)("%s %s then %s %s, %s, %s: %s", (a, ba, b, bb, tallies, ctx, want) => {
    const r = run(a, ba, b, bb, tallies === "same tally", ctx);
    expect(r.statements).toBe(2);
    const got =
      r.rounds.length === 2 ? "2" : tallies === "same tally" ? "1=" : r.rounds[0]!.findings === 2 ? "1A" : "1B";
    expect(got).toBe(want);
    // A folded pair shares its batch.
    if (r.rounds.length === 1) expect(r.rounds[0]!.batch).toBe(ba === "-" ? null : 1);
    // Two rounds keep both lines' own scope and batch.
    if (r.rounds.length === 2) expect(r.rounds.map((s) => s.batch)).toEqual([ba === "-" ? null : 1, bb === "-" ? null : bb === "b1" ? 1 : 2]);
  });

  // Another round number is another finding set, whatever else the pair shares.
  test.each(TABLE.map(([a, ba, b, bb]) => [a, ba, b, bb] as const))("%s %s then %s %s of round 2: two rounds", (a, ba, b, bb) => {
    expect(run(a, ba, b, bb, true, CTX[0], 2).rounds.map((s) => s.round)).toEqual([1, 2]);
  });
});

describe("D7: three-statement chains keep every key apart", () => {
  const T1 = "1 finding, 0 defects (0 injected) — ok";
  const T2 = "3 findings, 1 defect (1 injected) — ok";
  const L = (head: string, tally = T1) => `verify pass (${head}): ${tally}`;
  type Step = string | { merge: true };
  // Each chain folded to fewer rounds under v28–v33 (the old row's name is kept in brackets).
  const CHAINS: [string, Step[], [string | null, number, number | null, number][]][] = [
    [
      "(a) P3 r1, unscoped b1, P3 b1: three keys",
      [L("P3 fix round 1"), L("fix round 1 batch 1"), L("P3 fix round 1 batch 1")],
      [
        ["p3", 1, null, 1],
        [null, 1, 1, 1],
        ["p3", 1, 1, 1],
      ],
    ],
    [
      "(c) unscoped b1, P4 b1, P3 r1: three keys",
      [L("fix round 1 batch 1"), L("P4 fix round 1 batch 1", T2), L("P3 fix round 1")],
      [
        [null, 1, 1, 1],
        ["p4", 1, 1, 3],
        ["p3", 1, null, 1],
      ],
    ],
    [
      "(d) P3 r1, unscoped b1, a merge, a re-tallied P3 r1 that opens its line: the merge splits P3's key",
      [L("P3 fix round 1"), L("fix round 1 batch 1"), { merge: true }, L("P3 fix round 1", T2)],
      [
        ["p3", 1, null, 1],
        [null, 1, 1, 1],
        ["p3", 1, null, 3],
      ],
    ],
    [
      "(d') ...and with no merge the re-tally is a second P3 round too (D7)",
      [L("P3 fix round 1"), L("fix round 1 batch 1"), L("P3 fix round 1", T2)],
      [
        ["p3", 1, null, 1],
        [null, 1, 1, 1],
        ["p3", 1, null, 3],
      ],
    ],
    [
      "(h) P3 r1, an unscoped r1 of another tally, P3 b1: three keys",
      [L("P3 fix round 1"), L("fix round 1", T2), L("P3 fix round 1 batch 1")],
      [
        ["p3", 1, null, 1],
        [null, 1, null, 3],
        ["p3", 1, 1, 1],
      ],
    ],
    [
      "(2) a weak round around P3's batch restates itself",
      [L("plan-card fix round 1"), L("P3 fix round 1 batch 1"), L("plan-card fix round 1")],
      [
        ["plan-card", 1, null, 1],
        ["p3", 1, 1, 1],
      ],
    ],
    [
      "(2') a weak round and an unscoped one of its tally share v27's key",
      [L("plan-card fix round 1"), L("P3 fix round 1"), L("fix round 1")],
      [
        ["plan-card", 1, null, 1],
        ["p3", 1, null, 1],
      ],
    ],
    [
      "(3) unscoped b1, a merge, unscoped r1, P3 b2: three keys",
      [L("fix round 1 batch 1"), { merge: true }, L("fix round 1"), L("P3 fix round 1 batch 2")],
      [
        [null, 1, 1, 1],
        [null, 1, null, 1],
        ["p3", 1, 2, 1],
      ],
    ],
  ];
  test.each(CHAINS)("%s", (_name, steps, want) => {
    const events: ReturnType<typeof sv>[] = [];
    const merges: { sessionId: string; timestamp: string; state: "merged" }[] = [];
    steps.forEach((s, i) =>
      typeof s === "string" ? events.push(sv(s, i * 600)) : merges.push({ sessionId: "s1", timestamp: at(i * 600), state: "merged" }),
    );
    const r = dedupVerifyStatements(events, merges);
    expect(r.rounds.map((s) => [s.scope, s.round, s.batch, s.findings])).toEqual(want);
  });
});

/**
 * THE BATCH GUARD, as a scanner both ends call (`verifyBatchRefused`): the
 * canonical token right after the round's number reads; any other `batch`
 * word — after or inside a nested bracket at any depth, after the items, or a
 * second one — refuses the line on both ends, pass and skip alike. A bracket
 * with no `batch` reads batchless at every depth.
 */
describe("class check: the bracket scanner table", () => {
  const nest = (d: number, inner: string) => "(".repeat(d) + inner + ")".repeat(d);
  // [name, bracket text after `fix round`, expected batch, or "refused"]
  const BRACKETS: [string, string, number | null | "refused"][] = [
    ["canonical", "1 batch 2, 3 items", 2],
    ["canonical, bracketed", "1 (batch 2), 3 items", 2],
    ["no batch", "1, 3 items", null],
    ["after the items", "1, 3 items, batch 2", "refused"],
    ["repeated", "1 batch 2 batch 3, 3 items", "refused"],
    ["repeated after the items", "1 batch 2, 3 items, batch 3", "refused"],
    ["no round number", " batch 2, 3 items", "refused"],
  ];
  for (const d of [1, 2, 3]) {
    BRACKETS.push(
      [`a ${d}-deep group, no batch`, `1 ${nest(d, "x")}, 3 items`, null],
      [`a ${d}-deep group after a canonical batch`, `1 batch 2, 3 items ${nest(d, "x")}`, 2],
      [`after a ${d}-deep group`, `1 ${nest(d, "x")} batch 2, 3 items`, "refused"],
      [`after a ${d}-deep group and a comma`, `1 ${nest(d, "P3")}, batch 2, 3 items`, "refused"],
      [`inside a ${d}-deep group`, `1 ${nest(d, "P3 batch 2")}, 3 items`, "refused"],
      [`alone in a ${d}-deep group`, `1 ${nest(d, "batch 2")}, 3 items`, d === 1 ? 2 : "refused"],
      [`inside a ${d}-deep group after a canonical batch`, `1 batch 2, 3 items ${nest(d, "batch 3")}`, "refused"],
      [`inside a ${d}-deep group past a dash`, `1 – ${nest(d, "a batch")}`, "refused"],
    );
  }
  const T = ": 1 finding, 0 defects (0 injected) — ok";
  const FORMS: [string, (b: string) => string][] = [
    ["pass", (b) => `verify pass (fix round ${b})${T}`],
    ["skip head", (b) => `verify pass skipped (fix round ${b}): comments only`],
    ["skip reason", (b) => `verify pass skipped: comments only (fix round ${b})`],
  ];
  const ROWS = FORMS.flatMap(([form, mk]) => BRACKETS.map(([name, b, want]) => [form, name, mk(b), want] as const));
  test.each(ROWS)("%s, %s: %s", (_form, _name, l, want) => {
    const parsed = parseVerifyStatements(l);
    expect(mint(l)).toHaveLength(parsed.length);
    if (want === "refused") expect(parsed).toEqual([]);
    else expect(parsed.map((s) => [s.round, s.batch])).toEqual([[1, want]]);
  });

  test.each([
    ["defect (e): a batch two groups deep", `verify pass (fix round 1 ((P3 batch 2)), 3 items)${T}`, "refused"],
    ["defect (g): a batch after a two-deep group", `verify pass (fix round 1 ((a)) batch 2)${T}`, "refused"],
    ["defect (g): a batch after a mixed-depth group", `verify pass (fix round 1 (x (y)) batch 2)${T}`, "refused"],
    ["a skip head outside a bracket, a batch before its colon", "verify pass skipped for fix round 1 batch 2: comments only", "refused"],
    ["a skip head outside a bracket, a batch past the dash", "verify pass skipped for fix round 1 — batch was docs-only", null],
    ["a pass bracket closed before the batch", `verify pass (fix round 1, 3 items) batch 2${T}`, null],
    ["a batch past the round's own nested bracket (declared)", "verify pass skipped: comments only ((fix round 1) batch 2)", null],
    ["a skip reason bracket opening 80 characters past the colon", `verify pass skipped:${" ".repeat(80)}(fix round 1 batch-2)`, "refused"],
    ["a skip reason bracket opening 81 characters past the colon", `verify pass skipped:${" ".repeat(81)}(fix round 1 batch-2)`, null],
    ["a class-check sweep, canonical", `verify pass (class-check sweep batch 2, 3 items)${T}`, 2],
    ["a class-check sweep, after a two-deep group", `verify pass (class-check sweep ((x)) batch 2, 3 items)${T}`, "refused"],
    ["a name ending in batch after a nested group", `verify pass (fix round 1 (x), 3 items, a/b@x-batch)${T}`, null],
    ["the second statement of a line still reads after a refused first", `verify pass (fix round 1 ((batch 2)))${T}; verify pass (fix round 2)${T}`, null],
  ] as const)("%s", (_name, l, want) => {
    const parsed = parseVerifyStatements(l);
    expect(mint(l).length > 0).toBe(parsed.length > 0);
    if (want === "refused") expect(parsed).toEqual([]);
    else expect(parsed.at(-1)).toMatchObject({ batch: want });
  });
});
