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
//
// THE ONE NETWORK READ (v19, round-12 R12-2). A repo with NO checkout on this
// host can never be confirmed from git: the mini checks out no EMPLOYER repo, so
// meadow-api #3523 and meadow-e2e-tests #358 — merged in the GitHub UI —
// stayed "composed, unconfirmed" there for good. For those repos only, and only
// for their unconfirmed PRs, the refresher asks GitHub with `gh pr view <N> -R
// <owner/repo> --json state,mergedAt,mergeCommit,title`: a read of one PR, not a
// fetch into a checkout, bounded per refresh (`MERGE_CONFIRM_GH_MAX_CALLS`) and
// per PR (`MERGE_CONFIRM_GH_RETRY_MS`). A repo WITH a checkout keeps the git
// path and its no-fetch rule unchanged.
//
// THE REMOTE EXPORT (round-12 follow-up). The mini's `gh` is not and will
// not be authorized for example-org SAML SSO (ruled 2026-10-03), so for EMPLOYER repos
// the `gh` path only ever failed. The laptop exports their merged PRs instead
// (`confirm-export.ts`) and the push carries the file here: a repo whose slug
// an export covers is confirmed from it (`source: "remote-gh"`), and an owner
// a FRESH export speaks for (`CONFIRM_EXPORT_COVERAGE_MAX_MS`) is never asked
// of `gh`. `ghOwners` narrows the `gh` path further, by config.

import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { SQUASH_SUBJECT_RE } from "./pipeline-markers";
import { PIPELINE_MAX_DAYS, canonRepoKey, repoAliasMap, type LedgerConfirm } from "./pipeline-ledger";
import {
  exportCoversOwner,
  exportIsStale,
  staleExportCheck,
  formatExportAge,
  type PrHeadRef,
  type RemoteConfirmIndex,
  type RemoteExport,
} from "./confirm-export";

/** One unconfirmed merge the store holds — what the `gh` path may ask about. */
export interface UnconfirmedPr {
  /** The canonical repo key, as `pipelineRepoKeys` spells it. */
  repo: string;
  prNumber: number;
}

/** Per-call timeout for one `gh pr view`. */
export const MERGE_CONFIRM_GH_TIMEOUT_MS = 15_000;

/**
 * `gh pr view` calls per refresh, across every repo. The refresher runs every
 * ten minutes on the serve tick; a window holds a handful of unconfirmed EMPLOYER
 * merges, and the cap keeps a misconfigured one from spending the GitHub rate
 * limit (5,000 an hour) on a backlog.
 */
export const MERGE_CONFIRM_GH_MAX_CALLS = 10;

/**
 * How long a PR that `gh` reported NOT merged (open, closed, or an error) waits
 * before it is asked again — per refresher, in memory. An open PR is the
 * common case and stays open for days.
 */
export const MERGE_CONFIRM_GH_RETRY_MS = 60 * 60_000;

/**
 * The longest a head ask waits after failures (fix round 1): a transient
 * failure holds it `MERGE_CONFIRM_GH_RETRY_MS`, doubling per consecutive
 * failure up to this.
 */
export const HEAD_ASK_BACKOFF_MAX_MS = 24 * 60 * 60_000;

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
  "pulls) in that repo. A repo with no checkout on this host is asked of GitHub " +
  "instead (`gh pr view`), a bounded number of PRs per refresh — or, for an owner a " +
  "remote export speaks for, read from that export as of its push.";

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
  | "sink-failed"
  /**
   * No checkout, so the `gh` path ran (v19), and a call failed — the message
   * is carried alongside. Confirmations from the calls before it are kept.
   */
  | "gh-failed"
  /**
   * No checkout and a slug to ask under, but no `gh` binary on this host (fix
   * round 1). Its own state, because it says nothing about any PR: nothing is
   * held back for an hour, and the next refresh asks again.
   */
  | "gh-not-found"
  /**
   * No checkout, a slug, and PRs to ask about, but the slug's owner is one the
   * `gh` path may not ask: not in `ghConfirmOwners`, or spoken for by a fresh
   * remote export that does not list this repo ("not in any export"). Nothing
   * is asked and nothing is held back; the reason is carried in `error`.
   */
  | "gh-not-allowed";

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
  /**
   * `gh` when the repo has no checkout here and its unconfirmed PRs were asked
   * of GitHub instead (v19); then `scanned` counts the PRs asked and `path` is
   * null. Absent for the git path.
   */
  via?: "gh" | "remote";
  /**
   * The `owner/repo` the `gh` path asked under, or the remote export covered —
   * or, on an `unresolved`/`not-a-checkout` skip, the slug it resolved to with
   * no unconfirmed PR to ask.
   */
  slug?: string;
  /**
   * `via: "remote"`: the remote that pushed the export, when the file's run
   * started, and when this repo's list in it was last fetched. The exporter
   * stamps `listedAt` after each repo's `gh` call, so a repo listed in that run
   * reads at or after `generatedAt`; one whose call failed keeps a previous
   * run's stamp, before it (`listFailing`). `scanned` counts the unconfirmed
   * PRs looked up in it.
   */
  remoteHost?: string;
  generatedAt?: string;
  listedAt?: string;
  /**
   * PRs the `gh` path did not ask this refresh because the call budget
   * (`MERGE_CONFIRM_GH_MAX_CALLS`) ran out first — newest PRs across all repos
   * are asked first (fix round 1). Absent when none were deferred.
   */
  deferred?: number;
}

/**
 * A remote repo whose list in the export predates the run that wrote the file:
 * its `gh` call failed there and the previous list was kept. A file from
 * before per-repo stamps reads `listedAt === generatedAt`, which is listed.
 */
