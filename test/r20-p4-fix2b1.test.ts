/**
 * Round-20 P4, third build (claude-usage #328), fix round 2 batch 1. One
 * `describe` per finding, each red against 77d3752 for the reason it names,
 * plus the test gaps fix round 1's verify pass named (the keyset tie-break,
 * the repeat guard, the budget and host-hold end for gh rows).
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MERGE_CONFIRM_GH_DATE_MAX_CALLS, MergeConfirmRefresher, refreshFromServe, type UndatedConfirm } from "../src/merge-confirm";
import { buildPipelineLedger, type LedgerEvent, type LedgerInput } from "../src/pipeline-ledger";
import { PIPELINE_MARKERS_VERSION } from "../src/pipeline-markers";
import { SqliteStore } from "../src/store";

const day = (d: number, hh = 12, mm = 0, ss = 0) => new Date(Date.UTC(2026, 10, d, hh, mm, ss)).toISOString();

function scratchStore() {
  const dir = mkdtempSync(join(tmpdir(), "p4c-f2b1-"));
  const s = new SqliteStore(join(dir, "u.db"));
  let k = 0;
  const put = (kind: string, sessionId: string, timestamp: string, over: Record<string, unknown> = {}) => {
    k++;
    s.upsertPipelineEvent({
      host: "macpro",
      provider: "claude",
      sessionId,
      uuid: `e${k}`,
      toolUseId: `t${k}`,
      seq: 0,
      timestamp,
      project: "/acme/skatt",
      kind: kind as never,
      prNumber: null,
      repo: "/acme/skatt",
      quote: `${kind} ${k}`,
      markersVersion: PIPELINE_MARKERS_VERSION,
      ...over,
    });
    return (over.toolUseId as string | undefined) ?? `t${k}`;
  };
  // A session merged PR `pr`: what makes a confirmation undated-eligible.
  const undated = (project: string, pr: number, confirmedAt: string) => {
    put("squash-composed", "s", day(5), { project: "/ledger", repo: "/ledger", prNumber: pr, quote: `Ship (#${pr})` });
    s.upsertMergeConfirm({ project, prNumber: pr, sha: `sha${pr}`, subject: `Ship (#${pr})`, confirmedAt, mergedAt: day(9), mergedAtApprox: true });
  };
  return { s, put, undated, dir, done: () => (s.close(), rmSync(dir, { recursive: true, force: true })) };
}

const merged = (pr: number) => ({ ok: true as const, out: JSON.stringify({ state: "MERGED", mergedAt: day(9, 12, 20), mergeCommit: { oid: `sha${pr}` } }) });
const row = (project: string, prNumber: number, confirmedAt: string): UndatedConfirm => ({
  project,
  prNumber,
  sha: `sha${prNumber}`,
  approxAt: day(9),
  confirmedAt,
});
/** A pushed export that lists `example-org/e` PR 2, merged with sha2. */
const exportFor = () => ({
  bySlug: new Map([["example-org/e", { host: "laptop", generatedAt: day(30), listedAt: day(30), prs: new Map([[2, { sha: "sha2", subject: "Ship (#2)", mergedAt: day(9, 12, 30) }]]) }]]),
  exports: [{ host: "laptop", generatedAt: day(30), owners: ["example-org"] }],
  errors: [],
});
/** The refresh options shared by the paging cases: page 1 is `first`, page 2 `second`, then nothing. */
function paged(first: UndatedConfirm[], second: UndatedConfirm[], runGh: unknown, over: Record<string, unknown> = {}) {
  const dated: number[] = [];
  const more: UndatedConfirm[] = [];
  const opts = {
    sink: { upsertMergeConfirm: () => true, setMergedAt: (d: UndatedConfirm) => (dated.push(d.prNumber), true) },
    repos: [],
    repoPaths: {},
    repoUrls: { "/m": "RuneLind/muninn", "/e": "example-org/e" },
    sinceIso: day(1),
    undated: first,
    moreUndated: (after: UndatedConfirm) => (more.push(after), after === first[first.length - 1] ? second : []),
    runGh,
    now: () => Date.parse(day(30)),
    ...over,
  };
  return { opts, dated, more };
}

