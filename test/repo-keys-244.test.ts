// Issue #244 (round-13 P3): one loose subject check on every `gh` row, keyed
// on the canonical (repo, PR) alone; PR URL arguments; a remote root that knows
// the repos a pushed export names. Every test here imports only what e9efdc7
// already exported, so the defects read red there for their own reason.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  buildConfirmIndex,
  buildPipelineLedger,
  confirmFor,
  type LedgerConfirm,
  type LedgerEvent,
  type LedgerInput,
} from "../src/pipeline-ledger";
import { newPipelineScanState, pipelineEventsFromEntry, type PipelineEvent } from "../src/pipeline-markers";

const T0 = Date.parse("2026-10-01T12:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
let seq = 0;
function ev(kind: string, sec: number, over: Partial<LedgerEvent> = {}): LedgerEvent {
  seq++;
  return {
    host: "mini",
    sessionId: "s1",
    uuid: `u${seq}`,
    toolUseId: kind === "merge-cmd" ? `tu${seq}` : "",
    seq: 0,
    timestamp: at(sec),
    project: "/repo",
    kind,
    prNumber: null,
    repo: "/repo",
    quote: `${kind} quote ${seq}`,
    ...over,
  };
}
const ledger = (over: Partial<LedgerInput> = {}) =>
  buildPipelineLedger({
    merges: [],
    gates: [],
    reviewTyped: [],
    reviews: [],
    confirms: [],
    campaignSessions: new Set(),
    ...over,
  });
const confirm = (project: string, pr: number, subject: string, source?: "gh" | "remote-gh"): LedgerConfirm => ({
  project,
  prNumber: pr,
  sha: "de3fc61",
  subject,
  confirmedAt: at(100),
  ...(source ? { source } : {}),
});

describe("defect 1: a composition absorbs into another session's landed merge on a loose subject", () => {
  // The merger ran `gh pr merge 256 --squash` with no subject; git confirms the
  // subject GitHub wrote. Another session composed a reworded message.
  const bare = ev("merge-cmd", 0, {
    sessionId: "merger",
    prNumber: 256,
    mergeOk: 1,
    repo: "/src/widget",
    project: "/src/widget",
    quote: "gh pr merge 256 --squash",
  });
  const composed = ev("squash-composed", 600, {
    sessionId: "composer",
    prNumber: 256,
    toolUseId: "tu-c",
    repo: "/src/widget",
    project: "/src/widget",
    quote: "Fix console grid layout for narrow screens (#256)",
  });

  test("git confirms GitHub's default subject: one row, merged", () => {
    const l = ledger({
      merges: [bare, composed],
      confirms: [confirm("/src/widget", 256, "Fix the console grid layout on narrow screens (#256)")],
    });
    expect(l.merges.map((m) => [m.sessionId, m.via, m.state])).toEqual([["merger", "merge-cmd", "merged"]]);
  });

  test("the merger's own edited --subject agrees loosely: one row", () => {
    const edited = { ...bare, uuid: "u-edited", quote: 'gh pr merge 256 --squash --subject "Fix the console grid on narrow screens (#256)"' };
    expect(ledger({ merges: [edited, composed] }).merges).toHaveLength(1);
  });

  test("an unrelated composition under the same key stays its own row", () => {
    const other = { ...composed, uuid: "u-other", quote: "Add retry to the export job (#256)" };
    const l = ledger({
      merges: [bare, other],
      confirms: [confirm("/src/widget", 256, "Fix the console grid layout on narrow screens (#256)")],
    });
    expect(l.merges).toHaveLength(2);
  });
});

describe("the evidence-key bypass is gone: every gh row takes the loose check", () => {
  const title = "8045 Start årsavregningskjøringen med år fra meadow-skattehendelser (#3508)";

  test("a wrong explicit key (a stray cd) is checked, not accepted with another PR's sha", () => {
    // The session stood in meadow-e2e-tests and `cd`'d into meadow-api, but
    // the composition is a meadow-e2e-tests PR's message.
    const c = ev("squash-composed", 0, {
      prNumber: 3508,
      toolUseId: "tu-c",
      repo: "/acme/meadow-api",
      project: "/acme/meadow-e2e-tests",
      quote: "NOJIRA Vis sist flaky og kjøringer uten flaky på E2E-siden (#3508)",
    });
    const l = ledger({ merges: [c], confirms: [confirm("/acme/meadow-api", 3508, title, "gh")] });
    expect(l.merges[0]!.state).toBe("composed-unconfirmed");
    // A remote export's title is the same kind of answer.
    const r = ledger({ merges: [c], confirms: [confirm("/acme/meadow-api", 3508, title, "remote-gh")] });
    expect(r.merges[0]!.state).toBe("composed-unconfirmed");
  });

  test("a view hint's key is checked the same way", () => {
    const index = buildConfirmIndex([confirm("acme/viewed", 6, "Add the export job (#6)", "gh")], (r) => r, []);
    const row = (subject: string) => ({ repo: "acme/viewed", prNumber: 6, subject, repoExplicit: true });
    expect(confirmFor(index, row("Fix the login redirect (#6)"), true)).toBeNull();
    expect(confirmFor(index, row("Add the nightly export job (#6)"), true)).not.toBeNull();
  });

  test("a parent `cd` that resolves to the fallback is held to the same check", () => {
    // `cd /acme && gh pr merge 3508 …` from a meadow-api session: the extractor
    // keys the row to the session's project (the parent rule).
    const run = (title: string) =>
      ledger({
        merges: [
          ev("squash-composed", 0, {
            prNumber: 3508,
            toolUseId: "tu-c",
            repo: "/acme/meadow-api",
            project: "/acme/meadow-api",
            quote: "8045 Start årsavregningskjøringen med år fra skattehendelser (#3508)",
          }),
        ],
        confirms: [confirm("/acme/meadow-api", 3508, title, "gh")],
      }).merges[0]!.state;
    expect(run(title)).toBe("merged");
    expect(run("TEK Bump the Gradle wrapper (#3508)")).toBe("composed-unconfirmed");
  });
});

describe("the Dice threshold: 0.37, both measured edges pinned", () => {
  const index = (subject: string) => buildConfirmIndex([confirm("/r", 7, subject, "gh")], (r) => r, []);
  const agrees = (rowSubject: string, title: string) =>
    confirmFor(index(title), { repo: "/r", prNumber: 7, subject: rowSubject }, true) !== null;

  test("a 0.52-class true pair is accepted (meadow-e2e-tests #332, 0.522)", () => {
    expect(
      agrees(
        "NOJIRA ci-affected teller bare pushet, nye --branch og --preview (#7)",
        "NOJIRA ci-affected: se bort fra lokale filer, legg til --branch og --preview (#7)",
      ),
    ).toBe(true);
  });

  test("a pair between the old 0.5 and the new 0.37 is accepted", () => {
    // 7 words and 6, 3 shared: 6/13 = 0.46.
    expect(agrees("Fix grid layout on narrow screens now (#7)", "Fix grid overflow on small phones (#7)")).toBe(true);
  });

  test("a 0.23-class false pair is rejected (console #100 vs skattehendelser #100, 0.25)", () => {
    expect(
      agrees("NOJIRA Skill feilsvar fra Sigrun og masker ident i loggen (#7)", "NOJIRA Paginering over og under tabell (#7)"),
    ).toBe(false);
  });

  test("the shared (#N) is not a shared word", () => {
    // {add, retry, logic} vs {add, cache, layer}: 1/3 = 0.33. Counting the
    // number both end in would make it 2/4 = 0.5.
    expect(agrees("Add retry logic (#7)", "Add cache layer (#7)")).toBe(false);
  });
});

describe("defect 2: a PR URL argument numbers the merge", () => {
  const ctx = { sourceFile: "probe", isProjectRoot: (p: string) => p === "/src/mine", fallbackProject: "/src/mine", host: "h" };
  const mergeOf = (command: string): [number | null, string | null] | undefined => {
    const entry = {
      type: "assistant",
      uuid: `u-${command.length}`,
      timestamp: at(0),
      sessionId: "s",
      message: { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command } }] },
    };
    const m = pipelineEventsFromEntry(entry, ctx, newPipelineScanState()).find((e: PipelineEvent) => e.kind === "merge-cmd");
    return m ? [m.prNumber, m.repo] : undefined;
  };
  const URL5 = "https://github.com/acme/widget/pull/5";

  test("a quoted positional URL keys the repo AND the number", () => {
    expect(mergeOf(`cd /src/mine && gh pr merge "${URL5}" --squash`)).toEqual([5, "acme/widget"]);
    expect(mergeOf(`gh pr merge '${URL5}' --squash`)).toEqual([5, "acme/widget"]);
  });

  test("a URL after the flags, quoted or not, keys both", () => {
    expect(mergeOf(`gh pr merge --squash "${URL5}"`)).toEqual([5, "acme/widget"]);
    expect(mergeOf(`gh pr merge --squash ${URL5}`)).toEqual([5, "acme/widget"]);
    expect(mergeOf(`gh pr merge --squash --delete-branch --subject "Ship it (#5)" ${URL5}`)).toEqual([5, "acme/widget"]);
    expect(mergeOf(`gh pr merge --squash \\\n  "${URL5}"`)).toEqual([5, "acme/widget"]);
  });

  test("a URL that is a flag's value is not the PR", () => {
    expect(mergeOf(`cd /src/mine && gh pr merge --squash --body "${URL5}"`)).toEqual([null, "/src/mine"]);
    expect(mergeOf(`cd /src/mine && gh pr merge --squash -t "${URL5}"`)).toEqual([null, "/src/mine"]);
    expect(mergeOf(`cd /src/mine && gh pr merge 12 --squash "${URL5}"`)).toEqual([12, "/src/mine"]);
  });
});

