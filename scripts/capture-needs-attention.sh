#!/bin/bash
# Tell the agent-usage dashboard that THIS session is waiting for a human.
#
# Claude Code's `Notification` hook fires when the CLI needs you: a permission
# prompt ("Claude needs your permission to use Bash"), and a turn that has sat
# waiting for input past the idle timeout. That is the one thing the status-line
# heartbeat cannot tell you — a blocked session and a finished one look identical
# from the outside, because both have frozen counters and a frozen transcript.
# This script turns the hook into a stamp on the dashboard's LIVE panel, where
# the session's row goes red until it moves again.
#
# NOT EVERY `Notification` IS A REQUEST. The event also carries purely
# INFORMATIONAL notifications — `agent_completed` ("code-reviewer finished"),
# `auth_success` — and a stamp for one of those turns a session that is happily
# working RED, sort-first and unfoldable for half an hour, which inverts the
# exact distinction this script exists to draw. So the subscription is filtered
# TWICE: the `matcher` below selects the request-shaped `notification_type`s,
# and the script re-checks the type itself, so a matcher loosened back to "*"
# (by a merge, or by someone copying an older snippet) cannot restore the bug.
#
# The hook feeds JSON on stdin (session_id, transcript_path, cwd,
# hook_event_name, notification_type, message) and this posts the useful part to
# /api/attention.
#
# WIRE IT INTO ~/.claude/settings.json — hooks config is yours, so the installer
# PRINTS this rather than editing the file:
#
#   {
#     "hooks": {
#       "Notification": [
#         {
#           "matcher": "permission_prompt|idle_prompt|agent_needs_input|worker_permission_prompt|elicitation_dialog|elicitation_url_dialog",
#           "hooks": [
#             {
#               "type": "command",
#               "command": "CLAUDE_USAGE_ATTENTION_URL=\"http://<your-tailscale-ip>:8787/api/attention\" /ABS/PATH/scripts/capture-needs-attention.sh"
#             }
#           ]
#         }
#       ]
#     }
#   }
#
# `deploy/install-capture-scripts.sh` prints the exact snippet for the machine
# it runs on, with the right absolute path and URL already filled in.
#
# UNLIKE THE HEARTBEAT WIRING, this one is NOT backgrounded, and does not need to
# be: a hook does not run in the prompt's render path, and by definition it fires
# at a moment when the CLI is already waiting for a human. The `--max-time 1`
# below is the whole latency budget, and it is spent while you are being asked a
# question.
#
# DELIVERY IS BEST-EFFORT, like the heartbeat: no retry, no spool. A stamp that
# arrives after the prompt was answered would be worse than one that never
# arrives — it would paint a session red that had already moved on.
#
# NOTHING FIRES WHEN THE PROMPT IS ANSWERED. There is no "answered" hook, so the
# dashboard clears the red row on evidence that the session moved again (a
# counter advance, or transcript growth stamped after the prompt), and decays a
# forgotten stamp after 30 minutes. See src/livestate.ts.
#
# Fails quietly by design: with no jq, no curl, no session_id on stdin, or a
# notification that isn't a request for a human, it exits 0 having done nothing.
# (It does still assume a POSIX userland — `cat`, `date`, `find`, `hostname` —
# so a hook environment with a stripped PATH is not something it can survive.)
set -euo pipefail

URL="${CLAUDE_USAGE_ATTENTION_URL:-http://127.0.0.1:8787/api/attention}"
# Self-throttle, mirroring the heartbeat capture's stamp-file design. The hook
# fires once per prompt, so in normal operation this never trips; it is the
# guard against a hook wired into something that loops. It is a stamp file, not
# a lock — the server enforces its own per-session floor.
MIN_SECONDS="${CLAUDE_USAGE_ATTENTION_MIN_SECONDS:-5}"
# Its OWN dir, not the heartbeat's: the two throttles are independent, and a
# shared dir would let the heartbeat's 12-hour sweep delete stamps this script
# is still counting against (and vice versa). Same placement rules as the
# heartbeat's — outside ~/.claude/projects/ so it never rides the transcript
# rsync, and uid-suffixed so a foreign owner in a shared /tmp cannot silently
# disable the throttle by making every write fail.
STAMP_DIR="${CLAUDE_USAGE_ATTENTION_STAMP_DIR:-${TMPDIR:-/tmp}/agent-usage-attn-$(id -u)}"
HOST="$(hostname -s 2>/dev/null || echo unknown)"