/** FINDING 1: export dating never waits on the gh budget or a host hold. */
describe("finding 1: an export-covered row on a later page is dated when gh cannot ask", () => {
  test("no gh binary: page 1's askable row stops gh, page 2's export row is still dated", async () => {
    const refresher = new MergeConfirmRefresher(0);
    const { opts, dated } = paged([row("/m", 1, day(25))], [row("/e", 2, day(24))], async () => ({ ok: false, out: "", notFound: true, error: "gh not found" }), {
      remoteExports: exportFor(),
    });
    const report = await refresher.refresh(opts as never, true);
    expect(dated).toEqual([2]);
    expect(report.dated).toMatchObject({ asked: 0, dated: 1, deferred: 1, stopped: "gh-missing" });
  });

  test("a spent gh budget on page 1: page 2's export row is dated with no gh call", async () => {
    const first = Array.from({ length: MERGE_CONFIRM_GH_DATE_MAX_CALLS }, (_, i) => row("/m", 100 + i, day(25, 0, i)));
    const calls: number[] = [];
    const { opts, dated } = paged(first, [row("/e", 2, day(24))], async (_s: string, pr: number) => (calls.push(pr), merged(pr)), {
      remoteExports: exportFor(),
    });
    const report = await new MergeConfirmRefresher(0).refresh(opts as never, true);
    expect(calls).toHaveLength(MERGE_CONFIRM_GH_DATE_MAX_CALLS);
    expect(dated).toContain(2);
    expect(report.dated).toMatchObject({ asked: MERGE_CONFIRM_GH_DATE_MAX_CALLS, dated: MERGE_CONFIRM_GH_DATE_MAX_CALLS + 1 });
  });
});

/** The loop end for gh rows (fix round 1 verify gap): budget and host hold stop the asks. */
describe("the budget and host-hold end, as behaviour for gh rows", () => {
  for (const withExport of [false, true]) {
    test(`a spent budget: a gh row on page 2 is not asked (${withExport ? "an export keeps the paging going" : "no export"})`, async () => {
      const first = Array.from({ length: MERGE_CONFIRM_GH_DATE_MAX_CALLS }, (_, i) => row("/m", 100 + i, day(25, 0, i)));
      const calls: number[] = [];
      const { opts } = paged(
        first,
        [row("/m", 7, day(24))],
        async (_s: string, pr: number) => (calls.push(pr), merged(pr)),
        withExport ? { remoteExports: exportFor() } : {},
      );
      const report = await new MergeConfirmRefresher(0).refresh(opts as never, true);
      expect(calls).not.toContain(7);
      expect(calls).toHaveLength(MERGE_CONFIRM_GH_DATE_MAX_CALLS);
      expect(report.dated?.asked).toBe(MERGE_CONFIRM_GH_DATE_MAX_CALLS);
    });
  }

  test("a rate limit on page 1: a gh row on page 2 is not asked, with an export present too", async () => {
    const calls: number[] = [];
    const { opts, dated } = paged(
      [row("/m", 1, day(25))],
      [row("/m", 7, day(24)), row("/e", 2, day(23))],
      async (_s: string, pr: number) => (calls.push(pr), { ok: false, out: "", error: "API rate limit exceeded for user" }),
      { remoteExports: exportFor() },
    );
    const report = await new MergeConfirmRefresher(0).refresh(opts as never, true);
    expect(calls).toEqual([1]);
    expect(dated).toEqual([2]);
    expect(report.dated).toMatchObject({ asked: 1, stopped: "rate-limit" });
  });
});

