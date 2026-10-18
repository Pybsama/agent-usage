// On-demand transcript reading: everything the drill-down routes learn by going
// back to the `.jsonl` files the scanner indexed, rather than by querying the
// store.
//
// One module because they all share the same three problems and must keep
// answering them the same way: resolving a stored `messages.source_file` key to
// a path (`resolveSourceFile`), streaming a ~100 MB file line by line under a
// byte budget (`streamTranscriptFiles`, `headScan`), and failing SOFT — a file
// that aged off disk is a flag on the payload, never a 500.
//
// Lifted out of `server.ts` whole. Nothing here takes a `Request` or returns a
// `Response`; `routes.ts` is the only caller and it hands in the file list.

import { basename, dirname, isAbsolute, join } from "node:path";
import {
  API_REQUEST_LINE_PREFIX,
  assistantTextFromEntry,
  isApiRequestLine,
  isAssistantProseEntry,
  messageContentText as messageText,
  parseEntry,
  userPromptFromEntry,
} from "./parse";
import { AGENT_FILE_RE, isPlainRelativePath, type SessionMessageRow } from "./store";
import { costForTokens } from "./pricing";

/**
 * Longest single prompt `/api/session-prompts` returns; longer text is cut and
 * flagged `truncated`. ~8% of real prompts run past 20k chars and a few past
 * 100k (pasted logs, stack traces), so the flag is a first-class state, not an
 * edge case.
 */
export const PROMPT_TEXT_MAX = 100_000;
/** Most prompts one response carries — the most RECENT ones win. */
export const PROMPT_LIST_MAX = 500;
/**
 * Hard input budget per request, spent newest-transcript-first. Transcripts
 * reach ~100 MB each and a forked session can have several; the budget bounds
 * a single request's IO while guaranteeing what is lost is the oldest history.
 */
const PROMPT_BYTE_BUDGET = 256 * 1024 * 1024;
/** Defined in `parse.ts` beside `parseEntry`, which drops the same lines. */
export { API_REQUEST_LINE_PREFIX, isApiRequestLine };
/**
 * Longest reply carried per prompt. Far tighter than `PROMPT_TEXT_MAX`: this is
 * the model's CLOSING message, which is normally a short summary, and 500 of
 * them ride along in one response — an uncapped field would let a handful of
 * long answers dominate the payload the drill-down blocks on.
 */
export const REPLY_TEXT_MAX = 4_000;

/**
 * Cut text at `max`, never in the middle of a surrogate pair: a cut landing
 * between the high and low half would leave a lone high surrogate that
 * JSON-encodes to an unpaired \uD800-\uDBFF, which some clients reject.
 */
