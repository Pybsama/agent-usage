// Round-20 P5 fix round 2 batch 3: the crediting time and the rename parse (markers v41).
//
// F1. A rename made after the PR merged took its credit away: branch crediting
//     read only the chain's END, with no upper time bound. A GitHub PR's head
//     does not move when the local branch is renamed later. A merged head now
//     credits when it equals the name the branch carried at that PR's merge
//     time; an open head, the name it carries now (the chain's end).
// F2. The batch-2 parser stored nothing for 11 spellings git 2.54 renames on
//     (`-r -m a b`, `--no-move -m a b`, `-m --end-of-options a b`, …). The
//     table below runs every spelling through REAL git and through the
//     extractor (`branchRenames`), and both must agree.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branchTargetPr, buildPipelineLedger } from "../src/pipeline-ledger";
import { PIPELINE_MARKERS_VERSION, newPipelineScanState, pipelineEventsFromEntry, type PipelineEvent } from "../src/pipeline-markers";
import { SqliteStore } from "../src/store";

const API = "example-org/meadow-api";
const API_DIR = "/Users/rune/source/acme/meadow-api";
const ctx = { sourceFile: "main", isProjectRoot: (p: string) => p === API_DIR, fallbackProject: API_DIR, host: "h" };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-r20p5-fix2b3-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Entry = Record<string, unknown>;
const use = (id: string, ts: string, name: string, input: object): Entry => ({
  type: "assistant",
  uuid: `u_${id}`,
  sessionId: "s1",
  cwd: API_DIR,
  timestamp: ts,
  message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
});
const ok = (id: string, ts: string): Entry => ({
  type: "user",
  uuid: `r_${id}`,
  sessionId: "s1",
  cwd: API_DIR,
  timestamp: ts,
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "" }] },
  toolUseResult: { stdout: "", stderr: "", interrupted: false },
});
const extractAll = (entries: Entry[]): PipelineEvent[] => {
  const state = newPipelineScanState();
  return entries.flatMap((e) => pipelineEventsFromEntry(e, ctx, state));
};

const T_LAUNCH = "2026-11-16T11:16:31.000Z";
const T_MERGE = "2026-11-17T09:00:00.000Z";
const review = () => use("tl", T_LAUNCH, "Agent", { subagent_type: "code-reviewer", prompt: `Review target: ${API}@feat-a\n\nReview the branch.` });
/** A ran `git branch -m <from> <to>` at `ts`. */
const renamed = (id: string, ts: string, from: string, to: string): Entry[] => [
  use(id, ts, "Bash", { command: `git branch -m ${from} ${to}` }),
  ok(id, ts.replace(/\.000Z$/, ".500Z")),
];

/** The PRs the ledger reads reviewed, from a store holding these events and merged heads. */
function reviewedOf(events: PipelineEvent[], merges: { pr: number; head: string; at: string }[]): number[] {
  const store = new SqliteStore(join(dir, `s${Math.random().toString(36).slice(2)}.db`), { host: "macpro" });
  try {
    for (const { pr, head, at } of merges) {
      const base = { host: "macpro", sessionId: "s1", seq: 0, timestamp: at, project: API_DIR, prNumber: pr, repo: API, quote: "q", markersVersion: PIPELINE_MARKERS_VERSION };
      store.upsertPipelineEvent({ ...base, uuid: `m${pr}`, kind: "merge-cmd", toolUseId: `tm${pr}`, quote: `gh pr merge ${pr} -R ${API}` });
      store.upsertPipelineEvent({ ...base, uuid: `ok${pr}`, kind: "merge-ok", toolUseId: `tm${pr}` });
      store.upsertPrHeadRef({ repo: API, prNumber: pr, headRef: head, mergedAt: at.replace(/\.\d+Z$/, "Z") });
    }
    for (const e of events) store.upsertPipelineEvent({ ...e, host: "macpro" });
    for (const l of events.filter((e) => e.kind === "review-launch")) {
      store.upsertLink({ toolUseId: l.toolUseId, agentId: `ag_${l.toolUseId}` });
      store.upsertReviewRun({
        agentId: `ag_${l.toolUseId}`, sessionId: l.sessionId, timestamp: l.timestamp, findingsCount: 1,
        empirical: true, verdictQuote: "Verdict: 1 findings", source: "handback", markersVersion: PIPELINE_MARKERS_VERSION,
      });
    }
    return buildPipelineLedger(store.pipelineLedgerInput("2026-11-01T00:00:00.000Z", { repoPaths: { [API]: API_DIR } }))
      .merges.filter((m) => m.reviewed)
      .map((m) => m.prNumber!)
      .sort((a, b) => a - b);
  } finally {
    store.close();
  }
}

