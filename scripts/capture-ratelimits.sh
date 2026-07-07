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
# account. The dashboard folds together the freshest snapshot from EVERY machine
# it can see, so the gauge tracks whichever host you're actively using — but only
# machines whose snapshots reach the dashboard host count.
#
#   * On the dashboard host itself, the default dir (data/ratelimits/) is served
#     directly — nothing else to do.
#   * On a PUSH-ONLY machine that can't be served from (e.g. a MDM-managed
#     laptop that rsyncs its transcripts to the mini), point this script at a dir
#     INSIDE the synced transcript tree so the snapshot rides the existing rsync:
#
#       export CLAUDE_USAGE_RATELIMITS_DIR="$HOME/.claude/projects/.claude-usage-ratelimits"
#
#     It lands on the dashboard host at
#     data/remote/<host>/.claude-usage-ratelimits/ (SYNCED_RATELIMITS_SUBDIR in
#     server.ts), which the server reads. The transcript scanner ignores it (it
#     only walks *.jsonl), so it's inert there.
#
# Safe to run for API-key auth (no rate_limits): it writes nothing.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
DIR="${CLAUDE_USAGE_RATELIMITS_DIR:-$REPO/data/ratelimits}"
HOST="$(hostname -s 2>/dev/null || echo unknown)"

command -v jq >/dev/null 2>&1 || exit 0
input="$(cat)"

now=$(date +%s)

# Skip quietly when there's no rate-limit data (e.g. API-key sessions), or
# when the blob is FROZEN: Claude Code re-renders an idle session's status
# line with the rate_limits from that session's last API turn, so a days-old
# blob can arrive right now. The tell is a window whose reset is already well
# in the past (15min grace) — writing it would clobber a live snapshot from
# an active session and make the dashboard's limit gauges flap.
has=$(printf '%s' "$input" | jq -r --argjson now "$now" '
  has("rate_limits") and (.rate_limits|type=="object")
  and ((.rate_limits.five_hour // .rate_limits.seven_day) != null)
  and (((.rate_limits.five_hour // .rate_limits.seven_day).resets_at // 0) >= ($now - 900))
' 2>/dev/null || echo false)
[ "$has" = "true" ] || exit 0
mkdir -p "$DIR"

# Sweep up our own leaked temp files from captures that were killed mid-write
# (backgrounded, so a status-line refresh can cut one off). Only this host's
# tmps, and only >5min old, so a concurrent live write is never touched.
find "$DIR" -maxdepth 1 -name ".$HOST.json.tmp.*" -mmin +5 -delete 2>/dev/null || true

tmp="$DIR/.$HOST.json.tmp.$$"
if printf '%s' "$input" | jq -c --arg host "$HOST" --argjson ts "$now" '
  {
    ts: $ts,
    host: $host,
    model_id: (.model.id // ""),
    model_display: (.model.display_name // ""),
    five_hour: (.rate_limits.five_hour // null),
    seven_day: (.rate_limits.seven_day // null),
    rate_limits: .rate_limits
  }' > "$tmp" 2>/dev/null; then
  mv -f "$tmp" "$DIR/$HOST.json"
else
  rm -f "$tmp"
fi
