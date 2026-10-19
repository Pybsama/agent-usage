/**
 * MARKERS v34, fix round 1 batch 2 (PR #281): the empty-reason refusal, the
 * template-around-skip guard that missed it, and a scoped key split on a
 * missing D slot. Extractor and parser are asserted together on every line.
 */
import { describe, expect, test } from "bun:test";
import { newPipelineScanState, pipelineEventsFromEntry } from "../src/pipeline-markers";
import { dedupVerifyStatements, parseVerifyStatements } from "../src/pipeline-ledger";

const T0 = Date.parse("2026-10-19T12:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const sv = (quote: string, sec: number, sessionId = "s1") => ({ sessionId, quote, timestamp: at(sec) });
const minted = (text: string) =>
  pipelineEventsFromEntry(
    {
      type: "assistant",
      uuid: "probe",
      timestamp: "2026-10-19T00:00:00.000Z",
      sessionId: "probe",
      message: { role: "assistant", content: [{ type: "text", text }] },
    },
    { sourceFile: "probe", isProjectRoot: () => false, fallbackProject: "p", host: "h" },
    newPipelineScanState(),
  ).filter((e) => e.kind === "gate-verify").length;
const read = (q: string) => parseVerifyStatements(q).map((s) => [s.skip, s.round, s.findings, s.defects]);

// Orchestrator ruling (amendment), Rune to confirm: `none`, `n/a` or `nothing`
// as the reason's first word refuses whatever follows; `no` refuses only alone.
describe("item 1: `none` first refuses, `no` refuses only alone", () => {
  test.each([
    "verify pass skipped: No. The diff is comments only.",
    "verify pass skipped: no - comments only",
    "verify pass skipped: no — comments only",
    "verify pass skipped: no production code",
    "verify pass skipped: **no** — docs only",
    "verify pass (fix round 1): skipped — no, docs only",
    "verify pass (fix round 2) skipped: no — docs only",
    "verify pass skipped: nonetheless docs only",
  ])("a reason after `no` mints one skip: %s", (q) => {
    expect([minted(q), read(q).map((r) => r[0])]).toEqual([1, [true]]);
  });
  test.each([
    "verify pass skipped: none — docs-only change, no production code",
    "verify pass skipped: n/a — docs only",
    "verify pass skipped: none, comments only",
    "verify pass skipped: none; the fix is a comment",
    "verify pass skipped: none — batch 2 verify starts now",
    "verify pass skipped: **none** — docs only",
    "verify pass skipped: (none) docs only",
    "verify pass skipped: nothing to verify",
    "verify pass (fix round 1): skipped — none, docs only",
    "verify pass (fix round 2) skipped: none — docs only",
    "verify pass skipped (P3 fix round 1): none — docs only",
  ])("`none`, `n/a` or `nothing` first mints nothing on either end: %s", (q) => {
    expect([minted(q), read(q).length]).toEqual([0, 0]);
  });
  test("the scoped skip keeps its round", () => {
    const q = "verify pass skipped (P3 fix round 1): no — docs only";
    expect([minted(q), read(q)]).toEqual([1, [[true, 1, null, null]]]);
  });
  test.each([
    "verify pass skipped: `none`",
    'verify pass skipped: "none"',
    "verify pass skipped: “none”",
    "verify pass skipped:",
    "verify pass skipped: -",
    "verify pass skipped: —",
    "verify pass skipped: **none**",
    "**verify pass skipped: none.**",
    "verify pass skipped: none\nThe next line is prose.",
    "verify pass (fix round 1): skipped — none",
    "verify pass (fix round 1): skipped — `n/a`",
    "verify pass (fix round 1): skipped",
    "verify pass (fix round 2) skipped: `none`",
    "verify pass (fix round 2) skipped: none.",
  ])("an empty reason mints nothing on either end: %s", (q) => {
    expect([minted(q), read(q).length]).toEqual([0, 0]);
  });
  test.each([
    "verify pass skipped: no; verify pass (fix round 2): 1 finding, 0 defects — ok",
    "verify pass (fix round 1): skipped — no; verify pass (fix round 2): 1 finding, 0 defects — ok",
  ])("the parser reads the reason to the line's end, as the extractor does: %s", (q) => {
    // One event carries the whole line; the parser must read both statements in it.
    expect([minted(q), read(q).map((r) => r[0])]).toEqual([1, [true, false]]);
  });
});

test("a `none` skip refuses even with a statement after it on the line, which still reads", () => {
  const q = "verify pass skipped: none; verify pass (fix round 2): 1 finding, 0 defects — ok";
  expect([minted(q), read(q).map((r) => r[0])]).toEqual([1, [false]]);
});

describe("item 2: a refused skip after the template leaves its 0/0 pass standing", () => {
  const T = "verify pass (fix round 1): 0 findings, 0 defects (0 injected) — red→green 0/0 — ";
  test.each([
    "verify pass skipped: none",
    "verify pass skipped (P3 fix round 1): none",
    "verify pass skipped: n/a",
    "verify pass skipped pending the fix round: will run after.",
    "verify pass skipped, pending: comments only",
  ])("%s", (skip) => {
    const q = T + skip;
    expect([minted(q), read(q)]).toEqual([1, [[false, 1, 0, 0]]]);
  });
  test("a stated skip still takes the template's round", () => {
    const q = `${T}verify pass skipped: comments only`;
    expect(read(q)).toEqual([[true, 1, null, null]]);
  });
});

describe("item 3: a scoped line missing D restates a same-X round", () => {
  const P = (tally: string) => `verify pass (P3 fix round 1, 3 items): ${tally}`;
  const rounds = (lines: string[]) =>
    dedupVerifyStatements(
      lines.map((l, i) => sv(l, i * 600)),
      [],
    ).rounds.map((s) => [s.findings, s.defects, s.injected]);
  test("D-less first, then the full tally: one round with the stated D and I", () => {
    expect(rounds([P("5 findings — fixing"), P("5 findings, 2 defects (1 injected) — red→green 2/2 — ok")])).toEqual([[5, 2, 1]]);
  });
  test("the full tally first, then a D-less recap: one round, D and I kept", () => {
    expect(rounds([P("5 findings, 2 defects (1 injected) — red→green 2/2 — ok"), P("5 findings — merging")])).toEqual([[5, 2, 1]]);
  });
  test("a D-less line with another X is a second round", () => {
    expect(rounds([P("5 findings — fixing"), P("6 findings, 2 defects (1 injected) — ok")])).toEqual([
      [5, null, null],
      [6, 2, 1],
    ]);
  });
  test("two stated D values still split", () => {
    expect(rounds([P("5 findings, 1 defects — ok"), P("5 findings, 2 defects — ok")])).toEqual([
      [5, 1, null],
      [5, 2, null],
    ]);
  });
});

describe("a skip whose reason opens with `no` restates by the words after it", () => {
  const skips = (lines: string[]) =>
    dedupVerifyStatements(
      lines.map((l, i) => sv(l, i * 30)),
      [],
    ).rounds.filter((r) => r.skip).map((r) => r.round);
  test("same words after `no —`: one skip, named", () => {
    expect(skips(["verify pass skipped: no — docs only", "- verify pass skipped (fix round 2): no — docs only"])).toEqual([2]);
  });
  test("other words after `no —`: two skips", () => {
    expect(skips(["verify pass skipped: no — docs only", "- verify pass skipped (fix round 2): no — comments only"])).toEqual([null, 2]);
  });
});
