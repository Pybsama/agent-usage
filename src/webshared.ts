// The handful of browser helpers BOTH `webclient.ts` and an extracted module
// need.
//
// It exists because of the one-way import rule the extracted modules live by
// (see the header of `liveview.ts`): `agentsheet.ts` must not import from the
// entry point, and these three are not the sheet's to take with it either —
// every one of them has live callers on the parts of the page that stay put.
// `getJSON` alone has ~32 call sites in `webclient.ts`, `errorText` is the error
// box of every panel on the app, and `gutterAgentType` is read inside
// `renderSessionTimeline`, which is not moving anywhere.
//
// So: one definition, imported by both, and no cycle in either direction. Same
// resolution `el` got when the live panel was lifted out — it just landed in
// `liveview.ts` because the live panel was the only other caller at the time.
//
// `svgEl`, `RecentModelSeries` and `EVEN_BURN_LABEL` landed here on the same
// terms when the limits panel was lifted into `limitspanel.ts`: the SVG helper
// builds every chart on the page (the by-model series, concurrency, the daily
// bars, the timeline) as well as the cards' burn-up charts, the series envelope
// is what both the limits cards and the by-model panel are handed, and the even-
// burn caption is drawn by the weekly card's key AND by the by-model panel's
// overlay, now painted by `chartpaint.ts`. Leaving any of them in `webclient.ts`
// and importing it back into `limitspanel.ts` would have been the one cycle this
// file exists to prevent.
//
// THE BODY SCROLL LOCK is the fourth group, and it landed here for a different
// reason from the other three: not "two modules need one copy" but "three
// modules need one COUNTER". The window picker (`webclient.ts`), the search
// palette and the agent sheet can nest, each used to save and restore the page's
// own `overflow` for itself, and the inner one restored the OUTER one's
// `"hidden"` to a page with no dialog left on it. Only whoever locked first
// knows the page's own value, so the state has to live somewhere all three
// import — and this is the module all three already import, with no cycle in
// either direction.

// `import type` only, and it has to stay that way: a VALUE import from store.ts
// drags `bun:sqlite` into the browser bundle. `verbatimModuleSyntax` makes the
// erasure a syntax guarantee rather than an optimization.
import type { ModelSeriesBucket, ModelUsage } from "./store";

/** Fetch JSON, turning a non-2xx into a rejection carrying the URL and status. */
export async function getJSON<T>(url: string): Promise<T> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return (await r.json()) as T;
}

/**
 * A rejection's text without the doubled prefix `String(err)` puts on an Error
 * ("Error: Error: fetch failed"). Shared by every panel-scoped error box.
 */
export function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

/**
 * THE PHONE BREAKPOINT, spelled once for every place a script has to ask the
 * question the stylesheet asks in CSS.
 *
 * It is `styles.ts`'s own `@media (max-width: 560px)` as a string, and
 * `test/stylesheet.test.ts` refuses a second phone width in the sheet ("560px
 * is the one phone breakpoint, not a drifting family of them") AND pins this
 * constant against the sheet's own media list, so the two halves cannot drift
 * apart silently.
 *
 * IT LIVES HERE RATHER THAN IN `webclient.ts` because `liveview.ts` reads it
 * too — the live panel's twisty handler derives the block's default at TAP
 * time, not at render time (see `liveRow`'s handler) — and `liveview.ts` may
 * not import the entry point. This file is the no-cycle home the header above
 * describes; it is the same resolution `getJSON` and `svgEl` got.
 *
 * Three callers today: `renderLimits` for the limits strip's ARIA, the two
 * `renderLivePanel` call sites for the fan-out's default state, and the twisty
 * handler for the tap-time default. Three copies of the literal is exactly how
 * a fourth one gets written at 600.
 */
export const PHONE_MEDIA = "(max-width: 560px)";

