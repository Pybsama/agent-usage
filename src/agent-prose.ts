// What each LIVE SUBAGENT last SAID — the per-agent counterpart of the main
// loop's `said`, and the one narration on the live panel that cannot come from
// the database.
//
// WHY A FILE READ AT ALL, when the loop's sentence is a query. `message_text`
// holds MAIN-LOOP prose only: `messageTextsFromEntry` drops sidechain entries by
// contract, so a subagent's own words are indexed nowhere and the only copy is
// the `agent-<id>.jsonl` the CLI is appending to right now. The choice is a
// bounded read off the end of that file, or no per-agent narration.
//
// WHAT THIS MODULE IS FOR, stated once: resolution (which file, and the rule
// that a wrong file is worse than none), the bounded tail read itself with its
// retry ladder, an mtime-keyed cache so an idle agent costs no I/O, and a cap
// with a deterministic shed order so a poll's cost is bounded and its RESULT is
// stable. `tailScan` in `transcripts.ts` is the read primitive; everything that
// makes it safe to run on a 10-second poll is here.
//
// AND, SINCE THE PROSE PAYLOAD, THE SENTENCE CONTRACT ITSELF — the two caps, the
// payload shape (`LiveSentence`) and `sanitizeProse`, which BOTH producers use:
// this reader for `agents[].said` and `routes.ts` for the main loop's `said`.
// They live together for the reason the cap always did — the two sentences share
// a column, one indented under the other, and a rule that held for only one of
// them would show up as two shapes in one place.
//
// SERVED SINCE live-row v3 PR 4. It was built one PR earlier and deliberately
// wired to nothing: serving model prose for every live subagent over an
// unauthenticated route with nothing rendering it is the exact shape that was
// refused for the narration log's own route (since deleted). The field, its
// renderer and its `/api/live` call site landed in one merge.

import { statSync } from "node:fs";
import { assistantTextFromEntry, parseEntry } from "./parse";
import { mapPool, PREVIEW_CONCURRENCY, resolveSourceFile, tailScan } from "./transcripts";

/**
 * Cap for a sentence on `/api/live`, whoever said it — the main loop (`said`)
 * or one of its subagents.
 *
 * Held here rather than in `heartbeat.ts` since nothing on the INGRESS side
 * produces it — it is a display contract of the panel, applied on the way out —
 * and here rather than in `routes.ts`, where it started, so the two sentences
 * cannot end up capped differently: an agent's line and its loop's line sit in
 * the same column, one indented under the other.
 *
 * 1000 SINCE THE RENDERER (live-uniform PR 4), UP FROM 240, and the raise is the
 * renderer's PR rather than the payload's because the two numbers were
 * CO-DESIGNED and only ever made sense together. 240 was "about two rendered
 * lines at this width", which is exactly why the shipped clamp was two lines:
 * the cap existed to fit a cell that shared its line with the money rail. The
 * prose owns its own line now and renders as a block, so the binding constraint
 * moved from "how much fits beside the rail" to "how much a reader will read",
 * which is what the depth preference governs on the client.
 *
 * MEASURED, over the 3,053 messages the panel actually draws (newest assistant
 * line per session, 30 days): 88.1% exceed 240 characters and 61.6% exceed 1000.
 * So the old cap bound on essentially everything and this one still bounds the
 * majority — it is a ceiling on a pathological turn, not a promise that the
 * whole message arrives. What the reader gets past it is the drill-down, which
 * is where an untruncated message has always lived.
 *
 * THE PAYLOAD BOUND IS PER POLL AND IS UNCHANGED IN SHAPE: `MAX_AGENTS_PER_POLL`
 * (32) bounds agent prose at `32 x cap` for the whole response, plus one
 * sentence per live session. At 1000 that is ~32 KB of agent prose and ~1 KB per
 * live session — accepted deliberately, and stated here so the next raise has to
 * argue with a number.
 */
export const SENTENCE_MAX_CHARS = 1000;

/**
 * How many LINES one sentence may carry — the companion bound to the char cap,
 * and the reason `sanitizeProse` can preserve newlines without handing the panel
 * an unbounded number of them.
 *
 * THE CHAR CAP ALONE DOES NOT BOUND LINES. 240 characters is 120 lines of `a\n`,
 * and "how tall can one row get" is a different question from "how much text is
 * on it" the moment newlines survive — which is what this PR changed.
 *
 * 16, MEASURED. Over the newest assistant line of every session in this corpus
 * (17,771) and the newest sidechain line in a 32 KB tail of every agent
 * transcript in it (8,678), counting the lines that fall INSIDE the 240-char
 * cut: 99.99% of main-loop sentences and 99.97% of agent sentences are 16 lines
 * or fewer, and the deepest in either corpus is 26 and 18. So the cap is a
 * structural ceiling on the pathological case, not a second content filter — on
 * the 851 agent transcripts active in the last two weeks it binds on exactly
 * ONE. A cap tight enough to bind routinely (8 lines would cut 4.5% of main-loop
 * and 9.4% of agent sentences) is a rendering decision, and rendering is the
 * renderer's PR.
 *
 * STILL 16 AT CAP 1000, AND IT NOW EARNS ITS KEEP (live-uniform PR 4). Every
 * figure above was measured inside the 240-char cut, where this cap was very
 * nearly inert. Re-measured THROUGH THE SHIPPED PIPELINE — this cap, the raised
 * char cap and the leading-fence skip together, over the 3,064 messages the
 * panel draws — source lines run p50 6, p90 14, p99 23, deepest 46, and this cap
 * is the DECIDING bound on **6.7%** of served sentences.
 *
 * AND "DECIDING" IS THE SAME SET AS "REMOVES CONTENT" HERE, measured rather than
 * assumed: over the same corpus the cap changes the served text on 204 sentences
 * and is the bound that fired on 204 — the same 6.7%. Review suggested the two
 * differed (that it removed content from ~31% while deciding only 6.7%); running
 * both counts says they do not, so the single figure stands for both readings.
 *
 * THAT NUMBER WAS WRONG ONCE AND THE WAY IT WAS WRONG IS WORTH KEEPING. The
 * first measurement said 12.3%, taken by counting lines in `raw.slice(0, 1000)`
 * — the cut WITHOUT the fence skip that ships in the same diff. It described a
 * sanitizer that does not exist, and it was out by nearly 2x because the skip
 * removes whole code blocks before this cap ever counts a line. Measure the
 * pipeline, not a stage of it.
 *
 * It is deliberately NOT raised alongside the char cap: 16 is already twice the
 * depth the client defaults to drawing, and the reader's route to whatever lies
 * past it is the drill-down, not a taller panel.
 */
export const SENTENCE_MAX_LINES = 16;

/**
 * ONE SENTENCE ON `/api/live`, whoever said it — the main loop's `said` and each
 * subagent's `agents[].said` are this exact shape, for the reason the cap above
 * is one constant: they sit in the same column, one indented under the other.
 *
 * `text` and `atIso` are the shipped pair and unchanged. The two fields beside
 * them are what the prose payload added, and both exist so the SHAPE never has
 * to migrate again while the renderer catches up:
 *
 *   * `truncated` — this sanitizer removed content at the end. A renderer that
 *     wants to draw a fade, a "…more", or close an open code fence needs to know
 *     that the text stops rather than ends, and the ellipsis inside the text is
 *     not something a renderer should have to parse back out.
 *   * `skipped` — the leading code blocks this sanitizer dropped in order to
 *     FIND the sentence, in the order they appeared. LIVE SINCE live-uniform
 *     PR 4; it shipped as a permanent `null` one PR earlier so the shape would
 *     not have to migrate. `null` still means "the skip did not run" and `[]`
 *     means "it ran and found nothing to drop" — the two are not the same
 *     answer, and every row this server serves now says `[]` rather than `null`.
 *
 * A SENTENCE MAY BE EMPTY, AND ONLY WHEN `skipped` IS NOT (live-uniform PR 4).
 * `text: "", skipped: [{lang: "json", bytes: 230}]` is the 18.0% of drawn turns
 * that are a payload and nothing else: the row draws one chip saying what the
 * turn was instead of eight lines of JSON, and the caller may NOT treat the
 * empty string as "no sentence". Every other empty result is still `null`.
 */
export interface LiveSentence {
  /** Sanitized prose, newlines preserved, capped by BOTH bounds above. */
  text: string;
  /**
   * The transcript entry's OWN `timestamp`, verbatim.
   *
   * KEPT AND RETURNED BESIDE THE TEXT, and it is not decoration: it is the
   * "said 4m ago" the tooltip prints, and it is the anchor the tool ring is
   * counted against — the same `toolsSince` arithmetic both rows do, which is
   * only sound because both stamps come from ONE machine's clock. An agent's
   * ring entries carry the SENDER's `capturedAt` (the CLI host's own `perl
   * -MTime::HiRes`), and this stamp is written by that same CLI on that same
   * host — including for a REMOTE agent, whose transcript is rsync'd here
   * verbatim, timestamps and all. rsync moves the bytes; it does not restamp
   * them. What sync lag delays is the ARRIVAL of both, not their agreement.
   *
   * Guaranteed `Date.parse`-able: an entry whose timestamp is missing or
   * unparseable is skipped in favour of an older one, so no consumer of this
   * field ever gets a NaN.
   */
  atIso: string;
  /**
   * Code blocks dropped ahead of the text, in the order they appeared — see the
   * header above for why `null` and `[]` are different answers.
   */
  skipped: SkippedBlock[] | null;
  /** Content was removed at the end: a cap fired, or a walk-back did. */
  truncated: boolean;
}

