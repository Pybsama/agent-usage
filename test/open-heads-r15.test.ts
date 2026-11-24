// Round-15 P4: an OPEN PR's head branch is recorded — by the mini's `gh`
// paths for RuneLind, and by the laptop's confirm export for example-org — so a
// branch target on a PR not yet merged credits it by head.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONFIRM_EXPORT_FILE,
  exportHeadRefs,
  indexHeadRefs,
  parseGhOpenList,
  readRemoteConfirmExports,
  runConfirmExport,
  validateExport,
  type ConfirmExportFile,
  type GhListRunner,
} from "../src/confirm-export";
import { MergeConfirmRefresher, type GhRunner } from "../src/merge-confirm";
import { SqliteStore } from "../src/store";

const HUGINN = "/Users/rune/source/private/huginn";
const T0 = Date.parse("2026-10-16T12:00:00Z");
const scratch = () => mkdtempSync(join(tmpdir(), "claude-usage-r15-open-"));
const view = (state: string, head = "feat-x") =>
  JSON.stringify({ state, mergedAt: state === "MERGED" ? "2026-10-16T13:00:00Z" : null, mergeCommit: state === "MERGED" ? { oid: "abc1234" } : null, title: "T", headRefName: head });

describe("pr_head_ref: OPEN rows (round 15)", () => {
  test("open head served with mergedAt null, not an answer; MERGED and CLOSED replace it; never over MERGED", () => {
    const dir = scratch();
    const store = new SqliteStore(join(dir, "s.db"), { host: "mini" });
    try {
      const h = { repo: "RuneLind/huginn", prNumber: 7, headRef: "feat-x" };
      expect(store.upsertPrHeadOpen(h)).toBe(true);
      expect(store.upsertPrHeadOpen(h)).toBe(false);
      expect(store.storedHeadRefs()).toEqual([{ ...h, mergedAt: null, seenAt: expect.any(String) }]);
      expect(store.answeredHeadAsks()).toEqual([]);
      // A PR closed unmerged loses its open head and is answered.
      expect(store.upsertPrHeadMiss({ repo: "RuneLind/huginn", prNumber: 7, state: "CLOSED" })).toBe(true);
      expect(store.storedHeadRefs()).toEqual([]);
      expect(store.answeredHeadAsks()).toEqual([{ repo: "RuneLind/huginn", prNumber: 7 }]);
      // Reopened: open again, then merged.
      expect(store.upsertPrHeadOpen(h)).toBe(true);
      expect(store.upsertPrHeadRef({ ...h, mergedAt: "2026-10-16T13:00:00Z" })).toBe(true);
      expect(store.upsertPrHeadOpen({ ...h, headRef: "other" })).toBe(false);
      expect(store.upsertPrHeadMiss({ repo: "RuneLind/huginn", prNumber: 7, state: "CLOSED" })).toBe(false);
      expect(store.storedHeadRefs()).toEqual([{ ...h, mergedAt: "2026-10-16T13:00:00Z" }]);
      // An OPEN row an earlier build wrote has no head: never served.
      store.upsertPrHeadMiss({ repo: "RuneLind/huginn", prNumber: 8, state: "OPEN" });
      expect(store.storedHeadRefs().map((r) => r.prNumber)).toEqual([7]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("merge-confirm records open heads (round 15)", () => {
  const run = async (checkout: boolean, state: string) => {
    const opens: unknown[] = [];
    const merged: unknown[] = [];
    const calls: number[] = [];
    const runGh: GhRunner = async (_slug, pr) => {
      calls.push(pr);
      return { ok: true, out: view(state) };
    };
    const report = await new MergeConfirmRefresher(0).refresh(
      {
        sink: {
          upsertMergeConfirm: () => true,
          upsertPrHeadRef: (h) => void merged.push(h),
          upsertPrHeadOpen: (h) => void opens.push(h),
        },
        repos: [HUGINN],
        // Mapped only for a checkout case: unmapped, `resolveRepoPath` stats the
        // real HUGINN/.git, which exists on the laptop and not on CI.
        repoPaths: checkout ? { [HUGINN]: HUGINN } : undefined,
        repoUrls: { [HUGINN]: "RuneLind/huginn" },
        unconfirmed: [{ repo: HUGINN, prNumber: 7 }],
        merged: [],
        knownHeads: [],
        sinceIso: "2026-10-01T00:00:00Z",
        now: () => T0,
        isCheckout: () => checkout,
        runGit: async () => ({ ok: true, out: "" }),
        runGh,
        ghOwners: ["RuneLind"],
      },
      true,
    );
    return { opens, merged, calls, heads: report.heads };
  };

  test("a checkout repo's unconfirmed PR is asked by the head half and its open head kept", async () => {
    const r = await run(true, "OPEN");
    expect(r.calls).toEqual([7]);
    expect(r.opens).toEqual([{ repo: "RuneLind/huginn", prNumber: 7, headRef: "feat-x", mergedAt: null }]);
    expect(r.heads).toMatchObject({ asked: 1, open: 1 });
    expect(r.heads?.notMerged).toBeUndefined();
  });

  test("a no-checkout repo's PR is asked once, by the confirm half, which keeps the open head", async () => {
    const r = await run(false, "OPEN");
    expect(r.calls).toEqual([7]);
    expect(r.opens).toHaveLength(1);
    expect(r.heads).toMatchObject({ open: 1 });
  });

  test("a CLOSED or MERGED answer records no open head", async () => {
    for (const checkout of [true, false]) {
      expect((await run(checkout, "CLOSED")).opens).toEqual([]);
      const m = await run(checkout, "MERGED");
      expect(m.opens).toEqual([]);
      expect(m.merged).toHaveLength(1);
    }
  });
});

describe("confirm export: open PRs (round 15)", () => {
  const ME = "RuneLind";
  const openList = JSON.stringify([
    { number: 3564, state: "OPEN", headRefName: "MEADOW-8359-kafka-kodeverk-som-tekst", author: { login: "RuneLind" } },
    { number: 3570, state: "OPEN", headRefName: "colleague", author: { login: "someone" } },
    { number: 3571, headRefName: "no-state", author: { login: "RuneLind" } },
  ]);
  const merged = JSON.stringify([
    { number: 3550, title: "t", mergedAt: "2026-10-10T00:00:00Z", mergeCommit: { oid: "abcdef1" }, author: { login: ME }, mergedBy: { login: ME }, headRefName: "b" },
  ]);

  test("only the user's OPEN entries with a head are kept", () => {
    expect(parseGhOpenList(openList, "runelind")).toEqual([
      { pr: 3564, headRef: "MEADOW-8359-kafka-kodeverk-som-tekst", author: "RuneLind" },
    ]);
    expect(parseGhOpenList("nope", ME)).toBeNull();
  });

  test("written, validated, read and indexed with mergedAt null; a failed run keeps the previous open list", async () => {
    const dir = scratch();
    try {
      const out = join(dir, CONFIRM_EXPORT_FILE);
      const base = { out, slugs: ["example-org/meadow-api"], owners: ["example-org"], host: "macpro", sinceIso: "2026-07-21T00:00:00Z", whoami: async () => ({ ok: true, login: ME }) };
      const ok: GhListRunner = async () => ({ ok: true, out: merged, openOut: openList });
      const r1 = await runConfirmExport({ ...base, runGh: ok, now: () => T0 });
      expect(r1.written!.open).toEqual({ "example-org/meadow-api": [{ pr: 3564, headRef: "MEADOW-8359-kafka-kodeverk-som-tekst", author: ME }] });
      expect(validateExport(JSON.parse(JSON.stringify(r1.written)))!.open).toEqual(r1.written!.open);
      expect(exportHeadRefs(r1.written)).toContainEqual({
        repo: "example-org/meadow-api",
        prNumber: 3564,
        headRef: "MEADOW-8359-kafka-kodeverk-som-tekst",
        mergedAt: null,
        seenAt: new Date(T0).toISOString(),
      });
      const idx = readRemoteConfirmExports([{ host: "macpro", dir }]);
      expect(indexHeadRefs(idx).map((h) => [h.prNumber, h.mergedAt])).toEqual([
        [3550, "2026-10-10T00:00:00Z"],
        [3564, null],
      ]);
      // A failed call keeps the previous list, open PRs included.
      const r2 = await runConfirmExport({
        ...base,
        slugs: ["example-org/meadow-api", "example-org/meadow-web"],
        runGh: async (slug) => (slug === "example-org/meadow-web" ? { ok: true, out: "[]", openOut: "[]" } : { ok: false, out: "", error: "SSO" }),
        now: () => T0 + 600_000,
      });
      expect(r2.written!.open).toEqual(r1.written!.open);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a PR in both lists is served once, as merged", () => {
    const dir = scratch();
    try {
      mkdirSync(dir, { recursive: true });
      const file: ConfirmExportFile = {
        generatedAt: new Date(T0).toISOString(),
        host: "macpro",
        owners: ["example-org"],
        user: ME,
        repos: { "example-org/meadow-api": [{ pr: 3564, sha: "abcdef1", subject: "t (#3564)", mergedAt: "2026-10-17T00:00:00Z", headRef: "h" }] },
        open: { "example-org/meadow-api": [{ pr: 3564, headRef: "h" }] },
        listedAt: { "example-org/meadow-api": new Date(T0).toISOString() },
      };
      writeFileSync(join(dir, CONFIRM_EXPORT_FILE), JSON.stringify(file));
      expect(indexHeadRefs(readRemoteConfirmExports([{ host: "macpro", dir }]))).toEqual([
        { repo: "example-org/meadow-api", prNumber: 3564, headRef: "h", mergedAt: "2026-10-17T00:00:00Z" },
      ]);
      expect(exportHeadRefs(file)).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
