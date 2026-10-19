/**
 * MARKERS v34, fix round 2 batch 2 (PR #281): a round keeps its inert-fix
 * count whatever order its lines came in, the kept slots accumulate from a
 * LATER line, and the batch-1 verify pins (skip reason cut, `!st.skip`, the
 * batch-token guards, the en dash in the empty-reason pad).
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
const slots = (r: lg.VerifyStatement[]) => r.map((x) => [x.defects, x.inertFixes]);

describe("item 1: a round keeps its inert-fix count in either order", () => {
  // `2 defects, 1 inert fix` folds to D = 3, so `3 defects` restates it.
  test("inert first, plain D restatement after: [[3, 1]]", () => {
    expect(slots(rounds(["5 findings, 2 defects, 1 inert fix — ok", "5 findings, 3 defects — recap"]))).toEqual([[3, 1]]);
  });
  test("pin: plain D first, inert restatement after: [[3, 1]]", () => {
    expect(slots(rounds(["5 findings, 3 defects — recap", "5 findings, 2 defects, 1 inert fix — ok"]))).toEqual([[3, 1]]);
  });
  test("slotless, inert, plain D: the inert count stated in the middle survives", () => {
    expect(
      slots(rounds(["5 findings — first", "5 findings, 2 defects, 1 inert fix — ok", "5 findings, 3 defects — recap"])),
    ).toEqual([[3, 1]]);
  });
  test("unscoped key: a same-D restatement keeps the inert count too", () => {
    const U = (t: string) => `verify pass (fix round 1): ${t}`;
    const r = lg.dedupVerifyStatements(
      [sv(U("5 findings, 2 defects, 1 inert fix — ok"), 0), sv(U("5 findings, 3 defects — recap"), 600)],
      [],
    ).rounds;
    expect(slots(r)).toEqual([[3, 1]]);
  });
});

describe("item 2: kept slots accumulate from a later line", () => {
  test("(a) the fold's tally update: a slotless round that gains 3/3 is not restated by 1/1", () => {
    const r = rounds([
      "5 findings, 2 defects (1 injected)",
      "5 findings, 2 defects (1 injected) — red→green 3/3",
      "5 findings, 2 defects (1 injected) — red→green 1/1",
    ]);
    expect(r.length).toBe(2);
  });
  test("(c) kept D: slotless, D 2, slotless, D 3 is two rounds", () => {
    expect(rounds(["5 findings", "5 findings, 2 defects", "5 findings", "5 findings, 3 defects"]).length).toBe(2);
  });
  test("(d) kept I: I-less, I 1, I-less, I 2 is two rounds", () => {
    const r = rounds([
      "5 findings, 2 defects",
      "5 findings, 2 defects (1 injected)",
      "5 findings, 2 defects",
      "5 findings, 2 defects (2 injected)",
    ]);
    expect(r.length).toBe(2);
  });

  const T = "Review target: https://github.com/RuneLind/muninn/pull/700\n\n";
  let id = 0;
  const launch = (s: number): LedgerReview =>
    ({ toolUseId: `t${++id}`, sessionId: "s1", timestamp: at(s), quote: `${T}Scoped verify pass of fix round 1 on ONE fix diff.` }) as LedgerReview;
  const M = (tally: string) => `verify pass (muninn #700 fix round 1, 3 items): ${tally}`;
  test("(b) silenceFlags' tally update: the 1/1 line after a slotless-then-3/3 pair answers the other launch", () => {
    const lines = [
      sv(M("5 findings, 2 defects (1 injected)"), 600),
      sv(M("5 findings, 2 defects (1 injected) — red→green 3/3"), 650),
      sv(M("5 findings, 2 defects (1 injected) — red→green 1/1"), 700),
    ];
    expect(lg.dedupVerifyStatements(lines, []).rounds.length).toBe(2);
    expect(lg.silenceFlags([], [launch(0), launch(300)], lines, []).length).toBe(0);
  });

  test.each(["verify pass skipped: no –", "verify pass skipped: – none", "verify pass skipped: “no” –"])(
    "en dash in the empty-reason pad: %s mints nothing on either end",
    (q) => {
      expect([minted(q), lg.parseVerifyStatements(q).length]).toEqual([0, 0]);
    },
  );
});

describe("item 3: batch-1 verify pins", () => {
  test.each([
    ["verify pass skipped: none. The diff is docs only.", 0],
    ["verify pass skipped: none — docs only", 0],
    ["verify pass skipped: no.", 0],
    ["verify pass skipped: No. The diff is comments only.", 1],
  ])("(a) N8: %s mints %d on both ends", (q, n) => {
    expect([minted(q), lg.parseVerifyStatements(q).length]).toEqual([n, n]);
  });
  test("(a) the skip reason is cut at the first `.`: a round-named skip restates the loose one", () => {
    const r = lg.dedupVerifyStatements(
      [
        sv("verify pass skipped: comments only. The diff is a doc change", 0),
        sv("verify pass skipped (fix round 2): comments only. Nothing else to see", 60),
      ],
      [],
    ).rounds;
    expect(r.map((x) => [x.skip, x.round])).toEqual([[true, 2]]);
  });
  test("(b) a pass is never a loose skip restated, even with the skip's reason", () => {
    const r = lg.dedupVerifyStatements(
      [sv("verify pass skipped: comments only", 0), sv("verify pass (fix round 2): 0 findings, 0 defects comments only", 60)],
      [],
    ).rounds;
    expect(r.map((x) => [x.skip, x.round])).toEqual([
      [true, null],
      [false, 2],
    ]);
  });

  const T = "Review target: RuneLind/torrent-manager@master\n\n";
  let id = 0;
  const launch = (s: number, open: string): LedgerReview =>
    ({ toolUseId: `b${++id}`, sessionId: "s1", timestamp: at(s), quote: `${T}${open}` }) as LedgerReview;
  const d = (f: string) => `Scoped verify pass on ONE fix diff. Review only this fix.\n\nThe diff: /private/tmp/scratchpad/${f}.diff (before vs after).`;
  const flags = (reviews: LedgerReview[], b: number) =>
    lg
      .silenceFlags(
        [],
        reviews,
        [sv(`verify pass (RuneLind/torrent-manager@master fix round 1 batch ${b}, 3 items): 5 findings, 1 defects (1 injected) — ok`, 100)],
        [],
      )
      .filter((f) => f.kind.startsWith("verify-"))
      .map((f) => [f.kind, sec(f.timestamp)]);
  test("(c) `batch12` does not state batch 1", () => {
    expect(flags([launch(0, d("batch1")), launch(10, d("batch12"))], 1)).toEqual([["verify-unstated", 10]]);
  });
  test("(c) `subbatch2` does not state batch 2", () => {
    expect(flags([launch(0, d("batch2")), launch(10, d("subbatch2"))], 2)).toEqual([["verify-unstated", 10]]);
  });
  test("(c) `xbatch 2` does not state batch 2", () => {
    expect(flags([launch(0, d("batch 2")), launch(10, "Scoped verify pass on ONE fix diff, xbatch 2.")], 2)).toEqual([
      ["verify-unstated", 10],
    ]);
  });
});
