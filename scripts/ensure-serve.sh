#!/usr/bin/env bash
# Start the dashboard if it is not already running — the "auto-start" answer
# for a machine that doesn't want a resident launchd/systemd job: register this
# as a Claude Code `SessionStart` hook and the dashboard comes up with the
# first session of the day instead of running around the clock.
#
# ~/.claude/settings.json — APPEND to the existing "SessionStart" array. Anyone
# who followed this README already has capture-hook-event.sh registered there,
# and a pasted-whole "SessionStart": [...] would replace it, silently ending
# event capture on that machine. The array takes both:
#
#     "SessionStart": [
#       { "hooks": [ { "type": "command",
#           "command": "CLAUDE_USAGE_EVENT_URL=\"http://localhost:8787/api/event\" '<CHECKOUT>/scripts/capture-hook-event.sh'" } ] },
#       { "hooks": [ { "type": "command",
#           "command": "<CHECKOUT>/scripts/ensure-serve.sh" } ] }
#     ]
#
# Idempotent by construction: if the port already answers, this is a ~10ms probe
# and nothing else. Nothing here ever STOPS the server — sessions ending is not
# a signal the dashboard should go away (the whole point is looking at it after
# the fact). Stop it with `kill $(cat <state>/ensure-serve.pid)` or keep using
# the launchd job on hosts that have one — on those hosts this script reduces
# to the probe, sees the port answering, and exits.
#
# ############################################################################
# # THE EXIT-CODE INVARIANT. THIS SCRIPT MUST ALWAYS EXIT 0.                 #
# ############################################################################
#
# Same contract as capture-hook-event.sh, for the same incident-shaped reason:
# hooks that exit non-zero surface as errors in every session on the machine,
# and a `SessionStart` hook's STDOUT IS INJECTED INTO THE MODEL'S CONTEXT — a
# stray "already running" line here becomes a sentence the model reads at the
# top of every conversation. So: trap-exit-0, and silence both streams before
# the body can print a byte. test/ensure-serve.test.ts holds both halves.
#
# Tunables (env, all optional):
#   CLAUDE_USAGE_PORT      port to probe and serve on          (default 8787)
#   CLAUDE_USAGE_INTERVAL  serve's re-ingest interval, minutes (default 5)
#   CLAUDE_USAGE_BUN       bun binary                          (default: PATH, then ~/.bun/bin/bun)
#   CLAUDE_USAGE_HOST      bind address                        (default: serve's own, 0.0.0.0 —
#                                                               set 127.0.0.1 to keep it off the LAN)

trap 'exit 0' EXIT
exec >/dev/null 2>&1

# This checkout, from this script's own location — the hook registration is an
# absolute path, so $0's directory is reliable in a way the cwd never is.
#
# Parameter expansion rather than `dirname`, and the `src/main.ts` check rather
# than trusting `cd`: with `dirname` off PATH the substitution came back empty,
# `cd "/.."` SUCCEEDED, and `|| exit 0` never fired — every session then spawned
# `bun run //src/main.ts`, which cannot start, leaving a pidfile pointing at a
# corpse. Silent, permanent, and invisible behind the exit-code invariant.
_dir="${BASH_SOURCE[0]%/*}"
[ "$_dir" = "${BASH_SOURCE[0]}" ] && _dir="."
REPO="$(cd "$_dir/.." && pwd)" || exit 0
# If this does not look like the checkout, we have guessed wrong; do nothing.
[ -f "$REPO/src/main.ts" ] || exit 0

PORT="${CLAUDE_USAGE_PORT:-8787}"

# What to probe. The bind address and the probe address must be the same place,
# or the script starts a server it then cannot see and does it again next
# session: CLAUDE_USAGE_HOST=::1 bound v6-only while the probe asked v4. A
# wildcard bind is reachable on loopback, so that case probes 127.0.0.1.
PROBE_HOST="${CLAUDE_USAGE_HOST:-127.0.0.1}"
case "$PROBE_HOST" in
  0.0.0.0 | "::" | "*") PROBE_HOST="127.0.0.1" ;;
esac
# curl needs a bracketed literal for IPv6; /dev/tcp takes it bare.
case "$PROBE_HOST" in
  *:*) URL_HOST="[$PROBE_HOST]" ;;
  *) URL_HOST="$PROBE_HOST" ;;
esac

# State + logs live OUTSIDE the repo (same reasoning as the Makefile's LOGDIR:
# a `git clean` or a moved checkout must not eat them): the platform's per-user
# log dir on macOS, XDG state dir elsewhere.
case "$(uname -s)" in
  Darwin) STATE="$HOME/Library/Logs/claude-usage" ;;
  *) STATE="${XDG_STATE_HOME:-$HOME/.local/state}/claude-usage" ;;
esac
mkdir -p "$STATE" || exit 0

# Fast path: something already answers on the port — the launchd job, a manual
# `make run`, or a previous invocation of this script. Done.
#
# The question is "is anything LISTENING", not "is it healthy": we are deciding
# whether to spawn a second server, and a second one would lose the bind anyway.
# So no `curl -f` — a dashboard mid-startup answering 500 is up, and treating it
# as down bought a doomed spawn and a pidfile pointing at the corpse. And curl
# is a fallback, not a requirement: slim Linux images ship without it, where the
# old `command -v curl || exit 0` made this hook a permanent silent no-op — the
# one failure mode the exit-code invariant guarantees nobody ever sees. bash's
# own /dev/tcp needs no binary at all.
#
# `--noproxy '*'`: curl has no implicit proxy bypass for loopback, so with
# http_proxy set (hooks inherit the user's shell env) the probe went to the
# proxy, and a proxy's own 502 for the dead port reads as exit 0 — "port is up",
# forever, on a machine where the dashboard never starts. `-f` used to mask that
# by accident. Ask the loopback address, always.
probe() {
  if command -v curl >/dev/null; then
    curl -s -m 2 --noproxy '*' -o /dev/null "http://$URL_HOST:$PORT/"
  else
    (exec 3<>"/dev/tcp/$PROBE_HOST/$PORT")
  fi
}
probe && exit 0

