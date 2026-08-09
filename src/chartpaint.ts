// The marks the two overview time-series charts — the by-model stacked columns
// and the concurrency chart — paint in common: the bucket label under a column,
// the day separators, the x-axis text, and the cumulative weekly-budget overlay.
//
// Lifted out of `webclient.ts` on the same one-way terms as `chartwidth.ts` and
// the panel modules: this module imports NOTHING from the entry point. Every
// function here takes its geometry as an argument and appends to the `<svg>` it
// is handed, so none of them reads or writes page state and nothing had to stay
// behind. `series.ts` remains the arithmetic (day ticks, week segments, even
// burn); this file is only the painting.
//
// The two panels that call these still live in `webclient.ts`, and so do the
// axis padding constants they pass in (`X_AXIS_PAD_B` / `X_AXIS_PAD_B_DAYS`):
// nothing here reads them, so they stayed with the callers that do.

import { localHm } from "./format";
import { evenBurnPct, type DayAxis, type WeekSegment } from "./series";
import { EVEN_BURN_LABEL, svgEl } from "./webshared";

/**
 * Human label for a bucket's start time, keyed off the bucket's OWN
 * granularity (`bucketMinutes`), not the window span — a day/week bucket
 * still spans a multi-month window, but "Mon 02:00" is wrong for it either
 * way: the 02:00 is a UTC-floor artifact (buckets floor to UTC midnight, not
 * local midnight) and repeating the weekday for every column across months
 * is just noise. Only sub-day buckets (hour/2h/3h/etc.) actually vary by
 * time-of-day and benefit from a weekday to disambiguate which day.
 */
export function bucketTimeLabel(d: Date, bucketMinutes: number, windowMinutes: number): string {
  if (bucketMinutes >= 1440) {
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }
  if (windowMinutes > 1440) {
    return `${d.toLocaleDateString(undefined, { weekday: "short" })} ${localHm(d)}`;
  }
  return localHm(d);
}

/**
 * The day separators, drawn with the GRIDLINES rather than with the axis below.
 *
 * They are gridlines — a rule the full height of the plot — so they belong under
 * the bars and under the freshness shading, exactly where the horizontal ones
 * are. Called from both panels right after their gridline loop; `drawXAxis`
 * draws only the text, and is still called last.
 *
 * A separator sits on the day's leading EDGE (`i * step`), not a column centre.
 */
export function drawDaySeparators(
  svg: SVGElement,
  o: { dayAxis: DayAxis | null; padL: number; padT: number; plotH: number; step: number },
): void {
  if (!o.dayAxis) return;
  for (const i of o.dayAxis.separators) {
    svg.append(
      svgEl("line", {
        class: "series-daysep",
        x1: String(o.padL + i * o.step),
        y1: String(o.padT),
        x2: String(o.padL + i * o.step),
        y2: String(o.padT + o.plotH),
      }),
    );
  }
}

/**
 * The x-axis TEXT of both overview charts, drawn once for the pair.
 *
 * They share the bucket ladder (`seriesBucketMinutes`, routes.ts), so they also
 * share the readability problem it now creates: a full week is 169 hourly
 * columns, and five quartile timestamps under them cannot tell Thursday from
 * Friday. With `dayAxis` (from `dayAxisTicks`) the axis becomes a weekday per
 * day and hour ticks on a second line, over the separators
 * `drawDaySeparators` has already laid down; without one it is the quartile
 * labels the charts have always had.
 */
export function drawXAxis(
  svg: SVGElement,
  o: {
    startsMs: number[];
    bucketMinutes: number;
    windowMinutes: number;
    dayAxis: DayAxis | null;
    padL: number;
    padB: number;
    H: number;
    step: number;
  },
): void {
  const { padL, padB, H, step, dayAxis } = o;
  const cols = o.startsMs.length;
  if (!dayAxis) {
    // Sparse x labels at the quartiles — five fit the main-column width without
    // clutter (the old 400px rail only had room for first/middle/last).
    const xIdx = new Set([0, 1, 2, 3, 4].map((q) => Math.round((q * (cols - 1)) / 4)));
    for (const i of xIdx) {
      const lbl = svgEl("text", {
        x: String(padL + i * step + step / 2),
        y: String(H - padB + 12),
        "text-anchor": i === 0 ? "start" : i === cols - 1 ? "end" : "middle",
      });
      lbl.textContent = bucketTimeLabel(new Date(o.startsMs[i]!), o.bucketMinutes, o.windowMinutes);
      svg.append(lbl);
    }
    return;
  }
  for (const d of dayAxis.days) {
    const lbl = svgEl("text", {
      class: "series-dayname",
      x: String(padL + ((d.from + d.to) / 2) * step),
      y: String(H - padB + 12),
      "text-anchor": "middle",
    });
    lbl.textContent = new Date(d.startMs)
      .toLocaleDateString(undefined, { weekday: "short" })
      .toUpperCase();
    svg.append(lbl);
  }
  for (const t of dayAxis.hourTicks) {
    const lbl = svgEl("text", {
      class: "series-hourtick",
      x: String(padL + t.index * step),
      y: String(H - padB + 24),
      "text-anchor": "middle",
    });
    lbl.textContent = String(t.hour).padStart(2, "0");
    svg.append(lbl);
  }
}

