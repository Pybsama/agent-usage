/**
 * PR #259 fix round 1: a reviewer's `review_run` row is a function of its
 * WHOLE transcript (`reviewRunFromTranscript`), on every sink and after every
 * scanner increment.
 *
 * - V1: an increment that shows an earlier "report" was interim prose removes
 *   or rewrites the row, so the scanner holds what a backfill of the same
 *   bytes holds.
 * - V2: across an agent's reports, one with a closing `Verdict:` line beats
 *   one without, and the latest such wins (ruling E3).
 * - V5: a forked `/code-review`'s own finders and verifiers write no row.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageScanner, makeScanner, type RootConfig } from "../src/scan";
import { SqliteStore } from "../src/store";
import { reviewRunSupersedes, type ReviewRun } from "../src/pipeline-markers";
import { backfill } from "../scripts/backfill-pipeline";

const SESSION = "5e551011-0000-4000-8000-0000000000aa";

let dir: string;
let sub: string;
let roots: RootConfig[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-review-lifecycle-"));
  const root = join(dir, "projects");
  sub = join(root, "-repo", SESSION, "subagents");
  mkdirSync(sub, { recursive: true });
  roots = [{ dir: root, host: "h" }];
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const line = (o: unknown) => JSON.stringify(o) + "\n";
let clock = 0;
const ts = () => new Date(Date.UTC(2026, 9, 10, 12, 0, clock++)).toISOString();
const entry = (agent: string, type: string, content: unknown[], extra: object = {}) =>
  line({
    type: "assistant",
    uuid: `u-${agent}-${clock}`,
    sessionId: SESSION,
    isSidechain: true,
    agentId: agent,
    attributionAgent: type,
    cwd: "/repo",
    timestamp: ts(),
    message: { role: "assistant", content },
    ...extra,
  });
const prompt = (agent: string, text: string) =>
  line({
    type: "user",
    uuid: `p-${agent}`,
    sessionId: SESSION,
    isSidechain: true,
    agentId: agent,
    cwd: "/repo",
    timestamp: ts(),
    message: { role: "user", content: text },
  });
const say = (agent: string, type: string, text: string) => entry(agent, type, [{ type: "text", text }]);
const handback = (agent: string, type: string, message: string) =>
  entry(agent, type, [{ type: "tool_use", id: `hb-${clock}`, name: "SubagentHandback", input: { message } }]);
const bash = (agent: string, type: string, command: string) =>
  entry(agent, type, [{ type: "tool_use", id: `b-${clock}`, name: "Bash", input: { command } }]);
const transcript = (agent: string) => join(sub, `agent-${agent}.jsonl`);

/** The rows a store holds, in a stable order, without the bookkeeping columns. */
const rowsOf = (store: SqliteStore) =>
  store.db
    .query(
      `SELECT agent_id AS agentId, findings_count AS n, source, verdict_quote AS q, timestamp
         FROM review_run ORDER BY agent_id`,
    )
    .all() as { agentId: string; n: number | null; source: string; q: string; timestamp: string }[];
const mapRows = (mem: UsageScanner) =>
  [...mem.reviewRuns.values()]
    .map((r) => ({ agentId: r.agentId, n: r.findingsCount, source: r.source, q: r.verdictQuote, timestamp: r.timestamp }))
    .sort((a, b) => a.agentId.localeCompare(b.agentId));
/** A backfill of the bytes on disk NOW, into a fresh store. */
let backfills = 0;
const wholeFile = () => {
  const store = new SqliteStore(join(dir, `back-${backfills++}.db`), { host: "h" });
  backfill(store, roots);
  const rows = rowsOf(store);
  store.close();
  return rows;
};

/** A live scanner (SQLite and in-memory) fed tick by tick. */
function live() {
  const store = new SqliteStore(join(dir, "live.db"), { host: "h" });
  const sq = makeScanner(store, () => false);
  const mem = new UsageScanner({ isProjectRoot: () => false });
  return {
    tick() {
      sq.scan(roots);
      mem.scan(roots);
      return { sqlite: rowsOf(store), map: mapRows(mem), whole: wholeFile() };
    },
    close: () => store.close(),
  };
}

const BRIEF = "Code review, ONE angle: correctness. Review target: https://github.com/o/r/pull/1";

