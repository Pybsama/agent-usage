// The standalone pipeline backfill (scripts/backfill-pipeline.ts).
//
// The load-bearing test here is the EQUIVALENCE one: the same tree, walked by
// the live scanner and by this script, has to land the same rows in both
// pipeline tables. test/ingest-differential.test.ts already compares the two
// SINKS (in-memory vs SQLite) but never runs a backfill, so nothing until now
// checked the second WALK — the one that visits files in a different order, with
// its own context construction and its own file-level routing.
//
// The fixture tree is `test/fixtures/pipeline/` from the extraction PR, reused
// deliberately: it carries both a main transcript and reviewer subagent
// transcripts, and without the subagent half the parity assertion would prove
// nothing about the one place this walk INVERTS its precedent (the search
// backfill drops subagent files at file level; copied as-is that would backfill
// zero `review_run` rows).
//
// Never against data/usage.db: every case opens its own store in a temp dir. The
// fixture tree itself is only ever read.

import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store";
import { makeScanner, type RootConfig } from "../src/scan";
import { backfill, countTargets, markersFromFile } from "../scripts/backfill-pipeline";
import { collectFiles } from "../scripts/backfill-search";

const root = join(import.meta.dir, "fixtures", "pipeline");
/**
 * The root's label is deliberately NOT the store's own default host below.
 * With the two equal, dropping `host` from the walk's context passed every
 * assertion here — and `host` is the column the 2026-07-07 incident corrupted,
 * in the one table a per-host ledger view reads.
 */
const roots = (): RootConfig[] => [{ dir: root, host: "macpro" }];

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-backfill-pipeline-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const openStore = (name: string) => new SqliteStore(join(dir, name), { host: "mini" });

/** Both pipeline tables, in a stable order, as plain rows. */
function dump(store: SqliteStore) {
  return {
    events: store.db
      .query("SELECT * FROM pipeline_event ORDER BY uuid, kind, tool_use_id, seq")
      .all(),
    runs: store.db.query("SELECT * FROM review_run ORDER BY agent_id").all(),
  };
}

describe("the backfill and the live scanner write the same rows", () => {
  test("one fixture tree, two walks, identical pipeline_event and review_run", () => {
    // NEITHER side pins `isProjectRoot`: both take the production default
    // (`gitProjectRoot`), because that is the predicate the deployed backfill
    // uses and the assertion is about the two walks AGREEING, not about which
    // project the fixture cwds resolve to on the machine running the suite.
    const live = openStore("live.db");
    makeScanner(live).scan(roots());

    const back = openStore("back.db");
    const result = backfill(back, roots());

    expect(dump(back)).toEqual(dump(live));
    // ...and it is not two empty tables agreeing. The subagent half is the point:
    // FIVE reviewer transcripts in the fixture, four of which state a verdict,
    // and the search backfill's file-level exclusion would have found none of
    // them.
    const counts = countTargets(back);
    expect(counts.events).toBeGreaterThan(0);
    expect(counts.runs).toBe(4);
    expect(result.eventsInserted).toBe(counts.events);
    live.close();
    back.close();
  });

  test("the walk INCLUDES subagent transcripts — the one inversion", () => {
    const mains = collectFiles(roots()).map((f) => f.file);
    const all = collectFiles(roots(), { includeSubagents: true }).map((f) => f.file);
    expect(mains.some((f) => f.includes("/subagents/"))).toBe(false);
    expect(all.length).toBeGreaterThan(mains.length);
    expect(all.filter((f) => f.includes("/subagents/")).length).toBe(5);

    // Routing is per file and mutually exclusive, exactly as src/scan.ts routes:
    // a subagent file yields verdicts and no events, a main file the reverse.
    const byFile = collectFiles(roots(), { includeSubagents: true }).map((f) => ({
      file: f.file,
      ...markersFromFile(f),
    }));
    for (const m of byFile) {
      if (m.file.includes("/subagents/")) expect(m.events).toEqual([]);
      else expect(m.runs).toEqual([]);
    }
    expect(byFile.some((m) => m.runs.length > 0)).toBe(true);
    expect(byFile.some((m) => m.events.length > 0)).toBe(true);
  });
});

