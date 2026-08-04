// One-shot backfill of `message_text` (and, through the schema's triggers, the
// FTS index) from the transcript trees on disk.
//
//   bun run scripts/backfill-search.ts --config claude-usage.json
//   make backfill-search                       # the same thing, with the repo's paths
//
// CONFIG-FIRST, and the examples say so on purpose. `--config` is the only
// invocation that labels each root the way the ingest pipeline labels it; the
// `--root` form below exists for scratch databases and has to be told:
//
//   bun run scripts/backfill-search.ts --db /tmp/scratch.db \
//     --root ~/.claude/projects --host mini
//   bun run scripts/backfill-search.ts --db /tmp/scratch.db \
//     --root data/remote/macpro --host macpro --remote
//
// `--root` REQUIRES `--host`, because a root with no label gets the store's
// default one — this machine's short hostname — and the rows are FIRST-SEEN
// WINS: a bare `--root data/remote/macpro` stamps 241k macpro rows `mini` (as
// measured) and no later run can correct them, because the later run's writes
// are the ones that get ignored. `--remote` goes with it for a rsync'd tree, so
// project roots come from the data-derived heuristic rather than from a `.git`
// check against paths that only exist on the other machine. When `--root` is
// given, a `--config`'s own roots are IGNORED (the config is still read for the
// DB path and the path base).
//
// RUN `make backup` FIRST when pointing this at the live DB. It only ever
// INSERTs into one new table, so it cannot lose usage history — but it is a
// long write against the database the dashboard is serving, and a snapshot from
// before it is the difference between "undo" and "restore from a week ago".
//
// WHY A STANDALONE SCRIPT AND NOT `ingest --backfill`.
//
// Wired normally, the text sink sees nothing historical: `cursors` sits at EOF
// for all ~27k files, so an ordinary ingest reads zero bytes and the corpus
// stays empty forever. The obvious fix — clear the cursors and let the scanner
// re-read — is exactly the shape of the 2026-07-07 host-label incident: it
// would replay 321k rows through EVERY sink (host relabelling included) to
// populate one table. So this walks the trees itself and TOUCHES NO CURSOR,
// which is CHECKED rather than merely intended — see `snapshotCursors`. The
// first-seen-wins insert is what makes that safe to overlap with a live ingest:
// whichever writes an entry first wins and the other's write is a no-op.
//
// WALK ORDER IS LOAD-BEARING: files are visited in ASCENDING MTIME, globally
// across all roots, so `message_text.id` comes out roughly chronological. The
// search UI samples by rowid window, and that only approximates a time window if
// this holds. It is an approximation, not an invariant — a resumed session's
// file carries today's mtime and last month's opening turns — so downstream code
// must treat rowid order as a HINT and read `timestamp` when it needs the truth.
//
// It is also why the script REFUSES to run against a non-empty `message_text`
// without `--force`: rows the live serve job wrote before the backfill got there
// hold the low rowids, and 265k historical rows landing above them is exactly
// the ordering the sampling cannot survive. Deploy code, then run this, then let
// the overlap take care of itself.
//
// Extraction is `messageTextsFromEntry`, the same function the live scanner
// calls — a second definition of "which turns are searchable" living in this
// file is the one thing that would make the backfill and the live corpus
// disagree. What that does NOT promise is that a row is byte-identical
// whichever path wrote it: for a uuid that several files REPLAY, the two walks
// disagree about which file gets there first (this one is mtime-ascending, the
// scanner's is readdir order), and first-seen-wins then keeps a different
// winner. Measured over the full corpus, 2026-08-04: 1.7% of macpro rows come
// out with a different `session_id`, 150 with a different `project`, 1 with
// different text. That is the plan's accepted risk 3 (replay linking), not a
// drift bug — the text of a given uuid is the same text, attributed to a
// different one of the transcripts that carry it.

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  isSubagentTranscript,
  messageTextsFromEntry,
  parseEntry,
  type MessageTextRecord,
} from "../src/parse";
import { collectStartCwds, projectDirName, walkJsonl, type RootConfig } from "../src/scan";
import { gitProjectRoot, remoteProjectRoot, type IsProjectRoot } from "../src/project";
import { loadConfig } from "../src/config";
import { openStore, resolveDb, resolveRoots } from "../src/main";
import { SqliteStore } from "../src/store";
import { Database } from "bun:sqlite";
import { humanBytes } from "./backup-db";
import { absPath, flagValue } from "./argv";

