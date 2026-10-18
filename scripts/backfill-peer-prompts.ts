// One-shot backfill for two things the ingest learned to read (`src/parse.ts`):
// PEER prompts — messages another Claude session sent, skipped as `isMeta`
// until now — and the `/rename` name in `custom-title` lines.
//
//   make backup
//   bun run scripts/backfill-peer-prompts.ts --config claude-usage.json --dry-run
//   bun run scripts/backfill-peer-prompts.ts --config claude-usage.json
//
// Run it AFTER the code that adds migration 19 is deployed: `prepareBackfill`
// refuses a database behind this code's schema.
//
// A script and not a rescan for `backfill-typed-turns.ts`'s reason: cursors are
// per file and shared by every sink, so a rescan replays history through every
// sink, `messages.host` included. This walks the trees itself, writes only
// `session_meta` and `message_text`, and checks that no cursor moved.
//
// Three writes, each through the scanner's own store method, so each is
// idempotent and a killed run is resumed by running it again:
//
//   custom_title — files holding `CUSTOM_TITLE_MARKER`; the LAST name per
//     session per file, files in mtime order (`upsertCustomTitle`: latest wins,
//     a blank name clears and creates no row).
//   title        — files holding `PEER_MESSAGE_MARKER`; the first title per
//     session per file (`upsertSessionMeta`: fills a NULL title only, so a
//     session titled from a typed prompt keeps it).
//   message_text — those files' peer prompts, as `user` rows
//     (`upsertText`: ON CONFLICT (uuid, kind) DO NOTHING).
//
// The FTS index follows `message_text` by trigger, so no `make backfill-search`
// after this.

import { readFileSync } from "node:fs";
import { openStore } from "../src/main";
import {
  CUSTOM_TITLE_MARKER,
  PEER_MESSAGE_MARKER,
  customTitleFromEntry,
  firstUserTextFromEntry,
  messageTextsFromEntry,
  userPromptFromEntry,
  type MessageTextRecord,
  type SessionMeta,
} from "../src/parse";
import { SqliteStore } from "../src/store";
import {
  checkCursors,
  collectFiles,
  prepareBackfill,
  readEntries,
  type PendingFile,
} from "./backfill-search";
/** Rows buffered before a commit — `backfill-typed-turns.ts`'s bound. */
const BATCH_ROWS = 5_000;

export interface Counts {
  files: number;
  customFiles: number;
  customNew: number;
  customChanged: number;
  customCleared: number;
  peerFiles: number;
  titlesNew: number;
  textRows: number;
  textRowsNew: number;
}

type Write =
  | { meta: SessionMeta }
  | { custom: { sessionId: string; name: string } }
  | { text: MessageTextRecord };

export function run(store: SqliteStore, files: PendingFile[], opts: { dryRun: boolean }): Counts {
  const c: Counts = {
    files: 0,
    customFiles: 0,
    customNew: 0,
    customChanged: 0,
    customCleared: 0,
    peerFiles: 0,
    titlesNew: 0,
    textRows: 0,
    textRowsNew: 0,
  };
  const textExists = store.db.query("SELECT 1 FROM message_text WHERE uuid = ? AND kind = ?");
  const storedMeta = store.db.query(
    "SELECT title, custom_title AS c FROM session_meta WHERE session_id = ?",
  );
  // What this run has already offered, so a dry run (which writes nothing)
  // counts a session seen in two files once, as a real run would.
  const custom = new Map<string, string | null>();
  const titled = new Set<string>();
  const texts = new Set<string>();

  let batch: Write[] = [];
  const write = store.db.transaction((rows: Write[]) => {
    for (const r of rows) {
      if ("meta" in r) store.upsertSessionMeta(r.meta);
      else if ("custom" in r) store.upsertCustomTitle(r.custom.sessionId, r.custom.name);
      else store.upsertText(r.text);
    }
  });
  const flush = () => {
    if (batch.length && !opts.dryRun) write(batch);
    batch = [];
  };
  const push = (w: Write) => {
    batch.push(w);
    if (batch.length >= BATCH_ROWS) flush();
  };

  for (const f of files) {
    c.files++;
    // The cheap prefilter first: two markers over the raw text, before any
    // parse. The parse reuses that text rather than reading the file again.
    let raw: string;
    try {
      raw = readFileSync(f.file, "utf8");
    } catch {
      continue;
    }
    const hasCustom = raw.includes(CUSTOM_TITLE_MARKER);
    const hasPeer = raw.includes(PEER_MESSAGE_MARKER);
    if (!hasCustom && !hasPeer) continue;
    const read = readEntries(f, raw);
    if (!read) continue;

    if (hasCustom) {
      c.customFiles++;
      const last = new Map<string, string>();
      for (const e of read.entries) {
        const ct = customTitleFromEntry(e);
        if (ct) last.set(ct.sessionId, ct.customTitle);
      }
      for (const [sessionId, name] of last) {
        const row = storedMeta.get(sessionId) as { title: string | null; c: string | null } | null;
        const before = custom.has(sessionId) ? custom.get(sessionId)! : (row?.c ?? null);
        const after = name || null;
        custom.set(sessionId, after);
        if (before === after) continue;
        if (after === null) c.customCleared++;
        else if (before === null) c.customNew++;
        else c.customChanged++;
        push({ custom: { sessionId, name } });
      }
    }

    if (hasPeer) {
      c.peerFiles++;
      const seen = new Set<string>();
      for (const e of read.entries) {
        const obj = e as { sessionId?: unknown; timestamp?: unknown };
        const sid = typeof obj.sessionId === "string" ? obj.sessionId : null;
        if (sid && !seen.has(sid)) {
          const title = firstUserTextFromEntry(e);
          if (title) {
            seen.add(sid);
            const row = storedMeta.get(sid) as { title: string | null } | null;
            if (!titled.has(sid) && (row?.title ?? null) === null) {
              titled.add(sid);
              c.titlesNew++;
              push({
                meta: {
                  sessionId: sid,
                  title,
                  createdAt: typeof obj.timestamp === "string" ? obj.timestamp : "",
                },
              });
            }
          }
        }
        if (userPromptFromEntry(e)?.kind !== "peer") continue;
        for (const rec of messageTextsFromEntry(e, read.ctx)) {
          if (rec.kind !== "user") continue;
          c.textRows++;
          const key = `${rec.uuid} ${rec.kind}`;
          if (texts.has(key) || textExists.get(rec.uuid, rec.kind) !== null) continue;
          texts.add(key);
          c.textRowsNew++;
          push({ text: rec });
        }
      }
    }
  }
  flush();
  return c;
}

function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes("--dry-run");
  if (argv.includes("--force")) {
    throw new Error("--force means nothing here: every write is idempotent");
  }
  const prepared = prepareBackfill(argv.filter((a) => a !== "--dry-run"));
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
        `custom titles: ${c.customNew} new, ${c.customChanged} changed, ${c.customCleared} cleared, ` +
        `from ${c.customFiles} files with a custom-title line\n` +
        `titles: ${c.titlesNew} new, from ${c.peerFiles} files with a peer message\n` +
        `search: ${c.textRowsNew} peer prompt rows new of ${c.textRows} offered`,
    );
    const cursors = checkCursors(prepared.cursorsBefore, store.db);
    console.log(cursors.line);
    if (!cursors.ok) process.exitCode = 1;
  } finally {
    store.close();
  }
}

if (import.meta.main) main();