/**
 * How much room the "even burn to the reset" caption needs, in viewBox units.
 *
 * Measured in the running dashboard with `getComputedTextLength()` on the real
 * `.series-even-lbl` rule (9.5px): 101.98 units, so 104 leaves ~1 unit of gutter
 * each side. Below that the caption is dropped rather than squeezed — it is
 * centred on its segment, and a segment narrower than the words would push them
 * over the reset seam and the right-axis ticks. Units cancel with
 * `DAY_NAME_MIN_UNITS`' reasoning: `W` is floored at `CHART_MIN_WIDTH`
 * (`chartwidth.ts`) and everything below that scales down together.
 */
const EVEN_BURN_LBL_MIN_UNITS = 104;

/**
 * The cumulative weekly-budget overlay: one line per weekly window, each rising
 * from where that week already stood to where it stands now, on a FIXED 0-100%
 * right axis (the columns keep their own left axis).
 *
 * Three marks per segment, in back-to-front order:
 *   * the even-burn diagonal — `100 × (t − weekStart) ÷ WEEK` — which is where
 *     the line would run if the week were spent at a constant rate;
 *   * the region where cumulative runs ABOVE that diagonal, shaded: time spent
 *     ahead of pace, which is the whole question the gauge answers in words;
 *   * the line itself, solid to the last settled bucket and dimmed/dashed across
 *     the still-filling tail, exactly as the burn line already splits.
 *
 * A ≤7d window can straddle a weekly reset, so each segment is drawn against
 * ITS OWN week: the line drops to 0 at the seam and starts over, and only the
 * current week's segment carries the gauge anchor — `weekSegments` (series.ts)
 * holds the full statement of that anchor and of its clamp.
 *
 * WHICH SEGMENTS ARE JUDGED. The diagonal and the shading are a comparison
 * against an ABSOLUTE position in the week, so they may only be drawn over a
 * curve that is itself absolute. The anchored segment is (the offset puts it
 * where the week really stands) and so is an older week the window happens to
 * open exactly at (it truly starts at 0). A `partial` segment is not: its curve
 * was rebased to 0 because that week's `used %` was never recorded, so a week
 * that ended over budget would read as far under pace. It gets its curve, dimmed
 * — and nothing to measure it against.
 *
 * Both endpoints of a judged segment's diagonal are read at a bucket's END,
 * because the cumulative line at column `i` already includes the whole of bucket
 * `i`; that makes the shaded region exactly the area between the two marks as
 * drawn. The endpoints are then extended half a column each way along that same
 * line, so the diagonal spans the segment's full width instead of stopping short
 * of both edges — and so a ONE-COLUMN segment draws a diagonal rather than a
 * zero-length line. `yR` clamps to 0-100, so a week already over budget — or a
 * gauge reporting over 100 — flattens along the top rather than escaping the
 * plot.
 *
 * Unlike the burn line this draws EVERY column, including a partial oldest
 * bucket (`firstBucketPartial`). That exclusion exists because a short bucket
 * averaged over a full span understates a RATE; a running sum has no such
 * distortion, and the gauge anchor absorbs whatever the edge holds.
 */
