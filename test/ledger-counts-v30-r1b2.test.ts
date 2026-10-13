/**
 * MARKERS v30, fix round 1 batch 2 — the three latent grammar defects the
 * PR #261 review found: a `plan PR K` read anywhere in the gate (G1), the
 * singular `1 of them changes …` S clause (G2), and cardinal round counts and
 * `replacing the patch` read too widely (G3). Every `red:` test fails at
 * ec350fe for the reason its name gives.
 */
import { describe, expect, test } from "bun:test";
import { newPipelineScanState, pipelineEventsFromEntry } from "../src/pipeline-markers";
import * as lg from "../src/pipeline-ledger";
import type { LedgerReview } from "../src/pipeline-ledger";

const T0 = Date.parse("2026-10-10T12:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const sv = (quote: string, sec: number) => ({ sessionId: "s1", quote, timestamp: at(sec) });

const mint = (text: string, kind: string) =>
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
  ).filter((e) => e.kind === kind).length;

type M = Parameters<typeof lg.silenceFlags>[0][number];
const merge = (sec: number, pr: number, idx: number, gate: string): M => ({
  sessionId: "s1",
  timestamp: at(sec),
  prNumber: pr,
  campaignIndex: idx,
  gates: { "gate-campaign": { quote: gate } } as unknown as M["gates"],
});
const rb = (sec: number, quote: string) => ({ sessionId: "s1", kind: "rebuild-check" as const, timestamp: at(sec), quote });
const kinds = (merges: M[], verify: ReturnType<typeof sv>[], fix: ReturnType<typeof rb>[] = [], reviews: LedgerReview[] = []) =>
  lg.silenceFlags(merges, reviews, verify, fix).map((f) => [f.kind, f.target]);
const tally = "1 finding, 0 defects (0 injected) — red→green 1/1 — ok";

// --- G1: the plan number is the gate head's own ------------------------------

