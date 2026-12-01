/**
 * Round-20 P4, third build (claude-usage #328), fix round 2 batch 2. One
 * `describe` per finding, each red against cc6ba2d for the reason it names.
 *
 * Shapes: the `repository: null` NOT_FOUND body is real gh's, measured
 * 2026-12-01 (`gh api graphql` on a repo that does not exist exits 1 with it
 * on stdout). The abuse-detection, SAML (FORBIDDEN) and INSUFFICIENT_SCOPES
 * bodies are GitHub's documented ones.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backfillMergedAt, ghApiFailure } from "../scripts/backfill-merged-at";
import { MergeConfirmRefresher, classifyGhFailure } from "../src/merge-confirm";
import { SqliteStore } from "../src/store";

const day = (d: number, hh = 12, mm = 0) => new Date(Date.UTC(2026, 10, d, hh, mm)).toISOString();
const enc = (s: string) => new TextEncoder().encode(s);

const NOT_FOUND_BODY = (slug: string) =>
  JSON.stringify({
    data: { repository: null },
    errors: [
      { type: "NOT_FOUND", path: ["repository"], locations: [{ line: 1, column: 9 }], message: `Could not resolve to a Repository with the name '${slug}'.` },
    ],
  });
const SAML_MESSAGE = "Resource protected by organization SAML enforcement. You must grant your Personal Access token access to this organization.";
const SAML_BODY = JSON.stringify({
  data: { repository: null },
  errors: [{ type: "FORBIDDEN", path: ["repository"], extensions: { saml_failure: true }, locations: [{ line: 1, column: 9 }], message: SAML_MESSAGE }],
});
const SCOPES_MESSAGE =
  "Your token has not been granted the required scopes to execute this query. The 'repository' field requires one of the following scopes: ['repo'], but your token has only been granted the: ['read:org'] scopes. Please modify your token's scopes at: https://github.com/settings/tokens.";
const SCOPES_BODY = JSON.stringify({ errors: [{ type: "INSUFFICIENT_SCOPES", locations: [{ line: 1, column: 9 }], message: SCOPES_MESSAGE }] });
const ABUSE_MESSAGE = "You have triggered an abuse detection mechanism. Please wait a few minutes before you try again.";
const ABUSE_BODY = JSON.stringify({
  documentation_url: "https://docs.github.com/rest/overview/resources-in-the-rest-api#secondary-rate-limits",
  message: ABUSE_MESSAGE,
});
const RATE_BODY = JSON.stringify({
  data: { repository: null },
  errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded for user ID 1." }],
});

/** A scratch DB, rows inserted raw with a merge event each (step 4 asks only merged PR numbers). */
function scene() {
  const dir = mkdtempSync(join(tmpdir(), "p4c-f2b2-"));
  const dbPath = join(dir, "u.db");
  new SqliteStore(dbPath).close();
  const db = new Database(dbPath);
  const row = (project: string, pr: number, sha: string) => {
    db.query(
      `INSERT INTO merge_confirm (project, pr_number, sha, subject, confirmed_at, source) VALUES (?, ?, ?, ?, ?, NULL)`,
    ).run(project, pr, sha, `S (#${pr})`, day(28));
    db.query(
      `INSERT INTO pipeline_event (host, session_id, uuid, tool_use_id, seq, timestamp, project, kind, pr_number, repo, quote, markers_version)
       VALUES ('h', 's', ?, ?, 0, ?, ?, 'squash-composed', ?, ?, 'q', 39)`,
    ).run(`u${project}${pr}`, `t${project}${pr}`, day(16), project, pr, project);
  };
  return { db, row, done: () => (db.close(), rmSync(dir, { recursive: true, force: true })) };
}

/**
 * A runner: git finds nothing; gh answers by owner/name. `answers[slug]` is
 * `{ out, error }` for a failed run (exit 1, body on stdout), or "ok" to date
 * every asked PR with sha `s<N>`.
 */
function runner(answers: Record<string, { out: string; error: string } | "ok">) {
  const asked: string[] = [];
  const run = async (argv: string[]) => {
    if (argv[0] === "git") return { ok: false as const, error: "no checkout" };
    const q = argv.find((a) => a.startsWith("query="))!;
    const [, owner, name] = /owner: "([^"]+)", name: "([^"]+)"/.exec(q)!;
    const slug = `${owner}/${name}`;
    asked.push(slug);
    const a = answers[slug] ?? "ok";
    if (a === "ok") {
      const prs = [...q.matchAll(/p(\d+): pullRequest/g)].map((m) => Number(m[1]));
      const repo = Object.fromEntries(prs.map((n) => [`p${n}`, { mergedAt: day(17, 9, 38), mergeCommit: { oid: `s${n}` } }]));
      return { ok: true as const, out: enc(JSON.stringify({ data: { repository: repo } })) };
    }
    return { ok: false as const, error: a.error, out: enc(a.out) };
  };
  return { asked, run };
}

