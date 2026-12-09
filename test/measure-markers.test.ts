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
    ["review skipped", "review skipped: docs-only"],
    ["triviality (line)?", "triviality line: docs-only"],
    ["re-?check", "re-check (P3 fix round 1 batch 2): 3 remaining, 2 still apply, 1 dropped, 1 rewritten"],
  ];
  test.each(CANONICAL)("the derived alternative %p matches its own statement", (label, line) => {
    const alt = markerPhraseAlternatives().find((a) => a.label === label);
    expect(alt).toBeDefined();
    expect(new RegExp(`^(?:${alt!.source})`, "i").test(line)).toBe(true);
  });
});
