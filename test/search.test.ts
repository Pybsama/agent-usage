// `/api/search` and the `SearchIndex` behind it (src/search.ts).
//
// NEVER against data/usage.db: every case builds its own store in a temp dir.
// The measurements that justify the query shape live in the module's comments
// and the PR body; what is asserted here is the behaviour those measurements
// were taken to protect —
//
//   * raw punctuation and FTS5 operator words never reach SQLite, so the
//     eleven-of-twelve syntax errors a type-ahead sends become results or an
//     empty list, never a 500;
//   * the trailing `*` appears only when it is backed by the `prefix='3'`
//     index, because that is the 50-500x cliff;
//   * facets are inside the candidate query, so a filtered search cannot
//     return the false empty that filtering after sampling produces;
//   * `candidates < candidateLimit` is exact and `=== candidateLimit` is
//     approximate — exercised in BOTH directions.

import { expect, test, describe, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store";
import { startServer, type RunningServer } from "../src/server";
import {
  buildMatchExpression,
  capQuery,
  parseSearchBound,
  SearchIndex,
  SEARCH_CANDIDATE_LIMIT,
  SEARCH_MAX_QUERY_CHARS,
  SNIPPET_MARK_CLOSE,
  SNIPPET_MARK_OPEN,
} from "../src/search";
import { ftsIntegrityCheck } from "./fts-integrity";
import type { MessageTextRecord, UsageRow } from "../src/parse";

const PROJ_A = "/Users/rune/source/private/torrent-manager";
const PROJ_B = "/Users/rune/source/private/aksje-trader";

let dir: string;
let store: SqliteStore;
let index: SearchIndex;
let running: RunningServer;
let base: string;

/** One text row; `id`/`uuid` are unique per call so nothing first-seen-wins away. */
let seq = 0;
const text = (over: Partial<MessageTextRecord> = {}): MessageTextRecord => ({
  sessionId: "s-alpha",
  uuid: `u${seq++}`,
  kind: "user",
  project: PROJ_A,
  host: "mini",
  timestamp: "2026-08-01T10:00:00.000Z",
  text: "placeholder",
  ...over,
});

const usage = (over: Partial<UsageRow> = {}): UsageRow => ({
  dedupKey: `${over.messageId ?? "m1"} `,
  messageId: "m1",
  requestId: "",
  timestamp: "2026-08-01T10:00:00.000Z",
  model: "claude-opus-4-8",
  project: PROJ_A,
  sessionId: "s-alpha",
  sourceFile: "/tmp/a.jsonl",
  input: 100,
  output: 10,
  cacheRead: 0,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  agentId: null,
  ...over,
});

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-search-"));
  store = new SqliteStore(join(dir, "search.db"), { host: "mini" });

  // s-alpha — the session that touched src/store.ts, on mini/PROJ_A. Its
  // `paths` row is the one a quoted path query has to find.
  store.upsertText(text({ text: "why is the rowid window design like that?" }));
  store.upsertText(
    text({
      kind: "paths",
      text: "src/store.ts src/search.ts bun test",
      timestamp: "2026-08-01T10:05:00.000Z",
    }),
  );
  store.upsertText(
    text({
      kind: "assistant",
      text: "The rowid window is a sampling bound, not a correctness one.",
      timestamp: "2026-08-01T10:10:00.000Z",
    }),
  );
  // s-beta — a DIFFERENT project and host, so the facets have something to
  // separate. Also touches store.ts, so a project filter has to pick sides.
  store.upsertText(
    text({
      sessionId: "s-beta",
      project: PROJ_B,
      host: "macpro",
      kind: "paths",
      text: "src/store.ts scripts/backfill.ts",
      timestamp: "2026-08-02T09:00:00.000Z",
    }),
  );
  store.upsertText(
    text({
      sessionId: "s-beta",
      project: PROJ_B,
      host: "macpro",
      text: "hardening the ingest scanner",
      timestamp: "2026-08-02T09:01:00.000Z",
    }),
  );
  // s-orphan — searchable, but NOT in `messages`. The no-usage bucket the
  // client must render non-navigable.
  store.upsertText(
    text({
      sessionId: "s-orphan",
      kind: "assistant",
      text: "an orphan session that never produced a usage row",
      timestamp: "2026-08-03T08:00:00.000Z",
    }),
  );
  // s-early — one `floodterm` row written BEFORE the flood, on the other host.
  // Filtered to that host it is the only candidate, and it sits deeper in the
  // doclist than the snippet scan's bound reaches, which is the one shape that
  // makes `snippetsFor` fall back to the per-rowid form.
  store.upsertText(
    text({
      sessionId: "s-early",
      host: "macpro",
      kind: "assistant",
      text: "floodterm named once, long before the flood",
      timestamp: "2026-08-03T09:30:00.000Z",
    }),
  );
  // s-brim — EXACTLY the candidate bound. The scan asks for one row more than
  // the bound, so this must come back exact, not approximate.
  for (let i = 0; i < SEARCH_CANDIDATE_LIMIT; i++) {
    store.upsertText(
      text({
        sessionId: "s-brim",
        kind: "assistant",
        text: `brimterm occurrence ${i}`,
        timestamp: `2026-08-03T11:00:00.${String(i).padStart(3, "0")}Z`,
      }),
    );
  }
  // s-flood — more matches on one term than the candidate scan will look at, so
  // `approximate` has a true case. Newest of all, so it also proves the scan
  // takes the most recently INDEXED rows: every one of these must be inside the
  // sample.
  for (let i = 0; i < SEARCH_CANDIDATE_LIMIT + 100; i++) {
    store.upsertText(
      text({
        sessionId: "s-flood",
        kind: "assistant",
        text: `floodterm occurrence ${i}`,
        timestamp: `2026-08-04T10:00:00.${String(i).padStart(3, "0")}Z`,
      }),
    );
  }

  // s-sort-old / s-sort-new — the pair that separates the two ORDERS, on a term
  // nothing else in this fixture carries. bm25 rewards a short document, so the
  // OLDER session's bare mention outranks the newer one's mention inside a
  // sentence: by rank the old one is first, by date the new one is. Without a
  // pair whose two orders disagree, a `sort=recent` assertion passes on a
  // server that ignores the parameter entirely.
  store.upsertText(
    text({
      sessionId: "s-sort-old",
      kind: "assistant",
      text: "sortterm",
      timestamp: "2026-07-20T08:00:00.000Z",
    }),
  );
  store.upsertText(
    text({
      sessionId: "s-sort-new",
      kind: "assistant",
      text: "sortterm mentioned once inside a much longer sentence of unrelated words",
      timestamp: "2026-08-05T08:00:00.000Z",
    }),
  );

  // s-tie-short / s-tie-long — the SAME `latestMatch` to the millisecond, so the
  // recency sort has to fall through to rank. Written short-first on purpose:
  // the candidate scan is rowid DESCENDING, so scan order (and therefore Map
  // insertion order) puts the LONG one first, and a missing tiebreak shows up as
  // that order surviving.
  store.upsertText(
    text({
      sessionId: "s-tie-short",
      kind: "assistant",
      text: "tieterm",
      timestamp: "2026-08-06T12:00:00.000Z",
    }),
  );
  store.upsertText(
    text({
      sessionId: "s-tie-long",
      kind: "assistant",
      text: "tieterm buried in a much longer line of words that dilute the score",
      timestamp: "2026-08-06T12:00:00.000Z",
    }),
  );

  // A row with NO session_id — the column is nullable, and a null one has no
  // drill-down to link to, so grouping must drop it rather than emit
  // `sessionId: null`.
  store.upsertText(
    text({
      sessionId: null,
      kind: "assistant",
      text: "a sessionless row that still mentions rowid",
      timestamp: "2026-08-03T09:00:00.000Z",
    }),
  );

  // Usage rows for every session BUT s-orphan.
  store.upsert(usage({ messageId: "m-alpha", sessionId: "s-alpha" }));
  store.upsert(usage({ messageId: "m-beta", sessionId: "s-beta", project: PROJ_B }));
  store.upsert(usage({ messageId: "m-flood", sessionId: "s-flood" }));

  // The index has to agree with the content table it is external to; the bare
  // `integrity-check` form passes on a broken one (see fts-integrity.ts).
  ftsIntegrityCheck(store);

  index = new SearchIndex(store.db.filename, (ids) => store.sessionsWithUsage(ids));
  running = await startServer({
    heartbeatPath: null,
    store,
    port: 0,
    host: "127.0.0.1",
    roots: [],
    rateLimitsDir: join(dir, "no-ratelimits"),
  });
  base = `http://127.0.0.1:${running.port}`;
});