export function capPromptText(text: string, max = PROMPT_TEXT_MAX): string {
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** What a `streamTranscriptFiles` pass could and could not read. */
interface StreamedFiles {
  /**
   * Part of the history was never seen: a file did not fit the byte budget and
   * was skipped or cut off (see `rawCeiling`), or a file failed PART-WAY
   * through (decode error, rotated under us) and only what was parsed before
   * the failure is in the accumulator.
   */
  byBytes: boolean;
  /** Files that could not be opened/read (aged out, unmounted remote, …). */
  filesMissing: number;
  /** Files at least partially read — 0 with files present means total loss. */
  filesRead: number;
}

/**
 * Turn a stored `messages.source_file` into a path on disk, against a base that
 * is GIVEN rather than guessed.
 *
 * Four readers used to spell this `isAbsolute(file) ? file : join(process.cwd(),
 * file)` — resolving a stored key against whatever directory the server happened
 * to be started in. That works right up until it doesn't, and the failure is
 * silent in both directions: the wrong cwd makes every relative row look like a
 * missing file, and (at ingest time, where the same assumption lived) it makes
 * every cursor miss and re-reads history under new labels. That is the
 * 2026-07-07 mechanism, and no STORED key is resolved against `process.cwd()`
 * any more. (Argv still is, in `loadConfig` and `scripts/backup-db.ts` — a path
 * a human just typed is meant to be cwd-relative.)
 *
 * `base` is `StartServerOptions.sourceBase` — the config file's directory, the
 * same base `absolutizeConfig` resolves the ingest roots against, so a stored
 * key and a live root can only ever mean the same file.
 *
 * `null` means UNRESOLVABLE — a relative key with no base, or one that would
 * escape the base (the same plain-path rule the migration and the write guard
 * apply, so all three agree on what a key may say). Every caller renders that as
 * a file it could not read; never a throw, never a 500.
 */
export function resolveSourceFile(
  base: string | undefined,
  file: string,
): string | null {
  if (isAbsolute(file)) return file;
  if (base && isPlainRelativePath(file)) return join(base, file);
  return null;
}

/**
 * Stream a session's transcript files line by line, in list order, under a
 * shared byte budget — the read half of every on-demand collector here
 * (`collectSessionPrompts`, `collectSessionTools`, `collectSessionEfforts`,
 * `collectFeed`), which differ only in what they do with a line.
 *
 * The ORDER of `files` is the CALLER'S choice, and it decides what a squeeze
 * costs: the budget is spent in list order, so a newest-activity-first list
 * (the prompt/tools/effort readers) drops the OLDEST history, and an
 * earliest-first one (the main-loop feed) drops the NEWEST. Neither is the
 * "right" order — a prompt list wants its newest entries, a feed has to start
 * at the beginning to be readable at all.
 *
 * By default the budget has WHOLE-FILE granularity: a file either fits and is
 * read in full, or is skipped entirely and flagged `byBytes`, and the read
 * steps over it to the smaller files behind it — which a histogram or a prompt
 * list is happy to do.
 *
 * Passing `rawCeiling` selects the other mode (kept-prefix), and only the
 * main-loop feed passes it, because
 * a feed must stay a PREFIX of the history (one that steps over a file opens
 * mid-session or carries a silent hole):
 *  - the budget is charged with KEPT bytes, counted per line as it is read —
 *    an `isApiRequestLine` line is free — so a file over the budget on disk
 *    still reads when what the reader keeps of it fits;
 *  - running out mid-file STOPS at that line, flags `byBytes`, and reads no
 *    later file;
 *  - raw size still bounds the IO: `rawCeiling`, shared across the list,
 *    refuses up front a file that would pass it, and that refusal also ends
 *    the read.
 * A file stopped before it handed on a single line does not count as read.
 *
 * Both modes drop `isApiRequestLine` lines before `onLine`.
 *
 * `onFileEnd` (optional) runs after every file, including the ones skipped or
 * failed, so a collector holding per-file state can flush it exactly once per
 * file whatever happened to that file.
 */
async function streamTranscriptFiles(
  files: string[],
  byteBudget: number,
  onLine: (line: string) => void,
  onFileEnd?: () => void,
  sourceBase?: string,
  rawCeiling: number | null = null,
): Promise<StreamedFiles> {
  const out: StreamedFiles = { byBytes: false, filesMissing: 0, filesRead: 0 };
  const keptPrefix = rawCeiling !== null;
  let budget = byteBudget;
  let rawLeft = rawCeiling ?? 0;
  let stopped = false;

  for (const file of files) {
    if (stopped) break;
    const path = resolveSourceFile(sourceBase, file);
    if (path === null) {
      // Unresolvable — a relative key with no base to resolve it against. Counted
      // as missing (which the panels already render as "N files unreadable"),
      // never thrown: see `resolveSourceFile`.
      out.filesMissing++;
      onFileEnd?.();
      continue;
    }
    let opened = false;
    let linesKept = 0;
    try {
      const handle = Bun.file(path);
      if (!(await handle.exists())) {
        out.filesMissing++;
        continue;
      }
      if (handle.size > (keptPrefix ? rawLeft : budget)) {
        out.byBytes = true;
        // Doesn't fit. Whole-file mode skips it and keeps going — an older,
        // smaller file may still fit inside what is left. Kept-prefix mode
        // ends the read here. (`break` still runs the `finally` below, so
        // `onFileEnd` fires for this file exactly as `continue` would have.)
        if (keptPrefix) break;
        continue;
      }
      if (keptPrefix) rawLeft -= handle.size;
      else budget -= handle.size;
      opened = true;
      const reader = handle.stream().getReader();
      const decoder = new TextDecoder();
      let rest = "";
      // False when a kept-prefix read has just run out of budget on `line`.
      // `newline`: false only for a last line with no final "\n", which is
      // charged the bytes it has.
      const take = (line: string, newline = true): boolean => {
        if (isApiRequestLine(line)) return true;
        if (keptPrefix) {
          const bytes = Buffer.byteLength(line, "utf8") + (newline ? 1 : 0);
          if (bytes > budget) return false;
          budget -= bytes;
        }
        linesKept++;
        onLine(line);
        return true;
      };
      try {
        reading: for (;;) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          rest += decoder.decode(value, { stream: true });
          let nl: number;
          while ((nl = rest.indexOf("\n")) >= 0) {
            const line = rest.slice(0, nl);
            rest = rest.slice(nl + 1);
            if (!take(line)) {
              stopped = true;
              break reading;
            }
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      // Trailing line of a file with no final newline.
      if (!stopped && rest && !take(rest, false)) stopped = true;
      if (stopped) out.byBytes = true;
      if (!stopped || linesKept > 0) out.filesRead++;
    } catch {
      if (opened) {
        // Failed PART-WAY through a file we had already started parsing (decode
        // error, file rotated under us). Everything parsed so far is good and is
        // kept by the caller; flag it as a partial read instead of discarding it
        // and reporting the file as missing.
        out.byBytes = true;
        out.filesRead++;
      } else {
        // Never got to read a byte (permissions, stat failure, …).
        out.filesMissing++;
      }
    } finally {
      onFileEnd?.();
    }
  }
  return out;
}

/**
 * Has this entry already been folded? — the uuid dedup every multi-file reader
 * of a MAIN transcript needs, spelled once.
 *
 * A fork/resume replays its parent's lines verbatim, uuids included, so a line
 * read out of the second file may be one the first file already contributed.
 * `seen` is null when there is nothing to dedup (a single file: a replay happens
 * at whole-file granularity, so within one file no line repeats), and a line
 * with no uuid at all is never suppressed — there is no evidence it is a copy.
 *
 * Three collectors count on the same rule (`collectSessionTools`,
 * `collectSessionEfforts`, `collectFeed`); the shape was written out three times
 * before this existed.
 */
function alreadyFolded(seen: Set<string> | null, entry: any): boolean {
  if (!seen) return false;
  const uuid = typeof entry.uuid === "string" ? entry.uuid : null;
  if (!uuid) return false;
  if (seen.has(uuid)) return true;
  seen.add(uuid);
  return false;
}

/** One prompt (typed, or sent by a peer session) as the endpoint returns it. */
export interface SessionPrompt {
  timestamp: string;
  text: string;
  kind: "prompt" | "command" | "peer";
  /** The sending session's name, on `kind: "peer"` only — see `userPromptFromEntry`. */
  from?: string | null;
  /** True when the text was cut at `PROMPT_TEXT_MAX`. */
  truncated: boolean;
  /**
   * The main loop's LAST prose message before the next typed prompt. Usually
   * that is how the model signed off, which is what a reader wants — but it is
   * the last prose, not provably the closing one: a turn interrupted after some
   * narration ("Let me look at…") and before any conclusion reports that
   * narration, since the transcript records no difference between the two.
   *
   * Null only when the turn produced NO prose at all — a prompt still being
   * worked on, or one whose every assistant entry was a tool call.
   *
   * Deliberately the last message and not the whole turn: intermediate prose is
   * narration and 500 full turns would not fit a response the drill-down blocks
   * on.
   */
  reply: string | null;
  /** True when the reply was cut at `REPLY_TEXT_MAX`. */
  replyTruncated: boolean;
}

interface CollectedPrompts {
  prompts: SessionPrompt[];
  /** The byte budget ran out — older files/lines were never read. */
  byBytes: boolean;
  /** Prompts were dropped to stay under `PROMPT_LIST_MAX`. */
  byCount: boolean;
  /** Files that could not be opened/read (aged out, unmounted remote, …). */
  filesMissing: number;
  /** Files at least partially read — 0 with files present means total loss. */
  filesRead: number;
}

/**
 * Read every user prompt (typed, or a peer message) of one session out of its
 * transcript files.
 *
 * Streamed, not `readFileSync` like the scanner: transcripts reach 103 MB and
 * this runs per request (measured ~143 ms for a 99 MiB file on this host, so no
 * cache — the drill-down has no auto-refresh; the 60s poll is overview-only).
 *
 * `files` must be newest-activity first: the byte budget is spent in that
 * order, so exhausting it drops the oldest history and never the newest
 * prompts. Memory is bounded as prompts are collected — the per-prompt cap is
 * applied on the spot and each file keeps only its most recent
 * `PROMPT_LIST_MAX` entries.
 */
export async function collectSessionPrompts(
  files: string[],
  sessionId: string,
  // Overridable only so tests can exercise the budget without writing 256 MB
  // of fixtures; the endpoint always uses the constant.
  opts: { byteBudget?: number; sourceBase?: string } = {},
): Promise<CollectedPrompts> {
  const out: CollectedPrompts = {
    prompts: [],
    byBytes: false,
    byCount: false,
    filesMissing: 0,
    filesRead: 0,
  };
  const collected: (SessionPrompt & { uuid: string | null })[] = [];

  // Per-file buffer, capped so one huge transcript can't blow up the heap. It is
  // flushed and emptied at every file boundary (`onFileEnd` below), so the cap
  // stays per-file exactly as the read order requires.
  let buffer: (SessionPrompt & { uuid: string | null })[] = [];
  const read = await streamTranscriptFiles(
    files,
    opts.byteBudget ?? PROMPT_BYTE_BUDGET,
    (line) => {
      // Cheap pre-filter, and the reason this pass can afford to read replies
      // too: only a user entry can carry a typed prompt, and only an entry with
      // a `text` block can carry prose (a transcript is mostly tool_use /
      // tool_result lines — 103 of 911 on a measured session). Both spacings
      // occur in the wild depending on the writer.
      //
      // Purely a "could this line matter at all" gate — which branch a line
      // takes is decided on the PARSED type below. A substring test can't tell
      // an entry's own type from one quoted inside a tool_use input (an edit to
      // this very function serialises `"type":"user"` into an assistant line),
      // and branching on it would silently drop that entry's prose.
      if (
        !line.includes('"type":"user"') &&
        !line.includes('"type": "user"') &&
        !line.includes('"type":"text"') &&
        !line.includes('"type": "text"')
      )
        return;
      const entry = parseEntry(line) as any;
      if (!entry) return;
      // Replayed parent-session lines (and sessionId-less lines like
      // file-history-snapshot / summary, never user turns) belong elsewhere.
      if (entry.sessionId !== sessionId) return;
      if (entry.type !== "user") {
        // The main loop's prose. Attached to the prompt it FOLLOWS, overwriting
        // any earlier prose of the same turn — last one wins, which is the
        // closing message.
        //
        // Prose with no prompt above it in THIS file is dropped: before the
        // session's first prompt there is nothing to attach it to (the
        // pre-first-prompt row shows cost only), and `buffer` is emptied at
        // every file boundary, so the same is true of prose opening a newer
        // file whose owning prompt closed the older one. The latter is latent
        // rather than observed — a resumed session replays its parent verbatim,
        // and 161/161 prompts across the 60 multi-file sessions in the local
        // corpus kept their replies — but a genuinely non-overlapping split
        // would lose that one reply.
        const said = assistantTextFromEntry(entry);
        if (!said) return;
        const owner = buffer[buffer.length - 1];
        if (!owner) return;
        owner.replyTruncated = said.length > REPLY_TEXT_MAX;
        owner.reply = owner.replyTruncated ? capPromptText(said, REPLY_TEXT_MAX) : said;
        return;
      }
      const prompt = userPromptFromEntry(entry);
      if (!prompt) return;
      const truncated = prompt.text.length > PROMPT_TEXT_MAX;
      buffer.push({
        timestamp: typeof entry.timestamp === "string" ? entry.timestamp : "",
        text: truncated ? capPromptText(prompt.text) : prompt.text,
        kind: prompt.kind,
        ...(prompt.kind === "peer" ? { from: prompt.from ?? null } : {}),
        truncated,
        reply: null,
        replyTruncated: false,
        uuid: typeof entry.uuid === "string" ? entry.uuid : null,
      });
      if (buffer.length > PROMPT_LIST_MAX) {
        buffer.shift(); // oldest goes first — the newest prompts are the point
        out.byCount = true;
      }
    },
    () => {
      // Whatever a file yielded before it ended/failed is kept: a partial read
      // is flagged, never discarded.
      collected.push(...buffer);
      buffer = [];
    },
    opts.sourceBase,
  );
  out.byBytes = read.byBytes;
  out.filesMissing = read.filesMissing;
  out.filesRead = read.filesRead;

  // Merge the files: oldest-first for reading, deduped by entry uuid (a fork
  // replays its parent's lines verbatim, uuids included). Plain string compare
  // on ISO timestamps (locale collation would reorder them); Array#sort is
  // stable, so equal/missing ("") timestamps keep their read order.
  collected.sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
  const seen = new Set<string>();
  const deduped = collected.filter((p) => {
    if (!p.uuid) return true;
    if (seen.has(p.uuid)) return false;
    seen.add(p.uuid);
    return true;
  });
  if (deduped.length > PROMPT_LIST_MAX) out.byCount = true;
  out.prompts = deduped
    .slice(-PROMPT_LIST_MAX)
    .map(({ uuid: _uuid, ...p }) => p);
  return out;
}

interface CollectedTools {
  /** Histogram of main-loop `tool_use` names, `{}` when the loop called none. */
  mainToolCounts: Record<string, number>;
  /** The byte budget ran out — whole files were never opened. */
  byBytes: boolean;
  /** Files that could not be opened/read (aged out, unmounted remote, …). */
  filesMissing: number;
  /** Files at least partially read — 0 with files present means total loss. */
  filesRead: number;
}

/**
 * Count the MAIN LOOP's tool calls across one session's transcript files.
 *
 * Deliberately its own streaming pass rather than a flag on
 * `collectSessionPrompts`: the page would always ask for both, and widening the
 * prompt pass's pre-filter to assistant lines would slow down the fetch that
 * paints the drill-down. This one is fetched lazily, off the critical path, so
 * it can afford its own read of the same files.
 *
 * Two guards decide what counts as "the main loop":
 * - `entry.sessionId === sessionId` — a fork replays its parent's lines verbatim.
 * - `!entry.agentId` — a line carrying an `agentId` is a delegated agent's turn
 *   (a handful of sessions have those inline in the MAIN transcript); its tools
 *   belong to the per-agent panel (`/api/session-agent`), not to the main loop.
 *   `isSidechain` alone is deliberately NOT excluded: the parser attributes such
 *   a line's usage row to the main loop too (`parse.ts` falls back to
 *   `agentIdFromPath`, null for a main transcript), so excluding its tools would
 *   put the cost and the tool calls of one line in two different panels.
 *
 * Dedup is by entry uuid and only when there is more than one file: replays
 * happen at whole-file granularity, so within a single file no line repeats.
 * Worst case that costs one uuid string (~36 B) per tool-calling assistant line
 * of the session — a few MB for the largest multi-file sessions on record.
 */
export async function collectSessionTools(
  files: string[],
  sessionId: string,
  // Overridable only so tests can exercise the budget without writing 256 MB
  // of fixtures; the endpoint always uses the constant.
  opts: { byteBudget?: number; sourceBase?: string } = {},
): Promise<CollectedTools> {
  const out: CollectedTools = {
    // Prototype-less: tool names are third-party strings (MCP servers name their
    // own tools), so a tool literally called `__proto__` or `constructor` must
    // land as a plain own key instead of mutating/shadowing Object.prototype.
    mainToolCounts: Object.create(null),
    byBytes: false,
    filesMissing: 0,
    filesRead: 0,
  };
  const seen: Set<string> | null = files.length > 1 ? new Set() : null;

  const read = await streamTranscriptFiles(files, opts.byteBudget ?? PROMPT_BYTE_BUDGET, (line) => {
    // Cheap pre-filter: only a line carrying a tool_use block can contribute.
    // `"tool_use"` is a quoted VALUE, so unlike `"type": "user"` there is no
    // whitespace variant to match.
    if (!line.includes('"tool_use"')) return;
    const entry = parseEntry(line) as any;
    if (!entry) return;
    // Replayed parent-session lines (and sessionId-less meta lines) belong elsewhere.
    if (entry.sessionId !== sessionId) return;
    if (entry.type !== "assistant") return;
    // A turn carrying an agentId is a delegated agent's work, not the main
    // loop's — the per-agent panel counts it (see the doc comment above).
    if (entry.agentId) return;
    if (alreadyFolded(seen, entry)) return;
    const content = entry.message?.content;
    if (!Array.isArray(content)) return;
    for (const b of content as any[])
      if (b?.type === "tool_use" && typeof b.name === "string" && b.name)
        out.mainToolCounts[b.name] = (out.mainToolCounts[b.name] ?? 0) + 1;
  }, undefined, opts.sourceBase);

  // A partial read (skipped file, mid-read failure) leaves REAL but incomplete
  // counts — which is exactly what `byBytes` means to the caller, and why the
  // endpoint withholds the histogram on it.
  out.byBytes = read.byBytes;
  out.filesMissing = read.filesMissing;
  out.filesRead = read.filesRead;
  return out;
}

/**
 * What one `collectSessionEfforts` pass found, and how completely it read.
 *
 * Module-internal, like `CollectedTools`: the route is the only consumer, and
 * the tests that call the collector directly read the shape structurally.
 */
export interface CollectedEfforts {
  /**
   * `{ high: 412, medium: 3 }` — one entry per distinct reasoning-effort value
   * seen on an assistant line. `{}` means "read fine, no line said an effort"
   * (every transcript predating the field), which is a different statement from
   * the incomplete-read one the flags below carry.
   */
  efforts: Record<string, number>;
  /** The LAST `type:"ai-title"` line's title; null when the read saw none. */
  aiTitle: string | null;
  /** The byte budget ran out — whole files were never opened. */
  byBytes: boolean;
  /** Files that could not be opened/read (aged out, unmounted remote, …). */
  filesMissing: number;
  /** Files at least partially read — 0 with files present means total loss. */
  filesRead: number;
}

/**
 * The substring a line must contain to be worth parsing for an effort.
 *
 * A PRE-FILTER, never the answer: it matches the key wherever it appears,
 * including nested inside `message`. What counts is the parsed object's own
 * top-level `effort`, which is why every line past this gate is parsed.
 */
const EFFORT_KEY = '"effort":"';

/**
 * The byte budget ONE agent transcript gets when `/api/session-extras` reads it.
 *
 * PER FILE, deliberately not a shared pool: the pool would be spent by whichever
 * agents happened to be read first, and the 363-agent session on this corpus
 * would then report an arbitrary subset of its rows as unreadable. It charges
 * KEPT bytes (`streamTranscriptFiles`'s kept-prefix mode), so api-request lines
 * are free; raw size is bounded by `AGENT_EFFORT_RAW_CEILING`. Measured
 * 2026-10-18, here and in the macpro mirror: 17 agent transcripts are over
 * 8 MiB on disk, and 9 of them (8.0-24.5 MiB raw) are under 8 MiB kept and now
 * read; the other 8 carry no api lines and are still refused — but no longer
 * by `stat`: a file up to `AGENT_EFFORT_RAW_CEILING` raw is streamed until its
 * kept bytes pass 8 MiB, so each such file costs ~8 MiB of IO (before: none) on
 * every uncached `/api/session-extras` load.
 */
export const AGENT_EFFORT_BUDGET = 8 * 1024 * 1024;

/** Raw on-disk bytes one agent effort read may stream — the IO bound behind the kept budget. */
export const AGENT_EFFORT_RAW_CEILING = 4 * AGENT_EFFORT_BUDGET;

/**
 * Is a `collectSessionEfforts` read complete enough to publish its map?
 *
 * The gate the route applies FOUR times — once to the main read and once per
 * agent — and the reason an effort map is ever withheld: a partly-read
 * transcript yields real but undercounted numbers with nothing in them to say
 * so, and `{}` would read as the positive claim "this ran at no effort".
 */
export function effortReadComplete(read: CollectedEfforts | null): boolean {
  return read !== null && read.filesRead > 0 && !read.byBytes && read.filesMissing === 0;
}

/**
 * The reasoning-effort mix and Claude Code's own session title, out of one
 * transcript set — the read behind `/api/session-extras`.
 *
 * Two cheap substring gates, then `JSON.parse` on the survivors, and the parse
 * is the load-bearing half. This walks the same transcripts as
 * `collectSessionTools` (the largest main file on this corpus is 103 MB), so it
 * cannot afford to parse every line — but reading the effort off a REGEX was
 * measurably wrong. A JSONL entry serialises `message` BEFORE its own
 * `effort` (measured key order: `parentUuid, isSidechain, message, requestId,
 * type, uuid, timestamp, …, effort`), so the first `"effort":"…"` in a line is
 * whatever the tool_use INPUT nested inside `message` happened to carry — a
 * StructuredOutput finding with an `effort` field of its own, say. On real
 * session `a1c90c36` that fabricated an effort map for 9 of 14 subagents whose
 * true effort is none at all. There is no anchor a regex can take that the
 * nesting cannot also produce, so the object is parsed and `o.effort` read,
 * which is correct by construction.
 *
 * The parse is affordable because the gates are narrow: only lines that both
 * look like an assistant entry AND contain the key at all are parsed. On the
 * effort-heaviest real transcript (11 MB, 510 effort-carrying assistant lines)
 * that is 1.2 MB parsed, ~2.3 ms — against ~0.9 ms for the regex it replaces.
 * The pathological bound is the 103 MB transcript IF every one of its 858
 * assistant lines carried the key: 96 MB parsed, 103 ms. Both are noise beside
 * the ~1.5 s the route is allowed.
 *
 * `sessionId` filters replayed lines out of a MAIN transcript (a fork repeats
 * its parent's lines verbatim, parent session id included) — now on the parsed
 * `o.sessionId` rather than a substring of the line. The corpus does spell a
 * `session_id` key too (762 lines of a 400-file sample), but never WITHOUT a
 * `sessionId` beside it, so the parsed field is always there to read. Pass null
 * for an agent file: every line in one is that agent's own, and they are
 * stamped with the PARENT's session id anyway.
 *
 * `o.agentId` excludes DELEGATED turns from a main transcript, the same
 * documented contract `collectSessionTools` keeps: a handful of sessions carry
 * an agent's turns inline in the main file, and their effort belongs to that
 * agent's row and not to the main loop's. Scoped to a main-transcript read on
 * purpose — measured, EVERY assistant line of an agent file carries an
 * `agentId` (8,815 of 8,815 across 201 files), it being that agent's own id,
 * so applying it there would empty every per-agent map.
 *
 * Dedup by uuid (also off the parsed object), and only across a file boundary —
 * replays happen at whole-file granularity, so within one file no line repeats.
 *
 * `aiTitle` is the NEWEST file's last title. Within a file the last line wins
 * (Claude Code re-titles a session as it learns what it is about); across files
 * the first file to yield one keeps it, because `files` arrives
 * newest-activity-first and a plain overwrite therefore let the OLDEST file's
 * title survive.
 */
export async function collectSessionEfforts(
  files: string[],
  sessionId: string | null,
  // Overridable only so tests can exercise the budget without writing 256 MB of
  // fixtures; the endpoint always uses a constant. `rawCeiling` selects
  // `streamTranscriptFiles`'s kept-prefix mode (the per-agent read passes it).
  opts: { byteBudget?: number; sourceBase?: string; rawCeiling?: number } = {},
): Promise<CollectedEfforts> {
  const out: CollectedEfforts = {
    // Prototype-less for the same reason the tool histogram is: the keys come
    // out of a transcript, and one spelling `constructor` must land as an own
    // key rather than shadow anything.
    efforts: Object.create(null),
    aiTitle: null,
    byBytes: false,
    filesMissing: 0,
    filesRead: 0,
  };
  const seen: Set<string> | null = files.length > 1 ? new Set() : null;
  /** The title THIS file has yielded so far — flushed at every file boundary. */
  let fileTitle: string | null = null;

  const read = await streamTranscriptFiles(
    files,
    opts.byteBudget ?? PROMPT_BYTE_BUDGET,
    (line) => {
      // `ai-title` lines are their own type and never assistant lines, so the
      // two branches are exclusive. They are tiny ({type, aiTitle, sessionId}),
      // so parsing them whole costs nothing and spares us hand-slicing a JSON
      // string literal back out of the raw text.
      if (line.includes('"ai-title"')) {
        const o = parseEntry(line) as any;
        if (!o || o.type !== "ai-title") return;
        if (sessionId !== null && o.sessionId !== sessionId) return;
        if (typeof o.aiTitle === "string") fileTitle = o.aiTitle;
        return;
      }
      if (!line.includes('"type":"assistant"')) return;
      if (!line.includes(EFFORT_KEY)) return;
      const o = parseEntry(line) as any;
      if (!o || o.type !== "assistant") return;
      // The TOP-LEVEL key, and only it — see the doc comment. A line whose only
      // `effort` was nested inside `message` lands here with `o.effort`
      // undefined and contributes nothing, which is the fix.
      const effort = o.effort;
      if (typeof effort !== "string" || !effort) return;
      if (sessionId !== null) {
        if (o.sessionId !== sessionId) return;
        if (o.agentId) return;
      }
      if (alreadyFolded(seen, o)) return;
      out.efforts[effort] = (out.efforts[effort] ?? 0) + 1;
    },
    () => {
      // Newest file first, so the first file that yielded a title keeps it.
      if (out.aiTitle === null && fileTitle !== null) out.aiTitle = fileTitle;
      fileTitle = null;
    },
    opts.sourceBase,
    opts.rawCeiling ?? null,
  );

  out.byBytes = read.byBytes;
  out.filesMissing = read.filesMissing;
  out.filesRead = read.filesRead;
  return out;
}

/**
 * The cost of the work that followed one prompt, split main-loop vs delegated
 * agents. `mainUSD + agentsUSD === totalUSD` by construction.
 */
export interface PromptCost {
  /** Spend on rows with no `agent_id` — the main loop's own turns. */
  mainUSD: number;
  /** Spend on subagent rows (`agent_id NOT NULL`). */
  agentsUSD: number;
  totalUSD: number;
  totalTokens: number;
  /** Usage rows in the bucket (main + agents). */
  messages: number;
  /** Distinct subagent `agent_id`s that produced rows in the bucket. */
  agentRuns: number;
}

function emptyPromptCost(): PromptCost {
  return {
    mainUSD: 0,
    agentsUSD: 0,
    totalUSD: 0,
    totalTokens: 0,
    messages: 0,
    agentRuns: 0,
  };
}

export interface PromptCostBuckets {
  /**
   * One entry per prompt, positionally aligned with the prompt list. null for a
   * prompt with no usable timestamp (excluded from the walk — see below).
   */
  perPrompt: (PromptCost | null)[];
  /** Rows strictly older than the FIRST prompt — shed history, resumed work, … */
  preFirstPrompt: PromptCost;
}

/**
 * Attribute every usage row of a session to the prompt it followed.
 *
 * Bucket i is `[prompts[i].timestamp, prompts[i+1].timestamp)`; rows at or after
 * the last prompt belong to the last bucket, rows before the first prompt to
 * `preFirstPrompt` (which the UI renders, so no cut is invisible). Both lists
 * are ascending, so this is a single merge pass, not a search per row.
 *
 * Plain `<` string compare on the ISO timestamps, matching how the prompt list
 * itself was sorted and how SQLite ordered the rows — they are normalized UTC.
 *
 * Prompts with a falsy timestamp (the collector writes "" when the line carries
 * none — 0 occurrences in the real corpus, robustness only) are dropped from the
 * boundary list and reported as `null`: a prompt of unknown time cannot open a
 * window, and guessing one would silently mis-bucket its neighbours. The
 * PRECEDING dated prompt is reported as `null` too, because its window silently
 * swallowed the undated prompt's work — an inflated chip is worse than no chip.
 * (When the undated prompt is the very first, the swallowing bucket is
 * `preFirstPrompt`, which the UI already labels as unattributed history.)
 *
 * An agent still running when the next prompt arrives has its rows SPLIT across
 * both buckets by wall clock, and counts in the `agentRuns` of each bucket it
 * touches (measured: 3.4% of agent spend, 36 of 1878 agents). That is
 * deliberate — attributing the whole run to its launching prompt would double
 * some rows or drop others, and this way the buckets still sum to the session
 * total exactly.
 */
export function bucketPromptCosts(
  prompts: { timestamp: string }[],
  rows: SessionMessageRow[],
): PromptCostBuckets {
  // Boundary list = the datable prompts, with the index they came from so the
  // result can be written back positionally.
  const bounds: { at: number; timestamp: string }[] = [];
  // Boundary indices whose bucket is unattributable because the NEXT prompt had
  // no timestamp and its work therefore landed here.
  const poisoned = new Set<number>();
  prompts.forEach((p, at) => {
    if (p.timestamp) bounds.push({ at, timestamp: p.timestamp });
    else if (bounds.length) poisoned.add(bounds.length - 1);
  });

  const perPrompt: (PromptCost | null)[] = prompts.map(() => null);
  const preFirstPrompt = emptyPromptCost();
  // Buckets parallel to `bounds`, plus their agent-id sets (distinct runs).
  const buckets = bounds.map(() => emptyPromptCost());
  const agentIds = bounds.map(() => new Set<string>());
  const preAgentIds = new Set<string>();

  let i = -1; // index into `bounds` of the bucket the walk is currently in
  for (const row of rows) {
    // Advance while the NEXT boundary has already started at this row's time.
    while (i + 1 < bounds.length && bounds[i + 1].timestamp <= row.timestamp) i++;
    const target = i < 0 ? preFirstPrompt : buckets[i];
    const ids = i < 0 ? preAgentIds : agentIds[i];
    const cost = costForTokens(row.model, row);
    if (row.agentId === null) target.mainUSD += cost;
    else {
      target.agentsUSD += cost;
      ids.add(row.agentId);
    }
    target.totalUSD += cost;
    target.totalTokens +=
      row.input + row.output + row.cacheRead + row.cacheWrite5m + row.cacheWrite1h;
    target.messages++;
  }

  preFirstPrompt.agentRuns = preAgentIds.size;
  bounds.forEach((b, k) => {
    if (poisoned.has(k)) return; // stays null — see the undated-prompt note above
    buckets[k].agentRuns = agentIds[k].size;
    perPrompt[b.at] = buckets[k];
  });
  return { perPrompt, preFirstPrompt };
}

/** One subagent's delegation prompt + final report, as `/api/session-agent` returns it. */
interface AgentDetail {
  /** The delegation prompt in full (capped at `PROMPT_TEXT_MAX`), or null. */
  prompt: string | null;
  /** The agent's final report — its last assistant text — or null. */
  result: string | null;
  /** Histogram of the tool names the agent called, `{}` when it called none. */
  toolCounts: Record<string, number>;
  /** False when the transcript file is missing, unreadable or too large to read. */
  available: boolean;
  /** Why there is nothing (or no prompt) to show. */
  reason?: string;
  promptTruncated: boolean;
  resultTruncated: boolean;
}

// `messageText` is `parse.ts`'s `messageContentText`, imported under its old
// local name: a fourth caller (the pipeline extractor's tool_result flatten)
// arrived and the definition moved down to the module they all already import.

/**
 * The delegation prompt carried by a user line, or null when the line is not a
 * SUBSTANTIVE one. Roughly 5% of agent files (43% of the flat legacy layout)
 * open with a literal `Warmup` line from a pre-warmed agent that was never
 * given a task, and never contain a real prompt at all — those must read as
 * "pre-warmed", not as a blank panel.
 *
 * The XML-noise rule is copied from `userPromptFromEntry`: a collapsed text
 * starting with `<` is injected tool noise, EXCEPT `<!` (real prompts open with
 * HTML comments and pasted `<!DOCTYPE …>` markup). The rest DELIBERATELY differs
 * from that function:
 *
 * - `isSidechain` is allowed — every line of an agent transcript sets it, so the
 *   sidechain skip would reject the entire input.
 * - `isMeta` is allowed, and must stay allowed: a real delegation prompt was
 *   found on an isMeta line. Do NOT add an isMeta skip.
 * - A literal `Warmup` is dropped here (pre-warmed agents), which the shared
 *   extractor has no reason to do.
 * - Slash-command envelopes (`<command-name>` …) are NOT unwrapped here; they
 *   fall out as XML noise, since a subagent is never launched by one.
 */
function agentPromptText(entry: any): string | null {
  if (entry?.type !== "user" || entry?.message?.role !== "user") return null;
  const text = messageText(entry.message.content, true);
  if (text === null) return null;
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  if (collapsed === "Warmup") return null;
  if (/^\[Request interrupted/.test(collapsed)) return null;
  if (collapsed.startsWith("<") && !collapsed.startsWith("<!")) return null;
  return text.trim();
}

/**
 * What a `readTranscriptLines` pass could do with the file it was pointed at.
 *
 * `"ok"` covers a PARTIAL read too: a file that failed part-way through (decode
 * error, rotated under us) has already handed every line it managed to decode to
 * `onLine`, and both agent collectors' contract is to keep that rather than
 * throw it away. Only "never got a single byte" is `"file-missing"`.
 */
type TranscriptRead = "ok" | "file-missing" | "file-too-large";

/**
 * Stream ONE transcript file to `onLine`, one decoded line at a time.
 *
 * The shared body of the two per-agent collectors below, which read the same
 * file under the same rules and differ only in what they fold out of it. Written
 * out twice verbatim before this existed, and the copies had already started to
 * drift.
 *
 * `isAgentFile` selects the size rule, not the parse: an `agent-<id>.jsonl` is
 * small and always read, while the main-transcript FALLBACK path can point at a
 * ~100 MB session file that is not worth streaming for one agent's slice. That
 * path is refused up front (`"file-too-large"`) when the file is over
 * `byteBudget` on disk — a RAW ceiling, the IO bound this click route had
 * before api-request lines were dropped. Kept bytes are never above raw bytes,
 * so no kept-bytes cut can follow, and a read that starts reads the whole file.
 *
 * Every `isApiRequestLine` line is dropped before `onLine`.
 *
 * Deliberately NOT `streamTranscriptFiles`: that one spends a budget across a
 * LIST of files newest-first and reports per-file counts, which is the session
 * readers' problem and not this one's.
 */
async function readTranscriptLines(
  path: string,
  isAgentFile: boolean,
  byteBudget: number,
  onLine: (line: string) => void,
): Promise<TranscriptRead> {
  let opened = false;
  try {
    const handle = Bun.file(path);
    if (!(await handle.exists())) return "file-missing";
    if (!isAgentFile && handle.size > byteBudget) return "file-too-large";
    opened = true;
    const take = (line: string): void => {
      if (!isApiRequestLine(line)) onLine(line);
    };
    const reader = handle.stream().getReader();
    const decoder = new TextDecoder();
    let rest = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        rest += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = rest.indexOf("\n")) >= 0) {
          const line = rest.slice(0, nl);
          rest = rest.slice(nl + 1);
          take(line);
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    // Trailing line of a file with no final newline.
    if (rest) take(rest);
  } catch {
    // Failed part-way through: the caller keeps what `onLine` already saw.
    // Never got a byte => the file is unreadable, same answer as absent.
    if (!opened) return "file-missing";
  }
  return "ok";
}

/**
 * Read ONE subagent's delegation prompt, final report and tool histogram out of
 * the transcript the store resolved for it. Streamed line by line like
 * `collectSessionPrompts` (agent files are small, but a main-transcript
 * fallback file is not) and fail-soft: an unreadable file is `available: false`,
 * never an error status.
 *
 * Two modes, decided by the file's BASENAME (the three on-disk layouts —
 * session-nested, workflow-nested and flat project-level — share nothing else):
 *
 * - **Agent file** — every line belongs to this agent. First substantive user
 *   line is the prompt; last assistant text is the report (~98% have one, async
 *   agents sometimes don't).
 * - **Main transcript** (one known real case: an agent whose own file exists
 *   only under a different session) — lines are filtered by `agentId`, and if
 *   none of them yielded a prompt the launching `toolUseResult.prompt` stands in.
 *   When NO line matched the agent at all the agent's history is simply not in
 *   this file any more, which is `no-agent-lines-in-transcript` and NOT the
 *   "pre-warmed" story. This path is also the only one that can face a ~100 MB
 *   file, so it is size-guarded by `PROMPT_BYTE_BUDGET`.
 *
 * The `entry.sessionId !== sessionId` guard is the same one `collectSessionPrompts`
 * uses and is safe in both modes: every line of an agent file carries the PARENT
 * session's id.
 */
export async function collectAgentDetail(
  file: string,
  sessionId: string,
  agentId: string,
  // Overridable only so tests can exercise the fallback size guard without
  // writing 256 MB of fixtures; the endpoint always uses the constant.
  opts: { byteBudget?: number; sourceBase?: string } = {},
): Promise<AgentDetail> {
  // Built fresh twice: once to fold into, once for a refusal after a cut.
  const empty = (): AgentDetail => ({
    prompt: null,
    result: null,
    // Prototype-less: tool names are third-party strings (MCP servers name their
    // own tools), so a tool literally called `__proto__` or `constructor` must
    // land as a plain own key instead of mutating/shadowing Object.prototype.
    toolCounts: Object.create(null),
    available: false,
    promptTruncated: false,
    resultTruncated: false,
  });
  const out = empty();
  const path = resolveSourceFile(opts.sourceBase, file);
  // Unresolvable relative key: `available: false`, the same answer a file that
  // has aged off disk gets. Never a throw — see `resolveSourceFile`.
  if (path === null) return out;
  const isAgentFile = AGENT_FILE_RE.test(file);

  let launchPrompt: string | null = null;
  let lastAssistant: string | null = null;
  // Fallback path only: did ANY line of this file belong to the agent? "No lines"
  // and "lines but no prompt" are different stories to tell the user.
  let sawAgentLine = false;

  const handleLine = (line: string) => {
    const entry = parseEntry(line) as any;
    if (!entry) return;
    // Replayed parent-session lines (and sessionId-less meta lines) belong elsewhere.
    if (entry.sessionId !== sessionId) return;
    if (!isAgentFile && entry.agentId !== agentId) {
      // Not this agent's line — but the parent's tool_result for the launching
      // Task call carries the delegation prompt verbatim, the only prompt source
      // left when the agent's own lines are no longer in the file.
      const r = entry.toolUseResult;
      if (
        launchPrompt === null &&
        r && typeof r === "object" &&
        r.agentId === agentId &&
        typeof r.prompt === "string" && r.prompt.trim()
      )
        launchPrompt = r.prompt.trim();
      return;
    }
    sawAgentLine = true;
    if (entry.type === "user") {
      if (out.prompt === null) out.prompt = agentPromptText(entry);
      return;
    }
    if (entry.type !== "assistant") return;
    const content = entry.message?.content;
    if (Array.isArray(content))
      for (const b of content as any[])
        if (b?.type === "tool_use" && typeof b.name === "string" && b.name)
          out.toolCounts[b.name] = (out.toolCounts[b.name] ?? 0) + 1;
    const text = messageText(content, false);
    // Last assistant message WITH text wins — a trailing tool-only turn must not
    // blank out the report the turn before it.
    if (text && text.trim()) lastAssistant = text.trim();
  };

  // Only the fallback path can point at a main transcript, which reaches
  // ~100 MB — streaming that per click, for one agent's prompt, is not worth
  // it. Agent files are small and always read.
  const read = await readTranscriptLines(
    path,
    isAgentFile,
    opts.byteBudget ?? PROMPT_BYTE_BUDGET,
    handleLine,
  );
  // A refusal ships a fresh empty envelope, never what `out` holds.
  if (read !== "ok") return { ...empty(), reason: read };

  out.available = true;
  // Prompt and result are capped INDEPENDENTLY (either can be the long one), and
  // through a function boundary — the accumulators above are written only from
  // inside `handleLine`, which control-flow analysis cannot see, so reading them
  // directly here would narrow them to their `null` initializers.
  const prompt = capField(out.prompt ?? launchPrompt);
  const result = capField(lastAssistant);
  out.prompt = prompt.text;
  out.promptTruncated = prompt.truncated;
  out.result = result.text;
  out.resultTruncated = result.truncated;
  if (out.prompt === null)
    out.reason =
      !isAgentFile && !sawAgentLine
        ? // The rows say the agent ran here, but the file no longer holds a
          // single line of it — nothing to show, and nothing to blame on the
          // agent (it may well have been a long, expensive one).
          "no-agent-lines-in-transcript"
        : "no-prompt-in-agent-file";
  return out;
}

// --- One agent's ACTIVITY FEED ------------------------------------------------
//
// `collectAgentDetail` above answers "what was this agent asked, and what did it
// report". Everything from here to `collectAgentSteps` answers the next
// question: what did it actually DO in between — the ordered feed of narration
// lines and tool calls the agent sheet renders. Same file, same two modes, same
// fail-soft contract; a second pass rather than an extension of the first,
// because the prompt/report read runs on every bar click and this one only when
// the sheet is opened.

/**
 * Longest tool `input` / result preview one step of the LIST carries.
 *
 * Small on purpose: a step is a line in a feed, and the feed's job is to be
 * skimmable. The full text of any one step is a click away on
 * `/api/session-agent-step`, which re-reads the file and caps at
 * `PROMPT_TEXT_MAX` instead — so nothing is lost, it is just not all shipped at
 * once for an 892-step agent.
 */
export const STEP_PREVIEW_MAX = 600;

/**
 * Longest assistant-prose step. The list caps this far looser than a tool
 * preview because narration IS the story the feed tells, and the prototype's
 * full-fidelity profile (its `CAP_SAY`) is what the design was read against. The
 * prototype itself was deleted when the sheet landed; the number it justified is
 * the part worth keeping.
 */
export const STEP_SAY_MAX = 4_000;

/** The three step fields that carry a preview, and nothing else. */
type PreviewField = "text" | "input" | "out";

/**
 * The LIST cap each preview field is cut to — the one place the pairing is
 * spelled, so the eager (per-agent) and deferred (main-loop) paths cannot drift
 * into capping the same field differently. Single-step mode ignores it and caps
 * at `PROMPT_TEXT_MAX`, the one step being the whole response.
 */
const PREVIEW_CAP: Record<PreviewField, number> = {
  text: STEP_SAY_MAX,
  input: STEP_PREVIEW_MAX,
  out: STEP_PREVIEW_MAX,
};

/**
 * Total preview text one steps response will ship, across every step: 1M CHARS,
 * not 1 MB — this counts UTF-16 code units, so a feed full of non-ASCII output
 * is a larger response than the number suggests. Counting characters is the
 * point (it is what the caps it bounds are in); the name is the only thing that
 * ever claimed bytes.
 *
 * The per-step caps alone do not bound the response: 892 steps × 600 chars of
 * input × 600 of output is already megabytes before the prose. Once this is
 * spent, later steps keep their SKELETON (kind, timestamp, tool, summary,
 * duration, sizes, error flag) and lose only their previews, and the response
 * says so with `textOmitted: true` — a feed that is still complete as a
 * sequence, with the text it could not afford named rather than silently
 * missing.
 *
 * The spend LATCHES: the first preview that does not fit turns previews off for
 * every later step, rather than each step being tested on its own. Testing per
 * step is non-monotonic — a 4,000-char narration is refused and then a 40-char
 * one right after it fits, so previews reappear further down a feed that already
 * said it had run out, and the reader cannot tell a step that had nothing to
 * show from one that could not afford to.
 */
export const STEP_TEXT_BUDGET = 1024 * 1024;

/**
 * The `agent=` value that asks the two agent routes for the MAIN LOOP's own
 * feed instead of one subagent's.
 *
 * A sentinel rather than a second pair of routes, so the sheet the client
 * already has can open on the main loop without a second fetch path.
 *
 * Safe as a value because the store says so, not because of the id SHAPE: on
 * this box `SELECT COUNT(*) FROM messages WHERE agent_id = 'main'` is 0, so the
 * sentinel resolves to no agent. The shape argument an earlier version of this
 * comment made ("ids are 7-31 hex chars") is simply false — of the 8,527
 * distinct ids here, 8,220 are hex (7-17 chars) and 307 are `<kind>-<hex>`
 * labels (`aprompt_suggestion-8dee02`, `aside_question-e25e9bfc1a632730`;
 * 1,627 rows), so the id space holds prose-looking ids and a shape rule would
 * be resting on a coincidence. The COUNT is what makes this safe.
 *
 * ONE DEFINITION, in `webshared.ts` — the client needs the same string and that
 * file has no imports of its own, so the value crosses without dragging
 * `node:fs` into the browser bundle. Re-exported here under the name the routes
 * already read it by.
 */
export { MAIN_AGENT as MAIN_LOOP_AGENT } from "./webshared";

/**
 * KEPT bytes one main-loop feed request may read, SHARED across the session's
 * files: `streamTranscriptFiles`'s kept-prefix mode charges it per line, and
 * `isApiRequestLine` lines cost nothing. Raw size is bounded separately, by
 * `MAIN_LOOP_RAW_CEILING`. The measurements below predate the split, when a
 * file's whole size was charged.
 *
 * Its own constant and far below `PROMPT_BYTE_BUDGET`'s 256 MB, because this
 * read is on the click path: the sheet opens on it. Measured on this box
 * 2026-08-06, one fused pass per file: 12.4 MiB / 1,185 steps in 190-304 ms,
 * 27.1 MiB in 217-260 ms, 31.4 MiB in 503-548 ms, 98.5 MiB in 1.65-1.79 s. At
 * 256 MB the biggest transcripts here would put a multi-second stall behind a
 * click; at 16 MiB the slowest session that still fits answers, over the wire
 * and from a fresh process, in **350-373 ms p95** for `?steps=1` and
 * **284-321 ms p95** for a step expand (4 batches of 21 runs each, session
 * 62326f9a), inside the 400 ms the sheet budgets. Re-measured after the
 * single-step read stopped materializing previews it does not ship: the same
 * box, after a soak of 400 distinct sessions and ~1,200 requests in one
 * process, answers 318 ms p95 / 285 ms p95 at 359 MiB RSS — a browsing session
 * does not degrade the next click.
 *
 * What it costs: 6 of the 17,599 main transcripts on disk (0.034%, the smallest
 * of them 19.0 MiB) got no feed at all and answered `file-too-large`. The
 * corpus's p99 is 3.2 MiB, so the cap is nowhere near the ordinary session.
 * Measured 2026-10-18 over the 28,405 main transcripts here and in the macpro
 * mirror: charging whole files refused 18; charging kept bytes refuses 2 (67.8
 * and 98.5 MiB, past the raw ceiling) and cuts 10 to a prefix.
 */
export const MAIN_LOOP_BYTE_BUDGET = 16 * 1024 * 1024;

/**
 * The main-loop feed's raw ceiling as a multiple of its kept budget — what a
 * test-only `byteBudget` override scales the ceiling by.
 */
export const MAIN_LOOP_RAW_FACTOR = 4;

/**
 * Raw on-disk bytes one main-loop feed request may stream, shared across its
 * files — the bound on IO behind a click once api-request lines stopped being
 * charged. A file that would pass it is refused before a line is read. It is
 * one of three ways the main feed answers `file-too-large`: the other two are a
 * first kept line over the whole budget, and a kept-bytes cut that lands before
 * the first main-loop step.
 */
export const MAIN_LOOP_RAW_CEILING = MAIN_LOOP_RAW_FACTOR * MAIN_LOOP_BYTE_BUDGET;

/**
 * `12345` as `12,345` — thousands-grouped, and the SAME string on every host.
 *
 * `toLocaleString()` reads the server process's locale, so the identical
 * transcript would ship `12,345` here and `12.345` (or `12 345`, with a
 * non-breaking space) on a box started under a European locale. This text goes
 * INSIDE a payload field that tests pin and clients parse, so it must not depend
 * on how launchd happened to set LANG.
 */
function groupDigits(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Cut `s` at `n`, naming what was dropped inline.
 *
 * The count rides in the text rather than only in a sibling field because a
 * preview is read as prose: "… [4,211 more chars]" at the end of a Bash result
 * is the difference between a truncated output and one that looks like it
 * genuinely ended there. (`outChars` still carries the machine-readable size.)
 * Ported from the prototype, whose rendering this feed reproduces.
 *
 * The count is computed from the string actually KEPT, not from `n`:
 * `capPromptText` gives back `n - 1` chars when the cut would have split a
 * surrogate pair, and a banner saying one fewer char was dropped than really was
 * is the kind of off-by-one that only ever shows up on an emoji-heavy result.
 */
export function capStepText(s: string, n: number): string {
  if (s.length <= n) return s;
  const cut = capPromptText(s, n);
  return cut + `\n… [${groupDigits(s.length - cut.length)} more chars]`;
}

/**
 * The one line a tool call gets in the collapsed feed. Hand-written per tool
 * because the generic answer (JSON of the input) is unreadable exactly where it
 * matters most — a Bash step's story is its `description`, an Edit's is which
 * file moved, and neither survives being stringified.
 *
 * Ported VERBATIM from the campaign's prototype (since deleted), which is where
 * the summaries were read against real transcripts. Changing a case here changes
 * what thousands of already-reviewed prototype lines would have said —
 * `test/server.test.ts` pins the whole table rather than re-deriving it.
 */
export function toolSummary(name: string, input: any): string {
  const i = input ?? {};
  const f = (p: unknown) => (typeof p === "string" ? basename(p) : "");
  switch (name) {
    case "Bash":
      return String(i.description || i.command || "").split("\n")[0]!;
    case "Read":
      return f(i.file_path) + (i.offset ? ` @${i.offset}` : "");
    case "Edit":
      return f(i.file_path);
    case "Write":
      return f(i.file_path);
    case "Grep":
      return `/${i.pattern}/ ${i.path ? f(i.path) : ""}`.trim();
    case "Glob":
      return String(i.pattern ?? "");
    case "Skill":
      return String(i.skill ?? "");
    case "Task":
    case "Agent":
      return String(i.description ?? "");
    case "WebFetch":
    case "WebSearch":
      return String(i.url ?? i.query ?? "");
    case "TodoWrite":
      return Array.isArray(i.todos) ? `${i.todos.length} items` : "";
    default: {
      const s = JSON.stringify(i);
      return s.length > 90 ? s.slice(0, 90) + "…" : s;
    }
  }
}

/**
 * A path under an agent's own git worktree, as `…/.claude/worktrees/<name>/` —
 * or that root itself, with or without its trailing slash.
 *
 * Worktree agents do all their work inside a private checkout, so EVERY file
 * they touched shares a ~70-character prefix that says nothing except "this ran
 * in a worktree" — and, worse, one that differs per agent, so the same
 * `src/store.ts` reads as a different file in two agents' sheets. Cut wherever
 * it appears (greedy, so a nested checkout resolves to the innermost one).
 */
const WORKTREE_PREFIX_RE = /.*\/\.claude\/worktrees\/[^/]+(?:\/|$)/;

/**
 * `WORKTREE_PREFIX_RE` applied, with the worktree ROOT itself mapped to `"."`.
 *
 * A `file_path` that is the root and nothing else (a `Read` of the checkout
 * directory) strips to the empty string, and the two obvious answers are both
 * wrong: an empty `path` is not a file name a client can render, and keeping the
 * original leaks the exact `.claude/worktrees/<name>` string the strip exists to
 * remove — and drags it into the common-prefix computation, where a single such
 * path shares no directory with anything and silently costs every OTHER path its
 * shortening. `"."` is the directory it actually names.
 */
function stripWorktree(path: string): string {
  const cut = path.replace(WORKTREE_PREFIX_RE, "");
  return cut === "" ? "." : cut;
}

/**
 * A raw `file_path` with trailing slashes removed, so a directory-shaped path
 * cannot shorten to nothing.
 *
 * `"/repo/src/"` has an empty BASENAME, which `commonDirPrefix` reads as "the
 * whole thing is a directory" and `basename()` renders as the empty string — a
 * blank row in `files[]` and a blank `path` on a step. Trailing slashes carry no
 * information here, so they go before anything else looks at the path. A bare
 * `"/"` is kept as `"/"`, being the one path that is all slash.
 */
export function normalizeRawPath(p: string): string {
  const s = p.replace(/\/+$/, "");
  return s === "" ? "/" : s;
}

/**
 * The longest DIRECTORY prefix every path shares, with its trailing slash, or
 * `""` when they share none.
 *
 * Directory, never character: a character-wise common prefix of
 * `src/server.ts` and `src/store.ts` is `src/s`, which renders the two files as
 * `erver.ts` and `tore.ts` — a shortening that has silently corrupted file names
 * in every hand-rolled version of this. Segments, and only whole ones.
 *
 * The basename is excluded from the comparison, so what is cut is always a
 * directory and every path keeps at least its own name. A single file therefore
 * yields its whole directory as the prefix, which is the consistent answer (and
 * the one the tests pin).
 *
 * A shared leading `""` — which is what "every path is absolute" splits to — is
 * NOT a common directory. Left alone it yields the prefix `"/"`, cutting the
 * leading slash off every path and turning `/etc/hosts` into `etc/hosts`: a
 * relative-looking path that is a different file. That hit 757 of the 8,442
 * agents with a feed on this box, 9.0% (measured 2026-08-04): absolute paths
 * under `/Users/…` and `/private/tmp/…` in the same feed share exactly that
 * empty first segment and nothing else.
 */
export function commonDirPrefix(paths: readonly string[]): string {
  // Seeded from the first path rather than a null sentinel: "no paths" is the
  // only empty answer, and it is already handled.
  if (paths.length === 0) return "";
  let common = paths[0]!.split("/").slice(0, -1);
  for (const p of paths.slice(1)) {
    const dirs = p.split("/").slice(0, -1);
    let i = 0;
    while (i < common.length && i < dirs.length && common[i] === dirs[i]) i++;
    common = common.slice(0, i);
    if (common.length === 0) break;
  }
  // `[""]` is the root, not a directory anyone shares — see above.
  if (common.length === 0 || (common.length === 1 && common[0] === "")) return "";
  return common.join("/") + "/";
}

/** One step of an agent's activity feed. */
export interface AgentStep {
  /** An assistant text block, or one `tool_use`. */
  kind: "say" | "tool";
  /** Wall-clock of the transcript line this step came from. */
  ts: string;
  /**
   * `say` only: the prose, capped at `STEP_SAY_MAX`. Absent when the response
   * text budget was already spent — `textChars` still says how much there was.
   */
  text?: string;
  /**
   * `say` only: the prose's FULL length in chars, always present.
   *
   * The narration counterpart of `outChars`, and it exists for the budget-starved
   * case: a `say` step that lost its `text` would otherwise degrade to a bare
   * `{ kind, ts }` — a blank row in the feed with nothing to say about itself.
   * With this the client renders "narration omitted (4,211 chars)", which is a
   * fact rather than a gap.
   */
  textChars?: number;
  /** `tool` only: the tool's name, verbatim (MCP tools name themselves). */
  tool?: string;
  /** `tool` only: `toolSummary`'s one line. */
  summary?: string;
  /** `tool` only: the input, pretty-printed JSON, capped. */
  input?: string;
  /** `tool` only: head of the result. Absent when no result ever arrived. */
  out?: string;
  /** `tool` only: the result's FULL length in chars, so a cap is a visible fact. */
  outChars?: number;
  /** `tool` only, and only when the result was an error. */
  err?: true;
  /** `tool` only: ms from the call to its result landing. */
  durMs?: number;
  /** `tool` only: the tool's `file_path`, shortened exactly like `files[]`. */
  path?: string;
  /**
   * Output tokens billed on this step's API TURN — on the turn's first step only.
   *
   * A turn is one `message.id`, which is NOT one transcript line: the writer
   * emits one line per content block, all repeating the turn's input/cache usage,
   * with `output_tokens` a stub (usually 1) on every line but the last. 101,901
   * of the 140,449 agent turns on this box span more than one line — 72.6% —
   * so attributing per line re-charges the turn's cached input per block.
   * Measured 2026-08-04 over every agent transcript here: the per-line sum came
   * to 1.81× the true total. This is the turn's FINAL output count, charged once.
   */
  outTok?: number;
  /** …and that whole turn's cost, charged to the same single step. */
  costUSD?: number;
}

/** One file the agent touched, with what it did to it. */
export interface AgentFileOps {
  path: string;
  reads: number;
  edits: number;
  writes: number;
}

/** One agent's activity feed, as `/api/session-agent?steps=1` returns it. */
export interface AgentSteps {
  /** False when the transcript file is missing, unreadable or too large to read. */
  available: boolean;
  /**
   * Why there is nothing to show. Callers must tolerate `undefined` even when
   * `available` is false: an unresolvable relative source key is a fourth
   * outcome with no reason to give (see `resolveSourceFile`).
   */
  reason?: string;
  steps: AgentStep[];
  /**
   * Files the agent READ, EDITED or WROTE, rolled up and shortened; most-written
   * first. A tool that merely carries a `file_path` (a `NotebookEdit`, an MCP
   * call) is not one of those three and gets no row here — it would be a `0/0/0`
   * one — though its step still carries its `path`.
   */
  files: AgentFileOps[];
  /**
   * The directory cut off every `files[].path` and `steps[].path`, if any.
   * Never `"/"`: the root is not a shared directory, and cutting it would turn
   * every absolute path into a relative-looking one naming a different file.
   */
  filesPrefix?: string;
  toolCounts: Record<string, number>;
  /** Tool results that came back flagged `is_error`. */
  errors: number;
  /**
   * How many THINKING BLOCKS the agent produced. The canonical definition of
   * this field — the README and the tests point here rather than restating it.
   *
   * A response-level count, and a count of blocks rather than of steps, because
   * a thinking block is not a step: it has no rendered content here (this route
   * deliberately does not serve thinking prose, which only 237 blocks carry
   * anyway). The client renders the total as the `thought ×N` pill on the
   * sheet's header, next to the tool histogram.
   *
   * Every thinking block sits on its own transcript line, so "blocks" and
   * "thinking lines" are the same number. What it is NOT is a count of API TURNS
   * that involved thinking, which is what the name suggests and what an earlier
   * version of this comment claimed: turns are `message.id` and one turn spans
   * several lines, so thinking shares its turn with text or a tool call almost
   * always — not almost never.
   *
   * One snapshot, 2026-08-04, over all 8,584 agent transcripts on this box:
   * 39,193 thinking blocks on 39,193 lines (0 lines carrying two), 237 of them
   * with prose, and of the 38,733 TURNS containing thinking, 38,705 also
   * contained text or a tool call. The name is kept for the field's wire
   * compatibility; the meaning is the one written here.
   */
  thinkTurns: number;
  /**
   * Set when the response text budget ran out: from that point on every step
   * keeps its skeleton and loses its previews. Latched — see `STEP_TEXT_BUDGET`.
   */
  textOmitted?: true;
  /**
   * MAIN-LOOP MODE ONLY (`collectMainLoopFeed`), where they are always set —
   * `MainLoopFeed` below is the same shape with them required. Optional here so
   * a per-agent feed, which has no file LIST and no shared budget to report on,
   * stays byte-identical to what it has always been.
   */
  result?: string | null;
  resultTruncated?: boolean;
  truncation?: { byBytes: boolean };
  filesMissing?: number;
  filesRead?: number;
}

/**
 * The main loop's feed: one session's whole `agent_id IS NULL` history, folded
 * out of a LIST of transcript files in a single pass.
 *
 * Fused rather than the agent path's two concurrent collectors: on a main
 * transcript `collectAgentDetail` + `collectAgentSteps` is two whole-file reads
 * of the same ~10 MB, and everything the detail half owns except the delegation
 * prompt (which the main loop does not have — `prompt` is null by design) falls
 * out of the steps read anyway.
 *
 * `truncation`/`filesMissing`/`filesRead` are the same three facts
 * `/api/session-tools` and `/api/session-prompts` already publish about a
 * multi-file read, and mean the same things here. There is deliberately no
 * "files skipped" count: `streamTranscriptFiles` does not report one, and it
 * cannot be derived — a file that failed PART-WAY through sets `byBytes` and
 * counts as READ, so `files - read - missing` would be 0 with lines missing.
 */
export interface MainLoopFeed extends AgentSteps {
  /** The main loop's last prose message, capped — the agent route's `result`. */
  result: string | null;
  resultTruncated: boolean;
  /** Some of the history was never read: a file was skipped or failed part-way. */
  truncation: { byBytes: boolean };
  filesMissing: number;
  /** 0 with files present means total loss — the feed is `available: false`. */
  filesRead: number;
}

/** Which history a feed read is folding, and out of what. */
type FeedSource =
  | { kind: "agent"; file: string; agentId: string }
  | { kind: "main"; files: string[] };

/** What both feed entry points below accept. */
interface FeedOpts {
  /**
   * Overridable only so tests can exercise a size guard without writing a
   * 256 MB (or 16 MB) fixture; the endpoints use the constants.
   */
  byteBudget?: number;
  sourceBase?: string;
  textBudget?: number;
  fullStep?: number;
  /**
   * MAIN MODE: this caller ships no `steps[]` at all, so no preview is ever
   * capped, serialized or held. The skeletons are still built — `toolCounts`,
   * `result`, `errors` and the reason all fall out of the same walk — but the
   * preview machinery is skipped whole.
   *
   * The `agent=main` detail call (`/api/session-agent` WITHOUT `?steps=1`) is
   * the only caller: it keeps `result` + `toolCounts` and discards the feed,
   * and before this it paid a `JSON.stringify` per tool call to build previews
   * it then threw away.
   */
  skipPreviews?: boolean;
}

/**
 * Read ONE subagent's activity feed — every narration line and tool call, in
 * order — out of the transcript the store resolved for it.
 *
 * Streams the file ONCE, and shares everything structural with
 * `collectAgentDetail` above: the same `resolveSourceFile` two-mode resolution
 * (agent file vs. main-transcript fallback, decided by `AGENT_FILE_RE` on the
 * basename), the same `sessionId` guard against replayed parent lines, the same
 * `PROMPT_BYTE_BUDGET` size guard on the fallback path, and the same fail-soft
 * contract — an unreadable file is `available: false`, never a throw.
 *
 * `opts.fullStep` is the single-step mode behind `/api/session-agent-step`: the
 * step at that index gets its input and result at `PROMPT_TEXT_MAX` and is
 * exempt from the response text budget, because it is the only thing being
 * returned. Every other step is still BUILT — the index a client read off the
 * list has to be the index it can ask for — but skips its previews entirely,
 * since the route returns one step and capping the other 891 produces nothing
 * but garbage.
 */
export async function collectAgentSteps(
  file: string,
  sessionId: string,
  agentId: string,
  opts: FeedOpts = {},
): Promise<AgentSteps> {
  return collectFeed({ kind: "agent", file, agentId }, sessionId, opts);
}

/**
 * The MAIN LOOP's own activity feed, over the session's whole file list.
 *
 * Same fold as `collectAgentSteps` — one shared body, so a step's index means
 * exactly the same thing to `/api/session-agent` and `/api/session-agent-step`
 * — with three differences, each of which is why this is a list read and not a
 * filter change:
 *
 *  - **Which lines count.** A main-loop line is one with NO `agentId`. An
 *    `isSidechain` line without one stays IN: `parse.ts` bills its usage row to
 *    the main loop (it falls back to `agentIdFromPath`, null for a main
 *    transcript), so dropping its tools here would put one line's cost and its
 *    tool calls in two different panels. Same rule `collectSessionTools` counts
 *    by.
 *  - **A LIST under a shared budget** (`streamTranscriptFiles`), deduped by
 *    entry uuid, because a fork/resume replays its parent's lines verbatim into
 *    the second file. Not a theoretical case: every one of session 2d222481's
 *    363 first-file lines and every one of 77e08c31's 671 reappears in the
 *    second file, so an undeduped read of 77e08c31 would ship 871 steps for the
 *    537 that happened.
 *  - **`files` are passed EARLIEST-STARTING first**, the opposite of the order
 *    the prompt/tools readers pass, in kept-prefix mode so a squeeze leaves a
 *    PREFIX of the session rather than a feed with a hole in it. See the call
 *    site.
 *
 * `prompt` has no counterpart for the main loop and is the caller's `null`; the
 * `result` and `toolCounts` the agent route gets from `collectAgentDetail` fall
 * out of this pass instead, so the main loop's sheet costs ONE read of the
 * session's files (up to `MAIN_LOOP_RAW_CEILING` raw) rather than two.
 */
export async function collectMainLoopFeed(
  files: string[],
  sessionId: string,
  opts: FeedOpts = {},
): Promise<MainLoopFeed> {
  // Every field `MainLoopFeed` adds is written on every main-mode path below,
  // including the early `filesRead === 0` return.
  return (await collectFeed({ kind: "main", files }, sessionId, opts)) as MainLoopFeed;
}

async function collectFeed(
  source: FeedSource,
  sessionId: string,
  opts: FeedOpts = {},
): Promise<AgentSteps> {
  // Built fresh twice: once to fold into, once for a refusal after a cut.
  const empty = (): AgentSteps => ({
    available: false,
    steps: [],
    files: [],
    // Prototype-less for the same reason `collectAgentDetail`'s histogram is:
    // tool names are third-party strings, and one literally called `__proto__`
    // must land as a plain own key rather than mutate Object.prototype.
    toolCounts: Object.create(null),
    errors: 0,
    thinkTurns: 0,
  });
  const out = empty();
  const mainLoop = source.kind === "main";
  let path: string | null = null;
  let isAgentFile = false;
  if (source.kind === "agent") {
    path = resolveSourceFile(opts.sourceBase, source.file);
    // Unresolvable relative key: `available: false` with NO reason, exactly as
    // `collectAgentDetail` answers it. Never a throw — see `resolveSourceFile`.
    if (path === null) return out;
    isAgentFile = AGENT_FILE_RE.test(source.file);
  } else {
    out.result = null;
    out.resultTruncated = false;
    out.truncation = { byBytes: false };
    out.filesMissing = 0;
    out.filesRead = 0;
  }

  const textBudget = opts.textBudget ?? STEP_TEXT_BUDGET;
  let textUsed = 0;
  /**
   * Charge a preview to the response budget, or give it up and say so.
   *
   * Latched: the first refusal turns previews off for good. See
   * `STEP_TEXT_BUDGET` for why a per-step test is the wrong shape.
   */
  const budgeted = (s: string): string | undefined => {
    if (!s) return undefined;
    if (out.textOmitted || textUsed + s.length > textBudget) {
      out.textOmitted = true;
      return undefined;
    }
    textUsed += s.length;
    return s;
  };
  /** Single-step mode: one step is being asked for, at full length. */
  const singleStep = opts.fullStep !== undefined;
  const isFull = (index: number) => singleStep && index === opts.fullStep;
  /**
   * A held preview's raw value as the text it ships as. `input` is the only
   * field that is not already a string, and serializing it is the expensive
   * half of a preview — which is why the raw object is what main mode holds.
   */
  const render = (field: PreviewField, raw: unknown): string =>
    field === "input" ? JSON.stringify(raw ?? {}, null, 1) : ((raw as string) ?? "");
  /**
   * The preview a step ships, or `undefined` for none — the AGENT path, where a
   * step's build index is already its final index.
   *
   * Three modes in one place: the asked-for step of a single-step read gets
   * `PROMPT_TEXT_MAX` and no budget, every OTHER step of that read gets nothing
   * at all (the route returns one step, so capping and budgeting the other 891 is
   * work whose only output is discarded), and a list read gets `PREVIEW_CAP`
   * charged to the response budget.
   */
  const preview = (index: number, field: PreviewField, raw: unknown): string | undefined => {
    if (isFull(index)) return capStepText(render(field, raw), PROMPT_TEXT_MAX) || undefined;
    if (singleStep) return undefined;
    return budgeted(capStepText(render(field, raw), PREVIEW_CAP[field]));
  };
  /**
   * MAIN MODE: each BUILD index's previews, held until the ts sort below has
   * fixed the final order. Parallel to `out.steps` as it is built, so the sort's
   * own `order` array is the lookup — no per-step Map entry, and no identity key
   * on an object that is about to be moved.
   *
   * Both things `preview` decides — which step is `fullStep`, and which steps
   * the latched text budget can still afford — are decided BY INDEX, and in
   * main mode a step's build index is not its final index (files are merged and
   * re-sorted). Charging during the stream would hand the full text to whatever
   * step happened to be built at that index and spend the budget in file order
   * rather than in reading order, so both are deferred to `settle` instead.
   *
   * Empty and untouched in agent mode, where nothing is deferred at all.
   */
  const deferred: Partial<Record<PreviewField, unknown>>[] = [];
  const setPreview = (
    step: AgentStep,
    field: PreviewField,
    index: number,
    raw: unknown,
  ): void => {
    if (!mainLoop) {
      step[field] = preview(index, field, raw);
      return;
    }
    if (opts.skipPreviews) return;
    // What is HELD differs by mode, and that is the point:
    //  - a LIST read holds the capped text (≤600 chars a field, cheap to keep
    //    for thousands of steps, and the serialization has to happen anyway);
    //  - a SINGLE-STEP read holds the RAW value, because all but one of these
    //    records is about to be dropped unread. Capping and `JSON.stringify`-ing
    //    the other 1,184 allocated a second copy of the whole transcript per
    //    expand click — which is what a long-lived server browsing hundreds of
    //    large sessions was paying in GC.
    (deferred[index] ??= {})[field] = singleStep
      ? raw
      : capStepText(render(field, raw), PREVIEW_CAP[field]);
  };
  /**
   * MAIN MODE: `preview`'s tail, run once the FINAL index is known. In
   * single-step mode this is reached for the asked step alone — every other
   * record is skipped where it lies, unrendered.
   */
  const settle = (step: AgentStep, field: PreviewField, index: number, held: unknown): void => {
    const s = singleStep ? capStepText(render(field, held), PROMPT_TEXT_MAX) : (held as string);
    if (isFull(index)) step[field] = s || undefined;
    else if (!singleStep) step[field] = budgeted(s);
  };

  // WORKTREE-STRIPPED `file_path` per file, in first-touch order — the common
  // prefix needs the WHOLE list, so that second cut cannot happen until the
  // stream is done. Keyed on the stripped path, not the raw one: two worktree
  // roots holding the same `src/store.ts` are one file in this rollup, and
  // keying raw would emit the same shortened path on two rows.
  const fileOps = new Map<string, { reads: number; edits: number; writes: number }>();
  /** Steps carrying a path, already stripped, so the same cut can be applied. */
  const pathSteps: { step: AgentStep; path: string }[] = [];
  // tool_use id -> the step still waiting for its result, so a result can fill
  // in the duration and output preview of the call that made it. A repeated
  // tool_use id overwrites (0 occurrences in this corpus); the older call then
  // keeps its skeleton and loses only its result, which is the same answer a
  // never-answered call already gets.
  const pending = new Map<string, { step: AgentStep; index: number; at: number }>();
  // Fallback path only: did ANY line of this file belong to the agent?
  let sawAgentLine = false;
  /**
   * MAIN MODE: uuids already folded, so a fork's replayed prefix is not read
   * twice. Only when there is more than one file — a replay happens at
   * whole-file granularity, so within one file no line repeats — which is the
   * same rule and the same cost `collectSessionTools` documents.
   */
  const seen: Set<string> | null =
    mainLoop && source.files.length > 1 ? new Set() : null;
  /**
   * MAIN MODE: the main loop's last prose, with the TIMESTAMP that makes it the
   * last. Not simply "the last one read": across a fork boundary the older file
   * can still be holding lines stamped after the newer file's first ones (see
   * the sort below), and the closing message is the chronologically last, not
   * the last in file order.
   */
  // A holder rather than a bare `let`: it is written only from inside
  // `handleLine`, which control-flow analysis cannot see, so a nullable local
  // would narrow to its `null` initializer at the read below.
  const lastSaid: { ts: string; text: string | null } = { ts: "", text: null };

  /**
   * The API turn currently being read, as `message.id`, and the one step its
   * whole cost is charged to.
   *
   * A turn is NOT a transcript line. The writer emits one line per content
   * block, every line of the turn repeating the SAME `input_tokens` /
   * `cache_read_input_tokens` and carrying `output_tokens` as a stub (typically
   * 1 or 5) on all but the last, where the real count lands. Charging per line
   * therefore bills the turn's cached input once per block: measured on the
   * acceptance agent (a90d49e22f80caafe, 475 lines) 77 of its 180 turns span
   * more than one line and the per-line sum is $19.63 against a true $16.29,
   * 1.21×. Across all 8,442 agent feeds on this box the per-line sum is
   * 1.81× ($17,817 against $9,869), 7,546 of them overcharged, worst 33×.
   *
   * So: one attribution per `message.id`, onto the FIRST step that turn emitted,
   * recomputed as later lines of the same turn arrive (the real `output_tokens`
   * only shows up on the last of them, and the steps array is in memory, so a
   * retroactive update is just an assignment). A turn that emitted NO step —
   * thinking only, 46 of the acceptance agent's — carries no attribution at all:
   * there is nothing to hang it on, and the session totals come from the store,
   * never from this feed.
   */
  let turnId: string | null = null;
  let turnStep: AgentStep | null = null;
  let turnModel = "";
  const turnTokens = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
  };
  /** Write the turn-so-far onto the step carrying it, if one has been emitted. */
  const chargeTurn = () => {
    if (!turnStep) return;
    turnStep.outTok = turnTokens.output;
    turnStep.costUSD = costForTokens(turnModel, turnTokens);
  };

  const handleLine = (line: string) => {
    const entry = parseEntry(line) as any;
    if (!entry) return;
    // Replayed parent-session lines (and sessionId-less meta lines) belong elsewhere.
    if (entry.sessionId !== sessionId) return;
    if (mainLoop) {
      // A line carrying an agentId is a delegated agent's turn, which the
      // per-agent panel owns. `isSidechain` WITHOUT an agentId is the main
      // loop's — see the doc comment on `collectMainLoopFeed`.
      //
      // TRUTHINESS, not `!= null`: an `agentId: ""` line is the main loop's
      // everywhere else. `parse.ts` takes a falsy `agentId` as no id at all and
      // falls back to `agentIdFromPath` (null for a main transcript), so its
      // usage row is the main loop's, and `collectSessionTools` counts its
      // tools in the main histogram on the same truthiness test. Testing for
      // null here would hide steps the session's own tool panel counts.
      if (entry.agentId) return;
      if (alreadyFolded(seen, entry)) return;
    } else {
      if (!isAgentFile && entry.agentId !== source.agentId) return;
      sawAgentLine = true;
    }

    if (entry.type === "user") {
      const content = entry.message?.content;
      if (!Array.isArray(content)) return;
      for (const b of content as any[]) {
        if (b?.type !== "tool_result") continue;
        const p = pending.get(b.tool_use_id);
        if (!p) continue;
        pending.delete(b.tool_use_id);
        const text = messageText(b.content, false) ?? "";
        p.step.outChars = text.length;
        // Placeholder, for the same reason `text`/`input` have one below: main
        // mode ships this preview after the sort, and without the key being
        // created here the field would serialize AFTER `err`/`durMs` and a
        // main-mode step would not match an agent-mode one key for key.
        p.step.out = undefined;
        setPreview(p.step, "out", p.index, text);
        if (b.is_error) {
          p.step.err = true;
          out.errors++;
        }
        const at = Date.parse(entry.timestamp);
        // Clamped at 0: a transcript's timestamps are wall-clock and a result
        // line has been seen stamped a millisecond BEFORE its own call.
        if (Number.isFinite(at) && Number.isFinite(p.at))
          p.step.durMs = Math.max(0, at - p.at);
      }
      return;
    }
    if (entry.type !== "assistant") return;
    if (mainLoop) {
      // The `result` half of the fused read: the main loop's LAST prose, same
      // "last assistant message with text wins" rule `collectAgentDetail` uses,
      // resolved on the timestamp rather than on read order. Taken from the raw
      // content (like `collectAgentDetail`), so a string-content line counts
      // even though it emits no step.
      const said = messageText(entry.message?.content, false)?.trim();
      if (said) {
        // A line with NO timestamp inherits the one currently winning, so it
        // wins on READ ORDER — which is what `collectAgentDetail`
        // (last-read-wins) would have answered, and the only sane reading of an
        // undated closing message. Comparing a bare "" against a real stamp
        // would have made a final, unstamped assistant line unable to beat any
        // predecessor, and the report would silently be the previous one.
        const stamp = typeof entry.timestamp === "string" ? entry.timestamp : "";
        const ts = stamp || lastSaid.ts;
        if (lastSaid.text === null || ts >= lastSaid.ts) {
          lastSaid.ts = ts;
          lastSaid.text = said;
        }
      }
    }
    const content = entry.message?.content;
    if (!Array.isArray(content)) return;

    if ((content as any[]).some((b) => b?.type === "thinking")) out.thinkTurns++;

    // Which API turn this line belongs to. A line with no `message.id` is its
    // OWN turn (`null` would merge every such line into one): the id is what
    // makes two lines the same billed response, and without it there is no
    // evidence they are.
    const id = entry.message?.id;
    const lineTurn = typeof id === "string" && id ? id : null;
    if (lineTurn === null || lineTurn !== turnId) {
      turnId = lineTurn;
      turnStep = null;
      turnModel = entry.message?.model ?? "";
      turnTokens.input = 0;
      turnTokens.output = 0;
      turnTokens.cacheRead = 0;
      turnTokens.cacheWrite5m = 0;
      turnTokens.cacheWrite1h = 0;
    }
    // Folded with `max` rather than overwritten or summed: the input/cache
    // figures REPEAT identically on every line of a turn (so max is that value,
    // and summing would multiply it by the block count), while `output_tokens`
    // is a stub on all but the last line (so max is the real total, which on
    // this corpus is always the last line's).
    const u = entry.message?.usage ?? {};
    turnTokens.input = Math.max(turnTokens.input, u.input_tokens ?? 0);
    turnTokens.output = Math.max(turnTokens.output, u.output_tokens ?? 0);
    turnTokens.cacheRead = Math.max(turnTokens.cacheRead, u.cache_read_input_tokens ?? 0);
    turnTokens.cacheWrite5m = Math.max(
      turnTokens.cacheWrite5m,
      u.cache_creation?.ephemeral_5m_input_tokens ?? 0,
    );
    turnTokens.cacheWrite1h = Math.max(
      turnTokens.cacheWrite1h,
      u.cache_creation?.ephemeral_1h_input_tokens ?? 0,
    );

    for (const b of content as any[]) {
      const index = out.steps.length;
      let step: AgentStep | null = null;
      if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) {
        const say = b.text.trim();
        step = {
          kind: "say",
          ts: entry.timestamp,
          // Placeholder, so the key order of the shipped step does not depend on
          // whether the preview was charged now or after the sort.
          text: undefined,
          // Skeleton, so a step whose prose the budget refused is still a row
          // that says how much prose there was.
          textChars: say.length,
        };
        setPreview(step, "text", index, say);
      } else if (b?.type === "tool_use" && typeof b.name === "string" && b.name) {
        out.toolCounts[b.name] = (out.toolCounts[b.name] ?? 0) + 1;
        step = {
          kind: "tool",
          ts: entry.timestamp,
          tool: b.name,
          summary: toolSummary(b.name, b.input),
          input: undefined,
        };
        // The RAW input, not its JSON: serializing it is `render`'s job, and in
        // single-step main mode that job is done for one step instead of all of
        // them.
        setPreview(step, "input", index, b.input ?? {});
        const raw = b.input?.file_path;
        if (typeof raw === "string" && raw) {
          // Stripped once, here, and used for both the rollup key and the step:
          // the strip is per-path and unconditional, so doing it twice later is
          // the same answer for twice the regex.
          const p = stripWorktree(normalizeRawPath(raw));
          pathSteps.push({ step, path: p });
          // …but only the three tools that OPEN a file get a `files[]` row. A
          // NotebookEdit, an MCP call or a Bash input that happens to carry a
          // `file_path` would otherwise land as a dead `0/0/0` row — a file the
          // agent is claimed to have touched in no way at all. The step keeps its
          // `path` regardless: that one is "which file this call was about".
          if (b.name === "Read" || b.name === "Edit" || b.name === "Write") {
            const rec = fileOps.get(p) ?? { reads: 0, edits: 0, writes: 0 };
            if (b.name === "Read") rec.reads++;
            else if (b.name === "Edit") rec.edits++;
            else rec.writes++;
            fileOps.set(p, rec);
          }
        }
        if (typeof b.id === "string")
          pending.set(b.id, { step, index, at: Date.parse(entry.timestamp) });
      }
      if (!step) continue;
      out.steps.push(step);
      if (!turnStep) turnStep = step;
    }
    // After the loop, so a turn whose first step arrives on THIS line is charged
    // now, and one whose first step arrived earlier is re-charged with the
    // output count this line just contributed.
    chargeTurn();
  };

  if (mainLoop) {
    // EARLIEST-STARTING first, the opposite of what the prompt/tools readers
    // pass: the budget is spent in list order, so newest-first is what makes a
    // squeeze drop the OLDEST history, and a feed has to read forwards. Ordered
    // this way, a squeeze drops the NEWEST part of a session — deliberate, since
    // a feed that starts in the middle of a session is unreadable.
    //
    // Kept-prefix mode (the raw-ceiling argument) is the other half of that,
    // and it is what keeps the dropped part a TAIL. Without it the helper steps over the file that did not fit
    // and reads the ones behind it, which on an earliest-first list is either a
    // feed that opens mid-session (first file skipped) or one with a silent
    // hole in it (a middle file skipped) — both shipped `available: true` with
    // nothing in the payload saying so. With it, whatever came back is a PREFIX
    // of the session: a first file refused at the raw ceiling leaves
    // `filesRead === 0` and answers `file-too-large` below, and a budget that
    // runs out later — mid-file included — leaves a truncated tail flagged
    // `truncation.byBytes`.
    //
    // No `onFileEnd`: the per-file state a collector would flush there
    // (`pending`, the turn accumulator) must SURVIVE a file boundary here. A
    // resumed session's `tool_result` routinely lands in the next file from its
    // `tool_use`, and the uuid dedup means only one copy of each is read, so
    // clearing at the boundary would strip those calls of their results.
    const read = await streamTranscriptFiles(
      source.files,
      opts.byteBudget ?? MAIN_LOOP_BYTE_BUDGET,
      handleLine,
      undefined,
      opts.sourceBase,
      opts.byteBudget === undefined ? MAIN_LOOP_RAW_CEILING : opts.byteBudget * MAIN_LOOP_RAW_FACTOR,
    );
    out.truncation = { byBytes: read.byBytes };
    out.filesMissing = read.filesMissing;
    out.filesRead = read.filesRead;
    if (read.filesRead === 0) {
      // Nothing was read at all. Over the cap and gone are different stories:
      // one is a session too big for the click path, the other a transcript that
      // aged off disk. A PARTIAL read is neither — it stays `available` and says
      // so with `truncation.byBytes`.
      out.reason = read.byBytes ? "file-too-large" : "file-missing";
      return out;
    }
    out.available = true;
  } else {
    // Only the fallback path can point at a main transcript, which reaches
    // ~100 MB. Agent files are small and always read.
    const read = await readTranscriptLines(
      path as string,
      isAgentFile,
      opts.byteBudget ?? PROMPT_BYTE_BUDGET,
      handleLine,
    );
    // A refusal ships a fresh empty envelope, never what `out` holds.
    if (read !== "ok") return { ...empty(), reason: read };
    out.available = true;
  }

  if (mainLoop) {
    // FILE ORDER IS NOT TIME ORDER. The files are read earliest-starting first
    // and each one is written in append order, but a fork's second file replays
    // the parent's prefix and then continues from BEFORE where the parent's own
    // file stops: measured 2026-08-06 over the 13 readable multi-file main
    // sessions on this box, 9 of them step backwards at the file boundary — by
    // 30 s at best and by 26 h on session 77e08c31.
    //
    // A single-file session does not move: every intra-file inversion in that
    // corpus is on a `user` line, and a user line emits no step.
    //
    // Plain string compare on ISO timestamps (locale collation would reorder
    // them), with the build index as an explicit tiebreak so equal timestamps
    // keep the order they were read in, and a step with no timestamp of its own
    // inherits the previous one rather than being flung to the front.
    //
    // What this ACCEPTS: two fork branches whose spans overlap come out
    // interleaved, a chronology of the session rather than two separate
    // stories. That is the trade for a feed that reads forward in time, and it
    // is the intended one — file order, the alternative, puts a resumed
    // segment's opening 26 h before the line above it.
    let carried = "";
    const keys = out.steps.map(
      (s) => (carried = typeof s.ts === "string" && s.ts ? s.ts : carried),
    );
    const order = out.steps.map((_, i) => i);
    order.sort((a, b) => (keys[a] < keys[b] ? -1 : keys[a] > keys[b] ? 1 : a - b));
    const sorted = order.map((i) => out.steps[i]);
    out.steps = sorted;
    // …and only now is a step's index final, so only now can the single-step
    // pick and the response text budget be settled. See `deferred`, which is
    // indexed by BUILD index — `order[i]` is exactly that.
    //
    // Ascending, because the text budget latches in the order it is charged,
    // and that order is the reader's. In single-step mode all but one iteration
    // is a `continue`: the other records are dropped without ever being capped
    // or serialized.
    for (let i = 0; i < sorted.length; i++) {
      if (singleStep && !isFull(i)) continue;
      const rec = deferred[order[i]!];
      if (!rec) continue;
      const step = sorted[i]!;
      for (const field of ["text", "input", "out"] as const)
        if (rec[field] !== undefined) settle(step, field, i, rec[field]);
    }
    const result = capField(lastSaid.text);
    out.result = result.text;
    out.resultTruncated = result.truncated;
  }

  // Shortening, in two independent passes and in this order: the worktree strip
  // first (done per path as it was read), then the common-directory cut over
  // what the strip left. Doing it the other way round would compute the prefix
  // over paths that all share a worktree root and cut nothing useful.
  //
  // The prefix is computed over every path the response will SHIP — `files[]`
  // keys and each step's own — because it is cut off all of them, and a step
  // path outside it (a `NotebookEdit`, which gets no `files[]` row) would
  // otherwise be shortened by a prefix it never voted on. `"."` is left out: it
  // is a worktree root, shares no directory with anything, and including it
  // would cost every other path its shortening.
  const shipped = [
    ...new Set([...fileOps.keys(), ...pathSteps.map((p) => p.path)]),
  ].filter((p) => p !== ".");
  const prefix = commonDirPrefix(shipped);
  // The `startsWith` guard is live, and only for `"."` — the one shipped path
  // deliberately excluded from the computation above.
  const short = (s: string) =>
    prefix && s.startsWith(prefix) ? s.slice(prefix.length) : s;
  if (prefix) out.filesPrefix = prefix;
  for (const { step, path: p } of pathSteps) step.path = short(p);
  out.files = [...fileOps.entries()]
    .map(([raw, v]) => ({ path: short(raw), ...v }))
    // Most-changed first: what an agent WROTE is the story, what it read is
    // context. Reads break the tie so a read-only agent still sorts sensibly.
    .sort((a, b) => b.edits + b.writes - (a.edits + a.writes) || b.reads - a.reads);

  // Same reason key `collectAgentDetail` uses, and only in the same situation:
  // the rows say the agent ran here, but the file no longer holds a line of it.
  if (!mainLoop && !isAgentFile && !sawAgentLine)
    out.reason = "no-agent-lines-in-transcript";
  // The main-loop parallel of that key, and the reason it has its own spelling:
  // the read SUCCEEDED and the transcript simply holds no main-loop line — a
  // session whose every line is a delegated agent's (`isSidechain` with an
  // `agentId`), which real sessions are (0080d3b9's 9 lines are all of them).
  // Without it the route answers `available: true` with no steps, no result and
  // nothing to say why, and the sheet paints an empty panel that reads as a bug.
  // Gated on the WHOLE feed being empty, so it can never contradict a step or a
  // report that was found. A kept-bytes cut that stopped before the first step
  // read only PART of the session, so it says `file-too-large` instead — the
  // opencode feed's answer to the same squeeze. `byBytes` is also set by a read
  // that failed part-way, which then reads as too large too: rare, and still
  // true that the feed is incomplete.
  if (mainLoop && out.available && out.steps.length === 0 && lastSaid.text === null)
    out.reason = out.truncation?.byBytes ? "file-too-large" : "no-main-loop-lines-in-transcript";
  return out;
}

/**
 * How much of one agent file the snippet reader is willing to scan before
 * giving up on finding a delegation prompt in it. A prompt lives in the first
 * handful of lines of an `agent-<id>.jsonl`; a file that has not produced one
 * by half a million characters does not have one in a shape we recognise, and
 * this endpoint reads dozens of files per page load.
 *
 * Counted in decoded characters over LINES ALREADY SCANNED, not in bytes read:
 * a stream chunk can be megabytes, so a per-chunk check would parse the whole
 * first chunk however small the budget. The first line is always scanned —
 * that is where the prompt almost always is.
 */
const PREVIEW_HEAD_CHARS = 512 * 1024;

/** How much of the prompt a bar label gets. Trimmed again, to fit, in the SVG. */
const PREVIEW_MAX_CHARS = 200;

/**
 * How many files an on-demand reader opens at once — the width every worker
 * pool in this file runs at (`mapPool`): the agent-snippet reader, the
 * session-title head scanner and the per-agent effort reader.
 */
export const PREVIEW_CONCURRENCY = 8;

/**
 * Run `fn` over `items` a few at a time, results positionally aligned.
 *
 * The one thing every on-demand reader here needs and none of them should
 * hand-roll: a page with 363 agents must not open 363 file handles at once, and
 * must not read them strictly one after another either. Written three times
 * before this existed.
 *
 * `fn` is called with the item and its index; a THROW from it is not caught
 * here, so a caller that wants one bad item to be merely absent rather than
 * fatal catches inside its own `fn` (which is what all three call sites do).
 */
export async function mapPool<T, R>(
  items: readonly T[],
  width: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!, i);
    }
  };
  const lanes = Math.max(0, Math.min(width, items.length));
  await Promise.all(Array.from({ length: lanes }, worker));
  return out;
}

