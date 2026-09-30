#!/usr/bin/env bash
# Install only the desktop client. The existing dashboard is managed separately.
set -euo pipefail
desktop_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
case "$(uname -s)" in
  Linux)
    if [[ "${1:-}" != "--gnome-extension" ]]; then
      /usr/bin/python3 -c 'import gi; gi.require_version("Gtk", "3.0"); gi.require_version("AyatanaAppIndicator3", "0.1")' || {
        echo 'Install system packages: sudo apt install python3-gi gir1.2-gtk-3.0 gir1.2-ayatanaappindicator3-0.1' >&2
        exit 1
      }
      app_dir="${XDG_DATA_HOME:-$HOME/.local/share}/claude-usage-panel"
      case "$app_dir" in
        *'"'*|*$'\\'*|*'$'*|*'`'*|*'%'*|*$'\n'*|*$'\r'*)
          echo 'XDG_DATA_HOME contains characters unsupported by the desktop launcher. Use a plain path.' >&2
          exit 1 ;;
      esac
      applications_dir="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
      autostart_dir="${XDG_CONFIG_HOME:-$HOME/.config}/autostart"
      mkdir -p "$app_dir" "$applications_dir" "$autostart_dir"
      install -m 644 "$desktop_dir/linux/usage_panel.py" "$app_dir/usage_panel.py"
      install -m 644 "$desktop_dir/linux/usage-symbolic.svg" "$app_dir/usage-symbolic.svg"
      # Quoted Exec handles spaces; escape sed's replacement metacharacters.
      sed_path="${app_dir//&/\\&}"
      sed_path="${sed_path//|/\\|}"
      sed -e "s|__APP_DIR__|$sed_path|g" -e 's|__ARGS__||' "$desktop_dir/linux/claude-usage-panel.desktop" > "$applications_dir/claude-usage-panel.desktop"
      sed -e "s|__APP_DIR__|$sed_path|g" -e 's|__ARGS__|--background|' "$desktop_dir/linux/claude-usage-panel.desktop" > "$autostart_dir/claude-usage-panel.desktop"
      if [[ "${1:-}" == "--no-launch" ]]; then
        echo 'Installed Ubuntu indicator and login startup.'
        exit 0
      fi
      echo 'Installed Ubuntu indicator and login startup. Launching the panel; no logout needed.'
      /usr/bin/python3 -B "$app_dir/usage_panel.py" &
      exit 0
    fi
    command -v gnome-extensions >/dev/null || { echo 'GNOME Shell is required.' >&2; exit 1; }
    command -v glib-compile-schemas >/dev/null
    extension_dir="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/usage-panel@claude-usage.local"
    mkdir -p "$extension_dir/schemas"
    for file in extension.js metadata.json model.js prefs.js stylesheet.css; do
      install -m 644 "$desktop_dir/gnome/$file" "$extension_dir/$file"
    done
    install -m 644 "$desktop_dir/gnome/schemas/org.gnome.shell.extensions.claude-usage.gschema.xml" "$extension_dir/schemas/"
    glib-compile-schemas --strict "$extension_dir/schemas"
    if gnome-extensions enable usage-panel@claude-usage.local; then
      echo 'Enabled Claude & Codex Usage. If upgrading, log out and back in to load the new code.'
    else
      echo 'Installed. Log out and back in, then run: gnome-extensions enable usage-panel@claude-usage.local'
    fi
    ;;
  Darwin)
    bash "$desktop_dir/macos/build.sh"
    app_dir="$HOME/Applications/Claude Codex Usage.app"
    mkdir -p "$app_dir/Contents/MacOS"
    install -m 755 "$desktop_dir/macos/build/UsagePanel" "$app_dir/Contents/MacOS/UsagePanel"
    install -m 644 "$desktop_dir/macos/Info.plist" "$app_dir/Contents/Info.plist"
    codesign --force --sign - "$app_dir"
    open "$app_dir"
    echo 'Installed. Add Claude Codex Usage to System Settings → General → Login Items to start at login.'
    ;;
  *) echo 'Supported desktops: Ubuntu/GNOME and macOS.' >&2; exit 1 ;;
esac
