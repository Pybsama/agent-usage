// The prepass memo SIDECAR (review 5, P5): `collectStartCwds`'s in-memory memo
// persisted beside the database so a restart's boot pass reads warm.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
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
import { startServer } from "../src/server";
import { SqliteStore } from "../src/store";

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

  test("a file that GREW since the sidecar misses on size alone (mtime pinned)", () => {
    const f = join(root, "a.jsonl");
    transcript(f, "/proj/aaa");
    collectStartCwds(root);
    saveStartCwdMemo(side);

    restart();
    transcript(f, "/proj/aaaaaaa"); // longer, same mtime
    loadStartCwdMemo(side);
    expect([...collectStartCwds(root)]).toEqual(["/proj/aaaaaaa"]);
  });

  test("a file whose mtime moved misses on mtime alone (size kept)", () => {
    const f = join(root, "a.jsonl");
    transcript(f, "/proj/aaa");
    collectStartCwds(root);
    saveStartCwdMemo(side);

    restart();
    transcript(f, "/proj/bbb", 1_700_000_500);
    loadStartCwdMemo(side);
    expect([...collectStartCwds(root)]).toEqual(["/proj/bbb"]);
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
  test("an entry with no cwd is never persisted", () => {
    transcript(join(root, "with.jsonl"), "/proj/with");
    writeFileSync(join(root, "without.jsonl"), JSON.stringify({ type: "summary", summary: "s" }) + "\n");
    collectStartCwds(root);
    expect(saveStartCwdMemo(side)?.entries).toBe(1);
    expect(rows(side, root).map((r) => r[0])).toEqual(["with.jsonl"]);
  });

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

  test("pruning is per ROOT: a pass over one mirror keeps the other's files", () => {
    const r2 = join(dir, "remote2");
    mkdirSync(r2);
    transcript(join(root, "a.jsonl"), "/proj/a");
    transcript(join(r2, "b.jsonl"), "/proj/b");
    collectStartCwds(root);
    collectStartCwds(r2);
    saveStartCwdMemo(side);

    restart();
    loadStartCwdMemo(side);
    // Only r1 passes in this "process"; a new file there forces a write.
    transcript(join(root, "a2.jsonl"), "/proj/a2");
    collectStartCwds(root);
    expect(saveStartCwdMemo(side)?.entries).toBe(3);
    expect(rows(side, r2).map((r) => r[0])).toEqual(["b.jsonl"]);
  });

  test("nothing new since the load writes nothing", () => {
    transcript(join(root, "a.jsonl"), "/proj/a");
    expect(saveStartCwdMemo(side)).toBeNull(); // no pass yet
    collectStartCwds(root);
    expect(saveStartCwdMemo(side)).not.toBeNull();
    collectStartCwds(root); // all hits, same files
    expect(saveStartCwdMemo(side)).toBeNull();

    restart();
    loadStartCwdMemo(side);
    collectStartCwds(root);
    expect(saveStartCwdMemo(side)).toBeNull();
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

  test("a persisted file rewritten with no cwd drops out at the next write", () => {
    const f = join(root, "a.jsonl");
    transcript(f, "/proj/a");
    transcript(join(root, "b.jsonl"), "/proj/b");
    collectStartCwds(root);
    saveStartCwdMemo(side);
    writeFileSync(f, JSON.stringify({ type: "summary", summary: "s" }) + "\n");
    collectStartCwds(root);
    expect(saveStartCwdMemo(side)?.entries).toBe(1);
    expect(rows(side, root).map((r) => r[0])).toEqual(["b.jsonl"]);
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

  test("written by tmp-and-rename: a hard link to the old file is left untouched", () => {
    transcript(join(root, "a.jsonl"), "/proj/a");
    collectStartCwds(root);
    saveStartCwdMemo(side);
    const before = readFileSync(side, "utf8");
    const link = join(dir, "old-link.json");
    linkSync(side, link);

    transcript(join(root, "b.jsonl"), "/proj/b");
    collectStartCwds(root);
    saveStartCwdMemo(side);
    // An in-place write would have changed the shared inode.
    expect(readFileSync(link, "utf8")).toBe(before);
    expect(rows(side, root)).toHaveLength(2);
    expect(statSync(side).ino).not.toBe(statSync(link).ino);
    expect(readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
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

  test("missing file", () => {
    expect(loadStartCwdMemo(side)).toEqual({ ok: false, reason: "no sidecar" });
  });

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
  test("first tick writes, then at most once per interval; shutdown writes what changed", () => {
    const lines: string[] = [];
    const sc = startCwdMemoSidecar(side, { roots: [root], intervalMs: 600_000, log: (l) => lines.push(l) });
    sc.load();
    transcript(join(root, "a.jsonl"), "/proj/a");
    collectStartCwds(root);
    sc.afterTick(1_000_000);
    expect(rows(side, root)).toHaveLength(1);

    transcript(join(root, "b.jsonl"), "/proj/b");
    collectStartCwds(root);
    sc.afterTick(1_000_000 + 599_999);
    expect(rows(side, root)).toHaveLength(1); // throttled
    sc.afterTick(1_000_000 + 600_000);
    expect(rows(side, root)).toHaveLength(2);

    transcript(join(root, "c.jsonl"), "/proj/c");
    collectStartCwds(root);
    sc.afterTick(1_000_000 + 600_001); // throttled
    sc.atShutdown();
    expect(rows(side, root)).toHaveLength(3);
    expect(lines.filter((l) => l.includes("written"))).toHaveLength(3);
  });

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

describe("serve wiring", () => {
  async function serve(store: SqliteStore) {
    return startServer({
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [{ dir: root, host: "macpro", remote: true }],
      rateLimitsDir: join(dir, "no-ratelimits"),
      heartbeatPath: null,
      intervalMinutes: 600,
      startCwdMemoPath: side,
    });
  }

  test("the boot pass reads the sidecar, and stop() writes what changed since", async () => {
    const f = join(root, "a.jsonl");
    transcript(f, "/proj/real");
    const { size, mtimeMs } = statSync(f);
    // Key-matching entry with a cwd the file does not hold: a boot pass that
    // LOADED it hits and leaves it; one that did not re-reads and rewrites it.
    writeFileSync(
      side,
      JSON.stringify({ v: 1, derivation: key(), roots: { [root]: [["a.jsonl", size, mtimeMs, "/from-sidecar"]] } }),
    );
    const store = new SqliteStore(join(dir, "s.db"), { host: "mini" });
    const srv = await serve(store);
    try {
      expect(rows(side, root)).toEqual([["a.jsonl", size, mtimeMs, "/from-sidecar"]]);
      // A later pass (standing in for a steady tick inside the throttle window).
      transcript(join(root, "b.jsonl"), "/proj/b");
      collectStartCwds(root);
    } finally {
      srv.stop();
      store.close();
    }
    expect(rows(side, root).map((r) => r[0]).sort()).toEqual(["a.jsonl", "b.jsonl"]);
  });

  test("a cold boot leaves a sidecar behind right after the boot tick", async () => {
    transcript(join(root, "a.jsonl"), "/proj/a");
    const store = new SqliteStore(join(dir, "s.db"), { host: "mini" });
    const srv = await serve(store);
    try {
      expect(rows(side, root).map((r) => r[3])).toEqual(["/proj/a"]);
    } finally {
      srv.stop();
      store.close();
    }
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

  test("a sidecar with no derivation key is not used", () => {
    seed("/from-sidecar", undefined);
    expect(loadStartCwdMemo(side).ok).toBe(false);
    expect([...collectStartCwds(root)]).toEqual(["/real/repo"]);
  });

  test("a sidecar whose key matches is used", () => {
    seed("/from-sidecar", key());
    expect(loadStartCwdMemo(side)).toEqual({ ok: true, entries: 1 });
    expect([...collectStartCwds(root)]).toEqual(["/from-sidecar"]);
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

  // Fix round 2: the key must be computed FROM that source, and the source
  // must hold firstCwd's body, not only its name.
  test("the key is the hash of the derivation source, which holds firstCwd's whole body", () => {
    const src = scan.startCwdDerivationSource();
    expect(key()).toBe(createHash("sha256").update(src).digest("hex").slice(0, 16));
    const first = src.slice(0, src.indexOf(API_REQUEST_LINE_PREFIX));
    expect(first).toStartWith("function firstCwd(");
    expect(first).toContain("return");
    expect(first.length).toBeGreaterThan(200);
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

  // Fix round 2: the unconfigured root's rows are not even seeded, so a pass
  // over it reads the file instead of trusting the sidecar.
  test("an unconfigured root's rows are not seeded: a pass over it reads cold", () => {
    const b = join(r2, "b.jsonl");
    const { size, mtimeMs } = statSync(b);
    writeFileSync(side, JSON.stringify({ v: 1, derivation: key(), roots: { [r2]: [["b.jsonl", size, mtimeMs, "/from-sidecar"]] } }));
    loadStartCwdMemo(side, { roots: [root] });
    expect([...collectStartCwds(r2)]).toEqual(["/proj/b"]);
  });

  test("an unconfigured root in the file is gone after the next save, though nothing else changed", () => {
    collectStartCwds(root);
    collectStartCwds(r2);
    saveStartCwdMemo(side);
    expect(Object.keys(JSON.parse(readFileSync(side, "utf8")).roots).sort()).toEqual([root, r2].sort());

    restart();
    const sc = startCwdMemoSidecar(side, { roots: [root], log: () => {} });
    sc.load();
    collectStartCwds(root); // all hits
    sc.atShutdown();
    expect(Object.keys(JSON.parse(readFileSync(side, "utf8")).roots)).toEqual([root]);
    expect(rows(side, root).map((r) => r[0])).toEqual(["a.jsonl"]);
  });
});

// Fix round 1, finding 3.
describe("a failed write starts the interval too", () => {
  test("an unwritable target is attempted once per interval; shutdown still tries", () => {
    const lines: string[] = [];
    mkdirSync(side); // a directory where the file should go
    const sc = startCwdMemoSidecar(side, { roots: [root], intervalMs: 600_000, log: (l) => lines.push(l) });
    transcript(join(root, "a.jsonl"), "/proj/a");
    collectStartCwds(root);
    sc.afterTick(1_000_000);
    sc.afterTick(1_000_000 + 60_000);
    sc.afterTick(1_000_000 + 120_000);
    expect(lines.filter((l) => l.includes("write failed (tick)"))).toHaveLength(1);
    sc.afterTick(1_000_000 + 600_000);
    expect(lines.filter((l) => l.includes("write failed (tick)"))).toHaveLength(2);
    sc.atShutdown();
    expect(lines.filter((l) => l.includes("write failed (shutdown)"))).toHaveLength(1);
  });
});
