// Differential test: the same transcript tree through the scanner's in-memory
// `Map*Store` defaults and through the SQLite sinks (`makeScanner`), compared
// field for field.
//
// src/scan.ts states this as PROSE — "FIELD FOR FIELD with
// `SqliteStore.upsertLink`'s COALESCE merge", "matching the SQLite upsert field
// for field" — on four of the nine sinks. Prose does not fail a build. The
// Map* implementations are kept precisely so they can serve as the reference
// implementation here, so this is what makes the two families' merge rules
// (latest-timestamp-wins rows and review runs, half-merging links, per-field
// agent types, insert-if-absent tags, titles, text and pipeline events) an
// enforced invariant instead of a comment.

import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageScanner, makeScanner, type RootConfig } from "../src/scan";
import { SqliteStore } from "../src/store";
import { PIPELINE_MARKERS_VERSION } from "../src/pipeline-markers";
import {
  appendIngestFixtureTail,
  dumpScanner,
  dumpSqlite,
  writeIngestFixture,
  FIXTURE_AGENT_ID,
  FIXTURE_AGENT_TYPE,
  FIXTURE_ASSISTANT_TEXT,
  FIXTURE_CLOSING_GATE_QUOTE,
  FIXTURE_CWD,
  FIXTURE_DESCRIPTION_STORED,
  FIXTURE_FINISHED_AT,
  FIXTURE_PATHS_TEXT,
  FIXTURE_REPLAYED_TEXT,
  FIXTURE_REVIEW_FINDINGS,
  FIXTURE_REVIEW_QUOTE,
  FIXTURE_REVIEW_TS,
  FIXTURE_ROW_COUNT,
  FIXTURE_SESSION,
  FIXTURE_TITLE,
} from "./ingest-fixture";

// The fixture cwd does not exist on any machine running this suite, so the
// default `.git` predicate would answer "not a root" for it. Pinned, as every
// other scan suite does, so project attribution is the same on both sides for
// the same reason rather than by accident.
const isProjectRoot = (p: string) => p === FIXTURE_CWD;

let dir: string;
let root: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-differential-"));
  root = writeIngestFixture(dir);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/**
 * The root as a `RootConfig` with an explicit host, on BOTH sides. A bare-string
 * root leaves `messages.host` to the store's default, which the in-memory side
 * has no counterpart for — so the column would have to be excluded from the
 * dump, and `host` is precisely the column the 2026-07-07 incident corrupted.
 */
const hosted = (path: string): RootConfig => ({ dir: path, host: "h" });

/** Scan the fixture through the SQLite sinks and hand back the open store. */
function sqliteScan(): SqliteStore {
  const store = new SqliteStore(join(dir, "d.db"), { host: "h" });
  makeScanner(store, isProjectRoot).scan([hosted(root)]);
  return store;
}

