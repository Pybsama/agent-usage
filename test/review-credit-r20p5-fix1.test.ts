// Round-20 P5 fix round 1 batch 1: the rename follow (markers v41).
//
// F1. A failed or denied `git branch -m` renamed nothing, and is not followed:
//     only a rename whose result says it ran (`branch-rename-ok`). In the real
//     data 6 of 16 rows renamed nothing: 3 opencode permission denials (a part
//     in `error`) and 3 `fatal: no branch named …` (exit 128).
// F2. A rename is followed only for a target in the repo it ran in (`-C <dir>`,
//     else the shell's directory): EMPLOYER reuses Jira-prefixed names across
//     meadow-api and meadow-web.
// F3. When the launch's own session renamed the reviewed branch away, the old
//     name no longer credits: an unrelated later PR reusing it took the credit.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readOpencodePipeline } from "../src/opencode-pipeline";
import { buildPipelineLedger } from "../src/pipeline-ledger";
import { PIPELINE_MARKERS_VERSION, newPipelineScanState, pipelineEventsFromEntry, type PipelineEvent } from "../src/pipeline-markers";
import { SqliteStore } from "../src/store";

const API = "example-org/meadow-api";
const API_DIR = "/Users/rune/source/acme/meadow-api";
const WEB_DIR = "/Users/rune/source/acme/meadow-web";
const ctx = {
  sourceFile: "main",
  isProjectRoot: (p: string) => p === API_DIR || p === WEB_DIR,
  fallbackProject: API_DIR,
  host: "h",
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-r20p5-fix1-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Entry = Record<string, unknown>;
const at = (iso: string) => ({ timestamp: iso });
/** A Claude tool_use entry. */
const use = (id: string, ts: string, name: string, input: object, sessionId = "s1"): Entry => ({
  type: "assistant",
  uuid: `u_${id}`,
  sessionId,
  cwd: API_DIR,
  ...at(ts),
  message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
});
/** Its tool_result, as Claude writes one (an error carries `is_error` and an `Error: …` toolUseResult). */
const result = (id: string, ts: string, text: string, isError = false, sessionId = "s1"): Entry => ({
  type: "user",
  uuid: `r_${id}`,
  sessionId,
  cwd: API_DIR,
  ...at(ts),
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text, ...(isError ? { is_error: true } : {}) }] },
  toolUseResult: isError ? `Error: ${text}` : { stdout: text, stderr: "", interrupted: false },
});
const review = (id: string, ts: string, branch: string, sessionId = "s1") =>
  use(id, ts, "Agent", {
    subagent_type: "code-reviewer",
    prompt: `Review target: ${API}@${branch}\n\nReview the branch.`,
  }, sessionId);
const rename = (id: string, ts: string, command: string, sessionId = "s1") => use(id, ts, "Bash", { command }, sessionId);

/** One transcript through the real extractor, with one scan state. */
function extractAll(entries: Entry[]): PipelineEvent[] {
  const state = newPipelineScanState();
  return entries.flatMap((e) => pipelineEventsFromEntry(e, ctx, state));
}

/** A store holding these events, merges (with GitHub heads) and a verdict per review launch. */
function ledgerOf(
  events: PipelineEvent[],
  merges: { pr: number; head: string; at: string; session?: string }[],
): [number, unknown][] {
  const store = new SqliteStore(join(dir, `s${Math.random().toString(36).slice(2)}.db`), { host: "macpro" });
  try {
    const pipe = (over: Partial<PipelineEvent> & { uuid: string; kind: PipelineEvent["kind"] }) =>
      store.upsertPipelineEvent({
        host: "macpro",
        sessionId: "s1",
        toolUseId: "",
        seq: 0,
        timestamp: "2026-11-20T12:00:00.000Z",
        project: API_DIR,
        prNumber: null,
        repo: null,
        quote: "q",
        markersVersion: PIPELINE_MARKERS_VERSION,
        ...over,
      });
    for (const { pr, head, at: mergedAt, session } of merges) {
      const sessionId = session ?? "s1";
      pipe({ uuid: `m${pr}`, kind: "merge-cmd", sessionId, toolUseId: `tm${pr}`, prNumber: pr, repo: API, timestamp: mergedAt, quote: `gh pr merge ${pr} -R ${API}` });
      pipe({ uuid: `ok${pr}`, kind: "merge-ok", sessionId, toolUseId: `tm${pr}`, prNumber: pr, repo: API, timestamp: mergedAt });
      store.upsertPrHeadRef({ repo: API, prNumber: pr, headRef: head, mergedAt: mergedAt.replace(/\.\d+Z$/, "Z") });
    }
    for (const e of events) store.upsertPipelineEvent({ ...e, host: "macpro" });
    for (const l of events.filter((e) => e.kind === "review-launch")) {
      store.upsertLink({ toolUseId: l.toolUseId, agentId: `ag_${l.toolUseId}` });
      store.upsertReviewRun({
        agentId: `ag_${l.toolUseId}`,
        sessionId: l.sessionId,
        timestamp: l.timestamp,
        findingsCount: 1,
        empirical: true,
        verdictQuote: "Verdict: 1 findings",
        source: "handback",
        markersVersion: PIPELINE_MARKERS_VERSION,
      });
    }
    return buildPipelineLedger(store.pipelineLedgerInput("2026-11-01T00:00:00.000Z", { repoPaths: { "example-org/meadow-api": "/Users/rune/source/acme/meadow-api", "example-org/meadow-web": "/Users/rune/source/acme/meadow-web" } }))
      .merges.filter((m) => m.reviewed)
      .map((m) => [m.prNumber!, m.review.placedBy] as [number, unknown])
      .sort((a, b) => a[0] - b[0]);
  } finally {
    store.close();
  }
}

