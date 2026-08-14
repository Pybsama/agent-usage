import { expect, test, describe } from "bun:test";
import {
  formatTokens,
  formatUsd,
  usdCentsDrawn,
  formatRelative,
  formatCountdown,
  ymd,
  todayStr,
  weekStartStr,
  monthStartStr,
  niceMax,
  NICE_RUNGS,
  chartScale,
  barHeights,
  prepSessionHours,
  SESSION_HOUR_FILL_CAP,
  timelineSpansDays,
  timelineTimeLabel,
  collapseWs,
  percentile,
  magnitudeTier,
  sessionBarScale,
  SESSION_MAGNITUDE,
  spanMinutes,
  formatDurationMinutes,
  dayBucketLabel,
  hexToHsl,
  modelColor,
  modelLabel,
  modelShortLabel,
  MODEL_VERSION_LADDERS,
  ymd as ymdLocal,
  abbreviateAgentType,
  agentTypeAbbrevs,
  uniformAgentType,
  abbrevLegend,
  effortAvailability,
  rowEffort,
  effortVerdict,
  effortShort,
  formatRowEffort,
  effortTooltipLine,
  showRowEffort,
  showEffortToggle,
  effortHeadClause,
  timelineHeadSummary,
  effortChangesTimeline,
  gutterTail,
  GUTTER_MAX_CHARS,
  foldChapters,
  foldPromptChapters,
  promptChapterTitle,
  summarizeRun,
  runChipText,
  chapterTitle,
  fileOpsLabel,
  formatMillis,
  railFilePath,
  RAIL_PATH_MAX,
  parseMarkdown,
  blockText,
  boundMarkdown,
  MD_PARSE_MAX,
  CHAPTER_TITLE_MAX,
  REPORT_ECHO_PREFIX,
  type EffortExtras,
  type EffortSource,
  type MdBlock,
  type MdSpan,
} from "../src/format";
import type { AgentStep } from "../src/transcripts";
import { leadToolSteps, LEAD_TOOL_RESULT, LEAD_TOOL_SAY } from "./fixtures/agent-lead-tool-steps";

// The colours currently in production, one per family. Every model id in the
// corpus is either the newest version of its family (rank 0 -> one of these,
// verbatim) or an older one (a darker shade of it), so these literals double as
// the regression fence: nothing on screen today may change colour.
const FAMILY_HEX = {
  opus: "#4c9aff",
  sonnet: "#7ee787",
  haiku: "#d2a8ff",
  fable: "#f0a35e",
  mythos: "#ff7b9c",
};

/** Every model id present in the corpus (mirrors PRICING in src/pricing.ts). */
const CORPUS_MODELS = [
  "claude-fable-5",
  "claude-haiku-4-5-20251001",
  "claude-mythos-5",
  "claude-opus-4-5-20251101",
  "claude-opus-4-6",
  "claude-opus-4-7",
  "claude-opus-4-8",
  "claude-opus-5",
  "claude-sonnet-4-20250514",
  "claude-sonnet-4-5-20250929",
  "claude-sonnet-4-6",
  "claude-sonnet-5",
];

/** Legacy pre-4 ids: the version sits BEFORE the family name. */
const LEGACY_MODELS = [
  "claude-3-opus-20240229",
  "claude-3-5-sonnet-20241022",
  "claude-3-7-sonnet-20250219",
];

/** Lightness of a colour `modelColor` returned, hex or `hsl(h s% l%)`. */
function lightnessOf(color: string): number {
  if (color.startsWith("#")) return hexToHsl(color).l;
  const m = color.match(/^hsl\(\s*[\d.]+\s+[\d.]+%\s+([\d.]+)%\s*\)$/);
  if (!m) throw new Error(`unparsable colour: ${color}`);
  return Number(m[1]);
}

/** A canonical model id for a family + two-digit ladder version (48 -> `4-8`). */
function ladderModelId(family: string, version: number): string {
  const major = Math.floor(version / 10);
  const minor = version % 10;
  return `claude-${family}-${minor === 0 ? major : `${major}-${minor}`}`;
}

describe("formatCountdown", () => {
  test("sub-minute and non-positive read 'now'", () => {
    expect(formatCountdown(0)).toBe("now");
    expect(formatCountdown(-100)).toBe("now");
    expect(formatCountdown(30)).toBe("now");
  });
  test("minutes only under an hour", () => {
    expect(formatCountdown(60)).toBe("1m");
    expect(formatCountdown(59 * 60)).toBe("59m");
  });
  test("hours and minutes under a day", () => {
    expect(formatCountdown(3 * 3600 + 12 * 60)).toBe("3h 12m");
    expect(formatCountdown(3600)).toBe("1h 0m");
  });
  test("days and hours past a day", () => {
    expect(formatCountdown(2 * 86400 + 4 * 3600)).toBe("2d 4h");
    expect(formatCountdown(6 * 86400 + 23 * 3600)).toBe("6d 23h");
  });
});

describe("formatTokens", () => {
  test("small values are shown as-is", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(1)).toBe("1");
    expect(formatTokens(999)).toBe("999");
  });
  test("thousands and millions get compact suffixes", () => {
    expect(formatTokens(1000)).toBe("1k");
    expect(formatTokens(1234)).toBe("1.2k");
    expect(formatTokens(12_345)).toBe("12.3k");
    expect(formatTokens(1_200_000)).toBe("1.2M");
    expect(formatTokens(1_000_000_000)).toBe("1B");
  });
  test("three-digit magnitudes drop the decimal", () => {
    expect(formatTokens(123_400)).toBe("123k");
    expect(formatTokens(250_000_000)).toBe("250M");
  });
  test("negatives and non-finite clamp to 0", () => {
    expect(formatTokens(-5)).toBe("0");
    expect(formatTokens(NaN)).toBe("0");
  });
});

describe("formatUsd", () => {
  test("two decimals with thousands separators", () => {
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(1.5)).toBe("$1.50");
    expect(formatUsd(1234.5)).toBe("$1,234.50");
    expect(formatUsd(1234.567)).toBe("$1,234.57");
  });
  test("negatives keep the sign before the dollar", () => {
    expect(formatUsd(-3.2)).toBe("-$3.20");
  });
});

describe("usdCentsDrawn", () => {
  test("is the drawn string's own cents, including where x*100 is not", () => {
    // THE WHOLE POINT: these three literals are where `Math.round(x * 100)`
    // disagrees with what `formatUsd` puts on screen, because one rounds the
    // binary double (0.145 * 100 === 14.499999999999998) and the other rounds
    // the shortest decimal that round-trips. The live panel's fan-out chip sums
    // a column of DRAWN figures, so it needs the drawn one.
    for (const x of [0.145, 1.005, 8.575, 0.015, 2.675, 0, 0.004, 1234.567]) {
      const drawn = Number(formatUsd(x).replace(/[$,]/g, ""));
      expect(usdCentsDrawn(x)).toBe(Math.round(drawn * 100));
    }
    expect(usdCentsDrawn(0.145)).toBe(15); // and Math.round(0.145 * 100) is 14
    expect(usdCentsDrawn(1.005)).toBe(101);
    expect(usdCentsDrawn(8.575)).toBe(858);
    expect(usdCentsDrawn(1234.567)).toBe(123457); // the separator is not a digit
  });
  test("signed, and non-finite is the zero formatUsd draws", () => {
    expect(usdCentsDrawn(-3.2)).toBe(-320);
    expect(usdCentsDrawn(NaN)).toBe(0);
    expect(usdCentsDrawn(Infinity)).toBe(0);
  });
});

describe("formatRelative", () => {
  const now = new Date("2026-07-05T12:00:00.000Z");
  test("buckets by magnitude", () => {
    expect(formatRelative("", now)).toBe("never");
    expect(formatRelative("2026-07-05T11:59:30.000Z", now)).toBe("just now");
    expect(formatRelative("2026-07-05T11:30:00.000Z", now)).toBe("30m ago");
    expect(formatRelative("2026-07-05T09:00:00.000Z", now)).toBe("3h ago");
    expect(formatRelative("2026-07-03T12:00:00.000Z", now)).toBe("2d ago");
    expect(formatRelative("2026-05-05T12:00:00.000Z", now)).toBe("2mo ago");
    expect(formatRelative("2024-07-05T12:00:00.000Z", now)).toBe("2y ago");
  });
  test("unparseable is never", () => {
    expect(formatRelative("not-a-date", now)).toBe("never");
  });
});

describe("local-date boundary helpers", () => {
  test("ymd formats a local date", () => {
    expect(ymd(new Date(2026, 0, 3))).toBe("2026-01-03");
    expect(ymd(new Date(2026, 11, 25))).toBe("2026-12-25");
  });
  test("todayStr echoes ymd of now", () => {
    const now = new Date(2026, 6, 5, 15, 0, 0);
    expect(todayStr(now)).toBe("2026-07-05");
  });
  test("weekStartStr returns the Monday of the week", () => {
    // 2026-07-05 is a Sunday -> Monday is 2026-06-29.
    expect(weekStartStr(new Date(2026, 6, 5, 12))).toBe("2026-06-29");
    // 2026-06-29 is a Monday -> itself.
    expect(weekStartStr(new Date(2026, 5, 29, 12))).toBe("2026-06-29");
    // 2026-07-01 (Wed) -> 2026-06-29.
    expect(weekStartStr(new Date(2026, 6, 1, 12))).toBe("2026-06-29");
  });
  test("monthStartStr returns the first of the month", () => {
    expect(monthStartStr(new Date(2026, 6, 20))).toBe("2026-07-01");
  });
});

describe("niceMax", () => {
  test("rounds up to a rung * 10^k", () => {
    expect(niceMax(0)).toBe(1);
    expect(niceMax(0.8)).toBe(0.8); // 8 is a rung now, so 0.8 rounds to itself
    expect(niceMax(0.81)).toBe(1);
    expect(niceMax(1.4)).toBe(1.5);
    expect(niceMax(2.1)).toBe(2.5);
    expect(niceMax(4)).toBe(4);
    expect(niceMax(7)).toBe(8);
    expect(niceMax(42)).toBe(50);
    expect(niceMax(1250)).toBe(1500);
  });
  test("no rung is more than 4/3 above the one below it", () => {
    // The bound the whole ladder exists for: `chartScale` rounds the tick STEP
    // up to a rung, so the gap between two rungs IS the axis headroom.
    for (let v = 1; v < 10; v += 0.001) {
      const r = niceMax(v);
      expect(r).toBeGreaterThanOrEqual(v);
      expect(r / v).toBeLessThanOrEqual(4 / 3 + 1e-9);
    }
  });
  test("a rung rounds to itself, in every decade", () => {
    // `frac <= r`, not `frac < r`. Get that boundary wrong and every axis whose
    // peak lands exactly on a rung jumps a whole rung of headroom — which the
    // sweep above cannot see, since `v += 0.001` never lands on one.
    for (const r of NICE_RUNGS) {
      for (const k of [-3, -2, -1, 0, 1, 2, 3, 6]) {
        // Scale by dividing, not by multiplying with a negative power: `1.5 *
        // 10 ** -1` is 0.15000000000000002, which is genuinely ABOVE the rung
        // and correctly rounds to 0.2. `1.5 / 10` is the double a real
        // `peak / tickCount` produces.
        const v = k >= 0 ? r * 10 ** k : r / 10 ** -k;
        expect(niceMax(v) / v).toBeCloseTo(1, 9);
      }
    }
  });
  test("every rung's ticks stay evenly spaced through formatTokens", () => {
    // Why 1.75 and 3.5 are not rungs: `formatTokens` keeps one decimal, so a
    // 1.75M step draws 1.8M / 3.5M / 5.3M / 7M — gridlines that are evenly
    // spaced in geometry and visibly uneven in text. Nothing else in the suite
    // renders a tick label, so without this the ladder's stated constraint is
    // unpinned (a reviewer's mutation adding 1.75 passed all 2611 tests).
    //
    // `formatTokens` at 1e6 and NOT `formatUsd`: two decimals represent every
    // rung exactly at the dollar scale, so a USD arm here would pass for any
    // ladder whatsoever — including one containing 1.75. Below a cent the same
    // check FAILS for 1.2, 1.5 and 2.5, which is a limit of `formatUsd` rather
    // than of the ladder (see `chartScale`'s note), so there is no scale at
    // which a USD arm would carry weight.
    const parse = (s: string) => {
      const m = /^([\d.]+)([kMB]?)$/.exec(s)!;
      return Number(m[1]) * { "": 1, k: 1e3, M: 1e6, B: 1e9 }[m[2]!]!;
    };
    for (const rung of NICE_RUNGS) {
      const drawn = [1, 2, 3, 4].map((i) => parse(formatTokens(rung * 1e6 * i)));
      const gaps = drawn.slice(1).map((v, i) => v - drawn[i]!);
      for (const g of gaps) expect(g / gaps[0]!).toBeCloseTo(1, 6);
    }
  });
});

