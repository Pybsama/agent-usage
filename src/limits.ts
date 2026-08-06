// The rate-limit and calibration layer: everything the dashboard knows about
// Anthropic's 5-hour and weekly windows, the Fable-5 gauge fitted against them,
// and the window vocabulary (`?window=…`) the recent/series/concurrency routes
// share with them.
//
// Lifted out of `server.ts` whole. Nothing here touches a `Request` or a
// `Response` — the routes in `routes.ts` are the only callers, and they hand in
// the store, the snapshot dirs and the clock. Keeping the arithmetic on this
// side of that line is what lets a limits question be answered (and tested)
// without a socket.

import {
  bestSnapshot,
  isFrozenBlob,
  readSnapshotsFrom,
  type RateWindow,
  type RateLimitSnapshot,
} from "./ratelimits";
import type { SqliteStore } from "./store";
import type { RateLimitGaugeInput } from "./metrics";
import { computePace, MIN_RECENT_SECONDS, type RecentUsageSlice } from "./pace";
import { findWeek, type CalibrationHistory } from "./calibrate";
import { clampInt } from "./http";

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
export const FABLE_MODEL_LIKE = "claude-fable%";
export const SEVEN_DAY_SECONDS = 7 * 24 * 3600;
export const FIVE_HOUR_SECONDS = 5 * 3600;
/** A snapshot older than this has no active session refreshing it (=> stale). */
export const STALE_SNAPSHOT_SECONDS = 15 * 60;
/**
 * How far back the pacing burn rate is measured, per window (see `pace.ts`).
 * The 5-hour gauge answers "am I about to run out of THIS session", so it reads
 * the last hour; a week-long window projected from one hour of work would swing
 * absurdly, so the weekly gauges read a full day — which correctly averages in
 * the hours you weren't working.
 */
const RECENT_BURN_FIVE_HOUR_SECONDS = 3600;
const RECENT_BURN_WEEKLY_SECONDS = 24 * 3600;
// Upper bound for the `window` query param (minutes): 365 days. Used by
// `resolveWindow` so a bogus/huge value clamps to the same ceiling the
// overview's "1y" toggle actually requests.
const WINDOW_MAX_MINUTES = 525_600;

/** The `fivehour` token's fallback span, in minutes — a rolling 5 hours. */
const FIVE_HOUR_MINUTES = FIVE_HOUR_SECONDS / 60;

/** A plain rolling window of `minutes`, labelled with its own minutes count. */
function rollingWindow(now: Date, minutes: number): ResolvedWindow {
  return {
    sinceIso: new Date(now.getTime() - minutes * 60_000).toISOString(),
    label: String(minutes),
  };
}

/** A resolved `?window=` — the span's start, and the label to echo back. */
export interface ResolvedWindow {
  sinceIso: string;
  label: string;
}

/**
 * Whether the `fivehour` token may anchor to the snapshot's real window rather
 * than degrade to a rolling five hours. Two conditions, and both exist so the
 * series cannot claim an alignment the 5-hour card is not showing:
 *
 *   * the RAW `resets_at` is still in the future. `buildLimits`' `win()` drops
 *     a window whose reset has passed ("no ghost data"), so anchoring through
 *     `currentResetAt` here would answer `window: "fivehour"` on a request
 *     whose `/api/limits` sibling is serving `fiveHour: null`.
 *   * the snapshot is fresher than `STALE_SNAPSHOT_SECONDS` — the same
 *     threshold `/api/limits` reports as `stale`. The card renders a stale
 *     snapshot but renders it FLAGGED; a window label is a single token with
 *     nowhere to carry that flag, so it degrades instead. `currentResetAt`'s
 *     back-to-back assumption is only credible a hop or so out anyway: a
 *     five-hour window starts at the first message after the previous one
 *     expired, not on a fixed grid.
 */
function fiveHourIsLive(snap: RateLimitSnapshot | null, nowSec: number): boolean {
  if (!snap?.fiveHour) return false;
  return (
    snap.fiveHour.resetsAt > nowSec && nowSec - snap.ts <= STALE_SNAPSHOT_SECONDS
  );
}

