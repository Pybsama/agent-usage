// What each LIVE SUBAGENT last SAID — the per-agent counterpart of the main
// loop's `said`, and the one narration on the live panel that cannot come from
// the database.
//
// WHY A FILE READ AT ALL, when the loop's sentence is a query. `message_text`
// holds MAIN-LOOP prose only: `messageTextsFromEntry` drops sidechain entries by
// contract, so a subagent's own words are indexed nowhere and the only copy is
// the `agent-<id>.jsonl` the CLI is appending to right now. The choice is a
// bounded read off the end of that file, or no per-agent narration.
//
// WHAT THIS MODULE IS FOR, stated once: resolution (which file, and the rule
// that a wrong file is worse than none), the bounded tail read itself with its
// retry ladder, an mtime-keyed cache so an idle agent costs no I/O, and a cap
// with a deterministic shed order so a poll's cost is bounded and its RESULT is
// stable. `tailScan` in `transcripts.ts` is the read primitive; everything that
// makes it safe to run on a 10-second poll is here.
//
// SERVED SINCE live-row v3 PR 4. It was built one PR earlier and deliberately
// wired to nothing: serving model prose for every live subagent over an
// unauthenticated route with nothing rendering it is the exact shape that was
// refused for the narration log's own route (since deleted). The field, its
// renderer and its `/api/live` call site landed in one merge.

import { statSync } from "node:fs";
import { sanitizeOneLine } from "./heartbeat";
import { assistantTextFromEntry, parseEntry } from "./parse";
import { mapPool, PREVIEW_CONCURRENCY, resolveSourceFile, tailScan } from "./transcripts";

/**
 * Cap for a sentence on `/api/live`, whoever said it — the main loop (`said`)
 * or one of its subagents.
 *
 * Twice the tool tail's 120 (`TOOL_SUMMARY_MAX_CHARS`, `events.ts`) because the
 * two are different kinds of string: a tail is one scalar out of `tool_input`
 * and is already a fragment, while this is prose that has to survive being cut
 * and still read as a sentence. Held here rather than in `heartbeat.ts` since
 * nothing on the INGRESS side produces it — it is a display contract of the
 * panel, applied on the way out — and here rather than in `routes.ts`, where it
 * started, so the two sentences cannot end up capped differently: an agent's
 * line and its loop's line sit in the same column, one indented under the other.
 */
export const SENTENCE_MAX_CHARS = 240;

/**
 * How much of an agent transcript's tail the first pass reads.
 *
 * MEASURED TWICE, because the obvious measurement flatters this number badly.
 * Read at the END of a finished transcript — every agent this corpus has run
 * since 2026-07-01, 2,471 of them, all of which still have their own file on
 * disk — 32 KB finds a sentence for 97.86%. That is the number the plan was
 * written against, and it is the wrong question: the panel does not read
 * finished agents, it reads running ones at an arbitrary instant.
 *
 * Asked the RIGHT question — 618 sampled transcripts cut at five evenly spaced
 * instants each, 3,090 instants, "how far back from here is the newest thing
 * this agent had said by then" — the picture is: 18.0% of instants have NO
 * prose yet at all (a subagent's opening move is usually a tool call, and the
 * median transcript holds only 5 prose lines in 354 KB), and of the 82% that do,
 * 32 KB reaches 60.4%, 128 KB 83.0%, 512 KB 98.5%. So roughly half of live agent
 * rows will carry a sentence at any moment, and that is a property of how
 * subagents write, not of this window.
 *
 * 32 KB stays the first rung anyway: it is the cheapest read that covers the
 * common case, the ladder below covers most of the rest, and the residual is
 * "no sentence", which is a row this panel already knows how to draw.
 */
export const TAIL_FIRST_BYTES = 32 * 1024;

/**
 * The ladder's middle rung.
 *
 * 128 KB, i.e. 4x. At the end of a finished transcript it recovers 17 of the
 * first pass's 53 misses (97.86% -> 98.54% of 2,471 agents); at an arbitrary
 * live instant it is worth much more, lifting coverage of the instants that have
 * prose from 60.4% to 83.0%.
 */
