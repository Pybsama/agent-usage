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
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readOpencodePipeline } from "../src/opencode-pipeline";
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

// toolu_0133GCr4PmELbmjVx76vqKWP, exact (the result's first 1,500 characters).
const C0133 =
  "cd /Users/rune/source/acme/meadow-console-wt-verdikjede && git rebase origin/master 2>&1 | tail -1 && git branch -m verdikjede-prototype MEADOW-8169-verdikjede && git status -sb | head -3; ls backend/src/services backend/src/api/routes; ls backend/src/services | grep -iE 'mimir|loki'; cat cloud/vars-q2.json; ls cloud; grep -rn -iE 'mimir|loki' cloud backend/.env.example 2>/dev/null | head -20; grep -n '\"tasks\"' -A12 backend/deno.json; git log -3 --format='%h %an %s' -- backend/src/services/mimir*; grep -n \"application-components\" frontend/src/App.tsx | head -30";
const R0133 =
  "Rebasing (1/1)\nSuccessfully rebased and updated refs/heads/verdikjede-prototype.\n## MEADOW-8169-verdikjede...origin/master [ahead 1]\nbackend/src/api/routes:\napp.routes.ts\nduty.routes.ts\ne2e-brancher.routes.test.ts\ne2e-brancher.routes.ts\ne2e.routes.test.ts\ne2e.routes.ts\nfaktura.routes.test.ts";

const PERSISTED =
  "Exit code 128\n<persisted-output>\nOutput too large (41.2KB). Full output saved to: /Users/x/.claude/projects/p/tool-results/b1.txt\n\nPreview (first 2KB):\ncommit 0a1b2c3d\nAuthor: A <a@b>\n\n    Fix a thing\n\n src/x.ts | 4 ++--\n...\n</persisted-output>";

describe("rule C: the review's probes (red on 8f1300f, green now)", () => {
  // [probe, command, result text, ran?]
  const probes: [string, string, string, boolean][] = [
    ["F1 guarded, exit 1 set by the guard, silent", "git diff --quiet && git branch -m a b", "Exit code 1", false],
    ["F1 guarded, exit 0 set by a later `;` command", '[ -n "$X" ] && git branch -m a b; echo done', "done", false],
    ["F1 stderr to /dev/null, then `;`", "git branch -m a b 2>/dev/null; git log -1", "commit 0a1b2c3\nAuthor: A <a@b>\n\n    x", false],
    ["F1 stderr to /dev/null, `|| true`", "git branch -m a b 2>/dev/null || true", "", false],
    ["F1 all output to /dev/null, then `false`", "git branch -m a b >/dev/null 2>&1; false", "Exit code 1", false],
    ["F2 a truncated result (no fatal: visible)", "git log --stat -20; git branch -m a b", PERSISTED, false],
    [
      "F3 a later push's `error:` line",
      "git branch -m old new && git push -u origin new",
      "Exit code 1\nTo github.com:o/r.git\n ! [rejected]        new -> new (fetch first)\nerror: failed to push some refs to 'github.com:o/r.git'",
      true,
    ],
    ["F3 git's own config-file fatal", "git branch -m old new", "Exit code 128\nfatal: branch is renamed, but update of config-file failed", true],
    ["control toolu_0133GCr4 (Path 2: `## <new>...`)", C0133, R0133, true],
  ];
  for (const [name, command, text, want] of probes) {
    test(name, () => expect(ran(command, text)).toBe(want));
  }
});

