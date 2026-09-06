import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { INDEX_HTML } from "../src/server";

/**
 * THE STYLESHEET HAS NO COMPILER. It is a 4,747-line template literal inside a
 * 4,773-line file (`wc -l src/styles.ts`, 2026-09-06), since
 * 2026-08-09 in `src/styles.ts`: `tsc` sees a string and the full suite never
 * renders it, so a malformed rule ships green. That is not hypothetical — the
 * repo's CLAUDE.md records a stylesheet break on 2026-07-31 that `tsc` and 1115
 * tests could not see, and the phone-layout block below was written twice
 * because an orphaned comment tail silently deleted an entire rule while the
 * suite stayed green.
 *
 * IT STILL READS THE SHEET OUT OF `INDEX_HTML`, NOT OUT OF `styles.ts`, AND
 * THAT IS DELIBERATE — it was not repointed when the sheet moved. The division
 * of labour with test/styles.test.ts is:
 *   - test/styles.test.ts imports the MODULE. It guards the sheet's own
 *     structure (braces, flatness, indentation-vs-brace-depth, selector
 *     survival through Bun's CSS parser) and needs nothing but the string.
 *   - this file, and test/server.test.ts, read the sheet AS SERVED. They are
 *     the only coverage of the INTERPOLATION — that
 *     `<style>${stylesheet}</style>` still puts the whole sheet on the page,
 *     with both tags, and that the rules the page depends on survive the trip
 *     through `server.ts`.
 * Repointing either of them at `styles.ts` would delete that coverage, so the
 * `INDEX_HTML` import above stays.
 *
 * These are structural guards, deliberately cheap and deliberately not a
 * substitute for loading the page. They check the two things that have actually
 * gone wrong here: comment delimiters that do not balance (which swallows
 * whatever rule follows), and braces that do not balance (which swallows the
 * rest of the sheet).
 *
 * WHAT THEY DO NOT CATCH, established by mutating the sheet and re-running:
 * a dropped semicolon (which kills the two declarations either side of it) and
 * a misspelled property (`flex-warp`) both pass all of these. CSS ignores a bad
 * declaration silently and so, necessarily, does any guard that is not a full
 * parser plus a renderer. Loading the page is what covers those.
 */
const STYLE = (() => {
  const open = INDEX_HTML.indexOf("<style>");
  const close = INDEX_HTML.indexOf("</style>", open);
  if (open < 0 || close < 0) throw new Error("no <style> block in INDEX_HTML");
  return INDEX_HTML.slice(open + "<style>".length, close);
})();

