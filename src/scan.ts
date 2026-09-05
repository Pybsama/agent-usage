// Recursive incremental scanner over `~/.claude/projects/**/*.jsonl`.
//
// Holds the de-duplicated per-message rows (latest occurrence per
// (message.id, requestId) wins — see scanFile) plus a per-file
// offset/size/mtime cursor so re-scans only read appended bytes. If a file
// shrank below its stored offset or its mtime regressed (rsync writes via
// temp+rename), the file is re-read from 0 — the dedup makes that idempotent.

import {
  readFileSync,
  statSync,
  readdirSync,
  openSync,
  readSync,
  closeSync,
} from "node:fs";
import {
  agentCompletionFromEntry,
  agentLinksFromEntry,
  agentTypeFromEntry,
  firstUserTextFromEntry,
  isSubagentTranscript,
  isUserTurnBoundary,
  mcpServersFromEntry,
  messageTextsFromEntry,
  parseEntry,
  rowFromEntry,
  skillInvocationsFromEntry,
  type AgentLink,
  type AgentTypeRecord,
  type MessageTag,
  type MessageTextRecord,
  type SessionMeta,
  type UsageRow,
} from "./parse";
import {
  isReviewerTranscriptHead,
  newPipelineScanState,
  pipelineEventsFromEntry,
  reviewRunFromEntry,
  type PipelineEvent,
  type ReviewRun,
} from "./pipeline-markers";
import {
  gitProjectRoot,
  remoteProjectRoot,
  stripWorktree,
  type IsProjectRoot,
} from "./project";

/**
 * A transcript root to scan, with the machine it belongs to. Plain strings are
 * still accepted by `scan` (the older single-host path): they get the store's
 * default host and the default `.git` project-root detection.
 */
export interface RootConfig {
  /** Directory to scan recursively for `*.jsonl`. */
  dir: string;
  /** Host label to attribute every row under this root to. */
  host?: string;
  /**
   * When true this is a rsync'd copy of ANOTHER machine's tree: its `cwd`s
   * reference the remote filesystem, so the `.git` project-root check can't
   * resolve them. Project roots are instead derived from the data itself — see
   * `remoteProjectRoot` — via a cheap pre-pass that collects each transcript
   * file's session start cwd.
   */
  remote?: boolean;
}

export interface FileCursor {
  /** Byte offset up to which complete lines have been persisted. */
  offset: number;
  size: number;
  mtimeMs: number;
  /**
   * Skill spans still open at `offset`. A skill turn routinely spans several
   * incremental scans (the serve ingest ticks every minute), so the open-span
   * set must survive with the cursor or every span would silently end at the
   * first scan boundary. Empty/absent when no span is open.
   */
  openSkills?: string[];
}

/**
 * Pluggable per-file cursor storage. The default is in-memory (a Map); the
 * SQLite store (src/store.ts) implements this so incremental ingest survives a
 * process restart.
 */
export interface CursorStore {
  get(file: string): FileCursor | undefined;
  set(file: string, cursor: FileCursor): void;
}

/**
 * Pluggable per-message row sink. `upsert` MUST apply latest-occurrence-by-
 * timestamp-wins dedup keyed on `row.dedupKey`; `count` returns the number of
 * distinct rows persisted. The default is in-memory; the SQLite store persists.
 */
export interface RowStore {
  upsert(row: UsageRow): void;
  count(): number;
}

/**
 * Pluggable sink for agent-link halves (see `AgentLink`). `upsertLink` MUST
 * merge the launch (agentType) and result (agentId) halves per `toolUseId`,
 * never letting one half erase the other — the two arrive on different lines,
 * possibly in different scan increments. The default is in-memory; the SQLite
 * store persists.
 */
export interface AgentLinkStore {
  upsertLink(link: AgentLink): void;
}

/**
 * Pluggable sink for what an agent says about ITSELF (`AgentTypeRecord`): its
 * type, from its own transcript, and the instant it returned, from its parent's.
 *
 * First observation of each FIELD wins and never erases the other — the two
 * arrive from different files, in either order — so `upsertAgentType` is a
 * per-field insert-if-absent merge, like `upsertLink` is for the link halves.
 * The default is in-memory; the SQLite store persists.
 */
export interface AgentTypeStore {
  upsertAgentType(rec: AgentTypeRecord): void;
}

