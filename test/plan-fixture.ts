// A REAL plan directory and a REAL seeded database for the live strip's tests.
//
// It exists so the strip is never tested against hand-written props. The rule
// this campaign works under is "render the real payload and mutate your own
// fix": a `plan` object typed by hand into a fixture would let the whole join be
// deleted with the suite green, because nothing in the assertion would have
// touched it. So both sides — `test/routes.test.ts`, which drives a real server
// over HTTP, and `test/webclient.test.ts`, which renders the DOM — build their
// input from these files and these rows, through `LivePlanIndex` and
// `/api/live`.
//
// Its shape is the corpus's, not a convenience: `paths` rows in the
// punctuation-normalized form ingest actually stores, titles in the
// `/fable-orchestrate …plans/<slug>.mdx…` form the DB actually harvests, and
// dispatch labels copied from real orchestrator descriptions.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SqliteStore } from "../src/store";
import type { UsageRow } from "../src/parse";

/** The plan with a slate (PRs 1-3), worked by two legs across a handover. */
export const SLATED_SLUG = "demo-live-strip-plan";
/** The majority case: a plan document that names no PRs at all. */
export const SLATELESS_SLUG = "demo-slateless-plan-file";
/** A 2-PR slate worked by a session whose label says PR 5 — step past total. */
export const OVERSTEP_SLUG = "demo-third-slated-plan";
/** Read and re-read by a session that never dispatched an implementer. */
export const READER_SLUG = "demo-reader-only-plan";
/** Worked by a session whose labels never number a PR. */
export const NOSTEP_SLUG = "demo-no-step-labels-plan";
/** Worked by a session that reviewed PR 1 and then MOVED ON to PR 2. */
export const STALEROUND_SLUG = "demo-stale-round-plan";

/** Leg 1 of `SLATED_SLUG` — ends before `EXEC` begins, so `EXEC` is a handover. */
export const PRIOR = "prior-session-0001";
/** Leg 2 of `SLATED_SLUG`: the strip's headline case — PR 2 of 3, round 3. */
export const EXEC = "exec-session-0001";
/** Reads `READER_SLUG` five times and dispatches no implementer: NO strip. */
export const READER = "reader-session-001";
/** `SLATELESS_SLUG`, labelled `PR 1`: renders `PR 1` with no denominator. */
export const SLATELESS = "slateless-session1";
/** `OVERSTEP_SLUG` (slate of 2), labelled `PR 5`: renders a bare `PR 5`. */
export const OVERSTEP = "overstep-session1";
/** `NOSTEP_SLUG`, labelled only with a fix round: no step fragment at all. */
export const NOSTEP = "nostep-session-01";
/**
 * `STALEROUND_SLUG`: a fix round on PR 1, and then PR 2 dispatched. The round is
 * PR 1's and must NOT ride along into `PR 2` — the defect the live dashboard
 * showed on this campaign's own session (`PR 2 of 6 · round 2`, round 2 being
 * PR 1's). Every other seeded session labels its round AFTER its step, which is
 * the ordering that hid this.
 */
export const STALEROUND = "staleround-session1";
/**
 * A third leg of `SLATED_SLUG` that the warm attribution CANNOT see: two path
 * references (below `PLAN_MIN_PATH_REFS`) and no harvested title at refresh
 * time. `titleTheLateSession` gives it one afterwards, which is the real race —
 * `session_meta` is written by ingest and the index is warmed by the same tick,
 * so a title can land between two refreshes while the strip is being read.
 */
export const LATE = "late-session-00001";

/** `plans/<slug>.mdx` as ingest stores a tool path: no punctuation, lowercased. */
function pathsText(slug: string): string {
  return `Users rune source private mimir plans ${slug.replace(/-/g, " ")} mdx`;
}

/** A plan document with an at-a-glance slate table — the `| PR |` header form. */
function slatedPlan(title: string, prs: number): string {
  const rows = Array.from(
    { length: prs },
    (_, i) => `| **${i + 1} — step ${i + 1}** | it does a thing | Low |`,
  ).join("\n");
  return `---
title: "${title}"
plan_status: ready
---

# ${title}

| PR | In one sentence | Risk |
|---|---|---|
${rows}
`;
}

/**
 * Write the six plan files, and return the directory holding them.
 *
 * The parent is passed in rather than created here so the caller's `rmSync`
 * covers it.
 */
