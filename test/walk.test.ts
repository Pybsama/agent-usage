// A SYMLINKED TRANSCRIPT IS A TRANSCRIPT — as long as it stays inside the root
// being walked. Both halves are pinned here, for all three JSONL walkers.
//
// `readdirSync(…, { withFileTypes: true })` does not follow links: a `Dirent`
// for one answers false to `isFile()` and false to `isDirectory()`, so the
// `entry.isFile() && entry.name.endsWith(".jsonl")` all three walkers shared
// dropped it on the floor — no error, no count, nothing to notice it by.
//
// And the other half, which is a data-corruption rule rather than a coverage
// one: `rsync -a` mirrors a symlink verbatim, so a link in the macpro mirror
// naming an absolute path RESOLVES ON THIS MACHINE. Walking it files a mini
// transcript under the macpro root, and `host = excluded.host` relabels every
// row it produced — the 2026-07-07 corruption class. The last case in this file
// is that A/B, with the row counts per host.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { CodexRolloutScanner } from "../src/codex-ingest";
import { readCodexWeeklyUsage } from "../src/codex-usage";
import { UsageScanner, walkJsonl } from "../src/scan";
import { SqliteStore } from "../src/store";
import { jsonlEntryTest, resetEscapedLogForTest } from "../src/walk";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-walk-"));
  resetEscapedLogForTest();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** The `Dirent` for one name in `dir` — the object the walkers actually see. */
function direntOf(base: string, name: string) {
  return readdirSync(base, { withFileTypes: true }).find((e) => e.name === name)!;
}

/** Collect `console.warn` for the duration of one call, always restoring it. */
function withWarnSpy<T>(fn: (lines: string[]) => T): T {
  const lines: string[] = [];
  const real = console.warn;
  console.warn = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    return fn(lines);
  } finally {
    console.warn = real;
  }
}