/**
 * ONE DROPPED CODE BLOCK, as the row's chip renders it: `⟨json 230 B⟩`.
 *
 * `lang` is the opening fence's info string, first word only, and `""` when the
 * fence carried none — the chip then reads `⟨230 B⟩`, which is the honest thing
 * to say about a block that did not label itself. It is NOT trusted as a
 * language: it is model-authored text that goes into a text node like everything
 * else here, and it is bounded (`SKIPPED_LANG_MAX_CHARS`) because nothing
 * upstream bounds it.
 *
 * `bytes` is the UTF-8 size of the block's CONTENT — the fence lines themselves
 * are markup this panel invented no reader for and are not counted. It is what
 * the chip's "230 B" means, and the reason it is bytes rather than characters is
 * that the number's whole job is to say how much data was there.
 */
export interface SkippedBlock {
  lang: string;
  bytes: number;
}

/** What `sanitizeProse` made of one raw string, before a stamp is attached. */
export interface ProseCut {
  text: string;
  truncated: boolean;
  /**
   * The leading code blocks the skip dropped, in the order they appeared.
   *
   * ALWAYS AN ARRAY HERE, never `null`: this function always runs the skip, so
   * "did not run" is not one of its answers. The `| null` lives on the WIRE
   * (`LiveSentence.skipped`), where it describes a server that predates PR 4.
   */
  skipped: SkippedBlock[];
}

/**
 * The characters a sentence may not contain, as ESCAPES rather than literally: a
 * literal NUL in a source file makes git treat the file as binary and makes grep
 * stop finding this line (see `KEY_SEP` below, and the PR that shipped exactly
 * that mistake).
 *
 * A SUPERSET OF WHAT `sanitizeOneLine` STRIPS, MINUS THE NEWLINE — and the word
 * "superset" is the fix round's correction to the claim that stood here. That
 * function collapses `\s+`, so every exotic WHITESPACE codepoint fell to a space
 * for free; this one preserves structure and therefore has to name them. What is
 * in the class, and why:
 *
 *   * C0 controls (minus the newline, minus TAB — see below) and DEL. They forge
 *     lines.
 *   * C1 controls, U+0080 to U+009F. Invisible in every browser and never
 *     stripped by the class this replaces. NEL (U+0085) is among them and is a
 *     LINE separator — folded to `\n` by `LINE_BREAKS` before this ever runs.
 *   * The invisible-direction set (the overrides and isolates, the three bare
 *     marks LRM/RLM/ALM). It reorders a row without rendering, which on a panel
 *     whose whole job is to say what a machine is doing is the difference
 *     between a sentence and a disguise.
 *   * The zero-width set: ZWSP (U+200B), SOFT HYPHEN (U+00AD), WORD JOINER
 *     (U+2060) and ZWNBSP/BOM (U+FEFF). Every one renders as nothing, so a line
 *     made of them is a BLANK ROW — the single output this panel must never draw
 *     — and the emptiness test that returns `null` only sees them once they are
 *     spaces. Three of the four were passing through verbatim before this round.
 *
 * TAB IS NO LONGER IN THE CLASS, which is the round's other correction. It was,
 * on `sanitizeOneLine`'s reasoning that a tab's width belongs to the terminal
 * that wrote it — but that reasoning was written for a function that flattened
 * indentation anyway, and here it collapsed `\t\tindented` to one space and broke
 * this module's own "leading indentation kept verbatim" promise on tab-indented
 * output. Leading tabs are EXPANDED to two spaces each before this runs; the ones
 * that survive that are interior, and `HORIZONTAL_WS` folds them to a single
 * space exactly as `sanitizeOneLine` did.
 *
 * The newline is the one member that leaves, and it is this PR.
 */
const PROSE_CONTROLS =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]+/g;

/**
 * Everything that separates two LINES, folded to `\n` before anything else runs.
 *
 * CRLF and a bare CR were always here. U+2028 (LINE SEPARATOR), U+2029
 * (PARAGRAPH SEPARATOR) and U+0085 (NEL) are the fix round's addition, and they
 * are not pedantry: a browser breaks on U+2028 even under `white-space: normal`,
 * so 40 of them counted as ONE line against `SENTENCE_MAX_LINES` and then drew
 * 40 rows — defeating the line cap and the client's depth clamp at once.
 * Folded FIRST, so the cap counts the lines that will actually be rendered.
 */
const LINE_BREAKS = /\r\n?|[\u0085\u2028\u2029]/g;

/**
 * Whitespace that is not a line break — NBSP, the U+2000 block, IDEOGRAPHIC
 * SPACE, TAB, VT, FF — folded to a plain space.
 *
 * SO THAT ONE CHARACTER CLASS DECIDES WHAT "BLANK" MEANS. The per-line rtrim and
 * the emptiness test that returns `null` both work in plain spaces, and before
 * this fix a line of two NBSPs passed both and reached the panel as a BLANK ROW
 * — the one output the agent reader's backwards walk exists never to produce,
 * and one `sanitizeOneLine` had returned `null` for.
 */
const HORIZONTAL_WS = /[^\S\n]/g;

/** A last line that is a block marker and nothing else: `-`, `3.`, `##`, `>`. */
const BLOCK_MARKER_ONLY = /^[ ]*(?:[-*+]|\d+[.)]|#{1,6}|>)[ ]*$/;

/**
 * A line that is a bare fence — an opener with its optional info string, or a
 * closer — in either CommonMark spelling, and the one line shape the walk-back
 * may never touch.
 *
 * WHY IT IS A RULE OF ITS OWN. The backtick-parity rule slices at the last
 * backtick when a line's count is odd, and a CLOSING fence has three of them. So
 * a cut whose fences were BALANCED (`hasOpenFence` false, walk-back allowed) and
 * whose last line was the closer had that closer rewritten to ` `` ` — an OPEN
 * fence plus a fragment, invented by the very code that exists to stop dangling
 * markup. It fired on the line-cap path too, and on 1 sentence in 6,249 of this
 * corpus. A fence line carries no inline markup by definition, so exempting it
 * costs nothing and closes the whole class.
 *
 * `[ ]*`, NOT COMMONMARK'S `[ ]{0,3}`, and the three fence-shaped rules here all
 * agree on that — see `hasOpenFence`. A fence indented four spaces (an ordinary
 * nested-list code block) was invisible to every one of them: not exempted here,
 * so the parity rule mangled the closer to ` `` `, and not counted there, so the
 * opener above it silently stayed open. This is a SANITIZER, not a parser: what
 * matters is that a line the walk-back refuses to touch is also a line the fence
 * accounting can see, and symmetry between the two buys that at any depth. The
 * cost of the wider rule is that a genuine four-space code block CONTAINING a
 * ``` line is read as a fence; the cost of the narrow one was rewriting real
 * markup into broken markup, which is strictly worse.
 *
 * TILDES ARE HERE FOR `appendTruncationMark`'s SAKE. `~~~` is a fence too
 * (`hasOpenFence` has always known that), and a cut ending on a tilde closer got
 * the `…` appended straight onto it — `~~~…` is no longer a closer, which is
 * exactly the defect the backtick half of this rule exists to prevent. In
 * `walkBackLine` the tilde arm is a no-op: no rule there counts tildes.
 */
const BARE_FENCE_LINE = /^[ ]*(?:`{3,}[^`]*|~{3,}[^~]*)$/;

/** A trailing run of one or two backticks — see `walkBackLine`'s fifth rule. */
const TRAILING_TICKS = /`{1,2}$/;

/**
 * A fence line and its info string — `hasOpenFence`'s regex, VERBATIM.
 *
 * Shared rather than re-spelled, and that is the whole point: `hasOpenFence`
 * decides whether the cut ended inside a block and this decides which block the
 * skip drops, so a line the two disagree about is a block one of them thinks is
 * closed and the other thinks is open. Both read `[ ]*` and a run of 3+ (NOT
 * CommonMark's `[ ]{0,3}` — see `BARE_FENCE_LINE` for why all the fence-shaped
 * rules here agree on that), and both apply the backtick rule below.
 */
const FENCE_LINE = /^[ ]*(`{3,}|~{3,})(.*)$/;

/**
 * Is this a fence OPENER, and what did it call itself?
 *
 * BACKTICKS ARE FORBIDDEN IN A BACKTICK FENCE'S INFO STRING, so ` ```a`b ` is
 * ordinary prose and not an opener — `hasOpenFence` says exactly this, in these
 * words, and the rule is repeated here rather than referenced because getting it
 * wrong is silent: read as a fence, a line of prose containing three backticks
 * would open a block that swallows the sentence underneath it. Tilde info
 * strings have no analogue and take anything.
 *
 * `lang` is the info string's FIRST WORD, because CommonMark's info string is
 * free text and only its first word has ever meant a language.
 */
function fenceOpener(line: string): { char: string; width: number; lang: string } | null {
  const m = FENCE_LINE.exec(line);
  if (!m) return null;
  const run = m[1]!;
  const rest = m[2]!;
  const char = run[0]!;
  if (char === "`" && rest.includes("`")) return null;
  return { char, width: run.length, lang: rest.trim().split(/\s+/)[0] ?? "" };
}

/** Does this line CLOSE a block opened by `char` at `width`? */
function fenceCloses(line: string, char: string, width: number): boolean {
  const m = FENCE_LINE.exec(line);
  if (!m) return false;
  const run = m[1]!;
  // Same character, no shorter than the opener, and nothing but spaces after —
  // `hasOpenFence`'s closer test, restated for the same reason as the opener's.
  return run[0] === char && run.length >= width && /^[ ]*$/.test(m[2]!);
}