/** The sheet with comments stripped the way a CSS parser strips them. */
const RULES = STYLE.replace(/\/\*[\s\S]*?\*\//g, "");

function lineOf(index: number): number {
  return STYLE.slice(0, index).split("\n").length;
}

describe("the dashboard stylesheet", () => {
  test("comment delimiters balance, so no rule is swallowed", () => {
    // Walked rather than counted: `/*` inside an open comment is not a nested
    // open, and a stray `*/` outside one is the exact failure this guards.
    let i = 0;
    let open = -1;
    const strays: number[] = [];
    while (i < STYLE.length - 1) {
      const two = STYLE.slice(i, i + 2);
      if (open < 0 && two === "/*") {
        open = i;
        i += 2;
        continue;
      }
      if (open < 0 && two === "*/") strays.push(i);
      if (open >= 0 && two === "*/") {
        open = -1;
        i += 2;
        continue;
      }
      i++;
    }
    expect(strays.map(lineOf)).toEqual([]);
    expect(open >= 0 ? `unclosed comment opened at line ${lineOf(open)}` : "balanced").toBe(
      "balanced",
    );
  });

  test("braces balance, so no block runs past its end", () => {
    let depth = 0;
    let firstNegative = -1;
    for (let i = 0; i < RULES.length; i++) {
      if (RULES[i] === "{") depth++;
      else if (RULES[i] === "}") {
        depth--;
        if (depth < 0 && firstNegative < 0) firstNegative = i;
      }
    }
    expect(firstNegative < 0 ? "no unmatched close" : `unmatched } near ${firstNegative}`).toBe(
      "no unmatched close",
    );
    expect(depth).toBe(0);
  });

  test("no backticks — the whole sheet is one template literal", () => {
    // A backtick here terminates the literal and turns the rest of the page
    // into a syntax error, which IS caught by tsc; the point of asserting it
    // is that the fix is "rewrite the comment", not "escape it".
    expect(STYLE).not.toContain("`");
  });
});

describe("the phone layout (portrait, <= 560px)", () => {
  /** Every `@media (max-width: 560px)` block body, in source order. */
  const phoneBlocks = (() => {
    const out: string[] = [];
    const marker = "@media (max-width: 560px)";
    let from = 0;
    for (;;) {
      const at = RULES.indexOf(marker, from);
      if (at < 0) break;
      let i = RULES.indexOf("{", at);
      let depth = 0;
      const start = i;
      for (; i < RULES.length; i++) {
        if (RULES[i] === "{") depth++;
        else if (RULES[i] === "}" && --depth === 0) break;
      }
      out.push(RULES.slice(start + 1, i));
      from = i;
    }
    return out;
  })();

  test("the live-panel rules exist, as rules and not as prose", () => {
    // The block is what stops a live row rendering as four money columns and
    // no session identity — .live-rail measured 329px inside a 311px row, and
    // squeezed .live-main and .live-marks to width 0. Each selector must be
    // followed by a real declaration block; matching the raw text would have
    // passed while the rules were commented into oblivion.
    const body = phoneBlocks.join("\n");
    const required = [
      ".live-parent, .live-krow", // the row stops being one flex line
      ".live-main", // identity gets its width back
      ".live-main .live-title", // the title gets a line of its own
      ".live-marks",
      ".live-rail", // fractional tracks instead of 44ch of fixed ones
      ".live-attn-msg", // the permission prompt wraps instead of clipping
      ".tabs", // the page fits the viewport at all
      ".hstats",
    ];
    const missing = required.filter((sel) => {
      const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      // The selector must START a selector — after a brace, a comma or the top
      // of the block — and not merely appear inside one. Allowing whitespace
      // before it let ".live-krow .live-rail" satisfy the ".live-rail"
      // requirement, so deleting the rail's own rule passed this guard.
      return !new RegExp("(^|[,{}])\\s*" + esc + "\\s*(?:,[^{}]*)?\\{").test(body);
    });
    expect(missing).toEqual([]);
  });

  test("the collapsed phone card keeps its counter-reset line", () => {
    // The collapsed state hides every note but the verdict; the reset line is
    // the other thing a reader must not have to open the card to see (the
    // prompt to confirm a drop, and the reason the week looks short).
    const body = phoneBlocks.join("\n");
    expect(body).toMatch(/\.limit-note:not\(:has\(\.pace-pill\)\):not\(\.reset-note\)\s*\{\s*display:\s*none/);
  });

  test("no nested @media widens the block back out", () => {
    // NOT a general "nothing escapes to desktop" check, which this cannot be:
    // a rule moved from inside the block to just after its closing brace is
    // balanced, parses fine, and passes every guard in this file. Only the
    // UNBALANCED variant is caught, by the brace test above. What is checked
    // here is narrower and real — that no nested @media re-widens the
    // condition from within.
    // The property this test is named for is established by measurement, not
    // here — and the measurement it used to cite (178/235/329 and 594/408/329 at
    // 852/1440px, "the rail's four fixed tracks") is from before live-row v3 cut
    // the rail to one 12ch track. Current numbers at any width come from
    // scripts/measure-live-row.ts, which drives the running dashboard over CDP;
    // see docs/dashboard.md, which keeps the old figures marked as history.
    for (const body of phoneBlocks) expect(body).not.toContain("@media");
  });

  test("560px is the one phone breakpoint, not a drifting family of them", () => {
    // Six blocks share it today (.sheet-stats, .limits-panel, .sp-palette, the
    // Pipeline page's census grid, the Plans page's facet chips, and the layout
    // above). A seventh written at 600 or 480 would put two phone layouts in
    // play at widths between them, which is the kind of thing only a real
    // device catches — so the count is allowed to grow at THIS width and the
    // width list is not.
    //
    // THE OTHER THREE ARE NOT PHONE WIDTHS and each is one rule's own
    // measurement: 1100 is where the layout's rows stack, 820 is where a session
    // row's metrics drop under its title, and 900 is where the header's window
    // bar starts to wrap (the provider switch is 144px and takes the bar past
    // the viewport below 901 — see the rule's own comment). The list is what
    // stops a fourth phone breakpoint appearing beside 560; a width added here
    // has to come with a measurement in the sheet, which is the whole check.
    const widths = [...RULES.matchAll(/@media\s*\(max-width:\s*(\d+)px\)/g)].map((m) => m[1]);
    expect([...new Set(widths)].sort()).toEqual(["1100", "560", "820", "900"]);
    expect(phoneBlocks.length).toBe(6);
  });

  test("the 900px block declares the wrap it exists for", () => {
    // The width above is pinned by the list; WHAT IS INSIDE IT was not. The
    // block exists for one declaration — `.window-bar { flex-wrap: wrap }` —
    // because the provider switch added 144px to a bar that then took the page
    // past the viewport at 900 and below (document scrollWidth 901 against a
    // 900px client, measured). Delete the declaration and the width list still
    // passes: an empty `@media (max-width: 900px) {}` is a breakpoint that
    // means nothing.
    //
    // A TEXT GUARD, with this file's usual limit (see the header): `flex-warp`
    // would fail here for the right reason only because the string is matched
    // literally, and a dropped semicolon two declarations away still ships
    // green. Loading the page is what covers those.
    const at = RULES.indexOf("@media (max-width: 900px)");
    expect(at).toBeGreaterThan(-1);
    let i = RULES.indexOf("{", at);
    let depth = 0;
    const start = i;
    for (; i < RULES.length; i++) {
      if (RULES[i] === "{") depth++;
      else if (RULES[i] === "}" && --depth === 0) break;
    }
    const body = RULES.slice(start + 1, i);
    expect(/(^|[,{}])\s*\.window-bar\s*\{[^{}]*flex-wrap:\s*wrap/.test(body)).toBe(true);
  });

  test("the JS half of the breakpoint is the sheet's own query, character for character", () => {
    // `PHONE_MEDIA` in src/webshared.ts is what `renderLimits`, both
    // `renderLivePanel` call sites and the twisty's tap-time default all ask
    // `matchMedia`. Its comment has always CLAIMED to be "the JS half" of the
    // rule the test above enforces, and until this fix round nothing tied the
    // two together: retuning the sheet to 600px would have left the script
    // folding fan-outs at 560 and the CSS laying them out at 600, with a 40px
    // band where the panel is drawn one way and behaves the other. That band is
    // exactly the sort of thing only a real device finds.
    //
    // THE SOURCE IS READ AS TEXT, not imported. `webshared.ts` is a browser
    // module; importing it into a test that has no DOM registered is a cost
    // this guard does not need to pay, and the failure it is written against is
    // a LITERAL drifting from a literal.
    const src = readFileSync(new URL("../src/webshared.ts", import.meta.url), "utf8");
    const decl = /const PHONE_MEDIA = "([^"]+)"/.exec(src);
    expect(decl).not.toBeNull();
    const query = decl![1]!;
    // The same shape the block-finder at the top of this describe uses, so the
    // two cannot agree with each other while disagreeing with the sheet.
    expect(RULES).toContain(`@media ${query}`);
    // ONE ASSERTION, ON PURPOSE (fix round). This used to end with a second one —
    // that `query`'s width is in the set of `max-width` widths the sheet
    // declares — under the claim that it stopped the guard being satisfied by
    // adding a SECOND phone query. It could not: the `toContain` above already
    // puts that exact query in the sheet, and the width regex below it matches
    // the very string `toContain` just found, so the set membership was true
    // whenever the line before it passed. THE TEST THAT ACTUALLY CARRIES THE
    // ONE-BREAKPOINT RULE is "560px is the one phone breakpoint, not a drifting
    // family of them" above, which pins the whole width list by equality — a
    // second phone query at 600px fails there, and only there.
  });

  test("the phone rail declares the same track list the desktop rail does", () => {
    // WAS "the rail keeps all four money columns" — rewritten, not deleted, and
    // the rewrite is the point of the test.
    // It shipped asserting FOUR `minmax(` tracks, because the rail was cost /
    // burn / % by reset / ctx. live-row v3 cut the desktop rail to the cost
    // alone — burn and % by reset went into the cost cell's tooltip and the
    // panel head, `% ctx` went beside the age it qualifies — so four is now the
    // wrong number and asserting it would pin a phone to a layout no other width
    // has.
    //
    // THE INVARIANT WAS NEVER "FOUR CELLS". It is #62's: a child row fills
    // exactly the cost cell, so the money reads straight down the panel — which
    // requires the phone block to declare the SAME NUMBER OF TRACKS the desktop
    // rail declares, whatever that number is, and requires it to keep declaring
    // its own (the base rule sizes in `ch` against a viewport that is why this
    // block exists). Both halves are asserted here, and NEITHER count is written
    // down: a literal on either side is the "read, don't write down twice" rule
    // this test states and then broke — it read the desktop count out of the
    // sheet and immediately pinned it to 1, so cutting the rail to one track
    // needed this file edited anyway, which is the drift it exists to catch.
    //
    // ONE TOKENIZER FOR BOTH SIDES, because the two were counted differently:
    // whitespace-split on the desktop (which counts `minmax(0,` and `1fr)` as
    // two tracks) and `minmax(` occurrences on the phone (which cannot see a
    // bare `1fr` at all). Either side could change shape and the comparison
    // would silently stop comparing.
    const tracks = (list: string): string[] => {
      const out: string[] = [];
      let depth = 0;
      let cur = "";
      for (const ch of list.trim()) {
        if (ch === "(") depth++;
        if (ch === ")") depth--;
        if (depth === 0 && /\s/.test(ch)) {
          if (cur) out.push(cur);
          cur = "";
          continue;
        }
        cur += ch;
      }
      if (cur) out.push(cur);
      return out;
    };

    // ANCHORED to a rule that starts a selector — the phone block declares
    // `.live-rail` too, and an unanchored match would happily find `.live-krow
    // .live-rail` or a media-block copy and compare that against itself.
    const desktop = RULES.match(
      /(?:^|[,{}])\s*\.live-rail\s*\{[^}]*grid-template-columns:([^;]*);/,
    );
    expect(desktop).not.toBeNull();
    const desktopTracks = tracks(desktop![1]!);
    expect(desktopTracks.length).toBeGreaterThan(0);

    const rail = phoneBlocks
      .join("\n")
      .match(/(?:^|[,{}])\s*\.live-rail\s*\{[^}]*grid-template-columns:([^;]*);/);
    expect(rail).not.toBeNull();
    expect(tracks(rail![1]!).length).toBe(desktopTracks.length);
    // `minmax(0, …)` on every phone track, not a bare fraction: a grid track has
    // an `auto` minimum, so `1fr` alone refuses to shrink below its content and
    // a long figure widens the row past the screen.
    expect(tracks(rail![1]!).every((t) => t.startsWith("minmax(0,"))).toBe(true);
  });

  // FULL BLEED IS A MATCHED PAIR, and only one of its two halves is visible to
  // every other guard in this file. The panel pulls 12px off each side
  // (`margin-inline: -12px`) and its own children put the same 12px back
  // (`margin-inline: 12px`); half-fired, the rows either sit against the glass
  // or 12px inside 12px, and the selectors all still exist so the required-
  // selector test above stays green either way.
  //
  // NAMED BY DECLARATION, THEREFORE, not by selector — the same shape as the
  // series-head pair further down this file, and for the same reason. The
  // substitution this is really guarding is `margin-inline` -> `padding-inline`,
  // which the sheet's own comment argues against and which no structural check
  // can see: `.live-row` has no padding of its own and `clientWidth` INCLUDES
  // padding, so the one number the phone layout is accepted against
  // (`.live-row` clientWidth, 369px at 393) would read 393 at every inset value
  // and stop moving.
  //
  // AND THE ARMS ARE COMPARED WHOLE, not with `includes`. The first version of
  // these three guards asked whether the selector list CONTAINED a string, and
  // a mutation pass walked straight through it: deleting both panel-level arms
  // of the hairline rule left the fold-ghost arm, whose text contains
  // `.live-row + .live-row` too, and 33 tests stayed green. `includes` is also
  // blind to a rename that EXTENDS a name — `.live-panelz` contains
  // `.live-panel` — and to a descendant selector standing in for a child one.
  // So each arm is normalised and matched as a whole token below.
  const phoneRules = [...phoneBlocks.join("\n").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    sel: m[1]!.trim(),
    body: m[2]!,
  }));

  /**
   * A selector list's arms, one per comma, whitespace-normalised: runs of
   * whitespace collapsed and combinators tightened, so `.a > .b` and `.a>.b`
   * compare equal and a descendant `.a .b` still does not. `RULES` is comment-
   * stripped, so an arm here is a selector and never prose.
   */
  const armsOf = (sel: string): string[] =>
    sel.split(",").map((a) => a.trim().replace(/\s+/g, " ").replace(/\s*([>+~])\s*/g, "$1"));

  /** The arms sitting under `prefix`, with the prefix removed. */
  const under = (arms: string[], prefix: string): string[] =>
    arms.filter((a) => a.startsWith(prefix)).map((a) => a.slice(prefix.length));

  /** The one phone rule carrying `decl` — named by its declaration, as above. */
  const phoneRuleWith = (decl: RegExp, selHint = /./) => {
    const hits = phoneRules.filter((r) => decl.test(r.body) && selHint.test(r.sel));
    expect(hits.length).toBe(1);
    return hits[0]!;
  };

  // The two parents every rule of the set names. BOTH, for both rules, is the
  // half-firing this section is about: `.layout > ` is the unreachable-today
  // mount the sheet names so that a future one cannot get the panel's negative
  // margin without its children's positive one, or vice versa. Deleting all
  // five `.layout > ` arms from the child rule used to leave 33 green.
  const PARENTS = [".row-top>.panel.live-panel", ".layout>.panel.live-panel"];

  // THE BLEED IS EXACTLY THREE RULES, and this assertion is what the hinted
  // lookups below cost if it is not here. Until every panel bled, `-12px` was
  // unique in the whole block and `phoneRuleWith`'s own "exactly one" carried
  // this for free; hinted, each lookup only enforces uniqueness WITHIN its
  // hint, and a further bleed rule under any other selector slips through.
  // That is not hypothetical — a reviewer inserted `details.stats-fold .panel
  // { margin-inline: -12px }` into the phone block and the suite stayed green.
  // The three: the live panel, every other panel, and the stats fold's summary
  // (which is not a panel but heads them, so its hairline has to reach the
  // glass with theirs). A fourth is a decision, not a typo, and it belongs in
  // this list before it belongs in the sheet.
  /**
   * The INLINE (left and right) margin values a rule's body sets, in source
   * order — which is the only part of a margin that can bleed a box past its
   * parent's padding.
   *
   * WHY NOT A REGEX ON THE DECLARATION TEXT. Two rounds of this guard were one,
   * and each of them shipped a hole a reviewer walked through: `margin-inline:
   * -12px` alone missed the `margin-left`/`margin-right` pair, and
   * `margin[a-z-]*:\s*-12px` missed `margin: 0 -12px` — the older and likelier
   * spelling of the same bleed, which bled `.pipe-camp` and `.card` green. It
   * also read `margin: -12px 0`, a purely VERTICAL pull-up, as a bleed, and a
   * guard that fails on the wrong thing gets its selector pinned into the list
   * by whoever hits it, which sanctions a real bleed on that selector later.
   * So the shorthand is unpacked by position instead: 1 value is all four
   * sides, 2 and 3 put the inline pair second, 4 is top/right/bottom/left.
   *
   * KNOWN LIMIT, stated rather than papered over: a value reached through a
   * custom property (`margin-inline: var(--x)`) is invisible here, and so is
   * anything outside a literal `@media (max-width: 560px)` block — the whole
   * file's extractor takes that header verbatim (see `phoneBlocks`), and a
   * bleed added to the 820px or 1100px block would apply on a phone unseen.
   */
  const inlineMargins = (body: string): string[] => {
    const out: string[] = [];
    for (const m of body.matchAll(
      /(?:^|;)\s*(margin(?:-inline(?:-start|-end)?|-left|-right)?)\s*:\s*([^;}]+)/g,
    )) {
      const prop = m[1]!;
      const vals = m[2]!.trim().split(/\s+/);
      if (prop === "margin") {
        if (vals.length === 1) out.push(vals[0]!);
        else if (vals.length < 4) out.push(vals[1]!);
        else out.push(vals[1]!, vals[3]!);
      } else if (prop === "margin-inline") {
        out.push(vals[0]!, vals[1] ?? vals[0]!);
      } else {
        out.push(vals[0]!);
      }
    }
    return out;
  };

  test("nothing else in the phone block bleeds", () => {
    // EVERY ARM OF EVERY BLEEDING RULE, through `armsOf` like the rest of this
    // file — the first draft of this test read `sel.split(",")[0]`, and a
    // reviewer bled `.pipe-camp` and `.card` by hanging them off the stats
    // fold rule as extra arms, with this file's 65 tests still green: every
    // campaign card and stat tile full-bleed, the two exclusions above
    // defeated from a rule that never names them.
    // Normalised and sorted for the same reason its neighbours are: an arm
    // reorder and a tightened `>` are edits with no behaviour, and a guard
    // that fails on them is a guard people learn to edit around.
    // ANY negative inline margin, not `-12px` specifically: the magnitude is
    // this sheet's business, and `-13px` is as much a bleed as `-12px`.
    const bleeds = phoneRules.filter((r) =>
      inlineMargins(r.body).some((v) => v.startsWith("-")),
    );
    expect(bleeds.flatMap((r) => armsOf(r.sel)).sort()).toEqual([
      ".layout>.panel.live-panel",
      ".row-top>.panel.live-panel",
      "details.stats-fold>summary",
      "main .panel:not(.live-panel):not(.pipe-camp):not(.panel-expanded)",
    ]);
  });

  test("the live panel full-bleeds with a NEGATIVE margin-inline, under both parents", () => {
    // `-12px` cannot be matched by the positive pattern below and vice versa:
    // `\s*` cannot step over the minus sign. The hint is only how the rule is
    // FOUND: since every panel bleeds, `-12px` alone matches three rules (the
    // test above enumerates them), and this is the one that names the parents
    // the matched pair depends on. Hinted on the
    // COMPOUND `.panel.live-panel`, which the other rule cannot contain (it
    // spells the exclusion `.panel:not(.live-panel)`) — an arm-order hint
    // would fail opaquely on the reorder the sorted assertion below allows.
    const rule = phoneRuleWith(/margin-inline:\s*-12px/, /\.panel\.live-panel/);
    // Exact and complete: these two arms, nothing else. A third parent here
    // without a third parent below is the half-fire in its other direction.
    expect(armsOf(rule.sel).sort()).toEqual([...PARENTS].sort());
  });

  test("and its own children put the same 12px back, as margin, under both parents", () => {
    const rule = phoneRuleWith(/margin-inline:\s*12px/);
    const arms = armsOf(rule.sel);
    const [rowTop, layout] = PARENTS.map((p) => under(arms, p + ">"));
    // PARITY, not a list: which children get the 12px back is the sheet's to
    // decide, but the two parents must hand it back to the SAME set — that is
    // what makes the pair a pair. `.live-row` and `.live-fold` are spelled out
    // because they are the two the accepted measurement is taken on.
    expect(rowTop!.length).toBeGreaterThan(0);
    expect(rowTop!.sort()).toEqual(layout!.sort());
    expect(rowTop).toContain(".live-row");
    expect(rowTop).toContain(".live-fold");
    // AND THE REAPER REPORT, BY NAME (fix round). Parity is symmetric, so
    // deleting BOTH arms of a child leaves the two lists equal and this test
    // green — which is exactly what happened to this one: the tapped-open report
    // is a panel child appended by `renderLivePanel`, it ran to the glass under a
    // host header inset 12px, and only the screenshot pass saw it. Membership is
    // the assertion that survives a symmetric deletion.
    expect(rowTop).toContain(".live-reaper-full");
    // No unparented arm: a bare `.live-panel > .live-row` would inset the
    // children of a panel that never full-bled, which is the sheet's own
    // argument for spelling the parents out.
    expect(arms.length).toBe(rowTop!.length + layout!.length);
  });

  test("consecutive rows separate with a hairline once the card is gone", () => {
    // The third rule of the set, and the one whose absence is a LOOK rather
    // than a layout: `.live-row`'s only base declaration is a border-radius, so
    // with the panel's card dropped the rows separate by hover fill alone —
    // which a phone has no pointer for.
    // The selector hint is only how the rule is FOUND — the phone blocks hold a
    // second `border-top: 1px solid var(--border)` (the limits strip's divider)
    // — and every assertion below is on whole arms.
    const rule = phoneRuleWith(/border-top:\s*1px solid var\(--border\)/, /\.live-row/);
    const arms = armsOf(rule.sel);
    for (const parent of PARENTS) {
      // THREE SEAMS, ASSERTED SEPARATELY, because they are three different
      // absences: two rows in the same list, the last row against the idle
      // fold, and the fold's own ghosts. Any one of them can be deleted alone.
      expect(arms).toContain(`${parent}>.live-row+.live-row`);
      expect(arms).toContain(`${parent}>.live-row+.live-fold`);
      expect(arms).toContain(`${parent} .live-fold>.live-row+.live-row`);
    }
    // AND THE RADIUS GOES TO 0 WITH IT. Not tidying and not inferable from the
    // border: `.live-row`'s 6px radius shapes nothing until the box has a
    // border, and then Chrome curls the hairline down 6px at each end into the
    // corner of a card that is not there. Seen on the page; likeliest deletion.
    expect(rule.body).toMatch(/border-radius:\s*0/);
  });

  test("and every other panel bleeds too, at a specificity that beats the row rules", () => {
    // The companion rule: same three declarations, no children to inset. Found
    // by the arm that is NOT the live panel's.
    const rule = phoneRuleWith(/margin-inline:\s*-12px/, /^main /);
    // ONE ARM, EXACTLY THIS ONE, and no other guard in this file can see it:
    //   * the three `:not()`s are the panels that must NOT bleed — the live
    //     one (it has its own pair, above), the pipeline's campaign cards (the
    //     box is the item boundary) and an expanded panel (`position: fixed`,
    //     where a margin moves the modal off its inset). They are also what
    //     WINS the cascade: `:not()` carries its argument's specificity, so
    //     they alone are (0,4,0), past `.row-top > .panel, .row2 > .panel
    //     { margin: 0 }` (0,2,0), which a bare `.panel` would lose to;
    //   * `main ` is scope, not specificity (measured: stripping it changes
    //     nothing that renders) — it keeps the bleed off the first `.panel`
    //     something mounts outside `<main>`, the way the palette and the agent
    //     sheet already mount on `<body>`.
    expect(armsOf(rule.sel)).toEqual([
      "main .panel:not(.live-panel):not(.pipe-camp):not(.panel-expanded)",
    ]);
    expect(rule.body).toMatch(/border-inline:\s*0/);
    expect(rule.body).toMatch(/border-radius:\s*0/);
    // AND NO `padding-inline: 0`: that is the live panel's extra step, and it
    // is paid for by the child rule that hands the 12px back. Here it would
    // put every panel's text against the glass.
    expect(rule.body).not.toMatch(/padding-inline/);
  });

  // THE HEADER'S ARRANGEMENT IS A MEASUREMENT, and none of these three rules
  // can be seen by any other guard in this file: delete any one of them and the
  // sheet still parses, every selector still exists, and the header silently
  // grows a line — 42px for the title, 36px for the pills' row, and the phone
  // campaign's whole A1 gate (chrome above the first live row) is spent on it.
  // The numbers below were measured at 393x852 against the corpus
  // scripts/measure-live-row.ts injects: 212px of header before PR 5, 90px
  // after, first live row 315px -> 179px.
  test("the app's own name is hidden at phone width, not just unstyled", () => {
    // `.htitle` is a class on a div in INDEX_HTML that exists ONLY so these rules
    // have something to name — pinned on the HTML side too, one assertion down,
    // because a rename there makes both of them silently inert.
    const rule = phoneRules.find((r) => armsOf(r.sel).includes(".htitle h1"));
    expect(rule).toBeDefined();
    expect(rule!.body).toMatch(/display:\s*none/);
    expect(INDEX_HTML).toContain('class="htitle"');
  });

  test("…but the CAPTION only on the overview, so a session keeps its host", () => {
    // THE FIX ROUND'S CORRECTION, and the reason the rule above names the `h1`.
    // `#sub` is the overview's `mini · updated 2m ago` on ONE route and the
    // page's own identity on the other three — `claude-usage · mini` on a
    // session, where it is the ONLY place the host is printed. Hiding the whole
    // group took mini/macpro off the phone entirely, on a dashboard whose
    // per-host split is an invariant.
    // BOTH HALVES ARE ASSERTED: the arm (a rule that hid `.htitle` unscoped
    // would take the caption back off every route) and the declaration.
    const rule = phoneRules.find((r) => armsOf(r.sel).includes("body.route-overview .htitle"));
    expect(rule).toBeDefined();
    expect(rule!.body).toMatch(/display:\s*none/);
    // …and nothing hides `.htitle` unconditionally at this width, which is the
    // shape the deleted rule had.
    expect(phoneRules.some((r) => armsOf(r.sel).includes(".htitle"))).toBe(false);
  });

  test("the ledger's self-linking pill is swapped for the plans one, IN THIS BLOCK", () => {
    // THE SWAP IS FOUR RULES AND A CLASS TOKEN, none of which any DOM test can
    // see: the pills are static HTML in the shell, and `route-pipeline` is
    // written by `renderRoute` (the class itself is pinned in
    // test/webclient.test.ts, since deleting that one line left the whole
    // feature dead with this suite green). Each rule fails DIFFERENTLY:
    //   - `.hplans` gone   -> the ledger's phone header keeps only the house,
    //     because `.hplans { display: none }` above it survives. No header route
    //     to `#/plans` at all — worse than before the swap.
    //   - `.hpipe` gone    -> two pills, one the self-link the swap removes, and
    //     the header regrows past the width it was measured at.
    //   - `.hplans-icon` gone -> the pill reads "▤ Plans", ~18px over its 53px.
    // MATCHED THROUGH `phoneRules`, NOT THE WHOLE SHEET, and that is the point of
    // this test rather than a detail of it: the same four rules hoisted OUT of
    // this block are still four correct-looking rules, and they take the
    // desktop ledger's Pipeline pill away at every width while painting the word
    // this sheet spends `.hplans-word { display: none }` on preventing. Measured:
    // hoisted, the suite stays green and Chrome reports `.hpipe` width 0 at
    // 1200px. `armsOf` normalises whitespace, so a re-indent cannot red it.
    for (const [arm, decl] of [
      ["body.route-pipeline .hpipe", /display:\s*none/],
      ["body.route-pipeline .hplans", /display:\s*flex/],
      ["body.route-pipeline .hplans-icon", /display:\s*none/],
      ["body.route-pipeline .hplans-word", /display:\s*(?:block|inline)/],
    ] as const) {
      const rule = phoneRules.find((r) => armsOf(r.sel).includes(arm));
      expect(rule, `no rule for "${arm}" inside the phone block`).toBeDefined();
      expect(rule!.body).toMatch(decl);
    }
  });

  test("nothing turns the plans WORD on outside the ledger's own route", () => {
    // The desktop pill was measured as a glyph (35px against the word's 53px) in
    // a header swept at 1px, so the word defaults to off and only the rule above
    // may switch it on. ANY phone-block arm ending in `.hplans-word` that is not
    // scoped to `body.route-pipeline` puts those 18px back — on the overview,
    // whose header is already two lines at 360 and 375.
    const loose = phoneRules
      .flatMap((r) => armsOf(r.sel))
      .filter((a) => a.endsWith(".hplans-word") && !a.startsWith("body.route-pipeline "));
    expect(loose).toEqual([]);
  });

  test("the refresh dot is out of the flow, so it cannot cost a header line", () => {
    // MEASURED (fix round, on the running page): as a flex item the 8px dot plus
    // the header's 14px column gap wrapped to a line of its own whenever the chip
    // read `Since reset` — chrome above the first live row 215px at 360 and 375,
    // against this campaign's 200px gate. Absolutely positioned in the header's
    // own padding band it costs nothing at any label, on any route.
    // THE PAIR IS THE POINT: `position: absolute` without a positioned ancestor
    // anchors to the VIEWPORT and the dot scrolls away from the page it reports
    // on, so `header { position: relative }` is asserted with it.
    const dotRules = phoneRules.filter((r) => armsOf(r.sel).includes(".refresh-dot"));
    expect(dotRules.length).toBe(1);
    expect(dotRules[0]!.body).toMatch(/position:\s*absolute/);
    // …and it is not ALSO in the `order` group, where the declaration would be
    // inert (an absolutely positioned box is out of flow and `order` orders
    // nothing). That is where it used to live, so the tidy is a real one.
    expect(dotRules[0]!.body).not.toMatch(/order:/);
    const header = phoneRules.find(
      (r) => armsOf(r.sel).includes("header") && /position:\s*relative/.test(r.body),
    );
    expect(header).toBeDefined();
  });

  test("and the word SEARCH goes with the ⌘K cap at this width", () => {
    // The other 46px of the same line. The header's second line is chip + window
    // total + Pipeline + Search; with the word in the pill it ran 17.3px past the
    // content edge at 360px on the widest window label. The button keeps its own
    // `aria-label` in INDEX_HTML, so the accessible name does not go with the
    // text — pinned here because the two halves ship in different files.
    const rule = phoneRules.find((r) => armsOf(r.sel).includes(".search-open-label"));
    expect(rule).toBeDefined();
    expect(rule!.body).toMatch(/display:\s*none/);
    expect(INDEX_HTML).toContain('class="search-open-label"');
    expect(INDEX_HTML).toContain('aria-label="Search transcripts"');
  });

  test("this block says NOTHING about the home pill, which is why a phone keeps it", () => {
    // THIS WIDTH IS WHY THE PILL EXISTS — a phone has no Escape and no H, so the
    // pill is the only way back to the front page — and this block is where a
    // header control gets switched off to buy a line (the two rules above do
    // exactly that to the Search pill's word and cap). The pill is a house and
    // nothing else at every width precisely so that this block has no part of it
    // to hide: no arm here may name it or anything inside it.
    for (const r of phoneRules) {
      expect(armsOf(r.sel).filter((a) => /\.hhome/.test(a))).toEqual([]);
    }
    // …and the shape that keeps it true, on the HTML side: one child, no word,
    // no cap. A label added back here is what would put a rule in this block.
    expect(INDEX_HTML).toContain('class="hhome-icon"');
    expect(INDEX_HTML).not.toContain("hhome-label");
    expect(INDEX_HTML).not.toContain("hhome-kbd");
  });

  test("an EMPTY header group is not a flex line", () => {
    // The session and pipeline routes clear both of these (`setWindowBar(null)`,
    // `hstats.replaceChildren()`), and `.hstats` is `width: 100%` — so an empty
    // one still claims a whole flex line, of height 0 plus a row gap, with the
    // empty `.hwindow` pushing the two pills a gap further right on the line
    // below. Both arms, because either alone leaves half the defect.
    const rule = phoneRules.find((r) => armsOf(r.sel).includes(".hstats:empty"));
    expect(rule).toBeDefined();
    expect(armsOf(rule!.sel).sort()).toEqual([".hstats:empty", ".hwindow:empty"]);
    expect(rule!.body).toMatch(/display:\s*none/);
  });

  test("the right-hand group dissolves, so the chip can share the pills' line", () => {
    // `display: contents` is the whole one-line saving: with the box in place,
    // `.hstats` is `width: 100%` inside it and the pills can never share the
    // totals' line, while the chip outside it can never share the pills'.
    const rule = phoneRules.find((r) => armsOf(r.sel).includes(".header-right"));
    expect(rule).toBeDefined();
    expect(rule!.body).toMatch(/display:\s*contents/);
  });

  test("…and the three freed children are ordered totals-first, everything-else-after", () => {
    // WITHOUT THE `order` PAIR the header is three lines again: `.hstats` is
    // `width: 100%`, so it takes a row of its own and pushes every higher `order`
    // onto the next.
    // THE REFRESH DOT IS NO LONGER ON THE SECOND LIST, and that is a fix-round
    // change rather than a slip: it is `position: absolute` here now (its own
    // test above), and `order` on an out-of-flow box is a declaration that does
    // nothing. It shipped in this list because at the default `0` the dot started
    // a line ABOVE the totals; taking it out of the flow is the stronger fix and
    // this list follows it.
    const first = phoneRules.find((r) => /order:\s*1/.test(r.body));
    expect(first).toBeDefined();
    expect(armsOf(first!.sel)).toEqual([".hstats"]);
    const rest = phoneRules.find((r) => /order:\s*2/.test(r.body));
    expect(rest).toBeDefined();
    expect(armsOf(rest!.sel).sort()).toEqual([".hnav", ".hwindow", ".search-open"].sort());
  });

  test("the phone's window bar is a pair, not a row of its own", () => {
    // The negative half of the same measurement, and the one a tidy would undo:
    // `.window-bar { width: 100% }` is what made the eleven-stop scale take a
    // line to itself, and re-adding it would put the chip back on one — with
    // every selector still present and every other guard still green.
    const rule = phoneRuleWith(/flex-wrap:\s*wrap/, /^\.window-bar$/);
    expect(rule.body).not.toMatch(/width:\s*100%/);
  });

  test("a blocked row's sentence gives way to a PRESENT attention message", () => {
    // THE TRADE HAS TO BE EXACT, which is what this pins. `.live-say` is hidden
    // on a phone only so that `.live-attn-msg` can have the line — so the rule
    // is gated on the MESSAGE and not on the red dot. `attentionMessage` is a
    // designed nullable (src/livestate.ts) and `liveview` appends the cell only
    // `if (state === "needs-attention" && s.attentionMessage)`, so a
    // dot-gated rule hid the sentence on blocked rows that had nothing to put in
    // its place — a red row saying neither thing. Gated on the cell, "the
    // sentence gives way to a message" is true by construction.
    //
    // FOUR EMITTED CLASSES ARE LOAD-BEARING HERE and a rename of any of them
    // makes this rule silently inert, which is why they are spelled out: the
    // renderer must keep emitting `live-attn-msg` (the message cell, liveRow),
    // `live-kid` (the block that holds a loop's rows), `live-krow` + `main`
    // together (the `main loop` row, which is what scopes this to the session's
    // OWN sentence rather than its subagents'), and `live-say` (the sentence
    // line itself). Fail here and the class list above is where to look.
    //
    // Anchored twice, and neither by `includes`: `phoneRuleWith` finds the rule
    // by parsing brace-delimited rules out of the phone block (so the selector
    // cannot be prose or a fragment of a longer one), and the arm list is then
    // compared WHOLE — a descendant standing in for a child, or a second arm
    // widening the rule, both fail. The `[,{}]`-boundary regex below is the same
    // check in the required-selector test's own shape, on the raw block text.
    const rule = phoneRuleWith(/display:\s*none/, /\.live-say/);
    expect(armsOf(rule.sel)).toEqual([
      ".live-row:has(.live-attn-msg) .live-kid:has(>.live-krow.main)>.live-say",
    ]);
    const esc = ".live-row:has(.live-attn-msg) .live-kid:has(> .live-krow.main) > .live-say"
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      .replace(/ /g, "\\s*");
    expect(new RegExp("(^|[,{}])\\s*" + esc + "\\s*\\{[^}]*display:\\s*none").test(
      phoneBlocks.join("\n"),
    )).toBe(true);
  });
});

