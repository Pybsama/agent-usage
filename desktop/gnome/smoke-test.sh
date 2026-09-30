#!/usr/bin/env bash
# A separate compositor, D-Bus, settings and runtime: never restarts your shell.
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ -n ${DESKTOP_QA_PORT:-} ]]; then
  if [[ ! $DESKTOP_QA_PORT =~ ^[1-9][0-9]{3,4}$ ]] || (( DESKTOP_QA_PORT < 1024 || DESKTOP_QA_PORT > 65535 || DESKTOP_QA_PORT == 8787 )); then
    printf 'QA requires a spare synthetic-server port, never 8787\n' >&2
    exit 1
  fi
fi
qa_dir=$(mktemp -d "${TMPDIR:-/tmp}/usage-gnome-qa.XXXXXX")
trap 'rm -rf -- "$qa_dir"' EXIT
mkdir -p "$qa_dir"/{runtime,data,config,cache}
chmod 700 "$qa_dir/runtime"
# Variables in the inner script intentionally expand inside the isolated session.
# shellcheck disable=SC2016
XDG_RUNTIME_DIR="$qa_dir/runtime" XDG_DATA_HOME="$qa_dir/data" \
  XDG_CONFIG_HOME="$qa_dir/config" XDG_CACHE_HOME="$qa_dir/cache" \
  GSETTINGS_BACKEND=keyfile timeout --kill-after=5s 30s \
  dbus-run-session -- bash -euo pipefail -c '
gnome-extensions pack --force --extra-source=model.js --out-dir "$XDG_CACHE_HOME" desktop/gnome
gnome-extensions install "$XDG_CACHE_HOME/usage-panel@claude-usage.local.shell-extension.zip"
if [[ -n ${DESKTOP_QA_PORT:-} ]]; then
  gsettings --schemadir "$XDG_DATA_HOME/gnome-shell/extensions/usage-panel@claude-usage.local/schemas" \
    set org.gnome.shell.extensions.claude-usage port "$DESKTOP_QA_PORT"
fi
gsettings set org.gnome.shell enabled-extensions "[\"usage-panel@claude-usage.local\"]"
gsettings set org.gnome.desktop.interface enable-animations false
gnome-shell --headless --virtual-monitor 1280x720 \
  --wayland-display usage-qa --automation-script desktop/gnome/qa.js
'
