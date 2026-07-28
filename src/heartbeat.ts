// LIVE layer (live-agents PR 1): the in-memory store behind `POST /api/heartbeat`
// and `GET /api/live`, plus (PR 4) the validation for `POST /api/attention` —
// the second ingress, which marks a session as blocked waiting for a human.
// Its body is validated SEPARATELY (`parseAttention`) rather than as a variant
// of a heartbeat, because a heartbeat's counters are the input to the
// working/idle fold and a stamp has none: routed through `record()`, its
// vanished counters would read as movement and fabricate a `working` verdict
// for a session that is stopped at a prompt.
//
// Everything else in this dashboard is RETROSPECTIVE — transcripts land on disk,
// the scanner ingests them into `messages`, rollups read that. That pipeline can
// only ever show you what a session already finished doing, minutes late. The
// live layer is the other half: every open Claude Code session pipes its
// status-line JSON blob through `scripts/capture-session-heartbeat.sh`, which
// condenses it to ~300 bytes and POSTs it here every ~10s. So this module holds
// "what is running RIGHT NOW", keyed by (host, sessionId), latest write wins.
//
// Three properties are load-bearing and easy to get wrong:
//
//   1. STALENESS IS MEASURED AGAINST THE SERVER'S RECEIVE CLOCK, never the
//      heartbeat's own `capturedAt`. The senders are different machines with
//      independently drifting clocks; trusting their timestamps would let a
//      skewed host either pin a dead session alive forever or evict a live one.
//      `capturedAt` is retained for diagnostics only.
//   2. THE STORE IS BOUNDED. It is fed by an unauthenticated HTTP endpoint on a
//      Tailscale address, so both the number of keys (per-host session ceiling)
//      and the write rate (per-key throttle) are capped, and excess is DROPPED,
//      not errored — a misbehaving sender must not be able to grow the process
//      or turn into a log flood.
//   3. EACH KEY CARRIES A DERIVED-STATE RECORD ALONGSIDE THE RAW PAYLOAD. The
//      working/idle verdict is computed from counter advance ACROSS
//      heartbeats (see livestate.ts), so it needs somewhere per-key to
//      remember the last counters and when they last moved. The counter half
//      of that fold runs on the INGEST path, once per accepted beat, so the
//      clock advances on the senders' cadence rather than on whether anyone is
//      watching. The record is mirrored with the rest, so a restart resumes the
//      state machine instead of resetting every session's "working 4m" clock.
//
// A small JSON mirror under `data/` is written back so a server restart (which
// happens on every deploy) doesn't blank the panel for a full heartbeat period.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { LiveSessionState } from "./livestate";

/** Default mirror file for the in-memory store (see `HeartbeatStore`). */
export const DEFAULT_HEARTBEAT_PATH = "data/heartbeats.json";

/**
 * Hard body cap for `POST /api/heartbeat`. The real payload is ~300 bytes; 4 KB
 * is a generous ceiling that still refuses anything worth buffering. Enforced on
 * `Content-Length` BEFORE reading the body — `await req.json()` would have to
 * buffer the whole thing first to find out how big it was.
 */
export const HEARTBEAT_MAX_BYTES = 4096;

/**
 * Minimum spacing between accepted heartbeats for one (host, sessionId). The
 * capture script self-throttles to ~10s, so this is purely the server-side
 * backstop against a broken or hostile sender; it sits well below 10s so normal
 * jitter never costs a legitimate beat.
 */
export const HEARTBEAT_MIN_INTERVAL_MS = 4_000;

/**
 * Ceiling on distinct live sessions tracked per host. ~5-10 sessions heartbeat
 * per machine in practice; 64 is far above the working set and still bounds the
 * map. Beyond it, NEW keys are dropped while existing ones keep updating — so a
 * flood of junk session ids can never evict the real sessions.
 */
export const HEARTBEAT_MAX_SESSIONS_PER_HOST = 64;

/**
 * Ceiling on distinct live sessions tracked across ALL hosts.
 *
 * The per-host cap alone bounds nothing: `host` is attacker-chosen, so N invented
 * hostnames buy N × `maxPerHost` entries. This is the cap that actually bounds
 * the map (and therefore the mirror file and every `/api/live` response). Well
 * above the real working set — two machines × ~10 sessions.
 */
