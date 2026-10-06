// Markers v26 — review parsing (round-13 R13-4) and the class fix for #245
// (rulings C1 and C3 of 2026-10-06). Each case is a real shape from the
// round-13 audit or from #245, named where it came from. Cross-module on
// purpose: the extractor, the scanner's meta refill, the store's loading and
// the ledger's branch credit are one feature, and a case reads end to end.

import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bashExecutes,
  codeReviewArgsTarget,
  forkedReviewLaunch,
  isReviewLaunchPrompt,
  launchPrRefs,
  newPipelineScanState,
  parseVerdict,
  pipelineEventsFromEntry,
  PIPELINE_MARKERS_VERSION,
  type PipelineEvent,
} from "../src/pipeline-markers";
import {
  buildPipelineLedger,
  type LedgerEvent,
  type LedgerInput,
  type LedgerReview,
  type PrHeadRef,
} from "../src/pipeline-ledger";
import { makeScanner, UsageScanner } from "../src/scan";
import { SqliteStore } from "../src/store";

const prs = (text: string) => launchPrRefs(text).map((r) => r.pr);

describe("#245: a dash tail is an ordinal only when N < 100 (ruling C1)", () => {
  test("the four #245 shapes keep their PR", () => {
    expect(prs("Review claude-usage #240 — 350 lines changed")).toEqual([240]);
    expect(prs("Review muninn #632 — 2026-10-02 merge")).toEqual([632]);
    expect(prs("Review the slate #354-356")).toContain(354);
    expect(prs("Review the slate #257–259")).toContain(257);
  });

  test("...and a slate ordinal below 100 is still no PR, up to the boundary", () => {
    expect(prs("Review PR #6–10 of the campaign")).toEqual([]);
    expect(prs("Review muninn #99-100")).toEqual([]);
    expect(prs("Review muninn #100-101")).toEqual([100]);
  });

  test("a dash continues the count only PAST N: `#12 — 12 lines` is a PR", () => {
    expect(prs("Review muninn #12 — 12 lines")).toEqual([12]);
  });

  test("`of` and `av` are words: `#12 of13` and `#12 av13` are PRs", () => {
    expect(prs("Review muninn #12 of13")).toEqual([12]);
    expect(prs("Review muninn #12 av13")).toEqual([12]);
    // ...while the spaced forms stay ordinals.
    expect(prs("Review muninn #12 of 13")).toEqual([]);
    expect(prs("Review muninn #12 av 13")).toEqual([]);
  });

  test("`test` and `sjekk` before a number past 99 ask for that PR", () => {
    expect(prs("Review muninn #632, test #633")).toEqual([632, 633]);
    expect(prs("Review muninn #632, sjekk #633")).toEqual([632, 633]);
    expect(prs("Review muninn #632, check #633")).toEqual([632, 633]);
    // ...and an item number stays an item.
    expect(prs("Review muninn #632, test #3")).toEqual([632]);
  });

  test("a `/code-review` argument reads the same tail rule", () => {
    expect(codeReviewArgsTarget("high claude-usage #240 — 350 lines")).toMatchObject({
      kind: "prs",
      prs: [{ pr: 240 }],
    });
  });
});

