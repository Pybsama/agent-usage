import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
  statSync,
  utimesSync,
  chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  UsageScanner,
  collectStartCwds,
  resetStartCwdMemo,
  walkJsonl,
  type CursorStore,
  type FileCursor,
} from "../src/scan";

/** The chunk `firstCwd` reads with; two fixtures below straddle its boundary. */
const CHUNK = 64 * 1024;

/** One transcript line carrying a `cwd`. */
function cwdLine(cwd: string): string {
  return JSON.stringify({ type: "user", cwd, message: { role: "user" } });
}

/** A `pad`-byte transcript line with NO cwd, so the head read has to continue. */
function fatLineWithoutCwd(pad: number): string {
  return JSON.stringify({ type: "summary", summary: "x".repeat(pad) });
}

/** Set a file's mtime to an explicit epoch-seconds value. */
function setMtime(file: string, epochSec: number): void {
  utimesSync(file, epochSec, epochSec);
}

/** A cursor store shared across scanners, standing in for the SQLite one. */
class MemCursors implements CursorStore {
  readonly map = new Map<string, FileCursor>();
  get(file: string): FileCursor | undefined {
    return this.map.get(file);
  }
  set(file: string, cursor: FileCursor): void {
    this.map.set(file, cursor);
  }
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-prepass-"));
  resetStartCwdMemo();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  resetStartCwdMemo();
});

describe("collectStartCwds head read", () => {
  test("resolves a cwd past one 64 KB chunk, skips cwd-less files, strips worktrees", () => {
    mkdirSync(join(dir, "a"));
    mkdirSync(join(dir, "b"));
    mkdirSync(join(dir, "c"));

    // The first cwd sits well past 65,536 bytes: two ~40 KB cwd-less lines come
    // first, so a head read that stopped at one chunk would miss it entirely.
    const deep = join(dir, "a", "deep.jsonl");
    writeFileSync(
      deep,
      [
        fatLineWithoutCwd(40_000),
        fatLineWithoutCwd(40_000),
        cwdLine("/Users/rune/source/private/deep-project"),
      ].join("\n") + "\n",
    );
    // Pin the premise rather than trusting the padding arithmetic: the first
    // chunk must carry no cwd at all, or this file tests nothing.
    const head = readFileSync(deep).subarray(0, CHUNK).toString("utf8");
    expect(head).not.toContain("cwd");
    expect(statSync(deep).size).toBeGreaterThan(CHUNK);

    // No cwd anywhere — contributes nothing rather than an undefined entry.
    writeFileSync(
      join(dir, "b", "nocwd.jsonl"),
      [fatLineWithoutCwd(10), fatLineWithoutCwd(10)].join("\n") + "\n",
    );

    // A worktree cwd collapses onto the project it was cut from.
    writeFileSync(
      join(dir, "c", "wt.jsonl"),
      cwdLine(
        "/Users/rune/source/private/claude-usage/.claude/worktrees/agent-7/src",
      ) + "\n",
    );

    expect([...collectStartCwds(dir)].sort()).toEqual([
      "/Users/rune/source/private/claude-usage",
      "/Users/rune/source/private/deep-project",
    ]);
  });

  test("a multi-byte character straddling the chunk boundary decodes intact", () => {
    // `æ` is two bytes (C3 A6). Lay the file out so the FIRST of them is the
    // last byte of chunk 1 and the second is the first byte of chunk 2. Decoded
    // per chunk, each half becomes its own U+FFFD and the cwd comes back as
    // "bl<fffd><fffd>bær".
    const target = "/Users/rune/source/private/blæbær";
    const line = cwdLine(target);
    const splitAt = Buffer.from(line, "utf8").indexOf(0xc3); // the `æ`'s lead byte
    expect(splitAt).toBeGreaterThan(0);

    // padLine + "\n" + line, sized so that lead byte lands at CHUNK - 1.
    const wantPad = CHUNK - 2 - splitAt; // -1 newline, -1 for the byte itself
    const base = Buffer.byteLength(fatLineWithoutCwd(0), "utf8");
    const padLine = fatLineWithoutCwd(wantPad - base);
    expect(Buffer.byteLength(padLine, "utf8")).toBe(wantPad);

    const file = join(dir, "utf8.jsonl");
    writeFileSync(file, padLine + "\n" + line + "\n");

    // Pin the premise: the character really does straddle the boundary.
    const bytes = readFileSync(file);
    expect(bytes[CHUNK - 1]).toBe(0xc3);
    expect(bytes[CHUNK]).toBe(0xa6);

    expect([...collectStartCwds(dir)]).toEqual([target]);
  });
});

