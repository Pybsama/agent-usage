/**
 * PROTOTYPE data extractor — reads real subagent transcripts and emits the
 * compact "activity" structure the drill-down prototype renders.
 *
 * This is NOT production code and nothing imports it: it exists so
 * `proto/agent-detail.html` can be driven by real transcripts instead of
 * invented ones, which is the only way to find out whether a 180-message agent
 * actually reads as a story or as noise. The shaping rules it was written to try
 * out (the step folding, the phase split on narration lines) have since landed
 * in src/transcripts.ts behind `/api/session-agent?steps=1`, and `toolSummary`
 * now comes FROM there rather than being kept in step with it by hand.
 *
 *   bun scripts/proto-agent-activity.ts <sessionId> > /tmp/activity.json
 */
import { Database } from "bun:sqlite";
import { costForTokens } from "../src/pricing";
// The backdrop's chart labels come from the SAME functions the real chart uses,
// never from a lookalike reimplemented here. A hand-rolled abbreviation or model
// colour would drift from the shipped one silently, and the whole point of the
// backdrop is to show what the page actually looks like. `toolSummary` is under
// exactly that rule now that the endpoint ships it — this script's copy WAS the
// original, and keeping it would have been the lookalike.
import { toolSummary } from "../src/transcripts";
import {
  abbrevLegend,
  agentTypeAbbrevs,
  effortShort,
  gutterTail,
  modelColor,
  modelShortLabel,
  uniformAgentType,
} from "../src/format";

const DB = "data/usage.db";

interface Step {
  /** Wall-clock of the line this step came from. */
  ts: string;
  kind: "say" | "tool";
  /** `say`: the prose. `tool`: the one-line summary. */
  text: string;
  /**
   * The turn this step came from carried a thinking block. A FACT ONLY — the
   * text is never available: 994 of 994 stored thinking blocks across this
   * corpus are `{type:"thinking", thinking:"", signature:"…"}`, i.e. the
   * reasoning is encrypted and only its signature survives. Any design that
   * promises to show "what it was thinking" is promising something the data
   * cannot deliver; the honest version is this marker, which still says the
   * agent deliberated before acting.
   */
  thought?: boolean;
  /** tool only */
  tool?: string;
  /** tool only — the full input, pretty-printed and capped. */
  input?: string;
  /** tool only — head of the result, capped. */
  out?: string;
  /** tool only — full result size in chars, so a cap is visible as a fact. */
  outChars?: number;
  err?: boolean;
  /** ms from this tool call to its result landing. */
  durMs?: number;
  /** Output tokens billed on the assistant turn this step came from. */
  outTok?: number;
  costUSD?: number;
}

// Two profiles. Full fidelity is what a real endpoint would serve; `--slim`
// is what gets INLINED into the prototype HTML, where the whole session has to
// fit in one file a browser opens off `file://` (no fetch, no CORS). The caps
// differ by ~4x on tool output, which is the bulk of the payload.
const SLIM = process.argv.includes("--slim");
const CAP_SAY = SLIM ? 2500 : 4000;
const CAP_INPUT = SLIM ? 600 : 2500;
const CAP_OUT = SLIM ? 600 : 1800;
const CAP_PROMPT = SLIM ? 4000 : 100_000;
const CAP_RESULT = SLIM ? 8000 : 100_000;

function cap(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n) + `\n… [${(s.length - n).toLocaleString()} more chars]`;
}

/** Result content as text, whatever block shape the tool returned it in. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b: any) => b?.type === "text" && typeof b.text === "string")
    .map((b: any) => b.text)
    .join("\n");
}

interface Agent {
  agentId: string;
  agentType: string | null;
  skill: string | null;
  description: string | null;
  model: string;
  effort: string | null;
  startIso: string;
  endIso: string;
  messages: number;
  costUSD: number;
  totalTokens: number;
  prompt: string | null;
  result: string | null;
  steps: Step[];
  /** Derived roll-ups the header strip shows without opening the feed. */
  toolCounts: Record<string, number>;
  files: { path: string; reads: number; edits: number; writes: number }[];
  errors: number;
  /** Turns that carried a (content-free) thinking block — see `Step.thought`. */
  thinkTurns: number;
}