/**
 * Pluggable sink for message tags (skill spans / MCP calls). Tags are
 * immutable facts, so `upsertTag` only needs insert-if-absent semantics.
 * The default is in-memory; the SQLite store persists.
 */
export interface TagStore {
  upsertTag(tag: MessageTag): void;
}

/**
 * Pluggable sink for per-session titles harvested from transcript prose. Like
 * tags these are immutable facts, so `upsertSessionMeta` only needs insert-if-
 * absent semantics (first prose line per session wins). The default is
 * in-memory; the SQLite store persists.
 */
export interface SessionMetaStore {
  upsertSessionMeta(meta: SessionMeta): void;
}

/**
 * Pluggable sink for searchable text (`MessageTextRecord`). Keyed on
 * (uuid, kind), and FIRST-SEEN WINS — `upsertText` must be insert-if-absent,
 * never an overwrite. Two independent reasons, both routine rather than
 * theoretical:
 *
 * 1. The scanner re-reads a file from byte 0 whenever it shrank or its mtime
 *    regressed (the rsync temp+rename case, see the header note), so every entry
 *    in it is re-offered. Like every other sink here, this one has to be
 *    idempotent under that.
 * 2. Resumed and forked sessions REPLAY earlier uuids into a new file. Measured
 *    2026-08-04: 38,877 of 849,950 entries with a uuid (4.6%) repeat one already
 *    seen, and 34,326 of those repeats carry a DIFFERENT session id. The first
 *    file to carry a uuid is the one that owns it; a later replay must not move
 *    the row to the resumed session, which would make the row's session_id
 *    disagree with the transcript a reader is sent to.
 */
export interface TextStore {
  upsertText(rec: MessageTextRecord): void;
}

/**
 * Pluggable sink for shipping-pipeline marker events (`PipelineEvent`). Keyed on
 * (uuid, kind, toolUseId, seq) and INSERT-IF-ABSENT, for the reason every sink
 * here is idempotent — a file that shrank or whose mtime regressed is re-read
 * from byte 0 and re-offers every marker in it. All four key parts are load
 * bearing: one entry routinely carries several tool_use blocks (two merges in
 * one turn) AND several same-kind prose markers (a closing summary restating the
 * gate lines for two PRs), and neither may collapse to one row.
 */
export interface PipelineEventStore {
  upsertPipelineEvent(event: PipelineEvent): void;
}

/**
 * Pluggable sink for reviewer verdicts (`ReviewRun`). Keyed on the AGENT id,
 * with LATEST-TIMESTAMP-WINS: a forward-only scanner cannot know which prose
 * entry of a review is the closing one, so every verdict-shaped entry writes and
 * a later one overwrites. Same policy as the row store's dedup, and for the same
 * reason (the last statement of a fact is the complete one) — not the
 * per-field merge `AgentTypeStore` uses, whose fields are each first-observed
 * facts about a whole life. The default is in-memory; the SQLite store persists.
 */
export interface ReviewRunStore {
  upsertReviewRun(run: ReviewRun): void;
}

export interface ScannerOptions {
  /** Predicate for project-root detection; defaults to a `.git` check. */
  isProjectRoot?: IsProjectRoot;
  /** Cursor backend; defaults to in-memory (does not survive restarts). */
  cursors?: CursorStore;
  /** Row backend; defaults to in-memory. */
  rows?: RowStore;
  /** Agent-link backend; defaults to in-memory. */
  links?: AgentLinkStore;
  /** Self-declared agent-type backend; defaults to in-memory. */
  agentTypes?: AgentTypeStore;
  /** Message-tag backend; defaults to in-memory. */
  tags?: TagStore;
  /** Session-title backend; defaults to in-memory. */
  sessionMeta?: SessionMetaStore;
  /** Searchable-text backend; defaults to in-memory. */
  text?: TextStore;
  /** Pipeline marker-event backend; defaults to in-memory. */
  pipelineEvents?: PipelineEventStore;
  /** Reviewer-verdict backend; defaults to in-memory. */
  reviewRuns?: ReviewRunStore;
}

const NEWLINE = 0x0a;

