# claude-usage

Bun + TypeScript, **zero runtime dependencies**. Parses `~/.claude/projects/**/*.jsonl`
into per-message usage rows in SQLite, and serves a dashboard as a launchd LaunchAgent.

Full spec: `docs/` — one page per area (`ingest`, `dashboard`, `session-drilldown`,
`live-sessions`, `live-hooks`, `rate-limits`, `cross-machine`, `api`, `architecture`,
`testing`, `otel-grafana`), indexed by `README.md`. Several are 200-600 lines: **grep
`docs/*.md`, don't read a page whole**. The design documents this was built from were
retired to a private wiki outside this repo on 2026-08-05; nothing here depends
on them.

## Commands

```bash
make test        # typecheck (pinned tsc) + bun test  <- the real gate
make restart     # typecheck-only, restart the dashboard, smoke it
make lint        # shellcheck scripts/+deploy/ and plutil -lint (as CI does)
make logs        # tail ~/Library/Logs/claude-usage/
make run         # foreground, Ctrl-C to stop
make backup      # VACUUM INTO data/backups/ — run before ANY migration
bun test test/search.test.ts   # single suite
```

`bun test` **transpiles; it does not type-check.** Never treat a green `bun test`
as a green build — use `make test` or `./node_modules/.bin/tsc --noEmit`.

Restart the dashboard with `make restart`, never `pkill` + `bun run` — it runs as a
launchd job (`com.rune.claude-usage-serve`), and a hand-started process is not it.

## Layout

- `src/` — flat modules, no framework. `store.ts` (SQLite + migrations), `server.ts`
  (HTTP + HTML), `styles.ts` (the dashboard stylesheet, one static template
  literal), `webclient.ts` (browser entry, bundled to `/app.js`),
  `parse.ts`/`scan.ts`/`transcripts.ts` (ingest), `pricing.ts` (static price table).
- `test/` — one `*.test.ts` per module; `fixtures/` holds real transcript samples.
- `scripts/` — `*.sh` capture hooks (status line / hooks) + `*.ts` one-shot tools.
- `deploy/` — four LaunchAgent plists, rendered from `__BUN__`/`__REPO__` templates.
- `data/` — **gitignored, live**: `usage.db` is the production database.

This repo reconstructs history from JSONL. The live OTel → Grafana view is a
separate deployment (`netgate-monitoring`); don't add OTel plumbing here.

## Gotchas

- **The stylesheet has no compiler.** The whole sheet is one static template
  literal in `src/styles.ts`, interpolated into `server.ts`'s `<style>` tag.
  `tsc` sees a string, so it cannot see a broken rule. Three guards do what it
  cannot — `test/styles.test.ts` (braces, flat-sheet, indentation-vs-brace-depth,
  selector survival through Bun's CSS parser), `test/stylesheet.test.ts`
  (comment balance, named rules), and `test/server.test.ts`'s rule-count
  invariant. **Indent two spaces per nesting level**: that is a load-bearing
  convention, not a style preference — it is the only evidence in the file that
  a `}` sits in the wrong place, since every other check reads the braces
  themselves and a moved brace balances. None of them replace loading the page:
  a dropped semicolon and a misspelled property still pass all three. After
  touching it, load the page and look.
- **`data/usage.db` is production.** `make backup` first; migrations are an ordered,
  gapless `user_version` list in `store.ts` (`pre-schema` phase exists for
  table-absence triggers) — append, never renumber.
- **`messages.host` must stay `mini` / `macpro`.** Migrations that rewrite paths have
  rewritten host labels too and corrupted the per-host counters (2026-07-07).
- **`make backfill-search` order matters:** `make backup && make backfill-search`,
  immediately after deploying the code that creates the table. Rows written by the
  serve job first take the low rowids and the backfill refuses rather than misorder.
- **CI is macOS-only by necessity**, not preference: `plutil` has no Linux equivalent
  and `reap-sessions.sh` uses BSD `stat -f` / `ps -o lstart=`.
- `scripts/live-attach.sh` is zsh and is excluded from shellcheck (SC1071). The file
  set is spelled once, in the Makefile's `SHELL_SRC`.
- Rate-limit percentages come **only** from the status-line JSON blob
  (`rate_limits.five_hour` / `.seven_day`), never from transcripts. Account-wide;
  there is no separate Fable-5 bucket. One exception, and it is derived rather
  than reported: `sevenDay.usedPercentageFine` refines that whole-percent integer
  to one decimal by interpolating transcript-derived spend between two of its
  steps (`interpolateGaugePct`, see `docs/rate-limits.md`).
- `claude-usage.json` is the real (gitignored) sync config; commit changes to
  `claude-usage.example.json` instead.
