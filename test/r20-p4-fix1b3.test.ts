/**
 * Round-20 P4, third build (claude-usage #328), fix round 1 batch 3, item 1:
 * `undatedMergeConfirms` returned at most 200 rows, newest first, and the
 * dating half's holds and skips live in memory, so 200+ newer rows it holds
 * or cannot ask starved every older row. Red against 6db901e: the older row
 * is never asked. Driven through the real store and `refreshFromServe`.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MergeConfirmRefresher, refreshFromServe } from "../src/merge-confirm";
import { PIPELINE_MARKERS_VERSION } from "../src/pipeline-markers";
import { SqliteStore } from "../src/store";

const day = (d: number, hh = 12, mm = 0, ss = 0) => new Date(Date.UTC(2026, 10, d, hh, mm, ss)).toISOString();

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "p4c-f1b3-"));
  const s = new SqliteStore(join(dir, "u.db"));
  let k = 0;
  // A session merged PR `pr` (any repo): what makes a confirmation undated-eligible.
  const merged = (pr: number) => {
    k++;
    s.upsertPipelineEvent({
      host: "macpro",
      provider: "claude",
      sessionId: "s",
      uuid: `e${k}`,
      toolUseId: `t${k}`,
      seq: 0,
      timestamp: day(5),
      project: "/ledger",
      kind: "squash-composed" as never,
      prNumber: pr,
      repo: "/ledger",
      quote: `Ship (#${pr})`,
      markersVersion: PIPELINE_MARKERS_VERSION,
    });
  };
  const undated = (project: string, pr: number, confirmedAt: string) => {
    merged(pr);
    s.upsertMergeConfirm({ project, prNumber: pr, sha: `sha${pr}`, subject: `Ship (#${pr})`, confirmedAt, mergedAt: day(9), mergedAtApprox: true });
  };
  return { s, undated, done: () => (s.close(), rmSync(dir, { recursive: true, force: true })) };
}

const OLDER = 7;
const ghFor = (calls: string[]) => async (slug: string, pr: number) => {
  calls.push(`${slug}#${pr}`);
  return { ok: true as const, out: JSON.stringify({ state: "MERGED", mergedAt: day(9, 12, 20), mergeCommit: { oid: `sha${pr}` } }) };
};

describe("item 1: rows the dating half holds or cannot ask never starve an older datable row", () => {
  test("201 newer held rows: the older row is still asked and dated", async () => {
    const { s, undated, done } = scratch();
    try {
      for (let i = 0; i < 201; i++) undated("/mimir", 1000 + i, day(25, 0, 0, i));
      undated("/m", OLDER, day(10));
      const refresher = new MergeConfirmRefresher(0);
      const nowMs = Date.parse(day(30));
      // What an undatable answer leaves behind (MERGE_CONFIRM_GH_UNDATABLE_HOLD_MS).
      const holds = (refresher as unknown as { dateHold: Map<string, number> }).dateHold;
      for (let i = 0; i < 201; i++) holds.set(`runelind/mimir#${1000 + i}`, nowMs + 86_400_000);
      const calls: string[] = [];
      const report = await refreshFromServe(refresher, {
        store: s,
        repoPaths: {},
        repoUrls: { "/mimir": "RuneLind/mimir", "/m": "RuneLind/muninn" },
        nowMs,
        runGh: ghFor(calls) as never,
        log: () => {},
      });
      expect(calls).toEqual([`RuneLind/muninn#${OLDER}`]);
      expect(report?.dated).toMatchObject({ asked: 1, dated: 1 });
      expect(s.db.query("SELECT merged_at AS m, merged_at_approx AS a FROM merge_confirm WHERE pr_number = ?").get(OLDER)).toEqual({
        m: day(9, 12, 20),
        a: 0,
      });
    } finally {
      done();
    }
  });

  test("201 newer rows with no slug or an owner gh may not ask: the older row is still asked", async () => {
    const { s, undated, done } = scratch();
    try {
      for (let i = 0; i < 101; i++) undated("/other", 2000 + i, day(25, 1, 0, i));
      for (let i = 0; i < 100; i++) undated("/noslug", 3000 + i, day(25, 2, 0, i));
      undated("/m", OLDER, day(10));
      const calls: string[] = [];
      const report = await refreshFromServe(new MergeConfirmRefresher(0), {
        store: s,
        repoPaths: {},
        repoUrls: { "/other": "someone/else", "/m": "RuneLind/muninn" },
        ghOwners: ["RuneLind"],
        nowMs: Date.parse(day(30)),
        runGh: ghFor(calls) as never,
        log: () => {},
      });
      expect(calls).toEqual([`RuneLind/muninn#${OLDER}`]);
      expect(report?.dated).toMatchObject({ asked: 1, dated: 1, noSlug: 100 });
    } finally {
      done();
    }
  });
});
