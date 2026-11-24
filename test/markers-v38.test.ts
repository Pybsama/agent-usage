/**
 * Markers v38 (round-19 D3): a merge or compose row is keyed by the repo gh
 * named when the session created the PR, and a squash subject may be as long
 * as a GitHub title. Each keying case is one of the 6 rows round 19 found
 * under the wrong repo, reduced.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirmationsFrom } from "../src/merge-confirm";
import { readOpencodePipeline } from "../src/opencode-pipeline";
import {
  SQUASH_SUBJECT_RE,
  newPipelineScanState,
  pipelineEventsFromEntry,
  type PipelineEvent,
  type PipelineEventKind,
} from "../src/pipeline-markers";
import { UsageScanner } from "../src/scan";

const V = ["gh", "pr", "merge"].join(" ");
const SID = "v38-session";
const AT = "/Users/rune/source/private/at-wt-c";
const TRADER = "/Users/rune/source/private/aksje-trader";
const T0 = Date.parse("2026-11-15T10:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();

const ctx = (isProjectRoot: (p: string) => boolean = () => false, fallbackProject = TRADER) => ({
  sourceFile: "probe",
  isProjectRoot,
  fallbackProject,
  host: "h",
});
const bash = (id: string, command: string) => ({ type: "tool_use", id, name: "Bash", input: { command } });
const call = (sec: number, block: { id: string }, sessionId = SID) => ({
  type: "assistant",
  uuid: `v38-${sec}-${block.id}`,
  timestamp: at(sec),
  sessionId,
  message: { role: "assistant", content: [block] },
});
const result = (sec: number, id: string, content: string, sessionId = SID) => ({
  type: "user",
  uuid: `v38-${sec}-${id}-result`,
  timestamp: at(sec),
  sessionId,
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] },
});
const run = (entries: unknown[], c = ctx(), state = newPipelineScanState()): PipelineEvent[] =>
  entries.flatMap((e) => pipelineEventsFromEntry(e, c, state));
const repoOf = (evs: PipelineEvent[], kind: PipelineEventKind) => evs.find((e) => e.kind === kind)?.repo;

const CREATE = `cd ${AT}; git push -q -u origin fix/clock 2>&1 | tail -1; gh pr create --title "Freeze the clock" --body "b"`;
const CREATED_99 = "remote: \nhttps://github.com/RuneLind/aksje-trader/pull/99\nShell cwd was reset to " + TRADER;
const MERGE_99 = `cd ${AT} && ${V} 99 --squash --subject "Freeze the clock in the /events tests (#99)" --body "b"`;
const compose = (n: number, title = "Ship it") => `pbcopy <<'EOF'\n${title} (#${n})\n\nThe body.\nEOF`;
/** The create and its result, 10 s apart, from `sec`. */
const created = (sec: number, id = "tu_create", text = CREATED_99, command = CREATE, sessionId = SID) => [
  call(sec, bash(id, command), sessionId),
  result(sec + 10, id, text, sessionId),
];

