#!/usr/bin/env bun
/**
 * Prototype extractor: the dashboard, once per PROVIDER.
 *
 * Feeds `proto-opencode-view.html`, which is the overview's own layout — header
 * stats, activity window, by-model-over-time, usage limits, recent usage by
 * project & model, delegation — with a provider switch at the top instead of a
 * combined view. See `plans/claude-usage-opencode-ingest.mdx` in mimir.
 *
 * TWO SOURCES, TWO RESETS, AND THAT IS WHY THERE IS NO COMBINED VIEW.
 * Claude Code's quota is Anthropic's: a rolling 5-hour session window and a
 * weekly reset. opencode here runs through a github-copilot subscription, which
 * resets on the FIRST OF THE MONTH. "Since reset" therefore means a different
 * span per provider, which is exactly the thing a merged column would have to
 * pick one answer for. The switch is the answer.
 *
 * Nothing here is new instrumentation on the Claude side — it re-runs the
 * store's own shapes (`recentByProjectModel`, `delegationByModel`,
 * `recentByModelBuckets`) so the two providers are aggregated identically. The
 * opencode side reads `~/.local/share/opencode/opencode.db` READ-ONLY and
 * projects `message.data` onto `UsageRow` before any of that runs, which is the
 * plan's PR 2 in miniature: if the projection is wrong, every panel below is
 * visibly wrong with it.
 *
 * THE HTML IS NOT IN THE REPOSITORY, deliberately. `--inject` writes a fully
 * populated page — this machine's real projects, real session ids and real
 * absolute home paths, ~1,300 of them in one run — so the page is generated
 * locally and stays untracked (`/proto-*.html` in `.gitignore`). The extractor
 * is what is version-controlled; regenerate the page rather than looking for it.
 *
 * Usage:
 *   bun scripts/proto-opencode-view.ts --inject proto-opencode-view.html
 *   bun scripts/proto-opencode-view.ts --out /tmp/data.json
 */
import { Database } from "bun:sqlite";
import { costForTokens, priceForModel, UNKNOWN_MODEL } from "../src/pricing.ts";
import { modelColor, modelLabel } from "../src/format.ts";
import { seriesBucketMinutes } from "../src/routes.ts";

const CLAUDE_DB = process.env.CLAUDE_USAGE_DB ?? "data/usage.db";
const OPENCODE_DB =
  process.env.OPENCODE_DB ?? `${process.env.HOME}/.local/share/opencode/opencode.db`;

// The TEN spans the real header carries — counted in `OVERVIEW_WINDOWS`
// (`src/webclient.ts`), which holds ten; the header's eleventh stop is "weekly",
// which is not a span and is not mirrored here. This page prepends its own
// provider-specific "Since reset" instead, so its strip is eleven stops too, but
// a different eleventh. Kept as the same {text,min} pairs `OVERVIEW_WINDOWS`
// uses so a window's label and its span cannot drift apart between the two pages.
const WINDOWS: { text: string; min: number }[] = [
  { text: "1h", min: 60 },
  { text: "3h", min: 180 },
  { text: "6h", min: 360 },
  { text: "12h", min: 720 },
  { text: "24h", min: 1440 },
  { text: "7d", min: 10080 },
  { text: "30d", min: 43200 },
  { text: "3m", min: 129600 },
  { text: "6m", min: 259200 },
  { text: "1y", min: 525600 },
];

/** One priced message, in the shape both providers are reduced to before aggregation. */
interface Row {
  ts: number;
  /** Price-table key: `.` normalized to `-`, or the `<unknown>` sentinel. */
  model: string;
  /** Id as the source spells it, for the parity table. */
  modelRaw: string;
  project: string;
  session: string;
  /** Non-null on a subagent row — `agent_id` on the Claude side, `parent_id` on opencode's. */
  agent: string | null;
  tokens: number;
  cost: number;
  priced: boolean;
  /** opencode's own stored dollar figure. 0 on the Claude side, which has none. */
  theirCost: number;
}

const now = Date.now();

// --- opencode ----------------------------------------------------------------