/**
 * True when `cls` STARTS a selector of its own somewhere in the sheet.
 *
 * The anchoring is the whole point and is shared by both class guards below:
 * the class must begin a selector, so deleting its own rule cannot be satisfied
 * by a descendant selector (`.panel .series-hit { … }`) or by a mention inside a
 * comment. Two byte-identical copies of this regex is one copy too many —
 * tightening one and not the other would leave a guard that looks strict and is
 * not.
 */
const hasRule = (cls: string): boolean => {
  const esc = cls.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[,{}])\\s*\\.${esc}\\s*(?:,[^{}]*)?\\{`).test(RULES);
};

describe("classes the charts emit exist as rules", () => {
  // `drawXAxis` / `drawDaySeparators` / `drawWeeklyPctOverlay` (chartpaint.ts)
  // name these in `svgEl` attributes — plain strings, which tsc cannot check
  // against a stylesheet that is itself a string. A typo ships an unstyled
  // `<text>`: 16px black serif over the bars, green through tsc and the whole
  // suite. That is the 2026-07-31 failure mode this file's header records, so
  // the guard is three lines. An unstyled overlay mark is worse than an unstyled
  // label — a `<polygon>` with no `fill` rule paints SOLID BLACK over the
  // columns — so the weekly-budget classes are on the list too.
  //
  // The BURN-LINE classes are on it too, and this PR is why: the cumulative
  // overlay draws on every window the weekly gauge can anchor, so `.series-burn`
  // & co. are now the RARE branch — reached only by a >7d window, a week still
  // reading 0%, or the project Stats tab. Deleting or renaming one would ship an
  // invisible line (`polyline` defaults to `stroke: none`) on a path nobody
  // happens to be looking at.
  for (const cls of [
    "series-daysep",
    "series-dayname",
    "series-hourtick",
    "series-cum",
    "series-cum-filling",
    "series-even",
    "series-even-lbl",
    "series-ahead",
    "series-seam",
    "series-burn",
    "series-burn-filling",
    "series-pace",
    "series-pace-lbl",
    "series-axis-r",
    "series-fresh",
    // The hover furniture and the quiet-hours wash (PR 3). `.series-hit` is the
    // one whose missing rule is INVISIBLE rather than ugly: without
    // `fill: transparent` the rect is unpainted, unhittable, and the readout
    // simply never fires over the empty plot.
    "series-hit",
    "series-cross",
    "series-dark",
  ]) {
    test(`.${cls} is a rule, not just a mention`, () => {
      expect(hasRule(cls)).toBe(true);
    });
  }
});

describe("classes the collapsed-fan-out chip emits exist as rules", () => {
  // The `.series-hit` failure mode, one panel over (phone campaign PR 4). The
  // pips are EMPTY spans: their whole appearance is `width`/`height`/
  // `border-radius`/`background`, so a missing rule does not draw them badly —
  // it draws NOTHING, on the chip that is now the ordinary sight on a phone
  // (a fan-out defaults closed at <= 560px), and every DOM test in
  // test/webclient.test.ts still passes because the nodes are all there.
  // `.live-agents-pips` is the flex wrapper that gives them a box at all, and
  // `.live-agents-cost` only loses its tabular figures — listed with them
  // because the three are one chip and are deleted together or not at all.
  for (const cls of ["live-agents-pips", "live-pip", "live-agents-cost"]) {
    test(`.${cls} is a rule, not just a mention`, () => {
      expect(hasRule(cls)).toBe(true);
    });
  }
});

describe("the twisty's focus ring", () => {
  // THE SAME INVISIBLE-BY-ABSENCE PROBLEM AS THE PIPS, one control over. The
  // twisty is `role="button"` + `tabindex="0"`, so it is REACHABLE by keyboard
  // whether or not this rule exists — delete it and every DOM test still passes
  // while a keyboard reader has no idea where they are. `hasRule` cannot cover
  // it: that helper anchors on `.cls` followed by `,` or `{`, and this selector
  // has a pseudo-class in between.
  test("is a rule, with the accent outline the page's other controls carry", () => {
    const m = /\.live-twisty:focus-visible\s*\{([^}]*)\}/.exec(RULES);
    expect(m).not.toBeNull();
    expect(m![1]).toContain("outline: 2px solid var(--accent)");
    // NEGATIVE, and pinned rather than left to taste: this control sits at the
    // left and top edges of `.live-main`, which clips (`overflow: hidden`). At a
    // POSITIVE offset the ring is drawn outside that box on both of those sides
    // and photographed at 393x852 with two of its four edges gone. A later tidy
    // back to the `+1px` the other rings use would re-break it silently — no
    // test but this one can see the difference.
    expect(m![1]).toContain("outline-offset: -1px");
  });
});

describe("a plan leg's session link is visible as a link", () => {
  // INVISIBLE-BY-ABSENCE AGAIN, and this one has already happened once: the leg
  // titles shipped resting at the text colour and the person who asked for the
  // link could not find it on the page. Three rules hold the affordance up, none
  // of which any DOM test can see — the local ink, the hover underline, and the
  // global anchor rule's `text-decoration: none` the local rule does not restate.
  // `hasRule` cannot cover any of them: it anchors on `.cls` followed by `,` or
  // `{`, and these selectors have an element or a pseudo-class in the way.
  /**
   * The sheet with every at-block (`@media`, `@supports`, …) removed, so a
   * selector found here is one that applies at EVERY width and medium.
   *
   * THE FIRST CUT OF THIS TEST MATCHED THE WHOLE SHEET and its guard inverted:
   * the boundary class `[},]` excludes a rule only when it is FIRST in a block,
   * so a bare `a` rule anywhere inside an at-block was a legal match — and the
   * light-theme block opens at src/styles.ts:100, BEFORE the global rule. Both
   * directions were measured: a bare `a` added to the light block while the
   * global rule was scoped to `main a` passed 86/0, which is precisely the
   * silent regression this test claims to catch (in the default dark theme
   * nothing then supplies the accent); and a light-block `a` with an unrelated
   * colour, global rule untouched, reported "no global rule" and sent the reader
   * to the wrong line. A guard that reads strict and is not is worse than none.
   */
  const TOP_LEVEL = (() => {
    let out = "";
    for (let i = 0; i < RULES.length; i++) {
      if (RULES[i] !== "@") {
        out += RULES[i];
        continue;
      }
      // Skip the at-rule's prelude and its whole balanced block — UNLESS it is a
      // STATEMENT at-rule (`@charset "utf-8";`, `@layer base, components;`),
      // which ends at the semicolon and owns no block. Without that arm the
      // brace search runs past the `;` onto the NEXT rule's brace and eats a
      // rule that is not an at-rule at all: measured on synthetic input, a
      // leading `@import` swallowed the global `a` rule whole and a leading
      // `@charset` emptied the sheet. The sheet has no statement at-rule today,
      // so this is the latent form of the same "fails pointing at an intact
      // line" bug this stripper replaced.
      const brace = RULES.indexOf("{", i);
      const semi = RULES.indexOf(";", i);
      if (semi >= 0 && (brace < 0 || semi < brace)) {
        i = semi;
        continue;
      }
      let j = brace;
      if (j < 0) break;
      let depth = 0;
      for (; j < RULES.length; j++) {
        if (RULES[j] === "{") depth++;
        else if (RULES[j] === "}" && --depth === 0) break;
      }
      i = j;
    }
    return out;
  })();

  // The handoff panel's run links sit on --panel, where the global anchor
  // rule's --accent clears the floor in both themes (6.06 dark / 4.88 light,
  // measured 2026-09-03), so they take NO colour of their own — only the hover
  // underline `a.pl-session` below carries for the same reason.
  test("the handoff run link keeps the global ink and underlines on hover", () => {
    expect(/(?:^|[},])\s*\.handoff-run\s*\{/.test(TOP_LEVEL), "a `.handoff-run` colour rule").toBe(false);
    const hover = /(?:^|[},])\s*\.handoff-run:hover\s*\{([^}]*)\}/.exec(TOP_LEVEL);
    expect(hover, "no `.handoff-run:hover` rule").not.toBeNull();
    expect(hover![1]).toMatch(/text-decoration:\s*underline/);
  });

  test("the link's ink is the one the contrast floor walks, and hover underlines", () => {
    // --accent-pill, NOT --accent, and that is the whole assertion: falling back
    // to the global anchor rule's --accent puts 11.5px text on --panel2 at
    // 4.4529 in the light theme (#0969da on #eaeef2). The ink test in this
    // file walks --accent-pill against --panel2 in both themes, so naming the
    // token here is what connects this link to that floor — swap it for
    // `var(--accent)` and the contrast is unguarded again while the page still
    // looks right in the dark theme it is read in.
    const rest = /(?:^|[},])\s*a\.pl-session\s*\{([^}]*)\}/.exec(TOP_LEVEL);
    expect(rest, "no `a.pl-session` rule").not.toBeNull();
    expect(rest![1]).toContain("color: var(--accent-pill)");
    // COLOUR ONLY, and this is the half the global-rule assertion below misses:
    // the nearest rule is the likelier edit target, so "underlines are more
    // accessible" lands HERE first, and `text-decoration: underline` on this rule
    // passed with everything below still green.
    expect(rest![1]).not.toMatch(/text-decoration/);
    const hover = /(?:^|[},])\s*a\.pl-session:hover\s*\{([^}]*)\}/.exec(TOP_LEVEL);
    expect(hover, "no `a.pl-session:hover` rule").not.toBeNull();
    expect(hover![1]).toMatch(/text-decoration:\s*underline/);
    // The link still needs the global rule to NOT underline it at rest — the
    // local rule sets colour only, so an `text-decoration: underline` added
    // there would make rest and hover indistinguishable inside a nowrap
    // ellipsised cell. Exactly one such rule, not the first of several.
    const globals = [...TOP_LEVEL.matchAll(/(?:^|[},])\s*a\s*\{([^}]*)\}/g)];
    expect(globals.length, "expected exactly one unconditional bare `a` rule").toBe(1);
    expect(globals[0]![1]).toContain("text-decoration: none");
  });
});

describe("the header's home pill", () => {
  // THE PILL IS THE PAGE'S ONLY WAY BACK TO THE FRONT PAGE IN ONE MOVE, and the
  // rule below is the only thing that keeps it off the page it leads to. No DOM
  // test can see either half: the pill is static HTML in the shell (so it is
  // present on every route whatever this file says), and `route-overview` is
  // written by `renderRoute` on every entry — so with this rule deleted the
  // overview grows a control offering to take the reader where they already are,
  // and the suite stays green.
  test("is hidden on the route it leads to, by the class renderRoute writes", () => {
    const m = /body\.route-overview \.hhome\s*\{([^}]*)\}/.exec(RULES);
    expect(m).not.toBeNull();
    expect(m![1]).toMatch(/display:\s*none/);
    // …and NOTHING NAMES `.hhome` UNSCOPED, which is the shape a tidy would
    // reach for and which would take the control off the three routes that need
    // it. Compared arm by arm rather than by substring, so the scoped rule above
    // — and any later `.hhome-…` part — cannot answer for it.
    const arms = [...RULES.matchAll(/([^{}]+)\{[^{}]*\}/g)].flatMap((m) =>
      m[1]!.split(",").map((a) => a.trim().replace(/\s+/g, " ")),
    );
    expect(arms).not.toContain(".hhome");
  });

  test("takes the pill shape of the two controls beside it", () => {
    // Not cosmetic: `.hnav` and `.search-open` are the header's two other
    // controls that GO somewhere, and a third that went somewhere in a different
    // shape would read as a different kind of thing. It gets the shape by
    // carrying `.hnav` in the shell rather than by a rule of its own — so the
    // class list is what this pins, and the shared rule is asserted with it.
    expect(INDEX_HTML).toContain('class="hnav hhome"');
    expect(/\.search-open,\s*\.hnav\s*\{/.test(RULES)).toBe(true);
    // The house rides the search icon's rule, by arm. Without it the glyph draws
    // at body size in a pill built for 15px. The arm list is allowed to GROW —
    // `.hplans-icon` joined it with the plans page's nav link, and every
    // glyph-only pill in this header has the same problem to solve — but
    // `.hhome-icon` has to stay in it, which is what the trailing group pins.
    expect(/\.search-open-icon,\s*\.hhome-icon\s*(?:,[^{]*)?\{/.test(RULES)).toBe(true);
  });

  test("is a LINK, and says where it goes without a hoverable title", () => {
    // THE POINTER HALF HAS NO JS AT ALL — the pill is an anchor in the shell and
    // `mount()` binds nothing to it, which is what makes it work on a page whose
    // client has not booted. Delete the `href` and it is a dead <span> in an <a>
    // suit: unfocusable, unclickable, and invisible to every DOM test in the
    // suite, because no test builds this shell.
    const tag = /<a class="hnav hhome"[^>]*>/.exec(INDEX_HTML);
    expect(tag).not.toBeNull();
    expect(tag![0]).toContain('href="#"');
    // The pill is a glyph, so its accessible name cannot come from its text. It
    // leads with the WORD a voice-control reader would say ("click Home") rather
    // than with the sentence, which is the tooltip's job.
    expect(tag![0]).toContain('aria-label="Home"');
    // …and the shortcut is named in the one place a pointer reader can find it.
    expect(tag![0]).toContain("press H");
  });
});

describe("the ledger's phone nav swap, outside the sheet's phone block", () => {
  test("the plans WORD is off by default, so no desktop header can paint it", () => {
    // The swap's four rules are pinned in the phone-layout describe above. This
    // is the other half: the span exists in the shell on EVERY route, so without
    // an unconditional `display: none` the glyph-only desktop pill grows by 18px
    // everywhere at once — in a header that was fitted without it.
    const m = /(?:^|[},])\s*\.hplans-word\s*\{([^}]*)\}/.exec(RULES);
    expect(m).not.toBeNull();
    expect(m![1]).toMatch(/display:\s*none/);
  });

  test("both pills are in the shell, and `hpipe` is the hook the sheet reaches for", () => {
    // `.hpipe` carries NO declaration outside the swap, so a rename in the shell
    // is undetectable everywhere else — this is the assertion that notices. The
    // class LIST is matched loosely (each token separately) so that reordering
    // it, which changes nothing, cannot red the suite.
    for (const cls of ["hnav", "hpipe"]) {
      expect(new RegExp(`<a class="[^"]*\\b${cls}\\b[^"]*" href="#/pipeline"`).test(INDEX_HTML)).toBe(
        true,
      );
    }
    expect(INDEX_HTML).toContain('class="hplans-word"');
    // The swapped-in pill still has to GO somewhere, and still has to say what it
    // is to a reader who cannot see the word.
    const tag = /<a class="[^"]*\bhplans\b[^"]*"[^>]*>/.exec(INDEX_HTML);
    expect(tag).not.toBeNull();
    expect(tag![0]).toContain('href="#/plans"');
    expect(tag![0]).toContain('aria-label="Plans"');
  });
});

describe("the phone's window chip and the sheet it opens", () => {
  // THE PIPS' FAILURE MODE, two controls over (phone campaign PR 5). These
  // classes are rendered only at phone width, by a `matchMedia` branch in
  // `renderWindowBar` — so every DOM test in test/webclient.test.ts passes with
  // the rules missing, and what ships is an unstyled `<button>` where the
  // window control used to be and eleven unstyled rows lying flat on the page
  // instead of a sheet over it.
  // `.wpick-list` and `.wpick-metric` JOINED THE LIST IN THE FIX ROUND, and they
  // are the two that were missing: the list rule is what turns the eleven stops
  // from a `.seg`'s horizontal strip into rows a thumb can hit (`flex-direction:
  // column` plus the 10px padding), and without the metric rule the Cost/Tokens
  // pair keeps the desktop's cramped hit area at the bottom of a sheet. Both are
  // rendered only at phone width, so every DOM test passes without them.
  for (const cls of [
    "window-chip",
    "window-chip-caret",
    "wpick",
    "wpick-scrim",
    "wpick-head",
    "wpick-list",
  ]) {
    test(`.${cls} is a rule, not just a mention`, () => {
      expect(hasRule(cls)).toBe(true);
    });
  }

  test(".wpick-metric styles the sheet's Cost/Tokens pair", () => {
    // NOT IN THE LOOP ABOVE, and the reason is the loop's own strictness rather
    // than an exception to it: `hasRule` demands the class be followed by `,` or
    // `{`, and this class's only rule is a DESCENDANT one (`.wpick-metric
    // button`) — the extra class exists to give those two buttons the sheet's
    // hit area, not to style a box. Same failure it guards against (a rename in
    // `metricSeg("wpick-metric", …)` leaves an unstyled pair at the foot of the
    // sheet, with every DOM test green), asserted at the shape the sheet has.
    expect(/(?:^|[,{}])\s*\.wpick-metric\s+button\s*\{/.test(RULES)).toBe(true);
  });

  test("the sheet has a VISIBLE way out, at a real touch size", () => {
    // Escape needs a keyboard and the scrim needs somewhere to tap that the sheet
    // is not covering: measured at 393x420 (a split-screen phone) the sheet's
    // 82vh cap leaves a 76px strip, which was the whole of the dismiss target.
    // The ✕'s box is asserted because a `.wpick-close` with no size is a 15px
    // glyph — present, styled, and still not a target.
    const m = /(?:^|[,{}])\s*\.wpick-close\s*\{([^}]*)\}/.exec(RULES);
    expect(m).not.toBeNull();
    expect(m![1]).toMatch(/width:\s*44px/);
    expect(m![1]).toMatch(/height:\s*44px/);
    // …and the row that holds it, or the ✕ sits under the heading instead of
    // beside it.
    expect(hasRule("wpick-head-row")).toBe(true);
  });

  test("the sheet is FIXED and over the page, or it is not a sheet", () => {
    // The one declaration whose absence is a different page rather than an ugly
    // one: without `position: fixed` the picker is laid out in the document
    // flow at the foot of `<body>`, below every panel, and a reader who taps the
    // chip sees nothing happen at all.
    const m = /(?:^|[,{}])\s*\.wpick\s*\{([^}]*)\}/.exec(RULES);
    expect(m).not.toBeNull();
    expect(m![1]).toMatch(/position:\s*fixed/);
    // Above the expanded panel (100) and below the search palette (210), which
    // ⌘K can put over this.
    const z = /z-index:\s*(\d+)/.exec(m![1]!);
    expect(z).not.toBeNull();
    expect(Number(z![1])).toBeGreaterThan(100);
    expect(Number(z![1])).toBeLessThan(210);
  });

  test("the chip carries the focus ring the page's other controls carry", () => {
    // Same reasoning as `.live-twisty:focus-visible` above: the chip is a real
    // `<button>`, so it is REACHABLE by keyboard whether or not this rule
    // exists, and every DOM test passes while a keyboard reader has no idea
    // where they are. `hasRule` cannot see it — the pseudo-class sits between
    // the class and the brace.
    const m = /\.window-chip:focus-visible\s*\{([^}]*)\}/.exec(RULES);
    expect(m).not.toBeNull();
    expect(m![1]).toContain("outline: 2px solid var(--accent)");
  });
});