export function listFailing(r: Pick<RepoConfirmResult, "listedAt" | "generatedAt">): boolean {
  return !!r.listedAt && !!r.generatedAt && Date.parse(r.listedAt) < Date.parse(r.generatedAt);
}

/**
 * One line of the CLI's refresh report for one repo. A `gh` repo whose PRs
 * all waited for budget says so, rather than reading "0 confirmations".
 */
export function formatConfirmLine(r: RepoConfirmResult): string {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const deferred = r.deferred ? `${plural(r.deferred, "PR")} deferred (budget)` : "";
  if (r.skipped) {
    // A slug with nothing to ask RESOLVED: `unresolved` here only means no
    // checkout path, so the line says that and names the slug.
    const nothing = r.slug && (r.skipped === "unresolved" || r.skipped === "not-a-checkout");
    const reason = nothing && r.skipped === "unresolved" ? "no checkout here" : r.skipped;
    return (
      `\`${r.repo}\` — ${reason}${r.path ? ` (${r.path})` : ""}${r.error ? `: ${r.error}` : ""}` +
      (nothing ? `; resolves to ${r.slug}, no unconfirmed PR to ask` : "") +
      (deferred ? `; ${deferred}` : "")
    );
  }
  if (r.via === "remote") {
    return (
      `\`${r.repo}\` — ${plural(r.confirmed, "confirmation")} from ${r.remoteHost}'s export ` +
      `(${r.slug} listed ${r.listedAt}` +
      (listFailing(r) ? `, OLDER than the file's ${r.generatedAt}: its gh list keeps failing there` : "") +
      `) for ${plural(r.scanned, "unconfirmed PR")} on ${r.slug} ` +
      `(no checkout here; confirmed by remote export, gh not asked; only PRs ${r.remoteHost}'s gh user ` +
      `authored or merged are exported, so a PR nobody there authored or merged stays unconfirmed here)`
    );
  }
  if (r.via === "gh") {
    if (r.scanned === 0 && deferred) return `\`${r.repo}\` — ${deferred} on ${r.slug} (no checkout here)`;
    return (
      `\`${r.repo}\` — ${plural(r.confirmed, "confirmation")} from ` +
      `${r.scanned} \`gh pr view\` call${r.scanned === 1 ? "" : "s"} on ${r.slug} (no checkout here)` +
      (deferred ? `; ${deferred}` : "")
    );
  }
  return `\`${r.repo}\` — ${plural(r.confirmed, "confirmation")} from ${plural(r.scanned, "commit")} in ${r.path}`;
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
  /**
   * The head-ref half (migration 18): merged PRs of a `ghConfirmOwners` owner
   * asked for their `headRefName`, heads recorded (from those calls and from
   * the confirm calls' answers), and PRs left for a later refresh because the
   * shared budget ran out or the asks stopped early. Absent when no head was
   * wanted.
   */
  heads?: HeadAskReport;
}

/**
 * Why a head ask failed, transiently. `gh-missing`, `auth`, `rate-limit` and
 * `network` are facts about this host: they stop the refresh's head asks and
 * back them all off. `other` holds back that one PR.
 */
export type HeadAskFailure = "gh-missing" | "auth" | "rate-limit" | "network" | "other";

/**
 * The head-ref half of a refresh. `notMerged` counts the definitive noes
 * recorded — `CLOSED` and `NOT_FOUND`, never asked again. `open` counts open
 * PRs' heads recorded new or changed (round 15); an `OPEN` answer is held
 * back like a failure and asked again, and counts in `open` only. Both `gh`
 * halves count the same way (fix round 1). `deferred` counts the
 * PRs left unasked — past the budget, or after an early stop. `failed` counts
 * transient failures by kind; `lastError` is the last one's text. The
 * optional fields are absent when zero.
 */
export interface HeadAskReport {
  asked: number;
  recorded: number;
  deferred: number;
  notMerged?: number;
  open?: number;
  failed?: Partial<Record<HeadAskFailure, number>>;
  lastError?: string;
}

/**
 * What a failed `gh pr view` says: `not-found` (the PR does not exist — a
 * definitive answer) or a transient `HeadAskFailure`. A missing repository is
 * `other`, not `not-found`: gh says the same for a repo the token cannot see.
 */
