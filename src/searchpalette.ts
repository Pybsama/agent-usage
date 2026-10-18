// The SEARCH PALETTE: the type-ahead over `/api/search` that opens on ⌘K.
//
// WHY IT IS ITS OWN MODULE, and not another 500 lines of `webclient.ts`: the
// same reason `agentsheet.ts` and `liveview.ts` are (see their headers). The
// entry point is already 6800 lines, and everything that is actually hard about
// a type-ahead — a debounce, out-of-order responses, a result list that must not
// blank while the next request is in flight — is invisible in a screenshot and
// obvious in a keystroke. Here it is one importable surface with one entry
// (`openSearchPalette`) and one exit (`closeSearchPalette`), and happy-dom can
// drive both against a stubbed `fetch`.
//
// THE ONE-WAY IMPORT RULE, unchanged: this module imports NOTHING from
// `webclient.ts`. It needs two things the entry point owns — a way to open the
// palette from a header button, and the guarantee that a NAVIGATION tears it
// down — and both go the other way: `mount()` calls in, and its `hashchange`
// listener calls `closeSearchPalette`.
//
// WHERE IT MOUNTS is `document.body`, NOT `#app`, and that is a fix rather than
// a preference. The palette is `position: fixed`, so the parent buys it nothing
// in layout — and inside `#app` it is destroyed by any `app.replaceChildren`
// that is not a navigation. Reproduced in headless Chrome against the live
// corpus: press the header button ~0.9 s after load, while the bootstrap
// `renderRoute` is still awaiting its fetches, and the palette opens and then
// silently vanishes when that render swaps `#app` — leaving `paletteRoot` set,
// so `isSearchPaletteOpen()` reads true, the reader types into a detached input
// and the 60 s overview refresh (which that predicate gates) never runs again.
//
// On `document.body` the ONE teardown is `closeSearchPalette`, which is why it
// is exported and why `webclient.ts` calls it from the `hashchange` listener: a
// navigation still closes the palette, and it is the only thing that does. NOT
// from `renderRoute` — that runs for background refreshes too (a window toggle,
// the 60 s overview poll), and closing there took the palette away from readers
// who had merely clicked "30d" a second before pressing ⌘K.
//
// NAVIGATION IS THE POINT. A result row is an `<a href="#/session/…">`, so the
// row a reader ⌘-clicks opens in a tab and the one they click plainly lands on
// the drill-down this dashboard already has. A session the text index knows but
// the usage table does not (`exists: false`) is NOT a link — see `resultRow`.

import { formatRelative } from "./format";
import { el, projectLabel } from "./liveview";
import { readPref, writePref } from "./pref";
import type { SearchResult, SearchSessionHit } from "./search";
import {
  capQuery,
  isSearchSort,
  SEARCH_CANDIDATE_LIMIT,
  SEARCH_DEFAULT_SORT,
  SEARCH_KINDS,
  SEARCH_MIN_QUERY_CHARS,
  SNIPPET_MARK_CLOSE,
  SNIPPET_MARK_OPEN,
  type SearchKind,
  type SearchSort,
} from "./searchshared";
import {
  getJSON,
  lockBodyScroll,
  LONE_HIGH_SURROGATE_END,
  unlockBodyScroll,
} from "./webshared";

/** The `/api/search` envelope: `SearchResult` plus what the route adds. */
export interface SearchResponse extends SearchResult {
  generatedAt: string;
  /**
   * Why an empty answer is empty, when the reason is not "nothing matched" —
   * today only "q is shorter than the floor". The palette never sends one of
   * those (see `runSearch`), but it renders the field if it ever arrives rather
   * than showing "no results" for a request that was not a search.
   */
  reason?: string;
}

/**
 * How long the field sits still before the request goes out.
 *
 * 100 ms is a HUMAN number, not a server one: it is
 * below the ~150 ms at which a type-ahead stops feeling attached to the
 * keyboard, and above the ~50 ms inter-keystroke gap of ordinary typing, so a
 * word typed at speed costs one request instead of eight. The cost of being
 * wrong in the slow direction is bounded anyway — see the monotonicity rule on
 * `runSearch`: a request in flight never blanks what is already on screen.
 */
export const SEARCH_DEBOUNCE_MS = 100;

/** Projects offered as facet chips. Beyond this the row is scroll, not choice. */
const FACET_PROJECT_MAX = 8;

/** Snippet text is one line; the server already cut it to ~40 tokens. */
const SNIPPET_CLAMP = 320;

// --- Pure helpers (the half worth testing on its own) -------------------------

/**
 * Split a server snippet into plain and highlighted runs.
 *
 * THE INJECTION BOUNDARY of this feature, and the reason the server marks hits
 * with STX/ETX instead of `<mark>` (see `SNIPPET_MARK_OPEN`): the snippet is
 * transcript text copied verbatim, so it contains `<script>` — this corpus has
 * 500+ rows that do — and any path that reaches `innerHTML` with it is a
 * cross-site scripting bug on the dashboard's own data. This function is the
 * only reader of the markers, it returns STRINGS, and `renderSnippet` puts them
 * in the document as TEXT NODES. Nothing downstream parses HTML.
 *
 * TOLERANT OF A MALFORMED RUN, because a snippet is a CUT: `snippet()` can end
 * mid-highlight, which leaves an STX with no ETX. That tail renders as
 * highlighted (it is a match — that is what the marker said) rather than
 * spilling a control character into the page. A stray ETX in unmarked text is
 * dropped for the same reason: a control character has no glyph and no meaning
 * in prose, so rendering one is never the right answer.
 */
export function snippetSegments(snippet: string): Array<{ text: string; mark: boolean }> {
  const out: Array<{ text: string; mark: boolean }> = [];
  const push = (text: string, mark: boolean): void => {
    // Unmarked runs may still carry an orphaned close marker; marked runs cannot
    // (they were bounded by one).
    const clean = mark ? text : text.split(SNIPPET_MARK_CLOSE).join("");
    if (clean) out.push({ text: clean, mark });
  };
  let i = 0;
  while (i < snippet.length) {
    const open = snippet.indexOf(SNIPPET_MARK_OPEN, i);
    if (open === -1) {
      push(snippet.slice(i), false);
      break;
    }
    if (open > i) push(snippet.slice(i, open), false);
    const close = snippet.indexOf(SNIPPET_MARK_CLOSE, open + 1);
    if (close === -1) {
      push(snippet.slice(open + 1), true);
      break;
    }
    push(snippet.slice(open + 1, close), true);
    i = close + 1;
  }
  return out;
}

/**
 * One session's hit count, as a claim the response can actually support.
 *
 * `approximate` means the candidate scan filled its 500-row window, so every
 * `hits` is a FLOOR — the corpus holds at least this many and the scan stopped
 * looking. "16+" says that; a bare "16" would be a number the server never
 * promised. Exact answers print exactly.
 */
export function hitsLabel(hits: number, approximate: boolean): string {
  const n = approximate ? `${hits}+` : `${hits}`;
  return `${n} ${hits === 1 && !approximate ? "hit" : "hits"}`;
}

