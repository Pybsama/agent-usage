# shellcheck shell=bash
#
# Load deploy/local.env — this deployment's real topology — into the
# environment. SOURCED, never executed:
#
#   . "$REPO/deploy/local-env.sh"
#   agent_usage_load_local_env "$REPO"
#
# WHY A SHARED FILE, for three callers and four variables. When the installer,
# the telemetry script and `make render-hand-plists` each loaded the file their
# own way, all three disagreed about the one rule deploy/local.env.example
# states in its header: a NON-EMPTY value already in the ENVIRONMENT wins over
# the file (an empty one does not -- a lookup that returned nothing must not
# blank the deployment's address). `set -a; . file` overwrites the
# environment, so "the environment wins" is something that has to be
# implemented, not assumed. A caller that passes these explicitly and has the
# file silently override them gets a wrong address that reports success, which
# is the whole failure class this file exists to close.
#
# WHAT ELSE IT DEFENDS. A local.env saved by an editor that writes CRLF gives
# `http://10.0.0.1<CR>:8787/api/heartbeat`: curl fails on it with a message that
# names neither the file nor the carriage return, and a plist rendered from it
# carries the CR into a file that is copied to another machine. The CR is
# stripped. Then the port is checked as a port (1 to 65535), and every other
# value against the characters an address or a node name can be made of and
# the documentation example values, so a value that cannot be one is refused
# HERE, naming the key and the file, rather than travelling into a URL.
#
# NOT DEFENDED, deliberately: the file is `.`-sourced, so it is shell, and
# `HOSTNAME=my host` runs `host` before this function ever sees a value. That is
# what the quoting note in local.env.example is for; catching it here would mean
# parsing the file instead of sourcing it, and every caller wants shell
# semantics (comments, `export`, a `$HOME` in a path) more than it wants that.

# The four keys this deployment's topology is made of. The loader owns exactly
# these; anything else in local.env is sourced and left alone.
AGENT_USAGE_LOCAL_ENV_KEYS="CLAUDE_USAGE_DASHBOARD_IP CLAUDE_USAGE_DASHBOARD_HOSTNAME CLAUDE_USAGE_OTEL_HOST_NAME CLAUDE_USAGE_DASHBOARD_PORT"

# THE SEVEN EXAMPLE SPELLINGS the docs and comments use for this deployment's
# addresses and node names. They are shaped like the real thing -- that is what
# makes them dangerous, and it is why the character check below cannot see
# them. Copying one out of a doc would render a plist aimed at whatever answers
# at that address and report success. Refused here, where the value is read:
# case ignored, alone or as a run of `.` labels within one `:` part of the value
# (`example-mini.tailnet0000.ts.net`, `100.64.0.10:8787`). Kept in step with
# test/local-env.test.ts's EXAMPLE_VALUES list.
AGENT_USAGE_EXAMPLE_VALUES="100.64.0.10 100.64.0.11 192.168.0.10 tailnet0000 example-mini example-laptop example-laptop-otel"

# agent_usage_load_local_env <repo-root>
# Returns 1 (and explains, on stderr) if a value cannot be an address or a node
# name, is a documentation example value, or is a port outside 1 to 65535. A
# MISSING file and a missing value are both fine here: what is required
# differs per caller, and each says so itself.
# ONE cleanup site instead of three. Three `return`s each calling it was three
# chances to forget, and the third was forgotten: a refusal left four
# `_agent_usage_env_*` globals behind.
#
# It is NOT reached on every path, and the comment that said so was wrong. The
# two SCRIPT callers run under `set -e`, where `_agent_usage_load_local_env` returning
# 1 exits the shell inside the call -- before `local rc=$?`, before the cleanup
# and before the `return`. On the refusal path in those callers the shell is
# ending anyway. They matter to a caller that GUARDS the call -- which the
# Makefile recipe already is (`|| exit 1`, and make's shell has no `-e`), and
# which is the shape a second-source attempt would take.
agent_usage_load_local_env() {
  local k
  # What the caller had before this call, so a REFUSAL can put it back: the
  # VALUE, and whether the key was set at all. Without that the rejected value
  # stays in the shell and wins as `pre` on the next call, so
  # `agent_usage_load_local_env "$A" || agent_usage_load_local_env "$B"` could never reach
  # B's values -- the one use this exists for.
  #
  # THE EXPORT ATTRIBUTE IS NOT RESTORED, deliberately. A key the loader
  # accepted before a later one refused stays exported, carrying the caller's
  # OWN (restored) value. The attempt to undo that was removed rather than
  # repaired: reading the attribute means parsing `export -p`, which missed
  # `declare -ix` and every other attribute combination (measured), and whose
  # `| grep -q` can report a false negative under the `set -o pipefail` both
  # script callers use. Its failure mode -- stripping an export the caller
  # owns, so a child that needed the value does not get it -- is worse than the
  # leak it prevents, which adds an attribute to a key whose value is right.
  # Both script callers are `set -e`, where a refusal ends the process anyway.
  for k in $AGENT_USAGE_LOCAL_ENV_KEYS; do
    eval "_agent_usage_was_$k=\"\${$k-}\""
    eval "_agent_usage_had_$k=\"\${$k+set}\""
  done
  _agent_usage_load_local_env "$@"
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    for k in $AGENT_USAGE_LOCAL_ENV_KEYS; do
      if eval "[ -n \"\$_agent_usage_had_$k\" ]"; then
        eval "$k=\"\$_agent_usage_was_$k\""
      else
        unset "$k"
      fi
    done
  fi
  for k in $AGENT_USAGE_LOCAL_ENV_KEYS; do unset "_agent_usage_was_$k" "_agent_usage_had_$k"; done
  _agent_usage_forget_env
  return $rc
}

