import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexRolloutScanner, parseCodexRollout } from "../src/codex-ingest";
import { priceForModel } from "../src/pricing";
import { makeScanner } from "../src/scan";
import { startServer } from "../src/server";
import { SqliteStore } from "../src/store";

const FIXTURE = join(import.meta.dir, "fixtures", "codex", "rollout-sanitized.jsonl");
const CLAUDE_FIXTURES = join(import.meta.dir, "fixtures", "projects");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-codex-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function openFixture(): { store: SqliteStore; root: string; file: string } {
  const root = join(dir, "sessions");
  mkdirSync(root, { recursive: true });
  const file = join(root, "rollout.jsonl");
  copyFileSync(FIXTURE, file);
  const store = new SqliteStore(join(dir, "usage.db"), { host: "mini" });
  new CodexRolloutScanner(store).scan(root);
  return { store, root, file };
}

function turnRows(store: SqliteStore): any[] {
  return store.db
    .query(
      `SELECT turn_id, epoch, status, model, model_provider, context_window,
              reasoning_effort, input_tokens, cached_input_tokens,
              cache_write_input_tokens, output_tokens, reasoning_output_tokens,
              total_tokens, cost_usd, pricing_version
         FROM codex_turns ORDER BY turn_id, epoch`,
    )
    .all();
}

