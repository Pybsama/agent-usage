// Realtime Claude usage-limit snapshots (5-hour + 7-day windows).
//
// This data does NOT live in the transcripts the rest of the dashboard parses.
// The only machine-readable source is the JSON blob Claude Code pipes to the
// status-line command on each refresh: `rate_limits.five_hour` and
// `rate_limits.seven_day`, each `{ used_percentage, resets_at }`. Both are
// account-wide across models — there is no separate Fable-5 bucket; Fable 5 just
// drains these windows ~2x faster (see README). `scripts/capture-ratelimits.sh`,
// wired into the status line, writes one snapshot file per host into a snapshots
// dir; this module reads them back and picks one payload PER WINDOW (see
// bestSnapshotFor). Because the limit is
// account-global, any one machine's fresh snapshot is authoritative for the
// whole account.
//
// Parsing is pure (tested directly); only `readSnapshots` touches the disk.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface RateWindow {
  /** 0–100: percent of this window's limit consumed. */
  usedPercentage: number;
  /** Unix epoch seconds when the window resets. */
  resetsAt: number;
}

export interface RateLimitSnapshot {
  /** Capture time (unix epoch seconds) — drives staleness. */
  ts: number;
  /** Machine that reported it (informational; the limit is account-wide). */
  host: string;
  /** Active model id when captured, e.g. "claude-opus-4-8". */
  modelId: string;
  /** Display name when captured, e.g. "Opus 4.8". */
  modelDisplay: string;
  fiveHour: RateWindow | null;
  sevenDay: RateWindow | null;
  /**
   * The host's last real five-hour window, carried by `capture-ratelimits.sh`
   * under a blob that offered none (an idle session re-rendering after its
   * window rolled, 2026-09-06). Read by ONE consumer, `producedAfter`: it
   * proves this host's last turn was post-reset, and every later reading of a
   * monotone counter with it. It is not a five_hour — never a currentness
   * claim for step 3, the stale rule, or the five-hour card, whose one
   * demotable class is exactly what an expired window here would be.
   */
  fiveHourLast?: RateWindow | null;
  /**
   * The newest API turn behind this reading, in epoch seconds (`turned_at`,
   * written by the capture script). Absent on a file no dated blob has written:
   * one from an older script, or a new window's first undated write.
   */
  turnedAt?: number | null;
}

function parseWindow(v: unknown): RateWindow | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (typeof o.used_percentage !== "number" || typeof o.resets_at !== "number") {
    return null;
  }
  return { usedPercentage: o.used_percentage, resetsAt: o.resets_at };
}

/**
 * Parse one snapshot file's text. Returns null when malformed, missing a
 * capture timestamp, or carrying no window at all (API-key sessions).
 */
export function parseSnapshot(text: string): RateLimitSnapshot | null {
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;
  const o = obj as Record<string, unknown>;
  if (typeof o.ts !== "number") return null;
  const fiveHour = parseWindow(o.five_hour);
  const sevenDay = parseWindow(o.seven_day);
  if (!fiveHour && !sevenDay) return null;
  return {
    ts: o.ts,
    host: typeof o.host === "string" ? o.host : "unknown",
    modelId: typeof o.model_id === "string" ? o.model_id : "",
    modelDisplay: typeof o.model_display === "string" ? o.model_display : "",
    fiveHour,
    sevenDay,
    fiveHourLast: parseWindow(o.five_hour_last),
    turnedAt: typeof o.turned_at === "number" ? o.turned_at : null,
  };
}

/**
 * Read every `*.json` snapshot in `dir` (missing/unreadable -> skipped).
 *
 * SORTED BY FILENAME, which is not cosmetic. `compareWithin` is a total
 * preorder, so two payloads identical on every ordering key tie, and a tie
 * keeps whichever the loop saw first. The winner supplies `host`, `capturedAt`,
 * `stale` and the model to the card, so with `readdirSync`'s arbitrary order
 * that made the badge a function of directory layout — the same account state
 * could render differently after a file was renamed or a dir re-created.
 * Sorting makes the read a deterministic function of the FILENAMES, which is
 * the property the callers actually need and the cheapest place to get it. It
 * does NOT make the answer independent of what the files are called: two
 * payloads from one host that tie on every ordering key still resolve by name,
 * so renaming one can still change which object wins. Removing that last
 * dependence would need a tie-break on content, and nothing the card reads is
 * worth that.
 */
