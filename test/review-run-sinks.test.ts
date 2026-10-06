/**
 * THE REVIEW-RUN ROW, END TO END (markers v16, fix round 1): the three sinks
 * that write `review_run` — the scanner's in-memory Map, the scanner's SQLite
 * upsert and the backfill's per-file pass — must land the same row for one
 * reviewer transcript. Two rules are decided here and nowhere upstream:
 *
 * - the handback row survives the "Report delivered" closer that follows it
 *   (`reviewRunSupersedes`, which the Map sink calls and the SQLite upsert
 *   spells in SQL), and
 * - `empirical` is read from what the reviewer DID — a Bash call that executes
 *   code, anywhere in its transcript — which each sink has to be handed.
 */
import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageScanner, makeScanner } from "../src/scan";
import { SqliteStore } from "../src/store";
import { reviewRunSupersedes, type ReviewRun } from "../src/pipeline-markers";
import { markersFromFile } from "../scripts/backfill-pipeline";

const AGENT = "a0f1e2d3c4b5a6978";
const SESSION = "5e551011-0000-4000-8000-000000000001";

let dir: string;
let root: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-review-sinks-"));
  root = join(dir, "projects");
  const sub = join(root, "-repo", SESSION, "subagents");
  mkdirSync(sub, { recursive: true });
  file = join(sub, `agent-${AGENT}.jsonl`);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const line = (o: unknown) => JSON.stringify(o) + "\n";
const assistant = (uuid: string, timestamp: string, content: unknown[]) =>
  line({
    type: "assistant",
    uuid,
    sessionId: SESSION,
    isSidechain: true,
    agentId: AGENT,
    attributionAgent: "opus-finder",
    cwd: "/repo",
    timestamp,
    message: { role: "assistant", content },
  });
const PROMPT = line({
  type: "user",
  uuid: "u0",
  sessionId: SESSION,
  isSidechain: true,
  agentId: AGENT,
  cwd: "/repo",
  timestamp: "2026-09-26T13:00:00.000Z",
  message: { role: "user", content: "Code review, ONE angle: correctness. PR https://github.com/o/r/pull/1" },
});
const bash = (command: string) =>
  assistant("u1", "2026-09-26T13:01:00.000Z", [{ type: "tool_use", id: "tu_b", name: "Bash", input: { command } }]);
const HANDBACK = assistant("u2", "2026-09-26T13:10:00.000Z", [
  {
    type: "tool_use",
    id: "tu_hb",
    name: "SubagentHandback",
    input: { message: "**Verdict: 11 findings, 7 of them production defects.**\n\n1. a\n2. b" },
  },
]);
const CLOSER = assistant("u3", "2026-09-26T13:11:00.000Z", [
  { type: "text", text: "Report delivered to the orchestrator: 11 findings, 7 production defects." },
]);

type Row = Pick<ReviewRun, "agentId" | "findingsCount" | "empirical" | "verdictQuote" | "source">;
const pick = (r: ReviewRun | Record<string, unknown>): Row => ({
  agentId: String(r.agentId),
  findingsCount: r.findingsCount as number | null,
  empirical: !!r.empirical,
  verdictQuote: String(r.verdictQuote),
  source: r.source as ReviewRun["source"],
});

/** The row each of the three sinks lands for the transcript as it is on disk. */
function scanAll(): { map: Row; sqlite: Row; backfill: Row } {
  const mem = new UsageScanner({ isProjectRoot: () => false });
  mem.scan([{ dir: root, host: "h" }]);
  const store = new SqliteStore(join(dir, "u.db"), { host: "h" });
  makeScanner(store, () => false).scan([{ dir: root, host: "h" }]);
  const sq = store.db
    .query(
      `SELECT agent_id AS agentId, findings_count AS findingsCount, empirical,
              verdict_quote AS verdictQuote, source FROM review_run`,
    )
    .all() as Record<string, unknown>[];
  store.close();
  // The backfill writes through the SQLite upsert; its own pass decides which
  // of a file's runs it offers, so fold them the way the table would.
  let bf: ReviewRun | undefined;
  for (const r of markersFromFile({ file, mtimeMs: statSync(file).mtimeMs, host: "h", isProjectRoot: () => false, root }).runs) {
    if (!bf || reviewRunSupersedes(bf, r)) bf = r;
  }
  expect(mem.reviewRuns.size).toBe(1);
  expect(sq).toHaveLength(1);
  return { map: pick([...mem.reviewRuns.values()][0]!), sqlite: pick(sq[0]!), backfill: pick(bf!) };
}