describe("V1: the scanner's row is the whole file's after every increment", () => {
  test("interim prose, then a crash: the row goes away on every sink", () => {
    const A = "a1000000000000001";
    writeFileSync(transcript(A), prompt(A, BRIEF) + say(A, "code-reviewer", "Let me read the diff first."));
    const s = live();
    // In flight: the interim prose is the last assistant entry, on every sink.
    const t1 = s.tick();
    expect(t1.whole.length).toBe(1);
    expect(t1.sqlite).toEqual(t1.whole);
    // The next increment: a tool call and a 529. No report anywhere.
    appendFileSync(
      transcript(A),
      bash(A, "code-reviewer", "git diff main") +
        entry(A, "code-reviewer", [{ type: "text", text: "API Error: 529 Overloaded" }], { isApiErrorMessage: true }),
    );
    const t2 = s.tick();
    expect(t2.whole).toEqual([]);
    expect(t2.sqlite).toEqual([]);
    expect(t2.map).toEqual([]);
    s.close();
  });
});

describe("V2: a report with a closing Verdict line beats one without", () => {
  test("a handback, then a final text entry with the line: the line's count", () => {
    // muninn agent-ac5d82238ace8a4b2's shape.
    const A = "a2000000000000002";
    writeFileSync(
      transcript(A),
      prompt(A, BRIEF) +
        bash(A, "code-reviewer", "bun test") +
        handback(A, "code-reviewer", "## Findings\n1. a\n2. b") +
        say(A, "code-reviewer", "Delivered.\n\nVerdict: 6 findings, 2 production defects."),
    );
    const s = live();
    const t = s.tick();
    for (const rows of [t.whole, t.sqlite, t.map]) {
      expect(rows.map((r) => [r.n, r.source])).toEqual([[6, "text"]]);
    }
    s.close();
  });

  test("a resumed agent: handback 1 with the line, handback 2 without, across two increments", () => {
    const A = "a3000000000000003";
    writeFileSync(
      transcript(A),
      prompt(A, BRIEF) + bash(A, "code-reviewer", "bun test") +
        handback(A, "code-reviewer", "1. F1\n2. F2\n\nVerdict: 2 findings — ran tests"),
    );
    const s = live();
    s.tick();
    appendFileSync(
      transcript(A),
      prompt(A, "Is F2 reachable?") + handback(A, "code-reviewer", "Yes, F2 is reachable from the public route."),
    );
    const t = s.tick();
    for (const rows of [t.whole, t.sqlite, t.map]) expect(rows.map((r) => r.n)).toEqual([2]);
    expect(t.sqlite).toEqual(t.whole);
    // ...and resumed once more with a new closing line: the LAST line wins.
    appendFileSync(
      transcript(A),
      prompt(A, "Re-check after the fix.") + handback(A, "code-reviewer", "Verdict: 3 findings — one new."),
    );
    const t3 = s.tick();
    for (const rows of [t3.whole, t3.sqlite, t3.map]) expect(rows.map((r) => r.n)).toEqual([3]);
    s.close();
  });

  test("the store's own upsert ranks the line above the source (opencode's write)", () => {
    const base: ReviewRun = {
      agentId: "a4000000000000004",
      sessionId: SESSION,
      timestamp: "2026-10-10T12:00:00.000Z",
      findingsCount: 2,
      empirical: true,
      verdictQuote: "Verdict: 2 findings",
      source: "handback",
      markersVersion: 29,
    };
    const later: ReviewRun = { ...base, timestamp: "2026-10-10T12:05:00.000Z", findingsCount: null, verdictQuote: "Yes." };
    expect(reviewRunSupersedes(base, later)).toBe(false);
    const store = new SqliteStore(join(dir, "u.db"), { host: "h" });
    store.upsertReviewRun(base);
    store.upsertReviewRun(later);
    expect(rowsOf(store).map((r) => r.n)).toEqual([2]);
    store.close();
  });
});

describe("V5: a forked /code-review's own subagents write no row", () => {
  test("its finder's JSON handback is no review; a plain reviewer's child still is", () => {
    const FORK = "a5000000000000005";
    const FINDER = "a6000000000000006";
    const PLAIN_PARENT = "a7000000000000007";
    const CHILD = "a8000000000000008";
    // The fork's sidecar, written at its start (session 36b436da's shape).
    writeFileSync(join(sub, `agent-${FORK}.forked-skill.json`), JSON.stringify({ skillName: "code-review", effort: "max" }));
    writeFileSync(join(sub, `agent-${FINDER}.meta.json`), JSON.stringify({ agentType: "opus-finder", parentAgentId: FORK }));
    writeFileSync(
      transcript(FINDER),
      prompt(FINDER, "Finder E: wrapper/proxy correctness.") +
        handback(FINDER, "opus-finder", '[{"file":"src/video/media.ts","line":500,"summary":"x"}]'),
    );
    writeFileSync(join(sub, `agent-${CHILD}.meta.json`), JSON.stringify({ agentType: "opus-finder", parentAgentId: PLAIN_PARENT }));
    writeFileSync(
      transcript(CHILD),
      prompt(CHILD, BRIEF) + handback(CHILD, "opus-finder", "Verdict: 1 finding"),
    );
    const s = live();
    const t = s.tick();
    for (const rows of [t.whole, t.sqlite, t.map]) expect(rows.map((r) => r.agentId)).toEqual([CHILD]);
    s.close();
  });
});

