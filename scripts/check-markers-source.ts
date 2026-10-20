// Is the marker contract still transcribed from the mandate it claims?
//
// `src/pipeline-markers.ts` parses gate phrases that are WRITTEN DOWN somewhere
// else — claude-skills' `global/CLAUDE.md` (the file `~/.claude/CLAUDE.md`
// symlinks to) and, since skills `398d1f9`, `review-floor/SKILL.md`, which took
// over, verbatim, the defining sentences of every gate form but the review
// floor, the triviality line and the ceremony check, which stayed (the first
// two with a copy in the skill). `global/CLAUDE.md` got new, shorter statements
// of the split check, CI-paused clause and skipped verify pass in their place,
// and each is anchored in both files. A phrase reworded there and not here does
// not fail anything: it silently stops minting, and compliant sessions start
// reading as ledger violations. That is the failure mode this checks for.
//
// THE MANDATE IS `MANDATE_FILES`, and every anchor names the file it lives in.
// Reading only `global/CLAUDE.md` left this check red from 2026-09-21 to
// 2026-09-28 with nine anchors reported as "reworded" when they had moved,
// verbatim, to a file it did not read. So an anchor that is missing from its
// named file is looked up in the other mandate file and then in every other
// `.md` of the checkout that git does not ignore, tracked or not, and the
// failure says where it went: a sentence that moved OUT of `MANDATE_FILES` is a
// named failure, not a rewording. Every failure of a shape is reported, so a
// move never hides a count that drifted beside it.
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
// mandate is "cannot check", never "contract broken". `SKILLS_DIR` overrides
// the checkout root (and is how the CLI is tested). A checkout that exists but
// lacks one of `MANDATE_FILES` FAILS: that is the mandate moving, not absent.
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
//     Anchors run 98-951 characters (at skills b5d0d24) where those labels and fragments ran
//     18-112.
//   * `expectCount` — how many times the phrase occurs across ALL of
//     `MANDATE_FILES`, counted case-insensitively (the mandate writes `review floor` inline in a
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
// And the count reads ONE spelling per phrase: a second spelling of a gate that
// does not contain the phrase (`split-check`, `the PR-split review`) adds no
// occurrence, so a mandate that grows one leaves every count where it was —
// and the parser cannot read that spelling either.
// It is a tripwire on the defining sentences plus a checksum on the rest, not a
// diff of the mandate.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import gateShapes from "../test/fixtures/gate-shapes.json";
import { PIPELINE_MARKERS_SOURCE, PIPELINE_MARKERS_VERSION } from "../src/pipeline-markers";

/**
 * The files, relative to the skills checkout, that together are the mandate.
 * `fable-orchestrate/SKILL.md` since v21: the rebuild check is defined there
 * and nowhere else.
 */
export const MANDATE_FILES = ["global/CLAUDE.md", "review-floor/SKILL.md", "fable-orchestrate/SKILL.md"] as const;

/**
 * Files that RESTATE a rule the ledger reads but do not define it: the
 * pipeline skill, the squash gate and the three agent definitions a fix round
 * dispatches (markers v28 fix round 2 batch 3). A clause may name one; a
 * shape's anchors and counts never do, so `expectCount` still counts the
 * mandate alone. Before this list, the batch clause of ship-pr's stop rule, the
 * squash gate's cap and the implementer's S ≥ 1 could each be reverted with
 * this check exiting 0.
 */
export const RULE_FILES = [
  "ship-pr/SKILL.md",
  "squash-pr-message/SKILL.md",
  "agents/opus-implementer.md",
  "agents/code-reviewer.md",
  "agents/opus-finder.md",
  // opencode's reviewer agents and its review-floor page (markers v35, D6).
  "opencode/agents/code-reviewer.md",
  "opencode/agents/opus-finder.md",
  "opencode/review-floor.md",
] as const;

/** Every file the checker reads: the mandate, then the files that restate it. */
export const READ_FILES = [...MANDATE_FILES, ...RULE_FILES] as const;

/** One file's copy of a defining sentence. A rule stated in both files has two. */
export type Anchor = { file: string; text: string };