describe("Map* sinks and SQLite sinks agree field for field", () => {
  test("one scan of the fixture tree lands identically in both", () => {
    const mem = new UsageScanner({ isProjectRoot });
    mem.scan([hosted(root)]);

    const store = sqliteScan();
    expect(dumpSqlite(store)).toEqual(dumpScanner(mem));
    store.close();
  });

  test("the fixture actually exercises all nine sinks", () => {
    // Without this the test above passes just as happily on two empty dumps.
    const mem = new UsageScanner({ isProjectRoot });
    mem.scan([hosted(root)]);
    const d = dumpScanner(mem);

    expect(d.rows.length).toBe(FIXTURE_ROW_COUNT);
    // One cursor per transcript, both at EOF with no span left open. The sink
    // message-id dedup MASKS: without it every other table still lands.
    expect(d.cursors.length).toBe(2);
    for (const c of d.cursors) {
      expect(c.offset).toBe(statSync(String(c.file)).size);
      expect(c.openSkills).toEqual([]);
    }
    expect(d.links).toEqual([
      {
        toolUseId: "toolu_ag",
        agentId: FIXTURE_AGENT_ID,
        agentType: FIXTURE_AGENT_TYPE,
        // The launch happened inside the /commit span, so the agent's rows
        // inherit that skill.
        skill: "commit",
        // Sanitized on both sides — see `dumpScanner`.
        description: FIXTURE_DESCRIPTION_STORED,
      },
    ]);
    expect(d.agentTypes).toEqual([
      {
        agentId: FIXTURE_AGENT_ID,
        agentType: FIXTURE_AGENT_TYPE,
        // The LATER of the tree's two terminal notifications.
        finishedAt: FIXTURE_FINISHED_AT,
      },
    ]);
    expect(d.tags.map((t) => `${t.messageId}:${t.kind}:${t.name}`)).toEqual([
      "im_1:mcp:github",
      "im_1:skill:commit",
      "im_2:skill:commit",
      // im_3 is after the closing user turn — untagged.
    ]);
    expect(d.sessionMeta).toEqual([
      { sessionId: FIXTURE_SESSION, title: FIXTURE_TITLE, createdAt: "2026-07-04T09:00:00.000Z" },
    ]);

    // The searchable corpus, exhaustively — which is the only way to assert the
    // two EXCLUSIONS, since both are about rows that must not be here. Absent by
    // design: everything from the subagent transcript (file-level rule, and that
    // file's prose is deliberately un-flagged so nothing else could catch it),
    // the sidechain line (flag rule), and the tool_result / Agent-launch lines
    // (no searchable text at all).
    expect(d.text.map((t) => `${t.uuid}:${t.kind}`)).toEqual([
      "u-asst:assistant",
      "u-asst:paths",
      // The two pipeline turns are ordinary assistant prose to THIS sink: it
      // indexes what the model said and the paths its tools named, and knows
      // nothing about markers.
      "u-closing:assistant",
      "u-closing:paths",
      "u-commit:user",
      "u-merge:assistant",
      "u-merge:paths",
      "u-thanks:user",
      "u-title:user",
    ]);
    const byKey = (uuid: string, kind: string) =>
      d.text.find((t) => t.uuid === uuid && t.kind === kind)!;
    expect(byKey("u-title", "user").text).toBe(FIXTURE_TITLE);
    // The typed slash command as the user typed it, not as the envelope spells
    // it — the prompt extractor's rule, and the one place it differs from the
    // title extractor (which rejects the line outright).
    expect(byKey("u-commit", "user").text).toBe("/commit");
    expect(byKey("u-asst", "assistant").text).toBe(FIXTURE_ASSISTANT_TEXT);
    expect(byKey("u-asst", "paths").text).toBe(FIXTURE_PATHS_TEXT);
    // Location travels with the text: the search UI filters on these without
    // joining back to `messages` (a session with prose but no billable rows has
    // no row there at all — 1,049 of them in the live corpus).
    expect(byKey("u-title", "user")).toMatchObject({
      sessionId: FIXTURE_SESSION,
      project: FIXTURE_CWD,
      host: "h",
      timestamp: "2026-07-04T09:00:00.000Z",
    });

    // The pipeline sink, exhaustively — the only way to assert what must NOT be
    // here: the `Edit` block on `u-merge` carries marker text in both of its
    // strings and yields nothing, while the `gh pr merge` in the same entry is
    // kept (block-level granularity), and the CLAUDE.md-shaped prose in the
    // typed user turns never reaches this sink at all (assistant entries only).
    expect(d.pipelineEvents.map((e) => `${e.uuid}:${e.kind}:${e.seq}`)).toEqual([
      "u-closing:gate-closing:0",
      // TWO review-floor lines in ONE entry, one per landed PR: two rows,
      // distinguished only by `seq`. Collapsing them is the failure this pins.
      "u-closing:gate-review-floor:1",
      "u-closing:gate-review-floor:2",
      "u-closing:squash-composed:1",
      "u-launch:review-launch:0",
      "u-merge:ci-paused:2",
      "u-merge:gate-review-floor:0",
      "u-merge:gate-split-check:1",
      "u-merge:merge-cmd:2",
      "u-merge:verb-flags:2",
      "u-mergeok:merge-ok:0",
    ]);
    const ev = (uuid: string, kind: string) =>
      d.pipelineEvents.find((e) => e.uuid === uuid && e.kind === kind)!;
    // Parsed at ingest into its own column, on both halves of the merge — the
    // result half gets it from the command it is paired with, never from its
    // own output (which routinely carries no number at all).
    expect(ev("u-merge", "merge-cmd")).toMatchObject({
      prNumber: 42,
      repo: FIXTURE_CWD,
      toolUseId: "toolu_merge",
      host: "h",
      sessionId: FIXTURE_SESSION,
    });
    expect(ev("u-mergeok", "merge-ok")).toMatchObject({
      prNumber: 42,
      toolUseId: "toolu_merge",
    });
    expect(ev("u-closing", "squash-composed")).toMatchObject({
      prNumber: 43,
      quote: "Hold the fixture tree to nine sinks (#43)",
    });
    // INSERT-IF-ABSENT, on both sides: `u-closing` is offered twice with
    // different text under the same (uuid, kind, tool_use_id, seq), and the
    // FIRST write is the one that stands. The row count above cannot see this —
    // both a first-wins and a last-wins sink yield exactly one row — so the
    // quote is the assertion, and it is the one that goes red if either side is
    // flipped to last-wins.
    expect(ev("u-closing", "gate-closing").quote).toBe(FIXTURE_CLOSING_GATE_QUOTE);
    // Every row stamps the extractor that wrote it, so a phrase-shape change
    // (which bumps the constant) is visible per row rather than repo-wide.
    expect(ev("u-merge", "merge-cmd").markersVersion).toBe(PIPELINE_MARKERS_VERSION);
    // The launch half of a review: the reviewer-typed Agent block, carrying the
    // prompt no existing sink stores (agent_links keeps 80 chars of description).
    expect(ev("u-launch", "review-launch")).toMatchObject({
      toolUseId: "toolu_ag",
      prNumber: null,
    });

    // ...and the verdict half, from the SUBAGENT's transcript — the one sink fed
    // by a file every other sink here reads only for its rows.
    expect(d.reviewRuns).toEqual([
      {
        agentId: FIXTURE_AGENT_ID,
        host: "h",
        sessionId: FIXTURE_SESSION,
        timestamp: FIXTURE_REVIEW_TS,
        findingsCount: FIXTURE_REVIEW_FINDINGS,
        empirical: true,
        verdictQuote: FIXTURE_REVIEW_QUOTE,
      },
    ]);
  });

  test("an APPENDED transcript merges identically on both sides", () => {
    // Re-scanning the SAME bytes proves nothing: both families short-circuit at
    // the cursor and re-read zero bytes, and `scanFile`'s own per-file
    // `seenSessions` / `seenAgentTypes` guards mean the second observation of a
    // title or a finish never even reaches a sink. (Measured: with a whole-tree
    // re-scan in this slot, breaking `session_meta`'s INSERT OR IGNORE into an
    // INSERT OR REPLACE passed the entire suite.)
    //
    // So this scans a HALF-written transcript, appends to it, and scans again.
    // Now the merge rules are actually asked to decide: the tail carries a
    // second title-eligible line the insert-if-absent rule must reject, and a
    // later terminal instant the greatest-wins rule must take.
    rmSync(dir, { recursive: true, force: true });
    root = writeIngestFixture(dir, true);

    // ASYMMETRIC BY NECESSITY, and that asymmetry is the point: the SQLite side
    // gets a genuinely fresh store + scanner for the second pass, because its
    // cursors live in the DB and must survive a restart. The Map side must
    // REUSE its scanner — its cursors die with the instance, so a fresh one
    // would re-read from 0 and be answering a different question.
    const mem = new UsageScanner({ isProjectRoot });
    mem.scan([hosted(root)]);
    const dbPath = join(dir, "incremental.db");
    const first = new SqliteStore(dbPath, { host: "h" });
    makeScanner(first, isProjectRoot).scan([hosted(root)]);
    expect(dumpSqlite(first)).toEqual(dumpScanner(mem));
    // Half a review, too: the interim verdict is what both sinks hold here.
    expect(dumpSqlite(first).reviewRuns[0]).toMatchObject({ findingsCount: 2 });
    // Half a transcript: the span is still open at the cursor, and the row and
    // the finish the tail carries have not been seen.
    expect(dumpSqlite(first).cursors.some((c) => (c.openSkills as string[]).length > 0)).toBe(true);
    expect(dumpSqlite(first).rows.length).toBe(FIXTURE_ROW_COUNT - 1);
    first.close();

    appendIngestFixtureTail(root);

    mem.scan([hosted(root)]);
    const second = new SqliteStore(dbPath, { host: "h" });
    makeScanner(second, isProjectRoot).scan([hosted(root)]);

    const d = dumpSqlite(second);
    expect(d).toEqual(dumpScanner(mem));
    // ...and the append really was read incrementally on both sides, with the
    // two merge rules landing where they should.
    expect(d.rows.length).toBe(FIXTURE_ROW_COUNT);
    expect(d.sessionMeta).toEqual([
      { sessionId: FIXTURE_SESSION, title: FIXTURE_TITLE, createdAt: "2026-07-04T09:00:00.000Z" },
    ]);
    expect(d.agentTypes[0]!.finishedAt).toBe(FIXTURE_FINISHED_AT);
    // The text sink's own across-writes rule: the tail replays the head's uuid
    // with different text (a resumed session re-writing an earlier turn) and
    // first-seen has to win on both sides. Asserted here and not in the
    // single-scan test because `scanFile` has no per-file guard that would hide
    // it — the second write really does reach both sinks, and only their
    // insert-if-absent rule rejects it.
    const replayed = d.text.find((t) => t.uuid === "u-title" && t.kind === "user")!;
    expect(replayed.text).toBe(FIXTURE_TITLE);
    expect(replayed.text).not.toBe(FIXTURE_REPLAYED_TEXT);
    // The review sink's own across-writes rule, and the only place it is really
    // decided: the head carries an interim verdict ("2 findings so far"), the
    // appended tail the closing one. Latest-timestamp-wins has to take the tail
    // on both sides — one scan would never ask, because the closing entry is the
    // only one the file has.
    expect(d.reviewRuns).toEqual([
      {
        agentId: FIXTURE_AGENT_ID,
        host: "h",
        sessionId: FIXTURE_SESSION,
        timestamp: FIXTURE_REVIEW_TS,
        findingsCount: FIXTURE_REVIEW_FINDINGS,
        empirical: true,
        verdictQuote: FIXTURE_REVIEW_QUOTE,
      },
    ]);
    second.close();
  });

  test("the two SHIPPED fixture trees land identically too", () => {
    // Broader corpus than the purpose-built tree: these are the trees the rest
    // of the suite asserts on, including a `<synthetic>` row, a request-less
    // row, and a subagent transcript.
    const roots = [
      hosted(join(import.meta.dir, "fixtures", "projects")),
      hosted(join(import.meta.dir, "fixtures", "skills")),
    ];
    const shippedRoot = (p: string) =>
      p === "/Users/rune/source/private/torrent-manager" || p === "/Users/rune";

    const mem = new UsageScanner({ isProjectRoot: shippedRoot });
    mem.scan(roots);

    const store = new SqliteStore(join(dir, "shipped.db"), { host: "h" });
    makeScanner(store, shippedRoot).scan(roots);

    expect(dumpSqlite(store)).toEqual(dumpScanner(mem));
    expect(dumpScanner(mem).rows.length).toBeGreaterThan(0);
    store.close();
  });
});
