// Round-14 R14-3: the three review-credit paths. An implementer brief is no
// review (#254, ruling E4); a branch target is credited through GitHub heads
// the merge-confirm `gh` path records for `ghConfirmOwners` owners; a
// reviewer's count is its closing `Verdict: N findings` line or nothing (#253,
// ruling E3).
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MergeConfirmRefresher, type GhRunner } from "../src/merge-confirm";
import { buildPipelineLedger, type PrHeadRef } from "../src/pipeline-ledger";
import {
  PIPELINE_MARKERS_VERSION,
  newPipelineScanState,
  pipelineEventsFromEntry,
  reviewRunFromEntry,
  type PipelineEvent,
} from "../src/pipeline-markers";
import { SqliteStore } from "../src/store";

const MUNINN = "/Users/rune/source/private/muninn";
const REPO_URLS = { [MUNINN]: "RuneLind/muninn" };
const scratch = () => mkdtempSync(join(tmpdir(), "claude-usage-r14-p2-"));

/** One `Agent` launch through the real extractor: its review-launch events. */
const launch = (type: string, prompt: string) =>
  pipelineEventsFromEntry(
    {
      type: "assistant",
      uuid: "u-l",
      sessionId: "s1",
      timestamp: "2026-10-08T19:28:00.000Z",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu_l", name: "Agent", input: { subagent_type: type, prompt } }],
      },
    },
    { sourceFile: "main", isProjectRoot: () => false, fallbackProject: MUNINN, host: "h" },
    newPipelineScanState(),
  ).filter((e) => e.kind === "review-launch");

describe("the launch rule (#254, E4)", () => {
  test("an implementer brief with a Review target: line credits nothing", () => {
    // muninn #662's fix-round implementer, as briefed.
    const brief =
      "Review target: https://github.com/RuneLind/muninn/pull/662\n\nFix round 1 on https://github.com/RuneLind/muninn/pull/662.";
    expect(launch("opus-implementer", brief)).toEqual([]);
    // ...and a branch target on one, as #679's implementer had.
    expect(launch("opus-implementer", "Review target: RuneLind/muninn@wiki-settled-questions-lane\n\nImplement PR 1.")).toEqual([]);
    // ...and one whose brief opens like a review: the type alone decides.
    expect(launch("opus-implementer", "Adversarial verify of fix round 1 on https://github.com/RuneLind/muninn/pull/662.")).toEqual([]);
  });

  test("a general-purpose brief that opens with the verify template still credits its PR", () => {
    const brief =
      "Review target: https://github.com/RuneLind/muninn/pull/662\n\n" +
      "Adversarial verify of fix round 1 on https://github.com/RuneLind/muninn/pull/662. Scope: ONLY the fix diff.";
    expect(launch("general-purpose", brief).map((e) => [e.prNumber, e.repo])).toEqual([[662, "=RuneLind/muninn"]]);
  });

  test("an implementer's own report is never a review run, launched as a reviewer or not", () => {
    const entry = {
      type: "assistant",
      uuid: "r1",
      sessionId: "s1",
      isSidechain: true,
      agentId: "a644d270d0c11a437",
      attributionAgent: "opus-implementer",
      timestamp: "2026-10-06T12:30:00.000Z",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "hb", name: "SubagentHandback", input: { message: "Verdict: 9 findings — fixed" } }],
      },
    };
    const ctx = { sourceFile: "sub", isProjectRoot: () => false, fallbackProject: MUNINN, host: "h" };
    expect(reviewRunFromEntry(entry, ctx, "agent-a644d270d0c11a437.jsonl", true)).toBeNull();
  });
});

/** A store holding one session's merges, one review launch and its run. */
function seed(
  store: SqliteStore,
  opts: { merges: [number, string][]; target: string; findings: number | null; quote?: string },
) {
  const pipe = (over: Partial<PipelineEvent> & { uuid: string; kind: PipelineEvent["kind"] }) =>
    store.upsertPipelineEvent({
      host: "mini",
      sessionId: "s_merge",
      toolUseId: "",
      seq: 0,
      timestamp: "2026-10-08T12:00:00.000Z",
      project: MUNINN,
      prNumber: null,
      repo: MUNINN,
      quote: "q",
      markersVersion: PIPELINE_MARKERS_VERSION,
      ...over,
    });
  opts.merges.forEach(([pr, ts], k) => {
    pipe({ uuid: `m${pr}`, kind: "merge-cmd", toolUseId: `tm${pr}`, prNumber: pr, timestamp: ts, seq: k, quote: `gh pr merge ${pr}` });
    pipe({ uuid: `ok${pr}`, kind: "merge-ok", toolUseId: `tm${pr}`, prNumber: pr, timestamp: ts, seq: k });
  });
  pipe({ uuid: "launch", kind: "review-launch", toolUseId: "tu_l", timestamp: "2026-10-08T11:00:00.000Z", repo: `=${opts.target}` });
  store.upsertLink({ toolUseId: "tu_l", agentId: "ag_l" });
  store.upsertReviewRun({
    agentId: "ag_l",
    sessionId: "s_merge",
    timestamp: "2026-10-08T11:20:00.000Z",
    findingsCount: opts.findings,
    empirical: true,
    verdictQuote: opts.quote ?? `Verdict: ${opts.findings} findings`,
    source: "handback",
    markersVersion: PIPELINE_MARKERS_VERSION,
  });
}

