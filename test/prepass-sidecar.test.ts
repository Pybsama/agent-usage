// The prepass memo SIDECAR (review 5, P5): `collectStartCwds`'s in-memory memo
// persisted beside the database so a restart's boot pass reads warm.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectStartCwds,
  loadStartCwdMemo,
  resetStartCwdMemo,
  saveStartCwdMemo,
  startCwdMemoSidecar,
} from "../src/scan";
// Namespace import for the derivation-key exports, so this file still loads
// against code that lacks them (the red run of fix round 1).
import * as scan from "../src/scan";
import { stripWorktree } from "../src/project";
import { API_REQUEST_LINE_PREFIX, isApiRequestLine } from "../src/parse";

function cwdLine(cwd: string): string {
  return JSON.stringify({ type: "user", cwd, message: { role: "user" } });
}

/** Write a transcript whose first cwd is `cwd`, at a pinned mtime. */
function transcript(file: string, cwd: string, mtimeSec = 1_700_000_000): void {
  writeFileSync(file, cwdLine(cwd) + "\n");
  utimesSync(file, mtimeSec, mtimeSec);
}

/** The sidecar's rows for `root`, as written. */
function rows(path: string, root: string): Array<[string, number, number, string]> {
  return JSON.parse(readFileSync(path, "utf8")).roots[root] ?? [];
}

/** The current derivation key ("" where the code under test has none). */
const key = (): string => scan.startCwdDerivationKey?.() ?? "";

/** A new process: the in-memory memo is gone, only the sidecar remains. */
const restart = resetStartCwdMemo;

let dir: string;
let root: string;
let side: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-sidecar-"));
  root = join(dir, "remote");
  mkdirSync(root);
  side = join(dir, "prepass-memo.json");
  resetStartCwdMemo();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  resetStartCwdMemo();
});

describe("sidecar round trip", () => {
  test("a loaded entry is a HIT: a key-identical rewrite after restart keeps the sidecar's cwd", () => {
    const f = join(root, "a.jsonl");
    transcript(f, "/proj/aaa");
    expect([...collectStartCwds(root)]).toEqual(["/proj/aaa"]);
    expect(saveStartCwdMemo(side)?.entries).toBe(1);

    restart();
    // Same length, same mtime, different bytes: only a memo hit returns aaa.
    transcript(f, "/proj/bbb");
    expect(loadStartCwdMemo(side)).toEqual({ ok: true, entries: 1 });
    expect([...collectStartCwds(root)]).toEqual(["/proj/aaa"]);
  });

  test("only the changed file misses; the others keep their sidecar cwd", () => {
    for (const n of ["a", "b", "c"]) transcript(join(root, `${n}.jsonl`), `/proj/${n}`);
    collectStartCwds(root);
    saveStartCwdMemo(side);

    restart();
    // b and c rewritten key-identically (a hit would hide this), a grown.
    transcript(join(root, "a.jsonl"), "/proj/a-grown");
    transcript(join(root, "b.jsonl"), "/proj/x");
    transcript(join(root, "c.jsonl"), "/proj/y");
    loadStartCwdMemo(side);
    expect([...collectStartCwds(root)].sort()).toEqual(["/proj/a-grown", "/proj/b", "/proj/c"]);
  });
});

describe("what the sidecar holds", () => {

  test("a file rsync deleted drops out at the next write", () => {
    transcript(join(root, "keep.jsonl"), "/proj/keep");
    transcript(join(root, "gone.jsonl"), "/proj/gone");
    collectStartCwds(root);
    saveStartCwdMemo(side);
    expect(rows(side, root).map((r) => r[0]).sort()).toEqual(["gone.jsonl", "keep.jsonl"]);

    rmSync(join(root, "gone.jsonl"));
    collectStartCwds(root);
    expect(saveStartCwdMemo(side)?.entries).toBe(1);
    expect(rows(side, root).map((r) => r[0])).toEqual(["keep.jsonl"]);
  });

  test("a warm boot that re-reads only cwd-less files writes nothing", () => {
    transcript(join(root, "with.jsonl"), "/proj/with");
    writeFileSync(join(root, "without.jsonl"), JSON.stringify({ type: "summary", summary: "s" }) + "\n");
    collectStartCwds(root);
    expect(saveStartCwdMemo(side)?.entries).toBe(1);

    restart();
    loadStartCwdMemo(side);
    // without.jsonl was never persisted, so this pass misses on it.
    collectStartCwds(root);
    expect(saveStartCwdMemo(side)).toBeNull();
  });

  // Fix round 2: an all-slash cwd strips to "", which the load refuses, so
  // it must neither be written nor mark the memo changed.
  test("a cwd that strips to empty is neither written nor a reason to write", () => {
    transcript(join(root, "a.jsonl"), "/proj/a");
    transcript(join(root, "slash.jsonl"), "//");
    collectStartCwds(root);
    saveStartCwdMemo(side);
    expect(rows(side, root).map((r) => r[0])).toEqual(["a.jsonl"]);
    restart();
    loadStartCwdMemo(side);
    collectStartCwds(root);
    expect(saveStartCwdMemo(side)).toBeNull();
  });

  test("a re-read file with the same path set still forces a write", () => {
    const f = join(root, "a.jsonl");
    transcript(f, "/proj/aaa");
    collectStartCwds(root);
    saveStartCwdMemo(side);
    transcript(f, "/proj/aaaaaaa");
    collectStartCwds(root);
    expect(saveStartCwdMemo(side)).not.toBeNull();
    expect(rows(side, root)[0]![3]).toBe("/proj/aaaaaaa");
  });

});

