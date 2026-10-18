#!/usr/bin/env bun
/**
 * Corpus acceptance for the plan <-> session join (PR 1 of the plan-overview
 * plan). Runs the REAL join — `src/plans.ts` over the six `src/store.ts`
 * queries — against the production database READ-ONLY and a mimir plans
 * directory, and prints the three acceptances the plan requires:
 *
 *   1. `claude-usage-live-panel-phone` is ONE row (5 PRs, 2 legs, 1 handover)
 *      and `claude-usage-limit-projection` one row with 6 PRs.
 *   2. `claude-usage-live-agents-nesting`, `-hooks` and
 *      `muninn-spec-driven-dev-loop-handover` are all NON-EMPTY, and the
 *      spec-driven parent keeps more sessions than its handover.
 *   3. The FTS-narrowed and unnarrowed joins produce IDENTICAL session->plan
 *      maps — the property that makes the narrowing a speed-up rather than a
 *      semantics change. A bare-slug match under narrowing lost 13 sessions and
 *      reattributed 6; that is this plan's stop trigger, so it is measured here
 *      every time rather than assumed.
 *
 * READ-ONLY through `SqliteStore.openReadOnly`, deliberately not
 * `new SqliteStore(...)`: the constructor runs migrations, and `data/usage.db` is
 * production. That factory's return type is the query-only slice, so this script
 * cannot reach a writer even by accident.
 *
 * THE PLANS DIRECTORY COMES FROM THE CONFIG, not from `$HOME`. A hardcoded
 * `~/source/private/mimir/plans` is present on exactly one machine; anywhere else
 * it resolves to nothing, `readPlanDir` returns `[]` as designed, and every
 * acceptance below passes vacuously against zero plans. `config.planDir` is the
 * same value the route will read, and an absent one is reported rather than
 * assumed.
 *
 * Usage:
 *   bun scripts/plan-join-acceptance.ts
 *   bun scripts/plan-join-acceptance.ts --config ./claude-usage.json
 *   bun scripts/plan-join-acceptance.ts --db /tmp/copy.db --plan-dir ~/x/plans
 */
import { dirname, join } from "node:path";
import { readPlanDir } from "../src/plandir.ts";
import {
  attributeSessions,
  buildPlanRows,
  isJoinableSlug,
  planRefsBySession,
  PLAN_MIN_PATH_REFS,
  type PlanAttribution,
  type PlanMerge,
  type PlanPathRow,
  type PlanRow,
  type PlanSessionFacts,
} from "../src/plans.ts";
import { buildPipelineLedger } from "../src/pipeline-ledger.ts";
import { SqliteStore, UNLINKED_AGENT } from "../src/store.ts";
import { DEFAULT_CONFIG_PATH, loadConfig } from "../src/config.ts";
import { absPath, flagValue } from "./argv.ts";

const repoRoot = dirname(import.meta.dir);
const argv = process.argv.slice(2);
let dbArg: string | null = null;
let planDirArg: string | null = null;
let configPath = DEFAULT_CONFIG_PATH;
let since = "2026-01-01T00:00:00.000Z";
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--db") dbArg = absPath(flagValue("--db", argv[++i]));
  else if (argv[i] === "--plan-dir") planDirArg = absPath(flagValue("--plan-dir", argv[++i]));
  else if (argv[i] === "--config") configPath = absPath(flagValue("--config", argv[++i]));
  else if (argv[i] === "--since") since = flagValue("--since", argv[++i]);
  else throw new Error(`unknown argument ${argv[i]}`);
}

const cfg = loadConfig(configPath);
const DB = dbArg ?? cfg?.db ?? join(repoRoot, "data/usage.db");
const PLAN_DIR = planDirArg ?? cfg?.planDir ?? null;
/** The whole corpus, not the API's 90-day clamp: plans outlive windows. */
const SINCE = since;

if (!PLAN_DIR) {
  console.error(
    `no plans directory: set "planDir" in ${configPath}, or pass --plan-dir. ` +
      `Running without one would pass every acceptance below against zero plans.`,
  );
  process.exit(1);
}

const store = SqliteStore.openReadOnly(DB);
// The OTHER vacuous pass, and the one a typo'd `--db` used to buy silently: no
// `message_text` rows means no path evidence, so every acceptance below is true of
// nothing. `openReadOnly` now refuses a missing file; this refuses an empty one.
const textRows = store.messageTextRows();
if (textRows === 0) {
  console.error(`${DB} has no message_text rows — every acceptance would pass vacuously`);
  process.exit(1);
}

