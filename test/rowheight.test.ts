// The draggable row height: the clamp, the stored value, and what the layout
// looks like with and without the divider.
//
// The drag itself is a pointer gesture, driven for real in headless Chrome over
// CDP (see the PR) rather than simulated here — happy-dom has no pointer capture
// and no layout, so a "drag" in this file would prove nothing about either. What
// it pins is the part around the gesture that fails silently, and it is the same
// list `split.test.ts` pins for the other axis:
//
//   * A STORED HEIGHT IS UNTRUSTED INPUT. It survives a build, so a value
//     written under wider stops (or edited in devtools, or corrupted to "")
//     must not lay the row out at a height the current layout cannot show.
//   * ATTACH IS IDEMPOTENT. `renderRoute` and `repaintLive` both touch this row;
//     a second handle would be a second 16px band and a second thing to drag.
//   * THE DIVIDER GOES AFTER THE ROW, not in it. Inside a two-column grid it
//     would be a third item — an implicit second row, 16px of handle under LIVE
//     and nothing under the chart.
//   * APPLYING A HEIGHT TELLS THE CHART. This is the one that was missing, and
//     the defect it would have caught shipped through a full review: a shorter
//     row moves no box, so no ResizeObserver fires, so the chart only caught up
//     at the next 60s refresh — every shrinking drag was a no-op on screen.
//
// HAPPY-DOM IS REGISTERED HERE and unregistered in `afterAll`, the contract
// `webclient.test.ts` documents.

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

import {
  applyRowHeight,
  attachRowResizer,
  clampRowHeight,
  isRowResizing,
  readRowHeight,
  ROW_TOP_HEIGHT,
  ROW_TOP_HEIGHT_KEY,
  ROW_TOP_MAX,
  ROW_TOP_MIN,
  rowHeightNow,
  SERIES_PANEL_CHROME_HEIGHT,
} from "../src/rowheight";
import { CHART_FILL_MIN_HEIGHT, fillRefitCount, observeChartWidth } from "../src/chartwidth";

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost:8787/" });
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});
afterEach(() => {
  localStorage.clear();
  document.body.replaceChildren();
});

/** The overview's layout: the top row, then the limits panel under it. */
function layout(): { layout: HTMLElement; row: HTMLElement } {
  const el = document.createElement("div");
  el.className = "layout";
  const row = document.createElement("div");
  row.className = "row-top";
  for (const cls of ["panel live-panel", "panel"]) {
    const p = document.createElement("div");
    p.className = cls;
    row.append(p);
  }
  const limits = document.createElement("div");
  limits.className = "panel limits-panel";
  el.append(row, limits);
  document.body.append(el);
  return { layout: el, row };
}

const handles = (el: HTMLElement) => el.querySelectorAll(".row-handle").length;

describe("clampRowHeight", () => {
  test("holds the stops and rounds to a whole pixel", () => {
    expect(clampRowHeight(612.4)).toBe(612);
    expect(clampRowHeight(0)).toBe(ROW_TOP_MIN);
    expect(clampRowHeight(4000)).toBe(ROW_TOP_MAX);
  });

  test("a value that is not a number is the default, not NaN", () => {
    // It reaches CSS as `height: NaNpx`, which the row ignores — leaving a row
    // laid out by nothing at all while the divider claims a position.
    expect(clampRowHeight(Number.NaN)).toBe(ROW_TOP_HEIGHT);
    expect(clampRowHeight(Number.POSITIVE_INFINITY)).toBe(ROW_TOP_HEIGHT);
  });

  test("the floor leaves the by-model panel room for its own contents", () => {
    // THE REASON ROW_TOP_MIN IS WHAT IT IS. The chart cannot go under
    // CHART_FILL_MIN_HEIGHT and the text around it is SERIES_PANEL_CHROME_HEIGHT,
    // so a row shorter than their sum is a panel whose content does not fit and
    // spills past its own border — the chart has nothing left to give back.
    expect(ROW_TOP_MIN).toBeGreaterThanOrEqual(CHART_FILL_MIN_HEIGHT + SERIES_PANEL_CHROME_HEIGHT);
  });
});

