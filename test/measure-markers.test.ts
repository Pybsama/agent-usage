// The marker sweep's own contract: it must price the surface the module has,
// not the surface someone typed into it.
//
// `scripts/measure-markers.ts --cross-product` prices `LINE_OPEN`'s emphasis leg
// across every allowlisted word × every gate phrase. Its first spelling declared
// both vocabularies by hand and reported 63 shapes, which was wrong in a way no
// reader could see: `TRIVIALITY_PHRASE` is TWO alternatives behind one marker
// (`review skipped` and `triviality (line)?`), so `**campaign triviality line:
// docs-only` — a line that mints — was never in the cross product at all. The
// script now derives both lists from the exported marker regexes; these are the
// assertions that the derivation reads them correctly, because a measurement
// that silently prices the wrong surface is the failure the sweep exists to
// prevent.

import { expect, test, describe } from "bun:test";
import {
  markerPhraseAlternatives,
  gateLabelWordsFromSource,
  crossProductShapes,
} from "../scripts/measure-markers";
import {
  PROSE_GATE_MARKERS,
  pipelineEventsFromEntry,
  newPipelineScanState,
} from "../src/pipeline-markers";

describe("the marker sweep derives its own vocabularies", () => {
  const mintsFor = (line: string): string[] =>
    pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: "sweep-probe",
        timestamp: "2026-09-05T00:00:00.000Z",
        sessionId: "sweep-probe",
        message: { role: "assistant", content: [{ type: "text", text: line }] },
      },
      { sourceFile: "sweep", isProjectRoot: () => false, fallbackProject: "p", host: "h" },
      newPipelineScanState(),
    ).map((e) => e.kind as string);

  test("every marker contributes at least one phrase alternative", () => {
    const alts = markerPhraseAlternatives();
    for (const marker of PROSE_GATE_MARKERS) {
      expect(alts.some((a) => a.kind === marker.kind)).toBe(true);
    }
  });

  /**
   * THE COUNT IS THE POINT, and it is one more than the markers for exactly one
   * reason: the `triviality` marker carries two alternatives. A derivation that
   * reads one phrase per marker gives 9 here and 81 below, which is the bug.
   * (Seven markers and eight alternatives until v21 added `class-check` and
   * `rebuild-check`; nine and ten until v33 added `fix-recheck`.)
   */
  test("the ten markers carry eleven phrase alternatives", () => {
    const alts = markerPhraseAlternatives();
    expect(alts.length).toBe(11);
    const triviality = alts.filter((a) => a.kind === "triviality").map((a) => a.label);
    expect(triviality).toEqual(["review skipped", "triviality (line)?"]);
  });

  test("the emphasis leg's word list comes out of LINE_OPEN", () => {
    expect(gateLabelWordsFromSource()).toEqual([
      "gate",
      "floor",
      "check",
      "merge",
      "pipeline",
      "campaign",
      "closing",
      "status",
      "review",
    ]);
  });

  test("the emphasis leg's surface is 99 shapes, not 90", () => {
    expect(crossProductShapes().length).toBe(99);
  });

  /**
   * ...and the nine shapes the hand-typed list dropped are REAL: the one the
   * `triviality (line)?` alternative adds under `campaign` mints a `triviality`
   * event, so it was an unpriced shape rather than an unreachable one.
   */
  test("the alternative a hand-typed list missed prices a shape that mints", () => {
    const line = "**campaign triviality line: docs-only";
    const shape = crossProductShapes().find((s) => s.label === "**campaign triviality (line)?");
    expect(shape).toBeDefined();
    expect(shape!.re.test(line)).toBe(true);
    expect(mintsFor(line)).toContain("triviality");
  });

  /**
   * Every derived alternative must still BE its phrase — the guard against a
   * splitter or a label prettifier that produces a plausible-looking string the
   * corpus can never match. Each canonical statement below is the phrase's own
   * mandated wording; the derived source has to match it where the marker does.
   */
  const CANONICAL: [string, string][] = [
    ["review floor", "review floor: reviewed by the code-reviewer agent"],
    ["split check", "split check: 2 PRs / ~3h — continuing"],
    ["campaign gate", "campaign gate PR 2/6: reviewed by three opus-finders"],
    ["closing gate", "closing gate (campaign session): PR 4/8 — claude-usage #193"],
    ["review skipped", "review skipped: docs-only"],
    ["triviality (line)?", "triviality line: docs-only"],
    ["ceremony check", "ceremony check: 11 lines of behavior, ~90 of prose"],
    ["class check", "class check: round 3 on the lexer — enumerating the state space"],
    ["rebuild check", "rebuild check: PR 2 — 7 decisions, 0 slice-changing — patching because S = 0"],
    ["re-?check", "re-check (P3 fix round 1 batch 2): 3 remaining, 2 still apply, 1 dropped, 1 rewritten"],
    ["verify pass …", "verify pass (fix round 2): 4 findings"],
  ];
  test.each(CANONICAL)("the derived alternative %p matches its own statement", (label, line) => {
    const alt = markerPhraseAlternatives().find((a) => a.label === label);
    expect(alt).toBeDefined();
    expect(new RegExp(`^(?:${alt!.source})`, "i").test(line)).toBe(true);
  });
});
