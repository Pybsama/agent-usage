/**
 * MARKERS v33 — the re-check line and injection per item (round-15 P1,
 * rulings E1 and E2).
 */
import { describe, expect, test } from "bun:test";
import { newPipelineScanState, pipelineEventsFromEntry, PIPELINE_MARKERS_VERSION } from "../src/pipeline-markers";
import {
  buildPipelineLedger,
  dedupRecheckStatements,
  parseRecheckStatement,
  renderPipelineMarkdown,
  silenceFlags,
  type LedgerInput,
  type LedgerRecheckEvent,
  type LedgerVerifyEvent,
} from "../src/pipeline-ledger";

/** The rows the extractor mints for one assistant text block. */
const mint = (text: string) =>
  pipelineEventsFromEntry(
    {
      type: "assistant",
      uuid: "probe",
      timestamp: "2026-10-20T00:00:00.000Z",
      sessionId: "probe",
      message: { role: "assistant", content: [{ type: "text", text }] },
    },
    { sourceFile: "probe", isProjectRoot: () => false, fallbackProject: "p", host: "h" },
    newPipelineScanState(),
  );
const rechecks = (text: string) => mint(text).filter((e) => e.kind === "fix-recheck");

const VALID = "re-check (P3 fix round 1 batch 2): 3 remaining, 2 still apply, 1 dropped, 1 rewritten";

describe("the re-check line mints fix-recheck (E1)", () => {
  test("the version is at least 33 (v34 kept the re-check line)", () => {
    expect(PIPELINE_MARKERS_VERSION).toBeGreaterThanOrEqual(33);
  });

  test("a valid line mints one row, and its quote re-reads as the statement", () => {
    const rows = rechecks(VALID);
    expect(rows.length).toBe(1);
    expect(parseRecheckStatement(rows[0]!.quote)).toEqual({
      scope: "p3",
      round: 1,
      batch: 2,
      remaining: 3,
      stillApply: 2,
      dropped: 1,
      rewritten: 1,
    });
  });

  test("leading bold and emphasis, a bullet, a PR URL scope and `still applies` all read", () => {
    for (const line of [
      `**${VALID}**`,
      `- **Re-check (P3 fix round 1 batch 2):** 3 remaining, 2 still apply, 1 dropped, 1 rewritten`,
      "_re-check (https://github.com/RuneLind/claude-usage/pull/278 fix round 2 batch 3)_: 4 remaining, 4 still apply, 0 dropped, 0 rewritten",
      "re-check (claude-usage #250 fix round 1 batch 2): 2 remaining, 1 still applies, 1 dropped, 1 rewritten",
      "re-check (fix round 1 batch 2): 1 remaining, 1 still apply, 0 dropped, 0 rewritten",
    ])
      expect([line, rechecks(line).length]).toEqual([line, 1]);
  });

  test("bad arithmetic mints nothing: A + X must equal M, W must not exceed A", () => {
    for (const line of [
      "re-check (P3 fix round 1 batch 2): 3 remaining, 2 still apply, 2 dropped, 0 rewritten",
      "re-check (P3 fix round 1 batch 2): 3 remaining, 1 still apply, 1 dropped, 0 rewritten",
      "re-check (P3 fix round 1 batch 2): 3 remaining, 1 still apply, 2 dropped, 2 rewritten",
    ]) {
      expect(rechecks(line)).toEqual([]);
      expect(parseRecheckStatement(line)).toBeNull();
    }
    // The boundary: W = A reads.
    expect(rechecks("re-check (P3 fix round 1 batch 2): 3 remaining, 1 still apply, 2 dropped, 1 rewritten").length).toBe(1);
  });

  test("a batchless re-check is refused: the rule is about batch 2 or later", () => {
    expect(rechecks("re-check (P3 fix round 1): 3 remaining, 2 still apply, 1 dropped, 1 rewritten")).toEqual([]);
  });

  test("the rule's own template, a quoted line and a code span mint nothing", () => {
    for (const line of [
      'It states the result in prose: *"re-check (<scope> fix round N batch B): M remaining, A still apply, X dropped, W rewritten"*',
      `the rule says "${VALID}"`,
      `\`${VALID}\``,
    ])
      expect(rechecks(line)).toEqual([]);
  });

  test("the line mints no other kind", () => {
    expect(mint(VALID).map((e) => e.kind)).toEqual(["fix-recheck"]);
  });
});