/** Repo root (this file lives in scripts/), so defaults work from any cwd. */
const REPO = dirname(import.meta.dir);
const DEFAULT_DB = join(REPO, "data", "usage.db");

/**
 * Rows buffered before a commit.
 *
 * Batched rather than one transaction for the whole run: the serve job ingests
 * every minute and the DB's `busy_timeout` is 60s, which comfortably covers a
 * batch and would NOT cover a multi-minute exclusive transaction — that would
 * make the dashboard's own ingest tick fail rather than wait. Batched rather
 * than per-statement for the opposite reason: an autocommit per row turns the
 * backfill into ~1M fsyncs.
 */
const BATCH_ROWS = 20_000;

export interface PendingFile {
  file: string;
  mtimeMs: number;
  host: string | undefined;
  isProjectRoot: IsProjectRoot;
  /** Root dir, for the no-cwd project fallback (`projectDirName`'s job). */
  root: string;
}

/**
 * Throw unless every root is a directory on disk.
 *
 * A missing root is an ERROR here, not a skip. `walkJsonl` swallows ENOENT and
 * live ingest depends on that — a remote root whose rsync has not run yet must
 * not fail the minute's tick — but a one-shot backfill inheriting that
 * tolerance is how `--root data/remote/macpro` launched from a non-repo cwd
 * indexed 0 of 26k macpro files and exited 0, green.
 *
 * Called by `collectFiles` (so no caller can forget it) and again by `main`
 * before the store is opened (so a typo'd root does not leave a freshly created
 * database file behind).
 */
export function assertRootsExist(roots: RootConfig[]): void {
  for (const root of roots) {
    let dir = false;
    try {
      dir = statSync(root.dir).isDirectory();
    } catch {
      dir = false;
    }
    if (!dir) throw new Error(`root is not a directory on disk: ${root.dir}`);
  }
}

/**
 * Every searchable file under every root, ASCENDING BY MTIME — see the header.
 *
 * Subagent transcripts are dropped here, at file level, by the same predicate
 * the scanner applies (`isSubagentTranscript`). Remote roots get the data-derived
 * project-root heuristic, resolved by the same cwd pre-pass the scanner runs, so
 * a macpro session lands under the same project either way.
 */
export function collectFiles(roots: RootConfig[]): PendingFile[] {
  assertRootsExist(roots);
  const out: PendingFile[] = [];
  for (const root of roots) {
    const isProjectRoot: IsProjectRoot = root.remote
      ? remoteProjectRoot(collectStartCwds(root.dir))
      : gitProjectRoot;
    for (const file of walkJsonl(root.dir)) {
      if (isSubagentTranscript(file)) continue;
      let mtimeMs: number;
      try {
        mtimeMs = statSync(file).mtimeMs;
      } catch {
        continue; // vanished between walk and stat
      }
      out.push({ file, mtimeMs, host: root.host, isProjectRoot, root: root.dir });
    }
  }
  // Ties broken by path so a re-run visits an unchanged tree in the same order.
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.file < b.file ? -1 : 1));
}

/** Every searchable record one transcript file yields. */
export function recordsFromFile(f: PendingFile): MessageTextRecord[] {
  let text: string;
  try {
    text = readFileSync(f.file, "utf8");
  } catch {
    return [];
  }
  const ctx = {
    sourceFile: f.file,
    isProjectRoot: f.isProjectRoot,
    fallbackProject: projectDirName(f.file, f.root),
    host: f.host,
  };
  const out: MessageTextRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    const entry = parseEntry(line);
    if (!entry) continue;
    out.push(...messageTextsFromEntry(entry, ctx));
  }
  return out;
}