export const HEARTBEAT_MAX_SESSIONS_TOTAL = 512;

/** Session ids are uuids; anything else is a malformed or hostile sender. */
const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * `hostname -s`, held to the same charset as the session id.
 *
 * Not cosmetic: the raw host is a map-key component, is echoed into
 * `/api/live`'s `unaliasedHosts`, and reaches `console.warn` — where an
 * unvalidated newline would forge log lines. Truncating instead of rejecting
 * would also let one machine occupy several host groups by suffix, so anything
 * off-charset (or over-long) is refused outright.
 */
const HOST_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** One condensed status-line blob, exactly as the capture script sends it. */
export interface Heartbeat {
  /** RAW `hostname -s` of the sender — mapped to the config vocabulary later. */
  host: string;
  /** Claude Code's session id; identical to `messages.session_id` (verified). */
  sessionId: string;
  /** The session's `workspace.current_dir`. Display fallback only, never stored. */
  cwd: string;
  /** Model display name (or id) currently selected. */
  model: string | null;
  /** Percent of the context window CONSUMED (0-100). */
  contextPct: number | null;
  /** Absolute context tokens in use, when the blob reports them. */
  contextTokens: number | null;
  /** `cost.total_cost_usd` — the session's spend, subagents included. */
  sessionCostUSD: number | null;
  /**
   * `cost.total_duration_ms`. WALL CLOCK: it advances on every status-line
   * render whether or not the session is doing anything, so it is NEVER a work
   * signal. Kept because it is the session's age, which is worth showing.
   */
  sessionDurationMs: number | null;
  /** The real session title straight from the blob (`session_name`). */
  sessionName: string | null;
  /** Sender's clock at capture. DIAGNOSTIC ONLY — see the file header. */
  capturedAt: string | null;
}

/** One live session as held in the store. */
export interface HeartbeatRecord {
  /** Host in the CONFIG vocabulary (`mini` / `macpro`), post-alias-resolution. */
  host: string;
  /** How `host` was arrived at — `raw` means nothing matched (misconfigured). */
  hostVia: "alias" | "db" | "raw";
  /** The `hostname -s` the sender actually reported. */
  rawHost: string;
  sessionId: string;
  /** Latest heartbeat for this key; earlier ones are discarded, not merged. */
  latest: Heartbeat;
  /** SERVER receive time (ms). The only clock staleness is measured against. */
  receivedAtMs: number;
  /** Server receive time of the FIRST heartbeat seen for this key. */
  firstSeenMs: number;
  /**
   * Working/idle verdict for this key, or null until something has computed
   * one. The store never derives it itself: it is written via `setDerived` by
   * BOTH the ingest path (counter fold, once per accepted beat) and the
   * `/api/live` handler (DB- and config-derived signals — transcript growth,
   * per-host lag — the store has no business knowing). The store's job is to
   * CARRY it, across heartbeats and across a restart via the mirror.
   */
  derived: LiveSessionState | null;
}

