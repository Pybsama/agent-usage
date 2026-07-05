// CLI entrypoint (PLAN.md B2, B4):
//
//   bun run src/main.ts ingest [--db <path>] [roots...]
//   bun run src/main.ts report [--db <path>]
//   bun run src/main.ts serve  [--db <path>] [--port N] [--host H]
//                              [--interval M] [roots...]
//
// `ingest` scans the given roots (default ~/.claude/projects) and upserts
// per-message rows into a SQLite DB (default data/usage.db); it is idempotent
// and reports how many new rows landed. `report` prints per-project and per-day
// totals straight from the DB. `serve` starts the web dashboard, running an
// incremental ingest on startup and every --interval minutes so it stays
// current. Day buckets are local-time, to match ccusage.

import { homedir } from "node:os";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { UsageScanner } from "./scan";
import { SqliteStore } from "./store";
import { startServer } from "./server";

const DEFAULT_DB = "data/usage.db";
const DEFAULT_PORT = 8787;
const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_INTERVAL = 5;

const usd = (n: number) => `$${n.toFixed(2)}`;
const num = (n: number) => n.toLocaleString("en-US");

/** Pull `--db <path>` out of argv; the rest are positional args (roots). */
function parseArgs(argv: string[]): { db: string; rest: string[] } {
  let db = DEFAULT_DB;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--db") {
      db = argv[++i] ?? DEFAULT_DB;
    } else {
      rest.push(argv[i]!);
    }
  }
  return { db, rest };
}

function openStore(db: string): SqliteStore {
  mkdirSync(dirname(db), { recursive: true });
  return new SqliteStore(db);
}

function ingest(argv: string[]): void {
  const { db, rest } = parseArgs(argv);
  const roots = rest.length ? rest : [`${homedir()}/.claude/projects`];

  const store = openStore(db);
  const before = store.count();
  const scanner = new UsageScanner({ cursors: store, rows: store });
  scanner.scan(roots);
  const after = store.count();
  store.close();

  console.log(`Ingested into ${db} (host: ${store.host})`);
  console.log(`Roots: ${roots.join(", ")}`);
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

/** Parse the serve flags out of argv; leftover positionals are roots. */
function parseServeArgs(argv: string[]): {
  db: string;
  port: number;
  host: string;
  interval: number;
  roots: string[];
} {
  let db = DEFAULT_DB;
  let port = DEFAULT_PORT;
  let host = DEFAULT_HOST;
  let interval = DEFAULT_INTERVAL;
  const roots: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--db") db = argv[++i] ?? DEFAULT_DB;
    else if (a === "--port") port = Number(argv[++i]);
    else if (a === "--host") host = argv[++i] ?? DEFAULT_HOST;
    else if (a === "--interval") interval = Number(argv[++i]);
    else roots.push(a!);
  }
  if (!Number.isFinite(port) || port < 0) port = DEFAULT_PORT;
  if (!Number.isFinite(interval) || interval < 0) interval = DEFAULT_INTERVAL;
  return { db, port, host, interval, roots };
}

async function serve(argv: string[]): Promise<void> {
  const { db, port, host, interval, roots: rootArgs } = parseServeArgs(argv);
  const roots = rootArgs.length ? rootArgs : [`${homedir()}/.claude/projects`];
  const store = openStore(db);

  const running = await startServer({
    store,
    port,
    host,
    roots,
    intervalMinutes: interval,
    onIngest: (added) =>
      console.log(
        `[${new Date().toISOString()}] ingest: ${num(added)} new rows ` +
          `(${num(store.count())} total)`,
      ),
  });

  console.log(`Claude Usage dashboard on ${running.url}  (db: ${db})`);
  console.log(
    `Ingesting ${roots.join(", ")} every ${interval} min` +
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
    default:
      console.error(
        "Usage: bun run src/main.ts <ingest|report|serve> [--db <path>] [options] [roots...]",
      );
      process.exit(1);
  }
}

main();
