import { describe, expect, test } from "bun:test";

import {
  evenPlan,
  RIBBON_H,
  RIBBON_H_NARROW,
  ribbonLabel,
  ribbonMaxDur,
  ribbonPlan,
  stepKind,
  stepOffsetLabel,
  tickHeight,
  timePlan,
  TICK_MIN_W,
  TICK_GAP,
  TIME_TICK_W,
} from "../src/ribbon";
import type { AgentStep } from "../src/transcripts";
import { steps892 } from "./fixtures/agent-892-steps";

/** The strip width the sheet measures at a 1440px window, near enough. */
const W = 1300;

const T0 = Date.parse("2026-08-01T10:00:00.000Z");
const at = (ms: number): string => new Date(T0 + ms).toISOString();

function tool(over: Partial<AgentStep> = {}): AgentStep {
  return { kind: "tool", ts: at(0), tool: "Bash", summary: "", ...over };
}
function say(over: Partial<AgentStep> = {}): AgentStep {
  return { kind: "say", ts: at(0), text: "…", ...over };
}

/** The real 892-step agent, as the client would receive it. */
const BIG = steps892() as AgentStep[];

describe("stepKind", () => {
  test("the tools that share a colour, and the one that overrides every colour", () => {
    expect(stepKind(say())).toBe("say");
    expect(stepKind(tool({ tool: "Bash" }))).toBe("bash");
    for (const t of ["Read", "Grep", "Glob", "ToolSearch"])
      expect(stepKind(tool({ tool: t }))).toBe("read");
    for (const t of ["Edit", "Write", "NotebookEdit"])
      expect(stepKind(tool({ tool: t }))).toBe("edit");
    // An MCP tool names itself and gets no colour of its own.
    expect(stepKind(tool({ tool: "mcp__claude-in-chrome__navigate" }))).toBe("other");
    // Errors win over EVERY other rule, including narration's.
    expect(stepKind(tool({ tool: "Edit", err: true }))).toBe("err");
    expect(stepKind({ ...say(), err: true })).toBe("err");
  });
});

describe("the height denominator", () => {
  test("the 1,000ms floor IS the no-duration guard", () => {
    // The narration-only agent (aprompt_suggestion-8291a5, session
    // 97b0b75b — 2 say steps, no durMs anywhere), which is the shape 739 agents
    // in this corpus have and the only one that reaches the floor.
    const narration = [say({ ts: at(0) }), say({ ts: at(4000) })];
    expect(ribbonMaxDur(narration)).toBe(1000);
    // Every tick lands on the base height — not NaN, and not zero.
    for (const s of narration) {
      const h = tickHeight(s.durMs, ribbonMaxDur(narration));
      expect(h).toBe(6);
      expect(Number.isFinite(h)).toBe(true);
    }
  });

  test("an agent where only SOME steps resolved still gets relative heights", () => {
    // Why the floor beats a `maxDur <= 0` bail-out: this agent has a real
    // maximum, and the steps that never came back are simply the short ones.
    const steps = [tool({ durMs: 8000 }), tool({}), tool({ durMs: 2000 })];
    const max = ribbonMaxDur(steps);
    expect(max).toBe(8000);
    expect(tickHeight(8000, max)).toBe(34);
    expect(tickHeight(2000, max)).toBe(20);
    expect(tickHeight(undefined, max)).toBe(6);
  });

  test("a NaN or negative durMs does not poison the maximum", () => {
    expect(ribbonMaxDur([tool({ durMs: NaN }), tool({ durMs: -5 })])).toBe(1000);
    expect(tickHeight(NaN, 1000)).toBe(6);
    // …and a duration past the maximum (a payload the client did not compute)
    // is clamped rather than run off the top of the strip.
    expect(tickHeight(99_999, 1000)).toBe(34);
  });

  test("an empty feed has a denominator too", () => {
    expect(ribbonMaxDur([])).toBe(1000);
  });
});

