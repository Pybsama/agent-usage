// How tall the overview's top row is, how much of that the by-model chart gets,
// and the divider that lets the reader change it — the vertical counterpart to
// `split.ts`, which owns the same row's horizontal ratio.
//
// THE TWO DIVIDERS ARE THE SAME SHAPE TWICE, deliberately: pointer events with
// capture, one write to `pref.ts` per settled gesture, double-click to reset,
// arrow keys for a fine step, a `role="separator"` that publishes where it is,
// and nothing at all below 1100px where the row is a stack. What they do not
// share is the VALUE. A ratio has no units and clamps to fractions of a row; a
// height is in px and clamps to what the two panels can actually show. One
// abstraction over both would be parameterised by axis, units, stops, CSS
// property, key pair and ARIA orientation — which is the whole of both files.
//
// The arithmetic half of this module reads no page state and touches no DOM, so
// the render path can call it before anything is inserted and a test can call it
// with no document at all.

import { CHART_FILL_MAX_HEIGHT, clampChartHeight, refitFillingCharts } from "./chartwidth";
import { el } from "./liveview";
import { readPref, writePref } from "./pref";

/**
 * The top row's height in CSS px when the reader has not said otherwise.
 *
 * SPELLED TWICE, here and as the `--row-top-h` fallback in `styles.ts`'s
 * `.row-top` rule, for the same reason `SPLIT_HANDLE_PX` is: the sheet is a
 * template literal written as literal CSS and cannot import a number. The two
 * must agree — this one is what the chart's first-paint estimate is computed
 * from, and the sheet's is what the row is laid out at when nothing is stored,
 * so a disagreement is not a wrong layout but a rebuild of the panel on every
 * render and every 60s refresh.
 *
 * 460 is what the row already reached whenever LIVE had anything to say (it was
 * the live panel's `max-height`, and the panel is over it at two sessions), so
 * on a busy page this changed nothing; see the `.row-top` comment for the +40px
 * a quiet page pays.
 */
export const ROW_TOP_HEIGHT = 460;

/**
 * How short the row may be dragged.
 *
 * NOT A TASTE FIGURE. Under it the by-model panel cannot hold its own contents:
 * the chart's floor is `CHART_FILL_MIN_HEIGHT` (220) and the text around it is
 * `SERIES_PANEL_CHROME_HEIGHT` (154), so at 374 the panel is exactly full and
 * anything below that is a panel overflowing its row — the chart cannot yield
 * further, so the overflow lands as content spilling past the panel's border.
 * 380 is that sum plus a few px for the caption line the narrow splits add.
 *
 * The live panel has no equivalent floor and is not getting one, for the reason
 * `split.ts` states at length about the horizontal stops: it scrolls, and a
 * short scroller is a legible thing to have dragged yourself to. Double-click
 * resets.
 */
export const ROW_TOP_MIN = 380;
/**
 * How tall. The row sets where everything below it starts, so the ceiling is
 * about the rest of the page rather than about this row: at 900 a 1080p display
 * has the limits block just below the fold and a 1440-tall one still shows it.
 * The chart stops growing before this anyway (`CHART_FILL_MAX_HEIGHT` + chrome
 * is 794): past that point the drag buys LIVE more room and buys the by-model
 * panel blank space under its caption — 86px of it at a 880px row, measured.
 * Said both ways round because only one of them is what the reader wanted.
 */
export const ROW_TOP_MAX = 900;
/** Arrow-key step in px — a nudge, and ~26 presses end to end. */
const ROW_STEP = 20;

/** The `localStorage` key, in `pref.ts`'s namespace. */
export const ROW_TOP_HEIGHT_KEY = "rowTopHeight";

/**
 * A height the row can actually be laid out at: finite, inside the stops, and
 * whole (a fractional `height` is a fractional panel, and the chart's own
 * arithmetic rounds anyway).
 */
