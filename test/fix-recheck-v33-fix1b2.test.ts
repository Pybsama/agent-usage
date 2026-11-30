/**
 * MARKERS v33, fix round 1 batch 2 (PR #279): how a re-check's scope pairs with
 * a verify line's, the re-check row's label, and the per-item row's plurals.
 * Since v39 the pairing is read through the re-check dedup: the
 * `recheck-unstated` flag is retired (round-20 D1).
 */
import { describe, expect, test } from "bun:test";
import { newPipelineScanState, pipelineEventsFromEntry } from "../src/pipeline-markers";
import {
  buildPipelineLedger,
  dedupRecheckStatements,
  parseRecheckStatement,
  renderPipelineMarkdown,
  type LedgerRecheckEvent,
  type LedgerVerifyEvent,
} from "../src/pipeline-ledger";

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

const AFTER = "2026-10-20T10:00:00.000Z";
const LATER = "2026-10-20T10:30:00.000Z";
const rc = (scope: string, sessionId = "s1", timestamp = AFTER): LedgerRecheckEvent => ({
  sessionId,
  timestamp,
  quote: `re-check (${scope} fix round 1 batch 2): 2 remaining, 1 still apply, 1 dropped, 0 rewritten`,
});
const vf = (scope: string, sessionId = "s1", timestamp = LATER): LedgerVerifyEvent => ({
  sessionId,
  timestamp,
  quote: `verify pass (${scope} fix round 1 batch 2, 2 items): 0 findings, 0 defects (0 injected)`,
});
// v39 (round-20 D1): the \`recheck-unstated\` flag is retired, so a scope's
// pairing is read where it still decides a count: the re-check dedup.
const pairs = (a: string, b: string) => dedupRecheckStatements([rc(a), rc(b)]).rechecks.length === 1;

describe("(1) a re-check's scope pairs with a verify line's", () => {
  test("two repos with one PR number are two re-checks, and one does not answer the other", () => {
    expect(dedupRecheckStatements([rc("meadow-api #250"), rc("meadow-web #250")]).rechecks.length).toBe(2);
    expect(pairs("meadow-web #250", "meadow-api #250")).toBe(false);
  });

  test("a side naming no repo pairs by number, in both directions and in the dedup", () => {
    expect(pairs("#250", "claude-usage #250")).toBe(true);
    expect(pairs("claude-usage #250", "#250")).toBe(true);
    expect(dedupRecheckStatements([rc("claude-usage #250"), rc("#250")]).rechecks.length).toBe(1);
    expect(pairs("#251", "claude-usage #250")).toBe(false);
  });

  test("`slice P3` and `P3` are one slice", () => {
    expect(pairs("slice P3", "P3")).toBe(true);
    expect(pairs("P3", "slice P3")).toBe(true);
  });

  test("a one-word scope with `fix round` after it reads, mints and answers its verify line", () => {
    const line = rc("frontend").quote;
    expect(parseRecheckStatement(line)?.scope).toBe("frontend");
    expect(mint(line).filter((e) => e.kind === "fix-recheck").length).toBe(1);
    expect(pairs("frontend", "frontend")).toBe(true);
    expect(pairs("frontend", "backend")).toBe(false);
  });

  test("...but a negation is still no scope", () => {
    expect(parseRecheckStatement(rc("no").quote)).toBeNull();
    expect(parseRecheckStatement(rc("skipped").quote)).toBeNull();
  });

  test("a slice-plus-PR scope keys by its PR: a slice-only re-check does not answer it", () => {
    expect(pairs("P3 #629", "P3")).toBe(false);
    expect(pairs("P3 #629", "#629")).toBe(true);
  });

  test("two-PR scopes pair only ref by ref", () => {
    expect(pairs("#1, #2", "#2")).toBe(false);
    expect(pairs("muninn #1, #2", "#1, huginn #2")).toBe(true);
  });
});

describe("(2, 3) the report rows", () => {
  const ledger = (verify: LedgerVerifyEvent[], recheck: LedgerRecheckEvent[]) =>
    buildPipelineLedger({
      merges: [],
      gates: [],
      reviewTyped: [],
      reviews: [],
      confirms: [],
      campaignSessions: new Set(),
      verifyEvents: verify,
      recheckEvents: recheck,
      sinceIso: "2026-10-20T00:00:00.000Z",
    });
  const md = (verify: LedgerVerifyEvent[], recheck: LedgerRecheckEvent[] = []) =>
    renderPipelineMarkdown(ledger(verify, recheck), {
      generatedAt: LATER,
      sinceIso: "2026-10-20T00:00:00.000Z",
    });

  test("the re-check row says what it counts", () => {
    const out = md([], [rc("P3"), rc("P3", "s1", LATER)]);
    expect(out).toContain("| Re-check lines, one per session, scope, round and batch | 1 | | 2 statements |");
  });

  test("the per-item row agrees in number", () => {
    expect(md([vf("P3")])).toContain("| 0 | 2 items in 1 round | 0/2 (0.00) |");
    const one = {
      ...vf("P4"),
      quote: "verify pass (P4 fix round 1, 1 items): 0 findings, 0 defects (0 injected)",
    };
    expect(md([one])).toContain("| 0 | 1 item in 1 round | 0/1 (0.00) |");
    expect(md([vf("P3"), vf("P4")])).toContain("| 0 | 4 items in 2 rounds | 0/4 (0.00) |");
  });
});
