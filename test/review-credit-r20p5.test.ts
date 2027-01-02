// Round-20 P5: review credit (markers v41).
//
// 1. A target block naming a PR AND a branch stores both (example-org/meadow-e2e-tests
//    #417: its branch line `@8430-kosovo-fnr`, #417's head, was dropped because
//    the same block named meadow-docker-compose #170 first).
// 2. A branch renamed with `git branch -m` after its review credits the PR whose
//    head the new name became (example-org/meadow-api #3626, example-org/meadow-web #3339),
//    when the rename ran in the launch's own session at or after the launch.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ledgerModule from "../src/pipeline-ledger";
import { buildPipelineLedger, type LedgerEvent } from "../src/pipeline-ledger";
import {
  PIPELINE_MARKERS_VERSION,
  newPipelineScanState,
  pipelineEventsFromEntry,
  type PipelineEvent,
} from "../src/pipeline-markers";
import { SqliteStore } from "../src/store";

const E2E = "example-org/meadow-e2e-tests";
const COMPOSE = "example-org/meadow-docker-compose";
const API = "example-org/meadow-api";
const ctx = { sourceFile: "main", isProjectRoot: () => false, fallbackProject: "/Users/rune/source/acme/meadow-api", host: "h" };
const scratch = () => mkdtempSync(join(tmpdir(), "agent-usage-r20p5-"));

/** One tool_use block through the real extractor. */
function extract(
  block: { name: string; input: Record<string, unknown> },
  opts: { sessionId?: string; timestamp?: string; uuid?: string; id?: string } = {},
): PipelineEvent[] {
  return pipelineEventsFromEntry(
    {
      type: "assistant",
      uuid: opts.uuid ?? "u1",
      sessionId: opts.sessionId ?? "s1",
      timestamp: opts.timestamp ?? "2026-11-20T10:16:26.841Z",
      message: { role: "assistant", content: [{ type: "tool_use", id: opts.id ?? "tu1", ...block }] },
    },
    ctx,
    newPipelineScanState(),
  );
}
const launch = (prompt: string, opts: Parameters<typeof extract>[1] = {}) =>
  extract({ name: "Agent", input: { subagent_type: "code-reviewer", prompt } }, opts).filter((e) => e.kind === "review-launch");
const bash = (command: string, opts: Parameters<typeof extract>[1] = {}) =>
  extract({ name: "Bash", input: { command } }, opts).filter((e) => e.kind === "branch-rename");

/**
 * A rename command and its clean result through one scan state: the result
 * mints the `branch-rename-ok` the store requires before it follows the
 * rename (fix round 1 F1).
 */
function ranRename(command: string, opts: Parameters<typeof extract>[1] = {}, gitBranch?: string): PipelineEvent[] {
  const state = newPipelineScanState();
  const sessionId = opts.sessionId ?? "s1";
  const timestamp = opts.timestamp ?? "2026-11-20T10:16:26.841Z";
  const id = opts.id ?? "tu1";
  const cwd = ctx.fallbackProject;
  // With a branch on the entry, a commit just before that names it too.
  const commit = { type: "tool_use", id: "tc", name: "Bash", input: { command: "git commit -qm x && git status" } };
  for (const e of gitBranch ? [
    { type: "assistant", message: { role: "assistant", content: [commit] } },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tc", content: `On branch ${gitBranch}` }] } },
  ] : []) pipelineEventsFromEntry({ ...e, uuid: `tc-${e.type}`, sessionId, timestamp, cwd, gitBranch }, ctx, state);
  return [
    ...pipelineEventsFromEntry(
      { type: "assistant", uuid: opts.uuid ?? "u1", sessionId, timestamp, cwd, gitBranch, message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } },
      ctx,
      state,
    ),
    ...pipelineEventsFromEntry(
      { type: "user", uuid: `${opts.uuid ?? "u1"}r`, sessionId, timestamp, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "" }] } },
      ctx,
      state,
    ),
  ].filter((e) => e.kind === "branch-rename" || e.kind === "branch-rename-ok");
}

// #417's brief, as its leading block reads (the body trimmed).
const BRIEF_417 =
  "Review target: https://github.com/example-org/meadow-docker-compose/pull/170\n" +
  "Review target: example-org/meadow-e2e-tests@8430-kosovo-fnr\n\n" +
  "Two linked changes for Jira MEADOW-8430. Read-only: never edit, commit or push in the shared trees.";

