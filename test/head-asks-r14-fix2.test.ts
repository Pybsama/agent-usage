// Round-14 R14-3, fix round 2 batch 5: an OPEN answer is held back, not stored
// (H1); the head-ask holds, the owner compare, the gh timeout and the
// in-process answered set are pinned (H2); `deferred` counts the backlog an
// early stop leaves (H3).
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MergeConfirmRefresher,
  classifyGhFailure,
  refreshFromServe,
  spawnGhPrView,
  type GhRunner,
  type RefreshOptions,
} from "../src/merge-confirm";
import type { PrHeadRef } from "../src/pipeline-ledger";
import { PIPELINE_MARKERS_VERSION } from "../src/pipeline-markers";
import { SqliteStore } from "../src/store";

const HUGINN = "/Users/rune/source/private/huginn";
const HOUR = 3_600_000;
const T0 = Date.parse("2026-10-10T00:00:00Z");
const scratch = () => mkdtempSync(join(tmpdir(), "claude-usage-r14-fix2-"));
const answer = (state: string, head = "feat") =>
  JSON.stringify({ state, mergedAt: "2026-10-08T12:00:00Z", mergeCommit: { oid: "abc" }, title: "T", headRefName: head });
type Answer = Awaited<ReturnType<GhRunner>>;
const RATE = { ok: false, out: "", error: "HTTP 403: API rate limit exceeded for user ID 1." } as const;

/** A serve-shaped refresher over a real store: landed merges of RuneLind/huginn. */
function rig(merges: number[]) {
  const dir = scratch();
  const store = new SqliteStore(join(dir, "s.db"), { host: "mini" });
  merges.forEach((pr, k) =>
    (["merge-cmd", "merge-ok"] as const).forEach((kind) =>
      store.upsertPipelineEvent({
        host: "mini",
        sessionId: "s1",
        toolUseId: `tm${pr}`,
        seq: k,
        timestamp: "2026-10-08T12:00:00.000Z",
        project: HUGINN,
        prNumber: pr,
        repo: HUGINN,
        quote: `gh pr merge ${pr}`,
        markersVersion: PIPELINE_MARKERS_VERSION,
        uuid: `${kind}${pr}`,
        kind,
      }),
    ),
  );
  const refresher = new MergeConfirmRefresher(0);
  const cycle = async (hoursIn: number, gh: (pr: number) => Answer) => {
    const calls: number[] = [];
    const report = await refreshFromServe(refresher, {
      store,
      repoPaths: undefined,
      repoUrls: { [HUGINN]: "RuneLind/huginn" },
      nowMs: T0 + hoursIn * HOUR,
      runGit: async () => ({ ok: true, out: "" }),
      runGh: async (_slug, pr) => {
        calls.push(pr);
        return gh(pr);
      },
      ghOwners: ["RuneLind"],
      log: () => {},
    });
    return { calls, heads: report?.heads };
  };
  const done = () => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { store, cycle, done };
}

