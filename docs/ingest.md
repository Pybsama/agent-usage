# Ingest: transcripts → SQLite

> Part of the [claude-usage docs](../README.md#documentation). What reads the
> result: [dashboard](./dashboard.md), [JSON API](./api.md).

## What it does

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

## Ingest and report

```bash
bun install            # dev types only (no runtime deps)
```


`ingest` scans the transcripts and upserts one row per de-duplicated message
into a SQLite DB (default `data/usage.db`, override with `--db`). It is
idempotent — cursors (file offset/size/mtime) are persisted in the DB, so a
re-run reads only appended bytes and inserts 0 new rows when nothing changed.
Rows whose source file has since aged off disk — Claude Code deletes
transcripts after `cleanupPeriodDays` — are **never** deleted from the DB.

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

### Storage

Per-message rows are keyed on `(message_id, request_id)` with `timestamp`,
`model`, `host` (this machine's short hostname by default), `project`,
`source_file` and the split token fields. On a key conflict the newer-timestamp
row wins (latest-occurrence dedup — see
[Why dedup keeps the latest occurrence](#why-dedup-keeps-the-latest-occurrence)). Day/project aggregates
are derived on read (SQL views + pricing-aware query helpers), bucketing days in
**local time** to match ccusage.

### Backups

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

### Searchable transcript text (`message_text` + FTS5)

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

#### Backfilling it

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
one of the transcripts carrying it — the accepted replay-linking risk.

Measured on the full corpus (2026-08-04): 18,615 files → 264,926 rows in **43 s**,
adding **~298 MB** to a 201 MB database. Exhaustively, from `dbstat`: 183 MB
table + 87 MB FTS index + 14.8 MB for the `UNIQUE(uuid, kind)` autoindex +
13.3 MB for `idx_message_text_session`. The two b-trees are 28 MB between them —
roughly a tenth of the total, and the part a "table + index" summary hides.

## Validation against ccusage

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
sessions — which is the intended difference, not a defect.

### Why dedup keeps the latest occurrence

The intuitive dedup policy is **first-occurrence-wins**: keep the first line
that carried a given `(message.id, requestId)`, ignore the rest, and assume that
is what ccusage does. On the real data it is not. The repeated streaming writes
are consecutive lines where the *later* line carries the complete (larger)
usage, and ccusage keeps that one. First-wins mismatches 22/36 days (systematic
undercount); **latest-occurrence-wins matches ccusage on 36/36 days to the
token**. This library therefore keeps the latest occurrence (by timestamp),
which is also idempotent across incremental rescans-from-0.