describe("the phone's reaper report opens by CLASS, not by attribute", () => {
  test("it is display:none closed, and display:block open", () => {
    // THE TRAP THIS PINS: the obvious implementation hides the revealed report
    // with the `hidden` attribute, whose `display: none` comes from the UA
    // sheet — so ANY class rule here that sets a display silently outranks it
    // and the report ships permanently open. Both halves are asserted because
    // the pair is what makes the toggle a toggle.
    const closed = /(?:^|[,{}])\s*\.live-reaper-full\s*\{([^}]*)\}/.exec(RULES);
    expect(closed).not.toBeNull();
    expect(closed![1]).toMatch(/display:\s*none/);
    const open = /(?:^|[,{}])\s*\.live-reaper-full\.open\s*\{([^}]*)\}/.exec(RULES);
    expect(open).not.toBeNull();
    expect(open![1]).toMatch(/display:\s*block/);
  });

  test("and the chip is a TAP TARGET, without growing the line it sits on", () => {
    // 34 x 17px is under the 24px WCAG 2.2 floor on the short axis, on a control
    // that exists only on the device with no pointer. The padding buys the height
    // (measured with `elementFromPoint`: 35 x 27) and the NEGATIVE MARGIN hands it
    // straight back to the layout, so the host header stays the 20.5px line this
    // PR cut it to — in a flex row an item's outer size is its MARGIN box.
    // BOTH HALVES, because either alone is a different bug: padding without the
    // margin grows the header (the chrome this campaign is spending), and margin
    // without the padding is a negative-margin box with nothing to give back.
    // VERTICAL ONLY is asserted too — horizontal padding here overhangs into the
    // 8px gap before the `synced host` caveat, which is the twisty's own bad-band
    // lesson pointing sideways.
    const m = /(?:^|[,{}])\s*\.live-reaper-tap\s*\{([^}]*)\}/.exec(RULES);
    expect(m).not.toBeNull();
    const pad = /padding:\s*(\d+)px\s+0/.exec(m![1]!);
    expect(pad).not.toBeNull();
    expect(Number(pad![1])).toBeGreaterThanOrEqual(4); // 17 + 2*4 = 25 >= 24
    expect(m![1]).toMatch(new RegExp(`margin:\\s*-${pad![1]}px\\s+0`));
  });
});