export interface BackfillResult {
  files: number;
  offered: number;
  inserted: number;
  seconds: number;
}

/**
 * Walk `roots` and write every searchable record into `store`.
 *
 * `onProgress` is called per batch so a multi-minute run says something; the
 * function itself is silent, which is what lets the tests call it.
 *
 * `inserted` is counted with SQLite's `changes()` per statement rather than by
 * differencing `COUNT(*)`. Two reasons, and the second is the one that matters:
 * a full count per batch is ~15 scans of a 265k-row table on the real corpus,
 * and — since the serve job keeps ingesting throughout — a difference of counts
 * silently credits this run with rows the LIVE ingest wrote. `changes()` is per
 * statement and excludes rows written by triggers, so the FTS index's own
 * inserts do not inflate it (`Statement.run()`'s `changes` DOES include them:
 * measured 7 for one row, which is why it is not used here).
 */
export function backfill(
  store: SqliteStore,
  roots: RootConfig[],
  onProgress?: (done: number, total: number, inserted: number) => void,
): BackfillResult {
  const started = Date.now();
  const files = collectFiles(roots);
  const changes = store.db.query("SELECT changes() AS n");

  let batch: MessageTextRecord[] = [];
  let offered = 0;
  let inserted = 0;
  const commit = store.db.transaction((rows: MessageTextRecord[]) => {
    for (const r of rows) {
      store.upsertText(r);
      inserted += (changes.get() as { n: number }).n;
    }
  });
  const flush = () => {
    if (!batch.length) return;
    commit(batch);
    batch = [];
  };

  for (const [i, f] of files.entries()) {
    const recs = recordsFromFile(f);
    offered += recs.length;
    batch.push(...recs);
    if (batch.length >= BATCH_ROWS) {
      flush();
      onProgress?.(i + 1, files.length, inserted);
    }
  }
  flush();
  // The last flush is usually a partial batch, so without this the final line
  // reads N-of-M with the run already over.
  onProgress?.(files.length, files.length, inserted);

  return { files: files.length, offered, inserted, seconds: (Date.now() - started) / 1000 };
}

function countText(store: SqliteStore): number {
  return (store.db.query("SELECT COUNT(*) AS n FROM message_text").get() as { n: number }).n;
}

/**
 * The `cursors` table as it stood at a moment: which columns it had, and each
 * row serialized over exactly those.
 *
 * Column-agnostic on purpose, and not for tidiness. The columns are not a
 * constant — the tag-attribution migration ADDs `open_skills` — and the DB most
 * in need of this check is precisely the version-behind one that lacks it: a
 * hardcoded column list turned the guard into `no such column: open_skills` on
 * the real 2026-07-07 backup, which is a guard that fails to run on its own
 * worked example.
 */
export interface CursorSnapshot {
  columns: string[];
  /** cursors.file -> its columns serialized in `columns` order. */
  rows: Map<string, string>;
}

/**
 * The `cursors` table as it stands BEFORE this script opens the DB for writing,
 * read through a separate connection that migrates nothing.
 *
 * THE ORDER MATTERS MORE THAN THE CHECK. `new SqliteStore(...)` runs `migrate()`
 * in its constructor, and two of those migrations `DELETE FROM cursors` on a
 * version-behind database — verified against the real 2026-07-07 backup, where
 * one plain open drops all 22,155 rows. A baseline taken after the store was
 * opened reads 0 before and 0 after, prints "untouched, as required", and has
 * just described the incident as a clean run.
 *
 * ...and the ROWS, not a count. A count-only comparison FAILED a correct run:
 * the serve job ingested a new file mid-backfill, `cursors` grew by one row, and
 * the script exited 1 on a database it had not touched. Rows ADDED by the
 * concurrent live ingest are fine and are only reported; what must not happen is
 * a snapshotted row disappearing or changing.
 *
 * Read-only first, then read-write on failure. A `readonly: true` connection
 * cannot create the `-shm` file that a WAL-headered database wants, so it fails
 * outright on any copy taken without its sidecars (`cp usage.db /tmp/x.db`) —
 * the same trap documented at length in scripts/backup-db.ts. Read-only is the
 * belt here, not the guarantee: this connection issues two SELECTs.
 */
