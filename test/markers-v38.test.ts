/**
 * Markers v38 (round-19 D3): a merge or compose row is keyed by the repo gh
 * named when the session created the PR, and a squash subject may be as long
 * as a GitHub title. Each keying case is one of the 6 rows round 19 found
 * under the wrong repo, reduced.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readOpencodePipeline } from "../src/opencode-pipeline";
import {
  newPipelineScanState,
  pipelineEventsFromEntry,
  type PipelineEvent,
  type PipelineEventKind,
} from "../src/pipeline-markers";

const V = ["gh", "pr", "merge"].join(" ");
const SID = "v38-session";
const TRADER = "/Users/rune/source/private/aksje-trader";
const T0 = Date.parse("2026-11-15T10:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();

const ctx = (isProjectRoot: (p: string) => boolean = () => false, fallbackProject = TRADER) => ({
  sourceFile: "probe",
  isProjectRoot,
  fallbackProject,
  host: "h",
});
const bash = (id: string, command: string) => ({ type: "tool_use", id, name: "Bash", input: { command } });
const call = (sec: number, block: { id: string }, sessionId = SID) => ({
  type: "assistant",
  uuid: `v38-${sec}-${block.id}`,
  timestamp: at(sec),
  sessionId,
  message: { role: "assistant", content: [block] },
});
const result = (sec: number, id: string, content: string, sessionId = SID) => ({
  type: "user",
  uuid: `v38-${sec}-${id}-result`,
  timestamp: at(sec),
  sessionId,
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] },
});
const run = (entries: unknown[], c = ctx(), state = newPipelineScanState()): PipelineEvent[] =>
  entries.flatMap((e) => pipelineEventsFromEntry(e, c, state));
const repoOf = (evs: PipelineEvent[], kind: PipelineEventKind) => evs.find((e) => e.kind === kind)?.repo;

const compose = (n: number, title = "Ship it") => `pbcopy <<'EOF'\n${title} (#${n})\n\nThe body.\nEOF`;

describe("v38: opencode reads the create's output", () => {
  const API = "/repo/meadow-api";
  let dir: string;
  let ocPath: string;
  let db: Database;
  let n = 0;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-usage-opencode-v38-"));
    ocPath = join(dir, "opencode.db");
    db = new Database(ocPath, { create: true });
    db.exec(`CREATE TABLE session (id text PRIMARY KEY, parent_id text, directory text, title text, time_created int);
             CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created int, time_updated int, data text);
             CREATE TABLE part (id text PRIMARY KEY, message_id text, session_id text,
                                time_created int, time_updated int, data text);`);
    db.query("INSERT INTO session VALUES (?, ?, ?, ?, ?)").run("ses_root", null, API, "t", 0);
    n = 0;
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const part = (ms: number, command: string, output: string, updated = ms + 1000, session = "ses_root") => {
    n++;
    const msg = `msg_${String(n).padStart(4, "0")}`;
    db.query("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
      msg,
      session,
      ms,
      updated,
      JSON.stringify({ role: "assistant", path: { cwd: API, root: API }, time: { created: ms } }),
    );
    db.query("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)").run(
      `prt_${String(n).padStart(4, "0")}`,
      msg,
      session,
      ms,
      updated,
      JSON.stringify({
        type: "tool",
        tool: "bash",
        callID: `toolu_${ms}`,
        state: { status: "completed", input: { command }, output, metadata: { exit: 0 }, time: { start: ms, end: ms + 2000 } },
      }),
    );
  };
  const read = (since?: number) =>
    readOpencodePipeline(ocPath, {
      host: "macpro",
      isProjectRoot: (p) => p === API,
      ...(since !== undefined ? { sinceTimeUpdated: since } : {}),
    });
  const composed = (events: PipelineEvent[]) =>
    events.filter((e) => e.kind === "squash-composed").map((e) => [e.prNumber, e.repo]);
  const OUT = "remote: \nhttps://github.com/example-org/meadow-web/pull/3339\n";

  test("...and a create the window does not reach, read from the session's head", () => {
    const old = T0 - 3 * 3_600_000;
    part(T0 - 600_000, "gh pr create --draft --title t --body b", OUT, old);
    part(T0, compose(3339), "");
    expect(composed(read(T0 - 3_600_000).events)).toEqual([[3339, "example-org/meadow-web"]]);
  });

});

// --- Fix round 1 -----------------------------------------------------------

const MUNINN = "/Users/rune/source/private/muninn";
const WT_O10 = "/Users/rune/source/private/claude-skills-wt-o10";
const MERGE_25 = `cd ${WT_O10} && ${V} 25 --squash --subject "Fix sweep word edges (#25)" --body "b"`;
const inMuninn = () => ctx((p) => p === MUNINN, MUNINN);
/** The harness's own line for a PR the session works on: no uuid, no message. */
const prLink = (sec: number, repo: string, pr: number, sessionId = SID) => ({
  type: "pr-link",
  sessionId,
  prNumber: pr,
  prUrl: `https://github.com/${repo}/pull/${pr}`,
  prRepository: repo,
  timestamp: at(sec),
});

describe("v38: a PR a subagent created is named by the harness's pr-link line", () => {
  // Session 90bec152: the `gh pr create` for claude-skills #25 ran in a
  // subagent's transcript; the main transcript holds only the pr-link line.
  test("claude-skills #25: no create in the main transcript, then the merge from a worktree", () => {
    const evs = run(
      [prLink(0, "RuneLind/claude-skills", 25), call(900, bash("tu_m", MERGE_25)), result(905, "tu_m", "")],
      inMuninn(),
    );
    expect(repoOf(evs, "merge-cmd")).toBe("RuneLind/claude-skills");
    expect(repoOf(evs, "merge-ok")).toBe("RuneLind/claude-skills");
    // Without the line the `cd` keys it, as before v38.
    expect(repoOf(run([call(900, bash("tu_m", MERGE_25))], inMuninn()), "merge-cmd")).toBe(WT_O10);
  });

});