describe("classes the series panel's chrome emits exist as rules", () => {
  // The HTML half of the same problem, and PR 3 is why there is one: the four
  // window stats moved out of `.stat-row` — which styles itself out of the
  // shared `.card` system — into a bare `<span class="series-stats">` in the
  // panel head, and the readout is a bare `<div>` above the chart. Both are
  // unstyled 16px body text if their rule goes missing, and `.series-readout`
  // additionally loses the reserved `min-height` that keeps the chart from
  // reflowing under the pointer.
  for (const cls of ["series-stats", "series-stat", "series-readout"]) {
    test(`.${cls} is a rule, not just a mention`, () => {
      expect(hasRule(cls)).toBe(true);
    });
  }

  // Class existence is NOT enough for the head, which is why these two go
  // further and name the declarations. The strip shrinks instead of wrapping
  // only because of a PAIR of declarations, and deleting either one puts the
  // panel head back at 39-49.5px (measured 1101-1350px) with every class still
  // present — so a `hasRule("series-head")` guard stays green through the
  // regression it is supposed to catch. Mutation-checked: each declaration
  // deleted in turn fails exactly one of these.
  const rules = [...RULES.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    sel: m[1]!.trim(),
    body: m[2]!,
  }));
  const declared = (selHas: (sel: string) => boolean, decl: RegExp) =>
    rules.some((r) => selHas(r.sel) && decl.test(r.body));

  test("a head that HAS a strip declares flex-wrap: nowrap", () => {
    // Without it the head keeps the base rule's flex-wrap:wrap and the strip
    // drops to a second line — line-breaking is decided on the hypothetical
    // main size, before min-width:0 and the ellipsis can shrink anything.
    expect(
      declared(
        (s) => s.includes(":has(.series-stats)") && !s.includes("h2"),
        /flex-wrap:\s*nowrap/,
      ),
    ).toBe(true);
  });

  test("and pins its title at flex: none", () => {
    // Without it the nowrap lands on the TITLE instead of the strip's tail:
    // "By model over time" squeezed to 135px and broke over two lines, which is
    // the same tall head by another route.
    expect(
      declared((s) => s.includes(":has(.series-stats)") && s.includes("h2"), /flex:\s*none/),
    ).toBe(true);
  });
});