const oc = new Database(OPENCODE_DB, { readonly: true });

/**
 * THE ONE LINE THE PLAN SAYS IS INVISIBLE IN REVIEW. `PRICING` is keyed
 * `claude-opus-4-8`; opencode ships `claude-opus-4.8`, and `priceForModel`'s
 * longest-prefix match returns null for it — which is a LEGAL return, so the
 * 835 messages on that id would price at $0.00 rather than throwing.
 */
const normModel = (m: string) => m.replace(/\./g, "-");

const ocSessionRows = oc
  .query<
    {
      id: string;
      project_id: string;
      parent_id: string | null;
      title: string;
      agent: string | null;
      time_created: number;
      time_updated: number;
    },
    []
  >(`SELECT id, project_id, parent_id, title, agent, time_created, time_updated FROM session`)
  .all();
const ocSessionById = new Map(ocSessionRows.map((s) => [s.id, s]));
const ocWorktree = new Map(
  oc.query<{ id: string; worktree: string }, []>(`SELECT id, worktree FROM project`).all()
    .map((p) => [p.id, p.worktree]),
);

/**
 * The session a subagent's spend belongs to. opencode nests (a subagent can
 * spawn its own), so this walks the `parent_id` chain rather than reading one
 * level, with a visited set because nothing in that schema forbids a cycle.
 */
function rootSessionOf(id: string): string {
  const seen = new Set<string>();
  let cur = id;
  for (;;) {
    if (seen.has(cur)) return cur;
    seen.add(cur);
    const parent = ocSessionById.get(cur)?.parent_id;
    if (!parent || !ocSessionById.has(parent)) return cur;
    cur = parent;
  }
}

const ocRows: Row[] = [];
for (const m of oc
  .query<{ id: string; session_id: string; time_created: number; data: string }, []>(
    `SELECT id, session_id, time_created, data FROM message ORDER BY time_created`,
  )
  .all()) {
  const d = JSON.parse(m.data) as {
    role: string;
    modelID?: string;
    cost?: number;
    agent?: string;
    path?: { root?: string };
    tokens?: { input?: number; output?: number; cache?: { read?: number; write?: number } };
  };
  if (d.role !== "assistant") continue;
  const t = d.tokens ?? {};
  const cache = t.cache ?? {};
  const sess = ocSessionById.get(m.session_id);
  const root = d.path?.root ?? ocWorktree.get(sess?.project_id ?? "") ?? "/";
  // THE ONE PLACE THE PLAN'S MAPPING TABLE IS WRONG, and the delegation panel is
  // where it shows. The plan says `session_id` <- `message.session_id` and
  // `agent_id` <- the child session id. But a Claude subagent shares its
  // PARENT'S `session_id` and is told apart by `agent_id`, whereas an opencode
  // subagent is a SEPARATE session row with a `parent_id`. Carrying opencode's
  // own session id through means a subagent's rows land in a session with no
  // main-loop row, and `delegationByModel`'s pass 1 finds no parent for them —
  // the whole subagent spend falls into the unattributed bucket. The faithful
  // projection walks to the ROOT session and puts THAT in `session_id`.
  const rootSession = rootSessionOf(m.session_id);
  const modelRaw = d.modelID ?? "unknown";
  const model = normModel(modelRaw);
  const counts = {
    input: t.input ?? 0,
    output: t.output ?? 0,
    // ONE WRITE BUCKET, AND THE MAPPING IS NOT A GUESS: opencode prices its
    // single `cache.write` at 1.25x base input, which IS the 5m rate. So the
    // whole bucket goes to `cache_write_5m` and `cache_write_1h` stays 0.
    cacheRead: cache.read ?? 0,
    cacheWrite5m: cache.write ?? 0,
    cacheWrite1h: 0,
  };
  const priced = priceForModel(model) !== null;
  ocRows.push({
    ts: m.time_created,
    model: priced ? model : UNKNOWN_MODEL,
    modelRaw,
    project: root,
    session: rootSession,
    // A child session IS the subagent — its own id is the agent id, the same
    // role `messages.agent_id` plays on the Claude side.
    agent: sess?.parent_id ? m.session_id : null,
    tokens:
      counts.input + counts.output + counts.cacheRead + counts.cacheWrite5m + counts.cacheWrite1h,
    cost: costForTokens(model, counts),
    priced,
    theirCost: d.cost ?? 0,
  });
}