/**
 * How many dropped blocks one sentence reports, and how long a `lang` may be.
 *
 * FOUR IS FOUR MORE THAN THE CORPUS NEEDS, and that is the point of stating it:
 * over the 3,053 messages the panel draws, 603 lead with a fence and **not one**
 * leads with two — the maximum observed run is 1. So this bound never fires on
 * real data and exists only so a hostile or pathological turn cannot put an
 * unbounded array on an unauthenticated route.
 *
 * BLOCKS PAST THE BOUND ARE STILL SKIPPED — the skip is how the sentence is
 * found — and their bytes are still reported, as ONE EXTRA aggregate entry with
 * an empty `lang`. So the array is at most `SKIPPED_MAX + 1` long and the chip
 * row reads `⟨json 2 B⟩ ⟨sh 1 B⟩ ⟨yaml 4 B⟩ ⟨txt 3 B⟩ ⟨9 B⟩`. The aggregate is a
 * separate entry rather than a fold into the last named one, which is what a
 * first draft did: folding lost the FOURTH block's language to describe blocks
 * five and six, so a bound of four itemised three.
 *
 * The `lang` bound is the same argument at the other scale: an info string is
 * model-authored text with nothing upstream capping it, and it lands in a chip
 * about eight characters wide. It is cut with the same astral-pair guard the
 * text cut uses — `slice` counts UTF-16 units, and a lone surrogate half renders
 * as U+FFFD in the chip exactly as it would in the sentence.
 */
const SKIPPED_MAX = 4;
const SKIPPED_LANG_MAX_CHARS = 16;

/** Cut to `n` UTF-16 units without splitting a surrogate pair. See `cutProse`. */
function sliceWhole(s: string, n: number): string {
  if (s.length <= n) return s;
  const cut = s.slice(0, n);
  const lead = cut.charCodeAt(cut.length - 1);
  return lead >= 0xd800 && lead <= 0xdbff ? cut.slice(0, -1) : cut;
}

/**
 * Drop the code blocks a turn OPENS with, and say what they were.
 *
 * WHY THIS IS NOT A RENDERER'S JOB, which is the whole argument for doing it
 * here: `` ```json\n[…]\n``` `` followed by *"No unread emails worth notifying
 * about"* has its sentence UNDERNEATH the payload, so a cap applied before the
 * skip spends all 1000 characters on JSON and truncates away the only prose in
 * the turn. The skip therefore runs BEFORE both caps, and the caps then bind on
 * the prose the reader is actually going to read. Measured on the drawn corpus:
 * 19.8% of turns open with a fence, and 18.0% of all drawn turns are a fenced
 * block and NOTHING else.
 *
 * BLANK LINES BETWEEN BLOCKS ARE PART OF THE RUN, so `` ``` ``/blank/`` ``` ``
 * is two skipped blocks rather than one block and a paragraph of nothing. Any
 * other content stops the skip cold — including a heading, which is why a turn
 * that opens `## Result` keeps its heading and its fence exactly as written.
 *
 * AN UNTERMINATED LEADING FENCE CONSUMES THE REST, and that is correct rather
 * than lossy: the turn is one open code block, there is no sentence under it to
 * find, and what the row draws is the chip. This is the case that makes the
 * empty-`text`-with-non-empty-`skipped` result reachable, and it is why that
 * result is a contract rather than an accident.
 *
 * THE COUNTED BYTES ARE THE CONTENT'S, not the block's: the fence lines are
 * markup, and a reader asking "how much data was there" is not asking about
 * three backticks. Counted on the text as it stands AFTER normalization, so the
 * number describes what this server would have served, not what was on disk.
 */
function skipLeadingFences(text: string): { text: string; skipped: SkippedBlock[] } {
  const lines = text.split("\n");
  const skipped: SkippedBlock[] = [];
  let i = 0;
  for (;;) {
    // Blank lines only count as part of the run if a fence follows them, so the
    // index is advanced on a COPY until one does.
    let j = i;
    while (j < lines.length && !lines[j].trim()) j++;
    if (j >= lines.length) break;
    const open = fenceOpener(lines[j]!);
    if (!open) break;
    const lang = sliceWhole(open.lang, SKIPPED_LANG_MAX_CHARS);
    j++;
    const body: string[] = [];
    while (j < lines.length) {
      if (fenceCloses(lines[j]!, open.char, open.width)) {
        j++;
        break;
      }
      body.push(lines[j]!);
      j++;
    }
    const bytes = new TextEncoder().encode(body.join("\n")).length;
    if (skipped.length < SKIPPED_MAX) skipped.push({ lang, bytes });
    else {
      // PAST THE BOUND, THE BYTES STILL COUNT, in one extra aggregate entry —
      // see `SKIPPED_MAX`. Dropping them would make the chip row an undercount
      // with nothing on the row to say so, which is the silent truncation this
      // codebase refuses everywhere else it caps a list.
      if (skipped.length === SKIPPED_MAX) skipped.push({ lang: "", bytes: 0 });
      skipped[SKIPPED_MAX]!.bytes += bytes;
    }
    i = j;
  }
  return { text: lines.slice(i).join("\n").replace(/^\n+/, ""), skipped };
}

/**
 * A last line that is one or two backticks and NOTHING else: what a char cut
 * through a ``` fence marker leaves behind.
 *
 * Dropped whole, ahead of `hasOpenFence`, because it is the one fragment the
 * fence accounting cannot see. Two backticks are not a fence, so the marker the
 * cut destroyed stops being counted and the fence above it correctly reads as
 * OPEN — but only once the remnant is gone; left in place it rides out on the
 * row as ` `` `, which is what the fix round found on the char-cap path.
 *
 * `[ ]*` for `BARE_FENCE_LINE`'s reason — an indented fence's remnant is the
 * same remnant. BACKTICKS ONLY, deliberately: the tilde analogue would be a last
 * line of `~` or `~~`, and a lone `~` is a home directory far more often than it
 * is the wreckage of a `~~~`. This rule DELETES the line, so a false positive
 * costs content; `BARE_FENCE_LINE` above only exempts one, so its tilde arm is
 * free.
 */
