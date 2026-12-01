// Markers v40 (round-20 P1, E3 and E8): what answers a verify hand-back. The
// verify-gate hook (claude-skills `hooks/verify-gate-deny.sh`) accepts exactly
// the lines the ledger mints `gate-verify` for, and its suite reads this same
// table (CLAUDE_USAGE_DIR), so the two ports cannot drift. Channels: `prose` an
// assistant text block; `gate` the merge command's `# gate:` line (a copy, never
// a statement); `implementer` a `# verify:` line atop an opus-implementer launch
// prompt (E8); `reviewer` the same line atop a code-reviewer launch;
// `implementer-refused` the implementer's line on a launch the verify gate
// refused, read through the store (fix round 1 batch 1: its row is kept, and
// the hook counts it, unless the ledger's dedup folds it with a later line).

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  leadingVerifyComments,
  newPipelineScanState,
  pipelineEventsFromEntry,
  PIPELINE_MARKERS_VERSION,
} from "../src/pipeline-markers";
import { buildPipelineLedger, parseVerifyStatements, silenceFlags } from "../src/pipeline-ledger";
import { SqliteStore } from "../src/store";
import cases from "./fixtures/verify-answer-cases.json";
import fanout from "./fixtures/verify-fanout-cases.json";
import statementCases from "./fixtures/verify-statement-cases.json";

const ctx = { sourceFile: "probe", isProjectRoot: (p: string) => p === "/src/mine", fallbackProject: "/src/mine", host: "h" };

const entry = (content: unknown[]) => ({
  type: "assistant",
  uuid: "u-1",
  timestamp: "2026-12-01T09:00:00.000Z",
  sessionId: "s-1",
  cwd: "/src/mine",
  message: { role: "assistant", content },
});

const launch = (type: string, prompt: string) => [
  { type: "tool_use", id: "t1", name: "Agent", input: { subagent_type: type, description: "d", prompt } },
];

const contentFor = (c: { channel: string; text: string }) =>
  c.channel === "gate"
    ? [{ type: "tool_use", id: "t1", name: "Bash", input: { command: `# gate: ${c.text}\ngh pr merge 5 --squash` } }]
    : c.channel === "implementer"
      ? launch("opus-implementer", `# verify: ${c.text}\n\nImplement fix round 2 of P3.`)
      : c.channel === "reviewer"
        ? launch("code-reviewer", `# verify: ${c.text}\nReview target: https://github.com/RuneLind/muninn/pull/912\nAdversarial verify of P3 fix round 2 on the PR.`)
        : [{ type: "text", text: c.text }];

const verifyRows = (c: { channel: string; text: string }) =>
  pipelineEventsFromEntry(entry(contentFor(c)), ctx, newPipelineScanState()).filter((e) => e.kind === "gate-verify");

const dir = mkdtempSync(join(tmpdir(), "claude-usage-v40-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const REFUSAL =
  "PreToolUse:Agent hook error: [bash ~/.claude/skills/hooks/verify-gate-deny.sh]: Launch DENIED — a verify pass handed back with no verify line stated since: P3 fix round 1.";
const implLaunch = (id: string, prompt: string, sec: number) => ({
  ...entry([{ type: "tool_use", id, name: "Agent", input: { subagent_type: "opus-implementer", description: "d", prompt } }]),
  uuid: `u-${id}`,
  timestamp: new Date(Date.parse("2026-12-01T09:00:00.000Z") + sec * 1000).toISOString(),
});
const resultOf = (id: string, content: string, isError: boolean, sec: number) => ({
  type: "user",
  uuid: `r-${id}`,
  timestamp: new Date(Date.parse("2026-12-01T09:00:00.000Z") + sec * 1000).toISOString(),
  sessionId: "s-1",
  cwd: "/src/mine",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] },
});
/** Ingest entries into a fresh store and read the ledger's input and ledger back. */
const ledgerOf = (entries: object[]) => {
  const state = newPipelineScanState();
  const store = new SqliteStore(join(dir, `v40-${Math.random()}.db`), { host: "h" });
  try {
    for (const e of entries) for (const ev of pipelineEventsFromEntry(e, ctx, state)) store.upsertPipelineEvent(ev);
    const input = store.pipelineLedgerInput("2026-12-01T08:00:00.000Z");
    return { input, ledger: buildPipelineLedger(input) };
  } finally {
    store.close();
  }
};
const refusedRows = (text: string) =>
  ledgerOf([implLaunch("t1", `# verify: ${text}\n\nImplement fix round 2 of P3.`, 0), resultOf("t1", REFUSAL, true, 1)]).input.verifyEvents ?? [];