const rc = (sessionId: string, timestamp: string, quote: string): LedgerRecheckEvent => ({ sessionId, timestamp, quote });
const vf = (sessionId: string, timestamp: string, quote: string): LedgerVerifyEvent => ({ sessionId, timestamp, quote });
const AFTER = "2026-10-20T10:00:00.000Z";
const LATER = "2026-10-20T10:30:00.000Z";
const BEFORE_CUT = "2026-10-19T18:00:00.000Z";
const B2 = "verify pass (P3 fix round 1 batch 2, 2 items): 1 findings, 1 defects (1 injected) — red→green 1/1";

describe("re-check dedup (E1)", () => {
  test("restated identical lines dedup to one, on (session, scope, round, batch)", () => {
    const d = dedupRecheckStatements([rc("s1", AFTER, VALID), rc("s1", LATER, VALID), rc("s2", LATER, VALID)]);
    expect(d.statements).toBe(3);
    expect(d.rechecks.length).toBe(2);
  });

  test("a later re-tally of one key replaces the earlier; another batch is another key", () => {
    const d = dedupRecheckStatements([
      rc("s1", AFTER, VALID),
      rc("s1", LATER, "re-check (P3 fix round 1 batch 2): 3 remaining, 3 still apply, 0 dropped, 0 rewritten"),
      rc("s1", LATER, "re-check (P3 fix round 1 batch 3): 1 remaining, 1 still apply, 0 dropped, 0 rewritten"),
    ]);
    expect(d.rechecks.map((r) => [r.batch, r.stillApply])).toEqual([
      [2, 3],
      [3, 1],
    ]);
  });
});

describe("recheck-unstated (E1)", () => {
  const flags = (verify: LedgerVerifyEvent[], recheck: LedgerRecheckEvent[]) =>
    silenceFlags([], [], verify, [], recheck).filter((f) => f.kind === "recheck-unstated");

  test("a batch-2 verify line with no re-check before it is flagged", () => {
    expect(flags([vf("s1", LATER, B2)], [])).toEqual([
      { kind: "recheck-unstated", sessionId: "s1", timestamp: LATER, target: "p3 fix round 1 batch 2" },
    ]);
  });

  test("...and is not flagged with a re-check of the same session, scope, round and batch before it", () => {
    expect(flags([vf("s1", LATER, B2)], [rc("s1", AFTER, VALID)])).toEqual([]);
  });

  test("a re-check AFTER the verify line, or of another session, scope, round or batch, does not answer it", () => {
    const other = [
      rc("s1", "2026-10-20T11:00:00.000Z", VALID),
      rc("s2", AFTER, VALID),
      rc("s1", AFTER, "re-check (P4 fix round 1 batch 2): 3 remaining, 2 still apply, 1 dropped, 1 rewritten"),
      rc("s1", AFTER, "re-check (P3 fix round 2 batch 2): 3 remaining, 2 still apply, 1 dropped, 1 rewritten"),
      rc("s1", AFTER, "re-check (P3 fix round 1 batch 3): 3 remaining, 2 still apply, 1 dropped, 1 rewritten"),
    ];
    expect(flags([vf("s1", LATER, B2)], other).length).toBe(1);
  });

  test("a bad-arithmetic re-check answers nothing", () => {
    const bad = rc("s1", AFTER, "re-check (P3 fix round 1 batch 2): 3 remaining, 2 still apply, 2 dropped, 0 rewritten");
    expect(flags([vf("s1", LATER, B2)], [bad]).length).toBe(1);
  });

  test("a verify line stated before the rule landed is not flagged", () => {
    expect(flags([vf("s1", BEFORE_CUT, B2)], [])).toEqual([]);
  });

  test("batch 1 and a batchless line are never flagged", () => {
    expect(
      flags(
        [
          vf("s1", LATER, "verify pass (P3 fix round 1 batch 1, 3 items): 1 findings, 0 defects (0 injected)"),
          vf("s1", LATER, "verify pass (P3 fix round 1, 3 items): 1 findings, 0 defects (0 injected)"),
        ],
        [],
      ),
    ).toEqual([]);
  });

  test("a restated verify line is one flag; a batched skip is flagged like a pass", () => {
    expect(flags([vf("s1", LATER, B2), vf("s1", "2026-10-20T10:31:00.000Z", B2)], []).length).toBe(1);
    expect(flags([vf("s1", LATER, "verify pass skipped (P3 fix round 1 batch 2, 1 items): docs-only")], []).length).toBe(1);
  });

  test("a repo-qualified PR scope and the bare `#N` are one scope", () => {
    const v = vf("s1", LATER, "verify pass (claude-usage #250 fix round 1 batch 2, 2 items): 0 findings, 0 defects (0 injected)");
    const r = rc("s1", AFTER, "re-check (#250 fix round 1 batch 2): 2 remaining, 2 still apply, 0 dropped, 0 rewritten");
    expect(flags([v], [r])).toEqual([]);
  });
});

