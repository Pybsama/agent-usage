// Session-ranked full-text search over the `message_text` FTS5 index.
//
// The index (store.ts: `message_text` + `message_text_fts`) holds one row per
// (transcript entry, kind) — a typed prompt, a stretch of model prose, or the
// paths and commands one turn's tool calls named. This module is the READ half:
// it turns a type-ahead string into a bounded candidate scan, folds the hits up
// per session, and hands back one row per session for the drill-down UI.
//
// Three properties drive every decision below, and all three were measured
// against the live 264,979-row / 513 MiB DB on 2026-08-04 (SQLite 3.51.0,
// bun 1.3.14) rather than inherited from the design's 200k-row prototype:
//
//   1. RAW USER INPUT IS NOT A VALID FTS5 QUERY. Of the twelve inputs a
//      debounced type-ahead sends within its first few keystrokes, ELEVEN are
//      FTS5 syntax errors when passed through unchanged: `store.ts`
//      ("syntax error near ."), `don't`, `foo(`, `"`, a bare `AND`,
//      `a AND b OR`, a trailing backslash, `*`, `^`, `-`, `()`. So the MATCH
//      expression is REBUILT here from tokens the user typed and raw input
//      never reaches SQLite.
//   2. THE QUERY RUNS ON THE JS THREAD. `bun:sqlite` is synchronous, so every
//      millisecond spent here is a millisecond the ingest tick and every other
//      route are not running. That is why the candidate set is bounded, why the
//      phrases are DEDUPED, why the snippet pass is a bounded scan rather than
//      a per-row seek, and why the prefix rule below exists at all.
//   3. THE SNIPPET PASS, NOT THE SCAN, WAS THE EXPENSIVE HALF. See
//      `snippetsFor` — a `rowid IN (…)` snippet query costs one FTS lookup PER
//      ROW, and a prefix term longer than three characters is not served by the
//      `prefix='3'` index, so `bun test` spent 107.2 ms snippetting 30 rows
//      against 19.3 ms finding 500. End to end that query is now 35 ms p50
//      where it was 127.2 ms.

import { Database } from "bun:sqlite";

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
 */
export const SEARCH_CANDIDATE_LIMIT = 500;

/**
 * Minimum length of the trailing token before we make it a PREFIX term.
 *
 * The FTS index is built `prefix='3'` (store.ts), so a 1- or 2-character prefix
 * has no index behind it and FTS5 falls back to walking the whole term
 * dictionary. Measured on the live DB, candidate-scan shape, p50 of 30 runs:
 *
 *     "a"*    260.0 ms      "th"*   57.9 ms
 *     "abc"*    0.2 ms      "the"*   1.7 ms
 *
 * — a 30-1000x cliff, and one a type-ahead walks straight off, since every
 * query passes through its own 1- and 2-character prefixes on the way to being
 * typed. Below the threshold the trailing term is searched as a WHOLE WORD
 * instead, which is never slower and merely narrower.
 *
 * The rule is on the trailing FTS TOKEN, not the trailing word: `store.ts`
 * tokenizes to [store, ts] and the prefix would land on `ts`, which measured
 * 13.4 ms against 1.3 ms for the same phrase unprefixed.
 *
 * NOTE WHAT THIS DOES NOT BUY. `prefix='3'` indexes exactly the 3-character
 * prefixes, so a LONGER prefix term is not served by it either: it is resolved
 * from the term dictionary. The candidate scan absorbs that (one dictionary
 * range scan per query), but a per-row snippet lookup pays it per row — which
 * is what `snippetsFor` is shaped around.
 */
export const PREFIX_MIN_TOKEN_CHARS = 3;

/** Default / maximum number of SESSIONS one response carries. */
export const SEARCH_DEFAULT_SESSION_LIMIT = 30;
export const SEARCH_MAX_SESSION_LIMIT = 100;

/**
 * The markers `snippet()` wraps matched terms in.
 *
 * STX/ETX rather than `<mark>`: the snippet is JSON, and a client that pastes
 * HTML from it into the DOM has an injection bug on text this index copies
 * verbatim out of transcripts. Control characters carry no meaning in prose,
 * survive `JSON.stringify` as `\u0002`/`\u0003`, and give the renderer an
 * unambiguous split point. Exported so the client will split on the same
 * constants the server wrote — no client consumes them yet; the search UI
 * (PR 3) is what will.
 */
