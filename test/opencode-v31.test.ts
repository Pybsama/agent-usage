/**
 * Markers v31 (round-14 R14-2, ruling D2): opencode read like Claude Code.
 * Prose from a main session's assistant `text` parts, one scan state per
 * session for compose keys, a repo hint from any `gh pr <verb> <N> -R`, the
 * confirm export's node ids, and verify launches read from every session.
 * Every test here names APIs that load at 0699bce, so each runs red there
 * for the reason it states.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as exportModule from "../src/confirm-export";
import { parseGhPrList, validateExport } from "../src/confirm-export";
import { readOpencodePipeline } from "../src/opencode-pipeline";
import { buildPipelineLedger, type LedgerEvent, type LedgerInput } from "../src/pipeline-ledger";
import { newPipelineScanState, pipelineEventsFromEntry, type PipelineEvent } from "../src/pipeline-markers";
import type { IsProjectRoot } from "../src/project";
import { SqliteStore } from "../src/store";

const ROOTS: IsProjectRoot = (p) => p === "/repo/app" || p === "/repo/other";
const T0 = Date.UTC(2026, 9, 7, 16, 0, 0);
const VERIFY_LINE =
  "verify pass (acme/app #41 fix round 1, 2 items): 2 findings, 0 defects (0 injected) — red→green 1/1 — merging";
const COMPOSE_41 = "pbcopy <<'EOF'\nFix the thing (#41)\n\nBody.\nEOF";

let dir: string;
let ocPath: string;
let db: Database;
let n = 0;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-opencode-v31-"));
  ocPath = join(dir, "opencode.db");
  db = new Database(ocPath, { create: true });
  db.exec(`CREATE TABLE session (id text PRIMARY KEY, parent_id text, directory text, title text, time_created int);
           CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created int, time_updated int, data text);
           CREATE TABLE part (id text PRIMARY KEY, message_id text, session_id text,
                              time_created int, time_updated int, data text);`);
  session("ses_root", null, "/repo/app");
  n = 0;
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function session(id: string, parent: string | null, directory: string, created = 0) {
  db.query("INSERT INTO session VALUES (?, ?, ?, ?, ?)").run(id, parent, directory, `title ${id}`, created);
}

/** One message of `role` holding one part; `updated` is the message's `time_updated`. */
function part(sessionId: string, at: number, data: Record<string, unknown>, role = "assistant", updated = at + 1000): string {
  n++;
  const msg = `msg_${String(n).padStart(4, "0")}`;
  const id = `prt_${String(n).padStart(4, "0")}`;
  db.query("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
    msg,
    sessionId,
    at,
    updated,
    JSON.stringify({ role, path: { cwd: "/repo/app", root: "/repo/app" }, time: { created: at } }),
  );
  db.query("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)").run(id, msg, sessionId, at, updated, JSON.stringify(data));
  return id;
}

const text = (sessionId: string, at: number, body: string, extra: Record<string, unknown> = {}, role = "assistant") =>
  part(sessionId, at, { type: "text", text: body, time: { start: at, end: at + 500 }, ...extra }, role);

const bash = (sessionId: string, at: number, command: string, updated?: number) =>
  part(
    sessionId,
    at,
    {
      type: "tool",
      tool: "bash",
      callID: `toolu_${at}`,
      state: { status: "completed", input: { command }, output: "", metadata: { exit: 0 }, time: { start: at, end: at + 2000 } },
    },
    "assistant",
    updated,
  );

const read = (since?: number) =>
  readOpencodePipeline(ocPath, { host: "macpro", isProjectRoot: ROOTS, ...(since !== undefined ? { sinceTimeUpdated: since } : {}) });
const composed = (events: PipelineEvent[]) => events.filter((e) => e.kind === "squash-composed").map((e) => [e.prNumber, e.repo]);

