// The shipping-pipeline LEDGER: the association rule, the merge dedup, the
// review join and the compliance counts (src/pipeline-ledger.ts), plus the two
// SQL views and the git-log confirmation helper that feed it.
//
// The association cases are not invented shapes. Each one names the real
// session it was reduced from, because the constants in `pipeline-ledger.ts`
// were calibrated against those sessions and a test built from a guess would
// pin the wrong behaviour with the same confidence.

import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store";
import { makeScanner } from "../src/scan";
import { PIPELINE_MARKERS_VERSION } from "../src/pipeline-markers";
import {
  buildPipelineLedger,
  coverageCount,
  coverageWindowGates,
  type LedgerConfirm,
  type LedgerEvent,
  type LedgerInput,
  type LedgerReview,
  markersVersionCaveat,
  parsePipelineSince,
  PIPELINE_AFTER_PENALTY,
  PIPELINE_ASSOC_WINDOW_SEC,
  PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED,
  PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED_DATE,
  PIPELINE_RULES_STANDARDIZED,
  PIPELINE_RULES_STANDARDIZED_DATE,
  renderPipelineMarkdown,
  repoAliasMap,
  soleNamedPr,
} from "../src/pipeline-ledger";
import {
  confirmationsFrom,
  MERGE_CONFIRM_REFS,
  MergeConfirmRefresher,
  parseGitLog,
  resolveRepoPath,
} from "../src/merge-confirm";

const T0 = Date.parse("2026-08-06T12:00:00.000Z");
/** An instant `sec` seconds after the fixture epoch. */
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();

let seq = 0;
function ev(kind: string, sec: number, over: Partial<LedgerEvent> = {}): LedgerEvent {
  seq++;
  return {
    host: "mini",
    sessionId: "s1",
    uuid: `u${seq}`,
    toolUseId: kind === "merge-cmd" ? `tu${seq}` : "",
    seq: 0,
    timestamp: at(sec),
    project: "/repo",
    kind,
    prNumber: null,
    repo: "/repo",
    quote: `${kind} quote ${seq}`,
    ...over,
  };
}

/** A merge command that got its `merge-ok` — the ordinary landed merge. */
const merged = (sec: number, pr: number, over: Partial<LedgerEvent> = {}) =>
  ev("merge-cmd", sec, { prNumber: pr, mergeOk: 1, ...over });

function ledger(over: Partial<LedgerInput> = {}) {
  return buildPipelineLedger({
    merges: [],
    gates: [],
    reviewTyped: [],
    reviews: [],
    confirms: [],
    campaignSessions: new Set(),
    ...over,
  });
}

describe("gate association", () => {
  test("a gate stated just before the merge attaches to it", () => {
    // The dominant real shape: 81% of gate events precede their merge, median
    // 27 s (the closing summary right before `gh pr merge`).
    const l = ledger({
      merges: [merged(0, 10)],
      gates: [ev("gate-review-floor", -27)],
    });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.gates["gate-review-floor"]?.deltaSec).toBe(-27);
    expect(l.merges[0]!.silentUnreviewed).toBe(false);
  });

  test("a gate stated AFTER the merge still attaches — the closing summary", () => {
    // Session 655c512a: muninn #409's review floor and split check are both
    // stated 157 s after the merge tool call. A preceding-only rule would call
    // this merge ungated, and 21 of the window's gate events are this shape.
    const l = ledger({
      merges: [merged(0, 409)],
      gates: [ev("gate-review-floor", 157), ev("gate-split-check", 157)],
    });
    expect(l.merges[0]!.gates["gate-review-floor"]?.deltaSec).toBe(157);
    expect(l.merges[0]!.gates["gate-split-check"]?.deltaSec).toBe(157);
  });

  test("the direction weight settles the f04e659e contest correctly", () => {
    // The decisive real case. One session merged muninn#408 and mimir#1 53 s
    // apart with each merge's own gate stated in the gap:
    //   t+0    merge #408
    //   t+22   "Split check: this is the session's 2nd PR"  <- belongs to mimir#1
    //   t+53   merge mimir#1
    // Unweighted |Δ| gives that line to #408 (22 s) over mimir#1 (31 s) and the
    // two merges end up holding each other's gates. The ×2 after-the-merge
    // penalty scores it 44 s vs 31 s, so the earlier merge keeps the earlier
    // gate and the later merge keeps the later one.
    const l = ledger({
      merges: [merged(0, 408), merged(53, 1, { repo: "/mimir", project: "/mimir" })],
      gates: [
        ev("gate-split-check", -40, { quote: "0 PRs landed this session" }),
        ev("gate-split-check", 22, { quote: "this is the session's 2nd PR" }),
      ],
    });
    const byPr = new Map(l.merges.map((m) => [m.prNumber, m]));
    expect(byPr.get(408)!.gates["gate-split-check"]?.quote).toBe("0 PRs landed this session");
    expect(byPr.get(1)!.gates["gate-split-check"]?.quote).toBe("this is the session's 2nd PR");
  });

  test("...but the weight is bounded: a close after-gate beats a distant before-gate", () => {
    // The other side of the bound, from session efb4704d: #405's closing review
    // floor is stated 53 s after that merge and 649 s before the next one. A
    // strict "before wins" preference would hand it to the wrong merge; ×2
    // scores it 106 s against 649 s.
    const l = ledger({
      merges: [merged(0, 405), merged(702, 406)],
      gates: [ev("gate-review-floor", 53, { quote: "closing floor for 405" })],
    });
    const byPr = new Map(l.merges.map((m) => [m.prNumber, m]));
    expect(byPr.get(405)!.gates["gate-review-floor"]?.quote).toBe("closing floor for 405");
    expect(byPr.get(406)!.gates["gate-review-floor"]).toBeUndefined();
  });

  test("a gate is CONSUMED by one merge — the session's first merge keeps nothing", () => {
    // Session 549de584: merge #51 lands, then 28 minutes later a gate is stated
    // and #52 is merged 24 s after it. A per-merge "nearest gate" without
    // consumption gives that one gate to BOTH merges; the real answer is that
    // #51 was merged without one.
    const l = ledger({
      merges: [merged(0, 51), merged(1728, 52)],
      gates: [ev("gate-review-floor", 1704)],
    });
    const byPr = new Map(l.merges.map((m) => [m.prNumber, m]));
    expect(byPr.get(52)!.gates["gate-review-floor"]).toBeDefined();
    expect(byPr.get(51)!.gates["gate-review-floor"]).toBeUndefined();
    expect(byPr.get(51)!.silentUnreviewed).toBe(true);
  });

  test("a merge takes at most ONE gate of each kind, and different kinds coexist", () => {
    const l = ledger({
      merges: [merged(0, 1)],
      gates: [
        ev("gate-review-floor", -10, { quote: "floor A" }),
        ev("gate-review-floor", -20, { quote: "floor B" }),
        ev("gate-split-check", -10),
      ],
    });
    expect(l.merges[0]!.gates["gate-review-floor"]?.quote).toBe("floor A");
    expect(l.merges[0]!.gates["gate-split-check"]).toBeDefined();
  });

  test("the window is asymmetric: W before, W/penalty after", () => {
    const before = PIPELINE_ASSOC_WINDOW_SEC;
    const after = PIPELINE_ASSOC_WINDOW_SEC / PIPELINE_AFTER_PENALTY;
    expect(
      ledger({ merges: [merged(0, 1)], gates: [ev("gate-review-floor", -(before - 1))] })
        .merges[0]!.gates["gate-review-floor"],
    ).toBeDefined();
    expect(
      ledger({ merges: [merged(0, 1)], gates: [ev("gate-review-floor", -(before + 1))] })
        .merges[0]!.gates["gate-review-floor"],
    ).toBeUndefined();
    expect(
      ledger({ merges: [merged(0, 1)], gates: [ev("gate-review-floor", after - 1)] })
        .merges[0]!.gates["gate-review-floor"],
    ).toBeDefined();
    expect(
      ledger({ merges: [merged(0, 1)], gates: [ev("gate-review-floor", after + 1)] })
        .merges[0]!.gates["gate-review-floor"],
    ).toBeUndefined();
  });

  test("an 18-merge session assigns each gate to its own merge, with no crosstalk", () => {
    // The stress shape the plan names. The busiest real session in the corpus
    // carries 16 merge-shaped events (12 `gh pr merge`s); this one is denser
    // than anything measured, on purpose — every merge is 200 s apart, well
    // inside the 1200 s window, so every gate is contested by its neighbours.
    const merges: LedgerEvent[] = [];
    const gates: LedgerEvent[] = [];
    for (let i = 0; i < 18; i++) {
      merges.push(merged(i * 200, 500 + i));
      gates.push(ev("gate-review-floor", i * 200 - 12, { quote: `floor for ${500 + i}` }));
      gates.push(ev("gate-split-check", i * 200 - 12, { quote: `split for ${500 + i}` }));
    }
    const l = ledger({ merges, gates });
    expect(l.merges).toHaveLength(18);
    for (const m of l.merges) {
      expect(m.gates["gate-review-floor"]?.quote).toBe(`floor for ${m.prNumber}`);
      expect(m.gates["gate-split-check"]?.quote).toBe(`split for ${m.prNumber}`);
      expect(m.gates["gate-review-floor"]?.deltaSec).toBe(-12);
    }
    // ...and the session index is by time, 1-based, over the whole session.
    expect(l.merges.at(-1)!.indexInSession).toBe(1);
    expect(l.merges[0]!.indexInSession).toBe(18);
  });

  test("a gate never crosses a session boundary", () => {
    const l = ledger({
      merges: [merged(0, 1)],
      gates: [ev("gate-review-floor", -5, { sessionId: "other" })],
    });
    expect(l.merges[0]!.gates["gate-review-floor"]).toBeUndefined();
  });

  test("ci-paused is a SESSION fact, not an associated one", () => {
    // "The repo's CI is paused" is stated once and true for every merge in the
    // session; associating it would hand it to the nearest merge and report the
    // others as running under CI.
    const l = ledger({
      merges: [merged(0, 1), merged(6000, 2)],
      gates: [ev("ci-paused", -5)],
    });
    expect(l.merges.every((m) => m.ciPaused)).toBe(true);
  });
});

describe("merge dedup and state", () => {
  test("merge-cmd and squash-composed for one PR collapse to one row", () => {
    // The normal flow fires both: the message is composed onto the clipboard and
    // the `gh pr merge` that follows carries it as --subject.
    const l = ledger({
      merges: [ev("squash-composed", -20, { prNumber: 42 }), merged(0, 42)],
    });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.via).toBe("merge-cmd");
    expect(l.merges[0]!.state).toBe("merged");
  });

  test("a composition with no merge command is 'composed, unconfirmed' — never merged", () => {
    // Real case: claude-usage #91 was composed on 2026-08-05 and is still an
    // OPEN pull request. Rendering it as a merge would invent a landing.
    const l = ledger({ merges: [ev("squash-composed", 0, { prNumber: 91 })] });
    expect(l.merges[0]!.state).toBe("composed-unconfirmed");
    expect(l.merges[0]!.via).toBe("squash-composed");
    // ...and it is not counted as an unreviewed MERGE, because it never landed.
    expect(l.merges[0]!.unreviewed).toBe(false);
    expect(l.compliance.composedUnconfirmed).toBe(1);
  });

  test("git confirmation promotes a composition to merged", () => {
    const composed = ev("squash-composed", 0, {
      prNumber: 91,
      quote: "Something (#91)",
    });
    const confirms: LedgerConfirm[] = [
      {
        project: "/repo",
        prNumber: 91,
        sha: "c0ffee1",
        // The SAME subject, differently spaced: the comparison collapses
        // whitespace and folds case, and nothing else.
        subject: "something   (#91)",
        confirmedAt: at(0),
      },
    ];
    const l = ledger({ merges: [composed], confirms });
    expect(l.merges[0]!.state).toBe("merged");
    expect(l.merges[0]!.confirm?.sha).toBe("c0ffee1");
  });

  test("a confirmation with a DIFFERENT subject does not confirm anything", () => {
    // The real fabrication, twice over: a mimir wiki commit titled "muninn:
    // source-drafter attempt ledger + per-doc retry (#416)" confirmed mimir#416,
    // and a 2026-03 commit confirmed a muninn#3 that the session never merged.
    // `(#N)` is minted per repo and reused forever; the subject is the identity.
    const composed = ev("squash-composed", 0, {
      prNumber: 416,
      quote: "Explain why a captured doc has no wiki page, and retry it (#416)",
    });
    const confirms: LedgerConfirm[] = [
      {
        project: "/repo",
        prNumber: 416,
        sha: "cb14882",
        subject: "muninn: source-drafter attempt ledger + per-doc retry (#416)",
        confirmedAt: at(0),
      },
    ];
    const l = ledger({ merges: [composed], confirms });
    expect(l.merges[0]!.state).toBe("composed-unconfirmed");
    expect(l.merges[0]!.confirm).toBeNull();
  });

  test("a merge command with no result and no confirmation is merge-unconfirmed", () => {
    const l = ledger({ merges: [ev("merge-cmd", 0, { prNumber: 7, mergeOk: 0 })] });
    expect(l.merges[0]!.state).toBe("merge-unconfirmed");
    // ...and it does NOT fire the alarm. The command ran and its result was lost
    // across a scan increment, so the ledger does not know anything landed —
    // the same reason a composition that was never confirmed is excluded.
    expect(l.merges[0]!.unreviewed).toBe(false);
    expect(l.merges[0]!.silentUnreviewed).toBe(false);
    expect(l.compliance.mergeUnconfirmed).toBe(1);
  });

  test("two bare `gh pr merge`s do not collapse into one row", () => {
    const l = ledger({
      merges: [ev("merge-cmd", 0, { mergeOk: 1 }), ev("merge-cmd", 60, { mergeOk: 1 })],
    });
    expect(l.merges).toHaveLength(2);
    expect(l.merges.every((m) => m.prNumber === null)).toBe(true);
  });

  test("the same PR number in two repos is two merges", () => {
    const l = ledger({
      merges: [merged(0, 1), merged(53, 1, { repo: "/mimir", project: "/mimir" })],
    });
    expect(l.merges).toHaveLength(2);
    expect(new Set(l.merges.map((m) => m.repo))).toEqual(new Set(["/repo", "/mimir"]));
  });

  // The COMMAND side of the subject comparison, which had no test at all: with
  // `mergeSubjectArg` neutered at its call site in `dedupeMerges`, every one of
  // these still passed, because every other case in this file states its subject
  // through a `squash-composed` quote. What the ledger reads off a `merge-cmd`
  // is the command's own `--subject`, parsed out of the stored quote.
  describe("a merge command's own --subject reaches the confirmation", () => {
    /** A commit that reused the number — the class the subject comparison catches. */
    const reused = (subject: string): LedgerConfirm[] => [
      { project: "/repo", prNumber: 150, sha: "cb14882", subject, confirmedAt: at(0) },
    ];
    const cmdQuote = (quote: string) => ev("merge-cmd", 0, { prNumber: 150, mergeOk: 1, quote });

    test("a git commit with a DIFFERENT subject does not confirm the command", () => {
      const l = ledger({
        merges: [cmdQuote('gh pr merge --squash --subject "Land the ledger (#150)"')],
        confirms: reused("Some older commit that minted the same number (#150)"),
      });
      expect(l.merges[0]!.confirm).toBeNull();
    });

    test("...including when the stored quote's lead is PROSE naming the verb", () => {
      // The stored quote is a 512-byte window centred on the verb, so its ~64
      // leading bytes are whatever ran before — and a session that discusses the
      // pipeline writes the verb in prose. Taking the FIRST literal `gh pr
      // merge` in that window made the real verb look like a second merge, the
      // walk stopped short, the subject was lost, and the confirmation was
      // accepted on `(repo, prNumber)` alone.
      const l = ledger({
        merges: [
          cmdQuote(
            'echo "…the row a gh pr merge writes" && gh pr merge --squash --subject "Land the ledger (#150)"',
          ),
        ],
        confirms: reused("Some older commit that minted the same number (#150)"),
      });
      expect(l.merges[0]!.confirm).toBeNull();
    });

    test("...and the matching commit still confirms it, prose lead or not", () => {
      // The other direction, so that "reads no subject at all" cannot pass the
      // two tests above by refusing everything.
      for (const quote of [
        'gh pr merge --squash --subject "Land the ledger (#150)"',
        'echo "…the row a gh pr merge writes" && gh pr merge --squash --subject "Land the ledger (#150)"',
      ]) {
        const l = ledger({
          merges: [cmdQuote(quote)],
          confirms: reused("Land the ledger   (#150)"),
        });
        expect(l.merges[0]!.confirm?.sha).toBe("cb14882");
      }
    });
  });
});

