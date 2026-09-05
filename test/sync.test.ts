import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageScanner } from "../src/scan";
import { SqliteStore } from "../src/store";
import type { UsageRow } from "../src/parse";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-sync-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Write one assistant/usage line. */
function line(opts: {
  id: string;
  cwd: string;
  input?: number;
  ts?: string;
  req?: string;
}): string {
  return (
    JSON.stringify({
      type: "assistant",
      timestamp: opts.ts ?? "2026-07-03T10:00:00.000Z",
      cwd: opts.cwd,
      sessionId: "sess",
      requestId: opts.req ?? `req_${opts.id}`,
      message: {
        id: opts.id,
        model: "claude-opus-4-8",
        usage: { input_tokens: opts.input ?? 10, output_tokens: 0 },
      },
    }) + "\n"
  );
}

function writeTree(root: string, rel: string, contents: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, contents);
}

describe("multi-root ingest with distinct host labels", () => {
  test("rows are attributed to the per-root host, not the store default", () => {
    const localRoot = join(dir, "local");
    const remoteRoot = join(dir, "remote", "macpro");
    // Same project path on both machines (identical layout) -> one project row
    // that lists BOTH hosts, with rows NOT double counted.
    writeTree(localRoot, "proj/a.jsonl", line({ id: "L1", cwd: "/work/proj", input: 10 }));
    writeTree(remoteRoot, "proj/b.jsonl", line({ id: "R1", cwd: "/work/proj", input: 20 }));

    const store = new SqliteStore(join(dir, "u.db"), { host: "default-host" });
    const isRoot = (p: string) => p === "/work/proj";
    const scanner = new UsageScanner({ isProjectRoot: isRoot, cursors: store, rows: store });
    scanner.scan([
      { dir: localRoot, host: "mac" },
      { dir: remoteRoot, host: "macpro", remote: true },
    ]);

    // Two distinct message ids -> two rows, no double count.
    expect(store.count()).toBe(2);

    const rows = store.db
      .query("SELECT message_id, host, project FROM messages ORDER BY message_id")
      .all() as { message_id: string; host: string; project: string }[];
    expect(rows).toEqual([
      { message_id: "L1", host: "mac", project: "/work/proj" },
      { message_id: "R1", host: "macpro", project: "/work/proj" },
    ]);

    // The project summary lists both hosts and the combined (non-doubled) total.
    const summaries = store.projectSummaries("2026-01-01");
    const proj = summaries.find((s) => s.project === "/work/proj")!;
    expect(proj.hosts).toEqual(["mac", "macpro"]);
    expect(proj.messages).toBe(2);
    expect(proj.input).toBe(30);
    store.close();
  });

  test("bare-string roots still use the store's default host (single-host path)", () => {
    const root = join(dir, "local");
    writeTree(root, "proj/a.jsonl", line({ id: "L1", cwd: "/work/proj" }));
    const store = new SqliteStore(join(dir, "u.db"), { host: "only-host" });
    const isRoot = (p: string) => p === "/work/proj";
    const scanner = new UsageScanner({ isProjectRoot: isRoot, cursors: store, rows: store });
    scanner.scan([root]); // bare string
    const r = store.db.query("SELECT host FROM messages").get() as { host: string };
    expect(r.host).toBe("only-host");
    store.close();
  });
});

