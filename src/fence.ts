// Markdown fence lines, shared by `agent-prose.ts` (the live sentence's
// leading-block skip) and `pipeline-markers.ts` (`parseVerdict`, which never
// reads a verdict inside a fenced block). A leaf module: `agent-prose` imports
// `transcripts`, which imports `store`, which imports `pipeline-markers`, so the
// shared rule cannot live in either without an import cycle.

/**
 * A fence line and its info string — `agent-prose.ts`'s `hasOpenFence` regex, VERBATIM.
 *
 * Shared rather than re-spelled, and that is the whole point: `hasOpenFence`
 * decides whether the cut ended inside a block and this decides which block the
 * skip drops, so a line the two disagree about is a block one of them thinks is
 * closed and the other thinks is open. Both read `[ ]*` and a run of 3+ (NOT
 * CommonMark's `[ ]{0,3}` — see `BARE_FENCE_LINE` in `agent-prose.ts` for why
 * all the fence-shaped rules agree on that), and both apply the backtick rule
 * below.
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
export function fenceOpener(line: string): { char: string; width: number; lang: string } | null {
  const m = FENCE_LINE.exec(line);
  if (!m) return null;
  const run = m[1]!;
  const rest = m[2]!;
  const char = run[0]!;
  if (char === "`" && rest.includes("`")) return null;
  return { char, width: run.length, lang: rest.trim().split(/\s+/)[0] ?? "" };
}

/** Does this line CLOSE a block opened by `char` at `width`? */
export function fenceCloses(line: string, char: string, width: number): boolean {
  const m = FENCE_LINE.exec(line);
  if (!m) return false;
  const run = m[1]!;
  // Same character, no shorter than the opener, and nothing but spaces after —
  // `hasOpenFence`'s closer test, restated for the same reason as the opener's.
  return run[0] === char && run.length >= width && /^[ ]*$/.test(m[2]!);
}
