// Markers v27, fix round 2 (PR #255): the prefix walk restored, `--disable-auto`
// read off its output, the seed's flags row on every merge command, and the
// cross-session absorber preferring a landed merge.

import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeScanner } from "../src/scan";
import { SqliteStore } from "../src/store";
import { mergeVerbsOf, newPipelineScanState, pipelineEventsFromEntry, type PipelineEvent } from "../src/pipeline-markers";
import { buildPipelineLedger, type LedgerEvent, type LedgerInput } from "../src/pipeline-ledger";

const ctx = { sourceFile: "probe", isProjectRoot: (p: string) => p === "/src/mine", fallbackProject: "/src/mine", host: "h" };
const SID = "a1b2c3d4-0000-4000-8000-0000000f2x02";
const T0 = Date.parse("2026-10-06T15:00:00.000Z");
const at = (k: number) => new Date(T0 + k * 1000).toISOString();

const bash = (id: string, command: string, k: number) => ({
  type: "assistant",
  uuid: `a-${id}-${k}`,
  timestamp: at(k),
  sessionId: SID,
  cwd: "/src/mine",
  message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] },
});
const result = (id: string, content: string, k: number) => ({
  type: "user",
  uuid: `r-${id}-${k}`,
  timestamp: at(k),
  sessionId: SID,
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] },
});
const run = (entries: unknown[]): PipelineEvent[] => {
  const state = newPipelineScanState();
  return entries.flatMap((e) => pipelineEventsFromEntry(e, ctx, state));
};
const kinds = (evs: PipelineEvent[]) => evs.filter((e) => e.kind.startsWith("merge")).map((e) => `${e.kind}:${e.toolUseId}`);