describe("attribution: the ROOT's host, and the project fallback for a cwd-less entry", () => {
  const CWD = "/Users/rune/source/private/torrent-manager";
  const PROJECT_DIR = "-Users-rune-source-private-torrent-manager";

  /**
   * A tree of its own, because the checked-in fixture carries a `cwd` on every
   * entry and so never exercises the fallback: with it, `fallbackProject:
   * "WRONG"` passed every assertion in this file.
   */
  function writeTree(): RootConfig[] {
    const projects = join(dir, "projects");
    const project = join(projects, PROJECT_DIR);
    mkdirSync(project, { recursive: true });
    const merge = (uuid: string, cwd: string | null) =>
      JSON.stringify({
        type: "assistant",
        ...(cwd ? { cwd } : {}),
        sessionId: "s1",
        uuid,
        timestamp: "2026-08-07T10:00:00.000Z",
        message: {
          role: "assistant",
          id: `m_${uuid}`,
          content: [
            { type: "tool_use", id: `tu_${uuid}`, name: "Bash", input: { command: "gh pr merge --squash" } },
          ],
        },
      }) + "\n";
    // One entry WITH a cwd and one WITHOUT — the second is the only way the
    // dash-encoded directory fallback is ever reached.
    writeFileSync(join(project, "s1.jsonl"), merge("with-cwd", CWD) + merge("no-cwd", null));
    return [{ dir: projects, host: "macpro" }];
  }

  test("rows carry the root's label and the fallback project, not the store's defaults", () => {
    const store = openStore("t.db"); // whose own default host is `mini`
    backfill(store, writeTree());

    expect(
      store.db.query("SELECT uuid, host, project FROM pipeline_event ORDER BY uuid").all(),
    ).toEqual([
      { uuid: "no-cwd", host: "macpro", project: PROJECT_DIR },
      { uuid: "with-cwd", host: "macpro", project: CWD },
    ]);
    store.close();
  });
});

describe("the backfill is idempotent and leaves cursors alone", () => {
  test("a second run writes nothing", () => {
    const store = openStore("t.db");
    const first = backfill(store, roots());
    expect(first.eventsInserted).toBeGreaterThan(0);
    expect(first.runsWritten).toBeGreaterThan(0);
    const afterFirst = countTargets(store);

    const second = backfill(store, roots());
    expect(second.eventsOffered).toBe(first.eventsOffered);
    // Insert-if-absent on the events; on the review runs it is store.ts's
    // `WHERE excluded.timestamp > review_run.timestamp` in `upsertReviewRun` —
    // strictly greater, so re-offering the same verdict entry at the same
    // timestamp is a no-op rather than a rewrite.
    expect(second.eventsInserted).toBe(0);
    expect(second.runsWritten).toBe(0);
    // The rows themselves, before and after — the second run added none.
    expect(countTargets(store)).toEqual(afterFirst);
    // ...and every offer it made is now attributed to the table, not to a
    // within-walk replay: the fresh run's `eventsPresent` was 0.
    expect(first.eventsPresent).toBe(0);
    expect(second.eventsPresent + second.eventsRepeated).toBe(second.eventsOffered);
    expect(second.eventsPresent).toBe(afterFirst.events);
    store.close();
  });

  test("'already present' means the TABLE had it, not this walk offering twice", () => {
    // A fresh database printed "4 already present" on the real corpus, which
    // reads as "the table already had rows" and was in fact the same replayed
    // uuid arriving from two transcripts. The two are counted apart.
    const store = openStore("t.db");
    const result = backfill(store, roots());
    expect(result.eventsPresent).toBe(0);
    expect(countTargets(store).events).toBe(result.eventsInserted);
    expect(result.eventsOffered - result.eventsInserted).toBe(result.eventsRepeated);
    store.close();
  });

  test("a file that cannot be READ is counted, not silently zero", () => {
    // A chmod-000 tree walked green: "Backfilled 0 pipeline events … Cursors …
    // as required", exit 0. Unreadable is now a distinct outcome from "read and
    // yielded nothing", which is what lets the CLI warn (and, past a tenth of
    // the corpus, fail).
    const walked = collectFiles(roots(), { includeSubagents: true });
    const missing = { ...walked[0]!, file: join(dir, "gone.jsonl") };
    expect(markersFromFile(missing)).toEqual({ events: [], runs: [], unreadable: true });

    const store = openStore("t.db");
    expect(backfill(store, roots()).filesUnreadable).toBe(0);
    store.close();
  });

  test("the cursors table is untouched — the 2026-07-07 shape this avoids", () => {
    // WHAT THIS PINS, honestly: that `backfill()`'s walk and its writes leave
    // the table alone. It cannot pin the hazard that motivates the guard —
    // `openStore`'s migrations deleting cursors on a version-behind DB — because
    // that happens in `run()`, before this function is reached. The pre-check
    // that refuses such a database (`assertSchemaCurrent`) is asserted in
    // test/backfill-search.test.ts, which is the module it lives in.
    const store = openStore("t.db");
    // A cursor as a live ingest would have left it: at EOF, which is precisely
    // why an ordinary ingest can never populate these tables and why resetting
    // the cursors instead would replay all of history through every other sink.
    store.set(join(root, "-Users-rune-source-private-claude-usage", "ship.jsonl"), {
      offset: 999,
      size: 999,
      mtimeMs: 1_000_000_000,
    });
    const before = store.db.query("SELECT * FROM cursors ORDER BY file").all();

    const result = backfill(store, roots());

    expect(store.db.query("SELECT * FROM cursors ORDER BY file").all()).toEqual(before);
    // ...and it still wrote its rows, cursor at EOF notwithstanding.
    expect(result.eventsInserted).toBeGreaterThan(0);
    store.close();
  });
});
