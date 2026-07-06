# Claude Usage Dashboard — Plan

Goal: track Claude Code token usage and cost across both machines (this Mac and
the Mac Pro, connected via Tailscale), split by project, plus an overview of
active projects.

Two tracks that complement each other:

| | Track A: OTel → Grafana | Track B: Bun webapp |
|---|---|---|
| Data source | Claude Code native OpenTelemetry export | `~/.claude/projects/**/*.jsonl` transcripts |
| History | Only from the day it's enabled | History on disk — but only ~30 days by default (see step 0) |
| Accuracy | Claude Code's own cost accounting (most trustworthy) | Derived from JSONL; good for trends, may undercount |
| Strength | Time series, cost trends, alerting, both machines in one place | Per-project split, project overview, session detail |

---

## Step 0 (do first, both machines): stop losing history

Claude Code deletes transcripts after ~30 days by default (`cleanupPeriodDays`).
The oldest JSONL on this Mac is from 2026-06-01 — Track B's "history" is only a
rolling month unless we act. On BOTH machines, set in `~/.claude/settings.json`:

```json
{ "cleanupPeriodDays": 3650 }
```

Like enabling telemetry, every day of delay is data lost — do this before
anything else. Additionally, Track B's SQLite DB must be authoritative for
aged-out data: never delete rows whose source file has disappeared (see B2).

---

## Track A: OTel telemetry → Grafana