/** One SQLite scan of `entries`, cut into increments at `cuts`: the view's states and every row. */
const scanArm = (entries: unknown[], cuts: number[]) => {
  const lines = entries.map((e) => JSON.stringify(e));
  const dir = mkdtempSync(join(tmpdir(), "cu-v27y-"));
  const store = new SqliteStore(join(dir, "s.db"), { host: "h" });
  try {
    const proj = join(dir, "tree", "-src-mine");
    mkdirSync(proj, { recursive: true });
    const file = join(proj, `${SID}.jsonl`);
    const scanner = makeScanner(store, (p) => p === "/src/mine");
    let from = 0;
    let bump = 0;
    for (const cut of [...cuts, lines.length]) {
      const chunk = lines.slice(from, cut).map((l) => l + "\n").join("");
      if (from === 0) writeFileSync(file, chunk);
      else appendFileSync(file, chunk);
      const t = new Date(Date.now() + ++bump * 5_000);
      utimesSync(file, t, t);
      scanner.scan([{ dir: join(dir, "tree"), host: "h" }]);
      from = cut;
    }
    return {
      states: store.db
        .query("SELECT tool_use_id AS id, merge_ok AS ok, merge_queued AS queued FROM pipeline_merge_event ORDER BY id")
        .all(),
      rows: store.db.query("SELECT uuid, kind, tool_use_id AS id, seq FROM pipeline_event ORDER BY uuid, kind, id, seq").all(),
    };
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
};
const expectCutsAgree = (entries: unknown[]) => {
  const whole = scanArm(entries, []);
  for (let k = 1; k < entries.length; k++) expect({ cut: k, ...scanArm(entries, [k]) }).toEqual({ cut: k, ...whole });
  return whole;
};

const LONG = "x ".repeat(300);

describe("A: the prefix walk is linear again", () => {
  test("8000 `env -i{ ` words read in under a second", () => {
    const t = performance.now();
    mergeVerbsOf("env -i{ ".repeat(8000));
    expect(performance.now() - t).toBeLessThan(1000);
  });
});

describe("B: `--disable-auto` is a merge verb, and its output lands nothing", () => {
  test("gh's `Auto-merge disabled` line mints no merge-ok", () => {
    const evs = run([
      bash("tu_d", "gh pr merge 5 -R o/r --disable-auto", 1),
      result("tu_d", "✓ Auto-merge disabled for pull request o/r#5", 2),
    ]);
    expect(kinds(evs)).toEqual(["merge-cmd:tu_d"]);
  });
});

describe("C: a v27 seed takes its flags from the row, never from a body text's verb", () => {
  test("a plain merge whose --body names `gh pr merge 6 --auto`, at every cut", () => {
    const whole = expectCutsAgree([
      bash("tu_c", `echo "${LONG} don't" && gh pr merge 5 --squash --body "x; gh pr merge 6 --auto; y"`, 1),
      result("tu_c", "", 2),
    ]);
    expect(whole.states).toEqual([{ id: "tu_c", ok: 1, queued: 0 }]);
  });

  test("a plain merge whose --body names a REST merge, `\"merged\": false` output, at every cut", () => {
    const whole = expectCutsAgree([
      bash("tu_r", `echo "${LONG} don't" && gh pr merge 5 --squash --body "x; gh api -X PUT repos/o/r/pulls/6/merge; y"`, 1),
      result("tu_r", '{"merged": false, "message": "x"}', 2),
    ]);
    expect(whole.states).toEqual([{ id: "tu_r", ok: 1, queued: 0 }]);
  });

  test("a body text's `--subject` never becomes the landed commit a v27 seed expects, at every cut", () => {
    const whole = expectCutsAgree([
      bash("tu_l", `echo "${LONG} don't" && gh pr merge 5 --squash --body "x; gh pr merge 6 --subject 'Ship it (#6)'; y"`, 1),
      result("tu_l", "GraphQL: Pull request is not mergeable\nabc1234 Ship it (#6)", 2),
    ]);
    expect(whole.states).toEqual([{ id: "tu_l", ok: 0, queued: 0 }]);
  });

  test("only a pre-v27 row without a flags row takes the quote re-read", () => {
    // A 512-byte window that starts inside the echo's quote, as the extractor stores it.
    const q = `x x don't" && gh pr merge 5 --squash --body "x; gh pr merge 6 --auto; y ${"z".repeat(500)}`;
    const seed = (flags: string | null, markersVersion: number) =>
      newPipelineScanState([{ toolUseId: "tu_v", prNumber: 5, repo: "o/r", quote: q, flags, markersVersion }]).pendingMerges.get("tu_v")!
        .enqueue;
    expect(seed(null, 26)).toBe(true); // legacy: the re-read finds the body's `--auto`
    expect(seed("plain", 26)).toBe(false);
    expect(seed(null, 27)).toBe(false);
    // The landed commit too: only the legacy re-read takes the body's `--subject`.
    const q2 = q.replace("--auto", "--subject 'Ship it (#6)'");
    const landed = (flags: string | null) =>
      newPipelineScanState([{ toolUseId: "tu_w", prNumber: 5, repo: "o/r", quote: q2, flags, markersVersion: 26 }]).pendingMerges.get("tu_w")!
        .landed;
    expect(landed(null)?.subject).toBe("Ship it (#6)");
    expect(landed("plain")).toBeNull();
  });

  test("the seed reads `api` off the flags row, not off the quote", () => {
    const seed = (flags: string) =>
      newPipelineScanState([{ toolUseId: "tu_s", prNumber: 5, repo: "o/r", quote: "gh pr merge 5", flags, markersVersion: 27 }]);
    const out = (flags: string) => kinds(pipelineEventsFromEntry(result("tu_s", '{"merged": false}', 2), ctx, seed(flags)));
    expect(out("api")).toEqual([]);
    expect(out("plain")).toEqual(["merge-ok:tu_s"]);
  });
});

/* ---------------------------------------------------------------- ledger -- */

const LT0 = Date.parse("2026-08-06T12:00:00.000Z");
const lat = (sec: number) => new Date(LT0 + sec * 1000).toISOString();
let lseq = 0;
const ev = (kind: string, sec: number, over: Partial<LedgerEvent> = {}): LedgerEvent => {
  lseq++;
  return {
    host: "mini",
    sessionId: "s1",
    uuid: `u${lseq}`,
    toolUseId: kind === "merge-cmd" ? `tu${lseq}` : "",
    seq: 0,
    timestamp: lat(sec),
    project: "/repo",
    kind,
    prNumber: null,
    repo: "/repo",
    quote: `${kind} quote ${lseq}`,
    ...over,
  };
};
const ledger = (over: Partial<LedgerInput> = {}) =>
  buildPipelineLedger({ merges: [], gates: [], reviewTyped: [], reviews: [], confirms: [], campaignSessions: new Set(), ...over });

describe("D: a landed merge absorbs a composition before an earlier queued attempt", () => {
  test("session A enqueued #6 (ejected), session B merged it 3 days later, session C composed it", () => {
    const day = 86_400;
    const where = { prNumber: 6, repo: "/acme/x", project: "/acme/x" };
    const l = ledger({
      merges: [
        ev("merge-cmd", 0, { ...where, sessionId: "A", toolUseId: "tu-a", mergeQueued: 1, quote: 'gh pr merge 6 --auto --squash --subject "Ship it (#6)"' }),
        ev("merge-cmd", 3 * day, { ...where, sessionId: "B", toolUseId: "tu-b", mergeOk: 1, quote: 'gh pr merge 6 --squash --subject "Ship it (#6)"' }),
        ev("squash-composed", 3 * day + 60, { ...where, sessionId: "C", toolUseId: "tu-c", quote: "Ship it (#6)" }),
      ],
      gates: [ev("gate-review-floor", 3 * day + 60, { sessionId: "C", toolUseId: "tu-c", quote: "# gate: Review floor: code-reviewer" })],
    });
    const by = (s: string) => l.merges.find((m) => m.sessionId === s)!;
    expect(l.merges.map((m) => m.sessionId).sort()).toEqual(["A", "B"]);
    expect(by("B").gates["gate-review-floor"]).toBeDefined();
    expect(by("A").gates["gate-review-floor"]).toBeUndefined();
  });
});

describe("F (M15): /api/merges holds a queued row to the enqueue time", () => {
  test("a confirmation stamped before the enqueue confirms nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "cu-v27q-"));
    const store = new SqliteStore(join(dir, "s.db"), { host: "h" });
    try {
      const put = (e: Partial<PipelineEvent> & { kind: PipelineEvent["kind"]; uuid: string }) =>
        store.upsertPipelineEvent({
          host: "h",
          sessionId: "s_q",
          timestamp: lat(100),
          project: "/u",
          seq: 0,
          toolUseId: "tu1",
          prNumber: 9,
          repo: "/u/aksje",
          quote: "",
          markersVersion: 27,
          ...e,
        } as PipelineEvent);
      put({ kind: "merge-cmd", uuid: "m1", quote: 'gh pr merge 9 --squash --subject "Ship the thing (#9)"' });
      put({ kind: "merge-queued", uuid: "q1", timestamp: lat(101) });
      store.upsertMergeConfirm({ project: "/u/aksje", prNumber: 9, sha: "c0ffee", subject: "Ship the thing (#9)", confirmedAt: lat(0) });
      expect(buildPipelineLedger(store.ledgerInputForSessions(["s_q"])).merges[0]!.state).toBe("queued");
      expect(store.mergesForSessions(["s_q"])[0]).toMatchObject({ queued: true, subject: null });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