/**
 * The largest SINGLE line `headScan` will buffer, whatever its budget.
 *
 * The budget only advances on COMPLETE lines, so an in-progress line has to be
 * bounded separately or a file with no newline in it would be read into memory
 * whole — times the scan concurrency. But that bound cannot be the budget
 * itself: one typed line legitimately exceeds it. A pasted image arrives as a
 * base64 blob on the FIRST line of the transcript, and the next line — the
 * user's actual prompt, at byte offset 1452 of session e3f55c27 — was never
 * reached, because line 1 was 512 KB against a 256 KB budget and the scan gave
 * up mid-line. So a line is allowed to finish past the budget, up to here; only
 * then is the file hopeless.
 */
const HEAD_SCAN_LINE_CAP = 4 * 1024 * 1024;

/**
 * Read complete lines off the FRONT of a JSONL transcript, newest-first-file
 * callers included, and stop as soon as `onLine` says it has what it came for.
 *
 * The two head-scanners in this file (delegation-prompt previews and session
 * list titles) differ only in what they do with a line; everything below —
 * decoding, line splitting, the budget, the trailing line of a file with no
 * final newline, cancelling the stream so the rest of a ~100 MB transcript is
 * never read — is the same both times, and was hand-copied the second time
 * MINUS the trailing-line branch, so a single-line file with no final newline
 * silently yielded nothing.
 *
 * `isApiRequestLine` lines are never offered, though they still count toward
 * the budget, which bounds the IO.
 *
 * Returns whether `onLine` ever returned true. Fail-soft: a missing or
 * unreadable file is `false`, not a throw — every caller treats "no result" as
 * simply nothing to show.
 */
