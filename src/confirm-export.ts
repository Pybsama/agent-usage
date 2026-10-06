// Merge confirmations for repos the dashboard host cannot ask about itself —
// exported on the machine that can, pushed to the one that cannot.
//
// WHY. The mini will never work in EMPLOYER repos (ruled 2026-10-03): it has no
// example-org checkout, and its `gh` is not and will not be authorized for example-org
// SAML SSO, so both of `merge-confirm.ts`'s paths are closed there — `git log`
// has no checkout, and `gh pr view` answers "Resource protected by organization
// SAML enforcement". The laptop has both. So the laptop lists the merged PRs of
// those repos with two `gh pr list` calls per repo (a reachability probe, then
// the search) and writes them to a file; the
// existing transcript push carries the file to the mini (it lives inside the
// pushed tree, `~/.claude/projects/`, and is not a `.jsonl`, so no transcript
// walker reads it; the transport-freshness walk, which reads every file's
// mtime, skips it by name — `isConfirmExportFileName`); the mini's refresher
// reads it and confirms from it, never asking `gh` about an owner a FRESH
// export covers (`CONFIRM_EXPORT_COVERAGE_MAX_MS`).
//
// ONLY RUNE'S OWN PRs (ruled 2026-10-03): the list is `author:@me`, so
// colleagues' merge titles never leave the laptop. A PR Rune merged but did not
// author is therefore not confirmed from the export; the ledger's rows come
// from his own sessions, so that is the rare case.
//
// Both halves live here: the export (`runConfirmExport`, the `confirm-export`
// verb in main.ts) and the reader (`readRemoteConfirmExports`, used by the
// refresher's callers). The file shape is the contract between two machines
// running possibly different builds, so the reader validates every field and
// drops what does not fit rather than trusting it.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "./jsonfile";
import { resolveGhBinary, GH_FALLBACK_PATHS } from "./merge-confirm";
import { PIPELINE_MAX_DAYS } from "./pipeline-ledger";

/** The export's file name, inside a pushed tree (`~/.claude/projects/` on the laptop). */
export const CONFIRM_EXPORT_FILE = ".claude-usage-confirm-export.json";

/** Owners exported when the config names none. */
export const CONFIRM_EXPORT_DEFAULT_OWNERS = ["example-org"] as const;

/** `--limit` for one `gh pr list`; a repo that hits it is reported as truncated. */
export const CONFIRM_EXPORT_GH_LIMIT = 1000;

/** Timeout for each `gh pr list` call (the probe and the search, so a repo's worst case is twice this) — a paginated call, so longer than a `view`. */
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
}

