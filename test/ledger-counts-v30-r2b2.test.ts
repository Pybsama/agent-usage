/**
 * MARKERS v30, fix round 2 batch 2 — a bare `PR N` of three digits is a PR
 * (R1), a gate's `(PR #K)` is never its own slice (R2), and a per-merge flag
 * is its own merge's (R3). Every `red:` test fails at a0c8869 for the reason
 * its name gives; every `pin:` test passes there and fails under the mutant
 * it names.
 */
import { describe, expect, test } from "bun:test";
import * as lg from "../src/pipeline-ledger";
import type { LedgerEvent } from "../src/pipeline-ledger";

const T0 = Date.parse("2026-10-10T12:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const tally = "1 findings, 0 defects (0 injected) — red→green 1/1 — merged";
type M = Parameters<typeof lg.silenceFlags>[0][number];
const merge = (s: number, pr: number, idx: number, gate: string): M => ({
  sessionId: "s1",
  timestamp: at(s),
  prNumber: pr,
  campaignIndex: idx,
  gates: { "gate-campaign": { quote: gate } } as unknown as M["gates"],
});
const rb = (s: number, quote: string) => ({ sessionId: "s1", kind: "rebuild-check" as const, timestamp: at(s), quote });
const own = (pr: number) => ({ sessionId: "s1", timestamp: at(-600), quote: `verify pass (#${pr} fix round 1): ${tally}` });
const kinds = (merges: M[], pr: number, fix: ReturnType<typeof rb>[]) =>
  lg.silenceFlags(merges, [], [own(pr)], fix).map((f) => [f.kind, f.target]);

describe("R1: a bare three-digit `PR N` in a rebuild check is a PR", () => {
  // The corpus's five bare forms, and two slice forms.
  const ROWS: [string, string][] = [
    ["Rebuild check: PR 596 has 4 decisions, 0 slice-changing — patching.", "rebuild-check-missing"],
    ["Rebuild check: PR 597 — 3 decisions, 1 slice-changing — patching.", "rebuild-check-missing"],
    ["Rebuild check: PR 625 has 5 decisions, 0 slice-changing — patching.", "rebuild-check-missing"],
    ["Rebuild check: PR 626 has 8 decisions, 2 slice-changing — patching.", "rebuild-check-missing"],
    ["Rebuild check: PR 643 has 3 decisions, 0 slice-changing — patching.", "rebuild-check-missing"],
    ["Rebuild check: PR 3 — 3 decisions, 0 slice-changing — patching.", "rebuild-unmatched"],
    ["Rebuild check: PR 4a — 3 decisions, 0 slice-changing — patching.", "rebuild-unmatched"],
  ];
  test("red: each corpus form names another PR, each slice form a stray slice", () => {
    const got = ROWS.map(([q]) => [q, kinds([merge(0, 700, 1, "campaign gate PR 1/2: reviewed")], 700, [rb(-300, q)])]);
    expect(got).toEqual(ROWS.map(([q, k]) => [q, [[k, "#700"]]]));
  });
  test("red: the #625 repro — `PR 626` reads like `PR #626`", () => {
    for (const q of ["Rebuild check: PR 626 has 8 decisions, 2 slice-changing — patching.", "Rebuild check: PR #626 has 8 decisions, 2 slice-changing — patching."])
      expect([q, kinds([merge(0, 625, 1, "campaign gate PR 1/2: reviewed")], 625, [rb(-300, q)])]).toEqual([q, [["rebuild-check-missing", "#625"]]]);
  });
  test("pin: a bare `PR 99` stays a slice (threshold mutant `>= 10`)", () => {
    expect(kinds([merge(0, 700, 1, "campaign gate PR 1/2: reviewed")], 700, [rb(-300, "Rebuild check: PR 99 — 3 decisions, 0 slice-changing — patching.")])).toEqual([
      ["rebuild-unmatched", "#700"],
    ]);
  });
  test("pin: a bare `PR 626` still answers the merge #626", () => {
    expect(kinds([merge(0, 626, 1, "campaign gate PR 1/2: reviewed")], 626, [rb(-300, "Rebuild check: PR 626 has 8 decisions, 2 slice-changing — patching.")])).toEqual([]);
  });
});

describe("R2: a gate's `(PR #K)` is a PR, never the merge's own slice", () => {
  const check = rb(-300, "Rebuild check: PR #589 — 3 decisions, 0 slice-changing — patching.");
  test("pin: `#590 (PR #589 follow-up)` and `PR #589 (#590)` leave #590 unanswered (mutant: `#?` back in either form)", () => {
    for (const gate of ["campaign gate PR 1/2: muninn #590 (PR #589 follow-up) — reviewed", "campaign gate PR 1/2: PR #589 (#590) — reviewed"])
      expect([gate, kinds([merge(0, 590, 1, gate)], 590, [check])]).toEqual([gate, [["rebuild-check-missing", "#590"]]]);
  });
});

describe("R3: a per-merge flag is its own merge's", () => {
  let seq = 0;
  const ev = (kind: string, s: number, over: Partial<LedgerEvent> = {}): LedgerEvent => ({
    host: "mini",
    sessionId: "s1",
    uuid: `u${++seq}`,
    toolUseId: kind === "merge-cmd" ? `tu${seq}` : "",
    seq: 0,
    timestamp: at(s),
    project: "/repo",
    kind,
    prNumber: null,
    repo: "/repo",
    quote: `${kind} quote ${seq}`,
    ...over,
  });
  // #40 has an unscoped round (unmatched), #41 a round naming it (missing),
  // and both land in the same second.
  const build = () =>
    lg.buildPipelineLedger({
      merges: [ev("merge-cmd", 100, { prNumber: 40, mergeOk: 1 }), ev("merge-cmd", 100, { prNumber: 41, mergeOk: 1 })],
      gates: [
        ev("gate-campaign", 95, { prNumber: 1, quote: "campaign gate PR 1/2: reviewed" }),
        ev("gate-campaign", 96, { prNumber: 2, quote: "campaign gate PR 2/2: reviewed" }),
      ],
      reviewTyped: [],
      reviews: [],
      confirms: [],
      campaignSessions: new Set(["s1"]),
      verifyEvents: [
        { sessionId: "s1", timestamp: at(-600), quote: `verify pass (fix round 1): ${tally}` },
        { sessionId: "s1", timestamp: at(-500), quote: `verify pass (#41 fix round 1): ${tally}` },
      ],
    });
  test("red: two merges at one timestamp each carry only their own flag", () => {
    const l = build();
    expect(l.silences.map((f) => [f.kind, f.target]).sort()).toEqual([
      ["rebuild-check-missing", "#41"],
      ["rebuild-unmatched", "#40"],
    ]);
    expect(l.merges.map((m) => [m.prNumber, m.rebuildCheckMissing, m.rebuildUnmatched]).sort()).toEqual([
      [40, false, true],
      [41, true, false],
    ]);
  });
});
