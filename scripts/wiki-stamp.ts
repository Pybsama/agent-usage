// wiki-stamp — record that a session touched a wiki page.
//
//   bun scripts/wiki-stamp.ts --session claude-code:<id> --file <abs path>
//
// One CLI, two callers today: the Claude Code `PostToolUse` hook
// (`scripts/wiki-stamp-hook.sh`) and the opencode plugin
// (`deploy/opencode-wiki-stamp.js`). A third is planned — muninn's Link Jira is
// to reach it via `WIKI_STAMP_BIN` in PR 4a/PR 5, and no muninn code names that
// variable yet. The upsert itself lives in `src/wiki-stamp.ts` and is not
// reimplemented here — see that file's header for why there is exactly one.
//
// FOUR ACTIONS, EXACTLY ONE PER RUN. `--session provider:id` appends to
// `sessions`, `--jira KEY` to `jira`, `--pr owner/repo#n` to `prs`, and
// `--backfilled YYYY-MM-DD` sets the `sessions_backfilled` marker. They share
// the lock, the atomic write and the skip list, because they write the same
// four lines of the same file. `--report` prints ONE JSON line
// (`{outcome, reason?, path}`) to stdout for a caller that wants an answer —
// PR 3's backfill, and muninn's Link Jira once it arrives. Neither hook passes
// it.
//
// ############################################################################
// # THE EXIT-CODE INVARIANT. THIS COMMAND MUST ALWAYS EXIT 0.                #
// ############################################################################
//
// It is spawned from a `PostToolUse` hook, so the same rule `capture-hook-event.sh`
// states in its own banner applies: a hook that fails blocks nothing, but a hook
// that PRINTS talks to the model, and a non-zero exit surfaces as an error on
// the tool path. Every path below — bad arguments, an unreadable file, a lock
// held by muninn, a page whose frontmatter is malformed — returns quietly.
// Without `--report` nothing is ever written to stdout or stderr.
//
// WHAT IT DOES NOT DO: it never touches git, never rewrites a list it did not
// append to, and never restores the file's mtime. That last one is a decision,
// not an omission — Claude Code re-reads a file whose mtime moved past its read
// record and tells the model so; restoring the mtime would suppress that notice
// and leave the CLI's cached copy stale, which is how an `Edit` starts failing.
// Because the stamp only acts when the id is missing, a page costs at most one
// re-sync notice per session.
//
// THE PATH IS RESOLVED BEFORE IT IS CLASSIFIED. `src/wiki-stamp.ts` collapses
// `.`/`..`/`//` textually; this file adds `realpathSync` on the file's
// directory, ON THE FILE ITSELF when it is a symlink (see `realOf` — renaming
// over a link replaces it), and on each root, because the gate is a prefix test
// and a prefix test cannot see through a symlink. Both hooks' gates stay cheap
// filters — they are allowed to let through a path this one refuses, never the
// other way round, so each of them resolves its roots too.
//
// THE LOCK. `<root>/.wiki-write.lock`, `O_EXCL`, waited on for at most
// WAIT_MS. It exists because muninn writes these same wiki files (its own write
// queue takes the same lock in PR 4a), and it protects THE FRONTMATTER LINE,
// not the page: two writers appending an id to the same list would otherwise
// lose one. On expiry the stamp is SKIPPED and the skip is recorded — there is
// no retry at `Stop` time, because a hook that queues work is a hook that can
// still be running when the session ends.
//
// TWO WAYS THE LOCK CAN FAIL, AND THEY ARE NOT THE SAME. `openSync(path,"wx")`
// answering EEXIST means someone holds it: wait, poll, and take it over if it
// is stale. ANY OTHER errno — EACCES on a 0555 checkout, EROFS on a read-only
// mount, ENOTDIR on a root that is a file — means this process can never take
// it, however long it waits, and the first version of this loop `continue`d
// past both the deadline check and the sleep and burned a core forever
// (measured: a 0555 root hung until SIGTERM). Such a run returns at once and
// records `lock-unavailable` with the errno. MAX_RUN_MS bounds the whole run on
// top of that, so no future edit to this loop can reintroduce an unbounded one.

