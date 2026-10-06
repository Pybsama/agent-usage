// Markers v27, fix round 1 (PR #255): background enqueues, rebuild equals
// incremental across seeds and lazy reads, Read-tool output, the ledger's
// queued privileges, `/api/merges` parity and the export join.

import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeScanner } from "../src/scan";
import { SqliteStore } from "../src/store";
import { newPipelineScanState, pipelineEventsFromEntry, type PipelineEvent } from "../src/pipeline-markers";
import { buildPipelineLedger, type LedgerConfirm, type LedgerEvent, type LedgerInput } from "../src/pipeline-ledger";

const ctx = { sourceFile: "probe", isProjectRoot: (p: string) => p === "/src/mine", fallbackProject: "/src/mine", host: "h" };
const SID = "a1b2c3d4-0000-4000-8000-0000000f1x01";
const T0 = Date.parse("2026-10-03T15:00:00.000Z");
const at = (k: number) => new Date(T0 + k * 1000).toISOString();

const toolUse = (id: string, name: string, input: unknown, k: number) => ({
  type: "assistant",
  uuid: `a-${id}-${k}`,
  timestamp: at(k),
  sessionId: SID,
  cwd: "/src/mine",
  message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
});
const bash = (id: string, command: string, k: number) => toolUse(id, "Bash", { command }, k);
const result = (id: string, content: string, k: number) => ({
  type: "user",
  uuid: `r-${id}-${k}`,
  timestamp: at(k),
  sessionId: SID,
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] },
});
const notification = (task: string, toolUseId: string, status: string, code: number, k: number) => ({
  type: "attachment",
  uuid: `n-${task}-${k}`,
  timestamp: at(k),
  sessionId: SID,
  attachment: {
    type: "queued_command",
    commandMode: "task-notification",
    prompt:
      `<task-notification>\n<task-id>${task}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n` +
      `<status>${status}</status>\n<summary>Background command "x" ${status} (exit code ${code})</summary>\n</task-notification>`,
  },
});
const bgStarted = (task: string) =>
  `Command running in background with ID: ${task}. Output is being written to: /tmp/x/tasks/${task}.output. You will be notified when it completes.`;

const run = (entries: unknown[]): PipelineEvent[] => {
  const state = newPipelineScanState();
  return entries.flatMap((e) => pipelineEventsFromEntry(e, ctx, state));
};
const kinds = (evs: PipelineEvent[]) => evs.filter((e) => e.kind.startsWith("merge")).map((e) => `${e.kind}:${e.toolUseId}`);