export const SNIPPET_MARK_OPEN = "\u0002";
export const SNIPPET_MARK_CLOSE = "\u0003";

/** The `message_text.kind` values a caller may filter on. */
export const SEARCH_KINDS = ["user", "assistant", "paths"] as const;
export type SearchKind = (typeof SEARCH_KINDS)[number];

export function isSearchKind(v: string): v is SearchKind {
  return (SEARCH_KINDS as readonly string[]).includes(v);
}

/**
 * The query as it will be searched: capped at `SEARCH_MAX_QUERY_CHARS` and
 * trimmed. THE one place the cap is applied, so the string the envelope echoes
 * back as `query` and the string that was tokenized cannot drift apart.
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

/**
 * One FTS token, as `unicode61` would cut it: a maximal run of letters or
 * digits. Everything else — punctuation, quotes, brackets, backslashes, the
 * whole of FTS5's own operator vocabulary — is a separator, exactly as it is
 * inside the index.
 */
const TOKEN_RE = /[\p{L}\p{N}]+/gu;

/**
 * Rebuild a user's typing as an FTS5 MATCH expression.
 *
 * Whitespace-separated words become double-quoted PHRASES, AND-ed together by
 * FTS5's implicit conjunction; each word's own punctuation becomes a phrase
 * boundary rather than an operator. That is not an approximation of what FTS5
 * does with a quoted string — it is the same thing, checked against the live
 * index: `"store.ts"` and `"store ts"` both return 470 rows, `"don't"` and
 * `"don t"` both 4,577, `"foo("` and `"foo"` both 45.
 *
 * PHRASES ARE DEDUPED, and that is a cost fix, not a tidiness one. A repeated
 * phrase in an AND-conjunction is a semantic no-op (`"the" AND "the"` is
 * `"the"`) but FTS5 still opens and intersects a doclist for each copy, and the
 * snippet pass then pays that per row. The shape that found it is a
 * 200-character paste of repeated stopwords — `"the a "` x40, which built 67
 * phrases: 66.9 ms in the candidate scan and 725.1 ms in the snippet pass,
 * 979 ms end to end. `bun:sqlite` is synchronous, so those are milliseconds
 * nothing else on the server runs in — eight such queries back to back measured
 * 6.7 s. Deduped the same paste is 3 phrases and 4.3 ms end to end, and returns
 * the same rows.
 *
 * The trailing `*` is spent only when the trailing phrase is NOT a repeat of an
 * earlier one. `the a the` deduped to `"the" "a"` with the star on the survivor
 * would read `"the"* AND "a"`, which is BROADER than what was typed; without
 * the star it is `"the" AND "a"`, which is exactly what the undeduped
 * `"the" "a" "the"*` meant (`"the" AND "the"*` is `"the"`).
 *
 * Returns null when nothing survives tokenization (`"!!!"`, `"()"`), which the
 * caller answers as an empty result set. That is the "parse failure" path, and
 * it is a 200: a search box that 500s on a stray bracket is worse than one that
 * finds nothing.
 */
export function buildMatchExpression(raw: string): string | null {
  const phrases = new Set<string>();
  let lastTokenChars = 0;
  let lastWasRepeat = false;
  for (const word of capQuery(raw).split(/\s+/)) {
    const tokens = word.match(TOKEN_RE);
    if (!tokens) continue;
    lastTokenChars = tokens[tokens.length - 1]!.length;
    // The doubling is unreachable while TOKEN_RE is letters-and-digits — no
    // quote can be inside a token. It stays as the escape of record so that
    // widening the token class later cannot silently turn a phrase into an
    // unterminated string.
    const phrase = `"${tokens.join(" ").replace(/"/g, '""')}"`;
    lastWasRepeat = phrases.has(phrase);
    phrases.add(phrase);
  }
  if (!phrases.size) return null;
  const out = [...phrases];
  if (!lastWasRepeat && lastTokenChars >= PREFIX_MIN_TOKEN_CHARS) {
    out[out.length - 1] += "*";
  }
  return out.join(" ");
}