// --- Claude ------------------------------------------------------------------

const cu = new Database(CLAUDE_DB, { readonly: true });
const cuRows: Row[] = cu
  .query<
    {
      ts: string;
      model: string;
      project: string;
      session_id: string | null;
      agent_id: string | null;
      i: number;
      o: number;
      cr: number;
      c5: number;
      c1: number;
      n: number;
    },
    []
  >(
    // CLAUDE-ONLY: this is the CLAUDE arm of a page that draws the two providers
    // side by side. The opencode arm is read from opencode's own database above,
    // so an unscoped read here would double-count opencode rows into both arms
    // the day PR 3 starts writing them.
    `SELECT timestamp ts, model, project, session_id, agent_id,
            sum(input) i, sum(output) o, sum(cache_read) cr,
            sum(cache_write_5m) c5, sum(cache_write_1h) c1, count(*) n
     FROM messages WHERE provider = 'claude'
     GROUP BY timestamp, model, project, session_id, agent_id`,
  )
  .all()
  .map((r) => {
    const counts = {
      input: r.i,
      output: r.o,
      cacheRead: r.cr,
      cacheWrite5m: r.c5,
      cacheWrite1h: r.c1,
    };
    const priced = priceForModel(r.model) !== null;
    return {
      ts: Date.parse(r.ts),
      model: priced ? r.model : UNKNOWN_MODEL,
      modelRaw: r.model,
      project: r.project,
      session: r.session_id ?? "",
      agent: r.agent_id,
      tokens: r.i + r.o + r.cr + r.c5 + r.c1,
      cost: costForTokens(r.model, counts),
      priced,
      theirCost: 0,
    };
  });

// --- aggregation, identical for both providers --------------------------------

interface MU {
  model: string;
  cost: number;
  tokens: number;
}
const addMU = (map: Map<string, MU>, model: string, cost: number, tokens: number) => {
  const e = map.get(model) ?? { model, cost: 0, tokens: 0 };
  e.cost += cost;
  e.tokens += tokens;
  map.set(model, e);
};
const muList = (map: Map<string, MU>) => [...map.values()].sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);

/** `projectLabel`'s shape: the last path segment, which is what the real panel prints. */
const projectLabel = (p: string) => p.split("/").filter(Boolean).pop() ?? p;

function projectsIn(rows: Row[]) {
  const byProject = new Map<string, { project: string; label: string; cost: number; tokens: number; models: Map<string, MU> }>();
  for (const r of rows) {
    let e = byProject.get(r.project);
    if (!e) byProject.set(r.project, (e = { project: r.project, label: projectLabel(r.project), cost: 0, tokens: 0, models: new Map() }));
    e.cost += r.cost;
    e.tokens += r.tokens;
    addMU(e.models, r.model, r.cost, r.tokens);
  }
  return [...byProject.values()]
    .map((p) => ({ project: p.project, label: p.label, cost: p.cost, tokens: p.tokens, byModel: muList(p.models) }))
    .sort((a, b) => b.cost - a.cost);
}

/**
 * `store.delegationByModel`, re-run over an in-memory row set. Same two passes:
 * a session's parent model is its max-cost MAIN-LOOP model within the window,
 * and every subagent row is a delegation to its own model — including a
 * same-model subagent, which is delegation, not "own".
 */