describe("chartScale", () => {
  test("produces tickCount+1 evenly spaced ticks up to a nice max", () => {
    const { max, ticks } = chartScale([3, 7, 42], 4);
    expect(max).toBe(48);
    expect(ticks).toEqual([0, 12, 24, 36, 48]);
  });
  test("empty data yields a max of 1", () => {
    expect(chartScale([], 2)).toEqual({ max: 1, ticks: [0, 0.5, 1] });
  });
  test("the axis top clears the peak but never wastes a quarter of the plot", () => {
    // The by-model chart's $131 week used to draw a $200 top and leave 34% of
    // the plot empty (measurements per window: the PR body). Sweeping six
    // decades — past the token charts' 1e6-1e9 range, not just the dollar
    // charts' — pins the RULES rather than those four numbers.
    //
    // `step` is checked to be a rung ITSELF, which is what separates rounding
    // the step from rounding the top: top-rounding also clears the peak and
    // also stays under 25% on this ladder, so without this assertion the whole
    // change reverts green (a reviewer proved it).
    const isRung = (v: number) => {
      const frac = v / 10 ** Math.floor(Math.log10(v));
      return NICE_RUNGS.some((r) => Math.abs(frac - r) < 1e-9);
    };
    for (const tickCount of [3, 4]) {
      for (let peak = 1e-3; peak < 1e9; peak *= 1.017) {
        const { max, ticks } = chartScale([peak], tickCount);
        // `1 - 1e-12`: `step * tickCount` can land an ulp under the peak.
        // Demonstrated: `chartScale([0.030000000000000002], 3).max === 0.03`,
        // short by 3.5e-18. Sub-femto-pixel, but exact `>=` would be flaky —
        // this sweep's own steps happen to miss it, a ulp-adjacent scan does not.
        expect(max).toBeGreaterThanOrEqual(peak * (1 - 1e-12));
        expect(1 - peak / max).toBeLessThanOrEqual(0.25 + 1e-9);
        expect(ticks.length).toBe(tickCount + 1);
        expect(ticks[0]).toBe(0);
        expect(ticks[tickCount]).toBe(max);
        const step = ticks[1]!;
        expect(isRung(step)).toBe(true);
        for (let i = 1; i <= tickCount; i++) {
          expect((ticks[i]! - ticks[i - 1]!) / step).toBeCloseTo(1, 6);
        }
      }
    }
  });
  test("labels are distinct wherever the formatter can tell ticks apart", () => {
    // The bound, and the known hole below it. A step under half a cent labels
    // two gridlines `$0.00`, which this change makes slightly more reachable
    // (4706 -> 5488 of 18379 real sessions) and does NOT cause: `formatUsd`'s
    // two decimals do. Flooring the step at a cent was tried and reverted — it
    // draws a $0.003 session's tallest bar at 7.5% of the plot. Recorded here so
    // the next reader knows the hole is known, measured and deliberate.
    expect(chartScale([0.0262], 4).ticks.map(formatUsd)).toEqual([
      "$0.00",
      "$0.01",
      "$0.02",
      "$0.02",
      "$0.03",
    ]);
    for (let peak = 0.05; peak < 1e4; peak *= 1.013) {
      expect(new Set(chartScale([peak], 4).ticks.map(formatUsd)).size).toBe(5);
    }
    for (let peak = 1e3; peak < 1e10; peak *= 1.013) {
      expect(new Set(chartScale([peak], 4).ticks.map(formatTokens)).size).toBe(5);
    }
  });
});

describe("barHeights", () => {
  test("scales values into the plot height", () => {
    expect(barHeights([0, 50, 100], 100, 200)).toEqual([0, 100, 200]);
  });
  test("clamps out-of-range values and guards max<=0", () => {
    expect(barHeights([-10, 150], 100, 200)).toEqual([0, 200]);
    expect(barHeights([5, 10], 0, 200)).toEqual([0, 0]);
  });
});

describe("prepSessionHours", () => {
  // TZ-robust: derive expected labels from the same local Date getters the
  // helper uses, so these hold regardless of the machine's timezone.
  const hm = (iso: string) => {
    const d = new Date(iso);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  };
  const bucket = (iso: string, cost: number) => ({
    hour: iso,
    totalTokens: cost * 1000,
    costUSD: cost,
    messages: 1,
  });

  test("empty input yields no buckets", () => {
    expect(prepSessionHours([])).toEqual([]);
  });

  test("zero-fills the gap between active hours (single local day)", () => {
    // Two active hours 5 apart within one local day. Pick 10:00Z/15:00Z which
    // stay on the same local day for any whole-hour offset near UTC; but assert
    // TZ-robustly by comparing local-day count rather than hardcoding.
    const a = "2026-07-03T10:00:00Z";
    const b = "2026-07-03T15:00:00Z";
    const out = prepSessionHours([bucket(a, 1), bucket(b, 2)]);
    // 10..15 inclusive = 6 buckets, gap zero-filled.
    expect(out.length).toBe(6);
    expect(out[0]!.costUSD).toBe(1);
    expect(out[5]!.costUSD).toBe(2);
    // The 4 interior buckets are zero-filled.
    for (let i = 1; i <= 4; i++) {
      expect(out[i]!.costUSD).toBe(0);
      expect(out[i]!.messages).toBe(0);
    }
  });

  test("labels use local time; single day omits the date", () => {
    const a = "2026-07-03T10:00:00Z";
    const b = "2026-07-03T12:00:00Z";
    const out = prepSessionHours([bucket(a, 1), bucket(b, 2)]);
    const sameLocalDay = ymdLocal(new Date(a)) === ymdLocal(new Date(b));
    if (sameLocalDay) {
      expect(out[0]!.label).toBe(hm(a));
      // No date prefix on single-day labels.
      expect(out[0]!.label).not.toContain("-");
    }
    // Tooltip is always the full local timestamp.
    expect(out[0]!.tooltip).toBe(`${ymdLocal(new Date(a))} ${hm(a)}`);
  });

  test("multi-day sessions carry the local date into the label", () => {
    const a = "2026-07-03T10:00:00Z";
    const b = "2026-07-04T10:00:00Z";
    const out = prepSessionHours([bucket(a, 1), bucket(b, 2)]);
    // 25 hourly buckets across two days.
    expect(out.length).toBe(25);
    const expectedFirst = `${ymdLocal(new Date(a)).slice(5)} ${hm(a)}`;
    expect(out[0]!.label).toBe(expectedFirst);
  });

  test("beyond the fill cap, renders sparse buckets instead of filling", () => {
    // Two buckets ~20 days apart — span exceeds SESSION_HOUR_FILL_CAP (336h).
    const a = "2026-07-01T00:00:00Z";
    const b = "2026-07-21T00:00:00Z";
    const span = (new Date(b).getTime() - new Date(a).getTime()) / 3_600_000 + 1;
    expect(span).toBeGreaterThan(SESSION_HOUR_FILL_CAP);
    const out = prepSessionHours([bucket(a, 1), bucket(b, 2)]);
    expect(out.length).toBe(2);
    expect(out[0]!.costUSD).toBe(1);
    expect(out[1]!.costUSD).toBe(2);
  });

  test("sorts and dedups out-of-order buckets by instant", () => {
    const out = prepSessionHours([
      bucket("2026-07-03T12:00:00Z", 2),
      bucket("2026-07-03T10:00:00Z", 1),
    ]);
    // 10,11,12 = 3 buckets, ascending.
    expect(out.length).toBe(3);
    expect(out[0]!.costUSD).toBe(1);
    expect(out[2]!.costUSD).toBe(2);
  });
});

describe("timelineSpansDays", () => {
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;

  test("a short single-day span needs no date", () => {
    const t0 = new Date("2026-07-03T10:00:00Z").getTime();
    const t1 = new Date("2026-07-03T12:00:00Z").getTime();
    // Only meaningful when both endpoints land on the same local day.
    if (ymdLocal(new Date(t0)) === ymdLocal(new Date(t1))) {
      expect(timelineSpansDays(t0, t1, 15 * 60_000)).toBe(false);
    }
  });

  test("endpoints on different local days need the date", () => {
    const t0 = new Date("2026-07-03T10:00:00Z").getTime();
    const t1 = new Date("2026-07-04T10:00:00Z").getTime();
    expect(timelineSpansDays(t0, t1, HOUR)).toBe(true);
  });

  test("a day-or-more tick step forces the date even within one local day", () => {
    const t0 = new Date("2026-07-03T00:00:00Z").getTime();
    // Same instant for both endpoints — only the step drives the decision.
    expect(timelineSpansDays(t0, t0, DAY)).toBe(true);
  });
});