/**
 * Normalize one end of the date range, or null if it is not a date at all.
 *
 * TWO forms, because the two callers of a date filter are different animals: a
 * date PICKER sends `2026-08-03`, and a script or a saved URL sends a full ISO
 * instant. Both are accepted and both come back as an ISO instant, since the
 * stored timestamps are ISO UTC and the comparison in `search` is lexical.
 *
 * The date-only form expands to the WHOLE day — `from` to its first instant,
 * `to` to `T23:59:59.999Z`. Without that expansion `to=2026-08-03` compares
 * lexically against `2026-08-03T09:12:…` and excludes all but the midnight row
 * of the day the user asked to include: measured, it dropped 133 of that day's
 * 134 rows while the field was documented as inclusive.
 *
 * Anything unparseable is null rather than a silent pass-through, which is the
 * bug this replaces: `from=notadate` compared lexically as the string
 * "notadate" (> every ISO timestamp) and answered 200 with an empty list — a
 * typo that reads as "no results". The route turns null into a 400, the same
 * way it does for an unknown `kind`.
 */
export function parseSearchBound(raw: string, edge: "from" | "to"): string | null {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (dateOnly) {
    const iso = `${raw}T00:00:00.000Z`;
    const d = new Date(iso);
    // `new Date` ROLLS OVER rather than rejecting (2026-02-30 becomes March 2),
    // so the round-trip is the check that the date the user wrote is the date
    // they get back.
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) return null;
    return edge === "from" ? iso : `${raw}T23:59:59.999Z`;
  }
  const t = Date.parse(raw);
  if (!Number.isFinite(t)) return null;
  return new Date(t).toISOString();
}

export interface SearchOptions {
  /** The raw string the user typed. */
  q: string;
  kind?: SearchKind;
  project?: string;
  host?: string;
  /**
   * Inclusive bounds on `message_text.timestamp`, as an ISO instant or a
   * `YYYY-MM-DD` date (expanded to the whole day — see `parseSearchBound`).
   * An unparseable bound throws `RangeError`; the route rejects one with a 400
   * before it ever gets here.
   */
  from?: string;
  to?: string;
  /**
   * Sessions to return (post-ranking). Defaults to
   * `SEARCH_DEFAULT_SESSION_LIMIT`; the CEILING (`SEARCH_MAX_SESSION_LIMIT`) is
   * the HTTP contract and is applied by the route, so an in-process caller can
   * ask for more.
   */
  limit?: number;
}

export interface SearchSessionHit {
  sessionId: string;
  /** Project and host of the session's BEST-ranked matching row (see `search`). */
  project: string;
  host: string;
  /**
   * Newest matching row's timestamp within this session — the session's
   * recency, which is what a result list sorts and dates by. NOT the timestamp
   * of the row `snippet` came from; that is `snippetTimestamp`.
   */
  latestMatch: string;
  /** `snippet()` around the best-ranked hit, marked with SNIPPET_MARK_*. */
  snippet: string;
  /**
   * Timestamp of the row `snippet` was taken from.
   *
   * Carried because it is USUALLY NOT `latestMatch`: the snippet comes from the
   * best-bm25 row and `latestMatch` from the newest, and a session that
   * mentions a term across a whole afternoon has two different rows there. A
   * client that renders the snippet under the `latestMatch` date is dating the
   * quote wrongly; this is the date that belongs to the quote.
   */
  snippetTimestamp: string;
  /** Matching rows for this session WITHIN the candidate set (see `approximate`). */
  hits: number;
  /**
   * Does this session have usage rows in `messages`?
   *
   * The text index and the usage table are populated from different passes over
   * the transcripts, so a session can be searchable without being costable —
   * the drill-down page has nothing to show for those, and the UI renders them
   * non-navigable rather than linking into a 404.
   *
   * Answered by the `sessionsWithUsage` the constructor was handed, NOT by this
   * module: `messages` is the usage table and belongs to the store.
   */
  exists: boolean;
  /** bm25 score of the best row (FTS5's `rank`: lower is better, always < 0). */
  rank: number;
}