/**
 * The footer's account of the whole answer: how much of the corpus this ranking
 * actually saw. Approximate reads "500+ matching lines" — the cap, not the
 * count, because past the cap the count is unknown.
 *
 * IT SAYS "ranked" ONLY WHEN THE ANSWER WAS RANKED. Under `sort=recent` the
 * capped window is the same 500 newest-indexed lines, but calling that a ranking
 * would tell a reader the top row won on relevance when it won on date — and it
 * is the sampled answer, the one where the caveat matters, that would say it.
 */
export function matchesLabel(res: SearchResult): string {
  if (res.approximate)
    return `${res.candidateLimit}+ matching lines — ${
      res.sort === "recent" ? "took" : "ranked"
    } the newest ${res.candidateLimit}`;
  const n = res.candidates;
  return `${n} matching line${n === 1 ? "" : "s"}`;
}

/**
 * The order the answer came back in, for the status line — and only when it is
 * not the default.
 *
 * The chips already show it, but the preference PERSISTS across reloads (see
 * `SEARCH_SORT_PREF`), so the reader who meets a newest-first list is often not
 * the one who chose it: they opened ⌘K a day later and got a top row that is not
 * the best match, with nothing in the sentence under the field to say why.
 *
 * Read off the RESPONSE and not off `sortMode`. Today the two cannot disagree —
 * an answer is accepted only when its URL is the wanted one, and the wanted URL
 * encodes `sortMode` — so this is not a race being fixed but a rule being kept:
 * the status line describes the ANSWER, like every other clause in it
 * (`matchesLabel`, the session count), and the server echoes `sort` precisely so
 * a client never has to describe rows from its own intentions.
 */
export function sortLabel(sort: SearchSort): string {
  return sort === "recent" ? "newest first" : "";
}

/**
 * The request URL for one query + facet + sort state. Exported for the test that
 * pins it.
 *
 * THE DEFAULT SORT IS OMITTED, and that is load-bearing rather than tidy: the
 * URL is this palette's request IDENTITY (see `wantedUrl`), so a `sort=rank`
 * that appeared in it would make every already-answered URL from before this
 * option a miss — the dedupe against `shownUrl`, the `inFlight` set and the
 * facet pool's key all compare strings. Spelling the default as its absence
 * keeps "the search I ran a moment ago" one URL, not two.
 */
export function searchUrl(
  q: string,
  f: {
    kind?: SearchKind | null;
    project?: string | null;
    host?: string | null;
    sort?: SearchSort | null;
  } = {},
): string {
  const p = new URLSearchParams({ q });
  if (f.kind) p.set("kind", f.kind);
  if (f.project) p.set("project", f.project);
  if (f.host) p.set("host", f.host);
  if (f.sort && f.sort !== SEARCH_DEFAULT_SORT) p.set("sort", f.sort);
  return `/api/search?${p.toString()}`;
}

// --- Palette state -----------------------------------------------------------

