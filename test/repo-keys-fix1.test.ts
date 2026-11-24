// #247 fix round 1: the ten review findings on derived repo keys. Every test
// imports only what 7ddca3e already exported, so each one reads red there for
// the reason its item names.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closedPort } from "./closed-port";
import { SqliteStore } from "../src/store";
import { Database } from "bun:sqlite";
import { buildPipelineLedger, canonRepoKey, repoAliasMap } from "../src/pipeline-ledger";
import { derivedRepoPaths, mergeRepoPaths, slugFromRemoteUrl } from "../src/repo-derive";
import { ghSlugFor } from "../src/merge-confirm";
import { exportPaths } from "../src/confirm-export";
import { newPipelineScanState, pipelineEventsFromEntry, type PipelineEvent } from "../src/pipeline-markers";

describe("item 9: slugFromRemoteUrl reads ssh aliases and the www/ssh hosts", () => {
  test("github.com-<alias>, www.github.com and ssh.github.com name a slug; a dotted host does not", () => {
    expect(slugFromRemoteUrl("git@github.com-work:RuneLind/muninn.git")).toBe("RuneLind/muninn");
    expect(slugFromRemoteUrl("ssh://git@github.com-acme/example-org/meadow-api.git")).toBe("example-org/meadow-api");
    expect(slugFromRemoteUrl("https://www.github.com/example-org/meadow-gizmo")).toBe("example-org/meadow-gizmo");
    expect(slugFromRemoteUrl("ssh://git@ssh.github.com:443/a/b.git")).toBe("a/b");
    expect(slugFromRemoteUrl("git@ssh.github.com:a/b.git")).toBe("a/b");
    expect(slugFromRemoteUrl("git@github.com-mirror.corp.net:a/b.git")).toBeNull();
  });
});

describe("item 7: a PR URL argument outranks -R", () => {
  const ctx = { sourceFile: "probe", isProjectRoot: (p: string) => p === "/src/mine", fallbackProject: "/src/mine", host: "h" };
  const mergeOf = (command: string): [number | null, string | null] | undefined => {
    const entry = {
      type: "assistant",
      uuid: `u-${command.length}`,
      timestamp: "2026-10-01T12:00:00.000Z",
      sessionId: "s",
      message: { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command } }] },
    };
    const m = pipelineEventsFromEntry(entry, ctx, newPipelineScanState()).find((e: PipelineEvent) => e.kind === "merge-cmd");
    return m ? [m.prNumber, m.repo] : undefined;
  };
  const URL5 = "https://github.com/acme/widget/pull/5";

  test("gh merges the URL's repo, so the URL's repo is the key", () => {
    expect(mergeOf(`gh pr merge --squash -R other/repo ${URL5}`)).toEqual([5, "acme/widget"]);
    expect(mergeOf(`gh pr merge ${URL5} --repo other/repo --squash`)).toEqual([5, "acme/widget"]);
    // No URL: -R still keys the merge.
    expect(mergeOf(`gh pr merge 5 --squash -R other/repo`)).toEqual([5, "other/repo"]);
  });
});

describe("item 10: the skip line says what the skip was", () => {
  test("a resolved slug never reads 'unresolved'; not-a-checkout keeps its own reason", async () => {
    const { MergeConfirmRefresher, formatConfirmLine } = await import("../src/merge-confirm");
    const report = await new MergeConfirmRefresher(0).refresh({
      sink: { upsertMergeConfirm: () => {} },
      repos: ["/acme/muninn-cloud", "example-org/meadow-muninn", "/acme/nope"],
      repoPaths: { "example-org/meadow-muninn": "/acme/muninn-cloud" },
      unconfirmed: [],
      sinceIso: "2026-10-01T12:00:00.000Z",
      isCheckout: () => false,
      runGit: async () => ({ ok: true, out: "" }),
    });
    const lines = report.repos.map(formatConfirmLine);
    expect(lines[0]).toBe("`/acme/muninn-cloud` — no checkout here; resolves to example-org/meadow-muninn, no unconfirmed PR to ask");
    expect(lines[1]).toBe(
      "`example-org/meadow-muninn` — not-a-checkout (/acme/muninn-cloud); resolves to example-org/meadow-muninn, no unconfirmed PR to ask",
    );
    expect(lines[2]).toBe("`/acme/nope` — unresolved");
  });
});

