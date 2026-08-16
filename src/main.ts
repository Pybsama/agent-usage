// CLI entrypoint:
//
//   bun run src/main.ts ingest [--db <path>] [--config <path>] [--relink] [roots...]
//   bun run src/main.ts report [--db <path>]
//   bun run src/main.ts serve  [--db <path>] [--config <path>] [--port N]
//                              [--host H[,H...]] [--interval M] [roots...]
//   bun run src/main.ts sync   [--config <path>] [--db <path>]
//
// `ingest` scans the given Claude roots (default ~/.claude/projects) plus the
// local Codex rollout root (default ~/.codex/sessions), and upserts Claude
// messages plus native Codex session/turn facts into a SQLite DB (default
// data/usage.db). With `--config` it also
// ingests each configured remote Claude tree, attributing rows per host.
// `report` prints per-project and per-day totals straight from the DB. `serve`
// starts the web dashboard, running an incremental ingest on startup and every
// --interval minutes so it stays current. `sync` rsync-pulls each configured
// remote's transcripts over Tailscale SSH, then runs a multi-host ingest. Day
// buckets are local-time, to match ccusage.

import { homedir } from "node:os";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { makeScanner, type RootConfig } from "./scan";
import { CodexRolloutScanner } from "./codex-ingest";
import { MAIN_SESSION_AGENT, shortHostname, SqliteStore } from "./store";
import { MergeConfirmRefresher } from "./merge-confirm";
import {
  buildPipelineLedger,
  parsePipelineSince,
  renderPipelineMarkdown,
} from "./pipeline-ledger";
import {
  DEFAULT_CALIBRATION_PATH,
  DEFAULT_WEEKLY_GAUGE_PATH,
  startServer,
} from "./server";
import { DEFAULT_SESSION_REGISTRY_DIR } from "./reaper";
import {
  DEFAULT_CONFIG_PATH,
  codexRootDir,
  knownHostsFromConfig,
  loadConfig,
  remoteRootDir,
  rootsFromConfig,
  rsyncArgs,
  type SyncConfig,
} from "./config";

const DEFAULT_DB = "data/usage.db";
const DEFAULT_PORT = 8787;
const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_INTERVAL = 5;

const usd = (n: number) => `$${n.toFixed(2)}`;
const num = (n: number) => n.toLocaleString("en-US");

/**
 * Pull `--db <path>` and `--config <path>` out of argv; the rest are positional
 * args (roots). `--config` with no value means "use the default config path".
 */
export function parseArgs(argv: string[]): {
  db: string;
  /**
   * Whether `--db` was TYPED, as opposed to `db` being the default. `resolveDb`
   * needs the difference: `--db data/usage.db` and no `--db` at all produce the
   * same string, and only one of them is an instruction.
   */
  dbExplicit: boolean;
  config: string | undefined;
  /**
   * `report --pipeline`: emit the shipping-pipeline ledger INSTEAD of the usage
   * report. A flag rather than a subcommand because `report` has no subcommand
   * layer and adding one for this would change how every existing invocation is
   * spelled.
   */
  pipeline: boolean;
  /** `--since <ISO instant or YYYY-MM-DD>`. Only `--pipeline` reads it. */
  since: string | undefined;
  /**
   * `report --pipeline --no-refresh`: read the confirmations already stored
   * instead of scraping `git log` and WRITING to the database. `report` reads
   * everywhere else, so the write has to be refusable.
   */
  noRefresh: boolean;
  rest: string[];
} {
  let db = DEFAULT_DB;
  let dbExplicit = false;
  let config: string | undefined;
  let pipeline = false;
  let since: string | undefined;
  let noRefresh = false;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--db") {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        db = argv[++i];
        dbExplicit = true;
      }
    } else if (argv[i] === "--config") {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        config = next;
        i++;
      } else {
        config = DEFAULT_CONFIG_PATH;
      }
    } else if (argv[i] === "--pipeline") {
      pipeline = true;
    } else if (argv[i] === "--no-refresh") {
      noRefresh = true;
    } else if (argv[i] === "--since") {
      const next = argv[i + 1];
      // A bare `--since` used to be dropped silently and the report then covered
      // the default window while looking like it covered the one that was asked
      // for. An empty value reaches the shared parser, which rejects it.
      since = next && !next.startsWith("--") ? argv[++i] : "";
    } else {
      rest.push(argv[i]!);
    }
  }
  return { db, dbExplicit, config, pipeline, since, noRefresh, rest };
}