/** A finite number off a mirrored record, or null. */
function mirroredMs(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Accept a mirrored derived record, or null when it isn't one. */
function parseDerived(raw: unknown): LiveSessionState | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (o.state !== "working" && o.state !== "idle" && o.state !== "needs-attention") return null;
  if (typeof o.sinceMs !== "number" || !Number.isFinite(o.sinceMs)) return null;
  const counters: Record<string, number> = {};
  if (o.lastCounters && typeof o.lastCounters === "object") {
    for (const [k, v] of Object.entries(o.lastCounters as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v)) counters[k] = v;
    }
  }
  const needsAttentionAtMs = mirroredMs(o.needsAttentionAtMs);
  return {
    // A `needs-attention` state whose STAMP didn't survive the mirror (absent,
    // or not a finite number) degrades to `idle` rather than coming back red.
    // Red-with-no-stamp is the one unrecoverable row on the panel: `liveState`
    // clears the state via the stamp, so with no stamp there is nothing to
    // clear, nothing to age out at ATTENTION_STALE_MS, and no fold — a
    // permanent sort-first ghost. Same guard as `attentionMessage` below, which
    // has never been trusted without its stamp either.
    state: o.state === "needs-attention" && needsAttentionAtMs === null ? "idle" : o.state,
    sinceMs: o.sinceMs,
    lastCounters: counters,
    lastAdvancedAtMs: mirroredMs(o.lastAdvancedAtMs),
    // Absent in a mirror written before this field existed — null is the
    // correct reading of that ("no DB signal has vouched for it"), and the
    // next poll refills it.
    lastSignalAtMs: mirroredMs(o.lastSignalAtMs),
    // Restored across a restart on purpose: a deploy in the seconds after a
    // permission prompt must not swallow the one row on the panel that is
    // waiting for a human. `state` above is restored with it, so a mirror
    // written mid-prompt comes back red rather than as a bare `idle`.
    needsAttentionAtMs,
    // Never trusted from the mirror without its stamp — a message with no
    // stamp would be an excerpt with nothing to attach it to. Re-capped here
    // as well as on ingress: this file is on disk, where a deploy can touch it.
    attentionMessage:
      needsAttentionAtMs === null ? null : str(o.attentionMessage, ATTENTION_MESSAGE_MAX_CHARS),
    finishedHintUntilMs: mirroredMs(o.finishedHintUntilMs),
  };
}

/**
 * Hard body cap for `POST /api/attention` — the same 4 KB ceiling, enforced the
 * same way (on `Content-Length`, before the body is read). The real payload is
 * smaller than a heartbeat's; the cap is about what the server is willing to
 * buffer, not about what the sender should need.
 */
export const ATTENTION_MAX_BYTES = 4096;

/**
 * Minimum spacing between accepted attention stamps for one session.
 *
 * The hook fires once per prompt, so this never bites in normal operation; it
 * is the backstop for a hook wired into a loop, on an ingress with no auth. It
 * matches the heartbeat's floor for the same reason it exists there.
 */
export const ATTENTION_MIN_INTERVAL_MS = 4_000;

/**
 * Cap on the hook message excerpt kept with a stamp.
 *
 * The message is the useful context on a red row ("Claude needs your permission
 * to use Bash"), and it is also attacker-supplied text that ends up in a JSON
 * payload and on a page. Short enough to fit a row, long enough to name the
 * tool.
 */
export const ATTENTION_MESSAGE_MAX_CHARS = 120;

/** One needs-attention stamp, exactly as `scripts/capture-needs-attention.sh` sends it. */
export interface AttentionSignal {
  /** RAW `hostname -s` of the sender. Diagnostic only — see `parseAttention`. */
  host: string;
  /** The hook's `session_id`; the same id space as the heartbeat's (same CLI). */
  sessionId: string;
  /** Sanitized excerpt of the hook's `message`, or null when it carried none. */
  message: string | null;
  /** Sender's clock at capture. DIAGNOSTIC ONLY — see the file header. */
  capturedAt: string | null;
}

/**
 * Strip a hook message down to one harmless line, or null.
 *
 * The message is written by the CLI but its content is not: it names a tool and
 * can quote a command, so it carries whatever a prompt put there. Control
 * characters go first — a newline in this field would forge a log line the same
 * way an unvalidated host would (see `HOST_RE`) — then it is collapsed to
 * single spaces and cut to `ATTENTION_MESSAGE_MAX_CHARS`. Escaping for HTML is
 * NOT done here: the panel appends it as a text node, and pre-escaping would
 * put `&amp;` on the row.
 *
 * "One harmless line" also means one line that READS as what it is, so the BIDI
 * overrides and isolates go with the C0 controls. They are invisible characters
 * that reorder everything after them, which on a row whose entire job is to
 * tell you which tool you are about to authorize is the difference between a
 * message and a disguise.
 */
export function sanitizeAttentionMessage(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // Control characters as ESCAPES, never literally: a literal NUL in a source
  // file makes git treat it as binary and makes grep stop finding this line.
  const oneLine = raw.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g, " ").replace(/\s+/g, " ").trim();
  if (!oneLine) return null;
  return oneLine.length > ATTENTION_MESSAGE_MAX_CHARS
    ? `${oneLine.slice(0, ATTENTION_MESSAGE_MAX_CHARS - 1)}…`
    : oneLine;
}