describe("one Bash block is one merge", () => {
  test("a block whose two events disagree about the repo is ONE row", () => {
    // Session 05c4a046, mimir#3. The command and the composition are the same
    // `tool_use_id` and derived `repo` by two different rules, so the ledger
    // split one merge into muninn#3 (one verdict) and mimir#3 (none, ALARM).
    // 27 (session, PR) groups in the production corpus disagreed this way.
    const cmd = ev("merge-cmd", 0, {
      prNumber: 3,
      mergeOk: 1,
      toolUseId: "tu_block",
      repo: "/muninn",
      project: "/muninn",
    });
    const comp = ev("squash-composed", 0, {
      prNumber: 3,
      toolUseId: "tu_block",
      repo: "/mimir",
      project: "/muninn",
      quote: "Document the plan_status contract (#3)",
    });
    const l = ledger({ merges: [cmd, comp], reviews: [] });
    expect(l.merges).toHaveLength(1);
    // The EXPLICIT repo wins: `/muninn` equals the entry's own project, i.e. a
    // fallback, while `/mimir` was read off a `cd` or a `-R`.
    expect(l.merges[0]!.repo).toBe("/mimir");
    expect(l.merges[0]!.state).toBe("merged");
    // ...and the block's facts are unioned: the command's result AND the
    // composition's subject are both on the one row.
    expect(l.merges[0]!.via).toBe("merge-cmd");
  });

  test("the verdicts land on the surviving row, not on a phantom", () => {
    const cmd = ev("merge-cmd", 0, {
      prNumber: 3,
      mergeOk: 1,
      toolUseId: "tu_block",
      repo: "/muninn",
      project: "/muninn",
    });
    const comp = ev("squash-composed", 0, {
      prNumber: 3,
      toolUseId: "tu_block",
      repo: "/mimir",
      project: "/muninn",
    });
    const l = ledger({
      merges: [cmd, comp],
      reviews: [
        {
          toolUseId: "tu_r",
          sessionId: "s1",
          timestamp: at(-600),
          prNumber: 3,
          agentId: "ag1",
          findingsCount: 2,
          empirical: true,
          verdictQuote: "Verdict: 2 findings",
          hasVerdict: true,
        },
      ],
    });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.review.verdicts).toBe(1);
    expect(l.compliance.silentUnreviewed).toBe(0);
  });

  test("`owner/repo` and its checkout path are one repo, via repoPaths", () => {
    // Session 0773d604, acme-platform-e2e#313: the message was composed in the checkout
    // and the merge ran with `--repo acme-org/acme-platform-e2e`, in two separate
    // Bash blocks. Two keys, two rows, and the gates on only one of them.
    const comp = ev("squash-composed", 0, {
      prNumber: 313,
      toolUseId: "tu_a",
      repo: "/Users/rune/source/work/acme-platform-e2e",
      project: "/Users/rune/source/work/acme-platform-e2e",
      quote: "NOJIRA Fiks flaky annullering-test (#313)",
    });
    const cmd = ev("merge-cmd", 6000, {
      prNumber: 313,
      mergeOk: 1,
      toolUseId: "tu_b",
      repo: "acme-org/acme-platform-e2e",
      project: "/Users/rune/source/work/acme-platform-e2e",
    });
    const aliases = repoAliasMap({
      "acme-org/acme-platform-e2e": "/Users/rune/source/work/acme-platform-e2e",
    });
    expect(ledger({ merges: [comp, cmd] }).merges).toHaveLength(2);
    const l = ledger({ merges: [comp, cmd], repoAliases: aliases });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.repo).toBe("/Users/rune/source/work/acme-platform-e2e");
    expect(l.merges[0]!.state).toBe("merged");
  });

  test("two BLOCKS seconds apart that disagree about the repo are one merge", () => {
    // Session 05c4a046, mimir#2 — the shape the same-block fix could not reach.
    // The squash message was composed standing in muninn (no `cd`, so the repo
    // falls back to the session's own project) and the merge ran in the next
    // block as `cd /mimir && gh pr merge 2`. Two `tool_use_id`s, two keys, and
    // the ledger reported a mimir merge as muninn#2. `gh` confirms mimir#2
    // landed at 10:31:43Z, 4 s after the command.
    const comp = ev("squash-composed", 0, {
      prNumber: 2,
      toolUseId: "tu_c",
      repo: "/muninn",
      project: "/muninn",
      quote: "Plan status D — fold, backfill 145 plans (#2)",
    });
    const cmd = ev("merge-cmd", 15, {
      prNumber: 2,
      mergeOk: 1,
      toolUseId: "tu_m",
      repo: "/mimir",
      project: "/muninn",
    });
    const l = ledger({ merges: [comp, cmd] });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.repo).toBe("/mimir");
    expect(l.merges[0]!.state).toBe("merged");
    // The composition's subject rides along, so a confirmation can still match
    // it by subject rather than by the reused `(#N)` alone.
    expect(l.merges[0]!.via).toBe("merge-cmd");
  });

  test("...but two COMMANDS, or two blocks an hour apart, are two merges", () => {
    // Repos mint `#N` independently, so the same number in two repos is two
    // merges whenever both blocks actually ran a merge...
    const two = ledger({
      merges: [
        ev("merge-cmd", 0, { prNumber: 2, mergeOk: 1, toolUseId: "tu_1", repo: "/mimir", project: "/muninn" }),
        ev("merge-cmd", 20, { prNumber: 2, mergeOk: 1, toolUseId: "tu_2", repo: "/huginn", project: "/muninn" }),
      ],
    });
    expect(two.merges.map((m) => m.repo).sort()).toEqual(["/huginn", "/mimir"]);
    // ...and a composition and a command far enough apart are not one merge
    // either: acme-platform-e2e#313's two blocks are 98 minutes apart and are reconciled
    // by the repo ALIASES instead (the test above), never by proximity.
    const far = ledger({
      merges: [
        ev("squash-composed", 0, { prNumber: 2, toolUseId: "tu_c", repo: "/muninn", project: "/muninn" }),
        ev("merge-cmd", PIPELINE_ASSOC_WINDOW_SEC + 60, {
          prNumber: 2,
          mergeOk: 1,
          toolUseId: "tu_m",
          repo: "/mimir",
          project: "/muninn",
        }),
      ],
    });
    expect(far.merges).toHaveLength(2);
  });

  test("two bare merges in one block are still one merge", () => {
    // The dedup key is the BLOCK, so a command that merges and then composes
    // cannot become two rows even with no PR number to key on.
    const l = ledger({
      merges: [
        ev("merge-cmd", 0, { toolUseId: "tu_x", mergeOk: 1 }),
        ev("squash-composed", 0, { toolUseId: "tu_x" }),
      ],
    });
    expect(l.merges).toHaveLength(1);
  });

  test("a merge run out of a scratch worktree is a merge in the REPO", () => {
    // claude-usage #88, session 25505094: the squash message was composed
    // standing in the checkout and the merge ran as
    // `cd /private/tmp/claude-501/…/scratchpad/ci-lint-fix && gh pr merge 88`.
    // The `cd` is explicit and the command is the one that got a `merge-ok`, so
    // both of the old precedence steps picked it — and the ledger reported a
    // repo called `ci-lint-fix`, which `merge_confirm` then could not resolve.
    const scratch =
      "/private/tmp/claude-501/-Users-rune-source-private-claude-usage/" +
      "25505094-1434-4f3c-8110-5741f16d231a/scratchpad/ci-lint-fix";
    const comp = ev("squash-composed", 0, {
      prNumber: 88,
      toolUseId: "tu_c",
      repo: "/Users/rune/source/private/claude-usage",
      project: "/Users/rune/source/private/claude-usage",
      quote: "Install shellcheck authenticated in CI, not anonymously (#88)",
    });
    const cmd = ev("merge-cmd", 19, {
      prNumber: 88,
      mergeOk: 1,
      toolUseId: "tu_m",
      repo: scratch,
      project: "/Users/rune/source/private/claude-usage",
    });
    const l = ledger({ merges: [comp, cmd] });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.repo).toBe("/Users/rune/source/private/claude-usage");
    expect(l.merges[0]!.state).toBe("merged");
    // ...and the same on its own, with no composition to reconcile against: the
    // block falls back to the entry's project rather than keeping the scratch
    // path, which is what makes the row confirmable at all.
    const alone = ledger({ merges: [cmd] });
    expect(alone.merges[0]!.repo).toBe("/Users/rune/source/private/claude-usage");
  });

  test("a `.claude/worktrees` copy folds onto its checkout, both sides", () => {
    const l = ledger({
      merges: [
        ev("squash-composed", 0, {
          prNumber: 9,
          toolUseId: "tu_c",
          repo: "/repo/.claude/worktrees/agent-abc",
          project: "/repo/.claude/worktrees/agent-abc",
          quote: "Do the thing (#9)",
        }),
        ev("merge-cmd", 10, {
          prNumber: 9,
          mergeOk: 1,
          toolUseId: "tu_m",
          repo: "/repo",
          project: "/repo/.claude/worktrees/agent-abc",
        }),
      ],
    });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.repo).toBe("/repo");
  });

  test("an EXPLICIT repo beats a merge-ok whose repo merely fell back", () => {
    // The precedence inversion: `merge-ok` was asked first, so the step that
    // prefers an explicitly-named repo could never be reached when the confirmed
    // command's own repo had fallen back to the session's project. A `merge-ok`
    // says where the command RAN, not which repo it was aimed at.
    const comp = ev("squash-composed", 0, {
      prNumber: 2,
      toolUseId: "tu_c",
      repo: "/repoB",
      project: "/repoA",
      quote: "Composed in the repo it names (#2)",
    });
    const cmd = ev("merge-cmd", 30, {
      prNumber: 2,
      mergeOk: 1,
      toolUseId: "tu_m",
      repo: "/repoA",
      project: "/repoA",
    });
    const l = ledger({ merges: [comp, cmd] });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.repo).toBe("/repoB");
    expect(l.merges[0]!.state).toBe("merged");
  });

  test("two blocks that each NAME a repo are two merges, not one", () => {
    // Repos mint `#N` independently, so a merge of #118 in one repo and a
    // composition of #118's message in another — both explicit, both inside the
    // association window — are two merges. Folding them reported one row in the
    // wrong repo and put the other's gates and verdicts on it.
    const cmd = ev("merge-cmd", 0, {
      prNumber: 118,
      mergeOk: 1,
      toolUseId: "tu_m",
      repo: "/repoA",
      project: "/repoC",
    });
    const comp = ev("squash-composed", 120, {
      prNumber: 118,
      toolUseId: "tu_c",
      repo: "/repoB",
      project: "/repoC",
      quote: "The other repo's own #118 (#118)",
    });
    const l = ledger({ merges: [cmd, comp] });
    expect(l.merges).toHaveLength(2);
    expect(l.merges.map((m) => m.repo).sort()).toEqual(["/repoA", "/repoB"]);
    // ...and they are still ONE merge when the two names are two spellings of
    // one checkout, which is what the aliases are for (acme-platform-e2e#313).
    const one = ledger({
      merges: [cmd, comp],
      repoAliases: repoAliasMap({ "/repoB": "/repoA" }),
    });
    expect(one.merges).toHaveLength(1);
    expect(one.merges[0]!.repo).toBe("/repoA");
  });
});