const PARTIAL_FENCE_LINE = /^[ ]*`{1,2}$/;

/**
 * Trailing plain spaces off one line, in a LINEAR scan.
 *
 * NOT `/[ ]+$/`, WHICH IS QUADRATIC AND WAS A LATENT SERVER STALL. That regex
 * retries `[ ]+` at every position of a run that does not reach the end, and on
 * a single line of 200,000 spaces it measured **26.9 s** — inside `/api/live`,
 * on a single-threaded server, so the whole poll and every heartbeat POST behind
 * it wait. The input is model prose this process did not write and does not
 * bound, which is the entire reason the caps below exist; the rtrim ran BEFORE
 * them. A `while` over `charCodeAt` is the same answer in one pass.
 *
 * Plain space only, deliberately: `HORIZONTAL_WS` has already folded every other
 * horizontal whitespace codepoint to one, so there is nothing else left to trim.
 */
function rtrimSpaces(s: string): string {
  let i = s.length;
  while (i > 0 && s.charCodeAt(i - 1) === 32) i--;
  return i === s.length ? s : s.slice(0, i);
}

/** The same linear rtrim, for the two characters an edge can end on. */
function rtrimEdge(s: string): string {
  let i = s.length;
  while (i > 0) {
    const c = s.charCodeAt(i - 1);
    if (c !== 32 && c !== 10) break;
    i--;
  }
  return i === s.length ? s : s.slice(0, i);
}

/**
 * Leading TABS to two spaces each, so the control strip cannot eat them.
 *
 * Tab used to sit in `PROSE_CONTROLS` and `\t\tindented` came out as
 * ` indented` — the "leading indentation is kept verbatim" promise broken for
 * every tab-indented turn. Two spaces because that is what the panel's own
 * nesting step is; the exact width is a display choice and any fixed one keeps
 * the RELATIVE depth, which is the thing indentation carries.
 */
function expandLeadingTabs(line: string): string {
  const lead = /^[\t ]*/.exec(line)![0];
  if (!lead.includes("\t")) return line;
  return lead.replace(/\t/g, "  ") + line.slice(lead.length);
}

/**
 * How many times the walk-back may fire on one cut.
 *
 * A DROPPED CONSTRUCT CAN EXPOSE ANOTHER — `**see [label](htt` walks off the
 * link, and what it uncovers is a dangling `**` — so the walk repeats until it
 * is stable. Bounded rather than `while (true)` because it runs on a 10 s poll
 * over text this process did not write; 4 is one more round than the deepest
 * nesting the rules below can produce (link → bold → tick → marker).
 */
const WALK_BACK_ROUNDS = 4;

/**
 * Sanitize model prose for the live panel, KEEPING ITS STRUCTURE.
 *
 * THE SIBLING OF `sanitizeOneLine`, AND THE DIFFERENCE IS THE POINT. That one
 * collapses `\s+` to single spaces, which is right for the fields it guards (a
 * tool summary, a `Notification` message — fragments that were never lines) and
 * wrong for this one: a sentence is the only thing on this panel written to be
 * read, and 88.3% of the main loop's newest lines and 99.6% of a subagent's
 * carry a newline that the collapse destroyed before the client ever saw it.
 * Everything that made `sanitizeOneLine` safe is kept — the control and BIDI
 * strip, the cap, the astral-pair guard, null on nothing-at-all — and only the
 * flattening goes.
 *
 * WHAT SURVIVES AND WHAT DOES NOT, exactly:
 *   * `\r\n`, a bare `\r`, and — since the fix round — U+2028, U+2029 and U+0085
 *     all become `\n`; `\n` survives. The three Unicode separators are here
 *     because a browser BREAKS on them, so leaving them verbatim let 40 of them
 *     count as one line against `maxLines` and then draw 40 rows.
 *   * A run of blank lines collapses to ONE, so a paragraph break stays a
 *     paragraph break and a page of them does not become a page of them. Leading
 *     and trailing blank lines go entirely.
 *   * INSIDE a line, a run of spaces after the first non-space collapses to one;
 *     LEADING indentation is kept, because it is what tells a list item from its
 *     parent and a fenced line from its fence. The cost is that column alignment
 *     inside a code block does not survive, which is a fair trade for a 240-char
 *     row. Leading TABS are expanded to two spaces each rather than dropped —
 *     "kept verbatim" was the old claim and it was false for tab-indented prose,
 *     which came back with its whole indent collapsed to a single space.
 *   * Every other horizontal whitespace codepoint (NBSP, the U+2000 block, an
 *     interior tab) folds to a plain space, which is what `sanitizeOneLine` did
 *     for free by collapsing `\s+` and what this one has to do on purpose.
 *   * Trailing spaces go per line (they are markdown's hard-break spelling, which
 *     is meaningless once real newlines are preserved) — in a LINEAR scan, see
 *     `rtrimSpaces`, because the regex spelling of that was a 27-second stall.
 *
 * THE TWO CAPS ARE APPLIED IN ORDER, lines then characters, because the line cap
 * is what bounds how much text the char cap is even looking at. Either firing
 * sets `truncated` and appends the same `…` `sanitizeOneLine` uses, inside the
 * cap rather than past it, so the result is never longer than `max`.
 *
 * WHERE THE `…` LANDS is one character of contract and worth stating, because it
 * is not always the last one: see `appendTruncationMark`. When the cut's last
 * line is a bare fence the mark goes on the line BEFORE it, so the closer stays
 * a closer. Everywhere else — every row that is not a fenced block truncated at
 * its closing fence — the `…` is the final character. 7 rows in 20,000 of this
 * corpus take the other branch.
 *
 * MARKUP-AWARE AT THE CUT — see `cutProse`. This is prose in a markup dialect,
 * and a blind slice at 240 leaves `**Findings`, `` `bun tes ``, or `[the plan](ht`
 * on the row: a fragment that reads as a typo now and would render as a dangling
 * construct the moment anything downstream parses it. The cut walks back off the
 * construct instead. Measured over this whole corpus, that produces a shorter
 * line than a blind slice on 28.6% of cut main-loop sentences and 41.3% of cut
 * agent ones, giving up 14.5 and 19.7 characters on average — so the interim
 * effect is visible: those rows draw a SHORTER line than they did before this PR.
 *
 * AND THE ONE CARVE-OUT IN THAT PROMISE, stated here because a reader who takes
 * "no dangling construct at the cut" as unconditional will read the rows below as
 * a bug: when the ENTIRE cut is one unterminated construct the walk-back empties
 * it, and what is served is the BLIND surrogate-safe slice — dangling markup and
 * all — with `truncated: true` (the paragraph on that below says why null was
 * worse). Measured over 60,000 real sentences: the fallback fires on 26 of them,
 * 0.9% of the 21,929 that were cut at all, and every one is a turn that opened
 * with a JSON payload (`[{"id":…`) rather than with prose. Those rows are the
 * blob-handling PR's problem, not this function's: a fragment of a payload is a
 * visibly truncated fragment either way, and the alternative — no sentence on the
 * session row, and a STALE one on the agent row — is the bug this replaced.
 *
 * NULL FOR NOTHING AT ALL, exactly as `sanitizeOneLine` promises, and for
 * NOTHING ELSE since the fix round: a non-string, and text that is empty once
 * the invisibles are gone (whitespace-only, NBSP-only, ZWSP-only, BOM-only).
 * Every caller already treats null as "this actor has said nothing", which draws
 * no line rather than a blank one. TEXT WITH CONTENT IN IT IS NEVER NULL, which
 * needed a second fix after the first: a first line indented past the whole
 * budget made the cut all-whitespace and the blind slice empty, so 130 leading
 * tabs in front of real content returned null. The indent is dropped instead —
 * see the `indent >= limit` branch below.
 *
 * A CUT THE WALK-BACK CONSUMED IS NO LONGER A NULL, and that was a real bug in
 * two places at once. `"[" + "a".repeat(300)` — a turn opening a JSON array, which
 * happens — walked off the unterminated `[` and left nothing, so `routes.ts`
 * memoized `said: null` and the session row drew NO sentence, while the agent
 * reader read this null as "keep walking backwards" and served an OLDER sentence
 * whose stale `atIso` the `toolsSince` ring then counted against. Both producers
 * are fixed here rather than twice: when the walk-back empties a cut that had
 * content, the result falls back to the BLIND surrogate-safe slice — the same
 * `…` and the same `truncated: true`. A fragment on the row is a worse sentence
 * than a walked-back one and a better one than the wrong sentence.
 */
export function sanitizeProse(
  raw: unknown,
  max: number,
  maxLines: number = SENTENCE_MAX_LINES,
): ProseCut | null {
  if (typeof raw !== "string") return null;
  let text = raw
    // LINE SEPARATORS FIRST, so everything below counts the lines a browser will
    // actually draw — U+0085 is also a C1 control and would otherwise be eaten
    // by the strip below and never become the break it is.
    .replace(LINE_BREAKS, "\n")
    .split("\n")
    .map((line) =>
      // ONE PASS PER LINE, in this order and no other. Leading tabs expand
      // BEFORE the control strip (which used to swallow them); the strip runs
      // before the horizontal-whitespace fold so a control does not survive as
      // one; and the rtrim is last because both of the others can create the
      // trailing space it removes.
      rtrimSpaces(
        expandLeadingTabs(line)
          .replace(PROSE_CONTROLS, " ")
          .replace(HORIZONTAL_WS, " ")
          .replace(/(\S)[ ]{2,}/g, "$1 "),
      ),
    )
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+/, "");
  text = rtrimEdge(text);
  if (!text) return null;
  // THE LEADING-FENCE SKIP RUNS BEFORE BOTH CAPS, and the order is the whole
  // reason it lives on this side of the wire — see `skipLeadingFences`. A turn
  // that opens with a payload has its sentence UNDER that payload, so capping
  // first spends the budget on JSON and truncates away the only prose there was.
  const lead = skipLeadingFences(text);
  text = lead.text;
  const skipped = lead.skipped;
  // NOTHING BUT CODE IS A RESULT, NOT A NULL (live-uniform PR 4): 18.0% of drawn
  // turns are a fenced block and nothing else, and the row draws a chip for them
  // rather than eight lines of payload. Null stays reserved for "this actor has
  // said nothing at all" — which, now that the skip can empty the text, has to
  // be tested against BOTH halves rather than against the text alone.
  if (!text) {
    return skipped.length ? { text: "", truncated: false, skipped } : null;
  }
  let truncated = false;
  const lines = text.split("\n");
  if (lines.length > maxLines) {
    text = rtrimEdge(lines.slice(0, maxLines).join("\n"));
    truncated = true;
  }
  // The ellipsis costs one of `max`, so a text already known to be cut has one
  // character less to spend than one that might still fit whole. `Math.max(0, …)`
  // because a `max` of 0 or 1 otherwise reaches `slice(0, -1)`, which returns
  // text LONGER than `max` — unreachable from either producer today, and the
  // documented "never longer than `max`" is a contract rather than a hope.
  const budget = truncated ? max - 1 : max;
  const limit = Math.max(0, max - 1);
  // A CUT THAT WOULD BE NOTHING BUT INDENTATION IS NOT A CUT, and letting it be
  // one contradicted the "null only when there was nothing but invisibles"
  // contract two lines down. `"\t".repeat(130) + "real content"` expands to a
  // 260-space indent: the 239-character cut was ALL of it, the blind slice
  // rtrimmed to empty, and a turn with real content in it returned null — which
  // both producers read as "this actor has said nothing". Judged by `indent >=
  // limit`, which is exactly the condition "no content survives the slice": one
  // character less and the cut carries a character the model wrote, and the
  // blind slice already floors that case. Only the FIRST line's indent can do
  // this — a whitespace-only line elsewhere was rtrimmed to empty and collapsed
  // long before here.
  if (text.length > budget) {
    const indent = /^[ ]*/.exec(text)![0].length;
    if (indent >= limit) text = text.slice(indent);
  }
  if (text.length > budget) {
    text = cutProse(text, limit);
    truncated = true;
  } else if (truncated) {
    // A LINE-CAP-ONLY CUT WALKS BACK TOO — but only over the rules that apply to
    // a WHOLE line. It slices at a line boundary, so it cannot split a construct
    // mid-token: the 16th line can be a bare `-`, which says nothing and goes,
    // but its `Use 2**32 as the bound.` is a complete sentence the model wrote
    // and the parity rules deleted it back to `Use 2`. `false` is that
    // distinction — see `walkBackAll`.
    text = walkBackAll(text, false) || text;
  }
  // Unreachable from the caps above (the blind slice floors them), and kept as
  // the same belt-and-braces it has always been — but it must now answer the
  // chip case too, or a turn whose payload was skipped and whose remaining prose
  // somehow vanished would lose the one thing left to say about it. `truncated`
  // is CARRIED rather than hardcoded false: reaching here means a cap or a
  // walk-back consumed real prose, and a payload saying nothing was cut while
  // the prose is gone is the branch lying on the one path it exists to cover.
  if (!text) {
    return skipped.length ? { text: "", truncated, skipped } : null;
  }
  return { text: truncated ? appendTruncationMark(text) : text, truncated, skipped };
}

