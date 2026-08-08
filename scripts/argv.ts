// The argv rules every script in here parses by, in one place.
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

/**
 * An OPTIONAL flag's value — `--flag value` or `--flag=value` — or null.
 *
 * The second half is why this is shared and not re-typed per script. The naive
 * `argv.indexOf(name)` lookup handles `--base URL` and SILENTLY IGNORES
 * `--base=URL`, falling back to the default: `seed-live-fixture.ts` posted a
 * fixture at the default port while the operator was reading the URL they had
 * typed. That is the same class of failure `flagValue` above exists for, so it
 * lives in the same place rather than being written out a third time (this
 * function is what `seed-live-fixture.ts` and `measure-live-row.ts` both had
 * their own copy of).
 *
 * A missing value is null rather than a throw, unlike `flagValue`: every caller
 * of this one has a documented default and a trailing `--json` with nothing
 * after it means "you did not ask for a file", not "the wrong file".
 */
export function optionalArg(name: string, argv: string[] = process.argv): string | null {
  const i = argv.indexOf(name);
  if (i >= 0) return argv[i + 1] ?? null;
  const eq = argv.find((a) => a.startsWith(name + "="));
  return eq ? eq.slice(name.length + 1) : null;
}