import { existsSync, lstatSync, mkdirSync, openSync, closeSync, statSync, unlinkSync, readFileSync, writeFileSync, renameSync, chmodSync, appendFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";

import {
  PROVENANCE_KEYS,
  type ProvenanceKey,
  classifyPath,
  normalizeAbsPath,
  parseRoots,
  upsertKey,
} from "../src/wiki-stamp.ts";

/** Just the slice of the environment this CLI reads, so a test can pass a literal. */
type Env = Record<string, string | undefined>;

/** How long to wait for the per-root lock before skipping and recording it. */
export const WAIT_MS = 250;

/**
 * Hard ceiling on one run, checked independently of the lock's own deadline.
 * A hook is synchronous on the tool path; nothing it spawns may outlive a
 * turn. Five seconds is twenty times the lock wait — slack, not a fit.
 */
export const MAX_RUN_MS = 5_000;

/**
 * The budget a caller that names none gets.
 *
 * A function rather than a bare default-parameter expression so that the
 * PRODUCTION default is something a test can read. Every case in the suite
 * passes a budget of its own, so `budgetMs = MAX_RUN_MS` mutated to
 * `budgetMs = Infinity` left 27 of them green; the constant being finite is not
 * the same claim as the default being the constant.
 */
export function defaultBudgetMs(): number {
  return MAX_RUN_MS;
}

/** Poll interval while waiting. Small enough that an uncontended handoff is not
 *  charged a full tick, large enough not to spin. */
const POLL_MS = 10;

/**
 * A lockfile older than this is treated as abandoned and taken over. Both
 * holders (this CLI and muninn's queue section) hold it for a read-modify-write
 * of a few kilobytes, so ten seconds is generous slack; the alternative — an
 * interrupted writer wedging every later stamp forever — is worse than a rare
 * double-write of an idempotent append.
 */
const STALE_MS = 10_000;

export const LOCK_BASENAME = ".wiki-write.lock";
export const SKIPPED_BASENAME = "wiki-stamp-skipped.jsonl";

/** `~/.local/state/claude-usage`, overridable so a test can read the record. */
export function stateDir(env: Env = process.env): string {
  return env.WIKI_STAMP_STATE_DIR || join(env.HOME || homedir(), ".local", "state", "claude-usage");
}

/**
 * Append one line to the skipped log. Failure to record is not failure to exit 0.
 *
 * The key is `path`, which is what the contract calls it. `session` is present
 * only for a `--session` run; a `--jira`/`--pr`/`--backfilled` refusal has no
 * session to name.
 */
export function recordSkip(
  entry: { session?: string; path: string; reason: string; code?: string },
  env: Env = process.env,
): void {
  try {
    const dir = stateDir(env);
    mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
    appendFileSync(join(dir, SKIPPED_BASENAME), `${line}\n`);
  } catch {
    // Recording is best-effort by design: the alternative is a hook that fails
    // because it could not write a log about not having done something.
  }
}

type Lock = { path: string; release: () => void };

export type LockOutcome =
  | { ok: true; lock: Lock }
  | { ok: false; reason: "lock-timeout" }
  | { ok: false; reason: "lock-unavailable"; code: string };

/** The errno of a thrown fs error, or a stand-in when there is none. */
function errnoOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "EUNKNOWN";
}

/**
 * Take `<root>/.wiki-write.lock`, or give up.
 *
 * `openSync(path, "wx")` is the whole mutual exclusion: `O_CREAT|O_EXCL` is
 * atomic on every filesystem either wiki lives on, and it needs no daemon and
 * no cleanup on the happy path. EEXIST is the only error that means "wait";
 * every other one returns immediately, and every `continue` below is preceded
 * by the deadline check, so this loop is bounded on all paths.
 */
