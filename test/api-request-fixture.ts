// A main transcript in the shape Claude Code 2.1.300+ writes: real turns with
// `api-request`, `api-request-blob` and `api-request-shape` lines between them.
// The blob lines follow the corpus's own shape (`{type, sessionId, hash,
// message: {role, content}}`, copied from session 39b4090d): one replays an
// assistant `Skill` tool_use the previous user turn already closed, one replays
// a user message whose system-reminder names a Jira key no real turn names
// (and repeats the real prompt, which doubled that key's `refs`).

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const API_SESSION = "5dbaa26d-0000-4000-8000-000000000001";
export const API_CWD = "/Users/rune/source/private/muninn";
/** The Jira key that exists only inside the blob. */
export const BLOB_ONLY_JIRA = "MEADOW-7714";
/** The Jira key a real typed prompt names. */
export const REAL_JIRA = "MEADOW-8045";

const base = { cwd: API_CWD, sessionId: API_SESSION, version: "2.1.302", isSidechain: false };

export function apiRequestLines(): string[] {
  const usage = { input_tokens: 10, output_tokens: 5 };
  return [
    { ...base, type: "user", uuid: "u1", timestamp: "2026-10-17T10:00:00.000Z",
      message: { role: "user", content: `write the explainer for ${REAL_JIRA}` } },
    { ...base, type: "assistant", uuid: "a1", requestId: "req_1", timestamp: "2026-10-17T10:00:05.000Z",
      message: { id: "msg_skill", role: "assistant", model: "claude-opus-5-5", usage,
        content: [{ type: "tool_use", id: "toolu_skill", name: "Skill", input: { skill: "mdx-explainer" } }] } },
    { ...base, type: "user", uuid: "u2", timestamp: "2026-10-17T10:05:00.000Z",
      message: { role: "user", content: "thanks, now something else" } },
    // The api-request line types, written type-first as the CLI does.
    { type: "api-request", sessionId: API_SESSION, id: "r1", timestamp: "2026-10-17T10:05:01.000Z",
      version: "2.1.302", querySource: "repl_main_thread", shapeHash: "aa", params: "{}", keep: 0 },
    { type: "api-request-blob", sessionId: API_SESSION, hash: "698f883aa9f3",
      message: { role: "assistant", content: [
        { type: "text", text: "Loading the skill." },
        { type: "tool_use", id: "toolu_skill", name: "Skill", input: { skill: "mdx-explainer" }, caller: { type: "direct" } },
      ] } },
    { type: "api-request-blob", sessionId: API_SESSION, hash: "4bffbf983c73",
      message: { role: "user", content: [
        { type: "text", text: `<system-reminder>\nExample: ${BLOB_ONLY_JIRA} is a ticket key.\n</system-reminder>` },
        { type: "text", text: `write the explainer for ${REAL_JIRA}` },
      ] } },
    { type: "api-request-shape", sessionId: API_SESSION, shapeHash: "aa", timestamp: "2026-10-17T10:05:01.000Z",
      version: "2.1.302", shape: { system: [{ type: "text", text: "You are Claude Code." }] } },
    // After the blobs: a billable turn that launches an agent. It is outside
    // every skill span, so it must carry no skill tag and the launch no skill.
    { ...base, type: "assistant", uuid: "a2", requestId: "req_2", timestamp: "2026-10-17T10:05:10.000Z",
      message: { id: "msg_after", role: "assistant", model: "claude-opus-5-5", usage,
        content: [{ type: "tool_use", id: "toolu_agent", name: "Agent",
          input: { subagent_type: "general-purpose", description: "look", prompt: "look around" } }] } },
  ].map((o) => JSON.stringify(o));
}

/** Write the transcript under `root/<project dir>/<session>.jsonl`; returns its path. */
export function writeApiRequestTranscript(root: string): string {
  const dir = join(root, "-Users-rune-source-private-muninn");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${API_SESSION}.jsonl`);
  writeFileSync(file, apiRequestLines().join("\n") + "\n");
  return file;
}
