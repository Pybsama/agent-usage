// A draggable divider between the two columns of a 50/50 row, remembered in
// `localStorage`.
//
// The overview's rows are `1fr 1fr` grids, and which half deserves the room
// depends on the reader, not on the layout: someone watching four sessions run
// wants LIVE wide, someone reading the week's by-model chart wants the chart
// wide. The split is a preference, so it lives next to every other one
// (`pref.ts`) and is per-row keyed, so a second row can adopt this without
// inheriting the first row's ratio.
//
// THE ROW KEEPS ITS `1fr 1fr` RULE. The stored fraction is applied as two
// custom properties and only read by a rule inside the desktop media query, so
// the stacked phone layout (`max-width: 1100px`, one column) is unaffected by
// anything stored here — an inline `grid-template-columns` would have beaten
// that media query and pinned a phone to a two-column split it cannot show.

import { el } from "./liveview";
import { readPref, writePref } from "./pref";

/**
 * How far the divider may travel. A row dragged to its stop still shows both
 * panels: the narrow one is a quarter of the row, which at 1600px is ~384px.
 *
 * THAT IS NOT A GUARANTEE THAT LIVE SURVIVES IT, and the original of this
 * comment claimed it was: it argued that 384px is "wider than the live rail's
 * four fixed tracks, so nothing in LIVE overflows at either end". Both halves
 * were wrong. The rail is ONE track now (83.1px — live-row v3 moved burn and
 * "% by reset" into the cost cell's tooltip and "% ctx" beside the age), so the
 * figure it compared against is gone; and a rail that fits was never the
 * condition anyway — the binding cell is ".live-main", whose floor is 402.2px,
 * and it needs a panel of ~762px before it stops clipping (the arithmetic is in
 * src/server.ts's ".live-main" note, stated against the PANEL's width). A 384px
 * panel is well under that.
 *
 * SO THE STOPS ARE NOT A CLIPPING GUARD AND ARE NOT BECOMING ONE. A px floor on
 * the live column was considered for live-row v3 and refused, for reasons that
 * are properties of this file rather than opinions: `clampSplit` is
 * width-unaware by construction (it takes a fraction and knows nothing about the
 * row it will be applied to), the handle publishes `aria-valuemin` as the
 * compile-time `SPLIT_MIN * 100`, and a 560px floor at a 1280px window would put
 * the CHART under `CHART_MIN_WIDTH` — the failure mode this comment names two
 * paragraphs down. Dragging LIVE below its floor gives a row that clips its
 * identity cell from the right, which is the designed failure rather than an
 * overlap, and double-click resets.
 *
 * The CHART on the narrow side is a different story and the stops cannot fix
 * it: `CHART_MIN_WIDTH` is 720, so any column under that is a 720-unit viewBox
 * scaled down by CSS — measured 0.49x at the 0.75 stop, which puts the axis
 * labels at ~6px. No reachable stop avoids that (720 of chart plus 720 of LIVE
 * needs a ~1550px page before the split even starts), and it is the same thing
 * a narrow window has always done. Double-click resets, which is what makes a
 * stop you dragged to and did not like recoverable.
 */
export const SPLIT_MIN = 0.25;
export const SPLIT_MAX = 0.75;
/** Both halves equal: the layout's own default, and what a reset returns to. */
export const SPLIT_DEFAULT = 0.5;
/** Arrow-key step, in fractions of the row — ~2% per press, 25 presses end to end. */
const SPLIT_STEP = 0.02;
/**
 * The divider's own column, in px. Wide enough to hit, narrow enough to read as
 * a gap — and equal to `CHART_COLUMN_GAP`, which is not a coincidence: the
 * handle REPLACES the row's 16px gap (the split rule sets `gap: 0`), so the
 * chart's width estimate is unchanged only while the two agree. The stylesheet
 * spells its own 16px a third time and cannot import this one; the rule there
 * carries the pointer back here.
 */
export const SPLIT_HANDLE_PX = 16;

/**
 * A fraction the row can actually be laid out with: finite, inside the stops,
 * and rounded to a thousandth so a drag persists a short string and two
 * measurably identical positions compare equal.
 */
export function clampSplit(n: number): number {
  if (!Number.isFinite(n)) return SPLIT_DEFAULT;
  return Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, Math.round(n * 1000) / 1000));
}

/**
 * The stored fraction for `key`, or the default.
 *
 * A stored value is put through `clampSplit` on the way OUT as well as on the
 * way in: the stops are a layout decision that may tighten later, and a reader
 * who dragged to 0.8 under an older build must not keep a split the current
 * layout has stopped supporting.
 */
export function readSplit(key: string): number {
  const raw = readPref(key);
  if (raw === null) return SPLIT_DEFAULT;
  const n = Number(raw);
  // Number("") is 0 and Number("abc") is NaN; both mean "nothing usable stored".
  return raw.trim() === "" || !Number.isFinite(n) ? SPLIT_DEFAULT : clampSplit(n);
}

/**
 * Paint `frac` onto the row and answer what it was actually laid out at.
 *
 * The single clamp site for the write path — callers pass a raw drag position
 * and take the clamped number back, rather than clamping and then handing the
 * result to something that clamps again.
 */
