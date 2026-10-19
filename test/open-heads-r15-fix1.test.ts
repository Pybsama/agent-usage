// Round-15 P4, fix round 1 batch 1: an open head obeys the merged head's
// reach rule (the ledger's generation time standing in for the merge) and
// never displaces the clock's pick of another PR; stale OPEN rows are
// re-asked, cleared by NOT_FOUND, aged out; both gh halves count alike.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONFIRM_EXPORT_FILE,
  indexHeadRefs,
  readRemoteConfirmExports,
  runConfirmExport,
  type ConfirmExportFile,
} from "../src/confirm-export";
import { MergeConfirmRefresher, type GhRunner } from "../src/merge-confirm";
import {
  buildPipelineLedger,
  type LedgerEvent,
  type LedgerInput,
  type LedgerReview,
  type PrHeadRef,
} from "../src/pipeline-ledger";
import { SqliteStore } from "../src/store";

const T0 = Date.parse("2026-10-16T12:00:00Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const DAY = 86_400;
const MEADOW = "/Users/rune/source/acme/meadow-api";
const HUGINN = "/Users/rune/source/private/huginn";

let n = 0;
const attempt = (sec: number, pr: number, ok: boolean, session = "s1"): LedgerEvent => ({
  host: "macpro",
  sessionId: session,
  uuid: `e${++n}`,
  toolUseId: `tu${n}`,
  seq: 0,
  timestamp: at(sec),
  project: MEADOW,
  kind: "merge-cmd",
  prNumber: pr,
  repo: MEADOW,
  quote: `gh pr merge ${pr}`,
  mergeOk: ok ? 1 : 0,
});
const merged = (pr: number, sec: number): PrHeadRef => ({ repo: MEADOW, prNumber: pr, headRef: "fix", mergedAt: at(sec) });
const open = (pr: number, seenSec?: number): PrHeadRef => ({
  repo: MEADOW,
  prNumber: pr,
  headRef: "fix",
  mergedAt: null,
  ...(seenSec !== undefined ? { seenAt: at(seenSec) } : {}),
});
const review: LedgerReview = {
  toolUseId: "tu_r",
  sessionId: "s1",
  timestamp: at(-600),
  prNumber: null,
  repo: "=example-org/meadow-api@fix",
  project: MEADOW,
  agentId: "ag1",
  findingsCount: 1,
  empirical: true,
  verdictQuote: "Verdict: 1 finding",
  hasVerdict: true,
};
const reviewed = (over: Partial<LedgerInput>) =>
  buildPipelineLedger({
    merges: [],
    gates: [],
    reviewTyped: [],
    reviews: [review],
    confirms: [],
    campaignSessions: new Set(),
    repoUrls: { [MEADOW]: "example-org/meadow-api" },
    ...over,
  })
    .merges.filter((m) => m.reviewed)
    .map((m) => m.prNumber);

describe("item 1: an open head's reach and precedence", () => {
  // s1 launches at -600 and merges #10 at +44 min; #20 reuses branch `fix`
  // three days later.
  const merges = [attempt(2640, 10, true), attempt(3 * DAY, 20, false)];

  test("(a) an open #20 never takes the launch the clock places on #10", () => {
    expect(reviewed({ merges })).toEqual([10]);
    expect(reviewed({ merges, prHeads: [open(20)], nowIso: at(3 * DAY + 3600) })).toEqual([10]);
    // Out of the open head's reach: the clock's #10 still stands.
    expect(reviewed({ merges, prHeads: [open(20)], nowIso: at(20 * DAY) })).toEqual([10]);
  });

  test("(a) a merged #10 credited by head keeps it when an open #20 reuses the branch", () => {
    expect(reviewed({ merges, prHeads: [merged(10, 2640)], nowIso: at(3 * DAY + 3600) })).toEqual([10]);
    expect(reviewed({ merges, prHeads: [merged(10, 2640), open(20)], nowIso: at(3 * DAY + 3600) })).toEqual([10]);
    // Even where the clock's pick is the open #20: a merged head in reach wins.
    const m = [attempt(60, 20, false), attempt(2640, 10, true, "s2")];
    expect(reviewed({ merges: m, prHeads: [merged(10, 2640), open(20)], nowIso: at(3 * DAY) })).toEqual([10]);
  });

  test("(b) an open head credits only inside [launch, launch + 14 d] of the generation time, as a merge then would", () => {
    const m = [attempt(60, 30, false)];
    expect(reviewed({ merges: m, prHeads: [open(30)], nowIso: at(DAY) })).toEqual([30]);
    expect(reviewed({ merges: m, prHeads: [merged(30, DAY)], nowIso: at(DAY) })).toEqual([30]);
    // Twenty days on, still open: not credited, as a merge at that time is not.
    expect(reviewed({ merges: m, prHeads: [open(30)], nowIso: at(20 * DAY) })).toEqual([]);
    expect(reviewed({ merges: m, prHeads: [merged(30, 20 * DAY)], nowIso: at(20 * DAY) })).toEqual([]);
  });

  test("an open head last seen more than 7 days before the generation time is ignored", () => {
    // #40's only row is in another session, so the clock (s1) places nothing.
    const m = [attempt(60, 40, false, "s2")];
    expect(reviewed({ merges: m, prHeads: [open(40, -DAY)], nowIso: at(DAY) })).toEqual([40]);
    expect(reviewed({ merges: m, prHeads: [open(40, -7 * DAY)], nowIso: at(DAY) })).toEqual([]);
  });
});

// Fix round 2 batch 1, item 1: the clock never places a branch target on a
// row whose PR has a known head (merged or open) on another branch.
describe("fix round 2 item 1: a known head on another branch vetoes the clock", () => {
  const other = (pr: number, mergedSec: number | null): PrHeadRef => ({
    repo: MEADOW,
    prNumber: pr,
    headRef: "other",
    mergedAt: mergedSec === null ? null : at(mergedSec),
  });

  test("P1 #15 (head `other`) merged before open P2 #20's attempt: #20 keeps the launch", () => {
    const merges = [attempt(2640, 15, true), attempt(3600, 20, false)];
    expect(reviewed({ merges, prHeads: [other(15, 2640), open(20)], nowIso: at(DAY) })).toEqual([20]);
    // Once #20 merges, its merged head credits it.
    const done = [attempt(2640, 15, true), attempt(3600, 20, true)];
    expect(reviewed({ merges: done, prHeads: [other(15, 2640), merged(20, 3600)], nowIso: at(DAY) })).toEqual([20]);
  });

  test("no #20 row yet: #15 (head `other`) is not credited", () => {
    const merges = [attempt(2640, 15, true)];
    expect(reviewed({ merges, prHeads: [other(15, 2640), open(20)], nowIso: at(DAY) })).toEqual([]);
  });

  test("an OPEN head on another branch vetoes the clock's row too", () => {
    const merges = [attempt(2640, 15, false), attempt(3600, 20, false)];
    expect(reviewed({ merges, prHeads: [other(15, null), open(20)], nowIso: at(DAY) })).toEqual([20]);
  });

  test("no head names the branch: the clock skips a row whose PR's head is another branch", () => {
    const merges = [attempt(2640, 15, true)];
    expect(reviewed({ merges, prHeads: [other(15, 2640)], nowIso: at(DAY) })).toEqual([]);
    // A row of a PR with no known head still takes the clock.
    expect(reviewed({ merges: [attempt(2640, 16, true)], prHeads: [other(15, 2640)], nowIso: at(DAY) })).toEqual([16]);
  });
});

// Fix round 2 batch 1, item 2: without `nowIso`, "now" is the newest timestamp
// the input carries, so the process clock never changes the ledger.
describe("fix round 2 item 2: the ledger does not read the process clock", () => {
  test("an open head credits the same a day or a month after the input", () => {
    // #40's only row is in s2, so the clock (s1) places nothing.
    const input = { merges: [attempt(60, 40, false, "s2")], prHeads: [open(40, 0)] };
    const real = Date.now;
    try {
      Date.now = () => T0 + DAY * 1000;
      const dayAfter = reviewed(input);
      Date.now = () => T0 + 30 * DAY * 1000;
      const monthAfter = reviewed(input);
      expect([dayAfter, monthAfter]).toEqual([[40], [40]]);
    } finally {
      Date.now = real;
    }
  });

  test("an explicit nowIso still overrides it", () => {
    const input = { merges: [attempt(60, 40, false, "s2")], prHeads: [open(40, 0)] };
    expect(reviewed({ ...input, nowIso: at(30 * DAY) })).toEqual([]);
  });
});

const scratch = () => mkdtempSync(join(tmpdir(), "claude-usage-r15-fix1-"));
const view = (state: string) =>
  JSON.stringify({ state, mergedAt: null, mergeCommit: null, title: "T", headRefName: "feat-x" });
const NOT_FOUND = { ok: false, out: "", error: "GraphQL: Could not resolve to a PullRequest with the number of 7." };

const refresh = async (o: {
  checkout: boolean;
  answer: { ok: boolean; out: string; error?: string };
  unconfirmed?: number[];
  merged?: number[];
  openHeads?: number[];
}) => {
  const calls: number[] = [];
  const misses: unknown[] = [];
  const runGh: GhRunner = async (_slug, pr) => {
    calls.push(pr);
    return o.answer;
  };
  const report = await new MergeConfirmRefresher(0).refresh(
    {
      sink: {
        upsertMergeConfirm: () => true,
        upsertPrHeadRef: () => true,
        upsertPrHeadOpen: () => true,
        upsertPrHeadMiss: (m) => void misses.push(m),
      },
      repos: [HUGINN],
      repoPaths: undefined,
      repoUrls: { [HUGINN]: "RuneLind/huginn" },
      unconfirmed: (o.unconfirmed ?? []).map((prNumber) => ({ repo: HUGINN, prNumber })),
      merged: (o.merged ?? []).map((prNumber) => ({ repo: HUGINN, prNumber })),
      openHeads: (o.openHeads ?? []).map((prNumber) => ({ repo: "RuneLind/huginn", prNumber })),
      knownHeads: [],
      sinceIso: "2026-10-01T00:00:00Z",
      now: () => T0,
      isCheckout: () => o.checkout,
      runGit: async () => ({ ok: true, out: "" }),
      runGh,
      ghOwners: ["RuneLind"],
    },
    true,
  );
  return { calls, misses, heads: report.heads };
};

describe("item 2: stale OPEN rows have an exit", () => {
  test("a stored OPEN row outside the 90-day lists is asked, after the landed backlog", async () => {
    const r = await refresh({ checkout: true, answer: { ok: true, out: view("OPEN") }, merged: [8], openHeads: [7] });
    expect(r.calls).toEqual([8, 7]);
  });

  test("a stored OPEN row the confirm half asks this refresh is not asked again by the head half", async () => {
    const r = await refresh({ checkout: false, answer: { ok: true, out: view("OPEN") }, unconfirmed: [7], openHeads: [7] });
    expect(r.calls).toEqual([7]);
  });

  test("NOT_FOUND clears the OPEN row on the head half", async () => {
    const r = await refresh({ checkout: true, answer: NOT_FOUND, openHeads: [7] });
    expect(r.misses).toEqual([{ repo: "RuneLind/huginn", prNumber: 7, state: "NOT_FOUND" }]);
  });

  test("NOT_FOUND clears the OPEN row on the confirm half", async () => {
    const r = await refresh({ checkout: false, answer: NOT_FOUND, unconfirmed: [7] });
    expect(r.calls).toEqual([7]);
    expect(r.misses).toEqual([{ repo: "RuneLind/huginn", prNumber: 7, state: "NOT_FOUND" }]);
  });

  test("a re-asked OPEN row refreshes recorded_at, served as seenAt; openHeadAsks lists it", () => {
    const dir = scratch();
    const store = new SqliteStore(join(dir, "s.db"), { host: "mini" });
    try {
      const h = { repo: "RuneLind/huginn", prNumber: 7, headRef: "feat-x" };
      expect(store.upsertPrHeadOpen(h, at(0))).toBe(true);
      expect(store.upsertPrHeadOpen(h, at(DAY))).toBe(false);
      const raw = (store as unknown as { db: { query(s: string): { get(): unknown } } }).db;
      expect(raw.query("SELECT recorded_at AS r FROM pr_head_ref").get()).toEqual({ r: at(DAY) });
      expect(store.storedHeadRefs()).toEqual([{ ...h, mergedAt: null, seenAt: at(DAY) }]);
      expect(store.openHeadAsks()).toEqual([{ repo: "RuneLind/huginn", prNumber: 7 }]);
      store.upsertPrHeadRef({ ...h, prNumber: 8, mergedAt: at(0) });
      expect(store.storedHeadRefs()[1]).toEqual({ ...h, prNumber: 8, mergedAt: at(0) });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the export keeps a failed repo's open list only while it is under 7 days old, and serves listedAt as seenAt", async () => {
    const dir = scratch();
    try {
      const out = join(dir, CONFIRM_EXPORT_FILE);
      const prev = (ageDays: number): ConfirmExportFile => ({
        generatedAt: at(-ageDays * DAY),
        host: "macpro",
        owners: ["example-org"],
        user: "RuneLind",
        repos: { "example-org/meadow-api": [], "example-org/meadow-web": [] },
        open: { "example-org/meadow-api": [{ pr: 3564, headRef: "fix" }] },
        listedAt: { "example-org/meadow-api": at(-ageDays * DAY), "example-org/meadow-web": at(-ageDays * DAY) },
      });
      const run = async (ageDays: number) => {
        writeFileSync(out, JSON.stringify(prev(ageDays)));
        return runConfirmExport({
          out,
          slugs: ["example-org/meadow-api", "example-org/meadow-web"],
          owners: ["example-org"],
          host: "macpro",
          sinceIso: "2026-07-21T00:00:00Z",
          whoami: async () => ({ ok: true, login: "RuneLind" }),
          runGh: async (slug) => (slug === "example-org/meadow-web" ? { ok: true, out: "[]", openOut: "[]" } : { ok: false, out: "", error: "SSO" }),
          now: () => T0,
        });
      };
      expect((await run(8)).written!.open).toBeUndefined();
      expect((await run(6)).written!.open).toEqual({ "example-org/meadow-api": [{ pr: 3564, headRef: "fix" }] });
      expect(indexHeadRefs(readRemoteConfirmExports([{ host: "macpro", dir }]))).toEqual([
        { repo: "example-org/meadow-api", prNumber: 3564, headRef: "fix", mergedAt: null, seenAt: at(-6 * DAY) },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("item 3: both halves count an answer the same way", () => {
  for (const checkout of [true, false]) {
    const half = checkout ? "head half" : "confirm half";
    test(`${half}: OPEN counts in open only, CLOSED in notMerged`, async () => {
      const o = await refresh({ checkout, answer: { ok: true, out: view("OPEN") }, unconfirmed: [7] });
      expect(o.heads?.open).toBe(1);
      expect(o.heads?.notMerged).toBeUndefined();
      const c = await refresh({ checkout, answer: { ok: true, out: view("CLOSED") }, unconfirmed: [7] });
      expect(c.heads?.notMerged).toBe(1);
      expect(c.heads?.open).toBeUndefined();
    });
  }
});