function delegationIn(rows: Row[]) {
  const mainCost = new Map<string, Map<string, number>>();
  for (const r of rows) {
    if (r.agent !== null || !r.session) continue;
    let m = mainCost.get(r.session);
    if (!m) mainCost.set(r.session, (m = new Map()));
    m.set(r.model, (m.get(r.model) ?? 0) + r.cost);
  }
  const parentOf = new Map<string, string>();
  for (const [session, byModel] of mainCost) {
    let best: string | undefined;
    let bestCost = -Infinity;
    for (const [model, cost] of byModel) {
      if (cost > bestCost || (cost === bestCost && (best === undefined || model < best))) {
        best = model;
        bestCost = cost;
      }
    }
    if (best !== undefined) parentOf.set(session, best);
  }
  type Pair = { parentModel: string; childModel: string; isSelf: boolean; cost: number; tokens: number };
  const pairs = new Map<string, Pair>();
  for (const r of rows) {
    const parent = r.session ? parentOf.get(r.session) : undefined;
    let parentModel: string, childModel: string, isSelf: boolean;
    if (parent === undefined) {
      parentModel = "\x00unattributed";
      childModel = r.model;
      isSelf = false;
    } else if (r.agent === null) {
      parentModel = parent;
      childModel = parent;
      isSelf = true;
    } else {
      parentModel = parent;
      childModel = r.model;
      isSelf = false;
    }
    const key = `${parentModel}\x00${childModel}\x00${isSelf ? 1 : 0}`;
    const e = pairs.get(key) ?? { parentModel, childModel, isSelf, cost: 0, tokens: 0 };
    e.cost += r.cost;
    e.tokens += r.tokens;
    pairs.set(key, e);
  }
  const byParent = new Map<string, { parentModel: string; unattributed: boolean; totalCost: number; totalTokens: number; ownCost: number; delegatedCost: number; children: Pair[] }>();
  for (const p of pairs.values()) {
    const unattributed = p.parentModel === "\x00unattributed";
    let e = byParent.get(p.parentModel);
    if (!e)
      byParent.set(p.parentModel, (e = { parentModel: unattributed ? "unattributed" : p.parentModel, unattributed, totalCost: 0, totalTokens: 0, ownCost: 0, delegatedCost: 0, children: [] }));
    e.totalCost += p.cost;
    e.totalTokens += p.tokens;
    if (p.isSelf) e.ownCost += p.cost;
    else if (!unattributed) e.delegatedCost += p.cost;
    e.children.push(p);
  }
  return [...byParent.values()]
    .map((p) => ({ ...p, children: p.children.sort((a, b) => Number(b.isSelf) - Number(a.isSelf) || b.cost - a.cost) }))
    .sort((a, b) => Number(a.unattributed) - Number(b.unattributed) || b.totalCost - a.totalCost);
}

/** A dense grid: idle slots are emitted, exactly as `recentByModelBuckets` does. */
function seriesIn(rows: Row[], fromMs: number, toMs: number) {
  const bucketMinutes = seriesBucketMinutes(Math.round((toMs - fromMs) / 60_000));
  const ms = bucketMinutes * 60_000;
  const start = Math.floor(fromMs / ms) * ms;
  const n = Math.max(1, Math.ceil((toMs - start) / ms));
  const buckets: { start: number; models: Record<string, { cost: number; tokens: number }> }[] = [];
  for (let i = 0; i < n; i++) buckets.push({ start: start + i * ms, models: {} });
  for (const r of rows) {
    const i = Math.floor((r.ts - start) / ms);
    if (i < 0 || i >= n) continue;
    const b = buckets[i]!.models;
    const e = (b[r.model] ??= { cost: 0, tokens: 0 });
    e.cost += r.cost;
    e.tokens += r.tokens;
  }
  return { bucketMinutes, buckets };
}

/**
 * "Since reset" is the provider's own reset, and they are not the same span:
 * Claude's weekly quota resets on a fixed weekday boundary; the github-copilot
 * subscription resets on the 1st of the month. This is the single fact that
 * makes a combined column meaningless — it would have to pick one.
 */
function resetStart(provider: string): number {
  const d = new Date(now);
  if (provider === "opencode") {
    return new Date(d.getFullYear(), d.getMonth(), 1, 0, 0, 0, 0).getTime();
  }
  // Monday 00:00 local, matching the header's calendar-week stat.
  const day = (d.getDay() + 6) % 7;
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - day, 0, 0, 0, 0).getTime();
}

