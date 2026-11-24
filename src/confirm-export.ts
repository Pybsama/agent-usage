// Merge confirmations for repos the dashboard host cannot ask about itself —
// exported on the machine that can, pushed to the one that cannot.
//
// WHY. The mini will never work in EMPLOYER repos (ruled 2026-10-03): it has no
// example-org checkout, and its `gh` is not and will not be authorized for example-org
// SAML SSO, so both of `merge-confirm.ts`'s paths are closed there — `git log`
// has no checkout, and `gh pr view` answers "Resource protected by organization
// SAML enforcement". The laptop has both. So the laptop lists the merged PRs of
// those repos with a `gh pr list` reachability probe and a plain merged list per
// repo, after one `gh api user` per run, and writes them to a file; the
// existing transcript push carries the file to the mini (it lives inside the
// pushed tree, `~/.claude/projects/`, and is not a `.jsonl`, so no transcript
// walker reads it; the transport-freshness walk, which reads every file's
// mtime, skips it by name — `isConfirmExportFileName`); the mini's refresher
// reads it and confirms from it, never asking `gh` about an owner a FRESH
// export covers (`CONFIRM_EXPORT_COVERAGE_MAX_MS`).
//
// ONLY PRs RUNE AUTHORED OR MERGED (ruled 2026-10-03, widened by round-13
// R13-3): the list is every PR merged in the window, filtered on the laptop to
// those whose `author` or `mergedBy` is the authenticated `gh` user
// (`gh api user`), so colleagues' own merges never leave the laptop. The
// `author:@me` search it replaced missed a Dependabot PR Rune merged
// (meadow-api #3535). `mergedBy` is what the ledger's `landed-unledgered`
// rows read (`exportedMergesByUser`), and `headRef` is GitHub's own head
// branch (`exportHeadRefs`). The probe's answer lists the repo's OPEN PRs too
// (round 15); the file keeps those the user authored, with heads (`open`).
//
// Both halves live here: the export (`runConfirmExport`, the `confirm-export`
// verb in main.ts) and the reader (`readRemoteConfirmExports`, used by the
// refresher's callers). The file shape is the contract between two machines
// running possibly different builds, so the reader validates every field and
// drops what does not fit rather than trusting it.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "./jsonfile";
import { resolveGhBinary, GH_FALLBACK_PATHS } from "./merge-confirm";
import { PIPELINE_MAX_DAYS, PIPELINE_OPEN_HEAD_MAX_AGE_DAYS, PR_NODE_ID_RE } from "./pipeline-ledger";

/** The export's file name, inside a pushed tree (`~/.claude/projects/` on the laptop). */
export const CONFIRM_EXPORT_FILE = ".claude-usage-confirm-export.json";

/** Owners exported when the config names none. */
export const CONFIRM_EXPORT_DEFAULT_OWNERS = ["example-org"] as const;

/**
 * The most a repo's merged list asks `gh pr list` for. A repo that hits it is
 * truncated only when the list ends inside the window (`parseGhPrListCounted`):
 * meadow-api and meadow-web hold 3237 and 3072 merged PRs (GraphQL `totalCount`,
 * 2026-11-05), and neither loses anything to it.
 */
export const CONFIRM_EXPORT_GH_LIMIT = 1000;

/**
 * The first ask for a repo's merged list; `spawnGhPrList` asks for
 * `CONFIRM_EXPORT_GH_LIMIT` only when this one ends inside the window. Measured
 * 2026-11-05: 1000 from meadow-api took 22 s (10 GraphQL pages), against a run
 * every 10 minutes, and its 90-day window holds 151.
 */
export const CONFIRM_EXPORT_GH_FIRST_LIMIT = 300;

/** Timeout for each `gh pr list` call — a paginated call, so longer than a `view`. */
export const CONFIRM_EXPORT_GH_TIMEOUT_MS = 60_000;

/**
 * How old an export may be (its `generatedAt`) and still speak for its owners,
 * so that `gh` is never asked about them. Past it, the export's PR lists still
 * confirm (a merge does not un-merge), but an owner it lists is `gh`-askable
 * again unless `ghConfirmOwners` denies it. The lapse exists only for a host
 * whose `gh` CAN reach that owner; a laptop lid closed over a weekend crosses
 * 24 h routinely, so a host whose `gh` never can (the mini, for example-org) must
 * deny the owner in `ghConfirmOwners` rather than rely on the export's age.
 */
export const CONFIRM_EXPORT_COVERAGE_MAX_MS = 24 * 3_600_000;

/**
 * The export file, and the temp names a write of it passes through (ours,
 * `.<name>.<pid>.tmp`, and rsync's, `.<name>.XXXXXX`) — what the transport
 * gauge's walk skips, since the file is rewritten every 10 minutes whether or
 * not the laptop has any session.
 */
export function isConfirmExportFileName(name: string): boolean {
  return name === CONFIRM_EXPORT_FILE || name.startsWith(`.${CONFIRM_EXPORT_FILE}.`);
}

const SLUG_RE = /^[\w.-]+\/[\w.-]+$/;

/** One merged PR, as the export carries it. */
export interface ExportedPr {
  pr: number;
  sha: string;
  /** `<title> (#N)` — the subject GitHub writes for an unedited squash merge. */
  subject: string;
  mergedAt: string;
  /** The author's login (`app/dependabot` for a bot) — absent in a file from before R13-3. */
  author?: string;
  /** Who merged it, as GitHub records it (the enqueuer for a merge-queue merge) — absent before R13-3. */
  mergedBy?: string;
  /** The PR's head branch (`headRefName`) — absent before R13-3. */
  headRef?: string;
  /**
   * GitHub's GraphQL node id (`PR_kw…`), absent before v31: what resolves a
   * merge-queue enqueue that names the PR by id alone (`indexPrNodeIds`).
   */
  nodeId?: string;
}

