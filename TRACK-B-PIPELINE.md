# Track B — how Claude Code usage flows to Grafana (as built)

Status: **as-built reference**, current as of 2026-07-07. Describes the whole
token-usage monitoring pipeline end to end — the machines, the cadences, the
data model, and *why* the graphs behave the way they do (spikes, bucket size,
update latency). Companion docs: `PLAN-trackB-grafana.md` (the design decisions
and the Track A post-mortem) and `TRACK-B-IMPROVEMENTS.md` (open problems to
hand to a fresh session).

Two repos are involved:
- **claude-usage** (this repo) — collects transcripts, folds pricing, serves
  `/metrics`. Runs natively on the mini.
- **netgate-monitoring** — Prometheus scrape job + Grafana dashboard. Runs in
  Docker on the mini.

---

## 1. The machines

- **Mac mini `example-mini`** (Tailscale 100.64.0.10) — always-on hub. Runs
  the `claude-usage serve` process natively (launchd `com.rune.claude-usage-serve`)
  and the Prometheus + Grafana + Loki + Alloy containers (colima/docker).
- **MacBook Pro M4 Max** ("Mac Pro" / the laptop, Tailscale 100.64.0.11) —
  intermittently online. MDM compliance forbids Remote Login (sshd), so the
  mini **cannot pull** from it. Instead the laptop **pushes** outbound.

Because of the pull ban, collection is **push-based**: the laptop rsyncs its
transcripts to the mini; the mini is the single point that holds everything.

---

## 2. Data flow (end to end)

```
  Claude Code (each machine)
        │  writes JSONL transcripts to ~/.claude/projects/**
        ▼
  ┌─────────────── LAPTOP (Mac Pro) ───────────────┐
  │  com.rune.claude-usage-push                     │
  │  rsync ~/.claude/projects  ──every 60 s──►      │
  │  (mtime guard: idle ticks skip the SSH)         │
  └─────────────────────────────────────────────────┘
        │  (over Tailscale SSH, outbound only)
        ▼
  ┌─────────────────────── MINI (example-mini) ─────────────────────────┐
  │  data/remote/macpro/**            ~/.claude/projects/** (mini-local) │
  │            │                                  │                       │
  │            └──────────────┬───────────────────┘                       │
  │                           ▼                                           │
  │   serve process  ──ingest every 1 min──►  SQLite (data/usage.db)      │
  │   (com.rune.claude-usage-serve)           one row per de-duped message │
  │                           │                pricing folded on read      │
  │                           ▼                                           │
  │   GET /metrics  ── renders Prometheus text from SQLite ──►            │
  │   (0.0.0.0:8787, render cached 60s; gauges fresh per scrape)          │
  │                           │                                           │
  │        host.docker.internal:8787  (mini host reachable from container)│
  │                           ▼                                           │
  │   Prometheus (docker) ── scrape every 60s ──► TSDB                    │
  │                           │                                           │
  │                           ▼                                           │
  │   Grafana (docker) ── dashboard "Claude Code — Usage by project"      │
  │                        refresh 60s, time-series bucketed at 10 min    │
  └───────────────────────────────────────────────────────────────────────┘
```

There is also a **web dashboard** at `http://mini:8787/` (served by the same
process) that reads the same SQLite directly — it is the exact, authoritative
view of history. Grafana is the "live shape" view. See §6.

---

## 3. The clocks (why "how fresh" is what it is)

Every cadence in the pipeline, in order. **This table is the answer to "how
often does it update?"**

| Stage | Cadence | Where set | Effect |
|---|---|---|---|
| Laptop → mini push (rsync) | **60 s** | `deploy/com.rune.claude-usage-push.plist` `StartInterval 60` + mtime guard (idle ticks skip the SSH entirely) | Laptop usage lags ~1 min while active; idle costs nothing |
| Mini ingest into SQLite | **1 min** | `deploy/com.rune.claude-usage-serve.plist` `--interval 1` | Mini-local usage visible ~1 min; pushed laptop rows ingested at next tick |
| `/metrics` render cache (token/cost rows) | **60 s** | `src/routes.ts` `METRICS_CACHE_MS` | The expensive SQL rollup is recomputed at most once/min |
| `/metrics` rate-limit gauges | **every scrape** (not cached) | `src/routes.ts` `/metrics` route | Reset countdown + stale flag are always point-in-time |
| Prometheus scrape | **60 s** | `netgate: core/prometheus/scrape.d/claude-usage.yml` `scrape_interval` | New sample per series each minute |
| Grafana dashboard auto-refresh | **60 s** | dashboard JSON `refresh` | Panels re-query each minute |
| Grafana time-series bucket (`increase` window) | **2 min** | dashboard JSON panel `interval` (Min interval) | Each bar sums a 2-min bucket; must stay ≥ ~2× the 60 s scrape (see §5) |
| Grafana provisioning reload (picks up file edits) | **30 s** | `netgate: provisioning/dashboards/dashboards.yml` | Dashboard JSON edits go live within ~30 s |