const T_LAUNCH = "2026-11-16T11:16:31.000Z";
const T_RENAME = "2026-11-16T11:32:55.000Z";
const T_RESULT = "2026-11-16T11:32:56.000Z";
const T_MERGE = "2026-11-17T09:00:00.000Z";

describe("F1: a rename is followed only when it ran", () => {
  const cmd = "git branch -m feat-a feat-b";
  const run = (resultEntry: Entry | null) =>
    ledgerOf(
      extractAll([review("tl", T_LAUNCH, "feat-a"), rename("tr", T_RENAME, cmd), ...(resultEntry ? [resultEntry] : [])]),
      [{ pr: 7, head: "feat-b", at: T_MERGE }],
    );

  test("Claude: an is_error result (the new name existed) renamed nothing, so #7 is not reviewed", () => {
    expect(run(result("tr", T_RESULT, "fatal: a branch named 'feat-b' already exists\nExit code 128", true))).toEqual([]);
    // ...and a denied call, whose text names no git failure.
    expect(run(result("tr", T_RESULT, "Permission to use Bash with command git branch -m feat-a feat-b has been denied.", true))).toEqual([]);
  });

  test("Claude: an `Error…` toolUseResult or an interrupt with no is_error flag renamed nothing", () => {
    const bare = (tur: unknown) => ({ ...result("tr", T_RESULT, ""), toolUseResult: tur });
    expect(run(bare("Error: Exit code 128"))).toEqual([]);
    expect(run(bare({ stdout: "", stderr: "", interrupted: true }))).toEqual([]);
  });

  test("Claude: the block's non-zero exit set by a later command (#3626's shape) still ran the rename; a fatal: line did not", () => {
    const out = "Exit code 1\nadbc3cd6d9 Admin-endepunktet for utstedt A1\nMode: EMPLOYER\n❌ Title is 73 characters, max is 72 (over by 1).";
    expect(run(result("tr", T_RESULT, out, true))).toEqual([[7, { head: 1 }]]);
    expect(run(result("tr", T_RESULT, "Exit code 128\nfatal: no branch named 'feat-a'", true))).toEqual([]);
  });

  test("Claude: a background start has not run yet, so it is not followed", () => {
    expect(run(result("tr", T_RESULT, "Command running in background with ID: b7x"))).toEqual([]);
  });

  test("Claude: an exit-0 result that printed `fatal:` (the failure swallowed by `; true`) renamed nothing", () => {
    expect(run(result("tr", T_RESULT, "fatal: no branch named 'feat-a'"))).toEqual([]);
  });

  test("Claude: a clean result is followed (#7 reviewed by its head); no result yet follows nothing", () => {
    expect(run(result("tr", T_RESULT, ""))).toEqual([[7, { head: 1 }]]);
    expect(run(null)).toEqual([]);
  });

  test("the store's cross-session reach loads no launch through a failed rename", () => {
    const store = new SqliteStore(join(dir, "reach.db"), { host: "macpro" });
    try {
      const reach = (ok: boolean) => {
        const events = extractAll([
          review(`tl${ok}`, T_LAUNCH, "feat-a"),
          rename(`tr${ok}`, T_RENAME, cmd),
          result(`tr${ok}`, T_RESULT, ok ? "" : "fatal: no branch named 'feat-a'", !ok),
        ]);
        for (const e of events) store.upsertPipelineEvent({ ...e, host: "macpro" });
        return events;
      };
      reach(false);
      store.upsertPipelineEvent({ host: "macpro", uuid: "m7", kind: "merge-cmd", sessionId: "s2", toolUseId: "tm7", seq: 0, timestamp: T_MERGE, project: API_DIR, prNumber: 7, repo: API, quote: "gh pr merge 7", markersVersion: PIPELINE_MARKERS_VERSION });
      store.upsertPrHeadRef({ repo: API, prNumber: 7, headRef: "feat-b", mergedAt: "2026-11-17T09:00:00Z" });
      const loaded = () => store.pipelineLedgerInput("2026-11-01T00:00:00.000Z").reviews.map((r) => r.toolUseId);
      expect(loaded()).toEqual([]);
      // Control: the same shape whose rename ran is loaded (the reach is by
      // name, so the first launch rides along; the ledger decides).
      reach(true);
      expect(loaded()).toContain("tltrue");
    } finally {
      store.close();
    }
  });

  test("Claude: a result in a later scan increment still pairs (the store seeds the pending rename)", () => {
    const store = new SqliteStore(join(dir, "seed.db"), { host: "macpro" });
    try {
      const head = extractAll([rename("tr", T_RENAME, cmd)]);
      for (const e of head) store.upsertPipelineEvent({ ...e, host: "macpro" });
      const pending = store.pendingBranchRenames("s1");
      expect(pending.map((p) => p.toolUseId)).toEqual(["tr"]);
      const tail = pipelineEventsFromEntry(
        result("tr", T_RESULT, ""),
        ctx,
        (newPipelineScanState as (...a: unknown[]) => ReturnType<typeof newPipelineScanState>)([], undefined, pending),
      );
      expect(tail.map((e) => [e.kind, e.toolUseId])).toEqual([["branch-rename-ok", "tr"]]);
    } finally {
      store.close();
    }
  });
});

