#!/usr/bin/env bash
#
# Enable Claude Code OpenTelemetry metrics export ON THE MAC PRO (example-laptop-otel).
#
# WHY THIS IS A MANUAL STEP: the mini cannot SSH into the Mac Pro (MDM forbids
# Remote Login / sshd on it — same reason claude-usage collection is push-based).
# So unlike the mini, whose settings.json we edited directly, the Mac Pro has to be
# configured from the Mac Pro. Telemetry itself needs no inbound access: Claude Code
# pushes OTLP *outbound* over Tailscale to the mini's receiver — the same allowed
# direction the rsync push job already uses.
#
# WHAT IT DOES:
#   1. Merges the telemetry env block into ~/.claude/settings.json (preserving every
#      existing key), pointing at the mini's Alloy OTLP/HTTP receiver over Tailscale.
#   2. Wires the rate-limit snapshot capture into the status line so this machine's
#      5h/weekly % feeds the dashboard's Usage-limits gauge. The Mac Pro can't be
#      served from, so its snapshot rides the existing transcript rsync: capture
#      writes into ~/.claude/projects/.claude-usage-ratelimits/, which the push job
#      already syncs to the mini's data/remote/macpro/ where /api/limits folds it in.
# Idempotent — safe to re-run. Backs up settings.json and statusline.sh first. Env
# values mirror the mini exactly except host.name (see PLAN.md Track A / TRACK-A-PROMPT.md).
#
# RUN IT (on the Mac Pro, from a claude-usage checkout):
#   bash deploy/enable-telemetry-macpro.sh
# then start a NEW `claude` session (existing ones keep the old env until restarted).
#
set -euo pipefail

MINI_TS_IP="100.64.0.10"          # mini's Tailscale IP (MagicDNS doesn't resolve here)
OTLP_ENDPOINT="http://${MINI_TS_IP}:4318"
HOST_NAME="example-laptop-otel"  # per-machine split label in Grafana (host_name)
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
# Rate-limit snapshot capture -> dashboard Usage-limits gauge.
#
# Install the capture script to a stable path (this machine has no long-lived
# repo checkout — the push job runs bare rsync), then wire it into the status
# line. We point it at a dir INSIDE ~/.claude/projects/ so the snapshot rides
# the transcript rsync to the mini; the dashboard reads it from
# data/remote/<host>/.claude-usage-ratelimits/ (SYNCED_RATELIMITS_SUBDIR).
# ---------------------------------------------------------------------------
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CAPTURE_SRC="${REPO}/scripts/capture-ratelimits.sh"
CAPTURE_DST="${HOME}/.claude/capture-ratelimits.sh"
STATUSLINE="${HOME}/.claude/statusline.sh"
RL_DIR="${HOME}/.claude/projects/.claude-usage-ratelimits"
# The one line that feeds the capture: set the dir inline (so it works with no
# repo default) and background it (so it never adds status-line latency).
WIRE_LINE="printf '%s' \"\$input\" | CLAUDE_USAGE_RATELIMITS_DIR=\"${RL_DIR}\" \"${CAPTURE_DST}\" &"

echo
if [ -f "$CAPTURE_SRC" ]; then
  install -m 0755 "$CAPTURE_SRC" "$CAPTURE_DST"
  echo "Installed rate-limit capture -> ${CAPTURE_DST}"
else
  echo "WARNING: ${CAPTURE_SRC} not found — run this from a claude-usage checkout to wire capture." >&2
fi

if [ -f "$STATUSLINE" ]; then
  if grep -q "capture-ratelimits.sh" "$STATUSLINE"; then
    echo "Status line already calls capture-ratelimits.sh — leaving it as-is."
  elif grep -q 'input=$(cat)' "$STATUSLINE"; then
    cp "$STATUSLINE" "${STATUSLINE}.bak.$(date +%Y%m%d%H%M%S)"
    # Insert right after the first `input=$(cat)` so $input is already set.
    awk -v line="$WIRE_LINE" '
      { print }
      !inserted && /input=\$\(cat\)/ {
        print ""
        print "# claude-usage: capture the rate-limit snapshot for the dashboard (backgrounded)."
        print line
        inserted = 1
      }
    ' "$STATUSLINE" > "${STATUSLINE}.tmp" && mv "${STATUSLINE}.tmp" "$STATUSLINE"
    # The awk>tmp>mv above yields a plain 0644 file; Claude Code silently renders
    # nothing if the status line isn't executable, so restore the bit.
    chmod +x "$STATUSLINE"
    echo "Wired capture into ${STATUSLINE} (backup saved alongside it)."
  else
    echo "NOTE: ${STATUSLINE} doesn't use \`input=\$(cat)\` — add this after you read stdin:" >&2
    echo "  ${WIRE_LINE}" >&2
  fi
else
  echo "NOTE: no ${STATUSLINE} found. Create one that reads the status-line JSON, e.g.:" >&2
  echo "  input=\$(cat)" >&2
  echo "  ${WIRE_LINE}" >&2
fi

echo
echo "Next: start a NEW claude session, e.g.  claude -p 'say hi'"
echo "Then on the mini, confirm this host appears:"
echo "  curl -s --data-urlencode 'query=claude_code_cost_usage_USD_total{host_name=\"${HOST_NAME}\"}' http://127.0.0.1:9090/api/v1/query | jq '.data.result'"
echo "Or open Grafana → 'Claude Code — Usage' → the Host dropdown should list ${HOST_NAME}."
