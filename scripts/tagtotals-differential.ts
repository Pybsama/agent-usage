#!/usr/bin/env bun
/**
 * THE `tagTotals` SESSION-SCOPE DIFFERENTIAL — acceptance 1 of
 * architecture-hardening-2 PR3 (#197).
 *
 * That PR rewrote the session-scoped half of `SqliteStore.tagTotals` around a
 * `scoped` CTE. The claim is that the new shape is the SAME query, only cheaper,
 * and that claim is about the production corpus rather than about a fixture: the
 * two shapes differ in which rows SQLite builds before throwing them away, so
 * the only place they could disagree is on real tag and `agent_links` topology.
 *
 * So this runs BOTH — the pre-PR SQL, spelled out below, and whatever
 * `store.tagTotals` is today — over N real sessions × both kinds, and compares
 * the folded answers. Nothing is asserted about the numbers themselves; the
 * assertion is that the two agree, which is what a rewrite meant to be invisible
 * has to prove.
 *
 * The old SQL is a COPY, deliberately: reading it out of git at run time would
 * make the harness depend on the history it is measuring, and a copy that drifts
 * fails loudly (the differential stops matching) rather than silently.
 *
 * READ-ONLY, through `SqliteStore.openReadOnly` — point it at a `VACUUM INTO`
 * copy, never at `data/usage.db`.
 *
 * `--provider` and `--since` exist because the two shapes take three predicates
 * and the default sweep exercises one. A busiest-sessions sample is all Claude
 * and unwindowed, so the `provider` and `timestamp` holes — which moved from the
 * outer `WHERE` into the `scoped` CTE — are never varied by it. Pass them to
 * cover the arms the sample cannot reach.
 *
 * Usage:
 *   bun scripts/tagtotals-differential.ts --db /tmp/scratch/usage-frozen.db \
 *       [--sessions 150] [--provider claude] [--since 2026-08-01T00:00:00.000Z]
 */
import type { Database } from "bun:sqlite";
import { costForTokens } from "../src/pricing.ts";
import { AGENT_LINK_LATEST, SqliteStore } from "../src/store.ts";
import { absPath, optionalArg } from "./argv.ts";

const dbArg = optionalArg("--db");
if (!dbArg) {
  console.error(
    "usage: bun scripts/tagtotals-differential.ts --db <copy.db> [--sessions N] " +
      "[--provider P] [--since ISO]",
  );
  process.exit(2);
}
const wanted = Number(optionalArg("--sessions") ?? "150");
if (!Number.isFinite(wanted) || wanted <= 0) {
  console.error(`--sessions needs a positive count`);
  process.exit(2);
}
const provider = optionalArg("--provider") ?? "claude";
const since = optionalArg("--since") ?? undefined;
if (since !== undefined && Number.isNaN(Date.parse(since))) {
  console.error(`--since needs an ISO timestamp, got ${since}`);
  process.exit(2);
}
const dbPath = absPath(dbArg);

const store = SqliteStore.openReadOnly(dbPath);
// REACHING PAST `ReadOnlyStore`, deliberately and only here. That interface
// excludes `db` so route code cannot write raw SQL against the store; this
// harness's whole job is to run ONE raw statement — the pre-PR query, which no
// longer exists as a method — against the same connection the new one uses.
// Same connection matters: two connections would compare two page caches as
// well as two queries.
const raw = (store as unknown as { db: Database }).db;

/**
 * The PRE-PR query, verbatim apart from the interpolation it always had.
 * `?1` kind, `?2` kind, `?3` provider, `?4` session id, `?5` since (when given —
 * the pre-PR code appended that clause to the same outer `WHERE`).
 */