**Net freshness:** both machines' usage appears in Grafana within ~2–3 min
(push ~60 s → ingest ≤ 1 min → scrape ≤ 1 min). The *graph bucket* is a
separate thing from update latency — see §5.

---

## 4. Data model (what `/metrics` exposes)

Rendered by `src/metrics.ts` from `store.metricsRows()` (`src/store.ts`).

**Cumulative counters** (monotonic in practice — see §7):
```
claudeusage_tokens_total{project,model,host,type}   # type ∈ input|output|cacheRead|cacheWrite5m|cacheWrite1h
claudeusage_cost_usd_total{project,model,host}       # pricing-folded USD
```
- `project` = normalized cwd (git-root), a full path. `host` = mini vs macpro.
- The **invariant**: `sum(claudeusage_tokens_total)` equals the store's
  `grandTotals().totalTokens` exactly, and cost within float tolerance. Grafana
  and the `:8787` dashboard cannot disagree on totals.

**Realtime gauges** (point-in-time, account-wide — **never** `increase()`/`rate()`):
```
claudeusage_ratelimit_used_ratio{window}      # 0–1, window ∈ five_hour|seven_day
claudeusage_ratelimit_resets_seconds{window}  # countdown
claudeusage_ratelimit_stale                    # 1 when the freshest snapshot is stale (>15 min)
```
Sourced from the cross-host rate-limit snapshot pool (status-line captures), not
from SQLite. See `src/ratelimits.ts`.

**Pipeline-health series** (the serve process's own liveness, not usage —
added 2026-08; see `deploy/README.md` for the operational reading):
```
claudeusage_ingest_last_success_timestamp_seconds        # gauge, unixtime of the last SUCCESSFUL tick
claudeusage_ingest_duration_seconds                      # gauge, how long that tick took (a real duration)
claudeusage_ingest_errors_total                          # counter, ticks that threw since process start
claudeusage_last_message_timestamp_seconds{host}         # gauge, newest INGESTED message per host
claudeusage_remote_transport_timestamp_seconds{host}     # gauge, newest LANDED file in that remote's tree
```
The two `{host}` gauges are the diagnosis pair: transport fresh + messages stale
means ingest is stuck, both stale means the transport or the source machine is.
The `_timestamp_seconds` ones are **instants, not ages** — alert with
`time() - metric`, never `rate()`. Any of them is **omitted rather than zeroed**
when there is nothing to report, so an age query returns no-data instead of
1970; a verification `grep` must anchor on `^name{` or `^name ` because the
`# HELP`/`# TYPE` lines are printed even when no sample is.

Nothing in netgate-monitoring consumes these yet — no panel, no alert rule.

---

## 5. Why the graphs look the way they do (spikes + 10-min bucket)

This is the most important behavioural section.

**The counters are clean.** Unlike Track A (native OTel), there is a *single
writer* (the serve process reading SQLite), so the counters are genuinely
cumulative and monotonic. Plain `increase()`/`rate()` are correct — none of
Track A's delta/deltatocumulative machinery.

**But Prometheus timestamps by *ingest* time, not *message* time.** A `/metrics`
scrape reports the *current* cumulative total. Prometheus records growth at the
moment it scrapes, which is *when the data was ingested*, not when the message
was actually created. So:

- Data lands in batches at the push cadence. When a batch gets ingested, the
  counter jumps by the whole batch *at once*; `increase()` puts it all in one
  bar. At the original **10-min** push cadence this produced pronounced spikes.
- Since 2026-07-07 the push runs every **60 s** (with an idle guard), so a
  "batch" is at most ~a minute of work — ingest-time now approximates
  message-time within ~2–3 min and the bars track the true shape closely.
  The residual distortion is bounded by push + ingest + scrape (~2–3 min);
  only the Infinity panel (§6) is *exact*.

This is the accepted "Grafana = live shape, `:8787` = exact history" division
(`PLAN-trackB-grafana.md` Q1).

**Why the 2-min bucket (`interval: "2m"` on the time-series panels):**
1. **Required:** `increase()` needs a window ≥ ~2× the scrape interval or it
   returns *nothing*. The scrape is 60 s, and the Prometheus datasource declares
   no scrape-interval hint (Grafana assumes 15 s), so the default `$__rate_interval`
   was too short → the panels showed **"No data"**. The Min interval widens
   `$__rate_interval` enough for `increase()` to resolve: with 2m it comes out
   ≈ 2m15s ≥ 2× 60 s. Do not shrink below 2m. (Originally fixed at 10m in
   netgate commit `f8dba04`; tightened to 2m once the push cadence dropped to
   60 s — at a 10-min push cadence, 2-min bars would be spiky.)

