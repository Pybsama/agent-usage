// Sanity-check CLI: scan ~/.claude/projects and print per-project totals plus
// grand totals and any unknown-model buckets. Not a real UI — just enough to
// eyeball the parser and diff a couple of daily grand totals against
// `bun x ccusage claude daily --json`.

import { homedir } from "node:os";
import { UsageScanner } from "./scan";
import {
  totalsByProject,
  totalsByDay,
  grandTotals,
  unknownModelTokens,
} from "./aggregate";

const usd = (n: number) => `$${n.toFixed(2)}`;
const num = (n: number) => n.toLocaleString("en-US");

function main() {
  const roots = process.argv.slice(2);
  if (roots.length === 0) roots.push(`${homedir()}/.claude/projects`);

  const scanner = new UsageScanner();
  scanner.scan(roots);
  const rows = scanner.rows.values();
  const all = [...rows];

  console.log(`Scanned roots: ${roots.join(", ")}`);
  console.log(`Rows (deduped): ${num(scanner.rowCount)}\n`);

  console.log("Per-project totals:");
  const projects = totalsByProject(all);
  const pad = Math.min(
    60,
    Math.max(...projects.map((p) => p.project.length), 7),
  );
  for (const p of projects) {
    console.log(
      `  ${p.project.padEnd(pad)}  ${usd(p.costUSD).padStart(10)}  ` +
        `${num(p.totalTokens).padStart(14)} tok  ${num(p.messages).padStart(6)} msg`,
    );
  }

  const g = grandTotals(all);
  console.log(
    `\nGrand total: ${usd(g.costUSD)}  ${num(g.totalTokens)} tokens  ` +
      `${num(g.messages)} messages`,
  );

  const unknown = unknownModelTokens(all);
  if (unknown.size > 0) {
    console.log("\nUnknown-model buckets (unpriced tokens):");
    for (const [model, tokens] of unknown) {
      console.log(`  ${model}  ${num(tokens)} tokens`);
    }
  }

  const days = totalsByDay(all).slice(-7);
  console.log("\nLast 7 active days (local tz):");
  for (const d of days) {
    console.log(
      `  ${d.date}  ${usd(d.costUSD).padStart(10)}  ${num(d.totalTokens).padStart(14)} tok`,
    );
  }
}

main();
