/**
 * Markers v31, fix round 1 batch 3: a fork's pre-fork repo hints (H1), a
 * non-`view` hint never moves a compose off its checkout (H2), and the parity
 * fixes (H3): `/var/tmp` is a temp dir, one node-id regex, a node id past the
 * quote cap, node ids on the drill-down, one export read per rollup refresh.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateExport } from "../src/confirm-export";
import { readOpencodePipeline } from "../src/opencode-pipeline";
import { buildPipelineLedger, resolveNodeIdMerges, type LedgerEvent } from "../src/pipeline-ledger";
import { newPipelineScanState, pipelineEventsFromEntry, type PipelineEvent } from "../src/pipeline-markers";
import type { IsProjectRoot } from "../src/project";
import { SqliteStore } from "../src/store";

const ROOTS: IsProjectRoot = (p) => p === "/repo/app" || p === "/repo/other";
const T0 = Date.UTC(2026, 9, 7, 16, 0, 0);
const NODE = "PR_kwDOQKIFT88AAAABHJ_GGg";
const compose = (n: number) => `pbcopy <<'EOF'\nFix the thing (#${n})\n\nBody.\nEOF`;
const composed = (events: PipelineEvent[]) => events.filter((e) => e.kind === "squash-composed").map((e) => [e.prNumber, e.repo]);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-v31-fix1-b3-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A Claude transcript's entries through one shared state, as the scanner reads a file. */
function claude(
  commands: (string | { command: string; extra?: Record<string, unknown>; sessionId?: string; at?: number })[],
  cwd = "/repo/app",
): PipelineEvent[] {
  const state = newPipelineScanState();
  const ctx = { sourceFile: "t", isProjectRoot: ROOTS, fallbackProject: "?", host: "mini" };
  return commands.flatMap((c, i) => {
    const { command, extra = {}, sessionId = "s1", at = T0 + i * 10_000 } = typeof c === "string" ? { command: c } : c;
    return pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: `u${i}`,
        sessionId,
        cwd,
        timestamp: new Date(at).toISOString(),
        message: { role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "Bash", input: { command } }] },
        ...extra,
      },
      ctx,
      state,
    );
  });
}

/** An opencode database in the shape `test/opencode-v31.test.ts` uses. */
function opencode() {
  const path = join(dir, "opencode.db");
  const db = new Database(path, { create: true });
  db.exec(`CREATE TABLE session (id text PRIMARY KEY, parent_id text, directory text, title text, time_created int);
           CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created int, time_updated int, data text);
           CREATE TABLE part (id text PRIMARY KEY, message_id text, session_id text,
                              time_created int, time_updated int, data text);`);
  let n = 0;
  const session = (id: string, directory: string, created = 0) =>
    db.query("INSERT INTO session VALUES (?, NULL, ?, ?, ?)").run(id, directory, `title ${id}`, created);
  const bash = (sessionId: string, at: number, command: string, updated = at + 1000) => {
    n++;
    const msg = `msg_${String(n).padStart(4, "0")}`;
    db.query("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
      msg,
      sessionId,
      at,
      updated,
      JSON.stringify({ role: "assistant", path: { cwd: "/repo/app", root: "/repo/app" }, time: { created: at } }),
    );
    db.query("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)").run(
      `prt_${String(n).padStart(4, "0")}`,
      msg,
      sessionId,
      at,
      updated,
      JSON.stringify({
        type: "tool",
        tool: "bash",
        callID: `toolu_${at}`,
        state: { status: "completed", input: { command }, output: "", metadata: { exit: 0 }, time: { start: at, end: at + 2000 } },
      }),
    );
  };
  const read = (since?: number) =>
    readOpencodePipeline(path, { host: "macpro", isProjectRoot: ROOTS, ...(since !== undefined ? { sinceTimeUpdated: since } : {}) });
  return { db, session, bash, read };
}