describe("Codex rollout accounting", () => {
  test("golden fixture is sanitized", () => {
    const fixture = readFileSync(FIXTURE, "utf8");
    expect(fixture).not.toMatch(
      /(?:\/Users\/|\/home\/[^/\s]+|\/private\/|[A-Za-z]:\\Users\\|~\/\.(?:claude|codex))/,
    );
    expect(fixture).not.toContain("encrypted_content");
    expect(fixture).not.toMatch(/(?:api[_-]?key|bearer|credential|password)/i);

    const proseKeys = new Set([
      "text",
      "last_agent_message",
      "prompt",
      "reason",
      "summary",
      "user_message",
    ]);
    const inspect = (value: unknown, key = ""): void => {
      if (typeof value === "string" && proseKeys.has(key)) {
        expect(value).toMatch(/^\[sanitized(?: placeholder)?\]$/);
      } else if (Array.isArray(value)) {
        for (const item of value) inspect(item);
      } else if (value && typeof value === "object") {
        for (const [childKey, child] of Object.entries(value)) inspect(child, childKey);
      }
    };
    for (const line of fixture.trim().split("\n")) inspect(JSON.parse(line));
  });

  test("sanitized golden preserves native identity, ancestry, metadata and token facts", () => {
    const fixture = readFileSync(FIXTURE, "utf8");
    const entries = fixture.trim().split("\n").map((line) => JSON.parse(line));
    const parsed = parseCodexRollout(fixture, FIXTURE);
    expect(parsed?.session).toMatchObject({
      sessionId: "session-codex-child",
      cwd: "/workspace/example-project",
      modelProvider: "openai",
      parentThreadId: "session-parent",
      depth: 2,
      agentPath: "root/reviewer",
      agentNickname: "reviewer",
    });
    // The later embedded CLI session_meta must not replace the rollout owner.
    expect(parsed?.session.sessionId).not.toBe("embedded-parent-metadata");
    // The native boundary entry itself is settings-only and ignored; the child
    // lifecycle begins with task_started at boundary + 1 and must be retained.
    expect(entries[5]?.payload?.type).toBe("thread_settings_applied");
    expect(entries[6]?.payload).toMatchObject({ type: "task_started", turn_id: "turn-1" });
    expect(parsed?.turns.some((t) => t.turnId === "embedded-parent-turn")).toBe(false);
    expect(parsed?.turns.some((t) => t.turnId === "turn-1")).toBe(true);
    expect(parsed?.turns.every((t) => t.turnId === "turn-1" || t.turnId === "turn-2")).toBe(
      true,
    );
    expect(parsed?.turns).toHaveLength(3);
    expect(parsed?.turns.map((t) => [
      t.turnId,
      t.epoch,
      t.inputTokens,
      t.cachedInputTokens,
      t.cacheWriteInputTokens,
      t.outputTokens,
      t.reasoningOutputTokens,
    ])).toEqual([
      ["turn-1", 0, 25, 10, 3, 8, 3],
      ["turn-2", 0, 15, 2, 0, 4, 1],
      ["turn-2", 1, 5, 2, 1, 2, 1],
    ]);
  });

  test("repeated snapshots are zero, larger snapshots add only deltas, and reset opens an epoch", () => {
    const { store } = openFixture();
    const rows = turnRows(store);
    expect(rows).toHaveLength(3); // the repeated 10/4/1/3/1 snapshot made no row
    expect(rows[0]).toMatchObject({
      turn_id: "turn-1",
      epoch: 0,
      input_tokens: 25,
      cached_input_tokens: 10,
      cache_write_input_tokens: 3,
      output_tokens: 8,
      reasoning_output_tokens: 3,
    });
    expect(rows[1]).toMatchObject({ turn_id: "turn-2", epoch: 0, input_tokens: 15 });
    expect(rows[2]).toMatchObject({ turn_id: "turn-2", epoch: 1, input_tokens: 5 });
    for (const row of rows) {
      expect(row.input_tokens).toBeGreaterThanOrEqual(0);
      expect(row.cached_input_tokens).toBeGreaterThanOrEqual(0);
      expect(row.cache_write_input_tokens).toBeGreaterThanOrEqual(0);
      expect(row.output_tokens).toBeGreaterThanOrEqual(0);
      expect(row.reasoning_output_tokens).toBeGreaterThanOrEqual(0);
    }
    const sums = store.db
      .query(
        `SELECT SUM(input_tokens) AS input, SUM(cached_input_tokens) AS cached,
                SUM(cache_write_input_tokens) AS write_input,
                SUM(output_tokens) AS output,
                SUM(reasoning_output_tokens) AS reasoning,
                SUM(total_tokens) AS total
           FROM codex_turns`,
      )
      .get();
    expect(sums).toEqual({
      input: 45,
      cached: 14,
      write_input: 4,
      output: 14,
      reasoning: 5,
      total: 59,
    });
    store.close();
  });

  test("a partial component reset opens an epoch without rebilling monotonic components", () => {
    const line = (value: object) => JSON.stringify(value);
    const snapshot = (at: string, values: [number, number, number, number, number]) => ({
      timestamp: at,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: values[0],
            cached_input_tokens: values[1],
            cache_write_input_tokens: values[2],
            output_tokens: values[3],
            reasoning_output_tokens: values[4],
          },
        },
      },
    });
    const parsed = parseCodexRollout(
      [
        line({
          timestamp: "2026-08-10T10:00:00.000Z",
          type: "session_meta",
          payload: { id: "partial-reset", cwd: "/workspace/example", model_provider: "openai" },
        }),
        line({
          timestamp: "2026-08-10T10:00:01.000Z",
          type: "event_msg",
          payload: { type: "task_started", turn_id: "turn", started_at: 1786356001 },
        }),
        line(snapshot("2026-08-10T10:00:02.000Z", [100, 10, 5, 50, 20])),
        line(snapshot("2026-08-10T10:00:03.000Z", [120, 9, 5, 60, 25])),
      ].join("\n"),
      "/tmp/sanitized.jsonl",
    );
    expect(parsed?.turns.map((t) => [
      t.epoch,
      t.inputTokens,
      t.cachedInputTokens,
      t.cacheWriteInputTokens,
      t.outputTokens,
      t.reasoningOutputTokens,
    ])).toEqual([
      [0, 100, 10, 5, 50, 20],
      [1, 20, 9, 0, 10, 5],
    ]);
    expect(parsed?.turns.reduce((sum, t) => sum + t.totalTokens, 0)).toBe(180);
    for (const turn of parsed?.turns ?? []) {
      for (const component of [
        turn.inputTokens,
        turn.cachedInputTokens,
        turn.cacheWriteInputTokens,
        turn.outputTokens,
        turn.reasoningOutputTokens,
      ]) {
        expect(component).toBeGreaterThanOrEqual(0);
      }
    }
  });

  test("unassociated snapshots advance the baseline without leaking into the next turn", () => {
    const line = (o: object) => JSON.stringify(o);
    const total = (input: number) => ({
      timestamp: `2026-08-10T10:00:${String(input).padStart(2, "0")}.000Z`,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: input,
            cached_input_tokens: 0,
            cache_write_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
            total_tokens: input,
          },
        },
      },
    });
    const parsed = parseCodexRollout(
      [
        line({
          timestamp: "2026-08-10T10:00:00.000Z",
          type: "session_meta",
          payload: { id: "s", cwd: "/workspace/example", model_provider: "openai" },
        }),
        line(total(20)), // no active turn: baseline only
        line({
          timestamp: "2026-08-10T10:00:21.000Z",
          type: "event_msg",
          payload: { type: "task_started", turn_id: "t", started_at: 1786356021 },
        }),
        line(total(25)),
      ].join("\n"),
      "/tmp/sanitized.jsonl",
    );
    expect(parsed?.turns).toHaveLength(1);
    expect(parsed?.turns[0]?.inputTokens).toBe(5);
  });

  test("identical incremental and forced full rescans leave rows and totals identical", () => {
    const { store, root, file } = openFixture();
    const beforeTurns = turnRows(store);
    const beforeMessages = store.db
      .query("SELECT * FROM messages ORDER BY message_id, request_id")
      .all();
    new CodexRolloutScanner(store).scan(root);
    store.db.query("DELETE FROM cursors WHERE file = ?").run(file);
    new CodexRolloutScanner(store).scan(root);
    expect(turnRows(store)).toEqual(beforeTurns);
    expect(
      store.db.query("SELECT * FROM messages ORDER BY message_id, request_id").all(),
    ).toEqual(beforeMessages);
    expect(store.count()).toBe(0);
    expect(store.codexCounts()).toEqual({ sessions: 1, turns: 3 });
    store.close();
  });

  test("a truncated final line is ignored, then ingested when completed", () => {
    const { store, root, file } = openFixture();
    appendFileSync(
      file,
      '{"timestamp":"2026-08-10T10:02:00.000Z","type":"event_msg","payload":{"type":"task_started","turn_id":"turn-3","started_at":1786356120,"model_context_window":250000}}\n' +
        '{"timestamp":"2026-08-10T10:02:00.010Z","type":"turn_context","payload":{"turn_id":"turn-3","cwd":"/workspace/example-project","model":"gpt-codex-future","model_context_window":250000,"effort":"low"}}\n' +
        '{"timestamp":"2026-08-10T10:02:01.000Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":10',
    );
    new CodexRolloutScanner(store).scan(root);
    expect(turnRows(store)).toHaveLength(4);
    expect(turnRows(store).at(-1)).toMatchObject({
      turn_id: "turn-3",
      input_tokens: 0,
      output_tokens: 0,
    });
    const partialCursor = store.get(file)!;
    expect(partialCursor.offset).toBeLessThan(partialCursor.size);

    appendFileSync(
      file,
      ',"cached_input_tokens":3,"cache_write_input_tokens":1,"output_tokens":4,"reasoning_output_tokens":2,"total_tokens":14},"last_token_usage":{"input_tokens":5,"cached_input_tokens":1,"cache_write_input_tokens":0,"output_tokens":2,"reasoning_output_tokens":1,"total_tokens":7},"model_context_window":250000},"rate_limits":{}}}',
    );
    new CodexRolloutScanner(store).scan(root);
    const rows = turnRows(store);
    expect(rows).toHaveLength(4);
    expect(rows.at(-1)).toMatchObject({
      turn_id: "turn-3",
      epoch: 1,
      input_tokens: 5,
      cached_input_tokens: 1,
      output_tokens: 2,
      reasoning_output_tokens: 1,
    });
    store.close();
  });

  test("file shrink/replacement authoritatively removes stale turns and counters", () => {
    const { store, root, file } = openFixture();
    expect(store.count()).toBe(0);
    const lines = readFileSync(FIXTURE, "utf8").trimEnd().split("\n");
    // Keep embedded history, boundary settings, child lifecycle/context, and the
    // first child snapshot.
    writeFileSync(file, [...lines.slice(0, 9), ""].join("\n"));
    new CodexRolloutScanner(store).scan(root);

    const rows = turnRows(store);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      turn_id: "turn-1",
      epoch: 0,
      status: "in_progress",
      input_tokens: 10,
      cached_input_tokens: 4,
      cache_write_input_tokens: 1,
      output_tokens: 3,
      reasoning_output_tokens: 1,
    });
    expect(store.count()).toBe(0);
    expect(store.grandTotals().totalTokens).toBe(0);

    // The replacement itself is now stable too.
    new CodexRolloutScanner(store).scan(root);
    expect(turnRows(store)).toEqual(rows);
    expect(store.grandTotals().totalTokens).toBe(0);
    store.close();
  });

  test("unknown raw model stays unpriced while its tokens remain durable", () => {
    const { store } = openFixture();
    const row = store.db
      .query(
        `SELECT model, SUM(total_tokens) AS tokens,
                MIN(pricing_version) AS pricing_version,
                MIN(cost_usd) AS cost_usd
           FROM codex_turns GROUP BY model`,
      )
      .get() as {
        model: string;
        tokens: number;
        pricing_version: null;
        cost_usd: null;
      };
    expect(row).toEqual({
      model: "gpt-codex-future",
      tokens: 59,
      pricing_version: null,
      cost_usd: null,
    });
    expect(priceForModel(row.model)).toBeNull();
    expect(store.db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
    store.close();
  });

  test("relocating a rollout remaps native source ownership without stale turns", () => {
    const { store, root, file } = openFixture();
    const moved = join(root, "relocated.jsonl");
    renameSync(file, moved);
    const lines = readFileSync(moved, "utf8").trimEnd().split("\n");
    // The relocated file is also authoritative for its current turn set.
    writeFileSync(moved, [...lines.slice(0, 9), ""].join("\n"));
    new CodexRolloutScanner(store).scan(root);

    expect(
      store.db
        .query("SELECT session_id, source_file FROM codex_sessions")
        .all(),
    ).toEqual([{ session_id: "session-codex-child", source_file: moved }]);
    expect(
      store.db
        .query(
          `SELECT t.turn_id, t.epoch, s.source_file
             FROM codex_turns t JOIN codex_sessions s USING (session_id)
            ORDER BY t.turn_id, t.epoch`,
        )
        .all(),
    ).toEqual([
      { turn_id: "turn-1", epoch: 0, source_file: moved },
    ]);
    expect(store.codexCounts()).toEqual({ sessions: 1, turns: 1 });
    expect(store.count()).toBe(0);
    store.close();
  });

  test("two live rollouts claiming one session id do not consume each other", () => {
    // The prune that keeps a rollout authoritative for its own turns selects by
    // `session_id`, which is right only while one session belongs to one file.
    // Give two FILES the same id and the second scanned deletes the first's
    // turns — then the first deletes the second's on its next change, forever,
    // because each one's cursor is written immediately afterwards and a rescan
    // therefore skips it. The copy here is byte-identical, so both files claim
    // `session-codex-child`; the incumbent must survive intact.
    const { store, root, file } = openFixture();
    const before = store.db
      .query("SELECT turn_id, epoch FROM codex_turns ORDER BY turn_id, epoch")
      .all();
    expect(before.length).toBeGreaterThan(0);

    // The rival carries the SAME session id but a DIFFERENT turn set (it stops
    // after turn-1). That is what makes the loss real rather than incidental: a
    // byte-identical copy produces the same turn keys and the prune finds
    // nothing to delete, so it would pass with or without the fix.
    const rival = join(root, "rival.jsonl");
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    writeFileSync(rival, lines.slice(0, 12).join("\n") + "\n");
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (m: unknown) => void warnings.push(String(m));
    try {
      new CodexRolloutScanner(store).scan(root);
    } finally {
      console.warn = warn;
    }

    // The incumbent keeps its rows and its ownership; the rival is refused.
    expect(
      store.db
        .query("SELECT turn_id, epoch FROM codex_turns ORDER BY turn_id, epoch")
        .all(),
    ).toEqual(before);
    expect(
      store.db.query("SELECT source_file FROM codex_sessions").all(),
    ).toEqual([{ source_file: file }]);
    expect(warnings.join("\n")).toContain("already owns");

    // And it stays refused rather than flip-flopping on the next scan.
    new CodexRolloutScanner(store).scan(root);
    expect(
      store.db
        .query("SELECT turn_id, epoch FROM codex_turns ORDER BY turn_id, epoch")
        .all(),
    ).toEqual(before);
    store.close();
  });

  test("the same file reached through a respelled root is not its own rival", () => {
    // The conflict check compares device+inode, not path strings. Under a
    // string compare this scan reported the rollout as conflicting with
    // ITSELF — ownership never moved, every session was refused, and the Codex
    // ingest went permanently offline while logging once per tick. A respelled
    // root (symlinked home, a case difference on a case-insensitive volume,
    // /tmp vs /private/tmp) is routine; this repo absolutizes config paths for
    // exactly that reason.
    const { store, root, file } = openFixture();
    const before = store.db
      .query("SELECT turn_id, epoch FROM codex_turns ORDER BY turn_id, epoch")
      .all();
    const link = join(dir, "sessions-link");
    symlinkSync(root, link);

    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (m: unknown) => void warnings.push(String(m));
    try {
      new CodexRolloutScanner(store).scan(link);
    } finally {
      console.warn = warn;
    }

    expect(warnings).toEqual([]);
    expect(
      store.db
        .query("SELECT turn_id, epoch FROM codex_turns ORDER BY turn_id, epoch")
        .all(),
    ).toEqual(before);
    // Ownership follows the spelling the scan used — a relocation, which is
    // what one file seen under two names is.
    expect(store.db.query("SELECT source_file FROM codex_sessions").all()).toEqual([
      { source_file: join(link, "rollout.jsonl") },
    ]);
    expect(store.codexCounts()).toEqual({ sessions: 1, turns: before.length });
    expect(file).not.toBe(join(link, "rollout.jsonl"));
    store.close();
  });

  test("tokens that belong to no turn are counted, not silently dropped", () => {
    // Codex emits its final `token_count` BEFORE `task_complete` in every
    // rollout in the corpus, so nothing is orphaned today. If that order ever
    // flips, the per-turn rows under-report against the file's own cumulative —
    // this is the counter that makes the shortfall visible instead of silent.
    const meta = {
      type: "session_meta",
      timestamp: "2026-08-10T10:00:00.000Z",
      payload: { id: "orphan-session", timestamp: "2026-08-10T10:00:00.000Z", cwd: "/w", model_provider: "openai" },
    };
    const snapshot = (at: string, input: number, output: number) => ({
      type: "event_msg",
      timestamp: at,
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: input, cached_input_tokens: 0, cache_write_input_tokens: 0,
            output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output,
          },
        },
      },
    });
    const rollout = parseCodexRollout(
      [
        JSON.stringify(meta),
        JSON.stringify({ type: "event_msg", timestamp: "2026-08-10T10:01:00.000Z", payload: { type: "task_started", turn_id: "t1" } }),
        JSON.stringify(snapshot("2026-08-10T10:02:00.000Z", 100, 10)),
        JSON.stringify({ type: "event_msg", timestamp: "2026-08-10T10:03:00.000Z", payload: { type: "task_complete", turn_id: "t1" } }),
        // Arrives with no turn open — 400 input + 40 output belong to nobody.
        JSON.stringify(snapshot("2026-08-10T10:04:00.000Z", 500, 50)),
      ].join("\n"),
      "/tmp/orphan.jsonl",
    )!;
    expect(rollout.turns).toHaveLength(1);
    expect(rollout.turns[0]!.inputTokens).toBe(100);
    expect(rollout.orphan.inputTokens).toBe(400);
    expect(rollout.orphan.outputTokens).toBe(40);
    // The invariant is attributed + orphaned == the EPOCH-SUMMED truth, which
    // for this monotonic file happens to equal the final cumulative. Do not
    // restate it as "== the final cumulative": across a counter reset the
    // cumulative restarts, and the correct total exceeds it.
    expect(rollout.turns[0]!.inputTokens + rollout.orphan.inputTokens).toBe(500);
  });
});

