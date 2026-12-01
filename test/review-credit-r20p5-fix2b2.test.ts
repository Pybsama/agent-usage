// Round-20 P5 fix round 2 batch 2: the rename's repo key and repo match (markers v41).
//
// F1. A directory change the reader cannot resolve gave the entry's project as
//     the rename's key, not null: `cd ../meadow-web && git branch -m …` in a
//     meadow-api session credited example-org/meadow-api #7. A literal relative
//     `cd` now resolves against where the shell stood; anything else is null.
// F2. The ledger matched a rename's key to the target by last path segment:
//     `/tmp/meadow-api` and RuneLind's own `meadow-api` checkout credited
//     example-org/meadow-api #7. Only the exact canonical repo follows now.
// F3. The store walked renames with no repo filter, so a same-named rename in
//     another repo derailed its walk and it loaded no head for the ledger's
//     chain end. Both now walk through `targetRenameChain`.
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
const REPO_PATHS = { [API]: API_DIR, "example-org/meadow-web": WEB_DIR };
const known = (p: string) => p === API_DIR || p === WEB_DIR;
const ctx = { sourceFile: "main", isProjectRoot: known, isKnownRepo: known, fallbackProject: API_DIR, host: "h" };

const T_LAUNCH = "2026-11-16T11:16:31.000Z";
const T_MERGE = "2026-11-17T09:00:00.000Z";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-r20p5-fix2b2-"));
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
const review = (branch: string) =>
  use("tl", T_LAUNCH, "Agent", { subagent_type: "code-reviewer", prompt: `Review target: ${API}@${branch}\n\nReview the branch.` });
const extractAll = (entries: Entry[]): PipelineEvent[] => {
  const state = newPipelineScanState();
  return entries.flatMap((e) => pipelineEventsFromEntry(e, ctx, state));
};
/** The repo key the one rename in `command` is stored under, or null when it has none. */
const keyOf = (command: string): string | null => {
  const e = extractAll([use("tb", "2026-11-16T11:30:00.000Z", "Bash", { command })]).find((x) => x.kind === "branch-rename");
  if (!e) throw new Error(`no rename in ${command}`);
  const space = e.repo!.indexOf(" ");
  return space < 0 ? null : e.repo!.slice(space + 1);
};

/** The PRs the ledger reads reviewed, from a store holding these events and merges. */
function reviewedOf(events: PipelineEvent[], merges: { pr: number; head: string }[]): number[] {
  const store = new SqliteStore(join(dir, `s${Math.random().toString(36).slice(2)}.db`), { host: "macpro" });
  try {
    for (const { pr, head } of merges) {
      const base = { host: "macpro", sessionId: "s1", seq: 0, timestamp: T_MERGE, project: API_DIR, prNumber: pr, repo: API, quote: "q", markersVersion: PIPELINE_MARKERS_VERSION };
      store.upsertPipelineEvent({ ...base, uuid: `m${pr}`, kind: "merge-cmd", toolUseId: `tm${pr}`, quote: `gh pr merge ${pr} -R ${API}` });
      store.upsertPipelineEvent({ ...base, uuid: `ok${pr}`, kind: "merge-ok", toolUseId: `tm${pr}` });
      store.upsertPrHeadRef({ repo: API, prNumber: pr, headRef: head, mergedAt: T_MERGE.replace(/\.\d+Z$/, "Z") });
    }
    for (const e of events) store.upsertPipelineEvent({ ...e, host: "macpro" });
    for (const l of events.filter((e) => e.kind === "review-launch")) {
      store.upsertLink({ toolUseId: l.toolUseId, agentId: `ag_${l.toolUseId}` });
      store.upsertReviewRun({
        agentId: `ag_${l.toolUseId}`, sessionId: l.sessionId, timestamp: l.timestamp, findingsCount: 1,
        empirical: true, verdictQuote: "Verdict: 1 findings", source: "handback", markersVersion: PIPELINE_MARKERS_VERSION,
      });
    }
    return buildPipelineLedger(store.pipelineLedgerInput("2026-11-01T00:00:00.000Z", { repoPaths: REPO_PATHS }))
      .merges.filter((m) => m.reviewed)
      .map((m) => m.prNumber!)
      .sort((a, b) => a - b);
  } finally {
    store.close();
  }
}