/**
 * The first line of an already-read transcript, WHOLE.
 *
 * It used to be cut at 256 KB, and the cut was the bug: the line is JSON, and a
 * JSON object cut anywhere does not parse — so a first line past the cap made
 * `isReviewerTranscriptHead` return false and silently dropped the reviewer,
 * which is the direction this ledger must never be wrong in. The headroom was
 * 9%, not the "far past every one" the comment claimed: the largest real first
 * line in the corpus is 239,790 bytes, and a launch prompt that pastes a diff
 * is exactly the brief a reviewer gets.
 *
 * The bound belongs on the decoded STRING instead, and it is already there:
 * `isReviewLaunchPrompt` reads `REVIEW_PROMPT_HEAD` characters of the prompt.
 * The whole file is in `buf` regardless, so this costs one parse of one line per
 * changed subagent transcript.
 */
function headLineOf(buf: Buffer): string {
  const end = buf.indexOf(NEWLINE);
  return buf.subarray(0, end < 0 ? buf.length : end).toString("utf8");
}

/** In-memory cursor backend (default) — the behavior before cursor persistence. */
class MapCursorStore implements CursorStore {
  constructor(private readonly map: Map<string, FileCursor>) {}
  get(file: string) {
    return this.map.get(file);
  }
  set(file: string, cursor: FileCursor) {
    this.map.set(file, cursor);
  }
}

/** In-memory row backend (default), with latest-occurrence-wins dedup. */
class MapRowStore implements RowStore {
  constructor(private readonly map: Map<string, UsageRow>) {}
  upsert(row: UsageRow) {
    // Keep the LATEST occurrence per (message.id, requestId). Streaming writes
    // the same pair several times with growing usage; the final (latest-
    // timestamp) write carries the complete usage, and that is what ccusage
    // counts. Comparing by timestamp (not scan order) keeps this deterministic
    // and idempotent across incremental rescans-from-0.
    const existing = this.map.get(row.dedupKey);
    if (!existing || row.timestamp >= existing.timestamp) {
      this.map.set(row.dedupKey, row);
    }
  }
  count() {
    return this.map.size;
  }
}

/**
 * In-memory link backend (default): merge halves per toolUseId.
 *
 * FIELD FOR FIELD with `SqliteStore.upsertLink`'s COALESCE merge, and the list
 * has to be kept complete: this rebuilds the record rather than spreading it,
 * so a column added to the row but not to this literal is silently DROPPED on
 * the in-memory path — the direction matters as much as the presence. `link.x
 * ?? existing?.x` keeps a value the LAUNCH half wrote when the RESULT half
 * arrives later carrying nothing (the two halves land in either order, and half
 * of them carry only an agentId); the inverse would let the second write null
 * the first one's label.
 */
class MapLinkStore implements AgentLinkStore {
  constructor(private readonly map: Map<string, AgentLink>) {}
  upsertLink(link: AgentLink) {
    const existing = this.map.get(link.toolUseId);
    this.map.set(link.toolUseId, {
      toolUseId: link.toolUseId,
      agentType: link.agentType ?? existing?.agentType,
      agentId: link.agentId ?? existing?.agentId,
      skill: link.skill ?? existing?.skill,
      description: link.description ?? existing?.description,
    });
  }
}

/**
 * In-memory agent-type backend (default), matching the SQLite upsert field for
 * field: the TYPE is first-write-wins (an agent is one type for its whole
 * life), the FINISH is greatest-wins (a notified agent can be resumed, so the
 * latest terminal instant is the one worth comparing against its last row —
 * see `upsertAgentTypeStmt` in store.ts).
 */
class MapAgentTypeStore implements AgentTypeStore {
  constructor(private readonly map: Map<string, AgentTypeRecord>) {}
  upsertAgentType(rec: AgentTypeRecord) {
    const existing = this.map.get(rec.agentId);
    const prevFinish = existing?.finishedAt;
    const nextFinish =
      prevFinish && rec.finishedAt
        ? prevFinish > rec.finishedAt
          ? prevFinish
          : rec.finishedAt
        : (rec.finishedAt ?? prevFinish);
    this.map.set(rec.agentId, {
      agentId: rec.agentId,
      agentType: existing?.agentType ?? rec.agentType,
      finishedAt: nextFinish,
    });
  }
}

/** In-memory tag backend (default): insert-if-absent per composite key. */
class MapTagStore implements TagStore {
  constructor(private readonly map: Map<string, MessageTag>) {}
  upsertTag(tag: MessageTag) {
    const key = `${tag.messageId} ${tag.requestId ?? ""} ${tag.kind} ${tag.name}`;
    if (!this.map.has(key)) this.map.set(key, tag);
  }
}