describe("review association", () => {
  const review = (over: Partial<LedgerReview> = {}): LedgerReview => ({
    toolUseId: "tu_r",
    sessionId: "s1",
    timestamp: at(-1500),
    prNumber: null,
    agentId: "ag1",
    findingsCount: 3,
    empirical: true,
    verdictQuote: "Verdict: 3 findings",
    hasVerdict: true,
    ...over,
  });

  test("a launch with a verdict counts as reviewed, matched by PR number", () => {
    const l = ledger({
      merges: [merged(0, 10), merged(600, 11)],
      reviews: [review({ prNumber: 11 })],
    });
    const byPr = new Map(l.merges.map((m) => [m.prNumber, m]));
    expect(byPr.get(11)!.reviewed).toBe(true);
    expect(byPr.get(11)!.review.findings).toBe(3);
    expect(byPr.get(11)!.review.empirical).toBe(true);
    expect(byPr.get(10)!.reviewed).toBe(false);
  });

  test("a launch with NO verdict is NOT reviewed and does not suppress the alarm", () => {
    // The crashed / 529'd reviewer. Twelve of the window's 216 launches are
    // this, and treating a launch as evidence would silence exactly the merges
    // whose review never finished.
    const l = ledger({
      merges: [merged(0, 10)],
      reviews: [review({ prNumber: 10, hasVerdict: false, findingsCount: null, agentId: null })],
    });
    expect(l.merges[0]!.reviewed).toBe(false);
    expect(l.merges[0]!.review.launchedNoVerdict).toBe(1);
    expect(l.merges[0]!.silentUnreviewed).toBe(true);
    expect(l.compliance.silentUnreviewed).toBe(1);
  });

  test("an ORPHAN verdict (no linkable launch) still counts as a review", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      reviews: [review({ toolUseId: "", prNumber: null })],
    });
    expect(l.merges[0]!.reviewed).toBe(true);
  });

  test("an unnumbered review falls back to the session's nearest merge", () => {
    const l = ledger({
      merges: [merged(0, 10), merged(6000, 11)],
      reviews: [review({ prNumber: null, timestamp: at(5900) })],
    });
    const byPr = new Map(l.merges.map((m) => [m.prNumber, m]));
    expect(byPr.get(11)!.reviewed).toBe(true);
    expect(byPr.get(10)!.reviewed).toBe(false);
  });

  test("a typed /code-review counts as reviewed for the merge it precedes", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      reviewTyped: [ev("review-typed", -900, { quote: "/code-review medium" })],
    });
    expect(l.merges[0]!.reviewed).toBe(true);
    expect(l.merges[0]!.review.typed).toBe(true);
    expect(l.merges[0]!.review.typedDeltaSec).toBe(-900);
    expect(l.merges[0]!.silentUnreviewed).toBe(false);
  });

  test("...and only for that merge — one typed review does not clear a session", () => {
    // The P0-5 shape. A session that typed /code-review once and then merged
    // twice has ONE reviewed merge; the second is the silence the floor exists
    // to catch. The session-level fallback marked both reviewed.
    const l = ledger({
      merges: [merged(0, 10), merged(20_000, 11)],
      reviewTyped: [ev("review-typed", -900)],
    });
    const byPr = new Map(l.merges.map((m) => [m.prNumber, m]));
    expect(byPr.get(10)!.review.typed).toBe(true);
    expect(byPr.get(11)!.review.typed).toBe(false);
    expect(byPr.get(11)!.silentUnreviewed).toBe(true);
  });

  test("a /code-review typed AFTER a merge did not review it", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      reviewTyped: [ev("review-typed", 60)],
    });
    expect(l.merges[0]!.review.typed).toBe(false);
    expect(l.merges[0]!.silentUnreviewed).toBe(true);
  });

  test("the typed window reaches further than a gate's — #50 and #49", () => {
    // Measured: the user typed /code-review at 09:24:18 and merged #50 at
    // 09:45:30 (1272 s later); session 9a2c75e4's last typed review and its #49
    // are 2291 s apart. A typed review is an agent RUN whose findings then get
    // applied, so the gate window (1200 s, sized for a one-line statement next
    // to the merge) drops two merges that were really reviewed.
    for (const delta of [-1272, -2291]) {
      const l = ledger({ merges: [merged(0, 50)], reviewTyped: [ev("review-typed", delta)] });
      expect(l.merges[0]!.review.typed).toBe(true);
      expect(l.merges[0]!.silentUnreviewed).toBe(false);
    }
    // ...and it still ends: a review typed one day and merged the next is not
    // that merge's review.
    const far = ledger({ merges: [merged(0, 50)], reviewTyped: [ev("review-typed", -5483)] });
    expect(far.merges[0]!.review.typed).toBe(false);
    expect(far.merges[0]!.silentUnreviewed).toBe(true);
  });

  test("a stated triviality exempts the merge; a stated floor makes it loud, not silent", () => {
    const exempt = ledger({
      merges: [merged(0, 10)],
      gates: [ev("triviality", -5)],
    });
    expect(exempt.merges[0]!.unreviewed).toBe(false);

    // Unreviewed but STATED: the review floor was spoken and not satisfied. That
    // is a decision, not a silence, and only the silence is the alarm.
    const stated = ledger({
      merges: [merged(0, 10)],
      gates: [ev("gate-review-floor", -5, { quote: "Review floor: not satisfied" })],
    });
    expect(stated.merges[0]!.unreviewed).toBe(true);
    expect(stated.merges[0]!.silentUnreviewed).toBe(false);
  });
});

describe("mode, campaigns and compliance", () => {
  test("an associated campaign gate makes the merge a campaign merge", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      gates: [ev("gate-campaign", -5, { prNumber: 3, quote: "campaign gate PR 3/6: reviewed" })],
    });
    expect(l.merges[0]!.mode).toBe("campaign");
    // The campaign gate's pr_number is an INDEX, never a PR number.
    expect(l.merges[0]!.campaignIndex).toBe(3);
    expect(l.merges[0]!.prNumber).toBe(10);
    expect(l.campaigns[0]!.campaignIndex).toBe(3);
    expect(l.campaigns[0]!.campaignTotal).toBe(6);
  });

  test("a fable-orchestrate span makes it a campaign when no gate was stated", () => {
    const l = ledger({ merges: [merged(0, 10)], campaignSessions: new Set(["s1"]) });
    expect(l.merges[0]!.mode).toBe("campaign");
    expect(l.merges[0]!.campaignIndex).toBeNull();
    expect(l.campaigns).toHaveLength(1);
    expect(l.campaigns[0]!.merges).toBe(1);
  });

  test("the report prints the gated row and the two-pass association rule", () => {
    // Both were shipped unpinned: deleting the `Gated (...)` row and rewording
    // the "Gate association:" sentence left this file, `report.test.ts` and
    // `routes.test.ts` all green. The markdown report is the artifact the audit
    // rounds are written from, so a silently-dropped compliance row is a number
    // an auditor would not know to miss.
    const l = ledger({
      merges: [merged(0, 10), merged(3000, 11)],
      gates: [
        ev("gate-review-floor", -30, { quote: "**Review floor:** #10 reviewed by code-reviewer" }),
      ],
    });
    const md = renderPipelineMarkdown(l, { generatedAt: at(0), sinceIso: at(-3600) });
    // One of the two landed merges is gated, and the row says so over `landed`.
    expect(l.compliance.gatedMerges).toBe(1);
    expect(md).toContain(
      "| Gated (per-merge line, single-PR campaign closing gate, or triviality) | 1 | 2 landed |",
    );
    // ...and the floor row's label names all THREE forms its numerator counts.
    // It said "long form or campaign line" while the count had begun including
    // the closing form, which is a number an auditor cannot check.
    expect(md).toContain("| Review floor stated (long form, campaign line, or single-PR closing gate) |");
    // ...and the association sentence no longer promises a window alone, which
    // is exactly what the tile note said wrongly until the page was loaded. It
    // has to say RESCUES: the rule is second and hole-filling, and a sentence
    // that read "goes to that merge" would describe the design that moved 5 real
    // rows onto superseded text.
    expect(md).toContain("rescues that merge, at any distance inside the session");
    expect(md).toContain(`±${PIPELINE_ASSOC_WINDOW_SEC}s of the merge`);
  });

  test("a campaign older than the phrase reports NO DATA, not a violation", () => {
    // The compressed campaign line was standardized on 2026-08-07 (claude-skills
    // b1f080f); before it, campaigns wrote "**Pre-merge gate**" and "Landing
    // gate:", so the anchor scores 1 row EVER and the closing gate 0. That is
    // missing data, and a card that renders it as 0-of-N is asserting compliance
    // it cannot know. The fixture epoch is 2026-08-06, i.e. the day before.
    const before = ledger({ merges: [merged(0, 10)], campaignSessions: new Set(["s1"]) });
    expect(before.campaigns[0]!.preStandardPhrase).toBe(true);
    const md = renderPipelineMarkdown(before, {
      generatedAt: at(0),
      sinceIso: at(-3600),
    });
    expect(md).toContain(
      `- closing gate: no data before ${PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED_DATE} (phrase standardized)`,
    );
    expect(md).not.toContain("closing gate: **not stated**");
    // The floor line carries the caveat too: on a pre-phrase card the compressed
    // line IS the floor statement, so "0/1" and "no data" are the same absence.
    expect(md).toContain("review floor stated 0/1 (campaign-line channel: no data before");
    // The boundary is an INSTANT in Europe/Oslo, not a bare UTC date: a campaign
    // that ended at 00:30 Oslo on the 7th (22:30Z on the 6th) HAD the phrase.
    const evening = ledger({
      merges: [merged(0, 10, { timestamp: "2026-08-06T22:30:00.000Z" })],
      campaignSessions: new Set(["s1"]),
    });
    expect(evening.campaigns[0]!.preStandardPhrase).toBe(false);
    // ...and a campaign that ran after the boundary is scored normally: it had
    // the rule, so a missing line is a missing line.
    const after = ledger({
      merges: [merged(0, 10, { timestamp: "2026-08-07T09:00:00.000Z" })],
      campaignSessions: new Set(["s1"]),
    });
    expect(after.campaigns[0]!.preStandardPhrase).toBe(false);
  });

  test("the split check is counted per SESSION at the 2nd PR, not per merge", () => {
    // A three-merge session that stated the check once, at the 2nd merge, is
    // compliant. Counting per merge would score it 1/3 forever.
    const l = ledger({
      merges: [merged(0, 1), merged(600, 2), merged(1800, 3)],
      gates: [ev("gate-split-check", 590)],
    });
    expect(l.compliance.sessionsPast2ndPR).toBe(1);
    expect(l.compliance.sessionsWithSplitCheck).toBe(1);
    expect(l.compliance.splitCheckStated).toBe(1);
  });

  test("a session that never reached a 2nd PR is not in the split-check denominator", () => {
    const l = ledger({ merges: [merged(0, 1)] });
    expect(l.compliance.sessionsPast2ndPR).toBe(0);
    expect(l.compliance.sessionsWithSplitCheck).toBe(0);
  });

  test("the campaign gate line is counted over CAMPAIGN merges only", () => {
    // The Pipeline page's coverage tile. An ad-hoc merge that never stated a
    // compressed campaign line is compliant — putting it in the denominator
    // would score every ad-hoc week as a campaign violation.
    const l = ledger({
      merges: [merged(0, 10), merged(3600, 11)],
      gates: [ev("gate-campaign", -5, { prNumber: 3, quote: "campaign gate PR 3/6: reviewed" })],
    });
    expect(l.compliance.campaignLanded).toBe(1);
    expect(l.compliance.campaignGateStated).toBe(1);
    // ...and the ad-hoc one is in neither, not merely in the numerator's miss.
    expect(l.merges.find((m) => m.prNumber === 11)!.mode).toBe("ad-hoc");
  });

  test("a campaign merge with no campaign line is in the denominator only", () => {
    // Campaign by the fable-orchestrate span, silent per merge — exactly the
    // shape the round-6 target is about.
    const l = ledger({ merges: [merged(0, 10)], campaignSessions: new Set(["s1"]) });
    expect(l.compliance.campaignLanded).toBe(1);
    expect(l.compliance.campaignGateStated).toBe(0);
  });

  test("a campaign card sums the findings of its merges' verdicts", () => {
    const l = ledger({
      merges: [merged(0, 10), merged(3600, 11)],
      campaignSessions: new Set(["s1"]),
      reviews: [
        {
          toolUseId: "tu_a",
          sessionId: "s1",
          timestamp: at(-60),
          prNumber: 10,
          agentId: "ag1",
          findingsCount: 3,
          empirical: true,
          verdictQuote: "Verdict: 3 findings",
          hasVerdict: true,
        },
        // A verdict that reported NO count contributes 0 rather than dropping
        // the card's total — "the reviewers did not say" is not "no findings".
        {
          toolUseId: "tu_b",
          sessionId: "s1",
          timestamp: at(3540),
          prNumber: 11,
          agentId: "ag2",
          findingsCount: null,
          empirical: false,
          verdictQuote: "Verdict: looks fine",
          hasVerdict: true,
        },
      ],
    });
    expect(l.campaigns[0]!.merges).toBe(2);
    expect(l.campaigns[0]!.findings).toBe(3);
    expect(l.campaigns[0]!.reviewed).toBe(2);
  });

  test("`since` reports only the newer merges but keeps the older ones' indices", () => {
    const l = buildPipelineLedger({
      merges: [merged(0, 1), merged(600, 2)],
      gates: [],
      reviewTyped: [],
      reviews: [],
      confirms: [],
      campaignSessions: new Set(),
      sinceIso: at(300),
    });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.prNumber).toBe(2);
    // The 2nd-PR rule still knows this was the session's second merge.
    expect(l.merges[0]!.indexInSession).toBe(2);
    expect(l.compliance.sessionsPast2ndPR).toBe(1);
  });
});

