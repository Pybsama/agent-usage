// The four fix-round VERIFY counts, off one database, with the snapshot they
// were read at — so a figure quoted in a PR body or an audit can be re-derived
// rather than believed.
//
//   bun run scripts/verify-counts.ts --db <path> [--since <ISO or YYYY-MM-DD>]
//
// `--db` IS REQUIRED and there is no default, deliberately: every other verb in
// this repo resolves `data/usage.db` when none is given, and this one is run
// against scratch copies during review. A tool whose default is production is a
// tool that reads production the one time somebody forgets the flag.
//
// IT OPENS THE DATABASE READ-ONLY, through `SqliteStore.openReadOnly`: no
// migration runs and no writer is opened, so a checkout carrying a new
// migration cannot migrate the file it reads.
//
// WHY THE SNAPSHOT ID. `verifyRounds` and its three siblings are counted over a
// LIVE corpus: the serve job appends while a review runs, so two readings of the
// same file minutes apart differ, and a reviewer replaying a PR body's figures
// gets different ones with nothing wrong anywhere. This prints `message_text`'s
// max id beside the counts, which is the ceiling `scripts/measure-markers.ts`
// pins with `--max-id` and the only thing that makes two readings comparable.

import { Database } from "bun:sqlite";
import { SqliteStore } from "../src/store";
import { buildPipelineLedger, parsePipelineSince } from "../src/pipeline-ledger";

function argOf(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const db = argOf("--db");
if (!db) {
  console.error(
    "usage: bun run scripts/verify-counts.ts --db <path> [--since <ISO or YYYY-MM-DD>]\n" +
      "--db is required: this tool has no production default on purpose.",
  );
  process.exit(2);
}

const since = parsePipelineSince(argOf("--since"), Date.now());
const meta = new Database(db, { readonly: true });
const snapshot = (meta.query("SELECT MAX(id) AS m FROM message_text").get() as { m: number | null })
  .m;
const rows = (
  meta.query("SELECT COUNT(*) AS n FROM pipeline_event WHERE kind = 'gate-verify'").get() as {
    n: number;
  }
).n;

const store = SqliteStore.openReadOnly(db);
const c = buildPipelineLedger(store.pipelineLedgerInput(since, {})).compliance;
store.close();

console.log(`db:            ${db}`);
console.log(`snapshot:      message_text max id ${snapshot}, ${rows} gate-verify rows`);
console.log(`since:         ${since}`);
console.log(`verifyRounds:  ${c.verifyRounds}`);
console.log(`verifySkips:   ${c.verifySkips}`);
console.log(`withDefectSlot:${c.verifyWithDefectSlot}`);
console.log(`defectRounds:  ${c.verifyDefectRounds}`);
console.log(
  `injection rate: ${
    c.verifyWithDefectSlot
      ? `${c.verifyDefectRounds}/${c.verifyWithDefectSlot}`
      : "undefined (no row carries the slot)"
  }`,
);
console.log(`classChecks:   ${c.classChecks}`);
console.log(`rebuildChecks: ${c.rebuildChecks}`);
console.log(`verifyScoped:  ${c.verifyScoped}  withItems: ${c.verifyWithItems}`);
console.log(`verifyUnstated: ${c.verifyUnstated}  rebuildCheckMissing: ${c.rebuildCheckMissing}`);
console.log(`verifyUnmatched: ${c.verifyUnmatched}  rebuildUnmatched: ${c.rebuildUnmatched}`);