/** In-memory session-title backend (default): first write per session wins. */
class MapSessionMetaStore implements SessionMetaStore {
  constructor(private readonly map: Map<string, SessionMeta>) {}
  upsertSessionMeta(meta: SessionMeta) {
    if (!this.map.has(meta.sessionId)) this.map.set(meta.sessionId, meta);
  }
}

/** In-memory text backend (default): insert-if-absent per (uuid, kind). */
class MapTextStore implements TextStore {
  constructor(private readonly map: Map<string, MessageTextRecord>) {}
  upsertText(rec: MessageTextRecord) {
    const key = `${rec.uuid} ${rec.kind}`;
    if (!this.map.has(key)) this.map.set(key, rec);
  }
}

/**
 * In-memory pipeline-event backend (default): insert-if-absent per
 * (uuid, kind, toolUseId, seq), matching the SQLite side's
 * ON CONFLICT ... DO NOTHING field for field.
 */
class MapPipelineEventStore implements PipelineEventStore {
  constructor(private readonly map: Map<string, PipelineEvent>) {}
  upsertPipelineEvent(event: PipelineEvent) {
    const key = `${event.uuid} ${event.kind} ${event.toolUseId} ${event.seq}`;
    if (!this.map.has(key)) this.map.set(key, event);
  }
}

/**
 * In-memory review-run backend (default): latest-timestamp-wins per agent id.
 *
 * FIELD FOR FIELD with `SqliteStore.upsertReviewRun`, including the comparison:
 * `>` and not `>=`, so re-offering the same entry (every rescan from 0 does) is
 * a no-op rather than a rewrite, and a tie resolves to the first observation on
 * both sides. The record is replaced WHOLE — unlike the link and agent-type
 * stores' per-field merges — because every field comes from the same prose
 * entry and a later verdict supersedes an earlier one as a unit.
 */
class MapReviewRunStore implements ReviewRunStore {
  constructor(private readonly map: Map<string, ReviewRun>) {}
  upsertReviewRun(run: ReviewRun) {
    const existing = this.map.get(run.agentId);
    if (!existing || run.timestamp > existing.timestamp) this.map.set(run.agentId, run);
  }
}

export class UsageScanner {
  /**
   * dedupKey -> row for the default in-memory backend. When a `rows` store is
   * injected (e.g. SQLite), rows go there and this Map stays empty.
   */
  readonly rows = new Map<string, UsageRow>();
  /** toolUseId -> merged agent link for the default in-memory backend. */
  readonly agentLinks = new Map<string, AgentLink>();
  /** agentId -> self-declared type + finish instant, for the in-memory backend. */
  readonly agentTypes = new Map<string, AgentTypeRecord>();
  /** Composite-keyed message tags for the default in-memory backend. */
  readonly messageTags = new Map<string, MessageTag>();
  /** sessionId -> harvested title for the default in-memory backend. */
  readonly sessionMeta = new Map<string, SessionMeta>();
  /** `<uuid> <kind>` -> searchable text for the default in-memory backend. */
  readonly messageText = new Map<string, MessageTextRecord>();
  /** `<uuid> <kind> <toolUseId> <seq>` -> pipeline marker event, in-memory. */
  readonly pipelineEvents = new Map<string, PipelineEvent>();
  /** agentId -> reviewer verdict for the default in-memory backend. */
  readonly reviewRuns = new Map<string, ReviewRun>();
  /**
   * file -> cursor for the default in-memory backend. Public like its eight
   * siblings so the differential test can compare this sink too: a scan's
   * cursors are the one output that message-id dedup MASKS — drop the `cursors`
   * sink from `makeScanner` and every row/link/tag still lands, because the
   * re-read is idempotent. Only reading the cursors back catches it.
   */
  readonly cursors = new Map<string, FileCursor>();
  /**
   * Wall-clock ms this scanner spent in the remote cwd PRE-PASS, summed over
   * every root — `collectStartCwds` in `scan` below AND the `remoteProjectRoot`
   * that consumes its result, which the timer wraps together because the two are
   * one step: the set is built to be turned straight into the predicate.
   *
   * Public because the serve tick exports it (`claudeusage_tick_stage_seconds`,
   * `stage="prepass"`): a scanner is rebuilt every tick (`makeScanner(store)`),
   * so the only way this number leaves the object is for someone to read it
   * before dropping it. `runIngest` does, and hands it to its caller through
   * `IngestSources.onPrepassMs` — NOT on `IngestCounts`, which is the rows a
   * pass wrote.
   *
   * FRACTIONAL MILLISECONDS, from `performance.now()` rather than `Date.now()`,
   * so that "0 means the pre-pass was not reached" is true rather than nearly
   * true: at whole-ms resolution a root of about twenty directories that DID run
   * reads 0 as often as not (a 40-directory root reads 1), and a reading that
   * can be either of two things is not a reading. It stays 0 on a tick where no
   * remote root moved, which is the common case — the pre-pass sits behind the
   * `needsRead` gate below.
   */
  prepassMs = 0;
  private readonly cursorStore: CursorStore;
  private readonly rowStore: RowStore;
  private readonly linkStore: AgentLinkStore;
  private readonly agentTypeStore: AgentTypeStore;
  private readonly tagStore: TagStore;
  private readonly sessionMetaStore: SessionMetaStore;
  private readonly textStore: TextStore;
  private readonly pipelineEventStore: PipelineEventStore;
  private readonly reviewRunStore: ReviewRunStore;
  private readonly isProjectRoot: IsProjectRoot;