/**
 * One OPEN PR the export's user authored (round 15): its head branch, so a
 * branch target on a PR not yet merged credits by head on the mini.
 */
export interface ExportedOpenPr {
  pr: number;
  headRef: string;
  author?: string;
}

export interface ConfirmExportFile {
  generatedAt: string;
  host: string;
  /** The owners this export speaks for — the mini never asks `gh` about them. */
  owners: string[];
  /**
   * The `gh` login the export was filtered on (R13-3): a PR is in the file
   * because this user authored or merged it. Absent in an older file, which
   * then speaks for no `landed-unledgered` row.
   */
  user?: string;
  repos: Record<string, ExportedPr[]>;
  /**
   * Per repo: the user's OPEN PRs when its list was fetched (round 15). A
   * reader from before ignores it; a file without it reads as none.
   */
  open?: Record<string, ExportedOpenPr[]>;
  /**
   * Per repo: when its list was last fetched successfully, stamped after its
   * `gh` call returned (review 5 C). At or after `generatedAt` (the run's
   * start) for a repo listed this run; before it for one whose call failed and
   * kept a previous run's list. A file without it reads as `generatedAt`.
   */
  listedAt: Record<string, string>;
  /**
   * The checkout of every repo the exporting host knows one of, from that
   * checkout's `origin` or its config (round-13 R13-2) — how the dashboard host learns a
   * slug ↔ path pair for a repo it has no checkout of (`repo-derive.ts`). A
   * file without it (an older build) reads as none.
   */
  paths?: { slug: string; path: string }[];
}

/**
 * The repos an export covers: every `owner/repo` the config names — `repoPaths`
 * keys and `repoUrls` values — whose owner is in `owners`, plus every
 * `confirmExportRepos` slug whatever its owner; case-insensitively, one entry
 * per repo whatever its casing.
 */
export function exportSlugs(
  owners: readonly string[],
  repoPaths: Record<string, string> | undefined,
  repoUrls: Record<string, string> | undefined,
  extra: readonly string[] = [],
): string[] {
  const want = new Set(owners.map((o) => o.toLowerCase()));
  const bySlug = new Map<string, string>();
  for (const s of [...Object.keys(repoPaths ?? {}), ...Object.values(repoUrls ?? {})]) {
    if (!SLUG_RE.test(s)) continue;
    const lower = s.toLowerCase();
    if (want.has(lower.split("/")[0]!) && !bySlug.has(lower)) bySlug.set(lower, s);
  }
  for (const s of extra) {
    if (SLUG_RE.test(s) && !bySlug.has(s.toLowerCase())) bySlug.set(s.toLowerCase(), s);
  }
  return [...bySlug.values()].sort((a, b) => a.localeCompare(b));
}

/**
 * The reachability probe before each list, a plain `gh pr list`: it fails on a
 * repo the token cannot read, with the same GraphQL `repository` query as the
 * `gh pr view` the mini saw fail with "Resource protected by organization SAML
 * enforcement". Nothing here may go through `--search` (or `--author`, which
 * gh turns into a search): a nonexistent slug answers `[]` exit 0, GitHub search
 * drops SAML-protected results silently (measured 2026-10-03), and it returned
 * 0 of meadow-web's 96 merged PRs since Oct 5 and 2 of meadow-api's 58
 * (2026-11-04, cause on GitHub's side not established).
 *
 * THE OPEN LIST, too (round 15): the probe lists the repo's open PRs, every
 * author, so their heads cost no extra call; `parseGhOpenList` keeps the
 * user's own before anything is written.
 */
const ghRepoProbeArgv = (gh: string, slug: string, limit: number) =>
  [gh, "pr", "list", "-R", slug, "--state", "open", "--limit", String(limit), "--json", CONFIRM_EXPORT_GH_OPEN_FIELDS];

/** The fields the probe's open list asks for; `parseGhOpenList` reads them. */
export const CONFIRM_EXPORT_GH_OPEN_FIELDS = "number,state,headRefName,author";

/** One repo's lists: `out` its merged list, not yet cut to the window, `openOut` the probe's open list (absent from a runner that has none). */
export type GhListRunner = (
  slug: string,
  sinceDate: string,
  limit: number,
) => Promise<{ ok: boolean; out: string; openOut?: string; error?: string }>;

/** One read-only `gh` call, as an argv array (never a shell string — the slug comes out of a config file). */
async function spawnGh(argv: string[]): ReturnType<GhListRunner> {
  try {
    const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const timer = setTimeout(() => proc.kill(), CONFIRM_EXPORT_GH_TIMEOUT_MS);
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    if (code !== 0) return { ok: false, out: "", error: err.trim() || `gh exited ${code}` };
    return { ok: true, out };
  } catch (e) {
    return { ok: false, out: "", error: (e as Error).message };
  }
}

/** The fields one list asks for; `parseGhPrList` reads them. */
export const CONFIRM_EXPORT_GH_FIELDS = "number,title,mergedAt,mergeCommit,mergedBy,author,headRefName,id";

/**
 * `gh pr list` of one repo's merged PRs, newest first and EVERY author (R13-3),
 * after the reachability probe (`ghRepoProbeArgv`); a failing probe fails the
 * repo. gh has no date filter without search, so the caller cuts the list to the
 * window and to the user's own PRs (`parseGhPrListCounted`) before anything is
 * written, and colleagues' PRs never reach the file. Asks for
 * `CONFIRM_EXPORT_GH_FIRST_LIMIT`, then `limit` when that ends inside the window.
 */
