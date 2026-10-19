/**
 * MARKERS v34, fix round 2 batch 4 (PR #281): a `pr<N>` inside a repo-shaped
 * token stays part of the repo name, and four class-check grammar pins.
 */
import { describe, expect, test } from "bun:test";
import { newPipelineScanState, pipelineEventsFromEntry } from "../src/pipeline-markers";
import {
  countFixLoopDecisions,
  normalizeVerifyScope,
  parseFixLoopStatement,
  parseVerifyStatements,
  strongVerifyScope,
  type LedgerFixLoopEvent,
} from "../src/pipeline-ledger";

const T0 = Date.parse("2026-10-20T06:00:00.000Z");
const fx = (quote: string, i: number): LedgerFixLoopEvent =>
  ({ sessionId: "s1", kind: "class-check", quote, timestamp: new Date(T0 + i * 60_000).toISOString() }) as LedgerFixLoopEvent;
const count = (quotes: string[]) => countFixLoopDecisions(quotes.map(fx), "class-check");
const minted = (text: string, kind: string) =>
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
  ).filter((e) => e.kind === kind).length;
const verify = (scope: string) =>
  `verify pass (${scope} fix round 1, 2 items): 0 findings, 0 defects (0 injected) — red→green 2/2 — ok`;

describe("item 1: a pr<N> inside a repo-shaped token is the repo's name", () => {
  test.each([
    ["nm-ai-grocerybot-pr14 P3", "slice:nm-ai-grocerybot-pr14 p3"],
    ["mimir-pr3 P2", "slice:mimir-pr3 p2"],
    ["x.pr3 P1", "slice:x.pr3 p1"],
  ])("%s keys as %s", (scope, key) => {
    expect(normalizeVerifyScope(scope)).toBe(key);
  });
  test("the slice token keeps two rounds of one repo apart", () => {
    expect(strongVerifyScope("nm-ai-grocerybot-pr14 P3")).not.toBe(strongVerifyScope("nm-ai-grocerybot-pr14 P4"));
  });
  test("the parsed statement's scope keys with its slice", () => {
    const [st] = parseVerifyStatements(verify("nm-ai-grocerybot-pr14 P3"));
    expect(normalizeVerifyScope(st!.scope)).toBe("slice:nm-ai-grocerybot-pr14 p3");
  });
  test.each([
    ["pr14", "#14"],
    ["PR 250", "#250"],
    ["PR#250", "#250"],
    ["(pr 8)", "#8"],
    ["claude-usage pr14", "claude-usage#14"],
    ["claude-usage PR 250", "claude-usage#250"],
  ])("a standalone PR ref %s still reads as %s", (scope, key) => {
    expect(normalizeVerifyScope(scope)).toBe(key);
  });
});

describe("item 2: class-check grammar pins", () => {
  test("M12: two weak-scoped checks of one round fold to one; of two rounds, two", () => {
    const pc = "class check (plan-card round 3) — deferring to follow-up";
    const fu = "class check (follow-up round 3) — deferring to follow-up";
    expect([parseFixLoopStatement("class-check", pc)?.scope, parseFixLoopStatement("class-check", fu)?.scope]).toEqual([
      "plan-card",
      "follow-up",
    ]);
    expect([count([pc, fu]), count([pc, fu.replace("round 3", "round 4")])]).toEqual([1, 2]);
  });
  // `prefix-round2` holds both `fix-round` and `round2`; `repo-round2` only the second.
  test.each(["prefix-round2", "repo-round2"])("M19: %s P3 is refused as a two-token scope", (token) => {
    const v = verify(`${token} P3`);
    expect([minted(v, "gate-verify"), parseVerifyStatements(v).length]).toEqual([0, 0]);
    const c = `class check (${token} P3 fix round 3) — deferring to follow-up`;
    const st = parseFixLoopStatement("class-check", c);
    expect([minted(c, "class-check"), st?.round, st?.scope]).toEqual([1, 3, null]);
  });
  test("M22: a trailing comma after a class-check scope keeps the scope", () => {
    const c = "class check (P3, round 3) — deferring to follow-up";
    const st = parseFixLoopStatement("class-check", c);
    expect([minted(c, "class-check"), st?.round, st?.scope]).toEqual([1, 3, "P3"]);
    expect(count([c, "class check (P3 round 3) — deferring to follow-up"])).toBe(1);
  });
  test("M16: `class check round4` with no space mints, and parses as round 4", () => {
    const v = "verify pass (P3 class check round4, 2 items): 0 findings, 0 defects (0 injected) — ok";
    const [st] = parseVerifyStatements(v);
    expect([minted(v, "gate-verify"), st?.round, st?.scope]).toEqual([1, 4, "p3"]);
  });
});