export function classifyGhFailure(res: { notFound?: boolean; error?: string }): HeadAskFailure | "not-found" {
  if (res.notFound) return "gh-missing";
  const e = res.error ?? "";
  if (/Could not resolve to a PullRequest/i.test(e)) return "not-found";
  if (/rate limit/i.test(e)) return "rate-limit";
  if (/gh auth login|HTTP 401|Bad credentials|authenticat|not logged in/i.test(e)) return "auth";
  if (/error connecting|dial tcp|timed? ?out|TLS|connection (reset|refused)|no such host|network/i.test(e)) return "network";
  return "other";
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

/** Where a repo key's GitHub coordinate is, as configured: `config.repoUrls`. */
export type RepoUrls = Record<string, string> | undefined;

const SLUG_RE = /^[\w.-]+\/[\w.-]+$/;

/**
 * The `owner/repo` a ledger repo key lives under, for the `gh` path — or null.
 *
 * BOTH DIRECTIONS THROUGH THE ALIAS MAP (round-13 R13-2). The key is folded
 * through `repoAliasMap(repoPaths)` first, so a path, a second checkout's path
 * and a slug in any casing all land on one canonical checkout; the answer is
 * then `repoUrls` for the key or that checkout, else a slug key of `repoPaths`
 * that folds onto the same checkout — which is how
 * `"example-org/meadow-muninn": "/Users/rune/source/acme/muninn-cloud"` answers for a
 * checkout this host does not have. A slug that folds onto nothing is its own
 * answer. Never `git remote` here: the repo this is asked about is exactly the
 * one with no checkout to ask (`repo-derive.ts` asked the checkouts there are,
 * and its pairs arrive in `repoPaths`).
 */
export function ghSlugFor(repo: string, repoPaths: RepoPaths, repoUrls: RepoUrls): string | null {
  const aliases = repoAliasMap(repoPaths);
  const target = canonRepoKey(repo, aliases);
  const urlOf = (k: string) => (repoUrls && Object.hasOwn(repoUrls, k) ? repoUrls[k] : undefined);
  for (const k of [repo, target]) {
    const url = urlOf(k);
    if (typeof url === "string" && SLUG_RE.test(url)) return url;
  }
  if (target.startsWith("/")) {
    for (const key of Object.keys(repoPaths ?? {})) {
      if (SLUG_RE.test(key) && canonRepoKey(key, aliases) === target) return key;
    }
  }
  return !repo.startsWith("/") && SLUG_RE.test(repo) ? repo : null;
}

/**
 * `/api/merges`' MERGES-ONLY coordinate map (review 5 finding 7), memoized per
 * repo key. In order: (1) `configured` — `canonicalRepoUrls`, the map the plan
 * page's `planPrUrl` reads; (2) a key that already has the `owner/repo` shape,
 * as itself — BEFORE `ghSlugFor`, which would re-map a `example-org/x` key whose
 * checkout `repoPaths` shares with `RuneLind/x` (a fork's origin, a renamed
 * repo) to that other slug; (3) `ghSlugFor` — the `repoPaths` slug keys, the
 * derived checkouts included — kept only when its owner is in `covered`
 * (compared case-insensitively). A link to somebody else's repository is the
 * worst output an audit surface can have, so a slug `ghSlugFor` derives for
 * an owner nobody covers stays unlinked. Step (2) has no owner check: a literal
 * key is the repo a `gh pr merge -R owner/repo` named, not a derivation, so it
 * links even when that repo does not exist (two failed `nobody/none` probes).
 */
export function mergeCoordinateResolver(opts: {
  configured: ReadonlyMap<string, string>;
  repoPaths: RepoPaths;
  repoUrls: RepoUrls;
  covered: Iterable<string>;
}): (repo: string) => string | null {
  const covered = new Set([...opts.covered].map((o) => o.toLowerCase()));
  const memo = new Map<string, string | null>();
  return (repo) => {
    const hit = memo.get(repo);
    if (hit !== undefined) return hit;
    let out: string | null = null;
    const configured = opts.configured.get(repo);
    if (configured && SLUG_RE.test(configured)) out = configured;
    else if (SLUG_RE.test(repo)) out = repo;
    else {
      const slug = ghSlugFor(repo, opts.repoPaths, opts.repoUrls);
      if (slug && SLUG_RE.test(slug) && covered.has(slug.split("/")[0]!.toLowerCase())) out = slug;
    }
    memo.set(repo, out);
    return out;
  };
}

/**
 * One `gh pr view` answer. `notFound` means no `gh` binary could be found at
 * all — a fact about this host, not about the PR, so the refresher neither
 * holds the PR back for `MERGE_CONFIRM_GH_RETRY_MS` nor asks the next one.
 */
export type GhRunner = (
  slug: string,
  prNumber: number,
) => Promise<{ ok: boolean; out: string; error?: string; notFound?: boolean }>;

/**
 * Where `gh` is looked for after `PATH` (fix round 1). The mini's launchd job
 * runs with launchd's default `PATH=/usr/bin:/bin:/usr/sbin:/sbin`, and
 * Homebrew installs `gh` under `/opt/homebrew/bin` (Apple silicon) or
 * `/usr/local/bin` (Intel), so a bare `"gh"` argv was `Executable not found`
 * on the one host the `gh` path exists for.
 */
export const GH_FALLBACK_PATHS = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"] as const;

/** The `gh` binary: `PATH` first, then `GH_FALLBACK_PATHS`, or null. */
export function resolveGhBinary(
  which: (cmd: string) => string | null = (cmd) => Bun.which(cmd),
  isFile: (path: string) => boolean = existsSync,
): string | null {
  const onPath = which("gh");
  if (onPath) return onPath;
  for (const path of GH_FALLBACK_PATHS) if (isFile(path)) return path;
  return null;
}

/**
 * `gh pr view` for one PR, as an ARGV ARRAY through `Bun.spawn` — never a
 * shell string, for the reason `spawnGitLog` gives. Read-only: `view` changes
 * nothing on GitHub. `gh` is the resolved binary, a parameter so a test can
 * hand it "none".
 */
export async function spawnGhPrView(
  slug: string,
  prNumber: number,
  gh: string | null = resolveGhBinary(),
  timeoutMs: number = MERGE_CONFIRM_GH_TIMEOUT_MS,
): ReturnType<GhRunner> {
  if (!gh) {
    return {
      ok: false,
      out: "",
      notFound: true,
      error: `gh not found on PATH or at ${GH_FALLBACK_PATHS.join(", ")}`,
    };
  }
  try {
    const proc = Bun.spawn(
      [gh, "pr", "view", String(prNumber), "-R", slug, "--json", "state,mergedAt,mergeCommit,title,headRefName"],
      { stdout: "pipe", stderr: "pipe", stdin: "ignore" },
    );
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, timeoutMs);
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    if (timedOut) return { ok: false, out: "", error: `gh timed out after ${timeoutMs / 1000}s` };
    if (code !== 0) return { ok: false, out: "", error: err.trim() || `gh exited ${code}` };
    return { ok: true, out };
  } catch (e) {
    return { ok: false, out: "", error: (e as Error).message };
  }
}

