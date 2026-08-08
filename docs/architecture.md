# Layout: every file and what it is for

> Part of the [claude-usage docs](../README.md#documentation).


| File | Purpose |
|---|---|
| `src/pricing.ts` | Model pricing table + cost math (**edit prices here**) |
| `src/project.ts` | `cwd` → canonical project-root normalization |
| `src/group.ts` | Folder/repo/name grouping for the dashboard Projects tree |
| `src/parse.ts` | One JSONL line → a `UsageRow` (or null) |
| `src/scan.ts` | Recursive incremental scanner + dedup |
| `src/pipeline-markers.ts` | The shipping-pipeline **marker contract**: the gate phrases and command shapes (versioned constants, one place), plus the two extractors behind `pipeline_event` / `review_run`. The other end of the contract is claude-skills' `global/CLAUDE.md` — see [ingest](./ingest.md#shipping-pipeline-markers-pipeline_event--review_run) |
| `src/pipeline-ledger.ts` | The shipping-pipeline **ledger**: what the marker events MEAN together — the calibrated gate-association rule (window + direction weight, with the measurements, as an exact per-kind assignment), merge deduplication by Bash BLOCK and then by `(repo, PR)`, the subject-matched git confirmation, the review join, the campaign cards, the compliance counts and the markdown report. Pure: rows in, ledger out. The two rules SQL can express are views in `store.ts` (`pipeline_merge_event`, `pipeline_gate_event`) — see [ingest](./ingest.md#the-ledger-pipeline_merge_event--pipeline_gate_event--merge_confirm) |
| `src/merge-confirm.ts` | Confirms a composed squash message against the repo's own `git log` — the one part of the ledger that shells out, and the only writer of `merge_confirm`. Owns its rate limit and single-flight guard so a page load can trigger it without blocking a request; resolves repo keys through `config.repoPaths`; **never** runs `git fetch` |
| `src/aggregate.ts` | Day / project / grand-total / unknown-model views |
| `src/store.ts` | SQLite per-message store + cursor persistence + query helpers |
| `src/format.ts` | Token/cost formatting, date buckets, chart scaling (shared, tested) |
| `src/ratelimits.ts` | Parse/read realtime 5h/weekly usage-limit snapshots |
| `src/pace.ts` | Burn rate vs. allowance for a limit window ("will it last?") |
| `src/server.ts` | `Bun.serve` dashboard **wiring**: `StartServerOptions` → the live layer's long-lived objects, the ingest/reaper timers, the inline HTML shell. Re-exports the four modules below, so `main.ts` and the tests import from one place |
| `src/http.ts` | The HTTP primitives every route is built from: the JSON envelope, the bounded-ingress preamble (`Content-Length` first, bounded drain on refusal), the query-param clamp |
| `src/limits.ts` | Rate-limit + calibration arithmetic: the 5h/weekly windows, the estimated Fable gauge, the `?window=` vocabulary the recent/series/concurrency routes share |
| `src/transcripts.ts` | Every on-demand read of a `.jsonl` file: source-key resolution, budgeted streaming, the prompt/tool/effort/agent collectors |
| `src/routes.ts` | The route **table** (path → method → handler) and `ServerContext`, the written-down list of what a route may reach |
| `src/webclient.ts` | Browser client (bundled to `/app.js` by Bun); SVG charts. Boots through `mount()`, called by a `#app` guard at the bottom of the file — so importing it in a test paints nothing and installs no timer |
| `src/pref.ts` | Every `localStorage` read/write, behind a try/catch — a blocked origin loses the preference, not the page. Both directions: an unguarded READ at module scope blanked the client outright, and an unguarded WRITE inside a click handler abandoned the repaint after it (safe to swallow only because every caller sets its in-memory state first) |
| `src/liveview.ts` | LIVE panel rendering (rows, the subagent tree, the click contract, the 10 s swap) — split out of `webclient.ts` so it can be DOM-tested; imports nothing from it. Render-only again since live-row v3 PR 4: the narration log — the one part of this module that issued **its own `fetch`** (to the now-deleted `/api/session-prose`) and cached rows in module state — is gone with the route, because the sentence is on every row and the log had nothing left to add. What module state remains is UI state that must survive the 10 s swap: the fold/tree/expansion sets and the narration preference |
| `src/pipelineview.ts` | The **Pipeline page** (`#/pipeline`): the compliance tiles, the merges table and the campaign cards over `GET /api/pipeline`. Split out of `webclient.ts` on the same terms as `liveview.ts` — imports nothing from it, so it can be DOM-tested. It owns the page's window (a refetch, in days) and its host/repo/mode filters (client-side); percentages are display-gated behind the payload's `precisionBarMet`, and the silently-unreviewed alarm is a count that is never gated |
| `src/config.ts` | Sync config parse + root resolution + rsync argv (cross-machine collection) |
| `src/main.ts` | `ingest` / `report` / `serve` / `sync` CLI. `report --pipeline --since <date>` replaces the usage report with the shipping-pipeline ledger (and refreshes `merge_confirm` first — the one `report` that WRITES, announced on stderr and skippable with `--no-refresh`) |
| `src/heartbeat.ts` | LIVE layer: heartbeat + attention-stamp validation, the bounded in-memory session store, host-alias resolution |
| `src/livestate.ts` | LIVE layer: the pure working / idle / needs-attention state machine |
| `src/notify.ts` | LIVE layer: optional fire-and-forget forwarding of the two attention-worthy events (`notifyCommand`) |
| `src/reaper.ts` | LIVE layer: the host-local **pid reaper** — session registry, pid/start-time/boot-generation judging, the >50% safety valve, and the in-process sweep `serve` runs |
| `src/agent-prose.ts` | LIVE layer: what each live **subagent** last said — the one narration on the panel that cannot be a query, because `message_text` holds main-loop prose only. Owns the bounded tail read off each agent's own `agent-*.jsonl` (`tailScan`, 32 KB then 128 KB then 512 KB, each rung walked only on a miss that did not already see the whole file), an mtime+size cache that remembers genuine misses but never failed reads, and a 32-agent cap shed most-recently-active-first so a poll's cost **and result** are stable. **Served since live-row v3 PR 4**, which is where `/api/live`'s "no disk I/O" invariant deliberately ends — see [live sessions](./live-sessions.md#what-an-agent-last-said) |
| `scripts/backfill-search.ts` | One-shot backfill of `message_text` + its FTS index from the transcript trees. Walks in ascending mtime and **never touches `cursors`** — see [Searchable transcript text](./ingest.md#searchable-transcript-text-message_text--fts5) |
| `scripts/backfill-pipeline.ts` | One-shot backfill of `pipeline_event` + `review_run` from the transcript trees. Shares the walk, the argv rules and the cursor guard with the search backfill, with one inversion — it **includes** subagent transcripts, which is where every `review_run` row lives — see [Shipping-pipeline markers](./ingest.md#shipping-pipeline-markers-pipeline_event--review_run) |
| `scripts/capture-ratelimits.sh` | Status-line hook: write a rate-limit snapshot per refresh |
| `scripts/capture-session-heartbeat.sh` | Status-line hook: POST this session's live heartbeat to `/api/heartbeat` |
| `scripts/capture-needs-attention.sh` | **Notification** hook: POST a stamp saying this session is waiting for a human, to `/api/attention` |
| `scripts/capture-hook-event.sh` | **Ten hook events** (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop`, `SubagentStop`, `SessionEnd`, `PreCompact`, `PostCompact`): POST a ~350-byte told-state event to `/api/event`, including the row's tool tail (one capped scalar out of `tool_input` — never the object), and write/refresh this session's entry in the host-local registry at `~/.local/state/claude-usage/sessions/<sessionId>` (deleted on `SessionEnd`). Always exits 0 — a non-zero `PreToolUse` hook blocks the user's tool call |
| `scripts/live-attach.sh` | **Attach server**: one `ttyd` on the tailnet IP serving `zmx attach <name>` via `?arg=`, which is what the live panel's per-row **attach** link opens. Basic auth from `TTYD_CREDENTIAL` (`user:pass`) is **required** — it serves a writable shell that will attach to any session named in the URL, so with no credential it **refuses to start** (exit 1); `TTYD_ALLOW_NOAUTH=1` is the explicit, typed opt-out |
| `scripts/reap-sessions.sh` | **Pid reaper** (every 60 s under launchd on a push-only host): read the session registry, ask the OS which claude pids are still alive, POST `gone` for the dead and a pass report to `/api/reaper`. The dashboard host runs the same sweep in-process |
| `deploy/install-capture-scripts.sh` | Host-agnostic installer for the status-line captures; **prints** the Notification hook snippet (run it on every machine) |
| `deploy/*.plist` | launchd templates for the sync + serve + push jobs, and the **reaper** job for a push-only host |