describe("v38: a merge is keyed by the repo gh named when the session created the PR", () => {
  test("a merge after `cd <worktree>` takes the created PR's repo (aksje-trader #99, at-wt-c)", () => {
    const evs = run([...created(0), call(60, bash("tu_merge", MERGE_99)), result(70, "tu_merge", "")]);
    expect(repoOf(evs, "merge-cmd")).toBe("RuneLind/aksje-trader");
    // The result half and the flags row carry the same key.
    expect(repoOf(evs, "merge-ok")).toBe("RuneLind/aksje-trader");
    expect(repoOf(evs, "verb-flags")).toBe("RuneLind/aksje-trader");
    // Without the create, the `cd` keys it, as before v38.
    expect(repoOf(run([call(60, bash("tu_merge", MERGE_99))]), "merge-cmd")).not.toBe("RuneLind/aksje-trader");
  });

  test("...also where the worktree is a project root on this host", () => {
    const evs = run([...created(0), call(60, bash("tu_merge", MERGE_99))], ctx((p) => p === AT || p === TRADER));
    expect(repoOf(evs, "merge-cmd")).toBe("RuneLind/aksje-trader");
  });

  test("a worktree whose checkout lives elsewhere (claude-skills #25 from a muninn session)", () => {
    const wt = "/Users/rune/source/private/claude-skills-wt-o10";
    const evs = run(
      [
        ...created(0, "tu_c", "https://github.com/RuneLind/claude-skills/pull/25\n", `cd ${wt} && gh pr create --fill`),
        call(900, bash("tu_m", `cd ${wt} && ${V} 25 --squash --subject "Fix sweep word edges (#25)" --body "b"`)),
      ],
      ctx((p) => p === "/Users/rune/source/private/muninn", "/Users/rune/source/private/muninn"),
    );
    expect(repoOf(evs, "merge-cmd")).toBe("RuneLind/claude-skills");
  });

  test("the merge's own -R or URL still wins", () => {
    const own = run([...created(0), call(60, bash("tu_m", `cd ${AT} && ${V} 99 -R acme/widget --squash`))]);
    expect(repoOf(own, "merge-cmd")).toBe("acme/widget");
    const url = run([...created(0), call(60, bash("tu_m", `${V} https://github.com/acme/other/pull/99 --squash`))]);
    expect(repoOf(url, "merge-cmd")).toBe("acme/other");
  });

  test("the hint is for THIS PR, from THIS session, and from before the merge", () => {
    const cdKey = repoOf(run([call(60, bash("tu_m", MERGE_99))]), "merge-cmd");
    const cases: [string, unknown[]][] = [
      ["another PR", [...created(0, "tu_c", "https://github.com/RuneLind/aksje-trader/pull/98\n"), call(60, bash("tu_m", MERGE_99))]],
      ["another session", [...created(0, "tu_c", CREATED_99, CREATE, "other"), call(60, bash("tu_m", MERGE_99))]],
      // In the file before the merge, but its result is stamped after it (a
      // parallel call): the create had not answered when the merge ran.
      ["answered after the merge", [call(0, bash("tu_c", CREATE)), result(100, "tu_c", CREATED_99), call(60, bash("tu_m", MERGE_99))]],
    ];
    for (const [label, entries] of cases) expect([label, repoOf(run(entries), "merge-cmd")]).toEqual([label, cdKey]);
  });

  test("no time window: the session created that PR, however long ago", () => {
    const evs = run([...created(0), call(6 * 3600, bash("tu_m", MERGE_99))]);
    expect(repoOf(evs, "merge-cmd")).toBe("RuneLind/aksje-trader");
  });

  test("the latest create of a number wins", () => {
    const evs = run([
      ...created(0, "tu_a", "https://github.com/acme/first/pull/99\n"),
      ...created(100, "tu_b"),
      call(200, bash("tu_m", MERGE_99)),
    ]);
    expect(repoOf(evs, "merge-cmd")).toBe("RuneLind/aksje-trader");
  });

  test("only a result that names ONE PR is a hint", () => {
    const cdKey = repoOf(run([call(60, bash("tu_m", MERGE_99))]), "merge-cmd");
    const two = CREATED_99 + "\nhttps://github.com/acme/other/pull/7\n";
    expect(repoOf(run([...created(0, "tu_c", two), call(60, bash("tu_m", MERGE_99))]), "merge-cmd")).toBe(cdKey);
    // The same PR named twice is one PR; `/pull/new/<branch>` is not a PR.
    const twice =
      "remote: Create a pull request for 'fix/clock' on GitHub by visiting:\n" +
      "remote:      https://github.com/RuneLind/aksje-trader/pull/new/fix/clock\n" +
      "https://github.com/RuneLind/aksje-trader/pull/99\nhttps://github.com/runelind/aksje-trader/pull/99\n";
    expect(repoOf(run([...created(0, "tu_c", twice), call(60, bash("tu_m", MERGE_99))]), "merge-cmd")).toBe(
      "RuneLind/aksje-trader",
    );
    // A result with no URL (the create failed) leaves nothing.
    expect(repoOf(run([...created(0, "tu_c", "error: no commits"), call(60, bash("tu_m", MERGE_99))]), "merge-cmd")).toBe(cdKey);
  });

  test("only a call that RUNS `gh pr create` is read", () => {
    const cdKey = repoOf(run([call(60, bash("tu_m", MERGE_99))]), "merge-cmd");
    const notCreates = [
      `cd ${AT} && gh pr view 99 --json url -q .url`,
      `echo "then run gh pr create and merge"`,
      `cat > /tmp/notes.md <<'EOF'\ngh pr create --fill\nEOF`,
    ];
    for (const command of notCreates) {
      const evs = run([...created(0, "tu_c", CREATED_99, command), call(60, bash("tu_m", MERGE_99))]);
      expect([command, repoOf(evs, "merge-cmd")]).toEqual([command, cdKey]);
    }
    // ...and a result claiming another call's id is not the create's.
    const stray = run([call(0, bash("tu_c", CREATE)), result(10, "tu_x", CREATED_99), call(60, bash("tu_m", MERGE_99))]);
    expect(repoOf(stray, "merge-cmd")).toBe(cdKey);
  });

  test("a numberless merge reads no created hint", () => {
    const evs = run([...created(0), call(60, bash("tu_m", `cd ${AT} && ${V} --squash`))]);
    expect(repoOf(evs, "merge-cmd")).not.toBe("RuneLind/aksje-trader");
  });
});

describe("v38: a composition is keyed the same way", () => {
  const API = "/Users/rune/source/acme/meadow-api-claude";
  const WEB_CREATE = 'git push -q -u origin HEAD 2>&1 | tail -1; gh pr create --draft --base master --title "8421 Ny vurdering" --body "b"';
  const WEB_CREATED = "remote: \nhttps://github.com/example-org/meadow-web/pull/3339\n";

  test("a compose with no cd takes the created PR's repo, not the session's (meadow-web #3339)", () => {
    const evs = run(
      [...created(0, "tu_c", WEB_CREATED, WEB_CREATE), call(40, bash("tu_p", compose(3339, "8421 Ny vurdering")))],
      ctx((p) => p === API, API),
    );
    expect(repoOf(evs, "squash-composed")).toBe("example-org/meadow-web");
    // Without the create it is the session's project, as before v38.
    expect(repoOf(run([call(40, bash("tu_p", compose(3339)))], ctx((p) => p === API, API)), "squash-composed")).toBe(API);
  });

  test("it outranks the compose's cd and a skill path hint; the compose's own URL outranks it", () => {
    const skill = { type: "tool_use", id: "tu_s", name: "Skill", input: { skill: "squash-pr-message", args: "--auto 3339 (repo /src/elsewhere)" } };
    const evs = run([
      ...created(0, "tu_c", WEB_CREATED, WEB_CREATE),
      call(20, skill),
      call(40, bash("tu_p", `cd /src/other && ${compose(3339)}`)),
    ]);
    expect(repoOf(evs, "squash-composed")).toBe("example-org/meadow-web");
    const own = run([
      ...created(0, "tu_c", WEB_CREATED, WEB_CREATE),
      call(40, bash("tu_p", `gh pr view https://github.com/acme/own/pull/3339 --json title && ${compose(3339)}`)),
    ]);
    expect(repoOf(own, "squash-composed")).toBe("acme/own");
  });

  test("past the 20-minute hint window too", () => {
    const evs = run([...created(0, "tu_c", WEB_CREATED, WEB_CREATE), call(3 * 3600, bash("tu_p", compose(3339)))], ctx(() => false, API));
    expect(repoOf(evs, "squash-composed")).toBe("example-org/meadow-web");
  });
});

