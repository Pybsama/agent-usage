/**
 * Round-20 P4, third build (claude-usage #328), fix round 3: the class check on
 * E11. One row per cell of E11's state table (the PR body's "Class check
 * (round 3)" section, the comment on `e11Refuses`), each run against BOTH
 * surfaces: the ledger's rows (`buildPipelineLedger`) and `/api/merges`'
 * (`mergesForSessions`), through a real store so `hook-refused`, `merge-ok`
 * and `merge-queued` reach both through the same SQL.
 *
 * A cell's reading is the PR's: `unconfirmed` — every ledger row is
 * `merge-unconfirmed` and no `/api/merges` row carries a subject (E11
 * refused); `merged` — both surfaces read exactly what the same blocks read
 * with every refusal removed (E11 cannot apply), and the PR is merged on both.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPipelineLedger } from "../src/pipeline-ledger";
import { PIPELINE_MARKERS_VERSION } from "../src/pipeline-markers";
import { SqliteStore } from "../src/store";

const at = (hh: number, mm = 0, ss = 0, d = 19) => new Date(Date.UTC(2026, 10, d, hh, mm, ss)).toISOString();

interface Block {
  /** `cmd` is a `gh pr merge`, `compose` a pbcopy/clip.sh squash message. */
  kind: "cmd" | "compose";
  at: string;
  /** A gate hook refused the call (`hook-refused` on its tool_use_id). */
  refused?: boolean;
  /** The command printed a merge (`merge-ok`). */
  ok?: boolean;
  /** The command enqueued (`merge-queued`: `--auto` or the merge queue). */
  queued?: boolean;
  /** The event's `repo` (a `-R owner/repo` key); default the cwd. */
  repo?: string;
  /** No tool_use_id (a refusal cannot be keyed on it). */
  noId?: boolean;
}
interface Cell {
  name: string;
  blocks: Block[];
  /** The confirmation: GitHub's `mergedAt` (`gh`) or a committer date (`git`, approximate). */
  confirm?: { mergedAt: string; source: "gh" | "git"; project?: string };
  reading: "merged" | "unconfirmed";
  pr?: number;
  project?: string;
  session?: string;
}

const CWD = "/acme/skatt";
const CELLS: Cell[] = [
  // ── Every command refused (E11 armed): the age of the confirmation decides.
  {
    name: "A11 the phantom: claude-usage #1 merged in July, a refused stub-gh command in November (eaab8321)",
    session: "eaab8321",
    pr: 1,
    project: "/cu",
    blocks: [{ kind: "cmd", at: at(21, 57, 0, 27), refused: true }],
    confirm: { mergedAt: "2026-07-05T16:41:51.000Z", source: "gh" },
    reading: "unconfirmed",
  },
  // ── Some command not refused (E11 disarmed): any command that ran.
  { name: "B1 ANY/ALL: refused 12:08, retry 12:10 ran with no merge-ok ('already merged'), gh 12:00", blocks: [{ kind: "cmd", at: at(12, 8), refused: true }, { kind: "cmd", at: at(12, 10) }], confirm: { mergedAt: at(12, 0), source: "gh" }, reading: "merged" },
  // ── The cwd key plus a `-R owner/repo` key: the ledger folds the two rows,
  // `/api/merges` keeps two groups. Both read the (session, PR) basis.
  { name: "F2 `-R` command refused, cwd retry ran ('already merged')", project: "/acme/api-claude", blocks: [{ kind: "cmd", at: at(12, 8), refused: true, repo: "example-org/api" }, { kind: "cmd", at: at(12, 10) }], confirm: { mergedAt: at(12, 0), source: "gh", project: "example-org/api" }, reading: "merged" },
];

/** The two surfaces' readings of one cell, through a scratch store. */
function run(cell: Cell): { ledger: string[]; api: (string | null)[] } {
  const dir = mkdtempSync(join(tmpdir(), "p4c-e11-"));
  const s = new SqliteStore(join(dir, "u.db"));
  try {
    const pr = cell.pr ?? 40;
    const project = cell.project ?? CWD;
    const session = cell.session ?? "ses";
    const subject = `Ship (#${pr})`;
    let k = 0;
    const put = (kind: string, timestamp: string, toolUseId: string, over: Record<string, unknown> = {}) =>
      s.upsertPipelineEvent({
        host: "macpro",
        provider: "claude",
        sessionId: session,
        uuid: `e${++k}`,
        toolUseId,
        seq: 0,
        timestamp,
        project,
        kind: kind as never,
        prNumber: null,
        repo: project,
        quote: kind,
        markersVersion: PIPELINE_MARKERS_VERSION,
        ...over,
      });
    cell.blocks.forEach((b, i) => {
      const id = b.noId ? "" : `t${i}`;
      const repo = b.repo ?? project;
      if (b.kind === "compose") put("squash-composed", b.at, id, { prNumber: pr, repo, quote: subject });
      else {
        const r = b.repo ? ` -R ${b.repo}` : "";
        const auto = b.queued ? " --auto" : "";
        put("merge-cmd", b.at, id, { prNumber: pr, repo, quote: `gh pr merge ${pr}${r} --squash${auto} --subject "${subject}"` });
      }
      if (b.refused) put("hook-refused", b.at, id, { quote: "PreToolUse:Bash hook error: merge-gate-deny" });
      if (b.ok) put("merge-ok", b.at, id, { quote: "Merged pull request" });
      if (b.queued) put("merge-queued", b.at, id, { quote: "will be automatically merged" });
    });
    if (cell.confirm) {
      s.upsertMergeConfirm({
        project: cell.confirm.project ?? project,
        prNumber: pr,
        sha: `sha${pr}`,
        subject,
        confirmedAt: at(12, 0, 0, 28),
        source: cell.confirm.source,
        mergedAt: cell.confirm.mergedAt,
        ...(cell.confirm.source === "git" ? { mergedAtApprox: true } : {}),
      });
    }
    return {
      ledger: buildPipelineLedger(s.ledgerInputForSessions([session]))
        .merges.filter((m) => m.prNumber === pr)
        .map((m) => m.state),
      api: s.mergesForSessions([session]).filter((r) => r.prNumber === pr).map((r) => r.subject),
    };
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("E11 state table: one rule, both surfaces", () => {
  for (const cell of CELLS) {
    test(cell.name, () => {
      const got = run(cell);
      expect(got.ledger.length).toBeGreaterThan(0);
      expect(got.api.length).toBeGreaterThan(0);
      if (cell.reading === "unconfirmed") {
        expect({ ledger: [...new Set(got.ledger)], api: [...new Set(got.api)] }).toEqual({ ledger: ["merge-unconfirmed"], api: [null] });
        return;
      }
      // Merged: exactly what the same blocks read with no refusal, where E11
      // cannot apply (a fold cell keeps a cwd row no confirmation is keyed
      // to, unconfirmed with or without E11), and the PR is merged on both.
      const bare = run({ ...cell, blocks: cell.blocks.map(({ refused: _, ...b }) => b) });
      expect(got).toEqual(bare);
      expect(got.ledger).toContain("merged");
      expect(got.api.some((x) => x !== null)).toBe(true);
    });
  }
});
