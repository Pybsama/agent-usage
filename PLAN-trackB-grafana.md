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
  → the counters are genuinely **monotonic**. No multi-producer collision.
- Because they're real cumulative counters from a single writer, **native
  `increase()` / `rate()` just work** — no delta, no `deltatocumulative`, no
  windowed-delta hacks, no experimental Alloy component.
- **Exact** numbers (same fold as `:8787`), and Grafana + the `:8787` dashboard
  can no longer disagree — one source of truth.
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
```
Grafana then does the obvious, correct thing: `sum by(project)(increase(claudeusage_tokens_total[$__range]))`, split by project/model/host at will.

### Key design questions to resolve in the build session
1. **Timestamp semantics.** A `/metrics` scrape reports *current* cumulative
   totals; Prometheus records growth at **scrape time**, not message time. For
   live/recent activity this is fine if ingest is near-real-time (serve ingests
   every ~1 min). History stays owned by `:8787`. Confirm the ingest cadence and
   whether "recent activity" alignment is good enough. (Do NOT try to backfill
   historical message-time distribution into Prometheus — that's a losing game;
   keep the current Track-A/Track-B division of labour: Grafana = live, `:8787` =
   history.)
2. **Cardinality.** `project × model × host × type`. Estimate: projects (dozens)
   × models (~10) × hosts (3) × types (5) → low thousands of series. Fine for
   Prometheus. Consider dropping `type` from cost, and whether to cap/roll-up
   tiny projects. Check current project count: `SELECT COUNT(DISTINCT project)
   FROM messages`.
3. **Counter monotonicity under rescan.** A rescan-from-0 rebuilds SQLite. Ensure
   the served counter never goes *backwards* mid-rescan (serve old DB until swap,
   or read totals transactionally). Prometheus tolerates resets, but avoid noise.
4. **Coexist or replace Track A?** Native OTel has dims Track B lacks
   (`query_source`, `agent_name`, `skill_name`, `effort`, `active_time`,
   `session_count`, `terminal_type`). Track B has `project` + exact cost. Options:
   (a) run both — native for operational labels, Track B for project/cost/tokens;
   (b) replace Track A entirely and drop the delta/deltatocumulative complexity.
   Leaning (a) short-term, (b) if the native labels prove unused.
5. **Scrape wiring.** Prometheus is 127.0.0.1-only on the mini; the serve process
   runs on the mini. Add a scrape job hitting `localhost:<serveport>/metrics` (no
   Tailscale/Alloy needed — it's local). Where does serve currently listen? Wire
   a Prometheus `scrape_configs` / Alloy `prometheus.scrape` job.
6. **Multi-host.** Track B already ingests remote hosts (macpro via rsync push).
   So a *single* exporter on the mini already covers all hosts with the `host`
   label — no per-machine agent needed (unlike native OTel). Nice simplification.
7. **New Grafana dashboard** (or a second one): "Claude Code — Usage (by
   project)", panels split by `project`, reusing the same layout. Keep the
   existing native dashboard until (a)/(b) is decided.

### Verification plan
- Compare `increase(claudeusage_tokens_total[24h])` to `store.dayTotals()` and to
  the `:8787` UI for the same window — should match to the token.
- Compare `sum by(project)(...)` to `store.projectTotals()`.
- Confirm cost matches `store.grandTotals().costUSD`.

---

## 4. Concrete next steps
1. Decide coexist-vs-replace (Q4) — cheap to keep both initially.
2. Implement the `/metrics` endpoint in the serve process (new module, read-only
   over SQLite; reuse `groupedTotals`/pricing fold). Prometheus text format, no
   deps.
3. Add the Prometheus/Alloy scrape job on the mini (local, no push).
4. Build the by-project Grafana dashboard with plain `increase()`.
5. Verify against `:8787` + `store.*`.
6. If replacing Track A: retire the delta/deltatocumulative pipeline and the
   windowed-delta queries (revert PR #2's dashboard, keep or drop the Alloy OTLP
   receiver depending on whether native metrics are still wanted).

## Related
- Track A "as built" + the temporality reversal: `PLAN.md` §Track A, `README.md`.
- Live fix PRs: netgate-monitoring #2, claude-usage #6.
- Memory: `otel-temporality.md` (why cumulative collides; the working queries).
- Track B internals: `src/store.ts` (`groupedTotals`, `projectSummaries`,
  `usageSince`, `recentByProjectModel`), `src/pricing.ts`, `src/aggregate.ts`.
