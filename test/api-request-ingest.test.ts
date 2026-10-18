import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeScanner } from "../src/scan";
import { SqliteStore } from "../src/store";
import { API_SESSION, REAL_JIRA, writeApiRequestTranscript } from "./api-request-fixture";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-api-ingest-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function ingest(): SqliteStore {
  const root = join(dir, "projects");
  writeApiRequestTranscript(root);
  const s = new SqliteStore(join(dir, "usage.db"), { host: "macpro", knownHosts: ["mini", "macpro"] });
  makeScanner(s).scan([{ dir: root, host: "macpro" }]);
  return s;
}

describe("ingest skips api-request lines", () => {
  test("a blob's Jira key is not a session_jira row", () => {
    const s = ingest();
    const keys = (s.db.query("SELECT key FROM session_jira WHERE session_id = ? ORDER BY key").all(API_SESSION) as {
      key: string;
    }[]).map((r) => r.key);
    expect(keys).toEqual([REAL_JIRA]);
    s.close();
  });

  test("a blob's replayed Skill tool_use does not reopen the closed span", () => {
    const s = ingest();
    const tags = s.db.query("SELECT message_id AS m, name FROM message_tags WHERE kind = 'skill' ORDER BY m").all();
    expect(tags).toEqual([{ m: "msg_skill", name: "mdx-explainer" }]);
    s.close();
  });

  test("an agent launched after the blob carries no skill", () => {
    const s = ingest();
    const link = s.db.query("SELECT agent_type, skill FROM agent_links WHERE tool_use_id = 'toolu_agent'").get();
    expect(link).toEqual({ agent_type: "general-purpose", skill: null });
    s.close();
  });

  test("the usage rows around the blobs are still ingested", () => {
    const s = ingest();
    const ids = (s.db.query("SELECT message_id AS m FROM messages ORDER BY m").all() as { m: string }[]).map((r) => r.m);
    expect(ids).toEqual(["msg_after", "msg_skill"]);
    s.close();
  });
});