describe("evenPlan — one tick each, until they will not fit", () => {
  test("0 steps draws nothing at all", () => {
    const plan = evenPlan([], W);
    expect(plan.ticks).toEqual([]);
    expect(plan.perTick).toBe(1);
  });

  test("4 steps are 4 ticks, and each tick is its own step", () => {
    const steps = [tool({ durMs: 10 }), say(), tool({ tool: "Read" }), tool({ err: true })];
    const plan = evenPlan(steps, W);
    expect(plan.ticks.length).toBe(4);
    expect(plan.ticks.map((t) => t.step)).toEqual([0, 1, 2, 3]);
    expect(plan.ticks.map((t) => t.count)).toEqual([1, 1, 1, 1]);
    expect(plan.ticks.map((t) => t.kind)).toEqual(["bash", "say", "read", "err"]);
  });

  test("892 steps BUCKET rather than clip, and every step is inside one bucket", () => {
    // The prototype rendered 892 ticks needing 1,783px into a strip that is
    // never wider than ~1,400 and let CSS clip the rest, silently.
    const plan = evenPlan(BIG, W);
    const maxTicks = Math.floor((W + TICK_GAP) / (TICK_MIN_W + TICK_GAP));
    expect(plan.ticks.length).toBeLessThanOrEqual(maxTicks);
    expect(plan.perTick).toBe(Math.ceil(BIG.length / maxTicks));
    // Exact, not "no overflow": the buckets partition the feed.
    expect(plan.ticks.length).toBe(Math.ceil(BIG.length / plan.perTick));
    expect(plan.ticks.reduce((n, t) => n + t.count, 0)).toBe(BIG.length);
  });

  test("the acceptance agent's 226 steps need no bucketing at all", () => {
    const steps = Array.from({ length: 226 }, (_, i) => tool({ ts: at(i * 1000) }));
    const plan = evenPlan(steps, W);
    expect(plan.perTick).toBe(1);
    expect(plan.ticks.length).toBe(226);
  });

  test("a bucket is coloured by its ERROR, and otherwise by its longest step", () => {
    // 8 steps into a 3px-wide strip: one tick, so the whole feed is one bucket.
    const narrow = 3;
    const withErr = [
      tool({ durMs: 9000, tool: "Bash" }),
      tool({ durMs: 5, tool: "Edit", err: true }),
    ];
    expect(evenPlan(withErr, narrow).ticks[0]!.step).toBe(1);
    expect(evenPlan(withErr, narrow).ticks[0]!.kind).toBe("err");
    const noErr = [tool({ durMs: 5, tool: "Bash" }), tool({ durMs: 9000, tool: "Edit" })];
    expect(evenPlan(noErr, narrow).ticks[0]!.step).toBe(1);
    expect(evenPlan(noErr, narrow).ticks[0]!.kind).toBe("edit");
    // …and it is as TALL as its tallest member, not as its representative: the
    // error above is 5ms and the bucket still stands for 9 seconds of work.
    expect(evenPlan(withErr, narrow).ticks[0]!.height).toBe(tickHeight(9000, 9000));
  });

  test("a strip too narrow for even one slot still plans one tick", () => {
    expect(evenPlan(BIG, 0).ticks.length).toBe(1);
    expect(evenPlan(BIG, 0).ticks[0]!.count).toBe(892);
  });
});

describe("timePlan — spaced by real time, and never overlapping", () => {
  /** The acceptance assertion: no two ticks' [left, left+w) intervals meet. */
  function assertNoOverlap(ticks: { left?: number }[], width: number): void {
    for (let i = 1; i < ticks.length; i++) {
      const prev = ticks[i - 1]!.left!;
      const cur = ticks[i]!.left!;
      expect(cur).toBeGreaterThanOrEqual(prev + TIME_TICK_W);
    }
    // …and nothing hangs off the right edge either.
    for (const t of ticks) {
      expect(t.left!).toBeGreaterThanOrEqual(0);
      expect(t.left! + TIME_TICK_W).toBeLessThanOrEqual(width);
    }
  }

  test("the real 892-step feed, at four widths — no two ticks intersect", () => {
    // Index bucketing cannot prevent this: the ticks are placed by CLOCK, and
    // this agent fires 890 tool calls in bursts a few hundred ms apart.
    for (const width of [1300, 900, 560, 120]) {
      const plan = timePlan(BIG, width);
      assertNoOverlap(plan.ticks, width);
      // Merged, never dropped: every step is behind some tick.
      expect(plan.ticks.reduce((n, t) => n + t.count, 0)).toBe(BIG.length);
      expect(plan.ticks.length).toBeLessThanOrEqual(BIG.length);
    }
  });

  test("steps that cluster into one millisecond collapse to one tick", () => {
    const burst = Array.from({ length: 50 }, () => tool({ ts: at(0) }));
    const plan = timePlan([...burst, tool({ ts: at(600_000) })], W);
    expect(plan.ticks.length).toBe(2);
    expect(plan.ticks[0]!.count).toBe(50);
    expect(plan.ticks[0]!.left).toBe(0);
    expect(plan.ticks[1]!.left).toBe(W - TIME_TICK_W);
  });

  test("evenly spread steps keep one tick each, positioned by their time", () => {
    const steps = [tool({ ts: at(0) }), tool({ ts: at(30_000) }), tool({ ts: at(60_000) })];
    const plan = timePlan(steps, W);
    expect(plan.ticks.map((t) => t.step)).toEqual([0, 1, 2]);
    expect(plan.ticks[1]!.left).toBe(Math.round((W - TIME_TICK_W) / 2));
    assertNoOverlap(plan.ticks, W);
  });

  test("a stamp that goes BACKWARDS does not un-sort the strip", () => {
    // Transcript stamps are wall clock and have been seen going backwards by a
    // millisecond; monotonic left edges are what make the merge a proof.
    const steps = [tool({ ts: at(0) }), tool({ ts: at(60_000) }), tool({ ts: at(59_000) })];
    const plan = timePlan(steps, W);
    assertNoOverlap(plan.ticks, W);
  });

  test("a feed with no parsable clock at all is one tick, not a crash", () => {
    const plan = timePlan([tool({ ts: "not a date" }), tool({ ts: "also not" })], W);
    expect(plan.ticks.length).toBe(1);
    expect(plan.ticks[0]!.count).toBe(2);
    expect(plan.ticks[0]!.left).toBe(0);
  });

  test("0 steps draws nothing", () => {
    expect(timePlan([], W).ticks).toEqual([]);
  });
});