export interface SearchResult {
  /** The query as searched — trimmed and capped at `SEARCH_MAX_QUERY_CHARS`. */
  query: string;
  /** The MATCH expression actually issued, or null when nothing tokenized. */
  match: string | null;
  /**
   * True when the candidate scan hit its bound, i.e. the corpus holds more
   * matches than were looked at. Ranking is then over the newest
   * `SEARCH_CANDIDATE_LIMIT` matching rows and every `hits` is a floor.
   */
  approximate: boolean;
  /**
   * Candidate rows RETURNED by the scan (never more than `candidateLimit`) —
   * not rows scanned, which FTS5 does not report. `< candidateLimit` is the
   * proof of exactness.
   */
  candidates: number;
  candidateLimit: number;
  sessions: SearchSessionHit[];
}

/**
 * The "searched nothing, found nothing" envelope.
 *
 * Shared with the route, which returns it for a query below
 * `SEARCH_MIN_QUERY_CHARS` — a case that never reaches `search` at all. Written
 * once because the two envelopes MUST stay the same shape: a client that gets a
 * short-query response missing a field every other response carries breaks on
 * the first keystroke, which is the one response it is guaranteed to see.
 */
export function emptySearchResult(
  query: string,
  match: string | null = null,
): SearchResult {
  return {
    query,
    match,
    approximate: false,
    candidates: 0,
    candidateLimit: SEARCH_CANDIDATE_LIMIT,
    sessions: [],
  };
}

/**
 * Read-only view of the search index.
 *
 * ITS OWN `Database` HANDLE, deliberately: the writer (`SqliteStore`) holds
 * prepared statements and runs the ingest tick's transactions, and a search is
 * an unbounded-ish read issued from a request handler. Sharing the connection
 * would put the two on one statement/transaction state for no gain — they need
 * nothing from each other but the file. `readonly: true` makes that structural
 * rather than a convention.
 *
 * It reads the FTS index and NOTHING ELSE. The one non-index fact a result
 * needs — whether a session also has usage rows — arrives as the constructor's
 * `sessionsWithUsage`, which the server wires to `SqliteStore.sessionsWithUsage`
 * (a `messages` query, next to the other batched session lookups). Injected
 * rather than queried here so that this class stays one table's reader.
 */
export class SearchIndex {
  private readonly db: Database;
  private readonly sessionsWithUsage: (sessionIds: string[]) => Set<string>;

  constructor(path: string, sessionsWithUsage: (sessionIds: string[]) => Set<string>) {
    this.db = new Database(path, { readonly: true });
    this.sessionsWithUsage = sessionsWithUsage;
    // The writer is live and this is a WAL database; without a timeout a read
    // that lands mid-checkpoint fails instantly with SQLITE_BUSY. Far shorter
    // than the writer's 60 s: this one is on a request path, and a search that
    // takes a minute has already failed as far as the caller is concerned.
    this.db.exec("PRAGMA busy_timeout = 2000;");
  }

