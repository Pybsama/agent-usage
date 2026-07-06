# PLAN — Track B as a Grafana source (and Track A post-mortem)

Status: **proposal / handoff.** Written 2026-07-06 after fixing the Track A
(native-OTel) dashboard. This doc (a) captures everything we learned debugging
Track A so it isn't re-derived, and (b) proposes feeding **Track B** (our
JSONL→SQLite pipeline) into Prometheus/Grafana — which both fixes the accuracy
problems *and* adds the `project` dimension that native OTel cannot provide.

Read this first in the next session; the empirical facts and exact queries below
are the expensive part.

---

## 1. Why we're considering this

Two independent problems with Track A (Claude Code's native OpenTelemetry export):

1. **No `project` dimension.** Verified against Prometheus: the
   `claude_code_token_usage_tokens_total` / `..._cost_usage_USD_total` series
   carry `model, type, query_source, agent_name, skill_name, effort, mcp_*,
   host_name, terminal_type, service_version, user_id, …` but **not** cwd /
   project / repo. Claude Code doesn't emit it, so Grafana can never split by
   project from native OTel. Track B derives project from `cwd` (normalised to
   the git-root), so it *can*.

2. **Getting correct totals out of native OTel is genuinely hard** (see the
   post-mortem below). We landed a working-but-approximate fix (~within 8–15% of
   truth) after a long fight. Track B is exact by construction.

Track B already computes exact, project-attributed, pricing-folded totals and
serves them at `:8787`. The idea: expose those same numbers to Prometheus so the
Grafana dashboard can use one authoritative source.

---

## 2. Track A post-mortem (what we learned — don't re-derive)

### The symptom
The "Claude Code — Usage" Grafana dashboard's stat tiles (Total cost / tokens)
disagreed with the per-host/model/type breakdown panels by **4×–100×**, and the
factor grew with the selected time range.

### Root cause — TWO layers

**Layer 1: the data was structurally broken.**
- Claude Code exports **cumulative** counters but sets **no per-process
  `service.instance.id`**.
- The metrics fan out over high-churn context labels (`query_source`,
  `agent_name`, `skill_name`, `effort`, `mcp_*`). Empirically: **116 live token
  series collapsing into ~24 `(host,model,type)` groups** — i.e. many concurrent
  processes/subagents share a label combo.
- Multiple concurrent processes writing the *same* cumulative series overwrite
  and "reset" each other. `rate()`/`increase()` interpret every dip as a counter
  reset and extrapolate → **10–100× inflation**.
- Empirical: `sum(increase(tokens[6h]))` = **8,657 M** when the whole day was
  122 M (Track B). `sum(increase(tokens[3h]))` = 3,157 M. Catastrophic.

**Layer 2: even after fixing the data, `increase()` is still the wrong query.**
- We switched producers to **delta** temporality and added
  `otelcol.processor.deltatocumulative` in Alloy (deltas are additive, so
  colliding same-label producers sum correctly → clean cumulative series;
  verified 122 monotonic / 10 reset streams afterwards, and `sum(cumulative)`
  grows smoothly ~6 M / 30 min matching Track B).
- BUT `increase()` on the clean series *still* over-counts ~100× (1,965 M vs a
  true 8.7 M for 60 min), because it extrapolates each of the 100+ *short-lived*
  streams across the window and sums the inflated per-stream results.
- So `increase()`/`rate()` are simply unusable for this stream shape regardless
  of temporality.

### The fix we landed (currently live + in PRs)
- **Pipeline:** producers → **delta** → Alloy `deltatocumulative` (needs
  `--stability.level=experimental`) → Prometheus. (netgate-monitoring PR #2,
  claude-usage PR #6.)
- **Queries that actually work** (verified within ~8–15% of Track B
  `store.usageSince`):
  - **Stat tiles** — per-stream windowed delta over the range:
    `sum(clamp_min(max_over_time(m[$__range]) - (max_over_time(m[$__range] offset $__range) or (0*m)), 0))`
  - **Time-series** — aggregate *before* differencing (collapses 100+ streams to
    a handful per dim, which stops the per-bucket explosion):
    `clamp_min(sum by(dim)(m) - sum by(dim)(m offset $__interval), 0)`

### Known limitations of the Track A fix (the reason to move to Track B)
- Only **approximate** (~8–15% off; two independent meters + robust-but-lossy
  estimators). Tiles and graph legends differ ~5–8% because they *must* use
  different formulas (single-window vs bucketed).
- `deltatocumulative` `max_stale` makes long windows lossy (expired streams drop
  out) — mitigated but not eliminated by the windowed-delta form.
- Time-ranges that reach before the delta cutover stay inflated until clean data
  accumulates.
- Still **no project dimension**.
- Depends on an **experimental** Alloy component.

### Dead ends we already ruled out (don't retry)
- `sum(increase(...))` / `rate()` — 10–100× inflation (extrapolation).
- Per-bucket `max_over_time` delta with `$__rate_interval` (overlapping windows,
  the original dashboard) or `$__interval` (my first fix) — step-dependent
  inflation (78 M at 30s step for a true ~9 M).
- `sum(m) - sum(m offset $__range)` — goes **negative** (streams expire out of
  the sum via `max_stale`).
- Reset-safe positive-idelta subquery — over-counts (936 M–2,360 M).
- Alloy's `otelcol.exporter.prometheus` **drops delta metrics entirely** and has
  no option to store raw deltas, so "delta + `sum_over_time`" is impossible
  through this exporter — `deltatocumulative` is the only bridge.

---

## 3. Proposal — Track B → Prometheus exporter

### Core idea
The claude-usage **serve** process already holds every de-duplicated message in
SQLite and folds pricing correctly. Add a **`/metrics` Prometheus endpoint** that
exposes per-`(project, model, host, type)` **cumulative counters** read straight
from SQLite. Prometheus scrapes it; Grafana queries it.

### Why this is the *clean* architecture (not just a project workaround)
- **One producer** (the serve process) → exactly **one series per label combo**
  → the counters are **monotonic** (single writer; modulo rare row
  reattribution — see Q3). No multi-producer collision.
- Because they're real cumulative counters from a single writer, **native
  `increase()` / `rate()` just work** — no delta, no `deltatocumulative`, no
  windowed-delta hacks, no experimental Alloy component.
- **Exact totals** (same pricing fold as `:8787`): the counter *value* at any
  instant equals `store.grandTotals()` / `projectTotals()`, so Grafana and
  `:8787` can't disagree on totals. Caveat: the time-*distribution* on the
  Grafana axis is **ingest time, not message time** (see Q1), so `increase()`
  over a window is a live approximation, not an exact windowed total. That's the
  accepted division of labour — Grafana = live shape, `:8787` = exact history.
- Adds **`project`** (and anything else Track B knows: session counts, hosts).
- Cost computed once, server-side, with the real pricing table.
- Survives serve restarts cleanly: the counter is recomputed from SQLite, so it
  resumes at the same value (no artificial reset).

### Sketch of the metrics
```
# HELP claudeusage_tokens_total Cumulative tokens ingested (from SQLite).
# TYPE claudeusage_tokens_total counter
claudeusage_tokens_total{project="claude-usage",model="claude-opus-4-8",host="mini",type="input"}  12345
claudeusage_tokens_total{...,type="output|cacheRead|cacheWrite5m|cacheWrite1h"} ...
# HELP claudeusage_cost_usd_total Cumulative USD cost (pricing-folded).
# TYPE claudeusage_cost_usd_total counter
claudeusage_cost_usd_total{project=...,model=...,host=...} 12.34
# --- optional: realtime rate-limit gauges (NOT counters — see Q8) ---
# HELP claudeusage_ratelimit_used_ratio Fraction (0–1) of a usage-limit window consumed.
# TYPE claudeusage_ratelimit_used_ratio gauge
claudeusage_ratelimit_used_ratio{window="seven_day"} 0.70
claudeusage_ratelimit_used_ratio{window="five_hour"} 0.07
# HELP claudeusage_ratelimit_resets_seconds Seconds until the window resets.
# TYPE claudeusage_ratelimit_resets_seconds gauge
```
`project` is the normalized cwd — a full path like
`/Users/rune/source/private/claude-usage`, not the basename shown above; the
renderer must apply Prometheus label-value escaping (`\`, `"`, newline). Grafana
then does the obvious, correct thing:
`sum by(project)(increase(claudeusage_tokens_total[$__range]))`, split by
project/model/host at will (use a Grafana value-mapping or label_replace to show
basenames).

### Considered alternative — Grafana JSON datasource straight at `:8787`
The plan above accepts "Grafana = live shape, `:8787` = exact history" because a
scrape records growth at **ingest time**. There is a path that removes that
caveat entirely: point a **JSON API datasource (the Infinity plugin)** at the
serve process itself. Track B already serves message-time-bucketed,
project-attributed, pricing-exact data — `store.dayTotalsFor` (`store.ts:541`)
behind `/api/usage` and `recentByProjectModel` (`store.ts:414`) behind
`/api/recent` — and Grafana runs in Docker on the same mini, so it can reach
`:8787` locally. Panels built this way are *exact by construction*, including
across rsync backfills, and have no Prometheus retention limit (SQLite is
forever; Prometheus ages out).

Trade-offs: panels are tied to endpoint shapes, no PromQL for ad-hoc slicing,
no alerting/recording rules, plus a Grafana plugin dependency. `/metrics` keeps
arbitrary label slicing and alerting, at the cost of ingest-time semantics (a
10-min rsync catch-up from the Mac Pro lands as a spike at the wrong time).

**Decision: build `/metrics` as the default** (PromQL flexibility means we don't
pre-commit to panel shapes), and keep Infinity as the **designated escape
hatch**: if the ingest-time caveat ever actually bites (e.g. we want an accurate
"this week by project" *graph*, not a stat tile), add an Infinity panel hitting
`/api/usage` (at most add an hourly-bucket parameter) — do NOT re-fight PromQL.
This de-risks Q1 below to "don't care."

### Key design questions to resolve in the build session
1. **Timestamp semantics.** A `/metrics` scrape reports *current* cumulative
   totals; Prometheus records growth at **scrape time**, not message time. Serve
   ingests every **5 minutes** (launchd/ingest cadence), so the counters move in
   5-minute stair-steps and `increase()` over short windows looks steppy — that's
   the data cadence, not a bug. History stays owned by `:8787`, and the Infinity
   escape hatch (above) covers any panel that needs exact message-time history.
   (Do NOT try to backfill historical message-time distribution into Prometheus —
   that's a losing game.)
2. **Cardinality + scrape cost.** `project × model × host × type`. Estimate:
   projects (dozens) × models (~10) × hosts (3) × types (5) → low thousands of
   series. Fine for Prometheus. Consider dropping `type` from cost, and whether
   to cap/roll-up tiny projects. Check current project count: `SELECT
   COUNT(DISTINCT project) FROM messages`. Separately weigh **query cost**:
   rendering `/metrics` is a full-table `GROUP BY messages` with no time bound.
   Since ingest only ticks every 5 min, a 15s scrape buys nothing — set the
   scrape interval to **60s** and size the render-cache TTL to match, rather
   than re-aggregating on every scrape.
3. **Counter monotonicity.** A rescan-from-0 rebuilds SQLite — ensure the served
   counter never goes *backwards* mid-rescan (serve old DB until swap, or read
   totals transactionally). A second, subtler source: the upsert overwrites
   `project`/`host`/`model` when a re-ingested row is newer
   (`store.ts:209-222`), so a message reattributed to a different
   project/host/model *decrements* one series and *increments* another
   mid-stream. Both are rare and Prometheus tolerates resets, but they're why the
   counters are "monotonic in practice", not strictly.
4. **Coexist or replace Track A?** Native OTel has dims Track B lacks
   (`query_source`, `agent_name`, `skill_name`, `effort`, `active_time`,
   `session_count`, `terminal_type`). Track B has `project` + exact cost. Options:
   (a) run both — native for operational labels, Track B for project/cost/tokens;
   (b) replace Track A entirely and drop the delta/deltatocumulative complexity.
   Decision: (a) short-term, with an **explicit sunset check-in**: if after
   ~3–4 weeks (by early August 2026) nobody has actually looked at the
   `query_source`/`agent_name`/`effort` panels, retire Track A's delta pipeline.
   The experimental `deltatocumulative` Alloy component is the single most
   fragile piece of the whole stack — removing it is a bigger win than "cheap to
   keep both" suggests, so coexistence should have to *earn* its keep, not be
   the default forever.
5. **Scrape wiring.** Serve listens on `0.0.0.0:8787` by default
   (`main.ts:35-36`, `server.ts:205-207`), and `/metrics` is a one-route add
   inside the existing `handle` dispatch (`server.ts:228-300`) — not a new
   listener. Prometheus is 127.0.0.1-only on the mini and serve runs on the mini,
   so a `localhost:8787/metrics` scrape is local (no Tailscale/Alloy needed). Add
   a Prometheus `scrape_configs` / Alloy `prometheus.scrape` job pointing at it.
6. **Multi-host.** Track B already ingests remote hosts (macpro via rsync push).
   So a *single* exporter on the mini already covers all hosts with the `host`
   label — no per-machine agent needed (unlike native OTel). Nice simplification.
7. **New Grafana dashboard** (or a second one): "Claude Code — Usage (by
   project)", panels split by `project`, reusing the same layout. Keep the
   existing native dashboard until (a)/(b) is decided.
8. **Rate-limit gauges (optional; new since 2026-07-06).** The 5h/weekly
   usage-limit %s are now cleanly available server-side: `/api/limits` merges the
   **freshest snapshot across all hosts** (local `data/ratelimits/` + each
   remote's `.claude-usage-ratelimits/`; `readSnapshotsFrom`/`buildLimits` in
   `server.ts`) and flags `stale` (age > 15 min). If we want these on Grafana,
   emit them from the same `/metrics` route — but they're a different beast from
   the token/cost counters:
   - **Gauges, not counters.** They're point-in-time %s that *drop* at each window
     reset, so `increase()`/`rate()` must never touch them. Emit
     `..._used_ratio` (0–1) and `..._resets_seconds` per `window`.
   - **Source is the snapshot pool, not SQLite** — reuse `buildLimits`, not the
     store query. Cardinality is trivial (2 windows, no project/model/host split;
     the limit is account-wide).
   - **Gate on staleness.** When the freshest snapshot is `stale`, emit a separate
     `claudeusage_ratelimit_stale 1` (or omit the value) so Grafana never charts a
     lagging % as current — the exact failure that made the on-page gauge look
     "wrong" (53% vs a live 70%) before the cross-host merge.
   - **Do NOT** run these through the back-extrapolation estimator — that's only
     for the dashboard's *list-price budget projection*; these are already a % of
     Anthropic's real quota.

### Verification plan
Split by what's actually exact vs. approximate (per Q1):
- **Exact — counter value at an instant.** The raw cumulative values must equal
  Track B's own aggregates read at the same moment (both fold the same SQLite):
  `sum(claudeusage_tokens_total)` == `store.grandTotals().totalTokens` and
  `sum by(project)(...)` == `store.projectTotals()` per project — exact (integer
  tokens). Cost is `float64` and folded per a different grouping, so it matches
  within a small tolerance (sub-cent), not bit-for-bit. When running this check,
  bypass the render cache (or compare the store aggregate captured at render
  time) so a stale cache can't cause a spurious mismatch.
- **Approximate — `increase()` over a window.** `increase()` measures *ingest*
  time, extrapolates to range edges, and diverges from message time whenever a
  backfill/rsync catch-up lands — so do NOT expect it to equal a SQL SUM. Sanity-
  check it only over a window with no backfill and near-real-time ingest, against
  `store.usageSince(iso)` taken at the same instant (NOT `dayTotals()`, which
  buckets by local *calendar day*, not a trailing window) — and expect ballpark
  agreement, not exact.

---

## 4. Concrete next steps
1. ~~Decide coexist-vs-replace (Q4)~~ Decided: coexist, with a sunset check-in
   by early August 2026 (see Q4).
2. Implement the `/metrics` endpoint in the serve process — a **new**
   `(project, model, host)` grouped query (`groupedTotals` is `private` and
   groups by a single column, so it isn't directly reusable; reuse
   `costForTokens` + the emit-per-model-then-fold pattern). Fold cost per model,
   emit per-`type` token series. Prometheus text format, no deps; cache the
   rendered text with a short TTL (see Q2).
3. Add the Prometheus/Alloy scrape job on the mini (local, no push).
4. Build the by-project Grafana dashboard with plain `increase()`.
5. Verify against `:8787` + `store.*`. Add a unit test (repo has
   `test/store.test.ts`, `test/server.test.ts`) asserting the render's summed
   token/cost series equal `grandTotals()`/`projectTotals()` over a fixed
   fixture — locks the invariant against future pricing/schema changes.
6. At the Q4 sunset check-in, if Track A's extra labels went unused: retire the
   delta/deltatocumulative pipeline and the windowed-delta queries (revert
   PR #2's dashboard, keep or drop the Alloy OTLP receiver depending on whether
   native metrics are still wanted).

## Related
- Track A "as built" + the temporality reversal: `PLAN.md` §Track A, `README.md`.
- Live fix PRs: netgate-monitoring #2, claude-usage #6.
- Memory: `otel-temporality.md` (why cumulative collides; the working queries).
- Track B internals: `src/store.ts` (`groupedTotals`, `projectSummaries`,
  `usageSince`, `recentByProjectModel`), `src/pricing.ts`, `src/aggregate.ts`.
