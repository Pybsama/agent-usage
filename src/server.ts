// Web dashboard server (docs/dashboard.md): a dependency-free `Bun.serve` HTTP server
// exposing a small JSON API over the SQLite store plus a single self-contained
// HTML page (inline CSS; the JS is bundled from `webclient.ts` by Bun's own
// bundler, so the browser code shares the tested `format.ts` module).
//
// On startup and every N minutes the server runs an incremental ingest against
// the same store, so the dashboard stays current without a separate cron.
//
// WHAT IS LEFT IN THIS FILE, after the decomposition, is the WIRING: turning
// `StartServerOptions` into the live layer's long-lived objects (the heartbeat
// store, the host resolver, the reaper reports, the notifier), the two rules
// those objects share with the in-process sweep (`applyDerived`, `applyReap`),
// the ingest/reaper timers, and the page itself. The request handling moved
// out, in three pieces:
//
//   * `http.ts`        — the JSON envelope, the bounded-ingress preamble, the
//                        query clamp.
//   * `limits.ts`      — the rate-limit/calibration arithmetic and the
//                        `?window=` vocabulary.
//   * `transcripts.ts` — every on-demand read of a `.jsonl` file.
//   * `routes.ts`      — the route TABLE and `ServerContext`, which is the
//                        written-down version of what `handle`'s closure used
//                        to capture by accident.
//
// The symbols those files own are re-exported below rather than moved out of
// this module's public surface: `src/main.ts` and three test files import them
// from here, and this decomposition is meant to be invisible to them.

import { join } from "node:path";
import type { AgentTypeRecord } from "./parse";
import { makeScanner, type RootConfig } from "./scan";
import type { SqliteStore } from "./store";
import { shortHostname } from "./store";
import { json } from "./http";
import {
  DEFAULT_RATELIMITS_DIR,
  STALE_SNAPSHOT_SECONDS,
  SYNCED_RATELIMITS_SUBDIR,
  warmWindowHourly,
} from "./limits";
import { handleRequest, makeRoutes, type ServerContext } from "./routes";
import {
  DEFAULT_HEARTBEAT_PATH,
  HeartbeatStore,
  HostResolver,
  REAPER_FRESH_MS,
  reaperFreshWithStartupGrace,
  type HeartbeatRecord,
} from "./heartbeat";
import { type HookEvent, makeReaperEvent, TokenBucket } from "./events";
import {
  REAPER_INTERVAL_MS,
  ReaperReports,
  ReapWindow,
  runReaperPass,
} from "./reaper";
import {
  applyHookEvent,
  isGone,
  REMOTE_SIGNAL_LAG_MS,
  signalLagByHost,
  type HostSignalLag,
  type LiveSessionState,
} from "./livestate";
import { Notifier, startedEvents } from "./notify";
import { loadCalibrationHistory, type CalibrationHistory } from "./calibrate";
import {
  emptyGaugeRecord,
  loadWeeklyGaugeRecord,
  sampleWeeklyGauge,
  type WeeklyGaugeRecord,
} from "./weeklygauge";
import { SearchIndex } from "./search";

// ── Re-export shims ──────────────────────────────────────────────────────────
// Import-invisible moves. `src/main.ts` reads `DEFAULT_CALIBRATION_PATH` from
// here; `test/server.test.ts` and `test/timeline-util.test.ts` read the
// transcript collectors, `headScan`, `drainAtMost`, `resolveSourceFile` and
// `newestFileMtimeMs` from here. Keeping the names on this module is what makes
// the extraction a pure move rather than a rename of every call site.
export { drainAtMost } from "./http";
export {
  DEFAULT_CALIBRATION_PATH,
  DEFAULT_RATELIMITS_DIR,
  DEFAULT_WEEKLY_GAUGE_PATH,
  SYNCED_RATELIMITS_SUBDIR,
} from "./limits";
export {
  bucketPromptCosts,
  collectAgentDescriptions,
  collectAgentDetail,
  collectAgentPromptPreview,
  collectAgentPromptPreviews,
  collectAgentSteps,
  collectMainLoopFeed,
  collectSessionEfforts,
  collectSessionPrompts,
  collectSessionTools,
  headScan,
  // The sentinel and its budget travel together: both are part of what
  // `agent=main` means on the wire, and a test reaching for one wants the other.
  MAIN_LOOP_AGENT,
  MAIN_LOOP_BYTE_BUDGET,
  type AgentFileOps,
  type AgentStep,
  type AgentSteps,
  type MainLoopFeed,
  type PromptCost,
  type PromptCostBuckets,
  resolveSourceFile,
  toolSummary,
} from "./transcripts";
export { newestFileMtimeMs } from "./routes";

export interface StartServerOptions {
  /** The (already-open) store to read from and ingest into. */
  store: SqliteStore;
  port?: number;
  host?: string;
  /**
   * Transcript roots to incrementally ingest. Bare strings use the store's
   * default host; `RootConfig`s pin a per-host label (and remote detection) for
   * multi-machine dashboards. Empty disables ingest entirely (used by the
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
  /**
   * Bytes one `agent=main` feed request may read, overriding
   * `MAIN_LOOP_BYTE_BUDGET`.
   *
   * TEST-ONLY, and the reason it has to exist at the server rather than at the
   * collector: no real session is both multi-file and over the 16 MiB cap, so
   * the only way to exercise the truncated envelope the ROUTES publish
   * (`truncation.byBytes`, and the `file-too-large` / partial-read mapping) is
   * to lower the cap under a fixture. Never set in the deployed configuration.
   */
  mainLoopByteBudget?: number;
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
   * File where the seven-day gauge's per-week readings accumulate (see
   * `weeklygauge.ts`). Set, the ingest tick appends a point whenever the
   * reported percentage steps up. Omit (tests) to record nothing.
   */
  weeklyGaugePath?: string;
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
   * `config.repoPaths` — the ledger's repo-key aliases, passed straight through
   * to `/api/pipeline`. See `ServerContext.repoPaths`.
   */
  repoPaths?: Record<string, string>;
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

