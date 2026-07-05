// Recursive incremental scanner over `~/.claude/projects/**/*.jsonl`.
//
// Holds the de-duplicated per-message rows (latest occurrence per
// (message.id, requestId) wins — see scanFile) plus a per-file
// offset/size/mtime cursor so re-scans only read appended bytes. If a file
// shrank below its stored offset or its mtime regressed (rsync writes via
// temp+rename), the file is re-read from 0 — the dedup makes that idempotent.

import { readFileSync, statSync, readdirSync } from "node:fs";
import { parseLine, type UsageRow } from "./parse";
import { gitProjectRoot, type IsProjectRoot } from "./project";

export interface FileCursor {
  /** Byte offset up to which complete lines have been persisted. */
  offset: number;
  size: number;
  mtimeMs: number;
}

/**
 * Pluggable per-file cursor storage. The default is in-memory (a Map); the
 * SQLite store (src/store.ts) implements this so incremental ingest survives a
 * process restart.
 */
export interface CursorStore {
  get(file: string): FileCursor | undefined;
  set(file: string, cursor: FileCursor): void;
}

/**
 * Pluggable per-message row sink. `upsert` MUST apply latest-occurrence-by-
 * timestamp-wins dedup keyed on `row.dedupKey`; `count` returns the number of
 * distinct rows persisted. The default is in-memory; the SQLite store persists.
 */
export interface RowStore {
  upsert(row: UsageRow): void;
  count(): number;
}

export interface ScannerOptions {
  /** Predicate for project-root detection; defaults to a `.git` check. */
  isProjectRoot?: IsProjectRoot;
  /** Cursor backend; defaults to in-memory (does not survive restarts). */
  cursors?: CursorStore;
  /** Row backend; defaults to in-memory. */
  rows?: RowStore;
}

const NEWLINE = 0x0a;

/** In-memory cursor backend (default) — the pre-B2 behavior. */
class MapCursorStore implements CursorStore {
  constructor(private readonly map: Map<string, FileCursor>) {}
  get(file: string) {
    return this.map.get(file);
  }
  set(file: string, cursor: FileCursor) {
    this.map.set(file, cursor);
  }
}

/** In-memory row backend (default), with latest-occurrence-wins dedup. */
class MapRowStore implements RowStore {
  constructor(private readonly map: Map<string, UsageRow>) {}
  upsert(row: UsageRow) {
    // Keep the LATEST occurrence per (message.id, requestId). Streaming writes
    // the same pair several times with growing usage; the final (latest-
    // timestamp) write carries the complete usage, and that is what ccusage
    // counts. Comparing by timestamp (not scan order) keeps this deterministic
    // and idempotent across incremental rescans-from-0.
    const existing = this.map.get(row.dedupKey);
    if (!existing || row.timestamp >= existing.timestamp) {
      this.map.set(row.dedupKey, row);
    }
  }
  count() {
    return this.map.size;
  }
}

export class UsageScanner {
  /**
   * dedupKey -> row for the default in-memory backend. When a `rows` store is
   * injected (e.g. SQLite), rows go there and this Map stays empty.
   */
  readonly rows = new Map<string, UsageRow>();
  private readonly memCursors = new Map<string, FileCursor>();
  private readonly cursorStore: CursorStore;
  private readonly rowStore: RowStore;
  private readonly isProjectRoot: IsProjectRoot;

  constructor(opts: ScannerOptions = {}) {
    this.isProjectRoot = opts.isProjectRoot ?? gitProjectRoot;
    this.cursorStore = opts.cursors ?? new MapCursorStore(this.memCursors);
    this.rowStore = opts.rows ?? new MapRowStore(this.rows);
  }

  /** Recursively scan every `*.jsonl` under each root directory. */
  scan(roots: string[]): void {
    for (const root of roots) {
      for (const file of walkJsonl(root)) {
        this.scanFile(file, root);
      }
    }
  }

  /** Number of billable rows collected so far (post-dedup). */
  get rowCount(): number {
    return this.rowStore.count();
  }

  private scanFile(file: string, root: string): void {
    let st;
    try {
      st = statSync(file);
    } catch {
      return; // vanished between walk and stat
    }
    const size = st.size;
    const mtimeMs = st.mtimeMs;

    const prev = this.cursorStore.get(file);
    let start = 0;
    if (prev) {
      if (size < prev.offset || mtimeMs < prev.mtimeMs) {
        start = 0; // shrank or replaced -> full rescan
      } else if (size === prev.size && mtimeMs === prev.mtimeMs) {
        return; // unchanged -> nothing to do
      } else {
        start = prev.offset; // appended -> read the new tail
      }
    }

    let buf: Buffer;
    try {
      buf = readFileSync(file);
    } catch {
      return;
    }

    const fallbackProject = projectDirName(file, root);
    const ctx = {
      sourceFile: file,
      isProjectRoot: this.isProjectRoot,
      fallbackProject,
    };

    // Persist the offset only up to the last complete line (last newline), but
    // still process a trailing newline-less final line for counting now.
    let lastNewline = -1;
    for (let i = buf.length - 1; i >= start; i--) {
      if (buf[i] === NEWLINE) {
        lastNewline = i;
        break;
      }
    }
    const persistOffset = lastNewline >= start ? lastNewline + 1 : start;

    const text = buf.subarray(start).toString("utf8");
    for (const line of text.split("\n")) {
      if (!line) continue;
      const row = parseLine(line, ctx);
      if (!row) continue;
      // Dedup policy (latest-occurrence-by-timestamp wins) lives in the row
      // store's upsert so it is applied uniformly by both the in-memory and
      // SQLite backends — see RowStore.
      this.rowStore.upsert(row);
    }

    this.cursorStore.set(file, { offset: persistOffset, size, mtimeMs });
  }
}

/** Yield every `*.jsonl` path under `dir`, recursively. */
export function* walkJsonl(dir: string): Generator<string> {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      yield* walkJsonl(full);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      yield full;
    }
  }
}

/**
 * The dash-encoded top-level project directory name for a file, used only as
 * the project fallback when an entry has no `cwd`.
 */
function projectDirName(file: string, root: string): string {
  let rel = file.startsWith(root) ? file.slice(root.length) : file;
  rel = rel.replace(/^\/+/, "");
  const seg = rel.split("/")[0];
  return seg || root;
}