describe("jsonlEntryTest", () => {
  test("accepts a regular file, a symlink to one inside the root, and nothing else", () => {
    const root = join(dir, "root");
    mkdirSync(root);
    const real = join(root, "real.jsonl");
    writeFileSync(real, "{}\n");
    writeFileSync(join(root, "notes.txt"), "x");
    mkdirSync(join(root, "sub.jsonl")); // a DIRECTORY that happens to be named so
    symlinkSync(real, join(root, "link.jsonl"));
    symlinkSync(join(root, "gone.jsonl"), join(root, "dangling.jsonl"));
    symlinkSync(join(root, "sub.jsonl"), join(root, "dirlink.jsonl"));
    symlinkSync(real, join(root, "link.txt"));
    // The one that must be refused: a link out of the root entirely, which is
    // what an `rsync -a` mirror of another machine's tree carries.
    const outside = join(dir, "elsewhere.jsonl");
    writeFileSync(outside, "{}\n");
    symlinkSync(outside, join(root, "escapes.jsonl"));

    const isEntry = jsonlEntryTest(root);
    const is = (n: string) => isEntry(direntOf(root, n), join(root, n));
    // ONE object, ONE assertion: eight sequential `expect`s let the first
    // failure hide the other seven, and every reading here is part of the same
    // rule.
    expect({
      // The ordinary case.
      "real.jsonl": is("real.jsonl"),
      // THE ONE THAT WAS BEING DROPPED.
      "link.jsonl": is("link.jsonl"),
      // THE ONE THAT WAS RELABELLING HOSTS: it resolves, and it resolves
      // outside the tree this walk is attributing rows to.
      "escapes.jsonl": is("escapes.jsonl"),
      // A link that resolves to nothing is not a file — refused HERE rather
      // than left to fail at read time, where two of the three callers would
      // count it as an unreadable transcript.
      "dangling.jsonl": is("dangling.jsonl"),
      // A link to a DIRECTORY is not a file either, whatever it is named. The
      // callers recurse on `isDirectory()` themselves, and following linked
      // directories is how a walker meets a cycle.
      "dirlink.jsonl": is("dirlink.jsonl"),
      // The extension still decides, before any `stat` is spent.
      "notes.txt": is("notes.txt"),
      "link.txt": is("link.txt"),
      "sub.jsonl": is("sub.jsonl"),
    }).toEqual({
      "real.jsonl": true,
      "link.jsonl": true,
      "escapes.jsonl": false,
      "dangling.jsonl": false,
      "dirlink.jsonl": false,
      "notes.txt": false,
      "link.txt": false,
      "sub.jsonl": false,
    });
  });

  test("a link that leaves the root and comes back is inside it", () => {
    // Containment is about where the link RESOLVES, not about how it gets
    // there: `<root>/a/../../root/real.jsonl` leaves the root as a string and
    // lands back in it as a path, and this repo's own fixture trees are wired
    // with exactly such relative hops. `realpath` on both sides is what makes
    // the two agree — and it is also why `/tmp`, a link to `/private/tmp` on
    // this machine, does not refuse every honest link created under it.
    const root = join(dir, "root");
    const deep = join(root, "a", "b");
    mkdirSync(deep, { recursive: true });
    const real = join(root, "real.jsonl");
    writeFileSync(real, "{}\n");
    symlinkSync(join(deep, "..", "..", "..", "root", "real.jsonl"), join(deep, "link.jsonl"));
    const isEntry = jsonlEntryTest(root);
    expect(isEntry(direntOf(deep, "link.jsonl"), join(deep, "link.jsonl"))).toBe(true);
  });

  test("a sibling root whose NAME is a prefix of this one is still outside it", () => {
    // `insideRoot`'s `+ sep`, and the pair that makes it load-bearing rather
    // than tidy: the mirror roots are `data/remote/<host>/`, and `mac` is a
    // prefix of `macpro`. A bare `startsWith` reads
    // `…/remote/macpro/session.jsonl` as inside `…/remote/mac` and accepts the
    // link — the 2026-07-07 relabel again, between two mirrors this time.
    const mac = join(dir, "remote", "mac");
    const macpro = join(dir, "remote", "macpro");
    mkdirSync(mac, { recursive: true });
    mkdirSync(macpro, { recursive: true });
    const theirs = join(macpro, "session.jsonl");
    writeFileSync(theirs, "{}\n");
    symlinkSync(theirs, join(mac, "session.jsonl"));

    const link = join(mac, "session.jsonl");
    expect(jsonlEntryTest(mac)(direntOf(mac, "session.jsonl"), link)).toBe(false);
  });

  test("two roots in sequence each get their OWN containment answer", () => {
    // The predicate closes over ONE root's realpath, so this is the shape any
    // cache across walks would have to survive: a stale answer that kept the
    // FIRST root would judge every later root's links against it — here, the
    // escaping link in `b` resolves inside `a` and would be accepted. The
    // third reading is `a` again, so an answer that never refreshes fails too.
    const rootA = join(dir, "a");
    const rootB = join(dir, "b");
    mkdirSync(rootA);
    mkdirSync(rootB);
    const inA = join(rootA, "real.jsonl");
    writeFileSync(inA, "{}\n");
    symlinkSync(inA, join(rootA, "link.jsonl"));
    symlinkSync(inA, join(rootB, "link.jsonl"));

    const ask = (root: string) =>
      jsonlEntryTest(root)(direntOf(root, "link.jsonl"), join(root, "link.jsonl"));
    expect({ a: ask(rootA), b: ask(rootB), aAgain: ask(rootA) }).toEqual({
      a: true,
      b: false,
      aAgain: true,
    });
  });

  test("an entry readdir could not type is resolved with lstat", () => {
    // LINUX ONLY, AND UNREACHABLE ON THIS REPO'S CI. A filesystem whose
    // `readdir` returns `DT_UNKNOWN` (some network and fuse mounts) hands back
    // a `Dirent` that answers false to `isFile()`, `isSymbolicLink()` AND
    // `isDirectory()` — so the predicate's first two questions both say no and
    // an ordinary transcript is skipped with nothing to notice it by. macOS
    // always types its entries, so the only way to see that shape here is to
    // build it: this is the `Dirent` that filesystem would produce.
    const root = join(dir, "root");
    mkdirSync(root);
    const real = join(root, "real.jsonl");
    writeFileSync(real, "{}\n");
    const untyped = {
      name: "real.jsonl",
      isFile: () => false,
      isSymbolicLink: () => false,
      isDirectory: () => false,
    } as unknown as Dirent;
    const isEntry = jsonlEntryTest(root);
    expect(isEntry(untyped, real)).toBe(true);

    // ...and the fallback answers the containment question too, rather than
    // waving an untyped entry through: this one is a link out of the root.
    const outside = join(dir, "elsewhere.jsonl");
    writeFileSync(outside, "{}\n");
    const escapes = join(root, "escapes.jsonl");
    symlinkSync(outside, escapes);
    const untypedLink = { ...untyped, name: "escapes.jsonl" } as unknown as Dirent;
    expect(jsonlEntryTest(root)(untypedLink, escapes)).toBe(false);
  });
});