// The real opencode shapes: prt_15706dd7… (a permission rule denied the call,
// `state.status: "error"`) and prt_157081fc… (completed, exit 128, `fatal: no
// branch named 'f4-nonexistent'`), and a clean one.
describe("F1 on opencode: a denied part and a non-zero exit rename nothing", () => {
  const OC_T0 = Date.parse(T_RENAME);
  function ocEvents(parts: { status: string; exit?: number; output?: string; error?: string }[]): PipelineEvent[] {
    const path = join(dir, "opencode.db");
    const db = new Database(path, { create: true });
    db.exec(`CREATE TABLE session (id text PRIMARY KEY, parent_id text, directory text, title text, time_created int);
             CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created int, time_updated int, data text);
             CREATE TABLE part (id text PRIMARY KEY, message_id text, session_id text, time_created int, time_updated int, data text);`);
    db.query("INSERT INTO session VALUES ('s1', NULL, ?, 't', 0)").run(API_DIR);
    parts.forEach((p, i) => {
      const t = OC_T0 + i * 1000;
      db.query("INSERT INTO message VALUES (?, 's1', ?, ?, ?)").run(
        `msg_${i}`,
        t,
        t + 500,
        JSON.stringify({ role: "assistant", path: { cwd: API_DIR, root: API_DIR }, time: { created: t } }),
      );
      const state =
        p.status === "error"
          ? { status: "error", input: { command: "git branch -M feat-a feat-b" }, error: p.error, time: { start: t, end: t + 10 } }
          : {
              status: "completed",
              input: { command: "git branch -M feat-a feat-b" },
              output: p.output ?? "",
              metadata: { output: p.output ?? "", exit: p.exit ?? 0, truncated: false },
              title: "git branch -M feat-a feat-b",
              time: { start: t, end: t + 30 },
            };
      db.query("INSERT INTO part VALUES (?, ?, 's1', ?, ?, ?)").run(
        `prt_${i}`,
        `msg_${i}`,
        t,
        t + 500,
        JSON.stringify({ type: "tool", tool: "bash", callID: `toolu_${i}`, state }),
      );
    });
    db.close();
    return readOpencodePipeline(path, { host: "macpro", isProjectRoot: ctx.isProjectRoot }).events;
  }
  const DENIED = "The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules [{\"permission\":\"bash\",\"pattern\":\"*git *branch *\",\"action\":\"deny\"}]";

  test("a part in error (permission denied) and a completed exit-128 part: stored, never followed", () => {
    const oc = ocEvents([
      { status: "error", error: DENIED },
      { status: "completed", exit: 128, output: "fatal: no branch named 'feat-a'\n" },
    ]);
    expect(oc.filter((e) => e.kind === "branch-rename")).toHaveLength(2);
    expect(oc.filter((e) => e.kind === "branch-rename-ok")).toEqual([]);
    expect(ledgerOf([...extractAll([review("tl", T_LAUNCH, "feat-a")]), ...oc], [{ pr: 7, head: "feat-b", at: T_MERGE }])).toEqual([]);
  });

  test("a completed exit-0 part is followed", () => {
    const oc = ocEvents([{ status: "completed", exit: 0 }]);
    expect(ledgerOf([...extractAll([review("tl", T_LAUNCH, "feat-a")]), ...oc], [{ pr: 7, head: "feat-b", at: T_MERGE }])).toEqual([[7, { head: 1 }]]);
  });

  test("a completed part whose exit 1 came from a later command (prt_1e421b17…, #3626) is followed", () => {
    const oc = ocEvents([{ status: "completed", exit: 1, output: "adbc3cd6d9 Admin-endepunktet\nMode: EMPLOYER\n❌ Title is 73 characters, max is 72 (over by 1).\n" }]);
    expect(oc.filter((e) => e.kind === "branch-rename-ok")).toHaveLength(1);
    expect(ledgerOf([...extractAll([review("tl", T_LAUNCH, "feat-a")]), ...oc], [{ pr: 7, head: "feat-b", at: T_MERGE }])).toEqual([[7, { head: 1 }]]);
  });
});