/** FINDING 1: `repository: null` (or no usable PR) with errors is a failure of the slug, not a partial answer. */
describe("finding 1: a whole-batch GraphQL failure is reported and classified", () => {
  test("ghApiFailure: repository null + errors is no partial; a resolved repository with NOT_FOUND aliases still is", () => {
    const gone = ghApiFailure("gh: Could not resolve to a Repository with the name 'o/gone'.", enc(NOT_FOUND_BODY("o/gone")));
    expect(gone.partial).toBeNull();
    expect(gone.text).toContain("Could not resolve to a Repository");
    // The repository resolved, every alias a missing PR: an (empty) answer, not
    // a failure of the slug — real gh answers RuneLind/mimir's batch so.
    const none = JSON.stringify({ data: { repository: { p1: null } }, errors: [{ type: "NOT_FOUND", path: ["repository", "p1"], message: "m" }] });
    expect(ghApiFailure("x", enc(none)).partial).toBe(none);
    const some = JSON.stringify({
      data: { repository: { p1: { mergedAt: day(17), mergeCommit: { oid: "a" } }, p2: null } },
      errors: [{ type: "NOT_FOUND", path: ["repository", "p2"], message: "Could not resolve to a PullRequest with the number of 2." }],
    });
    expect(ghApiFailure("x", enc(some)).partial).toBe(some);
  });

  test("a repo that does not exist: one call for its 51 PRs, a `gh <slug>:` line in skipped, the next slug still dated", async () => {
    const sc = scene();
    try {
      for (let n = 1; n <= 51; n++) sc.row("/gone", n, `s${n}`);
      sc.row("/ok", 500, "s500");
      const { asked, run } = runner({
        "o/gone": { out: NOT_FOUND_BODY("o/gone"), error: "gh: Could not resolve to a Repository with the name 'o/gone'." },
      });
      const cfg = { repoPaths: {}, repoUrls: { "/gone": "o/gone", "/ok": "o/ok" } } as never;
      const r = await backfillMergedAt(sc.db, cfg, { dryRun: false, gh: true, run });
      expect(asked).toEqual(["o/gone", "o/ok"]);
      expect(r.skipped).toHaveLength(1);
      expect(r.skipped[0]).toStartWith("gh o/gone: ");
      expect(r.skipped[0]).toContain("Could not resolve to a Repository");
      expect(r.dated.gh).toBe(1);
    } finally {
      sc.done();
    }
  });

  test("SAML (FORBIDDEN) on one org: its slug reported, the org's other slug not asked, another owner still asked", async () => {
    const sc = scene();
    try {
      sc.row("/a", 1, "s1");
      sc.row("/b", 2, "s2");
      sc.row("/m", 3, "s3");
      const { asked, run } = runner({ "acme/a": { out: SAML_BODY, error: `gh: ${SAML_MESSAGE}` } });
      const cfg = { repoPaths: {}, repoUrls: { "/a": "acme/a", "/b": "acme/b", "/m": "RuneLind/m" } } as never;
      const r = await backfillMergedAt(sc.db, cfg, { dryRun: false, gh: true, run });
      expect(asked).toEqual(["acme/a", "RuneLind/m"]);
      expect(r.skipped.some((l) => l.startsWith("gh acme/a: ") && l.includes("SAML"))).toBe(true);
      expect(r.skipped.some((l) => l.startsWith("gh acme/b: "))).toBe(true);
      expect(r.dated.gh).toBe(1);
    } finally {
      sc.done();
    }
  });

  test("RATE_LIMITED with repository null stops gh", async () => {
    const sc = scene();
    try {
      sc.row("/a", 1, "s1");
      sc.row("/m", 3, "s3");
      const { asked, run } = runner({ "acme/a": { out: RATE_BODY, error: "gh: API rate limit exceeded for user ID 1." } });
      const cfg = { repoPaths: {}, repoUrls: { "/a": "acme/a", "/m": "RuneLind/m" } } as never;
      const r = await backfillMergedAt(sc.db, cfg, { dryRun: false, gh: true, run });
      expect(asked).toEqual(["acme/a"]);
      expect(r.skipped.join("\n")).toContain("gh stopped (rate-limit");
    } finally {
      sc.done();
    }
  });

  test("classified by the errors' types: RATE_LIMITED stops, a FORBIDDEN that is not SAML (an IP allow list) skips the owner", async () => {
    const sc = scene();
    try {
      sc.row("/a", 1, "s1");
      sc.row("/b", 2, "s2");
      sc.row("/m", 3, "s3");
      const ipMessage =
        "Although you appear to have the correct authorization credentials, the `acme` organization has an IP allow list enabled, and your IP address is not permitted to access this resource.";
      const ip = JSON.stringify({ data: { repository: null }, errors: [{ type: "FORBIDDEN", path: ["repository"], message: ipMessage }] });
      const { asked, run } = runner({ "acme/a": { out: ip, error: `gh: ${ipMessage}` } });
      const cfg = { repoPaths: {}, repoUrls: { "/a": "acme/a", "/b": "acme/b", "/m": "RuneLind/m" } } as never;
      const r = await backfillMergedAt(sc.db, cfg, { dryRun: false, gh: true, run });
      expect(asked).toEqual(["acme/a", "RuneLind/m"]);
      expect(r.skipped.some((l) => l.startsWith("gh acme/b: not asked"))).toBe(true);
      // A RATE_LIMITED type whose text names no rate limit still stops gh.
      const typed = JSON.stringify({ data: { repository: null }, errors: [{ type: "RATE_LIMITED", message: "Try again later." }] });
      const two = runner({ "acme/a": { out: typed, error: "gh exited 1" } });
      const r2 = await backfillMergedAt(sc.db, cfg, { dryRun: false, gh: true, run: two.run });
      expect(two.asked).toEqual(["acme/a"]);
      expect(r2.skipped.join("\n")).toContain("gh stopped (rate-limit");
    } finally {
      sc.done();
    }
  });
});

