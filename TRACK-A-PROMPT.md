# Task: Track A — Claude Code OTel telemetry → Grafana

Execute Track A from `PLAN.md` in this repo (`/Users/rune/source/private/claude-usage`):
get Claude Code's native OpenTelemetry metrics from BOTH machines flowing into
the existing Grafana on the Mac mini, with a usage dashboard. Track B (JSONL →
SQLite → web dashboard) is already done and running; do not touch it except as
a cross-check for numbers.

## Environment facts (verified 2026-07-05 — trust these, re-verify cheaply)

**Machines** (same Tailscale tailnet, tailnet suffix `tailnet0000.ts.net`):
- Mac mini (this machine, always on): hostname `example-mini`, Tailscale IP
  `100.64.0.10`. Runs the Grafana/Prometheus stack in Docker.
- MacBook Pro M4 Max (intermittently online — asleep/away often): Tailscale IP
  `100.64.0.11`. NOTE (corrected 2026-07-06): the mini **cannot** SSH into it —
  MDM compliance forbids Remote Login (sshd) on the Mac Pro, so its port 22
  refuses. Direction is Mac-Pro-outbound-only (it pushes to the mini; see
  `deploy/com.rune.claude-usage-push.plist` and the machines-and-monitoring memory).
  Telemetry is unaffected (OTLP export is outbound), but the Mac Pro's settings.json
  must be configured *on the Mac Pro* — see `deploy/enable-telemetry-macpro.sh`.
- MagicDNS names do NOT resolve on the mini — use Tailscale IPs, not hostnames.

**Existing monitoring stack** — compose project at
`/Users/rune/source/private/netgate-monitoring` (split compose files:
`docker-compose.yml`, `docker-compose.macmini.yml`, `docker-compose.netgate.yml`;
read that repo's CLAUDE.md/README first):
- `netgate-grafana` — grafana:12.4.4, published `0.0.0.0:3000`
- `netgate-prometheus` — prom/prometheus:v3.12.0, published `127.0.0.1:9090` only
- `netgate-loki` — loki:3.7.2, `127.0.0.1:3100`
- `macmini-container-logs` — grafana/alloy:v1.5.1 (currently logs-only)

**Claude Code on both machines**: `cleanupPeriodDays` is already set; telemetry
env vars are NOT set yet anywhere.

## Design decision to make first (A1)

Prometheus 3.x can ingest OTLP natively (`--web.enable-otlp-receiver`,
`/api/v1/otlp/v1/metrics` over HTTP). Weigh: enabling that on the existing
Prometheus and exposing a listener the MacBook Pro can reach over Tailscale
(currently bound to 127.0.0.1 — binding to the Tailscale IP or 0.0.0.0 is a
deliberate exposure change; keep it as narrow as possible), versus reusing the
existing Alloy container (or a small otel-collector) as the OTLP receiver that
remote-writes to Prometheus. Prefer the smallest change to the
netgate-monitoring stack that keeps Prometheus itself unexposed. Decide, state
why in the commit message, then implement — don't ask.

## Steps

1. **A1 — receiver**: stand up the OTLP endpoint on the mini per your decision,
   reachable from both `localhost` (mini) and `100.64.0.11`'s network
   (i.e. bind the receiver to the Tailscale interface `100.64.0.10` or
   0.0.0.0). Make the change in the netgate-monitoring repo, following its
   existing conventions (that repo has its own CLAUDE.md and review docs —
   commit there in its style, on a branch if its docs say so).
2. **A2 — enable telemetry on the mini**: add to `~/.claude/settings.json`
   `env` block (NOT shell profile, so it applies to launchd/GUI sessions too):
   `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `OTEL_METRICS_EXPORTER=otlp`, protocol +
   endpoint matching what you stood up in A1 (PLAN.md's grpc/4317 example is
   only valid if you actually deployed a gRPC receiver — use http/protobuf and
   the right port if you enabled Prometheus native OTLP instead), and
   `OTEL_RESOURCE_ATTRIBUTES=host.name=example-mini` (hard-code; no command
   substitution in the env block). Preserve existing settings.json keys.
3. **A2 — enable telemetry on the MacBook Pro**: same edit over `ssh macpro`,
   with `host.name=example-laptop-otel` and the endpoint pointing at the
   mini's Tailscale IP. If the laptop is offline, finish everything else and
   leave exact instructions + a ready-to-run script in `deploy/`, then note it
   as the one manual follow-up.
4. **Verify end-to-end**: start a fresh `claude` session (e.g.
   `claude -p 'say hi'`) on the mini, then query Prometheus
   (`curl 127.0.0.1:9090/api/v1/...`) until `claude_code_*` metrics with the
   right `host_name` label appear. Metrics export on an interval (default
   ~60s) — wait for it. Same check for the laptop when reachable.
5. **Dashboard**: provision a "Claude Code usage" Grafana dashboard the way the
   netgate-monitoring repo provisions its existing dashboards (files, not
   clicking): cost over time, tokens by type, sessions, split by `host_name`.
6. **Docs + commits**: update `PLAN.md` (mark Track A done) and README in THIS
   repo; commit each repo separately in its own style. Cross-check the
   dashboard's daily cost against Track B (`http://localhost:8787`) for the
   same day and note any expected discrepancy (OTel starts today; Track B has
   history).

## Cautions

- The netgate-monitoring stack also monitors the router/network — restart only
  the containers you changed (`docker compose up -d <svc>`), never the whole
  stack blindly, and confirm existing dashboards still work after.
- Telemetry from the laptop will drop while it's offline/asleep. That's
  accepted — no buffering infra needed.
- Do not disturb the two launchd jobs `com.rune.claude-usage-sync` /
  `com.rune.claude-usage-serve` or the SQLite DB in this repo.