/**
 * The markdown table's rules against the sheet's OWN bare-element rules.
 *
 * NONE OF THESE WERE DEDUCIBLE FROM THE FILE, and that is why they are pinned.
 * The dashboard's data tables own bare `table`, `th`, `td` and `tbody tr`
 * selectors near the top of the sheet; a markdown table is a different thing
 * that happens to use the same tags, so every one of them applies to it. Every
 * declaration below cancels one, and each was found by LOADING THE PAGE — not
 * because the guards are weak, but because none of this is written in the
 * table's own rules: the three structural guards read braces, indentation and
 * selector survival, and a property arriving from a bare-element selector two
 * thousand lines away is invisible to all three. Each is mutation-checked by
 * deletion:
 *
 *   * `text-transform: none` — without it `| Mutation |` renders as `MUTATION`,
 *     which also mangles the identifiers agent tables put in a header row.
 *   * `width: auto` — without it `table { width: 100% }` pins the table to its
 *     container, so it can NEVER overflow and `.md-tablewrap`'s scroller can
 *     never fire. Measured over CDP: with it, a 16-column table is 1831px in a
 *     600px wrapper and scrolls; a 2-column one is 68px and does not stretch.
 *   * `cursor: default` — the base `th` and `tbody tr` rules promise a sort
 *     control and a navigable row. A table inside a report is text.
 */
