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
  if (!dir || !existsSync(dir)) return [];
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => PLAN_FILE_RE.test(f));
  } catch {
    return [];
  }
  const bySlug = new Map<string, PlanRecord>();
  for (const file of files) {
    const rec = readPlanFile(dir, file);
    if (!rec) continue;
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
 */
export function readPlanFile(dir: string, file: string): PlanRecord | null {
  const path = join(dir, file);
  try {
    const raw = readFileSync(path, "utf8");
    const mtime = statSync(path).mtime.toISOString();
    return parsePlanFile(file, raw, mtime);
  } catch {
    return null;
  }
}