export function readSnapshots(dir: string): RateLimitSnapshot[] {
  if (!existsSync(dir)) return [];
  const out: RateLimitSnapshot[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".json")) continue;
    try {
      const snap = parseSnapshot(readFileSync(join(dir, name), "utf8"));
      if (snap) out.push(snap);
    } catch {
      // Ignore unreadable/partial files (e.g. a snapshot mid-write).
    }
  }
  return out;
}

/**
 * Read snapshots across several dirs at once (missing/unreadable dirs skipped).
 * The rate limit is account-wide, so a snapshot from ANY machine can be
 * authoritative — this is how the dashboard host folds in snapshots that other
 * machines sync in (e.g. `data/remote/<host>/…`) alongside its own local ones.
 */
export function readSnapshotsFrom(dirs: Iterable<string>): RateLimitSnapshot[] {
  const out: RateLimitSnapshot[] = [];
  for (const dir of dirs) out.push(...readSnapshots(dir));
  return out;
}

/**
 * Grace after a window's reset before it brands its blob as frozen (seconds).
 * Wide enough that a session that simply hasn't spoken to the API since a
 * reset a few minutes ago isn't misread as frozen.
 */
const FROZEN_BLOB_GRACE_SECONDS = 15 * 60;

/**
 * True when a window PRESENT on a payload has expired in WALL-CLOCK time,
 * past the grace band. Judged against `nowSec`, not the capture ts: Claude Code
 * re-renders an IDLE session's status line with the rate_limits from that
 * session's last API turn, so a days-old reading arrives stamped with a fresh
 * ts and only the window's own reset gives it away.
 */
function windowExpired(w: RateWindow | null, nowSec: number): boolean {
  return !!w && w.resetsAt < nowSec - FROZEN_BLOB_GRACE_SECONDS;
}

/**
 * True when the payload demonstrably predates the CURRENT five-hour window —
 * it carries a five_hour window and that window has already reset.
 *
 * A provenance tell, not a freshness one, and the asymmetry is the point. The
 * capture ts can say "5 seconds ago" over a payload the API produced days ago.
 * The five-hour window is the one part that cannot be back-dated: it names the
 * window the reading was taken in, so a five_hour that has already reset proves
 * the whole payload is at least a window old, whatever the ts claims.
 *
 * An ABSENT five_hour proves nothing either way and is NOT a tell — the status
 * line simply omits the window sometimes, and treating that as evidence of age
 * would permanently condemn every blob from a host that reports it that way.
 */
export function predatesCurrentFiveHour(s: RateLimitSnapshot, nowSec: number): boolean {
  return windowExpired(s.fiveHour, nowSec);
}

/**
 * The other side of the same tell: the payload was provably produced INSIDE the
 * current five-hour window, because it carries that window and the window is
 * STILL RUNNING — `resetsAt > nowSec`, with no grace.
 *
 * NOT the negation of `predatesCurrentFiveHour`, and the asymmetry is the whole
 * point of having two predicates. Grace is a FRESHNESS tolerance: it keeps a
 * session that simply hasn't spoken since a reset a few minutes ago from being
 * misread as dead. It is not a PROVENANCE proof, and reading it as one inverts
 * this function's meaning — a payload whose window reset ten minutes ago is
 * inside the grace band yet demonstrably was not produced in the current
 * window.
 *
 * What granting it CURRENT costs is precise, and it is NOT that a live reading
 * gets demoted: the filter drops only payloads whose five_hour expired PAST the
 * grace, so a payload with a running window is never dropped by it. What it
 * demotes is a MORE ADVANCED OLD reading — which is the 2026-09-01 shape
 * exactly, reproduced for the first fifteen minutes of every five-hour window.
 *
 * The opposite choice has its own cost, and neither is free: with `> nowSec`,
 * nothing in that band is CURRENT, so nothing demotes an ancient fossil either
 * and the highest percentage on disk wins. The two cases are observationally
 * identical — a just-reset payload beside a long-dead one, differing only in
 * which holds the higher percentage — so no rule can separate them from the
 * evidence here. `> nowSec` is chosen because its bad answer is only wrong when
 * a downward recalculation has actually happened, while the grace-tolerant
 * reading is wrong whenever one has not. See the follow-up plan.
 *
 * So the two predicates leave a NEUTRAL BAND — `resetsAt` in
 * `[nowSec - grace, nowSec]`, a window that has just ended. A payload there
 * neither triggers the provenance filter nor is dropped by it, which is the
 * honest reading of the evidence: it is too old to prove the current window and
 * too new to be proved a fossil. `candidates` still cannot empty, because
 * anything setting `anyCurrent` has `resetsAt > nowSec`, hence is not
 * `< nowSec - grace`, hence survives its own filter.
 */