describe("collectStartCwds memo, keyed on (path, size, mtimeMs)", () => {
  /**
   * The memo is only observable through a rewrite the memo is DESIGNED to miss:
   * same path, same byte length, same mtime, different bytes. A memoised pass
   * keeps the first cwd; an unmemoised one re-reads and reports the second.
   * That is the accepted-staleness residual, pinned as behaviour.
   */
  test("a key-identical rewrite is NOT re-read", () => {
    const file = join(dir, "s.jsonl");
    writeFileSync(file, cwdLine("/Users/rune/source/private/aaa") + "\n");
    setMtime(file, 1_700_000_000);

    expect([...collectStartCwds(dir)]).toEqual([
      "/Users/rune/source/private/aaa",
    ]);
    const sizeBefore = statSync(file).size;

    // Same length, same mtime, different cwd.
    writeFileSync(file, cwdLine("/Users/rune/source/private/bbb") + "\n");
    setMtime(file, 1_700_000_000);
    expect(statSync(file).size).toBe(sizeBefore);

    expect([...collectStartCwds(dir)]).toEqual([
      "/Users/rune/source/private/aaa",
    ]);
  });

  test("a changed mtime IS re-read", () => {
    const file = join(dir, "s.jsonl");
    writeFileSync(file, cwdLine("/Users/rune/source/private/aaa") + "\n");
    setMtime(file, 1_700_000_000);
    expect([...collectStartCwds(dir)]).toEqual([
      "/Users/rune/source/private/aaa",
    ]);

    writeFileSync(file, cwdLine("/Users/rune/source/private/bbb") + "\n");
    setMtime(file, 1_700_000_099);

    expect([...collectStartCwds(dir)]).toEqual([
      "/Users/rune/source/private/bbb",
    ]);
  });

  test("a changed size IS re-read even at an unchanged mtime", () => {
    const file = join(dir, "s.jsonl");
    writeFileSync(file, cwdLine("/Users/rune/source/private/aaa") + "\n");
    setMtime(file, 1_700_000_000);
    expect([...collectStartCwds(dir)]).toEqual([
      "/Users/rune/source/private/aaa",
    ]);
    const sizeBefore = statSync(file).size;

    // Longer path -> longer file, mtime pinned back to the memoised value.
    writeFileSync(file, cwdLine("/Users/rune/source/private/bbbbbbb") + "\n");
    setMtime(file, 1_700_000_000);
    expect(statSync(file).size).toBeGreaterThan(sizeBefore);

    expect([...collectStartCwds(dir)]).toEqual([
      "/Users/rune/source/private/bbbbbbb",
    ]);
  });

  test("the memo survives across roots and is per-path", () => {
    mkdirSync(join(dir, "r1"));
    mkdirSync(join(dir, "r2"));
    const f1 = join(dir, "r1", "s.jsonl");
    const f2 = join(dir, "r2", "s.jsonl");
    writeFileSync(f1, cwdLine("/one") + "\n");
    writeFileSync(f2, cwdLine("/two") + "\n");
    setMtime(f1, 1_700_000_000);
    setMtime(f2, 1_700_000_000);

    expect([...collectStartCwds(join(dir, "r1"))]).toEqual(["/one"]);
    expect([...collectStartCwds(join(dir, "r2"))]).toEqual(["/two"]);

    // Same basename, same size, same mtime, different path: a memo keyed on
    // anything less than the full path would answer "/one" here.
    writeFileSync(f2, cwdLine("/six") + "\n");
    setMtime(f2, 1_700_000_001);
    expect([...collectStartCwds(join(dir, "r2"))]).toEqual(["/six"]);
    expect([...collectStartCwds(join(dir, "r1"))]).toEqual(["/one"]);
  });

  test("a memo HIT returns the worktree-stripped root, not the raw cwd", () => {
    const file = join(dir, "wt.jsonl");
    writeFileSync(
      file,
      cwdLine(
        "/Users/rune/source/private/claude-usage/.claude/worktrees/agent-7/src",
      ) + "\n",
    );
    setMtime(file, 1_700_000_000);

    // First pass is a MISS: it reads and strips.
    expect([...collectStartCwds(dir)]).toEqual([
      "/Users/rune/source/private/claude-usage",
    ]);
    // Second pass is a HIT on an untouched file — the same answer has to come
    // back off the memo, which is only true if what was stored is the STRIPPED
    // cwd (or the hit path strips too; storing it stripped is the cheaper half).
    expect([...collectStartCwds(dir)]).toEqual([
      "/Users/rune/source/private/claude-usage",
    ]);
  });

  test("resetStartCwdMemo forgets everything", () => {
    const file = join(dir, "s.jsonl");
    writeFileSync(file, cwdLine("/Users/rune/source/private/aaa") + "\n");
    setMtime(file, 1_700_000_000);
    expect([...collectStartCwds(dir)]).toEqual([
      "/Users/rune/source/private/aaa",
    ]);

    writeFileSync(file, cwdLine("/Users/rune/source/private/bbb") + "\n");
    setMtime(file, 1_700_000_000);

    resetStartCwdMemo();
    expect([...collectStartCwds(dir)]).toEqual([
      "/Users/rune/source/private/bbb",
    ]);
  });

  test("a file that could not be OPENED is not memoised as cwd-less", () => {
    const file = join(dir, "locked.jsonl");
    writeFileSync(file, cwdLine("/Users/rune/source/private/locked") + "\n");
    setMtime(file, 1_700_000_000);

    chmodSync(file, 0o000);
    // Precondition: the mode actually denies this process. As root, or on a
    // filesystem that ignores mode bits, it does not and the probe proves
    // nothing — so assert it rather than assume it.
    let denied = true;
    try {
      readFileSync(file);
      denied = false;
    } catch {
      /* expected */
    }
    if (!denied) {
      chmodSync(file, 0o644);
      return; // skipped: mode bits are not enforced for this user
    }

    const before = statSync(file);
    expect([...collectStartCwds(dir)]).toEqual([]);

    chmodSync(file, 0o644);
    // `chmod` moves ctime only. The memo key is (size, mtimeMs), so nothing the
    // recovery below could be attributed to has changed: had the failed open
    // been memoised as "no cwd", it would stay that way for the process
    // lifetime and no later tick would ever retry the file.
    const after = statSync(file);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);

    expect([...collectStartCwds(dir)]).toEqual([
      "/Users/rune/source/private/locked",
    ]);
  });
});

