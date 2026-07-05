# claude-usage

Track Claude Code token usage and cost per project by parsing the local
transcripts under `~/.claude/projects/**/*.jsonl`. This is **Track B, steps
B1–B4** of [PLAN.md](./PLAN.md): a dependency-free Bun + TypeScript core
library that turns raw JSONL into de-duplicated per-message usage rows and
derived day/project/model aggregates, a SQLite store, an
`ingest`/`report`/`serve` CLI + web dashboard, and **cross-machine collection
(B3)**: one dashboard host rsync-pulls other machines' transcripts over
Tailscale SSH and attributes every row to the machine it came from.

No runtime dependencies, no framework — just Bun and the standard library.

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

## Layout

| File | Purpose |
|---|---|
| `src/pricing.ts` | Model pricing table + cost math (**edit prices here**) |
| `src/project.ts` | `cwd` → canonical project-root normalization |
| `src/parse.ts` | One JSONL line → a `UsageRow` (or null) |
| `src/scan.ts` | Recursive incremental scanner + dedup |
| `src/aggregate.ts` | Day / project / grand-total / unknown-model views |
| `src/store.ts` | SQLite per-message store + cursor persistence + query helpers |
| `src/format.ts` | Token/cost formatting, date buckets, chart scaling (shared, tested) |
| `src/server.ts` | `Bun.serve` dashboard: JSON API + inline HTML shell |
| `src/webclient.ts` | Browser client (bundled to `/app.js` by Bun); SVG charts |
| `src/config.ts` | Sync config parse + root resolution + rsync argv (B3) |
| `src/main.ts` | `ingest` / `report` / `serve` / `sync` CLI |
| `deploy/*.plist` | launchd templates for the sync + serve jobs (B3) |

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
other machine), `--interval 5` minutes (`0` = ingest once, no loop).

**Views.** Projects overview (default): a sortable table of every project — last
activity, total tokens/cost, cost this week, session count, host. Click a row
for the project detail: hand-rolled SVG daily cost/token bar charts, the
per-model split, and recent sessions. A totals header shows all-time / this
month / this week / today cost and tokens, with a visible warning banner when
the unknown-model (unpriced) bucket is non-empty.

**JSON API.**

| Route | Returns |
|---|---|
| `GET /api/summary` | `{ host, generatedAt, allTime, today, thisWeek, thisMonth, unknownModel[] }` — all `Totals`, buckets in local time |
| `GET /api/projects` | `{ projects[] }` — per-project totals + `lastActivity`, `sessionCount`, `hosts[]`, `costThisWeek`, newest-active first |
| `GET /api/usage?project=&from=&to=` | `{ days[] }` — daily `Totals`, optionally filtered by project and inclusive local-date range |
| `GET /api/sessions?project=&limit=` | `{ sessions[] }` — recent sessions with folded totals, newest first (default limit 50) |
| `GET /api/models?project=` | `{ models[] }` — per-model token/cost split for a project (`priced` flags the unknown-model bucket) |

`GET /` serves the HTML shell and `GET /app.js` the bundled client. `/api/models`
is an addition beyond PLAN.md B4's three named routes — it backs the detail
view's model split without overloading `/api/usage`.

