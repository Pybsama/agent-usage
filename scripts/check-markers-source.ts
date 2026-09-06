// Is the marker contract still transcribed from the mandate it claims?
//
// `src/pipeline-markers.ts` parses gate phrases that are WRITTEN DOWN somewhere
// else — claude-skills' `global/CLAUDE.md`, the file `~/.claude/CLAUDE.md`
// symlinks to. A phrase reworded there and not here does not fail anything: it
// silently stops minting, and compliant sessions start reading as ledger
// violations. That is the failure mode this checks for.
//
// It replaces `PIPELINE_MARKERS_SOURCE` as the STALENESS SIGNAL. A commit sha
// can only ever say "that file moved", which it does on every skills commit —
// the v11 bump had to diff two revisions by hand to conclude that none of the
// three changed lines was a gate phrase. This asks the question the sha was
// standing in for: is every mandated phrase still there, spelled the way
// `test/fixtures/gate-shapes.json` transcribed it? The sha stays, as provenance
// — which revision the shapes were read off — not as the alarm.
//
// SKIPS RATHER THAN FAILS WITHOUT THE CHECKOUT. The skills repo is a private
// clone on two machines and is absent everywhere else, CI included; a missing
// mandate is "cannot check", never "contract broken". `SKILLS_CLAUDE_MD`
// overrides the path (and is how the skip line itself is tested).
//
// TWO READINGS PER SHAPE, BECAUSE ONE IS NOT ENOUGH. The first cut asked only
// whether the phrase occurred ANYWHERE in the lowercased mandate, and that check
// is blind to a rewording of 7 of the 11 phrases: every one of them occurs more
// than once (read 2026-09-06 off this script's own output — `closing gate` six
// times, `split check:` five, `review floor` four), so respelling the bullet
// that DEFINES a phrase leaves the paragraphs that merely DISCUSS it standing,
// and the check stays green. Measured: renaming `- **Review floor:**` to
// `- **Review gate:**` on a copy of the real mandate exited 0.
//
//   * `anchor` — the mandate's defining SENTENCE for that phrase, whole and
//     required VERBATIM and case-sensitively. This is the reading that catches
//     the rewording, and it starts at the BULLET LABEL rather than at the rule's
//     quoted template: the test is `raw.includes(anchor)` over the whole file,
//     so an anchor that begins inside the sentence pins only what follows it.
//     Two measurements, both on copies of the real mandate. A label-sized anchor
//     pins nothing but the label — the labels this replaced covered 1.7-14.2% of
//     their own line, and
//         - **Review floor:** RETIRED 2026-09-06 — no PR merged outside a
//           campaign needs a review before merge, or one stated triviality line
//           ("review skipped: docs-only").
//     keeps `- **Review floor:**` as a prefix, keeps all four `review floor`
//     occurrences and the one `review skipped:`, and exits 0. (The triviality
//     clause is retained on purpose. Replace the whole sentence and the old
//     check already exits 1 — on the COUNT leg, `review skipped:` gone from the
//     mandate — which would demonstrate the count, not the label.) And a
//     template-quote anchor pins nothing before the quote: flipping the
//     campaign form's `the per-merge statement is one compressed line` to `is
//     OPTIONAL and may be omitted entirely; when stated it is one compressed
//     line` exits 0 against the round-2 anchors and 1 against these.
//     Anchors run 109-639 characters where those labels and fragments ran
//     18-112.
//   * `expectCount` — how many times the phrase occurs in the whole mandate,
//     counted case-insensitively (the mandate writes `review floor` inline in a
//     sentence and `**Review floor:**` in a bullet, and neither spelling is a
//     contract change). A mention added or dropped anywhere moves this.
//
// WHICH READING CRIES WOLF, re-derived 2026-09-06 over the mandate's 14
// revisions from 2026-07-30 to 2026-09-03 (`git -C ~/.claude/skills rev-list
// --count HEAD -- global/CLAUDE.md`, ~2.8 revisions a week), i.e. 13
// transitions. 7 of the 13 move at least one pinned count. How many reword a
// defining sentence depends on the reading: 0, pinning the anchors as they are
// today — an anchor's text, once introduced, survives to HEAD, so nothing was
// ever LOST — and 3, re-pinning at each revision and asking whether that
// revision's defining sentence survived the next one (`0141704`→`dce7721`,
// `1feba65`→`0034145`, `e4be53b`→`067626e`). Either way a count failure is the
// ordinary one — the mandate grew or lost a mention — and the error text below
// puts that remedy first; an anchor failure is worth reading as a real contract
// change. Both are still failures: re-pinning either without reading the diff is
// how the transcription silently stops describing the mandate. All of these
// figures count a live population and move with the mandate.
//
// A SENTENCE ANCHOR TRIPS ON A BENIGN REWORDING TOO, deliberately. The gate
// phrases are a versioned contract, so a changed definition is re-pinned in the
// fixture only after confirming `PROSE_GATE_MARKERS` still mints the shapes,
// which is what `test/pipeline-markers.test.ts` does with the same fixture.
//
// WHAT IT STILL CANNOT SEE: `raw.includes` asks whether the sentence is in the
// file, never where — so a mandate that retires a rule while quoting its old
// defining sentence verbatim somewhere else passes, as does prose reworded away
// from every anchor while the occurrence counts land back on their old numbers.
// It is a tripwire on the defining sentences plus a checksum on the rest, not a
// diff of the mandate.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import gateShapes from "../test/fixtures/gate-shapes.json";
import { PIPELINE_MARKERS_SOURCE, PIPELINE_MARKERS_VERSION } from "../src/pipeline-markers";