describe("opencode prose (v31)", () => {
  test("a finished assistant text part mints its verify line, keyed on the part id", () => {
    const id = text("ses_root", T0, `Round done.\n${VERIFY_LINE}`);
    const v = read().events.filter((e) => e.kind === "gate-verify");
    expect(v.map((e) => [e.uuid, e.provider, e.sessionId, e.timestamp])).toEqual([
      [id, "opencode", "ses_root", new Date(T0 + 500).toISOString()],
    ]);
  });

  test("a prose review-floor line mints its gate", () => {
    text("ses_root", T0, "review floor: reviewed by code-reviewer agent (0 findings) + empirical: tests ran");
    expect(read().events.map((e) => e.kind)).toContain("gate-review-floor");
  });

  test("user text, a reasoning part, an unfinished part, a synthetic part and a child's text mint nothing", () => {
    text("ses_root", T0, VERIFY_LINE, {}, "user");
    part("ses_root", T0 + 10, { type: "reasoning", text: VERIFY_LINE, time: { start: T0 + 10, end: T0 + 20 } });
    part("ses_root", T0 + 30, { type: "text", text: VERIFY_LINE, time: { start: T0 + 30 } });
    text("ses_root", T0 + 40, VERIFY_LINE, { synthetic: true });
    session("ses_child", "ses_root", "/repo/app");
    text("ses_child", T0 + 50, VERIFY_LINE);
    expect(read().events).toEqual([]);
  });

  test("a fork's copy of a text part mints once, under the session that wrote it", () => {
    text("ses_root", T0, VERIFY_LINE);
    session("ses_fork", null, "/repo/app", T0 + 60_000);
    text("ses_fork", T0, VERIFY_LINE); // copied blob: same time.start, before the fork existed
    const v = read().events.filter((e) => e.kind === "gate-verify");
    expect(v.map((e) => e.sessionId)).toEqual(["ses_root"]);
  });

  // The shape opencode writes for a compaction summary, copied from a backup of
  // the live database (ses_14454c26, prt_ebbd05de): an assistant message with
  // `mode: "compaction"` and `summary: true`, one finished, non-synthetic text part.
  const compaction = (at: number, body: string, msgOver: Record<string, unknown>) => {
    n++;
    const msg = `msg_c${String(n).padStart(4, "0")}`;
    db.query("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
      msg,
      "ses_root",
      at,
      at + 1000,
      JSON.stringify({
        role: "assistant",
        parentID: "msg_prev",
        agent: "compaction",
        path: { cwd: "/repo/app", root: "/repo/app" },
        time: { created: at, completed: at + 900 },
        finish: "stop",
        ...msgOver,
      }),
    );
    db.query("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)").run(
      `prt_c${n}`,
      msg,
      "ses_root",
      at,
      at + 1000,
      JSON.stringify({ type: "text", text: body, time: { start: at, end: at + 500 } }),
    );
  };

  test("a compaction summary is not prose: `summary: true` or `mode: compaction` mints nothing", () => {
    compaction(T0, `## Goal\n- Ship the fix.\n\n${VERIFY_LINE}`, { mode: "compaction", summary: true });
    compaction(T0 + 10, VERIFY_LINE, { summary: true });
    compaction(T0 + 20, VERIFY_LINE, { mode: "compaction" });
    expect(read().events).toEqual([]);
  });
});