/**
 * Strictly validate a decoded attention body, returning null when it is not one.
 *
 * Same identity discipline as `parseHeartbeat`, and for the same reasons: the
 * session id is the key this stamp is filed under and is validated at FULL
 * length against the same charset (it comes from the same CLI, so it is the
 * same id space), and the host is charset-checked because it reaches
 * `console.warn`. The host is NOT used to resolve a dashboard label here — the
 * stamp attaches to a session that is already in the store under a label the
 * heartbeat path resolved — so this endpoint never triggers a DB lookup at all,
 * which is one fewer thing an unauthenticated sender can spend.
 */
export function parseAttention(raw: unknown): AttentionSignal | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const host = typeof o.host === "string" ? o.host.trim() : "";
  if (!HOST_RE.test(host)) return null;
  const sessionId = typeof o.sessionId === "string" ? o.sessionId.trim() : "";
  if (!SESSION_ID_RE.test(sessionId)) return null;
  return {
    host,
    sessionId,
    message: sanitizeAttentionMessage(o.message),
    capturedAt: str(o.capturedAt, 40),
  };
}

/** Cap a string field, or return null when it isn't a usable string. */
function str(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!t) return null;
  return t.length > max ? t.slice(0, max) : t;
}

/** A finite number in [min, max], or null. Rejects (rather than clamps) NaN. */
function num(v: unknown, min: number, max: number): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  if (v < min || v > max) return null;
  return v;
}

/**
 * Strictly validate a decoded heartbeat body, returning null when it is not one.
 *
 * "Strictly" applies to the two fields that key the store (`host`, `sessionId`):
 * a body missing either, or carrying a session id that isn't uuid-shaped, is
 * rejected outright. Every other field is best-effort — a torn write from a
 * status-line render that got killed mid-`jq` (the PR 0 probe saw these in the
 * wild) still carries a usable identity, and showing a live session with a blank
 * cost beats dropping it. Wrong-typed optional fields become null rather than
 * failing the whole beat.
 */
export function parseHeartbeat(raw: unknown): Heartbeat | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;

  // Both key fields are validated at FULL length, never truncated first: a
  // 400-char session id truncated to 128 would be accepted as some other
  // session's prefix, and a truncated hostname would silently found a new host
  // group. Length is part of the shape, so an over-long value is a rejection.
  const host = typeof o.host === "string" ? o.host.trim() : "";
  if (!HOST_RE.test(host)) return null;
  const sessionId = typeof o.sessionId === "string" ? o.sessionId.trim() : "";
  if (!SESSION_ID_RE.test(sessionId)) return null;

  return {
    host,
    sessionId,
    cwd: str(o.cwd, 512) ?? "",
    model: str(o.model, 128),
    contextPct: num(o.contextPct, 0, 100),
    contextTokens: num(o.contextTokens, 0, Number.MAX_SAFE_INTEGER),
    sessionCostUSD: num(o.sessionCostUSD, 0, 1e9),
    sessionDurationMs: num(o.sessionDurationMs, 0, Number.MAX_SAFE_INTEGER),
    sessionName: str(o.sessionName, 200),
    capturedAt: str(o.capturedAt, 40),
  };
}

/** What `HeartbeatStore.record` did with a beat. All three are non-errors. */
export type RecordOutcome = "accepted" | "throttled" | "over-capacity";

export interface HeartbeatStoreOptions {
  /**
   * Mirror file, so a restart doesn't blank the panel. `null` disables both the
   * load and the writes (tests, and any read-only deployment).
   */
  path?: string | null;
  /** Age (ms) at which a key with no fresh heartbeat is evicted. */
  staleMs?: number;
  minIntervalMs?: number;
  maxPerHost?: number;
  /** Ceiling across ALL hosts — the cap that actually bounds the map. */
  maxTotal?: number;
  /** Minimum spacing between mirror writes; the map itself is the source of truth. */
  mirrorIntervalMs?: number;
}

const KEY_SEP = "\u0000";

