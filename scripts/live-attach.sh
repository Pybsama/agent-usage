#!/bin/zsh
# Live attach: one ttyd serving `zmx attach <name>` via ?arg= on the tailnet.
# This is what the dashboard's per-row attach link opens (config.liveAttach).
# Plan: mimir/plans/claude-usage-live-attach-tier1.mdx
set -euo pipefail

TS_BIN=/Applications/Tailscale.app/Contents/MacOS/Tailscale
# FIRST LINE ONLY. `tailscale ip -4` prints one address per line and a machine on
# both a tailnet and a Mullvad exit (or with a second interface) prints several;
# unquoted word-splitting then turned "$IP" into two words and `-i` silently took
# the wrong one — or, with the newline preserved, ttyd refused to bind at all.
IP=$($TS_BIN ip -4 2>/dev/null || tailscale ip -4)
IP=${IP%%$'\n'*}
[ -n "$IP" ] || { echo "live-attach: no tailscale IPv4 address — is tailscale up?" >&2; exit 1; }
PORT=7681
SCHEME=http  # ttyd is served plain here; the tailnet, not TLS, is the transport boundary.

# BASIC AUTH, FROM THE ENVIRONMENT so no credential lives in this file — and
# REQUIRED, which is the part that changed. This process serves a WRITABLE shell
# (`-W`) that will `zmx attach` to any name it is handed, and `-a` lets the URL
# choose that name. On a tailnet that is every device you have ever added, plus
# anything sharing a node. "Warn and serve anyway" put the loudest possible
# footgun behind the quietest possible signal: a line on stderr that scrolls off.
#
# So: no credential, no server. The opt-out is explicit and has to be typed,
# which is the whole difference — TTYD_ALLOW_NOAUTH=1 for the case where you
# genuinely want an open one (a single-node tailnet, a demo, a debug run).
AUTH=()
if [ -n "${TTYD_CREDENTIAL:-}" ]; then
  AUTH=(-c "$TTYD_CREDENTIAL")
elif [ "${TTYD_ALLOW_NOAUTH:-}" = "1" ]; then
  echo "live-attach: TTYD_ALLOW_NOAUTH=1 — serving a WRITABLE shell with NO auth on $IP:$PORT" >&2
else
  cat >&2 <<EOF
live-attach: refusing to start — TTYD_CREDENTIAL is unset.

  This serves a writable shell (ttyd -W) that attaches to any zmx session named
  in the URL, bound to $IP. Without a credential anything on the tailnet has it.

  Set one:            TTYD_CREDENTIAL='user:pass' $0
  Or opt out loudly:  TTYD_ALLOW_NOAUTH=1 $0
EOF
  exit 1
fi

# The URLs the dashboard's rows will point at, printed from the SAME scheme, IP
# and port the exec below binds — one set of values, so this list cannot drift
# into advertising a server that is not what got started.
echo "Attach URLs (config.liveAttach base: $SCHEME://$IP:$PORT):"
zmx list --short | while read -r name; do
  echo "  $SCHEME://$IP:$PORT/?arg=$name"
done

# -W: writable; -a: allow ?arg= to append the session name; bind tailnet IP only.
# ZMX_SESSION must be stripped: if this launcher itself runs inside a zmx
# session (supacode pane), the spawned `zmx attach` sees it, treats the attach
# as nested and exits 0 instantly — the browser just shows "Press ⏎ to Reconnect".
exec env -u ZMX_SESSION ttyd -W -a "${AUTH[@]}" -i "$IP" -p "$PORT" zmx attach