# A start from a moment ago may not have reached its bind yet. The pidfile
# covers that window; a dead pid means a stale file to drop.
#
# BEST-EFFORT, NOT A MUTEX — and the original claim here that it was one was
# built on a premise that does not hold: `serve` does NOT ingest for minutes
# before binding. `startServer` calls `Bun.serve` first and only then arms the
# ingest timer (src/server.ts), so the port is claimed within milliseconds of
# process start and the OS is the real mutual exclusion. A session that slips
# through this check spawns a bun that loses the bind, writes one line to the
# error log and exits. That is why what follows is deliberately simple.
#
# Measured, 8 concurrent sessions x 40 rounds: from a clean state, exactly one
# spawn every round. From a *stale* pidfile, several — the sessions read the
# dead pid at the same moment, then diverge across the ~10ms external forks it
# takes to replace it, and each concludes on its own that nothing is running.
# Three shapes were tried and measured (rename-and-verify 15/40 rounds
# over-spawning, atomic-replace 36/40, claim-read-back 31/40, plain 32/40);
# none of them is a compare-and-swap, which is what would actually be needed.
# So this stays the simple one. The redundant bun loses the bind and exits, the
# state a real machine is in when two sessions start together is the clean one,
# and that path is exact.
#
# `read`, not `cat`, only because it cannot fail for want of a binary. Note it
# returns non-zero on a final line with no newline while still assigning, hence
# testing $pid rather than read's status.
#
# `kill -0` alone asks only whether SOME process owns that number. The pidfile
# outlives a reboot, after which the pid is very likely recycled onto an
# unrelated daemon — quiet port plus an "alive" pid is a hook that never starts
# the dashboard again, silently, forever. So check what the process actually is
# where `ps` exists; where it does not, liveness is all there is to go on.
# Two shapes count as ours, because the pidfile holds two things over its life:
# the server once it is spawned, and — for the instant between the claim and the
# spawn — this script's own pid. Accepting only the server made a concurrent
# session read the claim, judge it foreign, break the lock and spawn a second
# server (2 spawns from 8 sessions, in the concurrency tests below).
alive() {
  kill -0 "$1" || return 1
  command -v ps >/dev/null || return 0
  case "$(ps -o command= -p "$1")" in
    *"$REPO/src/main.ts"* | *"${BASH_SOURCE[0]}"*) return 0 ;;
    *) return 1 ;;
  esac
}

PIDFILE="$STATE/ensure-serve.pid"
pid=""
read -r pid <"$PIDFILE"
[ -n "$pid" ] && [[ "$pid" =~ ^[0-9]+$ ]] && alive "$pid" && exit 0

# Drop a stale file, and ONLY a stale one. The `rm -f` this replaces ran
# unconditionally — including when the file merely did not exist yet — so a
# session could delete the claim another had just made and both would spawn.
# That was the clean-state explosion: 10 concurrent hooks x 25 rounds gave 80
# spawns where 25 were expected, and 0 deviations in 40 rounds after this.
[ -n "$pid" ] && rm -f "$PIDFILE"

# noclobber: sessions starting together race to create the file and the kernel
# picks one; the losers defer.
if ! (set -o noclobber; echo "$$" >"$PIDFILE"); then
  exit 0
fi

BUN="${CLAUDE_USAGE_BUN:-$(command -v bun || true)}"
[ -x "$BUN" ] || BUN="$HOME/.bun/bin/bun"
[ -x "$BUN" ] || { rm -f "$PIDFILE"; exit 0; }

args=(run "$REPO/src/main.ts" serve --port "$PORT" --interval "${CLAUDE_USAGE_INTERVAL:-5}")
# A config file is optional (single-machine setups have none); pass it iff present.
[ -f "$REPO/claude-usage.json" ] && args+=(--config "$REPO/claude-usage.json")
# Unset by default, so the bind address stays serve's own (0.0.0.0, the same one
# the launchd plist gets) rather than this path quietly disagreeing with it.
[ -n "${CLAUDE_USAGE_HOST:-}" ] && args+=(--host "$CLAUDE_USAGE_HOST")

# The server must outlive this hook process and the terminal the session runs
# in. `nohup` buys SIGHUP immunity but NOT its own process group — measured: the
# child comes up sharing the hook's pgid, so a supervisor that group-kills a
# timed-out hook takes the dashboard with it. `setsid` fixes that properly and
# exists on Linux; macOS has no such binary, where nohup remains the whole
# story. (setsid execs rather than forks when the caller is not already a
# process-group leader — which a `&` from a non-interactive script never is — so
# $! is still bun's pid.)
cd "$REPO" || { rm -f "$PIDFILE"; exit 0; }
if command -v setsid >/dev/null; then start=(setsid); else start=(nohup); fi
"${start[@]}" "$BUN" "${args[@]}" \
  >>"$STATE/ensure-serve.out.log" 2>>"$STATE/ensure-serve.err.log" </dev/null &
echo "$!" >"$PIDFILE"