describe("a target block naming a PR and a branch (#417)", () => {
  test("stores the PR line and the branch line, PRs first, under the launch's tool_use_id", () => {
    const events = launch(BRIEF_417);
    expect(events.map((e) => [e.prNumber, e.repo])).toEqual([
      [170, `=${COMPOSE}`],
      [null, `=${E2E}@8430-kosovo-fnr`],
    ]);
    expect(new Set(events.map((e) => e.toolUseId))).toEqual(new Set(["tu1"]));
    expect(new Set(events.map((e) => e.seq)).size).toBe(2);
    expect(events.every((e) => e.markersVersion === PIPELINE_MARKERS_VERSION)).toBe(true);
  });

  test("a branch line before the PR line is stored too", () => {
    const events = launch(
      "Review target: example-org/meadow-e2e-tests@8430-kosovo-fnr\nReview target: https://github.com/example-org/meadow-docker-compose/pull/170\n\nReview both.",
    );
    expect(events.map((e) => [e.prNumber, e.repo])).toEqual([
      [170, `=${COMPOSE}`],
      [null, `=${E2E}@8430-kosovo-fnr`],
    ]);
  });
});

/** A store with merges, a reviewer's launch events and its verdict. */
function seedStore(
  store: SqliteStore,
  merges: { pr: number; repo: string; at: string; session?: string }[],
  launchEvents: PipelineEvent[],
) {
  const pipe = (over: Partial<PipelineEvent> & { uuid: string; kind: PipelineEvent["kind"] }) =>
    store.upsertPipelineEvent({
      host: "macpro",
      sessionId: "s1",
      toolUseId: "",
      seq: 0,
      timestamp: "2026-11-20T12:00:00.000Z",
      project: "/Users/rune/source/acme/meadow-api",
      prNumber: null,
      repo: null,
      quote: "q",
      markersVersion: PIPELINE_MARKERS_VERSION,
      ...over,
    });
  merges.forEach(({ pr, repo, at, session }) => {
    const sessionId = session ?? "s1";
    pipe({ uuid: `m${pr}`, kind: "merge-cmd", sessionId, toolUseId: `tm${pr}`, prNumber: pr, repo, timestamp: at, quote: `gh pr merge ${pr} -R ${repo}` });
    pipe({ uuid: `ok${pr}`, kind: "merge-ok", sessionId, toolUseId: `tm${pr}`, prNumber: pr, repo, timestamp: at });
  });
  for (const e of launchEvents) store.upsertPipelineEvent({ ...e, host: "macpro" });
  const ids = [...new Set(launchEvents.filter((e) => e.kind === "review-launch").map((e) => e.toolUseId))];
  for (const id of ids) {
    const first = launchEvents.find((e) => e.toolUseId === id)!;
    store.upsertLink({ toolUseId: id, agentId: `ag_${id}` });
    store.upsertReviewRun({
      agentId: `ag_${id}`,
      sessionId: first.sessionId,
      timestamp: first.timestamp,
      findingsCount: 1,
      empirical: true,
      verdictQuote: "Verdict: 1 findings",
      source: "handback",
      markersVersion: PIPELINE_MARKERS_VERSION,
    });
  }
}
const reviewedOf = (store: SqliteStore, since = "2026-11-15T00:00:00.000Z") =>
  buildPipelineLedger(store.pipelineLedgerInput(since, { repoPaths: { "example-org/meadow-api": "/Users/rune/source/acme/meadow-api", "example-org/meadow-web": "/Users/rune/source/acme/meadow-web" } }))
    .merges.filter((m) => m.reviewed)
    .map((m) => [m.prNumber, m.review.placedBy])
    .sort((a, b) => (a[0] as number) - (b[0] as number));

