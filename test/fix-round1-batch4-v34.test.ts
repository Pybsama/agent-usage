/**
 * MARKERS v34, fix round 1 batch 4 (PR #281): a scoped round keeps every slot
 * it stated, silenceFlags reads restatement with the dedup's own predicate,
 * and the empty-reason pad's parens and dashes are pinned.
 */
import { describe, expect, test } from "bun:test";
import { newPipelineScanState, pipelineEventsFromEntry } from "../src/pipeline-markers";
import * as lg from "../src/pipeline-ledger";
import type { LedgerReview } from "../src/pipeline-ledger";

const T0 = Date.parse("2026-10-20T06:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const sec = (iso: string) => (Date.parse(iso) - T0) / 1000;
const sv = (quote: string, s: number, sessionId = "s1") => ({ sessionId, quote, timestamp: at(s) });
const minted = (text: string) =>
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
  ).filter((e) => e.kind === "gate-verify").length;
const P3 = (tally: string) => `verify pass (P3 fix round 1, 3 items): ${tally}`;
const rounds = (tallies: string[]) =>
  lg.dedupVerifyStatements(tallies.map((t, i) => sv(P3(t), i * 600)), []).rounds;

describe("item 1: a scoped round keeps the red→green it stated", () => {
  test("(a) a slotless middle line does not erase 3/3: a later 1/1 is a second round", () => {
    const r = rounds([
      "5 findings, 2 defects (1 injected) — red→green 3/3",
      "5 findings, 2 defects (1 injected)",
      "5 findings, 2 defects (1 injected) — red→green 1/1",
    ]);
    expect(r.length).toBe(2);
  });
  test("pin: (a) without the middle line, 2 rounds, so order does not decide", () => {
    const r = rounds(["5 findings, 2 defects (1 injected) — red→green 3/3", "5 findings, 2 defects (1 injected) — red→green 1/1"]);
    expect(r.length).toBe(2);
  });
  test("(b) a bare recap between 2/2 and 3/3 leaves two rounds", () => {
    const r = rounds([
      "5 findings, 2 defects (1 injected) — red→green 2/2 — ok",
      "5 findings — recap",
      "5 findings, 2 defects (1 injected) — red→green 3/3 — ok",
    ]);
    expect(r.length).toBe(2);
  });
  test("pin: a slotless line after a 3/3 round is that round restated", () => {
    expect(rounds(["5 findings, 2 defects (1 injected) — red→green 3/3", "5 findings — recap"]).length).toBe(1);
  });
  test("pin: keepD copies inertFixes, so a D-less recap keeps the round's inert fix", () => {
    // The parser folds the inert fix into D: `2 defects, 1 inert fix` reads D = 3.
    const r = rounds(["5 findings, 2 defects (1 injected), 1 inert fix — ok", "5 findings — recap"]);
    expect(r.map((x) => [x.defects, x.inertFixes, x.injected])).toEqual([[3, 1, 1]]);
  });
});

describe("item 1: the empty-reason pad's parens and dashes refuse", () => {
  test.each([
    "verify pass skipped: (no)",
    "verify pass skipped: no)",
    "verify pass skipped: no —",
    "verify pass skipped: no -",
  ])("%s mints nothing on either end", (q) => {
    expect([minted(q), lg.parseVerifyStatements(q).length]).toEqual([0, 0]);
  });
});

describe("item 2: silenceFlags reads restatement as the dedup does", () => {
  const T = "Review target: https://github.com/RuneLind/muninn/pull/700\n\n";
  let id = 0;
  const launch = (s: number): LedgerReview =>
    ({ toolUseId: `t${++id}`, sessionId: "s1", timestamp: at(s), quote: `${T}Scoped verify pass of fix round 1 on ONE fix diff.` }) as LedgerReview;
  const M = (tally: string) => `verify pass (muninn #700 fix round 1, 3 items): ${tally}`;

  test("two tallies differing in I and red→green are two rounds and answer both launches", () => {
    const lines = [
      sv(M("5 findings, 2 defects (1 injected) — red→green 3/3"), 600),
      sv(M("5 findings, 2 defects (2 injected) — red→green 4/4"), 700),
    ];
    expect(lg.dedupVerifyStatements(lines, []).rounds.length).toBe(2);
    expect(lg.silenceFlags([], [launch(0), launch(300)], lines, []).map((f) => [f.kind, sec(f.timestamp)])).toEqual([]);
  });
  test("a slotless restatement answers the launch its round answered, as the dedup folds it", () => {
    const lines = [
      sv(M("5 findings, 2 defects (1 injected) — red→green 3/3"), 600),
      sv(M("5 findings — recap"), 700),
    ];
    expect(lg.dedupVerifyStatements(lines, []).rounds.length).toBe(1);
    expect(lg.silenceFlags([], [launch(0), launch(300)], lines, []).map((f) => [f.kind, sec(f.timestamp)])).toEqual([
      ["verify-unstated", 0],
    ]);
  });
  test("the kept red→green holds across a slotless line in silenceFlags too", () => {
    const lines = [
      sv(M("5 findings, 2 defects (1 injected) — red→green 3/3"), 600),
      sv(M("5 findings, 2 defects (1 injected)"), 650),
      sv(M("5 findings, 2 defects (1 injected) — red→green 1/1"), 700),
    ];
    expect(lg.dedupVerifyStatements(lines, []).rounds.length).toBe(2);
    expect(lg.silenceFlags([], [launch(0), launch(300)], lines, []).length).toBe(0);
  });
});