describe("rule C, Path 1: each condition", () => {
  test("unguarded: any exit, an `error:` line does not veto, a non-config `fatal:` does", () => {
    expect(ran("git branch -m a b; false", "Exit code 1")).toBe(true);
    expect(ran("git branch -m a b; git push", "Exit code 1\nerror: failed to push some refs")).toBe(true);
    expect(ran("git branch -m a b; true", "fatal: no branch named 'a'")).toBe(false);
  });

  test("guarded: only a clean exit that is the rename's own or a later `&&` command's", () => {
    expect(ran("git fetch -q && git branch -m a b", "")).toBe(true);
    expect(ran("git fetch -q && git branch -m a b && git push -u origin b", "")).toBe(true);
    expect(ran("git fetch -q && git branch -m a b; git log -1", "x")).toBe(false);
    expect(ran("git fetch -q && git branch -m a b || true", "")).toBe(false);
    expect(ran("git fetch -q && git branch -m a b | cat", "")).toBe(false);
    expect(ran("git rev-parse --verify b || git branch -m a b", "")).toBe(false);
    expect(ran("if git branch -m a b; then echo ok; fi", "ok")).toBe(false);
    expect(ran("(git branch -m a b)", "")).toBe(false);
  });

  test("stderr: redirected or piped with 2>&1 vetoes; a bare 2>&1 does not", () => {
    expect(ran("git branch -m a b 2>&1", "")).toBe(true);
    expect(ran("git branch -m a b 2>&1 | tail -1", "")).toBe(false);
    expect(ran("git branch -m a b &>/dev/null", "")).toBe(false);
    expect(ran("git branch -m a b |& cat", "")).toBe(false);
    expect(ran("git branch -m a b 2>>err.log", "")).toBe(false);
  });

  test("vetoes kept from round 1: a denial, an interrupt, a background start", () => {
    const denied: Entry = {
      ...result("t", "Permission to use Bash has been denied."),
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "Permission to use Bash has been denied.", is_error: true }] },
      toolUseResult: "Error: Permission to use Bash has been denied.",
    };
    expect(extract([bash("t", "git branch -m a b"), denied]).some((e) => e.kind === "branch-rename-ok")).toBe(false);
    const interrupted = { ...result("t", ""), toolUseResult: { stdout: "", stderr: "", interrupted: true } };
    expect(extract([bash("t", "git branch -m a b"), interrupted]).some((e) => e.kind === "branch-rename-ok")).toBe(false);
    expect(ran("git branch -m a b", "Command running in background with ID: b7x")).toBe(false);
  });
});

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

// prt_1e421b170001BO8raQyKos9BWs (example-org/meadow-api #3626), exact: an opencode
// part completed with exit 1 from a later python title check.
describe("control #3626 on opencode", () => {
  test("its rename ran (Path 1: unguarded, no fatal)", () => {
    const command =
      "git branch -m utstedt-a1-admin-hoppet-over MEADOW-8420-a1-admin-hoppet-over && git status --short && git log origin/master..HEAD --oneline && git diff origin/master..HEAD | grep -iE '(toggle|unleash|isEnabled)' | head -3; python3 ~/.claude/skills/squash-pr-message/scripts/validate_pr_title.py \"8420 Admin-endepunktet for utstedt A1 skiller ut overhoppede behandlinger\"";
    const output =
      "adbc3cd6d9 Admin-endepunktet for utstedt A1 skiller ut overhoppede behandlinger\nMode: EMPLOYER\n❌ Title is 73 characters, max is 72 (over by 1).\n  Current: 8420 Admin-endepunktet for utstedt A1 skiller ut overhoppede behandlinger\n  Tip: Shorten to max 72 characters\n";
    const path = join(dir, "opencode.db");
    const db = new Database(path, { create: true });
    db.exec(`CREATE TABLE session (id text PRIMARY KEY, parent_id text, directory text, title text, time_created int);
             CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created int, time_updated int, data text);
             CREATE TABLE part (id text PRIMARY KEY, message_id text, session_id text, time_created int, time_updated int, data text);`);
    const t = Date.parse("2026-11-16T11:32:55.000Z");
    db.query("INSERT INTO session VALUES ('s1', NULL, ?, 't', 0)").run(API_DIR);
    db.query("INSERT INTO message VALUES ('msg_0', 's1', ?, ?, ?)").run(
      t,
      t + 500,
      JSON.stringify({ role: "assistant", path: { cwd: API_DIR, root: API_DIR }, time: { created: t } }),
    );
    const state = {
      status: "completed",
      input: { command },
      output,
      metadata: { output, exit: 1, truncated: false },
      title: command,
      time: { start: t, end: t + 30 },
    };
    db.query("INSERT INTO part VALUES ('prt_1e421b170001BO8raQyKos9BWs', 'msg_0', 's1', ?, ?, ?)").run(
      t,
      t + 500,
      JSON.stringify({ type: "tool", tool: "bash", callID: "toolu_x", state }),
    );
    db.close();
    const events = readOpencodePipeline(path, { host: "macpro", isProjectRoot: ctx.isProjectRoot }).events;
    expect(events.filter((e) => e.kind === "branch-rename")).toHaveLength(1);
    expect(events.filter((e) => e.kind === "branch-rename-ok")).toHaveLength(1);
  });
});