  search(opts: SearchOptions): SearchResult {
    const query = capQuery(opts.q);
    const match = buildMatchExpression(query);
    const empty = emptySearchResult(query, match);
    if (match === null) return empty;

    const clauses: string[] = [];
    const params: unknown[] = [match];
    if (opts.kind) {
      clauses.push("m.kind = ?");
      params.push(opts.kind);
    }
    if (opts.project) {
      clauses.push("m.project = ?");
      params.push(opts.project);
    }
    if (opts.host) {
      clauses.push("m.host = ?");
      params.push(opts.host);
    }
    // Inclusive both ends, matching `hourTotalsByProject` and every other
    // from/to on this server. Normalized first (`parseSearchBound`) because the
    // stored timestamps are ISO UTC and the comparison below is LEXICAL — a
    // bound that is not an ISO instant compares as a string and answers a
    // confident empty. The route 400s on those, so the throw is a backstop for
    // in-process callers rather than a path the API can take.
    for (const [edge, raw] of [
      ["from", opts.from],
      ["to", opts.to],
    ] as const) {
      if (!raw) continue;
      const bound = parseSearchBound(raw, edge);
      if (bound === null) throw new RangeError(`${edge} is not a date: ${raw}`);
      clauses.push(`m.timestamp ${edge === "from" ? ">=" : "<="} ?`);
      params.push(bound);
    }

    // THE BOUNDED CANDIDATE SCAN.
    //
    // `ORDER BY f.rowid DESC LIMIT n` and NOT a precomputed rowid cutoff. The
    // design this implements assumed that ordering materializes the whole
    // doclist (~150-190 ms on its 200k prototype) and worked around it with a
    // "rowid >= cutoff" window over the last ~90 days. Re-measured on the live
    // 265k-row DB, that assumption does not hold: EXPLAIN QUERY PLAN reports
    // `SCAN f VIRTUAL TABLE INDEX 192:M1` — FTS5's native DESCENDING doclist
    // walk, which stops at the LIMIT. `"the"*` (87,834 total matches) returns
    // its newest 500 rows in 1.7 ms.
    //
    // So the cutoff buys nothing, and it costs correctness: the facets are
    // pushed into this query (they must be — filtering AFTER sampling returns a
    // false empty whenever the sample happens to miss the filter), and a
    // project whose rows all predate the window then matches zero rows inside
    // it. There is a real one in the live DB — `acme/meadow-web/.claude`, 144
    // rows, all at ids 16,893-17,375 against a table that reaches 264,979 —
    // where a 90-day cutoff turns genuine hits into an empty page and only a
    // second, unbounded pass recovers them. Letting FTS5 pick the boundary is
    // one query, never wrong, and no slower.
    //
    // THE PRICE, stated honestly: ANY facet that matches nothing (or nothing
    // recent) on a broad prefix forces the descending walk through the whole
    // doclist before it can fill, because there is no 500th row to stop at. It
    // is not the one exotic project the paragraph above names — measured on
    // `"the"*`, `host=nope`, `project=nope`, `from=2027` and that stale
    // project all land in the same 45-58 ms p50 band across runs, against
    // 2.2 ms unfiltered. A filtered search that finds NOTHING is the expensive
    // one, and a typo in a facet is the cheapest way to write one.
    //
    // Quoted as a band and not a number on purpose: the spread between runs
    // (and p95s reaching ~350 ms) is contention with the ingesting writer's WAL
    // checkpoint on the same file, not variance in this query. Anything under
    // ~10 ms here is measurable; 45 against 58 is not.
    //
    // ORDERED BY ROWID, WHICH IS INSERTION ORDER — near-chronological, not
    // chronological. Rows are numbered as the scanner reads files, so a batch
    // rsync of a remote host's transcripts appends week-old entries after
    // today's: 9,164 of the 264,978 adjacent id pairs in the live table
    // (3.5%) have a DECREASING timestamp. Accepted, because the alternative
    // (a timestamp index and a sort) costs the LIMIT's early exit, and because
    // "the 500 most recently INDEXED matching rows" is a defensible sample. It
    // is just not "the 500 newest", and `latestMatch` is the field to read for
    // time.
    //
    // The JOIN is what makes the facets available at all — the FTS table is
    // external-content and carries only `text`, so kind/project/host/timestamp
    // come from `message_text` by rowid (`SEARCH m USING INTEGER PRIMARY KEY`).
    //
    // LIMIT is the bound PLUS ONE: `rows.length > SEARCH_CANDIDATE_LIMIT` is
    // then the exact signal that more matches exist. Asking for exactly the
    // bound cannot tell a corpus with exactly 500 matches (complete, `hits`
    // exact) from one with 5,000 (sampled), and reported the first as
    // approximate.
    //
    // `db.query` caches the prepared statement by SQL string, so building the
    // string here is not re-preparing it: the same filter shape reuses the same
    // statement, which a hand-rolled Map of statements used to do by hand.
    const rows = this.db
      .query(
        `SELECT f.rowid AS id, f.rank AS rank,
                m.session_id AS sessionId, m.project, m.host, m.timestamp
         FROM message_text_fts f
         JOIN message_text m ON m.id = f.rowid
         WHERE message_text_fts MATCH ?${clauses.map((c) => ` AND ${c}`).join("")}
         ORDER BY f.rowid DESC
         LIMIT ${SEARCH_CANDIDATE_LIMIT + 1}`,
      )
      .all(...(params as never[])) as Array<{
      id: number;
      rank: number;
      sessionId: string | null;
      project: string;
      host: string;
      timestamp: string;
    }>;
    if (!rows.length) return empty;
    const approximate = rows.length > SEARCH_CANDIDATE_LIMIT;
    const candidates = rows.slice(0, SEARCH_CANDIDATE_LIMIT);

    // GROUPED IN JS, not SQL. `bm25()` is unusable under aggregation and the
    // `rank` column is only defined on a plain MATCH select, so a
    // `GROUP BY session_id` here would cost the ranking. Folding 500 rows into
    // a Map is microseconds and keeps the scan the only thing SQLite does.
    interface Acc {
      best: { id: number; rank: number; project: string; host: string; timestamp: string };
      latest: string;
      hits: number;
    }
    const bySession = new Map<string, Acc>();
    for (const r of candidates) {
      // `message_text.session_id` is NULLABLE (store.ts), and a null one has no
      // session to group under and no drill-down to link to — grouping it would
      // put `sessionId: null` in a result row the client turns into a URL.
      // Nothing in the live table has one today; this is what keeps that true
      // if an extractor ever emits one.
      if (r.sessionId === null) continue;
      const acc = bySession.get(r.sessionId);
      if (!acc) {
        bySession.set(r.sessionId, {
          best: {
            id: r.id,
            rank: r.rank,
            project: r.project,
            host: r.host,
            timestamp: r.timestamp,
          },
          latest: r.timestamp,
          hits: 1,
        });
        continue;
      }
      acc.hits++;
      if (r.timestamp > acc.latest) acc.latest = r.timestamp;
      // Lower bm25 is better. Project and host travel WITH the winning row: a
      // session that moved between machines or was re-rooted has rows under
      // both labels, and the honest answer is where the best hit is.
      if (r.rank < acc.best.rank) {
        acc.best = {
          id: r.id,
          rank: r.rank,
          project: r.project,
          host: r.host,
          timestamp: r.timestamp,
        };
      }
    }

    // Floor of 1 only; the ceiling is the route's (`SEARCH_MAX_SESSION_LIMIT`
    // via `clampInt`), which is where the HTTP contract lives.
    const limit = Math.max(1, Math.round(opts.limit ?? SEARCH_DEFAULT_SESSION_LIMIT));
    const ranked = [...bySession.entries()]
      .sort((a, b) => a[1].best.rank - b[1].best.rank)
      .slice(0, limit);

    // Snippets and the usage-table probe are asked for the SURVIVING sessions
    // only.
    const snippets = this.snippetsFor(match, ranked.map(([, v]) => v.best.id));
    const known = this.sessionsWithUsage(ranked.map(([k]) => k));

    return {
      query,
      match,
      approximate,
      candidates: candidates.length,
      candidateLimit: SEARCH_CANDIDATE_LIMIT,
      sessions: ranked.map(([sessionId, v]) => ({
        sessionId,
        project: v.best.project,
        host: v.best.host,
        latestMatch: v.latest,
        snippet: snippets.get(v.best.id) ?? "",
        snippetTimestamp: v.best.timestamp,
        hits: v.hits,
        exists: known.has(sessionId),
        rank: v.best.rank,
      })),
    };
  }

