// Repo keys from git remotes and the confirm export (round-13 R13-2).

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  derivedRepoPaths,
  localSlugPaths,
  mergeRepoPaths,
  slugFromRemoteUrl,
  transcriptCwds,
  withDerivedRepoPaths,
} from "../src/repo-derive";
import { CONFIRM_EXPORT_FILE, exportPaths, readRemoteConfirmExports, validateExport } from "../src/confirm-export";
import { knownRepoTest } from "../src/scan";
import { rootsFromConfig, type SyncConfig } from "../src/config";
import { ghSlugFor } from "../src/merge-confirm";
import { buildPipelineLedger, repoAliasMap, type LedgerEvent } from "../src/pipeline-ledger";

const cfgOf = (over: Partial<SyncConfig> = {}): SyncConfig =>
  ({ remotes: [], localRoot: "/nowhere", ...over }) as SyncConfig;

describe("slugFromRemoteUrl", () => {
  test("reads the GitHub spellings and nothing else", () => {
    expect(slugFromRemoteUrl("https://github.com/example-org/meadow-gizmo.git")).toBe("example-org/meadow-gizmo");
    expect(slugFromRemoteUrl("https://github.com/example-org/meadow-gizmo")).toBe("example-org/meadow-gizmo");
    expect(slugFromRemoteUrl("git@github.com:RuneLind/claude-usage.git")).toBe("RuneLind/claude-usage");
    expect(slugFromRemoteUrl("ssh://git@github.com/RuneLind/muninn.git\n")).toBe("RuneLind/muninn");
    expect(slugFromRemoteUrl("https://token@github.com/a/b.c.git/")).toBe("a/b.c");
    expect(slugFromRemoteUrl("https://gitlab.com/a/b.git")).toBeNull();
    expect(slugFromRemoteUrl("https://github.com/a")).toBeNull();
  });
});

