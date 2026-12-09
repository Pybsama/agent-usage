// `scripts/wiki-stamp.ts` driven as a SUBPROCESS, the way both hooks drive it.
//
// In-process calls would not see the two things this suite exists for: the
// exit-code invariant (a `PostToolUse` hook that exits non-zero surfaces as an
// error on the tool path), and the cross-process lockfile. Two cases ARE driven
// in process, and say why where they are.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { cleanupTempDirs, tempDir } from "./capture-env.ts";
import { LOCK_BASENAME, SKIPPED_BASENAME, main, writeAtomic } from "../scripts/wiki-stamp.ts";

const CLI = join(import.meta.dir, "..", "scripts", "wiki-stamp.ts");
const BUN = Bun.which("bun")!;

const CC = "claude-code:5a2ee3f0-c7ea-42f4-8082-1b2c3d4e5f60";
const OC = "opencode:ses_7f3a9b2c1d";

afterAll(cleanupTempDirs);

type Rig = { root: string; state: string; page: (rel: string, text: string) => string };

function rig(): Rig {
  const root = tempDir("cu-wikistamp-root-");
  const state = tempDir("cu-wikistamp-state-");
  return {
    root,
    state,
    page(rel, text) {
      const p = join(root, rel);
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, text);
      return p;
    },
  };
}

/**
 * `timeoutMs` is a WATCHDOG, not a budget. The CLI must exit on its own; a run
 * that needs killing is a failure this rig reports as a non-zero code and a
 * long elapsed time, rather than as a hung suite. It exists because the first
 * version of `takeLock` busy-looped forever on an open error that was not
 * EEXIST, and a test for that case has to be able to fail.
 */