afterAll(() => {
  running.stop();
  index.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const get = async (path: string) => {
  const r = await fetch(base + path);
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};

describe("buildMatchExpression", () => {
  test("whitespace words become AND-ed phrases, punctuation becomes a boundary", () => {
    expect(buildMatchExpression("store.ts")).toBe('"store ts"');
    // No star: `don't` tokenizes to [don, t] and the prefix would land on a
    // single character. See the prefix test below.
    expect(buildMatchExpression("don't")).toBe('"don t"');
    expect(buildMatchExpression("rowid window")).toBe('"rowid" "window"*');
  });

  test("FTS5's own operators are inert, because they are inside a phrase", () => {
    // Every one of these is a syntax error as raw input — see the module head.
    // Case is left alone: `unicode61` folds at match time, so `"AND"` is the
    // word and not the operator whatever case it is in.
    expect(buildMatchExpression("AND")).toBe('"AND"*');
    expect(buildMatchExpression("a AND b OR")).toBe('"a" "AND" "b" "OR"');
    expect(buildMatchExpression("foo(")).toBe('"foo"*');
    expect(buildMatchExpression('"')).toBeNull();
    expect(buildMatchExpression("back\\")).toBe('"back"*');
    // `NEAR(a` is one whitespace word, so its two tokens stay one phrase — the
    // adjacency the user typed, with FTS5's NEAR operator nowhere in sight.
    expect(buildMatchExpression("NEAR(a b)")).toBe('"NEAR a" "b"');
  });

  test("the prefix star is only spent on a token the prefix='3' index covers", () => {
    // The cliff this rule exists for: "a"* measured 260.0 ms against 1.7 ms for
    // "the"* on the live index. The rule is on the trailing TOKEN, which is why
    // `store.ts` — tokens [store, ts] — gets no star despite being 8 characters.
    expect(buildMatchExpression("the")).toBe('"the"*');
    expect(buildMatchExpression("th")).toBe('"th"');
    expect(buildMatchExpression("hardening a")).toBe('"hardening" "a"');
    expect(buildMatchExpression("store.ts")).toBe('"store ts"');
    expect(buildMatchExpression("store.tsx")).toBe('"store tsx"*');
  });

  test("input that tokenizes to nothing is null, not an expression", () => {
    for (const raw of ["!!!", "()", "***", "   ", "-", "\\"]) {
      expect(buildMatchExpression(raw)).toBeNull();
    }
  });

  test("a long paste is capped rather than refused", () => {
    const m = buildMatchExpression("x".repeat(400))!;
    expect(m).toBe(`"${"x".repeat(200)}"*`);
  });

  test("repeated phrases are deduped, because FTS5 pays for every copy", () => {
    // The shape that cost 979 ms end to end: a 200-char paste of two stopwords.
    // 67 phrases before, 3 after — and the 3 are the same conjunction, since a
    // repeated phrase in an AND is a no-op.
    const paste = "the a ".repeat(40);
    expect(buildMatchExpression(paste)).toBe('"the" "a" "th"');
    expect(buildMatchExpression("rowid rowid window")).toBe('"rowid" "window"*');
    // The star is NOT moved onto a survivor when the trailing word was itself a
    // repeat: `"the"* AND "a"` would be BROADER than what was typed, whereas
    // `"the" AND "a"` is exactly what `"the" "a" "the"*` meant.
    expect(buildMatchExpression("the a the")).toBe('"the" "a"');
    expect(buildMatchExpression("the the")).toBe('"the"');
  });
});

describe("capQuery", () => {
  test("caps, trims, and is idempotent", () => {
    expect(capQuery("  store.ts  ")).toBe("store.ts");
    expect(capQuery("x".repeat(400))).toBe("x".repeat(SEARCH_MAX_QUERY_CHARS));
    const once = capQuery("y".repeat(400));
    expect(capQuery(once)).toBe(once);
  });

  test("the cap does not split an astral character in half", () => {
    // A lone surrogate would be echoed back in `query` and rendered as a
    // replacement character the user never typed.
    const q = "a".repeat(SEARCH_MAX_QUERY_CHARS - 1) + "😀tail";
    const capped = capQuery(q);
    expect(capped.length).toBe(SEARCH_MAX_QUERY_CHARS - 1);
    expect(capped).toBe("a".repeat(SEARCH_MAX_QUERY_CHARS - 1));
    // One unit earlier the whole emoji fits, and stays whole.
    const fits = capQuery("a".repeat(SEARCH_MAX_QUERY_CHARS - 2) + "😀tail");
    expect(fits.endsWith("😀")).toBe(true);
    expect([...fits].every((c) => c.codePointAt(0)! < 0xd800 || c.codePointAt(0)! > 0xdfff)).toBe(
      true,
    );
  });
});

describe("parseSearchBound", () => {
  test("a date-only bound covers the WHOLE day, at both ends", () => {
    expect(parseSearchBound("2026-08-03", "from")).toBe("2026-08-03T00:00:00.000Z");
    // The bug this replaces: `to=2026-08-03` compared lexically against
    // `2026-08-03T09:12:…` and dropped 133 of that day's 134 rows.
    expect(parseSearchBound("2026-08-03", "to")).toBe("2026-08-03T23:59:59.999Z");
  });

  test("an ISO instant is normalized, and normalizing is idempotent", () => {
    expect(parseSearchBound("2026-08-03T12:00:00.000Z", "to")).toBe("2026-08-03T12:00:00.000Z");
    expect(parseSearchBound("2026-08-03T12:00:00+02:00", "from")).toBe(
      "2026-08-03T10:00:00.000Z",
    );
    const once = parseSearchBound("2026-08-03", "to")!;
    expect(parseSearchBound(once, "to")).toBe(once);
  });

  test("anything that is not a date is null, never a lexical comparison", () => {
    // `from=notadate` used to compare as the string "notadate", which sorts
    // above every ISO timestamp — a confident, empty, wrong 200.
    for (const raw of ["notadate", "", "2026-13-01", "2026-02-30", "yesterday", "--"]) {
      expect(parseSearchBound(raw, "from")).toBeNull();
    }
  });
});

describe("SearchIndex.search", () => {
  test("a quoted path finds the sessions whose tool calls named that file", () => {
    const r = index.search({ q: "store.ts" });
    expect(r.match).toBe('"store ts"');
    expect(new Set(r.sessions.map((s) => s.sessionId))).toEqual(
      new Set(["s-alpha", "s-beta"]),
    );
    // The snippet is around the matched term, and marked with the exported
    // constants rather than HTML.
    const snip = r.sessions[0]!.snippet;
    expect(snip).toContain(SNIPPET_MARK_OPEN);
    expect(snip).toContain(SNIPPET_MARK_CLOSE);
    expect(snip).not.toContain("<");
  });

  test("every punctuation/operator input answers, none throws", () => {
    for (const q of [
      "store.ts",
      "don't",
      "foo(",
      '"',
      "AND",
      "a AND b OR",
      "back\\",
      "NEAR(a b)",
      "()",
      "^^^",
      "*",
    ]) {
      const r = index.search({ q });
      expect(Array.isArray(r.sessions)).toBe(true);
    }
  });

  test("facets are pushed into the scan, so a filtered search still finds hits", () => {
    expect(index.search({ q: "store.ts", project: PROJ_B }).sessions.map((s) => s.sessionId))
      .toEqual(["s-beta"]);
    expect(index.search({ q: "store.ts", host: "mini" }).sessions.map((s) => s.sessionId))
      .toEqual(["s-alpha"]);
    expect(index.search({ q: "store.ts", kind: "paths" }).sessions.length).toBe(2);
    // The same query filtered to a kind that carries no such text is a HONEST
    // empty, not an accident of sampling.
    expect(index.search({ q: "store.ts", kind: "user" }).sessions).toEqual([]);
  });

  test("from/to bound the scan inclusively", () => {
    expect(
      index.search({ q: "store.ts", from: "2026-08-02T00:00:00.000Z" }).sessions.map(
        (s) => s.sessionId,
      ),
    ).toEqual(["s-beta"]);
    expect(
      index.search({ q: "store.ts", to: "2026-08-01T23:59:59.000Z" }).sessions.map(
        (s) => s.sessionId,
      ),
    ).toEqual(["s-alpha"]);
    expect(index.search({ q: "store.ts", from: "2027-01-01T00:00:00.000Z" }).sessions)
      .toEqual([]);
  });

  test("a session with no usage rows is flagged, not hidden", () => {
    const r = index.search({ q: "orphan" });
    const hit = r.sessions.find((s) => s.sessionId === "s-orphan")!;
    expect(hit.exists).toBe(false);
    expect(index.search({ q: "rowid" }).sessions.every((s) => s.exists)).toBe(true);
  });

  test("the full-materialization signal, both directions", () => {
    // EXACT: fewer candidates than the bound proves nothing was left behind, so
    // the per-session hit counts are the real ones. s-alpha names `rowid` in
    // its prompt and again in the reply — two rows, and exactly two.
    const exact = index.search({ q: "rowid" });
    expect(exact.candidates).toBeLessThan(exact.candidateLimit);
    expect(exact.approximate).toBe(false);
    expect(exact.sessions.find((s) => s.sessionId === "s-alpha")!.hits).toBe(2);

    // EXACTLY THE BOUND is still exact. The scan asks for the bound PLUS ONE,
    // so "as many rows as the bound" and "more rows than the bound" are
    // distinguishable; comparing `>= bound` reported a complete 500-row match
    // set as sampled.
    const brim = index.search({ q: "brimterm" });
    expect(brim.candidates).toBe(SEARCH_CANDIDATE_LIMIT);
    expect(brim.approximate).toBe(false);
    expect(brim.sessions.find((s) => s.sessionId === "s-brim")!.hits).toBe(
      SEARCH_CANDIDATE_LIMIT,
    );

    // APPROXIMATE: 600 rows carry `floodterm`, the scan looks at 500, and both
    // the flag and the capped count say so.
    const capped = index.search({ q: "floodterm" });
    expect(capped.candidates).toBe(SEARCH_CANDIDATE_LIMIT);
    expect(capped.approximate).toBe(true);
    const flood = capped.sessions.find((s) => s.sessionId === "s-flood")!;
    expect(flood.hits).toBe(SEARCH_CANDIDATE_LIMIT);
    // ...and the sample is the NEWEST rows, not the oldest: occurrence 599 is
    // the last one written, and it must be in there.
    expect(flood.latestMatch).toBe("2026-08-04T10:00:00.599Z");
  });

  test("sessions come back best-rank-first, and the limit is on sessions", () => {
    const r = index.search({ q: "store.ts" });
    expect(r.sessions.map((s) => s.rank)).toEqual([...r.sessions.map((s) => s.rank)].sort((a, b) => a - b));
    expect(index.search({ q: "store.ts", limit: 1 }).sessions.length).toBe(1);
  });

  test("sort=recent orders by latestMatch, and the limit is applied AFTER it", () => {
    // The two orders DISAGREE on this pair by construction (see the fixture):
    // the older session ranks better, so an implementation that ignored `sort`
    // would return the same list for both and fail here.
    const ranked = index.search({ q: "sortterm" });
    expect(ranked.sort).toBe("rank");
    expect(ranked.sessions.map((s) => s.sessionId)).toEqual(["s-sort-old", "s-sort-new"]);

    const recent = index.search({ q: "sortterm", sort: "recent" });
    expect(recent.sort).toBe("recent");
    expect(recent.sessions.map((s) => s.sessionId)).toEqual(["s-sort-new", "s-sort-old"]);

    // THE ORDER IS THE ONLY THING THAT CHANGED. Same candidate scan, same
    // sessions, same counts — a sort that quietly changed membership would be a
    // filter wearing a sort's label.
    expect([...recent.sessions.map((s) => s.sessionId)].sort()).toEqual(
      [...ranked.sessions.map((s) => s.sessionId)].sort(),
    );
    expect(recent.candidates).toBe(ranked.candidates);

    // AND THE SLICE IS AFTER THE SORT. `limit: 1` under `recent` must be the
    // NEWEST session, not the best-ranked one re-labelled — sorting a sliced
    // list would hand back a "newest first" page whose newest session had been
    // cut before it could be ordered. This is the assertion that catches it:
    // under `rank` the same limit keeps the OTHER session.
    expect(index.search({ q: "sortterm", sort: "recent", limit: 1 }).sessions[0]!.sessionId).toBe(
      "s-sort-new",
    );
    expect(index.search({ q: "sortterm", limit: 1 }).sessions[0]!.sessionId).toBe("s-sort-old");

    // WHAT THE KEY IS, pinned as a value rather than as an order: the session's
    // newest MATCHING row — not its last activity, and not the row that ranked
    // best. s-alpha talked until 10:10 but last named `store.ts` at 10:05, and
    // 10:05 is what it carries. (The ORDER is pinned by the `sortterm` pair
    // above; these two sessions happen to agree in both orders, so the list
    // below would not catch a sort that was ignored.)
    const multi = index.search({ q: "store.ts", sort: "recent" });
    expect(multi.sessions.map((s) => s.sessionId)).toEqual(["s-beta", "s-alpha"]);
    expect(multi.sessions.map((s) => s.latestMatch)).toEqual([
      "2026-08-02T09:00:00.000Z",
      "2026-08-01T10:05:00.000Z",
    ]);
  });

  test("an exact tie on latestMatch falls back to rank, not to scan order", () => {
    // Two sessions whose newest match is the same instant — a synced pair, or
    // one session's rows split across projects. Without the tiebreak they come
    // back in Map insertion order, which is candidate-scan order: stable, and
    // meaningless to a reader.
    const tied = index.search({ q: "tieterm", sort: "recent" });
    expect(tied.sessions.map((s) => s.latestMatch)).toEqual([
      "2026-08-06T12:00:00.000Z",
      "2026-08-06T12:00:00.000Z",
    ]);
    expect(tied.sessions.map((s) => s.sessionId)).toEqual(["s-tie-short", "s-tie-long"]);
    expect(tied.sessions[0]!.rank).toBeLessThan(tied.sessions[1]!.rank);
  });

  test("a row with no session_id is dropped, not grouped under null", () => {
    // `message_text.session_id` is nullable, and `sessionId: null` in a result
    // row becomes a drill-down link to nowhere.
    const r = index.search({ q: "rowid" });
    // Three rows carry `rowid`: two of s-alpha's and the sessionless one. The
    // sessionless row IS a candidate — it matched — it just has no session to
    // fold into, so it produces no result row at all.
    expect(r.candidates).toBe(3);
    expect(r.sessions.map((s) => s.sessionId)).toEqual(["s-alpha"]);
    expect(r.sessions[0]!.hits).toBe(2);
  });

  test("the snippet dates itself, and does not borrow latestMatch's date", () => {
    // s-alpha names `rowid` in a 10:00 prompt and again in a 10:10 reply. The
    // snippet comes from whichever ranked best; `latestMatch` is always 10:10.
    const hit = index.search({ q: "rowid" }).sessions.find((s) => s.sessionId === "s-alpha")!;
    expect(hit.latestMatch).toBe("2026-08-01T10:10:00.000Z");
    expect(["2026-08-01T10:00:00.000Z", "2026-08-01T10:10:00.000Z"]).toContain(
      hit.snippetTimestamp,
    );
    expect(hit.snippet).toContain(SNIPPET_MARK_OPEN);
  });

  test("a hit the bounded snippet scan cannot reach still gets a snippet", () => {
    // s-early's only `floodterm` row sits under 600 newer ones, so the scan —
    // bounded by the same 500 the candidate scan is — stops short of it and the
    // per-rowid fallback has to fill it in. Without the fallback this snippet
    // is the empty string.
    const r = index.search({ q: "floodterm", host: "macpro" });
    expect(r.sessions.map((s) => s.sessionId)).toEqual(["s-early"]);
    expect(r.sessions[0]!.snippet).toContain(SNIPPET_MARK_OPEN);
    expect(r.sessions[0]!.snippet).not.toBe("");
  });

  test("an unparseable date bound throws rather than answering a false empty", () => {
    // The route 400s before this, so the throw is the in-process backstop. What
    // must NOT happen is a lexical comparison against the string "notadate".
    expect(() => index.search({ q: "store.ts", from: "notadate" })).toThrow(RangeError);
    // A date-only bound covers the whole day, so `to` on s-beta's own day keeps
    // s-beta — it used to drop everything but a midnight row.
    expect(
      index.search({ q: "store.ts", to: "2026-08-02" }).sessions.map((s) => s.sessionId).sort(),
    ).toEqual(["s-alpha", "s-beta"]);
    expect(
      index.search({ q: "store.ts", to: "2026-08-01" }).sessions.map((s) => s.sessionId),
    ).toEqual(["s-alpha"]);
  });
});

describe("GET /api/search", () => {
  test("a query shorter than the minimum is an empty envelope with a reason", async () => {
    // NOT a 400: the caller is a type-ahead, and `s` on the way to `store.ts`
    // is not a client error. The index is still never asked — `match` is null.
    const full = await get("/api/search?q=store.ts");
    for (const q of ["", "a", "th", "  x  ", '"', "()"]) {
      const r = await get(`/api/search?q=${encodeURIComponent(q)}`);
      expect(r.status).toBe(200);
      expect(r.body.sessions).toEqual([]);
      expect(r.body.match).toBeNull();
      expect(String(r.body.reason)).toContain("at least 3");
      // Same SHAPE as a real answer, plus the reason — this is the response a
      // type-ahead is guaranteed to see first, and a client that finds a field
      // missing here breaks on the first keystroke.
      expect(Object.keys(r.body).sort()).toEqual(
        [...Object.keys(full.body), "reason"].sort(),
      );
    }
  });

  test("a long-enough query that tokenizes to nothing is a plain empty result", async () => {
    // The difference from the case above: this one WAS searched. No `reason`,
    // because nothing about it needs explaining.
    const r = await get(`/api/search?q=${encodeURIComponent("!!!!")}`);
    expect(r.status).toBe(200);
    expect(r.body.sessions).toEqual([]);
    expect(r.body.match).toBeNull();
    expect(r.body.reason).toBeUndefined();
  });

  test("an unknown kind is refused rather than silently widened", async () => {
    const r = await get("/api/search?q=store.ts&kind=tool");
    expect(r.status).toBe(400);
    expect(String(r.body.error)).toContain("user, assistant, paths");
  });

  test("an unknown sort is refused, and a known one reorders the answer", async () => {
    const bad = await get("/api/search?q=sortterm&sort=oldest");
    expect(bad.status).toBe(400);
    expect(String(bad.body.error)).toContain("rank, recent");

    const dflt = await get("/api/search?q=sortterm");
    expect(dflt.body.sort).toBe("rank");
    expect((dflt.body.sessions as Array<{ sessionId: string }>).map((s) => s.sessionId)).toEqual([
      "s-sort-old",
      "s-sort-new",
    ]);

    const recent = await get("/api/search?q=sortterm&sort=recent");
    expect(recent.status).toBe(200);
    expect(recent.body.sort).toBe("recent");
    expect((recent.body.sessions as Array<{ sessionId: string }>).map((s) => s.sessionId)).toEqual([
      "s-sort-new",
      "s-sort-old",
    ]);

    // `sort=` is "the default", the same way `kind=` is "any" — an HTML select's
    // empty option must not 400.
    expect((await get("/api/search?q=sortterm&sort=")).status).toBe(200);
  });

  test("the below-floor envelope echoes the sort it was asked for", async () => {
    // The type-ahead sends its first two characters WITH the reader's chosen
    // order, and the client labels the order it got back. An envelope that
    // answered those with the default would have the chips disagree with the
    // status line for exactly as long as the field is under the floor — and
    // this is the response every search is guaranteed to see first.
    const r = await get("/api/search?q=so&sort=recent");
    expect(r.status).toBe(200);
    expect(r.body.sort).toBe("recent");
    expect(r.body.sessions).toEqual([]);
    // Still validated BEFORE the floor check: a bad sort is a 400 even here.
    expect((await get("/api/search?q=so&sort=nope")).status).toBe(400);
  });

  test("the punctuation inputs are 200s over the wire too", async () => {
    for (const q of ["store.ts", "don't", "foo(", '"', "AND", "a AND b OR", "back\\", "()"]) {
      const r = await get(`/api/search?q=${encodeURIComponent(q)}`);
      expect(r.status).toBe(200);
      expect(Array.isArray(r.body.sessions)).toBe(true);
    }
  });

  test("the envelope carries the session shape the client renders", async () => {
    const r = await get("/api/search?q=store.ts");
    expect(r.status).toBe(200);
    expect(r.body.approximate).toBe(false);
    expect(r.body.match).toBe('"store ts"');
    expect(typeof r.body.generatedAt).toBe("string");
    const sessions = r.body.sessions as Array<Record<string, unknown>>;
    expect(Object.keys(sessions[0]!).sort()).toEqual([
      "exists",
      "hits",
      "host",
      "latestMatch",
      "project",
      "rank",
      "sessionId",
      "snippet",
      "snippetTimestamp",
    ]);
  });

  test("an empty facet is 'any', uniformly across all five", async () => {
    // `<option value="">` is how an HTML select spells "no filter", and it
    // reaches the server as `kind=`. That used to be a 400 for `kind` while
    // `project=` and `host=` were quietly ignored.
    const full = await get("/api/search?q=store.ts");
    for (const qs of ["kind=", "project=", "host=", "from=", "to=", "kind=&project=&from="]) {
      const r = await get(`/api/search?q=store.ts&${qs}`);
      expect(r.status).toBe(200);
      expect(r.body.sessions).toEqual(full.body.sessions);
    }
  });

  test("an unparseable date is a 400, not a confident empty list", async () => {
    for (const qs of ["from=notadate", "to=notadate", "from=2026-13-01", "to=yesterday"]) {
      const r = await get(`/api/search?q=store.ts&${qs}`);
      expect(r.status).toBe(400);
      expect(String(r.body.error)).toContain("ISO instant");
    }
    // And a date-only bound is accepted, covering the whole day.
    const ok = await get("/api/search?q=store.ts&to=2026-08-02");
    expect(ok.status).toBe(200);
    expect((ok.body.sessions as Array<{ sessionId: string }>).length).toBe(2);
  });

  test("the echoed query is the CAPPED one, same as SearchResult.query", async () => {
    const long = "x".repeat(400);
    const r = await get(`/api/search?q=${encodeURIComponent(long)}`);
    expect(r.status).toBe(200);
    expect(r.body.query).toBe("x".repeat(SEARCH_MAX_QUERY_CHARS));
  });

  test("facets and limit ride the query string", async () => {
    const r = await get(`/api/search?q=store.ts&project=${encodeURIComponent(PROJ_B)}`);
    expect((r.body.sessions as Array<{ sessionId: string }>).map((s) => s.sessionId)).toEqual([
      "s-beta",
    ]);
    const one = await get("/api/search?q=store.ts&limit=1");
    expect((one.body.sessions as unknown[]).length).toBe(1);
  });

  test("it is a GET-only route, and says so", async () => {
    const r = await fetch(base + "/api/search?q=store.ts", { method: "POST" });
    expect(r.status).toBe(405);
    expect(r.headers.get("allow")).toBe("GET, HEAD");
  });
});

describe("GET /api/search when the query itself fails", () => {
  // Its own store and server: this one breaks the DB under the running index,
  // which nothing else in the file may see.
  test("a SQLite failure is a 503, not a raw 500", async () => {
    const d = mkdtempSync(join(tmpdir(), "claude-usage-search-fail-"));
    const s = new SqliteStore(join(d, "fail.db"), { host: "mini" });
    s.upsertText(text({ text: "a row to search for before the table goes away" }));
    const srv = await startServer({
      heartbeatPath: null,
      store: s,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(d, "no-ratelimits"),
    });
    const url = `http://127.0.0.1:${srv.port}/api/search?q=search`;
    expect((await fetch(url)).status).toBe(200);

    // A schema change under a live server — the same class of failure as a
    // SQLITE_BUSY that outlasts the 2 s busy_timeout mid-checkpoint. Either
    // way the search box must be told the index is unavailable, not handed a
    // 500 out of an unhandled throw.
    s.db.exec("DROP TABLE message_text_fts");
    const r = await fetch(url);
    expect(r.status).toBe(503);
    expect(String(((await r.json()) as { error: string }).error)).toContain("unavailable");

    srv.stop();
    s.close();
    rmSync(d, { recursive: true, force: true });
  });
});