const ledgerOf = (store: SqliteStore) =>
  buildPipelineLedger(store.pipelineLedgerInput("2026-10-08T00:00:00.000Z", { repoUrls: REPO_URLS }));

describe("branch targets credit through stored GitHub heads (migration 18)", () => {
  const head = (pr: number, branch: string, mergedAt: string): PrHeadRef => ({
    repo: "RuneLind/muninn",
    prNumber: pr,
    headRef: branch,
    mergedAt,
  });

  test("parallel same-repo PRs: the branch's own PR, by head, not the clock's first merge", () => {
    const dir = scratch();
    try {
      const store = new SqliteStore(join(dir, "s.db"), { host: "mini" });
      seed(store, {
        merges: [
          [635, "2026-10-08T12:00:00.000Z"],
          [636, "2026-10-08T12:01:00.000Z"],
        ],
        target: "RuneLind/muninn@feat-b",
        findings: 2,
      });
      // No head stored: the clock credits the first merge after the launch.
      const before = ledgerOf(store).merges.filter((m) => m.reviewed);
      expect(before.map((m) => m.prNumber)).toEqual([635]);
      expect(before.map((m) => m.review.placedBy)).toEqual([{ clock: 1 }]);
      // The heads `gh` recorded: the review lands on #636, placed by head.
      expect(store.upsertPrHeadRef(head(635, "feat-a", "2026-10-08T12:00:00.000Z"))).toBe(true);
      expect(store.upsertPrHeadRef(head(636, "feat-b", "2026-10-08T12:01:00.000Z"))).toBe(true);
      // Insert-if-absent: a PR's head is recorded once.
      expect(store.upsertPrHeadRef(head(636, "other", "2026-10-08T12:01:00.000Z"))).toBe(false);
      const after = ledgerOf(store).merges.filter((m) => m.reviewed);
      expect(after.map((m) => m.prNumber)).toEqual([636]);
      expect(after.map((m) => m.review.placedBy)).toEqual([{ head: 1 }]);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a declared PR URL is placed as `url`", () => {
    const dir = scratch();
    try {
      const store = new SqliteStore(join(dir, "s.db"), { host: "mini" });
      seed(store, { merges: [[635, "2026-10-08T12:00:00.000Z"]], target: "RuneLind/muninn", findings: 1 });
      store.db.exec("UPDATE pipeline_event SET pr_number = 635 WHERE kind = 'review-launch'");
      expect(ledgerOf(store).merges.map((m) => m.review.placedBy)).toEqual([{ url: 1 }]);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a report with no closing Verdict line (#253, E3)", () => {
  test("is still a review: reviewed and empirical, its count null and stated as verdict-missing", () => {
    const dir = scratch();
    try {
      const store = new SqliteStore(join(dir, "s.db"), { host: "mini" });
      seed(store, {
        merges: [[635, "2026-10-08T12:00:00.000Z"]],
        target: "RuneLind/muninn",
        findings: null,
        quote: "1. a race",
      });
      store.db.exec("UPDATE pipeline_event SET pr_number = 635 WHERE kind = 'review-launch'");
      const [m] = ledgerOf(store).merges;
      expect(m).toMatchObject({ reviewed: true });
      expect(m!.review).toMatchObject({ verdicts: 1, launchedNoVerdict: 0, findings: 0, verdictMissing: 1, empirical: true });
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the extractor writes that row from the report alone", () => {
    const entry = {
      type: "assistant",
      uuid: "r1",
      sessionId: "s1",
      isSidechain: true,
      agentId: "a0b83b7f48a12eeaa",
      attributionAgent: "opus-finder",
      timestamp: "2026-10-10T10:00:00.000Z",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "hb",
            name: "SubagentHandback",
            input: { message: "- **Lint** (`lintWiki`): mimir has 797 findings, none new.\nAll 7 specs pass." },
          },
        ],
      },
    };
    const ctx = { sourceFile: "sub", isProjectRoot: () => false, fallbackProject: MUNINN, host: "h" };
    expect(reviewRunFromEntry(entry, ctx, "agent-a0b83b7f48a12eeaa.jsonl")).toMatchObject({
      findingsCount: null,
      source: "handback",
      verdictQuote: "All 7 specs pass.",
    });
    // A report in no countable shape at all was no review before v29.
    const plain = { ...entry, message: { role: "assistant", content: [{ type: "tool_use", id: "hb", name: "SubagentHandback", input: { message: "Checked the auth angle against the PR body." } }] } };
    expect(reviewRunFromEntry(plain, ctx, "agent-a0b83b7f48a12eeaa.jsonl")?.findingsCount).toBeNull();
  });
});

describe("the merge-confirm gh path records heads for ghConfirmOwners owners", () => {
  const answer = (pr: number, head: string) =>
    JSON.stringify({
      state: "MERGED",
      mergedAt: "2026-10-08T12:00:00Z",
      mergeCommit: { oid: `sha${pr}` },
      title: `PR ${pr}`,
      headRefName: head,
    });

  test("one call per landed PR, within the budget, never for a recorded head or another owner", async () => {
    const asked: string[] = [];
    const runGh: GhRunner = async (slug, pr) => {
      asked.push(`${slug}#${pr}`);
      return { ok: true, out: answer(pr, `branch-${pr}`) };
    };
    const recorded: PrHeadRef[] = [];
    const sink = { upsertMergeConfirm: () => false, upsertPrHeadRef: (h: PrHeadRef) => void recorded.push(h) };
    const merged = [
      ...Array.from({ length: 12 }, (_, k) => ({ repo: MUNINN, prNumber: 700 - k })),
      { repo: "/acme/meadow-api", prNumber: 3550 },
    ];
    const opts = {
      sink,
      repos: [],
      repoPaths: undefined,
      repoUrls: { ...REPO_URLS, "/acme/meadow-api": "example-org/meadow-api" },
      unconfirmed: [],
      merged,
      knownHeads: [{ repo: "runelind/muninn", prNumber: 700, headRef: "x", mergedAt: "2026-10-08T00:00:00Z" }],
      sinceIso: "2026-10-01T00:00:00Z",
      ghOwners: ["RuneLind"],
      runGh,
    };
    const refresher = new MergeConfirmRefresher(0);
    const first = await refresher.refresh(opts, true);
    // #700 is known; the next ten are asked; one waits; example-org is never asked.
    expect(asked).toEqual(Array.from({ length: 10 }, (_, k) => `RuneLind/muninn#${699 - k}`));
    expect(first.heads).toEqual({ asked: 10, recorded: 10, deferred: 1 });
    expect(recorded[0]).toEqual({ repo: "RuneLind/muninn", prNumber: 699, headRef: "branch-699", mergedAt: "2026-10-08T12:00:00Z" });
    const second = await refresher.refresh({ ...opts, knownHeads: [...opts.knownHeads, ...recorded] }, true);
    expect(second.heads).toEqual({ asked: 1, recorded: 1, deferred: 0 });
    expect(asked.at(-1)).toBe("RuneLind/muninn#689");
  });

  test("no ghConfirmOwners: no head is asked", async () => {
    let calls = 0;
    const report = await new MergeConfirmRefresher(0).refresh(
      {
        sink: { upsertMergeConfirm: () => false, upsertPrHeadRef: () => true },
        repos: [],
        repoPaths: undefined,
        repoUrls: REPO_URLS,
        merged: [{ repo: MUNINN, prNumber: 1 }],
        sinceIso: "2026-10-01T00:00:00Z",
        runGh: async () => {
          calls++;
          return { ok: true, out: answer(1, "b") };
        },
      },
      true,
    );
    expect(calls).toBe(0);
    expect(report.heads).toBeUndefined();
  });

  test("a confirm call's answer records its head at no extra call", async () => {
    let calls = 0;
    const recorded: PrHeadRef[] = [];
    const report = await new MergeConfirmRefresher(0).refresh(
      {
        sink: { upsertMergeConfirm: () => true, upsertPrHeadRef: (h: PrHeadRef) => void recorded.push(h) },
        repos: ["RuneLind/yggdrasil"],
        repoPaths: undefined,
        repoUrls: { "RuneLind/yggdrasil": "RuneLind/yggdrasil" },
        unconfirmed: [{ repo: "RuneLind/yggdrasil", prNumber: 9 }],
        sinceIso: "2026-10-01T00:00:00Z",
        ghOwners: ["RuneLind"],
        runGh: async (_slug, pr) => {
          calls++;
          return { ok: true, out: answer(pr, "feat-9") };
        },
      },
      true,
    );
    expect(calls).toBe(1);
    expect(recorded.map((h) => [h.repo, h.prNumber, h.headRef])).toEqual([["RuneLind/yggdrasil", 9, "feat-9"]]);
    expect(report.heads).toEqual({ asked: 0, recorded: 1, deferred: 0 });
  });
});