describe("R13-4: what counts as running code", () => {
  test("meadow-e2e-tests #365's reviewer ran the gate's snippet under `bash -c`", () => {
    // Verbatim shape (scratch paths shortened).
    const run =
      'S=/tmp/s; T=0123\nrun(){ export GITHUB_OUTPUT=$(mktemp); TAG="$T" IMAGE_TAG="$1" bash -c "$(cat $S/val.sh)"; rc=$?; }';
    expect(bashExecutes(run)).toBe(true);
    expect(bashExecutes('zsh -c "$SNIPPET"')).toBe(true);
    expect(bashExecutes("sh -c `cat val.sh`")).toBe(true);
    // A literal string is read for what it carries: the two reads this
    // rule flipped in the sweep (aksje ac9ab7cb, huginn aec8bde9), stay reads.
    expect(bashExecutes(`git diff --name-only main...HEAD src/ | xargs -I {} sh -c 'echo "=== {} ===" && git show HEAD:{} | grep -n now'`)).toBe(false);
    expect(bashExecutes(`find . -name m.json | head -1 | xargs -I{} sh -c 'python3 -c "import json; print(1)"'`)).toBe(false);
    expect(bashExecutes("sh -c 'bun test'")).toBe(true);
  });

  test("a `$` or backtick inside SINGLE quotes, or escaped, builds nothing: the string is read", () => {
    // The reviewer-drafted shapes, then the three real false flips (a897a4b8,
    // a3c028f3, ae3c61c1), shortened: `$(…)` inside a single-quoted script.
    for (const c of [
      `bash -c 'st(){ sort -n; }\nF=$(ls *.md)\nfor f in $F; do grep -c x "$f"; done'`,
      `timeout 300 bash -c 'find projects -name "*.md" | while read -r f; do b=$(basename "$f"); done'`,
      `ls -1 test/*.test.ts | xargs -I {} sh -c 'echo "{}: $(wc -l < {})"'`,
      `git log --format=%H | xargs -I{} sh -c 'git show "$1" | grep foo' _ {}`,
      `sh -c 'for f in *.ts; do grep -c TODO "$f"; done'`,
      "bash -c 'echo $HOME'",
      `sh -c 'grep -c x "$1"' _ f`,
      'sh -c "echo \\$PATH"',
      'sh -c "\\$(cat notes.txt)"',
      `bash -c 'jq .x "$1"' _ f.json`,
    ]) {
      expect([c, bashExecutes(c)]).toEqual([c, false]);
    }
    // A variable spliced into literal script text leaves the script readable
    // (a77939c1, shortened).
    expect(bashExecutes(`bash -c '\nD='"$D"'\nfor r in a b; do mkdir -p $D/$r; done'`)).toBe(false);
    // ...while a substitution, or a word that is only a variable, is built.
    expect(bashExecutes(`bash -c "it's $(cat x)"`)).toBe(true);
    expect(bashExecutes(`bash -lc "$CMD" x`)).toBe(true);
  });

  test("an `eval`, or a script whose first word is an expansion, runs code (fix round 2)", () => {
    expect(bashExecutes(`bash -c 'eval "$(cat val.sh)"'`)).toBe(true);
    expect(bashExecutes(`bash -c 'x=$(cat val.sh); eval "$x"'`)).toBe(true);
    expect(bashExecutes(`bash -c "$CMD --verbose"`)).toBe(true);
    expect(bashExecutes(`bash -c "$TEST_CMD 2>&1" | tail -5`)).toBe(true);
    expect(bashExecutes(`bash -c "$@"`)).toBe(true);
    expect(bashExecutes(`sh -c "$*"`)).toBe(true);
    // An expansion AFTER the first word leaves the script readable.
    expect(bashExecutes(`bash -c "cat \${FILE}"`)).toBe(false);
  });

  test("...and `actionlint` over the workflows", () => {
    expect(bashExecutes("which actionlint shellcheck; mkdir -p /tmp/l && cd /tmp/l && actionlint")).toBe(true);
    expect(bashExecutes("actionlint .github/workflows/e2e-gate.yml")).toBe(true);
  });

  test("`shellcheck` is a check like `tsc` (declared in the PR)", () => {
    expect(bashExecutes("shellcheck scripts/reap-sessions.sh")).toBe(true);
  });

  test("a script run is running code; a syntax check and a `which` are not", () => {
    for (const c of ["./scripts/x.sh", "bash x.sh", "sh x.sh", "cd /r && bash -e ./probe.sh"]) {
      expect(bashExecutes(c)).toBe(true);
    }
    for (const c of ["bash -n x.sh", "which actionlint", "grep -n actionlint a.yml"]) {
      expect(bashExecutes(c)).toBe(false);
    }
  });
});

