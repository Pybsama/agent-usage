// CLI entrypoint (PLAN.md B2):
//
//   bun run src/main.ts ingest [--db <path>] [roots...]
//   bun run src/main.ts report [--db <path>]
//
// `ingest` scans the given roots (default ~/.claude/projects) and upserts
// per-message rows into a SQLite DB (default data/usage.db); it is idempotent
// and reports how many new rows landed. `report` prints per-project and per-day
// totals straight from the DB. Day buckets are local-time, to match ccusage.

import { homedir } from "node:os";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { UsageScanner } from "./scan";
import { SqliteStore } from "./store";

const DEFAULT_DB = "data/usage.db";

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

function main(): void {
  const [cmd, ...argv] = process.argv.slice(2);
  switch (cmd) {
    case "ingest":
      return ingest(argv);
    case "report":
      return report(argv);
    default:
      console.error("Usage: bun run src/main.ts <ingest|report> [--db <path>] [roots...]");
      process.exit(1);
  }
}

main();
