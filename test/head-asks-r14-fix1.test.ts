// Round-14 R14-3, fix round 1 batch 3: a read-only pre-18 store reads no
// heads (V6); head asks are owner-gated, record definitive answers, back off
// transient failures and ask each slug#PR once (V7); every `/code-review`
// credit carries a placement label (V8).
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HEAD_ASK_BACKOFF_MAX_MS,
  MERGE_CONFIRM_GH_RETRY_MS,
  MergeConfirmRefresher,
  classifyGhFailure,
  refreshFromServe,
  type GhRunner,
} from "../src/merge-confirm";
import { buildPipelineLedger, type PrHeadRef } from "../src/pipeline-ledger";
import { PIPELINE_MARKERS_VERSION, type PipelineEvent } from "../src/pipeline-markers";
import { SqliteStore } from "../src/store";

const MUNINN = "/Users/rune/source/private/muninn";
const REPO_URLS = { [MUNINN]: "RuneLind/muninn" };
const scratch = () => mkdtempSync(join(tmpdir(), "claude-usage-r14-fix1-"));
const HOUR = 3_600_000;

describe("V6: a read-only open of a pre-18 database", () => {
  test("reads no heads instead of throwing", () => {
    const dir = scratch();
    try {
      const path = join(dir, "v17.db");
      new SqliteStore(path, { host: "mini" }).close();
      const raw = new Database(path);
      raw.exec("DROP TABLE pr_head_ref; PRAGMA user_version = 17;");
      raw.close();
      const ro = SqliteStore.openReadOnly(path);
      expect(() => ro.pipelineLedgerInput("2026-10-06T00:00:00Z")).not.toThrow();
      expect((ro as unknown as SqliteStore).storedHeadRefs()).toEqual([]);
      ro.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("any other read error still throws", () => {
    const dir = scratch();
    try {
      const path = join(dir, "bad.db");
      new SqliteStore(path, { host: "mini" }).close();
      const raw = new Database(path);
      raw.exec("DROP TABLE pr_head_ref; CREATE TABLE pr_head_ref (slug TEXT);");
      raw.close();
      const ro = SqliteStore.openReadOnly(path) as unknown as SqliteStore;
      expect(() => ro.storedHeadRefs()).toThrow(/no such column/);
      ro.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const merged = (state: string, head = "feat") =>
  JSON.stringify({ state, mergedAt: "2026-10-08T12:00:00Z", mergeCommit: { oid: "abc" }, title: "T", headRefName: head });

describe("V7a: a confirm answer records a head for a ghConfirmOwners owner only", () => {
  test("ghConfirmOwners unset: someorg/tool#5 is confirmed, its head is not recorded", async () => {
    let calls = 0;
    const recorded: PrHeadRef[] = [];
    const report = await new MergeConfirmRefresher(0).refresh(
      {
        sink: { upsertMergeConfirm: () => true, upsertPrHeadRef: (h: PrHeadRef) => void recorded.push(h) },
        repos: ["someorg/tool"],
        repoPaths: undefined,
        repoUrls: { "someorg/tool": "someorg/tool" },
        unconfirmed: [{ repo: "someorg/tool", prNumber: 5 }],
        sinceIso: "2026-10-01T00:00:00Z",
        runGh: async () => {
          calls++;
          return { ok: true, out: merged("MERGED", "feat-5") };
        },
      },
      true,
    );
    expect(calls).toBe(1);
    expect(recorded).toEqual([]);
    expect(report.heads).toBeUndefined();
  });
});

/** A serve-shaped refresher run over a real store, one cycle per call. */
function cycleRig(answer: (pr: number) => Awaited<ReturnType<GhRunner>>, merges: number[] = [137]) {
  const dir = scratch();
  const store = new SqliteStore(join(dir, "s.db"), { host: "mini" });
  merges.forEach((pr, k) =>
    (["merge-cmd", "merge-ok"] as const).forEach((kind) => store.upsertPipelineEvent({
      host: "mini",
      sessionId: "s1",
      toolUseId: `tm${pr}`,
      seq: k,
      timestamp: "2026-10-08T12:00:00.000Z",
      project: "/Users/rune/source/private/huginn",
      prNumber: pr,
      repo: "/Users/rune/source/private/huginn",
      quote: `gh pr merge ${pr}`,
      markersVersion: PIPELINE_MARKERS_VERSION,
      uuid: `${kind}${pr}`,
      kind,
    })),
  );
  const refresher = new MergeConfirmRefresher(0);
  const calls: number[] = [];
  const logs: string[] = [];
  const t0 = Date.parse("2026-10-10T00:00:00Z");
  const cycle = async (hoursIn: number) => {
    const before = calls.length;
    const report = await refreshFromServe(refresher, {
      store,
      repoPaths: undefined,
      repoUrls: { "/Users/rune/source/private/huginn": "RuneLind/huginn" },
      nowMs: t0 + hoursIn * HOUR,
      runGit: async () => ({ ok: true, out: "" }),
      runGh: async (_slug, pr) => {
        calls.push(pr);
        return answer(pr);
      },
      ghOwners: ["RuneLind"],
      log: (l) => logs.push(l),
    });
    return { calls: calls.length - before, report };
  };
  const done = () => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { store, cycle, calls, logs, done };
}

describe("V7b: definitive answers are recorded and never re-asked", () => {
  for (const [name, answer, state] of [
    ["CLOSED", () => ({ ok: true, out: merged("CLOSED") }), "CLOSED"],
    [
      "PR not found",
      () => ({ ok: false, out: "", error: "GraphQL: Could not resolve to a PullRequest with the number of 137. (repository.pullRequest)" }),
      "NOT_FOUND",
    ],
  ] as const) {
    test(`${name}: one call over eight hourly cycles, stored as ${state}`, async () => {
      const rig = cycleRig(answer);
      try {
        const perCycle: number[] = [];
        for (let h = 0; h < 8; h++) perCycle.push((await rig.cycle(h * 1.01)).calls);
        expect(perCycle).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
        expect(rig.store.answeredHeadAsks()).toEqual([{ repo: "RuneLind/huginn", prNumber: 137 }]);
        expect(rig.store.storedHeadRefs()).toEqual([]);
        expect(rig.store.db.query("SELECT state, head_ref FROM pr_head_ref").all()).toEqual([{ state, head_ref: null }]);
      } finally {
        rig.done();
      }
    });
  }
});

describe("V7b: transient failures back off exponentially, capped, and are reported", () => {
  test("rate limit: asked at 0, 1, 3, 7 h — every refresh before — and logged with its kind", async () => {
    const rig = cycleRig(() => ({ ok: false, out: "", error: "HTTP 403: API rate limit exceeded for user ID 1." }));
    try {
      const at: number[] = [];
      for (let h = 0; h < 8; h++) if ((await rig.cycle(h)).calls) at.push(h);
      expect(at).toEqual([0, 1, 3, 7]);
      const first = await rig.cycle(40);
      expect(first.report?.heads).toMatchObject({ asked: 1, failed: { "rate-limit": 1 } });
      expect(rig.logs.some((l) => /PR head asks failed \(rate-limit 1\): rate-limit: HTTP 403/.test(l))).toBe(true);
    } finally {
      rig.done();
    }
  });

  test("the hold never exceeds HEAD_ASK_BACKOFF_MAX_MS", async () => {
    const rig = cycleRig(() => ({ ok: false, out: "", error: "dial tcp: lookup api.github.com: no such host" }));
    try {
      // 1+2+4+8+16 h of holds, then 24 h each: asks at 0,1,3,7,15,31,55,79.
      const at: number[] = [];
      for (let h = 0; h <= 80; h++) if ((await rig.cycle(h)).calls) at.push(h);
      expect(HEAD_ASK_BACKOFF_MAX_MS).toBe(24 * HOUR);
      expect(MERGE_CONFIRM_GH_RETRY_MS).toBe(HOUR);
      expect(at).toEqual([0, 1, 3, 7, 15, 31, 55, 79]);
    } finally {
      rig.done();
    }
  });

  test("gh missing: no call counted as asked, held back like any host failure", async () => {
    const rig = cycleRig(() => ({ ok: false, out: "", notFound: true, error: "gh not found" }));
    try {
      const r0 = await rig.cycle(0);
      expect(r0.report?.heads).toMatchObject({ asked: 0, failed: { "gh-missing": 1 } });
      const tried: number[] = [];
      for (let h = 0; h < 8; h++) if ((await rig.cycle(h + 0.5)).report?.heads?.failed) tried.push(h);
      expect(tried).toEqual([1, 3, 7]);
    } finally {
      rig.done();
    }
  });

  test("a later success clears the hold and records the head", async () => {
    let fail = true;
    const rig = cycleRig(() => (fail ? { ok: false, out: "", error: "gh exited 1" } : { ok: true, out: merged("MERGED", "b") }));
    try {
      expect((await rig.cycle(0)).report?.heads).toMatchObject({ failed: { other: 1 } });
      fail = false;
      expect((await rig.cycle(1)).report?.heads).toMatchObject({ asked: 1, recorded: 1 });
      expect(rig.store.storedHeadRefs().map((h) => h.headRef)).toEqual(["b"]);
      expect((await rig.cycle(2)).calls).toBe(0);
    } finally {
      rig.done();
    }
  });
});

describe("V7b: which failures hold every ask", () => {
  test("gh's own error texts classify by kind", () => {
    expect(classifyGhFailure({ error: "To get started with GitHub CLI, please run:  gh auth login" })).toBe("auth");
    expect(classifyGhFailure({ error: "HTTP 401: Bad credentials (https://api.github.com/graphql)" })).toBe("auth");
    expect(classifyGhFailure({ error: "GraphQL: API rate limit exceeded for user ID 1." })).toBe("rate-limit");
    expect(classifyGhFailure({ error: "error connecting to api.github.com" })).toBe("network");
    expect(classifyGhFailure({ error: "gh timed out after 15s" })).toBe("network");
    expect(classifyGhFailure({ error: "GraphQL: Could not resolve to a PullRequest with the number of 9." })).toBe("not-found");
    // A repository gh cannot see may be a token scope, not a missing repo.
    expect(classifyGhFailure({ error: "GraphQL: Could not resolve to a Repository with the name 'x/y'." })).toBe("other");
    expect(classifyGhFailure({ notFound: true, error: "gh not found" })).toBe("gh-missing");
  });

  for (const [error, calls] of [
    ["HTTP 401: Bad credentials", 1],
    ["gh exited 1", 2],
  ] as const) {
    test(`${error}: ${calls === 1 ? "stops" : "does not stop"} the refresh's other asks`, async () => {
      const rig = cycleRig(() => ({ ok: false, out: "", error }), [137, 138]);
      try {
        expect((await rig.cycle(0)).calls).toBe(calls);
      } finally {
        rig.done();
      }
    });
  }
});

describe("V7c: one slug#PR named under two repo keys is asked and counted once", () => {
  test("11 PRs, one of them twice: 10 asked, 1 deferred, no duplicate call", async () => {
    const asked: string[] = [];
    const merges = [
      ...Array.from({ length: 11 }, (_, k) => ({ repo: MUNINN, prNumber: 700 - k })),
      // torrent-manager's shape: the oldest PR again, under its slug key, past the budget.
      { repo: "RuneLind/muninn", prNumber: 690 },
    ];
    const report = await new MergeConfirmRefresher(0).refresh(
      {
        sink: { upsertMergeConfirm: () => false, upsertPrHeadRef: () => true },
        repos: [],
        repoPaths: undefined,
        repoUrls: REPO_URLS,
        merged: merges,
        sinceIso: "2026-10-01T00:00:00Z",
        ghOwners: ["RuneLind"],
        runGh: async (slug, pr) => {
          asked.push(`${slug}#${pr}`);
          return { ok: true, out: merged("MERGED", `b${pr}`) };
        },
      },
      true,
    );
    expect(new Set(asked).size).toBe(asked.length);
    expect(report.heads).toEqual({ asked: 10, recorded: 10, deferred: 1 });
  });
});

describe("V8: a /code-review credit carries its placement", () => {
  const ledger = (events: (Partial<PipelineEvent> & { uuid: string; kind: PipelineEvent["kind"] })[]) => {
    const dir = scratch();
    try {
      const store = new SqliteStore(join(dir, "s.db"), { host: "mini" });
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
      pipe({ uuid: "m635", kind: "merge-cmd", toolUseId: "tm635", prNumber: 635, quote: "gh pr merge 635" });
      pipe({ uuid: "ok635", kind: "merge-ok", toolUseId: "tm635", prNumber: 635 });
      for (const e of events) pipe(e);
      const l = buildPipelineLedger(store.pipelineLedgerInput("2026-10-08T00:00:00.000Z", { repoUrls: REPO_URLS }));
      store.close();
      return l.merges;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const at = "2026-10-08T11:50:00.000Z";

  test("a typed /code-review with no PR argument: placed by the clock", () => {
    const [m] = ledger([{ uuid: "t1", kind: "review-typed", timestamp: at, repo: null }]);
    expect(m).toMatchObject({ reviewed: true, review: { typed: true, verdicts: 0 } });
    expect(m!.review.placedBy).toEqual({ clock: 1 });
  });

  test("a typed /code-review naming the PR: placed as url", () => {
    const [m] = ledger([{ uuid: "t1", kind: "review-typed", timestamp: at, prNumber: 635, repo: "=RuneLind/muninn" }]);
    expect(m).toMatchObject({ reviewed: true, review: { typed: true } });
    expect(m!.review.placedBy).toEqual({ url: 1 });
  });

  test("a model-run /code-review with no argument: placed by the clock", () => {
    const [m] = ledger([{ uuid: "k1", kind: "review-skill", toolUseId: "tu_k", timestamp: at, repo: null }]);
    expect(m).toMatchObject({ reviewed: true, review: { modelRun: true } });
    expect(m!.review.placedBy).toEqual({ clock: 1 });
  });

  test("a model-run /code-review naming the PR: placed as url", () => {
    const [m] = ledger([
      { uuid: "k1", kind: "review-skill", toolUseId: "tu_k", timestamp: at, repo: null },
      { uuid: "k1t", kind: "review-skill-target", toolUseId: "tu_k", timestamp: at, prNumber: 635, repo: "=RuneLind/muninn" },
    ]);
    expect(m).toMatchObject({ reviewed: true, review: { modelRun: true } });
    expect(m!.review.placedBy).toEqual({ url: 1 });
  });
});
