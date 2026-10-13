// Markers v32 (#265 fix round 1 batch 3): `gate-split-check` mints exactly
// where the merge-gate hook accepts a split check. The hook's suite reads the
// same table (CLAUDE_USAGE_DIR), so the two ports cannot drift.

import { describe, expect, test } from "bun:test";
import { newPipelineScanState, pipelineEventsFromEntry } from "../src/pipeline-markers";
import cases from "./fixtures/split-check-cases.json";

const ctx = { sourceFile: "probe", isProjectRoot: (p: string) => p === "/src/mine", fallbackProject: "/src/mine", host: "h" };

const entry = (content: unknown[]) => ({
  type: "assistant",
  uuid: "u-1",
  timestamp: "2026-10-13T09:00:00.000Z",
  sessionId: "s-1",
  cwd: "/src/mine",
  message: { role: "assistant", content },
});

const mintsSplit = (c: { channel: string; text: string }) => {
  const content =
    c.channel === "gate"
      ? [{ type: "tool_use", id: "t1", name: "Bash", input: { command: c.text + "\ngh pr merge 5 --squash" } }]
      : [{ type: "text", text: c.text }];
  return pipelineEventsFromEntry(entry(content), ctx, newPipelineScanState()).some(
    (e) => e.kind === "gate-split-check",
  );
};

describe("split-check case table", () => {
  for (const c of cases) {
    test(`${c.channel}: ${c.note}`, () => {
      expect(mintsSplit(c)).toBe(c.split);
    });
  }

  test("a placeholder in the `# gate:` comment mints no gate at all", () => {
    const content = [
      {
        type: "tool_use",
        id: "t1",
        name: "Bash",
        input: { command: "# gate: review skipped: <reason>\ngh pr merge 5 --squash" },
      },
    ];
    const kinds = pipelineEventsFromEntry(entry(content), ctx, newPipelineScanState()).map((e) => e.kind);
    expect(kinds).toContain("merge-cmd");
    expect(kinds).not.toContain("triviality");
  });
});
