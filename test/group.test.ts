import { expect, test, describe } from "bun:test";
import {
  bucketFor,
  buildProjectTree,
  classifyProject,
  expandableKeys,
  sortTree,
  topLevelKeys,
  type GroupableProject,
  type ProjectNode,
} from "../src/group";

/** Minimal project summary; only `project` matters unless a test says so. */
function p(project: string, over: Partial<GroupableProject> = {}): GroupableProject {
  return {
    project,
    costUSD: 1,
    costThisWeek: 1,
    totalTokens: 10,
    sessionCount: 1,
    hosts: ["mini"],
    lastActivity: "2026-07-01T00:00:00.000Z",
    ...over,
  };
}

/** Find a node anywhere in the tree by label path, e.g. ["source/private", "muninn"]. */
function at(nodes: ProjectNode[], path: string[]): ProjectNode {
  let cur: ProjectNode | undefined;
  let level = nodes;
  for (const label of path) {
    cur = level.find((n) => n.label === label);
    if (!cur) throw new Error(`no node "${label}" in [${level.map((n) => n.label)}]`);
    level = cur.children;
  }
  return cur!;
}

describe("classifyProject", () => {
  test("groups by the folder inside ~/source, charging to the repo", () => {
    expect(classifyProject("/Users/rune/source/private/muninn")).toEqual({
      group: "source/private",
      repoPath: "/Users/rune/source/private/muninn",
      repoLabel: "muninn",
    });
  });

  test("charges a deep subdirectory to its repo root", () => {
    expect(
      classifyProject(
        "/Users/rune/source/private/muninn/benchmarks/scratch/MEADOW-7588-knowledge-only-1776071956542",
      ),
    ).toEqual({
      group: "source/private",
      repoPath: "/Users/rune/source/private/muninn",
      repoLabel: "muninn",
    });
  });

  test("keeps acme and private in separate groups", () => {
    expect(classifyProject("/Users/rune/source/acme/meadow-api").group).toBe("source/acme");
    expect(classifyProject("/Users/rune/source/private/mimir").group).toBe("source/private");
  });

  test("a non-source folder under home groups by its first segment", () => {
    expect(classifyProject("/Users/rune/private/airthings/2026-01-06")).toEqual({
      group: "private",
      repoPath: "/Users/rune/private/airthings",
      repoLabel: "airthings",
    });
  });

  test("~/private and ~/source/private are different groups", () => {
    // Same folder NAME, different directories — they must not merge, or
    // ~/private/youtube-transcripts would collide with the source/ one.
    expect(classifyProject("/Users/rune/private/youtube-transcripts").group).toBe("private");
    expect(classifyProject("/Users/rune/source/private/youtube-transcripts").group).toBe(
      "source/private",
    );
  });

  test("the group directory used as a cwd stays in its group as (root)", () => {
    expect(classifyProject("/Users/rune/source/acme")).toEqual({
      group: "source/acme",
      repoPath: "/Users/rune/source/acme",
      repoLabel: "(root)",
    });
  });

  test("a /private/tmp session scratchpad lands in the scratchpad group", () => {
    const c = classifyProject(
      "/private/tmp/claude-501/mdx-blog-treatment-wt/bots/jarvis",
    );
    expect(c.group).toBe("scratchpad");
    expect(c.repoPath).toBe("/private/tmp/claude-501/mdx-blog-treatment-wt/bots/jarvis");
    // No encoded owner here, so the tail stands alone.
    expect(c.repoLabel).toBe("mdx-blog-treatment-wt/bots/jarvis");
  });

  test("a scratchpad path decodes its owning repo and drops the scaffolding", () => {
    const c = classifyProject(
      "/private/tmp/claude-501/-Users-rune-source-private-mimir/61fc9844-de7d-4d48-83f0-a477dcb9d995/scratchpad/main-wt/bots/jarvis",
    );
    expect(c.group).toBe("scratchpad");
    // owner (mimir) + the meaningful tail; the session UUID and the literal
    // "scratchpad" holder are dropped.
    expect(c.repoLabel).toBe("mimir/main-wt/bots/jarvis");
  });

  test("a scratchpad path with no bot suffix still decodes an owner", () => {
    const c = classifyProject(
      "/private/tmp/claude-501/-Users-rune-source-private-muninn/0d971f2b-1402-4ced-999e-18e75431dffd/scratchpad/pr258-review",
    );
    expect(c.group).toBe("scratchpad");
    expect(c.repoLabel).toBe("muninn/pr258-review");
  });

  test("dot-directories and the bare home dir fall to other", () => {
    expect(classifyProject("/Users/rune/.claude/plugins/cache/x").group).toBe("other");
    expect(classifyProject("/Users/rune").group).toBe("other");
    expect(classifyProject("/Users/rune/source").group).toBe("other");
  });
});

