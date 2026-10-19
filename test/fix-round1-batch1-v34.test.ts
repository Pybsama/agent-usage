/**
 * MARKERS v34, fix round 1 batch 1 (PR #281): defects the review found in
 * D7's dedup and the per-launch attribution (item 2's E4 veto went with ruling
 * N7, fix round 2 batch 1). Every quote is
 * from the session the test names.
 */
import { describe, expect, test } from "bun:test";
import * as lg from "../src/pipeline-ledger";
import type { LedgerReview } from "../src/pipeline-ledger";

const T0 = Date.parse("2026-10-16T12:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const sec = (iso: string) => (Date.parse(iso) - T0) / 1000;
const sv = (quote: string, s: number, sessionId = "s1") => ({ sessionId, quote, timestamp: at(s) });
const skips = (events: ReturnType<typeof sv>[], merges: { sessionId: string; timestamp: string; state: "merged" }[] = []) =>
  lg.dedupVerifyStatements(events, merges).rounds.filter((r) => r.skip).map((r) => r.round);

describe("item 1: a round-less skip restated with its round is one skip", () => {
  test("cff993b6: the restatement 22 s later names round 3", () => {
    expect(
      skips([
        sv("**verify pass skipped: no production code — one new test, dictated by the round-2 verify pass and mutation-checked in-session.**", 0),
        sv("- verify pass skipped (fix round 3): no production code — one new test, dictated by the prior pass, mutation-checked in-session", 22),
      ]),
    ).toEqual([3]);
  });
  test("1ae0e69f: the round sits in a bracket after the reason", () => {
    expect(
      skips([
        sv("**verify pass skipped: comments only** — mechanical check above (production diff filtered to non-comment lines is empty).", 0),
        sv("- **verify pass skipped: comments only** (round 4 — `git diff -U0 -- main/` filtered to non-comment lines is empty).", 38),
      ]),
    ).toEqual([4]);
  });
  test("448e9382: the recap 48 min later restates it with `runde 7`", () => {
    expect(
      skips([
        sv("**verify pass skipped: comments only** — runden endrer ingen produksjonskode.", 0),
        sv("**verify pass skipped: comments only (runde 7) — mekanisk sjekk på diffen filtrert for kommentarlinjer var tom.**", 2864),
      ]),
    ).toEqual([7]);
  });
  test("448e9382: a round-less mention after the restatement keeps its round", () => {
    expect(
      skips([
        sv("**verify pass skipped: comments only** — runden endrer ingen produksjonskode.", 0),
        sv("**verify pass skipped: comments only (runde 7) — mekanisk sjekk.**", 2864),
        sv('**verify pass (fix round 6): 7 findings, 0 defects — runde 7 lukket med "verify pass skipped: comments only".**', 2902),
      ]),
    ).toEqual([7]);
  });
  test("529fde35: the first round-named skip takes it; the second is its own", () => {
    expect(
      skips([
        sv("**verify pass skipped: comments and tests only** — `wiki-page.ts` is byte-identical with comment blocks stripped.", 0),
        sv(
          "- **verify pass skipped (fix round 5): comments and tests only** — byte-identical.\n- **verify pass skipped (fix round 6): comments and tests only** — same mechanical check.",
          689,
        ),
      ]),
    ).toEqual([5, 6]);
  });
  test("01ae3901: `runde 2` before the colon", () => {
    expect(
      skips([sv("**verify pass skipped: comments only** — fix-runde 2 er mekanisk verifisert.", 0), sv("- verify pass skipped runde 2: comments only, mekanisk verifisert.", 662)]),
    ).toEqual([2]);
  });
  test("pin: another reason is another skip", () => {
    expect(skips([sv("verify pass skipped: comments only", 0), sv("verify pass skipped (fix round 2): docs only", 30)])).toEqual([null, 2]);
  });
  test("pin: another session's skip is not restated", () => {
    expect(skips([sv("verify pass skipped: comments only", 0, "s0"), sv("verify pass skipped (fix round 2): comments only", 30)])).toEqual([null, 2]);
  });
  test("pin: a merge between them keeps them two", () => {
    expect(
      skips(
        [sv("verify pass skipped: comments only", 0), sv("verify pass skipped (fix round 2): comments only", 600)],
        [{ sessionId: "s1", timestamp: at(300), state: "merged" }],
      ),
    ).toEqual([null, 2]);
  });
});

describe("item 3: a line goes first to the launch whose brief states its batch", () => {
  const T = "Review target: RuneLind/torrent-manager@master\n\n";
  let id = 0;
  const launch = (s: number, open: string): LedgerReview =>
    ({ toolUseId: `t${++id}`, sessionId: "s1", timestamp: at(s), quote: `${T}${open}` }) as LedgerReview;
  const flags = (reviews: LedgerReview[], lines: ReturnType<typeof sv>[]) =>
    lg.silenceFlags([], reviews, lines, []).map((f) => [f.kind, sec(f.timestamp)]);
  const line = (b: number) =>
    `verify pass (RuneLind/torrent-manager@master fix round 1 batch ${b}, 3 items): 5 findings, 1 defects (1 injected) — red→green 3/3 — round 2`;

  test("a batched launch, then a batchless one: the batch's line is the batched launch's", () => {
    const reviews = [
      launch(0, "Adversarial verify of fix round 1 batch 1 on master. Scope: ONLY the fix diff."),
      launch(10, "Adversarial verify of fix round 1 on master. Scope: ONLY the fix diff."),
    ];
    expect(flags(reviews, [sv(line(1), 100)])).toEqual([["verify-unstated", 10]]);
  });
  test("5c2a4e4a: the batch-3 line goes to the brief naming batch3.diff, not to the later r2batch1", () => {
    const d = (f: string) => `Scoped verify pass on ONE fix diff. Review only this fix.\n\nThe diff: /private/tmp/scratchpad/${f}.diff (before vs after).`;
    const reviews = [launch(3424, d("batch1")), launch(3468, d("batch2")), launch(3790, d("batch3")), launch(3859, d("r2batch1"))];
    expect(flags(reviews, [sv(line(3), 3951)])).toEqual([
      ["verify-unstated", 3424],
      ["verify-unstated", 3468],
      ["verify-unstated", 3859],
    ]);
  });
  test("pin: with no launch stating the batch, the latest unanswered one takes it", () => {
    const reviews = [launch(0, "Scoped verify pass on ONE fix diff."), launch(10, "Scoped verify pass on ONE fix diff.")];
    expect(flags(reviews, [sv(line(3), 100)])).toEqual([["verify-unstated", 0]]);
  });
});
