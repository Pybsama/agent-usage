// Project attribution: turn a per-entry `cwd` into a canonical project root.
//
// The dash-encoded transcript directory name is lossy and
// provably misattributes, so we group by `cwd` instead. But raw `cwd` values
// are noisy: git worktrees live under `<root>/.claude/worktrees/<agent-id>`,
// and subdirectories (e.g. `<root>/deploy/mac-mini`) would each become a bogus
// separate project. We normalize both to the nearest ancestor that is a real
// project root before grouping.
//
// "Project root" detection is injected via `isProjectRoot` so it is testable
// without touching the filesystem. The default predicate — a directory
// containing a `.git` entry — lives in `projectroot.ts`, and its being ELSEWHERE
// is the point of this file's shape: it is the one thing here that touches the
// filesystem, and this module is reached from the browser bundle (`parse.ts`
// takes `normalizeProject`, `pipeline-ledger.ts` takes `stripWorktree`). A
// single `existsSync` import here put a stubbed `node:fs` into `/app.js`.
//
// So: NOTHING IN THIS FILE MAY IMPORT `node:*`, `bun:sqlite`, OR THE STORE.
// Everything below is string arithmetic on paths and answers only from its
// injected predicate. `test/server.test.ts`'s import-graph guard enforces it.

export type IsProjectRoot = (path: string) => boolean;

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
 * The code `stripWorktree` runs, as text — part of the prepass memo sidecar's
 * derivation key (`startCwdDerivationKey` in `scan.ts`), so changing how a
 * worktree is stripped retires every persisted cwd without anyone bumping a
 * version.
 */
export function stripWorktreeSource(): string {
  return [String(WORKTREE_RE), String(trimSlash), String(stripWorktree)].join("\n");
}

/**
 * Build an `IsProjectRoot` predicate for a REMOTE transcript tree from the set
 * of session START `cwd`s observed in that tree (the first cwd of each
 * transcript file, already worktree-stripped).
 *
 * The default `.git` predicate can't be used on a rsync'd remote tree: those
 * `cwd`s point at the *remote* machine's filesystem, which doesn't exist here,
 * so `existsSync` would answer "no root" for every path and each subdirectory
 * cwd would become its own bogus project. Instead we treat every session start
 * cwd as a project root — the same identity Claude Code itself groups
 * transcripts by. Fed to `normalizeProject`, mid-session `cd` cwds fold up
 * onto the NEAREST enclosing start cwd, so a stray session launched from a
 * shallow directory (e.g. the home dir) claims only its own entries instead of
 * swallowing every project beneath it. A session deliberately started in a
 * subdirectory of a repo stays its own bucket — matching how Claude Code files
 * its transcripts.
 */
export function remoteProjectRoot(startCwds: Set<string>): IsProjectRoot {
  return (path: string) => startCwds.has(path);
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