describe("collectStartCwds with a pre-walked file list", () => {
  function threeFiles(): string[] {
    mkdirSync(join(dir, "a"));
    mkdirSync(join(dir, "b"));
    mkdirSync(join(dir, "c"));
    const files = ["a", "b", "c"].map((d) => join(dir, d, "s.jsonl"));
    files.forEach((f, i) => writeFileSync(f, cwdLine(`/proj-${i}`) + "\n"));
    return files;
  }

  test("the passed list is what gets read, not the tree", () => {
    const files = threeFiles();
    // One of the three. A caller-supplied list that is ignored — an extra
    // argument JavaScript happily drops — would walk the tree and answer three.
    expect([...collectStartCwds(dir, [files[0]!])]).toEqual(["/proj-0"]);
  });

  test("passing the full walk equals the one-arg form", () => {
    threeFiles();
    const walked = [...walkJsonl(dir)];
    const oneArg = [...collectStartCwds(dir)].sort();
    resetStartCwdMemo();
    const twoArg = [...collectStartCwds(dir, walked)].sort();
    expect(oneArg).toEqual(["/proj-0", "/proj-1", "/proj-2"]);
    expect(twoArg).toEqual(oneArg);
  });
});

describe("remote pre-pass boot priming", () => {
  function remoteRoot(): void {
    mkdirSync(join(dir, "proj"));
    for (let i = 0; i < 5; i++) {
      writeFileSync(
        join(dir, "proj", `s${i}.jsonl`),
        cwdLine(`/remote/machine/proj-${i}`) + "\n",
      );
    }
  }

  /**
   * One pass of a FRESH scanner over shared (persisted-stand-in) cursors, the
   * shape `runIngest` has: a scanner per tick, cursors that outlive it.
   * `prime` is `IngestSources.primeStartCwds`; leaving it off is the one-shot
   * `ingest`/`sync` shape.
   */
  function scanOnce(
    cursors: MemCursors,
    opts: { prime?: boolean; root?: string } = {},
  ): number {
    const scanner = new UsageScanner({
      cursors,
      primeStartCwds: opts.prime ?? false,
    });
    scanner.scan([{ dir: opts.root ?? dir, host: "macpro", remote: true }]);
    return scanner.prepassMs;
  }

  /**
   * The cursor gate is persisted; the memo is not. A serve restart while the
   * mirror is idle therefore reaches a tick with every cursor current and a
   * COLD memo — and if the gate won there, the ~10 s cold read would be
   * deferred onto whichever later tick the mirror first moves on, i.e. a
   * `phase="steady"` tick whose scrape it then censors.
   */
  test("a cold memo runs the pre-pass even with every cursor current", () => {
    remoteRoot();
    const cursors = new MemCursors();

    // Boot of process 1: gate open (no cursors at all), memo cold.
    expect(scanOnce(cursors, { prime: true })).toBeGreaterThan(0);
    expect(cursors.map.size).toBe(5);

    // Same process, nothing moved: gate shut, memo warm -> not reached.
    expect(scanOnce(cursors, { prime: true })).toBe(0);

    // Process 2 over the SAME persisted cursors. Still nothing moved, so the
    // gate is still shut, but the memo is cold again: the cold read has to land
    // here, on the boot tick.
    resetStartCwdMemo();
    expect(scanOnce(cursors, { prime: true })).toBeGreaterThan(0);

    // ...and only here. The next tick of process 2 is gated again.
    expect(scanOnce(cursors, { prime: true })).toBe(0);
  });

  test("priming is OPT-IN: without it a cold memo stays behind the gate", () => {
    remoteRoot();
    const cursors = new MemCursors();

    // A serve process boots and primes, leaving a cursor per file behind.
    expect(scanOnce(cursors, { prime: true })).toBeGreaterThan(0);
    expect(cursors.map.size).toBe(5);

    // Now a ONE-SHOT `ingest`/`sync`: its own process, so the memo is cold, but
    // every cursor is current and it has no later pass to spend a warm memo on.
    // Priming here is the ~10 s cold read bought for nothing, so the gate wins —
    // the behaviour this root had before the memo landed.
    resetStartCwdMemo();
    expect(scanOnce(cursors)).toBe(0);

    // The FLAG is what decides it, not the memo's state: same cold memo, same
    // current cursors, priming on, and the pre-pass runs.
    expect(scanOnce(cursors, { prime: true })).toBeGreaterThan(0);
    // Once per root per process — the next primed pass is gated again.
    expect(scanOnce(cursors, { prime: true })).toBe(0);
  });

  test("priming is per ROOT: a second mirror primes over a non-empty memo", () => {
    const r1 = join(dir, "r1");
    const r2 = join(dir, "r2");
    for (const r of [r1, r2]) {
      mkdirSync(join(r, "proj"), { recursive: true });
      for (let i = 0; i < 3; i++) {
        writeFileSync(
          join(r, "proj", `s${i}.jsonl`),
          cwdLine(`/remote/machine${r.length}/proj-${i}`) + "\n",
        );
      }
    }
    const cursors = new MemCursors();

    // Process 1 primes both mirrors and persists all six cursors.
    expect(scanOnce(cursors, { prime: true, root: r1 })).toBeGreaterThan(0);
    expect(scanOnce(cursors, { prime: true, root: r2 })).toBeGreaterThan(0);
    expect(cursors.map.size).toBe(6);

    // Process 2. r1 goes first and fills the memo...
    resetStartCwdMemo();
    expect(scanOnce(cursors, { prime: true, root: r1 })).toBeGreaterThan(0);

    // ...and now r2, by another scanner, over a memo that is no longer empty
    // and cursors that are all current. The ONLY thing that can open the gate
    // here is "r2 has not been primed in this process": a `cold` derived from
    // the memo being empty reads false, skips r2's mirror entirely, and leaves
    // its cold read for whichever later steady tick that mirror first moves on.
    expect(scanOnce(cursors, { prime: true, root: r2 })).toBeGreaterThan(0);
  });
});
