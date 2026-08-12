// The by-model chart's HEIGHT: the fill that sizes it to the box its row holds
// open, its stops, and the estimate the first paint uses before there is a panel
// to measure.
//
// WHAT THIS FILE IS FOR, and it is one property rather than a list of numbers:
// the fill feeds a ResizeObserver whose callback REPLACES the panel it just
// measured, so a fill that does not settle is an infinite rebuild loop on a live
// page — the failure `chartWidth`'s idempotence note exists to prevent, arriving
// on the other axis. Most of what follows is that argument, checked at both
// stops, under a grown chrome, and twice in a row.
//
// HOW MUCH OF THIS IS REAL. happy-dom lays nothing out, so the panel below is a
// fixture whose children report the heights the live page reported, and every
// number in it came from a CDP measurement of the running dashboard (see the
// PR). That makes this file a test of the ARITHMETIC — which boxes and which
// margins are summed, and whether the result settles — and not of the
// measurement. The measurement is checked by loading the page.
//
// The two models this replaced are worth knowing about, because both looked
// right and neither was: `clientHeight - scrollHeight` is never positive (the
// spec floors the second at the first), and `offsetHeight - chartHeight` reads
// the grid's STRETCH as chrome exactly when the panel has room to grow. See
// `panelChromeHeight` in chartwidth.ts.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

import {
  CHART_FILL_MAX_HEIGHT,
  CHART_FILL_MIN_HEIGHT,
  chartFillHeight,
  clampChartHeight,
} from "../src/chartwidth";
import { ROW_TOP_HEIGHT, SERIES_PANEL_CHROME_HEIGHT, seriesChartHeight } from "../src/rowheight";

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost:8787/" });
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

/** A child of known height and margins — happy-dom lays nothing out itself. */
function child(height: number, marginTop = 0, marginBottom = 0): HTMLElement {
  const el = document.createElement("div");
  el.style.marginTop = `${marginTop}px`;
  el.style.marginBottom = `${marginBottom}px`;
  Object.defineProperty(el, "getBoundingClientRect", {
    value: () => ({ height }) as DOMRect,
    configurable: true,
  });
  return el;
}

/**
 * The by-model panel as the browser reports it: 16px of padding and a 1px border
 * (`.panel` in styles.ts), the four text blocks around the chart at the heights
 * measured on the live page, and the chart itself.
 *
 * The panel's own box is NOT part of the arithmetic under test — the whole point
 * of `panelChromeHeight` is that it does not read it — so `offsetHeight` and
 * `clientHeight` here carry only the border and the padding.
 *
 * `scale` IS THE HALF THAT WAS MISSING and the reason this fixture reports two
 * different heights for one chart. Below `CHART_MIN_WIDTH` the SVG is drawn at
 * 720 units and held to `max-width: 100%`, so what the reader gets is the
 * viewBox height times the column's share of 720 — 0.9 at a 1440px window, 0.67
 * at 1101. A fixture that only ever modelled scale 1 passed while the live page
 * left 28-95px of the fill unspent.
 */
function seriesPanel(
  chartHeight: number,
  scale = 1,
): { panel: HTMLElement; chart: HTMLElement } {
  const panel = document.createElement("div");
  panel.style.paddingTop = "16px";
  panel.style.paddingBottom = "16px";
  Object.defineProperty(panel, "clientHeight", { value: 32, configurable: true });
  Object.defineProperty(panel, "offsetHeight", { value: 34, configurable: true });
  const chart = child(chartHeight * scale);
  // IN THE DOCUMENT, because `getComputedStyle` on a detached element answers ""
  // for every property in happy-dom — a panel built here and left detached
  // measures every margin as 0 and the test passes against arithmetic the real
  // page never runs.
  document.body.append(panel);
  panel.append(
    child(22, 0, 8), // .series-head
    child(18, 0, 14), // the model legend
    child(15, 0, 2), // .series-readout, reserved even while empty
    chart,
    child(33, 8, 0), // .series-note
  );
  return { panel, chart };
}

/** What `seriesPanel` above adds up to: 34 of frame, 125 of text and margins. */
const MEASURED_CHROME = 154;