/**
 * Open the DB for a CLI command.
 *
 * `cfg`, when there is one, supplies the three things the store cannot work out
 * for itself and must never guess:
 *
 *   * `pathBase` — the config file's own directory, the base the one-time
 *     path-absolutization migration rewrites relative `source_file`/`cursors`
 *     keys against, and the base the write-time path guard measures new keys
 *     against. Without a config the migration declines rather than inventing a
 *     base (which is what `process.cwd()` was).
 *   * `knownHosts` — every host label the config can legitimately produce, so an
 *     ingest that would write anything else fails loudly instead of silently
 *     relabelling history.
 *   * `host` — the label THIS machine's own rows get. It must come from the same
 *     file as `knownHosts` or the two contradict each other: the store defaults
 *     to `shortHostname()` ("example-mini"), the config's labels are "mini" and
 *     "macpro", and a store built from both would refuse its own first local row.
 *     That is not hypothetical — it is `ingest --config X <root>` and
 *     `serve --config X --root <dir>`, both of which take the positional-root
 *     path where nothing else stamps a host.
 *
 * The histogram line goes to stdout for the same reason: it is the pre-flight
 * before a migration touches history, and until now the only place it existed
 * was as an instruction in a code comment.
 */
export function openStore(db: string, cfg?: SyncConfig | null): SqliteStore {
  mkdirSync(dirname(db), { recursive: true });
  return new SqliteStore(db, {
    ...(cfg?.baseDir ? { pathBase: cfg.baseDir } : {}),
    ...(cfg
      ? {
          knownHosts: knownHostsFromConfig(cfg),
          host: cfg.localHost ?? shortHostname(),
        }
      : {}),
    onOpenLog: (line) => console.log(line),
  });
}

/**
 * Which DB file a command opens: a TYPED `--db` always wins, otherwise the
 * config's (already absolute) `db`, otherwise the cwd-relative default.
 *
 * Preferring the config's path is what makes the deployed job independent of its
 * working directory: the serve LaunchAgent passes an absolute `--config` and no
 * `--db` at all, and relied on `WorkingDirectory` being the repo for
 * `data/usage.db` to mean the right file. Only `sync` already did this; the
 * other three, `serve` — the one that runs unattended — included, did not.
 *
 * `explicit` is why this takes three arguments instead of comparing to
 * `DEFAULT_DB`: `--db data/usage.db` and no `--db` are the same string, and
 * string-comparing them silently ignored an operator who had typed the path out.
 */
export function resolveDb(
  db: string,
  cfg: SyncConfig | null | undefined,
  explicit: boolean,
): string {
  return !explicit && cfg?.db ? cfg.db : db;
}

function requireConfig(path: string): SyncConfig {
  let cfg: SyncConfig | null;
  try {
    cfg = loadConfig(path);
  } catch (e) {
    console.error(`Invalid config ${path}: ${(e as Error).message}`);
    process.exit(1);
  }
  if (!cfg) {
    console.error(`Config not found: ${path}`);
    console.error(
      `Copy claude-usage.example.json to ${DEFAULT_CONFIG_PATH} and edit it.`,
    );
    process.exit(1);
  }
  return cfg;
}

/**
 * The config a READ-ONLY command should use when none was named: the default
 * path if it is there, and nothing if it is not.
 *
 * A typed `--config` stays `requireConfig` — a path the operator spelled out and
 * that fails to load is an error. Its ABSENCE is not, because `report` has
 * always worked configless on a machine that has no `claude-usage.json`.
 *
 * What it fixes: `report --pipeline` without `--config` ran with an empty
 * `repoPaths`, so the ledger's repo ALIASES were empty and one real merge
 * recorded under two keys stayed two rows — `gh pr merge 313 --repo
 * acme-org/acme-platform-e2e` in one Bash block and its squash message composed in
 * `/Users/rune/source/work/acme-platform-e2e` in another split acme-platform-e2e#313 into a
 * phantom merged row plus a phantom composed-unconfirmed one. The same run also
 * read `data/usage.db` relative to the cwd rather than the configured database.
 * An INVALID default config is still loud: it is reported and then ignored,
 * rather than silently producing a report about a different window.
 */