export async function spawnGhPrList(
  slug: string,
  sinceDate: string,
  limit: number,
  gh: string | null = resolveGhBinary(),
): ReturnType<GhListRunner> {
  if (!gh) return { ok: false, out: "", error: `gh not found on PATH or at ${GH_FALLBACK_PATHS.join(", ")}` };
  const probe = await spawnGh(ghRepoProbeArgv(gh, slug, limit));
  if (!probe.ok) return { ok: false, out: "", error: `repo not reachable: ${probe.error}` };
  const listUpTo = (n: number) =>
    spawnGh([gh, "pr", "list", "-R", slug, "--state", "merged", "--json", CONFIRM_EXPORT_GH_FIELDS, "--limit", String(n)]);
  const first = Math.min(CONFIRM_EXPORT_GH_FIRST_LIMIT, limit);
  let list = await listUpTo(first);
  if (list.ok && first < limit) {
    const parsed = parseGhPrListCounted(list.out, undefined, sinceDate);
    if (parsed && parsed.listed >= first && parsed.endsInWindow) list = await listUpTo(limit);
  }
  return list.ok ? { ...list, openOut: probe.out } : list;
}

/**
 * The probe's open list (`CONFIRM_EXPORT_GH_OPEN_FIELDS`): the OPEN PRs `user`
 * authored with a head, or null when the answer is not a list. Only `state:
 * OPEN` entries count, so an answer without the field keeps nothing.
 */
export function parseGhOpenList(out: string, user: string): ExportedOpenPr[] | null {
  return parseGhOpenListCounted(out, user)?.prs ?? null;
}

/** `parseGhOpenList`, plus `listed`: gh's raw count before the user filter, as `parseGhPrListCounted`. */
export function parseGhOpenListCounted(out: string, user: string): { prs: ExportedOpenPr[]; listed: number } | null {
  let j: unknown;
  try {
    j = JSON.parse(out);
  } catch {
    return null;
  }
  if (!Array.isArray(j)) return null;
  const me = user.toLowerCase();
  const prs: ExportedOpenPr[] = [];
  for (const p of j as any[]) {
    const author = loginOf(p?.author);
    if (!Number.isInteger(p?.number) || p.state !== "OPEN" || author?.toLowerCase() !== me) continue;
    if (typeof p.headRefName !== "string" || !p.headRefName) continue;
    prs.push({ pr: p.number, headRef: p.headRefName, author: author! });
  }
  return { prs: prs.sort((a, b) => b.pr - a.pr), listed: j.length };
}

/** The authenticated `gh` login, or why there is none. */
export type GhWhoami = () => Promise<{ ok: boolean; login?: string; error?: string }>;

/** `gh api user --jq .login` — one read-only call per export run. */
export async function spawnGhWhoami(gh: string | null = resolveGhBinary()): ReturnType<GhWhoami> {
  if (!gh) return { ok: false, error: `gh not found on PATH or at ${GH_FALLBACK_PATHS.join(", ")}` };
  const res = await spawnGh([gh, "api", "user", "--jq", ".login"]);
  const login = res.out.trim();
  if (!res.ok) return { ok: false, error: res.error };
  return /^[\w.-]+$/.test(login) ? { ok: true, login } : { ok: false, error: `gh api user answered ${JSON.stringify(login)}` };
}

const loginOf = (x: unknown): string | undefined => {
  const l = (x as { login?: unknown } | null | undefined)?.login;
  return typeof l === "string" && l ? l : undefined;
};

/**
 * A `gh pr list --json CONFIRM_EXPORT_GH_FIELDS` answer, or null when it is not
 * one. With `user`, only the PRs that user authored or merged (case-insensitive
 * login) are kept — the export's privacy rule; without it, every PR. See
 * `parseGhPrListCounted` for the window.
 */
export function parseGhPrList(out: string, user?: string): ExportedPr[] | null {
  return parseGhPrListCounted(out, user)?.prs ?? null;
}

/**
 * `parseGhPrList`, plus `listed`: how many entries gh returned BEFORE any filter
 * — what `--limit` truncates. With `sinceDate` (`YYYY-MM-DD`, UTC, the date
 * granularity the search qualifier had), a PR merged before it is dropped, and
 * `endsInWindow` says the list's deepest entry, the lowest PR number, is still
 * inside the window.
 *
 * THE TRUNCATION TEST IS `listed >= limit && endsInWindow`. gh lists by creation,
 * newest first, so a list that ends before the window has walked past every PR
 * but one created before that entry and merged after it. `spawnGhPrList` stops at
 * its first ask when that one's deepest entry is old, so such a PR is missed from
 * rank 300 on, and the file does not try to catch it. Measured 2026-11-05 on a
 * 1000-long list: the deepest PR merged inside 90 days sits at rank 184 in
 * meadow-api and 189 in meadow-web.
 */