/**
 * PR #259 fix round 2. A real API-error entry, as the CLI writes it into a
 * subagent transcript: model `<synthetic>`, `isApiErrorMessage`, and NO
 * `attributionAgent` (all 89 on the laptop lack it). Shape copied from huginn
 * agent-acebf494501974d9f.
 */
const synthetic = (agent: string, text: string, error = "server_error") =>
  line({
    parentUuid: `u-${agent}-${clock - 1}`,
    isSidechain: true,
    agentId: agent,
    type: "assistant",
    uuid: `s-${agent}-${clock}`,
    timestamp: ts(),
    message: {
      diagnostics: null,
      id: `syn-${agent}-${clock}`,
      container: null,
      model: "<synthetic>",
      role: "assistant",
      stop_details: null,
      stop_reason: "stop_sequence",
      stop_sequence: "",
      type: "message",
      usage: {
        output_tokens_details: null,
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
        service_tier: null,
        cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
        inference_geo: null,
        iterations: null,
        speed: null,
      },
      content: [{ type: "text", text }],
      context_management: null,
    },
    error,
    isApiErrorMessage: true,
    userType: "external",
    entrypoint: "cli",
    cwd: "/repo",
    sessionId: SESSION,
    version: "2.1.235",
    gitBranch: "main",
  });
const toolResult = (agent: string) =>
  line({
    type: "user",
    uuid: `r-${agent}-${clock}`,
    sessionId: SESSION,
    isSidechain: true,
    agentId: agent,
    cwd: "/repo",
    timestamp: ts(),
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: `b-${clock}`, content: "ok" }] },
  });

describe("L1: an unattributed API-error entry re-reads the file", () => {
  test("interim prose, then a real-shape 529: the row goes away on every sink", () => {
    const A = "a9000000000000009";
    writeFileSync(transcript(A), prompt(A, BRIEF) + say(A, "code-reviewer", "Let me read the diff first."));
    const s = live();
    const t1 = s.tick();
    expect(t1.sqlite.length).toBe(1);
    appendFileSync(transcript(A), synthetic(A, "API Error: 529 Overloaded"));
    const t2 = s.tick();
    expect(t2.whole).toEqual([]);
    expect(t2.sqlite).toEqual([]);
    expect(t2.map).toEqual([]);
    s.close();
  });

  test("a closing line, then a resume that dies on 'Prompt is too long': the line's count everywhere", () => {
    const A = "a9100000000000091";
    writeFileSync(
      transcript(A),
      prompt(A, BRIEF) + bash(A, "code-reviewer", "bun test") + toolResult(A) +
        say(A, "code-reviewer", "1. a\n2. b\n3. c\n\nVerdict: 3 findings"),
    );
    const s = live();
    s.tick();
    appendFileSync(transcript(A), prompt(A, "Re-check F2.") + synthetic(A, "Prompt is too long", "invalid_request"));
    const t = s.tick();
    for (const rows of [t.whole, t.sqlite, t.map]) expect(rows.map((r) => r.n)).toEqual([3]);
    expect(t.sqlite).toEqual(t.whole);
    s.close();
  });
});

