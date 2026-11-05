// Round-15 P4 (R15-5, #254, ruling E6): a `<known>-<suffix>` checkout folds
// onto its repo, and a branch whose head is on an OPEN PR credits that PR by head.
// The clock veto this also pinned went with the clock arms (v37).
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPipelineLedger, canonRepoKey, repoAliasMap, type PrHeadRef } from "../src/pipeline-ledger";
import { PIPELINE_MARKERS_VERSION, type PipelineEvent } from "../src/pipeline-markers";
import { SqliteStore } from "../src/store";

const PRIV = "/Users/rune/source/private";
const GROCERY = `${PRIV}/nm-ai-grocerybot`;
const EMPLOYER = "/Users/rune/source/acme";
const API = `${EMPLOYER}/meadow-api`;
const scratch = () => mkdtempSync(join(tmpdir(), "claude-usage-r15-p4-"));

describe("canonRepoKey: <known>-<suffix> (E6)", () => {
  const known = new Set([GROCERY, API, `${PRIV}/nm-ai`, `${EMPLOYER}/meadow`, `${EMPLOYER}/meadow-e2e-tests`, `${EMPLOYER}/meadow-e2e-tests-claude`]);
  const aliases = repoAliasMap({
    "example-org/meadow-api": API,
    [`${EMPLOYER}/meadow-api-claude`]: API,
    "example-org/meadow-gizmo": `${EMPLOYER}/meadow-gizmo`,
  });
  const canon = (k: string) => canonRepoKey(k, aliases, known);

  test("the three round-15 worktree keys fold onto their repo", () => {
    expect(canon(`${GROCERY}-pr14`)).toBe(GROCERY);
    expect(canon(`${GROCERY}-gate`)).toBe(GROCERY);
    expect(canon(`${API}-8359`)).toBe(API);
  });

  test("the LONGEST known prefix wins: nm-ai-grocerybot, not nm-ai", () => {
    expect(canon(`${GROCERY}-a-b`)).toBe(GROCERY);
  });

  test("a key that is itself known or configured never folds", () => {
    // A project of its own (a separate clone sessions ran in).
    expect(canon(`${EMPLOYER}/meadow-e2e-tests-claude`)).toBe(`${EMPLOYER}/meadow-e2e-tests-claude`);
    // A configured path key resolves through its alias, not the fold.
    expect(canon(`${EMPLOYER}/meadow-api-claude`)).toBe(API);
    // A configured checkout beside a known `meadow`.
    expect(canon(`${EMPLOYER}/meadow-gizmo`)).toBe(`${EMPLOYER}/meadow-gizmo`);
  });

  test("no known prefix, a nested path, a trailing dash and a slug stay as they are", () => {
    expect(canon(`${PRIV}/trader-burnin`)).toBe(`${PRIV}/trader-burnin`);
    expect(canon(`${GROCERY}/sub-dir`)).toBe(`${GROCERY}/sub-dir`);
    expect(canon(`${PRIV}/nm-ai-`)).toBe(`${PRIV}/nm-ai-`);
    expect(canon("RuneLind/nm-ai-grocerybot-pr14")).toBe("RuneLind/nm-ai-grocerybot-pr14");
  });

  test("the checkout set decides, not a root set holding the key itself", () => {
    const roots = new Set([...known, `${GROCERY}-pr14`]);
    expect(canonRepoKey(`${GROCERY}-pr14`, aliases, roots)).toBe(`${GROCERY}-pr14`);
    expect(canonRepoKey(`${GROCERY}-pr14`, aliases, roots, known)).toBe(GROCERY);
  });
});