export function takeLock(root: string, deadlineMs = WAIT_MS, now = Date.now): LockOutcome {
  const path = join(root, LOCK_BASENAME);
  const until = now() + deadlineMs;
  for (;;) {
    try {
      const fd = openSync(path, "wx");
      closeSync(fd);
      return {
        ok: true,
        lock: {
          path,
          release: () => {
            try {
              unlinkSync(path);
            } catch {
              /* already gone — a stale sweep beat us to it */
            }
          },
        },
      };
    } catch (err) {
      const code = errnoOf(err);
      if (code !== "EEXIST") return { ok: false, reason: "lock-unavailable", code };
      // Held. Take it over if it is old enough to be abandoned.
      let stale = false;
      try {
        stale = now() - statSync(path).mtimeMs > STALE_MS;
      } catch {
        // Vanished between open and stat — retry, deadline permitting.
        if (now() >= until) return { ok: false, reason: "lock-timeout" };
        continue;
      }
      if (stale) {
        try {
          unlinkSync(path);
        } catch (unlinkErr) {
          const unlinkCode = errnoOf(unlinkErr);
          if (unlinkCode !== "ENOENT") {
            return { ok: false, reason: "lock-unavailable", code: unlinkCode };
          }
        }
        if (now() >= until) return { ok: false, reason: "lock-timeout" };
        continue;
      }
      if (now() >= until) return { ok: false, reason: "lock-timeout" };
      Bun.sleepSync(POLL_MS);
    }
  }
}

/**
 * Replace a file's contents atomically: write a sibling temp file, carry the
 * original's mode across, rename over. A reader (muninn's wiki reader, or the
 * agent's own next `Read`) therefore sees the old page or the new one, never a
 * truncated one — which matters because the writer here runs while the model is
 * mid-turn on that same file.
 *
 * A FAILED RENAME TAKES THE TEMP FILE WITH IT. `.wiki-stamp.*.tmp` is
 * gitignored in both wikis, but a leftover is still a file in someone's working
 * tree that nothing will ever clean up.
 */
