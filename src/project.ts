// Project attribution: turn a per-entry `cwd` into a canonical project root.
//
// Per PLAN.md B1, the dash-encoded transcript directory name is lossy and
// provably misattributes, so we group by `cwd` instead. But raw `cwd` values
// are noisy: git worktrees live under `<root>/.claude/worktrees/<agent-id>`,
// and subdirectories (e.g. `<root>/deploy/mac-mini`) would each become a bogus
// separate project. We normalize both to the nearest ancestor that is a real
// project root before grouping.
//
// "Project root" detection is injected via `isProjectRoot` so it is testable
// without touching the filesystem. The default (see scan.ts) treats a directory
// containing a `.git` entry as a root.

import { existsSync } from "node:fs";

export type IsProjectRoot = (path: string) => boolean;

/** Default predicate: a directory is a project root if it contains `.git`. */
export const gitProjectRoot: IsProjectRoot = (path: string) =>
  existsSync(`${path}/.git`);

const WORKTREE_RE = /^(.*)\/\.claude\/worktrees\/[^/]+(?:\/.*)?$/;

/** Strip a trailing slash (but keep a bare "/"). */
function trimSlash(p: string): string {
  return p.length > 1 && p.endsWith("/") ? p.replace(/\/+$/, "") : p;
}

/**
 * Normalize a `cwd` to its canonical project root.
 *
 * 1. Strip any `/.claude/worktrees/<agent-id>[/...]` suffix.
 * 2. Walk up from the (stripped) path and return the nearest ancestor —
 *    including the path itself — that `isProjectRoot` accepts.
 * 3. If no ancestor is a project root, fall back to the stripped path as-is
 *    (so a one-off `cwd` still groups under itself rather than vanishing).
 */
export function normalizeProject(cwd: string, isProjectRoot: IsProjectRoot): string {
  let base = trimSlash(cwd);
  const wt = base.match(WORKTREE_RE);
  if (wt) base = wt[1];
  base = trimSlash(base);

  let cur = base;
  while (cur && cur !== "/") {
    if (isProjectRoot(cur)) return cur;
    const idx = cur.lastIndexOf("/");
    if (idx <= 0) break;
    cur = cur.slice(0, idx);
  }
  return base;
}
