# Plan: "Last hour · by model" recent-activity panel (Track B webapp)

Add a near-realtime panel to the Track B dashboard (`:8787`) showing **where
tokens are going right now, split by model**, over a rolling recent window —
placed directly under the Usage Limits card, above the Projects/Usage/Models
tabs. Answers "which model have I been burning this last hour, and when."

Status: BUILT — but PIVOTED (2026-07-06). The original time-bucketed "by model
over time" design (below) turned out to duplicate what Grafana/OTel already show.
The real need was the **project dimension** OTel lacks: *which project* is burning
too much, and *on which model*, so you can take action. So the shipped panel is
**"Recent usage · by project & model"** — one stacked bar per project (segments
colored by model), sorted biggest-first, with a **1h/24h** window toggle and a
Cost/Tokens toggle. Shipped: `store.recentByProjectModel` → `RecentUsage`,
`/api/recent?window=` (project×model, no time buckets), the `renderRecent` stacked-
bar panel + `modelColor` helper, store/server tests, `--interval 1` in the serve
plist, and README notes. The time-bucket design below is kept for history only.

Scope is Track B (this repo) only; no changes to Track A / Grafana /
netgate-monitoring.

## Why this design

- **Data source = Track B SQLite, not OTel/Prometheus.** The panel lives in this
  webapp, and the `messages` table already has everything: `model`, `timestamp`
  (ISO8601 UTC, sorts lexicographically), `host`, and the five token columns.
  It covers both machines, but remote-host (Mac Pro) rows only arrive via the
  push/sync job (~10 min), so remote activity is less fresh than local — see
  Freshness. OTel is fresher (~10s) but has no
  project dimension and lives in Grafana — wrong place for this ask. If we ever
  want true ~10s realtime, that stays the Grafana path (documented, not built).
- **Chart = stacked columns, DOM/CSS, zero deps.** The app already renders bars
  as DOM elements (`renderUsageBars` / `.ubar-row/.ubar-track/.ubar-fill`,
  webclient.ts ~L413) and has **no charting
  library** — keep it that way. Stacked columns show *when* (buckets over time)
  and *which model* (color) at a glance.
- **Freshness is bounded by ingest cadence.** `serve` re-ingests every
  `DEFAULT_INTERVAL = 5` min (main.ts:37). "Last hour by model" would lag a live
  session by up to ~5 min. We tighten this (below) rather than change the data
  model. Honest limitation to note in the panel UI.

## Freshness improvements (pick both)

1. **Lower the serve ingest interval to 1 min** for the dashboard job — change
   `--interval 5` → `--interval 1` in `deploy/com.rune.claude-usage-serve.plist`
   (and note it in README). Cheap: ingest is incremental (cursor-based).
   **Deploy step (required):** the live LaunchAgent is a *rendered copy* in
   `~/Library/LaunchAgents/` (produced by `make install` via `sed`). So this
   change takes effect only after `make install` (re-render + bootout/bootstrap),
   NOT `make restart` (which just `launchctl kickstart`s the already-installed
   copy and keeps `--interval 5`). Call this out in the plan/README.
   **Caveat — this only speeds LOCAL-host freshness.** `serve` re-ingests files
   already on disk; the Mac Pro's transcripts land only via the push/sync job,
   whose `StartInterval` is 600s (`deploy/com.rune.claude-usage-push.plist:63-64`
   and `com.rune.claude-usage-sync.plist`). So remote-host activity lags by up to
   ~10 min regardless of the serve interval. **Decision:** leave push/sync at 10
   min (lowering them means SSH/rsync every minute — not worth it for this
   panel) and instead label the panel's freshness honestly (local ~1 min, remote
   up to ~10 min). Revisit only if remote near-realtime becomes a real need.
