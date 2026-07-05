#!/bin/bash
# Capture Claude Code's realtime usage-limit snapshot for the dashboard.
#
# The 5-hour and 7-day usage-limit percentages live ONLY in the JSON blob Claude
# Code pipes to the status-line command on each refresh
# (`.rate_limits.five_hour` / `.rate_limits.seven_day`) — never in the
# transcripts the rest of the pipeline parses. This script reads that blob on
# stdin and writes a compact per-host snapshot into the dashboard's
# data/ratelimits/ dir, which the server reads back (freshest wins).
#
# Wire it into ~/.claude/statusline.sh with a single backgrounded line right
# after `input=$(cat)` (backgrounded so it never adds latency to the prompt):
#
#   printf '%s' "$input" | /ABS/PATH/scripts/capture-ratelimits.sh &
#
# The limits are account-wide (shared across all models — Fable 5 just drains
# them faster), so a snapshot from any one machine is authoritative for the whole
# account. Safe to run for API-key auth (no rate_limits): it writes nothing.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
DIR="${CLAUDE_USAGE_RATELIMITS_DIR:-$REPO/data/ratelimits}"
HOST="$(hostname -s 2>/dev/null || echo unknown)"

command -v jq >/dev/null 2>&1 || exit 0
input="$(cat)"

# Skip quietly when there's no rate-limit data (e.g. API-key sessions).
has=$(printf '%s' "$input" | jq -r 'has("rate_limits") and (.rate_limits|type=="object") and ((.rate_limits.five_hour // .rate_limits.seven_day) != null)' 2>/dev/null || echo false)
[ "$has" = "true" ] || exit 0

now=$(date +%s)
mkdir -p "$DIR"
tmp="$DIR/.$HOST.json.tmp.$$"
if printf '%s' "$input" | jq -c --arg host "$HOST" --argjson ts "$now" '
  {
    ts: $ts,
    host: $host,
    model_id: (.model.id // ""),
    model_display: (.model.display_name // ""),
    five_hour: (.rate_limits.five_hour // null),
    seven_day: (.rate_limits.seven_day // null)
  }' > "$tmp" 2>/dev/null; then
  mv -f "$tmp" "$DIR/$HOST.json"
else
  rm -f "$tmp"
fi