/** The mandate-side half of a `gate-shapes.json` entry — the only half read here. */
export type GateShape = { name: string; phrase: string; anchors: Anchor[]; expectCount: number };

/** One shape's verdict. `why === null` is the pass. */
export type ShapeCheck = { name: string; phrase: string; count: number; why: string | null };

/** Path → content. `mandate` holds `MANDATE_FILES`; `elsewhere` every other `.md`. */
export type Files = Readonly<Record<string, string>>;

/**
 * OCCURRENCES, not matching lines — the campaign-form bullet alone says `closing
 * gate` five times, so a line count would pin 1 and never move. The empty-needle
 * guard is against a fixture with a blank `phrase`: `split("")` counts
 * characters.
 */
export const occurrences = (haystack: string, needle: string): number =>
  needle === "" ? 0 : haystack.split(needle).length - 1;

/**
 * WHITESPACE RUNS READ AS ONE SPACE, on both readings and on both sides (markers
 * v21 fix round 1). `fable-orchestrate/SKILL.md` is hard-wrapped at ~78
 * columns where the other two mandate files are not, so its rebuild-check
 * sentence carried `\n  ` inside the anchor, and a re-flow of that paragraph —
 * a change to no word of the mandate — would have failed the check as a
 * rewording. The count leg was blind the other way: `rebuild\n  check:` is a
 * mention `occurrences` could not see, so every count over that file read low.
 * Normalizing changes no word a phrase or an anchor can match, only where a
 * line may break.
 */
export const normalizeWhitespace = (s: string): string => s.replace(/\s+/g, " ");
const normalizeFiles = (files: Files): Record<string, string> =>
  Object.fromEntries(Object.entries(files).map(([f, t]) => [f, normalizeWhitespace(t)]));

/**
 * Why one anchor fails, or null. Checked in order: unread file, empty, present,
 * moved out, moved within, missing.
 *
 * `twins` are the files this SHAPE anchors with the same text. A rule stated
 * in both files (the review floor, the triviality line) has two identical
 * anchors, and the other file's copy is that anchor being present, not the
 * missing sentence's new home. Read as a destination, a DELETED global
 * sentence reported as "MOVED from global/CLAUDE.md to review-floor/SKILL.md",
 * and its remedy, re-pinning `file`, unpinned the always-loaded copy.
 */
const anchorProblem = (
  a: Anchor,
  twins: ReadonlySet<string>,
  mandate: Files,
  elsewhere: Files,
  readList = "MANDATE_FILES",
): string | null => {
  if (!(a.file in mandate))
    return `anchor names ${a.file}, which is not one of ${readList} — the checker does not read it`;
  // `"anything".includes("")` is true, so an empty anchor would pass vacuously
  // on every mandate there will ever be.
  if (a.text === "") return `fixture has an EMPTY anchor for ${a.file}, which would pass vacuously`;
  if (mandate[a.file]!.includes(a.text)) return null;
  const missing = `anchor not found verbatim in ${a.file} (reworded or deleted): ${JSON.stringify(a.text)}`;
  // A twin still stands: the sentence was deleted from this file, whatever
  // other files happen to quote it.
  if ([...twins].some((f) => mandate[f]?.includes(a.text))) return missing;
  // Outside first: a sentence that left its file for an unread one is the
  // failure to name even when another mandate file also quotes it.
  const outside = Object.keys(elsewhere).filter((f) => elsewhere[f]!.includes(a.text));
  if (outside.length > 0)
    return (
      `anchor MOVED out of the mandate, to ${outside.join(", ")}, which this check does not read — ` +
      `add that file to ${readList}`
    );
  const within = Object.keys(mandate).filter((f) => mandate[f]!.includes(a.text));
  if (within.length > 0)
    return `anchor MOVED from ${a.file} to ${within.join(", ")} — re-pin its \`file\``;
  return missing;
};

/**
 * THE CHECK ITSELF, exported so `test/check-markers-source.test.ts` can run it
 * against a mandate written in the test. Nothing else in `make test` reaches
 * this file — the CLI below needs a skills checkout, which CI does not have —
 * so without that test each leg here could be deleted green.
 *
 * EVERY failure of a shape is reported, joined with `; `. A MOVED anchor used
 * to outrank everything, which hid the count drifting beside it and the
 * shape's other anchors failing. It still replaces GONE: a phrase whose every
 * mention left with its moved sentence counts 0, and "gone" is the wrong
 * remedy for "moved", so the count is then reported as a number.
 */