export async function headScan(
  file: string,
  onLine: (line: string) => boolean,
  opts: { budgetChars?: number; lineCapChars?: number; sourceBase?: string } = {},
): Promise<boolean> {
  const budget = opts.budgetChars ?? PREVIEW_HEAD_CHARS;
  const lineCap = opts.lineCapChars ?? HEAD_SCAN_LINE_CAP;
  const path = resolveSourceFile(opts.sourceBase, file);
  // Unresolvable relative key — the same "nothing to show" as a missing file.
  if (path === null) return false;
  try {
    const handle = Bun.file(path);
    if (!(await handle.exists())) return false;
    const reader = handle.stream().getReader();
    const decoder = new TextDecoder();
    let rest = "";
    let scanned = 0;
    let found = false;
    // Set when the in-progress line blew the cap. What is buffered then is HALF
    // a line, and handing it to `onLine` as if it were the trailing line of the
    // file would offer a truncated record as a whole one.
    let abandoned = false;
    try {
      outer: for (;;) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        rest += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = rest.indexOf("\n")) >= 0) {
          const line = rest.slice(0, nl);
          rest = rest.slice(nl + 1);
          scanned += line.length + 1;
          if (!isApiRequestLine(line) && onLine(line)) {
            found = true;
            break outer;
          }
          if (scanned >= budget) break outer;
        }
        // Only the in-progress line is left, and it is allowed to be bigger than
        // the budget — see HEAD_SCAN_LINE_CAP.
        if (rest.length >= lineCap) {
          abandoned = true;
          break;
        }
      }
    } finally {
      // Stops the read at the head of the file instead of streaming all of it.
      await reader.cancel().catch(() => {});
    }
    // Trailing line of a file with no final newline.
    if (!found && !abandoned && rest && scanned < budget && !isApiRequestLine(rest)) found = onLine(rest);
    return found;
  } catch {
    return false;
  }
}