function extract(file: string, sessionId: string, agentId: string): Partial<Agent> {
  let lines: string[];
  try {
    lines = require("node:fs").readFileSync(file, "utf8").split("\n");
  } catch {
    return { steps: [] };
  }

  const steps: Step[] = [];
  const toolCounts: Record<string, number> = Object.create(null);
  const fileOps = new Map<string, { reads: number; edits: number; writes: number }>();
  let prompt: string | null = null;
  let result: string | null = null;
  let errors = 0;
  let thinkTurns = 0;
  let effort: string | null = null;
  let model = "";
  // toolUseId -> the step waiting for its result, so a result can fill in the
  // duration and output preview of the call that made it.
  const pending = new Map<string, { step: Step; at: number }>();

  for (const line of lines) {
    if (!line.trim()) continue;
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.sessionId && e.sessionId !== sessionId) continue;

    if (e.type === "user") {
      const c = e.message?.content;
      if (typeof c === "string") {
        if (prompt === null && c.trim() && c.trim() !== "Warmup") prompt = c.trim();
        continue;
      }
      if (!Array.isArray(c)) continue;
      for (const b of c as any[]) {
        if (b?.type === "tool_result") {
          const p = pending.get(b.tool_use_id);
          if (!p) continue;
          pending.delete(b.tool_use_id);
          const txt = resultText(b.content);
          p.step.outChars = txt.length;
          p.step.out = cap(txt, CAP_OUT);
          p.step.err = !!b.is_error;
          if (b.is_error) errors++;
          const t = Date.parse(e.timestamp);
          if (Number.isFinite(t) && Number.isFinite(p.at)) p.step.durMs = Math.max(0, t - p.at);
        } else if (b?.type === "text" && prompt === null && b.text?.trim()) {
          prompt = b.text.trim();
        }
      }
      continue;
    }

    if (e.type !== "assistant") continue;
    if (e.effort) effort = e.effort;
    if (e.message?.model) model = e.message.model;
    const content = e.message?.content;
    if (!Array.isArray(content)) continue;

    // Output tokens for this assistant turn, attributed to its FIRST step —
    // the API bills the turn, not the individual blocks, and pretending
    // otherwise would invent a per-block breakdown that does not exist.
    const u = e.message?.usage ?? {};
    const tok = {
      input: u.input_tokens ?? 0,
      output: u.output_tokens ?? 0,
      cacheRead: u.cache_read_input_tokens ?? 0,
      cacheWrite5m: u.cache_creation?.ephemeral_5m_input_tokens ?? 0,
      cacheWrite1h: u.cache_creation?.ephemeral_1h_input_tokens ?? 0,
    };
    const turnCost = costForTokens(e.message?.model ?? "", tok);
    let first = true;
    const thought = (content as any[]).some((b) => b?.type === "thinking");
    if (thought) thinkTurns++;

    for (const b of content as any[]) {
      let step: Step | null = null;
      if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) {
        result = b.text.trim(); // last one standing is the final report
        step = { ts: e.timestamp, kind: "say", text: cap(b.text.trim(), CAP_SAY) };
      } else if (b?.type === "tool_use" && typeof b.name === "string") {
        toolCounts[b.name] = (toolCounts[b.name] ?? 0) + 1;
        const p = b.input?.file_path;
        if (typeof p === "string") {
          const rec = fileOps.get(p) ?? { reads: 0, edits: 0, writes: 0 };
          if (b.name === "Read") rec.reads++;
          else if (b.name === "Edit") rec.edits++;
          else if (b.name === "Write") rec.writes++;
          fileOps.set(p, rec);
        }
        step = {
          ts: e.timestamp,
          kind: "tool",
          tool: b.name,
          text: toolSummary(b.name, b.input),
          input: cap(JSON.stringify(b.input ?? {}, null, 1), CAP_INPUT),
        };
        pending.set(b.id, { step, at: Date.parse(e.timestamp) });
      }
      if (!step) continue;
      if (first) {
        step.outTok = tok.output;
        step.costUSD = turnCost;
        if (thought) step.thought = true;
        first = false;
      }
      steps.push(step);
    }
  }

  const files = [...fileOps.entries()]
    .map(([path, v]) => ({ path, ...v }))
    .sort((a, b) => b.edits + b.writes - (a.edits + a.writes) || b.reads - a.reads);

  return {
    steps,
    toolCounts,
    files,
    errors,
    thinkTurns,
    prompt: prompt === null ? null : cap(prompt, CAP_PROMPT),
    result: result === null ? null : cap(result, CAP_RESULT),
    effort,
    model,
  };
}