describe("the exact assignment, the alarm, and the window guards", () => {
  test("a gate is not STRANDED by a greedy pick — the rescue case", () => {
    // Greedy nearest-first takes the globally cheapest pair first. Here the
    // early gate is 10 s from merge 1 and 40 s from merge 2, and the distant one
    // (1190 s before merge 1) is INSIDE merge 1's window and outside merge 2's.
    // Greedy hands the early gate to merge 1 and merge 2 — whose only candidate
    // that was — is reported as having stated nothing: a false
    // silentUnreviewed. The exact assignment prefers covering both merges over
    // the cheaper single pair.
    const l = ledger({
      merges: [merged(0, 1), merged(30, 2)],
      gates: [ev("gate-review-floor", -10), ev("gate-review-floor", -1190)],
    });
    const byPr = new Map(l.merges.map((m) => [m.prNumber, m]));
    expect(byPr.get(1)!.gates["gate-review-floor"]).toBeDefined();
    expect(byPr.get(2)!.gates["gate-review-floor"]).toBeDefined();
    expect(l.compliance.silentUnreviewed).toBe(0);
  });

  test("the compressed campaign line satisfies the review floor", () => {
    // The MANDATED shape for a campaign merge states the mechanism inside
    // itself. Keying the floor only on the long form scored every compliant
    // campaign merge a violation, and fired the alarm on any whose reviewer
    // crashed.
    const l = ledger({
      merges: [merged(0, 10)],
      gates: [
        ev("gate-campaign", -20, {
          prNumber: 2,
          quote: "campaign gate PR 2/4: reviewed by three opus-finders, incl. empirical",
        }),
      ],
    });
    expect(l.merges[0]!.floorStatedBy).toBe("campaign");
    expect(l.merges[0]!.unreviewed).toBe(true);
    expect(l.merges[0]!.silentUnreviewed).toBe(false);
    expect(l.compliance.reviewFloorStated).toBe(1);
    expect(
      renderPipelineMarkdown(l, { generatedAt: "x", sinceIso: "y" }),
    ).toContain("| campaign |");
  });

  test("a stated triviality and a stated floor are shown as two facts", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      gates: [
        ev("gate-review-floor", -5, { quote: "Review floor: review skipped: docs-only" }),
        ev("triviality", -5, { quote: "review skipped: docs-only" }),
      ],
    });
    expect(renderPipelineMarkdown(l, { generatedAt: "x", sinceIso: "y" })).toContain(
      "yes (-5s) + skip",
    );
  });

  test("the report says which database and config it was built from", () => {
    // The same command in two directories produced two different reports and
    // neither said so: the config decides the database AND the repo aliases.
    const l = ledger({ merges: [merged(0, 10)] });
    const named = renderPipelineMarkdown(l, {
      generatedAt: "x",
      sinceIso: "y",
      dbPath: "/data/usage.db",
      configPath: "/repo/claude-usage.json",
    });
    expect(named).toContain("Source: `/data/usage.db`, config `/repo/claude-usage.json`.");
    const configless = renderPipelineMarkdown(l, {
      generatedAt: "x",
      sinceIso: "y",
      dbPath: "/data/usage.db",
      configPath: null,
    });
    expect(configless).toContain("config **none** (no repo aliases)");
  });

  test("rows an older extractor wrote are CALLED OUT, not silently mixed in", () => {
    // `markers_version` was written by both sinks and read by nobody: a table
    // deliberately mixed at v2/v3/v4 rendered byte-identically to a rebuilt one.
    const l = ledger({
      merges: [merged(0, 10)],
      markersVersion: { events: 2, runs: 4, current: 4 },
    });
    const md = renderPipelineMarkdown(l, { generatedAt: "x", sinceIso: "y" });
    expect(md).toContain("**Marker versions:**");
    expect(md).toContain("pipeline_event at v2");
    expect(md).toContain('--force --rebuild');
    expect(md).not.toContain("review_run at v4");
    // ...and a ledger whose rows are all current says nothing at all.
    const current = ledger({
      merges: [merged(0, 10)],
      markersVersion: { events: 4, runs: 4, current: 4 },
    });
    expect(markersVersionCaveat(current.markersVersion)).toBeNull();
    expect(
      renderPipelineMarkdown(current, { generatedAt: "x", sinceIso: "y" }),
    ).not.toContain("Marker versions");
    // An empty table is not a stale one.
    expect(markersVersionCaveat({ events: null, runs: null, current: 4 })).toBeNull();
    expect(markersVersionCaveat(null)).toBeNull();
  });

  test("a malformed timestamp does not pass the window check", () => {
    // `Date.parse` returns NaN and every comparison against it is false —
    // including the rejection — so a bad gate used to associate and render
    // `NaN s`.
    const l = ledger({
      merges: [merged(0, 10)],
      gates: [ev("gate-review-floor", 0, { timestamp: "not-a-time" })],
    });
    expect(l.merges[0]!.gates["gate-review-floor"]).toBeUndefined();
    expect(renderPipelineMarkdown(l, { generatedAt: "x", sinceIso: "y" })).not.toContain("NaN");
  });

  test("a review that names a PR this session never merged attaches to nothing", () => {
    // The cross-repo #51 collision: a review of #51 used to fall back to the
    // nearest merge and clear the alarm on #52.
    const l = ledger({
      merges: [merged(0, 52)],
      reviews: [
        {
          toolUseId: "tu_r",
          sessionId: "s1",
          timestamp: at(-60),
          prNumber: 51,
          agentId: "ag1",
          findingsCount: 0,
          empirical: true,
          verdictQuote: "Verdict: clean",
          hasVerdict: true,
        },
      ],
    });
    expect(l.merges[0]!.reviewed).toBe(false);
    expect(l.merges[0]!.silentUnreviewed).toBe(true);
  });

  test("indexInSession counts the session, not the window", () => {
    // Measured: the same merge came out as the session's 6th under one --since
    // and its 4th under another, and the split check was scored against both.
    const full = {
      merges: [merged(0, 1), merged(600, 2), merged(1200, 3)],
      gates: [],
      reviewTyped: [],
      reviews: [],
      confirms: [],
      campaignSessions: new Set<string>(),
    };
    const wide = buildPipelineLedger(full);
    const narrow = buildPipelineLedger({ ...full, sinceIso: at(900) });
    expect(wide.merges.map((m) => m.indexInSession).sort()).toEqual([1, 2, 3]);
    expect(narrow.merges).toHaveLength(1);
    expect(narrow.merges[0]!.indexInSession).toBe(3);
  });

  test("the split check is scored from the raw gate list, not from associations", () => {
    // A compliant three-merge session states the check once, near its 2nd merge.
    // Scored through the association it can be consumed by the 1st merge (which
    // was nearer) and the session then reads as a violation.
    const l = ledger({
      merges: [merged(0, 1), merged(60, 2), merged(1800, 3)],
      gates: [ev("gate-split-check", 30)],
    });
    expect(l.compliance.sessionsPast2ndPR).toBe(1);
    expect(l.compliance.sessionsWithSplitCheck).toBe(1);
  });

  test("a campaign session's ad-hoc merges are not stamped campaign", () => {
    // The marker is primary PER MERGE once the session has any: a campaign that
    // ran in the morning must not stamp the afternoon's unrelated merge.
    const l = ledger({
      merges: [merged(0, 1), merged(20_000, 2)],
      gates: [ev("gate-campaign", -20, { prNumber: 1, quote: "campaign gate PR 1/2: reviewed" })],
      campaignSessions: new Set(["s1"]),
    });
    const byPr = new Map(l.merges.map((m) => [m.prNumber, m]));
    expect(byPr.get(1)!.mode).toBe("campaign");
    expect(byPr.get(2)!.mode).toBe("ad-hoc");
  });

  test("`PR 3 of 6` states a campaign total too", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      gates: [ev("gate-campaign", -5, { prNumber: 3, quote: "Campaign gate PR 3 of 6: reviewed" })],
    });
    expect(l.campaigns[0]!.campaignTotal).toBe(6);
  });
});

describe("the shared since parser", () => {
  test("a bare YYYY-MM-DD is the start of that local day", () => {
    const iso = parsePipelineSince("2026-08-05", 0);
    expect(new Date(iso).getFullYear()).toBe(2026);
    expect(new Date(iso).getHours()).toBe(0);
  });

  test("a rolled-over date is rejected rather than moved", () => {
    // `new Date(2026, 98, 99)` lands in 2034 without complaining.
    expect(() => parsePipelineSince("2026-99-99", 0)).toThrow(/not a real date/);
    expect(() => parsePipelineSince("2026-02-30", 0)).toThrow(/not a real date/);
  });

  test("an empty or unparseable value is rejected", () => {
    expect(() => parsePipelineSince("", 0)).toThrow(/empty/);
    expect(() => parsePipelineSince("last tuesday", 0)).toThrow(/not a date/);
  });

  test("undefined means the default window", () => {
    const iso = parsePipelineSince(undefined, Date.parse("2026-08-07T00:00:00Z"));
    expect(iso).toBe("2026-07-24T00:00:00.000Z");
  });

  test("an expanded-year instant comes back STRING-SORTABLE", () => {
    // Everything downstream of this parser compares the value it returns as a
    // STRING against 4-digit-year timestamps: SQLite's `timestamp >= ?` in
    // `pipelineLedgerInput`, the rollup's plan filter, the route's own floor. ISO
    // 8601's expanded-year form starts with `+`, which sorts BELOW every digit,
    // so `+275760-09-13` — the largest instant JavaScript has — read as OLDER
    // than every row in the database and the narrowest window there is returned
    // the whole corpus at all three layers.
    const iso = parsePipelineSince("+275760-09-13", 0);
    expect(iso).toBe("9999-12-31T23:59:59.999Z");
    expect(iso > "2026-08-14T00:00:00.000Z").toBe(true);
    // The clamp is a CEILING on the representation, not on the window: an
    // ordinary instant is untouched, to the millisecond.
    expect(parsePipelineSince("2026-08-14T09:41:02.123Z", 0)).toBe("2026-08-14T09:41:02.123Z");
    // The other end needs nothing: a negative year sorts below every row, which
    // is what "older than everything" should do, and both routes clamp it to
    // their floor anyway.
    expect(parsePipelineSince("-000900-01-01T00:00:00Z", 0)).toBe("-000900-01-01T00:00:00.000Z");
  });
});

describe("markdown report", () => {
  test("renders the counts, the deltas and the quote that justified each gate", () => {
    const l = ledger({
      merges: [merged(0, 42)],
      gates: [ev("gate-review-floor", -27, { quote: "Review floor: satisfied — code-reviewer" })],
      reviews: [
        {
          toolUseId: "tu",
          sessionId: "s1",
          timestamp: at(-900),
          prNumber: 42,
          agentId: "ag",
          findingsCount: 2,
          empirical: true,
          verdictQuote: "Verdict: 2 findings",
          hasVerdict: true,
        },
      ],
      sessionTitles: new Map([["s1", "a fixture session"]]),
    });
    const md = renderPipelineMarkdown(l, {
      generatedAt: "2026-08-06T13:00:00.000Z",
      sinceIso: "2026-08-01",
      refresh: { ranAt: "2026-08-06T12:59:00.000Z", caveat: "no fetch", lines: ["`/repo` — 1"] },
    });
    expect(md).toContain("| Merges in window | 1 |");
    expect(md).toContain("| #42 | merged |");
    expect(md).toContain("yes (-27s)");
    expect(md).toContain("1 verdict, empirical");
    expect(md).toContain("Review floor: satisfied — code-reviewer");
    expect(md).toContain("no fetch");
    // A pipe inside a quote must not break the table it lands in.
    const piped = ledger({
      merges: [merged(0, 1)],
      gates: [ev("gate-review-floor", -1, { quote: "a | b" })],
    });
    // NOT escaped: the quotes render as list items, not table cells, and `\\|`
    // there is two literal characters.
    expect(
      renderPipelineMarkdown(piped, { generatedAt: "x", sinceIso: "y" }),
    ).toContain("`gate-review-floor` -1s: a | b");
  });
});