export function writeAtomic(file: string, text: string): void {
  const tmp = join(dirname(file), `.wiki-stamp.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmp, text);
  try {
    chmodSync(tmp, statSync(file).mode & 0o7777);
  } catch {
    /* the original vanished; the rename below will simply create it */
  }
  try {
    renameSync(tmp, file);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* nothing more to do about it */
    }
    throw err;
  }
}

/** What one run did, for `--report`. */
type Outcome = "written" | "unchanged" | "skipped";

/** Which flag writes which frontmatter key. */
const ACTION_FLAGS: Record<string, ProvenanceKey> = {
  "--session": "sessions",
  "--jira": "jira",
  "--pr": "prs",
  "--backfilled": "sessions_backfilled",
};

export function main(argv: string[], env: Env = process.env, budgetMs = defaultBudgetMs()): void {
  const started = Date.now();
  const actions: { key: ProvenanceKey; value: string }[] = [];
  let file = "";
  let reporting = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const key = ACTION_FLAGS[arg];
    if (key) actions.push({ key, value: argv[++i] ?? "" });
    else if (arg === "--file") file = argv[++i] ?? "";
    else if (arg === "--report") reporting = true;
  }

  const report = (outcome: Outcome, path: string, reason?: string): void => {
    if (!reporting) return;
    try {
      process.stdout.write(`${JSON.stringify({ outcome, ...(reason ? { reason } : {}), path })}\n`);
    } catch {
      /* a closed stdout is not the tool call's problem either */
    }
  };

  if (actions.length !== 1 || !file) return report("skipped", file, "bad-args");
  const { key, value } = actions[0]!;
  const session = key === "sessions" ? value : undefined;

  // Validated before any filesystem work: a malformed value can never become a
  // frontmatter line, so there is nothing to read the page for.
  if (!PROVENANCE_KEYS[key].value.test(value)) {
    recordSkip({ session, path: file, reason: "bad-ref" }, env);
    return report("skipped", file, "bad-ref");
  }

  // `path` is the caller's spelling and is what every record and report names,
  // because that is the path the caller can look up. `real` is where the bytes
  // actually are, and is the only thing that is read or written — see `realOf`.
  const path = normalizeAbsPath(file);
  const real = realOf(path);
  const verdict = classifyPath(real, realRoots(parseRoots(env.WIKI_STAMP_ROOTS)));
  // The gate's own refusals are NOT recorded: every non-wiki write on the
  // machine reaches them, and a log of those is a log of everything.
  if (!verdict.stamp) return report("skipped", path, verdict.reason);
  if (!existsSync(real)) return report("skipped", path, "missing-file");

  const remaining = () => budgetMs - (Date.now() - started);
  const outcome = takeLock(verdict.root, Math.max(0, Math.min(WAIT_MS, remaining())));
  if (!outcome.ok) {
    recordSkip(
      { session, path, reason: outcome.reason, ...(outcome.reason === "lock-unavailable" ? { code: outcome.code } : {}) },
      env,
    );
    return report("skipped", path, outcome.reason);
  }
  try {
    if (remaining() <= 0) {
      recordSkip({ session, path, reason: "deadline" }, env);
      return report("skipped", path, "deadline");
    }
    const before = readFileSync(real, "utf8");
    const result = upsertKey(before, key, value);
    if (!result.changed) {
      // `already-stamped` is the common case and is not worth a line. Every
      // other refusal is, because it is silent otherwise and a page that never
      // gains provenance looks identical to one nobody edited.
      if (result.reason !== "already-stamped") {
        recordSkip({ session, path, reason: result.reason }, env);
        return report("skipped", path, result.reason);
      }
      return report("unchanged", path, result.reason);
    }
    writeAtomic(real, result.text);
    return report("written", path);
  } catch {
    // An unreadable page, a read-only filesystem, a rename across a mount —
    // none of them are the tool call's problem.
    recordSkip({ session, path, reason: "write-failed" }, env);
    return report("skipped", path, "write-failed");
  } finally {
    outcome.lock.release();
  }
}

/**
 * The path with its symlinks resolved. Unresolvable ⇒ as given.
 *
 * BOTH HALVES MATTER, and the second one is a write safety rule rather than a
 * classification one.
 *
 * The DIRECTORY is resolved so a symlinked subdirectory cannot smuggle an
 * outside page into a root: `<root>/linked/page.md` is classified where it
 * really lives.
 *
 * The FILE ITSELF is resolved when it is a symlink, because `writeAtomic`
 * renames a sibling temp file over its target — and renaming over a symlink
 * REPLACES THE LINK with a regular file. With only the directory resolved,
 * `<root>/page.md -> /elsewhere/secret.md` was read through, stamped, and
 * written back as a regular file inside the wiki: the link destroyed and an
 * outside page copied in. Classifying the TARGET instead means an outside
 * target is `outside-roots` and an inside one is stamped where it really is,
 * with the link left alone either way. A dangling link resolves to nothing and
 * falls through to `missing-file`.
 */
function realOf(abs: string): string {
  let here = abs;
  try {
    here = join(realpathSync(dirname(abs)), basename(abs));
  } catch {
    /* the directory is not on disk — classify the path as spelled */
  }
  try {
    if (lstatSync(here).isSymbolicLink()) return realpathSync(here);
  } catch {
    /* absent, dangling or unreadable — `existsSync` below has the last word */
  }
  return here;
}

/** Each root with its symlinks resolved, so the prefix test compares like with like. */
function realRoots(roots: string[]): string[] {
  return roots.map((r) => {
    try {
      return realpathSync(r);
    } catch {
      return r;
    }
  });
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch {
    /* the invariant: never anything but 0 */
  }
  process.exitCode = 0;
}
