import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { INDEX_HTML } from "../src/server";

/**
 * THE STYLESHEET HAS NO COMPILER. It is a 2,800-line template literal, since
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
    // Five blocks share it today (.sheet-stats, .limits-panel, .sp-palette,
    // the Pipeline page's census grid, and the layout above). A sixth written
    // at 600 or 480 would put two phone layouts in play at widths between them,
    // which is the kind of thing only a real device catches — so the count is
    // allowed to grow at THIS width and the width list is not.
    const widths = [...RULES.matchAll(/@media\s*\(max-width:\s*(\d+)px\)/g)].map((m) => m[1]);
    expect([...new Set(widths)].sort()).toEqual(["1100", "560", "820"]);
    expect(phoneBlocks.length).toBe(5);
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

  test("the live panel full-bleeds with a NEGATIVE margin-inline, under both parents", () => {
    // `-12px` cannot be matched by the positive pattern below and vice versa:
    // `\s*` cannot step over the minus sign.
    const rule = phoneRuleWith(/margin-inline:\s*-12px/);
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