/** The repeat guard (fix round 1 verify gap): a page that repeats a row ends the half. */
describe("the repeat guard", () => {
  test("a cursor that hands back the same held page ends the half after one repeat", async () => {
    const refresher = new MergeConfirmRefresher(0);
    const nowMs = Date.parse(day(30));
    (refresher as unknown as { dateHold: Map<string, number> }).dateHold.set("runelind/muninn#1", nowMs + 86_400_000);
    const page = [row("/m", 1, day(25))];
    let calls = 0;
    const report = await refresher.refresh(
      {
        sink: { upsertMergeConfirm: () => true, setMergedAt: () => true },
        repos: [],
        repoPaths: {},
        repoUrls: { "/m": "RuneLind/muninn" },
        sinceIso: day(1),
        undated: page,
        // A broken cursor: the same page every time. Bounded so a missing guard fails, not hangs.
        moreUndated: () => (++calls > 50 ? [] : page),
        runGh: async () => merged(1),
        now: () => nowMs,
      } as never,
      true,
    );
    expect(calls).toBe(1);
    expect(report.dated).toBeUndefined();
  });
});

/** The keyset tie-break (fix round 1 verify gap): rows sharing one confirmed_at page in order, none skipped. */
describe("undatedMergeConfirms' keyset tie-break", () => {
  test("three rows with one confirmed_at, read one per page: every row, project then PR", () => {
    const { s, undated, done } = scratchStore();
    try {
      undated("/b", 2, day(20));
      undated("/a", 3, day(20));
      undated("/a", 1, day(20));
      undated("/c", 4, day(20));
      undated("/z", 5, day(21));
      const seen: string[] = [];
      let page = s.undatedMergeConfirms(day(1), 1);
      while (page.length && seen.length < 10) {
        seen.push(`${page[0]!.project}#${page[0]!.prNumber}`);
        page = s.undatedMergeConfirms(day(1), 1, page[0]);
      }
      expect(seen).toEqual(["/z#5", "/a#1", "/a#3", "/b#2", "/c#4"]);
    } finally {
      done();
    }
  });
});

/** FINDING 2: a row's slug does not depend on the page it lands on. */
describe("finding 2: the slug fold's projects are the same on every page", () => {
  test("`<checkout>-8359` on page 1, its checkout's row on page 2: dated under the checkout's slug", async () => {
    const { s, undated, dir, done } = scratchStore();
    try {
      const api = join(dir, "x", "meadow-api");
      mkdirSync(api, { recursive: true });
      mkdirSync(`${api}-8359`, { recursive: true });
      // 199 newer rows with no slug fill page 1 ahead of the suffixed key.
      for (let i = 0; i < 199; i++) undated("/noslug", 3000 + i, day(25, 2, 0, i));
      undated(`${api}-8359`, 5, day(20));
      undated(api, 6, day(10));
      const calls: string[] = [];
      const report = await refreshFromServe(new MergeConfirmRefresher(0), {
        store: s,
        repoPaths: {},
        repoUrls: { [api]: "example-org/meadow-api" },
        nowMs: Date.parse(day(30)),
        runGh: (async (slug: string, pr: number) => (calls.push(`${slug}#${pr}`), merged(pr))) as never,
        log: () => {},
      });
      expect(calls).toEqual(["example-org/meadow-api#5", "example-org/meadow-api#6"]);
      expect(report?.dated).toMatchObject({ asked: 2, dated: 2, noSlug: 199 });
    } finally {
      done();
    }
  });
});

/**
 * FINDING 3: E11 refuses only a merge command a gate hook refused (option B).
 * A `gh pr merge` that ran and said "already merged" stores a mergeOk-0 row;
 * a merge GitHub landed minutes earlier confirms it.
 */
