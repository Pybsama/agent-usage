// PR 2 of the provenance-chain slate: the two facts a session reports about
// itself (`model`, `delegatedCost`), the gate verdict a merge carries, and the
// `?prs=` form that finds a merging session by GitHub coordinate.
//
// EVERY FIXTURE HERE IS SYNTHETIC — invented session ids, repos and titles. The
// two shapes taken from the real corpus (`05c4a046`'s reconciled merge, and a
// merges row the ledger's assignment cannot claim) are REBUILT from the rules
// that produce them, never copied.
//
// Host labels are `mini` / `macpro`, the two `messages.host` must stay.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type RunningServer } from "../src/server";
import { SqliteStore } from "../src/store";
import { costForTokens } from "../src/pricing";
import { SESSION_IDS_MAX } from "../src/routes";
import {
  PIPELINE_RULES_STANDARDIZED,
  PIPELINE_RULES_STANDARDIZED_DATE,
} from "../src/pipeline-ledger";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-provenance-facts-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const store = (name = "facts.db"): SqliteStore =>
  new SqliteStore(join(dir, name), { host: "macpro", knownHosts: ["mini", "macpro"] });

const TOKENS = { input: 1000, output: 500, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };

/** One usage row. `agentId` null is the main loop; anything else is a dispatch. */
const usage = (
  s: SqliteStore,
  sessionId: string,
  messageId: string,
  ts: string,
  model: string,
  agentId: string | null,
  tokens: typeof TOKENS = TOKENS,
) =>
  s.upsert({
    dedupKey: `${messageId} r`,
    messageId,
    requestId: "r",
    timestamp: ts,
    model,
    project: "/w/proj",
    host: "macpro",
    sessionId,
    sourceFile: `/t/${sessionId}.jsonl`,
    agentId,
    ...tokens,
  });

/** One pipeline marker event. */
const ev = (
  s: SqliteStore,
  o: {
    sessionId: string;
    kind: string;
    ts: string;
    project?: string;
    repo?: string | null;
    prNumber?: number | null;
    uuid: string;
    toolUseId?: string;
    quote?: string;
  },
) =>
  s.upsertPipelineEvent({
    host: "macpro",
    sessionId: o.sessionId,
    uuid: o.uuid,
    toolUseId: o.toolUseId ?? `tu-${o.uuid}`,
    seq: 0,
    timestamp: o.ts,
    project: o.project ?? "/w/proj",
    kind: o.kind as never,
    prNumber: o.prNumber ?? null,
    repo: o.repo ?? null,
    quote: o.quote ?? "gh pr merge",
    markersVersion: 1,
  });

// ---------------------------------------------------------------- the facts

