// Web dashboard server (PLAN.md B4): a dependency-free `Bun.serve` HTTP server
// exposing a small JSON API over the SQLite store plus a single self-contained
// HTML page (inline CSS; the JS is bundled from `webclient.ts` by Bun's own
// bundler, so the browser code shares the tested `format.ts` module).
//
// On startup and every N minutes the server runs an incremental ingest against
// the same store, so the dashboard stays current without a separate cron.

import { lstatSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import {
  type AgentTypeRecord,
  assistantTextFromEntry,
  firstUserTextFromEntry,
  parseEntry,
  userPromptFromEntry,
} from "./parse";
import { makeScanner, type RootConfig } from "./scan";
import type { SqliteStore, MetricsRow, SessionMessageRow } from "./store";
import {
  AGENT_FILE_RE,
  isPlainRelativePath,
  shortHostname,
  UNATTRIBUTED_PARENT,
} from "./store";
import { monthStartStr, todayStr, weekStartStr } from "./format";
import {
  bestSnapshot,
  isFrozenBlob,
  readSnapshotsFrom,
  type RateWindow,
  type RateLimitSnapshot,
} from "./ratelimits";
import {
  renderMetrics,
  type OpsMetricsInput,
  type RateLimitGaugeInput,
} from "./metrics";
import {
  ATTENTION_MAX_BYTES,
  ATTENTION_MIN_INTERVAL_MS,
  ATTENTION_TIMER_TYPE,
  DEFAULT_HEARTBEAT_PATH,
  HEARTBEAT_MAX_BYTES,
  HeartbeatStore,
  HOST_RE,
  HostResolver,
  REAPER_FRESH_MS,
  reaperFreshWithStartupGrace,
  parseAttention,
  parseHeartbeat,
  type HeartbeatRecord,
} from "./heartbeat";
import {
  EVENT_MAX_BYTES,
  EVENT_SHED_EXEMPT,
  HEADLESS_ENTRYPOINT,
  isInternalSubagentStop,
  makeReaperEvent,
  parseHookEvent,
  type HookEvent,
  REAPER_EVENT,
  TokenBucket,
} from "./events";
import {
  REAPER_INTERVAL_MS,
  ReaperReports,
  ReapWindow,
  runReaperPass,
} from "./reaper";
import {
  agentLiveState,
  agentWindowMs,
  applyHookEvent,
  hasFinishedHint,
  isFoldedIdle,
  isGone,
  lastActiveAtMs,
  liveAgentTools,
  liveState,
  subagentFinish,
  toldIdleAuthoritative,
  toldWorkingCorroborated,
  REMOTE_SIGNAL_LAG_MS,
  signalLagByHost,
  type HostSignalLag,
  type LiveSessionState,
} from "./livestate";
import {
  ACTIVITY_GAP_MS,
  activitySpans,
  concurrencyBuckets,
  type ActivityRow,
} from "./concurrency";
import { Notifier, startedEvents } from "./notify";
import { costForTokens } from "./pricing";
import { computePace, MIN_RECENT_SECONDS, type RecentUsageSlice } from "./pace";
import {
  findWeek,
  loadCalibrationHistory,
  recordCalibrationPoint,
  saveCalibrationHistory,
  type CalibrationHistory,
} from "./calibrate";

/** Where `capture-ratelimits.sh` drops per-host snapshot files, by default. */
export const DEFAULT_RATELIMITS_DIR = "data/ratelimits";
/** Where GUI Fable calibrations persist, by default (see `calibrate.ts`). */
export const DEFAULT_CALIBRATION_PATH = "data/fable-calibration.json";
/**
 * Subdir of a synced remote tree where that machine's rate-limit snapshot lands.
 * Push-only machines (e.g. the MDM-managed Mac Pro) can't be served from, so
 * they point `capture-ratelimits.sh` at `~/.claude/projects/<this subdir>`; the
 * existing transcript rsync carries it into `data/remote/<host>/<this subdir>`,
 * and the dashboard folds it into the most-advanced-wins pool. See the wiring notes
 * in `scripts/capture-ratelimits.sh`.
 */
export const SYNCED_RATELIMITS_SUBDIR = ".claude-usage-ratelimits";
/** SQL LIKE pattern matching every Fable model id (dated variants included). */
const FABLE_MODEL_LIKE = "claude-fable%";
const SEVEN_DAY_SECONDS = 7 * 24 * 3600;
const FIVE_HOUR_SECONDS = 5 * 3600;
/** A snapshot older than this has no active session refreshing it (=> stale). */
const STALE_SNAPSHOT_SECONDS = 15 * 60;
/**
 * How far back the pacing burn rate is measured, per window (see `pace.ts`).
 * The 5-hour gauge answers "am I about to run out of THIS session", so it reads
 * the last hour; a week-long window projected from one hour of work would swing
 * absurdly, so the weekly gauges read a full day — which correctly averages in
 * the hours you weren't working.
 */
const RECENT_BURN_FIVE_HOUR_SECONDS = 3600;
const RECENT_BURN_WEEKLY_SECONDS = 24 * 3600;
/**
 * TTL for the cached `/metrics` render. Rendering is a full-table `GROUP BY`
 * with no time bound, and ingest only ticks every few minutes, so a sub-minute
 * scrape re-aggregating every hit buys nothing — size the cache to the intended
 * 60s scrape interval instead (PLAN-trackB-grafana Q2).
 */
const METRICS_CACHE_MS = 60_000;
/**
 * Body cap for `POST /api/limits/calibrate`. The body is `{"pct": 12.3}` — a
 * kilobyte is three orders of magnitude of slack, and the point of the cap is
 * that the route no longer buffers an arbitrary declared length before looking
 * at it. Local-GUI-only, unlike the live ingresses, but the same door.
 */
const CALIBRATE_MAX_BYTES = 1024;

export interface StartServerOptions {
  /** The (already-open) store to read from and ingest into. */
  store: SqliteStore;
  port?: number;
  host?: string;
  /**
   * Transcript roots to incrementally ingest. Bare strings use the store's
   * default host; `RootConfig`s pin a per-host label (and remote detection) for
   * multi-machine dashboards (B3). Empty disables ingest entirely (used by the
   * tests, which pre-populate the store).
   */
  roots?: Array<string | RootConfig>;
  /**
   * Absolute base a RELATIVE `messages.source_file` resolves against — `SyncConfig.baseDir`,
   * i.e. the config file's own directory, and the same base `absolutizeConfig`
   * resolves the ingest roots against.
   *
   * The four transcript readers used to resolve those keys against
   * `process.cwd()`, so what a stored key meant depended on where the process was
   * launched. Given here, the answer is a property of the deployment instead. Omitted
   * (tests, and any server with no config behind it), a relative key is simply
   * UNRESOLVABLE and renders as an unreadable file — never a cwd guess, and never
   * a 500. In the deployed configuration nothing is relative anyway: the
   * `absolutize-paths` migration rewrites the stored keys before the server that
   * reads them ever starts.
   */
  sourceBase?: string;
  /** Minutes between incremental ingests. 0 disables the recurring loop. */
  intervalMinutes?: number;
  /** Called after each ingest with the number of new rows (for logging). */
  onIngest?: (added: number) => void;
  /**
   * Directory of per-host rate-limit snapshot files (see `ratelimits.ts`).
   * Defaults to `DEFAULT_RATELIMITS_DIR`. Read fresh on each `/api/limits` hit.
   */
  rateLimitsDir?: string;
  /**
   * Calibration for the estimated Fable-5 weekly gauge (see
   * `SyncConfig.fableWeeklyBudgetUSD`). Omit to hide the estimated Fable gauge.
   */
  fableWeeklyBudgetUSD?: number;
  /**
   * Optional baseline offset for the Fable gauge (see
   * `SyncConfig.fableWeeklyOffsetUSD`); 0/omitted keeps the origin model.
   */
  fableWeeklyOffsetUSD?: number;
  /**
   * Clamp the weekly window start forward after an out-of-band counter reset
   * (see `SyncConfig.weeklyWindowStartISO`); only narrows, never widens.
   */
  weeklyWindowStartISO?: string;
  /**
   * File where GUI-driven Fable calibrations persist (see `calibrate.ts`).
   * When set, a fitted calibration for the current weekly window OVERRIDES the
   * static `fableWeeklyBudgetUSD`/`fableWeeklyOffsetUSD`, and the calibrate
   * endpoints are enabled. Omit (tests) to disable calibration entirely.
   */
  calibrationPath?: string;
  /**
   * Raw `hostname -s` → dashboard host label, for the live heartbeat layer (see
   * `SyncConfig.hostAliases`). Omitted/empty makes every sender fall back to the
   * DB probe and then to its raw hostname.
   */
  hostAliases?: Record<string, string>;
  /**
   * Host label → that machine's ttyd base URL, served per host group on
   * `/api/live` as `attachBase` (see `SyncConfig.liveAttach`). Omitted, no host
   * offers an attach link — which is what a deployment that has not stood a
   * ttyd up gets.
   */
  liveAttach?: Record<string, string>;
  /**
   * Mirror file for the live heartbeat store, so a restart doesn't blank the
   * panel. Defaults to `DEFAULT_HEARTBEAT_PATH`; `null` disables persistence
   * (the tests, which must not read or write the repo's real `data/`).
   */
  heartbeatPath?: string | null;
  /**
   * Age at which a live session with no fresh heartbeat is evicted. Defaults to
   * `STALE_SNAPSHOT_SECONDS` — the same 15 minutes a rate-limit snapshot is
   * considered abandoned, and for the same reason: nothing is refreshing it.
   */
  heartbeatStaleSeconds?: number;
  /**
   * Argv for forwarding the two attention-worthy live events (see
   * `SyncConfig.notifyCommand` and `notify.ts`). Omitted — the default —
   * disables forwarding entirely.
   */
  notifyCommand?: string[] | null;
  /**
   * Host-local session registry to sweep IN-PROCESS every
   * `reaperIntervalMs` — the dashboard host's half of the PR 7 reaper (see
   * `reaper.ts`). A push-only host runs `scripts/reap-sessions.sh` under launchd
   * instead and POSTs its results; there is no point making the machine that
   * serves `/api/live` talk to itself over HTTP to say the same thing.
   *
   * DEFAULTS TO OFF (undefined), and that is a test decision as much as a
   * deployment one: the sweep shells out to `ps`/`sysctl`/`pgrep` and reads a
   * real directory under `$HOME`, none of which a unit test should do because it
   * constructed a server. `main.ts serve` passes
   * `DEFAULT_SESSION_REGISTRY_DIR`, so production gets it and nothing else does.
   */
  sessionRegistryDir?: string | null;
  /**
   * Sweep cadence for the in-process reaper. Defaults to `REAPER_INTERVAL_MS`
   * (60 s — the interval the acceptance test's "gone within one reaper interval"
   * is written against). 0 disables the timer while leaving the endpoint that
   * receives a remote host's reports alive.
   */
  reaperIntervalMs?: number;
  /**
   * How long after startup every host counts as reaper-covered, no matter what
   * has reported. Defaults to `REAPER_FRESH_MS`; see
   * `reaperFreshWithStartupGrace` for why it exists at all.
   *
   * Settable so a test can watch BOTH sides of it — the grace holding a
   * just-reloaded idle row, and the bound tightening again once it lapses —
   * without a test that has to wait ten minutes to find out.
   */
  reaperFreshGraceMs?: number;
}

export interface RunningServer {
  server: ReturnType<typeof Bun.serve>;
  /** The actual bound port (resolves `port: 0` to the OS-assigned one). */
  port: number;
  url: string;
  /**
   * Drain the buffered exact-agent-finishes into SQLite.
   *
   * The recurring ingest tick and `stop()` both call it; it is on the interface
   * because "the write happens on the tick, not on the request" is a property
   * worth asserting directly rather than by sleeping past a timer.
   */
  flushAgentFinishes(): void;
  stop(): void;
}

/**
 * Read and throw away at most `max` bytes of a request body, then give up.
 *
 * Used when rejecting a request on its headers alone: HTTP keep-alive requires
 * the body be consumed before the connection can carry another request, and an
 * un-drained rejection makes the FOLLOWING request on that connection fail in a
 * way that looks like the following request's fault. The bound is what keeps
 * this from being a way to make the server read arbitrary data on demand.
 * Best-effort: any error just means the connection is unusable, which is fine.
 *
 * The bound is on BYTES AND TIME. A byte budget alone is no protection against a
 * client that declares a length and then sends nothing: `reader.read()` parks
 * forever, the handler never answers, and the rejection the client had already
 * earned never arrives. So the drain is raced against a short deadline, and
 * `drained: false` tells the caller the connection still has unread bytes on it
 * and must be closed rather than kept alive.
 */
const DRAIN_TIMEOUT_MS = 250;

/** Exported for the bound test — a stalled sender is not reproducible over a
 * real `fetch`, whose client holds the response back until it has finished
 * sending its own body. */
export async function drainAtMost(
  req: Request,
  max: number,
): Promise<{ drained: boolean }> {
  const body = req.body;
  if (!body) return { drained: true };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reader = body.getReader();
  const pump = (async () => {
    let seen = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return true;
      seen += value?.byteLength ?? 0;
      if (seen > max) return false;
    }
  })();
  try {
    const deadline = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), DRAIN_TIMEOUT_MS);
    });
    return { drained: await Promise.race([pump, deadline]) };
  } catch {
    // Already consumed, aborted, or closed — nothing left to drain.
    return { drained: false };
  } finally {
    clearTimeout(timer);
    // Unblocks a parked `read()` and releases the body either way; harmless when
    // the pump already finished.
    void reader.cancel().catch(() => {});
    void pump.catch(() => {});
  }
}

/**
 * The ingress preamble all three live POST endpoints share: enforce the size cap
 * on `Content-Length` BEFORE reading a byte, drain a bounded prefix of a refused
 * body, and decode JSON — or hand back the exact `Response` to return.
 *
 * One helper rather than three copies because every line of it is a decision
 * that was made once and must not drift per endpoint:
 *
 *   * SIZE is checked on the declared length, because `await req.json()` has to
 *     buffer the whole body to discover it was too big. An ABSENT length is
 *     refused too — chunked encoding is the hole that would slip past the cap.
 *   * A refused body is DRAINED, bounded by the same cap and raced against a
 *     deadline: bytes left queued on a keep-alive connection get parsed as the
 *     start of the NEXT request on it, so a rejected beat would turn into a
 *     bogus error for the good one behind it. `connection: close` is the
 *     fallback when the drain did not finish.
 *   * MALFORMED JSON is a 400 and nothing else. The PR 0 probe found torn
 *     writes in the wild (a status-line render killed mid-`jq`), so this is
 *     routine, not an attack, and must never cost a 500 or a stack trace.
 */
async function readBoundedJson(
  req: Request,
  max: number,
): Promise<{ ok: true; value: unknown } | { ok: false; res: Response }> {
  const len = Number(req.headers.get("content-length"));
  if (!Number.isFinite(len) || len <= 0 || len > max) {
    const { drained } = await drainAtMost(req, max);
    const res =
      !Number.isFinite(len) || len <= 0
        ? json({ error: "content-length is required" }, 411)
        : json({ error: `body must be <= ${max} bytes` }, 413);
    if (!drained) res.headers.set("connection", "close");
    return { ok: false, res };
  }
  try {
    return { ok: true, value: JSON.parse(await req.text()) };
  } catch {
    return { ok: false, res: json({ error: "body must be JSON" }, 400) };
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

/** Parse a query param to an int, falling back to `def`, clamped to [min, max]. */
function clampInt(raw: string | null, def: number, min: number, max: number): number {
  if (raw === null || raw.trim() === "") return def; // Number(null/""/" ") is 0/NaN
  const n = Number(raw);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.round(n)));
}

// Upper bound for the `window` query param (minutes): 365 days. Shared by
// `resolveWindowSince`/`resolveWindowLabel` so a bogus/huge value clamps to
// the same ceiling the overview's "1y" toggle actually requests.
const WINDOW_MAX_MINUTES = 525_600;

/**
 * Resolve a `window` query param to a rolling-window start ISO, shared by
 * `/api/recent` and `/api/delegation` so they speak the exact same vocabulary:
 * a minutes count (default 60, clamped to [5, 525600]) OR the literal `weekly`
 * — usage since the last weekly limit reset, resolved from the same snapshot
 * the "Weekly · all models" gauge uses (falls back to a trailing 7 days when
 * no snapshot is available). `now` is passed in so both endpoints share one
 * clock.
 */
function resolveWindowSince(
  windowParam: string | null,
  now: Date,
  rateLimitsDirs: string[],
  weeklyWindowStartISO?: string,
): string {
  if (windowParam === "weekly") {
    const nowSec = Math.floor(now.getTime() / 1000);
    const snap = bestSnapshot(readSnapshotsFrom(rateLimitsDirs), nowSec);
    return weeklyWindowFor(snap, nowSec, weeklyWindowStartISO).weeklyStartIso;
  }
  const window = clampInt(windowParam, 60, 5, WINDOW_MAX_MINUTES);
  return new Date(now.getTime() - window * 60_000).toISOString();
}

/**
 * The RESOLVED window label to echo back — the counterpart to
 * `resolveWindowSince` for the response envelope. `weekly` stays `weekly`; any
 * minutes value is clamped exactly as the since-resolver clamps it, so a bogus
 * `?window=abc` echoes the default `"60"` rather than the raw junk.
 */
function resolveWindowLabel(windowParam: string | null): string {
  return windowParam === "weekly"
    ? "weekly"
    : String(clampInt(windowParam, 60, 5, WINDOW_MAX_MINUTES));
}

/**
 * Server-chosen bucket size (minutes) for a RESOLVED window span, so each
 * window toggle lands on a readable column count: ≤1h → 2-min buckets (30
 * cols), ≤3h → 5-min (36), ≤6h → 10-min (36), ≤12h → 15-min (48), ≤24h → 30-min
 * (48), ≤7d → 3h (56 for a full week; a young weekly window simply has fewer
 * columns), ≤6m (30d/3m/6m) → 1-day (up to 180 cols), otherwise (1y) → 1-week
 * (≈52 cols).
 *
 * Shared by `/api/recent-series` and `/api/concurrency` so the two charts under
 * the same window toggle have columns that line up instant for instant — their
 * grids also share one floor origin (`floor(t / bucket)`), so column i of one is
 * column i of the other.
 */
function seriesBucketMinutes(windowMinutes: number): number {
  return windowMinutes <= 60
    ? 2
    : windowMinutes <= 180
    ? 5
    : windowMinutes <= 360
    ? 10
    : windowMinutes <= 720
    ? 15
    : windowMinutes <= 1440
    ? 30
    : windowMinutes <= 10080
    ? 180
    : windowMinutes <= 259_200
    ? 1440
    : 10080;
}

/** Serialize a Map<string, number> as [{ model, tokens }] for JSON. */
function unknownBucket(m: Map<string, number>): { model: string; tokens: number }[] {
  return [...m.entries()]
    .map(([model, tokens]) => ({ model, tokens }))
    .sort((a, b) => b.tokens - a.tokens);
}

/**
 * Linear back-extrapolation of a limit from measured consumption and the
 * reported "% used": if `usedPct`% of the window equals `costUsed`/`tokensUsed`
 * of our own list-price measure, then 100% ~= that divided by the fraction.
 * Returns null when the percentage is 0 (no signal to extrapolate from).
 *
 * The result is in THIS dashboard's units (list-price $ / raw tokens), NOT
 * Anthropic's internal quota unit — a self-consistent projection of headroom,
 * not a real dollar quota. Most reliable for a single model (no model-mix
 * weighting drift); blended windows like all-models are rougher.
 */
function estimateLimit(costUsed: number, tokensUsed: number, usedPct: number) {
  if (!(usedPct > 0)) return null;
  const f = usedPct / 100;
  const costBudgetUSD = costUsed / f;
  const tokenBudget = tokensUsed / f;
  return {
    costBudgetUSD,
    costRemainingUSD: Math.max(0, costBudgetUSD - costUsed),
    tokenBudget: Math.round(tokenBudget),
    tokenRemaining: Math.max(0, Math.round(tokenBudget - tokensUsed)),
  };
}

/**
 * Assemble the `/api/limits` payload: the best realtime 5h/weekly snapshot
 * (with reset countdowns and estimated remaining), plus Fable-5 consumption over
 * the weekly window. Claude Code's status line exposes only the shared 5h and
 * "all models" weekly windows — the separate Fable weekly cap is Desktop-only,
 * so its gauge is *estimated* from a calibrated `fableWeeklyBudgetUSD`.
 */
/**
 * The end of the window that contains `nowSec`, given a reported reset and the
 * window span. Windows are back-to-back, so a reset that has already passed
 * (snapshot captured just before a rollover) still pins the current window's
 * boundaries exactly — advance it by whole spans until it's in the future.
 */
function currentResetAt(resetsAt: number, spanSeconds: number, nowSec: number): number {
  if (resetsAt > nowSec) return resetsAt;
  const missed = Math.floor((nowSec - resetsAt) / spanSeconds) + 1;
  return resetsAt + missed * spanSeconds;
}

interface WeeklyWindow {
  weeklyResetSec: number | null;
  derivedStartSec: number;
  overrideStartSec: number | null;
  weeklyStartSec: number;
  weeklyStartIso: string;
}

/**
 * The weekly cost window: aligned to the real 7-day reset when the snapshot
 * carries one (rolled forward if the snapshot predates a rollover), else
 * trailing 7 days; optionally clamped forward by `weeklyWindowStartISO`.
 * Shared by `buildLimits` and the calibrate endpoint so a recorded calibration
 * point lands in exactly the window the gauge reads.
 */
function weeklyWindowFor(
  snap: RateLimitSnapshot | null,
  nowSec: number,
  weeklyWindowStartISO?: string,
): WeeklyWindow {
  const weeklyResetSec = snap?.sevenDay
    ? currentResetAt(snap.sevenDay.resetsAt, SEVEN_DAY_SECONDS, nowSec)
    : null;
  const derivedStartSec = weeklyResetSec
    ? weeklyResetSec - SEVEN_DAY_SECONDS
    : nowSec - SEVEN_DAY_SECONDS;
  // An out-of-band reset restarts Anthropic's counters mid-window without
  // moving resets_at, leaving the derived start before the reset — so we'd
  // count spend they've discarded. The override clamps the start forward to
  // the reset instant. max(): it may only NARROW the window, so it lapses into
  // a no-op once a real rollover carries the derived start past it.
  const overrideStartSec = weeklyWindowStartISO
    ? Math.floor(Date.parse(weeklyWindowStartISO) / 1000)
    : null;
  const weeklyStartSec =
    overrideStartSec !== null
      ? Math.max(derivedStartSec, overrideStartSec)
      : derivedStartSec;
  return {
    weeklyResetSec,
    derivedStartSec,
    overrideStartSec,
    weeklyStartSec,
    weeklyStartIso: new Date(weeklyStartSec * 1000).toISOString(),
  };
}

/**
 * Measured consumption over the tail of a window, for the pacing burn rate.
 * The slice is capped by how much of the window has actually elapsed (a window
 * that reset 20 min ago can't report an hour of burn) and dropped entirely when
 * that leaves too little to measure — see `MIN_RECENT_SECONDS`.
 */
function recentBurn(
  store: SqliteStore,
  nowSec: number,
  nowIso: string,
  elapsedSeconds: number,
  lookbackSeconds: number,
  modelLike?: string,
): RecentUsageSlice | null {
  const seconds = Math.min(lookbackSeconds, Math.max(0, elapsedSeconds));
  if (seconds < MIN_RECENT_SECONDS) return null;
  const fromIso = new Date((nowSec - seconds) * 1000).toISOString();
  const u = store.usageBetween(fromIso, nowIso, modelLike);
  return { costUSD: u.costUSD, totalTokens: u.totalTokens, seconds };
}

/** Lookback for a live session's $/h chip — one `MIN_RECENT_SECONDS` slice. */
const LIVE_BURN_LOOKBACK_MS = MIN_RECENT_SECONDS * 1000;

/**
 * Measured $/h for ONE live session over the last 15 minutes, or null.
 *
 * Deliberately not a `computePace` call: that function is about a RESET WINDOW
 * (it bails without one), its per-hour helper is module-private, and its recent
 * slice has no session filter. What carries over is the arithmetic and, more
 * importantly, the `MIN_RECENT_SECONDS` floor — a slice shorter than that is
 * dominated by a single cache-heavy turn and swings wildly.
 *
 * What the floor actually does here is gate on AGE, not shorten the slice. The
 * `min(LOOKBACK, age)` below reads like a clamp, but anything it clamps is
 * below the floor and returns null, so a measured slice is always exactly
 * `LOOKBACK` long. The effect is the one that matters: a two-minute-old session
 * would divide two minutes of spend over a fifteen-minute denominator and
 * render a $/h several times too low, so it renders no $/h at all until it is
 * old enough for the full window. Blank is the right answer — a wrong rate on a
 * live panel is read as fact.
 *
 * The session's start is the EARLIEST of what the two sources claim: its first
 * ingested row, and `now - total_duration_ms` from the blob (wall clock since
 * the session opened — that counter is useless as a work signal but is exactly
 * the session's age). A resumed session's rows can predate the current process,
 * and a not-yet-ingested session has no rows at all, so neither source alone is
 * complete.
 *
 * A session with NO ingested rows at all returns null outright rather than a
 * measured zero. The blob's own age is enough to clear the 15-minute floor, so
 * without this an hour-old session whose transcript ingest hasn't landed yet
 * rendered a confident "$0.00/h" — and, through `liveProjectedPct`, a
 * "0.0% by reset" — as fact. Blank says "not measurable"; $0.00 says "free".
 *
 * The slice is also SHIFTED BACK by the host's signal lag. A pushed remote's
 * last ~2.5 minutes are structurally absent from this DB (rsync + ingest), so
 * measuring `[now-15min, now)` divides 12.5 minutes of ingested spend by a
 * 15-minute denominator — ~17% low, every time, and multiplied again into the
 * projection. `[now-lag-15min, now-lag)` measures a window that is actually
 * complete, at the cost of being that far behind, which the panel says out loud.
 */
function sessionBurnPerHour(
  store: SqliteStore,
  sessionId: string,
  /**
   * The session's wall-clock age from the blob's `total_duration_ms`, or null
   * when no blob has ever arrived. Passed as a SCALAR since PR 6 rather than
   * reached out of `rec.latest`: that field is now nullable, and a structural
   * parameter naming a nested shape is exactly the kind of coupling that
   * turns a nullable field into a crash at the one site nobody re-read.
   */
  sessionDurationMs: number | null,
  firstRowIso: string | null,
  lagMs: number,
  nowMs: number,
): number | null {
  if (!firstRowIso) return null;
  const starts: number[] = [];
  const rowStart = Date.parse(firstRowIso);
  if (Number.isFinite(rowStart)) starts.push(rowStart);
  const dur = sessionDurationMs;
  if (typeof dur === "number" && dur > 0) starts.push(nowMs - dur);
  if (!starts.length) return null;
  const toMs = nowMs - Math.max(0, lagMs);
  const sliceMs = Math.min(LIVE_BURN_LOOKBACK_MS, toMs - Math.min(...starts));
  if (sliceMs < LIVE_BURN_LOOKBACK_MS) return null;
  const seconds = sliceMs / 1000;
  const fromIso = new Date(toMs - sliceMs).toISOString();
  const usage = store.sessionUsageBetween(sessionId, fromIso, new Date(toMs).toISOString());
  return usage.costUSD / (seconds / 3600);
}

