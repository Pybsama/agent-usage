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
// PROSE TOO, since v31: a finished assistant `text` part is shaped into the
// assistant entry holding that reply's text, so the prose gate, verify,
// class-check, rebuild-check and ceremony lines are read as on the Claude side.
// One scan state per session (not per part) carries the repo hints a later
// composition reads.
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
// STARTED BEFORE ITS SESSION WAS CREATED is a fork's copy, and mints nothing.
// A copied bash part still feeds the fork's repo hints (`repoHintsFromEntry`),
// as a Claude fork's copied lines do: a fork composing `… (#372)` reads the
// `gh pr view 372 -R …` its parent ran before the fork.
// Measured on the laptop's database 2026-10-03: 114 such parts (112 bash, 2
// task), exactly the 114 duplicated (callID, start) groups, each group holding
// one part that passes. The test is per part, so the tick and the backfill
// agree whatever window either reads.

import type { Database } from "bun:sqlite";
import { OPENCODE_PROVIDER, OPENCODE_UNATTRIBUTED_PROJECT, OPENCODE_WATERMARK_OVERLAP_MS, openOpencodeDb, timestampMs } from "./opencode-ingest";
import type { AgentLink, ParseContext } from "./parse";
import {
  addReviewerActivity,
  hasClosingVerdict,
  newPipelineScanState,
  pipelineEventsFromEntry,
  repoHintsFromEntry,
  reviewRunFromEntry,
  type PipelineEvent,
  type PipelineScanState,
  type ReviewerActivity,
  type ReviewRun,
} from "./pipeline-markers";
import { gitProjectRoot } from "./projectroot";
import type { IsProjectRoot } from "./project";
import {
  opencodeSchema,
  readOpencodeSessions,
  readV2OnlyParts,
  v2SubagentReport,
  v2SubagentReportsSince,
  type OpencodeSchema,
  type OpencodeSessionRow,
} from "./opencode-v2";

/**
 * opencode's `ParseContext.isKnownRepo` (#267): the configured checkouts
 * (`configKnownRepos`) and the ledger's confirmation keys
 * (`knownRepoKeys`), as on a remote Claude root (`knownRepoTest`). Never the
 * `.git` check: the mini reads a copy of the laptop's database without the
 * laptop's checkouts, and the two hosts must key one part alike.
 */