/**
 * Add the one-character truncation mark without invalidating a closing fence.
 * CommonMark permits only spaces after a closing fence, so appending `…`
 * directly to a balanced final ``` turns that closer back into code content.
 * Put the mark on the preceding line instead; the total length is unchanged.
 *
 * SO `said.text` DOES NOT ALWAYS END IN `…`, and that is the contract rather
 * than an accident — a renderer looking for the mark must look at the text, not
 * at its last character, and one wanting the flag has `truncated` beside it.
 * `!hasOpenFence` is the guard that makes this safe to do at all: a last line
 * that is a bare fence with the block still OPEN is an OPENER, and an opener's
 * info string is the one place the mark may go.
 *
 * BOTH FENCE SPELLINGS AND ANY INDENT, because `BARE_FENCE_LINE` is what decides
 * — `~~~…` and `␣␣␣␣```…` were the two shapes this missed while that rule was
 * unindented backticks only.
 */
function appendTruncationMark(text: string): string {
  const nl = text.lastIndexOf("\n");
  if (nl >= 0 && BARE_FENCE_LINE.test(text.slice(nl + 1)) && !hasOpenFence(text)) {
    return `${text.slice(0, nl)}…${text.slice(nl)}`;
  }
  return `${text}…`;
}

/**
 * Cut to `limit` characters WITHOUT leaving a dangling construct behind.
 *
 * THE ASTRAL-PAIR GUARD IS FIRST and is `sanitizeOneLine`'s verbatim: `slice`
 * counts UTF-16 units, emoji are routine in model prose, and a cut between the
 * surrogates ships a lone high half that renders as U+FFFD.
 *
 * AN UNTERMINATED ``` FENCE IS MARKED, NEVER WALKED BACK. Walking back off an
 * open fence means deleting to its opening line, which on a turn that leads with
 * a code block is the whole sentence; and closing it here would be this function
 * inventing markup. So the fence is left exactly as the cut found it and the
 * caller's `truncated` flag is what says so — that flag is the renderer's
 * instruction to close the block itself. The walk-back rules are SKIPPED in that
 * state on purpose: a `**` or a backtick inside a code block is text, not markup,
 * and "balancing" it would corrupt the block's content. 21.8% of cut main-loop
 * sentences and 4.6% of cut agent ones land here.
 *
 * EVERY OTHER RULE ACTS ON THE LAST LINE ALONE, which is what "the cut landed
 * inside a construct" means. An unmatched `[` two lines back is prose — a
 * checklist, an array index, a citation — and treating it as a link fragment
 * would delete the paragraph under it.
 */
function cutProse(text: string, limit: number): string {
  let cut = text.slice(0, Math.max(0, limit));
  const lead = cut.charCodeAt(cut.length - 1);
  if (lead >= 0xd800 && lead <= 0xdbff) cut = cut.slice(0, -1);
  // THE BLIND SLICE IS THE FLOOR, not a competing answer. `"[" + "a".repeat(300)`
  // walks back to nothing — the walk-back's rules are individually right and
  // their fixed point is occasionally empty — and returning that emptiness made
  // BOTH producers wrong in different ways (see `sanitizeProse`'s doc). So the
  // walked result is used when it has content and the unwalked cut otherwise.
  const blind = rtrimEdge(cut);
  return walkBackAll(cut, true) || blind;
}

/**
 * Walk back off whatever construct the end of this text is inside, repeatedly.
 *
 * Shared by both cut paths — see `cutProse` above for the fence rule and the
 * last-line rule, which are this function's whole design.
 *
 * `atCut` IS "THE LAST LINE IS NOT WHAT THE MODEL WROTE", and it decides which
 * rules may fire. The parity and dangling-link rules exist to clean up a line
 * THIS code split; run against a COMPLETE line they delete the model's own
 * content, which is what the line-cap path was doing: `Use 2**32 as the bound.`
 * came back as `Use 2`, `` Use ` as the delimiter. `` as `Use`, and the real
 * citation line `see [Smith 2020` as `see`. So they are gated on the flag, and
 * the flag TRACKS: it starts true on the char-cut path and false on the line-cap
 * path, stays true while a round keeps rewriting the same line (a dropped link
 * can expose the `**` that this code's own deletion left dangling), and drops to
 * false the moment a whole line is discarded, because the line now at the end is
 * one the model wrote entire.
 */
function walkBackAll(text: string, atCut: boolean): string {
  let cut = rtrimEdge(text);
  let touched = atCut;
  // THE FENCE MARKER THE CUT ITSELF BROKE, removed before anything counts fences.
  // See `PARTIAL_FENCE_LINE`: a line of one or two backticks is a ``` marker this
  // code truncated, it is invisible to `hasOpenFence`, and leaving it makes the
  // parity read "closed" on a block that is now open. Only on the cut path — on
  // the line-cap path such a line is one the model wrote.
  if (touched) {
    const nl = cut.lastIndexOf("\n");
    if (nl >= 0 && PARTIAL_FENCE_LINE.test(cut.slice(nl + 1))) {
      cut = rtrimEdge(cut.slice(0, nl));
      touched = false;
    }
  }
  if (hasOpenFence(cut)) return cut;
  for (let i = 0; i < WALK_BACK_ROUNDS; i++) {
    const before = cut;
    const nl = cut.lastIndexOf("\n");
    const head = nl < 0 ? "" : cut.slice(0, nl);
    const last = cut.slice(nl + 1);
    const fixed = walkBackLine(last, touched);
    if (fixed === last) break;
    if (fixed === "") {
      cut = rtrimEdge(head);
      touched = false;
    } else {
      cut = nl < 0 ? fixed : `${head}\n${fixed}`;
      touched = true;
    }
    if (cut === before || !cut) break;
  }
  return cut;
}

/**
 * Is a CommonMark fence open at the end of this cut?
 *
 * A fence keeps the opener's character and width. A shorter run cannot close a
 * longer opener, ` ```foo ` is not a closer, and tildes are fences too. Merely
 * counting lines beginning with three backticks misclassified all three forms
 * and let the inline-markup walk-back delete literal code inside an open block.
 *
 * INDENT-BLIND, at any depth, and that is a deliberate departure from
 * CommonMark's four-space rule — the same one `BARE_FENCE_LINE` takes, for the
 * same reason and it has to be the same: a fence line the walk-back refuses to
 * rewrite must also be a fence line this function counts, or the two disagree
 * and the disagreement is a mangled closer over an opener nothing knows is open.
 */
function hasOpenFence(cut: string): boolean {
  let open: { char: "`" | "~"; length: number } | null = null;
  for (const line of cut.split("\n")) {
    const m = /^[ ]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m) continue;
    const run = m[1]!;
    const rest = m[2]!;
    const char = run[0] as "`" | "~";
    if (!open) {
      // Backticks are forbidden in a backtick fence's info string. Such a line
      // is ordinary prose, not an opener; tilde info strings have no analogue.
      if (char === "`" && rest.includes("`")) continue;
      open = { char, length: run.length };
      continue;
    }
    if (char === open.char && run.length >= open.length && /^[ ]*$/.test(rest)) {
      open = null;
    }
  }
  return open !== null;
}

/**
 * One walk-back pass over the cut's LAST line: the line with the construct in it
 * or, when the construct is all the line had, the empty string (the caller then
 * drops the line).
 *
 * TWO TIERS OF RULE, AND `atCut` PICKS THE TIER. The parity and dangling-link
 * rules below assume the line was CUT — they delete whatever follows an
 * unmatched opener, which is right for a fragment this code created and
 * destructive on a complete line the model wrote (`Use 2**32 as the bound.` came
 * back as `Use 2`). They run only when `atCut`. The two STRUCTURAL rules — never
 * touch a bare fence, drop a line that is only a block marker — run always,
 * because they are statements about a whole line rather than about a cut.
 *
 * ORDER MATTERS inside the cut tier. The link rule runs first because a link is
 * the only construct that can CONTAIN the others (`[**bold** label](url`), so
 * walking off it first is what makes one round of the outer loop enough for the
 * common case.
 */
