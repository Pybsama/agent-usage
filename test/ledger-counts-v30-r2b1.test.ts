/**
 * MARKERS v30, fix round 2 batch 1 — the silence-flag window (W1, W2) and
 * pins for window and attribution mutants that survived the suites (W3).
 * Every `red:` test fails at 1df42b7 for the reason its name gives; every
 * `pin:` test passes there and fails under the mutant it names.
 */
import { describe, expect, test } from "bun:test";
import * as lg from "../src/pipeline-ledger";
import type { LedgerReview } from "../src/pipeline-ledger";

const T0 = Date.parse("2026-10-10T12:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const sec = (iso: string) => (Date.parse(iso) - T0) / 1000;
const URL = "https://github.com/RuneLind/x/pull/12";
const tally = "1 findings, 0 defects (0 injected) — red→green 1/1 — merged";
let id = 0;
const launch = (s: number, round: number, batch: number | null, sid = "s1"): LedgerReview =>
  ({
    toolUseId: `t${++id}`,
    sessionId: sid,
    timestamp: at(s),
    quote: `Review target: ${URL}\n\nAdversarial verify of fix round ${round}${batch === null ? "" : ` batch ${batch}`} on #12. Scope: ONLY the fix diff.`,
  }) as LedgerReview;
const line = (round: number, batch: number | null, s: number) => ({
  sessionId: "s1",
  timestamp: at(s),
  quote: `verify pass (#12 fix round ${round}${batch === null ? "" : ` batch ${batch}`}, 3 items): ${tally}`,
});
const flags = (reviews: LedgerReview[], lines: ReturnType<typeof line>[]) =>
  lg.silenceFlags([], reviews, lines, []).map((f) => [f.kind, sec(f.timestamp)]);

// --- W1, W2: a line goes to the latest launch before it that reads it --------

describe("W1/W2: a later launch takes only the lines both launches read", () => {
  // v34 (R15-3): a batchless and a batched launch no longer fold, so W1's
  // four launches need four lines. Two lines answer two: batch 1's line goes
  // to the launch whose brief states batch 1 (fix round 1 batch 1), batch 2's
  // to batch 2, and the two batchless launches are silent.
  test("red: four unfolded launches, two lines, two silences (W1, v34)", () => {
    const reviews = [launch(0, 1, null), launch(5, 1, 1), launch(3000, 1, null), launch(3005, 1, 2)];
    expect(flags(reviews, [line(1, 1, 3100), line(1, 2, 3200)])).toEqual([
      ["verify-unstated", 0],
      ["verify-unstated", 3000],
    ]);
    expect(flags(reviews, [line(1, null, 50), line(1, 1, 100), line(1, null, 3150), line(1, 2, 3200)])).toEqual([]);
  });
  test("red: a later batchless launch of round 2 neither closes round 1's batch nor takes its line (W2)", () => {
    const reviews = [launch(0, 1, 1), launch(3000, 2, null)];
    expect(flags(reviews, [line(1, 1, 3100), line(2, null, 3200)])).toEqual([]);
    // Only the round-1 line: the round-2 launch is the silent one.
    expect(flags(reviews, [line(1, 1, 3100)])).toEqual([["verify-unstated", 3000]]);
  });

  // The intent, written as read sets: a batchless launch reads every line of
  // its round; a batch its round and batch. (v34 removed the mixed fold: a
  // batchless and a batched launch are two launches, pinned below.)
  type Line = "r1" | "r1b1" | "r1b2" | "r2" | "r2b1";
  const LINES: Record<Line, [number, number | null]> = { r1: [1, null], r1b1: [1, 1], r1b2: [1, 2], r2: [2, null], r2b1: [2, 1] };
  type Spec = { name: string; make: (base: number) => LedgerReview[]; reads: Line[] };
  const batchless = (r: number): Spec => ({
    name: `batchless r${r}`,
    make: (b) => [launch(b, r, null)],
    reads: r === 1 ? ["r1", "r1b1", "r1b2"] : ["r2", "r2b1"],
  });
  const batch = (r: number, k: number): Spec => ({ name: `b${k} r${r}`, make: (b) => [launch(b, r, k)], reads: [`r${r}b${k}` as Line] });
  // 2 earlier × 5 later specs: 29 (spec, line) pairs, each before and after.
  const COUNT_ROWS = 58;
  const COUNTS = { "earlier-only": 26, both: 14, "later-only": 18 };
  const EARLIER = [batchless(1), batch(1, 1)];
  const LATER = [batchless(1), batchless(2), batch(1, 1), batch(1, 2), batch(2, 1)];
  const rows: { row: string; got: unknown; want: unknown }[] = [];
  const counts: Record<string, number> = {};
  for (const e of EARLIER)
    for (const n of LATER)
      for (const l of Object.keys(LINES) as Line[]) {
        const inE = e.reads.includes(l);
        const inN = n.reads.includes(l);
        const kind = inE && inN ? "both" : inE ? "earlier-only" : inN ? "later-only" : null;
        if (!kind) continue;
        for (const when of ["before", "after"] as const) {
          const t = when === "before" ? 100 : 3100;
          // Before the later launch, the line can only answer the earlier one;
          // after it, the later launch takes it when it reads it, unless only
          // the earlier brief states the line's batch (fix round 1 batch 1).
          const [r, b] = LINES[l];
          const states = (s: Spec, read: boolean) => read && b !== null && /^b\d/.test(s.name);
          const toEarlier = when === "before" ? inE : inE && (!inN || (states(e, inE) && !states(n, inN)));
          const want = [
            ...(!toEarlier ? [["verify-unstated", 0]] : []),
            ...(when === "before" || !inN || toEarlier ? [["verify-unstated", 3000]] : []),
          ];
          const got = flags([...e.make(0), ...n.make(3000)], [line(r, b, t)]);
          const row = `${e.name} | ${n.name} | ${l} (${kind}) ${when}`;
          rows.push({ row, got: [row, got], want: [row, want] });
          counts[kind] = (counts[kind] ?? 0) + 1;
        }
      }
  test("red: every earlier × later × line × side row flags the launch the intent leaves silent", () => {
    expect(rows.map((r) => r.got)).toEqual(rows.map((r) => r.want));
    expect(rows.length).toBe(COUNT_ROWS);
    expect(counts).toEqual(COUNTS);
  });
  test("pin: a line stated at the later launch's own time is the later launch's", () => {
    expect(flags([launch(0, 1, 1), launch(3000, 1, 1)], [line(1, 1, 3000)])).toEqual([["verify-unstated", 0]]);
  });
  test("pin: a batchless launch reads a line of no stated round, and a roundless launch any round's", () => {
    expect(flags([launch(0, 1, null)], [{ ...line(1, null, 100), quote: "verify pass (#12 fix round, 3 items): 1 findings, 0 defects — merged" }])).toEqual([]);
    const roundless = { ...launch(0, 1, null), quote: `Review target: ${URL}\n\nScoped verify pass of #12. Scope: ONLY the fix diff.` };
    expect(flags([roundless as LedgerReview], [line(2, null, 100)])).toEqual([]);
  });
  test("pin: another session's or another target's later launch takes no line", () => {
    const other = launch(3000, 1, null, "s2");
    expect(flags([launch(0, 1, null), other], [line(1, null, 3100)])).toEqual([["verify-unstated", 3000]]);
    const elsewhere = { ...launch(3000, 1, null), quote: launch(0, 1, null).quote!.replace("/pull/12", "/pull/13") };
    expect(flags([launch(0, 1, null), elsewhere], [line(1, null, 3100)])).toEqual([["verify-unstated", 3000]]);
  });
  // v34: three launches of one round, three lines; each batch line its own batch's.
  test("pin: a fan-out's batches take none of each other's lines (v34: no fold)", () => {
    const reviews = [launch(0, 1, null), launch(5, 1, 1), launch(6, 1, 2)];
    expect(flags(reviews, [line(1, 1, 100), line(1, 2, 200)])).toEqual([["verify-unstated", 0]]);
    expect(flags(reviews, [line(1, null, 100)])).toEqual([
      ["verify-unstated", 5],
      ["verify-unstated", 6],
    ]);
    expect(flags(reviews, [line(1, 1, 100), line(1, 2, 200), line(1, null, 300)])).toEqual([]);
  });
});

// --- W3: pins for mutants the suites let through -----------------------------

describe("W3: window and attribution pins", () => {
  test("pin: two batch-1 finders in the same millisecond are one launch (A2)", () => {
    expect(flags([launch(0, 1, 1), launch(0, 1, 1)], [])).toEqual([["verify-unstated", 0]]);
  });

  type M = Parameters<typeof lg.silenceFlags>[0][number];
  const merge = (s: number, pr: number, idx: number, gate: string, sid = "s1"): M => ({
    sessionId: sid,
    timestamp: at(s),
    prNumber: pr,
    campaignIndex: idx,
    gates: { "gate-campaign": { quote: gate } } as unknown as M["gates"],
  });
  const rb = (s: number, quote: string, sid = "s1") => ({ sessionId: sid, kind: "rebuild-check" as const, timestamp: at(s), quote });
  const own589 = { sessionId: "s1", timestamp: at(-600), quote: `verify pass (#589 fix round 1): ${tally}` };
  const kinds = (merges: M[], fix: ReturnType<typeof rb>[]) =>
    lg.silenceFlags(merges, [], [own589], fix).map((f) => [f.kind, f.target]);
  const check = (k: string, tail = "") => rb(-900, `Rebuild check: ${k} — 3 decisions, 0 slice-changing — patching${tail}.`);

  test("pin: `#5890 (PR 4)` and `PR 4 (#5890)` give #589 no K (A15, A16)", () => {
    for (const gate of ["campaign gate PR 1/2: muninn #5890 (PR 4) — reviewed", "campaign gate PR 1/2: PR 4 (#5890) — reviewed"])
      expect([gate, kinds([merge(0, 589, 1, gate)], [check("PR 4")])]).toEqual([gate, [["rebuild-unmatched", "#589"]]]);
  });
  test("pin: `PR 4 (#590)` gives #589 no K (A18)", () => {
    expect(kinds([merge(0, 589, 1, "campaign gate PR 1/2: PR 4 (#590) — reviewed")], [check("PR 4")])).toEqual([
      ["rebuild-unmatched", "#589"],
    ]);
  });
  test("pin: a `PR 3` check is stray though another session's merge is slice 3 (A24)", () => {
    const other = merge(-5000, 700, 3, "campaign gate PR 3/3: reviewed", "s2");
    expect(kinds([other, merge(0, 589, 1, "campaign gate PR 1/2: reviewed")], [check("PR 3")])).toEqual([
      ["rebuild-unmatched", "#589"],
    ]);
  });
  test("pin: `#45` in a `PR 4` check's prose is not `#4` (A26)", () => {
    expect(kinds([merge(0, 589, 1, "campaign gate PR 1/2: reviewed")], [check("PR 4", " (follows #45)")])).toEqual([
      ["rebuild-unmatched", "#589"],
    ]);
  });
  test("pin: another session's `#589` check does not answer this session's #589 (A29)", () => {
    expect(kinds([merge(0, 589, 1, "campaign gate PR 1/2: reviewed")], [rb(-900, "Rebuild check: #589 — 3 decisions, 0 slice-changing — patching.", "s2")])).toEqual([
      ["rebuild-check-missing", "#589"],
    ]);
  });
  test("pin: a `P4` check answers the merge whose gate writes `#589 (PR 4)` (A31)", () => {
    expect(kinds([merge(0, 589, 1, "campaign gate PR 1/2: muninn #589 (PR 4) — reviewed")], [check("P4")])).toEqual([]);
  });
});