function totalsBetween(rows: Row[], from: number, to: number) {
  let cost = 0;
  let tokens = 0;
  for (const r of rows) if (r.ts >= from && r.ts <= to) {
    cost += r.cost;
    tokens += r.tokens;
  }
  return { cost, tokens };
}

function buildProvider(id: string, name: string, rows: Row[]) {
  rows.sort((a, b) => a.ts - b.ts);
  const reset = resetStart(id);
  const windows: Record<string, unknown> = {};
  const stops = [{ text: "Since reset", key: "reset", from: reset }, ...WINDOWS.map((w) => ({ text: w.text, key: String(w.min), from: now - w.min * 60_000 }))];
  for (const stop of stops) {
    const inWin = rows.filter((r) => r.ts >= stop.from && r.ts <= now);
    const models = new Map<string, MU>();
    for (const r of inWin) addMU(models, r.model, r.cost, r.tokens);
    windows[stop.key] = {
      text: stop.text,
      fromMs: stop.from,
      total: { cost: inWin.reduce((a, r) => a + r.cost, 0), tokens: inWin.reduce((a, r) => a + r.tokens, 0) },
      models: muList(models),
      projects: projectsIn(inWin).slice(0, 40),
      delegation: delegationIn(inWin),
      series: seriesIn(inWin, stop.from, now),
    };
  }

  // Header stats: calendar week / calendar month / all time, as `hstats` does.
  const d = new Date(now);
  const weekStart = resetStart("claude");
  const monthStart = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  const allModels = new Map<string, MU>();
  for (const r of rows) addMU(allModels, r.model, r.cost, r.tokens);

  // Per-project session lists, for the drill-down the recent-usage panel opens.
  const sessions = new Map<string, { id: string; project: string; label: string; title: string | null; agent: string | null; parent: string | null; start: number; end: number; msgs: number; cost: number; tokens: number; theirCost: number; models: Map<string, MU>; unpriced: number }>();
  for (const r of rows) {
    // The session LIST is keyed on the row's own session — a subagent run is a
    // row in it, with its parent named. `r.session` is the delegation key (the
    // root), which is a different question and would collapse the two.
    const key = r.agent ?? r.session;
    if (!key) continue;
    let e = sessions.get(key);
    if (!e) {
      const os = ocSessionById.get(key);
      sessions.set(key, (e = {
        id: key, project: r.project, label: projectLabel(r.project),
        title: os?.title ?? null, agent: os?.agent ?? null, parent: os?.parent_id ?? null,
        start: r.ts, end: r.ts, msgs: 0, cost: 0, tokens: 0, theirCost: 0, models: new Map(), unpriced: 0,
      }));
    }
    e.start = Math.min(e.start, r.ts);
    e.end = Math.max(e.end, r.ts);
    e.msgs += 1;
    e.cost += r.cost;
    e.tokens += r.tokens;
    e.theirCost += r.theirCost;
    if (!r.priced) e.unpriced += 1;
    addMU(e.models, r.model, r.cost, r.tokens);
  }
  const sessionList = [...sessions.values()].map((s) => ({ ...s, byModel: muList(s.models), models: undefined }));
  // Cap the Claude side: 19,669 sessions is a payload, not a prototype. The
  // recent-usage panel only ever opens the top projects, so keep those whole.
  const keepProjects = new Set(projectsIn(rows).slice(0, 30).map((p) => p.project));
  const kept = sessionList
    .filter((s) => keepProjects.has(s.project))
    .sort((a, b) => b.cost - a.cost)
    .slice(0, id === "opencode" ? 5000 : 900);

  return {
    id,
    name,
    resetKind: id === "opencode" ? "month" : "week",
    resetStartMs: reset,
    // What the reset means in words, printed on the limits card.
    resetNote:
      id === "opencode"
        ? "the github-copilot subscription resets on the 1st of the month"
        : "Anthropic's weekly quota resets Monday 00:00 local",
    rows: rows.length,
    firstMs: rows[0]?.ts ?? null,
    lastMs: rows[rows.length - 1]?.ts ?? null,
    stats: {
      week: totalsBetween(rows, weekStart, now),
      month: totalsBetween(rows, monthStart, now),
      allTime: { cost: rows.reduce((a, r) => a + r.cost, 0), tokens: rows.reduce((a, r) => a + r.tokens, 0) },
    },
    allModels: muList(allModels),
    unpriced: rows.filter((r) => !r.priced).length,
    windows,
    sessions: kept,
  };
}