export function snapshotCursors(dbPath: string): CursorSnapshot {
  const empty: CursorSnapshot = { columns: [], rows: new Map() };
  if (!existsSync(dbPath)) return empty; // a DB this run is about to create
  let db: Database;
  try {
    db = new Database(dbPath, { readonly: true });
  } catch {
    db = new Database(dbPath);
  }
  try {
    const columns = (db.query("PRAGMA table_info(cursors)").all() as { name: string }[]).map(
      (c) => c.name,
    );
    // No table at all: a fresh or pre-schema DB the store is about to create.
    if (!columns.length) return empty;
    return { columns, rows: readCursors(db, columns) };
  } finally {
    db.close();
  }
}

/** `file` -> the row's `columns` serialized, for whole-row comparison. */
function readCursors(db: Database, columns: string[]): Map<string, string> {
  const rows = new Map<string, string>();
  const select = columns.map((c) => `"${c}"`).join(", ");
  for (const r of db.query(`SELECT ${select} FROM cursors`).all() as Record<string, unknown>[]) {
    rows.set(String(r.file), JSON.stringify(columns.map((c) => r[c] ?? null)));
  }
  return rows;
}

export interface CursorVerdict {
  /** Snapshotted rows that are gone — the 2026-07-07 shape. */
  missing: string[];
  /** Snapshotted rows whose columns moved. */
  changed: string[];
  /** Rows that appeared during the run. Expected: the live ingest kept going. */
  added: number;
}

/**
 * Compare `before` against the cursors table as it stands now, over the columns
 * the snapshot was taken with — a migration that ADDs a column is not a change
 * to the data that was there, and this script's whole claim is about the data.
 */
export function verifyCursors(before: CursorSnapshot, db: Database): CursorVerdict {
  if (!before.columns.length) return { missing: [], changed: [], added: 0 };
  const now = readCursors(db, before.columns);
  const missing: string[] = [];
  const changed: string[] = [];
  for (const [file, was] of before.rows) {
    const is = now.get(file);
    if (is === undefined) missing.push(file);
    else if (is !== was) changed.push(file);
  }
  return { missing, changed, added: now.size - (before.rows.size - missing.length) };
}

interface Args {
  db: string;
  dbExplicit: boolean;
  config: string | null;
  roots: string[];
  /** Host label for `--root` trees. Required with `--root`, rejected without. */
  host: string | null;
  /** `--remote`: a rsync'd copy of another machine's tree. `--root` only. */
  remote: boolean;
  /** `--force`: run even though `message_text` already has rows. */
  force: boolean;
}

/**
 * Parse `--db` / `--config` / `--root` (repeatable) / `--host` / `--remote` /
 * `--force`. A missing flag value is a usage error — see scripts/argv.ts.
 *
 * The `--root`/`--host` pairing is enforced HERE rather than in `main` so it is
 * a testable rule and not a startup message: it is the difference between a
 * correct corpus and 241k permanently mislabelled rows.
 */
export function parseArgs(argv: string[]): Args {
  let db = DEFAULT_DB;
  let dbExplicit = false;
  let config: string | null = null;
  let host: string | null = null;
  let remote = false;
  let force = false;
  const roots: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--db") {
      db = flagValue("--db", argv[++i]);
      dbExplicit = true;
    } else if (argv[i] === "--config") config = flagValue("--config", argv[++i]);
    else if (argv[i] === "--root") roots.push(flagValue("--root", argv[++i]));
    else if (argv[i] === "--host") host = flagValue("--host", argv[++i]);
    else if (argv[i] === "--remote") remote = true;
    else if (argv[i] === "--force") force = true;
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  if (roots.length && !host) {
    throw new Error(
      "--root needs --host <label>: an unlabelled root is stamped with this " +
        "machine's hostname, and first-seen-wins makes that permanent",
    );
  }
  if (!roots.length && (host || remote)) {
    throw new Error("--host/--remote only apply to --root (config roots carry their own)");
  }
  return {
    db: absPath(db),
    dbExplicit,
    config: config ? absPath(config) : null,
    roots: roots.map(absPath),
    host,
    remote,
    force,
  };
}

