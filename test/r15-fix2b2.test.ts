// Round-15 P4, fix round 2 batch 2: `mergesForSessions` folds a
// `<known>-<suffix>` key onto every checkout the merge table ever named, as the
// ledger does, and both truncation log lines print the `--limit` passed.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIRM_EXPORT_FILE, formatExportLog, runConfirmExport } from "../src/confirm-export";
import { buildPipelineLedger } from "../src/pipeline-ledger";
import { SqliteStore } from "../src/store";

const GROCERY = "/Users/rune/source/private/nm-ai-grocerybot";

describe("item 1: /api/merges keys a <known>-<suffix> row as the ledger does", () => {
  test("nm-ai-grocerybot #9: asked for the -gate session alone, the row folds and confirms", () => {
    const dir = mkdtempSync(join(tmpdir(), "r15-fix2b2-"));
    const store = new SqliteStore(join(dir, "d.db"), { host: "mini" });
    try {
      const put = (sessionId: string, project: string, repo: string, pr: number, subject: string, ts: string) =>
        store.upsertPipelineEvent({
          host: "mini",
          sessionId,
          uuid: `u-${sessionId}`,
          toolUseId: `tu-${sessionId}`,
          seq: 0,
          timestamp: ts,
          project,
          repo,
          kind: "merge-cmd",
          prNumber: pr,
          quote: `gh pr merge ${pr} --squash --subject "${subject}"`,
          markersVersion: 24,
        });
      // The checkout's own session, outside the asked set.
      put("s_home", GROCERY, GROCERY, 3, "Add the basket model (#3)", "2026-10-10T12:00:00.000Z");
      // Session 95820151's shape: run in mimir, `cd`-keyed to the -gate checkout.
      put("s_gate", "/Users/rune/source/private/mimir", `${GROCERY}-gate`, 9, "Add the gate (#9)", "2026-10-12T12:00:00.000Z");
      store.upsertMergeConfirm({
        project: GROCERY,
        prNumber: 9,
        sha: "d20e22c7",
        subject: "Add the gate",
        confirmedAt: "2026-10-12T12:05:00.000Z",
        source: "gh",
      });
      const ledger = buildPipelineLedger(store.ledgerInputForSessions(["s_gate"])).merges;
      expect(ledger.map((m) => [m.repo, m.prNumber, m.confirm?.sha ?? null])).toEqual([[GROCERY, 9, "d20e22c7"]]);
      const rows = store.mergesForSessions(["s_gate"]);
      expect(rows.map((r) => [r.repo, r.prNumber, r.subject])).toEqual([[GROCERY, 9, "Add the gate"]]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const T0 = "2026-10-19T12:00:00.000Z";
const merged = (pr: number, login: string) => ({
  number: pr,
  title: `PR ${pr}`,
  mergedAt: "2026-10-01T13:53:11Z",
  mergeCommit: { oid: `sha${pr}` },
  author: { login },
  mergedBy: { login },
});
const openEntry = (pr: number, login: string) => ({ number: pr, state: "OPEN", headRefName: `b${pr}`, author: { login } });

async function exportWith(mergedList: unknown[], openList: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), "r15-fix2b2-x-"));
  try {
    const out = join(dir, CONFIRM_EXPORT_FILE);
    const result = await runConfirmExport({
      out,
      slugs: ["example-org/meadow-api"],
      owners: ["example-org"],
      host: "macpro",
      sinceIso: "2026-07-21T00:00:00Z",
      whoami: async () => ({ ok: true, login: "RuneLind" }),
      runGh: async () => ({ ok: true, out: JSON.stringify(mergedList), openOut: JSON.stringify(openList) }),
      now: () => Date.parse(T0),
      limit: 3,
    });
    return formatExportLog(result, out, "2026-07-21T00:00:00Z", T0).slice(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("item 3: both truncation lines print the --limit passed", () => {
  test("3 raw merged PRs, 1 of them the user's, at --limit 3: the merged line says --limit 3", async () => {
    const lines = await exportWith([merged(30, "RuneLind"), merged(29, "colleague"), merged(28, "colleague")], []);
    expect(lines).toEqual([`${T0} confirm-export: example-org/meadow-api: TRUNCATED at --limit 3`]);
  });

  test("an open list of 4 answered at --limit 3: the open line says --limit 3", async () => {
    const open = [openEntry(100, "RuneLind"), openEntry(99, "c"), openEntry(98, "c"), openEntry(97, "c")];
    const lines = await exportWith([], open);
    expect(lines).toEqual([`${T0} confirm-export: example-org/meadow-api: open list TRUNCATED at --limit 3`]);
  });

  test("a repo with both lists truncated prints both lines", async () => {
    const lines = await exportWith(
      [merged(30, "RuneLind"), merged(29, "c"), merged(28, "c")],
      [openEntry(100, "RuneLind"), openEntry(99, "c"), openEntry(98, "c")],
    );
    expect(lines).toEqual([
      `${T0} confirm-export: example-org/meadow-api: TRUNCATED at --limit 3`,
      `${T0} confirm-export: example-org/meadow-api: open list TRUNCATED at --limit 3`,
    ]);
  });
});
