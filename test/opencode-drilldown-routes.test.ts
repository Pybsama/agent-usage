// PR 5's WIRING: the four drill-down routes that now have two transcript
// sources, exercised through a real server.
//
// SEPARATE FROM `opencode-drilldown.test.ts` on purpose. That file tests the
// mapper and imports it; this one imports nothing PR 5 added, so every
// assertion here is a statement about the HTTP contract that could be made —
// and was made, red — against the code before this PR existed. What it pins is
// the half a mapper test cannot see: the dispatch. Three conditions decide
// whether a session is served from opencode's database, and each of them
// failing open is a different, plausible-looking bug —
//
//   * a Claude session served from opencode's `part` table (wrong provider),
//   * an opencode session served from it on a host that has no such database
//     (the mini, where the feature must be inert),
//   * a 500 on a session page because someone else's live database moved.
//
// so each has a test here rather than in the mapper's file.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ingestOpencode } from "../src/opencode-scan";
import { UsageScanner } from "../src/scan";
import { startServer, type RunningServer } from "../src/server";
import { SqliteStore } from "../src/store";

const FIXTURES = join(import.meta.dir, "fixtures", "opencode");
/** The opencode session with a conversation in it (see `opencode-parts.sql`). */
const OC_SESSION = "ses_drilldownrootxxxxxxxxxxxxx";
/** An opencode session with usage rows but NO parts — the base fixture's root. */
const OC_QUIET = "ses_fixturerootmainxxxxxxxxxxx";
/**
 * The session whose `part.time_created` is a bulk value three weeks after the
 * conversation — see `opencode-parts.sql`. Stamps read off that column put every
 * prompt AFTER every usage row, which files the whole session in
 * `preFirstPrompt` and shows `$0.00` against each prompt, silently.
 */
const OC_CLOCK = "ses_drilldownclockxxxxxxxxxxxx";
/** The drill-down session's child, filed under the root as an `agent_id`. */
const OC_CHILD = "ses_drilldownchildxxxxxxxxxxxx";
/**
 * An opencode session id that ALSO carries a Claude row — and a Claude row with
 * an `agent_id`, so `sessionTranscriptFiles` hands back an empty (main-loop)
 * file list and the provider check is the only thing left standing between the
 * two corpora. The one shape that tells the dispatch's two guards apart.
 */
const MIXED = "ses_fixturerootworktreexxxxxxx";
/** The opencode session whose assistant printed two checkpoints (`opencode-parts.sql`). */
const OC_HANDOFF = "ses_drilldownhandoffxxxxxxxxxx";
const OC_HANDOFF_TEXT =
  "Resume the opencode handoff reader at phase 2.\n\nRead /repo/example/plan.md first.";
/** A Claude session whose first typed prompt is that handoff, pasted. */
const CLAUDE_RAN_HANDOFF = "claude-ran-oc-handoff";
/** A Claude session with a real transcript, for the no-regression differential. */
const CLAUDE_SESSION = "claude-drilldown-sess";
const CLAUDE_ROOT = "/repo/example";

let dir: string;
let ocPath: string;
let store: SqliteStore;
/** The server that HAS an opencode database configured — macpro's shape. */
let withOc: RunningServer;
/** The same store with the feature off — the mini's shape. */
let withoutOc: RunningServer;
let ocBase = "";
let plainBase = "";