export function parseGhPrListCounted(
  out: string,
  user?: string,
  sinceDate?: string,
): { prs: ExportedPr[]; listed: number; endsInWindow: boolean } | null {
  let j: unknown;
  try {
    j = JSON.parse(out);
  } catch {
    return null;
  }
  if (!Array.isArray(j)) return null;
  const sinceMs = sinceDate === undefined ? null : Date.parse(sinceDate);
  const inWindow = (mergedAt: string) => sinceMs === null || Date.parse(mergedAt) >= sinceMs;
  const prs: ExportedPr[] = [];
  // The deepest entry, read before anything is filtered. One with no readable date
  // counts as in the window: "truncated" is the alarm's safe side.
  let deepest: any = null;
  for (const p of j as any[]) {
    if (Number.isInteger(p?.number) && (deepest === null || p.number < deepest.number)) deepest = p;
    const oid = p?.mergeCommit?.oid;
    if (!Number.isInteger(p?.number) || typeof oid !== "string" || !oid || typeof p.mergedAt !== "string") continue;
    if (!inWindow(p.mergedAt)) continue;
    const author = loginOf(p.author);
    const mergedBy = loginOf(p.mergedBy);
    if (user !== undefined) {
      const me = user.toLowerCase();
      if (author?.toLowerCase() !== me && mergedBy?.toLowerCase() !== me) continue;
    }
    const title = typeof p.title === "string" ? p.title.trim() : "";
    const headRef = typeof p.headRefName === "string" && p.headRefName ? p.headRefName : undefined;
    const nodeId = typeof p.id === "string" && PR_NODE_ID_RE.test(p.id) ? p.id : undefined;
    prs.push({
      pr: p.number,
      sha: oid,
      subject: `${title} (#${p.number})`,
      mergedAt: p.mergedAt,
      ...(author ? { author } : {}),
      ...(mergedBy ? { mergedBy } : {}),
      ...(headRef ? { headRef } : {}),
      ...(nodeId ? { nodeId } : {}),
    });
  }
  const endsInWindow = typeof deepest?.mergedAt !== "string" || Number.isNaN(Date.parse(deepest.mergedAt)) || inWindow(deepest.mergedAt);
  return { prs: prs.sort((a, b) => b.pr - a.pr), listed: j.length, endsInWindow };
}

export interface ConfirmExportRepoResult {
  slug: string;
  ok: boolean;
  prs: number;
  /** The repo hit `--limit` with its list still inside the window: older merges in it are missing. */
  truncated?: boolean;
  /**
   * Merges the previous file held inside the window that this list did not return:
   * the alarm that gh answered short, which is how meadow-web went to 0 unnoticed.
   * The file takes the answer, so the alarm fires once, and the next complete list
   * restores them.
   */
  dropped?: number[];
  /** The probe's open list hit `--limit` (gh's raw count, here): open heads past it are missing. */
  openTruncated?: number;
  /** The `--limit` the list that hit it was asked with, set for the log lines: the most either list may ask. */
  limit?: number;
  /** Its failed `gh` call's message; the previous file's list was kept, if any. */
  error?: string;
  /** True when a failure kept the previous file's list for this repo. */
  keptPrevious?: boolean;
  /** When this repo's list in the written file was fetched; absent when it has none. */
  listedAt?: string;
}

export interface ConfirmExportResult {
  /** Null when nothing was written: every repo failed, there were none, or the login lookup failed. */
  written: ConfirmExportFile | null;
  repos: ConfirmExportRepoResult[];
  /** Why the run asked no repo at all — the `gh api user` lookup failed. */
  error?: string;
}

