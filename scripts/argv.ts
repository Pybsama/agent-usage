// The two argv rules every script in here parses by, in one place.
//
// Both started as byte-identical closures inside `scripts/backup-db.ts`'s and
// `scripts/backfill-search.ts`'s own `parseArgs`. They are shared rather than
// copied because the reason they exist is a REPORTED FAILURE, not a style
// preference (see `flagValue`), and a second copy is a second place for that
// failure to come back.

import { isAbsolute, join } from "node:path";

/**
 * The value after a flag, or a usage error.
 *
 * A missing value is a USAGE ERROR, not a silent default. The naive
 * `argv[++i] ?? fallback` shape swallowed the next token whatever it was, so
 * `--db --out /x` set db to the literal string `"--out"` and then went looking
 * for a database called that — reported as `no database at .../--out`, which
 * reads like a path problem rather than the typo it is. A trailing `--db` with
 * nothing after it silently used the default DB instead of the one asked for,
 * which on a machine with two checkouts is the wrong database entirely.
 */
export function flagValue(flag: string, v: string | undefined): string {
  if (v === undefined || v.startsWith("--")) {
    throw new Error(`${flag} needs a path (got ${v === undefined ? "nothing" : v})`);
  }
  return v;
}

/** A path from argv made absolute against the process cwd. */
export function absPath(p: string): string {
  return isAbsolute(p) ? p : join(process.cwd(), p);
}