describe("G1: `plan PR K` counts only in the gate's head parenthetical", () => {
  const P10 = sv(`verify pass (P10 fix round 1, 1 items): ${tally}`, -600);
  const RB10 = rb(-900, "Rebuild check: PR 10 — 3 decisions, 0 slice-changing — patching because S = 0.");
  const own671 = sv(`verify pass (#671 fix round 1): ${tally}`, -600);
  test("red: `plan PR 10 is next` in the gate's prose does not make P10 this merge's round", () => {
    const m = merge(0, 671, 1, "campaign gate PR 1/2: reviewed by 3 finders; plan PR 10 is next");
    expect(kinds([m], [P10])).toEqual([]);
  });
  test("red: ...and does not let a `PR 10` rebuild check answer this merge", () => {
    const m = merge(0, 671, 1, "campaign gate PR 1/2: reviewed by 3 finders; plan PR 10 is next");
    expect(kinds([m], [own671], [RB10])).toEqual([["rebuild-unmatched", "#671"]]);
  });
  test("red: a split-check clause naming `plan PR 10` maps nothing", () => {
    const m = merge(0, 671, 1, "campaign gate PR 1/2: reviewed; split check: 1 PR / 2h — continuing because plan PR 10's slice is written");
    expect(kinds([m], [P10])).toEqual([]);
  });
  test("red: a closing-gate enumeration does not hand the last merge PR 1/2's plan number", () => {
    const m670 = merge(-500, 670, 1, "campaign gate PR 1/2 (plan PR 9): reviewed");
    const m671 = merge(
      0,
      671,
      2,
      "campaign gate PR 2/2: reviewed; closing gate: PR 1/2 (plan PR 9) reviewed; PR 2/2 (plan PR 10) reviewed",
    );
    const rb9 = rb(-900, "Rebuild check: PR 9 — 3 decisions, 0 slice-changing — patching.");
    const v670 = sv(`verify pass (#670 fix round 1): ${tally}`, -800);
    expect(kinds([m670, m671], [v670, own671], [rb9])).toEqual([["rebuild-check-missing", "#671"]]);
  });
  test("pin: the head parenthetical still maps (`plan PR 6, muninn half`)", () => {
    const m = merge(0, 663, 4, "campaign gate PR 4/4 (plan PR 6, muninn half): reviewed");
    expect(kinds([m], [sv(`verify pass (P6 fix round 1): ${tally}`, -600)])).toEqual([["rebuild-check-missing", "#663"]]);
  });

  // f8d6a40c: `campaign gate PR 1/5 (plan PR 2a)` and `PR 4/5 (plan PR 2b)`.
  const m2a = (gate = "campaign gate PR 2/5 (plan PR 2a): reviewed by 4 opus-finder angles") => merge(0, 700, 2, gate);
  const prev = merge(-2000, 699, 1, "campaign gate PR 1/5 (plan PR 1): reviewed");
  const own700 = sv(`verify pass (#700 fix round 1): ${tally}`, -600);
  test("red: a `P2a` verify line is the `(plan PR 2a)` merge's own fix round", () => {
    expect(kinds([m2a()], [sv(`verify pass (P2a fix round 1): ${tally}`, -600)])).toEqual([["rebuild-check-missing", "#700"]]);
  });
  test("red: a `PR 2a` rebuild check answers the `(plan PR 2a)` merge", () => {
    expect(kinds([prev, m2a()], [own700], [rb(-3000, "Rebuild check: PR 2a — 3 decisions, 0 slice-changing — patching.")])).toEqual([]);
    expect(kinds([prev, m2a()], [own700], [rb(-3000, "Rebuild check: P2a — 3 decisions, 0 slice-changing — patching.")])).toEqual([]);
  });
  test("pin: a `PR 2b` check does not answer the `(plan PR 2a)` merge", () => {
    expect(kinds([prev, m2a()], [own700], [rb(-3000, "Rebuild check: PR 2b — 3 decisions, 0 slice-changing — patching.")])).toEqual([
      ["rebuild-check-missing", "#700"],
    ]);
  });
  test("red: `#671 (PR #670)` is another PR named beside this one, not this merge's K", () => {
    const m = merge(0, 671, 1, "campaign gate PR 1/2: muninn #671 (PR #670 follow-up) — reviewed");
    expect(kinds([m], [own671], [rb(-900, "Rebuild check: #670 — 3 decisions, 0 slice-changing — patching.")])).toEqual([
      ["rebuild-check-missing", "#671"],
    ]);
    // `#589 (PR 4)` still reads K = 4.
    const k = merge(0, 589, 1, "campaign gate PR 1/2: muninn #589 (PR 4) — reviewed");
    expect(kinds([k], [sv(`verify pass (#589 fix round 1): ${tally}`, -600)], [rb(-900, "Rebuild check: PR 4 — 3 decisions, 0 slice-changing — patching.")])).toEqual([]);
  });
});

// --- G2: singular and plural S verbs ----------------------------------------

describe("G2: `N of them change(s) what the slice asked for` reads S", () => {
  const line = (s: string, verb: string, decision: string) =>
    `Rebuild check for muninn #678: 4 decisions, ${s} of them ${verb} what the slice asked for, so I'm ${decision}.`;
  const rows: [string, string, string, number, string][] = [
    ["0", "change", "patching rather than rebuilding", 0, "patch"],
    ["1", "changes", "rebuilding", 1, "rebuild"],
    ["1", "change", "rebuilding", 1, "rebuild"],
    ["2", "change", "rebuilding", 2, "rebuild"],
    ["2", "changes", "rebuilding", 2, "rebuild"],
    ["none", "change", "patching", 0, "patch"],
    ["none", "changes", "patching", 0, "patch"],
  ];
  test("red: S ∈ {0, 1, 2, none}, singular and plural, parse with the right S", () => {
    const got = rows.map(([s, verb, dec]) => {
      const st = lg.parseFixLoopStatement("rebuild-check", line(s, verb, dec));
      return [s, verb, st?.sliceChanging ?? null, st?.decision ?? null, st?.target ?? null, st?.decisions ?? null];
    });
    expect(got).toEqual(rows.map(([s, verb, , n, d]) => [s, verb, n, d, "#678", 4]));
  });
  test("red: the S = 1 line mints one row", () => {
    expect(mint(line("1", "changes", "rebuilding"), "rebuild-check")).toBe(1);
  });
});