const sessionId = process.argv[2];
if (!sessionId) {
  console.error("usage: bun scripts/proto-agent-activity.ts <sessionId>");
  process.exit(1);
}

const db = new Database(DB, { readonly: true });
const meta = db
  .query<{ title: string }, [string]>("select title from session_meta where session_id = ?")
  .get(sessionId);

const rows = db
  .query<any, [string]>(
    // agentType resolves EXACTLY as `sessionTimeline` does (src/store.ts:3041):
    // COALESCE(agent_types, agent_links) — what the agent says about itself wins
    // over what its launch line said. Joining only agent_links (as an earlier
    // version did) labelled 11 real rows `unknown agent` where the live chart
    // says `workflow-subagent`, and the abbreviation legend inherited the error.
    `select m.agent_id agentId, count(*) messages,
            min(m.timestamp) startIso, max(m.timestamp) endIso,
            m.source_file file,
            COALESCE(t.agent_type, al.agent_type) agentType,
            al.description description, al.skill skill,
            sum(m.input) i, sum(m.output) o, sum(m.cache_read) cr,
            sum(m.cache_write_5m) cw5, sum(m.cache_write_1h) cw1,
            m.model model
       from messages m
       left join agent_links al on al.agent_id = m.agent_id
       left join agent_types t on t.agent_id = m.agent_id
      where m.session_id = ? and m.agent_id is not null
      group by m.agent_id
      order by messages desc`,
  )
  .all(sessionId);

const agents: Agent[] = [];
for (const r of rows) {
  const tokens = {
    input: r.i,
    output: r.o,
    cacheRead: r.cr,
    cacheWrite5m: r.cw5,
    cacheWrite1h: r.cw1,
  };
  const ex = extract(r.file, sessionId, r.agentId);
  agents.push({
    agentId: r.agentId,
    agentType: r.agentType ?? null,
    skill: r.skill ?? null,
    description: r.description ?? null,
    model: ex.model || r.model,
    effort: ex.effort ?? null,
    startIso: r.startIso,
    endIso: r.endIso,
    messages: r.messages,
    costUSD: costForTokens(r.model, tokens),
    totalTokens: r.i + r.o + r.cr + r.cw5 + r.cw1,
    prompt: ex.prompt ?? null,
    result: ex.result ?? null,
    steps: ex.steps ?? [],
    toolCounts: ex.toolCounts ?? {},
    files: ex.files ?? [],
    errors: ex.errors ?? 0,
    thinkTurns: ex.thinkTurns ?? 0,
  });
}

// --- The backdrop's payload ---------------------------------------------------
//
// Everything below exists so the prototype's waterfall is the REAL chart rather
// than a stand-in: the main-loop row, the gutter's `oi · opus-5 · high`, the
// abbreviation legend, the head summary and the session header's totals. The
// 2026-08-04 comparison against the live dashboard found the earlier backdrop
// missing all of it, and a stand-in that reads as a specification is how a
// campaign regresses a chart nobody meant to touch.

