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
  ymd as ymdLocal,
} from "../src/format";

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