describe("a markdown table cancels the data tables' bare-element rules", () => {
  const rules = [...RULES.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    sel: m[1]!.trim(),
    body: m[2]!,
  }));
  const declared = (selHas: (sel: string) => boolean, decl: RegExp) =>
    rules.some((r) => selHas(r.sel) && decl.test(r.body));
  /**
   * A class name matched WHOLE. `"…".includes(".md-table")` is also true of
   * `.md-tablewrap`, so the substring form let `width: auto` move from the
   * table to the wrapper — reverting the table to the base `width: 100%` and
   * disabling the very scroller these tests exist to protect — with every
   * assertion still green. Anchored on a word boundary, that mutation fails.
   */
  const sel = (cls: string) => (s: string) => new RegExp(`\\${cls}\\b(?!-)`).test(s);

  test("the header cell prints the model's own case, not the data tables' caps", () => {
    expect(declared(sel(".md-th"), /text-transform:\s*none/)).toBe(true);
    // `color: inherit` for the same reason: the base rule mutes a th, and this
    // cell is body text that happens to be bold.
    expect(declared(sel(".md-th"), /color:\s*inherit/)).toBe(true);
    // AND IT MUST BE SELECTABLE. The base rule sets `user-select: none` so a
    // sortable data-table header does not select on drag; inherited here, it
    // dropped the header row out of a copied selection entirely — you pasted a
    // report's table and got the body rows with no column names. The one
    // cancellation on this list whose absence is invisible until someone
    // copies, which is exactly why it is pinned.
    expect(declared(sel(".md-th"), /user-select:\s*auto/)).toBe(true);
  });

  test("the table sizes to its content, so the wrapper's scroller can actually fire", () => {
    expect(declared(sel(".md-table"), /width:\s*auto/)).toBe(true);
    // And the wrapper is what scrolls — a <table> is not a block container, so
    // its own overflow is ignored and the box around it has to carry this.
    expect(declared(sel(".md-tablewrap"), /overflow-x:\s*auto/)).toBe(true);
  });

  test("neither the header nor a row claims to be a control", () => {
    expect(declared(sel(".md-th"), /cursor:\s*default/)).toBe(true);
    expect(
      declared((s) => sel(".md-table")(s) && s.includes("tbody tr") && !s.includes(":hover"), /cursor:\s*default/),
    ).toBe(true);
    expect(declared((s) => s.includes("tbody tr:hover"), /background:\s*none/)).toBe(true);
  });

  test("an expanded step BOUNDS a table's height, the way it bounds a fetched dump", () => {
    // THE ONE FIX IN THIS AREA THAT SHIPPED UNGUARDED, caught by mutating the
    // sheet rather than by reading it. `.step-expand .md-pre` used to clamp a
    // pipe run for free, because a pipe run WAS a `pre.md-pre`; a real table is
    // a `div.md-tablewrap` and matches nothing in that selector. Measured over
    // CDP: a 60-row table in an expanded Log step is 1720px unbounded, and
    // 320px with the wrapper on this rule.
    //
    // Deleting `.md-tablewrap` from that selector — reverting to exactly the
    // 1720px state — left all four sheet suites green, so this assertion is the
    // only thing standing between a later tidy of the selector list and ~1.7k px
    // of table shoved between two step rows.
    expect(
      declared((s) => s.includes(".step-expand") && sel(".md-tablewrap")(s), /max-height:\s*320px/),
    ).toBe(true);
    // Both halves of the pair, so the two cannot silently diverge either.
    expect(
      declared((s) => s.includes(".step-expand") && sel(".md-pre")(s), /max-height:\s*320px/),
    ).toBe(true);
  });
});

/**
 * THE SAME CANCELLATIONS, ONE PANEL OVER — the live panel's narrated table.
 *
 * A SECOND SUITE AND NOT A LOOP OVER TWO PREFIXES, because the two tables do not
 * cancel the same set: `.say-th` cancels the bare `th` rules exactly as `.md-th`
 * does, and `.say-td` additionally has to cancel `.live-say`'s own
 * `overflow-wrap: anywhere`, which `.md` sets too but at a width where it never
 * bit. Each was found by LOADING THE PAGE, and the extra one is the sharpest
 * argument for this file existing: with `anywhere` inherited into a cell, the
 * table did not look broken — it looked NARROWER, because "69,326" had been
 * broken across two lines to make it fit.
 */
describe("a narrated table cancels the panel's own rules too", () => {
  const rules = [...RULES.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    sel: m[1]!.trim(),
    body: m[2]!,
  }));
  const declared = (selHas: (sel: string) => boolean, decl: RegExp) =>
    rules.some((r) => selHas(r.sel) && decl.test(r.body));
  /** Whole class names — `.say-table` must not be satisfied by `.say-tablewrap`. */
  const sel = (cls: string) => (s: string) => new RegExp(`\\${cls}\\b(?!-)`).test(s);

  test("a cell wraps at spaces, not mid-number", () => {
    // Measured over CDP on the 393px phone arm; the widths are stated once, in
    // scripts/measure-live-row.ts's fixture comment, which is where they are
    // produced.
    expect(declared(sel(".say-td"), /overflow-wrap:\s*normal/)).toBe(true);
    expect(declared(sel(".say-th"), /overflow-wrap:\s*normal/)).toBe(true);
  });

  test("the header's size does not silently fall back to the base th's", () => {
    // THE ONE CANCELLATION `.say-th` DOES NOT MAKE, and it holds by coincidence
    // rather than by design: the base `th` sets a size of its own, and `.say-th`
    // only escapes it because `.say-table` happens to set the same number. The
    // sheet's own `.md-th` DOES re-declare it, because that table is 12px. So
    // this is not a style assertion — it is the guard on a comment, in the file
    // `tsc` cannot see: move the panel's table off the base size and the header
    // stays behind, with every other test in this suite green.
    const px = (selHas: (s: string) => boolean): number => {
      const rule = rules.find((r) => selHas(r.sel) && /font-size/.test(r.body));
      return Number(/font-size:\s*([\d.]+)px/.exec(rule?.body ?? "")?.[1] ?? NaN);
    };
    // The bare-element rule: a selector that is `th` alone, with no class on it.
    const baseTh = px((s) => /^th$/.test(s.trim()));
    const sayTable = px(sel(".say-table"));
    expect(Number.isFinite(baseTh)).toBe(true);
    expect(sayTable === baseTh || declared(sel(".say-th"), /font-size/)).toBe(true);
  });

  test("the header prints the model's own case, and stays selectable", () => {
    expect(declared(sel(".say-th"), /text-transform:\s*none/)).toBe(true);
    expect(declared(sel(".say-th"), /color:\s*inherit/)).toBe(true);
    expect(declared(sel(".say-th"), /user-select:\s*auto/)).toBe(true);
  });

  test("the table sizes to its content and the wrapper is what scrolls", () => {
    // `max-content`, not the `.md-table` suite's `auto`: both beat the base
    // `table { width: 100% }`, but `auto` also lets a table SHRINK below its
    // natural width, which in a 313px sentence column costs one hyphen-broken
    // cell and 16px of empty band on that row. Measured over CDP on the phone
    // arm — see scripts/measure-live-row.ts's fixture comment.
    expect(declared(sel(".say-table"), /width:\s*max-content/)).toBe(true);
    expect(declared(sel(".say-tablewrap"), /overflow-x:\s*auto/)).toBe(true);
  });

  test("a non-grid pipe run is not dressed as a code block", () => {
    // THE WHOLE RULE WAS DELETABLE with every suite in the repo green, which is
    // the failure mode this file exists for: `pre.say-pipes` would fall back to
    // `.live-say-clip pre`, take the fence's panel background, lose the dashed
    // border — and a narrated ASCII diagram would be indistinguishable from
    // code the model fenced on purpose. That distinction is the only reason the
    // class exists.
    expect(declared(sel(".say-pipes"), /background:\s*none/)).toBe(true);
    expect(declared(sel(".say-pipes"), /border:\s*1px dashed/)).toBe(true);
    expect(declared(sel(".say-pipes"), /overflow-wrap:\s*normal/)).toBe(true);
  });

  test("the table's block spacing is the panel's shared one", () => {
    // `.say-tablewrap` was moved INTO the shared `margin: 3px 0 0` list rather
    // than copying the literal, so a later tune of that 3px carries it. The
    // move also made the declaration droppable by an edit to a selector list
    // three screens away, which is what this pins.
    expect(declared(sel(".say-tablewrap"), /margin:\s*3px 0 0/)).toBe(true);
  });

  test("neither the header nor a row claims to be a control", () => {
    expect(declared(sel(".say-th"), /cursor:\s*default/)).toBe(true);
    // THE ROW HALF, pinned separately — dropping `.say-table tbody tr` from the
    // cursor rule leaves the header's assertion above green while every
    // narrated row regains the sortable-table pointer. The `.md-table` suite
    // guards its own copy of this the same way.
    expect(
      declared(
        (s) => sel(".say-table")(s) && s.includes("tbody tr") && !s.includes(":hover"),
        /cursor:\s*default/,
      ),
    ).toBe(true);
    expect(declared((s) => s.includes(".say-table tbody tr:hover"), /background:\s*none/)).toBe(true);
  });
});