describe("H1: a fork reads the repo hints made before it forked", () => {
  test("opencode: a fork's copied `gh pr view N -R` keys the fork's compose", () => {
    const oc = opencode();
    oc.session("ses_root", "/repo/app");
    oc.bash("ses_root", T0, "gh pr view 41 -R acme/widget --json state");
    oc.session("ses_fork", "/repo/app", T0 + 60_000);
    oc.bash("ses_fork", T0, "gh pr view 41 -R acme/widget --json state"); // the copy: same time.start
    oc.bash("ses_fork", T0 + 90_000, compose(41));
    const events = oc.read().events;
    expect(events.filter((e) => e.kind === "squash-composed").map((e) => [e.sessionId, e.prNumber, e.repo])).toEqual([
      ["ses_fork", 41, "acme/widget"],
    ]);
    oc.db.close();
  });

  test("opencode: ...and from the fork's head, when the copy is before the read's window", () => {
    const oc = opencode();
    oc.session("ses_root", "/repo/app");
    const old = T0 - 3 * 3_600_000;
    oc.bash("ses_root", T0 - 600_000, "gh pr view 41 -R acme/widget --json state", old);
    oc.session("ses_fork", "/repo/app", T0 - 300_000);
    oc.bash("ses_fork", T0 - 600_000, "gh pr view 41 -R acme/widget --json state", old);
    oc.bash("ses_fork", T0, compose(41));
    expect(composed(oc.read(T0 - 3_600_000).events)).toEqual([[41, "acme/widget"]]);
    oc.db.close();
  });

  test("opencode: a fork's copied merge and compose still mint nothing under the fork", () => {
    const oc = opencode();
    oc.session("ses_root", "/repo/app");
    oc.bash("ses_root", T0, compose(41));
    oc.bash("ses_root", T0 + 10_000, "gh pr merge 41 -R acme/widget --squash");
    oc.session("ses_fork", "/repo/app", T0 + 60_000);
    oc.bash("ses_fork", T0, compose(41));
    oc.bash("ses_fork", T0 + 10_000, "gh pr merge 41 -R acme/widget --squash");
    const events = oc.read().events;
    expect(events.filter((e) => e.sessionId === "ses_fork")).toEqual([]);
    expect(events.filter((e) => e.kind === "merge-cmd").map((e) => e.sessionId)).toEqual(["ses_root"]);
    oc.db.close();
  });

  test("Claude: a fork's copied lines (`forkedFrom`, the fork's session id) key its compose", () => {
    const forkedFrom = { sessionId: "parent", messageUuid: "u0" };
    const events = claude([
      { command: "gh pr view 41 -R acme/widget --json state", extra: { forkedFrom }, sessionId: "fork" },
      { command: compose(41), sessionId: "fork" },
    ]);
    expect(composed(events)).toEqual([[41, "acme/widget"]]);
  });
});

describe("H2: only a `gh pr view` moves a compose off its checkout", () => {
  // cwd /repo/app is a checkout; acme/b is another repo with a PR of the same number.
  const cases: [string, string[], string][] = [
    ["merge -R another repo", ["gh pr merge 12 -R acme/b --squash"], "/repo/app"],
    ["checks -R another repo", ["gh pr checks 12 -R acme/b"], "/repo/app"],
    ["view -R another repo still keys it (v19)", ["gh pr view 12 -R acme/b"], "acme/b"],
  ];
  for (const [name, hints, want] of cases) {
    test(`Claude: ${name} → ${want}`, () => {
      expect(composed(claude([...hints, compose(12)]))).toEqual([[12, want]]);
    });
  }

  test("Claude: a cwd that is no checkout leaves a non-view hint standing", () => {
    expect(composed(claude(["gh pr merge 12 -R acme/b --squash", compose(12)], "/scratch/x"))).toEqual([[12, "acme/b"]]);
  });

  test("Claude: the compose's own -R still wins", () => {
    expect(composed(claude(["gh pr view 12 -R acme/c", `gh pr view 12 -R acme/b && ${compose(12)}`]))).toEqual([[12, "acme/b"]]);
  });

  test("opencode: a merge -R of another repo's same-numbered PR does not key the compose", () => {
    const oc = opencode();
    oc.session("ses_root", "/repo/app");
    oc.bash("ses_root", T0, "gh pr merge 12 -R acme/b --squash");
    oc.bash("ses_root", T0 + 20_000, compose(12));
    expect(composed(oc.read().events)).toEqual([[12, "/repo/app"]]);
    oc.db.close();
  });

  test("opencode: a view -R of another repo still keys it", () => {
    const oc = opencode();
    oc.session("ses_root", "/repo/app");
    oc.bash("ses_root", T0, "gh pr view 12 -R acme/b");
    oc.bash("ses_root", T0 + 20_000, compose(12));
    expect(composed(oc.read().events)).toEqual([[12, "acme/b"]]);
    oc.db.close();
  });
});

