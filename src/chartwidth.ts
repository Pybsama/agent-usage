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
// The one-way rule above is why these come from `webshared.ts` and not from the
// entry point that also uses them.
import { captureFocus, restoreFocus } from "./webshared";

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
export const CHART_ROW_COLLAPSE = 1100;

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

// --- Chart height (one chart FILLS the box a row gave it) ---------------------

/**
 * The by-model chart's natural height, and the floor of the fill below: what it
 * was drawn at before anything filled anything, so a panel with no slack to give
 * (the project Stats tab, where the panel is sized by its own content) keeps
 * exactly the chart it had.
 */
export const CHART_FILL_MIN_HEIGHT = 220;
/**
 * The ceiling, IN RENDERED PIXELS — what the reader sees, not what the viewBox
 * says. Expanding the panel puts it in a `position: fixed; inset: 16px` box
 * (styles.ts), so on a 1440-tall display the fill would otherwise ask for a
 * ~1250px plot: past a point the bars stop carrying information and the axis
 * ticks — a fixed handful, spread over the plot — are further apart than the
 * things they are there to measure. 640 is ~2.9x the floor and still under the
 * fold on a laptop.
 *
 * RENDERED, BECAUSE THE VIEWBOX IS NOT WHAT ANYONE LOOKS AT. Applied to the
 * viewBox — which is where it was first written — the cap bites at
 * `640 * scale` on screen, and in a CSS-downscaled column that is nowhere near
 * 640: measured, a 1101px window with the split at its clamp drew a 200px chart
 * and left 48.8px of the panel empty, at the DEFAULT row height, because the
 * viewBox had hit 640 while the reader's chart was a third of that.
 */
export const CHART_FILL_MAX_HEIGHT = 640;
/**
 * The viewBox ceiling that goes with it: the rendered cap divided by the
 * smallest scale the layout can produce. `chartWidth` floors at 720 and the
 * narrowest column a desktop layout gives this panel is ~180px (a 1101px window
 * with the split at `SPLIT_MAX`), so the scale bottoms out near 0.25 and the
 * viewBox never needs to exceed four times the rendered cap. It exists so a
 * measurement gone wrong cannot ask for a 20,000-unit SVG.
 */
const CHART_FILL_MAX_VIEWBOX = CHART_FILL_MAX_HEIGHT * 4;

/**
 * A viewBox height the panel can actually be laid out with — and the single
 * clamp site, so the height a caller ASKS for and the height the fill computes
 * go through the same stops. Idempotent, which is half the loop-safety argument
 * below: `clampChartHeight(clampChartHeight(x)) === clampChartHeight(x)`.
 *
 * The ceiling here is the VIEWBOX one; the rendered ceiling is applied by
 * `chartFillHeight`, before it divides by the scale, because that is the axis it
 * is a statement about.
 */
export function clampChartHeight(h: number): number {
  if (!Number.isFinite(h)) return CHART_FILL_MIN_HEIGHT;
  // FLOORED, not rounded: the chart is sized to fit inside a box, so a rounding
  // that can go UP is a panel that can come out a pixel taller than the row it
  // was fitted to. Measured, before this was a floor: a 460px row holding a
  // 461px panel at three of the swept widths.
  return Math.max(CHART_FILL_MIN_HEIGHT, Math.min(CHART_FILL_MAX_VIEWBOX, Math.floor(h)));
}

/**
 * Everything in `panel` that is not `chart`, in CSS px: the panel's own border
 * and padding, and every other child's box plus its margins.
 *
 * WHY THE CHILDREN AND NOT THE PANEL'S OWN BOX, which was this function's first
 * draft and was wrong in both directions on the real page:
 *
 *   * `clientHeight - scrollHeight` is not slack. `scrollHeight` is floored at
 *     `clientHeight` by spec ("equal to clientHeight when the content does not
 *     cause overflow"), so that difference is never positive, and a fill built
 *     on it never fires at all. It measured 0 on the live page while the panel
 *     had 98px of visible nothing under its caption.
 *   * `panel.offsetHeight - drawnAt` is not chrome either. The panel is a grid
 *     item stretched to its row, so when its content is SHORTER than the row
 *     that difference silently absorbs the stretch — the exact case the fill
 *     exists for — and the chart is told to stay the size it already is.
 *
 * The children are the only thing in this arithmetic that is neither stretched
 * nor floored. The cost is that adjacent non-zero margins would be counted twice
 * where block layout collapses them to one; no two adjacent children of this
 * panel have margins on both sides of the same gap, and the measured total is
 * checked against the browser's in the PR rather than asserted here.
 */
