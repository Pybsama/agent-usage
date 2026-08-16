# claude-usage

Track Claude Code and Codex CLI token usage by parsing the local transcripts
under `~/.claude/projects/**/*.jsonl` and rollouts under
`~/.codex/sessions/**/*.jsonl`. A dependency-free Bun +
TypeScript core library turns Claude JSONL into de-duplicated per-message usage
rows and Codex rollouts into native session/turn facts, over a SQLite store,
with an `ingest`/`report`/`serve` CLI and a web dashboard. It also collects
**across machines**: one dashboard host gathers the others' transcripts over
Tailscale (rsync-pull, or push from sources that can't run sshd) and attributes
every row to the machine it came from.

No runtime dependencies, no framework — just Bun and the standard library.

> [!WARNING]
> `data/usage.db` contains verbatim prompt text, model prose, tool inputs and
> tool results from your local Claude Code transcripts. The dashboard serves
> that material over HTTP with no authentication. Keep it on localhost with
> `--host 127.0.0.1` unless you have deliberately secured access to it; `serve`
> binds every network interface by default.
>
> The LaunchAgent is the exception, because it is the copy that runs unattended
> and restarts forever: `make install-serve` renders `127.0.0.1` into the plist,
> and reaching it from another machine takes saying so —
> `make install-serve SERVE_HOST=127.0.0.1,<this-host's-tailscale-ip>`. Prefer
> that comma list to `0.0.0.0`: it binds one listener per address, so the
> machines you named reach the dashboard and the rest of your LAN does not.

## Status and scope

This is a personal tool published as-is, not a supported product. It is tightly
coupled to macOS: its launchd deployment, maintenance scripts and CI checks rely
on Apple and BSD utilities. The tested and required runtime is **Bun 1.3.14**;
other Bun versions and operating systems are not supported. There is no support
or compatibility promise, and this project is not affiliated with or endorsed
by Anthropic.

## Quick start

```bash
bun install                        # dev types only (no runtime deps)

bun run src/main.ts ingest         # scan Claude + Codex trees into data/usage.db
bun run src/main.ts report         # per-project and per-day totals
bun run src/main.ts serve --host 127.0.0.1  # dashboard on http://localhost:8787
```

Day to day the Makefile is the interface:

```bash
make test        # typecheck (pinned tsc) + bun test  <- the real gate
make restart     # restart the dashboard service and smoke it
make lint        # shellcheck scripts/ + deploy/, plutil -lint
make logs        # tail ~/Library/Logs/claude-usage/
make backup      # VACUUM INTO data/backups/ — run before ANY migration
```

`bun test` transpiles but does **not** type-check; `make test` is the gate.
Restart the dashboard with `make restart`, never `pkill` + `bun run` — it runs
as a launchd job (`com.rune.claude-usage-serve`), and a hand-started process is
not it.

## What it does

- **Recursive scan** of `~/.claude/projects` — ~78% of transcripts are subagent
  files nested under `<session>/subagents/…`, so a single-level scan massively
  undercounts.
- **Per-message extraction** with the `cache_creation` 5m/1h split, **dedup** on
  `(message.id, requestId)` (latest occurrence wins), and **cost** from a static
  pricing table with an explicit unknown-model bucket — unpriced tokens are
  surfaced, never silently $0.
- **Project attribution by `cwd`**, normalized to the nearest repo root, not the
  lossy dash-encoded directory name.
- **Incremental** rescans via persisted per-file cursors (offset + size + mtime).
- **Codex-native cumulative accounting**: rollout `token_count` snapshots are
  differenced component by component, repeats add nothing, and a counter
  decrease opens a new non-negative epoch without rebilling components that
  remained monotonic. Native session/turn ancestry and
  input, cached-input, cache-write, output and reasoning-output facts remain
  separate in SQLite; no prompt or reasoning text is copied by this adapter.
  These native facts do not enter the Claude message aggregates yet; the next
  provider-aware aggregate change will expose them through the shared views.
- **Subagent, skill and MCP attribution**: every row carries the agent it ran
  as, the skill/slash-command span it was part of, and the MCP servers it hit.
- **A dashboard** over the same DB: projects tree, session drill-down and agent
  sheet, live sessions across machines, realtime 5h/weekly limit gauges, ⌘K
  full-text search over transcript text.
- **A local Codex weekly gauge** sourced from the exact
  seven-day quota snapshot Codex CLI persists under `~/.codex/sessions`, with
  the latest session's token breakdown shown as context rather than cost — and
  a switch in the limits panel's head for readers who are not on Codex.

Reproduces `ccusage`'s per-day totals to the token on every settled day — see
[Validation against ccusage](./docs/ingest.md#validation-against-ccusage).

## Documentation

The detail lives under [`docs/`](./docs); this README is the map.

| Page | What's in it |
|---|---|
| [docs/ingest.md](./docs/ingest.md) | The pipeline: what the scanner extracts, `ingest`/`report`, backups, searchable transcript text (FTS5), shipping-pipeline markers (`pipeline_event` / `review_run`) and the ledger derived from them (`report --pipeline`), ccusage validation |
| [docs/dashboard.md](./docs/dashboard.md) | `serve`, the SessionStart auto-starter, views, project grouping, ⌘K search, project page, charts |
| [docs/session-drilldown.md](./docs/session-drilldown.md) | Session detail page, prompts panel, the waterfall, and the subagent **agent sheet** (Story / Log layouts, ribbon, effort reads) |
| [docs/live-sessions.md](./docs/live-sessions.md) | The LIVE panel: hook-event signal, working/idle state machine, money rail, subagent tree, needs-attention |
| [docs/live-hooks.md](./docs/live-hooks.md) | **Setting the live panel up** — the ordered per-machine checklist, the capture hooks, `notifyCommand` forwarding, **what the event carries** (the inbound field contract), the pid reaper |
| [docs/rate-limits.md](./docs/rate-limits.md) | 5-hour / weekly / Fable-5 gauges, estimated limits, pacing, burn-up chart, out-of-band resets |
| [docs/cross-machine.md](./docs/cross-machine.md) | Collecting from other machines: `claude-usage.json`, rsync pull and push mode, per-host attribution, launchd job layout |
| [docs/api.md](./docs/api.md) | The JSON API — every route, its envelope, and the privacy note |
| [docs/architecture.md](./docs/architecture.md) | File-by-file table: what each `src/`, `scripts/` and `deploy/` file is for |
| [docs/testing.md](./docs/testing.md) | `make test`, the suite's shape, CI, the gates around a restart, and **what `make test` cannot reach** — the rendered page, measured by `scripts/measure-live-row.ts` |
| [docs/otel-grafana.md](./docs/otel-grafana.md) | The companion live-metrics setup: Claude Code's own OpenTelemetry export → Grafana |
| [docs/frozen-ratelimit-blobs.md](./docs/frozen-ratelimit-blobs.md) | Incident note (2026-07-07): why the weekly gauge flapped, and the fix |

## Layout

- `src/` — flat modules, no framework. `store.ts` (SQLite + migrations),
  `server.ts` (HTTP + HTML), `styles.ts` (the dashboard stylesheet, one static
  template literal interpolated into `server.ts`'s `<style>` tag),
  `webclient.ts` (browser entry, bundled to `/app.js`),
  `parse.ts`/`scan.ts`/`transcripts.ts` (Claude ingest),
  `codex-ingest.ts` (Codex rollout ingest), `pricing.ts`
  (static price table — **edit prices here**).
- `test/` — one `*.test.ts` per module; `fixtures/` holds real transcript samples.
- `scripts/` — `*.sh` capture hooks (status line / hook events) + `*.ts` one-shot tools.
- `deploy/` — four LaunchAgent plists, rendered from `__BUN__`/`__REPO__`
  templates. Per-host instructions: [`deploy/README.md`](./deploy/README.md).
- `data/` — **gitignored, live**: `usage.db` is the production database.

Full file-by-file table: [docs/architecture.md](./docs/architecture.md).
