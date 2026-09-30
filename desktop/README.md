# Claude & Codex in your menu bar

For validation and the Mac/AI handoff, see [QA instructions](QA.md).

Shows **used weekly quota** for both subscriptions, with a click menu and a
larger panel for five-hour limits, reset countdowns and Claude's estimated pace.
`~42%` is an older measurement, `—` means unavailable or expired, and `0%`
is a measured zero. A successful HTTP poll does not make an old source fresh.
The dashboard remains the source of truth; no credentials are copied or read
by these clients. All connections are to `127.0.0.1`.

## Ubuntu: install without logging out

Keep your existing claude-usage dashboard running, then:

```sh
bash desktop/install.sh
```

Uses Ubuntu's system Python, GTK 3 and Ayatana AppIndicator (no pip packages).
If missing, the installer prints the `apt install` command. The indicator uses
the existing `/api/limits` endpoint, so you can try it before updating the
dashboard. Left-click for quick quota details and **Åpne forbrukspanelet**;
Escape or the close button hides the
panel; **Avslutt indikator** exits the app. **Åpne dashbordet** launches the
localhost dashboard in your default browser.

The installer places the app under `~/.local/share/claude-usage-panel/`, adds an
application launcher and enables login startup under `~/.config/autostart/`.
An already-running instance is focused; after upgrading, quit the indicator
and launch it again. A non-default dashboard port can be selected using
`CLAUDE_USAGE_PORT=8799 /usr/bin/python3 desktop/linux/usage_panel.py`.
To disable login startup, remove only `~/.config/autostart/claude-usage-panel.desktop`.

Native GNOME Shell menu with the cards **inside the indicator's click popup**:
`bash desktop/install.sh --gnome-extension`. Tested in an isolated GNOME 50.1
session; declared GNOME 45–50, but older versions still need runtime QA.
A newly installed Shell extension
normally needs a new desktop session before it can be enabled. Use this
instead of, not alongside, the standard indicator. The extension preferences
let you change the localhost port. It polls `/api/desktop` with fallback to
`/api/limits` on older dashboard versions.
After your next login, enable it with
`gnome-extensions enable usage-panel@claude-usage.local`, quit the ordinary
indicator and remove its autostart entry described above to avoid duplicates.
There is no need to log out while other work is running.

## macOS

Requires macOS 12+ and Xcode Command Line Tools (`xcode-select --install`).
Update and restart the dashboard so `/api/desktop` and `/desktop` are served,
then run `bash desktop/install.sh`. This builds a native AppKit status item
with a WebKit popover and installs it in `~/Applications/Claude Codex Usage.app`.
It is locally ad-hoc signed, not a notarized downloadable release.

Left-click opens the panel; right-click offers refresh, browser and quit.
Add the app in System Settings → General → Login Items for automatic startup.
A different port can be set with
`defaults write local.claude-usage.panel port -int 8799`; restart the app after.

## What the numbers mean

Quota bars use the provider colour below 50% used, orange from 50%, and red from
80%, matching the main claude-usage dashboard's warning/danger thresholds and
warning colours. This applies independently to each weekly
and five-hour window. Older readings keep their colour and remain marked as old;
missing or expired readings have no filled bar.

The panel polls every 30 seconds and times out after 8 seconds. Source snapshots
older than 15 minutes stay visible with `~`; expired windows disappear until a
new report arrives. Claude quota data comes from the dashboard's status-line
capture; Codex comes from local rollout snapshots. Run the relevant tool to
produce a fresh report. See [rate-limit setup](../docs/rate-limits.md).

Claude's projection is an **estimate at the recent pace**, not a promised limit.
Token throughput means total transcript tokens/hour over up to the last hour,
including cache and idle time. It is not generation tokens/second. Codex does
not yet have a comparable throughput metric in this panel. Stale source data
does not produce a pace estimate. No notification permission is requested.

## Verification

```sh
make test
python3 -B -m unittest discover -s desktop/linux -p 'test_*.py' -v
# Ubuntu GUI, isolated from your desktop; requires a running local dashboard:
dbus-run-session -- xvfb-run -a python3 -B desktop/linux/smoke_test.py
# macOS native compile + quota tests (also runs in macOS CI):
bash desktop/macos/build.sh
```

The GUI smoke test saves `/tmp/claude-usage-panel.png`. The browser-sized macOS
panel can also be inspected at `http://127.0.0.1:8787/desktop`.
