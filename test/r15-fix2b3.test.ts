// Round-15 P4, fix round 2 batch 3: pins for wiring and guards no test held.
// (1) the serve trigger hands stored OPEN head rows to the head half; (2a) the
// confirm half's NOT_FOUND drops a head only for a `ghConfirmOwners` owner;
// (2b) a stale open head reads as no head, so the clock still places.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MergeConfirmRefresher, refreshFromServe, type GhRunner } from "../src/merge-confirm";
import { buildPipelineLedger, type LedgerEvent, type LedgerReview, type PrHeadRef } from "../src/pipeline-ledger";
import { SqliteStore } from "../src/store";

const T0 = Date.parse("2026-10-16T12:00:00Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const DAY = 86_400;
const HUGINN = "/Users/rune/source/private/huginn";
const MEADOW = "/Users/rune/source/acme/meadow-api";
const view = (state: string) =>
  JSON.stringify({ state, mergedAt: null, mergeCommit: null, title: "T", headRefName: "feat-x" });

describe("item 1: the serve trigger re-asks stored OPEN head rows", () => {
  test("an OPEN row with no pipeline event behind it is asked, and a CLOSED answer drops it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-usage-r15-fix2b3-"));
    const store = new SqliteStore(join(dir, "s.db"), { host: "mini" });
    try {
      expect(store.upsertPrHeadOpen({ repo: "RuneLind/huginn", prNumber: 7, headRef: "feat-x" }, at(-DAY))).toBe(true);
      // No merge rows: the 90-day lists are empty, so only the stored row can name #7.
      expect(store.openHeadAsks()).toEqual([{ repo: "RuneLind/huginn", prNumber: 7 }]);
      const calls: string[] = [];
      const runGh: GhRunner = async (slug, pr) => {
        calls.push(`${slug}#${pr}`);
        return { ok: true, out: view("CLOSED") };
      };
      const report = await refreshFromServe(new MergeConfirmRefresher(0), {
        store,
        repoPaths: undefined,
        repoUrls: { [HUGINN]: "RuneLind/huginn" },
        nowMs: T0,
        runGit: async () => ({ ok: true, out: "" }),
        runGh,
        ghOwners: ["RuneLind"],
        log: () => {},
      });
      expect(calls).toEqual(["RuneLind/huginn#7"]);
      expect(report?.heads?.asked).toBe(1);
      expect(store.openHeadAsks()).toEqual([]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("item 2a: the confirm half's NOT_FOUND writes a head miss for a ghConfirmOwners owner only", () => {
  const refreshNotFound = async (ghOwners: string[] | undefined) => {
    const misses: unknown[] = [];
    const calls: number[] = [];
    await new MergeConfirmRefresher(0).refresh(
      {
        sink: {
          upsertMergeConfirm: () => true,
          upsertPrHeadRef: () => true,
          upsertPrHeadOpen: () => true,
          upsertPrHeadMiss: (m) => void misses.push(m),
        },
        repos: [HUGINN],
        repoPaths: undefined,
        repoUrls: { [HUGINN]: "RuneLind/huginn" },
        unconfirmed: [{ repo: HUGINN, prNumber: 7 }],
        knownHeads: [],
        sinceIso: "2026-10-01T00:00:00Z",
        now: () => T0,
        isCheckout: () => false,
        runGit: async () => ({ ok: true, out: "" }),
        runGh: async (_slug, pr) => {
          calls.push(pr);
          return { ok: false, out: "", error: "GraphQL: Could not resolve to a PullRequest with the number of 7." };
        },
        ...(ghOwners ? { ghOwners } : {}),
      },
      true,
    );
    return { misses, calls };
  };

  test("no ghConfirmOwners: the PR is asked, no miss is written", async () => {
    const r = await refreshNotFound(undefined);
    expect(r.calls).toEqual([7]);
    expect(r.misses).toEqual([]);
  });

  test("owner listed: the miss is written", async () => {
    const r = await refreshNotFound(["runelind"]);
    expect(r.misses).toEqual([{ repo: "RuneLind/huginn", prNumber: 7, state: "NOT_FOUND" }]);
  });
});

describe("item 2b: a stale open head is no head, so the clock places the launch", () => {
  let n = 0;
  const attempt = (sec: number, pr: number): LedgerEvent => ({
    host: "macpro",
    sessionId: "s1",
    uuid: `e${++n}`,
    toolUseId: `tu${n}`,
    seq: 0,
    timestamp: at(sec),
    project: MEADOW,
    kind: "merge-cmd",
    prNumber: pr,
    repo: MEADOW,
    quote: `gh pr merge ${pr}`,
    mergeOk: 0,
  });
  const review: LedgerReview = {
    toolUseId: "tu_r",
    sessionId: "s1",
    timestamp: at(-600),
    prNumber: null,
    repo: "=example-org/meadow-api@fix",
    project: MEADOW,
    agentId: "ag1",
    findingsCount: 1,
    empirical: true,
    verdictQuote: "Verdict: 1 finding",
    hasVerdict: true,
  };
  const open = (pr: number, seenSec: number): PrHeadRef => ({
    repo: MEADOW,
    prNumber: pr,
    headRef: "fix",
    mergedAt: null,
    seenAt: at(seenSec),
  });
  const reviewed = (prHeads: PrHeadRef[], nowSec: number) =>
    buildPipelineLedger({
      merges: [attempt(60, 20)],
      gates: [],
      reviewTyped: [],
      reviews: [review],
      confirms: [],
      campaignSessions: new Set(),
      repoUrls: { [MEADOW]: "example-org/meadow-api" },
      prHeads,
      nowIso: at(nowSec),
    })
      .merges.filter((m) => m.reviewed)
      .map((m) => m.prNumber);

  test("#20's only head, open and last seen 15 d before now, out of reach: the clock credits #20", () => {
    expect(reviewed([], 20 * DAY)).toEqual([20]);
    expect(reviewed([open(20, 5 * DAY)], 20 * DAY)).toEqual([20]);
  });

  test("the same head seen 6 d before now is fresh and out of reach: nothing", () => {
    expect(reviewed([open(20, 14 * DAY)], 20 * DAY)).toEqual([]);
  });
});
