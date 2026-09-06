#!/bin/bash
# Capture Claude Code's realtime usage-limit snapshot for the dashboard.
#
# The 5-hour and 7-day usage-limit percentages live ONLY in the JSON blob Claude
# Code pipes to the status-line command on each refresh
# (`.rate_limits.five_hour` / `.rate_limits.seven_day`) — never in the
# transcripts the rest of the pipeline parses. This script reads that blob on
# stdin and writes a compact per-host snapshot into the dashboard's
# data/ratelimits/ dir, which the server reads back (most-advanced wins).
#
# Wire it into ~/.claude/statusline.sh with a single backgrounded line right
# after `input=$(cat)` (backgrounded so it never adds latency to the prompt):
#
#   printf '%s' "$input" | /ABS/PATH/scripts/capture-ratelimits.sh >/dev/null 2>&1 &
#
# The `>/dev/null 2>&1` matters: backgrounding alone leaves the child holding the
# status line's stdout open until it exits, which shows up as prompt latency.
#
# The limits are account-wide (shared across all models — Fable 5 just drains
# them faster), so a snapshot from any one machine is authoritative for the whole
# account. The dashboard folds together the most advanced snapshot from EVERY machine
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

# Resolve $0 through any symlinks BEFORE deriving the repo root. The installer
# links this script into ~/.claude/, and on the dashboard host the status line
# invokes it through that link — an unresolved $0 would make REPO="$HOME" and
# drop every snapshot into ~/data/ratelimits/, which the server (whose working
# dir is the checkout) never reads. The gauge then goes stale forever, quietly.
# Loop rather than `readlink -f`: macOS's readlink has no -f.
self="$0"
while [ -L "$self" ]; do
  target="$(readlink "$self")"
  case "$target" in
    /*) self="$target" ;;
    *) self="$(dirname "$self")/$target" ;;
  esac
done
REPO="$(cd "$(dirname "$self")/.." && pwd)"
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

# Never REGRESS the on-disk snapshot. An idle session's re-render can carry
# rate_limits from earlier in the CURRENT windows (future resets_at, so the
# frozen check above can't see it) — writing it would wipe an active session's
# fresher percentages, since there is only one file per host. Percentages are
# monotonic within a window, so a payload is older iff its
# (weekly reset, weekly %, 5h reset, 5h %) tuple sorts below the existing
# one's. Override after 30 min of skipped writes: if the account's limit was
# recalculated downward (plan change etc.), every live write would regress
# forever — a stale-by-ts existing file means nothing fresher is coming.
out="$DIR/$HOST.json"
carry=null
if [ -f "$out" ]; then
  behind=$(printf '%s' "$input" | jq -r --argjson now "$now" \
    --slurpfile old "$out" '
    def key: [(.seven_day.resets_at // -1), (.seven_day.used_percentage // -1),
              (.five_hour.resets_at // -1), (.five_hour.used_percentage // -1)];
    ($old[0] // {}) as $o
    | (($o.ts // 0) >= ($now - 1800)) and ((.rate_limits | key) < ($o | key))
  ' 2>/dev/null || echo false)
  [ "$behind" = "true" ] && exit 0
  # Carry the host's last real five_hour under a blob that offers none. The
  # five_hour is the one part of a payload the API dates, and the server's
  # reset-provenance filter reads nothing else: while a counter reset is
  # declared inside the weekly window, a reading beside no five_hour loses to
  # any peer whose five_hour opened after the reset. An idle session whose 5h
  # window has rolled re-renders with seven_day alone (measured 2026-09-06: the
  # mini's 49% arrived five_hour-less at 06:20, the file's ts was past the
  # hatch above, and the card fell back to macpro's proven, day-old 30% until
  # the next real turn). The reading is written as it came, and the last real
  # window rides along as `five_hour_last` when the weekly is the same window
  # at the same or a higher percentage: proof of when this host last turned,
  # under a key the selector's currentness step never reads. Higher counts
  # too: the counter is monotone within a window, so a higher reading came
  # from a later turn than the carried one, and is post-reset if that was.
  # A LOWER reading is a possible counter reset that window predates, and a
  # new window is one it says nothing about: both go through plain.
  carry=$(printf '%s' "$input" | jq -c --slurpfile old "$out" '
    ($old[0] // {}) as $o
    | ($o.five_hour // $o.five_hour_last) as $last
    | if ($last != null) and (.rate_limits.five_hour == null)
         and (.rate_limits.seven_day.resets_at == $o.seven_day.resets_at)
         and ((.rate_limits.seven_day.used_percentage // -1) >= ($o.seven_day.used_percentage // -1))
      then $last else null end
  ' 2>/dev/null) || carry=null
  [ -n "$carry" ] || carry=null
fi

# Sweep up our own leaked temp files from captures that were killed mid-write
# (backgrounded, so a status-line refresh can cut one off). Only this host's
# tmps, and only >5min old, so a concurrent live write is never touched.
find "$DIR" -maxdepth 1 -name ".$HOST.json.tmp.*" -mmin +5 -delete 2>/dev/null || true

tmp="$DIR/.$HOST.json.tmp.$$"
if printf '%s' "$input" | jq -c --arg host "$HOST" --argjson ts "$now" --argjson carry "$carry" '
  {
    ts: $ts,
    host: $host,
    model_id: (.model.id // ""),
    model_display: (.model.display_name // ""),
    five_hour: (.rate_limits.five_hour // null),
    five_hour_last: $carry,
    seven_day: (.rate_limits.seven_day // null),
    rate_limits: .rate_limits
  }' > "$tmp" 2>/dev/null; then
  mv -f "$tmp" "$out"
else
  rm -f "$tmp"
fi
