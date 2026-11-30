/**
 * MARKERS v33, fix round 2 batch 1 (PR #279): a gate label or a re-check label
 * may open a re-check statement, a scope strips only a `slice <name>` lead, and
 * two-ref scopes pair as multisets. Since v39 the pairing is read through the
 * re-check dedup: the `recheck-unstated` flag is retired (round-20 D1).
 */
import { describe, expect, test } from "bun:test";
import { newPipelineScanState, pipelineEventsFromEntry } from "../src/pipeline-markers";
import { dedupRecheckStatements, type LedgerRecheckEvent } from "../src/pipeline-ledger";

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
const rc = (scope: string): LedgerRecheckEvent => ({
  sessionId: "s1",
  timestamp: AFTER,
  quote: `re-check (${scope} fix round 1 batch 2): 2 remaining, 1 still apply, 1 dropped, 0 rewritten`,
});
// v39 (round-20 D1): the \`recheck-unstated\` flag is retired, so a scope's
// pairing is read where it still decides a count: the re-check dedup.
const pairs = (a: string, b: string) => dedupRecheckStatements([rc(a), rc(b)]).rechecks.length === 1;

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

  test("a gate-labelled re-check is counted", () => {
    const [row] = rechecks(`**Gate:** ${B2}`);
    expect(dedupRecheckStatements([{ sessionId: "s1", timestamp: AFTER, quote: row!.quote }]).rechecks.length).toBe(1);
  });
});

describe("(2) only a `slice <name>` lead is stripped", () => {
  test("`slices1` is not `s1`", () => {
    expect(pairs("s1", "slices1")).toBe(false);
    expect(pairs("slices1", "s1")).toBe(false);
  });

  test("`slicer` is neither `slice r` nor `r`, while `slice r` is still `r`", () => {
    expect(dedupRecheckStatements([rc("slicer"), rc("slice r")]).rechecks.length).toBe(2);
    expect(dedupRecheckStatements([rc("slicer"), rc("r")]).rechecks.length).toBe(2);
    expect(dedupRecheckStatements([rc("slice r"), rc("r")]).rechecks.length).toBe(1);
    expect(pairs("slice P3", "P3")).toBe(true);
  });
});

describe("(3) two-ref scopes pair as multisets", () => {
  test("one number in two repos pairs in either order", () => {
    expect(pairs("meadow-api #250, meadow-web #250", "meadow-web #250, meadow-api #250")).toBe(true);
    expect(
      dedupRecheckStatements([rc("meadow-api #250, meadow-web #250"), rc("meadow-web #250, meadow-api #250")])
        .rechecks.length,
    ).toBe(1);
  });

  test("a repo-less ref pairs whichever named ref is left", () => {
    expect(pairs("meadow-api #250, #250", "#250, meadow-web #250")).toBe(true);
    expect(pairs("meadow-api #250, meadow-api #250", "meadow-web #250, #250")).toBe(false);
  });

  test("`#2, #1` pairs `#1, #2`", () => {
    expect(pairs("#1, #2", "#2, #1")).toBe(true);
  });

  test("`#1` does not answer `#1, #2`, nor the other way", () => {
    expect(pairs("#1, #2", "#1")).toBe(false);
    expect(pairs("#1", "#1, #2")).toBe(false);
    expect(dedupRecheckStatements([rc("#1"), rc("#1, #2")]).rechecks.length).toBe(2);
  });
});
