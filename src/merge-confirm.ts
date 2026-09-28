// Confirming a composed squash message against the repo's own git history —
// the one part of the shipping-pipeline ledger that cannot be a query.
//
// WHY IT IS NEEDED. In the pbcopy flow the session composes the squash message
// onto the clipboard and the merge itself happens in the GitHub UI, leaving no
// trace in any transcript. `squash-composed` on its own therefore cannot tell an
// abandoned PR from one that landed, and the ledger refuses to guess: without a
// row in `merge_confirm` such a merge renders "composed, unconfirmed" and never
// as a merge. This module is what turns some of those into confirmations, by
// reading `git log` in the audited checkout and looking for the subject.
//
// WHY IT IS A REFRESH AND NOT A ROUTE. Shelling out to git is slow, unbounded in
// the number of repos, and pointless to repeat per request. The refresher below
// owns its own rate limit and its own in-flight guard, so the CLI can await it
// and the serve process's ingest tick fires it (`refreshFromServe`, v15)
// without ever making an HTTP request wait for git. That is why the interval lives HERE and not at the call
// site: two call sites with two intervals is two rate limits.
//
// WHAT IT DELIBERATELY DOES NOT DO. It never runs `git fetch`. Fetching is a
// network operation with credentials, run against repos this process does not
// own, from a dashboard that is supposed to be read-only about the world; an
// operator runs it (see docs/architecture.md) and the report carries the
// staleness caveat so a missing confirmation is never read as "not merged".

import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { SQUASH_SUBJECT_RE } from "./pipeline-markers";
import { PIPELINE_MAX_DAYS, repoAliasMap, type LedgerConfirm } from "./pipeline-ledger";

/**
 * Minimum gap between two refreshes of the same refresher.
 *
 * Sized for a trigger that fires far more often than the CLI — it was sized
 * for a page-load trigger that never shipped, and since v15 binds the serve
 * process's ingest tick (`refreshFromServe`), which runs every few minutes.
 * A `git log` per repo per tick would be needless load on the audited
 * checkouts. Confirmations do not change on a minute scale — a merge that
 * happened in the UI is in the history for good — so ten minutes is generous.
 */
export const MERGE_CONFIRM_MIN_INTERVAL_MS = 10 * 60_000;

/**
 * Newest commits read per repo. A cap rather than a window, because `--since`
 * alone cannot bound a repo whose history is dense; both are applied.
 */
export const MERGE_CONFIRM_MAX_COMMITS = 2000;

/** Per-repo timeout for one `git log`. A hung git must not hold the refresh. */
export const MERGE_CONFIRM_GIT_TIMEOUT_MS = 15_000;

/**
 * The caveat that rides with every report. Stated as a constant so the CLI, the
 * API route and the docs cannot drift into three different phrasings of it.
 */
export const MERGE_CONFIRM_STALE_CAVEAT =
  "Confirmations are read from the LOCAL checkout without fetching; a PR merged " +
  "in the GitHub UI stays unconfirmed here until someone runs `git fetch` (or " +
  "pulls) in that repo.";

/** Why one repo produced no confirmations. Absent means the scrape ran. */
export type MergeConfirmSkip =
  /** No `repoPaths` entry, and the key is not an absolute path we can use. */
  | "unresolved"
  /** Resolved to a path that is not a git checkout. */
  | "not-a-checkout"
  /** `git log` failed or timed out — the message is carried alongside. */
  | "git-failed"
  /**
   * The scrape ran and the WRITE failed — a locked database, a closed store.
   * Its own state, because "we could not read that repo" and "we read it and
   * could not keep what we found" are different facts about the same missing
   * confirmation, and the second one is not about the repo at all.
   */
  | "sink-failed";

export interface RepoConfirmResult {
  /** The ledger's repo key: an owner/repo coordinate or a checkout path. */
  repo: string;
  path: string | null;
  skipped: MergeConfirmSkip | null;
  /** Commit subjects read. */
  scanned: number;
  /** Subjects that named a PR — the rows written. */
  confirmed: number;
  /** ...of which new or changed since the last scrape (v15 fix round 1). */
  changed: number;
  error?: string;
}

