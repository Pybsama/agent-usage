# claude-usage

Track Claude Code token usage and cost per project by parsing the local
transcripts under `~/.claude/projects/**/*.jsonl`. This is **Track B, steps
B1–B4** of [PLAN.md](./PLAN.md): a dependency-free Bun + TypeScript core
library that turns raw JSONL into de-duplicated per-message usage rows and
derived day/project/model aggregates, a SQLite store, an
`ingest`/`report`/`serve` CLI + web dashboard, and **cross-machine collection
(B3)**: one dashboard host gathers other machines' transcripts over Tailscale
(rsync-pull, or push from sources that can't run sshd) and attributes every row
to the machine it came from.

No runtime dependencies, no framework — just Bun and the standard library.

## Track A: OTel → Grafana (companion track, lives in `netgate-monitoring`)

Track B (this repo) reconstructs history from JSONL. **Track A** is the live
time-series view, built on Claude Code's *native* OpenTelemetry export and the
existing Grafana/Prometheus stack in the `netgate-monitoring` repo — see PLAN.md
"Track A" for the full write-up. In short:

- **Receiver:** the stack's existing Grafana **Alloy** container takes OTLP/HTTP
  metrics on `:4318` and remote-writes them to Prometheus over the internal docker
  network. Prometheus is *not* exposed — it only gained `--web.enable-remote-write-receiver`
  and stays `127.0.0.1`-only. Alloy's `:4318` is reachable over Tailscale.
- **Producers:** each machine's `~/.claude/settings.json` `env` block enables
  telemetry pointed at `http://100.64.0.10:4318` (the mini's Tailscale IP),
  with `host.name` set per machine, **delta** temporality (Alloy converts it to
  cumulative via `otelcol.processor.deltatocumulative`; delta is additive so concurrent
  same-label processes sum correctly — raw cumulative streams collide and break `increase()`),
  and session/account-id labels disabled for cardinality.
- **Dashboard:** "Claude Code — Usage" in Grafana (provisioned from
  `netgate-monitoring/core/grafana/dashboards/claude-code/`), split by `host_name`.
- **Enabling the Mac Pro:** it can't run sshd (MDM), so it can't be configured
  remotely. Run [`deploy/enable-telemetry-macpro.sh`](./deploy/enable-telemetry-macpro.sh)
  **on the Mac Pro** — it merges the same env block (host.name=example-laptop-otel)
  and checks receiver reachability first.

Track A only counts from the moment it's enabled; Track B remains the source of
truth for history and per-project detail. Expect the two daily totals to converge
once both cover a full day.

## What it does (B1)

- **Recursive scan** of `~/.claude/projects` (`**/*.jsonl`). ~78% of transcripts
  are subagent files nested under `<session>/subagents/…` — a single-level scan
  massively undercounts.
- **Per-message extraction**: timestamp, model, and the `usage` block, with
  `cache_creation` split into its `ephemeral_5m_input_tokens` /
  `ephemeral_1h_input_tokens` sub-fields (priced differently).
- **Project attribution by `cwd`**, not the lossy dash-encoded directory name.
  `cwd` is normalized before grouping: `/.claude/worktrees/<agent-id>` suffixes
  are stripped and subdirectory cwds are mapped to the nearest ancestor project
  root (a directory containing `.git`, by default). Falls back to the directory
  name only when `cwd` is absent.
- **Dedup** of the repeated streaming writes of the same `(message.id,
  requestId)` pair. **Policy: latest occurrence wins** (see the deviation note
  below).
- **Cost** from a static, single-file pricing table (`src/pricing.ts`) keyed to
  the model ids in the data, with prefix/alias matching, an explicit
  **unknown-model bucket** (unpriced tokens are surfaced, never silently $0),
  `<synthetic>` entries skipped, 5m cache writes at 1.25× and 1h at 2× base
  input, cache reads at 0.1×.
- **Incremental** rescans: per-file offset + size + mtime. If a file shrank
  below its stored offset or its mtime regressed (rsync writes via temp+rename),
  it is re-read from 0 — dedup makes that idempotent.
- **Subagent-type attribution**: every subagent transcript row carries its
  `agent_id` (from the `subagents/agent-<id>.jsonl` path or the line's own
  `agentId`), and the scanner separately collects `agentId → subagent_type`
  links from the parent transcripts (the Agent/Task `tool_use` carries the
  type, its tool_result's `toolUseResult.agentId` the id; merged on the
  tool_use id). The join happens at query time, so a link that is ingested
  after its subagent rows still attributes them. Rows with no resolvable link
  land in an explicit `(unknown agent)` bucket (mostly Workflow-spawned
  agents, which are launched by a script rather than an Agent tool call).
  Upgrading an existing DB auto-migrates: subagent rows are backfilled from
  their paths, and main-transcript cursors are reset once so the next ingest
  re-reads them to extract the links (idempotent, but that first ingest takes
  a minute or two — run it before restarting `serve`). If an old-code ingest
  runs in between and burns the reset cursors without collecting links,
  recover with `ingest --relink`, which clears the main-transcript cursors
  again and re-reads.
- **Skill & MCP tagging**: every usage row is tagged with the **skill turns**
  it was part of (a `Skill` tool_use or a typed `<command-name>` slash command
  opens a span; the next real user turn closes it — tool-result lines don't)
  and the **MCP servers** its own `mcp__<server>__<tool>` calls hit. Open
  spans are persisted with the file cursor, so a turn that stretches across
  the 1-minute incremental ingests keeps tagging. Subagents launched inside a
  span inherit its skill via the agent link, so `/code-review`'s reviewer
  agents count toward `/code-review`. These are **overlapping slices** — a
  row can carry several tags — so unlike agent types they do not sum to the
  grand total. Attribution is a turn-shaped heuristic, the same one the
  built-in `/usage` insights use, not an exact meter.

## Layout

| File | Purpose |
|---|---|
| `src/pricing.ts` | Model pricing table + cost math (**edit prices here**) |
| `src/project.ts` | `cwd` → canonical project-root normalization |
| `src/group.ts` | Folder/repo/name grouping for the dashboard Projects tree |
| `src/parse.ts` | One JSONL line → a `UsageRow` (or null) |
| `src/scan.ts` | Recursive incremental scanner + dedup |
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
| `src/liveview.ts` | LIVE panel rendering (rows, the subagent tree, the click contract, the 10 s swap) — split out of `webclient.ts` so it can be DOM-tested; imports nothing from it |
| `src/config.ts` | Sync config parse + root resolution + rsync argv (B3) |
| `src/main.ts` | `ingest` / `report` / `serve` / `sync` CLI |
| `src/heartbeat.ts` | LIVE layer: heartbeat + attention-stamp validation, the bounded in-memory session store, host-alias resolution |
| `src/livestate.ts` | LIVE layer: the pure working / idle / needs-attention state machine |
| `src/notify.ts` | LIVE layer: optional fire-and-forget forwarding of the two attention-worthy events (`notifyCommand`) |
| `src/reaper.ts` | LIVE layer: the host-local **pid reaper** — session registry, pid/start-time/boot-generation judging, the >50% safety valve, and the in-process sweep `serve` runs |
| `scripts/backfill-search.ts` | One-shot backfill of `message_text` + its FTS index from the transcript trees. Walks in ascending mtime and **never touches `cursors`** — see *Searchable transcript text* below |
| `scripts/capture-ratelimits.sh` | Status-line hook: write a rate-limit snapshot per refresh |
| `scripts/capture-session-heartbeat.sh` | Status-line hook: POST this session's live heartbeat to `/api/heartbeat` |
| `scripts/capture-needs-attention.sh` | **Notification** hook: POST a stamp saying this session is waiting for a human, to `/api/attention` |
| `scripts/capture-hook-event.sh` | **Ten hook events** (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop`, `SubagentStop`, `SessionEnd`, `PreCompact`, `PostCompact`): POST a ~350-byte told-state event to `/api/event`, including the row's tool tail (one capped scalar out of `tool_input` — never the object), and write/refresh this session's entry in the host-local registry at `~/.local/state/claude-usage/sessions/<sessionId>` (deleted on `SessionEnd`). Always exits 0 — a non-zero `PreToolUse` hook blocks the user's tool call |
| `scripts/live-attach.sh` | **Attach server**: one `ttyd` on the tailnet IP serving `zmx attach <name>` via `?arg=`, which is what the live panel's per-row **attach** link opens. Basic auth from `TTYD_CREDENTIAL` (`user:pass`) is **required** — it serves a writable shell that will attach to any session named in the URL, so with no credential it **refuses to start** (exit 1); `TTYD_ALLOW_NOAUTH=1` is the explicit, typed opt-out |
| `scripts/reap-sessions.sh` | **Pid reaper** (every 60 s under launchd on a push-only host): read the session registry, ask the OS which claude pids are still alive, POST `gone` for the dead and a pass report to `/api/reaper`. The dashboard host runs the same sweep in-process |
| `deploy/install-capture-scripts.sh` | Host-agnostic installer for the status-line captures; **prints** the Notification hook snippet (run it on every machine) |
| `deploy/*.plist` | launchd templates for the sync + serve + push jobs (B3), and the **reaper** job for a push-only host |

## Run

```bash
bun install            # dev types only (no runtime deps)
```

### Ingest and report (B2)

`ingest` scans the transcripts and upserts one row per de-duplicated message
into a SQLite DB (default `data/usage.db`, override with `--db`). It is
idempotent — cursors (file offset/size/mtime) are persisted in the DB, so a
re-run reads only appended bytes and inserts 0 new rows when nothing changed.
Rows whose source file has aged out (step 0 cleanup) are **never** deleted.

```bash
# Scan ~/.claude/projects into data/usage.db
bun run src/main.ts ingest

# Custom DB path and/or explicit roots
bun run src/main.ts ingest --db /path/to/usage.db /path/to/projects

# Per-project and per-day totals straight from the DB
bun run src/main.ts report
```

The `serve` loop's ingest tick is **quiet**: it logs only when it actually
ingested rows, plus one heartbeat line an hour so a silent log still
distinguishes "nothing to do" from "the loop died". `/metrics` carries the
machine-readable version (`claudeusage_ingest_last_success_timestamp_seconds`).

#### Backups

```bash
make backup            # -> data/backups/usage-YYYY-MM-DD-HHMM.db, refuses to overwrite
```
`VACUUM INTO`, not `cp`: the DB is WAL-mode with a live writer (`serve` ingests
every minute), so copying `usage.db` alone captures a file whose newest
committed transactions are still in `usage.db-wal`. Run it **by hand before any
migration that touches ingest cursors or host labels**; it is deliberately not
wired into `make deploy`.

Two limits worth knowing: **nothing prunes `data/backups/`** — each snapshot is a
full copy and deleting old ones is a manual chore, on purpose — and the overwrite
refusal is **minute-resolution**, so it catches the realistic double-tap but not
two runs either side of a minute boundary.

A snapshot here is **201 MiB** today and **~500 MiB** once the search backfill
below has run (it adds a measured 298 MB). Budget for the cycle, not the file:
the documented `make backup` → `make backfill-search` → `make backup` sequence
leaves **~700 MiB** in `data/backups/` by itself.

#### Searchable transcript text (`message_text` + FTS5)

The ingest writes a seventh sink: `message_text`, one row per **(entry uuid,
kind)**, with `kind` one of `user` (a typed prompt), `assistant` (the main
loop's prose) or `paths` (the file paths and shell commands the entry's own
`Read`/`Edit`/`Write`/`Bash` tool calls named, with `/ . - _` pre-split so a
snippet is readable). Text is capped at **8 KB per entry** — that keeps 91.4% of
typed prompts whole (2,612 of 30,428 are cut). Tool *results* never enter: that
is file content, and it is the bulk of the bytes.

`message_text_fts` is an **external-content** FTS5 index over that column
(`tokenize='unicode61'`, `prefix='3'`), kept in lockstep by AFTER
INSERT/UPDATE/DELETE triggers. Not porter: stemming at index time means
`hardeni*` matches nothing until the word is finished, which is the type-ahead
the index exists for. No `prefix='2'`: queries below 3 characters are rejected
before they reach SQLite.

Rows are **first-seen-wins** (`UNIQUE(uuid, kind)` + an `ON CONFLICT (uuid, kind)
DO NOTHING` insert — targeted rather than a blanket `INSERT OR IGNORE`, which
would swallow a NOT NULL violation as "already present"). Two
routine things re-offer the same entry — a file that shrank or whose mtime
regressed is re-read from byte 0, and resumed/forked sessions replay earlier
uuids into a new file under a new session id (4.6% of entries in this corpus).
The consequence to know when reading these rows: **a resumed session has no row
for the turn it inherited**, by design, and 0.6% of sessions are in that state.

Subagent chatter is excluded twice over: by file (basename `agent-*.jsonl` **or**
any `/subagents/` path component — both rules are load-bearing, 696 files use the
flat macpro layout and 42 `subagents/` files are not named `agent-*`) and by
entry (`isSidechain` / `isMeta`). Verified over the full corpus: of 542,317 uuids
that appear only in subagent transcripts, **zero** are indexed.

##### Backfilling it

A normal ingest cannot populate this table: `cursors` sits at EOF for every file,
so it reads zero bytes. Clearing the cursors instead would replay all of history
through *every* sink — the shape of the 2026-07-07 host-label incident — so the
backfill is a standalone script that walks the trees itself and **touches no
cursor**:

```bash
make backup                # first, always
make backfill-search       # == scripts/backfill-search.ts --config claude-usage.json
```

**Run it immediately after deploying the code**, in that order: deploy → backfill.
Rows the `serve` job writes before the backfill gets there hold the *low* rowids,
and 265k historical rows landing above them is exactly the ordering the sampling
below cannot survive. The script refuses to run against a non-empty `message_text`
without `--force` rather than doing that silently; an overlap in the other
direction (serve ingesting *while* it runs) is harmless, since whichever path
writes an entry first wins and the other's write is a no-op.

Roots come from `--config`, which is what labels each one with the host its rows
belong to. The `--root` form is for scratch databases and **requires `--host`**
(plus `--remote` for a rsync'd tree): an unlabelled root is stamped with this
machine's own hostname, and first-seen-wins makes that unrepairable.

It visits files in **ascending mtime**, globally across roots, so `message_text.id`
comes out roughly chronological (measured: Spearman ρ = 0.998 against `timestamp`,
mean rank displacement 0.6% of the table). That is a *hint*, not an invariant — a
resumed session's file carries today's mtime and last month's opening turns — so
read `timestamp` when you need the truth.

Extraction is the same function the live scanner calls, so the two paths cannot
disagree about *which* turns are searchable. They can still disagree about who
owns a **replayed** uuid: the two walks reach a replayed entry's files in
different orders (mtime here, readdir there), and first-seen-wins then keeps a
different winner. Measured over the full corpus: 1.7% of macpro rows differ in
`session_id`, 150 in `project`, 1 in text. Same text, attributed to a different
one of the transcripts carrying it — the plan's accepted replay-linking risk.

Measured on the full corpus (2026-08-04): 18,615 files → 264,926 rows in **43 s**,
adding **~298 MB** to a 201 MB database. Exhaustively, from `dbstat`: 183 MB
table + 87 MB FTS index + 14.8 MB for the `UNIQUE(uuid, kind)` autoindex +
13.3 MB for `idx_message_text_session`. The two b-trees are 28 MB between them —
roughly a tenth of the total, and the part a "table + index" summary hides.

### Web dashboard (B4)

`serve` starts a dependency-free `Bun.serve` HTTP server: a small JSON API over
the SQLite store plus a single self-contained page (inline CSS; the browser JS
is bundled from `src/webclient.ts` by Bun's own bundler, so it shares the tested
`src/format.ts` helpers). On startup and every `--interval` minutes it runs an
incremental ingest against the same DB, so the dashboard stays current without a
separate cron.

```bash
# Serve data/usage.db on 0.0.0.0:8787, re-ingesting ~/.claude/projects every 5 min
bun run src/main.ts serve

# Custom db / port / host / interval and explicit roots
bun run src/main.ts serve --db /path/to/usage.db --port 9000 \
  --host 0.0.0.0 --interval 10 /path/to/projects
```

Defaults: `--port 8787`, `--host 0.0.0.0` (reachable over Tailscale from the
other machine), `--interval 5` minutes (`0` = ingest once, no loop — the *scan*
loop; the buffered agent-finish queue keeps a minimal drain timer of its own, or
a `SubagentStop` taken after startup would wait for shutdown to be written).

#### Auto-start with the first Claude session (SessionStart hook)

For a machine that doesn't want a resident launchd/systemd job,
[`scripts/ensure-serve.sh`](./scripts/ensure-serve.sh) starts the dashboard
lazily: register it as a Claude Code `SessionStart` hook and the server comes up
with the first session of the day. If the port already answers — the launchd
job, a manual run, a previous invocation — the script is a ~10ms probe and
nothing else, so it is safe to register on every machine, including hosts that
also run the launchd job.

**Append it to the `SessionStart` array — do not paste the array whole.** If you
followed the capture-hook section above, `SessionStart` already holds
`capture-hook-event.sh`, and replacing the array silently ends event capture on
that machine. Both entries live side by side:

```jsonc
// ~/.claude/settings.json — inside the existing "hooks" object
"SessionStart": [
  // ... whatever is already here, e.g. the capture hook:
  { "hooks": [ { "type": "command",
      "command": "CLAUDE_USAGE_EVENT_URL=\"http://localhost:8787/api/event\" '<CHECKOUT>/scripts/capture-hook-event.sh'" } ] },
  // ... plus the auto-starter:
  { "hooks": [ { "type": "command",
      "command": "<ABSOLUTE PATH TO THIS CHECKOUT>/scripts/ensure-serve.sh" } ] }
]
```

It keeps the same exit-code invariant as `capture-hook-event.sh` (always exit 0,
never a byte on stdout/stderr — a `SessionStart` hook's stdout is injected into
the model's context), passes `--config claude-usage.json` iff the file exists,
and never *stops* the server — sessions ending is not a signal the dashboard
should go away. Several sessions starting at once produce one *server*, but not
necessarily one spawn: the pidfile collapses them and the port bind decides,
since a redundant `serve` loses the bind and exits. No exact spawn count is
promised in either direction — see the note in the script for what was measured
and what four attempts to make it exact cost. Logs land outside the repo:
`~/Library/Logs/claude-usage/ensure-serve.{out,err}.log` on macOS,
`${XDG_STATE_HOME:-~/.local/state}/claude-usage/` elsewhere.

The probe is `curl` where there is one (with `--noproxy` and `-q`, or an
`http_proxy` in the environment answers for the loopback, or a `fail` line in
`~/.curlrc` makes a warming-up dashboard look dead — either way the hook stops
working and says nothing) and bash's own `/dev/tcp` where there is not, so a
slim Linux image without curl still auto-starts. It follows `CLAUDE_USAGE_HOST`,
so the address probed and the address bound cannot disagree. The spawn goes
through `setsid` on Linux so the server survives its session's process group
being torn down (macOS has no `setsid`, and `nohup` covers the terminal-close
case there). Tunables via env: `CLAUDE_USAGE_PORT`, `CLAUDE_USAGE_INTERVAL`,
`CLAUDE_USAGE_BUN`, and `CLAUDE_USAGE_HOST` (unset = serve's own `0.0.0.0`; set
`127.0.0.1` to keep a lazily-started dashboard off the LAN; `*` is accepted and
normalised to `0.0.0.0`, which is what `Bun.serve` will take).

The script resolves symlinks to itself, so registering
`~/bin/something -> <checkout>/scripts/ensure-serve.sh` works; if it still ends
up somewhere that is not the checkout it writes one timestamped line to
`ensure-serve.guard.log` and does nothing, rather than failing invisibly. That
third log is truncated on each write and so cannot grow; nothing rotates
`ensure-serve.out.log` or `ensure-serve.err.log`, and a `serve` that loses the
port bind writes about 19 lines of stack trace to the latter.

**Views.** Projects overview (default): a sortable, grouped tree of every
project — last activity (with a green live dot for activity in the last 10
min), cost this week, total cost, a share-of-spend bar, and the host as a pill
on the project name (full path, tokens and session count sit in the row
tooltip). Click any row that is a project for its detail: two tabs, its recent
sessions and a **Stats** tab scoped to the shared activity window (see **Project
page** below).

*Grouping* (`src/group.ts`) is presentation-only — attribution in the DB is
untouched, and every concrete project keeps its own row, path and detail page.
Precise attribution produces ~195 rows, most of them subdirectories of a handful
of repos (and several labelled just `jarvis`), so the table folds them:

1. **Repo root** — a path is charged to the first directory below its containing
   folder, and that folder becomes the top-level group. So
   `~/source/private/muninn/benchmarks/scratch/…` sits under `muninn`, which
   sits under `source/private`. Sub-rows are labelled relative to their repo
   (`bots/jarvis`, `(root)`) so same-named leaves stay distinguishable.
2. **Name buckets** — repos in the same group whose names match a bucket pattern
   (`NAME_BUCKETS`, currently just `jarvis`/`javrvis`) merge into one node, so
   `javrvis`, `javrvis-users-table`, `jarvis-search-dashboard` and
   `presentation-jarvis` read as one `jarvis` line. A bucket that catches only
   one repo is dropped rather than left as a pointless level.

Ephemeral session scratchpads (`/private/tmp/claude-<uid>/…`, the throwaway
worktree/bot dirs a session spins up) are pulled into their own top-level
`scratchpad` group (marked *ephemeral*) ahead of both rules, each row labelled by
its owning repo plus the meaningful tail (`mimir/main-wt/bots/jarvis`) so they
stop scattering as bare `jarvis` leaves. Other paths outside a home dir,
dot-directories and the bare home dir land in an `other` group. Top-level groups
open on first render;
`Expand all` / `Collapse all` toggles the rest (it reads `Collapse all` only when
*every* expandable node is open, not merely when one group is).

A repo row is usually a project in its own right *and* a parent of its
subdirectory projects — `~/source/private/muninn` is both the $8.7k project and
the parent of ~77 benchmark scratch dirs. Such rows do both: the **twisty**
expands, the **rest of the row** opens that project's detail page. Rows with
nothing of their own to link to (groups, name buckets, repos whose root was
never a cwd) toggle wherever you click. Totals on every group row are the
sum of the subtree, and the whole tree reconciles to the flat total. The header bar carries compact today / week /
month / all-time cost stats (tokens in the tooltip), with a visible warning
banner when the unknown-model (unpriced) bucket is non-empty. Above the tabs, a
**realtime usage-limits** card row shows the 5-hour limit gauge and a Fable-5
weekly card with reset countdowns, over a full-width weekly (7-day) card whose
gauge is a [burn-up chart](#when-during-the-week-did-i-spend-it) (see below). An **Agents** tab
ranks usage by subagent type (general-purpose, Explore, custom agents, …) with
real dollars — like the built-in `/usage` insights' subagent list, but priced,
all-time, and cross-machine; `(main session)` is the non-subagent remainder.

**Search (⌘K).** A type-ahead palette over the `GET /api/search` route below —
`src/searchpalette.ts`, its own module for the same reason `agentsheet.ts` and
`liveview.ts` are — opened from the header button, from **⌘K/Ctrl-K**, or from a
bare **`/`** anywhere the reader is not already typing. Results are **one row per
session**: project, host pill, when it last matched, the server's `snippet()` of
the best-ranked line and that session's hit count, ordered by bm25. **Chips**
narrow by `kind` (typed prompts / model prose / tool paths), by project and by
host, and are derived from the results rather than from a full project list —
this dashboard knows ~90 projects and a given search concerns four of them. The
field debounces **100 ms** and refuses to send anything under the API's 3-character
floor, so a request whose only answer is `reason` is never made. Measured in
headless Chrome against the live corpus (521 MB DB, 265k indexed rows): last
keystroke to painted rows **115–143 ms**, of which the debounce is 100.

Three behaviours are contract, not polish, and are covered in
`test/searchpalette.test.ts` because none of them shows up in a screenshot:

* **The rows never blank mid-word.** A request in flight touches nothing on
  screen; the list is replaced only by an answer. The obvious "clear, then fetch"
  spelling flashes empty for every keystroke, which on this corpus is 8–35 ms —
  long enough to read as *no results* and stop typing.
* **An answer is accepted only if it is still wanted.** Request identity is the
  request URL, compared against what the field and the chips ask for *at the
  moment the response arrives* — not a sequence number, which answers "is this
  newer?" when the question is "is this what we are waiting for?". A 3-character
  prefix answers in ~8 ms and a long two-word query in ~35, so answers really do
  arrive out of order; and a reader who deletes a character or toggles a chip
  back off has gone *back* to a state whose answer a newer response would
  silently overwrite (field reading `har` over rows reading `hard`, or a project
  filter applied with every chip reading `aria-pressed="false"`).
* **Snippets are text, never markup.** The `\u0002`/`\u0003` marks are split
  client-side into text nodes and `<mark>` elements. Transcript text is copied
  verbatim into the index and contains `<script>`, so nothing on this path may
  reach `innerHTML`.

A session with **`exists: false`** — in the text index, no rows in `messages` —
renders as a non-navigable row carrying a *no usage data* pill instead of a link
into a drill-down that would have nothing to show; clicking one says so in the
status line rather than doing nothing. The chips follow the query even while one
of them is narrowing (the pool is refreshed from an unfiltered request of its
own), the selected chip stays on the row when the new query's pool has never
heard of it, and an empty answer under a filter says *with the active filters*
and offers a **Clear filters** button — "no sessions match X" is a false
statement when a project chip is hiding forty of them.

The palette is the **top layer** of the page and its keys are bound on
`document` in the **capture** phase. Both are about the two dialogs it can open
over: an expanded panel (`z-index` 100) and the agent sheet (200/201, its Escape
and Tab on `document` in the *bubble* phase, registered first). Without capture,
one **Esc** closed the palette *and* the thing underneath it, and two focus traps
fought over **Tab**; the palette claims only the keys it handles, so ⌘K still
reaches the window binding that re-focuses the field. Only a **navigation**
closes the palette — background rerenders (the 60 s refresh, a window toggle)
leave it alone.

**Recent usage by project & model.** Directly under the usage-limits card, a
near-realtime panel shows *which project* is burning tokens/cost right now and
*on which model* — one stacked bar per project (bar length ∝ the project's total,
segments colored by model), sorted biggest-first, click-through to the project
detail. This is the project dimension Grafana/OTel lacks, so it complements
rather than duplicates the Track A time-series. A window toggle (**Since reset**
default / **1h** / **24h** / **7d**) and a Cost/Tokens toggle sit in the header; a
shared color legend maps segments to models (how each color is picked: below).
**Since reset** spans usage since the last weekly limit reset — the same window as the *Weekly · all models* gauge (the
server resolves the reset instant from the rate-limit snapshot, falling back to a
trailing 7 days when none is available), so the panel lines up with what the gauge
is measuring. The ephemeral session scratchpads (see the Projects tree) fold into a
single **scratchpad** bar here rather than scattering as many near-identical rows.
Freshness is bounded by ingest cadence: the dashboard's
`serve` job re-ingests every **1 minute** (`--interval 1` in
`deploy/com.rune.claude-usage-serve.plist`), so local-host activity lags ~1 min;
remote-host (Mac Pro) rows arrive only via the ~10-min push/sync job, so remote
activity can lag up to ~10 min. The panel labels this honestly. Changing the
interval takes effect only after `make install` (re-renders the LaunchAgent), not
`make restart`.

**Project page.** Clicking a project opens two tabs, and which one you were on
is remembered: **Sessions** (default) and **Stats**. Sessions is a filter box
over day-grouped rows, one row per session: a
two-line title, a meta line (`11:10–14:33 · 23h ago · mini · 239.1M tokens` —
carrying the date on both ends when the session crossed midnight, so `22:05–12:58`
beside `62.9 h` isn't a riddle), then cost, duration and messages as a value plus
a bar. The two encodings answer two different questions on purpose. The **bar is
relative** — this session's share of the list, scaled to the 95th percentile and
pinned above it, because one resumed session spanning 213 h against a 23 h
runner-up would otherwise squash every other duration bar to a stub. Where p95
*collapses onto the bottom of the list* the bar falls back to the maximum
instead: a bot project whose sessions are 95% one-message pings has a p95 of 1,
and scaling to that painted all 200 bars full. The **colour and weight are
absolute** — ≥$50 / ≥4 h / ≥500 messages is the emphasis tier, ≥$10 / ≥90 min /
≥150 messages is normal ink, below that muted — so a 900-message session does not
stop looking big because a bigger one happens to be listed beside it.

Every number on the tab is scoped to what it actually describes, because the page
loads only the newest 200 sessions of a project that may have thousands: the tab
badge is the project's **real** session count, the toolbar says how much of it is
loaded, day headings say `matching` when a filter is narrowing them, and the
oldest heading is marked `(partial day)` when the list runs out mid-day rather
than reporting a truncated slice as that day's total. The filter is remembered
across tab flips but cleared when you open a different project. Each row's title
is upgraded in place from `/api/session-titles` a beat after first paint — once
per project, into height the row has already reserved, so the list doesn't reflow
under the cursor. Rows are focusable and open on Enter.

**Stats** is the front page's own window and Cost/Tokens selection, applied to
one project: the same `Since reset · 1h · 3h · 6h · 12h · 24h · 7d · 30d · 3m ·
6m · 1y` bar stays in the header, driving three panels that are all about the
same span — **Activity** (the window's cost and tokens, the models that ran, and
their split as one stacked bar), the front page's stacked **by model over time**
chart scoped to this project (server-chosen bucket size, stated under it), and a
**Model split** ranked by whichever metric is selected. A window picked here is
the window on the front page and vice versa (one `overviewWindow` key), but a
click here only refetches this project — the overview's four all-projects panels
are not on screen, and the Sessions tab keeps its filter text and scroll position
through it. The all-time daily cost and token charts are **gone**: under a
6-hour window a bar per day of the project's whole history answered a question
the control above it wasn't asking. That also retires the page's
`/api/usage?project=` fetch, which had no other client. The model split now
comes from the same window-scoped `/api/recent` response as the panels above it
rather than from `/api/models` — `store.modelSplit()` has no time bound at all,
so that route could not honour a window. Two of its columns don't survive the
move: `messages` (which nothing rendered) and `priced` (inferred here — tokens
in the window with no cost at all means no pricing entry, still flagged
`(unpriced)`).

**Model colors** (this legend, the waterfall and every model swatch). A model's
*family* fixes the hue (opus blue, sonnet green, haiku purple, fable orange,
mythos pink) and its *version* fixes the lightness, so the newest version of a
family keeps that family's color and superseded ones step darker (`opus-4-6` is
a darker blue than `opus-5`). A date suffix or a context-variant bracket never changes the color —
`claude-opus-5[1m]` and `claude-opus-5` are the same blue. A version the table
doesn't know yet renders as a washed-out member of its family rather than
borrowing a neighbour's shade: **a washed-out swatch means that version is
missing from its family's ladder in `src/format.ts` — add it there** (newest
first). All un-laddered versions of one family share that single washout shade,
so until they are added two unknown versions of a family look identical.

**Session drill-down.** Clicking a session opens its detail page: a
cost/tokens/duration stat row (the cost card splits main loop vs delegated
agents), the per-session waterfall, then a **Prompts** panel with every typed
prompt of that session — one collapsible row each, summary line = timestamp + the
first ~100 characters, expanded body = the full text with its newlines intact
(slash-command turns read as typed, `/commit and push`).

Everything else the page knows — **model split**, **hourly cost**, the main
loop's **tool histogram**, and usage **by agent type / during skill turns / by
MCP server** — sits at the foot of the page behind one collapsed **Session
stats** fold: reference material you look up once you already know which session
you are in, kept out from between the reader and the end of the page. Its summary
line names what is inside (`model split · hourly cost · tools · …`) so you can
tell whether it is worth opening. It is collapsed on every entry and the state is
not remembered across visits. Why a fold rather than a tab strip, and why it is
not a `details.panel`, is argued once in the block comment above the Session
stats section in `renderSessionDetail` (`src/webclient.ts`) — that comment is the
home for the reasoning; this paragraph only says what you get.

The fold also pays for itself: the tool histogram is its own streaming pass over
the ~100 MB transcripts, and it is fetched **only when the fold is first
opened** — a session whose stats nobody looks at never pays for that read at all.
A fetch that fails is not terminal: the Tools panel shows the error with a
**Retry** button rather than staying dead until a page reload. Success is still
once per page view (reopening the fold does not refetch).

Of the six panels only the two tag ones actually drop out — a session with no
skill turns has no *Usage during skill turns* panel, and one with no MCP calls
has no *Usage by MCP server*. The other four are always there: any session the
page will render at all has at least one message, hence at least one hour bucket
for **Hourly cost** and at least the `(main session)` bucket for **Usage by agent
type**. The trade-off of hiding all six: content inside a closed `<details>` is
not printed, and — outside Chrome's find-in-page auto-expansion — is not
reachable with Ctrl+F.

The page title is a **headline**, in this order: Claude Code's own `aiTitle` for
the session (from `/api/session-extras`, fetched a beat after first paint and
swapped in place — the ~100 MB read must not delay the page); else the first
non-empty line of the opening prompt, marked with a `from first prompt` pill so
you know which of the two you are reading; else the 120-char stored title; else
the session id. That prompt-path headline is the first non-empty line of the RAW
text of the very prompt the card below renders — the SAME object, so the pill is
literally true rather than approximately so, and a session that opens with a
slash command says so up here with the same `/command` pill its Prompts row
carries. A cut headline keeps the whole line in its `title`. The opening prompt
itself sits under the H1 in its own card — three mono lines, Show all / Collapse
(shown only once the clamp is actually hiding something, measured after layout),
its character count and the cost of the work that followed it — instead of being
the H1, which used to be a three-line wall of text. That card is only shown when
the payload can honestly say WHICH prompt opened the session: an incomplete list
(`byBytes`, `byCount`, `filesMissing`) makes `prompts[0]` merely the oldest
surviving prompt, so the card is dropped and the title falls back. The Prompts panel's first row opens by default UNLESS that
card is already showing it — otherwise the same paragraph appeared twice on one
screen. Nothing is ever cut silently: a prompt cut at 100k chars says so under
its body (and in the card's own character count), and a list that is
incomplete (transcript over the byte budget, more than 500 prompts, missing
transcript files) carries a banner at the top of the panel saying which. When the
transcript has aged out or the session only ever had machine-injected turns, the
panel says exactly that and the page falls back to the stored title. The prompt
fetch is panel-scoped — its failure never takes the detail page down. Note that
this puts raw prompt prose on screen, not only in the API response — see the
privacy note below.

Each subagent bar carries the task it was given, after its cost label (or before
the bar, when a bar late in the session leaves no room after it) — see
`/api/session-agent-previews`. Clicking a bar opens that agent in a full-screen
**sheet** over the page: a header stating what the run cost, how long it took,
which model it ran at and what it did — `180 messages · 226 steps · 198 tool
calls · 27 files · 24 min · $16.29`, with a red `4 tool errors` pill when any
tool result came back flagged — then the run itself, in one of **two layouts**:
the **Story** (the agent's run as chapters, between an outline on the left and
its standing facts on the right) or the **Log** (every step as one flat,
filterable list with the report pinned beside it). The header's `Story` / `Log`
pair switches between them and the choice is remembered — see **The layout
choice** below. Neither is unconditional: they are the body of an agent that has
a readable feed, and an agent without one (its steps unrecoverable, or none in
the file) gets the plain
**Result / Prompt pair** instead — the report first and the delegation prompt
second, each clamped with the hidden character count in its caption, with the
tool histogram above them and whichever of the five empty-state sentences
applies. The step and file counts are stated only when the feed was actually
readable: an agent whose steps could not be recovered gets no count rather than a
`0`, though its tool-call total survives (read from the *parent's* transcript). A
**reasoning-
effort pill** joins that header once `/api/session-extras` has landed and has
something to say about *that* agent — it is fetched after first paint, so a
sheet opened from a deep link routinely opens without one and gains it a beat
later; an agent the payload cannot account for never gets one at all, which is
deliberate (no pill beats a wrong pill). It is an overlay rather than a panel
under the chart because a 200-message agent's report has nothing to do with the
waterfall's width, and the inline panel it replaced pushed the rest of the page
down by hundreds of pixels on every click. The page behind it does not move or
scroll while it is open.

**The Story** is that body. The **report card** is pinned at the top, clamped to
300px with a fade and an `expand` — clamped by HEIGHT and not by characters,
because cutting rendered markdown at N source characters cuts inside fenced
blocks (a report short enough to fit loses the clamp and the button entirely,
measured after paint). Under it, **one chapter per narration line**: what the
agent said, then the tool calls it made next folded into a single chip —
`28 calls · Bash×21, Read×6, Write×1 · 9.9s · 2 errors` (the duration is summed
TOOL time, titled as such so it cannot be read as the wall-clock offset beside
it), with a swatch strip in the ribbon's palette so a folded run still shows
whether it was eight reads or eight failures. Past 60 calls those marks BUCKET on
the ribbon's own rule — an error wins its bucket — rather than stopping at 60,
because a clipped strip hid the 100th call's failure in the chip built to show
it. Opening a run lists its calls; opening a call fetches it at full length
(`/api/session-agent-step`) and shows the verbatim input and result. A collapsed
run holds no nodes at all, so a 226-step agent is never 226 tab stops.
Two chapter rules, both measured: an agent that calls a tool BEFORE it says
anything opens with a headless `opening moves` chapter (1,299 of the 8,471 agents
on this box do — 15.3%, censused 2026-08-04), and the trailing chapter is
DROPPED when it *is* the final report — compared on a 200-character prefix
because the two fields are capped independently, and dropped on sight when the
response budget kept only its character count (97% of long agents end in
narration, so that ghost chapter was the common case, not the corner). Printing
both made a two-chapter reviewer read as if it had repeated itself. An agent
whose ONLY narration is its report therefore folds to zero chapters, and renders
with neither an outline nor a "What it did" heading. The **left rail** is the
chapter outline (click to scroll), capped at 40 entries with a `+N more below`
for the same reason the runs collapse — a 78-chapter agent must not be 78 tab
stops; the **right rail** carries the tool histogram, the single `⋯ thought ×N`
pill counting the run's thinking blocks — one pill and never a row per block,
since this route serves no thinking prose to put on one — and the files touched
with their `w/e/r` counts, the first 40 with a `+N more` for the rest, under an
`all under src/` subheading when the server cut a common directory off them
(`filesPrefix`). Paths are cut from the FRONT (the file name is what tells two of
them apart) to a width measured against the rail *and* its ops column. Both rail
blocks are LABELLED when empty (`this agent called no tools`, `no files touched`)
rather than dropped, since a rail that disappears reads as one that broke. Under
1100px the layout is one column, the outline goes (27 chapter links above the
report would bury the thing the sheet was opened for) and the rail moves under
the feed.

**The Log** is the other layout, and it answers the other question: not "what was
this run about" but "what exactly did it do, in order". Every step is a row —
offset into the run, tool, summary, duration, output size — with the 28 things
the agent *said* as rows too, in the ribbon's narration colour and in the body
font (in the Story those are chapter headings, and the last of them is folded
into the report card). Nothing is collapsed: a 226-step agent is 226 rows.
Clicking one opens the same expansion the Story's rows do — the full input and
result from `/api/session-agent-step`, or the narration at full length rendered
as markdown — and it is literally the same node, carrying the same `data-step`
index, so the ribbon's ticks reach both layouts. **Filter chips** sit above the
list with live counts over the whole feed: `everything`, `narration`, one per
TOOL (`Bash 102`, `Read 30`, `Skill 2` — the verbatim name the right rail's
histogram uses), a combined `edit/write` (Edit and Write are one question, "where
did this change the tree", so they get no chips of their own — `NotebookEdit`
counts there *and* keeps its own chip, because the ribbon paints it in the edit
colour and a chip that meant something narrower than the colour it names sent a
reader clicking three edit-coloured ticks to two rows) and `errors`. **A
chip that would match nothing is not rendered at all** — a dead `errors 0` on the
96% of agents that had none would make its presence meaningless on the ones that
did. They are not capped either: censused over all 8,613 agent transcripts on
this box, the median agent produces 2 tool chips, p99 is 6 and the widest in the
corpus is 14, which wraps rather than walls — under 560px it stops wrapping and
becomes a one-line strip that scrolls sideways, since a sticky row costs its
height on every screen of the list and a 14-tool agent was spending 36% of a
390px scrollport on it. Each chip announces as `Bash, 73 steps` rather than the
run-on `Bash73` its two text nodes computed to, the row itself is a named group,
and a press is spoken (`4 of 226 steps · errors`) — including the involuntary
drop back to `everything` a ribbon tick causes. The chip row is sticky, because
which filter is in force is the whole explanation for a list that is four rows
long; the rows carry a `scroll-margin-top` sized to it, so a row Shift+Tabbed
back to is never underneath it. Clicking a ribbon tick while a filter is hiding
its step **drops the filter back to `everything`** and reveals the row: a tick is
the reader pointing at that step, which outranks a chip they pressed earlier, and
it is the one move that cannot fail whatever the step is. The **report card** is
in the sticky right column rather than at the top of the list — the list is the
thing being scrolled here, and a report that left the screen after the first row
would leave every later row with nothing to be read against — with the tool
histogram, the files touched and the delegation prompt under it. That column is
FIRST in the document and moved right by CSS, so reading and focus order put the
report before the 226 rows in every layout (it used to be focus stop 233 of 236);
under 1100px the CSS override goes and it simply stacks on top. It is the sheet's
one nested scroller — sticky content taller than the viewport cannot be scrolled
by the body — so it is a tab stop of its own, and its scroll position survives a
"show more" the way the body's does. The filter resets per agent (the chips are
built from that agent's own steps); the layout does not.

**The layout choice** persists through `pref.ts` — the app's only sanctioned
`localStorage` path — and deliberately **not** through the URL. The hash carries
which AGENT is open, because that is what a shared link is about; how you like to
read one is about you, so a link a colleague pastes opens on *your* layout rather
than re-deciding it for you. A reader with no stored preference, and a reader
whose browser refuses storage entirely, both get the Story: `readPref` answers
`null` for a miss and for a blocked origin alike, and `null` is not `log`. A
blocked origin costs the memory of the choice across a reload and nothing else —
the switch still works and the page honours it for its own lifetime. Both buttons
go dead for an agent with no readable feed, on the same predicate the ribbon
draws on: there is nothing to lay out either way, and a control that visibly does
nothing when pressed is worse than one that says why. Dead means `aria-disabled`
and not `disabled` — the reason is in the tooltip, and a `disabled` button cannot
be focused to read one — and while they are dead neither claims to be pressed,
since neither layout is what is on screen. The reason is the honest one for the
case: *loading the feed…* before the response lands, *couldn't load this agent's
feed* when the fetch failed, and only *no steps to lay out for this agent* once
the transcript has actually said so.

Narration lines and the report card are rendered **markdown** — headings (four
levels, four sizes), bold and italics (with markdown's tight-flanking rule, so
`2 ** 3 ** 4` is arithmetic), inline code, fenced code with its info string kept,
bullet and numbered lists that count from their own first number, links, pipe
tables held preformatted so their columns still line up, and `---` rules. Single
newlines inside a paragraph are KEPT as line breaks rather than folded into
spaces, because a bare list of file paths is the commonest shape in this corpus
and markdown's own rule collapses it onto one line. There is no markdown-to-HTML
step anywhere in this app and there must not be: transcript prose is untrusted,
and the standing invariant is that it never touches `innerHTML`. The parser
(`parseMarkdown` in `src/format.ts`, DOM-free and unit-tested) turns prose into a
token array whose payload is always literal text; the renderer (`renderMarkdown`
in `src/agentsheet.ts`) turns tokens into elements and TEXT NODES. `<script>` in
a report therefore arrives on screen as the eight characters someone typed. Only
`http:`/`https:` are ever recognised as links, so a `javascript:` URL in prose
stays prose. Every arm of the inline scanner is LINEAR — the link arm's class
excluding `[` is what took a 100k-bracket report from a 5.4-second frozen tab to
2.9 ms — and past 20,000 characters the renderer stops parsing and prints the
tail verbatim, so a 100k report is bounded work on the main thread and still
loses not one character.

**The ribbon** is the strip under that header: one tick per step across the
sheet's full width, coloured by what KIND of work it was (narration, bash,
read/search, edit/write, other — an error overriding all of them) and as tall as
the step took, `sqrt`-scaled so one four-minute step does not flatten the rest.
It is deliberately not the model palette the waterfall uses: two charts on one
page must not mean different things by the same colour. Clicking a tick reveals
that step where it lives in the layout below — in the Story, opening the run it
is folded into when it is a tool call, landing on the chapter itself when it is a
narration line, and on the report card for the one narration the fold drops; in
the Log, on its own row, dropping a filter that would have hidden it. `T` re-spaces the same ticks by REAL
TIME, which is where the idle gaps show. When there are more steps than the strip
has pixels the ticks BUCKET rather than clip — the caption says `1 tick = 3
steps` (`up to 3` when the last bucket is short of that), and the tick heights
scale to whatever height the strip actually has, so the phone layout's shorter
strip encodes the same durations rather than clipping them. A bucket takes the
colour of its error, or failing that of its
longest step; in time mode the ticks are merged until no two overlap instead,
because clock positions cluster wherever index buckets would not. An agent that
called no tools keeps its ticks and loses its legend to `this agent called no
tools` (its right rail says the same thing); an agent with no steps at all — or
one whose steps are on screen only as a "no steps to show" sentence — gets no
strip, rather than a strip of ticks that have nothing to reveal. The spacing choice persists across sheets and reloads;
`T`, like `J` and `K`, is the bare key only, so `Cmd`/`Ctrl`/`Alt` combinations
still belong to the browser.

`Esc` or the scrim closes it. `J` and `K` walk to the next and previous agent in
start order, wrapping; each step fetches that agent's detail and its step feed on
ONE request (`/api/session-agent?…&steps=1` — an agent that
filed a report is cached, the 30 most recently fetched of them, oldest evicted
first; one that is still running or whose transcript could not be read is
re-asked every time you open it, because either answer can change). The bound is
not decoration: a merged response now carries the step feed too, and the largest
on this box is 271 KB. The **arrow keys are not** those bindings — with
focus in the report, `↑`/`↓`, `PageUp`/`PageDown`, `Home`/`End` and `Space`
scroll it, which is the only way to read a 25,000-character report from the
keyboard; the sheet body is the one scroll container in the overlay. The
traversal set is every subagent of the session that HAS an agent id: a subagent
row can carry a null one (no transcript, no URL, nothing to open) and is
dropped, and the main-loop row is not in the set to begin with — it lives in
`main`, not `agents`, and its bar has never been clickable.

The open agent is recorded in the URL: `#/session/<sessionId>/agent/<agentId>` is
a shareable link straight to one agent's report, and Back/Forward within a
session moves the selection instead of rebuilding the page. A whole drill-down
costs ONE history entry, not one per bar, however many agents you walk through.
An id that names no agent of the session closes the sheet and drops the
`/agent/<id>` tail from the URL rather than leaving a link that reproduces the
dead end. Charts cap at 40 agent rows (the costliest kept) with a
`show all N agents` button for the rest; a deep link — or a `J` step — to a
capped-out agent drops the cap by itself.

**Timeline gutter.** Each row's label reads `gp · opus-5 · med` — the abbreviated
agent type in foreground ink, the model and (when it is worth printing) the row's
reasoning effort muted beside it. Abbreviations are **derived per session**, not
tabled: initials of a multi-word name (`general-purpose` → `gp`,
`claude-code-guide` → `ccg`), the first three letters of a single word (`Explore`
→ `exp`), a `/` kept as structure with each side abbreviated (`plugin/reviewer` →
`plu/rev`), a numeric suffix on collision (`git-push` → `gp2` in a session that
also ran `general-purpose`), and a hard 8-character cap, since a twelve-word
agent type would otherwise initial to a label wider than the gutter. Only a
session that **mixes** types gets the `gp = general-purpose` legend under the
chart; one that does not gets the statement once in the panel head instead:
`29 agents · all general-purpose · all medium effort`. Effort follows the same
rule — printed per row only when the head cannot state it once (the session
mixes levels, or part of the read failed), otherwise stated once up there — with
an `auto | always | off` toggle **beside the summary when there is something for
it to reveal**: a level on some row, or a row that will print `—`. A session
whose payload has not landed, whose read failed outright, or where every row read
through naming no effort has no toggle, because no mode would change what is on
screen. The choice persists in `localStorage`, and the whole line is capped to
what the 190px gutter can print (the model gives up characters first — the effort
segment is the honesty contract and never gets cut).

**A failed effort read says so, and there are four ways it fails** — silence in
any of them would be indistinguishable from "this session ran at no effort",
which is what silence MEANS here. Session-wide, in the panel head: an incomplete
main read (`effortUnavailable`, `main` omitted) says `effort unknown — transcript
only partly read`; `available: false` or a **rejected fetch** says `effort unknown
— no transcript read`. Per row: an agent absent from the payload's `agents` map
(its own transcript was unreadable) renders `gp · opus-5 · —` and says why in its
tooltip, and it **does not vote** on whether the session mixes levels — one
aged-out `agent-<id>.jsonl` out of 363 must not be able to turn a uniform session
into a mixed one. It does, though, make the session's read `partial`: a row the
payload cannot account for is an incomplete read whatever the envelope said about
itself, so the head stops claiming `all medium effort` and the `—` shows in
`auto` without the reader having to ask for it. (In `off` it is hidden like any
other segment, and under a session-wide `no transcript read` the head carries the
loss instead of forty identical dashes.) Every one of those decisions is a pure
function of the payload **and the rows the chart is drawing** in `src/format.ts`
(`effortVerdict`, `timelineHeadSummary`, `showEffortToggle`, `agentTypeAbbrevs`,
…) rather than in the renderer, because `webclient.ts` is DOM-bound and never
imported by the test suite. Before the payload lands the gutter simply has no
effort segment and no tooltip line — a request still in flight is not a failure;
the rebuild its arrival triggers is a full rebuild, never a patch into a
laid-out SVG.

**Chart geometry.** The page has no max-width, so every chart is *laid out* at
the width it actually has rather than drawn at a fixed size and stretched:
`chartWidth()` (`src/webclient.ts`) is the one source of that width, the viewBox
and the SVG's px width are the same number, and 10px axis text therefore renders
at 10px at every window size. Panels are built detached (a single
`app.replaceChildren` inserts them), where `clientWidth` is 0, so the first paint
estimates from the viewport minus the page's known chrome — halved, for a panel
that sits in one of the 50/50 rows — and a per-panel `ResizeObserver` re-lays the
chart out at the real measurement, immediately for that first correction and
debounced ~150ms for real resizes. Below 720px of usable width the older
behaviour still applies: the chart is drawn at 720 and scaled down to fit, rather
than laid out into a plot too narrow to hold its own gutters. A relayout REPLACES
the panel, so the timeline's rebuild path re-applies everything it paints
imperatively (the open agent and which of its blocks were expanded, the prompt
band, the in-window rings, the task snippets) and deliberately does not touch the
40-row cap. The daily/hourly bar chart caps its per-bucket *step* as well as its
bar width, so a 90-day chart fills the page while a short one stays at its 320px
floor instead of spreading four bars across the window.

**JSON API.**

Routes are dispatched from a `Map` keyed on path, then on method (`src/routes.ts`).
Two consequences worth stating, because one of them changed: an **unknown path is
`404 {"error":"not found"}`**, and a **known path asked with a method it does not
implement is `405 {"error":"method not allowed"}`** with an `Allow` header naming
the methods it does.

That 405 is a **behaviour change on every route, not just the six the if-chain
guarded.** Only those six (`POST /api/limits/calibrate`, `/api/heartbeat`,
`/api/attention`, `/api/event`, `/api/reaper`, and `GET /api/live`) carried the
method in their `if` condition, so a wrong verb on one of them fell through to
the bottom of the chain and answered 404 — those are the ones that went 404 →
405. The other 25 paths tested the path ALONE, so they answered **any** verb —
`POST`, `PUT`, `DELETE`, `PATCH`, `OPTIONS` — with `200` and the full payload,
as if it had been a `GET`. Those now answer 405 as well. Nothing in this repo
relied on it: no capture script, hook or client sends anything but `GET`/`POST`,
and the server never implemented CORS, so an `OPTIONS` preflight was never
answerable here in the first place (it got the 200-with-a-JSON-body that no
browser accepts as a preflight).

`HEAD` is dispatched as `GET` — the body is dropped on the way out — and `Allow`
names `HEAD` on the routes that do it. The exception is `GET /api/live`, which
refuses `HEAD` with a 405: its poll advances live-session state and can send a
push notification, so a `curl -I` or an uptime monitor must not run it. The
per-route 400/404/409 rules below are unchanged.

| Route | Returns |
|---|---|
| `GET /api/summary` | `{ host, generatedAt, allTime, today, thisWeek, thisMonth, unknownModel[] }` — all `Totals`, buckets in local time |
| `GET /api/projects` | `{ projects[] }` — per-project totals + `lastActivity`, `sessionCount`, `hosts[]`, `costThisWeek`, newest-active first |
| `GET /api/usage?project=&from=&to=` | `{ days[] }` — daily `Totals`, optionally filtered by project and inclusive local-date range. **No UI client since the Stats tab became window-scoped** (its all-time daily charts are gone); kept for external/`curl` use |
| `GET /api/sessions?project=&limit=` | `{ sessions[] }` — recent sessions with folded totals, newest first (default limit 50) |
| `GET /api/search?q=&kind=&project=&host=&from=&to=&limit=` | `{ generatedAt, query, match, approximate, candidates, candidateLimit, sessions[], reason? }` — **session-ranked** full-text search over `message_text` (see *Searchable transcript text* above). One row per session — `{ sessionId, project, host, latestMatch, snippetTimestamp, snippet, hits, exists, rank }` — ordered by the best (lowest) bm25 `rank` any of that session's matching text rows scored. `project`/`host`/`snippetTimestamp` belong to that best-ranked row; `latestMatch` is the session's NEWEST matching row, so the two dates usually differ and the snippet is dated by its own. **Returns raw prompt and model prose verbatim** in `snippet` — see the privacy note below — marking matched terms with `\u0002`/`\u0003` (`SNIPPET_MARK_OPEN`/`_CLOSE` in `src/search.ts`) and NOT `<mark>`, since a client that pastes HTML from it into the DOM has an injection bug on text copied verbatim out of transcripts. **`exists`** says whether the session has rows in `messages`: the two are filled by different passes, so a session can be searchable without being costable, and the client renders those non-navigable rather than linking the drill-down into a 404. **`q` never reaches SQLite** — it is re-tokenized (`[\p{L}\p{N}]+`, exactly what `unicode61` cuts) and rebuilt as **deduplicated** double-quoted phrases AND-ed together, so FTS5's operator vocabulary is inert (eleven of the twelve inputs a debounced type-ahead sends in its first keystrokes are FTS5 syntax errors raw) and a repeated-stopword paste cannot amplify one query into 67 doclists. Capped at 200 chars, never mid-surrogate; a query that tokenizes to nothing is a plain empty result, and one shorter than **3 characters** is an empty envelope carrying `reason` — a 200, not a 400, since a type-ahead necessarily passes through `s` and `st`. The trailing term becomes a **prefix** term only when its last TOKEN is ≥3 characters, matching the index's `prefix='3'`. **Bounded at 500 candidate rows** in `ORDER BY rowid DESC` — INSERTION order, near-chronological but not chronological, so read `latestMatch` for time. `candidates < candidateLimit` PROVES the match set was materialized in full, so the ranking and every `hits` are exact; more sets `approximate: true` and each `hits` is a floor. All facets are pushed INTO that scan, since filtering after sampling returns a false empty whenever the sample misses the filter. An empty facet means "any"; an unknown `kind` or an unparseable `from`/`to` is a **400** rather than a confident empty list; `from`/`to` take an ISO instant or a `YYYY-MM-DD` date expanded to the whole day, inclusive at both ends. `limit` clamps 1–100 (default 30) and is on SESSIONS. Reads through its **own read-only `Database` handle** on the same file, sharing no statement or transaction state with the ingesting writer, and answers **503, never a 500**, if that handle cannot be opened or the query fails. Live-DB p50: **2.2 ms** for a common 3-char prefix, **35 ms** for two words whose prefix exceeds 3 characters (past `prefix='3'`, the snippet pass dominates), **45–58 ms** for any facet matching nothing, which forces the walk through the whole doclist. `bun:sqlite` is synchronous, so those are milliseconds no other route runs in |
| `GET /api/session?id=` | `SessionDetail` — full drill-down for one session: harvested title, scope (project/hosts/activity span), folded totals and the per-model / per-hour / per-skill / per-MCP / per-agent-type slices. 400 without an `id`, 404 when the session has no messages |
| `GET /api/session-timeline?id=` | `{ sessionId, generatedAt, main, agents[] }` — per-session waterfall: the main-loop span plus one start-sorted span per subagent. Same 400/404 rules as `/api/session` |
| `GET /api/session-prompts?id=` | `{ sessionId, generatedAt, available, reason?, truncation: { byBytes, byCount }, filesMissing, preFirstPrompt?, costUnavailable?, prompts[] }` — every typed user prompt of one session (`{ timestamp, text, kind: "prompt"\|"command", truncated, cost }`), streamed on demand from the transcript files rather than the DB (which stores only the truncated title). **Returns raw prompt text verbatim** — see the privacy note below. Slash-command turns render as typed (`/commit and push`), `!`-mode shell turns as `! git status`. Caps: 100k chars per prompt (`truncated`), the most recent 500 prompts (`truncation.byCount`), 256 MB of input per request spent newest-file-first at WHOLE-file granularity — a file that does not fit is skipped entirely rather than cut mid-stream (`truncation.byBytes`, also set when a file fails part-way through and only what was parsed is returned). 400 without an `id`, 404 for an unknown session; every other shortfall is a 200 with `available: false` and a `reason` of `no-transcript` (no main-loop file indexed AND no `<sessionId>.jsonl` found next to the session's other files), `file-missing` (all files gone), `no-prompts` (read in full, nothing typed — common for bot-driven sessions) or `truncated` (empty list after a partial read). Each prompt also carries `cost` — the spend of the work that FOLLOWED it, `{ mainUSD, agentsUSD, totalUSD, totalTokens, messages, agentRuns }`, bucketed as `[prompt[i].timestamp, prompt[i+1].timestamp)` over the session's usage rows and split main-loop vs delegated subagents (`agentRuns` = distinct agent ids in the window). Rows older than the first prompt fold into the top-level `preFirstPrompt` bucket of the same shape. When the prompt list is incomplete in a way that could mis-bucket (`truncation.byBytes` or `filesMissing > 0`, but NOT `byCount`, which only sheds the oldest prompts) every `cost` is `null` and `costUnavailable: "incomplete-prompt-list"` is set instead of `preFirstPrompt`; a prompt whose transcript line carried no timestamp gets `cost: null`, and so does the prompt right before it (its window silently swallowed the undated one's work). A prompt whose window holds no rows at all reports `$0.00` — queued prompts (typed while the previous turn was still running) share one window, and the work lands on the LAST of them. `preFirstPrompt` and the whole row scan are skipped when there are no prompts, and the `no-transcript` early return carries neither `cost`, `preFirstPrompt` nor `costUnavailable` |
| `GET /api/session-agent?id=&agent=` | `{ agentId, prompt, result, toolCounts, available, reason?, promptTruncated, resultTruncated }` — ONE subagent's delegation prompt and final report, read on demand from that agent's own `agent-<id>.jsonl` (clicking a bar in the session waterfall fetches exactly one). **Returns raw prompt and report prose verbatim** — see the privacy note below. The transcript is found in any of the three on-disk layouts (session-nested, workflow-nested `wf_…`, flat project-level) by BASENAME; for the handful of agents with no file of their own, whatever file the agent's rows DID come from (usually a parent's main transcript) is filtered by `agentId`, with the launching `toolUseResult.prompt` as a last resort. `prompt` is the first substantive user line (a pre-warmed agent's `Warmup` line is not one), `result` the last assistant text (async agents sometimes have none), `toolCounts` a histogram of the agent's `tool_use` names. Both texts are capped at 100k chars independently (`promptTruncated` / `resultTruncated`). 400 without `id`/`agent`, 404 when the session has no rows for that agent (also the membership check — a few agent ids recur across sessions); everything else is a 200. `available: false` covers every file-level shortfall: `file-missing` (gone or unreadable) and `file-too-large` (a fallback file over the 256 MB budget — not worth streaming for one prompt). A readable file still yields `prompt: null` with `reason: "no-prompt-in-agent-file"` (the agent's own file records no task, e.g. pre-warmed) or `no-agent-lines-in-transcript` (the fallback file no longer holds a single line of that agent) |
| `GET /api/session-agent?…&steps=1` and `GET /api/session-agent-step?id=&agent=&step=` | The agent sheet's ACTIVITY FEED — what one subagent actually did between its prompt and its report. **Returns verbatim tool inputs and verbatim tool results** (full Bash command lines, `Write` bodies, `Edit` old/new text, and whatever a command printed) — see the privacy note below; this is the most exposing payload the server has. `?steps=1` is ADDITIVE on the row above: the response is that one byte for byte, plus `{ steps[], files[], filesPrefix?, errors, thinkTurns, textOmitted?, stepsReason? }`. The two halves are merged FIELD BY FIELD, not spread over each other: the row above stays authoritative for `available`, `reason`, `prompt`, `result` and `toolCounts` (both collectors build a tool histogram and they agreed on 297 of 297 real agents, so this is a tie-break rather than a correction), and the feed's own complaint rides separately as **`stepsReason`**. The two `reason` vocabularies are NOT the same set and answer different questions — `reason` is about the prompt and can say `no-prompt-in-agent-file`, which `stepsReason` never says; `stepsReason` is about the feed and is set ONLY when there is one (`no-agent-lines-in-transcript`, `file-missing`, `file-too-large`), so it is the field the client's "no steps to show" state keys on. Spreading them let one key serve both: an agent whose prompt was recovered from its launching `Task` call came back carrying that prompt AND `reason: "no-agent-lines-in-transcript"`. One route rather than two because the sheet needs both halves at once and the client caches the pair on a single predicate (`available` AND a non-null `result`); a steps-only response that dropped `result` would be cached forever as "this agent filed no report". Without the parameter — or with any value other than the literal `1` — the payload is unchanged, and both halves are read in ONE pass each over the same file, run together. A **step** is either `{ kind: "say", ts, text?, textChars }` (one assistant text block) or `{ kind: "tool", ts, tool, summary, input?, out?, outChars?, err?, durMs?, path?, outTok?, costUSD? }` (one `tool_use`); `summary` is the hand-written one-liner per tool (a `Bash` step's `description`, a `Read`'s basename) ported from the prototype, and a call whose result never arrived keeps its step with no `out`/`durMs`, because the agent still made the call. `outTok`/`costUSD` sit on the first step of each API TURN only, and a turn is one `message.id` — **not one transcript line**: the writer emits one line per content block, all repeating the turn's input/cache usage with `output_tokens` a stub until the last, so 101,901 of the 140,449 agent turns on this box (72.6%) span several lines and attributing per line re-charged the turn's cached input per block — 1.81× the true total across all 8,442 feeds here ($17,817 against $9,869), 7,546 agents overcharged and the worst by 33×. One charge per turn, at the turn's final output count; a turn that produced no step (thinking only) carries none. **`thinkTurns` is a response-level COUNT, not a per-step flag**, and it counts thinking BLOCKS — each of which sits on its own transcript line — rather than API turns; the field is defined in full on `AgentSteps.thinkTurns` in `src/transcripts.ts`, which is the one place that number is explained. `files[]` is `{ path, reads, edits, writes }` for each file the agent READ, EDITED or WROTE, most-CHANGED first — a tool that merely carries a `file_path` (a `NotebookEdit`, an MCP call) gets no row, since it would be a `0/0/0` one, though its step still carries its `path`. Paths are shortened server-side in two ordered passes: an agent's `…/.claude/worktrees/<name>/` root is cut off every path (the root ITSELF becomes `.`), then the longest common **DIRECTORY** prefix of what is left is cut and returned as `filesPrefix` (omitted when empty, and never `/` — the root is not a shared directory, and cutting it would turn `/etc/hosts` into a relative path naming a different file, which hit 757 of the 8,442 agents with a feed on this box, 9.0%). Directory, never character — a character-wise prefix turns `src/server.ts` + `src/store.ts` into `erver.ts`/`tore.ts`. The same shortening is applied to each step's `path`; the two are the only shortened fields, and a step's `input` still carries the absolute path verbatim. A real agent's 21 worktree files plus 6 scratchpad files therefore share no directory and 6 of 27 ship as full paths, by design. **Caps:** previews are 600 chars of `input` and 600 of result plus a truncation banner naming what was dropped (`… [8,400 more chars]`; `outChars`/`textChars` carry the true size), over a whole-response budget of 1M CHARS — UTF-16 code units, not bytes. The budget LATCHES: once it is spent, every later step keeps its skeleton (kind, timestamp, tool, summary, duration, sizes, error flag), loses only its previews, and the response says `textOmitted: true` — a per-step test would let a short preview reappear below a long one that was refused. `/api/session-agent-step` is the way back to the full text of any ONE step: same file, fresh read, `input` and result capped at 100k instead, `{ agentId, index, available, reason?, filesPrefix?, step }` with `step: null` for an index past the end (the file is still being written; that is an answer, not a bad request), and `filesPrefix` present for the same reason the list carries it — the step's `path` was cut by it. `step` must be **plain digits** (`/^\d+$/`) within the safe-integer range; `0x10`, `1e3`, `+5`, `-0`, `2.5` and padded whitespace are each a 400 rather than a silent answer about some other step. Both modes share the row above's file resolution, its two on-disk modes and its 400/404 semantics — including the third `available: false` path that carries NO `reason` at all (an unresolvable relative source key), which every consumer must tolerate. Measured over the real corpus, 21 runs each, whole file read every time: **6.9 ms p95** on the widest feed on this box (892 steps, 1.37 MiB, 1,785 lines) and **16.6 ms p95** on the largest transcript a click can reach (6.30 MiB, 972 lines, 0 steps — a main-transcript fallback), both for the merged `?steps=1` response |
| `GET /api/session-tools?id=` | `{ sessionId, generatedAt, available, reason?, mainToolCounts?, toolCountsUnavailable?, truncation: { byBytes }, filesMissing }` — histogram of the **main loop's** `tool_use` names for one session (`{ Bash: 41, Read: 12, … }`), streamed on demand from the same transcript files as `/api/session-prompts` but in its own pass — the drill-down fetches it when the collapsed **Session stats** fold is FIRST OPENED, never on page load, so it neither delays the page nor runs at all for a session whose stats nobody opens (once per page view on SUCCESS; reopening the fold does not refetch, but a failed fetch repaints the panel with a Retry button, so a transient error is recoverable without a reload). **Returns tool names verbatim**, including `mcp__<server>__<operation>` — see the privacy note below. Complements `/api/session-agent`'s per-agent `toolCounts`: lines carrying an `agentId` (a delegated agent's turns, inline in the main transcript of a handful of sessions) are excluded here and counted there instead, and replayed parent-session lines are excluded by `sessionId` (plus a uuid dedup across the file boundary when a session has more than one transcript file). An `isSidechain` line WITHOUT an `agentId` is deliberately kept: the parser attributes its usage row to the main loop, so its tools belong to the same panel as its cost. Same 256 MB whole-file byte budget as the prompt reader (`truncation.byBytes`, also set when a file fails part-way through and only what was parsed is counted). 400 without an `id`, 404 for an unknown session; `available: false` with `reason` `no-transcript` (no main-loop file indexed AND no `<sessionId>.jsonl` found next to the session's other files) or `file-missing` (every file gone/unreadable). When the read was incomplete in any way (`truncation.byBytes` or `filesMissing > 0`) `mainToolCounts` is **omitted** and `toolCountsUnavailable: "incomplete-transcript-read"` is set instead — a partly read transcript undercounts every tool with nothing in the numbers to show it. The `no-transcript` early return omits `mainToolCounts` too (`{}` would claim the main loop called no tools) and, like the prompts route's early return, carries no `toolCountsUnavailable` |
| `GET /api/session-agent-previews?id=` | `{ sessionId, previews }` — one collapsed line per subagent of a session, keyed by agent id: the label the timeline paints after each bar so a fan-out of forty identically-typed `general-purpose` rows says what each one was FOR. **Returns caller-written task descriptions and raw delegation-prompt heads verbatim** — see the privacy note below. Two sources, best first: the launching `Task`/`Agent` call's own `input.description` ("Review PR44: correctness"), joined to `toolUseResult.agentId` on the tool_use id across one pass over the session's main transcripts (the same 256 MB whole-file budget as the prompt reader); failing that, the head of the agent's own delegation prompt, head-scanned out of its `agent-<id>.jsonl` with the read stopping at the first prompt found and never going past 512k characters. Each line is collapsed to one line and capped at 200 chars. Only agents whose OWN transcript was found are prompt-scanned — the fallback file is a parent's main transcript, not worth streaming for a label. 400 without an `id`; everything else is a 200, and an unknown session, a missing file, a pre-warmed agent or a prompt in a shape we don't recognise are all simply ABSENT from `previews` rather than an error, because a bar with no label is the status quo. The drill-down fetches this after first paint and only when the session has subagents |
| `GET /api/session-titles?project=&limit=&chars=` | `{ project, titles }` — longer session titles than the stored ones, keyed by session id: the first typed prose line of each session, for the project page's **Sessions** tab. **Returns raw prompt heads verbatim** — see the privacy note below. `session_meta.title` is capped at 120 chars AT SCAN TIME and written `INSERT OR IGNORE`, so raising that constant would only lengthen titles for sessions ingested afterwards; this re-reads the line instead. One transcript per session, HEAD-scanned with an early exit at the first prose line and a hard stop at 256 KB — a few KB per session, not the ~100 MB file — over a pool of 8 sessions at a time. The file scanned is the session's **earliest-STARTING** main-loop transcript (`MIN(timestamp)`, see `sessionTranscriptFilesByStart`), NOT the newest-activity one `/api/session-prompts` reads first: the upgraded title must be the same prompt `session_meta.title` holds, only longer, or a resumed session's row would visibly change its mind about what it was when this lands. Caps: `limit` sessions clamped 1–200 (default 50 — the project page asks for 200, the same slice its list renders), `chars` clamped 60–2000 (default 300), with `…` appended only when a title was actually cut. Newest-active sessions first, same ordering and `project` scoping as `/api/sessions`. Never an error: a session with no typed prose line at all (bot-driven, noise-only), no main-loop transcript, or a file that has aged off disk is simply **ABSENT** from `titles` rather than present-but-empty — the row keeps its stored title, which is the status quo. The client fires this AFTER first paint and upgrades the rows in place, so it never delays the list. Measured on the busiest real project (1194 sessions): ~194 ms median at `limit=200`, of which ~130 ms is the limit-independent `/api/sessions` fold and ~65 ms the scans |
| `GET /api/session-extras?id=` | `{ sessionId, generatedAt, available, reason?, aiTitle, main?, effortUnavailable?, mainFilesRead, mainByBytes, agents, truncation: { byBytes }, filesMissing, filesRead }` — two facts the store does not carry, read on demand off one session's transcripts: **`aiTitle`**, Claude Code's own short session title (`type:"ai-title"` lines), which the drill-down uses as its H1; and the **reasoning-effort mix** (`{ high: 412, medium: 3 }`) for the main loop and per subagent, which the waterfall paints per row. **Returns Claude Code's own session title verbatim** — it summarises the prompts, so see the privacy note below. Neither ever becomes a column: a new column only carries data for rows scanned AFTER it exists, and backfilling means a cursor reset, which has corrupted host labels on this box before. Two cheap substring gates (`"type":"assistant"`, then the `"effort":"` key) then **`JSON.parse` on the survivors**, reading the entry's OWN top-level `effort` — NOT a regex over the raw line. A JSONL entry serialises `message` before its own `effort`, so the first `"effort":"…"` in a line is whichever one a tool_use INPUT nested inside `message` carried; measured over 1,202 transcripts, 17 assistant lines match the substring with no top-level effort at all against 176 that have one, and on one real session that fabricated an effort map for 9 of its 14 subagents whose true effort is none. The substring gates keep the parse affordable (16 non-assistant `result` lines in the same corpus carry the key and are dropped before parsing): on the effort-heaviest transcript, 1.2 MB parsed and ~2.3 ms; the pathological bound, every assistant line of the 103 MB transcript carrying the key, is 96 MB and ~103 ms. `sessionId` and the entry uuid come off the same parsed object (the corpus does also spell a top-level `session_id`, but never without a `sessionId` beside it). Lines carrying an **`agentId`** are excluded from `main` — the contract `/api/session-tools` documents, since a handful of sessions carry an agent's turns inline in the main transcript — and that exclusion is scoped to the main read alone, because every assistant line of an `agent-<id>.jsonl` carries an agentId of its own (8,815 of 8,815 measured) and applying it there would empty every per-agent map. `aiTitle` is the **newest** file's last title: within a file the last line wins, across files the first file to yield one keeps it, since the file list is newest-activity first. **Incompleteness is scoped PER READ, not per response** — `main` is keyed on the MAIN read alone (`mainFilesRead`, `mainByBytes`) and each agent entry on its own read, because `sessionAgentFiles` returns a resolved PATH rather than a proven-present file and one aged-out `agent-<id>.jsonl` out of up to 363 must not suppress a main-loop map that was read perfectly. So: `main` is **omitted** (never `{}`, which would claim the session ran at no effort) with `effortUnavailable: "incomplete-transcript-read"` when the main read fell short, and an agent whose own read fell short is **ABSENT** from `agents` rather than zeroed. `truncation.byBytes`, `filesMissing` and `filesRead` are sums across every read — diagnostics only, nothing is gated on them. Budgets: the same 256 MB whole-file budget as the prompt reader for the main transcript, and 8 MB **per agent file** (not a shared pool, which would be spent by whichever agents were read first); agent files are read over a pool of 8 at a time (`mapPool`), never one stream per agent, and one agent whose read THROWS is absent rather than fatal to the route. Same main-transcript fallback as `/api/session-prompts` — 123 sessions have no `agent_id IS NULL` rows while `<sessionId>.jsonl` is on disk. 400 without an `id`, 404 for an unknown session; `available: false` with `reason` `no-transcript` (nothing to read — answered BEFORE the agent pool runs, so it never burns up to 363 reads to say so, and carrying no `effortUnavailable`, there having been no read to be incomplete) or `file-missing` (a main transcript exists but nothing of it was counted — gone, unreadable, or over the byte budget, which `mainByBytes` tells apart). The client fetches this AFTER first paint, never in the initial fan-out, and rebuilds the timeline in place when it lands — only when the payload changes what the chart draws (an effort level to print, a read that failed and has to say so in the panel head, or a **row the payload cannot account for** — that last one is why the predicate takes the drawn row ids and not just the payload: an agent missing from `agents` is not a fact until you know a row expected it; see `effortChangesTimeline` in `src/format.ts`), since a rebuild that re-renders identical SVG costs the reader their focus. A REJECTED fetch is itself one of the three unavailable shapes and rebuilds too, so the head reads `effort unknown — no transcript read` rather than staying silent, which would read as "this session ran at no effort". Measured against the real transcripts (7 runs each, in isolation, every one with `mainFilesRead: 1` — a fast answer with `mainFilesRead: 0` would mean it read nothing): **96 ms median / 110 ms p95** on a 103 MB main transcript, **67 / 71 ms** on a 68 MB one reached through the fallback, **26 / 116 ms** on the 363-agent session, **10 / 26 ms** on an 11 MB session that actually carries effort data. The p95 is the first, cold request in each case. Note that those figures are this route IN ISOLATION, not the page's total transcript work: a real page load also streams the same main transcript for `/api/session-prompts` (in the blocking fan-out) and makes another pass over it for `/api/session-agent-previews`, and opening the Session stats fold adds `/api/session-tools` on top of that — all that moved with the fold is that the tools pass no longer runs on a page view nobody opens the fold on |
| `GET /api/models?project=` | `{ models[] }` — **all-time** per-model token/cost split, optionally for one project (`priced` flags the unknown-model bucket). `store.modelSplit()` has no time bound, so this route cannot answer a windowed question: the project page's window-scoped Model split comes from `/api/recent?project=` instead, and this one has **no UI client** — kept for external/`curl` use |
| `GET /api/agents?hours=` | `{ agents[] }` — token/cost totals per **subagent type** (plus `(main session)` / `(unknown agent)` buckets; the slices partition the grand total), optionally over a trailing window; backs the overview **Agents** tab |
| `GET /api/tags?kind=skill\|mcp&hours=` | `{ tags[] }` — token/cost totals per **skill** or **MCP server**. Overlapping slices (a message can carry several tags), so they do NOT sum to the grand total; backs the **Skills** / **MCP** tabs |
| `GET /api/limits` | `{ snapshot, fable }` — freshest realtime 5h/weekly limit snapshot across all hosts (with reset countdowns, `ageSeconds`, `stale`) and Fable-5 consumption over the weekly window |
| `GET /api/recent?window=&project=` | `{ window, projects[], models[] }` — recent usage over a rolling window (minutes; default 60, clamped 5–525600 — or the literal `weekly`, usage since the last weekly limit reset), broken down by project and, within each project, by model; backs the "recent usage by project & model" panel, and with `project=` the project page's **Stats** tab (its Activity totals, per-model bar and window-scoped model split all come from this one response) |
| `GET /api/recent-series?window=&project=` | `{ buckets[], models[], bucketMinutes, window, windowMinutes, sinceIso, generatedAt }` — the same window's usage as `/api/recent`, cut into time buckets: one `{ start, models: { <model>: { tokens, costUSD } }, messages, input, output, cacheRead }` column per slot, oldest first, backing the stacked **by model over time** chart on the overview and (with `project=`) on the project page's **Stats** tab. Same `window` vocabulary as `/api/recent`, and the bucket size is server-chosen from the resolved span by the ladder `/api/concurrency` shares (so the two charts' columns line up instant for instant). The grid is **dense**: idle slots are emitted as empty columns rather than skipped, and both ends are floored to the same origin the SQL groups by, so the newest column (the one containing `now`) is always present even while it is still filling. `models[]` is the window's per-model totals in cost-desc order — the client's legend and stacking order, so a model keeps one color and one vertical position across every column. `project=` scopes the whole series to one project, and a project-scoped series sums to that project's `/api/recent` total for the same window |
| `GET /api/concurrency?window=` | `{ window, windowMinutes, sinceIso, generatedAt, bucketMinutes, gapMinutes, peak, peakAtIso, spans, buckets[] }` — how many agents were working **at the same time** over a rolling window, backing the overview's "Agents working at once" panel. Same `window` vocabulary and the same server-chosen bucket ladder as `/api/recent-series`, so the two charts' columns line up. Derived entirely from `messages` timestamps (no new collection — it backfills over the whole corpus). An **actor** is a session's main loop or ONE subagent, keyed `session_id\|agent_id` (agent ids recur across sessions, so the agent id alone is not a key). An actor's rows are folded into working **spans** by a gap rule, NOT by MIN/MAX: consecutive rows more than `gapMinutes` (5 min, `ACTIVITY_GAP_MS`) apart open a new span, so a session idle for six hours is two spans and not one six-hour one. A span ends at its last row — never extended by a tail — so a lone row is an instant that still counts as one worker. Each bucket carries `peak`/`peakMain`/`peakAgents` — the highest number of spans overlapping any single INSTANT in the bucket, with the main/subagent split taken as one snapshot AT that instant, so the split always sums to the peak and stacks — plus `active`/`activeMain`/`activeAgents`, the distinct actors that touched the bucket at all (always ≥ `peak`, and much larger at wide bucket sizes: over a week, ~90 actors ran but at most ~11 ever overlapped). Rows are read from `sinceIso − gapMinutes` so a span straddling the left edge is joined across it rather than restarted |
| `POST /api/heartbeat` | Live-session ingress for `scripts/capture-session-heartbeat.sh` (see **Live sessions** below). Body is one condensed status-line blob, `{ host, sessionId, cwd, model, contextPct, contextTokens, sessionCostUSD, sessionDurationMs, sessionName, zmxSession?, capturedAt }` (~300 bytes; `zmxSession` is the `$ZMX_SESSION` the session runs under and is **omitted entirely** when there is none). Answers `{ ok, host, via, outcome }`, where `host` is the resolved dashboard host label, `via` is `alias`\|`db`\|`raw` and `outcome` is `accepted`\|`throttled`\|`over-capacity`. `host`/`via` are **null** on a throttled or over-capacity beat: those are decided before host resolution runs, precisely so a rejected beat never costs a DB lookup. **411** when `Content-Length` is absent, **413** above 4 KB (both checked on the headers, before the body is read; the bounded body drain that follows is time-bounded too, so a client that declares a length and then stalls still gets its answer — it just forfeits the connection), **400** for a body that isn't JSON or carries no usable `host`+`sessionId` (both must match `[A-Za-z0-9._-]`, ≤64 and ≤128 chars, validated at full length rather than truncated). Throttling (min 4 s per session) and the session ceilings (per host, and a global one — `host` is sender-chosen, so a per-host cap alone bounds nothing) answer **200** — they are normal steady state for an unauthenticated ingress, and a 4xx would only make senders retry |
| `POST /api/attention` | Needs-attention ingress for `scripts/capture-needs-attention.sh`, driven by Claude Code's **Notification** hook (see **Needs attention** below). Body is `{ host, sessionId, message, capturedAt }`. Answers `{ ok, host, outcome }` with `outcome` one of `accepted`\|`throttled`\|`unknown-session`\|`told-working`\|`told-idle`\|`gone`, and `host` the resolved dashboard label on `accepted` and explicitly **null** otherwise (same shape discipline as the heartbeat's early-outcome reply). A **separate endpoint** rather than a `kind` field on `/api/heartbeat`, for one load-bearing reason: `parseHeartbeat`'s counters are the input to the working/idle fold, and an attention body has none — routed through the beat path its *vanished* counters would read as movement (deliberately: a torn blob must not mask a real advance) and answer a permission prompt with a fabricated `working`. Same discipline as its neighbour otherwise: **411** without `Content-Length`, **413** above 4 KB (both on the headers, with the same time-bounded drain), **400** for a body that isn't JSON or carries no usable `host`+`sessionId` (same charset and lengths — the hook's `session_id` is the same id space as the heartbeat's, one CLI). `message` is optional and never fatal: a stamp with no usable message still turns the row red. Throttling (min 4 s per session) and a stamp for a session that isn't beating (`unknown-session` — the live layer only shows what beats, so there is no row to mark) both answer **200**, and so do three told-state outcomes. `told-working` drops an `idle_prompt` (the CLI's 60-second timer) against a session the hooks say is *still mid-turn* — but only while that claim is **corroborated**, by a live in-tool arm or a hook pulse newer than half the decay (`TOLD_WORKING_TRUST_MS`), since a turn whose `Stop` was lost sits told-working for ten minutes and would otherwise swallow the single `idle_prompt` that turn ever sends. `told-idle` drops the same timer from the other side: `Stop` already dated the idle exactly, and the timer fires after *every* turn, so letting it through painted every session anyone walked away from red — at the same sort priority as a session genuinely blocked at a permission dialog — and overwrote the row's true idle age. It applies only to an **authoritative, fresh** told-idle: never to an `inferred` one (the decay's guess), and never to one older than `TOLD_WORKING_TRUST_MS`, because the timer arrives 60 s after the `Stop` it belongs to, so an older verdict cannot be the one this timer came from and must not swallow it. Both overrides are narrow to the timer type — a `permission_prompt`, `agent_needs_input` or elicitation dialog is a **request**, and goes red in either told state. `gone` refuses a stamp for a **tombstoned** session, which has no row to mark and must not come back red. **No host resolution runs here**, so this endpoint can never cost a DB lookup: the label was already resolved by the heartbeat that put the session in the store |
| `POST /api/event` | **Told-state ingress** (live-agents v2) for `scripts/capture-hook-event.sh` — one Claude Code hook event, ~350 bytes. Body is `{ host, sessionId, event, source?, reason?, toolName?, toolSummary?, toolUseId?, agentId?, agentType?, agentTranscriptPath?, sessionTitle?, model?, cwd?, entrypoint?, pid?, capturedAt }`; `capturedAt` is the sender's clock in **milliseconds** and orders transitions *within* a session only (server receive order is the tie-break, and the server's own clock still governs staleness and eviction). Answers `{ ok, host, outcome, transition }` with `outcome` one of `accepted`\|`shed`\|`over-capacity`\|`suppressed`\|`ignored` and `transition` one of `applied`\|`stale`\|`ignored`. A `SubagentStop` with an empty `agent_type` — Claude Code's internal title/summary agent, which trails almost every `Stop` by ~2 s — answers `ignored` and is dropped **before the store is touched at all**: no record creation, no arming, no `lastEventIso` refresh, no watermark. **411**/**413**/**400** exactly like its two neighbours (headers first, bounded time-limited drain, full-length charset validation), and an unknown `event` name is a 400 — this server would have no idea whether it meant "started" or "ended". The rate ceiling is a **per-host token bucket** (~20 events/s sustained, burst ~40; the measured peak on both machines is 6/s), *not* the per-session floor the other two ingresses use: that shape would drop the `Stop` landing milliseconds after a turn's last `PostToolUse`, and `Stop` is what clears the in-tool set. `SessionStart`, `SessionEnd`, `Stop`, `UserPromptSubmit`, `PostToolUse`, `PostToolUseFailure` and `SubagentStop` are **exempt from shedding** outright — `UserPromptSubmit` because it is the *only* reliable clear for a denied tool call (which can end with no `Stop` at all) and for an ESC interrupt (which emits nothing whatsoever), and `SubagentStop` because it is the only event that removes an agent from the seen-set, and the flood that would shed it is by construction the delegation fan-out that filled it. `toolSummary` is **one scalar out of `tool_input`** — the command, the file path, the pattern — capped at 120 characters by the sender *and* re-sanitized (control characters, BIDI overrides) by the server, as is `toolName` — an MCP server names its own tools, and a BIDI override in the name reverses the display of the summary beside it; `tool_input` itself, like `prompt`, `tool_response`, `last_assistant_message` and `compact_summary`, never goes on the wire at all. `agentTranscriptPath` rides `SubagentStop` alone (gated in the sender, capped at 256) and for **cross-check only**: the agent id a finish is filed under always comes from the payload's `agent_id`, because ~8% of agents write to a flat project-level path that a path-shape rule would silently drop. A `SubagentStop` naming a typed agent this session has been seen running a tool call for writes an **exact `agent_types.finished_at`** (greatest-wins, alongside the shipped transcript-notification path — neither replaces the other); one with an empty `agent_type`, with an `agent_id` this session never ran a tool for, or with an id outside the scanner's `a` + 16 hex agent-id shape, writes nothing. The write is buffered for the ingest tick rather than done on the request path — see the agent-attribution section. `suppressed` is the row-creation rule: an event from a headless `claude -p` session (`entrypoint: "sdk-cli"`) that would create a *new* record is dropped, so scripted invocations can never consume the per-host session ceiling — and it is decided **before** the token bucket, the capacity precheck and host resolution, so a suppressed event costs no tokens, no eviction pass and no DB lookup. One `event` value is **not** a hook: `Reaped`, the PR 7 pid reaper's `gone` (see **The pid reaper** below). It arrives here rather than on an endpoint of its own so that `gone` obeys exactly the rules a gone-reason `SessionEnd` obeys — tombstone, terminal watermark that outranks straggler pulses, and revival by a *newer* `SessionStart`/`UserPromptSubmit`. It is exempt from shedding (a shed event still answers 200, so the sweep would delete the registry entry believing it landed), it never **creates** a record — a `Reaped` for a session this server has never heard of answers `{ outcome: "unknown" }`, a 200 no-op — and it never **arms** one, because armedness means the hooks told us and a sweep is not the hooks |
| `POST /api/reaper` | **Pass report** for the pid reaper, one per 60 s sweep. Body is `{ host, examined, reaped, refused, exemption }` (`exemption` one of `reboot`\|`no-claude`\|null); counts are clamped and an unknown `exemption` becomes null, a malformed `host` is a **400**. Separate from the `gone` events on purpose: a healthy pass reaps nothing and therefore sends no `Reaped` at all, so without its own report "twelve live sessions, all fine" and "the launchd job has been dead for a week" would be the same observation. The shell sweep also sends `unknown` (entries whose pid could not be probed — never reaped, and counted so a host whose `ps` is broken does not look like a quiet one) and `skipped` (registry entries past the pass's `MAX_ENTRIES` bound); both are accepted and ignored by the server, which stores only the five fields above. Surfaces as `lastReaperIso` and friends on `/api/live`. It touches no session record, so it skips the token bucket and the capacity precheck that guard the state path — but it is **not** diagnostics-only: a report is what grants this host the 24 h told-idle bound instead of the 90-minute one, so a forged one buys a day of retention for someone else's machine. Both its bounds are per-host maps (`ReaperReports`' 64 hosts, and the `host` charset check), which is why an unaliased sender cannot grow either without limit |
| `GET /api/live` | `{ generatedAt, staleAfterSeconds, toldIdleAfterSeconds, unaliasedHosts[], hosts[] }` — `staleAfterSeconds` is how long an **unarmed** row survives heartbeat silence (unchanged at 15 min, still fed from the same constant that governs rate-limit snapshot staleness, which is deliberately *not* redefined), and `toldIdleAfterSeconds` is its sibling: how long a row the hooks told us about survives with no events on a host whose **reaper is reporting** (**24 h** since PR 7 — raised from the interim 90 min now that the reaper removes a crashed session within one 60 s sweep, so the bound is the answer to a *broken* reaper rather than the thing sweeping ghosts), with `toldIdleNoReaperSeconds` the fallback bound (**90 min**) for a host that has no fresh reaper report — coverage is per machine, so the bound is granted per host and each host group reports the one it is actually living under — every session currently heartbeating, grouped by resolved host. Each host is `{ host, sessions[], signalLagSeconds, synced, attachBase, lastReaperIso, reaperExamined, reaperReaped, reaperRefused, reaperExemption, toldIdleAfterSeconds }`: the five reaper fields are that host's last **pid reaper** pass (see below) and are all `null` until one reports in, and the per-host `toldIdleAfterSeconds` is the told-idle bound that host has earned. A host with a reaper report but **no live sessions** still appears, as an empty group — otherwise "quiet host" and "host whose reaper died" would be the same picture — `lastReaperIso` exists because a healthy pass reaps nothing and would otherwise leave no trace at all, so it is what tells "ran, saw zero" apart from "has not run since Tuesday"; `reaperRefused` is the >50% safety valve having fired, which means the panel is knowingly showing rows the sweep believes are dead. `signalLagSeconds` is how late that host's DB-derived figures are (never 0 — even the dashboard's own ingest loop runs once a minute), and `synced` is true only for an rsync'd remote, which is the case the panel captions. `attachBase` is that machine's ttyd base URL from `config.liveAttach` (null when the config names none), the host half of the panel's **attach** link. Each session is `{ sessionId, project, projectPending, title, model, cwd, zmxSession, contextPct, contextTokens, sessionCostUSD, sessionDurationMs, lastHeartbeatIso, lastHeartbeatAgeSeconds, hooksFirstSeenIso, lastEventIso, inferred, compactionPending, toolName, toolSummary, state, stateSinceIso, attentionMessage, finishedHint, lastAdvancedAtMs, lastActiveAtMs, burnPerHour }`. **Breaking client-type change (live-agents v2):** `lastHeartbeatIso` and `lastHeartbeatAgeSeconds` are now **nullable**, and every blob-derived counter (`contextPct`, `contextTokens`, `sessionCostUSD`, `sessionDurationMs`) can be null on a row that has never rendered a status line — an *event-only* row, which is the normal state of an idle session on a host that emits no renders. Null means "this pipe has never delivered", never "long ago" or "free". `hooksFirstSeenIso` is when the hooks first told us about this session ("armed since") and `lastEventIso` when they last did — held apart deliberately, because a healthy all-idle host emits nothing for hours and a single field could not distinguish it from an unarmed one; `hooksFirstSeenIso: null` is an **unarmed** row, still running on the pre-v2 inference. `inferred` is true when a told-`working` row decayed to idle because every event that would have ended the turn was lost. `compactionPending` is true between a `PreCompact` and whichever of `PostCompact` / `SessionStart{source:compact}` / the next `Stop` closes it — the row's **compacting** chip, and since PR 8 the only thing that raises it (it replaced a chip that fired on "context ≤ 15% remaining", a guess at a threshold nothing here knows, on a number an event-only row does not report). `toolName` and `toolSummary` are the row's **tool tail** (`Bash` / `bun test`) — what this session's main loop is on, from its `PreToolUse`/`PostToolUse` events; both are null between turns, because `UserPromptSubmit`, `Stop` and `SessionEnd` clear them and a stale tool name reads exactly like a live one. A subagent's tool calls never write the parent's tail. `toolSummary` is served **unescaped** on purpose: the panel appends it as a text node, so escaping here would print `&lt;script&gt;` on the row. A session the hooks reported as **gone** is tombstoned *out of the payload* — `gone` is a removal, never a `state` value, and `state`'s three values are unchanged. `project` is the **stored, already-normalized** project of that session's rows — a session with none yet (brand new, or ingest hasn't caught up) gets a display-only cwd basename with `projectPending: true`. `title` prefers the blob's live `session_name`, then the harvested `session_meta.title`, then the cwd basename. `zmxSession` is the zmx/supacode session this row runs inside, as its heartbeat reported it — held to `[A-Za-z0-9._-]`, ≤ 64 chars, and **dropped rather than truncated or escaped** when it isn't (it becomes a `?arg=` in a URL, so a malformed name has no reading other than "not that session"); null both for a session that is not under zmx and for an event-only row. With the host's `attachBase` it is the panel's **attach** link, `<attachBase>/?arg=<zmxSession>` opened in a new tab — missing either half renders no link at all. `state` is `needs-attention`\|`working`\|`idle` from the state machine below, in that display precedence, `stateSinceIso` when that state began (**backdated** to the expiry instant when a session falls out of `working`, never set to the moment something noticed; for `needs-attention` it is the **stamp**, so the panel counts the age of the unanswered prompt). `attentionMessage` is the CLI hook's own sanitized, ≤120-char message while the session is waiting, and null in every other state; `finishedHint` is true for the first few minutes of an idle spell that ended a working spell of 5 minutes or more — a hint, never a claim that the session finished. `lastAdvancedAtMs` the last observed counter move and `lastActiveAtMs` the last moment ANY signal vouched for the session — **null on both means this server process has never seen it move**, which is a ghost, not a fresh idle. `burnPerHour` is measured $/h and is null for a session younger than 15 minutes, one with no ingested rows at all, and one folded away as long-idle (the server does not run the query for those). `agents[]` is the session's recently-active **subagents**, each `{ agentId, agentType, skill, description, model, state, tokens, costUSD, startedAt, toolName, toolSummary }` — see **Live subagents** below. `description` is the launching call's own label for the agent (`review:correctness`), from the forward-only `agent_links.description` column; null renders as nothing at all, and is routine for a synchronous agent that has not returned yet. An agent's `toolName`/`toolSummary` are its **own** tool tail, the per-agent sibling of the session's: a subagent's tool hooks carry the *parent's* `session_id` (which is why they may never write the parent's tail) but their own `agent_id`, so they are kept keyed by agent instead of dropped. Both are null for an agent on an unarmed host, for one whose `SubagentStop` has landed (the transition deletes the entry on the event's `agent_id` alone — outside the seen-set membership test, so a *re-delivered* `SubagentStop`, which finds no seen-set key the second time, still clears the tail; what does not clear it is a `SubagentStop` the **ingress** drops before any transition runs, i.e. one with an empty `agent_type`, Claude Code's internal title agent, which is not this agent's finish anyway), and for one nothing has been heard from for 30 minutes (`IN_TOOL_MAX_AGE_MS`, applied **on read**, since an ESC interrupt mid-tool emits no closing event at all). Sanitized and capped exactly like the session's tail, on ingress and again on the way back off the disk mirror; the map is bounded at 32 agents per session, least-recently-active evicted first |

`GET /` serves the HTML shell and `GET /app.js` the bundled client. `/api/models`
is an addition beyond PLAN.md B4's three named routes — it was the detail view's
model split, before that panel became window-scoped and moved to
`/api/recent?project=`; it now serves the all-time split to `curl` only.

**Privacy note.** `/api/session-prompts` returns prompt prose verbatim,
`/api/session-agent` does the same for a subagent's delegation prompt AND its
final report (whole-file prose from a transcript nobody expected to be served),
**`/api/session-agent?steps=1` and `/api/session-agent-step` go further than
anything else here: they return the subagent's tool calls and their results
verbatim** — full `Bash` command lines, whole `Write` bodies, `Edit` old and new
text, absolute file paths, and whatever each command actually printed, which for
a real agent routinely includes file contents and plausibly credentials that
happened to be in a file it read or an environment it dumped. The `files[]`
shortening is a READABILITY pass, not a redaction one: a step's `input` and `out`
still carry the untouched path and the untouched output, and the single-step
route lifts the cap to 100k chars on request,
`/api/session-agent-previews` returns one line of each subagent's task — the
caller-written `description`, or failing that the head of the delegation prompt,
which puts prose from every agent of a session in one response,
`/api/session-tools` returns the main loop's tool names — including
`mcp__<server>__<operation>`, which names the individual MCP operations a session
called and is more granular than the per-server totals `/api/tags` exposes —
`/api/session-titles` returns the head of every listed session's opening prompt
in ONE response (up to 200 of them, 300 chars each — longer than the stored
titles the same list already showed), `/api/session-extras` returns Claude
Code's own `aiTitle` for a session — model-written prose that SUMMARISES what
the prompts were about, so it leaks the subject of a session even where no
prompt text is served, **`/api/search` serves a `snippet()` of prompt or model
prose from ANY indexed session in one response and is reachable without knowing
a session id** — every other route above needs one, so this is the first that
lets a caller go looking rather than drilling down, and a search for a name or a
secret returns the surrounding text of every session that mentions it, the
session drill-down now renders all of it on screen (title, previews, full
bodies, the tools panel, and the per-agent panel under the waterfall), and the
server binds `0.0.0.0` with no authentication. That is an accepted trade-off for
this single-user tailnet deployment (the tailnet is the access control) — do not
expose the port to a wider network without putting real auth in front of it.

## Live sessions

Everything above is **retrospective**: transcripts land on disk, the scanner
ingests them, rollups read the DB. That pipeline can only ever show you what a
session already finished, minutes late. The live layer is the other half —
*which sessions are open right now, on which machine, in which project, costing
what*.

**The signal is Claude Code's hook events, not the status line.** That is a
change: v1 of this layer took the status-line blob as its liveness signal on the
belief that a session renders every ~10 s whether or not it is doing anything. A
probe on the Mac Pro measured **zero renders across a 21-minute idle window** —
the status line is a *repaint side effect*, so on a machine without
`statusLine.refreshInterval` set, an idle session emits nothing at all. State is
therefore **told**, not inferred: `UserPromptSubmit` means working, `Stop` means
idle, and a `PreToolUse` with no matching `PostToolUse` yet means a tool call is
still running, which is what holds a twenty-minute Bash call `working` while the
CLI emits nothing in the middle. The status-line heartbeat is **demoted to a
counter feed** — it still carries cost, context and the session title, and it no
longer decides anything — and the old counter/transcript inference survives in
two roles only: as the corroboration that holds off the decay, and as the sole
verdict for a session no hook event has ever reached.

Three provenances therefore reach a row, and the panel says which:

* **told** — the CLI's own events. Unmarked, because it is the exact case.
* **inferred** — told `working`, then every event that would have ended the turn
  was lost, so the dashboard decayed it to idle after ten minutes without
  corroboration. Marked `· inferred`.
* **unarmed** — no hook event has ever reached this session, so it runs entirely
  on the pre-v2 inference. Marked `· no hooks`. Armedness is tracked **per
  session, never per host**: pasting the hooks arms a machine going forward, so a
  host legitimately has both kinds of row at once.

Sessions the hooks report as gone (`SessionEnd` with `clear`, `logout`,
`prompt_input_exit` or `other`) are **tombstoned out of the payload** rather than
deleted — a straggler `PostToolUse` that raced its `SessionEnd` is then discarded
against the tombstone instead of resurrecting the session, and a newer
`SessionStart`/`UserPromptSubmit` revives it, because `claude --resume` reuses the
session id. **A heartbeat revives it too**, once one status-line render interval
has passed (`TOMBSTONE_REVIVAL_GRACE_MS`, so a beat already in flight when the
session ended cannot undo a correct tombstone): the status line only renders for
a session that still exists, so a beat after a spurious `SessionEnd{other}` is
the session contradicting it — and without that the row stayed hidden for the
whole TTL and then came back as a *new* record with none of its history.

1. **Capture.** `scripts/capture-session-heartbeat.sh` reads the blob on stdin,
   condenses it to ~300 bytes (`session_id`, cwd, model, context %, session cost,
   and `session_name` — the real session title, straight from the blob) and POSTs
   it to the dashboard's `/api/heartbeat`. It self-throttles with a per-session
   stamp file under `${TMPDIR:-/tmp}/claude-usage-hb-$(id -u)` (uid-suffixed, so
   a foreign owner in a shared `/tmp` can't silently disable the throttle) —
   **not** under `~/.claude/projects/`, where a file
   rewritten every 10 s would keep the rsync push job's idle guard from ever
   firing. Delivery is best-effort: a failed POST is dropped, with no retry and
   no spool file. A heartbeat is only meaningful until the next one arrives, so a
   queued one has nothing left to say; dashboard down ⇒ live panel empty ⇒ true.

2. **Install.** Run the host-agnostic installer on **every** machine, including
   the dashboard host:

   ```bash
   bash deploy/install-capture-scripts.sh
   ```

   It wires *both* status-line captures (rate limits + heartbeat), each behind
   its own idempotence guard, symlinks the third capture — the Notification hook's
   `capture-needs-attention.sh`, which it deliberately does **not** register for
   you (see [Rollout](#rollout-registering-the-notification-hook)) — and picks the
   transport for the host it's run on:
   `localhost` on the dashboard host, the mini's Tailscale IP from a push-only
   machine. The wire lines invoke the scripts **in the checkout** and redirect
   their output (`>/dev/null 2>&1 &`) — an inherited stdout would stall the
   prompt for the curl timeout whenever the dashboard is unreachable. It also
   follows a symlinked `~/.claude/statusline.sh` to the real file before
   rewriting it (dotfiles-managed status lines stay linked), and restores its
   executable bit (Claude Code silently renders *nothing* if the status line
   isn't executable). `deploy/enable-telemetry-macpro.sh` calls it.

   The `~/.claude/*.sh` captures it installs are **always symlinks** into the
   checkout, so `git pull` updates them — which means the checkout has to
   outlive the install. There is no copy fallback: installing from a throwaway
   clone leaves dangling links and an error per status-line render.

3. **Alias the hosts.** Add every machine to `hostAliases` in the dashboard
   host's `claude-usage.json` and restart the server:

   ```json
   "hostAliases": { "example-mini": "mini", "example-laptop": "macpro" }
   ```

   Without this the server falls back to the host that session's rows were
   ingested under (one indexed lookup, memoized with a TTL — including the "no
   rows yet" answer every brand-new session gives), and finally to the raw
   hostname, grouped on its own and reported in `/api/live`'s `unaliasedHosts`
   plus a startup-style warning in the log. A visible extra host group is a bug
   report; silently merging one machine into another's numbers is not.

4. **Serve.** `GET /api/live` returns the sessions grouped by host. The store is
   in-memory (mirrored to a small JSON file under `data/` so a restart doesn't
   blank the panel), latest-write-wins per `(host, sessionId)`, and **existence
   is decoupled from heartbeats**: a record can be minted by a hook event alone,
   with no blob and no heartbeat clock at all. Three eviction bounds apply
   rather than one — a **tombstone** goes after ~10 minutes (it exists only to
   match stragglers, and is the first thing shed when a host nears its ceiling),
   an **armed** record after **24 h with no events on a host whose reaper is
   reporting, or ~90 minutes on one where it is not** (reaper coverage is
   per machine — the dashboard host sweeps in-process, a push-only host needs
   its launchd job installed — so the bound that the reaper pays for is granted
   per host, and tightens again within ~10 minutes if a sweep stops reporting),
   and an **unarmed** record keeps the shipped 15-minute heartbeat-silence
   bound. **Staleness is measured against
   the server's receive clock, never the heartbeat's own `capturedAt`** — the
   senders are different machines with independently drifting clocks, and
   trusting their timestamps would let a skewed host pin a dead session alive.

The store is fed by unauthenticated endpoints on a tailnet address, so it is
bounded on both axes: a minimum interval per session (heartbeats) or a per-host
token bucket (events), and a ceiling on sessions per host, with excess
**dropped** rather than errored (see `POST /api/heartbeat` and `POST /api/event`
in the API table). Because told-idle rows are now retained for up to 24 hours
rather than 15 minutes, that ceiling is much closer than it was, so it degrades rather than
locking out: **a new session key is never refused while a tombstone or a
long-quiet ghost is holding a slot** — those are shed first, in that order. A
*working* session is never shed, so a flood of invented session ids still cannot
push the real sessions out. Headless `claude -p` sessions (`sdk-cli` entrypoint)
never enter the store at all: 95 of 127 sessions on a sampled Mac Pro day were
headless, and storing them hidden would have burned the ceiling on invocations
that live six seconds. `total_duration_ms` from the blob is wall clock — it advances
on every render whether or not the session is doing anything — so it is reported
as the session's age and is never a work signal.

### Working or idle: the state machine

A heartbeat only proves a session EXISTS. The status line re-renders every ~10 s
for every open session forever, so on the real corpus PR 0 measured **4 of 6**
beating sessions as days-idle ghosts — terminal tabs nobody had closed. What
separates them from live work is which of the blob's numbers MOVED between two
beats, so `src/livestate.ts` folds three signals per `(host, sessionId)`:

1. **Counter advance** (`sessionCostUSD`, `contextTokens`) — the primary signal,
   and the only one the heartbeat carries by itself. PR 0 measured these moving
   every ~7-10 s during streaming work, p95 gap ~62 s, hence a **90 s working
   window** (`WORKING_WINDOW_MS`). Deliberately **not** `total_duration_ms`,
   which is liveness for the status line rather than for the session.
2. **Transcript growth**, from the DB — the newest **main-loop** `messages` row
   for the session (`agent_id IS NULL`). This covers turn boundaries and
   sessions whose heartbeats went missing — it does **not** rescue a single long
   tool call, because a 30-minute `Bash` writes one `tool_use` row when it starts
   and one `tool_result` row when it ends and nothing in between. Long-tool
   false-idle is a known, accepted gap for a tool the main loop runs.
   The main-loop scoping is load-bearing: a subagent writes its rows under its
   **parent's** `session_id`, so an unscoped `MAX(timestamp)` fires this signal
   on exactly the rows that fire signal 3, at the same lag — the two were one
   signal wearing two hats, and the delegation case below was covered by
   accident rather than by design.
3. **Running delegated agents** (`runningAgentCount`) — how many of the session's
   subagents `agentLiveState` currently calls `running`. A session whose work is
   entirely delegated moves no counters and grows no main transcript while its
   subagent runs, so with signal 2 scoped to the main loop this is the **only**
   thing that keeps it out of a false `idle`.

Signals 2 and 3 may only ever **extend** `working`; their silence is never
evidence of idleness, because DB-derived signals are late by construction. Each
host therefore carries a **signal lag** allowance added to the window for those
two signals only: ~150 s for an rsync'd remote (push + ingest + margin) and
~75 s for the dashboard's own machine, whose ingest loop still only runs once a
minute. The map is derived from the ingest roots (`signalLagByHost`), with bare
string roots — positional arguments and the no-config default — treated as this
machine; a host the roots don't name gets the conservative remote allowance.
Transcript timestamps more than 30 s in the **future** are discarded as clock
skew rather than read as evidence, or a host whose clock ran ahead would pin
every one of its sessions `working`, ghosts included.

**Where the fold happens is as load-bearing as what it decides.** The counter
signal folds on the **ingest path**, once per accepted heartbeat, because it
needs nothing but the beat; the DB/agent signals fold at **poll time**, because
that is the only place they exist, and re-age the counter window against the
current instant on the way through. Doing all of it at poll time froze every
session's clock whenever no browser was open — the first poll after a gap dated
a long-dead session `working` from *now*, which the client's `document.hidden`
guard turned into a fresh "working 0 s" on every tab refocus. Two rules follow
from the same concern: a flip to `idle` is **backdated** to the instant the
window expired, and a session nothing has ever observed moving reports
`lastActiveAtMs: null` rather than a fabricated age — the panel renders those as
indefinitely *quiet* and folds them away on the session's own wall-clock age.

The panel itself collapses anything idle for more than **30 minutes** into one
expandable line per host, and the server skips the per-session burn query for
exactly those sessions (it walks the session's whole row history — the timestamp
range is a post-filter on `idx_messages_session`, not a bound inside it). The
`$/h` **burn column** (see *The money rail* below) is measured over a 15-minute
slice shifted back by the host's signal lag, so a pushed remote's structurally
un-ingested tail doesn't drag the rate ~17 % low and then multiply that error
into the "% by reset" projection.

### The money rail

Every row of the panel ends in the **same four fixed columns** — cost, `$/h`
burn, `% by reset`, `% ctx` — so the money reads straight down the page instead
of starting at a different x on every line. They were a flex tail of pills until
live-nesting PR 3, which put each figure wherever the rest of the row happened
to end.

The tracks are **fixed `ch` widths** (`12ch 11ch 13ch 8ch`), never `auto`: an
auto track sizes to its own row's content, so a parent's `$12.44` and a child's
`$0.42` would size two different columns and stop lining up. They are the one
thing on the row that never grows and never shrinks, and **every row draws all
four cells even when it has no figures for them** — a parent with no burn yet, a
subagent (which fills only the cost cell), the `main loop` row (whose four cells
are all empty, and which needs the rail purely as the right boundary its tool
tail would otherwise run straight past), and an idle ghost. A rail that dropped
its empty cells would slide the next figure one column left, which is the single
failure this structure exists to prevent.

Widths are measured, not guessed. A track's `ch` resolves against the **rail's**
11px font while the cost cell renders at **13px/650**, so the widest figure on
the row is sized in the narrowest font on it — the first cut of this rail gave
cost `8ch` (55.4px) for a `$1,234.56` that needs 68.6px, and it spilled. Each
track now clears its widest reachable content by ~5px or more: cost fits
`$12,345.67` (77.2px in 83.1px), burn fits `$1,234.56/h`, `% ctx` maxes out at
`100% ctx`, and `% by reset` carries the widest slack because the projection is
**uncapped** and has no ceiling to size against. All four cells are `nowrap`: a
grid cell that wraps doesn't overflow, it breaks the figure over two lines and
doubles the row height.

A **zero** cost is muted on parent and subagent alike — same figure, same
column, so it must not read as two different numbers depending on which row it
sits on.

### The subagent tree

A session and everything it delegated to render as **one block**: the session's
own line, then a `main loop` row carrying its tool tail, then one indented row
per subagent (dot, type, **launch label**, model, age, that agent's own tool
tail, cost). They used to be pills on the session's line, four at most, and they
took the width the title needed — a 60-character title was cut to 30 by a
fan-out nobody could read anyway. Running agents sort ahead of finished ones,
then by start time (as a **timestamp**, not lexically), then by id.

The **launch label** is what the launching call asked that agent to do
(`review:correctness`, from `agent_links.description`) — the only cell that
tells three simultaneous `opus-finder · Opus 5` rows apart. It renders as
nothing at all when absent, never as a placeholder.

**Two cells on a child row shrink, and they take turns rather than sharing.**
The **tool tail** gives way first and all the way to nothing; only once it is
gone does the **launch label** begin to shorten. That is a lopsided
`flex-shrink` (1000 against the label's 1) and not the default pair of 1s,
which splits the missing pixels between the two in proportion to their base
widths and truncates *both* — measured at 1100px with a 64-char label beside a
115-char tail: the tail cut to 272px against a label-less sibling's 425px, and
the label still only 145px of the 326px it wanted. With the priority in place
the same row keeps its label whole at 326px and lets the tail go to 92px. The
label is the row's identity; the tail is 120 characters of someone else's
command line, and it is the same priority the parent line already applies to
its own. At ~900px and below the tail is fully collapsed and the label
ellipsises in turn (218px at 900, 18px at 700), down to zero width at ~650px
where every flexible cell on the page has already given up — it never
overflows, and its full text is in the span's own tooltip and in the row
tooltip at every width.

**The parent line is three cells**, in this order and no other:

1. **`.live-main`** — who the row is: state dot, project, title, model pill,
   age. It takes the leftover width (`flex: 1 1 0%`), and the **title** is the
   one thing in it that ellipsises. Everything beside the title has a ceiling so
   there is leftover to take: the **model pill** is capped at `20ch` (`Opus 5
   (1M context)` fits in full; anything longer ellipsises with the whole label
   in its tooltip) and may not wrap — an `Opus 5 (1M context)` breaking over two
   lines is what made the shipped row twice as tall as it needed to be. The
   **project name** is capped *and* allowed to shrink away: it used to be
   `nowrap`, unshrinkable and unbounded, and `meadow-contribution-beregning` is
   190px taken straight off the title. A ceiling alone did not fix that (`20ch`
   of the inherited 14px is 186.6px — it cut 3px), so the cell gets `min-width:
   0` too and contributes **nothing** to the row's minimum; the untruncated path
   is in its tooltip. The whole cell **clips** rather than overlapping, for the
   widths below where even that is not enough: the dot, a `12ch` title, the
   model pill and the age are a hard **294px** floor, and without a clip they
   spilled onto the markers and the rail.
2. **`.live-marks`** — what qualifies the row: the `compacting` chip, the
   honesty markers (`· inferred`, `· no hooks`), the waiting session's own
   message or `· probably finished`, then the tool tail. Nothing in it is a
   number. It is capped at **32 %** of the row, or it would claim its full
   content width before main saw a pixel (an auto flex-basis settles ahead of a
   zero one — measured: a long attention message left the title 90px and took
   703px). 32 % is what keeps main's 294px floor inside the row at 1100px, with
   ~30px to spare; at 40 % it is 50px short and the boxes overlap. It clips
   **from the right**, which is why that append order is a
   priority order: the chip explaining a stalled session must not be the first
   thing the row drops, and the tool tail — 120 characters of someone else's
   command line, whose first word is the tool's name — is the right thing to
   lose first.
3. **`.live-rail`** — the four money columns above.

The `main loop` row is **unconditional** once the tree renders — it is drawn
even when the session's own tail is null, with an em dash in the tail cell.
Gating it on the tail made it blink in and out on the parent's turn boundary
(the tail is null between tool calls), which shifted every agent row under it up
one line mid-poll and sent a click aimed at row N to row N−1.

**The whole tree folds, per session**, behind a ▸/▾ **twisty** at the head of the
parent line — the same glyphs the idle fold uses one level up. Its default is
the state of the session's agents, not a constant: a fan-out with **anything
still running** draws open, one that has **entirely returned** draws collapsed,
because the panel's job is the sessions doing something and a finished fan-out
is history. Touching the twisty overrides that for as long as the session lives.
The default is affordable only because expanding does no work — every agent row
is already in the payload. Its **hit box is the full height of the row**, not
the 15px of the glyph: everything else on that line navigates, so a press that
lands a few pixels high used to cost the reader the page they were on.

A **collapsed** block renders exactly like a session with no agents plus one
chip: `3 agents · 2 running`, accented while anything runs and muted once
nothing does, with the session's own tool tail back on the parent line and no
`main loop` row. The chip is a **status indicator, not a second control** — it
sits inside the parent row, so clicking it opens the session like the title
beside it; the twisty is the only thing on the row that toggles.

The state behind it is a `Map<sessionId, boolean>`, and the map is the point:
absent means *untouched, follow the default*, `true` and `false` mean the reader
chose. A membership Set could not tell "absent because untouched" from "absent
because collapsed", so a collapsed block whose session still had a running agent
would re-open on the next 10 s render — the reader's click undone by the poll,
four times a minute, on exactly the sessions worth collapsing. (The idle fold
gets away with a Set because its default is uniformly closed.) It is pruned
against every payload alongside the `+N more` set, so a recycled session id
follows the default rather than inheriting a stranger's collapse, and the toggle
repaints through the registered `repaintLive` — the poll is otherwise the only
renderer, and a click would look dead for up to ten seconds.

Three things return a block to *untouched*, and between them a choice cannot
outlive what it was made about. The session leaves the payload. **The session
reports no agents at all** — the wave boundary: the choice was made about a
fan-out that has since been torn down, the collapsed block draws no twisty while
it has nothing to fold, and a brand-new fan-out hours later must not start
silently folded. Or the reader **toggles back to what the default would have
given anyway**, which is an undo rather than a new standing order: without that,
collapse-then-reopen turned "untouched" into a permanent `true` and the block
went on drawing a finished fan-out for days. A **one-poll flicker** — a payload
that momentarily reports zero agents for a session that still has them — is
therefore enough to reset the choice; accepted, because the same flicker already
re-renders the block flat for that poll, and the alternative is state that
outlives its subject.

The first **6 agent** rows show and the rest collapse behind a `+N more` row
that expands in place — the cap counts agents only, so a session with a main
loop and 6 subagents draws 7 rows before anything collapses. Expanding is itself
capped at **40** rows; past that the row reads `show fewer · N not shown` rather
than truncating silently. A session that shrinks back under the cap **forgets**
its expansion (there would be no `+N more` row left to collapse it, and it would
otherwise re-expand by itself the next time it fanned out) — including while its
tree is **collapsed**, which is the one shape where the reader can see neither
the rows nor the `+N more` row that would clear it. That state is otherwise
independent of the twisty's: collapsing a block does not throw away which of its
agents the reader asked to see. A **folded** ghost keeps its one line, renders no
tree and gets **no twisty** — the fold wins — and a session with no agents keeps
the shipped one-line shape with its tail on the session line.

**The twisty's column is on every session row**, though, whether or not that row
has a control to put in it: a session with a tree gets the twisty, one without
(including a folded ghost, and one between fan-out waves) gets an inert slot of
the same 12px. Every session therefore starts at the same x and only real
children indent past it — the same rule the money rail applies to the right edge,
and the same idiom the projects tree uses for its own twisty. While the column
was conditional, a session that happened to be delegating sat 20px right of one
that wasn't, and adjacent sibling sessions read as parent and child: on a real
panel `muninn` rendered as an apparent subagent of the unrelated
`meadow-e2e-tests`, its name 2px from its own children's and 20px from its
siblings'. The slot carries no `data-twisty`, so it is invisible to the click
routing below, and `pointer-events: none`, so a click in that column belongs to
the row.

**A child row hangs under its parent's name.** The subagent indent is 36px,
which puts a child's dot at the same x as the project name on the session line
above it — so a fan-out reads as belonging to the session whose name it starts
under. It was 24px, a 4px step against the parent's dot, which was legible only
because the ├/└ connector, the smaller dot and the cost-only rail were carrying
the nesting; once the gutter above made the panel's left edge uniform, that 4px
was the only containment signal left on the page. The connector's vertical rule
stays put at the twisty's column whatever the indent is — that is what makes it
read as descending from the control — so the elbow's horizontal tick is what
widens to reach the deeper rows.

The block is also the **click target**, and that is not a detail. The panel is
re-rendered every 10 s and `swapLivePanel` keeps the node of every session still
present, copying the fresh children into it — so a block keeps the handler it
was created with for as long as its session lives, while its contents are
replaced wholesale. There is therefore exactly **one** handler shape, bound to
the block, for every session on the panel whether it has agents or not: a
session rendered flat that later fans out would otherwise keep a "go to the
session" handler and send every click on its new children to the parent. The
handler routes **positively**, and **controls before links**, in this order:
`[data-twisty]` opens or closes the session's tree (and navigates nowhere — it
reads the state it is toggling off the element's own `data-twisty`, never
recomputing it from the payload the block was born with, which the swap does not
refresh), `[data-more]` toggles the cap,
`[data-agent]` opens that agent's drill-down, `[data-parent-row]` opens the
session, and anything else (a press that straddled a swap and released on the
block itself) is **dropped**. The order is load-bearing: every branch matches
with `closest`, so a control drawn *inside* an agent row matches both selectors,
and testing the row first would navigate away from a button whose only job is to
toggle. The inverse rule — navigate unless the target is a child — is what would
turn a straddled click into a wrong one. Child rows never carry `data-session`:
a second one per session would collide in the swap's keep map. The swap defends
itself against that anyway, since the id comes from a payload this dashboard
does not author — a **duplicated** `data-session` drops out of the keep map
entirely, so both rows render fresh and the worst case is a lost node identity
rather than a row deleted from the page.

### Needs attention: the red dot

The state machine above can tell a *busy* session from a *quiet* one. It cannot
tell a quiet session that finished from a quiet session that is **blocked on
you** — both have frozen counters and a frozen transcript, which is exactly the
case where looking at the panel is least useful and most tempting.

Claude Code has a hook for precisely that moment. The **`Notification`** hook
fires when the CLI needs the human: a permission prompt (*"Claude needs your
permission to use Bash"*, raised once the prompt has gone **6 seconds**
unanswered — answer faster than that and no hook fires at all) and a turn left
waiting for input past the idle timeout (60 seconds by default, and
configurable). `scripts/capture-needs-attention.sh` reads the hook's JSON on
stdin and POSTs `{ host, sessionId, message, capturedAt }` to `/api/attention`;
the session's row goes **red**, sorts to the top of its host group, and shows
`waiting 3m` plus a short excerpt of the hook's own message.

**The idle timer is the exception, on an armed session.** Its notification
(`idle_prompt`) fires 60 seconds after *every* `Stop`, so it cannot tell a
session that stopped to ask you something from one that simply finished — and
once the hooks tell us the session is idle, `Stop` has already dated that
exactly. Letting it through turned every session anyone walked away from red for
half an hour, in the same colour and at the same sort priority as one blocked at
a permission dialog, and overwrote the row's true idle age. So a told state
outranks it in both directions (see `/api/attention` above), and **red now means
the CLI is asking for a human**. Sessions with no hooks keep the timer, since
there it is the only signal there is.

**Not every `Notification` is a request.** The same event carries informational
notifications — `agent_completed` (*"code-reviewer finished"*), `auth_success` —
and a stamp for one of those would paint a *working* session red, top of the
panel, unfoldable for half an hour: the exact inversion of the distinction this
feature draws. So the subscription is filtered twice. The hook's `matcher` tests
`notification_type` and names only the request-shaped ones
(`permission_prompt|idle_prompt|agent_needs_input|worker_permission_prompt|elicitation_dialog|elicitation_url_dialog`
— an exact alternation, which is the CLI's fast path), and the capture script
re-checks the type itself and exits 0 silently on anything else, so a matcher
loosened back to `"*"` by a merge or an older snippet cannot restore the bug.

**Clearing it is the hard half, because nothing fires when you answer.** There is
no counterpart hook, so the stamp is cleared by *evidence that the session moved
again*:

- a **counter advance** on a heartbeat, *latched* and acted on at the first fold
  15 s or more after the stamp (`ATTENTION_CLEAR_GRACE_MS`) — the tool call that
  *raised* the prompt cost tokens, so the beat that straddles the prompt
  routinely carries an advance from the work that led to it, and clearing on that
  beat made the red dot live for less than one heartbeat period. The grace delays
  when the advance is *acted on*; it never discards it, or a prompt approved in
  the first few seconds (advance, then quiet) would leave the row red until the
  30-minute backstop;
- **main-transcript growth** stamped more than 30 s after the prompt. This is an
  instant-vs-instant comparison, so it is naturally lag-tolerant: a Mac Pro's
  answer row carries the moment it was *written* and clears the dot whenever it
  eventually lands, ~2.5 min later. The 30 s is `MAX_SIGNAL_SKEW_MS` of margin,
  because the row's timestamp is the *remote's* clock and the stamp is the
  server's — a host running a few seconds ahead would otherwise have the prompt's
  own `tool_use` row answer the prompt;
- **30 minutes** (`ATTENTION_STALE_MS`), the backstop for a prompt answered on a
  machine whose heartbeats then stopped (terminal closed, laptop shut). Remote
  *silence* never clears a stamp — only this bound does.

Two consequences worth stating outright. A needs-attention session is **never
folded away**, however long it has been quiet: quiet is the point, and the fold
exists to hide ghosts. And because a forgotten stamp would then own the top of
the panel forever, the stale bound is deliberately the **same 30 minutes** as
`IDLE_FOLD_MS` — a decayed stamp lands in the collapsed idle line in one step,
rather than sitting amber for another half hour first.

### Probably finished

A session that was `working` for more than **5 minutes**
(`FINISHED_HINT_MIN_WORK_MS`) and then goes quiet gets a transient
`finishedHint`, rendered as a muted `· probably finished` next to `idle 2m`. It
is a **hint**: nothing in the transcripts says a session finished, so this is the
*shape* of a finish (a long working spell that ended), shown for the first 5
minutes of the idle spell (`FINISHED_HINT_WINDOW_MS`) and then dropped.

The window is counted from the **backdated** instant the session went quiet, not
from when anything noticed, so a session that finished twenty minutes ago while
no browser was open does not announce itself as freshly finished at the next
poll. Anything below the 5-minute floor is an ordinary turn boundary — a session
flips working/idle several times a minute in conversation, and hinting on each
would make the marker mean nothing. No sound, no push: the marker is on the page.

Two idle flips deliberately earn **no** hint. A session tombstoned by a
`SessionEnd` (a `/clear`, a logout, a closed terminal) did not *finish* — it
exited, and its row leaves the payload in the same fold, so the hint would point
at nothing. And an idle reached by the **decay** (`inferred`) is the dashboard
admitting every event that would have ended the turn was lost: it fires ten
minutes after whatever really happened and cannot tell a finish from a kill. The
row still says `· inferred`, which is the honest statement; a "probably
finished" push is not.

### Forwarding the two events (`notifyCommand`)

The panel is a page you have to be looking at. The two states above are worth
knowing about when you are *not*, so an optional config field forwards them:

```json
"notifyCommand": ["/opt/homebrew/bin/terminal-notifier", "-title", "Claude", "-message", "check the dashboard"]
```

```json
"notifyCommand": ["/usr/bin/curl", "-sS", "-X", "POST", "-d@-", "https://ntfy.sh/my-private-topic"]
```

**Absent by default — nothing is forwarded unless you set it.** When set, the
server runs the command on two transitions (a stamp being set, and a done-hint
being armed) with a one-line JSON payload on **stdin**:

```json
{"event":"needs-attention","host":"macpro","sessionId":"7f1c…","project":"/Users/rune/source/private/claude-usage","title":"live agents pr4","message":"Claude needs your permission to use Bash","at":"2026-07-28T18:22:04.881Z"}
```

Four properties, each a way this could otherwise hurt the thing it observes:

- **An argv array, run with no shell.** The payload goes in on stdin, so there is
  no string for a session title to be interpolated into — a session named
  `; rm -rf ~` is a seven-character title and nothing else. A string field would
  need `sh -c` to be useful, and `sh -c` would make every session name on the
  machine a command injection. This is why the config validates the field
  eagerly at load rather than at the first prompt at 2 am.
- **Never on the request path.** The child is spawned and forgotten; nothing
  awaits it, and a missing binary or a non-zero exit is logged and swallowed
  (and a spawn that never happened costs no rate-limit slot, so a transient
  failure doesn't also suppress the next event). A wedged child gets SIGTERM at
  10 s and SIGKILL a second later — a kill the child can decline is not a bound.
- **Rate-limited per session per event** (one every 3 minutes,
  `NOTIFY_MIN_INTERVAL_MS`), on top of the state machine only firing on
  transitions. The failure mode it prevents is a phone that buzzes twelve times
  in a minute, which is how a useful notification becomes one you turn off.
- **Fired from every fold path**, not just the poll — a notification you only get
  while looking at the page is not a notification.

The `ntfy` example above is the whole integration: `-d@-` posts stdin as the
message body. For a friendlier phone notification, pipe it through `jq` in a
two-line wrapper script and point `notifyCommand` at that.

### Rollout: registering the Notification hook

The hook is **not** installed automatically. `~/.claude/settings.json` is
user-owned and shared with every other tool that writes it, so
`deploy/install-capture-scripts.sh` symlinks the capture script and then
**prints** the snippet — with this machine's absolute path and URL already
filled in — for you to paste:

```json
{
  "hooks": {
    "Notification": [
      {
        "matcher": "permission_prompt|idle_prompt|agent_needs_input|worker_permission_prompt|elicitation_dialog|elicitation_url_dialog",
        "hooks": [
          {
            "type": "command",
            "command": "CLAUDE_USAGE_ATTENTION_URL=\"http://100.64.0.10:8787/api/attention\" \"/Users/rune/source/private/claude-usage/scripts/capture-needs-attention.sh\""
          }
        ]
      }
    ]
  }
}
```

Merge it into an existing `"hooks"` block rather than replacing one — and keep
the matcher as printed (see above; `"*"` also subscribes to `agent_completed`).
The script path is single-quoted inside the command string, because Claude Code
runs a hook command through a shell and a checkout path containing `$` or a
backtick would otherwise expand there. On the dashboard host the URL is
`http://localhost:8787/api/attention`.

Claude Code re-reads `settings.json` per session, so **open a new session** to
arm it. Then trigger a permission prompt **and leave it unanswered for at least
6 seconds** — the CLI does not raise the notification until then, so a tester
who approves immediately sees nothing and concludes the wiring is broken.
Confirm with:

```bash
curl -s localhost:8787/api/live | jq '.hosts[].sessions[] | select(.state=="needs-attention") | {sessionId, attentionMessage}'
```

Unlike the status-line captures, this one is *not* backgrounded and does not need
to be: a hook does not run in the prompt's render path, and by definition it
fires at a moment when the CLI is already waiting for a human. `--max-time 1` is
the entire latency budget.

### Rollout: registering the ten hook events

Same rule, same reason: the installer symlinks `scripts/capture-hook-event.sh`
and **prints** the block, with this machine's absolute path and URL substituted,
for you to merge into `"hooks"` yourself. It registers ten events —
`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`,
`PostToolUseFailure`, `Stop`, `SubagentStop`, `SessionEnd`, `PreCompact`,
`PostCompact` — each with an empty `"matcher"` (only the tool hooks take one at
all, and `""` there means *every* tool, which the in-tool set requires: a set
that misses one tool's arms never empties).

`PermissionDenied` is deliberately **not** registered: it was registered on both
machines during the probe and fired zero times on either, across two deliberate
denials. It does not exist in Claude Code 2.1.220. A denied tool call's dangling
arm is cleared by the next `UserPromptSubmit` — a denied turn was measured ending
with no `Stop` at all — or by the ten-minute decay.

> **The capture script always exits 0, and never writes a byte to stdout or
> stderr.** This is not hygiene. A `PreToolUse` hook that exits 2 *blocks the
> user's tool call*, and during the probe a hook that exited non-zero blocked
> every tool in every session on the machine — including the tool call needed to
> remove it. `trap 'exit 0' EXIT`, `exec >/dev/null 2>&1`, and a test file whose
> only job is to assert both halves under a malformed payload, a missing `jq`,
> and an unreachable server.

Claude Code **hot-reloads** `settings.json` into running sessions (measured: a
session started eight minutes before the paste began emitting immediately), so
this arms sessions that are already open as well as future ones. An unpasted host
is not broken — its sessions fall back to the inference layer and the panel marks
them `· no hooks` — but its idle sessions still vanish at 15 minutes. Confirm:

```bash
curl -s localhost:8787/api/live | jq '.hosts[].sessions[] | {sessionId, state, hooksFirstSeenIso, inferred}'
```

### The pid reaper: sessions that die without saying so

Told state has one hole, and the probe measured it on both machines: **`kill -9`
emits no `SessionEnd` at all**, and Ctrl-C twice emits nothing either (the
process survives it). Without something watching, a crashed session sits on the
LIVE panel as a healthy idle row for the whole told-idle bound — which is why
that bound was held at 90 minutes until this landed, and why it is 24 hours now
**on a host whose sweep is actually reporting**. Reaper coverage is per machine,
so the bound is too: a host with no reaper report in the last ~10 minutes keeps
the 90-minute bound, and the panel reports the bound each host is living under
(`hosts[].toldIdleAfterSeconds`). Reports are held in memory and not mirrored, so
for the first ~10 minutes after a restart every host is *lent* the covered bound:
otherwise the first `/api/live` poll — which runs milliseconds after the mirror
is reloaded and long before any sweep has reported — would evict on the
90-minute bound exactly the long-idle rows the mirror exists to preserve, on
every `make restart`.

Every hook event writes a tiny file naming the claude pid that owns the session:

```
~/.local/state/claude-usage/sessions/<sessionId>
  pid=43437                          $CLAUDE_PID, verified `comm == claude`
  start=Fri Jul  3 22:26:02 2026     ps -o lstart= — the pid-reuse guard
  boot=1783110258                    kern.boottime's sec — the reboot guard
```

`SessionEnd` deletes the entry, a successful reap deletes it, and an age sweep at
36 h backstops the leaks. It is deliberately **not** under `$TMPDIR`: macOS
clears per-user temp dirs on reboot, so a registry there would be empty exactly
when it matters most — the sweep would examine nothing, report a clean pass, and
leave a screenful of pre-reboot sessions on the panel. It is keyed by **session
id, never by pid**: `/clear` mints a new session id on the same claude process
(both ids measured on pid 43437), so a pid names no single session.

Every 60 s — in-process on the dashboard host, under launchd
(`deploy/com.rune.claude-usage-reap.plist`) on a push-only one — the sweep judges
each entry and POSTs `gone` for the dead — **one batched `ps` and one `pgrep`
per pass**, off the event loop, never one probe per entry. A pid is dead if its
boot generation is stale (after a reboot every recorded pid is a coincidence —
though a stale-boot verdict is cross-checked against the pid first, because
`kern.boottime` is derived and a clock correction across sleep/wake can look like
a reboot), if no such process exists, or if the process that *does* exist is not
`claude` or is a claude with a **different start time** — the same number, a
different process. A probe that could not be *run* answers **unknown**, which is
never dead: those entries are kept and counted, so a host whose `ps` is broken
reaps nothing rather than everything.

> **The >50% safety valve.** A pass that would mark more than half of this host's
> current-boot sessions gone is refused outright. Its one exemption is a
> *verified* empty `pgrep -x claude` — it ran and exited 1 (terminal app quit,
> `kill -9` sweep, neither of which changes `kern.boottime`); a `pgrep` that
> could not be run exempts nothing. The reboot cohort is **not** an exemption
> from this test: those entries reap unconditionally on their own evidence, and
> the current-boot ratio test runs regardless, so one leftover pre-reboot entry
> can no longer disable the valve for the rest of the day. The denominator is
> **current-boot registry entries, not live pids**: the pid-alive reading would
> give an all-dead pass — the one most worth refusing — an empty denominator that
> no ratio test can catch. Logout is not a valve case; it arrives as
> `SessionEnd{reason: "logout"}` on the ordinary event path.
>
> **The server has its own bound**, because the valve above runs on the *sender*
> and is therefore advisory: `Reaped` is refused (200, `outcome: "refused"`) once
> a host has tombstoned more than about half its live rows inside a 60 s window,
> a `Reaped` whose host does not match the record's is refused outright, and a
> `Reaped` for an already-tombstoned record is a no-op that does **not** re-stamp
> the tombstone. That window is a **rate** limit, not a ceiling: a sender that
> keeps retrying still converges on a full wipe over two or three windows (half
> the rows, then half the rest). What *stops* a wrong wipe is the sender's valve,
> the host match, the never-creates/never-arms rules and the 15 s revival grace
> that lets a wrongly reaped live session return on its own next heartbeat; the
> window's job is to keep one broken sweep from blanking a panel between two
> polls, and to leave a `refused` line in the log while it does.

A `gone` for a session the dashboard has never heard of is a 200 no-op. The
registry entry is deleted only when the response says the session was actually
**tombstoned** — a 200 alone is not enough, since `stale` (a later event
outranked the reap) and `refused` are also 200s and leaving on those would throw
away the only thing that could ever notice the session again. So a dashboard
that was asleep for one tick, or a reap the server declined, is simply retried on
the next pass. Check that the sweep is alive at all:

```bash
curl -s localhost:8787/api/live | jq '.hosts[] | {host, lastReaperIso, reaperExamined, reaperReaped, reaperRefused}'
```

`lastReaperIso: null` means no pass has ever reported — on a push-only host, that
is the launchd job not installed or not running. A pass that examined sessions
and reaped none is the healthy steady state, and it looks different.

### Live subagents (`agents[]`)

Each live session carries the subagents it has recently been running, rendered
as **indented rows under their parent** (see *The subagent tree* above) and
feeding signal 3. Per agent:

| field | meaning |
| --- | --- |
| `agentId` | the subagent's own id (`a` + 16 hex), the same one `subagents/agent-<id>.jsonl` is named for |
| `agentType` | its type, `COALESCE`d from `agent_types` (the agent's **own** transcript, available from its first assistant line) over the `agent_links` join (which needs both halves and so only resolves once the agent is finished). **null** only in the seconds-wide window before that first line is ingested, and for legacy transcripts that predate `attributionAgent` — rendered as a provisional untyped row, never as an error |
| `skill` | the skill the launch happened inside, when the link half recorded one |
| `description` | what the **launching call** asked this agent to do (`review:correctness`), from `agent_links.description` — the only thing that tells three simultaneous `opus-finder` rows apart. Sanitized and capped at 80 chars on the way into the DB, served unescaped (the panel appends it as a text node) and rendered **as nothing at all** when null, never as a placeholder. Where it renders it is **recoverable when clipped** — the full text is both the label's own `title` and a clause in the row tooltip, like every other truncatable cell on this panel. Several links can resolve to one `agent_id` (a resume, a re-delivered result half); the live query takes the **newest link row that says anything** whole (`MAX(rowid)` per agent, over the rows with a non-null payload), so the label, the type and the skill on a row always come from the same launch — and an empty result-half row landing later cannot blank an agent back out. The column is **forward-only**: it is filled from the launch lines ingested since it shipped and deliberately not backfilled (a backfill means a cursor reset, and a cursor reset rewrites `messages.host`), which the live panel does not need — it only ever shows agents from the last few minutes. Null is therefore routine, and mostly means one of: the launch carried no description, or the agent is **synchronous** and not linked yet (the description is on the launch line keyed by `tool_use_id`, and the `agent_id` that joins it arrives only on the result line — at launch for an async dispatch, on return for a sync one). The session page's full-history labels still come from a transcript read (`collectAgentDescriptions`), which is unchanged |
| `model` | the agent's dominant (max-cost) model across its rows |
| `state` | `running` \| `just-finished` (see below) |
| `tokens`, `costUSD` | the agent's **full** totals, over its whole history — never over the selection window, or a running agent's cost would fall as its early rows aged out |
| `startedAt` | its genuine first row, likewise unbounded, and the row sort key (after the running-first rank) |
| `toolName` | the tool **this agent** was last seen on (`Grep`), from its own `PreToolUse`/`PostToolUse` events. A subagent's tool hooks carry the *parent's* `session_id` — which is why they may never write the parent's tail — but their own `agent_id`, so they are kept keyed by agent instead of dropped. **null** for an agent on an unarmed host, for one whose `SubagentStop` has landed, and for one nothing has been heard from for 30 minutes (`IN_TOOL_MAX_AGE_MS`, applied **on read**, since an ESC interrupt mid-tool emits no closing event at all). Sanitized and capped exactly like the session's tail, on ingress and again on the way back off the disk mirror; the map is bounded at 32 agents per session, least-recently-active evicted first |
| `toolSummary` | the one scalar out of that call's `tool_input` (`phase( src/ --type ts`), ≤120 chars, null on the same terms as `toolName` and served **unescaped** for the same reason the session's is — the panel appends it as a text node |

`state` comes from `agentLiveState`: **`running`** = still writing rows inside
the (lag-compensated) 90 s working window with no recorded finish after its last
row; **`just-finished`** = its parent recorded it returning, kept for
`AGENT_LINGER_MS` (3 min) and then dropped; **dropped entirely** = too old to be
either, which includes an agent that stopped writing without ever returning
(crashed or cancelled) and every agent of a long-idle session — a stale agent
must never vouch for a session, or a folded ghost would unfold itself.

**How a finish is detected**, which is not what it looks like. The obvious
discriminator — the presence of an `agent_links` result half
(`toolUseResult.agentId`) — is wrong for async launches: the CLI writes that
line at **launch** time with `status: "async_launched"`, so reading it as a
finish marks the agent done the instant it starts. Synchronous launches are
**not** a legacy shape, though: they are roughly half of the result lines in the
local corpus and coexist with async ones in the same day's transcripts, and for
those the same line genuinely *is* the return. So a finish is either a
**terminal `toolUseResult.status`** or a
`<task-notification>` naming the agent under `<task-id>`. Terminal means the
whole set — `completed`, `failed`, `killed`, `stopped` — because a failed agent
has stopped just as thoroughly as a successful one, and some samples only ever
emit `failed`. Notification task ids are required to have the agent shape
(`a` + 16 hex): a backgrounded `Bash` is also a "task" and gets its own
notification with a short id, which is not an agent and must not enter
`agent_types`.

Since PR 8 there is a **second, exact writer**: a `SubagentStop` hook event
carries the agent's own `agent_id`, so an armed host files the finish within a
second of it happening instead of waiting for the transcript to be ingested
(minutes, for a pushed remote). It is a second writer to the same greatest-wins
column, not a replacement — a host with no hooks pasted still gets every finish
from the transcript path above. Two filters keep it honest: a `SubagentStop`
with an **empty `agent_type`** is Claude Code's internal title/summary agent
(it trails almost every `Stop` by ~2 s with a fresh id) and is ignored
everywhere; an `agent_id` the session was **never seen running a tool call
for** is ignored too — filing it would mint an `agent_types` row keyed on an id
no transcript will ever type; and the id must match the scanner's own
**`a` + 16 hex** agent-id shape, which is what stops an unauthenticated ingress
inventing `agent_types` vocabulary (the id charset alone admits `constructor`
and every other `Object.prototype` key). The id always comes from the hook
**payload**; `agent_transcript_path` — sent on `SubagentStop` only — is a
cross-check only, because ~8% of agents write to a flat project-level path that
a path-shape rule would drop.

The write itself is **buffered, not done on the request path**: the finish goes
into a small bounded in-memory queue (256, drop-oldest) that the recurring
ingest tick drains. `upsertAgentType` was the only DB write any handler did, and
this process opens SQLite behind `busy_timeout = 60000` — a write arriving while
the sync job holds the lock would stall *every* route for up to a minute over
one agent row. One tick of freshness is the right price: the agent rows are
DB-derived and lag-bound anyway, and even a tick late this beats the transcript
path by minutes.

`finished_at` is **greatest-wins**, not first-wins: an agent can be notified and
then resumed (~2 % of real task ids carry two terminal notifications more than a
minute apart), so the latest terminal instant is the one worth comparing against
the agent's last row. That comparison carries a ~1.5 s tolerance, because the two
instants are written by different processes into different files and a 1 ms
inversion would otherwise flip a finished agent back to `running` for a full
window.

## Realtime usage limits (5-hour / weekly / Fable 5)

The 5-hour and weekly (7-day) usage-limit percentages are **not** in the
transcripts — the only machine-readable source is the JSON blob Claude Code pipes
to the status-line command on each refresh (`rate_limits.five_hour` /
`rate_limits.seven_day`, each `{ used_percentage, resets_at }`). So the dashboard
captures them from the status line rather than the ingest pipeline:

1. **Capture.** `scripts/capture-ratelimits.sh` reads that status-line blob on
   stdin and writes a compact per-host snapshot to `data/ratelimits/<host>.json`
   (atomic; skips API-key sessions that have no `rate_limits`). Wire it into
   `~/.claude/statusline.sh` with one backgrounded line right after `input=$(cat)`
   (so it never adds prompt latency):

   ```bash
   printf '%s' "$input" | /ABS/PATH/claude-usage/scripts/capture-ratelimits.sh >/dev/null 2>&1 &
   ```

   `deploy/install-capture-scripts.sh` does this wiring for you (and the live
   heartbeat's) with the right per-host transport — see
   [Live sessions](#live-sessions).

2. **Serve.** `GET /api/limits` folds together the snapshots from the local dir
   (default `data/ratelimits`, override via `startServer({ rateLimitsDir })`)
   **plus** the `.claude-usage-ratelimits/` subdir of every configured remote
   root, picks the **most advanced** across all of them (see below), and returns
   the two gauges plus reset countdowns, the snapshot's age, and a `stale` flag.
   The overview page renders them above the tabs, flagging a snapshot older than
   15 min as stale.

**Most-advanced-wins, not freshest-wins.** Claude Code re-renders an *idle*
session's status line using the `rate_limits` from that session's last API turn,
so a lagging payload can land on disk with a brand-new capture timestamp. Picking
by capture time would let an idle session's 0% overwrite a live 41%. Since
percentages only grow within a window and windows are back-to-back, the fold
instead orders payloads by how far they reach — weekly reset, then weekly %, then
5-hour reset, then 5-hour % — and capture time only breaks exact ties.

Two guards sit in front of that compare, both judged against **wall-clock now**:
a snapshot whose anchor window reset more than 15 min ago is a *frozen blob* and
loses to any live snapshot, and an already-reset window is dropped rather than
rendered as a ghost gauge. Wall-clock matters — a blob that was live when it was
written still describes a dead window hours later. That fossil shape is real: a
host whose only interactive session ended long ago (headless work never renders a
status line, so nothing refreshes its snapshot) leaves a blob that would
otherwise look live forever and could out-advance a genuinely live remote one.

Because the limit is account-global, one fresh snapshot from **any** machine is
authoritative for the whole account. The catch: the gauge is only as current as
the *most advanced live snapshot the dashboard host can see*. A snapshot captured on the
dashboard host itself is served directly; a snapshot from a **push-only** machine
(one that rsyncs its transcripts in but can't be served from — e.g. a MDM
laptop) only arrives if its capture writes into the synced transcript tree. Point
that machine's capture at a dir inside `~/.claude/projects/` so it rides the
existing rsync:

   ```bash
   export CLAUDE_USAGE_RATELIMITS_DIR="$HOME/.claude/projects/.claude-usage-ratelimits"
   printf '%s' "$input" | /ABS/PATH/claude-usage/scripts/capture-ratelimits.sh >/dev/null 2>&1 &
   ```

   It lands on the dashboard host at
   `data/remote/<host>/.claude-usage-ratelimits/` (the transcript scanner ignores
   it — it only walks `*.jsonl`), where `/api/limits` folds it into the pool. Without
   this, the gauge only advances when a session runs on the dashboard host, so it
   lags the machine you're actually working on.

### Estimated limits ("how much is left")

The status line gives a **percentage**, not an absolute budget. So for each
window the panel back-extrapolates a budget from your own measured consumption:
if `used%` of the window equals `$X` of dashboard-measured (list-price) spend,
then `100% ≈ $X / (used%/100)`, and the remainder is the headroom. Shown as
`≈ $… left (est.)` under the 5-hour and weekly gauges. These are in **this
dashboard's units, not Anthropic's internal quota unit** — a self-consistent
projection of headroom, not a real dollar quota. It's roughest for the blended
all-models window (models are weighted differently) and cleanest for a single
model.

### Pacing ("will it last until the reset?")

A percentage and a countdown don't answer the question you actually have
mid-session: *at the rate I'm going, do I run dry before the reset?* So every
gauge (5-hour, weekly all-models, and the estimated Fable weekly) also carries a
`pace` block, computed in `src/pace.ts` and rendered under the bar. On the
weekly all-models card the first two bullets below are drawn into the burn-up
chart rather than onto a bar — same numbers, same colors, see
[above](#when-during-the-week-did-i-spend-it):

* **A projection on the bar** — a ghost segment from the current fill to where
  the burn rate lands at the reset, colored by *that* number (so a bar heading
  past the cap goes red before the fill does) and capped with a wall marker
  when it reaches 100%.
* **A tick** at the fraction of the window that has *elapsed* — the on-track
  mark: where the fill would sit under a perfectly even burn (halfway through
  the week, it's at 50%). Fill behind it = you've banked a cushion; past it =
  you're ahead of the clock's budget.

  The tick is a **position**, the ghost is a **projection**, and they can point
  different ways: Fable can sit behind the tick (cushion banked) and still show
  a red ghost (the current rate spends that cushion and more before the reset).
  That's not a contradiction — it's "comfortable so far, too fast right now",
  which is the whole point of showing both. Being behind the tick means exactly
  one thing: continuing at your *average* pace lands under 100%. Hover the rate
  line for that average projection as a number.
* **`10%/h now · 36%/h to spare`** — your measured burn rate against the
  *allowance*: the remaining `%` spread over the remaining time, i.e. the
  fastest you can go from here and still land at exactly 100%. Both are in % of
  that window per hour, so they're directly comparable to the gauge; hover for
  the `$/h` and `tok/h` equivalents (measured and allowed).
* **A verdict** — `on pace` / `tight` / `running out`, then either where the
  current rate lands you at the reset (`lands ~45% at reset`) or how far you
  fall short (`empty in 2d 18h — ~1d 23h short of the reset`). "Tight" starts at
  a projected 85%: under the cap on a straight line, but one busy afternoon
  from being over it.

The burn rate is measured from the dashboard's own ingested spend over the tail
of the window — **the last hour** for the 5-hour gauge (the question there is
"am I about to lose *this* session"), **the last 24 h** for the weekly ones (a
week-long projection off one hour of work swings absurdly; a full day correctly
averages in the hours you weren't working). That spend becomes a percentage via
the same back-extrapolated budget as above, so it inherits the same caveat: the
units are self-consistent projections, not Anthropic's quota unit. When too
little of the window has elapsed to measure a slice (under 15 min), the pacing
falls back to the whole-window average and the line says `avg` instead of `now`.

Fable paces the same way, on the **same weekly reset** as the all-models window
(the two windows roll over together) — but against its own estimated line, so
`budget − offset` is the `$` that maps 0→100%. It needs a snapshot for the reset
instant: with no snapshot at all there's nothing to pace against and the block
is omitted.

### When during the week did I spend it?

A flat bar answers *how much* and *am I on pace*, but it cannot answer *when*: a
week burned in two days and a week burned evenly draw the identical bar. So the
**weekly all-models card** renders its gauge as a **burn-up chart** instead of a
bar (the 5-hour and Fable cards keep theirs) — x is time across the real
reset-to-reset window, y is 0–100 % of the limit, and the curve is cumulative
spend. A flat stretch is a pause; a steep one is a burst.

It reuses the existing series route, so **nothing new is collected**:
`GET /api/recent-series?window=weekly` already returns ~56 three-hour buckets
aligned to the actual reset (`resolveWindowSince` → `weeklyWindowFor`, not a
calendar week). The chart carries the same three readings the bar does, over
time rather than at a point:

| bar | chart |
| --- | --- |
| the fill | the curve |
| the projection ghost | the dashed continuation past `now` |
| the on-track tick | the dashed 0→100 % diagonal (even burn to the reset) |

plus a faint per-bucket spend underlay (intensity, where the curve shows
effect), midnight gridlines with weekday ticks, and the remaining window shaded
rather than cropped — the empty space on the right *is* the headroom.

**The anchoring is what makes it honest.** There is no history of the limit
percentage to plot: the status line reports only the *current* value and
`data/ratelimits/<host>.json` is overwritten in place. What we do have is
per-message cost with timestamps. So the chart plots cumulative **cost, scaled
so its last point lands exactly on the measured `usedPercentage`**. It therefore
never claims dollars and the limit are the same currency (they are not — see the
Fable offset below for the same mismatch); it claims only the *shape* of the
week, and its head is by construction the number printed above it. A drifting
cost↔limit ratio bends the curve slightly — it cannot make the chart disagree
with the gauge. `test/webclient.test.ts` pins that invariant across three very
different week shapes.

When the shape isn't worth drawing — no series (the fetch is allowed to fail
independently), no spend in the window, or a reset instant that has already
passed — the card falls back to the plain bar.

### The separate Fable weekly limit

Fable 5 **does** have its own weekly cap — but Claude Code's status line does
**not** expose it (the `rate_limits` object only ever has `five_hour` and
`seven_day` / "all models"; the API headers are all
`anthropic-ratelimit-unified-*`). Only **Claude Desktop / claude.ai** shows the
Fable bar. So the dashboard estimates it: set `fableWeeklyBudgetUSD` in the
config, derived from a Desktop reading —
`fableWeeklyBudgetUSD = <Fable weekly $ spent> ÷ <Fable used %>` (e.g. `$621 /
0.70 ≈ 887`). When set, an **estimated Fable weekly gauge** appears; recalibrate
by re-reading Desktop as it drifts. Without it, the panel still shows Fable-5
consumption (tokens/cost this week and its share of weekly spend).

**Two-point calibration (`fableWeeklyOffsetUSD`).** A single budget forces the
gauge through the origin (`spent ÷ budget`), but Anthropic's weekly meter and
our list-price `$` don't share an origin — early-week cache-heavy spend costs
more in our model than their `%` counts — so the single-point gauge reads low
and drifts *further* low as the week progresses (each recalibration yields a
smaller budget). Fix it by fitting a line through **two** Desktop readings
`(frac₁,$₁)` and `(frac₂,$₂)`:

```
slope  = ($₂ − $₁) / (frac₂ − frac₁)      # $ per 100%
offset = $₁ − slope · frac₁               # $ our model shows at their 0%
budget = offset + slope                    # $ at their 100%
```

Set both `fableWeeklyBudgetUSD` (= `budget`) and `fableWeeklyOffsetUSD` (=
`offset`); the gauge then reads `(spent − offset) ÷ (budget − offset)` and tracks
Desktop without constant recalibration. `offset` must be `≥ 0` and `< budget`;
omit it (or `0`) for the origin model. Note the relationship is only
*approximately* linear — the marginal `$/%` still shifts with usage mix — so
prefer the two most **recent** readings, which pin the line near where you are
now.

### Out-of-band resets (`weeklyWindowStartISO`)

Anthropic sometimes resets the account's usage counters **mid-window** — the
percentages drop back toward 0 while `seven_day.resets_at` stays put. The weekly
window start is normally derived as `resets_at − 7d`, which now predates the
reset, so the dashboard keeps counting spend Anthropic has discarded and every
weekly figure (the all-models total, its estimate, and the Fable gauge) reads
high — potentially by a lot.

The tell is a percentage that went **down** under an unchanged `resets_at`, which
is otherwise impossible: within a window the meters only climb. Confirm against
Desktop, then set the reset instant:

```json
{ "weeklyWindowStartISO": "2026-07-15T14:40:00Z" }
```

It only ever moves the start **later** (`max(derived, override)`), so it can
never widen the window and **self-expires**: once the next real rollover carries
`resets_at − 7d` past it, it's a no-op and can be deleted. `/api/limits` reports
`fable.windowStartOverridden` while it's actually clamping.

> **Don't fix a post-reset gauge by bending the calibration.** Recalibrating
> `fableWeeklyBudgetUSD` off a post-reset Desktop reading absorbs a *windowing*
> artifact into a *constant* that outlives the window — it looks right today and
> is badly wrong from the next rollover on. Same for `fableWeeklyOffsetUSD`,
> which superficially appears to work: it models the origin of the `$`/`%` line,
> not a counter reset. If the budget was calibrated correctly before the reset,
> it is still correct after it — only the window moved.

Storage details: per-message rows keyed on `(message_id, request_id)` with
`timestamp`, `model`, `host` (this machine's short hostname by default),
`project`, `source_file` and the split token fields. On a key conflict the
newer-timestamp row wins (latest-occurrence dedup — see below). Day/project
aggregates are derived on read (SQL views + pricing-aware query helpers),
bucketing days in **local time** to match ccusage.

## Cross-machine collection (B3)

The dashboard runs on one host (the "dashboard host") and gathers every other
machine's transcripts with rsync over Tailscale. The default is a **pull** (the
dashboard host pulls, so only the *source* machines need Remote Login enabled);
for a source that can't run sshd, invert it to a **push** (see
["Push mode"](#push-mode-when-the-source-cant-run-sshd-eg-mdm) below). Either
way each transcript tree is ingested into the one DB and tagged with the machine
it came from (the `host` column); the projects overview shows a project's
`hosts[]` and the totals are combined, never double counted.

### Config

Copy the example and edit it (the real file is gitignored):

```bash
cp claude-usage.example.json claude-usage.json
```

```json
{
  "db": "data/usage.db",
  "localRoot": "/Users/rune/.claude/projects",
  "localHost": "mac",
  "fableWeeklyBudgetUSD": 1434,
  "fableWeeklyOffsetUSD": 1098,
  "hostAliases": { "example-mini": "mini", "example-laptop": "macpro" },
  "liveAttach": { "mini": "http://example-mini:7681" },
  "remotes": [
    { "host": "macpro", "sshTarget": "macpro:.claude/projects/", "root": "data/remote/macpro" }
  ]
}
```

- `localRoot` / `localHost` — this machine's tree and its host label (default:
  `~/.claude/projects` and this machine's short hostname).
- `fableWeeklyBudgetUSD` (optional) — calibration for the **estimated Fable
  weekly gauge** (see above): `$` at Anthropic's 100%. Omit to hide that gauge.
- `fableWeeklyOffsetUSD` (optional) — two-point calibration offset: `$` our model
  shows at Anthropic's 0%. Requires `fableWeeklyBudgetUSD`; must be `< budget`.
  Omit (or `0`) for the single-point origin model.
- `hostAliases` (optional) — `hostname -s` → host label, for the **live**
  heartbeat layer only (see [Live sessions](#live-sessions)). Each machine's
  capture script can only report its real hostname (`example-mini`), while every
  panel groups by the labels above (`mini`), so without an entry a machine's live
  sessions appear as an *extra* host in the live panel instead of merging into
  the one they belong to. Set it **on the dashboard host** and list every machine
  that heartbeats, including the dashboard host itself.
- `liveAttach` (optional) — host label → that machine's `ttyd` base URL
  (`{ "mini": "http://example-mini:7681" }`), for the live panel's per-row
  **attach** link. A row gets one only when its host has a base here *and* its
  heartbeat carried a `zmxSession`; the link opens `<base>/?arg=<session>` in a
  new tab, served by `scripts/live-attach.sh` on that machine. Values must parse
  as `http(s)` URLs with **no query and no fragment** (the value becomes an
  `href` and the client appends `?arg=`, so a base that already has a `?` would
  produce a dead link on every row of that host); the scheme may be any case,
  and a trailing slash is trimmed. The **key** is a dashboard host label — the
  right-hand side of `hostAliases`, not a raw hostname — and it is the one half
  the config parser cannot check, so a key naming no known host is **warned
  about at startup** rather than silently rendering nothing. The dashboard never
  proxies the terminal: auth is ttyd's (`TTYD_CREDENTIAL`) and the tailnet is
  the boundary.
- `notifyCommand` (optional) — argv array, run with **no shell**, that the two
  attention-worthy live events are forwarded to (see
  [Forwarding the two events](#forwarding-the-two-events-notifycommand)). Absent
  means no forwarding at all, which is the default, and
  `claude-usage.example.json` deliberately does **not** ship the key: copying the
  example must never turn a monitoring tool into one that starts posting your
  project paths, session titles and permission-prompt text somewhere. If you add
  it, note that an `ntfy.sh` topic name *is* the credential — anyone who knows it
  is subscribed — so pick your own private one:

  ```json
  "notifyCommand": ["/usr/bin/curl", "-sS", "-X", "POST", "-d@-", "https://ntfy.sh/my-private-topic"]
  ```
- `remotes[]` — each is `{ host, sshTarget, root? }`. `sshTarget` is a plain
  rsync/SSH source (`<sshHost>:<path>/`); `host` is the label its rows get;
  `root` is where the pulled copy lands (default `data/remote/<host>`).

**Every relative path in this file — `db`, `localRoot`, `remotes[].root`, and the
`data/remote/<host>` default — resolves against the config file's own directory,
never the process working directory.** The stored ingest cursors and
`messages.source_file` keys are derived from those roots, so their meaning has to
be a property of the deployment rather than of whichever shell last ran an
ingest: run the ingest from the wrong directory under the old cwd rule and every
cursor missed, the whole corpus was re-read, and that re-read rewrote
`messages.host` on historical rows (the 2026-07-07 incident). Three guards
enforce it now:

- the store refuses a row whose `host` is not `localHost` or a `remotes[].host`;
- a one-time migration (`PRAGMA user_version = 5`) rewrites the existing relative
  keys to absolute against that same base, declining rather than guessing if it
  is not given one — it runs at the first open of a store that has a base, and
  until it does the DB stays stamped at 4 and retries;
- and once it has run, the store refuses to *write* a relative key at all, so an
  `ingest --config X <relative-root>` cannot re-introduce what the migration just
  removed.

Two consequences worth knowing before you run it:

- **Absolutizing pins the keys to this checkout's path.** Move or rename the repo
  and every stored cursor stops matching, so the next ingest re-reads the whole
  corpus (minutes, and — since a re-read re-applies `host`— it is the one moment
  a wrong `localHost` would be applied to all of history). Fix the config and
  re-run in place rather than moving the directory under a live DB.
- **The DB grows by about a quarter** — measured 173 MB → 216 MB on the
  2026-08-03 snapshot: the absolute prefix added to ~278k `source_file` values
  and ~26k cursor keys, plus ~19 MB for the two indexes `SCHEMA` adds in the same
  release (`idx_messages_local_date`, `idx_messages_host_timestamp`). `VACUUM`
  afterwards if that matters.
- If a remote root's directory has been retired while its rows are still in the
  DB, the migration will decline permanently (it checks each key prefix is on
  disk, which is how it tells the right base from a plausible wrong one). Restore
  the directory or delete those rows.

### Sync

```bash
bun run src/main.ts sync                       # uses ./claude-usage.json
bun run src/main.ts sync --config /path/to.json --db data/usage.db
```

`sync` runs `rsync -az --delete <sshTarget> data/remote/<host>/` for each remote
(a is archive so mtimes are preserved for the scanner's cursor; `--delete`
mirrors the source), then runs one multi-host ingest over the local + remote
trees. rsync replaces files via temp+rename, which the scanner's
offset-invalidation rule already tolerates (a file whose size/mtime regressed is
re-read from 0; dedup makes that idempotent). If a remote's rsync fails, sync
logs it and still ingests whatever is already on disk.

`ingest` and `serve` also accept `--config`, so the always-on dashboard can
ingest the already-synced trees itself:

```bash
bun run src/main.ts serve --config claude-usage.json   # local + remotes, per-host
```

### Push mode (when the source can't run sshd, e.g. MDM)

The pull above needs **Remote Login on the source machine**. Some machines can't
allow that — e.g. a MDM-managed laptop where compliance forbids an open SSH
server. In that case invert the transport: the source machine acts as an
*outbound-only* rsync/ssh **client** and pushes its tree into the dashboard
host's `data/remote/<host>/`, and the **dashboard host** runs sshd instead. No
code changes — the dashboard's `serve` job already ingests `data/remote/<host>/`
on its `--interval`, so once the pushed files land they're picked up
automatically. Retire the pull job (`com.rune.claude-usage-sync`) on the
dashboard host; its `sshTarget` in the config becomes unused (only the `root` is
read for ingest).

The push is the exact mirror of the pull — `rsync -az --delete
~/.claude/projects/ <dashUser>@<dashIP>:<repo>/data/remote/<host>/` — installed
as a LaunchAgent **on the source machine**:
`deploy/com.rune.claude-usage-push.plist` (its header has the full one-time key +
Remote-Login setup). This keeps the byte-for-byte mirror (deletions included) and
needs neither bun nor a repo checkout on the source — just `/usr/bin/rsync`.

### Remote project attribution

Project attribution normally uses each entry's `cwd` mapped up to the nearest
`.git` project root (see B1). That **can't** work for a rsync'd remote tree: its
`cwd`s point at the *remote* machine's filesystem, which doesn't exist on the
dashboard host, so the `.git` check would answer "no root" for every path and
each subdirectory cwd would become a bogus separate project. For `remote: true`
roots we therefore derive project roots **from the data**: a cheap pre-pass
reads the head of each transcript file and collects its session **start** `cwd`
(worktree-stripped) — the same identity Claude Code itself groups transcripts
by. Every start cwd is a project root; mid-session `cd` cwds fold up onto the
*nearest* enclosing start cwd. A stray session launched from a shallow
directory (say, the home dir) therefore claims only its own entries instead of
swallowing every project beneath it, and a session deliberately started in a
repo subdirectory stays its own bucket, mirroring Claude Code's transcript
layout.

### Same project on two machines / no double counting

A project you worked on from both machines appears as **one** project row
listing both hosts *iff its cwd path is identical on both* (same username and
layout, e.g. `/Users/rune/...`); otherwise the two machines' paths are honestly
distinct projects. Rows are keyed on `(message_id, request_id)`, and each
machine mints its own message ids, so the honest rsync case **never** collides —
the local tree and a remote copy hold disjoint ids. The only way the same key
lands under two hosts is if transcript files were *manually* copied between
machines; in that case the newer-timestamp row's host wins (ties resolve to the
last writer) and we don't merge hosts. Re-ingesting the same key from the same
host keeps that host.

### launchd — which jobs run where

Four LaunchAgent plists live in `deploy/`. Two are **templates** — fill in
`__BUN__` (from `which bun`), `__REPO__` (this checkout's absolute path) and
`__LOGDIR__` (`~/Library/Logs/claude-usage`); the other two hardcode their paths
because they are installed by hand on a machine this checkout's Makefile never
runs on, so nothing here could render them. (Only the **push** job genuinely
needs no checkout on that machine — the **reap** job runs
`scripts/reap-sessions.sh` out of one and needs the repo present, just not bun.)
Which ones you install depends on the machine's role and whether the source can
run sshd — [`deploy/README.md`](deploy/README.md) is the table.

**Dashboard host (always-on hub, e.g. the mini) — always:**

```bash
# Keep the dashboard up (bound to 0.0.0.0 -> reachable over Tailscale). It also
# ingests the local tree + every data/remote/<host>/ dir every --interval min,
# so pushed/pulled files are picked up with no separate job.
make install-serve      # renders all three placeholders, mkdirs, bootstraps

# ...or the same thing by hand:
mkdir -p ~/Library/Logs/claude-usage
cp deploy/com.rune.claude-usage-serve.plist ~/Library/LaunchAgents/
#    edit __BUN__ / __REPO__ / __LOGDIR__ in the copy
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.rune.claude-usage-serve.plist
```

**Then pick a transport per source machine:**

- *Source can run sshd* → install the **pull** job on the dashboard host
  (`com.rune.claude-usage-sync.plist`) and enable Remote Login on the source.
  See ["Config"](#config) / ["Sync"](#sync) above.
- *Source can't run sshd* (e.g. a MDM-managed laptop) → install the **push**
  job on the *source* (`com.rune.claude-usage-push.plist`) and run sshd on the
  dashboard host instead. See ["Push mode"](#push-mode-when-the-source-cant-run-sshd-eg-mdm).

> **This deployment (2026-07):** the Mac Pro is MDM-managed and cannot run
> sshd, so it uses **push**. The pull job on the mini is retired (booted out,
> its LaunchAgent renamed `.plist.disabled`). The mini runs only `serve` + sshd;
> the Mac Pro runs `com.rune.claude-usage-push`.

Logs go to `~/Library/Logs/claude-usage/claude-usage-{serve,sync,push,reap}.{out,err}.log`
(`make logs` tails the dashboard's pair). launchd **does** create that directory
if it is missing (verified on Darwin 25.5.0), so a `mkdir -p` is belt-and-braces
— worth doing for the `0755` rather than launchd's `0744`, but never the reason
a log is missing. `make install-serve` does it for you. Remove a job with
`launchctl bootout gui/$(id -u)/<label>`.

A **changed plist** needs bootout + bootstrap, not `make restart` (which only
kickstarts the loaded job): `make install-serve` on the dashboard host, and on
the Mac Pro an `scp` **from** the mini (there is no sshd there to copy *into*)
plus three `launchctl` lines, run locally on it. See
[`deploy/README.md`](deploy/README.md) for the per-host sheet.

### Mac Pro (source machine) setup, end to end — push transport

The Mac Pro is MDM-managed, so it **pushes** (it can't accept the pull). On
the **Mac Pro**:

1. **Stop history loss** — set `cleanupPeriodDays` in `~/.claude/settings.json`
   so transcripts aren't deleted after ~30 days (PLAN.md step 0):
   ```json
   { "cleanupPeriodDays": 3650 }
   ```
2. **Create a push key** (no passphrase, so launchd can use it unattended) and
   print its public half:
   ```bash
   ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519_claude_usage_push
   cat ~/.ssh/id_ed25519_claude_usage_push.pub
   ```
3. **On the dashboard host (mini):** enable Remote Login
   (`sudo systemsetup -setremotelogin on`) and append that public key to
   `~/.ssh/authorized_keys`. Confirm both machines are on the same tailnet.
4. **Back on the Mac Pro:** seed the mini's host key and prove auth works, then
   install + start the pusher:
   ```bash
   ssh -i ~/.ssh/id_ed25519_claude_usage_push rune@100.64.0.10 true
   mkdir -p ~/Library/Logs/claude-usage       # belt-and-braces; launchd creates it too

   # Fetch the plist FROM the mini. There is no checkout on this machine to
   # `cp` from, and no sshd here for the mini to push it into — macpro -> mini
   # is the only direction that works, and it is the one the transport uses.
   scp rune@100.64.0.10:/Users/rune/source/private/claude-usage/deploy/com.rune.claude-usage-push.plist \
       ~/Library/LaunchAgents/

   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.rune.claude-usage-push.plist
   launchctl kickstart -k gui/$(id -u)/com.rune.claude-usage-push   # run once now
   tail -f ~/Library/Logs/claude-usage/claude-usage-push.err.log    # watch it
   ```

The push job needs neither bun nor a repo checkout on the Mac Pro — just
`/usr/bin/rsync` and that one plist (which is why it has to be fetched rather
than copied out of a clone). If the mini's Tailscale IP / username / home
path differ from `rune@100.64.0.10:/Users/rune/...`, edit the plist target.
The dashboard host still needs the same `cleanupPeriodDays` for its own local
tree and the `serve` job — that's it. Every 10 minutes the Mac Pro pushes into
`data/remote/macpro/` and the mini's `serve` ingests it within `--interval`.

### Tailscale auth — stop the recurring "log in with web" prompts

The sync dies silently whenever Tailscale demands a browser re-authentication.
There are **two independent** timers that cause this, and both must be turned
off (fixed 2026-07-07):

1. **Node key expiry** — by default every device's node key expires after
   ~180 days; the machine drops off the tailnet until you re-auth in a browser.
   Fix: [admin console → Machines](https://login.tailscale.com/admin/machines)
   → **⋯** on each always-on machine → **Disable key expiry**. Verify with
   `tailscale status --json`: the `KeyExpiry` field disappears entirely when
   expiry is disabled.

2. **Tailscale SSH check mode** — the push transport is plain ssh, and if the
   tailnet ACL's `"ssh"` rule uses `"action": "check"`, every SSH session past
   the check period (default 12 h) demands a fresh browser auth, independent of
   node keys. The symptom in `~/Library/Logs/claude-usage/claude-usage-push.err.log`:
   ```
   # Tailscale SSH requires an additional check.
   # To authenticate, visit: https://login.tailscale.com/a/...
   ```
   Fix: [admin console → Access Controls](https://login.tailscale.com/admin/acls),
   change the ssh rule to `"action": "accept"`:
   ```json
   "ssh": [
       {
           "action": "accept",
           "src":    ["autogroup:member"],
           "dst":    ["autogroup:self"],
           "users":  ["autogroup:nonroot", "root"]
       }
   ]
   ```
   `accept` still requires the device to be authenticated on the tailnet; it
   only drops the per-session browser check, which is the right trade for
   unattended machine-to-machine jobs. Takes effect immediately, nothing to
   restart. Verify: `ssh rune@100.64.0.10 'echo ok'` prints just `ok` with
   no `# Authentication checked with Tailscale SSH` banner.

Disabling key expiry alone is **not** enough — the SSH check prompt comes back
on its own 12-hour cycle even with non-expiring keys.

## Tests

```bash
make test      # type-check, then run the suite
bun test       # the suite alone
make lint      # shellcheck scripts/ + deploy/, plutil -lint deploy/ — CI's job 2
```

`make test` depends on `make typecheck`, which runs `bun install
--frozen-lockfile` and then the **pinned** `tsc --noEmit` from `node_modules`
over `src/` and `test/`. `bun test` transpiles without checking types, so
without that step a missing interface field or a wrong type only ever showed up
at runtime. The binary is called from `node_modules/.bin` (named off the
Makefile's own `$(REPO)`, not a bare `./`) rather than through `bunx`, so
neither `make test` nor `make deploy` type-checks with whatever major version
`tsc` resolves to that day — `bunx` re-resolves the package on every run, and
TypeScript is 7 today. What that buys is **pinning, not offline**: the target's
own `bun install --frozen-lockfile` installs the exact version in `bun.lock`,
and on a host with a cold bun cache that first install still reaches the
registry. Pinned means it is always the same `tsc`, not that nothing is
fetched.

### CI, and the gates around a restart

`.github/workflows/ci.yml` runs on every push to `main` and every pull request,
on **`macos-latest`** — this repo is macOS-*coupled*, not merely
macOS-developed. `plutil` has no Linux equivalent, and `scripts/reap-sessions.sh`
reads `stat -f %m` and `ps -o lstart=` (BSD spellings GNU coreutils rejects)
from tests that spawn the real script. A Linux runner would not be a cheaper
version of this job, it would be a green one that proves less; the suite is
~26 s, so the macOS minute multiplier costs nothing worth optimising. Both jobs
carry a 15-minute timeout (the default is 360) and the workflow cancels
superseded runs on the same ref. Job 1 is `bun install --frozen-lockfile` → a
`jq` assertion → `tsc --noEmit` → `bun test`; the assertion is there because the
capture-script suites spawn the real scripts, which exit 0 *in silence* without
jq, so their happy paths would pass on a bodyless POST. Job 2 is a single
**`make lint LINT_STRICT=1`**.

`scripts/live-attach.sh` is the one file excluded from shellcheck: it is
`#!/bin/zsh`, which shellcheck refuses outright with SC1071 (an error, not a
finding) rather than checking. That exclusion, and the file set it applies to
(`scripts/*.sh` plus `deploy/*.sh`), are spelled **once** — in the Makefile's
`SHELL_SRC`, which CI calls rather than re-globbing. Every path in it is
anchored on `$(REPO)`, so `make -f /path/to/Makefile lint` from another
directory checks the same files instead of silently checking none.

`make lint` therefore *is* job 2, run locally. shellcheck is not installed on
either host, so the target fetches it through `bunx` — pinned to
`shellcheck@4.1.0` (binary 0.11.0), so local and CI agree on what a finding is.
That fetch is retried once, and when even the retry fails (offline) the target
warns and carries on: right on a laptop, wrong in CI, where `LINT_STRICT=1`
turns that skip into an error — printing what the fetch actually said — and the
workflow sets it.

**CI does not take that path.** The `bunx` fetch pulls the binary
*anonymously* from GitHub releases, over an egress IP shared with the whole
macOS runner fleet and routinely rate-limited there: 11 of this repo's 13 CI
failures in the four days to 2026-08-04 were that one `403 rate limit
exceeded`, on diffs that were fine, and the lint has never yet been red for an
actual finding ([#83](https://github.com/RuneLind/claude-usage/issues/83)). So
the workflow installs the pinned binary itself first, with an authenticated
`gh release download` — the limit that bites is the anonymous one — and
`make lint` then finds it via `command -v shellcheck` and never reaches `bunx`.
The `bunx` branch remains the *local* path, for laptops, which have no token.

The version the workflow installs is read out of the Makefile
(`make -s print-shellcheck-bin`) rather than spelled again in the workflow.
That still leaves two numbers that have to agree — the npm package and the
binary it fetches are versioned separately upstream, so no single value can
express both — and `make lint` therefore **asserts** it: whichever shellcheck
it ended up with must report `SHELLCHECK_BIN`, or it says so and, under
`LINT_STRICT=1`, refuses. That is what catches a `SHELLCHECK_PKG` bump that
forgot to bump `SHELLCHECK_BIN`, and a `brew install shellcheck` on a laptop
quietly disagreeing with CI about what a finding is.

Two targets guard the running service:

```bash
make restart   # type-check, relaunch the launchd job, then smoke it
make smoke     # curl http://127.0.0.1:8787/api/summary until it answers
```

`restart` depends on **`typecheck-only`** — the same `tsc --noEmit` as
`typecheck`, minus the `bun install`. `bun test` transpiles and launchd's job
does too, so before this existed the fastest way to put a type error into the
running service was `make restart`: the job came back up and failed at whichever
request first touched the bad code. Refusing costs a few seconds and leaves the
old, working process serving. The install is dropped because a restart **must
never reach the network** — it is what you run when the dashboard is already
misbehaving, and a cold bun cache would turn "put the service back" into a hang.
That costs the version pin here, which is why `typecheck` and CI keep the frozen
install: they remain the two enforcing sites for it. A missing `node_modules`
answers with a directed message rather than a raw exec failure:

```
No pinned tsc at <repo>/node_modules/.bin/tsc — run `make typecheck` once to install it.
```

`smoke` **polls for 30 seconds** — bounded on the wall clock (`$SECONDS`), not
on an attempt count, so the label is true whether each attempt fails fast
(connection refused, ~0 s) or slowly (`--max-time 2`). `launchctl kickstart -k`
returns once the job is *spawned*, not once its listener is *bound*, so a single
curl fails intermittently on a perfectly healthy deploy; measured on the
reference host, the first attempt is refused and the second answers, and a total
failure takes ~27 s to report. Every attempt but the last is `-fs` (an expected
refusal on the way to a green restart is not worth printing); the last is
`-fsS`, so the one failure you do see says *why* — refused, timed out, or a 500.
`restart` and `deploy` both end in it.

Fixtures under `test/fixtures/` cover duplicate `(message.id, requestId)` with
differing usage, missing `requestId`, subagent nested paths, worktree cwd
normalization, subdir→root mapping, the unknown-model bucket, 5m vs 1h cache
pricing, and offset invalidation on file shrink/replace. `test/store.test.ts`
covers the SQLite store: upsert conflict with older/newer timestamps, cursor
persistence across scanner instances, aged-out file rows surviving re-ingest,
the `host` column default, and local-time day bucketing across a UTC/local day
boundary. `test/format.test.ts` covers the shared formatting/date/chart-scaling
helpers (including the limit reset `formatCountdown`), and `test/server.test.ts`
starts the dashboard on an ephemeral port against a fixture-populated temp DB and
exercises every JSON route plus the HTML/`app.js` static assets.
`test/ratelimits.test.ts` covers snapshot parsing (malformed, window-less,
freshest-wins) and `test/limits.test.ts` starts a server over a seeded store +
temp snapshots dir to check `/api/limits` gauges, reset countdowns,
window-scoped Fable-5 consumption, and the per-window pacing block.
`test/pace.test.ts` covers the pacing math directly: allowance vs. measured
rate, the recent-vs-average basis switch (including the too-short-slice and
no-budget fallbacks), the ok/tight/over verdict boundaries, and the degenerate
windows (idle, already full, freshly reset, skewed reset). For B3, `test/config.test.ts` covers
sync-config parsing (valid/invalid, duplicate hosts, root resolution, rsync argv),
`test/project.test.ts` covers the remote data-derived project-root heuristic,
and `test/sync.test.ts` covers multi-root ingest with distinct host labels
(same project from two hosts → both hosts, no double count), remote project-root
derivation end to end, and cross-host upsert precedence. `test/group.test.ts`
covers the dashboard grouping: folder/repo classification (including
`~/private` vs `~/source/private`, group dirs used as a cwd, and the `other`
fallback), the jarvis name bucket and its single-repo unwrap, recursive sorting,
and the invariant that every project lands in exactly one leaf with group totals
summing to the flat total. For the live layer, `test/heartbeat.test.ts` covers
heartbeat shape validation (accepting a torn write that still has an identity,
rejecting one that doesn't), the bounded store (latest-wins, per-session
throttle, per-host ceiling, 15-minute eviction judged on the server clock so a
skewed sender can't pin a dead session alive) and host-alias resolution
(alias → DB fallback → raw passthrough, with the negative-lookup TTL that lets a
brand-new session resolve once its rows are ingested); `test/livestate.test.ts`
covers the working/idle state machine — counter advance and its 90 s window, the
extend-only DB signals with their per-host lag, the ingest-time fold (110 s of
beats with no poll leaves the session idle with a **backdated** `sinceMs`, and
the first poll after that adds no freshness), cold "never observed moving" state
and the fold it drives, future-dated transcript rows rejected as clock skew, the
`signalLagByHost` mapping (bare string roots are local, duplicate host
declarations warn) and a mirror reload resuming the machine rather than
restarting every clock, plus the **needs-attention** half — precedence over
working and idle, the clearing rules (a counter advance after its grace, a
transcript row stamped past the skew margin, a remote clear landing minutes
late, and *neither* time alone nor remote silence until the 30-minute stale
bound), the guarantee that a waiting session is never folded, and the
probably-finished hint's arming floor, backdated window and expiry;
`test/notify.test.ts` covers the optional forwarder against a mocked spawn
(disabled unless configured, argv verbatim with JSON on stdin, the per-session
per-event rate limit, and a spawn that throws being logged rather than raised);
`test/live-format.test.ts` pins the panel's own
arithmetic (duration formatting, the quiet/never-observed distinction, the fold
predicate, the reset projection and the context-chip rounding boundary);
`test/webclient.test.ts` drives the panel's **DOM** against a happy-dom
registered inside that one file (never a repo-wide preload — registration
replaces `globalThis.fetch`, and four test files here drive real Bun servers
over it): parent- and child-row routing across a swap, the grow-from-flat case
the single-handler rule exists for, stable child order over shuffled input, and
the `+N more` cap's expansion surviving a swap and being pruned against the
payload (including while the block is collapsed and its rows unreachable), and
the per-session twisty's tri-state (a hand-collapsed block with a running agent
surviving two poll swaps, both defaults, a toggle that never navigates, the
collapsed chip's count, a pruned id not resurrecting, an exact undo restoring
*untouched* while a toggle against the default is kept, the default being read
off the current render rather than the block's birth payload, and an
agentless interval resetting the choice at the wave boundary), and the
twisty's column being on every parent row (both row kinds carrying it in the
same position, the slot holding no `data-twisty`/glyph/title so it cannot pass
for a control, a click in it routing to the row and toggling nothing, folded
ghosts and between-waves sessions keeping it, and slot↔control swapping both
ways across a poll with exactly one element either way). `test/server.test.ts`
separately guards the inline stylesheet itself: it strips the comments, counts
the blocks the source declares and requires the parser to have produced exactly
that many rules — the sheet lives in a template literal, so a comment that
closes early leaks prose into the CSS, and the prose is then parsed as a
selector that swallows the rule after it. That failure is invisible to `tsc` and
to every other test here, and it has shipped once. Most of that file reaches for
`src/liveview.ts` rather than `webclient.ts`, because that is where the panel
lives — but the entry point is importable now too, and its last describe says
so: importing `webclient.ts` used to paint a route and install two polling
timers (the test process would never exit), and that work moved into `mount()`.
What the block pins is the import being inert (nothing painted, no timer
installed, and a warning saying the dashboard did not boot), `mount()` being
idempotent, and `mount()` booting the whole dashboard on an origin where
`localStorage` throws on every touch — the overview and a session route, the
live panel with its repaint wired through `mount()`, the preferences that could
not be read falling back to their defaults, and the two preference WRITES
(the calibration fold, the timeline's effort toggle) not aborting the handlers
they sit in. And
`test/server.test.ts` adds the routes end to end — `example-laptop` → `macpro`,
the 411/413 size caps checked before the body is read, `/api/live`'s grouping and
DB attribution, the burn chip's three null cases plus its lag-shifted slice, and
`POST /api/attention` end to end (a stamp turning a live row red with its message
excerpt, transcript growth clearing it, and the `unknown-session` / throttled /
411 / 413 / 400 outcomes).

**The capture scripts are tested by spawning them**, end to end, against a
one-shot `Bun.serve` on an ephemeral port: `test/capture-ratelimits.test.ts`,
`test/capture-needs-attention.test.ts` and `test/capture-session-heartbeat.test.ts`
share the rig in `test/capture-env.ts` (not a `*.test.ts`, so importing it from
three files does not re-register anyone's tests); `test/capture-hook-event.test.ts`
covers the same ground for the hook-event script — the always-exit-0 invariant
and the host-local registry — but predates the rig and stands alone. What they
mostly assert is **refusals**, since that is where these scripts earn their
keep: a frozen or regressing rate-limit blob that would clobber a live snapshot,
an *informational* `Notification` (`agent_completed`, `auth_success`) that would
paint a working session red, a hostile session id about to become a path
component, a numeric field that is missing rather than zero, and an oversize
`$ZMX_SESSION` dropped whole so one runaway env var costs the attach link
instead of the row. The two POSTing scripts also pin the **verb and content
type** (`POST` + `application/json`, both of which the server gates on, and
neither of which this rig's permissive server would otherwise notice) and their
`--max-time` bound, against a server that accepts the connection and never
answers.

Every one of them is **hermetic**: the URL and stamp/snapshot-dir env seams are
overridden on every spawn. For the two that POST, `run()` seeds the URL with a
refused loopback address *before* spreading the caller's overrides, because
their defaults point at the live dashboard
(`http://100.64.0.10:8787/api/…`) — a test that forgot to override one would
not fail, it would quietly write to production. `capture-ratelimits.sh` makes no
network call at all; its hazard is the snapshot *directory*, whose default is
`<repo>/data/ratelimits` — the very dir the running server reads — so `run()`
there always points it at a fresh temp dir instead.

The installer is not unit-tested — there is no harness
for a script that rewrites `~/.claude/statusline.sh`, and its idempotence is per
wire-line `grep` guards exercised by re-running it on a real machine.

## Validation against ccusage (B2b)

`scripts/verify-ccusage.ts` ingests the real `~/.claude/projects`, checks that a
second ingest inserts 0 new rows, then compares per-day grand token totals
against `bun x ccusage claude daily --json`, excluding the current (unsettled)
local day:

```bash
bun run scripts/verify-ccusage.ts
```

On the reference machine this reproduces ccusage **to the token** on every
settled day (35/35 at time of writing; only the live current day drifts, since
the two tools snapshot at different moments). Per-project splits differ from
ccusage `--instances` where cwd correction reattributes worktree/subdir
sessions — expected per PLAN.md B2b.

### Deviation from PLAN.md B1

PLAN.md B1 specifies **first-occurrence-wins** dedup, stating it "matches
ccusage." On the real data this is not true: the repeated streaming writes are
consecutive lines where the *later* line carries the complete (larger) usage,
and ccusage keeps that one. First-wins mismatches 22/36 days (systematic
undercount); **latest-occurrence-wins matches ccusage on 36/36 days to the
token**. This library therefore keeps the latest occurrence (by timestamp),
which is also idempotent across incremental rescans-from-0.
