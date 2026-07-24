# Plan: Right-rail model time series, burn-rate overlay, and delegation views

Fill the unused space to the right of the dashboard's main column (visible on
wide screens) with a **model-usage time series** (1h/24h toggle), add a
**$/h burn-rate overlay + small stat row**, then a **model-delegation
breakdown** (which parent model spawned spend on which child model), and
finally a **per-session waterfall drill-down**. Four PRs, with a user test
gate after each — PR 1's gate is hard (its layout verdict can reshape PRs 2–4).

Status: PLANNED (2026-07-24).

## Relationship to the 2026-07-06 pivot

`PLAN-recent-by-model.md` designed a time-bucketed by-model chart and pivoted
away because it duplicated Grafana/OTel. This plan deliberately revisits that:

- The ask is **in-dashboard**, next to the limit gauges — the value is seeing
  the burn *in the same glance* as the 5h/weekly gauges, not in Grafana.
- PRs 2–4 add things Grafana cannot show at all: pacing thresholds tied to the
  limit snapshots, cache-hit/output-share stats, and parent→child model
  delegation (needs `session_id`/`agent_id` joins that only Track B has).
- The bucketing design in the old plan's "kept for history" section is the
  starting point for `recentByModelBuckets` — reuse it, don't re-derive.

## Ground rules (all PRs)

- **No new dependencies.** Charts are hand-rolled SVG via the existing
  `svgEl` / `chartScale` / `renderChart` idiom (webclient.ts ~L229, ~L1428)
  and existing `modelColor` / `modelLabel` (~L763). Same visual system as the
  daily bar chart and the stacked project bars.
- **Data source = Track B SQLite** (`messages`: indexed `timestamp`, `model`,
  `session_id`, `agent_id`, token columns). No Track A / Grafana changes.
- **Freshness honesty.** Remote-host rows arrive via sync (~10 min behind);
  local ingest every 1–5 min. Any time series must render the trailing ~10 min
  as visibly "still filling in" (hatched/faded region), or the right edge
  always reads as a usage drop.
- **Cost** computed the same way as everywhere else (pricing.ts); Cost/Tokens
  toggles reuse the existing `usageMetric`-style pattern (own state per panel,
  like `renderRecent` does).
- Tests: store-level SQL tests + API shape tests, matching the existing
  test/ suites for `recentByProjectModel` / `/api/recent`.

---

## PR 1 — Right-rail layout + stacked model time series

**Goal:** on screens ≳1500px, a sticky right rail beside the main column
holding a stacked-column chart: X = time buckets, Y = cost (or tokens), one
colored segment per model. Toggles: `1h / 24h` window, `Cost / Tokens`.

- **Layout:** `main` is currently `max-width: 1100px` (server.ts:890). Wrap
  page content in a two-column grid: main column (unchanged width) + right
  rail (~360–420px), rail only at a `@media (min-width: ~1500px)` breakpoint;
  below that the rail's panels stack under the Usage Limits row. Rail is
  `position: sticky; top: 0` so the chart stays visible while scrolling.
- **Store:** `recentByModelBuckets(sinceIso, untilIso, bucketMinutes)` →
  `{ buckets: [{ start, models: { [model]: {cost, tokens...} } }] }`.
  Single GROUP BY over `substr(timestamp, ...)`-derived bucket keys or
  unixepoch division; uses `idx_messages_timestamp`.
- **API:** `/api/recent-series?window=60|1440` (minutes). Bucket size chosen
  server-side: 1h → 2 min buckets (30 cols), 24h → 30 min (48 cols).
- **Webclient:** new `renderSeriesPanel()` in the rail; stacked `<rect>`s per
  bucket, model legend shared with `renderRecent`'s ordering/colors, hover
  `<title>` with per-model breakdown. Trailing-freshness shading per ground
  rules. Auto-refresh with the panel's existing refresh cycle.
- **Out of scope:** no per-project filter, no 7d window (rail is narrow;
  weekly already has its own panels).

**Test gate (HARD):** user looks at it on their wide screen. Verdicts wanted:
rail width, sticky behavior, bucket granularity, whether 24h needs to become
the default. Outcomes here may re-scope PRs 2–4.

