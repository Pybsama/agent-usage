# Realtime usage limits (5-hour / weekly / Fable 5)

> Part of the [claude-usage docs](../README.md#documentation).

The 5-hour and weekly (7-day) usage-limit percentages are **not** in the
transcripts — the only machine-readable source is the JSON blob Claude Code pipes
to the status-line command on each refresh (`rate_limits.five_hour` /
`rate_limits.seven_day`, each `{ used_percentage, resets_at }`). So the dashboard
captures them from the status line rather than the ingest pipeline:

1. **Capture.** `scripts/capture-ratelimits.sh` reads that status-line blob on
   stdin and writes a compact per-host snapshot to `data/ratelimits/<host>.json`
   (atomic; skips API-key sessions that have no `rate_limits`). Wire it into
   `~/.claude/statusline.sh` with one backgrounded line right after `input=$(cat)`
   (so it never adds prompt latency):

   ```bash
   printf '%s' "$input" | /ABS/PATH/claude-usage/scripts/capture-ratelimits.sh >/dev/null 2>&1 &
   ```

   `deploy/install-capture-scripts.sh` does this wiring for you (and the live
   heartbeat's) with the right per-host transport — see
   [Live sessions](./live-sessions.md).

2. **Serve.** `GET /api/limits` folds together the snapshots from the local dir
   (default `data/ratelimits`, override via `startServer({ rateLimitsDir })`)
   **plus** the `.claude-usage-ratelimits/` subdir of every configured remote
   root, picks the **most advanced** across all of them (see below), and returns
   the two gauges plus reset countdowns, the snapshot's age, and a `stale` flag.
   The overview page renders them above the tabs, flagging a snapshot older than
   15 min as stale.

**Most-advanced-wins, not freshest-wins.** Claude Code re-renders an *idle*
session's status line using the `rate_limits` from that session's last API turn,
so a lagging payload can land on disk with a brand-new capture timestamp. Picking
by capture time would let an idle session's 0% overwrite a live 41%. Since
percentages only grow within a window and windows are back-to-back, the fold
instead orders payloads by how far they reach — weekly reset, then weekly %, then
5-hour reset, then 5-hour % — and capture time only breaks exact ties.

Two guards sit in front of that compare, both judged against **wall-clock now**:
a snapshot whose anchor window reset more than 15 min ago is a *frozen blob* and
loses to any live snapshot, and an already-reset window is dropped rather than
rendered as a ghost gauge. Wall-clock matters — a blob that was live when it was
written still describes a dead window hours later. That fossil shape is real: a
host whose only interactive session ended long ago (headless work never renders a
status line, so nothing refreshes its snapshot) leaves a blob that would
otherwise look live forever and could out-advance a genuinely live remote one.

Because the limit is account-global, one fresh snapshot from **any** machine is
authoritative for the whole account. The catch: the gauge is only as current as
the *most advanced live snapshot the dashboard host can see*. A snapshot captured on the
dashboard host itself is served directly; a snapshot from a **push-only** machine
(one that rsyncs its transcripts in but can't be served from — e.g. a MDM
laptop) only arrives if its capture writes into the synced transcript tree. Point
that machine's capture at a dir inside `~/.claude/projects/` so it rides the
existing rsync:

   ```bash
   export CLAUDE_USAGE_RATELIMITS_DIR="$HOME/.claude/projects/.claude-usage-ratelimits"
   printf '%s' "$input" | /ABS/PATH/claude-usage/scripts/capture-ratelimits.sh >/dev/null 2>&1 &
   ```

   It lands on the dashboard host at
   `data/remote/<host>/.claude-usage-ratelimits/` (the transcript scanner ignores
   it — it only walks `*.jsonl`), where `/api/limits` folds it into the pool. Without
   this, the gauge only advances when a session runs on the dashboard host, so it
   lags the machine you're actually working on.

## Estimated limits ("how much is left")

The status line gives a **percentage**, not an absolute budget. So for each
window the panel back-extrapolates a budget from your own measured consumption:
if `used%` of the window equals `$X` of dashboard-measured (list-price) spend,
then `100% ≈ $X / (used%/100)`, and the remainder is the headroom. Shown as
`≈ $… left (est.)` under the 5-hour and weekly gauges. These are in **this
dashboard's units, not Anthropic's internal quota unit** — a self-consistent
projection of headroom, not a real dollar quota. It's roughest for the blended
all-models window (models are weighted differently) and cleanest for a single
model.

## Pacing ("will it last until the reset?")

A percentage and a countdown don't answer the question you actually have
mid-session: *at the rate I'm going, do I run dry before the reset?* So every
gauge (5-hour, weekly all-models, and the estimated Fable weekly) also carries a
`pace` block, computed in `src/pace.ts` and rendered under the bar. On the
weekly all-models card the first two bullets below are drawn into the burn-up
chart rather than onto a bar — same numbers, same colors, see
[When during the week did I spend it?](#when-during-the-week-did-i-spend-it):

* **A projection on the bar** — a ghost segment from the current fill to where
  the burn rate lands at the reset, colored by *that* number (so a bar heading
  past the cap goes red before the fill does) and capped with a wall marker
  when it reaches 100%.
* **A tick** at the fraction of the window that has *elapsed* — the on-track
  mark: where the fill would sit under a perfectly even burn (halfway through
  the week, it's at 50%). Fill behind it = you've banked a cushion; past it =
  you're ahead of the clock's budget.

  The tick is a **position**, the ghost is a **projection**, and they can point
  different ways: Fable can sit behind the tick (cushion banked) and still show
  a red ghost (the current rate spends that cushion and more before the reset).
  That's not a contradiction — it's "comfortable so far, too fast right now",
  which is the whole point of showing both. Being behind the tick means exactly
  one thing: continuing at your *average* pace lands under 100%. Hover the rate
  line for that average projection as a number.
* **`10%/h now · 36%/h to spare`** — your measured burn rate against the
  *allowance*: the remaining `%` spread over the remaining time, i.e. the
  fastest you can go from here and still land at exactly 100%. Both are in % of
  that window per hour, so they're directly comparable to the gauge; hover for
  the `$/h` and `tok/h` equivalents (measured and allowed).
* **A verdict** — `on pace` / `tight` / `running out`, then either where the
  current rate lands you at the reset (`lands ~45% at reset`) or how far you
  fall short (`empty in 2d 18h — ~1d 23h short of the reset`). "Tight" starts at
  a projected 85%: under the cap on a straight line, but one busy afternoon
  from being over it.

The burn rate is measured from the dashboard's own ingested spend over the tail
of the window — **the last hour** for the 5-hour gauge (the question there is
"am I about to lose *this* session"), **the last 24 h** for the weekly ones (a
week-long projection off one hour of work swings absurdly; a full day correctly
averages in the hours you weren't working). That spend becomes a percentage via
the same back-extrapolated budget as above, so it inherits the same caveat: the
units are self-consistent projections, not Anthropic's quota unit. When too
little of the window has elapsed to measure a slice (under 15 min), the pacing
falls back to the whole-window average and the line says `avg` instead of `now`.

Fable paces the same way, on the **same weekly reset** as the all-models window
(the two windows roll over together) — but against its own estimated line, so
`budget − offset` is the `$` that maps 0→100%. It needs a snapshot for the reset
instant: with no snapshot at all there's nothing to pace against and the block
is omitted.

## Where the week is actually going

Everything above is a **rate**, and a rate is a straight line: it spreads the
last 24 hours evenly over every hour that is left, including the eight you spend
asleep. That is why the card can say `empty in 22h` at 23:00 and mean 03:00.

So the weekly all-models window also carries a second, hour-by-hour answer —
`snapshot.sevenDay.pace.projection`, computed in `src/projection.ts` — which
predicts *which hours burn* rather than smearing one average across all of them.
The model is a **two-state Markov chain over hours**: an hour is either burning
(≥ $1 of priced spend) or idle, and the thing the data actually knows is that a
burst in progress tends to continue. Over the checked-in backtest fixture
(`test/fixtures/projection-hourly.ts`, 1176 hours) `P(next hour burns | burning
now)` is **81 %** against **19 %** from idle — whether something is running right
now is a 4× stronger signal than what o'clock it is. The clock is still a hard
veto, though (from idle, between 00:00 and 06:00, the measured probability is
**0 %** across 285 observations), so the transitions are learned per local hour
of day: persistence makes the positive prediction, the clock vetoes it. Expected
spend for a future hour is then `P(active) × $ per RUNNING hour this window` — a
rate whose denominator is hours you were actually working, so it is not diluted
by the night.

**It wins the backtest.** `test/projection.test.ts` replays 81 past instants
through recorded weeks and scores the landing error (`|projected − actual|`, in
percentage points of the cap) against the shipped 24 h rate as the baseline:

| | median | P90 |
| --- | --- | --- |
| burst persistence (this model) | **8.6** | **25.0** |
| 24 h-rate baseline (the `pace` block) | 15.0 | 43.1 |

**And it is purely additive.** `pace.status`, `pace.projectedEndPercentage`,
`pace.exhaustsInSeconds` and `pace.averageProjectedEndPercentage` keep their
straight-line values whether or not a projection is present — the ghost segment
and its colour, the `lands ~45% at reset` verdict, the `empty in …` branch and
the average hover all still read those. The projection carries its **own**
`landing` / `emptyAt` / `status` (same 85 % "tight" threshold) plus
`ratePerRunningHour` and `sparePerRunningHour`, and a card adopts it by reading
those instead.

Three windows, one of them wired: **weekly all-models only.** Five hours is too
short a horizon for a chain over hours — that card keeps its 1-hour rate — and
the Fable gauge is wired beside its own chart. `projection` is also `null`
whenever the window has no back-extrapolated budget, since the model needs
`$ per percentage point` = `costBudgetUSD / 100`: that is every weekly window
from its reset until the status line first reports 1 % (~$33 of spend), which is
routine rather than an error, and the card falls back to the straight line.

**The five weeks behind it are cached, and that is part of the feature.** The
chain learns from the four local weeks *before* the window opened, and seeds
itself on the window so far — one hourly `GROUP BY` over that span is **493 ms**
measured on the 330 k-row production DB, against an `/api/limits` that rides in
the first paint's 12-request `Promise.all` and a 60 s refresh. So `limits.ts`
keeps an **append-only** hourly map (`windowHourly`), warm **~1-2 ms**:

* the **pre-window prefix** is built once and then only when something lands in
  it, and never on the request path: the build rides on the serve job's **ingest
  tick**, whose first run is synchronous between the listener binding and the
  first request being served. That placement is what keeps the 412 ms cold build
  out of the first paint — a `setTimeout(0)` warm-up loses that race, and the
  first `/api/limits` after a boot measured **~710 ms** against **~205 ms** here
  (three interleaved rounds against a copy of the production DB, full week
  in-window) — and it is also what absorbs the **weekly rollover**, which happens
  mid-process once a week and changes the cache key for all five weeks at once;
* the **in-window span** grows an hour at a time and is appended to, never
  re-scanned. An hour is frozen only once it ends before
  `now − REMOTE_SIGNAL_LAG_MS` — ingest ticks every minute and a pushed remote's
  last ~2.5 min are structurally absent from this DB — so the one or two hours
  inside that boundary are re-read live every request;
* the series is clamped to the corpus's **first row** (`MIN(timestamp)`, ~15 µs).
  Hours before it are *unknown*, not idle. Read as idleness they are all
  (idle → idle) observations, they crush the chain's `ia` transition, and the
  model concludes you will not start again — measured on a 12-day corpus with a
  rigid daily habit, a landing of **20.5** with the clamp against **16.3**
  without it, on identical rows.

**Rows still arrive into hours the cache thinks are settled** — the Mac Pro is a
laptop, and a weekend away puts its backlog not just behind the freeze boundary
but inside the *prefix* of a window that is already open. Three checks catch
that, cheapest first, and the first of them is what keeps the cache from
thrashing on ordinary live ingest:

1. the store's **write mark** (`takeMessagesWriteMark`, 10-25 µs including the
   pragma below) — the oldest row timestamp *this process* has written since the
   last check. It says how far back the write reached, so a minute of live rows
   at `now` invalidates nothing while a late arrival drops exactly the spans that
   contain it. It is also exact for an upsert that rewrites an existing row's
   tokens in place, which a row `COUNT(*)` cannot see at all;
2. **`PRAGMA data_version`** (part of the same mark) — SQLite's flag for
   "another *connection* committed". The serve job is not the only writer: the
   `sync` LaunchAgent ingests into the same file every 600 s, and delivering that
   backlog is its whole purpose;
3. only when (2) fired, **`messageCountBetween`** over exactly the hours each
   span holds — because `data_version` says only *that* something committed,
   never where. Not free: 3-5 ms over the window and ~11 ms over the prefix's
   four weeks, which is precisely why it hides behind (2) instead of running on
   every request.

Any of them firing rebuilds the affected span on the next **ingest tick**, off
the request path.

The map is kept per **store**, not per module (`bun test` builds several servers
over different temp DBs in one process), holds the **last two** window keys so
that two hosts disagreeing about `resets_at` across an hour boundary cannot
alternate the key and pay a cold rebuild per flip, and keeps the per-model split
the `(hour, model)` grouping returns for free.

## When during the week did I spend it?

A flat bar answers *how much* and *am I on pace*, but it cannot answer *when*: a
week burned in two days and a week burned evenly draw the identical bar. So the
**weekly all-models card** renders its gauge as a **burn-up chart** instead of a
bar (the 5-hour and Fable cards keep theirs) — x is time across the real
reset-to-reset window, y is 0–100 % of the limit, and the curve is cumulative
spend. A flat stretch is a pause; a steep one is a burst.

It reuses the existing series route, so **nothing new is collected**:
`GET /api/recent-series?window=weekly&bucket=60` returns ~169 hourly buckets
aligned to the actual reset (`resolveWindowSince` → `weeklyWindowFor`, not a
calendar week). `bucket=` is the client pinning the grid: the route's own ladder
gives a week 3-hour columns (~56 of them), which draws the curve as a staircase
— see the bounds on that param in [the API page](./api.md). The chart carries
the same three readings the bar does, over time rather than at a point:

| bar | chart |
| --- | --- |
| the fill | the curve |
| the projection ghost | the dashed continuation past `now` |
| the on-track tick | the dashed 0→100 % diagonal (even burn to the reset) |

plus a faint per-bucket spend underlay (intensity, where the curve shows
effect), midnight gridlines with weekday ticks, and the remaining window shaded
rather than cropped — the empty space on the right *is* the headroom.

**The anchoring is what makes it honest.** There is no history of the limit
percentage to plot: the status line reports only the *current* value and
`data/ratelimits/<host>.json` is overwritten in place. What we do have is
per-message cost with timestamps. So the chart plots cumulative **cost, scaled
so its last point lands exactly on the measured `usedPercentage`**. It therefore
never claims dollars and the limit are the same currency (they are not — see the
Fable offset below for the same mismatch); it claims only the *shape* of the
week, and its head is by construction the number printed above it. A drifting
cost↔limit ratio bends the curve slightly — it cannot make the chart disagree
with the gauge. `test/webclient.test.ts` pins that invariant across three very
different week shapes.

When the shape isn't worth drawing — no series (the fetch is allowed to fail
independently), no spend in the window, or a reset instant that has already
passed — the card falls back to the plain bar.

## The separate Fable weekly limit

Fable 5 **does** have its own weekly cap — but Claude Code's status line does
**not** expose it (the `rate_limits` object only ever has `five_hour` and
`seven_day` / "all models"; the API headers are all
`anthropic-ratelimit-unified-*`). Only **Claude Desktop / claude.ai** shows the
Fable bar. So the dashboard estimates it: set `fableWeeklyBudgetUSD` in the
config, derived from a Desktop reading —
`fableWeeklyBudgetUSD = <Fable weekly $ spent> ÷ <Fable used %>` (e.g. `$621 /
0.70 ≈ 887`). When set, an **estimated Fable weekly gauge** appears; recalibrate
by re-reading Desktop as it drifts. Without it, the panel still shows Fable-5
consumption (tokens/cost this week and its share of weekly spend).

**Two-point calibration (`fableWeeklyOffsetUSD`).** A single budget forces the
gauge through the origin (`spent ÷ budget`), but Anthropic's weekly meter and
our list-price `$` don't share an origin — early-week cache-heavy spend costs
more in our model than their `%` counts — so the single-point gauge reads low
and drifts *further* low as the week progresses (each recalibration yields a
smaller budget). Fix it by fitting a line through **two** Desktop readings
`(frac₁,$₁)` and `(frac₂,$₂)`:

```
slope  = ($₂ − $₁) / (frac₂ − frac₁)      # $ per 100%
offset = $₁ − slope · frac₁               # $ our model shows at their 0%
budget = offset + slope                    # $ at their 100%
```

Set both `fableWeeklyBudgetUSD` (= `budget`) and `fableWeeklyOffsetUSD` (=
`offset`); the gauge then reads `(spent − offset) ÷ (budget − offset)` and tracks
Desktop without constant recalibration. `offset` must be `≥ 0` and `< budget`;
omit it (or `0`) for the origin model. Note the relationship is only
*approximately* linear — the marginal `$/%` still shifts with usage mix — so
prefer the two most **recent** readings, which pin the line near where you are
now.

## Out-of-band resets (`weeklyWindowStartISO`)

Anthropic sometimes resets the account's usage counters **mid-window** — the
percentages drop back toward 0 while `seven_day.resets_at` stays put. The weekly
window start is normally derived as `resets_at − 7d`, which now predates the
reset, so the dashboard keeps counting spend Anthropic has discarded and every
weekly figure (the all-models total, its estimate, and the Fable gauge) reads
high — potentially by a lot.

The tell is a percentage that went **down** under an unchanged `resets_at`, which
is otherwise impossible: within a window the meters only climb. Confirm against
Desktop, then set the reset instant:

```json
{ "weeklyWindowStartISO": "2026-07-15T14:40:00Z" }
```

It only ever moves the start **later** (`max(derived, override)`), so it can
never widen the window and **self-expires**: once the next real rollover carries
`resets_at − 7d` past it, it's a no-op and can be deleted. `/api/limits` reports
`fable.windowStartOverridden` while it's actually clamping.

> **Don't fix a post-reset gauge by bending the calibration.** Recalibrating
> `fableWeeklyBudgetUSD` off a post-reset Desktop reading absorbs a *windowing*
> artifact into a *constant* that outlives the window — it looks right today and
> is badly wrong from the next rollover on. Same for `fableWeeklyOffsetUSD`,
> which superficially appears to work: it models the origin of the `$`/`%` line,
> not a counter reset. If the budget was calibrated correctly before the reset,
> it is still correct after it — only the window moved.

