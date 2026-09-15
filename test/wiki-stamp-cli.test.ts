// `scripts/wiki-stamp.ts` driven as a SUBPROCESS, the way both hooks drive it.
//
// In-process calls would not see the two things this suite exists for: the
// exit-code invariant (a `PostToolUse` hook that exits non-zero surfaces as an
// error on the tool path), and the cross-process lockfile. Two cases ARE driven
// in process, and say why where they are.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { cleanupTempDirs, tempDir } from "./capture-env.ts";
import { LOCK_BASENAME, MAX_RUN_MS, SKIPPED_BASENAME, WAIT_MS, defaultBudgetMs, main, writeAtomic } from "../scripts/wiki-stamp.ts";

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

describe("stamping a page", () => {
  test("a page with no frontmatter gains one, and stdout stays empty", async () => {
    const r = rig();
    const p = r.page("projects/muninn/page.md", "# Page\n\nbody\n");
    const out = await run(r, ["--session", CC, "--file", p]);
    expect(out.code).toBe(0);
    expect(out.stdout).toBe("");
    expect(out.stderr).toBe("");
    expect(readFileSync(p, "utf8")).toBe(`---\nsessions: [${CC}]\n---\n# Page\n\nbody\n`);
  });

  test("a second run changes nothing — byte for byte, marker included", async () => {
    const r = rig();
    const p = r.page(
      "projects/muninn/page.md",
      `---\nsessions: [${CC}]\nsessions_backfilled: 2026-10-14\n---\n\nbody\n`,
    );
    const before = readFileSync(p, "utf8");
    const beforeMtime = statSync(p).mtimeMs;
    const out = await run(r, ["--session", CC, "--file", p]);
    expect(out.code).toBe(0);
    expect(readFileSync(p, "utf8")).toBe(before);
    // The mtime is untouched too, so an idempotent pass costs the CLI no
    // re-sync notice at all.
    expect(statSync(p).mtimeMs).toBe(beforeMtime);
    expect(skipped(r)).toEqual([]);
  });

  test("the other provider's id is appended and the backfill marker retires", async () => {
    const r = rig();
    const p = r.page(
      "projects/muninn/page.md",
      `---\nsessions: [${CC}]\nsessions_backfilled: 2026-10-14\n---\n\nbody\n`,
    );
    await run(r, ["--session", OC, "--file", p]);
    expect(readFileSync(p, "utf8")).toBe(`---\nsessions: [${CC}, ${OC}]\n---\n\nbody\n`);
  });

  test("the write is atomic and carries the original mode across", async () => {
    const r = rig();
    const p = r.page("projects/muninn/page.md", "# Page\n");
    Bun.spawnSync({ cmd: ["chmod", "640", p] });
    const mode = statSync(p).mode & 0o7777;
    await run(r, ["--session", CC, "--file", p]);
    expect(statSync(p).mode & 0o7777).toBe(mode);
    expect(readFileSync(p, "utf8")).toContain(`sessions: [${CC}]`);
    // No temp file survives the rename.
    const leftovers = Array.from(
      new Bun.Glob(".wiki-stamp.*").scanSync({ cwd: join(r.root, "projects", "muninn") }),
    );
    expect(leftovers).toEqual([]);
  });
});

describe("the gate, applied again by the CLI itself", () => {
  test("an .html page and a skip-list page are untouched", async () => {
    const r = rig();
    const html = r.page("projects/muninn/page.html", "<h1>Page</h1>\n");
    const idx = r.page("index.md", "# Index\n");
    for (const p of [html, idx]) {
      const before = readFileSync(p, "utf8");
      const out = await run(r, ["--session", CC, "--file", p]);
      expect(out.code).toBe(0);
      expect(readFileSync(p, "utf8")).toBe(before);
    }
    expect(skipped(r)).toEqual([]);
  });

  test("a page outside the roots is a no-op even when it exists", async () => {
    const r = rig();
    const other = tempDir("cu-wikistamp-other-");
    const p = join(other, "page.md");
    writeFileSync(p, "# Page\n");
    const out = await run(r, ["--session", CC, "--file", p]);
    expect(out.code).toBe(0);
    expect(readFileSync(p, "utf8")).toBe("# Page\n");
  });
});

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

  test("exit 0 when the page cannot be written", async () => {
    const r = rig();
    const p = r.page("locked/page.md", "# Page\n");
    Bun.spawnSync({ cmd: ["chmod", "500", join(r.root, "locked")] });
    try {
      const out = await run(r, ["--session", CC, "--file", p]);
      expect(out.code).toBe(0);
      expect(out.stdout).toBe("");
      expect(readFileSync(p, "utf8")).toBe("# Page\n");
    } finally {
      Bun.spawnSync({ cmd: ["chmod", "700", join(r.root, "locked")] });
    }
  });
});

