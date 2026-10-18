import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  AgentProseReader,
  agentProseKey,
  MAX_AGENTS_PER_POLL,
  PROSE_CACHE_MAX,
  sanitizeProse,
  SENTENCE_MAX_CHARS,
  SENTENCE_MAX_LINES,
  TAIL_FINAL_BYTES,
  TAIL_FIRST_BYTES,
  TAIL_RETRY_BYTES,
  type AgentProseTarget,
  type AgentSentence,
} from "../src/agent-prose";
import { tailScan } from "../src/transcripts";

/**
 * The real agent transcript this suite is built on — a reviewer subagent's own
 * `agent-*.jsonl`, payloads truncated, structure untouched: 18 lines, three of
 * them assistant prose, the last of which is the closing report at EOF. Its
 * session and agent ids are the real pair, which is what makes the ownership
 * guards testable at all.
 */
const FIXTURE = join(import.meta.dir, "fixtures", "agent-tail.jsonl");
const SESSION = "e36af3ae-bdb0-43ea-a408-0de89e117480";
const AGENT = "a2e25a3be7c44fc4b";
/** The closing report's first words and its own stamp. */
const LAST_SENTENCE_START = "## Verdict on the shape";
const LAST_SENTENCE_ISO = "2026-08-07T09:55:45.141Z";
/** The prose two entries earlier — what a reader that skipped the last must find. */
const EARLIER_SENTENCE = "Now let me read the supporting context.";

let dir: string;
const fixtureLines = (): string[] => readFileSync(FIXTURE, "utf8").split("\n").filter(Boolean);

/** Write a transcript into the temp dir and return its absolute path. */
function transcript(name: string, lines: string[]): string {
  const path = join(dir, name);
  writeFileSync(path, lines.length ? lines.join("\n") + "\n" : "");
  return path;
}

/**
 * A filler line of roughly `bytes` bytes that is a VALID transcript entry with
 * no prose in it — a tool call, which is what really separates an agent's
 * sentences.
 */
function filler(bytes: number, i: number): string {
  const line = JSON.stringify({
    type: "assistant",
    isSidechain: true,
    sessionId: SESSION,
    agentId: AGENT,
    uuid: `filler-${i}`,
    timestamp: "2026-08-07T09:53:00.000Z",
    message: { role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "Read", input: { pad: "" } }] },
  });
  const pad = Math.max(0, bytes - line.length);
  return line.replace('"pad":""', `"pad":"${"x".repeat(pad)}"`);
}

const target = (over: Partial<AgentProseTarget> = {}): AgentProseTarget => ({
  sessionId: SESSION,
  agentId: AGENT,
  file: FIXTURE,
  lastActivityIso: "2026-08-07T09:55:45.141Z",
  ...over,
});

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-prose-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/**
 * THE SENTENCE SANITIZER, table first.
 *
 * `sanitizeOneLine`'s sibling and the prose payload's whole mechanism: it keeps
 * what that one flattens (newlines, and therefore lists, paragraphs and fences)
 * while keeping everything that made it safe. The cases below are one per rule,
 * because every rule here exists to stop one specific thing reaching the panel.
 */