**As built (2026-07-06 — DONE, mini live; Mac Pro one manual step):** Reused the
existing Grafana/Prometheus/Loki stack in `netgate-monitoring`. Decided against
exposing Prometheus's native OTLP receiver (would mean binding its port to the
tailnet); instead the **existing Alloy container is the OTLP receiver** — it takes
OTLP/HTTP on `:4318` and remote-writes to Prometheus over the internal docker
network. Prometheus gained only `--web.enable-remote-write-receiver` and stays
`127.0.0.1`-only. Alloy's `:4318` is published `0.0.0.0` (colima can't bind the
Tailscale IP directly; mini is behind double-NAT so no internet inbound). Metrics
land as `claude_code_*` series (note OTLP unit suffixes: `claude_code_cost_usage_USD_total`,
`claude_code_token_usage_tokens_total`) labelled `host_name`, `model`, `type`, etc.
Gotchas beyond the notes below: temporality is set to **delta**
(`OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta`) and Alloy converts it to
cumulative with `otelcol.processor.deltatocumulative` before Prometheus. This reverses
the original "Prometheus needs cumulative → export cumulative" call: Claude Code has no
per-process `service.instance.id`, so concurrent processes sharing a label set collapse
onto one Prometheus series. Raw cumulative streams then overwrite/reset each other and
`rate()`/`increase()` over-count 10–100×; **delta** deltas are additive, so they sum
correctly per stream. Even on the resulting cumulative series, dashboards must AVOID
`increase()` (it still extrapolates the 100+ short-lived streams ~100×). Instead: stat
tiles use a per-stream windowed delta `sum(clamp_min(max_over_time(m[$__range]) −
max_over_time(m[$__range] offset $__range), 0))`; time-series aggregate *before*
differencing `clamp_min(sum by(dim)(m) − sum by(dim)(m offset $__interval), 0)`. Both
land within ~15% of Track B. (The processor is experimental → Alloy runs with
`--stability.level=experimental`.) Also `session.id`/`account_uuid` labels are dropped
(`OTEL_METRICS_INCLUDE_SESSION_ID/ACCOUNT_UUID=false`) to keep cardinality sane —
Track B owns session-level detail. See `netgate-monitoring` commit for the receiver;
Mac Pro is enabled by running `deploy/enable-telemetry-macpro.sh` on it (it has no
sshd — MDM — so this can't be done remotely).

### A1. Stand up an OTel collector reachable from both machines  ✅ done
- Pick a host (the machine that already runs Grafana, or the Mac Pro since it's
  always on). Reachable via its Tailscale IP/hostname.
- Run `otel-collector` (or Grafana Alloy) with an OTLP gRPC receiver on `:4317`,
  exporting to Prometheus (remote-write or scrape endpoint).
- Shortcut option: [claude-code-metrics-stack](https://github.com/acreeger/claude-code-metrics-stack)
  is a ready docker-compose with collector + Prometheus + dashboards; can crib
  its collector config even if we keep our existing Grafana/Prometheus.

**Open question:** where does Grafana run today, and is there already a
Prometheus/VictoriaMetrics instance to reuse? Decide before A1.

### A2. Enable telemetry on both machines  ✅ mini done; Mac Pro = run deploy/enable-telemetry-macpro.sh
Add to shell profile (or `~/.claude/settings.json` env block) on BOTH machines:

```bash
export CLAUDE_CODE_ENABLE_TELEMETRY=1
export OTEL_METRICS_EXPORTER=otlp
export OTEL_EXPORTER_OTLP_PROTOCOL=grpc
export OTEL_EXPORTER_OTLP_ENDPOINT=http://<collector-tailscale-host>:4317
export OTEL_RESOURCE_ATTRIBUTES="host.name=$(hostname -s)"
```

`host.name` gives the per-machine split in Grafana. Note: the
`$(hostname -s)` command substitution only works in a shell profile — if using
the `settings.json` `env` block instead, hard-code the hostname per machine.

### A3. Per-project labels (optional but nice)  — skipped; per-project left to Track B
Metrics don't carry the project by default. Use direnv: an `.envrc` per repo
setting `OTEL_RESOURCE_ATTRIBUTES="project=<name>,host.name=..."`. Alternative:
skip this and leave per-project entirely to Track B.

### A4. Dashboards  ✅ done (provisioned, not imported)
Built a file-provisioned dashboard **"Claude Code — Usage"** in
`netgate-monitoring` (`core/grafana/dashboards/claude-code/claude-code-usage.json`,
folder `claude-code`) rather than importing the community ones — matches how that
repo provisions every other dashboard. Panels: total cost/tokens/sessions/active-time
stats, cost over time by host + by model, tokens by type + by model, sessions and
active time by host, with a `$host` template variable for the per-machine split.
- Import community dashboard [25052](https://grafana.com/grafana/dashboards/25052-claude-code/)
  and/or [24993](https://grafana.com/grafana/dashboards/24993-claude-code-metrics/).
- Panels we care about: cost/day, tokens by type (input/output/cache), usage by
  host, usage by model. Add alerting later if useful (e.g. daily cost > $X).

### A5. Verify  ✅ done (mini)
Ran a fresh `claude` session on the mini; `claude_code_*` metrics arrived in
Prometheus within the 10s export interval, labelled `host_name=example-mini`, and
the dashboard provisioned cleanly with no effect on the existing netgate dashboards.
Cross-checked against Track B (`:8787`): expected large gap for 2026-07-06 (Track B
$8.89 full-day history vs OTel $0.05 from the minutes since it was enabled) — OTel
only counts from enablement forward, so daily totals converge from tomorrow on.
Mac Pro verification pending its manual enable step.

---

## Track B: Bun + TypeScript webapp (this repo)

Fills the gaps Grafana can't: full history, per-project overview, session-level
drill-down. Same pattern as the other Bun apps here — pure TypeScript,
`Bun.serve`, no framework unless needed.

### B1. JSONL parser (core library)
- Scan `~/.claude/projects/` **recursively** (`**/*.jsonl`). Critical: most
  transcripts are NOT one level deep — subagent transcripts live under
  `<project-dir>/<session-id>/subagents/agent-*.jsonl` and
  `.../subagents/workflows/wf_*/agent-*.jsonl`, and on this machine they are
  78% of all JSONL files (493 of 629), all carrying real `usage` blocks. A
  single-level scan massively undercounts.
- Extract per message: timestamp, model, `usage` block (input, output,
  cache_creation split into its `ephemeral_5m_input_tokens` /
  `ephemeral_1h_input_tokens` sub-fields — they're priced differently —
  cache_read), session id, project.
- **Project attribution: use the `cwd` field on each entry, not the directory
  name.** The dash-encoded dir name is lossy and provably misattributes
  (e.g. sessions under `-Users-rune/` with `cwd: .../aksje-trader`). Normalize
  `cwd` before grouping: strip `/.claude/worktrees/<agent-id>` suffixes, and
  map subdirectory cwds (e.g. `torrent-manager/deploy/mac-mini`) to the
  nearest ancestor that is a known project root — otherwise every worktree and
  subdir becomes a bogus separate project in the overview. Fall back to dir
  name only when `cwd` is absent; subagent files inherit project from their
  parent session.
- Dedupe repeated message ids (streaming writes the same usage several times —
  the mistake that makes naive parsers overcount; duplicates run up to ~10 per
  `(message.id, requestId)` pair in real data, sometimes with *differing*
  usage values). Policy: **latest occurrence (by timestamp) wins** — streaming
  rewrites append the complete usage last, and that is what ccusage keeps
  (verified 36/36 days match to the token; first-wins undercounts on 22 of
  them). Tolerate missing `requestId` (rare).
- Cost calculation from a static model-pricing table, keyed to the model ids
  actually present in the data (`claude-opus-4-8`, `claude-fable-5`,
  `claude-opus-4-7`, …). `costUSD` in entries is null, so no fallback there.
  Use prefix/alias matching plus an explicit **"unknown model" bucket shown in
  the UI** — unpriced tokens must be visible, never silently $0. Skip
  `<synthetic>` entries. Price 5m cache writes at 1.25x and 1h at 2x base input.
- Incremental: remember file offset + size + mtime per file. If current
  size < stored offset or mtime regressed (file replaced — rsync does
  temp+rename), rescan from 0; message-id dedup makes that idempotent.

### B2. Aggregation + storage
- Store **per-message rows** in SQLite via `bun:sqlite` (built in, zero deps):
  primary key `(message.id, requestId)`, columns for timestamp, model, host,
  project, source file, token fields. ~18k rows to date — trivial for SQLite.
  Day/project/model aggregates are derived views, not stored state.
- Per-message granularity is what makes the rest coherent: a rescan-from-0
  (B1) is idempotent via INSERT OR IGNORE on the primary key, and aged-out
  files (step 0) lose nothing — their rows simply stop being re-inserted but
  are never deleted. (Day-level aggregate rows can't satisfy both properties:
  a day mixing present and aged-out files could not be recomputed without
  either losing the aged-out share or double-counting.)
- Include `host` in the schema from the start (default: this machine's
  hostname) so B3 doesn't force a migration.
- Day bucketing: **local timezone**, to match ccusage's grouping in B2b.

### B2b. Verify parser correctness
Acceptance check before building the UI on top, in two parts:
1. **Grand totals per day** must match `bun x ccusage claude daily --json`
   exactly (verified achievable — a first-occurrence dedup scan reproduces
   ccusage's 2026-07-03 totals to the token).
2. **Per-project splits** must match ccusage `--instances` (which groups by
   directory name) *except* for an enumerated list of sessions where cwd
   attribution deliberately corrects the dir name — each exception explained.
This is the step that catches dedup and attribution mistakes.

### B3. Cross-machine collection
Two options, decide when we get here:
- **Simple (recommended first):** rsync `~/.claude/projects/` over Tailscale
  SSH every N minutes into `data/macpro/` on the dashboard host; parser reads
  both trees, tags rows with `host`. Prefer *pulling* from the dashboard host
  (launchd job there) so only the source machine needs Remote Login/SSH
  enabled. Note rsync replaces files via temp+rename — covered by the offset
  invalidation rule in B1.
- **Service:** same parser runs on the Mac Pro as a small Bun HTTP service
  exposing aggregated JSON over Tailscale; the dashboard fetches and merges.
  More moving parts, only worth it if rsync volume becomes a problem.

**As built (2026-07):** started as the pull above, but MDM compliance forbids
Remote Login (sshd) on the Mac Pro, so the pull's "only the source needs SSH"
assumption failed. Inverted to a **push**: the Mac Pro is an outbound-only rsync
client (`deploy/com.rune.claude-usage-push.plist`) pushing into the mini's
`data/remote/macpro/`, and the mini runs sshd instead. The pull job is retired;
`serve` still ingests `data/remote/<host>/`. See README "Push mode". If the
`service` option is ever revisited, an HTTP push endpoint would drop SSH
entirely (useful should the dashboard host also become MDM-managed).

### B4. Web dashboard
- `Bun.serve` with a small JSON API: `/api/projects`, `/api/usage?project=&from=&to=`,
  `/api/sessions?project=`.
- Frontend: single page, vanilla TS + a chart lib (Chart.js inlined or
  uPlot). Views:
  1. **Projects overview** (the main new thing): every project, last activity,
     total tokens/cost, cost this week, sessions count, which machine.
  2. **Project detail:** daily cost/token chart, model split, recent sessions.
  3. **Totals:** all-time and per-month across machines.
- Bind to the Tailscale interface so it's reachable from both machines.

### B5. Polish (later, only if wanted)
- Live "current session" ticker (tail the newest JSONL).
- Git info per project (branch, last commit) for the overview.
- Export the same aggregates to Prometheus so Grafana gets history too.

### B6. Realtime usage limits (done)
5-hour + weekly (7-day) limit gauges with reset countdowns, plus Fable-5
consumption for the week. The limit percentages are **not** in the transcripts —
the only machine-readable source is the status-line JSON blob Claude Code pipes
on each refresh (`rate_limits.five_hour` / `rate_limits.seven_day`). So
`scripts/capture-ratelimits.sh` (wired into `~/.claude/statusline.sh`) writes a
per-host snapshot to `data/ratelimits/<host>.json`, and `GET /api/limits` serves
the freshest one. The limit is account-wide: **Fable 5 has no separate readable
limit** (only `five_hour`/`seven_day` exist; API headers are all
`anthropic-ratelimit-unified-*`), it just drains the shared windows ~2× faster —
so the panel shows Fable-5 *consumption* (share of the weekly spend) instead of a
non-existent Fable limit. See the README's "Realtime usage limits" section.

---

## Suggested order

1. **Step 0** — raise `cleanupPeriodDays` on both machines. One-line change,
   stops history loss immediately.
2. **A1–A2** — collector + env vars. Small effort, starts accumulating accurate
   data immediately; every day of delay is lost metrics.
3. **A4–A5** — import dashboards, verify.
4. **B1–B2, B2b** — parser + SQLite on this machine, verified against ccusage.
5. **B4** — webapp against local data.
6. **B3** — bring in the Mac Pro via rsync.
7. **A3 / B5** — optional polish.

## Interim

Until B is built, per-project numbers on any machine:

```bash
bun x ccusage claude daily --instances   # or: monthly, session, blocks --live
```
