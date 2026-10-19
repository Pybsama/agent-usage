/**
 * MARKERS v33, fix round 1 batch 1 (PR #279): the re-check read across the
 * window's edge, the statement position the guards ask about, and one row per
 * statement on a line.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPipelineLedger, parseRecheckStatement } from "../src/pipeline-ledger";
import { newPipelineScanState, pipelineEventsFromEntry } from "../src/pipeline-markers";
import { SqliteStore } from "../src/store";

let n = 0;
/** The rows the extractor mints for one assistant text block. */
const mint = (text: string, timestamp = "2026-10-20T00:00:00.000Z", sessionId = "probe") =>
  pipelineEventsFromEntry(
    {
      type: "assistant",
      uuid: `u${++n}`,
      timestamp,
      sessionId,
      message: { role: "assistant", content: [{ type: "text", text }] },
    },
    { sourceFile: "probe", isProjectRoot: () => false, fallbackProject: "p", host: "macpro" },
    newPipelineScanState(),
  );
const rechecks = (text: string) => mint(text).filter((e) => e.kind === "fix-recheck");

const B2 = "re-check (P3 fix round 1 batch 2): 3 remaining, 2 still apply, 1 dropped, 1 rewritten";
const B3 = "re-check (P3 fix round 1 batch 3): 2 remaining, 2 still apply, 0 dropped, 0 rewritten";

describe("(1) a re-check stated before the window's start answers a verify line inside it", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "recheck-fix1-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const SINCE = "2026-10-20T10:00:00.000Z";
  const at = (min: number) => new Date(Date.parse(SINCE) + min * 60_000).toISOString();
  const VERIFY = "verify pass (P3 fix round 1 batch 2, 2 items): 1 findings, 0 defects (0 injected) — red→green 1/1";

  const ledger = (seed: [string, string][]) => {
    const store = new SqliteStore(join(dir, `s${++n}.db`), { host: "macpro" });
    try {
      for (const [ts, text] of seed)
        for (const e of mint(text, ts, "s1")) store.upsertPipelineEvent({ ...e, markersVersion: 33 });
      return buildPipelineLedger(store.pipelineLedgerInput(SINCE)).compliance;
    } finally {
      store.close();
    }
  };

  test("re-check at since−2 min, batch-2 verify at since+2 min: no flag, and the re-check is not counted", () => {
    const c = ledger([
      [at(-2), B2],
      [at(2), VERIFY],
    ]);
    expect([c.recheckUnstated, c.rechecks, c.recheckStatements]).toEqual([0, 0, 0]);
    // An in-window re-check is counted; an unanswered later batch still flags.
    const d = ledger([
      [at(-2), B3],
      [at(1), B2],
      [at(2), VERIFY],
      [at(3), "verify pass (P3 fix round 1 batch 4, 1 items): 0 findings, 0 defects (0 injected)"],
    ]);
    expect([d.recheckUnstated, d.rechecks, d.recheckStatements]).toEqual([1, 1, 1]);
  });

  test("...and a re-check an hour before the window, in the same session, still answers it", () => {
    const c = ledger([
      [at(-60), B2],
      [at(2), VERIFY],
    ]);
    expect([c.recheckUnstated, c.rechecks, c.recheckStatements]).toEqual([0, 0, 0]);
  });
});

describe("(2) the code, quote and opener checks apply where the statement is, not at the door word", () => {
  test("pasted, quoted, negated, conditional and example statements mint nothing; real shapes mint one", () => {
    const lines: [string, number][] = [
      [`Recheck the template: \`${B2}\``, 0],
      [`Re-check the rule, it reads "${B2}"`, 0],
      [`Re-check the rule, it reads “${B2}”`, 0],
      [`Re-check later; the rule says ${B2}`, 0],
      [`No ${B2}`, 0],
      [`Never ${B2}`, 0],
      [`If ${B2} were stated, it would count`, 0],
      ["Shape, e.g. re-check (P3 fix round 2 batch 2): 4 remaining, 3 still apply, 1 dropped, 0 rewritten", 0],
      // A sentence break inside an open quote or code span is still pasted.
      [`The rule says "Batch done. ${B2}"`, 0],
      [`The rule says \`Batch done. ${B2}\``, 0],
      [B2, 1],
      [`- ${B2}`, 1],
      [`**${B2}**`, 1],
      [`### ${B2}`, 1],
      [`Batch 1 is done. ${B2}`, 1],
      [`Re-check done; ${B2}`, 1],
    ];
    expect(lines.map(([l]) => [l, rechecks(l).length])).toEqual(lines);
  });
});

describe("(3) every valid statement on a line mints its own row", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "recheck-fix1-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const batches = (text: string) => rechecks(text).map((e) => parseRecheckStatement(e.quote)?.batch ?? null);

  test("two statements on one line mint batch 2 and batch 3", () => {
    expect(batches(`${B2}. ${B3}`)).toEqual([2, 3]);
  });

  test("a first statement with bad arithmetic does not kill a valid second one", () => {
    const bad = "re-check (P3 fix round 1 batch 2): 3 remaining, 2 still apply, 2 dropped, 0 rewritten";
    expect(batches(`${bad}. ${B3}`)).toEqual([3]);
  });

  test("a statement starting past the 512-byte quote window after an early door word mints, quoting itself", () => {
    const filler = "the earlier batch moved the parser and the store read. ".repeat(12);
    expect(filler.length).toBeGreaterThan(512);
    const rows = rechecks(`Re-check done; ${filler}${B3}`);
    expect(rows.map((e) => parseRecheckStatement(e.quote)?.batch ?? null)).toEqual([3]);
  });

  test("both rows of one line persist in the store", () => {
    const store = new SqliteStore(join(dir, "s.db"), { host: "macpro" });
    try {
      for (const e of mint(`${B2}. ${B3}`, "2026-10-20T10:01:00.000Z", "s1"))
        store.upsertPipelineEvent({ ...e, markersVersion: 33 });
      const c = buildPipelineLedger(store.pipelineLedgerInput("2026-10-20T10:00:00.000Z")).compliance;
      expect([c.rechecks, c.recheckStatements]).toEqual([2, 2]);
    } finally {
      store.close();
    }
  });
});