describe("R13-4: bold severity paragraphs under no findings heading", () => {
  // muninn #644's two verdictless finders (ab2b3aaf, ab51588d), shortened.
  const SERVER = [
    "Server-side correctness review of https://github.com/RuneLind/muninn/pull/644. I edited nothing in the shared tree.",
    "",
    "**HIGH: `src/auth/origin.ts:84` (`SIDE_EFFECTING_GETS`)**",
    "- **Defect:** `GET /api/summaries/factcheck` is not in the list.",
    "- **Verified:** `isSideEffectingRequest(...)` returns false.",
    "",
    "**MED: `src/dashboard/routes/summaries-factcheck.ts:158` (`claimCount === 0` guard)**",
    "- **Defect:** the guard only blocks a run with no real verdicts.",
    "",
    "**MED: `src/summaries/factcheck-body.ts:19-23`**",
    "- **Defect:** the cut drops everything after the first heading.",
    "",
    "**LOW: `src/dashboard/routes/factcheck-sse.ts:1275` (`!clientState.gone`)**",
    "- **Defect:** a run whose claims all finished is thrown away.",
    "",
    "**LOW: `src/dashboard/routes/summaries-factcheck.ts:132-134`**",
    "- **Defect:** the check refuses outright.",
    "",
    "**Checked, no defect:**",
    "- The collection comes only from the allowlist.",
    "",
    "Tests I ran:",
    "- `src/summaries/factcheck-body.test.ts`: 23 pass.",
  ].join("\n");
  const REUSE = [
    "Review target: https://github.com/RuneLind/muninn/pull/644 (reuse / simplification / conventions)",
    "",
    "**MED: src/dashboard/views/components/sum-factcheck-render.ts:9,22**. The 108 KB bundle comes from re-rendering markdown.",
    "- Measured with `bun build` + metafile: 102.8 KB unminified.",
    "",
    "**LOW: src/summaries/factcheck-body.ts:31-45**. `claimSourceUrls` is a second URL grammar.",
    "",
    "**LOW: package.json `test:unit`**. The new file is missing.",
    "",
    "**Checked, no findings:**",
    "- Summarizer bot comes from `resolveSummarizerBot`.",
  ].join("\n");

  test("each paragraph is one finding, the first one quoted", () => {
    expect(parseVerdict(SERVER)).toEqual({
      findingsCount: 5,
      quote: "**HIGH: `src/auth/origin.ts:84` (`SIDE_EFFECTING_GETS`)**",
    });
    expect(parseVerdict(REUSE)?.findingsCount).toBe(3);
  });

  test("a severity reported empty, a non-severity word and a method step are no finding", () => {
    expect(parseVerdict("**HIGH:** none.\n\n**High-level summary**\nAll good.")).toBeNull();
    expect(parseVerdict("## What I ran\n\n**LOW: bun test**: 12 pass")?.findingsCount ?? null).toBeNull();
  });

  const count = (t: string) => parseVerdict(t)?.findingsCount ?? null;
  const HIGH = "**HIGH: src/auth/origin.ts:84 — origin guard bypass**\nA request with `Origin: null` passes.";

  test("the paragraphs outrank a bare clean statement, as every counting fallback does (fix round 2)", () => {
    expect(count(`Reviewed the auth angle.\n\n${HIGH}\n\n**LOW: src/a.ts:3 — naming**\n\nNo other issues on this angle.`)).toBe(2);
    expect(count(`Reviewed.\n\n${HIGH}\n\nNo further findings.`)).toBe(1);
    expect(count(`Reviewed.\n\n${HIGH}\n\n## Nothing found on aria\nChecked the labels.`)).toBe(1);
    expect(count("Verify pass.\n\n**HIGH: src/x.ts:12 — prior bug not fixed**\nStill null.\n\n**MED: src/y.ts:4 — new race**")).toBe(2);
    // The severity may close the bold.
    expect(count("Reviewed.\n\n**High** — src/a.ts:84 origin guard bypass")).toBe(1);
    expect(count("Reviewed.\n\n**HIGH** src/a.ts:84 origin guard bypass")).toBe(1);
  });

  test("a tally or an empty body is no finding (fix round 2)", () => {
    expect(count("Review of the diff.\n\n**Critical:** 0\n**High:** 0\n**Medium:** 1\n**Low:** 2\n")).toBeNull();
    expect(count("Checked the parser.\n\n## Verdict\n**High: 0, Medium: 0, Low: 0**\n")).toBeNull();
    expect(count("Review.\n\n**Critical:** —\n**High:** -\n**Medium:** n/a\n**Low:** none\n")).toBeNull();
    expect(count("Angle: auth.\n\n**High**\nnone\n\n**Medium**\nnone\n")).toBeNull();
    expect(count("Review.\n\n**High** none\n**Medium** n/a\n")).toBeNull();
    expect(count("Review.\n\n**High:** 0 issues\n**Low:** 0 issues\n")).toBeNull();
  });

  test("a fenced example is not the report; a fence closes on its own character and length (fix round 2)", () => {
    expect(count("No issues.\n\nFormat:\n\n```\n**HIGH: src/a.ts:1 — something**\n```\n")).toBe(0);
    // A ```` fence wrapping a ``` line closes on ````, not on the ``` inside.
    expect(count("Review.\n\n**HIGH: src/a.ts:84 — x**\n\n````\n```\n````\n\n**MED: src/b.ts:2 — real race**")).toBe(2);
    expect(count("Review.\n\n```\n~~~\n```\n\n**MED: src/b.ts:2 — real race**")).toBe(1);
    // A closing fence carries no info string; a backtick info string holds no backtick.
    expect(count("Review.\n\n```\n```ts\n```\n\n**MED: src/b.ts:2 — real race**")).toBe(1);
    expect(count("Review.\n\n```a``` is inline\n**MED: src/b.ts:2 — real race**")).toBe(1);
  });

  test("a stated count still wins over the paragraphs", () => {
    expect(parseVerdict(`${SERVER}\n\n**Verdict:** 4 findings.`)?.findingsCount).toBe(4);
  });
});