/**
 * The confirmation one `gh pr view` answer carries, or null when the PR is not
 * merged. `subject` is the title in squash-subject shape — the subject GitHub
 * writes for a squash merge unless it was edited — and `source` says so.
 */
export function confirmationFromGh(
  repo: string,
  prNumber: number,
  out: string,
  nowIso: string,
): LedgerConfirm | null {
  let j: any;
  try {
    j = JSON.parse(out);
  } catch {
    return null;
  }
  const oid = j?.mergeCommit?.oid;
  if (j?.state !== "MERGED" || typeof oid !== "string" || !oid || typeof j.mergedAt !== "string") {
    return null;
  }
  const title = typeof j.title === "string" ? j.title.trim() : "";
  return {
    project: repo,
    prNumber,
    sha: oid,
    subject: `${title} (#${prNumber})`,
    confirmedAt: nowIso,
    source: "gh",
  };
}

/**
 * What one `gh pr view` answer says about a landed PR's head: the head of a
 * MERGED PR, the state GitHub names when not MERGED (`CLOSED`, `OPEN`), or
 * null for an answer that is neither (unparseable, or MERGED with no head).
 */
export function headAnswerFromGh(
  slug: string,
  prNumber: number,
  out: string,
): PrHeadRef | { state: string } | null {
  const head = headRefFromGh(slug, prNumber, out);
  if (head) return head;
  let j: any;
  try {
    j = JSON.parse(out);
  } catch {
    return null;
  }
  return typeof j?.state === "string" && j.state && j.state !== "MERGED" ? { state: j.state } : null;
}

/**
 * The head branch one `gh pr view` answer records for an OPEN PR (round 15),
 * `mergedAt` null, or null when the answer is not OPEN with a head.
 */
export function openHeadFromGh(slug: string, prNumber: number, out: string): PrHeadRef | null {
  let j: any;
  try {
    j = JSON.parse(out);
  } catch {
    return null;
  }
  const head = j?.headRefName;
  if (j?.state !== "OPEN" || typeof head !== "string" || !head) return null;
  return { repo: slug, prNumber, headRef: head, mergedAt: null };
}

/**
 * The head branch one `gh pr view` answer records for a MERGED PR, keyed by
 * `slug` as the confirm export keys its heads, or null (migration 18).
 */
export function headRefFromGh(slug: string, prNumber: number, out: string): PrHeadRef | null {
  let j: any;
  try {
    j = JSON.parse(out);
  } catch {
    return null;
  }
  const head = j?.headRefName;
  if (j?.state !== "MERGED" || typeof head !== "string" || !head || typeof j.mergedAt !== "string") return null;
  return { repo: slug, prNumber, headRef: head, mergedAt: j.mergedAt };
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
  /** Record a merged PR's head (`pr_head_ref`); absent, no head is asked. */
  upsertPrHeadRef?(h: PrHeadRef): boolean | void;
  /** Record GitHub's definitive no for a head ask, so it is never asked again. */
  upsertPrHeadMiss?(m: { repo: string; prNumber: number; state: string }): boolean | void;
  /** Record an OPEN PR's head (round 15); absent, open heads are not kept. */
  upsertPrHeadOpen?(h: { repo: string; prNumber: number; headRef: string }): boolean | void;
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
  /** `config.repoUrls`, for `ghSlugFor` (v19). */
  repoUrls?: RepoUrls;
  /**
   * The unconfirmed merges — `SqliteStore.pipelineUnconfirmedPrs(since)`,
   * newest first. The `gh` path asks about these and nothing else; absent,
   * it does not run.
   */
  unconfirmed?: UnconfirmedPr[];
  runGh?: GhRunner;
  /** Whether a path is a git checkout — `existsSync(<path>/.git)` unless a test says otherwise. */
  isCheckout?: (path: string) => boolean;
  /**
   * The pushed exports (`readRemoteConfirmExports`). A no-checkout repo
   * whose slug one covers is confirmed from it; an owner one speaks for is
   * never asked of `gh`.
   */
  remoteExports?: RemoteConfirmIndex;
  /**
   * `config.ghConfirmOwners`: the slug owners the `gh` path may ask,
   * case-insensitively. Absent, any owner no remote export speaks for.
   */
  ghOwners?: readonly string[];
  /**
   * The merges that LANDED (`SqliteStore.pipelineMergedPrs`), newest first:
   * a landed PR of an owner `ghOwners` names that `knownHeads` does not hold
   * is asked for its `headRefName` with the budget the confirm calls left
   * (migration 18). Git-confirmed PRs included: a checkout's log carries no
   * head. `knownHeads` holds every PR already answered (`answeredHeadAsks`):
   * a stored head, `CLOSED` or `NOT_FOUND` — none is asked again. An `OPEN`
   * answer and a transient failure are asked again after a hold.
   */
  merged?: UnconfirmedPr[];
  knownHeads?: readonly { repo: string; prNumber: number }[];
  /**
   * Every stored `OPEN` head row, by GitHub slug (`SqliteStore.openHeadAsks`,
   * fix round 1): asked by the head half after the landed backlog, whether
   * or not the PR is still in `merged`/`unconfirmed`, so one closed or gone
   * past the 90-day window loses its open head.
   */
  openHeads?: readonly { repo: string; prNumber: number }[];
}