export function drawWeeklyPctOverlay(
  svg: SVGElement,
  o: {
    segments: WeekSegment[];
    startsMs: number[];
    bucketMinutes: number;
    lastSettledIdx: number;
    padL: number;
    padR: number;
    padT: number;
    plotH: number;
    W: number;
    step: number;
  },
): void {
  const { padL, padR, padT, plotH, W, step } = o;
  const xAt = (i: number) => padL + i * step + step / 2;
  const yR = (v: number) => padT + plotH - (Math.min(100, Math.max(0, v)) / 100) * plotH;
  const bucketMs = o.bucketMinutes * 60_000;

  for (const t of [25, 50, 75, 100]) {
    const lbl = svgEl("text", {
      class: "series-axis-r",
      x: String(W - padR + 3),
      y: String(yR(t) + 3),
      "text-anchor": "start",
    });
    lbl.textContent = `${t}%`;
    svg.append(lbl);
  }

  o.segments.forEach((seg, gi) => {
    // One wrapper per segment so the de-emphasis multiplies into every mark at
    // once instead of being repeated on six elements.
    const g = svgEl("g");
    if (!seg.anchored) g.setAttribute("opacity", seg.partial ? "0.45" : "0.75");

    if (gi > 0) {
      const x = padL + seg.from * step;
      g.append(
        svgEl("line", {
          class: "series-seam",
          x1: String(x),
          y1: String(padT),
          x2: String(x),
          y2: String(padT + plotH),
        }),
      );
    }

    // A rebased curve carries no comparison — see the docblock. `weekSegments`
    // only ever sets `partial` on an un-anchored segment, so this covers the
    // anchored one without naming it.
    const judged = !seg.partial;
    const evenAtMs = (ms: number) => evenBurnPct(ms, seg.weekStart, seg.weekEnd);
    const evenAt = (i: number) => evenAtMs(o.startsMs[i]! + bucketMs);
    if (judged) {
      g.append(
        svgEl("line", {
          class: "series-even",
          x1: String(padL + seg.from * step),
          y1: String(yR(evenAtMs(o.startsMs[seg.from]! + bucketMs / 2))),
          x2: String(padL + (seg.to + 1) * step),
          y2: String(yR(evenAtMs(o.startsMs[seg.to]! + bucketMs * 1.5))),
        }),
      );
    }

    const top: string[] = [];
    const base: string[] = [];
    let ahead = false;
    for (let i = seg.from; i <= seg.to; i++) {
      const c = seg.cum[i - seg.from]!;
      const e = evenAt(i);
      if (c > e) ahead = true;
      top.push(`${xAt(i).toFixed(1)},${yR(c).toFixed(1)}`);
      base.push(`${xAt(i).toFixed(1)},${yR(Math.min(c, e)).toFixed(1)}`);
    }
    // No zero-area polygon on a week that was never ahead of pace: an empty
    // `<polygon>` is still an element, and one that ever lost its fill rule
    // paints solid black (which is what the stylesheet guard is for).
    if (judged && ahead && top.length > 1)
      g.append(
        svgEl("polygon", {
          class: "series-ahead",
          points: top.concat([...base].reverse()).join(" "),
        }),
      );

    if (top.length === 1) {
      // A ONE-COLUMN segment: the first bucket of every new week, so it is the
      // anchored segment for a whole bucket after each reset. A 2-point polyline
      // draws nothing, which would leave the overlay's whole point invisible —
      // give it a column-wide tick at its level instead.
      const y = yR(seg.cum[0]!).toFixed(1);
      g.append(
        svgEl("line", {
          class:
            seg.from > o.lastSettledIdx ? "series-cum series-cum-filling" : "series-cum",
          x1: String((padL + seg.from * step + step * 0.2).toFixed(1)),
          y1: y,
          x2: String((padL + (seg.to + 1) * step - step * 0.2).toFixed(1)),
          y2: y,
        }),
      );
    } else {
      const solid: string[] = [];
      const tail: string[] = [];
      for (let i = seg.from; i <= seg.to; i++) {
        const s = top[i - seg.from]!;
        if (i <= o.lastSettledIdx) solid.push(s);
        if (i >= o.lastSettledIdx) tail.push(s);
      }
      if (solid.length > 1)
        g.append(svgEl("polyline", { class: "series-cum", points: solid.join(" ") }));
      if (tail.length > 1)
        g.append(
          svgEl("polyline", { class: "series-cum series-cum-filling", points: tail.join(" ") }),
        );
    }

    // One caption, and it belongs to the ANCHORED segment (never "the last one",
    // which is only the same thing while the columns run to now): mid-segment
    // and BELOW the diagonal, the one placement that clears both the curve
    // (cumulative sits above the diagonal whenever the week is ahead of pace)
    // and the right-axis ticks. Early in a week the diagonal runs along the plot
    // floor, where "below" would put the label on top of the x-axis labels — so
    // it flips above the diagonal rather than leaving the plot.
    if (seg.anchored && (seg.to - seg.from + 1) * step >= EVEN_BURN_LBL_MIN_UNITS) {
      const mid = Math.round((seg.from + seg.to) / 2);
      const dy = yR(evenAt(mid));
      const below = dy + 12;
      const lbl = svgEl("text", {
        class: "series-even-lbl",
        x: String(xAt(mid)),
        y: String(
          below <= padT + plotH - 3 ? below : Math.min(padT + plotH - 3, Math.max(padT + 9, dy - 5)),
        ),
        "text-anchor": "middle",
      });
      lbl.textContent = EVEN_BURN_LABEL;
      g.append(lbl);
    }

    svg.append(g);
  });
}