/** A launch of `@feat-a`, then ONE ran rename `feat-a → MEADOW-1-feat` stored under `key` (null: none). */
function renamedUnder(key: string | null): PipelineEvent[] {
  const [launch] = extractAll([review("feat-a")]).filter((e) => e.kind === "review-launch");
  const base = { host: "macpro", sessionId: "s1", toolUseId: "tr", seq: 0, timestamp: "2026-11-16T11:30:00.000Z", project: API_DIR, prNumber: null, quote: "q", markersVersion: PIPELINE_MARKERS_VERSION };
  return [
    launch!,
    { ...base, uuid: "rn", kind: "branch-rename", repo: `feat-a:MEADOW-1-feat${key ? ` ${key}` : ""}` },
    { ...base, uuid: "rk", kind: "branch-rename-ok", repo: null },
  ] as PipelineEvent[];
}

describe("F1: a directory change the reader cannot resolve leaves the rename's repo unread", () => {
  test("a literal relative cd resolves against the shell's directory (the probe's two commands)", () => {
    expect(keyOf("cd ../meadow-web && git branch -m feat-a feat-b")).toBe(WEB_DIR);
    expect(keyOf("cd ../meadow-web && git -C src branch -m feat-a feat-b")).toBe(WEB_DIR);
    // ...and against an earlier cd, and from a subdirectory back into the repo.
    expect(keyOf(`cd ${WEB_DIR} && cd ../meadow-api && git branch -m feat-a feat-b`)).toBe(API_DIR);
    expect(keyOf("cd src && git branch -m feat-a feat-b")).toBe(API_DIR);
    // An unquoted `~/…` expands against the entry's home; bash leaves a quoted one alone.
    expect(keyOf("cd ~/source/acme/meadow-web && git branch -m feat-a feat-b")).toBe(WEB_DIR);
    expect(keyOf('cd "~/source/acme/meadow-web" && git branch -m feat-a feat-b')).toBeNull();
  });

  test("the probe end to end: a rename cd'd into meadow-web does not credit meadow-api #7", () => {
    const events = extractAll([review("feat-a"), use("tr", "2026-11-16T11:30:00.000Z", "Bash", { command: "cd ../meadow-web && git branch -m feat-a MEADOW-1-feat" }), ok("tr", "2026-11-16T11:30:01.000Z")]);
    expect(reviewedOf(events, [{ pr: 7, head: "MEADOW-1-feat" }])).toEqual([]);
  });

  test("pushd, popd, cd -, cd $VAR, a bare cd, a nested cd, builtin cd and eval: the key is null, never the project", () => {
    for (const c of [
      "pushd ../meadow-web && git branch -m feat-a feat-b",
      "pushd ../meadow-web >/dev/null; popd; git branch -m feat-a feat-b",
      "cd - && git branch -m feat-a feat-b",
      'cd "$WEB" && git branch -m feat-a feat-b',
      "cd && git branch -m feat-a feat-b",
      "(cd ../meadow-web && git branch -m feat-a feat-b)",
      "{ cd ../meadow-web; } && git branch -m feat-a feat-b",
      "builtin cd ../meadow-web && git branch -m feat-a feat-b",
      'eval "cd ../meadow-web" && git branch -m feat-a feat-b',
      "cd -P ../meadow-web && git branch -m feat-a feat-b",
    ]) {
      expect([c, keyOf(c)]).toEqual([c, null]);
    }
    // No directory change at all is the entry's project, as before.
    expect(keyOf("git branch -m feat-a feat-b")).toBe(API_DIR);
  });

  test("opencode: a workdir in no repo this host knows keys as its path, not the project; the cwd, a known repo and a relative cd from it are read", () => {
    const oc = (workdir: string, command: string) => {
      const path = join(dir, `oc${Math.random().toString(36).slice(2)}.db`);
      const db = new Database(path, { create: true });
      db.exec(`CREATE TABLE session (id text PRIMARY KEY, parent_id text, directory text, title text, time_created int);
               CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created int, time_updated int, data text);
               CREATE TABLE part (id text PRIMARY KEY, message_id text, session_id text, time_created int, time_updated int, data text);`);
      const t = Date.parse("2026-11-16T11:30:00.000Z");
      db.query("INSERT INTO session VALUES ('s1', NULL, ?, 't', 0)").run(API_DIR);
      db.query("INSERT INTO message VALUES ('msg_0', 's1', ?, ?, ?)").run(t, t + 500, JSON.stringify({ role: "assistant", path: { cwd: API_DIR, root: API_DIR }, time: { created: t } }));
      const state = { status: "completed", input: { command, workdir }, output: "", metadata: { output: "", exit: 0, truncated: false }, title: command, time: { start: t, end: t + 30 } };
      db.query("INSERT INTO part VALUES ('prt_0', 'msg_0', 's1', ?, ?, ?)").run(t, t + 500, JSON.stringify({ type: "tool", tool: "bash", callID: "toolu_0", state }));
      db.close();
      const e = readOpencodePipeline(path, { host: "macpro", isProjectRoot: known, isKnownRepo: known }).events.find((x) => x.kind === "branch-rename");
      const space = e!.repo!.indexOf(" ");
      return space < 0 ? null : e!.repo!.slice(space + 1);
    };
    expect(oc("/tmp/meadow-api", "git branch -m feat-a feat-b")).toBe("/tmp/meadow-api");
    // #3626's shape: a sibling checkout this host does not know.
    expect(oc(`${API_DIR}-a1-telling`, "git branch -m feat-a feat-b")).toBe(`${API_DIR}-a1-telling`);
    expect(oc(API_DIR, "git branch -m feat-a feat-b")).toBe(API_DIR);
    expect(oc(`${API_DIR}/src`, "git branch -m feat-a feat-b")).toBe(API_DIR);
    expect(oc(WEB_DIR, "git branch -m feat-a feat-b")).toBe(WEB_DIR);
    expect(oc(API_DIR, "cd ../meadow-web && git branch -m feat-a feat-b")).toBe(WEB_DIR);
    expect(oc(API_DIR, "pushd ../meadow-web && git branch -m feat-a feat-b")).toBeNull();
  });
});

