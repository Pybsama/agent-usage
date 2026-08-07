// One-shot backfill of the two shipping-pipeline tables — `pipeline_event` and
// `review_run` — from the transcript trees on disk.
//
//   make backfill-pipeline ARGS=--force     # the deployed invocation, see below
//   bun run scripts/backfill-pipeline.ts --config claude-usage.json --force
//
// CONFIG-FIRST, and the example above is the whole invocation on purpose. There
// is one production form and it is `--config`: it is the only one that walks
// EVERY root (the local tree and the rsync'd `data/remote/macpro`) and labels
// each the way the ingest pipeline labels it. `--root` walks the one tree it is
// given — on this machine the local root alone is 807 of the 2,915 events, 28%
// of the corpus — and it is here for scratch databases and fixtures, not
// for a production run. It REQUIRES `--host` (plus `--remote` for a rsync'd
// tree); argument parsing, the prologue, the cursor guard and the walk are all
// imported from scripts/backfill-search.ts, so the two backfills cannot drift
// apart on any of it:
//
//   bun run scripts/backfill-pipeline.ts --db /tmp/scratch.db \
//     --root ~/.claude/projects --host mini
//
// ON A DEPLOYED MACHINE `--force` IS PART OF THE HAPPY PATH. The serve job has
// been writing both tables since the extractors shipped, so they are never empty
// when this is first run and the no-`--force` refusal below always fires. What
// `--force` means is "re-walk every transcript against the live database", not
// "re-extract": writes are insert-if-absent, so rows already there are left
// exactly as the extractor that wrote them left them, markers_version included.
//
// RUN `make backup` FIRST when pointing this at the live DB. It only INSERTs
// into two tables that no other feature reads yet, so it cannot lose usage
// history — but it is a long write against the database the dashboard is
// serving, and a snapshot from before it is the difference between "undo" and
// "restore from a week ago".
//
// WHY A STANDALONE SCRIPT AND NOT `ingest --backfill`. Cursors are PER FILE and
// shared by every sink, and on an already-ingested machine every file sits at
// EOF: wired normally, these two sinks read zero historical bytes and the tables
// stay empty forever. Clearing the cursors — the obvious fix — would replay all
// of history through EVERY sink, host relabelling included, which is the shape of
// the 2026-07-07 incident. So this walks the trees itself and TOUCHES NO CURSOR,
// which is CHECKED rather than merely intended (`snapshotCursors` /
// `checkCursors`, imported from the search backfill), on top of a version
// pre-check that refuses a database whose pending migrations would delete them
// (`assertSchemaCurrent`).
//
// THE ONE INVERSION FROM THAT PRECEDENT. The search backfill drops subagent
// transcripts at file level, because subagent chatter must never enter the search
// corpus. Copied as-is that would backfill ZERO `review_run` rows: a reviewer's
// verdict exists only inside the reviewer's OWN transcript. So this walk asks for
// them (`includeSubagents`) and then routes each file exactly the way src/scan.ts
// does — the same predicate, negated for one of the two extractors: a subagent
// file yields review runs and no events, a main file yields events and no runs.
//
// EXTRACTION IS THE LIVE SCANNER'S OWN, `pipelineEventsFromEntry` and
// `reviewRunFromEntry`, with a fresh `PipelineScanState` per file — that state is
// per-READ in the scanner too, and a whole-file read is the case it never loses a
// merge/result pairing on. The writes go through the same `SqliteStore` methods
// the scanner's sinks call, so the conflict policies (insert-if-absent on
// `(uuid, kind, tool_use_id, seq)`, latest-timestamp-wins per `agent_id`) are
// identical by construction rather than by a second implementation agreeing.
//
// WALK ORDER IS NOT LOAD-BEARING HERE, unlike in the search backfill, where ids
// had to come out roughly chronological for the rowid-window sampling. Nothing
// reads these tables by rowid. The shared mtime-ascending order is kept because
// it is deterministic (ties broken by path), and it still decides ONE thing: for
// a uuid that several transcripts REPLAY (resume/fork), insert-if-absent keeps
// whichever file the walk reached first, and this walk reaches them in a
// different order than the scanner's readdir order does. What that costs is
// measured, once, on `BACKFILL_PARITY_MEASURED` below.
//
// The tables carry EVENTS only. Confirming that a squash actually merged is a
// separate step that needs the audited repos fetched on the dashboard host; it is
// not this script's job and never writes here.