describe("the refused-link log", () => {
  // The line is a heads-up, not an audit trail, and a walk runs every five
  // minutes for the life of a serve process — so it is deduped per path and
  // capped. Both are invisible to every other case in this file, which reads
  // only the predicate's boolean: without a spy on `console.warn` the log can
  // be deleted outright and nothing goes red.

  test("names the link AND its target, once per path, until the seam clears it", () => {
    const root = join(dir, "root");
    mkdirSync(root);
    const outside = join(dir, "outside.jsonl");
    writeFileSync(outside, "{}\n");
    const link = join(root, "escapes.jsonl");
    symlinkSync(outside, link);
    const isEntry = jsonlEntryTest(root);
    const ask = () => isEntry(direntOf(root, "escapes.jsonl"), link);

    const seen = withWarnSpy((lines) => {
      ask();
      ask();
      ask();
      const afterThree = lines.length;
      const first = lines[0] ?? "";
      // The only assertion anywhere that reads `resetEscapedLogForTest`'s
      // effect rather than merely calling it in a `beforeEach`.
      resetEscapedLogForTest();
      ask();
      return { afterThree, afterReset: lines.length, first };
    });

    expect({
      afterThree: seen.afterThree,
      afterReset: seen.afterReset,
      // The link as the WALKER saw it, and the target as `realpath` resolved
      // it — two different spellings on this machine, since `/var/folders/…`
      // resolves through `/private`.
      namesLink: seen.first.includes(link),
      namesTarget: seen.first.includes(realpathSync(outside)),
      saysWhy: seen.first.includes("resolves outside the root"),
    }).toEqual({
      afterThree: 1,
      afterReset: 2,
      namesLink: true,
      namesTarget: true,
      saysWhy: true,
    });
  });

  test("goes quiet at 64 paths rather than growing in a serve process", () => {
    // `ESCAPED_LOG_MAX`, spelled here rather than imported: a test that reads
    // the bound out of the code it is checking asserts nothing about it.
    const root = join(dir, "root");
    const outside = join(dir, "outside");
    mkdirSync(root);
    mkdirSync(outside);
    const links: string[] = [];
    for (let i = 0; i < 70; i++) {
      const target = join(outside, `t${i}.jsonl`);
      writeFileSync(target, "{}\n");
      const link = join(root, `escapes-${i}.jsonl`);
      symlinkSync(target, link);
      links.push(link);
    }

    const warned = withWarnSpy((lines) => {
      const isEntry = jsonlEntryTest(root);
      for (const link of links) isEntry(direntOf(root, basename(link)), link);
      return lines.length;
    });
    // Seventy distinct paths refused; sixty-four lines.
    expect(warned).toBe(64);
  });
});