describe("readRowHeight", () => {
  test("nothing stored is the default", () => {
    expect(readRowHeight()).toBe(ROW_TOP_HEIGHT);
  });

  test("a stored height comes back", () => {
    localStorage.setItem(ROW_TOP_HEIGHT_KEY, "640");
    expect(readRowHeight()).toBe(640);
  });

  test("junk and hostile values fall back rather than laying the row out", () => {
    for (const raw of ["", "   ", "abc", "NaN", "Infinity", "-1e400"]) {
      localStorage.setItem(ROW_TOP_HEIGHT_KEY, raw);
      expect(readRowHeight()).toBe(ROW_TOP_HEIGHT);
    }
  });

  test("a height stored under wider stops is re-clamped on the way out", () => {
    // Not just on the way in: the stops are a layout decision that may tighten,
    // and this value outlives the build that wrote it.
    localStorage.setItem(ROW_TOP_HEIGHT_KEY, "2000");
    expect(readRowHeight()).toBe(ROW_TOP_MAX);
    localStorage.setItem(ROW_TOP_HEIGHT_KEY, "40");
    expect(readRowHeight()).toBe(ROW_TOP_MIN);
  });
});

describe("applyRowHeight", () => {
  test("writes the custom property the sheet reads, clamped", () => {
    const { row } = layout();
    expect(applyRowHeight(row, 600)).toBe(600);
    expect(row.style.getPropertyValue("--row-top-h")).toBe("600px");
    expect(applyRowHeight(row, 9000)).toBe(ROW_TOP_MAX);
    expect(row.style.getPropertyValue("--row-top-h")).toBe(`${ROW_TOP_MAX}px`);
  });

  test("publishes the position on the divider for a screen reader", () => {
    const { row } = layout();
    attachRowResizer(row);
    applyRowHeight(row, 520);
    const handle = row.nextElementSibling!;
    expect(handle.getAttribute("role")).toBe("separator");
    expect(handle.getAttribute("aria-orientation")).toBe("horizontal");
    expect(handle.getAttribute("aria-valuenow")).toBe("520");
    expect(handle.getAttribute("aria-valuemin")).toBe(String(ROW_TOP_MIN));
    expect(handle.getAttribute("aria-valuemax")).toBe(String(ROW_TOP_MAX));
  });
});

describe("attachRowResizer", () => {
  test("puts one divider directly after the row", () => {
    const { layout: l, row } = layout();
    attachRowResizer(row);
    expect(handles(l)).toBe(1);
    expect(row.nextElementSibling?.className).toBe("row-handle");
    // ...and the limits panel is still under it, not over it.
    expect(row.nextElementSibling?.nextElementSibling?.classList.contains("limits-panel")).toBe(true);
    expect(row.classList.contains("is-row-sized")).toBe(true);
  });

  test("restores the stored height", () => {
    const { row } = layout();
    localStorage.setItem(ROW_TOP_HEIGHT_KEY, "700");
    attachRowResizer(row);
    expect(row.style.getPropertyValue("--row-top-h")).toBe("700px");
    expect(row.nextElementSibling?.getAttribute("aria-valuenow")).toBe("700");
  });

  test("a second call moves the divider rather than adding one", () => {
    const { layout: l, row } = layout();
    attachRowResizer(row);
    attachRowResizer(row);
    expect(handles(l)).toBe(1);
  });

  test("the divider is not inside the row", () => {
    // In the row it would be a third grid item in a two-column template.
    const { row } = layout();
    attachRowResizer(row);
    expect(row.querySelectorAll(".row-handle").length).toBe(0);
  });
});