/** One `Agent` launch through the real extractor. */
const launchEvents = (prompt: string, type = "code-reviewer", uuid = "u-l", sec = -1500): PipelineEvent[] =>
  pipelineEventsFromEntry(
    {
      type: "assistant",
      uuid,
      sessionId: "s1",
      timestamp: at(sec),
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: `tu_${uuid}`, name: "Agent", input: { subagent_type: type, prompt } }],
      },
    },
    { sourceFile: "main", isProjectRoot: () => false, fallbackProject: "/Users/x/muninn", host: "h" },
    newPipelineScanState(),
  );

describe("R13-4: an unreadable target line is stated, not dropped", () => {
  // de590bea, verbatim opening of its three verify launches.
  const DE590BEA =
    "Review target: claude-skills branch r12-hook, uncommitted working tree at /Users/rune/source/private/claude-skills-wt-r12 (no PR yet)\n\n" +
    "Scoped verify pass on ONE fix round. Review ONLY the fix diff at /tmp/fix.diff.";

  test("de590bea mints review-target-malformed, quoting the line", () => {
    const events = launchEvents(DE590BEA);
    expect(events.filter((e) => e.kind === "review-target-malformed").map((e) => [e.toolUseId, e.quote])).toEqual([
      ["tu_u-l", DE590BEA.split("\n")[0]],
    ]);
    // ...and the launch itself is read as before.
    expect(events.filter((e) => e.kind === "review-launch")).toHaveLength(1);
  });

  test("a readable line, and a template pasted further down, mint none", () => {
    expect(
      launchEvents("Review target: https://github.com/o/r/pull/1\n\nReview it.").some(
        (e) => e.kind === "review-target-malformed",
      ),
    ).toBe(false);
    expect(
      launchEvents("Review muninn #5.\n\nReview target: <PR URL>").some((e) => e.kind === "review-target-malformed"),
    ).toBe(false);
  });

  test("a brief opening `Scoped verify pass` after its target block is a review launch", () => {
    expect(isReviewLaunchPrompt(DE590BEA)).toBe(true);
    expect(isReviewLaunchPrompt("Review target: o/r@b\n\n**Scoped verify pass** on fix round 2.")).toBe(true);
    expect(isReviewLaunchPrompt("Scoped verify pass on fix round 2 of muninn #5.")).toBe(true);
    expect(launchEvents("Scoped verify pass on fix round 2.", "general-purpose").map((e) => e.kind)).toEqual([
      "review-launch",
    ]);
    // A quoted template is not this brief's opening.
    expect(isReviewLaunchPrompt("> Scoped verify pass on fix round 2.")).toBe(false);
  });
});