function defaultConfigIfPresent(): SyncConfig | null {
  try {
    return loadConfig(DEFAULT_CONFIG_PATH);
  } catch (e) {
    console.error(`Ignoring invalid config ${DEFAULT_CONFIG_PATH}: ${(e as Error).message}`);
    return null;
  }
}

/**
 * Resolve the roots for ingest/serve: explicit positional roots win (each the
 * store's default local host); otherwise a `--config` gives local + per-host
 * remote roots; otherwise the single-host default (`~/.claude/projects`).
 *
 * Exported for scripts/backfill-search.ts, which resolves the same three cases
 * and must not be a second opinion about them. It pins the host label on the
 * positional case itself (`--root` there REQUIRES `--host`), which is the one
 * thing it needs that this cannot give it: a bare positional root here means
 * "the store's own default label", and for a rsync'd remote tree that label is
 * a lie that first-seen-wins then makes permanent.
 */
export function resolveRoots(
  cfg: SyncConfig | null,
  positional: string[],
): Array<string | RootConfig> {
  if (positional.length) return positional;
  if (cfg) return rootsFromConfig(cfg);
  return [`${homedir()}/.claude/projects`];
}

function describeRoots(roots: Array<string | RootConfig>): string {
  return roots
    .map((r) => (typeof r === "string" ? r : `${r.dir} [${r.host ?? "local"}]`))
    .join(", ");
}

function ingest(argv: string[]): void {
  // --relink: clear every main-transcript cursor first, forcing a full re-read
  // that re-collects agentId -> subagent-type links. The recovery path when an
  // old-code ingest consumed the migration's one-time cursor reset (see
  // SqliteStore.resetNonSubagentCursors).
  const relink = argv.includes("--relink");
  const { db, dbExplicit, config, rest } = parseArgs(argv.filter((a) => a !== "--relink"));
  // ONE load, so the roots, the host allow-list and the migration base all come
  // from the same file — two loads could not disagree today, but the base is the
  // sort of thing that must be provably the same one.
  const cfg = config ? requireConfig(config) : null;
  const roots = resolveRoots(cfg, rest);

  const dbPath = resolveDb(db, cfg, dbExplicit);
  const store = openStore(dbPath, cfg);
  if (relink) {
    const cleared = store.resetNonSubagentCursors();
    console.log(`--relink: cleared ${num(cleared)} main-transcript cursors`);
  }
  const before = store.count();
  makeScanner(store).scan(roots);
  new CodexRolloutScanner(store).scan(codexRootDir(cfg));
  const after = store.count();
  const codex = store.codexCounts();
  store.close();

  console.log(`Ingested into ${dbPath} (default host: ${store.host})`);
  console.log(`Roots: ${describeRoots(roots)}`);
  console.log(`Codex root: ${codexRootDir(cfg)}`);
  console.log(`Claude message rows: ${num(after)} total, ${num(after - before)} new`);
  console.log(
    `Codex native rows: ${num(codex.sessions)} sessions, ${num(codex.turns)} turns`,
  );
}

/**
 * `report --pipeline --since <date>`: the shipping-pipeline ledger as markdown
 * — the "round-N report starter" five audits produced by hand.
 *
 * IT WRITES, and says so on stderr before it does. `report` is a read-only verb
 * everywhere else, so the one command that scrapes `git log` and upserts
 * `merge_confirm` into the DB announces the database it is about to write and
 * offers `--no-refresh`, which reads the confirmations already stored.
 *
 * The refresh runs FIRST and is FORCED (bypassing the refresher's interval,
 * never its in-flight guard): a one-shot CLI run that printed a stale
 * confirmation set because a dashboard had scraped nine minutes earlier would be
 * reporting merges as unconfirmed for no reason the operator can see. It is also
 * fail-soft — a repo that cannot be resolved or whose `git log` fails is a LINE
 * in the report, not an aborted report.
 */
