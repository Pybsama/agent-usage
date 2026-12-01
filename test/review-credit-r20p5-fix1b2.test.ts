// Round-20 P5 fix round 1 batch 2: the rename walk and the rename parse (markers v41).
//
// F1. The walk tracks the reviewed branch's current name through the launch
//     session's renames in time order: `foo→tmp`, `tmp→foo`, `foo→MEADOW-1-foo`
//     ended at `tmp` because a cycle guard stopped the chain.
// F2. `git branch` options are parsed: an option's value is no branch name, a
//     move combined with copy/delete/list stores nothing, `-mf` is a move.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ledgerModule from "../src/pipeline-ledger";
import { buildPipelineLedger, type LedgerEvent } from "../src/pipeline-ledger";
import { PIPELINE_MARKERS_VERSION, newPipelineScanState, pipelineEventsFromEntry, type PipelineEvent } from "../src/pipeline-markers";
import { SqliteStore } from "../src/store";

const API = "example-org/meadow-api";
const API_DIR = "/Users/rune/source/acme/meadow-api";
const ctx = { sourceFile: "main", isProjectRoot: (p: string) => p === API_DIR, fallbackProject: API_DIR, host: "h" };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-r20p5-fix1b2-"));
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
/** The `<old>:<new>` of every rename one command stores. */
const renamesOf = (command: string) =>
  extractAll([use("tb", "2026-11-16T11:00:00.000Z", "Bash", { command })])
    .filter((e) => e.kind === "branch-rename")
    .map((e) => e.repo!.split(" ")[0]);

