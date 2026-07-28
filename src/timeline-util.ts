// Pure, DOM-free bucketing behind the session drill-down's timeline ↔ prompts
// linking. Kept out of webclient.ts — which does module-scope DOM lookups and
// is therefore never imported by the suite — so `bun test` can pin the bucket
// rule directly. Deterministic given its arguments; zero dependencies.
//
// The rule mirrors `bucketPromptCosts` in server.ts EXACTLY, because the band
// the client paints must cover the same window the cost chip was computed over:
// bucket i is `[prompts[i].timestamp, prompts[i+1].timestamp)`, plain `<`/`<=`
// string compare on the ISO timestamps (locale collation would reorder them),
// prompts with a falsy timestamp excluded from the boundaries entirely, and
// everything at or after the last dated prompt in that last bucket.

/**
 * The index (into `promptTimestamps`) of the prompt whose window contains
 * `startIso`, or -1 when it falls before the first dated prompt — the server's
 * `preFirstPrompt` bucket.
 *
 * Returned indices are always positions of DATED prompts, so an undated prompt
 * is never reported as the owner of anything (its work is swallowed by the
 * previous bucket, exactly as the server accounts for it).
 */
export function promptBucketForSpan(promptTimestamps: string[], startIso: string): number {
  let owner = -1;
  for (let i = 0; i < promptTimestamps.length; i++) {
    const ts = promptTimestamps[i];
    if (!ts) continue; // undated prompt: never a boundary (see the note above)
    // Half-open on the left: a span exactly ON a boundary belongs to the LATER
    // bucket, matching the server's `bounds[i + 1].timestamp <= row.timestamp`.
    if (ts <= startIso) owner = i;
    else break; // the list is timestamp-sorted; nothing later can own this span
  }
  return owner;
}

/**
 * The half-open `[start, end)` of bucket `at`, where `end` is null for the last
 * dated prompt (its window runs to the end of the session — the caller clamps
 * it to whatever right edge it is drawing on).
 *
 * Null when `at` is not a dated prompt's index — an undated prompt opens no
 * window, so there is nothing to band. That is the real invariant; it is NOT
 * the same as "the server attributed this bucket": the server also nulls the
 * bucket PRECEDING an undated prompt (its window silently swallowed that
 * prompt's work), and this function still returns bounds for it. Unreachable in
 * practice, because the collector's stable sort puts a "" timestamp FIRST, so
 * an undated prompt only ever poisons `preFirstPrompt` — which has no locate
 * button. The webclient belts-and-braces it anyway by not offering ◎ on a row
 * whose cost came back null inside an otherwise complete envelope.
 */
export function promptBucketBounds(
  promptTimestamps: string[],
  at: number,
): { startIso: string; endIso: string | null } | null {
  const start = promptTimestamps[at];
  if (!start) return null;
  for (let i = at + 1; i < promptTimestamps.length; i++) {
    const ts = promptTimestamps[i];
    if (ts) return { startIso: start, endIso: ts };
  }
  return { startIso: start, endIso: null };
}

/**
 * Whether a span `[startIso, endIso]` touches the half-open bucket window
 * `[bucketStart, bucketEnd)` at all (`bucketEnd` null = the last bucket, which
 * runs to the end of the session).
 *
 * This is the OTHER of the two bucket questions, and deliberately not the same
 * as `promptBucketForSpan`. That one answers "which prompt LAUNCHED this span"
 * (one owner, decided by the start alone). This one answers "did this span
 * BILL into that prompt's window" — which the server's `agentRuns` counts for
 * every bucket a long-running agent straddles, so a prompt whose chip says
 * "19 runs" must ring 19 bars even when all 19 started under an earlier prompt.
 *
 * Plain string compare on the ISO stamps, same as everything else here.
 */
export function spanOverlapsBucket(
  startIso: string,
  endIso: string,
  bucketStart: string,
  bucketEnd: string | null,
): boolean {
  // Ends before the window opens → no overlap. `>=` on the left edge because a
  // span that merely touches the boundary instant still produced a row there.
  if (endIso < bucketStart) return false;
  return bucketEnd === null || startIso < bucketEnd;
}
