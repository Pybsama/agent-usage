// The handful of browser helpers BOTH `webclient.ts` and `agentsheet.ts` need.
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

/** A lone high surrogate at the very end — the half of an emoji a slice can leave. */
export const LONE_HIGH_SURROGATE_END = /[\uD800-\uDBFF]$/;

/**
 * Its mirror, for a cut at the OTHER end: the LOW half an emoji is left with
 * when a string is sliced from the front (`railFilePath` in format.ts cuts paths
 * that way, so the file name at the end survives). Both halves of the pair need
 * a guard, because both halves of the pair get orphaned.
 */
export const LONE_LOW_SURROGATE_START = /^[\uDC00-\uDFFF]/;
