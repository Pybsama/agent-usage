// Pure, DOM-free span + concurrency math behind the "Concurrent agents" panel.
// Kept out of both store.ts (which owns SQL) and
// webclient.ts (which is DOM-bound) so `bun test` can pin the span rule directly
// without standing up a DOM at all. Deterministic given its arguments (no
// Date.now(), no DOM); zero dependencies.
//
// The whole panel is derived from `messages` timestamps that were already
// collected — nothing new is written, so it backfills over the entire corpus the
// day it lands. What is genuinely NEW here is the SPAN RULE. `sessionTimeline`'s
// grouped MIN/MAX gives one span per actor and only ever widens it: a session
// that was touched at 09:00 and again at 15:00 becomes a single six-hour span,
// which is exactly the wrong answer for "how many agents were working at once".
// So instead of MIN/MAX this module walks an actor's rows in time order and
// CLOSES the current span whenever the quiet gap between two consecutive rows
// exceeds `ACTIVITY_GAP_MS`.

/**
 * The quiet gap that closes a span. Two consecutive rows of the same actor more
 * than this far apart belong to two separate working spans; the time between
 * them counts as nobody working.
 *
 * 5 minutes, and deliberately its OWN constant rather than an alias of one of
 * the live layer's bounds — those are calibrated to a different signal:
 *
 * - `WORKING_WINDOW_MS` (90 s) measures status-line HEARTBEATS, which arrive
 *   every few seconds while a session renders. Usage rows are far sparser (one
 *   per assistant API response), and a single long tool call — a `bun test` run,
 *   a build, a big Read — routinely leaves well over 90 s with no row while the
 *   agent is unambiguously working. Borrowing the heartbeat window would shred
 *   continuous work into fragments and UNDERCOUNT concurrency.
 * - `IDLE_FOLD_MS` (30 min) is the "stop showing this quiet session" bound,
 *   deliberately generous because a quiet session is still open. Used here it
 *   would count a half-hour of silence as work and INFLATE every bar.
 *
 * Measured against the local corpus (66,397 consecutive-row gaps since
 * 2026-07-01): median 9.8 s, p90 36.7 s, p95 69.4 s, p98 238 s, p99 552 s. The
 * distribution is bimodal — within-turn tool loops in seconds, between-prompt
 * human latency in many minutes — and 5 min sits in the flat valley between the
 * two modes, which is what makes it defensible rather than arbitrary: the rule
 * closes 1.65% of gaps at 5 min, 2.43% at 3 min and 0.92% at 10 min, so moving
 * it a couple of minutes either way barely moves the picture. At 90 s it would
 * close 4.0%, at 30 min only 0.40%.
 */
export const ACTIVITY_GAP_MS = 5 * 60_000;

/**
 * One usage row reduced to what the span rule needs. `actor` is the working
 * unit — a session's main loop or ONE subagent — and must already be unique per
 * unit (the store keys it `session_id|agent_id`, because a handful of agent ids
 * recur across sessions and keying on the agent id alone would fuse two
 * different agents into one span).
 */
export interface ActivityRow {
  actor: string;
  /** True for a subagent row (`agent_id NOT NULL`), false for a main loop. */
  isAgent: boolean;
  tsMs: number;
}

/** A contiguous working stretch of one actor. `startMs === endMs` for a lone row. */
export interface ActivitySpan {
  actor: string;
  isAgent: boolean;
  startMs: number;
  endMs: number;
  /** Rows folded into this span (≥1) — the tie-break-free "was this real work". */
  rows: number;
}

/**
 * Split rows into per-actor working spans, closing a span whenever the gap to
 * the next row of the SAME actor exceeds `gapMs`.
 *
 * Streams the rows in TIME order and keeps one open span per actor in a Map, so
 * the whole pipeline sorts at most once: the store hands over rows already in
 * `timestamp` order (index order — no temp B-tree), each row extends or closes
 * only its own actor's open span, and because spans are emitted the moment they
 * open the output is already start-ordered. The function stays total for
 * arbitrary input: an O(n) ascending check falls back to a single sort by `tsMs`
 * when the caller's rows are not in time order. Rows with a non-finite `tsMs`
 * are dropped — they cannot be placed on a timeline at all.
 *
 * A span's end is its LAST row's timestamp, never extended by a tail: we know
 * the actor produced output at that instant and we do not know how long it kept
 * working afterwards, so the conservative edge is the honest one. A single-row
 * span is therefore an instant, which still registers as 1 concurrent worker at
 * that instant (see `concurrencyBuckets`).
 */