/** What a `tailScan` pass could and could not vouch for. */
export interface TailScanResult {
  /** `onLine` accepted a line — the scan stopped there. */
  found: boolean;
  /**
   * The window reached byte 0, so every line of the file was offered. FALSE
   * whenever a wider read could still find something older — including for a
   * zero-byte window, which offered nothing, and for a read that FAILED. A
   * missing or unresolvable file is TRUE, because widening the window would
   * re-read the same nothing. That is the whole contract a retry ladder needs.
   */
  wholeFile: boolean;
  /**
   * THE READ ITSELF FAILED — permissions, an I/O blip, a remote root that went
   * away between the caller's `stat` and this slice — as opposed to succeeding
   * and holding no matching line. Both used to be spelled `{found: false,
   * wholeFile: true}`, and collapsing them is not a cosmetic loss: it is the
   * difference between a fact about the FILE and a fact about this ATTEMPT.
   *
   * A caller that treats the two alike does two wrong things at once. It skips
   * the wider retry (`wholeFile: true` claims the whole file was seen, when
   * nothing was), and — if it memoizes, as `AgentProseReader` does on
   * (mtime, size) — it remembers the miss under a key that the failure did not
   * move, so a transient EACCES outlives its cause by the life of the process
   * and a finished agent's sentence is gone for good. Reproduced by chmod'ing a
   * transcript to 000 between the stat and the read: permanently stuck miss.
   *
   * So: never remember an errored pass, and never let it suppress a retry.
   */
  errored: boolean;
  /**
   * Complete lines the window held and actually offered to `onLine`. The count
   * stops where the walk did, so a `found` pass reports how deep it had to go.
   *
   * ZERO is the honest report of a pass that examined NOTHING — a zero-byte
   * window, a window holding no newline at all, or a failed read. Without it
   * "I read a window and there was no prose in it" and "I never looked" are the
   * same two booleans.
   */
  linesOffered: number;
}

