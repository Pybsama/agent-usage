// Wiring: opencode's SQLite database -> this dashboard's `messages` table.
//
// THE SPLIT WITH `opencode-ingest.ts` IS DELIBERATE. That module reads; this one
// writes. The reader imports nothing from the store, which is what lets it be
// exercised against a real 336 MB opencode database in a test without a
// dashboard DB anywhere near it. Everything that needs a `SqliteStore` — the
// cursor, the row upsert, the titles, the failure policy — lives here.
//
// OPENCODE IS LOCAL-ONLY BY RULING: the database exists on the machine that ran
// opencode, nothing rsyncs it, and the dashboard host never sees a row with
// `provider <> 'claude'`. That is why the host label names THIS machine rather
// than being derived from a remote root (`opencodeHostLabel` in `main.ts` picks
// it, and it is NOT simply the config's `localHost` — see there), and why a
// configured-but-unreadable database is a warning rather than a fault: it must
// not be able to take the Claude ingest down with it.

import { existsSync } from "node:fs";
import { capSessionTitle, SESSION_TITLE_MAX } from "./parse";
import {
  OPENCODE_PROVIDER,
  readOpencodeUsage,
  type OpencodeReadOptions,
} from "./opencode-ingest";
import type { SqliteStore } from "./store";

/** What one opencode pass did. */
export interface OpencodeIngestResult {
  /**
   * NEW rows in `messages` — an after-minus-before difference over
   * `provider = 'opencode'`, the same shape the Claude counters use. Re-offered
   * rows dedup, so a caught-up pass reports 0 however many rows it read.
   */
  added: number;
  /** Rows the reader emitted this pass (>= `added`; see the overlap window). */
  read: number;
  /**
   * Root-session titles this pass MOVED. Zero on a pass where opencode has not
   * retitled anything, however many titles were read: both writes carry a
   * `WHERE title IS NOT` guard, so an unchanged title costs no row.
   */
  titles: number;
  /**
   * The cursor stored for the next pass, or null when the pass did not run (no
   * database configured, or it could not be read).
   */
  watermark: number | null;
  /**
   * Why the pass did not run, or null when it did. A STRING RATHER THAN A
   * THROW — see `ingestOpencode`.
   */
  skipped: string | null;
}

/** A pass that did nothing, and why. */
function skip(reason: string): OpencodeIngestResult {
  return { added: 0, read: 0, titles: 0, watermark: null, skipped: reason };
}

/**
 * opencode's model writes a session title and REWRITES it as the conversation
 * develops, so the text can be anything — including several lines of it.
 *
 * Collapsed here, then capped through `capSessionTitle` — the SAME function the
 * Claude side caps a first prompt with (`firstUserTextFromEntry`), not a copy of
 * its two lines. One column, one session list, one cap; the collapse is what
 * legitimately differs, because only this side starts from arbitrary model
 * prose.
 */
export function opencodeSessionTitle(raw: string, max = SESSION_TITLE_MAX): string {
  return capSessionTitle(raw.replace(/\s+/g, " ").trim(), max);
}

export interface OpencodeIngestOptions {
  /**
   * Host label for the emitted rows: the label that names THE MACHINE THIS
   * PROCESS RUNS ON, which `main.ts`'s `opencodeHostLabel` resolves. Not the
   * config's `localHost` — on a producer host that is the label of a DIFFERENT
   * machine (the one that serves the dashboard).
   */
  host: string;
  /** Injected for testability; see `OpencodeReadOptions.isProjectRoot`. */
  isProjectRoot?: OpencodeReadOptions["isProjectRoot"];
  /** Where a soft failure is reported. Defaults to `console.warn`. */
  warn?: (line: string) => void;
}