let paletteRoot: HTMLElement | null = null;
let paletteScrim: HTMLElement | null = null;
let paletteInput: HTMLInputElement | null = null;
let resultsNode: HTMLElement | null = null;
let statusNode: HTMLElement | null = null;
let facetsNode: HTMLElement | null = null;
/** Whether THIS palette holds one of the shared scroll lock's counts. */
let paletteHoldsScrollLock = false;
let restoreFocusTo: HTMLElement | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * REQUEST IDENTITY IS THE URL, and `wantedUrl` is the one the palette's CURRENT
 * state (field + chips) asks for — null while the field is under the floor.
 *
 * This replaces a sequence-number scheme that answered the wrong question. A
 * sequence says which request is NEWER; what the palette needs to know is
 * whether an arriving answer is the one it still wants. The two differ every
 * time the reader goes BACK to a state they were in — and each difference was
 * reproduced:
 *
 *   * Type `har` → `hard`; the slow `har` answer lands first and is accepted;
 *     delete back to `har`. The URL dedupe sees `har` already on screen and
 *     issues nothing, then `hard`'s answer arrives with a HIGHER sequence and is
 *     accepted: the field says `har`, the rows say `hard`, permanently.
 *   * Toggle a project chip off while its filtered request is in flight. No new
 *     request goes out (the unfiltered URL is the one on screen), the filtered
 *     answer lands and is accepted, and the reader is left looking at filtered
 *     rows with `aria-pressed="false"` on every chip — the filter is applied and
 *     there is nothing on screen that says so, nor anything to click to undo it.
 *
 * The rule that fixes both is one line: ACCEPT AN ANSWER ONLY IF ITS URL IS THE
 * WANTED ONE AT THE MOMENT IT ARRIVES. Out-of-order answers still fall out for
 * free (an overtaken request's URL is by definition not the wanted one), and a
 * dropped answer re-issues the wanted request if nothing is carrying it — the
 * step the sequence scheme could not take, because it had no name for "what we
 * want" that survived the response it was waiting for.
 */
let wantedUrl: string | null = null;

/**
 * Every request URL currently out. A SET, not a single slot: the old single
 * `inFlightUrl` was nulled by whichever response landed first, so the dedupe
 * stopped seeing the other one and the next keystroke re-issued a request that
 * was already in flight.
 */
const inFlight = new Set<string>();

/** The answer currently on screen, and the URL that produced it. */
let shown: SearchResponse | null = null;
let shownUrl: string | null = null;

/** Facet selection. Null is "any". */
const filters: { kind: SearchKind | null; project: string | null; host: string | null } = {
  kind: null,
  project: null,
  host: null,
};

/**
 * Result ORDER — relevance or newest-first. NOT part of `filters`, deliberately:
 * it narrows nothing, so it must not make an empty answer read as filtered
 * ("no sessions match … with the active filters" plus a Clear filters button, for
 * a query that genuinely has no hits in either order), and "Clear filters" must
 * not silently put the order back.
 *
 * PERSISTED, unlike the chips. The facets are per-question and survive only a
 * close (see `closeSearchPalette`); the order is a reader's standing preference —
 * someone who searches their transcripts by date wants that tomorrow too — and
 * it is the one piece of palette state that costs nothing to be wrong about,
 * since it changes no result's membership. Read through `pref.ts`, so blocked
 * storage is a default and not a throw.
 */
const SEARCH_SORT_PREF = "searchSort";
let sortMode: SearchSort = readStoredSort();

function readStoredSort(): SearchSort {
  const raw = readPref(SEARCH_SORT_PREF);
  return raw !== null && isSearchSort(raw) ? raw : SEARCH_DEFAULT_SORT;
}

/**
 * The project/host values the chips offer, and the URL they were derived from.
 *
 * Derived from results rather than from a projects endpoint on purpose: the
 * dashboard knows ~90 projects and a search for `hardening` concerns four of
 * them, so a full list is a scroll where a derived one is a choice. It is
 * derived from an answer that carries NO project/host narrowing for the same
 * reason: a filtered answer holds one project, and refreshing the pool from it
 * would collapse the row to the chip you just clicked and take away every way
 * back.
 *
 * `facetPoolUrl` is what makes the pool follow the QUERY while a filter is up.
 * The old rule ("skip the refresh while a narrowing facet is active") had no
 * such state and was therefore permanent: pick a project, keep typing, and the
 * chips still offered the PREVIOUS query's projects — clicking one gave zero
 * rows and an empty state that named the query and never mentioned the filter.
 * Now the pool is keyed by the unfiltered URL it came from, and a query change
 * under an active filter fetches that URL (see `ensureFacetPool`).
 */
let facetPool: { projects: string[]; hosts: string[] } = { projects: [], hosts: [] };
let facetPoolUrl: string | null = null;
/** The pool request in flight, if any. Tracked apart from `inFlight`: it paints
 *  chips only, and must never be mistaken for the answer the rows come from. */
let poolInFlightUrl: string | null = null;

/**
 * Issue counter for pool requests — their identity, since the URL is not one.
 *
 * The same pool URL can be out twice (type forward, then back), and a handler
 * that recognized itself by URL let the stale copy claim the state and the fresh
 * copy be discarded. Only the newest issue may touch `facetPool`.
 */
let poolSeq = 0;

/** Keyboard selection into the result list, as an index into `shown.sessions`. */
let selIdx = -1;

// --- Rendering ---------------------------------------------------------------

/**
 * The palette's one empty/holding state: the below-floor hint, "Searching…",
 * "no results". One builder rather than three literal `el("div", …)` calls, so
 * the class and the shape cannot drift between them.
 */
function emptyState(...content: (Node | string)[]): HTMLElement {
  return el("div", { class: "sp-empty" }, ...content);
}

/** The snippet, as text nodes and `<mark>`s. Never `innerHTML`. */
function renderSnippet(snippet: string): HTMLElement {
  const line = el("div", { class: "sp-snip" });
  // The clamp must not leave the high half of a surrogate pair at the cut — the
  // same rule as the repo's five other clamp sites, and the same helper.
  const src =
    snippet.length > SNIPPET_CLAMP
      ? snippet.slice(0, SNIPPET_CLAMP).replace(LONE_HIGH_SURROGATE_END, "") + "…"
      : snippet;
  for (const seg of snippetSegments(src)) {
    if (seg.mark) line.append(el("mark", { class: "sp-mark" }, seg.text));
    else line.append(document.createTextNode(seg.text));
  }
  return line;
}

/** Absolute local time, for the `title` behind every relative date. */
function absTime(iso: string): string {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toLocaleString() : iso;
}

/**
 * One result row.
 *
 * NAVIGABLE ONLY WHEN THE SESSION EXISTS. The text index and the usage table are
 * filled by different passes, so a session can be searchable without being
 * costable — and `#/session/<id>` for one of those is a page with nothing on it.
 * Those rows render as a `<div>` with a "no usage data" pill instead of an
 * `<a>`: not a dead link, not a link at all.
 */
function resultRow(hit: SearchSessionHit, approximate: boolean, selected: boolean): HTMLElement {
  const navigable = hit.exists;
  const cls = `sp-row${navigable ? "" : " sp-row-dead"}${selected ? " sp-row-sel" : ""}`;
  const row = navigable
    ? el("a", {
        class: cls,
        href: `#/session/${encodeURIComponent(hit.sessionId)}`,
        role: "option",
        "aria-selected": selected ? "true" : "false",
      })
    : el("div", {
        class: cls,
        // Announced as a disabled option rather than as plain text: it IS a
        // result, it just cannot be opened.
        role: "option",
        "aria-selected": selected ? "true" : "false",
        "aria-disabled": "true",
      });
  row.addEventListener("click", (e) => {
    // A MODIFIED CLICK IS THE BROWSER'S. ⌘/Ctrl/Shift/middle on a real `href`
    // opens a tab or a window, and that is a thing to open a search result in
    // — so those fall through untouched, palette and all. Only the plain
    // left-click is ours, and it takes the same path Enter does (close, then
    // navigate) rather than letting the default fire against a node this
    // handler is about to remove.
    const me = e as MouseEvent;
    if (me.metaKey || me.ctrlKey || me.shiftKey || me.altKey || (me.button ?? 0) !== 0) return;
    e.preventDefault();
    // BOUND ON THE DEAD ROW TOO, which is not a no-op: `activate` answers an
    // `exists: false` row with the status line that explains why it does not
    // open. Without it a click on one was SILENT — the row visibly a result, the
    // pointer the only input that got no answer, and the explanation reachable
    // only by selecting the row with the arrows and pressing Enter.
    activate(hit);
  });
  const head = el("div", { class: "sp-head" });
  head.append(
    el("span", { class: "sp-project", title: hit.project }, projectLabel(hit.project)),
    el("span", { class: "pill sp-host" }, hit.host),
    el(
      "span",
      { class: "sp-date", title: `last match ${absTime(hit.latestMatch)}` },
      formatRelative(hit.latestMatch),
    ),
  );
  const hits = el(
    "span",
    {
      class: "sp-hits",
      title: approximate
        ? `at least ${hit.hits} matching lines in this session — the scan stopped at ${SEARCH_CANDIDATE_LIMIT} candidates`
        : `${hit.hits} matching lines in this session`,
    },
    hitsLabel(hit.hits, approximate),
  );
  head.append(hits);
  if (!navigable)
    head.append(
      el(
        "span",
        {
          class: "pill sp-nodata",
          title:
            "this session is in the transcript index but has no usage rows, so there is no drill-down to open",
        },
        "no usage data",
      ),
    );
  row.append(head, renderSnippet(hit.snippet));
  // The quote's OWN date, when it is not the row's. The snippet comes from the
  // best-ranked line and the row's date from the newest one, so a session that
  // mentioned the term all afternoon has two — and dating the quote with the
  // row's date is dating it wrongly (see `SearchSessionHit.snippetTimestamp`).
  if (hit.snippetTimestamp && hit.snippetTimestamp !== hit.latestMatch)
    row.append(
      el(
        "div",
        { class: "sp-snip-date", title: absTime(hit.snippetTimestamp) },
        `quoted line: ${formatRelative(hit.snippetTimestamp)}`,
      ),
    );
  return row;
}

/**
 * The result list for one answer. Pure in its inputs — the palette's own state
 * only reaches it through the arguments — so a test can render an envelope
 * without opening anything.
 *
 * `filtered` says whether chips were narrowing the answer, because AN EMPTY
 * ANSWER MUST NAME ITS CAUSE. "No sessions match “q”" is a false statement when
 * a project chip is on and the corpus has forty matches in other projects, and
 * it is the exact state the reader lands in by picking a chip and then typing —
 * so the copy says which of the two it is, and offers the undo.
 */
export function renderResults(
  res: SearchResponse,
  selected = -1,
  filtered = false,
): HTMLElement {
  // `sp-results` carries no CSS (the scrolling box is `.sp-results-wrap`); it is
  // the hook the tests and any future rule select on.
  const list = el("div", { class: "sp-results", role: "listbox", "aria-label": "Search results" });
  if (!res.sessions.length) {
    if (res.reason) list.append(emptyState(res.reason));
    else if (filtered) {
      const box = emptyState(`No sessions match “${res.query}” with the active filters. `);
      const clear = el("button", { class: "sp-chip", type: "button" }, "Clear filters");
      clear.addEventListener("click", clearFilters);
      box.append(clear);
      list.append(box);
    } else list.append(emptyState(`No sessions match “${res.query}”.`));
    return list;
  }
  res.sessions.forEach((hit, i) => list.append(resultRow(hit, res.approximate, i === selected)));
  return list;
}

/** Repaint the list from `shown`, keeping the node the palette holds. */
function paintResults(): void {
  if (!resultsNode || !shown) return;
  resultsNode.replaceChildren(renderResults(shown, selIdx, anyFilter()));
  scrollSelectionIntoView();
}

/** Whether any chip is narrowing — what makes an empty answer ambiguous. */
function anyFilter(): boolean {
  return Boolean(filters.kind || filters.project || filters.host);
}

/** Drop every chip and re-run. The undo the empty state offers. */
function clearFilters(): void {
  filters.kind = null;
  filters.project = null;
  filters.host = null;
  paintFacets();
  runSearch();
}

/**
 * Forget everything a close deliberately KEEPS: the facet selection and the chip
 * pool (see `closeSearchPalette` for why they survive one).
 *
 * For the tests, which share one module instance across every case in the file —
 * without it "pick the alpha chip" in one case is still picked in the next, and
 * the leak stays invisible until some later case clicks that chip and toggles it
 * OFF. The app never calls this: the persistence is the feature.
 */
export function resetSearchPaletteFacets(): void {
  // THE SORT GOES FIRST, before `clearFilters` — which ends in `runSearch()`,
  // and a `runSearch` under the old `sortMode` issues a request this reset is
  // about to contradict: the chips repaint as "best match" while the in-flight
  // `sort=recent` answer is still the wanted URL, is accepted on arrival, and
  // leaves newest-first rows under a default-pressed chip row. That is the
  // permanent controls-disagree-with-the-page state `wantedUrl` exists to
  // prevent, reached through the reset itself.
  //
  // `clearFilters` deliberately does NOT touch the sort (it is not a filter, and
  // the app's Clear-filters button must not reorder the list). Here the point is
  // the opposite one: the sort is persisted, so without this reset a case that
  // picks "newest" leaves every later case in the file searching by date.
  sortMode = SEARCH_DEFAULT_SORT;
  clearFilters();
  facetPool = { projects: [], hosts: [] };
  facetPoolUrl = null;
  // AND THE POOL REQUEST IN FLIGHT. Nulling `facetPoolUrl` alone leaves
  // `ensureFacetPool` returning early on `url === poolInFlightUrl` for a request
  // whose answer this reset has already decided to ignore — so the next query
  // asks for no pool at all and the chip row stays empty. `closeSearchPalette`
  // clears both; a reset that clears one is the half-state.
  poolInFlightUrl = null;
  paintFacets();
}

/**
 * Is the status line currently reporting a FAILED request?
 *
 * Not the same question as "is it a warning": `activate` puts a warning there
 * too (the no-drill-down explanation for an `exists: false` row), and that one
 * is an answer to a click the reader just made, not a stale request report. The
 * only thing allowed to clear it is another action of theirs.
 *
 * Set by the failure branch of `settle` and cleared by every other painter, so
 * that `runSearch`'s already-shown branch can wipe a failure message that has
 * outlived its cause without wiping anything else.
 */
let statusIsFailure = false;

/** The one line under the field: what was searched, how much of it was seen. */
function paintStatus(text: string, cls = ""): void {
  statusIsFailure = false;
  if (!statusNode) return;
  statusNode.className = `sp-status${cls ? " " + cls : ""}`;
  statusNode.replaceChildren(text);
}

function paintAnswerStatus(res: SearchResponse): void {
  const n = res.sessions.length;
  if (!n) {
    paintStatus(res.reason ?? "");
    return;
  }
  const order = sortLabel(res.sort);
  paintStatus(
    [`${n} session${n === 1 ? "" : "s"}`, order, matchesLabel(res)].filter(Boolean).join(" · "),
  );
}

// --- Facets ------------------------------------------------------------------

/** What each `kind` actually holds, as the chip's tooltip says it. */
const KIND_TITLE: Record<SearchKind, string> = {
  user: "text you typed, and messages another session sent",
  assistant: "what the model wrote",
  paths: "paths and commands its tools named",
};

function chip(label: string, active: boolean, title: string, onPick: () => void): HTMLElement {
  const b = el("button", {
    class: `sp-chip${active ? " sp-chip-on" : ""}`,
    type: "button",
    title,
    "aria-pressed": active ? "true" : "false",
  });
  b.append(label);
  b.addEventListener("click", () => {
    onPick();
    paintFacets();
    // A facet click is a deliberate act, not a keystroke — run it now rather
    // than through the type-ahead's debounce.
    runSearch();
  });
  return b;
}

/** What each sort actually orders by, as the chip's tooltip says it. */
const SORT_CHIPS: Array<{ value: SearchSort; label: string; title: string }> = [
  {
    value: "rank",
    label: "best match",
    title: "Most relevant first (the session whose best matching line scored highest)",
  },
  { value: "recent", label: "newest", title: "Most recent first, by the session's newest match" },
];

/** The chip's own label, so prose about the order cannot spell it a third way. */
function sortChipLabel(sort: SearchSort): string {
  return SORT_CHIPS.find((c) => c.value === sort)?.label ?? sort;
}

function paintFacets(): void {
  if (!facetsNode) return;
  const rows: HTMLElement[] = [];

  // SORT FIRST IN THE ROW ORDER, above the narrowing chips: it is the control
  // that changes what the list on screen IS rather than which sessions can be in
  // it, and it is the one a reader goes looking for after reading the top row
  // and finding it is not the newest.
  const sortRow = el("div", { class: "sp-facet-row" });
  sortRow.append(el("span", { class: "sp-facet-label" }, "sort"));
  for (const s of SORT_CHIPS)
    sortRow.append(
      // NOT A TOGGLE, unlike every other chip here: the two are exclusive and one
      // is always on, so clicking the active one is a no-op rather than a way to
      // reach an "unsorted" state that does not exist. `runSearch` then dedupes
      // the re-click against `shownUrl` and issues nothing — unless nothing is
      // on screen for that URL, i.e. the last request failed, where the same
      // click is a retry.
      chip(s.label, sortMode === s.value, s.title, () => {
        sortMode = s.value;
        writePref(SEARCH_SORT_PREF, s.value);
      }),
    );
  rows.push(sortRow);

  const kindRow = el("div", { class: "sp-facet-row" });
  kindRow.append(el("span", { class: "sp-facet-label" }, "kind"));
  kindRow.append(
    chip("any", filters.kind === null, "Search prompts, model prose and tool paths", () => {
      filters.kind = null;
    }),
  );
  for (const k of SEARCH_KINDS)
    kindRow.append(
      chip(k, filters.kind === k, `Only ${KIND_TITLE[k]}`, () => {
        filters.kind = filters.kind === k ? null : k;
      }),
    );
  rows.push(kindRow);

  const projectChips = withActive(facetPool.projects.slice(0, FACET_PROJECT_MAX), filters.project);
  if (projectChips.length) {
    const row = el("div", { class: "sp-facet-row" });
    row.append(el("span", { class: "sp-facet-label" }, "project"));
    for (const p of projectChips)
      row.append(
        chip(projectLabel(p), filters.project === p, p, () => {
          filters.project = filters.project === p ? null : p;
        }),
      );
    rows.push(row);
  }
  const hostChips = withActive(facetPool.hosts, filters.host);
  if (hostChips.length > 1 || filters.host) {
    const row = el("div", { class: "sp-facet-row" });
    row.append(el("span", { class: "sp-facet-label" }, "host"));
    for (const h of hostChips)
      row.append(
        chip(h, filters.host === h, `Only sessions on ${h}`, () => {
          filters.host = filters.host === h ? null : h;
        }),
      );
    rows.push(row);
  }
  facetsNode.replaceChildren(...rows);
}

/**
 * The pool's values, with the SELECTED one appended if the pool has lost it.
 *
 * The pool follows the query now (see `ensureFacetPool`), and a new query's
 * projects need not include the one the reader picked — a query with no matches
 * at all empties the pool outright. Rendering the pool alone then dropped the
 * ACTIVE chip: the filter still applied, with nothing pressed and nothing to
 * press. Found in headless Chrome, filtering to a project and then typing a
 * query that matches nothing. Kept last rather than sorted in, because the rest
 * of the row is ordered by hit count and this one has none.
 */
function withActive(pool: string[], active: string | null): string[] {
  if (!active || pool.includes(active)) return pool;
  return [...pool, active];
}

/** The chips one answer's sessions imply, most-hit project first. */
function poolFrom(res: SearchResponse): { projects: string[]; hosts: string[] } {
  const projects = new Map<string, number>();
  const hosts = new Map<string, number>();
  for (const s of res.sessions) {
    projects.set(s.project, (projects.get(s.project) ?? 0) + 1);
    hosts.set(s.host, (hosts.get(s.host) ?? 0) + 1);
  }
  const byCount = (m: Map<string, number>): string[] =>
    [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k]) => k);
  return { projects: byCount(projects), hosts: byCount(hosts) };
}

