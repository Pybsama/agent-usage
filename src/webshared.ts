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

/** A lone high surrogate at the very end — the half of an emoji a slice can leave. */
export const LONE_HIGH_SURROGATE_END = /[\uD800-\uDBFF]$/;

/**
 * Its mirror, for a cut at the OTHER end: the LOW half an emoji is left with
 * when a string is sliced from the front (`railFilePath` in format.ts cuts paths
 * that way, so the file name at the end survives). Both halves of the pair need
 * a guard, because both halves of the pair get orphaned.
 */
export const LONE_LOW_SURROGATE_START = /^[\uDC00-\uDFFF]/;
