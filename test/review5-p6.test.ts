// Review 5, P6: merge-row links. Read-time only (D6: no re-keying of
// `row.repo`; D7: no markers bump).
//
//   1. `/api/merges` links a row through `repoUrls`, a literal `owner/repo`
//      key, then `ghSlugFor` for a covered owner: `ghConfirmOwners` or an
//      export's `owners` / `user` (finding 7).
//   2. The plan rollup's ledger reads `repoUrls` like `/api/pipeline` (finding 10).
//   3. The confirm export stamps `listedAt` per repo after its `gh` call, and
//      the refresh line reads a repo listed that run as listed (C).
//
// Every fixture is synthetic. Host labels are `mini` / `macpro`.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIRM_EXPORT_FILE, readRemoteConfirmExports, runConfirmExport, type GhListRunner } from "../src/confirm-export";
import { formatConfirmLine, mergeCoordinateResolver, MergeConfirmRefresher } from "../src/merge-confirm";
import { LivePlanIndex } from "../src/planlive";
import { canonicalRepoUrls, PlanRollupIndex, type PlanRollupStore } from "../src/planrollup";
import { startServer, type RunningServer } from "../src/server";
import { SqliteStore } from "../src/store";
import { seedPlanStore, writePlanDir } from "./plan-fixture";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-review5-p6-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ev = (
  s: SqliteStore,
  o: { sessionId: string; kind: string; ts: string; repo: string; prNumber?: number | null; uuid: string; toolUseId?: string; quote?: string },
) =>
  s.upsertPipelineEvent({
    host: "macpro",
    sessionId: o.sessionId,
    uuid: o.uuid,
    toolUseId: o.toolUseId ?? `tu-${o.uuid}`,
    seq: 0,
    timestamp: o.ts,
    project: o.repo.startsWith("/") ? o.repo : "/w/proj",
    kind: o.kind as never,
    prNumber: o.prNumber ?? null,
    repo: o.repo,
    quote: o.quote ?? "gh pr merge",
    markersVersion: 1,
  });

