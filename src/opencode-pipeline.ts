// The opencode half of the shipping-pipeline ledger (markers v23, round-12
// R12-2): `gh pr merge` calls, their `# gate:` lines and results, and reviewer
// dispatches, read out of opencode's `part` blobs.
//
// THROUGH THE CLAUDE EXTRACTOR, NOT A COPY OF IT. Each opencode tool part is
// re-shaped into the transcript entries a Claude Code session would have
// written for the same call — an assistant entry holding one `Bash` (or `Task`)
// tool_use block, and a user entry holding its tool_result — and handed to
// `pipelineEventsFromEntry`. So the lexer, the merge-verb rule, `mergeRepo`'s
// `cd`/`-R` keying, the `# gate:` grammar, the failure-text veto and the
// reviewer-launch rule are the ones the Claude rows were extracted by, and a
// change to any of them reaches both providers at once.
//
// WHAT AN OPENCODE PART CARRIES, read on the laptop's database 2026-10-02: a
// `bash` part holds `state.input.command`, `state.output`, `state.metadata.exit`
// and `state.time.{start,end}` — the command and its result in ONE row, so the
// merge/result pairing that needs `PipelineScanState` across scan increments on
// the Claude side cannot split here. A `task` part holds `state.input.
// {subagent_type, prompt, description}`, the child session in
// `state.metadata.sessionId`, and the child's final report in `state.output`,
// inside a `<task_result>` envelope the verdict parser reads through (all 44
// real reports parse to the same verdict with or without it, so it is not
// stripped). Neither carries a per-call cwd; the message's `path.cwd` stands
// in for it.
//
// MAIN SESSIONS ONLY, like the Claude side's main-transcripts-only rule: an
// event is minted from a ROOT session's part. A child session is a subagent,
// and its bash calls feed only its reviewer activity (`empirical`).
//
// ONE CALL, ONE SET OF ROWS, ACROSS FORKS. An opencode fork is a new ROOT
// session holding a copy of every part, under new `msg_`/`prt_` ids but with the
// same `callID` and `state.time`, and with `time_updated` bumped so a windowed
// read sees the copy. The identity of a call is therefore `callID` + start, and
// the copy to keep is the one in the earliest session: a part whose call
// STARTED BEFORE ITS SESSION WAS CREATED is a fork's copy, and is skipped.
// Measured on the laptop's database 2026-10-03: 114 such parts (112 bash, 2
// task), exactly the 114 duplicated (callID, start) groups, each group holding
// one part that passes. The test is per part, so the tick and the backfill
// agree whatever window either reads.

import type { Database } from "bun:sqlite";
import { OPENCODE_PROVIDER, OPENCODE_UNATTRIBUTED_PROJECT, OPENCODE_WATERMARK_OVERLAP_MS, openOpencodeDb, timestampMs } from "./opencode-ingest";
import type { AgentLink, ParseContext } from "./parse";
import {
  addReviewerActivity,
  newPipelineScanState,
  pipelineEventsFromEntry,
  reviewRunFromEntry,
  type PipelineEvent,
  type ReviewerActivity,
  type ReviewRun,
} from "./pipeline-markers";
import { gitProjectRoot } from "./projectroot";
import type { IsProjectRoot } from "./project";

/** What one opencode pipeline read found. */
export interface OpencodePipeline {
  events: PipelineEvent[];
  runs: ReviewRun[];
  /** Launch → child session, for the reviewer launches only. */
  links: AgentLink[];
}

/**
 * The windowed tool-part read. `message` leads through `CROSS JOIN` for the
 * reason `OPENCODE_TOUCHES_SQL` measured, and the same malformed-blob guard.
 */
export const OPENCODE_PIPELINE_SQL = `SELECT p.id, p.session_id, p.data,
              json_extract(CASE WHEN json_valid(m.data) THEN m.data ELSE '{}' END,
                           '$.path.cwd') AS cwd
         FROM message m CROSS JOIN part p ON p.message_id = m.id
        WHERE m.time_updated > ?
          AND json_extract(CASE WHEN json_valid(p.data) THEN p.data ELSE '{}' END,
                           '$.tool') IN ('bash', 'task')
        ORDER BY p.id`;

