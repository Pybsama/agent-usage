import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store";

const SCRIPT = join(import.meta.dir, "..", "scripts", "verify-counts.ts");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-verify-counts-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function userVersion(path: string): number {
  const db = new Database(path, { readonly: true });
  const v = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  db.close();
  return v;
}

describe("scripts/verify-counts.ts", () => {
  test("runs no migration on the database it reads", () => {
    // A database one migration behind the checkout stands in for "run from a
    // branch that carries a new migration": a migrating open would raise it.
    const path = join(dir, "behind.db");
    new SqliteStore(path, { host: "mini" }).close();
    const current = userVersion(path);
    const w = new Database(path);
    w.exec(`PRAGMA user_version = ${current - 1}`);

    // `w` stays open through the spawn so the `-wal`/`-shm` sidecars exist
    // wherever the last close would delete them.
    const r = Bun.spawnSync([process.execPath, "run", SCRIPT, "--db", path], { stdout: "pipe", stderr: "pipe" });
    w.close();
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toContain("verifyRounds:");
    expect(userVersion(path)).toBe(current - 1);
  });
});
