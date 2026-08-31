#!/usr/bin/env bun
/**
 * Prototype extractor: join a live/past orchestration session to its mimir plan.
 *
 * Emits one JSON blob per campaign — the plan's PR slate, the agents that worked
 * each step, the real merge times, and the cost. Feeds proto-plan-progress.html.
 *
 * Nothing here is new instrumentation: the join keys already exist in the DB.
 *   session_meta.title      -> names the plan file ("... plans/foo.mdx ...")
 *   agent_links.description -> names the step ("PR 4: weekly card", "Fix round PR105")
 *
 * Usage: bun scripts/proto-plan-progress.ts [--out data.json]
 */
import { Database } from "bun:sqlite";
import { readFileSync, existsSync } from "node:fs";
import { costForTokens } from "../src/pricing.ts";

const DB = process.env.CLAUDE_USAGE_DB ?? "data/usage.db";
const MIMIR = `${process.env.HOME}/source/private/mimir`;
const REPO_FOR_PROJECT: Record<string, string> = {
  "/Users/rune/source/private/claude-usage": "/Users/rune/source/private/claude-usage",
};

const db = new Database(DB, { readonly: true });

// ---------------------------------------------------------------- plan parsing

interface PlanStep {
  /** 1-based index as the plan numbers it ("### PR 3 — ..." -> 3). */
  index: number;
  title: string;
  /** Body line count — the only size signal a plan gives us up front. */
  lines: number;
}

interface Plan {
  path: string;
  slug: string;
  title: string;
  description: string;
  planStatus: string | null;
  statusDate: string | null;
  statusNote: string | null;
  steps: PlanStep[];
}