describe("verify-answer case table (v40)", () => {
  test("markers v40", () => expect(PIPELINE_MARKERS_VERSION).toBe(40));

  for (const c of cases) {
    test(`${c.channel}: ${c.note}`, () => {
      const n = c.channel === "implementer-refused" ? refusedRows(c.text).length : verifyRows(c).length;
      expect(n > 0).toBe(c.answers);
    });
  }

  test("a minted `# verify:` row is keyed on the launch and parses as a statement", () => {
    const rows = verifyRows(cases.find((c) => c.channel === "implementer" && c.answers)!);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.toolUseId).toBe("t1");
    expect(parseVerifyStatements(rows[0]!.quote)).toHaveLength(1);
  });

  test("two leading `# verify:` lines mint two rows; a line after the prompt starts is not read", () => {
    const line = "verify pass (P3 fix round 1, 1 items): 0 findings, 0 defects (0 injected) — red→green 1/1 — patching";
    const two = launch("opus-implementer", `# verify: ${line}\n\n# verify: ${line.replace("P3", "P4")}\nImplement.`);
    expect(pipelineEventsFromEntry(entry(two), ctx, newPipelineScanState()).filter((e) => e.kind === "gate-verify")).toHaveLength(2);
    const late = launch("opus-implementer", `Implement.\n# verify: ${line}`);
    expect(pipelineEventsFromEntry(entry(late), ctx, newPipelineScanState()).filter((e) => e.kind === "gate-verify")).toHaveLength(0);
  });

  test("a refused launch mints hook-refused, and its `# verify:` row still reaches verifyEvents", () => {
    const line = cases.find((c) => c.channel === "implementer-refused" && c.answers)!.text;
    const state = newPipelineScanState();
    const evs = [implLaunch("t1", `# verify: ${line}\n\nImplement.`, 0), resultOf("t1", REFUSAL, true, 1)].flatMap((e) =>
      pipelineEventsFromEntry(e, ctx, state),
    );
    expect(evs.filter((e) => e.kind === "hook-refused").map((e) => e.toolUseId)).toEqual(["t1"]);
    expect(refusedRows(line)).toHaveLength(1);
  });

  test("a refused launch's `# verify:` and its retry's identical one are two statements and one round, as the hook counts them", () => {
    const line = cases.find((c) => c.channel === "implementer-refused" && c.answers)!.text;
    const prompt = `# verify: ${line}\n\nImplement.`;
    const { input, ledger } = ledgerOf([
      implLaunch("t1", prompt, 0),
      resultOf("t1", REFUSAL, true, 1),
      implLaunch("t2", prompt, 5),
      resultOf("t2", "Async agent launched successfully.\nagentId: a2", false, 6),
    ]);
    expect(input.verifyEvents).toHaveLength(2);
    expect(ledger.compliance.verifyStatements).toBe(2);
    expect(ledger.compliance.verifyRounds + ledger.compliance.verifySkips).toBe(1);
  });

  test("the anchor is case-sensitive and leading only", () => {
    expect(leadingVerifyComments("\n  # verify: a\n#verify:b\nx\n# verify: c")).toEqual(["a", "b"]);
    expect(leadingVerifyComments("# Verify: a")).toEqual([]);
  });
});

// Fix round 1 batch 2: the 120 s fan-out fold, at the millisecond. The hook's
// suite runs the same rows (CLAUDE_USAGE_DIR), each pair as two verify finders
// on one target and round followed by one line: folded, the line answers both;
// split, one finder is unstated.
describe("verify fan-out timing table (v40, fix round 1 batch 2)", () => {
  const brief = "Review target: https://github.com/RuneLind/muninn/pull/912\n\nAdversarial verify of P3 fix round 1 on the PR.";
  const review = (id: string, timestamp: string) => ({
    toolUseId: id, sessionId: "s1", timestamp, prNumber: 912, agentId: null, findingsCount: null,
    empirical: false, verdictQuote: "", hasVerdict: false, quote: brief,
  });
  for (const c of fanout) {
    test(c.note, () => {
      const line = {
        sessionId: "s1",
        timestamp: new Date(Date.parse(c.second) + 60_000).toISOString(),
        quote: "verify pass (https://github.com/RuneLind/muninn/pull/912 fix round 1, 2 items): 1 findings, 0 defects (0 injected) — red→green 2/2 — patching",
      };
      const flags = silenceFlags([], [review("a", c.first), review("b", c.second)], [line], []).filter(
        (f) => f.kind === "verify-unstated",
      );
      expect(flags.length).toBe(c.folds ? 0 : 1);
    });
  }
});