/**
 * Read complete lines off the BACK of a JSONL transcript, newest first, and stop
 * as soon as `onLine` says it has what it came for.
 *
 * `headScan`'s mirror image, and NOT expressible through it: every other reader
 * in this file is front-to-back, because everything they want (a session's first
 * prompt, its whole tool history) either lives at the head or needs the whole
 * file. The live panel's per-agent sentence wants exactly the opposite — the
 * NEWEST assistant line of a file that is being appended to right now — and
 * streaming a 100 MB transcript forward to reach its last line is not a thing
 * that can run on a 10-second poll. So this reads a fixed-size WINDOW off the
 * end and walks it backwards, and its cost is that window's size, not the
 * file's: 412 KB and 100 MB cost the same read.
 *
 * THE FIRST LINE OF A WINDOW THAT DID NOT START AT BYTE 0 IS HALF A LINE, and it
 * is dropped — but only after establishing that it really is half a line. A byte
 * offset lands wherever it lands — mid-JSON, and possibly mid-UTF-8-sequence —
 * so the leading fragment is never a record and never decodes reliably. Dropping
 * it also confines the only place a slice can cut a multi-byte character to text
 * nothing reads. (A window with no newline in it at all is therefore EMPTY, not
 * one giant line: `HEAD_SCAN_LINE_CAP`'s problem does not arise here, because a
 * bounded window cannot buffer more than it is.)
 *
 * SO THE SLICE STARTS ONE BYTE EARLIER THAN THE WINDOW, which is not an
 * off-by-one but the thing that makes that drop correct. Sometimes the boundary
 * lands EXACTLY on a line start, and then the "leading fragment" is a whole
 * record and dropping it deletes real data — the OLDEST line in the window,
 * i.e. precisely the line a wider rung would otherwise have been needed for.
 * That is not a corner case invented for a test: at the 128 KB rung it happens
 * to 3 of this corpus's 2,477 agent transcripts, and it shows up as a window
 * size where w-1 and w find nothing and w+1 finds the sentence. Reading the
 * preceding byte removes the ambiguity without a second syscall: if the
 * boundary was a line start that byte is the `\n` before it, the split yields a
 * leading EMPTY string, and the drop costs nothing; if it was mid-record the
 * byte is part of the fragment and the drop removes it as before. The probe
 * byte cannot itself be a UTF-8 continuation byte in the case that matters
 * (`\n` is 0x0A), so the decode still starts clean whenever it needs to. Cost:
 * one byte more than the window asked for.
 *
 * Fail-soft in every branch, like `headScan`: a missing, unresolvable or
 * unreadable file yields `found: false` rather than a throw — the callers all
 * render "nothing to show". A FAILED read is distinguished from an empty one by
 * `errored`; see `TailScanResult` for why a caller that conflates them caches a
 * transient blip forever.
 *
 * `rawCeiling` makes `bytes` a window of KEPT bytes: on a miss, the bytes of
 * the complete `isApiRequestLine` lines the walk skipped are read further back,
 * repeatedly, until the window starts at byte 0, holds no more api lines, or
 * spans `rawCeiling`. An api line that the window START cuts is a fragment and
 * is not counted, so a window inside one big blob does not widen; the caller's
 * next rung covers it. Measured 2026-10-18 over 274 agent files with api lines,
 * against a whole-file walk: 137 of the 139 sentences within 512 KiB of kept
 * bytes are found (94 before), and a file with no api lines reads what it read.
 */