export interface ConfirmExportFile {
  generatedAt: string;
  host: string;
  /** The owners this export speaks for — the mini never asks `gh` about them. */
  owners: string[];
  repos: Record<string, ExportedPr[]>;
  /**
   * Per repo: when its list was last fetched successfully. Equal to
   * `generatedAt` for a repo listed this run; older for one whose call failed
   * and kept its previous list. A file without it reads as `generatedAt`.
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
 * The reachability probe before each list: `gh pr list` WITHOUT `--search`
 * fails on a repo the token cannot read. With `--search` it does not — measured
 * 2026-10-03, a nonexistent slug answers `[]` exit 0, and GitHub search drops
 * SAML-protected results silently — so a lapsed example-org SSO would otherwise
 * replace every list with `[]`. Same GraphQL `repository` query as the `gh pr
 * view` the mini saw fail with "Resource protected by organization SAML
 * enforcement".
 */
const ghRepoProbeArgv = (gh: string, slug: string) =>
  [gh, "pr", "list", "-R", slug, "--state", "merged", "--limit", "1", "--json", "number"];

export type GhListRunner = (
  slug: string,
  sinceDate: string,
  limit: number,
) => Promise<{ ok: boolean; out: string; error?: string }>;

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

/**
 * `gh pr list` of one repo's merged PRs since a date, after the reachability
 * probe (`ghRepoProbeArgv`); a failing probe fails the repo. `author:@me` keeps
 * colleagues' PRs (and their titles) off the export.
 */
export async function spawnGhPrList(
  slug: string,
  sinceDate: string,
  limit: number,
  gh: string | null = resolveGhBinary(),
): ReturnType<GhListRunner> {
  if (!gh) return { ok: false, out: "", error: `gh not found on PATH or at ${GH_FALLBACK_PATHS.join(", ")}` };
  const probe = await spawnGh(ghRepoProbeArgv(gh, slug));
  if (!probe.ok) return { ok: false, out: "", error: `repo not reachable: ${probe.error}` };
  return spawnGh([
    gh, "pr", "list", "-R", slug, "--state", "merged",
    "--search", `merged:>=${sinceDate} author:@me`,
    "--json", "number,title,mergedAt,mergeCommit",
    "--limit", String(limit),
  ]);
}

/** A `gh pr list --json number,title,mergedAt,mergeCommit` answer, or null when it is not one. */
export function parseGhPrList(out: string): ExportedPr[] | null {
  let j: unknown;
  try {
    j = JSON.parse(out);
  } catch {
    return null;
  }
  if (!Array.isArray(j)) return null;
  const prs: ExportedPr[] = [];
  for (const p of j as any[]) {
    const oid = p?.mergeCommit?.oid;
    if (!Number.isInteger(p?.number) || typeof oid !== "string" || !oid || typeof p.mergedAt !== "string") continue;
    const title = typeof p.title === "string" ? p.title.trim() : "";
    prs.push({ pr: p.number, sha: oid, subject: `${title} (#${p.number})`, mergedAt: p.mergedAt });
  }
  return prs.sort((a, b) => b.pr - a.pr);
}

export interface ConfirmExportRepoResult {
  slug: string;
  ok: boolean;
  prs: number;
  /** The repo hit `--limit`: older merges in the window are missing. */
  truncated?: boolean;
  /** Its failed `gh` call's message; the previous file's list was kept, if any. */
  error?: string;
  /** True when a failure kept the previous file's list for this repo. */
  keptPrevious?: boolean;
  /** When this repo's list in the written file was fetched; absent when it has none. */
  listedAt?: string;
}

export interface ConfirmExportResult {
  /** Null when nothing was written: every repo failed (or there were none). */
  written: ConfirmExportFile | null;
  repos: ConfirmExportRepoResult[];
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
 * days by default, the ledger's own horizon, so what drops out is a merge the
 * mini no longer asks about). A repo whose call fails is reported, never fatal,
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
  now?: () => number;
  limit?: number;
}): Promise<ConfirmExportResult> {
  const runGh = opts.runGh ?? spawnGhPrList;
  const limit = opts.limit ?? CONFIRM_EXPORT_GH_LIMIT;
  const sinceDate = opts.sinceIso.slice(0, 10);
  const previous = existsSync(opts.out) ? readPrevious(opts.out) : null;
  const generatedAt = new Date((opts.now ?? Date.now)()).toISOString();
  const repos: Record<string, ExportedPr[]> = {};
  const listedAt: Record<string, string> = {};
  const results: ConfirmExportRepoResult[] = [];
  let anyOk = false;
  for (const slug of opts.slugs) {
    const res = await runGh(slug, sinceDate, limit);
    const prs = res.ok ? parseGhPrList(res.out) : null;
    if (prs) {
      anyOk = true;
      repos[slug] = prs;
      listedAt[slug] = generatedAt;
      results.push({
        slug,
        ok: true,
        prs: prs.length,
        listedAt: generatedAt,
        ...(prs.length >= limit ? { truncated: true } : {}),
      });
      continue;
    }
    const error = res.ok ? "gh answered something that is not a PR list" : res.error ?? "gh failed";
    const kept = previous?.repos[slug];
    const keptAt = kept ? previous!.listedAt[slug] ?? previous!.generatedAt : undefined;
    if (kept) {
      repos[slug] = kept;
      listedAt[slug] = keptAt!;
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
    repos,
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
 * truncated repo — the job runs every 10 minutes into a log nothing rotates.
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
  for (const r of result.repos) {
    if (!r.ok) {
      lines.push(
        `${nowIso} confirm-export: ${r.slug}: gh failed — ${r.error}` +
          (r.keptPrevious ? ` (kept the previous list of ${r.prs}, listed ${r.listedAt})` : ""),
      );
    } else if (r.truncated) {
      lines.push(`${nowIso} confirm-export: ${r.slug}: TRUNCATED at --limit ${r.prs}`);
    }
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
    repos[slug] = list.filter(
      (p: any): p is ExportedPr =>
        Number.isInteger(p?.pr) && p.pr > 0 && typeof p.sha === "string" && /^[0-9a-f]{7,64}$/i.test(p.sha) &&
        typeof p.subject === "string" && !!p.subject && typeof p.mergedAt === "string",
    );
    // Missing or unparseable (a file from before the field): the file's own time.
    const at = rawListed[slug];
    listedAt[slug] = typeof at === "string" && !Number.isNaN(Date.parse(at)) ? at : o.generatedAt;
  }
  const paths = Array.isArray(o.paths)
    ? (o.paths as any[]).filter(
        (p): p is { slug: string; path: string } =>
          typeof p?.slug === "string" && SLUG_RE.test(p.slug) && typeof p.path === "string" && p.path.startsWith("/"),
      ).map((p) => ({ slug: p.slug, path: p.path }))
    : [];
  return { generatedAt: o.generatedAt, host: typeof o.host === "string" ? o.host : "", owners, repos, listedAt, paths };
}

/** One remote export, as the dashboard host reads it. */
export interface RemoteExport {
  /** The dashboard's own label for the remote that pushed it (`remotes[].host`). */
  host: string;
  generatedAt: string;
  /** When THIS repo's list was last fetched — the confirmation's `confirmed_at`. */
  listedAt: string;
  prs: Map<number, ExportedPr>;
}

/** One export file as read: who pushed it, when it was written, whom it speaks for. */
export interface RemoteExportFile {
  host: string;
  generatedAt: string;
  /** Lower-cased. */
  owners: string[];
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
    index.exports.push({ host: r.host, generatedAt: file.generatedAt, owners: file.owners.map((o) => o.toLowerCase()) });
    index.paths!.push(...(file.paths ?? []));
    for (const [slug, list] of Object.entries(file.repos)) {
      const key = slug.toLowerCase();
      const listedAt = file.listedAt[slug] ?? file.generatedAt;
      const prior = index.bySlug.get(key);
      if (prior && Date.parse(prior.listedAt) >= Date.parse(listedAt)) continue;
      index.bySlug.set(key, {
        host: r.host,
        generatedAt: file.generatedAt,
        listedAt,
        prs: new Map(list.map((p) => [p.pr, p])),
      });
    }
  }
  return index;
}