const plans = readPlanDir(PLAN_DIR);
if (!plans.length) {
  // The vacuous pass, closed on the OUTPUT rather than on the configuration: an
  // empty plan list makes every acceptance below true and says nothing. Absence is
  // legal for the route (`readPlanDir` returns `[]` by design); it is not legal
  // for a measurement.
  console.error(`no plan files under ${PLAN_DIR} — every acceptance would pass vacuously`);
  process.exit(1);
}
const slugs = plans.map((p) => p.slug);

// ---- the join, both ways
function runJoin(rows: PlanPathRow[], titles: ReadonlyMap<string, string>) {
  const refs = planRefsBySession(rows, slugs);
  return {
    refs,
    pathOnly: attributeSessions({ refs, slugs }),
    withTitles: attributeSessions({
      refs,
      slugs,
      titles,
      extraSessionIds: titles.keys(),
    }),
  };
}

const t0 = performance.now();
const narrowedRows = store.planPathRows();
const tNarrow = performance.now() - t0;
const t1 = performance.now();
const fullRows = store.planPathRows({ narrow: false });
const tFull = performance.now() - t1;

const ledger = buildPipelineLedger(store.pipelineLedgerInput(SINCE, {}));

// Titles are needed for both arms, and for the ledger's merge sessions (a
// session that merged but never re-read the plan file can still be named by its
// title). Fetching them once keeps the two arms comparing the JOIN, not the I/O.
const titleIds = new Set<string>();
for (const r of narrowedRows) titleIds.add(r.sessionId);
for (const r of fullRows) titleIds.add(r.sessionId);
for (const m of ledger.merges) if (m.sessionId) titleIds.add(m.sessionId);
const titles = store.sessionPromptTitles([...titleIds]);

const t2 = performance.now();
const narrowed = runJoin(narrowedRows, titles);
const tJoinNarrow = performance.now() - t2;
const full = runJoin(fullRows, titles);

function diff(a: Map<string, PlanAttribution>, b: Map<string, PlanAttribution>) {
  let lost = 0;
  let reattributed = 0;
  for (const [sid, v] of a) {
    const o = b.get(sid);
    if (!o) lost++;
    else if (o.slug !== v.slug) reattributed++;
  }
  let added = 0;
  for (const sid of b.keys()) if (!a.has(sid)) added++;
  return { lost, reattributed, added };
}

// ---- the rows
const attribution = narrowed.withTitles;
const sessionIds = [...attribution.keys()];
const aggregates = store.planSessionAggregates(sessionIds);
// `planDispatchSpend` AND NOT `planDispatches`, so this script exercises the
// query the rollup actually runs (`src/planrollup.ts`). The two return the same
// rows in the same order — the wide one just carries the money and folds its
// per-model rows in JS — and an acceptance run against the narrow one would have
// left the fold, the collapse and the sort unexercised outside the unit tests.
const dispatches = store.planDispatchSpend(sessionIds);
const verdictTimes = store.planVerdictTimes(sessionIds);

const facts = new Map<string, PlanSessionFacts>();
for (const [sessionId, agg] of aggregates) {
  facts.set(sessionId, {
    sessionId,
    title: titles.get(sessionId) ?? null,
    project: agg.project,
    host: agg.host,
    startedAt: agg.startedAt,
    endedAt: agg.endedAt,
    costUSD: agg.costUSD,
    totalTokens: agg.totalTokens,
    dispatches: {},
    labels: [],
  });
}
for (const d of dispatches) {
  const f = facts.get(d.sessionId);
  if (!f) continue;
  const type = d.agentType ?? UNLINKED_AGENT;
  f.dispatches[type] = (f.dispatches[type] ?? 0) + 1;
  if (d.description) {
    f.labels.push({ at: d.at, agentType: d.agentType, description: d.description });
  }
}

const mergesBySession = new Map<string, PlanMerge[]>();
for (const m of ledger.merges) {
  if (!m.sessionId) continue;
  const list = mergesBySession.get(m.sessionId) ?? [];
  list.push({
    sessionId: m.sessionId,
    repo: m.repo,
    prNumber: m.prNumber,
    timestamp: m.timestamp,
    state: m.state,
    mode: m.mode,
    reviewed: m.reviewed,
    unreviewed: m.unreviewed,
    silentUnreviewed: m.silentUnreviewed,
    findings: m.review.findings,
    verdictMissing: m.review.verdictMissing,
    empirical: m.review.empirical,
    indexInSession: m.indexInSession,
    campaignIndex: m.campaignIndex,
    subject: m.confirm?.subject ?? null,
  });
  mergesBySession.set(m.sessionId, list);
}

const rows = buildPlanRows({
  plans,
  attribution,
  facts,
  mergesBySession,
  verdictTimesBySession: verdictTimes,
});
const bySlug = new Map(rows.map((r) => [r.slug, r]));

// ---- report
const sessionsFor = (slug: string) =>
  [...attribution.values()].filter((a) => a.slug === slug).length;
