# The companion live-metrics setup (OpenTelemetry → Grafana)

> Part of the [claude-usage docs](../README.md#documentation). The stack
> described first is not built or deployed from this repo — it is the other half
> of the picture, recorded here because the two are read together. The last
> section *is* this repo: the `/metrics` endpoint the dashboard serves itself.

This repo reconstructs history by parsing transcripts, which is exact but always
a few minutes behind. Claude Code *also* exports **OpenTelemetry** metrics
natively, and pointing those at a Grafana/Prometheus stack gives the live
time-series view this dashboard deliberately does not try to be. That stack
lives in a separate repo (`netgate-monitoring` here); the setup, in short:

- **Receiver:** the stack's existing Grafana **Alloy** container takes OTLP/HTTP
  metrics on `:4318` and remote-writes them to Prometheus over the internal docker
  network. Prometheus is *not* exposed — it only gained `--web.enable-remote-write-receiver`
  and stays `127.0.0.1`-only. Alloy's `:4318` is reachable over Tailscale.
- **Producers:** each machine's `~/.claude/settings.json` `env` block enables
  telemetry pointed at `http://100.64.0.10:4318` (the mini's Tailscale IP),
  with `host.name` set per machine, **delta** temporality (Alloy converts it to
  cumulative via `otelcol.processor.deltatocumulative`; delta is additive so concurrent
  same-label processes sum correctly — raw cumulative streams collide and break `increase()`),
  and session/account-id labels disabled for cardinality.
- **Dashboard:** "Claude Code — Usage" in Grafana (provisioned from
  `netgate-monitoring/core/grafana/dashboards/claude-code/`), split by `host_name`.
- **Enabling the Mac Pro:** it can't run sshd (MDM), so it can't be configured
  remotely. Run [`deploy/enable-telemetry-macpro.sh`](../deploy/enable-telemetry-macpro.sh)
  **on the Mac Pro** — it merges the same env block (host.name=example-laptop-otel)
  and checks receiver reachability first.

The OTel side only counts from the moment it is enabled, and it carries no
`project` dimension; this repo remains the source of truth for history and
per-project detail. Expect the two daily totals to converge once both have
covered a full day.

## The dashboard's own `/metrics`

`GET /metrics` on the dashboard (`:8787`) is Prometheus text format v0.0.4,
rendered by `src/metrics.ts` from already-aggregated inputs — no OTel, no
collector, one producer. Usage first (`claudeusage_tokens_total` by
`(project, model, host, type)` and `claudeusage_cost_usd_total` by
`(project, model, host)`, both counters), then the optional rate-limit gauges
(`claudeusage_ratelimit_used_ratio`, `…_resets_seconds`, `…_stale`), then the
**pipeline-health block** — the series that answer "is this thing still running,
and is what it serves current?":

| Series | Type | Labels | What it says |
| --- | --- | --- | --- |
| `claudeusage_ingest_last_success_timestamp_seconds` | gauge | — | When the last tick that **fully** succeeded finished — scan *and* the caller's `onIngest` callback, which is part of the tick and can throw on its own (on the dashboard it is `serveIngestLogger`, whose `COUNT(*)` can fail under a lock). A tick whose scan or callback threw leaves this alone and moves `ingest_errors_total` instead, so `time() - metric` ages through a persistent failure; the warm stages and the plan refreshes log-and-swallow their own errors and are outside this boundary — a rollup failing every tick moves neither gauge. Alert on `time() - metric`; absent until the first one |
| `claudeusage_ingest_duration_seconds` | gauge | — | The **scan only**, off the last **fully successful** tick. Stops when `runIngest` returns, ahead of the callback, the warm stages and the plan refresh, and a tick that threw leaves it where the last clean one put it — it is the duration of the pass `…_last_success_timestamp_seconds` names, and the two move together or not at all |
| `claudeusage_tick_duration_seconds` | gauge | `phase` | The **whole tick**, warm stages and plan refresh included. `phase="boot"` is written once per process, `phase="steady"` every tick — a 60 s tick and a 60 s scrape alias, so one unlabelled last-value gauge could not say which tick it held |
| `claudeusage_tick_stage_seconds` | gauge | `stage` | The last tick's breakdown: `prepass` (the remote cwd pre-pass, 0 unless a mirror moved), `scan` (the rest of the ingest — **all three providers**: the Claude scanner, the Codex rollout scanner and the opencode reader share this one number), `warm` (the `onIngest` callback + agent-finish flush + the hourly window warm), `plans` (both plan refreshes). Sums to slightly under the `steady` duration — the `[plans]` log line and the weekly-gauge sample sit outside every stage. On a tick that threw, `prepass + scan` is **this** tick while `ingest_duration_seconds` is the last clean one, so the two stop adding up exactly when `ingest_errors_total` moves. A throw in the callback is charged to `warm`, where it ran, and never re-charged to `scan`; a throw before the pre-pass seam (`runIngest`'s opening `store.count()`) leaves `prepass` at 0 for that tick rather than repeating the last one's |
| `claudeusage_ingest_errors_total` | counter | — | Ticks that threw, since process start |
| `claudeusage_events_shed_total` | counter | `event` | Hook events dropped by the per-host rate ceiling, by kind. Counted at the shed return in `POST /api/event`, not in the token bucket — the bucket is keyed on host and cannot tell a shed event from an exempt one that overran it. Three names can ever appear (`PreToolUse`, `PreCompact`, `PostCompact`); the other eight the ingress accepts are exempt from shedding |
| `claudeusage_last_message_timestamp_seconds` | gauge | `host` | Newest ingested message row per host — end-to-end freshness |
| `claudeusage_remote_transport_timestamp_seconds` | gauge | `host` | Newest file in a remote host's synced tree — transport freshness alone. Fresh here + stale above means ingest is stuck |

**Omitted, not zeroed** — but only where "no reading yet" is a state the series
can be in. `ingest_last_success_timestamp_seconds`, `ingest_duration_seconds`,
`tick_duration_seconds` (per phase), `last_message_timestamp_seconds` and
`remote_transport_timestamp_seconds` (per host) emit nothing until they have
one, because an absent series makes `time() - metric > threshold` return no data
where a placeholder 0 reads as 1970 and alerts as if the pipeline were decades
stale. The other two are always present and truthfully 0: `ingest_errors_total`
is a counter and 0 errors is a reading, and `tick_stage_seconds` always carries
its four stages — a stage that did not run this tick took no time, which is a
measurement rather than a missing one. `events_shed_total` is the third
behaviour: a series per event kind, appearing the first time that kind is shed.
`_timestamp_seconds` marks an instant and bare `_seconds` a duration, which is
why `rate()` belongs on neither of the two tick gauges.

**A scrape is served on the same thread as the tick.** Bun's HTTP handlers and
the ingest tick share one event loop, and the tick is synchronous end to end, so
a scrape that lands on a long tick waits for it. Measured on a scratch server
against a copy of the production database with one mirror cursor removed (which
re-arms the ~10 s cwd pre-pass): 19 scrapes two seconds apart, 18 of them 40-110
ms and **one of 12.15 s** — the one that landed on the tick; an independent run
measured 11.39 s the same way. That is past the default 10 s Prometheus scrape
timeout, so the tick gauges are censored on exactly the ticks they are most
wanted for, until the tick is broken up.

