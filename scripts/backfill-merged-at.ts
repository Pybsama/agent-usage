// One-shot backfill of `merge_confirm.merged_at` (migration 21, round-20 P4
// E10) for the rows stored before the refresh wrote it.
//
//   make backup && make backfill-merged-at          # the deployed invocation
//   bun run scripts/backfill-merged-at.ts --config claude-usage.json [--db <path>] [--dry-run] [--no-gh]
//
// MIGRATE FIRST, by restarting serve on the new code: this script opens the
// database raw and refuses one without the columns, so it never migrates
// production itself.
//
// THE MERGE TIME IS GITHUB'S `mergedAt` WHEREVER IT CAN BE HAD (E10 as
// corrected 2026-12-01). A squash commit's committer date is not it: in a
// merge-queue repo it is when the queue built the commit, −67 to +61 min off
// GitHub's merge time (measured). So, per row whose `merged_at` is missing or
// only a committer date (`merged_at_approx = 1`):
//   1. the pushed confirm export's `mergedAt` for that PR and sha;
//   2. for a row with no time at all, the committer date from one `git
//      cat-file --batch` per checkout: written with `merged_at_approx = 1`
//      when a later step does not replace it;
//   3. a stored `pr_head_ref.merged_at` for that slug and PR (GitHub's answer
//      to an earlier head ask), which names no sha: taken only when it
//      corroborates the row's committer date (`ghDateTakes`, review finding
//      g), as every other GitHub path is held to;
//   4. `gh api graphql`, one call per repo per 50 PRs, taken when GitHub's
//      merge commit is the row's sha or its `mergedAt` corroborates the
//      committer date (`ghDateTakes`; skipped with `--no-gh`, and only for PR
//      numbers some session merged: the others never reach a ledger row).
// A row GitHub already dated (a `gh` or `remote-gh` row) is never re-dated
// from git. A missing `gh` or `git`, or one that fails, skips that path for
// those rows and the rest are still written; a rate limit, an auth failure
// or a network failure stops the gh path at once (review finding b).
//
// RUN IT AFTER `make rebuild-pipeline` (review finding i): step 4 asks only
// for PR numbers already in `pipeline_merge_event`, and a rebuild that adds
// merge events leaves their rows to the serve refresh's dating half.
//
// IDEMPOTENT: a row is written only with a better time than it holds (GitHub
// over a committer date over none, `AND sha = ?`), so a second run writes
// nothing, and a serve refresh that dated the row in between wins. It writes
// nothing else and touches no cursor; running it while serve runs is safe
// (SQLite WAL, a busy timeout, one short transaction).
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { loadConfig, remoteRootDir, type SyncConfig } from "../src/config";
import { readRemoteConfirmExports } from "../src/confirm-export";
import {
  checkoutCandidates,
  classifyGhFailure,
  ghFailureOwnerScoped,
  confirmSlugFor,
  ghDateTakes,
  ghNotAllowedReason,
  isoInstant,
} from "../src/merge-confirm";
import { withDerivedRepoPaths } from "../src/repo-derive";

interface Args {
  config: string;
  db: string | null;
  dryRun: boolean;
  gh: boolean;
}

export function parseArgs(argv: string[]): Args {
  const out: Args = { config: "claude-usage.json", db: null, dryRun: false, gh: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = argv[i + 1];
    if ((a === "--config" || a === "--db") && (!next || next.startsWith("--"))) throw new Error(`${a} needs a value`);
    if (a === "--config") out.config = argv[++i]!;
    else if (a === "--db") out.db = argv[++i]!;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--no-gh") out.gh = false;
    else throw new Error(`backfill-merged-at: unknown argument ${a}`);
  }
  return out;
}

export interface UndatedRow {
  project: string;
  prNumber: number;
  sha: string;
  source: string | null;
  /** 1 when the stored `merged_at` is a committer date, 0 GitHub's, null none. */
  approx: number | null;
  mergedAt: string | null;
}

/**
 * The committer instants a `git cat-file --batch` answer holds, by sha. Read
 * as BYTES: each object's header gives its size in bytes, and a commit
 * message may hold multibyte text.
 */
export function parseCatFileBatch(out: Uint8Array): Map<string, string> {
  const dates = new Map<string, string>();
  const dec = new TextDecoder();
  let i = 0;
  while (i < out.length) {
    const nl = out.indexOf(10, i);
    if (nl < 0) break;
    const header = dec.decode(out.subarray(i, nl)).split(" ");
    i = nl + 1;
    if (header.length < 3) continue; // `<sha> missing`, `<sha> ambiguous`
    const size = Number(header[2]);
    if (!Number.isInteger(size) || size < 0) break;
    const body = dec.decode(out.subarray(i, i + size));
    i += size + 1;
    if (header[1] !== "commit") continue;
    const m = /^committer .* (\d+) [+-]\d{4}$/m.exec(body);
    if (m) dates.set(header[0]!, new Date(Number(m[1]) * 1000).toISOString());
  }
  return dates;
}