test("provider migration is append-only, idempotent, and preserves Claude host semantics", () => {
  const dbPath = join(dir, "old.db");
  const raw = new Database(dbPath, { create: true });
  raw.exec(`
    CREATE TABLE messages (
      message_id TEXT NOT NULL, request_id TEXT NOT NULL DEFAULT '',
      timestamp TEXT NOT NULL, local_date TEXT NOT NULL, model TEXT NOT NULL,
      host TEXT NOT NULL, project TEXT NOT NULL, session_id TEXT,
      source_file TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
      cache_read INTEGER NOT NULL, cache_write_5m INTEGER NOT NULL,
      cache_write_1h INTEGER NOT NULL, agent_id TEXT,
      PRIMARY KEY (message_id, request_id)
    );
    INSERT INTO messages VALUES
      ('claude-row', '', '2026-08-10T09:00:00.000Z', '2026-08-10',
       'claude-opus-4-8', 'mini', '/workspace/project', 'claude-session',
       '/tmp/claude.jsonl', 100, 20, 5, 2, 1, NULL);
    PRAGMA user_version = 6;
  `);
  raw.close();

  // WHAT THE SEED ABOVE MEANS. `user_version = 6` is the state "everything up to
  // and including migration 6 has run", and this fixture is written that way so
  // that opening the store runs the PROVIDER migration over a pre-provider
  // table. That is a claim about which step is number 7, and no assertion on the
  // final stamp can make it: `latestVersion()` stays true however the list is
  // reordered, and the seed would then be exercising a different migration.
  expect(SqliteStore.migrationNames()[6]).toBe("message-provider");

  const first = new SqliteStore(dbPath, { host: "mini" });
  // The FINAL stamp, and here `latestVersion()` is right — every pending
  // migration ran, not just the one this fixture is aimed at, and spelling that
  // as a literal would be a hand-kept copy of a number `MIGRATIONS` owns.
  expect(first.db.query("PRAGMA user_version").get()).toEqual({
    user_version: SqliteStore.latestVersion(),
  });
  expect(
    first.db.query("SELECT provider, host, input, output FROM messages").get(),
  ).toEqual({ provider: "claude", host: "mini", input: 100, output: 20 });
  expect(first.grandTotals()).toMatchObject({
    input: 100,
    output: 20,
    cacheRead: 5,
    cacheWrite5m: 2,
    cacheWrite1h: 1,
    totalTokens: 128,
  });
  first.close();

  const second = new SqliteStore(dbPath, { host: "mini" });
  expect(second.db.query("PRAGMA user_version").get()).toEqual({
    user_version: SqliteStore.latestVersion(),
  });
  expect(second.hostHistogram()).toEqual([{ host: "mini", messages: 1 }]);
  second.close();
});

