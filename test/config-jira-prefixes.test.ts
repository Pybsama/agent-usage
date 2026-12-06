// `jiraKeyPrefixes` in the config: the live Jira prefix list comes from the
// config file, not from the code's default. `loadConfig` applies it
// process-wide; `parseConfig` stays pure.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  test("an uppercase list is kept as given", () => {
    expect(parseConfig(JSON.stringify({ jiraKeyPrefixes: ["ZZTEST", "AB2"] })).jiraKeyPrefixes).toEqual([
      "ZZTEST",
      "AB2",
    ]);
  });

  test("absent stays absent", () => {
    expect(parseConfig("{}").jiraKeyPrefixes).toBeUndefined();
  });

  for (const [label, v] of [
    ["empty", []],
    ["lowercase", ["zztest"]],
    ["one letter", ["Z"]],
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

  test("a config without the key leaves the default in force", () => {
    loadConfig(configFile({}));
    expect(jiraKeyPrefixesInUse()).toEqual(JIRA_KEY_PREFIXES);
    expect(jiraKeysInText("TESTLOOP-3 ZZTEST-12")).toEqual(["TESTLOOP-3"]);
  });

  test("an empty list is refused by the setter too", () => {
    expect(() => setJiraKeyPrefixes([])).toThrow(/must not be empty/);
  });

  test("the example config parses and carries both employer keys", () => {
    const cfg = parseConfig(readFileSync(join(import.meta.dir, "..", "claude-usage.example.json"), "utf8"));
    expect(cfg.jiraKeyPrefixes?.length).toBeGreaterThan(0);
    expect(cfg.confirmExportOwners?.length).toBeGreaterThan(0);
  });
});

test("GET /api/jira/keys marks a key tracked by the prefixes in force", async () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-usage-jira-prefixes-srv-"));
  dirs.push(dir);
  const store = new SqliteStore(join(dir, "usage.db"), { host: "macpro", knownHosts: ["mini", "macpro"] });
  const running = await startServer({
    store,
    port: 0,
    host: "127.0.0.1",
    roots: [],
    heartbeatPath: null,
    intervalMinutes: 0,
  });
  try {
    const tracked = async () => {
      const res = await fetch(`http://127.0.0.1:${running.port}/api/jira/keys?keys=ZZTEST-1`);
      return ((await res.json()) as any).keys[0].tracked as boolean;
    };
    expect(await tracked()).toBe(false);
    setJiraKeyPrefixes(["ZZTEST"]);
    expect(await tracked()).toBe(true);
  } finally {
    await running.stop();
    store.close();
  }
});

// Fix round 1, batch 1 (review of #335): findings 1, 5 and 6.
describe("fix round 1: the list in force follows the config an entry point read", () => {
  test("a later config without the key restores the default (finding 5)", () => {
    loadConfig(configFile({ jiraKeyPrefixes: ["ZZTEST"] }));
    loadConfig(configFile({}));
    expect(jiraKeyPrefixesInUse()).toEqual(JIRA_KEY_PREFIXES);
  });

  test("a Jira key with an underscore is accepted and extracted (finding 6)", () => {
    expect(parseConfig(JSON.stringify({ jiraKeyPrefixes: ["MY_PROJ"] })).jiraKeyPrefixes).toEqual(["MY_PROJ"]);
    setJiraKeyPrefixes(["MY_PROJ"]);
    expect(jiraKeysInText("see my_proj-7")).toEqual(["MY_PROJ-7"]);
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

// Round-2 verify: the trailing side of the `_` separator, unpinned until now.
test("an underscore after a key is a separator too: PROJ-7580_v2 names PROJ-7580", () => {
  setJiraKeyPrefixes(["PROJ"]);
  expect(jiraKeysInText("PR_REVIEW_PROJ-7580_v2.md")).toEqual(["PROJ-7580"]);
});