describe("the cross-process lock", () => {
  test("a held lock is waited on for ~250 ms, then the stamp is SKIPPED and recorded", async () => {
    const r = rig();
    const p = r.page("projects/muninn/page.md", "# Page\n");
    const lock = join(r.root, LOCK_BASENAME);
    closeSync(openSync(lock, "wx"));
    try {
      const t0 = performance.now();
      const out = await run(r, ["--session", CC, "--file", p]);
      const waited = performance.now() - t0;
      expect(out.code).toBe(0);
      // The page is NOT stamped: no queue, no retry at Stop time.
      expect(readFileSync(p, "utf8")).toBe("# Page\n");
      // The record's path key is `path`, the name the contract uses. It said
      // `file` in three places and `path` in the contract.
      expect(skipped(r)).toEqual([
        { at: expect.any(String), session: CC, path: p, reason: "lock-timeout" },
      ]);
      // It really waited rather than giving up at once. The upper bound is
      // loose because the measurement includes a bun start (measured once, in
      // the banner of `scripts/wiki-stamp-hook.sh`) and the machine may be busy.
      expect(waited).toBeGreaterThanOrEqual(WAIT_MS);
      expect(waited).toBeLessThan(WAIT_MS + 2000);
    } finally {
      unlinkSync(lock);
    }
  });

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

  test("the lock is per ROOT, so two wikis do not serialise against each other", async () => {
    const a = rig();
    const b = rig();
    const pageB = b.page("page.md", "# B\n");
    const lockA = join(a.root, LOCK_BASENAME);
    closeSync(openSync(lockA, "wx"));
    try {
      const out = await run(b, ["--session", CC, "--file", pageB], {
        WIKI_STAMP_ROOTS: `${a.root}:${b.root}`,
      });
      expect(out.code).toBe(0);
      expect(readFileSync(pageB, "utf8")).toContain(`sessions: [${CC}]`);
    } finally {
      unlinkSync(lockA);
    }
  });
});

