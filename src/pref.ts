// Every `localStorage` touch the dashboard makes, in one place, behind a
// try/catch.
//
// `localStorage` is not a plain object: the property access itself THROWS a
// SecurityError when the browser has blocked storage for the origin (a
// third-party context, "block all cookies", some private modes). Four of
// webclient.ts's five reads ran unguarded, and three of those at MODULE SCOPE —
// where a throw is not a preference that failed to load, it is the whole client
// module failing to evaluate, and a blank page. Only the timeline-effort pair
// was guarded, and only because that blank page had already happened once.
//
// THE WRITE PATH MOVED TOO, and it is the less obvious half. Four of the five
// `setItem` calls were unguarded as well; none of them is at module scope, so
// none could blank the page, but each sat inside a click handler and a throw
// there abandons the rest of that handler — the repaint, the tab swap, the chart
// rebuild — leaving a control's label one press ahead of what it controls.
// `writePref` swallows the throw instead, which is safe here for one specific
// reason and not in general: all four callers set their in-memory state FIRST
// and persist second, so a swallowed write loses the preference at reload and
// nothing else.
//
// A miss and a blocked read are deliberately the same answer (`null`): every
// caller here already has a default for "nothing stored", and the default is a
// perfectly good answer for a reader whose browser will not keep preferences.

/** The stored value for `key`, or null — including when storage is blocked. */
export function readPref(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/**
 * Persist `key`, or silently don't.
 *
 * Never throws, because every caller sets its in-memory state first and then
 * calls this: a throwing `setItem` used to abort the click handler mid-way,
 * leaving a button's label one press behind the panel it controls.
 */
export function writePref(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Not persisted; this page still honours the choice for its own lifetime.
  }
}