/**
 * One external call's outcome: its stdout, or why it failed. A non-zero exit
 * is a failure even with stdout, which it then carries as `out`: `gh api`
 * prints an HTTP error body there (fix round 1, finding 1).
 */
export type ProcResult = { ok: true; out: Uint8Array } | { ok: false; error: string; missing?: boolean; out?: Uint8Array };
export type ProcRunner = (argv: string[], stdin?: string) => Promise<ProcResult>;

/**
 * `Bun.spawn`, never throwing: a binary that is not installed throws from the
 * spawn itself, and the first build let that abort the whole run before any
 * computed date was written (round-20 P4 review finding 13).
 */
export const spawnProc: ProcRunner = async (argv, stdin) => {
  // Resolved against the PATH now, not the one the process started with.
  const exe = argv[0]!.includes("/") ? argv[0]! : Bun.which(argv[0]!, { PATH: process.env.PATH ?? "" });
  if (!exe) return { ok: false, error: `${argv[0]} not found on PATH`, missing: true };
  try {
    const proc = Bun.spawn([exe, ...argv.slice(1)], {
      env: process.env,
      stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => proc.kill(), 60_000);
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    // A non-zero exit fails even with stdout: `gh api` prints an HTTP error
    // body there (401, a rate limit). `gh api graphql` also exits 1 when one
    // alias failed and prints the rest, so stdout goes back with the failure.
    if (code !== 0) {
      return { ok: false, error: err.trim() || `${argv[0]} exited ${code}`, ...(out.byteLength ? { out: new Uint8Array(out) } : {}) };
    }
    return { ok: true, out: new Uint8Array(out) };
  } catch (e) {
    return { ok: false, error: (e as Error).message, missing: true };
  }
};

/** The GraphQL query for some PRs of one repo, aliased `p<N>`. */
export function mergedAtQuery(slug: string, prs: readonly number[]): string {
  const [owner, name] = slug.split("/");
  const fields = prs.map((n) => `p${n}: pullRequest(number: ${n}) { mergedAt mergeCommit { oid } }`).join(" ");
  return `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${fields} } }`;
}

/** `mergedAtQuery`'s answer: PR number → GitHub's merge time and commit. */
export function parseMergedAtAnswer(out: string): Map<number, { mergedAt: string; sha: string }> {
  const got = new Map<number, { mergedAt: string; sha: string }>();
  let j: any;
  try {
    j = JSON.parse(out);
  } catch {
    return got;
  }
  for (const [alias, pr] of Object.entries((j?.data?.repository ?? {}) as Record<string, any>)) {
    const n = /^p(\d+)$/.exec(alias);
    const at = isoInstant(pr?.mergedAt);
    const sha = pr?.mergeCommit?.oid;
    if (n && at && typeof sha === "string") got.set(Number(n[1]), { mergedAt: at, sha });
  }
  return got;
}

/** A GraphQL answer whose errors include a rate limit. */
export function graphqlRateLimited(out: string): boolean {
  try {
    const j = JSON.parse(out);
    return Array.isArray(j?.errors) && j.errors.some((e: any) => e?.type === "RATE_LIMITED" || /rate limit/i.test(e?.message ?? ""));
  } catch {
    return /rate limit/i.test(out);
  }
}

/**
 * A `gh api graphql` run that exited non-zero: its stdout when that is a
 * partial answer (a `data` object whose repository resolved: an alias was a
 * PR the repo does not have), else null — and the text to classify the failure
 * by, gh's stderr with the HTTP body's `message` and `status` (`Bad
 * credentials`, 401) and the GraphQL errors' messages — and their `types`
 * (`NOT_FOUND`, `FORBIDDEN`, `RATE_LIMITED`). `repository: null` with
 * `errors` (a missing repo, an org's SAML refusal) is a failure of the whole
 * batch (fix round 2 batch 2, finding 1).
 */
export function ghApiFailure(
  error: string,
  out: Uint8Array | undefined,
): { partial: string | null; text: string; types: string[] } {
  const body = out ? new TextDecoder().decode(out) : "";
  let j: any = null;
  try {
    j = JSON.parse(body);
  } catch {}
  const errors: any[] = Array.isArray(j?.errors) ? j.errors : [];
  const types = errors.map((e) => (typeof e?.type === "string" ? e.type : "")).filter(Boolean);
  // The repository resolved: an answer, even if every alias was a missing PR.
  const repoAnswered = j?.data?.repository !== null && typeof j?.data?.repository === "object";
  if (j?.data && typeof j.data === "object" && (repoAnswered || !errors.length)) return { partial: body, text: error, types };
  const extra = [
    typeof j?.message === "string" ? j.message : "",
    j?.status !== undefined ? `HTTP ${j.status}` : "",
    ...errors.map((e: any) => (typeof e?.message === "string" ? e.message : "")),
  ].filter(Boolean);
  return { partial: null, text: [error, ...extra].join("; ") || body.trim(), types };
}

export interface BackfillReport {
  /** Rows with no `merged_at`, and rows holding only a committer date. */
  undated: number;
  approx: number;
  dated: { export: number; head: number; gh: number; git: number };
  /** The paths that could not run, with why (a missing `gh` or `git`). */
  skipped: string[];
  unresolved: { project: string; prNumber: number; source: string | null }[];
  written: number;
  ms: number;
}

const GRAPHQL_BATCH = 50;

export async function backfillMergedAt(
  db: Database,
  cfg: SyncConfig | null,
  opts: { dryRun: boolean; gh: boolean; run?: ProcRunner },
): Promise<BackfillReport> {
  const t0 = performance.now();
  const run = opts.run ?? spawnProc;
  const cols = db.query("PRAGMA table_info(merge_confirm)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "merged_at") || !cols.some((c) => c.name === "merged_at_approx")) {
    throw new Error(
      "merge_confirm has no merged_at/merged_at_approx column: migration 21 has not run. Restart serve on this " +
        "code (make restart), which migrates the database, then run this again.",
    );
  }
  const rows = db
    .query(
      `SELECT project, pr_number AS prNumber, sha, source, merged_at_approx AS approx, merged_at AS mergedAt
         FROM merge_confirm
        WHERE merged_at IS NULL OR merged_at_approx = 1 ORDER BY project, pr_number`,
    )
    .all() as UndatedRow[];
  const projects = (db.query("SELECT DISTINCT project AS p FROM merge_confirm").all() as { p: string }[]).map((r) => r.p);
  const exact = new Map<UndatedRow, { at: string; via: "export" | "head" | "gh" }>();
  const skipped: string[] = [];
  // A `<checkout>-<suffix>` key (`meadow-api-8359`) has no slug of its own:
  // its checkout's. The serve dating half resolves it the same way.
  const slugOf = (r: UndatedRow) => confirmSlugFor(r.project, cfg?.repoPaths, cfg?.repoUrls, projects);

  // 1. The pushed export's mergedAt for that PR and sha.
  const exports = readRemoteConfirmExports((cfg?.remotes ?? []).map((r) => ({ host: r.host, dir: remoteRootDir(r) })));
  const exported = new Map<string, string>();
  for (const e of exports.bySlug.values()) {
    for (const p of e.prs.values()) {
      const at = isoInstant(p.mergedAt);
      if (at) exported.set(`${p.pr}\x1f${p.sha}`, at);
    }
  }
  for (const r of rows) {
    const at = exported.get(`${r.prNumber}\x1f${r.sha}`);
    if (at) exact.set(r, { at, via: "export" });
  }

  // 2. The committer date, approximate, for rows with no time at all: its
  //    own fallback, and what steps 3 and 4 corroborate when no sha agrees.
  const approx = new Map<UndatedRow, string>();
  const byProject = new Map<string, UndatedRow[]>();
  for (const r of rows) {
    if (r.mergedAt !== null) continue;
    // GitHub's own row whose time GitHub did not give: not re-dated from git.
    if (r.source === "gh" || r.source === "remote-gh") continue;
    byProject.set(r.project, [...(byProject.get(r.project) ?? []), r]);
  }
  let gitDown: string | null = null;
  for (const [project, list] of byProject) {
    if (gitDown) break;
    let left = list;
    for (const path of checkoutCandidates(project, cfg?.repoPaths, projects)) {
      if (!left.length) break;
      const res = await run(["git", "-C", path, "cat-file", "--batch"], [...new Set(left.map((r) => r.sha))].join("\n") + "\n");
      // A non-zero exit's stdout is still read, as the first build did.
      const bytes = res.out;
      if (!bytes) {
        if (!res.ok && res.missing) {
          gitDown = res.error;
          break;
        }
        continue;
      }
      const got = parseCatFileBatch(bytes);
      for (const r of left) {
        const at = got.get(r.sha);
        if (at) approx.set(r, at);
      }
      left = left.filter((r) => !approx.has(r));
    }
  }
  if (gitDown) skipped.push(`git could not run (${gitDown}); the rows it would date stay undated`);

  // 3. GitHub's answer to an earlier head ask, by slug and PR. It names no
  //    merge commit, so only the corroboration half of `ghDateTakes` can take
  //    it (review finding g): a row with no time at all is left to step 4.
  const heads = new Map<string, string>();
  for (const h of db
    .query(`SELECT slug, pr_number AS prNumber, merged_at AS mergedAt FROM pr_head_ref WHERE merged_at IS NOT NULL`)
    .all() as { slug: string; prNumber: number; mergedAt: string }[]) {
    const at = isoInstant(h.mergedAt);
    if (at) heads.set(`${h.slug.toLowerCase()}#${h.prNumber}`, at);
  }
  for (const r of rows) {
    if (exact.has(r)) continue;
    const slug = slugOf(r);
    const at = slug ? heads.get(`${slug.toLowerCase()}#${r.prNumber}`) : undefined;
    if (at && ghDateTakes({ mergedAt: at, sha: "" }, { sha: r.sha, approxAt: r.mergedAt ?? approx.get(r) ?? null })) {
      exact.set(r, { at, via: "head" });
    }
  }

  // 4. gh, batched per repo, for the PR numbers some session merged, and
  //    only of an owner this host may ask, by the serve dating half's rule
  //    (fix round 1, finding 2): a slug a pushed export lists is the export's
  //    to date, an owner a fresh export covers is not asked, nor one
  //    `ghConfirmOwners` does not list.
  if (opts.gh) {
    const merged = new Set(
      (db.query(`SELECT DISTINCT pr_number AS n FROM pipeline_merge_event WHERE pr_number IS NOT NULL`).all() as {
        n: number;
      }[]).map((x) => x.n),
    );
    const bySlug = new Map<string, UndatedRow[]>();
    const nowMs = Date.now();
    const notAsked = new Map<string, string>();
    for (const r of rows) {
      if (exact.has(r) || !merged.has(r.prNumber)) continue;
      const slug = slugOf(r);
      if (!slug) continue;
      const denied = exports.bySlug.has(slug.toLowerCase())
        ? `${slug} is listed by a remote export, which dates it`
        : ghNotAllowedReason(slug, exports, cfg?.ghConfirmOwners, nowMs);
      if (denied) notAsked.set(slug, denied);
      else bySlug.set(slug, [...(bySlug.get(slug) ?? []), r]);
    }
    for (const reason of notAsked.values()) skipped.push(`gh not asked: ${reason}`);
    let ghDown: string | null = null;
    let ghStopped: string | null = null;
    // Owners whose org refused the token (SAML): their other slugs not asked.
    const refusedOwners = new Map<string, string>();
    for (const [slug, list] of bySlug) {
      if (ghDown || ghStopped) break;
      const owner = slug.split("/")[0]!.toLowerCase();
      const refused = refusedOwners.get(owner);
      if (refused) {
        skipped.push(`gh ${slug}: not asked, its owner refused the token (${refused})`);
        continue;
      }
      const prs = [...new Set(list.map((r) => r.prNumber))];
      for (let i = 0; i < prs.length && !ghDown; i += GRAPHQL_BATCH) {
        const res = await run(["gh", "api", "graphql", "-f", `query=${mergedAtQuery(slug, prs.slice(i, i + GRAPHQL_BATCH))}`]);
        let text: string;
        if (res.ok) text = new TextDecoder().decode(res.out);
        else {
          const failure = res.missing ? null : ghApiFailure(res.error, res.out);
          if (failure?.partial) text = failure.partial;
          else {
            // A missing binary, a rate limit, auth or the network is a fact
            // about this host: stop asking, keep everything else.
            const why = failure?.text ?? res.error;
            const types = failure?.types ?? [];
            const kind = res.missing
              ? "gh-missing"
              : types.includes("RATE_LIMITED")
                ? "rate-limit"
                : types.includes("FORBIDDEN") || ghFailureOwnerScoped(why)
                  ? "owner"
                  : types.includes("NOT_FOUND")
                    ? "slug"
                    : classifyGhFailure({ error: why });
            if (kind === "gh-missing") ghDown = res.error;
            else if (kind === "rate-limit" || kind === "auth" || kind === "network") ghStopped = `${kind}: ${why}`;
            else skipped.push(`gh ${slug}: ${why}`);
            if (ghStopped) break;
            // A missing repo, or an org refusing the token, fails every batch
            // of the slug alike (and an org, every slug of its owner).
            if (kind === "owner") refusedOwners.set(owner, why);
            if (kind === "owner" || kind === "slug") break;
            continue;
          }
        }
        // A rate limit can come back as a GraphQL error on stdout too.
        if (graphqlRateLimited(text)) {
          ghStopped = "rate-limit: GraphQL RATE_LIMITED";
          break;
        }
        const got = parseMergedAtAnswer(text);
        for (const r of list) {
          const g = got.get(r.prNumber);
          if (g && !exact.has(r) && ghDateTakes(g, { sha: r.sha, approxAt: r.mergedAt ?? approx.get(r) ?? null })) {
            exact.set(r, { at: g.mergedAt, via: "gh" });
          }
        }
      }
    }
    if (ghDown) skipped.push(`gh could not run (${ghDown}); install or log in to gh and rerun, or pass --no-gh to date from git only`);
    if (ghStopped) skipped.push(`gh stopped (${ghStopped}); the rows left keep the committer date — rerun later`);
  }


  let written = 0;
  if (!opts.dryRun && (exact.size || approx.size)) {
    const setExact = db.query(
      `UPDATE merge_confirm SET merged_at = ?1, merged_at_approx = 0
        WHERE project = ?2 AND pr_number = ?3 AND sha = ?4
          AND (merged_at IS NULL OR merged_at_approx = 1)`,
    );
    const setApprox = db.query(
      `UPDATE merge_confirm SET merged_at = ?1, merged_at_approx = 1
        WHERE project = ?2 AND pr_number = ?3 AND sha = ?4 AND merged_at IS NULL`,
    );
    db.transaction(() => {
      for (const [r, d] of exact) written += setExact.run(d.at, r.project, r.prNumber, r.sha).changes;
      for (const [r, at] of approx) if (!exact.has(r)) written += setApprox.run(at, r.project, r.prNumber, r.sha).changes;
    })();
  }
  const count = (via: string) => [...exact.values()].filter((d) => d.via === via).length;
  return {
    undated: rows.filter((r) => r.mergedAt === null).length,
    approx: rows.filter((r) => r.mergedAt !== null).length,
    dated: { export: count("export"), head: count("head"), gh: count("gh"), git: [...approx.keys()].filter((r) => !exact.has(r)).length },
    skipped,
    unresolved: rows
      .filter((r) => !exact.has(r) && !approx.has(r) && r.mergedAt === null)
      .map((r) => ({ project: r.project, prNumber: r.prNumber, source: r.source })),
    written,
    ms: Math.round(performance.now() - t0),
  };
}

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2));
  const configPath = resolve(args.config);
  const cfg = withDerivedRepoPaths(existsSync(configPath) ? loadConfig(configPath) : null);
  const dbPath = args.db ? resolve(args.db) : cfg?.db ? resolve(dirname(configPath), cfg.db) : null;
  if (!dbPath || !existsSync(dbPath)) {
    console.error(`backfill-merged-at: no database (${dbPath ?? "pass --db or set db in the config"})`);
    process.exit(1);
  }
  console.error(`${args.dryRun ? "Reading" : "Filling merge_confirm.merged_at in"} ${dbPath}`);
  const db = new Database(dbPath);
  db.exec("PRAGMA busy_timeout = 10000");
  try {
    const r = await backfillMergedAt(db, cfg, args);
    const exactN = r.dated.export + r.dated.head + r.dated.gh;
    console.log(
      `merge_confirm rows with no merged_at: ${r.undated}, with a committer date only: ${r.approx}; ` +
        `GitHub's time from the export ${r.dated.export}, stored head asks ${r.dated.head}, gh ${r.dated.gh}; ` +
        `committer date (approximate) ${r.dated.git}; ` +
        `${args.dryRun ? `would write ${exactN + r.dated.git}` : `wrote ${r.written}`}; ` +
        `${r.unresolved.length} left undated; ${r.ms} ms`,
    );
    for (const s of r.skipped) console.log(`  skipped: ${s}`);
    const byProject = new Map<string, number>();
    for (const u of r.unresolved) {
      const k = `${u.project} (${u.source ?? "git"})`;
      byProject.set(k, (byProject.get(k) ?? 0) + 1);
    }
    for (const [p, n] of [...byProject].sort((a, b) => b[1] - a[1])) console.log(`  undated: ${n} × ${p}`);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  } finally {
    db.close();
  }
}