/**
 * Bounded, latest-wins map of live sessions keyed `(host, sessionId)`.
 *
 * Eviction is lazy (on read) rather than on a timer: there is no background work
 * to leak if the server is stopped, and the only consumer that cares — the
 * `/api/live` handler — is exactly where the current time is known.
 */
export class HeartbeatStore {
  private readonly map = new Map<string, HeartbeatRecord>();
  private readonly path: string | null;
  readonly staleMs: number;
  private readonly minIntervalMs: number;
  private readonly maxPerHost: number;
  private readonly maxTotal: number;
  private readonly mirrorIntervalMs: number;
  private lastMirrorMs = 0;
  private dirty = false;

  constructor(opts: HeartbeatStoreOptions = {}) {
    this.path = opts.path === undefined ? DEFAULT_HEARTBEAT_PATH : opts.path;
    this.staleMs = opts.staleMs ?? 15 * 60_000;
    this.minIntervalMs = opts.minIntervalMs ?? HEARTBEAT_MIN_INTERVAL_MS;
    this.maxPerHost = opts.maxPerHost ?? HEARTBEAT_MAX_SESSIONS_PER_HOST;
    this.maxTotal = opts.maxTotal ?? HEARTBEAT_MAX_SESSIONS_TOTAL;
    this.mirrorIntervalMs = opts.mirrorIntervalMs ?? 15_000;
    this.load();
  }

  private static key(host: string, sessionId: string): string {
    return `${host}${KEY_SEP}${sessionId}`;
  }

  /**
   * The record for a session id, whatever host label it is currently filed
   * under. A linear scan over a map the caps hold to a few hundred entries — a
   * second index would have to be kept honest across eviction, reload and the
   * host-upgrade move, which is more surface than the scan costs.
   */
  private findBySession(sessionId: string): [string, HeartbeatRecord] | null {
    for (const e of this.map) if (e[1].sessionId === sessionId) return e;
    return null;
  }

  /**
   * The verdict `record` would reach WITHOUT knowing the resolved host.
   *
   * Host resolution can cost a DB query, and a beat that is about to be
   * throttled or dropped for capacity has no use for its answer. Both of those
   * outcomes are decidable from the session id alone (a session's record is
   * found by id, and the total ceiling is host-independent), so the endpoint
   * asks here first and only resolves when this returns null. Without it, every
   * novel session id an unauthenticated sender invents buys an unthrottled
   * query.
   */
  precheck(sessionId: string, nowMs: number): RecordOutcome | null {
    const existing = this.findBySession(sessionId);
    if (existing) {
      return nowMs - existing[1].receivedAtMs < this.minIntervalMs ? "throttled" : null;
    }
    this.evict(nowMs);
    return this.map.size >= this.maxTotal ? "over-capacity" : null;
  }

  /**
   * Record one validated heartbeat under an already-resolved host label.
   *
   * Returns WHY a beat was not stored so the endpoint can answer 200 either way:
   * throttling and capacity are normal steady-state outcomes of an unauthenticated
   * ingress, not client errors, and answering 429/507 would only teach senders to
   * retry — which is the opposite of what a rate cap wants.
   */
  record(
    hb: Heartbeat,
    resolved: { host: string; via: "alias" | "db" | "raw" },
    nowMs: number,
  ): RecordOutcome {
    const key = HeartbeatStore.key(resolved.host, hb.sessionId);
    // A session id identifies ONE session, whatever host label it currently
    // resolves under, so the lookup is by session id rather than by key. This is
    // what makes host resolution sticky-upgradeable: a brand-new session on an
    // unaliased host necessarily resolves `raw` first (its rows don't exist
    // yet), then `db` once ingest lands. Keying on (host, sessionId) alone would
    // leave BOTH records live for a full stale window — the same session
    // rendered twice, in two host groups, its cost counted twice. Last
    // resolution wins, and the old key is moved rather than duplicated.
    const existing = this.findBySession(hb.sessionId);
    if (existing) {
      const [prevKey, prev] = existing;
      if (nowMs - prev.receivedAtMs < this.minIntervalMs) return "throttled";
      if (prevKey !== key) {
        this.map.delete(prevKey);
        prev.host = resolved.host;
        prev.sessionId = hb.sessionId;
      }
      prev.latest = hb;
      prev.receivedAtMs = nowMs;
      prev.rawHost = hb.host;
      prev.hostVia = resolved.via;
      this.map.set(key, prev);
      this.dirty = true;
      this.mirror(nowMs);
      return "accepted";
    }

    // New key: enforce the ceilings, but only after clearing out dead entries —
    // a machine that churns through short sessions would otherwise hit the cap
    // on stale keys that were about to be evicted anyway.
    this.evict(nowMs);
    if (this.map.size >= this.maxTotal) return "over-capacity";
    let onHost = 0;
    for (const r of this.map.values()) if (r.host === resolved.host) onHost++;
    if (onHost >= this.maxPerHost) return "over-capacity";

    this.map.set(key, {
      host: resolved.host,
      hostVia: resolved.via,
      rawHost: hb.host,
      sessionId: hb.sessionId,
      latest: hb,
      receivedAtMs: nowMs,
      firstSeenMs: nowMs,
      derived: null,
    });
    this.dirty = true;
    this.mirror(nowMs);
    return "accepted";
  }