describe("F2: a rename is followed only in the target's repo", () => {
  const run = (command: string) =>
    ledgerOf(
      extractAll([review("tl", T_LAUNCH, "feat-a"), rename("tr", T_RENAME, command), result("tr", T_RESULT, "")]),
      [{ pr: 7, head: "MEADOW-1-feat", at: T_MERGE }],
    );

  test("the probe: `git -C …/meadow-web branch -m` does not credit meadow-api #7", () => {
    expect(run(`git -C ${WEB_DIR} branch -m feat-a MEADOW-1-feat`)).toEqual([]);
    expect(run(`cd ${WEB_DIR} && git branch -m feat-a MEADOW-1-feat`)).toEqual([]);
  });

  test("a rename in meadow-api itself (by -C, by cd, or the session's cwd) credits #7", () => {
    expect(run(`git -C ${API_DIR} branch -m feat-a MEADOW-1-feat`)).toEqual([[7, { head: 1 }]]);
    expect(run(`cd ${WEB_DIR} && git -C ../meadow-api branch -m feat-a MEADOW-1-feat`)).toEqual([[7, { head: 1 }]]);
    expect(run("git branch -m feat-a MEADOW-1-feat")).toEqual([[7, { head: 1 }]]);
  });

  test("a rename whose repo cannot be read is stored and not followed", () => {
    const [e] = extractAll([rename("tr", T_RENAME, 'git -C "$DIR" branch -m feat-a MEADOW-1-feat')]).filter((x) => x.kind === "branch-rename");
    expect(e?.repo).toBe("feat-a:MEADOW-1-feat");
    expect(run('git -C "$DIR" branch -m feat-a MEADOW-1-feat')).toEqual([]);
  });
});

describe("F3: a branch renamed away no longer credits its old name", () => {
  const LATER = "2026-11-20T10:00:00.000Z";

  test("P1: feat-a → feat-b; PR1 (head feat-b) is reviewed, not an unrelated PR2 (head feat-a) merged 4 days later elsewhere", () => {
    expect(
      ledgerOf(
        extractAll([review("tl", T_LAUNCH, "feat-a"), rename("tr", T_RENAME, "git branch -m feat-a feat-b"), result("tr", T_RESULT, "")]),
        [
          { pr: 1, head: "feat-b", at: T_MERGE },
          { pr: 2, head: "feat-a", at: LATER, session: "s2" },
        ],
      ),
    ).toEqual([[1, { head: 1 }]]);
  });

  test("P4: feat-a → feat-a-old, then other → feat-a; the old name's new owner is not credited", () => {
    expect(
      ledgerOf(
        extractAll([
          review("tl", T_LAUNCH, "feat-a"),
          rename("tr", T_RENAME, "git branch -m feat-a feat-a-old"),
          result("tr", T_RESULT, ""),
          rename("tr2", "2026-11-16T11:40:00.000Z", "git branch -m other feat-a"),
          result("tr2", "2026-11-16T11:40:01.000Z", ""),
        ]),
        [
          { pr: 1, head: "feat-a-old", at: T_MERGE },
          { pr: 2, head: "feat-a", at: LATER, session: "s2" },
        ],
      ),
    ).toEqual([[1, { head: 1 }]]);
  });

  test("a chain a → b → c credits only its end", () => {
    const chain = (head: string) =>
      ledgerOf(
        extractAll([
          review("tl", T_LAUNCH, "a"),
          rename("tr", T_RENAME, "git branch -m a b"),
          result("tr", T_RESULT, ""),
          rename("tr2", "2026-11-16T11:40:00.000Z", "git branch -m b c"),
          result("tr2", "2026-11-16T11:40:01.000Z", ""),
        ]),
        [{ pr: 1, head, at: T_MERGE }],
      );
    expect(chain("c")).toEqual([[1, { head: 1 }]]);
    expect(chain("b")).toEqual([]);
  });

  test("with no rename, the exact head match is unchanged", () => {
    expect(ledgerOf(extractAll([review("tl", T_LAUNCH, "feat-a")]), [{ pr: 2, head: "feat-a", at: LATER, session: "s2" }])).toEqual([[2, { head: 1 }]]);
  });
});