describe("a root that is itself a symlink", () => {
  test("is re-resolved on the NEXT walk, so a link that now escapes is refused", () => {
    // The root of a walk is a path the config hands over, and on this machine
    // several of them are symlinks (an archive rotation swings one at a mirror,
    // `data/remote/<host>` has been pointed at a staged copy during a resync).
    // Repointing one between two walks is therefore an ordinary event, and it
    // is the case any cache of `realpath(root)` gets wrong: walk two would
    // contain its links against the tree walk ONE was over, so a link that now
    // leaves the root is accepted with no warn line — the 2026-07-07 relabel
    // class, arriving through the cache rather than through the predicate.
    //
    // Measured on the memoised spelling this replaces: walk two yielded
    // `escapes.jsonl` and printed nothing.
    const treeA = join(dir, "treeA");
    const treeB = join(dir, "treeB");
    mkdirSync(treeA);
    mkdirSync(treeB);
    const realA = join(treeA, "real.jsonl");
    writeFileSync(realA, "{}\n");
    // Walk one's link, inside treeA and accepted — and the reason walk one
    // resolves the root at all, which is what a cache would remember.
    symlinkSync(realA, join(treeA, "alias.jsonl"));
    writeFileSync(join(treeB, "live.jsonl"), "{}\n");
    // Walk two's link: honest under treeA, an escape under treeB.
    symlinkSync(realA, join(treeB, "escapes.jsonl"));

    const root = join(dir, "root");
    symlinkSync(treeA, root);

    const seen = withWarnSpy((lines) => {
      const one = [...walkJsonl(root)].sort();
      const warnedAfterOne = lines.length;
      rmSync(root);
      symlinkSync(treeB, root);
      const two = [...walkJsonl(root)].sort();
      return { one, two, warnedAfterOne, warnedAfterTwo: lines.length, last: lines.at(-1) ?? "" };
    });

    expect({
      one: seen.one,
      two: seen.two,
      warnedAfterOne: seen.warnedAfterOne,
      warnedAfterTwo: seen.warnedAfterTwo,
      namesTheLink: seen.last.includes(join(root, "escapes.jsonl")),
      saysWhy: seen.last.includes("resolves outside the root"),
    }).toEqual({
      // Walk one: the alias and its target, both inside the root as it then was.
      one: [join(root, "alias.jsonl"), join(root, "real.jsonl")],
      // Walk two: treeB's own transcript and NOT the link into treeA.
      two: [join(root, "live.jsonl")],
      warnedAfterOne: 0,
      warnedAfterTwo: 1,
      namesTheLink: true,
      saysWhy: true,
    });
  });
});

describe("the three walkers accept a symlinked transcript", () => {
  test("scan.ts: walkJsonl yields it", () => {
    // The link's target is inside the walked root and is not itself named
    // `*.jsonl`, so the walk yields the LINK and nothing else — which is what
    // makes this a statement about the link rather than about the target.
    const root = join(dir, "projects");
    const store = join(root, "_archive");
    const tree = join(root, "proj");
    mkdirSync(store, { recursive: true });
    mkdirSync(tree, { recursive: true });
    const real = join(store, "archived.stored");
    writeFileSync(real, JSON.stringify({ type: "user", cwd: "/p" }) + "\n");
    symlinkSync(real, join(tree, "archived.jsonl"));
    writeFileSync(join(tree, "live.jsonl"), JSON.stringify({ type: "user", cwd: "/p" }) + "\n");

    expect([...walkJsonl(root)].sort()).toEqual([
      join(tree, "archived.jsonl"),
      join(tree, "live.jsonl"),
    ]);
  });

  test("scan.ts: walkJsonl refuses one that leaves the root", () => {
    const root = join(dir, "projects");
    const tree = join(root, "proj");
    mkdirSync(tree, { recursive: true });
    const outside = join(dir, "other-machine", "escaped.jsonl");
    mkdirSync(join(dir, "other-machine"));
    writeFileSync(outside, JSON.stringify({ type: "user", cwd: "/p" }) + "\n");
    symlinkSync(outside, join(tree, "escaped.jsonl"));
    writeFileSync(join(tree, "live.jsonl"), JSON.stringify({ type: "user", cwd: "/p" }) + "\n");

    expect([...walkJsonl(root)]).toEqual([join(tree, "live.jsonl")]);
  });

  test("codex-ingest.ts: the rollout scanner reads it", () => {
    const root = join(dir, "sessions");
    const elsewhere = join(root, "archive");
    const sessions = join(root, "2026", "09");
    mkdirSync(elsewhere, { recursive: true });
    mkdirSync(sessions, { recursive: true });
    const fixture = join(import.meta.dir, "fixtures", "codex", "rollout-sanitized.jsonl");
    const real = join(elsewhere, "rollout.stored");
    copyFileSync(fixture, real);
    symlinkSync(real, join(sessions, "rollout.jsonl"));

    const store = new SqliteStore(join(dir, "usage.db"), { host: "mini" });
    new CodexRolloutScanner(store).scan(root);
    // The turns landed, which they cannot have without the file being walked.
    const turns = store.db.query("SELECT COUNT(*) AS n FROM codex_turns").get() as { n: number };
    expect(turns.n).toBeGreaterThan(0);
    expect(store.db.query("SELECT source_file FROM codex_sessions").all()).toEqual([
      { source_file: join(sessions, "rollout.jsonl") },
    ]);
    store.close();
  });

  test("codex-usage.ts: the weekly snapshot reader finds it", () => {
    const captured = new Date("2026-09-06T10:00:00.000Z");
    const root = join(dir, "sessions");
    const elsewhere = join(root, "archive");
    const sessions = join(root, "2026");
    mkdirSync(elsewhere, { recursive: true });
    mkdirSync(sessions, { recursive: true });
    const real = join(elsewhere, "rollout.stored");
    writeFileSync(
      real,
      JSON.stringify({
        timestamp: captured.toISOString(),
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            secondary: {
              used_percent: 61,
              window_minutes: 7 * 24 * 60,
              resets_at: Math.round(captured.getTime() / 1000) + 3600,
            },
          },
        },
      }) + "\n",
    );
    symlinkSync(real, join(sessions, "rollout.jsonl"));

    const usage = readCodexWeeklyUsage(root, new Date(captured.getTime() + 60_000));
    expect(usage).not.toBeNull();
    expect(usage!.usedPercentage).toBe(61);
  });
});