2. **Frontend already auto-refreshes** (webclient.ts:725 `setInterval`, "Light
   auto-refresh of the overview"). Hook the new panel into that same loop so it
   repaints on each cycle — no new timer.
3. *(Optional, later)* on-demand "recent files only" re-read triggered by
   `/api/recent`, debounced, if 1-min still feels laggy. Not in initial scope.

## Backend

### Store method — `src/store.ts`
Add `recentByModel(sinceIso: string, nowIso: string, bucketMinutes: number)`
returning per-bucket, per-model tokens **and** cost. (`nowIso` is passed in — not
read via `Date.now()` inside — so the store stays pure/testable and can build the
bucket grid up to "now" and fill `window.nowIso` deterministically.) Mirror the
existing `costByProjectWhere` pattern
(store.ts:378): SELECT the token columns grouped by `(bucket, model)`, then fold
each group's cost in JS via `costForTokens(model, row)` (cost can't be expressed
in SQL — per-model rates + cache multipliers).

- Bucket key: select raw `timestamp` + token cols for the window and bucket in JS
  (row count over 1h is small, so JS bucketing is fine and simpler than strftime;
  avoids tz edge cases). **Grid and row keys MUST share one flooring origin:**
  floor `epoch_ms` to `bucketMinutes` multiples (`floor(ms / bucketMs) * bucketMs`)
  for BOTH the row's bucket key and the grid — build the grid by flooring
  `sinceIso` the same way, then stepping by `bucketMinutes` **while
  `bucketStart <= floor(nowIso)`** (the grid MUST include the bucket that contains
  `nowIso`, or a live current-bucket row is dropped and desyncs `sum(buckets)` vs
  `models` — the common active-session case).
  Otherwise a row keyed to an epoch-aligned bucket won't match a grid stepped from
  an unaligned `sinceIso` (= `now - window`), and rows land in no slot / off-by-one.
- Filter `timestamp >= sinceIso AND timestamp <= nowIso` — bounded on BOTH ends
  (unlike `usageSince`, which is lower-only, store.ts:368). A clock-skewed future
  row from a remote host would otherwise pass a lower-only filter but fall outside
  the grid (bucket index > grid length) and desync `sum(buckets)` vs `models`.
  Compute the `models` window totals from this SAME bounded row set.
- "Tokens" = `input + output + cache_read + cache_write_5m + cache_write_1h`
  (same definition as `Totals.totalTokens` used elsewhere).
- Return shape:
  ```ts
  type RecentBucket = {
    start: string;            // ISO of bucket start
    byModel: Record<string, { tokens: number; costUSD: number }>;
  };
  type RecentActivity = {
    window: { sinceIso: string; bucketMinutes: number; nowIso: string };
    buckets: RecentBucket[];  // oldest → newest, gaps included as empty buckets
    models: { model: string; tokens: number; costUSD: number }[]; // window totals, desc
  };
  ```
- Empty buckets must be emitted (so the chart shows idle gaps, not a compressed
  axis). Generate the full bucket grid from `sinceIso`→`nowIso`, then fill.
- Both `sinceIso` and `nowIso` are computed by the caller (server) and passed in —
  no `Date.now()` inside the query helper — so `store.test.ts` can assert exact
  buckets against fixed `row()` timestamps (mirrors `usageSince`, store.ts:368).

### API endpoint — `src/server.ts`
Add `/api/recent` alongside the existing handlers (server.ts ~L254), following
the same `json({...})` pattern:
- Query params: `window` (minutes, default 60), `bucket` (minutes, default 5).
  Clamp to sane bounds (e.g. window 5–1440, bucket 1–60, bucket ≤ window).
- Compute `now = new Date()` and `sinceIso = now - window` (mirror how
  `buildLimits` takes `now: Date`, server.ts:105), then call
  `store.recentByModel(sinceIso, now.toISOString(), bucketMinutes)`.
- Return the `RecentActivity` object.

## Frontend — `src/webclient.ts`

### New section `renderRecent(data: RecentActivity): HTMLElement`
- **Placement:** insert between the Usage Limits panel and the tabs in the main
  render flow (find where `renderLimits(...)` output is appended and append this
  right after).
- **Chart:** a row of stacked columns, one column per bucket, height ∝ bucket
  total, each segment colored by model. Pure DOM/CSS (flex column of divs), same
  aesthetic as `renderUsageBars`. Hover title = bucket time + per-model breakdown.
  - **CSS location:** shared classes live in the inline `<style>` block in
    `INDEX_HTML` in `server.ts` (server.ts:331-432), NOT in `webclient.ts`. Add
    new stacked-column classes there, or use inline `style:` attributes as
    `renderModelSplit` does (webclient.ts:602-612). The `.toggle` styles the
    metric toggle reuses already exist (server.ts:398-402).