  /**
   * `snippet()` for a handful of already-chosen rowids.
   *
   * THE EXPENSIVE HALF OF THE ROUTE, and the reason it is shaped like this.
   *
   * The obvious spelling — `WHERE MATCH ? AND rowid IN (…)` — reads like a
   * lookup of a few rows and is not one. SQLite turns the `IN` into a rowid
   * EQUALITY constraint and calls FTS5's filter once PER ID, and each of those
   * calls re-resolves the match expression. That is free for a term the index
   * can name in one lookup and is not free for a prefix term: `prefix='3'`
   * indexes exactly the 3-character prefixes, so `"the"*` is one dictionary
   * entry (0.03 ms per row) while `"test"*` is a dictionary RANGE that has to
   * be reopened per row (3.5 ms). Measured, 30 rows, live DB:
   *
   *     "the"*            0.8 ms      "store ts"        3.3 ms
   *     "git" "commit"*  35.3 ms      "bun" "test"*   107.2 ms
   *
   * — a snippet pass that cost five times its own candidate scan (19.3 ms), on
   * a synchronous server. An earlier comment here claimed 1.3 ms for these 30
   * rows; that had only ever been measured on single-term queries.
   *
   * EXPLAIN QUERY PLAN says it in one line — the `IN` form is
   * `SCAN message_text_fts VIRTUAL TABLE INDEX 0:=M1`, an EQUALITY (`=`) plan
   * with no rowid range, i.e. a lookup per id.
   *
   * So the pass is a SCAN instead: one descending walk from the oldest wanted
   * rowid, with the `IN` moved into the SELECT list where it is an expression
   * and not a constraint, so the match resolves ONCE and `snippet()` is
   * evaluated only for the rows we asked for. That plans as
   * `SCAN message_text_fts VIRTUAL TABLE INDEX 192:M1>` — descending, and the
   * `>` is FTS5 taking the rowid floor as a range it can start from. Same rows,
   * byte-identical snippets (verified against the `IN` form on every shape
   * above), and:
   *
   *     "the"*            0.4 ms      "store ts"        0.7 ms
   *     "git" "commit"*   4.2 ms      "bun" "test"*    15.7 ms
   *
   * The walk is bounded by `SEARCH_CANDIDATE_LIMIT + 1`, and WITHOUT A FACET
   * that bound cannot bite: every wanted id came out of the candidate scan, so
   * the FTS rows at or above the oldest of them are exactly those candidates.
   * WITH a facet the candidates can be sparse in the doclist — a project whose
   * rows are all old — and the walk then stops short of them. Those ids fall
   * through to the per-rowid form, which is what it is good at (a handful of
   * seeks). A stopped-short walk is not free, but it is BOUNDED: the same
   * 501-entry walk the candidate scan already pays, measured at 15.3 ms for
   * the worst expression above and 0.1 ms for `"the"*`. So the sparse-facet
   * case is up to ~15 ms worse than the old shape, and every dense one — which
   * is every unfaceted query, i.e. what a type-ahead sends — is 5-7x better.
   *
   * NOTE WHAT THIS DOES NOT FIX: a repeated-phrase query is expensive here
   * whichever form is used (the 67-phrase paste cost 725.1 ms as seeks and
   * 681.2 ms as a scan). That one is fixed upstream, by deduping the phrases in
   * `buildMatchExpression`.
   */
  private snippetsFor(match: string, ids: number[]): Map<number, string> {
    const out = new Map<number, string>();
    if (!ids.length) return out;
    const holes = ids.map(() => "?").join(",");
    let floor = ids[0]!;
    for (const id of ids) if (id < floor) floor = id;

    const scanned = this.db
      .query(
        `SELECT rowid AS id,
                CASE WHEN rowid IN (${holes})
                     THEN snippet(message_text_fts, 0, ?, ?, '…', 20) END AS snippet
         FROM message_text_fts
         WHERE message_text_fts MATCH ? AND rowid >= ?
         ORDER BY rowid DESC
         LIMIT ${SEARCH_CANDIDATE_LIMIT + 1}`,
      )
      .all(...(ids as never[]), SNIPPET_MARK_OPEN, SNIPPET_MARK_CLOSE, match, floor) as Array<{
      id: number;
      snippet: string | null;
    }>;
    for (const r of scanned) if (r.snippet !== null) out.set(r.id, r.snippet);

    const missed = ids.filter((id) => !out.has(id));
    if (missed.length) {
      const rows = this.db
        .query(
          `SELECT rowid AS id,
                  snippet(message_text_fts, 0, ?, ?, '…', 20) AS snippet
           FROM message_text_fts
           WHERE message_text_fts MATCH ?
             AND rowid IN (${missed.map(() => "?").join(",")})`,
        )
        .all(SNIPPET_MARK_OPEN, SNIPPET_MARK_CLOSE, match, ...(missed as never[])) as Array<{
        id: number;
        snippet: string;
      }>;
      for (const r of rows) out.set(r.id, r.snippet);
    }
    return out;
  }

  close(): void {
    this.db.close();
  }
}