describe("localSlugPaths and transcriptCwds", () => {
  test("folds each cwd to its checkout and asks that checkout's origin once", () => {
    const asked: string[] = [];
    const repos = new Set(["/src/acme/meadow-gizmo", "/src/acme/meadow-gizmo-claude", "/src/priv/x", "/src/priv/y"]);
    const origins: Record<string, string> = {
      "/src/acme/meadow-gizmo": "https://github.com/example-org/meadow-gizmo.git",
      "/src/acme/meadow-gizmo-claude": "https://github.com/example-org/meadow-gizmo.git",
      "/src/priv/x": "https://gitlab.com/me/x.git",
      "/src/priv/y": "git@github.com:me/y.git",
    };
    const out = localSlugPaths(
      // `/src/priv/y` is only ever seen from a subdirectory.
      ["/src/acme/meadow-gizmo/sub/dir", "/src/acme/meadow-gizmo", "/src/acme/meadow-gizmo-claude", "/src/priv/x", "/src/priv/y/pkg", "/tmp/none"],
      (p) => (asked.push(p), origins[p] ?? null),
      (p) => repos.has(p),
    );
    expect(out).toEqual([
      { slug: "example-org/meadow-gizmo", path: "/src/acme/meadow-gizmo" },
      { slug: "example-org/meadow-gizmo", path: "/src/acme/meadow-gizmo-claude" },
      { slug: "me/y", path: "/src/priv/y" },
    ]);
    expect(asked.sort()).toEqual([...repos].sort());
  });

  test("transcriptCwds reads the first cwd of one transcript per project directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "repo-derive-"));
    try {
      mkdirSync(join(dir, "-a"));
      writeFileSync(join(dir, "-a", "s.jsonl"), `{"type":"summary"}\n{"cwd":"/src/a/\\"q\\"","x":1}\n{"cwd":"/src/later"}\n`);
      // One transcript per directory is read: a second one adds nothing.
      writeFileSync(join(dir, "-a", "t.jsonl"), `{"cwd":"/src/a/other"}\n`);
      mkdirSync(join(dir, "-b"));
      writeFileSync(join(dir, "-b", "notes.txt"), "no transcript");
      writeFileSync(join(dir, CONFIRM_EXPORT_FILE), "{}");
      const cwds = transcriptCwds(dir);
      expect(cwds).toHaveLength(1);
      expect(['/src/a/"q"', "/src/a/other"]).toContain(cwds[0]!);
      expect(transcriptCwds(join(dir, "missing"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("transcriptCwds skips a cwd inside an api-request line", () => {
    // 311 of 515 recent transcripts with api lines carry `"cwd":"…"` inside one:
    // a replayed tool_use input, unescaped because the blob nests it as JSON.
    const dir = mkdtempSync(join(tmpdir(), "repo-derive-"));
    try {
      mkdirSync(join(dir, "-a"));
      const blob = {
        type: "api-request-blob",
        sessionId: "s1",
        hash: "ab",
        message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "mcp__x__run", input: { cwd: "/src/replayed" } }] },
      };
      writeFileSync(join(dir, "-a", "s.jsonl"), `${JSON.stringify(blob)}\n{"type":"user","cwd":"/src/real"}\n`);
      expect(transcriptCwds(dir)).toEqual(["/src/real"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("derivedRepoPaths and mergeRepoPaths", () => {
  test("one canonical checkout per slug: the one named after the repo; this host before an export", () => {
    const d = derivedRepoPaths(
      [
        { slug: "example-org/meadow-api", path: "/acme/meadow-api-claude" },
        { slug: "example-org/meadow-api", path: "/acme/meadow-api" },
        { slug: "RuneLind/muninn", path: "/priv/muninn/" },
        // Named after the repo beats shorter.
        { slug: "acme/widget", path: "/w" },
        { slug: "acme/widget", path: "/long/path/to/widget" },
      ],
      [
        { slug: "runelind/MUNINN", path: "/elsewhere/muninn" },
        { slug: "example-org/meadow-gizmo", path: "/acme/meadow-gizmo" },
        { slug: "not a slug", path: "/x" },
        { slug: "a/b", path: "relative" },
      ],
    );
    expect({ ...d }).toEqual({
      "example-org/meadow-api": "/acme/meadow-api",
      "/acme/meadow-api-claude": "/acme/meadow-api",
      "RuneLind/muninn": "/priv/muninn",
      // The export's checkout of a slug this host has is an alias of this host's.
      "/elsewhere/muninn": "/priv/muninn",
      "acme/widget": "/long/path/to/widget",
      "/w": "/long/path/to/widget",
      "example-org/meadow-gizmo": "/acme/meadow-gizmo",
    });
  });

  test("the configured map wins on every conflict", () => {
    const merged = mergeRepoPaths(
      {
        "example-org/meadow-muninn": "/acme/muninn-cloud",
        "Acme/Widget": "/conf/widget",
        "/conf/second": "/conf/first",
      },
      {
        "example-org/meadow-muninn": "/acme/other", // same slug: config wins, the derived checkout folds onto it
        "acme/widget": "/derived/widget", // same slug, other casing: likewise
        "acme/renamed": "/acme/muninn-cloud", // a configured slug already names this checkout
        "/conf/first": "/conf/second", // a configured checkout is never folded away
        "acme/first": "/conf/first", // a path-keyed config entry is no slug: this one stays
        "example-org/meadow-gizmo": "/acme/meadow-gizmo",
      },
    );
    expect({ ...merged }).toEqual({
      "example-org/meadow-muninn": "/acme/muninn-cloud",
      "Acme/Widget": "/conf/widget",
      "/conf/second": "/conf/first",
      "acme/first": "/conf/first",
      "example-org/meadow-gizmo": "/acme/meadow-gizmo",
      "/acme/other": "/acme/muninn-cloud",
      "/derived/widget": "/conf/widget",
    });
    expect(mergeRepoPaths(undefined, {})).toBeUndefined();
  });
});

describe("the export carries {slug, path}, and an old export still reads", () => {
  test("exportPaths: every slug key with an absolute path, once per casing, and its path aliases", () => {
    expect(
      exportPaths({
        "example-org/b": "/acme/b",
        "EXAMPLE-ORG/b": "/acme/b2",
        "/acme/b-claude": "/acme/b",
        "RuneLind/a": "/priv/a",
        "x/rel": "rel",
      }),
    ).toEqual([
      { slug: "example-org/b", path: "/acme/b" },
      { slug: "example-org/b", path: "/acme/b-claude" },
      { slug: "RuneLind/a", path: "/priv/a" },
    ]);
  });

  test("validateExport: no `paths` reads as none; bad pairs are dropped", () => {
    const base = { generatedAt: "2026-10-06T10:00:00Z", host: "macpro", owners: ["example-org"], repos: {}, listedAt: {} };
    expect(validateExport(base)!.paths).toEqual([]);
    expect(
      validateExport({ ...base, paths: [{ slug: "example-org/a", path: "/acme/a" }, { slug: "bad", path: "/x" }, { slug: "a/b", path: "rel" }, null] })!
        .paths,
    ).toEqual([{ slug: "example-org/a", path: "/acme/a" }]);
  });
});

describe("withDerivedRepoPaths reaches every reader", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "repo-derive-cfg-"));

  test("a remote root knows an exported laptop repo at depth 2 under home (#244 defect 3)", () => {
    const d = dir();
    try {
      writeFileSync(
        join(d, CONFIRM_EXPORT_FILE),
        JSON.stringify({
          generatedAt: "2026-10-06T10:00:00Z",
          host: "macpro",
          owners: ["example-org"],
          repos: {},
          listedAt: {},
          paths: [{ slug: "x/dotfiles", path: "/Users/x/dotfiles" }],
        }),
      );
      const cfg = withDerivedRepoPaths(
        cfgOf({ remotes: [{ host: "macpro", sshTarget: "x:y/", root: d }] }),
        { cwds: [] },
      );
      const remote = rootsFromConfig(cfg).find((r) => r.remote)!;
      const known = knownRepoTest(remote, () => true);
      expect(known("/Users/x/dotfiles")).toBe(true);
      expect(known("/Users/x")).toBe(false);
      // Without the export, nothing knows it.
      const bare = rootsFromConfig(withDerivedRepoPaths(cfgOf({ remotes: [{ host: "macpro", sshTarget: "x:y/", root: join(d, "none") }] }), { cwds: [] }));
      expect(knownRepoTest(bare.find((r) => r.remote)!, () => true)("/Users/x/dotfiles")).toBe(false);
      expect(readRemoteConfirmExports([{ host: "macpro", dir: d }]).paths).toEqual([{ slug: "x/dotfiles", path: "/Users/x/dotfiles" }]);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("null stays null, and the configured map survives untouched", () => {
    expect(withDerivedRepoPaths(null)).toBeNull();
    const cfg = withDerivedRepoPaths(cfgOf({ repoPaths: { "example-org/a": "/acme/a" } }), {
      cwds: ["/acme/a", "/acme/b"],
      readOrigin: (p) => `https://github.com/example-org/${p === "/acme/a" ? "renamed" : "b"}.git`,
      exported: [],
    });
    // `localSlugPaths` checks `.git` on disk, which these paths do not have.
    expect({ ...cfg.repoPaths }).toEqual({ "example-org/a": "/acme/a" });
  });
});

describe("ghSlugFor resolves both directions through the alias map", () => {
  const repoPaths = {
    "example-org/meadow-muninn": "/acme/muninn-cloud",
    "example-org/meadow-api": "/acme/meadow-api",
    "/acme/meadow-api-claude": "/acme/meadow-api",
  };

  test("path → slug, a second checkout's path → slug, a slug in any casing → the configured slug", () => {
    expect(ghSlugFor("/acme/muninn-cloud", repoPaths, undefined)).toBe("example-org/meadow-muninn");
    expect(ghSlugFor("/acme/meadow-api-claude", repoPaths, undefined)).toBe("example-org/meadow-api");
    expect(ghSlugFor("EXAMPLE-ORG/Meadow-Muninn", repoPaths, undefined)).toBe("example-org/meadow-muninn");
    expect(ghSlugFor("acme/other", repoPaths, undefined)).toBe("acme/other");
    expect(ghSlugFor("/acme/unknown", repoPaths, undefined)).toBeNull();
    // `repoUrls` still wins for the key it names.
    expect(ghSlugFor("/acme/muninn-cloud", repoPaths, { "/acme/muninn-cloud": "example-org/muninn-renamed" })).toBe("example-org/muninn-renamed");
  });
});

describe("one key per repo once the pair is derived (meadow-gizmo #918)", () => {
  test("the -R merge and the path-keyed compose of one session are one row, not unresolved", () => {
    let n = 0;
    const ev = (kind: string, sec: number, over: Partial<LedgerEvent>): LedgerEvent => ({
      host: "macpro",
      sessionId: "e98e23d1",
      uuid: `u${++n}`,
      toolUseId: kind === "merge-cmd" ? `tu${n}` : "",
      seq: 0,
      timestamp: new Date(Date.parse("2026-10-06T06:19:11Z") + sec * 1000).toISOString(),
      project: "/acme/meadow-e2e-tests",
      kind,
      prNumber: 918,
      repo: null,
      quote: "q",
      ...over,
    });
    const merges = [
      ev("squash-composed", 0, { repo: "/acme/meadow-gizmo", quote: "TEK G4P E2E før merge via merge queue (#918)" }),
      ev("merge-cmd", 575, {
        repo: "example-org/meadow-gizmo",
        mergeOk: 1,
        quote: 'cd ~/source/acme/meadow-gizmo && gh pr merge 918 -R example-org/meadow-gizmo --squash --subject "TEK G4P E2E før merge via merge queue (#918)"',
      }),
    ];
    const repoPaths = mergeRepoPaths(
      { "example-org/meadow-e2e-tests": "/acme/meadow-e2e-tests" },
      derivedRepoPaths([], [{ slug: "example-org/meadow-gizmo", path: "/acme/meadow-gizmo" }]),
    );
    const l = buildPipelineLedger({
      merges,
      gates: [],
      reviewTyped: [],
      reviews: [],
      confirms: [],
      campaignSessions: new Set(),
      repoAliases: repoAliasMap(repoPaths),
    });
    expect(l.merges.map((m) => [m.repo, m.prNumber, m.repoKeyUnresolved ?? false])).toEqual([["/acme/meadow-gizmo", 918, false]]);
  });
});