describe("v38: the created hint survives a scan increment", () => {
  const lines = (entries: unknown[]) => entries.map((e) => JSON.stringify(e)).join("\n") + "\n";

  test("the create and its result in the file's head key a merge in a later read, and the head is read once", () => {
    let reads = 0;
    const state = newPipelineScanState([], () => {
      reads++;
      return lines(created(0));
    });
    expect(repoOf(run([call(60, bash("tu_m", MERGE_99))], ctx(), state), "merge-cmd")).toBe("RuneLind/aksje-trader");
    run([call(90, bash("tu_p", compose(99)))], ctx(), state);
    expect(reads).toBe(1);
  });

  test("the create in the head and its result in this read still pair", () => {
    const state = newPipelineScanState([], () => lines([call(0, bash("tu_create", CREATE))]));
    const evs = run([result(10, "tu_create", CREATED_99), call(60, bash("tu_m", MERGE_99))], ctx(), state);
    expect(repoOf(evs, "merge-cmd")).toBe("RuneLind/aksje-trader");
  });

  test("...but a result whose call the head does not hold as a create is no hint", () => {
    const cdKey = repoOf(run([call(60, bash("tu_m", MERGE_99))]), "merge-cmd");
    const state = newPipelineScanState([], () => lines([call(0, bash("tu_view", `cd ${AT} && gh pr view 99 --json url`))]));
    const evs = run([result(10, "tu_view", CREATED_99), call(60, bash("tu_m", MERGE_99))], ctx(), state);
    expect(repoOf(evs, "merge-cmd")).toBe(cdKey);
  });

  test("through the real scanner: create in one read, merge in the next", () => {
    const dir = mkdtempSync(join(tmpdir(), "cu-v38-"));
    try {
      const scanner = new UsageScanner({ isProjectRoot: (p) => p === TRADER });
      const proj = join(dir, "-Users-rune-source-private-aksje-trader");
      mkdirSync(proj, { recursive: true });
      const sid = "a1b2c3d4-0000-4000-8000-000000000099";
      const file = join(proj, `${sid}.jsonl`);
      const withCwd = (e: object) => JSON.stringify({ ...e, sessionId: sid, cwd: TRADER });
      writeFileSync(file, created(0).map(withCwd).join("\n") + "\n");
      scanner.scan([{ dir, host: "h" }]);
      appendFileSync(file, withCwd(call(60, bash("tu_m", MERGE_99))) + "\n");
      const later = new Date(Date.now() + 5_000);
      utimesSync(file, later, later);
      scanner.scan([{ dir, host: "h" }]);
      const merges = [...scanner.pipelineEvents.values()].filter((e) => e.kind === "merge-cmd");
      expect(merges.map((e) => [e.prNumber, e.repo])).toEqual([[99, "RuneLind/aksje-trader"]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("v38: opencode reads the create's output", () => {
  const API = "/repo/meadow-api";
  let dir: string;
  let ocPath: string;
  let db: Database;
  let n = 0;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-usage-opencode-v38-"));
    ocPath = join(dir, "opencode.db");
    db = new Database(ocPath, { create: true });
    db.exec(`CREATE TABLE session (id text PRIMARY KEY, parent_id text, directory text, title text, time_created int);
             CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created int, time_updated int, data text);
             CREATE TABLE part (id text PRIMARY KEY, message_id text, session_id text,
                                time_created int, time_updated int, data text);`);
    db.query("INSERT INTO session VALUES (?, ?, ?, ?, ?)").run("ses_root", null, API, "t", 0);
    n = 0;
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const part = (ms: number, command: string, output: string, updated = ms + 1000, session = "ses_root") => {
    n++;
    const msg = `msg_${String(n).padStart(4, "0")}`;
    db.query("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
      msg,
      session,
      ms,
      updated,
      JSON.stringify({ role: "assistant", path: { cwd: API, root: API }, time: { created: ms } }),
    );
    db.query("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)").run(
      `prt_${String(n).padStart(4, "0")}`,
      msg,
      session,
      ms,
      updated,
      JSON.stringify({
        type: "tool",
        tool: "bash",
        callID: `toolu_${ms}`,
        state: { status: "completed", input: { command }, output, metadata: { exit: 0 }, time: { start: ms, end: ms + 2000 } },
      }),
    );
  };
  const read = (since?: number) =>
    readOpencodePipeline(ocPath, {
      host: "macpro",
      isProjectRoot: (p) => p === API,
      ...(since !== undefined ? { sinceTimeUpdated: since } : {}),
    });
  const composed = (events: PipelineEvent[]) =>
    events.filter((e) => e.kind === "squash-composed").map((e) => [e.prNumber, e.repo]);
  const OUT = "remote: \nhttps://github.com/example-org/meadow-web/pull/3339\n";

  test("a compose after the session's own `gh pr create` takes the created PR's repo", () => {
    part(T0, "git push -q -u origin HEAD; gh pr create --draft --title t --body b", OUT);
    part(T0 + 40_000, compose(3339, "8421 Ny vurdering"), "");
    expect(composed(read().events)).toEqual([[3339, "example-org/meadow-web"]]);
  });

  test("...and a create the window does not reach, read from the session's head", () => {
    const old = T0 - 3 * 3_600_000;
    part(T0 - 600_000, "gh pr create --draft --title t --body b", OUT, old);
    part(T0, compose(3339), "");
    expect(composed(read(T0 - 3_600_000).events)).toEqual([[3339, "example-org/meadow-web"]]);
  });

  test("a fork made after the parent's finished `gh pr create` reads the copied create's output", () => {
    // opencode copies every part into the fork, under the call's own start, so
    // the create's copy started before the fork existed: hints only, result included.
    const create = "git push -q -u origin HEAD; gh pr create --draft --title t --body b";
    part(T0, create, OUT);
    db.query("INSERT INTO session VALUES (?, ?, ?, ?, ?)").run("ses_fork", null, API, "fork", T0 + 30_000);
    part(T0, create, OUT, T0 + 31_000, "ses_fork");
    part(T0 + 40_000, compose(3339), "", undefined, "ses_fork");
    expect(composed(read().events)).toEqual([[3339, "example-org/meadow-web"]]);
  });

  test("without a create the compose keeps the session's directory", () => {
    part(T0, "gh pr view 3339 --json url -q .url", OUT);
    part(T0 + 40_000, compose(3339), "");
    expect(composed(read().events)).toEqual([[3339, API]]);
  });
});

describe("v38: a squash subject is bounded by GitHub's title limit", () => {
  const S865 =
    "Keep keyboard focus on /summaries/discover through Undo, Summarize, Try again and re-renders (#865)";

  test("the pattern takes a title of up to 256 characters and no more", () => {
    expect(SQUASH_SUBJECT_RE.exec(S865)?.[1]).toBe("865");
    expect(SQUASH_SUBJECT_RE.test("T".repeat(256) + " (#7)")).toBe(true);
    // Past the limit it is prose that happens to end in a number.
    expect(SQUASH_SUBJECT_RE.test("T".repeat(257) + " (#7)")).toBe(false);
  });

  test("a compose of muninn #865's 92-character subject mints its event and its gate", () => {
    const gate = "# gate: Review floor: code-reviewer (0 defects) + empirical: discover e2e 46/46, tsc clean";
    const evs = run([call(0, bash("tu_p", `${gate}\npbcopy <<'EOF'\n${S865}\n\nFix the five focus defects.\nEOF\npbpaste | head -3`))]);
    expect(evs.find((e) => e.kind === "squash-composed")).toMatchObject({ prNumber: 865 });
    expect(evs.some((e) => e.kind === "gate-review-floor" && e.toolUseId === "tu_p")).toBe(true);
  });

  test("the landed commit of a long subject confirms its PR", () => {
    const got = confirmationsFrom("/src/muninn", [{ sha: "18461473", subject: S865 }], "2026-11-16T00:00:00Z");
    expect(got.map((c) => c.prNumber)).toEqual([865]);
  });

  test("a create&&merge compound reads its number off a long --subject", () => {
    const evs = run([call(0, bash("tu_m", `gh pr create --fill && ${V} --squash --subject "${S865}"`))]);
    expect(evs.find((e) => e.kind === "merge-cmd")?.prNumber).toBe(865);
  });
});

// --- Fix round 1 -----------------------------------------------------------

const MUNINN = "/Users/rune/source/private/muninn";
const WT_O10 = "/Users/rune/source/private/claude-skills-wt-o10";
const MERGE_25 = `cd ${WT_O10} && ${V} 25 --squash --subject "Fix sweep word edges (#25)" --body "b"`;
const inMuninn = () => ctx((p) => p === MUNINN, MUNINN);
/** The harness's own line for a PR the session works on: no uuid, no message. */
const prLink = (sec: number, repo: string, pr: number, sessionId = SID) => ({
  type: "pr-link",
  sessionId,
  prNumber: pr,
  prUrl: `https://github.com/${repo}/pull/${pr}`,
  prRepository: repo,
  timestamp: at(sec),
});

describe("v38: a PR a subagent created is named by the harness's pr-link line", () => {
  // Session 90bec152: the `gh pr create` for claude-skills #25 ran in a
  // subagent's transcript; the main transcript holds only the pr-link line.
  test("claude-skills #25: no create in the main transcript, then the merge from a worktree", () => {
    const evs = run(
      [prLink(0, "RuneLind/claude-skills", 25), call(900, bash("tu_m", MERGE_25)), result(905, "tu_m", "")],
      inMuninn(),
    );
    expect(repoOf(evs, "merge-cmd")).toBe("RuneLind/claude-skills");
    expect(repoOf(evs, "merge-ok")).toBe("RuneLind/claude-skills");
    // Without the line the `cd` keys it, as before v38.
    expect(repoOf(run([call(900, bash("tu_m", MERGE_25))], inMuninn()), "merge-cmd")).toBe(WT_O10);
  });

  test("a compose takes it too, and the line itself mints no event", () => {
    const evs = run([prLink(0, "example-org/meadow-web", 3339), call(40, bash("tu_p", compose(3339)))], inMuninn());
    expect(evs.map((e) => e.kind)).toContain("squash-composed");
    expect(repoOf(evs, "squash-composed")).toBe("example-org/meadow-web");
    expect(run([prLink(0, "example-org/meadow-web", 3339)], inMuninn())).toEqual([]);
  });

  test("the line is for THIS PR, from THIS session, from before the merge, and well-formed", () => {
    const merge = call(900, bash("tu_m", MERGE_25));
    const ok = prLink(0, "RuneLind/claude-skills", 25);
    expect(repoOf(run([ok, merge], inMuninn()), "merge-cmd")).toBe("RuneLind/claude-skills");
    const cases: [string, unknown][] = [
      ["another PR", prLink(0, "RuneLind/claude-skills", 24)],
      ["another session", prLink(0, "RuneLind/claude-skills", 25, "other")],
      ["after the merge", prLink(901, "RuneLind/claude-skills", 25)],
      ["no timestamp", { ...ok, timestamp: undefined }],
      ["a repository that is no owner/repo", { ...ok, prRepository: "claude-skills" }],
      ["a number that is no PR number", { ...ok, prNumber: "25" }],
      ["another entry type", { ...ok, type: "pr-note" }],
    ];
    for (const [label, line] of cases) expect([label, repoOf(run([line, merge], inMuninn()), "merge-cmd")]).toEqual([label, WT_O10]);
  });

  test("the latest of a create result and a pr-link wins", () => {
    const evs = run(
      [...created(0, "tu_c", "https://github.com/acme/first/pull/25\n"), prLink(100, "RuneLind/claude-skills", 25), call(900, bash("tu_m", MERGE_25))],
      inMuninn(),
    );
    expect(repoOf(evs, "merge-cmd")).toBe("RuneLind/claude-skills");
  });

  test("a pr-link line in the file's head keys a merge in a later read", () => {
    const state = newPipelineScanState([], () => JSON.stringify(prLink(0, "RuneLind/claude-skills", 25)) + "\n");
    expect(repoOf(run([call(900, bash("tu_m", MERGE_25))], inMuninn(), state), "merge-cmd")).toBe("RuneLind/claude-skills");
  });

  test("through the real scanner: the pr-link line and the merge in one file", () => {
    const dir = mkdtempSync(join(tmpdir(), "cu-v38-link-"));
    try {
      const scanner = new UsageScanner({ isProjectRoot: (p) => p === MUNINN });
      const proj = join(dir, "-Users-rune-source-private-muninn");
      mkdirSync(proj, { recursive: true });
      const sid = "a1b2c3d4-0000-4000-8000-000000000025";
      const withCwd = (e: object) => JSON.stringify({ ...e, sessionId: sid, cwd: MUNINN });
      writeFileSync(
        join(proj, `${sid}.jsonl`),
        [JSON.stringify(prLink(0, "RuneLind/claude-skills", 25, sid)), withCwd(call(900, bash("tu_m", MERGE_25)))].join("\n") + "\n",
      );
      scanner.scan([{ dir, host: "h" }]);
      const merges = [...scanner.pipelineEvents.values()].filter((e) => e.kind === "merge-cmd");
      expect(merges.map((e) => [e.prNumber, e.repo])).toEqual([[25, "RuneLind/claude-skills"]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("v38: the created repo corrects a directory key that names another repo, and nothing else", () => {
  const CREATED_7 = "https://github.com/RuneLind/muninn/pull/7\n";
  const merge7 = (prefix = "") => `${prefix}${V} 7 --squash --subject "Ship it (#7)" --body "b"`;

  test("a session that creates and merges in its own checkout keeps the checkout's key, as before v38", () => {
    const evs = run(
      [
        ...created(0, "tu_c", CREATED_7, "gh pr create --fill"),
        call(60, bash("tu_p", compose(7))),
        call(90, bash("tu_m", merge7())),
        result(95, "tu_m", ""),
      ],
      inMuninn(),
    );
    expect(repoOf(evs, "squash-composed")).toBe(MUNINN);
    expect(repoOf(evs, "merge-cmd")).toBe(MUNINN);
    expect(repoOf(evs, "merge-ok")).toBe(MUNINN);
  });

  test("...and so does a `cd` into a checkout named like the repo, whatever the letter case", () => {
    const from = ctx((p) => p === TRADER || p === "/src/Muninn", TRADER);
    const evs = run([...created(0, "tu_c", CREATED_7, "cd /src/Muninn && gh pr create --fill"), call(90, bash("tu_m", merge7("cd /src/Muninn && ")))], from);
    expect(repoOf(evs, "merge-cmd")).toBe("/src/Muninn");
    // ...on the slug's side too.
    const slug = run(
      [...created(0, "tu_c", "https://github.com/RuneLind/MUNINN/pull/7\n", "gh pr create --fill"), call(90, bash("tu_m", merge7()))],
      inMuninn(),
    );
    expect(repoOf(slug, "merge-cmd")).toBe(MUNINN);
  });

  test("...and a session standing in a `.claude/worktrees/` worktree of that checkout", () => {
    const wt = "/src/muninn/.claude/worktrees/nervous-liskov";
    const entries = [...created(0, "tu_c", CREATED_7, "gh pr create --fill"), call(90, bash("tu_m", merge7()))];
    const plain = repoOf(run([call(90, bash("tu_m", merge7()))], ctx((p) => p === wt, wt)), "merge-cmd");
    expect(repoOf(run(entries, ctx((p) => p === wt, wt)), "merge-cmd")).toBe(plain!);
    expect(plain).toStartWith("/src/muninn");
  });

  test("a checkout `repoKeyOf` maps to the created repo keeps its key (a clone under another name)", () => {
    const skills = "/Users/rune/.claude/skills";
    const repoKeyOf = (r: string) => (r === "RuneLind/claude-skills" ? skills : r);
    const c = { ...ctx((p) => p === skills, skills), repoKeyOf };
    const entries = [
      ...created(0, "tu_c", "https://github.com/RuneLind/claude-skills/pull/20\n", "gh pr create --fill"),
      call(90, bash("tu_m", `${V} 20 --squash --subject "Ship it (#20)" --body "b"`)),
    ];
    expect(repoOf(run(entries, c), "merge-cmd")).toBe(skills);
    // With no such mapping the folder name `skills` does not name `claude-skills`.
    expect(repoOf(run(entries, ctx((p) => p === skills, skills)), "merge-cmd")).toBe("RuneLind/claude-skills");
  });

  test("a `<repo>-wt-x` sibling is corrected: the folder name is not the repo's", () => {
    const wt = "/src/muninn-wt-a";
    const evs = run(
      [...created(0, "tu_c", CREATED_7, `cd ${wt} && gh pr create --fill`), call(90, bash("tu_m", merge7(`cd ${wt} && `)))],
      ctx((p) => p === TRADER || p === wt, TRADER),
    );
    expect(repoOf(evs, "merge-cmd")).toBe("RuneLind/muninn");
  });

  test("a /squash-pr-message URL for a same-numbered PR of another repo outranks the created repo", () => {
    const skill = {
      type: "tool_use",
      id: "tu_s",
      name: "Skill",
      input: { skill: "squash-pr-message", args: "https://github.com/RuneLind/muninn/pull/12" },
    };
    const evs = run(
      [
        ...created(0, "tu_c", "https://github.com/RuneLind/claude-skills/pull/12\n", "cd /Users/rune/.claude/skills && gh pr create --fill"),
        call(20, skill),
        call(40, bash("tu_p", compose(12, "Ship muninn thing"))),
      ],
      inMuninn(),
    );
    expect(repoOf(evs, "squash-composed")).toBe("RuneLind/muninn");
  });

  test("...and so does a `gh pr view <N> -R` of it inside the hint window", () => {
    const evs = run(
      [
        ...created(0, "tu_c", "https://github.com/RuneLind/claude-skills/pull/12\n", "cd /Users/rune/.claude/skills && gh pr create --fill"),
        call(20, bash("tu_v", "gh pr view 12 -R acme/viewed --json title")),
        call(40, bash("tu_p", compose(12))),
      ],
      ctx(() => false, "/Users/rune"),
    );
    expect(repoOf(evs, "squash-composed")).toBe("acme/viewed");
  });
});

describe("v38: a sidechain `gh pr create` in the main file is read the same in the head and in this read", () => {
  // Fix round 1: the head read took a sidechain call's create, this read never
  // does (it reads tool calls only off the model's own turns), so the key
  // depended on where a scan increment fell.
  const side = (e: object) => ({ ...e, isSidechain: true });
  const lines = (entries: unknown[]) => entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  const merge = call(60, bash("tu_m", MERGE_99));
  const cdKey = repoOf(run([merge]), "merge-cmd");

  test("whole file, both in the head, and split between the call and its result", () => {
    const [c, r] = created(0).map(side);
    expect(repoOf(run([c, r, merge]), "merge-cmd")).toBe(cdKey!);
    const bothInHead = newPipelineScanState([], () => lines([c, r]));
    expect(repoOf(run([merge], ctx(), bothInHead), "merge-cmd")).toBe(cdKey!);
    const callInHead = newPipelineScanState([], () => lines([c]));
    expect(repoOf(run([r, merge], ctx(), callInHead), "merge-cmd")).toBe(cdKey!);
  });

  test("a meta or API-error entry's create is no hint either, in the head as in this read", () => {
    for (const flag of ["isMeta", "isApiErrorMessage"]) {
      const [c, r] = created(0).map((e) => ({ ...e, [flag]: true }));
      expect([flag, repoOf(run([c, r, merge]), "merge-cmd")]).toEqual([flag, cdKey!]);
      const bothInHead = newPipelineScanState([], () => lines([c, r]));
      expect([flag, repoOf(run([merge], ctx(), bothInHead), "merge-cmd")]).toEqual([flag, cdKey!]);
    }
  });

  test("the session's own create in the head still pairs", () => {
    const state = newPipelineScanState([], () => lines(created(0)));
    expect(repoOf(run([merge], ctx(), state), "merge-cmd")).toBe("RuneLind/aksje-trader");
  });
});

describe("v38: a pr-link line does not move a merge off a checkout the command stood in", () => {
  // Fix round 2. A pr-link line also names PRs the session only looked at, and
  // gh resolves a bare merge's repo from the directory it runs in.
  const API = "/Users/rune/source/acme/meadow-api";
  const WEB_LINK = prLink(0, "example-org/meadow-web", 3550);
  const merge = (prefix = "") => `${prefix}${V} 3550 --squash --subject "8300 Fiks (#3550)" --body "b"`;
  const inApi = () => ctx((p) => p === API, API);

  test("a bare merge in the session's own checkout keeps the checkout, with or without repoPaths", () => {
    expect(repoOf(run([WEB_LINK, call(60, bash("tu_m", merge()))], inApi()), "merge-cmd")).toBe(API);
    const repoKeyOf = (r: string) => (r === "example-org/meadow-api" ? API : r === "example-org/meadow-web" ? "/Users/rune/source/acme/meadow-web" : r);
    // ...known only through `repoPaths`: no project root on a host without the checkout.
    const known = { ...ctx(() => false, API), repoKeyOf, isKnownRepo: (p: string) => p === API };
    expect(repoOf(run([WEB_LINK, call(60, bash("tu_m", merge()))], known), "merge-cmd")).toBe(API);
  });

  test("a home container or a directory nothing knows is no repository: the line corrects a bare merge there", () => {
    const home = ctx((p) => p === "/Users/rune", "/Users/rune");
    expect(repoOf(run([WEB_LINK, call(60, bash("tu_m", merge()))], home), "merge-cmd")).toBe("example-org/meadow-web");
    const nowhere = ctx(() => false, "/private/tmp/scratch-x");
    expect(repoOf(run([WEB_LINK, call(60, bash("tu_m", merge()))], nowhere), "merge-cmd")).toBe("example-org/meadow-web");
  });

  test("...and so does a `cd` into a checkout this host knows, or into a directory inside it", () => {
    const from = ctx((p) => p === API || p === MUNINN, MUNINN);
    expect(repoOf(run([WEB_LINK, call(60, bash("tu_m", merge(`cd ${API} && `)))], from), "merge-cmd")).toBe(API);
    expect(repoOf(run([WEB_LINK, call(60, bash("tu_m", merge(`cd ${API}/app && `)))], from), "merge-cmd")).toBe(API);
    // ...or into a worktree the cd rules fold onto it by name.
    expect(repoOf(run([WEB_LINK, call(60, bash("tu_m", merge(`cd ${API}-wt-a && `)))], from), "merge-cmd")).toBe(API);
    expect(repoOf(run([WEB_LINK, call(60, bash("tu_m", merge(`cd ${API}-wt-a/ && `)))], from), "merge-cmd")).toBe(API);
    expect(repoOf(run([WEB_LINK, call(60, bash("tu_m", merge(`cd ${API}-worktrees/a && `)))], from), "merge-cmd")).toBe(API);
    // A directory that merely starts with the checkout's path is another
    // directory: here it resolves to the session's project through its container.
    const acme = ctx((p) => p === API || p === "/Users/rune/source/acme", API);
    expect(repoOf(run([call(60, bash("tu_m", merge(`cd ${API}2 && `)))], acme), "merge-cmd")).toBe(API);
    expect(repoOf(run([WEB_LINK, call(60, bash("tu_m", merge(`cd ${API}2 && `)))], acme), "merge-cmd")).toBe("example-org/meadow-web");
  });

  test("a create result still corrects such a key: the session opened that PR itself", () => {
    const evs = run(
      [...created(0, "tu_c", "https://github.com/example-org/meadow-web/pull/3550\n", "gh pr create --fill"), call(60, bash("tu_m", merge()))],
      inApi(),
    );
    expect(repoOf(evs, "merge-cmd")).toBe("example-org/meadow-web");
  });

  test("a `cd` the rules resolved to the session's project is no such evidence (claude-skills #25 as the mini read it)", () => {
    // No such directory on the reading host: the key walked up to the
    // container and fell back to the session's project.
    const mini = ctx((p) => p === MUNINN || p === "/Users/rune/source/private", MUNINN);
    expect(repoOf(run([call(900, bash("tu_m", MERGE_25))], mini), "merge-cmd")).toBe(MUNINN);
    const evs = run([prLink(0, "RuneLind/claude-skills", 25), call(900, bash("tu_m", MERGE_25))], mini);
    expect(repoOf(evs, "merge-cmd")).toBe("RuneLind/claude-skills");
  });

  test("a `cd` whose directory cannot be read is no such evidence either", () => {
    const evs = run([WEB_LINK, call(60, bash("tu_m", merge("cd ~other/web && ")))], inApi());
    expect(repoOf(evs, "merge-cmd")).toBe("example-org/meadow-web");
  });

  test("a composition is no gh command: the line corrects its key from any directory", () => {
    expect(repoOf(run([WEB_LINK, call(40, bash("tu_p", compose(3550)))], inApi()), "squash-composed")).toBe("example-org/meadow-web");
  });
});

describe("v38 class check: when a pr-link line corrects a merge's directory key, the whole table", () => {
  // Fix rounds 1 and 2 each got one edge of this rule wrong, so the rule is
  // pinned as its state space: what the reader has of the shell's directory,
  // by what the directory key is. The line corrects the key unless the command
  // stood in a checkout; a create result corrects it in every row.
  const API = "/Users/rune/source/acme/meadow-api";
  const EMPLOYER = "/Users/rune/source/acme";
  const WEB = `${EMPLOYER}/meadow-web`;
  const WT = `${API}-wt-b`;
  const SLUG = "example-org/meadow-web";
  const roots = (...r: string[]) => (p: string) => r.includes(p);
  const merge = (prefix: string) => `${prefix}${V} 3550 --squash --subject "8300 Fiks (#3550)" --body "b"`;
  const inApi = () => ctx(roots(API), API);
  const fromMuninn = (...r: string[]) => ctx(roots(MUNINN, ...r), MUNINN);
  const knows = (...r: string[]) => ({ ...ctx(roots(), MUNINN), isKnownRepo: (p: string) => r.includes(p) });
  type Row = [
    name: string,
    c: ReturnType<typeof ctx> & { isKnownRepo?: (p: string) => boolean },
    prefix: string,
    corrects: boolean,
    workdir?: string,
  ];
  const rows: Row[] = [
    // The command stood in a checkout: the line does not correct.
    ["no cd, in a checkout", inApi(), "", false],
    ["no cd, in a checkout only repoPaths know", { ...ctx(roots(), API), isKnownRepo: (p) => p === API }, "", false],
    ["no cd, in a worktree whose checkout is a repo here", ctx(roots(API, WT), WT), "", false],
    ["no cd, in a worktree repoPaths know", { ...ctx(roots(AT), AT), isKnownRepo: (p) => p === AT }, "", false],
    ["cd to the checkout", fromMuninn(API), `cd ${API} && `, false],
    ["cd into the checkout", fromMuninn(API), `cd ${API}/app && `, false],
    ["cd to a sibling worktree folded onto it", fromMuninn(API), `cd ${API}-wt-a && `, false],
    ["cd to that worktree, trailing slash", fromMuninn(API), `cd ${API}-wt-a/ && `, false],
    ["cd to a -worktrees worktree folded onto it", fromMuninn(API), `cd ${API}-worktrees/a && `, false],
    ["cd to a worktree that is a root here, its checkout too", fromMuninn(API, WT), `cd ${WT} && `, false],
    ["an unread cd, then a cd to the checkout", fromMuninn(API), `cd $X && cd ${API} && `, false],
    ["a cd in an earlier segment's argument is no cd", inApi(), `echo cd && `, false],
    ["a call's workdir in the checkout", knows(API), "", false, API],
    ["a workdir in the checkout, then a relative cd inside it", knows(API), "cd app && ", false, API],
    // The key is no checkout: the line corrects.
    ["no cd, in a worktree whose checkout is no repo here", ctx(roots(AT), AT), "", true],
    ["cd to such a worktree", fromMuninn(AT), `cd ${AT} && `, true],
    ["cd to such a worktree, its checkout a root under another name", fromMuninn(AT, TRADER), `cd ${AT} && `, true],
    ["cd to a -worktrees worktree that is a root, its checkout no repo here", fromMuninn(`${EMPLOYER}/x-worktrees/a`), `cd ${EMPLOYER}/x-worktrees/a && `, true],
    ["no cd, in a home container", ctx(roots("/Users/rune"), "/Users/rune"), "", true],
    ["no cd, in a directory nothing knows", ctx(roots(), "/private/tmp/scratch-x"), "", true],
    // The shell's directory is elsewhere, or the reader cannot read it: the line corrects.
    ["cd elsewhere, resolved to the session's project", ctx(roots(API, EMPLOYER), API), `cd ${API}2 && `, true],
    ["cd ~user", inApi(), "cd ~other/web && ", true],
    ["a relative cd up", inApi(), "cd ../meadow-web && ", true],
    ["a relative cd down", inApi(), "cd app && ", true],
    ["cd $VAR", inApi(), "cd $WEB && ", true],
    ["cd with a redirect", inApi(), `cd ${WEB} 2>/dev/null && `, true],
    ["cd with no argument", inApi(), "cd && ", true],
    ["cd -", inApi(), "cd - && ", true],
    ["pushd", inApi(), `pushd ${WEB} && `, true],
    ["popd", inApi(), "popd && ", true],
    ["a cd to the checkout, then an unread cd", fromMuninn(API), `cd ${API} && cd .. && `, true],
    ["an unread cd after a newline", inApi(), "true\ncd $WEB\n", true],
    ["an unread cd in a subshell with the merge", inApi(), "(cd $WEB && ", true],
    ["a workdir in the checkout, then a relative cd out of it", knows(API), "cd ../meadow-web && ", true, API],
    ["a workdir in the checkout, then an unread cd", knows(API), "cd $WEB && ", true, API],
  ];

  for (const [name, c, prefix, corrects, workdir] of rows) {
    test(`${name}: the line ${corrects ? "corrects" : "does not correct"}`, () => {
      const plain = bash("tu_m", merge(prefix));
      const inDir = { ...plain, input: { ...plain.input, workdir } };
      const m = call(60, workdir === undefined ? plain : inDir);
      const base = repoOf(run([m], c), "merge-cmd");
      // The directory rules alone never give the slug, so a correction shows.
      expect(base).not.toBe(SLUG);
      expect(repoOf(run([prLink(0, SLUG, 3550), m], c), "merge-cmd")).toBe(corrects ? SLUG : base!);
      // A create result corrects every row, and no hint leaves every row alone.
      const made = created(0, "tu_c", `https://github.com/${SLUG}/pull/3550\n`, "gh pr create --fill");
      expect(repoOf(run([...made, m], c), "merge-cmd")).toBe(SLUG);
      // Another PR's line is no hint for this one.
      expect(repoOf(run([prLink(0, SLUG, 3551), m], c), "merge-cmd")).toBe(base!);
    });
  }

  test("a directory change after the merge is not the merge's directory", () => {
    const after = call(60, bash("tu_m", `${merge("")} && cd $WEB && pushd ${WEB}`));
    expect(repoOf(run([prLink(0, SLUG, 3550), after], inApi()), "merge-cmd")).toBe(API);
  });

  test("a subagent's PR merged from its worktree, where the worktree is a root here (aksje-trader #99)", () => {
    const here = ctx(roots(AT, TRADER), TRADER);
    expect(repoOf(run([call(60, bash("tu_m", MERGE_99))], here), "merge-cmd")).toBe(AT);
    const evs = run([prLink(0, "RuneLind/aksje-trader", 99), call(60, bash("tu_m", MERGE_99))], here);
    expect(repoOf(evs, "merge-cmd")).toBe("RuneLind/aksje-trader");
  });
});
