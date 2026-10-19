/**
 * MARKERS v33, fix round 2 batch 1 (PR #279): a gate label or a re-check label
 * may open a re-check statement, a scope strips only a `slice <name>` lead, and
 * two-ref scopes pair as multisets.
 */
import { describe, expect, test } from "bun:test";
import { newPipelineScanState, pipelineEventsFromEntry } from "../src/pipeline-markers";
import {
  dedupRecheckStatements,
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
const rechecks = (text: string) => mint(text).filter((e) => e.kind === "fix-recheck");

const B2 = "re-check (P3 fix round 1 batch 2): 3 remaining, 3 still apply, 0 dropped, 0 rewritten";
const AFTER = "2026-10-20T10:00:00.000Z";
const LATER = "2026-10-20T10:30:00.000Z";
const rc = (scope: string): LedgerRecheckEvent => ({
  sessionId: "s1",
  timestamp: AFTER,
  quote: `re-check (${scope} fix round 1 batch 2): 2 remaining, 1 still apply, 1 dropped, 0 rewritten`,
});
const vf = (scope: string): LedgerVerifyEvent => ({
  sessionId: "s1",
  timestamp: LATER,
  quote: `verify pass (${scope} fix round 1 batch 2, 2 items): 0 findings, 0 defects (0 injected)`,
});
const flags = (verify: LedgerVerifyEvent[], recheck: LedgerRecheckEvent[]) =>
  silenceFlags([], [], verify, [], recheck).filter((f) => f.kind === "recheck-unstated").length;

describe("(1) a label may open a re-check statement", () => {
  test("gate labels, as LINE_OPEN admits them for gate lines, mint one row", () => {
    for (const lead of ["Gate:", "**Gate:**", "Merge gate:", "Status:", "**Status:**", "Check:", "- Gate:", "Done. Gate:"]) {
      expect([lead, rechecks(`${lead} ${B2}`).length]).toEqual([lead, 1]);
    }
  });

  test("re-check self-labels mint one row", () => {
    for (const lead of ["Re-check:", "**Re-check:**", "Re-check stated:", "Re-check now —"]) {
      expect([lead, rechecks(`${lead} ${B2}`).length]).toEqual([lead, 1]);
    }
  });

  test("free words, negations and abbreviations still mint nothing", () => {
    for (const lead of [
      "Now", "Next", "No", "Never", "If", "e.g.", "i.e.", "cf.", "vs.",
      "Now re-check:", "Re-check example:", "Note:", "Example gate:", "No Gate:", "e.g. Gate:", "Shape, e.g. Gate:",
    ]) {
      expect([lead, rechecks(`${lead} ${B2}`).length]).toEqual([lead, 0]);
    }
  });

  test("a gate-labelled re-check answers the batch-2 verify line", () => {
    const [row] = rechecks(`**Gate:** ${B2}`);
    const verify = { sessionId: "s1", timestamp: LATER, quote: "verify pass (P3 fix round 1 batch 2, 3 items): 0 findings, 0 defects (0 injected)" };
    expect(flags([verify], [{ sessionId: "s1", timestamp: AFTER, quote: row!.quote }])).toBe(0);
  });
});

describe("(2) only a `slice <name>` lead is stripped", () => {
  test("`slices1` is not `s1`", () => {
    expect(flags([vf("s1")], [rc("slices1")])).toBe(1);
    expect(flags([vf("slices1")], [rc("s1")])).toBe(1);
  });

  test("`slicer` is neither `slice r` nor `r`, while `slice r` is still `r`", () => {
    expect(dedupRecheckStatements([rc("slicer"), rc("slice r")]).rechecks.length).toBe(2);
    expect(dedupRecheckStatements([rc("slicer"), rc("r")]).rechecks.length).toBe(2);
    expect(dedupRecheckStatements([rc("slice r"), rc("r")]).rechecks.length).toBe(1);
    expect(flags([vf("slice P3")], [rc("P3")])).toBe(0);
  });
});

describe("(3) two-ref scopes pair as multisets", () => {
  test("one number in two repos pairs in either order", () => {
    expect(flags([vf("meadow-api #250, meadow-web #250")], [rc("meadow-web #250, meadow-api #250")])).toBe(0);
    expect(
      dedupRecheckStatements([rc("meadow-api #250, meadow-web #250"), rc("meadow-web #250, meadow-api #250")])
        .rechecks.length,
    ).toBe(1);
  });

  test("a repo-less ref pairs whichever named ref is left", () => {
    expect(flags([vf("meadow-api #250, #250")], [rc("#250, meadow-web #250")])).toBe(0);
    expect(flags([vf("meadow-api #250, meadow-api #250")], [rc("meadow-web #250, #250")])).toBe(1);
  });

  test("`#2, #1` pairs `#1, #2`", () => {
    expect(flags([vf("#1, #2")], [rc("#2, #1")])).toBe(0);
  });

  test("`#1` does not answer `#1, #2`, nor the other way", () => {
    expect(flags([vf("#1, #2")], [rc("#1")])).toBe(1);
    expect(flags([vf("#1")], [rc("#1, #2")])).toBe(1);
    expect(dedupRecheckStatements([rc("#1"), rc("#1, #2")]).rechecks.length).toBe(2);
  });
});