describe("clampChartHeight", () => {
  test("holds the stops and FLOORS to a whole pixel", () => {
    // Floors rather than rounds, and the direction is the point: a chart is
    // being fitted INTO a box, so half a pixel rounded up is a panel a pixel
    // taller than the row it was fitted to. Measured at three of the swept
    // widths before this was a floor.
    expect(clampChartHeight(318.4)).toBe(318);
    expect(clampChartHeight(318.9)).toBe(318);
    expect(clampChartHeight(10)).toBe(CHART_FILL_MIN_HEIGHT);
    // THE CEILING HERE IS THE VIEWBOX ONE, four times the rendered ceiling,
    // because a downscaled column needs a taller viewBox to render the same
    // number of pixels. The rendered ceiling is applied by `chartFillHeight`
    // before it divides, and is checked in its own test below.
    expect(clampChartHeight(20_000)).toBe(CHART_FILL_MAX_HEIGHT * 4);
    expect(clampChartHeight(700)).toBe(700);
  });

  test("a value that is not a number is the floor, not NaN", () => {
    // The height arrives from a caller's arithmetic on a measured box; one
    // undefined measurement upstream would otherwise reach the viewBox as
    // "0 0 884 NaN" and the chart would not render at all.
    expect(clampChartHeight(Number.NaN)).toBe(CHART_FILL_MIN_HEIGHT);
    expect(clampChartHeight(Number.POSITIVE_INFINITY)).toBe(CHART_FILL_MIN_HEIGHT);
  });

  test("is idempotent — half the loop-safety argument", () => {
    for (const h of [0, 219, 220, 318, 640, 641, 2000]) {
      expect(clampChartHeight(clampChartHeight(h))).toBe(clampChartHeight(h));
    }
  });
});