describe("F1: a rename after the PR merged leaves its credit alone", () => {
  const AFTER = "2026-11-17T09:30:00.000Z";

  test("the finding: feat-a → feat-b, #7 (head feat-b) merges, then housekeeping feat-b → feat-b-done", () => {
    const events = extractAll([review(), ...renamed("r1", "2026-11-16T11:30:00.000Z", "feat-a", "feat-b"), ...renamed("r2", AFTER, "feat-b", "feat-b-done")]);
    expect(reviewedOf(events, [{ pr: 7, head: "feat-b", at: T_MERGE }])).toEqual([7]);
  });

  test("the reviewed name itself renamed after the merge: #7 (head feat-a) stays reviewed", () => {
    const events = extractAll([review(), ...renamed("r1", AFTER, "feat-a", "feat-a-done")]);
    expect(reviewedOf(events, [{ pr: 7, head: "feat-a", at: T_MERGE }])).toEqual([7]);
  });

  test("the batch-1 rule holds: renamed away BEFORE the merge, the old name credits nothing (P4's merge time)", () => {
    const events = extractAll([review(), ...renamed("r1", "2026-11-16T11:30:00.000Z", "feat-a", "feat-a-old")]);
    expect(reviewedOf(events, [{ pr: 7, head: "feat-a", at: T_MERGE }])).toEqual([]);
    expect(reviewedOf(events, [{ pr: 7, head: "feat-a-old", at: T_MERGE }])).toEqual([7]);
  });

  test("an open PR credits by the name the branch carries now (the chain's end)", () => {
    const launch = Date.parse(T_LAUNCH);
    const chain = [{ name: "feat-b", since: launch + 60_000 }];
    const heads = (headRef: string) => [{ repo: API, prNumber: 7, headRef, mergedAt: null, seenAt: "2026-11-17T09:00:00Z" }];
    const at = (headRef: string) => branchTargetPr(heads(headRef), () => API, (r) => r, launch + 3_600_000)(`${API}@feat-a`, launch, chain);
    expect(at("feat-b")?.prNumber).toBe(7);
    expect(at("feat-a")).toBeUndefined();
  });
});

// --- F2 ---------------------------------------------------------------------

/**
 * Every spelling, with what git 2.54.0 did (exit 0 and refs/heads/a became b),
 * probed 2026-12-01. The parser must agree with this column everywhere; the
 * real-git arm re-checks the column on any git at or above 2.54.
 */