describe("#417 end to end: extractor, store and ledger", () => {
  test("the branch line credits #417 through its GitHub head; the PR line still credits #170", () => {
    const dir = scratch();
    try {
      const store = new SqliteStore(join(dir, "s.db"), { host: "macpro" });
      seedStore(
        store,
        [
          { pr: 170, repo: COMPOSE, at: "2026-11-20T11:00:00.000Z" },
          { pr: 417, repo: E2E, at: "2026-11-20T18:37:20.000Z" },
        ],
        launch(BRIEF_417),
      );
      store.upsertPrHeadRef({ repo: E2E, prNumber: 417, headRef: "8430-kosovo-fnr", mergedAt: "2026-11-20T18:37:20Z" });
      expect(reviewedOf(store)).toEqual([
        [170, { url: 1 }],
        [417, { head: 1 }],
      ]);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the branch-rename kind", () => {
  test("`git branch -m <old> <new>` stores old:new, in every spelling of the move flag", () => {
    const cmd = "git branch -m utstedt-a1-admin-hoppet-over MEADOW-8420-a1-admin-hoppet-over && git status --short";
    const [e] = bash(cmd);
    // ...then the repo it ran in (fix round 1 F2): here the session's project.
    expect(e).toMatchObject({
      kind: "branch-rename",
      repo: "utstedt-a1-admin-hoppet-over:MEADOW-8420-a1-admin-hoppet-over /Users/rune/source/acme/meadow-api",
      toolUseId: "tu1",
    });
    expect(e!.quote).toContain("git branch -m utstedt-a1-admin-hoppet-over");
    for (const c of ["git branch -M a b", "git branch --move a b", "cd /x && git -C /y/z branch -m a b", "git branch -m -f a b"]) {
      expect(bash(c).map((x) => x.repo!.split(" ")[0])).toEqual(["a:b"]);
    }
    // Two renames in one block: both, each its own seq.
    const two = bash("git branch -m a b; git branch -m b c");
    expect(two.map((x) => x.repo!.split(" ")[0])).toEqual(["a:b", "b:c"]);
    expect(new Set(two.map((x) => x.seq)).size).toBe(2);
  });

  test("no rename: the one-argument form without a known branch, a quoted mention, an expansion, other branch verbs", () => {
    for (const c of [
      "git branch -m MEADOW-1-new",
      'echo "git branch -m a b"',
      "git branch -m $OLD b",
      "git branch -d a b",
      "git branch a b",
      "git log --oneline -1 # git branch -m a b",
      "gh pr view 1 && git checkout -b a b",
    ]) {
      expect(bash(c)).toEqual([]);
    }
  });
});

describe("one-name branch moves", () => {
  const common = { sessionId: "s1", cwd: ctx.fallbackProject, timestamp: "2026-11-16T11:32:55.000Z" };
  const call = (id: string, command: string, gitBranch?: string) => ({
    ...common, uuid: id, type: "assistant", gitBranch,
    message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] },
  });
  const result = (id: string, content: string, is_error = false) => ({
    ...common, uuid: id + "r", type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error }] },
  });
  function rows(entries: unknown[], split = 0) {
    const prior = entries.slice(0, split).map((x) => JSON.stringify(x)).join("\n");
    const state = newPipelineScanState([], split ? () => prior : undefined);
    return entries.slice(split).flatMap((e) => pipelineEventsFromEntry(e, ctx, state))
      .filter((e) => e.kind === "branch-rename" || e.kind === "branch-rename-ok");
  }
  const move = call("m", "git branch -m final");

  // `a` is what the entry's `gitBranch` says; it can lag behind a checkout or a `cd`.
  const said = (id: string, command: string) => call(id, command, "a");
  const mv = said("m", "git branch -m final");
  const old = (entries: unknown[], split = 0) =>
    rows(entries, split).filter((e) => e.toolUseId === "m" && e.kind === "branch-rename").map((e) => e.repo!.split(":final ")[0]);
  /** The old name taken, the same on a full read and on one resumed at any entry. */
  const gives = (entries: unknown[], from: string | null) =>
    expect([entries, entries.map((_, k) => old(entries, k))]).toEqual([entries, entries.map(() => (from ? [from] : []))]);

  test("a call that named the entry's branch gives the old name, and the move still needs a successful result", () => {
    const before = [said("c", "git status"), result("c", "On branch a")];
    for (const flag of ["-m", "-M", "--move"]) {
      const cmd = said("m", `git branch ${flag} final`);
      const events = rows([...before, cmd, result("m", "")]);
      expect(events.map((e) => e.kind)).toEqual(["branch-rename", "branch-rename-ok"]);
      expect(events[0]!.repo).toBe(`a:final ${ctx.fallbackProject}`);
      expect(rows([...before, cmd, result("m", "fatal: branch already exists", true)]).map((e) => e.kind)).toEqual(["branch-rename"]);
    }
  });

  test("the call just before names the branch, and the entry agrees", () => {
    for (const [command, output] of [
      ["git status", "On branch a\nnothing to commit"],
      ["git status -sb", "## a...origin/a [ahead 2]\n M x.ts"],
      ["git status --short --branch 2>/dev/null | head -1", "## a...origin/a"],
      ["git commit -qm x > /dev/null 2>&1; git status", "On branch a"],
      ["git branch --show-current", "a\n"],
      ["git switch a", "M\tsrc/x.ts\nSwitched to branch 'a'"],
      ["git switch -C a", "Switched to a new branch 'a'"],
      ["git checkout -b a", "Switched to a new branch 'a'"],
      // A real one-name move followed a call like this one.
      ['git branch --show-current && echo "=== status ===" && git status && git diff --stat | tail -3', "a\n=== status ===\nOn branch a\n x.ts | 2 +-"],
      ["git add x.ts && git commit -qm x; git branch --show-current", "a"],
      ["git commit -m 'switch to b'", "[a (root-commit) 1234567] switch to b"],
      ["git log -1 --format=%B\ngit status | head -1", "Fix\n\n## Summary\n\nOn branch a"],
      ["git push -q -u origin HEAD && git branch -vv && git status", "* a 1234567 x\nOn branch a"],
      ["git branch; cat VERSION; git log -1 --format=%B; git status", "* a\n  b\n1.0\n[wip notes] x\nOn branch a"],
    ] as const) gives([said("c", command), result("c", output), mv], "a");
  });

  test("another name, no name or two names is no evidence", () => {
    for (const [command, output] of [
      ["git status", "On branch b"],
      ["git status", "On branch feature/blå"],
      ["git status", "On branch a#1"],
      ["git status", "HEAD detached at 1234567"],
      ["git status -sb", "## No commits yet on a"],
      ["git status -sb", "## HEAD (no branch)"],
      ["git branch --show-current", "b"],
      ["git branch --show-current", ""],
      ["git branch --show-current && git log -1 --format=%s", "b\na"],
      ["git branch --show-current && git log -1 --format=%s", "a\nb"],
      ["git commit -m x && git status", "[a 1234567] x\nOn branch b"],
      ["git status && git commit -m x", "On branch b#1\n[a 1234567] x"],
      ["git switch a", "Switched to branch 'b'"],
      ["git checkout -b b", "Switched to a new branch 'b'"],
      ["git log -1", "a"],
      ["echo a", "a"],
    ] as const) gives([said("c", command), result("c", output), mv], null);
    for (const gitBranch of ["a:b", "HEAD", "(detached)", "bad name", "a/../b", "a.lock", "-d"]) {
      const s = [{ ...said("c", "git status"), gitBranch }, result("c", `On branch ${gitBranch}`)];
      gives([...s, { ...mv, gitBranch }], null);
    }
  });

  test("a call with any command not known to be harmless is no evidence, whatever it printed", () => {
    for (const command of [
      "git status && git checkout -q b",
      "git switch a && git checkout -q b",
      "git status; git switch -q b",
      "git status && git -C . status",
      "cd ../w && git status",
      "git -C ../w status",
      "ssh host 'git status'",
      "GIT_DIR=../w/.git git status",
      "command git status",
      "git status && git co b",
      "git status && git rebase main b",
      "git status && git branch -m a b",
      "git status && git branch b",
      "git status && git branch \"-m\" b",
      "git status && gh pr merge 12 --squash --delete-branch",
      "git status && gh co 12",
      "git status && gt checkout b",
      "git status && $G checkout b",
      "git status && git $SUB b",
      "git status && \"git\" checkout -q b",
      "git status \"$(git checkout -q b)\"",
      "git status `git checkout -q b`",
      "git status \"`git checkout -q b`\"",
      "git status && git branch -a -m b",
      `git status && echo ${"x".repeat(300_000)}`,
      "git status > >(git checkout -q b)",
      "git status && git commit -m \"$(cat <<EOF\n$(git checkout -q b)\nEOF\n)\"",
      "git status && (git checkout -q b)",
      "git status && if true; then git checkout -q b; fi",
      "git status | xargs git checkout -q b",
      "git status && ./deploy.sh",
      "ls && git status",
      // Text the shell runs, or a command behind a redirect.
      "git status && cat <<EOF\n$(git checkout -q b)\nEOF",
      "git status && git commit -F - <<EOF\n`git checkout -q b`\nEOF",
      "git status && cat <<'EOF'\nx\nEOF",
      "git status && git commit -m \"$(cat <<'EOF'\nx\nEOF\ngit checkout -q b\n)\"",
      "git status && git commit -m \"$(cat <<'EOF' && git checkout -q b\nx\nEOF\n)\"",
      // A quoted heredoc message alone runs nothing, but telling it from these takes a shell.
      "git status && git commit -m \"$(cat <<'EOF'\nx\nEOF\n)\"",
      "git status && git commit -m \"$(cat <<'EOF'\nx\nEOF\n)\n\nRefs #1\" && git checkout -q b && git commit -m \"$(cat <<'EOF'\ny\nEOF\n)\"",
      "git status && git commit -m \"$(cat <<'EOF'\nx\nEOF\ngit checkout -q b\nEOF\n)\"",
      "git status # see \"$(cat <<'EOF'\ngit checkout -q b\necho \"x\nEOF\n)\"",
      "git status && git commit -m \"$(cat <<'EOF' | xargs git checkout\nb\nEOF\n)\"",
      "git status; >/dev/null git checkout -q b",
      "git status; 2>&1 git checkout -q b",
      "git status; git log2>/dev/null b",
      "git status; echo b > /dev/null/../x",
      "git status && </dev/null git checkout -q b",
      "git status; > /dev/null cd ../w",
      "git status; echo 'ref: refs/heads/b' > .git/HEAD",
      "git status && git() { command git checkout -q b; } && git log",
    ]) gives([said("c", command), result("c", "On branch a"), mv], null);
  });

  test("only the call just before counts, in the same session and directory, and only if it succeeded", () => {
    const ok = [said("c", "git status"), result("c", "On branch a")];
    const there = <T,>(e: T) => ({ ...e, cwd: "/r/app-wt-b" });
    gives([mv], null);
    gives([...ok, said("l", "ls"), result("l", "x"), mv], null);
    gives([...ok, there(mv)], null);
    gives([...ok, { ...mv, sessionId: "s2" }], null);
    gives([said("c", "git status"), mv, result("c", "On branch a")], null);
    gives([said("c", "git status"), result("c", "On branch a", true), mv], null);
    gives([said("c", "git status"), { ...result("c", "On branch a"), toolUseResult: { interrupted: true } }, mv], null);
    gives([said("c", "git status"), { ...result("c", "On branch a"), toolUseResult: "Error: killed" }, mv], null);
    gives([said("c", "git status"), result("other", "On branch a"), mv], null);
    const behind = said("c", "git status");
    Object.assign(behind.message.content[0]!.input, { run_in_background: true });
    gives([behind, result("c", "On branch a"), mv], null);
    for (const command of ["git -C ../other branch -m final", "cd ../other && git branch -m final", "git switch b && git branch -m final"])
      gives([...ok, said("m", command)], null);
    // Two sent together: the later one counts, whichever answered first.
    const two = (p: string, q: string) => [said("p", "git status"), said("q", "git status"), result("q", `On branch ${q}`), result("p", `On branch ${p}`), mv];
    gives(two("b", "a"), "a");
    gives(two("a", "b"), null);
    const both = said("p", "git status");
    both.message.content.push({ type: "tool_use", id: "q", name: "Bash", input: { command: "git checkout -q b" } });
    gives([both, result("p", "On branch a"), result("q", ""), mv], null);
  });

  test("a subagent's command in the same file changes nothing", () => {
    const aside = { ...said("s", "git checkout -q z"), isSidechain: true };
    gives([said("c", "git status"), result("c", "On branch a"), aside, mv], "a");
  });

  test("an entry with no branch (opencode) has nothing to agree with", () => {
    for (const [command, output] of [
      ["git status", "On branch a"],
      ["git branch --show-current", "a"],
      ["git switch a", "Switched to branch 'a'"],
    ] as const) gives([call("c", command), result("c", output), move], null);
  });
});

