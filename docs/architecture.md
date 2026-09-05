# Layout: every file and what it is for

> Part of the [claude-usage docs](../README.md#documentation).


| File | Purpose |
|---|---|
| `src/pricing.ts` | Model pricing table + cost math (**edit prices here**) |
| `src/project.ts` | `cwd` → canonical project-root normalization |
| `src/group.ts` | Folder/repo/name grouping for the dashboard Projects tree |
| `src/parse.ts` | One JSONL line → a `UsageRow` (or null) |
| `src/scan.ts` | Recursive incremental scanner + dedup |
| `src/codex-ingest.ts` | Codex rollout scanner: explicit turn association, cumulative-snapshot deltas and reset epochs |
| `src/codex-types.ts` | Prompt-free durable Codex session/turn/accounting records |
| `src/opencode-ingest.ts` | Read-only **reader** for opencode's own SQLite store → `UsageRow[]` tagged `provider: "opencode"`, plus every root session's current title (read unconditionally: a title edit does not bump `message.time_updated`). Owns no tables and writes nothing; the watermark (`time_updated`, applied with a one-hour backwards overlap) is carried in its API. What writes is `src/opencode-scan.ts` — see [ingest](./ingest.md#opencode-reader) |
| `src/opencode-scan.ts` | The opencode **write pass**: cursor in, `store.upsert` per row, root-session titles latest-wins, watermark out — and the failure policy that makes a closed or absent source a `skipped` string rather than a throw, so a secondary local source cannot take the Claude ingest down. The only module that holds both a `SqliteStore` and the reader — see [ingest](./ingest.md#the-opencode-write-pass) |
| `src/opencode-drilldown.ts` | The drill-down's **second transcript reader**: one opencode session's `part` rows mapped onto the envelopes `transcripts.ts` produces (`SessionPrompt`, `AgentStep`, `MainLoopFeed`), so the client renders an opencode session through the renderer it already has. Read-only through `opencode-ingest`'s opener; owns no storage and no route. Scoped to the ROOT session's parts — this schema's spelling of `agent_id IS NULL` — see [session-drilldown](./session-drilldown.md#opencode-sessions) |
| `src/pipeline-markers.ts` | The shipping-pipeline **marker contract**: the gate phrases and command shapes (versioned constants, one place), plus the two extractors behind `pipeline_event` / `review_run`. The other end of the contract is claude-skills' `global/CLAUDE.md` — see [ingest](./ingest.md#shipping-pipeline-markers-pipeline_event--review_run) |
| `src/pipeline-ledger.ts` | The shipping-pipeline **ledger**: what the marker events MEAN together — the calibrated gate-association rule (window + direction weight, with the measurements, as an exact per-kind assignment), merge deduplication by Bash BLOCK and then by `(repo, PR)`, the subject-matched git confirmation, the review join, the campaign cards, the compliance counts and the markdown report. Pure: rows in, ledger out. The two rules SQL can express are views in `store.ts` (`pipeline_merge_event`, `pipeline_gate_event`) — see [ingest](./ingest.md#the-ledger-pipeline_merge_event--pipeline_gate_event--merge_confirm) |
| `src/merge-confirm.ts` | Confirms a composed squash message against the repo's own `git log` — the one part of the ledger that shells out, and the only writer of `merge_confirm`. Owns its rate limit and single-flight guard so a page load can trigger it without blocking a request; resolves repo keys through `config.repoPaths`; **never** runs `git fetch` |
| `src/plans.ts` | The plan ↔ session **join**, pure: which mimir plan a session was working (extension-anchored `plans <slug> md` over `message_text(kind='paths')`, plus the session title), the legs/handovers that grouping implies, the `step`/`round` label extractions the live strip reads, and the plan-file text parse. Imports only `pipeline-ledger.ts`, so the browser bundle can take types from it |
| `src/plandir.ts` | The `node:fs` half of the join: a mimir `plans/` directory → `PlanRecord`s, one per slug (`.mdx` wins a duplicate). Separate module so `plans.ts` stays importable from the client. **Absence is not an error** — an unconfigured or missing `planDir` returns `[]` and turns the plan surfaces off |
| `src/planlive.ts` | The live strip's state: the corpus plan↔session attribution and per-slug leg grouping, warmed on the **ingest tick** (**p50 221 ms** steady state, measured 2026-09-05 over the deployed server's last 1,440 tick lines; the first refresh in a process is long-tailed — **median 165 ms, worst 10,851 ms**, 5 over the 1,100 ms budget, over the 75 boots in that log (a boot line is the last `[plans]` line *before* a startup banner, not the first one after it — see `PLAN_INDEX_BUDGET_MS`) — because the page cache and whatever else the machine is doing dominate it; beside `warmWindowHourly` and outside the roots guard) and handed to `/api/live` as an immutable per-poll snapshot, so a tick landing mid-request cannot reshape a payload. Owns the shipped identification rule — the session's DB title and its strongest anchored path match must name the **same** plan, and it must have dispatched an implementation-class subagent (latched per session) — and the mtime-keyed plan-file cache |
| `src/rework.ts` | The **build-vs-rework split**: what a plan's dispatched agents were sent to do, classified from each dispatch's own launch label (`agent_links.description`) because the agent TYPE cannot answer it — `general-purpose` is the largest slice of dispatched spend, $4,043 of $8,299 (measured 2026-08-17), and was the implementer, the reviewer and the scout by turns. Six classes (build / review / fix / plan review / scout / untyped), and the ORDER of the tests is the rule: `fix` before `review` (most fix labels name a review too, so review-first files them all as reviews), then `review`, and `build` LAST — the `opus-implementer` type is the default for what both rework tests declined, never an answer of its own. Browser-safe; its one runtime import is `isPlanReviewLabel` from `plans.ts`, so the round count and the split cannot disagree about what a plan review is. `planrollup.ts` folds it per plan and puts eight DOLLAR figures on the row, and `reworkReading` does the division on the way to a screen, with no ratio below $10 of build. **The header carries every corpus figure and the accuracy statement — read it before quoting one**: build/rework SIDE right on 45 of 48 hand-checked labels; review-versus-fix inside rework not trustworthy; the untyped residual never spread |
| `src/planrollup.ts` | The plan **rollup** — the `GET /api/plans` payload and the memo it is served from. Takes `planlive.ts`'s warm attribution (never its own, so the strip and the page cannot disagree), joins the shipping-pipeline ledger, folds legs/PRs/rounds/findings/cost per plan, adds the census from a `campaignUsage` call over the **merge-bearing** legs **plus every campaign session the ledger names** (174 ids against 162, measured 2026-08-15) — a card needs a census wherever it lands, including one whose session is on no leg — and splits the ledger's campaign cards into `legs[].campaign` and top-level `unplannedCampaigns[]` (the campaign sessions no plan file claims — 12 of 94 on the corpus, and the reason folding the cards off `#/pipeline` costs no campaign its surface). Rebuilt on the ingest tick (**~440 ms** warm steady state on the production corpus when last measured in place (2026-08-17); the budget was re-baselined to 1,450 ms on 2026-09-05, paired with 1,100 ms for the attribution refresh so the two print under 100 `[plans]` lines a day between them (see `PLAN_ROLLUP_BUDGET_MS`), re-measured 2026-08-17 with the build-vs-rework split folded into the dispatch query — +17 to +25 ms for it, paired medians over two in-process A/B runs against `763ffce`; the boot build is roughly 0.4-1.4 s, page-cache-dependent, and is exempted from the tick log's budget line rather than averaged in. The deployed server's own tick distribution is a moving corpus-growth signal rather than a regression detector, and is quoted once, in `docs/live-sessions.md`); a request filters and serializes it (**p50 1.60 ms, p95 2.16 ms** for a 674 KB body with the split, which is +32 KB / +5.0% of body — the measurement is quoted once, in `src/routes.ts`). PR links come from `config.repoUrls` alone — no `git`, and never a guessed coordinate |
| `src/aggregate.ts` | Day / project / grand-total / unknown-model views |
| `src/store.ts` | SQLite message store, native-only Codex session/turn tables, cursor persistence + query helpers. Every read of `messages` carries a **provider ruling** — see [The provider dimension](#the-provider-dimension) below |
| `src/format.ts` | Token/cost formatting, date buckets, chart scaling (shared, tested) |
| `src/ratelimits.ts` | Parse/read realtime 5h/weekly usage-limit snapshots |
| `src/pace.ts` | Burn rate vs. allowance for a limit window ("will it last?") |
| `src/server.ts` | `Bun.serve` dashboard **wiring**: `StartServerOptions` → the live layer's long-lived objects, the ingest/reaper timers, the inline HTML shell. Re-exports the four modules below, so `main.ts` and the tests import from one place |
| `src/styles.ts` | The dashboard **stylesheet**, one static template literal (2,800 lines) that `server.ts` interpolates into its `<style>` tag. Lifted verbatim out of `INDEX_HTML` on 2026-08-09, when three quarters of `server.ts` was CSS. It still has no compiler — `tsc` sees a string — so the guards stand in for one: `test/styles.test.ts` (braces, flatness, indentation-vs-brace-depth, selector survival through Bun's CSS parser), plus `test/stylesheet.test.ts` and `test/server.test.ts`, which read the sheet **as served** and are the only cover on the interpolation |
| `src/http.ts` | The HTTP primitives every route is built from: the JSON envelope, the bounded-ingress preamble (`Content-Length` first, bounded drain on refusal), the query-param clamp |
| `src/limits.ts` | Rate-limit + calibration arithmetic: the 5h/weekly windows, the estimated Fable gauge, the `?window=` vocabulary the recent/series/concurrency routes share |
| `src/transcripts.ts` | Every on-demand read of a `.jsonl` file: source-key resolution, budgeted streaming, the prompt/tool/effort/agent collectors |
| `src/routes.ts` | The route **table** (path → method → handler) and `ServerContext`, the written-down list of what a route may reach |
| `src/webclient.ts` | Browser client (bundled to `/app.js` by Bun); SVG charts. Boots through `mount()`, called by a `#app` guard at the bottom of the file — so importing it in a test paints nothing and installs no timer |
| `src/pref.ts` | Every `localStorage` read/write, behind a try/catch — a blocked origin loses the preference, not the page. Both directions: an unguarded READ at module scope blanked the client outright, and an unguarded WRITE inside a click handler abandoned the repaint after it (safe to swallow only because every caller sets its in-memory state first) |
| `src/liveview.ts` | LIVE panel rendering (rows, the subagent tree, the click contract, the 10 s swap) — split out of `webclient.ts` so it can be DOM-tested; imports nothing from it. Render-only again since live-row v3 PR 4: the narration log — the one part of this module that issued **its own `fetch`** (to the now-deleted `/api/session-prose`) and cached rows in module state — is gone with the route, because the sentence is on every row and the log had nothing left to add. What module state remains is UI state that must survive the 10 s swap: the fold/tree/expansion sets and the narration preference |
| `src/pipelineview.ts` | The **Pipeline page** (`#/pipeline`): the compliance tiles and the merges table over `GET /api/pipeline`, plus a one-line pointer to the Plans page, where the campaign cards moved. Split out of `webclient.ts` on the same terms as `liveview.ts` — imports nothing from it, so it can be DOM-tested. It owns the page's window (a refetch, in days) and its host/repo/mode filters (client-side); percentages are display-gated behind the payload's `precisionBarMet`, and the silently-unreviewed alarm is a count that is never gated |
| `src/campaigncard.ts` | The **campaign card** — one fable-orchestrate session's merges, its gate strip and its dispatch census — as ONE renderer, so the Plans page (under a plan row, and in Unplanned campaigns) and any future surface cannot draw two different cards for the same session. Moved out of `pipelineview.ts` when the cards folded into `#/plans`; keeps the `.pipe-camp` class, which the phone sheet's full-bleed exclusion names |
| `src/plansview.ts` | The **Plans page** (`#/plans`): one row per mimir plan file over `GET /api/plans` — identity, the **leg timeline**, six metrics, and the legs/merges/slate/**build-vs-rework bar**/census/**campaign-card** detail a row opens in place, plus the **Unplanned campaigns** section below the rows. Split out on the same terms as `pipelineview.ts` — imports nothing from `webclient.ts`, takes `el`/`projectLabel` from `liveview.ts`, and only `import type` from `plans.ts`, so no `bun:sqlite` can reach the browser bundle. The timeline's three rules are geometry: a parallel leg drops to a second lane, a handover is a dotted rule spanning the gap, and every bar has a floor width. A plan whose merges all predate the gate standardization renders **no data**, tick included, instead of the alarm |
| `src/limitspanel.ts` | The **usage-limits cards**: `limitCard`/`windowCard`, the pacing prose (`paceNotes`, `formatWhen`), the burn-up chart family (`whenChart`, its axis and its key) and the Fable calibration history. Split out of `webclient.ts` on the same terms as `liveview.ts` — imports nothing from it. What stayed in the entry point is `submitCalibration` — it **assigns** `limits` / `weeklySeries` / `fiveHourSeries` / `calHistory` and calls `renderRoute`, and an ES module cannot assign through an imported binding — plus the three that make up its call chain (`renderLimits`, `fableCard`, `calibrateControl`), which only read those bindings or none at all |
| `src/chartwidth.ts` | How wide a hand-rolled SVG chart may lay itself out (`chartWidth`) and the per-panel `ResizeObserver` that re-lays one out when that answer changes (`observeChartWidth`, `replaceChartPanel`). Split out of `webclient.ts` on the same terms as `liveview.ts` — imports nothing from it. Nothing stayed behind: `chartWidth` reads the viewport and the observer's only state is its own panel→disposer `WeakMap`, so no function here assigns page state. Three exports only — `CHART_MIN_WIDTH`, the epsilon, the debounce and `disposeChartWidth` are private to it, as they were to `webclient.ts` |
| `src/chartpaint.ts` | The marks the two overview time-series charts (by-model columns, concurrency) paint **in common**: `bucketTimeLabel`, `drawDaySeparators`, `drawXAxis` and the cumulative weekly-budget overlay `drawWeeklyPctOverlay`. Split out of `webclient.ts` on the same terms — imports nothing from it. Every function takes its geometry as an argument and appends to the `<svg>` it is handed, so again nothing had to stay behind; `series.ts` remains the arithmetic and this file is only the painting. The panels' own axis padding (`X_AXIS_PAD_B` / `X_AXIS_PAD_B_DAYS`) stayed in `webclient.ts` with their only readers |
| `src/config.ts` | Sync config parse + root resolution + rsync argv (cross-machine collection) |
| `src/main.ts` | `ingest` / `report` / `serve` / `sync` CLI. `report --pipeline --since <date>` replaces the usage report with the shipping-pipeline ledger (and refreshes `merge_confirm` first — the one `report` that WRITES, announced on stderr and skippable with `--no-refresh`) |
| `src/heartbeat.ts` | LIVE layer: heartbeat + attention-stamp validation, the bounded in-memory session store, host-alias resolution |
| `src/livestate.ts` | LIVE layer: the pure working / idle / needs-attention state machine |
| `src/notify.ts` | LIVE layer: optional fire-and-forget forwarding of the two attention-worthy events (`notifyCommand`) |
| `src/reaper.ts` | LIVE layer: the host-local **pid reaper** — session registry, pid/start-time/boot-generation judging, the >50% safety valve, and the in-process sweep `serve` runs |
| `src/agent-prose.ts` | LIVE layer: what each live **subagent** last said — the one narration on the panel that cannot be a query, because `message_text` holds main-loop prose only. Owns the bounded tail read off each agent's own `agent-*.jsonl` (`tailScan`, 32 KB then 128 KB then 512 KB, each rung walked only on a miss that did not already see the whole file), an mtime+size cache that remembers genuine misses but never failed reads, and a 32-agent cap shed most-recently-active-first so a poll's cost **and result** are stable. **Served since live-row v3 PR 4**, which is where `/api/live`'s "no disk I/O" invariant deliberately ends — see [live sessions](./live-sessions.md#what-an-agent-last-said) |
| `scripts/provider-differential.ts` | One-shot acceptance for the provider audit: dumps every affected `store.ts` read, for fixed arguments, against a `VACUUM INTO` copy opened READ-ONLY. Run from `origin/main` and from a branch against the SAME copy and `diff` — see [The provider dimension](#the-provider-dimension) |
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

## The provider dimension

`messages.provider` (migration 7, `TEXT NOT NULL DEFAULT 'claude'`) is a real
dimension of every read in `store.ts`, not just a column. Each read carries ONE
of three rulings, recorded in a comment at the site:

| Ruling | Spelling | Meaning |
|---|---|---|
| **claude-only** | the literal `provider = 'claude'` | this answer is about Claude Code and nothing else |
| **provider-parameterised** | a trailing `provider: string = DEFAULT_PROVIDER` argument, or a `provider?` options field, **bound** as a SQL parameter | the provider switch re-points it; the Claude default keeps every existing caller correct by construction |
| **all-providers** | no predicate, with the comment saying why | deliberately open |

**Default deny**: a read with no considered ruling gets the literal predicate.

`DEFAULT_PROVIDER` and the closed vocabulary the routes validate against live in
`src/providers.ts`, a leaf module with no imports of its own — `store.ts`
re-exports the constant, keeping this ruling table where its callers are, and
`webclient.ts` value-imports the vocabulary, which it could never do from
`store.ts` without dragging `bun:sqlite` into the browser bundle. The set a
*request* may name is closed (`claude` / `opencode`, anything else a 400); the
set the COLUMN may hold is not, and `upsert` will store whatever ingest hands it.

**Eleven routes pass one** since the provider switch landed — see [the JSON
API](./api.md) and [the dashboard](./dashboard.md#the-provider-switch). Ten
default to Claude with no param; `/api/sessions` alone stays blind by default,
under the session-route rule below.

Three of these are worth knowing without reading the code:

- **The session-route rule, one rule for fourteen methods.** A method answering
  *"does this session exist / what is it"* is **provider-blind** — stamping any
  of them 404s the drill-down for every non-Claude session, and which endpoint
  dies depends on which method: stamping `sessionDetail` / `sessionTimeline`
  kills `/api/session` and `/api/session-timeline`, the two primary endpoints;
  stamping the membership probe in `sessionTranscriptFiles` kills six others
  (`/api/session-prompts`, `/api/session-handoff`, `/api/session-tools`,
  `/api/session-extras`, and — via the `mainLoopFiles` helper —
  `/api/session-agent` and `/api/session-agent-step`). A method answering
  *"where are its bytes on disk"* is **claude-only** — every `source_file` is a
  Claude JSONL transcript and the readers above them parse that format.
  `sessionTranscriptFiles` and `sessionTimeline` are **splits**, not stamps: the
  first runs three queries under two rulings, the second scopes its file columns
  inside the projection while its row set stays blind.
- **Two Grafana surfaces, two rulings.** `metricsRows` is claude-only and
  **fixed** (no parameter): it becomes Prometheus *cumulative* counters, which a
  database restore cannot roll back. `grandTotals` is parameterised, because it
  is `/api/summary`'s `allTime`. `lastMessageByHost`, `messageCountBetween` and
  `firstMessageIso` are fixed for the same class of reason — a freshness gauge,
  a cache-invalidation comparator and a calibration floor are not questions a
  caller may re-point.
- **The audit's one WRITE surface is scoped, and the writer no longer refuses.**
  `oldestWriteMs` (read by `takeMessagesWriteMark`) is what invalidates the
  `/api/limits` hourly cache, whose spans hold Claude spend, so a foreign row
  must not drop an hour it cannot be in. `upsertStmt` **binds** `provider`
  rather than hardcoding `'claude'`, and `upsert` moves `oldestWriteMs` only for
  a row whose provider is `DEFAULT_PROVIDER` — so the stored column and the mark
  read the same field and cannot disagree. (Before the opencode writer landed,
  `upsert` *threw* on a foreign provider instead: the statement wrote the literal
  `'claude'`, so accepting one would have stored it as Claude while the mark
  treated it as foreign.) `seq` stays blind — it counts rows this process wrote,
  whatever they are, and nothing invalidates on it.

### The ad-hoc SQL views

`day_totals` / `project_totals` are **claude-only**; `day_totals_all` /
`project_totals_all` are the all-providers pair, carrying `provider` as an extra
grouping column. The public names keep their meaning for queries already written
against them (identical output today, since no other provider has a row yet)
rather than growing a column that would silently change the row count of every
saved `SELECT *`.

**Editing that SQL is a MIGRATION, not a schema edit.** `CREATE VIEW IF NOT
EXISTS` never updates a view that already exists, and `migrate` drops only the
two *pipeline* views before re-running `SCHEMA`. The four definitions live in one
constant (`TOTALS_VIEWS_SQL`) that both `SCHEMA` and the numbered
`totals-views-provider` migration use, so the two spellings cannot drift.