export async function tailScan(
  file: string,
  bytes: number,
  onLine: (line: string) => boolean,
  opts: { sourceBase?: string; rawCeiling?: number } = {},
): Promise<TailScanResult> {
  const path = resolveSourceFile(opts.sourceBase, file);
  // Unresolvable relative key — the same "nothing to show" as a missing file,
  // and no wider read would help.
  if (path === null) return { found: false, wholeFile: true, errored: false, linesOffered: 0 };
  try {
    const handle = Bun.file(path);
    if (!(await handle.exists())) {
      return { found: false, wholeFile: true, errored: false, linesOffered: 0 };
    }
    const size = handle.size;
    let start = Math.max(0, size - Math.max(0, bytes));
    // The probe byte, per the note above: one before the window, or nothing to
    // probe when the window already begins at byte 0.
    let seg = new Uint8Array(await handle.slice(start > 0 ? start - 1 : 0).arrayBuffer());
    const decoder = new TextDecoder();
    let linesOffered = 0;
    for (;;) {
      const parts = decoder.decode(seg).split("\n");
      // With the probe byte in front, this drops the leading EMPTY string when the
      // boundary was a line start and the leading FRAGMENT when it was not.
      if (start > 0) parts.shift();
      let skipped = 0;
      for (let i = parts.length - 1; i >= 0; i--) {
        const line = parts[i]!;
        // Blank tail line of a file that ends in a newline, and blank lines
        // generally: nothing to parse, and not evidence of anything.
        if (!line) continue;
        // Nor is an `isApiRequestLine` line — but its bytes are counted, for
        // the widening below.
        if (isApiRequestLine(line)) {
          skipped += Buffer.byteLength(line, "utf8") + 1;
          continue;
        }
        linesOffered++;
        if (onLine(line)) return { found: true, wholeFile: start === 0, errored: false, linesOffered };
      }
      // KEPT-BYTES WIDENING, only with `rawCeiling`: api-request lines filled
      // part of the window, so read that many bytes further back and walk only
      // the lines that adds — the window then holds `bytes` of kept text, up to
      // `rawCeiling` raw. A window with no api lines never widens.
      const raw = size - start;
      if (opts.rawCeiling === undefined || start === 0 || skipped === 0 || raw >= opts.rawCeiling) break;
      const next = Math.max(0, start - Math.min(skipped, opts.rawCeiling - raw));
      // The dropped leading fragment (probe byte included) completes against
      // the bytes in front of it, so it is re-decoded with them.
      const nl = seg.indexOf(10);
      const frag = nl >= 0 ? seg.subarray(0, nl) : seg;
      const ext = new Uint8Array(await handle.slice(next > 0 ? next - 1 : 0, start - 1).arrayBuffer());
      const joined = new Uint8Array(ext.length + frag.length);
      joined.set(ext, 0);
      joined.set(frag, ext.length);
      seg = joined;
      start = next;
    }
    return { found: false, wholeFile: start === 0, errored: false, linesOffered };
  } catch {
    // The read FAILED. `wholeFile: false` so a ladder still widens, `errored`
    // so a cache still refuses to remember — see `TailScanResult.errored`.
    return { found: false, wholeFile: false, errored: true, linesOffered: 0 };
  }
}

/**
 * THE `handoff` FENCE CONTRACT, with the `checkpoint-handoff` skill.
 *
 * That skill ends a phase of long-running work by printing the next session's
 * resume prompt in its closing prose, inside a fenced block whose info string is
 * exactly `handoff`. This module is the other end of that contract: the Handoff
 * panel in the session drill-down reads the fence back out and offers it for
 * exact-formatting copy, which is why the clipboard copy was retired from the
 * skill (2026-08-25) — claude-usage gives handoffs history instead of one
 * overwritable slot.
 *
 * SO THE INFO STRING IS A VERSIONED CONTRACT, same discipline as the gate
 * phrases in `pipeline-markers.ts`: change the fence shape here and in
 * `~/.claude/skills/checkpoint-handoff/SKILL.md` in the same sitting, or the
 * panel silently stops finding handoffs.
 */
export const HANDOFF_INFO_STRING = "handoff";
/**
 * Bumped whenever the fence's SHAPE changes (not when a comment does) —
 * `PIPELINE_MARKERS_VERSION`'s counterpart, and the thing that makes "versioned
 * contract" above a fact rather than a claim. Nothing is stored per-row here as
 * the pipeline events are, so this is a source-level stamp only: its job is to
 * date the extractor a bug report is about.
 *
 * 1 — the shape this shipped with: a three-backtick fence whose info string is
 * exactly `handoff`, closed by a bare fence line, matched only in main-loop
 * assistant prose, newest-wins.
 */
export const HANDOFF_FENCE_VERSION = 1;
/**
 * Which revision of the skill text the shape above was transcribed from, in
 * `PIPELINE_MARKERS_SOURCE`'s spelling. THE COMMIT IS THE POINT: naming the file
 * alone cannot answer "which version of it did we read", which is the one
 * question a two-ended contract's pin exists to answer.
 */
export const HANDOFF_FENCE_SOURCE =
  "claude-skills skills/checkpoint-handoff/SKILL.md @ a82fec8";

/**
 * The cheap raw-line gate `collectSessionHandoff` runs before parsing anything,
 * and the `instr` filter `readOpencodeHandoffParts` runs in SQLite: the opener's
 * delimiter run plus its info string, spelled from the contract above so the two
 * cannot drift. A SUPERSET of what `extractHandoffFence` accepts, because that
 * function takes a handoff opener only when it is a backtick run followed
 * directly by the info string — no whitespace between them, no tildes. Any
 * line it accepts therefore contains this string; test/handoff.test.ts pins
 * both directions.
 */
export const HANDOFF_FENCE_PREFILTER = "```" + HANDOFF_INFO_STRING;

/**
 * The skill's own PLACEHOLDER inside the fence it documents. A message that
 * quotes the contract rather than stating one must never mint a handoff — see
 * `extractHandoffFence`'s quotation note.
 */
const HANDOFF_PLACEHOLDER = "<resume prompt>";

/**
 * A CommonMark fence line: up to three spaces of indent, then a run of three or
 * more backticks (or tildes), then the info string. The capture groups are
 * `[indent, delimiter run, info string]`; the indent is captured because
 * CommonMark strips up to that many columns from each content line, which is
 * what keeps an indented fence's body from copying out shifted.
 *
 * TWO ALTERNATIVES, NOT ONE, because the info string's grammar depends on the
 * delimiter: a backtick fence may not carry a backtick in its info string (that
 * is what makes ```` ```handoff ```` unambiguous) while a TILDE fence may. One
 * shared `[^`]` class silently fails to match `~~~ text with \`code\``, which
 * then never opens a fence — and the ```` ```handoff ```` quoted inside it is
 * read as a top-level opener, minting a handoff out of a quotation. That is the
 * exact hole this file's whole defence exists to close, so the two grammars are
 * spelled separately.
 */
const FENCE_RE = /^( {0,3})(?:(`{3,})[ \t]*([^`\r\n]*?)|(~{3,})[ \t]*([^\r\n]*?))[ \t]*\r?$/;

/**
 * The text inside the LAST top-level ```handoff fence of one assistant message,
 * or null when the message states none.
 *
 * A LINE SCANNER WITH FENCE STATE, not a regex over the whole message, and that
 * is the whole defence against the quotation trap the gate markers document. The
 * skill file and every brief that discusses this feature QUOTE the fence — the
 * skill by nesting it inside a ````markdown block, which is exactly how a
 * fence is quoted in markdown. Tracking the open fence means a ```handoff line
 * arriving while a ````markdown fence is open is CONTENT, not an opener, so the
 * documented shape is structurally rejected rather than pattern-matched against.
 * (Tildes are tracked for the same reason: a ~~~ block quoting the fence is the
 * other way to write it.)
 *
 * Two further refusals, both aimed at the same trap:
 *   - the fence must be CLOSED. The skill always emits the closing line, and
 *     requiring it means a stray opener in some other context cannot swallow
 *     the rest of a message. The cost is a real handoff whose closer went
 *     missing showing no panel, which is the safe direction to fail.
 *   - the skill's own `<resume prompt>` placeholder, and an empty body, are
 *     refused: a message reproducing the documentation verbatim at top level
 *     has stated no prompt.
 *
 * LAST fence wins, per the same rule the session-level scan uses: a message
 * that discusses a handoff before printing one ends with the real thing.
 *
 * TWO KNOWN SILENT MISSES, both accepted rather than fixed, because every fix
 * for them is a second pass that ignores fence state — and a pass that ignores
 * fence state is exactly the quotation trap walking back in through the door
 * this function is:
 *   - a FOREIGN unclosed fence earlier in the message swallows a real handoff
 *     below it (```js with no closer, then the handoff: the ```handoff line
 *     carries an info string so it cannot close the js block, and the handoff's
 *     own closer closes it instead). The refusal above describes an unclosed
 *     HANDOFF fence; this is the other direction, and it fails the same way —
 *     no panel, no noise.
 *   - a fence split across two transcript LINES of one API turn.
 *     `assistantTextFromEntry` joins the text blocks of one entry, but the
 *     writer does occasionally emit a turn's prose as two entries: measured over
 *     3,000 files / 40,277 assistant entries, 0 entries carried multiple text
 *     blocks and 12 message ids (0.03%) spanned two lines.
 *
 * The text comes back VERBATIM — the lines between the fences, joined back with
 * `\n`, with one exception that is the fence's own grammar rather than a trim:
 * CommonMark strips up to the OPENER'S indent from each content line, so a
 * handoff printed inside a list item copies out at column 0 instead of carrying
 * two leading spaces on every line. Nothing else is touched; the fence's
 * trailing newline goes by being a line boundary, not by being trimmed.
 * Formatting fidelity is the entire point of the panel.
 */
export function extractHandoffFence(text: string): string | null {
  const lines = text.split("\n");
  // The open fence's delimiter char, length and indent, or null at top level.
  let open:
    | { char: string; len: number; indent: number; handoff: boolean; start: number }
    | null = null;
  let found: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const m = FENCE_RE.exec(lines[i]!);
    if (!m) continue;
    // One alternative or the other matched — backticks in 2/3, tildes in 4/5.
    const run = (m[2] ?? m[4])!;
    const info = (m[2] !== undefined ? m[3] : m[5]) ?? "";
    if (open === null) {
      // An info string on a CLOSING fence is illegal in CommonMark, so a line
      // carrying one can only be an opener — and at top level every fence line
      // is one anyway.
      open = {
        char: run[0]!,
        len: run.length,
        indent: m[1]!.length,
        // Only the prefilter's shape: a backtick run with the info string
        // directly after it. Any other opener is still tracked as a fence.
        handoff:
          run[0] === "`" &&
          info.trim() === HANDOFF_INFO_STRING &&
          lines[i]!.startsWith(HANDOFF_INFO_STRING, m[1]!.length + run.length),
        start: i,
      };
      continue;
    }
    // A closer must use the SAME character, be at least as long, and carry no
    // info string. Anything else is content of the open block — which is how a
    // ```handoff nested inside ````markdown stays quoted.
    if (run[0] !== open.char || run.length < open.len || info !== "") continue;
    if (open.handoff) {
      const inner = lines
        .slice(open.start + 1, i)
        .map((l) => stripFenceIndent(l, open!.indent))
        .join("\n");
      if (inner.trim() && inner.trim() !== HANDOFF_PLACEHOLDER) found = inner;
    }
    open = null;
  }
  return found;
}

/**
 * Drop up to `indent` leading SPACES from one content line of a fence — no more
 * than the line actually has, so a line indented less than its opener is not
 * cut into. CommonMark's rule, and the reason it is spaces-only: a tab inside a
 * fence body is content, and this function's whole job is to leave content
 * alone.
 */
function stripFenceIndent(line: string, indent: number): string {
  let n = 0;
  while (n < indent && line[n] === " ") n++;
  return n ? line.slice(n) : line;
}

/** What a `collectSessionHandoff` pass found, and how hard it looked. */
export interface CollectedHandoff {
  /** The fence's inner text, verbatim, or null when the session states none. */
  text: string | null;
  /** ISO timestamp of the entry it came from, when the entry carried one. */
  timestamp: string | null;
  /**
   * SOMETHING NEWER THAN THE ANSWER WAS NOT SEEN. Two shapes, and the flag is
   * load-bearing in both:
   *   - `text: null` — "none in the tail we could afford", not "none printed".
   *   - `text: non-null` — the answer may be STALE. A hit is the newest fence in
   *     the windows actually read, and `tailScan` walks a window backwards, so
   *     nothing unread WITHIN the hit's own file can outrank it. But a NEWER
   *     FILE scanned before it may have been cut short or missing, and a newer
   *     file's unread head is exactly where a newer checkpoint would live.
   *
   * The second shape is why this is not simply cleared on a hit. It was, in the
   * first cut: a resumed session whose newest transcript exceeded the top rung
   * and whose parent held an older checkpoint returned the PARENT's prompt with
   * `truncated: false`, and the panel would have offered a previous phase's
   * resume prompt as the current one. Pasting a stale handoff into a fresh
   * session is the precise failure this whole feature exists to prevent.
   */
  truncated: boolean;
  /** Files that resolved and could be read at all. */
  filesRead: number;
  /** Files that were gone, unresolvable or unreadable. */
  filesMissing: number;
}