describe("F2: a rename follows only into the target's exact canonical repo", () => {
  test("another owner's checkout of the same name, and /tmp/meadow-api, do not credit example-org/meadow-api #7", () => {
    expect(reviewedOf(renamedUnder("/Users/rune/source/private/meadow-api"), [{ pr: 7, head: "MEADOW-1-feat" }])).toEqual([]);
    expect(reviewedOf(renamedUnder("/tmp/meadow-api"), [{ pr: 7, head: "MEADOW-1-feat" }])).toEqual([]);
    expect(reviewedOf(renamedUnder("meadow-api"), [{ pr: 7, head: "MEADOW-1-feat" }])).toEqual([]);
  });

  test("the checkout itself, its -claude and -a1-telling siblings (#3626's keys) and its -wt- worktree credit #7", () => {
    for (const key of [API_DIR, `${API_DIR}-claude`, `${API_DIR}-a1-telling`, `${API_DIR}-wt-r20`]) {
      expect([key, reviewedOf(renamedUnder(key), [{ pr: 7, head: "MEADOW-1-feat" }])]).toEqual([key, [7]]);
    }
  });
});

describe("F3: the store walks renames through the ledger's repo filter", () => {
  test("a same-named rename in meadow-web does not derail the store: PR 9 on MEADOW-1-foo is reviewed", () => {
    const events = extractAll([
      review("foo"),
      use("r1", "2026-11-16T11:20:00.000Z", "Bash", { command: `git -C ${WEB_DIR} branch -m foo tmp` }),
      ok("r1", "2026-11-16T11:20:01.000Z"),
      use("r2", "2026-11-16T11:22:00.000Z", "Bash", { command: "git branch -m foo MEADOW-1-foo" }),
      ok("r2", "2026-11-16T11:22:01.000Z"),
    ]);
    expect(reviewedOf(events, [{ pr: 9, head: "MEADOW-1-foo" }])).toEqual([9]);
  });
});