describe("renamedBranches: the chain a reviewed branch was renamed through", () => {
  const ev = (sessionId: string, timestamp: string, repo: string): LedgerEvent =>
    ({ sessionId, timestamp, repo, uuid: `${sessionId}${timestamp}`, toolUseId: "", seq: 0, prNumber: null, quote: "", project: "p" }) as LedgerEvent;
  const at = Date.parse("2026-11-16T11:16:00.000Z");
  test("same session, at or after the launch, followed through a chain", () => {
    // Read off the namespace, so the rest of this file runs on a build without it.
    const renamedBranches = (ledgerModule as unknown as Record<string, typeof import("../src/pipeline-ledger").renamedBranches>).renamedBranches!;
    const renames = [ev("s1", "2026-11-16T11:30:00.000Z", "a:b"), ev("s1", "2026-11-16T11:40:00.000Z", "b:c")];
    const names = (...args: Parameters<typeof renamedBranches>) => renamedBranches(...args).map((r) => r.name);
    expect(names("a", "s1", at, renames)).toEqual(["b", "c"]);
    // A rename before the launch, or in another session, is not this review's branch.
    expect(names("a", "s1", at, [ev("s1", "2026-11-16T11:00:00.000Z", "a:b")])).toEqual([]);
    expect(names("a", "s1", at, [ev("s2", "2026-11-16T11:30:00.000Z", "a:b")])).toEqual([]);
    expect(names("a", null, at, renames)).toEqual([]);
    // Renamed away and back: the walk ends on the name the branch carries now
    // (fix round 1 batch 2 F1; it used to stop at `b`).
    expect(names("a", "s1", at, [ev("s1", "2026-11-16T11:30:00.000Z", "a:b"), ev("s1", "2026-11-16T11:31:00.000Z", "b:a")])).toEqual(["b", "a"]);
  });
});