/** One assistant transcript line, the shape `parse.ts` reads. */
const said = (text: string, i: number) =>
  JSON.stringify({
    type: "assistant",
    sessionId: CLAUDE_SESSION,
    uuid: `u-${i}`,
    timestamp: `2026-08-25T10:0${i}:00.000Z`,
    cwd: CLAUDE_ROOT,
    requestId: `req-${i}`,
    message: {
      id: `msg-${i}`,
      role: "assistant",
      model: "claude-opus-4-8",
      content: [{ type: "text", text }],
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  });
const typed = (text: string, i: number) =>
  JSON.stringify({
    type: "user",
    sessionId: CLAUDE_SESSION,
    uuid: `uu-${i}`,
    timestamp: `2026-08-25T10:0${i}:00.000Z`,
    cwd: CLAUDE_ROOT,
    message: { role: "user", content: text },
  });

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-oc-routes-"));
  ocPath = join(dir, "opencode.db");
  const oc = new Database(ocPath, { create: true });
  oc.exec(readFileSync(join(FIXTURES, "opencode-sanitized.sql"), "utf8"));
  oc.exec(readFileSync(join(FIXTURES, "opencode-parts.sql"), "utf8"));
  oc.close();

  // A real Claude transcript beside the opencode rows, so the differential
  // below compares two servers on a session that actually has content.
  const projects = join(dir, "projects");
  const proj = join(projects, "-repo-example");
  mkdirSync(proj, { recursive: true });
  writeFileSync(
    join(proj, `${CLAUDE_SESSION}.jsonl`),
    [
      typed("what does this repo do?", 1),
      said("It parses transcripts.", 2),
      said("```handoff\nResume the Claude side.\n```", 3),
    ].join("\n") + "\n",
  );
  // A later Claude session that pasted the opencode handoff as its first prompt.
  writeFileSync(
    join(proj, `${CLAUDE_RAN_HANDOFF}.jsonl`),
    JSON.stringify({
      type: "user",
      sessionId: CLAUDE_RAN_HANDOFF,
      uuid: "uu-ran",
      timestamp: "2026-09-02T10:00:00.000Z",
      cwd: CLAUDE_ROOT,
      message: { role: "user", content: OC_HANDOFF_TEXT },
    }) + "\n",
  );

  store = new SqliteStore(join(dir, "usage.db"), {
    host: "macpro",
    knownHosts: ["mini", "macpro"],
  });
  new UsageScanner({
    isProjectRoot: (p) => p === CLAUDE_ROOT,
    cursors: store,
    rows: store,
    links: store,
    tags: store,
    text: store,
  }).scan([projects]);
  ingestOpencode(store, ocPath, {
    host: "macpro",
    isProjectRoot: (p) => p === "/repo/example" || p === "/repo/example-claude",
    warn: () => {},
  });

  // The mixed session: one Claude SUBAGENT row filed under an opencode session
  // id. Its `agent_id` keeps it out of the main-loop file list, so the only
  // thing that can still refuse the opencode reader is the provider check.
  store.upsert({
    dedupKey: "mixed-1 ",
    messageId: "mixed-1",
    requestId: null,
    timestamp: "2026-06-01T00:00:00.000Z",
    model: "claude-opus-4-8",
    project: CLAUDE_ROOT,
    host: "macpro",
    sessionId: MIXED,
    sourceFile: join(dir, "agent-mixed.jsonl"),
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    agentId: "a1b2c3",
  });

  withOc = await startServer({
    store,
    port: 0,
    host: "127.0.0.1",
    roots: [],
    heartbeatPath: null,
    opencodeDbPath: ocPath,
    opencodeHost: "macpro",
    rateLimitsDir: join(dir, "no-ratelimits"),
  });
  ocBase = `http://127.0.0.1:${withOc.port}`;
  withoutOc = await startServer({
    store,
    port: 0,
    host: "127.0.0.1",
    roots: [],
    heartbeatPath: null,
    rateLimitsDir: join(dir, "no-ratelimits"),
  });
  plainBase = `http://127.0.0.1:${withoutOc.port}`;
});