describe("#245: the forked-launch record is cut at the close tag that parses", () => {
  test("a run whose arguments quote the close tag still names its fork", () => {
    const rec = {
      skillName: "code-review",
      agentId: "ad40aab8afc58fd49",
      description: "/code-review medium — what does </forked-skill-launch> do?",
    };
    expect(forkedReviewLaunch(`<forked-skill-launch>${JSON.stringify(rec)}</forked-skill-launch>`)).toEqual({
      agentId: "ad40aab8afc58fd49",
      description: rec.description,
    });
    expect(forkedReviewLaunch("<forked-skill-launch>{broken</forked-skill-launch>")).toBeNull();
  });
});

// --- the late fork meta (ruling C1) ----------------------------------------

describe("#245: is_fork refills when the meta file arrives, whatever the verdict order", () => {
  const AGENT = "a0b9d16db80b565ab";
  const SESSION = "5e551011-0000-4000-8000-000000000002";
  let dir: string;
  let root: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-usage-late-meta-"));
    root = join(dir, "projects");
    const sub = join(root, "-repo", SESSION, "subagents");
    mkdirSync(sub, { recursive: true });
    file = join(sub, `agent-${AGENT}.jsonl`);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const line = (o: unknown) => JSON.stringify(o) + "\n";
  const TRANSCRIPT =
    line({
      type: "user",
      uuid: "u0",
      sessionId: SESSION,
      isSidechain: true,
      agentId: AGENT,
      cwd: "/repo",
      timestamp: "2026-10-03T13:00:00.000Z",
      message: { role: "user", content: "Code review, ONE angle: correctness. PR https://github.com/o/r/pull/1" },
    }) +
    line({
      type: "assistant",
      uuid: "u1",
      sessionId: SESSION,
      isSidechain: true,
      agentId: AGENT,
      attributionAgent: "opus-finder",
      cwd: "/repo",
      timestamp: "2026-10-03T13:10:00.000Z",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu_hb", name: "SubagentHandback", input: { message: "**Verdict: 2 findings.**" } }],
      },
    });

  test("the real late-meta shape — `isFork` alone, 192.3 s after the last verdict — fills both sinks", () => {
    writeFileSync(file, TRANSCRIPT);
    const mem = new UsageScanner({ isProjectRoot: () => false });
    const store = new SqliteStore(join(dir, "u.db"), { host: "h" });
    const sq = makeScanner(store, () => false);
    mem.scan([{ dir: root, host: "h" }]);
    sq.scan([{ dir: root, host: "h" }]);
    const stored = () => store.db.query("SELECT is_fork AS f, parent_agent_id AS p FROM review_run").all();
    expect(stored()).toEqual([{ f: null, p: null }]);
    expect([...mem.reviewRuns.values()].map((r) => r.isFork ?? null)).toEqual([null]);

    // The meta file is born; the transcript never changes again.
    writeFileSync(file.replace(/\.jsonl$/, ".meta.json"), JSON.stringify({ agentType: "fork", isFork: true }));
    mem.scan([{ dir: root, host: "h" }]);
    sq.scan([{ dir: root, host: "h" }]);
    expect(stored()).toEqual([{ f: 1, p: null }]);
    expect([...mem.reviewRuns.values()].map((r) => r.isFork)).toEqual([true]);
    store.close();
  });

  test("a meta file saying `not a fork` fills false, and a filled row is not re-read", () => {
    writeFileSync(file, TRANSCRIPT);
    const store = new SqliteStore(join(dir, "u.db"), { host: "h" });
    const sq = makeScanner(store, () => false);
    sq.scan([{ dir: root, host: "h" }]);
    writeFileSync(file.replace(/\.jsonl$/, ".meta.json"), JSON.stringify({ agentType: "opus-finder" }));
    sq.scan([{ dir: root, host: "h" }]);
    expect(store.db.query("SELECT is_fork AS f FROM review_run").all()).toEqual([{ f: 0 }]);
    expect(store.agentsAwaitingMeta().size).toBe(0);
    store.close();
  });
});

// --- branch targets (ruling C3) ---------------------------------------------

