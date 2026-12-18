#!/usr/bin/env bash
#
# Enable Claude Code OpenTelemetry metrics export ON THE MAC PRO (host.name from deploy/local.env).
#
# WHY THIS IS A MANUAL STEP: the mini cannot SSH into the Mac Pro (MDM forbids
# Remote Login / sshd on it — same reason agent-usage collection is push-based).
# So unlike the mini, whose settings.json we edited directly, the Mac Pro has to be
# configured from the Mac Pro. Telemetry itself needs no inbound access: Claude Code
# pushes OTLP *outbound* over Tailscale to the mini's receiver — the same allowed
# direction the rsync push job already uses.
#
# WHAT IT DOES:
#   1. Merges the telemetry env block into ~/.claude/settings.json (preserving every
#      existing key), pointing at the mini's Alloy OTLP/HTTP receiver over Tailscale.
#   2. Runs deploy/install-capture-scripts.sh, which handles all THREE captures
#      for this host: the two status-line ones are wired — the rate-limit
#      snapshot (whose file rides the existing transcript rsync into the mini's
#      data/remote/macpro/, where /api/limits folds it in — the Mac Pro can't be
#      served from) and the live session heartbeat (which POSTs outbound over
#      Tailscale to /api/heartbeat) — while the third, the `Notification` hook's
#      capture-needs-attention.sh, is symlinked and its settings.json snippet is
#      PRINTED for you to paste (hooks config is yours; nothing here edits it).
#      That script is host-agnostic and the mini runs it too.
#      Because that snippet is the one thing here that needs a human, this
#      script re-prints where to find it as its LAST line — see the epilogue.
# Idempotent — safe to re-run. Backs up settings.json and statusline.sh first. Env
# values mirror the mini exactly except host.name (see docs/otel-grafana.md).
#
# RUN IT (on the Mac Pro, from an agent-usage checkout):
#   bash deploy/enable-telemetry-macpro.sh
# then start a NEW `claude` session (existing ones keep the old env until restarted).
#
set -euo pipefail

# The two values below come from deploy/local.env (gitignored; copy
# deploy/local.env.example), or from the environment, where a NON-EMPTY value
# wins over the file. No default: a wrong one would split the Grafana series
# and export to an address on someone else's tailnet. Loaded through the shared
# loader so this script, the installer and `make render-hand-plists` cannot
# drift about the rule.
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=deploy/local-env.sh
. "$REPO/deploy/local-env.sh"
agent_usage_load_local_env "$REPO"
MINI_TS_IP="${CLAUDE_USAGE_DASHBOARD_IP:?the Tailscale IP of the mini; set it in deploy/local.env (MagicDNS does not resolve here)}"
OTLP_ENDPOINT="http://${MINI_TS_IP}:4318"
HOST_NAME="${CLAUDE_USAGE_OTEL_HOST_NAME:?per-machine split label in Grafana (host_name); set it in deploy/local.env}"
SETTINGS="${HOME}/.claude/settings.json"

command -v jq >/dev/null || { echo "ERROR: jq not found. brew install jq" >&2; exit 1; }

# Pre-flight: can we actually reach the mini's OTLP port over Tailscale?
# 404 on GET / is the expected healthy answer (the endpoint only accepts POST /v1/metrics).
echo "Checking OTLP receiver reachability at ${OTLP_ENDPOINT} ..."
code="$(curl -s -m 5 -o /dev/null -w '%{http_code}' "${OTLP_ENDPOINT}/" || echo 000)"
if [ "$code" = "000" ]; then
  echo "WARNING: could not reach ${OTLP_ENDPOINT} (is Tailscale up? is the mini online?)." >&2
  echo "         Continuing anyway — Claude Code will just drop metrics until it's reachable." >&2
else
  echo "  reachable (HTTP ${code} — 404 is expected and fine)."
fi

mkdir -p "$(dirname "$SETTINGS")"
[ -f "$SETTINGS" ] || echo '{}' > "$SETTINGS"

# Back up, then merge the env block (existing keys preserved, env keys upserted).
cp "$SETTINGS" "${SETTINGS}.bak.$(date +%Y%m%d%H%M%S)"
tmp="$(mktemp)"
jq --arg ep "$OTLP_ENDPOINT" --arg hn "$HOST_NAME" '
  .env = ((.env // {}) + {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_METRICS_EXPORTER": "otlp",
    "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
    "OTEL_EXPORTER_OTLP_ENDPOINT": $ep,
    "OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE": "delta",
    "OTEL_METRIC_EXPORT_INTERVAL": "10000",
    "OTEL_METRICS_INCLUDE_SESSION_ID": "false",
    "OTEL_METRICS_INCLUDE_ACCOUNT_UUID": "false",
    "OTEL_RESOURCE_ATTRIBUTES": ("host.name=" + $hn)
  })
' "$SETTINGS" > "$tmp" && mv "$tmp" "$SETTINGS"

echo
echo "Done. ~/.claude/settings.json now has:"
jq '.env' "$SETTINGS"

# ---------------------------------------------------------------------------
# Status-line capture wiring (rate-limit snapshot + live session heartbeat).
#
# This part is NOT Mac-Pro-specific — the mini needs the same two captures — so
# it lives in deploy/install-capture-scripts.sh, which detects the host and picks
# the right transport for it. From here it's a delegation.
#
# (This used to install a COPY of capture-ratelimits.sh, on the since-falsified
# assumption that this machine has no long-lived checkout. It does; you are
# running this script out of it. install-capture-scripts.sh ALWAYS symlinks into
# the checkout — there is no copy fallback — so a `git pull` actually updates the
# captures. The price is that this checkout has to stay where it is.)
# ---------------------------------------------------------------------------
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo
# Teed, not just printed: the installer's one manual step — the Notification
# hook snippet you have to paste into settings.json — used to be swallowed by
# this script's own epilogue scrolling past it. Keeping the output lets us
# re-print that block LAST, where it is the thing still on screen.
INSTALL_LOG="$(mktemp -t agent-usage-install)"
trap 'rm -f "$INSTALL_LOG"' EXIT
bash "${REPO}/deploy/install-capture-scripts.sh" 2>&1 | tee "$INSTALL_LOG"

echo
echo "Next: start a NEW claude session, e.g.  claude -p 'say hi'"
echo "Then on the mini, confirm this host appears:"
echo "  curl -s --data-urlencode 'query=claude_code_cost_usage_USD_total{host_name=\"${HOST_NAME}\"}' http://127.0.0.1:9090/api/v1/query | jq '.data.result'"
echo "Or open Grafana → 'Claude Code — Usage' → the Host dropdown should list ${HOST_NAME}."

# ...and then, last of all, the only step that is not automatic.
if grep -q "NEEDS-ATTENTION HOOK" "$INSTALL_LOG"; then
  echo
  echo "=== STILL TO DO BY HAND (repeated from above) ==============================="
  awk '/NEEDS-ATTENTION HOOK/,0' "$INSTALL_LOG"
  echo "============================================================================"
fi
