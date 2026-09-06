// The LEAF of the live layer: the validators and identity regexes the three
// unauthenticated ingresses share, and nothing else.
//
// WHY THIS FILE EXISTS, AND WHY IT MAY NOT GROW. `events.ts` and
// `live-format.ts` are browser-bundle modules; both used to take these symbols
// from `heartbeat.ts`, which imports `node:fs` and `node:path`. A named import
// is not a tree-shaking hint to a bundler that has to evaluate the module for
// its side effects: the 647-line `HeartbeatStore` (`heartbeat.ts:951-1597` as
// it stood at ca525b3, in a 1,768-line file) — plus a stubbed `node:fs` and a
// 10 KB inlined `node:path` polyfill — rode into `/app.js` behind five string
// helpers. Hoisting them here cuts the edge at its source
// rather than asking the bundler to be clever.
//
// So the bar for anything added here is: it must reach `node:*`, `bun:sqlite`
// and the store through NOTHING. `test/server.test.ts`'s import-graph guard
// enforces that from the other side.
//
// `heartbeat.ts` re-exports every symbol below, so the server-side callers that
// have always spelled these `from "./heartbeat"` still can — there is one
// definition either way, and moving them was not an occasion to churn six
// import blocks.

/**
 * How recently a host must have reported a sweep to count as reaper-covered.
 *
 * Ten minutes is ten sweep intervals: long enough that a missed pass, a slow
 * boot or a machine that was briefly asleep does not flap the bound, short
 * enough that a launchd job that has genuinely died tightens the bound the same
 * hour rather than the next day.
 */
export const REAPER_FRESH_MS = 10 * 60_000;

/**
 * Session ids are uuids; anything else is a malformed or hostile sender.
 *
 * Exported since PR 6: `parseHookEvent` validates the same id space (it comes
 * from the same CLI) and must apply the same rule, at full length, rather than
 * carrying a second copy that can drift.
 */
export const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * `hostname -s`, held to the same charset as the session id.
 *
 * Not cosmetic: the raw host is a map-key component, is echoed into
 * `/api/live`'s `unaliasedHosts`, and reaches `console.warn` — where an
 * unvalidated newline would forge log lines. Truncating instead of rejecting
 * would also let one machine occupy several host groups by suffix, so anything
 * off-charset (or over-long) is refused outright.
 */
export const HOST_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Strip a CLI-authored free-text field down to one harmless line, or null.
 *
 * Two ingresses now carry such a field — the `Notification` hook's `message` and
 * (PR 8) the tool-tail's input summary — and both are strings the CLI writes but
 * the USER's prompt fills: the summary of a `Bash` call is the command line
 * verbatim. One definition, so there is one place for the rules below to be
 * right rather than two places for one of them to relax.
 *
 * The message is written by the CLI but its content is not: it names a tool and
 * can quote a command, so it carries whatever a prompt put there. Control
 * characters go first — a newline in this field would forge a log line the same
 * way an unvalidated host would (see `HOST_RE`) — then it is collapsed to
 * single spaces and cut to the caller's cap. Escaping for HTML is NOT done
 * here: the panel appends it as a text node, and pre-escaping would put
 * `&amp;` on the row.
 *
 * "One harmless line" also means one line that READS as what it is, so the BIDI
 * overrides and isolates go with the C0 controls. They are invisible characters
 * that reorder everything after them, which on a row whose entire job is to
 * tell you which tool you are about to authorize is the difference between a
 * message and a disguise.
 */
export function sanitizeOneLine(raw: unknown, max: number): string | null {
  if (typeof raw !== "string") return null;
  // Control characters as ESCAPES, never literally: a literal NUL in a source
  // file makes git treat it as binary and makes grep stop finding this line.
  //
  // The invisible-direction set is the overrides and isolates AND the three
  // bare marks - LRM, RLM, ALM - which reorder just as silently and survived
  // this filter verbatim. ZWSP joins them because it is invisible AND not
  // whitespace to `\s`: without it a ZWSP-only line returned a blank-looking
  // string rather than the null this function promises.
  const oneLine = raw
    .replace(/[\u0000-\u001f\u007f\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!oneLine) return null;
  // The ellipsis is part of the contract rather than decoration: a command cut
  // mid-token must not read as the whole command. It costs one of the `max`
  // characters, so the result is never longer than `max`.
  if (oneLine.length <= max) return oneLine;
  let cut = oneLine.slice(0, max - 1);
  // `slice` counts UTF-16 units, so a cut landing inside an astral pair (emoji
  // are routine in model prose) leaves a lone high surrogate that renders as
  // U+FFFD. Drop the half instead of shipping it.
  const lead = cut.charCodeAt(cut.length - 1);
  if (lead >= 0xd800 && lead <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/**
 * Cap a string field, or return null when it isn't a usable string.
 *
 * Exported for `events.ts`, which validates a third body off the same
 * unauthenticated ingress and had an identical private copy. One definition,
 * because "what counts as a usable string here" is one decision.
 */
export function str(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!t) return null;
  return t.length > max ? t.slice(0, max) : t;
}

/** A finite number in [min, max], or null. Rejects (rather than clamps) NaN. */
export function num(v: unknown, min: number, max: number): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  if (v < min || v > max) return null;
  return v;
}

/**
 * The identity preamble every one of the three live ingresses runs: the decoded
 * body must be a plain object carrying a charset-valid `host` and `sessionId`.
 *
 * Shared rather than copied because the strictness is the security property, not
 * a style: both fields are validated at FULL length and never truncated first (a
 * 400-char session id sliced to 128 would be accepted as some other session's
 * prefix, and a truncated hostname would silently found a host group), and three
 * copies of that rule is three places for one of them to relax.
 */
export function parseIdentity(
  raw: unknown,
): { o: Record<string, unknown>; host: string; sessionId: string } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const host = typeof o.host === "string" ? o.host.trim() : "";
  if (!HOST_RE.test(host)) return null;
  const sessionId = typeof o.sessionId === "string" ? o.sessionId.trim() : "";
  if (!SESSION_ID_RE.test(sessionId)) return null;
  return { o, host, sessionId };
}