import { isSubagentTranscript } from "../src/parse";
import {
  newPipelineScanState,
  pipelineEventsFromEntry,
  reviewRunFromEntry,
  type PipelineEvent,
  type ReviewRun,
} from "../src/pipeline-markers";
import { type RootConfig } from "../src/scan";
import { openStore } from "../src/main";
import { SqliteStore } from "../src/store";
import {
  checkCursors,
  collectFiles,
  prepareBackfill,
  readEntries,
  type PendingFile,
} from "./backfill-search";
import { humanBytes } from "./backup-db";

/**
 * THE PARITY MEASUREMENT, taken 2026-08-07 over the FULL corpus — both config
 * roots, 27,790 files, both walks into scratch databases, never `data/usage.db`.
 * Stated once here and cited by symbol from docs/ingest.md, the way
 * `PIPELINE_CORPUS_MEASURED` in src/pipeline-markers.ts holds the extractor's
 * numbers: a re-measurement should have one copy to replace, not three.
 *
 * WHAT THE BACKFILL PRODUCES: 2,915 `pipeline_event` rows (807 mini, 2,108
 * macpro) from 2,950 offers and 204 `review_run` rows, in ~65 s. The 35 offers
 * that did not become rows are replayed uuids met twice WITHIN the walk, not
 * rows that were already in the table — the run above started on an empty
 * database, which is why the two are counted apart now.
 *
 * WHAT THE TWO WALKS DISAGREE ABOUT: `session_id`, on 30 rows — 1.03% —
 * concentrated on macpro (mini 4 of 807 = 0.5%, macpro 26 of 2,108 = 1.23%),
 * where an rsync'd tree carries more resumed/forked transcripts. Those are uuids
 * that several transcripts replay: insert-if-absent keeps the first file to
 * arrive, and mtime order and readdir order disagree about which that is. Every
 * other column (`project`, `repo`, `quote`, `timestamp`, `pr_number`,
 * `markers_version`, `host`) agrees on every shared row, the key sets are
 * identical, and the `review_run` rows are byte-identical.
 *
 * SO: `session_id` is the ledger's association key — a gate and the merge it
 * covers are joined by being in one session — and a per-PR classification that
 * cannot absorb 1% of rows pointing at the resumed session must resolve the
 * session from `messages` by uuid instead of trusting the row's own column.
 *
 * AND WHY A `--force` RE-RUN ON AN ALREADY-INGESTED MACHINE STILL INSERTS ROWS,
 * rather than the ~0 an idempotent walk suggests: the live ingest is INCREMENTAL,
 * a few minutes of appended bytes per tick, and `PipelineScanState` is per read.
 * A `gh pr merge` whose tool_result lands in the NEXT tick loses the pairing, so
 * no `merge-ok` row is ever written for it; a whole-file backfill read sees both
 * halves and writes it. New rows for days that were "already ingested" are the
 * expected outcome of this script, not a sign it double-counted.
 */
export const BACKFILL_PARITY_MEASURED = "2026-08-07";

/**
 * Entries buffered before a commit, counted in EVENTS (review runs ride along in
 * the same batch and are rare beside them: one row per reviewer subagent).
 *
 * Batched for both of the reasons the search backfill spells out — an
 * exclusive transaction spanning the whole run would outlast the DB's 60 s
 * `busy_timeout` and fail the serve job's own ingest tick, while an autocommit
 * per row turns the run into a fsync per marker.
 */