function hasCurrentFiveHour(s: RateLimitSnapshot, nowSec: number): boolean {
  return !!s.fiveHour && s.fiveHour.resetsAt > nowSec;
}

/**
 * Window spans, spelled here rather than imported from `limits.ts` because that
 * module imports THIS one; `test/ratelimits.test.ts` pins them equal.
 */
export const SEVEN_DAY_SPAN_SECONDS = 7 * 24 * 3600;
export const FIVE_HOUR_SPAN_SECONDS = 5 * 3600;

/** True when a declared reset falls inside this weekly window's span. */
function resetInsideWindow(w: RateWindow, resetSec: number): boolean {
  return w.resetsAt - SEVEN_DAY_SPAN_SECONDS < resetSec && resetSec < w.resetsAt;
}

/**
 * True when the payload was provably produced AFTER `resetSec`: it carries a
 * five-hour window, and that window began after the reset. The same tell
 * `predatesCurrentFiveHour` reads, pointed the other way — the five_hour is the
 * one part of a payload the API dates, so a window that opened after the reset
 * proves the weekly reading beside it is a post-reset one. The grace absorbs
 * the 5/10-minute grid `resets_at` is rounded onto (see docs/rate-limits.md),
 * which can put the nominal start a few minutes after the true one.
 *
 * An absent five_hour is NOT neutral here, unlike in `predatesCurrentFiveHour`:
 * with no window to read — neither `fiveHour` nor a carried `fiveHourLast`,
 * this function's one extra source — the payload cannot prove, so while a
 * peer proves, it is dropped, for as long as the declared reset sits inside
 * the window. That is the point: both
 * fossils on record (2026-09-01's 82%, 2026-09-05's 48%) were idle sessions
 * re-rendering a cached reading with no five_hour — measured: the 82% blob is
 * in docs/frozen-ratelimit-blobs.md; the 48% one was read off the macpro's
 * live file on 2026-09-05 and is recorded only as prose in docs/rate-limits.md
 * ("Out-of-band resets"), the file having since been overwritten. WHY they carried
 * none is inferred, not measured: the status line reports the windows of the
 * session's last API turn, so a session idle since its five-hour window rolled
 * would have none to report, and the live macpro blob does carry one while
 * that machine is in use. What the rule costs is a host that is genuinely
 * ahead while reporting no five_hour; on the evidence above that host is not
 * active, and an active one carries the window its last request was made in.
 * The live host WAS then seen reporting none (2026-09-06: an idle mini session
 * re-rendering after its window rolled), and the revision is `fiveHourLast`:
 * the capture script keeps the host's last real window beside such a blob,
 * and it is read here and nowhere else. A time bound
 * was tried instead (24 h, fix round 1 of #190) and refuted by execution: the
 * fossil outlives any bound — nothing reaps it and its ts refreshes while
 * idle — so at the bound the card jumped back to the pre-reset percentage and
 * the gauge tick opened a second false drop-run.
 *
 * Since 2026-11-01 active sessions report none either, because Ultra has no
 * 5-hour limit. With no peer proving, this filter drops nothing, and step 3c in
 * `bestSnapshotFor` handles a reset instead.
 */