const T0 = Date.parse("2026-10-03T18:48:13.427Z");
function at(sec: number): string {
  return new Date(T0 + sec * 1000).toISOString();
}
const MUNINN = "/Users/rune/source/private/muninn";

let n = 0;
const ev = (kind: string, sec: number, over: Partial<LedgerEvent> = {}): LedgerEvent => ({
  host: "macpro",
  sessionId: "s1",
  uuid: `e${++n}`,
  toolUseId: `tu${n}`,
  seq: 0,
  timestamp: at(sec),
  project: MUNINN,
  kind,
  prNumber: null,
  repo: MUNINN,
  quote: kind,
  ...over,
});
const merged = (sec: number, pr: number, over: Partial<LedgerEvent> = {}) =>
  ev("merge-cmd", sec, { prNumber: pr, mergeOk: 1, ...over });
const head = (sec: number, pr: number, branch: string, over: { repo?: string } = {}): PrHeadRef => ({
  repo: over.repo ?? MUNINN,
  prNumber: pr,
  headRef: branch,
  mergedAt: at(sec),
});
const review = (over: Partial<LedgerReview> = {}): LedgerReview => ({
  toolUseId: "tu_r",
  sessionId: "s1",
  timestamp: at(-7320),
  prNumber: null,
  project: MUNINN,
  agentId: "ag1",
  findingsCount: 3,
  empirical: true,
  verdictQuote: "Verdict: 3 findings",
  hasVerdict: true,
  ...over,
});
const ledger = (over: Partial<LedgerInput>) =>
  buildPipelineLedger({
    merges: [],
    gates: [],
    reviewTyped: [],
    reviews: [],
    confirms: [],
    campaignSessions: new Set(),
    repoUrls: { [MUNINN]: "RuneLind/muninn" },
    ...over,
  });
const reviewedPrs = (l: ReturnType<typeof ledger>) =>
  l.merges.filter((m) => m.reviewed).map((m) => [m.prNumber, m.review.verdicts]);