/**
 * Resolve a `window` query param to BOTH the window start and the label to echo
 * back, shared by `/api/recent`, `/api/delegation`, `/api/recent-series` and
 * `/api/concurrency` so they speak the exact same vocabulary: a minutes count
 * (default 60, clamped to [5, 525600]) OR one of two limit tokens — `weekly`
 * (usage since the last weekly limit reset, resolved from the same snapshot the
 * "Weekly · all models" gauge uses) and `fivehour` (the same for the 5-hour
 * window). Both fall back to a rolling span of the window's own length when no
 * snapshot carries that window, and the label then says so: `fivehour` echoes
 * `"300"`, which is also exactly the minutes value a client could re-request to
 * get the same data.
 *
 * ONE function returning both, rather than a since-resolver and a
 * label-resolver: the label is a claim ABOUT the span, and two resolvers each
 * doing their own snapshot read — with the route's DB work between them — could
 * read two different snapshots and echo a label describing a window the data
 * does not come from. It also halves the snapshot reads, and it removes an
 * optional-argument trap: the label resolver's `rateLimitsDirs` was optional,
 * and omitting it silently returned `"300"` for a perfectly anchored window.
 * `now` is passed in so every endpoint shares one clock.
 */
export function resolveWindow(
  windowParam: string | null,
  now: Date,
  rateLimitsDirs: string[],
  weeklyWindowStartISO?: string,
): ResolvedWindow {
  const nowSec = Math.floor(now.getTime() / 1000);
  if (windowParam === "weekly") {
    const snap = bestSnapshot(readSnapshotsFrom(rateLimitsDirs), nowSec);
    return {
      sinceIso: weeklyWindowFor(snap, nowSec, weeklyWindowStartISO).weeklyStartIso,
      label: "weekly",
    };
  }
  if (windowParam === "fivehour") {
    const snap = bestSnapshot(readSnapshotsFrom(rateLimitsDirs), nowSec);
    return fiveHourIsLive(snap, nowSec)
      ? { sinceIso: fiveHourWindowFor(snap, nowSec).startIso, label: "fivehour" }
      : rollingWindow(now, FIVE_HOUR_MINUTES);
  }
  return rollingWindow(now, clampInt(windowParam, 60, 5, WINDOW_MAX_MINUTES));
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
export function weeklyWindowFor(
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

interface FiveHourWindow {
  /** Symmetry: `weeklyWindowFor` returns its start both ways too. */
  startSec: number;
  startIso: string;
}

/**
 * The 5-hour cost window: `resets_at − 5h` when the snapshot carries a
 * five-hour window, else a trailing 5 hours. The sibling of `weeklyWindowFor`,
 * and rolled forward through `currentResetAt` for the same reason — a snapshot
 * captured just before a rollover reports a `resets_at` that has already
 * passed, and subtracting five hours from THAT names the PREVIOUS window.
 *
 * Whether a window is worth anchoring to at all is NOT decided here: that is
 * `fiveHourIsLive`, which both the `fivehour` token and (through `win()`'s own
 * "no ghost data" rule) the 5-hour card gate on. In the paths that survive that
 * gate the roll-forward is a no-op, and it stays for the one caller that runs
 * without it — `buildLimits` computes this window's usage before `win()` has
 * decided whether to publish it.
 *
 * There is no `weeklyWindowStartISO`-style override here: that clamp exists for
 * out-of-band weekly resets, which are a weekly-quota event.
 */
export function fiveHourWindowFor(
  snap: RateLimitSnapshot | null,
  nowSec: number,
): FiveHourWindow {
  const startSec = snap?.fiveHour
    ? currentResetAt(snap.fiveHour.resetsAt, FIVE_HOUR_SECONDS, nowSec) -
      FIVE_HOUR_SECONDS
    : nowSec - FIVE_HOUR_SECONDS;
  return { startSec, startIso: new Date(startSec * 1000).toISOString() };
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
export function sessionBurnPerHour(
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

export function buildLimits(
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

  // The 5-hour window's own consumption (a different, shorter span than
  // weekly). Through `fiveHourWindowFor` so this figure and the `?window=
  // fivehour` series are anchored by one piece of arithmetic, not two.
  const fiveHourUsage = snap?.fiveHour
    ? store.usageSince(fiveHourWindowFor(snap, nowSec).startIso)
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
export function limitsGauges(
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