/**
 * Why the `gh` path may not ask about `slug`, or null when it may. A fresh
 * export's owner first: that is the ruling, and it holds whatever the allowlist
 * says. A STALE export (`CONFIRM_EXPORT_COVERAGE_MAX_MS`) no longer covers its
 * owners — the laptop may have stopped exporting for good — so only the
 * allowlist can deny `gh` then.
 */
export function ghNotAllowedReason(
  slug: string,
  remote: RemoteConfirmIndex | undefined,
  ghOwners: readonly string[] | undefined,
  nowMs: number = Date.now(),
): string | null {
  const owner = slug.split("/")[0]!.toLowerCase();
  const covering = exportCoversOwner(remote, owner, nowMs);
  if (covering) {
    return (
      `${slug} is not in any export: owner ${owner} is confirmed by ${covering.host}'s remote export, ` +
      `which does not list it (add it to that machine's repoPaths or confirmExportRepos)`
    );
  }
  if (ghOwners && !ghOwners.some((o) => o.toLowerCase() === owner)) {
    return `owner ${owner} is not in ghConfirmOwners`;
  }
  return null;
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
  /** `slug#N` → when `gh` last said it is not merged — see `MERGE_CONFIRM_GH_RETRY_MS`. */
  private readonly ghAskedMs = new Map<string, number>();
  /**
   * Head asks held back after a transient failure, `slug#N` → consecutive
   * failures and until when; `*` holds them all (a host-wide failure).
   */
  private readonly headHold = new Map<string, { failures: number; untilMs: number }>();
  /**
   * Head asks answered `CLOSED` or `NOT_FOUND` by this refresher: not asked
   * again in this process, whether or not the sink stored the row.
   */
  private readonly headAnswered = new Set<string>();
  /** Export host → whether it was past the coverage limit when last seen. */
  private readonly exportStale = new Map<string, boolean>();

  /**
   * The log lines a serve tick owes for the exports' ages: one when an export
   * crosses `CONFIRM_EXPORT_COVERAGE_MAX_MS` (or is first seen past it), one
   * when it is fresh again — never one per tick.
   */
  noteExportAges(index: RemoteConfirmIndex | undefined, nowMs: number): string[] {
    const lines: string[] = [];
    for (const e of index?.exports ?? []) {
      const stale = exportIsStale(e, nowMs);
      const was = this.exportStale.get(e.host);
      this.exportStale.set(e.host, stale);
      if (stale && was !== true) {
        lines.push(
          `[merge-confirm] WARN ${e.host}'s confirm export is ${formatExportAge(e, nowMs)} old ` +
            `(generated ${e.generatedAt}): owners ${e.owners.join(", ")} no longer count as covered; ` +
            staleExportCheck(e.host),
        );
      } else if (!stale && was === true) {
        lines.push(`[merge-confirm] ${e.host}'s confirm export is fresh again (generated ${e.generatedAt})`);
      }
    }
    return lines;
  }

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
    const isCheckout = opts.isCheckout ?? ((p: string) => existsSync(join(p, ".git")));
    const ranAt = new Date(nowMs).toISOString();
    const repos: RepoConfirmResult[] = [];
    // NO CHECKOUT HERE: the repo's unconfirmed PRs are asked of GitHub instead,
    // or the skip is reported as through v18 when there is no slug or nothing
    // to ask. The repos are collected first and asked AFTER the loop, newest PR
    // first across every repo (fix round 1): the budget used to be spent in
    // repo-key order, so a backlog in an early key starved a fresh merge in a
    // later one.
    const ghRepos = new Map<string, RepoConfirmResult>();
    const viaGh = (repo: string, path: string | null, skipped: MergeConfirmSkip) => {
      const slug = ghSlugFor(repo, opts.repoPaths, opts.repoUrls);
      const remote = slug ? opts.remoteExports?.bySlug.get(slug.toLowerCase()) : undefined;
      if (slug && remote) {
        repos.push(fromRemote(opts, repo, slug, remote));
        return;
      }
      const hasPrs = (opts.unconfirmed ?? []).some((u) => u.repo === repo);
      if (!slug || !hasPrs) {
        // A slug with nothing to ask still RESOLVED (round-13 R13-2): the line
        // names it, where muninn-cloud used to read as plain "unresolved".
        repos.push({ repo, path, skipped, scanned: 0, confirmed: 0, changed: 0, ...(slug ? { slug } : {}) });
        return;
      }
      const notAllowed = ghNotAllowedReason(slug, opts.remoteExports, opts.ghOwners, nowMs);
      if (notAllowed) {
        repos.push({ repo, path, skipped: "gh-not-allowed", scanned: 0, confirmed: 0, changed: 0, slug, error: notAllowed });
        return;
      }
      const result: RepoConfirmResult = {
        repo,
        path: null,
        skipped: null,
        scanned: 0,
        confirmed: 0,
        changed: 0,
        via: "gh",
        slug,
      };
      repos.push(result);
      ghRepos.set(repo, result);
    };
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
        viaGh(repo, null, "unresolved");
        continue;
      }
      if (!isCheckout(path)) {
        viaGh(repo, path, "not-a-checkout");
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
    const heads: HeadAskReport = { asked: 0, recorded: 0, deferred: 0 };
    let budget = MERGE_CONFIRM_GH_MAX_CALLS;
    if (ghRepos.size) budget = await this.askGh(opts, ghRepos, nowMs, ranAt, heads);
    if (
      (opts.merged?.length || opts.unconfirmed?.length || opts.openHeads?.length) &&
      opts.sink.upsertPrHeadRef &&
      opts.ghOwners?.length
    ) {
      await this.askHeads(opts, nowMs, budget, heads, new Set(ghRepos.keys()));
    }
    return {
      ranAt,
      repos,
      throttled: null,
      caveat: MERGE_CONFIRM_STALE_CAVEAT,
      ...(heads.asked || heads.recorded || heads.deferred || heads.notMerged || heads.open || heads.failed ? { heads } : {}),
    };
  }

  /**
   * The `gh` half of a refresh: `opts.unconfirmed` is newest first, so the
   * budget goes to the newest PRs whichever repo they are in, and what it
   * does not reach is counted on its repo as `deferred`.
   */
  private async askGh(
    opts: RefreshOptions,
    ghRepos: Map<string, RepoConfirmResult>,
    nowMs: number,
    ranAt: string,
    heads: { recorded: number; open?: number; notMerged?: number },
  ): Promise<number> {
    const runGh = opts.runGh ?? spawnGhPrView;
    let budget = MERGE_CONFIRM_GH_MAX_CALLS;
    let notFound: string | null = null;
    for (const { repo, prNumber: pr } of opts.unconfirmed ?? []) {
      const result = ghRepos.get(repo);
      // A repo whose write failed asks nothing more: the sink is the problem.
      if (!result || result.skipped === "sink-failed") continue;
      const k = `${result.slug}#${pr}`;
      const asked = this.ghAskedMs.get(k);
      if (asked !== undefined && nowMs - asked < MERGE_CONFIRM_GH_RETRY_MS) continue;
      if (notFound !== null) {
        result.skipped = "gh-not-found";
        result.error = notFound;
        continue;
      }
      if (budget <= 0) {
        result.deferred = (result.deferred ?? 0) + 1;
        continue;
      }
      budget--;
      const res = await runGh(result.slug!, pr);
      if (!res.ok && res.notFound) {
        // No binary: says nothing about this PR, so it is not held back, and
        // no other PR is asked either.
        notFound = res.error ?? "gh not found";
        result.skipped = "gh-not-found";
        result.error = notFound;
        continue;
      }
      result.scanned++;
      // The same answer names the head: recorded at no extra call, for an
      // owner `ghConfirmOwners` lists only.
      const owner = result.slug!.split("/")[0]!.toLowerCase();
      const headOwner = opts.ghOwners?.some((o) => o.toLowerCase() === owner) ?? false;
      const miss = (state: string) => {
        // Counted per answer, as the head half counts it.
        heads.notMerged = (heads.notMerged ?? 0) + 1;
        try {
          opts.sink.upsertPrHeadMiss?.({ repo: result.slug!, prNumber: pr, state });
        } catch {
          // A by-product, as below.
        }
      };
      if (!res.ok) {
        this.ghAskedMs.set(k, nowMs);
        result.skipped = "gh-failed";
        result.error = res.error ?? "gh failed";
        // A PR GitHub cannot find drops any open head (fix round 1), as the
        // head half's NOT_FOUND does.
        if (headOwner && opts.sink.upsertPrHeadMiss && classifyGhFailure(res) === "not-found") miss("NOT_FOUND");
        continue;
      }
      const c = confirmationFromGh(repo, pr, res.out, ranAt);
      if (!c) {
        this.ghAskedMs.set(k, nowMs);
        // An OPEN PR's head (round 15): an unconfirmed PR is asked again every
        // `MERGE_CONFIRM_GH_RETRY_MS`, so the row lives until it merges.
        const open = headOwner && opts.sink.upsertPrHeadOpen ? openHeadFromGh(result.slug!, pr, res.out) : null;
        const answer = open ? null : headOwner ? headAnswerFromGh(result.slug!, pr, res.out) : null;
        try {
          if (open && opts.sink.upsertPrHeadOpen!(open) !== false) heads.open = (heads.open ?? 0) + 1;
        } catch {
          // A by-product, as below.
        }
        // A PR closed unmerged drops the open head an earlier ask recorded.
        if (answer && "state" in answer && answer.state === "CLOSED" && opts.sink.upsertPrHeadMiss) miss("CLOSED");
        continue;
      }
      const head = opts.sink.upsertPrHeadRef && headOwner ? headRefFromGh(result.slug!, pr, res.out) : null;
      if (head) {
        try {
          if (opts.sink.upsertPrHeadRef!(head) !== false) heads.recorded++;
        } catch {
          // The head is a by-product; the confirmation below still lands.
        }
      }
      try {
        if (opts.sink.upsertMergeConfirm(c) !== false) result.changed++;
        result.confirmed++;
      } catch (e) {
        result.skipped = "sink-failed";
        result.error = (e as Error).message;
      }
    }
    return budget;
  }

  /**
   * The head-ref half (migration 18): each landed PR of an owner `ghOwners`
   * names, whose slug resolves, that no export speaks for and that GitHub has
   * not answered (`knownHeads`), asked once with `gh pr view` — newest first,
   * one ask per slug and PR, within what is left of the refresh's budget.
   *
   * A head is recorded; a definitive no (`CLOSED`, a PR GitHub cannot find)
   * is recorded too (`upsertPrHeadMiss`), so neither is asked again. A
   * transient failure backs off from `MERGE_CONFIRM_GH_RETRY_MS`, doubling per
   * consecutive failure up to `HEAD_ASK_BACKOFF_MAX_MS` — for every PR when it
   * is a fact about this host (`HeadAskFailure`), else for that PR. `OPEN`
   * holds that PR the same way: it may still merge. When the asks stop early,
   * the PRs left unasked count as `deferred`.
   *
   * OPEN PRs TOO (round 15): after the landed ones, each UNCONFIRMED PR of a
   * repo the confirm half did not ask (`askedRepos`, which records its own
   * open heads) — a branch target on a PR not yet merged credits by its head
   * (`upsertPrHeadOpen`), re-asked after each hold until it merges or closes.
   */
  private async askHeads(
    opts: RefreshOptions,
    nowMs: number,
    budget: number,
    heads: HeadAskReport,
    askedRepos: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    const held = (k: string) => {
      const h = this.headHold.get(k);
      return h !== undefined && nowMs < h.untilMs;
    };
    const known = new Set((opts.knownHeads ?? []).map((h) => `${h.repo.toLowerCase()}#${h.prNumber}`));
    const seen = new Set<string>();
    const todo: { slug: string; pr: number; key: string }[] = [];
    const open = (opts.unconfirmed ?? []).filter((u) => !askedRepos.has(u.repo));
    // The confirm half's own PRs (an unconfirmed PR of a repo it asks): never
    // re-asked here, though a stored OPEN row names them too.
    const confirmHalf = new Set<string>();
    for (const u of opts.unconfirmed ?? []) {
      const slug = askedRepos.has(u.repo) ? ghSlugFor(u.repo, opts.repoPaths, opts.repoUrls) : null;
      if (slug) confirmHalf.add(`${slug.toLowerCase()}#${u.prNumber}`);
    }
    const consider = (slug: string | null, pr: number) => {
      // `ghOwners` is set here, so this also refuses an owner it does not list.
      if (!slug || ghNotAllowedReason(slug, opts.remoteExports, opts.ghOwners, nowMs)) return;
      const key = `${slug.toLowerCase()}#${pr}`;
      // Two repo keys of one repository name its PRs twice: asked, and counted, once.
      if (seen.has(key)) return;
      seen.add(key);
      if (known.has(key) || this.headAnswered.has(key) || held(key)) return;
      todo.push({ slug, pr, key });
    };
    for (const { repo, prNumber: pr } of [...(opts.merged ?? []), ...open]) {
      consider(ghSlugFor(repo, opts.repoPaths, opts.repoUrls), pr);
    }
    // Stored OPEN rows last (fix round 1): re-asked whatever the 90-day lists
    // hold, after the landed backlog, within what is left of the budget.
    for (const { repo: slug, prNumber: pr } of opts.openHeads ?? []) {
      if (!confirmHalf.has(`${slug.toLowerCase()}#${pr}`)) consider(slug, pr);
    }
    if (held("*")) {
      heads.deferred += todo.length;
      return;
    }
    const runGh = opts.runGh ?? spawnGhPrView;
    const hold = (holdKey: string) => {
      const failures = (this.headHold.get(holdKey)?.failures ?? 0) + 1;
      const waitMs = Math.min(MERGE_CONFIRM_GH_RETRY_MS * 2 ** (failures - 1), HEAD_ASK_BACKOFF_MAX_MS);
      this.headHold.set(holdKey, { failures, untilMs: nowMs + waitMs });
      return waitMs;
    };
    const fail = (kind: HeadAskFailure, holdKey: string, error: string | undefined) => {
      const waitMs = hold(holdKey);
      heads.failed = { ...heads.failed, [kind]: (heads.failed?.[kind] ?? 0) + 1 };
      heads.lastError = `${kind}: ${error ?? "gh failed"} (asks held back ${Math.round(waitMs / 60_000)} min)`;
    };
    for (let i = 0; i < todo.length; i++) {
      const { slug, pr, key } = todo[i]!;
      // An early stop leaves the rest of the backlog for a later refresh.
      const stop = (unasked: number) => {
        heads.deferred += todo.length - i - 1 + unasked;
      };
      if (budget <= 0) {
        heads.deferred++;
        continue;
      }
      const res = await runGh(slug, pr);
      if (!res.ok && res.notFound) {
        // No binary: no call was made, and no other PR is asked either.
        fail("gh-missing", "*", res.error);
        return stop(1);
      }
      budget--;
      heads.asked++;
      const answer = res.ok ? headAnswerFromGh(slug, pr, res.out) : null;
      const failure = res.ok ? null : classifyGhFailure(res);
      // GitHub answered: whatever held every ask is over.
      if (failure === null || failure === "not-found" || failure === "other") this.headHold.delete("*");
      let miss: string | null = null;
      if (answer && "headRef" in answer) {
        this.headHold.delete(key);
        known.add(key);
        try {
          if (opts.sink.upsertPrHeadRef!(answer) !== false) heads.recorded++;
        } catch {
          return stop(0);
        }
        continue;
      }
      if (answer) miss = answer.state;
      else if (failure === "not-found") miss = "NOT_FOUND";
      if (miss === "OPEN") {
        hold(key);
        const open = opts.sink.upsertPrHeadOpen ? openHeadFromGh(slug, pr, res.out) : null;
        try {
          if (open && opts.sink.upsertPrHeadOpen!(open) !== false) heads.open = (heads.open ?? 0) + 1;
        } catch {
          return stop(0);
        }
        continue;
      }
      if (miss !== null) {
        this.headHold.delete(key);
        this.headAnswered.add(key);
        heads.notMerged = (heads.notMerged ?? 0) + 1;
        try {
          opts.sink.upsertPrHeadMiss?.({ repo: slug, prNumber: pr, state: miss });
        } catch {
          return stop(0);
        }
        continue;
      }
      const kind = (failure ?? "other") as HeadAskFailure;
      const error = res.ok ? "gh answered MERGED with no head" : res.error;
      if (kind === "other") fail(kind, key, error);
      else {
        fail(kind, "*", error);
        return stop(0);
      }
    }
  }
}