function parsePlan(path: string): Plan | null {
  if (!existsSync(path)) return null;
  const raw = readFileSync(path, "utf8");
  const fm = /^---\n([\s\S]*?)\n---/.exec(raw);
  const front = fm ? fm[1] : "";
  const field = (k: string): string | null => {
    const m = new RegExp(`^${k}:\\s*(.*)$`, "m").exec(front);
    if (!m) return null;
    return m[1].trim().replace(/^["']|["']$/g, "");
  };

  const lines = raw.split("\n");
  // "### PR 1 — title", "### PR1 — title", "### PR 0 — title"
  const heads: { index: number; title: string; line: number }[] = [];
  lines.forEach((l, i) => {
    const m = /^###\s+PR\s*(\d+)\s*[—\-:]\s*(.+)$/.exec(l);
    if (m) heads.push({ index: Number(m[1]), title: m[2].trim(), line: i });
  });

  const steps: PlanStep[] = heads.map((h, i) => {
    // The last step ends at the next `## ` section (Risks / Sources / Review
    // status), NOT at end-of-file — otherwise every plan's final step looks
    // 2-4x bigger than it is and poisons any size-based estimate.
    let end = i + 1 < heads.length ? heads[i + 1].line : lines.length;
    if (i + 1 === heads.length) {
      for (let j = h.line + 1; j < lines.length; j++) {
        if (/^##\s/.test(lines[j])) { end = j; break; }
      }
    }
    return { index: h.index, title: stripMdx(h.title), lines: end - h.line };
  });

  return {
    path,
    slug: path.split("/").pop()!.replace(/\.mdx?$/, ""),
    title: field("title") ?? "(untitled plan)",
    description: field("description") ?? "",
    planStatus: field("plan_status"),
    statusDate: field("status_date"),
    statusNote: field("status_note"),
    steps,
  };
}

function stripMdx(s: string): string {
  return s.replace(/`([^`]*)`/g, "$1").replace(/\[\[([^\]]*)\]\]/g, "$1").trim();
}

// ------------------------------------------------------------- session -> plan

/** Pull "plans/<slug>.mdx" out of whatever the user typed to open the session. */
function planPathFromTitle(title: string): string | null {
  const m = /plans\/([A-Za-z0-9._-]+?)\.mdx?\b/.exec(title);
  if (!m) return null;
  for (const ext of [".mdx", ".md"]) {
    const p = `${MIMIR}/plans/${m[1]}${ext}`;
    if (existsSync(p)) return p;
  }
  return null;
}

// ------------------------------------------------------------------ git merges

interface Merge { pr: number; subject: string; at: string }

function mergesFor(repo: string): Merge[] {
  if (!existsSync(repo)) return [];
  const out = Bun.spawnSync(
    ["git", "-C", repo, "log", "--format=%cI|%s", "-400"],
    { stdout: "pipe" },
  );
  const merges: Merge[] = [];
  for (const line of new TextDecoder().decode(out.stdout).split("\n")) {
    const [at, ...rest] = line.split("|");
    const subject = rest.join("|");
    const m = /\(#(\d+)\)\s*$/.exec(subject);
    // git %cI carries a +02:00 offset; every timestamp in the DB is Z. These get
    // compared as strings all over this file, so normalise to UTC at the source.
    if (m) {
      merges.push({
        pr: Number(m[1]),
        subject: subject.replace(/\s*\(#\d+\)$/, ""),
        at: new Date(at).toISOString(),
      });
    }
  }
  return merges;
}

// ---------------------------------------------------------------- agent shapes

type Phase = "implement" | "review" | "fix" | "other";

interface AgentRun {
  agentId: string;
  agentType: string | null;
  description: string | null;
  phase: Phase;
  /** Plan step index, once attributed. */
  planStep: number | null;
  /** GitHub PR number, when the description names one. */
  ghPr: number | null;
  t0: string;
  t1: string;
  minutes: number;
  outputTokens: number;
  cost: number;
}

function classify(agentType: string | null, description: string | null): Phase {
  const d = (description ?? "").toLowerCase();
  if (/^fix round/.test(d)) return "fix";
  if (agentType === "opus-finder" || agentType === "code-reviewer" || /^finder:/.test(d)) return "review";
  if (agentType === "opus-implementer") return "implement";
  return "other";
}

/**
 * Descriptions carry two different numbering spaces:
 *   "PR 4: weekly card"        -> plan step 4
 *   "Finder: correctness PR107" -> GitHub PR 107
 * Anything matching a real merged PR number is treated as a GitHub number;
 * a small bare number is the plan's own index.
 */
function numbersFrom(description: string | null, ghNumbers: Set<number>) {
  const d = description ?? "";
  let planStep: number | null = null;
  let ghPr: number | null = null;
  for (const m of d.matchAll(/PR\s*#?(\d+)/gi)) {
    const n = Number(m[1]);
    if (ghNumbers.has(n)) ghPr = n;
    else if (n < 50) planStep = n;
  }
  return { planStep, ghPr };
}

// ------------------------------------------------------------------- the build

interface StepProgress extends PlanStep {
  ghPr: number | null;
  mergedAt: string | null;
  mergeSubject: string | null;
  agents: AgentRun[];
  startedAt: string | null;
  finishedAt: string | null;
  minutes: number | null;
  cost: number;
  reviewRounds: number;
  state: "done" | "active" | "pending" | "dropped";
}

function buildCampaign(sessionId: string, title: string, createdAt: string) {
  const planPath = planPathFromTitle(title);
  if (!planPath) return null;
  const plan = parsePlan(planPath);
  if (!plan || plan.steps.length === 0) return null;

  const project = db
    .query<{ project: string }, [string]>(
      // CLAUDE-ONLY: this prototype reads Claude Code plan sessions.
      "SELECT project FROM messages WHERE session_id=? AND provider='claude' LIMIT 1",
    )
    .get(sessionId)?.project;
  if (!project) return null;

  const rows = db
    .query<
      {
        agent_id: string | null;
        agent_type: string | null;
        description: string | null;
        t0: string;
        t1: string;
        model: string;
        input: number;
        output: number;
        cache_read: number;
        cache_write_5m: number;
        cache_write_1h: number;
      },
      [string]
    >(
      // CLAUDE-ONLY: a dispatch census is `agent_links`, a Claude-only table.
      `SELECT m.agent_id, al.agent_type, al.description,
              min(m.timestamp) t0, max(m.timestamp) t1, m.model,
              sum(m.input) input, sum(m.output) output, sum(m.cache_read) cache_read,
              sum(m.cache_write_5m) cache_write_5m, sum(m.cache_write_1h) cache_write_1h
         FROM messages m
    LEFT JOIN (SELECT agent_id, max(agent_type) agent_type, max(description) description
                 FROM agent_links WHERE agent_id IS NOT NULL GROUP BY agent_id) al
           ON al.agent_id = m.agent_id
        WHERE m.session_id = ? AND m.provider = 'claude'
     GROUP BY m.agent_id, m.model
     ORDER BY t0`,
    )
    .all(sessionId);

  const sessionStart = rows.reduce((a, r) => (r.t0 < a ? r.t0 : a), rows[0]?.t0 ?? createdAt);
  const sessionEnd = rows.reduce((a, r) => (r.t1 > a ? r.t1 : a), rows[0]?.t1 ?? createdAt);

  const repo = REPO_FOR_PROJECT[project] ?? project;
  // Only merges inside the run count. A 2 h tail catches the last squash-merge
  // landing just after the orchestrator's final message; anything later belongs
  // to the next campaign (limit-projection's window would otherwise swallow
  // #110-#112, which are the uncertainty-band run).
  const allMerges = mergesFor(repo).filter(
    (m) => m.at >= sessionStart && m.at <= addHours(sessionEnd, 2),
  );
  // The campaign's own PR numbers — NOT every number git has ever seen. This
  // repo really has a PR #1..#6, which would otherwise shadow the plan's own
  // "PR 1".."PR 6" indices and orphan every agent.
  const ghNumbers = new Set(allMerges.map((m) => m.pr));

  // Collapse per-model rows into one run per agent.
  const byAgent = new Map<string, AgentRun>();
  let mainCost = 0;
  let mainOutput = 0;
  for (const r of rows) {
    const cost = costForTokens(r.model, {
      input: r.input,
      output: r.output,
      cacheRead: r.cache_read,
      cacheWrite5m: r.cache_write_5m,
      cacheWrite1h: r.cache_write_1h,
    });
    if (!r.agent_id) {
      mainCost += cost;
      mainOutput += r.output;
      continue;
    }
    const prev = byAgent.get(r.agent_id);
    if (prev) {
      prev.t0 = r.t0 < prev.t0 ? r.t0 : prev.t0;
      prev.t1 = r.t1 > prev.t1 ? r.t1 : prev.t1;
      prev.outputTokens += r.output;
      prev.cost += cost;
      prev.minutes = minutesBetween(prev.t0, prev.t1);
      continue;
    }
    const { planStep, ghPr } = numbersFrom(r.description, ghNumbers);
    byAgent.set(r.agent_id, {
      agentId: r.agent_id,
      agentType: r.agent_type,
      description: r.description,
      phase: classify(r.agent_type, r.description),
      planStep,
      ghPr,
      t0: r.t0,
      t1: r.t1,
      minutes: minutesBetween(r.t0, r.t1),
      outputTokens: r.output,
      cost,
    });
  }
  const agents = [...byAgent.values()].sort((a, b) => a.t0.localeCompare(b.t0));

  // ---- resolve the two numbering spaces against each other.
  // A time-ordered walk does NOT work: this orchestrator starts the PR 1 and
  // PR 2 implementers 30 s apart, so "the newest plan step seen" is already 2
  // when PR 1's finders report. Plans land their PRs in plan order, so zip
  // plan index against merge time instead — the one ordering both spaces share.
  const mergedInOrder = [...allMerges].sort((a, b) => a.at.localeCompare(b.at));
  const orderedSteps = [...plan.steps].sort((a, b) => a.index - b.index);
  const planToGh = new Map<number, number>();
  const ghToPlan = new Map<number, number>();
  orderedSteps.forEach((step, i) => {
    const m = mergedInOrder[i];
    if (!m) return;
    planToGh.set(step.index, m.pr);
    ghToPlan.set(m.pr, step.index);
  });

  // Now attribute each agent from what its own description says.
  for (const a of agents) {
    if (a.ghPr !== null && ghToPlan.has(a.ghPr)) a.planStep = ghToPlan.get(a.ghPr)!;
    else if (a.planStep !== null && planToGh.has(a.planStep)) a.ghPr = planToGh.get(a.planStep)!;
  }
  // Whatever is still unlabelled (scouts, the odd untitled dispatch) belongs to
  // whichever step was open when it ran: the last step whose PR had not merged.
  for (const a of agents) {
    if (a.planStep !== null) continue;
    const open = orderedSteps.find((s) => {
      const m = mergedInOrder.find((x) => x.pr === planToGh.get(s.index));
      return m ? a.t0 <= m.at : true;
    });
    if (open) a.planStep = open.index;
  }

  const steps: StepProgress[] = plan.steps.map((s) => {
    const mine = agents.filter((a) => a.planStep === s.index);
    const ghPr = planToGh.get(s.index) ?? null;
    const merge = ghPr === null ? null : allMerges.find((m) => m.pr === ghPr) ?? null;
    const t0 = mine.length ? mine[0].t0 : null;
    const t1 = merge?.at ?? (mine.length ? mine[mine.length - 1].t1 : null);
    return {
      ...s,
      ghPr,
      mergedAt: merge?.at ?? null,
      mergeSubject: merge?.subject ?? null,
      agents: mine,
      startedAt: t0,
      finishedAt: t1,
      minutes: t0 && t1 ? minutesBetween(t0, t1) : null,
      cost: mine.reduce((a, b) => a + b.cost, 0),
      reviewRounds: mine.filter((a) => a.phase === "fix").length,
      state: merge ? "done" : mine.length ? "active" : "pending",
    };
  });

  // Merges inside the window that no plan step claimed — scope that appeared
  // during the run. The limit-projection campaign has exactly one.
  const claimedGh = new Set(steps.map((s) => s.ghPr).filter((n): n is number => n !== null));
  const unplanned = allMerges.filter((m) => !claimedGh.has(m.pr));

  // 5-minute cost buckets for the whole session, so a replay scrubber can show
  // real spend-to-date at any cursor rather than re-deriving it from agents
  // (which would miss the orchestrator's own 20%+ share).
  const costSeries = (() => {
    const bucket = new Map<number, number>();
    const raw = db
      .query<
        { timestamp: string; model: string; input: number; output: number;
          cache_read: number; cache_write_5m: number; cache_write_1h: number },
        [string]
      >(
        // CLAUDE-ONLY, as above.
        `SELECT timestamp, model, input, output, cache_read, cache_write_5m, cache_write_1h
           FROM messages WHERE session_id = ? AND provider = 'claude'
          ORDER BY timestamp`,
      )
      .all(sessionId);
    const base = Date.parse(sessionStart);
    for (const r of raw) {
      const slot = Math.floor((Date.parse(r.timestamp) - base) / 300_000);
      const c = costForTokens(r.model, {
        input: r.input, output: r.output, cacheRead: r.cache_read,
        cacheWrite5m: r.cache_write_5m, cacheWrite1h: r.cache_write_1h,
      });
      bucket.set(slot, (bucket.get(slot) ?? 0) + c);
    }
    const maxSlot = Math.max(0, ...bucket.keys());
    const out: { minute: number; cost: number }[] = [];
    let run = 0;
    for (let s = 0; s <= maxSlot; s++) {
      run += bucket.get(s) ?? 0;
      out.push({ minute: s * 5, cost: Number(run.toFixed(4)) });
    }
    return out;
  })();

  const phaseCost = { implement: 0, review: 0, fix: 0, other: 0 };
  for (const a of agents) phaseCost[a.phase] += a.cost;

  const agentCost = agents.reduce((a, b) => a + b.cost, 0);
  return {
    costSeries,
    phaseCost,
    sessionId,
    project,
    sessionTitle: title,
    plan,
    startedAt: sessionStart,
    endedAt: sessionEnd,
    wallMinutes: minutesBetween(sessionStart, sessionEnd),
    steps,
    unplanned,
    orchestratorCost: mainCost,
    orchestratorOutput: mainOutput,
    agentCost,
    totalCost: mainCost + agentCost,
    agentCount: agents.length,
  };
}

function minutesBetween(a: string, b: string): number {
  return Math.round((Date.parse(b) - Date.parse(a)) / 60000);
}
function addHours(iso: string, h: number): string {
  return new Date(Date.parse(iso) + h * 3600_000).toISOString();
}

// ----------------------------------------------------------------------- main

const sessions = db
  .query<{ session_id: string; title: string; created_at: string }, []>(
    `SELECT session_id, title, created_at FROM session_meta
      WHERE title LIKE '%plans/%' ORDER BY created_at DESC`,
  )
  .all();

const campaigns = [];
for (const s of sessions) {
  const c = buildCampaign(s.session_id, s.title, s.created_at);
  if (c && c.steps.length) campaigns.push(c);
}

const outIdx = process.argv.indexOf("--out");
const payload = JSON.stringify({ generatedAt: new Date().toISOString(), campaigns });

// Every --inject <page> gets the data island filled. A page that also carries a
// <style id="dashboard-css"> island gets the SERVER'S OWN stylesheet inlined
// (INDEX_HTML is already exported for test/stylesheet.test.ts) — so a prototype
// of a real panel is drawn with the real rules and cannot drift from them.
const pages = process.argv.reduce<string[]>((acc, a, i) => {
  if (a === "--inject" && process.argv[i + 1]) acc.push(process.argv[i + 1]);
  return acc;
}, []);

for (const page of pages) {
  let html = readFileSync(page, "utf8");
  const dataRe = /(<script id="data" type="application\/json">)[\s\S]*?(<\/script>)/;
  if (!dataRe.test(html)) throw new Error(`no <script id="data"> island in ${page}`);
  html = html.replace(dataRe, (_m, a, b) => a + payload + b);

  const cssRe = /(<style id="dashboard-css">)[\s\S]*?(<\/style>)/;
  if (cssRe.test(html)) {
    const { INDEX_HTML } = await import("../src/server.ts");
    const sheet = /<style>([\s\S]*?)<\/style>/.exec(INDEX_HTML);
    if (!sheet) throw new Error("no <style> block in INDEX_HTML");
    html = html.replace(cssRe, (_m, a, b) => a + "\n" + sheet[1] + "\n" + b);
  }
  await Bun.write(page, html);
  console.error(`injected ${campaigns.length} campaigns into ${page}`);
}
const injectIdx2 = pages.length ? 0 : -1;
if (outIdx > -1) await Bun.write(process.argv[outIdx + 1], payload);
// Only spill the payload to stdout when there is nowhere else for it to go.
if (outIdx === -1 && injectIdx2 === -1) console.log(payload);
else {
  for (const c of campaigns) {
    const done = c.steps.filter((s) => s.state === "done").length;
    console.error(
      `  ${c.plan.slug.padEnd(38)} ${done}/${c.steps.length} steps  ` +
        `${String(c.wallMinutes).padStart(4)}min  $${c.totalCost.toFixed(2)}  ${c.agentCount} agents`,
    );
  }
}