describe("rowHeightNow", () => {
  test("answers what the row is LAID OUT at, not what was stored", () => {
    // The distinction the chart depends on: `localStorage` is written once, at
    // `pointerup`, so mid-drag the stored height is where the reader started.
    // A fill that asked the stored value was told nothing had changed and
    // cancelled the relayout it had queued.
    const { row } = layout();
    localStorage.setItem(ROW_TOP_HEIGHT_KEY, "460");
    attachRowResizer(row);
    applyRowHeight(row, 700); // as a pointermove does: no write to storage
    expect(localStorage.getItem(ROW_TOP_HEIGHT_KEY)).toBe("460");
    expect(readRowHeight()).toBe(460);
    expect(rowHeightNow()).toBe(700);
  });

  test("falls back to the stored height when no row is laid out", () => {
    localStorage.setItem(ROW_TOP_HEIGHT_KEY, "620");
    expect(rowHeightNow()).toBe(620);
  });
});

describe("applyRowHeight tells the charts", () => {
  test("a filling chart is re-fitted, since no box moved to wake its observer", async () => {
    // THE BLOCKER THIS FILE DID NOT CATCH THE FIRST TIME. With the row a
    // `min-height` and the panel fitted to it exactly, a SHORTER row resizes
    // nothing — the panel's content is unchanged and the row's tallest child is
    // that panel — so a ResizeObserver never fires and the chart never shrinks.
    // Every shrinking drag was a no-op on screen until the next 60s refresh
    // rebuilt the page. The drag has to say so, and this is that call.
    const { row } = layout();
    attachRowResizer(row);
    const panel = row.querySelector<HTMLElement>(".panel:not(.live-panel)")!;
    const chart = document.createElement("div");
    panel.append(chart);

    // happy-dom has no ResizeObserver and `observeChartWidth` returns early
    // without one. This stub keeps the callback so the test can deliver the
    // panel's first measurement by hand — the only part of the browser this
    // needs, and the part that would otherwise make the registration untestable.
    let deliver: ((entries: unknown[]) => void) | null = null;
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      constructor(cb: (entries: unknown[]) => void) {
        deliver = cb;
      }
      observe() {}
      disconnect() {}
    };
    try {
      // A tall row, and a chart already drawn to fit it — the state a reader is
      // in when they reach for the divider to make the row SHORTER again.
      applyRowHeight(row, 800);
      const relayouts: [number, number][] = [];
      observeChartWidth(panel, 884, (w, h) => relayouts.push([w, h]), {
        chart,
        drawnAt: 640,
        to: () => rowHeightNow(),
      });
      // The panel's first measurement, which by contract is undebounced. It
      // agrees with what the panel is drawn at, so nothing is rebuilt — and the
      // registration survives, which is the state the drag then acts on.
      deliver!([{ target: panel, contentRect: { width: 884 } }]);
      expect(relayouts).toEqual([]);

      applyRowHeight(row, 400);
      // Debounced — a drag is ~100 of these and must not be 100 rebuilds.
      expect(relayouts).toEqual([]);
      await new Promise((r) => setTimeout(r, 250));
      expect(relayouts.length).toBe(1);
      // Shrunk, off the row's LAID-OUT 400 rather than the stored height.
      expect(relayouts[0]![1]).toBeLessThan(640);
    } finally {
      delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    }
  });

  test("...even for a panel that was DETACHED when it registered", async () => {
    // THE ORDER THE REAL PAGE USES, and the reason the test above cannot stand
    // alone: `renderRoute` builds the whole layout — panel registered, chart
    // observed — and inserts it at the end, and the first thing it does with the
    // new row is `attachRowResizer`, which applies the stored height and so
    // re-fits while everything is still detached. A prune at that moment (which
    // is where one was first written, twice) deletes the registration of the
    // panel about to go on screen, and every shrinking drag silently does
    // nothing again. Mutation-checked: moving the prune into
    // `refitFillingCharts` leaves the whole suite green WITHOUT this test.
    // `renderRoute`'s own order, and every step of it matters: a layout that is
    // NOT in the document, a row inside it, the panel registered, the divider
    // attached and the stored height applied — and only then the insert.
    const detachedLayout = document.createElement("div");
    detachedLayout.className = "layout";
    const detachedRow = document.createElement("div");
    detachedRow.className = "row-top";
    const panel = document.createElement("div");
    panel.className = "panel";
    const chart = document.createElement("div");
    panel.append(chart);
    detachedRow.append(panel);
    detachedLayout.append(detachedRow);

    let deliver: ((entries: unknown[]) => void) | null = null;
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      constructor(cb: (entries: unknown[]) => void) {
        deliver = cb;
      }
      observe() {}
      disconnect() {}
    };
    try {
      const relayouts: number[] = [];
      // Registered while the row is in no document at all.
      observeChartWidth(panel, 884, (_w, h) => relayouts.push(h), {
        chart,
        drawnAt: 640,
        to: () => rowHeightNow(),
      });
      // STILL DETACHED: the divider goes on and the stored height is applied,
      // which re-fits. A prune here sees a disconnected panel and deletes the
      // registration of the one about to go on screen.
      attachRowResizer(detachedRow);
      applyRowHeight(detachedRow, 800);
      // ...and only now the insert, as `app.replaceChildren` does.
      document.body.append(detachedLayout);
      // A first measurement that agrees with what the chart is drawn at (800 of
      // row, capped at the rendered ceiling, is the 640 it has), so nothing is
      // rebuilt and the registration is still the one made while detached.
      deliver!([{ target: panel, contentRect: { width: 884 } }]);
      expect(relayouts).toEqual([]);

      applyRowHeight(detachedRow, 400);
      await new Promise((r) => setTimeout(r, 250));
      expect(relayouts.length).toBe(1);
      expect(relayouts[0]!).toBeLessThan(640);
    } finally {
      delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    }
  });

  test("a dead panel's registration is dropped when the next one registers", async () => {
    // The other half, and the leak it replaced: nothing in `webclient.ts` tells
    // this module that a panel has been thrown away — `renderRoute` ends in
    // `app.replaceChildren`, which detaches the whole layout silently. Measured
    // before the prune: one entry and ~5,300 retained DOM nodes per 60s refresh.
    // Mutation-checked, like the test above: deleting the prune leaves the suite
    // green without this.
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    try {
      const before = fillRefitCount();
      const first = document.createElement("div");
      const chart1 = document.createElement("div");
      first.append(chart1);
      document.body.append(first);
      observeChartWidth(first, 884, () => {}, { chart: chart1, drawnAt: 306, to: () => 460 });
      expect(fillRefitCount()).toBe(before + 1);

      // The render that replaces it: the old panel leaves the document, the new
      // one registers. Two live registrations would be a leak of one layout per
      // render, and it is the REGISTRATION that has to notice, because nothing
      // else on this page ever will.
      first.remove();
      const second = document.createElement("div");
      const chart2 = document.createElement("div");
      second.append(chart2);
      document.body.append(second);
      observeChartWidth(second, 884, () => {}, { chart: chart2, drawnAt: 306, to: () => 460 });
      expect(fillRefitCount()).toBe(before + 1);
    } finally {
      delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    }
  });
});

describe("isRowResizing", () => {
  test("is false with no divider, and true only while one is dragging", () => {
    const { row } = layout();
    expect(isRowResizing()).toBe(false);
    attachRowResizer(row);
    expect(isRowResizing()).toBe(false);
    // What `pointerdown` sets. The 60s refresh reads this off the DOM rather
    // than a module flag, so that a row the refresh already replaced cannot
    // leave the page believing a drag is still in flight.
    row.nextElementSibling!.classList.add("dragging");
    expect(isRowResizing()).toBe(true);
    row.nextElementSibling!.remove();
    expect(isRowResizing()).toBe(false);
  });
});