export const checkShapes = (
  rawMandate: Files,
  shapes: readonly GateShape[],
  rawElsewhere: Files = {},
): ShapeCheck[] => {
  const mandate = normalizeFiles(rawMandate);
  const elsewhere = normalizeFiles(rawElsewhere);
  const lowered = Object.values(mandate).join(" ").toLowerCase();
  return shapes.map((s) => {
    const count = occurrences(lowered, normalizeWhitespace(s.phrase).toLowerCase());
    const problems: string[] = [];
    if (s.anchors.length === 0) problems.push("fixture has NO anchors, which would pass vacuously");
    for (const raw of s.anchors) {
      const a = { file: raw.file, text: normalizeWhitespace(raw.text) };
      const twins = new Set(
        s.anchors.filter((b) => b !== raw && normalizeWhitespace(b.text) === a.text).map((b) => b.file),
      );
      const why = anchorProblem(a, twins, mandate, elsewhere);
      if (why !== null) problems.push(why);
    }
    const moved = problems.some((p) => p.startsWith("anchor MOVED"));
    if (count === 0 && !moved) problems.unshift("GONE from the mandate");
    else if (count !== s.expectCount) problems.push(`occurs ${count}x, fixture pins ${s.expectCount}x`);
    return { name: s.name, phrase: s.phrase, count, why: problems.length === 0 ? null : problems.join("; ") };
  });
};

/**
 * A CLAUSE the mandate, or one of `RULE_FILES`, states that is not a gate phrase (markers v24 fix round
 * 1): the verify brief's verdict asks for one D and one I, with an inert or
 * partial remedy counted in I. Its numbers feed the verify line the ledger
 * parses, so deleting or flipping it changes what `D` and `I` mean. Checked
 * verbatim, like an anchor; it has no phrase to count.
 */
export type Clause = { name: string; file: string; text: string };

export const checkClauses = (
  rawMandate: Files,
  clauses: readonly Clause[],
  rawElsewhere: Files = {},
): { name: string; why: string | null }[] => {
  const mandate = normalizeFiles(rawMandate);
  // A file the clauses read is never where a clause moved OUT to.
  const elsewhere = normalizeFiles(Object.fromEntries(Object.entries(rawElsewhere).filter(([f]) => !(f in mandate))));
  return clauses.map((c) => ({
    name: c.name,
    why: anchorProblem(
      { file: c.file, text: normalizeWhitespace(c.text) },
      new Set(),
      mandate,
      elsewhere,
      "MANDATE_FILES or RULE_FILES",
    ),
  }));
};

/**
 * Every `.md` in the checkout outside `MANDATE_FILES` (`RULE_FILES` included), read only to say where a
 * missing anchor went. Where the checkout is a git repo: tracked files AND
 * untracked ones git does not ignore, because a sentence moved into a new file
 * sits in an untracked file until the move is committed, and reading tracked
 * files alone reported that move as GONE. Ignored files stay out. A glob
 * otherwise (a temp checkout that is not a repo).
 */
export const readElsewhere = (root: string): Record<string, string> => {
  const ls = (...args: string[]) => Bun.spawnSync(["git", "-C", root, "ls-files", "-z", ...args, "--", "*.md"]);
  const tracked = ls();
  const untracked = ls("--others", "--exclude-standard");
  const paths =
    tracked.exitCode === 0 && untracked.exitCode === 0
      ? [tracked, untracked].flatMap((p) => p.stdout.toString().split("\0").filter(Boolean))
      : [...new Bun.Glob("**/*.md").scanSync({ cwd: root })];
  const out: Record<string, string> = {};
  for (const p of paths) {
    if ((MANDATE_FILES as readonly string[]).includes(p)) continue;
    try {
      out[p] = readFileSync(join(root, p), "utf8");
    } catch {
      // A tracked file deleted in the working tree has nothing to say.
    }
  }
  return out;
};

