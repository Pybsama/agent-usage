// The mimir plan DIRECTORY reader — the `node:fs` half of the plan join.
//
// It exists as its own module for one reason: `src/plans.ts` is imported by the
// browser bundle (via `liveview.ts`/a future `plansview.ts`) and therefore may
// not import `node:*`. A module that owns a plan-FILE parse cannot meet that bar,
// so the split is structural: text parsing lives in `plans.ts`, and reading a
// directory of files lives here.
//
// ABSENCE IS NOT AN ERROR. `planDir` is a per-host fact — mimir is on the mini,
// macpro is producer-only — so an unconfigured or missing directory turns the
// plan surfaces OFF and returns an empty list. It never throws: a wrong answer is
// worse than no page, and a crashed ingest tick is worse than both.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parsePlanFile, type PlanRecord } from "./plans";

/** Files this reader considers plans: `*.md` and `*.mdx`, non-recursive. */
const PLAN_FILE_RE = /\.mdx?$/;

/**
 * The directory's OWN index page, which is not one of the plans it indexes.
 *
 * `plans/index.md` is mimir's generated table of contents (`build-plans-index.ts`
 * writes it). It rendered as a plan row — titled "Plans", no `plan_status`, no
 * legs, permanently in the backlog — and added one to both the PLANS and BACKLOG
 * tiles. It can never be anything else: `isJoinableSlug` (`src/plans.ts`) refuses
 * `index` by the >= 3-parts rule, and for good reason — as a bare substring it
 * matched 1,038 sessions.
 *
 * BY BASENAME, NOT BY SLUG LENGTH. `yggdrasil-roadmap` is also unjoinable and is
 * a real plan file that must stay a row: the thing being excluded here is the
 * directory's own furniture, not every short slug.
 */
const INDEX_FILE_RE = /^index\.mdx?$/i;

/**
 * Read every plan file in a mimir `plans/` directory.
 *
 * Returns `[]` for a missing/unreadable directory, and skips an unreadable file
 * rather than failing the batch — one bad file must not take the whole surface
 * down. Sorted by slug so the output is stable across filesystems (`readdirSync`
 * order is not, and directory order deciding an attribution is exactly the defect
 * the title signal's longest-match rule was written to remove).
 *
 * ONE ROW PER SLUG. The slug is the join key and it drops the extension, so a plan
 * renamed `.md` -> `.mdx` with the old file left behind produced TWO `PlanRow`s
 * for one plan — and, worse, was counted twice on the match side, doubling every
 * reference count folded into it. `.mdx` wins: it is mimir's default and the newer
 * spelling of the two.
 */
export function readPlanDir(dir: string | null | undefined): PlanRecord[] {
  return new PlanDirCache().read(dir);
}

/**
 * `readPlanDir` with the file parses kept between calls, keyed on mtime — the
 * shape the ingest tick needs.
 *
 * The plan surfaces re-read the directory once a MINUTE for as long as the
 * dashboard runs, and a plan file changes perhaps twice a day: parsing all 177
 * of them every tick is ~5-30 ms of work to produce the same records again.
 * `readdir` + one `stat` per file is what stays (a directory listing is the only
 * way to see a NEW plan, and mtime is the only way to see an edited one); the
 * `readFile` and the slate parse are what the cache removes.
 *
 * MTIME, NOT SIZE-AND-MTIME. Two writes inside one filesystem timestamp tick
 * would be invisible — APFS timestamps are nanosecond-resolution, so that window
 * is not one an editor can hit, and the cost of being wrong is a stale plan
 * TITLE for one minute.
 *
 * The cache is pruned to what the directory currently holds on every read, so a
 * deleted plan does not keep its parse alive for the life of the process.
 */
export class PlanDirCache {
  private byPath = new Map<string, { mtimeMs: number; rec: PlanRecord }>();

  read(dir: string | null | undefined): PlanRecord[] {
    if (!dir || !existsSync(dir)) {
      this.byPath.clear();
      return [];
    }
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => PLAN_FILE_RE.test(f) && !INDEX_FILE_RE.test(f));
    } catch {
      // AN UNREADABLE DIRECTORY IS THE MISSING ONE, cache and all. A permissions
      // change or an unmounted volume leaves `existsSync` true and `readdir`
      // throwing, and this used to return `[]` while KEEPING the parses — the one
      // exit of the two that did. Nothing downstream can tell the two states
      // apart (both are "no plans"), so holding a directory's worth of records
      // for a directory we can no longer list is memory with no reader.
      this.byPath.clear();
      return [];
    }
    const seen = new Set<string>();
    const recs: PlanRecord[] = [];
    for (const file of files) {
      const path = join(dir, file);
      seen.add(path);
      let mtimeMs: number | null = null;
      try {
        mtimeMs = statSync(path).mtimeMs;
      } catch {
        // Unreadable now — fall through to `readPlanFile`, which answers null and
        // drops the file rather than failing the batch.
      }
      const hit = mtimeMs === null ? undefined : this.byPath.get(path);
      if (hit && hit.mtimeMs === mtimeMs) {
        recs.push(hit.rec);
        continue;
      }
      // ONE STAT PER MISS, not two: the mtime just taken is handed to the parse
      // so the cache key and the record's `mtimeIso` come from the same syscall.
      // Two stats were also two sources of truth — a write landing between them
      // keyed the new parse to the OLDER timestamp, which is a stale record that
      // never expires.
      const rec = readPlanFile(dir, file, mtimeMs ?? undefined);
      if (!rec) continue;
      if (mtimeMs !== null) this.byPath.set(path, { mtimeMs, rec });
      recs.push(rec);
    }
    for (const path of [...this.byPath.keys()]) if (!seen.has(path)) this.byPath.delete(path);
    return dedupeBySlug(recs);
  }
}

/**
 * ONE ROW PER SLUG — see `readPlanDir`. `.mdx` wins a duplicate, and the result
 * is sorted by slug so it does not depend on `readdirSync` order.
 */
function dedupeBySlug(recs: readonly PlanRecord[]): PlanRecord[] {
  const bySlug = new Map<string, PlanRecord>();
  for (const rec of recs) {
    const prev = bySlug.get(rec.slug);
    if (!prev || (!prev.relPath.endsWith(".mdx") && rec.relPath.endsWith(".mdx"))) {
      bySlug.set(rec.slug, rec);
    }
  }
  return [...bySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug));
}

/**
 * Read one plan file, or null if it cannot be read.
 *
 * `mtime` is carried on the record because PR 2 keys its slate cache on it: the
 * live strip reads ONE plan file per session and must not re-read the directory
 * on a 10-second poll.
 *
 * `mtimeMs` IS PASSED BY THE CACHE, which has already stat-ed the file to decide
 * this parse was needed — see `PlanDirCache.read`. Omitted (the one-shot
 * `readPlanDir` path), it stats for itself.
 */
export function readPlanFile(dir: string, file: string, mtimeMs?: number): PlanRecord | null {
  const path = join(dir, file);
  try {
    const raw = readFileSync(path, "utf8");
    const mtime = new Date(mtimeMs ?? statSync(path).mtimeMs).toISOString();
    return parsePlanFile(file, raw, mtime);
  } catch {
    return null;
  }
}
