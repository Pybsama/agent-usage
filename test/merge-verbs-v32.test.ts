// Markers v32 (claude-usage #256 item 1): the seed's landed expectation is
// persisted on the `verb-flags` row.

import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeScanner } from "../src/scan";
import { buildPipelineLedger } from "../src/pipeline-ledger";
import { SqliteStore } from "../src/store";
import { newPipelineScanState, pipelineEventsFromEntry } from "../src/pipeline-markers";

const ctx = { sourceFile: "probe", isProjectRoot: (p: string) => p === "/src/mine", fallbackProject: "/src/mine", host: "h" };
const SID = "a1b2c3d4-0000-4000-8000-0000000f3202";
const T0 = Date.parse("2026-10-13T09:00:00.000Z");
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

/** One SQLite scan of `entries`, cut into increments at `cuts`: the view's merge states. */
const scanArm = (entries: unknown[], cuts: number[]) => {
  const lines = entries.map((e) => JSON.stringify(e));
  const dir = mkdtempSync(join(tmpdir(), "cu-v32-"));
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
    return store.db
      .query("SELECT tool_use_id AS id, merge_ok AS ok, merge_queued AS queued FROM pipeline_merge_event ORDER BY id")
      .all();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
};

const LONG = "x ".repeat(300);

describe("the seed reads the merge's own landed expectation off the verb-flags row (#256 item 1)", () => {
  // #256's repro: an apostrophe in the 600-byte lead makes the 512-byte window
  // open inside a quoted span, so a re-read of the quote loses `--subject`.
  const entries = [
    bash("tu_s", `echo "${LONG} don't" && gh pr merge 5 --squash --subject 'Ship it (#5)'; git log --oneline -1`, 1),
    result("tu_s", "GraphQL: Pull request is not mergeable\nabc1234 Ship it (#5)", 2),
  ];

  test("whole read: merge-ok", () => {
    expect(scanArm(entries, [])).toEqual([{ id: "tu_s", ok: 1, queued: 0 }]);
  });

  test("resumed read (cut at 1): merge-ok too", () => {
    expect(scanArm(entries, [1])).toEqual([{ id: "tu_s", ok: 1, queued: 0 }]);
  });

  test("the row carries the flags line and the landed line", () => {
    const evs = entries.flatMap((e) => pipelineEventsFromEntry(e, ctx, newPipelineScanState()));
    expect(evs.find((e) => e.kind === "verb-flags")!.quote).toBe(
      'plain\nlanded {"subject":"Ship it (#5)","logLast":true}',
    );
  });

  test("a v32 row never reads its quote; a v27-v31 row reads it for landed", () => {
    const q = "gh pr merge 5 --squash --subject 'From the quote (#5)'";
    const landed = (flags: string, markersVersion: number) =>
      newPipelineScanState([{ toolUseId: "tu_q", prNumber: 5, repo: "o/r", quote: q, flags, markersVersion }]).pendingMerges.get(
        "tu_q",
      )!.landed;
    expect(landed('plain\nlanded {"subject":"From the row (#5)","logLast":false}', 32)).toEqual({
      subject: "From the row (#5)",
      logLast: false,
    });
    expect(landed("plain\nlanded null", 32)).toBeNull();
    expect(landed("plain", 31)).toEqual({ subject: "From the quote (#5)", logLast: false });
  });

  test("a subject naming `enqueue` or `api` sets no flag", () => {
    const pending = newPipelineScanState([
      {
        toolUseId: "tu_e",
        prNumber: 5,
        repo: "o/r",
        quote: "",
        flags: 'plain\nlanded {"subject":"Fix the api enqueue path (#5)","logLast":false}',
        markersVersion: 32,
      },
    ]).pendingMerges.get("tu_e")!;
    expect([pending.enqueue, pending.api]).toEqual([false, false]);
  });
});

describe("node ids are read from the flags line, not the landed line (round-14 fix round 2, B2)", () => {
  test("a `--subject` naming a node id past the quote window resolves no PR", () => {
    const id = "PR_kwDOAAAAAAAAAA";
    const cmd = `gh pr merge --squash --body "${"x".repeat(700)}" --subject "Drop ${id} handling (#7)"`;
    const events = pipelineEventsFromEntry(bash("tu_n", cmd, 0), ctx, newPipelineScanState()).map((e) => ({
      ...e,
      sessionId: SID,
      host: "h",
      markersVersion: 32,
    }));
    const merge = events.find((e) => e.kind === "merge-cmd")!;
    const flags = events.find((e) => e.kind === "verb-flags")!;
    // The repro: the id is past the quote window and only on the landed line.
    expect([merge.prNumber, merge.quote.includes(id), flags.quote.split("\n")[0], flags.quote.includes(id)]).toEqual([
      null,
      false,
      "plain",
      true,
    ]);
    const dir = mkdtempSync(join(tmpdir(), "cu-v32-b2-"));
    const store = new SqliteStore(join(dir, "s.db"), { host: "h" });
    try {
      for (const e of events) store.upsertPipelineEvent(e);
      const l = buildPipelineLedger(
        store.pipelineLedgerInput("2026-10-13T00:00:00.000Z", { prNodeIds: [{ nodeId: id, repo: "o/other", prNumber: 99 }] }),
      );
      expect(l.merges.length).toBeGreaterThan(0);
      expect(l.merges.map((m) => m.prNumber)).not.toContain(99);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