const SPELLINGS: [string, boolean][] = [
  // the finding's 11
  ["-r -m a b", true],
  ["-a -m a b", true],
  ["--no-move -m a b", true],
  ["--no-force -m a b", true],
  ["--no-quiet -m a b", true],
  ["--no-verbose -m a b", true],
  ["--no-ignore-case -m a b", true],
  ["--no-create-reflog -m a b", true],
  ["--no-recurse-submodules -m a b", true],
  ["--set-upstream -m a b", true],
  ["-m --end-of-options a b", true],
  // the earlier batch's rejects
  ["-m -C a b", false],
  ["--copy -m a b", false],
  ["--delete -m a b", false],
  ["--list -m a b", false],
  ["-m a b c", false],
  ["-m --format x a", false],
  ["-u x -m a b", false],
  ["-m --contains main a b", false],
  ["-m --points-at HEAD a b", false],
  ["-m --track direct a b", false],
  // the `t` bundle: the bundle's rest is t's value, validated
  ["-mt a b", true],
  ["-mtdirect a b", true],
  ["-m -tinherit a b", true],
  ["-mtx a b", false],
  ["-m -t= a b", false],
  ["-m -t direct a b", false],
  // `--` and `--end-of-options`
  ["-m -- a b", true],
  ["-m a -- b", true],
  ["-m a b --", true],
  ["-m -- -- a b", false],
  ["-m --end-of-options -- a b", false],
  ["-m --end-of-options a b c", false],
  ["--end-of-options -m a b", false],
  ["-m -- a --end-of-options", false],
  ["-m --no-end-of-options a b", false],
  // `=` on an option that takes no value
  ["--move=x a b", false],
  ["-m --no-track=x a b", false],
  ["-m --no-sort=x a b", false],
  // a value option at the end has no value
  ["-m a b --sort", false],
  ["-m a b --format", false],
  ["-m --sort", false],
  ["-m a b --sort=x", true],
  ["-m a b -t", true],
  // value options git allows beside a move
  ["-m --sort x a b", true],
  ["-m --sort=x a b", true],
  ["-m --sort= a b", true],
  ["-m --format= a b", true],
  ["-m --so a b", false],
  ["-m --abbrev 5 a b", false],
  ["-m --color always a b", false],
  // optional values, validated the way git validates them
  ["-m --track a b", true],
  ["-m --track=direct a b", true],
  ["-m --track=inherit a b", true],
  ["-m --track=Direct a b", false],
  ["-m --track=bogus a b", false],
  ["-m --track= a b", false],
  ["-m --color=always a b", true],
  ["-m --color=Always a b", true],
  ["-m --color=never a b", true],
  ["-m --color=auto a b", true],
  ["-m --color=true a b", false],
  ["-m --color=no a b", false],
  ["-m --color= a b", false],
  ["-m --column=always a b", true],
  ["-m --column=row,dense a b", true],
  ["-m --column=nodense a b", true],
  ["-m --column=,row a b", true],
  ["-m --column= a b", true],
  ["-m --column=ROW a b", false],
  ["-m --column=noplain a b", false],
  ["-m --column=row,bogus a b", false],
  ["-m --abbrev=7 a b", true],
  ["-m --abbrev=-1 a b", true],
  ["-m --abbrev=+3 a b", true],
  ["-m --abbrev=x a b", false],
  ["-m --abbrev=3x a b", false],
  ["-m --abbrev= a b", false],
  // negations clear what they negate, NONEG options have none
  ["-d --no-delete -m a b", true],
  ["-c --no-copy -m a b", true],
  ["-l --no-list -m a b", true],
  ["-M --no-move a b", true],
  ["--no-move -M a b", true],
  ["-m --no-move a b", false],
  ["--no-move a b", false],
  ["-m --points-at=HEAD --no-points-at a b", true],
  ["-m --no-points-at a b", true],
  ["-m --no-edit-description a b", true],
  ["-m --no-unset-upstream a b", true],
  ["-m --no-set-upstream-to a b", true],
  ["--no-show-current -m a b", true],
  ["--no-set-upstream -m a b", true],
  ["-m --no-track a b", true],
  ["--no-color -m a b", true],
  ["--no-column -m a b", true],
  ["--no-abbrev -m a b", true],
  ["-m --no-sort a b", true],
  ["-m --no-format a b", true],
  ["--omit-empty -m a b", true],
  ["--no-omit-empty -m a b", true],
  ["--no-all -m a b", false],
  ["--no-remotes -m a b", false],
  ["-m --no-with a b", false],
  ["-m --no-no-track a b", false],
  // options that conflict with a move
  ["-m --no-contains a b", false],
  ["-m --no-merged a b", false],
  ["-m --merged a b", false],
  ["-m --contains a b", false],
  ["-m --with a b", false],
  ["-m --without a b", false],
  ["-m --unset-upstream a b", false],
  ["-m --edit-description a b", false],
  ["-m --show-current a b", false],
  ["--recurse-submodules -m a b", false],
  ["-h -m a b", false],
  ["-m -x a b", false],
  ["-m --bogus a b", false],
  ["-mv5 a b", false],
  ["-d -m a b", false],
  ["-mc a b", false],
  // short bundles
  ["-m a b", true],
  ["-mM a b", true],
  ["-mfq a b", true],
  ["-mfqiv a b", true],
  ["-m -v -v a b", true],
  ["-ra -m a b", true],
  ["-rm a b", true],
  ["-am a b", true],
  ["-mr a b", true],
  ["--remotes -m a b", true],
  ["--all -m a b", true],
  // long options by unique prefix, negated ones too
  ["--mo a b", true],
  ["--mov -m a b", true],
  ["--move -M a b", true],
  ["-m --cre a b", true],
  ["-m --cr a b", true],
  ["-m --ignore a b", true],
  ["-m --colu=always a b", true],
  ["--no-mo -m a b", true],
  ["--no-mov -m a b", true],
  ["-m --no-r a b", true],
  ["-m --i a b", true],
  ["-m --o a b", true],
  ["-m --q a b", true],
  ["-m --v a b", true],
  ["-m --t a b", true],
  ["-m --no-v a b", true],
  ["-m --no-q a b", true],
  ["-m --no-i a b", true],
  ["-m --no-e a b", true],
  ["-m --no-u a b", true],
  ["-m --no-o a b", true],
  ["-m --no-a a b", true],
  ["-m --no-t a b", true],
  ["-m --no-l a b", true],
  ["-m --no-d a b", true],
  ["-m --no-p a b", true],
  ["-m --no-m a b", false],
  ["-m --no-f a b", false],
  ["-m --no-c a b", false],
  ["-m --no-s a b", false],
  ["-m --no-w a b", false],
  ["--no- -m a b", false],
  ["--no -m a b", false],
  ["--set-up -m a b", false],
  ["-m --f a b", false],
  ["-m --fo a b", false],
  ["-m --s a b", false],
  ["-m --se a b", false],
  ["-m --r a b", false],
  ["-m --a a b", false],
  ["-m --e a b", false],
  ["-m --ed a b", false],
  ["-m --end a b", false],
  ["-m --u a b", false],
  ["-m --c a b", false],
];

