import { expect, test, describe } from "bun:test";
import {
  formatTokens,
  formatUsd,
  formatRelative,
  formatCountdown,
  ymd,
  todayStr,
  weekStartStr,
  monthStartStr,
  niceMax,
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
  type EffortExtras,
  type EffortSource,
} from "../src/format";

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
  test("rounds up to 1/2/2.5/5 * 10^k", () => {
    expect(niceMax(0)).toBe(1);
    expect(niceMax(0.8)).toBe(1);
    expect(niceMax(1.4)).toBe(2);
    expect(niceMax(2.1)).toBe(2.5);
    expect(niceMax(4)).toBe(5);
    expect(niceMax(7)).toBe(10);
    expect(niceMax(42)).toBe(50);
    expect(niceMax(1250)).toBe(2000);
  });
});

describe("chartScale", () => {
  test("produces tickCount+1 evenly spaced ticks up to a nice max", () => {
    const { max, ticks } = chartScale([3, 7, 42], 4);
    expect(max).toBe(50);
    expect(ticks).toEqual([0, 12.5, 25, 37.5, 50]);
  });
  test("empty data yields a max of 1", () => {
    expect(chartScale([], 2)).toEqual({ max: 1, ticks: [0, 0.5, 1] });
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