const OLD_SQL = `WITH tagged (message_id, request_id, name) AS (
     SELECT message_id, request_id, name FROM message_tags WHERE kind = ?1
     UNION
     SELECT m.message_id, m.request_id, l.skill
     FROM messages m
     JOIN ${AGENT_LINK_LATEST} l
       ON l.agent_id = m.agent_id AND l.skill IS NOT NULL
     WHERE ?2 = 'skill' AND m.provider = ?3
   )
   SELECT t.name AS k, m.model,
          SUM(m.input) AS input, SUM(m.output) AS output,
          SUM(m.cache_read) AS cacheRead, SUM(m.cache_write_5m) AS cacheWrite5m,
          SUM(m.cache_write_1h) AS cacheWrite1h, COUNT(*) AS messages
   FROM messages m
   JOIN tagged t
     ON t.message_id = m.message_id AND t.request_id = m.request_id
   WHERE m.provider = ?3 AND m.session_id = ?4${
     since ? " AND m.timestamp >= ?5" : ""
   }
   GROUP BY t.name, m.model`;

interface GroupRow {
  k: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  messages: number;
}

/**
 * The old query's JS fold, copied from the same commit — sort order and pricing
 * included, since the sorted list is what the drill-down renders.
 */
function foldOld(rows: GroupRow[]): unknown[] {
  const map = new Map<string, Record<string, number>>();
  for (const r of rows) {
    let t = map.get(r.k);
    if (!t) {
      map.set(r.k, (t = {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        totalTokens: 0,
        costUSD: 0,
        messages: 0,
      }));
    }
    t.input! += r.input;
    t.output! += r.output;
    t.cacheRead! += r.cacheRead;
    t.cacheWrite5m! += r.cacheWrite5m;
    t.cacheWrite1h! += r.cacheWrite1h;
    t.totalTokens! +=
      r.input + r.output + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h;
    t.costUSD! += costForTokens(r.model, r);
    t.messages! += r.messages;
  }
  return [...map.entries()]
    .map(([name, t]) => ({ name, ...t }) as { name: string } & Record<string, number>)
    .sort((a, b) => b.costUSD! - a.costUSD! || b.totalTokens! - a.totalTokens!);
}

const sessionIds = (
  raw
    .query(
      // Busiest first, because a session with more rows has more topology for
      // the two shapes to disagree about — and `session_id` breaks the tie, so
      // the slice is the same slice on every run.
      `SELECT session_id AS id FROM messages
       WHERE provider = ?1 AND session_id IS NOT NULL${
         since ? " AND timestamp >= ?3" : ""
       }
       GROUP BY session_id
       ORDER BY COUNT(*) DESC, session_id ASC
       LIMIT ?2`,
    )
    .all(...([provider, wanted, ...(since ? [since] : [])] as never[])) as { id: string }[]
).map((r) => r.id);

console.log(
  `${sessionIds.length} sessions from ${dbPath} (provider=${provider}` +
    `${since ? `, since=${since}` : ""})`,
);

let diffs = 0;
let oldMs = 0;
let newMs = 0;
let compared = 0;
let tagRows = 0;
for (const id of sessionIds) {
  for (const kind of ["skill", "mcp"] as const) {
    let t0 = Bun.nanoseconds();
    const oldFold = foldOld(
      raw
        .query(OLD_SQL)
        .all(
          ...([kind, kind, provider, id, ...(since ? [since] : [])] as never[]),
        ) as GroupRow[],
    );
    oldMs += (Bun.nanoseconds() - t0) / 1e6;
    t0 = Bun.nanoseconds();
    const newFold = store.tagTotals(kind, since, id, provider);
    newMs += (Bun.nanoseconds() - t0) / 1e6;
    compared++;
    tagRows += newFold.length;
    const a = JSON.stringify(oldFold);
    const b = JSON.stringify(newFold);
    if (a !== b) {
      diffs++;
      console.log(`DIFF session=${id} kind=${kind}\n  old=${a}\n  new=${b}`);
    }
  }
}

console.log(
  `compared ${compared} (session, kind) pairs, ${tagRows} tag rows: ${diffs} diffs`,
);
console.log(`old ${oldMs.toFixed(0)} ms total, new ${newMs.toFixed(0)} ms total`);
store.close();
process.exit(diffs === 0 ? 0 : 1);
