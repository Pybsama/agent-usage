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