  constructor(opts: ScannerOptions = {}) {
    this.isProjectRoot = opts.isProjectRoot ?? gitProjectRoot;
    this.cursorStore = opts.cursors ?? new MapCursorStore(this.cursors);
    this.rowStore = opts.rows ?? new MapRowStore(this.rows);
    this.linkStore = opts.links ?? new MapLinkStore(this.agentLinks);
    this.agentTypeStore =
      opts.agentTypes ?? new MapAgentTypeStore(this.agentTypes);
    this.tagStore = opts.tags ?? new MapTagStore(this.messageTags);
    this.sessionMetaStore =
      opts.sessionMeta ?? new MapSessionMetaStore(this.sessionMeta);
    this.textStore = opts.text ?? new MapTextStore(this.messageText);
    this.pipelineEventStore =
      opts.pipelineEvents ?? new MapPipelineEventStore(this.pipelineEvents);
    this.reviewRunStore = opts.reviewRuns ?? new MapReviewRunStore(this.reviewRuns);
  }

  /**
   * Recursively scan every `*.jsonl` under each root. Roots may be bare
   * directory strings (default host + `.git` detection, the single-host path)
   * or `RootConfig`s that pin a per-root host label and, for rsync'd remote
   * trees, switch project-root detection to the data-derived heuristic.
   */
  scan(roots: Array<string | RootConfig>): void {
    for (const r of roots) {
      const cfg: RootConfig = typeof r === "string" ? { dir: r } : r;
      const files = [...walkJsonl(cfg.dir)];
      let isProjectRoot = this.isProjectRoot;
      if (cfg.remote) {
        // The cwd pre-pass reads the whole tree, so skip it (and the root
        // entirely — no file can yield rows) when every cursor is current.
        if (!files.some((f) => this.needsRead(f))) continue;
        const prepassStart = performance.now();
        isProjectRoot = remoteProjectRoot(collectStartCwds(cfg.dir));
        this.prepassMs += performance.now() - prepassStart;
      }
      for (const file of files) {
        this.scanFile(file, cfg.dir, isProjectRoot, cfg.host);
      }
    }
  }

  /** Whether a file has bytes the cursor hasn't persisted yet. */
  private needsRead(file: string): boolean {
    let st;
    try {
      st = statSync(file);
    } catch {
      return false;
    }
    const prev = this.cursorStore.get(file);
    return !prev || st.size !== prev.size || st.mtimeMs !== prev.mtimeMs;
  }

  /** Number of billable rows collected so far (post-dedup). */
  get rowCount(): number {
    return this.rowStore.count();
  }