/**
 * A no-checkout repo's unconfirmed PRs, confirmed from a remote export.
 * Only the UNCONFIRMED ones, like the `gh` path — the export lists every merged
 * PR of the repo, and a row already confirmed (from git or `gh`) is left as it
 * is. `confirmedAt` is the repo's `listedAt` — when the laptop last fetched that
 * list, not when the file was written — and a re-read writes nothing (the
 * upsert ignores a moved `confirmed_at`).
 */
function fromRemote(
  opts: RefreshOptions,
  repo: string,
  slug: string,
  remote: RemoteExport,
): RepoConfirmResult {
  const result: RepoConfirmResult = {
    repo,
    path: null,
    skipped: null,
    scanned: 0,
    confirmed: 0,
    changed: 0,
    via: "remote",
    slug,
    remoteHost: remote.host,
    generatedAt: remote.generatedAt,
    listedAt: remote.listedAt,
  };
  for (const { repo: r, prNumber } of opts.unconfirmed ?? []) {
    if (r !== repo) continue;
    result.scanned++;
    const p = remote.prs.get(prNumber);
    if (!p) continue;
    try {
      const changed = opts.sink.upsertMergeConfirm({
        project: repo,
        prNumber,
        sha: p.sha,
        subject: p.subject,
        confirmedAt: remote.listedAt,
        source: "remote-gh",
      });
      if (changed !== false) result.changed++;
      result.confirmed++;
    } catch (e) {
      result.skipped = "sink-failed";
      result.error = (e as Error).message;
      break;
    }
  }
  return result;
}

