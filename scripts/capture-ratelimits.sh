#!/bin/bash
# Capture Claude Code's realtime usage-limit snapshot for the dashboard.
#
# The 5-hour and 7-day usage-limit percentages live ONLY in the JSON blob Claude
# Code pipes to the status-line command on each refresh
# (`.rate_limits.five_hour` / `.rate_limits.seven_day`) — never in the
# transcripts the rest of the pipeline parses. This script reads that blob on
# stdin and writes a compact per-host snapshot into the dashboard's
# data/ratelimits/ dir, which the server reads back (one winner per window; see bestSnapshotFor).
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
# account. The dashboard selects among the snapshots from EVERY machine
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
# (weekly reset, 5h reset, weekly %, 5h %) tuple sorts below the existing
# one's. The 5h reset ranks above the weekly %: the 5h window is account-wide,
# so a later one means a later turn, and when a mid-window counter reset opens
# a new 5h window that turn's LOWER weekly % is the true one. A reset that
# keeps the running 5h window is not covered. Override after 30 min of skipped
# writes: if the account's limit was recalculated downward (plan change etc.),
# every live write would regress forever — a stale-by-ts existing file means
# nothing fresher is coming.
#
# Two refusals ignore that override. The first: a blob with no five_hour, carrying a
# session_id other than the one whose five_hour the file holds or carries
# (`five_hour_session`), in the same weekly window. Such a session last turned
# in an earlier window, so its weekly % adds nothing, and after a counter reset
# it is the pre-reset number. Measured 2026-10-19: four idle sessions
# re-rendered 90/64/62/58 % every 10 s while the live one reported 3 %, and the
# 90 % held the file.
#
# Ultra has no 5-hour limit, so blobs carry no five_hour and only the holder could
# write: macpro's file sat at 72 % through nine hours of active use (2026-11-01).
# So a session's last API turn dates its blob, and the newest turn wins whatever
# its percentage. The transcript's mtime dates nothing: a running session touches
# it hourly. A dated blob over a file with no clock writes unless it is lower and
# its turn is no newer than the file's last write. The second refusal: an undated
# blob never replaces a clocked file in the same weekly window. If every blob ever
# went undated, the file would freeze, and its ts would raise the stale badge.
out="$DIR/$HOST.json"
carry=null
carry_sid=null