describe("sanitizeProse", () => {
  const cut = (raw: unknown, max = SENTENCE_MAX_CHARS, lines = SENTENCE_MAX_LINES) =>
    sanitizeProse(raw, max, lines);

  test("newlines survive — the one thing that changed", () => {
    // `sanitizeOneLine` returns "Line one. Line two." for this. 88.3% of the
    // main loop's newest lines and 99.6% of a subagent's carry a newline, so
    // that collapse was destroying the structure of nearly every sentence the
    // panel drew, server-side, before the client could decide anything.
    expect(cut("Line one.\n\nLine two.")).toEqual({
      text: "Line one.\n\nLine two.",
      truncated: false,
      skipped: [],
    });
  });

  test("line endings normalize, blank runs collapse, edges are trimmed", () => {
    expect(cut("a\r\nb\rc")!.text).toBe("a\nb\nc");
    // A paragraph break stays ONE blank line: a page of them is not structure.
    expect(cut("a\n\n\n\n\nb")!.text).toBe("a\n\nb");
    expect(cut("\n\n  a\n\n  ")!.text).toBe("  a");
  });

  test("leading indentation is kept and interior runs are not", () => {
    // The indent is what tells a nested list item from its parent and a fenced
    // line from its fence; a run of spaces mid-sentence is just wasted budget.
    // A trailing run is markdown's hard-break spelling, which means nothing once
    // real newlines survive.
    expect(cut("  - one\n    - two   \n      three")!.text).toBe("  - one\n    - two\n      three");
    expect(cut("a     b")!.text).toBe("a b");
  });

  test("controls and BIDI overrides are stripped exactly as `sanitizeOneLine` strips them", () => {
    // Same set, minus the newline. A tab is a control whose width belongs to
    // the terminal that wrote it; the direction marks reorder a row invisibly.
    expect(cut("a\u0000b\tc\u007fd")!.text).toBe("a b c d");
    for (const c of ["‮", "‪", "⁦", "⁩", "‎", "‏", "؜"]) {
      expect(cut(`a${c}b`)!.text).toBe("a b");
    }
    // A ZWSP is invisible AND is not `\s`, so without it in the class a
    // ZWSP-only line came back as a visibly empty string instead of null.
    expect(cut("​​")).toBeNull();
    expect(cut("  \n\t\n ")).toBeNull();
    expect(cut(undefined)).toBeNull();
    expect(cut(7)).toBeNull();
  });

  test("the char cap keeps the ellipsis inside itself", () => {
    // SIZED OFF THE CONSTANT, not off the number it happened to hold: this
    // assertion was `"x".repeat(500)` against a 240 cap and silently stopped
    // testing anything the moment PR 4 raised it to 1000 — 500 characters no
    // longer reach the cap at all, so the "it was cut" assertions below were
    // being made about a text that was never cut.
    const long = cut("x".repeat(SENTENCE_MAX_CHARS * 2))!;
    expect(long.text.length).toBe(SENTENCE_MAX_CHARS);
    expect(long.text.endsWith("…")).toBe(true);
    expect(long.truncated).toBe(true);
    // The boundary itself is kept whole rather than ellipsized — and a text that
    // was not cut says so, which is the flag's whole job.
    const exact = cut("y".repeat(SENTENCE_MAX_CHARS))!;
    expect(exact).toEqual({
      text: "y".repeat(SENTENCE_MAX_CHARS),
      truncated: false,
      skipped: [],
    });
  });

  test("the line cap bounds what the char cap cannot", () => {
    // 240 characters is 120 lines of `a\n`. The char cap says how much text a
    // row carries; only this one says how TALL it can get.
    const many = cut(Array.from({ length: 40 }, (_, i) => `l${i}`).join("\n"))!;
    expect(many.text.split("\n").length).toBe(SENTENCE_MAX_LINES);
    expect(many.text.endsWith("l15…")).toBe(true);
    expect(many.truncated).toBe(true);
    expect(cut("a\nb\nc", SENTENCE_MAX_CHARS, 2)!.text).toBe("a\nb…");
  });

  test("the cut never splits an astral pair", () => {
    // Emoji are routine in model prose and `slice` counts UTF-16 units: a cut
    // between the surrogates ships a lone high half that renders as U+FFFD.
    // The pair straddles the cut: `limit` is `max - 1`, so filling to two
    // characters short of it puts the high half exactly ON the boundary.
    const pad = SENTENCE_MAX_CHARS - 2;
    const out = cut("x".repeat(pad) + "\u{1f44d} tail")!.text;
    expect(out).toBe("x".repeat(pad) + "…");
    expect(/[\ud800-\udbff]/.test(out)).toBe(false);
    // A pair that ends BEFORE the cut is untouched.
    expect(
      cut("\u{1f44d}" + "x".repeat(SENTENCE_MAX_CHARS + 60))!.text.startsWith("\u{1f44d}"),
    ).toBe(true);
  });

  test("the cut walks back off each dangling construct", () => {
    // One case per rule. `max` is small so the input is readable; the rules do
    // not know what the cap is.
    const cases: [string, string, number][] = [
      // A `**` with no partner, and the half of one the cut landed inside.
      ["abc **Findings and more", "abc…", 20],
      ["abcdefghij klmno **X", "abcdefghij klmno…", 19],
      // ...but a CLOSED pair is not a dangling one, and its closer stays.
      ["**bold** tail here x", "**bold** tail here…", 19],
      // An inline code span the cut opened.
      ["run `bun test --all`", "run…", 19],
      // A link whose url never closed, and one whose label never did.
      ["see [plan](http://x)", "see…", 19],
      ["read [the long label", "read…", 19],
      // A bullet with nothing after it: the cut landed just past the marker of
      // the next block, and a lone `-` on the last line says nothing.
      ["first line\n- second", "first line…", 14],
      // A dropped construct can expose another — the link goes, and what it
      // uncovers is a dangling `**`.
      ["ok **see [plan](http://x)", "ok…", 20],
    ];
    for (const [input, expected, max] of cases) {
      expect(cut(input, max)).toEqual({ text: expected, truncated: true, skipped: [] });
    }
    // AND THE HONEST EDGE: a cut that is nothing BUT a dangling construct walks
    // back to nothing — and then falls back to the BLIND slice rather than to
    // null, because null here was a bug with two different faces (see
    // `sanitizeProse`'s doc and the null-fallback test below).
    expect(cut("**see [plan](http://x)", 20)).toEqual({
      text: "**see [plan](http:/…",
      truncated: true,
      skipped: [],
    });
  });

  /**
   * THE FIX ROUND, ONE ROW PER FINDING.
   *
   * Every input here is a reviewer's own reproduction, and every one of them
   * came off this sanitizer before the round: the table is the record of what it
   * used to do, not a set of cases invented to pass.
   */
  test("the fix round's ten findings, each pinned by its own repro", () => {
    // 2. A CLOSING FENCE IS NOT AN INLINE SPAN. The backtick-parity rule sliced
    // the closer to `` — an OPEN fence plus garbage — from a cut whose fences
    // were balanced. Both cap paths reached it.
    expect(cut("b".repeat(300) + "\n```\nxy\n```\nmore", 240)!.text).not.toMatch(/`{1,2}…?$/);
    expect(cut("a\n```\nxy\n```\nmore", 240, 4)!.text).toBe("a\n```\nxy…\n```");
    // A cut THROUGH a fence marker drops the remnant instead of shipping it, and
    // the fence above it then correctly reads as open.
    expect(cut("b".repeat(229) + "\n```\nxy\n```\nmore", 240)!.text).toEndWith("\nxy…");

    // 3. A BALANCED ITALIC KEEPS ITS CLOSER. `endsWith("*")` fired on `*this*`.
    expect(cut("abcdefg *hi* jkl", 13)!.text).toBe("abcdefg *hi*…");
    // ...while a genuinely open one still goes.
    expect(cut("abcdefghij klmno **X", 19)!.text).toBe("abcdefghij klmno…");
    expect(cut("abcdefghij klmn *op", 18)!.text).toBe("abcdefghij klmn…");

    // 4. THE LINE CAP DOES NOT WALK BACK OVER COMPLETE LINES. Three real shapes
    // the parity and link rules were deleting: an exponent, a prose backtick and
    // a citation. All three are the model's own line, whole.
    expect(cut("one\ntwo\nUse 2**32 as the bound.\nfour", 240, 3)!.text).toBe(
      "one\ntwo\nUse 2**32 as the bound.…",
    );
    expect(cut("one\ntwo\nUse ` as the delimiter.\nfour", 240, 3)!.text).toBe(
      "one\ntwo\nUse ` as the delimiter.…",
    );
    expect(cut("one\ntwo\nsee [Smith 2020\nfour", 240, 3)!.text).toBe(
      "one\ntwo\nsee [Smith 2020…",
    );
    // The one rule that DOES survive on that path: a line that is only a marker.
    expect(cut("one\ntwo\n-\nfour", 240, 3)!.text).toBe("one\ntwo…");

    // 5. AN EVEN-COUNT BACKTICK FRAGMENT IS STILL A FRAGMENT. Parity said clean;
    // the row carried a lone ``. Judged by runs, so a complete span survives.
    expect(cut("abcdefghij klmnop ``xyz", 21)!.text).toBe("abcdefghij klmnop…");
    expect(cut("abcdefghi `x` klmnopq rst", 21)!.text).toBe("abcdefghi `x` klmnop…");

    // 7. THE THREE UNICODE LINE SEPARATORS COUNT AS LINES, because a browser
    // breaks on them. Before this they were one "line" that rendered as forty.
    for (const sep of ["\u0085", "\u2028", "\u2029"]) {
      expect(cut(`a${sep}b`)!.text).toBe("a\nb");
    }
    const separated = cut(Array.from({ length: 40 }, (_, i) => `L${i}`).join("\u2028"))!;
    expect(separated.text.split("\n").length).toBe(SENTENCE_MAX_LINES);
    expect(separated.truncated).toBe(true);
    // ...and the invisible set is spaced, not passed through.
    for (const c of ["\u00a0", "\u00ad", "\u2060", "\ufeff", "\u0080", "\u200b"]) {
      expect(cut(`a${c}b`)!.text).toBe("a b");
    }

    // 8. AN INVISIBLE-ONLY LINE IS NOTHING AT ALL, which is a `null` and never a
    // blank row — the one output the agent reader must not produce.
    expect(cut("\u00a0\u00a0")).toBeNull();
    expect(cut("\u200b")).toBeNull();
    expect(cut("a\u00a0\u00a0")!.text).toBe("a");

    // 9. `max` OF 0 OR 1 CANNOT RETURN MORE THAN `max`. `slice(0, max - 1)` with
    // max 0 returned the WHOLE text. Unreachable from either producer; the
    // invariant is documented, so it is pinned.
    for (const max of [0, 1]) {
      const r = cut("hello world", max);
      expect(r === null || r.text.length <= max).toBe(true);
    }

    // 10. LEADING TABS ARE INDENTATION, not controls. `\t` sat in the control
    // class and the whole indent came back as one space.
    expect(cut("\t\tindented")!.text).toBe("    indented");
    expect(cut("a\tb")!.text).toBe("a b");
  });

  test("a walk-back that consumes the cut falls back to the blind slice, never to null", () => {
    // FINDING 6, AND IT HAD TWO FACES. `routes.ts` memoized the null and the
    // session row drew NO sentence; the agent reader read the null as "keep
    // walking backwards" and served an OLDER line whose stale `atIso` the
    // `toolsSince` ring then counted against. Both producers call this one
    // function, so the fallback fixes both.
    const opened = cut("[" + "a".repeat(SENTENCE_MAX_CHARS + 60))!;
    expect(opened).not.toBeNull();
    expect(opened.truncated).toBe(true);
    expect(opened.text.length).toBe(SENTENCE_MAX_CHARS);
    expect(opened.text.startsWith("[a")).toBe(true);
    // NULL SURVIVES FOR GENUINELY NOTHING, which is the other half of the
    // contract and the reason every caller's null branch stays.
    expect(cut("")).toBeNull();
    expect(cut("   ")).toBeNull();
    expect(cut(undefined)).toBeNull();
  });

  test("the per-line rtrim is linear, not quadratic — a latent server stall", () => {
    // FINDING 1, AND THE ONLY PERFORMANCE ASSERTION IN THIS SUITE. `/[ ]+$/`
    // retries at every position of a run that does not reach the end: one line
    // of 200,000 spaces measured 26.9 SECONDS inside `/api/live`, which is
    // single-threaded, so the poll and every heartbeat POST behind it wait.
    // The bound is loose by three orders of magnitude on purpose — this fails on
    // a return to the quadratic spelling and on nothing else.
    const started = performance.now();
    // An interior run: the rtrim has to walk past 200,000 spaces and fail, which
    // is the exact shape it used to walk 200,000 times.
    expect(cut("a" + " ".repeat(200_000) + "b")!.text).toBe("a b");
    // And 400 KB of padded lines, the shape a wide terminal paste really has.
    expect(cut(("y" + " ".repeat(4_000) + "\n").repeat(100))!.text.startsWith("y")).toBe(true);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test("an unterminated fence is marked, never walked back", () => {
    // Walking back off an open fence means deleting to its opening line — on a
    // turn that leads with a code block, the whole sentence. And "balancing" a
    // `**` inside a code block corrupts the block's content: in there it is
    // text, not markup. So the cut is left exactly as it fell and `truncated`
    // is what tells a renderer to close the block itself.
    //
    // EVERY INPUT HERE OPENS WITH A LINE OF PROSE (`x\n`), and since
    // live-uniform PR 4 that is load-bearing rather than cosmetic: a fence in
    // the FIRST position is now dropped whole by the leading-fence skip, so
    // these inputs would never reach the walk-back at all without it and the
    // test would be asserting the skip's behaviour under the walk-back's name.
    // The prefix costs two characters, so each `max` is two higher than the
    // number that frames the case, and each expectation is `x\n` + what it was.
    // The skip's own contract is pinned in its own describe block below.
    expect(cut("x\n```\n**bold text here x", 22)).toEqual({
      text: "x\n```\n**bold text her…",
      truncated: true,
      skipped: [],
    });
    // CommonMark's other fence spelling is protected on exactly the same path.
    expect(cut("x\n~~~\n**bold text here x", 22)).toEqual({
      text: "x\n~~~\n**bold text her…",
      truncated: true,
      skipped: [],
    });
    // A shorter run does not close a longer opener, and text after a run makes
    // it code content rather than a closing fence. Inline markup following both
    // therefore remains literal code and is never walked off.
    expect(cut("x\n````\n```\n**bold code content x", 27)).toEqual({
      text: "x\n````\n```\n**bold code con…",
      truncated: true,
      skipped: [],
    });
    expect(cut("x\n```js\n```not-a-close\n**bold code x", 32)).toEqual({
      text: "x\n```js\n```not-a-close\n**bold c…",
      truncated: true,
      skipped: [],
    });
    // A CLOSED fence above the cut changes nothing: the walk-back applies
    // normally to the prose after it.
    expect(cut("x\n```\nx\n```\nrun `bun te", 22)).toEqual({
      text: "x\n```\nx\n```\nrun…",
      truncated: true,
      skipped: [],
    });
  });

  /**
   * THE SECOND FIX ROUND — the findings a diff-scoped verifier raised against
   * the first round's commits, plus the review of the fenced-truncation commit
   * that landed after its scope.
   *
   * The rows here are the CONSTRUCT-LEVEL contract in full: the corpus probe
   * below no longer asserts any of it, for the reason stated there, so if a
   * fence, a fallback or the mark's position is pinned anywhere it is pinned
   * here.
   */
  test("a fence is a fence at any indent, in either spelling", () => {
    // FINDING B. All three fence-shaped rules said `^[ ]{0,3}` — CommonMark's
    // rule for what is a fence at all — so a fence indented four spaces (an
    // ordinary nested-list code block) was neither exempted from the walk-back
    // nor counted by `hasOpenFence`. The parity rule mangled the closer to
    // ` `` `, the run-stripper then deleted THAT, and the line vanished from
    // the row leaving an opener above it that nothing knew was open.
    expect(cut("z".repeat(231) + "\n    ```" + "\nmore", 240)!.text).toEndWith("\n    ```…");
    // The other half of the same asymmetry: content inside an INDENTED open
    // fence is code, and the walk-back must leave it alone exactly as it leaves
    // the unindented case alone.
    // Prefixed for the reason the block above states: a first-position fence is
    // the SKIP's case now, not the walk-back's.
    expect(cut("x\n    ```\n**bold text here x", 22)).toEqual({
      text: "x\n    ```\n**bold text…",
      truncated: true,
      skipped: [],
    });
    expect(cut("x\n```\n**bold text here x", 22)!.text).toBe("x\n```\n**bold text her…");
    // And the closing-fence protection reaches both spellings at any depth —
    // `~~~…` is no more a closer than ` ``…` is.
    expect(cut("a\n    ```\nxy\n    ```\nmore", 240, 4)!.text).toBe("a\n    ```\nxy…\n    ```");
    expect(cut("a\n~~~\nxy\n~~~\nmore", 240, 4)!.text).toBe("a\n~~~\nxy…\n~~~");
  });

  test("indentation alone never turns content into a null", () => {
    // FINDING C. Leading tabs expand to two spaces each, so 130 of them are a
    // 260-character indent: the whole 239-char cut was indentation, the blind
    // slice rtrimmed to empty, and the emptiness test killed a turn that had
    // real content in it — which both producers read as "this actor has said
    // nothing". The indent is dropped and the CONTENT is served.
    expect(cut("\t".repeat(130) + "real content", 240)).toEqual({
      text: "real content",
      truncated: false,
      skipped: [],
    });
    expect(cut(" ".repeat(250) + "real content", 240)!.text).toBe("real content");
    // Long content behind a long indent is cut normally, not nulled.
    const long = cut(" ".repeat(250) + "c".repeat(400), 240)!;
    expect(long.text).toBe("c".repeat(239) + "…");
    expect(long.truncated).toBe(true);
    // The two cases this must NOT change: genuinely nothing is still null, and
    // an indent that FITS is the model's own indentation and is kept whole.
    expect(cut(" ".repeat(250))).toBeNull();
    expect(cut(" ".repeat(239) + "x", 240)).toEqual({
      text: " ".repeat(239) + "x",
      truncated: false,
      skipped: [],
    });
  });

  test("the truncation mark precedes a closing fence, and only then", () => {
    // THE REVIEWED COMMIT'S CONTRACT. CommonMark permits only spaces after a
    // closing fence, so `…` appended to a balanced final ``` turns the closer
    // back into code content. The mark goes on the line before it instead, the
    // total length is unchanged, and `said.text` therefore does NOT always end
    // in `…` — which is why `truncated` is the flag and the ellipsis is not.
    const fenced = cut("a\n```\nxy\n```\nmore", 240, 4)!;
    expect(fenced.text).toBe("a\n```\nxy…\n```");
    expect(fenced.truncated).toBe(true);
    // The cap is a cap either way: the mark costs one character wherever it goes.
    for (let n = 228; n <= 235; n++) {
      const r = cut("z".repeat(n) + "\n```\nxy\n```\nmore", 240)!;
      expect(r.text.length).toBeLessThanOrEqual(SENTENCE_MAX_CHARS);
      expect(r.text).toContain("…");
    }
    // AN OPEN fence's last line is an OPENER, not a closer, and an opener's info
    // string is the one place the mark may go — so this branch is gated on
    // `hasOpenFence` and appends normally here. Prefixed with a prose line since
    // PR 4, for the leading-fence skip's sake: without it the fence is in first
    // position, the skip takes the whole turn, and there is no mark to place.
    expect(cut("x\n```\nmore", 240, 2)!.text).toBe("x\n```…");
    // Everywhere else the mark is the final character, which is the common case.
    expect(cut("x".repeat(SENTENCE_MAX_CHARS * 2))!.text.endsWith("…")).toBe(true);
  });

  test("a balanced closing fence is served intact — it is not a dangling backtick", () => {
    // 17 OF THIS CORPUS'S 60,000 SENTENCES ARE THIS SHAPE, and a naive
    // backtick-parity check calls every one of them a leak: the last line is
    // ` ``` `, which is three backticks, which is odd. It is a CLOSER, and
    // `walkBackLine` exempts it by design. Pinned here because the corpus probe
    // below no longer runs any construct check that could pin it.
    const closed = cut("run this:\n```\nbun test\n```\nand then more prose", 240, 4)!;
    expect(closed.text).toBe("run this:\n```\nbun test…\n```");
    // Fences balanced, nothing rewritten, and the block is still a block.
    expect((closed.text.match(/^[ ]*```/gm) ?? []).length).toBe(2);
  });

  test("the blind-slice fallback serves the fragment, dangling markup and all", () => {
    // THE DOCUMENTED CARVE-OUT in the "no dangling construct at the cut"
    // promise, and the rows that make the corpus probe's construct checks
    // unusable. When the ENTIRE cut is one unterminated construct the walk-back
    // empties it and the blind surrogate-safe slice is served instead —
    // `truncated: true`, markup and all. Measured over 60,000 real sentences it
    // fires on 26, 0.9% of the 21,929 that were cut, and every one is a turn
    // that opened with a JSON payload rather than with prose. That is the blob
    // renderer's problem; serving nothing (session row) or a STALE line (agent
    // row) was this function's, and was worse.
    //
    // Both classes below are real corpus shapes, reduced. They pin the CURRENT
    // intended output, so a later blob-handling PR that changes it changes this.
    //
    // AN EXPLICIT CAP, ASSERTED AGAINST ITSELF. These rows pass their own `max`
    // so the inputs stay readable, and the length assertions therefore belong to
    // THAT number rather than to `SENTENCE_MAX_CHARS` — which they were spelled
    // as while the two happened to be equal, and which broke the moment PR 4
    // raised the shipped cap without changing anything these rows test.
    const CAP = 240;
    const payload = cut(
      '[{"id":"19f94ff83fa962a7","source":"email","sender":"' + "x".repeat(400),
      CAP,
    )!;
    expect(payload.truncated).toBe(true);
    expect(payload.text.length).toBe(CAP);
    expect(payload.text.startsWith('[{"id":')).toBe(true);
    // ...and it really is dangling: an unclosed `[` on the served line.
    expect(payload.text).not.toContain("]");

    const bold = cut("**" + "y".repeat(400), CAP)!;
    expect(bold.truncated).toBe(true);
    expect(bold.text.startsWith("**y")).toBe(true);
    expect((bold.text.match(/\*\*/g) ?? []).length).toBe(1);

    // The shipped repro from the first round is the same mechanism, kept — at
    // the shipped cap, so it has to be long enough to reach it.
    expect(cut("[" + "a".repeat(SENTENCE_MAX_CHARS + 60))!.text.startsWith("[a")).toBe(true);
  });
});

/**
 * THE LEADING-FENCE SKIP (live-uniform PR 4), which is a SELECTION rule and not
 * a rendering one — which is the whole reason it lives on this side of the wire.
 *
 * The case it exists for: 19.8% of the messages this panel draws open with a
 * fenced block, and 18.0% of everything it draws is a fenced block and NOTHING
 * else. Capping before the skip spends the whole 1000-character budget on JSON
 * and truncates away the only prose the turn contained; skipping first means the
 * caps bind on what the reader is actually going to read.
 */
describe("sanitizeProse — the leading-fence skip", () => {
  const cut = (raw: unknown, max = SENTENCE_MAX_CHARS, lines = SENTENCE_MAX_LINES) =>
    sanitizeProse(raw, max, lines);

  test("a payload ahead of the prose is dropped, and the prose is what is served", () => {
    // The corpus shape this rule was written from, reduced: a tool-ish JSON
    // dump, then the sentence that says what it meant.
    expect(cut('```json\n[{"id":1}]\n```\nNo unread emails worth notifying about.')).toEqual({
      text: "No unread emails worth notifying about.",
      truncated: false,
      skipped: [{ lang: "json", bytes: 10 }],
    });
  });

  test("a turn that is nothing but a payload is an EMPTY sentence, not a null", () => {
    // The chip case, and the reason `text: ""` had to become legal: the row
    // draws `⟨json 11 B⟩ no prose in this turn` instead of eight lines of JSON.
    // A null here would draw NO row at all, which is the 18.0% regression PR 1
    // accepted as temporary.
    expect(cut('```json\n[{"id":1}]\n```')).toEqual({
      text: "",
      truncated: false,
      skipped: [{ lang: "json", bytes: 10 }],
    });
    // AND GENUINELY NOTHING IS STILL NULL — the other half of the contract, and
    // the reason every caller's null branch stays exactly where it was.
    expect(cut("   ")).toBeNull();
    expect(cut("")).toBeNull();
  });

  test("an unterminated leading fence consumes the turn", () => {
    // There is no sentence under an open block: the turn IS the block. This is
    // the case that makes the empty-text result reachable from real data, and
    // it is why a leading fence never reaches the walk-back any more.
    const r = cut("```sh\nmake test\nand it never closes")!;
    expect(r.text).toBe("");
    expect(r.skipped).toEqual([{ lang: "sh", bytes: 29 }]);
  });

  test("only a LEADING fence is skipped — a heading in front of one protects it", () => {
    // The rule is positional, and deliberately so: a turn that opens with prose
    // is a turn whose sentence is already the first thing in it, and dropping
    // its code block would be deleting content the reader can see the point of.
    const r = cut("## Result\n\n```json\n[1]\n```\ntrailing words")!;
    expect(r.skipped).toEqual([]);
    expect(r.text).toBe("## Result\n\n```json\n[1]\n```\ntrailing words");
  });

  test("blank lines between blocks are part of the run, and each block is itemised", () => {
    const r = cut("```json\n[1]\n```\n\n```sh\nls\n```\n\nthen the sentence")!;
    expect(r.text).toBe("then the sentence");
    expect(r.skipped).toEqual([
      { lang: "json", bytes: 3 },
      { lang: "sh", bytes: 2 },
    ]);
  });

  test("a fence with no info string reports an empty lang, not a guess", () => {
    const r = cut("```\nraw\n```\nthe words")!;
    expect(r.skipped).toEqual([{ lang: "", bytes: 3 }]);
    expect(r.text).toBe("the words");
  });

  test("the closer must match the opener's character and width", () => {
    // `hasOpenFence`'s rule, restated in the skip because the two MUST agree
    // about which lines are fences — a disagreement is a block that one of them
    // thinks is closed and the other thinks is open.
    // A 3-tilde run does not close a 4-tilde opener, so the block runs on.
    expect(cut("~~~~\nbody\n~~~\nstill code")!.text).toBe("");
    // ...and a matching-or-longer run of the SAME character does close it.
    expect(cut("~~~\nbody\n~~~~\nprose after")!.text).toBe("prose after");
    // A backtick run never closes a tilde block.
    expect(cut("~~~\nbody\n```\nstill code")!.text).toBe("");
  });

  test("a backtick fence whose info string holds a backtick is not a fence", () => {
    // CommonMark forbids backticks in a backtick fence's info string, and the
    // capture excludes them for a reason worth pinning: read as a fence, a line
    // of ORDINARY PROSE containing ``` and a backtick would open a block that
    // swallows the sentence under it.
    const r = cut("```a`b\nthis is not code\n```\nnor is this")!;
    expect(r.skipped).toEqual([]);
    expect(r.text.startsWith("```a`b")).toBe(true);
  });

  test("the skip runs BEFORE the caps, so the payload never spends the budget", () => {
    // The ordering claim, made falsifiable. With a payload larger than the whole
    // character cap in front of it, the sentence still arrives whole — which is
    // only true if the skip ran first.
    const r = cut("```json\n" + "9".repeat(SENTENCE_MAX_CHARS * 2) + "\n```\nthe real sentence")!;
    expect(r.text).toBe("the real sentence");
    expect(r.truncated).toBe(false);
    expect(r.skipped).toEqual([{ lang: "json", bytes: SENTENCE_MAX_CHARS * 2 }]);
  });

  test("the itemised list is bounded, and the bytes past the bound are not lost", () => {
    // Never fires on real data — the drawn corpus's longest leading run is ONE
    // block — so this is purely the unauthenticated-route bound.
    // Six blocks of one byte each: FOUR named entries and one aggregate, so the
    // bound itemises four rather than three. (A first version folded the
    // overflow INTO the fourth entry, which lost that block's own language to
    // describe blocks five and six.)
    const src = Array.from({ length: 6 }, (_, i) => `\`\`\`l${i}\nx\n\`\`\``).join("\n") + "\ntail";
    const r = cut(src)!;
    expect(r.text).toBe("tail");
    expect(r.skipped!.length).toBe(5);
    expect(r.skipped!.slice(0, 4)).toEqual([
      { lang: "l0", bytes: 1 },
      { lang: "l1", bytes: 1 },
      { lang: "l2", bytes: 1 },
      { lang: "l3", bytes: 1 },
    ]);
    // The fifth is the aggregate: the two that went past the bound, with a
    // cleared `lang` saying it is not one block of one kind.
    expect(r.skipped![4]).toEqual({ lang: "", bytes: 2 });
    // Nothing is silently dropped: the totals still add up to every byte skipped.
    expect(r.skipped!.reduce((n, b) => n + b.bytes, 0)).toBe(6);
  });

  test("a long info string is bounded rather than served whole", () => {
    // Model-authored text with nothing upstream capping it, landing in a chip
    // about eight characters wide.
    const r = cut("```" + "z".repeat(200) + "\nx\n```\nwords")!;
    expect(r.skipped![0]!.lang.length).toBeLessThanOrEqual(16);
    // AND THE BOUND DOES NOT SPLIT AN ASTRAL PAIR. `slice` counts UTF-16 units,
    // so a cut between the surrogates ships a lone half that renders as U+FFFD
    // in the chip — the same rule `cutProse` applies to the sentence, which this
    // path did not have until review found it. Eight emoji is 16 units, so the
    // bound lands exactly between the halves of the eighth.
    const emoji = cut("```x" + "\u{1f600}".repeat(8) + "\nb\n```\nwords")!;
    const lang = emoji.skipped![0]!.lang;
    expect(/[\ud800-\udbff]$/.test(lang)).toBe(false);
    expect(lang.length).toBeLessThanOrEqual(16);
  });

  test("bytes are the CONTENT's, in UTF-8, and exclude the fence lines", () => {
    // A three-byte character, so a byte count and a character count disagree and
    // the assertion can tell which one is being made.
    const r = cut("```txt\n€\n```\nafter")!;
    expect(r.skipped).toEqual([{ lang: "txt", bytes: 3 }]);
  });
});

/** This deployment's live database — the corpus the probe below runs on. */
const PROD_DB = join(import.meta.dir, "..", "data", "usage.db");
/** The acceptance item's floor: fewer than this many real sentences is no probe. */
const LEAK_MIN = 200;

/**
 * Everything a served sentence must never carry — the UNCONDITIONAL invariants,
 * judged INDEPENDENTLY of the sanitizer so this is a check on `sanitizeProse`'s
 * output rather than a restatement of its code.
 *
 * WHY THERE IS NO CONSTRUCT CHECK HERE ANY MORE, which is the second fix
 * round's largest single change to this file. The list used to end with seven
 * dangling-markup predicates, and run over 60,000 real sentences they flag 44.
 * Every one of the 44 was measured, and NONE of them is a leak:
 *
 *   * 17 are a BALANCED CLOSING FENCE as the last line. ` ``` ` is three
 *     backticks, which is odd parity, which the predicate called a dangling
 *     backtick — but `walkBackLine` exempts a bare fence by design and the
 *     truncation mark is placed before it precisely to keep it a closer. The
 *     check was calling correct output a leak.
 *   * 26 are the BLIND-SLICE FALLBACK doing exactly what it is documented to do
 *     (see `sanitizeProse`'s carve-out): a turn that opens with a JSON payload
 *     is one unterminated construct, the walk-back empties it, and the fragment
 *     is served with `truncated: true` because no sentence and a stale sentence
 *     were both worse. Asserting no-dangling-markup over corpus rows asserts
 *     the opposite of the shipped contract.
 *   * 1 is a COMPLETE MODEL LINE. When the walk-back drops a whole line, the
 *     line now at the end is one the model wrote entire and its `` `**` `` and
 *     `` `[` `` are its own inline code — the `atCut` distinction this module
 *     is built around. From outside, a served sentence carries no flag saying
 *     which path produced its last line, so the predicate cannot make it.
 *
 * At 44 in 60,000 a 400-row window went red in roughly a quarter of database
 * states: a coin flip that would have started failing within days. Three of the
 * five construct predicates were also literal re-implementations of
 * `walkBackLine`'s rules, so they could only ever have been a tautology or a
 * false alarm. The construct contract is pinned in the deterministic table
 * above instead, where the input is known and the intended output can be
 * written down.
 *
 * What remains is what a served sentence must satisfy REGARDLESS of how it was
 * produced: 0 of the same 60,000 violate any of it.
 */
function proseLeaks(text: string): string[] {
  const bad: string[] = [];
  const forbidden =
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/;
  if (forbidden.test(text)) bad.push("a control, BIDI or zero-width character");
  // NO SEPARATOR BUT `\n` MAY SURVIVE, and this one is a RENDERING check rather
  // than a taste one: a browser breaks on U+2028/U+2029/U+0085 even under
  // `white-space: normal`, so one that reaches the client is a row that ignores
  // both the line cap and the two-line clamp.
  if (/[\u0085\u2028\u2029]/.test(text)) bad.push("a raw Unicode line separator");
  // And no horizontal whitespace but the plain space: an NBSP counts as content
  // to the emptiness test and as nothing to the eye.
  if (/[^\S\n ]/.test(text)) bad.push("exotic horizontal whitespace");
  if (text.length > SENTENCE_MAX_CHARS) bad.push(`${text.length} chars`);
  if (text.split("\n").length > SENTENCE_MAX_LINES) bad.push(`${text.split("\n").length} lines`);
  if (/[ ]$/m.test(text)) bad.push("a trailing space on a line");
  if (/\n\n\n/.test(text)) bad.push("a run of blank lines");
  if (/^\n|\s$/.test(text)) bad.push("whitespace at an edge");
  // A LONE SURROGATE renders as U+FFFD, and `cutProse`'s astral-pair guard is
  // the only thing between the cut and one. Unpaired in either direction.
  if (/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text)) {
    bad.push("a lone surrogate half");
  }
  return bad;
}

/**
 * THE ACCEPTANCE PROBE — the prose payload's one empirical gate, run over REAL
 * model prose rather than the table above's hand-built cases.
 *
 * BOTH PRODUCERS, each through the code that actually serves it: the main loop's
 * half feeds `message_text` rows through `sanitizeProse` at the route's cap
 * (which is literally what `/api/live`'s memo does), and the agent half runs the
 * shipped `AgentProseReader` against real `agent-*.jsonl` files on this disk, so
 * it exercises the tail read, the ownership guards and the sanitizer together.
 *
 * READ-ONLY, AND SKIPPED WHERE THERE IS NO CORPUS. The database is opened
 * `readonly` and no transcript is written to. On a machine without
 * `data/usage.db` — a fresh clone, a CI runner that does not carry this
 * deployment's data — there is nothing real to probe and the suite skips rather
 * than passing vacuously; the deterministic table above is the always-on gate
 * and is now where every CONSTRUCT-level rule is pinned (see `proseLeaks`).
 * Fixturing 200 real sentences into the repo was the alternative and was
 * declined: it would commit hundreds of unreviewed lines of live model prose to
 * git to test a pure function.
 *
 * PINNED SAMPLE, `ORDER BY id ASC`. The window used to be the NEWEST 400 rows,
 * which is a different 400 every time ingest runs — so a probe that flagged
 * anything at a rate of 44 in 60,000 was a coin flip re-tossed on every commit.
 * The oldest 400 assistant rows are frozen for the life of this database
 * (`message_text` is append-only and `id` is monotonic), so a given database
 * state gives ONE verdict, today and next month. The cost is that the probe
 * never sees prose written after this row range, and it is a real cost — what
 * pays for it is that the invariants asserted here are the ones that held on
 * 60,000 of 60,000, so the sample is checking that a rule still applies rather
 * than hunting for the row where it does not. The AGENT half below is
 * deliberately still live (it reads whatever `agent-*.jsonl` files are on this
 * disk now), because its job is to exercise the tail read and the ownership
 * guards end to end rather than to hold a fixed set of sentences.
 */
describe.skipIf(!existsSync(PROD_DB))("sanitizeProse over the production corpus", () => {
  test(`holds every unconditional invariant on ≥${LEAK_MIN} real sentences`, async () => {
    const db = new Database(PROD_DB, { readonly: true });
    const seen: { where: string; text: string; truncated: boolean }[] = [];
    try {
      const rows = db
        .query(`SELECT text FROM message_text WHERE kind = 'assistant' ORDER BY id ASC LIMIT 400`)
        .all() as { text: string }[];
      for (const [i, r] of rows.entries()) {
        const s = sanitizeProse(r.text, SENTENCE_MAX_CHARS);
        if (s) seen.push({ where: `message_text row -${i}`, ...s });
      }
      // The agent half: the newest real (session, agent, own-file) triples, read
      // exactly as a poll reads them. A file the corpus knows and the disk no
      // longer has simply yields no sentence, which is the reader's own contract.
      const targets = db
        .query(
          `SELECT session_id AS sessionId, agent_id AS agentId,
                  MAX(CASE WHEN source_file LIKE '%/agent-%.jsonl' THEN source_file END) AS file,
                  MAX(timestamp) AS lastActivityIso
           FROM messages WHERE agent_id IS NOT NULL
           GROUP BY session_id, agent_id HAVING file IS NOT NULL
           ORDER BY lastActivityIso DESC LIMIT 120`,
        )
        .all() as AgentProseTarget[];
      const read = await new AgentProseReader({ cap: targets.length }).read(targets);
      for (const [key, s] of read.sentences) {
        // The result key is `session\u0000agent` — see `agentProseKey`.
        seen.push({ where: `agent ${key.slice(key.indexOf("\u0000") + 1)}`, text: s.text, truncated: s.truncated });
        // AN ARRAY ON EVERY REAL ROW, AND NOT NECESSARILY AN EMPTY ONE. This
        // asserted `null` before PR 4, and flipping it mechanically to `[]`
        // would have been wrong in the other direction: these are REAL agent
        // transcripts, some of which genuinely open with a payload, so pinning
        // `[]` would fail on exactly the rows the skip exists for. What is
        // unconditional is the SHAPE, plus the one implication that keeps an
        // empty sentence legible.
        expect(Array.isArray(s.skipped)).toBe(true);
        expect(s.skipped!.every((b) => typeof b.lang === "string" && b.bytes >= 0)).toBe(true);
        // A BLANK ROW IS THE ONE OUTPUT THIS READER MUST NEVER PRODUCE: an empty
        // sentence is legal only when there is a chip to draw in its place.
        if (!s.text) expect(s.skipped!.length).toBeGreaterThan(0);
      }
    } finally {
      db.close();
    }
    expect(seen.length).toBeGreaterThanOrEqual(LEAK_MIN);
    const leaks = seen
      .map((s) => ({ ...s, bad: proseLeaks(s.text) }))
      .filter((s) => s.bad.length > 0)
      .map((s) => `${s.where}: ${s.bad.join(", ")} — ${JSON.stringify(s.text.slice(-60))}`);
    expect(leaks).toEqual([]);
    // THE SHAPE FIELDS, over the same real rows: `truncated` is a boolean on
    // every one of them and nothing is serving `undefined` as "not cut".
    expect(seen.every((s) => typeof s.truncated === "boolean")).toBe(true);
    // And the probe is worth running: a sample with nothing cut in it exercises
    // neither cap and would pass on a sanitizer that never truncated at all.
    expect(seen.some((s) => s.truncated)).toBe(true);
    // AND THE PAYLOAD CARRIES THE STRUCTURE, which is the other half of the
    // acceptance item: before this PR every one of these was a single line.
    // Measured on this corpus the rate is 88.3% (main loop) and 99.6% (agents);
    // a quarter is a floor loose enough to survive a machine with a different
    // mix of sessions and tight enough to fail if the flattening ever returns.
    const multi = seen.filter((s) => s.text.includes("\n")).length;
    expect(multi / seen.length).toBeGreaterThan(0.25);
  });
});

describe("tailScan", () => {
  test("walks a real transcript backwards and stops at the first hit", async () => {
    const seen: number[] = [];
    let n = 0;
    const r = await tailScan(FIXTURE, TAIL_FIRST_BYTES, (line) => {
      seen.push(line.length);
      return ++n === 3;
    });
    expect(r).toEqual({ found: true, wholeFile: true, errored: false, linesOffered: 3 });
    expect(seen.length).toBe(3);
    // Newest first: the last line of the file is the first one offered.
    const lines = fixtureLines();
    expect(seen[0]).toBe(lines[lines.length - 1]!.length);
  });

  test("a window that did not reach byte 0 drops its half line", async () => {
    const lines = fixtureLines();
    const file = transcript("partial.jsonl", lines);
    const size = readFileSync(file).length;
    // A window that starts INSIDE the last line: the only complete line in it
    // is none at all, so nothing is offered and `wholeFile` is false.
    const offered: string[] = [];
    const r = await tailScan(file, 40, (line) => {
      offered.push(line);
      return false;
    });
    expect(size).toBeGreaterThan(1000);
    expect(offered).toEqual([]);
    // `linesOffered: 0` is the honest half of this: the window held no complete
    // line, so this pass examined nothing and `wholeFile: false` is the only
    // thing standing between it and a remembered miss.
    expect(r).toEqual({ found: false, wholeFile: false, errored: false, linesOffered: 0 });
  });

  test("a missing or unresolvable file is `wholeFile`, so no ladder retries it", async () => {
    expect(await tailScan(join(dir, "nope.jsonl"), TAIL_FIRST_BYTES, () => true)).toEqual({
      found: false,
      wholeFile: true,
      errored: false,
      linesOffered: 0,
    });
    // Relative key, no `sourceBase` to resolve it against.
    expect(await tailScan("subagents/agent-x.jsonl", TAIL_FIRST_BYTES, () => true)).toEqual({
      found: false,
      wholeFile: true,
      errored: false,
      linesOffered: 0,
    });
  });

  test("resolves a relative key against `sourceBase`, like every other reader", async () => {
    const rel = relative(import.meta.dir, FIXTURE);
    let hits = 0;
    const r = await tailScan(rel, TAIL_FIRST_BYTES, () => (++hits, true), { sourceBase: import.meta.dir });
    expect(r.found).toBe(true);
    expect(hits).toBe(1);
  });

  test("a file with no trailing newline still offers its last line", async () => {
    const file = join(dir, "no-newline.jsonl");
    writeFileSync(file, '{"a":1}\n{"b":2}');
    const offered: string[] = [];
    await tailScan(file, TAIL_FIRST_BYTES, (line) => {
      offered.push(line);
      return false;
    });
    expect(offered).toEqual(['{"b":2}', '{"a":1}']);
  });

  test("a window boundary landing exactly on a line start keeps that whole line", async () => {
    // The half-line drop is correct only when the leading fragment really is a
    // fragment. Size the window so its FIRST byte is a line's first byte and it
    // is a complete record — dropped, before this was fixed, because the
    // arithmetic came out even. Not invented for the test: it happens to 3 of
    // this corpus's 2,477 agent transcripts at the 128 KB rung, and it shows up
    // exactly as below — w-1 and w blind to a line that w+1 can see.
    const l1 = '{"n":1}';
    const l2 = '{"n":2}';
    const l3 = '{"n":3}';
    const file = transcript("boundary.jsonl", [l1, l2, l3]);
    const size = readFileSync(file).length;
    const startOfL2 = Buffer.byteLength(`${l1}\n`);
    /** The window whose first byte is `l2`'s first byte. */
    const w = size - startOfL2;
    const offered = async (bytes: number) => {
      const seen: string[] = [];
      await tailScan(file, bytes, (line) => (seen.push(line), false));
      return seen;
    };
    // One byte in: `l2` really is cut, and dropping it is right.
    expect(await offered(w - 1)).toEqual([l3]);
    // On the boundary: `l2` is whole and must survive. This is the regression.
    expect(await offered(w)).toEqual([l3, l2]);
    // One byte out: the same answer, which is the point — the result is not
    // supposed to be a step function of where the window happens to land.
    expect(await offered(w + 1)).toEqual([l3, l2]);
  });

  test("a read that FAILS is `errored`, and never claims the whole file was seen", async () => {
    // The distinction the retry ladder and the memo both hang off: a file that
    // could not be READ vouches for nothing, where a missing one vouches that
    // widening is pointless (asserted above as `wholeFile: true`).
    if (process.getuid?.() === 0) return; // root ignores the mode bits
    const file = transcript("eacces-scan.jsonl", fixtureLines());
    chmodSync(file, 0o000);
    try {
      expect(await tailScan(file, TAIL_FIRST_BYTES, () => true)).toEqual({
        found: false,
        wholeFile: false,
        errored: true,
        linesOffered: 0,
      });
    } finally {
      chmodSync(file, 0o644);
    }
  });

  test("CRLF line endings are still one entry per line", async () => {
    // Nothing here writes CRLF today, but the split is on "\n" alone and a
    // stray "\r" would ride along on every line — so pin that the parse
    // tolerates it rather than discovering it from a blank panel.
    const file = join(dir, "crlf.jsonl");
    writeFileSync(file, `${fixtureLines().join("\r\n")}\r\n`);
    const offered: string[] = [];
    await tailScan(file, TAIL_FIRST_BYTES, (line) => (offered.push(line), false));
    expect(offered.length).toBe(fixtureLines().length);
    expect(offered.every((l) => l.endsWith("\r"))).toBe(true);
    expect(JSON.parse(offered[0]!).type).toBe("assistant");
  });
});

describe("AgentProseReader", () => {
  test("finds the newest sentence in the last 32 KB, with its own timestamp", async () => {
    const r = await new AgentProseReader().read([target()]);
    const s = r.sentences.get(agentProseKey(SESSION, AGENT))!;
    expect(s.text.startsWith(LAST_SENTENCE_START)).toBe(true);
    expect(s.atIso).toBe(LAST_SENTENCE_ISO);
    expect(r.filesRead).toBe(1);
    expect(r.retries).toBe(0);
    expect(r.shed).toBe(0);
  });

  test("the sentence keeps its structure and is capped, in the payload's shape", async () => {
    const s = (await new AgentProseReader().read([target()])).sentences.get(
      agentProseKey(SESSION, AGENT),
    )!;
    // The fixture's closing report is a multi-paragraph markdown block, and
    // before the prose payload this assertion was `includes("\n") === false`:
    // the reader flattened it. The point of the change is that it no longer
    // does — the agent's line and the loop's line go through one sanitizer.
    expect(s.text.includes("\n")).toBe(true);
    expect(s.text.length).toBeLessThanOrEqual(SENTENCE_MAX_CHARS);
    expect(s.text.split("\n").length).toBeLessThanOrEqual(SENTENCE_MAX_LINES);
    // AND IT NOW ARRIVES WHOLE, which is what the cap raise bought and is worth
    // pinning as a behaviour rather than losing as a deleted assertion. This
    // same fixture — a real agent's multi-paragraph closing report — was cut at
    // 240 and carried the mark; at 1000 it fits, so `truncated` is false and
    // there is no ellipsis. If a later change re-truncates it, that is a
    // regression in the thing this PR exists to fix and this row says so.
    expect(s.text.length).toBeGreaterThan(240);
    expect(s.truncated).toBe(false);
    // AND THE ELLIPSIS IS NOT ASSERTED EITHER WAY, which this fixture is a good
    // argument for: its 701 characters of real agent prose END IN `…` that the
    // MODEL wrote, so "no mark was added" and "the text does not end in `…`" are
    // different claims and only the first one is true. `truncated` is the flag
    // precisely because the mark is indistinguishable from the model's own
    // punctuation — a draft of this row asserted the second and failed.
    // `[]` AND NOT `null` SINCE PR 4: the skip ran on this turn and found
    // nothing to drop, which is a different answer from "the skip did not run".
    expect(s.skipped).toEqual([]);
    expect(Number.isFinite(Date.parse(s.atIso))).toBe(true);
  });

  test("an agent sentence past the cap is still cut, and says so", async () => {
    // The other side of the raise: 1000 is a bigger ceiling, not the absence of
    // one, and 61.6% of what the panel draws is still over it. Built here rather
    // than leaned out of the shared fixture, whose report now fits whole.
    const file = transcript("long.jsonl", [
      JSON.stringify({
        type: "assistant",
        isSidechain: true,
        sessionId: SESSION,
        agentId: AGENT,
        timestamp: "2026-08-07T10:00:00.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "para one.\n\n" + "z".repeat(SENTENCE_MAX_CHARS * 2) }],
        },
      }),
    ]);
    const s = (await new AgentProseReader().read([target({ file })])).sentences.get(
      agentProseKey(SESSION, AGENT),
    )!;
    expect(s.text.length).toBe(SENTENCE_MAX_CHARS);
    expect(s.truncated).toBe(true);
    expect(s.text.endsWith("…")).toBe(true);
    expect(s.skipped).toEqual([]);
  });

  /**
   * THE PAYLOAD-ONLY TURN, which is the one place the two producers deliberately
   * differ and was the largest untested behaviour in live-uniform PR 4.
   *
   * The main loop has exactly one candidate — its newest assistant line — so a
   * payload-only turn IS its row, and the chip is the whole of what it can say.
   * An agent reader is already walking backwards through its own transcript, so
   * it keeps walking: an agent's older PROSE beats its newest PAYLOAD, and the
   * blob is served only if the walk finds nothing else.
   */
  const sidechain = (text: string, timestamp: string, uuid: string): string =>
    JSON.stringify({
      type: "assistant",
      isSidechain: true,
      sessionId: SESSION,
      agentId: AGENT,
      uuid,
      timestamp,
      message: { role: "assistant", content: [{ type: "text", text }] },
    });

  test("a payload-only agent turn keeps the walk going, and older prose wins", async () => {
    const file = transcript("blobwalk.jsonl", [
      sidechain("Reading the four candidate files.", "2026-08-07T10:00:00.000Z", "u1"),
      sidechain('```json\n[{"id":1}]\n```', "2026-08-07T11:00:00.000Z", "u2"),
    ]);
    const s = (await new AgentProseReader().read([target({ file })])).sentences.get(
      agentProseKey(SESSION, AGENT),
    )!;
    expect(s.text).toBe("Reading the four candidate files.");
    // AND IT CARRIES THE OLDER LINE'S OWN STAMP, which is the honest half of
    // this trade and the thing `toolsSince` counts against: the row says what
    // the agent last SAID, at the moment it said it, not at the moment of the
    // payload turn that followed. That is the same rule the walk has always
    // applied to a tool call, which is also not prose.
    expect(s.atIso).toBe("2026-08-07T10:00:00.000Z");
    expect(s.skipped).toEqual([]);
  });

  test("the blob is served when the walk finds nothing but payloads", async () => {
    const file = transcript("blobonly.jsonl", [
      sidechain('```json\n[{"id":1}]\n```', "2026-08-07T10:00:00.000Z", "u1"),
      sidechain("```sh\nmake test\n```", "2026-08-07T11:00:00.000Z", "u2"),
    ]);
    const s = (await new AgentProseReader().read([target({ file })])).sentences.get(
      agentProseKey(SESSION, AGENT),
    )!;
    // The NEWEST payload, since that is the one the walk met first.
    expect(s.text).toBe("");
    expect(s.atIso).toBe("2026-08-07T11:00:00.000Z");
    expect(s.skipped).toEqual([{ lang: "sh", bytes: 9 }]);
  });

  test("a blob found at one rung survives the ladder widening past it", async () => {
    // The regression this guards: the blob is deliberately NOT a hit, so it
    // widens the window. A first version returned `sentence: null` when the
    // wider read then failed, throwing away a chip the first rung already had —
    // a row that drew nothing where the old code drew the payload. Here the
    // widening simply finds no more prose and the blob is spent at the end.
    const filler32 = Array.from({ length: 20 }, (_, i) => filler(2048, i));
    const file = transcript("blobrung.jsonl", [
      ...filler32,
      sidechain('```json\n[{"id":1}]\n```', "2026-08-07T11:00:00.000Z", "u9"),
    ]);
    const r = await new AgentProseReader().read([target({ file })]);
    const s = r.sentences.get(agentProseKey(SESSION, AGENT))!;
    expect(s.text).toBe("");
    expect(s.skipped).toEqual([{ lang: "json", bytes: 10 }]);
  });

  test("a blob survives a WIDER RUNG'S READ ERROR, all the way out of read()", async () => {
    // THE FIX THAT WAS DEAD CODE ONCE. `scan` carried the blob past the error,
    // and `readOne` then overwrote it with null unconditionally — so the served
    // output was byte-identical to not having the fix at all, and the shipped
    // test above passed because it exercises the no-error widening path. The
    // rungs are stubbed because a real EACCES mid-ladder is not something a test
    // can arrange, and the controls below are what make the stub trustworthy.
    const file = transcript("rungerr.jsonl", [
      sidechain("anything at all", "2026-08-07T10:00:00.000Z", "u1"),
    ]);
    const t = target({ file });
    const blob = {
      text: "",
      atIso: "2026-08-07T11:00:00.000Z",
      skipped: [{ lang: "json", bytes: 10 }],
      truncated: false,
    };
    const prose = {
      text: "real prose",
      atIso: "2026-08-07T10:00:00.000Z",
      skipped: [],
      truncated: false,
    };
    const served = async (plan: unknown[]): Promise<AgentSentence | undefined> => {
      const reader = new AgentProseReader() as unknown as {
        scanOnce: () => Promise<unknown>;
        read: (t: AgentProseTarget[]) => Promise<{ sentences: Map<string, AgentSentence> }>;
      };
      let i = 0;
      reader.scanOnce = async () => plan[Math.min(i++, plan.length - 1)];
      return (await reader.read([t])).sentences.get(agentProseKey(SESSION, AGENT));
    };
    const miss = { sentence: null, blob: null, wholeFile: false, errored: false };
    // TREATMENT: a chip this process really read beats a blank row.
    expect(
      await served([{ ...miss, blob }, { ...miss, errored: true }]),
    ).toMatchObject({ text: "", skipped: [{ lang: "json", bytes: 10 }] });
    // CONTROL A — nothing found and the ladder errors: still nothing. Without
    // this the assertion above would also pass on a reader that always answers.
    expect(await served([miss, { ...miss, errored: true }])).toBeUndefined();
    // CONTROL B — real prose at the wider rung still beats a rung-1 blob, which
    // is the whole reason a blob does not end the ladder.
    expect((await served([{ ...miss, blob }, { ...miss, sentence: prose }]))!.text).toBe(
      "real prose",
    );
    // CONTROL C — an error on the FIRST rung has no blob to fall back to.
    expect(await served([{ ...miss, errored: true }])).toBeUndefined();
  });

  test("control characters and BIDI overrides never reach the field", async () => {
    const file = transcript("nasty.jsonl", [
      JSON.stringify({
        type: "assistant",
        isSidechain: true,
        sessionId: SESSION,
        agentId: AGENT,
        timestamp: "2026-08-07T10:00:00.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "done\u0000 ‮reversed‬\n\nwith  gaps" }],
        },
      }),
    ]);
    const s = (await new AgentProseReader().read([target({ file })])).sentences.get(
      agentProseKey(SESSION, AGENT),
    )!;
    // The NUL, the BIDI pair and the double space go exactly as they did; the
    // paragraph break between them is the one thing that now survives.
    expect(s.text).toBe("done reversed\n\nwith gaps");
    expect(s.truncated).toBe(false);
    expect(s.skipped).toEqual([]);
  });

  test("a sentence only reachable by the 128 KB retry is found on the second rung", async () => {
    const lines = fixtureLines();
    // The closing report, then 64 KB of tool calls on top of it: out of a 32 KB
    // window, inside a 128 KB one.
    const padded = [...lines, ...Array.from({ length: 32 }, (_, i) => filler(2048, i))];
    const file = transcript("retry.jsonl", padded);
    expect(readFileSync(file).length).toBeGreaterThan(TAIL_FIRST_BYTES);
    expect(readFileSync(file).length).toBeLessThan(TAIL_RETRY_BYTES);

    // EVERY rung collapsed onto the first, which is what disabling the ladder
    // means since live-row v3 PR 4 added the third one: a rung at or below the
    // one before it is dropped, so this reader walks exactly one window.
    const narrow = await new AgentProseReader({
      retryBytes: TAIL_FIRST_BYTES,
      finalBytes: TAIL_FIRST_BYTES,
    }).read([target({ file })]);
    expect(narrow.sentences.size).toBe(0);
    expect(narrow.retries).toBe(0);

    const ladder = await new AgentProseReader().read([target({ file })]);
    const s = ladder.sentences.get(agentProseKey(SESSION, AGENT))!;
    expect(s.text.startsWith(LAST_SENTENCE_START)).toBe(true);
    expect(ladder.retries).toBe(1);
  });

  test("a sentence past 512 KB raw but inside 512 KB of kept bytes is found", async () => {
    // 600 KB of api-request-blob lines between the closing report and 150 KB
    // of tool traffic: the shape 45 of 274 agent files with api lines have.
    const blob = (i: number) =>
      JSON.stringify({ type: "api-request-blob", sessionId: SESSION, hash: `h${i}`,
        message: { role: "user", content: [{ type: "text", text: "x".repeat(100 * 1024) }] } });
    const lines = [
      ...fixtureLines(),
      ...Array.from({ length: 6 }, (_, i) => blob(i)),
      ...Array.from({ length: 75 }, (_, i) => filler(2048, i)),
    ];
    const file = transcript("behind-blobs.jsonl", lines);
    const s = (await new AgentProseReader().read([target({ file })])).sentences.get(agentProseKey(SESSION, AGENT));
    expect(s?.text.startsWith(LAST_SENTENCE_START)).toBe(true);
  });

  test("a sentence past 128 KB is found on the THIRD rung, and only there", async () => {
    // THE RUNG LIVE-ROW V3 PR 4 ADDED, with the panel open: on a real fan-out
    // the 32+128 ladder found 0 of 2 sentences and 32+512 found 1 of 2, because
    // an agent a few minutes into a tool run buries its last line under a few
    // hundred KB of tool traffic. This is that shape as a fixture.
    const padded = [
      ...fixtureLines(),
      ...Array.from({ length: 100 }, (_, i) => filler(2048, i)),
    ];
    const file = transcript("thirdrung.jsonl", padded);
    const size = readFileSync(file).length;
    expect(size).toBeGreaterThan(TAIL_RETRY_BYTES);
    expect(size).toBeLessThan(TAIL_FINAL_BYTES);

    // Two rungs: the sentence is out of reach and the row draws none.
    const twoRung = await new AgentProseReader({ finalBytes: TAIL_RETRY_BYTES }).read([
      target({ file }),
    ]);
    expect(twoRung.sentences.size).toBe(0);

    // Three: found, and `retries` still says "this file needed more than the
    // first window" — it counts files, not rungs.
    const ladder = await new AgentProseReader().read([target({ file })]);
    expect(ladder.sentences.get(agentProseKey(SESSION, AGENT))!.text.startsWith(
      LAST_SENTENCE_START,
    )).toBe(true);
    expect(ladder.retries).toBe(1);
    expect(ladder.filesRead).toBe(1);
  });

  test("collapsing the ladder takes ALL THREE knobs — the final keeps its default", async () => {
    // A SHARP EDGE PINNED BY A TEST RATHER THAN BY PROSE. The knobs are
    // independent and each keeps its own default, so `{firstBytes: N,
    // retryBytes: N}` is not "one rung": the untouched 512 KB final is still
    // wider than N and is still walked. A reader who assumes otherwise thinks
    // they are measuring a 32 KB window and is measuring a half-megabyte one.
    const padded = [...fixtureLines(), ...Array.from({ length: 100 }, (_, i) => filler(2048, i))];
    const file = transcript("shadow.jsonl", padded);
    const size = readFileSync(file).length;
    expect(size).toBeGreaterThan(TAIL_RETRY_BYTES);
    expect(size).toBeLessThan(TAIL_FINAL_BYTES);

    // Two knobs: the 512 KB final survives and swallows the whole file, so the
    // sentence ~200 KB back IS found. Not one rung.
    const twoKnobs = await new AgentProseReader({
      firstBytes: TAIL_FIRST_BYTES,
      retryBytes: TAIL_FIRST_BYTES,
    }).read([target({ file })]);
    expect(twoKnobs.sentences.size).toBe(1);
    expect(twoKnobs.retries).toBe(1);

    // Three: genuinely one rung, and the sentence stays out of reach.
    const oneRung = await new AgentProseReader({
      firstBytes: TAIL_FIRST_BYTES,
      retryBytes: TAIL_FIRST_BYTES,
      finalBytes: TAIL_FIRST_BYTES,
    }).read([target({ file })]);
    expect(oneRung.sentences.size).toBe(0);
    expect(oneRung.retries).toBe(0);
  });

  test("a descending input cannot produce a descending ladder", async () => {
    // A second pass that reads strictly FEWER bytes than the first can only
    // find less — it is a wasted read by construction. The old `filter` fold
    // produced exactly that whenever a DROPPED rung was strictly smaller than
    // the last kept one: `[8192, 2048, 4096]` dropped the 2048 (not > 8192) and
    // then kept the 4096 (> the INPUT's 2048), giving 8192 → 4096. Measured
    // over every ordering of the three knobs, this is the only class of input
    // where the two folds disagree — which is why it is the test.
    //
    // Observed through `retries`, which is "did this file need more than the
    // first window": with a sentence out of reach of every rung, a two-rung
    // ladder walks twice and reports 1, a one-rung ladder walks once and
    // reports 0.
    const padded = [...fixtureLines(), ...Array.from({ length: 12 }, (_, i) => filler(2048, i))];
    const file = transcript("descending.jsonl", padded);
    expect(readFileSync(file).length).toBeGreaterThan(8192);

    const r = await new AgentProseReader({
      firstBytes: 8192,
      retryBytes: 2048,
      finalBytes: 4096,
    }).read([target({ file })]);
    expect(r.sentences.size).toBe(0);
    expect(r.retries).toBe(0);
  });

  test("no sentence within any rung is an absent entry, never a blank one", async () => {
    const file = transcript(
      "toolsonly.jsonl",
      Array.from({ length: 96 }, (_, i) => filler(2048, i)),
    );
    const r = await new AgentProseReader().read([target({ file })]);
    expect(r.sentences.size).toBe(0);
    expect(r.filesRead).toBe(1);
    expect(r.retries).toBe(1);
  });

  test("whitespace-only prose is skipped in favour of an older real line", async () => {
    const file = transcript("blank.jsonl", [
      ...fixtureLines().slice(0, 6),
      JSON.stringify({
        type: "assistant",
        isSidechain: true,
        sessionId: SESSION,
        agentId: AGENT,
        timestamp: "2026-08-07T09:56:00.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "  ​ " }] },
      }),
    ]);
    const s = (await new AgentProseReader().read([target({ file })])).sentences.get(
      agentProseKey(SESSION, AGENT),
    )!;
    expect(s.text).toBe(EARLIER_SENTENCE);
  });

  test("an unparseable timestamp is skipped in favour of an older line", async () => {
    const file = transcript("badstamp.jsonl", [
      ...fixtureLines().slice(0, 6),
      JSON.stringify({
        type: "assistant",
        isSidechain: true,
        sessionId: SESSION,
        agentId: AGENT,
        timestamp: "not-a-date",
        message: { role: "assistant", content: [{ type: "text", text: "newest, undatable" }] },
      }),
    ]);
    const s = (await new AgentProseReader().read([target({ file })])).sentences.get(
      agentProseKey(SESSION, AGENT),
    )!;
    expect(s.text).toBe(EARLIER_SENTENCE);
  });

  test("malformed tail lines are stepped over, not fatal", async () => {
    const file = transcript("malformed.jsonl", [
      ...fixtureLines(),
      "{not json at all",
      "",
      '{"type":"assistant"}',
      "null",
    ]);
    const s = (await new AgentProseReader().read([target({ file })])).sentences.get(
      agentProseKey(SESSION, AGENT),
    )!;
    expect(s.text.startsWith(LAST_SENTENCE_START)).toBe(true);
  });

  test("a line belonging to another session or another agent is not this agent's sentence", async () => {
    const foreign = (over: Record<string, unknown>) =>
      JSON.stringify({
        type: "assistant",
        isSidechain: true,
        sessionId: SESSION,
        agentId: AGENT,
        timestamp: "2026-08-07T09:57:00.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "someone else's line" }] },
        ...over,
      });
    const file = transcript("foreign.jsonl", [
      ...fixtureLines().slice(0, 6),
      foreign({ sessionId: "11111111-2222-3333-4444-555555555555" }),
      foreign({ agentId: "someotheragent" }),
    ]);
    const s = (await new AgentProseReader().read([target({ file })])).sentences.get(
      agentProseKey(SESSION, AGENT),
    )!;
    expect(s.text).toBe(EARLIER_SENTENCE);
  });

  test("the harness's own error text is not what the agent said", async () => {
    const file = transcript("apierror.jsonl", [
      ...fixtureLines().slice(0, 6),
      JSON.stringify({
        type: "assistant",
        isSidechain: true,
        isApiErrorMessage: true,
        sessionId: SESSION,
        agentId: AGENT,
        timestamp: "2026-08-07T09:58:00.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "API Error: 529 Overloaded" }] },
      }),
    ]);
    const s = (await new AgentProseReader().read([target({ file })])).sentences.get(
      agentProseKey(SESSION, AGENT),
    )!;
    expect(s.text).toBe(EARLIER_SENTENCE);
  });

  test("a missing file, and an unresolvable key, are agents with no sentence", async () => {
    const r = await new AgentProseReader().read([
      target({ agentId: "gone", file: join(dir, "not-here.jsonl") }),
      target({ agentId: "unresolvable", file: "subagents/agent-rel.jsonl" }),
    ]);
    expect(r.sentences.size).toBe(0);
    expect(r.filesRead).toBe(0);
    expect(r.retries).toBe(0);
  });

  test("even handed the parent's transcript, the main loop's line is never the agent's", async () => {
    // `liveAgentFiles` drops an agent with no own file rather than falling back
    // to the parent's transcript (see its own test), so this file should be
    // unreachable. Guarded from this side anyway, because printing the MAIN
    // LOOP's newest sentence on a subagent's row is the one failure a fallback
    // ladder cannot undo: a main-loop entry carries no `isSidechain`.
    const parent = transcript("parent.jsonl", [
      JSON.stringify({
        type: "assistant",
        sessionId: SESSION,
        timestamp: "2026-08-07T09:59:00.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "the MAIN LOOP's newest line" }] },
      }),
    ]);
    const r = await new AgentProseReader().read([target({ file: parent })]);
    expect(r.sentences.size).toBe(0);
  });

  test("an unchanged file is answered from cache without a read; a grown one is re-read", async () => {
    const file = transcript("cached.jsonl", fixtureLines());
    const reader = new AgentProseReader();
    const first = await reader.read([target({ file })]);
    expect(first.filesRead).toBe(1);
    expect(first.cacheHits).toBe(0);

    const second = await reader.read([target({ file })]);
    expect(second.filesRead).toBe(0);
    expect(second.cacheHits).toBe(1);
    expect(second.sentences.get(agentProseKey(SESSION, AGENT))!.atIso).toBe(LAST_SENTENCE_ISO);

    // Grown: same reader, new sentence.
    writeFileSync(
      file,
      readFileSync(file, "utf8") +
        JSON.stringify({
          type: "assistant",
          isSidechain: true,
          sessionId: SESSION,
          agentId: AGENT,
          timestamp: "2026-08-07T10:01:00.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "and one more thing" }] },
        }) +
        "\n",
    );
    const third = await reader.read([target({ file })]);
    expect(third.filesRead).toBe(1);
    expect(third.cacheHits).toBe(0);
    expect(third.sentences.get(agentProseKey(SESSION, AGENT))!.text).toBe("and one more thing");
  });

  test("a remembered MISS is a cache hit too — an unchanged file misses again for free", async () => {
    const file = transcript(
      "missonly.jsonl",
      Array.from({ length: 96 }, (_, i) => filler(2048, i)),
    );
    const reader = new AgentProseReader();
    const first = await reader.read([target({ file })]);
    expect(first.filesRead).toBe(1);
    const second = await reader.read([target({ file })]);
    expect(second.filesRead).toBe(0);
    expect(second.cacheHits).toBe(1);
    expect(second.sentences.size).toBe(0);
  });

  test("a FAILED read is not a remembered miss — the next poll still gets the sentence", async () => {
    // The poison this guards against: the memo key is (mtime, size), and the
    // things that make a read fail — EACCES, an I/O blip, a remote root that
    // went away — move NEITHER. So a `null` remembered here is unreachable for
    // the life of the process, and a finished agent's only sentence is gone.
    // `chmod` is the deterministic stand-in: it moves ctime and nothing else,
    // so the key below is byte-for-byte what it was when the read failed.
    if (process.getuid?.() === 0) return; // root ignores the mode bits
    const file = transcript("eacces.jsonl", fixtureLines());
    const reader = new AgentProseReader();
    chmodSync(file, 0o000);
    try {
      const blocked = await reader.read([target({ file })]);
      expect(blocked.sentences.size).toBe(0);
      // Not counted as a read either: `filesRead` is files actually OPENED, and
      // the `stat` succeeding is not the read succeeding.
      expect(blocked.filesRead).toBe(0);
      expect(blocked.cacheHits).toBe(0);
    } finally {
      chmodSync(file, 0o644);
    }
    const recovered = await reader.read([target({ file })]);
    expect(recovered.cacheHits).toBe(0);
    expect(recovered.filesRead).toBe(1);
    expect(recovered.sentences.get(agentProseKey(SESSION, AGENT))!.atIso).toBe(LAST_SENTENCE_ISO);

    // The contrast, on the same reader: a file that was READ and genuinely held
    // no prose IS remembered — the fix narrows what gets memoized, it does not
    // turn the miss cache off. (See also the remembered-MISS test above.)
    const barren = transcript(
      "eacces-contrast.jsonl",
      Array.from({ length: 96 }, (_, i) => filler(2048, i)),
    );
    expect((await reader.read([target({ file: barren })])).filesRead).toBe(1);
    expect((await reader.read([target({ file: barren })])).cacheHits).toBe(1);
  });

  test("a prose line wider than EVERY rung is a documented miss, remembered as one", async () => {
    // The contract this reader ships with, stated so a later rung change is a
    // deliberate act: a single entry bigger than the widest window has no
    // newline inside that window, so the window holds no complete line and the
    // ladder runs out. That must be a quiet absent row — not a throw, and not a
    // fragment of JSON rendered as prose. (The size moved with the ladder in
    // live-row v3 PR 4: the widest window is 512 KB now, not 128.)
    const huge = JSON.stringify({
      type: "assistant",
      isSidechain: true,
      sessionId: SESSION,
      agentId: AGENT,
      timestamp: "2026-08-07T10:02:00.000Z",
      message: { role: "assistant", content: [{ type: "text", text: `big ${"x".repeat(600 * 1024)}` }] },
    });
    expect(huge.length).toBeGreaterThan(TAIL_FINAL_BYTES);
    const file = transcript("oversized.jsonl", [...fixtureLines(), huge]);
    const reader = new AgentProseReader();
    const first = await reader.read([target({ file })]);
    expect(first.sentences.size).toBe(0);
    expect(first.filesRead).toBe(1);
    expect(first.retries).toBe(1);
    // And it IS a genuine miss, so the second poll costs one `stat` — the
    // opposite of the errored case above.
    const second = await reader.read([target({ file })]);
    expect(second.cacheHits).toBe(1);
    expect(second.filesRead).toBe(0);
  });

  test("a CRLF transcript still yields the agent's sentence", async () => {
    const file = join(dir, "crlf-reader.jsonl");
    writeFileSync(file, `${fixtureLines().join("\r\n")}\r\n`);
    const s = (await new AgentProseReader().read([target({ file })])).sentences.get(
      agentProseKey(SESSION, AGENT),
    )!;
    expect(s.text.startsWith(LAST_SENTENCE_START)).toBe(true);
    expect(s.atIso).toBe(LAST_SENTENCE_ISO);
  });

  test("a file that is rewritten to the same size is still re-read (mtime moves)", async () => {
    const file = transcript("rewritten.jsonl", fixtureLines());
    const reader = new AgentProseReader();
    await reader.read([target({ file })]);
    const bytes = readFileSync(file, "utf8");
    writeFileSync(file, bytes);
    const when = new Date(Date.now() + 5_000);
    utimesSync(file, when, when);
    const again = await reader.read([target({ file })]);
    expect(again.filesRead).toBe(1);
  });

  test("the cache is bounded and evicts least-recently-used", async () => {
    const reader = new AgentProseReader({ cacheMax: 2 });
    const files = ["lru-a.jsonl", "lru-b.jsonl", "lru-c.jsonl"].map((n) =>
      transcript(n, fixtureLines()),
    );
    const t = (file: string, agentId = AGENT) => target({ file, agentId });
    await reader.read([t(files[0]!)]);
    await reader.read([t(files[1]!)]);
    // Touch A so B becomes the least recently used, then push C in.
    await reader.read([t(files[0]!)]);
    await reader.read([t(files[2]!)]);
    // A and C are cached; B was evicted and costs a read again.
    expect((await reader.read([t(files[0]!)])).cacheHits).toBe(1);
    expect((await reader.read([t(files[2]!)])).cacheHits).toBe(1);
    expect((await reader.read([t(files[1]!)])).filesRead).toBe(1);
  });

  test("a cached entry is never handed to a different agent", async () => {
    // Two agents pointed at one file — the shape `liveAgentFiles` makes
    // unreachable, guarded anyway because a cache that answered the wrong agent
    // would be misattribution arriving through the back door.
    const file = transcript("shared.jsonl", fixtureLines());
    const reader = new AgentProseReader();
    const a = await reader.read([target({ file })]);
    expect(a.sentences.size).toBe(1);
    const b = await reader.read([target({ file, agentId: "otheragent" })]);
    expect(b.cacheHits).toBe(0);
    expect(b.filesRead).toBe(1);
    expect(b.sentences.size).toBe(0);
  });

  test("the cap sheds most-recently-active last, ties by agent id — the same rows every poll", async () => {
    /** One agent, one file, as the own-file rule guarantees. */
    const own = (agentId: string) =>
      transcript(`cap-${agentId}.jsonl`, [
        JSON.stringify({
          type: "assistant",
          isSidechain: true,
          sessionId: SESSION,
          agentId,
          timestamp: "2026-08-07T09:00:00.000Z",
          message: { role: "assistant", content: [{ type: "text", text: `${agentId} said this` }] },
        }),
      ]);
    const targets: AgentProseTarget[] = [
      target({ agentId: "bbb", lastActivityIso: "2026-08-07T09:00:00.000Z", file: own("bbb") }),
      target({ agentId: "aaa", lastActivityIso: "2026-08-07T09:00:00.000Z", file: own("aaa") }),
      target({ agentId: "ccc", lastActivityIso: "2026-08-07T11:00:00.000Z", file: own("ccc") }),
      target({ agentId: "ddd", lastActivityIso: "2026-08-07T10:00:00.000Z", file: own("ddd") }),
    ];
    const reader = new AgentProseReader({ cap: 2 });
    const r = await reader.read(targets);
    expect(r.shed).toBe(2);
    // Newest two survive: ccc (11:00) and ddd (10:00).
    expect([...r.sentences.keys()].sort()).toEqual(
      [agentProseKey(SESSION, "ccc"), agentProseKey(SESSION, "ddd")].sort(),
    );
    // Deterministic under a reordered input — the shed is a function of the
    // rows, not of the order the query returned them in.
    const shuffled = [targets[3]!, targets[0]!, targets[2]!, targets[1]!];
    const again = await new AgentProseReader({ cap: 2 }).read(shuffled);
    expect([...again.sentences.keys()].sort()).toEqual([...r.sentences.keys()].sort());
    // And the tie between aaa and bbb breaks by id, not by arrival.
    const tied = await new AgentProseReader({ cap: 3 }).read(shuffled);
    expect(tied.sentences.has(agentProseKey(SESSION, "aaa"))).toBe(true);
    expect(tied.sentences.has(agentProseKey(SESSION, "bbb"))).toBe(false);

    // THE CONTRACT AS THE PANEL EXPERIENCES IT: same reader, same rows, two
    // consecutive polls — the same agents keep their sentence and the same ones
    // go without. Reorder-invariance above is a property of the sort; this is
    // the property a user would notice being broken, and the second poll runs
    // off the cache, so it exercises a different path to the same answer.
    const poll2 = await reader.read(targets);
    expect([...poll2.sentences.keys()].sort()).toEqual([...r.sentences.keys()].sort());
    expect(poll2.shed).toBe(r.shed);
    expect(poll2.cacheHits).toBe(2);
    expect(poll2.filesRead).toBe(0);
  });

  test("no targets is no work", async () => {
    const r = await new AgentProseReader().read([]);
    expect(r).toEqual({ sentences: new Map(), filesRead: 0, cacheHits: 0, shed: 0, retries: 0 });
  });

  test("the shipped bounds are the ones the panel will run with", () => {
    expect(TAIL_FIRST_BYTES).toBe(32 * 1024);
    expect(TAIL_RETRY_BYTES).toBe(128 * 1024);
    expect(MAX_AGENTS_PER_POLL).toBe(32);
    expect(PROSE_CACHE_MAX).toBe(256);
    // The cap and the cache must not fight: a full poll has to fit.
    expect(PROSE_CACHE_MAX).toBeGreaterThanOrEqual(MAX_AGENTS_PER_POLL);
  });
});