export const TAIL_RETRY_BYTES = 128 * 1024;

/**
 * The ladder's LAST rung — added by live-row v3 PR 4, with the panel open.
 *
 * IT WAS LEFT OUT OF PR 3 RATHER THAN DECLINED, on the grounds that the agents
 * this rung recovers are by definition the ones writing fastest, so they miss
 * the mtime cache every poll and would pay every rung every time. The decision
 * was deferred to the PR that turns the field on and can look at a real panel.
 * That is this one, and the look settled it: on a live fan-out of two agents,
 * the shipped 32+128 ladder found **0 of 2** sentences and 32+512 found **1 of
 * 2** — the recovered agent's newest prose line sat 200 KB back in a 0.37 MB
 * transcript, which is an ordinary shape for an agent a few minutes into a tool
 * run, not a pathological one. Half the rows on the panel carried no sentence
 * for want of this rung.
 *
 * WHAT IT COSTS, measured on the harshest set this corpus has — the 32 LARGEST
 * live agent transcripts (120 MB between them), every one a cache miss, which is
 * the cap's own worst case and not a case anything has been observed reaching:
 *
 *     32 + 128 KB   COLD 23-50 ms   WARM 1.6-2.4 ms
 *     32 + 512 KB   COLD 34-62 ms   WARM 1.4-2.4 ms
 *
 * So ~+10 ms on a poll where 32 agents are all writing at once, and NOTHING on
 * the ordinary poll: the warm path is 32 `stat` calls either way, because the
 * rungs are only walked on a cache miss. (The pair was measured twice in
 * alternating order, in a fresh process each time, because the OS page cache
 * flatters whichever ladder runs second — the first ordering had 512 KB coming
 * out FASTER than 128, which is how that shows up.)
 *
 * AND IT DOES NOT FIX EVERYTHING, which is the honest half. The other live agent
 * — a 5.72 MB transcript, hours into a tool run — is not recovered at 512 KB and
 * is not recovered at 2 MB either. There is no window that makes "this agent has
 * said nothing for hours" into a sentence, and the row's answer there is its tool
 * count and no line, which is exactly what it should be.
 *
 * What the ladder does NOT do is guess. An agent with no prose in its last
 * 512 KB keeps its tool count and its tail and says nothing — never a blank
 * line, never the parent's sentence.
 */
export const TAIL_FINAL_BYTES = 512 * 1024;

/**
 * How many agents one poll may read for, before the cap sheds.
 *
 * A ceiling on a pathological fan-out rather than a routine limit: the panel
 * draws a handful of agents at a time (4 live on this machine as this was
 * written), and the busiest minute in the whole corpus had 27 distinct agents
 * writing at once — so 32 covers the worst thing that has actually happened
 * here. At the measured 0.64 ms per 32 KB read, a full cap of cold reads is
 * ~20 ms of I/O spread over `PREVIEW_CONCURRENCY` lanes; a poll where nothing
 * moved costs one `stat` per agent (0.0022 ms) and no reads at all.
 */
export const MAX_AGENTS_PER_POLL = 32;

/**
 * How many files' results the mtime cache keeps.
 *
 * Bounded because the cache is keyed by PATH and a long-running server sees
 * every agent that was ever live, not just the ones on screen: 2,471 agents ran
 * here in five weeks, and an unbounded map is a slow leak of sentences nothing
 * will ask for again. Evicted in least-recently-USED order (see `remember`),
 * which for this access pattern is the same as least-recently-live.
 */
export const PROSE_CACHE_MAX = 256;

