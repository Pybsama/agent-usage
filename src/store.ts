// SQLite storage for per-message usage rows (PLAN.md B2), via `bun:sqlite`
// (built in, zero runtime deps).
//
// One row per de-duplicated message keyed on `(message_id, request_id)`.
// `request_id` is stored as "" (never NULL) when absent so the composite
// primary key actually dedups — SQLite treats NULLs as distinct in a UNIQUE
// index, which would defeat the key. This mirrors the parser's dedupKey
// (`${messageId} ${requestId ?? ""}`).
//
// The store doubles as the scanner's cursor + row backend (see scan.ts), so
// incremental ingest survives process restarts: cursors live in the DB, not
// just in memory.
//
// Aggregates are derived on read (SQL views + query helpers that fold per-model
// token sums through the pricing table), never stored — so a rescan-from-0 is
// idempotent and aged-out files (whose rows are simply no longer re-inserted)
// are never lost.

import { Database } from "bun:sqlite";
import { hostname } from "node:os";
import type { UsageRow } from "./parse";
import type { CursorStore, FileCursor, RowStore } from "./scan";
import {
  emptyTotals,
  localDate,
  type DayTotals,
  type ProjectTotals,
  type Totals,
} from "./aggregate";
import { costForTokens, priceForModel } from "./pricing";

/** This machine's short hostname (domain stripped) — the default `host`. */
export function shortHostname(): string {
  return hostname().split(".")[0] || "unknown";
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  message_id     TEXT    NOT NULL,
  request_id     TEXT    NOT NULL DEFAULT '',
  timestamp      TEXT    NOT NULL,
  local_date     TEXT    NOT NULL,
  model          TEXT    NOT NULL,
  host           TEXT    NOT NULL,
  project        TEXT    NOT NULL,
  session_id     TEXT,
  source_file    TEXT    NOT NULL,
  input          INTEGER NOT NULL,
  output         INTEGER NOT NULL,
  cache_read     INTEGER NOT NULL,
  cache_write_5m INTEGER NOT NULL,
  cache_write_1h INTEGER NOT NULL,
  PRIMARY KEY (message_id, request_id)
);

CREATE TABLE IF NOT EXISTS cursors (
  file     TEXT PRIMARY KEY,
  offset   INTEGER NOT NULL,
  size     INTEGER NOT NULL,
  mtime_ms REAL    NOT NULL
);

-- Token-only day/project/model rollups. Cost is not expressible in plain SQL
-- (per-model rates + cache multipliers), so the query helpers below fold these
-- groupings through the pricing table; these views exist for ad-hoc SQL use.
CREATE VIEW IF NOT EXISTS day_totals AS
  SELECT local_date AS date,
         SUM(input) AS input, SUM(output) AS output,
         SUM(cache_read) AS cache_read,
         SUM(cache_write_5m) AS cache_write_5m,
         SUM(cache_write_1h) AS cache_write_1h,
         SUM(input + output + cache_read + cache_write_5m + cache_write_1h)
           AS total_tokens,
         COUNT(*) AS messages
  FROM messages GROUP BY local_date;

CREATE VIEW IF NOT EXISTS project_totals AS
  SELECT project,
         SUM(input) AS input, SUM(output) AS output,
         SUM(cache_read) AS cache_read,
         SUM(cache_write_5m) AS cache_write_5m,
         SUM(cache_write_1h) AS cache_write_1h,
         SUM(input + output + cache_read + cache_write_5m + cache_write_1h)
           AS total_tokens,
         COUNT(*) AS messages
  FROM messages GROUP BY project;