/**
 * The URL whose answer the chip pool is derived from: this query, this `kind`,
 * and NEITHER narrowing facet.
 *
 * `kind` is in it because it changes which projects can match at all (a search
 * for a path term under `kind=user` has different projects than under `paths`),
 * while `project`/`host` are the two the chips exist to undo.
 *
 * `sort` is NOT in it, and that costs a request rather than saving one — the
 * mistake this replaces went the other way. A response carries the top `limit`
 * (30) sessions, so the pool is derived from THOSE 30, and the two orders do not
 * agree on which 30 they are: measured against the live corpus, `hardening`
 * offered eight project chips under `rank` and four under `recent`, and five
 * projects lost the only control that could narrow to them. The host row can
 * vanish outright the same way (`paintFacets` draws it only when the pool holds
 * more than one host). Chips that reshuffle when a SORT is toggled are the exact
 * "the filter applied and there is nothing on screen that says so" class the
 * `facetPoolUrl` machinery was built to end.
 *
 * So the pool is the query's, in the canonical order, and `sort=recent` pays the
 * same second request a narrowing facet does — one per settled query, which is
 * what this comment's neighbour already calls the price of a correct chip row.
 */
function poolUrlFor(q: string): string {
  return searchUrl(q, { kind: filters.kind });
}

