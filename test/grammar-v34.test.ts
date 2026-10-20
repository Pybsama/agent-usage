/**
 * MARKERS v34 — round-15 slice P2: the grammar gaps the audit adjudicated
 * (two-token scope, D before X, `class check` in the round slot, the
 * class-check scope, empty and promise-shaped skips, the E4 opener) and D7's
 * dedup on corpus shapes. Each line quoted from the window is named by session.
 */
import { describe, expect, test } from "bun:test";
import { newPipelineScanState, PIPELINE_MARKERS_SOURCE, PIPELINE_MARKERS_VERSION, pipelineEventsFromEntry } from "../src/pipeline-markers";
import {
  dedupVerifyStatements,
  parseFixLoopStatement,
  parseRecheckStatement,
  parseVerifyStatements,
  VERIFY_LAUNCH_OPEN_RE,
} from "../src/pipeline-ledger";

const T0 = Date.parse("2026-10-14T06:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const sv = (quote: string, sec: number, sessionId = "s1") => ({ sessionId, quote, timestamp: at(sec) });
const minted = (text: string) =>
  pipelineEventsFromEntry(
    {
      type: "assistant",
      uuid: "probe",
      timestamp: "2026-10-14T00:00:00.000Z",
      sessionId: "probe",
      message: { role: "assistant", content: [{ type: "text", text }] },
    },
    { sourceFile: "probe", isProjectRoot: () => false, fallbackProject: "p", host: "h" },
    newPipelineScanState(),
  ).filter((e) => e.kind === "gate-verify").length;
const read = (q: string) =>
  parseVerifyStatements(q).map((s) => [s.scope, s.round, s.batch, s.skip, s.findings, s.defects, s.injected]);

test("markers v34 or later, pinned at a skills commit", () => {
  expect(PIPELINE_MARKERS_VERSION).toBeGreaterThanOrEqual(34);
  expect(PIPELINE_MARKERS_SOURCE).toMatch(/@ [0-9a-f]{7}$/);
});

describe("item 1: a named slice and one slice token are one scope", () => {
  // 8e279618, six lines of this shape.
  const q = "verify pass (meadow-kode-wiki M fix round 1 batch 2, 3 items): 4 findings, 1 defects (1 injected) — red→green 1/1 — continuing";
  test("the 8e279618 line mints and reads its two-token scope", () => {
    expect(minted(q)).toBe(1);
    expect(read(q)).toEqual([["meadow-kode-wiki m", 1, 2, false, 4, 1, 1]]);
  });
  test.each([
    ["claude-usage P3", "claude-usage p3"],
    ["claude-usage P12a", "claude-usage p12a"],
    ["meadow-kode-wiki M", "meadow-kode-wiki m"],
  ])("`%s` is the scope", (scope, want) => {
    const l = `verify pass (${scope} fix round 2, 3 items): 1 finding, 0 defects (0 injected) — ok`;
    expect([minted(l), read(l)[0]?.[0]]).toEqual([1, want]);
  });
  test.each(["muninn m", "muninn Px", "muninn MM", "muninn P3 x"])("`%s` is no two-token scope", (scope) => {
    const l = `verify pass (${scope} fix round 2, 3 items): 1 finding, 0 defects (0 injected) — ok`;
    expect([minted(l), read(l).length]).toEqual([0, 0]);
  });
  test("the re-check line takes the two-token scope too", () => {
    const r = parseRecheckStatement("re-check (meadow-kode-wiki M fix round 1 batch 2): 3 remaining, 3 still apply, 0 dropped, 0 rewritten");
    expect(r).toMatchObject({ scope: "meadow-kode-wiki m", round: 1, batch: 2, remaining: 3 });
  });
});

describe("item 2: D before X", () => {
  // 8e279618 (claude-skills #1 round 2 batch 4).
  const q = "verify pass (claude-skills #1 fix round 2 batch 4, 3 items): 5 defects (2 injected) of 7 findings — red→green 3/3 — batch 5 next";
  test("reads X 7, D 5, I 2", () => {
    expect(minted(q)).toBe(1);
    expect(read(q)).toEqual([["claude-skills #1", 2, 4, false, 7, 5, 2]]);
  });
  test.each([
    ["no injected bracket", "5 defects of 7 findings"],
    ["no `of`", "5 defects (2 injected), 7 findings"],
  ])("refused: %s", (_n, tally) => {
    const l = `verify pass (P3 fix round 1, 3 items): ${tally} — ok`;
    expect([minted(l), read(l).length]).toEqual([0, 0]);
  });
  test("I above D drops the I slot, as in the X-first order", () => {
    expect(read("verify pass (P3 fix round 1, 3 items): 2 defects (5 injected) of 7 findings — ok")).toEqual([["p3", 1, null, false, 7, 2, null]]);
  });
});

describe("item 3: `class check` in the round slot", () => {
  // 5c2a4e4a (torrent-manager #19).
  const q = "verify pass (torrent-manager #19 class check, 3 items): 2 findings, 0 defects (0 injected) — red→green 2/2 — merging";
  // A class-check sweep is round 3 by the rule that calls it.
  test("spells the class-check sweep and reads round 3", () => {
    expect(minted(q)).toBe(1);
    expect(read(q)).toEqual([["torrent-manager #19", 3, null, false, 2, 0, 0]]);
  });
  test("`class-check sweep` still reads", () => {
    const l = "verify pass (P3 class-check sweep, 3 items): 1 finding, 0 defects (0 injected) — ok";
    expect(read(l)).toEqual([["p3", 3, null, false, 1, 0, 0]]);
  });
  test("refused, as the brief rules: `doc class check round 3` and a round-less `class fix`", () => {
    for (const l of [
      "verify pass (claude-skills #1 doc class check round 3, closing, 1 items): 9 findings, 6 defects (5 injected) — ok",
      "verify pass (muninn #696 + claude-skills #1 `owns:` class fix, 2 items): 10 findings, 2 defects (2 injected) — ok",
    ])
      expect([minted(l), read(l).length]).toEqual([0, 0]);
  });
});

describe("item 4: a scope before the class check's round", () => {
  test.each([
    ["class check (P3 fix round 3 on the lexer) — enumerating the state space", 3],
    ["class check (P3 round 3 on the lexer) — enumerating the state space", 3],
    ["class check (muninn #696 fix round 3) — deferring to follow-up #700", 3],
    ["class check: round 3 on the lexer — enumerating the state space", 3],
  ])("%s", (q, round) => {
    expect(parseFixLoopStatement("class-check", q)).toMatchObject({ round });
  });
});

describe("item 5: an empty or promised skip is no skip", () => {
  test.each([
    "verify pass skipped: none — batch 2 verify starts now", // 74f7e9d1
    "verify pass skipped: none",
    "verify pass skipped: n/a",
    "verify pass skipped: no.",
    "verify pass skipped: nothing",
    "verify pass skipped (P3 fix round 1): none",
    "verify pass skipped pending the fix round: will run after.",
    // `none` as the first word refuses whatever follows (amendment ruling).
    "verify pass skipped: none of the fix touches code — comments only",
  ])("%s", (q) => {
    expect([minted(q), read(q).length]).toEqual([0, 0]);
  });
  test.each([
    "verify pass skipped: no behavior change, docs only",
    "verify pass skipped: comments only",
  ])("a reason that starts with an empty word still reads: %s", (q) => {
    expect([minted(q), read(q).length]).toEqual([1, 1]);
  });
});

describe("item 8 (E4): the fresh-verifier openers", () => {
  test.each([
    ["Fresh verifier of ONE fix diff.", true],
    ["You are a fresh verifier of ONE fix diff.", true],
    ["**You are a fresh verifier** of ONE fix diff.", true],
    ["You are a fresh, adversarial reviewer.", false],
    ["A fresh verifier will run later.", false],
  ])("%s", (open, want) => {
    expect(VERIFY_LAUNCH_OPEN_RE.test(open)).toBe(want);
  });
});

describe("item 6 (D7): the window's dedup cases", () => {
  const T = (x: number, d: number, i: number) => `${x} findings, ${d} defects (${i} injected) — red→green 1/1 — ok`;
  test("claude-skills #1 round 1: three surfaces, one scope and round, three tallies — three rounds", () => {
    // 8e279618 20:29:53 / 20:30:02 / 20:33:56, quoted. The key stays (scope,
    // round); a tally that restates none of the key's rounds is another round.
    const r = dedupVerifyStatements(
      [
        sv("verify pass (claude-skills #1 fix round 1, surface owns/conflicts/D16, 3 items): 6 findings, 1 defects (1 injected) — red→green 36/36 (5 existence) — to round 2 after the other two surfaces report", 0),
        sv("verify pass (claude-skills #1 fix round 1, surface skill-text, 15 items): 12 findings, 10 defects (10 injected) — red→green no test surface: documentation — to round 2", 9),
        sv("verify pass (claude-skills #1 fix round 1, surface scanner/window/plan-card, 3 items): 6 findings, 3 defects (3 injected) — red→green 20/20 — to round 2", 243),
      ],
      [],
    );
    expect(r.rounds.map((s) => [s.round, s.findings, s.defects, s.injected])).toEqual([
      [1, 6, 1, 1],
      [1, 12, 10, 10],
      [1, 6, 3, 3],
    ]);
  });
  test("muninn #705 round 3 (ba8515e4): two tallies, no merge between — two rounds", () => {
    const u = "https://github.com/RuneLind/muninn/pull/705";
    const r = dedupVerifyStatements(
      [
        sv(`verify pass (${u} fix round 3, 3 items): 5 findings, 1 defects (0 injected) — red→green 8/8 — deferred to follow-up, merging`, 0),
        sv(`verify pass (${u} fix round 3, 3 items): 5 findings, 2 defects (2 injected) — red→green 13/13 — deferred to follow-up, merging`, 1930),
      ],
      [],
    );
    expect(r.rounds.map((s) => [s.round, s.defects, s.injected])).toEqual([
      [3, 1, 0],
      [3, 2, 2],
    ]);
  });
  test("muninn #709 round 2 (de673eb9): two tallies — two rounds", () => {
    const r = dedupVerifyStatements(
      [
        sv("verify pass (muninn #709 fix round 2, 3 items): 5 findings, 2 defects (2 injected) — red→green: no test surface: documentation — class-check path.", 0),
        sv("verify pass (muninn #709 fix round 2, 3 items): 4 findings, 0 defects (0 injected) — red→green 7/7 (6 existence) — landing as-is under the stop rule.", 603),
      ],
      [],
    );
    expect(r.rounds.map((s) => [s.findings, s.defects])).toEqual([
      [5, 2],
      [4, 0],
    ]);
  });
  test("muninn #700 round 3: a batch line and a batchless one are two rounds", () => {
    const r = dedupVerifyStatements(
      [sv(`verify pass (muninn #700 fix round 3 batch 1, 3 items): ${T(4, 1, 1)}`, 0), sv(`verify pass (muninn #700 fix round 3, 2 items): ${T(2, 0, 0)}`, 600)],
      [],
    );
    expect(r.rounds.map((s) => [s.round, s.batch])).toEqual([
      [3, 1],
      [3, null],
    ]);
  });
});

describe("D7 tally split (overnight ruling 2026-10-19): a scoped key holds one round per tally", () => {
  const P = (tally: string, lead = "") => `${lead}verify pass (P3 fix round 1, 3 items): ${tally}`;
  const A = "5 findings, 2 defects (1 injected) — red→green 3/3 — fixing";
  const rounds = (lines: string[], merges: { sessionId: string; timestamp: string; state: "merged" }[] = []) =>
    dedupVerifyStatements(
      lines.map((l, i) => sv(l, i * 600)),
      merges,
    ).rounds.map((s) => [s.findings, s.defects, s.injected]);
  test.each([
    ["verbatim", P(A)],
    ["another disposition", P("5 findings, 2 defects (1 injected) — red→green 3/3 — merged")],
    ["no I slot", P("5 findings, 2 defects — red→green 3/3 — fixing")],
    ["no red→green", P("5 findings, 2 defects (1 injected) — fixing")],
    ["bulleted, after a merge", P(A, "- ")],
    ["opening its line, after a merge", P(A)],
  ])("a restatement is one round: %s", (_n, b) => {
    expect(rounds([P(A), b], [{ sessionId: "s1", timestamp: at(300), state: "merged" }])).toEqual([[5, 2, 1]]);
  });
  test.each([
    ["X", P("6 findings, 2 defects (1 injected) — red→green 3/3 — fixing"), [6, 2, 1]],
    ["D", P("5 findings, 3 defects (1 injected) — red→green 3/3 — fixing"), [5, 3, 1]],
    ["I", P("5 findings, 2 defects (2 injected) — red→green 3/3 — fixing"), [5, 2, 2]],
    ["red→green", P("5 findings, 2 defects (1 injected) — red→green 4/4 — fixing"), [5, 2, 1]],
  ])("another %s is a second round, with no merge", (_n, b, want) => {
    expect(rounds([P(A), b as string])).toEqual([[5, 2, 1], want]);
  });
  test("a skip and a pass of one scoped round are two", () => {
    expect(rounds(["verify pass skipped (P3 fix round 1): comments only", P(A)])).toEqual([
      [null, null, null],
      [5, 2, 1],
    ]);
  });
  test("A, B, then A restated: two rounds, the restatement folds into A", () => {
    const B = P("4 findings, 0 defects (0 injected) — red→green 2/2 — merging");
    expect(rounds([P(A), B, P(A)])).toEqual([
      [5, 2, 1],
      [4, 0, 0],
    ]);
  });
  test("an unscoped line keeps v27's key: another I alone restates it", () => {
    const u = (i: number) => `verify pass (fix round 1, 3 items): 5 findings, 2 defects (${i} injected) — fixing`;
    expect(rounds([u(1), u(2)])).toEqual([[5, 2, 2]]);
  });
});

// Fix round 1 batch 3 replaced the determiner stoplist with a repo-shaped first token.
describe("two-token scope: the first token is repo-shaped", () => {
  test.each(["the P3", "The P3", "a P3", "an M", "this P3", "that P3", "our P3", "its P3", "each M", "atlas P3", "theory M"])("`%s` mints nothing", (scope) => {
    const l = `verify pass (${scope} fix round 2, 3 items): 1 finding, 0 defects (0 injected) — ok`;
    expect([minted(l), read(l).length]).toEqual([0, 0]);
  });
  test.each([
    ["the-atlas P3", "the-atlas p3"],
    ["theory.v2 M", "theory.v2 m"],
  ])("a repo-shaped token that starts like a determiner still scopes: `%s`", (scope, want) => {
    const l = `verify pass (${scope} fix round 2, 3 items): 1 finding, 0 defects (0 injected) — ok`;
    expect([minted(l), read(l)[0]?.[0]]).toEqual([1, want]);
  });
});