const BATCH_ROWS = 2_000;

/**
 * Files walked between progress lines.
 *
 * Progress cannot ride on the commit batches here the way it does in the search
 * backfill: these tables are SPARSE — 2,950 events over 27,790 files
 * (`BACKFILL_PARITY_MEASURED`) — so a row-counted batch is reached once in a
 * 65 s run, which is a progress report that arrives at 90% and then at the end.
 * Files are the thing there are a lot of, so they are what the line counts.
 */
const PROGRESS_FILES = 4_000;

/** Everything one transcript file contributes to the two pipeline tables. */
export interface FileMarkers {
  events: PipelineEvent[];
  runs: ReviewRun[];
  /**
   * The file could not be READ (permissions, or it vanished mid-walk) — as
   * opposed to having been read and yielded nothing. Counted and reported,
   * because a whole tree this process cannot open otherwise produces a green
   * "Backfilled 0 events … as required" and exit 0 (measured on a chmod-000
   * copy of the fixture tree).
   */
  unreadable?: boolean;
}

/**
 * The markers one file yields, routed by the same file-level predicate
 * src/scan.ts routes on.
 *
 * The read and the `ParseContext` are the search backfill's `readEntries` — one
 * construction of that context for both backfills, because `project` and `repo`
 * on an event are derived from it and a context that differed in any field would
 * file a backfilled row under a different project than the live one.
 */
export function markersFromFile(f: PendingFile): FileMarkers {
  const read = readEntries(f);
  if (!read) return { events: [], runs: [], unreadable: true };
  const subagent = isSubagentTranscript(f.file);
  // Per FILE, matching the scanner's per-READ state: it is what lets a
  // `merge-ok` be recognised at all (a tool_result carries no reference to the
  // command that produced it), and a whole-file read never splits a pair.
  const state = newPipelineScanState();
  const out: FileMarkers = { events: [], runs: [] };
  for (const entry of read.entries) {
    if (subagent) {
      const run = reviewRunFromEntry(entry, read.ctx, f.file);
      if (run) out.runs.push(run);
    } else {
      out.events.push(...pipelineEventsFromEntry(entry, read.ctx, state));
    }
  }
  return out;
}

export interface BackfillResult {
  files: number;
  /** Files that could not be read at all — see `FileMarkers.unreadable`. */
  filesUnreadable: number;
  /** Events extracted, before the sink's insert-if-absent had its say. */
  eventsOffered: number;
  /** Events the sink actually wrote (`changes()` per statement). */
  eventsInserted: number;
  /**
   * Offers dropped because THIS RUN had already offered the same key — a uuid
   * two transcripts replay. Counted apart from `eventsPresent` because lumping
   * them together reported "4 already present" on a freshly created database,
   * which reads as "the table had rows" and is the opposite of true.
   */
  eventsRepeated: number;
  /** Offers dropped because the row was in the table before this run started. */
  eventsPresent: number;
  /** Verdict-shaped entries offered — several per reviewer is normal. */
  runsOffered: number;
  /** Review-run writes that stood, i.e. an insert or a later verdict winning. */
  runsWritten: number;
  seconds: number;
}

/**
 * Walk `roots` and write every pipeline marker into `store`.
 *
 * `onProgress` is called per `PROGRESS_FILES` so a multi-minute run says
 * something; the function itself is silent, which is what lets the tests call it.
 *
 * Counted with SQLite's `changes()` per statement rather than by differencing
 * `COUNT(*)`, for the second of the two reasons the search backfill gives: the
 * serve job keeps ingesting throughout, and a difference of counts would credit
 * this run with rows the LIVE ingest wrote. Neither table has triggers, so
 * `changes()` here is exactly the statement's own effect.
 */