describe("defect 3: a remote root knows a repo a pushed export names", () => {
  const MAIN = join(import.meta.dir, "..", "src", "main.ts");

  test("ingest keys a laptop repo at depth 2 under home from the export, with no repoPaths", () => {
    const dir = mkdtempSync(join(tmpdir(), "repo-keys-244-"));
    try {
      const remote = join(dir, "remote");
      const proj = join(remote, "-Users-x-dotfiles-pkg");
      mkdirSync(proj, { recursive: true });
      mkdirSync(join(dir, "local"));
      // A laptop session started in a subdirectory of ~/dotfiles, merging from
      // the checkout's root.
      const line = (o: object) => JSON.stringify(o);
      writeFileSync(
        join(proj, "s1.jsonl"),
        [
          line({
            type: "user",
            uuid: "u1",
            sessionId: "s1",
            timestamp: at(0),
            cwd: "/Users/x/dotfiles/pkg",
            message: { role: "user", content: "merge it" },
          }),
          line({
            type: "assistant",
            uuid: "a1",
            sessionId: "s1",
            timestamp: at(1),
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
          generatedAt: at(0),
          host: "laptop",
          owners: ["x"],
          repos: {},
          listedAt: {},
          paths: [{ slug: "x/dotfiles", path: "/Users/x/dotfiles" }],
        }),
      );
      const cfg = join(dir, "cfg.json");
      writeFileSync(
        cfg,
        JSON.stringify({
          localHost: "mini",
          localRoot: join(dir, "local"),
          remotes: [{ host: "macpro", sshTarget: "x:y/", root: remote }],
        }),
      );
      const db = join(dir, "u.db");
      const proc = Bun.spawnSync({
        cmd: [process.execPath, "run", MAIN, "ingest", "--config", cfg, "--db", db],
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

describe("a slug with nothing to ask is named, not read as plain unresolved (muninn-cloud)", () => {
  test("the refresh line carries the slug the alias resolved to", async () => {
    const { MergeConfirmRefresher, formatConfirmLine } = await import("../src/merge-confirm");
    const report = await new MergeConfirmRefresher(0).refresh({
      sink: { upsertMergeConfirm: () => {} },
      repos: ["/acme/muninn-cloud", "/acme/nope"],
      repoPaths: { "example-org/meadow-muninn": "/acme/muninn-cloud" },
      unconfirmed: [],
      sinceIso: at(0),
      isCheckout: () => false,
      runGit: async () => ({ ok: true, out: "" }),
    });
    const lines = report.repos.map(formatConfirmLine);
    expect(lines[0]).toBe(
      "`/acme/muninn-cloud` — no checkout here; resolves to example-org/meadow-muninn, no unconfirmed PR to ask",
    );
    expect(lines[1]).toBe("`/acme/nope` — unresolved");
    // A slug that WAS refused keeps its own line: it had a PR to ask.
    const refused = await new MergeConfirmRefresher(0).refresh({
      sink: { upsertMergeConfirm: () => {} },
      repos: ["acme/x"],
      repoPaths: undefined,
      unconfirmed: [{ repo: "acme/x", prNumber: 3 }],
      sinceIso: at(0),
      ghOwners: ["RuneLind"],
      runGit: async () => ({ ok: true, out: "" }),
    });
    expect(formatConfirmLine(refused.repos[0]!)).toBe("`acme/x` — gh-not-allowed: owner acme is not in ghConfirmOwners");
  });
});