/**
 * Whether an answer for `url` may be used as the chip pool.
 *
 * A narrowing facet disqualifies it for the reason the pool exists (a filtered
 * answer holds one project, and refreshing from it takes away every way back),
 * and so does a non-default `sort`, for the reason on `poolUrlFor`: its top 30
 * are a different 30. Both are "this answer is not the pool answer", which is
 * why it is one predicate and not two.
 */
function isPoolAnswer(url: string): boolean {
  const p = new URLSearchParams(url.slice(url.indexOf("?") + 1));
  return !p.has("project") && !p.has("host") && !p.has("sort");
}

/**
 * The pool URL the palette's CURRENT state asks for, or null when the field is
 * below the floor and there is no query to have chips for.
 *
 * The counterpart of `wantedUrl` for the chip row, and it exists for the same
 * reason: a pool answer must be checked against what is wanted AT THE MOMENT IT
 * ARRIVES, not against what was wanted when it was sent.
 */
function wantedPoolUrl(): string | null {
  if (!paletteInput) return null;
  const q = capQuery(paletteInput.value);
  return q.length < SEARCH_MIN_QUERY_CHARS ? null : poolUrlFor(q);
}

/**
 * Make sure the chips belong to the query on screen.
 *
 * Called only when a narrowing facet or a non-default sort is up — with neither,
 * the answer the rows come from IS the pool answer and `runSearch` uses it
 * directly. Otherwise the pool needs a request of its own, and roughly one per
 * settled query is what a correct chip row costs: the alternative (derive the
 * pool from the filtered answer) can only ever return the project already
 * picked, which is the bug this replaces.
 *
 * ROUGHLY, because this request is tracked apart from `inFlight` and does not
 * dedupe against it: with `sort=recent` up, `poolUrlFor(q)` is exactly what a
 * switch back to `rank` asks for as a ROW request, so the two can be out at
 * once. DELIBERATELY, now — deduping against `inFlight` was tried and is a
 * correctness bug: `settle` drops an answer whose URL is no longer `wantedUrl`
 * BEFORE it reaches the `isPoolAnswer` branch, so a row request that stops being
 * wanted (the reader clicks a chip while it is in flight — the ordinary way to
 * narrow a search) never feeds the pool, and the skip means nothing asks again.
 * Reproduced in headless Chrome: the chip row kept the PREVIOUS query's projects,
 * two of which return zero sessions for the query on screen. One duplicate query
 * is the price of a chip row that cannot silently belong to another search.
 *
 * THE ANSWER IS MATCHED BY REQUEST IDENTITY, not by URL. The same pool URL can
 * genuinely be out twice (type forward, then back), and comparing URLs let the
 * STALE copy's failure claim the slot: it ran the drop, spent the retry budget,
 * and then the FRESH copy's success was refused by the same comparison and
 * thrown away — chips empty with a good answer for that exact URL already in
 * hand. `poolSeq` is the identity; only the newest issue owns the state.
 *
 */