describe("v16: the three review_run sinks agree", () => {
  test("the handback row survives the closer on the Map sink AND the SQLite sink", () => {
    writeFileSync(file, PROMPT + bash("cd /repo && bun test") + HANDBACK + CLOSER);
    const { map, sqlite, backfill } = scanAll();
    const want: Row = {
      agentId: AGENT,
      findingsCount: 11,
      empirical: true,
      verdictQuote: "**Verdict: 11 findings, 7 of them production defects.**",
      source: "handback",
    };
    expect(map).toEqual(want);
    expect(sqlite).toEqual(want);
    expect(backfill).toEqual(want);
  });

  test("...and when the closer arrives in a LATER scan than the handback", () => {
    writeFileSync(file, PROMPT + bash("cd /repo && bun test") + HANDBACK);
    const mem = new UsageScanner({ isProjectRoot: () => false });
    mem.scan([{ dir: root, host: "h" }]);
    const store = new SqliteStore(join(dir, "u.db"), { host: "h" });
    const sqScanner = makeScanner(store, () => false);
    sqScanner.scan([{ dir: root, host: "h" }]);
    appendFileSync(file, CLOSER);
    mem.scan([{ dir: root, host: "h" }]);
    sqScanner.scan([{ dir: root, host: "h" }]);
    const sq = store.db.query("SELECT source, findings_count AS n FROM review_run").get() as { source: string; n: number };
    store.close();
    expect([...mem.reviewRuns.values()].map((r) => r.source)).toEqual(["handback"]);
    expect(sq).toEqual({ source: "handback", n: 11 });
  });

  test("empirical is what the transcript RAN, on all three sinks", () => {
    // A reviewer that read the diff and wrote the word — not empirical.
    writeFileSync(
      file,
      PROMPT +
        bash("git diff origin/main...HEAD -- src/a.ts") +
        assistant("u2", "2026-09-26T13:10:00.000Z", [
          { type: "text", text: "Verdict: 2 findings. Empirical pass: not my angle." },
        ]),
    );
    const read = scanAll();
    expect([read.map.empirical, read.sqlite.empirical, read.backfill.empirical]).toEqual([false, false, false]);
  });

  test("...read over the WHOLE file when the verdict arrives in an appended tail", () => {
    // The Bash call is in the part an incremental scan has already consumed.
    writeFileSync(file, PROMPT + bash("timeout 60 npx tsc -b"));
    const mem = new UsageScanner({ isProjectRoot: () => false });
    mem.scan([{ dir: root, host: "h" }]);
    appendFileSync(file, assistant("u2", "2026-09-26T13:10:00.000Z", [{ type: "text", text: "Verdict: 2 findings." }]));
    mem.scan([{ dir: root, host: "h" }]);
    expect([...mem.reviewRuns.values()].map((r) => r.empirical)).toEqual([true]);
  });
});

describe("fix round 2: a fork whose meta file arrives after its transcript", () => {
  // Three real fork metas were born 192.3–568 s after their transcripts, each
  // while the transcript was still being written.
  test("is stored as unknown, then filled as a fork on the next read, on every sink", () => {
    writeFileSync(file, PROMPT + HANDBACK);
    const mem = new UsageScanner({ isProjectRoot: () => false });
    mem.scan([{ dir: root, host: "h" }]);
    const store = new SqliteStore(join(dir, "u.db"), { host: "h" });
    const sqScanner = makeScanner(store, () => false);
    sqScanner.scan([{ dir: root, host: "h" }]);
    const fork = () => store.db.query("SELECT is_fork AS f, parent_agent_id AS p FROM review_run").all();
    const backfill = () =>
      markersFromFile({ file, mtimeMs: statSync(file).mtimeMs, host: "h", isProjectRoot: () => false, root }).runs.map(
        (r) => r.isFork ?? null,
      );
    expect(fork()).toEqual([{ f: null, p: null }]);
    expect([...mem.reviewRuns.values()].map((r) => r.isFork ?? null)).toEqual([null]);
    expect(backfill()).toEqual([null]);

    writeFileSync(
      file.replace(/\.jsonl$/, ".meta.json"),
      JSON.stringify({ agentType: "fork", isFork: true, parentAgentId: "a265ae7e8de8ecab9" }),
    );
    appendFileSync(file, CLOSER);
    mem.scan([{ dir: root, host: "h" }]);
    sqScanner.scan([{ dir: root, host: "h" }]);
    expect(fork()).toEqual([{ f: 1, p: "a265ae7e8de8ecab9" }]);
    expect([...mem.reviewRuns.values()].map((r) => r.isFork)).toEqual([true]);
    expect(backfill()).toEqual([true, true]);
    store.close();
  });
});