export function applySplit(row: HTMLElement, frac: number): number {
  const f = clampSplit(frac);
  row.style.setProperty("--split-a", `${f}fr`);
  // Rounded, not `1 - f`: binary floats make that 0.33699999999999997fr, which
  // lays out identically and reads like a bug in devtools.
  row.style.setProperty("--split-b", `${Math.round((1 - f) * 1000) / 1000}fr`);
  // A focusable `role="separator"` is a value widget: without this a screen
  // reader announces a separator and no position at all.
  // Rounded for the same reason `--split-b` is: 0.56 * 100 is 56.00000000000001,
  // and a screen reader would read every decimal of it out loud.
  const pct = String(Math.round(f * 100));
  row.querySelector(":scope > .split-handle")?.setAttribute("aria-valuenow", pct);
  return f;
}

/**
 * Give `row` a divider between its two children, restoring the stored ratio.
 *
 * Idempotent: called again on a row that already has one (the live panel is
 * re-inserted by `repaintLive` without a full render) it moves the existing
 * divider back between the two panels rather than adding a second.
 */
export function attachSplitter(row: HTMLElement, key: string): void {
  const panels = [...row.children].filter((c) => !c.classList.contains("split-handle"));
  // One panel is the collapsed row (`:has(> :only-child)`); nothing to split.
  if (panels.length !== 2) {
    detachSplitter(row);
    return;
  }
  row.classList.add("is-split");
  const existing = row.querySelector<HTMLElement>(":scope > .split-handle");
  const handle = existing ?? makeHandle(row, key);
  // Between the two, whatever order they were appended or prepended in.
  panels[1]!.before(handle);
  // AFTER the insert, because `applySplit` publishes the position on the handle.
  applySplit(row, readSplit(key));
}

/**
 * Is a divider under the reader's finger right now?
 *
 * Asked by the 60s overview refresh, which ends in a `renderRoute` that would
 * replace the very element holding the pointer capture — see the guard there.
 * Read off the DOM rather than a module flag because the handle is the thing
 * that gets replaced: a flag would survive a row the refresh had already thrown
 * away, and stay true forever.
 */
export function isSplitDragging(): boolean {
  return document.querySelector(".split-handle.dragging") !== null;
}

/** Undo `attachSplitter`: back to the plain row the stylesheet describes. */
export function detachSplitter(row: HTMLElement): void {
  row.querySelector(":scope > .split-handle")?.remove();
  row.classList.remove("is-split");
  row.style.removeProperty("--split-a");
  row.style.removeProperty("--split-b");
}

function makeHandle(row: HTMLElement, key: string): HTMLElement {
  const handle = el("div", {
    class: "split-handle",
    role: "separator",
    "aria-orientation": "vertical",
    "aria-label": "Column split",
    "aria-valuemin": String(SPLIT_MIN * 100),
    "aria-valuemax": String(SPLIT_MAX * 100),
    tabindex: "0",
    title: "Drag to resize · double-click to reset",
  });

  /** Persist what the row is laid out at. Called on a settled gesture, not per move. */
  const persist = () => writePref(key, String(currentSplit(row)));

  // Pointer events, not mouse: one code path covers trackpad, mouse and touch,
  // and `setPointerCapture` keeps the drag alive when the cursor outruns the
  // 16px handle — which it does immediately, on every drag.
  //
  // The row's own box does not move during a drag (only its internal ratio
  // does), so it is measured ONCE at pointerdown: read inside the move handler
  // it forces a synchronous layout of the whole grid — the panel, the chart and
  // everything below — against the style the previous move just wrote.
  let rect: DOMRect | null = null;
  const move = (e: PointerEvent) => {
    if (!rect) return;
    const travel = rect.width - SPLIT_HANDLE_PX;
    if (travel <= 0) return;
    applySplit(row, (e.clientX - rect.left - SPLIT_HANDLE_PX / 2) / travel);
  };
  handle.addEventListener("pointerdown", (e) => {
    // Left button only. Without this a right-click on the divider — to inspect
    // it, or a stray two-finger trackpad click — drags the layout under the
    // context menu and PERSISTS wherever the pointer drifted to.
    if (e.button !== 0) return;
    e.preventDefault(); // or the drag selects the text in both panels
    // ...which also suppresses the focus a click would have set, and the arrow
    // keys below are only reachable once this thing has focus.
    handle.focus();
    rect = row.getBoundingClientRect();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add("dragging");
    handle.addEventListener("pointermove", move);
  });
  const end = () => {
    if (!handle.classList.contains("dragging")) return;
    handle.classList.remove("dragging");
    handle.removeEventListener("pointermove", move);
    rect = null;
    // Persist once, at the end: a drag is ~100 pointermoves and every one of
    // them would otherwise be a `localStorage` write.
    persist();
  };
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);

  // A ratio that cannot be undone is a trap — the row keeps it across reloads.
  handle.addEventListener("dblclick", () => {
    applySplit(row, SPLIT_DEFAULT);
    persist();
  });
  handle.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowLeft" ? -SPLIT_STEP : e.key === "ArrowRight" ? SPLIT_STEP : 0;
    if (!step) return;
    e.preventDefault();
    applySplit(row, currentSplit(row) + step);
    persist();
  });
  return handle;
}

/**
 * What the row is laid out at right now — the source of truth for a relative
 * move and for what gets persisted, so the layout and the stored value can
 * never be two different derivations of the same drag.
 */
function currentSplit(row: HTMLElement): number {
  return clampSplit(Number.parseFloat(row.style.getPropertyValue("--split-a")) || SPLIT_DEFAULT);
}