describe("chartFillHeight", () => {
  test("gives the chart what the row is holding open, less the chrome", () => {
    // The shipped overview at 1900x1000: a 460px row around a 220px chart.
    const { panel, chart } = seriesPanel(220);
    expect(chartFillHeight(panel, chart, 460, 220)).toBe(460 - MEASURED_CHROME);
  });

  test("settles at once — the filled chart asks for the same height again", () => {
    const { panel, chart } = seriesPanel(220);
    const first = chartFillHeight(panel, chart, 460, 220);
    // Redrawn at `first`, everything around the chart is exactly as tall as it
    // was, so the answer does not move. THIS is the property the observer
    // depends on: one rebuild, not a rebuild per measurement forever.
    const redrawn = seriesPanel(first);
    expect(chartFillHeight(redrawn.panel, redrawn.chart, 460, first)).toBe(first);
  });

  test("the answer does not depend on the height the chart is drawn at", () => {
    // The stretch trap, pinned: on the real page the panel's own box is the
    // ROW's height whenever the content is shorter, so any arithmetic that read
    // it would report a chart that is already the right size and never grow one.
    for (const drawn of [220, 301, 640]) {
      const { panel, chart } = seriesPanel(drawn);
      expect(chartFillHeight(panel, chart, 460, drawn)).toBe(460 - MEASURED_CHROME);
    }
  });

  test("takes height back when the chrome grows", () => {
    // A caption that wrapped to a third line at a narrow split: 16px more text
    // around the chart is 16px less chart, and the panel still fits its row.
    const { panel, chart } = seriesPanel(301);
    panel.append(child(16));
    expect(chartFillHeight(panel, chart, 460, 301)).toBe(460 - MEASURED_CHROME - 16);
  });

  test("never goes under the floor, however little room the row leaves", () => {
    const { panel, chart } = seriesPanel(301);
    expect(chartFillHeight(panel, chart, 200, 301)).toBe(CHART_FILL_MIN_HEIGHT);
  });

  test("settles at the ceiling too, where height is left unspent on purpose", () => {
    // Dragged tall, or expanded on a big display: the fill wants ~840 and gets
    // 640, so ~200px goes unspent. A stop that is not idempotent under unspent
    // height is exactly the rebuild loop this file's header warns about, so the
    // clamp must map the bigger number back onto the same stop.
    const { panel, chart } = seriesPanel(400);
    const first = chartFillHeight(panel, chart, 1000, 400);
    expect(first).toBe(CHART_FILL_MAX_HEIGHT);
    const redrawn = seriesPanel(first);
    expect(chartFillHeight(redrawn.panel, redrawn.chart, 1000, first)).toBe(first);
  });

  test("asks for MORE viewBox when the browser is scaling the chart down", () => {
    // THE DEFECT THIS FILE MISSED THE FIRST TIME. In a column narrower than
    // CHART_MIN_WIDTH the SVG is a 720-unit viewBox held to `max-width: 100%`,
    // so `height: auto` renders it short by the same factor — at a 1440px
    // window, 0.908. Asking for the 306 that fits leaves 28px of the panel
    // empty; asking for 306/0.908 = 337 fills it.
    const drawn = 306;
    const { panel, chart } = seriesPanel(drawn, 0.908);
    const room = 460 - MEASURED_CHROME;
    const next = chartFillHeight(panel, chart, 460, drawn);
    expect(next).toBe(Math.floor(room / 0.908));
    // And what the reader actually gets back is the room, to within the pixel
    // the floor gives up — which is the assertion the old fixture could not make
    // at all, because it had no notion of a rendered height.
    expect(next * 0.908).toBeGreaterThan(room - 1);
    expect(next * 0.908).toBeLessThanOrEqual(room);
  });

  test("the scaled answer settles too", () => {
    // The scale comes from the WIDTHS, so it survives the rebuild unchanged and
    // the second measurement returns the first one's answer.
    const start = seriesPanel(306, 0.67);
    const first = chartFillHeight(start.panel, start.chart, 460, 306);
    const again = seriesPanel(first, 0.67);
    expect(chartFillHeight(again.panel, again.chart, 460, first)).toBe(first);
  });

  test("an unrendered chart is treated as unscaled rather than divided by zero", () => {
    // Detached, or an ancestor still display:none: the rect is 0 and a scale of
    // 0 would send the viewBox to Infinity.
    const { panel, chart } = seriesPanel(306, 0);
    expect(chartFillHeight(panel, chart, 460, 306)).toBe(460 - MEASURED_CHROME);
  });

  test("the ceiling is on what the READER sees, not on the viewBox", () => {
    // Applied to the viewBox — where it was first written — the cap bites at
    // `640 * scale` on screen. Measured: a 1101px window with the split at its
    // clamp drew a 200px chart and left 48.8px of the panel empty at the DEFAULT
    // row height, because the viewBox had reached 640 while the reader's chart
    // was a third of that. Here a half-scale chart with 500px of room gets a
    // 1000-unit viewBox, which renders as the 500 it was asked for.
    const { panel, chart } = seriesPanel(400, 0.5);
    expect(chartFillHeight(panel, chart, 500 + MEASURED_CHROME, 400)).toBe(1000);
    // ...and the rendered ceiling still holds: 900px of room at half scale is
    // 640 rendered, so 1280 units, not 1800.
    const big = seriesPanel(400, 0.5);
    expect(chartFillHeight(big.panel, big.chart, 900 + MEASURED_CHROME, 400)).toBe(
      CHART_FILL_MAX_HEIGHT * 2,
    );
  });
});

describe("seriesChartHeight", () => {
  test("the default row leaves the chart exactly what the fill would measure", () => {
    // The estimate and the measurement must agree, or the first paint is
    // corrected — and the panel rebuilt — on every render and every 60s refresh.
    // This is that agreement, checked rather than assumed: the constant on the
    // left is what the render path uses before it can measure anything, and the
    // panel on the right is what the browser reported.
    const { panel, chart } = seriesPanel(220);
    expect(seriesChartHeight()).toBe(chartFillHeight(panel, chart, ROW_TOP_HEIGHT, 220));
    expect(seriesChartHeight()).toBe(ROW_TOP_HEIGHT - SERIES_PANEL_CHROME_HEIGHT);
    expect(seriesChartHeight()).toBe(306);
  });

  test("a dragged row moves the chart with it, inside the same stops", () => {
    expect(seriesChartHeight(600)).toBe(600 - SERIES_PANEL_CHROME_HEIGHT);
    expect(seriesChartHeight(300)).toBe(CHART_FILL_MIN_HEIGHT);
    // The RENDERED ceiling, because an estimate has measured no scale yet and
    // the only one it can assume is 1.
    expect(seriesChartHeight(2000)).toBe(CHART_FILL_MAX_HEIGHT);
  });
});