/** One subagent's newest sentence, as the panel will draw it. */
export interface AgentSentence {
  /** Sanitized, one line, capped at `SENTENCE_MAX_CHARS`. */
  text: string;
  /**
   * The transcript entry's OWN `timestamp`, verbatim.
   *
   * KEPT AND RETURNED BESIDE THE TEXT, exactly as `said` serves `atIso`, and it
   * is not decoration: it is the "said 4m ago" the tooltip prints, and it is
   * the anchor the per-agent tool ring is counted against — the same
   * `toolsSince` arithmetic the main loop's row already does, which is only
   * sound because both stamps come from ONE machine's clock. The agent's ring
   * entries carry the SENDER's `capturedAt` (the CLI host's own `perl
   * -MTime::HiRes`), and this stamp is written by that same CLI on that same
   * host — including for a REMOTE agent, whose transcript is rsync'd here
   * verbatim, timestamps and all. rsync moves the bytes; it does not restamp
   * them. What sync lag delays is the ARRIVAL of both, not their agreement.
   *
   * Guaranteed `Date.parse`-able: an entry whose timestamp is missing or
   * unparseable is skipped in favour of an older one, so no consumer of this
   * field ever gets a NaN.
   */
  atIso: string;
}

/** One live subagent to read for. */
export interface AgentProseTarget {
  sessionId: string;
  agentId: string;
  /**
   * The agent's OWN `agent-<id>.jsonl` key, as `Store.liveAgentFiles` resolved
   * it — never the parent transcript, never a flat project-level file. See that
   * method: an agent with no own file has no row there and must not appear here.
   */
  file: string;
  /**
   * `MAX(timestamp)` over the agent's rows — the cap's shed order and nothing
   * else. Compared as a STRING, which is a valid ordering for the ISO-8601-Z
   * stamps the scanner stores and cheaper than parsing 32 dates per poll.
   */
  lastActivityIso: string;
}

/** What one `read` pass did, beside what it found. */
export interface AgentProseResult {
  /** Sentence by `agentProseKey`; an agent with none is simply absent. */
  sentences: Map<string, AgentSentence>;
  /** Files actually opened — cache misses inside the cap. */
  filesRead: number;
  /** Eligible agents answered from cache, at the cost of one `stat`. */
  cacheHits: number;
  /** Agents dropped by the cap, in the order below. */
  shed: number;
  /** How many of `filesRead` needed the wider second pass. */
  retries: number;
}

/**
 * Separator for the composite result key below — the same byte, and the same
 * reason, as `store.ts`'s own `KEY_SEP`: NUL cannot occur in a session id or an
 * agent id, so the joined key stays unambiguous whatever else they contain.
 *
 * MUST stay a `\u0000` escape. A literal NUL byte in a source file makes git
 * classify the WHOLE file as binary: `git diff` stops rendering it, `git grep`
 * and blame return nothing for it, and a reviewer sees `Bin 0 -> 18948 bytes`
 * instead of a diff. That is not hypothetical here — it is exactly how
 * `test/agent-prose.test.ts` shipped in the first push of this PR, and the
 * inline literal this const replaces is the pattern that made it look normal.
 */
const KEY_SEP = "\u0000";

/**
 * The result key: session AND agent, joined by a NUL.
 *
 * `liveSessionAgents`' own spelling, for its reason — an agent id is unique in
 * practice, but keying on it alone silently merges a repeat, and this map is
 * built from the same pairs that query returns.
 */
export function agentProseKey(sessionId: string, agentId: string): string {
  return `${sessionId}${KEY_SEP}${agentId}`;
}

