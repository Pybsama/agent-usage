# claude-usage

Track Claude Code token usage and cost per project by parsing the local
transcripts under `~/.claude/projects/**/*.jsonl`. This is **Track B, steps
B1–B2 and B4** of [PLAN.md](./PLAN.md): a dependency-free Bun + TypeScript core
library that turns raw JSONL into de-duplicated per-message usage rows and
derived day/project/model aggregates, a SQLite store, an `ingest`/`report` CLI,
and a `serve` web dashboard. A later PR adds cross-machine collection (B3).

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
| `src/main.ts` | `ingest` / `report` / `serve` CLI |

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
HTML/`app.js` static assets.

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