export function clampRowHeight(px: number): number {
  if (!Number.isFinite(px)) return ROW_TOP_HEIGHT;
  return Math.min(ROW_TOP_MAX, Math.max(ROW_TOP_MIN, Math.round(px)));
}

/**
 * The stored row height, or the default.
 *
 * Clamped on the way OUT as well as on the way in, exactly as `readSplit` is:
 * the stops are a layout decision that may tighten later, and a reader who
 * dragged to 1200 under an older build must not keep a row the current layout
 * has stopped supporting.
 */
export function readRowHeight(): number {
  const raw = readPref(ROW_TOP_HEIGHT_KEY);
  if (raw === null) return ROW_TOP_HEIGHT;
  const n = Number(raw);
  // Number("") is 0 and Number("abc") is NaN; both mean "nothing usable stored".
  return raw.trim() === "" || !Number.isFinite(n) ? ROW_TOP_HEIGHT : clampRowHeight(n);
}

/**
 * Everything in the by-model panel that is NOT the chart, in CSS px: the panel's
 * own padding and border, the head, the legend, the reserved hover readout, the
 * caption under the plot, and the margins between them.
 *
 * MEASURED, 1900x1000 desktop, headless Chrome over CDP: 1px of border and 16px
 * of padding twice over, then the head (22 + 8), the legend (18 + 14), the
 * reserved hover readout (15 + 2) and the caption (8 + 33) — 154, and the
 * panel's own box agrees to the pixel once the chart is a block (styles.ts).
 *
 * NOT MEASURED OFF THE SLACK, which is how this constant was first written and
 * why it was 17px wrong: "the panel is 460 and the caption ends 98px above its
 * bottom edge" counts the panel's own 16px of bottom padding and 1px of border
 * as room the chart could have had, and a chart 17px too tall makes the panel
 * overflow the row it was supposed to fit.
 *
 * AN ESTIMATE, AND ONLY AN ESTIMATE. It moves when the text around the chart
 * wraps — a narrow column takes the caption to a third line — and the wrapping
 * depends on a measurement nobody has yet at the time this is used. Being wrong
 * costs one rebuild, at the panel's first measurement, where `chartFillHeight`
 * measures the real chrome and corrects it. Being wrong is therefore not a
 * wrong chart; it is the same estimate-then-correct contract `chartWidth` runs
 * on.
 */
export const SERIES_PANEL_CHROME_HEIGHT = 154;

/**
 * How tall to draw the by-model chart in a top row of `rowHeight` — the
 * first-paint guess, before the panel exists to be measured.
 */
export function seriesChartHeight(rowHeight: number = ROW_TOP_HEIGHT): number {
  // The rendered ceiling applies here as well as in `chartFillHeight`, and at a
  // first paint the two are the same number: nothing has been measured yet, so
  // the only scale this can assume is 1. If the panel turns out to be in a
  // downscaled column, the measurement corrects it upward.
  return clampChartHeight(
    Math.min(rowHeight - SERIES_PANEL_CHROME_HEIGHT, CHART_FILL_MAX_HEIGHT),
  );
}

/**
 * The divider's own height in px — the hit area. It REPLACES the row's 16px
 * bottom margin (the CSS zeroes it), so the page's vertical rhythm is unchanged
 * whether the row has a divider or not. Same trade, and the same number, as
 * `SPLIT_HANDLE_PX`; the sheet spells its own copy and carries a pointer back.
 */
export const ROW_HANDLE_PX = 16;

/**
 * Paint `px` onto the row and answer what it was actually laid out at.
 *
 * The single clamp site for the write path — callers pass a raw drag position
 * and take the clamped number back, rather than clamping and then handing the
 * result to something that clamps again.
 */