// --- G3: cardinal counts, and replacing the patch ---------------------------

describe("G3: a cardinal count is the round only when it states the surface's own consecutive rounds", () => {
  const D6 =
    "Class check (D6 has needed a fix in three rounds in a row): the closing grammar keeps leaking because it tries to read every free-text form people have used. I'm replacing that patch with a narrower rule. Cards exist only on questions written as `<Question>` from now on, so only one canonical closing form needs to work.";
  const mustNot = [
    "Class check: the stop rule allows three rounds on one surface, so I'm deferring the rest to follow-up.",
    "Class check: we have seven rounds left; I'm deferring.",
    "Class check: only 2 of the 3 rounds touched the lexer, so I'm replacing that patch.",
    "Class check: the reviewers ran five rounds of finders on unrelated files, and I'm deferring nothing.",
    "Class check: in three rounds I'm replacing that patch.",
    "Class check is due after three rounds, so I'm deferring nothing yet and patching.",
    "Class check: the stop rule allows three rounds in a row, so I'm deferring the rest.",
    "Class check: three rounds on one surface — deferring.",
  ];
  test("red: totals, remainders, other-surface counts and futures mint no row", () => {
    expect(mustNot.map((l) => [l, lg.parseFixLoopStatement("class-check", l), mint(l, "class-check")])).toEqual(
      mustNot.map((l) => [l, null, 0]),
    );
  });
  // The accepted shapes, each as the subject path and the slot path read it.
  const must: [string, number, string][] = [
    [D6, 3, "rebuild"],
    ["Class check: three rounds on the lexer — enumerating the states.", 3, "enumerate"],
    ["Class check (three rounds on the lexer) — deferring to follow-up.", 3, "defer"],
    ["Class check: four fix rounds in a row on the lexer — enumerating the states.", 4, "enumerate"],
    ["Class check: the lexer has needed a patch three rounds running, so I'm enumerating its states.", 3, "enumerate"],
    ["Class check: the lexer took four fix rounds in a row; I'm deferring the rest to follow-up.", 4, "defer"],
    ["Klassesjekk: parseren har trengt fiks tre runder på rad, så jeg utsetter resten.", 3, "defer"],
    ["Klassesjekk: tre runder på parseren — enumererer tilstandene.", 3, "enumerate"],
  ];
  test("red: the shapes that state the surface's own rounds mint, the slot form like the ordinal", () => {
    expect(must.map(([l]) => [l, lg.parseFixLoopStatement("class-check", l)?.round ?? null, lg.parseFixLoopStatement("class-check", l)?.decision ?? null, mint(l, "class-check")])).toEqual(
      must.map(([l, r, d]) => [l, r, d, 1]),
    );
    expect(lg.parseFixLoopStatement("class-check", must[1]![0])?.surface).toEqual(["lexer"]);
    // `på rad` is the run, not a surface.
    expect(lg.parseFixLoopStatement("class-check", "Klassesjekk: tre runder på rad på parseren — enumererer tilstandene.")).toMatchObject({
      round: 3,
      surface: ["parseren"],
    });
  });
  const patch: [string, string][] = [
    ["Class check: round 3 on the parser — replacing the patch with a stricter patch.", "patch"],
    ["Class check: round 3 on the parser — removing the patch that round 2 added, which restores the old surface.", "patch"],
    ["Class check: round 3 on the parser — replacing the patch.", "patch"],
    ["Klassesjekk: runde 3 på parseren — erstatter lappen med en ny regel.", "rebuild"],
    ["Klassesjekk: runde 3 på parseren — fjerner lappen fra runde 2.", "patch"],
    ["Klassesjekk: runde 3 på parseren — fjerner lappen med regelen fra runde 2.", "patch"],
    ["Class check: round 3 on the parser — replacing the patch with a stricter rule.", "rebuild"],
    ["Class check: round 3 on the parser — replacing the patches with a table of cases.", "enumerate"],
  ];
  test("red: replacing the patch is a rebuild only with a non-patch object, never removing it", () => {
    expect(patch.map(([l]) => [l, lg.parseFixLoopStatement("class-check", l)?.decision])).toEqual(patch);
  });
});