## PR 2 — Burn-rate overlay + stat row

**Goal:** make "am I burning faster than the limit refills" visible on the
PR 1 chart.

- **Overlay:** a $/h line (smoothed ~15 min rolling) drawn over the stacked
  columns, right-hand Y axis. One dotted reference line: the 5h-session
  sustainable pace ($/h at which the session gauge lands exactly at 100% at
  reset), derived from the same snapshot data `limitCard` uses (pace.ts).
  Only drawn when a snapshot is fresh enough (reuse existing staleness rules
  in ratelimits.ts).
- **Stat row:** small tiles under the chart, computed from the same window:
  cache-hit ratio (cache_read / (input + cache_read)), output-token share,
  messages/min, and $/h now. Reuse the tile styling from the session-detail
  cards (`renderDetailRecentBody`'s `card()` helper) rather than inventing one.
- **API:** extend `/api/recent-series` response with per-bucket totals needed
  for the line + stats (no second endpoint).

**Test gate:** user confirms the overlay reads clearly (two Y axes is the risk
here — if it's noisy, fallback is moving $/h to a sparkline tile in the stat
row and dropping the overlay).

## PR 3 — Delegation breakdown (parent model → child model)

**Goal:** answer "when Fable runs, where does the money actually go?" — the
measurable version of the fable-orchestrate pattern.

- **Semantics:** for each session, parent model = the max-cost model among its
  main-loop rows (`agent_id IS NULL`); every subagent row (`agent_id NOT
  NULL`) in that session is a child attribution `parent_model → row.model`.
  Main-loop rows attribute to `parent → parent` ("kept for itself").
  Rows whose session has no main-loop rows (orphaned agent files, older
  transcripts) go to an explicit **"unattributed"** bucket — never silently
  misassigned. (~40% of recent rows are main-loop; coverage of agent links is
  good but not universal.)
- **Store:** `delegationByModel(sinceIso, untilIso)` → rows of
  `{ parentModel, childModel, cost, tokens }`. Two-step SQL: CTE mapping
  session→parent model, then join+group.
- **UI:** a panel (rail on wide screens, under Recent Usage otherwise): one
  stacked bar per parent model — first segment "itself", then child models by
  color, plus the unattributed slice in gray. Same window toggle values as
  Recent Usage (since reset / 1h / 24h / 7d). A one-line takeaway per parent,
  e.g. "fable-5: $12.40 own, $31.10 delegated (72% to opus-4-8)".
- **Edge cases to test:** model switch mid-session (parent = max-cost model),
  sessions that are 100% subagent rows, `aside_question-*` agent ids.

**Test gate:** user sanity-checks the numbers against known orchestrated
sessions (e.g. a recent fable-orchestrate run in muninn).

## PR 4 — Per-session waterfall drill-down

**Goal:** click a session → timeline showing the main loop as a horizontal
bar with subagent bars beneath at their actual times; color = model,
width = first→last message time, label = cost.

- **Store:** `sessionTimeline(sessionId)` → main span + one span per
  `agent_id` (`{ agentId, agentType (via AgentLink), model, startIso, endIso,
  cost, tokens }`).
- **API:** `/api/session-timeline?id=`.
- **UI:** extends the existing session detail route (`renderSessionDetail`,
  `/api/session`) rather than a new page. SVG rows sorted by start time;
  hover shows agent type + cost; parallel agents visibly overlap. Entry
  points: session list + a "top sessions" link from the PR 3 panel.
- **Scope guard:** read-only visualization; no zoom/pan in v1.

**Test gate:** user drills into a real orchestrated session and confirms the
picture matches what actually ran.

## Execution notes (for /fable-orchestrate)

- One PR per phase, in order; do not start PR n+1 until the user has tested
  PR n (PR 1's gate may re-scope later phases — re-read this plan's gate
  outcomes before dispatching the next phase).
- Implementers must read `PLAN-recent-by-model.md` (bucketing design + pivot
  rationale) and the existing chart/panel code before writing new UI.
- Verification per PR: `bun test`, then run the server locally and screenshot
  the affected panel at both a wide (~1700px) and narrow (~1200px) viewport.
