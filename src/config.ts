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
   * limit — only Claude Desktop/claude.ai does. Omit to hide the estimated Fable
   * gauge (consumption is still shown).
   *
   * With `fableWeeklyOffsetUSD` unset this is the single-point calibration
   * `budget = <Fable weekly $ spent> / <Fable used fraction>` — the gauge is
   * `spent / budget`, a line through the origin.
   */
  fableWeeklyBudgetUSD?: number;
  /**
   * Optional baseline offset (same USD units) for the Fable gauge. Anthropic's
   * weekly meter and our list-price $ don't share an origin — early-week
   * cache-heavy spend costs more in our model than their % counts — so a single
   * budget forces the line through the origin and the gauge drifts low as the
   * week progresses. With an offset the gauge reads
   * `(spent - offset) / (budget - offset)`, matching a two-point calibration:
   * from two Desktop readings (frac1,$1) and (frac2,$2),
   * `slope = ($2-$1)/(frac2-frac1)`, `offset = $1 - slope*frac1`,
   * `budget = offset + slope`. Must be >= 0 and < `fableWeeklyBudgetUSD`.
   * Omit (or 0) for the origin model.
   */
  fableWeeklyOffsetUSD?: number;
  /**
   * Override the start of the weekly window (ISO 8601), for when Anthropic
   * resets the account's usage counters OUT OF BAND — mid-window, without
   * moving `seven_day.resets_at`. The window start is normally derived as
   * `resets_at - 7d`; after such a reset that start predates the reset, so the
   * dashboard keeps counting spend Anthropic has already discarded and every
   * weekly figure (including the estimated Fable gauge) reads high.
   *
   * Set this to the reset instant to count from there instead. It only ever
   * moves the start LATER (`max(derived, override)`), never widens the window,
   * so it self-expires at the next real rollover — once `resets_at - 7d`
   * overtakes it, it is a no-op and can be deleted. This is a transient
   * correction, NOT a calibration: do not "fix" a post-reset gauge by bending
   * `fableWeeklyBudgetUSD`/`fableWeeklyOffsetUSD`, which would bake a
   * windowing artifact into a constant that outlives the window.
   */
  weeklyWindowStartISO?: string;
  /**
   * Map a machine's real short hostname onto the host label this dashboard uses
   * (`localHost` / `remotes[].host`), for the LIVE heartbeat layer.
   *
   * `scripts/capture-session-heartbeat.sh` runs on each machine and can only
   * report `hostname -s` — `example-mini`, `example-laptop` — while every other
   * panel groups by the short labels `mini` / `macpro`. Without an entry here a
   * machine's live sessions appear as an EXTRA host group rather than merging
   * into the one they belong to, so on the dashboard host this wants:
   *
   *   "hostAliases": { "example-mini": "mini", "example-laptop": "macpro" }
   *
   * Unmapped senders are not fatal: the server falls back to the host their
   * session's rows were ingested under, and finally to the raw name (grouped on
   * its own and logged loudly). Only affects `/api/heartbeat` and `/api/live` —
   * transcript ingest attributes hosts from the config labels as before.
   */
  hostAliases?: Record<string, string>;
  /**
   * Host label → base URL of that machine's ttyd, for the LIVE panel's **attach**
   * link (live-attach Tier 1).
   *
   *   "liveAttach": { "mini": "http://example-mini:7681" }
   *
   * A live session row whose host has a base here and whose heartbeat carried a
   * `zmxSession` links to `<base>/?arg=<session>` — `scripts/live-attach.sh` is
   * the ttyd that serves it. Absent, or a host with no entry, renders no link at
   * all; the dashboard never proxies a terminal, so auth is ttyd's problem and
   * the tailnet is the boundary.
   *
   * THE KEY IS A DASHBOARD HOST LABEL — the right-hand side of `hostAliases`,
   * not a raw hostname. `parseConfig` validates the VALUES here and cannot
   * validate the keys (it has no idea what hosts exist), so a typo'd label is a
   * legal config that simply renders nothing. `startServer` warns about one at
   * startup, against the labels the roots and `hostAliases` name.
   */
  liveAttach?: Record<string, string>;
  /**
   * Command to forward the two attention-worthy live events to (a session that
   * needs a human, and a long-running session that just went quiet). Absent —
   * the default — means no forwarding at all, which is what every deployment
   * that doesn't ask for it gets.
   *
   * An ARGV ARRAY, not a string, and run with no shell (see `notify.ts`): the
   * JSON payload goes in on the command's STDIN, so there is nothing for a
   * session title to be interpolated into. A string field would need `sh -c` to
   * be useful, and `sh -c` would make every session name on the machine a
   * command injection.
   *
   *   "notifyCommand": ["/opt/homebrew/bin/terminal-notifier", "-title", "Claude", "-message", "check the dashboard"]
   *   "notifyCommand": ["/usr/bin/curl", "-sS", "-d@-", "https://ntfy.sh/my-private-topic"]
   *
   * (`terminal-notifier` exits non-zero without `-message`, so the flag is part
   * of the example rather than an embellishment. The ntfy topic is a SECRET —
   * anyone who knows the name is subscribed — so it must be one you chose, and
   * `claude-usage.example.json` deliberately ships no `notifyCommand` at all
   * rather than a copy-pasteable public topic.)
   */
  notifyCommand?: string[];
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
  if (o.fableWeeklyOffsetUSD !== undefined) {
    if (
      typeof o.fableWeeklyOffsetUSD !== "number" ||
      !Number.isFinite(o.fableWeeklyOffsetUSD) ||
      o.fableWeeklyOffsetUSD < 0
    ) {
      throw new Error("config.fableWeeklyOffsetUSD must be a non-negative number");
    }
    if (
      o.fableWeeklyBudgetUSD === undefined ||
      (o.fableWeeklyOffsetUSD as number) >= (o.fableWeeklyBudgetUSD as number)
    ) {
      throw new Error(
        "config.fableWeeklyOffsetUSD requires fableWeeklyBudgetUSD and must be below it",
      );
    }
  }
  if (o.weeklyWindowStartISO !== undefined) {
    if (
      typeof o.weeklyWindowStartISO !== "string" ||
      Number.isNaN(Date.parse(o.weeklyWindowStartISO))
    ) {
      throw new Error(
        "config.weeklyWindowStartISO must be an ISO 8601 date string",
      );
    }
  }

  // `notifyCommand` is validated eagerly and strictly. It is the one config
  // field that makes the dashboard EXECUTE something, so a half-usable value —
  // a bare string, an array with a number in it — must fail at load rather than
  // at the first permission prompt at 2am, when nobody is reading the log.
  let notifyCommand: string[] | undefined;
  if (o.notifyCommand !== undefined) {
    if (!Array.isArray(o.notifyCommand) || o.notifyCommand.length === 0) {
      throw new Error(
        "config.notifyCommand must be a non-empty array of strings (argv, run with no shell)",
      );
    }
    for (const [i, part] of (o.notifyCommand as unknown[]).entries()) {
      if (typeof part !== "string" || !part) {
        throw new Error(`config.notifyCommand[${i}] must be a non-empty string`);
      }
    }
    notifyCommand = [...(o.notifyCommand as string[])];
  }

  // `hostAliases` is a flat string→string map. Validated eagerly (rather than
  // coerced) because a typo here is invisible at runtime: the value simply
  // becomes a host label nothing else in the DB uses, and the live panel grows a
  // phantom machine instead of failing.
  let hostAliases: Record<string, string> | undefined;
  if (o.hostAliases !== undefined) {
    if (
      !o.hostAliases ||
      typeof o.hostAliases !== "object" ||
      Array.isArray(o.hostAliases)
    ) {
      throw new Error("config.hostAliases must be an object");
    }
    // Null-prototype: this map is indexed by a hostname that arrives over the
    // wire (`POST /api/heartbeat`), and on a plain object `"toString"` would
    // resolve through Object.prototype to a function that then becomes a host
    // label. The resolver guards too; this removes the footgun at the source.
    hostAliases = Object.create(null) as Record<string, string>;
    for (const [k, v] of Object.entries(o.hostAliases as Record<string, unknown>)) {
      if (typeof v !== "string" || !v) {
        throw new Error(
          `config.hostAliases["${k}"] must be a non-empty string (the host label)`,
        );
      }
      hostAliases[k] = v;
    }
  }

  // `liveAttach` is a flat host-label → ttyd base URL map, checked here for a
  // reason this map alone has: its value becomes the `href` of a link on the
  // page, and the client then appends `/?arg=<name>` to it.
  //
  // ONLY THE VALUES. This used to claim the eager check bought what
  // `hostAliases`'s does — "a typo renders nothing, silently" — and it does not:
  // the typo that renders nothing is a wrong KEY, and this function has no idea
  // which host labels exist. `startServer` is where a key can be checked, and it
  // warns there. What is validated here is the value, which is worth doing
  // eagerly because it ends up in an href.
  //
  // PARSED, NOT PATTERN-MATCHED. This was `/^https?:\/\/\S+$/`, and a regex is
  // the wrong tool for all three of the things that matter here:
  //
  //   * SCHEME CASE. URLs are case-insensitive in the scheme, so `HTTP://h` is a
  //     perfectly good base — and the regex crashed startup over it. `new URL`
  //     normalizes it, so it is now simply accepted.
  //   * QUERY AND FRAGMENT. `\S+` happily admitted `http://h:7681/?foo=1`, which
  //     the client turns into `http://h:7681/?foo=1/?arg=name` — an href that is
  //     not a URL to anything. Refused here, where there is a config line to
  //     point at, rather than silently producing a dead link on every row of
  //     that host.
  //   * WHAT `\S` DOES NOT COVER. A literal NUL is not whitespace, so the regex
  //     passed it — and `new URL` does NOT catch it either, which is worth
  //     stating because it is the obvious assumption and it is wrong: the URL
  //     parser STRIPS leading and trailing C0 controls and percent-encodes an
  //     embedded one, so `"http://h:7681\0"` parses cleanly as `http:`. Since
  //     the value kept below is the original string and not the parser's
  //     serialization, that NUL would have gone straight into an href. Hence
  //     the explicit control/whitespace refusal ahead of the parse — the parser
  //     answers "is this a URL", not "is this the string you think it is".
  //
  // The scheme allow-list stays the point of the exercise: a base is going into
  // an href, and `javascript:` must never reach the panel.
  let liveAttach: Record<string, string> | undefined;
  if (o.liveAttach !== undefined) {
    if (!o.liveAttach || typeof o.liveAttach !== "object" || Array.isArray(o.liveAttach)) {
      throw new Error("config.liveAttach must be an object");
    }
    // Null-prototype for the same reason `hostAliases` is: it is indexed by a
    // host label that can arrive over the wire (an unaliased sender is grouped
    // under its raw name), and `"constructor"` on a plain object resolves
    // through Object.prototype to a function that would then become a URL.
    liveAttach = Object.create(null) as Record<string, string>;
    for (const [k, v] of Object.entries(o.liveAttach as Record<string, unknown>)) {
      let u: URL | null = null;
      // No control character, no whitespace, anywhere in the string — checked
      // BEFORE the parse, for the reason in the note above.
      if (typeof v === "string" && v && !/[\u0000-\u0020\u007f]/.test(v)) {
        try {
          u = new URL(v);
        } catch {
          u = null;
        }
      }
      if (!u || (u.protocol !== "http:" && u.protocol !== "https:") || u.search || u.hash) {
        throw new Error(
          `config.liveAttach["${k}"] must be an http(s) base URL with no query or fragment ` +
            `(e.g. "http://example-mini:7681")`,
        );
      }
      // The trailing-slash trim stays, and it is trimmed off the ORIGINAL string
      // rather than off `u.href`: `new URL("http://h:7681")` normalizes to a
      // trailing "/" of its own, so re-serializing would hand the client a base
      // it then turns into `//?arg=`.
      liveAttach[k] = (v as string).replace(/\/+$/, "");
    }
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

  // An alias may only usefully point at a host label the rest of the dashboard
  // uses — `localHost` or a remote's `host`. Pointing it anywhere else (the
  // example file's `"mini"` copied onto a machine whose localHost is `"mac"`)
  // silently SPLITS that machine: its live sessions group under one label and
  // its ingested rows under another. A warning, not an error, because the labels
  // are free-form and a config can legitimately name a host that has not synced
  // anything yet — failing startup over it would be worse than saying so.
  // Skipped when `localHost` is defaulted, since the label it will take (this
  // machine's short hostname) isn't known here and every alias would look wrong.
  if (hostAliases && typeof o.localHost === "string" && o.localHost) {
    const known = new Set<string>([o.localHost, ...remotes.map((r) => r.host)]);
    for (const [raw, label] of Object.entries(hostAliases)) {
      if (!known.has(label)) {
        console.warn(
          `[config] hostAliases["${raw}"] = "${label}", which is neither ` +
            `localHost nor any remotes[].host — that machine's live sessions ` +
            `will group under "${label}" while its stored rows use a different ` +
            `label.`,
        );
      }
    }
  }

  return {
    db: o.db as string | undefined,
    localRoot: o.localRoot as string | undefined,
    localHost: o.localHost as string | undefined,
    remotes,
    fableWeeklyBudgetUSD: o.fableWeeklyBudgetUSD as number | undefined,
    fableWeeklyOffsetUSD: o.fableWeeklyOffsetUSD as number | undefined,
    weeklyWindowStartISO: o.weeklyWindowStartISO as string | undefined,
    hostAliases,
    liveAttach,
    notifyCommand,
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