describe("compose keys (v31)", () => {
  test("opencode: a compose reads the session's earlier `gh pr view N -R` (one state per session)", () => {
    bash("ses_root", T0, "gh pr view 41 -R acme/widget --json state");
    bash("ses_root", T0 + 20_000, COMPOSE_41);
    expect(composed(read().events)).toEqual([[41, "acme/widget"]]);
  });

  test("opencode: ...and a hint the window does not reach, read from the session's head", () => {
    const old = T0 - 3 * 3_600_000;
    bash("ses_root", T0 - 600_000, "gh pr view 41 -R acme/widget --json state", old);
    bash("ses_root", T0, COMPOSE_41);
    expect(composed(read(T0 - 3_600_000).events)).toEqual([[41, "acme/widget"]]);
  });

  test("opencode: another session's hint keys nothing", () => {
    session("ses_other", null, "/repo/app");
    bash("ses_other", T0, "gh pr view 41 -R acme/widget --json state");
    bash("ses_root", T0 + 20_000, COMPOSE_41);
    expect(composed(read().events)).toEqual([[41, "/repo/app"]]);
  });

  /** Claude-side: entries through one shared state, as the scanner reads a file. */
  const claude = (commands: string[]) => {
    const state = newPipelineScanState();
    const ctx = { sourceFile: "t", isProjectRoot: ROOTS, fallbackProject: "?", host: "mini" };
    return commands.flatMap((command, i) =>
      pipelineEventsFromEntry(
        {
          type: "assistant",
          uuid: `u${i}`,
          sessionId: "s1",
          cwd: "/repo/app",
          timestamp: new Date(T0 + i * 10_000).toISOString(),
          message: { role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "Bash", input: { command } }] },
        },
        ctx,
        state,
      ),
    );
  };

  // Fix round 1 (H2): a verb other than `view` never moves a compose off the
  // checkout it was made in — see `test/v31-fix1-b3.test.ts` for the table.
  test("Claude: an earlier `gh pr edit N -R slug` of another repo leaves the checkout's key", () => {
    expect(composed(claude(["gh pr edit 41 -R acme/widget --body-file b.md", COMPOSE_41]))).toEqual([[41, "/repo/app"]]);
  });

  test("Claude: an earlier `gh pr edit N -R slug` naming the checkout's repo keys the compose", () => {
    expect(composed(claude(["gh pr edit 41 -R acme/app --body-file b.md", COMPOSE_41]))).toEqual([[41, "acme/app"]]);
  });

  test("Claude: a non-view verb after a cd, with no -R, is no hint", () => {
    expect(composed(claude(["cd /repo/other && gh pr edit 41 --body-file b.md", COMPOSE_41]))).toEqual([[41, "/repo/app"]]);
  });

  test("Claude: a view after a cd into a temp directory is no hint", () => {
    expect(composed(claude(["cd /var/folders/x/T/opencode && gh pr view 41", COMPOSE_41]))).toEqual([[41, "/repo/app"]]);
  });

  test("Claude: a view after a cd into a repo still is one (v19)", () => {
    expect(composed(claude(["cd /repo/other && gh pr view 41", COMPOSE_41]))).toEqual([[41, "/repo/other"]]);
  });
});

describe("the confirm export's node ids (v31)", () => {
  const ghPr = (number: number, id?: unknown) => ({
    number,
    title: `PR ${number}`,
    mergedAt: "2026-10-07T19:48:09Z",
    mergeCommit: { oid: `abcdef${number}` },
    author: { login: "RuneLind" },
    mergedBy: { login: "RuneLind" },
    headRefName: `b${number}`,
    ...(id === undefined ? {} : { id }),
  });

  test("gh's `id` is kept as nodeId; a malformed one is dropped, not the PR", () => {
    const prs = parseGhPrList(JSON.stringify([ghPr(372, "PR_kwDOQKIFT88AAAABHJ_GGg"), ghPr(373, 42), ghPr(374)]), "RuneLind")!;
    expect(prs.map((p) => [p.pr, p.nodeId])).toEqual([
      [374, undefined],
      [373, undefined],
      [372, "PR_kwDOQKIFT88AAAABHJ_GGg"],
    ]);
  });

  test("the reader keeps nodeId, reads an export without it, and indexes the ids", () => {
    const file = validateExport({
      generatedAt: "2026-10-13T00:00:00Z",
      host: "macpro",
      owners: ["example-org"],
      user: "RuneLind",
      repos: {
        "example-org/meadow-e2e-tests": [
          { pr: 372, sha: "abcdef1", subject: "t (#372)", mergedAt: "2026-10-07T19:48:09Z", nodeId: "PR_kwDOQKIFT88AAAABHJ_GGg" },
          { pr: 371, sha: "abcdef2", subject: "t (#371)", mergedAt: "2026-10-07T19:48:09Z" },
          { pr: 370, sha: "abcdef3", subject: "t (#370)", mergedAt: "2026-10-07T19:48:09Z", nodeId: "not an id" },
        ],
      },
      listedAt: {},
    })!;
    expect(file.repos["example-org/meadow-e2e-tests"]!.map((p) => [p.pr, p.nodeId])).toEqual([
      [372, "PR_kwDOQKIFT88AAAABHJ_GGg"],
      [371, undefined],
      [370, undefined],
    ]);
    const index = {
      bySlug: new Map([["example-org/meadow-e2e-tests", {
        host: "macpro", slug: "example-org/meadow-e2e-tests", generatedAt: file.generatedAt, listedAt: file.generatedAt,
        prs: new Map(file.repos["example-org/meadow-e2e-tests"]!.map((p) => [p.pr, p])),
      }]]),
      exports: [],
      errors: [],
    };
    const indexPrNodeIds = (exportModule as Record<string, unknown>).indexPrNodeIds as (i: unknown) => unknown;
    expect(typeof indexPrNodeIds).toBe("function");
    expect(indexPrNodeIds(index)).toEqual([
      { nodeId: "PR_kwDOQKIFT88AAAABHJ_GGg", repo: "example-org/meadow-e2e-tests", prNumber: 372 },
    ]);
  });
});

