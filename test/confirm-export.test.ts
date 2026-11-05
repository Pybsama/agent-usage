// Round-12 follow-up: merge confirmation for EMPLOYER repos runs on the laptop
// and is pushed to the mini, whose `gh` never asks a example-org PR again.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONFIRM_EXPORT_GH_FIRST_LIMIT,
  parseGhPrListCounted,
  spawnGhPrList,
  CONFIRM_EXPORT_FILE,
  exportSlugs,
  formatExportLog,
  parseGhPrList,
  readRemoteConfirmExports,
  runConfirmExport,
  staleExportLine,
  type ConfirmExportFile,
  type GhListRunner,
  type GhWhoami,
} from "../src/confirm-export";
import { formatConfirmLine, ghNotAllowedReason, MergeConfirmRefresher, refreshFromServe } from "../src/merge-confirm";
import {
  buildConfirmIndex,
  buildPipelineLedger,
  confirmFor,
  repoAliasMap,
  type LedgerConfirm,
} from "../src/pipeline-ledger";
import { PIPELINE_MARKERS_VERSION, type PipelineEvent } from "../src/pipeline-markers";
import { SqliteStore } from "../src/store";
import { parseConfig } from "../src/config";
import { newestFileMtimeMs } from "../src/server";

const scratch = () => mkdtempSync(join(tmpdir(), "claude-usage-confirm-export-"));

const ghList = (prs: { number: number; title: string; oid: string | null }[]) =>
  JSON.stringify(
    prs.map((p) => ({
      number: p.number,
      title: p.title,
      mergedAt: "2026-10-01T13:53:11Z",
      mergeCommit: p.oid ? { oid: p.oid } : null,
      author: { login: "RuneLind" },
      mergedBy: { login: "RuneLind" },
    })),
  );

/** The `gh api user` lookup, answered without a `gh` (R13-3). */
const me: GhWhoami = async () => ({ ok: true, login: "RuneLind" });

