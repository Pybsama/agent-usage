// Round-13 R13-3, fix round 2: a branch target no head names falls to the
// clock (same repo only), the plan rollup reads the same head refs as
// `/api/pipeline`, and the numberless window's `repoUrls` keys are pinned.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIRM_EXPORT_FILE } from "../src/confirm-export";
import {
  buildPipelineLedger,
  landedUnledgeredRows,
  type LedgerEvent,
  type LedgerInput,
  type LedgerReview,
  type PrHeadRef,
} from "../src/pipeline-ledger";
import { PIPELINE_MARKERS_VERSION } from "../src/pipeline-markers";
import { LivePlanIndex } from "../src/planlive";
import { PlanRollupIndex } from "../src/planrollup";
import { startServer } from "../src/server";
import { SqliteStore } from "../src/store";
import { EXEC, LINKED_REPO, SLATED_SLUG, seedPlanMerges, seedPlanStore, writePlanDir } from "./plan-fixture";

const T0 = Date.parse("2026-10-03T18:48:13.427Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const MUNINN = "/Users/rune/source/private/muninn";
const HUGINN = "/Users/rune/source/private/huginn";

let n = 0;
const merged = (sec: number, pr: number, repo = MUNINN): LedgerEvent => ({
  host: "macpro",
  sessionId: "s1",
  uuid: `e${++n}`,
  toolUseId: `tu${n}`,
  seq: 0,
  timestamp: at(sec),
  project: repo,
  kind: "merge-cmd",
  prNumber: pr,
  repo,
  quote: `gh pr merge ${pr}`,
  mergeOk: 1,
});
const head = (sec: number, pr: number, branch: string, repo = MUNINN): PrHeadRef => ({
  repo,
  prNumber: pr,
  headRef: branch,
  mergedAt: at(sec),
});
const review = (target: string, sec = -600): LedgerReview => ({
  toolUseId: "tu_r",
  sessionId: "s1",
  timestamp: at(sec),
  prNumber: null,
  repo: `=${target}`,
  project: MUNINN,
  agentId: "ag1",
  findingsCount: 2,
  empirical: true,
  verdictQuote: "Verdict: 2 findings",
  hasVerdict: true,
});
const ledger = (over: Partial<LedgerInput>) =>
  buildPipelineLedger({
    merges: [],
    gates: [],
    reviewTyped: [],
    reviews: [],
    confirms: [],
    campaignSessions: new Set(),
    repoUrls: { [MUNINN]: "RuneLind/muninn", [HUGINN]: "RuneLind/huginn" },
    ...over,
  });
const reviewed = (l: ReturnType<typeof ledger>) => l.merges.filter((m) => m.reviewed).map((m) => m.prNumber);

describe("item 1: a branch target no head names is placed by the clock, onto its own repo only", () => {
  test("a resolved head wins over the clock: #636, not the first merge after the launch", () => {
    const l = ledger({
      merges: [merged(0, 635), merged(600, 636)],
      prHeads: [head(600, 636, "feat-x")],
      reviews: [review("RuneLind/muninn@feat-x")],
    });
    expect(reviewed(l)).toEqual([636]);
  });

  test("no head names the branch: the clock credits the next merge of the target's repo", () => {
    // RuneLind/claude-usage@r13-fix-loop: the export lists example-org only, so no head.
    // #600's head is another branch; #635 has no known head (r15 fix round 2).
    const l = ledger({
      merges: [merged(0, 635)],
      prHeads: [head(-60, 600, "other-branch")],
      reviews: [review("RuneLind/muninn@feat-x")],
    });
    expect(reviewed(l)).toEqual([635]);
  });

  test("...and never another repo's merge, even the one the clock picks", () => {
    // The clock's pick is huginn #12: vetoed, and no later muninn row is sought.
    const l = ledger({
      merges: [merged(0, 12, HUGINN), merged(300, 635)],
      reviews: [review("RuneLind/muninn@feat-x")],
    });
    expect(reviewed(l)).toEqual([]);
    // Same session, the clock's pick IS muninn: credited.
    const l2 = ledger({
      merges: [merged(0, 635), merged(300, 12, HUGINN)],
      reviews: [review("RuneLind/muninn@feat-x")],
    });
    expect(reviewed(l2)).toEqual([635]);
  });

  test("heads that name the branch decide: ambiguous or out of reach credits nothing, never the clock", () => {
    const reviews = [review("RuneLind/muninn@feat-x")];
    // Two PRs had that head: nothing, though #635 is the clock's pick.
    expect(
      reviewed(ledger({ merges: [merged(0, 635), merged(60, 636)], prHeads: [head(0, 635, "feat-x"), head(60, 636, "feat-x")], reviews })),
    ).toEqual([]);
    // The one head merged before the launch: nothing, though #635 is in the clock's backward reach.
    expect(reviewed(ledger({ merges: [merged(-1000, 635)], prHeads: [head(-1000, 635, "feat-x")], reviews }))).toEqual([]);
    // No head names it at all: the clock reaches back to #635.
    expect(reviewed(ledger({ merges: [merged(-1000, 635)], reviews }))).toEqual([635]);
  });
});

describe("item 2: the plan rollup reads the head refs /api/pipeline reads", () => {
  /** Seed the plan fixture plus a branch-target review in a session that merged nothing. */
  const seedReview = (store: SqliteStore) => {
    seedPlanStore(store);
    seedPlanMerges(store);
    store.upsertPipelineEvent({
      host: "mini",
      sessionId: "s_review",
      uuid: "launch",
      toolUseId: "tu_l",
      seq: 0,
      timestamp: "2026-08-14T09:00:00.000Z",
      project: LINKED_REPO,
      kind: "review-launch",
      prNumber: null,
      repo: "=RuneLind/claude-usage@feat-x",
      quote: "Review target: RuneLind/claude-usage@feat-x",
      markersVersion: PIPELINE_MARKERS_VERSION,
    });
    store.upsertLink({ toolUseId: "tu_l", agentId: "ag_l" });
    store.upsertReviewRun({
      agentId: "ag_l",
      sessionId: "s_review",
      timestamp: "2026-08-14T09:20:00.000Z",
      findingsCount: 2,
      empirical: true,
      verdictQuote: "Verdict: 2 findings",
      source: "handback",
      markersVersion: PIPELINE_MARKERS_VERSION,
    });
  };

  test("GET /api/plans and GET /api/pipeline read the same remote export's heads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-usage-r13-3-fix2-srv-"));
    const store = new SqliteStore(join(dir, "usage.db"), { host: "mini" });
    seedReview(store);
    const remoteRoot = join(dir, "remote");
    mkdirSync(remoteRoot, { recursive: true });
    writeFileSync(
      join(remoteRoot, CONFIRM_EXPORT_FILE),
      JSON.stringify({
        generatedAt: "2026-10-06T06:00:00.000Z",
        host: "example-laptop",
        owners: ["RuneLind"],
        user: "RuneLind",
        repos: {
          "RuneLind/claude-usage": [
            { pr: 41, sha: "abcdef41", subject: "t (#41)", mergedAt: "2026-08-14T09:45:05.000Z", author: "RuneLind", mergedBy: "RuneLind", headRef: "feat-x" },
          ],
        },
        listedAt: { "RuneLind/claude-usage": "2026-10-06T06:00:00.000Z" },
      }),
    );
    const srv = await startServer({
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [{ dir: remoteRoot, host: "macpro", remote: true }],
      rateLimitsDir: join(dir, "no-ratelimits"),
      heartbeatPath: null,
      planDir: writePlanDir(dir),
      intervalMinutes: 600,
    });
    try {
      const get = async (path: string) => (await fetch(`http://127.0.0.1:${srv.port}${path}`)).json() as Promise<any>;
      const plans = await get("/api/plans");
      const pipeline = await get("/api/pipeline?since=2026-08-01T00:00:00.000Z");
      const onPlan = plans.plans.find((p: any) => p.slug === SLATED_SLUG).prs.find((pr: any) => pr.prNumber === 41).reviewed;
      const onPipeline = pipeline.merges.find((m: any) => m.sessionId === EXEC && m.prNumber === 41).reviewed;
      expect([onPipeline, onPlan]).toEqual([true, true]);
    } finally {
      srv.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a branch-target review in another session credits #41 on the plan page and on the ledger alike", () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-usage-r13-3-fix2-"));
    try {
      const store = new SqliteStore(join(dir, "usage.db"), { host: "mini" });
      seedReview(store);
      const heads: PrHeadRef[] = [
        { repo: "RuneLind/claude-usage", prNumber: 41, headRef: "feat-x", mergedAt: "2026-08-14T09:45:05.000Z" },
      ];
      const planDir = writePlanDir(dir);
      const index = new LivePlanIndex({ planDir, muninnUrl: null });
      index.refresh(store);
      const plan41 = (headRefs?: () => PrHeadRef[]) => {
        const rollup = new PlanRollupIndex({
          planDir,
          ...(headRefs ? { pipelineExports: () => ({ headRefs: headRefs() }) } : {}),
        });
        rollup.refresh(store, index.corpus());
        return rollup.payload().plans.find((p) => p.slug === SLATED_SLUG)!.prs.find((pr) => pr.prNumber === 41)!.reviewed;
      };
      const ledger41 = buildPipelineLedger(
        store.pipelineLedgerInput("2026-08-01T00:00:00.000Z", { headRefs: heads }),
      ).merges.find((m) => m.sessionId === EXEC && m.prNumber === 41)!.reviewed;
      expect([ledger41, plan41(() => heads), plan41()]).toEqual([true, true, false]);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("X5 pin: the numberless window reads the repoUrls keys too", () => {
  test("a numberless row keyed by a checkout only repoUrls names holds the export's merge", () => {
    const MERGED = "2026-10-04T08:00:00.000Z";
    const rows = landedUnledgeredRows(
      [
        {
          slug: "RuneLind/foo",
          prNumber: 7,
          mergedAt: MERGED,
          sha: "abcdef7",
          subject: "t (#7)",
          host: "macpro",
          listedAt: "2026-10-06T06:00:00.000Z",
        },
      ],
      [{ repo: "/p/foo-checkout", prNumber: null, timestamp: "2026-10-04T07:58:00.000Z" }],
      (r) => r,
      { repoUrls: { "/p/foo-checkout": "RuneLind/foo" } },
    );
    expect(rows).toEqual([]);
  });
});
