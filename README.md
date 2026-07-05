# claude-usage

Track Claude Code token usage and cost per project by parsing the local
transcripts under `~/.claude/projects/**/*.jsonl`. This is **Track B, step B1**
of [PLAN.md](./PLAN.md): a dependency-free Bun + TypeScript core library that
turns raw JSONL into de-duplicated per-message usage rows and derived
day/project/model aggregates. Later PRs add SQLite storage (B2), the webapp
(B4), and cross-machine collection (B3).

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
| `src/main.ts` | Sanity-check CLI |

## Run

```bash
bun install            # dev types only (no runtime deps)

# Sanity check: scan ~/.claude/projects and print per-project + daily totals
bun run src/main.ts
# or point it at specific roots:
bun run src/main.ts /path/to/projects /path/to/another
```

## Tests

```bash
bun test
```

Fixtures under `test/fixtures/` cover duplicate `(message.id, requestId)` with
differing usage, missing `requestId`, subagent nested paths, worktree cwd
normalization, subdir→root mapping, the unknown-model bucket, 5m vs 1h cache
pricing, and offset invalidation on file shrink/replace.

## Validation against ccusage

`bun run src/main.ts` reproduces `bun x ccusage claude daily --json` **to the
token and to the cent** on every settled day (all 36 days on the reference
machine; only the live current day drifts, since the two tools snapshot at
different moments). Per-project splits differ from ccusage `--instances` where
cwd correction reattributes worktree/subdir sessions — expected per PLAN.md B2b.

### Deviation from PLAN.md B1

PLAN.md B1 specifies **first-occurrence-wins** dedup, stating it "matches
ccusage." On the real data this is not true: the repeated streaming writes are
consecutive lines where the *later* line carries the complete (larger) usage,
and ccusage keeps that one. First-wins mismatches 22/36 days (systematic
undercount); **latest-occurrence-wins matches ccusage on 36/36 days to the
token**. This library therefore keeps the latest occurrence (by timestamp),
which is also idempotent across incremental rescans-from-0.
