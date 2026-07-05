import { expect, test, describe } from "bun:test";
import { normalizeProject } from "../src/project";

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
