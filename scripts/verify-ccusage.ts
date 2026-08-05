// ccusage cross-check (run manually):
//
//   bun run scripts/verify-ccusage.ts
//
// 1. Ingests the real ~/.claude/projects into a throwaway SQLite DB.
// 2. Runs a SECOND ingest and asserts it inserts 0 new rows (idempotency +
//    persisted-cursor short-circuit).
// 3. Compares per-day grand *token* totals against
//    `bun x ccusage claude daily --json`, EXCLUDING the current (unsettled)
//    local day. Every settled day must match to the token.
//
// Exits non-zero if any settled day disagrees or the idempotency check fails.

import { homedir, tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeScanner } from "../src/scan";
import { SqliteStore } from "../src/store";
import { localDate } from "../src/aggregate";

const roots = [`${homedir()}/.claude/projects`];
const dir = mkdtempSync(join(tmpdir(), "verify-ccusage-"));
const dbPath = join(dir, "usage.db");

function ingest(): { total: number; newRows: number; store: SqliteStore } {
  const store = new SqliteStore(dbPath);
  const before = store.count();
  // The full production sink set, not just cursors+rows: this script is the
  // acceptance check for what an ingest actually writes, so it must exercise
  // the same wiring `usage ingest` does.
  makeScanner(store).scan(roots);
  const total = store.count();
  return { total, newRows: total - before, store };
}

async function main() {
  console.log(`Ingesting ${roots.join(", ")} -> ${dbPath}`);
  const first = ingest();
  console.log(`  first ingest:  ${first.total} rows (${first.newRows} new)`);
  first.store.close();

  const second = ingest();
  console.log(`  second ingest: ${second.total} rows (${second.newRows} new)`);
  const dayRows = second.store.dayTotals();
  second.store.close();

  const idempotent = second.newRows === 0;
  console.log(`\nIdempotency: ${idempotent ? "PASS" : "FAIL"} (second run added ${second.newRows} rows)`);

  // Our per-day totals.
  const ours = new Map<string, number>();
  for (const d of dayRows) ours.set(d.date, d.totalTokens);

  // ccusage per-day totals.
  const proc = Bun.spawnSync(["bun", "x", "ccusage", "claude", "daily", "--json"]);
  if (!proc.success) {
    console.error("ccusage failed:", proc.stderr.toString());
    process.exit(2);
  }
  const cc = JSON.parse(proc.stdout.toString()) as {
    daily: { date: string; totalTokens: number }[];
  };
  const theirs = new Map<string, number>();
  for (const d of cc.daily) theirs.set(d.date, d.totalTokens);

  const today = localDate(new Date().toISOString());
  const days = [...new Set([...ours.keys(), ...theirs.keys()])]
    .filter((d) => d !== today)
    .sort();

  let mismatches = 0;
  console.log(`\nPer-day grand totals (excluding current day ${today}):`);
  for (const d of days) {
    const o = ours.get(d) ?? 0;
    const t = theirs.get(d) ?? 0;
    const ok = o === t;
    if (!ok) mismatches++;
    const flag = ok ? "ok " : "DIFF";
    if (!ok) {
      console.log(`  ${d}  ${flag}  ours=${o}  ccusage=${t}  delta=${o - t}`);
    }
  }
  console.log(`  ${days.length} settled days compared, ${days.length - mismatches} matched, ${mismatches} differ`);

  rmSync(dir, { recursive: true, force: true });

  if (!idempotent || mismatches > 0) process.exit(1);
  console.log("\nccusage cross-check: PASS");
}

main();
