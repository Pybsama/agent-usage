# Track A: OTel → Grafana (companion track, lives in `netgate-monitoring`)

> Part of the [claude-usage docs](../README.md#documentation). This repo is
> Track B; nothing here is built or deployed from it.

Track B (this repo) reconstructs history from JSONL. **Track A** is the live
time-series view, built on Claude Code's *native* OpenTelemetry export and the
existing Grafana/Prometheus stack in the `netgate-monitoring` repo — see PLAN.md
"Track A" for the full write-up. In short:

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

Track A only counts from the moment it's enabled; Track B remains the source of
truth for history and per-project detail. Expect the two daily totals to converge
once both cover a full day.