test("migration 6 to 7 preserves the existing Claude fixture corpus query-for-query", () => {
  const dbPath = join(dir, "claude-corpus.db");
  const seeded = new SqliteStore(dbPath, { host: "fixture-host" });
  makeScanner(seeded).scan([CLAUDE_FIXTURES]);
  expect(seeded.count()).toBeGreaterThan(1);
  expect(seeded.unknownModelTokens().size).toBeGreaterThan(0);
  seeded.close();

  const downgrade = new Database(dbPath);
  downgrade.exec("ALTER TABLE messages DROP COLUMN provider; PRAGMA user_version = 6");

  const snapshot = (db: Database) => {
    const rows = db
      .query(
        `SELECT message_id, request_id, timestamp, local_date, model, host,
                project, session_id, source_file, input, output, cache_read,
                cache_write_5m, cache_write_1h, agent_id
           FROM messages ORDER BY message_id, request_id`,
      )
      .all();
    const totals = db
      .query(
        `SELECT COUNT(*) AS messages, SUM(input) AS input, SUM(output) AS output,
                SUM(cache_read) AS cache_read, SUM(cache_write_5m) AS cache_write_5m,
                SUM(cache_write_1h) AS cache_write_1h,
                SUM(input + output + cache_read + cache_write_5m + cache_write_1h)
                  AS total_tokens
           FROM messages`,
      )
      .get();
    const aggregates = db
      .query(
        `SELECT local_date, project, model, COUNT(*) AS messages,
                SUM(input) AS input, SUM(output) AS output,
                SUM(cache_read) AS cache_read, SUM(cache_write_5m) AS cache_write_5m,
                SUM(cache_write_1h) AS cache_write_1h
           FROM messages GROUP BY local_date, project, model
          ORDER BY local_date, project, model`,
      )
      .all();
    const hosts = db
      .query("SELECT host, COUNT(*) AS messages FROM messages GROUP BY host ORDER BY host")
      .all() as Array<{ host: string; messages: number }>;
    const modelRows = db
      .query(
        `SELECT model,
                SUM(input + output + cache_read + cache_write_5m + cache_write_1h)
                  AS tokens
           FROM messages GROUP BY model ORDER BY model`,
      )
      .all() as Array<{ model: string; tokens: number }>;
    const unknownModels = modelRows.filter((row) => priceForModel(row.model) === null);
    return { rows, totals, aggregates, hosts, unknownModels };
  };

  const before = snapshot(downgrade);
  downgrade.close();
  const migrated = new SqliteStore(dbPath, { host: "fixture-host" });
  expect(snapshot(migrated.db)).toEqual(before);
  expect(migrated.hostHistogram()).toEqual(before.hosts);
  expect([...migrated.unknownModelTokens()]).toEqual(
    before.unknownModels.map((row) => [row.model, row.tokens]),
  );
  expect(
    migrated.db.query("SELECT DISTINCT provider FROM messages").all(),
  ).toEqual([{ provider: "claude" }]);
  migrated.close();
});