const line = (s: string) => console.log(s);
const fmtRow = (slug: string) => {
  const r = bySlug.get(slug);
  if (!r) return `${slug}: NO PLAN FILE`;
  return (
    `${slug}: ${r.prs.length} PRs (${r.landed} landed` +
    `${r.mergeUnconfirmed ? `, ${r.mergeUnconfirmed} unconfirmed` : ""}), ${r.legs.length} legs ` +
    `(${r.buildLegs} build), ${r.handovers} handovers, ${r.concurrentLegs} concurrent, ` +
    `${sessionsFor(slug)} sessions, $${r.costUSD.toFixed(2)}, ` +
    `total=${r.plan.total ?? "null"}, preStandard=${r.preStandard}`
  );
};

line(`db=${DB}`);
line(
  `planDir=${PLAN_DIR} (${plans.length} plan files, ` +
    `${slugs.filter(isJoinableSlug).length} joinable: ` +
    `${slugs.filter((s) => !isJoinableSlug(s)).join(", ")} excluded)`,
);
line(
  `path rows: narrowed ${narrowedRows.length} in ${tNarrow.toFixed(0)} ms, ` +
    `full ${fullRows.length} in ${tFull.toFixed(0)} ms; join ${tJoinNarrow.toFixed(0)} ms`,
);
line("");

line("ACCEPTANCE 1 — one row per plan, PR/leg/handover counts");
for (const slug of ["claude-usage-live-panel-phone", "claude-usage-limit-projection"]) {
  line(`  ${fmtRow(slug)}`);
  const r = bySlug.get(slug);
  for (const l of r?.legs ?? []) {
    line(
      `    leg ${l.index} ${l.sessionId.slice(0, 8)} ${l.startedAt.slice(0, 16)}→${l.endedAt.slice(11, 16)} ` +
        `${l.role} merges=${l.merges} refs=${l.refs} via=${l.via} ` +
        `gap=${l.gapHours === null ? "—" : l.gapHours.toFixed(1) + "h"} ` +
        `${l.handover ? "HANDOVER" : l.concurrent ? "parallel" : "first"}`,
    );
  }
  for (const p of r?.prs ?? []) {
    line(
      `    PR #${p.prNumber} ${p.mergedAt.slice(0, 16)} leg${p.legIndex} ${p.state} ` +
        `rounds=${p.rounds}(${p.roundsSource}) reviewed=${p.reviewed}`,
    );
  }
}
line("");

line("ACCEPTANCE 2 — extension anchoring: children non-empty, parent keeps its own");
for (const slug of [
  "claude-usage-live-agents",
  "claude-usage-live-agents-nesting",
  "claude-usage-live-agents-hooks",
  "muninn-spec-driven-dev-loop",
  "muninn-spec-driven-dev-loop-handover",
]) {
  line(`  ${fmtRow(slug)}`);
}
line("");

line("ACCEPTANCE 3 — narrowed == unnarrowed (attribution-neutral narrowing)");
const pathDiff = diff(full.pathOnly, narrowed.pathOnly);
const titleDiff = diff(full.withTitles, narrowed.withTitles);
line(
  `  path signal only (refs >= ${PLAN_MIN_PATH_REFS}): full ${full.pathOnly.size} / ` +
    `narrowed ${narrowed.pathOnly.size} — lost ${pathDiff.lost}, ` +
    `reattributed ${pathDiff.reattributed}, added ${pathDiff.added}`,
);
line(
  `  with the title signal: full ${full.withTitles.size} / narrowed ${narrowed.withTitles.size} — ` +
    `lost ${titleDiff.lost}, reattributed ${titleDiff.reattributed}, added ${titleDiff.added}`,
);
line("");

line("THRESHOLD TABLE (path signal only; a title hit is exempt)");
for (const min of [1, 2, 3, 4]) {
  const a = attributeSessions({ refs: full.refs, slugs, minRefs: min });
  const b = attributeSessions({ refs: narrowed.refs, slugs, minRefs: min });
  line(`  refs >= ${min}: full ${a.size}, narrowed ${b.size}`);
}
line("");

const executed = rows.filter((r: PlanRow) => r.legs.length > 0);
line(
  `CORPUS: ${rows.length} plans, ${executed.length} executed, ` +
    `${executed.reduce((a, r) => a + r.legs.length, 0)} legs, ` +
    `${executed.reduce((a, r) => a + r.prs.length, 0)} merges, ` +
    `${executed.reduce((a, r) => a + r.handovers, 0)} handovers, ` +
    `${rows.filter((r) => r.preStandard).length} pre-standardization plans`,
);
const slate = rows.filter((r) => r.plan.total !== null);
line(`SLATE: ${slate.length} of ${rows.length} plans carry a PR slate (total non-null)`);
