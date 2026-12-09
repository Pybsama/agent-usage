/**
 * Markers v31, fix round 2 batch 1: every surface that resolves node ids
 * confirms the enqueue from the export (Q1), a non-`view` hint is judged by
 * the repo the cwd is in rather than its directory name (Q2), and the pins
 * and per-request export parse (Q3).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPipelineLedger, repoKeyResolver, type LedgerEvent, type LedgerInput } from "../src/pipeline-ledger";
import { newPipelineScanState, pipelineEventsFromEntry, type PipelineEvent } from "../src/pipeline-markers";
import type { IsProjectRoot } from "../src/project";

const NODE = "PR_kwDOQKIFT88AAAABHJ_GGg";
const SLUG = "example-org/meadow-e2e-tests";
const compose = (n: number) => `pbcopy <<'EOF'\nFix the thing (#${n})\n\nBody.\nEOF`;
const composed = (events: PipelineEvent[]) => events.filter((e) => e.kind === "squash-composed").map((e) => [e.prNumber, e.repo]);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-v31-fix2-b1-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Claude transcript entries through one shared state, as the scanner reads a file. */
function claude(commands: string[], cwd: string, ctxOver: Record<string, unknown> = {}, t0 = Date.UTC(2026, 9, 7, 16)): PipelineEvent[] {
  const state = newPipelineScanState();
  const ctx = { sourceFile: "t", isProjectRoot: (() => false) as IsProjectRoot, fallbackProject: "?", host: "mini", ...ctxOver };
  return commands.flatMap((command, i) =>
    pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: `u${i}`,
        sessionId: "s1",
        cwd,
        timestamp: new Date(t0 + i * 10_000).toISOString(),
        message: { role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "Bash", input: { command } }] },
      },
      ctx as never,
      state,
    ),
  );
}

describe("Q2: a non-view hint is judged by the repo the cwd is in", () => {
  const H = "/Users/rune";
  const repoPaths = {
    "RuneLind/claude-skills": `${H}/.claude/skills`,
    "RuneLind/muninn": `${H}/source/private/muninn`,
    "RuneLind/huginn": `${H}/source/private/huginn`,
    [SLUG]: `${H}/source/acme/meadow-e2e-tests`,
    [`${H}/source/acme/meadow-e2e-tests-claude`]: `${H}/source/acme/meadow-e2e-tests`,
  };
  const local = new Set([
    `${H}/.claude/skills`,
    `${H}/source/private/claude-skills-wt-r14hook`,
    `${H}/source/private/muninn`,
    `${H}/source/private/muninn-wt-x`,
    `${H}/source/private/huginn-worktrees/feat`,
    `${H}/source/acme/meadow-e2e-tests-claude`,
    `${H}/source/private/huginn/huginn-jarvis`,
  ]);
  const isLocal: IsProjectRoot = (p) => local.has(p);
  const localCtx = { isProjectRoot: isLocal, isKnownRepo: isLocal, repoKeyOf: repoKeyResolver(repoPaths) };
  const cases: [string, string, string, Record<string, unknown>, string][] = [
    ["a <repo>-wt-x sibling worktree", `${H}/source/private/claude-skills-wt-r14hook`, "RuneLind/claude-skills", localCtx, "RuneLind/claude-skills"],
    ["a renamed clone repoPaths maps to the slug", `${H}/.claude/skills`, "RuneLind/claude-skills", localCtx, "RuneLind/claude-skills"],
    ["another repo from a sibling worktree: dropped", `${H}/source/private/muninn-wt-x`, "RuneLind/huginn", localCtx, `${H}/source/private/muninn-wt-x`],
  ];
  for (const [name, cwd, slug, ctx, want] of cases) {
    test(`${name}: gh pr checks 77 -R ${slug} from ${cwd.replace(H, "~")} → ${want.replace(H, "~")}`, () => {
      expect(composed(claude([`gh pr checks 77 -R ${slug}`, compose(77)], cwd, ctx))).toEqual([[77, want]]);
    });
  }
  test("with no repoPaths a sibling worktree is still its repo by name", () => {
    const ctx = { isProjectRoot: isLocal, isKnownRepo: isLocal };
    expect(composed(claude([`gh pr checks 77 -R RuneLind/claude-skills`, compose(77)], `${H}/source/private/claude-skills-wt-r14hook`, ctx))).toEqual([
      [77, "RuneLind/claude-skills"],
    ]);
  });
});

describe("Q3: pins", () => {
  const T0 = Date.UTC(2026, 9, 7, 16);
  const ENQ_SEC = 60;
  const ev = (over: Partial<LedgerEvent>): LedgerEvent => ({
    host: "macpro",
    sessionId: "ses_a",
    uuid: "u-enq",
    toolUseId: "t-enq",
    seq: 0,
    timestamp: new Date(T0 + ENQ_SEC * 1000).toISOString(),
    project: "/acme/meadow-console",
    kind: "merge-cmd",
    prNumber: null,
    repo: "/acme/meadow-console",
    quote: `gh api graphql -f query='mutation{enqueuePullRequest(input:{pullRequestId:"${NODE}"}){mergeQueueEntry{state}}}'`,
    provider: "opencode",
    mergeQueued: 1,
    ...over,
  });
  const stateWithMergeAt = (sec: number) =>
    buildPipelineLedger({
      merges: [ev({})],
      gates: [],
      reviewTyped: [],
      reviews: [],
      confirms: [],
      campaignSessions: new Set(),
      prNodeIds: [{ nodeId: NODE, repo: SLUG, prNumber: 372 }],
      exportedMerges: [
        { slug: SLUG, prNumber: 372, mergedAt: new Date(T0 + sec * 1000).toISOString(), sha: "3fafe46", subject: "t (#372)", host: "macpro", listedAt: new Date(T0 + 3_600_000).toISOString() },
      ],
    } as LedgerInput).merges.find((m) => m.prNumber === 372 && m.sessionId === "ses_a")!.state;

  test("the 60 s skew margin: a merge 30 s before the enqueue confirms it, 90 s before does not", () => {
    expect([stateWithMergeAt(ENQ_SEC - 30), stateWithMergeAt(ENQ_SEC - 90)]).toEqual(["merged", "queued"]);
  });

});