describe("timelineTimeLabel", () => {
  const hm = (d: Date) =>
    `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

  test("bare HH:MM when dates are not needed", () => {
    const d = new Date("2026-07-03T10:30:00Z");
    expect(timelineTimeLabel(d, false)).toBe(hm(d));
    expect(timelineTimeLabel(d, false)).not.toContain("-");
  });

  test("MM-DD HH:MM when dates are needed", () => {
    const d = new Date("2026-07-03T10:30:00Z");
    expect(timelineTimeLabel(d, true)).toBe(`${ymdLocal(d).slice(5)} ${hm(d)}`);
  });
});

describe("collapseWs", () => {
  test("newlines and runs of whitespace become single spaces", () => {
    expect(collapseWs("fix the\n\nbug   now")).toBe("fix the bug now");
    expect(collapseWs("a\tb\r\nc")).toBe("a b c");
  });

  test("leading and trailing whitespace is trimmed", () => {
    expect(collapseWs("\n  hello  \n")).toBe("hello");
  });

  test("whitespace-only collapses to the empty string", () => {
    expect(collapseWs("")).toBe("");
    expect(collapseWs("   \n\t ")).toBe("");
  });

  test("already-collapsed text is unchanged", () => {
    expect(collapseWs("/commit and push")).toBe("/commit and push");
  });

  test("non-whitespace content is preserved verbatim", () => {
    // Prompt prose: punctuation, emoji and markup must survive untouched.
    expect(collapseWs("  <cmd>  🎉  a—b  ")).toBe("<cmd> 🎉 a—b");
  });
});

describe("percentile", () => {
  test("nearest-rank quantile of a sorted sample", () => {
    const v = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(v, 0.95)).toBe(9);
    expect(percentile(v, 0.5)).toBe(5);
    // The endpoints are the actual min and max.
    expect(percentile(v, 0)).toBe(1);
    expect(percentile(v, 1)).toBe(10);
  });

  test("input order does not matter", () => {
    expect(percentile([10, 1, 5, 3, 2], 0.5)).toBe(percentile([1, 2, 3, 5, 10], 0.5));
  });

  test("numeric sort, not lexicographic", () => {
    // The bug a bare .sort() would introduce: "100" sorts before "9".
    expect(percentile([9, 100, 20], 1)).toBe(100);
  });

  test("p95 ignores a lone outlier — the whole point of not using max", () => {
    // 19 one-hour sessions and one 213-hour resumed monster, in minutes. The
    // prototype's floor(n*p) rank would return the monster here (a 20-item list
    // puts index 19 at the end), leaving every other bar a 2px stub.
    const minutes = [...Array.from({ length: 19 }, () => 60), 213 * 60];
    expect(percentile(minutes, 0.95)).toBe(60);
    // So a 23h runner-up pins its bar at full instead of drawing a stub.
    expect((23 * 60) / percentile(minutes, 0.95)).toBeGreaterThan(1);
  });

  test("a long list keeps a few big sessions above the scale, not one", () => {
    // 100 sessions: 95 cheap, 5 expensive. p95 must sit at the top of the cheap
    // mass so all five expensive ones pin, rather than only the single biggest.
    const cost = [...Array.from({ length: 95 }, () => 1), 40, 50, 60, 70, 900];
    expect(percentile(cost, 0.95)).toBe(1);
  });

  test("non-finite values are dropped", () => {
    expect(percentile([NaN, 5, Infinity, 5], 0.5)).toBe(5);
  });

  test("never returns zero — the result is a divisor", () => {
    expect(percentile([], 0.95)).toBe(1);
    expect(percentile([0, 0, 0], 0.95)).toBeGreaterThan(0);
    expect(percentile([NaN], 0.95)).toBe(1);
  });

  test("p outside 0..1 is clamped rather than reading off the end", () => {
    expect(percentile([1, 2, 3], 5)).toBe(3);
    expect(percentile([1, 2, 3], -1)).toBe(1);
  });
});

describe("magnitudeTier", () => {
  test("both thresholds are inclusive", () => {
    // costUSD is { mid: 10, high: 50 }.
    expect(magnitudeTier(50, "costUSD")).toBe(2);
    expect(magnitudeTier(10, "costUSD")).toBe(1);
    expect(magnitudeTier(49.99, "costUSD")).toBe(1);
    expect(magnitudeTier(9.99, "costUSD")).toBe(0);
    expect(magnitudeTier(0, "costUSD")).toBe(0);
  });

  test("absolute: the tier does not depend on the rest of the list", () => {
    // A 900-message session stays emphasised next to a 5000-message one.
    expect(magnitudeTier(900, "messages")).toBe(2);
    expect(magnitudeTier(5000, "messages")).toBe(2);
  });

  test("each measure reads its OWN row of the table", () => {
    // The reason the measure is a key rather than a mid/high pair: 150 is the
    // mid for messages and well under the mid for minutes, so a call site that
    // paired the wrong two would emphasise the wrong rows and typecheck fine.
    expect(magnitudeTier(150, "messages")).toBe(1); // exactly the messages mid
    expect(magnitudeTier(150, "minutes")).toBe(1); // 2.5 h — past mid, under 4 h
    expect(magnitudeTier(150, "costUSD")).toBe(2); // $150 is well past $50
  });

  test("the shipped thresholds: emphasis at $50 / 4h / 500 msg", () => {
    // The table is the spec, so it is asserted exactly. The mids are hand-picked
    // round numbers, NOT a fixed ratio of `high` — see the SESSION_MAGNITUDE doc
    // comment, which used to claim "a third" for two rows that are not.
    expect(SESSION_MAGNITUDE).toEqual({
      costUSD: { mid: 10, high: 50 },
      minutes: { mid: 90, high: 240 },
      messages: { mid: 150, high: 500 },
    });
    expect(SESSION_MAGNITUDE.minutes.high).toBe(4 * 60);
    for (const k of ["costUSD", "minutes", "messages"] as const) {
      const { mid, high } = SESSION_MAGNITUDE[k];
      expect(mid).toBeGreaterThan(0);
      expect(mid).toBeLessThan(high);
    }
  });

  test("non-finite values are muted, not emphasised", () => {
    expect(magnitudeTier(NaN, "costUSD")).toBe(0);
  });
});

describe("sessionBarScale", () => {
  test("a healthy spread still scales to p95, outliers pinned", () => {
    // 19 sessions spread 5–95 minutes, plus one 213-hour resumed monster.
    const minutes = [...Array.from({ length: 19 }, (_, i) => (i + 1) * 5), 213 * 60];
    expect(sessionBarScale(minutes)).toBe(percentile(minutes, 0.95));
    expect(sessionBarScale(minutes)).toBe(95);
    // The 23h runner-up pins at full rather than drawing a stub — the whole
    // reason the scale is p95 and not the max.
    expect((23 * 60) / sessionBarScale(minutes)).toBeGreaterThan(1);
  });

  test("a spread of exactly two values is not degenerate", () => {
    // p95 sits on the upper value, above the min, so it stands.
    expect(sessionBarScale([...Array.from({ length: 10 }, () => 1), 5, 5, 5, 5, 5])).toBe(5);
  });

  test("19 identical values under one outlier ARE degenerate, deliberately", () => {
    // The `percentile` suite uses this same sample to show p95 ignoring an
    // outlier, and in isolation it does. As a BAR SCALE it is still useless:
    // p95 = 60 = the min, so all 19 rows AND the 213-hour monster pin at 100%
    // and the column draws twenty identical full bars. Scaling by the max at
    // least separates the monster from the rest.
    const minutes = [...Array.from({ length: 19 }, () => 60), 213 * 60];
    expect(percentile(minutes, 0.95)).toBe(60);
    expect(sessionBarScale(minutes)).toBe(213 * 60);
  });

  test("all-equal: p95 has collapsed onto the min, so the max scales", () => {
    // Every bar is full either way, but via the max the divisor is a real
    // number from the list rather than a coincidence of the quantile.
    const v = Array.from({ length: 200 }, () => 7);
    expect(sessionBarScale(v)).toBe(7);
  });

  test("95% identical plus a tail: the tail is what the bars must show", () => {
    // The measured `capra` shape — 195 one-message rows and five real sessions.
    // p95 lands at 1, which would paint all 200 bars full and say nothing.
    const messages = [...Array.from({ length: 195 }, () => 1), 40, 90, 300, 800, 2000];
    expect(percentile(messages, 0.95)).toBe(1);
    expect(sessionBarScale(messages)).toBe(2000);
    // The bulk now draws near-empty and the tail is legible.
    expect((1 / sessionBarScale(messages)) * 100).toBeLessThan(1);
    expect((800 / sessionBarScale(messages)) * 100).toBeGreaterThan(30);
  });

  test("an all-zero or empty sample never yields a zero divisor", () => {
    expect(sessionBarScale([])).toBe(1);
    expect(sessionBarScale([0, 0, 0])).toBeGreaterThan(0);
    // 0 / scale is 0, so those rows get the empty track they describe.
    expect(0 / sessionBarScale([0, 0, 0])).toBe(0);
  });

  test("non-finite values are dropped, like percentile", () => {
    expect(sessionBarScale([NaN, 1, 1, 1, Infinity, 8])).toBe(8);
  });
});

describe("spanMinutes", () => {
  test("minutes between two instants", () => {
    expect(spanMinutes("2026-07-03T10:00:00Z", "2026-07-03T14:33:00Z")).toBeCloseTo(273);
  });

  test("inverted or unparseable pairs are 0, never NaN", () => {
    expect(spanMinutes("2026-07-03T14:00:00Z", "2026-07-03T10:00:00Z")).toBe(0);
    expect(spanMinutes("nonsense", "2026-07-03T10:00:00Z")).toBe(0);
    expect(spanMinutes("2026-07-03T10:00:00Z", "")).toBe(0);
  });
});

describe("formatDurationMinutes", () => {
  test("minutes under an hour, hours above", () => {
    expect(formatDurationMinutes(45)).toBe("45 min");
    expect(formatDurationMinutes(59.4)).toBe("59 min");
    expect(formatDurationMinutes(60)).toBe("1 h");
    expect(formatDurationMinutes(203)).toBe("3.4 h");
    expect(formatDurationMinutes(213 * 60)).toBe("213 h");
  });

  test("zero and non-finite read as 0 min", () => {
    expect(formatDurationMinutes(0)).toBe("0 min");
    expect(formatDurationMinutes(-5)).toBe("0 min");
    expect(formatDurationMinutes(NaN)).toBe("0 min");
  });
});

describe("dayBucketLabel", () => {
  const now = new Date(2026, 6, 30, 12, 0, 0); // local noon, Thu 30 Jul 2026

  test("today and yesterday are named", () => {
    expect(dayBucketLabel(new Date(2026, 6, 30, 1, 0, 0).toISOString(), now)).toBe("Today");
    expect(dayBucketLabel(new Date(2026, 6, 29, 23, 30, 0).toISOString(), now)).toBe("Yesterday");
  });

  test("older days get a short local date", () => {
    const label = dayBucketLabel(new Date(2026, 6, 27, 9, 0, 0).toISOString(), now);
    expect(label).not.toBe("Today");
    expect(label).not.toBe("Yesterday");
    expect(label.length).toBeGreaterThan(3);
  });

  test("buckets are LOCAL days, so 'yesterday' survives a month boundary", () => {
    const firstOfMonth = new Date(2026, 7, 1, 9, 0, 0);
    expect(
      dayBucketLabel(new Date(2026, 6, 31, 22, 0, 0).toISOString(), firstOfMonth),
    ).toBe("Yesterday");
  });

  test("an unparseable timestamp does not crash the grouping", () => {
    expect(dayBucketLabel("", now)).toBe("Unknown date");
  });
});

describe("modelColor", () => {
  test("the newest version of each family returns its existing hex verbatim", () => {
    // Rank 0 must NOT be recomputed from HSL — the round trip is lossy, so
    // every one of these would shift by a hair.
    expect(modelColor("claude-opus-5")).toBe(FAMILY_HEX.opus);
    expect(modelColor("claude-sonnet-5")).toBe(FAMILY_HEX.sonnet);
    expect(modelColor("claude-haiku-4-5-20251001")).toBe(FAMILY_HEX.haiku);
    expect(modelColor("claude-haiku-4-5")).toBe(FAMILY_HEX.haiku);
    expect(modelColor("claude-fable-5")).toBe(FAMILY_HEX.fable);
    expect(modelColor("claude-mythos-5")).toBe(FAMILY_HEX.mythos);
  });

  test("a bracketed context variant colours as the plain id", () => {
    expect(modelColor("claude-opus-5[1m]")).toBe(modelColor("claude-opus-5"));
    expect(modelColor("claude-sonnet-4-6[1m]")).toBe(modelColor("claude-sonnet-4-6"));
  });

  test("a date suffix colours as the plain id", () => {
    // The date must not read as a version: unstripped, "4-20250514" would give
    // 42 rather than 40.
    expect(modelColor("claude-sonnet-4-20250514")).toBe(modelColor("claude-sonnet-4"));
    expect(modelColor("claude-opus-4-5-20251101")).toBe(modelColor("claude-opus-4-5"));
    expect(modelColor("claude-haiku-4-5-20251001")).toBe(modelColor("claude-haiku-4-5"));
  });

  test("an id with no version digits reads as the current generation", () => {
    expect(modelColor("claude-opus")).toBe(FAMILY_HEX.opus);
    expect(modelColor("claude-sonnet")).toBe(FAMILY_HEX.sonnet);
  });

  test("the current generation is the ladder HEAD, not a hardcoded 5", () => {
    // haiku's newest shipped version is 4-5, so its ladder head is 45. A bare
    // or `-latest` haiku id must read as THAT, not wash out for lack of a
    // haiku-5 — the whole point of "no digits means current generation".
    expect(modelColor("claude-haiku")).toBe(modelColor("claude-haiku-4-5-20251001"));
    expect(modelColor("claude-haiku-latest")).toBe(modelColor("claude-haiku-4-5-20251001"));
    expect(modelColor("claude-haiku")).toBe(FAMILY_HEX.haiku);
  });

  test("legacy pre-4 ids are not mistaken for the current generation", () => {
    // `claude-3-opus-20240229` has digits only BEFORE the family name; the date
    // after it is stripped. Read as "no version" it would twin claude-opus-5.
    for (const id of LEGACY_MODELS) {
      const family = id.includes("opus") ? "opus" : "sonnet";
      expect(modelColor(id)).not.toBe(FAMILY_HEX[family]);
      // Still recognisably in the family: the washout shade of its hue. All
      // un-laddered versions of a family share it, so these three are NOT
      // distinct from each other — that is the designed fallback.
      expect(modelColor(id)).toBe(modelColor(`claude-${family}-9`));
    }
    expect(modelColor("claude-3-opus-20240229")).not.toBe(
      modelColor("claude-3-5-sonnet-20241022"),
    );
  });

  test("every corpus model gets a distinct colour", () => {
    const colors = CORPUS_MODELS.map(modelColor);
    expect(new Set(colors).size).toBe(CORPUS_MODELS.length);
  });

  test("two versions of one family differ by at least 6 lightness points", () => {
    const byFamily = new Map<string, number[]>();
    for (const id of CORPUS_MODELS) {
      const family = Object.keys(FAMILY_HEX).find((f) => id.includes(f))!;
      const ls = byFamily.get(family) ?? [];
      ls.push(lightnessOf(modelColor(id)));
      byFamily.set(family, ls);
    }
    for (const ls of byFamily.values()) {
      for (let i = 0; i < ls.length; i++) {
        for (let j = i + 1; j < ls.length; j++) {
          expect(Math.abs(ls[i]! - ls[j]!)).toBeGreaterThanOrEqual(6);
        }
      }
    }
    // Sanity: the multi-version families really are exercised above.
    expect(byFamily.get("opus")!.length).toBe(5);
    expect(byFamily.get("sonnet")!.length).toBe(4);
  });

  test("older versions step darker than the family's newest", () => {
    const opus = [
      "claude-opus-5",
      "claude-opus-4-8",
      "claude-opus-4-7",
      "claude-opus-4-6",
      "claude-opus-4-5",
    ].map((id) => lightnessOf(modelColor(id)));
    for (let i = 1; i < opus.length; i++) expect(opus[i]!).toBeLessThan(opus[i - 1]!);
  });

  test("every ladder is newest-first and darkens monotonically with rank", () => {
    // Derived from the table itself, so it also covers families added later.
    // The version numbers must descend AND the lightness must descend with
    // rank: appending a new version at the TAIL instead of the head would keep
    // the lightness ramp intact (it is computed from the index) while painting
    // the newest model the family's darkest shade, which only the version-order
    // half of this test catches.
    for (const [family, ladder] of Object.entries(MODEL_VERSION_LADDERS)) {
      expect(ladder.length).toBeGreaterThan(0);
      const lightnesses = ladder.map((v) => lightnessOf(modelColor(ladderModelId(family, v))));
      for (let i = 1; i < ladder.length; i++) {
        expect(ladder[i]!).toBeLessThan(ladder[i - 1]!);
        expect(lightnesses[i]!).toBeLessThan(lightnesses[i - 1]!);
      }
      // The head is the family's live hex, verbatim.
      expect(modelColor(ladderModelId(family, ladder[0]!))).toBe(
        FAMILY_HEX[family as keyof typeof FAMILY_HEX],
      );
    }
  });

  test("a version missing from the ladder is washed out, not ranked", () => {
    // A model that ships after MODEL_VERSION_LADDERS was written must not
    // borrow a ranked shade in EITHER direction: ranked below the tail it would
    // twin opus-4-5, ranked at 0 it would twin opus-5.
    const ladderShades = new Set(
      [
        "claude-opus-5",
        "claude-opus-4-8",
        "claude-opus-4-7",
        "claude-opus-4-6",
        "claude-opus-4-5",
      ].map(modelColor),
    );
    for (const unknown of ["claude-opus-4-9", "claude-opus-6", "claude-opus-5-1"]) {
      expect(ladderShades.has(modelColor(unknown))).toBe(false);
      // Still recognisably an opus: same hue, reduced saturation.
      expect(modelColor(unknown)).toBe("hsl(214 45% 55%)");
    }
  });

  test("an unknown family hashes to a stable colour", () => {
    const first = modelColor("gpt-4o");
    expect(modelColor("gpt-4o")).toBe(first);
    expect(first).toMatch(/^hsl\(\d+ 55% 60%\)$/);
    expect(modelColor("some-other-model")).not.toBe(first);
  });
});

describe("hexToHsl", () => {
  test("only #rrggbb is accepted; other input throws instead of lying", () => {
    // #fff would parse as 0x000fff (a blue) and "nope" as NaN (black) — both
    // plausible-looking wrong colours, which is worse than a throw.
    expect(hexToHsl("#4c9aff").h).toBeCloseTo(214, 0);
    expect(hexToHsl("#FFFFFF")).toEqual({ h: 0, s: 0, l: 100 });
    expect(() => hexToHsl("#fff")).toThrow(/#rrggbb/);
    expect(() => hexToHsl("4c9aff")).toThrow(/#rrggbb/);
    expect(() => hexToHsl("nope")).toThrow(/#rrggbb/);
    expect(() => hexToHsl("")).toThrow(/#rrggbb/);
    expect(() => hexToHsl("hsl(214 45% 55%)")).toThrow(/#rrggbb/);
  });
});

describe("modelLabel", () => {
  test("the claude- prefix is dropped, the rest kept verbatim", () => {
    expect(modelLabel("claude-opus-5")).toBe("opus-5");
    expect(modelLabel("claude-haiku-4-5-20251001")).toBe("haiku-4-5-20251001");
    expect(modelLabel("claude-opus-5[1m]")).toBe("opus-5[1m]");
    expect(modelLabel("gpt-4o")).toBe("gpt-4o");
  });
});

describe("modelShortLabel", () => {
  test("the release date goes, the context-variant bracket stays", () => {
    // The date never separates two rows of one session; the bracket does.
    expect(modelShortLabel("claude-opus-5")).toBe("opus-5");
    expect(modelShortLabel("claude-sonnet-4-5-20250929")).toBe("sonnet-4-5");
    expect(modelShortLabel("claude-sonnet-4-20250514")).toBe("sonnet-4");
    expect(modelShortLabel("claude-opus-5[1m]")).toBe("opus-5[1m]");
    // A version that merely LOOKS date-ish (wrong digit count) is not a date.
    expect(modelShortLabel("claude-opus-4-1234567")).toBe("opus-4-1234567");
  });
});

// --- Session-timeline gutter (drill-down v2 PR 4) ----------------------------

describe("abbreviateAgentType", () => {
  test("a multi-word name is its words' initials", () => {
    expect(abbreviateAgentType("general-purpose")).toBe("gp");
    expect(abbreviateAgentType("claude-code-guide")).toBe("ccg");
    expect(abbreviateAgentType("kotlin-test-refactorer")).toBe("ktr");
    // `:` and `_` and spaces separate words too — all three are real spellings.
    expect(abbreviateAgentType("understand-anything:article-analyzer")).toBe("uaaa");
    expect(abbreviateAgentType("news_content_processor")).toBe("ncp");
  });

  test("a single word is its first three letters, lowercased", () => {
    expect(abbreviateAgentType("Explore")).toBe("exp");
    expect(abbreviateAgentType("Plan")).toBe("pla");
    expect(abbreviateAgentType("Bash")).toBe("bas");
    // Shorter than three characters keeps what there is.
    expect(abbreviateAgentType("ab")).toBe("ab");
  });

  test("a skill keeps its slash: each side is abbreviated on its own", () => {
    expect(abbreviateAgentType("plugin/reviewer")).toBe("plu/rev");
    expect(abbreviateAgentType("code-review/empirical-finder")).toBe("cr/ef");
    expect(abbreviateAgentType("a/b/c")).toBe("a/b/c");
  });

  test("a name with nothing to initial still gets a label, never a blank", () => {
    // A blank gutter label is indistinguishable from a missing row.
    expect(abbreviateAgentType("---")).toBe("---");
    expect(abbreviateAgentType("/")).toBe("/");
    expect(abbreviateAgentType("  Explore  ")).toBe("exp");
    // Only a genuinely empty name is empty — the caller substitutes for it.
    expect(abbreviateAgentType("")).toBe("");
    expect(abbreviateAgentType("   ")).toBe("");
  });

  test("a name with no natural end is capped, so the gutter has one", () => {
    // Uncapped, a twelve-word type initials to twelve characters and measured
    // 198px in a 190px gutter — a label painting over the plot beside it.
    expect(abbreviateAgentType("a-b-c-d-e-f-g-h-i-j-k-l")).toBe("abcdefgh");
    // The fallback for a name with nothing to initial is capped by the same
    // rule, for the same reason.
    expect(abbreviateAgentType("-".repeat(40))).toBe("--------");
    // …and every real spelling is comfortably inside it.
    expect(abbreviateAgentType("understand-anything:article-analyzer")).toBe("uaaa");
    expect(abbreviateAgentType("code-review/empirical-finder")).toBe("cr/ef");
  });
});

describe("gutterTail", () => {
  test("the ordinary line: model, then effort, behind one separator each", () => {
    expect(gutterTail({ ink: "gp", model: "opus-5", effort: "med" })).toBe(" · opus-5 · med");
    expect(gutterTail({ ink: "gp", model: "opus-5" })).toBe(" · opus-5");
  });

  test("an empty segment leaves no dangling separator", () => {
    // A row with no model used to render `gp · `, which reads as a label that
    // failed to load rather than one that has nothing more to say.
    expect(gutterTail({ ink: "gp", model: "" })).toBe("");
    expect(gutterTail({ ink: "gp", model: "   " })).toBe("");
    expect(gutterTail({ ink: "gp", model: "", effort: "—" })).toBe(" · —");
    expect(gutterTail({ ink: "gp", model: "opus-5", effort: "" })).toBe(" · opus-5");
  });

  test("the whole line fits the gutter, ink included", () => {
    // The line that overflowed at the old 168px gutter, now inside the cap.
    const main = gutterTail({ ink: "main loop", model: "sonnet-4-5", effort: "med·high" });
    expect(main).toBe(" · sonnet-4-5 · med·high");
    expect("main loop".length + main.length).toBeLessThanOrEqual(GUTTER_MAX_CHARS);
    // …and a line that cannot fit is cut to the cap, never past it.
    const long = gutterTail({
      ink: "abcdefgh",
      model: "some-enormous-model-name",
      effort: "med·high…",
    });
    expect("abcdefgh".length + long.length).toBeLessThanOrEqual(GUTTER_MAX_CHARS);
  });

  test("the MODEL gives up the characters, never the effort", () => {
    // `—` says a read failed and `med·high` is what the column exists for;
    // neither survives being cut, so the model is what shrinks.
    const t = gutterTail({
      ink: "main loop",
      model: "sonnet-4-5[1m]",
      effort: "med·high…",
      maxChars: 30,
    });
    expect(t.endsWith(" · med·high…")).toBe(true);
    expect(t).toContain("…");
    expect("main loop".length + t.length).toBeLessThanOrEqual(30);
    // With no room left at all the model drops out rather than printing "…".
    const squeezed = gutterTail({ ink: "gp", model: "opus-5", effort: "—", maxChars: 8 });
    expect(squeezed).toBe(" · —");
  });

  test("an unheard-of model is capped on its own, however much room there is", () => {
    // 14 is `sonnet-4-5[1m]`, the longest real one; the gutter is the row's
    // identity first and a model nobody has seen may not crowd it out.
    expect(gutterTail({ ink: "gp", model: "x".repeat(40) })).toBe(" · " + "x".repeat(13) + "…");
  });
});

describe("agentTypeAbbrevs", () => {
  test("collisions get a numeric suffix, first appearance keeping the clean form", () => {
    const map = agentTypeAbbrevs(["general-purpose", "git-push", "grand-plan"]);
    expect(map["general-purpose"]).toBe("gp");
    expect(map["git-push"]).toBe("gp2");
    expect(map["grand-plan"]).toBe("gp3");
    // Deterministic: the same list yields the same map.
    expect(agentTypeAbbrevs(["general-purpose", "git-push", "grand-plan"])).toEqual(map);
    // …and the order is the input's, so swapping it swaps who is clean.
    const swapped = agentTypeAbbrevs(["git-push", "general-purpose"]);
    expect(swapped["git-push"]).toBe("gp");
    expect(swapped["general-purpose"]).toBe("gp2");
  });

  test("a repeated type is one entry; a blank type gets none", () => {
    const map = agentTypeAbbrevs(["Explore", "Explore", "Explore"]);
    expect(map).toEqual({ Explore: "exp" });
    expect(agentTypeAbbrevs(["", "  "])).toEqual({});
  });

  test("a type spelled `constructor` lands as an own key", () => {
    const map = agentTypeAbbrevs(["constructor", "code-reviewer"]);
    expect(Object.hasOwn(map, "constructor")).toBe(true);
    expect(map["constructor"]).toBe("con");
  });

  test("the map's size is the mix verdict the head and legend read", () => {
    const one = agentTypeAbbrevs(["general-purpose", "general-purpose"]);
    expect(uniformAgentType(one)).toBe("general-purpose");
    expect(abbrevLegend(one)).toEqual([]); // the head says it once instead
    const many = agentTypeAbbrevs(["general-purpose", "Explore"]);
    expect(uniformAgentType(many)).toBe(null);
    expect(abbrevLegend(many)).toEqual([
      { abbrev: "gp", type: "general-purpose" },
      { abbrev: "exp", type: "Explore" },
    ]);
    // No agents at all is not "one type".
    expect(uniformAgentType(agentTypeAbbrevs([]))).toBe(null);
  });
});

// The payload shape the honesty rules are decided from. Helpers rather than
// literals so each test can state ONLY the fact it is about.
const loaded = (x: Partial<EffortExtras>): EffortSource => ({
  state: "loaded",
  extras: { available: true, main: {}, agents: {}, ...x },
});
/** The acceptance session: 29 general-purpose agents, all at medium, plus main. */
const uniformSession = (): EffortSource => {
  const agents: Record<string, Record<string, number>> = {};
  for (let i = 0; i < 29; i++) agents["a" + i] = { medium: 40 + i };
  return loaded({ main: { medium: 271 }, agents });
};
const uniformRowIds = (): (string | null)[] => [
  null,
  ...Array.from({ length: 29 }, (_, i) => "a" + i),
];

describe("effortAvailability", () => {
  test("the two states where the read succeeded", () => {
    expect(effortAvailability(loaded({ main: { medium: 3 } }))).toBe("ok");
    // Read fine, nothing named an effort — a real answer, not a failure.
    expect(effortAvailability(loaded({ main: {} }))).toBe("ok");
  });

  test("the three ways it fails, and the one state that is not a failure", () => {
    // 1. an incomplete MAIN read — the route omits `main` and says why.
    expect(
      effortAvailability(loaded({ main: undefined, effortUnavailable: "incomplete-transcript-read" })),
    ).toBe("partial");
    // …and the omission alone is enough, without the flag.
    expect(effortAvailability(loaded({ main: undefined }))).toBe("partial");
    // 2. no transcript at all.
    expect(effortAvailability(loaded({ available: false, main: undefined }))).toBe("none");
    // 3. the fetch itself rejected — no payload to read anything off.
    expect(effortAvailability({ state: "failed" })).toBe("none");
    // …and NOT a failure: the request is still in flight.
    expect(effortAvailability({ state: "pending" })).toBe("pending");
  });
});

describe("rowEffort", () => {
  test("levels come back most-used first, ties alphabetical", () => {
    const src = loaded({ agents: { a1: { low: 2, high: 9, medium: 9 } } });
    expect(rowEffort("a1", src)).toEqual({
      known: true,
      levels: [
        { level: "high", count: 9 },
        { level: "medium", count: 9 },
        { level: "low", count: 2 },
      ],
    });
  });

  test("a null id reads the main map, and its absence is not-known", () => {
    expect(rowEffort(null, loaded({ main: { high: 4 } })).levels).toEqual([
      { level: "high", count: 4 },
    ]);
    expect(rowEffort(null, loaded({ main: undefined }))).toEqual({ known: false, levels: [] });
  });

  test("an agent ABSENT from the map is unknown, not effort-free", () => {
    // The whole distinction this PR exists for: `{}` is "read fine, no effort",
    // absence is "its own file could not be read".
    const src = loaded({ agents: { present: {} } });
    expect(rowEffort("present", src)).toEqual({ known: true, levels: [] });
    expect(rowEffort("absent", src)).toEqual({ known: false, levels: [] });
    // Inherited properties are not entries.
    expect(rowEffort("constructor", src).known).toBe(false);
  });

  test("nothing is known before the payload lands, or after it failed", () => {
    expect(rowEffort("a1", { state: "pending" })).toEqual({ known: false, levels: [] });
    expect(rowEffort("a1", { state: "failed" })).toEqual({ known: false, levels: [] });
  });
});

describe("effortVerdict", () => {
  test("the acceptance session: 29 agents plus main, all at medium", () => {
    const v = effortVerdict(uniformRowIds(), uniformSession());
    expect(v.availability).toBe("ok");
    expect(v.voters).toBe(30);
    expect(v.mixed).toBe(false);
    expect(v.uniformLevel).toBe("medium");
  });

  test("two rows at different levels is mixed", () => {
    const src = loaded({ main: { medium: 5 }, agents: { a1: { high: 2 } } });
    const v = effortVerdict([null, "a1"], src);
    expect(v.mixed).toBe(true);
    expect(v.uniformLevel).toBe(null);
  });

  test("one row that changed effort mid-run is enough to be mixed", () => {
    const src = loaded({ main: { medium: 9, high: 2 } });
    const v = effortVerdict([null], src);
    expect(v.mixed).toBe(true);
    expect(v.uniformLevel).toBe(null);
    // …and that row prints its levels most-used first.
    expect(formatRowEffort(rowEffort(null, src))).toBe("med·high");
  });

  test("a row that named NO effort does not read as 'all medium'", () => {
    // Otherwise the head would claim medium over a row that ran at none.
    const src = loaded({ main: { medium: 5 }, agents: { a1: {} } });
    const v = effortVerdict([null, "a1"], src);
    expect(v.voters).toBe(2);
    expect(v.mixed).toBe(true);
    expect(v.uniformLevel).toBe(null);
    // Where NOBODY named one, there is no mix and nothing to say.
    const silent = effortVerdict([null, "a1"], loaded({ main: {}, agents: { a1: {} } }));
    expect(silent.mixed).toBe(false);
    expect(silent.anyLevels).toBe(false);
    expect(effortHeadClause(silent)).toBe(null);
  });

  test("an agent absent from the map does not vote", () => {
    // `gone` knows nothing, so it can neither create a mix nor break one.
    const src = loaded({ main: { medium: 5 }, agents: { a1: { medium: 3 } } });
    const v = effortVerdict([null, "a1", "gone"], src);
    expect(v.voters).toBe(2);
    expect(v.mixed).toBe(false);
    expect(v.uniformLevel).toBe("medium");
    // …and it renders as an explicit "unknown", never as silence.
    expect(formatRowEffort(rowEffort("gone", src))).toBe("—");
    expect(effortTooltipLine(rowEffort("gone", src), v.availability)).toMatch(
      /could not be read/,
    );
  });

  test("…but it DOES make the read partial, and the head stop claiming", () => {
    // The other half of "does not vote": a row nobody could read is a row the
    // session-wide claim cannot cover. Left at `ok` the head said "all medium
    // effort" over it AND `auto` hid the `—` that would have shown it.
    const src = loaded({ main: { medium: 10 }, agents: {} });
    const v = effortVerdict([null, "a1"], src);
    expect(v.voters).toBe(1);
    expect(v.unreadRows).toBe(1);
    // The payload's own answer is "ok" — the route reported no failure at all.
    expect(effortAvailability(src)).toBe("ok");
    expect(v.availability).toBe("partial");
    expect(effortHeadClause(v)).toBe("effort unknown — transcript only partly read");
    // …so the `—` is drawn without the reader having to ask for it.
    expect(showRowEffort(v, "auto")).toBe(true);
    expect(formatRowEffort(rowEffort("a1", src))).toBe("—");
  });

  test("every row read is not partial, and voters counts rows not maps", () => {
    // The uniform acceptance session: 30 rows, 30 voters, nothing withheld.
    const v = effortVerdict(uniformRowIds(), uniformSession());
    expect(v.unreadRows).toBe(0);
    expect(v.availability).toBe("ok");
    // A payload carrying MORE agents than the chart draws is not partial either
    // — the count that matters is the rows, not the map.
    const extra = effortVerdict([null], loaded({ main: {}, agents: { a1: {}, a2: {} } }));
    expect(extra.unreadRows).toBe(0);
    expect(extra.availability).toBe("ok");
  });

  test("a total loss stays 'none', a pending read stays 'pending'", () => {
    // Unread rows are everywhere in both, and neither is "partly read": one read
    // nothing, the other has not finished reading.
    expect(effortVerdict([null, "a1"], { state: "failed" }).availability).toBe("none");
    expect(effortVerdict([null, "a1"], loaded({ available: false })).availability).toBe("none");
    expect(effortVerdict([null, "a1"], { state: "pending" }).availability).toBe("pending");
    expect(effortVerdict([null, "a1"], { state: "pending" }).unreadRows).toBe(2);
  });
});

describe("formatRowEffort / effortShort / effortTooltipLine", () => {
  test("medium abbreviates, other levels stay verbatim", () => {
    expect(effortShort("medium")).toBe("med");
    expect(effortShort("high")).toBe("high");
    expect(effortShort("low")).toBe("low");
    expect(effortShort("xhigh")).toBe("xhigh");
  });

  test("the gutter caps at two levels; the tooltip lists them all", () => {
    const src = loaded({ agents: { a1: { medium: 9, high: 4, low: 1 } } });
    const e = rowEffort("a1", src);
    expect(formatRowEffort(e)).toBe("med·high…");
    expect(effortTooltipLine(e, "ok")).toBe("effort: medium 9 · high 4 · low 1");
  });

  test("read fine with no effort is silent in BOTH the gutter and the tooltip", () => {
    const e = rowEffort("a1", loaded({ agents: { a1: {} } }));
    expect(formatRowEffort(e)).toBe("");
    expect(effortTooltipLine(e, "ok")).toBe(null);
  });

  test("an unread row's tooltip blames the read that actually failed", () => {
    const unread = rowEffort("gone", loaded({ agents: {} }));
    // This row's own file fell short — the rest of the session read fine.
    expect(effortTooltipLine(unread, "partial")).toBe(
      "effort: unknown — this row's transcript could not be read in full",
    );
    // Nothing was read at all: sending the reader after a broken
    // `agent-<id>.jsonl` that is sitting on disk intact is a wrong answer.
    expect(effortTooltipLine(unread, "none")).toBe(
      "effort: unknown — no transcript was read for this session",
    );
    // Still in flight — an accusation, not yet a fact.
    expect(effortTooltipLine(unread, "pending")).toBe(null);
    // …and pending withholds the counts too, not just the failure line.
    expect(effortTooltipLine(rowEffort("a1", loaded({ agents: { a1: { high: 2 } } })), "pending")).toBe(
      null,
    );
  });
});

describe("showRowEffort", () => {
  const uniform = () => effortVerdict(uniformRowIds(), uniformSession());
  const mixed = () =>
    effortVerdict([null, "a1"], loaded({ main: { medium: 5 }, agents: { a1: { high: 1 } } }));
  const partial = () =>
    effortVerdict([null, "a1"], loaded({ main: undefined, agents: { a1: { high: 1 } } }));

  test("auto: only when the head cannot state it once", () => {
    expect(showRowEffort(uniform(), "auto")).toBe(false);
    expect(showRowEffort(mixed(), "auto")).toBe(true);
    // A partial read has no session-wide claim to make, so the rows carry it.
    expect(showRowEffort(partial(), "auto")).toBe(true);
  });

  test("always and off override the verdict", () => {
    expect(showRowEffort(uniform(), "always")).toBe(true);
    expect(showRowEffort(mixed(), "off")).toBe(false);
  });

  test("no mode can show what is not there", () => {
    const pending = effortVerdict([null], { state: "pending" });
    const none = effortVerdict([null], { state: "failed" });
    for (const mode of ["auto", "always", "off"] as const) {
      expect(showRowEffort(pending, mode)).toBe(false);
      // Every row would carry an identical "—" under a head that already
      // says why; the head is the honest place for a session-wide loss.
      expect(showRowEffort(none, mode)).toBe(false);
    }
  });
});

describe("showEffortToggle", () => {
  test("shown when a mode could reveal something, hidden when none could", () => {
    // A level to print.
    expect(showEffortToggle(effortVerdict(uniformRowIds(), uniformSession()))).toBe(true);
    // Nothing but a row that will print "—" — the case with no levels at all,
    // where the old `anyLevels || partial` predicate still worked only by
    // accident of the availability, and did not work when it was `ok`.
    expect(showEffortToggle(effortVerdict([null, "a1"], loaded({ main: {}, agents: {} })))).toBe(
      true,
    );
  });

  test("never an inert button", () => {
    // available:false with a non-empty map: no mode shows a segment (the head
    // already said nothing was read), so the button had nothing to do.
    const dead = effortVerdict(
      [null, "a1"],
      loaded({ available: false, agents: { a1: { high: 3 } } }),
    );
    expect(showRowEffort(dead, "always")).toBe(false);
    expect(showEffortToggle(dead)).toBe(false);
    // Nothing has landed yet.
    expect(showEffortToggle(effortVerdict([null], { state: "pending" }))).toBe(false);
    // Read through, every row accounted for, nobody named an effort: there is
    // no segment any mode could put on a row.
    expect(
      showEffortToggle(effortVerdict([null, "a1"], loaded({ main: {}, agents: { a1: {} } }))),
    ).toBe(false);
  });

  test("the button and the segment it controls agree", () => {
    // The property, over every shape above: a mode that shows something implies
    // a button to change it.
    const shapes: EffortSource[] = [
      uniformSession(),
      loaded({ main: { medium: 5 }, agents: { a1: { high: 1 } } }),
      loaded({ main: {}, agents: {} }),
      loaded({ main: undefined, agents: { a1: { high: 1 } } }),
      loaded({ main: {}, agents: { a1: {} } }),
      loaded({ available: false, agents: { a1: { high: 3 } } }),
      { state: "pending" },
      { state: "failed" },
    ];
    for (const src of shapes) {
      const v = effortVerdict([null, "a1"], src);
      for (const mode of ["auto", "always", "off"] as const) {
        const rowsSay = showRowEffort(v, mode) && (v.anyLevels || v.unreadRows > 0);
        if (rowsSay) expect(showEffortToggle(v)).toBe(true);
      }
    }
  });
});

describe("timelineHeadSummary", () => {
  test("the acceptance line", () => {
    expect(
      timelineHeadSummary({
        agentCount: 29,
        uniformType: "general-purpose",
        verdict: effortVerdict(uniformRowIds(), uniformSession()),
      }),
    ).toBe("29 agents · all general-purpose · all medium effort");
  });

  test("a mixed session drops the clauses it cannot state", () => {
    const verdict = effortVerdict(
      [null, "a1"],
      loaded({ main: { medium: 5 }, agents: { a1: { high: 1 } } }),
    );
    // No type clause (the legend carries it), no effort clause (the rows do).
    expect(timelineHeadSummary({ agentCount: 12, uniformType: null, verdict })).toBe("12 agents");
  });

  test("the head says nothing about effort until the payload lands", () => {
    const verdict = effortVerdict([null, "a1"], { state: "pending" });
    expect(timelineHeadSummary({ agentCount: 2, uniformType: "Explore", verdict })).toBe(
      "2 agents · all Explore",
    );
  });

  test("each of the three unavailable shapes says so out loud", () => {
    const head = (src: EffortSource) =>
      timelineHeadSummary({
        agentCount: 3,
        uniformType: "general-purpose",
        verdict: effortVerdict([null, "a1"], src),
      });
    // 1. the main read was incomplete — some of it WAS counted.
    expect(head(loaded({ main: undefined, effortUnavailable: "incomplete-transcript-read" }))).toBe(
      "3 agents · all general-purpose · effort unknown — transcript only partly read",
    );
    // 2. no transcript at all.
    expect(head(loaded({ available: false, main: undefined }))).toBe(
      "3 agents · all general-purpose · effort unknown — no transcript read",
    );
    // 3. the fetch rejected — the shape with no payload to inspect.
    expect(head({ state: "failed" })).toBe(
      "3 agents · all general-purpose · effort unknown — no transcript read",
    );
  });

  test("a uniform `none` is a fact about the turns, not a failed read", () => {
    // `none` is a real recorded level, and "all none effort" reads as "we could
    // not determine it" — the one thing this panel must never be mistaken
    // about. It must not borrow any wording the unavailable states use.
    const verdict = effortVerdict(
      [null, "a1"],
      loaded({ main: { none: 20 }, agents: { a1: { none: 4 } } }),
    );
    expect(verdict.uniformLevel).toBe("none");
    expect(effortHeadClause(verdict)).toBe("all turns at effort none");
    expect(effortHeadClause(verdict)).not.toContain("unknown");
    expect(timelineHeadSummary({ agentCount: 1, uniformType: "Explore", verdict })).toBe(
      "1 agent · all Explore · all turns at effort none",
    );
    // Every other level keeps the plain wording.
    const high = effortVerdict([null], loaded({ main: { high: 3 } }));
    expect(effortHeadClause(high)).toBe("all high effort");
  });

  test("the agent count is singular, plural, or none", () => {
    const verdict = effortVerdict([], { state: "pending" });
    expect(timelineHeadSummary({ agentCount: 1, uniformType: null, verdict })).toBe("1 agent");
    expect(timelineHeadSummary({ agentCount: 0, uniformType: null, verdict })).toBe("no subagents");
  });
});

describe("effortChangesTimeline", () => {
  test("a payload with a level to print, or a failure to admit, is worth a rebuild", () => {
    expect(effortChangesTimeline({ available: true, main: { medium: 1 }, agents: {} }, [null])).toBe(
      true,
    );
    expect(
      effortChangesTimeline({ available: true, main: {}, agents: { a1: { high: 2 } } }, [
        null,
        "a1",
      ]),
    ).toBe(true);
    expect(effortChangesTimeline({ available: false, agents: {} }, [null])).toBe(true);
    expect(
      effortChangesTimeline({ available: true, agents: {}, effortUnavailable: "incomplete" }, [
        null,
      ]),
    ).toBe(true);
  });

  test("a session that predates the effort field is not", () => {
    // Rebuilding would re-render byte-identical SVG and yank focus to the
    // first bar for it.
    expect(
      effortChangesTimeline({ available: true, main: {}, agents: { a1: {}, a2: {} } }, [
        null,
        "a1",
        "a2",
      ]),
    ).toBe(false);
  });

  test("a row the payload cannot account for IS a rebuild", () => {
    // The real session f9278761: available, an empty main, and its one agent
    // absent from the map. Read off the payload alone this said "nothing to
    // draw", so the row's `—` and its tooltip did not appear until an unrelated
    // resize rebuilt the panel.
    const extras: EffortExtras = { available: true, main: {}, agents: {} };
    expect(effortChangesTimeline(extras, [null, "a1"])).toBe(true);
    // …and the same payload against the rows it DOES account for is still not.
    expect(effortChangesTimeline(extras, [null])).toBe(false);
  });

  test("the reader's display mode cannot change the answer", () => {
    // `always` is the most permissive mode there is, and `showEffortToggle`
    // already asks the question of it — so a payload that is not worth a
    // rebuild in `auto` is not worth one in `always` either. Anything a mode
    // could reveal implies a toggle, which is a term of the predicate.
    const payloads: EffortExtras[] = [
      { available: true, main: {}, agents: { a1: {} } },
      { available: true, main: { medium: 4 }, agents: { a1: { medium: 4 } } },
      { available: true, main: {}, agents: {} },
      { available: false, agents: {} },
    ];
    for (const extras of payloads) {
      const rowIds = [null, "a1"];
      const v = effortVerdict(rowIds, { state: "loaded", extras });
      const drawsSomething =
        effortHeadClause(v) !== null ||
        (["auto", "always", "off"] as const).some(
          (m) => showRowEffort(v, m) && (v.anyLevels || v.unreadRows > 0),
        );
      expect(effortChangesTimeline(extras, rowIds)).toBe(drawsSomething);
    }
  });
});

// --- The story fold ----------------------------------------------------------

const FT0 = Date.parse("2026-08-01T09:00:00.000Z");
const fat = (ms: number): string => new Date(FT0 + ms).toISOString();
function fsay(text: string, ms = 0): AgentStep {
  return { kind: "say", ts: fat(ms), text, textChars: text.length };
}
function ftool(tool: string, over: Partial<AgentStep> = {}): AgentStep {
  return { kind: "tool", ts: fat(0), tool, summary: "", ...over };
}

describe("foldChapters", () => {
  test("a narration opens a chapter and the tools under it are its run", () => {
    const steps = [fsay("first"), ftool("Bash"), ftool("Read"), fsay("second"), ftool("Edit")];
    const chs = foldChapters(steps, null);
    expect(chs.length).toBe(2);
    expect(chs[0]!.sayIndex).toBe(0);
    expect(chs[0]!.steps.map((s) => s.index)).toEqual([1, 2]);
    expect(chs[1]!.sayIndex).toBe(3);
    expect(chs[1]!.steps.map((s) => s.index)).toEqual([4]);
  });

  test("an agent that works before it speaks gets a LEADING chapter", () => {
    // The 15.3% case, on the real agent it was measured from: 16 searches land
    // before its one narration line. Without the leading chapter every one of
    // them has nowhere to be rendered.
    const steps = leadToolSteps();
    expect(steps[0]!.kind).toBe("tool");
    const chs = foldChapters(steps, LEAD_TOOL_RESULT);
    expect(chs.length).toBe(2);
    expect(chs[0]!.say).toBe(null);
    expect(chs[0]!.sayIndex).toBe(null);
    expect(chs[0]!.steps.map((s) => s.index)).toEqual([...Array(16).keys()]);
    // Every step is accounted for exactly once — the property that actually
    // matters, and the one a missing leading chapter breaks silently.
    const seen = chs.flatMap((c) => c.steps.map((s) => s.index)).concat(
      chs.flatMap((c) => (c.sayIndex === null ? [] : [c.sayIndex])),
    );
    expect(seen.sort((a, b) => a - b)).toEqual([...Array(steps.length).keys()]);
  });

  test("the leading chapter's outline entry names itself without prose", () => {
    const chs = foldChapters(leadToolSteps(), LEAD_TOOL_RESULT);
    expect(chapterTitle(chs[0]!)).toBe("(opening moves)");
  });

  test("the trailing chapter is dropped when it IS the report", () => {
    const report = "**Done.** Everything landed and the suite is green.";
    const steps = [fsay("working"), ftool("Bash"), fsay(report, 10)];
    expect(foldChapters(steps, report).length).toBe(1);
    // …and stays when there is no report to be.
    expect(foldChapters(steps, null).length).toBe(2);
  });

  test("the two texts are compared on a prefix — they are capped separately", () => {
    const long = "x".repeat(REPORT_ECHO_PREFIX) + "…cut here";
    const steps = [fsay("hi"), fsay(long, 5)];
    // Same first 200 chars, different tails: still the report.
    expect(foldChapters(steps, "x".repeat(REPORT_ECHO_PREFIX) + " and 40k more chars").length).toBe(1);
    // Differing INSIDE the prefix is a different paragraph, and stays a chapter.
    expect(foldChapters(steps, "y".repeat(REPORT_ECHO_PREFIX + 20)).length).toBe(2);
  });

  test("a trailing narration that then did work is never the report", () => {
    // The lead-tool fixture from its other side: its last narration reads
    // exactly like its report, but a StructuredOutput call follows it.
    const chs = foldChapters(leadToolSteps(), LEAD_TOOL_RESULT);
    const last = chs[chs.length - 1]!;
    expect(last.say?.text).toBe(LEAD_TOOL_SAY);
    expect(last.steps.length).toBe(1);
  });

  test("no narration at all is one leading chapter; no steps at all is nothing", () => {
    const chs = foldChapters([ftool("Bash"), ftool("Bash")], "report");
    expect(chs.length).toBe(1);
    expect(chs[0]!.say).toBe(null);
    expect(chs[0]!.steps.length).toBe(2);
    expect(foldChapters([], "report")).toEqual([]);
  });

  test("the only narration line IS the report: no chapters, and no crash", () => {
    const report = "All 12 tests pass.";
    expect(foldChapters([fsay(report)], report)).toEqual([]);
  });

  test("a budget-dropped TRAILING narration goes too, report card or ghost", () => {
    // The dominant long-agent shape: 97% of them end in narration, and a feed
    // long enough to exhaust STEP_TEXT_BUDGET arrives with the last say holding
    // `textChars` and no `text`. Kept, it rendered a second chapter reading
    // "narration omitted (4,211 chars)" directly under the card holding those
    // characters. There is a report; the report card is where that text is.
    const bare: AgentStep = { kind: "say", ts: fat(0), textChars: 4211 };
    expect(foldChapters([fsay("working"), ftool("Bash"), bare], "the report")).toEqual([
      { say: expect.objectContaining({ text: "working" }), sayIndex: 0, steps: [{ step: expect.anything(), index: 1 }] },
    ]);
    expect(foldChapters([bare], "the report")).toEqual([]);
    // With NO report there is nothing for it to be, so it stays a chapter.
    expect(foldChapters([bare], null).length).toBe(1);
    // …and a say with no text and no COUNT of text never had prose to be the
    // report: nothing was omitted, so nothing is claimed either way.
    const empty: AgentStep = { kind: "say", ts: fat(0) };
    expect(foldChapters([empty], "the report").length).toBe(1);
  });

  test("a trailing narration that DID work after speaking is never dropped", () => {
    const bare: AgentStep = { kind: "say", ts: fat(0), textChars: 4211 };
    expect(foldChapters([bare, ftool("Bash")], "the report").length).toBe(1);
    expect(foldChapters([bare, ftool("Bash")], "the report")[0]!.steps.length).toBe(1);
  });
});

// --- The MAIN LOOP's fold: the same chapters, cut at every typed prompt -------
//
// The shapes here are the acceptance session's (92757cdc), measured 2026-08-06
// off `/api/session-agent?agent=main&steps=1` and `/api/session-prompts` for the
// same id — 387 steps, 11 prompts, 70 chapters.

describe("foldPromptChapters", () => {
  /**
   * The fixtures below are about a CLOCK — where a prompt lands among the steps
   * — so they are written in minutes, over the same `fat`/`fsay`/`ftool` the
   * plain fold's tests use. A second pair of step builders here drifted from
   * those the moment `AgentStep` grew a field.
   */
  const MIN = 60_000;
  const at = (mins: number): string => fat(mins * MIN);
  const say = (text: string, mins: number): AgentStep => fsay(text, mins * MIN);
  const tool = (name: string, mins: number): AgentStep => ftool(name, { ts: at(mins) });
  /** Every index the fold emitted, in the order it emitted them. */
  function walk(chapters: ReturnType<typeof foldPromptChapters>["chapters"]): number[] {
    const out: number[] = [];
    for (const ch of chapters) {
      if (ch.sayIndex !== null) out.push(ch.sayIndex);
      for (const s of ch.steps) out.push(s.index);
    }
    return out;
  }

  test("no chapter spans two prompt windows — the 7→8 boundary, verbatim", () => {
    // The shape ONE fold over everything gets wrong, taken from the session at
    // 12:47: the main loop signs off, the reader types `/checkpoint-handoff`,
    // and five tool calls follow before it speaks again. Folded whole, those
    // five land under the sign-off — work attributed to the prompt before the
    // one that asked for it. A slash command emits no step, so nothing in the
    // feed marks the seam by itself.
    const steps = [
      tool("Bash", 0),
      say("## Outcome: CAPPED", 1),
      tool("Bash", 3),
      tool("Read", 4),
      tool("Edit", 5),
      tool("Write", 6),
      tool("Bash", 7),
      say("Now the resume prompt", 8),
    ];
    const prompts = [{ timestamp: at(-1) }, { timestamp: at(2) }];
    const { chapters, windows } = foldPromptChapters(steps, prompts);

    // Window 0 keeps its sign-off chapter and NOTHING after it.
    expect(windows.map((w) => w.prompt)).toEqual([null, 0, 1]);
    const w0 = windows[1]!;
    expect(chapters.slice(w0.fromCi, w0.toCi).map((c) => c.steps.map((s) => s.index))).toEqual([
      [0],
      [],
    ]);
    // …and window 1 owns all five, in a LEADING chapter of its own.
    const w1 = windows[2]!;
    const own = chapters.slice(w1.fromCi, w1.toCi);
    expect(own[0]!.say).toBe(null);
    expect(own[0]!.steps.map((s) => s.index)).toEqual([2, 3, 4, 5, 6]);
    expect(own[1]!.sayIndex).toBe(7);
    // The invariant stated as itself: no chapter holds indices from both sides
    // of the cut.
    for (const ch of chapters) {
      const idx = [...(ch.sayIndex === null ? [] : [ch.sayIndex]), ...ch.steps.map((s) => s.index)];
      expect(idx.every((i) => i < 2) || idx.every((i) => i >= 2)).toBe(true);
    }
  });

  test("the concatenated indices are exactly 0…N-1, in order", () => {
    // THE INVARIANT `startIndex` EXISTS FOR. `foldChapters` derives its indices
    // from the slice it is handed, so folding window 2 without an offset
    // restarts at 0 — and every `data-step`, ribbon tick, `chapterOfStep` and
    // `?step=N` from there on addresses a different call than the one on screen.
    const steps: AgentStep[] = [];
    for (let i = 0; i < 40; i++)
      steps.push(i % 4 === 0 ? say(`turn ${i}`, i) : tool("Bash", i));
    const prompts = [3, 9, 9, 17, 31].map((m) => ({ timestamp: at(m) }));
    const { chapters, windows } = foldPromptChapters(steps, prompts);
    expect(walk(chapters)).toEqual([...Array(steps.length).keys()]);
    // …and the windows tile the chapter list with no gap and no overlap.
    expect(windows[0]!.fromCi).toBe(0);
    for (let i = 1; i < windows.length; i++)
      expect(windows[i]!.fromCi).toBe(windows[i - 1]!.toCi);
    expect(windows[windows.length - 1]!.toCi).toBe(chapters.length);
  });

  test("a prompt that did nothing is an EMPTY window, not a missing one", () => {
    // `/reload-skills` at 10:31 on the acceptance session: 0 steps, no reply,
    // $0.00. It still opens a chapter — the reader typed it — and its window
    // folds to nothing, so `fromCi === toCi` and the range points at the NEXT
    // prompt's first chapter. Which is exactly why the outline scrolls to the
    // prompt HEADING and never to a chapter index.
    const steps = [say("before", 0), tool("Bash", 1), say("after", 20), tool("Read", 21)];
    const prompts = [{ timestamp: at(10) }, { timestamp: at(11) }, { timestamp: at(15) }];
    const { chapters, windows } = foldPromptChapters(steps, prompts);
    expect(windows.map((w) => [w.prompt, w.fromCi, w.toCi])).toEqual([
      [null, 0, 1],
      [0, 1, 1],
      [1, 1, 1],
      [2, 1, 2],
    ]);
    expect(walk(chapters)).toEqual([0, 1, 2, 3]);
  });

  test("steps before the first prompt are the LEADING window, not prompt 1's", () => {
    const steps = [tool("Bash", 0), say("hello", 1), tool("Read", 9)];
    const { windows } = foldPromptChapters(steps, [{ timestamp: at(5) }]);
    expect(windows[0]!.prompt).toBe(null);
    expect(windows[0]!.toCi).toBe(2);
    expect(windows[1]!.prompt).toBe(0);
  });

  test("no prompts at all folds exactly as the plain fold does", () => {
    // The fallback path's shape: one leading window over everything, and the
    // report echo is NOT popped (that pop belongs to the report card, which a
    // prompt-chaptered story does not have).
    const steps = [say("working", 0), tool("Bash", 1), say("all done", 2)];
    const { chapters, windows } = foldPromptChapters(steps, []);
    expect(windows).toEqual([{ prompt: null, fromCi: 0, toCi: 2 }]);
    expect(chapters).toEqual(foldChapters(steps, null));
  });

  test("an undated prompt takes the EMPTY window; its dated predecessor keeps the steps", () => {
    // THE HAZARD, and the reason the old fixture could not see it: its dated
    // window had no steps either way, so both the right and the wrong answer
    // printed the same windows. Here prompt 0 is dated and the work that
    // followed it is real — steps 2, 3 and 4 — and prompt 1 carries `""`, which
    // is what the collector writes when a user line has no timestamp.
    //
    // Taking the scan cursor as it stood gave prompt 1 the range [2,5) and left
    // the DATED prompt 0 empty, which is backwards twice over: the steps ran
    // after the prompt the reader can see, and the server buckets them that way
    // too (`bucketPromptCosts` charges them to prompt 0 and reports its cost as
    // null, never to the undated one).
    const steps = [say("a", 0), tool("Bash", 1), say("b", 12), tool("Read", 13), say("c", 20)];
    const { chapters, windows } = foldPromptChapters(steps, [
      { timestamp: at(10) },
      { timestamp: "" },
      { timestamp: at(25) },
    ]);
    expect(windows.map((w) => [w.prompt, w.fromCi, w.toCi])).toEqual([
      [null, 0, 1], // steps 0-1, before the first prompt
      [0, 1, 3], // the dated prompt owns "b" + Read + "c"
      [1, 3, 3], // …and the undated one owns nothing
      [2, 3, 3],
    ]);
    // Stated as the fact it is about, not only as coordinates: every step after
    // the first prompt belongs to that prompt's window.
    const owned = chapters.slice(1, 3).flatMap((c) => [
      ...(c.sayIndex === null ? [] : [c.sayIndex]),
      ...c.steps.map((s) => s.index),
    ]);
    expect(owned.sort((x, y) => x - y)).toEqual([2, 3, 4]);
    expect(walk(chapters)).toEqual([0, 1, 2, 3, 4]);
  });

  test("a leading undated prompt leaves the steps in the pre-first-prompt window", () => {
    // The server's own edge: "when the undated prompt is the very first, the
    // swallowing bucket is `preFirstPrompt`" — which the UI already labels as
    // unattributed history. Backfilling to the next DATED cut is what makes the
    // two agree.
    const steps = [say("a", 0), tool("Bash", 1), say("b", 20)];
    const { windows } = foldPromptChapters(steps, [{ timestamp: "" }, { timestamp: at(15) }]);
    expect(windows.map((w) => [w.prompt, w.fromCi, w.toCi])).toEqual([
      [null, 0, 1],
      [0, 1, 1],
      [1, 1, 2],
    ]);
  });

  test("foldChapters' startIndex offsets every index it emits", () => {
    const chs = foldChapters([say("x", 0), tool("Bash", 1), tool("Read", 2)], null, 94);
    expect(chs[0]!.sayIndex).toBe(94);
    expect(chs[0]!.steps.map((s) => s.index)).toEqual([95, 96]);
  });
});

describe("promptChapterTitle", () => {
  test("the first non-empty line, clipped", () => {
    expect(promptChapterTitle("\n\n  yes, run plan-review-loop first\nand then  ")).toBe(
      "yes, run plan-review-loop first",
    );
    // A slash command is a fine title exactly as typed — no markdown parse, so
    // nothing strips or re-reads it.
    expect(promptChapterTitle("/reload-skills")).toBe("/reload-skills");
    expect(promptChapterTitle("# not a heading here")).toBe("# not a heading here");
    expect(promptChapterTitle("y".repeat(80)).length).toBe(CHAPTER_TITLE_MAX);
    expect(promptChapterTitle("   \n  ")).toBe("(empty prompt)");
  });

  test("whitespace INSIDE the line is collapsed — the rail is one line of text", () => {
    // `firstLine`'s doing, and the reason this shares it: the hand-rolled
    // `trim()` this used to do left tabs and double spaces in the middle of the
    // line, which the rail renders raw.
    expect(promptChapterTitle("go\tfix\t\tthe   thing")).toBe("go fix the thing");
  });
});

describe("summarizeRun / runChipText", () => {
  test("the acceptance agent's second chapter, verbatim", () => {
    // Measured against the real feed of session 6ef8ee8e / agent a90d49e2 on
    // 2026-08-04: 28 calls, 9,883 ms of tool time, 2 errors.
    const steps = [
      ...Array.from({ length: 21 }, () => ftool("Bash", { durMs: 400 })),
      ...Array.from({ length: 6 }, () => ftool("Read", { durMs: 200 })),
      ftool("Write", { durMs: 283 }),
    ].map((step, index) => ({ step, index }));
    steps[3]!.step.err = true;
    steps[9]!.step.err = true;
    const sum = summarizeRun(steps);
    expect(sum.calls).toBe(28);
    expect(sum.tools).toEqual([["Bash", 21], ["Read", 6], ["Write", 1]]);
    expect(sum.errors).toBe(2);
    const chip = runChipText({ ...sum, durMs: 9883 });
    // Three parts, joined by the renderer with the same ` · ` — the duration is
    // split out so it can carry the "this is TOOL TIME" title on its own span,
    // inches from the wall-clock offset it must not be mistaken for.
    expect(chip.head).toBe("28 calls · Bash×21, Read×6, Write×1");
    expect(chip.dur).toBe("9.9s");
    expect(chip.errors).toBe("2 errors");
    expect([chip.head, chip.dur, chip.errors].join(" · ")).toBe(
      "28 calls · Bash×21, Read×6, Write×1 · 9.9s · 2 errors",
    );
  });

  test("singulars, an untimed run, and a clean one", () => {
    const one = summarizeRun([{ step: ftool("Grep"), index: 0 }]);
    expect(runChipText(one)).toEqual({ head: "1 call · Grep×1", dur: null, errors: null });
    const err = summarizeRun([{ step: ftool("Bash", { err: true, durMs: 20 }), index: 0 }]);
    expect(runChipText(err).errors).toBe("1 error");
  });

  test("ties break by name, so the chip does not reshuffle between paints", () => {
    const sum = summarizeRun(
      ["Write", "Read", "Bash"].map((t, index) => ({ step: ftool(t), index })),
    );
    expect(sum.tools).toEqual([["Bash", 1], ["Read", 1], ["Write", 1]]);
  });
});

describe("formatMillis", () => {
  test("sub-second, seconds, minutes, hours", () => {
    expect(formatMillis(7)).toBe("7ms");
    expect(formatMillis(9883)).toBe("9.9s");
    expect(formatMillis(60_000)).toBe("1m");
    expect(formatMillis(204_000)).toBe("3.4m");
    expect(formatMillis(4_800_000)).toBe("1h 20m");
    expect(formatMillis(0)).toBe("0ms");
    expect(formatMillis(Number.NaN)).toBe("0ms");
  });

  test("the boundaries, where a unit test against the RAW value invents numbers", () => {
    // Each of these three printed the next unit's floor in this unit's clothes
    // before the rounding moved ahead of the comparison.
    expect(formatMillis(999.6)).toBe("1s"); // was "1000ms"
    expect(formatMillis(59_999)).toBe("1m"); // was "60s"
    expect(formatMillis(3_599_999)).toBe("1h 0m"); // was "60m"
    // …and the values just BELOW each boundary still round down into their own
    // unit, which is what makes the three above a fix and not an off-by-one.
    expect(formatMillis(999.4)).toBe("999ms");
    expect(formatMillis(59_940)).toBe("59.9s");
    expect(formatMillis(3_569_999)).toBe("59m");
    expect(formatMillis(1)).toBe("1ms");
  });
});

describe("chapterTitle / fileOpsLabel", () => {
  test("the outline shows what the prose SAYS, not its markers", () => {
    const [ch] = foldChapters([fsay("## **Branch:** `ops-floor` is ready")], null);
    expect(chapterTitle(ch!)).toBe("Branch: ops-floor is ready");
  });

  test("a long first line is clipped with an ellipsis", () => {
    const [ch] = foldChapters([fsay("z".repeat(120))], null);
    expect(chapterTitle(ch!).length).toBe(CHAPTER_TITLE_MAX);
    expect(chapterTitle(ch!).endsWith("…")).toBe(true);
  });

  test("a say step with no prose left says so instead of rendering blank", () => {
    const [ch] = foldChapters([{ kind: "say", ts: fat(0), textChars: 900 }], null);
    expect(chapterTitle(ch!)).toBe("(narration omitted)");
  });

  test("…but only when there WAS prose — the rail keys on textChars like the feed", () => {
    // The rail used to claim "(narration omitted)" for any say with no text,
    // including one that never had any: an omission announced about text that
    // never existed, and the exact sentence `renderChapterSay` stopped printing.
    const [ch] = foldChapters([{ kind: "say", ts: fat(0) }], null);
    expect(chapterTitle(ch!)).toBe("—");
  });

  test("the outline entry is the first LINE, now that a paragraph keeps its breaks", () => {
    const [ch] = foldChapters([fsay("Files changed:\nsrc/format.ts\nsrc/agentsheet.ts")], null);
    expect(chapterTitle(ch!)).toBe("Files changed:");
  });

  test("file tallies drop their zeros", () => {
    expect(fileOpsLabel({ reads: 8, edits: 11, writes: 0 })).toBe("e11 r8");
    expect(fileOpsLabel({ reads: 0, edits: 0, writes: 1 })).toBe("w1");
    expect(fileOpsLabel({ reads: 0, edits: 0, writes: 0 })).toBe("");
  });
});

describe("parseMarkdown", () => {
  test("headings, paragraphs, bold, inline code and links", () => {
    const blocks = parseMarkdown(
      "# Title\n\nRan **21** commands in `src/server.ts`.\nSee [the PR](https://example.com/pr/1).",
    );
    expect(blocks.map((b) => b.t)).toEqual(["h", "p"]);
    expect((blocks[0] as Extract<MdBlock, { t: "h" }>).level).toBe(1);
    // The single newline is KEPT as a break — see the file-list test below.
    expect(blockText(blocks[1]!)).toBe(
      "Ran 21 commands in src/server.ts.\nSee the PR.",
    );
    const spans = (blocks[1] as Extract<MdBlock, { t: "p" }>).spans;
    expect(spans.find((s) => s.t === "strong")?.v).toBe("21");
    expect(spans.find((s) => s.t === "code")?.v).toBe("src/server.ts");
    expect(spans.find((s) => s.t === "link")).toEqual({
      t: "link",
      v: "the PR",
      href: "https://example.com/pr/1",
    });
  });

  test("fenced code keeps its lines verbatim, markers and all", () => {
    const blocks = parseMarkdown("before\n\n```ts\nconst a = **1**;\n  indented\n```\nafter");
    expect(blocks.map((b) => b.t)).toEqual(["p", "pre", "p"]);
    expect((blocks[1] as Extract<MdBlock, { t: "pre" }>).v).toBe("const a = **1**;\n  indented");
    // An unterminated fence still closes — a report cut at 100k chars ends
    // mid-block often enough that dropping the tail would be a real loss.
    const cut = parseMarkdown("```\nhalf a block");
    expect(cut.map((b) => b.t)).toEqual(["pre"]);
  });

  test("bullet and numbered lists, and the switch between them", () => {
    const blocks = parseMarkdown("- one\n- two\n\n1. first\n2. second");
    expect(blocks.map((b) => b.t)).toEqual(["list", "list"]);
    const [ul, ol] = blocks as Extract<MdBlock, { t: "list" }>[];
    expect(ul!.ordered).toBe(false);
    expect(ul!.items.map((i) => i.map((s) => s.v).join(""))).toEqual(["one", "two"]);
    expect(ol!.ordered).toBe(true);
    expect(ol!.items.length).toBe(2);
  });

  test("inline code wins over the markers inside it", () => {
    const [p] = parseMarkdown("`**not bold**` and `[not a link](https://x.test)`");
    const spans = (p as Extract<MdBlock, { t: "p" }>).spans;
    expect(spans[0]).toEqual({ t: "code", v: "**not bold**" });
    expect(spans.some((s) => s.t === "link")).toBe(false);
  });

  test("a bare URL becomes a link; a non-http scheme never does", () => {
    const [p] = parseMarkdown("see https://example.com/x and javascript:alert(1) and [x](javascript:alert(1))");
    const spans = (p as Extract<MdBlock, { t: "p" }>).spans;
    expect(spans.filter((s) => s.t === "link")).toEqual([
      { t: "link", v: "https://example.com/x", href: "https://example.com/x" },
    ]);
    // The javascript: text is still THERE — it is prose, and prose is kept.
    expect(blockText(p!)).toContain("javascript:alert(1)");
  });

  test("markup in the source stays literal text — the parser knows no HTML", () => {
    const src = '<img src=x onerror=alert(1)> <script>alert(1)</script>';
    const [p] = parseMarkdown(src);
    expect(blockText(p!)).toBe(src);
    // No token type can carry markup: every span's `v` is the literal source.
    const spans = (p as Extract<MdBlock, { t: "p" }>).spans;
    expect(spans.every((s) => s.t === "text")).toBe(true);
  });

  test("empty and whitespace-only prose parse to nothing", () => {
    expect(parseMarkdown("")).toEqual([]);
    expect(parseMarkdown("\n\n   \n")).toEqual([]);
  });

  // --- P3: a report's line structure is content, not the writer's wrapping ----

  test("single newlines inside a paragraph survive as breaks", () => {
    // The commonest shape in this corpus, and the one markdown's own rule gets
    // wrong for it: a label and a bare list of paths, with no bullets. Joined
    // with spaces (which is what markdown says a single newline means) it
    // collapsed to one unreadable line — a regression against the plain
    // `pre-wrap` rendering this parser replaced.
    const [p] = parseMarkdown("Files:\nsrc/format.ts\nsrc/agentsheet.ts\ntest/format.test.ts");
    const spans = (p as Extract<MdBlock, { t: "p" }>).spans;
    expect(spans.filter((s) => s.t === "br").length).toBe(3);
    expect(blockText(p!)).toBe("Files:\nsrc/format.ts\nsrc/agentsheet.ts\ntest/format.test.ts");
    // A BLANK line is still a paragraph break, not a run of three <br>s.
    expect(parseMarkdown("a\n\nb").map((b) => b.t)).toEqual(["p", "p"]);
    expect(parseMarkdown("a\n\nb").flatMap((b) => blockText(b))).toEqual(["a", "b"]);
  });

  // --- P2: CRLF ---------------------------------------------------------------

  test("CRLF prose parses exactly as LF prose does", () => {
    const lf = "# Head\n\n- one\n- two\n\n```ts\ncode()\n```\n\ntail **bold**";
    expect(parseMarkdown(lf.replace(/\n/g, "\r\n"))).toEqual(parseMarkdown(lf));
    // …and the `\r` is not smuggled into any payload, which is what a naive
    // `(.*)$` capture did: heading text, list items and fence lines all kept it.
    for (const b of parseMarkdown(lf.replace(/\n/g, "\r\n")))
      expect(blockText(b)).not.toContain("\r");
  });

  // --- P4: nesting inside bold, italics, and the power operator ---------------

  test("bold is a wrapper, not a leaf: code and links survive inside it", () => {
    const [p] = parseMarkdown("**see `x` and [the PR](https://example.com/p)**");
    const spans = (p as Extract<MdBlock, { t: "p" }>).spans;
    expect(spans.length).toBe(1);
    const strong = spans[0] as Extract<MdSpan, { t: "strong" }>;
    expect(strong.t).toBe("strong");
    expect(strong.spans.map((s) => s.t)).toEqual(["text", "code", "text", "link"]);
    expect(strong.spans.find((s) => s.t === "link")).toEqual({
      t: "link",
      v: "the PR",
      href: "https://example.com/p",
    });
    // `blockText` still reads what the line SAYS, markers resolved.
    expect(blockText(p!)).toBe("see x and the PR");
  });

  test("italics, and the power operator that must not become one", () => {
    const [p] = parseMarkdown("an *emphatic* word");
    expect((p as Extract<MdBlock, { t: "p" }>).spans.find((s) => s.t === "em")?.v).toBe("emphatic");
    // THE GUARD. Tight flanking: a `*` run that opens on whitespace opens
    // nothing, so an arithmetic expression is arithmetic.
    for (const src of ["2 ** 3 ** 4", "a * b * c", "x ** y"]) {
      const [q] = parseMarkdown(src);
      expect((q as Extract<MdBlock, { t: "p" }>).spans.every((s) => s.t === "text")).toBe(true);
      expect(blockText(q!)).toBe(src);
    }
    // `**` still wins over `*` where both could match, so bold is never two italics.
    const [b] = parseMarkdown("**bold**");
    expect((b as Extract<MdBlock, { t: "p" }>).spans[0]!.t).toBe("strong");
  });

  // --- P5: ordered lists count from where they say they do --------------------

  test("an ordered list honours its own first number", () => {
    const [ol] = parseMarkdown("3. third\n4. fourth") as Extract<MdBlock, { t: "list" }>[];
    expect(ol!.start).toBe(3);
    // An INTERRUPTED list is two lists — and the second must not restart at 1,
    // which rendered two items both labelled "1".
    const parts = parseMarkdown("1. a\nplain prose\n2. b") as MdBlock[];
    expect(parts.map((b) => b.t)).toEqual(["list", "p", "list"]);
    expect((parts[0] as Extract<MdBlock, { t: "list" }>).start).toBe(1);
    expect((parts[2] as Extract<MdBlock, { t: "list" }>).start).toBe(2);
  });

  // --- P6: tables and rules ---------------------------------------------------

  /**
   * A cell's spans as their literal texts — every span's `v` is marker-free by
   * type, so this reads a cell without caring which spans it decomposed into.
   * An EMPTY cell is `[]` and not `[""]`, which is how a padded row shows up.
   */
  const spansOf = (cell: readonly MdSpan[]): string[] => cell.map((s) => s.v);

  test("a run of pipe rows is ONE block, parsed into a grid, source kept verbatim", () => {
    const src = "| Fil | Endring |\n|---|---|\n| format.ts | parser |\n| server.ts | css |";
    const blocks = parseMarkdown("before\n\n" + src + "\n\nafter");
    expect(blocks.map((b) => b.t)).toEqual(["p", "table", "p"]);
    const t = blocks[1] as Extract<MdBlock, { t: "table" }>;
    // `v` survives the parse: it is what the renderer prints when there is no
    // grid, and it is what `blockText` answers with either way.
    expect(blockText(t)).toBe(src);
    expect(t.grid!.head.map(spansOf)).toEqual([["Fil"], ["Endring"]]);
    expect(t.grid!.rows.map((r) => r.map(spansOf))).toEqual([
      [["format.ts"], ["parser"]],
      [["server.ts"], ["css"]],
    ]);
  });

  test("cells are INLINE-parsed, and the delimiter row's colons set alignment", () => {
    const [t] = parseMarkdown("| a | b | c |\n| :-- | :-: | --: |\n| `x` | **y** | [p](https://e.test/p) |") as [
      Extract<MdBlock, { t: "table" }>,
    ];
    expect(t.grid!.align).toEqual(["left", "center", "right"]);
    // A cell is a span run, not a string — this is what lets the renderer reuse
    // `appendSpans` and get code, bold and links inside cells for free.
    const [code, bold, link] = t.grid!.rows[0]!;
    expect(code![0]).toEqual({ t: "code", v: "x" });
    expect(bold![0]!.t).toBe("strong");
    expect(link![0]).toEqual({ t: "link", v: "p", href: "https://e.test/p" });
  });

  test("a pipe run WITHOUT a delimiter row is not a table — it stays preformatted", () => {
    // The guard that keeps an ASCII diagram or a pasted shell pipeline from
    // rendering as a bogus one-column table.
    const src = "| just | some | pipes |\n| more | pipes | here |";
    const [t] = parseMarkdown(src) as [Extract<MdBlock, { t: "table" }>];
    expect(t.t).toBe("table");
    expect(t.grid).toBeUndefined();
    expect(blockText(t)).toBe(src);
    // Same refusal when the delimiter row's width disagrees with the header's,
    // which is GFM's rule and here catches a hand-edited table mid-typo.
    const [narrow] = parseMarkdown("| a | b |\n|---|\n| 1 | 2 |") as [Extract<MdBlock, { t: "table" }>];
    expect(narrow.grid).toBeUndefined();
  });

  test("a SHORT body row is padded to the header's width", () => {
    const [t] = parseMarkdown("| a | b |\n|---|---|\n| 1 |\n| 1 | 2 |") as [
      Extract<MdBlock, { t: "table" }>,
    ];
    // Every row is exactly as wide as the header, so `align[i]` addresses a
    // column of all of them and a typo'd row cannot shift the ones below it.
    expect(t.grid!.rows.map((r) => r.length)).toEqual([2, 2]);
    expect(t.grid!.rows.map((r) => r.map(spansOf))).toEqual([
      [["1"], []],
      [["1"], ["2"]],
    ]);
  });

  test("an overflow row that would LOSE text falls back — nothing is ever deleted", () => {
    // THE REAL CORPUS CASE, verbatim from an agent report on this box: the
    // status cell holds `|| undefined` in a code span, the code-span-blind
    // split makes five cells out of three, and truncating to the header's
    // width deleted "| undefined` on all five facets" off the screen.
    const src = "| # | Item | Status |\n|---|---|---|\n| 6 | Empty `kind=` | done — `|| undefined` on all five facets |";
    const [t] = parseMarkdown(src) as [Extract<MdBlock, { t: "table" }>];
    expect(t.grid).toBeUndefined();
    // Every character still on screen, which is the invariant that outranks
    // GFM's drop-the-excess rule here.
    expect(blockText(t)).toBe(src);
    // The table above the bad row is not special-cased away either — the whole
    // run goes back to preformatted, exactly as it rendered before tables were
    // parsed at all.
    expect(blockText(t)).toContain("| # | Item | Status |");
  });

  test("but a trailing EMPTY overflow cell truncates, because dropping it loses nothing", () => {
    const [t] = parseMarkdown("| a | b |\n|---|---|\n| 1 | 2 ||") as [
      Extract<MdBlock, { t: "table" }>,
    ];
    expect(t.grid!.rows.map((r) => r.map(spansOf))).toEqual([[["1"], ["2"]]]);
  });

  test("a cell-count blowup falls back instead of asking for millions of cells", () => {
    // `MD_PARSE_MAX` bounds CHARACTERS; padding rows to the header's width made
    // cell count `columns x rows`, which is quadratic in the input — so a
    // report exactly at the character bound could still ask for 8M cells (381ms
    // in the parser, 2.2GB of DOM at 1M cells). The budget is checked before
    // any `parseInline`, so the refusal is a multiply.
    const cols = 1000;
    const src =
      "|" + " |".repeat(cols) + "\n|" + "---|".repeat(cols) + "\n" + "|\n".repeat(20_000);
    const t = performance.now();
    const blocks = parseMarkdown(src.slice(0, MD_PARSE_MAX));
    const ms = performance.now() - t;
    expect(blocks.every((b) => b.t !== "table" || b.grid === undefined)).toBe(true);
    // Was 381ms unguarded, on this box.
    expect(ms).toBeLessThan(60);
  });

  test("the budget is nowhere near any real table — the widest in the corpus still parses", () => {
    // Censused 2026-08-14 over 1,701 transcript files: 526 unique pipe runs in
    // agent prose, widest 9 columns, biggest 300 cells. Both of these are at or
    // above that and still grids, so the guard cannot be silently eating real
    // tables.
    const wide = "|" + " h |".repeat(9) + "\n|" + "---|".repeat(9) + "\n" +
      ("|" + " v |".repeat(9) + "\n").repeat(30);
    const [w] = parseMarkdown(wide) as [Extract<MdBlock, { t: "table" }>];
    expect(w.grid!.head.length).toBe(9);
    expect(w.grid!.rows.length).toBe(30);
    const tall = "| a | b | c |\n|---|---|---|\n" + "| 1 | 2 | 3 |\n".repeat(200);
    const [t] = parseMarkdown(tall) as [Extract<MdBlock, { t: "table" }>];
    expect(t.grid!.rows.length).toBe(200);
  });

  test("a header that is itself a delimiter row is ASCII art, not a table", () => {
    const [t] = parseMarkdown("|-----|-----|\n|-----|-----|\n|  a  |  b  |") as [
      Extract<MdBlock, { t: "table" }>,
    ];
    expect(t.grid).toBeUndefined();
  });

  test("an escaped BACKSLASH does not escape the pipe after it", () => {
    // `x\\| y` is a literal backslash and then a real cell boundary. Pairing
    // blind, the second `\` ate the `|` and merged two cells into one.
    const [t] = parseMarkdown("| a | b | c |\n|---|---|---|\n| x\\\\| y | z |") as [
      Extract<MdBlock, { t: "table" }>,
    ];
    expect(t.grid!.rows[0]!.map(spansOf)).toEqual([["x\\\\"], ["y"], ["z"]]);
  });

  test("an escaped pipe is content; an unescaped one splits even inside a code span", () => {
    const [t] = parseMarkdown("| a | b |\n|---|---|\n| x \\| y | `p\\|q` |") as [
      Extract<MdBlock, { t: "table" }>,
    ];
    expect(t.grid!.rows[0]!.map(spansOf)).toEqual([["x | y"], ["p|q"]]);
    // GFM splits the row BEFORE any inline parse, so an unescaped pipe inside
    // backticks is a cell boundary. Asserted because the tempting alternative —
    // a code-span-aware split — swallows the rest of the line whenever a cell
    // holds one unbalanced backtick, which is the far commoner input. Given a
    // header wide enough to hold the pieces, the split is what the reader sees;
    // when it is NOT wide enough the run falls back rather than lose the tail
    // (see the overflow test below).
    const [bare] = parseMarkdown("| a | b | c |\n|---|---|---|\n| `p|q` | z |") as [
      Extract<MdBlock, { t: "table" }>,
    ];
    expect(bare.grid!.rows[0]!.map(spansOf)).toEqual([["`p"], ["q`"], ["z"]]);
  });

  test("--- alone on a line is a rule, not a heading underline or a bullet", () => {
    const blocks = parseMarkdown("above\n\n---\n\nbelow");
    expect(blocks.map((b) => b.t)).toEqual(["p", "hr", "p"]);
    expect(blockText(blocks[1]!)).toBe("");
    // A bullet still needs whitespace after its marker, so `- x` is unaffected.
    expect(parseMarkdown("- x").map((b) => b.t)).toEqual(["list"]);
  });

  test("a blockquote stays literal — and keeps its lines now that breaks survive", () => {
    const [p] = parseMarkdown("> quoted one\n> quoted two");
    expect(blockText(p!)).toBe("> quoted one\n> quoted two");
  });

  // --- P7: heading depth, fence info strings, parenthesised URLs ---------------

  test("every heading depth is its own level, ####+ clamped to 6", () => {
    const levels = parseMarkdown("# a\n\n## b\n\n### c\n\n#### d\n\n##### e\n\n###### f").map(
      (b) => (b as Extract<MdBlock, { t: "h" }>).level,
    );
    expect(levels).toEqual([1, 2, 3, 4, 5, 6]);
    // Seven hashes is not a heading at all in markdown, and stays prose here.
    expect(parseMarkdown("####### g").map((b) => b.t)).toEqual(["p"]);
  });

  test("a fence's info string is kept — every character survives to the screen", () => {
    const [pre] = parseMarkdown("```ts\nconst a = 1;\n```") as Extract<MdBlock, { t: "pre" }>[];
    expect(pre!.lang).toBe("ts");
    expect(pre!.v).toBe("const a = 1;");
    // No info string, no key — so the renderer has nothing to label.
    expect((parseMarkdown("```\nx\n```")[0] as Extract<MdBlock, { t: "pre" }>).lang).toBe(undefined);
  });

  test("a URL may carry one level of balanced parentheses", () => {
    const wiki = "https://en.wikipedia.org/wiki/Fold_(higher-order_function)";
    const [p] = parseMarkdown(`see [fold](${wiki}) and ${wiki} bare`);
    const links = (p as Extract<MdBlock, { t: "p" }>).spans.filter((s) => s.t === "link");
    expect(links.map((l) => (l as Extract<MdSpan, { t: "link" }>).href)).toEqual([wiki, wiki]);
    // The markdown link's own closing paren is still the link's end, not the URL's.
    expect(blockText(p!)).toBe(`see fold and ${wiki} bare`);
  });

  // --- P1: the parse is LINEAR, and bounded ------------------------------------

  test("a report of 100k unmatched brackets parses in milliseconds, not seconds", () => {
    // THE REGRESSION TEST for the quadratic link arm. `[^\]\n]+` admitted `[`,
    // so every bracket started a scan to the end of the string: this exact
    // input took 5,424 ms and froze the tab (measured 2026-08-04, before the
    // fix; 2.9 ms after).
    //
    // The budget was 50 ms and was NOT wide enough — not merely under load. The
    // bracket arm costs ~5 ms, but `a*`×50,000 costs 51-131 ms and the URL arm
    // 13-72 ms on an IDLE mini (7 runs each, measured 2026-08-06); the loop
    // below failed 3/3 there. Those two are linear and always were — they are
    // simply the dearer arms, and the one budget was set from the cheapest.
    //
    // 500 ms: ~4x the dearest arm's idle worst case, so ordinary box load
    // cannot reach it, and still ~1/10th of the quadratic 5,424 ms. A return to
    // quadratic is seconds on a 100k-char input, so it cannot hide under this.
    const BUDGET_MS = 500;
    const t = performance.now();
    parseMarkdown("[".repeat(100_000));
    expect(performance.now() - t).toBeLessThan(BUDGET_MS);
    // The other arms, on their own worst inputs, on the same budget.
    for (const src of ["*".repeat(100_000), "a*".repeat(50_000), "https://a.test/(".repeat(6_250)]) {
      const t2 = performance.now();
      parseMarkdown(src);
      expect(performance.now() - t2).toBeLessThan(BUDGET_MS);
    }
  });

  test("boundMarkdown parses a head and keeps the tail verbatim", () => {
    const short = "# small\n\nnothing to bound";
    expect(boundMarkdown(short)).toEqual({ head: short, tail: "" });
    const long = "line\n".repeat(6_000); // 30,000 chars
    const { head, tail } = boundMarkdown(long);
    expect(head.length).toBeLessThanOrEqual(MD_PARSE_MAX);
    // Cut on a LINE boundary, so the tail starts at the start of a line.
    expect(head.endsWith("\n")).toBe(true);
    // NOTHING IS LOST — the tail is printed rather than parsed, not dropped.
    expect(head + tail).toBe(long);
  });

  test("boundMarkdown never cuts an astral character in half", () => {
    // An emoji straddling the cut: the head must not end on a lone high
    // surrogate, and the tail must not begin on the low half of the same pair.
    const filler = "x".repeat(MD_PARSE_MAX - 1);
    const { head, tail } = boundMarkdown(filler + "🙂" + "y".repeat(10));
    expect(/[\uD800-\uDBFF]$/.test(head)).toBe(false);
    expect(/^[\uDC00-\uDFFF]/.test(tail)).toBe(false);
    expect(head + tail).toBe(filler + "🙂" + "y".repeat(10));
  });
});

