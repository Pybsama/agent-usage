// opencode plugin — stamp a wiki page with the session that just wrote it.
//
// The opencode half of the write-time stamp; the Claude Code half is
// `scripts/wiki-stamp-hook.sh`. Both shell out to the same CLI, which owns the
// only implementation of the frontmatter upsert (`src/wiki-stamp.ts`).
//
// ############################################################################
// # THIS FILE EXPORTS THE PLUGIN AND NOTHING ELSE. NOT ONE HELPER.           #
// ############################################################################
//
// ONE FILE, TWO OPENCODES. The default export is a single object literal,
// `{ id, setup(ctx), server(input) }`, and both generations load it:
//
//   * opencode v1 1.19.0 (measured) calls `server(input)` and uses the
//     `tool.execute.after` hook it returns. 1.19.0 ALSO calls `setup()`,
//     with a reduced ctx that has no `tool`, `session` or `permission`, so
//     `setup()` returns at once when `ctx.tool?.hook` is missing.
//   * opencode v2 (measured on 2.4.2) calls only `setup(ctx)`, which registers
//     `ctx.tool.hook("execute.after", …)`.
//
// Each generation therefore stamps a write exactly once. There is no import of
// `@opencode/plugin`: v2 resolves it, but 1.19.0 does not and drops the whole
// file without a word (`Plugin.define` is the identity, so a literal is the
// same thing).
//
// 1.19.0's loader (read out of the binary: `Gy`, `Wq`, `Jy`, `Wy`) first
// DETECTS a default export that is an object with `id`, `server` or `tui`; when
// it finds one it calls `default.server(input, options)` and returns, never
// looking at the named exports. Any one of the three keys triggers detection;
// the `id` is load-bearing afterwards: a plugin loaded from a path is refused
// with "Path plugin … must export id" without one. Only when detection fails does it walk
// `Object.values(module)`, take each function (or an object's `server`) as a
// plugin, and throw "Plugin export is not a function" on anything else.
//
// 1.18.30 walked the exports for this file's old function default — its own
// words: "A plugin module exports `default` (or any named export) of type
// `Plugin`" — calling EVERY exported function as `(PluginInput, options)`. Exporting
// `rootSessionId` beside the plugin therefore registers `rootSessionId(input,
// options)` as a second plugin; it returns `undefined`, and the next bus event
// or tool call throws `undefined is not an object (evaluating 'N.config')`.
// Measured on opencode 1.18.30: `POST /session/{id}/shell` answered
// UnknownError for the rest of the session, and removing the four `export`
// keywords — nothing else — fixed it. The named `WikiStamp` function export
// this file used to carry is gone too. On 1.19.0 it would be harmless (an
// object default with `id`/`server` means the named exports are never walked),
// but the single-export rule is kept for any loader that falls back to
// walking every export.
//
// On 1.18.30 an exported object WITHOUT `server` was refused ("Plugin export is
// not a function"), and 1.19.0 refuses one too. What decides is whether the
// object carries `server` (and, loaded from a path, `id`), not the version.
// Whether 1.18.30 loads THIS object was not measured: 1.19.0 is the only v1
// version measured loading it. Helpers still stay module-private, in this one file, and are
// tested through the hooks' behaviour (`test/wiki-stamp-plugin.test.ts`, which
// also asserts that `default` is this file's only export). A sibling module
// would be worse: the operator copies files INTO a plugins directory, and
// everything in that directory is loaded the same way.
//
// INSTALL (the operator's step, per machine):
//
//   cp deploy/opencode-wiki-stamp.js ~/.config/opencode/plugins/
//
// and put the settings in `$XDG_CONFIG_HOME/opencode/plugin-settings.json` (an absolute
// XDG_CONFIG_HOME only, else `~/.config`), one flat JSON object of strings shared
// with other plugins:
//
//   { "WIKI_STAMP_BIN": "/Users/rune/source/private/claude-usage/scripts/wiki-stamp.ts",
//     "WIKI_STAMP_ROOTS": "/Users/rune/source/private/mimir:/Users/rune/source/acme/meadow-kode-wiki",
//     "WIKI_STAMP_BUN": "/Users/rune/.bun/bin/bun" }
//
// (`WIKI_STAMP_BUN` is optional; the file is plain JSON, so no comments in it.)
//
// Each key falls back to the environment variable of the same name. The file
// comes first because v2 runs every plugin in ONE shared background server that
// keeps the environment of whatever started it (ruling D9, 2026-11-28); it is
// re-read on every edit, write or patch call, so an edit applies without a restart. See
// `docs/wiki-stamp.md#opencode`. With `WIKI_STAMP_BIN` or `WIKI_STAMP_ROOTS`
// unset in both places the plugin is inert — it never guesses a repo path.
//
// VERIFIED against the installed toolchain rather than assumed.
//
// v1 (2026-09-15, @opencode-ai/plugin 1.14.41, opencode 1.18.30):
//
//   * `"tool.execute.after"(input: {tool, sessionID, callID, args}, output:
//     {title, output, metadata})` — dist/index.d.ts.
//   * `edit` and `write` carry the path as `args.filePath` (camelCase), which
//     may be relative; it is resolved against `PluginInput.directory`.
//   * `apply_patch` carries no `filePath`. Its result is
//     `{title, metadata: {diff, files, diagnostics}, output}` and each entry of
//     `metadata.files` is `{filePath, relativePath, type, patch, movePath?, …}`
//     with `filePath` absolute — read out of the opencode binary's own tool
//     implementation, not from documentation. For `type: "move"` the entry's
//     `filePath` is the OLD path and `movePath` the new one; for
//     `type: "delete"` the file is gone and there is nothing to stamp.
//   * `input.sessionID` is the EXECUTING session, so a `task` subagent's own
//     id. `client.session.get({path:{id}})` returns `{data: {parentID?, …}}`
//     (@opencode-ai/sdk gen/types.gen.d.ts), and the walk below follows
//     `parentID` to the root — the id the ledger keys on, and the same id the
//     Claude Code side gets for free (a subagent's hook carries the parent's
//     `session_id`).
//
// v2 (2026-11-27, opencode 2.4.2, events logged by a probe plugin):
//
//   * `execute.after` gets one `event`: `{tool, sessionID, id (the callID),
//     input, status, result | error, …}`. Only `status: "completed"` wrote.
//   * The tools are `write`, `edit` and `patch` (not `apply_patch`). `write`
//     and `edit` carry `input.path` (no `filePath`), relative or absolute.
//   * `edit` and `patch` list what they changed in `result.metadata.files[]`,
//     each `{file, status, …}` with `file` RELATIVE to the session's working
//     dir; `write` has no `metadata`. A patch that moves `m.md` to `moved.md`
//     lists `{file: "moved.md", status: "modified"}` — the NEW path, no
//     `movePath`. A deleted file is `status: "deleted"`.
//   * `ctx.session.get({sessionID})` returns the session itself (no `{data}`):
//     a child carries `parentID`, a root has NO `parentID` key, and
//     `location.directory` is that session's working dir — the base for a
//     relative path.
//   * v2 sets up one plugin instance PER SESSION DIRECTORY, and
//     `ctx.location.directory` is that directory. One `serve`, sessions in
//     `wiki/sub` and `repoB`: two instances, `wiki/sub` and `repoB` (not the
//     dir `serve` started in), each hook seeing only its own directory's
//     sessions. So `ctx.location.directory` is the base when the lookup fails.
//   * A page written through the `shell` tool (a `cat > page.md` heredoc, say)
//     is not stamped: only `write`, `edit` and `patch` are. (2.4.2 gives gpt
//     models `patch` in place of `write`/`edit`; `patch` is stamped.) Nor is a shell write on v1, which
//     matches only `edit`, `write` and `apply_patch`.
//
// It never throws: a hook that rejects is a hook that can interrupt a turn.

import { appendFileSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/** Tools whose result means "a file on disk just changed" — v1's names, then v2's. */
const V1_EDIT_TOOLS = new Set(["edit", "write", "apply_patch"]);
const V2_EDIT_TOOLS = new Set(["edit", "write", "patch"]);

const MARKDOWN = /\.(md|mdx)$/i;

/** Depth bound on the parent walk — a cycle or a very deep chain must not hang a turn. */
const MAX_PARENT_HOPS = 16;

/**
 * `SKIP_PATHS` from src/wiki-stamp.ts, which the CLI never stamps. Copied
 * because this file loads inside opencode and cannot import the CLI's
 * TypeScript; test/wiki-stamp-plugin.test.ts feeds every entry of the real list
 * through the one branch that reads this copy.
 */
const CLI_SKIP_PATHS = ["index.md", "log.md", "plans/index.md", "archive/index.md", "overview.md", "claude.md"];

/**
 * How long the CLI gets before it is killed. It takes a lock for at most 250 ms
 * and bounds its own run at 5 s; anything past two seconds here is a process
 * that will not come back, and awaiting it holds up the turn.
 */
const STAMP_TIMEOUT_MS = 2_000;

/**
 * `plugin-settings.json`, read and parsed ONCE per hook call so every key of
 * that call comes from one snapshot. `XDG_CONFIG_HOME` counts only when it is
 * an absolute path. A missing, unreadable or non-object file is `{}`.
 */
function readSettings() {
  try {
    const home = process.env.HOME || homedir();
    const xdgEnv = process.env.XDG_CONFIG_HOME;
    const xdg = xdgEnv && isAbsolute(xdgEnv) ? xdgEnv : join(home, ".config");
    const parsed = JSON.parse(readFileSync(join(xdg, "opencode", "plugin-settings.json"), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    /* no usable file: the environment decides */
  }
  return {};
}

/** One setting: the snapshot's value when it is a non-empty string, else `process.env[key]`. */
function setting(file, key) {
  const v = file[key];
  return typeof v === "string" && v !== "" ? v : process.env[key];
}

/** Same file, same shape and same key names as the CLI and the shell hook. */
function recordSkip(stateDir, session, path, reason) {
  try {
    const dir = stateDir || join(process.env.HOME || homedir(), ".local", "state", "claude-usage");
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      join(dir, "wiki-stamp-skipped.jsonl"),
      `${JSON.stringify({ at: new Date().toISOString(), session, path, reason })}\n`,
    );
  } catch {
    /* recording is best-effort, exactly as it is on the other two callers */
  }
}

/**
 * Collapse `.`, `..` and repeated separators out of an absolute path, exactly
 * as `normalizeAbsPath` does in src/wiki-stamp.ts.
 *
 * TEXTUALLY, and BEFORE any symlink is followed, because the order changes the
 * answer: `/tmp/..` is `/` to the CLI — and therefore a refused root — while
 * `realpathSync("/tmp/..")` on macOS is `/private`, since `/tmp` is a symlink.
 * Resolving first would turn a root the CLI refuses into a live root covering
 * half the disk.
 */
function normalizeAbsPath(p) {
  if (!p.startsWith("/")) return p;
  const out = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return `/${out.join("/")}`;
}

/**
 * `PATH`-style split, mirroring `parseRoots` in src/wiki-stamp.ts — `/`
 * included — with each entry put through the CLI's own two steps in the CLI's
 * own order: `normalizeAbsPath`, then `realpathSync`.
 *
 * The CLI `realpathSync`es every root, so a root reached through a symlink, or
 * spelled `<root>//sub` or `<root>/sub/..`, is one the CLI accepts. A purely
 * textual mirror drops those, and a path dropped here is dropped UNRECORDED —
 * the one direction this filter may not take. BOTH spellings are returned, so
 * resolving can only add matches and never remove one; a root that resolves to
 * `/` is refused for the same reason a normalised `/` is.
 */
function parseRoots(raw) {
  if (!raw) return [];
  const out = [];
  for (const part of String(raw).split(":")) {
    const t = part.trim();
    if (!t || !t.startsWith("/")) continue;
    const norm = normalizeAbsPath(t);
    // `/` is refused here as it is in the CLI: as a root it makes every
    // markdown file on the machine a wiki page.
    if (norm === "/") continue;
    let real = "";
    try {
      real = realpathSync(norm);
    } catch {
      /* not on this disk — the normalised spelling is all there is to match on */
    }
    const spellings = real && real !== "/" && real !== norm ? [norm, real] : [norm];
    for (const s of spellings) if (!out.includes(s)) out.push(s);
  }
  return out;
}

/**
 * `parseRoots`, but computed ONCE per value of `WIKI_STAMP_ROOTS` rather than
 * per tool call. `realpathSync` is synchronous filesystem I/O and this runs on
 * opencode's tool path; the value changes only when the settings file is
 * edited, so nearly every call is a string compare.
 */
let rootsKey = null;
let rootsValue = [];
function rootsFor(raw) {
  const key = String(raw ?? "");
  if (key !== rootsKey) {
    rootsKey = key;
    rootsValue = parseRoots(key);
  }
  return rootsValue;
}

/**
 * Every absolute path this tool result says was written.
 *
 * `edit`/`write` name one file in `args`; `apply_patch` names any number in
 * `output.metadata.files`. A relative `args.filePath` is resolved against the
 * plugin's `directory`, which is opencode's own notion of where the session is.
 */
function pathsFrom(input, output, directory) {
  const seen = [];
  const add = (p) => {
    if (typeof p !== "string" || !p) return;
    const abs = isAbsolute(p) ? p : resolve(directory || "/", p);
    if (!seen.includes(abs)) seen.push(abs);
  };
  add(input?.args?.filePath);
  const files = output?.metadata?.files;
  if (Array.isArray(files)) {
    for (const f of files) {
      if (f?.type === "delete") continue;
      add(f?.type === "move" ? f?.movePath || f?.filePath : f?.filePath);
    }
  }
  return seen;
}

/**
 * Every path a v2 `execute.after` event says was written, AS SPELLED — the
 * caller resolves a relative one against the session's directory, which takes a
 * session lookup this function does not make.
 *
 * `input.path` names the file for `write` and `edit`; `result.metadata.files[]`
 * names every file `edit` and `patch` changed, a move under its NEW name. A
 * `deleted` entry is skipped: the file is gone.
 */
function v2PathsFrom(event) {
  const seen = [];
  const add = (p) => {
    if (typeof p === "string" && p && !seen.includes(p)) seen.push(p);
  };
  add(event?.input?.path);
  const files = event?.result?.metadata?.files;
  if (Array.isArray(files)) {
    for (const f of files) if (f?.status !== "deleted") add(f?.file);
  }
  return seen;
}

/**
 * True when this path is worth spending a `bun` start on. The CLI re-checks —
 * and this filter must stay a SUPERSET of the CLI's gate, never stricter,
 * because a path dropped here is dropped unrecorded.
 *
 * Both sides are resolved, as the CLI resolves them: `roots` carries the raw
 * and the resolved spelling of every root, and the path is tried both as
 * spelled and with its DIRECTORY `realpath`ed. Only a markdown path gets that
 * far, so the extra `realpathSync` is not paid on an ordinary source edit.
 *
 * ONE RESIDUAL, declared: a page that is ITSELF a symlink is matched as
 * spelled. The CLI resolves it and may refuse it there, which is the safe
 * direction; an outside link INTO a root is not stamped.
 */
function looksStampable(absPath, roots) {
  if (!MARKDOWN.test(absPath)) return false;
  const under = (p) => roots.some((r) => p.startsWith(`${r}/`));
  if (under(absPath)) return true;
  try {
    return under(join(realpathSync(dirname(absPath)), basename(absPath)));
  } catch {
    return false;
  }
}

/** A session id worth stamping: a non-empty string. Anything else would stamp `opencode:undefined`. */
const validSessionId = (id) => typeof id === "string" && id !== "";

/**
 * Walk `parentID` to the root session. A subagent stamps the ROOT id, matching
 * the ledger's convention and the Claude Code side's behaviour. Any lookup
 * failure falls back to the id reached so far — a slightly-too-specific id is
 * better provenance than none.
 *
 * `getSession(id)` answers with the session object or nothing; the v1 and v2
 * callers differ only in how they ask. Returns the root id and the EXECUTING
 * session's object (v2 reads its `location.directory`).
 */
async function walkToRoot(getSession, sessionID) {
  let id = sessionID;
  let first = null;
  const seen = new Set();
  try {
    for (let hop = 0; hop < MAX_PARENT_HOPS; hop++) {
      if (!id || seen.has(id)) break;
      seen.add(id);
      const session = await getSession(id);
      if (hop === 0) first = session ?? null;
      const parent = session?.parentID;
      if (!parent || seen.has(parent)) break;
      id = parent;
    }
  } catch {
    /* fall through to whatever id we reached */
  }
  return { id: id || sessionID, first };
}

/** v1: `client.session.get({path:{id}})` wraps the session in `{data}`. */
async function rootSessionId(client, sessionID) {
  const { id } = await walkToRoot(
    async (id) => (await client.session.get({ path: { id } }))?.data,
    sessionID,
  );
  return id;
}

/**
 * Spawn the CLI and wait for it, bounded.
 *
 * Both failure modes are RECORDED rather than swallowed: a `bun` that will not
 * start is the same silence the shell hook records as `missing-bun`, and a
 * child that never exits would otherwise hold the turn open forever.
 */
function runStamp(cfg, ref, file) {
  return new Promise((done) => {
    let settled = false;
    let timer = null;
    const finish = (reason) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (reason) recordSkip(cfg.stateDir, ref, file, reason);
      done();
    };
    try {
      const child = spawn(cfg.bun, [cfg.bin, "--session", ref, "--file", file], { stdio: "ignore", env: cfg.env });
      timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
        finish("timeout");
      }, STAMP_TIMEOUT_MS);
      child.on("error", () => finish("missing-bun"));
      child.on("exit", () => finish());
    } catch {
      finish("missing-bun");
    }
  });
}