export function applyRowHeight(row: HTMLElement, px: number): number {
  const h = clampRowHeight(px);
  row.style.setProperty("--row-top-h", `${h}px`);
  // A focusable `role="separator"` is a value widget: without this a screen
  // reader announces a separator and no position at all.
  rowHandle(row)?.setAttribute("aria-valuenow", String(h));
  // AND TELL THE CHART, because nothing else can. The row is a `min-height` and
  // the by-model panel is fitted to it exactly, so a SHORTER row moves no box at
  // all — not the panel's, whose content is unchanged, and not the row's, whose
  // tallest child is that panel. No ResizeObserver anywhere fires. Measured
  // before this call existed: every shrinking drag was a no-op until the next
  // 60s refresh rebuilt the page, which then jumped by the whole accumulated
  // delta. Each panel debounces, so a gesture is one rebuild and not a hundred.
  refitFillingCharts();
  return h;
}

/** The divider belonging to `row`, which sits AFTER it rather than inside it. */
function rowHandle(row: HTMLElement): HTMLElement | null {
  const next = row.nextElementSibling;
  return next?.classList.contains("row-handle") ? (next as HTMLElement) : null;
}

/**
 * Give `row` a divider along its bottom edge, restoring the stored height.
 *
 * Idempotent for the same reason `attachSplitter` is: `repaintLive` puts the
 * live panel back into the row without a full render, and a second call must
 * move the existing divider rather than add another one.
 *
 * BELOW THE ROW, NOT INSIDE IT. Inside, it would be a third grid item in a
 * two-column row — an implicit second grid row under one of the panels, 16px of
 * handle under LIVE and nothing under the chart.
 */
export function attachRowResizer(row: HTMLElement): void {
  const handle = rowHandle(row) ?? makeRowHandle(row);
  row.after(handle);
  row.classList.add("is-row-sized");
  // AFTER the insert, because `applyRowHeight` publishes the position on it.
  applyRowHeight(row, readRowHeight());
}

// THERE IS NO `detachRowResizer`, and its absence is deliberate rather than an
// omission — `split.ts` has one because a row that loses a panel has no ratio
// left to drag, and the collapse rule needs to see an only child. Nothing
// analogous happens here: the row is the same element with one panel or two, so
// the only path that would ever call a detach is a full `renderRoute`, which
// throws the row away and builds a new one. A detach written "for symmetry"
// would have been dead code with a test asserting a contract nobody has.

/**
 * Is a row divider under the reader's finger right now?
 *
 * Asked by the 60s overview refresh, which ends in a `renderRoute` that would
 * replace the very element holding the pointer capture — the same hazard, and
 * the same answer, as `isSplitDragging`. Read off the DOM rather than a module
 * flag because the handle is the thing that gets replaced: a flag would survive
 * a row the refresh had already thrown away, and stay true forever.
 */
export function isRowResizing(): boolean {
  return document.querySelector(".row-handle.dragging") !== null;
}