export function backfill(
  store: SqliteStore,
  roots: RootConfig[],
  onProgress?: (done: number, total: number, events: number) => void,
): BackfillResult {
  const started = Date.now();
  const files = collectFiles(roots, { includeSubagents: true });
  const changes = store.db.query("SELECT changes() AS n");

  let batch: FileMarkers[] = [];
  let batchRows = 0;
  const result: BackfillResult = {
    files: files.length,
    filesUnreadable: 0,
    eventsOffered: 0,
    eventsInserted: 0,
    eventsRepeated: 0,
    eventsPresent: 0,
    runsOffered: 0,
    runsWritten: 0,
    seconds: 0,
  };
  // The event keys this run has offered, so a no-op write can be attributed to
  // the right cause. Affordable only because these tables are sparse — 2,950
  // keys on the full corpus (`BACKFILL_PARITY_MEASURED`), not the ~1M rows the
  // search backfill moves, where this set would be the memory footprint.
  const offered = new Set<string>();
  const commit = store.db.transaction((chunk: FileMarkers[]) => {
    for (const m of chunk) {
      for (const e of m.events) {
        // The row's own conflict key, NUL-joined so an opaque tool_use id cannot
        // run into the next field.
        const key = `${e.uuid}\u0000${e.kind}\u0000${e.toolUseId}\u0000${e.seq}`;
        const repeat = offered.has(key);
        offered.add(key);
        store.upsertPipelineEvent(e);
        const n = (changes.get() as { n: number }).n;
        result.eventsInserted += n;
        if (n === 0) {
          if (repeat) result.eventsRepeated++;
          else result.eventsPresent++;
        }
      }
      for (const r of m.runs) {
        store.upsertReviewRun(r);
        result.runsWritten += (changes.get() as { n: number }).n;
      }
    }
  });
  const flush = () => {
    if (!batch.length) return;
    commit(batch);
    batch = [];
    batchRows = 0;
  };

  for (const [i, f] of files.entries()) {
    const markers = markersFromFile(f);
    if (markers.unreadable) result.filesUnreadable++;
    result.eventsOffered += markers.events.length;
    result.runsOffered += markers.runs.length;
    batch.push(markers);
    batchRows += markers.events.length + markers.runs.length;
    if (batchRows >= BATCH_ROWS) flush();
    if ((i + 1) % PROGRESS_FILES === 0) {
      flush();
      onProgress?.(i + 1, files.length, result.eventsInserted);
    }
  }
  flush();
  // The last flush is usually a partial batch, so without this the final line
  // reads N-of-M with the run already over.
  onProgress?.(files.length, files.length, result.eventsInserted);

  result.seconds = (Date.now() - started) / 1000;
  return result;
}

/** Rows already in the two target tables — the `--force` gate's input. */
export function countTargets(store: SqliteStore): { events: number; runs: number } {
  const one = (sql: string) => (store.db.query(sql).get() as { n: number }).n;
  return {
    events: one("SELECT COUNT(*) AS n FROM pipeline_event"),
    runs: one("SELECT COUNT(*) AS n FROM review_run"),
  };
}

/**
 * The share of unreadable files that turns a warning into a failure.
 *
 * Any skip is worth a line. A tenth of the corpus unreadable is not a corpus
 * with holes, it is a permissions or mount problem — the case that produced a
 * green "Backfilled 0 pipeline events … Cursors … as required" and exit 0
 * against a chmod-000 tree, which is the one failure mode an operator would act
 * on and never see.
 */
const UNREADABLE_FATAL_SHARE = 0.1;