/**
 * Is the viewport a phone's, by the sheet's own breakpoint? See `PHONE_MEDIA`.
 *
 * "NARROW" HERE MEANS A NARROW CSS VIEWPORT, not "a phone" — a desktop window
 * dragged under 560px, or a zoomed-in one whose layout viewport falls under it,
 * answers `true` and gets the phone's panel. That is accepted rather than
 * worked around: it is exactly what the stylesheet does at the same width, and
 * a JS half that disagreed with the CSS half about who is narrow would be worse
 * than either answer. The word "phone" is kept because it is what the sheet's
 * own block is called.
 */
export function phoneViewport(): boolean {
  return window.matchMedia(PHONE_MEDIA).matches;
}

/**
 * What a subagent row is called when the store has no type for it — one spelling
 * shared by the gutter, the legend, the head summary, the tooltip and the drill-
 * down sheet's title, so the abbreviation the chart prints always has something
 * in the legend to match, and the sheet a bar opens is headed with the same
 * words as the bar.
 *
 * Empty and whitespace-only types normalise here too, not just null: 77 rows of
 * this corpus carry `agent_type = ''`, which a `?? "unknown agent"` misses and
 * which used to render as a blank gutter label.
 */
const UNKNOWN_AGENT_TYPE = "unknown agent";
export function gutterAgentType(agentType: string | null): string {
  return agentType && agentType.trim() ? agentType : UNKNOWN_AGENT_TYPE;
}

/**
 * What the MAIN LOOP is called wherever a row or a sheet has to name it — the
 * timeline's gutter, the sheet's heading and the live region it speaks into.
 *
 * Never `gutterAgentType(null)`: the main loop has no `agent_type` and never
 * will, so that call answers "unknown agent" about the one row on the chart
 * whose identity is never in doubt.
 */
export const MAIN_LOOP_LABEL = "main loop";

/**
 * The main loop's stand-in agent id — THE one definition, on both sides of the
 * wire. `transcripts.ts` re-exports it as `MAIN_LOOP_AGENT` (the name the routes
 * read it under) rather than spelling it again: this file has zero imports, so a
 * server module can take the value without the browser bundle taking `node:fs`
 * back the other way.
 *
 * A SENTINEL AT THE SEAMS ONLY. `TimelineSpan.agentId` stays `null` for the main
 * loop — `rowEffort` keys the main row on null and the chart's `isMain` test is
 * identity against `t.main` — so this is derived exactly where a STRING KEY is
 * needed: the sheet's cache keys, its two fetch URLs, the
 * `#/session/<id>/agent/<agentId>` hash, `data-agent-bar`, and the J/K order.
 */
export const MAIN_AGENT = "main";

/**
 * What the 0→100% diagonal is called, on BOTH charts that draw one — the weekly
 * card's key mark (`limitspanel.ts`) and the series panel's in-plot caption
 * (`webclient.ts`). The docs' claim is that the two say the same thing, so they
 * read from one string.
 */
export const EVEN_BURN_LABEL = "even burn to the reset";

/** A lone high surrogate at the very end — the half of an emoji a slice can leave. */
export const LONE_HIGH_SURROGATE_END = /[\uD800-\uDBFF]$/;

/**
 * Its mirror, for a cut at the OTHER end: the LOW half an emoji is left with
 * when a string is sliced from the front (`railFilePath` in format.ts cuts paths
 * that way, so the file name at the end survives). Both halves of the pair need
 * a guard, because both halves of the pair get orphaned.
 */
export const LONE_LOW_SURROGATE_START = /^[\uDC00-\uDFFF]/;

// The server's `/api/recent-series` envelope: store.ts's `RecentModelSeries`
// (imported above as its parts) plus the window fields it wraps them in.
export interface RecentModelSeries {
  bucketMinutes: number;
  buckets: ModelSeriesBucket[];
  /** Window totals per model, cost-desc — the server owns model ordering. */
  models: ModelUsage[];
  /**
   * Resolved window label: minutes as a string (e.g. "60"), "weekly", or
   * "fivehour" — the limit tokens only when a live snapshot anchored the span,
   * so `fivehour` without one comes back as "300".
   */
  window: string;
  /** Resolved window span in minutes (weekly resolves to the elapsed span). */
  windowMinutes: number;
  /** Window start — the partial-first-bucket boundary. */
  sinceIso: string;
  /** Server clock at query time — the right edge / freshness-shading anchor. */
  generatedAt: string;
}