describe("ribbonLabel", () => {
  test("it says when a tick is not one step — both modes", () => {
    const four = [tool(), tool(), tool(), tool()];
    expect(ribbonLabel(evenPlan(four, W), 4)).toContain("one tick each");
    expect(ribbonLabel(evenPlan(four, W), 4)).toContain("4 steps");
    const bucketed = ribbonLabel(evenPlan(BIG, W), BIG.length);
    expect(bucketed).toContain("1 tick = ");
    expect(bucketed).not.toContain("one tick each");
    const timed = ribbonLabel(timePlan(BIG, W), BIG.length);
    expect(timed).toContain("spaced by real time");
    expect(timed).toContain("1 tick = up to ");
    // A time-mode ribbon that merged nothing does not claim it did.
    const spread = [tool({ ts: at(0) }), tool({ ts: at(600_000) })];
    expect(ribbonLabel(timePlan(spread, W), 2)).not.toContain("1 tick =");
  });
});

describe("ribbonPlan", () => {
  test("the mode switch is the whole of T", () => {
    expect(ribbonPlan(BIG, W, false).mode).toBe("even");
    expect(ribbonPlan(BIG, W, true).mode).toBe("time");
    expect(ribbonPlan(BIG, W, false).ticks[0]!.left).toBeUndefined();
    expect(ribbonPlan(BIG, W, true).ticks[0]!.left).toBe(0);
  });
});

describe("stepOffsetLabel", () => {
  test("mm:ss from the feed's start, with minutes past 60 left alone", () => {
    const t0 = Date.parse("2026-08-01T10:00:00.000Z");
    expect(stepOffsetLabel("2026-08-01T10:00:00.000Z", t0)).toBe("00:00");
    expect(stepOffsetLabel("2026-08-01T10:00:07.000Z", t0)).toBe("00:07");
    expect(stepOffsetLabel("2026-08-01T10:01:23.000Z", t0)).toBe("01:23");
    // Three hours in: 184:07, because "04:07" would be a lie about a long agent.
    expect(stepOffsetLabel("2026-08-01T13:04:07.000Z", t0)).toBe("184:07");
    // Before the start (a stamp that went backwards) clamps rather than
    // rendering a negative offset.
    expect(stepOffsetLabel("2026-08-01T09:59:00.000Z", t0)).toBe("00:00");
    expect(stepOffsetLabel("nonsense", t0)).toBe("00:00");
  });
});

// --- what the review round added -------------------------------------------

describe("the strip's height is the encoding's range", () => {
  test("no tick is ever taller than the strip it is drawn in", () => {
    // The defect: `.ribbon { height: 22px }` under the stylesheet's 560px media
    // query against a tick that could reach 34, inside `overflow: hidden`. Every
    // step past ~33% of maxDur rendered as the same clipped mark, on the
    // viewport where it is hardest to notice.
    for (const h of [RIBBON_H, RIBBON_H_NARROW, 16, 12]) {
      for (const plan of [ribbonPlan(BIG, W, false, h), ribbonPlan(BIG, W, true, h)]) {
        expect(plan.ticks.length).toBeGreaterThan(0);
        for (const t of plan.ticks) {
          expect(t.height).toBeLessThanOrEqual(h);
          expect(t.height).toBeGreaterThanOrEqual(2);
        }
        // …and the tallest actually REACHES it: a range that fits by being tiny
        // would pass the bound above and encode nothing.
        expect(Math.max(...plan.ticks.map((t) => t.height))).toBe(h);
      }
    }
  });

  test("a 22px strip still SEPARATES durations rather than flattening them", () => {
    // The clipped version answered 34 for everything from 33% of maxDur upward,
    // so this is the assertion that would have failed then and passes now.
    const max = 100_000;
    const heights = [0, 0.1, 0.3, 0.6, 1].map((f) =>
      tickHeight(max * f, max, RIBBON_H_NARROW),
    );
    expect(heights).toEqual([4, 10, 14, 18, 22]);
    // Strictly increasing — no two of those land on the same px.
    for (let i = 1; i < heights.length; i++)
      expect(heights[i]!).toBeGreaterThan(heights[i - 1]!);
  });

  test("the desktop numbers are exactly what they were", () => {
    // 6 + 28, ported from the prototype. Scaling must not have moved them.
    expect(tickHeight(0, 1000)).toBe(6);
    expect(tickHeight(1000, 1000)).toBe(34);
    expect(tickHeight(0, 1000, RIBBON_H)).toBe(6);
    expect(tickHeight(250, 1000, RIBBON_H)).toBe(20);
  });

  test("a strip with no measurable height falls back rather than vanishing", () => {
    expect(tickHeight(1000, 1000, 0)).toBe(RIBBON_H);
    expect(tickHeight(1000, 1000, NaN)).toBe(RIBBON_H);
  });
});