/** One session: a branch-target review launch and a later merge row. */
function seed(store: SqliteStore, opts: { kind: "merge-cmd" | "squash-composed"; pr: number; repo: string; project: string; target: string }) {
  const pipe = (over: Partial<PipelineEvent> & { uuid: string; kind: PipelineEvent["kind"] }) =>
    store.upsertPipelineEvent({
      host: "macpro",
      sessionId: "s1",
      toolUseId: "",
      seq: 0,
      timestamp: "2026-10-16T12:44:53.000Z",
      project: opts.project,
      prNumber: null,
      repo: opts.repo,
      quote: "q",
      markersVersion: PIPELINE_MARKERS_VERSION,
      ...over,
    });
  pipe({
    uuid: "m",
    kind: opts.kind,
    toolUseId: "tm",
    prNumber: opts.pr,
    quote: opts.kind === "merge-cmd" ? `cd ${opts.repo} && gh pr merge ${opts.pr} --squash` : `8359 Send kodeverk som tekst (#${opts.pr})`,
  });
  pipe({ uuid: "l", kind: "review-launch", toolUseId: "tu_l", timestamp: "2026-10-16T12:00:07.000Z", repo: `=${opts.target}`, project: opts.project });
  store.upsertLink({ toolUseId: "tu_l", agentId: "ag_l" });
  store.upsertReviewRun({
    agentId: "ag_l",
    sessionId: "s1",
    timestamp: "2026-10-16T12:20:00.000Z",
    findingsCount: 1,
    empirical: true,
    verdictQuote: "Verdict: 1 findings",
    source: "handback",
    markersVersion: PIPELINE_MARKERS_VERSION,
  });
}

const REPO_PATHS = { "example-org/meadow-api": API, [`${EMPLOYER}/meadow-api-claude`]: API };
const ledgerOf = (store: SqliteStore, headRefs: PrHeadRef[] = []) =>
  buildPipelineLedger(store.pipelineLedgerInput("2026-10-16T00:00:00.000Z", { repoPaths: REPO_PATHS, headRefs }));

describe("meadow-api #3564: a worktree-keyed row of an open PR (#254)", () => {
  const withStore = (fn: (store: SqliteStore) => void) => {
    const dir = scratch();
    const store = new SqliteStore(join(dir, "s.db"), { host: "mini" });
    try {
      seed(store, {
        kind: "squash-composed",
        pr: 3564,
        repo: `${API}-8359`,
        project: `${EMPLOYER}/meadow-api-claude`,
        target: "example-org/meadow-api@MEADOW-8359-kafka-kodeverk-som-tekst",
      });
      fn(store);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("no head: the row folds onto meadow-api, and the review credits nothing until its head is known (v37)", () =>
    withStore((store) => {
      const m = ledgerOf(store).merges.find((r) => r.prNumber === 3564)!;
      expect(m.repo).toBe(API);
      expect(m.reviewed).toBe(false);
      expect(m.review.placedBy).toEqual({});
    }));

  test("an OPEN head in the export credits #3564 by head", () =>
    withStore((store) => {
      const open: PrHeadRef = { repo: "example-org/meadow-api", prNumber: 3564, headRef: "MEADOW-8359-kafka-kodeverk-som-tekst", mergedAt: null };
      const m = ledgerOf(store, [open]).merges.find((r) => r.prNumber === 3564)!;
      expect(m.reviewed).toBe(true);
      expect(m.review.placedBy).toEqual({ head: 1 });
    }));

  test("an open and an in-reach merged PR on one branch credit neither (a reused name)", () =>
    withStore((store) => {
      const branch = "MEADOW-8359-kafka-kodeverk-som-tekst";
      const heads: PrHeadRef[] = [
        { repo: "example-org/meadow-api", prNumber: 3564, headRef: branch, mergedAt: null },
        { repo: "example-org/meadow-api", prNumber: 3570, headRef: branch, mergedAt: "2026-10-16T13:00:00Z" },
      ];
      const m = ledgerOf(store, heads).merges.find((r) => r.prNumber === 3564)!;
      expect(m.reviewed).toBe(false);
    }));
});

describe("a branch target reaches a `-wt-` sibling's row (#254)", () => {
  test("a `-wt-` sibling row takes a branch target by its head; with no head, no row does", () => {
    const head: PrHeadRef = { repo: "example-org/meadow-api", prNumber: 77, headRef: "some-branch", mergedAt: "2026-10-17T12:00:00.000Z" };
    for (const [repo, heads, credited] of [
      [`${API}-wt-hotfix`, [head], true],
      [`${API}-wt-hotfix`, [], false],
      [`${EMPLOYER}/meadow-web`, [], false],
    ] as const) {
      const dir = scratch();
      const store = new SqliteStore(join(dir, "s.db"), { host: "mini" });
      try {
        seed(store, { kind: "merge-cmd", pr: 77, repo, project: API, target: "example-org/meadow-api@some-branch" });
        const m = ledgerOf(store, [...heads]).merges.find((r) => r.prNumber === 77)!;
        expect([repo, m.reviewed]).toEqual([repo, credited]);
      } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