  private scanFile(
    file: string,
    root: string,
    isProjectRoot: IsProjectRoot,
    host: string | undefined,
  ): void {
    let st;
    try {
      st = statSync(file);
    } catch {
      return; // vanished between walk and stat
    }
    const size = st.size;
    const mtimeMs = st.mtimeMs;

    const prev = this.cursorStore.get(file);
    let start = 0;
    if (prev) {
      if (size < prev.offset || mtimeMs < prev.mtimeMs) {
        start = 0; // shrank or replaced -> full rescan
      } else if (size === prev.size && mtimeMs === prev.mtimeMs) {
        return; // unchanged -> nothing to do
      } else {
        start = prev.offset; // appended -> read the new tail
      }
    }

    let buf: Buffer;
    try {
      buf = readFileSync(file);
    } catch {
      return;
    }

    const fallbackProject = projectDirName(file, root);
    const ctx = {
      sourceFile: file,
      isProjectRoot,
      fallbackProject,
      host,
    };

    // Persist the offset only up to the last complete line (last newline), but
    // still process a trailing newline-less final line for counting now.
    let lastNewline = -1;
    for (let i = buf.length - 1; i >= start; i--) {
      if (buf[i] === NEWLINE) {
        lastNewline = i;
        break;
      }
    }
    const persistOffset = lastNewline >= start ? lastNewline + 1 : start;

    // Whether this file's prose may enter the SEARCH corpus at all. Subagent
    // transcripts are excluded WHOLESALE here, at file level, before a single
    // line is looked at — see `isSubagentTranscript` for the two rules and the
    // corpus counts that make both necessary. Every other sink still reads the
    // file: a subagent's usage rows, links and types are exactly as billable and
    // as interesting as anyone's, it is only its CHATTER that must not surface
    // when the user searches their own prompts.
    const subagentFile = isSubagentTranscript(file);
    const searchable = !subagentFile;

    // Was this subagent LAUNCHED as a reviewer? Read from the transcript's own
    // first line — the launch prompt verbatim — and not from the increment being
    // scanned, because a resumed read never sees it again. See
    // `isReviewerTranscriptHead`; the whole file is already in `buf`, so this
    // costs one JSON.parse of one line per changed subagent transcript.
    const launchedAsReviewer = subagentFile && isReviewerTranscriptHead(headLineOf(buf));

    // The pipeline extractors split on the SAME file-level line, in opposite
    // directions. Marker events are a MAIN-transcript fact — the session that
    // merged, stated a gate, launched a reviewer — while a reviewer's verdict
    // exists only inside the subagent's own transcript, which no other sink here
    // reads for its prose. So one predicate feeds both, negated for one of them.
    //
    // `pipeline` is per-READ state, not per-file-forever: see `PipelineScanState`
    // for what it holds (the ids of merge commands seen earlier in this read,
    // which is the only way their tool_result half can be recognised) and for
    // the bound that carries — a whole-file read never loses a pairing, an
    // increment that lands between the command and its result does.
    const pipeline = newPipelineScanState();

    // Skill spans open at the resume point. A rescan-from-0 starts empty; an
    // append-resume restores the set saved with the cursor, so a turn that
    // spans several incremental scans keeps tagging. Insertion order is kept
    // (a JS Set) so "the innermost open skill" is simply the last one.
    const openSkills = new Set<string>(start > 0 ? (prev?.openSkills ?? []) : []);

    // Sessions whose title we've already harvested this file — first prose line
    // per session wins, so once seen we stop probing every subsequent line.
    const seenSessions = new Set<string>();

    // Agents whose self-declared type we've already forwarded from this read.
    // `attributionAgent` repeats on EVERY assistant line, so without this a
    // 200-line agent transcript means 200 identical writes to the sink; one per
    // agent per read is the whole cost. (Across reads the sink's own
    // insert-if-absent is what keeps it idempotent.)
    const seenAgentTypes = new Set<string>();

    const text = buf.subarray(start).toString("utf8");
    for (const line of text.split("\n")) {
      if (!line) continue;
      // Parse the JSON once and feed every extractor: the usage row, the
      // agent-link halves, skill-span boundaries, and MCP calls.
      const entry = parseEntry(line);
      if (!entry) continue;

      // A real user turn closes all open spans; the same entry may then open
      // new ones (a typed slash command is both boundary and invocation).
      if (isUserTurnBoundary(entry)) openSkills.clear();
      for (const skill of skillInvocationsFromEntry(entry)) openSkills.add(skill);

      // Harvest the session title from the first prose user line we see for a
      // session in this file. The store's INSERT OR IGNORE keeps the earliest
      // across scans, so an append-resume that never re-reads the head is fine.
      const title = firstUserTextFromEntry(entry);
      if (title) {
        const e = entry as { sessionId?: unknown; timestamp?: unknown };
        const sid = typeof e.sessionId === "string" ? e.sessionId : null;
        if (sid && !seenSessions.has(sid)) {
          this.sessionMetaStore.upsertSessionMeta({
            sessionId: sid,
            title,
            createdAt: typeof e.timestamp === "string" ? e.timestamp : "",
          });
          seenSessions.add(sid);
        }
      }

      // The searchable text this entry carries (typed prompt, model prose, the
      // paths and commands its tool calls named). Independent of `row` like the
      // extractors above: most searchable entries carry no usage at all, and a
      // billable one routinely carries no prose.
      if (searchable) {
        for (const rec of messageTextsFromEntry(entry, ctx)) {
          this.textStore.upsertText(rec);
        }
      }

      // The two pipeline sinks. Both are cheap to reach and expensive to enter:
      // the extractors gate on entry type and block type before any phrase regex
      // touches content that can be megabytes (see `MAX_MARKER_TEXT_LEN`).
      if (subagentFile) {
        const run = reviewRunFromEntry(entry, ctx, file, launchedAsReviewer);
        if (run) this.reviewRunStore.upsertReviewRun(run);
      } else {
        for (const event of pipelineEventsFromEntry(entry, ctx, pipeline)) {
          this.pipelineEventStore.upsertPipelineEvent(event);
        }
      }

      // The subagent's own claim about its type — available from its FIRST
      // assistant line, long before the parent writes the result half that
      // `agentLinksFromEntry` needs. Extracted independently of `row` because
      // the two answer different questions and a type is worth having even for
      // a line the usage parser rejects.
      const declared = agentTypeFromEntry(entry, file);
      if (declared && !seenAgentTypes.has(declared.agentId)) {
        this.agentTypeStore.upsertAgentType(declared);
        seenAgentTypes.add(declared.agentId);
      }
      // ...and, from the PARENT side, the instant an agent returned. Not
      // deduped: at most a handful per file, each a no-op write after the first.
      const done = agentCompletionFromEntry(entry);
      if (done) this.agentTypeStore.upsertAgentType(done);

      const row = rowFromEntry(entry, ctx);
      // Dedup policy (latest-occurrence-by-timestamp wins) lives in the row
      // store's upsert so it is applied uniformly by both the in-memory and
      // SQLite backends — see RowStore.
      if (row) {
        this.rowStore.upsert(row);
        const tag = (kind: MessageTag["kind"], name: string) =>
          this.tagStore.upsertTag({
            messageId: row.messageId,
            requestId: row.requestId,
            kind,
            name,
          });
        for (const skill of openSkills) tag("skill", skill);
        for (const server of mcpServersFromEntry(entry)) tag("mcp", server);
      }

      const innermostSkill = [...openSkills].at(-1);
      for (const link of agentLinksFromEntry(entry)) {
        // Launch halves inherit the innermost open skill, so a skill's
        // subagents count toward it (result halves carry no skill).
        this.linkStore.upsertLink(
          link.agentType && innermostSkill ? { ...link, skill: innermostSkill } : link,
        );
      }
    }

    this.cursorStore.set(file, {
      offset: persistOffset,
      size,
      mtimeMs,
      openSkills: openSkills.size ? [...openSkills] : undefined,
    });
  }
}

