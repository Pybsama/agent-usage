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
 * Strip a `/.claude/worktrees/<agent-id>[/...]` suffix (and any trailing slash)
 * from a cwd, leaving the underlying project directory. A no-op for cwds that
 * aren't inside a worktree. Used both by `normalizeProject` and by the remote
 * cwd-set collection so worktree copies collapse onto their real root.
 */
export function stripWorktree(cwd: string): string {
  let base = trimSlash(cwd);
  const wt = base.match(WORKTREE_RE);
  if (wt) base = wt[1]!;
  return trimSlash(base);
}

/**
 * Build an `IsProjectRoot` predicate for a REMOTE transcript tree from the set
 * of `cwd`s observed in that tree (each already worktree-stripped).
 *
 * The default `.git` predicate can't be used on a rsync'd remote tree: those
 * `cwd`s point at the *remote* machine's filesystem, which doesn't exist here,
 * so `existsSync` would answer "no root" for every path and each subdirectory
 * cwd would become its own bogus project. Instead we derive roots purely from
 * the data: a cwd is a project root iff **no proper ancestor cwd is also
 * present** in the tree. Fed to `normalizeProject`, this maps every
 * subdirectory/worktree cwd up onto the nearest such root, mirroring what the
 * `.git` walk does locally. Keep-it-simple tradeoff: if some very shallow path
 * happens to appear as a cwd, everything beneath it collapses onto it — honest
 * and rare (documented in the README).
 */
export function remoteProjectRoot(cwds: Set<string>): IsProjectRoot {
  return (path: string) => {
    if (!cwds.has(path)) return false;
    let cur = path;
    while (true) {
      const idx = cur.lastIndexOf("/");
      if (idx <= 0) break;
      cur = cur.slice(0, idx);
      if (cwds.has(cur)) return false; // a proper ancestor is also a cwd
    }
    return true;
  };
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
  const base = stripWorktree(cwd);

  let cur = base;
  while (cur && cur !== "/") {
    if (isProjectRoot(cur)) return cur;
    const idx = cur.lastIndexOf("/");
    if (idx <= 0) break;
    cur = cur.slice(0, idx);
  }
  return base;
}