/**
 * Tail window sizes, in order. A handoff is the CLOSING prose of a session by
 * construction, so the first rung finds every real one; the second exists for a
 * session that kept working after its checkpoint. The ladder stops early
 * whenever a rung reports it reached byte 0 — a wider read of a 300 KB file
 * would offer the same lines again.
 *
 * MEASURED on this box (2026-08-25, macpro, the full local corpus swept through
 * the endpoint — 19,059 sessions):
 *   - p50 0.5 ms, p95 2.3 ms, p99 5.3 ms, max 27.3 ms. Nothing over 100 ms.
 *   - 930 of 18,936 main transcripts (4.9%) exceed the first rung and therefore
 *     run both. That is the honest cost of the second rung; it is not "one read
 *     for every file", it is a BOUNDED read.
 *   - 6 sessions (0.03%) still could not be read to byte 0 and answer
 *     `truncated`; 1 carries a real fence.
 *   - Against the biggest transcripts here, 11 runs each, versus the forward
 *     pass `/api/session-prompts` makes over the same file: 103 MB — 14.3 ms vs
 *     169.1 ms; 33 MB — 14.6 ms vs 49.2 ms; 27 MB — 13.1 ms vs 20.8 ms. The
 *     window is what buys that, and it is why the client can put this in the
 *     blocking fan-out (see the route) without it ever being the slow one.
 *   - These numbers predate `HANDOFF_RAW_FACTOR` (2026-10-18). On a file
 *     carrying api-request lines a miss now reads up to 4 + 64 = 68 MiB raw,
 *     per file of the session; re-measured warm on the mini: ba8515e4 9.8-17.6
 *     ms, f9041559 10.2-15.3 ms, a synthetic 95 MiB file at 83% api bytes
 *     21-36 ms. Files without api lines read what they read before.
 */
export const HANDOFF_WINDOW_LADDER = [1 * 1024 * 1024, 16 * 1024 * 1024] as const;

/**
 * Each rung is a window of KEPT bytes, read up to this many times the rung raw
 * (`tailScan`'s `rawCeiling`): in the main transcripts that carry them,
 * api-request lines are ~60% of the bytes (59.8% over 246 files, 2026-10-18;
 * single files reach 83%), so a raw 16 MiB rung held ~7 MiB of turns. A file
 * with no api lines reads what it read before. IO bound per file: 4 + 64 =
 * 68 MiB on a miss of both rungs.
 */
export const HANDOFF_RAW_FACTOR = 4;

/**
 * The session's own handoff prompt: the newest `handoff` fence any of its
 * assistant turns printed.
 *
 * TAIL-FIRST, and that is not an optimisation but the definition — the newest
 * fence wins, and `tailScan` walks a window backwards and stops at the first
 * line it accepts, so the first acceptance IS the newest. Reading forward would
 * mean streaming ~100 MB to learn something that lives in the last few KB.
 *
 * Files are walked in the order `sessionTranscriptFiles` returns them, which is
 * NEWEST FIRST (`ORDER BY lastTs DESC`) — the same order `collectSessionPrompts`
 * spends its byte budget in — and each is scanned from its own back, so a
 * resumed session's newer file answers before its parent's. Every line is gated
 * on `sessionId` exactly as `collectSessionPrompts` gates its own: a fork
 * replays its parent's lines verbatim, and the parent's handoff is the
 * parent's.
 *
 * Fail-soft everywhere: an unreadable file is counted, never thrown.
 */
export async function collectSessionHandoff(
  files: string[],
  sessionId: string,
  // Overridable so tests can drive the ladder without writing megabytes of
  // fixture; the endpoint always uses the constant.
  opts: { ladder?: readonly number[]; sourceBase?: string } = {},
): Promise<CollectedHandoff> {
  const ladder = opts.ladder ?? HANDOFF_WINDOW_LADDER;
  const out: CollectedHandoff = {
    text: null,
    timestamp: null,
    truncated: false,
    filesRead: 0,
    filesMissing: 0,
  };
  for (const file of files) {
    // Existence is probed HERE rather than left to `tailScan`, which answers a
    // missing file with `{found: false, wholeFile: true}` — the right contract
    // for a retry ladder (widening re-reads the same nothing) and the wrong one
    // for this counter, which would otherwise report an aged-out transcript as
    // a file it had read and found no handoff in. The endpoint's `reason` turns
    // on exactly that distinction.
    const path = resolveSourceFile(opts.sourceBase, file);
    if (path === null || !(await Bun.file(path).exists().catch(() => false))) {
      out.filesMissing++;
      // A file we could not read AT ALL is the strongest form of "something
      // newer was not seen": if an older file answers below, its fence is only
      // the newest of what survived. Same reason the ladder's shortfall sets
      // this — see `CollectedHandoff.truncated`.
      out.truncated = true;
      continue;
    }
    // Everything below reads `path`, never `file`: ONE resolution, and the
    // stat above and the read must be the same file — the rule
    // `AgentProseReader.readOne` states for the same helper. Handing `tailScan`
    // the unresolved key would resolve and stat it again on every rung.
    let hit: { text: string; timestamp: string | null } | null = null;
    const onLine = (line: string): boolean => {
      // Cheap pre-filter over the raw line, and a deliberate SUPERSET of what
      // the state machine can accept: a line with no fence-and-info-string in it
      // cannot open a handoff fence, whatever else it says. Not the word alone —
      // in precisely the sessions that ran the skill, "handoff" is everywhere
      // (the skill's name, its injected text, tool inputs), so the word would
      // reject nothing there. Purely a "could this matter" gate; a line that
      // merely QUOTES the fence still goes through the state machine below,
      // which is the thing that decides.
      if (!line.includes(HANDOFF_FENCE_PREFILTER)) return false;
      const entry = parseEntry(line) as any;
      if (!entry) return false;
      // A fork replays its parent's lines; the parent's handoff is not ours.
      if (entry.sessionId !== sessionId) return false;
      // The main loop's own prose only — a subagent's report is not a handoff,
      // and neither is a harness meta turn. `assistantTextFromEntry` applies the
      // same gate, and is spelled here too so the intent is on the page.
      if (!isAssistantProseEntry(entry)) return false;
      const said = assistantTextFromEntry(entry);
      if (!said) return false;
      const text = extractHandoffFence(said);
      if (text === null) return false;
      hit = {
        text,
        timestamp: typeof entry.timestamp === "string" ? entry.timestamp : null,
      };
      return true;
    };

    let read: TailScanResult | null = null;
    for (const bytes of ladder) {
      read = await tailScan(path, bytes, onLine, { rawCeiling: bytes * HANDOFF_RAW_FACTOR });
      // Found it, or saw the whole file — a wider window answers neither.
      // An ERRORED pass deliberately does NOT stop the ladder: `TailScanResult`
      // spells that out ("never let it suppress a retry", and it returns
      // `wholeFile: false` so a ladder widens). A transient EACCES or an I/O
      // blip that ends the search on its first occurrence is the failure that
      // contract exists to prevent, and one more rung is the whole cost.
      if (read.found || read.wholeFile) break;
    }
    if (!read) continue; // empty ladder — nothing was attempted
    if (read.errored) {
      out.filesMissing++;
      out.truncated = true; // as above: unread, so possibly newer
      continue;
    }
    out.filesRead++;
    if (hit) {
      // `hit` is assigned inside `onLine`, which TypeScript's control-flow
      // analysis cannot see through the callback.
      const got = hit as { text: string; timestamp: string | null };
      out.text = got.text;
      out.timestamp = got.timestamp;
      // `out.truncated` is left EXACTLY AS THE NEWER FILES SET IT, and this is
      // the line the flag's contract lives or dies on. Nothing unread inside
      // THIS file can outrank the hit (the window was walked backwards), so
      // this file's own shortfall is not a doubt — but a newer file that was
      // cut short or missing is, and clearing the flag here would publish a
      // possibly-stale prompt as certainly-current. See `CollectedHandoff`.
      return out;
    }
    // Nothing here, and we could not see the whole file: say so rather than
    // claim the session states no handoff.
    if (!read.wholeFile) out.truncated = true;
  }
  return out;
}

/**
 * The first line of one agent's delegation prompt, collapsed to a single line —
 * what the timeline paints after that agent's bar so a fan-out of forty
 * identically-typed `general-purpose` rows says what each one was actually FOR.
 *
 * Deliberately a cheaper read than `collectAgentDetail`, not a call into it:
 * this runs for every agent of the session at once, so it stops at the first
 * prompt it finds (usually line 1-3) and never reads past `PREVIEW_HEAD_CHARS`.
 * It also skips the main-transcript fallback entirely — see `sessionAgentFiles`.
 *
 * Fail-soft in every branch: a missing, unreadable or prompt-less file simply
 * has no entry in the result, and the bar keeps its plain type label.
 */
export async function collectAgentPromptPreview(
  file: string,
  sessionId: string,
  agentId: string,
  opts: { headChars?: number; maxChars?: number; sourceBase?: string } = {},
): Promise<string | null> {
  const headChars = opts.headChars ?? PREVIEW_HEAD_CHARS;
  const maxChars = opts.maxChars ?? PREVIEW_MAX_CHARS;
  const isAgentFile = AGENT_FILE_RE.test(file);

  let found: string | null = null;
  const handleLine = (line: string): boolean => {
    const entry = parseEntry(line) as any;
    if (!entry) return false;
    // Every line of an agent file carries the PARENT session's id — the same
    // guard `collectAgentDetail` uses, and the reason a replayed line of some
    // other session cannot supply a snippet here.
    if (entry.sessionId !== sessionId) return false;
    if (!isAgentFile && entry.agentId !== agentId) return false;
    if (entry.type !== "user") return false;
    const text = agentPromptText(entry);
    if (text === null) return false;
    found = text;
    return true;
  };

  await headScan(file, handleLine, { budgetChars: headChars, sourceBase: opts.sourceBase });
  if (found === null) return null;
  const collapsed = (found as string).replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  return collapsed.length > maxChars ? collapsed.slice(0, maxChars - 1) + "…" : collapsed;
}

/**
 * The `description` the launching Task/Agent call gave each subagent, keyed by
 * agent id — "Blind plan review A", "Correctness review", "Reuse review".
 *
 * BY FAR the best label there is, and the reason this is worth a pass over the
 * parent transcript: it is the 3-5 words the caller wrote to tell one fan-out
 * agent from another, whereas the head of a delegation prompt is usually the
 * boilerplate that is IDENTICAL across all of them ("Repo: …. Get the diff
 * with `git diff --cached`…"). It is also the only source that exists for an
 * agent whose own transcript is gone.
 *
 * Two halves on two different lines of the PARENT transcript, joined on the
 * tool_use id, exactly as `agentLinksFromEntry` joins the type: the assistant's
 * `tool_use` block carries `input.description`, and the user line that reports
 * the launch carries `toolUseResult.agentId`.
 *
 * SINCE live-nesting PR 5 the scanner ALSO stores the description, in
 * `agent_links.description` — but only FORWARD, from the launch lines ingested
 * after that column landed, because the alternative was a cursor reset over
 * every transcript (the 2026-07-07 host-relabelling incident). So the two
 * sources are a deliberate split rather than a duplication: the LIVE panel
 * reads the indexed column, which is enough because it only ever shows agents
 * from the last few minutes; this pass stays the SESSION page's source, because
 * it is the only one that covers history — and the only one that can label an
 * agent whose own transcript is gone.
 *
 * COST: one more pass over the same main transcripts `/api/session-tools`
 * streams, and it does not early-exit. Measured against the largest transcript
 * in the local corpus (98.5 MB, warm): 149 ms, because the `includes` pre-filter
 * keeps JSON.parse off almost every line. That is the whole reason this is an
 * after-paint fetch and not part of the page's first round of requests.
 */
export async function collectAgentDescriptions(
  files: string[],
  sessionId: string,
  opts: { byteBudget?: number; maxChars?: number; sourceBase?: string } = {},
): Promise<Record<string, string>> {
  const maxChars = opts.maxChars ?? PREVIEW_MAX_CHARS;
  const byId = new Map<string, string>(); // tool_use id -> description
  /**
   * `[toolUseId, agentId]` as the result lines report them, resolved against
   * `byId` only once the whole read is done: in a resumed or forked transcript
   * the launch line can come after the result line, and a lookup at result time
   * would silently drop those agents.
   */
  const pairs: [string, string][] = [];
  const out: Record<string, string> = Object.create(null);

  await streamTranscriptFiles(files, opts.byteBudget ?? PROMPT_BYTE_BUDGET, (line) => {
    // Cheap pre-filter, same shape as collectSessionTools': a line with neither
    // half in it cannot contribute, and this runs over ~100 MB files.
    if (!line.includes('"tool_use"') && !line.includes('"agentId"')) return;
    const entry = parseEntry(line) as any;
    if (!entry) return;
    // Replayed parent-session lines (and sessionId-less meta lines) belong elsewhere.
    if (entry.sessionId !== sessionId) return;
    const content = entry.message?.content;
    if (Array.isArray(content))
      for (const b of content as any[]) {
        if (
          b?.type === "tool_use" &&
          (b.name === "Task" || b.name === "Agent") &&
          typeof b.id === "string" && b.id
        ) {
          const desc = b.input?.description;
          if (typeof desc === "string" && desc.trim()) byId.set(b.id, desc.trim());
        }
      }
    const agentId = entry.toolUseResult?.agentId;
    if (typeof agentId !== "string" || !agentId) return;
    if (!Array.isArray(content)) return;
    const result = content.find(
      (b: any) => b?.type === "tool_result" && typeof b.tool_use_id === "string",
    );
    if (result) pairs.push([result.tool_use_id as string, agentId]);
  }, undefined, opts.sourceBase);

  for (const [toolUseId, agentId] of pairs) {
    const desc = byId.get(toolUseId);
    if (!desc) continue;
    const flat = desc.replace(/\s+/g, " ").trim();
    if (flat) out[agentId] = flat.length > maxChars ? flat.slice(0, maxChars - 1) + "…" : flat;
  }
  return out;
}

/**
 * `collectAgentPromptPreview` across a whole session, a few files at a time —
 * a page with forty agents must not open forty file handles at once, and it
 * must not read them strictly one after another either.
 */
export async function collectAgentPromptPreviews(
  entries: { agentId: string; file: string }[],
  sessionId: string,
  opts: { headChars?: number; maxChars?: number; concurrency?: number; sourceBase?: string } = {},
): Promise<Record<string, string>> {
  // Prototype-less: the keys are agent ids straight out of the transcripts, and
  // one called `__proto__` must land as an own key, not mutate a prototype.
  const out: Record<string, string> = Object.create(null);
  await mapPool(entries, opts.concurrency ?? PREVIEW_CONCURRENCY, async (e) => {
    const text = await collectAgentPromptPreview(e.file, sessionId, e.agentId, opts);
    if (text) out[e.agentId] = text;
  });
  return out;
}

/** `capPromptText` lifted to the nullable case, with the flag it implies. */
export function capField(text: string | null): { text: string | null; truncated: boolean } {
  if (text === null || text.length <= PROMPT_TEXT_MAX) return { text, truncated: false };
  return { text: capPromptText(text), truncated: true };
}

/** How many ancestor directories `findSessionTranscript` probes. */
const TRANSCRIPT_PROBE_DEPTH = 3;

/**
 * The main transcript of a session the store found no main-loop rows for.
 *
 * 123 real sessions have zero `agent_id IS NULL` rows (the scanner read the
 * file but every usage row in it belonged to a subagent) while `<id>.jsonl` is
 * sitting right there on disk — one of them even has a harvested title. So
 * before answering `no-transcript`, walk up from any known file of the session
 * (typically `…/<project>/subagents/…/agent-x.jsonl`) looking for
 * `<sessionId>.jsonl`. Reading it is safe regardless of which project dir we
 * land in: `collectSessionPrompts` filters every line on `sessionId`.
 */
export async function findSessionTranscript(
  anySourceFile: string | null,
  sessionId: string,
  sourceBase?: string,
): Promise<string | null> {
  if (!anySourceFile) return null;
  const anchor = resolveSourceFile(sourceBase, anySourceFile);
  if (anchor === null) return null;
  let dir = dirname(anchor);
  for (let i = 0; i <= TRANSCRIPT_PROBE_DEPTH; i++) {
    const candidate = join(dir, `${sessionId}.jsonl`);
    try {
      if (await Bun.file(candidate).exists()) return candidate;
    } catch {
      // Unreadable dir — keep walking up.
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}
