// How wide a hand-rolled SVG chart may lay itself out, and the ResizeObserver
// that re-lays one out when the answer changes.
//
// Lifted out of `webclient.ts` on the same one-way terms as `liveview.ts`,
// `agentsheet.ts`, `searchpalette.ts`, `pipelineview.ts` and `limitspanel.ts`:
// this module imports NOTHING from the entry point, so the dependency runs one
// way. Nothing here reads or writes page state — `chartWidth` reads the
// viewport, and the observer's only state is the per-panel disposer map below —
// which is why the whole section moved rather than leaving a writer behind.
//
// Every caller is still in `webclient.ts`: the by-model series panel, the
// concurrency panel, the daily bar chart and the session timeline. Only the numbers
// this file's own arithmetic uses came along.

import { SPLIT_HANDLE_PX } from "./split";

// --- Chart width (charts are LAID OUT at the page width, never stretched) -----

/**
 * Horizontal space the page spends outside a panel's content box, split into
 * the parts that scale differently when a panel only gets half the page (see
 * the CSS in styles.ts). For a full-width panel they add up to 82.
 */
/** `main`'s 24px each side — spent once per page, however a row is split. */
const CHART_MAIN_PADDING = 24 * 2;
/** `.panel`'s own 16px padding each side plus its 1px border each side. */
const CHART_PANEL_CHROME = 16 * 2 + 1 * 2;
/**
 * The gap between the columns of the two 50/50 rows (`.row-top`, `.row2`) — and
 * the width of the divider that replaces it on a dragged row, which is why this
 * is `SPLIT_HANDLE_PX` and not another 16.
 */
const CHART_COLUMN_GAP = SPLIT_HANDLE_PX;
/**
 * Below this viewport width both 50/50 rows collapse to a single column (the
 * `max-width: 1100px` media queries), so a nominally half-width panel is in
 * fact full width and the `fraction` hint below must not be applied.
 */
const CHART_ROW_COLLAPSE = 1100;

/**
 * Below this the chart keeps the old behaviour — a fixed-width viewBox scaled
 * down by `max-width:100%` — instead of laying out into a plot too narrow to
 * hold its own gutters. Charts with a smaller natural width (see `renderChart`
 * in `webclient.ts`) apply their own, lower floor to what they DRAW; this floor
 * only governs how much room a chart believes it has.
 */
const CHART_MIN_WIDTH = 720;

/**
 * How wide, in CSS px, a chart may lay itself out.
 *
 * The page has no max-width (layout 1C), so a chart drawn at a fixed size and
 * stretched to fill it magnifies its own labels: a 720-unit viewBox across a
 * 1600px column renders 10px axis text at 22px. Charts are laid out at the real
 * width instead — the viewBox is this many user units wide AND the SVG is this
 * many px wide, so one user unit is one pixel and text stays the size the CSS
 * says at every window width.
 *
 * `measured` is the container's real content width, which only exists AFTER the
 * panel is in the document: every panel in `webclient.ts` is built detached and
 * inserted later by a single `app.replaceChildren`, so `clientWidth` at build
 * time is 0 — the same hazard `applyPreviews` (in `webclient.ts`) documents for
 * `getComputedTextLength`. So the first paint ESTIMATES from the viewport minus
 * the chrome above, and `observeChartWidth` feeds the real measurement back for
 * a relayout.
 *
 * The estimate is only exact for a FULL-WIDTH panel. `opts.fraction` is the
 * share of the page the panel's grid column gets (0.5 for one half of
 * `.row-top` / `.row2`); without it a half-width panel estimates ~2x its real
 * box and rebuilds itself on the observer's very first callback — on every
 * render and every 60s refresh. Even with it the estimate assumes the panel is
 * a direct child of `main` or of one of those rows; any other nesting shows up
 * as one extra relayout, never as a wrong chart.
 *
 * Idempotent by construction: `chartWidth(chartWidth(x)) === chartWidth(x)`,
 * because all it does to a positive measurement is floor it and raise it to
 * CHART_MIN_WIDTH, and both are already true of its own output. That is the
 * loop-safety argument — `observeChartWidth` compares the width it was laid out
 * for against `chartWidth(next measurement)`, so a chart re-measured at exactly
 * the width it was drawn at can never produce a different number, and a
 * relayout can never trigger another relayout at the same size.
 */
export function chartWidth(measured?: number, opts: { fraction?: number; gaps?: number } = {}): number {
  // documentElement.clientWidth, not innerWidth: it excludes a classic
  // scrollbar, which innerWidth counts as usable page width.
  const viewport = document.documentElement.clientWidth || window.innerWidth;
  const collapsed = viewport <= CHART_ROW_COLLAPSE;
  const fraction = collapsed ? 1 : (opts.fraction ?? 1);
  // The page padding and the inter-column gaps come off the width the columns
  // SHARE; the panel's own chrome comes off this column's share of the rest.
  //
  // Equal columns can be counted from the fraction; a row split by a drag
  // (split.ts) cannot — 0.4 of a two-column row rounds to 1/0.4 = 3 columns and
  // subtracts a gap that isn't there, which is 16px of estimate error, four
  // times CHART_WIDTH_EPSILON, and so a rebuild on every render. Such a caller
  // states its gap count instead. The divider's own 16px column costs exactly
  // what the 16px gap it replaced did, so the arithmetic is unchanged.
  const gaps = collapsed ? 0 : (opts.gaps ?? Math.round(1 / fraction) - 1);
  const shared = viewport - CHART_MAIN_PADDING - CHART_COLUMN_GAP * gaps;
  const estimate = shared * fraction - CHART_PANEL_CHROME;
  const raw = measured !== undefined && measured > 0 ? measured : estimate;
  return Math.max(CHART_MIN_WIDTH, Math.floor(raw));
}