async function pipelineReport(
  store: SqliteStore,
  cfg: SyncConfig | null,
  dbPath: string,
  configPath: string | null,
  since: string | undefined,
  noRefresh: boolean,
): Promise<void> {
  const sinceIso = parsePipelineSince(since, Date.now());
  let refresh: { ranAt: string; caveat: string; lines: string[] } | null = null;
  if (noRefresh) {
    console.error(`Reading ${dbPath} (no merge_confirm refresh: --no-refresh).`);
  } else {
    console.error(
      `Refreshing merge_confirm in ${dbPath} from local git checkouts ` +
        `(read-only elsewhere; pass --no-refresh to skip the write).`,
    );
    const refresher = new MergeConfirmRefresher();
    const report = await refresher.refresh(
      {
        sink: store,
        repos: store.pipelineRepoKeys(sinceIso),
        repoPaths: cfg?.repoPaths,
        sinceIso,
      },
      true,
    );
    const lines = report.repos.map((r) =>
      r.skipped
        ? `\`${r.repo}\` — ${r.skipped}${r.path ? ` (${r.path})` : ""}${r.error ? `: ${r.error}` : ""}`
        : `\`${r.repo}\` — ${r.confirmed} confirmation${r.confirmed === 1 ? "" : "s"} from ` +
          `${r.scanned} commit${r.scanned === 1 ? "" : "s"} in ${r.path}`,
    );
    refresh = { ranAt: report.ranAt, caveat: report.caveat, lines };
  }
  const ledger = buildPipelineLedger(
    store.pipelineLedgerInput(sinceIso, { repoPaths: cfg?.repoPaths }),
  );
  console.log(
    renderPipelineMarkdown(ledger, {
      generatedAt: new Date().toISOString(),
      sinceIso,
      configPath,
      dbPath,
      refresh,
    }),
  );
}

async function report(argv: string[]): Promise<void> {
  const { db, dbExplicit, config, pipeline, since, noRefresh } = parseArgs(argv);
  // A named config is required; an unnamed one falls back to the default path if
  // it exists — see `defaultConfigIfPresent` for the ledger this silently broke.
  const cfg = config ? requireConfig(config) : defaultConfigIfPresent();
  const dbPath = resolveDb(db, cfg, dbExplicit);
  const store = openStore(dbPath, cfg);
  // The path that was actually LOADED, which is what the report echoes: `config`
  // when one was typed, the resolved default when that is what answered, and
  // null when neither did.
  const configPath = cfg ? (config ?? DEFAULT_CONFIG_PATH) : null;

  if (pipeline) {
    try {
      await pipelineReport(store, cfg, dbPath, configPath, since, noRefresh);
    } finally {
      store.close();
    }
    return;
  }

  console.log(`Report from ${dbPath}\n`);

  const projects = store.projectTotals();
  console.log("Per-project totals:");
  const pad = Math.min(60, Math.max(...projects.map((p) => p.project.length), 7));
  for (const p of projects) {
    console.log(
      `  ${p.project.padEnd(pad)}  ${usd(p.costUSD).padStart(10)}  ` +
        `${num(p.totalTokens).padStart(14)} tok  ${num(p.messages).padStart(6)} msg`,
    );
  }

  const g = store.grandTotals();
  console.log(
    `\nGrand total: ${usd(g.costUSD)}  ${num(g.totalTokens)} tokens  ` +
      `${num(g.messages)} messages`,
  );

  // Slices per subagent type (plus main-session / unknown buckets) — these sum
  // to the grand total, unlike the built-in insights' overlapping percentages.
  // Skipped when there is nothing beyond the main session (or nothing at all).
  const agents = store.agentTypeTotals();
  if (agents.some((a) => a.agentType !== MAIN_SESSION_AGENT)) {
    console.log("\nPer-agent-type totals:");
    const apad = Math.min(40, Math.max(...agents.map((a) => a.agentType.length)));
    for (const a of agents) {
      const share = g.costUSD > 0 ? ` ${((a.costUSD / g.costUSD) * 100).toFixed(1).padStart(5)}%` : "";
      console.log(
        `  ${a.agentType.padEnd(apad)}  ${usd(a.costUSD).padStart(10)}${share}  ` +
          `${num(a.totalTokens).padStart(14)} tok  ${num(a.messages).padStart(6)} msg`,
      );
    }
  }

  // Skill / MCP slices are OVERLAPPING (a message can carry several tags), so
  // shares can exceed 100% in total and never claim to be a breakdown.
  for (const [kind, title] of [
    ["skill", "Per-skill usage (overlapping slices)"],
    ["mcp", "Per-MCP-server usage (overlapping slices)"],
  ] as const) {
    const tags = store.tagTotals(kind);
    if (!tags.length) continue;
    console.log(`\n${title}:`);
    const tpad = Math.min(40, Math.max(...tags.map((t) => t.name.length)));
    for (const t of tags) {
      const share = g.costUSD > 0 ? ` ${((t.costUSD / g.costUSD) * 100).toFixed(1).padStart(5)}%` : "";
      console.log(
        `  ${t.name.padEnd(tpad)}  ${usd(t.costUSD).padStart(10)}${share}  ` +
          `${num(t.totalTokens).padStart(14)} tok  ${num(t.messages).padStart(6)} msg`,
      );
    }
  }

  const unknown = store.unknownModelTokens();
  if (unknown.size > 0) {
    console.log("\nUnknown-model buckets (unpriced tokens):");
    for (const [model, tokens] of unknown) {
      console.log(`  ${model}  ${num(tokens)} tokens`);
    }
  }

  const days = store.dayTotals();
  console.log("\nPer-day totals (local tz):");
  for (const d of days) {
    console.log(
      `  ${d.date}  ${usd(d.costUSD).padStart(10)}  ${num(d.totalTokens).padStart(14)} tok`,
    );
  }

  store.close();
}