describe("#3626 end to end: a branch renamed after its review", () => {
  const REVIEW = "Review target: example-org/meadow-api@utstedt-a1-admin-hoppet-over\n\nReview the single commit `adbc3cd6d9` on branch `utstedt-a1-admin-hoppet-over`.";
  const OLD = "utstedt-a1-admin-hoppet-over";
  const HEAD = { repo: API, prNumber: 3626, headRef: "MEADOW-8420-a1-admin-hoppet-over", mergedAt: "2026-11-21T15:43:53Z" };
  const run = (renameOpts: Parameters<typeof extract>[1] | null, mergeSession = "s1", current = false) => {
    const dir = scratch();
    try {
      const store = new SqliteStore(join(dir, "s.db"), { host: "macpro" });
      const command = `git branch -m ${current ? "" : OLD + " "}${HEAD.headRef} && git status --short`;
      const events = [
        ...launch(REVIEW, { timestamp: "2026-11-16T11:16:31.063Z", id: "tl", uuid: "ul" }),
        ...(renameOpts ? ranRename(command, { id: "tr", uuid: "ur", ...renameOpts }, current ? OLD : undefined) : []),
      ];
      seedStore(store, [{ pr: 3626, repo: API, at: "2026-11-21T15:43:53.000Z", session: mergeSession }], events);
      store.upsertPrHeadRef(HEAD);
      return reviewedOf(store);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("the rename in the launch's session after it: #3626 reviewed, placed by head", () => {
    expect(run({ timestamp: "2026-11-16T11:32:55.000Z" })).toEqual([[3626, { head: 1 }]]);
  });

  test("a current-branch move carries the earlier review to the new PR head", () => {
    expect(run({ timestamp: "2026-11-16T11:32:55.000Z" }, "s1", true)).toEqual([[3626, { head: 1 }]]);
  });

  test("...and when another session merged it (the cross-session branch reach)", () => {
    expect(run({ timestamp: "2026-11-16T11:32:55.000Z" }, "s_other")).toEqual([[3626, { head: 1 }]]);
  });

  test("no rename, a rename before the launch, or one in another session: nothing", () => {
    expect(run(null)).toEqual([]);
    expect(run({ timestamp: "2026-11-16T11:00:00.000Z" })).toEqual([]);
    expect(run({ timestamp: "2026-11-16T11:32:55.000Z", sessionId: "s2" })).toEqual([]);
  });
});
