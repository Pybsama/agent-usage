import { expect, test, describe } from "bun:test";
import {
  normalizeProject,
  remoteProjectRoot,
  stripWorktree,
} from "../src/project";
import * as barrel from "../src/index";

test("the package barrel still offers gitProjectRoot", () => {
  // It moved from `project.ts` to `projectroot.ts` so the browser bundle would
  // stop taking `node:fs` with it, and `src/index.ts` re-exports `./project` by
  // name — so the move silently took one symbol off the package's surface (94
  // exports to 93). Nothing in this repo imports the barrel, which is precisely
  // why the loss was invisible: an external consumer's `import { gitProjectRoot
  // } from "claude-usage"` is the only thing that would have noticed.
  expect(typeof (barrel as { gitProjectRoot?: unknown }).gitProjectRoot).toBe("function");
});

const ROOTS = new Set([
  "/Users/rune/source/private/torrent-manager",
  "/Users/rune/source/private/aksje-trader",
]);
const isRoot = (p: string) => ROOTS.has(p);

describe("normalizeProject", () => {
  test("returns the project root unchanged", () => {
    expect(
      normalizeProject("/Users/rune/source/private/torrent-manager", isRoot),
    ).toBe("/Users/rune/source/private/torrent-manager");
  });

  test("strips a .claude/worktrees/<agent> suffix to the root", () => {
    expect(
      normalizeProject(
        "/Users/rune/source/private/aksje-trader/.claude/worktrees/agent-af602ccb28a72172a",
        isRoot,
      ),
    ).toBe("/Users/rune/source/private/aksje-trader");
  });

  test("maps a subdirectory cwd to the nearest ancestor root", () => {
    expect(
      normalizeProject(
        "/Users/rune/source/private/torrent-manager/deploy/mac-mini",
        isRoot,
      ),
    ).toBe("/Users/rune/source/private/torrent-manager");
  });

  test("does not collapse a sibling root into a shared ancestor", () => {
    // /Users/rune/source/private is NOT a root; aksje-trader stays itself and
    // is not swallowed into the private/ ancestor.
    const roots = new Set([
      ...ROOTS,
      "/Users/rune/source/private", // even if this were a root...
    ]);
    expect(
      normalizeProject(
        "/Users/rune/source/private/aksje-trader/src/deep",
        (p) => roots.has(p),
      ),
    ).toBe("/Users/rune/source/private/aksje-trader"); // nearest wins
  });

  test("falls back to the cwd itself when no ancestor is a root", () => {
    expect(
      normalizeProject("/Users/rune/source/private/mystery", isRoot),
    ).toBe("/Users/rune/source/private/mystery");
  });

  test("tolerates a trailing slash", () => {
    expect(
      normalizeProject("/Users/rune/source/private/torrent-manager/", isRoot),
    ).toBe("/Users/rune/source/private/torrent-manager");
  });
});

describe("stripWorktree", () => {
  test("strips a worktree suffix and trailing slash", () => {
    expect(
      stripWorktree("/repo/proj/.claude/worktrees/agent-abc/src"),
    ).toBe("/repo/proj");
    expect(stripWorktree("/repo/proj/")).toBe("/repo/proj");
    expect(stripWorktree("/repo/proj")).toBe("/repo/proj");
  });
});

describe("remoteProjectRoot (data-derived roots for rsync'd trees)", () => {
  // Remote cwds reference the REMOTE filesystem, so the .git check can't be
  // used; roots are the observed session START cwds (first cwd per transcript
  // file), and normalizeProject maps mid-session cwds to the NEAREST one.
  test("every session start cwd is a root; other paths are not", () => {
    const starts = new Set(["/remote/home/proj-a", "/remote/home/proj-b"]);
    const isRoot = remoteProjectRoot(starts);
    expect(isRoot("/remote/home/proj-a")).toBe(true);
    expect(isRoot("/remote/home/proj-b")).toBe(true);
    expect(isRoot("/remote/home")).toBe(false);
  });

  test("mid-session subdir cwds map up to the enclosing start cwd", () => {
    const starts = new Set(["/remote/home/proj"]);
    const isRoot = remoteProjectRoot(starts);
    expect(normalizeProject("/remote/home/proj/deploy/mac", isRoot)).toBe(
      "/remote/home/proj",
    );
    expect(normalizeProject("/remote/home/proj", isRoot)).toBe("/remote/home/proj");
  });

  test("a stray home-dir session does NOT swallow projects beneath it", () => {
    // Regression: 5 tiny sessions started in /Users/rune must not absorb every
    // project under the home directory (the old no-ancestor-cwd rule did).
    const starts = new Set([
      "/Users/rune",
      "/Users/rune/source/private/aksje-trader",
    ]);
    const isRoot = remoteProjectRoot(starts);
    expect(
      normalizeProject("/Users/rune/source/private/aksje-trader", isRoot),
    ).toBe("/Users/rune/source/private/aksje-trader");
    expect(
      normalizeProject("/Users/rune/source/private/aksje-trader/src", isRoot),
    ).toBe("/Users/rune/source/private/aksje-trader");
    // The home-dir sessions themselves keep their own (small) bucket.
    expect(normalizeProject("/Users/rune", isRoot)).toBe("/Users/rune");
  });

  test("nearest start cwd wins when starts nest", () => {
    const starts = new Set(["/remote/proj", "/remote/proj/deploy"]);
    const isRoot = remoteProjectRoot(starts);
    // A session deliberately started in a subdirectory stays its own bucket,
    // matching how Claude Code files its transcripts.
    expect(normalizeProject("/remote/proj/deploy/mac", isRoot)).toBe(
      "/remote/proj/deploy",
    );
    expect(normalizeProject("/remote/proj/src", isRoot)).toBe("/remote/proj");
  });

  test("unrelated siblings stay distinct", () => {
    const starts = new Set(["/a/one", "/b/two"]);
    const isRoot = remoteProjectRoot(starts);
    expect(normalizeProject("/a/one", isRoot)).toBe("/a/one");
    expect(normalizeProject("/b/two", isRoot)).toBe("/b/two");
  });
});