# The newest real assistant row's time, or 0. The ladder stops at the first read
# that finds one: request-dump lines can fill the last 64 KB of a transcript.
last_turn() {
  [ -f "$1" ] || { echo 0; return 0; }
  local bytes found
  for bytes in 65536 1048576 16777216; do
    found=$(tail -c "$bytes" "$1" | grep -a '"type":"assistant"' | tail -n 50 | jq -Rr '
      fromjson? | select(.type == "assistant" and (.isSidechain | not)
        and (.isApiErrorMessage | not) and (.message.model != "<synthetic>"))
      | .timestamp | sub("\\.[0-9]+Z$"; "Z") | fromdate
    ' 2>/dev/null | tail -n 1) || true
    [ -n "$found" ] && { echo "$found"; return 0; }
  done
  echo 0
}
transcript=$(printf '%s' "$input" | jq -r '.transcript_path // empty' 2>/dev/null || true)
turned=$(last_turn "$transcript")

if [ -f "$out" ]; then
  behind=$(printf '%s' "$input" | jq -r --argjson now "$now" --argjson turned "$turned" \
    --slurpfile old "$out" '
    # The 5h term is the window each side last turned in: a file with a
    # holder counts its carried one, and the holder'"'"'s own five_hour-less blob
    # continues it. A file with no holder ranks on five_hour alone, as before.
    def key($fh): [(.seven_day.resets_at // -1), ($fh.resets_at // -1),
                   (.seven_day.used_percentage // -1), ($fh.used_percentage // -1)];
    ($old[0] // {}) as $o
    | (.session_id // null) as $sid
    | (if $o.five_hour_session != null then ($o.five_hour // $o.five_hour_last) else $o.five_hour end) as $ow
    | (($sid != null) and ($sid == $o.five_hour_session)) as $holder
    | (.rate_limits.five_hour // (if $holder then $ow else null end)) as $nw
    | ((.rate_limits.seven_day.used_percentage // -1) < ($o.seven_day.used_percentage // -1)) as $lower
    | (($o.ts // 0) >= ($now - 1800)) as $fresh
    | if (.rate_limits.five_hour == null) and ($turned > 0)
         and (.rate_limits.seven_day.resets_at == $o.seven_day.resets_at)
      then (if $o.turned_at != null then $turned < $o.turned_at else $lower and ($turned <= ($o.ts // 0)) end)
      else ((.rate_limits.five_hour == null) and ($o.turned_at != null)
            and (.rate_limits.seven_day.resets_at == $o.seven_day.resets_at))
           or ((.rate_limits.five_hour == null) and ($sid != null)
            and ($o.five_hour_session != null) and ($holder | not)
            and (($o.five_hour // $o.five_hour_last) != null)
            and (.rate_limits.seven_day.resets_at == $o.seven_day.resets_at))
           or ($fresh and ((.rate_limits | key($nw)) < ($o | key($ow))))
      end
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
  # new window is one it says nothing about: both go through plain. A dated blob
  # inherits the window only when its turn provably came later: over a clock, or
  # past the window's end. Without that, a session idle since before the window
  # would gain proof of a turn it never made.
  carry=$(printf '%s' "$input" | jq -c --argjson turned "$turned" --slurpfile old "$out" '
    ($old[0] // {}) as $o
    | ($o.five_hour // $o.five_hour_last) as $last
    | if ($last != null) and (.rate_limits.five_hour == null)
         and (.rate_limits.seven_day.resets_at == $o.seven_day.resets_at)
         and ((.rate_limits.seven_day.used_percentage // -1) >= ($o.seven_day.used_percentage // -1))
         and (($turned == 0) or ($o.turned_at != null) or (.session_id == $o.five_hour_session)
              or ($turned >= $last.resets_at))
      then $last else null end
  ' 2>/dev/null) || carry=null
  [ -n "$carry" ] || carry=null
  # The carried window keeps its holder under the holder's own blob, and passes
  # to a dated blob that inherited it. Any other writer (a session-less blob, a
  # legacy file's) cannot prove it is that window's continuation.
  if [ "$carry" != null ]; then
    carry_sid=$(printf '%s' "$input" | jq -c --argjson turned "$turned" --slurpfile old "$out" '
      ($old[0].five_hour_session // null) as $h
      | if (.session_id != null) and (($turned > 0) or (.session_id == $h))
        then .session_id else null end
    ' 2>/dev/null) || carry_sid=null
    [ -n "$carry_sid" ] || carry_sid=null
  fi
fi

# Sweep up our own leaked temp files from captures that were killed mid-write
# (backgrounded, so a status-line refresh can cut one off). Only this host's
# tmps, and only >5min old, so a concurrent live write is never touched.
find "$DIR" -maxdepth 1 -name ".$HOST.json.tmp.*" -mmin +5 -delete 2>/dev/null || true

tmp="$DIR/.$HOST.json.tmp.$$"
# The clock: a window's newest turn, kept across a blob that cannot date itself.
old_clock=null
if [ -f "$out" ]; then
  old_clock=$(printf '%s' "$input" | jq -c --slurpfile old "$out" '
    if .rate_limits.seven_day.resets_at == $old[0].seven_day.resets_at
    then ($old[0].turned_at // null) else null end
  ' 2>/dev/null) || old_clock=null
  [ -n "$old_clock" ] || old_clock=null
fi
if printf '%s' "$input" | jq -c --arg host "$HOST" --argjson ts "$now" --argjson carry "$carry" --argjson carry_sid "$carry_sid" --argjson turned "$turned" --argjson old_clock "$old_clock" '
  {
    ts: $ts,
    host: $host,
    model_id: (.model.id // ""),
    model_display: (.model.display_name // ""),
    five_hour: (.rate_limits.five_hour // null),
    five_hour_last: $carry,
    five_hour_session: (if .rate_limits.five_hour != null then (.session_id // null) else $carry_sid end),
    turned_at: ([$old_clock, (if $turned > 0 then $turned else null end)] | map(select(. != null)) | max),
    seven_day: (.rate_limits.seven_day // null),
    rate_limits: .rate_limits
  }' > "$tmp" 2>/dev/null; then
  mv -f "$tmp" "$out"
else
  rm -f "$tmp"
fi
