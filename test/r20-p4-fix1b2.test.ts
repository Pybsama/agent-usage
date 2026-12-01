/**
 * Round-20 P4, third build (claude-usage #328), fix round 1 batch 2: one
 * `describe` per finding, each red against 0c7432e for the reason it names.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MergeConfirmRefresher, checkoutCandidates, confirmSlugFor, formatDatingLine } from "../src/merge-confirm";
import { buildPipelineLedger } from "../src/pipeline-ledger";
import { PIPELINE_MARKERS_VERSION } from "../src/pipeline-markers";
import { SqliteStore } from "../src/store";

const day = (d: number, hh = 12, mm = 0) => new Date(Date.UTC(2026, 10, d, hh, mm)).toISOString();

/**
 * FINDING 1: the dating half resolved a slug with `ghSlugFor` alone, which
 * does not fold a `<checkout>-<suffix>` key (`meadow-api-8359`), so such a
 * row was dropped silently: neither asked nor counted. The backfill's
 * `slugOf` folds it through `checkoutCandidates`.
 */
describe("finding 1: the dating half resolves a suffixed checkout key the way the backfill does", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "p4c-f1b2-"));
    mkdirSync(join(dir, "meadow-api"));
    mkdirSync(join(dir, "meadow-api-8359"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const opts = (undated: { project: string; prNumber: number; sha: string; approxAt: string }[], runGh: never, set: unknown[]) => ({
    sink: { upsertMergeConfirm: () => true, setMergedAt: (u: unknown) => (set.push(u), true) },
    repos: [],
    repoPaths: { "example-org/meadow-api": join(dir, "meadow-api") },
    repoUrls: {},
    sinceIso: day(1),
    undated,
    knownHeads: [],
    ghOwners: ["example-org"],
    runGh,
    now: () => Date.parse(day(25)),
  });

  test("a row under meadow-api-8359 is asked of example-org/meadow-api and dated", async () => {
    const calls: string[] = [];
    const runGh = (async (slug: string, pr: number) => {
      calls.push(`${slug}#${pr}`);
      return { ok: true, out: JSON.stringify({ state: "MERGED", mergedAt: day(20, 12, 10), mergeCommit: { oid: "m0" } }) };
    }) as never;
    const set: any[] = [];
    const r = await new MergeConfirmRefresher(0).refresh(
      opts([{ project: join(dir, "meadow-api-8359"), prNumber: 3600, sha: "m0", approxAt: day(20) }], runGh, set) as never,
      true,
    );
    expect(calls).toEqual(["example-org/meadow-api#3600"]);
    expect(r.dated).toMatchObject({ asked: 1, dated: 1 });
    expect(set.map((u) => u.mergedAt)).toEqual([day(20, 12, 10)]);
  });

  test("a checkout no repoPaths entry names is found among the refresh's repo keys", async () => {
    const calls: string[] = [];
    const runGh = (async (slug: string, pr: number) => {
      calls.push(`${slug}#${pr}`);
      return { ok: true, out: JSON.stringify({ state: "MERGED", mergedAt: day(20, 12, 10), mergeCommit: { oid: "m0" } }) };
    }) as never;
    const r = await new MergeConfirmRefresher(0).refresh(
      {
        ...opts([{ project: join(dir, "meadow-api-8359"), prNumber: 3600, sha: "m0", approxAt: day(20) }], runGh, []),
        repos: [join(dir, "meadow-api")],
        repoPaths: {},
        repoUrls: { [join(dir, "meadow-api")]: "example-org/meadow-api" },
      } as never,
      true,
    );
    expect(calls).toEqual(["example-org/meadow-api#3600"]);
    expect(r.dated).toMatchObject({ asked: 1, dated: 1 });
  });

  test("a checkout in another directory is no suffix: meadow-kode-wiki is not bots/meadow", () => {
    mkdirSync(join(dir, "acme", "meadow-kode-wiki"), { recursive: true });
    mkdirSync(join(dir, "bots", "meadow"), { recursive: true });
    const repoPaths = { "o/meadow-bot": join(dir, "bots", "meadow") };
    expect(checkoutCandidates(join(dir, "acme", "meadow-kode-wiki"), repoPaths, [])).toEqual([join(dir, "acme", "meadow-kode-wiki")]);
    expect(confirmSlugFor(join(dir, "acme", "meadow-kode-wiki"), repoPaths, {}, [])).toBeNull();
    // ...while a sibling still folds.
    expect(confirmSlugFor(join(dir, "meadow-api-8359"), { "example-org/meadow-api": join(dir, "meadow-api") }, {}, [])).toBe("example-org/meadow-api");
  });

  test("a row whose key resolves to no repo is counted on the dating line, not dropped", async () => {
    const runGh = (async () => {
      throw new Error("never asked");
    }) as never;
    const r = await new MergeConfirmRefresher(0).refresh(
      opts([{ project: join(dir, "nowhere-else"), prNumber: 7, sha: "x", approxAt: day(20) }], runGh, []) as never,
      true,
    );
    expect(r.dated).toMatchObject({ asked: 0, dated: 0, noSlug: 1 });
    expect(formatDatingLine(r.dated!)).toContain("1 with no GitHub repo");
  });
});

/**
 * FINDING 3: the boundaries that split one verify or class-check key were
 * taken from the REPORTED rows, so a compose inside a closed window whose
 * merge lands after `until` split nothing there, and the window counted fewer
 * rounds than the open-ended run restricted to it.
 */
describe("finding 3: a closed window splits verify and class-check keys on every loaded row", () => {
  test("a compose at day 20 merged at day 25 splits the same lines stated at day 19 and day 21 in [15, 22)", () => {
    const dir = mkdtempSync(join(tmpdir(), "p4c-f1b2-w-"));
    const s = new SqliteStore(join(dir, "u.db"));
    let k = 0;
    const put = (kind: string, timestamp: string, over: Record<string, unknown> = {}) => {
      k++;
      s.upsertPipelineEvent({
        host: "macpro",
        provider: "claude",
        sessionId: "s",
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
    };
    try {
      put("squash-composed", day(20), { prNumber: 41, quote: "Ship (#41)" });
      s.upsertMergeConfirm({ project: "/acme/skatt", prNumber: 41, sha: "s41", subject: "Ship (#41)", confirmedAt: day(28), mergedAt: day(25) });
      const verify = "verify pass (fix round 1): 1 findings, 0 defects (0 injected) — red→green 1/1 — ok";
      const klass = "class check: round 3 on the `quote()` cut — enumerating the state space";
      for (const d of [19, 21]) {
        put("gate-verify", day(d), { quote: verify });
        put("class-check", day(d), { quote: klass });
      }
      const open = buildPipelineLedger(s.pipelineLedgerInput(day(15), {}));
      const closed = buildPipelineLedger(s.pipelineLedgerInput(day(15), { untilIso: day(22) }));
      expect(open.compliance.verifyRounds).toBe(2);
      expect(open.compliance.classChecks).toBe(2);
      expect(closed.merges).toEqual([]);
      expect(closed.compliance.verifyRounds).toBe(2);
      expect(closed.compliance.classChecks).toBe(2);
    } finally {
      s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