/** A cache entry: what the file looked like, and what was found in it. */
interface CachedProse {
  mtimeMs: number;
  size: number;
  /**
   * WHOSE sentence this is. The cache is keyed by PATH, and the scan applies a
   * per-agent filter, so a cached result is only reusable for the agent it was
   * read for. Two agents sharing one file has never been observed here (0 of
   * 2,471 since 2026-07-01, and `liveAgentFiles`' rule makes it hard) — but a
   * cache that answered the wrong agent would be exactly the misattribution
   * that rule exists to prevent, arriving through the back door.
   *
   * WHAT THIS FIELD CLOSES IS THE MISATTRIBUTION, and only that. It is not a
   * complete answer to a shared file: with one entry per path, two agents
   * reading the same one evict each other every poll and neither ever hits the
   * cache, so the pair costs a real read each, forever. That is a COST, not a
   * wrong answer, it is bounded by the same window and cap as everything else
   * here, and at 0 occurrences in the corpus it is not worth a per-(path,agent)
   * key. Said out loud so a future shared-file case is read as expected slowness
   * rather than a puzzle.
   */
  agentId: string;
  /** `null` is a REMEMBERED MISS — an unchanged file misses again. */
  sentence: AgentSentence | null;
}

/**
 * The live panel's per-agent sentence reader — one instance per server, because
 * the cache is the whole point of it being an object at all.
 *
 * THE ROUTE'S "NO DISK I/O" INVARIANT ENDS HERE, deliberately and visibly.
 * `/api/live` has never touched the filesystem: it folds in-memory state and
 * runs batched queries, which is what let it be safe on a 10 s poll per open
 * browser. This adds bounded reads to that poll, and the three bounds are the
 * argument that it stays safe:
 *
 *   1. WINDOWED. A tail read costs its window, not the file — 32 KB whether the
 *      transcript is 412 KB or 100 MB (`tailScan`).
 *   2. CACHED. An agent that has not written since the last poll costs one
 *      `stat` and no read. A live fan-out is mostly idle agents at any instant.
 *   3. CAPPED. At most `MAX_AGENTS_PER_POLL` files per pass, shed in a stated
 *      order, `PREVIEW_CONCURRENCY` lanes wide.
 */
export class AgentProseReader {
  private readonly sourceBase: string | undefined;
  /**
   * The ladder, ASCENDING and DEDUPED — see `scan`. Held as a list rather than
   * as named fields because the rung count is a tuning decision that has already
   * changed once (PR 3 shipped two, PR 4 added the 512 KB one), and a third
   * named field is how a caller ends up passing a retry wider than the final
   * pass without anything noticing.
   */
  private readonly rungs: number[];
  private readonly cap: number;
  private readonly cacheMax: number;
  private readonly cache = new Map<string, CachedProse>();

  constructor(
    opts: {
      sourceBase?: string;
      firstBytes?: number;
      retryBytes?: number;
      finalBytes?: number;
      cap?: number;
      cacheMax?: number;
    } = {},
  ) {
    this.sourceBase = opts.sourceBase;
    const first = opts.firstBytes ?? TAIL_FIRST_BYTES;
    // A rung at or below the one KEPT before it is DROPPED rather than walked:
    // it would read the same bytes again and find the same nothing.
    //
    // FOLDED AGAINST THE LAST KEPT VALUE, not against the original neighbour.
    // The `filter((b, i, all) => i === 0 || b > all[i - 1])` this replaced
    // compared against the INPUT, so a rung that had itself been dropped still
    // shadowed the one after it — and when the dropped rung was strictly
    // SMALLER than the last kept one, the result was a DESCENDING ladder:
    // `{first: 512 KB, retry: 32 KB, final: 128 KB}` dropped the 32 KB (not
    // > 512 KB) and then kept the 128 KB (> the input's 32 KB), producing a
    // second pass that reads strictly fewer bytes than the first and can
    // therefore only find less. Measured on every ordering of the three knobs,
    // that is the ONLY input class where the two folds disagree; the fix is the
    // same rule stated correctly — each rung must widen on the widest window
    // actually walked so far.
    //
    // WHAT THIS DOES NOT DO, said out loud because it reads like it should:
    // THE THREE KNOBS ARE INDEPENDENT AND EACH KEEPS ITS OWN DEFAULT, so
    // `{firstBytes: N, retryBytes: N}` is NOT "one rung" — the untouched
    // `finalBytes` default (512 KB) is still wider than N and is still walked.
    // Collapsing the ladder means passing all three (`test/agent-prose.test.ts`
    // does, and pins this edge). No fold can infer "the caller wanted one rung"
    // from a knob the caller never mentioned.
    this.rungs = [first, opts.retryBytes ?? TAIL_RETRY_BYTES, opts.finalBytes ?? TAIL_FINAL_BYTES]
      .reduce<number[]>((kept, b) => {
        if (!kept.length || b > kept[kept.length - 1]!) kept.push(b);
        return kept;
      }, []);
    this.cap = opts.cap ?? MAX_AGENTS_PER_POLL;
    this.cacheMax = opts.cacheMax ?? PROSE_CACHE_MAX;
  }