describe("1. /api/merges links through the merges-only map", () => {
  let running: RunningServer | null = null;
  let s: SqliteStore;
  let base: string;

  /** One landed `gh pr merge` in its own session. */
  const merge = (sessionId: string, repo: string, pr: number, at: string) => {
    ev(s, { sessionId, kind: "merge-cmd", ts: at, repo, prNumber: pr, uuid: `${sessionId}-m`, toolUseId: `tu-${sessionId}` });
    ev(s, { sessionId, kind: "merge-ok", ts: at.replace(":00.000Z", ":01.000Z"), repo, uuid: `${sessionId}-ok`, toolUseId: `tu-${sessionId}`, quote: "merged" });
  };

  /** Serve the seeded store with an export (or none) and `ghConfirmOwners` (or none). */
  const serve = async (opts: { export?: Record<string, unknown> | null; ghConfirmOwners?: string[] }) => {
    const remoteRoot = join(dir, "remote");
    mkdirSync(remoteRoot, { recursive: true });
    if (opts.export) {
      writeFileSync(
        join(remoteRoot, CONFIRM_EXPORT_FILE),
        JSON.stringify({ generatedAt: new Date().toISOString(), host: "example-laptop", repos: {}, listedAt: {}, ...opts.export }),
      );
    }
    running = await startServer({
      store: s,
      port: 0,
      host: "127.0.0.1",
      roots: [{ dir: remoteRoot, host: "macpro", remote: true }],
      heartbeatPath: null,
      rateLimitsDir: join(dir, "no-ratelimits"),
      intervalMinutes: 600,
      repoPaths: {
        "example-org/console": "/w/acme/console",
        "RuneLind/tool": "/w/priv/tool",
        "stranger/thing": "/w/other/thing",
      },
      repoUrls: { "/w/configured": "RuneLind/configured" },
      ...(opts.ghConfirmOwners ? { ghConfirmOwners: opts.ghConfirmOwners } : {}),
    });
    base = `http://127.0.0.1:${running.port}`;
  };

  beforeEach(() => {
    s = new SqliteStore(join(dir, "p6.db"), { host: "macpro", knownHosts: ["mini", "macpro"] });
    // A checkout only `repoPaths` names, under an owner the export lists...
    merge("s-acme", "/w/acme/console", 5, "2026-11-10T10:00:00.000Z");
    // ...under the export's own user (and `ghConfirmOwners`)...
    merge("s-own", "/w/priv/tool", 6, "2026-11-10T11:00:00.000Z");
    // ...under an owner nobody covers...
    merge("s-foreign", "/w/other/thing", 7, "2026-11-10T12:00:00.000Z");
    // ...a slug-keyed row of an uncovered owner: a literal key links as itself...
    merge("s-slug", "nobody/none", 8, "2026-11-10T13:00:00.000Z");
    // ...and a `repoUrls` checkout, which every configuration links.
    merge("s-conf", "/w/configured", 9, "2026-11-10T14:00:00.000Z");
  });
  afterEach(() => {
    running?.stop();
    running = null;
    s.close();
  });

  const get = async (q: string) => (await (await fetch(`${base}/api/merges?${q}`)).json()) as any;
  const urls = (body: any) => body.merges.map((m: any) => [m.sessionId, m.url]);
  const SESSIONS = "sessions=s-acme,s-own,s-foreign,s-slug,s-conf";
  const PRS = `prs=${encodeURIComponent("example-org/console#5,RuneLind/tool#6,stranger/thing#7,nobody/none#8,RuneLind/configured#9")}`;

  test("?sessions= with an export naming owners and user: both covered, a stranger is not", async () => {
    await serve({ export: { owners: ["example-org"], user: "RuneLind" } });
    expect(urls(await get(SESSIONS))).toEqual([
      ["s-acme", "https://github.com/example-org/console/pull/5"],
      ["s-own", "https://github.com/RuneLind/tool/pull/6"],
      ["s-foreign", null],
      ["s-slug", "https://github.com/nobody/none/pull/8"],
      ["s-conf", "https://github.com/RuneLind/configured/pull/9"],
    ]);
  });

  test("?prs= finds the same rows by coordinate, with the same url", async () => {
    await serve({ export: { owners: ["example-org"], user: "RuneLind" } });
    const body = await get(PRS);
    expect(urls(body)).toEqual([
      ["s-acme", "https://github.com/example-org/console/pull/5"],
      ["s-own", "https://github.com/RuneLind/tool/pull/6"],
      ["s-slug", "https://github.com/nobody/none/pull/8"],
      ["s-conf", "https://github.com/RuneLind/configured/pull/9"],
    ]);
    // `stranger/thing` is linked by nothing: the owner rule is what kept it out.
    expect(body.unmapped).toEqual(["stranger/thing#7"]);
  });

  test("an export without `user`: ghConfirmOwners still covers its owner", async () => {
    await serve({ export: { owners: ["example-org"] }, ghConfirmOwners: ["RuneLind"] });
    expect(urls(await get(SESSIONS))).toEqual([
      ["s-acme", "https://github.com/example-org/console/pull/5"],
      ["s-own", "https://github.com/RuneLind/tool/pull/6"],
      ["s-foreign", null],
      ["s-slug", "https://github.com/nobody/none/pull/8"],
      ["s-conf", "https://github.com/RuneLind/configured/pull/9"],
    ]);
    expect(urls(await get(PRS))[1]).toEqual(["s-own", "https://github.com/RuneLind/tool/pull/6"]);
  });

  test("no export at all: ghConfirmOwners repos still link, compared case-insensitively", async () => {
    await serve({ export: null, ghConfirmOwners: ["runelind"] });
    expect(urls(await get(SESSIONS))).toEqual([
      ["s-acme", null],
      ["s-own", "https://github.com/RuneLind/tool/pull/6"],
      ["s-foreign", null],
      ["s-slug", "https://github.com/nobody/none/pull/8"],
      ["s-conf", "https://github.com/RuneLind/configured/pull/9"],
    ]);
  });

  test("no export and no ghConfirmOwners: only repoUrls and literal keys link", async () => {
    await serve({ export: null });
    expect(urls(await get(SESSIONS))).toEqual([
      ["s-acme", null],
      ["s-own", null],
      ["s-foreign", null],
      ["s-slug", "https://github.com/nobody/none/pull/8"],
      ["s-conf", "https://github.com/RuneLind/configured/pull/9"],
    ]);
  });
});