/**
 * How long an all-quiet ingest loop may stay silent before it says so anyway.
 * See `makeIngestLogger`.
 */
export const IDLE_INGEST_LOG_MS = 60 * 60_000;

/**
 * The `serve` ingest tick's logger — QUIET BY DEFAULT.
 *
 * The tick runs once a minute (the serve plist's `--interval 1`) and used to
 * log unconditionally, so the deployed job wrote ~1,440 lines a day whose
 * overwhelming majority read `ingest: 0 new Claude message rows`; the log this
 * replaces had reached 39,000 lines, in which every line that meant something
 * was buried.
 *
 * So: a tick that ingested nothing prints nothing — EXCEPT once an hour, which
 * is the difference between "the loop is running and there is no work" and "the
 * loop died on Tuesday". That heartbeat line is cheap (24/day) and is the only
 * evidence of liveness a human reading the log has; `/metrics` carries the
 * machine-readable version (`claudeusage_ingest_last_success_timestamp_seconds`).
 *
 * `now` and `log` are injectable so the policy can be tested without sleeping
 * for an hour or capturing stdout.
 */
export function makeIngestLogger(
  total: () => number,
  opts: { now?: () => number; log?: (line: string) => void; idleMs?: number } = {},
): (added: number) => void {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((l: string) => console.log(l));
  const idleMs = opts.idleMs ?? IDLE_INGEST_LOG_MS;
  // Starts at "never logged", so the first tick after a restart always prints —
  // a startup line is exactly when a human is looking.
  let lastLoggedMs: number | null = null;
  return (added: number) => {
    const at = now();
    if (added === 0 && lastLoggedMs !== null && at - lastLoggedMs < idleMs) return;
    lastLoggedMs = at;
    log(
      `[${new Date(at).toISOString()}] ingest: ${num(added)} new Claude message rows ` +
        `(${num(total())} total)`,
    );
  };
}

/** Parse the serve flags out of argv; leftover positionals are roots. */
export function parseServeArgs(argv: string[]): {
  db: string;
  /** See `parseArgs`. */
  dbExplicit: boolean;
  config: string | undefined;
  port: number;
  /**
   * One bind address, or a comma-separated list of them — passed through
   * verbatim and split by `parseHostList` in `startServer`, which binds one
   * listener per address. `127.0.0.1,100.64.0.10` is the mini's setting: it
   * keeps loopback (the smoke probe, the local browser) and Tailscale (macpro,
   * the phone) while dropping the home LAN, which reached an unauthenticated
   * dashboard holding verbatim prompt text.
   */
  host: string;
  interval: number;
  roots: string[];
} {
  let db = DEFAULT_DB;
  let dbExplicit = false;
  let config: string | undefined;
  let port = DEFAULT_PORT;
  let host = DEFAULT_HOST;
  let interval = DEFAULT_INTERVAL;
  const roots: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--db") {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        db = argv[++i];
        dbExplicit = true;
      }
    } else if (a === "--config") {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) config = argv[++i];
      else config = DEFAULT_CONFIG_PATH;
    } else if (a === "--port") port = Number(argv[++i]);
    else if (a === "--host") host = argv[++i] ?? DEFAULT_HOST;
    else if (a === "--interval") interval = Number(argv[++i]);
    else roots.push(a!);
  }
  if (!Number.isFinite(port) || port < 0) port = DEFAULT_PORT;
  if (!Number.isFinite(interval) || interval < 0) interval = DEFAULT_INTERVAL;
  return { db, dbExplicit, config, port, host, interval, roots };
}