/** Ignore sub-pixel and near-nothing width changes; a relayout is not free. */
const CHART_WIDTH_EPSILON = 4;
/** Coalesce a window drag into one relayout per settled size. */
const CHART_RESIZE_MS = 150;

/**
 * Every observed panel's teardown (stop the observer, drop any queued relayout),
 * so a path that replaces a panel from OUTSIDE the observer can dispose it.
 * A WeakMap rather than a property: the entry dies with the detached node.
 */
const chartObserverDisposers = new WeakMap<HTMLElement, () => void>();

/** Stop `panel`'s width observer and cancel anything it had queued. */
function disposeChartWidth(panel: HTMLElement): void {
  const dispose = chartObserverDisposers.get(panel);
  if (!dispose) return;
  chartObserverDisposers.delete(panel);
  dispose();
}

/**
 * Swap a chart panel for its relayout. EVERY path that replaces an observed
 * panel goes through here, because a live observer on a node that has left the
 * document is a stale relayout waiting to fire — and for the timeline that is
 * not cosmetic: its rebuild re-publishes the module-level hooks, so relayouting
 * a panel the user has already navigated away from repoints `rebuildTimeline`,
 * `paintTimelineBand`, `openAgentHook` and `paintAgentPreviews` (all
 * `webclient.ts`) at nodes in no document at all, and the page in front of the
 * user goes inert.
 */
export function replaceChartPanel(panel: HTMLElement, next: HTMLElement): void {
  disposeChartWidth(panel);
  panel.replaceWith(next);
}

/**
 * Re-lay `panel` out whenever the width available to it stops matching the
 * width it was built for.
 *
 * Two jobs, and the first one is not a resize at all: the panel was laid out
 * from a viewport ESTIMATE while detached, so the first callback after insertion
 * is the correction to the real container width, and it runs immediately — a
 * debounced correction is a visible flash of wrong-sized text. Every callback
 * after that is a real resize and is debounced.
 *
 * `relayout` must REPLACE the panel (its row count, bar geometry and text
 * fitting are all decided at build time; there is no honest way to re-stretch
 * one in place). That means the observer is watching a node that is about to
 * leave the document, so it disposes itself first and the replacement
 * re-registers by calling this again — a resize after a rebuild must still work.
 */
export function observeChartWidth(
  panel: HTMLElement,
  laidOutFor: number,
  relayout: (width: number) => void,
): void {
  if (typeof ResizeObserver === "undefined") return; // no observer, no resize support
  let timer: ReturnType<typeof setTimeout> | undefined;
  let firstMeasurement = true;
  const ro = new ResizeObserver((entries) => {
    const entry = entries[entries.length - 1];
    if (!entry) return;
    // contentBoxSize is the padding-free inline size — `clientWidth` would
    // include the panel's own 16px padding and over-report by 32.
    const raw = entry.contentBoxSize?.[0]?.inlineSize ?? entry.contentRect.width;
    // A panel with no box yet (detached, or an ancestor still display:none) has
    // nothing to say, and must not consume the immediate-correction budget.
    if (!Number.isFinite(raw) || raw <= 0) return;
    const wasFirst = firstMeasurement;
    firstMeasurement = false;
    const next = chartWidth(raw);
    // Height changes fire this observer too (the chart grows a row when "show
    // all" drops the cap, the prompts panel opens a row above it), and they are
    // none of its business. This observer watches WIDTH.
    if (Math.abs(next - laidOutFor) <= CHART_WIDTH_EPSILON) {
      // Back at the width we are already drawn for — and a relayout an earlier
      // callback queued is now a relayout to a width that is no longer true.
      // Drop it: dragging the window edge out and back inside the debounce
      // window must end in nothing happening at all, not in a rebuild at the
      // width the drag passed through.
      clearTimeout(timer);
      timer = undefined;
      return;
    }
    const go = () => {
      disposeChartWidth(panel);
      // A debounced relayout outlives its panel: the user resizes, then within
      // the debounce navigates (or another path rebuilds), and this fires on a
      // node that is no longer in the document. `replaceWith` on a detached
      // node is a silent no-op, but the timeline's relayout also re-publishes
      // the module-level hooks — pointing them at a panel nobody can see is how
      // the live page's prompt ◎ went dead. Nothing to re-lay out, so don't.
      if (!panel.isConnected) return;
      relayout(next);
    };
    if (wasFirst) {
      go();
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(go, CHART_RESIZE_MS);
  });
  const dispose = () => {
    clearTimeout(timer);
    timer = undefined;
    ro.disconnect();
  };
  chartObserverDisposers.set(panel, dispose);
  ro.observe(panel);
}
