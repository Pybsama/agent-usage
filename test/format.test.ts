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
  MODEL_VERSION_LADDERS,
  ymd as ymdLocal,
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