describe("factsBlock reports the session's top model and its delegated cost", () => {
  let running: RunningServer;
  let s: SqliteStore;
  let base: string;

  beforeEach(async () => {
    s = store();
    // A session whose main loop ran on opus and whose TWO subagents ran on
    // sonnet — "delegated", not "review": every dispatch counts.
    usage(s, "facts-multi", "msg_00000000000000000000a1", "2026-09-10T10:00:00.000Z", "claude-opus-4-8", null, {
      ...TOKENS,
      input: 40_000,
      output: 8_000,
    });
    usage(s, "facts-multi", "msg_00000000000000000000a2", "2026-09-10T10:05:00.000Z", "claude-sonnet-4-5", "ag-1");
    usage(s, "facts-multi", "msg_00000000000000000000a3", "2026-09-10T10:06:00.000Z", "claude-sonnet-4-5", "ag-2");
    // ...and one with no dispatch at all.
    usage(s, "facts-solo", "msg_00000000000000000000b1", "2026-09-10T11:00:00.000Z", "claude-opus-4-8", null);
    // ...and one whose dispatch ran on the SAME model as its main loop, which is
    // the case only `agent_id` in the GROUP BY can tell apart: fold the two rows
    // together and the delegated share is the whole session or nothing.
    usage(s, "facts-same", "msg_00000000000000000000d1", "2026-09-10T13:00:00.000Z", "claude-opus-4-8", null, {
      ...TOKENS,
      input: 40_000,
      output: 8_000,
    });
    usage(s, "facts-same", "msg_00000000000000000000d2", "2026-09-10T13:05:00.000Z", "claude-opus-4-8", "ag-9");
    // ...and the TIE: two unpriced models, both $0, so cost cannot decide.
    usage(s, "facts-tie", "msg_00000000000000000000c1", "2026-09-10T12:00:00.000Z", "zzz-unpriced", null);
    usage(s, "facts-tie", "msg_00000000000000000000c2", "2026-09-10T12:01:00.000Z", "aaa-unpriced", null);
    // ...and the tie whose two spellings differ in CASE, which is where a
    // codepoint order and a locale collation disagree: `localeCompare` sorts
    // `aaa` before `Zzz` (letters first, case second), a codepoint compare sorts
    // `Zzz` first (`Z` is U+005A, `a` is U+0061).
    usage(s, "facts-case", "msg_00000000000000000000e1", "2026-09-10T14:00:00.000Z", "aaa-unpriced", null);
    usage(s, "facts-case", "msg_00000000000000000000e2", "2026-09-10T14:01:00.000Z", "Zzz-unpriced", null);
    // ...and a session with NO main-loop row at all: every row carries an
    // `agent_id`, the shape 123 sessions of the production corpus have (only
    // `subagents/agent-*.jsonl` was ingested). Its delegated cost is its WHOLE
    // cost, which is why nothing asserts a strict share.
    usage(s, "facts-agentonly", "msg_00000000000000000000f1", "2026-09-10T15:00:00.000Z", "claude-opus-4-8", "ag-x");
    usage(s, "facts-agentonly", "msg_00000000000000000000f2", "2026-09-10T15:05:00.000Z", "claude-opus-4-8", "ag-y");

    running = await startServer({
      store: s,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      intervalMinutes: 0,
    });
    base = `http://127.0.0.1:${running.port}`;
  });
  afterEach(() => {
    running.stop();
    s.close();
  });

  const get = async (path: string) => {
    const res = await fetch(`${base}${path}`);
    return { status: res.status, body: (await res.json()) as any };
  };

  test("the top PRICED model, and every dispatch's cost under `delegatedCost`", async () => {
    const { body } = await get("/api/sessions-by-id?ids=facts-multi,facts-solo");
    const [multi, solo] = body.sessions;
    expect(multi.model).toBe("claude-opus-4-8");
    // Two sonnet dispatches, priced exactly as the drill-down prices them.
    const oneDispatch = costForTokens("claude-sonnet-4-5", TOKENS);
    expect(oneDispatch).toBeGreaterThan(0);
    expect(multi.delegatedCost).toBeCloseTo(oneDispatch * 2, 12);
    // ...and what is left is exactly the main loop's own row, which is the
    // arithmetic the field claims. NOT `delegatedCost < cost` as an invariant:
    // a session with no main-loop row delegates all of it (see below), so the
    // strict inequality is a fact about THIS fixture and not about the code.
    expect(multi.cost - multi.delegatedCost).toBeCloseTo(
      costForTokens("claude-opus-4-8", { ...TOKENS, input: 40_000, output: 8_000 }),
      12,
    );

    // A session that dispatched nothing delegated nothing — 0, not null.
    expect(solo.model).toBe("claude-opus-4-8");
    expect(solo.delegatedCost).toBe(0);
  });

  test("a dispatch on the main loop's OWN model is still delegated", async () => {
    const { body } = await get("/api/sessions-by-id?ids=facts-same");
    const [same] = body.sessions;
    const dispatch = costForTokens("claude-opus-4-8", TOKENS);
    expect(dispatch).toBeGreaterThan(0);
    // Exactly the subagent's row: not 0 (the fold crediting the main loop) and
    // not the whole session (the fold crediting the dispatch).
    expect(same.delegatedCost).toBeCloseTo(dispatch, 12);
    expect(same.delegatedCost).toBeLessThan(same.cost);
  });

  test("a tie on cost is broken by model name, ascending", async () => {
    const { body } = await get("/api/sessions-by-id?ids=facts-tie");
    expect(body.sessions[0].cost).toBe(0);
    expect(body.sessions[0].model).toBe("aaa-unpriced");
  });

  test("...by CODEPOINT, so the answer does not move with the server's locale", async () => {
    const { body } = await get("/api/sessions-by-id?ids=facts-case");
    expect(body.sessions[0].cost).toBe(0);
    // `localeCompare` answers `aaa-unpriced` here — an ICU collation, so it also
    // answers differently under a different `LANG`. A fact route may not.
    expect("aaa-unpriced".localeCompare("Zzz-unpriced")).toBeLessThan(0);
    expect(body.sessions[0].model).toBe("Zzz-unpriced");
  });

  test("a session with no main-loop row delegates its whole cost", async () => {
    const { body } = await get("/api/sessions-by-id?ids=facts-agentonly");
    const [only] = body.sessions;
    expect(only.cost).toBeGreaterThan(0);
    expect(only.delegatedCost).toBe(only.cost);
  });

  test("THE ALIGNMENT CONTRACT survives the wider GROUP BY", async () => {
    // `sessionFacts` now groups by agent too, so its cost is summed over more
    // rows than before. It must still equal the drill-down to the cent.
    const { body } = await get("/api/sessions-by-id?ids=facts-multi");
    const detail = await get("/api/session?id=facts-multi");
    const drilldown = detail.body.models.reduce((a: number, m: any) => a + m.costUSD, 0);
    expect(body.sessions[0].cost).toBeCloseTo(drilldown, 12);
    expect(body.sessions[0].cost).toBeGreaterThan(0);
  });

  test("a missing session carries neither field", async () => {
    const { body } = await get("/api/sessions-by-id?ids=nope");
    expect(body.sessions[0]).toEqual({ sessionId: "nope", missing: true });
  });
});

// ---------------------------------------------------------------- the gate