describe("a link that escapes its root cannot relabel a host", () => {
  const line = (id: string) =>
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-09-06T10:00:00.000Z",
      cwd: "/Users/rune/source/private/claude-usage",
      requestId: `req_${id}`,
      message: {
        id,
        model: "claude-opus-4-8",
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    }) + "\n";

  test("the mini's rows stay the mini's when the macpro mirror links to them", () => {
    // THE 2026-07-07 CLASS, reproduced in the shape that reaches it today. Two
    // roots, two host labels, and one symlink in the rsync'd mirror pointing at
    // an absolute path on THIS machine — which is what `rsync -a` produces for
    // a link in the source tree, since it copies the link and not its target.
    //
    // Measured before the containment rule, on 224 real rows: `mini 224` on
    // main, `macpro 224` on the branch that accepted the link, ping-ponging on
    // every tick because the two roots are walked in turn and
    // `host = excluded.host` lets the last writer win.
    const local = join(dir, "projects");
    const mirror = join(dir, "remote", "macpro");
    mkdirSync(join(local, "p"), { recursive: true });
    mkdirSync(join(mirror, "p"), { recursive: true });
    const mine = join(local, "p", "session.jsonl");
    writeFileSync(mine, line("m1") + line("m2"));
    // The mirror's own transcript, so the macpro root is not empty and the
    // count below distinguishes "nothing was ingested" from "nothing was
    // relabelled".
    writeFileSync(join(mirror, "p", "theirs.jsonl"), line("m3"));
    symlinkSync(mine, join(mirror, "p", "session.jsonl"));

    const store = new SqliteStore(join(dir, "usage.db"), { host: "mini" });
    const scanner = new UsageScanner({
      cursors: store,
      rows: store,
      links: store,
      agentTypes: store,
      tags: store,
      sessionMeta: store,
      text: store,
      pipelineEvents: store,
      reviewRuns: store,
      isProjectRoot: () => true,
    });
    const roots = [
      { dir: local, host: "mini" },
      { dir: mirror, host: "macpro", remote: true },
    ];
    // Twice, because one tick cannot show a ping-pong: the relabel this guards
    // against happened on every tick that walked the mirror after the local
    // root, and reversing the order is what made it flip back.
    scanner.scan(roots);
    scanner.scan([...roots].reverse());

    const hosts = store.db
      .query("SELECT host, COUNT(*) AS n FROM messages GROUP BY host ORDER BY host")
      .all() as { host: string; n: number }[];
    expect(hosts).toEqual([
      { host: "macpro", n: 1 },
      { host: "mini", n: 2 },
    ]);
    store.close();
  });
});