function ensureFacetPool(q: string): void {
  const url = poolUrlFor(q);
  if (url === facetPoolUrl || url === poolInFlightUrl) return;
  poolInFlightUrl = url;
  const seq = ++poolSeq;
  void getJSON<SearchResponse>(url).then(
    (res) => {
      if (seq !== poolSeq) return; // superseded — a later issue owns the chips
      poolInFlightUrl = null;
      if (!resultsNode?.isConnected) return;
      // STILL WANTED? The chips are the QUERY's, and this answer is one query's.
      // Without the check, deleting back below the 3-character floor while a
      // pool request is out repaints the chip row for a query that is no longer
      // in the field — offering project chips for a search the reader abandoned.
      // (Reachable on the plain unfiltered path since the sort took its own pool
      // request; before that it needed an active facet.)
      if (wantedPoolUrl() !== url) return;
      facetPool = poolFrom(res);
      facetPoolUrl = url;
      paintFacets();
    },
    () => {
      // A SUPERSEDED FAILURE OWNS NOTHING — including the in-flight slot. This
      // guard is what keeps a stale copy from clearing `poolInFlightUrl` on
      // behalf of the newer request that now holds it, which would let the next
      // `runSearch` issue a duplicate for a URL already out. It no longer
      // protects the CHIPS: nothing here drops them any more (below).
      if (seq !== poolSeq) return;
      poolInFlightUrl = null;
      // A FAILED POOL REFRESH KEEPS THE CHIPS IT HAD, which is what this module
      // did before the sort was added and is where it has been returned to.
      //
      // The alternative was tried across four review rounds and did not converge.
      // Dropping "chips that cannot match" needs a rule for which held pool is
      // still good, and every rule was wrong in a way only a repro found: `q`
      // alone kept a `user` pool across a switch to `paths` (disjoint sets); the
      // "same-or-wider kind" repair had the inclusion backwards (`any` is the
      // UNION, so an `any` chip is precisely the one that can have no rows under
      // a kind); comparing the failed URL wiped a pool the reader had just
      // returned to; comparing the WANTED url wiped a pool the rows on screen
      // came from, permanently, because the retry it relied on was for a URL
      // nobody wanted any more. Each fix re-opened the wound on the other side.
      //
      // So the honest position: the chips are stale, exactly as stale as they
      // were before this feature existed, and the next keystroke replaces them.
      // A stale chip can name a project this query has no rows in — that is a
      // real cost, it is pre-existing, and it is not this PR's to fix.
      //
      // STATED EXACTLY, because "same as before" is one path too generous: the
      // sort gave the UNFILTERED path a pool request of its own, which it did
      // not have before (`ensureFacetPool` used to be reachable only under a
      // narrowing facet). So `sort=recent` with no chips on, rows for query B
      // answering while B's pool 503s, is a NEW way to reach query A's chips
      // over query B's rows. What it is not is a new KIND of state: the next
      // keystroke replaces the pool, and clicking a stale chip lands on the
      // empty state with its Clear filters button, exactly as it did under a
      // facet before this PR.
    },
  );
}

// --- The query loop ----------------------------------------------------------

function setBusy(busy: boolean): void {
  paletteRoot?.classList.toggle("sp-busy", busy);
  resultsNode?.setAttribute("aria-busy", busy ? "true" : "false");
}

/** Busy means exactly one thing: the answer we want is out and not back yet. */
function syncBusy(): void {
  setBusy(wantedUrl !== null && inFlight.has(wantedUrl));
}

/** Debounced entry: what every keystroke calls. */
function scheduleSearch(): void {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(runSearch, SEARCH_DEBOUNCE_MS);
}

/**
 * Issue the search the field and the chips currently ask for.
 *
 * THE NON-EMPTINESS RULE lives here, and it is the whole reason this function is
 * shaped the way it is: while a request is in flight NOTHING ALREADY ANSWERED is
 * touched. A painted list is replaced only by another ANSWER. Typing `har` →
 * `harde` → `hardening` therefore shows three successive result sets with no
 * blank frame between them, where the obvious "clear, then fetch" spelling
 * flashes empty three times — on this corpus for 8-35 ms each, which is exactly
 * long enough to read as "no results" and stop typing.
 *
 * Its parts:
 *   * BELOW THE FLOOR is not a search. No request goes out (the only possible
 *     answer is the server's `reason`), and the list is cleared — the reader has
 *     deleted their way out of a query, which is not the in-flight case the rule
 *     above is about. `wantedUrl` goes null, so any answer still in flight for
 *     the longer query is dropped on arrival rather than painting over it.
 *   * NOTHING CHANGED is not a request. The URL already on screen, or already in
 *     flight, is not asked for twice — what makes a cursor move, a shift press
 *     or a re-open free.
 *   * NOTHING ANSWERED YET is a "Searching…" list, not a stale hint. Without it
 *     the below-floor hint from `ha` stayed up for the whole of `hardening`'s
 *     first request, telling a reader who had typed nine characters to type
 *     three. The non-blanking rule is about ANSWERS, and there is none here.
 *   * AN ANSWER IS ACCEPTED ONLY IF IT IS STILL WANTED — see `wantedUrl`.
 */
function runSearch(): void {
  if (!paletteInput || !resultsNode) return;
  const q = capQuery(paletteInput.value);
  if (q.length < SEARCH_MIN_QUERY_CHARS) {
    wantedUrl = null;
    shown = null;
    shownUrl = null;
    selIdx = -1;
    setBusy(false);
    resultsNode.replaceChildren(
      emptyState(
        q.length
          ? `Keep typing — at least ${SEARCH_MIN_QUERY_CHARS} characters.`
          : "Search every prompt, reply and tool path in the transcript index.",
      ),
    );
    paintStatus("");
    return;
  }
  const url = searchUrl(q, { ...filters, sort: sortMode });
  wantedUrl = url;
  // The chips belong to the query, not to the answer that happened to build
  // them: under a narrowing facet they need their own unfiltered request.
  if (url !== poolUrlFor(q)) ensureFacetPool(q);
  if (url === shownUrl) {
    // AND THE STATUS GOES BACK TO DESCRIBING THOSE ROWS. This branch is reached
    // by returning to a state already on screen — including the one a FAILED
    // request leaves: switch the sort, the request 503s, switch back, and
    // nothing is issued, so without this repaint the red "Search failed — still
    // showing the last answer, ordered by best match" stayed over rows that were
    // once again current and correctly labelled, until a keystroke cleared it.
    //
    // ONLY OVER A FAILURE REPORT. The other thing that writes here is
    // `activate`, explaining why an `exists: false` row does not open — and an
    // unconditional repaint erased that explanation on the next click of a chip
    // that changes nothing, which is the click a reader makes while reading it.
    if (shown && statusIsFailure) paintAnswerStatus(shown);
    syncBusy();
    return;
  }
  if (!shown) resultsNode.replaceChildren(emptyState("Searching…"));
  issue(url);
}

/** Send one request for `url`, unless one is already out for it. */
function issue(url: string): void {
  if (!inFlight.has(url)) {
    inFlight.add(url);
    void getJSON<SearchResponse>(url).then(
      (res) => settle(url, res, null),
      (err: unknown) => settle(url, null, err),
    );
  }
  syncBusy();
}

