#!/bin/bash
# Tell the claude-usage dashboard what THIS session just did.
#
# One script for the whole hook registration set — `SessionStart`,
# `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop`,
# `SubagentStop`, `SessionEnd`, `PreCompact`, `PostCompact` — all POSTing a
# ~350 byte object to /api/event. `hooks.Notification` keeps its own script
# (capture-needs-attention.sh) and its own endpoint.
#
# WHY: the status-line heartbeat is a REPAINT SIDE EFFECT, not a heartbeat. The
# PR 0h probe measured zero status-line renders across a 21-minute idle window on
# the mac pro, so "is a heartbeat arriving" cannot answer "is this session still
# open", and the dashboard had to INFER working/idle from counters moving between
# beats. Hook events fire regardless of terminal visibility, so the dashboard is
# TOLD instead: `UserPromptSubmit` means working, `Stop` means idle, and a
# `PreToolUse` with no `PostToolUse` yet means a tool call is still running —
# which is what holds a 20-minute Bash call `working` while it emits nothing.
#
# ############################################################################
# # THE EXIT-CODE INVARIANT. THIS SCRIPT MUST ALWAYS EXIT 0.                 #
# ############################################################################
#
# A `PreToolUse` hook that exits 2 BLOCKS the tool call, and other non-zero
# exits surface as errors. This is not theory: during PR 0h a hook that exited
# non-zero blocked EVERY TOOL IN EVERY SESSION on the machine — including the
# tool call needed to remove it — because settings.json is host-global and the
# matcher is `*`. Recovery required a shell outside the agent.
#
# So: `trap 'exit 0' EXIT` (which overrides the status `set -e` would otherwise
# hand back), plus `exec >/dev/null 2>&1` on line one of the body so nothing can
# reach stdout or stderr — a hook that PRINTS on `PreToolUse` is also a hook that
# talks to the model. There is a test for the exit status under a malformed
# payload, a missing jq, and an unreachable server; treat it as load-bearing.
#
# WHAT IS NEVER FORWARDED. The CLI's hook input carries the user's `prompt`, the
# tool's `tool_input` and `tool_response`, `last_assistant_message`, and — on
# `PostCompact` — a `compact_summary` measured at 9,758 bytes. None of it goes on
# the wire: this builds its OWN object from a dozen scalar fields. The dashboard
# has no use for the content and every reason not to hold it.
#
# NO CONTENT THROTTLING, EVER. Every event is sent. The server's in-tool set is
# keyed by `tool_use_id`, so it is only correct if arms and clears arrive in
# pairs; any client-side dropping scheme (name floors, count heuristics) corrupts
# membership under parallel tool calls — the set gains id A, loses id E, never
# empties, and the decay stays suspended on a session that finished ten minutes
# ago. The bound is the server's per-host token bucket, sized well above the
# measured peak (6 events/s), with the clearing events exempt from shedding.
#
# THE WATERMARK is `capturedAt` in MILLISECONDS, from `perl -MTime::HiRes` — BSD
# `date` has no `%N`. It orders transitions within a session (every POST is
# fire-and-forget, so a turn's events race); the server's own clock still governs
# staleness and eviction. There is deliberately NO `seq` counter: a per-session
# counter file is a read-modify-write race under parallel hook processes, and
# ties at equal `capturedAt` fall back to server receive order.
#
# WIRE IT INTO ~/.claude/settings.json — hooks config is yours, so the installer
# PRINTS the block rather than editing the file. Run
# `bash deploy/install-capture-scripts.sh` to get it with this machine's absolute
# path and URL already filled in.
#
# Fails quietly by design: with no jq, no curl, no session_id, or an unreachable
# dashboard, it exits 0 having done nothing.
set -euo pipefail
# Before anything else, and before anything can fail: a non-zero exit from this
# script is a host-wide outage (see the banner above).
trap 'exit 0' EXIT
# Nothing this script says is for the model, the transcript, or the user. An
# unredirected `jq` parse error on stdout would be indistinguishable from a hook
# deliberately injecting context.
exec >/dev/null 2>&1

URL="${CLAUDE_USAGE_EVENT_URL:-http://100.64.0.10:8787/api/event}"
HOST="$(hostname -s 2>/dev/null || echo unknown)"

command -v jq >/dev/null 2>&1 || exit 0
command -v curl >/dev/null 2>&1 || exit 0

input="$(cat)"

sid="$(printf '%s' "$input" | jq -r '.session_id // empty' 2>/dev/null || true)"
[ -n "$sid" ] || exit 0
# The same charset the server validates against, and the same id space (one
# CLI): it is a map key there and a path component in PR 7's registry here.
case "$sid" in
  *[!A-Za-z0-9._-]*) exit 0 ;;