async function serve(argv: string[]): Promise<void> {
  const { db, dbExplicit, config, port, host, interval, roots: rootArgs } =
    parseServeArgs(argv);
  // Loaded FIRST: the store needs the config's baseDir before it migrates, and
  // the server needs it before it resolves a single stored source_file.
  //
  // `requireConfig`, like every other command — NOT `loadConfig`. A `--config`
  // that fails to load used to yield a null cfg and carry on: no `knownHosts`
  // guard, no `pathBase`, no `sourceBase`, and `resolveDb` falling back to the
  // cwd-relative `data/usage.db`. Under the serve plist (WorkingDirectory = the
  // repo, no `--db`) that IS the live DB, so a typo in the plist's config path
  // would have re-ingested all of history under `shortHostname()` — the
  // 2026-07-07 incident, re-armed and unattended. Exiting 1 with a directed
  // message also ends the stack-trace-per-KeepAlive-restart loop.
  //
  // NO `--config` at all still works configless (`serve <root>` for a local
  // one-off), exactly as on main: the flag's absence is a choice, its failure
  // is not.
  const cfg = config ? requireConfig(config) : undefined;
  const roots = resolveRoots(cfg ?? null, rootArgs);
  const dbPath = resolveDb(db, cfg, dbExplicit);
  const store = openStore(dbPath, cfg);
  const fableWeeklyBudgetUSD = cfg?.fableWeeklyBudgetUSD;
  const fableWeeklyOffsetUSD = cfg?.fableWeeklyOffsetUSD;
  const weeklyWindowStartISO = cfg?.weeklyWindowStartISO;

  const running = await startServer({
    store,
    port,
    host,
    roots,
    intervalMinutes: interval,
    // The base every stored `source_file` resolves against — see
    // `StartServerOptions.sourceBase`. Absent without a config, in which case a
    // relative key renders as an unreadable file rather than a cwd guess.
    ...(cfg?.baseDir ? { sourceBase: cfg.baseDir } : {}),
    fableWeeklyBudgetUSD,
    fableWeeklyOffsetUSD,
    weeklyWindowStartISO,
    codexSessionsDir: codexRootDir(cfg),
    // Maps the raw `hostname -s` each live heartbeat carries onto this
    // dashboard's host labels; without it every machine shows up under its own
    // real hostname in the live panel (see `SyncConfig.hostAliases`).
    hostAliases: cfg?.hostAliases,
    // Per-host ttyd bases, so a live row under zmx can offer an attach link
    // (see `SyncConfig.liveAttach`). Absent — no links.
    liveAttach: cfg?.liveAttach,
    // The shipping-pipeline ledger's repo-key aliases (see `SyncConfig.repoPaths`).
    repoPaths: cfg?.repoPaths,
    // ...and the repo-key → `owner/repo` map the plan page's PR links are built
    // from (see `SyncConfig.repoUrls`). Absent, every PR number is unlinked —
    // which is the common case, and never a guessed coordinate.
    repoUrls: cfg?.repoUrls,
    // The mimir plan directory the live strip joins against, and muninn's base
    // URL for its reader link (see `SyncConfig.planDir`/`muninnUrl`). Both
    // absent on a host with no mimir checkout, which turns the strip off rather
    // than guessing a path — `planDir` arrives ABSOLUTE, resolved against the
    // config file's own directory by `absolutizeConfig`.
    planDir: cfg?.planDir,
    muninnUrl: cfg?.muninnUrl,
    // Off unless the config asks for it: forwards "needs a human" and "probably
    // finished" to a user command (see `SyncConfig.notifyCommand`).
    notifyCommand: cfg?.notifyCommand,
    calibrationPath: DEFAULT_CALIBRATION_PATH,
    // Records what the seven-day gauge read, per week, forever forward — the
    // one number in this dashboard that a re-ingest cannot recover once its
    // window has rolled (see `weeklygauge.ts`). Passed HERE and not defaulted
    // inside `startServer` so no test constructing a server starts writing to
    // the production record.
    weeklyGaugePath: DEFAULT_WEEKLY_GAUGE_PATH,
    // The PR 7 pid reaper, swept in-process every 60 s: sessions whose claude
    // process is gone (kill -9 and Ctrl-C emit no `SessionEnd` on either host)
    // are tombstoned off the LIVE panel. Passed HERE rather than defaulted
    // inside `startServer`, because the sweep shells out to ps/sysctl/pgrep and
    // reads a directory under $HOME — production behaviour that no unit test
    // constructing a server should inherit. A push-only host runs
    // `scripts/reap-sessions.sh` under launchd instead.
    sessionRegistryDir: DEFAULT_SESSION_REGISTRY_DIR,
    onIngest: makeIngestLogger(() => store.count()),
  });

  // The RESOLVED path, not the flag: with a config and no `--db` those differ,
  // and the banner naming a file the process never opened is how you spend an
  // afternoon looking at the wrong DB.
  console.log(`Claude Usage dashboard on ${running.url}  (db: ${dbPath})`);
  console.log(
    `Ingesting ${describeRoots(roots)} every ${interval} min` +
      (interval === 0 ? " (once, loop disabled)" : ""),
  );
  console.log(`Ingesting Codex rollouts from ${codexRootDir(cfg)}`);

  const shutdown = () => {
    console.log("\nShutting down…");
    running.stop();
    store.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

/**
 * `sync` (docs/cross-machine.md): rsync-pull each configured remote's transcript
 * tree over Tailscale SSH into data/remote/<host>/, then run a multi-host
 * ingest across the local + remote trees. Pulling from the dashboard host means
 * only the source machines need Remote Login/SSH enabled. rsync replaces files via
 * temp+rename, which the scanner's offset-invalidation rule already tolerates.
 */
function sync(argv: string[]): void {
  const { db, dbExplicit, config } = parseArgs(argv);
  const cfg = requireConfig(config ?? DEFAULT_CONFIG_PATH);

  if (!cfg.remotes.length) {
    console.log("No remotes configured — nothing to pull. Running local ingest.");
  }

  for (const remote of cfg.remotes) {
    const dest = remoteRootDir(remote);
    mkdirSync(dest, { recursive: true });
    const args = rsyncArgs(remote, dest);
    console.log(`rsync ${remote.sshTarget} -> ${dest}/  (host: ${remote.host})`);
    const proc = Bun.spawnSync(["rsync", ...args], {
      stdout: "inherit",
      stderr: "inherit",
    });
    if (!proc.success) {
      console.error(
        `rsync failed for ${remote.host} (exit ${proc.exitCode}); ` +
          `ingesting whatever is already on disk.`,
      );
    }
  }

  // Ingest local + every remote tree into the one DB, attributing per host.
  const roots = rootsFromConfig(cfg);
  const store = openStore(resolveDb(db, cfg, dbExplicit), cfg);
  const before = store.count();
  makeScanner(store).scan(roots);
  new CodexRolloutScanner(store).scan(codexRootDir(cfg));
  const after = store.count();
  const codex = store.codexCounts();
  store.close();

  console.log(`Ingested roots: ${describeRoots(roots)}`);
  console.log(`Ingested Codex root: ${codexRootDir(cfg)}`);
  console.log(`Claude message rows: ${num(after)} total, ${num(after - before)} new`);
  console.log(
    `Codex native rows: ${num(codex.sessions)} sessions, ${num(codex.turns)} turns`,
  );
}

function main(): void {
  const [cmd, ...argv] = process.argv.slice(2);
  switch (cmd) {
    case "ingest":
      return ingest(argv);
    case "report":
      // The rejection is HANDLED, not fired and forgotten: `report --pipeline`
      // is async, and a floating promise turned a rejected `--since` into an
      // unhandled-rejection trace with exit code 0 — a wrong window reported as
      // a successful run.
      report(argv).catch((e: unknown) => {
        console.error(`report failed: ${(e as Error).message}`);
        process.exit(1);
      });
      return;
    case "serve":
      void serve(argv);
      return;
    case "sync":
      return sync(argv);
    default:
      console.error(
        "Usage: bun run src/main.ts <ingest|report|serve> [--db <path>] [options] [roots...]",
      );
      process.exit(1);
  }
}

// Only when RUN, never when imported: the ingest-log policy above is unit-tested
// by importing this module, and a bare `main()` would fire on that import with
// the test runner's argv (printing usage and calling process.exit).
if (import.meta.main) main();