`;

/** A per-(bucket, model) token-sum row as returned by the grouped queries. */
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

export interface SqliteStoreOptions {
  /** Overrides the `host` column default (this machine's short hostname). */
  host?: string;
}

export class SqliteStore implements RowStore, CursorStore {
  readonly db: Database;
  readonly host: string;

  private readonly upsertStmt;
  private readonly getCursorStmt;
  private readonly setCursorStmt;
  private readonly countStmt;

  constructor(path: string, opts: SqliteStoreOptions = {}) {
    this.host = opts.host ?? shortHostname();
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);

    // Upsert with latest-occurrence-by-timestamp-wins dedup: on a key conflict
    // only overwrite when the incoming row is at least as new. Never lets an
    // older streaming write clobber the final complete usage; idempotent when
    // the same row is re-ingested (equal timestamp -> harmless self-update).
    this.upsertStmt = this.db.query(
      `INSERT INTO messages
         (message_id, request_id, timestamp, local_date, model, host,
          project, session_id, source_file,
          input, output, cache_read, cache_write_5m, cache_write_1h)
       VALUES
         ($message_id, $request_id, $timestamp, $local_date, $model, $host,
          $project, $session_id, $source_file,
          $input, $output, $cache_read, $cache_write_5m, $cache_write_1h)
       ON CONFLICT(message_id, request_id) DO UPDATE SET
         timestamp = excluded.timestamp,
         local_date = excluded.local_date,
         model = excluded.model,
         host = excluded.host,
         project = excluded.project,
         session_id = excluded.session_id,
         source_file = excluded.source_file,
         input = excluded.input,
         output = excluded.output,
         cache_read = excluded.cache_read,
         cache_write_5m = excluded.cache_write_5m,
         cache_write_1h = excluded.cache_write_1h
       WHERE excluded.timestamp >= messages.timestamp`,
    );
    this.getCursorStmt = this.db.query(
      "SELECT offset, size, mtime_ms FROM cursors WHERE file = ?",
    );
    this.setCursorStmt = this.db.query(
      `INSERT INTO cursors (file, offset, size, mtime_ms)
       VALUES ($file, $offset, $size, $mtime_ms)
       ON CONFLICT(file) DO UPDATE SET
         offset = excluded.offset, size = excluded.size,
         mtime_ms = excluded.mtime_ms`,
    );
    this.countStmt = this.db.query("SELECT COUNT(*) AS n FROM messages");
  }

  // --- RowStore --------------------------------------------------------------

  upsert(row: UsageRow): void {
    this.upsertStmt.run({
      $message_id: row.messageId,
      $request_id: row.requestId ?? "",
      $timestamp: row.timestamp,
      $local_date: localDate(row.timestamp),
      $model: row.model,
      $host: this.host,
      $project: row.project,
      $session_id: row.sessionId,
      $source_file: row.sourceFile,
      $input: row.input,
      $output: row.output,
      $cache_read: row.cacheRead,
      $cache_write_5m: row.cacheWrite5m,
      $cache_write_1h: row.cacheWrite1h,
    });
  }

  count(): number {
    return (this.countStmt.get() as { n: number }).n;
  }

  // --- CursorStore -----------------------------------------------------------

  get(file: string): FileCursor | undefined {
    const r = this.getCursorStmt.get(file) as
      | { offset: number; size: number; mtime_ms: number }
      | null;
    return r ? { offset: r.offset, size: r.size, mtimeMs: r.mtime_ms } : undefined;
  }

  set(file: string, cursor: FileCursor): void {
    this.setCursorStmt.run({
      $file: file,
      $offset: cursor.offset,
      $size: cursor.size,
      $mtime_ms: cursor.mtimeMs,
    });
  }

  // --- Aggregate query helpers ----------------------------------------------

  /** Fold per-(bucket, model) token sums through the pricing table. */
  private groupedTotals(groupCol: "local_date" | "project"): Map<string, Totals> {
    const rows = this.db
      .query(
        `SELECT ${groupCol} AS k, model,
                SUM(input) AS input, SUM(output) AS output,
                SUM(cache_read) AS cacheRead,
                SUM(cache_write_5m) AS cacheWrite5m,
                SUM(cache_write_1h) AS cacheWrite1h,
                COUNT(*) AS messages
         FROM messages GROUP BY ${groupCol}, model`,
      )
      .all() as GroupRow[];
    const map = new Map<string, Totals>();
    for (const r of rows) {
      let t = map.get(r.k);
      if (!t) map.set(r.k, (t = emptyTotals()));
      t.input += r.input;
      t.output += r.output;
      t.cacheRead += r.cacheRead;
      t.cacheWrite5m += r.cacheWrite5m;
      t.cacheWrite1h += r.cacheWrite1h;
      t.totalTokens +=
        r.input + r.output + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h;
      t.costUSD += costForTokens(r.model, r);
      t.messages += r.messages;
    }
    return map;
  }

  grandTotals(): Totals {
    const total = emptyTotals();
    for (const t of this.groupedTotals("local_date").values()) {
      total.input += t.input;
      total.output += t.output;
      total.cacheRead += t.cacheRead;
      total.cacheWrite5m += t.cacheWrite5m;
      total.cacheWrite1h += t.cacheWrite1h;
      total.totalTokens += t.totalTokens;
      total.costUSD += t.costUSD;
      total.messages += t.messages;
    }
    return total;
  }

  dayTotals(): DayTotals[] {
    return [...this.groupedTotals("local_date").entries()]
      .map(([date, t]) => ({ date, ...t }))
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  projectTotals(): ProjectTotals[] {
    return [...this.groupedTotals("project").entries()]
      .map(([project, t]) => ({ project, ...t }))
      .sort((a, b) => b.costUSD - a.costUSD || b.totalTokens - a.totalTokens);
  }

  /** Tokens attributed to models with no known price, keyed by raw model id. */
  unknownModelTokens(): Map<string, number> {
    const rows = this.db
      .query(
        `SELECT model,
                SUM(input + output + cache_read + cache_write_5m + cache_write_1h)
                  AS tokens
         FROM messages GROUP BY model`,
      )
      .all() as { model: string; tokens: number }[];
    const map = new Map<string, number>();
    for (const r of rows) {
      if (priceForModel(r.model)) continue;
      map.set(r.model, r.tokens);
    }
    return map;
  }

  close(): void {
    this.db.close();
  }
}
