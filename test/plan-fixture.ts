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
  // NO SLATE, and that is the majority: 127 of 178 corpus plan files name no PR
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
function seedSession(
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
function seedDispatch(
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
