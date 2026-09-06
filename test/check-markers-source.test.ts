import { describe, expect, test } from "bun:test";
import { checkShapes } from "../scripts/check-markers-source";

/**
 * `make check-markers` reads a file this repo does not own, so it is outside
 * `make test` and CI never runs it: without these four cases every leg of
 * `checkShapes` — the anchor, the count, the empty-anchor refusal — could be
 * deleted and stay green everywhere. The mandate here is written in the test
 * rather than read from the skills checkout, for the same reason.
 */
describe("check-markers-source", () => {
  const SHAPE = {
    name: "review floor",
    phrase: "review floor",
    anchor: "- **Review floor:** any non-trivial PR gets a real review before merge.",
    expectCount: 2,
  };
  const MANDATE =
    "- **Review floor:** any non-trivial PR gets a real review before merge.\n" +
    "The review floor is stated in assistant prose.\n";
  const why = (raw: string, shape = SHAPE) => checkShapes(raw, [shape])[0]!.why;

  test("a mandate that still spells the shape passes", () => {
    expect(why(MANDATE)).toBeNull();
  });

  test("the defining sentence reworded is caught, though its label survives", () => {
    const retired = MANDATE.replace(
      "any non-trivial PR gets a real review before merge.",
      "RETIRED 2026-09-06 — no PR needs one.",
    );
    expect(retired).toContain("- **Review floor:**");
    expect(why(retired)).toContain("anchor not found verbatim");
  });

  test("a mention added anywhere moves the count", () => {
    expect(why(`${MANDATE}the review floor, once more\n`)).toContain("occurs 3x");
  });

  test("an empty anchor is refused rather than passed vacuously", () => {
    expect(why(MANDATE, { ...SHAPE, anchor: "" })).toContain("EMPTY anchor");
  });
});