if (import.meta.main) {
  const root = process.env.SKILLS_DIR ?? join(homedir(), ".claude", "skills");

  if (!existsSync(root)) {
    console.log(`skipped: no skills checkout at ${root} (set SKILLS_DIR to point at one)`);
    process.exit(0);
  }
  const missing = READ_FILES.filter((f) => !existsSync(join(root, f)));
  if (missing.length > 0) {
    console.error(
      `skills file(s) missing from ${root}: ${missing.join(", ")}\n` +
        `The checkout exists but lacks them. Either it predates the skills commit\n` +
        `PIPELINE_MARKERS_SOURCE pins (${PIPELINE_MARKERS_SOURCE}): pull it, or point SKILLS_DIR at\n` +
        `a checkout of the branch that adds them until that branch lands. Or the mandate moved:\n` +
        `find where the defining sentences went and update MANDATE_FILES or RULE_FILES.`,
    );
    process.exit(1);
  }

  console.log(`markers v${PIPELINE_MARKERS_VERSION}, pinned at ${PIPELINE_MARKERS_SOURCE}`);
  console.log(`mandate: ${MANDATE_FILES.map((f) => join(root, f)).join(" + ")}`);
  const mandate = Object.fromEntries(MANDATE_FILES.map((f) => [f, readFileSync(join(root, f), "utf8")]));
  let results = checkShapes(mandate, gateShapes.shapes);
  if (results.some((r) => r.why !== null))
    results = checkShapes(mandate, gateShapes.shapes, readElsewhere(root));
  for (const r of results) {
    console.log(
      `  ${r.why === null ? "ok  " : "FAIL"}  ${JSON.stringify(r.phrase)} ${r.count}x  — ${r.name}` +
        (r.why === null ? "" : `\n          ${r.why}`),
    );
  }
  console.log(`rules: ${RULE_FILES.map((f) => join(root, f)).join(" + ")} (clauses only)`);
  const rules = Object.fromEntries(RULE_FILES.map((f) => [f, readFileSync(join(root, f), "utf8")]));
  const clauses = checkClauses({ ...mandate, ...rules }, gateShapes.clauses, readElsewhere(root));
  for (const c of clauses)
    console.log(`  ${c.why === null ? "ok  " : "FAIL"}  clause — ${c.name}` + (c.why === null ? "" : `\n          ${c.why}`));

  const problems = [...results, ...clauses].filter((r) => r.why !== null);
  const phrases = new Set(gateShapes.shapes.map((s) => s.phrase));
  if (problems.length === 0) {
    console.log(
      `\n${gateShapes.shapes.length} mandated shapes over ${phrases.size} distinct phrases and` +
        ` ${clauses.length} clause(s): every anchor present in its file, every count as pinned.` +
        ` Contract is current.`,
    );
    process.exit(0);
  }
  console.error(
    `\n${problems.length} mandated shape(s) or clause(s) no longer match the mandate:\n` +
      problems.map((r) => `  - ${r.name}: ${r.why}\n`).join("") +
      `\nA moved COUNT is the ordinary one — read 2026-09-06 over the 13 transitions between\n` +
      `the mandate's 14 revisions, 7 moved at least one count against 3 that reworded a\n` +
      `defining sentence. It means a mention was added or dropped: read what moved, confirm\n` +
      `test/pipeline-markers.test.ts still mints every shape, then re-pin expectCount.\n` +
      `A count that drifted can also be the mandate growing a second spelling of a gate this\n` +
      `parser only knows one of, which is why re-pinning without reading the diff is not the\n` +
      `remedy.\n` +
      `A MOVED anchor is text that is still verbatim, in another file: re-pin its \`file\`, or,\n` +
      `when the file is outside the mandate, add it to MANDATE_FILES and re-pin the counts.\n` +
      `A missing ANCHOR is the rarer one: the wording moved there, and either the rule is\n` +
      `the same (re-pin the anchor on the same terms) or src/pipeline-markers.ts must follow\n` +
      `it and PIPELINE_MARKERS_VERSION must be bumped. Do not "fix" either by editing the\n` +
      `fixture to match a phrase the parser cannot read.`,
  );
  process.exit(1);
}
