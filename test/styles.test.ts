import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stylesheet } from "../src/styles";

/**
 * STRUCTURAL guards on the extracted stylesheet, and the reason they are not
 * "does it parse".
 *
 * CSS mandates ERROR RECOVERY: a parser that meets an unbalanced brace does not
 * reject the sheet, it resynchronises and keeps going. What it recovers INTO is
 * the thing worth guarding, and — MEASURED on Bun 1.3.14, not assumed — it is
 * two different failures depending on the mutation:
 *
 *  - DELETING a style rule's `}` mid-sheet: Bun.build HARD-FAILS (`BuildMessage:
 *    Unknown at-rule @keyframes`, because the next `@keyframes` is now read
 *    inside a style rule). Bun does NOT quietly re-scope here — the earlier
 *    claim in this file that "every current minifier implements nesting error
 *    recovery" was wrong and is retracted. The build failure is the catch.
 *    (Deleting an AT-RULE's `}` instead builds CLEAN — everything after it is
 *    legal inside an `@media` — and is caught by the brace count and the
 *    indentation check, not by the build. Both measured.)
 *  - MOVING a `}` while the count stays balanced: the sheet parses clean and the
 *    rules between the old and new position are silently RE-SCOPED — swallowed
 *    into the preceding block. This is the quiet one.
 *
 * MEASURED on this sheet (2026-08-10, 667 unique selectors, 765 declared
 * instances, 718 blocks of which 21 are at-rules — re-counted in the phone
 * campaign PR 5 fix round, which added ~17 blocks of its own; the record before
 * it (640/736/692) was one PR behind, and the one before that three. These are
 * the SIZE of the population the mutations below
 * were run against, not thresholds: nothing fails when they move, which is
 * exactly why they go stale, so re-count them whenever this header is edited):
 *  - an early or middle STYLE RULE `}` DELETED -> Bun.build fails; every
 *    selector goes missing. Caught by the round-trip (and by three others).
 *  - the very LAST `}` deleted     -> the block is auto-closed at EOF, the
 *    output is byte-identical, and NO parser-based check can see it. Caught
 *    only by the brace count.
 *  - an at-rule's `}` MOVED DOWN past following rules -> everything balances,
 *    the sheet stays flat, every selector still exists, and the rules have
 *    silently joined the @media block. Caught only by the INDENTATION check,
 *    for the reason in the next paragraph. Before that check this mutation left
 *    the whole suite green (2347 pass, 0 fail).
 *
 * WHAT THESE CHECKS CANNOT SEE, stated plainly because the round-trip looks
 * stronger than it is:
 *  - The round-trip is SELF-REFERENTIAL. The "source" selector set is computed
 *    from the same (possibly already-broken) sheet the build consumes, so any
 *    breakage BOTH sides agree about is invisible to it. Two verified cases: a
 *    rule DELETED outright (removing `.series-hit { fill: transparent; }` leaves
 *    this file all green) and a rule re-scoped by a moved `}` (the source walk
 *    puts it inside the @media too, so both keys match). The round-trip catches
 *    loss introduced BY THE PARSE, not loss already committed in the source —
 *    which is why the indentation check exists and does not read the braces.
 *  - A dropped semicolon and a misspelled property still pass everything here —
 *    see test/stylesheet.test.ts, which keeps the content-level guards and
 *    establishes that limit by mutation.
 * None of it replaces loading the page.
 */

/** Comments blanked the way a CSS parser removes them — string-aware, since a
 *  `/*` inside `content: "…"` is not a comment opener. Blanked rather than
 *  deleted: every character keeps its offset and every newline survives, so the
 *  walk below can still say which line and which column a prelude starts on.
 *  (A space also keeps `a/**\/b` from becoming `ab`.) */
