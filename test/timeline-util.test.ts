import { expect, test, describe } from "bun:test";
import {
  promptBucketBounds,
  promptBucketForSpan,
  spanOverlapsBucket,
} from "../src/timeline-util";
import { bucketPromptCosts } from "../src/server";

// Two prompts, ~11 minutes apart — the shape of the acceptance session
// (676607a0: prompts at 06:25 and 06:36, every agent launched after the second).
const TWO = ["2026-07-27T06:25:00.000Z", "2026-07-27T06:36:00.000Z"];

describe("promptBucketForSpan", () => {
  test("a span inside a bucket belongs to that bucket", () => {
    expect(promptBucketForSpan(TWO, "2026-07-27T06:30:00.000Z")).toBe(0);
    expect(promptBucketForSpan(TWO, "2026-07-27T06:41:00.000Z")).toBe(1);
  });

  test("a span exactly ON a boundary belongs to the LATER bucket", () => {
    // Same edge as the server's `bounds[i + 1].timestamp <= row.timestamp`.
    expect(promptBucketForSpan(TWO, "2026-07-27T06:25:00.000Z")).toBe(0);
    expect(promptBucketForSpan(TWO, "2026-07-27T06:36:00.000Z")).toBe(1);
  });

  test("before the first dated prompt is -1 (the preFirstPrompt bucket)", () => {
    expect(promptBucketForSpan(TWO, "2026-07-27T06:24:59.999Z")).toBe(-1);
  });

  test("after the last prompt stays in the last bucket — it has no right edge", () => {
    expect(promptBucketForSpan(TWO, "2026-07-28T23:00:00.000Z")).toBe(1);
  });

  test("an empty prompt list owns nothing", () => {
    expect(promptBucketForSpan([], "2026-07-27T06:30:00.000Z")).toBe(-1);
  });

  test("undated prompts are skipped: they never own a span", () => {
    // Index 1 carried no timestamp, so its work belongs to bucket 0 — the same
    // swallowing the server does (and then marks bucket 0 unattributable).
    const list = [TWO[0]!, "", TWO[1]!];
    expect(promptBucketForSpan(list, "2026-07-27T06:30:00.000Z")).toBe(0);
    expect(promptBucketForSpan(list, "2026-07-27T06:41:00.000Z")).toBe(2);
    // A leading undated prompt shifts nothing: it is not a boundary at all.
    expect(promptBucketForSpan(["", TWO[0]!], "2026-07-27T06:24:00.000Z")).toBe(-1);
    expect(promptBucketForSpan(["", TWO[0]!], "2026-07-27T06:26:00.000Z")).toBe(1);
  });
});

describe("promptBucketBounds", () => {
  test("a middle bucket ends at the next dated prompt", () => {
    expect(promptBucketBounds(TWO, 0)).toEqual({ startIso: TWO[0]!, endIso: TWO[1]! });
  });

  test("the last bucket has no right edge", () => {
    expect(promptBucketBounds(TWO, 1)).toEqual({ startIso: TWO[1]!, endIso: null });
  });

  test("undated prompts are neither an owner nor an edge", () => {
    const list = [TWO[0]!, "", TWO[1]!];
    expect(promptBucketBounds(list, 1)).toBeNull();
    // Bucket 0 skips the undated prompt and ends at the next DATED one.
    expect(promptBucketBounds(list, 0)).toEqual({ startIso: TWO[0]!, endIso: TWO[1]! });
  });

  test("out of range / empty list is null, not a half-built band", () => {
    expect(promptBucketBounds(TWO, 2)).toBeNull();
    expect(promptBucketBounds(TWO, -1)).toBeNull();
    expect(promptBucketBounds([], 0)).toBeNull();
  });
});