/** FINDING 2: abuse detection is a rate limit; missing scopes and SAML are auth. */
describe("finding 2: abuse detection, INSUFFICIENT_SCOPES and SAML classify as stops", () => {
  test("classifyGhFailure on the documented texts, as gh pr view and gh api print them", () => {
    expect(classifyGhFailure({ error: `gh: ${ABUSE_MESSAGE} (HTTP 403)` })).toBe("rate-limit");
    expect(classifyGhFailure({ error: `GraphQL: ${SCOPES_MESSAGE} (repository)` })).toBe("auth");
    expect(classifyGhFailure({ error: `GraphQL: ${SAML_MESSAGE} (repository)` })).toBe("auth");
    // The backfill's text from the bodies on stdout, stderr saying nothing.
    expect(classifyGhFailure({ error: ghApiFailure("gh exited 1", enc(ABUSE_BODY)).text })).toBe("rate-limit");
    expect(classifyGhFailure({ error: ghApiFailure("gh exited 1", enc(SCOPES_BODY)).text })).toBe("auth");
  });

  test("backfill: the abuse body stops gh after one call", async () => {
    const sc = scene();
    try {
      sc.row("/a", 1, "s1");
      sc.row("/m", 3, "s3");
      const fail = { out: ABUSE_BODY, error: `gh: ${ABUSE_MESSAGE} (HTTP 403)` };
      const { asked, run } = runner({ "acme/a": fail, "RuneLind/m": fail });
      const cfg = { repoPaths: {}, repoUrls: { "/a": "acme/a", "/m": "RuneLind/m" } } as never;
      const r = await backfillMergedAt(sc.db, cfg, { dryRun: false, gh: true, run });
      expect(asked).toHaveLength(1);
      expect(r.skipped.join("\n")).toContain("gh stopped (rate-limit");
    } finally {
      sc.done();
    }
  });

  test("backfill: INSUFFICIENT_SCOPES stops gh after one call", async () => {
    const sc = scene();
    try {
      sc.row("/a", 1, "s1");
      sc.row("/m", 3, "s3");
      const fail = { out: SCOPES_BODY, error: `gh: ${SCOPES_MESSAGE}` };
      const { asked, run } = runner({ "acme/a": fail, "RuneLind/m": fail });
      const cfg = { repoPaths: {}, repoUrls: { "/a": "acme/a", "/m": "RuneLind/m" } } as never;
      const r = await backfillMergedAt(sc.db, cfg, { dryRun: false, gh: true, run });
      expect(asked).toHaveLength(1);
      expect(r.skipped.join("\n")).toContain("gh stopped (auth");
    } finally {
      sc.done();
    }
  });

  const headOpts = (nowMs: number, runGh: unknown, merged: { repo: string; prNumber: number }[], undated: unknown[] = []) => ({
    sink: { upsertMergeConfirm: () => true, upsertPrHeadRef: () => true, upsertPrHeadMiss: () => true, setMergedAt: () => true },
    repos: [],
    repoPaths: {},
    repoUrls: { "/a": "acme/a", "/b": "acme/b", "/m": "RuneLind/m" },
    sinceIso: day(1),
    merged,
    undated,
    knownHeads: [],
    ghOwners: ["acme", "RuneLind"],
    runGh,
    now: () => nowMs,
  });
  const headOk = (pr: number) => ({ ok: true, out: JSON.stringify({ state: "MERGED", headRefName: `b${pr}`, mergedAt: day(17), mergeCommit: { oid: `s${pr}` } }) });

  test("head half: SAML on one org holds that org only; another owner's PR is still asked", async () => {
    const calls: string[] = [];
    const runGh = async (slug: string, pr: number) => {
      calls.push(`${slug}#${pr}`);
      return slug.startsWith("acme/") ? { ok: false, out: "", error: `GraphQL: ${SAML_MESSAGE} (repository)` } : headOk(pr);
    };
    const r = await new MergeConfirmRefresher(0).refresh(
      headOpts(Date.parse(day(25)), runGh, [
        { repo: "/a", prNumber: 1 },
        { repo: "/b", prNumber: 2 },
        { repo: "/m", prNumber: 3 },
      ]) as never,
      true,
    );
    expect(calls).toEqual(["acme/a#1", "RuneLind/m#3"]);
    expect(r.heads).toMatchObject({ asked: 2, recorded: 1, deferred: 1, failed: { auth: 1 } });
  });

  test("an owner hold set by the head half stops the dating half for that owner, in the same refresh", async () => {
    const calls: string[] = [];
    const runGh = async (slug: string, pr: number) => {
      calls.push(`${slug}#${pr}`);
      return slug.startsWith("acme/") ? { ok: false, out: "", error: `GraphQL: ${SAML_MESSAGE} (repository)` } : headOk(pr);
    };
    const undated = [{ project: "/b", prNumber: 2, sha: "s2", approxAt: day(20) }];
    await new MergeConfirmRefresher(0).refresh(headOpts(Date.parse(day(25)), runGh, [{ repo: "/a", prNumber: 1 }], undated) as never, true);
    expect(calls).toEqual(["acme/a#1"]);
  });

  test("an owner hold set by the dating half stops the head half for that owner at the next refresh", async () => {
    const calls: string[] = [];
    const runGh = async (slug: string, pr: number) => {
      calls.push(`${slug}#${pr}`);
      return slug.startsWith("acme/") ? { ok: false, out: "", error: `GraphQL: ${SAML_MESSAGE} (repository)` } : headOk(pr);
    };
    const r = new MergeConfirmRefresher(0);
    const t0 = Date.parse(day(25));
    await r.refresh(headOpts(t0, runGh, [], [{ project: "/a", prNumber: 1, sha: "s1", approxAt: day(20) }]) as never, true);
    expect(calls).toEqual(["acme/a#1"]);
    calls.length = 0;
    await r.refresh(headOpts(t0 + 10 * 60_000, runGh, [{ repo: "/b", prNumber: 2 }]) as never, true);
    expect(calls).toEqual([]);
  });

  test("a SAML answer ends an expired host hold; a later answer from that owner ends its owner hold", async () => {
    const r = new MergeConfirmRefresher(0);
    const holds = (r as any).headHold as Map<string, { failures: number; untilMs: number }>;
    const t0 = Date.parse(day(25));
    holds.set("*", { failures: 2, untilMs: t0 - 1 });
    let saml = true;
    const runGh = async (_slug: string, pr: number) => (saml ? { ok: false, out: "", error: `GraphQL: ${SAML_MESSAGE} (repository)` } : headOk(pr));
    await r.refresh(headOpts(t0, runGh, [{ repo: "/a", prNumber: 1 }]) as never, true);
    expect(holds.has("*")).toBe(false);
    expect(holds.get("acme/*")?.failures).toBe(1);
    // Inside the owner hold: not asked, and not counted deferred (as a held PR).
    const held = await r.refresh(headOpts(t0 + 10 * 60_000, runGh, [{ repo: "/a", prNumber: 1 }]) as never, true);
    expect(held.heads).toBeUndefined();
    saml = false;
    await r.refresh(headOpts(t0 + 2 * 3_600_000, runGh, [{ repo: "/a", prNumber: 1 }]) as never, true);
    expect(holds.has("acme/*")).toBe(false);
  });

  test("head half: INSUFFICIENT_SCOPES stops every head ask", async () => {
    const calls: string[] = [];
    const runGh = async (slug: string, pr: number) => (calls.push(`${slug}#${pr}`), { ok: false, out: "", error: `GraphQL: ${SCOPES_MESSAGE} (repository)` });
    const r = await new MergeConfirmRefresher(0).refresh(
      headOpts(Date.parse(day(25)), runGh, [
        { repo: "/a", prNumber: 1 },
        { repo: "/m", prNumber: 3 },
      ]) as never,
      true,
    );
    expect(calls).toEqual(["acme/a#1"]);
    expect(r.heads).toMatchObject({ asked: 1, deferred: 1, failed: { auth: 1 } });
  });

  test("dating half: SAML on one org holds that org only; abuse detection stops the half", async () => {
    const calls: string[] = [];
    const runGh = async (slug: string, pr: number) => {
      calls.push(`${slug}#${pr}`);
      if (slug.startsWith("acme/")) return { ok: false, out: "", error: `GraphQL: ${SAML_MESSAGE} (repository)` };
      return { ok: true, out: JSON.stringify({ state: "MERGED", mergedAt: day(20, 12, 10), mergeCommit: { oid: `s${pr}` } }) };
    };
    const undated = [
      { project: "/a", prNumber: 1, sha: "s1", approxAt: day(20) },
      { project: "/b", prNumber: 2, sha: "s2", approxAt: day(20) },
      { project: "/m", prNumber: 3, sha: "s3", approxAt: day(20) },
    ];
    const r = await new MergeConfirmRefresher(0).refresh(headOpts(Date.parse(day(25)), runGh, [], undated) as never, true);
    expect(calls).toEqual(["acme/a#1", "RuneLind/m#3"]);
    expect(r.dated).toMatchObject({ asked: 2, dated: 1 });
    expect(r.dated?.stopped).toBeUndefined();

    const calls2: string[] = [];
    const abuse = async (slug: string, pr: number) => (calls2.push(`${slug}#${pr}`), { ok: false, out: "", error: `gh: ${ABUSE_MESSAGE} (HTTP 403)` });
    const r2 = await new MergeConfirmRefresher(0).refresh(headOpts(Date.parse(day(25)), abuse, [], undated) as never, true);
    expect(calls2).toEqual(["acme/a#1"]);
    expect(r2.dated).toMatchObject({ asked: 1, stopped: "rate-limit" });
  });
});

