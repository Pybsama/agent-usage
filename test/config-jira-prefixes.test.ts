// `jiraKeyPrefixes` in the config: the live Jira prefix list comes from the
// config file, not from the code's default. `loadConfig` applies it
// process-wide; `parseConfig` stays pure.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, parseConfig } from "../src/config";
import { startServer } from "../src/server";
import {
  JIRA_KEY_PREFIXES,
  jiraKeyPrefixesInUse,
  jiraKeysInText,
  setJiraKeyPrefixes,
} from "../src/session-files";
import { SqliteStore } from "../src/store";

const dirs: string[] = [];
function configFile(body: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "claude-usage-jira-prefixes-"));
  dirs.push(dir);
  const path = join(dir, "claude-usage.json");
  writeFileSync(path, JSON.stringify(body));
  return path;
}

afterEach(() => {
  setJiraKeyPrefixes(JIRA_KEY_PREFIXES);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("parseConfig: jiraKeyPrefixes", () => {

  for (const [label, v] of [
    ["lowercase", ["zztest"]],
    ["a regex", ["A|B"]],
    ["not an array", "ZZTEST"],
  ] as const) {
    test(`${label} is refused`, () => {
      expect(() => parseConfig(JSON.stringify({ jiraKeyPrefixes: v }))).toThrow(/jiraKeyPrefixes/);
    });
  }

  test("parsing alone does not change the prefixes in force", () => {
    parseConfig(JSON.stringify({ jiraKeyPrefixes: ["ZZTEST"] }));
    expect(jiraKeyPrefixesInUse()).toEqual(JIRA_KEY_PREFIXES);
  });
});

describe("loadConfig applies jiraKeyPrefixes", () => {
  test("a configured list replaces the default for extraction", () => {
    loadConfig(configFile({ jiraKeyPrefixes: ["ZZTEST"] }));
    expect(jiraKeyPrefixesInUse()).toEqual(["ZZTEST"]);
    expect(jiraKeysInText(`ZZTEST-12 and ${JIRA_KEY_PREFIXES[0]}-1`)).toEqual(["ZZTEST-12"]);
  });

});

// Fix round 1, batch 1 (review of #335): findings 1, 5 and 6.
describe("fix round 1: the list in force follows the config an entry point read", () => {
  test("a later config without the key restores the default (finding 5)", () => {
    loadConfig(configFile({ jiraKeyPrefixes: ["ZZTEST"] }));
    loadConfig(configFile({}));
    expect(jiraKeyPrefixesInUse()).toEqual(JIRA_KEY_PREFIXES);
  });

  test("a backfill run with --root and no --config scans with the default config's list (finding 1)", async () => {
    const { prepareBackfill } = await import("../scripts/backfill-search");
    const path = configFile({ jiraKeyPrefixes: ["ZZTEST"] });
    const root = mkdtempSync(join(tmpdir(), "claude-usage-jira-prefixes-root-"));
    dirs.push(root);
    const before = process.env.CLAUDE_USAGE_CONFIG;
    process.env.CLAUDE_USAGE_CONFIG = path;
    try {
      prepareBackfill(["--root", root, "--host", "mini", "--db", join(root, "usage.db")]);
    } finally {
      if (before === undefined) delete process.env.CLAUDE_USAGE_CONFIG;
      else process.env.CLAUDE_USAGE_CONFIG = before;
    }
    expect(jiraKeyPrefixesInUse()).toEqual(["ZZTEST"]);
  });
});

// Fix round 2 (verify of round 1 batch 1): the three defects it found.
describe("fix round 2", () => {
  test("both Jira routes answer an underscore key the config allows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-usage-jira-prefixes-us-"));
    dirs.push(dir);
    const store = new SqliteStore(join(dir, "usage.db"), { host: "macpro", knownHosts: ["mini", "macpro"] });
    const running = await startServer({ store, port: 0, host: "127.0.0.1", roots: [], heartbeatPath: null, intervalMinutes: 0 });
    try {
      setJiraKeyPrefixes(["MY_PROJ"]);
      const base = `http://127.0.0.1:${running.port}`;
      const one = await fetch(`${base}/api/jira?key=MY_PROJ-7`);
      expect(one.status).toBe(200);
      const many = await fetch(`${base}/api/jira/keys?keys=MY_PROJ-7`);
      expect(many.status).toBe(200);
      expect(((await many.json()) as any).keys[0].tracked).toBe(true);
    } finally {
      await running.stop();
      store.close();
    }
  });

  test("an invalid default config stops a config-less backfill with an error naming the file", async () => {
    const { prepareBackfill } = await import("../scripts/backfill-search");
    const dir = mkdtempSync(join(tmpdir(), "claude-usage-jira-prefixes-bad-"));
    dirs.push(dir);
    const path = join(dir, "claude-usage.json");
    writeFileSync(path, "{ not json");
    const before = process.env.CLAUDE_USAGE_CONFIG;
    process.env.CLAUDE_USAGE_CONFIG = path;
    try {
      expect(() => prepareBackfill(["--root", dir, "--host", "mini", "--db", join(dir, "usage.db")])).toThrow(path);
    } finally {
      if (before === undefined) delete process.env.CLAUDE_USAGE_CONFIG;
      else process.env.CLAUDE_USAGE_CONFIG = before;
    }
  });

  test("an underscore before a key is a separator: PR_REVIEW_PROJ-7580 names PROJ-7580", () => {
    setJiraKeyPrefixes(["PROJ"]);
    expect(jiraKeysInText("open PR_REVIEW_PROJ-7580.md")).toEqual(["PROJ-7580"]);
  });
});

