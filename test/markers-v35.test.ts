/**
 * Markers v35 (round-15 P3; rulings D6, D8, N4 revised, E5; issues #262,
 * #267, #254): a launch is a review by reviewer agent type or the verify
 * template's opener, dated for Claude (the frozen v34 classifier before
 * `CLAUDE_REVIEWER_TYPE_CUTOFF`) and with opencode's dated `general`
 * exception; an opencode bash part's `workdir` is where its shell starts,
 * compared by repo; a nested checkout keys its own compositions; and a
 * composition keyed to its cwd moves to the PR that landed with its subject.
 * Every date is pinned to its constant, never to a literal.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configKnownRepos } from "../src/config";
import { opencodeKnownRepoTest, readOpencodePipeline } from "../src/opencode-pipeline";
import {
  buildConfirmIndex,
  buildPipelineLedger,
  exportRepoResolver,
  LANDED_MOVE_REACH_AFTER_MS,
  LANDED_MOVE_REACH_BEFORE_MS,
  landedPrIndex,
  type LedgerConfirm,
  type LedgerExportedMerge,
} from "../src/pipeline-ledger";
import {
  CLAUDE_REVIEWER_TYPE_CUTOFF,
  hasRealTargetLine,
  isReviewLaunch,
  isReviewerTranscriptHead,
  OPENCODE_GENERAL_REVIEW_CUTOFF,
  PIPELINE_MARKERS_VERSION,
  subagentMeta,
  type PipelineEvent,
} from "../src/pipeline-markers";
import type { IsProjectRoot } from "../src/project";
import { SqliteStore } from "../src/store";

const ROOTS: IsProjectRoot = (p) => p === "/repo/app" || p === "/repo/other" || p === "/repo/app/nested";
const OC_CUT = Date.parse(OPENCODE_GENERAL_REVIEW_CUTOFF);
const CL_CUT = Date.parse(CLAUDE_REVIEWER_TYPE_CUTOFF);
const iso = (ms: number) => new Date(ms).toISOString();
const TARGETED = "Review target: https://github.com/acme/app/pull/41\n\nCheck the store and report.";
const ROLE = "You are an adversarial code reviewer. Review PR #41 in acme/app.";
const VERIFY = "Review target: acme/app#41\n\nAdversarial verify of P3 fix round 1 on acme/app #41.";

let dir: string;
let ocPath: string;
let db: Database;
let n = 0;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-markers-v35-"));
  ocPath = join(dir, "opencode.db");
  db = new Database(ocPath, { create: true });
  db.exec(`CREATE TABLE session (id text PRIMARY KEY, parent_id text, directory text, title text, time_created int);
           CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created int, time_updated int, data text);
           CREATE TABLE part (id text PRIMARY KEY, message_id text, session_id text,
                              time_created int, time_updated int, data text);`);
  db.query("INSERT INTO session VALUES (?, ?, ?, ?, ?)").run("ses_root", null, "/repo/app", "root", 0);
  n = 0;
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function part(at: number, data: Record<string, unknown>, cwd: string): string {
  n++;
  const msg = `msg_${String(n).padStart(4, "0")}`;
  const id = `prt_${String(n).padStart(4, "0")}`;
  db.query("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
    msg,
    "ses_root",
    at,
    at + 1000,
    JSON.stringify({ role: "assistant", path: { cwd, root: cwd }, time: { created: at } }),
  );
  db.query("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)").run(id, msg, "ses_root", at, at + 1000, JSON.stringify(data));
  return id;
}

const bash = (at: number, command: string, opts: { cwd?: string; workdir?: string; output?: string } = {}) =>
  part(
    at,
    {
      type: "tool",
      tool: "bash",
      callID: `toolu_${at}`,
      state: {
        status: "completed",
        input: { command, ...(opts.workdir !== undefined ? { workdir: opts.workdir } : {}) },
        output: opts.output ?? "",
        metadata: { exit: 0 },
        time: { start: at, end: at + 2000 },
      },
    },
    opts.cwd ?? "/repo/app",
  );

const task = (at: number, subagentType: string, prompt: string) =>
  part(
    at,
    {
      type: "tool",
      tool: "task",
      callID: `toolu_task_${at}`,
      state: {
        status: "completed",
        input: { subagent_type: subagentType, prompt, description: "Review" },
        output: "<task_result>\nVerdict: 0 findings — ran bun test\n</task_result>",
        metadata: { sessionId: `ses_child_${at}` },
        time: { start: at, end: at + 60_000 },
      },
    },
    "/repo/app",
  );

const read = (opts: { isKnownRepo?: (p: string) => boolean } = {}) =>
  readOpencodePipeline(ocPath, { host: "macpro", isProjectRoot: ROOTS, ...opts });
const launches = (events: PipelineEvent[]) => events.filter((e) => e.kind === "review-launch").map((e) => e.toolUseId);
const composed = (events: PipelineEvent[]) =>
  events.filter((e) => e.kind === "squash-composed").map((e) => [e.prNumber, e.repo]);
const merged = (events: PipelineEvent[]) => events.filter((e) => e.kind === "merge-cmd").map((e) => [e.prNumber, e.repo]);

test("markers v35; the opencode cut-off is the one the brief set", () => {
  expect(PIPELINE_MARKERS_VERSION).toBeGreaterThanOrEqual(35);
  expect(OPENCODE_GENERAL_REVIEW_CUTOFF).toBe("2026-10-20T06:00:00.000Z");
  // The Claude cut-off is measured, not ruled: the first reviewer-typed launch
  // in the corpus. Before the opencode one, and a parseable instant.
  expect(Number.isNaN(CL_CUT)).toBe(false);
  expect(CL_CUT).toBeLessThan(OC_CUT);
});

describe("D6 for Claude, dated by CLAUDE_REVIEWER_TYPE_CUTOFF (N4 revised)", () => {
  const before = { at: iso(CL_CUT - 1) };
  const at = { at: CLAUDE_REVIEWER_TYPE_CUTOFF };

  test("a role-shaped brief to a general type: a review before the cut-off, none from it on", () => {
    expect(isReviewLaunch("general-purpose", ROLE, before)).toBe(true);
    expect(isReviewLaunch("general-purpose", ROLE, at)).toBe(false);
    expect(isReviewLaunch("general-purpose", ROLE, { at: iso(CL_CUT + 86_400_000) })).toBe(false);
  });

  test("a launch with no or a bad timestamp reads as after the cut-off", () => {
    expect(isReviewLaunch("general-purpose", ROLE)).toBe(false);
    expect(isReviewLaunch("general-purpose", ROLE, { at: "not a date" })).toBe(false);
  });

  test("on both sides: a reviewer type always, an implementer never, the template opener to any other type", () => {
    for (const when of [before, at]) {
      expect(isReviewLaunch("opus-finder", "Check the store.", when)).toBe(true);
      expect(isReviewLaunch("code-reviewer", "Check the store.", when)).toBe(true);
      expect(isReviewLaunch("opus-implementer", VERIFY, when)).toBe(false);
      expect(isReviewLaunch("general-purpose", VERIFY, when)).toBe(true);
    }
  });

  test("the run side reads the head's timestamp and the meta file's type", () => {
    const head = (content: string, ts?: string) =>
      JSON.stringify({ type: "user", ...(ts ? { timestamp: ts } : {}), message: { role: "user", content } });
    expect(isReviewerTranscriptHead(head(ROLE, before.at))).toBe(true);
    expect(isReviewerTranscriptHead(head(ROLE, at.at))).toBe(false);
    expect(isReviewerTranscriptHead(head(ROLE, at.at), "general-purpose")).toBe(false);
    expect(isReviewerTranscriptHead(head("Check the store.", at.at), "opus-finder")).toBe(true);
    expect(isReviewerTranscriptHead(head(VERIFY, at.at), "opus-implementer")).toBe(false);
  });

  test("the agent type comes from the transcript's meta file", () => {
    const t = join(dir, "agent-a1.jsonl");
    writeFileSync(t, "");
    expect(subagentMeta(t).agentType).toBeUndefined();
    writeFileSync(join(dir, "agent-a1.meta.json"), JSON.stringify({ agentType: "opus-implementer" }));
    expect(subagentMeta(t).agentType).toBe("opus-implementer");
  });
});

describe("D8: opencode's `general` launch with a real target line, before its cut-off", () => {
  test("before the cut-off it is a review launch, linked and run", () => {
    const id = task(OC_CUT - 3_600_000, "general", TARGETED);
    const { events, links, runs } = read();
    expect(launches(events)).toEqual([id]);
    expect(links.map((l) => [l.toolUseId, l.agentType])).toEqual([[id, "general"]]);
    expect(runs.map((r) => r.findingsCount)).toEqual([0]);
  });

  test("from the cut-off on it is none; a reviewer type still is", () => {
    task(OC_CUT, "general", TARGETED);
    const typed = task(OC_CUT + 1000, "code-reviewer", "Check PR #41.");
    expect(launches(read().events)).toEqual([typed]);
  });

  test("only `general`, only with the target line; no opencode launch reads the v34 rules", () => {
    // Before BOTH cut-offs: a Claude launch this early would read the frozen
    // classifier and count the role brief; an opencode one does not.
    const early = CL_CUT - 86_400_000;
    task(early, "explore", TARGETED);
    task(early + 1000, "general", ROLE);
    task(early + 2000, "general-purpose", TARGETED);
    expect(read()).toEqual({ events: [], runs: [], links: [] });
    expect(isReviewLaunch("general", ROLE, { at: iso(early) })).toBe(true);
  });

  test("the Claude side never reads the exception", () => {
    const when = { at: iso(OC_CUT - 3_600_000) };
    expect(isReviewLaunch("general", TARGETED, when)).toBe(false);
    expect(isReviewLaunch("general", TARGETED, { ...when, opencode: true })).toBe(true);
    expect(isReviewLaunch("opus-implementer", TARGETED, { ...when, opencode: true })).toBe(false);
  });

  test("a real target is a PR URL, owner/repo#N, <repo> #N or owner/repo@branch", () => {
    for (const ref of ["https://github.com/a/b/pull/3", "a/b#3", "muninn #3", "**muninn #3**", "a/b@fix-x"]) {
      expect(hasRealTargetLine(`Review target: ${ref}\n\nGo.`)).toBe(true);
    }
    for (const ref of ["none", "", "<PR URL>", "TBD", "the local branch", "#3"]) {
      expect(hasRealTargetLine(`Review target: ${ref}\n\nGo.`)).toBe(false);
    }
    // The line must lead the brief: quoted or after prose, it is not this brief's.
    expect(hasRealTargetLine("Context first.\n\nReview target: a/b#3")).toBe(false);
  });

  test("<repo> #N needs a repo word, not any word before the number (fix round 1 batch 4)", () => {
    for (const ref of ["PR #285", "pr #285", "Issue #12", "the #3", "uncommitted #1", "**PR #285**", "av #3497", "42 #3"]) {
      expect(hasRealTargetLine(`Review target: ${ref}\n\nGo.`)).toBe(false);
    }
    for (const ref of ["claude-usage #285", "meadow-api #3550", "muninn #662"]) {
      expect(hasRealTargetLine(`Review target: ${ref}\n\nGo.`)).toBe(true);
    }
    // A later real line still makes the block real.
    expect(hasRealTargetLine("Review target: PR #285\nReview target: muninn #3\n\nGo.")).toBe(true);
  });

  test("emphasis and a sentence period around the word are not part of it (fix round 2)", () => {
    for (const ref of ["__PR__ #285", "_the_ #3", "PR. #285", "No. #3", "Nr. #3", "*pr* #285", "**Issue.** #12"]) {
      expect(hasRealTargetLine(`Review target: ${ref}\n\nGo.`)).toBe(false);
    }
    for (const ref of ["**muninn** #662", "`muninn` #662", "__muninn__ #662", "muninn #662", "meadow-api #3550", "foo.js #4", "my_repo #5"]) {
      expect(hasRealTargetLine(`Review target: ${ref}\n\nGo.`)).toBe(true);
    }
    // ...so before the cut-off, an opencode `general` launch naming only `Nr. #3497` is no review.
    const at = iso(OC_CUT - 60_000);
    expect(isReviewLaunch("general", "Review target: Nr. #3497\n\nSjekk endringen.", { at, opencode: true })).toBe(false);
    expect(isReviewLaunch("general", "Review target: meadow-api #3497\n\nSjekk endringen.", { at, opencode: true })).toBe(true);
  });
});

describe("`workdir` is where the call's shell starts, compared by repo", () => {
  const T = OC_CUT - 4 * 86_400_000;
  const COMPOSE_12 = "pbcopy <<'EOF'\nFix the thing (#12)\n\nBody.\nEOF";
  // A workdir keys only through `isKnownRepo` (fix round 1), so these name the checkouts.
  const KNOWN = opencodeKnownRepoTest(new Set(["/repo/app", "/repo/other", "/repo/app/nested"]), []);
  const readW = (isProjectRoot: IsProjectRoot = ROOTS) =>
    readOpencodePipeline(ocPath, { host: "macpro", isProjectRoot, isKnownRepo: KNOWN });

  test("the project-root test never keys a workdir: the laptop and the mini agree", () => {
    // `/repo/git-only` has a `.git` on the laptop and is in no config and no confirmation.
    const laptop: IsProjectRoot = (p) => ROOTS(p) || p === "/repo/git-only";
    const mini: IsProjectRoot = (p) => p === "/repo/app";
    bash(T, "gh pr merge 51 --squash", { workdir: "/repo/git-only", output: "merged" });
    bash(T + 1000, "gh pr merge 52 --squash", { workdir: "/repo/other/src", output: "merged" });
    bash(T + 2000, "cd nested && gh pr merge 53 --squash", { workdir: "/repo/app", output: "merged" });
    const expected = [
      [51, "/repo/app"],
      [52, "/repo/other"],
      [53, "/repo/app/nested"],
    ];
    expect(merged(readW(laptop).events)).toEqual(expected);
    expect(merged(readW(mini).events)).toEqual(expected);
  });

  test("a `gh pr view` in another checkout's workdir keys the later composition there", () => {
    bash(T, "gh pr view 12 --json state", { workdir: "/repo/other" });
    bash(T + 60_000, COMPOSE_12);
    expect(composed(readW().events)).toEqual([[12, "/repo/other"]]);
  });

  test("...and without it the composition keeps the cwd", () => {
    bash(T, "gh pr view 12 --json state");
    bash(T + 60_000, COMPOSE_12);
    expect(composed(readW().events)).toEqual([[12, "/repo/app"]]);
  });

  test("a merge and a composition run in a workdir key to it; the cwd spelled any way is no `cd`", () => {
    bash(T, "gh pr merge 13 --squash", { workdir: "/repo/other", output: "merged" });
    bash(T + 1000, "pbcopy <<'EOF'\nOther (#14)\nEOF", { workdir: "/repo/other/" });
    // A compose whose workdir is the cwd, with a trailing slash or inside it,
    // still reads the earlier `-R` view, as with no workdir.
    bash(T + 2000, "gh pr view 15 -R acme/x");
    bash(T + 3000, "pbcopy <<'EOF'\nApp (#15)\nEOF", { workdir: "/repo/app/" });
    bash(T + 4000, "gh pr view 16 -R acme/x");
    bash(T + 5000, "pbcopy <<'EOF'\nApp (#16)\nEOF", { workdir: "/repo/app/src" });
    const { events } = readW();
    expect(merged(events)).toEqual([[13, "/repo/other"]]);
    expect(composed(events)).toEqual([
      [14, "/repo/other"],
      [15, "acme/x"],
      [16, "acme/x"],
    ]);
  });

  test("a relative `cd` resolves against the workdir", () => {
    bash(T, "cd ../other && gh pr merge 21 --squash", { workdir: "/repo/app/src", output: "merged" });
    bash(T + 1000, "cd ../.. && cd other && gh pr merge 22 --squash", { workdir: "/repo/app/src", output: "merged" });
    bash(T + 2000, "cd nested && gh pr merge 23 --squash", { workdir: "/repo/app", output: "merged" });
    expect(merged(readW().events)).toEqual([
      [21, "/repo/app"],
      [22, "/repo/other"],
      [23, "/repo/app/nested"],
    ]);
  });

  test("a relative `cd` without a workdir, or after an unexpandable `~`, is refused", () => {
    bash(T, "cd ../other && gh pr merge 31 --squash", { output: "merged" });
    bash(T + 1000, "cd ~bob && cd other && gh pr merge 32 --squash", { workdir: "/repo/other", output: "merged" });
    expect(merged(readW().events)).toEqual([
      [31, "/repo/app"],
      [32, "/repo/app"],
    ]);
  });

  test("the workdir itself is never the key: an unknown directory keys nothing, a subdirectory keys its repo", () => {
    bash(T, "gh pr merge 41 --squash", { workdir: "/scratch/random", output: "merged" });
    bash(T + 1000, "gh pr merge 42 --squash", { workdir: "/repo/other/src/deep", output: "merged" });
    expect(merged(readW().events)).toEqual([
      [41, "/repo/app"],
      [42, "/repo/other"],
    ]);
  });
});

describe("fix round 2: worktree folds and a relative `cd`'s provenance", () => {
  const T = OC_CUT - 4 * 86_400_000;
  const readK = (known: string[], isProjectRoot: IsProjectRoot) =>
    readOpencodePipeline(ocPath, { host: "macpro", isProjectRoot, isKnownRepo: opencodeKnownRepoTest(new Set(known), []) });

  test("a workdir in a sibling or `-worktrees/` worktree of a known checkout keys that checkout, on both hosts", () => {
    const laptop: IsProjectRoot = (p) =>
      ROOTS(p) || p === "/repo/other-wt-r10" || p === "/repo/other-worktrees/x" || p === "/repo/zzz-wt-1";
    const mini: IsProjectRoot = (p) => p === "/repo/app";
    bash(T, "gh pr merge 71 --squash", { workdir: "/repo/other-wt-r10", output: "merged" });
    bash(T + 1000, "gh pr merge 72 --squash", { workdir: "/repo/other-worktrees/x", output: "merged" });
    bash(T + 2000, "gh pr merge 73 --squash", { workdir: "/repo/other-wt-r10/src", output: "merged" });
    // A worktree of no known checkout, or of the cwd's own, keys nothing.
    bash(T + 3000, "gh pr merge 74 --squash", { workdir: "/repo/zzz-wt-1", output: "merged" });
    bash(T + 4000, "gh pr merge 75 --squash", { workdir: "/repo/app-wt-x", output: "merged" });
    const expected = [
      [71, "/repo/other"],
      [72, "/repo/other"],
      [73, "/repo/other"],
      [74, "/repo/app"],
      [75, "/repo/app"],
    ];
    expect(merged(readK(["/repo/app", "/repo/other"], laptop).events)).toEqual(expected);
    expect(merged(readK(["/repo/app", "/repo/other"], mini).events)).toEqual(expected);
  });

  test("a relative `cd` after an absolute one reads the project-root test, as that `cd` does", () => {
    bash(T, "cd /repo/other && gh pr merge 61 --squash", { workdir: "/repo/app", output: "merged" });
    bash(T + 1000, "cd /repo/other && cd src && gh pr merge 62 --squash", { workdir: "/repo/app", output: "merged" });
    expect(merged(readK([], ROOTS).events)).toEqual([
      [61, "/repo/other"],
      [62, "/repo/other"],
    ]);
  });
});

describe("#267: a nested checkout keys its own composition", () => {
  const T = OC_CUT - 4 * 86_400_000;

  test("a hint naming the parent repo does not override a nested checkout the config knows", () => {
    bash(T, "gh pr checks 77 -R acme/app", { cwd: "/repo/app/nested" });
    bash(T + 60_000, "pbcopy <<'EOF'\nJarvis fix (#77)\nEOF", { cwd: "/repo/app/nested" });
    const isKnownRepo = opencodeKnownRepoTest(new Set(["/repo/app/nested"]), []);
    expect(composed(read({ isKnownRepo }).events)).toEqual([[77, "/repo/app/nested"]]);
    // ...or the confirmations hold as a key.
    expect(composed(read({ isKnownRepo: opencodeKnownRepoTest(undefined, ["/repo/app/nested"]) }).events)).toEqual([
      [77, "/repo/app/nested"],
    ]);
  });

  test("...and a checkout neither names follows the hint, as before v35", () => {
    bash(T, "gh pr checks 77 -R acme/app", { cwd: "/repo/app/nested" });
    bash(T + 60_000, "pbcopy <<'EOF'\nJarvis fix (#77)\nEOF", { cwd: "/repo/app/nested" });
    expect(composed(read({ isKnownRepo: opencodeKnownRepoTest(undefined, []) }).events)).toEqual([[77, "acme/app"]]);
    expect(composed(read().events)).toEqual([[77, "acme/app"]]);
  });

  test("the default known-repo test: config checkouts and confirmation keys, nothing else", () => {
    const known = configKnownRepos({ repoPaths: { "acme/app": "/repo/app", "/repo/other": "acme/other" } } as never);
    expect([...known].sort()).toEqual(["/repo/app", "/repo/other"]);
    // `store.knownRepoKeys()` returns path keys only; a slug here is never one.
    const test = opencodeKnownRepoTest(known, ["/repo/third"]);
    expect(["/repo/app", "/repo/other", "/repo/third", "acme/slug", "/repo/app/nested"].map(test)).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
  });
});

describe("E5: a cwd-keyed composition moves to the PR that landed with its subject", () => {
  const API = "/acme/meadow-api";
  const SKH = "/acme/meadow-skattehendelser";
  const WEB = "/acme/meadow-web";
  const REPO_PATHS = { "example-org/meadow-api": API, "example-org/meadow-skattehendelser": SKH, "example-org/meadow-web": WEB };
  const SUBJECT = "8358 Fiks logging etter Spring Boot 4 (#125)";
  const COMPOSED_AT = Date.parse("2026-10-16T09:45:38.851Z");
  const x = (slug: string, subject = SUBJECT, mergedMs = COMPOSED_AT + 68_000): LedgerExportedMerge => ({
    slug,
    prNumber: 125,
    mergedAt: iso(mergedMs),
    sha: "abc125",
    subject,
    host: "macpro",
    listedAt: iso(mergedMs + 600_000),
  });

  function ledger(repo: string, exported: LedgerExportedMerge[]) {
    const path = join(dir, `s-${n++}.db`);
    const s = new SqliteStore(path, { host: "macpro" });
    try {
      s.upsertPipelineEvent({
        host: "macpro",
        sessionId: "ses_ebc5",
        uuid: "c125",
        toolUseId: "tu_c125",
        seq: 0,
        timestamp: iso(COMPOSED_AT),
        project: API,
        kind: "squash-composed",
        prNumber: 125,
        repo,
        quote: SUBJECT,
        markersVersion: PIPELINE_MARKERS_VERSION,
      });
      const l = buildPipelineLedger(
        s.pipelineLedgerInput("2026-10-13T00:00:00.000Z", { repoPaths: REPO_PATHS, exportedMerges: exported }),
      );
      return l.merges.map((m) => `${m.repo}#${m.prNumber} ${m.state}`).sort();
    } finally {
      s.close();
    }
  }

  test("meadow-skattehendelser #125, composed from meadow-api-claude, is that PR, merged", () => {
    expect(ledger(API, [x("example-org/meadow-skattehendelser")])).toEqual([`${SKH}#125 merged`]);
  });

  test("a subject one word off, two repos holding it, or a repo the command named: no move", () => {
    expect(ledger(API, [x("example-org/meadow-skattehendelser", "8358 Fiks logging etter Spring Boot 5 (#125)")])).toEqual([
      `${API}#125 composed-unconfirmed`,
      `${SKH}#125 landed-unledgered`,
    ]);
    expect(ledger(API, [x("example-org/meadow-skattehendelser"), x("example-org/meadow-web")])).toEqual([
      `${API}#125 composed-unconfirmed`,
      `${SKH}#125 landed-unledgered`,
      `${WEB}#125 landed-unledgered`,
    ]);
    expect(ledger("example-org/meadow-web", [x("example-org/meadow-skattehendelser")])).toEqual([
      `${SKH}#125 landed-unledgered`,
      `${WEB}#125 composed-unconfirmed`,
    ]);
  });

  test("case and whitespace are not words: a subject differing only there still moves", () => {
    expect(ledger(API, [x("example-org/meadow-skattehendelser", "8358  fiks Logging etter Spring Boot 4 (#125)")])).toEqual([
      `${SKH}#125 merged`,
    ]);
  });

  test("the landing must fall inside the reach window around the compose", () => {
    const skh = (ms: number) => [x("example-org/meadow-skattehendelser", SUBJECT, ms)];
    expect(ledger(API, skh(COMPOSED_AT + LANDED_MOVE_REACH_AFTER_MS))).toEqual([`${SKH}#125 merged`]);
    expect(ledger(API, skh(COMPOSED_AT - LANDED_MOVE_REACH_BEFORE_MS))).toEqual([`${SKH}#125 merged`]);
    expect(ledger(API, skh(COMPOSED_AT + LANDED_MOVE_REACH_AFTER_MS + 1000))).toEqual([
      `${API}#125 composed-unconfirmed`,
      `${SKH}#125 landed-unledgered`,
    ]);
    expect(ledger(API, skh(COMPOSED_AT - LANDED_MOVE_REACH_BEFORE_MS - 1000))).toEqual([
      `${API}#125 composed-unconfirmed`,
      `${SKH}#125 landed-unledgered`,
    ]);
  });
});

describe("E5 fix round 1 batch 2: export-dated landing, same-key fold, path-only targets", () => {
  const API = "/acme/meadow-api";
  const SKH = "/acme/meadow-skattehendelser";
  const SUBJECT = "8358 Fiks logging etter Spring Boot 4 (#125)";
  const COMPOSED_AT = Date.parse("2026-10-16T09:45:38.851Z");
  const DAY = 24 * 60 * 60_000;
  const compose = {
    host: "macpro",
    sessionId: "ses_ebc5",
    uuid: "c125",
    toolUseId: "tu_c125",
    seq: 0,
    timestamp: iso(COMPOSED_AT),
    project: API,
    kind: "squash-composed" as const,
    prNumber: 125,
    repo: API,
    quote: SUBJECT,
    markersVersion: PIPELINE_MARKERS_VERSION,
  };
  const x = (slug: string, mergedMs = COMPOSED_AT + 68_000): LedgerExportedMerge => ({
    slug,
    prNumber: 125,
    mergedAt: iso(mergedMs),
    sha: "abc125",
    subject: SUBJECT,
    host: "macpro",
    listedAt: iso(mergedMs + 600_000),
  });

  function ledger(o: {
    repoPaths: Record<string, string>;
    exported?: LedgerExportedMerge[];
    confirms?: { project: string; confirmedAt: number; sha?: string }[];
    events?: PipelineEvent[];
  }) {
    const path = join(dir, `s-${n++}.db`);
    const s = new SqliteStore(path, { host: "macpro" });
    try {
      for (const e of [compose, ...(o.events ?? [])]) s.upsertPipelineEvent(e);
      for (const c of o.confirms ?? []) {
        s.upsertMergeConfirm({
          project: c.project,
          prNumber: 125,
          sha: c.sha ?? "abc125",
          subject: SUBJECT,
          confirmedAt: iso(c.confirmedAt),
          source: "remote-gh",
        });
      }
      const l = buildPipelineLedger(
        s.pipelineLedgerInput("2026-10-13T00:00:00.000Z", { repoPaths: o.repoPaths, exportedMerges: o.exported ?? [] }),
      );
      return l.merges.map((m) => `${m.repo}#${m.prNumber} ${m.state}`).sort();
    } finally {
      s.close();
    }
  }
  const PATHS = { "example-org/meadow-api": API, "example-org/meadow-skattehendelser": SKH };

  test("a confirmation with no export mergedAt never moves the composition, whatever its stamp (fix round 2)", () => {
    // The stamp is only an upper bound: 30 days late, or a scan stamping a PR
    // that landed weeks before the compose, places the landing nowhere.
    for (const confirmedAt of [COMPOSED_AT + 600_000, COMPOSED_AT + 30 * DAY, COMPOSED_AT - LANDED_MOVE_REACH_BEFORE_MS - 1000]) {
      expect(ledger({ repoPaths: PATHS, confirms: [{ project: SKH, confirmedAt }] })).toEqual([`${API}#125 composed-unconfirmed`]);
    }
    // ...and the export's mergedAt, beside the same confirmation, still moves it.
    expect(
      ledger({
        repoPaths: PATHS,
        exported: [x("example-org/meadow-skattehendelser")],
        confirms: [{ project: SKH, confirmedAt: COMPOSED_AT + 30 * DAY }],
      }),
    ).toEqual([`${SKH}#125 merged`]);
  });

  test("the export's mergedAt, where it lists the PR, decides over the confirmation's stamp", () => {
    expect(
      ledger({
        repoPaths: PATHS,
        exported: [x("example-org/meadow-skattehendelser", COMPOSED_AT + LANDED_MOVE_REACH_AFTER_MS + 1000)],
        confirms: [{ project: SKH, confirmedAt: COMPOSED_AT + 600_000 }],
      }),
    ).toEqual([`${API}#125 composed-unconfirmed`, `${SKH}#125 landed-unledgered`]);
  });

  test("a moved composition folds into its session's merge command under the same key", () => {
    // Further from the compose than `reconcileRepos` folds across (20 min).
    const cmd: PipelineEvent = {
      ...compose,
      uuid: "m125",
      toolUseId: "tu_m125",
      timestamp: iso(COMPOSED_AT - 30 * 60_000),
      kind: "merge-cmd",
      repo: "example-org/meadow-skattehendelser",
      quote: "gh pr merge 125 -R example-org/meadow-skattehendelser --squash",
    };
    expect(ledger({ repoPaths: PATHS, exported: [x("example-org/meadow-skattehendelser")], events: [cmd] })).toEqual([
      `${SKH}#125 merged`,
    ]);
  });

  test("an export slug no path resolves joins the path confirmation holding the same merge commit", () => {
    // The slug's export row is held by the moved row too (fix round 1 batch
    // 4): `landedUnledgeredRows` resolves the slug as `landedPrIndex` does.
    const apiOnly = { "example-org/meadow-api": API };
    expect(
      ledger({
        repoPaths: apiOnly,
        exported: [x("example-org/meadow-skattehendelser")],
        confirms: [{ project: SKH, confirmedAt: COMPOSED_AT + 600_000 }],
      }),
    ).toEqual([`${SKH}#125 merged`]);
  });

  test("an export slug no path resolves is never a move target", () => {
    expect(ledger({ repoPaths: { "example-org/meadow-api": API }, exported: [x("example-org/meadow-skattehendelser")] })).toEqual([
      `${API}#125 composed-unconfirmed`,
      "example-org/meadow-skattehendelser#125 landed-unledgered",
    ]);
  });

  // Fix round 2 batch 3 (M15): the export's mergedAt attaches to a
  // confirmation under the SAME key the export's own landing is filed under.
  test("an export mergedAt outside the window moves nothing, though a confirmation of the PR is inside it", () => {
    const late = x("example-org/meadow-skattehendelser", COMPOSED_AT + 3 * DAY);
    // The unledgered row keeps `canon(slug)`: the sha join only holds it.
    const cases: [Record<string, string>, string][] = [
      [PATHS, SKH],
      [{ "example-org/meadow-api": API }, "example-org/meadow-skattehendelser"],
    ];
    for (const [repoPaths, reported] of cases) {
      expect(ledger({ repoPaths, exported: [late], confirms: [{ project: SKH, confirmedAt: COMPOSED_AT + 600_000 }] })).toEqual([
        `${API}#125 composed-unconfirmed`,
        `${reported}#125 landed-unledgered`,
      ]);
    }
  });

  test("an export mergedAt inside the window moves the composition, whichever key the confirmation uses", () => {
    const late = COMPOSED_AT + 30 * DAY;
    const cases: [Record<string, string>, { project: string; confirmedAt: number }[]][] = [
      [PATHS, [{ project: SKH, confirmedAt: late }]],
      [PATHS, [{ project: "example-org/meadow-skattehendelser", confirmedAt: late }]],
      // The slug reaches the path only through the confirmation's sha.
      [{ "example-org/meadow-api": API }, [{ project: SKH, confirmedAt: late }]],
    ];
    for (const [repoPaths, confirms] of cases) {
      expect(ledger({ repoPaths, exported: [x("example-org/meadow-skattehendelser")], confirms })).toEqual([`${SKH}#125 merged`]);
    }
  });
});

describe("M15: `landedPrIndex` keys an export's mergedAt as it files the export", () => {
  const SKH = "/acme/meadow-skattehendelser";
  const SLUG = "example-org/meadow-skattehendelser";
  const SUBJECT = "8358 Fiks logging etter Spring Boot 4 (#125)";
  const AT = Date.parse("2026-10-16T09:46:46.000Z");
  const DAY = 24 * 60 * 60_000;
  const ex = (sha = "abc125"): LedgerExportedMerge => ({
    slug: SLUG,
    prNumber: 125,
    mergedAt: iso(AT + 3 * DAY),
    sha,
    subject: SUBJECT,
    host: "macpro",
    listedAt: iso(AT + 4 * DAY),
  });
  const conf = (project: string, sha = "abc125"): LedgerConfirm => ({
    project,
    prNumber: 125,
    sha,
    subject: SUBJECT,
    confirmedAt: iso(AT + 600_000),
    source: "remote-gh",
  });
  const index = (confirms: LedgerConfirm[], exported: LedgerExportedMerge[], canon: (r: string) => string) =>
    (landedPrIndex(buildConfirmIndex(confirms, canon, []), exported, canon).get(`125\x1f${SUBJECT.toLowerCase()}`) ?? [])
      .map((l) => `${l.confirm.project} ${l.confirm.source} ${l.landedMs - AT} ${l.upperBoundOnly}`)
      .sort();
  const viaPaths = (r: string) => (r === SLUG ? SKH : r);
  const bare = (r: string) => r;
  const LATE = 3 * DAY;

  test("a slug export alone: filed under the slug's path, at its mergedAt", () => {
    expect(index([], [ex()], viaPaths)).toEqual([`${SKH} remote-gh ${LATE} false`]);
    expect(index([], [ex()], bare)).toEqual([`${SLUG} remote-gh ${LATE} false`]);
  });

  test("a path confirmation the slug resolves to only by sha takes the export's mergedAt", () => {
    expect(index([conf(SKH)], [ex()], bare)).toEqual([`${SKH} remote-gh ${LATE} false`, `${SKH} remote-gh ${LATE} false`]);
    expect(index([conf(SKH)], [ex()], viaPaths)).toEqual([`${SKH} remote-gh ${LATE} false`, `${SKH} remote-gh ${LATE} false`]);
  });

  test("a slug-keyed confirmation resolves as the export does, by path or by sha", () => {
    expect(index([conf(SLUG)], [ex()], viaPaths)).toEqual([`${SKH} remote-gh ${LATE} false`, `${SKH} remote-gh ${LATE} false`]);
    expect(index([conf(SLUG)], [ex()], bare)).toEqual([`${SLUG} remote-gh ${LATE} false`, `${SLUG} remote-gh ${LATE} false`]);
  });

  test("an export with no sha joins no path confirmation, so that one keeps its upper bound", () => {
    expect(index([conf(SKH)], [ex("")], bare)).toEqual([`${SKH} remote-gh 600000 true`, `${SLUG} remote-gh ${LATE} false`]);
  });
});

// Fix round 2 batch 4: pins for mutants earlier verify passes found surviving.
describe("pins: the target-word stoplist, entry by entry", () => {
  // A copy, not the source's set: dropping an entry there must fail here.
  const WORDS = [
    "a", "an", "the", "this", "that", "these", "those", "its", "my", "our", "your", "their",
    "pr", "prs", "pull", "mr", "issue", "issues", "ticket", "task", "jira", "item", "no", "nr", "number",
    "branch", "commit", "uncommitted", "repo", "repository", "head", "base",
    "fix", "round", "batch", "slice", "phase", "step", "plan", "pass", "finding", "findings", "comment",
    "review", "verify", "target", "see", "and", "or", "of", "in", "on", "at", "to", "for", "from", "with",
    "none", "tbd", "todo", "av", "og", "i", "fra", "til", "med", "sak",
  ];

  test.each(WORDS)("`%s #3` names no repo", (word) => {
    expect(hasRealTargetLine(`Review target: ${word} #3\n\nGo.`)).toBe(false);
    expect(hasRealTargetLine(`Review target: ${word.toUpperCase()} #3\n\nGo.`)).toBe(false);
  });

  test("the copy is the source's set", () => {
    const src = readFileSync(join(import.meta.dir, "../src/pipeline-markers.ts"), "utf8");
    const body = /const TARGET_NON_REPO_WORDS[^=]*= new Set\(\[([^\]]*)\]\)/.exec(src)?.[1] ?? "";
    expect([...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort()).toEqual([...WORDS].sort());
  });
});

describe("pins: `workdirRepo`'s same-repo test and worktree fold", () => {
  const T = OC_CUT - 4 * 86_400_000;
  const readK = (known: string[], repoKeyOf?: (r: string) => string) =>
    readOpencodePipeline(ocPath, {
      host: "macpro",
      isProjectRoot: ROOTS,
      isKnownRepo: opencodeKnownRepoTest(new Set(known), []),
      ...(repoKeyOf ? { repoKeyOf } : {}),
    });

  test("a known checkout `repoKeyOf` maps to the cwd's key is the cwd: no `cd`, directly or through its worktree", () => {
    const key = (r: string) => (r === "/repo/alias" || r === "/repo/app" ? "acme/app" : r);
    bash(T, "gh pr merge 81 --squash", { workdir: "/repo/alias", output: "merged" });
    bash(T + 1000, "gh pr merge 82 --squash", { workdir: "/repo/alias-wt-2", output: "merged" });
    expect(merged(readK(["/repo/app", "/repo/alias"], key).events)).toEqual([
      [81, "/repo/app"],
      [82, "/repo/app"],
    ]);
    // ...and without the key map it is its own repo.
    expect(merged(readK(["/repo/app", "/repo/alias"]).events)).toEqual([
      [81, "/repo/alias"],
      [82, "/repo/alias"],
    ]);
  });

  test("a worktree path the config knows keys itself, not the checkout it folds to", () => {
    bash(T, "gh pr merge 83 --squash", { workdir: "/repo/other-wt-r10", output: "merged" });
    bash(T + 1000, "gh pr merge 84 --squash", { workdir: "/repo/other-worktrees/x", output: "merged" });
    expect(merged(readK(["/repo/app", "/repo/other", "/repo/other-wt-r10", "/repo/other-worktrees/x"]).events)).toEqual([
      [83, "/repo/other-wt-r10"],
      [84, "/repo/other-worktrees/x"],
    ]);
  });

  test("a worktree of the cwd's own checkout is no `cd`: a composition there still reads the earlier `-R` view", () => {
    bash(T, "gh pr view 85 -R acme/x");
    bash(T + 1000, "pbcopy <<'EOF'\nApp (#85)\nEOF", { workdir: "/repo/app-wt-x" });
    bash(T + 2000, "gh pr view 86 -R acme/x");
    bash(T + 3000, "pbcopy <<'EOF'\nApp (#86)\nEOF", { workdir: "/repo/app-worktrees/y" });
    expect(composed(readK(["/repo/app", "/repo/other"]).events)).toEqual([
      [85, "acme/x"],
      [86, "acme/x"],
    ]);
  });
});

describe("pins: `exportRepoResolver`'s sha join", () => {
  const SKH = "/acme/meadow-skattehendelser";
  const SLUG = "example-org/meadow-skattehendelser";
  const bare = (r: string) => r;
  const conf = (project: string, prNumber = 125, sha = "abc125"): LedgerConfirm => ({
    project,
    prNumber,
    sha,
    subject: "S (#125)",
    confirmedAt: "2026-10-16T10:00:00.000Z",
    source: "remote-gh",
  });
  const resolve = (confirms: LedgerConfirm[]) => exportRepoResolver(buildConfirmIndex(confirms, bare, []), bare)(SLUG, 125, "abc125");

  test("one path holding the PR's sha resolves the slug; two leave it a slug", () => {
    expect(resolve([conf(SKH)])).toBe(SKH);
    expect(resolve([conf(SKH), conf("/acme/meadow-web")])).toBe(SLUG);
    expect(resolve([conf("/acme/meadow-web"), conf(SKH)])).toBe(SLUG);
  });

  test("the join is on the PR and the sha: the same sha on another PR's confirmation joins nothing", () => {
    expect(resolve([conf(SKH, 126)])).toBe(SLUG);
    expect(resolve([conf(SKH, 125, "def999")])).toBe(SLUG);
  });
});

describe("pins: the E5 move re-sorts its session and folds into the row already held", () => {
  const API = "/acme/meadow-api";
  const SKH = "/acme/meadow-skattehendelser";
  const SUBJECT = "8358 Fiks logging etter Spring Boot 4 (#125)";
  const AT = Date.parse("2026-10-16T09:45:38.851Z");
  const ev = (o: Partial<PipelineEvent> & { uuid: string; at: number }): PipelineEvent => ({
    host: "macpro",
    sessionId: "ses_ebc5",
    toolUseId: `tu_${o.uuid}`,
    seq: 0,
    timestamp: iso(o.at),
    project: API,
    kind: "squash-composed",
    prNumber: 125,
    repo: API,
    quote: SUBJECT,
    markersVersion: PIPELINE_MARKERS_VERSION,
    ...o,
  });
  const exported: LedgerExportedMerge[] = [
    {
      slug: "example-org/meadow-skattehendelser",
      prNumber: 125,
      mergedAt: iso(AT + 68_000),
      sha: "abc125",
      subject: SUBJECT,
      host: "macpro",
      listedAt: iso(AT + 668_000),
    },
  ];
  function ledger(events: PipelineEvent[]) {
    const s = new SqliteStore(join(dir, `s-${n++}.db`), { host: "macpro" });
    try {
      for (const e of events) s.upsertPipelineEvent(e);
      const l = buildPipelineLedger(
        s.pipelineLedgerInput("2026-10-13T00:00:00.000Z", {
          repoPaths: { "example-org/meadow-api": API, "example-org/meadow-skattehendelser": SKH },
          exportedMerges: exported,
        }),
      );
      return l.merges.map((m) => `${m.repo}#${m.prNumber} ${m.indexInSession} ${m.timestamp}`).sort();
    } finally {
      s.close();
    }
  }

  test("a moved composition keeps its place in time among the session's rows", () => {
    const later = ev({ uuid: "m200", at: AT + 10 * 60_000, kind: "merge-cmd", prNumber: 200, quote: "gh pr merge 200 --squash" });
    expect(ledger([ev({ uuid: "c125", at: AT }), later])).toEqual([
      `${API}#200 2 ${iso(AT + 10 * 60_000)}`,
      `${SKH}#125 1 ${iso(AT)}`,
    ]);
  });

  test("onto a composition already held under the key, the held row wins (`prev` in `foldSameKeyRows`)", () => {
    // A `-R` composition 30 min later, past `reconcileRepos`' reach.
    const held = ev({ uuid: "c125r", at: AT + 30 * 60_000, repo: "example-org/meadow-skattehendelser" });
    expect(ledger([ev({ uuid: "c125", at: AT }), held])).toEqual([`${SKH}#125 1 ${iso(AT + 30 * 60_000)}`]);
  });
});
