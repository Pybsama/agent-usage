// Sync configuration (PLAN.md B3): the dashboard host pulls one or more remote
// machines' `~/.claude/projects` trees over Tailscale SSH with rsync, then
// ingests local + remote trees into one DB, attributing rows per host.
//
// The config is a small JSON file (default `claude-usage.json` at the repo
// root; `claude-usage.example.json` is committed, the real one is gitignored).
// This module is pure/dependency-free so it is unit-tested without touching the
// network: parsing, root resolution, and the rsync argv are all functions.

import { homedir } from "node:os";
import { existsSync, readFileSync } from "node:fs";
import type { RootConfig } from "./scan";
import { shortHostname } from "./store";

/** Default config path, relative to the process cwd (repo root in practice). */
export const DEFAULT_CONFIG_PATH = "claude-usage.json";

/** One remote machine to pull transcripts from. */
export interface RemoteConfig {
  /** Host label attributed to this machine's rows (e.g. "macpro"). */
  host: string;
  /**
   * rsync source, an SSH target ending at the transcripts dir, e.g.
   * `macpro:.claude/projects/`. Passed to rsync verbatim.
   */
  sshTarget: string;
  /**
   * Local destination the tree is pulled into. Defaults to
   * `data/remote/<host>`. Relative to the process cwd.
   */
  root?: string;
}

/** Parsed sync config. */
export interface SyncConfig {
  /** SQLite DB path (default `data/usage.db`). */
  db?: string;
  /** Local transcript root (default `~/.claude/projects`). */
  localRoot?: string;
  /** Host label for local rows (default this machine's short hostname). */
  localHost?: string;
  /** Remote machines to pull + ingest. */
  remotes: RemoteConfig[];
  /**
   * Calibration for the estimated Fable-5 weekly limit (dashboard only): the
   * dollar consumption (in this dashboard's list-price units) that equals 100%
   * of the Fable weekly cap. Claude Code's status line does not expose the Fable
   * limit — only Claude Desktop/claude.ai does — so derive this from a Desktop
   * reading: `fableWeeklyBudgetUSD = <Fable weekly $ spent> / <Fable used %>`.
   * Omit to hide the estimated Fable gauge (consumption is still shown).
   */
  fableWeeklyBudgetUSD?: number;
}

/**
 * Parse + validate raw JSON text into a `SyncConfig`. Throws a descriptive
 * error on malformed input (missing `host`/`sshTarget`, wrong types) rather
 * than silently producing a half-configured sync.
 */
export function parseConfig(text: string): SyncConfig {
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    throw new Error(`config is not valid JSON: ${(e as Error).message}`);
  }
  if (!obj || typeof obj !== "object") {
    throw new Error("config must be a JSON object");
  }
  const o = obj as Record<string, unknown>;

  if (o.db !== undefined && typeof o.db !== "string") {
    throw new Error("config.db must be a string");
  }
  if (o.localRoot !== undefined && typeof o.localRoot !== "string") {
    throw new Error("config.localRoot must be a string");
  }
  if (o.localHost !== undefined && typeof o.localHost !== "string") {
    throw new Error("config.localHost must be a string");
  }
  if (o.remotes !== undefined && !Array.isArray(o.remotes)) {
    throw new Error("config.remotes must be an array");
  }
  if (
    o.fableWeeklyBudgetUSD !== undefined &&
    (typeof o.fableWeeklyBudgetUSD !== "number" ||
      !Number.isFinite(o.fableWeeklyBudgetUSD) ||
      o.fableWeeklyBudgetUSD <= 0)
  ) {
    throw new Error("config.fableWeeklyBudgetUSD must be a positive number");
  }

  const remotes: RemoteConfig[] = ((o.remotes as unknown[]) ?? []).map((r, i) => {
    if (!r || typeof r !== "object") {
      throw new Error(`config.remotes[${i}] must be an object`);
    }
    const rc = r as Record<string, unknown>;
    if (typeof rc.host !== "string" || !rc.host) {
      throw new Error(`config.remotes[${i}].host is required (non-empty string)`);
    }
    if (typeof rc.sshTarget !== "string" || !rc.sshTarget) {
      throw new Error(
        `config.remotes[${i}].sshTarget is required (non-empty string)`,
      );
    }
    if (rc.root !== undefined && typeof rc.root !== "string") {
      throw new Error(`config.remotes[${i}].root must be a string`);
    }
    return { host: rc.host, sshTarget: rc.sshTarget, root: rc.root as string | undefined };
  });

  // Guard against two remotes fighting over the same host label / dest.
  const seen = new Set<string>();
  for (const r of remotes) {
    if (seen.has(r.host)) {
      throw new Error(`config.remotes has duplicate host "${r.host}"`);
    }
    seen.add(r.host);
  }

  return {
    db: o.db as string | undefined,
    localRoot: o.localRoot as string | undefined,
    localHost: o.localHost as string | undefined,
    remotes,
    fableWeeklyBudgetUSD: o.fableWeeklyBudgetUSD as number | undefined,
  };
}

/** Load + parse a config file, or return null if the path doesn't exist. */
export function loadConfig(path = DEFAULT_CONFIG_PATH): SyncConfig | null {
  if (!existsSync(path)) return null;
  return parseConfig(readFileSync(path, "utf8"));
}

/** Local destination dir for a remote's pulled tree (default data/remote/<host>). */
export function remoteRootDir(remote: RemoteConfig): string {
  return remote.root ?? `data/remote/${remote.host}`;
}

/** The local transcript root for a config (default `~/.claude/projects`). */
export function localRootDir(cfg: SyncConfig): string {
  return cfg.localRoot ?? `${homedir()}/.claude/projects`;
}

/**
 * Resolve a config into the `RootConfig[]` an ingest scans: the local tree
 * (default `.git` project detection, local host) followed by each remote tree
 * (data-derived project detection, its own host label).
 */
export function rootsFromConfig(cfg: SyncConfig): RootConfig[] {
  const roots: RootConfig[] = [
    { dir: localRootDir(cfg), host: cfg.localHost ?? shortHostname() },
  ];
  for (const r of cfg.remotes) {
    roots.push({ dir: remoteRootDir(r), host: r.host, remote: true });
  }
  return roots;
}

/**
 * The rsync argv (after the `rsync` program name) to pull a remote tree into
 * `dest`. `-a` preserves times so the scanner's mtime cursor stays meaningful,
 * `-z` compresses over the wire, `--delete` mirrors deletions. The trailing
 * slash on both source and dest makes rsync copy tree *contents* (not nest a
 * `projects/` dir); we ensure dest ends in `/`.
 */
export function rsyncArgs(remote: RemoteConfig, dest = remoteRootDir(remote)): string[] {
  const dst = dest.endsWith("/") ? dest : `${dest}/`;
  return ["-az", "--delete", remote.sshTarget, dst];
}