describe("the SQL half: views and pipelineLedgerInput", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-usage-ledger-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** A bare store at `path` — the view-rebuild test needs its own file. */
  const seed0 = (path: string) => new SqliteStore(path, { host: "mini" });

  /** A store seeded with two sessions: one that merged, one that only talked. */
  function seed(): SqliteStore {
    const store = new SqliteStore(join(dir, "t.db"), { host: "mini" });
    const base = {
      host: "mini",
      seq: 0,
      project: "/repo",
      prNumber: null as number | null,
      repo: "/repo",
      markersVersion: 2,
    };
    // The session that merged.
    store.upsertPipelineEvent({
      ...base,
      sessionId: "s_merge",
      uuid: "m1",
      toolUseId: "tu1",
      timestamp: at(0),
      kind: "merge-cmd",
      prNumber: 42,
      quote: "gh pr merge 42",
    });
    store.upsertPipelineEvent({
      ...base,
      sessionId: "s_merge",
      uuid: "m2",
      toolUseId: "tu1",
      timestamp: at(5),
      kind: "merge-ok",
      prNumber: 42,
      quote: "c0ffee (#42)",
    });
    store.upsertPipelineEvent({
      ...base,
      sessionId: "s_merge",
      uuid: "g1",
      toolUseId: "",
      timestamp: at(-20),
      kind: "gate-review-floor",
      quote: "Review floor: satisfied",
    });
    // The session that only TALKED about the rules — noise defense 1.
    store.upsertPipelineEvent({
      ...base,
      sessionId: "s_talk",
      uuid: "g2",
      toolUseId: "",
      timestamp: at(10),
      kind: "gate-review-floor",
      quote: "Review floor: this is a paragraph about the rule",
    });
    return store;
  }

  test("pipeline_gate_event hides gates from sessions that merged nothing", () => {
    const store = seed();
    const rows = store.db
      .query("SELECT session_id FROM pipeline_gate_event ORDER BY session_id")
      .all() as { session_id: string }[];
    expect(rows.map((r) => r.session_id)).toEqual(["s_merge"]);
    store.close();
  });

  test("pipeline_merge_event carries the tool_use_id-matched merge-ok", () => {
    const store = seed();
    const rows = store.db
      .query("SELECT pr_number, merge_ok FROM pipeline_merge_event")
      .all() as { pr_number: number; merge_ok: number }[];
    expect(rows).toEqual([{ pr_number: 42, merge_ok: 1 }]);
    store.close();
  });

  test("an empty tool_use_id never matches another prose event's empty one", () => {
    // Both prose kinds store "" for tool_use_id, so an unqualified join on that
    // column would confirm every composition that shared a session with a gate.
    const store = seed();
    store.upsertPipelineEvent({
      host: "mini",
      sessionId: "s_merge",
      uuid: "sq",
      toolUseId: "",
      seq: 0,
      timestamp: at(30),
      project: "/repo",
      kind: "squash-composed",
      prNumber: 43,
      repo: "/repo",
      quote: "Something (#43)",
      markersVersion: 2,
    });
    const row = store.db
      .query("SELECT merge_ok FROM pipeline_merge_event WHERE pr_number = 43")
      .get() as { merge_ok: number };
    expect(row.merge_ok).toBe(0);
    store.close();
  });

  test("pipelineLedgerInput feeds a ledger that sees the merge and its gate", () => {
    const store = seed();
    const l = buildPipelineLedger(store.pipelineLedgerInput(at(-3600)));
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.prNumber).toBe(42);
    expect(l.merges[0]!.state).toBe("merged");
    expect(l.merges[0]!.gates["gate-review-floor"]?.deltaSec).toBe(-20);
    expect(l.compliance.silentUnreviewed).toBe(0);
    store.close();
  });

  test("both sinks stamp their extractor version, and the ledger reads it", () => {
    // The stamp was write-only on `pipeline_event` and absent from `review_run`,
    // so a database half-extracted by an older rule set could not be told from a
    // rebuilt one on either table. The seed writes v2 events.
    const store = seed();
    store.upsertReviewRun({
      agentId: "ag1",
      host: "mini",
      sessionId: "s_merge",
      timestamp: at(-30),
      findingsCount: 0,
      empirical: true,
      verdictQuote: "Verdict: no findings",
      markersVersion: 3,
    });
    expect(
      store.db.query("SELECT markers_version FROM review_run WHERE agent_id = 'ag1'").get(),
    ).toEqual({ markers_version: 3 });

    const input = store.pipelineLedgerInput(at(-3600));
    expect(input.markersVersion).toEqual({
      events: 2,
      runs: 3,
      current: PIPELINE_MARKERS_VERSION,
    });
    const caveat = markersVersionCaveat(buildPipelineLedger(input).markersVersion);
    expect(caveat).toContain("pipeline_event at v2");
    expect(caveat).toContain("review_run at v3");
    store.close();
  });

  test("a campaign-skill event makes the session a campaign, with no skill tag", () => {
    // The half the `message_tags` query cannot see: a TYPED `/fable-orchestrate`
    // tags nothing (its user entry has no usage row to tag), so 6 of the audit
    // window's 21 campaign sessions — 55a78b33 among them, three muninn PRs —
    // reported as ad-hoc. This seeded store has no `message_tags` row at all.
    const store = seed();
    expect(buildPipelineLedger(store.pipelineLedgerInput(at(-3600))).merges[0]!.mode).toBe(
      "ad-hoc",
    );
    store.upsertPipelineEvent({
      host: "mini",
      sessionId: "s_merge",
      uuid: "cs1",
      toolUseId: "",
      seq: 0,
      timestamp: at(-1800),
      project: "/repo",
      kind: "campaign-skill",
      prNumber: null,
      repo: null,
      quote: "<command-name>/fable-orchestrate</command-name>",
      markersVersion: 4,
    });
    const l = buildPipelineLedger(store.pipelineLedgerInput(at(-3600)));
    expect(l.merges[0]!.mode).toBe("campaign");
    expect(l.campaigns).toHaveLength(1);
    store.close();
  });

  test("pipelineRepoKeys names the repos a confirm refresh would scrape", () => {
    const store = seed();
    expect(store.pipelineRepoKeys(at(-3600))).toEqual(["/repo"]);
    store.close();
  });

  test("the two pipeline views are REBUILT on open, not left as they were", () => {
    // `CREATE VIEW IF NOT EXISTS` never updates an existing database: probed on
    // a stubbed view, the stub survived a close and re-open. These two are
    // derived and still being calibrated, so a shipped change to their SQL has
    // to reach deployed databases without a migration number per revision.
    const path = join(dir, "views.db");
    const first = seed0(path);
    first.db.exec("DROP VIEW pipeline_merge_event");
    first.db.exec("CREATE VIEW pipeline_merge_event AS SELECT 1 AS host");
    first.close();
    const again = new SqliteStore(path, { host: "mini" });
    const cols = (again.db.query("PRAGMA table_info(pipeline_merge_event)").all() as {
      name: string;
    }[]).map((c) => c.name);
    expect(cols).toContain("merge_ok");
    expect(cols).toContain("pr_number");
    again.close();
  });

  test("a review-typed event reaches the ledger through the session read", () => {
    const store = seed();
    store.upsertPipelineEvent({
      host: "mini",
      sessionId: "s_merge",
      uuid: "rt",
      toolUseId: "",
      seq: 0,
      timestamp: at(-900),
      project: "/repo",
      kind: "review-typed",
      prNumber: null,
      repo: "/repo",
      quote: "/code-review medium",
      markersVersion: 3,
    });
    const l = buildPipelineLedger(store.pipelineLedgerInput(at(-3600)));
    expect(l.merges[0]!.review.typed).toBe(true);
    expect(l.merges[0]!.reviewed).toBe(true);
    store.close();
  });

  test("merge_confirm upserts and the newest scrape wins", () => {
    const store = seed();
    store.upsertMergeConfirm({
      project: "/repo",
      prNumber: 42,
      sha: "old",
      subject: "s (#42)",
      confirmedAt: at(0),
    });
    store.upsertMergeConfirm({
      project: "/repo",
      prNumber: 42,
      sha: "new",
      subject: "s2 (#42)",
      confirmedAt: at(60),
    });
    expect(store.db.query("SELECT sha FROM merge_confirm").all()).toEqual([{ sha: "new" }]);
    store.close();
  });
});

describe("merge confirmation from git", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-usage-confirm-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("a repo key that is an absolute checkout resolves to itself", () => {
    mkdirSync(join(dir, ".git"), { recursive: true });
    expect(resolveRepoPath(dir, undefined)).toBe(dir);
    // A worktree's `.git` is a FILE, and this repo's campaigns run out of them.
    const wt = join(dir, "wt");
    mkdirSync(wt);
    writeFileSync(join(wt, ".git"), "gitdir: /elsewhere\n");
    expect(resolveRepoPath(wt, undefined)).toBe(wt);
  });

  test("a prototype key is not a path", () => {
    // The config builds this map with a null prototype, but the function is
    // exported and takes a plain Record: on an object literal, `constructor`
    // resolves through Object.prototype to a function that then becomes a path.
    expect(resolveRepoPath("constructor", {})).toBeNull();
    expect(resolveRepoPath("toString", {})).toBeNull();
  });

  test("an owner/repo coordinate resolves only through the config", () => {
    expect(resolveRepoPath("acme-org/acme-platform-e2e", undefined)).toBeNull();
    expect(resolveRepoPath("acme-org/acme-platform-e2e", { "acme-org/acme-platform-e2e": "/x" })).toBe(
      "/x",
    );
    // A relative configured path is refused rather than resolved against a cwd
    // this process does not control.
    expect(resolveRepoPath("a/b", { "a/b": "relative/path" })).toBeNull();
  });

  test("a directory with no .git does not resolve", () => {
    expect(resolveRepoPath(dir, undefined)).toBeNull();
  });

  test("the git-log framing survives subjects with newlines and pipes", () => {
    const out = "sha1\x1fFirst (#1)\x1e\nsha2\x1fSecond | thing (#2)\x1e\n";
    expect(parseGitLog(out)).toEqual([
      { sha: "sha1", subject: "First (#1)" },
      { sha: "sha2", subject: "Second | thing (#2)" },
    ]);
  });

  test("only subjects ENDING in (#N) confirm, newest wins per PR", () => {
    const confirms = confirmationsFrom(
      "/repo",
      [
        { sha: "new", subject: "Newest (#7)" },
        { sha: "mid", subject: "a handoff quoting (#7) in the middle of a line" },
        { sha: "old", subject: "Older (#7)" },
        { sha: "x", subject: "no pr number here" },
      ],
      "2026-08-06T12:00:00.000Z",
    );
    expect(confirms).toEqual([
      {
        project: "/repo",
        prNumber: 7,
        sha: "new",
        subject: "Newest (#7)",
        confirmedAt: "2026-08-06T12:00:00.000Z",
      },
    ]);
  });

  test("an unresolvable repo is REPORTED, never silently skipped", async () => {
    const written: LedgerConfirm[] = [];
    const report = await new MergeConfirmRefresher(0).refresh({
      sink: { upsertMergeConfirm: (c) => written.push(c) },
      repos: ["acme-org/nope", join(dir, "not-a-checkout")],
      repoPaths: undefined,
      sinceIso: at(0),
      runGit: async () => ({ ok: true, out: "" }),
    });
    expect(report.repos.map((r) => r.skipped)).toEqual(["unresolved", "unresolved"]);
    expect(written).toEqual([]);
    expect(report.caveat).toMatch(/git fetch/);
  });

  test("a failing git log is a line in the report, not a thrown refresh", async () => {
    mkdirSync(join(dir, ".git"), { recursive: true });
    const report = await new MergeConfirmRefresher(0).refresh({
      sink: { upsertMergeConfirm: () => {} },
      repos: [dir],
      repoPaths: undefined,
      sinceIso: at(0),
      runGit: async () => ({ ok: false, out: "", error: "not a git repository" }),
    });
    expect(report.repos[0]!.skipped).toBe("git-failed");
    expect(report.repos[0]!.error).toBe("not a git repository");
  });

  test("a failing SINK is its own state, and keeps the rows that landed", async () => {
    // `refresh` promises a page load that it never throws, so a locked database
    // on the tenth row must keep the nine that landed and say how far it got.
    mkdirSync(join(dir, ".git"), { recursive: true });
    const written: LedgerConfirm[] = [];
    const report = await new MergeConfirmRefresher(0).refresh({
      sink: {
        upsertMergeConfirm: (c) => {
          if (written.length >= 1) throw new Error("database is locked");
          written.push(c);
        },
      },
      repos: [dir],
      repoPaths: undefined,
      sinceIso: at(0),
      runGit: async () => ({ ok: true, out: "a\x1fOne (#1)\x1e\nb\x1fTwo (#2)\x1e" }),
    });
    expect(report.repos[0]!.skipped).toBe("sink-failed");
    expect(report.repos[0]!.confirmed).toBe(1);
    expect(report.repos[0]!.error).toBe("database is locked");
    expect(written).toHaveLength(1);
  });

  test("a wholly failed run does not stamp the rate limit", async () => {
    // Nothing was scraped, so the next call must be allowed to try; stamping it
    // would leave the page with no confirmations for ten minutes because of a
    // transient error.
    mkdirSync(join(dir, ".git"), { recursive: true });
    const refresher = new MergeConfirmRefresher(60_000);
    let runs = 0;
    const base = {
      sink: { upsertMergeConfirm: () => {} },
      repoPaths: undefined,
      sinceIso: at(0),
      runGit: async () => {
        runs++;
        return { ok: true, out: "" };
      },
    };
    // A repo list that throws when iterated is the "outside a repo's own
    // scrape" failure the method-level catch exists for.
    const exploding = {
      [Symbol.iterator]() {
        throw new Error("repo list unavailable");
      },
    } as unknown as string[];
    const failed = await refresher.refresh({ ...base, repos: exploding });
    expect(failed.failed).toBe("repo list unavailable");
    expect(failed.throttled).toBeNull();
    // ...and the very next call still runs.
    expect((await refresher.refresh({ ...base, repos: [dir] })).throttled).toBeNull();
    expect(runs).toBe(1);
  });

  test("the git log is read along the DEFAULT BRANCH, not --all", async () => {
    // "Merged" means "on the branch the PR targeted". `--all` also sees a
    // squash-shaped subject cherry-picked onto a local branch and a stale
    // remote-tracking ref for a PR that was closed.
    expect(MERGE_CONFIRM_REFS).toContain("origin/main");
    expect(MERGE_CONFIRM_REFS as readonly string[]).not.toContain("--all");
  });

  test("the refresher rate-limits, and `force` bypasses the interval", async () => {
    mkdirSync(join(dir, ".git"), { recursive: true });
    let runs = 0;
    const refresher = new MergeConfirmRefresher(60_000);
    const opts = {
      sink: { upsertMergeConfirm: () => {} },
      repos: [dir],
      repoPaths: undefined,
      sinceIso: at(0),
      runGit: async () => {
        runs++;
        return { ok: true, out: "sha\x1fThing (#3)\x1e" };
      },
    };
    expect((await refresher.refresh(opts)).throttled).toBeNull();
    expect(runs).toBe(1);
    // A page load moments later must not shell out again.
    expect((await refresher.refresh(opts)).throttled).toBe("too-soon");
    expect(runs).toBe(1);
    expect((await refresher.refresh(opts, true)).throttled).toBeNull();
    expect(runs).toBe(2);
  });

  test("two concurrent refreshes do not both scrape", async () => {
    mkdirSync(join(dir, ".git"), { recursive: true });
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const refresher = new MergeConfirmRefresher(0);
    const opts = {
      sink: { upsertMergeConfirm: () => {} },
      repos: [dir],
      repoPaths: undefined,
      sinceIso: at(0),
      runGit: async () => {
        runs++;
        await gate;
        return { ok: true, out: "" };
      },
    };
    const first = refresher.refresh(opts);
    const second = await refresher.refresh(opts);
    expect(second.throttled).toBe("in-flight");
    release();
    expect((await first).throttled).toBeNull();
    expect(runs).toBe(1);
  });
});