interface SessionRow {
  id: string;
  parent_id: string | null;
  directory: string;
  time_created: number | null;
}

/** Same walk as the usage reader's: the top-most session, cycle-safe. */
function rootOf(id: string, byId: Map<string, SessionRow>): string {
  const seen = new Set<string>([id]);
  let cur = id;
  for (;;) {
    const parent = byId.get(cur)?.parent_id;
    if (!parent || seen.has(parent) || !byId.has(parent)) return cur;
    seen.add(parent);
    cur = parent;
  }
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * The trailer opencode appends when its bash tool KILLED the command — a
 * timeout or a user abort. It matches only the output's LAST metadata block:
 * the block ends the output, and its body holds no other `_metadata` tag, so a
 * kill block quoted mid-output does not match even when the output ends with
 * a later block of the same spelling. Both tag spellings are in the real
 * database.
 */
const KILLED_TRAILER =
  /<(bash|shell)_metadata>\s*(?:(?:bash|shell) tool terminated command after exceeding timeout|User aborted the command)(?:(?!<\/?(?:bash|shell)_metadata>)[\s\S])*<\/\1_metadata>\s*$/;

/**
 * Whether a finished bash call FAILED, in the terms a Claude tool_result's
 * `is_error` (or `interrupted`) carries: opencode's own error status, a non-zero
 * exit, or a killed command. opencode records a timed-out or user-aborted call
 * as `completed` with `metadata.exit: null` and the trailer above — all 12 null
 * exits in the laptop's database are such kills — so either signal vetoes.
 */
function bashFailed(state: any): boolean {
  if (state?.status === "error") return true;
  const exit = state?.metadata?.exit;
  if (exit === null) return true;
  if (typeof exit === "number" && exit !== 0) return true;
  return typeof state?.output === "string" && KILLED_TRAILER.test(state.output);
}

/** The tool calls a child session made, as `ReviewerActivity`. */
function childActivity(db: Database, childId: string): ReviewerActivity {
  const acc: ReviewerActivity = { toolUses: 0, executing: 0 };
  const rows = db
    .query(
      `SELECT data FROM part WHERE session_id = ?
          AND json_extract(CASE WHEN json_valid(data) THEN data ELSE '{}' END, '$.type') = 'tool'`,
    )
    .all(childId) as { data: string }[];
  for (const r of rows) {
    let d: any;
    try {
      d = JSON.parse(r.data);
    } catch {
      continue;
    }
    const tool = typeof d?.tool === "string" ? d.tool : "";
    // Through the Claude helper, so the executing-program list is one list.
    addReviewerActivity(acc, {
      type: "assistant",
      message: {
        content: [
          tool === "bash"
            ? { type: "tool_use", name: "Bash", input: { command: d?.state?.input?.command } }
            : { type: "tool_use", name: tool },
        ],
      },
    });
  }
  return acc;
}

/**
 * Read the pipeline markers opencode wrote past `sinceTimeUpdated`, on the
 * message watermark and overlap the usage reader uses. Rows are idempotent
 * under replay (insert-if-absent events, latest-wins runs, a merge-only link
 * upsert), so the overlap re-offers rather than duplicates.
 */
export function readOpencodePipeline(
  dbPath: string,
  opts: { host: string; sinceTimeUpdated?: number; isProjectRoot?: IsProjectRoot },
): OpencodePipeline {
  const since = opts.sinceTimeUpdated ?? 0;
  const effectiveSince = since - OPENCODE_WATERMARK_OVERLAP_MS;
  const ctx: ParseContext = {
    sourceFile: dbPath,
    isProjectRoot: opts.isProjectRoot ?? gitProjectRoot,
    fallbackProject: OPENCODE_UNATTRIBUTED_PROJECT,
    host: opts.host,
  };
  const out: OpencodePipeline = { events: [], runs: [], links: [] };
  const db = openOpencodeDb(dbPath);
  try {
    const sessions = db
      .query("SELECT id, parent_id, directory, time_created FROM session")
      .all() as SessionRow[];
    const byId = new Map(sessions.map((s) => [s.id, s]));
    const rows = db.query(OPENCODE_PIPELINE_SQL).all(effectiveSince) as {
      id: string;
      session_id: string;
      data: string;
      cwd: string | null;
    }[];
    for (const r of rows) {
      // Main sessions only — see the header.
      const root = rootOf(r.session_id, byId);
      if (root !== r.session_id) continue;
      let data: any;
      try {
        data = JSON.parse(r.data);
      } catch {
        continue;
      }
      const state = data?.state ?? {};
      const start = timestampMs(state?.time?.start);
      if (start === null) continue;
      // A fork's copy — see the header.
      const created = byId.get(r.session_id)?.time_created;
      if (typeof created === "number" && start < created) continue;
      const end = timestampMs(state?.time?.end) ?? start;
      const cwdRaw = r.cwd && r.cwd !== "/" ? r.cwd : byId.get(r.session_id)?.directory;
      const cwd = cwdRaw && cwdRaw !== "/" ? cwdRaw : undefined;
      const base = { sessionId: root, ...(cwd ? { cwd } : {}) };
      const mark = (events: PipelineEvent[]) =>
        out.events.push(...events.map((e) => ({ ...e, provider: OPENCODE_PROVIDER })));
      const scan = newPipelineScanState();

      if (data.tool === "bash") {
        const command = state?.input?.command;
        if (typeof command !== "string" || !command) continue;
        mark(
          pipelineEventsFromEntry(
            {
              ...base,
              type: "assistant",
              uuid: r.id,
              timestamp: iso(start),
              message: {
                role: "assistant",
                content: [{ type: "tool_use", id: r.id, name: "Bash", input: { command } }],
              },
            },
            ctx,
            scan,
          ),
        );
        // The result half, only once the call finished — a running part has
        // no result yet, and the next pass re-reads it when it does.
        if (state.status !== "completed" && state.status !== "error") continue;
        const output = typeof state.output === "string" ? state.output : "";
        mark(
          pipelineEventsFromEntry(
            {
              ...base,
              type: "user",
              uuid: `${r.id}/result`,
              timestamp: iso(end),
              message: {
                role: "user",
                content: [
                  { type: "tool_result", tool_use_id: r.id, content: output, is_error: bashFailed(state) },
                ],
              },
            },
            ctx,
            scan,
          ),
        );
        continue;
      }

      // `task`: a reviewer launch, its link to the child session, and the
      // child's report as that launch's verdict.
      const input = state?.input ?? {};
      const subagentType = typeof input.subagent_type === "string" ? input.subagent_type : "";
      if (!subagentType) continue;
      const launch = pipelineEventsFromEntry(
        {
          ...base,
          type: "assistant",
          uuid: r.id,
          timestamp: iso(start),
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: r.id,
                name: "Task",
                input: { subagent_type: subagentType, prompt: input.prompt },
              },
            ],
          },
        },
        ctx,
        scan,
      );
      mark(launch);
      if (!launch.some((e) => e.kind === "review-launch")) continue;
      const child = typeof state?.metadata?.sessionId === "string" ? state.metadata.sessionId : "";
      if (!child) continue;
      out.links.push({
        toolUseId: r.id,
        agentId: child,
        agentType: subagentType,
        ...(typeof input.description === "string" ? { description: input.description } : {}),
      });
      if (state.status !== "completed" || typeof state.output !== "string") continue;
      const run = reviewRunFromEntry(
        {
          type: "assistant",
          isSidechain: true,
          attributionAgent: subagentType,
          agentId: child,
          sessionId: root,
          timestamp: iso(end),
          message: { role: "assistant", content: [{ type: "text", text: state.output }] },
        },
        ctx,
        dbPath,
        true,
        () => childActivity(db, child),
        // Known, not unknown: the child of a ROOT session's `task` part was
        // launched by the main session (no parent agent), and it is a
        // subagent, never a Claude fork, so `is_fork` stores 0.
        { parentAgentId: null, isFork: false },
      );
      if (run) out.runs.push(run);
    }
  } finally {
    db.close();
  }
  return out;
}