/** FINDING 3: the head half honours the dating half's live host hold. */
describe("finding 3: a live dating host hold stops the head half", () => {
  test("dating rate-limited at T; at T+10min the head half asks nothing and keeps its own hold count", async () => {
    const calls: string[] = [];
    const runGh = async (slug: string, pr: number) => {
      calls.push(`${slug}#${pr}`);
      return { ok: false, out: "", error: "gh: API rate limit exceeded for user ID 1. (HTTP 403)" };
    };
    const opts = (nowMs: number, merged: { repo: string; prNumber: number }[]) => ({
      sink: { upsertMergeConfirm: () => true, upsertPrHeadRef: () => true, setMergedAt: () => true },
      repos: [],
      repoPaths: {},
      repoUrls: { "/mimir": "RuneLind/mimir", "/m": "RuneLind/muninn" },
      sinceIso: day(1),
      undated: [{ project: "/mimir", prNumber: 900, sha: "m0", approxAt: day(20) }],
      merged,
      knownHeads: [],
      ghOwners: ["RuneLind"],
      runGh,
      now: () => nowMs,
    });
    const r = new MergeConfirmRefresher(0);
    const t0 = Date.parse(day(25));
    const first = await r.refresh(opts(t0, []) as never, true);
    expect(first.dated).toMatchObject({ asked: 1, stopped: "rate-limit" });
    calls.length = 0;
    const later = await r.refresh(opts(t0 + 10 * 60_000, [{ repo: "/m", prNumber: 77 }]) as never, true);
    expect(calls).toEqual([]);
    expect(later.heads).toMatchObject({ asked: 0, deferred: 1 });
    // The head half's own backoff count is untouched by the other half's hold.
    expect((r as any).headHold.has("*")).toBe(false);
  });
});