describe("1b. mergeCoordinateResolver's order", () => {
  // `RuneLind/x` (a fork's origin) and `example-org/x` share one checkout.
  const repoPaths = { "RuneLind/x": "/w/x", "example-org/x": "/w/x" };
  const resolve = mergeCoordinateResolver({
    configured: canonicalRepoUrls({ "/w/conf": "acme/conf" }, repoPaths),
    repoPaths,
    repoUrls: { "/w/conf": "acme/conf" },
    covered: ["RuneLind", "EXAMPLE-ORG"],
  });

  test("a literal example-org/x key keeps example-org/x, not the slug its checkout also has", () => {
    expect(resolve("example-org/x")).toBe("example-org/x");
  });

  test("repoUrls first, then ghSlugFor for a covered owner, else null", () => {
    expect(resolve("/w/conf")).toBe("acme/conf");
    expect(resolve("/w/x")).toBe("RuneLind/x");
    expect(resolve("/w/unknown")).toBeNull();
    const uncovered = mergeCoordinateResolver({ configured: new Map(), repoPaths, repoUrls: undefined, covered: ["example-org"] });
    expect(uncovered("/w/x")).toBeNull();
  });
});

describe("2. the plan rollup's ledger reads repoUrls", () => {
  test("PlanRollupIndex hands config.repoUrls to pipelineLedgerInput", () => {
    const store = new SqliteStore(join(dir, "rollup.db"), { host: "mini" });
    try {
      seedPlanStore(store);
      const planDir = writePlanDir(dir);
      const index = new LivePlanIndex({ planDir, muninnUrl: null });
      index.refresh(store);
      const seen: unknown[] = [];
      const spy = new Proxy(store, {
        get(target, prop) {
          if (prop === "pipelineLedgerInput") {
            return (since: string, opts: { repoUrls?: unknown }) => {
              seen.push(opts.repoUrls);
              return target.pipelineLedgerInput(since, opts as never);
            };
          }
          const v = (target as never)[prop];
          return typeof v === "function" ? (v as Function).bind(target) : v;
        },
      }) as PlanRollupStore;
      const repoUrls = { "/w/acme/console": "example-org/console" };
      new PlanRollupIndex({ planDir, repoUrls }).refresh(spy, index.corpus());
      expect(seen).toEqual([repoUrls]);
    } finally {
      store.close();
    }
  });
});