  /**
   * Attach a freshly computed derived state to a record this store owns.
   *
   * Takes the record (as handed out by `entries`) rather than a key, so the
   * caller can't file a verdict under a key that has since moved hosts — the
   * sticky host upgrade in `record` MOVES a session between keys, and a
   * key-addressed setter would silently write into a hole after that.
   */
  setDerived(rec: HeartbeatRecord, derived: LiveSessionState, nowMs: number): void {
    rec.derived = derived;
    this.dirty = true;
    this.mirror(nowMs);
  }

  /**
   * The record for a session id, or null. Exists so the ingest path can fold
   * the counter signal into the record it just wrote (see `setDerived`) without
   * walking `entries`, which evicts and sorts the whole map per beat.
   */
  find(sessionId: string): HeartbeatRecord | null {
    return this.findBySession(sessionId)?.[1] ?? null;
  }

  /** Drop every key whose last SERVER-SIDE receive is older than `staleMs`. */
  evict(nowMs: number): number {
    let dropped = 0;
    for (const [k, r] of this.map) {
      if (nowMs - r.receivedAtMs > this.staleMs) {
        this.map.delete(k);
        dropped++;
      }
    }
    if (dropped) this.dirty = true;
    return dropped;
  }

  /** Live records, freshest first, after evicting stale ones. */
  entries(nowMs: number): HeartbeatRecord[] {
    this.evict(nowMs);
    return [...this.map.values()].sort((a, b) => b.receivedAtMs - a.receivedAtMs);
  }

  get size(): number {
    return this.map.size;
  }