afterAll(() => {
  withOc.stop();
  withoutOc.stop();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const get = async (base: string, path: string) => {
  const r = await fetch(base + path);
  return { status: r.status, text: await r.text() };
};
const getJson = async (base: string, path: string) => {
  const r = await get(base, path);
  return { status: r.status, body: JSON.parse(r.text) as any };
};

describe("GET /api/session-prompts for an opencode session", () => {
  test("serves the session's real prompts instead of the no-transcript envelope", async () => {
    const r = await getJson(ocBase, "/api/session-prompts?id=" + OC_SESSION);
    expect(r.status).toBe(200);
    expect(r.body.available).toBe(true);
    expect(r.body.reason).toBeUndefined();
    expect(r.body.prompts.map((p: any) => [p.kind, p.text])).toEqual([
      ["prompt", "Wire the drill-down to opencode"],
      ["command", "/review"],
    ]);
    expect(r.body.prompts[0].reply).toBe("Done - the reader is wired.");
    expect(r.body.truncation).toEqual({ byBytes: false, byCount: false });
    expect(r.body.filesMissing).toBe(0);
  });

  test("per-prompt cost is bucketed off the usage rows, provider-blind", async () => {
    const r = await getJson(ocBase, "/api/session-prompts?id=" + OC_SESSION);
    // The fixture session has two priced rows: the root's own assistant turn,
    // which falls in the first prompt's window, and the CHILD session's, which
    // ran after the second prompt. The reader is what makes those windows exist
    // at all — without prompts there is nothing to bucket against.
    expect(r.body.costUnavailable).toBeUndefined();
    expect(r.body.prompts[0].cost).not.toBeNull();
    expect(r.body.prompts[0].cost.messages).toBe(1);
    expect(r.body.prompts[0].cost.agentRuns).toBe(0);
    // The child's row is a DELEGATED run in the second window — excluded from
    // the main loop's steps and tools, but its dollars still belong to the
    // session, which is exactly the split `agentsUSD`/`agentRuns` carries.
    expect(r.body.prompts[1].cost.messages).toBe(1);
    expect(r.body.prompts[1].cost.agentRuns).toBe(1);
    expect(r.body.preFirstPrompt).toBeDefined();
  });

  test("a bulk-clocked session buckets its spend under the prompts that caused it", async () => {
    // End to end, because the defect is only visible end to end: the mapper's
    // stamps are the boundaries `bucketPromptCosts` walks, so a stamp off the
    // wrong column moves DOLLARS, not just a date. Both usage rows here fall 10 s
    // after the prompt they answer.
    const r = await getJson(ocBase, "/api/session-prompts?id=" + OC_CLOCK);
    expect(r.status).toBe(200);
    expect(r.body.prompts.map((p: any) => p.timestamp)).toEqual([
      new Date(1788163300000).toISOString(),
      new Date(1788163320000).toISOString(),
    ]);
    expect(r.body.prompts.map((p: any) => p.cost.messages)).toEqual([1, 1]);
    expect(r.body.prompts.every((p: any) => p.cost.totalUSD > 0)).toBe(true);
    // ...and nothing was stranded before the first prompt, which is where all of
    // it landed while the stamps came off `part.time_created`.
    expect(r.body.preFirstPrompt.messages).toBe(0);
    expect(r.body.preFirstPrompt.totalUSD).toBe(0);
  });

  test("an opencode session with no parts is `no-prompts`, not `no-transcript`", async () => {
    // The distinction is the whole point of reading the source: "this session
    // typed nothing" and "we cannot see this session" are different facts, and
    // before this PR every opencode session got the second one.
    const r = await getJson(ocBase, "/api/session-prompts?id=" + OC_QUIET);
    expect(r.status).toBe(200);
    expect(r.body.available).toBe(false);
    expect(r.body.reason).toBe("no-prompts");
  });
});

describe("GET /api/session-handoff for an opencode session", () => {
  test("serves the newest fence the assistant printed, in the Claude envelope", async () => {
    const r = await getJson(ocBase, "/api/session-handoff?id=" + OC_HANDOFF);
    expect(r.status).toBe(200);
    expect(r.body.available).toBe(true);
    expect(r.body.reason).toBeUndefined();
    // h04's fence, not h02's older one, h05's quotation, a tool's output,
    // h06's user paste or the h07/h08 compaction summaries. h04's malformed
    // part must not throw the read into `no-transcript`.
    expect(r.body.handoff).toBe(OC_HANDOFF_TEXT);
    expect(r.body.timestamp).toBe(new Date(1788163632000).toISOString());
    expect(r.body.truncation).toEqual({ byBytes: false });
    expect(r.body.filesMissing).toBe(0);
  });

  test("a message with malformed `data` costs only itself, not the read", async () => {
    // h09: SQLite does not short-circuit `json_valid(x) AND json_type(x, …)`,
    // so an unguarded marker check raises and the route falls to no-transcript.
    const r = await getJson(ocBase, "/api/session-handoff?id=" + OC_HANDOFF);
    expect(r.body.reason).toBeUndefined();
    expect(r.body.handoff).toBe(OC_HANDOFF_TEXT);
  });

  test("a compaction summary that restates the fence is not the handoff", async () => {
    // Both markers, one message each; either alone must exclude its message.
    const r = await getJson(ocBase, "/api/session-handoff?id=" + OC_HANDOFF);
    expect(r.body.handoff).not.toContain("restating the checkpoint");
    expect(r.body.handoff).toBe(OC_HANDOFF_TEXT);
  });

  test("`ranBy` finds the Claude session that pasted it", async () => {
    const r = await getJson(ocBase, "/api/session-handoff?id=" + OC_HANDOFF);
    expect(r.body.ranBy.map((x: any) => x.sessionId)).toEqual([CLAUDE_RAN_HANDOFF]);
  });

  test("a session that printed no fence is `no-handoff`, not `no-transcript`", async () => {
    const r = await getJson(ocBase, "/api/session-handoff?id=" + OC_SESSION);
    expect(r.status).toBe(200);
    expect(r.body.available).toBe(false);
    expect(r.body.reason).toBe("no-handoff");
    expect(r.body.truncation).toEqual({ byBytes: false });
  });
});

describe("GET /api/session-tools for an opencode session", () => {
  test("serves the main loop's real histogram", async () => {
    const r = await getJson(ocBase, "/api/session-tools?id=" + OC_SESSION);
    expect(r.status).toBe(200);
    expect(r.body.available).toBe(true);
    expect(r.body.mainToolCounts).toEqual({ read: 1, bash: 1, edit: 1, grep: 1 });
    expect(r.body.toolCountsUnavailable).toBeUndefined();
    expect(r.body.truncation).toEqual({ byBytes: false });
  });

  test("a child session's tools are NOT in the parent's histogram", async () => {
    // The child's only tool is `glob`. An opencode subagent is its own session
    // row, so counting its parts into the root would be the exact mistake
    // `agent_id IS NULL` prevents on the Claude side.
    const r = await getJson(ocBase, "/api/session-tools?id=" + OC_SESSION);
    expect(Object.keys(r.body.mainToolCounts)).not.toContain("glob");
  });
});

describe("GET /api/session-agent?agent=main for an opencode session", () => {
  test("the feed carries prose and tool calls the sheet can render", async () => {
    const r = await getJson(ocBase, "/api/session-agent?agent=main&steps=1&id=" + OC_SESSION);
    expect(r.status).toBe(200);
    expect(r.body.available).toBe(true);
    expect(r.body.stepsReason).toBeUndefined();
    expect(r.body.steps.map((s: any) => s.kind)).toEqual([
      "say",
      "tool",
      "tool",
      "tool",
      "tool",
      "say",
    ]);
    expect(r.body.steps[0].text).toBe("I'll read the store first.");
    expect(r.body.steps[1].tool).toBe("read");
    expect(r.body.steps[1].summary).toBe("store.ts");
    expect(r.body.steps[1].out).toBe("1: export class SqliteStore {}");
    expect(r.body.files).toEqual([{ path: "store.ts", reads: 1, edits: 1, writes: 0 }]);
    expect(r.body.filesPrefix).toBe("/repo/example/src/");
    expect(r.body.errors).toBe(1);
    expect(r.body.thinkTurns).toBe(1);
    expect(r.body.result).toBe("Done - the reader is wired.");
    // The main loop was not delegated, so it has no delegation prompt — the
    // envelope's rule, unchanged by the provider.
    expect(r.body.prompt).toBeNull();
    expect(r.body.filesRead).toBe(1);
  });

  test("without ?steps=1 the detail half still answers, and ships no feed", async () => {
    const r = await getJson(ocBase, "/api/session-agent?agent=main&id=" + OC_SESSION);
    expect(r.body.available).toBe(true);
    expect(r.body.toolCounts).toEqual({ read: 1, bash: 1, edit: 1, grep: 1 });
    expect(r.body.result).toBe("Done - the reader is wired.");
    expect(r.body.steps).toBeUndefined();
  });
});

describe("GET /api/session-agent-step?agent=main for an opencode session", () => {
  test("the step at an index is the step the LIST showed there, at full length", async () => {
    const list = await getJson(ocBase, "/api/session-agent?agent=main&steps=1&id=" + OC_SESSION);
    const one = await getJson(
      ocBase,
      "/api/session-agent-step?agent=main&step=1&id=" + OC_SESSION,
    );
    expect(one.status).toBe(200);
    expect(one.body.available).toBe(true);
    expect(one.body.index).toBe(1);
    // Same step: the two routes must fold the same source into the same order,
    // or a deep-linked expand opens a different call than the row clicked.
    expect(one.body.step.tool).toBe(list.body.steps[1].tool);
    expect(one.body.step.ts).toBe(list.body.steps[1].ts);
    expect(one.body.step.out).toBe("1: export class SqliteStore {}");
    expect(one.body.filesPrefix).toBe("/repo/example/src/");
  });

  test("an index past the end is `step: null`, not a 404", async () => {
    const r = await getJson(ocBase, "/api/session-agent-step?agent=main&step=99&id=" + OC_SESSION);
    expect(r.status).toBe(200);
    expect(r.body.step).toBeNull();
  });
});

describe("a squeezed read is withheld, not shown as if it were the total", () => {
  // The byte cap is 16 MiB against a 6.1 MB largest real session, so the only
  // way to reach these branches is to lower it — the same test-only injection
  // `mainLoopByteBudget` exists for on the Claude side.
  let tiny: RunningServer;
  let tinyBase = "";
  beforeAll(async () => {
    tiny = await startServer({
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      opencodeDbPath: ocPath,
      opencodeHost: "macpro",
      opencodePartByteBudget: 200,
      rateLimitsDir: join(dir, "no-ratelimits"),
    });
    tinyBase = `http://127.0.0.1:${tiny.port}`;
  });
  afterAll(() => tiny.stop());

  test("the tool histogram is OMITTED, not undercounted", async () => {
    const r = await getJson(tinyBase, "/api/session-tools?id=" + OC_SESSION);
    expect(r.status).toBe(200);
    expect(r.body.truncation).toEqual({ byBytes: true });
    // `{}` would say "the main loop called no tools"; a partial count would say
    // it called one. Both are assertions the read cannot support.
    expect(r.body.mainToolCounts).toBeUndefined();
    expect(r.body.toolCountsUnavailable).toBe("incomplete-transcript-read");
  });

  test("per-prompt cost is withheld, because a missing prompt mis-buckets", async () => {
    const r = await getJson(tinyBase, "/api/session-prompts?id=" + OC_SESSION);
    expect(r.body.truncation.byBytes).toBe(true);
    expect(r.body.costUnavailable).toBe("incomplete-prompt-list");
    expect(r.body.preFirstPrompt).toBeUndefined();
    expect(r.body.prompts.every((p: any) => p.cost === null)).toBe(true);
    // The prompts themselves still come back — what is withheld is the
    // arithmetic that a hole in the list would silently corrupt.
    expect(r.body.prompts.length).toBeGreaterThan(0);
  });

  test("the handoff is NOT budget-cut: its read skips the oldest-first budget", async () => {
    // The part budget drops the NEWEST parts, which is where a checkpoint lives.
    const r = await getJson(tinyBase, "/api/session-handoff?id=" + OC_HANDOFF);
    expect(r.body.available).toBe(true);
    expect(r.body.handoff).toBe(OC_HANDOFF_TEXT);
    expect(r.body.truncation).toEqual({ byBytes: false });
  });
});

describe("what must NOT change", () => {
  test("a Claude session's four responses are byte-identical with the feature on", async () => {
    // The dispatch's first condition is "the Claude file list is empty", so a
    // Claude session must never reach the new reader. Compared as TEXT against a
    // server with no opencode database at all — the mini's configuration.
    for (const path of [
      "/api/session-prompts?id=" + CLAUDE_SESSION,
      "/api/session-tools?id=" + CLAUDE_SESSION,
      "/api/session-agent?agent=main&steps=1&id=" + CLAUDE_SESSION,
      "/api/session-agent-step?agent=main&step=0&id=" + CLAUDE_SESSION,
      "/api/session-handoff?id=" + CLAUDE_SESSION,
    ]) {
      const a = await get(ocBase, path);
      const b = await get(plainBase, path);
      expect(a.status).toBe(b.status);
      // `generatedAt` is the one field that legitimately differs per request.
      const strip = (s: string) => s.replace(/"generatedAt":"[^"]*"/, '"generatedAt":"T"');
      expect(strip(a.text)).toBe(strip(b.text));
    }
    // ...and the comparison is not vacuous: the Claude session really does
    // render prompts through the untouched reader.
    const claude = await getJson(ocBase, "/api/session-prompts?id=" + CLAUDE_SESSION);
    expect(claude.body.available).toBe(true);
    expect(claude.body.prompts[0].text).toBe("what does this repo do?");
    const handoff = await getJson(ocBase, "/api/session-handoff?id=" + CLAUDE_SESSION);
    expect(handoff.body.handoff).toBe("Resume the Claude side.");
  });

  test("a host with no opencode database serves the old envelope, unchanged", async () => {
    // The mini. `config.opencodeDb` absent must leave the feature completely
    // inert, even for a session whose rows ARE opencode's.
    const r = await getJson(plainBase, "/api/session-prompts?id=" + OC_SESSION);
    expect(r.status).toBe(200);
    expect(r.body.available).toBe(false);
    expect(r.body.reason).toBe("no-transcript");
    const tools = await getJson(plainBase, "/api/session-tools?id=" + OC_SESSION);
    expect(tools.body.reason).toBe("no-transcript");
    const feed = await getJson(
      plainBase,
      "/api/session-agent?agent=main&steps=1&id=" + OC_SESSION,
    );
    expect(feed.body.available).toBe(false);
    expect(feed.body.reason).toBe("no-transcript");
    const handoff = await getJson(plainBase, "/api/session-handoff?id=" + OC_HANDOFF);
    expect(handoff.body.reason).toBe("no-transcript");
  });

  test("a session carrying rows of BOTH corpora keeps the Claude envelope", async () => {
    // The provider check standing alone. This session's Claude row is a
    // subagent's, so the main-loop file list is empty and the "no Claude files"
    // guard lets it through; its id IS in opencode's database, so the reader
    // would happily answer for it. Serving one corpus's prose over the other's
    // numbers is the failure, and refusing is the honest answer.
    const r = await getJson(ocBase, "/api/session-prompts?id=" + MIXED);
    expect(r.status).toBe(200);
    expect(r.body.available).toBe(false);
    expect(r.body.reason).toBe("no-transcript");
    // The premise holds: the session really does carry both providers.
    expect(store.sessionProviders(MIXED)).toEqual(["claude", "opencode"]);
  });

  test("an unknown session is still a 404 on every one of the four routes", async () => {
    for (const path of [
      "/api/session-prompts?id=nope",
      "/api/session-tools?id=nope",
      "/api/session-agent?agent=main&id=nope",
      "/api/session-agent-step?agent=main&step=0&id=nope",
    ]) {
      const r = await getJson(ocBase, path);
      expect(r.status).toBe(404);
    }
  });
});

describe("the dispatch reads the STORE's file list, not the disk probe", () => {
  test("a stray <sessionId>.jsonl near the anchor cannot split the drill-down", async () => {
    // `mainLoopFiles` falls back to probing the anchor's directory tree for
    // `<id>.jsonl`. For an opencode session there IS no anchor — the store scopes
    // `anySourceFile` to Claude, so the probe never runs (`routes.ts` says this
    // where the dispatch is). What this pins is that the dispatch does not DEPEND
    // on that: it reads the store's file list rather than the probe's result, so
    // even a probe that did find a same-named Claude transcript could not send
    // the two AGENT routes down the Claude path while prompts and tools took the
    // opencode one — half the drill-down from each corpus, and nothing in either
    // response saying so.
    const stray = join(dir, `${OC_SESSION}.jsonl`);
    writeFileSync(stray, JSON.stringify({ type: "user", sessionId: OC_SESSION, uuid: "s1", timestamp: "2026-08-25T10:00:00.000Z", cwd: CLAUDE_ROOT, message: { role: "user", content: "stray transcript" } }) + "\n");
    try {
      const feed = await getJson(ocBase, "/api/session-agent?agent=main&steps=1&id=" + OC_SESSION);
      expect(feed.body.available).toBe(true);
      expect(feed.body.result).toBe("Done - the reader is wired.");
      expect(feed.body.steps.map((s: any) => s.kind)).toEqual([
        "say",
        "tool",
        "tool",
        "tool",
        "tool",
        "say",
      ]);
      // ...and the prompts route, which never probed, agrees with it.
      const prompts = await getJson(ocBase, "/api/session-prompts?id=" + OC_SESSION);
      expect(prompts.body.prompts[0].text).toBe("Wire the drill-down to opencode");
      expect(prompts.body.prompts.some((p: any) => p.text === "stray transcript")).toBe(false);
    } finally {
      rmSync(stray, { force: true });
    }
  });
});

describe("an opencode session's child agents", () => {
  test("a child agent's sheet is a graceful envelope, not a 404", async () => {
    // 25 of 78 live opencode sessions draw clickable subagent bars: the ingest
    // files a child session's rows under the root with the child's id as
    // `agent_id`. `sessionAgentSourceFile` is Claude-scoped, so every one of
    // those bars opened a sheet that answered 404 — an error dialog for a bar the
    // page itself drew.
    const r = await getJson(
      ocBase,
      `/api/session-agent?agent=${OC_CHILD}&id=${OC_SESSION}`,
    );
    expect(r.status).toBe(200);
    expect(r.body.available).toBe(false);
    expect(r.body.reason).toBe("opencode-agent-not-served");
    expect(r.body.prompt).toBeNull();
    expect(r.body.result).toBeNull();
    expect(r.body.toolCounts).toEqual({});
  });

  test("the same for ?steps=1 and for the step route", async () => {
    const list = await getJson(
      ocBase,
      `/api/session-agent?steps=1&agent=${OC_CHILD}&id=${OC_SESSION}`,
    );
    expect(list.status).toBe(200);
    expect(list.body.steps).toEqual([]);
    expect(list.body.stepsReason).toBe("opencode-agent-not-served");
    const one = await getJson(
      ocBase,
      `/api/session-agent-step?step=0&agent=${OC_CHILD}&id=${OC_SESSION}`,
    );
    expect(one.status).toBe(200);
    expect(one.body.available).toBe(false);
    expect(one.body.step).toBeNull();
  });

  test("an agent id that is in NO session is still a 404", async () => {
    // The graceful envelope replaces the 404 for an agent the session HAS, not
    // for a client asking about one it does not — that is still a wrong request.
    const r = await getJson(
      ocBase,
      `/api/session-agent?agent=ses_notanagentofthissessionx&id=${OC_SESSION}`,
    );
    expect(r.status).toBe(404);
  });
});

describe("degradation", () => {
  test("a session opencode has DELETED falls back to the old envelope", async () => {
    // The dashboard's rows outlive opencode's; the drill-down must say "no
    // transcript" for such a session rather than 500 or invent an empty one.
    const gonePath = join(dir, "gone.db");
    const g = new Database(gonePath, { create: true });
    g.exec(readFileSync(join(FIXTURES, "opencode-sanitized.sql"), "utf8"));
    g.exec(readFileSync(join(FIXTURES, "opencode-parts.sql"), "utf8"));
    g.query("DELETE FROM session WHERE id = ?").run(OC_SESSION);
    g.close();
    const srv = await startServer({
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      opencodeDbPath: gonePath,
      opencodeHost: "macpro",
      rateLimitsDir: join(dir, "no-ratelimits"),
    });
    try {
      const r = await getJson(
        `http://127.0.0.1:${srv.port}`,
        "/api/session-prompts?id=" + OC_SESSION,
      );
      expect(r.status).toBe(200);
      expect(r.body.available).toBe(false);
      expect(r.body.reason).toBe("no-transcript");
    } finally {
      srv.stop();
    }
  });

  test("an opencode database that cannot be opened is a 200, never a 500", async () => {
    // Someone else's live file: it can be absent, mid-write, or missing its WAL
    // sidecars. None of those may take a session page down.
    const srv = await startServer({
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      opencodeDbPath: join(dir, "does-not-exist.db"),
      opencodeHost: "macpro",
      rateLimitsDir: join(dir, "no-ratelimits"),
    });
    const warn = console.warn;
    const lines: string[] = [];
    console.warn = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      const r = await getJson(
        `http://127.0.0.1:${srv.port}`,
        "/api/session-prompts?id=" + OC_SESSION,
      );
      expect(r.status).toBe(200);
      expect(r.body.available).toBe(false);
      expect(r.body.reason).toBe("no-transcript");
      // ...and the failure was REPORTED, not swallowed: a silently degrading
      // drill-down is how a broken configuration survives for weeks.
      expect(lines.some((l) => l.includes("[opencode] drill-down read failed"))).toBe(true);
      // The handoff route's own reader goes through the same fail-soft.
      const h = await getJson(
        `http://127.0.0.1:${srv.port}`,
        "/api/session-handoff?id=" + OC_HANDOFF,
      );
      expect(h.status).toBe(200);
      expect(h.body.reason).toBe("no-transcript");
    } finally {
      console.warn = warn;
      srv.stop();
    }
  });

  test("a source database with no `part` table degrades rather than throwing", async () => {
    // opencode's own schema history: the table this PR reads is not one the
    // ingest ever needed, so a database old enough to lack it is a shape the
    // dashboard can meet.
    const oldPath = join(dir, "old-schema.db");
    const o = new Database(oldPath, { create: true });
    o.exec(readFileSync(join(FIXTURES, "opencode-sanitized.sql"), "utf8"));
    o.close();
    const srv = await startServer({
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      opencodeDbPath: oldPath,
      opencodeHost: "macpro",
      rateLimitsDir: join(dir, "no-ratelimits"),
    });
    const warn = console.warn;
    console.warn = () => {};
    try {
      const r = await getJson(
        `http://127.0.0.1:${srv.port}`,
        "/api/session-tools?id=" + OC_QUIET,
      );
      expect(r.status).toBe(200);
      expect(r.body.reason).toBe("no-transcript");
      const h = await getJson(
        `http://127.0.0.1:${srv.port}`,
        "/api/session-handoff?id=" + OC_QUIET,
      );
      expect(h.status).toBe(200);
      expect(h.body.reason).toBe("no-transcript");
    } finally {
      console.warn = warn;
      srv.stop();
    }
  });
});