/** What the serve process hands `refreshFromServe`: the store's two halves. */
export interface ServeConfirmStore extends ConfirmSink {
  pipelineRepoKeys(sinceIso: string, aliases?: ReadonlyMap<string, string>): string[];
  pipelineUnconfirmedPrs?(sinceIso: string, aliases?: ReadonlyMap<string, string>): UnconfirmedPr[];
  /** The landed merges and the answered head asks — the head-ref half's inputs. */
  pipelineMergedPrs?(sinceIso: string, aliases?: ReadonlyMap<string, string>): UnconfirmedPr[];
  answeredHeadAsks?(): { repo: string; prNumber: number }[];
  /** Stored `OPEN` head rows (fix round 1) — see `RefreshOptions.openHeads`. */
  openHeadAsks?(): { repo: string; prNumber: number }[];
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
    repoUrls?: RepoUrls;
    nowMs?: number;
    runGit?: GitRunner;
    runGh?: GhRunner;
    log?: (line: string) => void;
    /** Reads the pushed exports when the refresh is due; absent, none. */
    loadRemoteExports?: () => RemoteConfirmIndex;
    ghOwners?: readonly string[];
  },
): Promise<MergeConfirmReport> | null {
  const nowMs = opts.nowMs ?? Date.now();
  if (!refresher.dueAt(nowMs)) return null;
  const log = opts.log ?? ((line: string) => console.log(line));
  const sinceIso = new Date(nowMs - PIPELINE_MAX_DAYS * 86_400_000).toISOString();
  let repos: string[];
  let unconfirmed: UnconfirmedPr[];
  let merged: UnconfirmedPr[];
  let knownHeads: { repo: string; prNumber: number }[];
  let openHeads: { repo: string; prNumber: number }[];
  let remoteExports: RemoteConfirmIndex | undefined;
  try {
    const aliases = repoAliasMap(opts.repoPaths);
    repos = opts.store.pipelineRepoKeys(sinceIso, aliases);
    unconfirmed = opts.store.pipelineUnconfirmedPrs?.(sinceIso, aliases) ?? [];
    merged = opts.store.pipelineMergedPrs?.(sinceIso, aliases) ?? [];
    knownHeads = opts.store.answeredHeadAsks?.() ?? [];
    openHeads = opts.store.openHeadAsks?.() ?? [];
    remoteExports = opts.loadRemoteExports?.();
    for (const err of remoteExports?.errors ?? []) log(`[merge-confirm] remote export unreadable: ${err}`);
    for (const line of refresher.noteExportAges(remoteExports, nowMs)) log(line);
  } catch (e) {
    log(`[merge-confirm] repo list failed: ${(e as Error).message}`);
    return null;
  }
  return refresher
    .refresh({
      sink: opts.store,
      repos,
      repoPaths: opts.repoPaths,
      repoUrls: opts.repoUrls,
      unconfirmed,
      merged,
      knownHeads,
      openHeads,
      sinceIso,
      ...(opts.nowMs !== undefined ? { now: () => nowMs } : {}),
      ...(remoteExports ? { remoteExports } : {}),
      ...(opts.ghOwners ? { ghOwners: opts.ghOwners } : {}),
      ...(opts.runGit ? { runGit: opts.runGit } : {}),
      ...(opts.runGh ? { runGh: opts.runGh } : {}),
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
      if (report.heads?.recorded) {
        log(`[merge-confirm] ${report.heads.recorded} PR head ref${report.heads.recorded === 1 ? "" : "s"} recorded from gh`);
      }
      if (report.heads?.open) {
        log(`[merge-confirm] ${report.heads.open} open PR head ref${report.heads.open === 1 ? "" : "s"} recorded from gh`);
      }
      if (report.heads?.failed) log(`[merge-confirm] ${formatHeadFailures(report.heads)}`);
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

/** One line for a refresh's failed head asks, by kind, with the last error. */
export function formatHeadFailures(heads: HeadAskReport): string {
  const kinds = Object.entries(heads.failed ?? {})
    .map(([k, n]) => `${k} ${n}`)
    .join(", ");
  return `PR head asks failed (${kinds}): ${heads.lastError ?? "gh failed"}`;
}