export function svgEl(tag: string, attrs: Record<string, string> = {}): SVGElement {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

// --- where the keyboard was, across a rebuild --------------------------------
//
// Every repaint on this page throws away the nodes it repaints: `renderRoute`
// ends in `app.replaceChildren`, `replaceChartPanel` and the live poll swap a
// panel out from under themselves, and a focused element that leaves the
// document takes the focus with it to `<body>`. The reader's next press then
// goes nowhere and the way back is a tab from the top of the page — measured on
// the 393px strip: 28 stops back to the Codex switch.
//
// HERE rather than in `webclient.ts` for the ordinary reason this file exists:
// `chartwidth.ts` swaps a panel too, and it must not import the entry point.

/** A focused element, in terms that survive its node being replaced. */
export interface FocusSpot {
  /** The element itself — see `restoreFocus`'s first question. */
  node: Element;
  /** Tag + class — the frame both fields below are read inside. */
  key: string;
  /** The control's label, trimmed and bounded. */
  text: string;
  /** Its index among same-key elements, and how many there were. */
  nth: number;
  total: number;
}

function focusKey(node: Element): string {
  // `getAttribute`, not `className`: on an SVG element that property is an
  // `SVGAnimatedString`, and every one of them would stringify to the same
  // "[object SVGAnimatedString]" — so every focusable SVG node on the page (the
  // session timeline's `rect.tl-click`, which this file's callers do focus)
  // would share one key.
  //
  // UNPINNED, AND SAID SO RATHER THAN COUNTED AS COVERED: happy-dom gives SVG
  // elements a plain string `className`, so the substitution passes the whole
  // suite. It is a real difference in a browser and a mutation of this line
  // survives; the guard is this comment and the check is in the acceptance run.
  return `${node.tagName}|${node.getAttribute("class") ?? ""}`;
}

/** Enough of the label to identify a control, and not a whole panel's prose. */
function focusText(node: Element): string {
  return (node.textContent ?? "").trim().slice(0, 40);
}

/**
 * Every element with the same tag and class, in document order.
 *
 * A `*` SCAN, not `querySelectorAll(tag)`, which is what this was first — and
 * the reason is one measurement rather than the one first written here. The
 * worry was case: SVG keeps its tag names camelCased and CSS type selectors are
 * ASCII case-insensitive in an HTML document. Checked in Chrome, that worry is
 * unfounded (`querySelectorAll("foreignObject")` and even `"FOREIGNOBJECT"`
 * both match it). What DOES break is that a tag name is not necessarily a valid
 * SELECTOR at all: an element in a prefixed namespace answers `x:widget`, and
 * `querySelectorAll("x:widget")` THROWS SyntaxError — inside a repaint, where
 * an exception costs the reader the panel. Nothing on this page has such a name
 * today; the scan costs about half a millisecond against the tag scan's 0.02ms
 * (measured on the real overview twice, on two machines: 3,750 elements/0.54ms
 * and 3,778/0.45ms — a third run on a loaded machine said 0.98ms, so read it as
 * ~0.5ms and not as a constant) and removes the question instead of betting on
 * it, on a path that runs once per rebuild and only when something is focused.
 *
 * Exported for the test that pins the scan finding a namespaced node at all.
 * Nothing else outside this file calls it.
 */
export function focusPeers(key: string): Element[] {
  return [...document.querySelectorAll("*")].filter((n) => focusKey(n) === key);
}

/**
 * Where the keyboard is, or null if it is nowhere — which on an unattended page
 * is the normal answer, and the reason nothing above runs at all then.
 */
/**
 * A subtree that carries its own focus across its own repaints, and whose
 * controls this key must therefore never try to identify.
 *
 * ONE ATTRIBUTE RATHER THAN A CLASS THIS FILE KNOWS: what disqualifies a
 * subtree is not being the live panel, it is the pair of properties the live
 * panel happens to have — controls that are LABEL-IDENTICAL across rows, in an
 * order that changes between renders. Both halves of the key then answer with a
 * neighbour, and on that panel a neighbour is a different session: Enter opens
 * its subagent tree, or attaches to its terminal. Measured four times across
 * three rounds of review, twice after a fix that was supposed to have closed it.
 *
 * DECLINED AT CAPTURE, so it holds for every caller and every timer. Skipping
 * the restore in one caller was the third attempt: `repaintLive` stopped
 * calling it, and the 60s route render — which rebuilds the SAME panel through
 * a different path — went on landing the keyboard on the wrong session.
 */
const FOCUS_OWNER = "[data-focus-owner]";

export function captureFocus(): FocusSpot | null {
  const active = document.activeElement;
  if (!active || active === document.body || active === document.documentElement) return null;
  if (active.closest?.(FOCUS_OWNER)) return null;
  const key = focusKey(active);
  const peers = focusPeers(key);
  return {
    node: active,
    key,
    text: focusText(active),
    nth: peers.indexOf(active),
    total: peers.length,
  };
}

/**
 * Put it back, if the rebuilt page still has that spot — and NOTHING if it
 * cannot say which spot that is.
 *
 * THREE FIELDS BECAUSE NO ONE OF THEM IS ENOUGH, and each failed on a real
 * control on this page first:
 *   * TEXT alone is wrong for the Codex switch, which RELABELS ITSELF on the
 *     press that rebuilds it ("codex on" → "codex off"), so a key carrying the
 *     old label matches nothing in the new tree.
 *   * POSITION alone is wrong for the eleven-stop window scale, whose buttons
 *     carry no class at all (`windowButton`) — "the 4th classless BUTTON in the
 *     document" is a different stop the moment anything earlier on the page
 *     gains one.
 *   * TAG + CLASS frames both and settles neither.
 * So an unambiguous label picks the target, and position is the fallback.
 *
 * AND THE FALLBACK IS REFUSED WHEN THE FIELD CHANGED SIZE. Five `▾ more`
 * buttons on the live panel share a label, so an ambiguous key there falls to
 * position — and a session ending between two renders makes position address a
 * DIFFERENT session's control. Landing the focus somewhere the reader did not
 * put it is worse than dropping it, so a changed peer count drops it.
 *
 * `preventScroll` because this runs on a timer nobody pressed: the default
 * `focus()` scrolls its element into view, and measured from a scrolled phone
 * page that is a jump from 1300 to 844.
 */
export function restoreFocus(spot: FocusSpot | null): void {
  if (!spot) return;
  // NOTHING TO PUT BACK IF NOTHING WAS TAKEN. A caller that replaces one panel
  // usually has the reader's focus somewhere else entirely — in the search
  // palette, in a different panel, on the header — and restoring a spot that
  // was never disturbed can only move it: same key, same peer count, different
  // order resolves `peers[nth]` to a sibling.
  //
  // BOTH HALVES, and the second is not implied by the first: a node can survive
  // a rebuild and still have LOST the focus (blurred, or made `inert` under a
  // modal), and that is a restore worth doing. Only "still there AND still
  // focused" means nothing happened.
  //
  // NOT A GUARD FOR THE LIVE PANEL, though an earlier version of this comment
  // claimed it was: `swapLivePanel` keeps a row's element but
  // `replaceChildren`s its contents, so every focusable descendant there is
  // destroyed on every poll and this arm could never have fired for it. That
  // panel does not call this function at all — see `repaintLive`.
  if (spot.node.isConnected && document.activeElement === spot.node) return;
  const peers = focusPeers(spot.key);
  const named = peers.filter((n) => focusText(n) === spot.text);
  // POSITION IS THE FALLBACK, refused when the field changed size.
  //
  // WHAT NEITHER HALF OF THIS KEY CAN DO, learned from the caller that is no
  // longer here: identify a ROW. The live panel's controls are label-identical
  // across sessions and it re-sorts them on every poll, so both branches answer
  // with a neighbour — and an opt-out for the positional half was not enough,
  // because when the reader's own session leaves the payload the last remaining
  // control is unique and the LABEL branch fires instead. A repaint that
  // reorders identical controls needs an identity (`swapLivePanel` keys on
  // `data-session`), not a weaker version of this.
  const positional = peers.length === spot.total ? peers[spot.nth] : undefined;
  const target = named.length === 1 ? named[0] : positional;
  (target as HTMLElement | undefined)?.focus?.({ preventScroll: true });
}

// --- the body scroll lock ----------------------------------------------------

/**
 * How many dialogs currently hold the page's scroll lock.
 *
 * ONE OWNER FOR ALL THREE, which is the fix `webclient.ts` named and deferred at
 * `savedPickerOverflow` ("the real fix is one shared owner registry for all
 * three dialogs, which is a refactor of three modules"). Each of the window
 * picker, the search palette and the agent sheet used to keep its own
 * `savedBodyOverflow` string, and they stack: the palette opens over the picker,
 * captures the picker's `"hidden"` as the value to restore, and puts it back on
 * its own close — leaving the page unscrollable with no dialog on screen until a
 * reload. That was a measured, reachable sequence (picker -> Cmd-K -> rotate ->
 * Escape), and it is what a per-dialog string cannot fix: the outer value is
 * only knowable to whoever locked FIRST.
 *
 * A depth counter knows. The first locker saves the page's own overflow and the
 * last unlocker restores it; the ones in between change nothing, which is
 * exactly what "a dialog above me also wants the page still" means. The
 * `isSearchPaletteOpen()` special case the picker used to carry is gone with it
 * — it was one hard-coded pair out of the three that can nest.
 *
 * Callers must be IDEMPOTENT about their own hold (`if (!holding) { lock();
 * holding = true; }`), which is how each of the three is written: a re-open
 * without a close would otherwise take a second count that nothing ever
 * releases.
 */
let scrollLockDepth = 0;
/** The page's own `overflow` from before the FIRST lock, or null when free. */
let scrollLockSaved: string | null = null;

/**
 * Take a hold on the page's scroll lock. Pairs with `unlockBodyScroll`.
 *
 * THE ASSIGNMENT IS OUTSIDE THE DEPTH TEST on purpose: the counter is this
 * module's belief about the DOM, and anything else may write
 * `document.body.style.overflow` behind it. Re-asserting is idempotent at
 * depth > 0 — the value being written is the value already there — and it is
 * what stops one desync from disabling the lock for every later caller. The
 * SAVED value is still taken only at depth 0, which is the whole point of the
 * counter: the outer value is only knowable to whoever locked first.
 */
export function lockBodyScroll(): void {
  if (scrollLockDepth === 0) scrollLockSaved = document.body.style.overflow;
  document.body.style.overflow = "hidden";
  scrollLockDepth++;
}

/** Release one hold; the page scrolls again when the last one goes. */
export function unlockBodyScroll(): void {
  // Never below zero: an unmatched release would otherwise let the NEXT lock
  // read a negative depth and never restore anything.
  if (scrollLockDepth === 0) return;
  scrollLockDepth--;
  if (scrollLockDepth === 0) {
    document.body.style.overflow = scrollLockSaved ?? "";
    scrollLockSaved = null;
  }
}

/** How many dialogs hold the lock — for tests, which have no other view of it. */
export function bodyScrollLockDepth(): number {
  return scrollLockDepth;
}

/**
 * Drop every hold and forget the saved value. TESTS ONLY.
 *
 * `bun test` runs every file in one process, so this counter outlives a test
 * file the way a real page's would not: a case that opens a dialog and throws
 * before its close leaks a hold into whatever file runs next, and the fixtures
 * that write `document.body.style.overflow = ""` directly cannot clear it. The
 * re-assert in `lockBodyScroll` makes a leak survivable; this makes it visible,
 * by letting a `beforeEach` start from a known depth.
 */
export function resetBodyScrollLockForTest(): void {
  scrollLockDepth = 0;
  scrollLockSaved = null;
}