  /**
   * Write the mirror file, at most every `mirrorIntervalMs` unless forced. Best
   * effort throughout: the map is the source of truth and a failed mirror only
   * costs one heartbeat period of panel content after a restart, so a full disk
   * or a read-only `data/` must never take down the ingest path.
   */
  mirror(nowMs: number, force = false): void {
    if (!this.path || !this.dirty) return;
    if (!force && nowMs - this.lastMirrorMs < this.mirrorIntervalMs) return;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const body = JSON.stringify({
        version: 1,
        writtenAtMs: nowMs,
        records: [...this.map.values()],
      });
      // Write-then-rename: a reader (or the next startup) never sees a partial
      // file, even if the process dies mid-write.
      const tmp = `${this.path}.tmp.${process.pid}`;
      writeFileSync(tmp, body);
      renameSync(tmp, this.path);
      this.lastMirrorMs = nowMs;
      this.dirty = false;
    } catch {
      // Ignore — see the doc comment.
    }
  }

  /**
   * Reload the mirror written by a previous process, dropping anything already
   * stale. Records are re-dated to their ORIGINAL receive time, not to now: a
   * restart must not resurrect a session that died while the server was down.
   *
   * The SAME ceilings the ingest path enforces apply here. The mirror is written
   * by this process, but it is a file on disk in a dir a deploy can touch, and a
   * cap that only holds on one of the two ways records enter the map isn't a cap
   * — a restart would be the way around it.
   */
  private load(): void {
    if (!this.path || !existsSync(this.path)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as unknown;
      const records = (parsed as { records?: unknown })?.records;
      if (!Array.isArray(records)) return;
      const nowMs = Date.now();
      const perHost = new Map<string, number>();
      for (const r of records) {
        if (this.map.size >= this.maxTotal) break;
        const rec = r as Partial<HeartbeatRecord>;
        const hb = parseHeartbeat(rec?.latest);
        if (!hb) continue;
        const host = typeof rec.host === "string" && rec.host ? rec.host : hb.host;
        const onHost = perHost.get(host) ?? 0;
        if (onHost >= this.maxPerHost) continue;
        const receivedAtMs =
          typeof rec.receivedAtMs === "number" && Number.isFinite(rec.receivedAtMs)
            ? rec.receivedAtMs
            : 0;
        if (nowMs - receivedAtMs > this.staleMs) continue;
        perHost.set(host, onHost + 1);
        this.map.set(HeartbeatStore.key(host, hb.sessionId), {
          host,
          hostVia: rec.hostVia === "alias" || rec.hostVia === "db" ? rec.hostVia : "raw",
          rawHost: typeof rec.rawHost === "string" ? rec.rawHost : hb.host,
          sessionId: hb.sessionId,
          latest: hb,
          receivedAtMs,
          firstSeenMs:
            typeof rec.firstSeenMs === "number" && Number.isFinite(rec.firstSeenMs)
              ? rec.firstSeenMs
              : receivedAtMs,
          // Restored, not reset: without this a deploy would put every live
          // session back to square one — no last counters to compare the next
          // beat against (so a working session reads idle for one beat) and a
          // "working 4m" clock restarted at 0.
          derived: parseDerived(rec.derived),
        });
      }
    } catch {
      // A corrupt mirror is not worth failing startup over — it repopulates
      // from live heartbeats within ~10s anyway.
    }
  }
}

export interface HostResolution {
  host: string;
  via: "alias" | "db" | "raw";
}

export interface HostResolverOptions {
  /** `hostname -s` → config host label, from `SyncConfig.hostAliases`. */
  aliases?: Record<string, string>;
  /** `SELECT host FROM messages WHERE session_id = ? LIMIT 1`, or null. */
  lookup?: (sessionId: string) => string | null;
  /** How long a successful DB lookup is trusted. */
  ttlMs?: number;
  /** How long a "no rows yet" answer is trusted before re-probing. */
  negativeTtlMs?: number;
  /** Called ONCE per raw hostname that resolved to nothing but itself. */
  onUnaliased?: (rawHost: string) => void;
}

/**
 * Ceiling on remembered unaliasable hostnames.
 *
 * `unaliased` is a diagnostic for a config gap — a real deployment has one or
 * two entries, ever. It is also fed by an unauthenticated endpoint and
 * serialized into every `/api/live` response, so without a cap a sender that
 * invents hostnames grows both the set and every response forever. Past the cap
 * the report is truncated rather than the resolution refused: resolution itself
 * still works, only the diagnostic stops taking new names.
 */
const MAX_UNALIASED = 32;

/** Ceiling on the (rawHost, sessionId) resolution memo — see `resolve`. */
const MAX_MEMO = 4096;

/**
 * Map a sender's `hostname -s` onto the host vocabulary the rest of the
 * dashboard uses (`mini`, `macpro` — the labels on `messages.host`).
 *
 * The capture script can only know the machine's real hostname; the DB knows the
 * label, and the two differ (`example-mini` vs `mini`). Getting this wrong is
 * worse than it sounds: an unmapped host silently becomes a THIRD host in the
 * panel, splitting one machine's sessions across two groups. So there are three
 * tiers, in order of trust:
 *
 *   1. `hostAliases` config — explicit, free, and correct.
 *   2. The DB: whatever host this session's rows were ingested under. Costs a
 *      query, so it is memoized per (rawHost, sessionId) WITH a TTL — including
 *      the negative case, which is GUARANTEED for a brand-new session (its rows
 *      don't exist until the next ingest, minutes later) and would otherwise be
 *      cached as "unknown" for the whole life of that session.
 *   3. The raw name, passed through and grouped on its own — plus a loud
 *      one-shot warning. A visible extra host group is a bug report; silently
 *      merging it into the wrong machine is a wrong number nobody notices.
 */