// Fix round 1 batch 2: a stored quote re-read by the ledger drops a template
// statement too, beside a real one on the next line (rows minted before the
// guard keep their quotes: insert-if-absent).
describe("parseVerifyStatements drops an unfilled template statement (v40, fix round 1 batch 2)", () => {
  const real = "verify pass (P3 fix round 1, 1 items): 0 findings, 0 defects (0 injected) — red→green 1/1 — merging";
  test.each([
    ["the plain skip template", "verify pass skipped: <why>", 1],
    ["the bracketed skip template", "verify pass skipped (<scope> fix round N, K items): <why>", 1],
    ["a real skip naming an HTML tag", "verify pass skipped: the fix only edits the favicon <link> in a template", 2],
    ["a slot name inside a code span", "verify pass skipped: the fix only rewords the `<why>` slot", 2],
    // Fix round 2 batch 3: only a slot POSITION refuses, and a code span is a
    // CommonMark run of N backticks closed by a run of N.
    ["a filled line whose disposition names round N", "verify pass (P4 fix round 1, 1 items): 0 findings, 0 defects (0 injected) — red→green 1/1 — merging (see fix round N's rule)", 2],
    ["a skip reason naming round N–M", "verify pass skipped: it touches round N–M logic only", 2],
    ["a placeholder reason in a double-backtick span", "verify pass skipped: ``<why>``", 2],
    ["round N in the scope bracket", "verify pass (P4 fix round N, 1 items): 0 findings, 0 defects (0 injected) — red→green 1/1 — merging", 1],
    ["Y/Y in the red→green slot", "verify pass (P4 fix round 1, 1 items): 0 findings, 0 defects (0 injected) — red→green Y/Y — merging", 1],
    ["a template statement after a real one on its line", "verify pass (P4 fix round 1, 1 items): 0 findings, 0 defects (0 injected) — red→green 1/1 — merging; verify pass skipped: <why>", 2],
  ])("%s on the line after a real statement", (_, second, n) => {
    expect(parseVerifyStatements(`${real}\n${second}`)).toHaveLength(n);
  });
});

// Fix round 2 batch 1: which stated lines are ONE statement is
// `dedupVerifyStatements`' answer, and the hook ports it. The hook's suite runs
// the same rows (CLAUDE_USAGE_DIR): each row's lines, through the store, give
// this many rounds; the hook allows a launch with that many passes owed and
// refuses one with a pass more. Channels: `prose` an assistant text block,
// `implementer` a `# verify:` line on an accepted opus-implementer launch,
// `implementer-refused` the same on a launch the verify gate refused, and
// `merge` a landed `gh pr merge` (its text is the command).
describe("verify statement count table (v40, fix round 2 batch 1)", () => {
  const at = (sec: number) => new Date(Date.parse("2026-12-01T09:00:00.000Z") + sec * 1000).toISOString();
  const entriesOf = (lines: { channel: string; sec: number; text: string }[]) =>
    lines.flatMap((l, k) => {
      const id = `t${k}`;
      if (l.channel === "prose") return [{ ...entry([{ type: "text", text: l.text }]), uuid: `u-${id}`, timestamp: at(l.sec) }];
      if (l.channel === "merge")
        return [
          { ...entry([{ type: "tool_use", id, name: "Bash", input: { command: l.text } }]), uuid: `u-${id}`, timestamp: at(l.sec) },
          resultOf(id, "✓ Squashed and merged pull request #5", false, l.sec + 1),
        ];
      const prompt = `# verify: ${l.text}\n\nImplement.`;
      return [
        implLaunch(id, prompt, l.sec),
        l.channel === "implementer-refused"
          ? resultOf(id, REFUSAL, true, l.sec + 1)
          : resultOf(id, `Async agent launched successfully.\nagentId: a${k}`, false, l.sec + 1),
      ];
    });
  for (const c of statementCases) {
    test(c.note, () => {
      const { input, ledger } = ledgerOf(entriesOf(c.lines));
      expect(input.verifyEvents).toHaveLength(c.lines.filter((l) => l.channel !== "merge").length);
      expect(ledger.compliance.verifyRounds + ledger.compliance.verifySkips).toBe(c.rounds);
    });
  }
});
