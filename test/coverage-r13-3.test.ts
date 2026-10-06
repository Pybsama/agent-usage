// Round-13 R13-3: every PR the user merged shows in the ledger — as a row its
// session recorded, or as `landed-unledgered` from the laptop's confirm export.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONFIRM_EXPORT_FILE,
  exportHeadRefs,
  exportedMergesByUser,
  formatExportLog,
  parseGhPrList,
  readRemoteConfirmExports,
  runConfirmExport,
  validateExport,
  type ConfirmExportFile,
} from "../src/confirm-export";
import {
  buildPipelineLedger,
  renderPipelineMarkdown,
  repoAliasMap,
  type LedgerEvent,
  type LedgerExportedMerge,
  type LedgerInput,
} from "../src/pipeline-ledger";
import { SqliteStore } from "../src/store";
import { startServer } from "../src/server";

const scratch = () => mkdtempSync(join(tmpdir(), "claude-usage-r13-3-"));

const ghPr = (number: number, author: string | null, mergedBy: string | null, headRefName = `b${number}`) => ({
  number,
  title: `PR ${number}`,
  mergedAt: "2026-10-03T17:14:47Z",
  mergeCommit: { oid: `abcdef${number}` },
  author: author === null ? null : { login: author },
  mergedBy: mergedBy === null ? null : { login: mergedBy },
  headRefName,
});

