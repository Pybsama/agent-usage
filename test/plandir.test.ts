// The mimir plan-directory reader. Its whole contract is "absence is not an
// error": `planDir` is a per-host fact (mimir is on the mini, macpro is
// producer-only), so a missing directory has to turn the plan surfaces OFF rather
// than throw on an ingest tick.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPlanDir, readPlanFile } from "../src/plandir";

function withDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "plandir-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("readPlanDir", () => {
  test("reads .md and .mdx, ignores everything else, sorted by slug", () => {
    withDir((dir) => {
      writeFileSync(
        join(dir, "claude-usage-plan-overview.mdx"),
        ["---", 'title: "Plan overview"', "plan_status: ready", "---", "", "### PR 1 — the join", "### PR 2 — the strip"].join("\n"),
      );
      writeFileSync(join(dir, "huginn-r6-dismantling.md"), "# Dismantle R6\n\nbody\n");
      writeFileSync(join(dir, "notes.txt"), "not a plan");
      mkdirSync(join(dir, "archive"));

      const plans = readPlanDir(dir);
      expect(plans.map((p) => p.slug)).toEqual([
        "claude-usage-plan-overview",
        "huginn-r6-dismantling",
      ]);
      expect(plans[0]!.total).toBe(2);
      expect(plans[0]!.planStatus).toBe("ready");
      expect(plans[0]!.relPath).toBe("plans/claude-usage-plan-overview.mdx");
      expect(plans[1]!.total).toBeNull();
      expect(Date.parse(plans[0]!.mtimeIso)).toBeGreaterThan(0);
    });
  });

  test("a missing or unconfigured directory is empty, not an error", () => {
    expect(readPlanDir(undefined)).toEqual([]);
    expect(readPlanDir(null)).toEqual([]);
    expect(readPlanDir("")).toEqual([]);
    expect(readPlanDir("/nonexistent/mimir/plans")).toEqual([]);
  });

  test("one unreadable file does not take the whole directory down", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "good-plan-file-here.mdx"), "# Good\n");
      const bad = join(dir, "bad-plan-file-here.mdx");
      writeFileSync(bad, "# Bad\n");
      chmodSync(bad, 0o000);
      try {
        const plans = readPlanDir(dir);
        expect(plans.map((p) => p.slug)).toEqual(["good-plan-file-here"]);
        expect(readPlanFile(dir, "bad-plan-file-here.mdx")).toBeNull();
      } finally {
        chmodSync(bad, 0o600);
      }
    });
  });

  test("a slug with BOTH a .md and a .mdx file yields one row, the .mdx", () => {
    withDir((dir) => {
      // A plan renamed `.md` -> `.mdx` mid-flight with the old file left behind is
      // one plan, not two: two rows double every reference count the join folds
      // into them and render the plan twice on the page.
      writeFileSync(join(dir, "renamed-plan-file-here.md"), "# Old\n### PR 1 — a\n");
      writeFileSync(join(dir, "renamed-plan-file-here.mdx"), "# New\n### PR 1 — a\n### PR 2 — b\n");
      writeFileSync(join(dir, "only-md-plan-here.md"), "# Only\n");
      const plans = readPlanDir(dir);
      expect(plans.map((p) => p.slug)).toEqual([
        "only-md-plan-here",
        "renamed-plan-file-here",
      ]);
      // `.mdx` wins: it is the mimir default and the newer of the two spellings.
      expect(plans[1]!.relPath).toBe("plans/renamed-plan-file-here.mdx");
      expect(plans[1]!.total).toBe(2);
      expect(plans[0]!.relPath).toBe("plans/only-md-plan-here.md");
    });
  });
});