/** The mandate-side half of a `gate-shapes.json` entry — the only half read here. */
export type GateShape = { name: string; phrase: string; anchor: string; expectCount: number };

/** One shape's verdict. `why === null` is the pass. */
export type ShapeCheck = { name: string; phrase: string; count: number; why: string | null };

/**
 * OCCURRENCES, not matching lines — the campaign-form bullet alone says `closing
 * gate` five times, so a line count would pin 1 and never move. The empty-needle
 * guard is against a fixture with a blank `phrase`: `split("")` counts
 * characters.
 */
export const occurrences = (haystack: string, needle: string): number =>
  needle === "" ? 0 : haystack.split(needle).length - 1;

/**
 * THE CHECK ITSELF, exported so `test/check-markers-source.test.ts` can run it
 * against a mandate written in the test. Nothing else in `make test` reaches
 * this file — the CLI below needs a skills checkout, which CI does not have —
 * so without that test each leg here could be deleted green.
 */
export const checkShapes = (raw: string, shapes: readonly GateShape[]): ShapeCheck[] => {
  const lowered = raw.toLowerCase();
  return shapes.map((s) => {
    const count = occurrences(lowered, s.phrase.toLowerCase());
    const why =
      count === 0
        ? "GONE from the mandate"
        : s.anchor === ""
          ? // `"anything".includes("")` is true, so an empty anchor would pass on
            // every mandate there will ever be. Refused here rather than trusted
            // to the fixture test, which is the other consumer's guard.
            "fixture has an EMPTY anchor, which would pass vacuously"
          : !raw.includes(s.anchor)
            ? `defining sentence reworded — anchor not found verbatim: ${JSON.stringify(s.anchor)}`
            : count !== s.expectCount
              ? `occurs ${count}x, fixture pins ${s.expectCount}x`
              : null;
    return { name: s.name, phrase: s.phrase, count, why };
  });
};

if (import.meta.main) {
  const path =
    process.env.SKILLS_CLAUDE_MD ?? join(homedir(), ".claude", "skills", "global", "CLAUDE.md");

  if (!existsSync(path)) {
    console.log(`skipped: no skills checkout at ${path} (set SKILLS_CLAUDE_MD to point at one)`);
    process.exit(0);
  }

  console.log(`markers v${PIPELINE_MARKERS_VERSION}, pinned at ${PIPELINE_MARKERS_SOURCE}`);
  console.log(`mandate: ${path}`);
  const results = checkShapes(readFileSync(path, "utf8"), gateShapes.shapes);
  for (const r of results) {
    console.log(
      `  ${r.why === null ? "ok  " : "FAIL"}  ${JSON.stringify(r.phrase)} ${r.count}x  — ${r.name}` +
        (r.why === null ? "" : `\n          ${r.why}`),
    );
  }

  const problems = results.filter((r) => r.why !== null);
  const phrases = new Set(gateShapes.shapes.map((s) => s.phrase));
  if (problems.length === 0) {
    console.log(
      `\n${gateShapes.shapes.length} mandated shapes over ${phrases.size} distinct phrases: every` +
        ` anchor present, every count as pinned. Contract is current.`,
    );
    process.exit(0);
  }

  console.error(
    `\n${problems.length} mandated shape(s) no longer match the mandate:\n` +
      problems.map((r) => `  - ${r.name}: ${r.why}\n`).join("") +
      `\nA moved COUNT is the ordinary one — read 2026-09-06 over the 13 transitions between\n` +
      `the mandate's 14 revisions, 7 moved at least one count against 3 that reworded a\n` +
      `defining sentence. It means a mention was added or dropped: read what moved, confirm\n` +
      `test/pipeline-markers.test.ts still mints every shape, then re-pin expectCount.\n` +
      `A count that drifted can also be the mandate growing a second spelling of a gate this\n` +
      `parser only knows one of, which is why re-pinning without reading the diff is not the\n` +
      `remedy.\n` +
      `A missing ANCHOR is the rarer one: the wording moved there, and either the rule is\n` +
      `the same (re-pin the anchor on the same terms) or src/pipeline-markers.ts must follow\n` +
      `it and PIPELINE_MARKERS_VERSION must be bumped. Do not "fix" either by editing the\n` +
      `fixture to match a phrase the parser cannot read.`,
  );
  process.exit(1);
}
