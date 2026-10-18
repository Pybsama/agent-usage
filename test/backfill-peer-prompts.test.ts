// scripts/backfill-peer-prompts.ts: on a database the old ingest wrote, the
// backfill must land what the live scanner lands for the same tree, touch
// nothing else, and write nothing on a second run.

import { expect, test, beforeEach, afterEach } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store";
import { UsageScanner } from "../src/scan";
import { run } from "../scripts/backfill-peer-prompts";
import { collectFiles } from "../scripts/backfill-search";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-backfill-peer-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const line = (o: Record<string, unknown>) => JSON.stringify(o) + "\n";
const cross = (body: string) =>
  `Another Claude session sent a message:\n<cross-session-message from="uds:/x" from-name="peer-a">\n${body}\n</cross-session-message>`;
const peerLine = (sessionId: string, uuid: string, timestamp: string, body: string) =>
  line({
    type: "user",
    isMeta: true,
    sessionId,
    uuid,
    timestamp,
    cwd: "/proj",
    origin: { kind: "peer", name: "peer-a", body },
    message: { role: "user", content: cross(body) },
  });
const typed = (sessionId: string, uuid: string, timestamp: string, content: string) =>
  line({ type: "user", sessionId, uuid, timestamp, cwd: "/proj", message: { role: "user", content } });
const ct = (sessionId: string, name: string) =>
  line({ type: "custom-title", customTitle: name, sessionId });

function tree(): string {
  const root = join(dir, "projects");
  const p = join(root, "-proj");
  mkdirSync(p, { recursive: true });
  // Peer-launched and renamed twice; a hand-back between the peer messages.
  writeFileSync(
    join(p, "s1.jsonl"),
    ct("s1", "old-name") +
      peerLine("s1", "u1", "2026-10-17T20:50:36.000Z", "Heads-up from peer-a") +
      line({
        type: "user",
        isMeta: true,
        sessionId: "s1",
        uuid: "u2",
        timestamp: "2026-10-17T21:00:00.000Z",
        cwd: "/proj",
        origin: { kind: "peer", body: "[Subagent hand-back] done", handback: true },
        message: { role: "user", content: '<agent-message from="a1">\n[Subagent hand-back] done\n</agent-message>' },
      }) +
      peerLine("s1", "u3", "2026-10-17T21:40:51.000Z", "Launch from peer-a") +
      ct("s1", "new-name"),
  );
  // Typed first, a peer ping later: the stored typed title stands.
  writeFileSync(
    join(p, "s2.jsonl"),
    typed("s2", "v1", "2026-10-17T20:00:00.000Z", "typed prompt") +
      peerLine("s2", "v2", "2026-10-17T20:30:00.000Z", "a mid-turn ping"),
  );
  // Renamed and then cleared; and a blank name for a session with no other line.
  writeFileSync(
    join(p, "s3.jsonl"),
    ct("s3", "temp") + typed("s3", "w1", "2026-10-17T19:00:00.000Z", "s3 prompt") + ct("s3", ""),
  );
  writeFileSync(join(p, "s4.jsonl"), ct("s4", "  "));
  // Peer first, typed second: the OLD ingest titled it from the typed prompt.
  writeFileSync(
    join(p, "s5.jsonl"),
    peerLine("s5", "x1", "2026-10-17T18:00:00.000Z", "s5 peer launch") +
      typed("s5", "x2", "2026-10-17T18:10:00.000Z", "s5 typed"),
  );
  return root;
}

const scanInto = (store: SqliteStore, root: string) =>
  new UsageScanner({
    isProjectRoot: (p: string) => p === "/proj",
    cursors: store,
    rows: store,
    sessionMeta: store,
    text: store,
  }).scan([{ dir: root, host: "macpro" }]);

const dump = (s: SqliteStore) => ({
  meta: s.db.query("SELECT session_id, title, created_at, custom_title FROM session_meta ORDER BY 1").all(),
  text: s.db.query("SELECT uuid, kind, text, session_id, host, project FROM message_text ORDER BY 1, 2").all(),
  hosts: s.db.query("SELECT host, COUNT(*) AS n FROM messages GROUP BY host").all(),
  cursors: s.db.query("SELECT * FROM cursors ORDER BY 1").all(),
});

