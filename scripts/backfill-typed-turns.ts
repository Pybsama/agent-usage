// One-shot backfill of the two sinks that a dropped TYPED TURN left empty —
// `session_meta.title` and the `user` rows of the search corpus — after
// `firstUserTextFromEntry`/`userPromptFromEntry` learned to read a pasted
// handoff brief and a typed slash command (see `src/parse.ts`).
//
//   make backup && bun run scripts/backfill-typed-turns.ts --config claude-usage.json --dry-run
//   make backup && bun run scripts/backfill-typed-turns.ts --config claude-usage.json
//
// WHY A SCRIPT AND NOT A RESCAN, which is the same trap the other three
// backfills document: cursors are PER FILE and shared by every sink, so on an
// ingested machine every transcript sits at EOF and neither sink would read a
// historical byte. Clearing the cursors replays all of history through EVERY
// sink, host relabelling included — the 2026-07-07 incident. So this walks the
// trees itself and TOUCHES NO CURSOR, checked rather than intended:
// `prepareBackfill` snapshots them before the store is constructed and
// `checkCursors` compares afterwards.
//
// TWO SINKS, TWO DIFFERENT SHAPES OF WORK:
//
//   session_meta — the title is derived from the FIRST typed turn, so this only
//     needs each transcript's head. INSERT-ONLY: a session that already has a
//     title keeps it, which is the live scanner's own first-seen-wins rule
//     (fill a NULL title only). Rows whose stored title DIFFERS from what the current
//     reader derives are counted and reported, never rewritten — replacing a
//     prose title somebody typed with the slash command that preceded it is a
//     separate decision, and this run is not the place to take it silently.
//
//   message_text — only the `user` rows, and only for the transcripts that
//     MENTION a `<pasted_content …>` envelope. Nothing else changed shape: a
//     command envelope was always kept by the prompt path, so its row is
//     already there and identical. The marker is a cheap `includes` on the file
//     text, so it also selects files that merely quote the tag — 219 files, of
//     which 13 carry a real envelope, against 24,480 walked (measured
//     2026-09-22). The point is the whole-file PARSE it avoids for the other
//     24,261, not precision; the reported count is rows recovered, not offered.
//
// IDEMPOTENT, so a killed run is resumed by running it again: the title insert
// is INSERT OR IGNORE, and `upsertText` is ON CONFLICT (uuid, kind) DO NOTHING.
// The FTS index follows by trigger, so no `make backfill-search` after this.

import { readFileSync } from "fs";
import { openStore } from "../src/main";
import {
  firstUserTextFromEntry,
  messageTextsFromEntry,
  parseEntry,
  type MessageTextRecord,
  type ParseContext,
} from "../src/parse";
import { projectDirName } from "../src/scan";
import { SqliteStore } from "../src/store";
import { checkCursors, collectFiles, prepareBackfill, type PendingFile } from "./backfill-search";

/**
 * The envelope marker a file must contain before its whole text is parsed for
 * search rows. The OPEN tag only: a file whose close tag is missing carries an
 * unbalanced envelope the reader deliberately leaves alone, and looking for
 * both would skip it silently instead of reporting it as a no-op.
 */
const PASTE_MARKER = "<pasted_content";

/** Rows buffered before a commit — the search backfill's reasoning, its number. */
const BATCH_ROWS = 5_000;

interface Counts {
  files: number;
  titlesNew: number;
  titlesSame: number;
  titlesDiffer: number;
  pasteFiles: number;
  textRows: number;
  textRowsNew: number;
}

/**
 * The title this session would get today, from the head of one transcript.
 *
 * Head-bounded for the reason `/api/session-titles` bounds its own scan: a
 * first prompt 256 KiB into a transcript is not the first prompt. Decoded
 * CHARACTERS of a string, the same unit and the same number as the route.
 */
const HEAD_CHARS = 256 * 1024;

function titlesFromHead(text: string): Map<string, { title: string; createdAt: string }> {
  const out = new Map<string, { title: string; createdAt: string }>();
  for (const line of text.slice(0, HEAD_CHARS).split("\n")) {
    if (!line) continue;
    const entry = parseEntry(line) as
      | { sessionId?: unknown; timestamp?: unknown }
      | null;
    if (!entry) continue;
    const sid = typeof entry.sessionId === "string" ? entry.sessionId : null;
    if (!sid || out.has(sid)) continue;
    const title = firstUserTextFromEntry(entry);
    if (!title) continue;
    out.set(sid, {
      title,
      createdAt: typeof entry.timestamp === "string" ? entry.timestamp : "",
    });
  }
  return out;
}

function textRecords(f: PendingFile, text: string) {
  const ctx: ParseContext = {
    sourceFile: f.file,
    isProjectRoot: f.isProjectRoot,
    ...(f.isKnownRepo ? { isKnownRepo: f.isKnownRepo } : {}),
    ...(f.repoKeyOf ? { repoKeyOf: f.repoKeyOf } : {}),
    fallbackProject: projectDirName(f.file, f.root),
    host: f.host,
  };
  const out = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    const entry = parseEntry(line);
    if (entry) out.push(...messageTextsFromEntry(entry, ctx));
  }
  return out;
}