describe("confirm-export: the laptop half", () => {
  test("exportSlugs: repoPaths keys and repoUrls values whose owner is exported, one per repo", () => {
    const slugs = exportSlugs(
      ["example-org"],
      {
        "example-org/meadow-api": "/acme/meadow-api",
        "RuneLind/muninn": "/src/muninn",
        "/acme/meadow-api-claude": "/acme/meadow-api",
      },
      { "/acme/meadow-web": "example-org/meadow-web", "/x": "EXAMPLE-ORG/meadow-api" },
    );
    expect(slugs).toEqual(["example-org/meadow-api", "example-org/meadow-web"]);
  });

  test("parseGhPrList: a merged PR with a merge commit becomes `<title> (#N)`; others are dropped", () => {
    expect(
      parseGhPrList(
        ghList([
          { number: 3523, title: " 8307 Avvist vedtaksfatting ", oid: "de3fc6153d" },
          { number: 1, title: "no commit", oid: null },
        ]),
      ),
    ).toEqual([
      { pr: 3523, sha: "de3fc6153d", subject: "8307 Avvist vedtaksfatting (#3523)", mergedAt: "2026-10-01T13:53:11Z", author: "RuneLind", mergedBy: "RuneLind" },
    ]);
    expect(parseGhPrList("not json")).toBeNull();
    expect(parseGhPrList("{}")).toBeNull();
  });

  test("runConfirmExport writes the file shape atomically, one gh list per repo", async () => {
    const dir = scratch();
    try {
      const out = join(dir, CONFIRM_EXPORT_FILE);
      const calls: string[] = [];
      const runGh: GhListRunner = async (slug, since, limit) => {
        calls.push(`${slug} ${since} ${limit}`);
        return {
          ok: true,
          out: slug.endsWith("api")
            ? ghList([{ number: 3523, title: "8307 Avvist vedtaksfatting", oid: "de3fc6153d" }])
            : ghList([{ number: 358, title: "Test", oid: "b7c8602816" }]),
        };
      };
      const res = await runConfirmExport({
        whoami: me,
        out,
        slugs: ["example-org/meadow-api", "example-org/meadow-e2e-tests"],
        owners: ["example-org"],
        host: "example-laptop",
        sinceIso: "2026-07-05T10:00:00.000Z",
        runGh,
        now: () => Date.parse("2026-10-03T12:00:00Z"),
      });
      expect(calls).toEqual(["example-org/meadow-api 2026-07-05 1000", "example-org/meadow-e2e-tests 2026-07-05 1000"]);
      const file = JSON.parse(readFileSync(out, "utf8")) as ConfirmExportFile;
      expect(file).toEqual({
        generatedAt: "2026-10-03T12:00:00.000Z",
        host: "example-laptop",
        owners: ["example-org"],
        user: "RuneLind",
        repos: {
          "example-org/meadow-api": [
            { pr: 3523, sha: "de3fc6153d", subject: "8307 Avvist vedtaksfatting (#3523)", mergedAt: "2026-10-01T13:53:11Z", author: "RuneLind", mergedBy: "RuneLind" },
          ],
          "example-org/meadow-e2e-tests": [
            { pr: 358, sha: "b7c8602816", subject: "Test (#358)", mergedAt: "2026-10-01T13:53:11Z", author: "RuneLind", mergedBy: "RuneLind" },
          ],
        },
        listedAt: {
          "example-org/meadow-api": "2026-10-03T12:00:00.000Z",
          "example-org/meadow-e2e-tests": "2026-10-03T12:00:00.000Z",
        },
        // No `repoPaths` handed in: no checkout pairs (round-13 R13-2).
        paths: [],
      });
      expect(res.written).toEqual(file);
      // Temp + rename: nothing but the file itself is left behind.
      expect(readdirSync(dir)).toEqual([CONFIRM_EXPORT_FILE]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a failed repo is reported and keeps the previous list; a total failure writes nothing", async () => {
    const dir = scratch();
    try {
      const out = join(dir, CONFIRM_EXPORT_FILE);
      const base = { out, owners: ["example-org"], host: "h", sinceIso: "2026-07-05T00:00:00Z" };
      await runConfirmExport({
        whoami: me,
        ...base,
        slugs: ["example-org/a", "example-org/b"],
        runGh: async (slug) => ({ ok: true, out: ghList([{ number: slug === "example-org/a" ? 1 : 2, title: "t", oid: "abcdef1" }]) }),
      });
      const before = readFileSync(out, "utf8");
      const partial = await runConfirmExport({
        whoami: me,
        ...base,
        slugs: ["example-org/a", "example-org/b"],
        runGh: async (slug) =>
          slug === "example-org/a"
            ? { ok: true, out: ghList([{ number: 3, title: "t", oid: "abcdef3" }]) }
            : { ok: false, out: "", error: "GraphQL: Resource protected by organization SAML enforcement" },
      });
      expect(partial.repos[1]).toMatchObject({ slug: "example-org/b", ok: false, keptPrevious: true, prs: 1 });
      expect(partial.written!.repos["example-org/b"]!.map((p) => p.pr)).toEqual([2]);
      expect(partial.written!.repos["example-org/a"]!.map((p) => p.pr)).toEqual([3]);
      const afterPartial = readFileSync(out, "utf8");
      expect(afterPartial).not.toBe(before);
      const total = await runConfirmExport({
        whoami: me,
        ...base,
        slugs: ["example-org/a", "example-org/b"],
        runGh: async () => ({ ok: false, out: "", error: "offline" }),
      });
      expect(total.written).toBeNull();
      expect(readFileSync(out, "utf8")).toBe(afterPartial);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("config: confirmExportOwners and ghConfirmOwners parse, and a non-list refuses", () => {
    const cfg = parseConfig(JSON.stringify({ ghConfirmOwners: ["RuneLind"], confirmExportOwners: ["example-org"] }));
    expect(cfg.ghConfirmOwners).toEqual(["RuneLind"]);
    expect(cfg.confirmExportOwners).toEqual(["example-org"]);
    expect(() => parseConfig(JSON.stringify({ ghConfirmOwners: "RuneLind" }))).toThrow(/ghConfirmOwners/);
    expect(parseConfig("{}").ghConfirmOwners).toBeUndefined();
  });
});

const exportFile = (
  generatedAt: string,
  repos: ConfirmExportFile["repos"],
  owners = ["example-org"],
  listedAt: Record<string, string> = {},
): ConfirmExportFile => ({
  generatedAt,
  host: "example-laptop",
  owners,
  repos,
  listedAt: Object.fromEntries(Object.keys(repos).map((slug) => [slug, listedAt[slug] ?? generatedAt])),
});

/** The clock every mini-half test runs at: two hours after the fixtures' exports. */
const NOW = Date.parse("2026-10-03T12:00:00Z");

const pr3523 = { pr: 3523, sha: "de3fc6153d", subject: "8307 Avvist vedtaksfatting (#3523)", mergedAt: "2026-10-01T13:53:11Z" };
const pr358 = { pr: 358, sha: "b7c8602816", subject: "Test (#358)", mergedAt: "2026-10-01T13:53:11Z" };

describe("confirm-export: the mini half", () => {
  test("readRemoteConfirmExports: per remote root; missing is nothing, broken is an error, newer wins", () => {
    const dir = scratch();
    try {
      const a = join(dir, "a");
      const b = join(dir, "b");
      const c = join(dir, "c");
      for (const d of [a, b, c]) mkdirSync(d);
      writeFileSync(join(a, CONFIRM_EXPORT_FILE), JSON.stringify(exportFile("2026-10-03T10:00:00Z", { "example-org/meadow-api": [pr3523] })));
      writeFileSync(
        join(b, CONFIRM_EXPORT_FILE),
        JSON.stringify(exportFile("2026-10-02T10:00:00Z", { "example-org/meadow-api": [], "example-org/x": [{ ...pr358, sha: "zz" }] })),
      );
      writeFileSync(join(c, CONFIRM_EXPORT_FILE), "{");
      const idx = readRemoteConfirmExports([
        { host: "macpro", dir: a },
        { host: "other", dir: b },
        { host: "broken", dir: c },
        { host: "none", dir: join(dir, "missing") },
      ]);
      expect(idx.bySlug.get("example-org/meadow-api")).toMatchObject({ host: "macpro", generatedAt: "2026-10-03T10:00:00Z" });
      expect([...idx.bySlug.get("example-org/meadow-api")!.prs.keys()]).toEqual([3523]);
      // A non-hex sha is dropped by validation, never confirmed.
      expect(idx.bySlug.get("example-org/x")!.prs.size).toBe(0);
      expect(idx.exports.map((e) => [e.host, e.owners])).toEqual([
        ["macpro", ["example-org"]],
        ["other", ["example-org"]],
      ]);
      expect(idx.errors).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ghNotAllowedReason: an export's owner, then the allowlist", () => {
    const idx = {
      bySlug: new Map(),
      exports: [{ host: "macpro", generatedAt: "2026-10-03T10:00:00Z", owners: ["example-org"] }],
      errors: [],
    };
    expect(ghNotAllowedReason("example-org/meadow-web", idx, undefined, NOW)).toMatch(/confirmed by macpro's remote export/);
    expect(ghNotAllowedReason("example-org/meadow-web", undefined, ["RuneLind"])).toMatch(/not in ghConfirmOwners/);
    expect(ghNotAllowedReason("runelind/muninn", undefined, ["RuneLind"])).toBeNull();
    expect(ghNotAllowedReason("acme/x", undefined, undefined)).toBeNull();
  });

  test("the refresher confirms no-checkout repos from the export, asks gh nothing for example-org, and is idempotent", async () => {
    const dir = scratch();
    const store = new SqliteStore(join(dir, "u.db"), { host: "mini" });
    try {
      const pe = (over: Partial<PipelineEvent>): PipelineEvent => ({
        host: "mini",
        sessionId: "s",
        uuid: `u-${over.toolUseId}`,
        toolUseId: "",
        seq: 0,
        timestamp: "2026-10-01T13:52:05.000Z",
        // A session elsewhere, so each row's repo key is explicit (PR #240's rule).
        project: "/src/elsewhere",
        kind: "squash-composed",
        prNumber: null,
        repo: null,
        quote: "q",
        markersVersion: PIPELINE_MARKERS_VERSION,
        ...over,
      });
      store.upsertPipelineEvent(pe({ toolUseId: "t1", prNumber: 3523, repo: "/acme/meadow-api", quote: "8307 Avvist vedtaksfatting i saken (#3523)" }));
      store.upsertPipelineEvent(pe({ toolUseId: "t2", prNumber: 358, repo: "example-org/meadow-e2e-tests", quote: "Test (#358)" }));
      store.upsertPipelineEvent(pe({ toolUseId: "t3", prNumber: 77, repo: "example-org/meadow-web", quote: "Web (#77)" }));
      store.upsertPipelineEvent(pe({ toolUseId: "t4", prNumber: 9, repo: "RuneLind/muninn", quote: "Nine (#9)" }));
      const repoPaths = {
        "example-org/meadow-api": "/acme/meadow-api",
        "example-org/meadow-e2e-tests": "/acme/meadow-e2e-tests",
        "example-org/meadow-web": "/acme/meadow-web",
      };
      const aliases = repoAliasMap(repoPaths);
      const since = "2026-09-01T00:00:00Z";
      const remote = join(dir, "remote");
      mkdirSync(remote);
      writeFileSync(
        join(remote, CONFIRM_EXPORT_FILE),
        JSON.stringify(exportFile("2026-10-03T10:00:00Z", { "example-org/meadow-api": [pr3523], "example-org/meadow-e2e-tests": [pr358] })),
      );
      const asked: string[] = [];
      const refresher = new MergeConfirmRefresher(0);
      const refresh = () =>
        refresher.refresh({
          sink: store,
          repos: store.pipelineRepoKeys(since, aliases),
          repoPaths,
          unconfirmed: store.pipelineUnconfirmedPrs(since, aliases),
          sinceIso: since,
          isCheckout: () => false,
          now: () => NOW,
          remoteExports: readRemoteConfirmExports([{ host: "macpro", dir: remote }]),
          runGh: async (slug, pr) => {
            asked.push(`${slug}#${pr}`);
            return { ok: false, out: "", error: "GraphQL: Resource protected by organization SAML enforcement" };
          },
        });
      const first = await refresh();
      // Only RuneLind is asked; meadow-web's owner is spoken for by the export.
      expect(asked).toEqual(["RuneLind/muninn#9"]);
      const byRepo = Object.fromEntries(first.repos.map((r) => [r.repo, r]));
      expect(byRepo["/acme/meadow-api"]).toMatchObject({ via: "remote", confirmed: 1, changed: 1, remoteHost: "macpro", skipped: null });
      expect(byRepo["/acme/meadow-e2e-tests"]).toMatchObject({ via: "remote", confirmed: 1, changed: 1 });
      expect(byRepo["/acme/meadow-web"]).toMatchObject({ skipped: "gh-not-allowed", scanned: 0 });
      expect(formatConfirmLine(byRepo["/acme/meadow-web"]!)).toMatch(/not in any export: owner example-org is confirmed by macpro/);
      expect(formatConfirmLine(byRepo["/acme/meadow-api"]!)).toMatch(/from macpro.s export \(example-org\/meadow-api listed 2026-10-03T10:00:00Z\)/);
      expect(store.pipelineUnconfirmedPrs(since, aliases).map((u) => `${u.repo}#${u.prNumber}`).sort()).toEqual([
        "/acme/meadow-web#77",
        "RuneLind/muninn#9",
      ]);
      // Rows keyed on the ledger's canonical key, source remote-gh, confirmed_at = generatedAt.
      expect(
        store.db.query("SELECT project, pr_number, sha, source, confirmed_at FROM merge_confirm ORDER BY pr_number").all(),
      ).toEqual([
        { project: "/acme/meadow-e2e-tests", pr_number: 358, sha: "b7c8602816", source: "remote-gh", confirmed_at: "2026-10-03T10:00:00Z" },
        { project: "/acme/meadow-api", pr_number: 3523, sha: "de3fc6153d", source: "remote-gh", confirmed_at: "2026-10-03T10:00:00Z" },
      ]);
      // A reworded composed subject reads merged through the loose subject check (v25, #244).
      const ledger = buildPipelineLedger(store.pipelineLedgerInput(since, { repoPaths }));
      expect(ledger.merges.find((m) => m.prNumber === 3523)!.state).toBe("merged");
      expect(ledger.merges.find((m) => m.prNumber === 358)!.state).toBe("merged");
      // Idempotent: a second pass over the same export changes nothing.
      const second = await refresher.refresh({
        sink: store,
        repos: store.pipelineRepoKeys(since, aliases),
        repoPaths,
        unconfirmed: [
          { repo: "/acme/meadow-api", prNumber: 3523 },
          { repo: "/acme/meadow-e2e-tests", prNumber: 358 },
        ],
        sinceIso: since,
        isCheckout: () => false,
        now: () => NOW,
        remoteExports: readRemoteConfirmExports([{ host: "macpro", dir: remote }]),
      });
      expect(second.repos.reduce((n, r) => n + r.changed, 0)).toBe(0);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ghConfirmOwners alone skips example-org with no budget spent and no re-ask mark", async () => {
    const asked: string[] = [];
    const refresher = new MergeConfirmRefresher(0);
    const opts = (ghOwners?: string[]) => ({
      sink: { upsertMergeConfirm: () => {} },
      repos: ["example-org/meadow-api", "RuneLind/muninn"],
      repoPaths: undefined,
      unconfirmed: [
        { repo: "example-org/meadow-api", prNumber: 3523 },
        { repo: "RuneLind/muninn", prNumber: 9 },
      ],
      sinceIso: "2026-09-01T00:00:00Z",
      ...(ghOwners ? { ghOwners } : {}),
      runGh: async (slug: string, pr: number) => {
        asked.push(`${slug}#${pr}`);
        return { ok: true, out: JSON.stringify({ state: "OPEN" }) };
      },
    });
    const r = await refresher.refresh(opts(["RuneLind"]));
    expect(asked).toEqual(["RuneLind/muninn#9"]);
    expect(r.repos[0]).toMatchObject({ repo: "example-org/meadow-api", skipped: "gh-not-allowed", scanned: 0 });
    // No hour-long hold was recorded for the skipped PR: lifting the allowlist asks it at once.
    asked.length = 0;
    await refresher.refresh(opts());
    expect(asked).toEqual(["example-org/meadow-api#3523"]);
  });

  test("refreshFromServe reads the exports when due and passes the owner allowlist through", async () => {
    const written: LedgerConfirm[] = [];
    const asked: string[] = [];
    let loads = 0;
    const report = await refreshFromServe(new MergeConfirmRefresher(0), {
      store: {
        upsertMergeConfirm: (c) => void written.push(c),
        pipelineRepoKeys: () => ["example-org/meadow-api", "acme/x"],
        pipelineUnconfirmedPrs: () => [
          { repo: "example-org/meadow-api", prNumber: 3523 },
          { repo: "acme/x", prNumber: 1 },
        ],
      },
      repoPaths: undefined,
      nowMs: NOW,
      loadRemoteExports: () => {
        loads++;
        return {
          bySlug: new Map([
            [
              "example-org/meadow-api",
              { host: "macpro", generatedAt: "2026-10-03T10:00:00Z", listedAt: "2026-10-03T10:00:00Z", prs: new Map([[3523, pr3523]]) },
            ],
          ]),
          exports: [{ host: "macpro", generatedAt: "2026-10-03T10:00:00Z", owners: ["example-org"] }],
          errors: [],
        };
      },
      ghOwners: ["RuneLind"],
      runGh: async (slug, pr) => {
        asked.push(`${slug}#${pr}`);
        return { ok: true, out: "{}" };
      },
      log: () => {},
    })!;
    expect(loads).toBe(1);
    expect(asked).toEqual([]);
    expect(written.map((c) => [c.project, c.prNumber, c.source])).toEqual([["example-org/meadow-api", 3523, "remote-gh"]]);
    expect(report.repos.find((r) => r.repo === "acme/x")).toMatchObject({ skipped: "gh-not-allowed" });
  });

  test("a remote-gh confirmation is held to the loose subject check on every key (v25, #244)", () => {
    const c: LedgerConfirm = {
      project: "/acme/meadow-api",
      prNumber: 3523,
      sha: "de3fc61",
      subject: "8307 Avvist vedtaksfatting (#3523)",
      confirmedAt: "2026-10-03T10:00:00Z",
      source: "remote-gh",
    };
    const index = buildConfirmIndex([c], (r) => r, []);
    const row = (subject: string, repoExplicit: boolean) => ({ repo: "/acme/meadow-api", prNumber: 3523, subject, repoExplicit });
    // Explicit key or fallback: a loose subject match, and nothing looser.
    for (const explicit of [true, false]) {
      expect(confirmFor(index, row("8307 Avvist vedtaksfatting i saken (#3523)", explicit), true)).toBe(c);
      expect(confirmFor(index, row("Something else entirely (#3523)", explicit), true)).toBeNull();
    }
  });
});

// Fix round 1 (PR #246 review): author scope, per-repo freshness, the
// transport gauge, a bounded coverage, extra slugs, and one log line per run.
describe("confirm-export fix round 1", () => {
  const T0 = "2026-10-03T10:00:00.000Z";
  const T1 = "2026-10-03T10:10:00.000Z";
  const H = 3_600_000;

  /** The real CLI against a fake `gh` on PATH that logs its argv and fails for `*\/broken`. */
  const runCli = (dir: string, config: object) => {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const log = join(dir, "gh.log");
    writeFileSync(
      join(bin, "gh"),
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> '${log}'`,
        `case "$*" in *broken*) echo 'GraphQL: Resource protected by organization SAML enforcement' >&2; exit 1;; esac`,
        `case "$*" in "api user"*) echo RuneLind; exit 0;; esac`,
        `echo '[{"number":1,"title":"t","mergedAt":"2026-10-01T00:00:00Z","mergeCommit":{"oid":"abcdef1"},"author":{"login":"RuneLind"},"mergedBy":{"login":"RuneLind"},"headRefName":"b"}]'`,
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "gh"), 0o755);
    const cfgPath = join(dir, "cfg.json");
    // A transcript root of its own, so `repo-derive.ts` reads no real checkout.
    writeFileSync(cfgPath, JSON.stringify({ localRoot: join(dir, "projects"), ...config }));
    const out = join(dir, "projects", CONFIRM_EXPORT_FILE);
    const proc = Bun.spawnSync({
      cmd: [process.execPath, "run", join(import.meta.dir, "..", "src", "main.ts"), "confirm-export", "--config", cfgPath, "--out", out],
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    return {
      code: proc.exitCode,
      stdout: proc.stdout.toString().trim().split("\n").filter(Boolean),
      ghCalls: readFileSync(log, "utf8").trim().split("\n"),
      out,
    };
  };

  test("the CLI lists every merged PR (no author:@me, R13-3) after one gh api user lookup", () => {
    const dir = scratch();
    try {
      const r = runCli(dir, { repoPaths: { "example-org/meadow-api": "/nowhere/a", "example-org/meadow-web": "/nowhere/b" } });
      expect(r.code).toBe(0);
      // Per repo: the reachability probe (the open list), then the merged list.
      const lists = r.ghCalls.filter((c) => c.includes("--state merged"));
      expect(lists).toHaveLength(2);
      // One login lookup per run, then two calls per repo.
      expect(r.ghCalls).toHaveLength(5);
      expect(r.ghCalls[0]).toBe("api user --jq .login");
      for (const call of lists) {
        expect(call).toContain("--json number,title,mergedAt,mergeCommit,mergedBy,author,headRefName,id ");
        expect(call).not.toContain("--search");
      }
      // ...and the file carries this host's checkout of each repo (round-13 R13-2).
      expect((JSON.parse(readFileSync(r.out, "utf8")) as ConfirmExportFile).paths).toEqual([
        { slug: "example-org/meadow-api", path: "/nowhere/a" },
        { slug: "example-org/meadow-web", path: "/nowhere/b" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("the CLI prints one summary line per run plus one per failing repo", () => {
    const dir = scratch();
    try {
      const r = runCli(dir, {
        repoPaths: { "example-org/meadow-api": "/nowhere/a", "example-org/meadow-web": "/nowhere/b", "example-org/broken": "/nowhere/c" },
      });
      expect(r.code).toBe(0);
      expect(r.stdout).toHaveLength(2);
      expect(r.stdout[0]).toMatch(/confirm-export: wrote .* 2 of 3 repos listed, 2 merged PRs since .*\(meadow-api 1, meadow-web 1\); 1 failed$/);
      expect(r.stdout[1]).toMatch(/example-org\/broken: gh failed — repo not reachable: GraphQL: Resource protected/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("confirmExportRepos: parsed from config and listed whatever its owner", () => {
    const cfg = parseConfig(JSON.stringify({ confirmExportRepos: ["example-org/meadow-gizmo", "acme/x"] }));
    expect(cfg.confirmExportRepos).toEqual(["example-org/meadow-gizmo", "acme/x"]);
    expect(() => parseConfig(JSON.stringify({ confirmExportRepos: ["not-a-slug"] }))).toThrow(/confirmExportRepos/);
    expect(
      exportSlugs(["example-org"], { "example-org/meadow-api": "/a" }, undefined, ["example-org/meadow-gizmo", "EXAMPLE-ORG/meadow-api", "acme/x"]),
    ).toEqual(["acme/x", "example-org/meadow-api", "example-org/meadow-gizmo"]);
  });

  test("listedAt: a repo listed this run carries the run's time; a failing one keeps its previous list's time", async () => {
    const dir = scratch();
    try {
      const out = join(dir, CONFIRM_EXPORT_FILE);
      const base = { out, owners: ["example-org"], host: "h", sinceIso: "2026-07-05T00:00:00Z", slugs: ["example-org/a", "example-org/b"] };
      const ok: GhListRunner = async () => ({ ok: true, out: ghList([{ number: 1, title: "t", oid: "abcdef1" }]) });
      await runConfirmExport({ ...base, whoami: me, runGh: ok, now: () => Date.parse(T0) });
      const second = await runConfirmExport({
        whoami: me,
        ...base,
        now: () => Date.parse(T1),
        runGh: async (slug) => (slug === "example-org/b" ? { ok: false, out: "", error: "SSO" } : ok(slug, "", 0)),
      });
      const file = JSON.parse(readFileSync(out, "utf8")) as ConfirmExportFile;
      expect(file.generatedAt).toBe(T1);
      expect(file.listedAt).toEqual({ "example-org/a": T1, "example-org/b": T0 });
      expect(second.repos[1]).toMatchObject({ slug: "example-org/b", keptPrevious: true, listedAt: T0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("listedAt: the mini confirms at the repo's listedAt and its report line says the list is older than the file", async () => {
    const dir = scratch();
    try {
      writeFileSync(
        join(dir, CONFIRM_EXPORT_FILE),
        JSON.stringify(exportFile(T1, { "example-org/meadow-api": [pr3523] }, ["example-org"], { "example-org/meadow-api": T0 })),
      );
      const written: LedgerConfirm[] = [];
      const report = await new MergeConfirmRefresher(0).refresh({
        sink: { upsertMergeConfirm: (c) => void written.push(c) },
        repos: ["example-org/meadow-api"],
        repoPaths: undefined,
        unconfirmed: [{ repo: "example-org/meadow-api", prNumber: 3523 }],
        sinceIso: "2026-09-01T00:00:00Z",
        now: () => Date.parse(T1) + 60_000,
        remoteExports: readRemoteConfirmExports([{ host: "macpro", dir }]),
      });
      expect(written.map((c) => c.confirmedAt)).toEqual([T0]);
      const line = formatConfirmLine(report.repos[0]!);
      expect(line).toContain(`listed ${T0}`);
      expect(line).toMatch(/OLDER than the file's/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the transport gauge's walk skips the confirm export and its temp files", () => {
    const dir = scratch();
    try {
      const at = (iso: string) => Date.parse(iso) / 1000;
      const touch = (name: string, iso: string) => {
        writeFileSync(join(dir, name), "x");
        utimesSync(join(dir, name), at(iso), at(iso));
      };
      touch("session.jsonl", "2026-01-01T00:00:00Z");
      touch(CONFIRM_EXPORT_FILE, "2026-06-01T00:00:00Z");
      touch(`.${CONFIRM_EXPORT_FILE}.4242.tmp`, "2026-06-02T00:00:00Z");
      touch(`.${CONFIRM_EXPORT_FILE}.Ab12Cd`, "2026-06-03T00:00:00Z");
      expect(newestFileMtimeMs(dir)).toBe(Date.parse("2026-01-01T00:00:00Z"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a fresh export names a example-org key no export lists as 'not in any export'", () => {
    const dir = scratch();
    try {
      writeFileSync(join(dir, CONFIRM_EXPORT_FILE), JSON.stringify(exportFile(T0, { "example-org/meadow-api": [pr3523] })));
      const idx = readRemoteConfirmExports([{ host: "macpro", dir }]);
      const why = ghNotAllowedReason("example-org/meadow-gizmo", idx, undefined, Date.parse(T0) + H);
      expect(why).toMatch(/example-org\/meadow-gizmo is not in any export/);
      expect(
        formatConfirmLine({ repo: "example-org/meadow-gizmo", path: null, skipped: "gh-not-allowed", scanned: 0, confirmed: 0, changed: 0, error: why! }),
      ).toMatch(/not in any export/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an export past the coverage limit no longer covers its owners, and the serve log says so once", async () => {
    const dir = scratch();
    try {
      const path = join(dir, CONFIRM_EXPORT_FILE);
      writeFileSync(path, JSON.stringify(exportFile(T0, { "example-org/meadow-api": [pr3523] })));
      const t0 = Date.parse(T0);
      // Unit level: fresh covers, stale does not, and the allowlist still denies.
      const idx = readRemoteConfirmExports([{ host: "macpro", dir }]);
      expect(ghNotAllowedReason("example-org/meadow-web", idx, undefined, t0 + 23 * H)).not.toBeNull();
      expect(ghNotAllowedReason("example-org/meadow-web", idx, undefined, t0 + 25 * H)).toBeNull();
      expect(ghNotAllowedReason("example-org/meadow-web", idx, ["RuneLind"], t0 + 25 * H)).toMatch(/not in ghConfirmOwners/);

      const asked: string[] = [];
      const logs: string[] = [];
      const refresher = new MergeConfirmRefresher(0);
      const tick = (nowMs: number, ghOwners?: string[]) =>
        refreshFromServe(refresher, {
          store: {
            upsertMergeConfirm: () => {},
            pipelineRepoKeys: () => ["example-org/meadow-web"],
            pipelineUnconfirmedPrs: () => [{ repo: "example-org/meadow-web", prNumber: 77 }],
          },
          repoPaths: undefined,
          nowMs,
          loadRemoteExports: () => readRemoteConfirmExports([{ host: "macpro", dir }]),
          ...(ghOwners ? { ghOwners } : {}),
          runGh: async (slug, pr) => {
            asked.push(`${slug}#${pr}`);
            return { ok: true, out: JSON.stringify({ state: "OPEN" }) };
          },
          log: (l) => void logs.push(l),
        });
      await tick(t0 + 25 * H);
      expect(asked).toEqual(["example-org/meadow-web#77"]);
      await tick(t0 + 26 * H);
      const warns = logs.filter((l) => /confirm export is .* old/.test(l));
      expect(warns).toHaveLength(1);
      expect(warns[0]).toMatch(/macpro's confirm export is 25\.0 h old/);
      // The laptop exports again: one "fresh again" line, and example-org is covered once more.
      writeFileSync(path, JSON.stringify(exportFile(new Date(t0 + 26.5 * H).toISOString(), { "example-org/meadow-api": [pr3523] })));
      asked.length = 0;
      await tick(t0 + 27 * H + 2 * H);
      expect(asked).toEqual([]);
      expect(logs.filter((l) => /fresh again/.test(l))).toHaveLength(1);
      // Stale, but ghConfirmOwners still denies gh outright.
      asked.length = 0;
      const denied = await refreshFromServe(new MergeConfirmRefresher(0), {
        store: {
          upsertMergeConfirm: () => {},
          pipelineRepoKeys: () => ["example-org/meadow-web"],
          pipelineUnconfirmedPrs: () => [{ repo: "example-org/meadow-web", prNumber: 77 }],
        },
        repoPaths: undefined,
        nowMs: t0 + 60 * H,
        loadRemoteExports: () => readRemoteConfirmExports([{ host: "macpro", dir }]),
        ghOwners: ["RuneLind"],
        runGh: async (slug, pr) => {
          asked.push(`${slug}#${pr}`);
          return { ok: true, out: "{}" };
        },
        log: () => {},
      })!;
      expect(asked).toEqual([]);
      expect(denied.repos[0]).toMatchObject({ skipped: "gh-not-allowed" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("confirm-export fix round 2", () => {
  const T0 = "2026-10-03T10:00:00.000Z";
  const H = 3_600_000;

  /** Same fake `gh` as round 1's `runCli`, reached through the real CLI. */
  const runCli = (dir: string, config: object, previous: ConfirmExportFile) => {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const log = join(dir, "gh.log");
    writeFileSync(
      join(bin, "gh"),
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> '${log}'`,
        `case "$*" in *gone*) echo "GraphQL: Could not resolve to a Repository with the name 'example-org/gone'. (repository)" >&2; exit 1;; esac`,
        `case "$*" in "api user"*) echo RuneLind; exit 0;; esac`,
        `echo '[{"number":1,"title":"t","mergedAt":"2026-10-01T00:00:00Z","mergeCommit":{"oid":"abcdef1"},"author":{"login":"RuneLind"},"mergedBy":{"login":"RuneLind"},"headRefName":"b"}]'`,
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "gh"), 0o755);
    const cfgPath = join(dir, "cfg.json");
    // A transcript root of its own, so `repo-derive.ts` reads no real checkout.
    writeFileSync(cfgPath, JSON.stringify({ localRoot: join(dir, "projects"), ...config }));
    mkdirSync(join(dir, "projects"), { recursive: true });
    const out = join(dir, "projects", CONFIRM_EXPORT_FILE);
    writeFileSync(out, JSON.stringify(previous));
    const proc = Bun.spawnSync({
      cmd: [process.execPath, "run", join(import.meta.dir, "..", "src", "main.ts"), "confirm-export", "--config", cfgPath, "--out", out],
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    return { code: proc.exitCode, stdout: proc.stdout.toString().trim().split("\n").filter(Boolean), out };
  };

  test("a repo whose probe fails is a FAILED repo that keeps its list", () => {
    const dir = scratch();
    try {
      const r = runCli(
        dir,
        { repoPaths: { "example-org/meadow-api": "/nowhere/a", "example-org/gone": "/nowhere/g" } },
        exportFile(T0, { "example-org/gone": [{ ...pr358, pr: 9, subject: "old (#9)" }] }),
      );
      expect(r.code).toBe(0);
      expect(r.stdout[0]).toMatch(/1 of 2 repos listed, 1 merged PRs .*\(meadow-api 1\); 1 failed$/);
      expect(r.stdout[1]).toMatch(/example-org\/gone: gh failed — repo not reachable: GraphQL: Could not resolve .*kept the previous list of 1, listed 2026-10-03T10:00:00.000Z/);
      const file = JSON.parse(readFileSync(r.out, "utf8")) as ConfirmExportFile;
      expect(file.repos["example-org/gone"]!.map((p) => p.pr)).toEqual([9]);
      expect(file.listedAt["example-org/gone"]).toBe(T0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("the stale WARN and report line say what to check on the exporting host", () => {
    const e = { host: "macpro", generatedAt: T0, owners: ["example-org"] };
    const warn = new MergeConfirmRefresher(0).noteExportAges({ bySlug: new Map(), exports: [e], errors: [] }, Date.parse(T0) + 60 * H);
    expect(warn).toHaveLength(1);
    for (const line of [warn[0]!, staleExportLine(e, Date.parse(T0) + 60 * H)]) {
      expect(line).toContain("check whether macpro is asleep");
      expect(line).toMatch(/confirm-export job is failing \(claude-usage-confirm-export\.\{out,err\}\.log .* on macpro\)/);
    }
  });

  test("a covered repo's report line says only PRs the exporter's user authored or merged are exported (R13-3)", () => {
    const line = formatConfirmLine({
      repo: "example-org/meadow-api", path: null, skipped: null, scanned: 2, confirmed: 1, changed: 1,
      via: "remote", slug: "example-org/meadow-api", remoteHost: "macpro", generatedAt: T0, listedAt: T0,
    });
    expect(line).toContain("only PRs macpro's gh user authored or merged are exported");
  });

  // Pins: behavior already correct at f69bc98.
  test("m9: two exports of one slug — the later listedAt wins, not the later generatedAt", () => {
    const dir = scratch();
    try {
      const a = join(dir, "a");
      const b = join(dir, "b");
      mkdirSync(a);
      mkdirSync(b);
      // a: written later, but its list of meadow-api is older (kept after failing calls).
      writeFileSync(
        join(a, CONFIRM_EXPORT_FILE),
        JSON.stringify(exportFile("2026-10-03T11:00:00.000Z", { "example-org/meadow-api": [pr3523] }, ["example-org"], { "example-org/meadow-api": "2026-10-01T00:00:00.000Z" })),
      );
      writeFileSync(join(b, CONFIRM_EXPORT_FILE), JSON.stringify(exportFile("2026-10-03T09:00:00.000Z", { "example-org/meadow-api": [pr358] })));
      const idx = readRemoteConfirmExports([{ host: "newer-file", dir: a }, { host: "newer-list", dir: b }]);
      expect(idx.bySlug.get("example-org/meadow-api")).toMatchObject({ host: "newer-list", listedAt: "2026-10-03T09:00:00.000Z" });
      // Either order of the remotes.
      const rev = readRemoteConfirmExports([{ host: "newer-list", dir: b }, { host: "newer-file", dir: a }]);
      expect(rev.bySlug.get("example-org/meadow-api")!.host).toBe("newer-list");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("m10: a file with no listedAt field reads every repo as listed at generatedAt", () => {
    const dir = scratch();
    try {
      const { listedAt: _, ...noListed } = exportFile(T0, { "example-org/meadow-api": [pr3523] });
      writeFileSync(join(dir, CONFIRM_EXPORT_FILE), JSON.stringify(noListed));
      expect(JSON.parse(readFileSync(join(dir, CONFIRM_EXPORT_FILE), "utf8")).listedAt).toBeUndefined();
      const idx = readRemoteConfirmExports([{ host: "macpro", dir }]);
      expect(idx.bySlug.get("example-org/meadow-api")!.listedAt).toBe(T0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("m13: a repo that hits --limit gets its own TRUNCATED log line", () => {
    const lines = formatExportLog(
      { written: null, repos: [{ slug: "example-org/meadow-api", ok: true, prs: 12, truncated: true, limit: 1000 }, { slug: "example-org/b", ok: true, prs: 3 }] },
      "/x/out.json",
      "2026-07-05T00:00:00Z",
      T0,
    );
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe(`${T0} confirm-export: example-org/meadow-api: TRUNCATED at --limit 1000`);
  });
});

describe("round 17 R17-2: a plain list, cut to the window on this side", () => {
  const entry = (n: number, mergedAt: string, login = "RuneLind") => ({
    number: n,
    title: `t${n}`,
    mergedAt,
    mergeCommit: { oid: `abcdef${n}` },
    author: { login },
    mergedBy: { login },
    headRefName: `b${n}`,
  });
  const run = async (
    out: string,
    answer: object[],
    opts: { limit?: number; slug?: string; sinceIso?: string } = {},
  ) =>
    runConfirmExport({
      whoami: me,
      out,
      slugs: [opts.slug ?? "example-org/meadow-api"],
      owners: ["example-org"],
      host: "h",
      sinceIso: opts.sinceIso ?? "2026-10-05T10:00:00.000Z",
      runGh: async () => ({ ok: true, out: JSON.stringify(answer) }),
      now: () => Date.parse("2026-11-05T12:00:00Z"),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    });

  test("a merge before the window stays out, and one on its first day stays in", async () => {
    const dir = scratch();
    try {
      const out = join(dir, CONFIRM_EXPORT_FILE);
      const res = await run(out, [entry(30, "2026-10-05T00:00:01Z"), entry(29, "2026-10-04T23:59:59Z")]);
      expect(res.written!.repos["example-org/meadow-api"]!.map((p) => p.pr)).toEqual([30]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a repo past the limit whose list ends before the window is not truncated", async () => {
    const dir = scratch();
    try {
      const out = join(dir, CONFIRM_EXPORT_FILE);
      const res = await run(out, [entry(30, "2026-11-01T00:00:00Z"), entry(29, "2024-07-17T00:00:00Z")], { limit: 2 });
      expect(res.repos[0]!.truncated).toBeUndefined();
      expect(res.repos[0]!.limit).toBeUndefined();
      expect(formatExportLog(res, out, "2026-10-05T10:00:00.000Z", "2026-11-05T12:00:00.000Z").join("\n")).not.toContain("TRUNCATED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a repo at the limit whose list ends inside the window IS truncated, whatever order gh answered in", async () => {
    const dir = scratch();
    try {
      const out = join(dir, CONFIRM_EXPORT_FILE);
      const res = await run(out, [entry(29, "2026-10-20T00:00:00Z"), entry(30, "2026-10-21T00:00:00Z")], { limit: 2 });
      expect(res.repos[0]).toMatchObject({ truncated: true, limit: 2, prs: 2 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the deepest entry decides, whoever authored it: a colleague's old PR ends the walk", async () => {
    const dir = scratch();
    try {
      const out = join(dir, CONFIRM_EXPORT_FILE);
      const res = await run(out, [entry(30, "2026-11-01T00:00:00Z"), entry(29, "2024-07-17T00:00:00Z", "colleague")], { limit: 2 });
      expect(res.repos[0]!.truncated).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a successful list that lacks a held merge replaces it and raises the alarm once; an aged-out one goes quietly", async () => {
    const dir = scratch();
    try {
      const out = join(dir, CONFIRM_EXPORT_FILE);
      await run(out, [entry(31, "2026-11-01T00:00:00Z"), entry(30, "2026-10-20T00:00:00Z"), entry(29, "2026-10-05T01:00:00Z")], {
        sinceIso: "2026-10-01T00:00:00.000Z",
      });
      const res = await run(out, [entry(31, "2026-11-01T00:00:00Z")], { sinceIso: "2026-10-10T00:00:00.000Z" });
      expect(res.written!.repos["example-org/meadow-api"]!.map((p) => p.pr)).toEqual([31]);
      expect(res.repos[0]).toMatchObject({ ok: true, prs: 1, dropped: [30] });
      const log = formatExportLog(res, out, "2026-10-10T00:00:00.000Z", "2026-11-05T12:00:00.000Z");
      expect(log.some((l) => l.includes("example-org/meadow-api") && l.includes("lacks 1 merge") && l.includes("#30"))).toBe(true);
      const again = await run(out, [entry(31, "2026-11-01T00:00:00Z")], { sinceIso: "2026-10-10T00:00:00.000Z" });
      expect(again.repos[0]!.dropped).toBeUndefined();
      expect(formatExportLog(again, out, "2026-10-10T00:00:00.000Z", "2026-11-05T12:00:00.000Z").join("\n")).not.toContain("lacks");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a merge held on the window's first instant still alarms", async () => {
    const dir = scratch();
    try {
      const out = join(dir, CONFIRM_EXPORT_FILE);
      await run(out, [entry(30, "2026-10-05T00:00:00Z")]);
      expect((await run(out, [entry(31, "2026-11-01T00:00:00Z")])).repos[0]!.dropped).toEqual([30]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a file another login wrote raises no alarm: it held other PRs by design", async () => {
    const dir = scratch();
    try {
      const out = join(dir, CONFIRM_EXPORT_FILE);
      await run(out, [entry(30, "2026-10-20T00:00:00Z")]);
      const file = JSON.parse(readFileSync(out, "utf8")) as ConfirmExportFile;
      writeFileSync(out, JSON.stringify({ ...file, user: "colleague" }));
      const res = await run(out, [entry(31, "2026-11-01T00:00:00Z")]);
      expect(res.written!.repos["example-org/meadow-api"]!.map((p) => p.pr)).toEqual([31]);
      expect(res.repos[0]!.dropped).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a repo whose call fails keeps its previous list as it stood, and raises no alarm", async () => {
    const dir = scratch();
    try {
      const out = join(dir, CONFIRM_EXPORT_FILE);
      await run(out, [entry(30, "2026-10-20T00:00:00Z")]);
      const res = await runConfirmExport({
        whoami: me,
        out,
        slugs: ["example-org/meadow-api", "example-org/ok"],
        owners: ["example-org"],
        host: "h",
        sinceIso: "2026-10-05T10:00:00.000Z",
        runGh: async (slug) => (slug === "example-org/ok" ? { ok: true, out: JSON.stringify([entry(9, "2026-11-01T00:00:00Z")]) } : { ok: false, out: "", error: "SAML" }),
        now: () => Date.parse("2026-11-05T12:00:00Z"),
      });
      expect(res.written!.repos["example-org/meadow-api"]!.map((p) => p.pr)).toEqual([30]);
      expect(res.repos[0]).toMatchObject({ ok: false, keptPrevious: true, prs: 1 });
      expect(res.repos[0]!.dropped).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([
    ["an old non-ISO date", "Nov 1 2000"],
    ["a number Date.parse reads", "3"],
    ["junk", "zzzz"],
    ["empty", ""],
  ])("a listed entry with %s stays out of the file, and a string compare would have let some in", (_name, mergedAt) => {
    const answer = [entry(31, "2026-11-01T00:00:00Z"), { ...entry(30, "2026-11-01T00:00:00Z"), mergedAt }];
    expect(parseGhPrListCounted(JSON.stringify(answer), undefined, "2026-10-05")!.prs.map((p) => p.pr)).toEqual([31]);
  });

  test.each([["null", null], ["empty", ""], ["junk that sorts low", "!!"], ["junk that sorts high", "zzzz"]])(
    "a deepest entry with no readable date (%s) counts as inside the window, the alarm's safe side",
    (_name, mergedAt) => {
      const answer = [entry(30, "2026-11-01T00:00:00Z"), { ...entry(29, "2026-11-01T00:00:00Z"), mergedAt }];
      expect(parseGhPrListCounted(JSON.stringify(answer), undefined, "2026-10-05")!.endsInWindow).toBe(true);
    },
  );

  test("an empty answer parses and ends inside the window, and a merge at the window's first instant is in it", () => {
    expect(parseGhPrListCounted("[]", undefined, "2026-10-05")).toEqual({ prs: [], listed: 0, endsInWindow: true });
    const first = [entry(30, "2026-10-05T00:00:00Z")];
    expect(parseGhPrListCounted(JSON.stringify(first), undefined, "2026-10-05")!.prs.map((p) => p.pr)).toEqual([30]);
  });

  test("a failing repo the previous file never held stays out of the new file", async () => {
    const dir = scratch();
    try {
      const out = join(dir, CONFIRM_EXPORT_FILE);
      await run(out, [entry(30, "2026-10-20T00:00:00Z")]);
      const res = await runConfirmExport({
        whoami: me,
        out,
        slugs: ["example-org/meadow-api", "example-org/new"],
        owners: ["example-org"],
        host: "h",
        sinceIso: "2026-10-05T10:00:00.000Z",
        runGh: async (slug) => (slug === "example-org/new" ? { ok: false, out: "", error: "SAML" } : { ok: true, out: JSON.stringify([entry(30, "2026-10-20T00:00:00Z")]) }),
        now: () => Date.parse("2026-11-05T12:00:00Z"),
      });
      expect(Object.keys(res.written!.repos)).toEqual(["example-org/meadow-api"]);
      expect(res.repos[1]).toEqual({ slug: "example-org/new", ok: false, prs: 0, error: "SAML" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a deepest entry before the window ends the walk", () => {
    const old = [entry(30, "2026-11-01T00:00:00Z"), entry(29, "2024-01-01T00:00:00Z")];
    expect(parseGhPrListCounted(JSON.stringify(old), undefined, "2026-10-05")!.endsInWindow).toBe(false);
  });

  test("spawnGhPrList never searches, and widens to the limit only when the first ask ends inside the window", async () => {
    const dir = scratch();
    try {
      const log = join(dir, "gh.log");
      const gh = join(dir, "gh");
      // 300 entries newest-first, the deepest merged on the date the script is told.
      writeFileSync(
        gh,
        [
          "#!/bin/sh",
          `printf '%s\\n' "$*" >> '${log}'`,
          `case "$*" in *--state\\ open*) echo '[]'; exit 0;; esac`,
          `cat "${dir}/answer.json"`,
          "",
        ].join("\n"),
      );
      chmodSync(gh, 0o755);
      const page = (deepestMergedAt: string) =>
        Array.from({ length: CONFIRM_EXPORT_GH_FIRST_LIMIT }, (_, k) =>
          entry(1000 - k, k === CONFIRM_EXPORT_GH_FIRST_LIMIT - 1 ? deepestMergedAt : "2026-11-01T00:00:00Z"),
        );
      const lists = () => readFileSync(log, "utf8").trim().split("\n").filter((l) => l.includes("--state merged"));

      writeFileSync(join(dir, "answer.json"), JSON.stringify(page("2024-01-01T00:00:00Z")));
      expect((await spawnGhPrList("example-org/a", "2026-10-05", 1000, gh)).ok).toBe(true);
      expect(lists()).toHaveLength(1);
      expect(lists()[0]).toContain(`--limit ${CONFIRM_EXPORT_GH_FIRST_LIMIT}`);
      expect(readFileSync(log, "utf8")).not.toContain("--search");
      expect(readFileSync(log, "utf8")).not.toContain("--author");

      writeFileSync(log, "");
      writeFileSync(join(dir, "answer.json"), JSON.stringify(page("2026-10-20T00:00:00Z")));
      await spawnGhPrList("example-org/a", "2026-10-05", 1000, gh);
      expect(lists().map((l) => /--limit (\d+)/.exec(l)![1])).toEqual([String(CONFIRM_EXPORT_GH_FIRST_LIMIT), "1000"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