command -v jq >/dev/null 2>&1 || exit 0
command -v curl >/dev/null 2>&1 || exit 0

input="$(cat)"

# DEFENCE IN DEPTH for the matcher (see the header). The `Notification` event
# also fires for things that are reports rather than requests — `agent_completed`
# is the dangerous one, since a session whose subagent just returned is WORKING,
# and painting it red is the opposite of this feature. The matcher already
# selects the request types; this makes the script correct on its own, so a
# settings.json that ends up with "*" (a merge, an older snippet, a hand edit)
# still cannot turn a finished subagent into a red row.
#
# An ABSENT type is refused with the rest, not waved through: the matcher tests
# the same field, so a CLI that stopped sending it would never fire this hook in
# the first place — "missing" therefore means an unknown sender, not an old one.
ntype="$(printf '%s' "$input" | jq -r '.notification_type // empty' 2>/dev/null || true)"
case "$ntype" in
  permission_prompt|idle_prompt|agent_needs_input|worker_permission_prompt|elicitation_dialog|elicitation_url_dialog) ;;
  *) exit 0 ;;
esac

sid="$(printf '%s' "$input" | jq -r '.session_id // empty' 2>/dev/null || true)"
[ -n "$sid" ] || exit 0
# Same charset the server validates against (and the same id space — one CLI):
# it is about to become a path component here and a map key there.
case "$sid" in
  *[!A-Za-z0-9._-]*) exit 0 ;;
esac

mkdir -p "$STAMP_DIR" 2>/dev/null || exit 0
stamp="$STAMP_DIR/$sid"
now="$(date +%s)"
if [ -f "$stamp" ]; then
  last="$(cat "$stamp" 2>/dev/null || echo 0)"
  case "$last" in ''|*[!0-9]*) last=0 ;; esac
  [ "$((now - last))" -lt "$MIN_SECONDS" ] && exit 0
fi
printf '%s' "$now" > "$stamp" 2>/dev/null || true
# Sweep stamps for sessions that ended a while ago; nothing else removes them.
# Gated behind its own marker so the `find` runs about hourly rather than on
# every prompt.
sweep="$STAMP_DIR/.last-sweep"
if [ -z "$(find "$sweep" -mmin -60 2>/dev/null)" ]; then
  : > "$sweep" 2>/dev/null || true
  find "$STAMP_DIR" -maxdepth 1 -type f ! -name ".last-sweep" -mmin +720 -delete 2>/dev/null || true
fi

# The message is the useful context on a red row ("Claude needs your permission
# to use Bash"), so it is carried — but only as much of it as a row can show.
# Cut here as well as on the server: there is no reason to put 4 KB on the wire
# to have 120 characters of it kept.
body="$(printf '%s' "$input" | jq -c \
  --arg host "$HOST" \
  --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '
  {
    host: $host,
    sessionId: (.session_id // ""),
    message: (if (.message | type) == "string" then (.message | .[0:200]) else null end),
    # Carried since PR 6, because the server now has a told working/idle state
    # to weigh it against. `idle_prompt` is a TIMER — it fires 60s after EVERY
    # `Stop`, so it cannot tell a session that stopped to ask you something from
    # one that simply finished. The server overrides it in BOTH told states: on
    # a working session it is a false red (measured firing while a backgrounded
    # shell was still running), and on an idle one the `Stop` already dated the
    # idle exactly. Every other type is a request from the CLI for a human and
    # is never overridden. Both overrides apply only to a session the hooks have
    # armed — unarmed rows have no told state and keep the timer.
    notificationType: (.notification_type // null),
    capturedAt: $at
  }' 2>/dev/null || true)"
[ -n "$body" ] || exit 0

# --max-time 1 for the same reason the heartbeat has it: the dashboard is often
# asleep, and a hung connection must never become a hook that hangs.
curl -s -o /dev/null --max-time 1 \
  -X POST -H 'content-type: application/json' \
  --data-binary "$body" "$URL" 2>/dev/null || true
