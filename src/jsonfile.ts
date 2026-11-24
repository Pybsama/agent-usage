// Crash-safe JSON file writes, shared by the small state files this dashboard
// keeps outside SQLite (`calibrate.ts`, `weeklygauge.ts`, `weeklyreset.ts`).
//
// Extracted rather than copied: the routine below is subtle in three separate
// ways (see the comment on `writeJsonAtomic`), and this repo had already grown
// two hand-rolled variants of it.

import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * Write `value` as JSON to `path` (creating the parent dir), pretty-printed
 * unless `indent` is 0 — the prepass memo sidecar is ~7.7 MB and nobody reads it.
 *
 * TEMP + RENAME, not a plain write. A truncating `writeFileSync` is visible to
 * readers in its half-written state, and these files have readers that hit them
 * at arbitrary moments: the calibration history is read on EVERY `/api/limits`
 * request, and the gauge record is re-read before every append. A torn read is
 * survivable — each loader falls back to an empty value — but "survivable"
 * there means silently losing the file's contribution, and for both of these
 * files the contribution is data nothing can recompute. `rename(2)` is atomic
 * within a filesystem, so a reader sees either the old file or the new one and
 * never a prefix of the new one.
 *
 * The temp lives in the SAME DIRECTORY as the target, which is what makes the
 * rename atomic rather than a cross-device copy that EXDEVs. It is named off the
 * target and the pid so two writers cannot collide on it, and is cleaned up on a
 * failed write so a full disk does not leave litter next to the real file.
 *
 * AND IT IS fsync'ed BEFORE THE RENAME. Atomicity and durability are different
 * properties: `rename(2)` guarantees a reader never sees a prefix, but it says
 * nothing about the temp's CONTENTS having reached the disk. On a power loss
 * between the write and the flush, macOS can replay the metadata (the rename)
 * over data that never landed — and what the reader then finds at `path` is a
 * zero-length file. Which is precisely the silent fallback this function's whole
 * design is arguing against, arrived at by the other door.
 */
export function writeJsonAtomic(path: string, value: unknown, indent = 2): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(path)}.${process.pid}.tmp`);
  try {
    const fd = openSync(tmp, "w");
    try {
      writeFileSync(fd, JSON.stringify(value, null, indent) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // Never written, or already renamed into place — nothing to clean up.
    }
    throw e;
  }
}