export interface MergeConfirmReport {
  ranAt: string;
  repos: RepoConfirmResult[];
  /**
   * Set when the refresh did NOT run: another one is in flight, or the last one
   * was too recent. Never an error — the caller shows the ledger it already has.
   */
  throttled: "in-flight" | "too-soon" | null;
  /** Set when the whole run failed before any repo was reached. */
  failed?: string;
  caveat: string;
}

/** Where a repo key's checkout is, as configured. */
export type RepoPaths = Record<string, string> | undefined;

/**
 * Resolve a ledger repo key to a checkout on this machine, or null.
 *
 * TWO SOURCES, in order:
 *
 *   1. `repoPaths` in the config, which is the only way to resolve a GitHub
 *      `owner/repo` coordinate (`gh pr merge -R acme-org/acme-platform-e2e`) and
 *      the only way to resolve a path that is right on the machine the transcript
 *      came from and wrong on the machine reading it.
 *   2. The key ITSELF, when it is an absolute path holding a `.git`. The
 *      extractor already normalizes a merge's `cd <abs path> &&` prefix into this
 *      column, so on a single-machine deployment (the common one — 118 of 120
 *      in-window merges name a path, and every one of those paths exists here)
 *      the config would otherwise have to restate what the row already says.
 *
 * `.git` is tested with `existsSync` rather than `statSync().isDirectory()`
 * because a worktree's `.git` is a FILE, and this repo's own campaigns run out
 * of worktrees.
 *
 * Never a relative path and never `~`: both mean "somewhere near whoever is
 * running this", and this process runs under launchd from an unrelated cwd.
 */
export function resolveRepoPath(repo: string, repoPaths: RepoPaths): string | null {
  // `typeof`, not truthiness: `parseConfig` builds `repoPaths` with a null
  // prototype for exactly this reason, but this function is exported and takes a
  // plain `Record`, so a caller that hands it an object literal would otherwise
  // resolve the repo key `"constructor"` to `Object` and then to a path.
  const configured = repoPaths?.[repo];
  if (typeof configured === "string" && configured) {
    return isAbsolute(configured) ? configured : null;
  }
  if (isAbsolute(repo) && existsSync(join(repo, ".git"))) return repo;
  return null;
}

/** One commit, as `readCommits` yields it. */
export interface GitCommit {
  sha: string;
  subject: string;
}

/**
 * `git log` for one checkout, as an ARGV ARRAY through `Bun.spawn` — never a
 * shell string. The repo path comes out of a config file and the date out of a
 * CLI flag, and the precedent in this repo is explicit (see `notify.ts` and
 * `reap-sessions.sh`): a string command would make every one of those an
 * injection point for the sake of no benefit at all.
 *
 * THE DEFAULT BRANCH, not `--all`. "Merged" means "reachable from the branch
 * the PR targeted", and `--all` says only "reachable from some ref this checkout
 * happens to have" — a squash-shaped subject cherry-picked onto a local branch,
 * or a stale remote-tracking ref for a PR that was closed, both confirm a merge
 * that never happened under `--all`.
 *
 * REACHABLE, not `--first-parent`. That narrowing was tried and is wrong here:
 * a squash commit that landed on a side branch which was itself merged later is
 * an ancestor of the default branch but not on its first-parent chain, and
 * mimir#3 (`3ff0461`, a real merge this ledger has to confirm) is exactly that
 * shape — 89 first-parent commits in that window against 113 reachable ones,
 * with the one that matters in the difference.
 *
 * The candidate refs are tried TOGETHER with `--ignore-missing`, which is what
 * makes it one spawn instead of a probe per ref: rev-list drops the names that
 * do not resolve rather than failing, and a checkout with none of them falls
 * through to plain `git log`, i.e. HEAD. `origin/…` first, because a local
 * `main` that has not been pulled is exactly the staleness
 * `MERGE_CONFIRM_STALE_CAVEAT` warns about.
 *
 * `-z`-style framing is done by hand with `%x1f`/`%x1e` because `git log -z`
 * separates RECORDS only, and a subject may contain anything but those two
 * control characters.
 */