/**
 * The database the OLD ingest left: scanned by the real scanner, then stripped
 * of everything this change taught it to read — every custom title, every peer
 * prompt's text row, and every title that came from a peer prompt.
 */
function preChange(path: string, root: string): SqliteStore {
  const s = new SqliteStore(path, { host: "mini" });
  scanInto(s, root);
  s.db.exec(`UPDATE session_meta SET custom_title = NULL;
    DELETE FROM message_text WHERE uuid IN ('u1', 'u3', 'v2', 'x1');
    DELETE FROM session_meta WHERE session_id = 's1';
    UPDATE session_meta SET title = 's5 typed', created_at = '2026-10-17T18:10:00.000Z'
      WHERE session_id = 's5';`);
  return s;
}

test("the backfill lands what the live scanner lands, and a re-run writes nothing", () => {
  const root = tree();
  const live = new SqliteStore(join(dir, "live.db"), { host: "mini" });
  scanInto(live, root);
  const want = dump(live);
  expect(want.meta).toEqual([
    { session_id: "s1", title: "Heads-up from peer-a", created_at: "2026-10-17T20:50:36.000Z", custom_title: "new-name" },
    { session_id: "s2", title: "typed prompt", created_at: "2026-10-17T20:00:00.000Z", custom_title: null },
    { session_id: "s3", title: "s3 prompt", created_at: "2026-10-17T19:00:00.000Z", custom_title: null },
    { session_id: "s5", title: "s5 peer launch", created_at: "2026-10-17T18:00:00.000Z", custom_title: null },
  ]);
  // The one declared difference: a session the old ingest titled from a typed
  // prompt keeps that title (fill-if-NULL), where a fresh scan takes the peer
  // prompt that came first.
  const wantBack = {
    ...want,
    meta: want.meta.map((m: any) =>
      m.session_id === "s5" ? { ...m, title: "s5 typed", created_at: "2026-10-17T18:10:00.000Z" } : m,
    ),
  };

  const back = preChange(join(dir, "back.db"), root);
  expect(dump(back)).not.toEqual(wantBack);
  const files = collectFiles([{ dir: root, host: "macpro" }]);
  const first = run(back, files, { dryRun: false });
  expect(first).toMatchObject({ customNew: 1, customChanged: 0, customCleared: 0, titlesNew: 1, textRowsNew: 4 });
  expect(dump(back)).toEqual(wantBack);

  const again = run(back, files, { dryRun: false });
  expect(again).toMatchObject({ customNew: 0, customChanged: 0, customCleared: 0, titlesNew: 0, textRowsNew: 0 });
  expect(dump(back)).toEqual(wantBack);
  live.close();
  back.close();
});

test("a later rename and a clear land as the scanner lands them", () => {
  const root = tree();
  const back = preChange(join(dir, "re.db"), root);
  const files = () => collectFiles([{ dir: root, host: "macpro" }]);
  run(back, files(), { dryRun: false });
  const s1 = join(root, "-proj", "s1.jsonl");
  appendFileSync(s1, ct("s1", "newest"));
  // Named and cleared within one file: the last line wins, so nothing to write.
  appendFileSync(join(root, "-proj", "s2.jsonl"), ct("s2", "named") + ct("s2", " "));
  const c = run(back, files(), { dryRun: false });
  expect(c).toMatchObject({ customNew: 0, customChanged: 1, customCleared: 0, titlesNew: 0, textRowsNew: 0 });
  const live = new SqliteStore(join(dir, "re-live.db"), { host: "mini" });
  scanInto(live, root);
  const custom = (s: SqliteStore) =>
    s.db.query("SELECT session_id, custom_title FROM session_meta ORDER BY 1").all();
  expect(custom(back)).toEqual(custom(live));
  expect(custom(back)).toContainEqual({ session_id: "s1", custom_title: "newest" });
  expect(custom(back)).toContainEqual({ session_id: "s2", custom_title: null });
  live.close();
  back.close();
});

test("a dry run counts the same and writes nothing", () => {
  const root = tree();
  const s = preChange(join(dir, "dry.db"), root);
  const before = dump(s);
  const c = run(s, collectFiles([{ dir: root, host: "macpro" }]), { dryRun: true });
  expect(c).toMatchObject({ customNew: 1, titlesNew: 1, textRowsNew: 4 });
  expect(dump(s)).toEqual(before);
  s.close();
});
