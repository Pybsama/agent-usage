# Desktop QA and Mac handoff

## Status before asking someone to test on a Mac

Ubuntu's AppIndicator is running against the real local dashboard without a
logout. Independent code review passed after fixing invalid quota dates and
recovery from interrupted HTTP responses. The GTK smoke test verifies both
provider labels, real HTTP data, closing and reopening through the tray menu,
the dashboard button's URL, and a screenshot of the actual GTK window.
Python regression tests cover missing/expired/zero/stale data and interrupted
chunked HTTP followed by a successful retry.

The web popover has been checked in Chrome at 420 px width: both provider cards,
Norwegian characters, no horizontal overflow, refresh, and opening the correct
localhost dashboard. Its synthetic state matrix passed `fresh`, `stale`,
`missing`, `expired`, `zero`, `high`, `offline` and recovery back to `fresh`,
including stale-pace suppression. Light and dark screenshots were inspected.
The native **macOS app has not been compiled or run here**.
The build step and quota self-tests are in macOS CI, but GitHub refused to start
either job because the repository owner's payment/spending limit needs fixing:
[blocked CI run](https://github.com/RuneLind/claude-usage/actions/runs/35696439893).
The PR is ready for review and Mac testing. This is not a passing build;
Mac QA and the required checks must pass before merge.

Full-suite comparison using Bun 1.3.14 on this Ubuntu host:

| Tree | Result |
|---|---|
| Unchanged base `4230224` | 4,414 passed, 1 skipped, 109 failed |
| Initial desktop commit `45a7e83` | 4,422 passed, 1 skipped, 109 failed |

The same 108 failures occurred in both runs; each also had a different existing
`reap-sessions.sh` timing/platform failure. The desktop and new HTTP tests
passed. The repo documents that its complete suite requires macOS. These Linux
runs do **not** waive the normal macOS test gate. Later focused checks and the
final commit are reported in the PR.

The native GNOME popup passed an isolated GNOME Shell 50.1 runtime test:
actual cards and screenshot, display bounds at 1280 × 720, fresh/stale/missing/
expired/zero/high/offline states, recovery, and disable/re-enable cleanup.
Both the older live `/api/limits` fallback and synthetic `/api/desktop` were
exercised. Informational cards now inherit the menu foreground instead of the
theme's disabled-action colour. GNOME 45–49 still need runtime QA.
The extension is not enabled in Isa's existing desktop session; the ordinary
AppIndicator stays running until a convenient login. Do not enable both together.

Reproduce from this worktree with a running synthetic server:

```sh
bun scripts/desktop-qa.ts  # separate terminal; no real data
DESKTOP_QA_PORT=8799 bash desktop/gnome/smoke-test.sh
```

Requires GNOME Shell with headless automation support, `gnome-extensions`,
`dbus-run-session` and `timeout`. The runner creates separate D-Bus, XDG settings,
data and runtime directories, times out after 30 seconds (forced termination
after another 5 seconds if needed), and never restarts
the user's compositor. Screenshot: `/tmp/claude-usage-gnome.png`.
Omit `DESKTOP_QA_PORT` for a read-only smoke test against the running local
dashboard. With a test port, the harness only changes the synthetic scenarios;
it refuses production port 8787. The sandbox desktop logs incidental Clutter
allocation/portal-service warnings; no extension JavaScript exception occurred.
Earlier attempts using the stock performance runner intermittently timed out
during desktop startup; the dedicated bounded runner avoids that startup gate.

## Quota-bar colour follow-up

The GNOME, GTK and web bars use the main dashboard's thresholds: orange at 50%
used and red at 80%. Boundary tests cover just below and exactly at each
threshold, including 84% as red, and guard against drift from `limitspanel.ts`.
GNOME QA checks computed colours and captures `/tmp/claude-usage-gnome-colors.png`.
GTK can additionally check actual rendered pixels with the synthetic server:

```sh
CLAUDE_USAGE_PORT=8799 USAGE_COLOR_QA=1 dbus-run-session -- xvfb-run -a python3 -B desktop/linux/smoke_test.py
```

Both native Linux screenshots were visually inspected. Browser QA checked light
and dark mode at 420 px, all four bar colours and restoration of the normal Codex
colour after refresh. Eight desktop tests and five Python tests passed, as did
the TypeScript check and independent review. Native Mac rendering still needs
the Mac checks below; the browser test is not a substitute.

## Instructions for the Mac tester and their AI assistant

Read the repository's `CLAUDE.md`, applicable `.claude/rules` and any `AGENTS.md`
in **your checkout**, then this page. Follow normal coordination rules. Keep any
existing dirty worktree and the user's running dashboard intact. Use a clean
worktree for PR #211, record the exact commit SHA, and do not test a stale binary.
Do not claim macOS support is verified merely because the browser preview works.

### 1. Checkout, type-check, compile

From a clean checkout of the repository:

```sh
git fetch origin feat/desktop-panel
git worktree add ../claude-usage-desktop-qa --detach origin/feat/desktop-panel
cd ../claude-usage-desktop-qa
git rev-parse HEAD
bun --version                   # use the CI-pinned Bun 1.3.14
bun install --frozen-lockfile
make test
make lint
bash desktop/macos/build.sh
```

Xcode Command Line Tools must be available (`xcrun --find swiftc`). If absent,
the Mac owner can run `xcode-select --install`. Fix and report actual compiler
errors; do not weaken the deployment target, tests or CI just to obtain green.
The build command compiles Swift, runs quota self-tests, validates Info.plist,
and creates an ad-hoc signed bundle at
`desktop/macos/build/Claude Codex Usage.app`. No account credentials are needed.

### 2. Start isolated, synthetic data

Keep production port 8787 and the real database untouched:

```sh
bun scripts/desktop-qa.ts
```

This binds **127.0.0.1:8799**, generates test quotas, and does not read transcripts
or credentials. In another terminal, from the same worktree:

```sh
open "desktop/macos/build/Claude Codex Usage.app" --args -port 8799
```

Quit any previous copy of this menu app before testing. `-port 8799` applies to
this launch only; it does not change saved preferences. Do not run two copies.
The fixture's dashboard link intentionally opens a short QA confirmation page.

### 3. Check the complete Mac interaction

- The menu bar shows `Claude 42% · Codex 18%`. It has no Dock icon.
- Left-click opens a readable popover anchored to the item. Click outside to
  dismiss; reopen. Check light/dark mode and Retina scaling for clipping.
- Weekly bars show 42% / 18%; five-hour bars show 11% / 7%. Reset countdowns
  are positive, and estimates are explicitly labeled as estimates.
- The browser link opens the fixture's root page in the **default browser**,
  not inside the popover. Refresh works. Right-click offers browser, refresh,
  and quit. Quit removes the status item and stops polling.
- Repeat open/dismiss and right-click after a refresh to catch retained-menu
  or stale-view problems. Capture a screenshot of the actual menu bar/popover.

### 4. Exercise unknown, stale, zero, high and offline states

While the fixture server runs, select a state and click **Oppdater** (or wait
up to 30 seconds for the menu bar). For example:

```sh
curl --fail -X POST http://127.0.0.1:8799/qa/scenario --data stale
```

| Scenario | Expected |
|---|---|
| `fresh` | 42% / 18% weekly; fresh data and Claude pace |
| `stale` | `~42%` / `~18%`; older-measurement notice; no pace estimate |
| `missing` | `—` for all windows; clear waiting state, never invented zero |
| `expired` | `—` for expired windows, even with a previously visible value |
| `zero` | real `0%`, not `—` |
| `high` | 95%, warning-colored progress bars |
| `offline` | retained figures marked old; explicit disconnect; no busy loop |

After `offline`, select `fresh`: both menu label and popover recover. Also quit
the app, stop the fixture server, start the app **while the server is down**,
then restart the server. After polling recovers, opening the popover must show
data rather than a permanent static error page. This is a regression case from
review and needs actual AppKit/WebKit verification.

### 5. Real-data test only after synthetic QA passes

Use the already-installed dashboard only if it serves `/api/desktop` and
`/desktop`. If not, follow the repo's reviewed deployment/restart process; do
not point an experimental server at `data/usage.db` or copy user credentials.
Build/install using `bash desktop/install.sh`, quit the fixture app and launch
the installed app normally on port 8787. Compare percentages and reset times
with the browser dashboard and confirm the real localhost link works.

### 6. Return evidence, not just “works”

Report commit SHA, macOS version/architecture, Bun and Swift versions, exact
commands/results, screenshots, and PASS/FAIL for every check above. Separate
pre-existing failures from regressions with evidence. Do not merge while
Mac compile, native UI/recovery, or required checks remain unverified. Remove
only your own fixture process/app when finished; leave the user's dashboard
and data alone. Record remaining issues in the PR so another AI can continue.