function stripComments(css: string): string {
  let out = "";
  let i = 0;
  while (i < css.length) {
    if (css.startsWith("/*", i)) {
      const end = css.indexOf("*/", i + 2);
      const stop = end < 0 ? css.length : end + 2;
      for (; i < stop; i++) out += css[i] === "\n" ? "\n" : " ";
      continue;
    }
    const ch = css[i]!;
    if (ch === '"' || ch === "'") {
      out += ch;
      i++;
      while (i < css.length && css[i] !== ch) {
        if (css[i] === "\\") {
          out += css[i];
          i++;
        }
        if (i < css.length) {
          out += css[i];
          i++;
        }
      }
      out += ch;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * One normal form for both sides of the round-trip, because the minifier
 * rewrites selectors without changing what they match, and comparing raw text
 * would report those rewrites as breakage:
 *   `a > b`                    -> `a>b`      (combinator spacing)
 *   `::before`                 -> `:before`  (legacy pseudo-element spelling)
 *   `[aria-pressed="true"]`    -> `[aria-pressed=true]` (needless quotes)
 * All three are applied to SOURCE and OUTPUT alike, so the comparison stays
 * symmetric — it cannot pass by normalising a real difference away on one side
 * only. Before these three, 24 of 616 selectors reported false-missing.
 *
 * These three rewrites are BUN-VERSION-SPECIFIC (measured on 1.3.14). A future
 * bundler that normalises something else will show up as false-missing
 * selectors here, not as a silent pass — add the rewrite then, with a
 * measurement.
 */
const normalize = (sel: string): string =>
  sel
    .replace(/["']/g, "")
    .replace(/::/g, ":")
    .replace(/\s*([>+~])\s*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();

/** The same job for an at-rule's prelude, which the minifier squeezes too
 *  (`@media (max-width: 820px)` -> `@media (max-width:820px)`). It is only ever
 *  compared against another prelude, so any normal form works as long as both
 *  sides get it. */
const normalizeAt = (prelude: string): string =>
  prelude
    .replace(/\s*:\s*/g, ":")
    .replace(/\s*,\s*/g, ",")
    .replace(/\s+/g, " ")
    .trim();

/** `from`, `to`, `50%` — the preludes inside `@keyframes`, which are steps and
 *  not selectors, and would otherwise be compared as if they were. */
const KEYFRAME_STEP = /^(from|to|-?\d+(\.\d+)?%)(\s*,\s*(from|to|-?\d+(\.\d+)?%))*$/;

/**
 * Split a selector list on its TOP-LEVEL commas only. A plain
 * `prelude.split(",")` shreds `:is(a, b)`, `:not(a, b)` and `[data-x="a,b"]`
 * into fragments that match nothing and then report themselves missing. The
 * sheet happens to contain no such comma today, but the guard should not quietly
 * start lying the day one is added.
 *
 * RE-MEASURED, AND OVER SELECTORS THIS TIME: 9 `:not(`, 6 `:has(`, 0 `:is(` /
 * `:where(`, 0 quoted commas — all single-argument. The previous record said 7
 * `:has(` and was counted over the sheet's RAW TEXT, comments included, which is
 * not the population this function walks (the same count over raw text reads 11
 * today). The phone campaign's `.live-row:has(.live-attn-msg)` rule is what
 * moved 4 to 6.
 */
function splitSelectorList(prelude: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < prelude.length; i++) {
    const ch = prelude[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(prelude.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(prelude.slice(start));
  return parts;
}

type Walk = {
  /**
   * Every declared selector, keyed as `<at-rule chain> | <normalized selector>`
   * so that WHERE a selector lives is part of its identity: a rule that the
   * PARSE moves from the top level into an `@media` (or between two `@media`s)
   * changes its key and reports missing, where a bare selector set would not
   * notice. It does NOT catch a rule the SOURCE already put in the wrong block
   * — both sides are walked the same way and agree; that is the indentation
   * check's job.
   */
  keys: string[];
  /** The same selectors, un-normalized, to check normalization collides with nothing. */
  raw: string[];
  /** Preludes of rules opened INSIDE another rule (nesting), with their parent. */
  nested: string[];
  /** Preludes containing `&`, the other spelling of nesting. */
  ampersands: string[];
  /**
   * Blocks whose INDENTATION disagrees with their BRACE DEPTH — the one signal
   * in the sheet that is independent of the braces, and therefore the only
   * thing that can catch a `}` in the wrong place. See the test.
   */
  misindented: string[];
  braceDepth: number;
  unmatchedClose: boolean;
};

/**
 * Walks the sheet once and reports everything the tests below need.
 *
 * DELIBERATELY DEPTH-INDEPENDENT for the selector keys: it collects preludes at
 * every depth rather than only at the top level. That is the difference between
 * a guard that works and one that looks like it does. If the source side were
 * gathered "top-level only", a deleted brace would push the following rules to
 * depth 1 on the SOURCE side too — they would drop out of both sets at once and
 * the comparison would happily pass on the broken sheet.
 */
function walk(css: string): Walk {
  const src = stripComments(css);
  const keys: string[] = [];
  const raw: string[] = [];
  const nested: string[] = [];
  const ampersands: string[] = [];
  const misindented: string[] = [];
  const stack: { at: boolean; prelude: string }[] = [];
  let unmatchedClose = false;
  let start = 0;
  let inStr: string | null = null;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (inStr) {
      if (ch === "\\") i++;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      continue;
    }
    if (ch === "{") {
      const region = src.slice(start, i);
      const prelude = region.trim();
      // Where the prelude begins, in the source text — offsets are intact
      // because stripComments blanks rather than deletes.
      const at0 = start + region.indexOf(prelude.charAt(0));
      const lineStart = src.lastIndexOf("\n", at0 - 1) + 1;
      // Only blocks that OPEN a line carry indentation evidence; a one-line
      // `@media (…) { .x { … } }` legitimately has its inner rule mid-line.
      if (prelude && src.slice(lineStart, at0).trim() === "") {
        const expected = 2 + 2 * stack.length;
        if (at0 - lineStart !== expected) {
          misindented.push(`${prelude.slice(0, 60)} @ indent ${at0 - lineStart}, want ${expected}`);
        }
      }
      start = i + 1;
      const isAtRule = prelude.startsWith("@");
      // `@media`/`@supports` legitimately wrap rules; a bare selector does not.
      if (!isAtRule && stack.some((f) => !f.at)) nested.push(prelude);
      stack.push({ at: isAtRule, prelude: isAtRule ? normalizeAt(prelude) : prelude });
      if (!prelude || isAtRule || KEYFRAME_STEP.test(prelude)) continue;
      if (prelude.includes("&")) ampersands.push(prelude);
      const chain = stack
        .filter((f) => f.at)
        .map((f) => f.prelude)
        .join(" && ");
      for (const one of splitSelectorList(prelude)) {
        const n = normalize(one);
        if (n) {
          keys.push(`${chain} | ${n}`);
          raw.push(one.trim());
        }
      }
      continue;
    }
    if (ch === "}") {
      if (stack.length === 0) unmatchedClose = true;
      else stack.pop();
      start = i + 1;
      continue;
    }
    // A declaration ends here, so the next prelude starts after it.
    if (ch === ";") start = i + 1;
  }
  return { keys, raw, nested, ampersands, misindented, braceDepth: stack.length, unmatchedClose };
}

const SHEET = walk(stylesheet);

/** `"@media (x) | .a"` -> `".a"`. */
function bareSelector(key: string): string {
  return key.slice(key.indexOf(" | ") + 3);
}

describe("the extracted stylesheet is structurally intact", () => {
  test("braces balance, counted outside strings and comments", () => {
    // The ONLY check that sees a missing final `}`: at EOF the parser closes the
    // block for free and the built output is byte-identical to the healthy one.
    expect(SHEET.unmatchedClose).toBe(false);
    expect(SHEET.braceDepth).toBe(0);
  });

  test("the sheet is flat — no rule is nested inside another rule", () => {
    // The invariant that makes the round-trip below meaningful. THREE tests rest
    // on it, so if the sheet ever legitimately adopts nesting, all three have to
    // be decided together:
    //   1. this check;
    //   2. the round-trip below (re-scoping stops being distinguishable from
    //      intent once nesting is expected);
    //   3. test/server.test.ts's "depth-0 blocks == cssRules.length" invariant,
    //      which counts top-level blocks and would undercount a nested sheet.
    expect(SHEET.nested).toEqual([]);
  });

  test("and uses no `&` selectors", () => {
    expect(SHEET.ampersands).toEqual([]);
  });

  test("indentation agrees with brace depth — the guard for a MOVED `}`", () => {
    // THE ONE CHECK THAT SEES A MISPLACED BRACE. Everything else in this file
    // reads the sheet through its braces, so a `}` moved DOWN past the rules
    // that follow it is invisible to all of them at once: the count still
    // balances, the sheet is still flat, every selector still exists, and the
    // round-trip compares a source side computed from the same moved brace
    // against an output side that agrees with it. Measured: moving the `}` of
    // `@media (max-width: 820px)` past the three `.seg` rules left the entire
    // suite green (2347 pass, 0 fail) — the three rules had silently become
    // phone-only and nothing said so.
    //
    // Indentation is the only evidence in the file that is NOT derived from the
    // braces: it records where the author believed the rule lived. Two spaces
    // per level, 716 of the sheet's 718 blocks open their own line, and on the
    // healthy sheet the two agree exactly. Under the mutation above the three
    // `.seg` rules sit at indent 2 while the walk has them at depth 1.
    //
    // The other two blocks are the legal escape: a one-line
    // `@media (…) { .x { … } }`, whose inner rule does not open a line and so
    // carries no indentation evidence. It is skipped here — and pinned by
    // exact content in the next test, because the skip is otherwise a working
    // bypass of this guard (measured: re-scoping one of them to
    // `@media (…) { } .x { … }` left the full suite green while un-scoping
    // the rule to every viewport).
    //
    // If this fails after a reindent rather than a real break, the fix is to
    // reindent to 2-per-level — not to delete the test, which would take the
    // moved-`}` case back out of the suite.
    expect(SHEET.misindented).toEqual([]);
  });

  test("the mid-line blocks are exactly the two audited ones", () => {
    // The indentation guard above cannot see a rule that does not open its own
    // line, so every mid-line block is a hole in the moved-`}` coverage. Pin
    // them by exact content: editing or adding one means updating this list in
    // the same sitting, which is the audit the indentation guard can't do.
    const midline = stripComments(stylesheet)
      .split("\n")
      .filter((l) => /\{[^{}]*\{/.test(l));
    expect(midline).toEqual([
      "  @media (max-width: 1100px) { .row2 { grid-template-columns: 1fr; } }",
      "  @media (min-width: 1101px) { .row-top { min-height: var(--row-top-h, 460px); } }",
    ]);
  });

  test("normalization merges no two distinct selectors", () => {
    // Cheap, and it protects the round-trip's arithmetic: if `.x::before` and a
    // legacy `.x:before` ever both appeared, normalize() would fold them into
    // one key and one of them could then go missing unnoticed. 0 collisions
    // among 765 declared instances today.
    expect(new Set(SHEET.raw).size).toBe(new Set(SHEET.keys.map(bareSelector)).size);
  });

  test("it is not accidentally empty", () => {
    // Cheap, but the round-trip's "every selector survived" is vacuously true
    // for a sheet with no selectors, which is exactly what a botched extraction
    // would produce.
    expect(new Set(SHEET.keys).size).toBeGreaterThan(500);
  });
});

describe("every selector survives a real CSS parse", () => {
  const dirs: string[] = [];
  afterAll(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  test("Bun.build round-trips the sheet with no selector lost or re-scoped", async () => {
    // Bun's bundler parses CSS natively — no new dependency, and it is a real
    // spec parser rather than the regex walk above, so the two disagree in
    // exactly the interesting cases.
    const dir = mkdtempSync(join(tmpdir(), "claude-usage-styles-"));
    dirs.push(dir);
    const file = join(dir, "sheet.css");
    writeFileSync(file, stylesheet);

    const built = await Bun.build({ entrypoints: [file], minify: true, throw: false });
    // ERROR-level only, deliberately: a deleted mid-sheet `}` fails the build
    // here (that is the catch for it), but a future Bun that emits a WARNING for
    // something harmless should not turn this file red.
    expect(built.logs.filter((l) => l.level === "error").map(String)).toEqual([]);
    expect(built.success).toBe(true);

    const output = await built.outputs[0]!.text();
    const survived = new Set(walk(output).keys);

    // SET comparison in one direction only, and on purpose: minification MERGES
    // rules that share a body (`.a{x}.b{x}` -> `.a,.b{x}`), so the output's rule
    // count is not the source's and only "nothing went missing" is a real
    // assertion.
    //
    // Re-scoping BY THE PARSE is caught by the KEY, not by the selector text.
    // Two cases, measured:
    //   - a rule the parse moves into an @media keeps its selector but changes
    //     its at-rule chain -> different key -> missing. (Bun 1.3.14 never does
    //     this: it hard-fails instead. The key is here so a future parser that
    //     recovers quietly is not silently trusted.)
    //   - a rule swallowed into another RULE would surface as `.parent .child`.
    //     That reads as caught, but only for the 580 of 667 selectors declared
    //     exactly once; the other 87 are declared by 2+ rules, so one copy can
    //     be re-scoped while another still supplies the key. The flat-sheet test
    //     above is the real guard for that case — it fails on the nesting
    //     itself, before this comparison runs.
    const missing = [...new Set(SHEET.keys)].filter((key) => !survived.has(key));
    expect(missing).toEqual([]);
  });
});
