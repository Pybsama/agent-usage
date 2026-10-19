/**
 * MARKERS v34, fix round 2 batch 3 (PR #281): the class-check dedup counts
 * the same in every order, keys a scope on the verify dedup's normalized key,
 * and keeps a check whose scope the two-token grammar refuses.
 */
import { describe, expect, test } from "bun:test";
import { newPipelineScanState, pipelineEventsFromEntry } from "../src/pipeline-markers";
import { countFixLoopDecisions, parseFixLoopStatement, type LedgerFixLoopEvent } from "../src/pipeline-ledger";

const T0 = Date.parse("2026-10-20T06:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const fx = (quote: string, sec: number, sessionId = "s1"): LedgerFixLoopEvent =>
  ({ sessionId, kind: "class-check", quote, timestamp: at(sec) }) as LedgerFixLoopEvent;
const count = (quotes: string[]) => countFixLoopDecisions(quotes.map((q, i) => fx(q, i * 60)), "class-check");
const mintedClass = (text: string) =>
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
  ).filter((e) => e.kind === "class-check").length;

const permutations = <T,>(xs: T[]): T[][] =>
  xs.length <= 1 ? [xs] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));

describe("item 1: the class-check count does not depend on order", () => {
  const U = "class check: round 3 — deferring to follow-up";
  const P3 = "class check (P3 fix round 3) — deferring to follow-up";
  const P4 = "class check (P4 fix round 3) — deferring to follow-up";
  test("every permutation of {unscoped, P3, P4} counts 2", () => {
    const counts = permutations([U, P3, P4]).map((p) => [p.map((q) => (q === U ? "U" : q === P3 ? "P3" : "P4")).join(","), count(p)]);
    expect(counts).toEqual(counts.map(([k]) => [k, 2]));
  });
  test("an unscoped line alone is one check, and a later scoped one absorbs it", () => {
    expect([count([U]), count([U, P3]), count([P3, U])]).toEqual([1, 1, 1]);
  });
  test("a merge between keeps the unscoped line its own check, in either order", () => {
    const merges = [{ sessionId: "s1", timestamp: at(30), state: "merged" as const }];
    expect([
      countFixLoopDecisions([fx(U, 0), fx(P3, 60)], "class-check", merges),
      countFixLoopDecisions([fx(P3, 0), fx(U, 60)], "class-check", merges),
    ]).toEqual([2, 2]);
  });
});

describe("item 2: a strong class scope keys on the verify dedup's normalized key", () => {
  const pair = (a: string, b: string) =>
    count([`class check (${a} round 3) — deferring to follow-up`, `class check (${b} round 3) — deferring to follow-up`]);
  test.each([
    ["P3", "p3"],
    ["Muninn #702", "muninn #702"],
    ["muninn#702", "muninn #702"],
    ["#702", "muninn #702"],
  ])("%s and %s are one check", (a, b) => {
    expect(pair(a, b)).toBe(1);
  });
  test("two repos at one PR number stay two", () => {
    expect(pair("muninn #702", "huginn #702")).toBe(2);
  });
});

describe("item 3: a refused scope drops the scope, not the check", () => {
  const q = "class check: muninn P3 round 3 — deferring";
  test("it parses at round 3 with no scope", () => {
    const st = parseFixLoopStatement("class-check", q);
    expect([st?.round, st?.decision, st?.scope]).toEqual([3, "defer", null]);
  });
  test("it mints, and counts as one check", () => {
    expect([mintedClass(q), count([q])]).toEqual([1, 1]);
  });
  test("the bracket form keeps the check too, and folds into its scoped restatement", () => {
    const b = "class check (muninn P3 fix round 3) — deferring to follow-up";
    expect([parseFixLoopStatement("class-check", b)?.round, count([b, "class check (P3 fix round 3) — deferring"])]).toEqual([3, 1]);
  });
  test("a repo-shaped scope still keys as before", () => {
    expect(parseFixLoopStatement("class-check", "class check: claude-usage P3 round 3 — deferring")?.scope).toBe("claude-usage P3");
  });
});