/** The previous export at `path`, or null when there is none or it does not parse. */
function readPrevious(path: string): ConfirmExportFile | null {
  try {
    return validateExport(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
}

/**
 * List every repo's merged PRs and write the export ATOMICALLY (temp + rename,
 * `writeJsonAtomic`), so the push never carries half a file.
 *
 * A successful call REPLACES that repo's list with the `--since` window (90
 * days by default, the ledger's own horizon, so what ages out is a merge the
 * mini no longer asks about), reporting what the previous file held inside the
 * window and the answer lacks (`dropped`). A repo whose call fails is reported, never fatal,
 * and keeps the PREVIOUS file's list and its `listedAt` — a merge does not
 * un-merge, and dropping a repo for one failed call would make the mini's
 * confirmations depend on the last run's luck; `listedAt` is what tells the
 * mini how old that list is. When EVERY repo fails, nothing is written, so a
 * wholly failed run (no network, SSO lapsed) never truncates the previous file.
 */
export async function runConfirmExport(opts: {
  out: string;
  slugs: string[];
  owners: string[];
  host: string;
  sinceIso: string;
  /** Slug → this host's checkout of it, for the file's `paths` (`exportPaths`). */
  repoPaths?: Record<string, string>;
  runGh?: GhListRunner;
  /** The login lookup; a failure writes nothing, since no list can be filtered without it. */
  whoami?: GhWhoami;
  now?: () => number;
  limit?: number;
}): Promise<ConfirmExportResult> {
  const runGh = opts.runGh ?? spawnGhPrList;
  const who = await (opts.whoami ?? (() => spawnGhWhoami()))();
  if (!who.ok || !who.login) return { written: null, repos: [], error: `gh api user failed — ${who.error ?? "no login"}` };
  const user = who.login;
  const limit = opts.limit ?? CONFIRM_EXPORT_GH_LIMIT;
  const sinceDate = opts.sinceIso.slice(0, 10);
  const previous = existsSync(opts.out) ? readPrevious(opts.out) : null;
  const generatedAt = new Date((opts.now ?? Date.now)()).toISOString();
  const repos: Record<string, ExportedPr[]> = {};
  const open: Record<string, ExportedOpenPr[]> = {};
  const listedAt: Record<string, string> = {};
  const results: ConfirmExportRepoResult[] = [];
  let anyOk = false;
  for (const slug of opts.slugs) {
    const res = await runGh(slug, sinceDate, limit);
    const parsed = res.ok ? parseGhPrListCounted(res.out, user, sinceDate) : null;
    if (parsed) {
      anyOk = true;
      const prs = parsed.prs;
      const listedPrs = new Set(prs.map((p) => p.pr));
      // Another login's file holds other PRs by design, so only one's own can alarm.
      const dropped =
        previous?.user === user
          ? (previous.repos[slug] ?? []).filter((p) => Date.parse(p.mergedAt) >= Date.parse(sinceDate) && !listedPrs.has(p.pr))
          : [];
      repos[slug] = prs;
      const truncated = parsed.listed >= limit && parsed.endsInWindow;
      const openParsed = res.openOut === undefined ? null : parseGhOpenListCounted(res.openOut, user);
      if (openParsed?.prs.length) open[slug] = openParsed.prs;
      // When THIS repo's list came back, not when the run started: a PR merged
      // while earlier repos were listed read confirmed before GitHub merged it
      // (review 5: 2 of 70 confirmations).
      const at = new Date((opts.now ?? Date.now)()).toISOString();
      listedAt[slug] = at;
      results.push({
        slug,
        ok: true,
        prs: prs.length,
        listedAt: at,
        // gh's raw count, not the user's slice of it: `--limit` cuts the list
        // before the filter runs (fix round 1).
        ...(truncated ? { truncated: true } : {}),
        ...(dropped.length ? { dropped: dropped.map((p) => p.pr) } : {}),
        // The open list rides the probe with the same `--limit` (fix round 1 batch 3).
        ...(openParsed && openParsed.listed >= limit ? { openTruncated: openParsed.listed } : {}),
        ...(truncated || (openParsed && openParsed.listed >= limit) ? { limit } : {}),
      });
      continue;
    }
    const error = res.ok ? "gh answered something that is not a PR list" : res.error ?? "gh failed";
    const kept = previous?.repos[slug];
    const keptAt = kept ? previous!.listedAt[slug] ?? previous!.generatedAt : undefined;
    if (kept) {
      repos[slug] = kept;
      listedAt[slug] = keptAt!;
      // The open list ages out (fix round 1): a PR closed while the repo
      // kept failing must not stay open in every later file.
      const keptOpen = previous?.open?.[slug];
      const fresh = Date.parse(generatedAt) - Date.parse(keptAt!) <= PIPELINE_OPEN_HEAD_MAX_AGE_DAYS * 86_400_000;
      if (keptOpen?.length && fresh) open[slug] = keptOpen;
    }
    results.push({
      slug,
      ok: false,
      prs: kept?.length ?? 0,
      error,
      ...(kept ? { keptPrevious: true, listedAt: keptAt } : {}),
    });
  }
  if (!anyOk) return { written: null, repos: results };
  const file: ConfirmExportFile = {
    generatedAt,
    host: opts.host,
    owners: [...opts.owners],
    user,
    repos,
    ...(Object.keys(open).length ? { open } : {}),
    listedAt,
    paths: exportPaths(opts.repoPaths),
  };
  writeJsonAtomic(opts.out, file);
  return { written: file, repos: results };
}

/**
 * Every `{slug, path}` this host knows: per slug key of `repoPaths` with an
 * absolute checkout (case-insensitively, first spelling wins), that checkout
 * first, then every path key that aliases onto it (#247 fix round 1) — so the
 * dashboard host folds a second checkout (`meadow-api-claude`) too, at any
 * owner, listed or not. A reader from before #247 fix round 1 (7ddca3e)
 * takes a slug's pairs only when it has no checkout of that slug, folding
 * them onto one canonical; for a slug it has a checkout of it drops them, and
 * the laptop's paths stay separate keys there.
 */
export function exportPaths(repoPaths: Record<string, string> | undefined): { slug: string; path: string }[] {
  const trim = (v: string) => v.replace(/\/+$/, "");
  const bySlug = new Map<string, { slug: string; path: string }>();
  for (const [k, v] of Object.entries(repoPaths ?? {})) {
    if (SLUG_RE.test(k) && v.startsWith("/") && !bySlug.has(k.toLowerCase())) bySlug.set(k.toLowerCase(), { slug: k, path: trim(v) });
  }
  const out: { slug: string; path: string }[] = [];
  for (const { slug, path } of [...bySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug))) {
    out.push({ slug, path });
    const aliases = Object.entries(repoPaths ?? {})
      .filter(([k, v]) => k.startsWith("/") && trim(k) !== path && trim(v) === path)
      .map(([k]) => trim(k))
      .sort();
    for (const a of new Set(aliases)) out.push({ slug, path: a });
  }
  return out;
}

/**
 * The export's log output: ONE summary line per run, plus one per failing or
 * truncated repo and one per repo whose answer lacks a merge the file held — the
 * job runs every 10 minutes into a log nothing rotates.
 */
export function formatExportLog(result: ConfirmExportResult, out: string, sinceIso: string, nowIso: string): string[] {
  const ok = result.repos.filter((r) => r.ok);
  const total = ok.reduce((n, r) => n + r.prs, 0);
  const counts = ok.map((r) => `${r.slug.split("/")[1]} ${r.prs}`).join(", ");
  const failed = result.repos.length - ok.length;
  const lines = [
    `${nowIso} confirm-export: ${result.written ? `wrote ${out}` : `wrote nothing, ${out} left as it was`} — ` +
      `${ok.length} of ${result.repos.length} repos listed, ${total} merged PRs since ${sinceIso.slice(0, 10)}` +
      (counts ? ` (${counts})` : "") +
      (failed ? `; ${failed} failed` : ""),
  ];
  if (result.error) lines.push(`${nowIso} confirm-export: ${result.error}`);
  for (const r of result.repos) {
    if (!r.ok) {
      lines.push(
        `${nowIso} confirm-export: ${r.slug}: gh failed — ${r.error}` +
          (r.keptPrevious ? ` (kept the previous list of ${r.prs}, listed ${r.listedAt})` : ""),
      );
    } else if (r.truncated) {
      lines.push(`${nowIso} confirm-export: ${r.slug}: TRUNCATED at --limit ${r.limit}`);
    }
    if (r.ok && r.dropped?.length) {
      lines.push(
        `${nowIso} confirm-export: ${r.slug}: gh's list lacks ${r.dropped.length} merge(s) the previous file held: ` +
          r.dropped.map((n) => `#${n}`).join(", "),
      );
    }
    if (r.ok && r.openTruncated) lines.push(`${nowIso} confirm-export: ${r.slug}: open list TRUNCATED at --limit ${r.limit}`);
  }
  return lines;
}

/** The default `--since`: the ledger's whole confirmation horizon. */
export function defaultExportSince(nowMs: number): string {
  return new Date(nowMs - PIPELINE_MAX_DAYS * 86_400_000).toISOString();
}

/** A parsed export, or null when the value is not one. Unusable PR entries are dropped. */
export function validateExport(j: unknown): ConfirmExportFile | null {
  const o = j as any;
  if (!o || typeof o !== "object" || typeof o.generatedAt !== "string" || Number.isNaN(Date.parse(o.generatedAt))) {
    return null;
  }
  if (!o.repos || typeof o.repos !== "object" || Array.isArray(o.repos)) return null;
  const owners = Array.isArray(o.owners) ? o.owners.filter((x: unknown): x is string => typeof x === "string" && !!x) : [];
  const repos: Record<string, ExportedPr[]> = Object.create(null);
  const listedAt: Record<string, string> = Object.create(null);
  const rawListed = o.listedAt && typeof o.listedAt === "object" ? (o.listedAt as Record<string, unknown>) : {};
  for (const [slug, list] of Object.entries(o.repos as Record<string, unknown>)) {
    if (!SLUG_RE.test(slug) || !Array.isArray(list)) continue;
    repos[slug] = list
      .filter(
        (p: any): p is ExportedPr =>
          Number.isInteger(p?.pr) && p.pr > 0 && typeof p.sha === "string" && /^[0-9a-f]{7,64}$/i.test(p.sha) &&
          typeof p.subject === "string" && !!p.subject && typeof p.mergedAt === "string",
      )
      // The R13-3 fields only when they are strings; a malformed one is dropped, not the PR.
      .map((p: any) => {
        const pr: ExportedPr = { pr: p.pr, sha: p.sha, subject: p.subject, mergedAt: p.mergedAt };
        for (const k of ["author", "mergedBy", "headRef"] as const) {
          if (typeof p[k] === "string" && p[k]) pr[k] = p[k];
        }
        // v31; an export without it (an older laptop build) reads as before.
        if (typeof p.nodeId === "string" && PR_NODE_ID_RE.test(p.nodeId)) pr.nodeId = p.nodeId;
        return pr;
      });
    // Missing or unparseable (a file from before the field): the file's own time.
    const at = rawListed[slug];
    listedAt[slug] = typeof at === "string" && !Number.isNaN(Date.parse(at)) ? at : o.generatedAt;
  }
  // Round 15; a malformed entry or slug is dropped. A well-formed slug absent
  // from `repos` is kept: readers iterate `repos`, so it is never read.
  const open: Record<string, ExportedOpenPr[]> = Object.create(null);
  if (o.open && typeof o.open === "object" && !Array.isArray(o.open)) {
    for (const [slug, list] of Object.entries(o.open as Record<string, unknown>)) {
      if (!SLUG_RE.test(slug) || !Array.isArray(list)) continue;
      open[slug] = list
        .filter((p: any) => Number.isInteger(p?.pr) && p.pr > 0 && typeof p.headRef === "string" && !!p.headRef)
        .map((p: any) => ({ pr: p.pr, headRef: p.headRef, ...(typeof p.author === "string" && p.author ? { author: p.author } : {}) }));
    }
  }
  const paths = Array.isArray(o.paths)
    ? (o.paths as any[]).filter(
        (p): p is { slug: string; path: string } =>
          typeof p?.slug === "string" && SLUG_RE.test(p.slug) && typeof p.path === "string" && p.path.startsWith("/"),
      ).map((p) => ({ slug: p.slug, path: p.path }))
    : [];
  return {
    generatedAt: o.generatedAt,
    host: typeof o.host === "string" ? o.host : "",
    owners,
    ...(typeof o.user === "string" && o.user ? { user: o.user } : {}),
    repos,
    ...(Object.keys(open).length ? { open } : {}),
    listedAt,
    paths,
  };
}

/** One remote export, as the dashboard host reads it. */
export interface RemoteExport {
  /** The dashboard's own label for the remote that pushed it (`remotes[].host`). */
  host: string;
  /** The repo as the export spells it (the index key is lower-cased); absent, the key. */
  slug?: string;
  generatedAt: string;
  /** When THIS repo's list was last fetched — the confirmation's `confirmed_at`. */
  listedAt: string;
  /** The file's `user` (R13-3); absent for an older exporter. */
  user?: string;
  prs: Map<number, ExportedPr>;
  /** The user's open PRs when this repo was listed (round 15); absent, none. */
  open?: Map<number, ExportedOpenPr>;
}

/** One export file as read: who pushed it, when it was written, whom it speaks for. */
export interface RemoteExportFile {
  host: string;
  generatedAt: string;
  /** Lower-cased. */
  owners: string[];
  /** The file's `user`, lower-cased; absent for an older exporter. */
  user?: string;
}

/**
 * What the refresher reads: lower-cased slug → the export that covers it, and
 * every export read, whose owners `gh` is never asked about while the export is
 * fresh (`exportCoversOwner`).
 */
export interface RemoteConfirmIndex {
  bySlug: Map<string, RemoteExport>;
  exports: RemoteExportFile[];
  /** Exports that exist and could not be read, for the report. */
  errors: string[];
  /** Every export's `{slug, path}` pairs, in read order — `repo-derive.ts`'s second source. */
  paths?: { slug: string; path: string }[];
}

/** An export's age at `nowMs`, past `CONFIRM_EXPORT_COVERAGE_MAX_MS`. */
export function exportIsStale(e: Pick<RemoteExportFile, "generatedAt">, nowMs: number): boolean {
  return nowMs - Date.parse(e.generatedAt) > CONFIRM_EXPORT_COVERAGE_MAX_MS;
}

/** The fresh export that speaks for `owner` (lower-cased), or undefined. */
export function exportCoversOwner(index: RemoteConfirmIndex | undefined, owner: string, nowMs: number) {
  return index?.exports.find((e) => e.owners.includes(owner) && !exportIsStale(e, nowMs));
}

/** `"26.4 h"` — an export's age for a log or report line. */
export function formatExportAge(e: Pick<RemoteExportFile, "generatedAt">, nowMs: number): string {
  return `${((nowMs - Date.parse(e.generatedAt)) / 3_600_000).toFixed(1)} h`;
}

/** What the operator checks when an export goes stale — the stale WARN and report line end with it. */
export function staleExportCheck(host: string): string {
  return (
    `check whether ${host} is asleep (a closed lid: the export resumes on wake) or its confirm-export job is ` +
    `failing (claude-usage-confirm-export.{out,err}.log in ~/Library/Logs/claude-usage/ on ${host})`
  );
}

/** The report line for an export past the coverage limit. */
export function staleExportLine(e: RemoteExportFile, nowMs: number): string {
  return (
    `${e.host}'s confirm export is ${formatExportAge(e, nowMs)} old (generated ${e.generatedAt}), past the ` +
    `${CONFIRM_EXPORT_COVERAGE_MAX_MS / 3_600_000} h limit: owners ${e.owners.join(", ")} no longer count as ` +
    `covered, so gh may be asked about them unless ghConfirmOwners denies it; ${staleExportCheck(e.host)}`
  );
}

/**
 * Read `<root>/CONFIRM_EXPORT_FILE` for each remote. A missing file is no
 * export; an unreadable one is an error line and no export. Two remotes covering
 * one repo: the more recently LISTED one wins for that repo.
 */
export function readRemoteConfirmExports(remotes: { host: string; dir: string }[]): RemoteConfirmIndex {
  const index: RemoteConfirmIndex = { bySlug: new Map(), exports: [], errors: [], paths: [] };
  for (const r of remotes) {
    const path = join(r.dir, CONFIRM_EXPORT_FILE);
    if (!existsSync(path)) continue;
    let file: ConfirmExportFile | null;
    try {
      file = validateExport(JSON.parse(readFileSync(path, "utf8")));
    } catch (e) {
      index.errors.push(`${path}: ${(e as Error).message}`);
      continue;
    }
    if (!file) {
      index.errors.push(`${path}: not a confirm export`);
      continue;
    }
    index.exports.push({
      host: r.host,
      generatedAt: file.generatedAt,
      owners: file.owners.map((o) => o.toLowerCase()),
      ...(file.user ? { user: file.user.toLowerCase() } : {}),
    });
    index.paths!.push(...(file.paths ?? []));
    for (const [slug, list] of Object.entries(file.repos)) {
      const key = slug.toLowerCase();
      const listedAt = file.listedAt[slug] ?? file.generatedAt;
      const prior = index.bySlug.get(key);
      if (prior && Date.parse(prior.listedAt) >= Date.parse(listedAt)) continue;
      index.bySlug.set(key, {
        host: r.host,
        slug,
        generatedAt: file.generatedAt,
        listedAt,
        ...(file.user ? { user: file.user } : {}),
        prs: new Map(list.map((p) => [p.pr, p])),
        ...(file.open?.[slug]?.length ? { open: new Map(file.open[slug]!.map((p) => [p.pr, p])) } : {}),
      });
    }
  }
  return index;
}

/** One exported PR the export's own user merged — a `landed-unledgered` candidate (R13-3). */
export interface ExportedMerge {
  /** The `owner/repo` as the export spells it. */
  slug: string;
  prNumber: number;
  mergedAt: string;
  sha: string;
  subject: string;
  /** The dashboard's label for the remote that pushed the export. */
  host: string;
  /** When that repo's list was fetched. */
  listedAt: string;
}

/**
 * Every PR in the index that the export's user MERGED (`mergedBy` = `user`,
 * case-insensitively). A PR the user authored and someone else merged is not
 * one, and neither is any PR of a file with no `user` (an older exporter).
 */
export function exportedMergesByUser(index: RemoteConfirmIndex | undefined): ExportedMerge[] {
  const out: ExportedMerge[] = [];
  for (const [key, e] of index?.bySlug ?? []) {
    const me = e.user?.toLowerCase();
    if (!me) continue;
    for (const p of e.prs.values()) {
      if (p.mergedBy?.toLowerCase() !== me) continue;
      out.push({ slug: e.slug ?? key, prNumber: p.pr, mergedAt: p.mergedAt, sha: p.sha, subject: p.subject, host: e.host, listedAt: e.listedAt });
    }
  }
  return out.sort((a, b) => b.mergedAt.localeCompare(a.mergedAt) || a.slug.localeCompare(b.slug) || b.prNumber - a.prNumber);
}

/**
 * A PR's head branch as GitHub records it — the shape PR #250's `PrHeadRef`
 * ledger input takes. `mergedAt` is null for an open PR (round 15).
 */
export interface PrHeadRef {
  repo: string;
  prNumber: number;
  headRef: string;
  mergedAt: string | null;
  /** An open head: its repo's `listedAt`, when it was last seen open (fix round 1). */
  seenAt?: string;
}

/**
 * One file's head refs: one per exported PR that carries `headRef`, keyed by
 * the export's slug, then each open PR not also merged (`mergedAt` null). The
 * dashboard reads the index instead (`indexHeadRefs`).
 */
export function exportHeadRefs(file: ConfirmExportFile | null | undefined): PrHeadRef[] {
  const out: PrHeadRef[] = [];
  for (const [repo, list] of Object.entries(file?.repos ?? {})) {
    for (const p of list) {
      if (p.headRef) out.push({ repo, prNumber: p.pr, headRef: p.headRef, mergedAt: p.mergedAt });
    }
    const merged = new Set(list.map((p) => p.pr));
    for (const p of file?.open?.[repo] ?? []) {
      const seenAt = file!.listedAt[repo] ?? file!.generatedAt;
      if (!merged.has(p.pr)) out.push({ repo, prNumber: p.pr, headRef: p.headRef, mergedAt: null, seenAt });
    }
  }
  return out;
}

/**
 * The head refs of every repo in the index — the dashboard's GitHub head
 * source for branch-target review credit (`SqliteStore.prHeadRefs`, which
 * re-keys each slug onto the canonical repo). Every exported PR counts, not
 * only the user's merges: a PR the user authored and a colleague merged was
 * still reviewed from its branch.
 */
export function indexHeadRefs(index: RemoteConfirmIndex | undefined): PrHeadRef[] {
  const out: PrHeadRef[] = [];
  for (const [key, e] of index?.bySlug ?? []) {
    for (const p of e.prs.values()) {
      if (p.headRef) out.push({ repo: e.slug ?? key, prNumber: p.pr, headRef: p.headRef, mergedAt: p.mergedAt });
    }
    // An open PR (round 15), unless the same list has it merged.
    for (const p of e.open?.values() ?? []) {
      if (!e.prs.has(p.pr)) out.push({ repo: e.slug ?? key, prNumber: p.pr, headRef: p.headRef, mergedAt: null, seenAt: e.listedAt });
    }
  }
  return out;
}

/** A PR's GraphQL node id and the PR it names — the ledger's `prNodeIds` input (v31). */
export interface PrNodeId {
  nodeId: string;
  repo: string;
  prNumber: number;
}

/**
 * Every exported PR's node id, by the export's slug — every PR, not only the
 * user's merges, as `indexHeadRefs`. An export from before v31 carries none.
 */
export function indexPrNodeIds(index: RemoteConfirmIndex | undefined): PrNodeId[] {
  const out: PrNodeId[] = [];
  for (const [key, e] of index?.bySlug ?? []) {
    for (const p of e.prs.values()) if (p.nodeId) out.push({ nodeId: p.nodeId, repo: e.slug ?? key, prNumber: p.pr });
  }
  return out;
}

/** The pushed exports as the dashboard reads them, each list built on first read. */
export interface ConfirmExportsView {
  readonly exportedMerges: ExportedMerge[];
  readonly headRefs: PrHeadRef[];
  readonly prNodeIds: PrNodeId[];
  /** Every export's `owners` and `user`, lower-cased: owners `/api/merges` may link through `ghSlugFor`. */
  readonly owners: string[];
}

/**
 * `readRemoteConfirmExports` behind a cache keyed on each export file's mtime
 * and size: a request re-parses only after a push replaced a file, and builds
 * only the lists it reads (v31 fix round 2 — `/api/merges` parsed every file
 * and built the merge list per request).
 */
export function cachedConfirmExports(remotes: () => { host: string; dir: string }[]): () => ConfirmExportsView {
  let sig: string | null = null;
  let view: ConfirmExportsView | null = null;
  return () => {
    const rs = remotes();
    const next = rs
      .map((r) => {
        const path = join(r.dir, CONFIRM_EXPORT_FILE);
        try {
          const st = statSync(path);
          return `${r.host}\0${path}\0${st.mtimeMs}\0${st.size}`;
        } catch {
          return `${r.host}\0${path}\0-`;
        }
      })
      .join("\n");
    if (view && next === sig) return view;
    const index = readRemoteConfirmExports(rs);
    const memo = <T>(build: () => T) => {
      let v: T | undefined;
      return () => (v ??= build());
    };
    const merges = memo(() => exportedMergesByUser(index));
    const heads = memo(() => indexHeadRefs(index));
    const ids = memo(() => indexPrNodeIds(index));
    const owners = memo(() => [...new Set(index.exports.flatMap((e) => (e.user ? [...e.owners, e.user] : e.owners)))]);
    sig = next;
    view = {
      get exportedMerges() {
        return merges();
      },
      get headRefs() {
        return heads();
      },
      get prNodeIds() {
        return ids();
      },
      get owners() {
        return owners();
      },
    };
    return view;
  };
}