describe("H1: OPEN is not a definitive answer", () => {
  test("an OPEN PR is held back, asked again, and recorded when it merges", async () => {
    const r = rig([137]);
    try {
      let state = "OPEN";
      const gh = () => ({ ok: true, out: answer(state, "late") });
      const c0 = await r.cycle(0, gh);
      expect(c0.calls).toEqual([137]);
      // Round 15: the open head is kept (`mergedAt` null), and is no answer;
      // it counts in `open` only (fix round 1).
      expect(c0.heads).toEqual({ asked: 1, recorded: 0, deferred: 0, open: 1 });
      expect(r.store.storedHeadRefs()).toEqual([
        { repo: "RuneLind/huginn", prNumber: 137, headRef: "late", mergedAt: null, seenAt: expect.any(String) },
      ]);
      expect(r.store.answeredHeadAsks()).toEqual([]);
      // Held 1 h, then 2 h: asked at 0, 1, 3.
      const at: number[] = [];
      for (const h of [0.5, 1, 2, 3]) if ((await r.cycle(h, gh)).calls.length) at.push(h);
      expect(at).toEqual([1, 3]);
      state = "MERGED";
      expect((await r.cycle(7, gh)).heads).toMatchObject({ asked: 1, recorded: 1 });
      expect(r.store.storedHeadRefs().map((h) => [h.prNumber, h.headRef])).toEqual([[137, "late"]]);
      expect((await r.cycle(40, gh)).calls).toEqual([]);
    } finally {
      r.done();
    }
  });

  test("a MERGED head replaces a stored OPEN, CLOSED or NOT_FOUND row; never a MERGED one", () => {
    const dir = scratch();
    try {
      const store = new SqliteStore(join(dir, "s.db"), { host: "mini" });
      ["OPEN", "CLOSED", "NOT_FOUND"].forEach((state, k) =>
        store.upsertPrHeadMiss({ repo: "RuneLind/huginn", prNumber: 10 + k, state }),
      );
      for (const pr of [10, 11, 12]) {
        expect(store.upsertPrHeadRef({ repo: "RuneLind/huginn", prNumber: pr, headRef: `h${pr}`, mergedAt: "2026-10-08T12:00:00Z" })).toBe(true);
      }
      expect(store.upsertPrHeadRef({ repo: "RuneLind/huginn", prNumber: 10, headRef: "other", mergedAt: "2026-10-09T12:00:00Z" })).toBe(false);
      expect(store.db.query("SELECT pr_number AS pr, state, head_ref AS h FROM pr_head_ref ORDER BY pr").all()).toEqual([
        { pr: 10, state: "MERGED", h: "h10" },
        { pr: 11, state: "MERGED", h: "h11" },
        { pr: 12, state: "MERGED", h: "h12" },
      ]);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a stored OPEN row does not stop the ask (a database written before this round)", () => {
    const dir = scratch();
    try {
      const store = new SqliteStore(join(dir, "s.db"), { host: "mini" });
      store.upsertPrHeadMiss({ repo: "RuneLind/huginn", prNumber: 1, state: "OPEN" });
      store.upsertPrHeadMiss({ repo: "RuneLind/huginn", prNumber: 2, state: "CLOSED" });
      expect(store.answeredHeadAsks()).toEqual([{ repo: "RuneLind/huginn", prNumber: 2 }]);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** `refresh` with a hand-built sink: nothing persists unless the test says so. */
function bare(over: Partial<RefreshOptions> & { runGh: GhRunner }) {
  const refresher = new MergeConfirmRefresher(0);
  return (hoursIn: number) =>
    refresher.refresh(
      {
        sink: { upsertMergeConfirm: () => false, upsertPrHeadRef: () => false },
        repos: [],
        repoPaths: undefined,
        repoUrls: { [HUGINN]: "RuneLind/huginn" },
        merged: [{ repo: HUGINN, prNumber: 137 }],
        sinceIso: "2026-10-01T00:00:00Z",
        ghOwners: ["RuneLind"],
        now: () => T0 + hoursIn * HOUR,
        ...over,
      },
      true,
    );
}

describe("H2: the holds a success clears", () => {
  test("a head clears its PR's hold: the next failure waits 1 h, not 2 h (M9)", async () => {
    // The sink keeps nothing, so the PR is asked again after its head came back.
    const script: Answer[] = [
      { ok: false, out: "", error: "gh exited 1" },
      { ok: true, out: answer("MERGED") },
      { ok: false, out: "", error: "gh exited 1" },
      { ok: true, out: answer("MERGED") },
    ];
    const calls: number[] = [];
    const run = bare({ runGh: async () => script[calls.push(1) - 1]! });
    const at: number[] = [];
    for (const h of [0, 1, 2, 3]) {
      const before = calls.length;
      await run(h);
      if (calls.length > before) at.push(h);
    }
    expect(at).toEqual([0, 1, 2, 3]);
  });

  test("an answer clears a host-wide hold: the next incident starts at 1 h again (M10)", async () => {
    const r = rig([137, 138]);
    try {
      // 0 h: 137 rate-limited, every ask held 1 h. 1 h: 137 merged, then 138
      // rate-limited — a new incident, held 1 h, so asked again at 2 h.
      expect((await r.cycle(0, () => RATE)).calls).toEqual([137]);
      const c1 = await r.cycle(1, (pr) => (pr === 137 ? { ok: true, out: answer("MERGED") } : RATE));
      expect(c1.calls).toEqual([137, 138]);
      expect((await r.cycle(2, () => ({ ok: true, out: answer("MERGED") }))).calls).toEqual([138]);
    } finally {
      r.done();
    }
  });
});

describe("H2: the confirm path's owner compare ignores case (M4)", () => {
  for (const owners of [["runelind"], ["RUNELIND"]]) {
    test(`ghConfirmOwners ${JSON.stringify(owners)} records RuneLind/huginn's head`, async () => {
      const recorded: PrHeadRef[] = [];
      const report = await new MergeConfirmRefresher(0).refresh(
        {
          sink: { upsertMergeConfirm: () => true, upsertPrHeadRef: (h: PrHeadRef) => void recorded.push(h) },
          // Keyed by slug, as a repo with no checkout here is.
          repos: ["RuneLind/huginn"],
          repoPaths: undefined,
          repoUrls: { "RuneLind/huginn": "RuneLind/huginn" },
          unconfirmed: [{ repo: "RuneLind/huginn", prNumber: 5 }],
          sinceIso: "2026-10-01T00:00:00Z",
          ghOwners: owners,
          runGh: async () => ({ ok: true, out: answer("MERGED", "feat-5") }),
        },
        true,
      );
      expect(recorded.map((h) => h.headRef)).toEqual(["feat-5"]);
      expect(report.heads?.recorded).toBe(1);
    });
  }
});

describe("H2: a gh that hangs times out as a network failure (M21)", () => {
  // 20 s: the parent commit has no timeout argument and waits its 15 s.
  test("killed after the timeout, it says so, and classifies as network", async () => {
    const dir = scratch();
    try {
      const gh = join(dir, "gh");
      writeFileSync(gh, "#!/bin/sh\nexec sleep 30\n");
      chmodSync(gh, 0o755);
      const res = await spawnGhPrView("RuneLind/huginn", 1, gh, 200);
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/^gh timed out after (0\.2|15)s$/);
      expect(classifyGhFailure(res)).toBe("network");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("H2: a definitive no the sink cannot hold is not asked again in-process (M16)", () => {
  test("CLOSED with no upsertPrHeadMiss: one call over three refreshes", async () => {
    let calls = 0;
    const run = bare({
      runGh: async () => {
        calls++;
        return { ok: true, out: answer("CLOSED") };
      },
    });
    for (const h of [0, 2, 30]) await run(h);
    expect(calls).toBe(1);
  });
});

describe("H3: deferred counts the backlog an early stop leaves", () => {
  test("rate limit on the first ask: 1 asked, the other 5 deferred; held, all 6 deferred", async () => {
    const r = rig([101, 102, 103, 104, 105, 106]);
    try {
      const c0 = await r.cycle(0, () => RATE);
      expect(c0.calls).toHaveLength(1);
      expect(c0.heads).toMatchObject({ asked: 1, deferred: 5, failed: { "rate-limit": 1 } });
      const held = await r.cycle(0.5, () => RATE);
      expect(held.calls).toEqual([]);
      expect(held.heads).toEqual({ asked: 0, recorded: 0, deferred: 6 });
    } finally {
      r.done();
    }
  });

  test("gh missing: nothing asked, every PR deferred", async () => {
    const r = rig([101, 102, 103]);
    try {
      const c0 = await r.cycle(0, () => ({ ok: false, out: "", notFound: true, error: "gh not found" }));
      expect(c0.heads).toMatchObject({ asked: 0, deferred: 3, failed: { "gh-missing": 1 } });
    } finally {
      r.done();
    }
  });

  test("a sink that throws: the PRs after it are deferred", async () => {
    const run = bare({
      sink: {
        upsertMergeConfirm: () => false,
        upsertPrHeadRef: () => {
          throw new Error("SQLITE_BUSY");
        },
      },
      merged: [101, 102, 103, 104].map((prNumber) => ({ repo: HUGINN, prNumber })),
      runGh: async () => ({ ok: true, out: answer("MERGED") }),
    });
    expect((await run(0)).heads).toEqual({ asked: 1, recorded: 0, deferred: 3 });
  });
});