describe("injection per item (E2)", () => {
  const T = (i: number) => new Date(Date.parse("2026-10-20T08:00:00.000Z") + i * 60_000).toISOString();
  // Hand-computed set. Each line is its own scope, so none folds into another.
  const LINES: [string, string][] = [
    ["s1", "verify pass (P1 fix round 1, 2 items): 3 findings, 1 defects (1 injected)"], // none, K=2, I=1
    ["s1", "verify pass (P2 fix round 1 batch 1, 3 items): 2 findings, 0 defects (0 injected)"], // 1, K=3, I=0
    ["s1", "verify pass (P2 fix round 1 batch 2, 1 items): 2 findings, 2 defects (2 injected)"], // 2, K=1, I=2
    ["s1", "verify pass (P3 fix round 1 batch 5, 8 items): 4 findings, 3 defects (1 injected)"], // 5+, K=8, I=1
    ["s1", "verify pass (P4 fix round 1, 5 items): 1 findings, 1 defects (1 injected)"], // none, K=5, I=1
    // Excluded: K stated, no I slot.
    ["s1", "verify pass (P5 fix round 1, 4 items): 2 findings, 1 defects"],
    // Excluded: I stated, no K.
    ["s1", "verify pass (P6 fix round 1): 2 findings, 1 defects (1 injected)"],
  ];
  const input = (): Partial<LedgerInput> => ({
    verifyEvents: LINES.map(([s, q], i) => vf(s, T(i), q)),
    sinceIso: "2026-10-20T00:00:00.000Z",
  });
  const l = buildPipelineLedger({
    merges: [],
    gates: [],
    reviewTyped: [],
    reviews: [],
    confirms: [],
    campaignSessions: new Set(),
    ...input(),
  });
  const c = l.compliance;

  test("ΣK and ΣI over the rounds stating both", () => {
    expect([c.verifyItemRounds, c.verifyItemsSum, c.verifyInjectedSum]).toEqual([5, 19, 5]);
    // The per-round rate is unchanged: I > 0 over the I-bearing rounds.
    expect([c.verifyInjectedRounds, c.verifyWithInjectedSlot]).toEqual([5, 6]);
  });

  test("per-batch buckets, a batchless round in `none`", () => {
    expect(c.verifyByBatch).toEqual([
      { bucket: "none", rounds: 2, injectedRounds: 2, items: 7, injected: 2 },
      { bucket: "1", rounds: 1, injectedRounds: 0, items: 3, injected: 0 },
      { bucket: "2", rounds: 1, injectedRounds: 1, items: 1, injected: 2 },
      { bucket: "3", rounds: 0, injectedRounds: 0, items: 0, injected: 0 },
      { bucket: "4", rounds: 0, injectedRounds: 0, items: 0, injected: 0 },
      { bucket: "5+", rounds: 1, injectedRounds: 1, items: 8, injected: 1 },
    ]);
  });

  test("per-K buckets", () => {
    expect(c.verifyByItems).toEqual([
      { bucket: "1", rounds: 1, injectedRounds: 1, items: 1, injected: 2 },
      { bucket: "2", rounds: 1, injectedRounds: 1, items: 2, injected: 1 },
      { bucket: "3", rounds: 1, injectedRounds: 0, items: 3, injected: 0 },
      { bucket: "4–6", rounds: 1, injectedRounds: 1, items: 5, injected: 1 },
      { bucket: "7+", rounds: 1, injectedRounds: 1, items: 8, injected: 1 },
    ]);
  });

  test("the report prints ΣI/ΣK and both tables, and n/a over an empty bucket", () => {
    const md = renderPipelineMarkdown(l, { generatedAt: T(0), sinceIso: "2026-10-20T00:00:00.000Z" });
    expect(md).toContain("| ...injected per item fixed (ΣI over ΣK, rounds stating K and I) | 5 | 19 items in 5 rounds | 5/19 (0.26) |");
    expect(md).toContain("| none | 2 | 2/2 | 7 | 2 | 2/7 (0.29) |");
    expect(md).toContain("| 3 | 0 | n/a | 0 | 0 | n/a |");
    expect(md).toContain("| 4–6 | 1 | 1/1 | 5 | 1 | 1/5 (0.20) |");
    expect(md).not.toMatch(/\/0\b/);
  });
});