export const MERGE_CONFIRM_REFS = [
  "origin/HEAD",
  "origin/main",
  "origin/master",
  "main",
  "master",
] as const;

export type GitRunner = (
  path: string,
  sinceIso: string,
) => Promise<{ ok: boolean; out: string; error?: string }>;

export const spawnGitLog: GitRunner = async (path, sinceIso) => {
  try {
    const proc = Bun.spawn(
      [
        "git",
        // A user's `log.showSignature` would print gpg output into the framed
        // records; the scrape reads subjects, never signatures.
        "-c",
        "log.showSignature=false",
        "-C",
        path,
        "log",
        "--ignore-missing",
        "--no-color",
        "--no-notes",
        `--since=${sinceIso}`,
        `--max-count=${MERGE_CONFIRM_MAX_COMMITS}`,
        "--format=%H%x1f%s%x1e",
        ...MERGE_CONFIRM_REFS,
        // The rev/path separator, with no paths after it: without it a repo
        // holding a FILE called `main` makes the whole invocation ambiguous.
        "--",
      ],
      { stdout: "pipe", stderr: "pipe", stdin: "ignore" },
    );
    const timer = setTimeout(() => proc.kill(), MERGE_CONFIRM_GIT_TIMEOUT_MS);
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    if (code !== 0) return { ok: false, out: "", error: err.trim() || `git exited ${code}` };
    return { ok: true, out };
  } catch (e) {
    return { ok: false, out: "", error: (e as Error).message };
  }
};

/** Split the framed `git log` output back into commits. */
export function parseGitLog(out: string): GitCommit[] {
  const commits: GitCommit[] = [];
  for (const record of out.split("\x1e")) {
    const line = record.replace(/^\n+/, "");
    if (!line) continue;
    const sep = line.indexOf("\x1f");
    if (sep < 0) continue;
    commits.push({ sha: line.slice(0, sep), subject: line.slice(sep + 1) });
  }
  return commits;
}

/**
 * The confirmations one repo's commits carry.
 *
 * The subject shape is `SQUASH_SUBJECT_RE`, imported rather than re-spelled: it
 * is the same rule the extractor used to decide the composition was a squash
 * subject in the first place, and the two ends must agree or a confirmation
 * could never match its composition.
 */
export function confirmationsFrom(
  repo: string,
  commits: GitCommit[],
  nowIso: string,
): LedgerConfirm[] {
  const out: LedgerConfirm[] = [];
  const seen = new Set<number>();
  for (const c of commits) {
    const m = SQUASH_SUBJECT_RE.exec(c.subject);
    if (!m) continue;
    const prNumber = Number(m[1]);
    // Newest wins, and `git log` is newest-first: a PR number that was reused
    // by a force-pushed history keeps the commit that is currently reachable.
    if (seen.has(prNumber)) continue;
    seen.add(prNumber);
    out.push({ project: repo, prNumber, sha: c.sha, subject: c.subject, confirmedAt: nowIso });
  }
  return out;
}

/** What the refresher needs to write what it found. */
export interface ConfirmSink {
  /** False when the row was already there unchanged; void counts as written. */
  upsertMergeConfirm(c: LedgerConfirm): boolean | void;
}

export interface RefreshOptions {
  sink: ConfirmSink;
  /** The repo keys to scrape — `SqliteStore.pipelineRepoKeys(since)`. */
  repos: string[];
  repoPaths: RepoPaths;
  /** Only commits at or after this instant are read. */
  sinceIso: string;
  runGit?: GitRunner;
  now?: () => number;
}

/**
 * A rate-limited, single-flight `merge_confirm` refresher.
 *
 * ONE INSTANCE PER PROCESS is the intent: the CLI makes one for its single run,
 * and the server will make one at startup and hand it to whatever triggers it.
 * State living here rather than at the call sites is what makes "a page load may
 * trigger this" safe — `refresh` returns immediately when one is already
 * running or when the last one was too recent, and never throws.
 */