function panelChromeHeight(panel: HTMLElement, chart: Element): number {
  // clientHeight carries the padding, offsetHeight the padding and the borders,
  // so the difference is the borders alone.
  const style = getComputedStyle(panel);
  let chrome =
    panel.offsetHeight - panel.clientHeight +
    (Number.parseFloat(style.paddingTop) || 0) +
    (Number.parseFloat(style.paddingBottom) || 0);
  for (const child of panel.children) {
    if (child === chart) continue;
    const cs = getComputedStyle(child);
    chrome +=
      child.getBoundingClientRect().height +
      (Number.parseFloat(cs.marginTop) || 0) +
      (Number.parseFloat(cs.marginBottom) || 0);
  }
  return chrome;
}

/**
 * What to put in `chart`'s viewBox for `panel`'s border box to come out `fillTo`
 * px tall — the height the layout is holding open for it, minus everything in
 * the panel that is not the chart, and then divided by the scale the browser is
 * rendering the chart at.
 *
 * THAT LAST STEP IS NOT PEDANTRY, and leaving it out is how this shipped wrong
 * once. A chart is laid out at `chartWidth()`, which floors at
 * CHART_MIN_WIDTH — so in a column narrower than 720px the SVG is a 720-unit
 * viewBox held to `max-width: 100%`, and `height: auto` shrinks its HEIGHT by
 * the same factor. Ask for 306 units in a 654px column and the reader gets
 * 278px of chart and 28px of nothing; at 1101px it is 195 against 290. Measured
 * across nine widths, and it is the common case rather than the exotic one — a
 * 1440px laptop is under the threshold.
 *
 * `drawnAt` is the viewBox height the chart is drawn with NOW, so the scale is
 * read off the page rather than recomputed from the width rules: the SVG keeps
 * its aspect ratio, so `rendered / drawnAt` is exactly the factor the next
 * height will be multiplied by too.
 *
 * LOOP-SAFE, on the same argument as `chartWidth`'s idempotence, and it turns on
 * both inputs being independent of the chart's height. The chrome is: redraw the
 * chart taller and the head, legend, readout and caption are all exactly as tall
 * as they were. The scale is too: it comes from the WIDTHS, and a taller viewBox
 * scaled to the same column has the same ratio. So the next measurement returns
 * the number the panel is already drawn at and the observer below stops. That
 * holds at the stops as well — a clamped fill leaves height unspent on purpose,
 * and the clamp maps the larger number back onto the same stop.
 */
export function chartFillHeight(
  panel: HTMLElement,
  chart: Element,
  fillTo: number,
  drawnAt: number,
): number {
  // The room is in RENDERED px, so the ceiling is applied here, where the units
  // are the reader's, and not after the division.
  const room = Math.min(fillTo - panelChromeHeight(panel, chart), CHART_FILL_MAX_HEIGHT);
  const rendered = chart.getBoundingClientRect().height;
  // Guard the division, not the result: an unrendered chart (detached, or a
  // browser mid-layout) reports 0, and 1 is the scale of every chart that is
  // not being squeezed — which is what a chart nobody can measure should be
  // treated as.
  const scale = drawnAt > 0 && rendered > 0 ? rendered / drawnAt : 1;
  return clampChartHeight(room / scale);
}

/** Ignore sub-pixel and near-nothing width changes; a relayout is not free. */
const CHART_WIDTH_EPSILON = 4;
/**
 * The same for height, and TIGHTER than the width's rather than looser, which is
 * the opposite of where this started.
 *
 * The two axes are not symmetric. A width comes from a measured content box that
 * genuinely jitters; a height is computed from the row's own integer target
 * minus a chrome that is stable to a tenth of a pixel, and the fill only ever
 * runs when a box moved or the reader dragged.
 *
 * AND THE ROW CANNOT MOVE WITHOUT THE CHART. The panel is the row's tallest
 * child, so a drag the chart declines to follow is a drag that does nothing AT
 * ALL — measured at 8: nudging the divider 5px moved the stored height, the
 * ARIA value and nothing else, and the row sat where it was. At 2 the smallest
 * gesture that survives `clampRowHeight`'s rounding also survives this. Churn
 * was re-measured after the change and is unchanged (see the PR).
 */
const CHART_HEIGHT_EPSILON = 2;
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
 *
 * AND IT CARRIES THE FOCUS, because on the overview this swap happens AFTER
 * everyone else has finished being careful. `renderRoute` restores the focus
 * right after `app.replaceChildren` — but the first observer callback after
 * insertion is undebounced by design (see `observeChartWidth`), so a first
 * guess that disagrees with the measurement replaces this panel a frame later
 * and takes the focus to `<body>` again. Traced on the running dashboard at
 * 1440x900 across a real 60s tick: focus on the by-model panel's Expand button
 * was restored and then thrown away here.
 *
 * ONE CALLER DOES NOT NEED IT and is not harmed by it: the session timeline
 * rebuilds through here and then re-focuses its own `rect.tl-click` by hand a
 * few statements later (`renderSessionTimeline`, webclient.ts), which is the
 * same shape of by-identity carry the live panel does — so there the restore
 * below is simply overwritten by a better answer. Said out loud because "the
 * last thing to happen" is true of the overview and not of that page.
 */