/** `loadWeeklyGaugeRecord`, degraded to an empty cache when the read fails. */
function tryLoadWeeklyGauge(path: string): WeeklyGaugeRecord {
  try {
    return loadWeeklyGaugeRecord(path);
  } catch (e) {
    console.error(`weekly-gauge record unreadable at boot (will retry on the tick): ${path}`, e);
    return emptyGaugeRecord();
  }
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

  // The seven-day gauge record, held across ticks as a CACHE — enough to answer
  // "is this reading new?" without touching the disk on the ~99% of ticks where
  // it is not. `sampleWeeklyGauge` re-reads the file before it writes, so a
  // second writer or a hand-restore is merged with rather than clobbered.
  const weeklyGaugePath = opts.weeklyGaugePath;
  // An unreadable file throws here rather than being renamed aside (only an
  // unPARSEable one is), so boot starts on an empty cache and the first tick
  // re-reads. A blocked read must not cost the dashboard its startup.
  const weeklyGauge = weeklyGaugePath ? tryLoadWeeklyGauge(weeklyGaugePath) : null;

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

  // The ingest loop's own health, exported on /metrics (see `OpsMetricsInput`).
  // Written by `tick` below, read by the scrape. Milliseconds here, seconds on
  // the wire — Prometheus timestamps are seconds and the conversion belongs at
  // the boundary, not in the accounting.
  const ingestStats = {
    lastSuccessMs: null as number | null,
    lastDurationMs: null as number | null,
    errors: 0,
  };
  const remoteRoots = roots.filter(
    (r): r is RootConfig => typeof r !== "string" && !!r.remote,
  );

  // The search index's own read-only connection on the store's file (see
  // `SearchIndex`). Opened here so the cost is paid once per server rather than
  // per request, and CAUGHT rather than allowed to propagate: a DB that cannot
  // be opened a second time read-only is a reason for `/api/search` to answer
  // 503, not a reason for the dashboard to fail to start.
  //
  // The store's own `db.filename` names the file — `SqliteStore` is handed to
  // this function already open, so its connection is the only record of what it
  // was opened on. The `messages` half of a result (which sessions have usage
  // rows) is handed IN as a function rather than queried by the index, which
  // reads the FTS tables and nothing else.
  let searchIndex: SearchIndex | null = null;
  try {
    searchIndex = new SearchIndex(store.db.filename, (ids) => store.sessionsWithUsage(ids));
  } catch (err) {
    console.warn(
      `[search] could not open a read-only handle on ${store.db.filename}; ` +
        `/api/search will answer 503: ${String((err as Error)?.message ?? err)}`,
    );
  }

  // THE HANDOVER TO `routes.ts`. Everything above this line is state with a
  // lifetime; everything below it is a request. `ServerContext` is the list of
  // what a route may reach — written down, type-checked, and built once, so a
  // route can no longer quietly grow a dependency on a local that happened to
  // be in scope.
  const ctx: ServerContext = {
    store,
    sourceBase,
    mainLoopByteBudget: opts.mainLoopByteBudget,
    rateLimitsDirs,
    fableWeeklyBudgetUSD,
    fableWeeklyOffsetUSD,
    weeklyWindowStartISO,
    calibrationPath,
    calibration,
    heartbeats,
    hostResolver,
    reaperReports,
    eventBucket,
    attachBases,
    ...(opts.repoPaths ? { repoPaths: opts.repoPaths } : {}),
    applyDerived,
    applyReap,
    queueAgentFinish,
    reaperFields,
    lagFor,
    ingestStats,
    remoteRoots,
    searchIndex,
    indexHtml: INDEX_HTML,
  };
  // Built ONCE per server, not per request: the table owns the `/metrics` row
  // cache and the lazily-bundled `/app.js`, so rebuilding it per hit would
  // throw both away every time.
  const routes = makeRoutes(ctx);

  const server = Bun.serve({
    port,
    hostname: host,
    fetch: (req) =>
      handleRequest(req, routes).catch(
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
    // ...and the /api/limits hourly series last of all, on the rows this tick
    // just wrote (see `warmWindowHourly`). It rides HERE, and not on a timer of
    // its own, for the property this call site has and a timer does not: the
    // first tick runs synchronously between `Bun.serve` binding and the first
    // request being handled, so the cold five-week build cannot be raced into a
    // request's first paint. Every later tick is what keeps the weekly rollover
    // and any late-arrival invalidation off the request path too.
    //
    // OUTSIDE the `roots.length` guard above: a pure remote receiver ingests
    // nothing itself, which makes it the host most dependent on the sync job's
    // out-of-process writes — exactly the case that most needs a re-warm.
    warmWindowHourly(store, rateLimitsDirs, new Date(), weeklyWindowStartISO);
    // ...and then the one thing on this tick that WRITES something no rebuild
    // could reproduce: the seven-day gauge's percentage, paired with the spend
    // it was reported against (see `weeklygauge.ts`). Here rather than on a
    // timer of its own for the same reason as the line above — it wants rows
    // this tick's ingest has already written — and after it, because on all but
    // ~100 ticks a week it does nothing at all.
    if (weeklyGauge && weeklyGaugePath) {
      try {
        sampleWeeklyGauge(
          store,
          rateLimitsDirs,
          new Date(),
          weeklyGauge,
          weeklyGaugePath,
          weeklyWindowStartISO,
        );
      } catch (err) {
        // A full disk or an unwritable path must not take the ingest loop down
        // with it: this is a side record, not the dashboard's data.
        console.error("weekly-gauge record failed:", err);
      }
    }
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
      // The store belongs to the caller and is closed by it; this connection is
      // ours, so it is closed here. Leaving it open holds a file handle (and, on
      // a WAL database, a read mark) for the lifetime of the process — which the
      // test suite, which starts and stops many servers, would accumulate.
      searchIndex?.close();
      server.stop(true);
    },
  };
}

// Single self-contained page. Inline CSS, dark-friendly; the JS is served from
// /app.js (bundled from webclient.ts). No CDN, no external assets.
// EXPORTED for test/stylesheet.test.ts and nothing else. The sheet inside this
// string has no compiler — `tsc` sees a string, the browser sees CSS — so the
// only way to assert anything about it in the suite is to hand it over.
export const INDEX_HTML = `<!doctype html>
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
    /* STEP-KIND palette (the agent sheet's ribbon and step rows). Deliberately
       NOT the model palette the timeline draws bars with: this one answers "what
       kind of work", and one page where the same hue means "opus" in one chart
       and "bash" in another is worse than either chart being wrong alone.
       Ported from the campaign's prototype, deleted once the sheet landed.

       CONTRAST IS PART OF THE PALETTE, not a review note on it: a tick's colour
       is the only encoding of "what kind of work" it carries, so a swatch a
       reader cannot separate from the strip behind it is a chart with a missing
       category. Measured against --panel on 2026-08-04 (dark #171b22, light
       #f6f8fa): say 6.06/4.88, bash 6.85/4.74, read 9.75/4.63, edit 11.24/4.77,
       err 5.15/5.03 — and --k-other, the one exception in BOTH themes at 3.80
       dark and 2.85 light, which is the only value that moved. Light takes the
       theme's own --muted (#656d76, 4.93); dark is lifted to #7d868f (4.67),
       short of its --muted so "other" still reads as the quietest kind. */
    --k-say: #4c9aff; --k-bash: #bc8cff; --k-read: #56d4dd;
    --k-edit: #7ee787; --k-other: #7d868f; --k-err: #f85149;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #ffffff; --panel: #f6f8fa; --panel2: #eaeef2; --border: #d0d7de;
      --fg: #1f2328; --muted: #656d76; --accent: #0969da; --accent2: #1a7f37;
      --warn: #9a6700; --danger: #cf222e;
      --warn-bg: #fff8c5; --warn-fg: #7d4e00;
      --k-say: #0969da; --k-bash: #8250df; --k-read: #1b7c83;
      --k-edit: #1a7f37; --k-other: #656d76; --k-err: #cf222e;
    }
  }
  * { box-sizing: border-box; }
  /* Reserve the scrollbar's column whether or not one is showing. The drill-down
     sheet locks the page with overflow:hidden on the body while it is up, which
     takes the vertical scrollbar away — on a classic-scrollbar platform (any
     mouse on macOS, and Windows/Linux always) that hands ~15px back to the
     layout, so the whole page behind the scrim jumps sideways on every open and
     back on every close. "stable" costs the same gutter at all times and nothing
     moves. Overlay-scrollbar setups (a trackpad Mac) never had the shift and are
     unaffected: their scrollbar takes no layout space to reserve. */
  html { scrollbar-gutter: stable; }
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
  /* --- The subagent drill-down SHEET (src/agentsheet.ts) -------------------
     A full-screen overlay, not a panel under the chart: a 200-message agent's
     report has nothing to do with the waterfall's width, and the inline slot it
     replaced pushed the rest of the page down by hundreds of px on every click.
     Both halves are FIXED and mounted inside #app, so the page behind them does
     not move and a route change disposes them with everything else. */
  .agent-scrim { position: fixed; inset: 0; background: rgba(0, 0, 0, .62);
    z-index: 200; }
  /* Three rows: head, ribbon, body. The ribbon's row is auto-sized and its slot is
     EMPTY for an agent with no steps, which collapses it to nothing — no border,
     no gap, nothing that reads as a chart that failed to draw. */
  .agent-sheet { position: fixed; inset: 2.2vh 2.2vw; z-index: 201;
    display: grid; grid-template-rows: auto auto minmax(0, 1fr);
    background: var(--bg); border: 1px solid var(--border); border-radius: 12px;
    overflow: hidden; box-shadow: 0 24px 70px rgba(0, 0, 0, .55); }
  /* The live region (agentsheet.ts sheetStatus). Absolutely positioned so it
     takes no grid row, and clipped rather than display:none — a hidden live
     region is not announced at all, which is the one thing it exists to do. */
  .sheet-status { position: absolute; width: 1px; height: 1px; overflow: hidden;
    clip-path: inset(50%); white-space: nowrap; }
  /* The dialog takes focus on open (tabindex="-1"); a focus ring around the
     whole viewport-sized box says nothing and looks like a rendering fault. */
  .agent-sheet:focus { outline: none; }
  .sheet-head { display: flex; align-items: flex-start; gap: 14px;
    padding: 12px 16px 10px; border-bottom: 1px solid var(--border);
    background: var(--panel); }
  .sheet-title { flex: 1; min-width: 0; }
  /* One visual row, TWO nodes: an <h2> holding the agent's identity (the dialog's
     heading and what aria-labelledby names) and, beside it, anything that must
     NOT be part of the dialog's accessible name — today the error pill, which
     arrives with the detail and would otherwise rename the dialog mid-read,
     duplicating what the live region has just announced. Both are flex children
     of the same wrapper, so nothing about the look moves.
     The h2's own margin, weight and size are restated because every CHILD sets
     its own size and an h2's 0.83em margins would push the stat strip down for
     nothing. */
  .sheet-title-row, .sheet-heading { display: flex; align-items: baseline; gap: 8px;
    flex-wrap: wrap; margin: 0; font-size: 13px; font-weight: 400; }
  .sheet-title-row .agent-type { font-size: 15px; }
  /* Facts the timeline span already carries, so a deep-linked sheet has them
     before its own fetch lands. Wraps rather than scrolls: a narrow window gets
     two rows of stats, not a clipped one. */
  .sheet-stats { display: flex; gap: 20px; flex-wrap: wrap; margin-top: 7px; }
  .sheet-stat .k { font-size: 9.5px; text-transform: uppercase; letter-spacing: .06em;
    color: var(--muted); }
  .sheet-stat .v { font-size: 14px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .sheet-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
  .sheet-btn { font: inherit; font-size: 11.5px; line-height: 1; padding: 6px 10px;
    border-radius: 6px; cursor: pointer; background: var(--panel2);
    border: 1px solid var(--border); color: var(--fg); }
  /* :hover folded into the shared small-button rule further down, with
     .show-more, .copy-btn and .expand-btn — this one lit border-color alone
     while every other small outline button on the page also lifts its text to
     --fg, so the sheet's buttons were the only ones that half-responded. */
  /* The selected layout. Same treatment as .tab.active — a filled --border chip
     in foreground ink — and NOT the accent fill it replaced: white-on-accent was
     the one hardcoded colour left in the sheet, and in the dark theme it
     measured 2.85:1 against #4c9aff, under the 4.5:1 floor for 11.5px text. */
  .sheet-btn.on { background: var(--border); border-color: var(--border);
    color: var(--fg); font-weight: 600; }
  /* Both layouts, for an agent whose feed could not be read (or one still
     loading): there is nothing to lay out either way. Rendered rather than
     hidden so the pair still reads as a choice that exists, and clearly dead so
     it is not a broken one.
     aria-disabled AND NOT disabled, because the reason is in the title and
     a disabled button is not focusable — so the one sentence explaining why
     the control is dead was reachable with a pointer and by no other means.
     agentsheet.ts's handler no-ops on the same attribute. The :disabled half
     stays: nothing sets it today, and a rule that only half-covers the state
     would be worse than either. */
  .sheet-btn:disabled, .sheet-btn[aria-disabled="true"] { opacity: .45; cursor: default; }
  .sheet-x { font-size: 15px; padding: 4px 9px; }
  /* Errors, as the one thing in this header a reader might act on. Not a stat:
     four errors among 198 tool calls is invisible as the fourth number in a
     strip of eight. The border is mixed toward --border so the pill does not
     read as a solid red block at 10.5px in either theme. */
  .pill-err { color: var(--danger);
    border-color: color-mix(in srgb, var(--danger) 45%, var(--border)); }
  /* --- The step RIBBON (src/ribbon.ts does the geometry) -------------------
     One tick per step across the sheet's full width: the whole answer to "226
     steps and I can see no trace of them". Colour is work kind, height is
     duration (sqrt-scaled), and T re-spaces the same ticks by real time so the
     idle gaps show. */
  .ribbon-wrap { padding: 8px 16px 9px; border-bottom: 1px solid var(--border);
    background: var(--panel); }
  .ribbon-top { display: flex; align-items: center; gap: 10px; margin-bottom: 5px;
    font-size: 11px; color: var(--muted); flex-wrap: wrap; }
  .ribbon-legend { display: flex; gap: 12px; font-size: 10.5px; margin-left: auto; }
  .ribbon-legend i { display: inline-block; width: 8px; height: 8px;
    border-radius: 2px; margin-right: 4px; }
  /* Row 4 of the empty-state table, in the legend's place: a narration-only
     agent's ribbon can only ever be one colour, so six swatches would be six
     promises it cannot keep. */
  .ribbon-none { margin-left: auto; font-style: italic; }
  .ribbon { position: relative; height: 34px; display: flex; align-items: flex-end;
    gap: 1px; overflow: hidden; }
  /* Time mode positions every tick absolutely, so the flex row goes away. */
  .ribbon.ribbon-time { display: block; }
  /* max-width keeps a 12-step agent from rendering as a row of 100px slabs, and
     keeps ribbon LENGTH comparable between agents — a short agent's ribbon
     visibly stops short of a long one's instead of both filling the width.
     min-width is the floor the bucketing in ribbon.ts is computed against. */
  .tick { flex: 1 1 0; min-width: 2px; max-width: 12px; border-radius: 1px 1px 0 0;
    opacity: .82; cursor: pointer; }
  .ribbon.ribbon-time .tick { position: absolute; bottom: 0; }
  .tick:hover, .tick.sel { opacity: 1; outline: 1px solid var(--fg); }
  /* The step-kind palette, shared by the ticks, the legend swatches and the
     dots on the step rows — one class, so a tick and its row cannot disagree. */
  .k-say { background: var(--k-say); }
  .k-bash { background: var(--k-bash); }
  .k-read { background: var(--k-read); }
  .k-edit { background: var(--k-edit); }
  .k-other { background: var(--k-other); }
  .k-err { background: var(--k-err); }
  /* --- The STORY: chapters, folded runs, two rails (src/agentsheet.ts) -----
     Three columns inside the sheet's one BODY scroll container. The rails are
     STICKY, and they are also scrollers in their own right: sticky +
     align-self:start pins them while the feed travels, and a 78-chapter outline
     or a 40-file list is taller than the viewport, so each gets its own
     max-height + overflow-y rather than being clipped by the sticky box. Two
     bounded rail scrollers beside the body's, and no third: nothing INSIDE the
     feed scrolls (the one exception is a fetched call's output, .step-expand
     .md-pre, which can be 100k characters on its own). */
  .agent-detail.story-layout { max-width: 1500px; }
  .story { display: grid; grid-template-columns: 190px minmax(0, 1fr) 270px;
    gap: 0 24px; }
  /* An agent whose only narration IS its report folds to zero chapters and gets
     no outline node at all — so the column it would have sat in must go too, or
     the feed starts 214px in from nothing. */
  .story.story-solo { grid-template-columns: minmax(0, 1fr) 270px; }
  .story-outline, .story-rail { position: sticky; top: 0; align-self: start;
    max-height: calc(100vh - 240px); overflow-y: auto; }
  .story-outline { border-right: 1px solid var(--border); padding-right: 8px; }
  .out-more { font-size: 11px; padding: 5px 8px; }
  .story-feed { min-width: 0; }
  .story-lbl { margin-top: 20px; }
  .out-item { display: block; width: 100%; text-align: left; padding: 4px 8px 4px 7px;
    font: inherit; font-size: 11.5px; line-height: 1.35; color: var(--muted);
    background: none; border: 0; border-left: 2px solid transparent; cursor: pointer; }
  .out-item:hover { color: var(--fg); background: var(--panel); }
  .out-item.on { color: var(--fg); background: var(--panel);
    border-left-color: var(--accent); }
  .out-item .n { font-variant-numeric: tabular-nums; margin-right: 6px; }
  /* scroll-margin, because the outline scrolls INTO the body's scrollport and
     a chapter landing flush against the top edge reads as clipped. */
  .chapter { margin-bottom: 20px; scroll-margin-top: 8px; }
  .chapter-say { border-left: 2px solid var(--k-say); padding-left: 12px; }
  /* The 15.3% of agents that call a tool before they say anything: the run below
     belongs to no narration, and an unlabelled run under the previous chapter's
     prose would read as if it did. */
  .chapter-lead { border-left: 2px solid var(--border); padding-left: 12px;
    font-size: 10.5px; text-transform: uppercase; letter-spacing: .06em;
    color: var(--muted); }
  .run { border: 1px solid var(--border); border-radius: 8px; background: var(--panel);
    margin-top: 9px; overflow: hidden; }
  .run-head { display: flex; align-items: center; gap: 9px; width: 100%;
    padding: 6px 10px; background: none; border: 0; color: var(--fg); font: inherit;
    font-size: 12px; text-align: left; cursor: pointer; }
  .run-head:hover { background: var(--panel2); }
  .run-head .chev { color: var(--muted); width: 9px; flex-shrink: 0; }
  .run-chip { flex: 1; min-width: 0; color: var(--muted); overflow-wrap: anywhere; }
  .run-errs { color: var(--danger); }
  /* Tool time, and it carries a title saying so: it sits inches from .run-t,
     which is a WALL-CLOCK offset, and nothing else on the row distinguishes
     them. A dotted underline is the affordance that there is something to hover. */
  .run-dur { text-decoration: underline dotted; text-underline-offset: 3px;
    text-decoration-color: var(--border); }
  .run-t { color: var(--muted); font-size: 11px; flex-shrink: 0;
    font-variant-numeric: tabular-nums;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  /* The run's texture at a glance, in the ribbon's palette — so a folded run
     still shows whether it was eight reads or eight failures. Past 60 calls the
     marks BUCKET (agentsheet.ts, on ribbon.ts's 'representative'), so the strip
     is the same width for a 2-call run and a 198-call one. */
  .swatches { display: flex; gap: 2px; flex-shrink: 0; }
  .swatches i { width: 4px; height: 13px; border-radius: 1px; }
  .run-steps:not(:empty) { border-top: 1px solid var(--border); }
  /* A step row is a BUTTON (it opens the call), so every inherited button look
     has to be undone before it can look like a row. */
  .step-row { display: flex; align-items: baseline; gap: 8px; width: 100%;
    padding: 3px 10px; background: none; border: 0; color: var(--fg); font: inherit;
    font-size: 12.5px; line-height: 1.45; text-align: left; cursor: pointer; }
  .step-row:hover { background: var(--panel2); }
  .step-dot { width: 7px; height: 7px; border-radius: 2px; flex-shrink: 0;
    align-self: center; }
  .step-t { color: var(--muted); font-size: 11px; flex-shrink: 0;
    font-variant-numeric: tabular-nums;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .step-tool { font-size: 11px; flex-shrink: 0; }
  /* ONE LINE, clipped: a tool summary is often a whole shell command, and a run
     of 28 wrapped ones is a wall. The full text is one click away. */
  .step-what { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis;
    white-space: nowrap; font-size: 11.5px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .step-r { color: var(--muted); font-size: 10.5px; flex-shrink: 0;
    font-variant-numeric: tabular-nums; }
  .step-row.step-err { background: color-mix(in srgb, var(--danger) 9%, transparent); }
  .step-flag { color: var(--danger); font-size: 10px; text-transform: uppercase;
    letter-spacing: .04em; flex-shrink: 0; }
  /* The open call: input and result at full length, indented under their row. */
  .step-expand { padding: 4px 12px 12px 34px; background: var(--panel2); }
  .step-lbl { font-size: 9.5px; text-transform: uppercase; letter-spacing: .06em;
    color: var(--muted); margin: 8px 0 4px; }
  .step-lbl-err { color: var(--danger); }
  .step-lbl-n::before { content: " · "; }
  .step-path { font-size: 10.5px; margin-top: 6px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  /* The ONE exception to "the body is the only scroller": a fetched call carries
     up to 100k chars of input and 100k of result, and letting a single grep dump
     push 30 screens between two step rows loses the run entirely. Bounded here
     and nowhere else — the report card's own fences flow with the body. */
  .step-expand .md-pre { max-height: 320px; overflow-y: auto; }
  /* The report card: pinned at the top of the feed, clamped by HEIGHT rather
     than by characters — cutting rendered markdown at 2,000 source chars cuts
     inside fenced blocks, and a fence that never closes swallows the rest. */
  .card { border: 1px solid var(--border); border-radius: 9px; background: var(--panel);
    overflow: hidden; }
  .card-head { display: flex; align-items: center; justify-content: space-between;
    gap: 8px; padding: 7px 12px; border-bottom: 1px solid var(--border);
    background: var(--panel2); }
  .card-head .agent-block-label { margin-bottom: 0; }
  .card-head .show-more { margin-top: 0; }
  .card-body { padding: 11px 14px; }
  /* --- The MAIN LOOP's prompt chapters (agentsheet.ts renderPromptHead) ------
     The main row's story is cut at every typed prompt, and a prompt boundary
     outranks the narration boundaries under it: a chapter heading is a 2px
     --k-say rule beside prose, and a whole run of those can sit inside ONE
     prompt window. So this is the only thing in the feed with a filled box and
     an accent edge. */
  .prompt-chapter { margin: 26px 0 4px; padding: 9px 12px; border-radius: 9px;
    border: 1px solid var(--border); border-left: 3px solid var(--accent);
    background: var(--panel2); scroll-margin-top: 8px; }
  .story-feed > .prompt-chapter:first-child { margin-top: 0; }
  .pc-meta { display: flex; align-items: center; gap: 8px; font-size: 11px;
    color: var(--muted); margin-bottom: 6px; }
  .pc-meta .pill { margin: 0; }
  .pc-n { font-variant-numeric: tabular-nums; font-weight: 600; color: var(--fg); }
  .pc-t { font-variant-numeric: tabular-nums;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  /* Pushed to the far end, where the stat strip and the prompts panel both put
     money — and absent entirely when the cost could not be attributed. */
  .pc-cost { margin-left: auto; font-variant-numeric: tabular-nums; }
  /* The prompt AS TYPED: monospace and pre-wrap, because it is the reader's own
     text and its line breaks are part of what they wrote. */
  .pc-text { font-size: 12.5px; line-height: 1.5; white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .pc-more { font-size: 11px; margin-top: 4px; }
  /* The window's whole run, summed — same words a .run-chip uses, one level up,
     so .run-errs and .run-dur inside it keep their treatment. */
  .pc-chip { display: block; margin-top: 7px; font-size: 11.5px; color: var(--muted);
    overflow-wrap: anywhere; }
  /* The main loop's answer, closing the chapter — a .card with the report card's
     own .card-head bar and no expand button in it (the reply is capped at 4k on
     the wire, so there is nothing to expand to). */
  .reply-card { margin: 10px 0 6px; }
  /* The reply's own 4k cut. NOT .prompt-cut: that one carries the Prompts
     panel's 18px twisty indent, which inside the sheet pushed this line out
     from under the prose it is about. */
  .pc-cut { font-size: 11px; margin-top: 4px; }
  /* THE USUAL CASE, and the reason the card above is usually absent: the reply
     IS the window's last narration chapter, so that chapter wears the label
     instead of the prose being printed twice.
     WEIGHT AND NOT COLOUR, which was the first attempt: --k-say and --accent are
     the same hex in BOTH themes (#0969da light, #4c9aff dark), so recolouring
     this edge was a rule that rendered nothing while claiming the chapter looked
     different. The label above it is the affordance; the heavier rule is what
     makes a window's closing beat findable while scrolling past it. */
  .chapter-reply > .chapter-say { border-left-width: 4px; padding-left: 10px; }
  .pc-reply-lbl { margin-bottom: 4px; padding-left: 14px; }
  .card-body.clamped { max-height: 300px; overflow: hidden; position: relative; }
  .card-body.clamped::after { content: ""; position: absolute; left: 0; right: 0;
    bottom: 0; height: 56px; pointer-events: none;
    background: linear-gradient(transparent, var(--panel)); }
  /* --- Rendered markdown (agentsheet.ts renderMarkdown — NODES, never HTML) */
  /* 'anywhere' and not 'break-word', the same choice .step-what makes: agent
     prose is full of unbroken absolute paths, and a 228-char one inside a code
     span (the real report of agent a5e50c2c) drew a 1358px line in a 789px card
     whose .card overflow is hidden — so the tail was not scrollable, it was
     GONE. 'anywhere' also shrinks min-content, which is what keeps the grid
     column from being pushed wide by a single path. */
  .md { font-size: 13.5px; line-height: 1.6; overflow-wrap: anywhere; }
  .md p { margin: 0 0 9px; }
  .md p:last-child, .md .md-list:last-child, .md .md-pre:last-child { margin-bottom: 0; }
  /* #-###### land as h3-h6 (the sheet's own h2 is the dialog's heading), so the
     sizes are restated here rather than inherited from the document's scale.
     FOUR DISTINCT SIZES: every level below ## used to render as one h5, which
     flattened a report's whole structure into a single weight. */
  .md .md-h { font-weight: 650; margin: 13px 0 5px; }
  .md h3.md-h { font-size: 15px; }
  .md h4.md-h { font-size: 13.5px; }
  .md h5.md-h { font-size: 12.5px; }
  .md h6.md-h { font-size: 11.5px; color: var(--muted);
    text-transform: uppercase; letter-spacing: .05em; }
  .md .md-h:first-child { margin-top: 0; }
  .md .md-list { margin: 0 0 9px; padding-left: 20px; }
  .md li { margin: 2px 0; }
  .md em { font-style: italic; }
  /* A thematic break inside a card that is already bordered — a hairline and a
     lot of air, not a second border. */
  .md .md-hr { border: 0; border-top: 1px solid var(--border); margin: 14px 0; }
  .md code, .step-expand code { background: var(--panel2); padding: 1px 4px;
    border-radius: 3px; font-size: 11.5px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .md a { color: var(--accent); }
  .md-pre { position: relative; margin: 0 0 9px; padding: 9px 11px; background: var(--bg);
    border: 1px solid var(--border); border-radius: 6px; white-space: pre-wrap;
    overflow-wrap: anywhere; font: 11.5px/1.5 ui-monospace, SFMono-Regular, Menlo,
    Consolas, monospace; }
  /* The fence's info string, printed from the attribute the renderer set. CSS
     'content' renders TEXT — there is no markup path here either — and this is
     what keeps a fence's info string from being the one character run in a report that
     silently disappears. */
  .md-pre[data-lang]::before { content: attr(data-lang); position: absolute;
    top: 0; right: 0; padding: 1px 7px; font-size: 9.5px; letter-spacing: .04em;
    color: var(--muted); background: var(--panel2);
    border-radius: 0 5px 0 5px; pointer-events: none; }
  .md-pre[data-lang] { padding-top: 15px; }
  /* A pipe table, held preformatted so its columns still line up. Not a code
     block: no fence, no background, just the monospace and the line breaks that
     make it readable at all. */
  .md-table { background: none; border-style: dashed; overflow-x: auto;
    white-space: pre; overflow-wrap: normal; }
  /* Past MD_PARSE_MAX the tail is printed rather than parsed. Same treatment as
     the table: the text is all there, it simply has no markup applied. */
  .md-tail { background: none; border-style: dashed; }
  .md pre code, .md-pre code { background: none; padding: 0; }
  /* --- The right rail's standing facts ------------------------------------ */
  .rail-block { margin-bottom: 18px; }
  .rail-block .agent-tools { margin-top: 0; }
  .rail-none { font-style: italic; margin-top: 0; font-size: 12px; }
  .rail-sub { color: var(--muted); font-size: 11px; margin-bottom: 5px; }
  .rail-files { font-size: 11.5px; }
  .file-row { display: flex; gap: 8px; align-items: baseline; padding: 1px 0; }
  .file-p { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis;
    white-space: nowrap;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .file-c { color: var(--muted); flex-shrink: 0; font-variant-numeric: tabular-nums; }
  /* Tick → the story. The page does not scroll for this (the body does), so the
     flash lands on what the reader is being taken to: a step row, the chapter a
     narration tick belongs to, or the report card for the one narration the fold
     drops (the trailing chapter that IS the report). */
  .step-row.step-flash, .chapter.step-flash, .report-card.step-flash {
    animation: step-flash 1.2s ease-out 1; }
  @keyframes step-flash {
    from { background: color-mix(in srgb, var(--accent) 30%, transparent); }
    to { background: transparent; }
  }
  /* Directly below the rule it cancels — equal specificity, so source order is
     what decides (the prompt-row flash learned this the hard way).
     The highlight it leaves behind is PERMANENT on purpose: with no animation to
     say "this one", a reader who asked for no motion still needs a durable "you
     are here" on what the tick took them to. It clears when the next tick is
     clicked (revealStep drops .step-flash from everything else). */
  @media (prefers-reduced-motion: reduce) {
    .step-row.step-flash, .chapter.step-flash, .report-card.step-flash {
      animation: none; background: color-mix(in srgb, var(--accent) 14%, transparent); }
  }
  /* ONE COLUMN under 1100px, where 190 + 270 of rail leaves the feed 500px and a
     28-call chip wraps to three lines. The outline goes rather than stacking: 27
     chapter links above the report would bury the thing the sheet opened for,
     and every one of them is a heading the reader can simply scroll to. The
     RAIL stays, under the feed, because its counts are findable nowhere else. */
  @media (max-width: 1100px) {
    .story { grid-template-columns: minmax(0, 1fr); }
    .story-outline { display: none; }
    .story-rail { position: static; max-height: none; overflow: visible;
      border-top: 1px solid var(--border); padding-top: 14px; margin-top: 18px; }
  }
  /* --- The LOG: one flat filterable list, the report sticky beside it -------
     The second layout (agentsheet.ts renderLog), chosen by the Story/Log pair in
     the header and remembered through pref.ts. Two columns inside the same body
     scroller the Story uses: the list travels and the side column is PINNED,
     because the report is the question every row is being read against and 226
     rows would take it off screen after the first one. The side column scrolls
     in its own right for the same reason the Story's rails do — a report plus a
     40-file rail plus a delegation prompt is taller than the viewport. */
  .agent-detail.log-layout { max-width: 1500px; }
  .log { display: grid; grid-template-columns: minmax(0, 1fr) 420px; gap: 0 24px; }
  .log-list { min-width: 0; }
  /* THE SIDE COLUMN IS FIRST IN THE DOM, and order is what puts it second on
     screen here. Reading order and focus order are the document's, not the
     grid's (WCAG 1.3.2 / 2.4.3): with the list first in the DOM the report's own
     expand button was focus stop 233 of 236 — a keyboard reader Tabbed through
     226 step rows to reach the thing the sheet was opened for. Under 1100px the
     override goes and the two agree again, with the report on top, which is the
     order the Story already reads in. */
  .log-side { position: sticky; top: 0; align-self: start; order: 1;
    max-height: calc(100vh - 240px); overflow-y: auto;
    border-left: 1px solid var(--border); padding-left: 16px; }
  /* Scoped to the rail rather than to the column (it was .log-side .rail-block,
     which named a class that had no rule anywhere while a test pinned it): the
     only rail blocks in the side column are the ones inside .log-rail, so the
     two selectors match the same nodes and this one says which node it means. */
  .log-rail .rail-block { margin-top: 18px; }
  /* The response gave up on previews partway (STEP_TEXT_BUDGET) — ONE sentence,
     one class, both layouts (agentsheet.ts PREVIEWS_CUT). */
  .previews-cut { font-size: 11.5px; margin-top: 8px; }
  /* The chips travel with the list rather than scrolling off it: which filter is
     in force is the whole explanation for a list that is four rows long, and
     scrolling to row 200 must not take it away. The background is the sheet's
     own --bg so rows pass UNDER the row instead of through it.
     The -16px/16px pair is the body's own padding, paid back: a sticky child
     pins to the scroller's CONTENT box, so at top 0 that 16px stayed above the
     chips and rows scrolled through the sliver (measured, 2026-08-04). */
  .log-filters { position: sticky; top: -16px; z-index: 1; display: flex; gap: 6px;
    flex-wrap: wrap; align-items: center; background: var(--bg);
    padding: 16px 0 8px; }
  /* A chip is a flex row of LABEL + count so the label can ellipsize on its own:
     an MCP server names its own tools, and the widest in this corpus
     (mcp__claude-in-chrome__read_console_messages, 41 chars) drew a 260px chip
     that pushed the count out of a 350px strip. The full name stays in title.
     The label colour is mixed toward --fg rather than left at --muted: at 11px
     the floor is 4.5:1 and plain --muted measured 5.07:1 dark but 4.50:1 light,
     which is the line itself. The mix moves in the RIGHT direction in both
     themes at once (lighter on dark, darker on light) — 5.98:1 and 5.31:1,
     measured 2026-08-04 against --panel2. */
  .log-chip { font: inherit; font-size: 11px; line-height: 1; padding: 5px 9px;
    border-radius: 6px; cursor: pointer; background: var(--panel2);
    border: 1px solid var(--border); flex-shrink: 0;
    color: color-mix(in srgb, var(--muted) 85%, var(--fg));
    display: inline-flex; align-items: baseline; max-width: 190px; }
  .log-chip .l { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* The live filter, in the same filled --border chip the layout buttons and the
     page's tabs use — one look for "this is the one that is on". */
  .log-chip.on { background: var(--border); color: var(--fg); font-weight: 600; }
  /* NO OPACITY. .8 over the label put the count at 3.78:1 dark and 3.12:1
     light — the count is the number the chip exists to state, and it was the
     only text in the row under the floor. It inherits the label's colour now,
     which is measured above. */
  .log-chip .n { margin-left: 5px; font-variant-numeric: tabular-nums; }
  .log-hint { font-size: 11px; margin-left: 4px; }
  /* The chips and the rows are controls inside a dialog that manages focus, and
     they were the two left on the UA ring while .srow and .tl-click carry the
     accent one. Same ring, so "where am I" looks the same everywhere. */
  .log-chip:focus-visible, .step-row:focus-visible {
    outline: 2px solid var(--accent); outline-offset: 1px; }
  /* The chip row is STICKY, so a row Shift+Tabbed back to lands underneath it
     unless the focus scroll is told to clear it. MEASURED, not derived: the
     top:-16px pays back the body's own padding, so the row pins FLUSH with the
     scrollport top and its whole 47px overhangs (2026-08-04, 1440px, Chromium —
     rows 105-107 were fully obscured, and a 38px margin still left 9px of the
     row underneath). 52 is that 47 plus five of air. ONE VALUE COVERS BOTH
     WIDTHS: under 560px the strip stops wrapping (below), so the row is 43px
     there — shorter, not taller, measured at 390px. */
  .log-list .step-row { scroll-margin-top: 52px; }
  /* A narration row. The agent's own voice, in the ribbon's say colour and in the
     BODY font — a sentence set in the same monospace as a shell command reads as
     one, and the Log is the only place the two kinds share a list. */
  .step-row.step-say .step-say-what { font-family: inherit; color: var(--k-say); }
  /* ONE COLUMN under 1100px, on the Story's own breakpoint — and the side column
     drops back to its DOM position, which is first. In the Story the report is
     already at the top of the feed and the rail is a footnote; in the Log the
     report lives in that column, and stacking it after the list would bury the
     thing the sheet was opened for under every step of the run. */
  @media (max-width: 1100px) {
    .log { grid-template-columns: minmax(0, 1fr); }
    .log-side { order: 0; position: static; max-height: none; overflow: visible;
      border-left: 0; padding-left: 0; border-bottom: 1px solid var(--border);
      padding-bottom: 16px; margin-bottom: 16px; }
  }
  /* THE SHEET'S PRIMARY SCROLL CONTAINER — the head stays put above it, and the
     body's own scrollTop is what a "show more" restores. Focusable
     (tabindex="0" in agentsheet.ts) because a scroll container that is not
     focused is a scroll container the keyboard cannot drive.
     ONE STATED EXCEPTION, and it is the STICKY columns: .story-outline,
     .story-rail and .log-side are pinned beside a feed that travels, which means
     they cannot be scrolled BY the body — and each can be taller than the
     viewport (a 78-chapter outline; a report + 40-file rail + a delegation
     prompt at 3,245px inside a 660px port). Pinned and unscrollable is content
     that cannot be reached at all, so each carries its own max-height +
     overflow-y, .log-side is focusable on the same argument as this node, and
     paintBody saves and restores its scrollTop alongside this one. */
  .sheet-body { overflow-y: auto; padding: 16px 22px 40px; }
  /* Everything that is NOT one of those columns must not scroll on its own.
     .prompt-body caps at 60vh with its own scrollbar for the prompts panel,
     where it is one row among many in a scrolling page; in here that made a
     25,700-char report a 540px porthole inside a 770px box that had nothing to
     scroll, and every "show more" reset the INNER scroller, losing the reader's
     place. (The other exception is a fetched call's output, .step-expand
     .md-pre, which can be 100k characters on its own.) */
  .sheet-body .prompt-body { max-height: none; overflow: visible; }
  /* Centred, not left-pinned: the sheet is 95vw, so at 1500px the 900px column
     sat against the left edge under 511px of dead margin. */
  .agent-detail { max-width: 900px; margin-inline: auto; }
  /* Nothing-to-show copy: the reason a prompt or a report is missing. Sits at
     body font size rather than in fine print — when it is all there is, it is
     the answer, not a footnote. */
  .agent-empty { color: var(--muted); margin-top: 8px; }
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
  /* NARROW WINDOWS: give the head back to the body. The stat strip wraps (see
     .sheet-stats), and on a phone-width viewport five stats at a 20px gap wrap
     to five stacked rows — measured at 390px, a 382px head inside a 765px sheet,
     so HALF the overlay was chrome and the report the reader opened got the
     rest. Tighter gaps and label/value on one line put it back to ~200px without
     dropping a single number. */
  @media (max-width: 560px) {
    .sheet-head { padding: 10px 12px 8px; gap: 6px; flex-wrap: wrap; }
    /* The five buttons are 213px wide and never shrink, so at 390px they left
       the title column 126px: the title wrapped to three lines and every stat
       took a row of its own. On their own row (and above, where a sheet's close
       control belongs on a phone) the title and stats get the full width. */
    .sheet-actions { order: -1; width: 100%; justify-content: flex-end; }
    /* Label and value on one line rather than stacked, at a tighter gap: five
       stats then fit two rows instead of five. Nothing is dropped — every
       number the wide layout states is still stated. */
    .sheet-stats { gap: 3px 14px; margin-top: 4px; }
    .sheet-stat { display: flex; align-items: baseline; gap: 5px; }
    .sheet-stat .v { font-size: 12.5px; }
    /* The ribbon gives up height too, and the legend goes: six swatches at
       390px wrap to three rows of chrome above a 24px chart. The caption stays
       — it is the line that says whether a tick is one step or three. */
    .ribbon-wrap { padding: 6px 10px 7px; }
    .ribbon { height: 22px; }
    .ribbon-legend { display: none; }
    /* The body's 22px side padding is 11% of a 390px sheet. The story needs it
       back: a step row is a five-column flex line and the expansion under it is
       already indented 34px. */
    .sheet-body { padding: 12px 10px 30px; }
    .step-expand { padding-left: 14px; }
    /* …which is the padding the chip row pays back, so it moves with it.
       ONE LINE THAT SCROLLS SIDEWAYS, rather than a wrapping block. The row is
       sticky, so whatever it costs it costs on every screen of the list: at
       390px the 7-chip acceptance agent wrapped to 3 lines (113px, 16% of the
       scrollport) and a 14-tool agent to 6 (36%). One strip is 47px whatever the
       agent, and the chips past the edge are a swipe away instead of a wall.
       The hint goes — it is advice, and it was the widest item in the strip. */
    .log-filters { top: -12px; padding-top: 12px;
      flex-wrap: nowrap; overflow-x: auto; }
    .log-hint { display: none; }
  }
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
  .expand-btn:hover, .show-more:hover, .copy-btn:hover, .tl-effort-toggle:hover,
  .log-chip:hover, .sheet-btn:hover:not(:disabled):not([aria-disabled="true"]) {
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
  /* The grid itself. There is no free-standing variant to be a base for:
     limitCard() is reached only from renderLimits, which always renders inside
     .limits-panel, so the card's own box (background, border, radius) is
     declared once down there rather than here and overridden there. */
  .limit-cards { display: grid; margin: 0 0 8px; }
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
  /* A card's burn-up chart, which stands in for .limit-track on all three.
     Stretched to the card (preserveAspectRatio: none), so its height is fixed
     here and its width is whatever the grid gives it — no measuring pass. */
  .when { display: block; width: 100%; overflow: visible; }
  .when-wrap { margin-top: 1px; }
  /* Weekday / hour ticks. Each cell's flex-grow is set inline to that period's
     real share of the window (whenAxis in webclient.ts) — the window is
     reset-to-reset, so its first and last cells are PARTIAL and equal cells
     would drift off the gridlines. basis:0 so grow alone decides the widths. */
  .when-axis { display: flex; color: var(--muted); font-size: 9.5px;
    letter-spacing: .04em; margin-top: 1px; }
  .when-axis span { flex-basis: 0; min-width: 0; text-align: center;
    overflow: hidden; }
  .when-axis .when-today { color: var(--fg); }
  /* The current cell when it is too narrow to carry its label (whenAxis blanks
     those — a two-digit hour in a box narrower than itself is clipped on both
     sides). .when-today is a text COLOUR and so draws nothing at all on an
     empty cell; this gives it a mark instead. align-self keeps it a 2px rule on
     the labels' baseline rather than a full-height block, which at 17px wide
     read as a blob beside the letterforms next to it. */
  .when-axis .when-tick { align-self: flex-end; height: 2px;
    background: var(--fg); opacity: .75; border-radius: 1px; }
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
  /* Top row (layout 1D): LIVE beside the by-model chart, equal height. Same
     gap/margin-bottom rationale as .row2 above — one 16px rhythm for every gap
     in the overview, horizontal or vertical, top-of-page or between rows. */
  .row-top { display: grid; grid-template-columns: 1fr 1fr; gap: 16px;
    align-items: stretch; margin-bottom: 16px; }
  /* A FLOOR, because the row is now sized by the live panel and the live panel
     is short when nothing much is running: one session and a subagent is
     ~325px, which left the by-model chart with ~250px of plot against the ~420
     it had when the limits block set the height. The floor costs the live panel
     some slack on a quiet afternoon and costs nothing at all on a busy one —
     it binds from below only. Not applied to the stacked layout, where neither
     panel is holding the other up. */
  @media (min-width: 1101px) { .row-top { min-height: 420px; } }
  /* No live panel (nothing beating, or it hasn't arrived yet — repaintLive
     prepends into this row): the chart is the ONLY child and takes the whole
     row rather than sitting in half of one beside a gap. :has() so the row
     corrects itself the moment the panel is inserted or removed, without a
     re-render. */
  .row-top:has(> :only-child) { grid-template-columns: 1fr; }
  /* The one cost of pairing two variable-height panels: a burst of sessions
     would otherwise stretch the row — and with it the chart — to whatever LIVE
     is that minute. It scrolls inside itself instead. The cap is generous
     enough that the common 2-4 sessions never reach it, and only applies where
     the pairing exists: on a narrow screen the row is a stack and the panel is
     free to be as tall as it likes. */
  .row-top .live-panel { max-height: 460px; overflow-y: auto; }
  @media (max-width: 1100px) {
    .row-top { grid-template-columns: 1fr; }
    .row-top .live-panel { max-height: none; overflow-y: visible; }
    /* Stacked: there is no ratio to drag, and the handle would be a 16px sliver
       between two full-width panels. The custom properties set on the row by
       split.ts are simply never read down here. */
    .split-handle { display: none; }
  }
  /* THE DRAGGABLE SPLIT (split.ts). The divider is a real grid item in a third,
     fixed-width column, so the row's gap goes to 0 and the handle IS the gap —
     one 16px rhythm either way. Only inside the desktop query: the fractions are
     custom properties precisely so the stacked layout above can ignore them,
     which an inline grid-template-columns could not have allowed. The fallbacks
     make the rule correct on its own if a class is ever set without them. */
  @media (min-width: 1101px) {
    /* The 16px is SPLIT_HANDLE_PX in split.ts and CHART_COLUMN_GAP in
       webclient.ts — three spellings that must agree, because the handle
       REPLACES the row's gap (hence gap:0) and the chart's width estimate is
       only unchanged while it costs exactly what that gap did. The sheet is a
       template literal but is written as literal CSS, so this one stays a
       number and the other two carry the pointer back here. */
    .row-top.is-split { gap: 0;
      grid-template-columns: var(--split-a, 1fr) 16px var(--split-b, 1fr); }
  }
  /* The hit area is the whole 16px column; the visible line is 2px in the middle
     of it, so the divider reads as the gap it replaced until you approach it. */
  .split-handle { cursor: col-resize; position: relative; align-self: stretch;
    touch-action: none; }
  .split-handle::before { content: ""; position: absolute; top: 0; bottom: 0;
    left: 50%; width: 2px; transform: translateX(-50%); border-radius: 1px;
    background: transparent; transition: background .12s ease; }
  .split-handle:hover::before { background: var(--border); }
  .split-handle.dragging::before { background: var(--accent); }
  /* KEYBOARD FOCUS GETS THE ACCENT RING, like every other operable focusable in
     this sheet (.tl-click, .srow). It cannot be the hover treatment: --border on
     --bg is 1.46:1, under the 3:1 a focus indicator owes, and it is the same
     colour as the two panel borders 8px either side — measured, it read as a
     third decorative line rather than as focus. */
  .split-handle:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; }
  .split-handle:focus-visible::before { background: var(--accent); }
  /* THE LIMITS BLOCK (layout 1D): one panel, three columns, full width under
     the top row. Three readings from one snapshot, so one border and one
     heading — see renderLimits in webclient.ts, which also documents why the
     three chart KEYS did not merge with them.
     The third column is wider: 5-hour draws ~20 fifteen-minute columns and
     Fable draws no underlay, while weekly carries up to 169 hourly buckets of
     a full week and is the one that reads worse narrow. */
  .limits-panel .limit-cards { grid-template-columns: 1fr 1fr 1.35fr;
    gap: 0; margin: 0; }
  /* A card here is a COLUMN, not a box: no border of its own, no background,
     just a rule between it and the next. This is the ONLY place a .limit-card
     is styled — see .limit-cards above for why there is no base variant. */
  .limits-panel .limit-card { padding: 2px 0 0; }
  .limits-panel .limit-card + .limit-card { border-left: 1px solid var(--border);
    padding-left: 18px; margin-left: 18px; }
  .limits-panel .limit-chev { display: none; }
  @media (max-width: 1100px) {
    .limits-panel .limit-cards { grid-template-columns: 1fr 1fr; }
    /* Two columns: the divider belongs to the second of each PAIR, and the
       cards on the second row need a rule above them instead. */
    .limits-panel .limit-card:nth-child(odd) { border-left: 0; padding-left: 0;
      margin-left: 0; }
    .limits-panel .limit-card:nth-child(n+3) { border-top: 1px solid var(--border);
      padding-top: 14px; margin-top: 14px; }
  }
  /* THE PHONE STRIP. One column, and each card collapses to the line you came
     for: its number, its curve as a 34px spark, and its verdict. Everything
     else — the key, the estimate line, the rate line — opens on tap
     (the data-open attribute, set by the one delegated listener in
     renderLimits).
     Three full cards is ~1050px on a 393pt screen, which puts the third one
     two screens down; this is ~380px for all three. */
  @media (max-width: 560px) {
    .limits-panel .limit-cards { grid-template-columns: 1fr; }
    /* A FIXED first column, not auto: each card is its own grid, so an auto
       column is sized by that card's own number and "15% used" / "~17% used" /
       "45% used" start their sparks at three different x positions. 84px fits
       the widest of them at the sizes set below. */
    .limits-panel .limit-card { display: grid;
      grid-template-columns: 84px 1fr 14px; column-gap: 10px;
      row-gap: 2px; align-items: center; cursor: pointer; }
    /* Both halves of the divider swap direction here, and they have to be set
       on the SAME selector that set them: the sibling-combinator rule above is
       more specific than a plain .limit-card, so resetting border-left there
       left the middle card indented under its own vertical rule. */
    .limits-panel .limit-card + .limit-card { border-left: 0; padding-left: 0;
      margin-left: 0; border-top: 1px solid var(--border);
      padding-top: 12px; margin-top: 12px; }
    .limits-panel .limit-top { grid-column: 1 / -1; }
    .limits-panel .limit-pct { grid-column: 1; margin: 2px 0; font-size: 20px;
      white-space: nowrap; }
    .limits-panel .limit-pct .unit { font-size: 10px; }
    /* .when-wrap, not .when: whenChart returns the WRAPPER (the svg plus the
       HTML axis row under it), and that wrapper is the card's child. Placing
       the svg would have placed nothing and left the wrapper to auto-flow. */
    .limits-panel .when-wrap, .limits-panel .limit-track { grid-column: 2; }
    .limits-panel .recent-legend, .limits-panel .limit-note { grid-column: 1 / -1; }
    .limits-panel .limit-chev { display: block; grid-column: 3; grid-row: 2;
      color: var(--muted); font-size: 11px; text-align: center;
      transition: transform .15s ease; }
    .limits-panel .limit-card[data-open] .limit-chev { transform: rotate(180deg); }
    /* Collapsed: the verdict line survives (it is the reading), the rest waits.
       :has() rather than a class on the note, because paceNotes builds that
       line in two different shapes and the pill is what both of them carry. */
    .limits-panel .limit-card:not([data-open]) .recent-legend,
    .limits-panel .limit-card:not([data-open]) .limit-note:not(:has(.pace-pill))
      { display: none; }
    /* The spark. .when carries its own height attribute and draws with
       preserveAspectRatio:none, so a CSS height just squashes the curve — which
       is what a spark IS. The axis is not inside it (it is the sibling HTML row
       of the same wrapper), so it does not squash with it: eight day letters
       under a 34px trace is a chart pretending to be readable, and it goes. */
    .limits-panel .limit-card:not([data-open]) .when { height: 34px; }
    .limits-panel .limit-card:not([data-open]) .when-axis { display: none; }
  }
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
  /* The by-model panel's four window stats, as ONE line in the head instead of
     a four-tile row under the chart. margin-left:auto pins them to the right of
     the flex row whatever else is in it, so they sit beside the title with the
     Expand button still last.
     THE STRIP SHRINKS, IT DOES NOT WRAP. The head wraps, and a 303px strip no
     longer fits beside the title somewhere under a 668px panel — so it dropped
     to a second line and took the head from 22px to 49.5px at every viewport
     from ~1101 to ~1350px (measured: 518-568px of panel). TWO declarations are
     needed and neither alone is enough. min-width:0 + ellipsis let the strip
     shrink past its content once it is on the line; but flex LINE-BREAKING is
     decided on the hypothetical main size, BEFORE any shrinking, so on its own
     it changes nothing — measured, still 49.5px. flex-wrap:nowrap on a head
     that HAS a strip is what keeps them on one line; the title and the Expand
     button cannot shrink below their own content, so the squeeze lands on the
     strip's tail, which is the part that matters least. Scoped with :has() so
     the concurrency panel's head — same class, title and button only — keeps
     the wrapping it has always had.
     The title is pinned at flex:none in the same breath, and measurement is why:
     with only the nowrap it stopped WRAPPING and started SHRINKING instead —
     "By model over time" squeezed to 135px and broke over two lines, which is
     the same 39px head by another route. Nothing else in the head can give, so
     the strip is the only thing that shrinks, which is the intent. */
  .series-head:has(.series-stats) { flex-wrap: nowrap; }
  .series-head:has(.series-stats) > h2 { flex: none; }
  .series-stats { margin-left: auto; color: var(--muted); font-size: 11px;
    font-variant-numeric: tabular-nums; min-width: 0; overflow: hidden;
    text-overflow: ellipsis; white-space: nowrap; }
  .series-stat { cursor: help; white-space: nowrap; }
  /* The hover readout: ONE reserved line above the chart (min-height, so an
     empty one still holds its space and the chart never moves under the
     pointer), single-line and ellipsised rather than wrapping — a two-line
     readout would reflow the panel on every column. */
  .series-readout { color: var(--muted); font-size: 11px; margin: 0 0 2px;
    min-height: 15px; line-height: 15px; white-space: nowrap; overflow: hidden;
    text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
  .series-note { color: var(--muted); font-size: 11px; margin: 8px 0 0; }
  /* Trailing region where remote-host rows are still arriving (see PR 1). */
  .series-fresh { fill: var(--muted); opacity: .1; }
  /* The hours this account normally does not work, from the weekly
     projection's own model — same mark and same weight as the limit cards'
     burn-up charts, so "night" looks like night on every chart on the page.
     THE .05 IS A SECOND COPY of DARK_OPACITY (webclient.ts), which the
     burn-up charts set as an attribute. It cannot be interpolated in — this
     sheet is a template literal with no import of that module — so the two are
     kept in step by hand: change one, change the other in the same sitting. */
  .series-dark { fill: var(--fg); opacity: .05; pointer-events: none; }
  /* The hover surface and the crosshair it drives. A transparent fill is
     PAINTED, which is what makes the empty plot hit-testable at all (fill:none
     is not); the crosshair itself must never take a hover, or it would swallow
     the very column it is marking.
     NO opacity declaration here, deliberately: the crosshair is shown and
     hidden by its own presentation ATTRIBUTE, and a CSS declaration outranks a
     presentation attribute — an opacity rule in here would pin the line
     permanently visible at whatever this file says. */
  .series-hit { fill: transparent; }
  .series-cross { stroke: var(--fg); stroke-width: 1; pointer-events: none; }
  /* PR 2 burn-rate overlay: a smoothed $/h (or tokens/h) line drawn over the
     stacked columns on its own right-hand axis, plus a dotted pace reference. */
  .series-burn { fill: none; stroke: var(--fg); stroke-width: 1.6;
    stroke-linejoin: round; stroke-linecap: round; opacity: .85; }
  /* The still-filling tail of the burn line: dimmed + dashed, matching the
     freshness shading, since its trailing value is depressed while rows land. */
  .series-burn-filling { opacity: .3; stroke-dasharray: 3 3; }
  .series-pace { stroke: var(--fg); stroke-width: 1; stroke-dasharray: 3 3; opacity: .55; }
  .series-axis-r { fill: var(--muted); font-size: 9px; }
  /* Day furniture on a fine grid (bucket ≤ 60 min): a midnight rule, the
     weekday over each day's columns, and hour ticks on a second line. */
  .series-daysep { stroke: var(--border); stroke-width: 1; }
  .series-dayname { fill: var(--muted); font-size: 10px; font-weight: 600; }
  .series-hourtick { fill: var(--muted); font-size: 9px; }
  .series-pace-lbl { fill: var(--muted); font-size: 9px; }
  /* The cumulative weekly-budget overlay that replaces the burn line on any
     window the weekly gauge can anchor (see drawWeeklyPctOverlay): the line
     itself, the even-burn diagonal it is judged against, the shading between
     them, and the dashed rule where a weekly reset falls inside the window. */
  .series-cum { fill: none; stroke: var(--fg); stroke-width: 1.7;
    stroke-linejoin: round; stroke-linecap: round; opacity: .9; }
  .series-cum-filling { opacity: .3; stroke-dasharray: 3 3; }
  .series-even { stroke: var(--fg); stroke-width: 1; stroke-dasharray: 3 3; opacity: .45; }
  /* The only text on either chart drawn INSIDE the plot rather than in a
     margin, so it needs the panel colour knocked out behind it — over a run of
     stacked columns the bare glyphs are unreadable. */
  .series-even-lbl { fill: var(--muted); font-size: 9.5px;
    stroke: var(--panel); stroke-width: 3.5px; paint-order: stroke; }
  /* Time spent ahead of an even burn — the only mark on the chart that is a
     judgment, hence the danger hue, kept faint enough to read the columns
     through. */
  .series-ahead { fill: var(--danger); opacity: .14; stroke: none; }
  .series-seam { stroke: var(--warn); stroke-width: 1; stroke-dasharray: 2 3; opacity: .75; }
  /* The overlay sits ON TOP of the columns, whose <title> tooltips are the only
     way to read a bucket's per-model split — so none of its marks may swallow a
     hover. The shading is the one that would hurt: it covers whole runs of the
     plot, and it is the mark carrying the least information. */
  .series-cum, .series-even, .series-even-lbl, .series-ahead, .series-seam {
    pointer-events: none; }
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
     "max-width: 30%" is what makes the intended order true. Marks may claim its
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
     (90.7), the model pill at its own ceiling (124.6), the age, "% ctx" and six
     8px gaps, with ".live-proj" contributing 0 because it can shrink away.

     THE AGE IS THE TERM THIS COMMENT ONCE GOT WRONG, and the gutter is what
     exposed it. It was written as "39-53, it is a variable string", which is
     "idle 7m" (37.9) and a little headroom — but the string this cell actually
     holds at its widest is "working 46m", measured 68.3px in this stack's
     -apple-system at 11px.

     THE UNIT IT GOT WRONG NEXT WAS THE WINDOW, and #111/#112 exposed that one.
     This arithmetic used to read "at 1100px this row has ~1006px of content",
     which was true while the panel WAS the page. The live panel is now one
     column of a draggable two-column row, so the width that decides everything
     below is the PANEL's, and dragging moves it without touching the window.
     Every figure here is stated against P, the panel element's own border-box
     width:

       row content = P − 34 (the panel's 16px padding and 1px border, twice)
                       − 12 (".live-parent"'s own 6px padding, twice)

     AND THE UNIT IT GOT WRONG AFTER THAT WAS P ITSELF, which is the correction
     this paragraph exists to carry. The first cut of this block wrote "a 1600px
     window at the default 50/50 split gives it ~780px" — half the window, with
     nothing taken off it. The live column is

       P = 0.5·(W − 64)

     the page's own 24px padding twice and the handle's 16px column (the same
     arithmetic split.ts states as CHART_COLUMN_GAP / SPLIT_HANDLE_PX), so a
     1600px window gives 768px and NOT 780. The derivation below then used 780
     to justify a cap, and 768 forty lines further down to describe the failure —
     the same block disagreeing with itself. It is 768 everywhere now, and the
     cap moved because of it.

     ONE APPROXIMATION IS ACCEPTED HERE AND IS NAMED RATHER THAN LEFT SILENT:
     ".row-top .live-panel" is "max-height: 460px; overflow-y: auto", so a panel
     with more rows than fit draws a scrollbar — and a CLASSIC (non-overlay)
     scrollbar takes ~15px out of P before any of this arithmetic sees it. That
     is ~10px of main's share at the cap below, which is more than the ~4px of
     slack the cap leaves: on a machine set to "always show scrollbars", a full
     panel starts clipping ~20px of window earlier than the floor below says.
     Not corrected for, deliberately — the width is an OS setting (macOS default
     is overlay, which takes 0), it applies only while the panel overflows, and
     the failure it brings forward is a clip rather than an overlap.

     THE CTX TERM IS NEW, AND IT RAISES THIS FLOOR (live-row v3). "% ctx" left
     the rail for the age it qualifies, which costs main "100% ctx" (50.6px at
     11px) plus one more 8px gap — a real cost to the cell this whole change is
     feeding, paid deliberately: the rail gives back 8ch and a gap for it, and
     the figure is finally beside the thing it describes. So the floor is

       12 + 8 + 90.7 + 124.6 + 68.3 + 50.6 + 48 = 402.2

     The model pill is IN it: v3 drops that pill only while the tree is open, and
     a collapsed or treeless row — which keeps it — is the binding case. The
     attach chip is not, on the same footing as before: it is drawn only for a
     zmx session on a host with a ttyd.

     THE RAIL IS 83.1px NOW, not 329 — one 12ch track (see ".live-rail" below).
     With the marks at a cap of C, main survives while

       (1 − C)·(P − 46) − (83.1 + 16) >= 402.2

     the 16 being the row's two 8px cell gaps.

     WHICH IS WHERE 30% COMES FROM, RE-DERIVED RATHER THAN RE-COMMENTED. The old
     number was a function of the 329px rail and the old floor, and this change
     moved both, so it had to be worked again rather than inherited. Solving for
     the panel this layout must hold at — 768px, the live column of a 1600px
     window at the default split, whose row content is 722:

       C <= 1 − (402.2 + 99.1) / 722 = 0.306

     THIS IS THE STEP THAT SHIPPED WRONG. It was solved at 780 (row content 734)
     and gave 0.317, so the sheet carried "max-width: 31%" — a cap ABOVE its own
     ceiling at the default split, i.e. a rule that failed the case it was
     derived for. At the real 768 the ceiling is 30.6%.

     30% keeps 4.1px of slack under it (0.70·722 = 505.4 against a 501.3 floor).
     That is thinner than the ~5px the 1100px derivation left and it is what the
     equation supports; the next round number down would cost the tool tail ~7px
     at every width to buy main pixels it does not need. It is not loosened,
     because the marks cell is what clips the tail. Two more points on the same
     curve, P = 46 + 501.3/(1 − C): 40% needs 881.5px of panel, 32% needs 783.2.
     (Those two read "902px" and "773px" before this round — arithmetic written
     into a comment without being run. 773 is the 31% figure below, copied one
     line up.)

     THE PANEL FLOOR THIS IMPLIES IS ~762px, and it is DOCUMENTATION rather than
     a stop: 0.70·(P − 46) >= 501.3 gives P >= 762.1. A px floor on this column
     was considered and refused — the split's stops are fractions (SPLIT_MIN /
     SPLIT_MAX in src/split.ts) and width-unaware by construction, and a 560px
     floor at a 1280px window would cap the CHART under CHART_MIN_WIDTH (720),
     which is split.ts's own named failure mode. Below ~762px of panel this row
     clips its identity cell from the right, which is the designed failure: a
     cell may cut its own content, it may never draw on the cell beside it.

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

     WHERE "below" IS has been wrong here twice, and both corrections are the
     same lesson. It first read ~868px, from the 39-53 age; with the real 68.3px
     age and the 329px rail it was ~1092px of WINDOW — i.e. the panel was
     clipping at the width it claimed to support, which is the clip that was
     actually found at 1100px. It is now ~762px of PANEL (the derivation above),
     because the rail lost 246px and the identity cell gained the ctx figure.
     The window that produces a 762px panel at the default 50/50 split is
     ~1589px wide (P = 0.5·(W − 64), above). So a 1600px laptop window — 768px of
     panel — clears the floor by ~6px, and it did NOT under the 31% cap this
     block shipped with: the same window was ~5px under. That is the honest
     reading: the floor is real, it is close, and the split can walk under it on
     purpose — every stop left of the default is under it, and the scrollbar
     named at the top of this block eats the 6px on its own.
     Clipping is the right failure for what the marks carry — a tool summary is
     120 characters of someone else's command line — and both cells clip from the
     RIGHT, which is why the append order inside each is a priority order (see
     liveRow).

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
    flex: 0 1 auto; min-width: 0; max-width: 30%; overflow: hidden; }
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
  /* THE PROJECT, ONCE PER RUN OF CONSECUTIVE ROWS (live-row v3). Under "mini"
     three rows in a row read "claude-usage", at up to 20ch each, in the cell
     this whole change is trying to feed — it is the group's label, repeated per
     row. liveRow decides WHICH rows repeat (consecutive only, and never on a row
     whose title is also blank); this rule is what a repeat looks like.

     A CAP RATHER THAN "display: none", so the cell stays a flex item: the row
     keeps both of its 8px gaps and the title starts at the same x it would if
     the name were merely short. The text stays in the DOM too, which is what
     lets the phone block below take it back — a decision that has to be made per
     WIDTH, because down there the project IS the identity (the title moves to
     its own line and the model pill is hidden outright). "max-width: 0" and the
     inherited "overflow: hidden" mean nothing paints and no ellipsis is drawn:
     an ellipsis here would say "there is a name and you cannot read it", which
     is the opposite of what a suppressed repeat means. */
  .live-proj.repeat { max-width: 0; }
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
     real outcome, and a row with no title at all is not identifiable.

     "flex-basis: 0", NOT "auto", AND IT IS WHAT SAVES THE PROJECT NAME
     (live-row v3). "clau…" on the cell beside this one is not a width problem,
     it is a SHRINK-ORDER one: with an auto basis, a 47-character title makes
     this flex line's hypothetical width exceed ".live-main"'s box, every
     shrinkable child then gives up width in proportion to its basis, and
     ".live-proj" — which is "flex: 0 1 auto" with "min-width: 0", i.e. the row's
     ONLY identity and the one cell with no floor — is cut at the same moment the
     title is. From a zero basis this cell claims only LEFTOVER space, so a long
     title can no longer push the line into overflow at all: the project keeps
     its content width up to its own 20ch ceiling and this cell keeps its 12ch
     floor. It is the same argument ".live-main" itself already wins against
     ".live-marks" one level up, applied one level in.
     THE FIX THAT WAS TRIED FIRST AND REFUTED, kept here because it is the
     tempting one: a "min-width: 9ch" floor on ".live-proj". A floor does not
     create room, it only moves the cut — with the project unable to shrink,
     main's content overflows main's own box instead, and main clips from the
     right with NO ellipsis. The row trades a soft "clau…" for "working 1h 2m"
     sliced mid-glyph, which is exactly the failure the arithmetic block above
     exists to prevent. Measured in the prototype's rig: 10 -> 11 defects at a
     780px panel. */
  .live-title { flex: 1 1 0%; min-width: 12ch; overflow: hidden; text-overflow: ellipsis;
    white-space: nowrap; color: var(--muted); font-size: 12px; }
  /* "% ctx" BESIDE THE AGE (live-row v3): the one figure that left the rail for
     ".live-main" rather than for a tooltip. It is not money — it qualifies the
     session's STATE, which is what "working 10m" says one gap to its left — and
     down in the rail it was read against three costs it has nothing to do with.
     "flex: 0 0 auto" and nowrap like every other trailing cell here: a nowrap
     cell allowed to shrink does not get shorter, it overflows, and main's clip
     is what must cut it. It costs main 50.6px at its widest ("100% ctx") and is
     counted in the floor above. */
  .live-ctx { font-size: 11px; white-space: nowrap; color: var(--muted);
    flex: 0 0 auto; font-variant-numeric: tabular-nums; opacity: .8; }
  .live-age { font-size: 11px; white-space: nowrap; color: var(--muted); flex: 0 0 auto; }
  /* THE AGE AND ITS "% ctx" AS ONE ITEM. On this sheet the wrapper is a no-op by
     construction: same 8px gap as ".live-main"'s own, baseline alignment like
     everything else on the line, and "flex: 0 0 auto" — two nowrap children that
     neither grow nor shrink measure the same wrapped as they did loose, so the
     floor arithmetic above is untouched (68.3 + 8 + 50.6, exactly as counted).
     It exists for the PHONE block, where ".live-main" wraps and the two were
     being split across two lines — "% ctx" orphaned on a line of its own with
     nothing beside it to say what it qualifies. Flex breaks lines by ITEM, so
     the only way to keep two things together across a wrap is to make them one.
     See "the live panel's row" in the 560px block. */
  .live-when { display: flex; align-items: baseline; gap: 8px; flex: 0 0 auto; }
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
     690px of window, against 860px when it was appended last.

     IT IS A GLYPH NOW, NOT THE WORD (live-row v3): "❯_" rather than "attach",
     ~26px against ~60px, which is the cheapest width this row has to give. The
     chip is a CONTROL and controls are recognised by shape; the sentence it used
     to spell is the link's "aria-label" and its tooltip, so nothing is lost to a
     reader who cannot see it (see liveRow). The padding tightens to 7px and the
     font goes up a point, because a two-character glyph in an 8px-padded pill
     reads as a chip with something missing rather than as a button. */
  .live-attach { flex: 0 0 auto; font-size: 12px; line-height: 1.2; white-space: nowrap;
    border: 1px solid var(--border); border-radius: 999px; padding: 0 7px;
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
     without switching terminals. .live-tool was THE TOOL TAIL (PR 8) —
     "Bash bun test" — and live-row v3 PR 4 took that cell off every row: the
     uniform sentence line owns the second line and the tool name is a tooltip
     clause now. WHAT IS LEFT OF THE CLASS is the "main loop" row's quiet cell
     below, which shares this rule because it clips for the same reason the
     hook message does. Its two children (.live-tool-name, .live-tool-arg) went
     with the function that emitted them. */
  .live-attn-msg, .live-tool { font-size: 11px; color: var(--muted); flex: 0 1 auto;
    min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* The main-loop row's placeholder while the session's own loop is between
     tool calls. The row itself is FIXED once a session fans out (an appearing
     and disappearing first child shifted every agent row under it), so what
     varies is this one cell — and it varies quietly. NOT DIMMED WHEN THE LOOP
     IS ON A TOOL: see the ".busy" modifier below. */
  .live-tool.idle { opacity: .5; }
  /* The same cell on a loop that IS mid-call. It says which tool rather than
     "between tool calls", and it is not dimmed — a busy loop whispering is the
     one thing this cell must not do. Overrides the .idle opacity above by
     coming after it at equal specificity. */
  .live-tool.idle.busy { opacity: .78; }
  /* THE SENTENCE LINE (live-row v3 PR 4): what the session, its main loop or one
     of its subagents last SAID, on a line of its own under the row it belongs to.

     IT IS NO LONGER ".live-tool.said". That was a modifier on the tool-tail cell,
     which meant the sentence shared a flex line with the model, the chips and the
     rail — and being the only elastic cell there, it was the one that gave way.
     A sentence is the one thing on this panel worth reading in full; it now owns
     a line, and nothing else is allowed on that line.

     THE 26px PARENT-LEVEL INDENT IS A STATED FALLBACK, NOT A LIVE CASE: since
     live-uniform (PR #130) NO sentence renders at parent level. Every
     non-folded session draws a ".live-kids" block, so the session's own words
     go on its "main loop" row inside a ".live-kid" and hit the child rule below;
     a folded ghost draws no sentence at all. The value is kept rather than
     deleted because it is the base of the cascade the child rule overrides, and
     because a ".live-say" that ever lands outside a ".live-kid" again should
     land under the dot rather than at 0. THE ARITHMETIC, for that case: 6px of
     row padding + the 12px twisty column + the 8px gap = the STATE DOT's own x —
     under the row's identity rather than under its title, whose x moves with the
     project name's length and would make the indent jitter from row to row.

     A CHILD'S SENTENCE — i.e. every sentence on the panel — ADDS 14px INSIDE
     ".live-kid"'s own 36px, i.e. 50px, and that is deliberately NOT 26px. One x
     per nesting level: the sentence of the "main loop" row and of each subagent
     sits right of where the session's identity is, so the tree still reads as a
     tree when every row is talking.

     CLAMPED TO TWO LINES, not held to one, and this is the one place the sentence
     departs from every other prose cell on the panel. Those are all one clipped
     line because they SHARE a line with the money rail; this one owns its line,
     and a sentence you cannot finish reading is the feature not happening. The
     server caps the text at 240 chars, which is ~1 line at a 1006px panel and ~2
     at 780px — so two lines is "the whole sentence, at every width this panel
     supports", and the clamp is the floor under a phone rather than a routine
     cut. MEASURED with the acceptance corpus: at 780px the shipped sentences ran
     to 2 lines and were whole; at 393px the longest reached the clamp.

     THE CLAMP IS THE SAME DECLARATION TRIPLE THIS SHEET ALREADY USES TWICE
     (".srow-title", ".opening-body.clamped") — "-webkit-box" plus the
     orientation plus the count, with the unprefixed "line-clamp" beside it. What
     it does NOT copy is ".srow-title"'s reserved height: that list upgrades its
     titles after paint and has to hold the space, while here reserving two lines
     for every row would double the panel's height to protect against a reflow
     that a 10 s poll causes anyway. A row whose sentence grows from one line to
     two shifts the rows below it — the same class of reflow as a row appearing,
     which the block-identity swap already makes safe (a straddling click is
     dropped, never misrouted).

     "overflow-wrap: anywhere" for the reason the deleted narration log needed it:
     2.8% of the corpus's prose lines carry a token wider than this column (a
     path, a URL), and without it that token does not wrap — it overflows, and an
     overflowing line is a horizontal scrollbar on the whole page. Same pair as
     ".prompt-body", ".pc-text", ".md" and ".opening-body".

     BRIGHTER THAN A TOOL TAIL and dimmer than a title: it is the model's own
     words, the one thing on the row a reader is meant to read, but it sits one
     line under a session title in --fg and matching that made the second line
     compete with the first. The cursor is a pointer because the line is a link —
     it carries its owner's routing attribute and navigates like the row above it.

     NO "min-width: 0" HERE, and its absence is the correction rather than an
     omission. That declaration is copied around this sheet from the cells that
     need it (".live-attn-msg", ".live-tool"), where it is what lets a FLEX ITEM
     ellipsise below its content width. This line is not a flex item: ".live-row"
     and ".live-kid" are ordinary blocks, so the line already fills its
     container and the declaration did nothing at all. An inert declaration
     carrying a comment about work it is not doing is worse than none. */
  .live-say { padding: 0 6px 2px 26px; margin-top: -1px; font-size: 11.5px;
    line-height: 1.45; color: var(--fg); opacity: .92; cursor: pointer;
    overflow-wrap: anywhere;
    display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;
    line-clamp: 2; overflow: hidden; }
  .live-kid > .live-say { padding-left: 14px; }
  .live-say:hover { background: var(--panel2); }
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
  /* THE RAIL (live-nesting PR 3, cut to ONE TRACK by live-row v3). The session's
     cost lands in the same column on EVERY row of this panel — a session's own
     line and each of its subagents' — so the money reads straight down the page
     instead of starting at a different x on every line. It replaced a flex tail
     of chips whose position depended on what else the row happened to carry.

     WHY IT IS ONE TRACK AND NOT FOUR. "12ch 11ch 13ch 8ch" plus three 8px gaps
     measures 329px. In the panel's original full-width life that was 30% of the
     row; since the split landed (#111/#112) the live panel is one column of two,
     so at a 1600px window the same rail is ~46% of a 722px row — which is what
     started rendering the project name as "clau…". (722 is the row's content
     width inside the 768px panel that window's default split gives: P − 46, per
     the ".live-main" note above. This read "~44% of a ~754px row" and was half
     the window with nothing taken off it.) Cutting to the cost alone
     measures 83.1px and hands 246px straight back to ".live-main", the residue
     cell every other change in live-row v3 is feeding.
     NOTHING WAS DELETED TO GET IT. "% ctx" moved beside the age it qualifies
     (".live-ctx" above); burn and "% by reset" moved into this cell's TOOLTIP
     and are summed once in the panel head, which is the only place their sum
     means anything — the 5-hour bucket is account-wide, so four rows each
     showing their own share were four numbers a reader had to add up first.

     STILL A GRID WITH ONE TRACK, rather than a flex child, and that is the
     invariant surviving rather than a leftover: #62's rule is "a child row fills
     exactly the cost cell", so the cost's x must be a TRACK's x and not the
     content width of whatever row it sits on. liveRail pads every rail to the
     full track list for the same reason.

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

     The three tracks that are gone were sized the same way, and the numbers are
     kept because they are what the tooltip and the panel head now carry, and
     what a future cell here would be sized against:
       burn   "$124.52/h"    = 55.3px, "$1,234.56/h" = 65.6px -> 11ch (76.1px)
       reset  "100% by reset" = 76.9px -> 13ch (90.0px). The widest slack on the
              rail, deliberately: the projection is UNCAPPED, so this is the one
              cell whose content had no ceiling this sheet could state.
       ctx    "100% ctx" = 50.6px -> 8ch (55.4px), and 100% is the maximum. It is
              this figure, at this size, that ".live-main"'s floor now carries.

     The slack is not padding for its own sake. "ch" is the advance of "0" in
     the PROPORTIONAL face, and these cells render with "font-variant-numeric:
     tabular-nums", whose digit advance is not obliged to match it (they agree
     in this stack and do not in every fallback); the same figures cost up to 6px
     more in a Verdana/Tahoma-class fallback than in the system face. Every track
     above therefore clears its widest REACHABLE content by at least ~5px in the
     face this measurement used, and the fallbacks land inside that.

     "white-space: nowrap" on EVERY cell, not just the cost (the selector is the
     universal child, so it keeps holding as the track list changes). A grid cell
     is a block box: an over-long figure in one that is allowed to wrap does not
     overflow, it BREAKS — "$1,234." over "56" — and takes the whole row to two
     lines. Clipping past a fixed track is the failure this rail wants; a doubled
     row height is not.

     "margin-left: auto" rather than a grow on the cell before it. It is a no-op
     on the parent line, where ".live-main" already absorbs every pixel of free
     space with its flex-grow — it is load-bearing on ".live-krow": a subagent
     row with no tool tail (a finished one has none) has nothing elastic in
     front of the rail at all, and without the auto margin its rail would sit
     wherever its age happened to end. Written on ".live-rail" itself so both
     kinds of row get it from one rule. */
  .live-rail { display: grid; grid-template-columns: 12ch; gap: 8px;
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
  /* NO CONNECTOR ON A SOLO BLOCK (live-uniform PR 2). Every non-folded session
     now draws a ".live-kids" holding its "main loop" row, including one that
     delegated to nothing — and on that block the twisty is ".live-twisty.empty",
     an inert slot. The rule above descends from left:13px, i.e. from the twisty,
     so on a session with no control there it would be an elbow hanging off
     nothing.

     KEYED ON THE MARKER CLASS, NOT ON CHILD COUNT, and that distinction is the
     whole reason the class exists: a COLLAPSED block with agents also renders
     exactly one ".live-kid", and there the connector is correct — it descends
     from a real twisty and says the row belongs to the session above it.

     THE 36px INDENT STAYS. It is what puts a solo session's model, count and
     sentence at the same x as a delegating session's, which is the alignment
     this shape exists for; only the two pseudo-elements go. */
  .live-kids.solo > .live-kid::before,
  .live-kids.solo > .live-kid::after { content: none; }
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
     not replace it) and, since live-row v3 PR 4 took the tool tail off this row,
     THE ONLY SHRINKABLE CELL ON IT. Nowrap plus a zero min-width is what makes
     the ellipsis work inside a flex row at all; without it a long label does not
     shorten, it overflows, and an overflowing child row is a horizontal
     scrollbar on the whole page. */
  .live-kdesc { font-size: 11px; color: var(--muted); flex: 0 1 auto; min-width: 0;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* The three nowrap cells hold their width; the LAUNCH LABEL is what gives way
     on a narrow window. A nowrap cell allowed to shrink does not get shorter, it
     overflows — and an overflowing row is a horizontal scrollbar on the whole
     page, which is the failure mode this row has the most ways to reach. */
  .live-ktype, .live-kmodel, .live-kage { flex: 0 0 auto; }
  /* THE ELASTIC CELL, and since live-row v3 PR 4 it exists on exactly ONE kind
     of row: the "main loop" row's quiet cell (".live-tool idle", drawn only when
     that row has no sentence). The tool tail is gone from every row, so what
     used to be a two-cell shrink CONTEST on an agent row is now a single
     shrinkable label there and a single elastic cell here.
     THE 1000 IS KEPT AND IS NO LONGER LOPSIDED AGAINST ANYTHING. It was tuned
     when this cell shared agent rows with ".live-kdesc": two cells both carrying
     "flex-shrink: 1" do not take turns — flexbox splits the missing pixels in
     proportion to their base widths, so at shrink 1 (measured at 1100px, a
     64-char label beside a 115-char tail) the tail came out at 272px against a
     label-less sibling's 425px while the label itself was cut to 145px of the
     326px it wanted: both unreadable. At 1000 the wide cell absorbed 99.95% of
     every missing pixel and the label stayed whole. That contest no longer
     happens, and the number stays because this cell is still the one thing on a
     "main loop" row that may give way — its neighbours are nowrap chips, and
     without an elastic member a sentence-less row is three fixed cells and a
     fixed rail with nothing to absorb a narrow panel. The cell keeps its own
     ellipsis and its own tooltip, so nothing it drops is unrecoverable. */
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
  /* HOW MUCH AN ACTOR HAS DONE, as its row's chip: "12 tools" — and, on a
     delegating main loop, "waiting on 4" beside it.
     ON MORE THAN ONE KIND OF ROW SINCE live-row v3 PR 2, and this comment used
     to say the opposite ("emitted only on a .live-krow.main"), which is why the
     filing is restated rather than left: the count is now the panel's ONE shape
     for "this actor's current stretch of work", drawn on the "main loop" row
     (its current prompt) and on every ".live-krow" agent row (that agent's calls
     since it was first seen). It stays filed HERE, in the ".live-krow" section,
     because both of those are child rows — not up beside ".live-say", which is
     a line of its own under the row rather than a cell on it.
     Same pill as ".live-agents-sum" directly above — same 11px, same 0 8px, same
     999px radius — because the two are the only chips on this panel and two
     rhythms on one row would read as two kinds of thing. The POLARITY IS
     INVERTED between them and that is not an oversight: agents-sum is
     accent-by-default and muted by ".idle", because a fan-out chip that is
     usually history should go quiet when nothing is running; this one is
     muted-by-default and accented by ".wait", because a count of tool calls is
     bookkeeping and only the claim "it is waiting on live subagents" earns the
     working dot's green.
     "flex: 0 0 auto" for the reason every nowrap cell on this row is: a nowrap
     chip allowed to shrink does not get shorter, it overflows, and what is meant
     to give way is the shrinkable cell beside it. WHICH ONE, in the order this
     row already ships: on a "main loop" row the ".live-tool idle" cell (the
     row's one elastic member — the sentence left this line entirely in PR 4 and
     is ".live-say" one line down); on an agent row ".live-kdesc", the launch
     label, which since PR 4 took the tool tail off that row is the only
     shrinkable cell left on it. The label is tooltipped and recoverable at any
     width, while a half-drawn number is not.
     THE COUNT IS EMITTED BEFORE THE ELASTIC CELL, not after (live-uniform
     PR #130 fix round), and that is a UNIFORMITY rule rather than a shrink one.
     "flex: 1 1000 auto" GROWS as well as shrinks: with the quiet cell ahead of
     it the chip was pushed to the panel's right edge on a sentence-less row and
     sat right after the model on a sentence-bearing one — the same chip at two
     x, one line apart, decided by whether the loop had spoken. Emitted first,
     its x is pinned by the nowrap cells before it in both shapes. The ≤560px
     block has always rendered it this way (".live-krow .live-tool" is
     "order: 3"; the chips are order 0), so the desktop DOM now matches it.
     BOTH CHIPS ON ONE ROW IS THE ORDINARY SHAPE of a delegating main loop
     ("12 tools · waiting on 4"), and NEITHER of them clips: they are the only
     two nowrap chips on that line and the elastic cell beside them absorbs the
     shrink. On a PARENT line only the count can appear — a wait belongs to a
     "main loop" row, and a row that has one has no count of its own — and there
     it sits in ".live-marks", which clips from the right in the order liveRow
     documents (attention message, then the agents summary, then the count). */
  .live-since { flex: 0 0 auto; font-size: 11px; white-space: nowrap;
    border: 1px solid var(--border); border-radius: 999px; padding: 0 8px;
    color: var(--muted); }
  .live-since.wait { border-color: var(--accent2); color: var(--accent2); }
  /* THE NARRATION TOGGLE, in the live panel's head (live-row v3 PR 4): the one
     control on this panel that is not on a row.
     A BUTTON RESET TO A LABEL, not a pill. The head already carries two chips
     (the summed burn and the "% by reset") and a third bordered thing there
     would read as a fourth figure rather than as a switch. It borrows the
     head's own 12px muted voice and earns its affordance from the pointer and
     the hover, which is the same trick ".live-kmore" uses one panel down.
     The dotted underline is what separates it from the two figures beside it at
     a glance: those are values, this is a verb. */
  .live-narr-toggle { font: inherit; font-size: 12px; color: var(--muted);
    background: none; border: 0; padding: 0; cursor: pointer;
    border-bottom: 1px dotted var(--border); }
  .live-narr-toggle:hover { color: var(--fg); border-bottom-color: var(--fg); }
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
  /* --- THE SEARCH PALETTE (searchpalette.ts) --------------------------------
     The ⌘K type-ahead over /api/search: a header button, a scrim, and a
     centred dialog holding the field, the facet chips, one status line and the
     result rows.

     DELIBERATELY WITHOUT AN ANIMATION, which is why it can sit above the
     reduced-motion block below instead of having to be threaded after it: the
     one moving part a palette usually has is a busy shimmer, and this one says
     "in flight" with a colour on the field's underline (.sp-busy) instead.
     Nothing here starts an animation, so nothing here needs to be exempted from
     one. */
  /* THE HEADER'S TWO PILLS SHARE ONE RULE, and they have to: they are the two
     things in this header that go somewhere, so a second shape for the same kind
     of control would read as a second kind. .hnav (the Pipeline link, ~120 lines
     down) used to re-declare all seven of these declarations plus a
     byte-identical :hover, which is two places to change a border radius. It
     keeps only its delta, beside its own section. */
  .search-open, .hnav {
    display: flex; align-items: center; gap: 6px;
    background: var(--panel2); border: 1px solid var(--border); color: var(--muted);
    border-radius: 999px; padding: 4px 10px; font: inherit; font-size: 12px;
    cursor: pointer; white-space: nowrap;
  }
  .search-open:hover, .hnav:hover { color: var(--fg); border-color: var(--accent); }
  .search-open-icon { font-size: 15px; line-height: 1; }
  /* The shortcut hint reads as a KEY CAP, not as a second word in the label. */
  .search-open-kbd {
    font-size: 10px; border: 1px solid var(--border); border-radius: 4px;
    padding: 0 4px; color: var(--muted); background: var(--bg);
  }
  /* THE TOP LAYER OF THE PAGE, and it has to be: ⌘K opens over whatever is
     already up, and the two things that can be are .panel-expanded (100) with
     its backdrop (99) and the AGENT SHEET (.agent-scrim 200 / .agent-sheet 201,
     ~1300 lines up). At the sheet's own numbers the palette drew UNDER the sheet
     it was opened over — same stacking context, equal z-index, and the sheet is
     later in the document. 210/211 keeps the pair's shape and puts it above. */
  .sp-scrim { position: fixed; inset: 0; background: rgba(0, 0, 0, .55); z-index: 210; }
  .sp-palette {
    position: fixed; z-index: 211; left: 50%; transform: translateX(-50%);
    top: 8vh; width: min(760px, 94vw); max-height: 80vh;
    display: flex; flex-direction: column;
    background: var(--panel); border: 1px solid var(--border); border-radius: 12px;
    box-shadow: 0 24px 70px rgba(0, 0, 0, .55); overflow: hidden;
  }
  .sp-head-row { display: flex; align-items: center; gap: 8px; padding: 12px 14px 10px; }
  .sp-input {
    flex: 1 1 auto; min-width: 0; background: var(--bg); color: var(--fg);
    border: 1px solid var(--border); border-bottom-width: 2px; border-radius: 8px;
    padding: 8px 12px; font: inherit; font-size: 15px; outline: none;
  }
  .sp-input:focus { border-color: var(--accent); }
  /* ONE CLEAR AFFORDANCE, not two. type=search is kept for its semantics, but
     WebKit/Blink draw a native ✕ inside the field — eight pixels from the
     palette's own ✕, which closes the dialog rather than clearing the query.
     Two identical glyphs that do different things is a coin flip.
     (No backticks in this sheet: it is a template literal with no compiler.) */
  .sp-input::-webkit-search-cancel-button { -webkit-appearance: none; appearance: none; }
  /* IN FLIGHT, said without moving anything: the field's underline goes to the
     accent while a request is out. The result rows below are untouched — that
     is the whole point of the non-blanking rule in runSearch(). */
  .sp-busy .sp-input { border-bottom-color: var(--accent2); }
  .sp-close {
    flex: 0 0 auto; background: var(--panel2); border: 1px solid var(--border);
    color: var(--muted); border-radius: 6px; padding: 4px 9px; font-size: 12px;
    cursor: pointer;
  }
  .sp-close:hover { color: var(--fg); }
  .sp-facets { padding: 0 14px 6px; display: flex; flex-direction: column; gap: 4px; }
  .sp-facet-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .sp-facet-label {
    color: var(--muted); font-size: 10px; text-transform: uppercase;
    letter-spacing: .06em; width: 52px; flex: 0 0 auto;
  }
  .sp-chip {
    background: var(--panel2); border: 1px solid var(--border); color: var(--muted);
    border-radius: 999px; padding: 2px 9px; font: inherit; font-size: 11px;
    cursor: pointer; white-space: nowrap; max-width: 220px; overflow: hidden;
    text-overflow: ellipsis;
  }
  .sp-chip:hover { color: var(--fg); }
  .sp-chip-on { border-color: var(--accent); color: var(--accent); background: var(--bg); }
  .sp-status { padding: 2px 14px 8px; color: var(--muted); font-size: 11px; min-height: 16px; }
  .sp-status-warn { color: var(--warn); }
  .sp-results-wrap { overflow-y: auto; border-top: 1px solid var(--border); }
  /* The query is quoted back into this line, and a query can be one unbroken
     200-character token (a pasted path, a hash). Without the wrap it overflowed
     a 758px box to 1415px and was clipped on BOTH sides — the reader could not
     see what was searched OR the "clear filters" button after it. */
  .sp-empty { padding: 22px 16px; color: var(--muted); font-size: 13px; text-align: center;
    overflow-wrap: anywhere; }
  /* A row is an <a> (navigable) or a <div> (exists:false) — the same box either
     way, so the list does not visibly change shape around one that cannot be
     opened. What separates them is the cursor, the hover and the "no usage
     data" pill. */
  .sp-row {
    display: block; padding: 9px 14px; border-bottom: 1px solid var(--border);
    color: var(--fg); text-decoration: none; cursor: pointer;
  }
  .sp-row:hover, .sp-row-sel { background: var(--panel2); }
  .sp-row-sel { box-shadow: inset 3px 0 0 var(--accent); }
  .sp-row-dead { cursor: default; }
  .sp-row-dead:hover { background: none; }
  .sp-row-dead .sp-project, .sp-row-dead .sp-snip { color: var(--muted); }
  .sp-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
  .sp-project { font-weight: 600; font-size: 13px; }
  .sp-host { flex: 0 0 auto; }
  .sp-date { color: var(--muted); font-size: 11px; }
  /* Pushed to the right edge of the row's head — it is the row's measure, not
     part of its title. */
  .sp-hits { margin-left: auto; color: var(--muted); font-size: 11px;
    font-variant-numeric: tabular-nums; }
  .sp-nodata { border-color: var(--warn); color: var(--warn); }
  /* One line of transcript, clipped. The <mark> inside it is the only thing on
     this page drawn from message text, and it arrives as TEXT NODES — see
     snippetSegments(). */
  .sp-snip {
    margin-top: 3px; color: var(--muted); font-size: 12px; line-height: 1.45;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .sp-mark { background: none; color: var(--accent2); font-weight: 650; }
  .sp-snip-date { margin-top: 2px; color: var(--muted); font-size: 10px; opacity: .8; }
  .sp-foot {
    padding: 7px 14px; border-top: 1px solid var(--border); background: var(--panel2);
    color: var(--muted); font-size: 11px;
  }
  /* On a phone-width window the palette is the whole screen: a 94vw dialog with
     an 8vh gap above it wastes the only two dimensions there are. */
  @media (max-width: 560px) {
    .sp-palette { top: 0; width: 100vw; max-height: 100vh; height: 100%; border-radius: 0; }
    .search-open-kbd { display: none; }
  }

  /* --- THE PIPELINE PAGE (#/pipeline, src/pipelineview.ts) -------------------
     The header's only NAV LINK takes the search button's pill wholesale (see
     ".search-open, .hnav" above). Its whole delta is that it is an <a> and not a
     <button>: an anchor is not a flex container by default and carries the base
     "a" colour, both of which the shared rule already sets. The base "a" rule
     covers the underline, and "font: inherit" carries body's 1.5 line-height to
     the <button> so the two pills are the same height. NOTHING IS LEFT to
     declare here at desktop width; the phone block at the foot of this sheet is
     where .hnav gets its one rule of its own. */
  .pipe-h1 { font-size: 20px; margin: 4px 0 0; }
  /* The window segment and the three filter selects on one line: the window is
     a REFETCH and the selects narrow what came back, so they sit together but
     with the gap that says they are two different kinds of control. */
  .pipe-controls { display: flex; align-items: center; gap: 18px; flex-wrap: wrap;
    margin: 12px 0 0; }
  .pipe-filters { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .pipe-filters select {
    background: var(--panel); border: 1px solid var(--border); color: var(--fg);
    border-radius: 6px; padding: 4px 8px; font: inherit; font-size: 12px;
  }
  .pipe-filters select:focus { outline: none; border-color: var(--accent); }
  .pipe-note { font-size: 11.5px; margin: 10px 0 0; max-width: 90ch; }
  .pipe-note-line { margin-top: 5px; }
  /* The alarm, in both places it appears: the tile and the rows behind it. The
     tile keeps the panel background and spends the danger colour on the number
     — a filled red card in a dark sheet reads as an error state of the PAGE,
     which is not what a nonzero count means. */
  .pipe-alarm { color: var(--danger); }
  .pipe-alarm-card { border-color: var(--danger); }
  /* A row whose merge has no session cannot be opened, so it does not claim it
     can. "tbody tr" sets the pointer for every table on this dashboard; this
     needs the tbody in front of it to outrank that rather than to be scoped. */
  tbody tr.pipe-row-dead { cursor: default; }
  tbody tr.pipe-alarm-row td:first-child { box-shadow: inset 2px 0 0 var(--danger); }
  /* The merges table is the widest thing on the page (nine columns, two of them
     quoted evidence), so it scrolls INSIDE its panel rather than making the
     document scroll sideways. */
  .pipe-scroll { overflow-x: auto; }
  .pipe-table { font-size: 12.5px; }
  /* Not sortable — the base th rule's pointer cursor promises a control that is
     not there. The order is merge order, newest first, and it is the order the
     ledger's own report uses. */
  .pipe-table th { cursor: default; }
  .pipe-table td { vertical-align: top; }
  .pipe-when { white-space: nowrap; font-variant-numeric: tabular-nums; }
  .pipe-reviews { font-size: 11.5px; }
  .pipe-empty { padding: 6px 0 2px; }
  .pipe-section { font-size: 13px; margin: 24px 0 0; color: var(--muted);
    text-transform: uppercase; letter-spacing: .04em; }
  .pipe-camp-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap;
    margin-bottom: 10px; }
  .pipe-camp-title { font-size: 14px; font-weight: 650; cursor: pointer;
    overflow: hidden; text-overflow: ellipsis; max-width: 60ch; white-space: nowrap; }
  /* Same k/v strip as the agent sheet's, re-declared rather than borrowed: the
     sheet's is scoped to a fixed-position dialog and picks up its 560px block. */
  .pipe-stats { display: flex; gap: 20px 22px; flex-wrap: wrap; }
  .pipe-stat .k { font-size: 9.5px; text-transform: uppercase; letter-spacing: .06em;
    color: var(--muted); }
  .pipe-stat .v { font-size: 14px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .pipe-census-head { font-size: 10px; text-transform: uppercase; letter-spacing: .06em;
    margin: 14px 0 4px; }
  /* Five tracks: type, count, model, tokens, cost. All five are BOUNDED rather
     than fractional, so the census reads as one compact block on the left of a
     wide card — a fractional first track pushed the money to the right edge of a
     1440px panel with 700px of nothing in between (measured, 2026-08-07). The
     numbers still line up down the card the way the live panel's rail does. */
  .pipe-census-row { display: grid;
    grid-template-columns: minmax(0, 22ch) 4ch minmax(0, 18ch) 9ch 9ch;
    gap: 10px; align-items: baseline; padding: 2px 0; font-size: 12px; }
  .pipe-census-type, .pipe-census-model { overflow: hidden; text-overflow: ellipsis;
    white-space: nowrap; }
  .pipe-census-n, .pipe-census-num { text-align: right;
    font-variant-numeric: tabular-nums; }
  .pipe-census-n { color: var(--muted); }
  @media (max-width: 560px) {
    /* The model column is the one of the five a phone can lose: the type names
       the row and the two money columns are the news. */
    .pipe-census-row { grid-template-columns: minmax(0, 1fr) 4ch 8ch 9ch; }
    .pipe-census-model { display: none; }
    .pipe-controls { gap: 10px; }
  }

  /* ========================================================================
     THE PHONE LAYOUT (portrait). One block rather than a rule tucked beside
     each subject, because unlike the four other 560px blocks in this sheet
     (.sheet-stats, .limits-panel, .sp-palette and .pipe-census-row above — each
     a local tweak to one component) this one is a different ARRANGEMENT of the
     live panel, and it is only legible read end to end.

     IT SITS LAST ON PURPOSE. Everything here overrides a base rule declared
     above it at equal specificity, so source order is what makes it win. The
     only thing after it is the reduced-motion block, which must stay last for
     its own documented reason.

     WHAT IT IS FOR, measured in headless Chrome at 393x852 (iPhone 15,
     portrait) against the real dashboard on 2026-08-05:

       * The document was 748px wide in a 393px viewport — the page scrolled
         sideways and every panel was half off-screen.
       * On a live row, .live-rail alone measured 329px inside a row whose
         content box is 311px. Both other cells were therefore squeezed to
         WIDTH 0: .live-main (twisty, dot, project, title, model, age — which
         session this is) and .live-marks (what it is doing). The row rendered
         as four money columns and nothing else.

     The rail is not at fault. Its fixed tracks are what let the money be read
     straight down the panel, and that is worth more than it costs at every width
     this panel was designed for. 12ch + 11ch + 13ch + 8ch was simply more than a
     393px phone has, so on a phone the row stops being one line.

     THE ONE-TRACK RAIL DOES NOT RETIRE THIS BLOCK (live-row v3). The rail is
     83.1px now, which a phone can afford — but ".live-main"'s own floor is
     402.2px (see its note above) against a 331px row, so the identity cell still
     does not fit on one line at 393px and this stacking is still what puts the
     project, the title and the money on lines a phone can read. What the cut
     changes here is only the rail's own track list, below.

     LANDSCAPE IS NOT FIXED BY THIS BLOCK, AND IS NOT FINE. 560px was chosen as
     the portrait breakpoint the sheet already had, which leaves iPhone 15
     landscape (852px) on the desktop layout. Measured there against this same
     corpus: .live-main is 178px, and after the twisty (12), the dot (8), the
     title's 12ch floor (90.7) and the age, .live-proj is squeezed to
     WIDTH 0 on two rows of three and 11.2px on the third — the project name is
     gone entirely, and the title is cut to its floor. That is the same defect
     as portrait's, one step less severe: portrait loses the whole identity
     cell, landscape loses only the project half of it.
     It is left alone on purpose, not because it works: the reader asked for
     portrait first and reported landscape as usable, and widening this block to
     cover 852 would put the stacked layout on any desktop window under 900px
     too. See "Known gap" in docs/dashboard.md — the fix is a decision about
     breakpoints, not a missing rule. The 561-747px band has the ORIGINAL bug in
     full (at 700px the document is 747px wide and .live-main is 73px).

     THIS SHEET HAS NO COMPILER (see the repo CLAUDE.md, and test/stylesheet.
     test.ts, which exists because an orphaned comment tail in this block's
     prototype silently deleted a whole rule while tsc and 1600 tests stayed
     green). After touching anything below, load the page on a phone and look.
     ======================================================================== */
  @media (max-width: 560px) {
    /* 24px of side padding on a 393px screen is 12% of the viewport spent on
       nothing. The clip is a guard, not a fix: with everything below in place
       the document measures exactly 393px with no uncontained overflow, and
       this only catches a future row whose content is wider than anything in
       the corpus today. */
    body { overflow-x: hidden; }
    header { padding: 10px 12px; gap: 8px 14px; }
    main { padding: 12px 12px 48px; }
    .panel { padding: 12px; overflow-x: auto; }

    /* THE HEADER IS WHAT STANDS BETWEEN THE READER AND THE LIVE PANEL, and on
       a phone that is most of the complaint: with only the padding fixed, the
       first live row began 690px down an 852px screen. So the header keeps
       what a glance needs (who, when, the four totals) and sheds what only a
       sit-down session uses — the "activity window" caption above a control
       whose own buttons say what it is. */
    .header-right { gap: 10px 14px; width: 100%; }
    .window-bar-label { display: none; }
    .window-bar-total { margin-left: auto; }
    /* Four totals as a 4-up grid, not a wrapping flex row: at 28px of gap they
       wrapped 3 + 1, spending a whole line on ALL TIME. */
    .hstats {
      display: grid; grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 4px 8px; width: 100%;
    }
    .hstat .val { font-size: 13px; }
    .hstat .label { font-size: 9px; }
    /* THE TWO PILLS TRAVEL TOGETHER, and they must be ordered or the header
       grows a line. .hstats is width:100% just above, so it takes a row of its
       own and everything before it in flex order is pushed onto a row before
       that: .hnav at the default order:0 sat ahead of the totals and .search-open
       at order:2 sat behind them, which put one pill on each side of the totals
       and made the header 38px taller at 393px (measured, iPhone 15 portrait —
       the same box the block above is written against). Same order value for
       both, so document order keeps Pipeline left of Search, and both land on
       the last row beside the refresh dot. */
    .hnav, .search-open { order: 2; }

    /* THE ORDERED SCALES SCROLL IN THEIR OWN BOX rather than wrapping. The
       activity window measured 723px and the tab strip 423px; both are peers
       in a fixed order (1h 3h 6h 12h 24h 7d 30d — Projects … MCP), and an
       ordered scale broken over rows reads as several groups.
       The tab strip needs "width: auto" as well as the overflow, because its
       base rule is "width: fit-content": such a box sizes to its children and
       never notices the parent it is overflowing, so it has to be told to take
       the width it is given before it can be told to scroll inside it. */
    .hwindow { width: 100%; }
    .window-bar { width: 100%; flex-wrap: wrap; gap: 6px 10px; }
    .seg { overflow-x: auto; max-width: 100%; }
    .seg button { flex: 0 0 auto; }
    .tabs { width: auto; max-width: 100%; overflow-x: auto; }
    .tab { flex: 0 0 auto; }
    .seg, .tabs { scrollbar-width: none; -webkit-overflow-scrolling: touch; }
    .seg::-webkit-scrollbar, .tabs::-webkit-scrollbar { display: none; }
    /* AND A FADE AT THE RIGHT EDGE, because a scroll box with no scrollbar and
       no half-visible item is indistinguishable from a complete one. Measured
       at 393px: the window scale is 475px of content in a 367px box (3m, 6m and
       1y entirely off, with 30d ending 7px before the edge so nothing peeks)
       and the tab strip is 421px (MCP entirely off). Overlay scrollbars on iOS
       appear only DURING a scroll, so without this the only way to discover
       either is a blind sideways swipe on something that looks finished.

       ONLY ON THE TWO THAT ACTUALLY OVERFLOW. CSS cannot ask "are you
       scrollable", and the first version of this masked every ".seg" — which
       put a fade over the word "Tokens" in the two-button Cost/Tokens control
       beside it (112px of content in a 112px box). A fade there is a worse bug
       than the one it fixes: it promises content that does not exist.
       ":first-of-type" is the window scale because ".window-bar" holds exactly
       two divs, the scale then Cost/Tokens, and only the first can overflow —
       eleven options against two. If a third is ever added here, this selector
       is the thing to revisit. */
    .window-bar .seg:first-of-type, .tabs {
      -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 22px), transparent);
      mask-image: linear-gradient(to right, #000 calc(100% - 22px), transparent);
    }

    /* ------------------------------------------------- the live panel's row --
       Four lines, in the order the questions get asked:
         line 1   which session is this, and how long has it been like that
         line 2   what is it called
         line 3   what is it doing
         line 4   the four figures
       .live-parent already lays its three cells out with flex, so giving it
       "flex-wrap: wrap" and each cell a 100% basis is the whole mechanism.
       (A row can be three lines when it has nothing to say on line 3 — an idle
       session with no tool tail and no markers. Measured heights for the four
       rows of the acceptance corpus: 130, 96, 100 and 80px.)

       THE PADDING IS SPLIT because these two rows are not the same size of
       thing. A parent gets 8px, which is what puts the shortest row (80px)
       comfortably past a 44px touch target without a min-height — an earlier
       cut of this block carried "min-height: 44px" and it was INERT, since the
       shortest row this layout can produce is already 80px. A subagent row
       keeps a tighter 4px: its base is 2px (see .live-krow above), and sharing
       the parent's selector silently gave it 8px — 12px taller per row, which
       across the twelve subagents a fanned-out session can draw is ~144px of
       scroll spent on padding, on the most vertically constrained device there
       is. 4px is still double the base, which the wrapped rows need. */
    .live-parent, .live-krow { flex-wrap: wrap; row-gap: 2px; }
    .live-parent { padding: 8px 6px; }
    .live-krow { padding: 4px 6px; }

    /* .live-main WRAPS TOO, and stacking the three cells was not enough
       without it: the identity cell still had to fit the project AND the title
       on one 331px line. The title is elastic and the project shrinks to
       nothing — deliberately, see the .live-proj note above, because on a
       desktop the TITLE is the scarce one. On a phone that inverts, and rows
       rendered as "claud…" and "claude-…": two different sessions,
       indistinguishable, on the one panel whose job is to tell them apart.
       The project is the identity here — it is short, it is the folder you
       would attach to, and there are rarely more than a handful on screen. The
       title is prose, and prose can have a line of its own. */
    .live-main { flex: 1 1 100%; min-width: 0; flex-wrap: wrap; row-gap: 1px; }
    /* AND THIS RULE ALSO UNDOES THE PROJECT-ONCE SUPPRESSION, which is not a
       side effect — it is the reason ".live-proj.repeat" is a cap in the desktop
       sheet rather than blanked text in liveRow. Same specificity as
       ".live-proj.repeat" and later in source, so the name comes back on every
       row here. On a desktop the repeat is 20ch of noise in a starved cell; on a
       phone it is the only thing on line 1 that says which session this is, and
       the two answers have to be allowed to differ. */
    .live-main .live-proj { flex: 0 1 auto; max-width: 100%; }
    .live-main .live-title { flex: 1 1 100%; min-width: 0; order: 2; padding-left: 20px; }
    /* An UNTITLED session's title cell is emitted empty, to hold the desktop's
       trailing column (see liveRow). Here that cell is a whole line, so an
       empty one is a blank line per row on the panel with the least vertical
       room there is. */
    .live-main .live-title:empty { display: none; }
    /* Everything that is not the project or the title stays on line 1, and the
       age carries its "% ctx" with it: the two are ONE flex item here
       (".live-when" — see its rule on the desktop sheet), ordered after the
       attach control and pushed right by the auto margin, so line 1 ends
       "working 10m · 75% ctx".
       THEY HAVE TO BE ONE ITEM. As two, this line's own wrap split them: a long
       project ("meadow-contribution-beregning" is 190px of a 331px line) left
       no room for both, and flex breaks lines by item — so the age stayed put
       and "% ctx" wrapped alone onto a line between the project and the title.
       An orphaned percentage says nothing on its own; ordering cannot fix it,
       because the two were never adjacent across the break. Grouped, the pair
       moves down together and stays right-aligned on its own line. */
    .live-main .live-attach, .live-main .live-when { order: 1; }
    .live-main .live-when { margin-left: auto; }
    /* The model is a fact the drill-down carries, and on a phone it costs a
       fifth of the identity line to say the same thing on every row. */
    .live-main .live-model { display: none; }

    /* The 20px indents below clear the TWISTY COLUMN — its 12px box plus the
       row's 8px gap, the same 20px the panel's own left edge arithmetic counts
       (see the .live-main note above). Measured at 393px: the twisty sits at
       x=31, the dot at x=51, and every indented line starts at x=51 — level
       with the dot, and 16px short of the project name at x=67.
       Level with the DOT and not with the project on purpose: the project is
       the only variable-width thing on line 1, so indenting to it would give
       the panel a left edge that moved from row to row. */
    .live-marks { flex: 1 1 100%; max-width: 100%; min-width: 0; order: 3;
      padding-left: 20px; flex-wrap: wrap; row-gap: 1px; }
    .live-tool { max-width: 100%; }

    /* THE RAIL keeps being a grid — the money still reads straight down the
       panel, which is the whole point of it — but its track becomes a fraction
       of the phone's width instead of a character count. It DECLARES ITS OWN
       TRACK LIST rather than inheriting the desktop's: the base rule sizes in
       "ch" against a viewport this block exists because the "ch"s did not fit.

       ONE TRACK NOW, and the block shrank with the desktop rail rather than
       ahead of it (live-row v3). It was four fractions —
       "1fr 1fr 1.15fr .6fr" — for cost / burn / % by reset / ctx; three of those
       cells no longer exist on any row, and four tracks under a one-cell rail
       would draw the cost at a quarter width against the left edge of a phone
       row that has nothing else on its line. The invariant is unchanged and is
       the reason this is still a grid: a subagent's cost lands in the same track
       as its parent's. */
    .live-rail {
      order: 4; flex: 1 1 100%; width: 100%;
      grid-template-columns: minmax(0, 1fr);
      gap: 6px; padding-left: 20px; font-size: 11px;
    }
    .live-rail > * { overflow: hidden; text-overflow: ellipsis; }
    .live-rail .live-cost { font-size: 13px; }

    /* THE ATTENTION MESSAGE IS THE REASON TO READ THIS PANEL ON A PHONE, so it
       is the one string here allowed to WRAP rather than ellipsise. It is the
       hook's own words — "Claude needs your permission to use Bash (rm -rf
       node_modules)" — and it shares .live-marks with the compacting chip and
       the honesty markers, which on a 331px line left it as "Claude needs your
       permission…": the half that says something is wrong, without the half
       that says what. A clipped tool tail costs a detail; a clipped permission
       prompt costs the trip to the laptop the phone was meant to save. */
    .live-attn-msg {
      flex: 1 1 100%; max-width: 100%;
      white-space: normal; overflow: visible; text-overflow: clip;
    }

    /* The subagent rows, one size down. Their desktop indent is 36px, which is
       11% of a 331px row spent before the first character; 20px is the same
       column the other indents here use, so the tree lines up with them.
       The elbow narrows with it, and 12px is MEASURED CLEARANCE rather than a
       proportion: .live-kid::before draws the vertical at left:13px, so the
       elbow ends at 13 + 12 = 25px and the child row's text begins at 26px.
       One pixel of margin — tightening either number further makes them touch,
       which is why this pair is stated rather than derived. */
    .live-kid { padding-left: 20px; }
    .live-kid::after { width: 12px; }
    .live-kdesc { flex: 1 1 100%; order: 2; padding-left: 14px; }
    /* THE SENTENCE LINE ON A PHONE — and the parent-level indent is NOT re-cut,
       which is doubly true now. Since live-uniform (PR #130) no sentence renders
       at parent level at all: a session's own words sit on its "main loop" row
       inside ".live-kid", so the only rule that fires here is the child one
       below. What follows is the record of why there is no phone override, kept
       because the desktop declaration it argues about is still in the sheet as
       the same fallback.
       It shipped as "padding-left: 20px" on the argument that 20px is "the
       column everything else in this block uses", and that argument compares two
       lengths measured from different origins: ".live-marks" and ".live-rail"
       are CHILDREN of ".live-parent", so their 20px sits inside the row's own
       6px padding and lands at 26px — level with the dot, exactly as their
       comment says. ".live-say" is a SIBLING of the row, so its padding is
       measured from the block's edge: the same 20px put the sentence at 20px,
       i.e. 6px LEFT of the dot it was supposed to line up under, and the panel
       got a left edge that stepped outward on the one line that is prose. The
       twisty column is 12px + the row's 8px gap + 6px of row padding = 26px at
       every width, so the desktop value is already the phone value and the
       override is deleted rather than retuned. Measured at 393px, when that
       case still existed: dot x=51, sentence x=51.
       THE CHILD'S 14px IS KEPT — and it is the LIVE rule, not the fallback — and
       is right for the same arithmetic done
       correctly: ".live-kid > .live-say" is a child of ".live-kid" (20px here,
       36px on the desktop), so it lands at 34px against a child dot at 20+6=26 —
       8px right of its own dot, the same relation the desktop has at 50 vs 42.
       One x per nesting level, on a phone too.
       THE TWO-LINE CLAMP IS THE SAME HERE, and it binds rather than idles: 240
       chars is ~4 lines at 393px, so this is the width the clamp was chosen for.
       Unclamped prose about what a session is doing would cost four lines per row
       on the panel with the least vertical room there is — the one string allowed
       to run long here is ".live-attn-msg", because a clipped permission prompt
       costs the trip to the laptop the phone was meant to save. */
    .live-kid > .live-say { padding-left: 14px; }
    /* THE MODEL IS WHAT GIVES WAY ON LINE 1, and without this cap nothing
       does. Every order-0 cell on this row inherits "flex: 0 0 auto" with
       nowrap, so line 1 has no elastic member at all and the only way to make
       room is to cap one of them.
       LINE 1 NO LONGER FITS EVERYTHING ON THE WIDEST MODEL, and the rule is kept
       for what it still buys rather than for the premise it was written on. That
       premise — "three order-0 cells, 31px of slack, one chip" — was measured
       before live-row v3 PR 2, which put four nowrap cells and a prose twisty on
       a delegating "main loop" row.
       RE-MEASURED ON THE REAL PAGE AT 393px, live-row v3 PR 4 fix round, with
       the harness's own corpus (bun run scripts/measure-live-row.ts
       --dump-fixture, then drive /api/live with it). The previous numbers here
       were stale by the deleted prose twisty and its gap, ~33px: the row's
       content box runs x=51 to x=362 (311px), and on the widest model
       ("Opus 5 (1M context)") the cells are "main loop" 57.3 ending at 122, the
       model 106.6 ending at 237, and "12 tools" 58.8 ending at 304 — 58px short
       of the edge, of which the 8px gap leaves 50 for a "waiting on 2" that
       wants 81.5. IT WRAPS, and the row goes 29px -> 49px.
       ON THE SHORT MODEL IT FITS: "Fable 5" is 38.2px, so the same row ends with
       "waiting on 3" at x=325 against 362 — 37px to spare, one line, 29px tall.
       So the wrap is a property of the long model label, not of the two chips.
       THE WRAP IS ACCEPTED, not tuned away. Fitting the second chip on the long
       label means cutting the model to ~19% (≈61px, "Opus 5 (1M…") on every
       phone row, all the time, to save 20px of height on the delegating ones —
       and the model is the cell that tells a Fable loop over Opus finders apart.
       Nothing
       overflows and nothing is unreadable: the document stays 393px wide
       (measured, not assumed), both chips render whole, and the wrapped chip is
       directly under the count it belongs beside. Agent rows absorb their own
       chip on line 1 without wrapping at the same width — the roomiest in the
       corpus is "opus-finder / opus-5 / running 18m / 9 tools" ending at x=315
       with 47px to spare, and the TIGHTEST is "opus-implementer / opus-5 /
       running 36m / 41 tools", which lands on x=362, the content edge itself,
       with nothing left. It fits; it is one wider type name from not fitting,
       and the failure there is the same accepted wrap.
       WHAT THE CAP STILL BUYS is the FIRST chip. Measured at 393px with a
       longer name ("Claude Opus 5 (1M context) preview", 190px natural): the
       cap ellipsises it to 124px and "12 tools" stays on line 1; with
       "max-width: none" the model renders whole and BOTH chips drop to line 2.
       At the shipped name the cap does not bind at all (40% of the 311px
       content box is 124px, the model is 107px) — it binds only on the long
       names, which is what a max-width is for.
       IT IS A MAX-WIDTH AND NOT A SHRINK FACTOR, which is the whole reason this
       rule looks the way it does: a wrapping flex container WRAPS BEFORE IT
       SHRINKS — line breaking uses each item's hypothetical size, so
       "flex-shrink: 1" on the model is inert here (measured: chip still on
       line 2 at 393). "flex: 1 1 0" does put the chip on line 1, by making the
       model's hypothetical size zero, but then flex-grow inflates the cell to
       fill the line and the chip detaches to the right edge on EVERY row,
       including the short-model ones that never had a problem (measured: model
       box 107px -> 399px at 560). A max-width binds only on the rows that
       overflow: measured, "Opus 5 (1M context)" renders whole and untouched at
       both widths, and only the longer name ellipsises, at 124px on a 393
       screen and not at all on a 560 one. The percentage resolves against the
       row's own content box, so the cap loosens exactly as the screen widens.
       The model is the right cell to cut: the type names the row, the chips are
       eight and twelve characters and are this row's news, and the model is the
       one cell here the drill-down also carries. Scoped to ".live-krow" because the
       parent row's model is hidden outright at this width. */
    .live-krow .live-kmodel { min-width: 0; max-width: 40%;
      overflow: hidden; text-overflow: ellipsis; }
    .live-krow .live-tool { flex: 1 1 100%; order: 3; padding-left: 14px; }
    .live-krow .live-rail { order: 4; flex: 1 1 100%; width: 100%; padding-left: 14px; }
  }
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
    <a class="hnav" href="#/pipeline"
       title="The shipping-pipeline ledger: merges, gates, reviews and campaigns">Pipeline</a>
    <button class="search-open" id="searchOpen" type="button"
            title="Search transcripts (⌘K, or / anywhere on the page)">
      <span class="search-open-icon" aria-hidden="true">⌕</span>Search<span class="search-open-kbd">⌘K</span>
    </button>
    <div class="hstats" id="hstats"></div>
    <div class="refresh-dot" id="refreshDot" title="Refreshing…"></div>
  </div>
</header>
<main id="app"><div class="loading">Loading…</div></main>
<script type="module" src="/app.js"></script>
</body>
</html>`;