function producedAfter(s: RateLimitSnapshot, resetSec: number): boolean {
  // The carried `fiveHourLast` counts here and only here — see its doc.
  const w = s.fiveHour ?? s.fiveHourLast ?? null;
  return !!w && w.resetsAt - FIVE_HOUR_SPAN_SECONDS - FROZEN_BLOB_GRACE_SECONDS >= resetSec;
}

/**
 * True when the payload's weekly reading provably reflects the counter AFTER
 * `sec`: its newest API turn (`turned_at`) is later, or its OWN five-hour
 * window opened later. The capture `ts` proves nothing — an idle session
 * re-renders a cached reading with a fresh one. Unlike `producedAfter`, the
 * carried `fiveHourLast` does not count: the script carries it beside a higher
 * re-render on the premise of a monotone counter, which a Fable-only reset
 * breaks, so a pre-drop reading can carry a post-reset window. `buildLimits`
 * reads this to tell a post-Fable-reset reading from a pre-drop one.
 */
export function readingAfter(s: RateLimitSnapshot, sec: number): boolean {
  if (s.turnedAt != null && s.turnedAt > sec) return true;
  const w = s.fiveHour;
  return !!w && w.resetsAt - FIVE_HOUR_SPAN_SECONDS - FROZEN_BLOB_GRACE_SECONDS >= sec;
}

/**
 * THE PRE-PER-WINDOW FROZEN RULE, HELD DELIBERATELY UNCHANGED for the two
 * callers that still want a whole-payload judgement rather than a per-window
 * one: the weekly-gauge record's gate, and the badge's `stale` flag.
 *
 * Judge the payload by its five_hour, or by its seven_day when it carries no
 * five_hour. As a SELECTION rule this caused the 2026-09-01 incident — it
 * condemns a live weekly reading for sitting beside a dead five-hour one — which
 * is why selection judges each window on its own schedule instead (step 2 of
 * `bestSnapshotFor`) and nothing but these two callers uses the whole-payload
 * form. For both of them it is exactly today's shipped behaviour, so holding it
 * changes nothing about what the record accepts or what the badge flags.
 *
 * It is held rather than improved because improving it is a question this
 * change cannot answer. The record stores a pair the display never forms — a
 * percentage against the spend measured to the capture ts — so its gate wants
 * to know whether those two halves describe one moment, and three different
 * rules were tried for that in one sitting, each refuted by a boundary case
 * rather than by a design argument. That question has its own follow-up plan.
 * Until then the record keeps the behaviour it has had all along, and the only
 * thing this change gives it is a better-chosen snapshot to apply it to.
 */
export function frozenByAnchorWindow(s: RateLimitSnapshot, nowSec: number): boolean {
  const w = s.fiveHour ?? s.sevenDay;
  return !!w && windowExpired(w, nowSec);
}

/** The two windows a snapshot can carry, as a selectable name. */
export type LimitWindowName = "fiveHour" | "sevenDay";

/** One chosen payload per window; either may be null, and they may differ. */
export interface WindowSnapshots {
  fiveHour: RateLimitSnapshot | null;
  sevenDay: RateLimitSnapshot | null;
}

