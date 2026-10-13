/**
 * MARKERS v30, fix round 2 batch 3 — the slot path's count passes the subject
 * path's limit guard (G4), and the report's floor cell shows every fact it has
 * beside a campaign gate (G5). Every `red:` test fails at 9fea88c for the
 * reason its name gives; every `pin:` test passes there and fails under the
 * mutant it names; a `keep:` test holds the shapes that must still mint.
 */
import { describe, expect, test } from "bun:test";
import { newPipelineScanState, pipelineEventsFromEntry } from "../src/pipeline-markers";
import * as lg from "../src/pipeline-ledger";
import type { LedgerEvent } from "../src/pipeline-ledger";

const T0 = Date.parse("2026-10-10T12:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();

const mint = (text: string) =>
  pipelineEventsFromEntry(
    {
      type: "assistant",
      uuid: "probe",
      timestamp: "2026-10-10T00:00:00.000Z",
      sessionId: "probe",
      message: { role: "assistant", content: [{ type: "text", text }] },
    },
    { sourceFile: "probe", isProjectRoot: () => false, fallbackProject: "p", host: "h" },
    newPipelineScanState(),
  ).filter((e) => e.kind === "class-check").length;
const read = (l: string): [number | null, string] | null => {
  const s = lg.parseFixLoopStatement("class-check", l);
  return s ? [s.round, s.decision] : null;
};

describe("G4: a count in the slot is the round only where the subject path would read it", () => {
  const mustNot = [
    "Class check: seven rounds on the lexer remaining — deferring.",
    "Class check: three rounds on the lexer left — deferring.",
    "Class check: three rounds on the lexer remain — deferring.",
    "Class check: three rounds on the lexer to go — deferring.",
    "Class check: three rounds on 1 surface — deferring.",
    "Class check: three rounds on two surfaces — deferring.",
    "Class check: three rounds on other files touched the lexer; deferring.",
    "Class check: three rounds in a row on this — deferring to follow-up.",
    "Class check: the reviewers ran five rounds on unrelated files, and I'm deferring nothing.",
  ];
  test("red: a remainder, a number, plural or other surfaces and a bare pronoun mint no row", () => {
    expect(mustNot.map((l) => [l, read(l), mint(l)])).toEqual(mustNot.map((l) => [l, null, 0]));
  });
  const D6 =
    "Class check (D6 has needed a fix in three rounds in a row): the closing grammar keeps leaking because it tries to read every free-text form people have used. I'm replacing that patch with a narrower rule. Cards exist only on questions written as `<Question>` from now on, so only one canonical closing form needs to work.";
  const must: [string, number, string][] = [
    [D6, 3, "rebuild"],
    ["Class check: three rounds on the lexer — enumerating the states.", 3, "enumerate"],
    ["Class check (three rounds on the lexer) — deferring to follow-up.", 3, "defer"],
  ];
  test("keep: the surface's own run still mints on both paths", () => {
    expect(must.map(([l]) => [l, read(l), mint(l)])).toEqual(must.map(([l, r, d]) => [l, [r, d], 1]));
  });
  test("pin: a limit word in another clause of the sentence leaves the count (mutants: whole sentence, no clause split)", () => {
    const l = "Class check (D6, left from P2, needed three rounds in a row): I'm deferring to follow-up.";
    expect([read(l), mint(l)]).toEqual([[3, "defer"], 1]);
  });
});

describe("G4: the plan token is compared in one case", () => {
  test("pin: `(plan PR 2A)` answers a `P2a` verify line (mutant: no `.toLowerCase()`)", () => {
    type M = Parameters<typeof lg.silenceFlags>[0][number];
    const m: M = {
      sessionId: "s1",
      timestamp: at(0),
      prNumber: 700,
      campaignIndex: 2,
      gates: { "gate-campaign": { quote: "campaign gate PR 2/5 (plan PR 2A): reviewed" } } as unknown as M["gates"],
    };
    const v = {
      sessionId: "s1",
      timestamp: at(-600),
      quote: "verify pass (P2a fix round 1): 1 finding, 0 defects (0 injected) — red→green 1/1 — ok",
    };
    expect(lg.silenceFlags([m], [], [v], []).map((f) => [f.kind, f.target])).toEqual([["rebuild-check-missing", "#700"]]);
  });
});

describe("G5: the report's floor cell shows every fact it has", () => {
  let seq = 0;
  const ev = (kind: string, sec: number, over: Partial<LedgerEvent> = {}): LedgerEvent => ({
    host: "mini",
    sessionId: "s1",
    uuid: `u${++seq}`,
    toolUseId: kind === "merge-cmd" ? `tu${seq}` : "",
    seq: 0,
    timestamp: at(sec),
    project: "/repo",
    kind,
    prNumber: null,
    repo: "/repo",
    quote: `${kind} quote ${seq}`,
    ...over,
  });
  const SKIP = "campaign gate PR 4/4: review skipped: config-only; split check: 4 PRs";
  const PLAIN = "campaign gate PR 4/4: reviewed";
  const build = (campaign: string, extra: LedgerEvent[]) =>
    lg.buildPipelineLedger({
      merges: [ev("merge-cmd", 100, { prNumber: 11, mergeOk: 1 })],
      gates: [ev("gate-campaign", 95, { prNumber: 4, quote: campaign }), ...extra],
      reviewTyped: [],
      reviews: [],
      confirms: [],
      campaignSessions: new Set(["s1"]),
    });
  const cell = (l: ReturnType<typeof build>) => {
    const row = lg.renderPipelineMarkdown(l, { generatedAt: at(0), sinceIso: at(-3600) }).split("\n").find((r) => /\| #11 \|/.test(r))!;
    return row.split("|")[6]!.trim();
  };
  test("red: a skip-form campaign gate beside a floor line keeps the floor's `yes (δ)`", () => {
    const l = build(SKIP, [ev("gate-review-floor", 90, { quote: "review floor: reviewed by code-reviewer" })]);
    expect(cell(l)).toBe("yes (-10s) + campaign + skip");
  });
  test("pin: a standalone triviality beside a plain campaign gate reads `— + skip` (mutant: no skip-form test)", () => {
    const l = build(PLAIN, [ev("triviality", 90, { quote: "review skipped: docs-only" })]);
    expect([l.merges[0]!.floorStatedBy, lg.campaignGateSkipped(l.merges[0]!), cell(l)]).toEqual(["skip", false, "— + skip"]);
  });
  test("pin: under a campaign-stated floor the campaign line stands alone (mutant: floor mark shown under `campaign`)", () => {
    // `campaign` means no floor line counted; one on the row is uncredited.
    const l = build(PLAIN, []);
    const floor = ev("gate-review-floor", 90, { quote: "review floor: reviewed" });
    l.merges[0]!.gates["gate-review-floor"] = { kind: "gate-review-floor", quote: floor.quote, deltaSec: -10, channel: "command", campaignIndex: null };
    expect([l.merges[0]!.floorStatedBy, cell(l)]).toEqual(["campaign", "campaign"]);
  });
  test("pin: a skip-form quote holds only under `floorStatedBy: skip` (mutant: no guard)", () => {
    const gates = { "gate-campaign": { quote: SKIP } } as unknown as lg.PipelineMerge["gates"];
    expect([null, "floor", "campaign"].map((by) => lg.campaignGateSkipped({ floorStatedBy: by as lg.PipelineMerge["floorStatedBy"], gates }))).toEqual([
      false,
      false,
      false,
    ]);
    expect(lg.campaignGateSkipped({ floorStatedBy: "skip", gates })).toBe(true);
  });
});
