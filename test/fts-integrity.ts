// The one FTS assertion both `message_text` suites make, in one place.
//
// Shared rather than copied because the copies were the same five-line comment
// twice, and the comment is the whole point: the obvious spelling of this check
// passes on a broken index.

import type { SqliteStore } from "../src/store";

/**
 * The CONTENT-COMPARING integrity check on `message_text_fts`.
 *
 * The bare `'integrity-check'` form is a TAUTOLOGY on an external-content
 * table — it verifies the index against itself and passes happily with the
 * content table arbitrarily out of sync. The `1` argument is what makes SQLite
 * re-tokenize every row of `message_text` and compare, which is the only form
 * that can fail the way we care about. Throws on mismatch, so a bare call is
 * the assertion.
 */
export function ftsIntegrityCheck(store: SqliteStore): void {
  store.db.exec(
    "INSERT INTO message_text_fts(message_text_fts, rank) VALUES('integrity-check', 1)",
  );
}
