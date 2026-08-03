// CLI entrypoint (PLAN.md B2, B4, B3):
//
//   bun run src/main.ts ingest [--db <path>] [--config <path>] [--relink] [roots...]
//   bun run src/main.ts report [--db <path>]
//   bun run src/main.ts serve  [--db <path>] [--config <path>] [--port N]
//                              [--host H] [--interval M] [roots...]
//   bun run src/main.ts sync   [--config <path>] [--db <path>]
//
// `ingest` scans the given roots (default ~/.claude/projects) and upserts
// per-message rows into a SQLite DB (default data/usage.db); it is idempotent
// and reports how many new rows landed. With `--config` it ingests the local
// tree plus each configured remote tree, attributing rows per host (B3).
// `report` prints per-project and per-day totals straight from the DB. `serve`
// starts the web dashboard, running an incremental ingest on startup and every
// --interval minutes so it stays current. `sync` rsync-pulls each configured
// remote's transcripts over Tailscale SSH, then runs a multi-host ingest. Day
// buckets are local-time, to match ccusage.

import { homedir } from "node:os";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { makeScanner, type RootConfig } from "./scan";
import { MAIN_SESSION_AGENT, SqliteStore } from "./store";
import { DEFAULT_CALIBRATION_PATH, startServer } from "./server";
import { DEFAULT_SESSION_REGISTRY_DIR } from "./reaper";
import {
  DEFAULT_CONFIG_PATH,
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
function parseArgs(argv: string[]): {
  db: string;
  config: string | undefined;
  rest: string[];
} {
  let db = DEFAULT_DB;
  let config: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--db") {
      db = argv[++i] ?? DEFAULT_DB;
    } else if (argv[i] === "--config") {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        config = next;
        i++;
      } else {
        config = DEFAULT_CONFIG_PATH;
      }
    } else {
      rest.push(argv[i]!);
    }
  }
  return { db, config, rest };
}

function openStore(db: string): SqliteStore {
  mkdirSync(dirname(db), { recursive: true });
  return new SqliteStore(db);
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
 * Resolve the roots for ingest/serve: explicit positional roots win (each the
 * store's default local host); otherwise a `--config` gives local + per-host
 * remote roots; otherwise the single-host default (`~/.claude/projects`).
 */
function resolveRoots(
  config: string | undefined,
  positional: string[],
): Array<string | RootConfig> {
  if (positional.length) return positional;
  if (config) return rootsFromConfig(requireConfig(config));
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
  const { db, config, rest } = parseArgs(argv.filter((a) => a !== "--relink"));
  const roots = resolveRoots(config, rest);

  const store = openStore(db);
  if (relink) {
    const cleared = store.resetNonSubagentCursors();
    console.log(`--relink: cleared ${num(cleared)} main-transcript cursors`);
  }
  const before = store.count();
  makeScanner(store).scan(roots);
  const after = store.count();
  store.close();

  console.log(`Ingested into ${db} (default host: ${store.host})`);
  console.log(`Roots: ${describeRoots(roots)}`);
  console.log(`Rows: ${num(after)} total, ${num(after - before)} new`);
}

function report(argv: string[]): void {
  const { db } = parseArgs(argv);
  const store = openStore(db);

  console.log(`Report from ${db}\n`);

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
 * overwhelming majority read `ingest: 0 new rows`; the log this replaces had
 * reached 39,000 lines, in which every line that meant something was buried.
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
      `[${new Date(at).toISOString()}] ingest: ${num(added)} new rows ` +
        `(${num(total())} total)`,
    );
  };
}

/** Parse the serve flags out of argv; leftover positionals are roots. */
function parseServeArgs(argv: string[]): {
  db: string;
  config: string | undefined;
  port: number;
  host: string;
  interval: number;
  roots: string[];
} {
  let db = DEFAULT_DB;
  let config: string | undefined;
  let port = DEFAULT_PORT;
  let host = DEFAULT_HOST;
  let interval = DEFAULT_INTERVAL;
  const roots: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--db") db = argv[++i] ?? DEFAULT_DB;
    else if (a === "--config") {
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
  return { db, config, port, host, interval, roots };
}

async function serve(argv: string[]): Promise<void> {
  const { db, config, port, host, interval, roots: rootArgs } = parseServeArgs(argv);
  const roots = resolveRoots(config, rootArgs);
  const store = openStore(db);
  // The estimated Fable weekly gauge is calibrated in the sync config (if any).
  const cfg = config ? loadConfig(config) : undefined;
  const fableWeeklyBudgetUSD = cfg?.fableWeeklyBudgetUSD;
  const fableWeeklyOffsetUSD = cfg?.fableWeeklyOffsetUSD;
  const weeklyWindowStartISO = cfg?.weeklyWindowStartISO;

  const running = await startServer({
    store,
    port,
    host,
    roots,
    intervalMinutes: interval,
    fableWeeklyBudgetUSD,
    fableWeeklyOffsetUSD,
    weeklyWindowStartISO,
    // Maps the raw `hostname -s` each live heartbeat carries onto this
    // dashboard's host labels; without it every machine shows up under its own
    // real hostname in the live panel (see `SyncConfig.hostAliases`).
    hostAliases: cfg?.hostAliases,
    // Per-host ttyd bases, so a live row under zmx can offer an attach link
    // (see `SyncConfig.liveAttach`). Absent — no links.
    liveAttach: cfg?.liveAttach,
    // Off unless the config asks for it: forwards "needs a human" and "probably
    // finished" to a user command (see `SyncConfig.notifyCommand`).
    notifyCommand: cfg?.notifyCommand,
    calibrationPath: DEFAULT_CALIBRATION_PATH,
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

  console.log(`Claude Usage dashboard on ${running.url}  (db: ${db})`);
  console.log(
    `Ingesting ${describeRoots(roots)} every ${interval} min` +
      (interval === 0 ? " (once, loop disabled)" : ""),
  );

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
 * `sync` (PLAN.md B3): rsync-pull each configured remote's transcript tree over
 * Tailscale SSH into data/remote/<host>/, then run a multi-host ingest across
 * the local + remote trees. Pulling from the dashboard host means only the
 * source machines need Remote Login/SSH enabled. rsync replaces files via
 * temp+rename, which the scanner's offset-invalidation rule already tolerates.
 */
function sync(argv: string[]): void {
  const { db, config } = parseArgs(argv);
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
  const store = openStore(db === DEFAULT_DB && cfg.db ? cfg.db : db);
  const before = store.count();
  makeScanner(store).scan(roots);
  const after = store.count();
  store.close();

  console.log(`Ingested roots: ${describeRoots(roots)}`);
  console.log(`Rows: ${num(after)} total, ${num(after - before)} new`);
}

function main(): void {
  const [cmd, ...argv] = process.argv.slice(2);
  switch (cmd) {
    case "ingest":
      return ingest(argv);
    case "report":
      return report(argv);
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