_agent_usage_load_local_env() {
  local repo="${1:?agent_usage_load_local_env needs the repo root}"
  local f="$repo/deploy/local.env"
  local k pre v lv bad

  # The environment's values, captured BEFORE the file can overwrite them --
  # and CLEANED at capture, not later. Deciding "is there a value here?" on the
  # RAW string is how a CR-only environment variable came to beat a perfectly
  # good file value: `$'\r'` is non-empty, so it won, and then stripped to "".
  # The rule is "a NON-EMPTY value wins", and whether a value is empty is a
  # question about the cleaned one.
  for k in $AGENT_USAGE_LOCAL_ENV_KEYS; do
    eval "v=\"\${$k:-}\""
    eval "_agent_usage_env_$k=\"\${v//$'\r'/}\""
  done

  # NO `set -a` around this. The four keys below are exported explicitly, one by
  # one, which is what "the loader owns exactly these" has to mean: `set -a`
  # exported every variable the file happened to set, and it also made the
  # explicit export dead code -- a line that looks load-bearing, is not, and
  # survives being deleted.
  if [ -f "$f" ]; then
    # shellcheck disable=SC1090  # runtime path, gitignored, per-deployment
    . "$f"
  fi

  for k in $AGENT_USAGE_LOCAL_ENV_KEYS; do
    eval "pre=\"\$_agent_usage_env_$k\""
    if [ -n "$pre" ]; then
      eval "$k=\"\$pre\""
    fi
    eval "v=\"\${$k:-}\""
    v="${v//$'\r'/}"   # the FILE arm; the env arm was cleaned at capture
    # The port is a port: 1 to 65535, digits only, no leading zero. It takes
    # this rule alone -- the address rule's "letters, . _ :" are not a port.
    if [ "$k" = CLAUDE_USAGE_DASHBOARD_PORT ]; then
      case "$v" in
        ""|[1-9]|[1-9][0-9]|[1-9][0-9][0-9]|[1-9][0-9][0-9][0-9]) ;;
        [1-5][0-9][0-9][0-9][0-9]|6[0-4][0-9][0-9][0-9]|65[0-4][0-9][0-9]|655[0-2][0-9]|6553[0-5]) ;;
        *)
          echo "ERROR: $k is [$v], which is not a port: 1 to 65535, digits only." >&2
          echo "  Set in: $f (or in the environment: a NON-EMPTY value there wins)." >&2
          return 1
          ;;
      esac
    else
      case "$v" in
        "") ;;
        *[!A-Za-z0-9._:-]*)
          echo "ERROR: $k is not a usable address or node name: [$v]" >&2
          echo "  Set in: $f (or in the environment: a NON-EMPTY value there wins)." >&2
          echo "  Allowed: letters, digits and . _ : -  — no spaces, no scheme, no quotes." >&2
          return 1
          ;;
      esac
      # `:` becomes `.:.`, so a `.` run never spans a `:` -- the IPv6 groups
      # 100:64:0:10 are not the octets 100.64.0.10, but 100.64.0.10:8787 is.
      lv=$(printf '%s' "$v" | tr '[:upper:]' '[:lower:]')
      lv="${lv//:/.:.}"
      for bad in $AGENT_USAGE_EXAMPLE_VALUES; do
        case ".$lv." in *".$bad."*) ;; *) continue ;; esac
        echo "ERROR: $k is [$v], which is a DOCUMENTATION EXAMPLE VALUE, not an address." >&2
        echo "  It matches the example [$bad] (case ignored, as a whole label run)." >&2
        echo "  Set in: $f (or in the environment: a NON-EMPTY value there wins)." >&2
        echo "  The docs use seven example addresses and node names; this is one of" >&2
        echo "  them. Using one aims this host at whatever machine answers there —" >&2
        echo "  silently. Put the real value in $f." >&2
        return 1
      done
    fi
    # THE WRITE-BACK IS UNCONDITIONAL. Gating it on `[ -n "$v" ]` (which this
    # file did for one commit) leaves the RAW value in place whenever the
    # cleaned one is empty -- and `CLAUDE_USAGE_DASHBOARD_IP=` in a CRLF file is
    # exactly that: `v` strips to "", the write-back is skipped, and the
    # variable keeps the carriage return. Non-empty, so every caller's
    # emptiness guard passes it, and the telemetry script writes
    # "http://<CR>:4318" into ~/.claude/settings.json. Only the EXPORT is
    # gated: exporting the other keys as empty strings would turn an absence a
    # caller could test for into a present-but-blank.
    eval "$k=\"\$v\""
    if [ -n "$v" ]; then
      export "${k?}"
    fi
  done
}

# The capture temporaries, dropped on every exit path. They were unset only on
# the success path, so a refusal left four globals in the caller's shell.
_agent_usage_forget_env() {
  local k
  for k in $AGENT_USAGE_LOCAL_ENV_KEYS; do unset "_agent_usage_env_$k"; done
}