describe("spanOverlapsBucket", () => {
  // Bucket 0 of TWO: [06:25, 06:36). Bucket 1: [06:36, ∞).
  const B0 = { start: TWO[0]!, end: TWO[1]! };

  test("a span entirely inside the window overlaps it", () => {
    expect(
      spanOverlapsBucket("2026-07-27T06:28:00.000Z", "2026-07-27T06:30:00.000Z", B0.start, B0.end),
    ).toBe(true);
  });

  test("a straddling agent overlaps BOTH buckets — the ring must match agentRuns", () => {
    // Launched under prompt 0, still running well past prompt 1: the server
    // counts it in the agentRuns of both, so both bands have to ring it.
    const start = "2026-07-27T06:30:00.000Z";
    const end = "2026-07-27T06:50:00.000Z";
    expect(spanOverlapsBucket(start, end, B0.start, B0.end)).toBe(true);
    expect(spanOverlapsBucket(start, end, TWO[1]!, null)).toBe(true);
    // …while the OWNER (which prompt launched it) is bucket 0 alone.
    expect(promptBucketForSpan(TWO, start)).toBe(0);
  });

  test("an agent entirely before the window overlaps nothing", () => {
    expect(
      spanOverlapsBucket("2026-07-27T06:00:00.000Z", "2026-07-27T06:10:00.000Z", B0.start, B0.end),
    ).toBe(false);
  });

  test("an agent entirely after the window overlaps nothing", () => {
    expect(
      spanOverlapsBucket("2026-07-27T06:40:00.000Z", "2026-07-27T06:45:00.000Z", B0.start, B0.end),
    ).toBe(false);
  });

  test("the boundary instants: closed on the left, open on the right", () => {
    // Ends exactly when the window opens — that instant still billed here.
    expect(
      spanOverlapsBucket("2026-07-27T06:20:00.000Z", B0.start, B0.start, B0.end),
    ).toBe(true);
    // Starts exactly when the window closes — that is the NEXT bucket's.
    expect(
      spanOverlapsBucket(B0.end, "2026-07-27T06:40:00.000Z", B0.start, B0.end),
    ).toBe(false);
  });

  test("the last bucket has no right edge: anything not ending before it overlaps", () => {
    expect(
      spanOverlapsBucket("2026-07-28T20:00:00.000Z", "2026-07-28T23:00:00.000Z", TWO[1]!, null),
    ).toBe(true);
    expect(
      spanOverlapsBucket("2026-07-27T06:20:00.000Z", "2026-07-27T06:30:00.000Z", TWO[1]!, null),
    ).toBe(false);
  });

  test("an instantaneous span (start === end) still overlaps the window it lands in", () => {
    const at = "2026-07-27T06:30:00.000Z";
    expect(spanOverlapsBucket(at, at, B0.start, B0.end)).toBe(true);
  });
});

/**
 * The client's owner rule and the server's bucket walk are two implementations
 * of one boundary rule, and timeline-util.ts's header claims they match
 * EXACTLY. Nothing enforced that claim until this: drive both over the same
 * constructed sessions and assert they agree on every row's index.
 */
describe("client/server bucket parity", () => {
  const mrow = (timestamp: string) => ({
    timestamp,
    model: "claude-opus-4-8",
    agentId: null,
    input: 1000,
    output: 100,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
  });

  /**
   * The server reports costs positionally, so "which bucket did row r land in"
   * is recovered by giving each row a distinct cost and looking for it. Simpler:
   * feed the rows ONE at a time and read back which perPrompt entry moved.
   */
  function serverBucketFor(promptStamps: string[], rowIso: string): number {
    const { perPrompt, preFirstPrompt } = bucketPromptCosts(
      promptStamps.map((timestamp) => ({ timestamp })),
      [mrow(rowIso)],
    );
    if (preFirstPrompt.messages === 1) return -1;
    const hit = perPrompt.findIndex((c) => c !== null && c.messages === 1);
    return hit;
  }

  const cases: { name: string; prompts: string[]; rows: string[] }[] = [
    {
      name: "plain three-prompt session, rows in and around every window",
      prompts: [
        "2026-07-27T06:25:00.000Z",
        "2026-07-27T06:36:00.000Z",
        "2026-07-27T07:10:00.000Z",
      ],
      rows: [
        "2026-07-27T05:00:00.000Z", // pre-first
        "2026-07-27T06:30:00.000Z",
        "2026-07-27T06:40:00.000Z",
        "2026-07-27T09:30:00.000Z", // well past the last prompt
      ],
    },
    {
      name: "exact boundary rows land in the LATER bucket on both sides",
      prompts: ["2026-07-27T06:25:00.000Z", "2026-07-27T06:36:00.000Z"],
      rows: [
        "2026-07-27T06:25:00.000Z",
        "2026-07-27T06:36:00.000Z",
        "2026-07-27T06:24:59.999Z",
      ],
    },
    {
      name: "duplicate prompt timestamps — the LAST of the tie owns the window",
      prompts: [
        "2026-07-27T06:25:00.000Z",
        "2026-07-27T06:25:00.000Z",
        "2026-07-27T06:25:00.000Z",
        "2026-07-27T06:40:00.000Z",
      ],
      rows: [
        "2026-07-27T06:24:59.999Z",
        "2026-07-27T06:25:00.000Z",
        "2026-07-27T06:30:00.000Z",
        "2026-07-27T06:40:00.000Z",
      ],
    },
    {
      name: "a leading undated prompt is not a boundary for either side",
      prompts: ["", "2026-07-27T06:25:00.000Z", "2026-07-27T06:36:00.000Z"],
      rows: [
        "2026-07-27T06:00:00.000Z",
        "2026-07-27T06:25:00.000Z",
        "2026-07-27T06:40:00.000Z",
      ],
    },
  ];

  for (const c of cases) {
    test(c.name, () => {
      for (const row of c.rows) {
        expect({ row, idx: promptBucketForSpan(c.prompts, row) }).toEqual({
          row,
          idx: serverBucketFor(c.prompts, row),
        });
      }
    });
  }
});