// --- pricing parity, opencode only -------------------------------------------

const parityMap = new Map<string, { model: string; n: number; theirs: number; ours: number }>();
for (const r of ocRows) {
  const e = parityMap.get(r.modelRaw) ?? { model: r.modelRaw, n: 0, theirs: 0, ours: 0 };
  e.n += 1;
  e.theirs += r.theirCost;
  e.ours += r.cost;
  parityMap.set(r.modelRaw, e);
}
const parity = [...parityMap.values()].sort((a, b) => b.ours - a.ours);

// --- the colour table, resolved by the page's own source ----------------------
// Precomputed so the prototype cannot pick a different shade for a model than
// the live dashboard does: `modelColor` is the one function both read.
const colors: Record<string, string> = {};
const labels: Record<string, string> = {};
for (const r of [...ocRows, ...cuRows]) {
  colors[r.model] ??= modelColor(r.model);
  labels[r.model] ??= modelLabel(r.model);
}

const payload = JSON.stringify({
  generatedAt: new Date().toISOString(),
  nowMs: now,
  windows: WINDOWS,
  colors,
  labels,
  parity,
  providers: [
    buildProvider("claude", "Claude Code", cuRows),
    buildProvider("opencode", "opencode", ocRows),
  ],
});

const outIdx = process.argv.indexOf("--out");
const pages = process.argv.reduce<string[]>((acc, a, i) => {
  if (a === "--inject" && process.argv[i + 1]) acc.push(process.argv[i + 1]!);
  return acc;
}, []);

// Same two islands `scripts/proto-plan-progress.ts` fills: the data, and the
// SERVER'S OWN stylesheet — so a prototype of a real panel is drawn with the
// real rules and cannot drift from them.
for (const page of pages) {
  let html = await Bun.file(page).text();
  const dataRe = /(<script id="data" type="application\/json">)[\s\S]*?(<\/script>)/;
  if (!dataRe.test(html)) throw new Error(`no <script id="data"> island in ${page}`);
  html = html.replace(dataRe, (_m, a, b) => a + payload + b);
  const cssRe = /(<style id="dashboard-css">)[\s\S]*?(<\/style>)/;
  if (!cssRe.test(html)) throw new Error(`no <style id="dashboard-css"> island in ${page}`);
  const { INDEX_HTML } = await import("../src/server.ts");
  const sheet = /<style>([\s\S]*?)<\/style>/.exec(INDEX_HTML);
  if (!sheet) throw new Error("no <style> block in INDEX_HTML");
  html = html.replace(cssRe, (_m, a, b) => a + "\n" + sheet[1] + "\n" + b);
  await Bun.write(page, html);
  console.error(`injected ${(payload.length / 1024).toFixed(0)} KB + the live stylesheet into ${page}`);
}
if (outIdx > -1) await Bun.write(process.argv[outIdx + 1]!, payload);
if (outIdx === -1 && !pages.length) console.log(payload);
else {
  for (const p of [
    { id: "claude", rows: cuRows },
    { id: "opencode", rows: ocRows },
  ]) {
    const cost = p.rows.reduce((a, r) => a + r.cost, 0);
    console.error(`  ${p.id.padEnd(9)} ${String(p.rows.length).padStart(7)} rows  $${cost.toFixed(2)}`);
  }
  const theirs = ocRows.reduce((a, r) => a + r.theirCost, 0);
  const ours = ocRows.reduce((a, r) => a + r.cost, 0);
  console.error(`  parity    opencode says $${theirs.toFixed(2)} · costForTokens $${ours.toFixed(2)}`);
}