/** The main loop: every row of the session that carries no agent id. */
const mainRow = db
  .query<any, [string]>(
    `select min(timestamp) startIso, max(timestamp) endIso, count(*) messages,
            sum(input) i, sum(output) o, sum(cache_read) cr,
            sum(cache_write_5m) cw5, sum(cache_write_1h) cw1, model
       from messages where session_id = ? and agent_id is null group by model
      order by count(*) desc limit 1`,
  )
  .get(sessionId);

const main = mainRow
  ? {
      model: mainRow.model,
      startIso: mainRow.startIso,
      endIso: mainRow.endIso,
      messages: mainRow.messages,
      costUSD: costForTokens(mainRow.model, {
        input: mainRow.i, output: mainRow.o, cacheRead: mainRow.cr,
        cacheWrite5m: mainRow.cw5, cacheWrite1h: mainRow.cw1,
      }),
      totalTokens: mainRow.i + mainRow.o + mainRow.cr + mainRow.cw5 + mainRow.cw1,
      // The main loop's effort is whatever its own transcript lines declared;
      // the extractor only reads agent files, so this stays null rather than
      // guessing. The real chart reads it from /api/session-extras.
      effort: null as string | null,
    }
  : null;

// Start-sorted, exactly as the server returns them — the chart's row order and
// the sheet's J/K order have to be one list.
agents.sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso));

// Real abbreviations over the WHOLE session (not the rendered subset), so a row
// cannot change its label by being uncapped — the rule `agentTypeAbbrevs`
// documents.
const UNKNOWN_AGENT_TYPE = "unknown agent";
const gutterType = (t: string | null) => (t && t.trim() ? t : UNKNOWN_AGENT_TYPE);
const abbrevs = agentTypeAbbrevs(agents.map((a) => gutterType(a.agentType)));
const uniform = uniformAgentType(abbrevs);

const efforts = new Set(agents.map((a) => a.effort).filter(Boolean));
const headSummary = [
  agents.length === 0 ? "no subagents" : agents.length === 1 ? "1 agent" : `${agents.length} agents`,
  ...(uniform ? [`all ${uniform}`] : []),
  ...(efforts.size === 1 ? [`all ${[...efforts][0]} effort`] : []),
].join(" · ");

const agentRows = agents.map((a) => {
  const ink = abbrevs[gutterType(a.agentType)] ?? "?";
  return {
    ...a,
    ink,
    // `gutterTail` owns the width budget and the ` · ` separators.
    tail: gutterTail({
      ink,
      model: modelShortLabel(a.model),
      effort: a.effort ? effortShort(a.effort) : "",
    }),
    color: modelColor(a.model),
    // The chart's task label. `/api/session-agent-previews` prefers the
    // launching call's description and falls back to the head of the delegation
    // prompt; mirror that precedence rather than inventing a third rule.
    preview: a.prompt ? a.prompt.replace(/\s+/g, " ").trim().slice(0, 160) : null,
  };
});

const totals = {
  costUSD: (main?.costUSD ?? 0) + agents.reduce((n, a) => n + a.costUSD, 0),
  agentsUSD: agents.reduce((n, a) => n + a.costUSD, 0),
  totalTokens: (main?.totalTokens ?? 0) + agents.reduce((n, a) => n + a.totalTokens, 0),
  messages: (main?.messages ?? 0) + agents.reduce((n, a) => n + a.messages, 0),
};

console.log(
  JSON.stringify({
    sessionId,
    title: meta?.title ?? null,
    agents: agentRows,
    main: main && {
      ...main,
      ink: "main loop",
      tail: gutterTail({ ink: "main loop", model: modelShortLabel(main.model), effort: "" }),
      color: modelColor(main.model),
    },
    legend: abbrevLegend(abbrevs),
    headSummary,
    totals,
  }),
);