function walkBackLine(line: string, atCut: boolean): string {
  // A BARE FENCE IS NEVER TOUCHED, in either tier and ahead of every rule that
  // counts characters — see `BARE_FENCE_LINE` for the closing fence this
  // function used to rewrite into an opening one.
  if (BARE_FENCE_LINE.test(line)) return line;
  if (atCut) {
    // A `[label](url` whose parenthesis never closed, or a `[label` whose bracket
    // never did. Anything after that `[` is INSIDE the unterminated construct, so
    // dropping to it loses exactly the fragment and nothing else.
    const lb = line.lastIndexOf("[");
    if (lb >= 0) {
      const tail = line.slice(lb);
      if (!tail.includes("]") || /^\[[^\]]*\]\([^)]*$/.test(tail)) return rtrimSpaces(line.slice(0, lb));
    }
    // A `**` with no partner. Counted, not matched at the end: `**bold** and **mo`
    // has a closed pair before the open one, and only the parity says which.
    if (((line.match(/\*\*/g) ?? []).length & 1) === 1) {
      return rtrimSpaces(line.slice(0, line.lastIndexOf("**")));
    }
    // The cut landed BETWEEN the two stars of a `**`, or on an italic's opener.
    // PARITY, NOT `endsWith` ALONE: the shipped test was "ends in one star, not
    // two", which fires on the CLOSER of a balanced `see *this*` and strips it,
    // manufacturing exactly the dangling markup this function exists to prevent.
    // So count the SINGLE stars — the `**` pairs come out first, the rule above
    // having already vouched for them — and act only on an odd count.
    if (line.endsWith("*") && !line.endsWith("**")) {
      const singles = (line.replace(/\*\*/g, "").match(/\*/g) ?? []).length;
      if ((singles & 1) === 1) return rtrimSpaces(line.replace(/\*+$/, ""));
    }
    // An inline code span the cut opened. A closed ``` fence contributes an even
    // number of backticks, so the parity test is unaffected by one above this line.
    if (((line.match(/`/g) ?? []).length & 1) === 1) {
      return rtrimSpaces(line.slice(0, line.lastIndexOf("`")));
    }
    // AND THE EVEN CASE THE PARITY TEST CANNOT SEE: a cut through a ``` opener
    // leaves two backticks, which is clean parity and still a fragment. Judged by
    // RUNS rather than by total count — a trailing run of length L is dangling
    // when the line holds an ODD number of runs of exactly that length — so the
    // complete span in `run ``code``` survives (two runs of two) and the lone
    // opener does not. Bare fences never reach here, per the guard at the top.
    const ticks = TRAILING_TICKS.exec(line);
    if (ticks) {
      const runs = line.match(/`+/g) ?? [];
      if ((runs.filter((r) => r.length === ticks[0].length).length & 1) === 1) {
        return rtrimSpaces(line.slice(0, line.length - ticks[0].length));
      }
    }
  }
  // A bullet, a heading or a quote marker with nothing after it — the cut landed
  // just past the marker of the next block, or the line cap ended on one. It says
  // nothing either way, so the line goes.
  if (BLOCK_MARKER_ONLY.test(line)) return "";
  return line;
}

/**
 * How much of an agent transcript's tail the first pass reads.
 *
 * MEASURED TWICE, because the obvious measurement flatters this number badly.
 * Read at the END of a finished transcript — every agent this corpus has run
 * since 2026-07-01, 2,471 of them, all of which still have their own file on
 * disk — 32 KB finds a sentence for 97.86%. That is the number the plan was
 * written against, and it is the wrong question: the panel does not read
 * finished agents, it reads running ones at an arbitrary instant.
 *
 * Asked the RIGHT question — 618 sampled transcripts cut at five evenly spaced
 * instants each, 3,090 instants, "how far back from here is the newest thing
 * this agent had said by then" — the picture is: 18.0% of instants have NO
 * prose yet at all (a subagent's opening move is usually a tool call, and the
 * median transcript holds only 5 prose lines in 354 KB), and of the 82% that do,
 * 32 KB reaches 60.4%, 128 KB 83.0%, 512 KB 98.5%. So roughly half of live agent
 * rows will carry a sentence at any moment, and that is a property of how
 * subagents write, not of this window.
 *
 * 32 KB stays the first rung anyway: it is the cheapest read that covers the
 * common case, the ladder below covers most of the rest, and the residual is
 * "no sentence", which is a row this panel already knows how to draw.
 */
export const TAIL_FIRST_BYTES = 32 * 1024;

/**
 * The ladder's middle rung.
 *
 * 128 KB, i.e. 4x. At the end of a finished transcript it recovers 17 of the
 * first pass's 53 misses (97.86% -> 98.54% of 2,471 agents); at an arbitrary
 * live instant it is worth much more, lifting coverage of the instants that have
 * prose from 60.4% to 83.0%.
 */
export const TAIL_RETRY_BYTES = 128 * 1024;

/**
 * The ladder's LAST rung — added by live-row v3 PR 4, with the panel open.
 *
 * IT WAS LEFT OUT OF PR 3 RATHER THAN DECLINED, on the grounds that the agents
 * this rung recovers are by definition the ones writing fastest, so they miss
 * the mtime cache every poll and would pay every rung every time. The decision
 * was deferred to the PR that turns the field on and can look at a real panel.
 * That is this one, and the look settled it: on a live fan-out of two agents,
 * the shipped 32+128 ladder found **0 of 2** sentences and 32+512 found **1 of
 * 2** — the recovered agent's newest prose line sat 200 KB back in a 0.37 MB
 * transcript, which is an ordinary shape for an agent a few minutes into a tool
 * run, not a pathological one. Half the rows on the panel carried no sentence
 * for want of this rung.
 *
 * WHAT IT COSTS, measured on the harshest set this corpus has — the 32 LARGEST
 * live agent transcripts (120 MB between them), every one a cache miss, which is
 * the cap's own worst case and not a case anything has been observed reaching:
 *
 *     32 + 128 KB   COLD 23-50 ms   WARM 1.6-2.4 ms
 *     32 + 512 KB   COLD 34-62 ms   WARM 1.4-2.4 ms
 *
 * So ~+10 ms on a poll where 32 agents are all writing at once, and NOTHING on
 * the ordinary poll: the warm path is 32 `stat` calls either way, because the
 * rungs are only walked on a cache miss. (The pair was measured twice in
 * alternating order, in a fresh process each time, because the OS page cache
 * flatters whichever ladder runs second — the first ordering had 512 KB coming
 * out FASTER than 128, which is how that shows up.)
 *
 * AND IT DOES NOT FIX EVERYTHING, which is the honest half. The other live agent
 * — a 5.72 MB transcript, hours into a tool run — is not recovered at 512 KB and
 * is not recovered at 2 MB either. There is no window that makes "this agent has
 * said nothing for hours" into a sentence, and the row's answer there is its tool
 * count and no line, which is exactly what it should be.
 *
 * What the ladder does NOT do is guess. An agent with no prose in its last
 * 512 KB keeps its tool count and its tail and says nothing — never a blank
 * line, never the parent's sentence.
 */
export const TAIL_FINAL_BYTES = 512 * 1024;

/**
 * How many agents one poll may read for, before the cap sheds.
 *
 * A ceiling on a pathological fan-out rather than a routine limit: the panel
 * draws a handful of agents at a time (4 live on this machine as this was
 * written), and the busiest minute in the whole corpus had 27 distinct agents
 * writing at once — so 32 covers the worst thing that has actually happened
 * here. At the measured 0.64 ms per 32 KB read, a full cap of cold reads is
 * ~20 ms of I/O spread over `PREVIEW_CONCURRENCY` lanes; a poll where nothing
 * moved costs one `stat` per agent (0.0022 ms) and no reads at all.
 */
export const MAX_AGENTS_PER_POLL = 32;

/**
 * How many files' results the mtime cache keeps.
 *
 * Bounded because the cache is keyed by PATH and a long-running server sees
 * every agent that was ever live, not just the ones on screen: 2,471 agents ran
 * here in five weeks, and an unbounded map is a slow leak of sentences nothing
 * will ask for again. Evicted in least-recently-USED order (see `remember`),
 * which for this access pattern is the same as least-recently-live.
 */
export const PROSE_CACHE_MAX = 256;

/**
 * One subagent's newest sentence, as the panel will draw it.
 *
 * `LiveSentence` (declared with the caps at the top of this file) and not a
 * shape of its own since the prose payload: the loop's `said` and an agent's
 * are one contract with two producers, and the two fields the payload added
 * would otherwise have had to be declared twice and kept equal by hand.
 */
export type AgentSentence = LiveSentence;

/** One live subagent to read for. */
export interface AgentProseTarget {
  sessionId: string;
  agentId: string;
  /**
   * The agent's OWN `agent-<id>.jsonl` key, as `Store.liveAgentFiles` resolved
   * it — never the parent transcript, never a flat project-level file. See that
   * method: an agent with no own file has no row there and must not appear here.
   */
  file: string;
  /**
   * `MAX(timestamp)` over the agent's rows — the cap's shed order and nothing
   * else. Compared as a STRING, which is a valid ordering for the ISO-8601-Z
   * stamps the scanner stores and cheaper than parsing 32 dates per poll.
   */
  lastActivityIso: string;
}

/** What one `read` pass did, beside what it found. */
export interface AgentProseResult {
  /** Sentence by `agentProseKey`; an agent with none is simply absent. */
  sentences: Map<string, AgentSentence>;
  /** Files actually opened — cache misses inside the cap. */
  filesRead: number;
  /** Eligible agents answered from cache, at the cost of one `stat`. */
  cacheHits: number;
  /** Agents dropped by the cap, in the order below. */
  shed: number;
  /** How many of `filesRead` needed the wider second pass. */
  retries: number;
}

/**
 * Separator for the composite result key below — the same byte, and the same
 * reason, as `store.ts`'s own `KEY_SEP`: NUL cannot occur in a session id or an
 * agent id, so the joined key stays unambiguous whatever else they contain.
 *
 * MUST stay a `\u0000` escape. A literal NUL byte in a source file makes git
 * classify the WHOLE file as binary: `git diff` stops rendering it, `git grep`
 * and blame return nothing for it, and a reviewer sees `Bin 0 -> 18948 bytes`
 * instead of a diff. That is not hypothetical here — it is exactly how
 * `test/agent-prose.test.ts` shipped in the first push of this PR, and the
 * inline literal this const replaces is the pattern that made it look normal.
 */
const KEY_SEP = "\u0000";

/**
 * The result key: session AND agent, joined by a NUL.
 *
 * `liveSessionAgents`' own spelling, for its reason — an agent id is unique in
 * practice, but keying on it alone silently merges a repeat, and this map is
 * built from the same pairs that query returns.
 */
export function agentProseKey(sessionId: string, agentId: string): string {
  return `${sessionId}${KEY_SEP}${agentId}`;
}

/** A cache entry: what the file looked like, and what was found in it. */
interface CachedProse {
  mtimeMs: number;
  size: number;
  /**
   * WHOSE sentence this is. The cache is keyed by PATH, and the scan applies a
   * per-agent filter, so a cached result is only reusable for the agent it was
   * read for. Two agents sharing one file has never been observed here (0 of
   * 2,471 since 2026-07-01, and `liveAgentFiles`' rule makes it hard) — but a
   * cache that answered the wrong agent would be exactly the misattribution
   * that rule exists to prevent, arriving through the back door.
   *
   * WHAT THIS FIELD CLOSES IS THE MISATTRIBUTION, and only that. It is not a
   * complete answer to a shared file: with one entry per path, two agents
   * reading the same one evict each other every poll and neither ever hits the
   * cache, so the pair costs a real read each, forever. That is a COST, not a
   * wrong answer, it is bounded by the same window and cap as everything else
   * here, and at 0 occurrences in the corpus it is not worth a per-(path,agent)
   * key. Said out loud so a future shared-file case is read as expected slowness
   * rather than a puzzle.
   */
  agentId: string;
  /** `null` is a REMEMBERED MISS — an unchanged file misses again. */
  sentence: AgentSentence | null;
}

/**
 * The live panel's per-agent sentence reader — one instance per server, because
 * the cache is the whole point of it being an object at all.
 *
 * THE ROUTE'S "NO DISK I/O" INVARIANT ENDS HERE, deliberately and visibly.
 * `/api/live` has never touched the filesystem: it folds in-memory state and
 * runs batched queries, which is what let it be safe on a 10 s poll per open
 * browser. This adds bounded reads to that poll, and the three bounds are the
 * argument that it stays safe:
 *
 *   1. WINDOWED. A tail read costs its window, not the file — 32 KB whether the
 *      transcript is 412 KB or 100 MB (`tailScan`).
 *   2. CACHED. An agent that has not written since the last poll costs one
 *      `stat` and no read. A live fan-out is mostly idle agents at any instant.
 *   3. CAPPED. At most `MAX_AGENTS_PER_POLL` files per pass, shed in a stated
 *      order, `PREVIEW_CONCURRENCY` lanes wide.
 */
export class AgentProseReader {
  private readonly sourceBase: string | undefined;
  /**
   * The ladder, ASCENDING and DEDUPED — see `scan`. Held as a list rather than
   * as named fields because the rung count is a tuning decision that has already
   * changed once (PR 3 shipped two, PR 4 added the 512 KB one), and a third
   * named field is how a caller ends up passing a retry wider than the final
   * pass without anything noticing.
   */
  private readonly rungs: number[];
  private readonly cap: number;
  private readonly cacheMax: number;
  private readonly cache = new Map<string, CachedProse>();

  constructor(
    opts: {
      sourceBase?: string;
      firstBytes?: number;
      retryBytes?: number;
      finalBytes?: number;
      cap?: number;
      cacheMax?: number;
    } = {},
  ) {
    this.sourceBase = opts.sourceBase;
    const first = opts.firstBytes ?? TAIL_FIRST_BYTES;
    // A rung at or below the one KEPT before it is DROPPED rather than walked:
    // it would read the same bytes again and find the same nothing.
    //
    // FOLDED AGAINST THE LAST KEPT VALUE, not against the original neighbour.
    // The `filter((b, i, all) => i === 0 || b > all[i - 1])` this replaced
    // compared against the INPUT, so a rung that had itself been dropped still
    // shadowed the one after it — and when the dropped rung was strictly
    // SMALLER than the last kept one, the result was a DESCENDING ladder:
    // `{first: 512 KB, retry: 32 KB, final: 128 KB}` dropped the 32 KB (not
    // > 512 KB) and then kept the 128 KB (> the input's 32 KB), producing a
    // second pass that reads strictly fewer bytes than the first and can
    // therefore only find less. Measured on every ordering of the three knobs,
    // that is the ONLY input class where the two folds disagree; the fix is the
    // same rule stated correctly — each rung must widen on the widest window
    // actually walked so far.
    //
    // WHAT THIS DOES NOT DO, said out loud because it reads like it should:
    // THE THREE KNOBS ARE INDEPENDENT AND EACH KEEPS ITS OWN DEFAULT, so
    // `{firstBytes: N, retryBytes: N}` is NOT "one rung" — the untouched
    // `finalBytes` default (512 KB) is still wider than N and is still walked.
    // Collapsing the ladder means passing all three (`test/agent-prose.test.ts`
    // does, and pins this edge). No fold can infer "the caller wanted one rung"
    // from a knob the caller never mentioned.
    this.rungs = [first, opts.retryBytes ?? TAIL_RETRY_BYTES, opts.finalBytes ?? TAIL_FINAL_BYTES]
      .reduce<number[]>((kept, b) => {
        if (!kept.length || b > kept[kept.length - 1]!) kept.push(b);
        return kept;
      }, []);
    this.cap = opts.cap ?? MAX_AGENTS_PER_POLL;
    this.cacheMax = opts.cacheMax ?? PROSE_CACHE_MAX;
  }

  /**
   * The newest sentence of each of these agents, for one poll.
   *
   * THE SHED ORDER IS PART OF THE CONTRACT, not an implementation detail. The
   * server cannot know which rows the client actually draws — the twisty state
   * that decides it is client-only — so the cap sheds from a set that is larger
   * than what is on screen. With no order that shed is whatever order the query
   * returned, and the same agent gains and loses its sentence between two polls
   * of an unchanged panel, which reads as flicker with no cause. So:
   * MOST-RECENTLY-ACTIVE FIRST, ties broken by agent id, both total orders over
   * the input — the same rows are shed every poll until the underlying activity
   * itself changes.
   *
   * Never throws: every failure path (unresolvable key, vanished file, garbage
   * lines) is an agent with no sentence, which the row already has to render.
   */
  async read(targets: readonly AgentProseTarget[]): Promise<AgentProseResult> {
    const sentences = new Map<string, AgentSentence>();
    if (!targets.length) {
      return { sentences, filesRead: 0, cacheHits: 0, shed: 0, retries: 0 };
    }
    const ordered = [...targets].sort(
      (a, b) =>
        (a.lastActivityIso < b.lastActivityIso ? 1 : a.lastActivityIso > b.lastActivityIso ? -1 : 0) ||
        (a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0),
    );
    const eligible = ordered.slice(0, Math.max(0, this.cap));
    let filesRead = 0;
    let cacheHits = 0;
    let retries = 0;
    const found = await mapPool(eligible, PREVIEW_CONCURRENCY, async (t) => {
      const outcome = await this.readOne(t);
      if (outcome.cached) cacheHits++;
      else if (outcome.opened) filesRead++;
      if (outcome.retried) retries++;
      return outcome.sentence;
    });
    for (let i = 0; i < eligible.length; i++) {
      const sentence = found[i];
      const t = eligible[i]!;
      if (sentence) sentences.set(agentProseKey(t.sessionId, t.agentId), sentence);
    }
    return { sentences, filesRead, cacheHits, shed: ordered.length - eligible.length, retries };
  }

  /**
   * One agent: resolve, `stat`, and either answer from cache or read.
   *
   * The `stat` is what makes the cache a cache rather than a guess. "Has this
   * file grown" is the only question that can be answered without opening it,
   * and it is the exact question: an agent transcript is APPEND-ONLY, so an
   * unchanged (mtime, size) pair means the newest entry is the one already
   * remembered — including when that entry was a MISS.
   *
   * `statSync` on purpose. This runs inside a `mapPool` lane on a route that
   * awaits everything else, and the async form costs a thread-pool hop per
   * agent to save a syscall that measured 0.0022 ms warm — a full cap of 32 of
   * them is 0.07 ms, an order of magnitude under ONE of the reads they avoid
   * (0.64 ms).
   */
  private async readOne(t: AgentProseTarget): Promise<{
    sentence: AgentSentence | null;
    cached: boolean;
    opened: boolean;
    retried: boolean;
  }> {
    const miss = { sentence: null, cached: false, opened: false, retried: false };
    // ONE resolution, here rather than inside `tailScan`: the `stat` below and
    // the read must be the same file, and `resolveSourceFile` returns an
    // absolute path that `tailScan` then passes through unchanged. Null means
    // unresolvable — a relative key with no base — which is a file this server
    // cannot name, not one it failed to read.
    const path = resolveSourceFile(this.sourceBase, t.file);
    if (path === null) return miss;
    let mtimeMs: number;
    let size: number;
    try {
      const st = statSync(path);
      mtimeMs = st.mtimeMs;
      size = st.size;
    } catch {
      // Gone, unreadable, or an unmounted remote root. Drop any memory of it —
      // a file that comes back is a file to read again.
      this.cache.delete(path);
      return miss;
    }
    const cached = this.cache.get(path);
    if (cached && cached.mtimeMs === mtimeMs && cached.size === size && cached.agentId === t.agentId) {
      // Touch, so the eviction order below stays least-recently-USED.
      this.remember(path, cached);
      return { sentence: cached.sentence, cached: true, opened: false, retried: false };
    }
    const { sentence, retried, errored } = await this.scan(path, t);
    if (errored) {
      // A FAILED READ IS NOT A MISS, and this branch is the whole reason
      // `tailScan` reports the two apart. The memo key is (mtime, size), and an
      // EACCES, an I/O blip or a remote root that went away between the `stat`
      // above and the slice moves NEITHER — so remembering here would pin a
      // `null` under a key nothing can invalidate, and a finished agent's
      // sentence would be gone for the life of the process. Drop any memory
      // instead and let the next poll, ten seconds away, read it again. Mirrors
      // exactly what the `statSync` catch above already does; the read side was
      // the half that did not.
      this.cache.delete(path);
      // THE SENTENCE STILL COMES OUT, and this is where the blob-on-error fix
      // actually lands. `scan` carries a payload chip found at a narrow rung
      // past a wider rung's read failure — but this branch used to overwrite it
      // with `null` unconditionally, so that carry was dead code and the served
      // output was byte-identical to not having it. What is dropped on an error
      // is the MEMO (above), never the answer: a chip this process really read
      // is better than a blank row, and `errored` already stops it being cached.
      // NOT counted as a file read either: `filesRead` is "files actually
      // opened", and this one was not.
      return { sentence, cached: false, opened: false, retried };
    }
    this.remember(path, { mtimeMs, size, agentId: t.agentId, sentence });
    return { sentence, cached: false, opened: true, retried };
  }

  /**
   * The fallback ladder: 32 KB, then 128 KB, then 512 KB, then nothing.
   *
   * A WIDER RUNG IS ONLY WALKED WHEN THE ONE BEFORE IT BOTH MISSED AND DID NOT
   * SEE THE WHOLE FILE. `wholeFile` is what stops a 40 KB transcript being read
   * three times to find the same nothing — and it covers a file that is missing
   * or unresolvable too, which `tailScan` reports the same way, so a vanished
   * transcript is read ZERO times rather than three.
   *
   * A read that FAILED is the one thing that is neither a hit nor a clean miss.
   * It stops the ladder (a wider window on an unreadable file is a second error,
   * not a second chance) and it does not license a memo — see `readOne`, which
   * is why this is propagated rather than folded into "no sentence".
   *
   * `retried` is "did this file need more than the first window", whatever rung
   * finally answered. It feeds a counter, not a decision — and that counter is
   * RETURNED BUT UNCONSUMED, deliberately, along with `filesRead` and
   * `cacheHits`. All three are COST, and cost is already observable from
   * outside as latency; they ride on the result so a harness or a probe can
   * read them without this class growing a logger of its own. (This note used
   * to say "a counter the route logs". The route logged none of them.)
   *
   * `shed` IS THE EXCEPTION and the route does surface it, once per process:
   * it is the one bound whose effect is invisible in the payload, because a
   * shed agent's row is indistinguishable from an agent that has not spoken.
   */
  private async scan(
    path: string,
    t: AgentProseTarget,
  ): Promise<{ sentence: AgentSentence | null; retried: boolean; errored: boolean }> {
    // THE BLOB SURVIVES A WIDER RUNG'S FAILURE. A read error stops the ladder (a
    // wider window on an unreadable file is a second error, not a second
    // chance), and a first draft returned `sentence: null` there — which threw
    // away a payload chip rung 1 had already found, because the ONLY reason the
    // ladder widened was that the blob is not a hit. Net effect was a row that
    // drew nothing where the old code drew the payload. The blob is carried
    // across rungs and spent if the ladder ends for any reason.
    let blob: AgentSentence | null = null;
    for (const [i, bytes] of this.rungs.entries()) {
      const pass = await this.scanOnce(path, t, bytes);
      blob = blob ?? pass.blob;
      if (pass.errored) return { sentence: blob, retried: i > 0, errored: true };
      // A BLOB IS NOT A HIT FOR THE LADDER'S PURPOSES (live-uniform PR 4), and
      // this is the load-bearing half of "keep walking". `scanOnce` returns the
      // payload-only turn it rejected, and if THAT ended the ladder here the
      // rule would be inverted: an agent whose newest line is a JSON blob would
      // stop at 32 KB and draw a chip, when the prose that justifies the whole
      // "keep walking" argument is one rung further out. So only real prose,
      // the whole file, or the last rung ends it — and the blob is spent at
      // exactly that point and not before.
      if (pass.sentence || pass.wholeFile || i === this.rungs.length - 1) {
        return { sentence: pass.sentence ?? blob, retried: i > 0, errored: false };
      }
    }
    // Unreachable: `rungs` always holds at least the first window.
    return { sentence: null, retried: false, errored: false };
  }

  /** One windowed pass: the newest entry in it that is prose this agent wrote. */
  private async scanOnce(
    path: string,
    t: AgentProseTarget,
    bytes: number,
  ): Promise<{
    sentence: AgentSentence | null;
    /** The newest payload-only turn this pass rejected — see `scan`. */
    blob: AgentSentence | null;
    wholeFile: boolean;
    errored: boolean;
  }> {
    // A BOX rather than a bare `let`, for the reason `collectAgentPromptPreview`
    // needs an `as string` on its result: TypeScript narrows a `let` to its
    // initializer and does not un-narrow it for an assignment made inside a
    // callback, so the honest spelling of "the callback filled this in" is a
    // field, not a cast.
    // `blob` is the SECOND box, and it is the fence-skip's whole cost on this
    // side (live-uniform PR 4). See the rejection below for why an agent's
    // payload-only turn is not allowed to end the walk on its own.
    const out: { sentence: AgentSentence | null; blob: AgentSentence | null } = {
      sentence: null,
      blob: null,
    };
    const scan = await tailScan(path, bytes, (line) => {
      const entry = parseEntry(line) as any;
      if (!entry) return false;
      // Every line of an agent transcript carries the PARENT session's id — the
      // guard `collectAgentPromptPreview` and `collectAgentDetail` both apply,
      // and the reason a replayed line of some other session cannot supply a
      // sentence here.
      if (entry.sessionId !== t.sessionId) return false;
      // DELEGATED WORK ONLY, and this is the guard that makes a wrong sentence
      // impossible rather than merely unlikely. The file is the agent's own by
      // construction (`liveAgentFiles`), but "by construction" is a property of
      // the caller, and the failure it protects against — printing the MAIN
      // LOOP's newest line on a subagent's row as the agent's own words — is
      // the one this whole mechanism must never produce. A main-loop entry has
      // no `isSidechain`, so requiring it costs nothing and closes the door
      // from this side too. Measured across 412 agent transcripts since
      // 2026-07-01: all 3,737 prose entries in them carry `isSidechain: true`.
      if (entry.isSidechain !== true) return false;
      // Present-and-different is positive evidence the line is some other
      // agent's; ABSENT is no evidence at all (older transcripts predate the
      // field — though all 3,737 entries above carry it). So: verified when it
      // is there, not required.
      if (typeof entry.agentId === "string" && entry.agentId && entry.agentId !== t.agentId) {
        return false;
      }
      // `allowSidechain`, and it is the whole difference from the main loop's
      // reader: every line of a real agent transcript is flagged `isSidechain`
      // (which the gate above now REQUIRES), so the default would reject the
      // file entirely. The other flags (`isMeta`, `isApiErrorMessage`) still
      // apply — the harness's "API Error: 529 Overloaded" lands last in an
      // aborted turn, and it is not what the agent said.
      const text = assistantTextFromEntry(entry, { allowSidechain: true });
      if (text === null) return false;
      // `sanitizeProse` and not `sanitizeOneLine` since the prose payload, at the
      // same cap and through the same function the MAIN LOOP's sentence goes
      // through in `routes.ts`. The two producers had to move together: one
      // flattening its newlines while the other kept them would put an agent's
      // line and its loop's line — the same column, one indented under the other
      // — in two different shapes.
      const one = sanitizeProse(text, SENTENCE_MAX_CHARS);
      // Whitespace-only prose is not a sentence. Keep walking BACKWARDS rather
      // than returning a hit with nothing in it: a blank line on the row is the
      // one output this reader must never produce.
      if (one === null) return false;
      const atIso = entry.timestamp;
      // The stamp is copied verbatim off the JSONL by everything upstream and
      // validated by nothing, so it is validated here — the field is the
      // tooltip's anchor and PR 4's ring anchor, and an entry whose stamp
      // cannot be parsed simply is not the sentence: the walk goes on to an
      // older one that can.
      if (typeof atIso !== "string" || !Number.isFinite(Date.parse(atIso))) return false;
      const found: AgentSentence = {
        text: one.text,
        atIso,
        skipped: one.skipped,
        truncated: one.truncated,
      };
      // A PAYLOAD-ONLY TURN DOES NOT END AN AGENT'S WALK (live-uniform PR 4),
      // and this is the one place the two producers deliberately differ. The
      // main loop's row has exactly one candidate — the newest assistant line —
      // so its chip is the whole of what it can say. An agent reader is already
      // walking backwards through its own transcript, and an agent's OLDER PROSE
      // IS MORE USEFUL THAN ITS NEWEST PAYLOAD: "reading the four candidate
      // files" beats `⟨json 812 B⟩` on a row whose whole job is to say what that
      // agent is doing. So the blob is REMEMBERED (newest wins — the first one
      // this backwards scan meets) and the walk continues; it is served only if
      // the walk exhausts without finding prose, which is the difference between
      // "this agent has said nothing but data" and "this agent's last line
      // happened to be data".
      //
      // MEASURED, because rejecting more candidates is exactly what moves the
      // window ladder (`rungs` above says so in as many words — "raising the cap
      // does not change which entry the walk lands on; rejecting more candidates
      // does"). Over 581 agent transcripts active in 14 days, at 2,905 simulated
      // LIVE INSTANTS rather than at end-of-file: the rung this rule needs is
      // unchanged on **every one of them** (0 changed). The ladder is untouched
      // by this PR, and that is a measurement rather than an assumption.
      if (!found.text) {
        if (!out.blob) out.blob = found;
        return false;
      }
      out.sentence = found;
      return true;
    });
    return {
      sentence: out.sentence,
      blob: out.blob,
      wholeFile: scan.wholeFile,
      errored: scan.errored,
    };
  }

  /** Insert-or-refresh, evicting the least recently used entry past the bound. */
  private remember(path: string, entry: CachedProse): void {
    // Delete first: `Map` keeps INSERTION order, so re-setting an existing key
    // in place would leave it where it was and make the eviction below shed a
    // file that is being read every poll.
    this.cache.delete(path);
    this.cache.set(path, entry);
    if (this.cache.size <= this.cacheMax) return;
    for (const k of this.cache.keys()) {
      this.cache.delete(k);
      if (this.cache.size <= this.cacheMax) return;
    }
  }
}