function makeRowHandle(row: HTMLElement): HTMLElement {
  const handle = el("div", {
    class: "row-handle",
    role: "separator",
    "aria-orientation": "horizontal",
    "aria-label": "Row height",
    "aria-valuemin": String(ROW_TOP_MIN),
    "aria-valuemax": String(ROW_TOP_MAX),
    tabindex: "0",
    title: "Drag to resize · double-click to reset",
  });

  /** Persist what the row is laid out at. Called on a settled gesture, not per move. */
  const persist = () => writePref(ROW_TOP_HEIGHT_KEY, String(currentRowHeight(row)));

  // Pointer events with capture, for the reasons `split.ts` gives: one code path
  // for trackpad, mouse and touch, and a drag that survives the cursor outrunning
  // a 16px handle — which it does immediately, on every drag.
  //
  // The row's TOP is measured at pointerdown and not inside the move handler,
  // where reading it would force a synchronous layout of the whole page against
  // the height the previous move just wrote. It does not move while the row's
  // bottom edge does — but the PAGE can move under it, so a scroll during the
  // gesture re-measures it. Without that, a wheel scroll mid-drag left the
  // divider 250px from the pointer for the rest of the gesture (measured), since
  // both numbers are viewport-relative and only one of them had moved.
  let top: number | null = null;
  const remeasure = () => {
    if (top !== null) top = row.getBoundingClientRect().top;
  };
  const move = (e: PointerEvent) => {
    if (top === null) return;
    // The pointer holds the MIDDLE of the handle, and the handle sits below the
    // row, so the row's height is everything above the pointer less half of it.
    applyRowHeight(row, e.clientY - top - ROW_HANDLE_PX / 2);
  };
  handle.addEventListener("pointerdown", (e) => {
    // Left button only: a right-click on the divider — to inspect it, or a stray
    // two-finger trackpad click — would otherwise drag the layout under the
    // context menu and PERSIST wherever the pointer drifted to.
    if (e.button !== 0) return;
    e.preventDefault(); // or the drag selects the text in both panels
    // ...which also suppresses the focus a click would have set, and the arrow
    // keys below are only reachable once this thing has focus.
    handle.focus();
    top = row.getBoundingClientRect().top;
    handle.setPointerCapture(e.pointerId);
    handle.classList.add("dragging");
    handle.addEventListener("pointermove", move);
    // Capture phase: the scroll may be of any ancestor, and scroll events do not
    // bubble to `window` from an element.
    window.addEventListener("scroll", remeasure, true);
  });
  const end = () => {
    if (!handle.classList.contains("dragging")) return;
    handle.classList.remove("dragging");
    handle.removeEventListener("pointermove", move);
    window.removeEventListener("scroll", remeasure, true);
    top = null;
    // Persist once, at the end: a drag is ~100 pointermoves and every one of
    // them would otherwise be a `localStorage` write.
    persist();
  };
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);

  // A height that cannot be undone is a trap — the row keeps it across reloads.
  handle.addEventListener("dblclick", () => {
    applyRowHeight(row, ROW_TOP_HEIGHT);
    persist();
  });
  handle.addEventListener("keydown", (e) => {
    // A modified arrow is somebody else's shortcut — Cmd+Down is "scroll to the
    // end" on macOS — and swallowing it here would resize the row instead.
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    const step = e.key === "ArrowUp" ? -ROW_STEP : e.key === "ArrowDown" ? ROW_STEP : 0;
    if (!step) return;
    e.preventDefault();
    applyRowHeight(row, currentRowHeight(row) + step);
    persist();
  });
  return handle;
}

/**
 * What the row is laid out at right now — the source of truth for a relative
 * move and for what gets persisted, so the layout and the stored value can never
 * be two different derivations of the same drag.
 */
function currentRowHeight(row: HTMLElement): number {
  return clampRowHeight(
    Number.parseFloat(row.style.getPropertyValue("--row-top-h")) || ROW_TOP_HEIGHT,
  );
}

/**
 * The same answer for a caller that does not hold the row: what the top row on
 * this page is laid out at, or the stored height when there is no row (or no
 * divider on it) to read.
 *
 * THE CHART ASKS THIS AND NOT `readRowHeight`, and the difference is the whole
 * middle of a drag. `localStorage` is written once, at `pointerup` — so during
 * the gesture the stored height is the height the reader started from. The
 * chart's observer, asking the stored value, was told nothing had changed and
 * CANCELLED the relayout it had already queued; the drag then ended with no
 * further box change to wake it. Measured: dragging 900 -> 380 left a 640px
 * chart in a row asked to be 380, and nothing ever corrected it. The inline
 * custom property is written on every pointermove, which is what the CSS is
 * laying the row out from, so this is the same number the reader is looking at.
 */
export function rowHeightNow(): number {
  const row = document.querySelector<HTMLElement>(".row-top");
  if (!row) return readRowHeight();
  const inline = Number.parseFloat(row.style.getPropertyValue("--row-top-h"));
  return Number.isFinite(inline) ? clampRowHeight(inline) : readRowHeight();
}
