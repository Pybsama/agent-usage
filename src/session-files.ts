// WHICH FILES A SESSION TOUCHED, as structured rows — the join `message_text`'s
// tokenized `paths` row cannot serve.
//
// THE BLIND SPOT THIS CLOSES. `toolPathsFromEntry` (src/parse.ts) already reads
// the same `tool_use` blocks, but it exists to feed a SEARCH index: it drops
// sidechains outright (a subagent's chatter must not surface when the user
// searches their own prompts), and it normalizes `/`, `.`, `-` and `_` to spaces
// so a rendered snippet is readable. Both are right for search and fatal for a
// join. A campaign that dispatches an implementer subagent to write a wiki page
// leaves NO path row at all today, and the rows it does leave cannot be matched
// against a real path.
//
// So this extractor is deliberately the inverse on both counts: it KEEPS
// sidechains (with the `agent_id` that says whose they were) and it keeps the
// path EXACTLY as the tool call spelled it.
//
// THREE OPS, and the third is the one with a purpose beyond bookkeeping.
// `read`/`write` are the Read/Edit/Write half. `bash` is the target of a
// WRITE-SHAPED shell command — a redirection, a `tee`, a `sed -i`, a `mv`/`cp`
// destination. It is best effort BY CONSTRUCTION (a shell command is not a
// structured tool input and this does not run a shell), and what it buys is a
// negative signal: a page a session may have written through a shell is a page
// whose "did the session write it" answer cannot be trusted, and a downstream
// recall measurement excludes it rather than scoring it wrong.
//
// Nothing here touches the store or the filesystem. `src/scan.ts` (Claude) and
// `src/opencode-scan.ts` (opencode) aggregate what it returns per READ and hand
// the aggregate to the sink; `scripts/backfill-session-files.ts` does the same
// per FILE. See `SqliteStore.upsertSessionFile` for what "per read" means for
// the `n` column.

import { isAbsolute, resolve as resolvePath } from "node:path";
import { agentIdFromPath, type ParseContext } from "./parse";

/** What a session did to a path. See the header for why `bash` exists. */
export type SessionFileOp = "read" | "write" | "bash";

/** One (session, path, op) touch, before aggregation. */
export interface SessionFileTouch {
  sessionId: string;
  /** `claude` or `opencode` — the same vocabulary `messages.provider` uses. */
  provider: string;
  host: string;
  /** The subagent that did it, or null for the main loop. */
  agentId: string | null;
  path: string;
  op: SessionFileOp;
  /** ISO timestamp of the entry that carried the tool call. */
  timestamp: string;
}

/** One (session, Jira key) reference, before aggregation. */
export interface SessionJiraTouch {
  sessionId: string;
  key: string;
}

/**
 * The issue-key prefixes a `[A-Z][A-Z0-9]+-[0-9]+` token has to carry to count.
 *
 * A PINNED LIST, not a general shape, and that is the whole design. The generic
 * pattern matches `UTF-8`, `SHA-1`, `GPT-4`, `PR-3`, `HTTP-2` and every
 * uppercase constant a transcript quotes; over the corpus that is thousands of
 * false rows against the handful of real ones, and a table whose rows are mostly
 * noise is worse than no table. These three are the prefixes huginn's
 * `jira-issues` collection holds, which is the set this join has anything to say
 * about.
 *
 * Exported so the test asserts the constant rather than restating it, and so a
 * fourth project is one edit in one place.
 */
export const JIRA_KEY_PREFIXES = ["MEADOW", "TESTLOOP", "SMOKE"] as const;

/**
 * `PREFIX-123`, bounded by a non-alphanumeric character on BOTH sides and
 * matched case-INSENSITIVELY.
 *
 * Three shapes the first cut got wrong, each measured against the corpus.
 * `xMEADOW-2` matched, because the old prefix class `[^A-Z0-9-]` admits a
 * lowercase letter. `MEADOW-5a` matched as `MEADOW-5`, because the trailing
 * guard was `(?![0-9])` and a letter is not a digit. And `meadow-8045` — the
 * kode-wiki's own tag spelling, which a session pastes verbatim — matched
 * nothing at all.
 *
 * A `-` on either side is deliberately still a boundary: `MEADOW-8045-fix` is
 * a branch name and the key inside it is the point (see `jiraKeysFromEntry`).
 * Every match is STORED uppercase, so one issue is one key whatever a session
 * typed.
 */
const JIRA_KEY_RE = new RegExp(
  `(?<![A-Za-z0-9])((?:${JIRA_KEY_PREFIXES.join("|")})-[0-9]+)(?![A-Za-z0-9])`,
  "gi",
);