describe("remote project-root derivation from data", () => {
  test("subdir cwds in a remote tree collapse onto the derived root", () => {
    const remoteRoot = join(dir, "remote", "macpro");
    // The remote machine's cwds reference ITS filesystem (/Users/pro/...). The
    // default .git check can't resolve these; roots come from the cwd set:
    // /Users/pro/app is a root, its deploy/ subdir cwd collapses onto it.
    writeTree(
      remoteRoot,
      "app/main.jsonl",
      line({ id: "A1", cwd: "/Users/pro/app", input: 10 }) +
        line({ id: "A2", cwd: "/Users/pro/app/deploy/box", input: 5 }),
    );
    // A second, unrelated remote project.
    writeTree(remoteRoot, "other/x.jsonl", line({ id: "B1", cwd: "/Users/pro/other", input: 7 }));

    const store = new SqliteStore(join(dir, "u.db"), { host: "default" });
    // Note: NO isProjectRoot override — remote roots must not rely on the .git
    // filesystem check (these paths don't exist on this machine).
    const scanner = new UsageScanner({ cursors: store, rows: store });
    scanner.scan([{ dir: remoteRoot, host: "macpro", remote: true }]);

    const projects = store
      .projectTotals()
      .map((p) => p.project)
      .sort();
    expect(projects).toEqual(["/Users/pro/app", "/Users/pro/other"]);

    // The deploy/ subdir row folded into /Users/pro/app (10 + 5), not its own
    // bogus project.
    const app = store.projectTotals().find((p) => p.project === "/Users/pro/app")!;
    expect(app.messages).toBe(2);
    expect(app.input).toBe(15);
    store.close();
  });

  // The cwd pre-pass is the one stage of the tick that is invisible from
  // outside the scanner — it reads the WHOLE remote tree before a single row is
  // parsed, and until `prepassMs` existed the only evidence it had run was the
  // project paths it produced. `serve` exports it as
  // `claudeusage_tick_stage_seconds{stage="prepass"}`.
  test("the pre-pass reports its own wall clock, and only for REMOTE roots", () => {
    const localRoot = join(dir, "local");
    const remoteRoot = join(dir, "remote", "macpro");
    // Enough files that the whole-tree read is measurable rather than a coin
    // flip against a 1 ms clock: the pre-pass opens and parses every one.
    for (let i = 0; i < 300; i++) {
      writeTree(localRoot, `p${i}/a.jsonl`, line({ id: `L${i}`, cwd: "/work/proj" }));
      writeTree(remoteRoot, `p${i}/b.jsonl`, line({ id: `R${i}`, cwd: "/Users/pro/app" }));
    }

    const store = new SqliteStore(join(dir, "u.db"), { host: "default" });
    // A LOCAL root of the same size first: the pre-pass is gated on `remote`,
    // and a timer moved outside that branch would charge this scan for a walk
    // it never did.
    const localOnly = new UsageScanner({
      isProjectRoot: (p) => p === "/work/proj",
      cursors: store,
      rows: store,
    });
    localOnly.scan([{ dir: localRoot, host: "mac" }]);
    expect(localOnly.prepassMs).toBe(0);

    const remote = new UsageScanner({ cursors: store, rows: store });
    const startedMs = Date.now();
    remote.scan([{ dir: remoteRoot, host: "macpro", remote: true }]);
    const wholePassMs = Date.now() - startedMs;
    expect(remote.prepassMs).toBeGreaterThan(0);
    // It is the PRE-PASS, and a TERM of the pass rather than the pass: it reads
    // the tree once, where the scan then parses every file in it and writes the
    // rows. Measured over this fixture's 300 files it is ~19% of the whole pass
    // (7 ms of 36 ms; 14-21% at 50/150/300 files, 2026-09-05), so a timer
    // accidentally wrapped around `scanFile` too — which would make the two
    // numbers all but equal — cannot clear a factor of two. The old bound here
    // was a flat 30 s and survived a 100x inflation of this number.
    expect(remote.prepassMs * 2).toBeLessThan(wholePassMs);

    // A second pass over an unmoved tree skips the pre-pass entirely — the
    // cursor gate — so a fresh scanner charges nothing for it. That is what
    // makes a 0 on the deployed tick mean "not reached" rather than "free".
    const again = new UsageScanner({ cursors: store, rows: store });
    again.scan([{ dir: remoteRoot, host: "macpro", remote: true }]);
    expect(again.prepassMs).toBe(0);
    store.close();
  });
});

describe("cross-host upsert precedence", () => {
  function row(over: Partial<UsageRow>): UsageRow {
    return {
      dedupKey: `mx ${over.requestId ?? "rq"}`,
      messageId: "mx",
      requestId: "rq",
      timestamp: "2026-07-03T10:00:00.000Z",
      model: "claude-opus-4-8",
      project: "/work/proj",
      sessionId: "s",
      sourceFile: "/tmp/x.jsonl",
      input: 10,
      output: 0,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      agentId: null,
      ...over,
    };
  }

  test("re-ingesting the same key from the same host keeps its host", () => {
    const store = new SqliteStore(join(dir, "u.db"), { host: "default" });
    store.upsert(row({ host: "mac", timestamp: "2026-07-03T10:00:00.000Z" }));
    store.upsert(row({ host: "mac", timestamp: "2026-07-03T10:00:00.000Z" }));
    const r = store.db.query("SELECT host FROM messages").get() as { host: string };
    expect(store.count()).toBe(1);
    expect(r.host).toBe("mac");
    store.close();
  });

  test("the newer-timestamp host wins on a cross-host collision", () => {
    const store = new SqliteStore(join(dir, "u.db"), { host: "default" });
    store.upsert(row({ host: "mac", timestamp: "2026-07-03T10:00:00.000Z" }));
    store.upsert(row({ host: "macpro", timestamp: "2026-07-03T10:00:05.000Z" }));
    const r = store.db.query("SELECT host FROM messages").get() as { host: string };
    expect(r.host).toBe("macpro");
    store.close();
  });

  test("an older-timestamp host never clobbers the newer row's host", () => {
    const store = new SqliteStore(join(dir, "u.db"), { host: "default" });
    store.upsert(row({ host: "macpro", timestamp: "2026-07-03T10:00:05.000Z" }));
    store.upsert(row({ host: "mac", timestamp: "2026-07-03T10:00:00.000Z" }));
    const r = store.db.query("SELECT host FROM messages").get() as { host: string };
    expect(r.host).toBe("macpro");
    store.close();
  });

  test("a row without a host falls back to the store default", () => {
    const store = new SqliteStore(join(dir, "u.db"), { host: "default" });
    store.upsert(row({ host: undefined }));
    const r = store.db.query("SELECT host FROM messages").get() as { host: string };
    expect(r.host).toBe("default");
    store.close();
  });
});