The 10-min bucket is **display resolution only** — it does not slow updates. Stat
tiles, tables, and gauges are not bucketed and move at the 60 s refresh cadence.

---

## 6. Two views, on purpose

- **Grafana** — live shape, PromQL flexibility, alerting. Ingest-time semantics
  (steppy, ~10-min laptop lag). Prometheus retention ages data out.
- **`:8787` web dashboard** — exact, message-time-accurate, project-attributed,
  forever (SQLite). Authoritative for history and totals. Endpoints:
  `/api/summary`, `/api/projects`, `/api/usage` (message-time day buckets),
  `/api/recent` (rolling window by project×model), `/api/limits`.

The plan's **designated escape hatch** for an exact message-time *graph* is
**built** (2026-07-07): the dashboard's "Exact history" row renders tokens/hour
**and $/hour** by project from `/api/usage?bucket=hour&from=…&to=…&model=…`
(message-time hourly buckets, `store.hourTotalsByProject`) via the Grafana
**Infinity** datasource (uid `infinity`, plugin preinstalled via
`GF_PLUGINS_PREINSTALL_SYNC` in the netgate compose) — bypasses Prometheus
ingest-time semantics entirely. Both panels plot the same response (the endpoint
already folds `costUSD` per hour×project alongside `totalTokens`); the `$ per
hour by project` panel just selects `costUSD` with a `currencyUSD` unit. The
row's `$model` dashboard variable is **shared** by the Prometheus panels and the
Infinity panels, so its values are **PromQL regex fragments**: All → `.*`, a
family → e.g. `claude-opus.*`. The Prometheus panels use it directly as
`model=~"$model"` (the metrics carry a `model` label); the Infinity endpoint
gets the same value via `&model=` and the serve process normalises it — strip a
trailing `.*`, then honour only a real model-id shape (`/^claude…%?$/i`) and
append the `%` wildcard (kept out of the URL because Infinity won't encode it) →
`model LIKE ?`. Everything else (`.*`, `*`, `$__all`, blank, an unresolved
`${model}`, or a mis-parsed `All :`) degrades to all-models, so a variable
glitch can't blank the panels. (The empty-value form of the All option must be
avoided: Grafana's custom-var parser can't split a `label : ` pair with no value
and leaks the label into the value — hence the `.*` sentinel, which doubles as a
valid match-all regex for PromQL.)

---

## 7. Known limitations / accepted trade-offs

- **Lag ≈ 2–3 min** for both machines (push 60 s + ingest 1 min + scrape 60 s).
  ⚠️ The 60 s push plist must be installed ON the Mac Pro (see the plist header
  for the install commands) — until then the laptop still pushes every 10 min.
- **Ingest-time placement is approximate** (bounded by the ~2–3 min chain) on
  the PromQL time-series panels; the "Exact history" Infinity panel is exact.
- **Cost counters are "monotonic in practice", not strictly.** Cost is folded
  from the live pricing table on read, so a downward pricing correction (or a
  model reclassified to `$0`) can step a cost series *down* → Prometheus reads a
  counter reset → a one-off phantom spike at deploy time. Rare, tolerated
  (`src/store.ts` `metricsRows` doc, PLAN Q3). Token counters are immune.
- **Rate-limit gauges are account-wide** (not per-project); the limit is global.
- **Prometheus datasource has no `timeInterval`** set, so any future 60s-scrape
  panel must set its own Min interval or it will show "No data" (the bug above).

---

## 8. Key files & commits

**claude-usage:** `src/metrics.ts` (renderer), `src/store.ts` (`metricsRows`,
`hourTotalsByProject`), `src/routes.ts` (`/metrics` route +
`/api/usage?bucket=hour`), `src/limits.ts` (`limitsGauges`),
`src/ratelimits.ts`, `src/pricing.ts`,
`deploy/*.plist` (push plist: 60 s + mtime guard), `deploy/ROLLOUT-metrics.md`.
Endpoint merged as `db1d020`.

**netgate-monitoring:** `core/prometheus/scrape.d/claude-usage.yml` (scrape,
`a97fec7`), `core/grafana/dashboards/claude-code/claude-code-by-project.json`
(dashboard `bccd9e4`, 10-min interval fix `f8dba04`).

**Background:** `PLAN-trackB-grafana.md`, `README.md`, memory files
`machines-and-monitoring.md`, `rate-limits-source.md`, `otel-temporality.md`.