interface Write {
  meta?: { sessionId: string; title: string; createdAt: string };
  text?: MessageTextRecord;
}

function run(store: SqliteStore, files: PendingFile[], opts: { dryRun: boolean }): Counts {
  const c: Counts = {
    files: 0,
    titlesNew: 0,
    titlesSame: 0,
    titlesDiffer: 0,
    pasteFiles: 0,
    textRows: 0,
    textRowsNew: 0,
  };
  // The marker prefilter selects any file that MENTIONS the envelope — a skill
  // page quoting the tag, this repo's own instructions — so most offered rows
  // are already in the table. `ON CONFLICT DO NOTHING` makes that harmless but
  // not measurable, and "249 rows offered" reads like 249 rows recovered. The
  // count that matters is the one asked for here, and it is the same number in
  // a dry run as in a write.
  const exists = store.db.query("SELECT 1 FROM message_text WHERE uuid = ? AND kind = ?");
  // Batched rather than one transaction for the whole run, for the reason the
  // search backfill spells out: an exclusive transaction spanning the run
  // outlasts the database's 60 s `busy_timeout` and fails the serve job's own
  // ingest tick, while an autocommit per row is an fsync per row.
  let batch: Write[] = [];
  const write = store.db.transaction((rows: Write[]) => {
    for (const r of rows) {
      if (r.meta) store.upsertSessionMeta(r.meta);
      if (r.text) store.upsertText(r.text);
    }
  });
  const flush = () => {
    if (batch.length && !opts.dryRun) write(batch);
    batch = [];
  };

  for (const f of files) {
    let text: string;
    try {
      text = readFileSync(f.file, "utf8");
    } catch {
      continue; // vanished between the walk and the read, or unreadable
    }
    c.files++;

    for (const [sessionId, { title, createdAt }] of titlesFromHead(text)) {
      const stored = store.sessionPromptTitle(sessionId);
      if (stored === null) {
        c.titlesNew++;
        batch.push({ meta: { sessionId, title, createdAt } });
      } else if (stored === title) {
        c.titlesSame++;
      } else {
        c.titlesDiffer++;
      }
    }

    if (text.includes(PASTE_MARKER)) {
      c.pasteFiles++;
      for (const rec of textRecords(f, text)) {
        if (rec.kind !== "user") continue;
        c.textRows++;
        if (exists.get(rec.uuid, rec.kind) === null) {
          c.textRowsNew++;
          batch.push({ text: rec });
          // Checked HERE and not once per file: one transcript can contribute
          // more rows than the batch, and a per-file check would hand that file
          // a single oversized transaction — the exact thing the batch exists
          // to prevent. The largest single file in this corpus offers 24 rows
          // against the 5,000 bound (2026-09-22), so the headroom is real but
          // it has to be read here rather than seen in a run.
          if (batch.length >= BATCH_ROWS) flush();
        }
      }
    }

    if (batch.length >= BATCH_ROWS) flush();
  }
  flush();
  return c;
}

function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes("--dry-run");
  // `prepareBackfill` parses the search backfill's flags too. `--force` is that
  // script's override for a non-empty `message_text`; here every write is
  // insert-only and there is nothing to force, so accepting it silently would
  // let an operator believe a refusal had been overridden.
  if (argv.includes("--force")) {
    throw new Error("--force means nothing here: every write is insert-only");
  }
  const prepared = prepareBackfill(argv.filter((a) => a !== "--dry-run"));
  // Spelled out rather than omitted — `openStore`'s third argument is required
  // so that a write call site cannot lose the root-containment guard by
  // deletion (see its doc comment). This script's roots come from `prepared`.
  const store = openStore(prepared.dbPath, prepared.cfg, null);
  try {
    const files = collectFiles(prepared.roots);
    console.log(
      `${files.length} transcripts under ${prepared.roots.length} root(s)` +
        `${dryRun ? " — DRY RUN, nothing is written" : ""}`,
    );
    const t0 = Date.now();
    const c = run(store, files, { dryRun });
    console.log(
      `read ${c.files} files in ${((Date.now() - t0) / 1000).toFixed(1)} s\n` +
        `titles: ${c.titlesNew} new, ${c.titlesSame} unchanged, ` +
        `${c.titlesDiffer} differ from the stored one (kept — see the header)\n` +
        `search: ${c.textRowsNew} user rows recovered of ${c.textRows} offered, ` +
          `from ${c.pasteFiles} files mentioning the envelope`,
    );
    const cursors = checkCursors(prepared.cursorsBefore, store.db);
    console.log(cursors.line);
    if (!cursors.ok) process.exitCode = 1;
  } finally {
    store.close();
  }
}

main();
