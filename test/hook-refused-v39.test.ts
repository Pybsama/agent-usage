/**
 * Markers v39 (round-20 P3): a tool call a gate hook refused mints
 * `hook-refused` from its result, and the ledger reads a refused launch as no
 * review and no verify launch, and a refused command's `# gate:` line as no
 * gate. The Claude half reads transcript entries; the opencode half reads a
 * synthetic v2 database, a part first read running and re-read in `error`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import cases from "./fixtures/hook-refusal-cases.json";
import { readOpencodePipeline } from "../src/opencode-pipeline";
import { buildPipelineLedger } from "../src/pipeline-ledger";
import {
  MERGE_GATE_REFUSAL_RE,
  hookRefusal,
  newPipelineScanState,
  pipelineEventsFromEntry,
  type PipelineEvent,
} from "../src/pipeline-markers";
import type { IsProjectRoot } from "../src/project";
import { SqliteStore } from "../src/store";

describe("the shared refusal table (test/fixtures/hook-refusal-cases.json)", () => {
  for (const c of cases as { text: string; opencode: boolean; want: "merge" | "verify" | null; note: string }[]) {
    test(`${c.opencode ? "opencode" : "claude"}: ${c.note}`, () => {
      expect(hookRefusal(c.text, c.opencode)).toBe(c.want);
    });
  }

  // The merge gate's own denial reader, verbatim — read off the hook when the
  // skills checkout is here (SKILLS_DIR, else ~/.claude/skills), skipped
  // otherwise, as `check-markers-source.ts` skips.
  const hook = join(process.env.SKILLS_DIR ?? join(process.env.HOME ?? "", ".claude", "skills"), "hooks", "merge-gate-deny.sh");
  test.skipIf(!existsSync(hook))("MERGE_GATE_REFUSAL_RE is merge-gate-deny.sh's DENIAL_RE", () => {
    const m = /\nDENIAL_RE = re\.compile\(r'([^']*)'\s*\n\s*r'([^']*)'\)/.exec(readFileSync(hook, "utf8"));
    expect(m).not.toBeNull();
    expect(MERGE_GATE_REFUSAL_RE.source).toBe(m![1]! + m![2]!);
    expect(MERGE_GATE_REFUSAL_RE.flags).toBe("");
  });
});

const SID = "v39-session";
const T0 = Date.parse("2026-11-30T10:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const ctx = { sourceFile: "probe", isProjectRoot: () => false, fallbackProject: "/repo/app", host: "macpro" };
const call = (sec: number, block: object) => ({
  type: "assistant",
  uuid: `v39-${sec}`,
  timestamp: at(sec),
  sessionId: SID,
  message: { role: "assistant", content: [block] },
});
const result = (sec: number, id: string, content: string, isError: boolean) => ({
  type: "user",
  uuid: `v39-${sec}-result`,
  timestamp: at(sec),
  sessionId: SID,
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] },
});
const VERIFY_BRIEF =
  "Review target: https://github.com/RuneLind/app/pull/5\n\nAdversarial verify of P3 fix round 1 on RuneLind/app#5. Read the fix diff only.";
const VERIFY_REFUSAL =
  "PreToolUse:Agent hook error: [bash ~/.claude/skills/hooks/verify-gate-deny.sh]: Launch DENIED — the verify pass for P3 fix round 1 handed back with no verify line.";
const MERGE = "# gate: Review floor: code-reviewer, empirical pass ran the suite\ngh pr merge 5 --repo RuneLind/app --squash";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-v39-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function ledgerOf(events: PipelineEvent[], since = at(-3600)) {
  const store = new SqliteStore(join(dir, `l${Math.random()}.db`), { host: "macpro" });
  try {
    for (const e of events) store.upsertPipelineEvent(e);
    const input = store.pipelineLedgerInput(since);
    return { input, ledger: buildPipelineLedger(input), refusals: store.hookRefusals({ sessionIds: [SID] }) };
  } finally {
    store.close();
  }
}

describe("Claude: a refused Agent launch", () => {
  const entries = (refused: boolean) => [
    call(0, { type: "tool_use", id: "tu_verify", name: "Agent", input: { subagent_type: "code-reviewer", prompt: VERIFY_BRIEF } }),
    result(2, "tu_verify", refused ? VERIFY_REFUSAL : "Async agent launched successfully.", refused),
    call(60, { type: "tool_use", id: "tu_merge", name: "Bash", input: { command: MERGE } }),
    result(70, "tu_merge", "✓ Squashed and merged pull request RuneLind/app#5", false),
  ];
  const run = (refused: boolean) => {
    const state = newPipelineScanState();
    return entries(refused).flatMap((e) => pipelineEventsFromEntry(e, ctx, state));
  };

  test("mints review-launch from the call and hook-refused from the result, on one tool_use_id", () => {
    const evs = run(true);
    expect(evs.filter((e) => e.kind === "review-launch").map((e) => e.toolUseId)).toEqual(["tu_verify"]);
    expect(evs.filter((e) => e.kind === "hook-refused").map((e) => e.toolUseId)).toEqual(["tu_verify"]);
    expect(run(false).some((e) => e.kind === "hook-refused")).toBe(false);
  });

  test("counts as no review launch and no verify launch; the same launch unrefused counts as both", () => {
    const refused = ledgerOf(run(true));
    expect(refused.refusals.map((r) => r.toolUseId)).toEqual(["tu_verify"]);
    expect(refused.input.reviews.some((r) => r.toolUseId === "tu_verify")).toBe(false);
    expect((refused.input.verifyLaunches ?? []).some((r) => r.toolUseId === "tu_verify")).toBe(false);
    const row = refused.ledger.merges.find((m) => m.prNumber === 5)!;
    expect(row.review.launchedNoVerdict).toBe(0);
    expect(refused.ledger.silences.filter((f) => f.kind === "verify-unstated")).toEqual([]);

    const ran = ledgerOf(run(false));
    expect(ran.input.reviews.some((r) => r.toolUseId === "tu_verify")).toBe(true);
    expect((ran.input.verifyLaunches ?? []).some((r) => r.toolUseId === "tu_verify")).toBe(true);
    expect(ran.ledger.merges.find((m) => m.prNumber === 5)!.review.launchedNoVerdict).toBe(1);
    expect(ran.ledger.silences.filter((f) => f.kind === "verify-unstated").length).toBe(1);
  });

  test("a result that quotes the refusal, or is not an error, mints nothing", () => {
    const state = newPipelineScanState();
    const quoted = [
      call(0, { type: "tool_use", id: "tu_a", name: "Agent", input: { subagent_type: "code-reviewer", prompt: VERIFY_BRIEF } }),
      result(2, "tu_a", `The brief said: ${VERIFY_REFUSAL}`, true),
      call(3, { type: "tool_use", id: "tu_b", name: "Agent", input: { subagent_type: "code-reviewer", prompt: VERIFY_BRIEF } }),
      result(4, "tu_b", VERIFY_REFUSAL, false),
    ].flatMap((e) => pipelineEventsFromEntry(e, ctx, state));
    expect(quoted.some((e) => e.kind === "hook-refused")).toBe(false);
  });

  test("a merge-gate refusal's result keys the refused command: its `# gate:` line is no gate", () => {
    const state = newPipelineScanState();
    const evs = [
      call(0, { type: "tool_use", id: "tu_denied", name: "Bash", input: { command: MERGE } }),
      result(1, "tu_denied", "PreToolUse:Bash hook error: [bash ~/.claude/skills/hooks/merge-gate-deny.sh]: Merge DENIED — x", true),
    ].flatMap((e) => pipelineEventsFromEntry(e, ctx, state));
    expect(evs.filter((e) => e.kind === "hook-refused").map((e) => e.toolUseId)).toEqual(["tu_denied"]);
    const { input } = ledgerOf(evs);
    expect(input.gates.some((g) => g.toolUseId === "tu_denied")).toBe(false);
    // The merge-cmd row stays, as unconfirmed evidence (E11).
    expect(input.merges.some((m) => m.toolUseId === "tu_denied")).toBe(true);
  });
});

// ------------------------------------------------------------- opencode v2
const V2_DDL = `
  CREATE TABLE session_v2 (id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL,
    directory text NOT NULL, path text, title text, version text NOT NULL, cost real DEFAULT 0 NOT NULL,
    tokens_input integer DEFAULT 0 NOT NULL, tokens_output integer DEFAULT 0 NOT NULL,
    tokens_reasoning integer DEFAULT 0 NOT NULL, tokens_cache_read integer DEFAULT 0 NOT NULL,
    tokens_cache_write integer DEFAULT 0 NOT NULL, model text, time_created integer NOT NULL,
    time_updated integer NOT NULL);
  CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL,
    seq integer NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
  CREATE TABLE session_part (message_id text NOT NULL, session_id text NOT NULL, ordinal integer NOT NULL,
    type text NOT NULL, call_id text, time_created integer NOT NULL, time_updated integer NOT NULL,
    data text NOT NULL, PRIMARY KEY (message_id, ordinal));`;
const REPO = "/repo/app";
const ROOTS: IsProjectRoot = (p) => p === REPO;
const OC_T0 = Date.UTC(2026, 10, 30, 10, 0, 0);

describe("opencode: refused calls, read on the part's later state", () => {
  let path: string;
  let db: Database;
  let mseq = 0;
  beforeEach(() => {
    path = join(dir, "opencode.db");
    db = new Database(path, { create: true });
    db.exec(V2_DDL);
    db.query(
      "INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated) VALUES ('ses_root', 'p', NULL, 's', ?, 't', '2', ?, ?)",
    ).run(REPO, OC_T0 - 60_000, OC_T0 - 60_000);
  });
  afterEach(() => db.close());

  /** One assistant message holding one tool part; `updated` moves its time_updated. */
  const part = (msg: string, at: number, data: object, updated = at + 500) => {
    db.query("INSERT OR REPLACE INTO session_message VALUES (?, 'ses_root', 'assistant', ?, ?, ?, ?)").run(
      msg,
      ++mseq,
      at,
      updated,
      JSON.stringify({ time: { created: at, completed: at + 400 }, agent: "build", model: { id: "claude-opus-4.8", providerID: "github-copilot" }, content: [], cost: 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }),
    );
    db.query("INSERT OR REPLACE INTO session_part VALUES (?, 'ses_root', 0, 'tool', NULL, ?, ?, ?)").run(msg, at, updated, JSON.stringify(data));
  };
  const v2Tool = (name: string, at: number, input: object, state: { status: string; content?: string; error?: object; metadata?: object }) => ({
    type: "tool",
    id: `toolu_${name}_${at}`,
    name,
    state: {
      status: state.status,
      input,
      ...(state.content !== undefined ? { content: [{ type: "text", text: state.content }] } : {}),
      ...(state.error ? { error: state.error } : {}),
      ...(state.metadata ? { metadata: state.metadata } : {}),
    },
    time: { created: at, ran: at + 10, ...(state.status === "running" ? {} : { completed: at + 2000 }) },
  });
  const read = (since?: number) =>
    readOpencodePipeline(path, { host: "macpro", isProjectRoot: ROOTS, ...(since !== undefined ? { sinceTimeUpdated: since } : {}) });

  test("a subagent part read while running, later in error with the verify plugin's refusal: no review launch, no verify launch", () => {
    const store = new SqliteStore(join(dir, "oc-ledger.db"), { host: "macpro" });
    try {
      const subagent = (status: string, error?: object) =>
        v2Tool("subagent", OC_T0, { agent: "code-reviewer", prompt: VERIFY_BRIEF, description: "Verify" }, { status, ...(error ? { error } : {}) });
      part("msg_launch", OC_T0, subagent("running"));
      part("msg_merge", OC_T0 + 60_000, v2Tool("shell", OC_T0 + 60_000, { command: MERGE }, { status: "completed", content: "✓ Squashed and merged pull request RuneLind/app#5" }));
      const first = read();
      expect(first.events.some((e) => e.kind === "review-launch")).toBe(true);
      expect(first.events.some((e) => e.kind === "hook-refused")).toBe(false);
      for (const e of first.events) store.upsertPipelineEvent(e);
      const launchId = first.events.find((e) => e.kind === "review-launch")!.toolUseId;
      // Before the re-read, the running launch counts as a review and a verify launch.
      const before = store.pipelineLedgerInput(new Date(OC_T0 - 3_600_000).toISOString());
      expect(before.reviews.some((r) => r.toolUseId === launchId)).toBe(true);
      expect((before.verifyLaunches ?? []).some((r) => r.toolUseId === launchId)).toBe(true);

      // The plugin's refusal lands; opencode bumps the message's time_updated.
      part("msg_launch", OC_T0, subagent("error", { type: "unknown", message: "Launch DENIED — the verify pass for P3 fix round 1 handed back with no verify line." }), OC_T0 + 120_000);
      const second = read(OC_T0 + 100_000);
      expect(second.events.filter((e) => e.kind === "hook-refused").map((e) => e.toolUseId)).toEqual([launchId]);
      for (const e of second.events) store.upsertPipelineEvent(e);

      const input = store.pipelineLedgerInput(new Date(OC_T0 - 3_600_000).toISOString());
      expect(input.reviews.some((r) => r.toolUseId === launchId)).toBe(false);
      expect((input.verifyLaunches ?? []).some((r) => r.toolUseId === launchId)).toBe(false);
      const ledger = buildPipelineLedger(input);
      expect(ledger.merges.find((m) => m.prNumber === 5)!.review.launchedNoVerdict).toBe(0);
      expect(ledger.silences.filter((f) => f.kind === "verify-unstated")).toEqual([]);
      expect(store.hookRefusals({ toolUseId: launchId }).map((r) => [r.sessionId, r.provider])).toEqual([["ses_root", "opencode"]]);
    } finally {
      store.close();
    }
  });

  test("a subagent part in error for another reason is a real launch and keeps counting", () => {
    part(
      "msg_launch",
      OC_T0,
      v2Tool("subagent", OC_T0, { agent: "code-reviewer", prompt: VERIFY_BRIEF, description: "Verify" }, {
        status: "error",
        error: { type: "permission.rejected", message: "Subagent failed (task_id: ses_x): The user rejected permission to use this specific tool call." },
      }),
    );
    const evs = read().events;
    expect(evs.some((e) => e.kind === "review-launch")).toBe(true);
    expect(evs.some((e) => e.kind === "hook-refused")).toBe(false);
  });

  // Fix round 1 F1: a COMPLETED shell part whose command exited non-zero and
  // printed a refusal (a hand-run of merge-gate-deny.sh) was refused by no
  // plugin: only a part in `error` is one, so its `# gate:` line stays.
  test("a completed shell part with a non-zero exit whose output opens with a refusal mints nothing; its gate stays", () => {
    const store = new SqliteStore(join(dir, "oc-completed.db"), { host: "macpro" });
    try {
      part(
        "msg_ran",
        OC_T0,
        v2Tool("shell", OC_T0, { command: MERGE }, {
          status: "completed",
          content: "Merge DENIED — simulated by hand-running merge-gate-deny.sh",
          metadata: { exit: 2 },
        }),
      );
      const evs = read().events;
      expect(evs.some((e) => e.kind === "merge-cmd" && e.prNumber === 5)).toBe(true);
      expect(evs.some((e) => e.kind === "hook-refused")).toBe(false);
      for (const e of evs) store.upsertPipelineEvent(e);
      expect(store.hookRefusals({ sessionIds: ["ses_root"] })).toEqual([]);
      const input = store.pipelineLedgerInput(new Date(OC_T0 - 3_600_000).toISOString());
      const id = evs.find((e) => e.kind === "merge-cmd" && e.prNumber === 5)!.toolUseId;
      expect(input.gates.some((g) => g.toolUseId === id)).toBe(true);
    } finally {
      store.close();
    }
  });

  test("a shell part in error whose output, not its error, opens with a refusal mints nothing", () => {
    part(
      "msg_err",
      OC_T0,
      v2Tool("shell", OC_T0, { command: MERGE }, {
        status: "error",
        content: "Merge DENIED — printed by the command itself",
        error: { type: "unknown", message: "Command exited with code 2" },
      }),
    );
    expect(read().events.some((e) => e.kind === "hook-refused")).toBe(false);
  });

  test("a shell part refused by the merge-gate plugin carries no gate; another errored shell part keeps its gate", () => {
    const store = new SqliteStore(join(dir, "oc-gates.db"), { host: "macpro" });
    try {
      part(
        "msg_denied",
        OC_T0,
        v2Tool("shell", OC_T0, { command: MERGE }, {
          status: "error",
          error: { type: "unknown", message: "Merge DENIED — `gh pr merge --help` is gated like a merge. For the usage, run `gh help pr merge`." },
        }),
      );
      part(
        "msg_other",
        OC_T0 + 30_000,
        v2Tool("shell", OC_T0 + 30_000, { command: MERGE.replace("pr merge 5", "pr merge 6") }, {
          status: "error",
          error: { type: "permission.rejected", message: "Permission denied: external_directory" },
        }),
      );
      const evs = read().events;
      const gateOf = (pr: number) => evs.find((e) => e.kind === "merge-cmd" && e.prNumber === pr)!.toolUseId;
      expect(evs.filter((e) => e.kind === "hook-refused").map((e) => e.toolUseId)).toEqual([gateOf(5)]);
      for (const e of evs) store.upsertPipelineEvent(e);
      const input = store.pipelineLedgerInput(new Date(OC_T0 - 3_600_000).toISOString());
      expect(input.gates.some((g) => g.toolUseId === gateOf(5))).toBe(false);
      expect(input.gates.some((g) => g.toolUseId === gateOf(6))).toBe(true);
    } finally {
      store.close();
    }
  });

  // DECLARED GAP (P3 fix round 1 batch 2, finding 2). opencode 2.4.2 stores a
  // call nested in an `execute` as `{tool, status, input}` only: no error text
  // of its own (the code-mode toolCalls schema in the binary). The execute's
  // output is whatever the script returned or threw, so a denial in it cannot
  // be tied to one nested call. A nested merge the plugin refused therefore
  // keeps its gate. This pins today's behavior; it has no red. When opencode
  // stores a per-call error, read it here and flip both expectations.
  test("declared gap: a merge nested in an execute that the plugin refused keeps its gate (no per-call error is stored)", () => {
    const store = new SqliteStore(join(dir, "oc-nested.db"), { host: "macpro" });
    try {
      const denial = "Merge DENIED — `gh pr merge --help` is gated like a merge. For the usage, run `gh help pr merge`.";
      part(
        "msg_exec",
        OC_T0,
        v2Tool("execute", OC_T0, { code: "return await tools.shell({ command })" }, {
          status: "error",
          content: denial,
          metadata: { toolCalls: [{ tool: "shell", status: "error", input: { command: MERGE } }], error: true },
        }),
      );
      const evs = read().events;
      const gate = evs.find((e) => e.kind === "merge-cmd" && e.prNumber === 5);
      expect(gate).toBeDefined();
      expect(evs.some((e) => e.kind === "hook-refused")).toBe(false);
      for (const e of evs) store.upsertPipelineEvent(e);
      const input = store.pipelineLedgerInput(new Date(OC_T0 - 3_600_000).toISOString());
      expect(input.gates.some((g) => g.toolUseId === gate!.toolUseId)).toBe(true);
    } finally {
      store.close();
    }
  });
});