test("startServer performs native Codex ingest without changing Claude aggregates", async () => {
  const root = join(dir, "serve-codex");
  mkdirSync(root, { recursive: true });
  copyFileSync(FIXTURE, join(root, "rollout.jsonl"));
  const store = new SqliteStore(join(dir, "serve.db"), { host: "serve-host" });
  const before = store.grandTotals();
  const ingestCounts: number[] = [];
  const running = await startServer({
    store,
    port: 0,
    host: "127.0.0.1",
    roots: [],
    codexSessionsDir: root,
    intervalMinutes: 0,
    rateLimitsDir: join(dir, "no-rate-limits"),
    heartbeatPath: null,
    onIngest: (counts) => ingestCounts.push(counts.claude + counts.opencode),
  });
  try {
    expect(store.codexCounts()).toEqual({ sessions: 1, turns: 3 });
    expect(store.grandTotals()).toEqual(before);
    expect(store.count()).toBe(0);
    expect(ingestCounts).toEqual([0]);
  } finally {
    running.stop();
    store.close();
  }
});

test("the normal CLI ingest path scans the default ~/.codex/sessions root natively", () => {
  const codexRoot = join(dir, ".codex", "sessions");
  const claudeRoot = join(dir, "empty-claude-root");
  mkdirSync(codexRoot, { recursive: true });
  mkdirSync(claudeRoot, { recursive: true });
  copyFileSync(FIXTURE, join(codexRoot, "rollout.jsonl"));
  const dbPath = join(dir, "cli.db");
  const main = join(import.meta.dir, "..", "src", "main.ts");
  const proc = Bun.spawnSync({
    // `--no-config`, for the reason `test/main.test.ts`'s `cli()` spells out:
    // without it this subprocess would load the repo's real claude-usage.json
    // (whose path comes from the source tree, not $HOME) and scan the developer's
    // actual roots instead of this temp tree.
    cmd: [
      process.execPath,
      "run",
      main,
      "ingest",
      "--no-config",
      "--db",
      dbPath,
      claudeRoot,
    ],
    cwd: dir,
    env: { HOME: dir, PATH: process.env.PATH ?? "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(proc.exitCode).toBe(0);
  expect(proc.stderr.toString()).toBe("");
  const db = new Database(dbPath);
  expect(proc.stdout.toString()).toContain("Claude message rows: 0 total, 0 new");
  expect(proc.stdout.toString()).toContain("Codex native rows: 1 sessions, 3 turns");
  expect(db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
  expect((db.query("SELECT COUNT(*) AS n FROM codex_sessions").get() as any).n).toBe(1);
  expect((db.query("SELECT COUNT(*) AS n FROM codex_turns").get() as any).n).toBe(3);
  db.close();
});