describe("PR-scoped gate association", () => {
  test("the name RESCUES a merge the clock left uncovered", () => {
    // The rule, in one case: two merges, one gate, and the gate is inside the
    // window of neither. Without scoping both merges state nothing; with it the
    // one the gate NAMES gets it, at 4,000 s.
    const l = ledger({
      merges: [merged(0, 10), merged(60, 11)],
      gates: [
        ev("gate-review-floor", -4000, {
          quote: "**Review floor:** #11 reviewed by code-reviewer, incl. empirical",
        }),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(11).gates["gate-review-floor"]!.deltaSec).toBe(-4060);
    expect(by(10).gates["gate-review-floor"]).toBeUndefined();
  });

  test("...and never OVERRIDES what the clock already placed", () => {
    // The order is the whole design and it was the other way round first. Here a
    // session states the floor NOT met while naming its PR, then corrects itself
    // 492 s later WITHOUT repeating the number — which is the corpus habit, and
    // why name-before-clock moved 5 real rows onto superseded text (huginn#106,
    // meadow#157 twice, huginn#120, claude-usage#153). The clock takes the
    // nearer, later statement and the named one does not displace it.
    const l = ledger({
      merges: [merged(1500, 106)],
      gates: [
        ev("gate-review-floor", 41, { quote: "**Review floor: NOT met.** #106 has had no real review" }),
        ev("gate-review-floor", 533, { quote: "**Review floor: NOW MET** — reviewed by the code-reviewer agent" }),
      ],
    });
    expect(l.merges[0]!.gates["gate-review-floor"]!.quote).toContain("NOW MET");
    expect(l.merges[0]!.gates["gate-review-floor"]!.deltaSec).toBe(-967);
  });

  test("...so the rescue cannot strand a neighbour, even when it fires", () => {
    // Name-first removed the row it claimed from the clock's assignment, and an
    // unnamed gate that was the only candidate for a NEIGHBOURING merge could
    // then fall out of that merge's window. The order is what retires that, and
    // this case only demonstrates it if the rescue actually RUNS: the named gate
    // is out of window for both merges, so the clock places the unnamed one on
    // #11 and only then does the rescue fill #10. Both gated, one event each.
    const l = ledger({
      merges: [merged(0, 10), merged(1500, 11)],
      gates: [
        ev("gate-review-floor", 1450, { quote: "**Review floor:** reviewed by code-reviewer" }),
        ev("gate-review-floor", -4000, { quote: "**Review floor:** #10 reviewed, incl. empirical" }),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(11).gates["gate-review-floor"]!.quote).not.toContain("#10");
    expect(by(10).gates["gate-review-floor"]!.deltaSec).toBe(-4000);
    expect(l.merges.every((m) => !m.silentUnreviewed)).toBe(true);
  });

  test("the rescue weighs distance the way the clock does, and is replay-stable", () => {
    // Three claims the comments make and nothing pinned: the after-penalty
    // applies inside the rescue too, an untimed candidate sorts LAST, and the
    // tie-break is a total order so a replayed scan cannot pick differently.
    //
    // AFTER-PENALTY: the +1,500 s candidate is 1,500 s away and the -2,000 s one
    // is 2,000 s away, so plain distance would take the later one — weighted, it
    // costs 3,000 against 2,000 and the EARLIER one wins.
    const weighted = ledger({
      merges: [merged(0, 10)],
      gates: [
        ev("gate-review-floor", -2000, { quote: "**Review floor:** #10 reviewed before" }),
        ev("gate-review-floor", 1500, { quote: "**Review floor:** #10 reviewed after" }),
      ],
    });
    expect(weighted.merges[0]!.gates["gate-review-floor"]!.deltaSec).toBe(-2000);

    // UNTIMED SORTS LAST: a candidate whose timestamp will not parse cannot be
    // shown to be nearer, so a real one at 4,000 s beats it — and it is reported
    // as a 0 distance rather than as `NaN s` when it is the only candidate.
    const untimed = ledger({
      merges: [merged(0, 10)],
      gates: [
        ev("gate-review-floor", 0, { timestamp: "not-a-date", quote: "**Review floor:** #10 reviewed, no clock" }),
        ev("gate-review-floor", -4000, { quote: "**Review floor:** #10 reviewed, timed" }),
      ],
    });
    expect(untimed.merges[0]!.gates["gate-review-floor"]!.quote).toContain("timed");
    const alone = ledger({
      merges: [merged(0, 10)],
      gates: [ev("gate-review-floor", 0, { timestamp: "not-a-date", quote: "**Review floor:** #10 reviewed, no clock" })],
    });
    expect(alone.merges[0]!.gates["gate-review-floor"]!.deltaSec).toBe(0);

    // REPLAY-STABLE: two candidates at the same instant and the same cost, so
    // only the uuid/seq chain can separate them. Built in both input orders —
    // the answer must not depend on which the store handed over first.
    const tied = (flip: boolean) => {
      const a = ev("gate-review-floor", -4000, { uuid: "u-aaa", quote: "**Review floor:** #10 reviewed — A" });
      const b = ev("gate-review-floor", -4000, { uuid: "u-bbb", quote: "**Review floor:** #10 reviewed — B" });
      return ledger({ merges: [merged(0, 10)], gates: flip ? [b, a] : [a, b] }).merges[0]!.gates[
        "gate-review-floor"
      ]!.quote;
    };
    expect(tied(false)).toBe(tied(true));
    expect(tied(false)).toContain("— A");
  });

  test("the NEAREST of two NAMED gates wins the rescue", () => {
    // Inside the rescue the clock still breaks ties, for the same reason: a
    // session that names the same PR twice has superseded the first statement.
    // Both are outside the window here, so only the rescue can place one.
    const l = ledger({
      merges: [merged(5000, 106)],
      gates: [
        ev("gate-review-floor", 41, { quote: "**Review floor: NOT met.** #106 has had no real review" }),
        ev("gate-review-floor", 533, { quote: "**Review floor: NOW MET** — #106 reviewed by the agent" }),
      ],
    });
    expect(l.merges[0]!.gates["gate-review-floor"]!.quote).toContain("NOW MET");
    expect(l.merges[0]!.gates["gate-review-floor"]!.deltaSec).toBe(-4467);
  });

  test("a quote at the byte cap cannot claim a sole name", () => {
    // The stored quote is a head-capped PREFIX with no marker, so a long line
    // whose second `#N` fell past the cut reads as naming one PR. Declining is
    // free: the event still goes to pass 2, where it was before this rule.
    const long = `**Review floor:** #10 reviewed. ${"filler ".repeat(80)}`.slice(0, 512);
    expect(Buffer.byteLength(long, "utf8")).toBe(512);
    expect(soleNamedPr(long)).toBeNull();
    const l = ledger({
      merges: [merged(0, 10)],
      gates: [ev("gate-review-floor", -4000, { quote: long })],
    });
    expect(l.merges[0]!.gates["gate-review-floor"]).toBeUndefined();
  });

  test("an ORDINAL `#N` is not a PR number", () => {
    // `applies round 3's own finding #1 verbatim` (muninn#434's floor line) read
    // as naming muninn#1 — harmless only because that session merged nothing
    // numbered 1. In a repo whose PRs are #1 and #2 it hands #2's floor line to
    // #1 at any distance. 1 of the corpus's 88 sole-named quotes; the other 87
    // survive the guard.
    expect(soleNamedPr("(13199c1) applies round 3's own finding #1 verbatim")).toBeNull();
    expect(soleNamedPr("fixed in review round #2 and re-run")).toBeNull();
    expect(soleNamedPr("**Review floor:** #435 has had four rounds")).toBe(435);
    expect(soleNamedPr("- **Review floor:** PR #313's own body says so")).toBe(313);
  });

  test("a gate naming TWO PRs scopes to neither — it falls back to the clock", () => {
    // The fail-OPEN guard, and the shape that makes it necessary: a closing gate
    // enumerating a campaign's merges names all of them and is the gate for none
    // of them in particular. Handing it to one arbitrarily would clear the alarm
    // on a merge nobody stated a gate for, so several-means-null and pass 2 —
    // which is window-bounded — decides. Here the nearest merge takes it.
    const l = ledger({
      merges: [merged(0, 10), merged(60, 11)],
      gates: [ev("gate-closing", 30, { quote: "Closing gate: #10 and #11 both reviewed by opus-finder fan-outs." })],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(!!by(10).gates["gate-closing"]).not.toBe(!!by(11).gates["gate-closing"]);
    expect(by(10).gates["gate-closing"]?.deltaSec ?? by(11).gates["gate-closing"]!.deltaSec).toBe(
      -30,
    );
  });

  test("a gate naming a PR this session never merged scopes to nothing", () => {
    // The other half of the same rule, and the same one the REVIEW join makes:
    // a name that matches no merge is not a licence to take the nearest one.
    // Here the number is unknown, so only the clock can place it — and it is
    // outside the window, so nothing does.
    const l = ledger({
      merges: [merged(0, 10)],
      gates: [
        ev("gate-review-floor", -4000, {
          quote: "**Review floor:** #99 reviewed by code-reviewer, incl. empirical",
        }),
      ],
    });
    expect(l.merges[0]!.gates["gate-review-floor"]).toBeUndefined();
    expect(l.merges[0]!.silentUnreviewed).toBe(true);
  });

  test("TWO REPOS, one PR number, one session: the rescue refuses", () => {
    // `soleNamedPr` finding one number is not enough — the number has to identify
    // one MERGE, and `(#N)` is minted per repo and reused forever. A real shape
    // here: session f04e659e merged muninn#408 and mimir#1. The gate is placed
    // OUT of the window on purpose, so the clock cannot cover either merge and
    // the rescue is the only rule that could — and it declines, leaving both
    // merges stating nothing rather than clearing one alarm by array order.
    const l = ledger({
      merges: [
        merged(0, 1, { repo: "/repo", project: "/repo" }),
        merged(60, 1, { repo: "/mimir", project: "/mimir", uuid: "u-mimir" }),
      ],
      gates: [
        ev("gate-review-floor", -4000, {
          quote: "**Review floor:** #1 reviewed, incl. empirical",
        }),
      ],
    });
    expect(l.merges.filter((m) => m.gates["gate-review-floor"])).toHaveLength(0);
    expect(l.merges.every((m) => m.silentUnreviewed)).toBe(true);
  });

  test("one gate event is taken by AT MOST ONE merge", () => {
    // The invariant this module's header and `docs/api.md` both state, and the
    // rescue has its own way of breaking it: without the `takenEvent` check an
    // event the clock already placed is a candidate again, and the SAME quote
    // lands on two rows with two different distances — clearing an alarm on a
    // merge nobody stated a gate for. Two merges, one gate naming the further:
    // the clock gives it to #10, and #11 must not also receive it.
    const l = ledger({
      merges: [merged(0, 10), merged(1500, 11)],
      gates: [
        ev("gate-review-floor", 30, {
          quote: "**Review floor:** #11 reviewed by code-reviewer, incl. empirical",
        }),
      ],
    });
    expect(l.merges.filter((m) => m.gates["gate-review-floor"])).toHaveLength(1);
    expect(l.merges.find((m) => m.prNumber === 10)!.gates["gate-review-floor"]).toBeTruthy();
    expect(l.merges.find((m) => m.prNumber === 11)!.gates["gate-review-floor"]).toBeUndefined();
  });

  test("`soleNamedPr` reads a `#N` and refuses everything shaped like one", () => {
    expect(soleNamedPr("**Review floor:** review skipped — #438 is config-only")).toBe(438);
    expect(soleNamedPr("Closing gate: PR 2/4 — muninn #468 reviewed by 3 finders")).toBe(468);
    expect(soleNamedPr("Closing gate: #10, #11 and #12 all landed")).toBeNull();
    expect(soleNamedPr("**Review floor:** reviewed by code-reviewer")).toBeNull();
    // Not a PR number: a colour, a heading marker, and an id too long to be one.
    expect(soleNamedPr("the accent is #438abc")).toBeNull();
    expect(soleNamedPr("## 438 findings")).toBeNull();
    expect(soleNamedPr("run #123456789")).toBeNull();
  });
});

describe("the gated verdict (R7-4)", () => {
  const campaign = { campaignSessions: new Set(["s1"]) };

  test("(a) an associated per-merge gate line gates the merge", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      gates: [ev("gate-review-floor", -30, { quote: "**Review floor:** reviewed by code-reviewer, incl. empirical" })],
    });
    expect(l.merges[0]!.gatedBy).toBe("gate");
    expect(l.compliance.gatedMerges).toBe(1);
  });

  test("(b) a single-PR campaign session's CLOSING gate gates its one merge", () => {
    // The PR-per-session form, and the shape `fdbdcf30` (muninn #468) invented:
    // one session, one merge, all three gates said once as a closing gate. The
    // per-merge phrase is absent and the merge is nonetheless gated — that is the
    // whole of R7-4, and why `campaignGateStated` scored 6 of 43 while
    // adjudication found the content present.
    const l = ledger({
      ...campaign,
      merges: [merged(0, 468)],
      gates: [
        ev("gate-closing", -20, {
          quote:
            "Closing gate (campaign session): PR 2/4 — muninn #468 — reviewed by 3-angle " +
            "opus-finder fan-out, empirical pass on each; CI paused — review was the only gate.",
        }),
      ],
    });
    expect(l.merges[0]!.mode).toBe("campaign");
    expect(l.merges[0]!.gatedBy).toBe("closing-single");
    expect(l.compliance.gatedMerges).toBe(1);
    // ...and it SUPPRESSES THE ALARM, which is the half that makes this a fix
    // rather than a metric. The sanctioned line states the mechanism inside
    // itself; without this the mandated PR-per-session shape reads `gated: true`
    // and `silentUnreviewed: true` at once, and the page prints "Gated 1/1"
    // beside "Silently unreviewed 1" while painting that row `--danger`. That is
    // the R7-3b defect class over again — a compliant statement scored as
    // silence — on the shape claude-skills now mandates.
    expect(l.merges[0]!.floorStatedBy).toBe("closing");
    expect(l.merges[0]!.silentUnreviewed).toBe(false);
    expect(l.compliance.silentUnreviewed).toBe(0);
    expect(l.compliance.reviewFloorStated).toBe(1);
    // Still UNREVIEWED, and it must be: no verdict landed and no /code-review was
    // typed. A stated mechanism is a decision, never the evidence of a review.
    expect(l.merges[0]!.unreviewed).toBe(true);
    expect(l.merges[0]!.reviewed).toBe(false);
    // ...and the per-merge counter is UNMOVED. It is the historical series the
    // round-5..7 audits are compared on, so R7-4 is a fourth number beside it.
    expect(l.compliance.campaignGateStated).toBe(0);
  });

  test("...but NOT when the session merged twice", () => {
    // One closing gate cannot say which of two merges it is for, so it counts
    // for neither. The gate still ASSOCIATES to one of them by the clock — that
    // is pass 2 doing its job — and neither merge is `closing-single`.
    const l = ledger({
      ...campaign,
      merges: [merged(0, 468), merged(60, 469)],
      gates: [ev("gate-closing", 30, { quote: "Closing gate: both PRs reviewed by fan-outs." })],
    });
    expect(l.merges.map((m) => m.gatedBy)).toEqual([null, null]);
    expect(l.compliance.gatedMerges).toBe(0);
    // ...and neither one's alarm is suppressed either: the narrow conditions
    // guard `floorStatedBy` and `gatedBy` together, so widening one cannot
    // quietly widen the other.
    expect(l.merges.map((m) => m.floorStatedBy)).toEqual([null, null]);
    expect(l.compliance.silentUnreviewed).toBe(2);
  });

  test("...and NOT for an ad-hoc session", () => {
    // `closing-single` is a rule about the CAMPAIGN form. An ad-hoc session's
    // closing gate is not the sanctioned combined line and does not stand in for
    // the review floor.
    const l = ledger({
      merges: [merged(0, 468)],
      gates: [ev("gate-closing", -20, { quote: "Closing gate: done for the day." })],
    });
    expect(l.merges[0]!.mode).toBe("ad-hoc");
    expect(l.merges[0]!.gatedBy).toBeNull();
    expect(l.merges[0]!.floorStatedBy).toBeNull();
    expect(l.merges[0]!.silentUnreviewed).toBe(true);
  });

  test("(c) a stated triviality gates the merge", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      gates: [ev("triviality", -30, { quote: "review skipped: docs-only" })],
    });
    expect(l.merges[0]!.gatedBy).toBe("triviality");
    expect(l.merges[0]!.gated).toBe(true);
  });

  test("a ceremony check is NOT a gate, and a bare merge is not gated", () => {
    // `ceremony-check` is a CHANGE-SIZE decision and says nothing about whether
    // this merge was gated — the same reason it is a separate marker kind.
    const l = ledger({
      merges: [merged(0, 10), merged(600, 11)],
      gates: [ev("ceremony-check", -30, { quote: "ceremony check: 11 lines of behavior — short path" })],
    });
    expect(l.merges.every((m) => m.gatedBy === null)).toBe(true);
    expect(l.compliance.gatedMerges).toBe(0);
  });

  test("gatedMerges is counted over LANDED merges only", () => {
    // Like every other review-side number in `complianceOf`: a composition
    // nobody confirmed is not an ungated merge, it is a merge the ledger cannot
    // say happened.
    const l = ledger({
      merges: [ev("merge-cmd", 0, { prNumber: 10 })],
      gates: [ev("gate-review-floor", -30, { quote: "**Review floor:** reviewed by code-reviewer" })],
    });
    expect(l.merges[0]!.state).toBe("merge-unconfirmed");
    expect(l.merges[0]!.gated).toBe(true);
    expect(l.compliance.landed).toBe(0);
    expect(l.compliance.gatedMerges).toBe(0);
  });
});

