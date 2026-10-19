/**
 * MARKERS v34, fix round 1 batch 3 (PR #281): the two-token scope's first
 * token, a stated round after `class check`, and the class-check dedup's
 * scope. Extractor and parser are asserted together on every verify line.
 */
import { describe, expect, test } from "bun:test";
import { newPipelineScanState, pipelineEventsFromEntry } from "../src/pipeline-markers";
import {
  countFixLoopDecisions,
  dedupVerifyStatements,
  normalizeVerifyScope,
  parseVerifyStatements,
  type LedgerFixLoopEvent,
} from "../src/pipeline-ledger";

const T0 = Date.parse("2026-10-20T06:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const sv = (quote: string, sec: number, sessionId = "s1") => ({ sessionId, quote, timestamp: at(sec) });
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
const read = (q: string) => parseVerifyStatements(q).map((s) => [s.scope, s.round, s.batch, s.findings]);
const line = (scope: string) => `verify pass (${scope} fix round 2, 3 items): 1 finding, 0 defects (0 injected) — ok`;

// Orchestrator ruling, Rune to confirm: the first token is repo-shaped — a
// letter first, and a `-`, `.` or `_` in it — and no round or batch word.
describe("item 1: the two-token scope's first token is repo-shaped", () => {
  test.each([
    "these P3", "those P3", "my P3", "your P3", "every P3", "for P3", "both P3", "PR P3",
    "closing P3", "final P3", "second P3", "muninn P3", "the P3",
    "round-2 P3", "round2 P3", "batch-2 P3", "fix-round P3", "r15-round-2 P3",
  ])("`%s` mints nothing", (scope) => {
    expect([minted(line(scope)), read(line(scope)).length]).toEqual([0, 0]);
  });
  test.each([
    ["meadow-kode-wiki M", "meadow-kode-wiki m"],
    ["claude-usage P3", "claude-usage p3"],
    ["claude_usage P3", "claude_usage p3"],
    ["muninn.v2 P3", "muninn.v2 p3"],
  ])("`%s` is the scope", (scope, want) => {
    expect([minted(line(scope)), read(line(scope))[0]?.[0]]).toEqual([1, want]);
  });
  test("internal whitespace collapses to one space in the key", () => {
    expect(normalizeVerifyScope("claude-usage  P3")).toBe("slice:claude-usage p3");
    expect(normalizeVerifyScope("claude-usage\tP3")).toBe("slice:claude-usage p3");
    expect(normalizeVerifyScope("meadow-kode-wiki  M")).toBe("slice:meadow-kode-wiki m");
  });
  test("two spaces and one space are one round", () => {
    const P = (s: string) => `verify pass (${s} fix round 1, 3 items): 4 findings, 1 defects (0 injected) — fixing`;
    const r = dedupVerifyStatements([sv(P("claude-usage  P3"), 0), sv(P("claude-usage P3"), 600)], []).rounds;
    expect(r.length).toBe(1);
  });
});

describe("item 2: `class check` takes the round its bracket states", () => {
  const V = (bracket: string) => `verify pass (${bracket}): 1 finding, 0 defects (0 injected) — ok`;
  test.each([
    ["class check round 4, 1 items", null, 4],
    ["P3 class check fix round 2, 1 items", "p3", 2],
    ["class check of fix round 2, 1 items", null, 2],
    ["class check of round 5, 1 items", null, 5],
    ["class check, 1 items", null, 3],
    ["class-check sweep, 1 items", null, 3],
  ])("(%s) reads round %p/%p", (bracket, scope, round) => {
    expect([minted(V(bracket)), read(V(bracket))]).toEqual([1, [[scope, round, null, 1]]]);
  });
  test("a stated round carries its batch", () => {
    const l = V("class check fix round 2 batch 1, 3 items");
    expect([minted(l), read(l)]).toEqual([1, [[null, 2, 1, 1]]]);
  });
  test("a bare number after `class check` refuses rather than guess", () => {
    expect([minted(V("class check 2, 1 items")), read(V("class check 2, 1 items")).length]).toEqual([0, 0]);
    expect([minted(V("class check 2")), read(V("class check 2")).length]).toEqual([0, 0]);
  });
  test("a bare word before `class check` scopes the round as before `class-check sweep`", () => {
    for (const b of ["muninn class check, 1 items", "muninn class-check sweep, 1 items"])
      expect([minted(V(b)), read(V(b))]).toEqual([1, [["muninn", 3, null, 1]]]);
  });
});

describe("item 3: the class-check dedup keys on the scope", () => {
  const fx = (quote: string, sec: number, sessionId = "s1"): LedgerFixLoopEvent =>
    ({ sessionId, kind: "class-check", quote, timestamp: at(sec) }) as LedgerFixLoopEvent;
  const count = (quotes: string[]) => countFixLoopDecisions(quotes.map((q, i) => fx(q, i * 60)), "class-check");
  test("two PRs at round 3, no surface, no merge: two decisions", () => {
    expect(
      count([
        "class check (muninn #702 round 3) — deferring to follow-up",
        "class check (muninn #703 round 3) — deferring to follow-up",
      ]),
    ).toBe(2);
  });
  test("two slices at round 3: two decisions", () => {
    expect(
      count(["class check (P3 fix round 3) — deferring to follow-up", "class check (P4 fix round 3) — deferring to follow-up"]),
    ).toBe(2);
  });
  test("a surfaceless line on another scope does not fold into a surfaced one", () => {
    expect(
      count([
        "class check (P3 fix round 3 on the lexer) — enumerating the state space",
        "class check (P4 fix round 3) — enumerating the state space",
      ]),
    ).toBe(2);
  });
  test("the same scope restated, and whitespace in it, fold", () => {
    expect(
      count([
        "class check (muninn #702 round 3) — deferring to follow-up",
        "class check (muninn  #702 round 3) — deferring to follow-up",
      ]),
    ).toBe(1);
  });
  test("an unscoped restatement still folds, as before", () => {
    expect(
      count(["class check (P3 fix round 3 on the lexer) — enumerating the state space", "class check: round 3 — enumerating the state space"]),
    ).toBe(1);
  });
});
