// Round-20 P5 fix round 2 batch 1: rule C, when a `git branch -m` ran (v41).
//
// Round 1 read "ran" as "the result is clean or the block's non-zero exit, and
// no `fatal:`/`error:` line". That minted `branch-rename-ok` for renames that
// were never run or whose failure was hidden (F1: guarded, stderr redirected;
// F2: a truncated result), and dropped renames that ran (F3: an `error:` from
// a later push, git's own config-file `fatal:`). Rule C: Path 1 (it ran and
// git did not complain, judged with the command context stored at command
// time) or Path 2 (`On branch <new>`, `* <new>`, `## <new>` in the output).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  newPipelineScanState,
  pipelineEventsFromEntry,
  renameContextFromQuote,
  type PipelineEvent,
} from "../src/pipeline-markers";
import { SqliteStore } from "../src/store";

const API_DIR = "/Users/rune/source/acme/meadow-api";
const ctx = { sourceFile: "main", isProjectRoot: (p: string) => p === API_DIR, fallbackProject: API_DIR, host: "h" };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-r20p5-fix2b1-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Entry = Record<string, unknown>;
const bash = (id: string, command: string): Entry => ({
  type: "assistant",
  uuid: `u_${id}`,
  sessionId: "s1",
  cwd: API_DIR,
  timestamp: "2026-11-16T11:32:55.000Z",
  message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] },
});
/** A Claude tool_result; a non-zero exit is an `is_error` result whose text starts `Exit code N`. */
const result = (id: string, text: string): Entry => {
  const isError = /^Exit code [1-9]/.test(text);
  return {
    type: "user",
    uuid: `r_${id}`,
    sessionId: "s1",
    cwd: API_DIR,
    timestamp: "2026-11-16T11:32:56.000Z",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text, ...(isError ? { is_error: true } : {}) }] },
    toolUseResult: isError ? `Error: ${text}` : { stdout: text, stderr: "", interrupted: false },
  };
};
const extract = (entries: Entry[], state = newPipelineScanState()): PipelineEvent[] =>
  entries.flatMap((e) => pipelineEventsFromEntry(e, ctx, state));
/** Did this command with this result mint `branch-rename-ok`? */
const ran = (command: string, text: string) =>
  extract([bash("t", command), result("t", text)]).some((e) => e.kind === "branch-rename-ok");
/** The command context stored on the `branch-rename` row. */
const stored = (command: string) =>
  renameContextFromQuote(extract([bash("t", command)]).find((e) => e.kind === "branch-rename")?.quote);

// toolu_0133GCr4PmELbmjVx76vqKWP's command, exact.
const C0133 =
  "cd /Users/rune/source/acme/meadow-console-wt-verdikjede && git rebase origin/master 2>&1 | tail -1 && git branch -m verdikjede-prototype MEADOW-8169-verdikjede && git status -sb | head -3; ls backend/src/services backend/src/api/routes; ls backend/src/services | grep -iE 'mimir|loki'; cat cloud/vars-q2.json; ls cloud; grep -rn -iE 'mimir|loki' cloud backend/.env.example 2>/dev/null | head -20; grep -n '\"tasks\"' -A12 backend/deno.json; git log -3 --format='%h %an %s' -- backend/src/services/mimir*; grep -n \"application-components\" frontend/src/App.tsx | head -30";

describe("rule C, Path 2: positive evidence", () => {
  test("`On branch <new>`, `* <new>`, `## <new>` rescue a guarded rename; a fatal naming a branch does not", () => {
    const cmd = "git fetch -q && git branch -m a b; git status";
    expect(ran(cmd, "On branch b\nnothing to commit")).toBe(true);
    expect(ran(cmd, "  main\n* b")).toBe(true);
    expect(ran(cmd, "## b...origin/b")).toBe(true);
    expect(ran(cmd, "## b")).toBe(true);
    expect(ran(cmd, "## b-other...origin/b-other")).toBe(false);
    expect(ran(cmd, "On branch bb")).toBe(false);
    expect(ran(cmd, "fatal: a branch named 'b' already exists\nOn branch b")).toBe(false);
    // ...also on a truncated or redirected result: the evidence is visible.
    expect(ran("git branch -m a b 2>/dev/null; git status", "On branch b")).toBe(true);
  });
});

describe("the context is stored at command time", () => {
  test("the row's quote carries guarded / stderr-hidden / exit-mine", () => {
    expect(stored("git branch -m a b")).toEqual({ guarded: false, stderrHidden: false, exitMine: true });
    expect(stored("git diff --quiet && git branch -m a b")).toEqual({ guarded: true, stderrHidden: false, exitMine: true });
    expect(stored("git branch -m a b 2>/dev/null; git log -1")).toEqual({ guarded: false, stderrHidden: true, exitMine: false });
    expect(stored(C0133)).toEqual({ guarded: true, stderrHidden: false, exitMine: false });
    // A rename after a heredoc body on its own line is unguarded.
    expect(stored("git commit -F - <<'EOF'\nmsg && more; text\nEOF\ngit branch -m a b\ngit push 2>&1 | tail -2")).toEqual({
      guarded: false,
      stderrHidden: false,
      exitMine: false,
    });
    // `&&` at a line's end continues the list.
    expect(stored("git fetch &&\n  git branch -m a b")).toEqual({ guarded: true, stderrHidden: false, exitMine: true });
  });

  test("a result in a later scan increment is judged with the stored context", () => {
    const store = new SqliteStore(join(dir, "seed.db"), { host: "macpro" });
    try {
      const later = (id: string, command: string, text: string) => {
        for (const e of extract([bash(id, command)])) store.upsertPipelineEvent({ ...e, host: "macpro" });
        const seed = store.pendingBranchRenames("s1").filter((p) => p.toolUseId === id);
        return extract([result(id, text)], newPipelineScanState([], undefined, seed)).some((e) => e.kind === "branch-rename-ok");
      };
      expect(later("g1", "git diff --quiet && git branch -m a b", "Exit code 1")).toBe(false);
      expect(later("u1", "git branch -m a b; false", "Exit code 1")).toBe(true);
      expect(later("p2", "git fetch -q && git branch -m a b; git status", "On branch b")).toBe(true);
    } finally {
      store.close();
    }
  });
});