export class HostResolver {
  private readonly aliases: Record<string, string>;
  private readonly lookup: (sessionId: string) => string | null;
  private readonly ttlMs: number;
  private readonly negativeTtlMs: number;
  private readonly onUnaliased?: (rawHost: string) => void;
  private readonly memo = new Map<string, { host: string | null; expiresMs: number }>();
  private readonly warned = new Set<string>();

  constructor(opts: HostResolverOptions = {}) {
    // Null-prototype copy: the lookup key is attacker-supplied, so a plain
    // object would answer `"toString"` with a function inherited from
    // Object.prototype. See `resolve` — this is belt to that braces.
    this.aliases = Object.assign(Object.create(null) as Record<string, string>, opts.aliases);
    this.lookup = opts.lookup ?? (() => null);
    this.ttlMs = opts.ttlMs ?? 5 * 60_000;
    this.negativeTtlMs = opts.negativeTtlMs ?? 30_000;
    this.onUnaliased = opts.onUnaliased;
  }

  /** Hostnames that resolved to nothing but themselves — surfaced on `/api/live`. */
  readonly unaliased = new Set<string>();

  resolve(rawHost: string, sessionId: string, nowMs: number): HostResolution {
    // `Object.hasOwn`, not a bare index: `rawHost` comes off the wire, so
    // `"toString"` on a plain object would hand back a FUNCTION, which then
    // becomes the host label — a store key that isn't a string prefix and an
    // `/api/live` group whose `localeCompare` sort throws, 500ing the panel
    // until the record ages out.
    if (Object.hasOwn(this.aliases, rawHost)) {
      const alias = this.aliases[rawHost];
      if (typeof alias === "string" && alias) return { host: alias, via: "alias" };
    }

    const key = `${rawHost}${KEY_SEP}${sessionId}`;
    const hit = this.memo.get(key);
    if (hit && hit.expiresMs > nowMs) {
      return hit.host
        ? { host: hit.host, via: "db" }
        : this.unresolvable(rawHost);
    }
    let found: string | null = null;
    try {
      found = this.lookup(sessionId) || null;
    } catch {
      found = null;
    }
    this.memo.set(key, {
      host: found,
      expiresMs: nowMs + (found ? this.ttlMs : this.negativeTtlMs),
    });
    this.trimMemo(nowMs);
    return found ? { host: found, via: "db" } : this.unresolvable(rawHost);
  }

  /**
   * Last tier: the raw name, grouped on its own, reported once.
   *
   * Reporting happens HERE and not on the alias miss, because an alias miss is
   * not a config gap when the DB tier answers — the session lands in the right
   * host group either way. Reporting it there made `unaliasedHosts` name hosts
   * that appear nowhere in the panel, contradicting the promise that a phantom
   * host group always has a matching line explaining it.
   */
  private unresolvable(rawHost: string): HostResolution {
    if (!this.warned.has(rawHost) && this.warned.size < MAX_UNALIASED) {
      this.warned.add(rawHost);
      this.unaliased.add(rawHost);
      this.onUnaliased?.(rawHost);
    }
    return { host: rawHost, via: "raw" };
  }

  /**
   * Hold the memo under `MAX_MEMO`. Dropping only EXPIRED entries is not a
   * bound: inside the TTL a fast sender inventing session ids grows it freely.
   * So expired entries go first (they are pure waste), and if that isn't enough
   * the oldest live ones follow — Map iteration is insertion order, and losing a
   * memo entry only costs one extra DB lookup.
   */
  private trimMemo(nowMs: number): void {
    if (this.memo.size <= MAX_MEMO) return;
    for (const [k, v] of this.memo) {
      if (v.expiresMs <= nowMs) this.memo.delete(k);
    }
    for (const k of this.memo.keys()) {
      if (this.memo.size <= MAX_MEMO) break;
      this.memo.delete(k);
    }
  }
}