describe("3. listedAt is stamped per repo, after its gh call", () => {
  const T0 = Date.parse("2026-11-19T11:40:00.000Z");
  const iso = (ms: number) => new Date(ms).toISOString();
  const ghList = (number: number) =>
    JSON.stringify([
      {
        number,
        title: `PR ${number}`,
        mergedAt: "2026-11-19T10:00:00Z",
        mergeCommit: { oid: `abcdef${number}` },
        author: { login: "RuneLind" },
        mergedBy: { login: "RuneLind" },
      },
    ]);

  test("through the remote refresh: a repo listed this run reads listed, a failing one reads failing", async () => {
    let clock = T0;
    const out = join(dir, CONFIRM_EXPORT_FILE);
    const base = { out, owners: ["example-org"], host: "macpro", sinceIso: "2026-08-01T00:00:00Z", whoami: async () => ({ ok: true, login: "RuneLind" }), now: () => clock };
    // Each `gh` call takes a minute.
    const ok: GhListRunner = async (slug) => {
      clock += 60_000;
      return { ok: true, out: ghList(slug === "example-org/a" ? 1 : slug === "example-org/b" ? 2 : 3), openOut: "[]" };
    };
    // Run 1 lists a and b. `example-org/c` fails with no previous list: absent from the file.
    const first = await runConfirmExport({
      ...base,
      slugs: ["example-org/a", "example-org/b", "example-org/c"],
      runGh: async (slug, since, limit) => (slug === "example-org/c" ? { ok: false, out: "", error: "SSO" } : ok(slug, since, limit)),
    });
    expect(first.written?.generatedAt).toBe(iso(T0));
    expect(first.written?.listedAt).toEqual({ "example-org/a": iso(T0 + 60_000), "example-org/b": iso(T0 + 120_000) });
    expect(first.repos.map((r) => r.listedAt)).toEqual([iso(T0 + 60_000), iso(T0 + 120_000), undefined]);

    // Run 2, ten minutes later: a is listed again, b fails and keeps run 1's list and stamp.
    clock = T0 + 600_000;
    await runConfirmExport({
      ...base,
      slugs: ["example-org/a", "example-org/b", "example-org/c"],
      runGh: async (slug, since, limit) => (slug === "example-org/a" ? ok(slug, since, limit) : { ok: false, out: "", error: "SSO" }),
    });
    const file = JSON.parse(readFileSync(out, "utf8"));
    expect(file.generatedAt).toBe(iso(T0 + 600_000));
    expect(file.listedAt).toEqual({ "example-org/a": iso(T0 + 660_000), "example-org/b": iso(T0 + 120_000) });

    const report = await new MergeConfirmRefresher(0).refresh({
      sink: { upsertMergeConfirm: () => true },
      repos: ["example-org/a", "example-org/b", "example-org/c"],
      repoPaths: undefined,
      unconfirmed: [
        { repo: "example-org/a", prNumber: 1 },
        { repo: "example-org/b", prNumber: 2 },
        { repo: "example-org/c", prNumber: 3 },
      ],
      sinceIso: "2026-09-01T00:00:00Z",
      now: () => T0 + 700_000,
      remoteExports: readRemoteConfirmExports([{ host: "macpro", dir }]),
    });
    const line = (repo: string) => formatConfirmLine(report.repos.find((r) => r.repo === repo)!);
    // Listed this run, a minute after the file's start: not failing.
    expect(line("example-org/a")).toContain(`listed ${iso(T0 + 660_000)}`);
    expect(line("example-org/a")).not.toMatch(/OLDER|keeps failing/);
    // Its call failed: the carried-forward stamp predates the file.
    expect(line("example-org/b")).toContain(`listed ${iso(T0 + 120_000)}, OLDER than the file's ${iso(T0 + 600_000)}: its gh list keeps failing there`);
    // Failed with no previous list: not in the export at all, so no remote line.
    expect(line("example-org/c")).toMatch(/not in any export/);
  });

  test("a file from before per-repo stamps (no listedAt) reads listed", async () => {
    writeFileSync(
      join(dir, CONFIRM_EXPORT_FILE),
      JSON.stringify({
        generatedAt: iso(T0),
        host: "macpro",
        owners: ["example-org"],
        repos: { "example-org/a": [{ pr: 1, sha: "abcdef1", subject: "PR 1", mergedAt: "2026-11-19T10:00:00Z" }] },
      }),
    );
    const report = await new MergeConfirmRefresher(0).refresh({
      sink: { upsertMergeConfirm: () => true },
      repos: ["example-org/a"],
      repoPaths: undefined,
      unconfirmed: [{ repo: "example-org/a", prNumber: 1 }],
      sinceIso: "2026-09-01T00:00:00Z",
      now: () => T0 + 60_000,
      remoteExports: readRemoteConfirmExports([{ host: "macpro", dir }]),
    });
    const line = formatConfirmLine(report.repos[0]!);
    expect(line).toContain(`listed ${iso(T0)}`);
    expect(line).not.toMatch(/OLDER/);
  });
});

describe("the acceptance list is pinned", () => {
  test("review 5's 780 PR coordinates", () => {
    const list = readFileSync(join(import.meta.dir, "fixtures", "review5-p6-prs.txt"), "utf8").split("\n").filter(Boolean);
    expect(list.length).toBe(780);
    expect(new Set(list).size).toBe(780);
    expect(list.every((c) => /^[^/\s#]+\/[^/\s#]+#[1-9]\d*$/.test(c))).toBe(true);
  });
});