/** One SQLite scan of `entries`, cut into increments at `cuts`: the view's states and every row. */
const scanArm = (entries: unknown[], cuts: number[]) => {
  const lines = entries.map((e) => JSON.stringify(e));
  const dir = mkdtempSync(join(tmpdir(), "cu-v27x-"));
  const store = new SqliteStore(join(dir, "s.db"), { host: "h" });
  try {
    const proj = join(dir, "tree", "-src-mine");
    mkdirSync(proj, { recursive: true });
    const file = join(proj, `${SID}.jsonl`);
    const scanner = makeScanner(store, (p) => p === "/src/mine");
    let from = 0;
    let bump = 0;
    for (const cut of [...cuts, lines.length]) {
      const chunk = lines.slice(from, cut).map((l) => l + "\n").join("");
      if (from === 0) writeFileSync(file, chunk);
      else appendFileSync(file, chunk);
      const t = new Date(Date.now() + ++bump * 5_000);
      utimesSync(file, t, t);
      scanner.scan([{ dir: join(dir, "tree"), host: "h" }]);
      from = cut;
    }
    return {
      states: store.db
        .query("SELECT tool_use_id AS id, merge_ok AS ok, merge_queued AS queued FROM pipeline_merge_event ORDER BY id")
        .all(),
      rows: store.db.query("SELECT uuid, kind, tool_use_id AS id, seq FROM pipeline_event ORDER BY uuid, kind, id, seq").all(),
    };
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
};
/** The whole read, then every single cut, must give the same rows. */
const expectCutsAgree = (entries: unknown[]) => {
  const whole = scanArm(entries, []);
  for (let k = 1; k < entries.length; k++) expect({ cut: k, ...scanArm(entries, [k]) }).toEqual({ cut: k, ...whole });
  return whole;
};

const LONG = "x ".repeat(300);

describe("item 1: a background enqueue ends queued, not merged", () => {
  test("`--auto` in the background, never read, then a completed notification", () => {
    const evs = run([
      bash("tu_a", "gh pr merge 5 -R o/r --auto --squash", 1),
      result("tu_a", bgStarted("bga"), 2),
      notification("bga", "tu_a", "completed", 0, 3),
    ]);
    expect(kinds(evs)).toEqual(["merge-cmd:tu_a", "merge-bg:tu_a", "merge-queued:tu_a"]);
  });

  test("a GraphQL enqueuePullRequest in the background, then a completed notification", () => {
    const q = "gh api graphql -f query='mutation { enqueuePullRequest(input:{pullRequestId:\"X\"}) { clientMutationId } }'";
    const evs = run([bash("tu_g", q, 1), result("tu_g", bgStarted("bgg"), 2), notification("bgg", "tu_g", "completed", 0, 3)]);
    expect(kinds(evs).at(-1)).toBe("merge-queued:tu_g");
  });
});

describe("item 2: rebuild equals incremental, at every cut", () => {
  test("2a: a background `--auto` with an interim TaskOutput read whose tool_use is in the head", () => {
    const whole = expectCutsAgree([
      bash("tu_a", "gh pr merge 5 -R o/r --auto --squash", 1),
      result("tu_a", bgStarted("bga"), 2),
      toolUse("tu_to", "TaskOutput", { task_id: "bga", block: false }, 3),
      result("tu_to", "<retrieval_status>not_ready</retrieval_status>\n<status>running</status>", 4),
      notification("bga", "tu_a", "completed", 0, 5),
    ]);
    expect(whole.states).toEqual([{ id: "tu_a", ok: 0, queued: 1 }]);
  });

  test("2a: a background enqueue mutation with an empty read", () => {
    const q = "gh api graphql -f query='mutation { enqueuePullRequest(input:{pullRequestId:\"X\"}) { clientMutationId } }'";
    expectCutsAgree([
      bash("tu_g", q, 1),
      result("tu_g", bgStarted("bgg"), 2),
      bash("tu_cat", "cat /tmp/x/tasks/bgg.output", 3),
      result("tu_cat", "", 4),
    ]);
  });

  test("2b: `--auto` after a 600-byte quoted lead, empty output", () => {
    const whole = expectCutsAgree([bash("tu_l", `echo "${LONG}" && gh pr merge 5 --auto --squash`, 1), result("tu_l", "", 2)]);
    expect(whole.states).toEqual([{ id: "tu_l", ok: 0, queued: 1 }]);
  });

  test("2b: a REST PUT after a 600-byte quoted lead, `(HTTP 404)` through a pipe", () => {
    const whole = expectCutsAgree([
      bash("tu_r", `echo "${LONG}" && gh api -X PUT repos/o/r/pulls/5/merge 2>&1 | tail -1`, 1),
      result("tu_r", "gh: Not Found (HTTP 404)", 2),
    ]);
    expect(whole.states).toEqual([{ id: "tu_r", ok: 0, queued: 0 }]);
  });

  test("2b: `--auto` past a long --body, outside the 512-byte window", () => {
    const whole = expectCutsAgree([bash("tu_b", `gh pr merge 5 --squash --body "${LONG}" --auto`, 1), result("tu_b", "", 2)]);
    expect(whole.states).toEqual([{ id: "tu_b", ok: 0, queued: 1 }]);
  });

  test("2b: the real stored quote of example-org/meadow-e2e-tests #245 (opens with EOF') seeds a REST verb", () => {
    const q =
      "EOF'\n\necho \"=== 1) Fix PR title (REST) ===\"\ngh api -X PATCH repos/example-org/meadow-e2e-tests/pulls/245 \\\n" +
      "  -f title=\"7988 E2E-tester for 25%-regel og minstebeløp, EU/EØS pensjonist\" \\\n  --jq '.title'\n\n" +
      "echo \"=== 2) Squash merge (REST) ===\"\ngh api -X PUT repos/example-org/meadow-e2e-tests/pulls/245/merge \\\n" +
      "  -f merge_method=squash \\\n" +
      "  -f commit_title=\"7988 E2E-tester for 25%-regel og minstebeløp, EU/EØS pensjonist (#245)\" \\\n" +
      "  -F commit_message=@/tmp/squash-body.txt \\\n  2>&1 | head -20\nrm -f /tmp/squash-body.txt";
    const state = newPipelineScanState([{ toolUseId: "tu_245", prNumber: 245, repo: "example-org/meadow-e2e-tests", quote: q }]);
    expect(state.pendingMerges.get("tu_245")).toMatchObject({ api: true, enqueue: false });
    const evs = pipelineEventsFromEntry(
      result("tu_245", "=== 2) Squash merge (REST) ===\ngh: Head branch was modified. Review and try the merge again. (HTTP 409)", 2),
      ctx,
      state,
    );
    expect(kinds(evs)).toEqual([]);
  });
});

describe("item 3: a Read of the task's output file", () => {
  const entries = [
    bash("tu_bg", "gh pr merge 3545 -R example-org/meadow-api --squash", 1),
    result("tu_bg", bgStarted("bgr"), 2),
    toolUse("tu_rd", "Read", { file_path: "/tmp/x/tasks/bgr.output" }, 3),
    result("tu_rd", "1\t! The merge strategy for master is set by the merge queue\n2\t\n3\t[exited with code 0]", 4),
  ];

  test("its line-number prefixes still show the queue notice", () => {
    expect(kinds(run(entries))).toEqual(["merge-cmd:tu_bg", "merge-bg:tu_bg", "merge-queued:tu_bg"]);
  });

  test("...at every cut", () => {
    expect(expectCutsAgree(entries).states).toEqual([{ id: "tu_bg", ok: 0, queued: 1 }]);
  });
});

describe("item 14a and 17: verb facts", () => {
  test("14a: `:owner/:repo` placeholders name no repo", () => {
    const m = run([bash("tu_p", "gh api -X PUT repos/:owner/:repo/pulls/5/merge", 1)]).find((e) => e.kind === "merge-cmd")!;
    expect(m.repo).toBe("/src/mine");
    expect(m.prNumber).toBe(5);
  });

  test("17: a fill's repo is taken only for the PR it names", () => {
    const cmd =
      "X=$(gh pr view 5 -R o/r --json id -q .id); gh api graphql " +
      "-f query='mutation { mergePullRequest(input:{pullRequestId:\"x\"}) { pullRequest { number: 7 } } }'";
    const m = run([bash("tu_s", cmd, 1)]).find((e) => e.kind === "merge-cmd")!;
    expect([m.prNumber, m.repo]).toEqual([7, "/src/mine"]);
  });

  test("17: `--auto=true` is an enqueue", () => {
    expect(kinds(run([bash("tu_t", "gh pr merge 5 --auto=true", 1), result("tu_t", "", 2)]))).toEqual([
      "merge-cmd:tu_t",
      "merge-queued:tu_t",
    ]);
  });

  test("17: a queue sentence mid-line is no queue notice", () => {
    const text = "Note: on a protected branch, Pull request #5 will be added to the merge queue";
    expect(kinds(run([bash("tu_m", "gh pr merge 5 --squash", 1), result("tu_m", text, 2)]))).toEqual([
      "merge-cmd:tu_m",
      "merge-ok:tu_m",
    ]);
  });

  test("17: a REST `\"merged\":false` and an `(HTTP 409)` are each a failure", () => {
    const put = "gh api -X PUT repos/o/r/pulls/5/merge 2>&1 | head -3";
    expect(kinds(run([bash("tu_f", put, 1), result("tu_f", '{"merged":false,"message":"Base branch was modified."}', 2)]))).toEqual([
      "merge-cmd:tu_f",
    ]);
    expect(kinds(run([bash("tu_h", put, 1), result("tu_h", "gh: Head branch was modified. Review and try again. (HTTP 409)", 2)]))).toEqual([
      "merge-cmd:tu_h",
    ]);
  });
});

/* ---------------------------------------------------------------- ledger -- */

const LT0 = Date.parse("2026-08-06T12:00:00.000Z");
const lat = (sec: number) => new Date(LT0 + sec * 1000).toISOString();
let lseq = 0;
const ev = (kind: string, sec: number, over: Partial<LedgerEvent> = {}): LedgerEvent => {
  lseq++;
  return {
    host: "mini",
    sessionId: "s1",
    uuid: `u${lseq}`,
    toolUseId: kind === "merge-cmd" ? `tu${lseq}` : "",
    seq: 0,
    timestamp: lat(sec),
    project: "/repo",
    kind,
    prNumber: null,
    repo: "/repo",
    quote: `${kind} quote ${lseq}`,
    ...over,
  };
};
const ledger = (over: Partial<LedgerInput> = {}) =>
  buildPipelineLedger({ merges: [], gates: [], reviewTyped: [], reviews: [], confirms: [], campaignSessions: new Set(), ...over });

describe("item 4: a queued attempt keeps merge-ok's privileges (v26)", () => {
  const MUNINN = "/Users/rune/source/private/muninn";
  const ref = (pr: number) => `muninn #${pr}`;
  const line =
    "# gate: campaign gate PR 3/3: reviewed by 3 opus-finders incl. empirical; split check: 3 PRs / ~4h — " +
    `continuing because it is the last PR; closing gate: PR 1/3 — ${ref(601)} — reviewed by code-reviewer incl. empirical; ` +
    `PR 2/3 — ${ref(602)} — reviewed by 3 opus-finders incl. empirical; PR 3/3 — ${ref(603)} — reviewed by 3 opus-finders incl. empirical`;

  test("4a: a closing gate on a QUEUED last merge command covers the earlier merges", () => {
    const l = ledger({
      campaignSessions: new Set(["s1"]),
      merges: [601, 602, 603].map((pr, i) =>
        ev("merge-cmd", i * 3600, {
          prNumber: pr,
          toolUseId: `tu-${pr}`,
          repo: MUNINN,
          project: MUNINN,
          ...(pr === 603 ? { mergeQueued: 1 } : { mergeOk: 1 }),
        }),
      ),
      gates: [
        ev("gate-campaign", 7200, { toolUseId: "tu-603", quote: line, prNumber: 3, repo: MUNINN, project: MUNINN }),
        ev("gate-closing", 7200, { toolUseId: "tu-603", quote: line, repo: MUNINN, project: MUNINN }),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect([by(601).gatedBy, by(602).gatedBy]).toEqual(["closing-enumerated", "closing-enumerated"]);
  });

  test("4b: a queued merge absorbs another session's composition of the same PR", () => {
    const l = ledger({
      merges: [
        ev("merge-cmd", 0, {
          sessionId: "merger",
          prNumber: 6,
          repo: "/acme/x",
          project: "/acme/x",
          mergeQueued: 1,
          quote: 'gh pr merge 6 --squash --subject "Ship it (#6)"',
        }),
        ev("squash-composed", 60, { sessionId: "composer", prNumber: 6, toolUseId: "tu-c", repo: "/acme/x", project: "/acme/x", quote: "Ship it (#6)" }),
      ],
    });
    expect(l.merges.map((m) => [m.sessionId, m.state])).toEqual([["merger", "queued"]]);
  });

  test("4c: the queued attempt's comment outranks a later attempt that did nothing", () => {
    const l = ledger({
      merges: [
        ev("merge-cmd", 0, { prNumber: 9, toolUseId: "tu-q", mergeQueued: 1 }),
        ev("merge-cmd", 60, { prNumber: 9, toolUseId: "tu-x" }),
      ],
      gates: [
        ev("gate-review-floor", 0, { toolUseId: "tu-q", quote: "# gate: Review floor: code-reviewer (queued attempt)" }),
        ev("gate-review-floor", 60, { toolUseId: "tu-x", quote: "# gate: Review floor: code-reviewer (failed attempt)" }),
      ],
    });
    expect(l.merges[0]!.gates["gate-review-floor"]?.quote).toContain("queued attempt");
  });
});

describe("items 6 and 8: subjects and the export join", () => {
  const confirm = (over: Partial<LedgerConfirm> = {}): LedgerConfirm => ({
    project: "o/r",
    prNumber: 9,
    sha: "abc1234",
    subject: "Land the real change (#9)",
    confirmedAt: lat(600),
    source: "remote-gh",
    ...over,
  });

  test("6: a `--subject` that is a shell substitution counts as no subject", () => {
    const l = ledger({
      merges: [
        ev("merge-cmd", 0, {
          prNumber: 9,
          repo: "o/r",
          project: "o/r",
          mergeQueued: 1,
          quote: 'gh pr merge 9 -R o/r --squash --subject "$(head -1 /tmp/msg)"',
        }),
      ],
      confirms: [confirm()],
    });
    expect(l.merges.map((m) => m.state)).toEqual(["merged"]);
  });

  test("8: a numberless QUEUED row does not hide the export's merge", () => {
    const l = ledger({
      merges: [
        ev("merge-cmd", 0, {
          prNumber: null,
          repo: "example-org/meadow-e2e-tests",
          project: "example-org/meadow-e2e-tests",
          mergeQueued: 1,
          quote: "gh api graphql -f query='mutation($id: ID!) { enqueuePullRequest(input: {pullRequestId: $id}) { clientMutationId } }' -f id=PR_x",
        }),
      ],
      exportedMerges: [
        {
          slug: "example-org/meadow-e2e-tests",
          prNumber: 348,
          sha: "d00d",
          subject: "Something (#348)",
          host: "macpro",
          listedAt: lat(900),
          mergedAt: lat(300),
        },
      ],
    });
    expect(l.merges.filter((m) => m.state === "landed-unledgered").map((m) => m.prNumber)).toEqual([348]);
  });
});

describe("item 5: /api/merges applies the ledger's queued rule", () => {
  const put = (store: SqliteStore, e: Partial<PipelineEvent> & { kind: PipelineEvent["kind"]; uuid: string }) =>
    store.upsertPipelineEvent({
      host: "h",
      sessionId: "s_q",
      timestamp: lat(0),
      project: "/u",
      seq: 0,
      toolUseId: "",
      prNumber: 9,
      repo: "/u/aksje",
      quote: "",
      markersVersion: 27,
      ...e,
    } as PipelineEvent);
  const withStore = (fn: (store: SqliteStore) => void) => {
    const dir = mkdtempSync(join(tmpdir(), "cu-v27s-"));
    const store = new SqliteStore(join(dir, "s.db"), { host: "h" });
    try {
      fn(store);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("a queued row takes no subject fallback", () => {
    withStore((store) => {
      put(store, { kind: "merge-cmd", uuid: "m1", toolUseId: "tu1", quote: 'gh pr merge 9 --squash --subject "Ship the thing (#9)"' });
      put(store, { kind: "merge-queued", uuid: "q1", toolUseId: "tu1", timestamp: lat(1) });
      store.upsertMergeConfirm({ project: "/u/other", prNumber: 9, sha: "c0ffee", subject: "Ship the thing (#9)", confirmedAt: lat(600) });
      const ledgerRow = buildPipelineLedger(store.ledgerInputForSessions(["s_q"])).merges[0]!;
      expect(ledgerRow.state).toBe("queued");
      expect(store.mergesForSessions(["s_q"])[0]).toMatchObject({ queued: true, subject: null });
    });
  });

  test("a queued row agrees on ANY of its subjects, as the ledger does", () => {
    withStore((store) => {
      put(store, { kind: "merge-cmd", uuid: "m1", toolUseId: "tu1", quote: 'gh pr merge 9 --squash --subject "Totally unrelated wording here (#9)"' });
      put(store, { kind: "merge-queued", uuid: "q1", toolUseId: "tu1", timestamp: lat(1) });
      put(store, { kind: "squash-composed", uuid: "c1", toolUseId: "tu2", timestamp: lat(2), quote: "Ship the thing (#9)" });
      store.upsertMergeConfirm({ project: "/u/aksje", prNumber: 9, sha: "c0ffee", subject: "Ship the thing (#9)", confirmedAt: lat(600) });
      const ledgerRow = buildPipelineLedger(store.ledgerInputForSessions(["s_q"])).merges[0]!;
      expect(ledgerRow.state).toBe("merged");
      expect(store.mergesForSessions(["s_q"])[0]!.subject).toBe("Ship the thing (#9)");
    });
  });
});