/**
 * THE R7-3b CASE, END TO END: the real bytes of session 7f6f07b1 (muninn #438,
 * 2026-08-14) through the live scanner, and out as the row the round-7 audit
 * found misreported. `pr438.jsonl` is three entries copied verbatim — the
 * assistant turn stating the floor and its exemption, the `gh pr merge 438` an
 * hour later, its tool_result — and, first, the 13:54:10 interim-status turn,
 * which is the one production actually associated and the reason this fixture
 * has four entries rather than three. That turn's full text is 1,894 bytes and
 * names SIX PR references (#437, #435, #431, #436 twice, #438); STORED it is
 * head-capped at 512 and only the `#438` survives the cut, so a sole-name rule
 * reading the stored quote calls a three-PR status line a statement about #438.
 * Both guards refuse it — the cap check outright, and the clock because the real
 * statement 18 s later is nearer — and a fixture without it would have pinned a
 * path production does not take.
 *
 * (`message` and `timestamp` are the transcript's own bytes; the CLI metadata
 * keys — `parentUuid`, `requestId`, `version`, `gitBranch`, `slug` and the rest
 * — are stripped, as in every fixture here.)
 *
 * The ledger reported this merge `silentUnreviewed`, the window's only one, and
 * it was a FALSE ALARM. Two suspects were named and only one of them is real:
 *
 * - NOT the phrase. `review skipped — …` uses an em dash where the corpus norm is
 *   a colon, and the em dash is `PHRASE_TAIL`'s own second alternative: the line
 *   mints `gate-review-floor` AND `triviality` under markers v7 unchanged, which
 *   the marker suite now pins beside this one.
 * - THE DISTANCE. The statement is 3,655 s before the merge, against a 1,200 s
 *   association window. Both events existed in the production table the whole
 *   time; nothing associated them, so the row had no gate and no exemption.
 *
 * Fixed by SCOPING and not by widening — see the two-pass comment in
 * `buildPipelineLedger`. The line names `#438` and nothing else, so it is that
 * merge's gate at any distance inside the session.
 */