/**
 * The payload that should supply ONE window, chosen from every host's
 * snapshots. The limit is account-wide, so the machine these steps select is
 * authoritative for that window.
 *
 * PER WINDOW, and that is the whole design. A single "best snapshot" that had
 * to supply both cards is not a well-defined thing to ask for: the rule it
 * needs is non-transitive. Classify a payload by what its five_hour proves —
 * CURRENT (produced inside the current 5h window), UNKNOWN (carries no
 * five_hour, age unknowable), OLD (carries one that has reset) — and measured
 * on real snapshot files:
 *
 *     A(OLD, weekly 95%)     beats B(UNKNOWN, weekly 82%)  by advancement
 *     B(UNKNOWN, weekly 82%) beats C(CURRENT, weekly 40%)  by advancement
 *     C(CURRENT, weekly 40%) beats A(OLD, weekly 95%)      by provenance
 *
 * A > B > C > A. Three fix rounds on PR #186 each patched one edge of that
 * cycle and broke another.
 *
 * WHY THIS TERMINATES THE CYCLE, structurally rather than case by case: every
 * provenance decision below is a FILTER over a pool, and the final choice is a
 * lexicographic max (`compareWithin`). A filter cannot create a cycle, so the
 * WINDOW VALUES this returns do not depend on the order the files were read in
 * — the property the pairwise-override rule lacked.
 *
 * The OBJECT is a weaker guarantee, and the difference matters because the
 * winner also supplies `host`, `capturedAt` and `stale` to the card.
 * `compareWithin` is a total preorder, not a total order: it runs down to the
 * host name, and two payloads from one host still tie. `readSnapshots` sorting
 * is what makes such a tie resolve the same way twice. See both.
 *
 * The steps:
 *
 *   1. BEARING — only payloads that actually carry this window compete. This is
 *      the step that fixes round 3: a 5h-only blob has no opinion about the
 *      weekly reading and must not influence who supplies it.
 *   2. LIVE — drop payloads whose copy of THIS window has expired. A window is
 *      dead on its own schedule; its neighbour's state is irrelevant. When that
 *      leaves nothing, the whole bearing pool is used and callers flag the
 *      result stale (`buildLimits`' `win()` drops an expired window anyway).
 *   3. PROVENANCE — if any survivor was produced inside the current five-hour
 *      window, drop those that provably predate it. Percentages do NOT only
 *      climb: a downward mid-window recalculation is a real event (see
 *      `recordGaugePoint`'s `verdict`), after which the highest percentage on
 *      disk is the PRE-reset number, and a host that renders no status lines
 *      never corrects its own file. CURRENT strictly postdates OLD, so it wins
 *      whatever the percentages say. With no CURRENT payload in the pool there
 *      is no such evidence and nothing is dropped — which is the 2026-09-01
 *      incident: the true 95% was OLD and the 82% fossil was UNKNOWN, and
 *      demoting OLD there is precisely the bug round 2 shipped.
 *   3b. RESET PROVENANCE (weekly only, with a declared reset in hand) — the
 *      same shape again: if any candidate's five_hour window opened after the
 *      declared reset, drop those whose did not, because after a reset the
 *      highest weekly percentage is the pre-reset one. See `producedAfter` for
 *      why a payload with no window to read counts against itself here and
 *      nowhere else, and why a carried `fiveHourLast` counts only here.
 *   3c. NEWEST TURN (weekly only) — see the comment at the step below.
 *   4. ADVANCEMENT — a later `resets_at` (a newer window) and then a higher
 *      percentage within the same window order two readings by when the API
 *      produced them, regardless of the ts stamped on the file. Capture ts and
 *      then host name break exact ties; see `compareWithin`.
 *
 * Null when no payload carries this window at all.
 */