  /**
   * The newest sentence of each of these agents, for one poll.
   *
   * THE SHED ORDER IS PART OF THE CONTRACT, not an implementation detail. The
   * server cannot know which rows the client actually draws — the twisty state
   * that decides it is client-only — so the cap sheds from a set that is larger
   * than what is on screen. With no order that shed is whatever order the query
   * returned, and the same agent gains and loses its sentence between two polls
   * of an unchanged panel, which reads as flicker with no cause. So:
   * MOST-RECENTLY-ACTIVE FIRST, ties broken by agent id, both total orders over
   * the input — the same rows are shed every poll until the underlying activity
   * itself changes.
   *
   * Never throws: every failure path (unresolvable key, vanished file, garbage
   * lines) is an agent with no sentence, which the row already has to render.
   */
  async read(targets: readonly AgentProseTarget[]): Promise<AgentProseResult> {
    const sentences = new Map<string, AgentSentence>();
    if (!targets.length) {
      return { sentences, filesRead: 0, cacheHits: 0, shed: 0, retries: 0 };
    }
    const ordered = [...targets].sort(
      (a, b) =>
        (a.lastActivityIso < b.lastActivityIso ? 1 : a.lastActivityIso > b.lastActivityIso ? -1 : 0) ||
        (a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0),
    );
    const eligible = ordered.slice(0, Math.max(0, this.cap));
    let filesRead = 0;
    let cacheHits = 0;
    let retries = 0;
    const found = await mapPool(eligible, PREVIEW_CONCURRENCY, async (t) => {
      const outcome = await this.readOne(t);
      if (outcome.cached) cacheHits++;
      else if (outcome.opened) filesRead++;
      if (outcome.retried) retries++;
      return outcome.sentence;
    });
    for (let i = 0; i < eligible.length; i++) {
      const sentence = found[i];
      const t = eligible[i]!;
      if (sentence) sentences.set(agentProseKey(t.sessionId, t.agentId), sentence);
    }
    return { sentences, filesRead, cacheHits, shed: ordered.length - eligible.length, retries };
  }