export class MergeConfirmRefresher {
  private lastRunMs = 0;
  private inFlight: Promise<MergeConfirmReport> | null = null;

  constructor(private readonly minIntervalMs = MERGE_CONFIRM_MIN_INTERVAL_MS) {}

  /** True when a call right now would actually scrape. */
  dueAt(nowMs: number): boolean {
    return !this.inFlight && nowMs - this.lastRunMs >= this.minIntervalMs;
  }

  /**
   * Refresh, or say why it did not. `force` bypasses the interval (the CLI's
   * `--pipeline` run wants its confirmations now) but never the in-flight
   * guard — two concurrent `git log`s over the same repos help nobody.
   */
  async refresh(opts: RefreshOptions, force = false): Promise<MergeConfirmReport> {
    const now = opts.now ?? Date.now;
    const nowMs = now();
    if (this.inFlight) {
      return { ranAt: new Date(nowMs).toISOString(), repos: [], throttled: "in-flight", caveat: MERGE_CONFIRM_STALE_CAVEAT };
    }
    if (!force && nowMs - this.lastRunMs < this.minIntervalMs) {
      return { ranAt: new Date(nowMs).toISOString(), repos: [], throttled: "too-soon", caveat: MERGE_CONFIRM_STALE_CAVEAT };
    }
    this.inFlight = this.run(opts, nowMs);
    let ran = true;
    try {
      return await this.inFlight;
    } catch (e) {
      // "Never throws" is a promise this class makes to a PAGE LOAD, so it has
      // to be true of the whole method and not only of the per-repo work below.
      // (`run` is defended per repo and per upsert, so reaching here means
      // something outside a repo's own scrape failed — the repo list query, or
      // the clock.) A wholly failed run does NOT stamp the rate limit: nothing
      // was scraped, so the next call must be allowed to try.
      ran = false;
      return {
        ranAt: new Date(nowMs).toISOString(),
        repos: [],
        throttled: null,
        failed: (e as Error).message,
        caveat: MERGE_CONFIRM_STALE_CAVEAT,
      };
    } finally {
      if (ran) this.lastRunMs = now();
      this.inFlight = null;
    }
  }

  private async run(opts: RefreshOptions, nowMs: number): Promise<MergeConfirmReport> {
    const runGit = opts.runGit ?? spawnGitLog;
    const ranAt = new Date(nowMs).toISOString();
    const repos: RepoConfirmResult[] = [];
    for (const repo of opts.repos) {
      // Per repo, because one unreadable checkout must not cost the others
      // their confirmations — and because `resolveRepoPath` touches the
      // filesystem, which can throw on a path this process cannot stat.
      let path: string | null;
      try {
        path = resolveRepoPath(repo, opts.repoPaths);
      } catch (e) {
        repos.push({
          repo,
          path: null,
          skipped: "unresolved",
          scanned: 0,
          confirmed: 0,
          changed: 0,
          error: (e as Error).message,
        });
        continue;
      }
      // An unresolvable repo is REPORTED, never skipped silently: its merges
      // stay "composed, unconfirmed", and a reader has to be able to tell that
      // apart from "we looked and it was not there".
      if (!path) {
        repos.push({ repo, path: null, skipped: "unresolved", scanned: 0, confirmed: 0, changed: 0 });
        continue;
      }
      if (!existsSync(join(path, ".git"))) {
        repos.push({ repo, path, skipped: "not-a-checkout", scanned: 0, confirmed: 0, changed: 0 });
        continue;
      }
      const res = await runGit(path, opts.sinceIso);
      if (!res.ok) {
        repos.push({
          repo,
          path,
          skipped: "git-failed",
          scanned: 0,
          confirmed: 0,
          changed: 0,
          ...(res.error ? { error: res.error } : {}),
        });
        continue;
      }
      const commits = parseGitLog(res.out);
      const confirms = confirmationsFrom(repo, commits, ranAt);
      // Per UPSERT, not per repo: a `SQLITE_BUSY` on the tenth row must keep the
      // nine that landed and say how far it got, rather than discarding a whole
      // scrape. This is the failure a page-load trigger would otherwise turn
      // into an unhandled rejection while the ingest tick holds a write lock.
      let written = 0;
      let changed = 0;
      let sinkError: string | undefined;
      for (const c of confirms) {
        try {
          if (opts.sink.upsertMergeConfirm(c) !== false) changed++;
          written++;
        } catch (e) {
          sinkError = (e as Error).message;
          break;
        }
      }
      repos.push({
        repo,
        path,
        skipped: sinkError ? "sink-failed" : null,
        scanned: commits.length,
        confirmed: written,
        changed,
        ...(sinkError ? { error: sinkError } : {}),
      });
    }
    return { ranAt, repos, throttled: null, caveat: MERGE_CONFIRM_STALE_CAVEAT };
  }
}