function buildLimits(
  store: SqliteStore,
  dirs: string[],
  now: Date,
  fableWeeklyBudgetUSD?: number,
  fableWeeklyOffsetUSD?: number,
  weeklyWindowStartISO?: string,
  calibration?: CalibrationHistory | null,
) {
  // Fold every host's snapshots into one most-advanced-wins pool: the limit is
  // account-wide, so whichever machine carries the furthest-along payload is
  // authoritative — idle sessions' lagging blobs lose even when written later,
  // and blobs whose window has expired by now lose to any live one regardless
  // of how advanced they look (see bestSnapshot).
  const nowSec = Math.floor(now.getTime() / 1000);
  const snap = bestSnapshot(readSnapshotsFrom(dirs), nowSec);

  const {
    weeklyResetSec,
    derivedStartSec,
    overrideStartSec,
    weeklyStartSec,
    weeklyStartIso,
  } = weeklyWindowFor(snap, nowSec, weeklyWindowStartISO);

  const total = store.usageSince(weeklyStartIso);
  const fable = store.usageSince(weeklyStartIso, FABLE_MODEL_LIKE);

  // The 5-hour window's own consumption (a different, shorter span than weekly).
  const fiveHourUsage = snap?.fiveHour
    ? store.usageSince(
        new Date(
          (currentResetAt(snap.fiveHour.resetsAt, FIVE_HOUR_SECONDS, nowSec) -
            FIVE_HOUR_SECONDS) *
            1000,
        ).toISOString(),
      )
    : null;

  // A window whose reset has passed describes the PREVIOUS window — its
  // percentage is meaningless now, so drop it rather than show ghost data
  // (an active session repopulates it on its next API turn, within seconds).
  //
  // `pace` rides along on each live window: the burn rate measured over the tail
  // of that window vs the allowance left until its reset (see `pace.ts`). It
  // needs the back-extrapolated budget to express spend as a percentage, so a
  // window with no estimate gets pacing off the whole-window average only.
  const nowIso = now.toISOString();
  const win = (
    w: RateWindow | null,
    usage: { costUSD: number; totalTokens: number } | null,
    windowSeconds: number,
    burnLookbackSeconds: number,
    // Narrowed accounting-window start (weekly `weeklyWindowStartISO` override).
    // When set, the burn slice can't reach before it: after an out-of-band
    // reset, `usage`/`used_percentage` count only post-reset spend, so a slice
    // that reached back into the discarded pre-reset spend would read hotter
    // than the gauge it's pacing. The Fable path caps the same way.
    accountingStartSec?: number,
  ) => {
    if (!w || w.resetsAt <= nowSec) return null;
    const estimate = usage
      ? estimateLimit(usage.costUSD, usage.totalTokens, w.usedPercentage)
      : null;
    const resetsInSeconds = Math.max(0, w.resetsAt - nowSec);
    const elapsedForBurn =
      accountingStartSec !== undefined
        ? Math.min(windowSeconds - resetsInSeconds, nowSec - accountingStartSec)
        : windowSeconds - resetsInSeconds;
    return {
      usedPercentage: w.usedPercentage,
      resetsAt: w.resetsAt,
      resetsInSeconds,
      estimate,
      pace: computePace({
        usedPercentage: w.usedPercentage,
        windowSeconds,
        remainingSeconds: resetsInSeconds,
        budgetUSD: estimate?.costBudgetUSD ?? null,
        tokenBudget: estimate?.tokenBudget ?? null,
        recent: recentBurn(store, nowSec, nowIso, elapsedForBurn, burnLookbackSeconds),
      }),
    };
  };

  const snapshot = snap
    ? {
        host: snap.host,
        capturedAt: new Date(snap.ts * 1000).toISOString(),
        ageSeconds: Math.max(0, nowSec - snap.ts),
        /**
         * No session has refreshed this in a while — or every capture came
         * from an idle session's frozen blob — treat the % as lagging.
         */
        stale:
          nowSec - snap.ts > STALE_SNAPSHOT_SECONDS || isFrozenBlob(snap, nowSec),
        modelId: snap.modelId,
        modelDisplay: snap.modelDisplay,
        fiveHour: win(
          snap.fiveHour,
          fiveHourUsage,
          FIVE_HOUR_SECONDS,
          RECENT_BURN_FIVE_HOUR_SECONDS,
        ),
        sevenDay: win(
          snap.sevenDay,
          total,
          SEVEN_DAY_SECONDS,
          RECENT_BURN_WEEKLY_SECONDS,
          weeklyStartSec,
        ),
      }
    : null;

  // Estimated Fable weekly limit from the calibrated budget (Desktop-derived).
  // A GUI calibration fitted for THIS window (see calibrate.ts) beats the
  // static config values; the config keys remain the pre-calibration seed.
  const week = calibration ? findWeek(calibration, weeklyStartIso) : null;
  const fit = week?.fit ?? null;
  const budget = fit?.budgetUSD ?? fableWeeklyBudgetUSD;
  // Two-point model: the gauge maps spend onto Anthropic's % along the line
  // through (offset, 0%) and (budget, 100%), i.e. (spent-offset)/(budget-offset).
  // offset=0 collapses to the single-point origin model (spent/budget). Guard on
  // budget>offset so the denominator is always positive (config validates this).
  const rawOffset = fit ? fit.offsetUSD : fableWeeklyOffsetUSD;
  const offset = rawOffset && rawOffset > 0 ? rawOffset : 0;
  const lastPoint = week?.points.length
    ? week.points[week.points.length - 1]!
    : null;
  const fableUsedPct =
    budget && budget > offset
      ? Math.max(0, ((fable.costUSD - offset) / (budget - offset)) * 100)
      : null;
  const fableEstimate =
    budget && budget > offset && fableUsedPct !== null
      ? {
          budgetUSD: budget,
          offsetUSD: offset,
          /** Whether the line comes from GUI calibration points or the config. */
          source: fit ? ("calibrated" as const) : ("config" as const),
          estimatedUsedPercentage: fableUsedPct,
          estimatedRemainingUSD: Math.max(0, budget - fable.costUSD),
          /**
           * Fable resets on the SAME weekly boundary as the all-models window,
           * so it paces against `weeklyResetSec` too. Two differences from the
           * measured windows: the span is the accounting window (narrowed by an
           * out-of-band `weeklyWindowStartISO`, hence reset−start rather than a
           * flat 7 days), and `budget − offset` — not `budget` — is the $ that
           * maps 0→100% on the calibrated line. Null without a snapshot: no
           * reset instant means nothing to pace against.
           */
          pace: weeklyResetSec
            ? computePace({
                usedPercentage: fableUsedPct,
                windowSeconds: weeklyResetSec - weeklyStartSec,
                remainingSeconds: Math.max(0, weeklyResetSec - nowSec),
                budgetUSD: budget - offset,
                recent: recentBurn(
                  store,
                  nowSec,
                  nowIso,
                  nowSec - weeklyStartSec,
                  RECENT_BURN_WEEKLY_SECONDS,
                  FABLE_MODEL_LIKE,
                ),
              })
            : null,
        }
      : null;

  return {
    snapshot,
    fable: {
      windowStart: weeklyStartIso,
      /** True when the window is pinned to the real limit reset, not a guess. */
      alignedToLimit: !!snap?.sevenDay,
      /**
       * True when `weeklyWindowStartISO` clamped the start forward past the
       * derived `resets_at - 7d` — i.e. these figures cover an out-of-band
       * reset's partial window, not the full 7 days.
       */
      windowStartOverridden:
        overrideStartSec !== null && overrideStartSec > derivedStartSec,
      totalTokens: total.totalTokens,
      totalCostUSD: total.costUSD,
      fableTokens: fable.totalTokens,
      fableCostUSD: fable.costUSD,
      tokenShare: total.totalTokens > 0 ? fable.totalTokens / total.totalTokens : 0,
      costShare: total.costUSD > 0 ? fable.costUSD / total.costUSD : 0,
      estimate: fableEstimate,
      /** GUI calibration state for this window (null before the first point). */
      calibration: week
        ? {
            points: week.points.length,
            lastAt: lastPoint?.at ?? null,
            lastPct: lastPoint?.pct ?? null,
          }
        : null,
    },
  };
}

/**
 * Adapt a raw rate-limit snapshot into the Prometheus gauge shape: percentages
 * become 0-1 ratios, each present window's reset countdown and the account-wide
 * `stale` flag are derived against `nowSec`. Returns undefined when there is no
 * snapshot at all (no gauges to emit). Derived straight from the snapshot — NOT
 * from `buildLimits`, whose per-model cost folds the gauges don't need — so the
 * `/metrics` path can recompute it cheaply on every scrape (see the route).
 */
function limitsGauges(
  snap: RateLimitSnapshot | null,
  nowSec: number,
): RateLimitGaugeInput | undefined {
  if (!snap) return undefined;
  const windows = ([
    ["five_hour", snap.fiveHour],
    ["seven_day", snap.sevenDay],
  ] as const)
    // An already-reset window describes the previous window — no gauge for it.
    .filter(([, w]) => w && w.resetsAt > nowSec)
    .map(([window, w]) => ({
      window,
      usedRatio: w!.usedPercentage / 100,
      resetsInSeconds: Math.max(0, w!.resetsAt - nowSec),
    }));
  return {
    stale: nowSec - snap.ts > STALE_SNAPSHOT_SECONDS || isFrozenBlob(snap, nowSec),
    windows,
  };
}

/**
 * Longest single prompt `/api/session-prompts` returns; longer text is cut and
 * flagged `truncated`. ~8% of real prompts run past 20k chars and a few past
 * 100k (pasted logs, stack traces), so the flag is a first-class state, not an
 * edge case.
 */
const PROMPT_TEXT_MAX = 100_000;
/** Most prompts one response carries — the most RECENT ones win. */
const PROMPT_LIST_MAX = 500;
/**
 * Hard input budget per request, spent newest-transcript-first. Transcripts
 * reach ~100 MB each and a forked session can have several; the budget bounds
 * a single request's IO while guaranteeing what is lost is the oldest history.
 */
const PROMPT_BYTE_BUDGET = 256 * 1024 * 1024;
/**
 * Longest reply carried per prompt. Far tighter than `PROMPT_TEXT_MAX`: this is
 * the model's CLOSING message, which is normally a short summary, and 500 of
 * them ride along in one response — an uncapped field would let a handful of
 * long answers dominate the payload the drill-down blocks on.
 */
const REPLY_TEXT_MAX = 4_000;

/**
 * Cut text at `max`, never in the middle of a surrogate pair: a cut landing
 * between the high and low half would leave a lone high surrogate that
 * JSON-encodes to an unpaired \uD800-\uDBFF, which some clients reject.
 */