export function bestSnapshotFor(
  snaps: RateLimitSnapshot[],
  nowSec: number,
  window: LimitWindowName,
  /**
   * A declared out-of-band counter reset (`weeklyreset.ts`, or the config's
   * `weeklyWindowStartISO`): step 3b below. Read only for the weekly window.
   */
  resetAtISO?: string,
): RateLimitSnapshot | null {
  const bearing = snaps.filter((s) => s[window]);
  if (!bearing.length) return null;
  const live = bearing.filter((s) => !windowExpired(s[window], nowSec));
  const pool = live.length ? live : bearing;
  // Computed over THIS window's pool, never over every snapshot on disk.
  const anyCurrent = pool.some((s) => hasCurrentFiveHour(s, nowSec));
  // Non-empty by construction: anything that set `anyCurrent` has
  // `resetsAt > nowSec` and so is never `predatesCurrentFiveHour`.
  let candidates = anyCurrent
    ? pool.filter((s) => !predatesCurrentFiveHour(s, nowSec))
    : pool;
  // 3b. RESET PROVENANCE — after a declared mid-window counter reset the
  // advancement ordering below is exactly backwards for a while: the highest
  // weekly percentage on disk is the PRE-reset number, and a payload carrying
  // it is not necessarily OLD. Measured 2026-09-05: an idle macpro session kept
  // re-rendering 48% (no five_hour, so UNKNOWN) with a fresh ts for eleven
  // hours after the drop, and beat the mini's live 10% on advancement. Same
  // filter shape as step 3: if any candidate provably postdates the reset,
  // drop those that do not; with no such proof nothing is dropped.
  const resetSec = window === "sevenDay" && resetAtISO ? Date.parse(resetAtISO) / 1000 : NaN;
  if (Number.isFinite(resetSec)) {
    const proven = candidates.filter(
      (s) => !resetInsideWindow(s.sevenDay!, resetSec) || producedAfter(s, resetSec),
    );
    if (proven.length) candidates = proven;
  }
  // 3c. NEWEST TURN — with no five_hour reported (Ultra has no 5-hour limit), a
  // host's `turned_at` is the only date on its reading. Within the latest weekly
  // window the newest turn wins whatever its percentage, so one host's post-reset
  // reading beats an idle host's pre-reset one. A file with no clock stands the
  // step aside only if it was written at or after that turn: it may then hold a
  // newer reading. Written before it, it cannot.
  if (window === "sevenDay") {
    const top = Math.max(...candidates.map((s) => s.sevenDay!.resetsAt));
    const latest = candidates.filter((s) => s.sevenDay!.resetsAt === top);
    const dated = latest.filter((s) => s.turnedAt != null);
    if (dated.length) {
      const newest = Math.max(...dated.map((s) => s.turnedAt!));
      if (!latest.some((s) => s.turnedAt == null && s.ts >= newest)) {
        candidates = dated.filter((s) => s.turnedAt === newest);
      }
    }
  }
  let best: RateLimitSnapshot | null = null;
  for (const s of candidates) {
    if (!best || compareWithin(window, s, best) > 0) best = s;
  }
  return best;
}

/**
 * The reported percentage, rounded to the precision the status line actually
 * reports. `used_percentage` arrives as a JSON float and carries binary noise —
 * the live mini file has held `7.000000000000001` — so comparing the raw
 * numbers makes an 8.9e-16 tail outrank the capture ts and hand the window to a
 * six-hour-old payload holding the SAME percentage. Two decimals is well past
 * anything the status line distinguishes (it reports whole percent) and well
 * clear of the noise.
 */
function reportedPct(w: RateWindow): number {
  return Math.round(w.usedPercentage * 100) / 100;
}

/**
 * Total order on the payloads bearing one window: later `resets_at` (a newer
 * window), then higher percentage within it, then the capture ts, then the host
 * name. Returns > 0 when `s` should displace `best`.
 *
 * A total PREORDER, not a total order, and the distinction is load-bearing.
 * The host key resolves the ordinary collision — two MACHINES reporting the
 * same window at the same percentage in the same second, where the winner is
 * not merely a number but the object supplying `host`, `capturedAt` and
 * `stale` to the card. Two payloads from the SAME host still tie here, and
 * nothing below can separate them; `readSnapshots` sorting is what makes that
 * tie resolve the same way twice. See its note for what that does and does not
 * buy.
 */
function compareWithin(
  window: LimitWindowName,
  s: RateLimitSnapshot,
  best: RateLimitSnapshot,
): number {
  const a = s[window]!;
  const b = best[window]!;
  if (a.resetsAt !== b.resetsAt) return a.resetsAt - b.resetsAt;
  const pa = reportedPct(a);
  const pb = reportedPct(b);
  if (pa !== pb) return pa - pb;
  if (s.ts !== best.ts) return s.ts - best.ts;
  return s.host < best.host ? 1 : s.host > best.host ? -1 : 0;
}

/**
 * Both windows resolved in one pass over one read of the snapshot files. The
 * two may come from different machines and from different moments; what the
 * meta line on the card says when they do is decided by `buildLimits`.
 */
export function bestSnapshots(
  snaps: RateLimitSnapshot[],
  nowSec: number,
  /** See `bestSnapshotFor`; applies to the weekly window only. */
  resetAtISO?: string,
): WindowSnapshots {
  return {
    fiveHour: bestSnapshotFor(snaps, nowSec, "fiveHour"),
    sevenDay: bestSnapshotFor(snaps, nowSec, "sevenDay", resetAtISO),
  };
}