describe("item 8: the session drill-down holds an own-key gh title to the loose subject check", () => {
  test("a gh title for another PR confirms nothing; an agreeing one confirms, as in the ledger", () => {
    const dir = mkdtempSync(join(tmpdir(), "repo-keys-fix1-"));
    const store = new SqliteStore(join(dir, "d.db"), { host: "mini" });
    try {
      const put = (sessionId: string, pr: number, subject: string) =>
        store.upsertPipelineEvent({
          host: "mini",
          sessionId,
          uuid: `u-${sessionId}`,
          toolUseId: `tu-${sessionId}`,
          seq: 0,
          timestamp: "2026-10-01T12:00:00.000Z",
          project: "/src/widget",
          repo: "/src/widget",
          kind: "merge-cmd",
          prNumber: pr,
          quote: `gh pr merge ${pr} --squash --subject "${subject}"`,
          markersVersion: 24,
        });
      put("s_wrong", 5, "Fix console grid layout for narrow screens (#5)");
      put("s_right", 6, "Fix the console grid on narrow screens (#6)");
      const gh = (pr: number, subject: string) =>
        store.upsertMergeConfirm({
          project: "/src/widget",
          prNumber: pr,
          sha: `s${pr}`,
          subject,
          confirmedAt: "2026-10-01T12:05:00.000Z",
          source: "gh",
        });
      gh(5, "Bump dependency versions for the release train");
      gh(6, "Fix console grid layout for narrow screens");
      expect(store.mergesForSessions(["s_wrong"])[0]!.subject).toBeNull();
      expect(buildPipelineLedger(store.ledgerInputForSessions(["s_wrong"])).merges[0]!.confirm).toBeNull();
      expect(store.mergesForSessions(["s_right"])[0]!.subject).toBe("Fix console grid layout for narrow screens");
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("item 1: the pipeline backfill keys history with the derived repo keys", () => {
  test("--force --rebuild keys `cd ~/dotfiles && gh pr merge 5` to the exported checkout, as ingest does", () => {
    const dir = mkdtempSync(join(tmpdir(), "repo-keys-fix1-"));
    try {
      const remote = join(dir, "remote");
      const proj = join(remote, "-Users-x-dotfiles-pkg");
      mkdirSync(proj, { recursive: true });
      mkdirSync(join(dir, "local"));
      const line = (o: object) => JSON.stringify(o);
      writeFileSync(
        join(proj, "s1.jsonl"),
        [
          line({ type: "user", uuid: "u1", sessionId: "s1", timestamp: "2026-10-01T12:00:00.000Z", cwd: "/Users/x/dotfiles/pkg", message: { role: "user", content: "merge it" } }),
          line({
            type: "assistant",
            uuid: "a1",
            sessionId: "s1",
            timestamp: "2026-10-01T12:00:01.000Z",
            cwd: "/Users/x/dotfiles/pkg",
            message: {
              id: "m1",
              role: "assistant",
              model: "claude-opus-4-5",
              usage: { input_tokens: 1, output_tokens: 1 },
              content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "cd /Users/x/dotfiles && gh pr merge 5 --squash" } }],
            },
          }),
        ].join("\n") + "\n",
      );
      writeFileSync(
        join(remote, ".claude-usage-confirm-export.json"),
        JSON.stringify({
          generatedAt: "2026-10-01T12:00:00.000Z",
          host: "laptop",
          owners: ["x"],
          repos: {},
          listedAt: {},
          paths: [{ slug: "x/dotfiles", path: "/Users/x/dotfiles" }],
        }),
      );
      const db = join(dir, "u.db");
      const cfg = join(dir, "cfg.json");
      writeFileSync(
        cfg,
        JSON.stringify({
          db,
          localHost: "mini",
          localRoot: join(dir, "local"),
          remotes: [{ host: "macpro", sshTarget: "x:y/", root: remote }],
        }),
      );
      const proc = Bun.spawnSync({
        cmd: [process.execPath, "run", join(import.meta.dir, "..", "scripts", "backfill-pipeline.ts"), "--config", cfg, "--force", "--rebuild", "--port", String(closedPort())],
        cwd: dir,
        env: { PATH: process.env.PATH ?? "", HOME: dir },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(proc.exitCode).toBe(0);
      const rows = new Database(db, { readonly: true })
        .query("SELECT repo FROM pipeline_event WHERE kind = 'merge-cmd'")
        .all() as { repo: string }[];
      expect(rows.map((r) => r.repo)).toEqual(["/Users/x/dotfiles"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("item 5: the canonical checkout is never a temp, scratchpad or worktree copy", () => {
  test("a scratch copy named after the repo, or shorter, loses to the real checkout", () => {
    const d = derivedRepoPaths([
      { slug: "RuneLind/muninn", path: "/tmp/muninn" },
      { slug: "RuneLind/muninn", path: "/Users/rune/source/private/muninn-main" },
      { slug: "a/widget", path: "/private/tmp/claude-501/x/scratchpad/widget" },
      { slug: "a/widget", path: "/Users/rune/src/widget-claude" },
      { slug: "b/tool", path: "/Users/rune/src/tool-wt-r13" },
      { slug: "b/tool", path: "/Users/rune/src/tool-checkout" },
      { slug: "c/lib", path: "/var/folders/xy/T/lib" },
      { slug: "c/lib", path: "/Users/rune/src/lib" },
      { slug: "d/app", path: "/Users/rune/src/app-worktrees/feature" },
      { slug: "d/app", path: "/Users/rune/src/application" },
      { slug: "f/app", path: "/Users/rune/src/app-worktrees/app" },
      { slug: "f/app", path: "/Users/rune/src/app-main" },
      { slug: "g/notes", path: "/Users/rune/work/scratchpad/notes" },
      { slug: "g/notes", path: "/Users/rune/work/notes-checkout" },
    ]);
    expect(d["RuneLind/muninn"]).toBe("/Users/rune/source/private/muninn-main");
    expect(d["/tmp/muninn"]).toBe("/Users/rune/source/private/muninn-main");
    expect(d["a/widget"]).toBe("/Users/rune/src/widget-claude");
    expect(d["b/tool"]).toBe("/Users/rune/src/tool-checkout");
    expect(d["c/lib"]).toBe("/Users/rune/src/lib");
    expect(d["d/app"]).toBe("/Users/rune/src/application");
    expect(d["f/app"]).toBe("/Users/rune/src/app-main");
    expect(d["g/notes"]).toBe("/Users/rune/work/notes-checkout");
    // Scratch only: still a canonical, by the old order.
    expect(derivedRepoPaths([{ slug: "e/x", path: "/tmp/x" }])["e/x"]).toBe("/tmp/x");
  });
});

describe("item 6: an exported laptop path for a slug this host has folds onto this host's checkout", () => {
  test("the laptop's -claude clone and its own path become aliases, never the canonical", () => {
    const d = derivedRepoPaths(
      [{ slug: "example-org/meadow-api", path: "/Users/rune/checkouts-on-the-mini/acme/meadow-api" }],
      [
        { slug: "example-org/meadow-api", path: "/Users/rune/source/acme/meadow-api" },
        { slug: "example-org/meadow-api", path: "/Users/rune/source/acme/meadow-api-claude" },
      ],
    );
    expect({ ...d }).toEqual({
      "example-org/meadow-api": "/Users/rune/checkouts-on-the-mini/acme/meadow-api",
      "/Users/rune/source/acme/meadow-api": "/Users/rune/checkouts-on-the-mini/acme/meadow-api",
      "/Users/rune/source/acme/meadow-api-claude": "/Users/rune/checkouts-on-the-mini/acme/meadow-api",
    });
  });
});

describe("item 3: a derived entry never re-points a configured path alias", () => {
  test("config {/n/x: /n/x-main}: the derived /n/x group folds onto /n/x-main, one key", () => {
    const merged = mergeRepoPaths({ "/n/x": "/n/x-main" }, derivedRepoPaths([
      { slug: "o/x", path: "/n/x" },
      { slug: "o/x", path: "/n/x-claude" },
    ]))!;
    expect({ ...merged }).toEqual({ "/n/x": "/n/x-main", "o/x": "/n/x-main", "/n/x-claude": "/n/x-main" });
    const keys = new Set(["/n/x", "/n/x-claude", "/n/x-main", "o/x"].map((k) => canonRepoKey(k, repoAliasMap(merged))));
    expect([...keys]).toEqual(["/n/x-main"]);
  });

  test("config {/n/y-old: /n/y-claude}: the derived group lands on the configured checkout, not beside it", () => {
    const merged = mergeRepoPaths({ "/n/y-old": "/n/y-claude" }, derivedRepoPaths([
      { slug: "o/y", path: "/n/y" },
      { slug: "o/y", path: "/n/y-claude" },
    ]))!;
    expect({ ...merged }).toEqual({ "/n/y-old": "/n/y-claude", "o/y": "/n/y-claude", "/n/y": "/n/y-claude" });
  });

  test("config {/n/x-claude: /n/x} with only -claude checked out: the slug follows the config", () => {
    const merged = mergeRepoPaths({ "/n/x-claude": "/n/x" }, derivedRepoPaths([{ slug: "o/x", path: "/n/x-claude" }]))!;
    expect({ ...merged }).toEqual({ "/n/x-claude": "/n/x", "o/x": "/n/x" });
  });
});

describe("item 4: every derived checkout of a slug folds onto the slug's configured canonical", () => {
  test("config names -claude: meadow-api and -x alias it, and ghSlugFor answers for each", () => {
    const repoPaths = mergeRepoPaths(
      { "example-org/meadow-api": "/acme/meadow-api-claude" },
      derivedRepoPaths([
        { slug: "example-org/meadow-api", path: "/acme/meadow-api" },
        { slug: "example-org/meadow-api", path: "/acme/meadow-api-claude" },
        { slug: "example-org/meadow-api", path: "/acme/meadow-api-x" },
      ]),
    )!;
    expect({ ...repoPaths }).toEqual({
      "example-org/meadow-api": "/acme/meadow-api-claude",
      "/acme/meadow-api": "/acme/meadow-api-claude",
      "/acme/meadow-api-x": "/acme/meadow-api-claude",
    });
    for (const p of ["/acme/meadow-api", "/acme/meadow-api-claude", "/acme/meadow-api-x"]) {
      expect(ghSlugFor(p, repoPaths, undefined)).toBe("example-org/meadow-api");
    }
  });

  test("a configured checkout this host has no derived copy of still takes every derived one", () => {
    const repoPaths = mergeRepoPaths(
      { "example-org/meadow-api": "/acme/api-elsewhere" },
      derivedRepoPaths([
        { slug: "example-org/meadow-api", path: "/acme/meadow-api" },
        { slug: "example-org/meadow-api", path: "/acme/meadow-api-x" },
      ]),
    )!;
    expect({ ...repoPaths }).toEqual({
      "example-org/meadow-api": "/acme/api-elsewhere",
      "/acme/meadow-api": "/acme/api-elsewhere",
      "/acme/meadow-api-x": "/acme/api-elsewhere",
    });
  });
});

describe("item 2: the export carries every checkout of a slug, and the mini folds them", () => {
  const laptop = mergeRepoPaths(
    undefined,
    derivedRepoPaths([
      { slug: "example-org/meadow-api", path: "/Users/rune/source/acme/meadow-api" },
      { slug: "example-org/meadow-api", path: "/Users/rune/source/acme/meadow-api-claude" },
      { slug: "example-org/meadow-e2e-tests", path: "/Users/rune/source/acme/meadow-e2e-tests" },
      { slug: "example-org/meadow-e2e-tests", path: "/Users/rune/source/acme/meadow-e2e-tests-claude" },
    ]),
  );

  test("exportPaths lists the -claude second checkouts", () => {
    expect(exportPaths(laptop)).toEqual([
      { slug: "example-org/meadow-api", path: "/Users/rune/source/acme/meadow-api" },
      { slug: "example-org/meadow-api", path: "/Users/rune/source/acme/meadow-api-claude" },
      { slug: "example-org/meadow-e2e-tests", path: "/Users/rune/source/acme/meadow-e2e-tests" },
      { slug: "example-org/meadow-e2e-tests", path: "/Users/rune/source/acme/meadow-e2e-tests-claude" },
    ]);
  });

  test("the mini, with no checkout, folds every exported path onto the slug's one key", () => {
    const mini = repoAliasMap(mergeRepoPaths(undefined, derivedRepoPaths([], exportPaths(laptop))));
    for (const [repo, paths] of [
      ["example-org/meadow-api", ["/Users/rune/source/acme/meadow-api", "/Users/rune/source/acme/meadow-api-claude"]],
      ["example-org/meadow-e2e-tests", ["/Users/rune/source/acme/meadow-e2e-tests", "/Users/rune/source/acme/meadow-e2e-tests-claude"]],
    ] as const) {
      expect(new Set([repo, ...paths].map((k) => canonRepoKey(k, mini))).size).toBe(1);
    }
  });
});
