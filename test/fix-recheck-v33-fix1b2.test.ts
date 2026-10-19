/**
 * MARKERS v33, fix round 1 batch 2 (PR #279): how a re-check's scope pairs with
 * a verify line's, the re-check row's label, and the per-item row's plurals.
 */
import { describe, expect, test } from "bun:test";
import { newPipelineScanState, pipelineEventsFromEntry } from "../src/pipeline-markers";
import {
  buildPipelineLedger,
  dedupRecheckStatements,
  parseRecheckStatement,
  renderPipelineMarkdown,
  silenceFlags,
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
const flags = (verify: LedgerVerifyEvent[], recheck: LedgerRecheckEvent[]) =>
  silenceFlags([], [], verify, [], recheck).filter((f) => f.kind === "recheck-unstated").length;

describe("(1) a re-check's scope pairs with a verify line's", () => {
  test("two repos with one PR number are two re-checks, and one does not answer the other", () => {
    expect(dedupRecheckStatements([rc("meadow-api #250"), rc("meadow-web #250")]).rechecks.length).toBe(2);
    expect(flags([vf("meadow-web #250")], [rc("meadow-api #250")])).toBe(1);
  });

  test("a side naming no repo pairs by number, in both directions and in the dedup", () => {
    expect(flags([vf("#250")], [rc("claude-usage #250")])).toBe(0);
    expect(flags([vf("claude-usage #250")], [rc("#250")])).toBe(0);
    expect(dedupRecheckStatements([rc("claude-usage #250"), rc("#250")]).rechecks.length).toBe(1);
    expect(flags([vf("#251")], [rc("claude-usage #250")])).toBe(1);
  });

  test("`slice P3` and `P3` are one slice", () => {
    expect(flags([vf("slice P3")], [rc("P3")])).toBe(0);
    expect(flags([vf("P3")], [rc("slice P3")])).toBe(0);
  });

  test("a one-word scope with `fix round` after it reads, mints and answers its verify line", () => {
    const line = rc("frontend").quote;
    expect(parseRecheckStatement(line)?.scope).toBe("frontend");
    expect(mint(line).filter((e) => e.kind === "fix-recheck").length).toBe(1);
    expect(flags([vf("frontend")], [rc("frontend")])).toBe(0);
    expect(flags([vf("frontend")], [rc("backend")])).toBe(1);
  });

  test("...but a negation is still no scope", () => {
    expect(parseRecheckStatement(rc("no").quote)).toBeNull();
    expect(parseRecheckStatement(rc("skipped").quote)).toBeNull();
  });

  test("a slice-plus-PR scope keys by its PR: a slice-only re-check does not answer it", () => {
    expect(flags([vf("P3 #629")], [rc("P3")])).toBe(1);
    expect(flags([vf("P3 #629")], [rc("#629")])).toBe(0);
  });

  test("two-PR scopes pair only ref by ref", () => {
    expect(flags([vf("#1, #2")], [rc("#2")])).toBe(1);
    expect(flags([vf("muninn #1, #2")], [rc("#1, huginn #2")])).toBe(0);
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