describe("bucketFor", () => {
  test("catches every spelling of the jarvis repos", () => {
    for (const name of [
      "javrvis",
      "javrvis-users-table",
      "jarvis-search-dashboard",
      "presentation-jarvis",
    ]) {
      expect(bucketFor(name)).toBe("jarvis");
    }
  });

  test("leaves unrelated repos alone", () => {
    for (const name of ["muninn", "huginn", "meadow-api", "claude-usage"]) {
      expect(bucketFor(name)).toBeNull();
    }
  });
});

describe("buildProjectTree", () => {
  test("collapses a repo's subdirectories under one repo node", () => {
    const tree = buildProjectTree([
      p("/Users/rune/source/private/muninn", { costUSD: 100 }),
      p("/Users/rune/source/private/muninn/benchmarks/scratch/a", { costUSD: 10 }),
      p("/Users/rune/source/private/muninn/benchmarks/scratch/b", { costUSD: 5 }),
    ]);
    const muninn = at(tree, ["source/private", "muninn"]);
    expect(muninn.costUSD).toBe(115);
    expect(muninn.count).toBe(3);
    expect(muninn.children.map((c) => c.label).sort()).toEqual([
      "(root)",
      "benchmarks/scratch/a",
      "benchmarks/scratch/b",
    ]);
  });

  test("a repo that is itself a project links AND expands", () => {
    // Regression: muninn is a real project ($8.7k) that also has ~77
    // subdirectory projects charged to it. Before this, the row only toggled
    // and its detail page was reachable solely via the "(root)" child.
    const tree = buildProjectTree([
      p("/Users/rune/source/private/muninn", { costUSD: 100 }),
      p("/Users/rune/source/private/muninn/benchmarks/scratch/a", { costUSD: 10 }),
    ]);
    const muninn = at(tree, ["source/private", "muninn"]);
    expect(muninn.project).toBe("/Users/rune/source/private/muninn");
    expect(muninn.children.length).toBe(2);
  });

  test("a repo whose root was never a cwd expands but does not link", () => {
    const tree = buildProjectTree([
      p("/Users/rune/source/private/muninn/bots/jarvis"),
      p("/Users/rune/source/private/muninn/bots/capra"),
    ]);
    const muninn = at(tree, ["source/private", "muninn"]);
    expect(muninn.project).toBeUndefined();
    expect(muninn.children.map((c) => c.label).sort()).toEqual(["bots/capra", "bots/jarvis"]);
  });

  test("groups and buckets never link — they are not projects", () => {
    const tree = buildProjectTree([
      p("/Users/rune/source/private/javrvis"),
      p("/Users/rune/source/private/presentation-jarvis"),
    ]);
    expect(at(tree, ["source/private"]).project).toBeUndefined();
    expect(at(tree, ["source/private", "jarvis"]).project).toBeUndefined();
  });

  test("a repo with one project is a leaf that links to it", () => {
    const tree = buildProjectTree([p("/Users/rune/source/private/mimir")]);
    const mimir = at(tree, ["source/private", "mimir"]);
    expect(mimir.children).toEqual([]);
    expect(mimir.project).toBe("/Users/rune/source/private/mimir");
  });

  test("merges the jarvis repos into one bucket, leaving others alone", () => {
    const tree = buildProjectTree([
      p("/Users/rune/source/private/javrvis", { costUSD: 40 }),
      p("/Users/rune/source/private/javrvis/bots/jarvis", { costUSD: 20 }),
      p("/Users/rune/source/private/javrvis-users-table", { costUSD: 5 }),
      p("/Users/rune/source/private/jarvis-search-dashboard", { costUSD: 3 }),
      p("/Users/rune/source/private/presentation-jarvis", { costUSD: 2 }),
      p("/Users/rune/source/private/muninn", { costUSD: 100 }),
    ]);
    const jarvis = at(tree, ["source/private", "jarvis"]);
    expect(jarvis.costUSD).toBe(70);
    expect(jarvis.count).toBe(5);
    expect(jarvis.children.map((c) => c.label).sort()).toEqual([
      "jarvis-search-dashboard",
      "javrvis",
      "javrvis-users-table",
      "presentation-jarvis",
    ]);
    // muninn is a sibling of the bucket, not inside it.
    expect(at(tree, ["source/private", "muninn"]).costUSD).toBe(100);
  });

  test("a repo's own bots/jarvis stays under that repo, not the bucket", () => {
    // The three identical "jarvis" rows in the flat table came from paths like
    // these; rule 1 charges each to its own repo before any bucketing.
    const tree = buildProjectTree([
      p("/Users/rune/source/private/muninn"),
      p("/Users/rune/source/private/muninn/bots/jarvis"),
      p("/Users/rune/source/private/javrvis"),
      p("/Users/rune/source/private/javrvis/bots/jarvis"),
      p("/Users/rune/source/private/presentation-jarvis"),
    ]);
    const group = at(tree, ["source/private"]);
    expect(group.children.map((c) => c.label).sort()).toEqual(["jarvis", "muninn"]);
    // muninn keeps its own bots/jarvis (2 projects); the bucket never took it.
    expect(at(tree, ["source/private", "muninn"]).count).toBe(2);
    expect(at(tree, ["source/private", "muninn"]).children.map((c) => c.label).sort()).toEqual([
      "(root)",
      "bots/jarvis",
    ]);
    expect(at(tree, ["source/private", "jarvis"]).count).toBe(3);
  });

  test("a bucket that caught a single repo is dropped, not left as a level", () => {
    const tree = buildProjectTree([
      p("/Users/rune/source/private/javrvis"),
      p("/Users/rune/source/private/muninn"),
    ]);
    const group = at(tree, ["source/private"]);
    // "javrvis" appears directly, with no intermediate "jarvis" node.
    expect(group.children.map((c) => c.label).sort()).toEqual(["javrvis", "muninn"]);
  });

  test("a single project deeper than its repo root keeps the full label", () => {
    const tree = buildProjectTree([
      p("/Users/rune/source/private/muninn-wt-research-corpus-profiles/bots/jarvis"),
    ]);
    const node = at(tree, ["source/private", "muninn-wt-research-corpus-profiles/bots/jarvis"]);
    expect(node.project).toBe(
      "/Users/rune/source/private/muninn-wt-research-corpus-profiles/bots/jarvis",
    );
    expect(node.children).toEqual([]);
  });

  test("group totals are the sum of the subtree, hosts unioned", () => {
    const tree = buildProjectTree([
      p("/Users/rune/source/acme/meadow-api", {
        costUSD: 10,
        costThisWeek: 4,
        totalTokens: 100,
        sessionCount: 2,
        hosts: ["mini"],
        lastActivity: "2026-07-01T00:00:00.000Z",
      }),
      p("/Users/rune/source/acme/meadow-web", {
        costUSD: 5,
        costThisWeek: 1,
        totalTokens: 50,
        sessionCount: 3,
        hosts: ["macpro"],
        lastActivity: "2026-07-20T00:00:00.000Z",
      }),
    ]);
    const acme = at(tree, ["source/acme"]);
    expect(acme.costUSD).toBe(15);
    expect(acme.costThisWeek).toBe(5);
    expect(acme.totalTokens).toBe(150);
    expect(acme.sessionCount).toBe(5);
    expect(acme.count).toBe(2);
    expect(acme.hosts.sort()).toEqual(["macpro", "mini"]);
    // Most recent wins, so the group's dot/relative time reflects real activity.
    expect(acme.lastActivity).toBe("2026-07-20T00:00:00.000Z");
  });

  test("every project lands in exactly one node — nothing is lost or doubled", () => {
    const paths = [
      "/Users/rune/source/private/muninn",
      "/Users/rune/source/private/muninn/bots/jarvis",
      "/Users/rune/source/private/javrvis",
      "/Users/rune/source/acme/meadow-api",
      "/Users/rune/source/acme",
      "/Users/rune/private/airthings/2026-01-06",
      "/private/tmp/claude-501/mdx-blog-treatment-wt/bots/jarvis",
      "/Users/rune/.claude/plugins/cache/x",
    ];
    const tree = buildProjectTree(paths.map((x) => p(x, { costUSD: 1 })));
    const total = tree.reduce((s, n) => s + n.costUSD, 0);
    expect(total).toBe(paths.length);
    expect(tree.reduce((s, n) => s + n.count, 0)).toBe(paths.length);

    // And the leaves are exactly the input paths, once each.
    const leaves: string[] = [];
    const walk = (ns: ProjectNode[]) => {
      for (const n of ns) {
        if (!n.children.length) leaves.push(n.project!);
        else walk(n.children);
      }
    };
    walk(tree);
    expect(leaves.sort()).toEqual([...paths].sort());
  });

  test("scratchpads collect under one flat 'scratchpad' group, not a jarvis bucket", () => {
    const tree = buildProjectTree([
      p("/private/tmp/claude-501/-Users-rune-source-private-mimir/61fc9844-de7d-4d48-83f0-a477dcb9d995/scratchpad/main-wt/bots/jarvis", { costUSD: 3 }),
      p("/private/tmp/claude-501/-Users-rune-source-private-muninn/47d9cbf9-1531-4d7f-ae9b-16767a93212d/scratchpad/pr354-wt/bots/jarvis", { costUSD: 2 }),
      p("/private/tmp/claude-501/mdx-blog-treatment-wt/bots/jarvis", { costUSD: 1 }),
      // A real repo also has bots/jarvis — it must NOT be pulled into scratchpad.
      p("/Users/rune/source/private/muninn/bots/jarvis", { costUSD: 5 }),
    ]);
    const scratch = at(tree, ["scratchpad"]);
    expect(scratch.count).toBe(3);
    expect(scratch.costUSD).toBe(6);
    // Flat leaves — the jarvis-matching labels do not create a nested bucket.
    expect(scratch.children.every((c) => !c.key.startsWith("b:"))).toBe(true);
    expect(scratch.children.map((c) => c.label).sort()).toEqual([
      "mdx-blog-treatment-wt/bots/jarvis",
      "mimir/main-wt/bots/jarvis",
      "muninn/pr354-wt/bots/jarvis",
    ]);
    // Each leaf links straight to its own concrete project path.
    const mimir = at(tree, ["scratchpad", "mimir/main-wt/bots/jarvis"]);
    expect(mimir.project).toBe(
      "/private/tmp/claude-501/-Users-rune-source-private-mimir/61fc9844-de7d-4d48-83f0-a477dcb9d995/scratchpad/main-wt/bots/jarvis",
    );
    // The real repo's bots/jarvis stays under source/private, untouched.
    const realJarvis = at(tree, ["source/private", "muninn/bots/jarvis"]);
    expect(realJarvis.project).toBe("/Users/rune/source/private/muninn/bots/jarvis");
  });

  test("handles an empty project list", () => {
    expect(buildProjectTree([])).toEqual([]);
  });
});