/**
 * A backend that can absorb EVERY kind of thing an ingest produces — what
 * `SqliteStore` is. Spelled as an intersection of the individual sink
 * interfaces rather than as one nominal type so ANY object satisfying all nine
 * methods qualifies structurally — no `implements IngestStore` declaration, and
 * no coupling of the store to this module.
 *
 * The intersection itself demands all nine: what lets a test double back a
 * SINGLE sink is `ScannerOptions`' optional fields, which take the sinks one by
 * one and default the rest to the `Map*Store`s.
 */
export type IngestStore = CursorStore &
  RowStore &
  AgentLinkStore &
  AgentTypeStore &
  TagStore &
  SessionMetaStore &
  TextStore &
  PipelineEventStore &
  ReviewRunStore;

/**
 * The one way production code builds a scanner: every sink wired to `store`.
 *
 * Before this existed the four production call sites each hand-wrote the option
 * object, and two of them — the `ingest` and `sync` CLI paths in main.ts —
 * omitted `sessionMeta`. Omitting a sink does not fail, it FALLS BACK to the
 * in-memory default: whichever path reached a transcript first harvested its
 * title into a Map that was discarded at process exit, while persisting the
 * cursor that stops the next scan from ever re-reading those bytes. The title
 * was lost for good.
 *
 * The `Required<…>` annotation on the literal below is the guard against a
 * repeat: add a sink to `ScannerOptions` and this stops compiling until it is
 * wired here too.
 *
 * `UsageScanner`'s own optional-opts constructor is deliberately left alone —
 * its `Map*Store` defaults are the reference implementation that
 * test/ingest-differential.test.ts checks the SQLite sinks against.
 */