/**
 * One request's answer, accepted or dropped.
 *
 * THE RE-ISSUE ON THE DROP PATH IS A GUARD, not a hot path: `runSearch` already
 * issues whatever it wants that is neither shown nor in flight, so the wanted
 * URL normally has a carrier by the time anything is dropped. What this closes
 * is the class the old sequence scheme could not even ask about — a response
 * settling makes "already in flight" false for its URL, and if that URL is the
 * one the palette is now waiting for, nothing else will notice. One `Set`
 * lookup, and the palette cannot end a keystroke sequence waiting on a request
 * nobody sent.
 */
function settle(url: string, res: SearchResponse | null, err: unknown): void {
  inFlight.delete(url);
  if (!resultsNode?.isConnected) return; // the palette closed under the request
  if (url !== wantedUrl) {
    if (wantedUrl !== null && wantedUrl !== shownUrl) issue(wantedUrl);
    else syncBusy();
    return;
  }
  if (res) {
    shown = res;
    shownUrl = url;
    selIdx = res.sessions.length ? 0 : -1;
    // The pool follows an answer that carries no narrowing facet — read off the
    // URL THIS RESPONSE WAS ISSUED WITH, not off the live chips, which is the
    // second half of the staleness bug: a chip clicked while an unfiltered
    // request was out used to make its answer look filtered and skip the
    // refresh, so the pool kept the query before last.
    if (isPoolAnswer(url)) {
      facetPool = poolFrom(res);
      facetPoolUrl = url;
    }
    paintFacets();
    paintResults();
    paintAnswerStatus(res);
  } else {
    // A FAILED SEARCH KEEPS THE ROWS. The index answers 503 while the writer
    // checkpoints a 513 MiB WAL, and blanking a good result list because one
    // keystroke's request lost that race is the worst of both: the reader loses
    // what they had AND learns nothing. The status line says what happened; the
    // next keystroke retries.
    //
    // WITHOUT THE URL IN IT. `errorText` on a failed `getJSON` reads
    // "GET /api/search?q=…&project=%2FUsers%2F… 503", which is a request line
    // pasted at a reader — the query is already in the field above it and the
    // percent-encoded path is noise they cannot act on. The console keeps the
    // whole thing for whoever is debugging.
    //
    // AND IT NAMES THE ORDER THOSE KEPT ROWS ARE IN when the chips now claim the
    // other one. A sort switch whose request fails leaves "newest" pressed over
    // a list that is still ranked, and the pressed chip is then the only thing
    // on screen saying anything about the order — while being wrong about it.
    const keptOrder = shown && shown.sort !== sortMode ? shown.sort : null;
    console.warn(`search failed: ${url}`, err);
    paintStatus(
      keptOrder
        ? `Search failed — still showing the last answer, ordered by ${sortChipLabel(keptOrder)}. Keep typing to retry.`
        : shownUrl
        ? "Search failed — still showing the last answer. Keep typing to retry."
        : "Search failed. Keep typing to retry.",
      "sp-status-warn",
    );
    // The flag `paintStatus` just cleared: this is the ONE message that may be
    // wiped by returning to a state already on screen (see `runSearch`).
    statusIsFailure = true;
  }
  syncBusy();
}

// --- Selection + navigation --------------------------------------------------

function moveSelection(delta: number): void {
  const n = shown?.sessions.length ?? 0;
  if (!n) return;
  selIdx = selIdx < 0 ? (delta > 0 ? 0 : n - 1) : (selIdx + delta + n) % n;
  paintResults();
}

function scrollSelectionIntoView(): void {
  const sel = resultsNode?.querySelector(".sp-row-sel") as HTMLElement | null;
  // happy-dom has no layout, so this is a browser-only nicety and must not be
  // the thing that throws in a test.
  sel?.scrollIntoView?.({ block: "nearest" });
}

/** Open the selected session's drill-down, if it has one. */
function activate(hit: SearchSessionHit | undefined): void {
  if (!hit) return;
  if (!hit.exists) {
    paintStatus(
      "That session is in the text index but has no usage rows — there is no drill-down to open.",
      "sp-status-warn",
    );
    return;
  }
  const hash = `#/session/${encodeURIComponent(hit.sessionId)}`;
  // Close FIRST, and not because anything is about to remove the node (the
  // palette mounts on `document.body`, which no route touches — see the header):
  // because opening a session means leaving the search, and the hashchange this
  // is about to fire arrives at a page that should already be showing it.
  closeSearchPalette({ restoreFocus: false });
  if (location.hash === hash) return; // same page: no hashchange would fire
  location.hash = hash;
}

// --- Open / close ------------------------------------------------------------

export function isSearchPaletteOpen(): boolean {
  return paletteRoot !== null;
}

/**
 * Put the palette up and focus the field. Idempotent: a second ⌘K while it is
 * open re-focuses and selects the query instead of building a second one.
 */
export function openSearchPalette(): void {
  if (paletteRoot) {
    // A stale root (node gone, state still set) re-opens rather than re-focusing
    // something that is no longer in the page. Nothing routes through here today
    // — `document.body` is not swapped by anything — but the half-dead state was
    // reachable when the mount was `#app` (see the header), and the recovery is
    // two lines.
    if (!paletteRoot.isConnected) closeSearchPalette({ restoreFocus: false });
    else {
      paletteInput?.focus();
      paletteInput?.select();
      return;
    }
  }
  restoreFocusTo = (document.activeElement as HTMLElement | null) ?? null;

  paletteScrim = el("div", { class: "sp-scrim" });
  paletteScrim.addEventListener("click", () => closeSearchPalette());

  paletteRoot = el("div", {
    class: "sp-palette",
    role: "dialog",
    "aria-modal": "true",
    "aria-label": "Search transcripts",
  });

  paletteInput = el("input", {
    class: "sp-input",
    // `type=search` for the semantics (an `<input type=search>` announces as a
    // search field and gets the platform's clear-on-Escape); its NATIVE clear
    // button is hidden in CSS, since the palette already draws a ✕ eight pixels
    // to its right and two of them is a question, not an affordance.
    type: "search",
    placeholder: "Search transcripts…",
    "aria-label": "Search transcripts",
    autocomplete: "off",
    spellcheck: "false",
  });
  paletteInput.addEventListener("input", scheduleSearch);

  facetsNode = el("div", { class: "sp-facets" });
  statusNode = el("div", { class: "sp-status", "aria-live": "polite" });
  resultsNode = el("div", { class: "sp-results-wrap" });

  const head = el("div", { class: "sp-head-row" });
  const close = el("button", { class: "sp-close", type: "button", title: "Close (Esc)" }, "✕");
  close.addEventListener("click", () => closeSearchPalette());
  head.append(paletteInput, close);

  paletteRoot.append(
    head,
    facetsNode,
    statusNode,
    resultsNode,
    el(
      "div",
      { class: "sp-foot" },
      "↑↓ to move · ⏎ to open · Esc to close",
    ),
  );
  document.body.append(paletteScrim, paletteRoot);

  if (!paletteHoldsScrollLock) {
    lockBodyScroll();
    paletteHoldsScrollLock = true;
  }

  document.addEventListener("keydown", paletteKeydown, true);

  paintFacets();
  runSearch(); // paints the empty-state hint for an empty field (and the status)
  paletteInput.focus();
}