describe("expandableKeys", () => {
  const tree = () =>
    buildProjectTree([
      p("/Users/rune/source/private/muninn"),
      p("/Users/rune/source/private/muninn/bots/jarvis"),
      p("/Users/rune/source/private/mimir"),
      p("/Users/rune/source/acme/meadow-api"),
    ]);

  test("returns every node with children, at every depth", () => {
    const t = tree();
    // Both groups (a group is collapsible even with one child) plus muninn,
    // which holds its own root and bots/jarvis. Leaf repos are not expandable.
    const keys = expandableKeys(t);
    expect(keys.sort()).toEqual([
      "g:source/acme",
      "g:source/private",
      "r:/Users/rune/source/private/muninn",
    ]);
  });

  test("distinguishes 'one group open' from 'everything open'", () => {
    // The bug this replaced counted rendered rows: with the top-level groups
    // auto-expanded, rows-visible already exceeded group-count, so the UI
    // reported the tree as fully expanded and never offered "Expand all".
    const t = tree();
    const expandable = expandableKeys(t);
    const openTopLevelOnly = new Set(topLevelKeys(t));
    expect(expandable.every((k) => openTopLevelOnly.has(k))).toBe(false);

    const openEverything = new Set(expandable);
    expect(expandable.every((k) => openEverything.has(k))).toBe(true);
  });

  test("is empty for an empty tree, so the toggle button is omitted", () => {
    expect(expandableKeys([])).toEqual([]);
    // A lone project still yields a collapsible group, so the button stays.
    expect(expandableKeys(buildProjectTree([p("/Users/rune/source/private/mimir")]))).toEqual([
      "g:source/private",
    ]);
  });
});

describe("sortTree", () => {
  test("sorts children as well as roots", () => {
    const tree = buildProjectTree([
      p("/Users/rune/source/private/a", { costUSD: 1 }),
      p("/Users/rune/source/private/b", { costUSD: 9 }),
      p("/Users/rune/source/acme/c", { costUSD: 5 }),
    ]);
    const sorted = sortTree(tree, "costUSD", -1);
    expect(sorted.map((n) => n.label)).toEqual(["source/private", "source/acme"]);
    expect(sorted[0]!.children.map((n) => n.label)).toEqual(["b", "a"]);
  });

  test("sorts ascending when told to", () => {
    const tree = buildProjectTree([
      p("/Users/rune/source/private/a", { costUSD: 1 }),
      p("/Users/rune/source/private/b", { costUSD: 9 }),
    ]);
    const sorted = sortTree(tree, "costUSD", 1);
    expect(sorted[0]!.children.map((n) => n.label)).toEqual(["a", "b"]);
  });
});