function reviewedOf(events: PipelineEvent[], merges: { pr: number; head: string; at: string }[]): number[] {
  const store = new SqliteStore(join(dir, "s.db"), { host: "macpro" });
  try {
    const pipe = (over: Partial<PipelineEvent> & { uuid: string; kind: PipelineEvent["kind"] }) =>
      store.upsertPipelineEvent({
        host: "macpro", sessionId: "s1", toolUseId: "", seq: 0, timestamp: "2026-11-20T12:00:00.000Z",
        project: API_DIR, prNumber: null, repo: null, quote: "q", markersVersion: PIPELINE_MARKERS_VERSION, ...over,
      });
    for (const { pr, head, at } of merges) {
      pipe({ uuid: `m${pr}`, kind: "merge-cmd", toolUseId: `tm${pr}`, prNumber: pr, repo: API, timestamp: at, quote: `gh pr merge ${pr} -R ${API}` });
      pipe({ uuid: `ok${pr}`, kind: "merge-ok", toolUseId: `tm${pr}`, prNumber: pr, repo: API, timestamp: at });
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
    return buildPipelineLedger(store.pipelineLedgerInput("2026-11-01T00:00:00.000Z", { repoPaths: { "example-org/meadow-api": "/Users/rune/source/acme/meadow-api", "example-org/meadow-web": "/Users/rune/source/acme/meadow-web" } }))
      .merges.filter((m) => m.reviewed)
      .map((m) => m.prNumber!)
      .sort((a, b) => a - b);
  } finally {
    store.close();
  }
}

describe("F1: the walk follows the reviewed branch's current name", () => {
  const ev = (timestamp: string, repo: string): LedgerEvent =>
    ({ sessionId: "s1", timestamp, repo, uuid: timestamp, toolUseId: "", seq: 0, prNumber: null, quote: "", project: "p" }) as LedgerEvent;
  const at = Date.parse("2026-11-16T11:16:00.000Z");
  // Read off the namespace; a name and the time it started carrying it.
  const walk = (branch: string, renames: LedgerEvent[]) =>
    (ledgerModule.renamedBranches(branch, "s1", at, renames) as unknown as ({ name: string; since: number } | string)[]).map((x) =>
      typeof x === "string" ? x : x.name,
    );

  test("renamed away and back, then on: every name in order, the last is the current one", () => {
    const renames = [ev("2026-11-16T11:20:00.000Z", "foo:tmp"), ev("2026-11-16T11:21:00.000Z", "tmp:foo"), ev("2026-11-16T11:22:00.000Z", "foo:MEADOW-1-foo")];
    expect(walk("foo", renames)).toEqual(["tmp", "foo", "MEADOW-1-foo"]);
    // Given out of time order, the walk still reads them in time order.
    expect(walk("foo", [...renames].reverse())).toEqual(["tmp", "foo", "MEADOW-1-foo"]);
  });

  test("each name carries the time it started", () => {
    const steps = ledgerModule.renamedBranches("a", "s1", at, [ev("2026-11-16T11:30:00.000Z", "a:b"), ev("2026-11-16T11:40:00.000Z", "b:c")]);
    expect(steps).toEqual([
      { name: "b", since: Date.parse("2026-11-16T11:30:00.000Z") },
      { name: "c", since: Date.parse("2026-11-16T11:40:00.000Z") },
    ]);
  });

  test("a recreated old name renamed again is another branch: the reviewed one stays where it went", () => {
    expect(walk("old", [ev("2026-11-16T11:20:00.000Z", "old:A"), ev("2026-11-16T11:25:00.000Z", "old:B")])).toEqual(["A"]);
    // ...and a rename of an unrelated branch in between moves nothing.
    expect(walk("a", [ev("2026-11-16T11:20:00.000Z", "x:a"), ev("2026-11-16T11:25:00.000Z", "a:b")])).toEqual(["b"]);
  });

  test("end to end: reviewed as foo, renamed foo→tmp→foo→MEADOW-1-foo, the PR on that head is reviewed", () => {
    const events = extractAll([
      use("tl", "2026-11-16T11:16:31.000Z", "Agent", { subagent_type: "code-reviewer", prompt: `Review target: ${API}@foo\n\nReview it.` }),
      use("r1", "2026-11-16T11:20:00.000Z", "Bash", { command: "git branch -m foo tmp" }),
      ok("r1", "2026-11-16T11:20:01.000Z"),
      use("r2", "2026-11-16T11:21:00.000Z", "Bash", { command: "git branch -m tmp foo" }),
      ok("r2", "2026-11-16T11:21:01.000Z"),
      use("r3", "2026-11-16T11:22:00.000Z", "Bash", { command: "git branch -m foo MEADOW-1-foo" }),
      ok("r3", "2026-11-16T11:22:01.000Z"),
    ]);
    expect(reviewedOf(events, [{ pr: 9, head: "MEADOW-1-foo", at: "2026-11-17T09:00:00.000Z" }])).toEqual([9]);
  });
});

describe("F2: git branch options are parsed", () => {
  test("an option's value is not a branch name", () => {
    for (const c of [
      // One name: the option's value was read as the old name (`origin/x:a`).
      "git branch --set-upstream-to origin/x -m a",
      "git branch -u origin/x -m a",
      "git branch -m --format x a",
      "git branch --set-upstream-to origin/x -m a b",
      "git branch -u origin/x -m a b",
      "git branch -m --contains main a b",
      "git branch -m --points-at main a b",
    ]) {
      expect([c, renamesOf(c)]).toEqual([c, []]);
    }
    // A value option that git allows beside a move: its value is skipped.
    for (const c of ["git branch -m --format x a b", "git branch -m --sort refname a b", "git branch -m --sort=refname a b"]) {
      expect([c, renamesOf(c)]).toEqual([c, ["a:b"]]);
    }
  });

  test("a move combined with copy, delete or list stores nothing", () => {
    for (const c of [
      "git branch -m -C a b",
      "git branch --copy -m a b",
      "git branch --delete -m a b",
      "git branch -d -m a b",
      "git branch -m -l a b",
      "git branch -m --list a b",
      "git branch -mc a b",
      "git branch -m --unset-upstream a b",
    ]) {
      expect([c, renamesOf(c)]).toEqual([c, []]);
    }
  });

  test("-m or -M bundled with f is a move", () => {
    for (const c of ["git branch -mf a b", "git branch -Mf a b", "git branch -fm a b", "git branch -fM a b"]) {
      expect([c, renamesOf(c)]).toEqual([c, ["a:b"]]);
    }
  });

  test("three names store nothing; a move git accepts with other flags stores old:new", () => {
    expect(renamesOf("git branch -m a b c")).toEqual([]);
    // git renames on these (probed on git 2.54): `--track` and `--color` take a
    // value only after `=`, so the next word stays a name.
    for (const c of ["git branch -m --track a b", "git branch -m --color=always a b", "git branch -m -- a b", "git branch --mov a b", "git branch -m a b -q"]) {
      expect([c, renamesOf(c)]).toEqual([c, ["a:b"]]);
    }
    // ...and `--track direct a b` is three names, which git refuses.
    expect(renamesOf("git branch -m --track direct a b")).toEqual([]);
    // A name after `--` that starts with a dash is one git refuses.
    expect(renamesOf("git branch -m -- -x b")).toEqual([]);
  });
});