export function activitySpans(
  rows: ActivityRow[],
  gapMs: number = ACTIVITY_GAP_MS,
): ActivitySpan[] {
  const usable = rows.filter((r) => Number.isFinite(r.tsMs));
  let ascending = true;
  for (let i = 1; i < usable.length; i++) {
    if (usable[i]!.tsMs < usable[i - 1]!.tsMs) {
      ascending = false;
      break;
    }
  }
  const ordered = ascending ? usable : usable.slice().sort((a, b) => a.tsMs - b.tsMs);

  const spans: ActivitySpan[] = [];
  const open = new Map<string, ActivitySpan>();
  for (const r of ordered) {
    const cur = open.get(r.actor);
    if (cur && r.tsMs - cur.endMs <= gapMs) {
      cur.endMs = r.tsMs;
      cur.rows++;
      // An actor's rows can carry both flavours only if the caller mis-keyed
      // them; `isAgent` is a property of the actor, so the first row wins.
      continue;
    }
    const span: ActivitySpan = {
      actor: r.actor,
      isAgent: r.isAgent,
      startMs: r.tsMs,
      endMs: r.tsMs,
      rows: 1,
    };
    spans.push(span);
    open.set(r.actor, span);
  }
  // Already start-ordered: spans are pushed when they open, and opens happen in
  // time order (the store's per-actor grouping is an implementation detail of
  // the query, not something a consumer should have to know about).
  return spans;
}

/**
 * One column of the chart. `peak` is the highest number of spans overlapping any
 * single INSTANT inside the bucket — not the number of actors that touched it —
 * and `peakMain`/`peakAgents` are the split AT that instant, so they always sum
 * to `peak` and the column can be drawn as a stack.
 *
 * `active*` are the plain "touched this bucket at all" counts, which are ≥ the
 * peak and answer a different, coarser question. Both are published because the
 * distinction is the whole honesty of the panel at wide bucket sizes: over a
 * 1-day bucket, 40 agents ran and at most 4 ever overlapped.
 */
export interface ConcurrencyBucket {
  /** Bucket start, epoch ms (the grid floors to whole buckets, like the series grid). */
  startMs: number;
  peak: number;
  peakMain: number;
  peakAgents: number;
  active: number;
  activeMain: number;
  activeAgents: number;
}

/**
 * Sweep the spans into a dense bucket grid over `[startMs, endMs]`, reporting
 * each bucket's peak instantaneous concurrency (plus its main/subagent split at
 * that instant) and its distinct-actor counts.
 *
 * The grid floors to whole buckets exactly as `recentByModelBuckets` does
 * (`floor(t / bucketMs)`), so a concurrency column lines up with the by-model
 * column for the same window.
 *
 * The sweep is event-based: +1 at each span start, −1 at each span end, with
 * every +1 at an instant applied BEFORE the −1s at that same instant. That
 * ordering is what makes a zero-width span (a lone row) count as 1 rather than
 * vanishing, and it is why the peak is sampled twice per event time: once at the
 * instant itself (after the +1s) and once across the open interval that follows
 * (after the −1s), which is how a span spanning many quiet buckets still marks
 * every bucket it covers.
 */