describe("a bad sidecar falls back to the full pass", () => {
  for (const [name, body] of [
    ["truncated", '{"v":1,"roots":{"R":[["a.jsonl",1'],
    ["wrong version", '{"v":2,"roots":{}}'],
    ["not an object", "[]"],
  ] as const) {
    test(name, () => {
      const f = join(root, "a.jsonl");
      transcript(f, "/proj/real");
      writeFileSync(side, body.replace("R", root));
      expect(loadStartCwdMemo(side).ok).toBe(false);
      expect([...collectStartCwds(root)]).toEqual(["/proj/real"]);
    });
  }

  // Fix round 1, finding 2: `typeof [] === "object"`, and a non-array value
  // was skipped rather than refusing the file.
  for (const [name, roots] of [
    ["roots as an array", (r: string) => [[r, 1, 1, "/x"]]],
    ["roots as an object of strings", (r: string) => ({ [r]: "str" })],
  ] as const) {
    test(name, () => {
      writeFileSync(side, JSON.stringify({ v: 1, derivation: key(), roots: roots(root) }));
      expect(loadStartCwdMemo(side)).toEqual({ ok: false, reason: "unrecognised sidecar shape" });
    });
  }

  test("a malformed ENTRY is skipped alone", () => {
    transcript(join(root, "a.jsonl"), "/proj/a");
    transcript(join(root, "b.jsonl"), "/proj/b");
    const { size, mtimeMs } = statSync(join(root, "a.jsonl"));
    writeFileSync(
      side,
      JSON.stringify({
        v: 1,
        derivation: key(),
        roots: { [root]: [["a.jsonl", size, mtimeMs, "/from-sidecar"], ["b.jsonl", "big", mtimeMs, "/bad"]] },
      }),
    );
    expect(loadStartCwdMemo(side)).toEqual({ ok: true, entries: 1 });
    expect([...collectStartCwds(root)].sort()).toEqual(["/from-sidecar", "/proj/b"]);
  });
});

describe("startCwdMemoSidecar throttle", () => {

  test("a failed write is logged, not thrown", () => {
    const lines: string[] = [];
    mkdirSync(side); // a directory where the file should go
    const sc = startCwdMemoSidecar(side, { roots: [root], log: (l) => lines.push(l) });
    transcript(join(root, "a.jsonl"), "/proj/a");
    collectStartCwds(root);
    expect(() => sc.afterTick(0)).not.toThrow();
    expect(() => sc.atShutdown()).not.toThrow();
    expect(lines.some((l) => l.includes("write failed"))).toBe(true);
  });
});

// Fix round 1, finding 1: a loaded entry is a hit on (size, mtimeMs) alone, so
// the file must say which code derived its cwds.
describe("derivation key", () => {
  /** A sidecar holding `cwd` for root/a.jsonl at its real size and mtime. */
  function seed(cwd: string, derivation: string | undefined): void {
    const f = join(root, "a.jsonl");
    transcript(f, "/real/repo");
    const { size, mtimeMs } = statSync(f);
    writeFileSync(side, JSON.stringify({ v: 1, derivation, roots: { [root]: [["a.jsonl", size, mtimeMs, cwd]] } }));
  }

  test("a sidecar derived by different code is not used: cold pass, then rewritten", () => {
    // An old-style cwd, as a pre-strip derivation would have stored it.
    seed("/real/repo/.claude/worktrees/agent-1", "0000000000000000");
    expect(loadStartCwdMemo(side)).toEqual({ ok: false, reason: "derived by different code" });
    expect([...collectStartCwds(root)]).toEqual(["/real/repo"]);
    expect(saveStartCwdMemo(side)?.entries).toBe(1);
    const body = JSON.parse(readFileSync(side, "utf8"));
    expect(body.derivation).toBe(key());
    expect(body.roots[root]).toEqual([["a.jsonl", expect.any(Number), expect.any(Number), "/real/repo"]]);
  });

  test("the key covers every function on the derivation path", () => {
    const src = scan.startCwdDerivationSource();
    for (const part of [
      "function firstCwd(",
      API_REQUEST_LINE_PREFIX,
      String(isApiRequestLine),
      String(stripWorktree),
      "function trimSlash(",
      "worktrees",
      String(collectStartCwds),
    ]) {
      expect(src).toContain(part);
    }
    expect(key()).toMatch(/^[0-9a-f]{16}$/);
  });

});

// Fix round 1, finding 2: rows for a root that is no longer configured.
describe("only configured roots", () => {
  let r2: string;
  beforeEach(() => {
    r2 = join(dir, "remote-old");
    mkdirSync(r2);
    transcript(join(root, "a.jsonl"), "/proj/a");
    transcript(join(r2, "b.jsonl"), "/proj/b");
  });

  test("a write keeps only the configured roots", () => {
    collectStartCwds(root);
    collectStartCwds(r2);
    expect(saveStartCwdMemo(side, { roots: [root] })?.entries).toBe(1);
    expect(Object.keys(JSON.parse(readFileSync(side, "utf8")).roots)).toEqual([root]);
  });

  test("a load seeds only the configured roots", () => {
    collectStartCwds(root);
    collectStartCwds(r2);
    saveStartCwdMemo(side);

    restart();
    expect(loadStartCwdMemo(side, { roots: [root] })).toEqual({ ok: true, entries: 1 });
  });

});