async function run(
  r: Rig,
  args: string[],
  env: Record<string, string> = {},
  timeoutMs = 20_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn({
    cmd: [BUN, CLI, ...args],
    env: {
      PATH: process.env.PATH!,
      HOME: r.state,
      WIKI_STAMP_ROOTS: r.root,
      WIKI_STAMP_STATE_DIR: r.state,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const watchdog = setTimeout(() => {
    try {
      proc.kill(9);
    } catch {
      /* already gone */
    }
  }, timeoutMs);
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { code: await proc.exited, stdout, stderr };
  } finally {
    clearTimeout(watchdog);
  }
}

function skipped(r: Rig): Record<string, string>[] {
  const f = join(r.state, SKIPPED_BASENAME);
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, string>);
}

describe("the exit-code invariant", () => {
  test("exit 0 with no arguments, unknown arguments, and a missing file", async () => {
    const r = rig();
    const cases: string[][] = [
      [],
      ["--session"],
      ["--file"],
      ["--session", CC],
      ["--file", join(r.root, "nope.md")],
      ["--session", CC, "--file", join(r.root, "nope.md")],
      ["--session", "not a ref", "--file", join(r.root, "nope.md")],
      ["--wat", "--session", CC],
    ];
    for (const args of cases) {
      const out = await run(r, args);
      expect({ args, ...out }).toEqual({ args, code: 0, stdout: "", stderr: "" });
    }
  });

  test("exit 0 on malformed frontmatter, and the refusal is recorded", async () => {
    const r = rig();
    const unterminated = r.page("a.md", "---\ntype: plan\nno closing fence\n");
    const block = r.page("b.md", `---\nsessions:\n  - ${OC}\n---\n\nbody\n`);
    for (const p of [unterminated, block]) {
      const before = readFileSync(p, "utf8");
      const out = await run(r, ["--session", CC, "--file", p]);
      expect(out.code).toBe(0);
      expect(readFileSync(p, "utf8")).toBe(before);
    }
    expect(skipped(r).map((e) => e.reason)).toEqual([
      "unterminated-frontmatter",
      "not-inline-list",
    ]);
  });

});

describe("the cross-process lock", () => {

  test("the lock is released on the happy path, so the next stamp is uncontended", async () => {
    const r = rig();
    const p = r.page("projects/muninn/page.md", "# Page\n");
    await run(r, ["--session", CC, "--file", p]);
    expect(existsSync(join(r.root, LOCK_BASENAME))).toBe(false);
    await run(r, ["--session", OC, "--file", p]);
    expect(readFileSync(p, "utf8")).toContain(`sessions: [${CC}, ${OC}]`);
  });

  test("an abandoned lock is taken over rather than wedging every later stamp", async () => {
    const r = rig();
    const p = r.page("projects/muninn/page.md", "# Page\n");
    const lock = join(r.root, LOCK_BASENAME);
    closeSync(openSync(lock, "wx"));
    // Backdate it past the stale age instead of waiting ten seconds.
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    const out = await run(r, ["--session", CC, "--file", p]);
    expect(out.code).toBe(0);
    expect(readFileSync(p, "utf8")).toContain(`sessions: [${CC}]`);
    expect(existsSync(lock)).toBe(false);
  });

});

describe("a lock this process can never take", () => {

  test("a hard overall deadline ends the run rather than trusting the lock's", () => {
    // IN PROCESS, because the budget is a parameter rather than an env var —
    // one knob fewer on a CLI whose whole job is to be cheap and silent.
    const r = rig();
    const p = r.page("projects/page.md", "# Page\n");
    main(["--session", CC, "--file", p], { WIKI_STAMP_ROOTS: r.root, WIKI_STAMP_STATE_DIR: r.state }, 0);
    expect(readFileSync(p, "utf8")).toBe("# Page\n");
    expect(skipped(r)).toEqual([
      { at: expect.any(String), session: CC, path: p, reason: "deadline" },
    ]);
    // And it did not leave the lock behind on the way out.
    expect(existsSync(join(r.root, LOCK_BASENAME))).toBe(false);
  });

});

describe("path normalization", () => {
  test("a `..` cannot walk OUT of a root", async () => {
    const r = rig();
    const outside = tempDir("cu-wikistamp-outside-");
    const target = join(outside, "page.md");
    writeFileSync(target, "# Page\n");
    // `<root>/../<sibling>/page.md` — textually inside the root, actually not.
    const viaDots = join(r.root, "..", basename(outside), "page.md");
    const out = await run(r, ["--session", CC, "--file", viaDots]);
    expect(out.code).toBe(0);
    expect(readFileSync(target, "utf8")).toBe("# Page\n");
  });

  test("a symlinked DIRECTORY cannot smuggle an outside page into a root", async () => {
    const r = rig();
    const outside = tempDir("cu-wikistamp-linked-");
    const target = join(outside, "page.md");
    writeFileSync(target, "# Page\n");
    symlinkSync(outside, join(r.root, "linked"));
    const out = await run(r, ["--session", CC, "--file", join(r.root, "linked", "page.md")]);
    expect(out.code).toBe(0);
    expect(readFileSync(target, "utf8")).toBe("# Page\n");
  });

  test("a PAGE that is a symlink out of the root is outside-roots, link untouched", async () => {
    // Resolving only the DIRECTORY read the outside page through the link and
    // then `rename`d over the link — replacing it with a regular file holding
    // the outside content. Two losses in one write: the link is gone, and a
    // page from outside the wiki has been copied in.
    const r = rig();
    const outside = tempDir("cu-wikistamp-pagelink-");
    const target = join(outside, "secret.md");
    writeFileSync(target, "# Outside\n");
    mkdirSync(join(r.root, "projects"), { recursive: true });
    const link = join(r.root, "projects", "page.md");
    symlinkSync(target, link);

    const out = await run(r, ["--session", CC, "--file", link, "--report"]);
    expect(out.code).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual({
      outcome: "skipped",
      reason: "outside-roots",
      path: link,
    });
    expect(readFileSync(target, "utf8")).toBe("# Outside\n");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(realpathSync(link)).toBe(realpathSync(target));
  });

});

describe("nested roots", () => {
  test("the INNER root's lock is the one that is honoured", async () => {
    // With `<outer>:<outer>/inner` configured, first-match-wins took the OUTER
    // lock and stamped a page of the inner wiki while the inner lock was held
    // — the exact write the lock exists to prevent.
    const outer = rig();
    const innerDir = join(outer.root, "inner");
    mkdirSync(join(innerDir, "projects"), { recursive: true });
    const page = join(innerDir, "projects", "page.md");
    writeFileSync(page, "# Page\n");
    const innerLock = join(innerDir, LOCK_BASENAME);
    closeSync(openSync(innerLock, "wx"));
    try {
      const out = await run(outer, ["--session", CC, "--file", page], {
        WIKI_STAMP_ROOTS: `${outer.root}:${innerDir}`,
      });
      expect(out.code).toBe(0);
      expect(readFileSync(page, "utf8")).toBe("# Page\n");
      expect(skipped(outer).map((e) => e.reason)).toEqual(["lock-timeout"]);
    } finally {
      unlinkSync(innerLock);
    }
  });

});

describe("the other three keys, and --report", () => {
  const STAMPED = `---\ntype: plan\nsessions: [${CC}]\nsessions_backfilled: 2026-10-14\n---\n\nbody\n`;

  test("--jira appends a jira key and leaves the sessions line untouched", async () => {
    const r = rig();
    const p = r.page("projects/a.md", STAMPED);
    const out = await run(r, ["--jira", "MEADOW-8045", "--file", p]);
    expect(out).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(readFileSync(p, "utf8")).toBe(
      `---\ntype: plan\nsessions: [${CC}]\nsessions_backfilled: 2026-10-14\njira: [MEADOW-8045]\n---\n\nbody\n`,
    );
  });

});

describe("the atomic write", () => {
  test("a failed rename does not leave the temp file behind", () => {
    // IN PROCESS: the rename has to be made to fail, and the only cheap way is
    // to hand `writeAtomic` a target that cannot be renamed over — a directory.
    const d = tempDir("cu-wikistamp-rename-");
    mkdirSync(join(d, "target", "child"), { recursive: true });
    expect(() => writeAtomic(join(d, "target"), "x")).toThrow();
    expect(readdirSync(d).filter((f) => f.startsWith(".wiki-stamp."))).toEqual([]);
  });
});
