// Round-20 P5 fix round 1 batch 1: the rename follow (markers v41).
//
// F1. A failed or denied `git branch -m` renamed nothing, and is not followed:
//     only a rename whose result says it ran (`branch-rename-ok`). In the real
//     data 6 of 16 rows renamed nothing: 3 opencode permission denials (a part
//     in `error`) and 3 `fatal: no branch named …` (exit 128).
// F2. A rename is followed only for a target in the repo it ran in (`-C <dir>`,
//     else the shell's directory): EMPLOYER reuses Jira-prefixed names across
//     meadow-api and meadow-web.
// F3. When the launch's own session renamed the reviewed branch away, the old
//     name no longer credits: an unrelated later PR reusing it took the credit.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newPipelineScanState, pipelineEventsFromEntry, type PipelineEvent } from "../src/pipeline-markers";
import { SqliteStore } from "../src/store";

const API_DIR = "/Users/rune/source/acme/meadow-api";
const WEB_DIR = "/Users/rune/source/acme/meadow-web";
const ctx = {
  sourceFile: "main",
  isProjectRoot: (p: string) => p === API_DIR || p === WEB_DIR,
  fallbackProject: API_DIR,
  host: "h",
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-r20p5-fix1-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Entry = Record<string, unknown>;
const at = (iso: string) => ({ timestamp: iso });
/** A Claude tool_use entry. */
const use = (id: string, ts: string, name: string, input: object, sessionId = "s1"): Entry => ({
  type: "assistant",
  uuid: `u_${id}`,
  sessionId,
  cwd: API_DIR,
  ...at(ts),
  message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
});
/** Its tool_result, as Claude writes one (an error carries `is_error` and an `Error: …` toolUseResult). */
const result = (id: string, ts: string, text: string, isError = false, sessionId = "s1"): Entry => ({
  type: "user",
  uuid: `r_${id}`,
  sessionId,
  cwd: API_DIR,
  ...at(ts),
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text, ...(isError ? { is_error: true } : {}) }] },
  toolUseResult: isError ? `Error: ${text}` : { stdout: text, stderr: "", interrupted: false },
});
const rename = (id: string, ts: string, command: string, sessionId = "s1") => use(id, ts, "Bash", { command }, sessionId);

/** One transcript through the real extractor, with one scan state. */
function extractAll(entries: Entry[]): PipelineEvent[] {
  const state = newPipelineScanState();
  return entries.flatMap((e) => pipelineEventsFromEntry(e, ctx, state));
}

const T_RENAME = "2026-11-16T11:32:55.000Z";
const T_RESULT = "2026-11-16T11:32:56.000Z";

describe("F1: a rename is followed only when it ran", () => {
  const cmd = "git branch -m feat-a feat-b";

  test("Claude: a result in a later scan increment still pairs (the store seeds the pending rename)", () => {
    const store = new SqliteStore(join(dir, "seed.db"), { host: "macpro" });
    try {
      const head = extractAll([rename("tr", T_RENAME, cmd)]);
      for (const e of head) store.upsertPipelineEvent({ ...e, host: "macpro" });
      const pending = store.pendingBranchRenames("s1");
      expect(pending.map((p) => p.toolUseId)).toEqual(["tr"]);
      const tail = pipelineEventsFromEntry(
        result("tr", T_RESULT, ""),
        ctx,
        (newPipelineScanState as (...a: unknown[]) => ReturnType<typeof newPipelineScanState>)([], undefined, pending),
      );
      expect(tail.map((e) => [e.kind, e.toolUseId])).toEqual([["branch-rename-ok", "tr"]]);
    } finally {
      store.close();
    }
  });
});