/** "a:b" when the extractor stores exactly the rename a → b, else what it stored. */
const parsed = (args: string) =>
  extractAll([use("tb", "2026-11-16T11:00:00.000Z", "Bash", { command: `git branch ${args}` })])
    .filter((e) => e.kind === "branch-rename")
    .map((e) => e.repo!.split(" ")[0]);

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" };
const git = (cwd: string, args: string[]) => Bun.spawnSync(["git", ...args], { cwd, env: GIT_ENV, stdout: "pipe", stderr: "pipe" });
const gitVersion = (() => {
  const m = /git version (\d+)\.(\d+)/.exec(new TextDecoder().decode(Bun.spawnSync(["git", "--version"]).stdout));
  return m ? Number(m[1]) * 1000 + Number(m[2]) : 0;
})();

/** Did real git rename refs/heads/a to b, exit 0, for `git branch <args>`? */
function gitRenamed(args: string): boolean {
  const repo = mkdtempSync(join(dir, "g-"));
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["-c", "user.email=x@x", "-c", "user.name=x", "commit", "-q", "--allow-empty", "-m", "i"]);
  git(repo, ["branch", "a"]);
  const exit = git(repo, ["branch", ...args.split(" ")]).exitCode;
  const has = (b: string) => git(repo, ["show-ref", "-q", "--verify", `refs/heads/${b}`]).exitCode === 0;
  return exit === 0 && has("b") && !has("a");
}

describe("F2: the parser stores a rename exactly when git renames", () => {
  test("every spelling: the parser agrees with git 2.54's recorded answer", () => {
    const wrong = SPELLINGS.filter(([args, renames]) => (parsed(args).join() === "a:b") !== renames || (!renames && parsed(args).length > 0));
    expect(wrong).toEqual([]);
  });

  test.skipIf(gitVersion < 2054)("every spelling: real git agrees with the recorded answer", () => {
    const wrong = SPELLINGS.filter(([args, renames]) => gitRenamed(args) !== renames);
    expect(wrong).toEqual([]);
  }, 60_000);
});
