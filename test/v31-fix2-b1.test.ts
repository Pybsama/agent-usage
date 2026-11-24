/**
 * Markers v31, fix round 2 batch 1: every surface that resolves node ids
 * confirms the enqueue from the export (Q1), a non-`view` hint is judged by
 * the repo the cwd is in rather than its directory name (Q2), and the pins
 * and per-request export parse (Q3).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIRM_EXPORT_FILE } from "../src/confirm-export";
import { readOpencodePipeline } from "../src/opencode-pipeline";
import { buildPipelineLedger, repoKeyResolver, type LedgerEvent, type LedgerInput } from "../src/pipeline-ledger";
import { newPipelineScanState, pipelineEventsFromEntry, type PipelineEvent } from "../src/pipeline-markers";
import type { IsProjectRoot } from "../src/project";
import { startServer } from "../src/server";
import { SqliteStore } from "../src/store";
import { EXEC, SLATED_SLUG, seedPlanStore, writePlanDir } from "./plan-fixture";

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

describe("Q1: the plan rollup and /api/merges confirm an export-merged enqueue as /api/pipeline does", () => {
  // Relative to now, together: /api/pipeline clamps `since` to
  // now - PIPELINE_MAX_DAYS, so fixed dates age out of its window.
  const ENQ_MS = Date.now() - 86_400_000;
  const ENQ_AT = new Date(ENQ_MS).toISOString();
  const MERGED_AT = new Date(ENQ_MS + 4 * 60_000).toISOString();
  const LISTED_AT = new Date(Date.now() - 60_000).toISOString();
  const enqueue = `gh api graphql -f query='mutation{enqueuePullRequest(input:{pullRequestId:"${NODE}"}){clientMutationId}}'`;
  const exportJson = (nodeId: string) =>
    JSON.stringify({
      generatedAt: LISTED_AT,
      host: "example-laptop",
      owners: ["example-org"],
      user: "RuneLind",
      repos: {
        [SLUG]: [
          { pr: 372, sha: "3fafe46", subject: "Merge the thing (#372)", mergedAt: MERGED_AT, author: "RuneLind", mergedBy: "RuneLind", nodeId },
        ],
      },
      listedAt: { [SLUG]: LISTED_AT },
    });

  test("GET /api/pipeline, /api/plans and /api/merges: merged and confirmed on all three", async () => {
    const store = new SqliteStore(join(dir, "usage.db"), { host: "mini" });
    seedPlanStore(store);
    const events = claude([enqueue], "/repo/app", {}, Date.parse(ENQ_AT));
    for (const e of events) store.upsertPipelineEvent({ ...e, sessionId: EXEC, host: "mini", markersVersion: 31 });
    expect(events.find((e) => e.kind === "merge-cmd")?.prNumber).toBeNull();
    const remoteRoot = join(dir, "remote");
    mkdirSync(remoteRoot, { recursive: true });
    const exportPath = join(remoteRoot, CONFIRM_EXPORT_FILE);
    writeFileSync(exportPath, exportJson(NODE));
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
      const pipeline = (await get("/api/pipeline?since=2026-08-01T00:00:00.000Z")).merges.find((m: any) => m.sessionId === EXEC && m.prNumber === 372);
      const plan = (await get("/api/plans")).plans.find((p: any) => p.slug === SLATED_SLUG);
      const onPlan = plan.prs.find((pr: any) => pr.prNumber === 372);
      const merges = async () => (await get(`/api/merges?sessions=${EXEC}`)).merges.find((m: any) => m.prNumber === 372);
      expect([pipeline.state, pipeline.confirm?.sha]).toEqual(["merged", "3fafe46"]);
      expect([onPlan.state, onPlan.subject, plan.mergeUnconfirmed]).toEqual(["merged", "Merge the thing (#372)", 0]);
      expect((await merges())?.subject).toBe("Merge the thing (#372)");

      // Q3: the export is parsed once per file change, not per request. Same
      // size and mtime, another node id: a request that re-parsed would lose
      // the resolution.
      const st = statSync(exportPath);
      writeFileSync(exportPath, exportJson(NODE.replace("GGg", "XXx")));
      utimesSync(exportPath, st.atimeMs / 1000, st.mtimeMs / 1000);
      expect((await merges())?.subject).toBe("Merge the thing (#372)");
    } finally {
      srv.stop();
      store.close();
    }
  });
});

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
  // A remote tree: the start-cwd predicate answers yes for a subdirectory, and
  // only the configured checkouts are known.
  const known = new Set(Object.values(repoPaths));
  const remoteCtx = {
    isProjectRoot: ((p) => p === `${H}/source/private/muninn/src`) as IsProjectRoot,
    isKnownRepo: (p: string) => known.has(p),
    repoKeyOf: repoKeyResolver(repoPaths),
  };
  const cases: [string, string, string, Record<string, unknown>, string][] = [
    ["a <repo>-wt-x sibling worktree", `${H}/source/private/claude-skills-wt-r14hook`, "RuneLind/claude-skills", localCtx, "RuneLind/claude-skills"],
    ["a renamed clone repoPaths maps to the slug", `${H}/.claude/skills`, "RuneLind/claude-skills", localCtx, "RuneLind/claude-skills"],
    ["a second clone repoPaths folds onto the repo", `${H}/source/acme/meadow-e2e-tests-claude`, SLUG, localCtx, SLUG],
    ["a .claude/worktrees copy", `${H}/source/private/muninn/.claude/worktrees/agent-1`, "RuneLind/muninn", localCtx, "RuneLind/muninn"],
    ["a <repo>-worktrees/<name> worktree", `${H}/source/private/huginn-worktrees/feat`, "RuneLind/huginn", localCtx, "RuneLind/huginn"],
    ["a remote session started in a subdirectory", `${H}/source/private/muninn/src`, "RuneLind/muninn", remoteCtx, "RuneLind/muninn"],
    ["another repo from the checkout: dropped", `${H}/source/private/muninn`, "RuneLind/huginn", localCtx, `${H}/source/private/muninn`],
    ["another repo from a sibling worktree: dropped", `${H}/source/private/muninn-wt-x`, "RuneLind/huginn", localCtx, `${H}/source/private/muninn-wt-x`],
    ["another repo from a renamed clone: dropped", `${H}/.claude/skills`, "RuneLind/muninn", localCtx, `${H}/.claude/skills`],
    ["the parent repo from a checkout nested inside it: dropped", `${H}/source/private/huginn/huginn-jarvis`, "RuneLind/huginn", localCtx, `${H}/source/private/huginn/huginn-jarvis`],
    ["another repo from a remote subdirectory: dropped", `${H}/source/private/muninn/src`, "RuneLind/huginn", remoteCtx, `${H}/source/private/muninn/src`],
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

  test("opencode: a fork's copied compose keys the fork's later compose of the same PR", () => {
    const path = join(dir, "opencode.db");
    const db = new Database(path, { create: true });
    db.exec(`CREATE TABLE session (id text PRIMARY KEY, parent_id text, directory text, title text, time_created int);
             CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created int, time_updated int, data text);
             CREATE TABLE part (id text PRIMARY KEY, message_id text, session_id text, time_created int, time_updated int, data text);`);
    let n = 0;
    const bash = (sessionId: string, at: number, command: string) => {
      n++;
      const msg = `msg_${String(n).padStart(4, "0")}`;
      db.query("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(msg, sessionId, at, at + 1000, JSON.stringify({ role: "assistant", path: { cwd: "/repo/app", root: "/repo/app" }, time: { created: at } }));
      db.query("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)").run(`prt_${String(n).padStart(4, "0")}`, msg, sessionId, at, at + 1000, JSON.stringify({
        type: "tool",
        tool: "bash",
        callID: `toolu_${at}`,
        state: { status: "completed", input: { command }, output: "", metadata: { exit: 0 }, time: { start: at, end: at + 2000 } },
      }));
    };
    const roots: IsProjectRoot = (p) => p === "/repo/app" || p === "/repo/other";
    db.query("INSERT INTO session VALUES (?, NULL, ?, ?, ?)").run("ses_fork", "/repo/app", "t", T0 - 60_000);
    // The copy, two hours before the fork: past every hint window but the compose chain's.
    bash("ses_fork", T0 - 7_200_000, `cd /repo/other && ${compose(41)}`);
    bash("ses_fork", T0, compose(41));
    const events = readOpencodePipeline(path, { host: "macpro", isProjectRoot: roots }).events;
    db.close();
    expect(composed(events)).toEqual([[41, "/repo/other"]]);
  });
});