/**
 * Longest text scanned for Jira keys, in characters.
 *
 * The same defence `MAX_MARKER_TEXT_LEN` makes in `pipeline-markers.ts`: a tool
 * result or a pasted file can be megabytes, and a global regex over every one of
 * them on every tick is a cost with no upside — a key that only ever appears
 * past 64 KB of one blob is not what this join is for.
 */
const JIRA_SCAN_MAX = 64 * 1024;

/** How deep `jiraKeysFromEntry` walks a tool input. See `scanDeep` there. */
const JIRA_INPUT_MAX_DEPTH = 8;

/** Every Jira key in `text`, deduped, in first-seen order. */
export function jiraKeysInText(text: string): string[] {
  if (!text) return [];
  const slice = text.length > JIRA_SCAN_MAX ? text.slice(0, JIRA_SCAN_MAX) : text;
  const out: string[] = [];
  const seen = new Set<string>();
  JIRA_KEY_RE.lastIndex = 0;
  for (const m of slice.matchAll(JIRA_KEY_RE)) {
    const key = m[1]!.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

// ------------------------------------------------------------ the bash targets

/**
 * Longest command scanned for write targets, in characters.
 *
 * A heredoc carrying a whole file is one `input.command`, and the redirection
 * that names the target is in its FIRST line — everything past a few KB is
 * payload. Scanning it all would put the body of every written file through the
 * tokenizer on every tick.
 */
const BASH_SCAN_MAX = 8 * 1024;

/** One token, with what the tokenizer decided it IS. */
interface Tok {
  text: string;
  /**
   * `redirect` is a redirection OPERATOR the tokenizer itself produced (`>`,
   * `>>`, `>|`, `2>`, `&>`); `sep` is `|`/`;`/`&`/`<`/`<<`; everything else is
   * a `word`.
   *
   * THE KIND IS WHY THIS IS A STRUCT and not a string array. The first cut asked
   * `t.endsWith(">")`, which is true of any WORD ending in `>` too — a quoted
   * `grep "^>" README.md`, an escaped `\>`, a prose arrow — and filed the next
   * word as a written file. Measured on the corpus as rows for `…/med`,
   * `…/cmd`, `…/list` and `…/=`, plus `README.md` recorded as written by a
   * `grep`. A token's kind cannot be recovered from its text; it has to be
   * carried.
   */
  kind: "word" | "redirect" | "sep";
}

/** Characters that end a heredoc delimiter word. */
const HEREDOC_DELIM_END = /[\s;|&<>()]/;

/**
 * Consume the bodies of the heredocs opened on the line that ends at
 * `command[nl]`, and return the index of the last character consumed.
 *
 * A HEREDOC BODY IS PAYLOAD, NOT COMMAND TEXT, and leaving it in the token
 * stream costs twice: its own `>` files a row for whatever word follows it
 * (`don't run: echo boom > OOPS.md` inside a written page is a row claiming the
 * session wrote OOPS.md), and an apostrophe in ordinary prose opens a quote the
 * tokenizer never closes, which swallows every redirection after it. The 8 KB
 * scan bound hides neither: it only helps when the payload is bigger than the
 * bound, and the median written page is not.
 *
 * An unterminated heredoc consumes the rest of the command, which is the same
 * answer a shell gives it.
 */
function skipHeredocBodies(
  command: string,
  nl: number,
  heredocs: Array<{ delim: string; strip: boolean }>,
): number {
  let i = nl + 1;
  for (const { delim, strip } of heredocs) {
    for (;;) {
      if (i >= command.length) {
        heredocs.length = 0;
        return command.length;
      }
      let end = command.indexOf("\n", i);
      const last = end === -1;
      if (last) end = command.length;
      let line = command.slice(i, end).replace(/\r$/, "");
      if (strip) line = line.replace(/^\t+/, "");
      i = last ? command.length : end + 1;
      if (line === delim) break;
      if (last) {
        heredocs.length = 0;
        return command.length;
      }
    }
  }
  heredocs.length = 0;
  // `i` sits on the first character AFTER the terminator line; the caller's
  // loop increments, so hand back the character before it.
  return i - 1;
}

/**
 * Split a shell command into tokens, keeping redirection operators and the
 * command separators as tokens OF THEIR OWN KIND, unwrapping one level of
 * quoting, and skipping heredoc bodies.
 *
 * NOT A SHELL, and the gap is the point: no expansion, no substitution, no
 * operator precedence. A `$VAR` or a `$(…)` survives as literal text and is
 * dropped downstream (see `bashWriteTargets`), because a path this cannot resolve
 * is worse than no path — it would file a row under a literal `$TMP/out.txt`
 * that matches nothing and looks like a real answer.
 */
function tokenize(command: string): Tok[] {
  const out: Tok[] = [];
  let cur = "";
  let has = false;
  let quote: '"' | "'" | null = null;
  /** Delimiters whose bodies begin at the next newline, in the order opened. */
  const heredocs: Array<{ delim: string; strip: boolean }> = [];
  const push = () => {
    if (has) out.push({ text: cur, kind: "word" });
    cur = "";
    has = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else {
        cur += c;
        has = true;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      has = true;
      continue;
    }
    if (c === "\\" && i + 1 < command.length) {
      cur += command[++i]!;
      has = true;
      continue;
    }
    if (c === "\n" && heredocs.length) {
      push();
      i = skipHeredocBodies(command, i, heredocs);
      continue;
    }
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      push();
      continue;
    }
    // `>` and `>>` are separators AND tokens: `foo>bar` and `foo > bar` are the
    // same redirection, and only splitting on whitespace would miss the first.
    // `2>` / `&>` keep their fd prefix attached to the token before them, which
    // is what lets `bashWriteTargets` tell a file redirect from `2>&1`. `>|` is
    // the noclobber override and writes a file like every other one here.
    if (c === ">") {
      const doubled = command[i + 1] === ">";
      const clobber = !doubled && command[i + 1] === "|";
      if (doubled || clobber) i++;
      // A bare fd digit immediately before the `>` belongs to the redirection.
      const fd = /^[0-9&]$/.test(cur) && cur.length === 1 ? cur : "";
      if (fd) {
        cur = "";
        has = false;
      } else push();
      out.push({ text: `${fd}${doubled ? ">>" : clobber ? ">|" : ">"}`, kind: "redirect" });
      continue;
    }
    if (c === "<") {
      push();
      // `<<WORD` opens a heredoc; `<<<` is a here-STRING and opens nothing.
      if (command[i + 1] === "<" && command[i + 2] !== "<") {
        let j = i + 2;
        let strip = false;
        if (command[j] === "-") {
          strip = true;
          j++;
        }
        while (command[j] === " " || command[j] === "\t") j++;
        let delim = "";
        let q: string | null = null;
        for (; j < command.length; j++) {
          const d = command[j]!;
          if (q) {
            if (d === q) q = null;
            else delim += d;
            continue;
          }
          if (d === '"' || d === "'") {
            q = d;
            continue;
          }
          if (d === "\\" && j + 1 < command.length) {
            delim += command[++j]!;
            continue;
          }
          if (HEREDOC_DELIM_END.test(d)) break;
          delim += d;
        }
        i = j - 1;
        if (delim) heredocs.push({ delim, strip });
        out.push({ text: "<<", kind: "sep" });
        continue;
      }
      out.push({ text: "<", kind: "sep" });
      continue;
    }
    if (c === "|" || c === ";" || c === "&") {
      push();
      out.push({ text: c, kind: "sep" });
      continue;
    }
    cur += c;
    has = true;
  }
  push();
  return out;
}

/**
 * Shell and regex punctuation no path in this corpus carries, and every one of
 * them was MEASURED as a false positive rather than guessed: a full replay of
 * the 31,886-file corpus produced `/g,`, `/g)` and `/g)]` as "written files",
 * which are fragments of a `sed` script the tokenizer walked off the end of.
 * `<`, `>` and `=` joined them in fix round 1 and LEFT AGAIN in round 2: none
 * of the three is shell syntax in a path POSITION, and `=` in particular is an
 * ordinary filename character — `echo x > report=2026.md` dropped a real file
 * and said nothing. What those three actually needed is the rule below: a token
 * with no letter or digit anywhere in it is punctuation the tokenizer walked
 * into, whatever the character happens to be.
 */
const TARGET_PUNCTUATION = /[()[\]{},;|]/;

/** A token that cannot be a literal path this process may resolve. */
function unusableTarget(tok: string): boolean {
  return (
    !tok ||
    tok.startsWith("-") ||
    tok.startsWith("&") ||
    // `~` IS NEITHER EXPANDED NOR RESOLVED. Left alone it produced 115 corpus
    // rows spelled `<cwd>/~/source/…/log.md`, a path that exists nowhere;
    // expanding it would guess at whose home directory the command ran in.
    tok.startsWith("~") ||
    // Unexpanded shell syntax — see `tokenize`.
    tok.includes("$") ||
    tok.includes("`") ||
    tok.includes("*") ||
    tok.includes("?") ||
    TARGET_PUNCTUATION.test(tok) ||
    // A token with NO letter and NO digit anywhere in it is punctuation the
    // tokenizer walked into, never a filename: `=`, `›`, `+`, `<`, `>` and `==`
    // all appeared as targets on the corpus replay. Unicode-aware on purpose —
    // `\p{L}` keeps a non-Latin filename, which `[A-Za-z0-9]` would have
    // refused, and it is the whole of the rule that `<`/`>`/`=` needed.
    !/[\p{L}\p{N}]/u.test(tok) ||
    // A DIRECTORY is not a page. `mv /tmp/a /` and `> /` both produced a row
    // for the root directory on the corpus replay (36 of them), which claims a
    // session wrote a path it only wrote INSIDE of.
    tok === "/" ||
    tok === "." ||
    tok === ".." ||
    tok.endsWith("/") ||
    // /dev/null and friends are not files anybody wants a row for.
    tok.startsWith("/dev/")
  );
}

/**
 * A `sed` argument that is a SCRIPT rather than a file — `s/a/b/`, `s#a#b#g`,
 * `y/abc/xyz/`.
 *
 * `sed -i` with no file operand at all is the shape that needed this: the last
 * argument is then the script, and the rule "the file is the last argument"
 * files it as a written path. Measured on the corpus replay, that is where
 * `…/mimir/##` came from — `sed -i "" "s/- /## /"` inside a pipeline.
 *
 * The delimiter set is the ones people actually type, NOT "any non-alphanumeric
 * character": `-` is a legal delimiter and also the second character of a real
 * file called `s-notes.md`, and refusing that file to catch a script nobody
 * writes is the wrong side of the trade.
 */
const SED_SCRIPT_RE = /^[a-z][/#|:@%!~^]/;

/** Flags that make a `mv`/`cp` destination a DIRECTORY whatever it is spelled like. */
const RECURSIVE_FLAG_RE = /^-[A-Za-z]*[rRa]/;

/**
 * A word that is a variable ASSIGNMENT rather than a command — the `FOO=1` of
 * `FOO=1 cd /other`. Anchored on a shell NAME (a letter or `_`, then letters,
 * digits and `_`) so an ordinary filename carrying an `=` is not one.
 */
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * A `cd` argument this may follow — an absolute directory with nothing in it
 * this process would have to expand.
 *
 * Deliberately NOT `unusableTarget`, which refuses a trailing slash because a
 * trailing slash means a directory. Here a directory is the whole point.
 */
function cdTarget(tok: string | undefined): string | null {
  if (!tok || !isAbsolute(tok)) return null;
  if (/[$`*?]/.test(tok) || TARGET_PUNCTUATION.test(tok)) return null;
  return tok.replace(/\/+$/, "") || "/";
}

/**
 * The paths a shell command looks like it WRITES, best effort.
 *
 * THE MARKER LIST, and it is a list rather than a rule because there is no rule:
 * a shell command writes wherever the program it runs decides to. These five
 * shapes are the ones that carry their destination in the argv where this can
 * see it, and they are pinned by `test/session-files.test.ts` so the set is a
 * decision somebody made rather than whatever the regexes happen to do today:
 *
 *   * `> path` / `>> path` / `>| path` — a redirection, and the one shape that
 *     is unambiguous. `2> path` and `&> path` count too (an fd prefix still
 *     writes a file); `2>&1` does not, because `&1` is a descriptor and not a
 *     path. The operator has to be one the TOKENIZER produced — see `Tok`.
 *   * `tee [-a] path…` — every non-flag argument.
 *   * `sed -i … path…` — EVERY file operand, not just the last one: `sed -i
 *     's/a/b/' one.md two.md` writes both, and taking `args.at(-1)` recorded
 *     only `two.md`.
 *   * `mv src dst` / `cp src dst` — the destination, and ONLY with exactly two
 *     operands and no recursive flag. Three operands means the last is a
 *     directory whatever it is spelled like, and so does `-r`.
 *   * `install`/`rsync` are deliberately NOT here: both routinely name a
 *     DIRECTORY destination, and a directory row would claim the session wrote
 *     a path it only wrote inside of.
 *
 * FALSE NEGATIVES ARE THE DESIGNED FAILURE. A python script that opens a file
 * for writing yields nothing here and never will. That is survivable because of
 * what the `bash` op is FOR: a page with a bash row is excluded from a recall
 * measurement, so a miss costs one page's worth of precision in that measurement
 * and a false positive costs an excluded page. Neither is free; the miss is the
 * cheaper one, and it is the direction this leans.
 *
 * THE CWD IS THE COMMAND'S, NOT THE ENTRY'S, once the command has `cd`-ed.
 * Measured: 101 of 294 redirect targets on the corpus sit in a command with a
 * `cd` in an earlier segment, and hand-checking those filed them under the
 * wrong worktree. An absolute target is unaffected either way; a RELATIVE one
 * is resolved against `here`, and refused outright once `here` is `lost`.
 *
 * THE WHOLE STATE SPACE, enumerated rather than sampled, because round 1 got
 * five of these wrong in the same direction — resolving against a directory the
 * command had left, which produces a path some OTHER session really wrote:
 *
 *   | shape                        | here      | why                            |
 *   |------------------------------|-----------|--------------------------------|
 *   | `cd /abs`                     | `/abs`    | the one form this can follow   |
 *   | `cd rel`                      | lost      | relative to what it left       |
 *   | `cd` (bare)                   | lost      | `$HOME`, which is not ours     |
 *   | `cd -`                        | lost      | the previous dir, unknown here |
 *   | `cd $VAR` / `cd ~`            | lost      | unexpanded; never guessed      |
 *   | `pushd` / `popd`              | lost      | a stack this does not model    |
 *   | `( … )` subshell              | lost      | the cd inside it is invisible  |
 *   | `{ …; }` brace group          | lost      | same, and it does NOT revert   |
 *   | `FOO=1 cd /abs`               | lost      | an assignment prefix hides it  |
 *   | `cd /abs > log`               | `/abs`,   | but the redirect is opened in  |
 *   |                               |  after    |  the PRE-cd cwd — see below    |
 *   | `… || cd /abs`                | lost      | the branch may not have run    |
 *   | `… && cd /abs`                | `/abs`    | it ran if anything after did   |
 *
 * THE CD IS APPLIED AT THE END OF ITS OWN SIMPLE COMMAND, which is what the
 * `cd /abs > log` row is about: a shell performs a command's redirections
 * BEFORE it runs the command, so `log` is created in the directory the shell is
 * standing in when it reads the line. Applying the move eagerly filed it under
 * `/abs`.
 *
 * `(`, `{`, `pushd` and `popd` REFUSE rather than model. A subshell restores
 * the cwd on exit and a brace group does not, `pushd`/`popd` is a stack, and
 * each of them is one more thing to get wrong in a module whose designed
 * failure is the false NEGATIVE. The cost is that everything after such a
 * construct loses its relative targets until an absolute `cd` restores a known
 * base — measured on the corpus as 30 rows (full replay with and without the
 * refusal). Shapes this table does NOT cover, all of which still resolve a
 * relative target against a cwd the shell never used: `cd /x & …` and
 * `cd /x | …` (a backgrounded or piped `cd` runs in a subshell), a `cd` after
 * `do`/`then` inside a loop or `if`, and `command`/`builtin`/`eval`/`sudo`/
 * `nohup`/`time` in front of `cd`. About 30 rows on the corpus; a follow-up.
 *
 * `cwd` is the entry's own, the base before any `cd`. Absent (an entry with no
 * `cwd`), a relative target is stored AS WRITTEN — an honest half-answer that a
 * prefix query simply will not match, rather than a path resolved against this
 * process's working directory, which is the 2026-07-07 shape.
 */
export function bashWriteTargets(command: string, cwd?: string | null): string[] {
  if (!command) return [];
  const toks = tokenize(command.length > BASH_SCAN_MAX ? command.slice(0, BASH_SCAN_MAX) : command);
  const out: string[] = [];
  const seen = new Set<string>();
  /** The directory a relative target resolves against; null = none known. */
  let here: string | null = cwd || null;
  /** A `cd` this could not follow: the cwd from there on is nobody's guess. */
  let lost = false;
  /**
   * A cwd change the CURRENT simple command has decided but not yet made — see
   * the docblock's `cd /abs > log` row. Applied when the command ends at the
   * next `|`/`;`/`&`; nothing reads `here` after the last token, so the end of
   * the line needs no apply.
   */
  let pending: { here: string | null; lost: boolean } | null = null;
  const applyPending = (): void => {
    if (!pending) return;
    if (pending.lost) lost = true;
    else {
      here = pending.here;
      lost = false;
    }
    pending = null;
  };
  const add = (tok: string | undefined): void => {
    if (!tok || unusableTarget(tok)) return;
    let path = tok;
    if (!isAbsolute(tok)) {
      if (lost) return;
      if (here) path = resolvePath(here, tok);
    }
    if (seen.has(path)) return;
    seen.add(path);
    out.push(path);
  };
  /** The token at `i` when it is a WORD — a redirect's target can be nothing else. */
  const wordAt = (i: number): string | undefined =>
    toks[i]?.kind === "word" ? toks[i]!.text : undefined;

  // Where the current simple command starts, so `tee`/`sed`/`mv` are recognised
  // as the COMMAND and not as an argument of something else (`echo tee x`).
  let cmdStart = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.kind === "redirect") {
      add(wordAt(i + 1));
      continue;
    }
    if (t.kind === "sep") {
      // `<` and `<<` end the argument run without starting a new command.
      if (t.text === "|" || t.text === ";" || t.text === "&") {
        applyPending();
        cmdStart = i + 1;
      }
      continue;
    }
    if (i !== cmdStart) continue;
    // An ASSIGNMENT PREFIX hides the command word behind it (`FOO=1 cd /x`).
    // Skipped to FIND the command word, never to run it: a `cd` behind one is
    // refused rather than followed (see the docblock's table).
    let c = i;
    while (c < toks.length && toks[c]!.kind === "word" && ASSIGNMENT_RE.test(toks[c]!.text)) c++;
    const envPrefixed = c > i;
    const cmdWord = toks[c]?.kind === "word" ? toks[c]!.text : "";
    // The command word itself. `/usr/bin/tee` and `tee` are the same program.
    const name = cmdWord.slice(cmdWord.lastIndexOf("/") + 1);
    // The rest of this simple command, up to the next non-word token.
    let end = c + 1;
    while (end < toks.length && toks[end]!.kind === "word") end++;
    const args = toks.slice(c + 1, end).map((a) => a.text);
    const positional = args.filter((a) => !a.startsWith("-"));
    if (cmdWord.startsWith("(") || cmdWord.startsWith("{") || name === "pushd" || name === "popd") {
      // A cwd change this does not model. Refuse from here on.
      pending = { here: null, lost: true };
    } else if (name === "cd") {
      // `a || cd /x` — `||` is two `|` separators to the tokenizer, and the
      // branch after one may never have run at all.
      const afterOr =
        cmdStart >= 2 &&
        toks[cmdStart - 1]?.kind === "sep" &&
        toks[cmdStart - 1]!.text === "|" &&
        toks[cmdStart - 2]?.kind === "sep" &&
        toks[cmdStart - 2]!.text === "|";
      const dir =
        envPrefixed || afterOr ? null : positional.length === 1 ? cdTarget(positional[0]) : null;
      pending = dir ? { here: dir, lost: false } : { here: null, lost: true };
    } else if (name === "tee") {
      for (const a of args) add(a);
    } else if (name === "sed" && args.some((a) => a === "-i" || a.startsWith("-i"))) {
      // The operands, with the script removed however it was passed. A `-e`
      // script and a `s/…/…/`-shaped one are both recognised; when NEITHER is
      // found the first operand is the script by position, which is what
      // `sed -i "$SCRIPT" page.md` looks like.
      let scripted = args.includes("-e") || args.includes("-f");
      const operands: string[] = [];
      for (const a of positional) {
        if (!a) continue;
        if (SED_SCRIPT_RE.test(a)) {
          scripted = true;
          continue;
        }
        operands.push(a);
      }
      for (const a of scripted ? operands : operands.slice(1)) add(a);
    } else if (name === "mv" || name === "cp") {
      // A `-t DIR` form names the destination as a flag argument and every
      // positional is a SOURCE; the last positional would then be a source file
      // reported as written. Skip the whole command rather than guess.
      if (args.includes("-t")) continue;
      if (args.some((a) => RECURSIVE_FLAG_RE.test(a))) continue;
      if (positional.length !== 2) continue;
      add(positional[1]);
    }
  }
  return out;
}

// ----------------------------------------------------------- the Claude extractor

/**
 * Tool names this reads a path out of — the op each one means, and the INPUT KEY
 * that carries the path.
 *
 * THE KEY IS PER TOOL because `NotebookEdit`'s is not `file_path`: it is
 * `notebook_path`, so the entry shipped in the first cut read `undefined` and
 * the tool contributed nothing at all. A shared key spelling is the kind of
 * assumption that fails silently — the row is simply absent, and an absent row
 * reads as "no session wrote this notebook".
 */
const CLAUDE_TOOL_OPS: Record<string, { op: SessionFileOp; key: string }> = {
  Read: { op: "read", key: "file_path" },
  Edit: { op: "write", key: "file_path" },
  Write: { op: "write", key: "file_path" },
  MultiEdit: { op: "write", key: "file_path" },
  NotebookEdit: { op: "write", key: "notebook_path" },
};

/**
 * Every file touch one transcript entry carries.
 *
 * THE ENTRY GATE IS `toolPathsFromEntry`'s FIRST HALF ONLY. Both require
 * `type === 'assistant'` AND `message.role === 'assistant'` — a tool call is
 * something the model did, and a future harness-authored line embedding
 * `tool_use` blocks must not enter either corpus. What this does NOT inherit is
 * the `isSidechain || isMeta` drop: a subagent's file writes are the single most
 * valuable thing this table holds (see the module header), so they are kept and
 * labelled. `isMeta` entries are dropped, because those are harness-injected and
 * carry no tool calls anyway.
 *
 * `agentId` mirrors `rowFromEntry`'s rule exactly — the line's own `agentId`
 * where it has one (inline sidechains), else the `subagents/agent-<id>.jsonl`
 * path — so a touch and the usage row it cost are attributed to the same agent.
 */
export function sessionFilesFromEntry(
  entry: unknown,
  ctx: ParseContext,
  opts: { provider?: string } = {},
): SessionFileTouch[] {
  const obj = entry as any;
  if (obj?.type !== "assistant" || obj?.message?.role !== "assistant") return [];
  if (obj.isMeta) return [];
  const sessionId = typeof obj.sessionId === "string" ? obj.sessionId : "";
  if (!sessionId) return [];
  const content = obj.message.content;
  if (!Array.isArray(content)) return [];

  const timestamp = typeof obj.timestamp === "string" ? obj.timestamp : "";
  if (!timestamp) return [];
  const cwd = typeof obj.cwd === "string" && obj.cwd ? obj.cwd : null;
  const agentId: string | null =
    typeof obj.agentId === "string" && obj.agentId
      ? obj.agentId
      : agentIdFromPath(ctx.sourceFile);
  const base = {
    sessionId,
    provider: opts.provider ?? "claude",
    host: ctx.host ?? "",
    agentId,
    timestamp,
  };

  const out: SessionFileTouch[] = [];
  for (const block of content) {
    if (block?.type !== "tool_use") continue;
    const input = block.input;
    if (!input || typeof input !== "object") continue;
    const spec = CLAUDE_TOOL_OPS[block.name as string];
    if (spec) {
      const raw = input[spec.key];
      if (typeof raw === "string" && raw.trim()) {
        // RESOLVED AGAINST THE ENTRY'S CWD, exactly like a bash target. A
        // relative `file_path` stored as written matches no `?path=` query and
        // no `?root=` range, so it is a row that cannot answer the question the
        // table exists for. Without a cwd it is kept as written, which is the
        // same honest half-answer `bashWriteTargets` gives.
        const trimmed = raw.trim();
        const path = cwd && !isAbsolute(trimmed) ? resolvePath(cwd, trimmed) : trimmed;
        out.push({ ...base, path, op: spec.op });
      }
      continue;
    }
    if (block.name === "Bash" && typeof input.command === "string") {
      for (const path of bashWriteTargets(input.command, cwd)) {
        out.push({ ...base, path, op: "bash" });
      }
    }
  }
  return out;
}

/**
 * Every Jira key one transcript entry mentions.
 *
 * DELIBERATELY NOT READ FROM `message_text`, which is where the keys would have
 * been cheapest to find. That table starts on 2026-03-18 and covers a quarter of
 * the corpus; a Jira → sessions → cost join built on it would silently answer
 * "this issue cost nothing" for every session older than the search index, which
 * is the worst failure an accounting surface has. Extracting in the SAME replay
 * as the file touches costs one extra regex per entry and covers everything on
 * disk.
 *
 * THREE SOURCES, and the third is not decoration: a `git checkout -b
 * MEADOW-8045-fix` in a Bash block is often the ONLY mention of the issue in a
 * session that was handed its ticket in a paste the transcript truncated.
 *
 *   * user turns — `message.content` text blocks, and the bare-string form.
 *   * assistant prose — the same, from the model's own reply.
 *   * tool inputs — every string value of a `tool_use` block's `input`, which is
 *     where a branch name, a `gh` argument and a file path all live.
 *
 * Sidechains are KEPT here too, and for the same reason as above: a subagent
 * dispatched with the ticket in its brief is working on that ticket.
 */
export function jiraKeysFromEntry(entry: unknown): SessionJiraTouch[] {
  const obj = entry as any;
  const sessionId = typeof obj?.sessionId === "string" ? obj.sessionId : "";
  if (!sessionId) return [];
  const message = obj.message;
  if (!message || typeof message !== "object") return [];
  const role = message.role;
  if (role !== "user" && role !== "assistant") return [];

  const keys = new Set<string>();
  const scan = (text: unknown): void => {
    if (typeof text !== "string" || !text) return;
    for (const k of jiraKeysInText(text)) keys.add(k);
  };
  /**
   * Every string a tool input holds, however deep.
   *
   * `Object.values(input)` reached only the TOP level, so a key inside a
   * subagent brief (`{ prompt: { brief: "…MEADOW-8045…" } }`) or a file list
   * was invisible — and a dispatched brief is exactly where a campaign's ticket
   * is written down. Depth-bounded rather than unbounded: a tool input is a
   * JSON document from a source this does not own, and a cycle or a 2,000-deep
   * nesting must not be able to hang a tick.
   */
  const scanDeep = (v: unknown, depth: number): void => {
    if (typeof v === "string") return scan(v);
    if (depth >= JIRA_INPUT_MAX_DEPTH || !v || typeof v !== "object") return;
    if (Array.isArray(v)) {
      for (const x of v) scanDeep(x, depth + 1);
      return;
    }
    for (const x of Object.values(v as Record<string, unknown>)) scanDeep(x, depth + 1);
  };

  const content = message.content;
  if (typeof content === "string") scan(content);
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (block?.type === "text") scan(block.text);
      else if (block?.type === "tool_use" && block.input && typeof block.input === "object") {
        scanDeep(block.input, 0);
      }
    }
  }
  return [...keys].map((key) => ({ sessionId, key }));
}

// --------------------------------------------------------------- aggregation

/** One row of `session_files`, as the sink takes it. See `SessionFileAggregate`. */
export interface SessionFileRow {
  sessionId: string;
  provider: string;
  host: string;
  agentId: string | null;
  path: string;
  op: SessionFileOp;
  firstTs: string;
  lastTs: string;
  n: number;
}

/** One row of `session_jira`. */
export interface SessionJiraRow {
  sessionId: string;
  key: string;
  refs: number;
}

/**
 * Folds the touches of ONE read — one incremental scan of one file, one whole
 * file, or one opencode pass — into the rows the sink writes.
 *
 * PER READ, and that is the unit the `n` column's semantics are defined in: the
 * store's conflict rule takes the LARGER of the stored and the offered count
 * rather than summing them, so re-offering a whole file writes the same number
 * twice instead of doubling it. See `SqliteStore.upsertSessionFile`.
 */
export class SessionFileAggregate {
  private readonly files = new Map<string, SessionFileRow>();
  private readonly jira = new Map<string, SessionJiraRow>();

  addFile(t: SessionFileTouch): void {
    const key = `${t.sessionId}\u0000${t.path}\u0000${t.op}`;
    const prev = this.files.get(key);
    if (!prev) {
      this.files.set(key, {
        sessionId: t.sessionId,
        provider: t.provider,
        host: t.host,
        agentId: t.agentId,
        path: t.path,
        op: t.op,
        firstTs: t.timestamp,
        lastTs: t.timestamp,
        n: 1,
      });
      return;
    }
    if (t.timestamp < prev.firstTs) prev.firstTs = t.timestamp;
    if (t.timestamp > prev.lastTs) prev.lastTs = t.timestamp;
    prev.n++;
    // First non-null wins, matching the store's own COALESCE: within one read
    // the main loop and a subagent can touch the same path, and the subagent is
    // the attribution worth keeping (see the module header).
    if (!prev.agentId && t.agentId) prev.agentId = t.agentId;
  }

  addJira(t: SessionJiraTouch): void {
    const key = `${t.sessionId}\u0000${t.key}`;
    const prev = this.jira.get(key);
    if (prev) prev.refs++;
    else this.jira.set(key, { sessionId: t.sessionId, key: t.key, refs: 1 });
  }

  fileRows(): SessionFileRow[] {
    return [...this.files.values()];
  }

  jiraRows(): SessionJiraRow[] {
    return [...this.jira.values()];
  }

  get size(): number {
    return this.files.size + this.jira.size;
  }
}