/**
 * The palette's keys, bound on `document` IN THE CAPTURE PHASE.
 *
 * A module-level function, not a closure rebuilt per open: it holds no state
 * (everything it touches is module state anyway), and a stable reference is what
 * lets `closeSearchPalette` remove it without keeping a nullable binding around
 * to remember which one to remove.
 *
 * CAPTURE IS THE WHOLE POINT, and it is about the agent sheet. `agentsheet.ts`
 * binds its own `keydown` on `document` in the BUBBLE phase, and it is bound
 * FIRST (the sheet is up before ⌘K opens the palette over it) — and two bubble
 * listeners on the same node run in registration order, which `stopPropagation`
 * cannot change: it stops the event moving to the NEXT node, never a sibling on
 * this one. So with both open, one Escape closed the palette AND the sheet
 * behind it, and Tab was fought over by two focus traps that each pulled focus
 * back to their own dialog. A capture listener on `document` runs before every
 * bubble listener anywhere on the path, so the palette — the topmost dialog —
 * gets each key first and claims the ones that are its.
 *
 * CLAIMED KEYS ONLY. `stopPropagation` fires for the keys the palette handles;
 * everything else (⌘K itself, which `webclient.ts` binds on window to re-focus
 * the field, and every character being typed) travels normally.
 */
function paletteKeydown(e: KeyboardEvent): void {
  // Same self-heal as the agent sheet's: a palette whose NODE was torn out
  // some other way must not leave a document listener that answers keys.
  if (!paletteRoot?.isConnected) {
    if (paletteRoot) closeSearchPalette({ restoreFocus: false });
    return;
  }
  if (e.key === "Escape") {
    e.preventDefault();
    // STOPPED, not merely handled. `webclient.ts` binds Escape on WINDOW to
    // collapse an expanded panel, and the agent sheet binds it on document to
    // close itself; both are bubble listeners, so both run after this one, by
    // which point `isSearchPaletteOpen()` is already false and each reads its
    // own guard as "no palette, this Escape is mine". Verified in headless
    // Chrome against the real page, twice: without this call one press closed
    // the palette AND collapsed an expanded panel, and (with a sheet open) the
    // palette AND the sheet.
    e.stopPropagation();
    closeSearchPalette();
    return;
  }
  if (e.key === "Tab") {
    e.stopPropagation();
    trapTab(e);
    return;
  }
  if (e.key === "ArrowDown") {
    e.preventDefault();
    e.stopPropagation();
    moveSelection(1);
    return;
  }
  if (e.key === "ArrowUp") {
    e.preventDefault();
    e.stopPropagation();
    moveSelection(-1);
    return;
  }
  if (e.key === "Enter") {
    // NOT WHEN A CONTROL IS FOCUSED. Enter on a focused button IS that button's
    // press, and the palette is full of them: the ✕, every chip, the empty
    // state's "clear filters". Swallowing it unconditionally made the ✕ open a
    // session instead of closing the dialog, and made the chips unreachable by
    // keyboard entirely — a Tab cycle whose stops cannot be activated.
    const t = e.target as HTMLElement | null;
    if (t && paletteRoot.contains(t) && t.closest("button, a[href], select, textarea")) return;
    e.preventDefault();
    e.stopPropagation();
    activate(shown?.sessions[selIdx]);
  }
}

/**
 * The Tab half of the focus containment.
 *
 * NOT `inert` on the rest of the page, which is what `agentsheet.ts` uses: the
 * palette's field is a text input, and the page behind it keeps a live
 * `hashchange` listener that must go on working while it is up. Cycling Tab
 * inside the dialog is what a keyboard reader actually needs here, and
 * `aria-modal` is what tells a screen reader the same thing.
 */
function trapTab(e: KeyboardEvent): void {
  if (!paletteRoot) return;
  const f = [
    ...paletteRoot.querySelectorAll<HTMLElement>("input, button, a[href]"),
  ].filter((n) => !n.hasAttribute("disabled"));
  if (!f.length) {
    e.preventDefault();
    return;
  }
  const first = f[0]!;
  const last = f[f.length - 1]!;
  const active = document.activeElement as HTMLElement | null;
  if (e.shiftKey && (active === first || !paletteRoot.contains(active))) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && (active === last || !paletteRoot.contains(active))) {
    e.preventDefault();
    first.focus();
  }
}

/**
 * Tear the palette down — node, scroll lock, key binding, debounce and the
 * request bookkeeping.
 *
 * Exported because the NODE is not the half that matters: the palette mounts on
 * `document.body`, which no route replaces, so nothing removes it implicitly and
 * the scroll lock plus the document keydown listener would outlive any teardown
 * that only dropped the element. `webclient.ts` calls this on a NAVIGATION (the
 * `hashchange` handler), which is the one page change that means "the reader is
 * done searching" — deliberately not on `renderRoute`, which also runs for
 * background refreshes and a window toggle and used to close the palette out
 * from under someone mid-query. Safe to call when nothing is open.
 *
 * WHAT SURVIVES A CLOSE, deliberately: the facet SELECTION and the chip pool.
 * Re-opening the palette to refine the search you just ran should not hand back
 * an unfiltered one. The query does not survive — the field is rebuilt empty —
 * because the far more common re-open is a new question.
 */
export function closeSearchPalette(opts: { restoreFocus?: boolean } = {}): void {
  const wasOpen = paletteRoot !== null;
  // The same phase flag it was added with — a capture listener is not removed by
  // a bubble-phase removal.
  document.removeEventListener("keydown", paletteKeydown, true);
  clearTimeout(debounceTimer);
  debounceTimer = undefined;
  if (paletteHoldsScrollLock) {
    unlockBodyScroll();
    paletteHoldsScrollLock = false;
  }
  paletteScrim?.remove();
  paletteRoot?.remove();
  paletteScrim = null;
  paletteRoot = null;
  paletteInput = null;
  resultsNode = null;
  statusNode = null;
  facetsNode = null;
  // The answer belongs to the palette that is going away. A request still in
  // flight for it cannot paint anything either way — `settle` bails on a
  // disconnected `resultsNode` — and clearing `wantedUrl` says the same thing in
  // the state: nothing is wanted by a palette that is not up.
  shown = null;
  shownUrl = null;
  wantedUrl = null;
  inFlight.clear();
  poolInFlightUrl = null;
  // Nothing is painted, so nothing on that line is a failure report. Kept in
  // step here rather than relying on the next open's `runSearch` reaching
  // `paintStatus("")` — that is true today only because the field opens empty.
  statusIsFailure = false;
  selIdx = -1;
  if (wasOpen && opts.restoreFocus !== false) restoreFocusTo?.focus?.();
  restoreFocusTo = null;
}