describe("H3: parity fixes", () => {
  test("(a) a view after a cd into /var/tmp or /private/var/tmp is no hint", () => {
    expect(composed(claude(["cd /var/tmp/pr2 && gh pr view 41", compose(41)]))).toEqual([[41, "/repo/app"]]);
    expect(composed(claude(["cd /private/var/tmp && gh pr view 41", compose(41)]))).toEqual([[41, "/repo/app"]]);
  });

  test("(b) every node id the export keeps is one the ledger resolves", () => {
    const ids = ["PR_kwDOabc", "PR_abcd", NODE];
    const file = validateExport({
      generatedAt: "2026-10-13T00:00:00Z",
      host: "macpro",
      owners: ["example-org"],
      repos: {
        "example-org/meadow-e2e-tests": ids.map((nodeId, i) => ({
          pr: 370 + i,
          sha: `abcdef${i}`,
          subject: `t (#${370 + i})`,
          mergedAt: "2026-10-07T19:48:09Z",
          nodeId,
        })),
      },
      listedAt: {},
    })!;
    const kept = file.repos["example-org/meadow-e2e-tests"]!.filter((p) => p.nodeId).map((p) => ({
      nodeId: p.nodeId!,
      repo: "example-org/meadow-e2e-tests",
      prNumber: p.pr,
    }));
    expect(kept.length).toBeGreaterThan(0);
    for (const k of kept) {
      const ev = {
        kind: "merge-cmd",
        prNumber: null,
        repo: "/repo/app",
        quote: `gh api graphql -f query='mutation{enqueuePullRequest(input:{pullRequestId:"${k.nodeId}"}){clientMutationId}}'`,
      } as LedgerEvent;
      expect([k.nodeId, resolveNodeIdMerges([ev], kept)[0]!.prNumber]).toEqual([k.nodeId, k.prNumber]);
    }
  });

  /** An enqueue whose node id sits more than 512 bytes past the verb. */
  const longEnqueue = () =>
    `gh api graphql -f query='mutation($id: ID!) { enqueuePullRequest(input: {pullRequestId: $id}) { mergeQueueEntry { ${"position state enqueuedAt ".repeat(30)}} } }' -f id=${NODE}`;
  const seedEnqueue = (store: SqliteStore, command: string) => {
    const events = claude([command]).map((e) => ({ ...e, sessionId: "s-q", host: "macpro", markersVersion: 31 }));
    const cmd = events.find((e) => e.kind === "merge-cmd")!;
    expect(cmd.prNumber).toBeNull();
    for (const e of events) store.upsertPipelineEvent(e);
    return cmd;
  };
  const nodeIds = [{ nodeId: NODE, repo: "example-org/meadow-e2e-tests", prNumber: 372 }];

  test("(c) a node id past the quote cap still resolves the enqueue", () => {
    const store = new SqliteStore(join(dir, "s.db"), { host: "macpro" });
    try {
      expect(seedEnqueue(store, longEnqueue()).quote.includes(NODE)).toBe(false); // past the quote window
      const l = buildPipelineLedger(store.pipelineLedgerInput("2026-10-07T00:00:00.000Z", { prNodeIds: nodeIds }));
      expect(l.merges.map((m) => [m.repo, m.prNumber])).toEqual([["example-org/meadow-e2e-tests", 372]]);
    } finally {
      store.close();
    }
  });

  test("(c) a stored flags row is read token by token: a node id holding `-api-` is no `api` flag", () => {
    const st = newPipelineScanState([{ toolUseId: "t", prNumber: 1, repo: "acme/app", flags: "enqueue PR_kwDOab-api-cdefgh" }]);
    expect(st.pendingMerges.get("t")).toMatchObject({ enqueue: true, api: false });
  });

});
