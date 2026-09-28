/**
 * Which commit this process is running. Read ONCE at `serve` boot: the modules
 * loaded then, so a later `git pull` without a restart shows as a sha that
 * differs from `git rev-parse HEAD`. Leaf module — no imports from `src/`.
 */
export interface BuildInfo {
  /** Full HEAD sha (40 hex, or 64 in a SHA-256 repo); null when HEAD resolves to no commit or git is unavailable. */
  sha: string | null;
  /** Tracked files differ from HEAD (untracked files ignored); null when unknown. */
  dirty: boolean | null;
}

function git(repoDir: string, args: string[]): string | null {
  try {
    // --no-optional-locks: `status` must not refresh .git/index (index.lock)
    // in a checkout other sessions are committing to.
    const r = Bun.spawnSync(["git", "--no-optional-locks", "-C", repoDir, ...args], {
      stdout: "pipe",
      stderr: "ignore",
    });
    return r.exitCode === 0 ? r.stdout.toString() : null;
  } catch {
    return null; // git not on PATH
  }
}

export function readBuildInfo(repoDir: string): BuildInfo {
  const head = git(repoDir, ["rev-parse", "HEAD"])?.trim() ?? null;
  const sha = head !== null && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(head) ? head : null;
  const status = git(repoDir, ["status", "--porcelain", "--untracked-files=no"]);
  const dirty = status === null ? null : status.trim() !== "";
  return { sha, dirty };
}

/** The serve banner's commit line. */
export function serveCommitLine(build: BuildInfo): string {
  // `status` answering while `rev-parse HEAD` failed: an unborn repo or an orphan branch.
  if (build.sha === null && build.dirty !== null) return "Serving commit unknown (HEAD has no commit)";
  if (build.sha === null) return "Serving commit unknown (git unavailable or not a checkout)";
  const state = build.dirty === null ? " (dirty state unknown)" : build.dirty ? " (uncommitted changes)" : "";
  return `Serving commit ${build.sha.slice(0, 12)}${state}`;
}