function run(): void {
  const args = parseArgs(process.argv.slice(2));
  const cfg = args.config ? loadConfig(args.config) : null;
  if (args.config && !cfg) throw new Error(`config not found: ${args.config}`);
  const dbPath = resolveDb(args.db, cfg, args.dbExplicit);

  // BEFORE the store is constructed — see `snapshotCursors`.
  const cursorsBefore = snapshotCursors(dbPath);

  // `resolveRoots` is the CLI's own three-case resolution (positional roots,
  // else config roots, else the local default); the label is pinned on here,
  // where `--root` has already been made to carry one.
  const roots: RootConfig[] = resolveRoots(cfg, args.roots).map((r) =>
    typeof r === "string"
      ? { dir: r, ...(args.host ? { host: args.host } : {}), ...(args.remote ? { remote: true } : {}) }
      : r,
  );
  // Before the store, so a typo'd root does not leave a new DB file behind.
  assertRootsExist(roots);

  const store = openStore(dbPath, cfg);
  try {
    const already = countText(store);
    if (already && !args.force) {
      throw new Error(
        `message_text already has ${already} rows. This script writes ids in ` +
          `mtime order so they come out roughly chronological, and rows already ` +
          `written by the live ingest hold the LOW ids — backfilling above them ` +
          `breaks the rowid-window sampling the search UI depends on. Run it ` +
          `right after deploying the code, or pass --force if you know this DB ` +
          `does not need that ordering.`,
      );
    }

    console.log(`Backfilling ${dbPath} from:`);
    for (const r of roots) {
      console.log(`  ${r.dir} [${r.host ?? "local"}]${r.remote ? " (remote tree)" : ""}`);
    }

    const result = backfill(store, roots, (done, total, inserted) => {
      const pct = ((done / total) * 100).toFixed(0);
      console.log(`  ${done}/${total} files (${pct}%), ${inserted} rows`);
    });

    const verdict = verifyCursors(cursorsBefore, store.db);
    const bytes =
      (store.db.query("PRAGMA page_count").get() as { page_count: number }).page_count *
      (store.db.query("PRAGMA page_size").get() as { page_size: number }).page_size;

    console.log(
      `Backfilled ${result.inserted} rows (${result.offered} offered, ` +
        `${result.offered - result.inserted} already present) from ${result.files} files ` +
        `in ${result.seconds.toFixed(1)}s`,
    );
    console.log(`Database now ${humanBytes(bytes)}`);
    if (verdict.missing.length || verdict.changed.length) {
      throw new Error(
        `CURSORS WERE MODIFIED — ${verdict.missing.length} of ` +
          `${cursorsBefore.rows.size} snapshotted rows are gone and ` +
          `${verdict.changed.length} changed. This script must never touch them; ` +
          `the next ingest will now RE-READ those transcripts through every ` +
          `sink. First few: ${[...verdict.missing, ...verdict.changed].slice(0, 3).join(", ")}`,
      );
    }
    console.log(
      `Cursors: all ${cursorsBefore.rows.size} snapshotted rows unchanged, as required` +
        (verdict.added ? ` (+${verdict.added} added by the live ingest meanwhile)` : ""),
    );
  } finally {
    store.close();
  }
}

function main(): void {
  try {
    run();
  } catch (e) {
    // One directed line, no stack: every failure here is operational (wrong
    // path, missing --host, a DB that already has rows) and a stack trace hides
    // which. Same convention as scripts/backup-db.ts.
    console.error(`backfill failed: ${(e as Error).message}`);
    process.exit(1);
  }
}

if (import.meta.main) main();