export function makeScanner(
  store: IngestStore,
  isProjectRoot?: IsProjectRoot,
): UsageScanner {
  const sinks: Required<Omit<ScannerOptions, "isProjectRoot">> = {
    cursors: store,
    rows: store,
    links: store,
    agentTypes: store,
    tags: store,
    sessionMeta: store,
    text: store,
    pipelineEvents: store,
    reviewRuns: store,
  };
  // `isProjectRoot: undefined` is what the constructor's `?? gitProjectRoot`
  // already expects, so the default needs no branch here.
  return new UsageScanner({ ...sinks, isProjectRoot });
}

/** Yield every `*.jsonl` path under `dir`, recursively. */
export function* walkJsonl(dir: string): Generator<string> {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      yield* walkJsonl(full);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      yield full;
    }
  }
}

/**
 * Cheap pre-pass over a REMOTE tree: collect each transcript file's session
 * START `cwd` — the first entry that carries one, worktree-stripped — so
 * `remoteProjectRoot` can treat exactly those as project roots. Only the head
 * of each file is read (chunked, stopping at the first cwd), so the pre-pass
 * is cheap even on multi-GB trees. Runs once per remote root per scan, before
 * the row-collecting pass.
 *
 * Exported for the standalone search backfill (scripts/backfill-search.ts),
 * which walks the same trees outside the scanner and must resolve remote
 * projects the SAME way or its rows would disagree with live ingest's about
 * which project a macpro session belongs to.
 */
export function collectStartCwds(root: string): Set<string> {
  const cwds = new Set<string>();
  for (const file of walkJsonl(root)) {
    const cwd = firstCwd(file);
    if (cwd) cwds.add(stripWorktree(cwd));
  }
  return cwds;
}

/**
 * The first `cwd` recorded in a transcript file, reading the file in chunks
 * and stopping as soon as one complete line yields a cwd. Returns undefined
 * for files with no cwd at all (e.g. pure summary files).
 */
function firstCwd(file: string): string | undefined {
  const CHUNK = 64 * 1024;
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return undefined;
  }
  try {
    const buf = Buffer.alloc(CHUNK);
    let pending = "";
    let pos = 0;
    while (true) {
      const n = readSync(fd, buf, 0, CHUNK, pos);
      if (n <= 0) break;
      pos += n;
      pending += buf.subarray(0, n).toString("utf8");
      const lines = pending.split("\n");
      pending = lines.pop()!; // last piece may be incomplete
      for (const line of lines) {
        if (!line) continue;
        let cwd: unknown;
        try {
          cwd = JSON.parse(line)?.cwd;
        } catch {
          continue;
        }
        if (typeof cwd === "string" && cwd) return cwd;
      }
    }
    // Trailing newline-less final line.
    if (pending) {
      try {
        const cwd = JSON.parse(pending)?.cwd;
        if (typeof cwd === "string" && cwd) return cwd;
      } catch {
        // fall through
      }
    }
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/**
 * The dash-encoded top-level project directory name for a file, used only as
 * the project fallback when an entry has no `cwd`.
 *
 * Exported for the standalone search backfill (scripts/backfill-search.ts) for
 * the same reason `collectStartCwds` is: it walks the trees outside the scanner
 * and must build the SAME `ParseContext`, and a copy of this that drifted would
 * put a backfilled row and a live row for one entry under different projects.
 */
export function projectDirName(file: string, root: string): string {
  let rel = file.startsWith(root) ? file.slice(root.length) : file;
  rel = rel.replace(/^\/+/, "");
  const seg = rel.split("/")[0];
  return seg || root;
}