describe("the export keeps every PR the user authored OR merged, and only those", () => {
  test("parseGhPrList with a user: Dependabot merged by me kept, mine merged by a colleague kept, a colleague's own dropped", () => {
    const out = JSON.stringify([
      ghPr(3535, "app/dependabot", "RuneLind", "dependabot/github_actions/cloud/deploy-3"),
      ghPr(3540, "RuneLind", "colleague"),
      ghPr(3541, "colleague", "colleague"),
      ghPr(3542, "colleague", "runelind"),
      ghPr(3543, null, null),
    ]);
    const prs = parseGhPrList(out, "RuneLind")!;
    expect(prs.map((p) => p.pr)).toEqual([3542, 3540, 3535]);
    expect(prs.find((p) => p.pr === 3535)).toEqual({
      pr: 3535,
      sha: "abcdef3535",
      subject: "PR 3535 (#3535)",
      mergedAt: "2026-10-03T17:14:47Z",
      author: "app/dependabot",
      mergedBy: "RuneLind",
      headRef: "dependabot/github_actions/cloud/deploy-3",
    });
  });

  test("runConfirmExport filters on the gh login and records it as the file's user", async () => {
    const dir = scratch();
    try {
      const out = join(dir, CONFIRM_EXPORT_FILE);
      const res = await runConfirmExport({
        out,
        slugs: ["example-org/meadow-api"],
        owners: ["example-org"],
        host: "macpro",
        sinceIso: "2026-07-05T00:00:00Z",
        whoami: async () => ({ ok: true, login: "RuneLind" }),
        runGh: async () => ({ ok: true, out: JSON.stringify([ghPr(1, "colleague", "colleague"), ghPr(2, "x", "RuneLind")]) }),
      });
      const file = JSON.parse(readFileSync(out, "utf8")) as ConfirmExportFile;
      expect(file.user).toBe("RuneLind");
      expect(file.repos["example-org/meadow-api"]!.map((p) => p.pr)).toEqual([2]);
      expect(res.written).toEqual(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a failed login lookup writes nothing, asks no repo, and says why in one log line", async () => {
    const dir = scratch();
    try {
      const out = join(dir, CONFIRM_EXPORT_FILE);
      writeFileSync(out, "previous");
      let listed = 0;
      const res = await runConfirmExport({
        out,
        slugs: ["example-org/meadow-api"],
        owners: ["example-org"],
        host: "macpro",
        sinceIso: "2026-07-05T00:00:00Z",
        whoami: async () => ({ ok: false, error: "HTTP 401" }),
        runGh: async () => {
          listed++;
          return { ok: true, out: JSON.stringify([ghPr(1, "colleague", "colleague")]) };
        },
      });
      expect(res.written).toBeNull();
      expect(listed).toBe(0);
      expect(readFileSync(out, "utf8")).toBe("previous");
      const lines = formatExportLog(res, out, "2026-07-05T00:00:00Z", "2026-10-06T00:00:00Z");
      expect(lines[1]).toBe("2026-10-06T00:00:00Z confirm-export: gh api user failed — HTTP 401");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("validateExport keeps the new fields when well-typed, drops a malformed one but not its PR, and reads an old file", () => {
    const base = { pr: 7, sha: "abcdef7", subject: "t (#7)", mergedAt: "2026-10-03T00:00:00Z" };
    const v = validateExport({
      generatedAt: "2026-10-03T00:00:00Z",
      host: "macpro",
      owners: ["example-org"],
      user: "RuneLind",
      repos: { "example-org/a": [{ ...base, author: "x", mergedBy: "RuneLind", headRef: "h" }, { ...base, pr: 8, mergedBy: 42 }] },
    })!;
    expect(v.user).toBe("RuneLind");
    expect(v.repos["example-org/a"]).toEqual([
      { ...base, author: "x", mergedBy: "RuneLind", headRef: "h" },
      { ...base, pr: 8 },
    ]);
    const old = validateExport({ generatedAt: "2026-10-03T00:00:00Z", host: "macpro", owners: ["example-org"], repos: { "example-org/a": [base] } })!;
    expect(old.user).toBeUndefined();
    expect(old.repos["example-org/a"]).toEqual([base]);
  });
});

describe("exportedMergesByUser and exportHeadRefs", () => {
  const file = (user: string | undefined, prs: object[]) =>
    JSON.stringify({
      generatedAt: "2026-10-06T00:00:00.000Z",
      host: "example-laptop",
      owners: ["example-org"],
      ...(user ? { user } : {}),
      repos: { "example-org/Meadow-Api": prs },
      listedAt: { "example-org/Meadow-Api": "2026-10-06T00:00:00.000Z" },
    });
  const pr = (n: number, author: string, mergedBy: string) => ({
    pr: n,
    sha: `abcdef${n}`,
    subject: `t (#${n})`,
    mergedAt: `2026-10-0${n % 9}T10:00:00Z`,
    author,
    mergedBy,
    headRef: `branch-${n}`,
  });

  test("only PRs the file's user MERGED; none from a file with no user", () => {
    const dir = scratch();
    try {
      writeFileSync(
        join(dir, CONFIRM_EXPORT_FILE),
        file("RuneLind", [pr(3, "app/dependabot", "runelind"), pr(4, "RuneLind", "colleague"), pr(5, "RuneLind", "RuneLind")]),
      );
      const merges = exportedMergesByUser(readRemoteConfirmExports([{ host: "macpro", dir }]));
      expect(merges).toEqual([
        { slug: "example-org/Meadow-Api", prNumber: 5, mergedAt: "2026-10-05T10:00:00Z", sha: "abcdef5", subject: "t (#5)", host: "macpro", listedAt: "2026-10-06T00:00:00.000Z" },
        { slug: "example-org/Meadow-Api", prNumber: 3, mergedAt: "2026-10-03T10:00:00Z", sha: "abcdef3", subject: "t (#3)", host: "macpro", listedAt: "2026-10-06T00:00:00.000Z" },
      ]);
      writeFileSync(join(dir, CONFIRM_EXPORT_FILE), file(undefined, [pr(5, "RuneLind", "RuneLind")]));
      expect(exportedMergesByUser(readRemoteConfirmExports([{ host: "macpro", dir }]))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("exportHeadRefs: one {repo, prNumber, headRef, mergedAt} per PR carrying a head ref", () => {
    const f = validateExport(JSON.parse(file("RuneLind", [pr(3, "a", "b"), { ...pr(4, "a", "b"), headRef: undefined }])))!;
    expect(exportHeadRefs(f)).toEqual([
      { repo: "example-org/Meadow-Api", prNumber: 3, headRef: "branch-3", mergedAt: "2026-10-03T10:00:00Z" },
    ]);
    expect(exportHeadRefs(null)).toEqual([]);
  });
});

describe("landed-unledgered rows in the ledger", () => {
  const SINCE = "2026-10-02T19:50:00.000Z";
  const ev = (over: Partial<LedgerEvent>): LedgerEvent => ({
    host: "example-laptop",
    sessionId: "s1",
    uuid: `u-${Math.random()}`,
    toolUseId: "tu1",
    seq: 0,
    timestamp: "2026-10-04T07:56:00.000Z",
    project: "/acme/meadow-api",
    kind: "merge-cmd",
    prNumber: 3546,
    repo: "/acme/meadow-api",
    quote: "gh pr merge 3546 --squash --admin",
    mergeOk: 1,
    ...over,
  });
  const x = (slug: string, prNumber: number, mergedAt = "2026-10-03T08:12:56Z"): LedgerExportedMerge => ({
    slug,
    prNumber,
    mergedAt,
    sha: `abcdef${prNumber}`,
    subject: `t (#${prNumber})`,
    host: "macpro",
    listedAt: "2026-10-06T06:00:00.000Z",
  });
  const input = (over: Partial<LedgerInput>): LedgerInput => ({
    merges: [ev({})],
    gates: [],
    reviewTyped: [],
    reviews: [],
    confirms: [],
    campaignSessions: new Set(),
    repoAliases: repoAliasMap({ "example-org/meadow-api": "/acme/meadow-api" }),
    sinceIso: SINCE,
    ...over,
  });

  test("a merged PR with no event is one row; one with an event under the canonical key is not", () => {
    const ledger = buildPipelineLedger(
      input({
        exportedMerges: [
          x("example-org/meadow-api", 3546, "2026-10-04T07:56:12Z"),
          x("EXAMPLE-ORG/meadow-api", 3539, "2026-10-05T08:12:56Z"),
          // The same PR from a second export spelling: one row.
          x("example-org/Meadow-Api", 3539, "2026-10-05T08:12:56Z"),
        ],
      }),
    );
    const extra = ledger.merges.filter((m) => m.state === "landed-unledgered");
    expect(extra).toHaveLength(1);
    expect(extra[0]).toMatchObject({
      repo: "/acme/meadow-api",
      prNumber: 3539,
      sessionId: null,
      host: "macpro",
      via: "export",
      timestamp: "2026-10-05T08:12:56.000Z",
      gated: false,
      silentUnreviewed: false,
      confirm: { source: "remote-gh", sha: "abcdef3539", subject: "t (#3539)" },
    });
    expect(ledger.compliance.landedUnledgered).toBe(1);
    // BESIDE `merges`, not in it (fix round 1): the landed share stays 1/1.
    expect(ledger.compliance.merges).toBe(1);
    // Counted in no other number.
    expect(ledger.compliance.landed).toBe(1);
    expect(ledger.compliance.unreviewed).toBe(1);
    expect(ledger.compliance.silentUnreviewed).toBe(1);
    // ...and listed newest first with the rest.
    expect(ledger.merges.map((m) => m.prNumber)).toEqual([3539, 3546]);
  });

  test("before the window: not reported; held by another session's event (ledgeredPrs): not reported", () => {
    const ledger = buildPipelineLedger(
      input({
        exportedMerges: [
          x("example-org/meadow-api", 3500, "2026-10-01T00:00:00Z"),
          x("example-org/meadow-api", 3539),
          x("example-org/meadow-api", 3600),
        ],
        ledgeredPrs: [{ repo: "example-org/meadow-api", prNumber: 3539 }],
      }),
    );
    // 3600 is the control: in the window and held by nothing.
    expect(ledger.merges.filter((m) => m.state === "landed-unledgered").map((m) => m.prNumber)).toEqual([3600]);
    expect(ledger.compliance.landedUnledgered).toBe(1);
  });

  test("a slug only repoUrls maps to the row's checkout resolves through it", () => {
    const ledger = buildPipelineLedger(
      input({
        repoAliases: undefined,
        repoUrls: { "/acme/meadow-api": "example-org/meadow-api" },
        exportedMerges: [x("example-org/meadow-api", 3546, "2026-10-04T07:56:12Z"), x("example-org/meadow-api", 3600)],
      }),
    );
    // 3600 (no event) is the control; 3546 resolves to the row's checkout.
    expect(ledger.merges.filter((m) => m.state === "landed-unledgered").map((m) => m.prNumber)).toEqual([3600]);
  });

  test("the markdown report prints the count on its own row", () => {
    const ledger = buildPipelineLedger(input({ exportedMerges: [x("example-org/meadow-api", 3539)] }));
    const md = renderPipelineMarkdown(ledger, { generatedAt: SINCE, sinceIso: SINCE });
    expect(md).toContain("| Merges in window | 1 | | |");
    expect(md).toContain("| ...landed (merge-ok or git-confirmed) | 1 | 1 | 100% |");
    expect(md).toContain("| Plus landed with no ledger row (confirm export) | 1 | | |");
    // ...and its row names no session and no evidence (fix round 1).
    const row = md.split("\n").find((l) => l.includes("| #3539 |"))!;
    expect(row).toContain("| no evidence | no session |");
    expect(row).not.toMatch(/verdict|unknown|#0/);
  });
});

describe("the store and the route read the export", () => {
  const seed = (store: SqliteStore) => {
    const base = { host: "example-laptop", seq: 0, project: "/acme/meadow-api", repo: "/acme/meadow-api", markersVersion: 25 };
    // A composition two weeks BEFORE the window, in a session that merged
    // nothing inside it: its session is not loaded, but its (repo, PR) is held.
    store.upsertPipelineEvent({
      ...base,
      sessionId: "s-old",
      uuid: "old-c",
      toolUseId: "old-tu",
      timestamp: "2026-09-25T10:00:00.000Z",
      kind: "squash-composed",
      prNumber: 3530,
      quote: "Old (#3530)",
    });
    store.upsertPipelineEvent({
      ...base,
      sessionId: "s-new",
      uuid: "new-m",
      toolUseId: "new-tu",
      timestamp: "2026-10-04T07:56:00.000Z",
      kind: "merge-cmd",
      prNumber: 3546,
      quote: "gh pr merge 3546 --squash",
    });
  };
  const exportJson = JSON.stringify({
    generatedAt: "2026-10-06T06:00:00.000Z",
    host: "example-laptop",
    owners: ["example-org"],
    user: "RuneLind",
    repos: {
      "example-org/meadow-api": [3530, 3535, 3546].map((n) => ({
        pr: n,
        sha: `abcdef${n}`,
        subject: `t (#${n})`,
        mergedAt: "2026-10-03T17:14:47Z",
        author: n === 3535 ? "app/dependabot" : "RuneLind",
        mergedBy: "RuneLind",
      })),
    },
    listedAt: { "example-org/meadow-api": "2026-10-06T06:00:00.000Z" },
  });

  test("pipelineLedgerInput holds a (repo, PR) from a session outside the window's set", () => {
    const dir = scratch();
    try {
      const store = new SqliteStore(join(dir, "s.db"), { host: "example-laptop" });
      seed(store);
      const repoPaths = { "example-org/meadow-api": "/acme/meadow-api" };
      const exported = (JSON.parse(exportJson) as ConfirmExportFile).repos["example-org/meadow-api"]!.map((p) => ({
        slug: "example-org/meadow-api",
        prNumber: p.pr,
        mergedAt: p.mergedAt,
        sha: p.sha,
        subject: p.subject,
        host: "macpro",
        listedAt: "2026-10-06T06:00:00.000Z",
      }));
      const ledger = buildPipelineLedger({
        ...store.pipelineLedgerInput("2026-10-02T19:50:00.000Z", { repoPaths, exportedMerges: exported }),
        repoAliases: repoAliasMap(repoPaths),
      });
      expect(ledger.merges.filter((m) => m.state === "landed-unledgered").map((m) => m.prNumber)).toEqual([3535]);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("GET /api/pipeline serves the row from a remote root's export", async () => {
    const dir = scratch();
    const store = new SqliteStore(join(dir, "s.db"), { host: "mini" });
    seed(store);
    const remoteRoot = join(dir, "remote");
    mkdirSync(remoteRoot, { recursive: true });
    writeFileSync(join(remoteRoot, CONFIRM_EXPORT_FILE), exportJson);
    const srv = await startServer({
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [{ dir: remoteRoot, host: "macpro", remote: true }],
      rateLimitsDir: join(dir, "no-ratelimits"),
      heartbeatPath: null,
      repoPaths: { "example-org/meadow-api": "/acme/meadow-api" },
      intervalMinutes: 600,
    });
    try {
      const r = await fetch(`http://127.0.0.1:${srv.port}/api/pipeline?since=2026-10-02T19:50:00.000Z`);
      const body = (await r.json()) as any;
      const rows = body.merges.filter((m: any) => m.state === "landed-unledgered");
      expect(rows.map((m: any) => [m.prNumber, m.host])).toEqual([[3535, "macpro"]]);
      expect(body.compliance.landedUnledgered).toBe(1);
    } finally {
      srv.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