describe("/api/merges carries the gate the pipeline ledger assigns", () => {
  let running: RunningServer;
  let s: SqliteStore;
  let base: string;

  beforeEach(async () => {
    s = store("merges.db");
    // 1. A gated merge: the floor and the split check, both inside the window.
    ev(s, { sessionId: "m-gated", kind: "merge-cmd", ts: "2026-09-10T10:00:00.000Z", repo: "acme/widget", prNumber: 900, uuid: "g1" });
    ev(s, { sessionId: "m-gated", kind: "gate-review-floor", ts: "2026-09-10T09:55:00.000Z", uuid: "g2", quote: "review floor: reviewed by code-reviewer, empirical pass" });
    ev(s, { sessionId: "m-gated", kind: "gate-split-check", ts: "2026-09-10T09:56:00.000Z", uuid: "g3", quote: "split check: 1 PR — continuing" });

    // 2. A BARE `gh pr merge` — no PR number at all.
    ev(s, { sessionId: "m-bare", kind: "merge-cmd", ts: "2026-09-10T10:00:00.000Z", repo: "acme/widget", prNumber: null, uuid: "b1" });

    // 3. A merge older than the day the gate phrases were standardized.
    ev(s, { sessionId: "m-old", kind: "merge-cmd", ts: "2026-07-20T12:00:00.000Z", repo: "acme/widget", prNumber: 700, uuid: "o1" });

    // 4. A campaign session with ONE merge and a closing gate — `gatedBy` can
    //    only be `closing-single` if the route hands the ledger the session's
    //    campaign declaration, which lives outside the merge and gate events.
    ev(s, { sessionId: "m-camp", kind: "campaign-skill", ts: "2026-09-10T08:00:00.000Z", uuid: "c0", quote: "/fable-orchestrate" });
    ev(s, { sessionId: "m-camp", kind: "merge-cmd", ts: "2026-09-10T10:00:00.000Z", repo: "acme/widget", prNumber: 901, uuid: "c1" });
    ev(s, { sessionId: "m-camp", kind: "gate-closing", ts: "2026-09-10T09:58:00.000Z", uuid: "c2", quote: "closing gate (campaign session): PR 1/3" });

    // 5. THE `05c4a046` SHAPE, rebuilt: a squash message composed standing in
    //    one repo, the `gh pr merge` run after a `cd` to another, in two Bash
    //    blocks 30 seconds apart — plus a second PR in the second repo.
    //    `reconcileRepos` folds the pair into ONE ledger row spelled with the
    //    explicit repo, while this route reports the two spellings separately:
    //    2 ledger rows, 3 merges rows.
    ev(s, { sessionId: "m-twin", kind: "squash-composed", ts: "2026-09-10T10:00:00.000Z", project: "acme/widget", repo: "acme/widget", prNumber: 2, uuid: "t1", quote: "Add the thing" });
    ev(s, { sessionId: "m-twin", kind: "merge-cmd", ts: "2026-09-10T10:00:30.000Z", project: "acme/widget", repo: "acme/notes", prNumber: 2, uuid: "t2" });
    ev(s, { sessionId: "m-twin", kind: "merge-cmd", ts: "2026-09-10T10:05:00.000Z", project: "acme/widget", repo: "acme/notes", prNumber: 3, uuid: "t3" });

    // 6. A merges row NO ledger row can claim: one Bash block whose two halves
    //    named two repos (so the ledger keeps the command's), plus a SECOND
    //    command block for the same PR in a third repo (so the reconciliation
    //    declines — two commands). Three merges rows, two ledger rows, and the
    //    composition's spelling matches neither.
    ev(s, { sessionId: "m-split", kind: "squash-composed", ts: "2026-09-10T10:00:00.000Z", project: "/w/proj", repo: "acme/docs", prNumber: 5, uuid: "s1", toolUseId: "tu-shared" });
    ev(s, { sessionId: "m-split", kind: "merge-cmd", ts: "2026-09-10T10:00:10.000Z", project: "/w/proj", repo: "acme/widget", prNumber: 5, uuid: "s2", toolUseId: "tu-shared" });
    ev(s, { sessionId: "m-split", kind: "merge-cmd", ts: "2026-09-10T10:01:00.000Z", project: "/w/proj", repo: "acme/notes", prNumber: 5, uuid: "s3", toolUseId: "tu-other" });

    running = await startServer({
      store: s,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      intervalMinutes: 0,
    });
    base = `http://127.0.0.1:${running.port}`;
  });
  afterEach(() => {
    running.stop();
    s.close();
  });

  const get = async (path: string) => {
    const res = await fetch(`${base}${path}`);
    return { status: res.status, body: (await res.json()) as any };
  };
  const merges = async (query: string) => (await get(`/api/merges?${query}`)).body.merges as any[];

  test("a gated merge reports `matched`, `gated` and the gate lines themselves", async () => {
    const [row] = await merges("sessions=m-gated");
    expect(row.gate.matched).toBe(true);
    expect(row.gate.gated).toBe(true);
    expect(row.gate.gatedBy).toBe("gate");
    expect(Object.keys(row.gate.gates).sort()).toEqual(["gate-review-floor", "gate-split-check"]);
    expect(row.gate.gates["gate-review-floor"].quote).toContain("review floor");
  });

  test("a bare `gh pr merge` has no PR to join on, so `gate` is null", async () => {
    const [row] = await merges("sessions=m-bare");
    expect(row.prNumber).toBeNull();
    expect(row.gate).toBeNull();
  });

  test("a merges row no ledger row claims reports `matched: false`, not nothing", async () => {
    const rows = await merges("sessions=m-split");
    expect(rows).toHaveLength(3);
    const byRepo = new Map(rows.map((r) => [r.repo, r]));
    expect(byRepo.get("acme/docs").gate).toEqual({ matched: false });
    expect(byRepo.get("acme/widget").gate.matched).toBe(true);
    expect(byRepo.get("acme/notes").gate.matched).toBe(true);
  });

  test("the reconciled row still reaches its merges twin (2 ledger rows, 3 merges rows)", async () => {
    const rows = await merges("sessions=m-twin");
    expect(rows).toHaveLength(3);
    // The ledger folded PR 2 into one row spelled `acme/notes`; BOTH merges
    // rows for PR 2 join it, because the join is on (session, PR).
    const pr2 = rows.filter((r) => r.prNumber === 2);
    expect(pr2.map((r) => r.repo).sort()).toEqual(["acme/notes", "acme/widget"]);
    for (const r of pr2) expect(r.gate.matched).toBe(true);
    expect(rows.find((r) => r.prNumber === 3).gate.matched).toBe(true);
  });

  test("a campaign session's closing gate covers its sole merge", async () => {
    const [row] = await merges("sessions=m-camp");
    expect(row.gate.gated).toBe(true);
    expect(row.gate.gatedBy).toBe("closing-single");
  });

  test("every row says whether it predates the standardized gate phrases", async () => {
    const [old] = await merges("sessions=m-old");
    expect(old.preStandardization).toBe(true);
    const [now] = await merges("sessions=m-gated");
    expect(now.preStandardization).toBe(false);
    // ...and a bare merge carries it too, though its `gate` is null.
    expect((await merges("sessions=m-bare"))[0].preStandardization).toBe(false);
  });

  test("the envelope carries the instant AND the local date a client says", async () => {
    const { body } = await get("/api/merges?sessions=m-gated");
    expect(body.rulesStandardized).toBe(PIPELINE_RULES_STANDARDIZED);
    expect(body.rulesStandardizedDate).toBe(PIPELINE_RULES_STANDARDIZED_DATE);
  });
});