- **Legend / side list:** each model in the window with its token total and cost,
  sorted desc, colored swatch matching the chart. Reuses the `models` array.
- **Metric toggle:** tokens (default) ↔ cost. Small toggle like the tab chips;
  store choice in a NEW module-level var `recentMetric` (default `"tokens"`) and
  re-render. Do NOT reuse the tabs' existing `usageMetric` var (webclient.ts:401,
  defaults to `costUSD`) — reusing it would couple the two and flip the tab default.
- **Header:** "Last hour · by model" + the window (e.g. "60 min · 5-min buckets")
  + an honest freshness note ("local ~1 min · remote host up to ~10 min").
- **Empty state:** if all buckets empty, show "No activity in the last hour."

### Model colors — new helper
No model palette exists today (only `gaugeColor` for limits). Add
`modelColor(model: string): string` — a small **stable** palette keyed by a
normalized model id (opus / sonnet / haiku / fable → distinct hues), with a
deterministic hash fallback for unknown ids. Reuse it for both the chart segments
and the legend swatches (and it can later back the Models tab too).

### Types (client-side copy)
`webclient.ts` cannot import from `store.ts` (it pulls in `bun:sqlite`, not
browser-bundlable) — the client already hand-duplicates `Totals`, `ModelSplit`,
etc. (webclient.ts:15-95). So `RecentActivity`/`RecentBucket` get a matching
duplicated declaration in the client; keep the two copies in sync.

### Wiring
- Fetch `/api/recent` in `loadOverview()` alongside the other `/api/*` calls,
  into a new module-level `recent` cache var.
- Add `recent` to **both** places or `renderRecent(recent!)` can be handed null:
  (1) the auto-refresh interval's null-reset block (webclient.ts:726-733), and
  (2) the render short-circuit guard `if (!summary || !projects || ...)`
  (webclient.ts:685). Both must list `recent`.
- Keep bundle dependency-free (built via `buildClient()`).

## Tests
- `test/store.test.ts`: add `recentByModel` cases — bucketing boundaries, empty
  buckets emitted, multi-model split, cost folding (assert against `costForTokens`
  for a known row), `sinceIso`/`nowIso` filtering inclusive/correct, and a row
  at/near `nowIso` asserting `sum(bucket tokens) === sum(models tokens)` (guards
  the grid-inclusivity + bounded-filter invariant). Use the existing in-memory
  `store` + `row()` helpers.
- `test/server.test.ts`: `/api/recent` returns the expected shape; param
  clamping (bad `window`/`bucket`) behaves. NOTE: the suite scans historical
  fixtures (timestamps ~2026-07-03, server.test.ts:22-31) while `/api/recent`
  windows from real wall-clock `now`, so `models[]` and each bucket's `byModel`
  come back **empty** — but `buckets[]` still holds the full emitted grid
  (length ≈ window/bucket, NOT `[]`). Assert shape + clamping only; bucket/cost content
  is covered by the `store.test.ts` cases (which control timestamps via `row()`).
- Run `bun test` (all existing suites must stay green).

## Docs
- README: short "Recent activity (last hour by model)" note under the dashboard
  section; mention the 1-min ingest interval change; add an `/api/recent` row to
  the API table (append after the `/api/limits` row, ~README.md:149).
- No PLAN.md Track A/B renumbering needed; reference this file from README.

## Out of scope (call out, don't silently drop)
- True sub-minute realtime (that's Track A/Grafana).
- Per-project realtime split (Projects tab already covers per-project; could add
  a project filter to `/api/recent` later).
- Persisting the tokens/cost toggle across reloads.

## Open decisions (defaults chosen; change here before building)
- Window / bucket: **60 min / 5 min** (12 columns). Configurable via query params.
- Default metric: **tokens** (matches the token-based limit gauges above it),
  with a cost toggle.
- Stacked columns (chosen) vs per-model sparklines (rejected: harder to compare
  totals, more DOM).
