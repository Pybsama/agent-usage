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
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { opencodeKnownRepoTest, readOpencodePipeline } from "../src/opencode-pipeline";
import {
  OPENCODE_GENERAL_REVIEW_CUTOFF,
  type PipelineEvent,
} from "../src/pipeline-markers";
import type { IsProjectRoot } from "../src/project";

const ROOTS: IsProjectRoot = (p) => p === "/repo/app" || p === "/repo/other" || p === "/repo/app/nested";
const OC_CUT = Date.parse(OPENCODE_GENERAL_REVIEW_CUTOFF);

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

const composed = (events: PipelineEvent[]) =>
  events.filter((e) => e.kind === "squash-composed").map((e) => [e.prNumber, e.repo]);
const merged = (events: PipelineEvent[]) => events.filter((e) => e.kind === "merge-cmd").map((e) => [e.prNumber, e.repo]);

describe("`workdir` is where the call's shell starts, compared by repo", () => {
  const T = OC_CUT - 4 * 86_400_000;
  // A workdir keys only through `isKnownRepo` (fix round 1), so these name the checkouts.
  const KNOWN = opencodeKnownRepoTest(new Set(["/repo/app", "/repo/other", "/repo/app/nested"]), []);
  const readW = (isProjectRoot: IsProjectRoot = ROOTS) =>
    readOpencodePipeline(ocPath, { host: "macpro", isProjectRoot, isKnownRepo: KNOWN });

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

});

