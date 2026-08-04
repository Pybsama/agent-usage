// A real agent that STARTS WITH A TOOL CALL — the case the chapter fold's
// leading chapter exists for (session 02fb9367-2a4b-4acc-a289-463b2d52773f,
// agent a11a778c0b891c133), read through `/api/session-agent?steps=1` on
// 2026-08-04 and trimmed to its skeleton.
//
// WHY IT IS A FIXTURE AND NOT AN INVENTED ARRAY. Opening with tools is not an
// edge case: a census of every agent transcript on this box (8,471 with their
// own `agent-*.jsonl`, 8,457 of them with a feed) found 1,299 whose first step
// is a `tool` — 15.3% of all of them, 15.4% of the ones with a feed. A fold that
// assumed a narration line comes first would drop those 16 searches on the floor
// for one agent in six.
//
// It also pins the OTHER half of the trailing-chapter rule. Its last narration
// reads exactly like its final report (prefix-identical), but it is not the last
// step — a `StructuredOutput` call follows it — so the chapter it opens did work
// after speaking and must NOT be dropped. That is the boundary the drop rule
// tests against the acceptance agent from the other side.
import type { AgentStep } from "../../src/transcripts";

const T0 = Date.parse("2026-07-30T12:00:00.000Z");

/** `[tool, msOffset, durMs, summary]`, in feed order; `say` is the narration. */
const RAW: [string, number, number, string][] = [
  ["ToolSearch", 0, 7, '{"query":"select:WebSearch,WebFetch","max_results":5}'],
  ["WebSearch", 2757, 10145, "best YouTube channels Claude Code workflows agentic coding 2026"],
  ["WebSearch", 3205, 8192, "YouTube channel MCP tooling AI dev productivity practical engineering"],
  ["WebSearch", 19460, 6715, "IndyDevDan Claude Code YouTube channel"],
  ["WebSearch", 19714, 7868, '"Claude Code" subagents context engineering YouTube channel technical'],
  ["WebSearch", 34556, 10540, "Dave Ebbelaar Datalumina YouTube AI agents channel review"],
  ["WebSearch", 34918, 7870, "Cole Medin YouTube channel AI agents production RAG"],
  ["WebSearch", 35103, 7749, "best small technical YouTube channels 2026 LLM app engineering"],
  ["WebSearch", 56418, 8725, "James Briggs YouTube channel 2026 active RAG embeddings"],
  ["WebSearch", 56732, 12885, "Sam Witteveen YouTube channel 2026 LLM agents active"],
  ["WebSearch", 56978, 7132, '"AI Jason" YouTube channel review hype practical'],
  ["WebSearch", 77029, 6653, "IndyDevDan youtube.com/@ handle subscriber count"],
  ["WebSearch", 77401, 8372, '"AI Jason" youtube.com/@ handle'],
  ["WebSearch", 77714, 7176, "Greg Kamradt Data Independent youtube channel active 2026"],
  ["WebSearch", 95947, 7657, "AI Engineer conference YouTube channel talks 2026 swyx Latent Space"],
  ["WebSearch", 96276, 10225, '"Continue.dev" OR "All Hands AI" OR "OpenHands" YouTube channel coding'],
  ["say", 109513, 0, ""],
  ["StructuredOutput", 135775, 4, '{"recommendations":[{"name":"IndyDevDan","platform":"youtube"'],
];

/** The agent's one narration line — and, prefix for prefix, its final report. */
export const LEAD_TOOL_SAY =
  "Good, Latent Space confirmed active in 2026 with strong evidence-based " +
  "conference-talk content. That gives me a solid, verified list. Let me compile " +
  "the final recommendations.";

/** `result` as `/api/session-agent` returns it for this agent. */
export const LEAD_TOOL_RESULT = LEAD_TOOL_SAY;

/** The 18 steps, freshly built so a mutating test cannot leak into the next. */
export function leadToolSteps(): AgentStep[] {
  return RAW.map(([tool, off, dur, summary]) =>
    tool === "say"
      ? { kind: "say", ts: new Date(T0 + off).toISOString(), text: LEAD_TOOL_SAY, textChars: LEAD_TOOL_SAY.length }
      : { kind: "tool", ts: new Date(T0 + off).toISOString(), tool, summary, durMs: dur },
  );
}
