// The mimir plan-directory reader. Its whole contract is "absence is not an
// error": `planDir` is a per-host fact (mimir is on the mini, macpro is
// producer-only), so a missing directory has to turn the plan surfaces OFF rather
// than throw on an ingest tick.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPlanDir } from "../src/plandir";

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

  test("the directory's OWN index page is not one of the plans it indexes", () => {
    // `plans/index.md` is mimir's generated table of contents. It rendered as a
    // plan row titled "Plans" — permanently backlogged, with no status and no
    // legs, because `index` is unjoinable by design (`isJoinableSlug`: it matched
    // 1,038 sessions as a bare substring, which is what the >= 3-parts rule
    // refuses). It also added one to the PLANS and BACKLOG tiles.
    withDir((dir) => {
      writeFileSync(join(dir, "index.md"), "---\ntitle: Plans\n---\n\n# Plans\n\n- a list\n");
      writeFileSync(join(dir, "index.mdx"), "---\ntitle: Plans\n---\n\n# Plans\n");
      writeFileSync(join(dir, "real-plan-file-here.mdx"), "# Real\n### PR 1 — a\n");
      // ...and NOT a blanket short-slug rule: `yggdrasil-roadmap` is a real plan
      // file that the join cannot key on, and it stays a row.
      writeFileSync(join(dir, "yggdrasil-roadmap.mdx"), "# Roadmap\n");
      expect(readPlanDir(dir).map((p) => p.slug)).toEqual([
        "real-plan-file-here",
        "yggdrasil-roadmap",
      ]);
    });
  });

  test("a missing or unconfigured directory is empty, not an error", () => {
    expect(readPlanDir(undefined)).toEqual([]);
    expect(readPlanDir(null)).toEqual([]);
    expect(readPlanDir("")).toEqual([]);
    expect(readPlanDir("/nonexistent/mimir/plans")).toEqual([]);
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