/**
 * Read `dbPath` from the stored watermark and upsert what it returns.
 *
 * NEVER THROWS FOR A SOURCE-SIDE PROBLEM, and that is this function's one real
 * policy decision — the reader deliberately left it open (see `openOpencodeDb`,
 * which says the cadence's owner decides what to do about a failed open). Two
 * source states are ordinary rather than exceptional:
 *
 *   - the file is absent (a config carried between machines; opencode not
 *     installed here);
 *   - the file is present but cannot be opened READ-ONLY, which is the state a
 *     cleanly-closed WAL database is in: SQLite needs to create the `-shm` to
 *     recover the header, and a read-only handle may not. Measured in PR 2's
 *     tests, and it is not a corruption — the next open while opencode is
 *     running succeeds.
 *
 * Either one taking down the whole `ingest` verb would mean the Claude ingest
 * fails because a secondary, local, best-effort source is closed. So both are
 * reported on the caller's warn channel and the pass returns `skipped`; the
 * watermark is left where it was, so the next pass retries the same window.
 *
 * NO `immutable=1` FALLBACK. It would open a cleanly-closed database — and would
 * also silently return torn reads from one that opencode is actively writing,
 * because it asserts to SQLite that the file cannot change. Trading a skipped
 * pass for occasionally-wrong dollars is the wrong side of that trade.
 *
 * A BUG IN THIS PROCESS STILL THROWS: the upserts below are not inside the
 * catch. A host label the store refuses, or a key it will not store, is a fault
 * in the dashboard's own configuration and must be loud.
 */
export function ingestOpencode(
  store: SqliteStore,
  dbPath: string,
  opts: OpencodeIngestOptions,
): OpencodeIngestResult {
  const warn = opts.warn ?? ((line: string) => console.warn(line));
  if (!existsSync(dbPath)) {
    return skip(`no opencode database at ${dbPath}`);
  }

  const since = store.opencodeWatermark(dbPath);
  let result;
  try {
    result = readOpencodeUsage(dbPath, {
      host: opts.host,
      ...(since === null ? {} : { sinceTimeUpdated: since }),
      ...(opts.isProjectRoot ? { isProjectRoot: opts.isProjectRoot } : {}),
    });
  } catch (err) {
    // NEVER EMPTY. `skipped` is a `string | null` whose null means "the pass
    // ran", and an `Error("")` (or a thrown `""`) would make a failed pass
    // indistinguishable from a good one for any reader that tests it for
    // truthiness rather than for null. Coercing at the one throw site is
    // cheaper than trusting every reader to compare against null — and both
    // readers do compare against null now (`opencodeLine`, `makeIngestLogger`).
    const reason = (err instanceof Error ? err.message : String(err)) || "unknown error";
    warn(`[opencode] skipping this pass: ${reason}`);
    return skip(reason);
  }

  const before = store.countByProvider(OPENCODE_PROVIDER);
  for (const row of result.rows) store.upsert(row);
  const added = store.countByProvider(OPENCODE_PROVIDER) - before;

  // Titles AFTER the rows: `created_at` is only ever inserted (never updated),
  // and the honest value for it is the earliest message this store has seen for
  // the session — which is a fact about the rows, so they have to exist first.
  // Sessions whose rows all predate this pass keep whatever `created_at` they
  // were first inserted with, which is the same first-seen rule the Claude side
  // has.
  const earliest = new Map<string, string>();
  for (const row of result.rows) {
    if (!row.sessionId) continue;
    const prev = earliest.get(row.sessionId);
    if (prev === undefined || row.timestamp < prev) earliest.set(row.sessionId, row.timestamp);
  }
  // TWO WRITES, split on whether this pass has a `created_at` to offer — and the
  // second one is what makes "latest wins" true rather than "latest wins inside
  // the overlap window". The reader hands over EVERY root session's title on
  // every pass (a title edit does not bump `message.time_updated`, so the row
  // watermark cannot see one), and on a caught-up pass almost none of those
  // sessions emitted a row. Such a session already has its `session_meta` row,
  // so an UPDATE is the whole write; a session this dashboard holds no message
  // for updates zero rows, which is the correct no-op — inventing a `created_at`
  // for it would put an undated session on the list.
  let titles = 0;
  for (const t of result.titles) {
    const title = opencodeSessionTitle(t.title);
    // An all-whitespace title would render as a blank session row and is worse
    // than the id the list falls back to.
    if (!title) continue;
    const createdAt = earliest.get(t.sessionId);
    titles += createdAt
      ? store.upsertOpencodeSessionMeta({ sessionId: t.sessionId, title, createdAt })
      : store.updateOpencodeSessionTitle(t.sessionId, title);
  }

  // LAST, and only on a pass that got this far — see `setOpencodeWatermark`.
  store.setOpencodeWatermark(dbPath, result.watermark);
  return {
    added,
    read: result.rows.length,
    titles,
    watermark: result.watermark,
    skipped: null,
  };
}