describe("C3: a branch target credits the PR whose head that branch was", () => {
  // muninn #635: merged 2026-10-03 18:48 from `felles-wiki-publish` in its own
  // checkout; reviewed three times on the uncommitted tree before that.
  test("a branch-target brief, through the real extractor, credits #635", () => {
    const events = launchEvents(
      "Review target: RuneLind/muninn@felles-wiki-publish\n\nReview the UNCOMMITTED working-tree changes.",
      "code-reviewer",
      "u-b",
      -7320,
    ).filter((e) => e.kind === "review-launch");
    expect(events.map((e) => [e.prNumber, e.repo])).toEqual([[null, "=RuneLind/muninn@felles-wiki-publish"]]);
    // Every branch line is stored, not the first alone.
    expect(
      launchEvents("Review target: RuneLind/muninn@a\nReview target: RuneLind/huginn@b\n\nReview both.")
        .filter((e) => e.kind === "review-launch")
        .map((e) => e.repo),
    ).toEqual(["=RuneLind/muninn@a", "=RuneLind/huginn@b"]);
    const reviews = events.map((e) => review({ toolUseId: e.toolUseId, seq: e.seq, prNumber: e.prNumber, repo: e.repo }));
    const l = ledger({
      merges: [merged(-9000, 634), merged(0, 635), merged(600, 636)],
      prHeads: [head(0, 635, "felles-wiki-publish"), head(600, 636, "next-thing")],
      reviews,
    });
    expect(reviewedPrs(l)).toEqual([[635, 1]]);
  });

  /** The kinds a merge command and its result mint, through one scan state. */
  const mergeKinds = (cmd: string, gitBranch: string, text = "") => {
    const c = { sourceFile: "main", isProjectRoot: (p: string) => p === MUNINN, fallbackProject: MUNINN, host: "h" };
    const state = newPipelineScanState();
    const entry = (role: "assistant" | "user", uuid: string, sec: number, content: unknown[]) =>
      pipelineEventsFromEntry(
        { type: role, uuid, sessionId: "s1", timestamp: at(sec), cwd: MUNINN, gitBranch, message: { role, content } },
        c,
        state,
      );
    return [
      ...entry("assistant", "u-m", 0, [{ type: "tool_use", id: "tu_m", name: "Bash", input: { command: cmd } }]),
      ...entry("user", "u-r", 5, [{ type: "tool_result", tool_use_id: "tu_m", content: text }]),
    ].map((e) => e.kind as string);
  };
  const SUBJECT = `--subject "Publish the shared wiki (#635)"`;

  test("a transcript mints no head, however certain the merge looks (fix round 2)", () => {
    for (const [cmd, text] of [
      [`gh pr merge --squash ${SUBJECT} 2>&1 | tail -3`, ""],
      [`gh pr merge felles-wiki-publish --squash ${SUBJECT}`, ""],
      ["gh pr create --fill && gh pr merge --squash", "https://github.com/RuneLind/muninn/pull/635"],
    ] as const) {
      const kinds = mergeKinds(cmd, "felles-wiki-publish", text);
      expect([cmd, kinds.includes("merge-ok"), kinds.includes("merge-head")]).toEqual([cmd, true, false]);
    }
  });

  test("a branch that headed several merged PRs, or none in reach, credits nothing; the clock never runs", () => {
    const reviews = [review({ repo: "=RuneLind/muninn@felles-wiki-publish" })];
    // A branch NO head names falls to the clock instead (fix round 2,
    // test/coverage-r13-3-fix2.test.ts).
    expect(reviewedPrs(ledger({ merges: [merged(0, 635)], prHeads: [head(0, 635, "other")], reviews }))).toEqual([
      [635, 1],
    ]);
    expect(
      reviewedPrs(
        ledger({
          merges: [merged(0, 635), merged(60, 636)],
          prHeads: [head(0, 635, "felles-wiki-publish"), head(60, 636, "felles-wiki-publish")],
          reviews,
        }),
      ),
    ).toEqual([]);
    // Another repo's PR from a same-named branch is not this repo's head.
    expect(
      reviewedPrs(
        ledger({
          merges: [merged(0, 12, { repo: "/Users/x/huginn", project: "/Users/x/huginn" })],
          prHeads: [head(0, 12, "felles-wiki-publish", { repo: "/Users/x/huginn" })],
          reviews,
        }),
      ),
    ).toEqual([]);
    // A head merged BEFORE the review is no PR it reviewed.
    expect(
      reviewedPrs(
        ledger({ merges: [merged(-8000, 635)], prHeads: [head(-8000, 635, "felles-wiki-publish")], reviews }),
      ),
    ).toEqual([]);
  });

  test("...and only heads of that repo, merged after the review, count toward ONE", () => {
    const reviews = [review({ repo: "=RuneLind/muninn@felles-wiki-publish" })];
    const huginn = { repo: "/Users/x/huginn", project: "/Users/x/huginn" };
    // A reused branch name: an older muninn PR, and a huginn PR, had it too.
    const l = ledger({
      merges: [merged(-9000, 600), merged(0, 635), merged(30, 12, huginn)],
      prHeads: [
        head(-9000, 600, "felles-wiki-publish"),
        head(0, 635, "felles-wiki-publish"),
        head(30, 12, "felles-wiki-publish", huginn),
      ],
      reviews,
    });
    expect(reviewedPrs(l)).toEqual([[635, 1]]);
  });

  test("the three real #635 reviews, which carry no target line, still land on #635 by the clock", () => {
    const reviews = [-7320, -6327, -5677].map((sec, k) =>
      review({ toolUseId: `tu_h${k}`, agentId: `ag${k}`, timestamp: at(sec) }),
    );
    expect(reviewedPrs(ledger({ merges: [merged(0, 635)], reviews }))).toEqual([[635, 3]]);
  });
});