esac

evt="$(printf '%s' "$input" | jq -r '.hook_event_name // empty' 2>/dev/null || true)"
# An allow-list, not a charset check: the server refuses an unknown event name
# anyway (it would have no idea whether it meant "started" or "ended"), so
# sending one is pure waste on the tool path.
case "$evt" in
  SessionStart|UserPromptSubmit|PreToolUse|PostToolUse|PostToolUseFailure) ;;
  Stop|SubagentStop|SessionEnd|PreCompact|PostCompact) ;;
  *) exit 0 ;;
esac

# Milliseconds. `perl -MTime::HiRes` because BSD `date` has no `%N` and a
# whole-second watermark cannot order two `PreToolUse` that the mac pro probe
# measured arriving at the SAME millisecond, let alone within one second of each
# other. If perl is missing the field is omitted entirely and the server falls
# back to receive order, which is the documented tie-break.
now_ms="$(perl -MTime::HiRes -e 'printf("%.0f", Time::HiRes::time()*1000)' 2>/dev/null || true)"
case "$now_ms" in ''|*[!0-9]*) now_ms="" ;; esac

# `CLAUDE_CODE_ENTRYPOINT` is the ONLY reliable way to tell `claude -p` from an
# interactive TUI — nothing in any hook payload distinguishes them (PR 0h (g),
# confirmed on both hosts). The server uses it to keep headless invocations off
# the panel AND out of the store's per-host session ceiling, which matters:
# 95 of 127 sessions on a sampled mac pro day were headless.
entrypoint="${CLAUDE_CODE_ENTRYPOINT:-}"
# `$CLAUDE_PID` is exported into every hook process and equals the claude pid on
# both machines (measured; the plan's presumption that `$PPID` is a wrapper shell
# turned out to be wrong on this hardware). Forwarded as a diagnostic here; PR 7
# is what puts it to work.
pid="${CLAUDE_PID:-}"
case "$pid" in ''|*[!0-9]*) pid="" ;; esac

# The payload is BUILT, never forwarded: `prompt`, `tool_input`, `tool_response`,
# `last_assistant_message` and `compact_summary` are all absent by construction.
# Every field is optional to the server, so a CLI that renames or drops one
# degrades to a null rather than to a rejected event.
#
# EVERY FREE-TEXT FIELD IS CAPPED HERE, at the same lengths the server's parser
# caps them to. Selecting scalar fields is not by itself a size bound: a session
# named with a pasted paragraph produced a 5,000-character `session_title` and a
# 5.3 KB body, which the 4 KB ingress refused outright — and the event it
# refused was the `SessionStart`, so the session got no title, no model and no
# row until its next prompt. Capping in the sender means the truncation costs a
# few characters of a label instead of a whole event.
body="$(printf '%s' "$input" | jq -c \
  --arg host "$HOST" \
  --arg event "$evt" \
  --arg entrypoint "$entrypoint" \
  --arg pid "$pid" \
  --arg at "$now_ms" '
  def cap($n): if type == "string" then .[0:$n] else null end;
  {
    host: $host,
    sessionId: (.session_id // ""),
    event: $event,
    source: (.source | cap(32)),
    reason: (.reason | cap(32)),
    toolName: (.tool_name | cap(64)),
    toolUseId: (.tool_use_id | cap(128)),
    agentId: (.agent_id | cap(128)),
    agentType: (.agent_type | cap(64)),
    sessionTitle: (.session_title | cap(200)),
    model: (.model | cap(128)),
    cwd: (.cwd | cap(512)),
    entrypoint: (if $entrypoint == "" then null else $entrypoint end),
    pid: (if $pid == "" then null else ($pid | tonumber) end),
    capturedAt: (if $at == "" then null else ($at | tonumber) end)
  }' 2>/dev/null || true)"
[ -n "$body" ] || exit 0

# BACKGROUNDED, unlike capture-needs-attention.sh, because hooks are SYNCHRONOUS
# ON THE TOOL PATH: PR 0h proved it by making a `PreToolUse` hook sleep 2 and
# watching the Pre->Post gap grow from ~60 ms to ~2.45 s. The dashboard is often
# asleep, so an un-backgrounded curl would put its timeout on every tool call.
# `--max-time 1` bounds the child, and stdout/stderr are already /dev/null (see
# the `exec` above), so nothing inherits an open pipe that would keep the CLI
# waiting for this child to finish.
curl -s -o /dev/null --max-time 1 \
  -X POST -H 'content-type: application/json' \
  --data-binary "$body" "$URL" >/dev/null 2>&1 &

exit 0