export function replaceChartPanel(panel: HTMLElement, next: HTMLElement): void {
  disposeChartWidth(panel);
  // Cheap where it does not apply: `captureFocus` returns null unless something
  // is focused, and then `restoreFocus` is a no-op.
  const spot = captureFocus();
  panel.replaceWith(next);
  restoreFocus(spot);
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
 *
 * `fill` OPTS THE PANEL INTO THE VERTICAL HALF of all this, and only the
 * by-model panel passes it. Everything above then applies in both directions at
 * once: one observer, one comparison per axis, one rebuild when either moved.
 * Callers that omit it get the old contract exactly — the observer has always
 * been woken by height changes (a row appearing above the chart) and has always
 * ignored them, and for three of the four charts that is still right.
 */
export function observeChartWidth(
  panel: HTMLElement,
  laidOutFor: number,
  relayout: (width: number, height: number) => void,
  fill?: {
    /** The chart node itself — the one child whose height is the variable. */
    chart: Element;
    /** What the chart is drawn at now, so the comparison is against the drawing. */
    drawnAt: number;
    /**
     * The border-box height the layout is holding open for the panel — ASKED at
     * every measurement, not stored, because the reader can drag it
     * (`rowheight.ts`). `undefined` means nothing is holding the panel open
     * (the stacked layout), and the height half goes quiet for as long as that
     * is the answer.
     */
    to: () => number | undefined;
  },
): void {
  if (typeof ResizeObserver === "undefined") return; // no observer, no resize support
  let timer: ReturnType<typeof setTimeout> | undefined;
  let firstMeasurement = true;
  /**
   * The panel's last reported content width. Kept across callbacks because a
   * filling panel is observed together with the box that holds it open, and a
   * callback woken by THAT box carries no width for this panel — the panel's
   * width cannot have changed without an entry of its own.
   */
  let raw = 0;
  /**
   * Re-run the comparison below without waiting for a box to change — what
   * `refitFillingCharts` calls.
   *
   * A RESIZE OBSERVER CANNOT SEE THIS PARTICULAR CHANGE, and two rounds of this
   * change were spent learning it. The panel is fitted so that its chrome plus
   * its chart come to exactly the row's height, and the row is a `min-height`;
   * so when the reader drags the row SHORTER, the panel's box does not move (its
   * content is unchanged), and the row's box does not move either (its tallest
   * child is that panel). Nothing resizes, nothing is observed, and the fill
   * never runs — measured, every shrinking drag was a no-op until the next 60s
   * refresh happened to rebuild the page, which then jumped by the whole
   * accumulated delta. Watching the parent as well, which is what this file
   * tried first, does not help for the same reason.
   *
   * So the trigger for a fill is not "a box moved" but "the target moved", and
   * the only thing that moves the target is the drag, which says so.
   */
  const refit = () => {
    // Only a filling panel has a target that can move on its own, and only a
    // panel that has been measured has a width to re-lay out at.
    if (fill && raw > 0) evaluate();
  };
  const evaluate = () => {
    const wasFirst = firstMeasurement;
    firstMeasurement = false;
    const next = chartWidth(raw);
    // Height changes fire this observer too (the chart grows a row when "show
    // all" drops the cap, the prompts panel opens a row above it). For a caller
    // that passed no `fill` they are none of its business — that caller's
    // observer watches WIDTH — and `nextH` is then a number that compares equal
    // to itself and never asks for anything.
    // Nothing holding the panel open any more — the window crossed 1100px and
    // the row became a stack — takes the chart back to its natural height, the
    // same answer a first paint with no `fillTo` gets. Not `drawnAt`: a chart
    // dragged tall on the desktop layout would otherwise keep that height in a
    // stacked panel that never asked for it.
    const fillTo = fill?.to();
    const nextH = !fill
      ? 0
      : fillTo === undefined
        ? CHART_FILL_MIN_HEIGHT
        : chartFillHeight(panel, fill.chart, fillTo, fill.drawnAt);
    const sameWidth = Math.abs(next - laidOutFor) <= CHART_WIDTH_EPSILON;
    const sameHeight = !fill || Math.abs(nextH - fill.drawnAt) <= CHART_HEIGHT_EPSILON;
    if (sameWidth && sameHeight) {
      // Back at the size we are already drawn for — and a relayout an earlier
      // callback queued is now a relayout to a size that is no longer true.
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
      relayout(next, nextH);
    };
    if (wasFirst) {
      go();
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(go, CHART_RESIZE_MS);
  };
  const ro = new ResizeObserver((entries) => {
    for (const e of entries) {
      if (e.target !== panel) continue;
      // contentBoxSize is the padding-free inline size — `clientWidth` would
      // include the panel's own 16px padding and over-report by 32.
      raw = e.contentBoxSize?.[0]?.inlineSize ?? e.contentRect.width;
    }
    // A panel with no box yet (detached, or an ancestor still display:none) has
    // nothing to say, and must not consume the immediate-correction budget.
    if (!Number.isFinite(raw) || raw <= 0) return;
    evaluate();
  });
  const dispose = () => {
    clearTimeout(timer);
    timer = undefined;
    ro.disconnect();
    fillRefits.delete(panel);
  };
  chartObserverDisposers.set(panel, dispose);
  ro.observe(panel);
  if (fill) {
    dropDetachedRefits();
    fillRefits.set(panel, refit);
  }
}

/**
 * Every live filling panel's re-fit, so a change to the TARGET — which no
 * observer can see; read `refit`'s note above — can ask them to catch up.
 *
 * KEYED BY THE PANEL AND PRUNED, because `dispose` is NOT enough on its own and
 * a first draft that assumed it was leaked the whole overview. `dispose` runs
 * from `replaceChartPanel` and from the debounced relayout — but the path that
 * actually drops this panel most often is neither: `renderRoute` ends in
 * `app.replaceChildren`, which detaches the entire layout without telling
 * anybody. Measured on the running dashboard, doing nothing but leaving the page
 * open: one entry and ~5,300 retained DOM nodes per 60s refresh, 32 renders
 * reaching 176k nodes against a 5.4k control.
 *
 * This is the one strong reference to a chart panel in the module; the disposer
 * map next to it is a WeakMap precisely so entries die with the node, and the
 * pruning below is what buys the same property here.
 */
const fillRefits = new Map<HTMLElement, () => void>();

/**
 * Forget every registration whose panel has left the document.
 *
 * AT REGISTRATION, AND ONLY THERE. Registration is the moment where "detached"
 * unambiguously means "dead": the panel being registered is added after this
 * runs, and the one from the previous render is still IN the document, because
 * `renderRoute` builds the whole layout before its single `app.replaceChildren`.
 * So the map holds the live panel and at most one predecessor, and a page nobody
 * touches — which still re-renders every 60s — prunes on its own.
 *
 * WHAT IT DOES NOT PRUNE, measured and accepted: only the overview builds a
 * filling panel, so navigating AWAY from it leaves one entry whose panel is
 * detached and no successor coming to sweep it. That pins the previous
 * overview's layout — 5,291 nodes, measured on a session page — until the reader
 * comes back, at which point the next registration drops it. Bounded at one
 * layout, released on return, and not worth a hook in every route's teardown.
 *
 * NOT BEFORE A RE-FIT, which is where it was first written and cost a round: the
 * first thing a new layout does is `attachRowResizer`, which applies the stored
 * height, which re-fits. At that instant the panel that just registered is still
 * detached — it is IN the layout being built — so a prune there deletes the
 * registration of the panel about to go on screen, and the drag it exists for
 * silently does nothing. A stale entry reached by a re-fit is harmless by
 * construction instead: its panel is disconnected, so the relayout's own
 * `isConnected` guard turns it into a no-op that disposes the entry.
 */
function dropDetachedRefits(): void {
  for (const panel of fillRefits.keys()) if (!panel.isConnected) fillRefits.delete(panel);
}

/**
 * Re-fit every chart that is filling a box, because the box's height changed
 * under it. Called by the row-height drag (`rowheight.ts`) on every applied
 * height — the debounce inside each panel is what keeps a gesture from becoming
 * a hundred rebuilds.
 *
 * A no-op on a page with no such chart, which is every page but the overview.
 */
export function refitFillingCharts(): void {
  // A COPY, and not for the reason it is tempting to write: a Map iterator is
  // live and well-behaved under deletion — the current entry may be deleted, and
  // a not-yet-visited dead one being skipped is the outcome you want. What the
  // copy actually decides is that a panel REGISTERED during this loop (by an
  // earlier re-fit's rebuild) is not re-fitted again in the same pass, which it
  // would be, since a live iterator does visit additions. It has nothing to
  // catch up on: it was just built at the height this pass is applying.
  for (const refit of [...fillRefits.values()]) refit();
}

/**
 * How many filling panels are registered. Exported for `test/rowheight.test.ts`
 * only, on the same terms as `renderLimits` and `renderSeriesPanel`: the
 * registry's SIZE is the whole content of two rules that a full suite cannot
 * otherwise see. Verified by mutation — with the prune moved into
 * `refitFillingCharts` (which killed the drag twice) and with the prune deleted
 * outright (the leak), 2553 of 2554 tests still passed.
 */
export function fillRefitCount(): number {
  return fillRefits.size;
}