describe("C3 and the fork filter, read through the store", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-usage-branch-store-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const pipe = (store: SqliteStore, over: Partial<PipelineEvent> & { uuid: string; kind: PipelineEvent["kind"] }) =>
    store.upsertPipelineEvent({
      host: "mini",
      sessionId: "s_merge",
      toolUseId: "",
      seq: 0,
      timestamp: at(0),
      project: MUNINN,
      prNumber: null,
      repo: MUNINN,
      quote: "q",
      markersVersion: PIPELINE_MARKERS_VERSION,
      ...over,
    });
  const seed = () => {
    const store = new SqliteStore(join(dir, "t.db"), { host: "mini" });
    pipe(store, { uuid: "m1", kind: "merge-cmd", toolUseId: "tm", prNumber: 635, quote: "gh pr merge 635" });
    pipe(store, { uuid: "m2", kind: "merge-ok", toolUseId: "tm", prNumber: 635, timestamp: at(5) });
    // A row an earlier v26 build minted; nothing reads it now.
    pipe(store, { uuid: "m1", kind: "merge-head" as PipelineEvent["kind"], toolUseId: "tm", prNumber: 635, quote: "felles-wiki-publish" });
    return store;
  };
  const verdicts = (store: SqliteStore, sinceSec = -3600) =>
    buildPipelineLedger({
      ...store.pipelineLedgerInput(at(sinceSec)),
      repoUrls: { [MUNINN]: "RuneLind/muninn" },
    }).merges.find((m) => m.prNumber === 635)!.review.verdicts;

  test.each(["s_review", "s_merge"])("a merge-head row an earlier build stored credits nothing (%s, fix round 2)", (sessionId) => {
    const store = seed();
    pipe(store, {
      uuid: "l1",
      kind: "review-launch",
      sessionId,
      toolUseId: "tu_l1",
      timestamp: at(-7320),
      repo: "=RuneLind/muninn@felles-wiki-publish",
    });
    store.upsertLink({ toolUseId: "tu_l1", agentId: "ag_l1" });
    store.upsertReviewRun({
      agentId: "ag_l1",
      sessionId,
      timestamp: at(-7000),
      findingsCount: 2,
      empirical: true,
      verdictQuote: "Verdict: 2 findings",
      source: "handback",
      markersVersion: PIPELINE_MARKERS_VERSION,
    });
    // In s_merge the clock fallback credits #635 (fix round 2: no head names
    // the branch); s_review, which merged nothing, pins that the row is no head.
    expect(verdicts(store)).toBe(sessionId === "s_merge" ? 1 : 0);
    store.close();
  });

  /**
   * The store keeps another session's typed-run fork only when the run it
   * pairs with (the latest typed run of the FORK's session at or before it,
   * uuid breaking a tie) is one it loaded. Two pins on that rule.
   */
  const typedRun = (store: SqliteStore, uuid: string, sessionId: string, sec: number, declared: boolean) =>
    pipe(store, {
      uuid,
      kind: "review-typed",
      sessionId,
      timestamp: at(sec),
      ...(declared ? { prNumber: 635, repo: "=" } : {}),
      quote: declared ? "/code-review medium 635" : "/code-review medium",
    });
  const forkVerdict = (store: SqliteStore, agent: string, sessionId: string, sec: number) => {
    pipe(store, { uuid: `f_${agent}`, kind: "review-fork", sessionId, toolUseId: agent, timestamp: at(sec) });
    store.upsertReviewRun({
      agentId: agent,
      sessionId,
      timestamp: at(sec + 300),
      findingsCount: 1,
      empirical: true,
      verdictQuote: "Verdict: 1 finding",
      source: "handback",
      markersVersion: PIPELINE_MARKERS_VERSION,
    });
  };

  test("the pairing run is the latest of the fork's OWN session, not another's", () => {
    const store = seed();
    typedRun(store, "rt_a", "s_a", -7000, true);
    // s_b also named #635, then ran a bare (clock) run after s_a's declared one.
    typedRun(store, "rt_b0", "s_b", -7100, true);
    typedRun(store, "rt_b1", "s_b", -6990, false);
    forkVerdict(store, "afork_a", "s_a", -6980);
    expect(verdicts(store)).toBe(1);
    store.close();
  });

  test("two runs of one session at the same instant pair by uuid", () => {
    const store = seed();
    // Inserted bare first: the declared run wins the tie on its greater uuid.
    typedRun(store, "rt_a", "s_a", -7000, false);
    typedRun(store, "rt_b", "s_a", -7000, true);
    forkVerdict(store, "afork_t", "s_a", -6990);
    expect(verdicts(store)).toBe(1);
    store.close();
  });
});