  /**
   * One agent: resolve, `stat`, and either answer from cache or read.
   *
   * The `stat` is what makes the cache a cache rather than a guess. "Has this
   * file grown" is the only question that can be answered without opening it,
   * and it is the exact question: an agent transcript is APPEND-ONLY, so an
   * unchanged (mtime, size) pair means the newest entry is the one already
   * remembered — including when that entry was a MISS.
   *
   * `statSync` on purpose. This runs inside a `mapPool` lane on a route that
   * awaits everything else, and the async form costs a thread-pool hop per
   * agent to save a syscall that measured 0.0022 ms warm — a full cap of 32 of
   * them is 0.07 ms, an order of magnitude under ONE of the reads they avoid
   * (0.64 ms).
   */
  private async readOne(t: AgentProseTarget): Promise<{
    sentence: AgentSentence | null;
    cached: boolean;
    opened: boolean;
    retried: boolean;
  }> {
    const miss = { sentence: null, cached: false, opened: false, retried: false };
    // ONE resolution, here rather than inside `tailScan`: the `stat` below and
    // the read must be the same file, and `resolveSourceFile` returns an
    // absolute path that `tailScan` then passes through unchanged. Null means
    // unresolvable — a relative key with no base — which is a file this server
    // cannot name, not one it failed to read.
    const path = resolveSourceFile(this.sourceBase, t.file);
    if (path === null) return miss;
    let mtimeMs: number;
    let size: number;
    try {
      const st = statSync(path);
      mtimeMs = st.mtimeMs;
      size = st.size;
    } catch {
      // Gone, unreadable, or an unmounted remote root. Drop any memory of it —
      // a file that comes back is a file to read again.
      this.cache.delete(path);
      return miss;
    }
    const cached = this.cache.get(path);
    if (cached && cached.mtimeMs === mtimeMs && cached.size === size && cached.agentId === t.agentId) {
      // Touch, so the eviction order below stays least-recently-USED.
      this.remember(path, cached);
      return { sentence: cached.sentence, cached: true, opened: false, retried: false };
    }
    const { sentence, retried, errored } = await this.scan(path, t);
    if (errored) {
      // A FAILED READ IS NOT A MISS, and this branch is the whole reason
      // `tailScan` reports the two apart. The memo key is (mtime, size), and an
      // EACCES, an I/O blip or a remote root that went away between the `stat`
      // above and the slice moves NEITHER — so remembering here would pin a
      // `null` under a key nothing can invalidate, and a finished agent's
      // sentence would be gone for the life of the process. Drop any memory
      // instead and let the next poll, ten seconds away, read it again. Mirrors
      // exactly what the `statSync` catch above already does; the read side was
      // the half that did not.
      this.cache.delete(path);
      // NOT counted as a file read either: `filesRead` is "files actually
      // opened", and this one was not.
      return { sentence: null, cached: false, opened: false, retried };
    }
    this.remember(path, { mtimeMs, size, agentId: t.agentId, sentence });
    return { sentence, cached: false, opened: true, retried };
  }

  /**
   * The fallback ladder: 32 KB, then 128 KB, then 512 KB, then nothing.
   *
   * A WIDER RUNG IS ONLY WALKED WHEN THE ONE BEFORE IT BOTH MISSED AND DID NOT
   * SEE THE WHOLE FILE. `wholeFile` is what stops a 40 KB transcript being read
   * three times to find the same nothing — and it covers a file that is missing
   * or unresolvable too, which `tailScan` reports the same way, so a vanished
   * transcript is read ZERO times rather than three.
   *
   * A read that FAILED is the one thing that is neither a hit nor a clean miss.
   * It stops the ladder (a wider window on an unreadable file is a second error,
   * not a second chance) and it does not license a memo — see `readOne`, which
   * is why this is propagated rather than folded into "no sentence".
   *
   * `retried` is "did this file need more than the first window", whatever rung
   * finally answered. It feeds a counter, not a decision — and that counter is
   * RETURNED BUT UNCONSUMED, deliberately, along with `filesRead` and
   * `cacheHits`. All three are COST, and cost is already observable from
   * outside as latency; they ride on the result so a harness or a probe can
   * read them without this class growing a logger of its own. (This note used
   * to say "a counter the route logs". The route logged none of them.)
   *
   * `shed` IS THE EXCEPTION and the route does surface it, once per process:
   * it is the one bound whose effect is invisible in the payload, because a
   * shed agent's row is indistinguishable from an agent that has not spoken.
   */
  private async scan(
    path: string,
    t: AgentProseTarget,
  ): Promise<{ sentence: AgentSentence | null; retried: boolean; errored: boolean }> {
    for (const [i, bytes] of this.rungs.entries()) {
      const pass = await this.scanOnce(path, t, bytes);
      if (pass.errored) return { sentence: null, retried: i > 0, errored: true };
      if (pass.sentence || pass.wholeFile || i === this.rungs.length - 1) {
        return { sentence: pass.sentence, retried: i > 0, errored: false };
      }
    }
    // Unreachable: `rungs` always holds at least the first window.
    return { sentence: null, retried: false, errored: false };
  }