/** What the serve process hands `refreshFromServe`: the store's two halves. */
export interface ServeConfirmStore extends ConfirmSink {
  pipelineRepoKeys(sinceIso: string, aliases?: ReadonlyMap<string, string>): string[];
}

/**
 * THE SERVE PROCESS'S TRIGGER (v15, round-11 R11-3), called once per ingest
 * tick and returning at once.
 *
 * Until v15 only the CLI called the refresher, and the mini's `merge_confirm`
 * table was last written on 2026-08-07: seven weeks of UI merges and of merges
 * whose result half was lost read `merge-unconfirmed`. The tick is the clock
 * because it is the one the rows move on; the refresher's own interval
 * (`MERGE_CONFIRM_MIN_INTERVAL_MS`) and single-flight guard are what bound it,
 * so a tick that is not due pays one comparison and no query. It never
 * fetches (see the header).
 *
 * NEVER BLOCKS AND NEVER THROWS: the repo-key query runs synchronously on the
 * tick (one indexed read), the `git log`s run on the event loop, and anything
 * that fails lands on `log` rather than on the tick. Returns the in-flight
 * run, or null when it was not due, so a test can await the one it started.
 */
export function refreshFromServe(
  refresher: MergeConfirmRefresher,
  opts: {
    store: ServeConfirmStore;
    repoPaths: RepoPaths;
    nowMs?: number;
    runGit?: GitRunner;
    log?: (line: string) => void;
  },
): Promise<MergeConfirmReport> | null {
  const nowMs = opts.nowMs ?? Date.now();
  if (!refresher.dueAt(nowMs)) return null;
  const log = opts.log ?? ((line: string) => console.log(line));
  const sinceIso = new Date(nowMs - PIPELINE_MAX_DAYS * 86_400_000).toISOString();
  let repos: string[];
  try {
    repos = opts.store.pipelineRepoKeys(sinceIso, repoAliasMap(opts.repoPaths));
  } catch (e) {
    log(`[merge-confirm] repo list failed: ${(e as Error).message}`);
    return null;
  }
  return refresher
    .refresh({
      sink: opts.store,
      repos,
      repoPaths: opts.repoPaths,
      sinceIso,
      ...(opts.runGit ? { runGit: opts.runGit } : {}),
    })
    .then((report) => {
      // A failed run first: it carries no repos, so the quiet rule below
      // swallowed it (fix round 1).
      if (report.failed) {
        log(`[merge-confirm] refresh failed: ${report.failed}`);
        return report;
      }
      // Quiet when nothing is NEW: the tick fires every few minutes, and a
      // line restating every existing confirmation says nothing.
      const changed = report.repos.reduce((n, r) => n + r.changed, 0);
      if (report.throttled || changed === 0) return report;
      const skipped = report.repos.filter((r) => r.skipped).length;
      log(
        `[merge-confirm] ${changed} new or changed confirmation${changed === 1 ? "" : "s"} from ` +
          `${report.repos.length - skipped} of ${report.repos.length} repos` +
          (skipped ? ` (${skipped} skipped)` : ""),
      );
      return report;
    });
}
