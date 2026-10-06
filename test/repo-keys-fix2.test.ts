// #247 fix round 2: pins for the mutants the round-1 verify pass found
// surviving. Each test reads red with its named mutant applied.

import { describe, expect, test } from "bun:test";
import { derivedRepoPaths, mergeRepoPaths } from "../src/repo-derive";
import { ghSlugFor } from "../src/merge-confirm";
import { exportPaths } from "../src/confirm-export";
import { newPipelineScanState, pipelineEventsFromEntry, type PipelineEvent } from "../src/pipeline-markers";

describe("derivedRepoPaths: an exported path that is a local checkout stays the local slug's (M10)", () => {
  test("local a/x at /p and exported b/y at /p give a/x only", () => {
    const d = derivedRepoPaths([{ slug: "a/x", path: "/p" }], [{ slug: "b/y", path: "/p" }]);
    expect({ ...d }).toEqual({ "a/x": "/p" });
    expect(ghSlugFor("/p", d, undefined)).toBe("a/x");
  });
});

describe("mergeRepoPaths: configured keys and checkouts inside a derived group (M8b, M6)", () => {
  const group = () =>
    derivedRepoPaths([
      { slug: "o/x", path: "/n/x" },
      { slug: "o/x", path: "/n/x-claude" },
    ]);

  test("a configured path key in the group keeps its configured value (M8b)", () => {
    const merged = mergeRepoPaths({ "o/x": "/A", "/n/x-claude": "/B" }, group())!;
    expect({ ...merged }).toEqual({ "o/x": "/A", "/n/x-claude": "/B", "/n/x": "/A" });
  });

  test("a configured checkout of another slug in the group is not folded away (M6)", () => {
    const merged = mergeRepoPaths({ "o/x": "/A", "p/q": "/n/x-claude" }, group())!;
    expect({ ...merged }).toEqual({ "o/x": "/A", "p/q": "/n/x-claude", "/n/x": "/A" });
  });
});

describe("derivedRepoPaths: each scratch form loses even when shorter and named after the repo (M12b, M12c, M12g)", () => {
  const canonical = (scratch: string, real: string) =>
    derivedRepoPaths([
      { slug: "a/app", path: scratch },
      { slug: "a/app", path: real },
    ])["a/app"];

  test("/private/tmp (M12b)", () => {
    expect(canonical("/private/tmp/app", "/Users/rune/src/app-claude")).toBe("/Users/rune/src/app-claude");
  });

  test("/var/folders (M12c)", () => {
    expect(canonical("/var/folders/T/app", "/Users/rune/src/app-main")).toBe("/Users/rune/src/app-main");
  });

  test(".claude/worktrees/ (M12g)", () => {
    expect(canonical("/n/.claude/worktrees/app", "/Users/rune/src/app-checkout")).toBe("/Users/rune/src/app-checkout");
  });
});

describe("exportPaths: trailing slashes and self-aliases (M2c, M2d, M2b)", () => {
  test("a configured checkout with a trailing slash still exports every alias", () => {
    expect(exportPaths({ "o/x": "/n/x/", "/n/x-claude": "/n/x/", "/n/x-wt": "/n/x" })).toEqual([
      { slug: "o/x", path: "/n/x" },
      { slug: "o/x", path: "/n/x-claude" },
      { slug: "o/x", path: "/n/x-wt" },
    ]);
  });

  test("a configured path that maps to itself is not exported twice", () => {
    expect(exportPaths({ "o/x": "/n/x", "/n/x/": "/n/x" })).toEqual([{ slug: "o/x", path: "/n/x" }]);
  });
});

describe("segmentSlug: a URL argument for another PR does not key the merge (M14b)", () => {
  const ctx = { sourceFile: "probe", isProjectRoot: (p: string) => p === "/src/mine", fallbackProject: "/src/mine", host: "h" };
  // v27: the PR is the first POSITIONAL argument (`mergeVerbs`), so a URL
  // inside a flag word (`--x=<url for #7>`) is no PR; the positional #9 is.
  test("--x=<url for #7> before a URL for #9 keys #9 and its repo", () => {
    const entry = {
      type: "assistant",
      uuid: "u-m14b",
      timestamp: "2026-10-01T12:00:00.000Z",
      sessionId: "s",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "tu1",
            name: "Bash",
            input: { command: "gh pr merge --x=https://github.com/a/b/pull/7 https://github.com/c/d/pull/9" },
          },
        ],
      },
    };
    const m = pipelineEventsFromEntry(entry, ctx, newPipelineScanState()).find((e: PipelineEvent) => e.kind === "merge-cmd");
    expect([m?.prNumber, m?.repo]).toEqual([9, "c/d"]);
  });
});