describe("a lock this process can never take", () => {
  test("an unwritable ROOT is skipped AT ONCE and recorded, not spun on", async () => {
    // `openSync(lock, "wx")` fails with EACCES rather than EEXIST here. The
    // unfixed loop `continue`d past both the deadline check and the sleep, so
    // the CLI burned 100% of a core until something killed it — proven with a
    // 0555 root, which is an ordinary read-only checkout.
    const r = rig();
    const p = r.page("projects/page.md", "# Page\n");
    Bun.spawnSync({ cmd: ["chmod", "555", r.root] });
    try {
      const t0 = performance.now();
      const out = await run(r, ["--session", CC, "--file", p], {}, 5_000);
      const waited = performance.now() - t0;
      expect(out.code).toBe(0);
      expect(out.stdout).toBe("");
      expect(waited).toBeLessThan(300);
      expect(readFileSync(p, "utf8")).toBe("# Page\n");
      expect(skipped(r)).toEqual([
        {
          at: expect.any(String),
          session: CC,
          path: p,
          reason: "lock-unavailable",
          code: "EACCES",
        },
      ]);
    } finally {
      Bun.spawnSync({ cmd: ["chmod", "755", r.root] });
    }
  });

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

  // THE PRODUCTION DEFAULT, pinned three ways. Every test above hands `main` a
  // budget of its own, so `budgetMs = MAX_RUN_MS` and the `Math.max(0,
  // Math.min(WAIT_MS, remaining()))` clamp were both free to be anything —
  // mutating the default to `Infinity` and the clamp to a bare `WAIT_MS` left
  // the whole suite green.

  test("MAX_RUN_MS is a FINITE ceiling, and it IS the production default", () => {
    expect(Number.isFinite(MAX_RUN_MS)).toBe(true);
    expect(MAX_RUN_MS).toBeGreaterThan(WAIT_MS);
    expect(MAX_RUN_MS).toBeLessThanOrEqual(5_000);
    // Two separate claims: the constant is finite, AND a caller that names no
    // budget gets it. Every other case here injects a budget, so the second one
    // has no other witness.
    expect(defaultBudgetMs()).toBe(MAX_RUN_MS);
    expect(Number.isFinite(defaultBudgetMs())).toBe(true);
  });

  test("a run with NO injected budget still ends inside MAX_RUN_MS", async () => {
    // The default path, end to end: a subprocess, the lock held by this test,
    // no budget argument anywhere. The watchdog is 4x the ceiling so a run that
    // never returns fails as a slow FAILURE rather than as a hung suite.
    const r = rig();
    const p = r.page("projects/page.md", "# Page\n");
    const lock = join(r.root, LOCK_BASENAME);
    closeSync(openSync(lock, "wx"));
    try {
      const t0 = performance.now();
      const out = await run(r, ["--session", CC, "--file", p], {}, MAX_RUN_MS * 4);
      const elapsed = performance.now() - t0;
      expect(out.code).toBe(0);
      expect(readFileSync(p, "utf8")).toBe("# Page\n");
      expect(skipped(r).map((e) => e.reason)).toEqual(["lock-timeout"]);
      // MAX_RUN_MS plus one bun start's slack — the run itself must be bounded
      // by the constant, not by the watchdog.
      expect(elapsed).toBeLessThan(MAX_RUN_MS + 1_000);
    } finally {
      unlinkSync(lock);
    }
  });

  test("a budget SHORTER than the lock wait clamps the wait to the budget", () => {
    // IN PROCESS, so the elapsed time is the wait itself and not a bun start.
    // `Math.min(WAIT_MS, remaining())` is what keeps a nearly-spent run from
    // waiting a further full 250 ms; dropping it to a bare `WAIT_MS` survived
    // every other case because they all start with the whole budget in hand.
    const r = rig();
    const p = r.page("projects/page.md", "# Page\n");
    const lock = join(r.root, LOCK_BASENAME);
    closeSync(openSync(lock, "wx"));
    try {
      const budget = 60;
      expect(budget).toBeLessThan(WAIT_MS);
      const t0 = performance.now();
      main(["--session", CC, "--file", p], { WIKI_STAMP_ROOTS: r.root, WIKI_STAMP_STATE_DIR: r.state }, budget);
      const elapsed = performance.now() - t0;
      expect(skipped(r).map((e) => e.reason)).toEqual(["lock-timeout"]);
      // Tracks the budget, not WAIT_MS. The gap between the two is 190 ms, so
      // a ceiling halfway between them cannot be reached by either reading.
      expect(elapsed).toBeLessThan((budget + WAIT_MS) / 2);
      expect(readFileSync(p, "utf8")).toBe("# Page\n");
    } finally {
      unlinkSync(lock);
    }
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

  test("a `..` cannot walk PAST the skip list", async () => {
    const r = rig();
    const idx = r.page("index.md", "# Index\n");
    r.page("plans/a.md", "# A\n");
    const out = await run(r, ["--session", CC, "--file", join(r.root, "plans", "..", "index.md")]);
    expect(out.code).toBe(0);
    expect(readFileSync(idx, "utf8")).toBe("# Index\n");
  });

  test("a root named through a symlink still matches the file's REAL path", async () => {
    // $TMPDIR is behind /var -> /private/var on macOS, so a root spelled one
    // way and a path spelled the other is not a contrived case. A textual
    // prefix test says they are unrelated.
    const r = rig();
    const p = r.page("projects/page.md", "# Page\n");
    const real = realpathSync(p);
    expect(real).not.toBe(p);
    const out = await run(r, ["--session", CC, "--file", real], { WIKI_STAMP_ROOTS: r.root });
    expect(out.code).toBe(0);
    expect(readFileSync(p, "utf8")).toContain(`sessions: [${CC}]`);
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

  test("a PAGE that is a symlink INSIDE the root stamps the TARGET, link untouched", async () => {
    const r = rig();
    const target = r.page("projects/real.md", "# Real\n");
    const link = join(r.root, "alias.md");
    symlinkSync(target, link);

    const out = await run(r, ["--session", CC, "--file", link]);
    expect(out.code).toBe(0);
    expect(readFileSync(target, "utf8")).toBe(`---\nsessions: [${CC}]\n---\n# Real\n`);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(realpathSync(link)).toBe(realpathSync(target));
  });

  test("a DANGLING page symlink is missing-file — no crash, no new file", async () => {
    const r = rig();
    const link = join(r.root, "dangling.md");
    symlinkSync(join(r.root, "never-existed.md"), link);
    const out = await run(r, ["--session", CC, "--file", link, "--report"]);
    expect(out.code).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual({
      outcome: "skipped",
      reason: "missing-file",
      path: link,
    });
    expect(existsSync(join(r.root, "never-existed.md"))).toBe(false);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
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

  test("the INNER root's skip list is the one that applies", async () => {
    const outer = rig();
    const innerDir = join(outer.root, "inner");
    mkdirSync(innerDir, { recursive: true });
    const idx = join(innerDir, "index.md");
    writeFileSync(idx, "# Index\n");
    const out = await run(outer, ["--session", CC, "--file", idx], {
      WIKI_STAMP_ROOTS: `${outer.root}:${innerDir}`,
    });
    expect(out.code).toBe(0);
    expect(readFileSync(idx, "utf8")).toBe("# Index\n");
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

  test("--pr appends to prs", async () => {
    const r = rig();
    const p = r.page("projects/a.md", STAMPED);
    await run(r, ["--pr", "example-org/meadow-api#1234", "--file", p]);
    await run(r, ["--pr", "RuneLind/muninn#543", "--file", p]);
    expect(readFileSync(p, "utf8")).toContain(
      "prs: [example-org/meadow-api#1234, RuneLind/muninn#543]",
    );
  });

  test("--backfilled sets the marker, and a later --session stamp retires it", async () => {
    const r = rig();
    const p = r.page("projects/a.md", `---\nsessions: [${OC}]\n---\n\nbody\n`);
    await run(r, ["--backfilled", "2026-11-02", "--file", p]);
    expect(readFileSync(p, "utf8")).toBe(
      `---\nsessions: [${OC}]\nsessions_backfilled: 2026-11-02\n---\n\nbody\n`,
    );
    await run(r, ["--session", CC, "--file", p]);
    expect(readFileSync(p, "utf8")).toBe(`---\nsessions: [${OC}, ${CC}]\n---\n\nbody\n`);
  });

  test("--report prints ONE json line on stdout, and nothing without it", async () => {
    const r = rig();
    const p = r.page("projects/a.md", "# Page\n");
    const written = await run(r, ["--session", CC, "--file", p, "--report"]);
    expect(written.code).toBe(0);
    expect(written.stderr).toBe("");
    expect(written.stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(written.stdout)).toEqual({ outcome: "written", path: p });

    const again = await run(r, ["--session", CC, "--file", p, "--report"]);
    expect(JSON.parse(again.stdout)).toEqual({
      outcome: "unchanged",
      reason: "already-stamped",
      path: p,
    });

    const silent = await run(r, ["--session", OC, "--file", p]);
    expect(silent.stdout).toBe("");
  });

  test("--report names the reason on every refusal the caller can hit", async () => {
    const r = rig();
    const outside = join(tempDir("cu-wikistamp-rep-"), "p.md");
    writeFileSync(outside, "# P\n");
    const cases: [string[], Record<string, string>][] = [
      [["--session", CC, "--file", r.page("index.md", "# I\n")], { outcome: "skipped", reason: "skip-list" }],
      [["--session", CC, "--file", r.page("a.html", "<p/>\n")], { outcome: "skipped", reason: "not-markdown" }],
      [["--session", CC, "--file", outside], { outcome: "skipped", reason: "outside-roots" }],
      [["--session", CC, "--file", join(r.root, "nope.md")], { outcome: "skipped", reason: "missing-file" }],
      [["--session", "not a ref", "--file", r.page("b.md", "# B\n")], { outcome: "skipped", reason: "bad-ref" }],
      [["--session", CC, "--jira", "MEADOW-1", "--file", r.page("c.md", "# C\n")], { outcome: "skipped", reason: "bad-args" }],
      [["--file", r.page("d.md", "# D\n")], { outcome: "skipped", reason: "bad-args" }],
    ];
    for (const [args, want] of cases) {
      const out = await run(r, [...args, "--report"]);
      expect({ args, code: out.code, ...JSON.parse(out.stdout) }).toEqual({
        args,
        code: 0,
        path: args[args.indexOf("--file") + 1],
        ...want,
      });
    }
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