export function opencodeKnownRepoTest(
  knownRepos: Iterable<string> | undefined,
  ledgerKeys: Iterable<string>,
): (path: string) => boolean {
  const known = new Set([...(knownRepos ?? []), ...ledgerKeys]);
  return (path) => known.has(path);
}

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
                           '$.path.cwd') AS cwd,
              json_extract(CASE WHEN json_valid(m.data) THEN m.data ELSE '{}' END,
                           '$.summary') AS summary,
              json_extract(CASE WHEN json_valid(m.data) THEN m.data ELSE '{}' END,
                           '$.mode') AS mode
         FROM message m CROSS JOIN part p ON p.message_id = m.id
        WHERE m.time_updated > ?
          AND (json_extract(CASE WHEN json_valid(p.data) THEN p.data ELSE '{}' END,
                            '$.tool') IN ('bash', 'task')
               OR (json_extract(CASE WHEN json_valid(p.data) THEN p.data ELSE '{}' END,
                                '$.type') = 'text'
                   AND json_extract(CASE WHEN json_valid(m.data) THEN m.data ELSE '{}' END,
                                    '$.role') = 'assistant'))
        ORDER BY p.id`;

/**
 * A session's bash calls that can carry a repo hint, in messages the windowed
 * read does NOT reach (v31): the head `composedRepo` reads hints from
 * (`PipelineScanState.priorText`), as the Claude side reads a file's head on
 * an append-resume read. `part` leads here, on its session index.
 */
const OPENCODE_PRIOR_HINTS_SQL = `SELECT p.id, p.data,
              json_extract(CASE WHEN json_valid(m.data) THEN m.data ELSE '{}' END,
                           '$.path.cwd') AS cwd
         FROM part p JOIN message m ON m.id = p.message_id
        WHERE p.session_id = ? AND m.time_updated <= ?
          AND json_extract(CASE WHEN json_valid(p.data) THEN p.data ELSE '{}' END, '$.tool') = 'bash'
        ORDER BY p.id`;

type SessionRow = OpencodeSessionRow;

/** A pipeline row: the v1 SQL's columns, or a v2-only part shaped like one. */
interface PipelineRow {
  id: string;
  session_id: string;
  data: string;
  cwd: string | null;
  summary: unknown;
  mode: unknown;
}

/** The v2-only parts `OPENCODE_PIPELINE_SQL` would select, in its row shape. */
function* v2PipelineRows(
  db: Database,
  schema: OpencodeSchema,
  filter: { since?: number; upTo?: number; sessionId?: string },
  wanted: (data: any, role: string) => boolean,
): Generator<PipelineRow> {
  for (const p of readV2OnlyParts(db, schema, filter)) {
    if (!wanted(p.data, p.role)) continue;
    yield {
      id: p.id,
      session_id: p.sessionId,
      data: JSON.stringify(p.data),
      cwd: typeof p.message?.path?.cwd === "string" ? p.message.path.cwd : null,
      summary: null,
      mode: null,
    };
  }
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

/**
 * A bash part's tool input as the extractor reads it: the command, and its
 * `workdir` (`state.input.workdir`, on 4,392 of 13,993 bash parts in the
 * laptop's database 2026-10-19) where it is absolute. The extractor reads it
 * as the shell's starting directory and compares it by repo
 * (`ShellReading.workdir`, v35), so a `gh pr view 310` run in another checkout
 * is a repo hint as `cd … && gh pr view 310` is, and a workdir in the cwd's
 * own repo is none — but still the directory a relative `cd` starts from.
 */
function bashInput(command: string, input: any): { command: string; workdir?: string } {
  const w = typeof input?.workdir === "string" ? input.workdir.replace(/\/+$/, "") : "";
  return w.startsWith("/") ? { command, workdir: w } : { command };
}

/** A message's cwd, else its session's directory; `/` is no cwd. */
function cwdOf(messageCwd: string | null | undefined, sessionDir: string | undefined): string | undefined {
  const raw = messageCwd && messageCwd !== "/" ? messageCwd : sessionDir;
  return raw && raw !== "/" ? raw : undefined;
}

/**
 * The child session a `task` part names: `metadata.sessionId` (v2's
 * `sessionID`, translated), else on v2 the `(sessionID: ses_…)` its "working in
 * the background" result carries — both present on every real v2 `subagent`
 * part read 2026-11-27. A call nested in an `execute` names none: its text is
 * the whole execute's output, which may name a sibling's child, and no probe
 * database holds a nested `subagent` to show the ids come in call order.
 */
function namedChild(data: any): string {
  const id = data?.state?.metadata?.sessionId;
  if (typeof id === "string" && id) return id;
  if (data?.v2 !== true || data?.nested === true || typeof data?.state?.output !== "string") return "";
  return /\(sessionID: (ses_[A-Za-z0-9]+)\)/.exec(data.state.output)?.[1] ?? "";
}

/**
 * The head of one session for `PipelineScanState.priorText`: its bash calls
 * the windowed read does not reach, as the JSONL lines of the assistant
 * entries `readOpencodePipeline` shapes them into, so `seedRepoHints` reads
 * them exactly as it reads a Claude file's head. A fork's copies are read
 * too: the head only ever feeds hints, never rows.
 */
function priorHintText(
  db: Database,
  schema: OpencodeSchema,
  sid: string,
  effectiveSince: number,
  v2EffectiveSince: number,
  byId: Map<string, SessionRow>,
): string {
  const lines: string[] = [];
  const rows = [
    ...((schema.v1 ? db.query(OPENCODE_PRIOR_HINTS_SQL).all(sid, effectiveSince) : []) as {
      id: string;
      data: string;
      cwd: string | null;
    }[]),
    ...v2PipelineRows(db, schema, { sessionId: sid, upTo: v2EffectiveSince }, (d) => d?.tool === "bash"),
  ];
  for (const r of rows) {
    let data: any;
    try {
      data = JSON.parse(r.data);
    } catch {
      continue;
    }
    const command = data?.state?.input?.command;
    const start = timestampMs(data?.state?.time?.start);
    if (typeof command !== "string" || !command || start === null) continue;
    const cwd = cwdOf(r.cwd, byId.get(sid)?.directory);
    lines.push(
      JSON.stringify({
        sessionId: sid,
        ...(cwd ? { cwd } : {}),
        type: "assistant",
        uuid: r.id,
        timestamp: iso(start),
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: r.id, name: "Bash", input: bashInput(command, data?.state?.input) }],
        },
      }),
    );
    // Results naming a PR (v38) or showing the branch before a one-name
    // move (v45). Keep just the first line for the latter, as on a full scan.
    const output = data?.state?.output;
    if (typeof output !== "string") continue;
    const created = output.includes("/pull/");
    if (!created && !/^(?:On branch |## |Switched to |Already on )/.test(output)) continue;
    lines.push(
      JSON.stringify({
        sessionId: sid,
        ...(cwd ? { cwd } : {}),
        type: "user",
        uuid: `${r.id}/result`,
        timestamp: iso(timestampMs(data?.state?.time?.end) ?? start),
        message: {
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: r.id,
            content: created ? output : output.split("\n", 1)[0],
            is_error: data.state.status !== "completed" || bashFailed(data.state),
          }],
        },
      }),
    );
  }
  return lines.join("\n");
}

/** The tool calls a child session made, as `ReviewerActivity`. */
function childActivity(db: Database, schema: OpencodeSchema, childId: string): ReviewerActivity {
  const acc: ReviewerActivity = { toolUses: 0, executing: 0 };
  const rows = [
    ...((schema.v1
      ? db
          .query(
            `SELECT data FROM part WHERE session_id = ?
                AND json_extract(CASE WHEN json_valid(data) THEN data ELSE '{}' END, '$.type') = 'tool'`,
          )
          .all(childId)
      : []) as { data: string }[]),
    ...v2PipelineRows(db, schema, { sessionId: childId }, (d) => d?.type === "tool"),
  ];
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
  opts: {
    host: string;
    sinceTimeUpdated?: number;
    /** As on `readOpencodeUsage`: the v2 tables' cursor, defaulting to `sinceTimeUpdated`. */
    v2SinceTimeUpdated?: number;
    isProjectRoot?: IsProjectRoot;
    repoKeyOf?: (repo: string) => string;
    /**
     * `ParseContext.isKnownRepo` (#267): the config's `repoPaths` checkouts
     * and the ledger's confirmation keys, as on a remote Claude root
     * (`knownRepoTest`), since the mini reads a copy of the laptop's database
     * and has no acme checkouts. Absent, nothing is known.
     */
    isKnownRepo?: (path: string) => boolean;
  },
): OpencodePipeline {
  const since = opts.sinceTimeUpdated ?? 0;
  const effectiveSince = since - OPENCODE_WATERMARK_OVERLAP_MS;
  const v2EffectiveSince = (opts.v2SinceTimeUpdated ?? since) - OPENCODE_WATERMARK_OVERLAP_MS;
  const ctx: ParseContext = {
    sourceFile: dbPath,
    isProjectRoot: opts.isProjectRoot ?? gitProjectRoot,
    ...(opts.repoKeyOf ? { repoKeyOf: opts.repoKeyOf } : {}),
    ...(opts.isKnownRepo ? { isKnownRepo: opts.isKnownRepo } : {}),
    opencode: true,
    fallbackProject: OPENCODE_UNATTRIBUTED_PROJECT,
    host: opts.host,
  };
  const out: OpencodePipeline = { events: [], runs: [], links: [] };
  const db = openOpencodeDb(dbPath);
  try {
    const schema = opencodeSchema(db);
    const sessions = readOpencodeSessions(db, schema);
    const byId = new Map(sessions.map((s) => [s.id, s]));
    // v1 rows, then the v2-only messages' parts (`opencode-v2.ts`) — the same
    // filter `OPENCODE_PIPELINE_SQL` applies, on the translated blobs.
    const rows: PipelineRow[] = [
      ...((schema.v1 ? db.query(OPENCODE_PIPELINE_SQL).all(effectiveSince) : []) as PipelineRow[]),
      ...v2PipelineRows(
        db,
        schema,
        { since: v2EffectiveSince },
        (d, role) => d?.tool === "bash" || d?.tool === "task" || (d?.type === "text" && role === "assistant"),
      ),
    ];
    // ONE SCAN STATE PER SESSION (v31), as the Claude side keeps one per
    // file: a composition reads the repo hints the session's earlier `gh pr`
    // calls left (`composedRepo`), and a state per part saw none — session
    // ses_ee8ed60a composed meadow-e2e-tests #372 twenty seconds after `gh pr
    // view 372 -R example-org/meadow-e2e-tests` and was keyed to its cwd,
    // meadow-console. The calls before the window are its head.
    const scans = new Map<string, PipelineScanState>();
    const scanOf = (sid: string): PipelineScanState => {
      let st = scans.get(sid);
      if (!st) {
        st = newPipelineScanState([], () => priorHintText(db, schema, sid, effectiveSince, v2EffectiveSince, byId));
        scans.set(sid, st);
      }
      return st;
    };
    const mark = (events: PipelineEvent[]) =>
      out.events.push(...events.map((e) => ({ ...e, provider: OPENCODE_PROVIDER })));
    // A call a gate plugin refused (markers v39): a part in `error` whose
    // `state.error` opens with the refusal (`hookRefusal`), shaped as the
    // errored tool_result Claude writes, so the extractor mints `hook-refused`
    // on the part id. Read when the part is: a part first read running is
    // re-read when its message's `time_updated` moves, and an errored part
    // whose error is anything else mints nothing and keeps counting.
    const refused = (r: PipelineRow, base: object, state: any, end: number) => {
      if (state?.status !== "error" || typeof state.error !== "string" || !state.error) return;
      mark(
        pipelineEventsFromEntry(
          {
            ...base,
            type: "user",
            uuid: `${r.id}/refused`,
            timestamp: iso(end),
            // The one opencode entry the extractor reads a refusal from (fix round 1 F1).
            opencodeRefusal: true,
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: r.id, content: state.error, is_error: true }],
            },
          },
          ctx,
          newPipelineScanState([], () => ""),
        ),
      );
    };
    // The v2 children another call already names (`metadata.sessionID`, or the
    // `(sessionID: ses_…)` its result text carries), per launching session:
    // the `parent_id` fallback never claims one of them (J7).
    const claimedBySession = new Map<string, Set<string>>();
    const claimedIn = (sid: string): Set<string> => {
      let set = claimedBySession.get(sid);
      if (!set) {
        set = new Set();
        for (const r of v2PipelineRows(db, schema, { sessionId: sid }, (d) => d?.tool === "task")) {
          try {
            const named = namedChild(JSON.parse(r.data));
            if (named) set.add(named);
          } catch {
            // a malformed blob names nothing
          }
        }
        claimedBySession.set(sid, set);
      }
      return set;
    };
    // A `task` part's child session: the one the call names, else (v2 only) the
    // launching session's only unclaimed child created while the call ran. An
    // errored call created none (a permission rejection still ends `error`).
    const childOf = (sid: string, data: any): string => {
      const named = namedChild(data);
      const state = data?.state ?? {};
      if (named || data?.v2 !== true || state.status === "error") return named;
      const start = timestampMs(state?.time?.start);
      const end = timestampMs(state?.time?.end);
      if (start === null || end === null) return "";
      const claimed = claimedIn(sid);
      const kids = sessions.filter(
        (s) =>
          s.parent_id === sid &&
          !claimed.has(s.id) &&
          typeof s.time_created === "number" &&
          s.time_created >= start &&
          s.time_created <= end,
      );
      return kids.length === 1 ? kids[0]!.id : "";
    };
    // A reviewer launch's link and, once its report is in, its run.
    const v2Runs = new Set<string>();
    const review = (r: PipelineRow, data: any, subagentType: string, input: any, root: string, end: number) => {
      const state = data?.state ?? {};
      const child = childOf(r.session_id, data);
      if (!child) return;
      out.links.push({
        toolUseId: r.id,
        agentId: child,
        agentType: subagentType,
        ...(typeof input.description === "string" ? { description: input.description } : {}),
      });
      // A v2 subagent runs in the background: its call returns at once and the
      // report arrives later as a `synthetic` message, which is when the run
      // happened (J5) — the call's own end is ~300 ms after the launch.
      const v2 = data.v2 === true ? v2SubagentReport(db, schema, r.session_id, child, hasClosingVerdict) : null;
      const report = data.v2 === true ? v2?.text : state.output;
      if (state.status !== "completed" || typeof report !== "string") return;
      // One run per v2 child per read: every launch naming it shares one report.
      if (v2 && v2Runs.has(child)) return;
      const run = reviewRunFromEntry(
        {
          type: "assistant",
          isSidechain: true,
          attributionAgent: subagentType,
          agentId: child,
          sessionId: root,
          timestamp: iso(v2 ? v2.timeCreated : end),
          message: { role: "assistant", content: [{ type: "text", text: report }] },
        },
        ctx,
        dbPath,
        true,
        () => childActivity(db, schema, child),
        // Known, not unknown: the child of a ROOT session's `task` part was
        // launched by the main session (no parent agent), and it is a
        // subagent, never a Claude fork, so `is_fork` stores 0.
        { parentAgentId: null, isFork: false },
      );
      if (!run) return;
      out.runs.push(run);
      if (v2) v2Runs.add(child);
    };
    for (const r of rows) {
      // Main sessions only — see the header.
      const root = rootOf(r.session_id, byId);
      if (root !== r.session_id) continue;
      // A compaction summary (`summary: true`, `mode: "compaction"`) restates
      // the session; read as prose it would mint its lines a second time.
      // Claude's `isCompactSummary` is never prose either.
      if (r.summary === 1 || r.summary === true || r.mode === "compaction") continue;
      let data: any;
      try {
        data = JSON.parse(r.data);
      } catch {
        continue;
      }
      const created = byId.get(r.session_id)?.time_created;
      const cwd = cwdOf(r.cwd, byId.get(r.session_id)?.directory);
      const base = { sessionId: root, ...(cwd ? { cwd } : {}) };
      const scan = scanOf(root);

      // THE MAIN SESSION'S PROSE (v31): an assistant `text` part, read as the
      // assistant entry a Claude transcript holds for the same reply, so gate,
      // verify, class-check, rebuild-check and ceremony lines mint from
      // opencode too. Keyed on the part id: opencode updates a streaming part
      // in place, so a re-read re-offers the same rows. Only a FINISHED part
      // (`time.end` set) is read, so a half-streamed line never mints; a
      // fork's copy is skipped on `time.start` as a tool part is. Reasoning
      // parts are another `type` and never read.
      if (data.type === "text") {
        const text = typeof data.text === "string" ? data.text : "";
        const end = timestampMs(data?.time?.end);
        if (!text.trim() || end === null || data.synthetic === true) continue;
        const begun = timestampMs(data?.time?.start) ?? end;
        if (typeof created === "number" && begun < created) continue;
        mark(
          pipelineEventsFromEntry(
            {
              ...base,
              type: "assistant",
              uuid: r.id,
              timestamp: iso(end),
              message: { role: "assistant", content: [{ type: "text", text }] },
            },
            ctx,
            scan,
          ),
        );
        continue;
      }

      const state = data?.state ?? {};
      const start = timestampMs(state?.time?.start);
      if (start === null) continue;
      // A fork's copy — see the header: its hints only.
      const copied = typeof created === "number" && start < created;
      if (copied && data.tool !== "bash") continue;
      const end = timestampMs(state?.time?.end) ?? start;

      if (data.tool === "bash") {
        const command = state?.input?.command;
        if (typeof command !== "string" || !command) continue;
        const call = {
          ...base,
          type: "assistant",
          uuid: r.id,
          timestamp: iso(start),
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: r.id, name: "Bash", input: bashInput(command, state?.input) }],
          },
        };
        // The result half, only once the call finished — a running part has
        // no result yet, and the next pass re-reads it when it does.
        const finished = state.status === "completed" || state.status === "error";
        const result = {
          ...base,
          type: "user",
          uuid: `${r.id}/result`,
          timestamp: iso(end),
          // A completed part's numeric exit, so a non-zero one reads as "ran"
          // (a `branch-rename` result, v41 fix round 1 F1); a killed part
          // (`KILLED_TRAILER`) and a part in `error` carry none.
          ...(state.status === "completed" &&
          typeof state?.metadata?.exit === "number" &&
          !(typeof state.output === "string" && KILLED_TRAILER.test(state.output))
            ? { opencodeExit: state.metadata.exit }
            : {}),
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: r.id,
                content: typeof state.output === "string" ? state.output : "",
                is_error: bashFailed(state),
              },
            ],
          },
        };
        if (copied) {
          // The result too (markers v38): a copied `gh pr create` names its PR there.
          repoHintsFromEntry(call, ctx, scan);
          if (finished) repoHintsFromEntry(result, ctx, scan);
          continue;
        }
        mark(pipelineEventsFromEntry(call, ctx, scan));
        if (!finished) continue;
        // DECLARED GAP: a nested call's refusal is not read. 2.4.2 stores a
        // nested call as `{tool, status, input}` with no error text, and the
        // execute's output is the script's, so a denial in it names no one
        // call. A nested merge the plugin refused keeps its gate (pinned in
        // test/hook-refused-v39.test.ts, "declared gap").
        if (data.nested !== true) refused(r, base, state, end);
        // A call nested in an `execute` mints no merge result: its status and
        // text are the execute's (see `v2ExecuteCalls`), so a failed merge can
        // read as a success. Its merge stays unconfirmed until the
        // `merge_confirm` refresh finds it in the repo's history.
        if (data.nested === true) repoHintsFromEntry(result, ctx, scan);
        else mark(pipelineEventsFromEntry(result, ctx, scan));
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
      refused(r, base, state, end);
      if (!launch.some((e) => e.kind === "review-launch")) continue;
      review(r, data, subagentType, input, root, end);
    }

    // A LATE V2 REPORT (fix round 1, J4). The launching part's message stops
    // updating when its turn ends, so a report landing past launch + the
    // overlap is read only here: the report row is the trigger, and its
    // launch is found in the whole session. A run the main loop minted is not
    // minted twice; a re-read re-offers the same row, and `upsertReviewRun`
    // writes nothing for an unchanged timestamp. Each session's `task` rows
    // are walked once for all its reported children (fix round 2 batch 2),
    // the first reviewer launch per child winning; runs are minted in the
    // pairs' (session, child) order.
    const reported = new Map<string, string[]>();
    for (const { sessionId: sid, childId } of v2SubagentReportsSince(db, schema, v2EffectiveSince)) {
      const list = reported.get(sid);
      if (list) list.push(childId);
      else reported.set(sid, [childId]);
    }
    for (const [sid, children] of reported) {
      if (rootOf(sid, byId) !== sid) continue;
      const pending = new Set(children.filter((c) => !v2Runs.has(c)));
      if (pending.size === 0) continue;
      const created = byId.get(sid)?.time_created;
      const launches = new Map<string, { r: PipelineRow; data: any; subagentType: string; input: any; end: number }>();
      for (const r of v2PipelineRows(db, schema, { sessionId: sid }, (d) => d?.tool === "task")) {
        let data: any;
        try {
          data = JSON.parse(r.data);
        } catch {
          continue;
        }
        const state = data?.state ?? {};
        const start = timestampMs(state?.time?.start);
        if (start === null || (typeof created === "number" && start < created)) continue;
        const input = state?.input ?? {};
        const subagentType = typeof input.subagent_type === "string" ? input.subagent_type : "";
        if (!subagentType) continue;
        const child = childOf(r.session_id, data);
        if (!pending.has(child) || launches.has(child)) continue;
        // Classified as the main loop does; its events were minted when the
        // launch was read, so a throwaway scan state keeps the session's clean.
        const launch = pipelineEventsFromEntry(
          {
            sessionId: sid,
            type: "assistant",
            uuid: r.id,
            timestamp: iso(start),
            message: {
              role: "assistant",
              content: [
                { type: "tool_use", id: r.id, name: "Task", input: { subagent_type: subagentType, prompt: input.prompt } },
              ],
            },
          },
          ctx,
          newPipelineScanState([], () => ""),
        );
        if (!launch.some((e) => e.kind === "review-launch")) continue;
        launches.set(child, { r, data, subagentType, input, end: timestampMs(state?.time?.end) ?? start });
        if (launches.size === pending.size) break;
      }
      for (const childId of children) {
        const l = launches.get(childId);
        if (l) review(l.r, l.data, l.subagentType, l.input, sid, l.end);
      }
    }
  } finally {
    db.close();
  }
  return out;
}