/** The CLI, the bun to run it with and the roots — or null when the plugin is inert. */
function config() {
  const file = readSettings();
  const bin = setting(file, "WIKI_STAMP_BIN");
  const rawRoots = setting(file, "WIKI_STAMP_ROOTS");
  const roots = rootsFor(rawRoots);
  if (!bin || roots.length === 0) return null;
  // The CLI reads its roots and state dir from ITS environment, so a value
  // that came from the settings file has to be handed down explicitly.
  const env = { ...process.env, WIKI_STAMP_ROOTS: rawRoots };
  const stateDir = setting(file, "WIKI_STAMP_STATE_DIR");
  if (stateDir) env.WIKI_STAMP_STATE_DIR = stateDir;
  // `bun` by name, because this plugin runs inside opencode's own compiled
  // binary — `process.execPath` is opencode, which cannot run a .ts file.
  return { bin, roots, env, stateDir, bun: setting(file, "WIKI_STAMP_BUN") || "bun" };
}

/** v1's hooks, built by `server()`. Behaviour unchanged from the v1-only plugin. */
function v1Hooks({ client, directory }) {
  return {
    "tool.execute.after": async (input, output) => {
      try {
        if (!V1_EDIT_TOOLS.has(input?.tool)) return;
        const cfg = config();
        if (!cfg) return;

        const files = pathsFrom(input, output, directory).filter((p) => looksStampable(p, cfg.roots));
        if (files.length === 0) return;

        // A known page and no session to stamp it with: record it, as the shell
        // hook records a payload with no `session_id`.
        if (!validSessionId(input.sessionID)) {
          for (const file of files) recordSkip(cfg.stateDir, undefined, file, "no-session");
          return;
        }
        const ref = `opencode:${await rootSessionId(client, input.sessionID)}`;
        for (const file of files) await runStamp(cfg, ref, file);
      } catch {
        /* never reject out of a tool hook */
      }
    },
  };
}