describe("L2: every turn-ending text is a report candidate", () => {
  test("a lined report, a notification, then line-less text: the lined count (muninn a54983a060ebaaa17's shape)", () => {
    const A = "a9200000000000092";
    writeFileSync(
      transcript(A),
      prompt(A, BRIEF) + bash(A, "opus-finder", "bun test") + toolResult(A) +
        say(A, "opus-finder", "Shared tree untouched.\n\n**Verdict: 6 findings, 2 production defects.**"),
    );
    const s = live();
    const t1 = s.tick();
    for (const rows of [t1.whole, t1.sqlite, t1.map]) expect(rows.map((r) => r.n)).toEqual([6]);
    appendFileSync(
      transcript(A),
      prompt(A, "[SYSTEM NOTIFICATION - NOT USER INPUT] Background task bc2w5ixfe was killed.") +
        say(A, "opus-finder", "Background job `bc2w5ixfe` was killed; it does not change the findings."),
    );
    const t2 = s.tick();
    for (const rows of [t2.whole, t2.sqlite, t2.map]) expect(rows.map((r) => r.n)).toEqual([6]);
    expect(t2.sqlite).toEqual(t2.whole);
    s.close();
  });

  test("a lined text mid-turn (a tool call follows) is not a report", () => {
    const A = "a9300000000000093";
    writeFileSync(
      transcript(A),
      prompt(A, BRIEF) +
        say(A, "code-reviewer", "Draft.\nVerdict: 2 findings") +
        bash(A, "code-reviewer", "bun test") + toolResult(A) +
        say(A, "code-reviewer", "Done."),
    );
    const s = live();
    const t = s.tick();
    for (const rows of [t.whole, t.sqlite, t.map]) expect(rows.map((r) => [r.n, r.q])).toEqual([[null, "Done."]]);
    s.close();
  });

  test("an attachment or a tool result after the text does not end its turn", () => {
    const A = "a9310000000000931";
    const B = "a9320000000000932";
    const attachment = line({ type: "attachment", uuid: `t-${clock}`, sessionId: SESSION, isSidechain: true, timestamp: ts() });
    writeFileSync(
      transcript(A),
      prompt(A, BRIEF) +
        say(A, "code-reviewer", "Draft.\nVerdict: 2 findings") + attachment +
        bash(A, "code-reviewer", "bun test") + toolResult(A) +
        say(A, "code-reviewer", "Done."),
    );
    // A tool call written before the text of the same message.
    writeFileSync(
      transcript(B),
      prompt(B, BRIEF) +
        bash(B, "code-reviewer", "bun test") + say(B, "code-reviewer", "Draft.\nVerdict: 2 findings") + toolResult(B) +
        say(B, "code-reviewer", "Done."),
    );
    const s = live();
    const t = s.tick();
    for (const rows of [t.whole, t.sqlite, t.map]) expect(rows.map((r) => [r.n, r.q])).toEqual([[null, "Done."], [null, "Done."]]);
    s.close();
  });
});

describe("L3: lifecycle pins", () => {
  test("a forked skill other than code-review does not veto its child's review", () => {
    const FORK = "a9400000000000094";
    const CHILD = "a9500000000000095";
    writeFileSync(join(sub, `agent-${FORK}.forked-skill.json`), JSON.stringify({ skillName: "simplify", effort: "high" }));
    writeFileSync(join(sub, `agent-${CHILD}.meta.json`), JSON.stringify({ agentType: "opus-finder", parentAgentId: FORK }));
    writeFileSync(transcript(CHILD), prompt(CHILD, BRIEF) + handback(CHILD, "opus-finder", "Verdict: 1 finding"));
    const s = live();
    const t = s.tick();
    for (const rows of [t.whole, t.sqlite, t.map]) expect(rows.map((r) => r.agentId)).toEqual([CHILD]);
    s.close();
  });

  test("a replace without launch facts keeps the parent a row already holds, on both sinks", () => {
    const A = "a9600000000000096";
    const PARENT = "a9700000000000097";
    const meta = join(sub, `agent-${A}.meta.json`);
    writeFileSync(meta, JSON.stringify({ agentType: "opus-finder", parentAgentId: PARENT }));
    writeFileSync(transcript(A), prompt(A, BRIEF) + handback(A, "opus-finder", "Verdict: 1 finding"));
    const store = new SqliteStore(join(dir, "live.db"), { host: "h" });
    const sq = makeScanner(store, () => false);
    const mem = new UsageScanner({ isProjectRoot: () => false });
    sq.scan(roots);
    mem.scan(roots);
    rmSync(meta);
    appendFileSync(transcript(A), prompt(A, "Re-check.") + handback(A, "opus-finder", "Verdict: 2 findings"));
    sq.scan(roots);
    mem.scan(roots);
    const parent = store.db.query(`SELECT findings_count AS n, parent_agent_id AS p FROM review_run`).all();
    expect(parent).toEqual([{ n: 2, p: PARENT }]);
    expect([...mem.reviewRuns.values()].map((r) => [r.findingsCount, r.parentAgentId])).toEqual([[2, PARENT]]);
    store.close();
  });
});