describe("every tick knows the bucket it stands for", () => {
  test("[from, to) partitions the feed, in both modes", () => {
    for (const plan of [evenPlan(BIG, W), timePlan(BIG, W)]) {
      let cursor = 0;
      for (const t of plan.ticks) {
        expect(t.from).toBe(cursor);
        expect(t.to).toBeGreaterThan(t.from);
        expect(t.to - t.from).toBe(t.count);
        // The representative is always inside the bucket it represents.
        expect(t.step).toBeGreaterThanOrEqual(t.from);
        expect(t.step).toBeLessThan(t.to);
        cursor = t.to;
      }
      expect(cursor).toBe(BIG.length);
    }
  });

  test("a re-plan at another width still has a bucket containing any given step", () => {
    // What the DOM uses it for: after a resize no tick's `step` equals the
    // selected index any more, and the selection used to disappear. A range
    // still contains it.
    const wide = evenPlan(BIG, 1300);
    const narrow = evenPlan(BIG, 400);
    expect(wide.perTick).not.toBe(narrow.perTick);
    for (const i of [0, 1, 137, 445, BIG.length - 1]) {
      const hit = narrow.ticks.filter((t) => t.from <= i && i < t.to);
      expect(hit.length).toBe(1);
    }
  });
});

describe("time mode's denominator is the LATEST stamp, not the last one", () => {
  test("a final out-of-order stamp does not collapse the span", () => {
    // Transcript stamps are wall clock and do go backwards. Reading `t1` off the
    // last step made one such stamp the denominator, which squeezed a half-hour
    // agent into the first few px of the strip — silently, with every tick then
    // merging into two.
    const steps = [
      tool({ ts: at(0) }),
      tool({ ts: at(600_000) }),
      tool({ ts: at(1_200_000) }),
      tool({ ts: at(1_800_000) }),
      // …and then one stamped two seconds after the first.
      tool({ ts: at(2_000) }),
    ];
    const plan = timePlan(steps, 900);
    // Four distinct positions across the strip, not everything at the far right.
    const lefts = plan.ticks.map((t) => t.left!);
    expect(lefts[0]).toBe(0);
    expect(Math.max(...lefts)).toBeGreaterThan(500);
    expect(plan.ticks.length).toBe(4);
  });
});

describe("the caption does not overstate the chart", () => {
  test("'up to k' when the last bucket is short, exactly k when it is not", () => {
    // 10 steps over 3 slots: 4 + 4 + 2, so one tick stands for two.
    const ten = Array.from({ length: 10 }, (_, i) => tool({ ts: at(i * 1000) }));
    const short = evenPlan(ten, 3 * (TICK_MIN_W + TICK_GAP) - TICK_GAP);
    expect(short.perTick).toBe(4);
    expect(short.ticks[short.ticks.length - 1]!.count).toBe(2);
    expect(ribbonLabel(short, 10)).toContain("1 tick = up to 4 steps");

    // 8 steps over the same 3 slots: 3 + 3 + 2 — still short. 9 divides evenly.
    const nine = Array.from({ length: 9 }, (_, i) => tool({ ts: at(i * 1000) }));
    const exact = evenPlan(nine, 3 * (TICK_MIN_W + TICK_GAP) - TICK_GAP);
    expect(exact.perTick).toBe(3);
    expect(exact.ticks.every((t) => t.count === 3)).toBe(true);
    expect(ribbonLabel(exact, 9)).toContain("1 tick = 3 steps");
    expect(ribbonLabel(exact, 9)).not.toContain("up to");
  });

  test("one step is '1 step', not '1 steps'", () => {
    const one = [tool()];
    expect(ribbonLabel(evenPlan(one, W), 1)).toContain("1 step ·");
    expect(ribbonLabel(evenPlan(one, W), 1)).not.toContain("1 steps");
    expect(ribbonLabel(evenPlan([tool(), tool()], W), 2)).toContain("2 steps");
  });
});
