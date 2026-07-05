import { expect, test, describe } from "bun:test";
import {
  normalizeProject,
  remoteProjectRoot,
  stripWorktree,
} from "../src/project";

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
  // used; roots are derived from the observed cwd set instead. A cwd is a root
  // iff no proper ancestor cwd is also present.
  test("a cwd with no ancestor cwd is its own root", () => {
    const cwds = new Set(["/remote/home/proj-a", "/remote/home/proj-b"]);
    const isRoot = remoteProjectRoot(cwds);
    expect(isRoot("/remote/home/proj-a")).toBe(true);
    expect(isRoot("/remote/home/proj-b")).toBe(true);
    // A path not in the set is never a root.
    expect(isRoot("/remote/home")).toBe(false);
  });

  test("a subdir/nested cwd is NOT a root when an ancestor cwd exists", () => {
    const cwds = new Set([
      "/remote/home/proj",
      "/remote/home/proj/deploy",
      "/remote/home/proj/deploy/mac",
    ]);
    const isRoot = remoteProjectRoot(cwds);
    expect(isRoot("/remote/home/proj")).toBe(true);
    expect(isRoot("/remote/home/proj/deploy")).toBe(false);
    expect(isRoot("/remote/home/proj/deploy/mac")).toBe(false);
  });

  test("feeding it to normalizeProject maps subdir cwds up to the root", () => {
    const cwds = new Set(["/remote/home/proj", "/remote/home/proj/deploy/mac"]);
    const isRoot = remoteProjectRoot(cwds);
    expect(normalizeProject("/remote/home/proj/deploy/mac", isRoot)).toBe(
      "/remote/home/proj",
    );
    expect(normalizeProject("/remote/home/proj", isRoot)).toBe("/remote/home/proj");
  });

  test("unrelated siblings stay distinct", () => {
    const cwds = new Set(["/a/one", "/b/two"]);
    const isRoot = remoteProjectRoot(cwds);
    expect(normalizeProject("/a/one", isRoot)).toBe("/a/one");
    expect(normalizeProject("/b/two", isRoot)).toBe("/b/two");
  });
});