describe("the #438 incident, scanned", () => {
  const muninn = "/Users/rune/source/private/muninn";
  const scan438 = <T>(use: (l: ReturnType<typeof buildPipelineLedger>) => T): T => {
    const dir = mkdtempSync(join(tmpdir(), "claude-usage-pr438-"));
    try {
      const store = new SqliteStore(join(dir, "p.db"), { host: "mini" });
      makeScanner(store, (p) => p === muninn).scan([
        { dir: join(import.meta.dir, "fixtures", "pipeline"), host: "mini" },
      ]);
      const out = use(buildPipelineLedger(store.pipelineLedgerInput("2026-08-14T00:00:00.000Z")));
      store.close();
      return out;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("the gate the session named #438 in reaches #438, an hour away", () => {
    const row = scan438((l) => l.merges.find((m) => m.prNumber === 438))!;
    expect(row).toBeTruthy();
    expect(row.repo).toBe(muninn);
    expect(row.state).toBe("merged");
    // THE FIX, in the direction the ledger must not be wrong in.
    expect(row.silentUnreviewed).toBe(false);
    expect(row.floorStatedBy).toBe("skip");
    // ...and BOTH kinds the line states are on the row, each carrying the real
    // distance rather than a fabricated one — the association was made on the
    // NAME, and the delta is reported so a reader can see it is outside the
    // window and disagree.
    for (const kind of ["gate-review-floor", "triviality"] as const) {
      expect(row.gates[kind]!.quote).toContain("review skipped — #438 is config-only");
      expect(row.gates[kind]!.deltaSec).toBe(-3655);
      expect(Math.abs(row.gates[kind]!.deltaSec)).toBeGreaterThan(PIPELINE_ASSOC_WINDOW_SEC);
    }
    // The split check in the same turn names NO PR ("1st PR of the session, ~2h
    // in"), so it has nothing to scope on and stays where pass 2 leaves it:
    // unassociated, 3,655 s out. Scoping adds a rule, it does not widen the
    // clock for lines that never named anything.
    expect(row.gates["gate-split-check"]).toBeUndefined();
  });

  test("...and the TRUNCATED three-PR turn beside it does not take the row", () => {
    const row = scan438((l) => l.merges.find((m) => m.prNumber === 438))!;
    // TWO honest statements about #438, 18 s apart, and the nearer one wins.
    // The 13:54:10 turn is an interim status whose #438 LINE is 603 bytes and
    // names that PR and no other — its five other references are on three other
    // lines a per-line quote could never reach. So what keeps it off the row is
    // the CLOCK, not the byte-cap guard, and an earlier version of this comment
    // said otherwise ("a three-PR line") by measuring the TURN instead of the
    // line. The cap guard refuses it too — its stored quote is 512 bytes — but
    // belt and braces is not the same claim as either brace being the reason.
    for (const kind of ["gate-review-floor", "triviality"] as const) {
      expect(row.gates[kind]!.quote).not.toContain("jarvis calendar creds");
      expect(row.gates[kind]!.deltaSec).toBe(-3655);
    }
    expect(soleNamedPr(row.gates["triviality"]!.quote)).toBe(438);
  });

  test("...and the merge counts as GATED, by its per-merge line", () => {
    // R7-4 over the same row: the floor line is an associated per-merge gate, so
    // this reads `gate` — the triviality shape is the fallback for a merge whose
    // only statement is the exemption.
    const l = scan438((x) => x);
    const row = l.merges.find((m) => m.prNumber === 438)!;
    expect(row.gated).toBe(true);
    expect(row.gatedBy).toBe("gate");
    expect(l.compliance.gatedMerges).toBe(1);
    expect(l.compliance.landed).toBe(1);
  });
});

/**
 * THE R6-3 CASE, END TO END: the real bytes of session ca087aa2 through the live
 * scanner into a real store, and out the other side as the ledger row the round-6
 * audit misread. Nothing here is constructed — `pr119.jsonl` is the compound
 * `gh pr create … && gh pr merge --squash --subject "… (#119)"`, its tool_result,
 * and the assistant turn 106 s later that states the exemption mid-sentence.
 *
 * Both halves had to land for the row to come out right: markers v6 gave the
 * merge its NUMBER (#148), and markers v7 gives the session its TRIVIALITY event
 * — without which this docs-only merge reported as `silentUnreviewed`, the one
 * direction this ledger must not be wrong in.
 */
describe("the #119 incident, scanned", () => {
  test("the merge row is exempt (floorStatedBy 'skip'), not silently unreviewed", () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-usage-pr119-"));
    try {
      const store = new SqliteStore(join(dir, "p.db"), { host: "mini" });
      makeScanner(store, (p) => p === "/Users/rune/source/private/claude-usage").scan([
        { dir: join(import.meta.dir, "fixtures", "pipeline"), host: "mini" },
      ]);
      const l = buildPipelineLedger(store.pipelineLedgerInput("2026-08-08T00:00:00.000Z"));
      // ONE row for the merge, wearing its own number — the fold that markers v6
      // bought (unnumbered, this merge rendered as two rows, the second a
      // phantom `composed-unconfirmed`).
      const rows = l.merges.filter((m) => m.prNumber === 119);
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.state).toBe("merged");
      expect(row.repo).toBe("/Users/rune/source/private/claude-usage");
      // THE FIX: the exemption is associated, so the row is a stated decision.
      expect(row.floorStatedBy).toBe("skip");
      expect(row.gates["triviality"]).toBeTruthy();
      expect(row.silentUnreviewed).toBe(false);
      // Counted over THIS session's rows, not over the window. The fixture tree
      // holds a second scanned incident (`pr438.jsonl`, the R7-3b case) whose
      // merge lands in this same walk, and a window-global count here would go
      // red for the other incident's reasons.
      expect(
        l.merges.filter((m) => m.sessionId === row.sessionId && m.silentUnreviewed),
      ).toEqual([]);
      // ...and the gate is the one the session really stated, 106 s after the
      // merge — inside the asymmetric after-window, which is why it associates.
      expect(row.gates["triviality"]!.quote).toContain("Gate: review skipped: docs-only");
      expect(row.gates["triviality"]!.deltaSec).toBe(106);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("one predicate for the floor, one gate for the percentages", () => {
  /**
   * A campaign session per `floorStatedBy` value, so the two counters that
   * answer "was the floor stated for this merge" are exercised on all five.
   *
   * WHAT THE AGREEMENT BELOW PINS IS THE NUMERATOR PREDICATE, not the population.
   * Every session here is a campaign session and every merge landed, so the two
   * surfaces are handed one identical population by construction and cannot
   * disagree about it — that half is true of the fixture, not of the code. On the
   * real corpus they do NOT share a population: `campaignCardsOf` counts every
   * merge of a campaign session including `merge-unconfirmed`, `complianceOf`
   * counts landed rows only, and on 2026-09-05 the 90-day window summed 37 across
   * the cards against 36 landed (8 of 124 cards hold a non-landed merge). That
   * split is pre-existing card semantics and out of this slice; what this fixture
   * isolates is the question both surfaces ask of a merge they DO share.
   */
  const everyFloorForm = () =>
    ledger({
      campaignSessions: new Set(["sFloor", "sCampaign", "sClosing", "sSkip", "sNull", "sPair"]),
      merges: [
        merged(0, 1, { sessionId: "sFloor" }),
        merged(100, 2, { sessionId: "sCampaign" }),
        merged(200, 3, { sessionId: "sClosing" }),
        merged(300, 4, { sessionId: "sSkip" }),
        merged(400, 5, { sessionId: "sNull" }),
        // TWO merges, so this session cannot reach `closing` (one closing gate
        // cannot say which merge it covers) and its card is not n/n either —
        // the shape the multi-merge campaign cards on the live dashboard have.
        merged(500, 6, { sessionId: "sPair" }),
        merged(600, 7, { sessionId: "sPair" }),
      ],
      gates: [
        ev("gate-review-floor", -30, { sessionId: "sFloor", quote: "Review floor: reviewed" }),
        ev("gate-campaign", 70, {
          sessionId: "sCampaign",
          prNumber: 2,
          quote: "campaign gate PR 2/5: reviewed by an opus-finder fan-out",
        }),
        ev("gate-closing", 170, {
          sessionId: "sClosing",
          quote:
            "Closing gate (campaign session): PR 2/4 — muninn #468 — reviewed by a fan-out.",
        }),
        ev("triviality", 270, { sessionId: "sSkip", quote: "review skipped: docs-only" }),
        ev("gate-review-floor", 470, { sessionId: "sPair", quote: "Review floor: reviewed" }),
      ],
    });

  test("the campaign card and the compliance count read the SAME floor predicate", () => {
    // THE DEFECT: the card counted `floor` and `campaign` and dropped `closing`,
    // while the window's numerator counted all three. A PR-per-session campaign —
    // the shape claude-skills now mandates — therefore read "Floor stated 0/1" on
    // its own card while the same merge sat inside the window's numerator. Two
    // numbers, one question. Measured 2026-09-05 on the default 14-day window: of
    // the 9 cards with a closing gate, 5 moved 0/1 -> 1/1, one is a stated
    // triviality (still 0/1, correctly) and three are multi-merge sessions that
    // stay 0/N because one closing gate cannot say which merge it covers.
    const l = everyFloorForm();
    // The fixture really does exercise every form; without this the agreement
    // below could hold over three values and nobody would know.
    expect([...l.merges].sort((a, b) => a.prNumber! - b.prNumber!).map((m) => m.floorStatedBy)).toEqual([
      "floor",
      "campaign",
      "closing",
      "skip",
      null,
      "floor",
      null,
    ]);
    const byId = new Map(l.campaigns.map((c) => [c.sessionId, c]));
    expect(byId.get("sFloor")!.reviewFloorStated).toBe(1);
    expect(byId.get("sCampaign")!.reviewFloorStated).toBe(1);
    // The one the copies disagreed about.
    expect(byId.get("sClosing")!.reviewFloorStated).toBe(1);
    // ...and `skip` is still its OWN bucket on both surfaces: a stated triviality
    // is the floor's exemption, not the floor being met, so folding it in would
    // make "floor stated" unable to tell a reviewed merge from one somebody
    // decided not to review.
    expect(byId.get("sSkip")!.reviewFloorStated).toBe(0);
    expect(byId.get("sNull")!.reviewFloorStated).toBe(0);
    expect(byId.get("sPair")!.reviewFloorStated).toBe(1);
    expect(byId.get("sPair")!.merges).toBe(2);
    // The absolute number, not only the agreement: two copies that BOTH dropped
    // `closing` would agree at 3 and this test would pass on a ledger that had
    // stopped counting the mandated PR-per-session form.
    expect(l.compliance.landed).toBe(7);
    expect(l.compliance.reviewFloorStated).toBe(4);
    expect(l.compliance.reviewFloorSkipped).toBe(1);
    // ...and THE AGREEMENT, over the same population.
    expect(l.campaigns.reduce((n, c) => n + c.reviewFloorStated, 0)).toBe(
      l.compliance.reviewFloorStated,
    );
    expect(l.campaigns.reduce((n, c) => n + c.merges, 0)).toBe(l.compliance.landed);
  });

  test("the CLI report prints no percentage the page's tiles refuse to divide", () => {
    // The markdown divided every compliance row by hand while `coverageBig`
    // refused two of those divisions on the page — so the report an audit round is
    // WRITTEN FROM said "campaign gate line 9%" and "Gated 59%" beside tiles
    // reading "3/33" and "56/94" (measured 2026-09-05, default 14-day window; the
    // campaign row's denominator is `campaignLanded`, never `landed`). Same
    // measure, same window, two answers.
    const l = everyFloorForm();
    const md = renderPipelineMarkdown(l, { generatedAt: at(0), sinceIso: at(-3600) });
    const rowOf = (label: string) =>
      md.split("\n").find((line) => line.startsWith(`| ${label}`))!;

    // (1) `gate-campaign` has NO measured precision population, so neither
    // surface may render it as a percentage, whatever the window is.
    const campaignRow = rowOf("Campaign gate line stated");
    expect(campaignRow).toContain("| 1 | 7 campaign | 1/7 |");
    expect(campaignRow).not.toContain("%");
    // (2) The R7-4 verdict folds two shapes resting on that same unmeasured kind.
    const gatedRow = rowOf("Gated (per-merge line");
    expect(gatedRow).toContain("| 5 | 7 landed | 5/7 |");
    expect(gatedRow).not.toContain("%");
    // (3) THE ALARM is a count on every surface: one silently unreviewed merge is
    // a finding and "28%" is not.
    const alarmRow = rowOf("**Silently unreviewed**");
    expect(alarmRow).toContain("| **2** | 7 landed | 2/7 |");
    expect(alarmRow).not.toContain("%");

    // ...and the gate is a GATE, not a blanket removal: the two kinds a precision
    // run was actually taken over still divide, on this surface as on the page.
    expect(rowOf("Review floor stated")).toContain("| 4 | 7 landed | 57% |");
    expect(rowOf("...or exempted")).toContain("| 1 | 7 landed | 14% |");
    // The state rows are not coverage over a gate kind at all and keep dividing.
    expect(rowOf("...landed (merge-ok")).toContain("| 7 | 7 | 100% |");
  });

  test("...and a window reaching past a phrase's standardization is a count too", () => {
    // The tiles' second condition, which the markdown never had: a denominator
    // partly made of merges that could not have obeyed the rule is not a
    // percentage. `renderTiles` computes exactly these two booleans from
    // `since`; the report now computes them from `sinceIso`.
    const l = everyFloorForm();
    const early = renderPipelineMarkdown(l, {
      generatedAt: at(0),
      sinceIso: "2026-07-01T00:00:00.000Z",
    });
    const splitRow = early.split("\n").find((x) => x.startsWith("| Split check stated"))!;
    expect(splitRow).toContain("| 0 | 1 sessions | 0/1 |");
    expect(splitRow).not.toContain("%");
    // ...and inside the window it divides again, so the count above is the
    // boundary talking and not a permanently disabled row.
    const late = renderPipelineMarkdown(l, {
      generatedAt: at(0),
      sinceIso: "2026-08-20T00:00:00.000Z",
    });
    expect(late.split("\n").find((x) => x.startsWith("| Split check stated"))!).toContain(
      "| 0 | 1 sessions | 0% |",
    );
  });

  test("the FLOOR rows honour the boundary the rows beside them honour", () => {
    // They passed `met` alone and no window term, so a `--since` reaching back past
    // the standardization day divided them anyway, over a denominator mostly made of
    // merges that could not have obeyed the rule — beside a split-check row that
    // degraded to a count on the very same window. One window, two rules about it.
    // (Measured 2026-09-05 on a COPY of the local corpus: at `--since 2026-06-07`
    // the floor row read "18%" and the exempted row "1%". Live numbers move with the
    // corpus, so the assertions below are on a fixture and not on them.)
    const l = everyFloorForm();
    const rowOf = (md: string, label: string) =>
      md.split("\n").find((line) => line.startsWith(`| ${label}`))!;

    const early = renderPipelineMarkdown(l, {
      generatedAt: at(0),
      sinceIso: "2026-07-01T00:00:00.000Z",
    });
    expect(rowOf(early, "Review floor stated")).toContain("| 4 | 7 landed | 4/7 |");
    expect(rowOf(early, "Review floor stated")).not.toContain("%");
    expect(rowOf(early, "...or exempted")).toContain("| 1 | 7 landed | 1/7 |");
    expect(rowOf(early, "...or exempted")).not.toContain("%");

    // ...and it is the WINDOW talking, not a permanently disabled row: inside the
    // boundary both divide again, over the same numbers.
    const inside = renderPipelineMarkdown(l, { generatedAt: at(0), sinceIso: at(-3600) });
    expect(rowOf(inside, "Review floor stated")).toContain("| 4 | 7 landed | 57% |");
    expect(rowOf(inside, "...or exempted")).toContain("| 1 | 7 landed | 14% |");

    // The boundary is the INSTANT, to the millisecond, and it is the floor's own
    // (`rules`) and not the campaign line's week-later one.
    const atInstant = renderPipelineMarkdown(l, {
      generatedAt: at(0),
      sinceIso: PIPELINE_RULES_STANDARDIZED,
    });
    expect(rowOf(atInstant, "Review floor stated")).toContain("| 4 | 7 landed | 57% |");
    const oneMsBefore = renderPipelineMarkdown(l, {
      generatedAt: at(0),
      sinceIso: new Date(Date.parse(PIPELINE_RULES_STANDARDIZED) - 1).toISOString(),
    });
    expect(rowOf(oneMsBefore, "Review floor stated")).toContain("| 4 | 7 landed | 4/7 |");
  });

  test("a window that degraded a row SAYS SO, as the tiles do under theirs", () => {
    // The tiles print "· no data before <date>" under a number the window
    // degraded. The report printed the bare count with no reason, which is the
    // same number without the sentence that makes it readable.
    const l = everyFloorForm();
    const rowOf = (md: string, label: string) =>
      md.split("\n").find((line) => line.startsWith(`| ${label}`))!;
    const early = renderPipelineMarkdown(l, {
      generatedAt: at(0),
      sinceIso: "2026-07-01T00:00:00.000Z",
    });
    // THE WHOLE SENTENCE, and ALL THREE ROWS `win.rules` gates — floor, its
    // exemption, and the split check. It named "the floor and split-check rows",
    // which is two of the three: `...or exempted (stated triviality)` degrades on
    // the same term and the reader was left to guess why.
    expect(early).toContain(
      `**No data, not 0%**: this window reaches back past ` +
        `${PIPELINE_RULES_STANDARDIZED_DATE}, the day those gate phrases were ` +
        `standardized — a count rather than a share on the review-floor row, the ` +
        `stated-triviality row and the split-check row.`,
    );

    // BETWEEN the two standardization boundaries there is NOTHING to caveat: the
    // three rows above divide again, and the campaign-gate row is a count for a
    // reason no window can lift (`gate-campaign` has no measured precision
    // population). Naming it here read as a promise that a later window would turn
    // it into a share.
    const between = renderPipelineMarkdown(l, { generatedAt: at(0), sinceIso: at(-3600) });
    expect(between).not.toContain("**No data, not 0%**");
    // ...on a window that IS past the campaign-phrase boundary, so the dropped
    // branch's own condition is live and the absence is not vacuous.
    expect(coverageWindowGates(at(-3600))).toEqual({ rules: true, campaignPhrase: false });
    // ...and the row it used to name is still a count there, which is the fact the
    // caveat was wrong about rather than a fact that went away.
    expect(rowOf(between, "Campaign gate line stated")).not.toContain("%");

    // ...and inside both there is nothing to caveat either.
    const late = renderPipelineMarkdown(l, {
      generatedAt: at(0),
      sinceIso: "2026-08-20T00:00:00.000Z",
    });
    expect(late).not.toContain("**No data, not 0%**");
  });

  test("an EMPTY population prints n/a on every count row, never 0/0", () => {
    // `0/0` is not a small number, it is a division nobody may make — and the
    // branch had no test at all: `coverageCount`'s `of > 0` could be widened to
    // `of >= 0` and the whole suite stayed green.
    expect(coverageCount(0, 0)).toBe("n/a");
    expect(coverageCount(0, 3)).toBe("0/3");
    expect(coverageCount(2, 7)).toBe("2/7");

    // ...and through the surface, since a helper can be right while its caller
    // never reaches it: a window with no merges at all.
    const md = renderPipelineMarkdown(ledger(), { generatedAt: at(0), sinceIso: at(-3600) });
    const rowOf = (label: string) => md.split("\n").find((line) => line.startsWith(`| ${label}`))!;
    expect(rowOf("Gated (per-merge line")).toContain("| 0 | 0 landed | n/a |");
    expect(rowOf("Gated (per-merge line")).not.toContain("0/0");
    expect(rowOf("**Silently unreviewed**")).toContain("| **0** | 0 landed | n/a |");
    expect(rowOf("**Silently unreviewed**")).not.toContain("0/0");
  });

  test("the two window boundaries open at their own instant, and separately", () => {
    // The report grew a private copy of the tiles' two booleans, and one of them
    // was UNOBSERVABLE through either surface: `campaignLineMeasurable` only ever
    // reaches `coverageBig` for `gate-campaign`, a kind no percentage is allowed
    // for anyway, so dropping the term or inverting the `>=` changed no rendered
    // byte. One shared helper, pinned directly, kills both mutations.
    const oneMsBefore = (iso: string) => new Date(Date.parse(iso) - 1).toISOString();

    // At the instant, not the day: Oslo midnight is 22:00Z the day before, and a
    // bare-date comparison drew this line two hours late once already (#118).
    expect(coverageWindowGates(PIPELINE_RULES_STANDARDIZED).rules).toBe(true);
    expect(coverageWindowGates(oneMsBefore(PIPELINE_RULES_STANDARDIZED)).rules).toBe(false);
    expect(coverageWindowGates(PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED).campaignPhrase).toBe(true);
    expect(
      coverageWindowGates(oneMsBefore(PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED)).campaignPhrase,
    ).toBe(false);

    // TWO boundaries a week apart, each read by its own rows — the whole object,
    // so a copy that answered one question twice cannot pass.
    expect(coverageWindowGates(PIPELINE_RULES_STANDARDIZED)).toEqual({
      rules: true,
      campaignPhrase: false,
    });
    expect(coverageWindowGates(oneMsBefore(PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED))).toEqual({
      rules: true,
      campaignPhrase: false,
    });
    expect(coverageWindowGates(PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED)).toEqual({
      rules: true,
      campaignPhrase: true,
    });
    expect(coverageWindowGates(oneMsBefore(PIPELINE_RULES_STANDARDIZED))).toEqual({
      rules: false,
      campaignPhrase: false,
    });
  });
});