Storage details: per-message rows keyed on `(message_id, request_id)` with
`timestamp`, `model`, `host` (this machine's short hostname by default),
`project`, `source_file` and the split token fields. On a key conflict the
newer-timestamp row wins (latest-occurrence dedup — see below). Day/project
aggregates are derived on read (SQL views + pricing-aware query helpers),
bucketing days in **local time** to match ccusage.

## Cross-machine collection (B3)

The dashboard runs on one host (the "dashboard host") and **pulls** every other
machine's transcripts to it with rsync over Tailscale SSH, so only the *source*
machines need Remote Login enabled — the dashboard host needs no inbound SSH.
Each transcript tree is ingested into the one DB and tagged with the machine it
came from (the `host` column); the projects overview shows a project's `hosts[]`
and the totals are combined, never double counted.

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
  "remotes": [
    { "host": "macpro", "sshTarget": "macpro:.claude/projects/", "root": "data/remote/macpro" }
  ]
}
```

- `localRoot` / `localHost` — this machine's tree and its host label (default:
  `~/.claude/projects` and this machine's short hostname).
- `remotes[]` — each is `{ host, sshTarget, root? }`. `sshTarget` is a plain
  rsync/SSH source (`<sshHost>:<path>/`); `host` is the label its rows get;
  `root` is where the pulled copy lands (default `data/remote/<host>`).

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

### launchd (dashboard host)

Two LaunchAgent templates live in `deploy/`. Fill in the `__BUN__` (from
`which bun`) and `__REPO__` (this checkout's absolute path) placeholders, then
bootstrap them:

```bash
# 1. sync every 10 minutes
cp deploy/com.rune.claude-usage-sync.plist ~/Library/LaunchAgents/
#    edit __BUN__ / __REPO__ in the copy
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.rune.claude-usage-sync.plist
launchctl kickstart -k gui/$(id -u)/com.rune.claude-usage-sync   # run once now

# 2. keep the dashboard up (bound to 0.0.0.0 -> reachable over Tailscale)
cp deploy/com.rune.claude-usage-serve.plist ~/Library/LaunchAgents/
#    edit __BUN__ / __REPO__ in the copy
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.rune.claude-usage-serve.plist
```

Logs go to `/tmp/claude-usage-{sync,serve}.{out,err}.log`. Remove a job with
`launchctl bootout gui/$(id -u)/com.rune.claude-usage-sync`.

### Mac Pro (source machine) setup, end to end

On the **Mac Pro** (the always-on source):

1. **Stop history loss** — set `cleanupPeriodDays` in `~/.claude/settings.json`
   so transcripts aren't deleted after ~30 days (PLAN.md step 0):
   ```json
   { "cleanupPeriodDays": 3650 }
   ```
2. **Enable Remote Login** so the dashboard host can pull over SSH:
   System Settings → General → Sharing → **Remote Login** on (or
   `sudo systemsetup -setremotelogin on`). Confirm both machines are on the
   same Tailscale tailnet.
3. From the **dashboard host**, verify the SSH target works over Tailscale and
   note the exact form to put in `sshTarget`:
   ```bash
   rsync -az --dry-run --delete macpro:.claude/projects/ /tmp/pull-test/
   ```
   Use whatever hostname/user resolves (`macpro`, `user@macpro`, or the
   Tailscale MagicDNS name). That string is the remote's `sshTarget`.

The dashboard host then needs the same `cleanupPeriodDays` for its own local
tree, the `claude-usage.json` above, and the two launchd jobs. That's it — sync
pulls the Mac Pro every 10 minutes and the dashboard shows both machines.

## Tests

```bash
bun test
```

Fixtures under `test/fixtures/` cover duplicate `(message.id, requestId)` with
differing usage, missing `requestId`, subagent nested paths, worktree cwd
normalization, subdir→root mapping, the unknown-model bucket, 5m vs 1h cache
pricing, and offset invalidation on file shrink/replace. `test/store.test.ts`
covers the SQLite store: upsert conflict with older/newer timestamps, cursor
persistence across scanner instances, aged-out file rows surviving re-ingest,
the `host` column default, and local-time day bucketing across a UTC/local day
boundary. `test/format.test.ts` covers the shared formatting/date/chart-scaling
helpers, and `test/server.test.ts` starts the dashboard on an ephemeral port
against a fixture-populated temp DB and exercises every JSON route plus the
HTML/`app.js` static assets. For B3, `test/config.test.ts` covers sync-config
parsing (valid/invalid, duplicate hosts, root resolution, rsync argv),
`test/project.test.ts` covers the remote data-derived project-root heuristic,
and `test/sync.test.ts` covers multi-root ingest with distinct host labels
(same project from two hosts → both hosts, no double count), remote project-root
derivation end to end, and cross-host upsert precedence.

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