describe("the ledger (v31)", () => {
  const NODE = "PR_kwDOQKIFT88AAAABHJ_GGg";
  let seq = 0;
  const ev = (kind: string, sec: number, over: Partial<LedgerEvent> = {}): LedgerEvent => ({
    host: "macpro",
    sessionId: "s1",
    uuid: `u${++seq}`,
    toolUseId: `tu${seq}`,
    seq: 0,
    timestamp: new Date(T0 + sec * 1000).toISOString(),
    project: "/acme/meadow-console",
    kind,
    prNumber: null,
    repo: "/acme/meadow-console",
    quote: `${kind} ${seq}`,
    provider: "opencode",
    ...over,
  });
  const ledger = (over: Partial<LedgerInput>) =>
    buildPipelineLedger({ merges: [], gates: [], reviewTyped: [], reviews: [], confirms: [], campaignSessions: new Set(), ...over });
  const enqueue = (id = NODE) =>
    ev("merge-cmd", 60, {
      quote: `gh api graphql -f query='mutation{enqueuePullRequest(input:{pullRequestId:"${id}"}){mergeQueueEntry{state}}}'`,
      mergeQueued: 1,
    });
  const failedMerge = () => ev("merge-cmd", 50, { prNumber: 372, repo: "example-org/meadow-e2e-tests" });
  const nodeIds = [{ nodeId: NODE, repo: "example-org/meadow-e2e-tests", prNumber: 372 }];
  const rows = (l: ReturnType<typeof ledger>) => l.merges.map((m) => [m.repo, m.prNumber, m.state]);

  test("a numberless enqueue naming an exported node id folds into that PR's row", () => {
    const l = ledger({ merges: [failedMerge(), enqueue()], prNodeIds: nodeIds } as Partial<LedgerInput>);
    expect(rows(l)).toEqual([["example-org/meadow-e2e-tests", 372, "queued"]]);
  });

  test("an id no export lists, or two ids, leave the enqueue numberless", () => {
    const unknown = ledger({ merges: [enqueue("PR_kwDOunknownunknown")], prNodeIds: nodeIds } as Partial<LedgerInput>);
    expect(rows(unknown).map((r) => r[1])).toEqual([null]);
    const two = ev("merge-cmd", 60, { quote: `${NODE} PR_kwDOother0000000`, mergeQueued: 1 });
    const both = [...nodeIds, { nodeId: "PR_kwDOother0000000", repo: "example-org/meadow-api", prNumber: 1 }];
    expect(rows(ledger({ merges: [two], prNodeIds: both } as Partial<LedgerInput>)).map((r) => r[1])).toEqual([null]);
  });

  // N1: opencode ses_f189e4a6 enqueued meadow-e2e-tests #348 by node id and the
  // export lists it merged. The resolved row takes the export's confirmation;
  // a row it cannot confirm leaves the landed-unledgered row standing.
  describe("a resolved enqueue and the export's merge", () => {
    const SLUG = "example-org/meadow-e2e-tests";
    const exported = (mergedSec: number) => [
      {
        slug: SLUG,
        prNumber: 372,
        mergedAt: new Date(T0 + mergedSec * 1000).toISOString(),
        sha: "3fafe46",
        subject: "t (#372)",
        host: "macpro",
        listedAt: new Date(T0 + 3_600_000).toISOString(),
      },
    ];
    const view = (l: ReturnType<typeof ledger>) =>
      l.merges.map((m) => [m.prNumber, m.state, m.confirm?.sha ?? null, m.confirm?.source ?? null]);
    for (const numbered of [false, true]) {
      const merges = () => (numbered ? [failedMerge(), enqueue()] : [enqueue()]);
      test(`export lists it merged, ${numbered ? "with" : "without"} a numbered merge row: merged, confirmed`, () => {
        const l = ledger({ merges: merges(), prNodeIds: nodeIds, exportedMerges: exported(300) } as Partial<LedgerInput>);
        expect(view(l)).toEqual([[372, "merged", "3fafe46", "remote-gh"]]);
        expect(l.compliance.landedUnledgered).toBe(0);
      });
      test(`export does not list it, ${numbered ? "with" : "without"} a numbered merge row: queued`, () => {
        const l = ledger({ merges: merges(), prNodeIds: nodeIds, exportedMerges: [] } as Partial<LedgerInput>);
        expect(view(l)).toEqual([[372, "queued", null, null]]);
      });
    }
    test("an exported merge older than the enqueue confirms nothing, and its landed-unledgered row stays", () => {
      const l = ledger({ merges: [enqueue()], prNodeIds: nodeIds, exportedMerges: exported(-600) } as Partial<LedgerInput>);
      expect(view(l)).toEqual([
        [372, "queued", null, null],
        [372, "landed-unledgered", "3fafe46", "remote-gh"],
      ]);
    });
  });

  test("a verify launch in a session that merged nothing raises verify-unstated; the store passes node ids", () => {
    const store = new SqliteStore(join(dir, "s.db"), { host: "macpro" });
    try {
      const base = { host: "macpro", seq: 0, project: "/repo/app", repo: null, prNumber: null, markersVersion: 31, provider: "opencode" };
      store.upsertPipelineEvent({
        ...base,
        sessionId: "s-fix",
        uuid: "launch",
        toolUseId: "launch",
        timestamp: "2026-10-06T21:07:14.822Z",
        kind: "review-launch",
        quote: "Review target: acme/app@fix\n\nAdversarial verify of fix round 1 on acme/app@fix. Scope: ONLY the fix.",
      });
      store.upsertPipelineEvent({
        ...base,
        sessionId: "s-merge",
        uuid: "m",
        toolUseId: "m",
        timestamp: "2026-10-06T22:00:00.000Z",
        kind: "merge-cmd",
        prNumber: 5,
        repo: "acme/app",
        quote: "gh pr merge 5 -R acme/app",
      });
      store.upsertPipelineEvent({
        ...base,
        sessionId: "s-merge",
        uuid: "q",
        toolUseId: "q",
        timestamp: "2026-10-06T22:01:00.000Z",
        kind: "merge-cmd",
        quote: `gh api graphql -f query='mutation{enqueuePullRequest(input:{pullRequestId:"${NODE}"}){clientMutationId}}'`,
      });
      const l = buildPipelineLedger(
        store.pipelineLedgerInput("2026-10-06T20:00:00.000Z", { prNodeIds: nodeIds } as Record<string, unknown>),
      );
      expect(l.silences.filter((f) => f.kind === "verify-unstated").map((f) => f.sessionId)).toEqual(["s-fix"]);
      // ...and the store hands the export's node ids to the ledger.
      expect(l.merges.map((m) => m.prNumber).sort((a, b) => a! - b!)).toEqual([5, 372]);
    } finally {
      store.close();
    }
  });
});
