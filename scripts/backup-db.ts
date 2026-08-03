// Take a consistent, dated snapshot of the usage DB.
//
//   bun run scripts/backup-db.ts [--db data/usage.db] [--out data/backups]
//   make backup                        # the same thing, with the repo's paths
//
// WHY `VACUUM INTO` AND NOT `cp`. The database runs in WAL mode with a live
// writer (the `serve` job ingests every minute), so copying `usage.db` alone
// captures a file whose newest committed transactions are still in
// `usage.db-wal` — a "backup" that silently loses the last few minutes, or is
// outright torn if the copy races a checkpoint. `VACUUM INTO` is executed BY
// SQLite against a read transaction: the destination is a complete, already
// compacted database as of one consistent instant, with no lock held on the
// original beyond that read.
//
// This is the thing to run BY HAND before any migration that touches ingest
// cursors — the 2026-07-07 host-label incident is why the campaign's later
// migration PR is allowed to assume a backup exists.
//
// It REFUSES to overwrite. A backup that clobbers the previous one is one bad
// command away from being no backup at all, and the minute-resolution filename
// means "run it twice in a row" is a plausible accident rather than an exotic
// one. That guard is MINUTE-resolution only: two runs either side of a minute
// boundary get different filenames and both succeed, so it stops the double-tap
// accident, not a determined operator.
//
// THERE IS NO RETENTION. Nothing here prunes `data/backups/`, and each snapshot
// is a full copy of the DB (~165 MB on this deployment as of 2026-08), so N runs
// cost N × that. Deleting old ones is a manual chore on purpose: an automatic
// pruner is a thing that can delete the backup you were about to need.

import { existsSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { Database } from "bun:sqlite";

/** Repo root (this file lives in scripts/), so defaults work from any cwd. */
const REPO = dirname(import.meta.dir);
const DEFAULT_DB = join(REPO, "data", "usage.db");
const DEFAULT_OUT = join(REPO, "data", "backups");

export interface BackupResult {
  path: string;
  bytes: number;
}

/**
 * `usage-YYYY-MM-DD-HHMM.db`, in LOCAL time — the operator reading the
 * directory listing is in local time, and this file is read by a human deciding
 * "which one is from before I ran the migration".
 */
export function backupName(at: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `usage-${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}` +
    `-${p(at.getHours())}${p(at.getMinutes())}.db`
  );
}

/**
 * `VACUUM INTO` `db` at `dest`. Throws rather than overwriting an existing
 * file, and throws if the source is missing (SQLite would otherwise happily
 * create an empty database and back THAT up, which is the worst possible
 * outcome: a green run and a useless file).
 *
 * NOT `{ readonly: true }`, which is the obvious thing to write here and is
 * wrong. A read-only connection cannot create the `-shm` file that a DB with a
 * WAL header requires, so opening one fails outright — `unable to open database
 * file` — on any copy of the live DB whose sidecars were not copied with it,
 * which is every `cp usage.db /tmp/x.db && make backup DB=/tmp/x.db`. The
 * read-only flag was never what kept the source safe anyway: `VACUUM INTO`
 * reads the source and writes only the destination. (A read-write connection
 * may checkpoint the WAL back into the main file when it is the last one to
 * close — routine SQLite maintenance that changes no logical content, and on
 * the deployed host `serve` holds a connection open so it never happens.)
 */
export function backupDb(db: string, dest: string): BackupResult {
  if (!existsSync(db)) throw new Error(`no database at ${db}`);
  if (existsSync(dest)) throw new Error(`refusing to overwrite ${dest}`);
  mkdirSync(dirname(dest), { recursive: true });
  const src = new Database(db);
  try {
    // The source has a live writer (the serve job ingests every minute). Without
    // this, a VACUUM that starts while that tick holds the write lock dies
    // instantly with `database is locked` — observed on one of nine runs against
    // the live DB. Five seconds is far longer than a tick.
    src.run("PRAGMA busy_timeout = 5000");
    // Bound as a parameter, not interpolated: the destination is a path from
    // argv, and SQL string-quoting a path with an apostrophe in it is exactly
    // the kind of thing that works until someone's directory is named O'Brien.
    src.run("VACUUM INTO ?", [dest]);
  } catch (e) {
    // A FAILED VACUUM LEAVES THE DESTINATION BEHIND, and what it leaves is the
    // most dangerous possible artifact: a zero-length or truncated file that
    // `PRAGMA integrity_check` reports as "ok" while containing no tables at
    // all. Worse, the overwrite refusal above then treats that corpse as a
    // backup and blocks the retry. Reproduced by pointing --out at a full
    // volume. So: unlink it (and the journal SQLite may have left next to it)
    // before the error propagates, and let the operator retry into the same
    // name.
    for (const p of [dest, `${dest}-journal`]) {
      try {
        unlinkSync(p);
      } catch {
        // Never created — the common case for the journal.
      }
    }
    throw e;
  } finally {
    src.close();
  }
  return { path: dest, bytes: statSync(dest).size };
}

/** Human-sized bytes — the printed line is for a person, not a parser. */
export function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}

/**
 * Parse `--db` / `--out`.
 *
 * A missing value is a USAGE ERROR, not a silent default. The naive
 * `argv[++i] ?? db` swallowed the next token whatever it was, so
 * `--db --out /x` set db to the literal string `"--out"` and then went looking
 * for a database called that — reported as `no database at .../--out`, which
 * reads like a path problem rather than the typo it is. A trailing `--db` with
 * nothing after it silently backed up the default DB instead of the one asked
 * for, which on a machine with two checkouts is a backup of the wrong thing.
 */
export function parseArgs(argv: string[]): { db: string; out: string } {
  let db = DEFAULT_DB;
  let out = DEFAULT_OUT;
  const value = (flag: string, v: string | undefined): string => {
    if (v === undefined || v.startsWith("--")) {
      throw new Error(`${flag} needs a path (got ${v === undefined ? "nothing" : v})`);
    }
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--db") db = value("--db", argv[++i]);
    else if (argv[i] === "--out") out = value("--out", argv[++i]);
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  const abs = (p: string) => (isAbsolute(p) ? p : join(process.cwd(), p));
  return { db: abs(db), out: abs(out) };
}

function main(): void {
  let result: BackupResult;
  try {
    const { db, out } = parseArgs(process.argv.slice(2));
    const dest = join(out, backupName(new Date()));
    result = backupDb(db, dest);
  } catch (e) {
    // One directed line, no stack: every failure here is operational (wrong
    // path, ran it twice, disk full) and a stack trace hides which.
    console.error(`backup failed: ${(e as Error).message}`);
    process.exit(1);
  }
  console.log(`Backup: ${result.path} (${humanBytes(result.bytes)})`);
}

if (import.meta.main) main();