export function writePlanDir(parent: string): string {
  const dir = join(parent, "plans");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${SLATED_SLUG}.mdx`), slatedPlan("The live strip demo plan", 3));
  writeFileSync(join(dir, `${OVERSTEP_SLUG}.mdx`), slatedPlan("The third slated plan", 2));
  writeFileSync(join(dir, `${READER_SLUG}.mdx`), slatedPlan("The reader-only plan", 2));
  writeFileSync(join(dir, `${NOSTEP_SLUG}.mdx`), slatedPlan("The unlabelled plan", 2));
  writeFileSync(join(dir, `${STALEROUND_SLUG}.mdx`), slatedPlan("The stale-round plan", 3));
  // NO SLATE, and that is the majority: 126 of 177 corpus plan files name no PR
  // ordinals in any of the three spellings the parser reads.
  writeFileSync(
    join(dir, `${SLATELESS_SLUG}.mdx`),
    `---
title: "A plan with no slate at all"
plan_status: ready
---

# A plan with no slate at all

Prose, a decision, and nothing that looks like a PR heading.
`,
  );
  return dir;
}

function row(over: Partial<UsageRow>): UsageRow {
  return {
    dedupKey: `${over.messageId ?? "m"} ${over.sessionId ?? ""}`,
    messageId: "m",
    requestId: "req",
    timestamp: "2026-08-14T09:00:00.000Z",
    model: "claude-opus-4-8",
    project: "/Users/rune/source/private/claude-usage",
    sessionId: "s",
    sourceFile: "/tmp/a.jsonl",
    input: 100,
    output: 10,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    agentId: null,
    ...over,
  };
}

/** One session: a usage span, a harvested title, and N references to a plan. */
export function seedSession(
  store: SqliteStore,
  opts: {
    sessionId: string;
    slug: string;
    startedAt: string;
    endedAt: string;
    refs: number;
    /** Absent means no title at all — the state 1,018 corpus sessions are in. */
    title?: string;
  },
): void {
  store.upsert(
    row({ messageId: `${opts.sessionId}-a`, sessionId: opts.sessionId, timestamp: opts.startedAt }),
  );
  store.upsert(
    row({ messageId: `${opts.sessionId}-b`, sessionId: opts.sessionId, timestamp: opts.endedAt }),
  );
  if (opts.title !== undefined) {
    store.upsertSessionMeta({
      sessionId: opts.sessionId,
      title: opts.title,
      createdAt: opts.startedAt,
    });
  }
  for (let i = 0; i < opts.refs; i++) {
    store.upsertText({
      sessionId: opts.sessionId,
      uuid: `${opts.sessionId}-p${i}`,
      kind: "paths",
      project: "/Users/rune/source/private/claude-usage",
      timestamp: opts.startedAt,
      text: pathsText(opts.slug),
    });
  }
}

/** One dispatch: an agent's own usage row, its resolved type, and its label. */
export function seedDispatch(
  store: SqliteStore,
  opts: { sessionId: string; agentId: string; at: string; type: string; description: string },
): void {
  store.upsert(
    row({
      messageId: `${opts.agentId}-m`,
      sessionId: opts.sessionId,
      timestamp: opts.at,
      agentId: opts.agentId,
    }),
  );
  store.upsertAgentType({ agentId: opts.agentId, agentType: opts.type });
  store.upsertLink({
    toolUseId: `${opts.agentId}-t`,
    agentId: opts.agentId,
    description: opts.description,
  });
}

/** The title an orchestrated session actually gets harvested with. */
export function orchestrateTitle(slug: string): string {
  return `/fable-orchestrate ~/source/private/mimir/plans/${slug}.mdx — fresh session to execute it`;
}

/** Seed every session the strip's tests read. See the constants above. */
export function seedPlanStore(store: SqliteStore): void {
  // Leg 1 of the slated plan: a planning session that ENDS before leg 2 starts.
  seedSession(store, {
    sessionId: PRIOR,
    slug: SLATED_SLUG,
    startedAt: "2026-08-13T06:00:00.000Z",
    endedAt: "2026-08-13T07:00:00.000Z",
    refs: 4,
    title: orchestrateTitle(SLATED_SLUG),
  });
  seedDispatch(store, {
    sessionId: PRIOR,
    agentId: "prior-a1",
    at: "2026-08-13T06:30:00.000Z",
    type: "opus-implementer",
    description: "Implement PR 1: the join",
  });

  // Leg 2, a day later: the live case. Two labels, and the LATER one wins each
  // extraction — `step` from the implement label, `round` from the fix round.
  seedSession(store, {
    sessionId: EXEC,
    slug: SLATED_SLUG,
    startedAt: "2026-08-14T09:00:00.000Z",
    endedAt: "2026-08-14T11:00:00.000Z",
    refs: 6,
    title: orchestrateTitle(SLATED_SLUG),
  });
  seedDispatch(store, {
    sessionId: EXEC,
    agentId: "exec-a1",
    at: "2026-08-14T09:10:00.000Z",
    type: "opus-implementer",
    description: "Implement PR 2: the live strip",
  });
  seedDispatch(store, {
    sessionId: EXEC,
    agentId: "exec-a2",
    at: "2026-08-14T10:30:00.000Z",
    type: "opus-finder",
    description: "Fix round 3 PR 156",
  });

  // THE GATE'S OWN CASE: both signals name the plan, it reads the file five
  // times — and it never dispatched an implementer, so it gets no strip.
  seedSession(store, {
    sessionId: READER,
    slug: READER_SLUG,
    startedAt: "2026-08-14T09:00:00.000Z",
    endedAt: "2026-08-14T09:40:00.000Z",
    refs: 5,
    title: orchestrateTitle(READER_SLUG),
  });
  seedDispatch(store, {
    sessionId: READER,
    agentId: "reader-a1",
    at: "2026-08-14T09:20:00.000Z",
    type: "general-purpose",
    description: "Summarise PR 2 of the plan",
  });

  // No slate: `total` is null and the step renders bare.
  seedSession(store, {
    sessionId: SLATELESS,
    slug: SLATELESS_SLUG,
    startedAt: "2026-08-14T09:00:00.000Z",
    endedAt: "2026-08-14T10:00:00.000Z",
    refs: 3,
    title: orchestrateTitle(SLATELESS_SLUG),
  });
  seedDispatch(store, {
    sessionId: SLATELESS,
    agentId: "slateless-a1",
    at: "2026-08-14T09:15:00.000Z",
    type: "opus-implementer",
    description: "Implement PR 1: the parse",
  });

  // A slate of 2 and a label saying PR 5 — plans do land past their slate's
  // greatest ordinal (1 of the 34 slated PLANS that carry a PR-numbered label
  // anywhere in the corpus attribution, re-measured 2026-08-14), and the
  // renderer's rule is about how `PR 5 of 2` READS, not about how often it
  // happens. Under the strip's own gate it has never fired — the 34 SESSIONS
  // that ever dispatched an implementer cover 13 slated plans and 0 oversteps —
  // so this session is the only place the rule is exercised at all.
  seedSession(store, {
    sessionId: OVERSTEP,
    slug: OVERSTEP_SLUG,
    startedAt: "2026-08-14T09:00:00.000Z",
    endedAt: "2026-08-14T10:00:00.000Z",
    refs: 3,
    title: orchestrateTitle(OVERSTEP_SLUG),
  });
  seedDispatch(store, {
    sessionId: OVERSTEP,
    agentId: "overstep-a1",
    at: "2026-08-14T09:15:00.000Z",
    type: "opus-implementer",
    description: "Implement PR 5: the extra one",
  });

  // Labels that never number a PR: the strip drops the fragment and keeps the
  // round and the legs, which is the majority shape.
  seedSession(store, {
    sessionId: NOSTEP,
    slug: NOSTEP_SLUG,
    startedAt: "2026-08-14T09:00:00.000Z",
    endedAt: "2026-08-14T10:00:00.000Z",
    refs: 3,
    title: orchestrateTitle(NOSTEP_SLUG),
  });
  seedDispatch(store, {
    sessionId: NOSTEP,
    agentId: "nostep-a1",
    at: "2026-08-14T09:15:00.000Z",
    type: "opus-implementer",
    description: "Fix round 2: the axis label",
  });

  // A ROUND THAT BELONGS TO THE PREVIOUS PR. The fix round is dispatched first
  // and the next implement label AFTER it, which is the ordering a campaign
  // actually produces at every step boundary — and the one no other session here
  // had, which is why the strip shipped PR 1's round beside PR 2.
  seedSession(store, {
    sessionId: STALEROUND,
    slug: STALEROUND_SLUG,
    startedAt: "2026-08-14T09:00:00.000Z",
    endedAt: "2026-08-14T11:00:00.000Z",
    refs: 4,
    title: orchestrateTitle(STALEROUND_SLUG),
  });
  seedDispatch(store, {
    sessionId: STALEROUND,
    agentId: "staleround-a1",
    at: "2026-08-14T09:20:00.000Z",
    type: "opus-implementer",
    description: "Implement PR 1: the join",
  });
  seedDispatch(store, {
    sessionId: STALEROUND,
    agentId: "staleround-a2",
    at: "2026-08-14T09:50:00.000Z",
    type: "opus-finder",
    description: "Fix round 2 PR 156",
  });
  seedDispatch(store, {
    sessionId: STALEROUND,
    agentId: "staleround-a3",
    at: "2026-08-14T10:20:00.000Z",
    type: "opus-implementer",
    description: "Implement PR 2: the live strip",
  });

  // Leg 3 of the slated plan, TITLELESS at seed time and holding only two path
  // references — so the corpus attribution the warm index builds does not
  // contain it at all. See `LATE`.
  seedSession(store, {
    sessionId: LATE,
    slug: SLATED_SLUG,
    startedAt: "2026-08-14T12:00:00.000Z",
    endedAt: "2026-08-14T13:00:00.000Z",
    refs: 2,
  });
  seedDispatch(store, {
    sessionId: LATE,
    agentId: "late-a1",
    at: "2026-08-14T12:10:00.000Z",
    type: "opus-implementer",
    description: "Implement PR 3: the page",
  });
}

/**
 * A FOURTH leg of the slated plan, written after the index has been warmed —
 * what an ingest tick landing mid-poll actually does to the leg universe.
 *
 * Fully attributable on its own (a title, four path references and an
 * implementer dispatch), so the very next `refresh` picks it up: that is what
 * makes a payload built across that refresh able to contradict itself, and what
 * the snapshot makes structurally impossible.
 */
export const EXTRA = "extra-session-00001";

export function seedExtraLeg(store: SqliteStore): void {
  seedSession(store, {
    sessionId: EXTRA,
    slug: SLATED_SLUG,
    startedAt: "2026-08-14T14:00:00.000Z",
    endedAt: "2026-08-14T15:00:00.000Z",
    refs: 4,
    title: orchestrateTitle(SLATED_SLUG),
  });
  seedDispatch(store, {
    sessionId: EXTRA,
    agentId: "extra-a1",
    at: "2026-08-14T14:10:00.000Z",
    type: "opus-implementer",
    description: "Implement PR 3: the page",
  });
}

// ---------------------------------------------------------------------------
// PR 3's additions: merges (so a plan has PRs at all), and a plan whose only
// activity is MONTHS old. Both live in their own exported functions rather than
// in `seedPlanStore`, so `/api/live`'s tests and `planlive.test.ts` see exactly
// the rows they saw before.
// ---------------------------------------------------------------------------

/** The repo a test maps in `repoUrls` — its PRs link. */
export const LINKED_REPO = "/Users/rune/source/private/claude-usage";
/** The repo NOTHING maps — its PRs render as unlinked numbers, and must. */
export const UNLINKED_REPO = "/Users/someone-else/unmapped-checkout";

/**
 * Two merges for `EXEC`, one per repo — the pair the PR-link rules need.
 *
 * `merge-cmd` + `merge-ok` on the same `tool_use_id` is what `pipeline_event`'s
 * view reads as a CONFIRMED merge (`state: "merged"`), which is the same shape
 * the real extractor writes for `gh pr merge`.
 */
export function seedPlanMerges(store: SqliteStore): void {
  const merge = (opts: {
    at: string;
    prNumber: number;
    repo: string;
    toolUseId: string;
    sessionId?: string;
  }): void => {
    for (const kind of ["merge-cmd", "merge-ok"] as const) {
      store.upsertPipelineEvent({
        sessionId: opts.sessionId ?? EXEC,
        uuid: `${opts.toolUseId}-${kind}`,
        toolUseId: opts.toolUseId,
        seq: 0,
        timestamp: opts.at,
        project: opts.repo,
        kind,
        prNumber: kind === "merge-cmd" ? opts.prNumber : null,
        repo: opts.repo,
        quote: `gh pr merge ${opts.prNumber} --squash`,
        markersVersion: 5,
      });
    }
  };
  merge({ at: "2026-08-14T09:45:00.000Z", prNumber: 41, repo: LINKED_REPO, toolUseId: "tu-41" });
  merge({ at: "2026-08-14T10:45:00.000Z", prNumber: 42, repo: UNLINKED_REPO, toolUseId: "tu-42" });
}

/**
 * A THIRD merge for `EXEC`, BETWEEN the other two, that never landed.
 *
 * `merge-cmd` with no `merge-ok` and nothing in `git log` to confirm it is what
 * the ledger reads as `merge-unconfirmed` (`pipeline-ledger.ts`) — the command
 * ran and its result was lost across a scan increment. It sits at 10:15, between
 * #41 (09:45) and #42 (10:45), because MID-SEQUENCE is the shape that matters:
 * `prs` is merge ORDER, so an unlanded merge in the middle shifts every merge
 * after it one step away from the slate step a positional pairing would give it.
 *
 * It is the production corpus's own shape, not a constructed one:
 * `claude-usage-plan-overview` is slate 1..6 with #156 merged, #157
 * merge-unconfirmed and #158 merged, and `claude-usage-post-narration-refactor`
 * is the same with the gap at the end (measured 2026-08-15; those two are every
 * slated row where `landed` and `prs.length` disagree).
 */
export const UNCONFIRMED_PR = 57;

export function seedUnconfirmedMerge(store: SqliteStore): void {
  store.upsertPipelineEvent({
    sessionId: EXEC,
    uuid: "tu-57-merge-cmd",
    toolUseId: "tu-57",
    seq: 0,
    timestamp: "2026-08-14T10:15:00.000Z",
    project: LINKED_REPO,
    kind: "merge-cmd",
    prNumber: UNCONFIRMED_PR,
    repo: LINKED_REPO,
    quote: `gh pr merge ${UNCONFIRMED_PR} --squash`,
    markersVersion: 5,
  });
}

/**
 * A merge with NO PR NUMBER — a bare `gh pr merge` on the current branch.
 *
 * On `LINKED_REPO`, deliberately: the repo IS in `repoUrls`, so this row is the
 * one that separates "the operator owes this repo an entry" from "this merge
 * never carried a number to link". 14 of the production ledger's 1,065 merges
 * are this shape (measured 2026-08-14, full-corpus window), and one of them is
 * plan-attributed.
 */
export const NUMBERLESS_TOOL_USE = "tu-bare";

export function seedNumberlessMerge(store: SqliteStore): void {
  for (const kind of ["merge-cmd", "merge-ok"] as const) {
    store.upsertPipelineEvent({
      sessionId: EXEC,
      uuid: `${NUMBERLESS_TOOL_USE}-${kind}`,
      toolUseId: NUMBERLESS_TOOL_USE,
      seq: 0,
      timestamp: "2026-08-14T10:50:00.000Z",
      project: LINKED_REPO,
      kind,
      prNumber: null,
      repo: LINKED_REPO,
      quote: "gh pr merge --squash",
      markersVersion: 5,
    });
  }
}

/**
 * Two MERGE-BEARING legs of the slated plan whose dispatches ran on different
 * models with wildly different token weights — the census fold's ordering test.
 *
 * `CampaignCensusRow.models` is documented "most tokens first", and a fold that
 * appends missing models in LEG order puts leg 1's 210-token model ahead of leg
 * 2's 2.1-million-token one.
 */
export const CENSUS_SMALL = "census-small-0001";
export const CENSUS_BIG = "census-big-000001";
export const CENSUS_SMALL_MODEL = "claude-haiku-4-5";
export const CENSUS_BIG_MODEL = "claude-opus-4-8";

export function seedCensusFoldLegs(store: SqliteStore): void {
  const leg = (opts: {
    sessionId: string;
    at: string;
    agentId: string;
    model: string;
    tokens: number;
    toolUseId: string;
    prNumber: number;
  }): void => {
    seedSession(store, {
      sessionId: opts.sessionId,
      slug: SLATED_SLUG,
      startedAt: opts.at,
      endedAt: new Date(Date.parse(opts.at) + 3_600_000).toISOString(),
      refs: 4,
      title: orchestrateTitle(SLATED_SLUG),
    });
    store.upsert(
      row({
        messageId: `${opts.agentId}-m`,
        sessionId: opts.sessionId,
        timestamp: opts.at,
        agentId: opts.agentId,
        model: opts.model,
        input: opts.tokens,
      }),
    );
    store.upsertAgentType({ agentId: opts.agentId, agentType: "opus-implementer" });
    store.upsertLink({
      toolUseId: `${opts.agentId}-t`,
      agentId: opts.agentId,
      description: "Implement PR 1: the join",
    });
    for (const kind of ["merge-cmd", "merge-ok"] as const) {
      store.upsertPipelineEvent({
        sessionId: opts.sessionId,
        uuid: `${opts.toolUseId}-${kind}`,
        toolUseId: opts.toolUseId,
        seq: 0,
        timestamp: new Date(Date.parse(opts.at) + 600_000).toISOString(),
        project: LINKED_REPO,
        kind,
        prNumber: kind === "merge-cmd" ? opts.prNumber : null,
        repo: LINKED_REPO,
        quote: `gh pr merge ${opts.prNumber} --squash`,
        markersVersion: 5,
      });
    }
  };
  // The SMALL model runs FIRST, so leg order and token order disagree.
  leg({
    sessionId: CENSUS_SMALL,
    at: "2026-08-11T09:00:00.000Z",
    agentId: "census-small-a1",
    model: CENSUS_SMALL_MODEL,
    tokens: 200,
    toolUseId: "tu-51",
    prNumber: 51,
  });
  leg({
    sessionId: CENSUS_BIG,
    at: "2026-08-12T09:00:00.000Z",
    agentId: "census-big-a1",
    model: CENSUS_BIG_MODEL,
    tokens: 2_000_000,
    toolUseId: "tu-52",
    prNumber: 52,
  });
}

/**
 * A plan whose only leg ran long before every other fixture leg — the window
 * default's own test.
 */
export const ANCIENT_SLUG = "demo-ancient-campaign-plan";
export const ANCIENT = "ancient-session-001";
/**
 * When that leg ran: a FIXED date, 200 days before the fixture's earliest other
 * leg (2026-06-10). It only has to be older than every window a test opens
 * (the 14-day default, `WINDOW_SINCE`), and a fixed date only grows older. Its
 * horizon is the rollup's own `PLANS_MAX_DAYS` floor, which drops it from the
 * corpus around 2035-11.
 */
export const ANCIENT_AT = new Date("2025-11-22T00:00:00.000Z");

/**
 * A FIXED `?since` for the window tests. The fixture's legs carry fixed dates,
 * so a window relative to now held none of them after ~2026-09-13 and its
 * assertions compared an empty list to an empty list. This one opens after the
 * ancient leg and the pre-standardization leg (2026-06-10), and before every
 * August leg.
 */
export const WINDOW_SINCE = "2026-08-01T00:00:00.000Z";

export function writeAncientPlanFile(dir: string): void {
  writeFileSync(join(dir, `${ANCIENT_SLUG}.mdx`), slatedPlan("The ancient campaign plan", 2));
}

/**
 * Seed it. It exists to catch ONE defect and it is a silent one: calling
 * `parsePipelineSince` unconditionally gives `/api/plans` the pipeline route's
 * 14-day default with no error and no caveat, and this plan is the row that
 * disappears when that happens.
 */
export function seedAncientLeg(store: SqliteStore): void {
  const startedAt = ANCIENT_AT.toISOString();
  const endedAt = new Date(ANCIENT_AT.getTime() + 3_600_000).toISOString();
  seedSession(store, {
    sessionId: ANCIENT,
    slug: ANCIENT_SLUG,
    startedAt,
    endedAt,
    refs: 4,
    title: orchestrateTitle(ANCIENT_SLUG),
  });
  seedDispatch(store, {
    sessionId: ANCIENT,
    agentId: "ancient-a1",
    at: new Date(ANCIENT_AT.getTime() + 600_000).toISOString(),
    type: "opus-implementer",
    description: "Implement PR 1: the ancient one",
  });
}

// ---------------------------------------------------------------------------
// PR 4's additions: the three shapes the PAGE renders that nothing above
// produces — two legs that OVERLAP (the timeline's second lane), a session that
// clears the path threshold on TWO plans (the shared-session marker), and a
// plan whose only merge landed before the gate phrases were standardized (the
// "no data, not a violation" rendering). Own functions, so `/api/live`'s tests
// and `planlive.test.ts` keep seeing exactly the rows they saw before.
// ---------------------------------------------------------------------------

/**
 * A plan file NOTHING has executed — the backlog, which is half of what the
 * plans page answers and which no fixture above produced (every plan file in
 * `writePlanDir` has a session).
 */
export const BACKLOG_SLUG = "demo-never-started-plan";

export function writeBacklogPlanFile(dir: string): void {
  writeFileSync(join(dir, `${BACKLOG_SLUG}.mdx`), slatedPlan("The plan nothing started", 3));
}

/** Two legs that ran at the same time, plus a 5-minute one — the lane + floor case. */
export const PARALLEL_SLUG = "demo-parallel-legs-plan";
/** The long leg: 09:00-15:00, and the one that merges. */
export const PARALLEL_LONG = "parallel-long-00001";
/** Starts INSIDE the long leg — concurrent, and the second lane's own case. */
export const PARALLEL_SHORT = "parallel-short-0001";
/**
 * Five minutes of a six-hour span — 1.4% of the axis, under `PLAN_LEG_MIN_PCT`.
 * Sequential (it starts after the other two have ended), so it is a HANDOVER as
 * well as the floor's case.
 */
export const PARALLEL_TINY = "parallel-tiny-00001";
/**
 * A session that references TWO plans above `PLAN_MIN_PATH_REFS` — 6 refs to
 * `PARALLEL_SLUG` and 4 to `SLATED_SLUG`. The argmax gives it to the parallel
 * plan and the other reference set is what the shared marker names. 44 corpus
 * sessions are in this state.
 */
export const SHARED_SESSION = "shared-session-0001";

export function writeParallelPlanFile(dir: string): void {
  writeFileSync(join(dir, `${PARALLEL_SLUG}.mdx`), slatedPlan("The parallel legs plan", 2));
}

export function seedParallelLegs(store: SqliteStore): void {
  seedSession(store, {
    sessionId: PARALLEL_LONG,
    slug: PARALLEL_SLUG,
    startedAt: "2026-08-12T09:00:00.000Z",
    endedAt: "2026-08-12T15:00:00.000Z",
    refs: 5,
    title: orchestrateTitle(PARALLEL_SLUG),
  });
  seedDispatch(store, {
    sessionId: PARALLEL_LONG,
    agentId: "parallel-long-a1",
    at: "2026-08-12T09:30:00.000Z",
    type: "opus-implementer",
    description: "Implement PR 1: the long one",
  });
  for (const kind of ["merge-cmd", "merge-ok"] as const) {
    store.upsertPipelineEvent({
      sessionId: PARALLEL_LONG,
      uuid: `tu-61-${kind}`,
      toolUseId: "tu-61",
      seq: 0,
      timestamp: "2026-08-12T14:00:00.000Z",
      project: LINKED_REPO,
      kind,
      prNumber: kind === "merge-cmd" ? 61 : null,
      repo: LINKED_REPO,
      quote: "gh pr merge 61 --squash",
      markersVersion: 5,
    });
  }
  // OPENS AND CLOSES INSIDE the long leg — the case `buildLegs`' trap 5 is about
  // and the one the second lane exists for.
  seedSession(store, {
    sessionId: PARALLEL_SHORT,
    slug: PARALLEL_SLUG,
    startedAt: "2026-08-12T10:00:00.000Z",
    endedAt: "2026-08-12T11:30:00.000Z",
    refs: 4,
    title: orchestrateTitle(PARALLEL_SLUG),
  });
  // Five minutes, three hours after everything else ended.
  seedSession(store, {
    sessionId: PARALLEL_TINY,
    slug: PARALLEL_SLUG,
    startedAt: "2026-08-12T18:00:00.000Z",
    endedAt: "2026-08-12T18:05:00.000Z",
    refs: 4,
    title: orchestrateTitle(PARALLEL_SLUG),
  });
}

/** The two-plan session — seeded last, so both plans already exist. */
export function seedSharedSession(store: SqliteStore): void {
  seedSession(store, {
    sessionId: SHARED_SESSION,
    slug: PARALLEL_SLUG,
    startedAt: "2026-08-12T12:00:00.000Z",
    endedAt: "2026-08-12T13:00:00.000Z",
    // NO TITLE: the attribution has to come from the path argmax alone, which is
    // the signal the shared marker is a statement about.
    refs: 6,
  });
  // ...and the SAME session reading the other plan, four times: above the
  // threshold, below the argmax.
  for (let i = 0; i < 4; i++) {
    store.upsertText({
      sessionId: SHARED_SESSION,
      uuid: `${SHARED_SESSION}-other-${i}`,
      kind: "paths",
      project: "/Users/rune/source/private/claude-usage",
      timestamp: "2026-08-12T12:10:00.000Z",
      text: pathsText(SLATED_SLUG),
    });
  }
}

/**
 * A session that reads the other plan TWICE — under `PLAN_MIN_PATH_REFS`.
 *
 * The bar is the whole meaning of the shared marker: every campaign session
 * opens a handful of unrelated plan files while reading the wiki, so a marker
 * read at "referenced at all" is on nearly every leg and says nothing. Dropping
 * the threshold from 3 to 1 takes the production corpus's marker from 66
 * sessions to 135 and ships green against every other fixture here — this is the
 * leg that notices.
 */
export const WEAK_REF_SESSION = "weakref-session-001";

export function seedWeakRefSession(store: SqliteStore): void {
  seedSession(store, {
    sessionId: WEAK_REF_SESSION,
    slug: PARALLEL_SLUG,
    startedAt: "2026-08-12T16:00:00.000Z",
    endedAt: "2026-08-12T16:30:00.000Z",
    refs: 5,
  });
  // Two references to a DIFFERENT plan: real reads, below the bar.
  for (let i = 0; i < 2; i++) {
    store.upsertText({
      sessionId: WEAK_REF_SESSION,
      uuid: `${WEAK_REF_SESSION}-other-${i}`,
      kind: "paths",
      project: "/Users/rune/source/private/claude-usage",
      timestamp: "2026-08-12T16:10:00.000Z",
      text: pathsText(SLATED_SLUG),
    });
  }
}

/**
 * A plan whose only merge landed BEFORE the gate phrases were standardized.
 *
 * The row it produces is `preStandard: true` with a silently-unreviewed merge on
 * it, which is the one case the page may not paint red: the phrase the
 * extractor looks for did not exist on that date, so the absence is no data.
 */
export const PRESTANDARD_SLUG = "demo-pre-rules-campaign-plan";
export const PRESTANDARD = "prestandard-sess-01";
/** Comfortably before `PIPELINE_RULES_STANDARDIZED` (2026-07-29, Oslo). */
export const PRESTANDARD_AT = "2026-06-10T09:00:00.000Z";

export function writePreStandardPlanFile(dir: string): void {
  writeFileSync(join(dir, `${PRESTANDARD_SLUG}.mdx`), slatedPlan("The pre-rules campaign", 2));
}

export function seedPreStandardMerge(store: SqliteStore): void {
  seedSession(store, {
    sessionId: PRESTANDARD,
    slug: PRESTANDARD_SLUG,
    startedAt: PRESTANDARD_AT,
    endedAt: "2026-06-10T12:00:00.000Z",
    refs: 4,
    title: orchestrateTitle(PRESTANDARD_SLUG),
  });
  seedDispatch(store, {
    sessionId: PRESTANDARD,
    agentId: "prestandard-a1",
    at: "2026-06-10T09:30:00.000Z",
    type: "opus-implementer",
    description: "Implement PR 1: the old one",
  });
  // NO gate event, NO reviewer verdict — the shape that reads as
  // "silently unreviewed" everywhere the date is not consulted.
  for (const kind of ["merge-cmd", "merge-ok"] as const) {
    store.upsertPipelineEvent({
      sessionId: PRESTANDARD,
      uuid: `tu-71-${kind}`,
      toolUseId: "tu-71",
      seq: 0,
      timestamp: "2026-06-10T11:00:00.000Z",
      project: LINKED_REPO,
      kind,
      prNumber: kind === "merge-cmd" ? 71 : null,
      repo: LINKED_REPO,
      quote: "gh pr merge 71 --squash",
      markersVersion: 5,
    });
  }
}

/**
 * Harvest `LATE`'s title — called AFTER the index has been warmed, which is the
 * state the race leaves the index in.
 */
export function titleTheLateSession(store: SqliteStore): void {
  store.upsertSessionMeta({
    sessionId: LATE,
    title: orchestrateTitle(SLATED_SLUG),
    createdAt: "2026-08-14T12:00:00.000Z",
  });
}

// ---------------------------------------------------------------------------
// The FACET fix round's additions: rows carrying REVIEW EVIDENCE.
//
// Every session above merges with no verdict and no round label at all, which
// makes every fixture merge `silentUnreviewed` with `rounds: 0`. Three of the
// chip predicates are about the other side of that line — a pre-standard row
// whose merges WERE reviewed, and a row whose rounds are an ESTIMATE rather
// than a stated label — and neither can be exercised by a corpus in which no
// review ever happened. Both live in their own exported functions, like the
// two blocks above, so `/api/live`'s and `planlive`'s tests see exactly the
// rows they already saw.
// ---------------------------------------------------------------------------

/**
 * Pre-standard, and REVIEWED: two verdicts, no round label.
 *
 * The row that separates "before the gate phrases existed" from "landed with no
 * review evidence". `review — no data` used to be `preStandard && merges > 0`,
 * which is every pre-standard row — 78 on the production corpus, of which only
 * 39 carry a merge with no review evidence at all. This is one of the other 39.
 *
 * Its two verdicts are 13 minutes apart, one minute past `PLAN_ROUND_GAP_MIN`,
 * so its rounds are INFERRED — the estimate the plan's own risk note says has
 * never been checked against a hand count, and which the `2+ rounds` chip must
 * therefore not count.
 */
export const REVIEWED_SLUG = "demo-reviewed-rounds-plan";
export const REVIEWED = "reviewed-session-001";
export const REVIEWED_PR = 81;

/**
 * Post-standard, reviewed, and its round is LABELLED: `Fix round 2`.
 *
 * The row the `2+ rounds` chip keeps once it counts stated rounds only.
 */
export const LABELLED_SLUG = "demo-labelled-rounds-plan";
export const LABELLED = "labelled-session-01";
export const LABELLED_PR = 82;
/** The same session's second merge: a stated floor, no verdict — `unreviewed`. */
export const FLOORED_PR = 83;

export function writeReviewedPlanFiles(dir: string): void {
  writeFileSync(join(dir, `${REVIEWED_SLUG}.mdx`), slatedPlan("The reviewed pre-rules plan", 1));
  writeFileSync(join(dir, `${LABELLED_SLUG}.mdx`), slatedPlan("The labelled-round plan", 1));
}

export function seedReviewedRoundsLegs(store: SqliteStore): void {
  const merge = (opts: { sessionId: string; at: string; prNumber: number }): void => {
    for (const kind of ["merge-cmd", "merge-ok"] as const) {
      store.upsertPipelineEvent({
        sessionId: opts.sessionId,
        uuid: `tu-${opts.prNumber}-${kind}`,
        toolUseId: `tu-${opts.prNumber}`,
        seq: 0,
        timestamp: opts.at,
        project: LINKED_REPO,
        kind,
        prNumber: kind === "merge-cmd" ? opts.prNumber : null,
        repo: LINKED_REPO,
        quote: `gh pr merge ${opts.prNumber} --squash`,
        markersVersion: 5,
      });
    }
  };
  const verdict = (opts: {
    sessionId: string;
    agentId: string;
    at: string;
    findings: number;
    empirical: boolean;
  }): void => {
    store.upsertReviewRun({
      agentId: opts.agentId,
      host: "mini",
      sessionId: opts.sessionId,
      timestamp: opts.at,
      findingsCount: opts.findings,
      empirical: opts.empirical,
      verdictQuote: `Verdict: ${opts.findings} findings`,
      source: "text",
      markersVersion: 5,
    });
  };

  seedSession(store, {
    sessionId: REVIEWED,
    slug: REVIEWED_SLUG,
    startedAt: "2026-06-15T09:00:00.000Z",
    endedAt: "2026-06-15T12:00:00.000Z",
    refs: 4,
    title: orchestrateTitle(REVIEWED_SLUG),
  });
  seedDispatch(store, {
    sessionId: REVIEWED,
    agentId: "reviewed-a1",
    at: "2026-06-15T09:30:00.000Z",
    type: "opus-implementer",
    description: "Implement PR 1: the reviewed one",
  });
  merge({ sessionId: REVIEWED, at: "2026-06-15T11:00:00.000Z", prNumber: REVIEWED_PR });
  // 13 minutes apart: one minute past the clustering gap, so two rounds are
  // INFERRED from the times and nothing states them.
  verdict({ sessionId: REVIEWED, agentId: "reviewed-r1", at: "2026-06-15T10:45:00.000Z", findings: 2, empirical: true });
  verdict({ sessionId: REVIEWED, agentId: "reviewed-r2", at: "2026-06-15T10:58:00.000Z", findings: 1, empirical: false });

  seedSession(store, {
    sessionId: LABELLED,
    slug: LABELLED_SLUG,
    startedAt: "2026-08-13T09:00:00.000Z",
    endedAt: "2026-08-13T12:00:00.000Z",
    refs: 4,
    title: orchestrateTitle(LABELLED_SLUG),
  });
  seedDispatch(store, {
    sessionId: LABELLED,
    agentId: "labelled-a1",
    at: "2026-08-13T09:30:00.000Z",
    type: "opus-implementer",
    description: "Implement PR 1: the labelled one",
  });
  seedDispatch(store, {
    sessionId: LABELLED,
    agentId: "labelled-a2",
    at: "2026-08-13T10:45:00.000Z",
    type: "opus-finder",
    description: "Fix round 2 — the second pass",
  });
  merge({ sessionId: LABELLED, at: "2026-08-13T11:00:00.000Z", prNumber: LABELLED_PR });
  verdict({ sessionId: LABELLED, agentId: "labelled-r1", at: "2026-08-13T10:50:00.000Z", findings: 3, empirical: true });

  // ...and a SECOND merge on the same session with a stated review floor and no
  // verdict behind it: `unreviewed` without `silentUnreviewed`, which is the
  // one flag pill whose tooltip had no definition of its own to point at.
  store.upsertPipelineEvent({
    sessionId: LABELLED,
    uuid: "gate-floor-83",
    toolUseId: "tu-gate-floor-83",
    seq: 0,
    timestamp: "2026-08-13T11:40:00.000Z",
    project: LINKED_REPO,
    kind: "gate-review-floor",
    prNumber: null,
    repo: LINKED_REPO,
    quote: "review floor: reviewed by the code-reviewer agent, empirical pass included",
    markersVersion: 5,
  });
  merge({ sessionId: LABELLED, at: "2026-08-13T11:45:00.000Z", prNumber: FLOORED_PR });
}

// ---------------------------------------------------------------------------
// CAMPAIGNS — the two shapes the fold of the campaign cards into `#/plans` is
// about, and neither existed here before: every merge in this fixture was
// `mode: "ad-hoc"`, because `mode` is decided by the `gate-campaign` MARKER on
// a merge (or, failing that, by the campaign skill span), and nothing seeded
// one. So `test/plansview.test.ts` could assert that no fixture plan has a
// campaign merge, which is exactly the corpus a page about campaign cards
// cannot be tested against.

/** A plan worked by a CAMPAIGN session: two merges under a `PR 2/4` gate line. */
export const CAMPAIGN_SLUG = "demo-campaign-cards-plan";
export const CAMPAIGN = "campaign-session-01";
export const CAMPAIGN_PR_A = 91;
export const CAMPAIGN_PR_B = 92;

export function writeCampaignPlanFile(dir: string): void {
  writeFileSync(join(dir, `${CAMPAIGN_SLUG}.mdx`), slatedPlan("The card-bearing campaign", 4));
}

/**
 * The compressed campaign gate line, which is what makes a merge a CAMPAIGN
 * merge — and, on a card, what supplies the `PR N/M` total (`campaignTotal` is
 * re-read out of the quote, so the shape of this string is load-bearing).
 */
function campaignGate(
  store: SqliteStore,
  opts: { sessionId: string; at: string; index: number; total: number; uuid: string },
): void {
  store.upsertPipelineEvent({
    sessionId: opts.sessionId,
    uuid: opts.uuid,
    toolUseId: `tu-${opts.uuid}`,
    seq: 0,
    timestamp: opts.at,
    project: LINKED_REPO,
    kind: "gate-campaign",
    prNumber: opts.index,
    repo: LINKED_REPO,
    quote:
      `campaign gate PR ${opts.index}/${opts.total}: reviewed by the code-reviewer agent, ` +
      "incl. empirical; split check: 2 PRs / ~3h — continuing because the slate is short",
    markersVersion: 5,
  });
}

function seedMergePair(
  store: SqliteStore,
  opts: { sessionId: string; at: string; prNumber: number; toolUseId: string },
): void {
  for (const kind of ["merge-cmd", "merge-ok"] as const) {
    store.upsertPipelineEvent({
      sessionId: opts.sessionId,
      uuid: `${opts.toolUseId}-${kind}`,
      toolUseId: opts.toolUseId,
      seq: 0,
      timestamp: opts.at,
      project: LINKED_REPO,
      kind,
      prNumber: kind === "merge-cmd" ? opts.prNumber : null,
      repo: LINKED_REPO,
      quote: `gh pr merge ${opts.prNumber} --squash`,
      markersVersion: 5,
    });
  }
}

/**
 * The ATTRIBUTED campaign: a session the plan join claims (four path references
 * plus the harvested `/fable-orchestrate …` title), whose card therefore hangs
 * off its leg on the plan row rather than landing in `unplannedCampaigns`.
 *
 * It dispatches an implementer so the card has a census to draw, and its
 * closing gate is stated so the card's `Closing gate` reads "stated" rather than
 * exercising only the pre-phrase no-data branch.
 */
export function seedCampaignLeg(store: SqliteStore): void {
  seedSession(store, {
    sessionId: CAMPAIGN,
    slug: CAMPAIGN_SLUG,
    startedAt: "2026-08-12T08:00:00.000Z",
    endedAt: "2026-08-12T14:00:00.000Z",
    refs: 4,
    title: orchestrateTitle(CAMPAIGN_SLUG),
  });
  seedDispatch(store, {
    sessionId: CAMPAIGN,
    agentId: "campaign-a1",
    at: "2026-08-12T08:30:00.000Z",
    type: "opus-implementer",
    description: "Implement PR 1: the first slice",
  });
  campaignGate(store, {
    sessionId: CAMPAIGN,
    at: "2026-08-12T09:59:30.000Z",
    index: 1,
    total: 4,
    uuid: "gate-camp-91",
  });
  seedMergePair(store, {
    sessionId: CAMPAIGN,
    at: "2026-08-12T10:00:00.000Z",
    prNumber: CAMPAIGN_PR_A,
    toolUseId: "tu-91",
  });
  campaignGate(store, {
    sessionId: CAMPAIGN,
    at: "2026-08-12T11:59:30.000Z",
    index: 2,
    total: 4,
    uuid: "gate-camp-92",
  });
  seedMergePair(store, {
    sessionId: CAMPAIGN,
    at: "2026-08-12T12:00:00.000Z",
    prNumber: CAMPAIGN_PR_B,
    toolUseId: "tu-92",
  });
  store.upsertPipelineEvent({
    sessionId: CAMPAIGN,
    uuid: "gate-closing-campaign",
    toolUseId: "tu-gate-closing-campaign",
    seq: 0,
    timestamp: "2026-08-12T13:00:00.000Z",
    project: LINKED_REPO,
    kind: "gate-closing",
    prNumber: null,
    repo: LINKED_REPO,
    quote: "closing gate: PR 91 reviewed by code-reviewer; PR 92 reviewed by code-reviewer",
    markersVersion: 5,
  });
}

/**
 * The UNATTRIBUTED campaign — the one `unplannedCampaigns` exists for.
 *
 * NO plan reference and NO harvested title, so neither half of the join can
 * claim it: not the path signal (zero references, and `PLAN_MIN_PATH_REFS` is
 * three) and not the title signal (`attributeSessions` reads a slug out of the
 * title, and there is none). That is the shape of all 12 of the production
 * corpus's unattributed campaign sessions, which are July runs whose titles
 * name no plan file.
 */
export const ORPHAN_CAMPAIGN = "orphan-campaign-001";
export const ORPHAN_CAMPAIGN_PR = 93;
/** Its merge time — what `?since` filters an unplanned card on (`endedAt`). */
export const ORPHAN_CAMPAIGN_AT = "2026-08-11T10:00:00.000Z";

export function seedOrphanCampaign(store: SqliteStore): void {
  store.upsert(
    row({
      messageId: `${ORPHAN_CAMPAIGN}-a`,
      sessionId: ORPHAN_CAMPAIGN,
      timestamp: "2026-08-11T08:00:00.000Z",
    }),
  );
  store.upsert(
    row({
      messageId: `${ORPHAN_CAMPAIGN}-b`,
      sessionId: ORPHAN_CAMPAIGN,
      timestamp: "2026-08-11T12:00:00.000Z",
    }),
  );
  seedDispatch(store, {
    sessionId: ORPHAN_CAMPAIGN,
    agentId: "orphan-a1",
    at: "2026-08-11T08:30:00.000Z",
    type: "opus-finder",
    description: "Review the diff",
  });
  campaignGate(store, {
    sessionId: ORPHAN_CAMPAIGN,
    at: "2026-08-11T09:59:30.000Z",
    index: 3,
    total: 5,
    uuid: "gate-camp-93",
  });
  seedMergePair(store, {
    sessionId: ORPHAN_CAMPAIGN,
    at: ORPHAN_CAMPAIGN_AT,
    prNumber: ORPHAN_CAMPAIGN_PR,
    toolUseId: "tu-93",
  });
}

/**
 * The THIRD campaign shape, and the one the partition had a hole for: a session
 * the plan join DOES attribute which has no `messages` rows at all.
 *
 * `buildPlanRows` drops such a session — no span, no spend, no host, so nothing
 * to put on a leg — while the attribution map still holds it, so a split made on
 * "is this session attributed?" put its card on neither surface. The live
 * scenario is cross-machine sync lag: `pipeline_event` rows and `session_meta`
 * arrive on their own tables, and a session whose usage rows are still on the
 * other machine is exactly this. Two such sessions exist on the production
 * corpus today (`9d91e207…`, `bb483504…`); neither happens to be a campaign,
 * which is why the hole was invisible there.
 *
 * Seeded with a harvested `/fable-orchestrate …` title and NO usage rows: the
 * title is the whole attribution signal (`readPlansRollupInput` hands the
 * ledger's unattributed merge sessions to `attributeSessions` as
 * `extraSessionIds`), and the absence of rows is the defect.
 */
export const FACTLESS_CAMPAIGN = "factless-campaign-1";
export const FACTLESS_CAMPAIGN_PR = 94;
export const FACTLESS_CAMPAIGN_AT = "2026-08-10T10:00:00.000Z";

export function seedFactlessCampaign(store: SqliteStore): void {
  store.upsertSessionMeta({
    sessionId: FACTLESS_CAMPAIGN,
    title: orchestrateTitle(CAMPAIGN_SLUG),
    createdAt: "2026-08-10T08:00:00.000Z",
  });
  campaignGate(store, {
    sessionId: FACTLESS_CAMPAIGN,
    at: "2026-08-10T09:59:30.000Z",
    index: 4,
    total: 6,
    uuid: "gate-camp-94",
  });
  seedMergePair(store, {
    sessionId: FACTLESS_CAMPAIGN,
    at: FACTLESS_CAMPAIGN_AT,
    prNumber: FACTLESS_CAMPAIGN_PR,
    toolUseId: "tu-94",
  });
}
