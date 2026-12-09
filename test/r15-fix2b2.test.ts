// Round-15 P4, fix round 2 batch 2: `mergesForSessions` folds a
// `<known>-<suffix>` key onto every checkout the merge table ever named, as the
// ledger does, and both truncation log lines print the `--limit` passed.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