describe("the plan pill inks clear the text contrast floor in BOTH themes", () => {
  // WHY THIS IS A TEST AND NOT A COMMENT. The sheet's contrast claims have been
  // measured by hand and written down beside the value, and a hand measurement
  // is checked exactly once — the review that produced this suite found the read
  // pill's own comment asserting it cleared 4.5 while it measured 4.4999 on
  // --panel2, which is the number that rounds to "4.5" in any report that prints
  // two digits. Four inks were under the floor in the light theme; the tokens
  // that fixed them are new, so this walks the served sheet and recomputes.
  //
  // ONLY THE FOUR PILL INKS, and only against --panel2, which is the surface
  // `.pl-pill` paints itself. Generalising to every token/surface pair would
  // score pairs the sheet never puts together.
  const token = (name: string, theme: "dark" | "light"): string => {
    // The light theme redefines its tokens inside the prefers-color-scheme
    // block, so "last definition wins" is the dark value for `dark` and the
    // light one for `light`.
    const all = [...STYLE.matchAll(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, "gi"))].map(
      (m) => m[1]!.toLowerCase(),
    );
    if (all.length < 2) throw new Error(`--${name} is not defined in both themes`);
    return theme === "dark" ? all[0]! : all.at(-1)!;
  };
  const luminance = (hex: string): number => {
    const chan = (i: number): number => {
      const s = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * chan(0) + 0.7152 * chan(1) + 0.0722 * chan(2);
  };
  const contrast = (a: string, b: string): number => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  };

  test("the formula agrees with a known pair before it is trusted on the sheet", () => {
    // Black on white is 21:1 exactly, and a mid grey on white is 4.6:1 — without
    // this leg a broken luminance function passes everything below.
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 6);
    expect(contrast("#767676", "#ffffff")).toBeCloseTo(4.54, 2);
  });

  test("every ink `.pl-pill` uses is at least 4.5:1 on --panel2", () => {
    // COLLECTED, NOT ASSERTED ONE BY ONE, and compared BEFORE any rounding —
    // this assertion was itself written wrong first: `toFixed(3)` on both sides
    // printed 4.4999 as "4.500" and passed the exact value that started this,
    // which is the same rounding that put the wrong claim in the sheet.
    const inks = ["muted-pill", "accent2-pill", "warn-pill", "plan-plan-pill", "accent-pill", "danger"];
    const under: string[] = [];
    for (const theme of ["dark", "light"] as const) {
      const bg = token("panel2", theme);
      for (const ink of inks) {
        const ratio = contrast(token(ink, theme), bg);
        if (ratio < 4.5) under.push(`${theme} --${ink} on --panel2 is ${ratio.toFixed(4)}:1`);
      }
    }
    expect(under).toEqual([]);
  });

  /** `color-mix(in srgb, a <pa>%, b)` — the one function the sheet's inks use. */
  const mix = (a: string, b: string, pa: number): string => {
    const chan = (hex: string, i: number): number => parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
    return (
      "#" +
      [0, 1, 2]
        .map((i) => Math.round(chan(a, i) * pa + chan(b, i) * (1 - pa)).toString(16).padStart(2, "0"))
        .join("")
    );
  };

  test("the plans page's FACET CHIP clears the floor pressed and unpressed", () => {
    // The chips are the one new ink the plans page adds, and they are not a
    // token — `.pl-chip` states `color-mix(in srgb, var(--muted) 85%, var(--fg))`
    // inline, which the token walk above cannot see. That mix is not decoration:
    // plain --muted measures exactly 4.500:1 on --panel2 in light, which is the
    // floor itself and not a margin, so the chip label would have been the one
    // piece of text on the bar sitting on the line. Recomputed here rather than
    // asserted from a comment, for the reason this whole describe exists.
    //
    // BOTH STATES, because they are two different pairs: unpressed is the mix on
    // --panel2, pressed is --fg on the filled --border. A guard that only knew
    // the resting state would miss a pressed chip going unreadable, which is the
    // state the reader is looking AT when they are using the control.
    const declared = /\.pl-chip \{[^}]*color: color-mix\(in srgb, var\(--muted\) (\d+)%, var\(--fg\)\)/s.exec(
      STYLE,
    );
    expect(declared).not.toBeNull();
    const share = Number(declared![1]) / 100;
    // THE PRESSED PAIR IS PARSED TOO, and that is the fix round's correction:
    // this leg used to hard-code `--fg on --border` from the comment beside the
    // rule, so changing what `.pl-chip.pl-on` actually paints — either half of
    // it — left the guard passing on a colour it had never seen. Both halves
    // now come out of the rule's own declarations, like the resting one.
    const on = /\.pl-chip\.pl-on \{([^}]*)\}/s.exec(STYLE);
    expect(on).not.toBeNull();
    const decl = (body: string, prop: string): string => {
      const m = new RegExp(`(?:^|;)\\s*${prop}:\\s*var\\(--([a-z0-9-]+)\\)`, "i").exec(body);
      if (!m) throw new Error(`.pl-chip.pl-on declares no var() ${prop}`);
      return m[1]!;
    };
    const onInk = decl(on![1]!, "color");
    const onBg = decl(on![1]!, "background");
    const under: string[] = [];
    for (const theme of ["dark", "light"] as const) {
      const rest = contrast(mix(token("muted", theme), token("fg", theme), share), token("panel2", theme));
      const pressed = contrast(token(onInk, theme), token(onBg, theme));
      if (rest < 4.5) under.push(`${theme} chip label is ${rest.toFixed(4)}:1 on --panel2`);
      if (pressed < 4.5) under.push(`${theme} pressed chip is ${pressed.toFixed(4)}:1 on --${onBg}`);
    }
    expect(under).toEqual([]);
    // ...and the mix is really doing the work: --muted alone does NOT clear the
    // floor in light. Without this leg the test passes with the mix deleted.
    expect(contrast(token("muted", "light"), token("panel2", "light"))).toBeLessThan(4.5);
  });

  test("the DISABLED chip is under the floor on purpose, and stays where it was put", () => {
    // The third state, and the one with an EXEMPTION rather than a floor: WCAG
    // 1.4.3 does not apply the contrast minimum to text that is part of an
    // inactive control, and being visibly unavailable is what the state is for.
    // So this does not assert 4.5 — it asserts the two things the exemption
    // does not cover, both computed from the sheet rather than read off it:
    // the text stays legible, and it stays clearly quieter than an ACTIVE chip,
    // which is the claim the dimming makes.
    //
    // THE 1.75 FLOOR IS A MEASURED RUNG, not a standard. At the shipped .45 the
    // composite is 2.22:1 dark and 1.86:1 light; dimming further to .40 puts
    // light at 1.72 and fails here. There is no opacity that reaches 4.5 —
    // .70 is still 2.85 in light — because the box's own background fades with
    // its text, which is why the exemption is the argument and not a target.
    //
    // OPACITY COMPOSITES THE WHOLE BOX, background included, so the ink is not
    // dimmed against --panel2 but against what --panel2 itself has become over
    // the page's --bg. Getting that wrong overstates the ratio.
    const empty = /\.pl-chip-empty \{[^}]*opacity:\s*\.?(\d+)/s.exec(STYLE);
    expect(empty).not.toBeNull();
    const alpha = Number(`0.${empty![1]}`);
    const share = Number(
      /\.pl-chip \{[^}]*color: color-mix\(in srgb, var\(--muted\) (\d+)%, var\(--fg\)\)/s.exec(STYLE)![1],
    ) / 100;
    for (const theme of ["dark", "light"] as const) {
      const ink = mix(token("muted", theme), token("fg", theme), share);
      const page = token("bg", theme);
      const dimmed = contrast(mix(ink, page, alpha), mix(token("panel2", theme), page, alpha));
      const active = contrast(ink, token("panel2", theme));
      expect(dimmed).toBeGreaterThan(1.75);
      expect(dimmed).toBeLessThan(active);
    }
  });

  test("a pill ink is its base token's hue, not a fresh colour", () => {
    // The point of the split is contrast, not a repaint: the light values are
    // the smallest darkening of each base that clears the floor, and dark
    // repeats the base outright. A ratio between the two of more than 1.25:1
    // would be a different colour wearing the same name.
    for (const [pill, base] of [
      ["muted-pill", "muted"],
      ["accent2-pill", "accent2"],
      ["warn-pill", "warn"],
      ["plan-plan-pill", "plan-plan"],
      ["accent-pill", "accent"],
    ] as const) {
      expect(token(pill, "dark")).toBe(token(base, "dark"));
      const drift = contrast(token(pill, "light"), token(base, "light"));
      expect(drift).toBeLessThan(1.25);
    }
  });
});

// --- the Fable card's calibration corner --------------------------------------
//
// Three rules carry the whole behaviour of the control that moved into the card
// header, and NONE of them can fail a layout-free suite: delete any one and
// every test in this repo stays green while the page misbehaves. A review round
// measured each cost on the live page; these pin that the rules still exist and
// still say what was measured.
describe("the calibration corner's rules are all still declared", () => {
  const rules = [...RULES.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    sel: m[1]!.trim(),
    body: m[2]!,
  }));
  const declared = (selHas: (sel: string) => boolean, decl: RegExp) =>
    rules.some((r) => selHas(r.sel) && decl.test(r.body));

  test("an open form is PINNED to the end of the header row", () => {
    // .limit-top is space-between; hiding the label leaves one flex item, which
    // space-between puts at flex-START. Without this the form opened 205px to
    // the left of the badge that had just been clicked (badge x=595.5, input
    // x=390.2 at 1440px). The .cal-wrap rule cannot stand in for it — that box
    // is content-sized, so its own justify-content has nothing to distribute.
    expect(
      declared(
        (s) => s.includes(".limit-top:has(.cal-input)") && !s.includes(".limits-panel"),
        /justify-content:\s*flex-end/,
      ),
    ).toBe(true);
  });

  test("...and the phone arm puts space-between BACK, because the label stays", () => {
    // Both halves of the desktop rule are undone there, not just the display:
    // with the label restored there are two flex items again, and flex-end
    // slides the label off the card's left edge (x=12 -> 82.3 at 390px).
    expect(
      declared(
        (s) => s.includes(".limits-panel") && s.includes(".limit-top:has(.cal-input)"),
        /justify-content:\s*space-between/,
      ),
    ).toBe(true);
  });

  test("a silent error span is display:none, not a 4px flex line", () => {
    // The span is always in the DOM (paintDraft writes into whichever one is on
    // the page), so .cal-err's flex-basis:100% would give the ordinary no-error
    // form a second line: measured .limit-top 23 -> 27, cards 313 -> 317.
    expect(declared((s) => s.includes(".cal-err:empty"), /display:\s*none/)).toBe(true);
  });

  test("the opener looks clickable in both card shapes", () => {
    // .cal-open is the only cursor the control has after the move — the old
    // `.limit-note a` matched nothing once the note line went — and it is half
    // of a.badge.cal-open:hover, the only other desktop signal that a badge
    // which looks exactly like the non-interactive one is in fact a control.
    expect(declared((s) => s.includes(".cal-open"), /cursor:\s*pointer/)).toBe(true);
  });
});