function run(): void {
  const { args, cfg, dbPath, roots, cursorsBefore } = prepareBackfill(process.argv.slice(2));

  const store = openStore(dbPath, cfg);
  try {
    const already = countTargets(store);
    if ((already.events || already.runs) && !args.force) {
      // Deliberately NOT the search backfill's ordering argument, which does not
      // apply here: nothing reads these tables by rowid, events are
      // insert-if-absent on their own key and a review run can only be moved
      // forward in time, so a second run is a no-op or an improvement rather
      // than a corruption. What it would be is UNINTENDED — the tables are
      // populated, so either this already ran or the serve job has been writing
      // them, and a re-walk of the whole corpus is a minute of work against the
      // live DB. `--force` is how that becomes a typed decision.
      throw new Error(
        `pipeline_event already has ${already.events} rows and review_run ` +
          `${already.runs}. A re-run is safe — events insert only if absent and ` +
          `a review run only moves forward in time — but it re-walks every ` +
          `transcript against the live database, so pass --force to say you ` +
          `meant it. On a deployed machine that is the NORMAL invocation, ` +
          `because the serve job populates both tables (make backfill-pipeline ` +
          `ARGS=--force). Note --force re-walks, it does not RE-EXTRACT: rows ` +
          `already present are left as the extractor that wrote them left them, ` +
          `markers_version included.`,
      );
    }

    console.log(`Backfilling pipeline markers into ${dbPath} from:`);
    for (const r of roots) {
      console.log(`  ${r.dir} [${r.host ?? "local"}]${r.remote ? " (remote tree)" : ""}`);
    }
    if (args.roots.length) {
      // The one-root form is a quarter of the corpus on this machine, and its
      // output looks exactly like a full run's — see the header.
      console.log(
        `  NOTE: --config was not used, so this walks the ${args.roots.length} root(s) ` +
          `named above and no others. A production run is ` +
          `--config claude-usage.json, which walks every root under its own host label.`,
      );
    }

    let result: BackfillResult;
    try {
      result = backfill(store, roots, (done, total, events) => {
        const pct = ((done / total) * 100).toFixed(0);
        console.log(`  ${done}/${total} files (${pct}%), ${events} events`);
      });
    } catch (e) {
      // The cursor claim is most worth making when the walk DIED — a crash
      // halfway through is exactly the run whose damage nobody would otherwise
      // look for, and the check below is only reached on the success path.
      console.error(checkCursors(cursorsBefore, store.db).line);
      throw e;
    }

    const cursors = checkCursors(cursorsBefore, store.db);
    const bytes =
      (store.db.query("PRAGMA page_count").get() as { page_count: number }).page_count *
      (store.db.query("PRAGMA page_size").get() as { page_size: number }).page_size;

    console.log(
      `Backfilled ${result.eventsInserted} pipeline events (${result.eventsOffered} ` +
        `offered, ${result.eventsPresent} already in the table, ${result.eventsRepeated} ` +
        `re-offered by a replayed uuid within this walk) and ` +
        `${result.runsWritten} review-run writes that stood (${result.runsOffered} verdict ` +
        `entries offered; several per reviewer is normal, the latest one wins) from ` +
        `${result.files} files in ${result.seconds.toFixed(1)}s`,
    );
    console.log(`Database now ${humanBytes(bytes)}`);
    if (result.filesUnreadable) {
      const share = result.filesUnreadable / (result.files || 1);
      const line =
        `${result.filesUnreadable} of ${result.files} files could not be READ ` +
        `(${(share * 100).toFixed(1)}%) — their markers are simply missing from ` +
        `the counts above.`;
      if (share > UNREADABLE_FATAL_SHARE) {
        throw new Error(
          `${line} That is beyond a stray file mid-rotation: check permissions ` +
            `and whether the remote tree is mounted, then re-run.`,
        );
      }
      console.log(`WARNING: ${line}`);
    }
    if (!cursors.ok) throw new Error(cursors.line);
    console.log(cursors.line);
  } finally {
    store.close();
  }
}

function main(): void {
  try {
    run();
  } catch (e) {
    // One directed line, no stack: every failure here is operational (a wrong
    // path, a missing --host, tables that already have rows) and a stack trace
    // hides which. Same convention as its two sibling scripts.
    console.error(`pipeline backfill failed: ${(e as Error).message}`);
    process.exit(1);
  }
}

if (import.meta.main) main();