/** v2's `execute.after` handler, registered by `setup()`. */
async function v2After(ctx, event) {
  try {
    if (!V2_EDIT_TOOLS.has(event?.tool) || event?.status !== "completed") return;
    const cfg = config();
    if (!cfg) return;

    // Only a markdown path can be a page; checking the spelling first keeps a
    // source edit from costing a session lookup.
    const spelled = v2PathsFrom(event).filter((p) => MARKDOWN.test(p));
    const absolute = spelled.filter((p) => isAbsolute(p));
    const relative = spelled.filter((p) => !isAbsolute(p));
    if (relative.length === 0 && !absolute.some((p) => looksStampable(p, cfg.roots))) return;

    // No session id: nothing to stamp with and no session to look up. Known
    // pages are recorded below as `no-session`, as the shell hook records them.
    const hasSession = validSessionId(event.sessionID);
    const { id, first } = hasSession
      ? await walkToRoot((sessionID) => ctx.session.get({ sessionID }), event.sessionID)
      : { id: undefined, first: null };
    const ref = hasSession ? `opencode:${id}` : undefined;
    // The session's own directory first, since a moved session can differ from
    // where it started. Then the instance's: v2 2.4.2 makes one plugin
    // instance per session directory, so `ctx.location.directory` is the
    // directory of every session whose events reach this hook (measured, see
    // the banner).
    const directory = [first?.location?.directory, ctx?.location?.directory].find(
      (d) => typeof d === "string" && isAbsolute(d),
    );

    const files = [];
    for (const p of [...absolute, ...relative]) {
      let abs = p;
      if (!isAbsolute(p)) {
        // No base at all: neither the session nor the instance has a
        // directory, a ctx shape 2.4.2 never produced. Record the path rather
        // than drop a page unseen, except a name the CLI would refuse anyway.
        if (!directory) {
          // An `edit` names its page twice, absolutely in `input.path` and
          // relatively in `metadata.files`; the absolute spelling already
          // handled it.
          const rel = p.split("/").filter((s) => s && s !== ".").join("/");
          if (absolute.some((a) => normalizeAbsPath(a).endsWith(`/${rel}`))) continue;
          if (!CLI_SKIP_PATHS.includes(rel.toLowerCase())) recordSkip(cfg.stateDir, ref, p, hasSession ? "no-session-dir" : "no-session");
          continue;
        }
        abs = resolve(directory, p);
      }
      if (!files.includes(abs) && looksStampable(abs, cfg.roots)) files.push(abs);
    }
    for (const file of files) {
      if (ref) await runStamp(cfg, ref, file);
      else recordSkip(cfg.stateDir, undefined, file, "no-session");
    }
  } catch {
    /* never reject out of a tool hook */
  }
}

export default {
  id: "claude-usage.wiki-stamp",
  // v2, and 1.19.0's second call with a ctx that has no `tool`.
  async setup(ctx) {
    if (!ctx?.tool?.hook) return;
    try {
      await ctx.tool.hook("execute.after", (event) => v2After(ctx, event));
    } catch {
      /* a setup that rejects unloads the plugin silently; inert is the same outcome */
    }
  },
  // v1 (measured on 1.19.0; see the banner).
  async server(input) {
    return v1Hooks(input ?? {});
  },
};
