// The mimir plan-directory reader. Its whole contract is "absence is not an
// error": `planDir` is a per-host fact (mimir is on the mini, macpro is
// producer-only), so a missing directory has to turn the plan surfaces OFF rather
// than throw on an ingest tick.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlanDirCache, readPlanDir, readPlanFile } from "../src/plandir";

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

  test("an unreadable DIRECTORY is the missing-directory case, not a half state", () => {
    // `existsSync` is true and `readdirSync` throws — the state a permissions
    // change or an unmounted volume leaves behind. It answers `[]` like a missing
    // directory does, and (the half that was inconsistent) drops the cached
    // parses with it, so the two exits leave the reader in one state.
    withDir((dir) => {
      writeFileSync(join(dir, "readable-plan-file-x.mdx"), "# Fine\n### PR 1 — a\n");
      const cache = new PlanDirCache();
      expect(cache.read(dir).map((p) => p.slug)).toEqual(["readable-plan-file-x"]);
      chmodSync(dir, 0o000);
      try {
        expect(cache.read(dir)).toEqual([]);
      } finally {
        chmodSync(dir, 0o700);
      }
      // ...and it recovers when the directory does.
      expect(cache.read(dir).map((p) => p.slug)).toEqual(["readable-plan-file-x"]);
    });
  });

  test("readPlanFile takes the mtime it is given, rather than stat-ing twice", () => {
    // The caller has already stat-ed the file to decide the parse was needed, so
    // a second `statSync` inside is both a duplicate syscall and a second SOURCE
    // of truth: the cache key and the record's `mtimeIso` came from two different
    // stats, and a write landing between them keyed a parse to the older one.
    withDir((dir) => {
      writeFileSync(join(dir, "stamped-plan-file-a.mdx"), "# Stamped\n");
      const rec = readPlanFile(dir, "stamped-plan-file-a.mdx", 86_400_000);
      expect(rec!.mtimeIso).toBe("1970-01-02T00:00:00.000Z");
      // Omitted, it still stats for itself — the one-shot `readPlanDir` path.
      expect(Date.parse(readPlanFile(dir, "stamped-plan-file-a.mdx")!.mtimeIso)).toBeGreaterThan(0);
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
