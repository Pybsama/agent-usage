#!/usr/bin/env bun
/**
 * THE PROVIDER-SCOPE DIFFERENTIAL — acceptance 1 of opencode PR 1.
 *
 * Dumps, as one stable JSON document, the output of every `src/store.ts` read
 * the provider audit touched, for a FIXED set of arguments, against a frozen
 * copy of the production database. Run the same script from an `origin/main`
 * worktree and from this branch against the SAME copy and `diff` the two files:
 * they must be byte-identical.
 *
 * WHY THIS IS THE ACCEPTANCE AND NOT THE TEST SUITE. The audit's whole claim is
 * "no existing caller's answer moved". On a corpus with one provider that claim
 * is exactly what a test CANNOT check — the synthetic two-provider fixture in
 * `test/provider-scope.test.ts` proves the predicates BITE, and this proves they
 * bite nothing that exists today. Neither half is sufficient alone.
 *
 * IT IS ALSO A ONE-SHOT WINDOW. The moment a non-Claude row is written to
 * `data/usage.db`, every "did this query change?" measurement is against a
 * corrupted baseline, so this must run — and be recorded — before PR 3 lands.
 * The script therefore asserts the copy is single-provider and refuses if not.
 *
 * TWO SECTIONS ARE EMPTY ON THIS CORPUS, so byte-identical proves nothing for
 * them and they must not be read as covered: `unknownModelTokens` dumps `{}`
 * (every model in the corpus is priced) and `sessionsWithImplementerDispatch`
 * dumps `[]` (no session in the fixed 12-session slice dispatched one). Measured
 * on the 2026-08-31 copy, 332,253 rows. What covers those two predicates is the
 * suite, not this file — `test/provider-scope.test.ts` mutation-checks both
 * against the synthetic two-provider fixture, which is the only shape in which
 * an empty answer and a scoped one differ.
 *
 * THE main-SIDE RUN ONLY WORKS BECAUSE `bun run` DOES NOT TYPECHECK, and that is
 * load-bearing rather than lucky: this script is copied into an `origin/main`
 * worktree, where `ReadOnlyStore` is the narrower pre-branch interface and
 * `tsc --noEmit` reports ~40 TS2339s ("Property 'usageSince' does not exist on
 * type 'ReadOnlyStore'"). Bun transpiles and the calls resolve at runtime, so
 * the measurement is unaffected. Do not "fix" those errors by narrowing what
 * this script calls — narrowing it is narrowing the audit.
 *
 * READ-ONLY, through `SqliteStore.openReadOnly`: the constructor runs
 * migrations, and pointing a migrator at the production file is precisely what
 * `make backup` exists to make deliberate. Point it at a `VACUUM INTO` copy:
 *
 *   sqlite3 data/usage.db "VACUUM INTO '/tmp/scratch/usage-frozen.db'"
 *
 * DETERMINISM. Nothing here reads the clock: every window is a literal ISO
 * constant, and every session id is read from the database in a defined order
 * (`ORDER BY` on a unique key) rather than from a `LIMIT` without one. Maps and
 * Sets are serialised through sorted key lists, because their iteration order is
 * insertion order and insertion order is the DB's row order.
 *
 * Usage:
 *   bun scripts/provider-differential.ts --db /tmp/scratch/usage-frozen.db \
 *       --out /tmp/scratch/branch.json
 */
import { writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { SqliteStore } from "../src/store.ts";

// --- fixed arguments -------------------------------------------------------
//
// Inside the corpus (2025-12-22 .. 2026-08-31) and pinned as literals so the
// two runs ask identical questions. A window derived from `Date.now()` would
// make the diff a function of when each half ran.
const FROM = "2026-07-01T00:00:00.000Z";
const TO = "2026-08-01T00:00:00.000Z";
const DAY_FROM = "2026-07-01";
const DAY_TO = "2026-07-31";
const NARROW_FROM = "2026-07-15T00:00:00.000Z";
const NARROW_TO = "2026-07-16T00:00:00.000Z";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const dbPath = arg("db");
const outPath = arg("out");
if (!dbPath || !outPath) {
  console.error("usage: bun scripts/provider-differential.ts --db <copy.db> --out <file.json>");
  process.exit(2);
}

// --- the guard the whole measurement rests on ------------------------------
const probe = new Database(dbPath, { readonly: true });
// ALL-PROVIDERS on purpose, both of these: they are the guard, and a scoped
// count could not detect the thing it exists to refuse on.
const rowCount = (probe.query("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n;
const foreign = (
  probe
    .query("SELECT COUNT(*) AS n FROM messages WHERE provider <> 'claude'")
    .get() as { n: number }
).n;
probe.close();
if (foreign !== 0) {
  console.error(
    `refusing: ${foreign} of ${rowCount} rows are non-Claude. This differential ` +
      `measures "the default answer did not move", which is only meaningful ` +
      `against a single-provider baseline.`,
  );
  process.exit(1);
}

const store = SqliteStore.openReadOnly(dbPath);

/** Sessions to drill into — a defined slice, not "whatever LIMIT returned". */
const db = (store as unknown as { db: Database }).db;
const sessionIds = (
  db
    .query(
      // ALL-PROVIDERS: picking WHICH sessions to dump is not one of the reads
      // under audit, and the guard above has already proved there is only one
      // provider in this file.
      `SELECT session_id AS s FROM messages
        WHERE session_id IS NOT NULL AND timestamp >= ? AND timestamp < ?
        GROUP BY session_id ORDER BY s LIMIT 12`,
    )
    .all(NARROW_FROM, NARROW_TO) as { s: string }[]
).map((r) => r.s);

/** One (session, agent) pair set, same defined order. */
const agentPairs = (
  db
    .query(
      // ALL-PROVIDERS, as above — argument selection, not an audited read.
      `SELECT DISTINCT session_id AS sessionId, agent_id AS agentId FROM messages
        WHERE agent_id IS NOT NULL AND timestamp >= ? AND timestamp < ?
        ORDER BY sessionId, agentId LIMIT 12`,
    )
    .all(NARROW_FROM, NARROW_TO) as { sessionId: string; agentId: string }[]
);

/** Maps/Sets serialise through SORTED keys — see the determinism note above. */
const fromMap = <V>(m: Map<string, V>) =>
  Object.fromEntries([...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
const fromSet = (s: Set<string>) => [...s].sort();

const out: Record<string, unknown> = {
  // Provenance, so a diff of two files also proves they described one database.
  _corpus: { rowCount, foreign },

  // --- the nine load-bearing sites ------------------------------------------
  //
  // Eight of them here; the ninth, `sessionUsageBetween`, is per-session and so
  // is dumped under `perSession` below.
  usageSince: store.usageSince(FROM),
  usageSinceModel: store.usageSince(FROM, "claude-opus%"),
  usageBetween: store.usageBetween(FROM, TO),
  usageBetweenModel: store.usageBetween(FROM, TO, "claude-fable%"),
  recentByModelBuckets: store.recentByModelBuckets(NARROW_FROM, NARROW_TO, 60),
  messageCountBetween: store.messageCountBetween(FROM, TO),
  firstMessageIso: store.firstMessageIso(),
  metricsRows: store.metricsRows(),
  grandTotals: store.grandTotals(),
  lastMessageByHost: store.lastMessageByHost(),

  // --- deliberately open -----------------------------------------------------
  hostHistogram: store.hostHistogram(),

  // --- the overview aggregates ----------------------------------------------
  dayTotals: store.dayTotals(),
  projectTotals: store.projectTotals(),
  totalsForDate: store.totalsForDate(DAY_FROM),
  totalsSince: store.totalsSince(DAY_FROM),
  dayTotalsFor: store.dayTotalsFor({ from: DAY_FROM, to: DAY_TO }),
  projectSummaries: store.projectSummaries(DAY_FROM),
  hourTotalsByProject: store.hourTotalsByProject({ from: NARROW_FROM, to: NARROW_TO }),
  modelSplit: store.modelSplit(),
  recentByProjectModel: store.recentByProjectModel(NARROW_FROM, NARROW_TO),
  activityRows: store.activityRows(NARROW_FROM, NARROW_TO),
  delegationByModel: store.delegationByModel(NARROW_FROM, NARROW_TO),
  agentTypeTotals: store.agentTypeTotals(FROM),
  tagTotalsSkill: store.tagTotals("skill", FROM),
  tagTotalsMcp: store.tagTotals("mcp", FROM),
  unknownModelTokens: fromMap(store.unknownModelTokens()),

  // --- the pipeline / plan family --------------------------------------------
  campaignUsage: fromMap(store.campaignUsage(sessionIds)),
  planSessionAggregates: fromMap(store.planSessionAggregates(sessionIds)),
  planDispatches: store.planDispatches(sessionIds),
  planDispatchSpend: store.planDispatchSpend(sessionIds),
  sessionsWithImplementerDispatch: fromSet(store.sessionsWithImplementerDispatch(sessionIds)),
  pipelineLedgerInput: (() => {
    const i = store.pipelineLedgerInput(FROM);
    // `campaignSessions` is a Set and `sessionTitles` a Map — normalise both.
    return {
      ...i,
      campaignSessions: fromSet(i.campaignSessions),
      sessionTitles: fromMap(i.sessionTitles ?? new Map()),
    };
  })(),

  // --- the session-route family ----------------------------------------------
  sessionsWithUsage: fromSet(store.sessionsWithUsage(sessionIds)),
  sessionActivitySpans: fromMap(store.sessionActivitySpans(sessionIds)),
  liveSessionAgents: fromMap(store.liveSessionAgents(sessionIds, NARROW_FROM)),
  liveAgentFiles: store.liveAgentFiles(agentPairs),
  sessions: store.sessions({ limit: 40 }),
  perSession: sessionIds.map((id) => ({
    id,
    origin: store.sessionOrigin(id),
    project: store.sessionProject(id),
    title: store.sessionPromptTitle(id),
    usageBetween: store.sessionUsageBetween(id, FROM, TO),
    detail: store.sessionDetail(id),
    transcriptFiles: store.sessionTranscriptFiles(id),
    transcriptFilesByStart: store.sessionTranscriptFilesByStart(id),
    timeline: store.sessionTimeline(id),
    messageRows: store.sessionMessageRows(id),
    agentFiles: store.sessionAgentFiles(id),
  })),
  perAgent: agentPairs.map((p) => ({
    ...p,
    sourceFile: store.sessionAgentSourceFile(p.sessionId, p.agentId),
  })),

  // --- the ad-hoc SQL views ---------------------------------------------------
  //
  // ONLY the two PUBLIC names. `openReadOnly` runs no migrations by design, so
  // the frozen copy still carries whatever view definitions it was vacuumed
  // with — the `_all` pair does not exist on it and the scoped redefinition has
  // not been applied. That is not a gap in the audit: the view change is proved
  // by `test/provider-scope.test.ts`'s migration test, against a database that
  // ALREADY HAS the old definitions, which is the only shape that can prove it.
  day_totals: db.query("SELECT * FROM day_totals ORDER BY date").all(),
  project_totals: db.query("SELECT * FROM project_totals ORDER BY project").all(),
};

store.close();
writeFileSync(outPath, `${JSON.stringify(out, null, 2)}\n`);
console.log(
  `wrote ${outPath}: ${rowCount} rows, ${foreign} non-Claude, ` +
    `${sessionIds.length} sessions, ${agentPairs.length} agent pairs`,
);
