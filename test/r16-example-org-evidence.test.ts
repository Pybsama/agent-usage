/**
 * Markers v36, round-16 R16-2 (ruling D2): example-org UI merges keep their
 * evidence. A `printf`/`echo` piped into the clipboard composes a squash
 * message; review launches that reach no row go to the `landed-unledgered` row
 * of the PR they target, loaded from any session; and a closing gate on the
 * merge command of the one PR it names states that PR's floor.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildPipelineLedger,
  repoAliasMap,
  type LedgerEvent,
  type LedgerExportedMerge,
  type LedgerInput,
  type LedgerReview,
} from "../src/pipeline-ledger";
import {
  newPipelineScanState,
  pipelineEventsFromEntry,
  PIPELINE_MARKERS_VERSION,
  type PipelineEvent,
} from "../src/pipeline-markers";
import { SqliteStore } from "../src/store";

test("markers v36", () => {
  expect(PIPELINE_MARKERS_VERSION).toBe(36);
});

// ---------------------------------------------------------------------------
// (a) the printed compose
// ---------------------------------------------------------------------------

describe("a printf or echo piped into the clipboard composes a squash message", () => {
  const ctx = { sourceFile: "f", isProjectRoot: (p: string) => p === "/repo", fallbackProject: "/repo", host: "h" };
  const events = (command: string): PipelineEvent[] =>
    pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: "u1",
        timestamp: "2026-10-23T08:09:20.877Z",
        sessionId: "s1",
        message: { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command } }] },
      },
      ctx,
      newPipelineScanState(),
    );
  const composed = (command: string) =>
    events(command)
      .filter((e) => e.kind === "squash-composed")
      .map((e) => [e.prNumber, e.quote]);
  const GATE = "# gate: Review floor: code-reviewer + empirical: tests 3/3; split check: 2 PRs / ~2h — continuing because x";

  test("the four real shapes (e2e #393, #397, #398, meadow-web #3165)", () => {
    expect(
      composed(
        "B=/tmp/pr2-body.md; { printf 'TEK Koblet merge skriver pinnen i E2E_PINS (#393)\\n\\n'; cat \"$B\"; } | pbcopy && pbpaste | head -1",
      ),
    ).toEqual([[393, "TEK Koblet merge skriver pinnen i E2E_PINS (#393)"]]);
    expect(composed('{ echo "TEK Ta opp video av hver test med VIDEO=1 (#397)"; echo; cat /tmp/pr1.md; } | pbcopy')).toEqual([
      [397, "TEK Ta opp video av hver test med VIDEO=1 (#397)"],
    ]);
    expect(composed('D=/tmp; { echo "TEK Legg opptak i PR-beskrivelsen (#398)"; echo; cat $D/pr398.md; } | pbcopy')).toEqual([
      [398, "TEK Legg opptak i PR-beskrivelsen (#398)"],
    ]);
    expect(
      composed(
        "printf '%s' 'NOJIRA Legg til manuell bygging (#3165)\n\nLegger til Build and Push Image.' | /Users/rune/.claude/skills/clipboard/clip.sh && pbpaste",
      ),
    ).toEqual([[3165, "NOJIRA Legg til manuell bygging (#3165)"]]);
  });

  test("a `# gate:` first line mints its gates on the printed compose's block", () => {
    const evs = events(`${GATE}\n{ printf 'Fix the rail (#12)\\n\\n'; cat body.md; } | pbcopy`);
    expect(evs.map((e) => [e.kind, e.toolUseId])).toEqual([
      ["squash-composed", "tu1"],
      ["gate-review-floor", "tu1"],
      ["gate-split-check", "tu1"],
    ]);
  });

  test("printf's format is reused while arguments remain, and a `%s` argument keeps its backslashes", () => {
    expect(composed("{ printf '%s\\n' 'Fix x (#12)' 'body'; } | pbcopy")).toEqual([[12, "Fix x (#12)"]]);
    expect(composed("printf '%s\\n' 'Resume here.' 'Fix x (#12)' | pbcopy")).toEqual([]);
    // A gate line printed first is a copy, and the subject after it is read.
    expect(composed(`printf '%s\\n' '${GATE}' 'Fix x (#12)' | pbcopy`)).toEqual([[12, "Fix x (#12)"]]);
    expect(composed("printf '%s' 'a\\nb (#9)' | pbcopy")).toEqual([[9, "a\\nb (#9)"]]);
    expect(composed("printf -- 'Fix x (#12)\\n' | pbcopy")).toEqual([[12, "Fix x (#12)"]]);
    expect(composed("(printf 'Fix x (#12)\\n'; cat b.md) | pbcopy")).toEqual([[12, "Fix x (#12)"]]);
  });

  test("what is no printed compose", () => {
    for (const c of [
      "printf '%s\\n' \"$SUBJ\" | pbcopy", // an expansion is not read
      "git log --oneline -3 | pbcopy",
      "echo 'Copied (#12)'; cat body.md | pbcopy", // the echo feeds no pipe
      "printf 'Fix x (#12)' > /tmp/m; pbcopy < /tmp/m",
      "echo 'Fix x (#12)' || pbcopy",
      "{ cat b; printf 'Fix x (#12)'; } | pbcopy", // the group's FIRST command is cat
      "printf -v M 'Fix x (#12)' | pbcopy",
      "printf 'Fix x (#12)' | tee out.txt",
      "printf '%q' 'Fix x (#12)' | pbcopy", // an unread conversion
    ]) {
      expect([c, composed(c)]).toEqual([c, []]);
    }
  });
});

// ---------------------------------------------------------------------------
// (b) reviews on landed-unledgered rows
// ---------------------------------------------------------------------------

const T0 = Date.parse("2026-10-20T12:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const SINCE = at(-3600);

let n = 0;
const ev = (kind: string, sec: number, over: Partial<LedgerEvent> = {}): LedgerEvent => {
  n++;
  return {
    host: "macpro",
    sessionId: "s1",
    uuid: `u${n}`,
    toolUseId: kind === "merge-cmd" ? `tu${n}` : "",
    seq: 0,
    timestamp: at(sec),
    project: "/acme/meadow-api",
    kind,
    prNumber: null,
    repo: "/acme/meadow-api",
    quote: `${kind} ${n}`,
    ...over,
  };
};
const exported = (slug: string, prNumber: number, sec: number): LedgerExportedMerge => ({
  slug,
  prNumber,
  mergedAt: at(sec),
  sha: `abc${prNumber}`,
  subject: `t (#${prNumber})`,
  host: "macpro",
  listedAt: at(90_000),
});
const review = (over: Partial<LedgerReview> = {}): LedgerReview => ({
  toolUseId: `rv${++n}`,
  sessionId: "s-rev",
  timestamp: at(0),
  prNumber: 3556,
  repo: "=example-org/meadow-api",
  project: "/acme/meadow-api",
  agentId: `ag${n}`,
  findingsCount: 4,
  empirical: true,
  verdictQuote: "Verdict: 4 findings",
  hasVerdict: true,
  ...over,
});
const input = (over: Partial<LedgerInput>): LedgerInput => ({
  merges: [ev("merge-cmd", 600, { prNumber: 3500, mergeOk: 1 })],
  gates: [],
  reviewTyped: [],
  reviews: [],
  confirms: [],
  campaignSessions: new Set(),
  repoAliases: repoAliasMap({ "example-org/meadow-api": "/acme/meadow-api" }),
  exportedMerges: [exported("example-org/meadow-api", 3556, 3000)],
  sinceIso: SINCE,
  ...over,
});
const unledgered = (l: ReturnType<typeof buildPipelineLedger>, pr: number) =>
  l.merges.find((m) => m.state === "landed-unledgered" && m.prNumber === pr)!;

describe("a review launch that reached no row goes to the landed-unledgered row of its PR", () => {
  test("a declared target (meadow-api #3556's shape): credited, and no ledger count moves", () => {
    const bare = buildPipelineLedger(input({}));
    const l = buildPipelineLedger(
      input({ reviews: [review(), review({ hasVerdict: false, findingsCount: null, agentId: null })] }),
    );
    expect(unledgered(l, 3556).review).toMatchObject({ verdicts: 1, launchedNoVerdict: 1, findings: 4, placedBy: { url: 2 } });
    expect(unledgered(l, 3556).reviewed).toBe(true);
    expect(unledgered(bare, 3556).reviewed).toBe(false);
    expect(l.compliance.reviewLaunchesUncredited).toBe(0);
    const { reviewLaunchesUncredited: _a, ...rest } = l.compliance;
    const { reviewLaunchesUncredited: _b, ...bareRest } = bare.compliance;
    expect(rest).toEqual(bareRest);
  });

  test("a declared slug no row or alias names still reaches its row by name (no alias, no ledger row)", () => {
    const l = buildPipelineLedger(
      input({
        repoAliases: new Map(),
        exportedMerges: [exported("example-org/meadow-web", 3165, 3000)],
        reviews: [review({ prNumber: 3165, repo: "=example-org/meadow-web", project: "/acme/meadow-web" })],
      }),
    );
    expect(unledgered(l, 3165).review.verdicts).toBe(1);
  });

  test("a strong ref with no target line is placed as `ref`; a weak bare #N is not", () => {
    const strong = buildPipelineLedger(input({ reviews: [review({ repo: "example-org/meadow-api" })] }));
    expect(unledgered(strong, 3556).review.placedBy).toEqual({ ref: 1 });
    const weak = buildPipelineLedger(input({ reviews: [review({ repo: null, project: "/elsewhere" })] }));
    expect(unledgered(weak, 3556).review.verdicts).toBe(0);
  });

  test("the same number in another repo is not this row", () => {
    const l = buildPipelineLedger(input({ reviews: [review({ repo: "=example-org/meadow-web" })] }));
    expect(unledgered(l, 3556).review.verdicts).toBe(0);
  });

  test("the same repo name under another owner is not this row (fix round 1)", () => {
    const other = buildPipelineLedger(input({ reviews: [review({ repo: "=RuneLind/meadow-api", project: "/private/other" })] }));
    expect(unledgered(other, 3556).review.verdicts).toBe(0);
    // ...and with no alias for the export's slug, the slug itself must match.
    const noAlias = buildPipelineLedger(
      input({ repoAliases: new Map(), reviews: [review({ repo: "=RuneLind/meadow-api", project: "/private/other" })] }),
    );
    expect(unledgered(noAlias, 3556).review.verdicts).toBe(0);
    const same = buildPipelineLedger(input({ repoAliases: new Map(), reviews: [review({ repo: "=EXAMPLE-ORG/Meadow-Api" })] }));
    expect(unledgered(same, 3556).review.verdicts).toBe(1);
  });

  test("a ref that names no owner still reaches its row by name, with no alias for the export (fix round 2)", () => {
    for (const repo of ["=meadow-api", "meadow-api"]) {
      const l = buildPipelineLedger(input({ repoAliases: new Map(), reviews: [review({ repo })] }));
      expect([repo, unledgered(l, 3556).review.verdicts]).toEqual([repo, 1]);
    }
  });

  test("a slug spelled differently from the export's by more than case is another repo (fix round 2)", () => {
    const aliased = (slug: string) =>
      buildPipelineLedger(
        input({
          repoAliases: repoAliasMap({ "example-org/meadow-api": "/acme/meadow-api", "acme/meadow-api-mirror": "/acme/meadow-api" }),
          reviews: [review({ repo: `=${slug}` })],
        }),
      );
    // The same checkout under another slug is not the PR the export names.
    expect(unledgered(aliased("acme/meadow-api-mirror"), 3556).review.verdicts).toBe(0);
    expect(unledgered(aliased("Example-org/Meadow-API"), 3556).review.verdicts).toBe(1);
  });

  test("a launch credited on a row elsewhere is not counted uncredited for its other PR (fix round 1)", () => {
    // #3600's row sits in an unreported session (reach); #3601 landed before the launch.
    const tu = "rv-reach";
    const l = buildPipelineLedger(
      input({
        reachMerges: [ev("merge-cmd", 2000, { sessionId: "s9", prNumber: 3600, mergeOk: 1 })],
        ledgeredPrs: [{ repo: "/acme/meadow-api", prNumber: 3600 }],
        exportedMerges: [exported("example-org/meadow-api", 3600, 2000), exported("example-org/meadow-api", 3601, -100)],
        reviews: [
          review({ toolUseId: tu, prNumber: 3600, seq: 0 }),
          review({ toolUseId: tu, prNumber: 3601, seq: 1 }),
        ],
      }),
    );
    expect(l.compliance.reviewLaunchesUncredited).toBe(0);
  });

  test("a launch after the merge, or past the reach, credits nothing and is counted", () => {
    const after = buildPipelineLedger(input({ reviews: [review({ timestamp: at(3001) })] }));
    expect(unledgered(after, 3556).review.verdicts).toBe(0);
    expect(after.compliance.reviewLaunchesUncredited).toBe(1);
    const far = buildPipelineLedger(
      input({ sinceIso: at(-30 * 86400), reviews: [review({ timestamp: at(3000 - 15 * 86400) })] }),
    );
    expect(unledgered(far, 3556).review.verdicts).toBe(0);
    expect(far.compliance.reviewLaunchesUncredited).toBe(1);
    // ...and one before the window is not counted (its PR merged before the
    // window too, so it has no row to reach).
    const early = buildPipelineLedger(
      input({ exportedMerges: [exported("example-org/meadow-api", 3556, -5000)], reviews: [review({ timestamp: at(-4000) })] }),
    );
    expect(early.compliance.reviewLaunchesUncredited).toBe(0);
  });

  test("a launch naming two PRs credits the ledger row and the unledgered one, each once", () => {
    const tu = "rv-two";
    const l = buildPipelineLedger(
      input({
        reviews: [
          review({ toolUseId: tu, sessionId: "s1", prNumber: 3500, seq: 0 }),
          review({ toolUseId: tu, sessionId: "s1", prNumber: 3556, seq: 1 }),
          review({ toolUseId: tu, sessionId: "s1", prNumber: 3556, seq: 2 }),
        ],
      }),
    );
    expect(l.merges.find((m) => m.prNumber === 3500)!.review.verdicts).toBe(1);
    expect(unledgered(l, 3556).review.verdicts).toBe(1);
  });
});

describe("the store loads launches naming an exported merge from a session that merged nothing", () => {
  test("meadow-api #3556's session merged nothing; its launch reaches the ledger", () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-usage-r16-"));
    try {
      const store = new SqliteStore(join(dir, "s.db"), { host: "macpro" });
      const base = { host: "macpro", seq: 0, project: "/acme/meadow-api", markersVersion: 36 };
      store.upsertPipelineEvent({
        ...base,
        sessionId: "s-merge",
        uuid: "m1",
        toolUseId: "m-tu",
        timestamp: at(600),
        kind: "merge-cmd",
        prNumber: 3500,
        repo: "/acme/meadow-api",
        quote: "gh pr merge 3500 --squash",
      });
      store.upsertPipelineEvent({
        ...base,
        sessionId: "s-rev",
        uuid: "r1",
        toolUseId: "r-tu",
        timestamp: at(0),
        kind: "review-launch",
        prNumber: 3556,
        repo: "=example-org/meadow-api",
        quote: "Review target: https://github.com/example-org/meadow-api/pull/3556",
      });
      const repoPaths = { "example-org/meadow-api": "/acme/meadow-api" };
      const read = (exportedMerges?: LedgerExportedMerge[]) =>
        buildPipelineLedger({
          ...store.pipelineLedgerInput(SINCE, { repoPaths, ...(exportedMerges ? { exportedMerges } : {}) }),
          repoAliases: repoAliasMap(repoPaths),
        });
      const l = read([exported("example-org/meadow-api", 3556, 3000)]);
      expect(unledgered(l, 3556).review).toMatchObject({ verdicts: 0, launchedNoVerdict: 1, placedBy: { url: 1 } });
      // With no export there is no row, and no launch is loaded for it.
      expect(read().merges.map((m) => m.prNumber)).toEqual([3500]);
      // A launch both loaders match (its PR merged in a loaded session AND is
      // exported) is loaded once (fix round 1).
      store.upsertPipelineEvent({
        ...base,
        sessionId: "s-rev2",
        uuid: "r2",
        toolUseId: "r2-tu",
        timestamp: at(0),
        kind: "review-launch",
        prNumber: 3500,
        repo: "=example-org/meadow-api",
        quote: "Review target: https://github.com/example-org/meadow-api/pull/3500",
      });
      const both = store.pipelineLedgerInput(SINCE, {
        repoPaths,
        exportedMerges: [exported("example-org/meadow-api", 3500, 600), exported("example-org/meadow-api", 3556, 3000)],
      });
      expect(both.reviews.filter((r) => r.toolUseId === "r2-tu")).toHaveLength(1);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// (c) a closing gate on the merge command of the one PR it names
// ---------------------------------------------------------------------------

describe("a closing gate on the merge of the one PR it names states that PR's floor", () => {
  const G = "/src/nm-ai-grocerybot";
  const merge = (sec: number, pr: number, over: Partial<LedgerEvent> = {}) =>
    ev("merge-cmd", sec, { sessionId: "g1", prNumber: pr, mergeOk: 1, repo: G, project: G, toolUseId: `g-${pr}`, ...over });
  const closing = (pr: number, tail = "reviewed by 3 opus-finder angles (integration, empirical) + 1 scoped verify pass", on = pr) =>
    ev("gate-closing", 9000, {
      sessionId: "g1",
      project: G,
      repo: G,
      toolUseId: `g-${on}`,
      quote: `# gate: closing gate (campaign session): PR 2/2 — RuneLind/nm-ai-grocerybot #${pr} — ${tail}; CI paused — review is the only gate; split check: 1 PR merged`,
    });
  const ledgerOf = (merges: LedgerEvent[], gates: LedgerEvent[]) =>
    buildPipelineLedger({ merges, gates, reviewTyped: [], reviews: [], confirms: [], campaignSessions: new Set() });
  const by = (l: ReturnType<typeof buildPipelineLedger>, pr: number) => l.merges.find((m) => m.prNumber === pr)!;

  test("grocerybot #24's shape: an undeclared session, the gate on its own merge command", () => {
    const l = ledgerOf([merge(0, 24)], [closing(24)]);
    expect(by(l, 24)).toMatchObject({ floorStatedBy: "closing", gatedBy: "closing-single", gateChannel: "command" });
    expect(by(l, 24).silentUnreviewed).toBe(false);
  });

  test("in a two-merge session it covers the merge it rode on, and only that one", () => {
    const l = ledgerOf([merge(0, 24), merge(600, 25)], [closing(25)]);
    expect(by(l, 25).floorStatedBy).toBe("closing");
    expect(by(l, 24).floorStatedBy).toBeNull();
  });

  test("what does not state it", () => {
    // A denied mechanism.
    expect(by(ledgerOf([merge(0, 24)], [closing(24, "not reviewed yet")]), 24).floorStatedBy).toBeNull();
    // No mechanism.
    expect(by(ledgerOf([merge(0, 24)], [closing(24, "merged after CI")]), 24).floorStatedBy).toBeNull();
    // Another PR named on this merge's command covers neither.
    const other = ledgerOf([merge(0, 24), merge(600, 25)], [closing(25, undefined, 24)]);
    expect([by(other, 24).floorStatedBy, by(other, 25).floorStatedBy]).toEqual([null, null]);
    // A command that did not land.
    expect(by(ledgerOf([merge(0, 24, { mergeOk: 0 })], [closing(24)]), 24).floorStatedBy).toBeNull();
    // The same line in prose keeps the session conditions.
    const prose = ev("gate-closing", 30, {
      sessionId: "g1",
      project: G,
      repo: G,
      quote: "Closing gate (campaign session): PR 2/2 — RuneLind/nm-ai-grocerybot #24 — reviewed by code-reviewer",
    });
    expect(by(ledgerOf([merge(0, 24)], [prose]), 24).floorStatedBy).toBeNull();
  });
});