  /** One windowed pass: the newest entry in it that is prose this agent wrote. */
  private async scanOnce(
    path: string,
    t: AgentProseTarget,
    bytes: number,
  ): Promise<{ sentence: AgentSentence | null; wholeFile: boolean; errored: boolean }> {
    // A BOX rather than a bare `let`, for the reason `collectAgentPromptPreview`
    // needs an `as string` on its result: TypeScript narrows a `let` to its
    // initializer and does not un-narrow it for an assignment made inside a
    // callback, so the honest spelling of "the callback filled this in" is a
    // field, not a cast.
    const out: { sentence: AgentSentence | null } = { sentence: null };
    const scan = await tailScan(path, bytes, (line) => {
      const entry = parseEntry(line) as any;
      if (!entry) return false;
      // Every line of an agent transcript carries the PARENT session's id — the
      // guard `collectAgentPromptPreview` and `collectAgentDetail` both apply,
      // and the reason a replayed line of some other session cannot supply a
      // sentence here.
      if (entry.sessionId !== t.sessionId) return false;
      // DELEGATED WORK ONLY, and this is the guard that makes a wrong sentence
      // impossible rather than merely unlikely. The file is the agent's own by
      // construction (`liveAgentFiles`), but "by construction" is a property of
      // the caller, and the failure it protects against — printing the MAIN
      // LOOP's newest line on a subagent's row as the agent's own words — is
      // the one this whole mechanism must never produce. A main-loop entry has
      // no `isSidechain`, so requiring it costs nothing and closes the door
      // from this side too. Measured across 412 agent transcripts since
      // 2026-07-01: all 3,737 prose entries in them carry `isSidechain: true`.
      if (entry.isSidechain !== true) return false;
      // Present-and-different is positive evidence the line is some other
      // agent's; ABSENT is no evidence at all (older transcripts predate the
      // field — though all 3,737 entries above carry it). So: verified when it
      // is there, not required.
      if (typeof entry.agentId === "string" && entry.agentId && entry.agentId !== t.agentId) {
        return false;
      }
      // `allowSidechain`, and it is the whole difference from the main loop's
      // reader: every line of a real agent transcript is flagged `isSidechain`
      // (which the gate above now REQUIRES), so the default would reject the
      // file entirely. The other flags (`isMeta`, `isApiErrorMessage`) still
      // apply — the harness's "API Error: 529 Overloaded" lands last in an
      // aborted turn, and it is not what the agent said.
      const text = assistantTextFromEntry(entry, { allowSidechain: true });
      if (text === null) return false;
      const one = sanitizeOneLine(text, SENTENCE_MAX_CHARS);
      // Whitespace-only prose is not a sentence. Keep walking BACKWARDS rather
      // than returning a hit with nothing in it: a blank line on the row is the
      // one output this reader must never produce.
      if (one === null) return false;
      const atIso = entry.timestamp;
      // The stamp is copied verbatim off the JSONL by everything upstream and
      // validated by nothing, so it is validated here — the field is the
      // tooltip's anchor and PR 4's ring anchor, and an entry whose stamp
      // cannot be parsed simply is not the sentence: the walk goes on to an
      // older one that can.
      if (typeof atIso !== "string" || !Number.isFinite(Date.parse(atIso))) return false;
      out.sentence = { text: one, atIso };
      return true;
    });
    return { sentence: out.sentence, wholeFile: scan.wholeFile, errored: scan.errored };
  }

  /** Insert-or-refresh, evicting the least recently used entry past the bound. */
  private remember(path: string, entry: CachedProse): void {
    // Delete first: `Map` keeps INSERTION order, so re-setting an existing key
    // in place would leave it where it was and make the eviction below shed a
    // file that is being read every poll.
    this.cache.delete(path);
    this.cache.set(path, entry);
    if (this.cache.size <= this.cacheMax) return;
    for (const k of this.cache.keys()) {
      this.cache.delete(k);
      if (this.cache.size <= this.cacheMax) return;
    }
  }
}
