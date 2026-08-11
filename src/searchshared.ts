// The half of the `/api/search` contract that BOTH sides run: the server's
// `search.ts` and the browser's `searchpalette.ts`.
//
// WHY IT IS ITS OWN MODULE, and not four more exports on `search.ts` where these
// were born: `search.ts` opens with `import { Database } from "bun:sqlite"`, and
// the palette needs these as VALUES (it splits snippets on the markers and
// refuses to send a query below the floor). A value import reaches the bundler,
// and the bundler's answer is not "tree-shake it away" — measured on this
// checkout (bun 1.3.14), `bun build --target=browser` on a module that
// value-imports from `search.ts` fails outright: `error: Browser build cannot
// import Bun builtin: "bun:sqlite"`. `import type` erases and would have been
// fine; nothing here is a type.
//
// So the same resolution `webshared.ts` got for the DOM helpers two modules
// wanted: one definition, imported by both, no cycle and no `bun:sqlite` within
// reach of the browser. `search.ts` RE-EXPORTS every name below, so its own
// importers (routes.ts, the search tests) still read them from where the server
// contract lives.
//
// VALUES AND PURE HELPERS ONLY — nothing that touches a Database or a DOM. The
// response SHAPES (`SearchResult`, `SearchSessionHit`) stay in
// `search.ts` and the palette takes them with `import type`, which is erased —
// the same arrangement `webclient.ts` already has with `store.ts`.

/**
 * Shortest query we will run.
 *
 * A PRODUCT decision, not a cost one. The cost argument this comment used to
 * make — that a short query falls off the `prefix='3'` index — is already made
 * unconditionally by `PREFIX_MIN_TOKEN_CHARS`, which searches a 1- or
 * 2-character trailing token as a whole word instead; a two-character search is
 * therefore no more expensive than any other whole-word search. What it is, is
 * useless: `is` matches 43,231 of the 264,979 indexed rows (16%), which is a
 * result list that cannot be about what the user is typing. The floor is where
 * one starts to be.
 *
 * Enforced on BOTH sides. The server answers a shorter query with a 200 and a
 * `reason` (routes.ts), and the palette does not send one at all — a request
 * whose only possible answer is "too short" is a round trip bought for nothing,
 * and a type-ahead makes two of them before the third character lands.
 */
export const SEARCH_MIN_QUERY_CHARS = 3;

/**
 * Longest raw query we tokenize. Anything past it is sliced off (and the
 * envelope echoes the sliced string back as `query`, so the caller can see what
 * actually ran). A cap rather than a rejection: a paste into the search box
 * should search its first sentence, not 400.
 */
export const SEARCH_MAX_QUERY_CHARS = 200;

/**
 * How many matching text rows one search may pull back before it stops.
 *
 * This is THE bound on the whole route — the candidate scan takes this many,
 * and `snippetsFor`'s scan is bounded by the same number. `approximate` says
 * which side of it the match set fell on (see `SearchResult`).
 *
 * The palette reads it to LABEL that side: an approximate answer counts in
 * "500+" and every per-session `hits` is a floor, so it renders them as such.
 */
export const SEARCH_CANDIDATE_LIMIT = 500;

/**
 * The markers `snippet()` wraps matched terms in.
 *
 * STX/ETX rather than `<mark>`: the snippet is JSON, and a client that pastes
 * HTML from it into the DOM has an injection bug on text this index copies
 * verbatim out of transcripts. Control characters carry no meaning in prose,
 * survive `JSON.stringify` as `\u0002`/`\u0003`, and give the renderer an
 * unambiguous split point. The palette splits on exactly these and builds a
 * `<mark>` around each marked run out of TEXT NODES — see `snippetSegments`.
 */
export const SNIPPET_MARK_OPEN = "\u0002";
export const SNIPPET_MARK_CLOSE = "\u0003";

/**
 * The query as it will be searched: capped at `SEARCH_MAX_QUERY_CHARS` and
 * trimmed. THE one place the cap is applied, so the string the envelope echoes
 * back as `query` and the string that was tokenized cannot drift apart — and,
 * since it lives here, the string the PALETTE decided to send cannot drift from
 * either. (It used to be a verbatim copy on each side; the palette's dedupe
 * compares URLs, so "the same query" has to mean the same thing in both.)
 *
 * Idempotent, which is what lets both the route and `search` call it without
 * either having to know the other did.
 *
 * The cap counts UTF-16 code units, and does not split a surrogate pair: a
 * paste whose 200th unit is the high half of an astral character (an emoji, a
 * CJK extension) would otherwise put a LONE SURROGATE in `query`, which is not
 * a valid string to echo back — `JSON.stringify` emits it as a bare `\ud83d`
 * and the client renders a replacement character it never typed. Dropping the
 * half-character costs one unit of a 200-unit cap.
 */
export function capQuery(raw: string): string {
  let end = Math.min(raw.length, SEARCH_MAX_QUERY_CHARS);
  if (end < raw.length) {
    const unit = raw.charCodeAt(end - 1);
    if (unit >= 0xd800 && unit <= 0xdbff) end--;
  }
  return raw.slice(0, end).trim();
}

/** The `message_text.kind` values a caller may filter on. */
export const SEARCH_KINDS = ["user", "assistant", "paths"] as const;
export type SearchKind = (typeof SEARCH_KINDS)[number];

export function isSearchKind(v: string): v is SearchKind {
  return (SEARCH_KINDS as readonly string[]).includes(v);
}

/**
 * How the surviving sessions are ORDERED — the one thing about a search a reader
 * may want to change without changing what it matches.
 *
 * `rank` is bm25: the session whose best matching line scored best comes first,
 * which is the right default for "where did I discuss X". `recent` orders by
 * `latestMatch` descending — newest session first — which is the right answer
 * for "what did I do about X most recently", a question the rank order answers
 * only by accident.
 *
 * IT IS A SORT, NOT A FILTER. Both orders see exactly the same candidate rows
 * and the same facets; only `ORDER BY` on the folded sessions differs. That is
 * why it is not in `filters` on the client and why it does not make an empty
 * answer ambiguous the way a chip does.
 *
 * WHAT `recent` INHERITS FROM THE BOUND: the candidate scan takes the newest
 * `SEARCH_CANDIDATE_LIMIT` INDEXED matching rows (see `SEARCH_CANDIDATE_LIMIT`
 * and the scan comment in `search.ts`), so on an `approximate` answer "newest
 * first" means newest within that window. Insertion order is near-chronological
 * and not chronological — a batch-synced host appends week-old rows after
 * today's — so a session whose rows were indexed late can be ordered ahead of
 * one indexed earlier only on its own timestamp, which is what `latestMatch`
 * is. The window is the approximation; the order within it is exact.
 */
export const SEARCH_SORTS = ["rank", "recent"] as const;
export type SearchSort = (typeof SEARCH_SORTS)[number];

/** Relevance, i.e. what every caller that says nothing gets. */
export const SEARCH_DEFAULT_SORT: SearchSort = "rank";

export function isSearchSort(v: string): v is SearchSort {
  return (SEARCH_SORTS as readonly string[]).includes(v);
}