// ---------------------------------------------------------------- `?prs=`

describe("/api/merges?prs= answers by GitHub coordinate", () => {
  let running: RunningServer;
  let s: SqliteStore;
  let base: string;

  beforeEach(async () => {
    s = store("prs.db");
    // `acme/widget` is configured BOTH as a coordinate and as a checkout path,
    // which is the ordinary shape — the alias fold has to resolve them to one
    // repo rather than call the coordinate ambiguous.
    ev(s, { sessionId: "p-one", kind: "merge-cmd", ts: "2026-09-10T10:00:00.000Z", repo: "acme/widget", prNumber: 900, uuid: "p1" });
    ev(s, { sessionId: "p-one", kind: "gate-review-floor", ts: "2026-09-10T09:55:00.000Z", uuid: "p2", quote: "review floor: reviewed by code-reviewer" });
    // A different repo, same PR number — a coordinate query must not return it.
    ev(s, { sessionId: "p-two", kind: "merge-cmd", ts: "2026-09-10T11:00:00.000Z", repo: "acme/notes", prNumber: 900, uuid: "p3" });
    // A `gate-campaign` line whose `pr_number` is the CAMPAIGN INDEX "PR 900/3",
    // not a PR — the trap the `pipeline_merge_event` view exists to keep out of
    // this query, and the reason it never reads the base table.
    ev(s, { sessionId: "p-three", kind: "gate-campaign", ts: "2026-09-10T12:00:00.000Z", repo: "acme/widget", prNumber: 900, uuid: "p4", quote: "campaign gate PR 900/3" });
    // ...and a merge event no session can be attributed to: there is no
    // sessionId to answer with, so it is not an answer.
    ev(s, { sessionId: null as unknown as string, kind: "merge-cmd", ts: "2026-09-10T12:30:00.000Z", repo: "acme/widget", prNumber: 900, uuid: "p5" });

    // THE PHANTOM, rebuilt from the rule that produces it (session
    // `05c4a046-…`): the squash message is composed standing in one repo, so its
    // event falls back to the session's own project, and the `gh pr merge` runs
    // after a `cd` to another, which it NAMES. The ledger reconciles the two
    // blocks into one row spelled with the command's repo; the raw `repo` column
    // still says both. `acme/docs#2` is therefore a PR that never existed.
    ev(s, { sessionId: "p-ghost", kind: "squash-composed", ts: "2026-09-10T10:00:00.000Z", project: "acme/docs", repo: "acme/docs", prNumber: 2, uuid: "h1", toolUseId: "tu-h1", quote: "Land the thing" });
    ev(s, { sessionId: "p-ghost", kind: "merge-cmd", ts: "2026-09-10T10:00:30.000Z", project: "acme/docs", repo: "acme/notes", prNumber: 2, uuid: "h2", toolUseId: "tu-h2" });
    // The command's own tool_result — what makes its row the CONFIRMED one.
    ev(s, { sessionId: "p-ghost", kind: "merge-ok", ts: "2026-09-10T10:00:31.000Z", project: "acme/docs", uuid: "h3", toolUseId: "tu-h2", quote: "merged" });
    ev(s, { sessionId: "p-ghost", kind: "gate-review-floor", ts: "2026-09-10T09:59:00.000Z", project: "acme/docs", uuid: "h4", quote: "review floor: reviewed by code-reviewer" });

    // ONE COORDINATE, TWO SESSIONS — the ghost-discovery shape: a PR whose
    // merge was attempted in one session and landed in another.
    ev(s, { sessionId: "p-first", kind: "merge-cmd", ts: "2026-09-10T08:00:00.000Z", repo: "acme/widget", prNumber: 7, uuid: "f1" });
    ev(s, { sessionId: "p-second", kind: "merge-cmd", ts: "2026-09-10T09:00:00.000Z", repo: "acme/widget", prNumber: 7, uuid: "f2" });

    // A coordinate no `repoUrls` KEY names, only a VALUE: the config maps a
    // checkout path to `acme/gadget`, the composition is recorded under that
    // path and the command under the bare coordinate. Reading the map backwards
    // finds only the path, and so only the composition.
    ev(s, { sessionId: "p-literal", kind: "squash-composed", ts: "2026-09-10T10:00:00.000Z", project: "/w/checkouts/gadget", repo: "/w/checkouts/gadget", prNumber: 42, uuid: "l1", toolUseId: "tu-l1", quote: "Ship it" });
    ev(s, { sessionId: "p-literal", kind: "merge-cmd", ts: "2026-09-10T10:00:20.000Z", project: "/w/checkouts/gadget", repo: "acme/gadget", prNumber: 42, uuid: "l2", toolUseId: "tu-l2" });
    ev(s, { sessionId: "p-literal", kind: "merge-ok", ts: "2026-09-10T10:00:21.000Z", project: "/w/checkouts/gadget", uuid: "l3", toolUseId: "tu-l2", quote: "merged" });

    // TWO REPOS AND TWO PR NUMBERS that cross: asking for `widget#11` and
    // `notes#12` must not return `widget#12` or `notes#11`.
    ev(s, { sessionId: "p-cross-a", kind: "merge-cmd", ts: "2026-09-10T13:00:00.000Z", repo: "acme/widget", prNumber: 11, uuid: "x1" });
    ev(s, { sessionId: "p-cross-a", kind: "merge-cmd", ts: "2026-09-10T13:05:00.000Z", repo: "acme/widget", prNumber: 12, uuid: "x2" });
    ev(s, { sessionId: "p-cross-b", kind: "merge-cmd", ts: "2026-09-10T14:00:00.000Z", repo: "acme/notes", prNumber: 11, uuid: "x3" });
    ev(s, { sessionId: "p-cross-b", kind: "merge-cmd", ts: "2026-09-10T14:05:00.000Z", repo: "acme/notes", prNumber: 12, uuid: "x4" });

    // ---- fix round 2 ----

    // F1. ONE SESSION, TWO MERGES, ONE PR NUMBER. Repos mint `#N`
    // independently, so `acme/widget#21` and `acme/notes#21` are two different
    // PRs; two `merge-cmd` blocks is exactly the shape `reconcileRepos` refuses
    // to fold, so the ledger holds two rows and the forward mapping two
    // coordinates. Keyed on (session, PR) the pair collided and one real merge
    // was dropped — but only when BOTH coordinates were asked in one request,
    // which made the answer a function of the batch.
    ev(s, { sessionId: "p-dual", kind: "merge-cmd", ts: "2026-09-10T15:00:00.000Z", repo: "acme/widget", prNumber: 21, uuid: "d1", toolUseId: "tu-d1" });
    ev(s, { sessionId: "p-dual", kind: "merge-ok", ts: "2026-09-10T15:00:01.000Z", uuid: "d2", toolUseId: "tu-d1", quote: "merged" });
    ev(s, { sessionId: "p-dual", kind: "merge-cmd", ts: "2026-09-10T15:10:00.000Z", repo: "acme/notes", prNumber: 21, uuid: "d3", toolUseId: "tu-d3" });
    ev(s, { sessionId: "p-dual", kind: "merge-ok", ts: "2026-09-10T15:10:01.000Z", uuid: "d4", toolUseId: "tu-d3", quote: "merged" });

    // F2. THE `via` FIXTURES — TWO of them, because `SessionMergeRow.via` is
    // written in two places and each fixture can only reach one. NEITHER carries
    // a `merge-ok`, so `mergeOk` is false on every row and cannot break the tie,
    // and in both the composition that stood in `acme/alpha` falls back to its
    // own project (not explicit) while the blocks naming `acme/zulu` are
    // explicit — so `reconcileRepos` folds each PR into ONE ledger row spelled
    // `acme/zulu`. This route keys per repo and keeps two rows, and `acme/alpha`
    // sorts FIRST: the answer a codepoint tie-break gives when `via` is not
    // consulted at all.
    //
    // PR 77: the `acme/zulu` row is ONE `merge-cmd` block, so its `via` comes
    // from the field's own expression.
    ev(s, { sessionId: "p-via", kind: "squash-composed", ts: "2026-09-10T16:00:00.000Z", project: "acme/alpha", repo: "acme/alpha", prNumber: 77, uuid: "v1", toolUseId: "tu-v1", quote: "Land it" });
    ev(s, { sessionId: "p-via", kind: "merge-cmd", ts: "2026-09-10T16:00:30.000Z", project: "acme/alpha", repo: "acme/zulu", prNumber: 77, uuid: "v3", toolUseId: "tu-v3" });
    // PR 78: the `acme/zulu` row is TWO blocks whose EARLIER one is a
    // composition, so its `via` comes from the cross-block precedence line
    // instead — the expression alone would leave it `squash-composed`.
    ev(s, { sessionId: "p-via", kind: "squash-composed", ts: "2026-09-10T16:10:00.000Z", project: "acme/alpha", repo: "acme/alpha", prNumber: 78, uuid: "w1", toolUseId: "tu-w1", quote: "Land it too" });
    ev(s, { sessionId: "p-via", kind: "squash-composed", ts: "2026-09-10T16:10:10.000Z", project: "acme/alpha", repo: "acme/zulu", prNumber: 78, uuid: "w2", toolUseId: "tu-w2", quote: "Land it too" });
    ev(s, { sessionId: "p-via", kind: "merge-cmd", ts: "2026-09-10T16:10:30.000Z", project: "acme/alpha", repo: "acme/zulu", prNumber: 78, uuid: "w3", toolUseId: "tu-w3" });

    // F3. A COORDINATE NO CONFIG NAMES, recorded literally on a ledger row:
    // `acme/zeta` is neither a `repoUrls` key nor a `repoUrls` value, so the
    // corpus half of `unmapped` is the only thing that can map it. `acme/loose`
    // shares its PR number — so the same candidate sessions and the same ledger
    // are consulted — and is named by neither half.
    ev(s, { sessionId: "p-loose", kind: "merge-cmd", ts: "2026-09-10T17:00:00.000Z", repo: "acme/zeta", prNumber: 50, uuid: "z1", toolUseId: "tu-z1" });
    ev(s, { sessionId: "p-loose", kind: "merge-ok", ts: "2026-09-10T17:00:01.000Z", uuid: "z2", toolUseId: "tu-z1", quote: "merged" });

    // ---- fix round 3 ----

    // F4. A MIXED-CASE `repoUrls` VALUE. Every other fixture's configured
    // coordinate is already lowercase, so the case-fold on the forward mapping
    // never had to do anything: this checkout path maps to `Acme/MixedCase`,
    // and the request below spells it `acme/mixedcase`.
    ev(s, { sessionId: "p-mixed", kind: "merge-cmd", ts: "2026-09-10T18:00:00.000Z", project: "/w/checkouts/Mixed", repo: "/w/checkouts/Mixed", prNumber: 60, uuid: "mx1", toolUseId: "tu-mx1" });
    ev(s, { sessionId: "p-mixed", kind: "merge-ok", ts: "2026-09-10T18:00:01.000Z", project: "/w/checkouts/Mixed", uuid: "mx2", toolUseId: "tu-mx1", quote: "merged" });

    running = await startServer({
      store: s,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      heartbeatPath: null,
      intervalMinutes: 0,
      repoPaths: { "acme/widget": "/w/checkouts/widget" },
      repoUrls: {
        "acme/widget": "acme/widget",
        "acme/notes": "acme/notes",
        "acme/docs": "acme/docs",
        // The `via` fixture's two repos. Configured, so that test says nothing
        // about the corpus half of `unmapped` — `acme/zeta` below is what says
        // that, and it is deliberately absent from this map.
        "acme/alpha": "acme/alpha",
        "acme/zulu": "acme/zulu",
        // A coordinate reachable only as a VALUE — no key spells it.
        "/w/checkouts/gadget": "acme/gadget",
        // ...and one whose value is spelled with capitals.
        "/w/checkouts/Mixed": "Acme/MixedCase",
        // Two keys for one coordinate that NOTHING aliases together. Once the
        // resolution runs FORWARD there is no fold to disambiguate and so
        // nothing to refuse.
        "orgz/one": "Org/Dup",
        "orgz/two": "Org/Dup",
      },
    });
    base = `http://127.0.0.1:${running.port}`;
  });
  afterEach(() => {
    running.stop();
    s.close();
  });

  const get = async (path: string) => {
    const res = await fetch(`${base}${path}`);
    return { status: res.status, body: (await res.json()) as any };
  };
  const prs = async (q: string) => (await get(`/api/merges?prs=${encodeURIComponent(q)}`)).body;

  test("a coordinate reachable under two keys resolves to one repo", async () => {
    const { status, body } = await get("/api/merges?prs=acme/widget%23900");
    expect(status).toBe(200);
    expect(body.merges).toHaveLength(1);
    // ONE row: not `p-two` (the same PR number in another repo), not `p-three`
    // (a campaign INDEX of 900 on a gate line, which the view keeps out) and not
    // the session-less event (nothing to answer with).
    expect(body.merges[0].sessionId).toBe("p-one");
    expect(body.merges[0].prNumber).toBe(900);
    expect(body.unmapped).toEqual([]);
  });

  test("...and the rows carry the same gate block as the `?sessions=` form", async () => {
    const body = await prs("acme/widget#900");
    expect(body.merges[0].gate.matched).toBe(true);
    expect(body.merges[0].gate.gatedBy).toBe("gate");
    expect(body.merges[0].preStandardization).toBe(false);
  });

  test("the coordinate is matched case-insensitively", async () => {
    const body = await prs("ACME/Widget#900");
    expect(body.merges.map((m: any) => m.sessionId)).toEqual(["p-one"]);
  });

  // ---- fix round 1: the repo half is the LEDGER's, not the raw column's ----

  test("the repo a merge was AIMED at answers; the composition's own repo does not", async () => {
    // `acme/docs#2` never existed: the composition stood there, the merge ran in
    // `acme/notes`. Before the fix this answered with a row, a
    // `…/acme/docs/pull/2` link and a gate borrowed from the real merge.
    const ghost = await prs("acme/docs#2");
    expect(ghost.merges).toEqual([]);
    // ...and NOT because the repo is unknown — it is configured.
    expect(ghost.unmapped).toEqual([]);

    // The real coordinate answers once, with the CONFIRMED row: the session
    // recorded two (the composition under `acme/docs`, the command under
    // `acme/notes`), and `?prs=` reports the command that ran.
    const real = await prs("acme/notes#2");
    expect(real.merges).toHaveLength(1);
    expect(real.merges[0].sessionId).toBe("p-ghost");
    expect(real.merges[0].repo).toBe("acme/notes");
    expect(real.merges[0].mergeOk).toBe(true);
    expect(real.merges[0].url).toBe("https://github.com/acme/notes/pull/2");
    expect(real.merges[0].gate.matched).toBe(true);
    expect(real.merges[0].gate.gated).toBe(true);
  });

  test("a coordinate recorded as a literal repo key is found, command row and all", async () => {
    // `acme/gadget` is a `repoUrls` VALUE and no `repoUrls` KEY. Reading the map
    // backwards resolved it to the checkout path alone, which found the
    // composition and dropped the `gh pr merge` recorded under the coordinate.
    const body = await prs("acme/gadget#42");
    expect(body.unmapped).toEqual([]);
    expect(body.merges).toHaveLength(1);
    expect(body.merges[0].sessionId).toBe("p-literal");
    expect(body.merges[0].repo).toBe("acme/gadget");
    expect(body.merges[0].mergeOk).toBe(true);
    // No `repoUrls` entry, but the key IS a coordinate: the merges-only map
    // links a literal `owner/repo` key as itself (review 5 P6).
    expect(body.merges[0].url).toBe("https://github.com/acme/gadget/pull/42");
  });

  // ---- fix round 2: the key is the MATCHED COORDINATE ----

  test("two merges sharing a PR number in one session both answer, asked together", async () => {
    // `acme/widget#21` and `acme/notes#21` are two PRs, merged by one session.
    // Keyed on (session, PR) they collided and `prefer`'s repo tie-break
    // answered `acme/notes` alone — so the batch decided which merge existed.
    const both = await prs("acme/widget#21,acme/notes#21");
    expect(both.merges).toHaveLength(2);
    // Compared by URL, not by `repo`: the row's repo is the CANONICAL key, and
    // `acme/widget` is configured as a checkout path too, so it comes back
    // spelled `/w/checkouts/widget`. The link is the coordinate.
    expect(both.merges.map((m: any) => m.url)).toEqual([
      "https://github.com/acme/widget/pull/21",
      "https://github.com/acme/notes/pull/21",
    ]);
    for (const m of both.merges) {
      expect(m.sessionId).toBe("p-dual");
      expect(m.prNumber).toBe(21);
      expect(m.mergeOk).toBe(true);
      expect(m.gate.matched).toBe(true);
    }
    // ...and each answers the same row alone, which is what made the defect
    // invisible to every one-coordinate call.
    expect((await prs("acme/widget#21")).merges.map((m: any) => m.url)).toEqual([
      "https://github.com/acme/widget/pull/21",
    ]);
    expect((await prs("acme/notes#21")).merges.map((m: any) => m.url)).toEqual([
      "https://github.com/acme/notes/pull/21",
    ]);
  });

  test("...while the two spellings of ONE merge still collapse to one row", async () => {
    // The other direction of the same key: `p-ghost` and `p-literal` each have
    // two merges rows and one ledger row, so one coordinate and one answer. A
    // key carrying the raw repo would split both back into two.
    expect((await prs("acme/notes#2")).merges).toHaveLength(1);
    expect((await prs("acme/gadget#42")).merges).toHaveLength(1);
  });

  test("`via` decides which spelling answers, not the repo's codepoint order", async () => {
    // Two rows for one merge, NEITHER confirmed: `acme/alpha` holds the
    // composition, `acme/zulu` the command. `acme/alpha` sorts first, so any
    // reading that lets `mergeOk` decide alone answers with the composition's
    // repo — a row for a message that was composed, not a merge that ran.
    const body = await prs("acme/zulu#77");
    expect(body.merges).toHaveLength(1);
    expect(body.merges[0].sessionId).toBe("p-via");
    expect(body.merges[0].repo).toBe("acme/zulu");
    expect(body.merges[0].mergeOk).toBe(false);
  });

  test("...and when the composition arrived FIRST in the same repo", async () => {
    // PR 78's `acme/zulu` row is two blocks, the composition earlier than the
    // command — so the row is `merge-cmd` only because the cross-block
    // precedence upgrades it. Without that it ties with `acme/alpha` and the
    // codepoint order answers with the composition's repo again.
    const body = await prs("acme/zulu#78");
    expect(body.merges).toHaveLength(1);
    expect(body.merges[0].repo).toBe("acme/zulu");
    expect(body.merges[0].mergeOk).toBe(false);
  });

  test("a coordinate only the corpus names is mapped; one nothing names is not", async () => {
    // `acme/zeta` is in no `repoUrls` entry, key or value — the candidate
    // sessions' own ledger rows are the only thing that names it.
    const zeta = await prs("acme/zeta#50");
    expect(zeta.unmapped).toEqual([]);
    expect(zeta.merges.map((m: any) => m.sessionId)).toEqual(["p-loose"]);
    expect(zeta.merges[0].repo).toBe("acme/zeta");
    // A literal `owner/repo` key links as itself (review 5 P6).
    expect(zeta.merges[0].url).toBe("https://github.com/acme/zeta/pull/50");
    // Same PR number, so the same candidates and the same ledger — and this
    // coordinate is named by neither half of the mapping.
    const loose = await prs("acme/loose#50");
    expect(loose.merges).toEqual([]);
    expect(loose.unmapped).toEqual(["acme/loose#50"]);
  });

  test("one coordinate, two sessions: both merging sessions answer", async () => {
    const body = await prs("acme/widget#7");
    expect(body.merges.map((m: any) => m.sessionId).sort()).toEqual(["p-first", "p-second"]);
    for (const m of body.merges) expect(m.prNumber).toBe(7);
  });

  test("two coordinates do not cross: the pair is the key, never the repo alone", async () => {
    const body = await prs("acme/widget#11,acme/notes#12");
    expect(
      body.merges.map((m: any) => `${m.sessionId}#${m.prNumber}`).sort(),
    ).toEqual(["p-cross-a#11", "p-cross-b#12"]);
  });

  // ---- fix round 3: two lines of the fix that nothing yet pinned ----
  //
  // Both tests below are GREEN against the code as it stands — they are
  // regression pins, not the red-first evidence of a defect. Each was written
  // because the round-2 verify pass mutated a line of `mergesForCoordinates`
  // and all 32 tests stayed green.

  test("two PRs of ONE repo in one session both answer: the PR number is in the key", async () => {
    // `p-cross-a` merged `acme/widget#11` and `acme/widget#12`: one session,
    // one coordinate, two PRs. The group key is (session, coordinate, PR
    // number), and dropping its PR-number component folds the pair into one row
    // — one of two real merges gone. Nothing else reaches that component: every
    // other fixture sharing a session differs by coordinate as well.
    const both = await prs("acme/widget#11,acme/widget#12");
    // Sorted by merge instant: 13:00 then 13:05.
    expect(both.merges.map((m: any) => `${m.sessionId}#${m.prNumber}`)).toEqual([
      "p-cross-a#11",
      "p-cross-a#12",
    ]);
    expect(both.unmapped).toEqual([]);
  });

  test("a configured coordinate spelled with capitals still matches a lowercase request", async () => {
    // `repoUrls` maps `/w/checkouts/Mixed` to `Acme/MixedCase`, so the fold on
    // the FORWARD mapping is the only thing that lets the ledger row meet the
    // asked `acme/mixedcase`. Without it the row is skipped and the answer is
    // an EMPTY list with an empty `unmapped` — the config half of `unmapped`
    // folds case independently, so the miss reads as "configured, no merge of
    // that PR" rather than as an unknown repo. The other direction (a REQUEST
    // spelled with capitals) is pinned above, and cannot reach this line:
    // every other fixture's configured value is already lowercase.
    const body = await prs("acme/mixedcase#60");
    expect(body.merges).toHaveLength(1);
    expect(body.merges[0].sessionId).toBe("p-mixed");
    expect(body.merges[0].prNumber).toBe(60);
    expect(body.merges[0].mergeOk).toBe(true);
    expect(body.unmapped).toEqual([]);
  });

  test("two keys for one coordinate is no longer a refusal", async () => {
    // The reverse resolution called this ambiguous and 400ed. Forward, the
    // question does not arise: a merge maps to one coordinate or none.
    const { status, body } = await get("/api/merges?prs=Org/Dup%2312");
    expect(status).toBe(200);
    expect(body.merges).toEqual([]);
    expect(body.unmapped).toEqual([]);
  });

  test("`#0` and a zero-padded number are malformed, not renumbered", async () => {
    for (const bad of ["acme/widget#0", "acme/widget#0900"]) {
      const { status, body } = await get(`/api/merges?prs=${encodeURIComponent(bad)}`);
      expect(status).toBe(400);
      expect(body.error).toContain("owner/repo#number");
    }
    // `#0900` renumbered to 900 answered with PR 900's row — a different
    // question than the one asked.
    expect((await get("/api/merges?prs=acme/widget%230900")).body.merges).toBeUndefined();
  });

  test("a coordinate no config names is listed under `unmapped`, with no rows", async () => {
    const { status, body } = await get("/api/merges?prs=nobody/nothing%235");
    expect(status).toBe(200);
    expect(body.merges).toEqual([]);
    expect(body.unmapped).toEqual(["nobody/nothing#5"]);
  });

  test("exactly one of sessions= and prs=, tested by PRESENCE", async () => {
    // An EMPTY value still names its form: `?sessions=x&prs=` asks for two
    // things, and answering it with the `?sessions=` answer is the silent wrong
    // answer this check exists to refuse.
    for (const q of ["?sessions=x&prs=", "?sessions=&prs=x", "?sessions=x&prs=y", ""]) {
      const r = await get(`/api/merges${q}`);
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("exactly one of sessions= or prs= is required");
    }
    // ...and a form named alone but left empty is refused by ITS OWN message.
    expect((await get("/api/merges?sessions=")).body.error).toBe("sessions is required");
    expect((await get("/api/merges?prs=")).body.error).toBe("prs is required");
  });

  test("the coordinate list is capped at 200 and says so", async () => {
    const many = Array.from({ length: SESSION_IDS_MAX + 1 }, (_, i) => `acme/widget#${i + 1}`).join(",");
    const { body } = await get(`/api/merges?prs=${encodeURIComponent(many)}`);
    expect(body.limit).toBe(SESSION_IDS_MAX);
    expect(body.truncated).toBe(true);
    const under = await get("/api/merges?prs=acme/widget%23900");
    expect(under.body.truncated).toBe(false);
  });

  test("a malformed coordinate is refused, never answered with an empty list", async () => {
    const { status, body } = await get("/api/merges?prs=acme-widget-900");
    expect(status).toBe(400);
    // ...and the refusal says WHAT a coordinate looks like. Before this PR the
    // same request answered 400 "sessions is required", which is a different
    // sentence about a different mistake.
    expect(body.error).toContain("owner/repo#number");
  });
});