export function concurrencyBuckets(
  spans: ActivitySpan[],
  startMs: number,
  endMs: number,
  bucketMs: number,
  /**
   * WHERE COLUMN ZERO SITS — 0 (the unix epoch) for every window but the one
   * read off a calendar, and identical arithmetic there. The by-model grid takes
   * the same argument from the same place, which is what keeps the promise in
   * this function's own header ("a concurrency column lines up with the by-model
   * column for the same window") true under both. See
   * `ResolvedWindow.bucketOriginIso`.
   *
   * Every `idx()` below is called on a value already clipped into
   * `[startMs, endMs]`, so with an origin at the window start the argument is
   * never negative and `Math.floor` is the same floor it was.
   */
  originMs = 0,
): ConcurrencyBucket[] {
  const step = Math.max(1, Math.round(bucketMs));
  const idx = (t: number) => Math.floor((t - originMs) / step);
  const firstIdx = idx(startMs);
  const lastIdx = idx(endMs);
  const out: ConcurrencyBucket[] = [];
  for (let i = firstIdx; i <= lastIdx; i++) {
    out.push({
      startMs: originMs + i * step,
      peak: 0,
      peakMain: 0,
      peakAgents: 0,
      active: 0,
      activeMain: 0,
      activeAgents: 0,
    });
  }
  if (!out.length) return out;

  // Raise the peak of every bucket touched by the closed ms range [lo, hi],
  // clipped to the grid. `main + agents` is recorded as one atomic snapshot, so
  // the split always belongs to the instant that produced the peak.
  const raise = (lo: number, hi: number, main: number, agents: number): void => {
    const total = main + agents;
    if (total <= 0) return;
    const from = Math.max(lo, startMs);
    const to = Math.min(hi, endMs);
    if (from > to) return;
    for (let i = idx(from); i <= idx(to); i++) {
      const b = out[i - firstIdx]!;
      if (total > b.peak) {
        b.peak = total;
        b.peakMain = main;
        b.peakAgents = agents;
      }
    }
  };

  interface Event {
    t: number;
    delta: number;
    isAgent: boolean;
  }
  const events: Event[] = [];
  for (const s of spans) {
    events.push({ t: s.startMs, delta: 1, isAgent: s.isAgent });
    events.push({ t: s.endMs, delta: -1, isAgent: s.isAgent });
  }
  // Ascending by time; at equal times every open (+1) precedes every close (−1).
  events.sort((a, b) => a.t - b.t || b.delta - a.delta);

  let main = 0;
  let agents = 0;
  let prevT: number | null = null;
  for (let i = 0; i < events.length; ) {
    const t = events[i]!.t;
    // The open interval since the previous event time carries the counts left
    // over from that event: [prevT + 1, t − 1] in whole ms (the instants
    // themselves are sampled separately, below).
    if (prevT !== null && t > prevT + 1) raise(prevT + 1, t - 1, main, agents);
    // All opens at `t`.
    while (i < events.length && events[i]!.t === t && events[i]!.delta === 1) {
      if (events[i]!.isAgent) agents++;
      else main++;
      i++;
    }
    // The instant itself, at its maximum.
    raise(t, t, main, agents);
    // All closes at `t`.
    while (i < events.length && events[i]!.t === t) {
      if (events[i]!.isAgent) agents--;
      else main--;
      i++;
    }
    prevT = t;
  }

  // Distinct actors per bucket — a separate pass, because "how many actors
  // touched this bucket" is a set question the running sweep cannot answer (one
  // actor can open and close several spans inside a single bucket).
  const seen = out.map(() => new Set<string>());
  for (const s of spans) {
    const from = Math.max(s.startMs, startMs);
    const to = Math.min(s.endMs, endMs);
    if (from > to) continue;
    for (let i = idx(from); i <= idx(to); i++) {
      const at = i - firstIdx;
      if (seen[at]!.has(s.actor)) continue;
      seen[at]!.add(s.actor);
      const b = out[at]!;
      b.active++;
      if (s.isAgent) b.activeAgents++;
      else b.activeMain++;
    }
  }
  return out;
}

/**
 * An integer axis for a count chart: `chartScale`'s "nice" ladder happily
 * returns 1.2 or 2.5 as a tick, which is meaningless for "agents at once". This
 * picks a whole-number step from a 1/2/5/10… ladder so every tick — and the axis
 * top — is an integer, and the top is never below `peak`. `chartScale` rounds
 * the step too; the ladders differ, and that difference is why these stay two
 * functions (`NICE_RUNGS` contains 1.2 and 2.5).
 */
export function countAxis(peak: number, tickCount = 4): { max: number; ticks: number[] } {
  const top = Number.isFinite(peak) && peak > 0 ? Math.ceil(peak) : 1;
  // A peak below the requested tick count gets FEWER ticks rather than a step of
  // 1 stretched to an axis top of 4 — a chart of "at most 2 at once" should top
  // out at 2, not leave half the plot permanently empty.
  const ticks = Math.max(1, Math.min(Math.round(tickCount), top));
  let step = 1;
  while (step * ticks < top) {
    // 1, 2, 5, 10, 20, 50, … — the same shape as `niceMax`, restricted to ints.
    const exp = Math.pow(10, Math.floor(Math.log10(step)));
    const frac = step / exp;
    step = frac < 2 ? 2 * exp : frac < 5 ? 5 * exp : 10 * exp;
  }
  const max = step * ticks;
  return { max, ticks: Array.from({ length: ticks + 1 }, (_, i) => i * step) };
}