describe("railFilePath", () => {
  test("a short path is untouched; a long one is cut from the FRONT", () => {
    expect(railFilePath("src/server.ts")).toBe("src/server.ts");
    const long = "/private/tmp/claude-501/-Users-rune-source/scratch/backup-db.ts";
    const cut = railFilePath(long);
    expect(cut.length).toBe(RAIL_PATH_MAX);
    expect(cut.startsWith("…")).toBe(true);
    // The part that tells two rows apart survives — that is the whole point.
    expect(cut.endsWith("backup-db.ts")).toBe(true);
  });

  test("two paths under the same long directory stay distinguishable", () => {
    const a = railFilePath("/private/tmp/claude-501/-Users-rune-x/scripts/one.ts");
    const b = railFilePath("/private/tmp/claude-501/-Users-rune-x/scripts/two.ts");
    expect(a).not.toBe(b);
  });

  test("the front cut never leaves the LOW half of an emoji", () => {
    // The mirror of the guard `clipChars` has. A path is sliced from the END,
    // so the character it can orphan is the low surrogate at the START.
    const cut = railFilePath("/a/very/long/directory/name/that/must/be/cut/🙂ok.ts", 12);
    expect(/^…?[\uDC00-\uDFFF]/.test(cut)).toBe(false);
    expect(cut.endsWith("ok.ts")).toBe(true);
  });

  test("clipChars (via chapterTitle) never leaves the HIGH half of an emoji", () => {
    // 45 filler chars puts the 46-char clip exactly on the emoji's high half.
    const [ch] = foldChapters([fsay("z".repeat(45) + "🙂 and more text after it")], null);
    const title = chapterTitle(ch!);
    expect(/[\uD800-\uDBFF]…$/.test(title)).toBe(false);
    expect(title.endsWith("…")).toBe(true);
  });
});
