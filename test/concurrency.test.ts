import { expect, test, describe } from "bun:test";
import {
  activitySpans,
  concurrencyBuckets,
  countAxis,
  type ActivityRow,
  type ActivitySpan,
} from "../src/concurrency";

const T0 = Date.parse("2026-07-20T10:00:00.000Z");
const MIN = 60_000;

/** A row for `actor` at `T0 + minutes` (fractions allowed for sub-minute gaps). */
function row(actor: string, minutes: number, isAgent = false): ActivityRow {
  return { actor, isAgent, tsMs: T0 + minutes * MIN };
}

/** Compact `[startMin, endMin]` view of a span, for readable expectations. */
function at(s: ActivitySpan): [number, number] {
  return [(s.startMs - T0) / MIN, (s.endMs - T0) / MIN];
}

// --- The span rule -----------------------------------------------------------
//
// This is the load-bearing piece of PR 5 and the one thing `sessionTimeline`'s
// MIN/MAX shape cannot do, so it gets its own dedicated block.

describe("activitySpans — the gap rule", () => {
  test("rows closer together than the gap fold into ONE span", () => {
    const spans = activitySpans([
      row("s1|", 0),
      row("s1|", 1),
      row("s1|", 2),
      row("s1|", 4),
    ]);
    expect(spans.length).toBe(1);
    expect(at(spans[0]!)).toEqual([0, 4]);
    expect(spans[0]!.rows).toBe(4);
  });

  test("a quiet gap LONGER than the threshold closes the span and opens a new one", () => {
    // 10-minute silence in the middle: two working stretches, not one 20-minute
    // one. This is exactly the case a MIN/MAX fold gets wrong.
    const spans = activitySpans([
      row("s1|", 0),
      row("s1|", 2),
      row("s1|", 12),
      row("s1|", 14),
    ]);
    expect(spans.map(at)).toEqual([
      [0, 2],
      [12, 14],
    ]);
    expect(spans.map((s) => s.rows)).toEqual([2, 2]);
  });

  test("a lone row is a zero-width span, not a dropped one", () => {
    const spans = activitySpans([row("a", 3)]);
    expect(spans.length).toBe(1);
    expect(spans[0]!.startMs).toBe(spans[0]!.endMs);
    expect(spans[0]!.rows).toBe(1);
  });

  test("a long quiet stretch never widens a span (the MIN/MAX trap)", () => {
    // Touched at 10:00 and again six hours later: MIN/MAX says one six-hour
    // span, the gap rule says two instants of work.
    const spans = activitySpans([row("a", 0), row("a", 360)]);
    expect(spans.map(at)).toEqual([
      [0, 0],
      [360, 360],
    ]);
  });

  test("different actors never fold together, however interleaved", () => {
    const spans = activitySpans([
      row("s1|", 0),
      row("s2|", 0.5),
      row("s1|", 1),
      row("s2|", 1.5),
    ]);
    expect(spans.length).toBe(2);
    expect(spans.map((s) => s.actor).sort()).toEqual(["s1|", "s2|"]);
    for (const s of spans) expect(s.rows).toBe(2);
  });

  test("rows with an unparseable timestamp are dropped, not placed at 0", () => {
    const spans = activitySpans([
      { actor: "a", isAgent: false, tsMs: NaN },
      row("a", 0),
      row("a", 1),
    ]);
    expect(spans.length).toBe(1);
    expect(spans[0]!.rows).toBe(2);
    expect(at(spans[0]!)).toEqual([0, 1]);
  });

});

// --- The concurrency sweep ---------------------------------------------------

/** Buckets over `[fromMin, toMin]` of `sizeMin` minutes each. */
function sweep(spans: ActivitySpan[], fromMin: number, toMin: number, sizeMin: number) {
  return concurrencyBuckets(spans, T0 + fromMin * MIN, T0 + toMin * MIN, sizeMin * MIN);
}

/** A span from `startMin` to `endMin`. */
function span(actor: string, startMin: number, endMin: number, isAgent = false): ActivitySpan {
  return { actor, isAgent, startMs: T0 + startMin * MIN, endMs: T0 + endMin * MIN, rows: 2 };
}

describe("concurrencyBuckets", () => {
  test("peak is the highest SIMULTANEOUS count, not the number of actors seen", () => {
    // Three actors in one 60-min bucket, but never more than two at a time.
    const b = sweep(
      [span("a", 0, 10), span("b", 5, 15), span("c", 40, 50)],
      0,
      59,
      60,
    )[0]!;
    expect(b.peak).toBe(2);
    expect(b.active).toBe(3);
  });

  test("the main/subagent split is one snapshot AT the peak instant, so it sums to peak", () => {
    const b = sweep(
      [span("s1|", 0, 30), span("s1|a1", 5, 10, true), span("s1|a2", 6, 10, true)],
      0,
      59,
      60,
    )[0]!;
    expect(b.peak).toBe(3);
    expect(b.peakMain).toBe(1);
    expect(b.peakAgents).toBe(2);
    expect(b.peakMain + b.peakAgents).toBe(b.peak);
  });

  test("two zero-width spans at the SAME instant count as two", () => {
    const b = sweep([span("a", 5, 5), span("b", 5, 5, true)], 0, 9, 10)[0]!;
    expect(b.peak).toBe(2);
    expect(b.peakMain).toBe(1);
    expect(b.peakAgents).toBe(1);
  });

  test("a span covering quiet buckets marks every bucket it crosses", () => {
    // One 50-minute span over 10-minute buckets: all six columns it touches
    // report 1, even though only two of them contain an event.
    const buckets = sweep([span("a", 0, 50)], 0, 59, 10);
    expect(buckets.length).toBe(6);
    expect(buckets.map((b) => b.peak)).toEqual([1, 1, 1, 1, 1, 1]);
  });

  test("`active` counts an actor once even when it has several spans in the bucket", () => {
    const b = sweep([span("a", 0, 1), span("a", 20, 21), span("b", 30, 31)], 0, 59, 60)[0]!;
    expect(b.active).toBe(2);
    expect(b.activeMain).toBe(2);
    expect(b.peak).toBe(1); // never at the same time
  });

  test("spans are clipped to the grid, never counted outside it", () => {
    // A span that started well before the window still fills the window's own
    // buckets — that is the point of reading rows from before `since`.
    const buckets = sweep([span("a", -100, 5)], 0, 19, 10);
    expect(buckets.map((b) => b.peak)).toEqual([1, 0]);
    // One entirely before the grid contributes nothing.
    expect(sweep([span("z", -100, -50)], 0, 19, 10).map((b) => b.peak)).toEqual([0, 0]);
  });

  test("an empty window yields a dense all-zero grid, not an empty array", () => {
    const buckets = sweep([], 0, 59, 10);
    expect(buckets.length).toBe(6);
    expect(buckets.every((b) => b.peak === 0 && b.active === 0)).toBe(true);
  });

});

describe("countAxis", () => {

  test("a zero or nonsense peak still yields a usable axis", () => {
    expect(countAxis(0).max).toBe(1);
    expect(countAxis(Number.NaN).max).toBe(1);
  });
});