function capPromptText(text: string, max = PROMPT_TEXT_MAX): string {
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** What a `streamTranscriptFiles` pass could and could not read. */
interface StreamedFiles {
  /**
   * Part of the history was never seen: a file did not fit the byte budget and
   * was skipped whole, or a file failed PART-WAY through (decode error, rotated
   * under us) and only what was parsed before the failure is in the accumulator.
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
 * Stream a session's transcript files line by line, newest file first, under a
 * shared byte budget — the read half of both on-demand collectors
 * (`collectSessionPrompts`, `collectSessionTools`), which differ only in what
 * they do with a line.
 *
 * `files` must be newest-activity first: the budget is spent in that order, so
 * exhausting it drops the OLDEST history and never the newest lines.
 *
 * The budget has WHOLE-FILE granularity: a file either fits and is read in
 * full, or is skipped entirely and flagged `byBytes`. Nothing is ever cut
 * mid-stream, so what a budget costs is always whole older files.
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
): Promise<StreamedFiles> {
  const out: StreamedFiles = { byBytes: false, filesMissing: 0, filesRead: 0 };
  let budget = byteBudget;

  for (const file of files) {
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
    try {
      const handle = Bun.file(path);
      if (!(await handle.exists())) {
        out.filesMissing++;
        continue;
      }
      if (handle.size > budget) {
        // Doesn't fit: skip it whole and keep going — an older, smaller file
        // may still fit inside what is left.
        out.byBytes = true;
        continue;
      }
      budget -= handle.size;
      opened = true;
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
            onLine(rest.slice(0, nl));
            rest = rest.slice(nl + 1);
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      // Trailing line of a file with no final newline.
      if (rest) onLine(rest);
      out.filesRead++;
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

/** One typed prompt as the endpoint returns it. */
interface SessionPrompt {
  timestamp: string;
  text: string;
  kind: "prompt" | "command";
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
 * Read every typed user prompt of one session out of its transcript files.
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
    if (seen) {
      const uuid = typeof entry.uuid === "string" ? entry.uuid : null;
      if (uuid) {
        if (seen.has(uuid)) return;
        seen.add(uuid);
      }
    }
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
interface CollectedEfforts {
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
 * would then report an arbitrary subset of its rows as unreadable. Measured over
 * all 8,341 agent transcripts on this box the largest is under 8 MB, so this
 * refuses nothing that exists — it is a ceiling against a pathological file, not
 * a rationing scheme.
 */
const AGENT_EFFORT_BUDGET = 8 * 1024 * 1024;

/**
 * Is a `collectSessionEfforts` read complete enough to publish its map?
 *
 * The gate the route applies FOUR times — once to the main read and once per
 * agent — and the reason an effort map is ever withheld: a partly-read
 * transcript yields real but undercounted numbers with nothing in them to say
 * so, and `{}` would read as the positive claim "this ran at no effort".
 */
function effortReadComplete(read: CollectedEfforts | null): boolean {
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
  // fixtures; the endpoint always uses a constant.
  opts: { byteBudget?: number; sourceBase?: string } = {},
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
      if (seen) {
        const uuid = typeof o.uuid === "string" ? o.uuid : null;
        if (uuid) {
          if (seen.has(uuid)) return;
          seen.add(uuid);
        }
      }
      out.efforts[effort] = (out.efforts[effort] ?? 0) + 1;
    },
    () => {
      // Newest file first, so the first file that yielded a title keeps it.
      if (out.aiTitle === null && fileTitle !== null) out.aiTitle = fileTitle;
      fileTitle = null;
    },
    opts.sourceBase,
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

/**
 * The prose of a message's `content`, or null when there is none.
 *
 * `skipToolResult` is the user-line rule: a turn carrying a `tool_result` block
 * is the model's own tool loop, never a delegation prompt. Both shapes occur —
 * a subagent's opening prompt line is very often a plain STRING content, which
 * is why `userPromptFromEntry` (block-array oriented AND sidechain-rejecting)
 * cannot be reused here: every line of an agent transcript is `isSidechain`.
 */
function messageText(content: unknown, skipToolResult: boolean): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  if (skipToolResult && content.some((b: any) => b?.type === "tool_result")) return null;
  const parts = content
    .filter((b: any) => b?.type === "text" && typeof b.text === "string")
    .map((b: any) => b.text as string);
  return parts.length ? parts.join("\n") : null;
}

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
  const out: AgentDetail = {
    prompt: null,
    result: null,
    // Prototype-less: tool names are third-party strings (MCP servers name their
    // own tools), so a tool literally called `__proto__` or `constructor` must
    // land as a plain own key instead of mutating/shadowing Object.prototype.
    toolCounts: Object.create(null),
    available: false,
    promptTruncated: false,
    resultTruncated: false,
  };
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

  let opened = false;
  try {
    const handle = Bun.file(path);
    if (!(await handle.exists())) return { ...out, reason: "file-missing" };
    // Only the fallback path can point at a main transcript, which reaches
    // ~100 MB — streaming that per click, for one agent's prompt, is not worth
    // it. Agent files are small and always read.
    if (!isAgentFile && handle.size > (opts.byteBudget ?? PROMPT_BYTE_BUDGET))
      return { ...out, reason: "file-too-large" };
    opened = true;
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
          handleLine(rest.slice(0, nl));
          rest = rest.slice(nl + 1);
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    if (rest) handleLine(rest); // trailing line of a file with no final newline
  } catch {
    // Failed part-way through: keep what was parsed (same call as
    // collectSessionPrompts makes). Never got a byte => the file is unreadable.
    if (!opened) return { ...out, reason: "file-missing" };
  }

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
const PREVIEW_CONCURRENCY = 8;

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
async function mapPool<T, R>(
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
          if (onLine(line)) {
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
    if (!found && !abandoned && rest && scanned < budget) found = onLine(rest);
    return found;
  } catch {
    return false;
  }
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
function capField(text: string | null): { text: string | null; truncated: boolean } {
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
async function findSessionTranscript(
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

/** Run one incremental ingest of `roots` into the store; return new-row count. */
export function runIngest(
  store: SqliteStore,
  roots: Array<string | RootConfig>,
): number {
  if (!roots.length) return 0;
  const before = store.count();
  makeScanner(store).scan(roots);
  return store.count() - before;
}

/**
 * Newest file mtime (ms) anywhere under `dir`, or null when the tree holds no
 * readable file. The transport-freshness probe behind
 * `claudeusage_remote_transport_timestamp_seconds`.
 *
 * WHY THE WHOLE TREE and not something cheaper. Both transports are `rsync -a`,
 * which PRESERVES SOURCE MTIMES, so a landed file's mtime is when the source
 * machine wrote it — exactly the number worth alerting on. Directory mtimes are
 * not a shortcut: rsync restores those from the source too, and appending to an
 * existing transcript changes neither the source dir's mtime nor the dest's. And
 * the push job deliberately makes NO network call when nothing changed (see the
 * stamp guard in the push plist), so there is no "job ran" artifact on this side
 * to read instead — data freshness is the only honest signal available here.
 *
 * Iterative rather than recursive: a synced tree is a few levels deep with tens
 * of thousands of files, and a symlink loop must not be able to blow the stack.
 * Unreadable entries are skipped, never thrown: a scrape must not fail because
 * one file lost its permissions mid-walk.
 *
 * `lstat`, NOT `stat` — the walk must not follow symlinks. `isDirectory()` on a
 * Dirent already declines to descend into a linked directory, but `statSync` on
 * the leaf would still resolve the link and report its TARGET's mtime, so one
 * symlink pointing anywhere outside the synced tree makes an unrelated file's
 * mtime read as transport freshness. Reproduced: a tree whose only real file is
 * from 2020, plus a link to a 2026 file elsewhere, reported 2026.
 *
 * CLAMPED TO NOW, because the value feeds `time() - metric` alerting and a
 * timestamp in the future makes that expression negative — permanently below
 * any threshold, so the alert is not merely wrong but disarmed, and stays
 * disarmed until someone deletes the file. One file with a bad mtime is enough:
 * rsync -a preserves source mtimes, so a clock-skewed source machine (or a
 * `touch -t 2029…`) exports its skew straight into this gauge. Clamping loses
 * nothing real — "newer than now" is not a freshness reading, it is a broken
 * clock, and reporting it as "fresh right now" is the safe reading of it.
 */
export function newestFileMtimeMs(dir: string): number | null {
  let newest: number | null = null;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      // `isDirectory()` on a Dirent does NOT follow symlinks, so a link back up
      // the tree is treated as a leaf and lstat'ed, not descended into.
      if (e.isDirectory()) {
        stack.push(p);
        continue;
      }
      try {
        const m = lstatSync(p).mtimeMs;
        if (newest === null || m > newest) newest = m;
      } catch {
        // Vanished between readdir and lstat (rsync --delete), or unreadable.
      }
    }
  }
  return newest === null ? null : Math.min(newest, Date.now());
}

export async function startServer(opts: StartServerOptions): Promise<RunningServer> {
  const { store } = opts;
  const roots = opts.roots ?? [];
  // See `StartServerOptions.sourceBase`: handed to every transcript reader below
  // so none of them has to invent one.
  const sourceBase = opts.sourceBase;
  const host = opts.host ?? "0.0.0.0";
  const port = opts.port ?? 8787;
  const intervalMinutes = opts.intervalMinutes ?? 5;
  const fableWeeklyBudgetUSD = opts.fableWeeklyBudgetUSD;
  const fableWeeklyOffsetUSD = opts.fableWeeklyOffsetUSD;
  const weeklyWindowStartISO = opts.weeklyWindowStartISO;
  const calibrationPath = opts.calibrationPath;
  // Tiny file, read fresh per hit (like the snapshots) so an edit or an rsynced
  // copy from another host is picked up without a restart.
  const calibration = (): CalibrationHistory | null =>
    calibrationPath ? loadCalibrationHistory(calibrationPath) : null;

  // Snapshot dirs to fold into the most-advanced-wins pool: this host's own local
  // capture dir, plus the synced snapshot subdir under every remote transcript
  // tree (a push-only machine's capture rides its transcript rsync into
  // `data/remote/<host>/`). Read fresh on each `/api/limits` hit.
  const localRateLimitsDir = opts.rateLimitsDir ?? DEFAULT_RATELIMITS_DIR;
  const rateLimitsDirs = [
    localRateLimitsDir,
    ...roots
      .filter((r): r is RootConfig => typeof r !== "string" && !!r.remote)
      .map((r) => join(r.dir, SYNCED_RATELIMITS_SUBDIR)),
  ];

  // LIVE layer: what is running right now, fed by `POST /api/heartbeat` from
  // every machine's status line and read back by `GET /api/live`. Entirely
  // in-memory (plus a small JSON mirror so a restart doesn't blank the panel) —
  // heartbeats are worthless the moment they are stale, so nothing about them
  // belongs in the DB the retrospective pipeline owns.
  // Last sweep per host — the `lastReaperIso` source, and (since PR 45's review
  // round) the thing that decides which told-idle bound each host's records
  // live under. Fed by the in-process sweep below on this machine, and by
  // `POST /api/reaper` from a push-only host. In memory only and deliberately
  // not mirrored: "when did the reaper last run" is a question about THIS server
  // process, and a value restored from disk after a restart would answer it with
  // the previous process's word.
  //
  // DECLARED BEFORE THE STORE because the store now asks it a question. See
  // `reaperFresh` below.
  const reaperReports = new ReaperReports();
  // When THIS process started, for the reaper-freshness startup grace below.
  // Read once here rather than per call so the grace is measured from a fixed
  // instant and cannot be slid forward.
  const serverStartedMs = Date.now();
  const heartbeats = new HeartbeatStore({
    path: opts.heartbeatPath === undefined ? DEFAULT_HEARTBEAT_PATH : opts.heartbeatPath,
    staleMs: (opts.heartbeatStaleSeconds ?? STALE_SNAPSHOT_SECONDS) * 1000,
    // THE 24 H TOLD-IDLE BOUND IS EARNED PER HOST. Reaper coverage is per
    // machine — the mini sweeps in-process, the mac pro needs a launchd job a
    // human installs — so a host whose sweep is not reporting keeps PR 6's
    // 90-minute bound and its crashed sessions stop ghosting for a day. See
    // `TOLD_IDLE_NO_REAPER_MS`.
    //
    // WITH A STARTUP GRACE, which is not a nicety: no report is mirrored and
    // the in-process sweep skips its first pass, so for the first interval
    // after a restart every host would read as uncovered — and the first
    // `/api/live` poll, milliseconds in, would evict on the 90-minute bound
    // exactly the long-idle rows the mirror had just restored on the 24 h one.
    // See `reaperFreshWithStartupGrace`.
    reaperFresh: reaperFreshWithStartupGrace(
      serverStartedMs,
      (host, nowMs) => reaperReports.isFresh(host, nowMs, REAPER_FRESH_MS),
      opts.reaperFreshGraceMs ?? REAPER_FRESH_MS,
    ),
  });
  // The server's own ceiling on how much one host may tombstone per minute. The
  // sender-side valve in `planReap` runs on a machine this process does not
  // control, so it is advisory; this is the bound that actually holds. See
  // `ReapWindow`.
  const reapWindow = new ReapWindow();
  // Per-host allowance for how late this DB's view of a host is (see
  // livestate.ts): 0 for the machine the dashboard runs on, push+ingest for
  // every synced remote. Derived from the ingest roots, which is the only place
  // that already knows which hosts are remote.
  const signalLag = signalLagByHost(roots, store.host, {
    onDuplicate: (host) =>
      console.warn(
        `[live] host "${host}" is declared by more than one ingest root with ` +
          `conflicting local/remote settings — the LAST declaration wins, so ` +
          `its signal-lag allowance may be wrong. Check config.roots.`,
      ),
  });
  /** Lag allowance for a host the roots don't name — see the `/api/live` note. */
  const lagFor = (host: string): HostSignalLag =>
    signalLag[host] ?? { lagMs: REMOTE_SIGNAL_LAG_MS, remote: true };
  // Optional, off by default: forwards "this session needs you" and "this
  // session looks finished" to a user command. Every path that files a verdict
  // goes through `applyDerived` below, so the two events fire whether or not a
  // browser is polling — a notification you only get while looking at the page
  // is not a notification.
  const notifier = new Notifier({ command: opts.notifyCommand ?? null });
  // The per-host ttyd bases, as a MAP rather than the config object itself: it
  // is looked up by a host label that can be a raw hostname off the wire, and a
  // Map cannot be indexed into Object.prototype whatever shape the caller passed.
  const attachBases = new Map(Object.entries(opts.liveAttach ?? {}));
  // THE KEY IS THE HALF `parseConfig` CANNOT CHECK. It validates every VALUE in
  // `liveAttach` eagerly, and the comment there used to imply that covered the
  // typo case the way `hostAliases`'s does. It does not: a key naming no host —
  // "minni" for "mini" — is a perfectly well-formed entry that simply never
  // matches a lookup, so the attach links do not appear and nothing anywhere
  // says why. That is the same silent-nothing failure the unaliased-host warning
  // below exists for, so it gets the same treatment: said once, at startup,
  // naming the labels that would have worked.
  //
  // The vocabulary is what this process can know before any traffic: the labels
  // the ingest roots declare, this machine's own, and everything `hostAliases`
  // maps TO. A host that only ever shows up as an unaliased raw sender is not in
  // it, so this warns rather than throws — the config may be ahead of the roots.
  if (attachBases.size) {
    const known = new Set<string>([
      ...Object.keys(signalLag),
      store.host,
      ...Object.values(opts.hostAliases ?? {}),
    ]);
    for (const key of attachBases.keys()) {
      if (!known.has(key)) {
        console.warn(
          `[live] config.liveAttach has an entry for "${key}", which is not a ` +
            `known host label — no live row will ever match it, so that ttyd ` +
            `base renders no attach link. Known labels: ` +
            `${[...known].sort().join(", ") || "(none)"}.`,
        );
      }
    }
  }
  // The rate ceiling in front of `POST /api/event`, per RAW host. Sized from PR
  // 0h's measurement (peak 6 events/s on both machines) with more than 3x
  // headroom, so a tool-heavy turn never notices it — see events.ts.
  const eventBucket = new TokenBucket();
  /** The reaper fields for one host group, all null until a pass reports in. */
  const reaperFields = (hostLabel: string, nowMs: number) => {
    const r = reaperReports.get(hostLabel);
    return {
      lastReaperIso: r === null ? null : new Date(r.atMs).toISOString(),
      reaperExamined: r?.examined ?? null,
      reaperReaped: r?.reaped ?? null,
      reaperRefused: r?.refused ?? null,
      reaperExemption: r?.exemption ?? null,
      // THE BOUND THIS HOST IS ACTUALLY LIVING UNDER — 24 h where the sweep is
      // reporting, 90 min where it is not. Per host rather than per payload
      // because that is where reaper coverage is decided; the top-level
      // `toldIdleAfterSeconds` is the reaper-backed number and says what a
      // covered host gets.
      toldIdleAfterSeconds: Math.round(heartbeats.toldIdleFor(hostLabel, nowMs) / 1000),
    };
  };
  /**
   * Exact agent finishes waiting for the ingest tick — the ONE place PR 8's
   * `SubagentStop` marker touches SQLite, deliberately not on the request path.
   *
   * `upsertAgentType` was the only DB WRITE in any handler, and this process
   * opens the database with `busy_timeout = 60000`. A write that arrives while
   * the sync job holds the lock therefore blocks the event loop for up to a
   * minute — which is not one late chip, it is every route on the dashboard
   * (`/api/live`, the page itself, the other two ingresses) stalled behind a
   * console-log-grade improvement to one agent row. Buffering makes the ingress
   * pure in-memory again and hands the write to the loop that already owns the
   * lock contention.
   *
   * The freshness cost is one tick, and it is the right thing to spend: the
   * agent chips are DB-derived and lag-bound by `signalLagMs` anyway (the panel
   * polls every ~10 s over data up to 2.5 min old), so a finish landing at the
   * next ingest is still minutes ahead of the transcript-notification path this
   * writer exists to beat.
   */
  const finishQueue: AgentTypeRecord[] = [];
  /** Bound on `finishQueue` — see `queueAgentFinish`. */
  const FINISH_QUEUE_MAX = 256;
  /**
   * How often the queue is drained when the INGEST loop is off (`--interval 0`).
   *
   * The drain is otherwise the ingest tick's passenger; with no tick it needs a
   * heartbeat of its own or a buffered finish waits for shutdown. A minute is
   * the same order as the ingest loop's own cadence and costs nothing when the
   * queue is empty (`flushAgentFinishes` returns immediately).
   */
  const FINISH_DRAIN_INTERVAL_MS = 60_000;
  /**
   * Drops since the last time the log said so — see `queueAgentFinish`.
   *
   * One WARN per drop turns a flood into a second flood, in the log, from
   * inside the handler that is already the hot path. A full queue is ONE
   * condition, so it gets one line when it starts and one when it clears.
   */
  let finishDropsSuppressed = 0;
  let finishDropWarned = false;
  /**
   * Enqueue one finish, DROPPING THE OLDEST past the bound.
   *
   * Unbounded is not an option on an unauthenticated ingress, and oldest-first
   * is the right end to drop: `finished_at` is greatest-wins, so the newest
   * finishes are the ones that can still change a row, and every dropped one is
   * still covered by the shipped notification path minutes later. Reaching the
   * bound at all means either the flush stopped running or something is
   * flooding, and both deserve a line in the log — ONE line, at the start of
   * the fill, with the rest counted and reported when it drains.
   */
  const queueAgentFinish = (rec: AgentTypeRecord) => {
    finishQueue.push(rec);
    if (finishQueue.length > FINISH_QUEUE_MAX) {
      const dropped = finishQueue.splice(0, finishQueue.length - FINISH_QUEUE_MAX);
      if (finishDropWarned) {
        finishDropsSuppressed += dropped.length;
      } else {
        finishDropWarned = true;
        console.warn(
          `[live] agent finish queue full (${FINISH_QUEUE_MAX}) — dropping the ` +
            `oldest; the transcript notification path still covers them. ` +
            `Further drops are counted, not logged, until the queue drains.`,
        );
      }
    }
  };
  /**
   * Drain the queue into the DB. Called from the ingest tick, never a handler.
   *
   * Wrapped whole rather than per row for the same reason the old inline write
   * was wrapped at all: a DB error here must cost finish markers and nothing
   * else. The rows left in the array on a throw are deliberately dropped — a
   * locked or broken database is not a thing to retry into forever from a
   * timer, and greatest-wins means the next `SubagentStop` or the notification
   * path files the same instant again.
   */
  const flushAgentFinishes = () => {
    if (!finishQueue.length) return;
    const batch = finishQueue.splice(0, finishQueue.length);
    // The fill is over: close the one WARN it opened with the total it cost.
    if (finishDropWarned) {
      const suppressed = finishDropsSuppressed;
      finishDropWarned = false;
      finishDropsSuppressed = 0;
      console.warn(
        `[live] agent finish queue drained (${batch.length} written)` +
          (suppressed ? `; ${suppressed} further finishes were dropped while it was full.` : "."),
      );
    }
    try {
      for (const rec of batch) store.upsertAgentType(rec);
    } catch (e) {
      console.warn(`[live] agent finish write failed: ${(e as Error).message}`);
    }
  };
  /**
   * Persist a freshly folded state AND forward whatever it just started.
   *
   * The transition test compares the two stamps rather than the two `state`
   * words, which is what makes a SECOND prompt (a new `needsAttentionAtMs`
   * while the row is already red) its own event, and what keeps a run of
   * identical folds — the poll path re-folds every 10s per open browser — from
   * re-firing the first one. `Notifier` rate-limits per session per event on
   * top of that, so even a flapping session cannot turn into a buzzing phone.
   */
  const applyDerived = (
    rec: HeartbeatRecord,
    next: LiveSessionState,
    nowMs: number,
    /**
     * The session's already-fetched attribution, when the caller has one. The
     * `/api/live` path looks the origin up per session anyway, so passing it in
     * keeps the notify side off the DB entirely there; the two ingress paths
     * pass nothing and pay one point lookup on the rare fold that fires.
     */
    origin?: { project: string | null },
  ): LiveSessionState => {
    const prev = rec.derived;
    heartbeats.setDerived(rec, next, nowMs);
    if (!notifier.enabled) return next;
    const fired = startedEvents(prev, next, nowMs);
    if (!fired.length) return next;
    // Rule 1 of notify.ts: never let the notifier hurt what it observes. This
    // runs inside the heartbeat/attention request path, and the attribution
    // lookup below touches the DB, so the whole notify side is wrapped — a
    // throw here would 500 an ingress in order to deliver a push about it.
    try {
      // Attribution costs at most one indexed point lookup, and only on the
      // rare fold that actually fires — never on the ~10s-per-session steady
      // state, and never at all when the caller already has it.
      const project = (origin ?? store.sessionOrigin(rec.sessionId)).project;
      for (const event of fired) {
        notifier.forward(
          {
            event,
            host: rec.host,
            sessionId: rec.sessionId,
            project,
            // Blob title first, then the one an event carried: a `session_name`
            // is the live user-visible title, and `session_title` only appears
            // on a `SessionStart` for a session that was named at launch.
            title: rec.latest?.sessionName ?? rec.eventTitle,
            message: event === "needs-attention" ? next.attentionMessage : null,
            at: new Date(nowMs).toISOString(),
          },
          nowMs,
        );
      }
    } catch (e) {
      console.warn(`[live] notify forward failed: ${(e as Error).message}`);
    }
    return next;
  };
  const hostResolver = new HostResolver({
    aliases: opts.hostAliases ?? {},
    // The DB fallback for a sender with no configured alias: one indexed point
    // lookup, memoized with a TTL by the resolver (including the "no rows yet"
    // answer every brand-new session gives).
    lookup: (sessionId) => store.sessionOrigin(sessionId).host,
    onUnaliased: (rawHost) =>
      console.warn(
        `[live] heartbeat from unaliased host "${rawHost}" — its sessions will ` +
          `group under that raw name unless config.hostAliases maps it to a ` +
          `dashboard host label (e.g. {"${rawHost}": "mini"}).`,
      ),
  });

  /**
   * Apply ONE `Reaped` to a record this server owns — the server's half of the
   * safety valve, and the only place a reap is allowed to tombstone anything.
   *
   * The sweep's own valve (`planReap`) runs on the sender, so from here it is
   * ADVICE: the mac pro's copy of `reap-sessions.sh` is whatever was last
   * installed there, `/api/event` is unauthenticated on the tailnet, and the
   * failure this whole feature must not have is one broken host wiping its own
   * panel. Three rules, each a way that was reachable:
   *
   *   1. HOST MUST MATCH. Nothing checked it: a `Reaped` naming any session id
   *      tombstoned that session, whichever machine it was actually running on.
   *      Records are found by session id alone (they have to be — the id is the
   *      identity), so the check has to be here.
   *   2. AN ALREADY-TOMBSTONED RECORD IS A NO-OP. Re-stamping `toldGoneAtMs` on
   *      every repeat pinned the tombstone's clock forward: the 10-minute TTL
   *      never elapsed, and — worse — the 15 s revival grace is measured from
   *      that stamp, so a live session that had been wrongly reaped could never
   *      accumulate the 15 seconds it needs for its own heartbeat to revive it.
   *      A sweep that keeps re-reporting the same session (which is exactly what
   *      a sweep whose POST outcome it misreads does) could therefore hold a
   *      live session dead indefinitely.
   *   3. A PER-HOST RATE CEILING on applied reaps — see `ReapWindow`. Refused
   *      ones answer 200 with `outcome: "refused"`, so the sender keeps its
   *      registry entry and tries again next pass.
   *
   * The `transition` half of the answer is the sender's delete-or-retry signal,
   * and every value of it is load-bearing: only `applied` and `tombstoned` mean
   * the record is actually dead.
   */
  const applyReap = (
    rec: HeartbeatRecord,
    ev: HookEvent,
    nowMs: number,
  ): { outcome: string; transition?: string } => {
    // Raw hostnames first (the normal case: the same machine both wrote the
    // registry entry and heartbeats), then the resolved labels, which is what
    // makes a host whose sessions resolve through the DB tier still able to reap
    // its own. Never the DB itself — this is on the ingress path.
    if (rec.rawHost !== ev.host && rec.host !== hostResolver.aliasOrRaw(ev.host).host) {
      return { outcome: "host-mismatch" };
    }
    // Already dead. Answered as a success so the sender stops retrying, but
    // NOTHING is written — see rule 2.
    if (isGone(rec.derived)) return { outcome: "accepted", transition: "tombstoned" };
    if (!reapWindow.allow(rec.host, heartbeats.liveCount(rec.host), nowMs)) {
      console.warn(
        `[live] refused a reap of ${rec.sessionId} on host "${rec.host}": more ` +
          `than half of that host's live rows have been reaped in the last ` +
          `minute. The sender keeps the registry entry and will retry.`,
      );
      return { outcome: "refused" };
    }
    const reaped = applyHookEvent(rec.derived, ev, nowMs);
    applyDerived(rec, reaped.next, nowMs);
    // ONLY A REAP THAT LANDED SPENDS THE BUDGET. `allow` has to be asked before
    // the transition, but a `Reaped` that loses to a newer watermark tombstones
    // nothing — and the sender keeps its entry and re-sends it every pass, so
    // an unrefunded slot would be re-burned once a minute forever. See
    // `ReapWindow.refund`.
    if (reaped.outcome !== "applied") reapWindow.refund(rec.host, nowMs);
    return { outcome: "accepted", transition: reaped.outcome };
  };

  // Cached `metricsRows()` result — the expensive full-table GROUP BY (see
  // METRICS_CACHE_MS). Only the SQL rollup is cached; the Prometheus text and
  // the rate-limit gauges are cheap to (re)build, so the gauges are recomputed
  // from the best snapshot on every scrape — that keeps the reset countdown
  // and stale flag point-in-time accurate instead of frozen for the cache TTL.
  // Per-server instance so tests don't share cached rows across servers.
  let rowsCache: { rows: MetricsRow[]; at: number } | null = null;

  // The ingest loop's own health, exported on /metrics (see `OpsMetricsInput`).
  // Written by `tick` below, read by the scrape. Milliseconds here, seconds on
  // the wire — Prometheus timestamps are seconds and the conversion belongs at
  // the boundary, not in the accounting.
  const ingestStats = {
    lastSuccessMs: null as number | null,
    lastDurationMs: null as number | null,
    errors: 0,
  };
  // Newest file mtime under each REMOTE root — transport freshness. Cached on
  // the same TTL as the row rollup and for the same reason: the walk is
  // SYNCHRONOUS and covers the whole synced tree (34k files / ~130 ms on this
  // deployment, measured 2026-08-03), so it holds the event loop for that long.
  // Once a minute that is the same order as the full-table GROUP BY above it;
  // on every scrape it would not be.
  let transportCache: { hosts: Array<{ host: string; sec: number }>; at: number } | null =
    null;
  const remoteRoots = roots.filter(
    (r): r is RootConfig => typeof r !== "string" && !!r.remote,
  );
  // Lazily built (and cached) browser bundle. The API tests never hit "/app.js"
  // so they never pay the bundle cost.
  let clientJs: string | null = null;
  const buildClient = async (): Promise<string> => {
    if (clientJs !== null) return clientJs;
    const out = await Bun.build({
      entrypoints: [new URL("./webclient.ts", import.meta.url).pathname],
      target: "browser",
      minify: true,
    });
    if (!out.success) {
      throw new AggregateError(out.logs, "webclient bundle failed");
    }
    clientJs = await out.outputs[0]!.text();
    return clientJs;
  };

  const handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname;
    const q = url.searchParams;

    if (path === "/" || path === "/index.html") {
      return new Response(INDEX_HTML, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (path === "/app.js") {
      return new Response(await buildClient(), {
        headers: {
          "content-type": "text/javascript; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }

    if (path === "/api/summary") {
      const now = new Date();
      return json({
        host: store.host,
        generatedAt: now.toISOString(),
        allTime: store.grandTotals(),
        today: store.totalsForDate(todayStr(now)),
        thisWeek: store.totalsSince(weekStartStr(now)),
        thisMonth: store.totalsSince(monthStartStr(now)),
        unknownModel: unknownBucket(store.unknownModelTokens()),
      });
    }
    if (path === "/api/projects") {
      return json({ projects: store.projectSummaries(weekStartStr()) });
    }
    if (path === "/api/usage") {
      // bucket=hour: message-time hourly buckets split by project, for the
      // Grafana Infinity panel (exact placement, unlike Prometheus ingest
      // time). from/to are ISO instants here, not local dates.
      if (q.get("bucket") === "hour") {
        const hours = Number(q.get("hours"));
        // Optional model filter for the $model dashboard dropdown. That
        // variable is a PromQL regex fragment (All => ".*", a family =>
        // "claude-opus.*") so it also works as model=~"$model" on the
        // Prometheus panels; here we normalise it to a SQL LIKE prefix: strip a
        // trailing ".*", then honour only a real model-id shape and append the
        // "%" wildcard (kept out of the URL because Grafana's Infinity
        // datasource doesn't URL-encode it). Everything else (".*", "*",
        // "$__all", blank, an unresolved "${model}", or a mis-parsed "All :")
        // degrades to all-models rather than zeroing the panels.
        const modelParam = (q.get("model") ?? "").replace(/\.\*$/, "");
        const modelLike = /^claude[a-z0-9.-]+%?$/i.test(modelParam)
          ? modelParam.includes("%")
            ? modelParam
            : `${modelParam}%`
          : undefined;
        return json({
          hours: store.hourTotalsByProject({
            from: q.get("from") ?? undefined,
            to: q.get("to") ?? undefined,
            hours:
              Number.isFinite(hours) && hours > 0
                ? Math.min(hours, 24 * 90)
                : undefined,
            modelLike,
          }),
        });
      }
      return json({
        days: store.dayTotalsFor({
          project: q.get("project") ?? undefined,
          from: q.get("from") ?? undefined,
          to: q.get("to") ?? undefined,
        }),
      });
    }
    if (path === "/api/sessions") {
      const limit = Number(q.get("limit"));
      return json({
        sessions: store.sessions({
          project: q.get("project") ?? undefined,
          limit: Number.isFinite(limit) && limit > 0 ? limit : 50,
        }),
      });
    }
    if (path === "/api/session") {
      // Full drill-down for one session (model/hour/tag/agent slices). 400 on a
      // missing id, 404 when the session has no messages.
      const id = q.get("id");
      if (!id) return json({ error: "id is required" }, 400);
      const detail = store.sessionDetail(id);
      if (!detail) return json({ error: "session not found" }, 404);
      return json(detail);
    }
    if (path === "/api/session-timeline") {
      // Per-session waterfall for the session-detail timeline panel
      // (PLAN-right-rail-charts PR 4): the main-loop span + one span per subagent.
      // 400 on a missing id, 404 when the session has no messages. `agents` are
      // already start-sorted by the store, so the client lays them out top-down
      // without re-sorting.
      const id = q.get("id");
      if (!id) return json({ error: "id is required" }, 400);
      const timeline = store.sessionTimeline(id);
      if (!timeline) return json({ error: "session not found" }, 404);
      return json({
        sessionId: id,
        generatedAt: new Date().toISOString(),
        main: timeline.main,
        agents: timeline.agents,
      });
    }
    if (path === "/api/session-prompts") {
      // Every typed user prompt of one session, in full, read on demand from
      // the transcript files the scanner indexed (the DB stores only the
      // truncated title). 400 on a missing id, 404 when the session has no
      // messages at all; every other failure is a 200 with `available: false`
      // and a `reason`, so the client can say WHY there is nothing to show.
      const id = q.get("id");
      if (!id) return json({ error: "id is required" }, 400);
      const { exists, files, anySourceFile } = store.sessionTranscriptFiles(id);
      if (!exists) return json({ error: "session not found" }, 404);

      const base = { sessionId: id, generatedAt: new Date().toISOString() };
      let toRead = files;
      if (!toRead.length) {
        // No main-loop rows — but the transcript is usually still on disk (a
        // session whose every usage row belongs to a subagent). Probe for it
        // before declaring there is nothing to read.
        const found = await findSessionTranscript(anySourceFile, id, sourceBase);
        if (!found) {
          return json({
            ...base,
            available: false,
            reason: "no-transcript",
            truncation: { byBytes: false, byCount: false },
            filesMissing: 0,
            prompts: [],
          });
        }
        toRead = [found];
      }

      const read = await collectSessionPrompts(toRead, id, { sourceBase });
      const truncation = { byBytes: read.byBytes, byCount: read.byCount };
      let reason: string | undefined;
      if (!read.prompts.length) {
        if (read.filesRead === 0) {
          // Every file is gone/unreadable — the transcripts aged out.
          reason = "file-missing";
        } else if (read.byBytes || read.byCount || read.filesMissing > 0) {
          // Read only part of the history and found nothing in it: "couldn't
          // read far enough", NOT "no prompts were typed".
          reason = "truncated";
        } else {
          // Fully read, genuinely no typed prompts — common (~6% of sessions
          // are bot-driven, every user turn an injected block we drop).
          reason = "no-prompts";
        }
      }
      // Per-prompt cost of the work that FOLLOWED each prompt, bucketed from the
      // session's usage rows. Gated on the prompt list being complete: a skipped
      // oversized file or an unreadable one can drop prompts ANYWHERE in the
      // timeline, which silently folds their work into a neighbour's bucket.
      // `byCount` is deliberately not gated — it only sheds the OLDEST prompts,
      // leaving the surviving windows intact; the shed history's rows land in
      // `preFirstPrompt`, which the client renders visibly.
      // With no prompts there is nothing to attribute work TO, and the client
      // renders the "no prompts" message instead of any cost column — so skip
      // the whole row scan (~20% of sessions are bot-driven `no-prompts`).
      const incomplete = truncation.byBytes || read.filesMissing > 0;
      const buckets =
        incomplete || read.prompts.length === 0
          ? null
          : bucketPromptCosts(read.prompts, store.sessionMessageRows(id));
      return json({
        ...base,
        available: read.prompts.length > 0,
        ...(reason ? { reason } : {}),
        truncation,
        filesMissing: read.filesMissing,
        ...(buckets ? { preFirstPrompt: buckets.preFirstPrompt } : {}),
        ...(incomplete ? { costUnavailable: "incomplete-prompt-list" } : {}),
        prompts: read.prompts.map((p, i) => ({
          ...p,
          cost: buckets ? buckets.perPrompt[i] : null,
        })),
      });
    }
    if (path === "/api/session-tools") {
      // The MAIN LOOP's tool histogram for one session, read on demand from the
      // same transcript files as `/api/session-prompts` but in its own pass (see
      // `collectSessionTools`). The client fetches this AFTER first paint, so it
      // never delays the drill-down. Same status contract as the prompts route:
      // 400 without an id, 404 for an unknown session, everything else a 200
      // with `available` + a `reason`.
      const id = q.get("id");
      if (!id) return json({ error: "id is required" }, 400);
      const { exists, files, anySourceFile } = store.sessionTranscriptFiles(id);
      if (!exists) return json({ error: "session not found" }, 404);

      const base = { sessionId: id, generatedAt: new Date().toISOString() };
      let toRead = files;
      if (!toRead.length) {
        // No main-loop rows — the transcript is usually still on disk anyway.
        const found = await findSessionTranscript(anySourceFile, id, sourceBase);
        if (!found) {
          return json({
            ...base,
            available: false,
            reason: "no-transcript",
            // `mainToolCounts` is OMITTED, as in every other unavailable
            // branch: `{}` is the positive statement "the main loop called no
            // tools", which is not what "there is no transcript" means.
            truncation: { byBytes: false },
            filesMissing: 0,
          });
        }
        toRead = [found];
      }

      const read = await collectSessionTools(toRead, id, { sourceBase });
      // A histogram read from PART of a transcript silently undercounts every
      // tool, and nothing in the numbers says so — so it is withheld entirely
      // rather than shown as if it were the session's real total. (There is no
      // `byCount` here: a histogram has no list to shed.)
      const incomplete = read.byBytes || read.filesMissing > 0;
      return json({
        ...base,
        available: read.filesRead > 0,
        ...(read.filesRead === 0 ? { reason: "file-missing" } : {}),
        ...(incomplete
          ? { toolCountsUnavailable: "incomplete-transcript-read" }
          : { mainToolCounts: read.mainToolCounts }),
        truncation: { byBytes: read.byBytes },
        filesMissing: read.filesMissing,
      });
    }
    if (path === "/api/session-agent") {
      // ONE subagent's delegation prompt + final report + tool histogram, read
      // on demand from that agent's own transcript (the timeline fetches this
      // lazily per clicked bar — never in bulk). 400 on a missing param, 404
      // when the session has no rows for the agent (which is also the
      // session-membership check: a few agent ids recur across sessions).
      // Everything else is a fail-soft 200 with `available` + `reason`.
      const id = q.get("id");
      const agentId = q.get("agent");
      if (!id) return json({ error: "id is required" }, 400);
      if (!agentId) return json({ error: "agent is required" }, 400);
      const file = store.sessionAgentSourceFile(id, agentId);
      if (!file) return json({ error: "agent not found in session" }, 404);
      const detail = await collectAgentDetail(file, id, agentId, { sourceBase });
      return json({ agentId, ...detail });
    }
    if (path === "/api/session-agent-previews") {
      // One line of every subagent's delegation prompt, for the timeline's bar
      // labels. Fetched ONCE per session-detail page after first paint (the bars
      // are already on screen by then), never per bar — that is what
      // /api/session-agent above is for. Fail-soft throughout: an agent with no
      // readable prompt is simply absent from `previews`.
      const id = q.get("id");
      if (!id) return json({ error: "id is required" }, 400);
      const files = store.sessionAgentFiles(id);
      // Two sources, best first. The launching call's `description` is what the
      // caller actually wrote to tell one fan-out agent from another; the head
      // of the delegation prompt is the fallback, and on a fan-out it is often
      // the SAME paragraph of boilerplate for every agent. Both passes run
      // together — the parent transcript and the agent files are different
      // files, so there is nothing to serialise.
      const [described, fromPrompts] = await Promise.all([
        collectAgentDescriptions(store.sessionTranscriptFiles(id).files, id, {
          sourceBase,
        }),
        collectAgentPromptPreviews(files, id, { sourceBase }),
      ]);
      const previews: Record<string, string> = Object.create(null);
      for (const [agentId, text] of Object.entries(fromPrompts)) previews[agentId] = text;
      for (const [agentId, text] of Object.entries(described)) previews[agentId] = text;
      return json({ sessionId: id, previews });
    }
    if (path === "/api/session-titles") {
      // Longer session-list titles than the stored ones, for the project page's
      // Sessions tab. `session_meta.title` is capped at SESSION_TITLE_MAX (120)
      // AT SCAN TIME and written INSERT OR IGNORE, so raising the constant would
      // only help sessions ingested afterwards; the existing rows would stay
      // short until a re-scan, which this repo does not do casually (cursor
      // resets have corrupted host labels before). So this re-reads the first
      // typed line per session instead — HEAD-scanned with an early exit at
      // the first match, which is a few KB per session, not the ~100 MB file.
      // The client fires it AFTER first paint and upgrades the rows in place.
      const project = q.get("project") ?? undefined;
      const limit = clampInt(q.get("limit"), 50, 1, 200);
      const maxChars = clampInt(q.get("chars"), 300, 60, 2000);
      const sessions = store.sessions({ project, limit });

      // Decoded CHARACTERS of complete lines, not bytes off the wire — the same
      // unit (and the same reasoning) as PREVIEW_HEAD_CHARS. A first prompt this
      // far into a transcript is not the first prompt.
      const TITLE_HEAD_CHARS = 256 * 1024;
      const headTitle = async (sessionId: string): Promise<string | null> => {
        // The EARLIEST-STARTING file, not the newest-activity one: the upgraded
        // title must be the same prompt `session_meta.title` holds, only longer,
        // or a resumed session's row would change its mind about what it was
        // when this lands. See `sessionTranscriptFilesByStart`.
        const file = store.sessionTranscriptFilesByStart(sessionId)[0];
        if (!file) return null;
        let found: string | null = null;
        await headScan(
          file,
          (line) => {
            const entry = parseEntry(line) as { sessionId?: string } | null;
            if (!entry || entry.sessionId !== sessionId) return false;
            const text = firstUserTextFromEntry(entry, maxChars);
            if (!text) return false;
            found = text;
            return true;
          },
          { budgetChars: TITLE_HEAD_CHARS, sourceBase },
        );
        return found;
      };

      const titles: Record<string, string> = Object.create(null);
      await mapPool(sessions, PREVIEW_CONCURRENCY, async (s) => {
        const text = await headTitle(s.sessionId);
        if (text) titles[s.sessionId] = text;
      });
      return json({ project: project ?? null, titles });
    }
    if (path === "/api/session-extras") {
      // Two facts the store does not carry, read on demand off the transcripts:
      //   - `aiTitle`: Claude Code's own short session title (`type:"ai-title"`
      //     lines in the main transcript), a far better H1 than the first 120
      //     characters of the opening prompt.
      //   - the reasoning-effort mix per timeline row, from the top-level
      //     `effort` field assistant lines carry.
      // Neither becomes a column: a new column only holds data for rows scanned
      // AFTER it exists, and backfilling means a cursor reset — which has
      // corrupted host labels on this box before. So this reads them, and the
      // client fires it AFTER first paint (see webclient.ts) because the main
      // transcript reaches ~100 MB.
      //
      // INCOMPLETENESS IS SCOPED PER READ, not per response, and that is the
      // one thing to preserve here. The obvious port of `/api/session-tools`'
      // `byBytes || filesMissing > 0` over the SUMMED counters would let a
      // single aged-out `agent-<id>.jsonl` — one of up to 363 — suppress a
      // main-loop effort map that was read perfectly. `sessionAgentFiles`
      // returns a resolved PATH, not a proven-present file, so that is the
      // COMMON case on old sessions, not a corner. Hence: `main` keyed on the
      // main read alone, each agent entry on its own read, and the summed
      // counters kept as diagnostics only.
      const id = q.get("id");
      if (!id) return json({ error: "id is required" }, 400);
      const { exists, files, anySourceFile } = store.sessionTranscriptFiles(id);
      if (!exists) return json({ error: "session not found" }, 404);

      const base = { sessionId: id, generatedAt: new Date().toISOString() };

      // Same main-transcript fallback as `/api/session-prompts` and
      // `/api/session-tools`: 123 real sessions have no `agent_id IS NULL` rows
      // at all while `<sessionId>.jsonl` is sitting right there on disk, and
      // without this they would answer `aiTitle: null` having opened nothing.
      let mainFiles = files;
      if (!mainFiles.length) {
        const found = await findSessionTranscript(anySourceFile, id, sourceBase);
        if (found) mainFiles = [found];
      }

      // No main transcript at all: answer BEFORE touching the agent pool, the
      // same early return the two sibling routes make. Reading up to 363 agent
      // files to then say `available: false` burns the whole budget for a
      // response whose shape the README does not describe — nothing paints a
      // per-agent effort mix on a page that has no main-loop row.
      if (!mainFiles.length) {
        return json({
          ...base,
          available: false,
          reason: "no-transcript",
          aiTitle: null,
          // `main` OMITTED, and no `effortUnavailable`: there was no read to be
          // incomplete. Exactly the sibling routes' no-transcript branch.
          mainFilesRead: 0,
          mainByBytes: false,
          agents: {},
          truncation: { byBytes: false },
          filesMissing: 0,
          filesRead: 0,
        });
      }

      // One file per subagent, over a pool of PREVIEW_CONCURRENCY — NOT a
      // `Promise.all` over every agent, which on the 363-agent session of this
      // corpus would open 364 concurrent streams per page load.
      const agentFiles = store.sessionAgentFiles(id);
      const agents: Record<string, Record<string, number>> = Object.create(null);
      // Filled from INSIDE the worker (as `collectAgentPromptPreviews` does), so
      // there is no sparse array to reconcile afterwards.
      let agentsMissing = 0;
      let agentsRead = 0;
      let agentsByBytes = false;
      const agentWorker = async (a: { agentId: string; file: string }) => {
        let read: CollectedEfforts;
        try {
          read = await collectSessionEfforts([a.file], null, {
            byteBudget: AGENT_EFFORT_BUDGET,
            sourceBase,
          });
        } catch {
          // The stated contract is that one unreadable agent is ABSENT, not a
          // 500 for the whole page. `streamTranscriptFiles` swallows the
          // ordinary failures itself, so reaching here means something outside
          // its try (an OOM on a pathological line, say) — still one agent's
          // problem and not the route's.
          agentsMissing++;
          return;
        }
        agentsMissing += read.filesMissing;
        agentsRead += read.filesRead;
        agentsByBytes = agentsByBytes || read.byBytes;
        // An agent whose OWN read fell short is ABSENT, not `{}` — `{}` is the
        // positive statement "this agent ran at no effort at all".
        if (effortReadComplete(read)) agents[a.agentId] = read.efforts;
      };

      // Both started before either is awaited: the main transcript and the agent
      // files are different files, so there is nothing to serialise. Settled
      // together rather than awaited in sequence — a throwing main read must not
      // leave the agent pool running unobserved behind an unhandled rejection.
      const [mainSettled] = await Promise.all([
        collectSessionEfforts(mainFiles, id, { sourceBase }).then(
          (r) => r,
          // Same fail-soft as one agent, one level up: an unreadable main
          // transcript is `available: false`, never a 500.
          () => null,
        ),
        mapPool(agentFiles, PREVIEW_CONCURRENCY, agentWorker),
      ]);
      const mainRead = mainSettled;

      const mainComplete = effortReadComplete(mainRead);
      const reason =
        mainRead === null || mainRead.filesRead === 0
          ? // `no-transcript` is the early return above; by here there IS a main
            // file and it could not be read through. `file-missing` covers both
            // "gone" and "there but over the byte budget", which are the same
            // fact to a reader — nothing of the main loop was counted — and are
            // told apart by `mainByBytes` below.
            "file-missing"
          : undefined;
      return json({
        ...base,
        available: mainRead !== null && mainRead.filesRead > 0,
        ...(reason ? { reason } : {}),
        aiTitle: mainRead?.aiTitle ?? null,
        // OMITTED, never `{}`, when the main read was incomplete — the contract
        // `/api/session-tools` keeps for `mainToolCounts`, and for the same
        // reason: `{}` says "this session ran at no effort", which is not what
        // "we could not read it" means.
        ...(mainComplete ? { main: mainRead!.efforts } : {}),
        ...(mainComplete ? {} : { effortUnavailable: "incomplete-transcript-read" }),
        // The MAIN read's own counters, which is what the `main` gate keys on
        // and what a latency measurement of this route has to be read against:
        // a timing near zero with `mainFilesRead: 0` measured nothing.
        mainFilesRead: mainRead?.filesRead ?? 0,
        mainByBytes: mainRead?.byBytes ?? false,
        agents,
        // Sums across every read — DIAGNOSTICS. Nothing above is gated on them.
        truncation: { byBytes: (mainRead?.byBytes ?? false) || agentsByBytes },
        filesMissing: (mainRead?.filesMissing ?? 0) + agentsMissing,
        filesRead: (mainRead?.filesRead ?? 0) + agentsRead,
      });
    }
    if (path === "/api/models") {
      // No project => split across all projects (overview Models tab).
      const project = q.get("project") ?? undefined;
      return json({ models: store.modelSplit(project) });
    }
    if (path === "/api/agents") {
      // Totals per subagent type (plus main-session / unknown buckets).
      // ?hours=N restricts to a trailing window; absent/0 = all time.
      const hours = clampInt(q.get("hours"), 0, 0, 24 * 365);
      const sinceIso =
        hours > 0
          ? new Date(Date.now() - hours * 3_600_000).toISOString()
          : undefined;
      return json({ agents: store.agentTypeTotals(sinceIso) });
    }
    if (path === "/api/tags") {
      // Totals per skill / MCP server — overlapping slices, not a partition
      // (see SqliteStore.tagTotals). Same ?hours= convention as /api/agents.
      const kind = q.get("kind");
      if (kind !== "skill" && kind !== "mcp") {
        return json({ error: "kind must be 'skill' or 'mcp'" }, 400);
      }
      const hours = clampInt(q.get("hours"), 0, 0, 24 * 365);
      const sinceIso =
        hours > 0
          ? new Date(Date.now() - hours * 3_600_000).toISOString()
          : undefined;
      return json({ tags: store.tagTotals(kind, sinceIso) });
    }
    if (path === "/api/limits") {
      return json(
        buildLimits(
          store,
          rateLimitsDirs,
          new Date(),
          fableWeeklyBudgetUSD,
          fableWeeklyOffsetUSD,
          weeklyWindowStartISO,
          calibration(),
        ),
      );
    }
    if (path === "/api/limits/calibrate" && req.method === "POST") {
      // Record one Claude Desktop reading of the Fable weekly % against our
      // measured spend, refit the window's line, persist, and return the fresh
      // limits payload so the client can re-render in place.
      if (!calibrationPath) {
        return json({ error: "calibration persistence is not configured" }, 400);
      }
      // The same bounded ingress the live POST endpoints use: this route used to
      // `await req.json()` unbounded, which buffers whatever a client declares
      // before discovering it is too big. The body is one number.
      const read = await readBoundedJson(req, CALIBRATE_MAX_BYTES);
      if (!read.ok) return read.res;
      const body = read.value;
      const pct = Number((body as Record<string, unknown>)?.pct);
      if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
        return json({ error: "pct must be a number in (0, 100]" }, 400);
      }
      const now = new Date();
      const nowSec = Math.floor(now.getTime() / 1000);
      const snap = bestSnapshot(readSnapshotsFrom(rateLimitsDirs), nowSec);
      const w = weeklyWindowFor(snap, nowSec, weeklyWindowStartISO);
      const spentUSD = store.usageSince(w.weeklyStartIso, FABLE_MODEL_LIKE).costUSD;
      if (!(spentUSD > 0)) {
        return json(
          { error: "no measured Fable spend in this window to calibrate against" },
          409,
        );
      }
      const history = loadCalibrationHistory(calibrationPath);
      recordCalibrationPoint(
        history,
        w.weeklyStartIso,
        w.weeklyResetSec ? new Date(w.weeklyResetSec * 1000).toISOString() : null,
        { at: now.toISOString(), spentUSD, pct },
        fableWeeklyOffsetUSD ?? 0,
      );
      saveCalibrationHistory(calibrationPath, history);
      return json(
        buildLimits(
          store,
          rateLimitsDirs,
          now,
          fableWeeklyBudgetUSD,
          fableWeeklyOffsetUSD,
          weeklyWindowStartISO,
          history,
        ),
      );
    }
    if (path === "/api/limits/calibration") {
      // Per-week calibration history, newest first, each window annotated with
      // the spend measured inside it — the record that shows whether Anthropic
      // changed the weekly cap (fitted budget moving week over week) or our
      // usage pattern changed.
      const history = calibration();
      const nowIso = new Date().toISOString();
      const weeks = (history?.weeks ?? [])
        .map((wk) => {
          const endIso =
            wk.resetsAt ??
            new Date(Date.parse(wk.windowStart) + SEVEN_DAY_SECONDS * 1000).toISOString();
          const fable = store.usageBetween(wk.windowStart, endIso, FABLE_MODEL_LIKE);
          const total = store.usageBetween(wk.windowStart, endIso);
          return {
            ...wk,
            fableCostUSD: fable.costUSD,
            fableTokens: fable.totalTokens,
            totalCostUSD: total.costUSD,
            current: endIso > nowIso,
          };
        })
        .reverse();
      return json({ weeks });
    }
    if (path === "/api/heartbeat" && req.method === "POST") {
      // Live-session ingress: one condensed status-line blob from
      // `scripts/capture-session-heartbeat.sh`, ~10s per open session per
      // machine. This is the only WRITE path on the dashboard reachable from
      // another host, so it is defensive on every axis and never throws:
      //
      //   * SIZE, the bounded drain on refusal, and malformed JSON are
      //     `readBoundedJson`'s — the preamble all three live ingresses share.
      //   * THROTTLING and the per-host session ceiling answer 200. They are
      //     normal steady state for an unauthenticated ingress, and a 4xx would
      //     only teach senders to retry — see `HeartbeatStore.record`.
      const read = await readBoundedJson(req, HEARTBEAT_MAX_BYTES);
      if (!read.ok) return read.res;
      const hb = parseHeartbeat(read.value);
      if (!hb) return json({ error: "malformed heartbeat" }, 400);
      // Server clock, deliberately: `hb.capturedAt` comes from a different
      // machine whose clock drifts independently (see heartbeat.ts).
      const nowMs = Date.now();
      // Cheap gates BEFORE host resolution, which can cost a DB query: a beat
      // that is throttled or over the global ceiling never needed the answer,
      // and resolving first would let a sender invent session ids to buy an
      // unthrottled query per beat. `via` is unknown at this point by
      // construction — the outcome is what the sender is told either way.
      const early = heartbeats.precheck(hb.sessionId, nowMs);
      if (early) return json({ ok: true, host: null, via: null, outcome: early });
      const resolved = hostResolver.resolve(hb.host, hb.sessionId, nowMs);
      const outcome = heartbeats.record(hb, resolved, nowMs);
      if (outcome === "accepted") {
        // Fold the COUNTER signal here, not at poll time. It needs nothing but
        // the beat, so folding it on the sender's ~10s cadence keeps every
        // session's working/idle clock honest whether or not a browser is
        // open — the alternative dated a session that stopped two minutes ago
        // as freshly `working` at the first poll after a gap, which the client's
        // own `document.hidden` guard turned into a routine event on refocus.
        // The DB/agent signals still fold at poll time (see `/api/live`); this
        // fold carries their last verdict forward untouched.
        const rec = heartbeats.find(hb.sessionId);
        if (rec) applyDerived(rec, liveState(rec.derived, rec.latest, null, nowMs), nowMs);
      }
      return json({ ok: true, host: resolved.host, via: resolved.via, outcome });
    }
    if (path === "/api/attention" && req.method === "POST") {
      // The OTHER live ingress: one stamp from `scripts/capture-needs-attention.sh`,
      // wired to Claude Code's `Notification` hook, which fires when the CLI
      // needs the human — a permission prompt (raised only once it has gone ~6s
      // unanswered), or a turn left idle-waiting past the CLI's configurable
      // idle timeout. NOT every `Notification`: the informational ones
      // (`agent_completed`, `auth_success`) are filtered out by the hook matcher
      // AND by the capture script, or a session whose subagent just returned
      // would go red while it was working.
      //
      // It is a separate endpoint rather than a `kind` on `/api/heartbeat`
      // because the two bodies are validated against different shapes for a
      // load-bearing reason: `parseHeartbeat`'s COUNTERS are the input to the
      // working/idle fold, and a stamp has none. Routed through `record()`, an
      // attention body would land as a beat whose counters had all VANISHED —
      // which `advanced()` reads as movement (deliberately; a torn blob must
      // not mask a real advance) and would answer a permission prompt with a
      // fabricated `working`. Same size cap, same charset validation, same
      // drain-on-reject, same 200-for-throttled discipline as its neighbour.
      const read = await readBoundedJson(req, ATTENTION_MAX_BYTES);
      if (!read.ok) return read.res;
      const stamp = parseAttention(read.value);
      if (!stamp) return json({ error: "malformed attention stamp" }, 400);
      const nowMs = Date.now();
      // A stamp marks a session the store already knows, and does no host
      // resolution of its own: the label was resolved by the heartbeat that put
      // the session there, and re-resolving here would hand an unauthenticated
      // sender a DB lookup per POST. A session that isn't beating therefore has
      // no row to mark — the live layer only shows what beats — so that answers
      // 200 with `unknown-session`, like every other non-error outcome here.
      //
      // `host` is on EVERY answer, explicitly null when there is no accepted
      // stamp to attach a label to — the same shape discipline as the
      // heartbeat's early-outcome reply above, so a client can read one field
      // rather than test for its presence.
      const rec = heartbeats.find(stamp.sessionId);
      if (!rec) return json({ ok: true, host: null, outcome: "unknown-session" });
      // A TOMBSTONED record is not on the panel and is about to be evicted, so
      // there is no row for a stamp to mark — and marking it anyway wrote a red
      // state onto a record that `entries` filters out, which then survived the
      // mirror and came back red if anything ever revived it. `gone` means gone
      // for writes too, not only for reads.
      if (isGone(rec.derived)) return json({ ok: true, host: null, outcome: "gone" });
      // TOLD-WORKING OUTRANKS THE IDLE TIMER (PR 6). `idle_prompt` is the CLI's
      // 60-second "waiting for your input" notification, and the mini's probe
      // caught it firing on a session whose backgrounded shell was still
      // running — the server painted it needs-attention, which is the exact
      // false red this feature exists to avoid. Now that the hooks TELL us the
      // session is mid-turn, that contradiction is resolvable instead of
      // guessed at. Deliberately narrow: a `permission_prompt` on a working
      // session is not a contradiction at all (the tool call that raised it IS
      // the work), so only the timer type is overridden, and only on a record
      // the hooks have armed.
      //
      // ...and only while that told `working` is still CORROBORATED. Reading the
      // raw flag made the override strictly stronger than the state machine that
      // produces it: a turn whose `Stop` was lost sits told-working for the full
      // ten-minute decay, the CLI fires its ONE `idle_prompt` at +60 s into that
      // window, and dropping it meant the session never went red at all — a
      // silent miss, on the one row the panel exists to surface. See
      // `toldWorkingCorroborated`.
      if (
        stamp.notificationType === ATTENTION_TIMER_TYPE &&
        toldWorkingCorroborated(rec.derived, nowMs)
      ) {
        return json({ ok: true, host: null, outcome: "told-working" });
      }
      // ...AND TOLD-IDLE OUTRANKS IT TOO, which is the other half of the same
      // idea and the one that decides what red MEANS on this panel.
      //
      // The timer cannot tell "I asked you a question and stopped" from "I
      // finished the work and stopped": the CLI fires it 60 s after EVERY
      // `Stop`, both cases identically. So letting it through does not buy a
      // question detector — it paints every session anyone walks away from red
      // for the full `ATTENTION_STALE_MS`, in the same colour, at the same sort
      // priority, as "Claude is blocked at a permission dialog and physically
      // cannot continue". One of those is actionable in seconds and the other
      // usually is not actionable at all, and a red that means both is a red
      // nobody reads.
      //
      // It also costs precision the rest of v2 was built to win. `Stop` dates
      // the idle exactly; the stamp then overwrites `stateSinceIso`, so a row
      // that could say "idle 13m" says "waiting 12m" instead and the real age
      // is gone.
      //
      // WHAT THIS COSTS, stated rather than discovered later. Returning here
      // skips `applyDerived`, which is the only thing that fires `notifyCommand`
      // — so on an armed session the idle timer no longer produces a push
      // either, and `finishedHintFor` does not fully cover the gap (it wants a
      // working spell of `FINISHED_HINT_MIN_WORK_MS`, so a 40-second turn that
      // ends with a question arms no hint). That is the accepted trade: the
      // timer fires after EVERY `Stop`, so keeping it meant a push after every
      // turn, and a notification that fires every time is one you turn off. If
      // the question case turns out to matter in practice, the fix is a signal
      // that can actually tell a question from a completion — not this one.
      //
      // Deliberately narrow, in the same two ways as the rule above it. Only
      // the TIMER type — a `permission_prompt`, `agent_needs_input` or an
      // elicitation dialog on an idle session is a genuine request and still
      // goes red. And only on an AUTHORITATIVE told-idle: an unarmed session
      // has no `Stop` to reason from and keeps the timer as its only signal, an
      // INFERRED idle must keep it too, and so must a STALE one — a told-idle
      // older than the trust window cannot be the verdict this timer belongs
      // to. See `toldIdleAuthoritative`.
      if (
        stamp.notificationType === ATTENTION_TIMER_TYPE &&
        toldIdleAuthoritative(rec.derived, nowMs)
      ) {
        return json({ ok: true, host: null, outcome: "told-idle" });
      }
      const prevStampMs = rec.derived?.needsAttentionAtMs ?? null;
      if (prevStampMs !== null && nowMs - prevStampMs < ATTENTION_MIN_INTERVAL_MS) {
        return json({ ok: true, host: null, outcome: "throttled" });
      }
      applyDerived(
        rec,
        liveState(rec.derived, null, null, nowMs, { atMs: nowMs, message: stamp.message }),
        nowMs,
      );
      return json({ ok: true, host: rec.host, outcome: "accepted" });
    }
    if (path === "/api/event" && req.method === "POST") {
      // THE TOLD-STATE INGRESS (live-agents v2, PR 6): one hook event from
      // `scripts/capture-hook-event.sh`, ~350 bytes, one POST per event.
      //
      // This is the endpoint that makes the panel exact. Through PR 5 the only
      // liveness signal was the status-line heartbeat, and PR 0h measured that
      // signal to be a repaint side effect — an idle session renders NOTHING —
      // so working/idle had to be inferred from counter movement and could only
      // ever be approximately right. Hook events are the CLI SAYING what
      // happened, so `Stop` means idle at the instant it says so.
      //
      // Same ingress discipline as its two neighbours (Content-Length before
      // the body, bounded and time-limited drain on reject, charset validation,
      // 200 for every non-error outcome), plus one thing they don't have: a
      // per-HOST TOKEN BUCKET instead of a per-session minimum-interval floor.
      // The floor shape is actively wrong here — it would drop the `Stop` that
      // lands milliseconds after a turn's last `PostToolUse`, and `Stop` is what
      // clears the in-tool set. The bucket sheds only a genuine flood's surplus,
      // and the events that carry transitions are exempt from shedding outright.
      const read = await readBoundedJson(req, EVENT_MAX_BYTES);
      if (!read.ok) return read.res;
      const ev = parseHookEvent(read.value);
      if (!ev) return json({ error: "malformed event" }, 400);
      // THE INTERNAL SUMMARISER, dropped before anything at all — before the
      // bucket, before the store, before the clock. A `SubagentStop` with an
      // empty `agent_type` trails almost every `Stop` by ~2 s, and letting it
      // reach `upsertFromEvent` (which is where it used to be filtered, one
      // layer too late) minted a phantom record for a session that had sent
      // nothing else and refreshed `lastEventAtMs` on the ones that had. It is
      // ignored for ALL state and counting purposes, which has to mean this
      // early to be true.
      if (isInternalSubagentStop(ev)) {
        return json({ ok: true, host: null, outcome: "ignored", transition: "ignored" });
      }
      // Server clock for everything that ages; the sender's `capturedAt` orders
      // transitions WITHIN this session and nothing else (see events.ts).
      const nowMs = Date.now();
      // ONE lookup for the whole request — it decides suppression, capacity and
      // the upsert below. It is a scan over a map the caps hold to a few hundred
      // entries, with no side effects and no DB access, which is exactly why it
      // can come first.
      const known = heartbeats.find(ev.sessionId);
      // THE REAPER'S `gone` (PR 7), which is not a hook event and does not go
      // through `upsertFromEvent` at all. Two rules the store must not be asked
      // to encode:
      //
      //   * it NEVER CREATES a record. A `Reaped` for a session this server has
      //     never heard of answers 200 and does nothing — the ordinary case
      //     after a restart, where the host's registry still lists sessions
      //     whose records died with the old process. Minting a record in order
      //     to immediately tombstone it would fill the store with rows whose
      //     only content is that they are dead.
      //   * it NEVER ARMS one. `hooksFirstSeenMs` means "the hooks told us about
      //     this session", and the panel labels an unarmed row as running on
      //     inference. A reap is this machine's own sweep talking, not the CLI,
      //     and letting it set that stamp would relabel a row's whole provenance
      //     on the way out. `lastEventAtMs` is left alone for the same reason —
      //     a tombstone ages on `goneAtMs`, not on its last event.
      if (ev.event === REAPER_EVENT) {
        if (!known) return json({ ok: true, host: null, outcome: "unknown" });
        // Exempt from shedding (see `EVENT_SHED_EXEMPT`): a shed `Reaped` still
        // answers 200, so the sweep would delete the registry entry believing it
        // landed and no later pass would have anything to retry with.
        eventBucket.take(ev.host, nowMs, true);
        const verdict = applyReap(known, ev, nowMs);
        return json({ ok: true, host: known.host, ...verdict });
      }
      // HEADLESS SUPPRESSION AHEAD OF EVERYTHING IT WOULD OTHERWISE PAY FOR. A
      // `claude -p` invocation that would CREATE a record is dropped outright
      // (95 of 127 sessions on a sampled mac pro day were headless), and a
      // dropped event must cost nothing: no bucket token, no eviction pass, and
      // above all no `reclaim` — a probe caught the capacity precheck deleting a
      // real folded-idle row on behalf of an event that was then suppressed.
      // No host resolution either, which is the only DB touch on this path.
      if (!known && ev.entrypoint === HEADLESS_ENTRYPOINT) {
        return json({ ok: true, host: null, outcome: "suppressed" });
      }
      // Rate ceiling, keyed on the RAW host — before capacity, before
      // resolution, before anything that touches the DB.
      if (!eventBucket.take(ev.host, nowMs, EVENT_SHED_EXEMPT.has(ev.event))) {
        return json({ ok: true, host: null, outcome: "shed" });
      }
      // ...then capacity, still before resolution: a novel session id must not
      // buy an unthrottled DB lookup (the `precheck` lesson, kept).
      const early = heartbeats.precheckEvent(known, nowMs);
      if (early) return json({ ok: true, host: null, outcome: early });
      const resolved = hostResolver.resolve(ev.host, ev.sessionId, nowMs);
      const { outcome, rec } = heartbeats.upsertFromEvent(ev, resolved, nowMs, known);
      if (!rec) return json({ ok: true, host: null, outcome });
      // THE EXACT AGENT FINISH (PR 8), read off the state BEFORE the fold — the
      // `SubagentStop` transition removes the agent from `agentSeen`, which is
      // the very thing this is gated on. It joins the shipped
      // notification-derived path as a SECOND writer to a greatest-wins column
      // (see `upsertAgentType`), so the two can only ever agree on the later
      // finish; nothing here replaces the transcript path, which is what an
      // unarmed host still runs on.
      //
      // AND THE ONE PATH HERE THAT DOES NOT CONSULT THE WATERMARK — deliberate,
      // and bounded on three sides. Every told-STATE transition is ordered by
      // `capturedAt` because a straggler pulse would otherwise un-say a `Stop`;
      // a finish is not a state, it is a fact about an agent that has already
      // returned, so a late-arriving one is still a TRUE one and dropping it
      // would only cost the exactness this writer exists for. What could be
      // abused is bounded elsewhere: the column is greatest-wins (a stale
      // finish loses to the later real one), `AGENT_ID_RE` bounds which ids can
      // be written at all, `agentSeen` bounds them to agents THIS session was
      // seen running, and the clock is clamped to `now + MAX_SIGNAL_SKEW_MS` so
      // no sender can pin the column with a future timestamp.
      const finish = subagentFinish(rec.derived, ev, nowMs);
      if (finish) {
        // BUFFERED, NOT WRITTEN. `upsertAgentType` behind a 60 s busy timeout on
        // the request path would let a sync-job lock stall every route — see
        // `queueAgentFinish`; the ingest tick drains this.
        queueAgentFinish({
          agentId: finish.agentId,
          agentType: finish.agentType,
          finishedAt: finish.finishedAtIso,
        });
        // CORROBORATION ONLY, and the reason the payload carries the path at
        // all: if the two ever disagree, the id we filed under is still the
        // payload's, and this line is how that becomes visible instead of
        // silently splitting one agent across two rows.
        if (finish.pathAgentId !== null && finish.pathAgentId !== finish.agentId) {
          console.warn(
            `[live] SubagentStop agent id mismatch: payload "${finish.agentId}" vs ` +
              `transcript path "${finish.pathAgentId}" — filed under the payload id.`,
          );
        }
      }
      const applied = applyHookEvent(rec.derived, ev, nowMs);
      // `stale` and `ignored` still return the record's CURRENT state unchanged,
      // so filing it is a no-op rather than a special case — but it must not
      // fire a notification, and `applyDerived` compares stamps, so an unchanged
      // state fires nothing by construction.
      applyDerived(rec, applied.next, nowMs);
      return json({ ok: true, host: resolved.host, outcome, transition: applied.outcome });
    }
    if (path === "/api/reaper" && req.method === "POST") {
      // THE SWEEP'S PASS REPORT (PR 7) — "the reaper ran", with counts.
      //
      // A separate ingress from the `gone` events on purpose, and the reason is
      // the whole point of the field: a healthy pass reaps NOTHING and therefore
      // sends no `Reaped` at all, so without a report of its own, "twelve live
      // sessions, all fine" and "the launchd job has been dead for a week" are
      // the same observation on `/api/live`. `lastReaperIso` exists to tell them
      // apart, which it can only do if a zero-reap pass still says something.
      //
      // It touches no session record, so it skips the token bucket and the
      // capacity precheck that guard the state path. It is NOT free, though, and
      // saying so is the point of this paragraph: a report now decides which
      // told-idle bound this host's records are evicted under (see
      // `reaperFresh`), so a forged one buys a day of retention for someone
      // else's machine. Both its bounds are per-host maps — `ReaperReports`' 64
      // hosts, and `HOST_RE` on the name — which is why an unaliased sender
      // cannot grow either without limit.
      const read = await readBoundedJson(req, EVENT_MAX_BYTES);
      if (!read.ok) return read.res;
      const body = read.value as Record<string, unknown> | null;
      const rawHost = typeof body?.host === "string" ? body.host.trim() : "";
      if (!HOST_RE.test(rawHost)) return json({ error: "malformed report" }, 400);
      const nowMs = Date.now();
      // ALIAS-OR-RAW, never the DB tier: there is no session to look up, so the
      // query could only ever miss, and the resolver's per-name diagnostics
      // (`unaliased`, the one-shot warning) are about sessions that appear in a
      // host group — not about a report from a name nothing else mentions. See
      // `aliasOrRaw`, which is that reasoning at the resolver.
      const resolved = hostResolver.aliasOrRaw(rawHost);
      const count = (v: unknown): number =>
        typeof v === "number" && Number.isFinite(v) ? Math.min(Math.max(0, Math.trunc(v)), 1e6) : 0;
      const exemption = body?.exemption;
      reaperReports.record(resolved.host, {
        atMs: nowMs,
        examined: count(body?.examined),
        reaped: count(body?.reaped),
        refused: body?.refused === true,
        exemption:
          exemption === "reboot" || exemption === "no-claude" ? exemption : null,
      });
      return json({ ok: true, host: resolved.host });
    }
    if (path === "/api/live" && req.method === "GET") {
      // Every session currently heartbeating, grouped by host. Read-only over
      // the in-memory store plus TWO batched queries for the whole payload
      // (activity spans, live subagents) and, per session, one indexed point
      // lookup for attribution and — for the ones that aren't folded-away
      // ghosts — one session-scoped scan for burn. Anything per-session that
      // could be batched has been: this runs every 10s per open browser.
      // The burn query is NOT a point lookup: it
      // seeks `idx_messages_session` to the session and walks all of its rows,
      // applying the timestamp range as a filter (confirmed by EXPLAIN), which
      // is why it is skipped for the long-idle majority.
      //
      // Attribution is deliberately DB-first: `project` is the same normalized
      // string every other panel groups by, taken from the session's own rows
      // rather than re-derived from the heartbeat's cwd — re-running the
      // scanner's root resolution here would mean walking a REMOTE machine's
      // synced tree on every poll, and would drift from the stored value the
      // moment the two disagreed. A session with no rows yet (brand new, or
      // ingest hasn't caught up) falls back to a bare cwd basename, marked
      // `projectPending` so the client can render it as provisional. That label
      // is display-only and is never written anywhere.
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const live = heartbeats.entries(nowMs);
      // ONE grouped query for every beating session's activity span, not one
      // per session: it feeds both the transcript-growth signal below and each
      // session's burn anchor, and this handler runs every 10s per open browser.
      const spans = store.sessionActivitySpans(live.map((r) => r.sessionId));
      // ...and ONE more for every beating session's recently-active subagents,
      // on the same budget rule. Its lower bound is the widest window any agent
      // could still read `running` or `just finished` in, taken over the LAGGIEST
      // host present — per-host precision comes back below, where each agent is
      // judged against its OWN session's host allowance. Bounding the query at
      // all is what keeps it off a session's full history and, just as
      // importantly, keeps a days-old agent from ever reaching the fold.
      const maxLagMs = live.reduce((m, r) => Math.max(m, lagFor(r.host).lagMs), 0);
      const agentsBySession = store.liveSessionAgents(
        live.map((r) => r.sessionId),
        new Date(nowMs - agentWindowMs(maxLagMs)).toISOString(),
      );
      const byHost = new Map<string, Record<string, unknown>[]>();
      // A HOST WITH A REAPER BUT NO LIVE SESSIONS IS STILL A HOST. The groups
      // below are built from live records, so a machine whose sessions have all
      // ended disappears from the payload entirely — and takes `lastReaperIso`
      // with it, which is the one field that could have said its sweep is still
      // running. That makes "this host is quiet" and "this host's reaper died
      // and its sessions were evicted" the same picture, which is the exact
      // ambiguity the report exists to remove. Seeded as EMPTY GROUPS (rather
      // than a second top-level map) so the client's host type is unchanged and
      // rendering one stays a panel decision.
      for (const hostLabel of reaperReports.hosts()) {
        if (!byHost.has(hostLabel)) byHost.set(hostLabel, []);
      }
      for (const rec of live) {
        const origin = store.sessionOrigin(rec.sessionId);
        // An EVENT-ONLY row has no blob at all, so its cwd comes from the hook
        // payload — which is the whole reason the capture script forwards one.
        // Without it a beat-less row would render a bare session id, which is
        // the least useful thing on a panel whose columns are all identity.
        const cwd = rec.latest?.cwd || rec.eventCwd || "";
        const cwdName = cwd.replace(/\/+$/, "").split("/").pop() || null;
        const span = spans.get(rec.sessionId);

        // The DB/agent half of the fold. The counter half already ran on the
        // ingest path (see `POST /api/heartbeat`), so this call passes no
        // heartbeat: it re-ages the counter window against the current instant
        // and ORs in the two signals that only exist here. Idempotent — a
        // second poll a second later returns the same verdict with the same
        // `sinceMs` — which is what makes persisting the merged record safe.
        //
        // The DB-derived signals are lag-compensated per host — a pushed
        // remote's rows are minutes old even mid-burst, so on a 90s recency
        // test they would never fire and the busiest machine in the house would
        // read idle. Hosts the config doesn't know (an unaliased sender,
        // grouped under its raw name) get the REMOTE allowance: they are more
        // likely to be a machine we sync from than this one, and the failure
        // modes are not symmetric — these signals can only ever extend
        // `working`, so an over-generous lag costs a late idle, while a
        // too-tight one calls live work dead.
        const hostLag = lagFor(rec.host);
        // This session's agents, each given a verdict against ITS host's lag
        // allowance: running, briefly-visible just-finished, or dropped. The
        // running ones are the third signal — the one that keeps a session whose
        // main loop is blocked delegating from reading idle on flat counters.
        const agents = (agentsBySession.get(rec.sessionId) ?? []).flatMap((a) => {
          const agentState = agentLiveState(
            Date.parse(a.lastActivityIso),
            a.finishedAt === null ? null : Date.parse(a.finishedAt),
            hostLag.lagMs,
            nowMs,
          );
          return agentState === null ? [] : [{ ...a, agentState }];
        });
        const runningAgentCount = agents.filter(
          (a) => a.agentState === "running",
        ).length;
        const derived = liveState(
          rec.derived,
          null,
          {
            // Main-loop rows only (see `sessionActivitySpans`): a session whose
            // only fresh rows are a subagent's has no transcript signal, and
            // reads `working` through the running-agent signal instead.
            transcriptMaxTsMs: span?.lastIso ? Date.parse(span.lastIso) || null : null,
            runningAgentCount,
            signalLagMs: hostLag.lagMs,
          },
          nowMs,
        );
        applyDerived(rec, derived, nowMs, origin);
        // The per-agent tool tails, aged out HERE rather than in the fold: the
        // map has no clearing event but `SubagentStop`, and an agent that went
        // quiet is one whose tail should stop being narrated, not one whose
        // stored entry must be rewritten on every poll.
        const agentTools = liveAgentTools(derived.agentTool, nowMs);
        // Ghosts skip the burn query entirely: it walks every row the session
        // ever wrote, and in the real corpus 4 of 6 beating sessions are
        // days-idle tabs that the panel folds away unread.
        const sessionDurationMs = rec.latest?.sessionDurationMs ?? null;
        const folded = isFoldedIdle(derived, sessionDurationMs, nowMs);
        byHost.set(rec.host, byHost.get(rec.host) ?? []);
        byHost.get(rec.host)!.push({
          sessionId: rec.sessionId,
          project: origin.project ?? cwdName,
          projectPending: origin.project === null,
          // Title precedence: the blob's own `session_name` is the live,
          // user-visible title and beats the DB's harvested first-prompt line,
          // which is a fixed opening snippet from whenever the session started.
          title:
            rec.latest?.sessionName ??
            rec.eventTitle ??
            store.sessionTitle(rec.sessionId) ??
            cwdName,
          model: rec.latest?.model ?? rec.eventModel,
          cwd: cwd || null,
          // The zmx/supacode session this row is running inside, sanitized on
          // ingress (`ZMX_SESSION_RE`). Null on an event-only row and on any
          // session not under zmx — both mean the same thing to the panel: no
          // attach link.
          zmxSession: rec.latest?.zmxSession ?? null,
          // Every counter below is BLOB-ONLY and stays null on an event-only
          // row. That is the honest rendering: the status line is where cost and
          // context live, and a session that has never rendered one has not told
          // anyone what it spent. Null says "not reported"; 0 would say "free".
          contextPct: rec.latest?.contextPct ?? null,
          contextTokens: rec.latest?.contextTokens ?? null,
          sessionCostUSD: rec.latest?.sessionCostUSD ?? null,
          sessionDurationMs,
          // NULLABLE since PR 6 — a client-type change, called out in the README
          // rather than hidden behind "additive". An event-only row has never
          // received a heartbeat, and dating one from `lastEventAtMs` would be a
          // lie about which pipe delivered it.
          lastHeartbeatIso: rec.receivedAtMs === null ? null : new Date(rec.receivedAtMs).toISOString(),
          lastHeartbeatAgeSeconds:
            rec.receivedAtMs === null ? null : Math.round((nowMs - rec.receivedAtMs) / 1000),
          // When the hooks first told us about this session ("armed since") and
          // when they last did. Held apart deliberately: a healthy all-idle host
          // emits nothing for hours, so a single "last event" field would make
          // the panel unable to tell a quiet armed host from an unarmed one.
          hooksFirstSeenIso:
            rec.hooksFirstSeenMs === null ? null : new Date(rec.hooksFirstSeenMs).toISOString(),
          lastEventIso:
            rec.lastEventAtMs === null ? null : new Date(rec.lastEventAtMs).toISOString(),
          // This row's `idle` was DECAYED, not told: every event that would have
          // ended the turn was lost. The panel says so rather than presenting a
          // guess as the CLI's word.
          inferred: derived.inferred,
          // `PreCompact` fired and nothing has closed it out — the row's
          // compaction chip, and since PR 8 the ONLY thing that raises it. The
          // 15%-context-remaining heuristic it replaced was a guess about a
          // threshold nothing here knows, on a number a session that never
          // renders a status line does not report at all.
          compactionPending: derived.compactionPending,
          // The tool tail (PR 8): what this session's main loop is on right
          // now, or was when its turn ended. Null between turns by design —
          // `UserPromptSubmit`, `Stop` and `SessionEnd` all clear it, because a
          // stale tool name reads exactly like a live one.
          toolName: derived.lastToolName,
          toolSummary: derived.lastToolSummary,
          state: derived.state,
          stateSinceIso: new Date(derived.sinceMs).toISOString(),
          // The hook's own words, sanitized and capped ("Claude needs your
          // permission to use Bash"). Present only while the row is red — it is
          // the context that makes a red dot actionable without opening the
          // terminal, and it is meaningless attached to any other state.
          attentionMessage: derived.state === "needs-attention" ? derived.attentionMessage : null,
          // "Was working for a while, then stopped" — a HINT, never a claim.
          // Nothing in the transcripts says a session finished, so this is the
          // shape of a finish (a long working spell that ended) shown for a few
          // minutes and then dropped, rather than a state of its own.
          finishedHint: hasFinishedHint(derived, nowMs),
          // Server-clock ms of the last observed counter move, and of the last
          // moment ANY signal vouched for this session. The panel folds
          // long-idle ghosts on the latter (PR 0: 4 of 6 real sessions were
          // days-idle re-renders) and renders `null` — never observed moving —
          // as indefinitely quiet rather than as an age. Payload, not
          // diagnostics.
          lastAdvancedAtMs: derived.lastAdvancedAtMs,
          lastActiveAtMs: lastActiveAtMs(derived),
          burnPerHour: folded
            ? null
            : sessionBurnPerHour(
                store,
                rec.sessionId,
                sessionDurationMs,
                span?.firstIso ?? null,
                hostLag.lagMs,
                nowMs,
              ),
          // Delegated work, from the transcripts rather than the heartbeat: the
          // status line has no idea its session spawned anything. `agentType` is
          // null only inside the seconds-wide window before the agent's first
          // assistant line is ingested, and for legacy transcripts that predate
          // `attributionAgent` and whose link half hasn't arrived either.
          agents: agents.map((a) => {
            // This agent's own tool tail, from the hook events its PARENT's
            // `session_id` delivered — aged out on read (`liveAgentTools`), so
            // an agent nothing has been heard from for half an hour narrates
            // nothing rather than narrating something half an hour stale.
            // Absent for every agent on an unarmed host, and for one whose
            // `SubagentStop` has landed: both are null, like the main loop's
            // tail between turns.
            //
            // Indexed, not `hasKey`-guarded, and safe only because
            // `liveAgentTools` returns a NULL-PROTOTYPE map: `a.agentId` comes
            // from `messages.agent_id`, which the scanner takes verbatim off a
            // transcript, so an agent named `constructor` would otherwise index
            // straight into `Object.prototype` and be served `toolName:
            // "Object"`.
            const tail = agentTools[a.agentId] ?? null;
            return {
              agentId: a.agentId,
              agentType: a.agentType,
              skill: a.skill,
              // The launching call's own label for this agent
              // ("review:correctness"), from `agent_links.description`. Null is
              // ROUTINE and renders as nothing at all: the column is
              // forward-only, and a synchronous agent has no `agent_id` to join
              // on until it returns. Typed nowhere on the way out of this
              // literal (it lands in `Record<string, unknown>[]`), so this line
              // is the one site the compiler cannot check — the store
              // round-trip test is what covers it.
              description: a.description,
              model: a.model,
              state: a.agentState,
              tokens: a.totalTokens,
              costUSD: a.costUSD,
              startedAt: a.startedAt,
              toolName: tail?.name ?? null,
              toolSummary: tail?.summary ?? null,
            };
          }),
        });
      }
      return json({
        generatedAt: nowIso,
        // How long an UNARMED row survives heartbeat silence — unchanged, and
        // still fed from `STALE_SNAPSHOT_SECONDS`, which is deliberately NOT
        // redefined for the told-idle bound: that constant also governs
        // rate-limit snapshot staleness at two unrelated sites, and widening it
        // to 90 minutes there would have quietly stopped the limits panel
        // flagging a stale snapshot.
        staleAfterSeconds: Math.round(heartbeats.staleMs / 1000),
        // The sibling: how long a row the HOOKS told us about survives with no
        // events. An interim ~90 min in PR 6; PR 7's reaper raises it to 24 h,
        // because only then is there something that can detect a gone session —
        // and only ON A HOST WHERE THE REAPER IS ACTUALLY REPORTING, which is
        // why this is the covered-host number and each host group carries the
        // bound it is really living under.
        toldIdleAfterSeconds: Math.round(heartbeats.toldIdleMs / 1000),
        // The bound a host with no fresh reaper report falls back to.
        toldIdleNoReaperSeconds: Math.round(heartbeats.toldIdleNoReaperMs / 1000),
        // Loud, structured surfacing of hosts whose raw name no `hostAliases`
        // entry covered — they are grouped separately above, so a phantom host
        // group with SESSIONS in it always has a matching line here explaining
        // it. It no longer covers every group on the panel: a host that only
        // ever posted a reaper report is seeded as an empty group below and
        // resolves through `aliasOrRaw`, which does not feed this set on
        // purpose (see its doc comment — an unauthenticated ingress must not be
        // able to crowd a bounded diagnostic with invented names). The panel
        // explains that case where it arises instead, in the empty group's own
        // body line.
        unaliasedHosts: [...hostResolver.unaliased].sort(),
        hosts: [...byHost.entries()]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([hostLabel, sessions]) => ({
            host: hostLabel,
            sessions,
            // The PR 7 sweep's last pass on this host, with its counts. Held
            // apart from the sessions for the reason the field exists: a pass
            // that reaps nothing produces no other trace anywhere, so "ran, saw
            // zero" and "has not run since Tuesday" would otherwise look
            // identical. `reaperRefused` is the >50% safety valve having fired —
            // visible rather than silent, because a refused pass means the panel
            // is knowingly showing rows the sweep believes are dead.
            ...reaperFields(hostLabel, nowMs),
            // How far behind reality this host's DB-derived figures are (burn,
            // and the transcript signal behind the dot). Non-zero even for the
            // local machine — its own ingest loop runs once a minute — so
            // `synced` is what marks a PUSHED remote, which is the only case
            // worth a caveat in the panel.
            signalLagSeconds: Math.round(lagFor(hostLabel).lagMs / 1000),
            synced: lagFor(hostLabel).remote,
            // This machine's ttyd, from `config.liveAttach` — the half of the
            // attach link the sessions cannot carry. Null (the default) means
            // no row in this group offers one.
            attachBase: attachBases.get(hostLabel) ?? null,
          })),
      });
    }
    if (path === "/metrics") {
      const now = Date.now();
      if (!rowsCache || now - rowsCache.at >= METRICS_CACHE_MS) {
        rowsCache = { rows: store.metricsRows(), at: now };
      }
      // Gauges are cheap (small snapshot-file reads + arithmetic), so read the
      // best snapshot every scrape rather than freezing it in the row cache.
      const nowSec = Math.floor(now / 1000);
      const gauges = limitsGauges(
        bestSnapshot(readSnapshotsFrom(rateLimitsDirs), nowSec),
        nowSec,
      );
      if (!transportCache || now - transportCache.at >= METRICS_CACHE_MS) {
        transportCache = {
          at: now,
          hosts: remoteRoots.flatMap((r) => {
            // A root with no host label has nothing to label the series with;
            // `rootsFromConfig` always sets one on a remote, so this is the type
            // being wider than the producer, not a case in the wild.
            if (!r.host) return [];
            const ms = newestFileMtimeMs(r.dir);
            // An empty or absent tree emits NO sample rather than a 0: a remote
            // that has never pushed has no freshness to report, and 1970 would
            // page someone.
            return ms === null ? [] : [{ host: r.host, sec: Math.floor(ms / 1000) }];
          }),
        };
      }
      const transport = transportCache.hosts;
      // Newest INGESTED message per host — end-to-end freshness, read FRESH on
      // every scrape. It carried a 60 s TTL until this PR, an explicitly-labelled
      // stopgap for a missing index; `idx_messages_host_timestamp` (store.ts
      // SCHEMA, where the plan and the measurement are) made the cache cost
      // resolution on a freshness gauge to save nothing.
      const lastMessage = store.lastMessageByHost().flatMap(({ host, iso }) => {
        // A row whose timestamp will not parse is DROPPED, not emitted: a NaN
        // sample is a parse error for the whole scrape, not one bad series.
        const ms = Date.parse(iso);
        return Number.isFinite(ms) ? [{ host, sec: Math.floor(ms / 1000) }] : [];
      });
      const ops: OpsMetricsInput = {
        ingest: {
          lastSuccessSec:
            ingestStats.lastSuccessMs === null
              ? null
              : Math.floor(ingestStats.lastSuccessMs / 1000),
          lastDurationSec:
            ingestStats.lastDurationMs === null
              ? null
              : ingestStats.lastDurationMs / 1000,
          errorsTotal: ingestStats.errors,
        },
        lastMessageByHost: lastMessage,
        remoteTransportByHost: transport,
      };
      return new Response(renderMetrics(rowsCache.rows, gauges, ops), {
        headers: {
          "content-type": "text/plain; version=0.0.4; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }
    if (path === "/api/recent") {
      // Recent usage over a rolling window, broken down by project and model.
      // `window` is minutes (default 60 = last hour; the client's shared
      // activity bar — one control, driving the overview and the project page's
      // Stats tab alike — offers 60/180/360/720/1440/10080/43200/129600/259200/
      // 525600), OR the literal string
      // `weekly` — usage since the last weekly limit reset, resolved from the
      // same snapshot the "Weekly · all models" gauge uses (falls back to a
      // trailing 7 days when no snapshot is available). An optional `project`
      // restricts the fold to a single project.
      const project = q.get("project") ?? undefined;
      const now = new Date();
      const sinceIso = resolveWindowSince(
        q.get("window"),
        now,
        rateLimitsDirs,
        weeklyWindowStartISO,
      );
      return json(store.recentByProjectModel(sinceIso, now.toISOString(), project));
    }
    if (path === "/api/delegation") {
      // Parent-model → child-model delegation breakdown over a rolling window
      // (PLAN-right-rail-charts PR 3). `window` uses the same vocabulary as
      // /api/recent (60 | 1440 | 10080 minutes, or the literal `weekly`). The
      // flat store rows are grouped into per-parent stacks here: each parent
      // carries its child slices (cost-desc, the "kept for itself" slice marked
      // `isSelf`), its own vs delegated split, and window totals. Parents are
      // sorted total-cost-desc; the UNATTRIBUTED_PARENT bucket rides along as a
      // parent so unattributable spend stays visible. The sum over every
      // parent's totals equals /api/recent's window total (same rows, different
      // grouping) — the reconciliation invariant.
      const now = new Date();
      const sinceIso = resolveWindowSince(
        q.get("window"),
        now,
        rateLimitsDirs,
        weeklyWindowStartISO,
      );
      const rows = store.delegationByModel(sinceIso, now.toISOString());

      interface Child {
        childModel: string;
        costUSD: number;
        totalTokens: number;
        messages: number;
        isSelf: boolean;
      }
      interface Parent {
        parentModel: string;
        unattributed: boolean;
        totalCostUSD: number;
        totalTokens: number;
        ownCostUSD: number;
        ownTokens: number;
        delegatedCostUSD: number;
        delegatedTokens: number;
        children: Child[];
      }
      const byParent = new Map<string, Parent>();
      for (const r of rows) {
        let p = byParent.get(r.parentModel);
        if (!p) {
          byParent.set(
            r.parentModel,
            (p = {
              parentModel: r.parentModel,
              unattributed: r.parentModel === UNATTRIBUTED_PARENT,
              totalCostUSD: 0,
              totalTokens: 0,
              ownCostUSD: 0,
              ownTokens: 0,
              delegatedCostUSD: 0,
              delegatedTokens: 0,
              children: [],
            }),
          );
        }
        // "Kept for itself" is only the parent's own main-loop spend, which the
        // store flags with `r.isSelf` — NOT `childModel === parentModel`, since a
        // same-model subagent (opus main → opus subagent) also has that equality
        // yet is real delegation and must land under `children`. The unattributed
        // bucket has no "own" concept (each child is a raw model), so it never
        // counts toward ownCostUSD.
        const isSelf = !p.unattributed && r.isSelf;
        p.children.push({
          childModel: r.childModel,
          costUSD: r.costUSD,
          totalTokens: r.totalTokens,
          messages: r.messages,
          isSelf,
        });
        p.totalCostUSD += r.costUSD;
        p.totalTokens += r.totalTokens;
        if (isSelf) {
          p.ownCostUSD += r.costUSD;
          p.ownTokens += r.totalTokens;
        } else {
          p.delegatedCostUSD += r.costUSD;
          p.delegatedTokens += r.totalTokens;
        }
      }
      const parents = [...byParent.values()]
        .map((p) => ({
          ...p,
          // Self slice first (so the stacked bar leads with "kept for itself"),
          // then children cost-desc.
          children: p.children.sort(
            (a, b) =>
              Number(b.isSelf) - Number(a.isSelf) ||
              b.costUSD - a.costUSD ||
              b.totalTokens - a.totalTokens,
          ),
        }))
        // Real parents cost-desc; the unattributed bucket always sinks last so
        // it reads as a footnote, not a peer.
        .sort(
          (a, b) =>
            Number(a.unattributed) - Number(b.unattributed) ||
            b.totalCostUSD - a.totalCostUSD ||
            b.totalTokens - a.totalTokens,
        );
      return json({
        window: resolveWindowLabel(q.get("window")),
        generatedAt: now.toISOString(),
        parents,
      });
    }
    if (path === "/api/recent-series") {
      // By-model time series for the stacked chart (PLAN-right-rail-charts
      // PR 1). `window` speaks the same vocabulary as /api/recent and
      // /api/delegation: minutes (60 | 180 | 360 | 720 | 1440 | 10080 | 43200
      // | 129600 | 259200 | 525600) or the literal `weekly` — usage since the
      // last weekly limit reset. The bucket size is server-chosen from the
      // RESOLVED span by `seriesBucketMinutes` (shared with /api/concurrency)
      // so each toggle lands on a readable column count. Full-screen (see
      // `addExpandToggle` in webclient.ts) reuses this SAME bucket size — it
      // just gives the existing columns more room, not more of them.
      // `generatedAt`, `sinceIso`, and the window/bucket sizes ride along so
      // the client can shade the trailing "still filling in" region and
      // detect a partial first bucket.
      const now = new Date();
      const sinceIso = resolveWindowSince(
        q.get("window"),
        now,
        rateLimitsDirs,
        weeklyWindowStartISO,
      );
      const windowMinutes = Math.round(
        (now.getTime() - Date.parse(sinceIso)) / 60_000,
      );
      const bucketMinutes = seriesBucketMinutes(windowMinutes);
      // An optional `project` scopes the whole series to one project, like
      // /api/recent's — that is what the project drill-down asks for.
      const series = store.recentByModelBuckets(
        sinceIso,
        now.toISOString(),
        bucketMinutes,
        q.get("project") ?? undefined,
      );
      return json({
        ...series,
        window: resolveWindowLabel(q.get("window")),
        windowMinutes,
        sinceIso,
        generatedAt: now.toISOString(),
      });
    }
    if (path === "/api/concurrency") {
      // How many agents were working AT ONCE over time (PLAN-right-rail-charts
      // PR 5), derived entirely from `messages` timestamps — no new collection,
      // so it backfills over the whole corpus. `window` speaks the same
      // vocabulary as /api/recent, /api/delegation and /api/recent-series, and
      // the bucket ladder is literally the same function, so this chart's
      // columns line up with the by-model chart's.
      //
      // Two steps, both in the pure `concurrency.ts` module: rows → per-actor
      // working SPANS (closing a span on a quiet gap over ACTIVITY_GAP_MS —
      // see that constant for why 5 minutes), then a sweep of those spans into
      // the bucket grid. An actor is a session's main loop or one subagent, and
      // both are reported: the stack's total is the honest "agents at once", and
      // the split says how much of it was delegated work.
      //
      // Rows are read from `sinceIso − ACTIVITY_GAP_MS`, not `sinceIso`: a span
      // straddling the left edge must be JOINED across it, or the first row
      // inside the window would always open a fresh span and the leftmost
      // columns would tell a slightly different story than the same window
      // fetched a minute earlier. The extra rows only affect span boundaries —
      // the grid still starts at `sinceIso`, and the sweep clips to it.
      const now = new Date();
      const sinceIso = resolveWindowSince(
        q.get("window"),
        now,
        rateLimitsDirs,
        weeklyWindowStartISO,
      );
      const sinceMs = Date.parse(sinceIso);
      const nowIso = now.toISOString();
      const windowMinutes = Math.round((now.getTime() - sinceMs) / 60_000);
      const bucketMinutes = seriesBucketMinutes(windowMinutes);
      const rows: ActivityRow[] = store
        .activityRows(new Date(sinceMs - ACTIVITY_GAP_MS).toISOString(), nowIso)
        .map((r) => ({
          actor: r.actor,
          isAgent: r.isAgent === 1,
          tsMs: Date.parse(r.timestamp),
        }));
      const spans = activitySpans(rows);
      const buckets = concurrencyBuckets(
        spans,
        sinceMs,
        now.getTime(),
        bucketMinutes * 60_000,
      );
      // Window headline: the highest concurrency any single bucket saw, and
      // where. Taken from the buckets (not a second sweep) so the number on the
      // stat tile is always a bar the chart actually draws.
      let spanCount = 0;
      for (const s of spans) if (s.endMs >= sinceMs) spanCount++;
      let peak = 0;
      let peakAtIso: string | null = null;
      for (const b of buckets) {
        if (b.peak > peak) {
          peak = b.peak;
          peakAtIso = new Date(b.startMs).toISOString();
        }
      }
      return json({
        window: resolveWindowLabel(q.get("window")),
        windowMinutes,
        sinceIso,
        generatedAt: nowIso,
        bucketMinutes,
        gapMinutes: ACTIVITY_GAP_MS / 60_000,
        peak,
        peakAtIso,
        // Spans that INTERSECT the window, so the count matches what the chart
        // can show (a span joined across the left edge counts once). Counted in
        // place rather than via `.filter().length`, which would allocate a
        // 30k-element array on every request just to read its size.
        spans: spanCount,
        buckets: buckets.map((b) => ({
          start: new Date(b.startMs).toISOString(),
          peak: b.peak,
          peakMain: b.peakMain,
          peakAgents: b.peakAgents,
          active: b.active,
          activeMain: b.activeMain,
          activeAgents: b.activeAgents,
        })),
      });
    }

    return json({ error: "not found" }, 404);
  };

  const server = Bun.serve({
    port,
    hostname: host,
    fetch: (req) =>
      handle(req).catch(
        (err) => json({ error: String(err?.message ?? err) }, 500),
      ),
  });

  // Startup + recurring incremental ingest.
  //
  // It also drains the exact-agent-finish queue, which is why the timer is no
  // longer conditional on there being roots to scan: `POST /api/event` buffers
  // its only DB write for this loop (see `queueAgentFinish`), and a dashboard
  // configured with no local roots — a pure remote receiver — still takes hook
  // events and still owes those finishes a writer.
  let timer: ReturnType<typeof setInterval> | undefined;
  const tick = () => {
    if (roots.length) {
      const startedMs = Date.now();
      try {
        const added = runIngest(store, roots);
        // Recorded BEFORE the callback: `onIngest` is the caller's logging, and
        // how long that takes is not how long the ingest took.
        ingestStats.lastDurationMs = Date.now() - startedMs;
        ingestStats.lastSuccessMs = Date.now();
        opts.onIngest?.(added);
      } catch (err) {
        // The counter, not the timestamp: a failed tick must leave
        // `last_success` where the last GOOD tick put it, which is the whole
        // point of an alert on its age.
        ingestStats.errors++;
        console.error("ingest failed:", err);
      }
    }
    // After the ingest, not before: the scan is the other writer to
    // `agent_types`, and letting it go first means the greatest-wins column
    // resolves against rows that are already current.
    flushAgentFinishes();
  };
  tick();
  if (intervalMinutes > 0) {
    timer = setInterval(tick, intervalMinutes * 60_000);
  } else {
    // `--interval 0` is documented as "ingest once, no loop" — and it means the
    // INGEST loop, which is the expensive thing a human turns off. It cannot
    // also mean "and never write a buffered agent finish again": the ingress
    // keeps taking `SubagentStop`s, the queue keeps filling, and every one of
    // them would sit there until shutdown (and past `FINISH_QUEUE_MAX`, be
    // dropped un-drained). So the drain keeps its own minimal timer here — no
    // scan, no roots, just the flush the request path is not allowed to do.
    timer = setInterval(flushAgentFinishes, FINISH_DRAIN_INTERVAL_MS);
    timer.unref?.();
  }

  // THE IN-PROCESS REAPER SWEEP (PR 7), on the dashboard host only.
  //
  // Same algorithm as `scripts/reap-sessions.sh`, minus the HTTP hop: it reads
  // the local registry directly and applies each `gone` to the record in memory,
  // through the SAME `applyHookEvent` transition the wire path uses, so an
  // in-process reap and a remote one cannot diverge in what `gone` means.
  //
  // `unref()` so this timer alone never holds the process open — the reaper is a
  // background sweep, not a reason for `serve` to keep running.
  const reaperDir = opts.sessionRegistryDir ?? null;
  const reaperIntervalMs = opts.reaperIntervalMs ?? REAPER_INTERVAL_MS;
  let reaperTimer: ReturnType<typeof setInterval> | undefined;
  if (reaperDir && reaperIntervalMs > 0) {
    const localRawHost = shortHostname();
    const sweep = async () => {
      const nowMs = Date.now();
      const report = await runReaperPass({
        dir: reaperDir,
        nowMs,
        reap: (sessionId) => {
          const rec = heartbeats.find(sessionId);
          // An unknown session is a SUCCESSFUL reap from the sweep's point of
          // view — exactly as the wire path's 200/no-op is — so its registry
          // entry is deleted rather than retried forever. The record may have
          // aged out, or died with a previous server process; either way there
          // is nothing left to tell.
          if (!rec) return true;
          // THE SAME GUARD THE WIRE PATH GETS, deliberately: host match,
          // repeat-reap no-op, per-host cap. An in-process sweep is not more
          // trustworthy than a remote one — it reads the same registry with the
          // same probes — and a bound that only one of the two doors enforces is
          // not a bound. It also returns the same delete-or-retry answer, so a
          // refused reap keeps its registry entry here too.
          const verdict = applyReap(
            rec,
            makeReaperEvent(rec.rawHost || localRawHost, sessionId, nowMs),
            nowMs,
          );
          return verdict.transition === "applied" || verdict.transition === "tombstoned";
        },
      });
      reaperReports.record(hostResolver.aliasOrRaw(localRawHost).host, report);
    };
    // NOT ON STARTUP, and the push-only host's launchd job (RunAtLoad in
    // deploy/com.rune.claude-usage-reap.plist) deliberately IS — the two
    // policies differ because the two hosts start from different states, which
    // is worth stating in both places:
    //
    //   * this process has just LOADED THE MIRROR. Its store is a snapshot of
    //     what was live before the restart and the registry is at its most stale
    //     (every entry predates it), so the first pass is the one most likely to
    //     be judging fresh rows on old facts. One interval of patience costs a
    //     dead row 60 s and removes that whole class.
    //   * the launchd job holds no state at all between passes, so it has
    //     nothing to be wrong about — and RunAtLoad is what makes the first
    //     post-reboot sweep prompt, which is the pass with the most to do (the
    //     entire stale-boot cohort).
    //
    // Both machines therefore reap a genuinely dead session within one interval;
    // only the very first pass after a start differs.
    reaperTimer = setInterval(() => {
      sweep().catch((err) => console.error("reaper sweep failed:", err));
    }, reaperIntervalMs);
    reaperTimer.unref?.();
  }

  return {
    server,
    port: server.port ?? port,
    url: `http://${host}:${server.port ?? port}`,
    flushAgentFinishes,
    stop() {
      if (timer) clearInterval(timer);
      if (reaperTimer) clearInterval(reaperTimer);
      // The same argument as the forced mirror below: an orderly restart is
      // exactly when a buffered write should be paid, not dropped.
      flushAgentFinishes();
      // Force the mirror out on the way down: an orderly restart is exactly the
      // case the mirror exists for, and the normal write throttle would
      // otherwise drop the last ~15s of heartbeats on the floor.
      heartbeats.mirror(Date.now(), true);
      server.stop(true);
    },
  };
}

// Single self-contained page. Inline CSS, dark-friendly; the JS is served from
// /app.js (bundled from webclient.ts). No CDN, no external assets.
const INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Claude Usage</title>
<link rel="icon" href="data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 100%22><text y=%22.9em%22 font-size=%2290%22>📊</text></svg>" />
<style>
  :root {
    color-scheme: dark light;
    --bg: #0e1116; --panel: #171b22; --panel2: #1e242d; --border: #2a323d;
    --fg: #e6edf3; --muted: #8b949e; --accent: #4c9aff; --accent2: #7ee787;
    --warn: #f0a35e; --danger: #f85149;
    --warn-bg: #3a2a12; --warn-fg: #ffcf99;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #ffffff; --panel: #f6f8fa; --panel2: #eaeef2; --border: #d0d7de;
      --fg: #1f2328; --muted: #656d76; --accent: #0969da; --accent2: #1a7f37;
      --warn: #9a6700; --danger: #cf222e;
      --warn-bg: #fff8c5; --warn-fg: #7d4e00;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; background: var(--bg); color: var(--fg);
    font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  a { color: var(--accent); text-decoration: none; }
  header {
    display: flex; align-items: center; justify-content: space-between;
    gap: 12px 24px; flex-wrap: wrap; padding: 12px 24px;
    border-bottom: 1px solid var(--border); background: var(--panel);
  }
  h1 { font-size: 16px; margin: 0; font-weight: 650; }
  .sub { color: var(--muted); font-size: 12px; }
  /* Groups the totals and refresh dot as one unit against the header's right
     edge, with the window toggle as its own child in between title and totals
     — header's space-between then puts the toggle at the midpoint and this
     group flush against the true right edge. */
  .header-right { display: flex; align-items: center; gap: 20px; flex-wrap: wrap; }
  .hstats { display: flex; gap: 28px; font-variant-numeric: tabular-nums; }
  .hstat .label { color: var(--muted); font-size: 10px; text-transform: uppercase;
    letter-spacing: .06em; }
  .hstat .val { font-size: 16px; font-weight: 650; }
  .hstat.dim .val { color: var(--muted); }
  main { padding: 16px 24px 48px; }
  .cards { display: flex; flex-wrap: wrap; gap: 12px; margin: 16px 0 8px; }
  .card {
    background: var(--panel); border: 1px solid var(--border);
    border-radius: 10px; padding: 12px 16px; min-width: 150px; flex: 1;
  }
  .card .label { color: var(--muted); font-size: 11px; text-transform: uppercase;
    letter-spacing: .04em; }
  .card .big { font-size: 22px; font-weight: 650; margin-top: 4px; }
  .card .small { color: var(--muted); font-size: 12px; margin-top: 2px; }
  .warn {
    background: var(--warn-bg); border: 1px solid var(--warn); color: var(--warn-fg);
    border-radius: 8px; padding: 10px 14px; margin: 12px 0; font-size: 13px;
  }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
  th { color: var(--muted); font-size: 11px; text-transform: uppercase;
    letter-spacing: .04em; cursor: pointer; user-select: none; white-space: nowrap; }
  th.num, td.num { text-align: right; font-variant-numeric: tabular-nums; }
  th .arrow { opacity: .5; font-size: 9px; }
  tbody tr { cursor: pointer; }
  tbody tr:hover { background: var(--panel2); }
  .muted { color: var(--muted); }
  .pill { display: inline-block; background: var(--panel2); border: 1px solid var(--border);
    border-radius: 999px; padding: 1px 8px; font-size: 11px; color: var(--muted); }
  .back { display: inline-block; margin-bottom: 8px; cursor: pointer; }
  .panel { background: var(--panel); border: 1px solid var(--border);
    border-radius: 10px; padding: 16px; margin: 16px 0; }
  /* The stats-fold summary is a panel heading that happens not to live inside a
     .panel (see details.stats-fold below), so it rides along here rather than
     re-typing the same five declarations. */
  .panel h2, details.stats-fold > summary h2 { font-size: 13px; margin: 0 0 12px;
    color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
  /* Full-screen toggle for the four window-driven panels (by-model chart,
     Recent usage, Delegation, Agents working at once) — see addExpandToggle()
     in webclient.ts. The
     button lives in each panel's flex head (space-between already pushes it
     to the right); expanding just repositions the panel itself over a
     backdrop, no separate modal markup. */
  .expand-btn { background: var(--panel2); border: 1px solid var(--border);
    color: var(--muted); border-radius: 6px; padding: 3px 8px; font-size: 11px;
    cursor: pointer; white-space: nowrap; }
  /* :hover lives in the shared small-button rule further down (with .show-more
     and .copy-btn) — all three lit the same two properties. */
  .panel-expanded { position: fixed; inset: 16px; z-index: 100; overflow: auto;
    box-shadow: 0 20px 60px rgba(0, 0, 0, .5); }
  .panel-backdrop { position: fixed; inset: 0; background: rgba(0, 0, 0, .5); z-index: 99; }
  /* Collapsible sections with a hand-drawn twisty (the native marker can't be
     styled consistently): the calibration-history panels (a <details> reusing
     .panel) and the session page's Session stats fold, which wears the same
     twisty and heading but no panel box. Shared here; what stats-fold does
     DIFFERENTLY is the short block further down. */
  details.panel > summary,
  details.stats-fold > summary { cursor: pointer; display: flex; align-items: baseline;
    gap: 10px; list-style: none; }
  details.panel > summary::-webkit-details-marker,
  details.stats-fold > summary::-webkit-details-marker { display: none; }
  details.panel > summary::before,
  details.stats-fold > summary::before { content: "▸"; color: var(--muted);
    font-size: 13px; line-height: 1; }
  details.panel[open] > summary::before,
  details.stats-fold[open] > summary::before { content: "▾"; }
  details.panel > summary h2,
  details.stats-fold > summary h2 { margin: 0; }
  details.panel > summary .muted,
  details.stats-fold > summary .muted { font-size: 12px; }
  details.panel[open] > summary { margin-bottom: 12px; }
  details.panel > summary:hover h2,
  details.stats-fold > summary:hover h2 { color: var(--fg); }
  /* Session stats: the reference panels at the foot of the session page (model
     split, hourly cost, tools, agent/skill/MCP usage) folded behind one heading.
     The reasoning lives with the code that builds it — see the block comment
     above the Session stats fold in renderSessionDetail (src/webclient.ts).
     Layout-wise all that means here: no panel box of its own (its children are
     already .panel boxes) and no horizontal padding, so a chart inside the fold
     is laid out at exactly the width it would have had unfolded (chartWidth). */
  details.stats-fold { margin: 16px 0; }
  /* A rule line and some air stand in for the box it does not draw. */
  details.stats-fold > summary { padding: 10px 0; border-top: 1px solid var(--border); }
  /* The first panel already carries .panel's 16px top margin; halve the gap so
     the heading reads as attached to what it opened. Matched by POSITION, not by
     element type — the panel right after the summary is the one that means. */
  details.stats-fold > summary + .panel { margin-top: 8px; }
  /* Session Prompts panel: one collapsible row per typed prompt. Deliberately
     NOT details.panel — that class paints full panel chrome (background,
     border, padding, margin), which would nest a panel box per prompt inside
     the Prompts panel. This is a bare divider row inside the existing panel. */
  details.prompt-row { border-top: 1px solid var(--border); padding: 7px 0; }
  details.prompt-row:first-of-type { border-top: none; padding-top: 0; }
  details.prompt-row > summary { cursor: pointer; display: flex; align-items: baseline;
    gap: 8px; list-style: none; }
  details.prompt-row > summary::-webkit-details-marker { display: none; }
  details.prompt-row > summary::before { content: "▸"; color: var(--muted);
    font-size: 11px; line-height: 1.4; }
  details.prompt-row[open] > summary::before { content: "▾"; }
  details.prompt-row > summary:hover .prompt-preview { color: var(--accent); }
  .prompt-time { color: var(--muted); font-size: 11px; white-space: nowrap;
    font-variant-numeric: tabular-nums; flex-shrink: 0; }
  /* min-width:0 is what makes the ellipsis work at all: a flex item's default
     min-width:auto refuses to shrink below its content, so a nowrap preview
     would overflow the panel and give the whole page a horizontal scrollbar
     instead of being cut with "…". */
  .prompt-preview { color: var(--fg); flex: 1; min-width: 0; overflow: hidden;
    white-space: nowrap; text-overflow: ellipsis; }
  /* The one place the raw prompt shows in full: newlines preserved, mono, and
     scrollable so a 100k-char paste can't own the page. */
  .prompt-body { white-space: pre-wrap; overflow-wrap: anywhere;
    font: 12px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    background: var(--panel2); border: 1px solid var(--border); border-radius: 8px;
    padding: 10px 12px; margin: 6px 0 0 18px; max-height: 60vh; overflow: auto; }
  .prompt-cut { font-size: 11px; margin: 4px 0 0 18px; }
  /* The model's reply. Same box as .prompt-body so long answers stay
     scrollable, plus an accent bar down the left so the eye can tell at a
     glance which half of the row is the question and which is the answer. */
  .prompt-reply-label { font-size: 10px; letter-spacing: .08em;
    text-transform: uppercase; margin: 8px 0 0 18px; }
  .prompt-reply { border-left: 3px solid var(--accent); margin-top: 3px;
    max-height: 40vh; }
  /* Right-aligned per-prompt cost chip. flex-shrink:0 keeps it whole — the
     .prompt-preview next to it is the flex item that gives way (min-width:0). */
  .prompt-cost { color: var(--fg); font-size: 11px; white-space: nowrap;
    font-variant-numeric: tabular-nums; flex-shrink: 0; margin-left: auto; }
  /* The main/agents breakdown, shown only when the row is expanded. Indented to
     the .prompt-body column so it reads as part of the opened row. */
  .prompt-cost-split { font-size: 11px; margin: 4px 0 0 18px; }
  /* The pre-first-prompt row has no twisty and no <summary>, so it lays its own
     children out with the same flex rules the summary line uses. The rules
     above are all qualified by a details. prefix, so it inherits no row chrome
     and restates its own padding. */
  .prompt-row.prompt-pre { display: flex; align-items: baseline; gap: 8px;
    padding: 0 0 7px 0; }
  /* The :first-of-type rule above drops the divider on the first details
     sibling, and :first-of-type counts types separately — so it still fires
     when this row precedes it. Put the divider back, or the rows run together. */
  .prompt-pre + details.prompt-row { border-top: 1px solid var(--border);
    padding-top: 7px; }
  /* .muted is declared far above, so a bare class="prompt-cost muted" loses the
     specificity tie to .prompt-cost's own color. Restate both secondary cases
     AFTER the base rules: the "—" placeholder chip, and the synthetic
     before-first-prompt row's preview text. */
  .prompt-cost.muted { color: var(--muted); }
  .prompt-pre .prompt-preview { color: var(--muted); }
  /* Session H1. A SHORT headline now — Claude Code's own ai-title, or the first
     line of the opening prompt — with the prompt itself demoted to the card
     below, so it no longer needs the three-line clamp and click-to-expand the
     full-first-prompt H1 had. overflow-wrap because an ai-title is short but a
     prompt's first line can be one unbroken path or URL. */
  h1.session-headline { font-size: 20px; line-height: 1.3; margin: 4px 0 0;
    letter-spacing: -.01em; overflow-wrap: anywhere; }
  /* "from first prompt": which of the two the headline is. Baseline-aligned
     rather than inline so a wrapped headline doesn't drag it out of line. */
  h1.session-headline .pill { margin-left: 8px; vertical-align: middle;
    font-weight: 400; letter-spacing: 0; }
  /* The opening prompt, demoted out of the H1 into its own bordered card: three
     mono lines by default, the whole thing on Show all. Same read as a Prompts
     row — which is exactly why the panel below leaves its first row COLLAPSED
     while this card is on screen (see renderPromptsPanel). */
  .opening { background: var(--panel); border: 1px solid var(--border);
    border-radius: 10px; padding: 10px 14px; margin: 12px 0 0; }
  .opening-head { display: flex; align-items: baseline; justify-content: space-between;
    gap: 10px; margin-bottom: 6px; }
  .opening-label { color: var(--muted); font-size: 10px; letter-spacing: .07em;
    text-transform: uppercase; }
  .opening-body { white-space: pre-wrap; overflow-wrap: anywhere; color: var(--fg);
    font: 12px/1.6 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .opening-body.clamped { display: -webkit-box; -webkit-box-orient: vertical;
    -webkit-line-clamp: 3; line-clamp: 3; overflow: hidden; }
  /* Unclamped, a 100k-char paste would own the page — scroll it inside the card,
     the same bound .prompt-body uses. */
  .opening-body:not(.clamped) { max-height: 60vh; overflow: auto; }
  .opening-foot { margin-top: 6px; display: flex; gap: 10px; align-items: baseline; }
  /* The chip sits in .opening-head's own flex row, where the .prompt-row rule's
     margin-left:auto is redundant — space-between already places it. */
  .opening-head .prompt-cost { margin-left: 0; }
  svg text { fill: var(--muted); font-size: 10px; }
  .bar { fill: var(--accent); }
  .bar:hover { fill: var(--accent2); }
  .gridline { stroke: var(--border); stroke-width: 1; }
  /* Session-waterfall (PR 4): gutter labels in the foreground color for
     readability, cost labels muted, the main-loop row bolder than subagents. */
  .tl-label { fill: var(--fg); }
  .tl-main { font-weight: 650; }
  .tl-cost { fill: var(--muted); }
  /* Drill-down v2 PR 4 — the gutter reads "gp · opus-5 · med": the abbreviated
     agent type is the row's identity and keeps the foreground ink above, and
     everything after it sits in one muted <tspan> so the eye can run down the
     column of types without the models competing for it. */
  .tl-dim { fill: var(--muted); }
  /* …but a hovered, in-window or selected row is lit WHOLE: the tspan's own fill
     would otherwise beat the parent's, leaving half a highlighted label muted.
     Two different mechanisms decide between the three, and NOT source order
     alone:
       - hover is (0,3,1) because :hover counts as a class, so it outranks the
         other two (0,2,1) rules however they are ordered. That is the behaviour
         we want — the row under the pointer answers the pointer, even when it is
         also the open row — and it is not something the ordering could achieve.
       - between the two equal ones, the later .tl-selected wins, so a bar that
         is both open and inside the selected prompt's window reads as OPEN. That
         is the same precedence rect.tl-selected.tl-in-prompt states below, where
         the rects need an explicit rule to say it. */
  text.tl-click:hover .tl-dim { fill: var(--accent); opacity: .75; }
  text.tl-in-prompt .tl-dim { fill: var(--accent); opacity: .6; }
  text.tl-selected .tl-dim { fill: var(--accent); opacity: .75; }
  /* The task snippet trailing each subagent's cost: dimmer than the cost, and
     never a pointer target — the bar and gutter label are the row's controls,
     and a third hit area with different hover behaviour reads as a bug. */
  .tl-task { fill: var(--muted); opacity: .72; pointer-events: none; }
  .tl-track { stroke: var(--border); stroke-width: 1; opacity: .4; }
  /* A subagent bar/label is a control: it opens that agent's prompt + report. */
  .tl-click { cursor: pointer; }
  rect.tl-click:hover { stroke: var(--fg); stroke-width: 1; }
  text.tl-click:hover { fill: var(--accent); }
  .tl-click:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  /* The selected bar keeps a visible ring while its panel is open. */
  rect.tl-selected { stroke: var(--accent); stroke-width: 2; }
  text.tl-selected { fill: var(--accent); font-weight: 650; }
  /* Timeline ↔ prompts linking: the band is the clicked prompt's cost window,
     drawn under the bars (document order in the SVG), and the agent bars
     launched inside that window get a dimmer ring than the .tl-selected one —
     "in this prompt's window" must not be mistaken for "this is the open bar".
     Everything here tints the theme's own --accent (opacity on the SVG,
     color-mix on the HTML rows), so both themes work off one declaration. */
  .tl-band { fill: var(--accent); opacity: .1; pointer-events: none; }
  rect.tl-in-prompt { stroke: var(--accent); stroke-width: 1.5; stroke-opacity: .65; }
  text.tl-in-prompt { fill: var(--accent); }
  /* …and the ring of the OPEN bar still wins where a bar is both. */
  rect.tl-selected.tl-in-prompt { stroke-width: 2; stroke-opacity: 1; }
  /* The timeline's head line ("29 agents · all general-purpose · all medium
     effort") and its effort toggle, in the panel head's own flex row —
     .panel-head's space-between already pushes this pair to the right.
     The gap below the head has to be restored here: the .panel-head h2 rule
     further down zeroes the 12px .panel h2 bottom margin (equal specificity,
     later in this sheet), and the chart follows with no margin of its own. */
  .tl-head { margin-bottom: 12px; }
  .tl-head-right { display: flex; gap: 8px; align-items: baseline; }
  .tl-summary { color: var(--muted); font-size: 12px; }
  .tl-effort-toggle { background: none; border: 1px solid var(--border);
    color: var(--muted); border-radius: 6px; padding: 1px 6px; font: inherit;
    font-size: 11px; cursor: pointer; white-space: nowrap; }
  /* Legend under the chart, drawn ONLY when the session mixes agent types (a
     single-type session gets the statement once in the head instead). */
  .tl-legend { color: var(--muted); font-size: 11px; margin-top: 6px; }
  /* The prompt row's "band this window" toggle: a quiet glyph in the summary,
     lit while it owns the band. */
  .prompt-locate { background: none; border: none; color: var(--muted); padding: 0 2px;
    font: inherit; font-size: 11px; line-height: 1; cursor: pointer; flex-shrink: 0; }
  .prompt-locate:hover { color: var(--accent); }
  .prompt-locate[aria-pressed="true"] { color: var(--accent); }
  .prompt-row.prompt-located { background: color-mix(in srgb, var(--accent) 8%, transparent); }
  /* Bar → prompt: a one-shot flash on the owning row, so it is already marked
     when the user scrolls down to it (the page does NOT scroll for this — see
     applyAgent). Motion-free fallback: the row still gets the tint below. */
  .prompt-row.prompt-flash { animation: prompt-flash 1.2s ease-out 1; }
  @keyframes prompt-flash {
    from { background: color-mix(in srgb, var(--accent) 28%, transparent); }
    to { background: transparent; }
  }
  @media (prefers-reduced-motion: reduce) {
    .prompt-row.prompt-flash { animation: none;
      background: color-mix(in srgb, var(--accent) 12%, transparent); }
    /* The live panel's breathing dots used to be cancelled here too, and never
       were: the rules that start them sit LATER in this same sheet at equal
       specificity, so they won every time. The override now lives directly
       below them — see the end of the live-panel block. */
  }
  /* Clicked-subagent detail panel, directly under the waterfall inside the same
     panel — a divider row, not nested panel chrome (same call as .prompt-row). */
  .agent-detail { border-top: 1px solid var(--border); margin-top: 10px; padding-top: 10px; }
  .agent-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
  .agent-type { color: var(--fg); font-weight: 650; }
  .agent-tools { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
  .agent-block { margin-top: 8px; }
  .agent-block-label { color: var(--muted); font-size: 11px; text-transform: uppercase;
    letter-spacing: .04em; margin-bottom: 3px; }
  /* How much of a clamped block is still hidden, in its caption — "show more"
     alone doesn't say whether that is two lines or forty. Lower case against
     the upper-case label it sits beside. */
  .agent-block-more { text-transform: none; letter-spacing: 0; opacity: .8; }
  .agent-block-more::before { content: " · "; }
  /* The .prompt-body inside a detail block already has its own left margin for
     the prompt-row twisty; there is no twisty here, so drop it. */
  .agent-block .prompt-body { margin-left: 0; }
  /* Same story for the "N more chars" note: its 18px indent is the prompt-row
     twisty's, and there is no twisty in this panel. */
  .agent-detail .prompt-cut { margin-left: 0; }
  .show-more { background: none; border: 1px solid var(--border); color: var(--muted);
    border-radius: 6px; padding: 2px 9px; font: inherit; font-size: 11px; cursor: pointer;
    margin-top: 6px; }
  /* Session id + resume-command copy button in the drill-down meta line. */
  .session-id { font: 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .copy-btn { background: none; border: 1px solid var(--border); color: var(--muted);
    border-radius: 6px; padding: 1px 6px; margin-left: 6px; font: inherit; font-size: 11px;
    cursor: pointer; vertical-align: baseline; }
  /* One hover treatment for every small outline button. Must stay ABOVE
     .copy-btn.copied: equal specificity, so source order decides whether
     hovering a just-copied button drops it back out of the accent colour. */
  .expand-btn:hover, .show-more:hover, .copy-btn:hover, .tl-effort-toggle:hover {
    color: var(--fg); border-color: var(--accent); }
  .copy-btn.copied { color: var(--accent); border-color: var(--accent); }
  .split-row { display: flex; align-items: center; gap: 10px; margin: 6px 0; }
  .split-bar { height: 10px; border-radius: 3px; background: var(--accent); }
  .loading { color: var(--muted); padding: 24px 0; }
  .tabs { display: flex; gap: 2px; margin: 20px 0 0; background: var(--panel);
    border: 1px solid var(--border); border-radius: 8px; padding: 3px;
    width: fit-content; }
  .tab { padding: 5px 14px; cursor: pointer; color: var(--muted);
    border-radius: 6px; font-size: 13px; }
  .tab:hover { color: var(--fg); }
  .tab.active { background: var(--border); color: var(--fg); font-weight: 600; }
  .tab .tab-count { font-size: 11px; opacity: .7; margin-left: 6px;
    font-variant-numeric: tabular-nums; }

  /* --- project page: the Sessions tab's list -------------------------------
     One row per session: a two-line-clamped title over a meta line, then three
     measures (cost, duration, messages) as value + bar. The two encodings answer
     two questions and must not be collapsed into one: the BAR is relative (share
     of the list, scaled to p95 by percentile()), while the colour and weight are
     ABSOLUTE tiers (magnitudeTier()), so a big session reads big whatever else
     is listed beside it. */
  .list-toolbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
    margin: 14px 0 6px; }
  .list-toolbar input { background: var(--panel); border: 1px solid var(--border);
    color: var(--fg); border-radius: 7px; padding: 5px 10px; font: inherit;
    font-size: 13px; min-width: 260px; }
  .list-toolbar input:focus { outline: none; border-color: var(--accent); }
  .day-head { color: var(--muted); font-size: 11px; text-transform: uppercase;
    letter-spacing: .06em; margin: 18px 0 6px; display: flex; gap: 10px;
    align-items: baseline; }
  .day-head .day-tot { font-variant-numeric: tabular-nums; opacity: .8; }
  /* The oldest heading when the list is truncated — that day's rows are the
     newest slice of it, not the day. Flagged, not merely dimmed. */
  .day-head .day-partial { font-style: italic; opacity: .75; cursor: help; }
  .srow { display: flex; align-items: center; gap: 20px; padding: 9px 12px;
    border: 1px solid var(--border); border-radius: 9px; background: var(--panel);
    margin-bottom: 6px; cursor: pointer; }
  .srow:hover { border-color: var(--accent); }
  .srow-main { flex: 1; min-width: 0; }
  .srow:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .srow-title { color: var(--fg); font-size: 13.5px; line-height: 1.45;
    display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;
    line-clamp: 2; overflow: hidden;
    /* Both lines of the clamp are reserved whether or not the title fills them:
       the post-paint upgrade from /api/session-titles lengthens most titles
       (measured: 185 of 200 muninn rows gain a second line), and without the
       reservation that reflows the entire list under the reader's cursor. */
    min-height: 2.9em; }
  /* A row with no stored title falls back to its 8-char id — a placeholder, and
     dimmed like every other placeholder. Needs the compound selector: the bare
     .muted rule is earlier in this sheet and .srow-title would win the tie. */
  .srow-title.muted { color: var(--muted); }
  .srow-meta { color: var(--muted); font-size: 11.5px; margin-top: 3px;
    font-variant-numeric: tabular-nums; }
  .srow-metrics { width: 300px; flex-shrink: 0; display: grid;
    grid-template-columns: 74px 1fr; gap: 3px 8px; align-items: center; }
  .srow-val { text-align: right; font-size: 12px; font-variant-numeric: tabular-nums;
    color: var(--muted); white-space: nowrap; }
  .srow-track { height: 7px; border-radius: 3px; background: var(--panel2);
    overflow: hidden; }
  .srow-fill { height: 100%; border-radius: 3px; background: var(--muted); opacity: .55; }
  /* Weight as well as colour on the tiers, so the emphasis survives a
     colour-blind reader and a greyscale print. */
  .srow-val.tier-mid { color: var(--fg); }
  .srow-track.tier-mid .srow-fill { background: var(--accent); opacity: .8; }
  .srow-val.tier-high { color: var(--warn); font-weight: 650; }
  .srow-track.tier-high .srow-fill { background: var(--warn); opacity: 1; }
  /* Under ~820px the metrics column would squeeze the title to a few
     characters; drop it under the title instead, full width. */
  @media (max-width: 820px) {
    .srow { flex-direction: column; align-items: stretch; gap: 8px; }
    .srow-metrics { width: auto; }
  }
  .seg { display: flex; gap: 2px; background: var(--panel2); border: 1px solid var(--border);
    border-radius: 7px; padding: 2px; }
  .seg button { background: none; border: 0; color: var(--muted); border-radius: 5px;
    padding: 2px 10px; cursor: pointer; font: inherit; font-size: 12px; }
  .seg button:hover { color: var(--fg); }
  .seg button.active { background: var(--border); color: var(--fg); }
  .ubar-row { display: flex; align-items: center; gap: 10px; margin: 5px 0; cursor: pointer; }
  .ubar-row:hover .ubar-label { color: var(--fg); }
  .ubar-label { width: 180px; overflow: hidden; text-overflow: ellipsis;
    white-space: nowrap; color: var(--muted); font-size: 13px; }
  .ubar-track { flex: 1; background: var(--panel2); border-radius: 4px; overflow: hidden; }
  .ubar-fill { height: 16px; background: var(--accent); border-radius: 4px; }
  .ubar-row:hover .ubar-fill { background: var(--accent2); }
  .ubar-val { width: 92px; text-align: right; font-variant-numeric: tabular-nums;
    font-size: 13px; }
  .limits-head { display: flex; justify-content: space-between; align-items: baseline;
    gap: 12px; flex-wrap: wrap; margin: 0 0 8px; }
  .limits-head h2 { font-size: 13px; margin: 0; color: var(--muted);
    text-transform: uppercase; letter-spacing: .04em; font-weight: 600; }
  .badge { display: inline-block; border-radius: 999px; padding: 1px 8px;
    font-size: 11px; border: 1px solid var(--border); color: var(--muted); }
  .badge.stale { background: var(--warn-bg); border-color: var(--warn); color: var(--warn-fg); }
  .badge.est { border-style: dashed; }
  .limit-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: 16px; margin: 0 0 8px; }
  .limit-card { background: var(--panel); border: 1px solid var(--border);
    border-radius: 10px; padding: 14px 16px; }
  .limit-top { display: flex; justify-content: space-between; align-items: baseline;
    gap: 8px; }
  .limit-label { font-size: 12px; color: var(--muted); text-transform: uppercase;
    letter-spacing: .05em; }
  .limit-reset { font-size: 11px; color: var(--muted); white-space: nowrap; }
  .limit-pct { font-size: 26px; font-weight: 700; margin: 6px 0 8px;
    font-variant-numeric: tabular-nums; }
  .limit-pct .unit { font-size: 14px; color: var(--muted); font-weight: 400; }
  .limit-pct.small { font-size: 22px; }
  .limit-track { height: 8px; background: var(--panel2); border-radius: 4px;
    overflow: hidden; position: relative; }
  .limit-fill { height: 100%; border-radius: 3px; transition: width .3s ease; }
  /* Where the current burn rate lands at the reset: a ghost segment growing out
     of the fill, so the bar shows heading-for, not just used-so-far. */
  .limit-proj { position: absolute; top: 0; bottom: 0; opacity: .3;
    transition: width .3s ease; }
  /* The cap the projection runs into when it reaches 100%. */
  .limit-wall { position: absolute; top: -2px; bottom: -2px; right: 0; width: 3px;
    background: var(--danger); border-radius: 1px; }
  /* The ON-TRACK mark: how far into the window we are, i.e. where the fill
     would sit under a perfectly even burn. Outlined so it stays legible over
     the fill and the projection alike. */
  .limit-tick { position: absolute; top: -2px; bottom: -2px; width: 2px;
    margin-left: -1px; background: var(--fg); opacity: .85; border-radius: 1px;
    box-shadow: 0 0 0 1px var(--panel); }
  .pace-pill { display: inline-block; border-radius: 999px; padding: 0 7px;
    border: 1px solid var(--border); font-size: 10px; letter-spacing: .02em; }
  .pace-pill.ok { color: var(--accent2); border-color: var(--accent2); }
  .pace-pill.tight { color: var(--warn-fg); border-color: var(--warn);
    background: var(--warn-bg); }
  .pace-pill.over { color: var(--danger); border-color: var(--danger); }
  .limit-note { color: var(--muted); font-size: 11px; margin-top: 8px;
    font-variant-numeric: tabular-nums; }
  .limit-note a { cursor: pointer; }
  .cal-input { width: 56px; background: var(--panel2); color: var(--fg);
    border: 1px solid var(--border); border-radius: 5px; padding: 2px 6px;
    font: inherit; }
  .cal-btn { background: var(--panel2); color: var(--fg); border: 1px solid var(--border);
    border-radius: 5px; padding: 2px 8px; cursor: pointer; font: inherit; }
  .cal-btn:hover { background: var(--border); }
  .cal-btn[disabled] { opacity: .5; cursor: default; }
  .recent-head { display: flex; justify-content: space-between; align-items: center;
    gap: 12px; flex-wrap: wrap; margin-bottom: 4px; }
  .recent-note { color: var(--muted); font-size: 12px; margin: 0 0 12px; }
  .recent-legend { display: flex; flex-wrap: wrap; gap: 6px 14px; margin: 0 0 14px; }
  .recent-legend-row { display: flex; align-items: center; gap: 6px; font-size: 12px;
    color: var(--muted); }
  .recent-swatch { width: 10px; height: 10px; border-radius: 2px; flex: none; }
  .pm-row { display: flex; align-items: center; gap: 10px; margin: 6px 0; cursor: pointer; }
  .pm-row:hover .pm-label { color: var(--fg); }
  .pm-label { width: 180px; overflow: hidden; text-overflow: ellipsis;
    white-space: nowrap; color: var(--muted); font-size: 13px; }
  .pm-track { flex: 1; height: 16px; background: var(--panel2); border-radius: 4px;
    overflow: hidden; }
  .pm-fill { height: 100%; display: flex; border-radius: 4px; overflow: hidden; }
  .pm-seg { height: 100%; }
  .pm-val { width: 92px; text-align: right; font-variant-numeric: tabular-nums;
    font-size: 13px; }
  .live { color: var(--accent2); }
  .share-track { height: 8px; background: var(--panel2); border-radius: 4px;
    overflow: hidden; min-width: 110px; }
  .share-fill { height: 100%; background: var(--accent); border-radius: 4px; }
  /* Grouped Projects tree */
  .panel-head { display: flex; justify-content: space-between; align-items: baseline; }
  .panel-head h2 { margin: 0; }
  .linkbtn { background: none; border: 0; color: var(--muted); cursor: pointer;
    font: inherit; font-size: 12px; padding: 0; }
  .linkbtn:hover { color: var(--accent); }
  .twisty { display: inline-block; width: 16px; margin-left: -4px;
    color: var(--muted); font-size: 13px; line-height: 1; cursor: pointer; }
  .twisty.empty { visibility: hidden; cursor: default; }
  /* Layout 1C — one full-width column: the usage-limit cards in full, the
     by-model series chart as a full-width hero, a Recent/Delegation 50/50 row,
     then the tabs. Panels stack in DOM flow (their own 16px margins make the
     gaps). The main element is uncapped, so this fills the whole page width. */
  .layout { display: block; }
  /* The shared "Activity window" control lives in the header bar (see #hwindow),
     one toggle driving the by-model chart, Recent usage, and Delegation together
     — no dedicated row, so the four panels fit above the fold. */
  .hwindow { display: flex; align-items: center; gap: 10px; }
  /* Small dot in the header that pulses while a background refetch is in
     flight; invisible (but layout-reserving) otherwise so nothing shifts. */
  .refresh-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--accent);
    opacity: 0;
    transition: opacity 0.15s ease;
  }
  .refresh-dot.active { opacity: 1; animation: refresh-pulse 1s ease-in-out infinite; }
  @keyframes refresh-pulse {
    0%, 100% { opacity: 0.35; transform: scale(0.85); }
    50% { opacity: 1; transform: scale(1); }
  }
  .window-bar { display: flex; align-items: center; gap: 10px; }
  .window-bar-label { font-size: 12px; color: var(--muted); text-transform: uppercase;
    letter-spacing: .04em; font-weight: 600; }
  .window-bar-total { font-size: 14px; font-weight: 650; font-variant-numeric: tabular-nums; }
  /* Recent usage + Delegation share one row and match heights: align-items
     stretch grows the shorter card to the taller. Collapses to a stack when the
     two would get too narrow side by side. gap:16px (not "0 16px") so the
     stacked mobile fallback keeps the same 16px rhythm vertically too, instead
     of the panels touching. Its own margin-bottom is the ONLY vertical space
     down to the tabs section below — the .panel children have their margin
     zeroed (see below) so nothing stacks on top of it. */
  .row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 16px;
    align-items: stretch; margin-bottom: 16px; }
  @media (max-width: 1100px) { .row2 { grid-template-columns: 1fr; } }
  /* Top row (side-by-side variant): Usage limits beside the by-model chart,
     equal height. The limits wrap becomes a flex column and its card grid fills
     the leftover height, so the cards grow taller to match the chart instead of
     sitting short with a gap beneath. Within the block the two measured limits
     (5-hour, weekly) share the top row and Fable spans the full width beneath —
     Fable is the extra, estimated gauge, set apart so it's easy to drop once
     it's a first-class limit like the others. grid-auto-rows:1fr keeps both
     rows equal so the block fills its half. Same gap/margin-bottom rationale as
     .row2 above — one 16px rhythm for every gap in the overview, horizontal or
     vertical, top-of-page or between rows. */
  .row-top { display: grid; grid-template-columns: 1fr 1fr; gap: 16px;
    align-items: stretch; margin-bottom: 16px; }
  .row-top > div:first-child { display: flex; flex-direction: column; }
  .row-top .limit-cards { flex: 1; grid-template-columns: 1fr 1fr;
    grid-auto-rows: minmax(0, 1fr); }
  .row-top .limit-cards > :last-child { grid-column: 1 / -1; }
  @media (max-width: 1100px) { .row-top { grid-template-columns: 1fr; } }
  @media (max-width: 560px) { .row-top .limit-cards { grid-template-columns: 1fr; } }
  /* Grid items' own margins don't collapse with the row or with each other, so
     the .panel default margin (16px 0, meant for standalone block-flow
     stacking elsewhere on the page) would double up with the gap/margin-bottom
     above. Zero it here — row-top's and row2's own 16px handle all spacing for
     these two rows, matching main's 16px top padding above them. */
  /* min-width:0 is insurance for the charts inside these tracks: a grid item's
     automatic minimum size is its CONTENT's min-content width, so an engine that
     doesn't fold the SVG's percentage max-width into intrinsic sizing would let
     a wide chart push its own column past 1fr and the whole page into horizontal
     scroll. The charts lay themselves out to fit (see chartWidth in
     webclient.ts), so this should never bind — it just makes "should" not the
     only thing standing between the page and a scrollbar. */
  .row-top > .panel, .row2 > .panel { margin: 0; min-width: 0; }
  .series-head { display: flex; justify-content: space-between; align-items: center;
    gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
  .series-note { color: var(--muted); font-size: 11px; margin: 8px 0 0; }
  /* Trailing region where remote-host rows are still arriving (see PR 1). */
  .series-fresh { fill: var(--muted); opacity: .1; }
  /* PR 2 burn-rate overlay: a smoothed $/h (or tokens/h) line drawn over the
     stacked columns on its own right-hand axis, plus a dotted pace reference. */
  .series-burn { fill: none; stroke: var(--fg); stroke-width: 1.6;
    stroke-linejoin: round; stroke-linecap: round; opacity: .85; }
  /* The still-filling tail of the burn line: dimmed + dashed, matching the
     freshness shading, since its trailing value is depressed while rows land. */
  .series-burn-filling { opacity: .3; stroke-dasharray: 3 3; }
  .series-pace { stroke: var(--fg); stroke-width: 1; stroke-dasharray: 3 3; opacity: .55; }
  .series-axis-r { fill: var(--muted); font-size: 9px; }
  .series-pace-lbl { fill: var(--muted); font-size: 9px; }
  /* The stat tiles under the chart reuse the .card system but sit tighter.
     auto-fit: one 4-across row in the wide main column, 2×2 on small screens. */
  .stat-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
    gap: 8px; margin-top: 10px; }
  .stat-row .card { min-width: 0; padding: 8px 10px; }
  .stat-row .card .big { font-size: 16px; }
  /* Per-parent one-line takeaway under each delegation bar (own vs delegated). */
  .deleg-take { font-size: 11px; margin: 2px 0 12px 0; }
  /* The delegation bars carry no click-through, so drop renderRecent's hover cue. */
  .deleg-panel .pm-row:hover .pm-label { color: var(--muted); }
  tbody tr.group-row { font-weight: 600; }
  tbody tr.group-row .twisty { color: var(--fg); }
  /* Hover last, and at least as specific as the group-row rule above —
     otherwise an equal-specificity tie leaves group twisties with no hover. */
  .twisty:hover, tbody tr.group-row .twisty:hover { color: var(--accent); }
  .pill.count { font-variant-numeric: tabular-nums; }
  /* LIVE panel (live-agents PR 2): one row per beating session, grouped by
     host, above everything else on the overview. Rows are dense on purpose —
     six open sessions across two machines have to fit without pushing the
     usage limits below the fold. */
  .live-panel { margin-top: 0; }
  .live-host { display: flex; align-items: baseline; gap: 8px; margin: 10px 0 4px; }
  /* The first host header sits right under the panel heading, so it needs no
     top gap. NOT :first-of-type — the panel head is the first div in here, so
     that never matched a .live-host at all. */
  .live-panel .panel-head + .live-host { margin-top: 0; }
  /* The reaper note: muted and easy to ignore while the sweep is healthy, which
     is nearly always. It carries no background in that state on purpose — a
     host header is not a place for a chip that reads as a status every time you
     glance at the panel. The warn variant is the exception it exists for. */
  .live-reaper { font-size: 11px; color: var(--muted); cursor: help;
    font-variant-numeric: tabular-nums; }
  /* NOT the shared .warn class (no backticks in here — this whole sheet is a
     template literal): that one is a block banner (12px margins, its
     own padding and font size) and reusing it inline shoved the host header
     around. Own modifier, pill-shaped, same palette. */
  .live-reaper.alarm { color: var(--warn-fg); background: var(--warn-bg);
    border: 1px solid var(--warn); border-radius: 999px; padding: 1px 7px; }
  /* THE FAMILY BLOCK (live-nesting PR 2). A session and everything it delegated
     to is ONE node: .live-row still carries data-session — it is what
     swapLivePanel keeps across the 10s poll, and what the single click handler
     is bound to — but it is now a block container rather than the flex row
     itself. The session's own line is .live-parent inside it, with one
     .live-krow per subagent under that. */
  .live-row { border-radius: 6px; }
  /* Hover, the pointer and the title highlight belong to the ROWS, never to the
     block: hovering a child must not light the parent's title, and the gap
     between a block's rows is not a click target. PR 4's twisty sits INSIDE a
     row and therefore inherits this pointer — it is a control, not a link, and
     the cursor does not say so; its own hover colour and glyph do. */
  .live-parent, .live-krow { display: flex; align-items: baseline; gap: 8px;
    padding: 5px 6px; border-radius: 6px; cursor: pointer; }
  .live-parent:hover, .live-krow:hover { background: var(--panel2); }
  .live-parent:hover .live-title { color: var(--accent); }
  /* THE TWISTY (live-nesting PR 4): the per-session control that opens and
     closes the tree. Same glyphs as the idle fold's summary marker one level
     up — the same gesture should not look like a different one.

     A FIXED WIDTH, so ▸ and ▾ (which are not the same advance) cannot shift the
     dot and the project name half a pixel sideways on every toggle. Measured
     across a toggle at 1440px: the dot, the project name and the title hold
     their x to the pixel (0.00px of shift), because the glyph is centred inside
     a 12px box rather than sizing it. "flex: 0 0 auto" because ".live-main"
     clips: a control that shrank away on a narrow window would leave a
     collapsed block with no way to open it.

     IT OWNS THE FULL HEIGHT OF THE ROW, and that is the whole point of the
     negative margins. The glyph's own box is 15px inside a 32.5px row, so a
     press aimed at the twisty and landing 6px high used to miss the control,
     hit "[data-parent-row]" and NAVIGATE — a mis-click on a 12px target cost
     the reader the page they were on. "align-self: stretch" takes the height of
     ".live-main"'s content box (22.5px); the 5px padding then extends the box
     over the row's own padding band and the matching negative margin keeps that
     extension out of the layout, so the hit box is the row's full 32.5px while
     the row's height and every other cell's position are unchanged. It is not
     clipped away because ".live-main" clips to its PADDING box, which is what
     the mirrored "margin/padding" pair on that rule widens to the same 32.5px.
     Horizontal geometry is untouched by all of this: the padding is vertical
     only, so the 12px column the floor arithmetic below counts stays 12px.

     The cursor is the ROW's — ".live-parent" sets pointer on everything in it,
     and this control cannot be told from a link by the cursor. What tells them
     apart is the hover colour (the row lights its title, the twisty lights
     itself) and the glyph, which says "there is something folded here" in the
     same voice the idle fold uses. Restated locally so the control keeps a
     pointer if the row ever stops being a link. */
  .live-twisty { flex: 0 0 auto; width: 12px; font-size: 10px;
    align-self: stretch; display: flex; align-items: center; justify-content: center;
    padding: 5px 0; margin: -5px 0;
    color: var(--muted); cursor: pointer; user-select: none; }
  .live-twisty:hover { color: var(--fg); }
  /* THE EMPTY SLOT: the same column on a session with no tree to open, which is
     what gives every parent row in this panel one left edge. It inherits the
     12px, the "flex: 0 0 auto" and the height-owning padding/margin pair above
     and overrides only what makes the base rule a CONTROL — it holds space and
     nothing else. See "liveTwistySlot" for why the column is unconditional.

     THE SAME IDIOM THE PROJECTS TREE ALREADY USES, down to the class suffix:
     ".twisty.empty" above, whose own comment says the slot exists "so labels
     line up whether or not a row can expand". That is this rule's argument too,
     and the two should be read together. They differ in one deliberate way —
     that one keeps an empty glyph node and hides it ("visibility: hidden"),
     this one emits no glyph at all, which keeps the character out of the text
     and accessibility trees rather than only off the screen.

     "pointer-events: none" hands a click in this column back to the row, which
     is a link; without it the slot would be a 12px dead zone at the start of
     every treeless row, and the base rule's hover would light a glyph that
     isn't there. NO "cursor" here on purpose: pointer-events makes this element
     unhittable, so its own cursor can never resolve — the row's pointer is what
     shows, which is what a link row should show. A "cursor: default" beside
     that would read as a deliberate "not a control" and be inert. */
  .live-twisty.empty { pointer-events: none; }
  /* THREE CELLS on the parent line (live-nesting PR 3), and only the first
     grows: who the row is, what qualifies it, and the numbers.

     WHO ACTUALLY WINS THE WIDTH, stated as the machine resolves it rather than
     as the intent. ".live-rail" is "flex: 0 0 auto" and settles first: it never
     grows and never shrinks. ".live-marks" has an AUTO basis, so it claims its
     full content width out of what is left BEFORE ".live-main" — whose basis is
     0 — sees a pixel. Main is therefore not the elastic winner by construction;
     it is the residue. Measured: a row carrying a long attention message gave
     the title 90px and the marks 703px.
     "max-width: 31%" is what makes the intended order true. Marks may claim its
     content up to about a third of the row and no further, so main's share is
     bounded BELOW instead of being whatever the marks left over.

     The number is the narrowest supported window's arithmetic rather than a
     round one, and it is now ONE floor, because every parent row carries the
     twisty's 12px column — the control on a block with a tree, an inert slot of
     the same width on one without. It was two (294/309 flat, 314/329 nesting)
     while the column was conditional; the nesting pair was the binding one, so
     making the column unconditional does not move which case decides the cap.
     It does spend the flat row's slack, and that mattered — see the age below.

     Main has a hard FLOOR: the twisty column (12), the dot (8), a 12ch title
     (90.7), the model pill at its own ceiling (124.6), the age and five 8px
     gaps, with ".live-proj" contributing 0 because it can shrink away.

     THE AGE IS THE TERM THIS COMMENT GOT WRONG, and the gutter is what exposed
     it. It was written as "39-53, it is a variable string", which is "idle 7m"
     (37.9) and a little headroom — but the string this cell actually holds at
     its widest is "working 46m", measured 68.3px in this stack's -apple-system
     at 11px. So the true floor is 12 + 8 + 90.7 + 124.6 + 68.3 + 40 = 343.6,
     not 329. At 1100px this row has ~1006px of content and the rail takes 329
     of it plus two gaps, so with the marks at a cap of C the floor survives
     while (1 − C)·1006 − 345 >= floor. At 32% that is 339px, which is 5px UNDER
     the real floor: measured on the live panel at 1100px, a row carrying a long
     tool tail (so the marks are at the cap) gave main 339.3px against 344px of
     content and clipped "working 46m" mid-glyph.

     That clip is not new to the gutter — a NESTING row has always had the 343.6
     floor and has always been ~4px short at 1100px. What the gutter changed is
     that flat rows now share it, which is what made a latent 4px wrong on some
     rows into a visible wrong on every row. So the cap moves to 31%: (1 − 0.31)
     ·1006 − 345 = 349px, 5px of slack over the real floor, verified at 1100px
     (main 349.4 against 344 of content, no clip on either row kind). The marks
     give up ~10px of tool tail at that width, which is a cell that is already
     clipping there and whose content is 120 characters of someone else's
     command line. At the 40% this first shipped with it is 259px, i.e. 85px
     short, which is the 1100px overlap below, arrived at from the other
     direction.

     "flex-basis: 0" on main, NOT "auto", and it is why the row cannot push
     itself wider than the panel. With an auto basis a long title makes the
     row's hypothetical width exceed the panel, which puts every cell into the
     SHRINK phase — and shrink factors scale by basis, so a zero-basis main
     absorbs none of it while ".live-marks" (auto basis, shrink 1) takes all of
     it. From a zero basis there is no shrink phase at all while the marks and
     the rail fit.

     "overflow: hidden" ON BOTH, and main's is the one that was missing. Main's
     children have floors of their own — a 12ch title minimum, a nowrap age and
     model pill — so below a certain width main's CONTENT stops fitting main's
     box, and with no clip it spilled straight out and painted over its
     neighbours: 77px of overlap at 1280px on a realistic row, 257px at 1100px,
     with "working 4m" rendered on top of "· inferred". The cap keeps that width
     off the supported range; the clip is what makes the failure BELOW it a clip
     rather than an overlap, and the age is what it eats.

     WHERE "below" IS was also wrong here, from the same 39-53 age: this said
     the boxes stop fitting at ~868px, "well under the 1100px this panel is
     checked at". With the real 68.3px age the threshold is (1 − C)·(W − 94) −
     345 >= 343.6, so at the old 32% it was ~1107px for a nesting row — i.e.
     ABOVE the checked width, which is exactly the clip found at 1100px — and
     ~1077px for a flat one. At 31% it is ~1092px for every row. So this cap
     move is not merely a patch for what the gutter spent: it is the first
     arrangement in which the whole panel actually holds at the width it claims
     to support. The margin is thin (~8px, about one more character of age), and
     the honest reading is that 1100px is the floor rather than a comfortable
     one. A cell may cut its own content; it may never
     draw on the cell beside it. Clipping is also the right failure for what the
     marks carry — a tool summary is 120 characters of someone else's command
     line — and both cells clip from the RIGHT, which is why the append order
     inside each is a priority order (see liveRow).

     THE MIRRORED "padding/margin" PAIR is not spacing — it is what lets the
     twisty own the full height of the row. Main's box is 10px shorter than the
     row it sits in (the row's own vertical padding), and a cell that clips
     cannot hand a child a hit box taller than what it clips to. The padding
     grows main's PADDING BOX — the clip rectangle — to the row's full height,
     and the negative margin takes those same 10px back out of the layout, so
     nothing moves and no row gets taller. Vertical only: the horizontal clip,
     which is the part the arithmetic above is about, is untouched. */
  .live-main { display: flex; align-items: baseline; gap: 8px;
    flex: 1 1 0%; min-width: 0; overflow: hidden;
    padding: 5px 0; margin: -5px 0; }
  .live-marks { display: flex; align-items: baseline; gap: 8px;
    flex: 0 1 auto; min-width: 0; max-width: 31%; overflow: hidden; }
  /* The state dot: green and breathing while the session is working, a flat
     amber while it is idle. The pulse is the one animation on the page that
     means something — it is the only signal that this panel is live rather
     than another snapshot. */
  .live-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted);
    flex: 0 0 auto; align-self: center; }
  .live-dot.working { background: var(--accent2); animation: live-pulse 1.6s ease-in-out infinite; }
  .live-dot.idle { background: var(--warn); opacity: .65; }
  /* Red, at full opacity, and pulsing SLOWER than a working session's dot: this
     row is not busy, it is stopped and waiting for you, and a faster pulse
     would read as more of the same activity rather than as a demand. */
  .live-dot.needs-attention { background: var(--danger);
    animation: live-pulse 2.4s ease-in-out infinite; }
  @keyframes live-pulse {
    0%, 100% { opacity: .45; transform: scale(.8); }
    50% { opacity: 1; transform: scale(1); }
  }
  /* THE PROJECT NAME: capped, AND allowed to give way. It used to be nowrap
     "flex: 0 0 auto" with no ceiling at all — unbounded, unshrinkable width
     taken straight off the title beside it, and
     "meadow-contribution-beregning" measured 190px, more than the title's
     whole 12ch floor.
     The ceiling alone was not the fix: 20ch resolves against this cell's
     inherited 14px, which is 186.6px, so it cut that 190px name by 3px and left
     the row's floor exactly where it was. The SHRINK is what actually bounds
     it — with "min-width: 0" (flex items default to a min-content floor, which
     for nowrap text is the whole string) this cell can be squeezed to nothing,
     which is what takes it out of the row's hard minimum altogether.
     It shrinks WITH the title, not after it — flexbox distributes the squeeze
     in proportion to each item's content width, and there is no ordering to ask
     for. Measured on a row carrying both a 30-character project and a
     100-character title: at 1440px the title is 480px and this cell 182px; at
     1100px, 234px and 89px. What IS ordered is where each one stops — the title
     has a 12ch floor and this cell has none, so past the point where the title
     can give no more (~900px window) every further pixel comes out of here,
     down to zero.
     The ceiling stays anyway, for the opposite case — a wide window, where
     nothing shrinks and a long name would simply take the width. liveRow puts
     the untruncated path in the cell's tooltip, so neither cut loses anything. */
  .live-proj { font-weight: 600; white-space: nowrap; flex: 0 1 auto;
    min-width: 0; max-width: 20ch; overflow: hidden; text-overflow: ellipsis; }
  /* Everything on the parent line that is a PILL is a fixed column now, and may
     not wrap: "Opus 5 (1M context)" breaking over two lines is what made the
     shipped row twice as tall as it needed to be, and a skill pill beside it
     would do it again. Written on ".pill" inside the row rather than on the
     model alone so the next pill added here inherits the rule instead of
     re-discovering the bug. */
  .live-parent .pill { white-space: nowrap; flex: 0 0 auto; }
  /* The ceiling on the model label. 20ch fits the longest one this dashboard
     actually renders ("Opus 5 (1M context)", 19) in full and ellipsises
     anything beyond it; the full string is in the pill's tooltip either way. */
  .live-model { max-width: 20ch; overflow: hidden; text-overflow: ellipsis; }
  /* THE ELASTIC CELL, as of live-nesting PR 3 — the one thing on the parent line
     that takes the leftover width, because it is the one thing that says which
     session this is. It used to lose that contest to whatever else the row was
     carrying (agent chips before the tree, the money chips after it), so a
     60-character title rendered as 30 next to a "$0.00" at full width.
     Ellipsis, not overflow: a long title must be CUT, not push the rail off the
     panel (see the .prompt-preview note above). The floor is a readable MINIMUM
     rather than 0 — everything beside it is nowrap, so a zero-width title was a
     real outcome, and a row with no title at all is not identifiable. */
  .live-title { flex: 1 1 auto; min-width: 12ch; overflow: hidden; text-overflow: ellipsis;
    white-space: nowrap; color: var(--muted); font-size: 12px; }
  .live-age { font-size: 11px; white-space: nowrap; color: var(--muted); flex: 0 0 auto; }
  /* THE ATTACH LINK (live-attach Tier 1): opens this session's terminal in the
     host's ttyd, in a new tab. Drawn as an outlined chip rather than an
     underlined link so it reads as an action; muted until hover, because most
     rows on this panel are not the one you came to attach to.

     "flex: 0 0 auto" — the shrink half is what earns its place: its neighbours
     here are elastic (the title has a 12ch floor, the project cell shrinks to
     nothing) and a chip that shrank with them would read as "att" and then as
     nothing. But shrink was never the failure mode this rule was blamed for.
     ".live-main" clips from the right exactly as ".live-marks" does, so a chip
     appended LAST vanished out of the cell's right edge whatever its flex said.
     That is fixed in the DOM and not here — liveRow emits the chip between the
     title and the trailing model/age, so the clip eats those instead, and that
     comment carries the arithmetic. Measured in headless Chrome against this
     stylesheet and a real renderLivePanel row (widest case): whole down to
     690px of window, against 860px when it was appended last. */
  .live-attach { flex: 0 0 auto; font-size: 11px; white-space: nowrap;
    border: 1px solid var(--border); border-radius: 999px; padding: 0 8px;
    color: var(--muted); text-decoration: none; }
  .live-attach:hover { color: var(--accent2); border-color: var(--accent2); }
  .live-age.working { color: var(--accent2); }
  /* The one label on the page allowed to shout. It carries the age of a prompt
     nobody has answered, which is the only number here with a person waiting
     behind it. */
  .live-age.needs-attention { color: var(--danger); font-weight: 600; }
  /* The two quiet sentences a row can carry next to its age, sharing one rule
     because they are the same thing typographically and clip for the same
     reason — the dot, the title and the age must survive at any width, and
     these are what gives way first. The zero min-width is what makes the
     ellipsis work at all inside a flex row.
     .live-attn-msg is the hook's own words: enough to know WHICH permission
     without switching terminals. .live-tool is THE TOOL TAIL (PR 8) —
     "Bash bun test", in the row's own voice rather than as a chip, because it
     is a sentence about what the row is doing and a pill would have made it
     compete with the cost and context figures. */
  .live-attn-msg, .live-tool { font-size: 11px; color: var(--muted); flex: 0 1 auto;
    min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .live-tool-name { font-weight: 600; }
  /* The input summary is the least certain thing on the row (one field out of a
     tool's input, cut at 120 chars), so it is the quietest. */
  .live-tool-arg { opacity: .8; margin-left: 4px; }
  /* The main-loop row's placeholder while the session's own loop is between
     tool calls. The row itself is FIXED once a session fans out (an appearing
     and disappearing first child shifted every agent row under it), so what
     varies is this one cell — and it varies quietly. */
  .live-tool.idle { opacity: .5; }
  /* "probably finished" is a HINT and is styled like one: no colour of its own,
     no weight, and gone from the row after a few minutes. */
  /* The honesty markers (live-agents v2 PR 6): "inferred" and "no hooks".
     Deliberately the quietest thing on the row — they qualify the dot, they are
     not a fourth state, and a row that is merely inferred is still usually
     right. Same weight as the "probably finished" hint next to them. */
  .live-infer { font-size: 11px; color: var(--muted); white-space: nowrap;
    flex: 0 0 auto; }
  .live-finished { font-size: 11px; color: var(--muted); white-space: nowrap;
    opacity: .8; }
  /* THE RAIL (live-nesting PR 3). Cost / burn / % by reset / ctx land in the
     same four columns on EVERY row of this panel — a session's own line and
     each of its subagents' — so the money reads straight down the page instead
     of starting at a different x on every line. It replaced a flex tail of
     chips whose position depended on what else the row happened to carry.

     FIXED "ch" TRACKS, never "auto". An auto track sizes to its own row's
     content, which is exactly the ragged edge this exists to remove: a parent's
     "$12.44" and a child's "$0.42" would size two different columns and stop
     lining up.

     THE TRACKS ARE SIZED IN THIS ELEMENT'S "ch", BUT THE COST IS NOT DRAWN IN
     IT, and the first cut of this rail got that wrong. A track's "ch" resolves
     against the GRID CONTAINER's font — 11px here — while ".live-cost" below
     renders at 13px/650, so the widest figure on the row was measured in the
     narrowest font on it. Measured in headless Chrome at this stack's
     "-apple-system" (1ch = 6.92px here):

       cost   "$1,234.56"  at 13px/650 = 68.6px  -> the old 8ch (55.4px) SPILLED
              "$12,345.67" at 13px/650 = 77.2px  -> 12ch (83.1px), +5.9px slack
              "$1,234.56"  at 11px/500 = 57.1px  (a child's) -> +26.0px
       burn   "$124.52/h"    = 55.3px, "$1,234.56/h" = 65.6px -> 11ch (76.1px)
       reset  "100% by reset" = 76.9px -> 13ch (90.0px). The widest slack on the
              rail, deliberately: the projection is UNCAPPED, so this is the one
              cell whose content has no ceiling this sheet can state.
       ctx    "100% ctx" = 50.6px -> 8ch (55.4px), and 100% is the maximum.

     The slack is not padding for its own sake. "ch" is the advance of "0" in
     the PROPORTIONAL face, and these cells render with "font-variant-numeric:
     tabular-nums", whose digit advance is not obliged to match it (they agree
     in this stack and do not in every fallback); the same figures cost up to 6px
     more in a Verdana/Tahoma-class fallback than in the system face. Every track
     above therefore clears its widest REACHABLE content by at least ~5px in the
     face this measurement used, and the fallbacks land inside that.

     "white-space: nowrap" on ALL FOUR cells, not just the cost. A grid cell is a
     block box: an over-long figure in one that is allowed to wrap does not
     overflow, it BREAKS — "0.4% by" over "reset" — and takes the whole row to
     two lines. Clipping past a fixed track is the failure this rail wants; a
     doubled row height is not.

     "margin-left: auto" rather than a grow on the cell before it. It is a no-op
     on the parent line, where ".live-main" already absorbs every pixel of free
     space with its flex-grow — it is load-bearing on ".live-krow": a subagent
     row with no tool tail (a finished one has none) has nothing elastic in
     front of the rail at all, and without the auto margin its rail would sit
     wherever its age happened to end. Written on ".live-rail" itself so both
     kinds of row get it from one rule. */
  .live-rail { display: grid; grid-template-columns: 12ch 11ch 13ch 8ch; gap: 8px;
    flex: 0 0 auto; margin-left: auto; font-size: 11px; color: var(--muted);
    font-variant-numeric: tabular-nums; text-align: right; align-items: baseline; }
  .live-rail > * { white-space: nowrap; }
  .live-rail .live-cost { font-size: 13px; font-weight: 650; color: var(--fg); }
  /* A session that has cost nothing yet should not be the loudest figure in its
     own column. */
  .live-rail .live-cost.zero { font-weight: 400; color: var(--muted); }
  /* THE TREE (live-nesting PR 2), which replaced the agent CHIPS. Four nowrap
     pills of type · model · cost grew without bound along the row, so they were
     capped at four and clipped at 46ch — and they still took the width the
     title needed, cutting a 60-character title to 30. One indented row per
     subagent instead, drawn with a ├/└ gutter so a fan-out of six reads as one
     family rather than six loose rows.

     THE INDENT IS 36px, AND THE NUMBER IS AN ALIGNMENT RATHER THAN A TASTE.
     A child row's dot lands at 41 + 36 + 6 = 83px, which is exactly where the
     parent line's own project name starts — so a subagent hangs under the first
     character of the name of the session that launched it, the way a tree is
     normally read. It was 24px, which put the child dot at 71 against a parent
     dot at 67: a 4px step, and once the twisty's column went onto every parent
     row (making the panel's left edge uniform) that step was the WEAKEST
     containment signal on the panel — 4px carrying real nesting while a phantom
     20px had, until then, been carrying none. The connector below did the work
     the indent should have been doing.

     THE VERTICAL RULE DOES NOT MOVE WITH IT. "left: 13px" puts the 1px rule at
     x=54.0-55.0 against a twisty box of 47-59, so it sits about 1.5px right of
     that control's exact centre (53) rather than on it — near enough to read as
     descending from the twisty, which is the point, and left alone because
     "left" is also the origin the tick and the last-child elbow height are
     measured from. Deepening the indent by moving the rule instead would have
     kept the elbow short and broken even that approximate alignment, so the
     tick widens: 21px carries it from the rule to 8px short of the child's dot
     — near enough to the 9px the 8px tick left at the 24px indent that the
     elbow reads the same, though it is not the identical gap. */
  .live-kids { margin: 0 0 2px; }
  .live-kid { position: relative; padding-left: 36px; }
  .live-kid::before { content: ""; position: absolute; left: 13px; top: 0; bottom: 0;
    width: 1px; background: var(--border); }
  .live-kid:last-child::before { bottom: auto; height: 13px; }
  .live-kid::after { content: ""; position: absolute; left: 13px; top: 13px; width: 21px;
    height: 1px; background: var(--border); }
  /* Tighter than the parent line it hangs under: six of these must not cost
     more vertical space than the six sessions above them. */
  .live-krow { padding: 2px 6px; }
  /* A running agent carries the same accent as a working session — it is often
     the reason the parent reads working at all — with its own small dot; one
     that just returned dims to the muted palette and stops breathing. Two
     weights of the same row, never two competing traffic lights. */
  .live-kdot { width: 6px; height: 6px; border-radius: 50%; flex: 0 0 auto;
    align-self: center; background: var(--accent2);
    animation: live-pulse 1.6s ease-in-out infinite; }
  .live-kdot.done { background: var(--muted); animation: none; opacity: .6; }
  .live-kdot.main { background: var(--accent); animation: none; }
  /* The agent's type is its NAME at this indent — same weight as a project name
     on the parent row, because it answers the same question. */
  .live-ktype { font-size: 12px; font-weight: 600; white-space: nowrap; color: var(--accent2); }
  .live-krow.done .live-ktype { color: var(--muted); font-weight: 500; }
  .live-krow.main .live-ktype { color: var(--accent); }
  /* An agent whose type isn't known YET (its transcript isn't ingested). It must
     read as provisional, and the .muted class cannot do it: that rule sits
     earlier in this sheet and loses to .live-ktype's own colour on specificity
     alone, so the placeholder would render as a fully resolved type. */
  .live-ktype.untyped { color: var(--muted); font-weight: 500; font-style: italic; }
  .live-kmodel, .live-kage { font-size: 11px; color: var(--muted); white-space: nowrap; }
  /* THE LAUNCH LABEL (live-nesting PR 5): what the caller asked this agent to
     do, right after its type — quieter than the type (it qualifies it, it does
     not replace it) and the SECOND thing to give way, after the tool tail; the
     two of them are the only shrinkable cells on the row. Nowrap plus a zero
     min-width is what makes the ellipsis work inside a flex row at all; without
     it a long label does not shorten, it overflows, and an overflowing child
     row is a horizontal scrollbar on the whole page. */
  .live-kdesc { font-size: 11px; color: var(--muted); flex: 0 1 auto; min-width: 0;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* The three nowrap cells hold their width; the TOOL TAIL is what gives way on
     a narrow window. A nowrap cell allowed to shrink does not get shorter, it
     overflows — and an overflowing row is a horizontal scrollbar on the whole
     page, which is the failure mode this row has the most ways to reach. */
  .live-ktype, .live-kmodel, .live-kage { flex: 0 0 auto; }
  /* THAT PRIORITY IS THIS NUMBER, and it has to be a lopsided one. Two cells
     that both carry "flex-shrink: 1" do not take turns: flexbox splits the
     missing pixels between them in proportion to their BASE widths, so a label
     and a tail were cut simultaneously and neither ended up readable. Measured
     at 1100px with a 64-char label beside a 115-char tail, both rows carrying
     the SAME tail: shrink 1 gave the tail 272px against a label-less sibling's
     425px, with the label itself down to 145px of the 326px it wanted — the
     label cost the tail 153px and still did not survive. At 1000 the tail
     absorbs 99.95% of every missing pixel (326 / 614326 of it reaches the
     label): the tail gives way to nothing first, and only then does the label
     start to go. Same row, shrink 1000: the label whole at 326px and the tail
     at 92px. That is the order this row wants — the label is the row's
     IDENTITY, the one thing that tells three simultaneous "opus-finder · Opus
     5" rows apart, and the tail is 120 characters of someone else's command
     line. It is also the priority the parent line already documents for its
     own tail.
     AT ~900px AND BELOW the tail is fully collapsed and the label shrinks;
     it ELLIPSISES on the way (it keeps its text-overflow all the way down) and
     is squeezed to zero width around 650px, where every flexible cell on the
     page is already at nothing. It never overflows: the zero min-width above
     is what the row's ability to compress at all rests on, and both cells keep
     it. The full text is recoverable at every width from the span's own title
     and from the row tooltip. */
  .live-krow .live-tool { flex: 1 1000 auto; }
  /* A subagent's cost shares its parent's column (it is the same rail) and is
     one voice quieter: it is a PART of the figure on the line above it, not a
     competing total. */
  .live-rail .live-cost.live-kcost { font-size: 11px; font-weight: 500;
    color: var(--muted); }
  /* And a child at zero is muted the same way its parent is. The rule needs its
     own selector rather than leaning on ".live-cost.zero" above: that one has
     the same specificity as ".live-cost.live-kcost" and loses to it on source
     order, so a "$0.00" subagent kept the full child weight while a "$0.00"
     session went quiet — the same figure, in the same column, at two
     emphases. */
  .live-rail .live-cost.live-kcost.zero { font-weight: 400; }
  .live-kmore { font-size: 11px; color: var(--muted); }
  .live-kmore:hover { color: var(--fg); }
  /* THE COLLAPSED BLOCK'S CHIP (live-nesting PR 4): "3 agents · 2 running",
     the whole family as a count on the session's own line. It lives in
     ".live-marks" — it qualifies the row, it is not a number — and it is
     "flex: 0 0 auto" for the same reason every nowrap cell in that row is: a
     nowrap chip allowed to shrink does not get shorter, it overflows, and the
     marks cell's job is to CLIP the thing after it instead.
     TWO VOICES, and the running count picks between them: "--accent2" (the
     working dot's own green, as an outline and a text colour rather than the
     dot's fill) while anything is still running, because the chip is standing
     in for rows that are doing something and should read as live; the
     border/muted pair once nothing is. Collapsed is the DEFAULT for a fan-out
     that has entirely returned, so most of these chips are history — and
     history drawn in the live colour would make every collapsed block look
     busy. Not a ".pill": it borrows the pill's
     shape but carries its own colour, and ".pill"'s panel background would make
     a status chip look like the model label two cells to its left. */
  .live-agents-sum { flex: 0 0 auto; font-size: 11px; white-space: nowrap;
    border: 1px solid var(--accent2); border-radius: 999px; padding: 0 8px;
    color: var(--accent2); }
  .live-agents-sum.idle { border-color: var(--border); color: var(--muted); }
  /* Context nearly full — compaction is imminent, which changes what the
     session will cost and how it behaves. Same palette as the warn banner. */
  .warn-pill { background: var(--warn-bg); border-color: var(--warn); color: var(--warn-fg); }
  /* The idle fold: most beating sessions are days-old ghosts (their status line
     re-renders forever), so they collapse into one line per host. */
  details.live-fold > summary { cursor: pointer; list-style: none; color: var(--muted);
    font-size: 12px; padding: 4px 6px; }
  details.live-fold > summary::-webkit-details-marker { display: none; }
  details.live-fold > summary::before { content: "▸ "; }
  details.live-fold[open] > summary::before { content: "▾ "; }
  details.live-fold > summary:hover { color: var(--fg); }
  /* REDUCED MOTION, and it has to be HERE — after every rule above that starts
     an animation. The sheet's other reduced-motion block sits ~350 lines up,
     which is where this pair used to live: same specificity, earlier in source
     order, so .live-dot.working's own animation declaration simply overrode it
     and the dots pulsed for everyone. Unnoticed while it was two dots per panel; a
     fanned-out session now draws one per subagent on top of its own.
     The colour alone still separates working from idle, so dropping the pulse
     costs nothing but the motion. */
  @media (prefers-reduced-motion: reduce) {
    .live-dot.working, .live-dot.needs-attention, .live-kdot { animation: none; }
  }
</style>
</head>
<body>
<header>
  <div>
    <h1>Claude Usage</h1>
    <div class="sub" id="sub">loading…</div>
  </div>
  <div class="hwindow" id="hwindow"></div>
  <div class="header-right">
    <div class="hstats" id="hstats"></div>
    <div class="refresh-dot" id="refreshDot" title="Refreshing…"></div>
  </div>
</header>
<main id="app"><div class="loading">Loading…</div></main>
<script type="module" src="/app.js"></script>
</body>
</html>`;
