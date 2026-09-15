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
// opencode's loader calls EVERY exported function as `(PluginInput, options)`
// and pushes what it returns into the hooks list — its own words: "A plugin
// module exports `default` (or any named export) of type `Plugin`". Exporting
// `rootSessionId` beside the plugin therefore registers `rootSessionId(input,
// options)` as a second plugin; it returns `undefined`, and the next bus event
// or tool call throws `undefined is not an object (evaluating 'N.config')`.
// Measured on opencode 1.18.30: `POST /session/{id}/shell` answered
// UnknownError for the rest of the session, and removing the four `export`
// keywords — nothing else — fixed it.
//
// Collecting the helpers into one exported OBJECT is not a fix either: the
// loader then throws "Plugin export is not a function" and unloads the plugin.
// They stay module-private, in this one file, and are tested through the hook's
// behaviour (`test/wiki-stamp-plugin.test.ts`, which also asserts that every
// value this module exports is the plugin itself). A sibling module would be
// worse: the operator copies files INTO a plugins directory, and everything in
// that directory is loaded the same way.
//
// INSTALL (the operator's step, per machine):
//
//   cp deploy/opencode-wiki-stamp.js ~/.config/opencode/plugins/
//
// and give opencode's environment these variables — see
// `docs/wiki-stamp.md#opencode` for HOW an opencode process gets them:
//
//   WIKI_STAMP_BIN=/Users/rune/source/private/claude-usage/scripts/wiki-stamp.ts
//   WIKI_STAMP_ROOTS=/Users/rune/source/private/mimir:/Users/rune/source/acme/meadow-kode-wiki
//   WIKI_STAMP_BUN=/Users/rune/.bun/bin/bun            # optional
//
// With `WIKI_STAMP_BIN` or `WIKI_STAMP_ROOTS` unset the plugin is inert — it
// never guesses a repo path.
//
// VERIFIED against the installed toolchain rather than assumed (2026-09-15,
// @opencode-ai/plugin 1.14.41, opencode 1.18.30):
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
// It never throws: a hook that rejects is a hook that can interrupt a turn.

import { appendFileSync, mkdirSync, realpathSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/** Tools whose result means "a file on disk just changed". */
const EDIT_TOOLS = new Set(["edit", "write", "apply_patch"]);

const MARKDOWN = /\.(md|mdx)$/i;

/** Depth bound on the parent walk — a cycle or a very deep chain must not hang a turn. */
const MAX_PARENT_HOPS = 16;

/**
 * How long the CLI gets before it is killed. It takes a lock for at most 250 ms
 * and bounds its own run at 5 s; anything past two seconds here is a process
 * that will not come back, and awaiting it holds up the turn.
 */
const STAMP_TIMEOUT_MS = 2_000;

/** Same file, same shape and same key names as the CLI and the shell hook. */
function recordSkip(session, path, reason) {
  try {
    const dir =
      process.env.WIKI_STAMP_STATE_DIR ||
      join(process.env.HOME || homedir(), ".local", "state", "claude-usage");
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
 * opencode's tool path; the variable cannot change inside a process, so the
 * first call is the plugin's init and every later one is a string compare.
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

/**
 * Walk `parentID` to the root session. A subagent stamps the ROOT id, matching
 * the ledger's convention and the Claude Code side's behaviour. Any SDK failure
 * falls back to the executing id — a slightly-too-specific id is better
 * provenance than none.
 */
async function rootSessionId(client, sessionID) {
  let id = sessionID;
  const seen = new Set();
  try {
    for (let hop = 0; hop < MAX_PARENT_HOPS; hop++) {
      if (!id || seen.has(id)) break;
      seen.add(id);
      const res = await client.session.get({ path: { id } });
      const parent = res?.data?.parentID;
      if (!parent || seen.has(parent)) break;
      id = parent;
    }
  } catch {
    /* fall through to whatever id we reached */
  }
  return id || sessionID;
}

/**
 * Spawn the CLI and wait for it, bounded.
 *
 * Both failure modes are RECORDED rather than swallowed: a `bun` that will not
 * start is the same silence the shell hook records as `missing-bun`, and a
 * child that never exits would otherwise hold the turn open forever.
 */
function runStamp(bun, bin, ref, file) {
  return new Promise((done) => {
    let settled = false;
    let timer = null;
    const finish = (reason) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (reason) recordSkip(ref, file, reason);
      done();
    };
    try {
      const child = spawn(bun, [bin, "--session", ref, "--file", file], { stdio: "ignore" });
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

export const WikiStamp = async ({ client, directory }) => ({
  "tool.execute.after": async (input, output) => {
    try {
      const bin = process.env.WIKI_STAMP_BIN;
      const roots = rootsFor(process.env.WIKI_STAMP_ROOTS);
      if (!bin || roots.length === 0) return;
      if (!EDIT_TOOLS.has(input?.tool)) return;

      const files = pathsFrom(input, output, directory).filter((p) => looksStampable(p, roots));
      if (files.length === 0) return;

      const ref = `opencode:${await rootSessionId(client, input.sessionID)}`;
      // `bun` by name, because this plugin runs inside opencode's own compiled
      // binary — `process.execPath` is opencode, which cannot run a .ts file.
      const bun = process.env.WIKI_STAMP_BUN || "bun";
      for (const file of files) await runStamp(bun, bin, ref, file);
    } catch {
      /* never reject out of a tool hook */
    }
  },
});

export default WikiStamp;
