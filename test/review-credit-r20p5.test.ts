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
  return [
    ...pipelineEventsFromEntry(
      { type: "assistant", uuid: opts.uuid ?? "u1", sessionId, timestamp, gitBranch, message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } },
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
  const checkedOut = [call("c", "git switch topic/old"), result("c", "Switched to branch 'topic/old'")];

  test("uses the branch on this entry, but still needs a successful result", () => {
    for (const flag of ["-m", "-M", "--move"]) {
      const cmd = call("m", `git branch ${flag} final`, "topic/old");
      const events = rows([cmd, result("m", "")]);
      expect(events.map((e) => e.kind)).toEqual(["branch-rename", "branch-rename-ok"]);
      expect(events[0]!.repo).toBe(`topic/old:final ${ctx.fallbackProject}`);
      expect(rows([cmd, result("m", "fatal: branch already exists", true)]).map((e) => e.kind)).toEqual(["branch-rename"]);
    }
  });

  test("a successful checkout or status works across scan boundaries", () => {
    for (const evidence of [
      checkedOut,
      [call("c", "git checkout -b topic/old"), result("c", "Switched to a new branch 'topic/old'")],
      [call("c", "git status"), result("c", "On branch topic/old\nYour branch is up to date")],
      [call("c", "git status -sb"), result("c", "## topic/old...origin/topic/old [ahead 2]")],
    ]) {
      for (const split of [0, 1, 2]) {
        expect(rows([...evidence, move], split).map((e) => e.repo)).toEqual([`topic/old:final ${ctx.fallbackProject}`]);
      }
    }
  });

  test("no guess across sessions, worktrees, conflicting evidence or intervening shell commands", () => {
    for (const entry of [
      { ...move, sessionId: "s2" },
      { ...move, cwd: "/another/tree" },
      { ...move, gitBranch: "other" },
      { ...move, gitBranch: "HEAD" },
      call("m", "git -C ../other branch -m final", "topic/old"),
      call("m", "cd ../other && git branch -m final", "topic/old"),
      call("m", "git switch other && git branch -m final", "topic/old"),
    ]) expect(rows([...checkedOut, entry])).toEqual([]);
    expect(rows([...checkedOut, call("d", "git switch --detach"), result("d", ""), move])).toEqual([]);
    expect(rows([call("c", "git checkout -b old"), result("c", "fatal: bad ref", true), move])).toEqual([]);
    expect(rows([call("c", "git status"), result("other", "On branch old"), move])).toEqual([]);
    expect(rows([call("c", "echo 'On branch old'"), result("c", "On branch old"), move])).toEqual([]);
    expect(rows([call("c", "git status -sb"), result("c", "## HEAD (no branch)"), move])).toEqual([]);
    expect(rows([call("c", "git switch topic"), result("c", "Switched to branch 'other'"), move])).toEqual([]);
    expect(rows([call("c", "git status"), { ...result("c", "On branch old"), toolUseResult: { interrupted: true } }, move])).toEqual([]);
    for (const gitBranch of ["a:b", "HEAD", "(detached)", "bad name", "a/../b", "a.lock", "-d"]) {
      expect(rows([{ ...move, gitBranch }])).toEqual([]);
    }
  });

  // `gitBranch` can still name the old branch several calls after a checkout.
  const stale = (id: string, command: string) => call(id, command, "a");
  const everySplit = (entries: unknown[]) =>
    entries.map((_, split) => rows(entries, split).filter((e) => e.toolUseId === "m" && e.kind === "branch-rename").map((e) => e.repo));
  const all = (entries: unknown[], repo: string[]) =>
    // The rename is always in the part read last, so each split must give the whole answer.
    expect(everySplit(entries)).toEqual(entries.map(() => repo));

  test("a checkout whose outcome is unread or differs makes the entry's branch no evidence", () => {
    const said = "Switched to a new branch 'b'";
    for (const before of [
      [stale("c", "git checkout -b b && bun install"), result("c", said)],
      [stale("c", "git checkout -b b origin/main"), result("c", said)],
      [stale("c", "git checkout b"), result("c", "Switched to branch 'b'")],
      [stale("c", "git checkout -q b"), result("c", "")],
      [stale("c", "git switch b"), result("c", "M\tsrc/x.ts\nSwitched to branch 'b'")],
      [stale("c", "cd x && git -C '../my repo' switch b"), result("c", "Switched to branch 'b'")],
      [stale("c", "git checkout -b b"), result("c", said), stale("l", "ls"), result("l", "x")],
      [stale("c", "gh pr checkout 12"), result("c", "Switched to branch 'b'")],
      [stale("c", "gh pr merge 12 --squash --delete-branch"), result("c", "")],
      [stale("c", "git branch -m a b"), result("c", "")],
      [stale("c", "git rebase main b"), result("c", "Successfully rebased and updated refs/heads/b.")],
      [stale("c", "git stash branch b"), result("c", "")],
      [stale("c", "git switch a && git switch b"), result("c", "Switched to branch 'a'\nSwitched to branch 'b'")],
      [stale("c", "git status"), result("c", "On branch b"), stale("l", "ls"), result("l", "x")],
      // A status of another checkout, or one sent before the switch, does not settle it.
      [stale("c", "git checkout -q b"), result("c", ""), stale("s", "git -C ../w status"), result("s", "On branch a")],
      [stale("s", "git status"), stale("c", "git checkout -q b"), result("s", "On branch a"), result("c", "")],
      // Nor does a call that failed somewhere after its checkout.
      [stale("c", "git checkout -q b"), result("c", ""), stale("f", "git switch a && make"), result("f", "Switched to branch 'a'", true)],
    ]) all([...before, stale("m", "git branch -m final")], []);
  });

  test("...and it is evidence again once a checkout or a status names it", () => {
    const to = [`a:final ${ctx.fallbackProject}`];
    const unread = [stale("q", "git checkout -q b"), result("q", "")];
    for (const before of [
      [stale("l", "ls"), result("l", "x")],
      [stale("l", 'git commit -m "Let the user switch branch"'), result("l", "[a 1234567] Let")],
      [...unread, stale("c", "git checkout a && bun install"), result("c", "M\tsrc/x.ts\nSwitched to branch 'a'")],
      [...unread, stale("c", "git status"), result("c", "On branch a"), stale("l", "ls"), result("l", "x")],
      [stale("n", "git branch --show-current"), result("n", "b"), stale("c", "git switch a"), result("c", "Switched to branch 'a'")],
    ]) all([...before, stale("m", "git branch -m final")], to);
  });

  test("the entry's branch is no evidence in another directory than the last call's", () => {
    const there = <T,>(e: T) => ({ ...e, cwd: "/r/app-wt-b" });
    const mv = stale("m", "git branch -m final");
    const cd = [stale("d", "cd ../app-wt-b && ls"), there(result("d", "x"))];
    all([...cd, there(mv)], []);
    all([stale("s", "git status"), result("s", "On branch a"), ...cd, there(mv)], []);
    all([...cd, there(stale("l", "ls")), there(result("l", "x")), there(mv)], []);
    // There and back: the field may name either directory's branch.
    all([...cd, there(stale("e", "cd /r/app")), result("e", ""), mv], []);
    // A status in the new directory settles it.
    const at = (e: unknown[]) => rows(e).filter((x) => x.kind === "branch-rename").map((x) => x.repo!.split(" ")[0]);
    expect(at([...cd, there(stale("s", "git status")), there(result("s", "On branch a")), there(mv)])).toEqual(["a:final"]);
    expect(at([...cd, there(stale("s", "git status")), there(result("s", "On branch b")), there(mv)])).toEqual([]);
  });

  test("a whole status or show-current names the branch; git's other output says nothing either way", () => {
    const mv = stale("m", "git branch -m final");
    const shown = [stale("n", "git branch --show-current"), result("n", "b\n")];
    const ls = [stale("l", "ls"), result("l", "x")];
    all([...shown, mv], []);
    all([...shown, ...ls, mv], []);
    all([...shown, stale("s", "git -C ../w status"), result("s", "On branch a"), mv], []);
    all([...shown, stale("s", "git -C ../w switch a"), result("s", "Already on 'a'"), mv], []);
    all([...shown, stale("s", "cd ../w && git switch a"), result("s", "Already on 'a'"), mv], []);
    all([...shown, stale("s", "git status"), result("s", "On branch a"), mv], [`a:final ${ctx.fallbackProject}`]);
    all([call("n", "git branch --show-current"), result("n", "b\n"), move], [`b:final ${ctx.fallbackProject}`]);
    for (const [command, output] of [
      ["git log -1 --format=%B", "Fix\n\n## Summary\n\nx"],
      ["git show HEAD:README.md", "On branch b\n## b"],
      ["git rev-parse --abbrev-ref HEAD@{upstream}", "origin/a"],
      ["git status -sb", "## No commits yet on a"],
      ["git branch --show-current", ""],
      ["cat notes.txt", "On branch b"],
    ] as const) all([stale("n", command), result("n", output), mv], [`a:final ${ctx.fallbackProject}`]);
    // Two in one message, answered in the other order: the later call counts.
    const two = (first: string, second: string) => [
      stale("p", "git branch --show-current"), stale("q", "git status"), result("q", `On branch ${second}`), result("p", first), mv,
    ];
    all(two("b", "a"), [`a:final ${ctx.fallbackProject}`]);
    all(two("a", "b"), []);
  });

  test("a status sent before the directory changed does not name the new one's branch", () => {
    const there = <T,>(e: T) => ({ ...e, cwd: "/r/app-wt-b" });
    all([stale("s", "git status"), there(stale("l", "ls")), result("s", "On branch a"), there(result("l", "x")), there(stale("m", "git branch -m final"))], []);
  });

  test("every spelling that can move the branch makes the entry's branch no evidence", () => {
    const mv = stale("m", "git branch -m final");
    for (const command of [
      'gh pr merge 12 --squash --body "one\n\ntwo" --delete-branch',
      'gh pr merge 12 --squash --subject "a; b & c (#12)" -d',
      "gh pr merge 12 \\\n  --squash \\\n  --delete-branch",
      "gh pr merge -sd 12",
      "gh pr -R o/r checkout 12",
      "gh -R o/r pr checkout 12",
      "git branch \\\n -m a b",
      "git branch --mov a b",
      "git -C $(git rev-parse --show-toplevel) checkout -q b",
      "git -C /a/My\\ Dir checkout -q b",
      'G="git -C x"; $G checkout -q b',
      "G=git; $G checkout -q b",
      "git $SUB b",
      "git symbolic-ref HEAD refs/heads/b",
      "git flow feature start b",
      "git sw b",
      "gt checkout b",
      "GIT_PAGER=cat command git -c a.b=c checkout -q b",
      "/usr/bin/git checkout -q b",
    ]) all([stale("c", command), result("c", ""), mv], []);
  });

  test("...and everyday git and gh commands leave it alone", () => {
    const mv = stale("m", "git branch -m final");
    for (const command of [
      "git add -A && git commit -q -m 'x' && git push -q -u origin HEAD",
      "git fetch origin && git merge origin/main && git pull --rebase",
      "git -C . log --oneline -3 | head; git diff --stat; git show HEAD~1:a.ts",
      "git branch -vv && git branch --merged main && git branch -d old",
      "git stash && git stash pop; git worktree add -q ../w x; git restore a.ts; git reset -q",
      'gh pr create --title "x" --body "y"; gh pr view 12; gh pr merge 12 --squash',
      "git branch --show-current; python3 -m http.server",
      "git -C /a/My\\ Dir log -1 && git \\\n  diff && cp -R .git /tmp/x",
      "ls .git/hooks && cat .gitignore && echo github && git --version",
    ]) all([stale("c", command), result("c", ""), mv], [`a:final ${ctx.fallbackProject}`]);
  });

  test("two checkouts in one call prove nothing: the last may be the quiet one", () => {
    const mv = stale("m", "git branch -m final");
    for (const command of [
      "git checkout a && git pull -q && git checkout -q -b b",
      "git checkout a; git rebase main b",
      "git switch a && git switch -q b",
    ]) all([stale("c", command), result("c", "Already on 'a'"), mv], []);
  });

  test("a checkout and a move sent together: the move cannot know the branch", () => {
    const together = [stale("c", "git checkout -b b"), stale("m", "git branch -m final"), result("c", "Switched to a new branch 'b'")];
    expect(rows(together)).toEqual([]);
    expect(rows(together, 1)).toEqual([]);
  });

  test("a subagent's command in the same file changes nothing, on a full or a resumed read", () => {
    const aside = { ...stale("s", "git checkout -q z"), isSidechain: true };
    all([stale("l", "ls"), result("l", "x"), aside, stale("m", "git branch -m final")], [`a:final ${ctx.fallbackProject}`]);
    const ls = { ...stale("s", "ls"), isSidechain: true };
    all([call("c", "git switch b"), result("c", "Switched to branch 'b'"), ls, stale("m", "git branch -m final")], []);
    all([call("c", "git switch b"), result("c", "Switched to branch 'b'"), ls, move], [`b:final ${ctx.fallbackProject}`]);
  });

  test("any other Bash call ends what a checkout or a status proved, when the entry names no branch", () => {
    all([...checkedOut, call("x", "./deploy.sh"), result("x", "done"), move], []);
    // Nor does a checkout followed by more in one call, or one that ran elsewhere or in the background.
    all([call("c", "git switch b && ./deploy.sh"), result("c", "Switched to branch 'b'"), move], []);
    for (const extra of [{ workdir: "../other" }, { run_in_background: true }]) {
      const c = call("c", "git switch b");
      Object.assign(c.message.content[0]!.input, extra);
      all([c, result("c", "Switched to branch 'b'"), move], []);
    }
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