describe("finding 3: E11 is narrowed to hook-refused merge commands", () => {
  const S = "Ship it (#34)";
  test("a lone `gh pr merge` that said 'already merged', merged 8 min earlier: merged on the ledger and /api/merges", () => {
    const { s, put, done } = scratchStore();
    try {
      put("merge-cmd", "jv", day(19, 12, 8), { prNumber: 34, quote: `gh pr merge 34 --squash --subject "${S}"` });
      s.upsertMergeConfirm({ project: "/acme/skatt", prNumber: 34, sha: "s34", subject: S, confirmedAt: day(20), source: "gh", mergedAt: day(19, 12, 0) });
      expect(buildPipelineLedger(s.ledgerInputForSessions(["jv"])).merges.map((m) => [m.via, m.state])).toEqual([["merge-cmd", "merged"]]);
      expect(s.mergesForSessions(["jv"]).map((r) => r.subject)).toEqual([S]);
    } finally {
      done();
    }
  });

  test("the phantom, refused by the merge-gate hook, is still refused on both (claude-usage #1, eaab8321)", () => {
    const { s, put, done } = scratchStore();
    try {
      const id = put("merge-cmd", "eaab", day(27, 21, 57), { prNumber: 1, project: "/cu", repo: "/cu", quote: "gh pr merge 1 --squash" });
      put("hook-refused", "eaab", day(27, 21, 57), { toolUseId: id, quote: "PreToolUse:Bash hook error: merge-gate-deny" });
      s.upsertMergeConfirm({ project: "/cu", prNumber: 1, sha: "abc", subject: "Add JSONL parser core library (#1)", confirmedAt: day(28), mergedAt: "2026-07-05T16:41:51.000Z" });
      expect(buildPipelineLedger(s.ledgerInputForSessions(["eaab"])).merges.map((m) => m.state)).toEqual(["merge-unconfirmed"]);
      expect(s.mergesForSessions(["eaab"]).map((r) => r.subject)).toEqual([null]);
    } finally {
      done();
    }
  });

  test("a refusal in ANOTHER session does not refuse this one's command", () => {
    const { s, put, done } = scratchStore();
    try {
      const id = put("merge-cmd", "jv", day(19, 12, 8), { prNumber: 34, quote: `gh pr merge 34 --squash --subject "${S}"` });
      put("hook-refused", "other", day(19, 12, 8), { toolUseId: id, quote: "PreToolUse:Bash hook error" });
      s.upsertMergeConfirm({ project: "/acme/skatt", prNumber: 34, sha: "s34", subject: S, confirmedAt: day(20), source: "gh", mergedAt: day(19, 12, 0) });
      expect(buildPipelineLedger(s.ledgerInputForSessions(["jv"])).merges.map((m) => m.state)).toEqual(["merged"]);
      expect(s.mergesForSessions(["jv"]).map((r) => r.subject)).toEqual([S]);
    } finally {
      done();
    }
  });

  test("D6: a denied `gh pr merge`, then a UI merge after it: merged on both", () => {
    const { s, put, done } = scratchStore();
    try {
      const id = put("merge-cmd", "d6", day(19, 12, 0), { prNumber: 35, quote: "gh pr merge 35 --squash" });
      put("hook-refused", "d6", day(19, 12, 0), { toolUseId: id, quote: "PreToolUse:Bash hook error: merge-gate-deny" });
      s.upsertMergeConfirm({ project: "/acme/skatt", prNumber: 35, sha: "s35", subject: "Ship (#35)", confirmedAt: day(20), source: "gh", mergedAt: day(19, 12, 5) });
      expect(buildPipelineLedger(s.ledgerInputForSessions(["d6"])).merges.map((m) => m.state)).toEqual(["merged"]);
      expect(s.mergesForSessions(["d6"]).map((r) => r.subject)).toEqual(["Ship (#35)"]);
    } finally {
      done();
    }
  });

  test("the ledger reads `hookRefused` off the merge event: refused → unconfirmed, not refused → merged", () => {
    const run = (hookRefused: number) =>
      buildPipelineLedger({
        merges: [
          {
            host: "macpro",
            sessionId: "s1",
            uuid: "u1",
            toolUseId: "tu1",
            seq: 0,
            timestamp: day(19, 12, 30),
            project: "/acme/skatt",
            kind: "merge-cmd",
            prNumber: 12,
            repo: "/acme/skatt",
            quote: "gh pr merge 12 --squash",
            hookRefused,
          } as LedgerEvent,
        ],
        gates: [],
        reviewTyped: [],
        reviews: [],
        confirms: [{ project: "/acme/skatt", prNumber: 12, sha: "s12", subject: "Ship (#12)", confirmedAt: day(28), mergedAt: day(19, 11, 50) }],
        campaignSessions: new Set(),
      } as LedgerInput).merges.map((m) => m.state);
    expect(run(1)).toEqual(["merge-unconfirmed"]);
    expect(run(0)).toEqual(["merged"]);
  });
});
