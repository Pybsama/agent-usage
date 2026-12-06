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
// destination, or a literal `open(…, "w")` in a `python3 - <<EOF` heredoc. It
// is best effort BY CONSTRUCTION (a shell command is not a structured tool
// input and this does not run a shell), and what it buys is a negative signal:
// a page a session may have written through a shell is a page whose "did the
// session write it" answer cannot be trusted, and a downstream recall
// measurement excludes it rather than scoring it wrong.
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
 * The issue-key prefixes a `[A-Z][A-Z0-9_]+-[0-9]+` token has to carry to count.
 *
 * A PINNED LIST, not a general shape, and that is the whole design. The generic
 * pattern matches `UTF-8`, `SHA-1`, `GPT-4`, `PR-3`, `HTTP-2` and every
 * uppercase constant a transcript quotes; over the corpus that is thousands of
 * false rows against the handful of real ones, and a table whose rows are mostly
 * noise is worse than no table. These three are the prefixes huginn's
 * `jira-issues` collection holds, which is the set this join has anything to say
 * about.
 *
 * Exported so the test asserts the constant rather than restating it. This is
 * the DEFAULT: config's `jiraKeyPrefixes` replaces it through
 * `setJiraKeyPrefixes`, so the live list lives in the config, not in the code.
 */
export const JIRA_KEY_PREFIXES = ["MEADOW", "TESTLOOP", "SMOKE"] as const;

let jiraKeyPrefixes: readonly string[] = JIRA_KEY_PREFIXES;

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
 *
 * `_` counts as a separator on both sides, deliberately: file names carry keys
 * (`PR_REVIEW_PROJ-7580_v2.md`). Measured 2026-12-06 with the real extractor
 * over the laptop's transcripts, that decides one real session's key — small,
 * but against zero false matches found. The cost: a prefix also matches
 * after another key's underscore (`AB_CD-1` yields `CD-1` under a `CD` prefix).
 */
function jiraKeyRe(prefixes: readonly string[]): RegExp {
  return new RegExp(`(?<![A-Za-z0-9])((?:${prefixes.join("|")})-[0-9]+)(?![A-Za-z0-9])`, "gi");
}
let JIRA_KEY_RE = jiraKeyRe(jiraKeyPrefixes);

/** The prefixes in force: config's `jiraKeyPrefixes` when one was loaded, else the default. */
export function jiraKeyPrefixesInUse(): readonly string[] {
  return jiraKeyPrefixes;
}

/**
 * Replace the prefix list for this process. `loadConfig` calls it, so every
 * entry point that reads a config (main and the scripts) scans with the same
 * list. Empty is refused: an empty alternation would match a bare `-123`.
 */
export function setJiraKeyPrefixes(prefixes: readonly string[]): void {
  if (!prefixes.length) throw new Error("setJiraKeyPrefixes: the list must not be empty");
  jiraKeyPrefixes = [...prefixes];
  JIRA_KEY_RE = jiraKeyRe(jiraKeyPrefixes);
}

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

/**
 * The line the harness writes at the top of a loaded skill's body.
 *
 * A skill body names the tickets its EXAMPLES use (create-pr's `MEADOW-1234`
 * placeholder, a real `MEADOW-7553`), so counting it billed every session that
 * loaded the skill to those keys: 662 (session, key) pairs came from nothing
 * else on the 2026-09-29 replay.
 */
const SKILL_BODY_MARKER = "Base directory for this skill:";

/**
 * opencode's skill-expansion footer: the skill file's body, then this, then
 * whatever the user typed. The full sentence is matched because it IS the
 * structural marker. Shared with `opencodeTypedTurn`, so the Jira scan and the
 * drill-down's typed tail cut at the same place.
 *
 * GLOBAL, because the match that matters is the LAST one: a prompt quoting a
 * skill file carries the quoted footer too. Read only through `matchAll`,
 * which iterates a clone and leaves no `lastIndex` on this shared object.
 */
export const SKILL_FOOTER_RE =
  /\nBase directory for this skill: (\S+)\nRelative paths in this skill \(e\.g\., scripts\/, references\/\) are relative to this base directory\.\n?/g;

/**
 * The text of an opencode USER text part that the user typed: everything after
 * the LAST skill footer, or the whole text when there is none.
 *
 * A `/skill args` call arrives as one part (template, footer, arguments). The
 * arguments can name a real ticket (`/create-pr MEADOW-8045`), so the part is
 * cut, not skipped.
 */
export function textAfterSkillFooter(text: string): string {
  let end = -1;
  for (const m of text.matchAll(SKILL_FOOTER_RE)) end = m.index + m[0].length;
  return end < 0 ? text : text.slice(end);
}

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
   * `>>`, `>|`, `2>`, `&>`); `sep` is `|`/`;`/`&`/`\n`/`<`/`<<`; everything
   * else is a `word`.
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
  /**
   * A word whose first character is an UNQUOTED, unescaped `~`, the one
   * spelling a shell expands. The tokenizer unwraps quotes, so `"~/x"` and
   * `~/x` have the same `text`; only this flag tells them apart.
   */
  tilde?: boolean;
  /** On a `<<` token: the heredoc it opened. */
  heredoc?: Heredoc;
  /** On a `<`/`<<` token: the descriptor it feeds when not stdin (`3<<EOF`). */
  fd?: string;
  /** Unclosed `(`, `$(` and backticks around the token. */
  depth: number;
  /** A word with any quoted or escaped character: `"{"` is not a reserved word. */
  lit?: true;
  /** A word that begins with an unquoted `(`: the depth outside that subshell. */
  open?: number;
  /**
   * Each `$` in `text` a shell would EXPAND — unquoted or inside double quotes,
   * never inside single quotes or escaped — and whether it was double-quoted.
   * `text` cannot tell `"$P"` from `'$P'` or `"\$P"`; only this can. Read by
   * `expandWord`, for `python3 -` operands only.
   */
  dollars?: Array<{ at: number; quoted: boolean }>;
  /**
   * Offsets in `text` where a quote opened, a double quote closed, or an
   * unquoted escaped character began. A shell name ends there (`"$P"_bak`
   * reads `$P`), and `text` has lost the quotes that say so. (A name cannot
   * start inside single quotes, and an escape inside double quotes is never a
   * name character.)
   */
  bounds?: number[];
  /** An unquoted glob, brace or backtick character: the word may split or vanish. */
  split?: true;
  /**
   * Produced inside a double-quoted `"$(…)"`. To a shell that whole substitution
   * is ONE argument of the command around it, so its words and separators are
   * not the outer command's; only its redirections and heredocs count.
   */
  sub?: true;
}

/** A heredoc the tokenizer opened, and where its body sits. */
interface Heredoc {
  delim: string;
  strip: boolean;
  /** The delimiter was quoted or escaped, so the shell passes the body through verbatim. */
  quoted: boolean;
  /** Offset of the body's first character in the command; -1 until reached. */
  body: number;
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
  heredocs: Heredoc[],
): number {
  let i = nl + 1;
  for (const h of heredocs) {
    const { delim, strip } = h;
    h.body = i;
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
 * NOT A SHELL, and the gap is the point: no expansion (a leading `~` and each
 * expandable `$` are only flagged, see `Tok.tilde` and `Tok.dollars`), no
 * substitution, no operator precedence. A `$VAR`
 * or a `$(…)` survives as literal text and is dropped downstream (see
 * `bashWriteTargets`), because a path this cannot resolve is worse than no
 * path — it would file a row under a literal `$TMP/out.txt` that matches
 * nothing and looks like a real answer.
 *
 * WHAT IT DOES MODEL, each because leaving it out filed rows under the wrong
 * directory on the corpus replay (fix round 1 of #215):
 *
 *   * A newline ends a simple command like `;` does (a `\n` sep), unless the
 *     line ends in `|`, `&` or `;`. `\`-newline joins two lines. Read as
 *     whitespace, a `cd` on line 2 was an argument of line 1, and every later
 *     relative target resolved against a directory the command had left.
 *   * Inside double quotes, `\` escapes `"`, `\`, `$` and `` ` `` (POSIX), and
 *     `$(` is shell again up to its `)`, so a `"$(cat <<'EOF' … EOF)"` body is
 *     skipped like any other. Before, `\"` ended the string and the prose
 *     after it was read as commands.
 *   * An unquoted `#` at the start of a word begins a comment. Its apostrophes
 *     would otherwise open a quote that swallows the next lines.
 *   * `Tok.depth` counts the unclosed `(`, `$(` and backticks around a token.
 */
function tokenize(command: string): Tok[] {
  const out: Tok[] = [];
  let cur = "";
  let has = false;
  let quote: '"' | "'" | null = null;
  /** The current word began with an unquoted `~`. See `Tok.tilde`. */
  let tilde = false;
  /** The current word has a quoted or escaped character. See `Tok.lit`. */
  let lit = false;
  /** The current word began with an unquoted `(`. See `Tok.open`. */
  let open: number | undefined;
  /** Unclosed unquoted `(` and `$(`. */
  let depth = 0;
  let backtick = false;
  /**
   * Each `$(` opened inside double quotes: its depth, and the word it
   * interrupted. Its `)` resumes that word, so the whole `"a$(…)b"` stays ONE
   * word of the command around it, as it is to a shell.
   */
  const quotedSubst: Array<{
    depth: number;
    cur: string;
    tilde: boolean;
    dollars: Tok["dollars"];
    bounds: Tok["bounds"];
    split: boolean;
  }> = [];
  /** The current word's expandable `$`s. See `Tok.dollars`. */
  let dollars: Tok["dollars"];
  /** The current word's quote and escape boundaries. See `Tok.bounds`. */
  let bounds: Tok["bounds"];
  /** The current word has an unquoted glob, brace or backtick. See `Tok.split`. */
  let split = false;
  /** Delimiters whose bodies begin at the next newline, in the order opened. */
  const heredocs: Heredoc[] = [];
  const level = (): number => depth + (backtick ? 1 : 0);
  const dollar = (quoted: boolean): void => {
    (dollars ??= []).push({ at: cur.length, quoted });
  };
  const bound = (): void => {
    (bounds ??= []).push(cur.length);
  };
  const push = () => {
    if (has) {
      const t: Tok = { text: cur, kind: "word", depth: level() };
      if (tilde) t.tilde = true;
      if (lit) t.lit = true;
      if (open !== undefined) t.open = open;
      if (quotedSubst.length) t.sub = true;
      if (dollars) t.dollars = dollars;
      if (bounds) t.bounds = bounds;
      if (split) t.split = true;
      out.push(t);
    }
    cur = "";
    has = false;
    tilde = false;
    lit = false;
    open = undefined;
    dollars = undefined;
    bounds = undefined;
    split = false;
  };
  const sep = (text: string, extra: Partial<Tok> = {}): void => {
    out.push({ text, kind: "sep", depth: level(), ...(quotedSubst.length ? { sub: true } : {}), ...extra });
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote === "'") {
      if (c === "'") quote = null;
      else {
        cur += c;
        has = true;
      }
      continue;
    }
    if (quote === '"') {
      if (c === '"') {
        quote = null;
        bound();
        continue;
      }
      if (c === "\\" && i + 1 < command.length) {
        const n = command[i + 1]!;
        if (n === "\n") {
          i++;
          continue;
        }
        if (n === '"' || n === "\\" || n === "$" || n === "`") {
          cur += n;
          i++;
          has = true;
          continue;
        }
      }
      if (c === "$") dollar(true);
      if (c === "$" && command[i + 1] === "(" && command[i + 2] !== "(") {
        i++;
        depth++;
        quotedSubst.push({ depth, cur: `${cur}$(`, tilde, dollars, bounds, split });
        cur = "";
        has = false;
        tilde = false;
        dollars = undefined;
        bounds = undefined;
        split = false;
        quote = null;
        continue;
      }
      cur += c;
      has = true;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      bound();
      has = true;
      lit = true;
      continue;
    }
    if (c === "\\" && i + 1 < command.length) {
      if (command[i + 1] === "\n") i++;
      else {
        bound();
        cur += command[++i]!;
        has = true;
        lit = true;
      }
      continue;
    }
    if (c === "#" && !has) {
      while (i + 1 < command.length && command[i + 1] !== "\n") i++;
      continue;
    }
    if (c === "\n") {
      push();
      const last = out.at(-1);
      if (last && !(last.kind === "sep" && /^[|&;\n]$/.test(last.text))) sep("\n");
      if (heredocs.length) i = skipHeredocBodies(command, i, heredocs);
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      push();
      continue;
    }
    if (c === "(" || c === ")" || c === "`") {
      if (c === ")" && quotedSubst.at(-1)?.depth === depth) {
        // The `)` of a `"$(…)"`: back inside the double quotes and the word.
        push();
        const outer = quotedSubst.pop()!;
        depth--;
        quote = '"';
        cur = outer.cur;
        tilde = outer.tilde;
        dollars = outer.dollars;
        bounds = outer.bounds;
        split = outer.split;
        lit = true;
      } else if (c === "(") {
        if (!has) open = level();
        depth++;
      } else if (c === ")") depth = Math.max(0, depth - 1);
      else {
        backtick = !backtick;
        split = true;
      }
      cur += c;
      has = true;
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
      out.push({
        text: `${fd}${doubled ? ">>" : clobber ? ">|" : ">"}`,
        kind: "redirect",
        depth: level(),
        ...(quotedSubst.length ? { sub: true as const } : {}),
      });
      continue;
    }
    if (c === "<") {
      // `3<<EOF` feeds descriptor 3, not stdin; the digit is the operator's.
      const fd = /^[0-9]$/.test(cur) ? cur : undefined;
      if (fd) {
        cur = "";
        has = false;
      } else push();
      const extra = fd ? { fd } : {};
      // `<<WORD` opens a heredoc. A `<<<` here-string leaves an empty word
      // (`<` ends one), so it opens nothing.
      if (command[i + 1] === "<") {
        let j = i + 2;
        let strip = false;
        if (command[j] === "-") {
          strip = true;
          j++;
        }
        while (command[j] === " " || command[j] === "\t") j++;
        let delim = "";
        let q: string | null = null;
        let quoted = false;
        for (; j < command.length; j++) {
          const d = command[j]!;
          if (q) {
            if (d === q) q = null;
            else delim += d;
            continue;
          }
          if (d === '"' || d === "'") {
            q = d;
            quoted = true;
            continue;
          }
          if (d === "\\" && j + 1 < command.length) {
            delim += command[++j]!;
            quoted = true;
            continue;
          }
          if (HEREDOC_DELIM_END.test(d)) break;
          delim += d;
        }
        i = j - 1;
        if (delim) {
          const heredoc: Heredoc = { delim, strip, quoted, body: -1 };
          heredocs.push(heredoc);
          sep("<<", { heredoc, ...extra });
        } else sep("<<", extra);
        continue;
      }
      sep("<", extra);
      continue;
    }
    if (c === "|" || c === ";" || c === "&") {
      push();
      sep(c);
      continue;
    }
    // An unquoted `~` right after `NAME=` expands too, as bash does in an
    // assignment (`P=~/x`); `lit` false means nothing before it was quoted.
    if (c === "~" && (!has || (!lit && ASSIGNMENT_ONLY_RE.test(cur)))) tilde = true;
    if (c === "$") {
      dollar(false);
      // `${NAME}` is `$NAME`, not a brace expansion; with any operator inside
      // (`${P:-x}`, `${#P}`, `${a[0]}`) the `{` still marks the word `split`.
      const braced = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}/.exec(command.slice(i, i + 256));
      if (braced) {
        cur += braced[0];
        has = true;
        i += braced[0].length - 1;
        continue;
      }
    } else if (c === "*" || c === "?" || c === "[" || c === "{") split = true;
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
    // A `~` still here was NOT expanded (see `homeFromCwd`): quoted, `~user`,
    // a bare `~` (the home is a directory, not a page), or a cwd that names no
    // home. Resolved as relative, it produced 115 corpus rows spelled
    // `<cwd>/~/source/…/log.md`, a path that exists nowhere.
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

/** Commands that run another command, so a `cd` after them is not followed (`sudo cd`). */
const PREFIX_COMMANDS = new Set(["sudo", "doas", "command", "builtin", "exec", "eval", "nohup", "env", "xargs"]);

/** Flags that make a `mv`/`cp` destination a DIRECTORY whatever it is spelled like. */
const RECURSIVE_FLAG_RE = /^-[A-Za-z]*[rRa]/;

/**
 * A word that is a variable ASSIGNMENT rather than a command — the `FOO=1` of
 * `FOO=1 cd /other`. Anchored on a shell NAME (a letter or `_`, then letters,
 * digits and `_`) so an ordinary filename carrying an `=` is not one.
 */
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** A word that is ONLY `NAME=` so far — the point where bash expands a `~`. */
const ASSIGNMENT_ONLY_RE = /^[A-Za-z_][A-Za-z0-9_]*=$/;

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
 * The home directory an entry's own `cwd` names: `/Users/<u>` or `/home/<u>`.
 *
 * An unquoted `~` expands to it (`Tok.tilde`). Taken from the ENTRY, never from
 * this process: the mini ingests the laptop's transcripts too, and each cwd
 * spells its own machine's home. Any other cwd (a `/private/tmp` worktree, or
 * none) keeps the refusal, because the home is then a guess. The plan's
 * measurement (mimir `plans/claude-usage-bash-write-attribution.mdx`,
 * 2026-09-22): `~` alone took mimir content commits seen through a bash row
 * from 41 to 102.
 */
function homeFromCwd(cwd: string | null | undefined): string | null {
  const home = cwd && /^(\/(?:Users|home)\/[^/]+)(?:\/|$)/.exec(cwd)?.[1];
  // A directory every account shares is nobody's home.
  return home && home !== "/Users/Shared" ? home : null;
}

// ------------------------------------------------ the python stdin heredoc

/** `python`, `python3`, `python3.12`: the programs whose stdin heredoc is read as code. */
const PYTHON_RE = /^python(?:3(?:\.\d+)?)?$/;

/**
 * Longest python heredoc body read, in characters from the body's start.
 *
 * Separate from `BASH_SCAN_MAX` because the sink sits at the END of the body:
 * `p=…; s=open(p).read()`, the edits, then `open(p,"w").write(s)`. Measured
 * 2026-09-22 on 16,422 python heredoc commands from both machines: a cut at
 * 8 KB loses 319 of 9,928 targets; the longest command with one is 37,868 chars.
 */
const PY_BODY_MAX = 64 * 1024;

/**
 * Whether a python argv (after the program) runs code from stdin: a `-`
 * operand (later words are `sys.argv`), or no operand at all. A script path,
 * `-c` or `-m` means the heredoc is DATA for someone else's code, and `-V`,
 * `-h`, `--version` and every `--help…` exit before reading it.
 */
function pythonReadsStdin(args: string[]): boolean {
  for (const a of args) {
    if (a === "-") return true;
    if (!a.startsWith("-") || a === "--version" || a.startsWith("--help")) return false;
    // A short-flag cluster (`-uc`) carrying any of those letters refuses. So
    // does `-X`/`-W` with a value holding one, or with a separate value (read
    // as a script operand above): a miss, on the safe side.
    if (!a.startsWith("--") && /[cmVh?]/.test(a)) return false;
  }
  return true;
}

/**
 * The body of the heredoc that is python's stdin, for the simple command whose
 * program word is `toks[c]`, or null when it has none. `complete` is false when
 * `PY_BODY_MAX` cut it.
 *
 * Read from the FULL command, not the tokenizer's 8 KB slice: the slice is a
 * prefix, so `Heredoc.body` is an offset into both. The `<<` and the newline
 * after it must fall inside the slice, or the tokenizer never reaches them.
 */
function pythonStdinBody(
  toks: Tok[],
  c: number,
  command: string,
): { body: string; complete: boolean; operands: Tok[] } | null {
  /** The heredoc stdin reads, if the last stdin redirection was one. */
  let heredoc: Heredoc | undefined;
  const args: string[] = [];
  const argToks: Tok[] = [];
  for (let k = c + 1; k < toks.length; k++) {
    const t = toks[k]!;
    if (t.sub) continue;
    if (t.kind === "redirect") {
      // Skip the target, and the `&` of a `2>&1`.
      if (toks[k + 1]?.kind === "sep" && toks[k + 1]!.text === "&") k++;
      k++;
      continue;
    }
    if (t.kind === "sep") {
      // `|`, `;`, `&`, a newline end the command. Of `<` and `<<`, the LAST one
      // is stdin: `< in.py <<EOF` reads the heredoc, `<<EOF < in.py` the file.
      if (t.text !== "<<" && t.text !== "<") break;
      if (t.text === "<") k++;
      if (t.fd === undefined || t.fd === "0") heredoc = t.heredoc;
      continue;
    }
    args.push(t.text);
    argToks.push(t);
  }
  if (!heredoc || heredoc.body < 0 || !pythonReadsStdin(args)) return null;
  // `sys.argv[1]` is the first word after the `-`; with no `-` there is none.
  const dash = args.indexOf("-");
  const operands = dash < 0 ? [] : argToks.slice(dash + 1);
  const lines: string[] = [];
  const read = (complete: boolean): { body: string; complete: boolean; operands: Tok[] } | null => {
    const body = lines.join("\n");
    // Behind an UNQUOTED delimiter the shell rewrites `\` and backticks before
    // python reads the body, so its text is not the program's.
    return !heredoc!.quoted && /[\\`]/.test(body) ? null : { body, complete, operands };
  };
  const limit = Math.min(command.length, heredoc.body + PY_BODY_MAX);
  let i = heredoc.body;
  while (i < limit) {
    let end = command.indexOf("\n", i);
    if (end === -1 || end > limit) end = limit;
    let line = command.slice(i, end).replace(/\r$/, "");
    if (heredoc.strip) line = line.replace(/^\t+/, "");
    if (line === heredoc.delim) return read(true);
    lines.push(line);
    i = end + 1;
  }
  return read(limit === command.length);
}

/** One python token: a name, a string literal, or an operator (numbers too). */
interface PyTok {
  k: "name" | "str" | "op";
  v: string;
  /** An f-string: its text is a template, never a path. */
  f?: boolean;
}

/** One logical python statement. */
interface PyStmt {
  toks: PyTok[];
  /** Leading whitespace of the line it starts on. */
  indent: number;
  /** It follows a `;` on the same line. */
  cont: boolean;
}

const PY_OPEN = new Set(["(", "[", "{"]);
const PY_CLOSE = new Set([")", "]", "}"]);
/** Augmented assignments, which rebind their left-hand name. */
const PY_AUG = ["**=", "//=", ">>=", "<<=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "@="];
/** Multi-character operators, longest first, so `==` is never read as `=`. */
const PY_OPS = [...PY_AUG, "==", "!=", "<=", ">=", ":=", "->", "**", "//", "<<", ">>"];
const PY_PREFIX = /^(?:[rbuf]|rb|br|fr|rf)$/i;

/**
 * Split python source into logical statements of tokens. A statement ends at a
 * newline or a `;` outside brackets, and what is inside a string literal
 * (single, double or triple quoted, any prefix) or a `#` comment is never a
 * code token.
 *
 * THAT IS THE PRECISION GUARD. A plan edit's replacement text routinely carries
 * sample code, such as a `new='''…'''` holding `open("log.md","w")`, and a
 * regex over the body files a row for it. A backslash skips the next character
 * in every string, raw ones included: a raw string cannot end at `\"` either.
 *
 * `broken` is a one-line string still open at its newline: a syntax error, so
 * python runs none of it. `openAtEnd` is a string still open at the end of the
 * body, which is an error too unless the body was cut there.
 */
function pyStatements(src: string): { stmts: PyStmt[]; broken: boolean; openAtEnd: boolean } {
  const stmts: PyStmt[] = [];
  let cur: PyTok[] = [];
  let depth = 0;
  let i = 0;
  let broken = false;
  let openAtEnd = false;
  let lineStart = true;
  let lineIndent = 0;
  let stmtIndent = 0;
  let cont = false;
  let stmtCont = false;
  const emit = (t: PyTok): void => {
    if (!cur.length) {
      stmtIndent = lineIndent;
      stmtCont = cont;
    }
    cur.push(t);
  };
  const end = (): void => {
    if (cur.length) stmts.push({ toks: cur, indent: stmtIndent, cont: stmtCont });
    cur = [];
  };
  const str = (prefix: string): void => {
    const q = src[i]!;
    const close = src[i + 1] === q && src[i + 2] === q ? q + q + q : q;
    let j = i + close.length;
    let v = "";
    let closed = false;
    while (j < src.length) {
      const ch = src[j]!;
      if (ch === "\\") {
        v += src.slice(j, j + 2);
        j += 2;
        continue;
      }
      if (close.length === 1 && ch === "\n") break;
      if (src.startsWith(close, j)) {
        j += close.length;
        closed = true;
        break;
      }
      v += ch;
      j++;
    }
    if (!closed && j >= src.length) openAtEnd = true;
    else if (!closed) broken = true;
    emit(/f/i.test(prefix) ? { k: "str", v, f: true } : { k: "str", v });
    i = j;
  };
  while (i < src.length) {
    const c = src[i]!;
    if (lineStart) {
      if (c === " " || c === "\t") {
        lineIndent++;
        i++;
        continue;
      }
      lineStart = false;
    }
    if (c === "#") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "\\" && src[i + 1] === "\n") {
      i += 2;
    } else if (c === "\n") {
      if (depth === 0) {
        end();
        lineStart = true;
        lineIndent = 0;
        cont = false;
      }
      i++;
    } else if (c === ";" && depth === 0) {
      end();
      cont = true;
      i++;
    } else if (c === " " || c === "\t" || c === "\r" || c === "\f") {
      i++;
    } else if (c === '"' || c === "'") {
      str("");
    } else if (/[A-Za-z_]/.test(c) || c > "\x7f") {
      let j = i + 1;
      while (j < src.length && (/[A-Za-z0-9_]/.test(src[j]!) || src[j]! > "\x7f")) j++;
      const name = src.slice(i, j);
      i = j;
      if ((src[i] === '"' || src[i] === "'") && PY_PREFIX.test(name)) str(name);
      else emit({ k: "name", v: name });
    } else {
      const op = /[0-9]/.test(c)
        ? /^[0-9][0-9A-Za-z_.]*/.exec(src.slice(i, i + 64))![0]
        : (PY_OPS.find((o) => src.startsWith(o, i)) ?? c);
      if (PY_OPEN.has(op)) depth++;
      else if (PY_CLOSE.has(op)) depth = Math.max(0, depth - 1);
      emit({ k: "op", v: op });
      i += op.length;
    }
  }
  end();
  return { stmts, broken, openAtEnd };
}

const isOp = (t: PyTok | undefined, v: string): boolean => t?.k === "op" && t.v === v;
const isName = (t: PyTok | undefined, v: string): boolean => t?.k === "name" && t.v === v;

/** For each bracket in `st`, the index of its partner; -1 for everything else. */
function pyPairs(st: PyTok[]): Int32Array {
  const pair = new Int32Array(st.length).fill(-1);
  const open: number[] = [];
  st.forEach((t, j) => {
    if (t.k !== "op") return;
    if (PY_OPEN.has(t.v)) open.push(j);
    else if (PY_CLOSE.has(t.v) && open.length) {
      const o = open.pop()!;
      pair[o] = j;
      pair[j] = o;
    }
  });
  return pair;
}

/**
 * The operand words after `python3 -`, as the shell hands them to python:
 * `words[N]` is `sys.argv[N]`'s text, null where it is not known. Index 0 is
 * the `-` and never read. `sure` is the index of the first operand that may
 * split or vanish, else `words.length`: every `sys.argv[N]` with N < `sure`
 * exists, and `len(sys.argv)` is known to be `words.length` only when the
 * two are equal.
 */
interface PyArgv {
  readonly words: ReadonlyArray<string | null>;
  readonly sure: number;
}

/** `sys.argv[N]` with N ≥ 1 as the WHOLE of `a`: N, else null. */
function argvIndex(a: PyTok[]): number | null {
  if (
    a.length !== 6 ||
    !isName(a[0], "sys") ||
    !isOp(a[1], ".") ||
    !isName(a[2], "argv") ||
    !isOp(a[3], "[") ||
    !isOp(a[5], "]")
  ) {
    return null;
  }
  const n = a[4]!;
  return n.k === "op" && /^[1-9][0-9]*$/.test(n.v) ? Number(n.v) : null;
}

/**
 * A value `a` names on its own: one token (a literal or a name), `sys.argv[N]`
 * as the literal operand text it holds, or `Path(X)` / `pathlib.Path(X)` of
 * either. Null for anything else, and for an operand that is not known.
 */
function pyValue(a: PyTok[], argv: PyArgv): PyTok | null {
  if (a.length === 1) return a[0]!.k === "str" || a[0]!.k === "name" ? a[0]! : null;
  const n = argvIndex(a);
  if (n !== null) {
    const v = argv.words[n];
    return typeof v === "string" ? { k: "str", v } : null;
  }
  const x = pathInner(a);
  return x && (x.length === 1 || argvIndex(x) !== null) ? pyValue(x, argv) : null;
}

/** The X of `Path(X)` / `pathlib.Path(X)` as the WHOLE of `a`, else null. */
function pathInner(a: PyTok[]): PyTok[] | null {
  const j = isName(a[0], "pathlib") && isOp(a[1], ".") ? 2 : 0;
  if (!isName(a[j], "Path") || !isOp(a[j + 1], "(") || !isOp(a.at(-1), ")")) return null;
  return a.slice(j + 2, -1);
}

/** `sys.argv[N]`, or `Path(…)` of it, as the whole of `a`. */
const isArgvValue = (a: PyTok[]): boolean => argvIndex(pathInner(a) ?? a) !== null;

/** `a` split at its top-level commas (a trailing one ends the last part). */
function pyTopCommas(a: PyTok[]): PyTok[][] {
  const parts: PyTok[][] = [[]];
  let d = 0;
  for (const t of a) {
    if (t.k === "op" && PY_OPEN.has(t.v)) d++;
    else if (t.k === "op" && PY_CLOSE.has(t.v)) d--;
    if (d === 0 && isOp(t, ",")) parts.push([]);
    else parts.at(-1)!.push(t);
  }
  if (!parts.at(-1)!.length) parts.pop();
  return parts;
}

/**
 * The (name, value) pairs one `lhs = rhs` binds. A single name binds to
 * `pyValue(rhs)` when that is a literal. A tuple of names binds ONLY from
 * `sys.argv`, per position: `a, b = sys.argv[1], sys.argv[2]` (each element
 * through `pyValue`, so `Path(sys.argv[2])` too), or `a, b = sys.argv[1:3]` /
 * `sys.argv[1:]`. A tuple binds nothing unless `len(sys.argv)` is known and
 * the unpack succeeds with it: every index exists (an index past it refuses
 * the whole script first, see `pythonWriteTargets`), and a slice is as long
 * as the names. Python raises before any sink otherwise.
 */
function pyBindings(lhs: PyTok[], rhs: PyTok[], argv: PyArgv): Array<[string, PyTok]> {
  const out: Array<[string, PyTok]> = [];
  if (lhs.length === 1 && lhs[0]!.k === "name") {
    const v = pyValue(rhs, argv);
    if (v?.k === "str") out.push([lhs[0]!.v, v]);
    return out;
  }
  const names = pyTopCommas(lhs);
  if (names.length < 2 || !names.every((n) => n.length === 1 && n[0]!.k === "name")) return out;
  const argc = argv.words.length;
  if (argv.sure < argc) return out;
  let values: Array<PyTok | null>;
  const parts = pyTopCommas(rhs);
  if (parts.length === names.length) {
    values = parts.map((p) => (isArgvValue(p) ? pyValue(p, argv) : null));
  } else {
    // `sys . argv [ A : B ]` or `sys . argv [ A : ]`.
    const r = rhs;
    const head = isName(r[0], "sys") && isOp(r[1], ".") && isName(r[2], "argv") && isOp(r[3], "[");
    const a = r[4];
    if (!head || a?.k !== "op" || !/^[1-9][0-9]*$/.test(a.v) || !isOp(r[5], ":")) return out;
    const from = Number(a.v);
    const closed = r.length === 8 && r[6]?.k === "op" && /^[0-9]+$/.test(r[6].v) && isOp(r[7], "]");
    const open = r.length === 7 && isOp(r[6], "]");
    if (!(closed || open)) return out;
    const to = closed ? Math.min(Number(r[6]!.v), argc) : argc;
    if (Math.max(0, to - from) !== names.length) return out;
    values = names.map((_, i) => {
      const v = argv.words[from + i];
      return typeof v === "string" ? { k: "str", v } : null;
    });
  }
  names.forEach((n, i) => {
    const v = values[i];
    if (v?.k === "str") out.push([n[0]!.v, v]);
  });
  return out;
}

/**
 * The arguments of the call whose brackets are `st[open]` and `st[pair[open]]`,
 * split at its own commas. A nested bracket longer than a `Path(…)` becomes one
 * `…` placeholder, so each call reads its own tokens once and no argument can
 * make another call's scan longer.
 */
function pyCallArgs(st: PyTok[], open: number, pair: Int32Array): PyTok[][] {
  const args: PyTok[][] = [[]];
  for (let k = open + 1; k < pair[open]!; k++) {
    const t = st[k]!;
    if (isOp(t, ",")) {
      args.push([]);
      continue;
    }
    const a = args.at(-1)!;
    if (t.k === "op" && PY_OPEN.has(t.v) && pair[k]! > k) {
      if (pair[k]! - k < 8) a.push(...st.slice(k, pair[k]! + 1));
      else a.push({ k: "op", v: "…" });
      k = pair[k]!;
      continue;
    }
    a.push(t);
  }
  if (!args.at(-1)!.length) args.pop();
  return args;
}

/** An `open()` call's mode when it is a plain literal, positional or `mode=`; else null. */
function openMode(args: PyTok[][]): string | null {
  const lit = (a: PyTok[] | undefined): string | null =>
    a?.length === 1 && a[0]!.k === "str" && !a[0]!.f ? a[0]!.v : null;
  const keyword = (a: PyTok[]): boolean => a[0]?.k === "name" && isOp(a[1], "=");
  if (args[1] && !keyword(args[1])) return lit(args[1]);
  for (const a of args.slice(1)) if (isName(a[0], "mode") && isOp(a[1], "=")) return lit(a.slice(2));
  return null;
}

/**
 * Keywords whose following names are bound, and where that run of names ends:
 * `in` for `for`, `:` or `,` for `as`, `:` for a `case` pattern and a lambda's
 * parameters, the end of the statement for `del` and `import`.
 */
const PY_BINDERS: Record<string, "for" | "as" | "case" | "lambda" | "rest"> = {
  for: "for",
  as: "as",
  del: "rest",
  import: "rest",
  case: "case",
  lambda: "lambda",
};

/**
 * The literal paths a python stdin heredoc WRITES, and whether it `chdir`s.
 *
 * A NARROW GRAMMAR, not a python parser. Two sinks: `open(ARG, MODE)` with a
 * literal mode holding `w`, `a`, `x` or `+`, and `ARG.write_text(` /
 * `ARG.write_bytes(`. ARG is a string literal, `sys.argv[N]` (the operand
 * text `argv[N]`, when known), `Path(…)` / `pathlib.Path(…)` of either,
 * `Path(NAME)`, or a NAME bound earlier in the body by a whole statement
 * `NAME = lit` or `NAME = Path(lit)`, or by a tuple unpack of `sys.argv`
 * (`pyBindings`). The plan's prototype of
 * this grammar measured 96.7% of the (session, page) pairs it named followed by
 * a commit to that page within 72 h (mimir
 * `plans/claude-usage-bash-write-attribution.mdx`); this code is stricter.
 *
 * BINDINGS ARE SEQUENTIAL, and any other assignment unbinds: a different
 * right-hand side, an augmented, attribute or subscript assignment, a tuple
 * one except for its names unpacked from `sys.argv`,
 * `for`, `as`, `:=`, `del`, `import`, a `case` pattern, a `def` or `class` of
 * that name. SCOPE IS APPROXIMATED CONSERVATIVELY, never modelled:
 *
 *   * A name assigned at two indentations (`p = …` at the top and again under
 *     an `if`), bound to two different literals inside indented blocks
 *     (`try`/`except`, `if`/`else`), or assigned anywhere inside a
 *     `def`/`class` body, is unresolvable for the rest of the body.
 *   * A `def`/`lambda` parameter is unresolvable for good: a sink inside a
 *     helper writes its argument, not the global of the same name.
 *   * A sink inside a `def` or `lambda` body runs when it is CALLED, so it
 *     resolves a name only if nothing assigns that name after the def.
 *
 * A `sys.argv[N]` read ANYWHERE in the body with N ≥ `argv.sure` refuses
 * every target: in any block, def, lambda, class or comprehension, and in an
 * f-string's text. It may raise IndexError before a sink runs, and where or
 * whether it runs is not read, so a read guarded by `len(sys.argv)` or one
 * after the sink is a miss.
 *
 * A body that is a syntax error runs nothing and names nothing. A body cut at
 * `PY_BODY_MAX` is read up to the cut, since a string open at the cut is
 * the cut's doing; a one-line string open at its newline is an error anywhere.
 */
function pythonWriteTargets(
  body: string,
  complete = true,
  argv: PyArgv = { words: [], sure: 0 },
): { targets: string[]; chdir: boolean } {
  const { stmts, broken, openAtEnd } = pyStatements(body);
  const targets: string[] = [];
  let chdir = false;
  if (broken || (openAtEnd && complete)) return { targets, chdir };
  for (const { toks: st } of stmts) {
    for (let i = 0; i < st.length; i++) {
      const t = st[i]!;
      const n = argvIndex(st.slice(i, i + 6));
      if (n !== null && n >= argv.sure) return { targets, chdir: false };
      if (t.k !== "str" || !t.f) continue;
      for (const m of t.v.matchAll(/\bsys\s*\.\s*argv\s*\[\s*([1-9][0-9]*)\s*\]/g)) {
        if (Number(m[1]) >= argv.sure) return { targets, chdir: false };
      }
    }
  }
  const binds = new Map<string, PyTok>();
  const poisoned = new Set<string>();
  const indentOf = new Map<string, number>();
  const lastAssign = new Map<string, number>();
  /** The literal a name was last bound to inside an indented block. */
  const blockValue = new Map<string, string>();
  const deferred: Array<{ v: string; name: string; since: number }> = [];
  /** Open `def`/`class` bodies: the header's indentation and statement index. */
  const scopes: Array<{ indent: number; at: number }> = [];
  /** A `def x(): …` whose body continues after `;` on the same line. */
  let inlineDef = -1;

  /** The names in `a` that are not attributes: `x.p = 1` binds nothing called `p`. */
  const names = (a: PyTok[]): string[] =>
    a.filter((t, j) => t.k === "name" && !isOp(a[j - 1], ".")).map((t) => t.v);

  const run = (st: PyTok[], k: number, indent: number, since: number): void => {
    const assign = (name: string): void => {
      lastAssign.set(name, k);
      binds.delete(name);
      if (since >= 0) poisoned.add(name);
      else {
        const was = indentOf.get(name);
        if (was !== undefined && was !== indent) poisoned.add(name);
        indentOf.set(name, indent);
      }
    };
    const pair = pyPairs(st);
    // A lambda's sinks run when it is called, like a def's.
    const sinkSince = since >= 0 ? since : st.some((t) => isName(t, "lambda")) ? k : -1;
    const target = (a: PyTok[]): void => {
      let one: PyTok | null = pyValue(a, argv);
      let name: string | null = null;
      if (one?.k === "name") {
        name = one.v;
        one = poisoned.has(name) ? null : (binds.get(name) ?? null);
      }
      // An f-string is a template and an escape is not the path's text. `add`
      // refuses the rest: empty, `{}`, `$`, a glob, and `~`, which python does
      // not expand.
      if (one?.k !== "str" || one.f || /[\\\n]/.test(one.v)) return;
      if (name && sinkSince >= 0) deferred.push({ v: one.v, name, since: sinkSince });
      else targets.push(one.v);
    };

    // 1. What the statement unbinds before its own sinks run. One pass: a
    //    binder opens a run of names that ends at its stop token, and a
    //    parameter run (a def's brackets, a lambda's names) makes them
    //    unresolvable for good.
    let mode: (typeof PY_BINDERS)[string] | "params" | null = null;
    let modeDepth = 0;
    let d = 0;
    for (let i = 0; i < st.length; i++) {
      const t = st[i]!;
      if (t.k === "op" && PY_OPEN.has(t.v)) d++;
      else if (t.k === "op" && PY_CLOSE.has(t.v)) d--;
      if (mode) {
        const at = d === modeDepth;
        if (
          d < modeDepth ||
          (at && mode === "for" && isName(t, "in")) ||
          (at && (mode === "as" || mode === "case" || mode === "lambda") && isOp(t, ":")) ||
          (at && mode === "as" && isOp(t, ","))
        ) {
          mode = null;
        } else if (t.k === "name" && !isOp(st[i - 1], ".")) {
          if (mode === "params" || mode === "lambda") poisoned.add(t.v);
          else assign(t.v);
          continue;
        }
      }
      if (t.k !== "name") continue;
      if (t.v === "chdir" && isOp(st[i + 1], "(")) chdir = true;
      if (isOp(st[i - 1], ".")) continue;
      if (isOp(st[i + 1], ":=")) assign(t.v);
      if ((t.v === "def" || t.v === "class") && st[i + 1]?.k === "name") {
        assign(st[i + 1]!.v);
        i++;
        if (t.v === "def" && isOp(st[i + 1], "(")) {
          mode = "params";
          modeDepth = d + 1;
        }
      } else if (t.v in PY_BINDERS) {
        mode = PY_BINDERS[t.v]!;
        modeDepth = d;
      }
    }
    // 2. The sinks.
    for (let i = 0; i < st.length; i++) {
      const t = st[i]!;
      if (isName(t, "open") && !isOp(st[i - 1], ".") && isOp(st[i + 1], "(") && pair[i + 1]! > i) {
        const args = pyCallArgs(st, i + 1, pair);
        const mode = args.length ? openMode(args) : null;
        if (mode && /[wax+]/.test(mode)) target(args[0]!);
      } else if (
        isOp(t, ".") &&
        (isName(st[i + 1], "write_text") || isName(st[i + 1], "write_bytes")) &&
        isOp(st[i + 2], "(")
      ) {
        const prev = st[i - 1];
        if (prev?.k === "name" && !isOp(st[i - 2], ".")) target([prev]);
        else if (isOp(prev, ")") && pair[i - 1]! >= 0) {
          // Back to the matching `(`; `pyValue` then checks what calls it.
          const j = pair[i - 1]!;
          const start = isOp(st[j - 2], ".") ? j - 3 : j - 1;
          // Up to `pathlib.Path(sys.argv[N])`, eleven tokens.
          if (start >= 0 && i - start <= 11 && !isOp(st[start - 1], ".")) target(st.slice(start, i));
        }
      }
    }
    // 3. The statement's own assignment, after its right-hand side ran.
    const segs: PyTok[][] = [[]];
    let aug = -1;
    d = 0;
    st.forEach((t, j) => {
      if (t.k === "op" && PY_OPEN.has(t.v)) d++;
      else if (t.k === "op" && PY_CLOSE.has(t.v)) d = Math.max(0, d - 1);
      if (d === 0 && isOp(t, "=")) segs.push([]);
      else segs.at(-1)!.push(t);
      if (d === 0 && aug < 0 && t.k === "op" && PY_AUG.includes(t.v)) aug = j;
    });
    if (segs.length > 1) {
      const rhs = segs.at(-1)!;
      for (const lhs of segs.slice(0, -1)) {
        for (const n of names(lhs)) assign(n);
        for (const [n, lit] of pyBindings(lhs, rhs, argv)) {
          // Two blocks binding it to different literals (`try`/`except`,
          // `if`/`else`): which one ran is not known here.
          if (indent > 0) {
            const was = blockValue.get(n);
            if (was !== undefined && was !== lit.v) poisoned.add(n);
            blockValue.set(n, lit.v);
          }
          if (!poisoned.has(n)) binds.set(n, lit);
        }
      }
    } else if (aug >= 0) {
      for (const n of names(st.slice(0, aug))) assign(n);
    }
  };

  stmts.forEach(({ toks: st, indent, cont }, k) => {
    if (!cont) {
      inlineDef = -1;
      while (scopes.length && scopes.at(-1)!.indent >= indent) scopes.pop();
    }
    const since = inlineDef >= 0 ? inlineDef : (scopes[0]?.at ?? -1);
    const head = isName(st[0], "async") ? 1 : 0;
    if (!isName(st[head], "def") && !isName(st[head], "class")) return run(st, k, indent, since);
    // A def/class header runs where it stands; its body runs inside it.
    let colon = -1;
    let d = 0;
    for (let j = 0; j < st.length && colon < 0; j++) {
      const t = st[j]!;
      if (t.k === "op" && PY_OPEN.has(t.v)) d++;
      else if (t.k === "op" && PY_CLOSE.has(t.v)) d--;
      else if (d === 0 && isOp(t, ":")) colon = j;
    }
    run(colon < 0 ? st : st.slice(0, colon), k, indent, since);
    if (colon < 0) return;
    if (colon === st.length - 1) scopes.push({ indent, at: since >= 0 ? since : k });
    else {
      inlineDef = since >= 0 ? since : k;
      run(st.slice(colon + 1), k, indent, inlineDef);
    }
  });
  for (const { v, name, since } of deferred) {
    if ((lastAssign.get(name) ?? -1) < since) targets.push(v);
  }
  return { targets, chdir };
}

/**
 * The paths a shell command looks like it WRITES, best effort.
 *
 * THE MARKER LIST, and it is a list rather than a rule because there is no rule:
 * a shell command writes wherever the program it runs decides to. These
 * shapes are the ones that carry their destination where this can see it, and
 * they are pinned by `test/session-files.test.ts` so the set is a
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
 *   * `python3 - <<EOF` — a python program read from a stdin heredoc, and only
 *     its LITERAL write targets (`pythonWriteTargets`), a `sys.argv[N]`
 *     operand counting as a literal (`expandOperand`, the only place a shell
 *     `$VAR` is expanded). A heredoc fed to a script (`python3 x.py <<EOF`),
 *     `python3 -c`, `bun`/`node`, and a target built from a python variable,
 *     a join or a loop yield nothing.
 *   * `install`/`rsync` are deliberately NOT here: both routinely name a
 *     DIRECTORY destination, and a directory row would claim the session wrote
 *     a path it only wrote inside of.
 *
 * An unquoted leading `~` expands to the home the entry's cwd names (see
 * `homeFromCwd`), in a target and in a `cd` argument.
 *
 * FALSE NEGATIVES ARE THE DESIGNED FAILURE. A script that opens a file by any
 * route the list above does not name yields nothing here. That is survivable
 * because of what the `bash` op is FOR: a page with a bash row is excluded from a recall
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
 *   | `cd /abs`                     | `/abs`    | an absolute directory          |
 *   | `cd ~` / `cd ~/x`, the cwd    | `$HOME/x` | the home the entry's cwd names |
 *   |  names a home                 |           |                                |
 *   | `cd ~…`, the cwd names none   | lost      | whose home is a guess          |
 *   | `cd rel`                      | lost      | relative to what it left       |
 *   | `cd` (bare)                   | lost      | `$HOME`, not yet followed      |
 *   | `cd -`                        | lost      | the previous dir, unknown here |
 *   | `cd $VAR`, `cd "~"`, `cd ~u`  | lost      | unexpanded; never guessed      |
 *   | `pushd` / `popd`              | lost      | a stack this does not model    |
 *   | inside `( … )`, before a cd   | outer     | a subshell inherits the cwd    |
 *   | after the `)` of `( … )`      | outer     | a subshell cannot change it    |
 *   | a cd inside `( )`, `$( )`,    | lost      | it may not have run, or ran in |
 *   |  backticks, `{ }`, an `if`,   |  (until   |  a subshell; a block's reserved|
 *   |  loop, `case` or function body|  a `)`)   |  words are counted to know     |
 *   | after a `{ …; }` holding a cd | lost      | a brace group does NOT revert  |
 *   | `{ …; } > log`                | pre-group | the group's redirect opens     |
 *   |                               |           |  before the group runs         |
 *   | `"$(cd /x; … > rel)"`         | refused   | the redirect after its cd      |
 *   | `cd /abs | …`, `… | cd /abs`, | lost      | a pipeline or background job   |
 *   |  `cd /abs &`                  |           |  runs in a subshell            |
 *   | `sudo cd`, `command cd`, …    | lost      | a `cd` that is not the command |
 *   | `grep cd notes.md`            | unchanged | an argument, not a command     |
 *   | `FOO=1 cd /abs`               | lost      | an assignment prefix hides it  |
 *   | `cd /abs > log`               | `/abs`,   | but the redirect is opened in  |
 *   |                               |  after    |  the PRE-cd cwd — see below    |
 *   | `… || cd /abs`                | lost      | the branch may not have run    |
 *   | `… && cd /abs`                | `/abs`    | it ran if anything after did   |
 *
 * Every row holds across lines: a newline ends a simple command like `;`
 * (see `tokenize`), and after `|`, `&&` or `||` it continues the list.
 *
 * THE CD IS APPLIED AT THE END OF ITS OWN SIMPLE COMMAND, which is what the
 * `cd /abs > log` row is about: a shell performs a command's redirections
 * BEFORE it runs the command, so `log` is created in the directory the shell is
 * standing in when it reads the line. Applying the move eagerly filed it under
 * `/abs`.
 *
 * `pushd` and `popd` REFUSE rather than model: a stack is one more thing to
 * get wrong in a module whose designed failure is the false NEGATIVE. Blocks
 * are modelled only as far as the table says: a subshell gives its cwd back at
 * its `)`, and a brace group keeps whatever a cd inside it did, so that is
 * refused until an absolute `cd` restores a known base.
 *
 * `cwd` is the entry's own, the base before any `cd`. Absent (an entry with no
 * `cwd`), a relative target is stored AS WRITTEN — an honest half-answer that a
 * prefix query simply will not match, rather than a path resolved against this
 * process's working directory, which is the 2026-07-07 shape.
 */
export function bashWriteTargets(command: string, cwd?: string | null): string[] {
  if (!command) return [];
  const toks = tokenize(command.length > BASH_SCAN_MAX ? command.slice(0, BASH_SCAN_MAX) : command);
  const home = homeFromCwd(cwd);
  /**
   * A word's text with an unquoted leading `~/` expanded. A bare `~` expands
   * only as a `cd` argument (`dir`): as a write target it names a directory.
   */
  const expand = (t: Tok, dir = false): string =>
    !t.tilde || !home
      ? t.text
      : t.text.startsWith("~/")
        ? home + t.text.slice(1)
        : dir && t.text === "~"
          ? home
          : t.text;
  const out: string[] = [];
  const seen = new Set<string>();
  /** The directory a relative target resolves against; null = none known. */
  let here: string | null = cwd || null;
  /** A `cd` this could not follow: the cwd from there on is nobody's guess. */
  let lost = false;
  /**
   * A cwd change the CURRENT simple command has decided but not yet made — see
   * the docblock's `cd /abs > log` row. Applied when the command ends at the
   * next `|`/`;`/`&`/newline; nothing reads `here` after the last token, so the
   * end of the command needs no apply.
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
  type Cwd = { here: string | null; lost: boolean };
  /** A relative target resolves against `base`, the current cwd unless given. */
  const add = (tok: string | undefined, base: Cwd = { here, lost }): void => {
    if (!tok || unusableTarget(tok)) return;
    let path = tok;
    if (!isAbsolute(tok)) {
      if (base.lost) return;
      if (base.here) path = resolvePath(base.here, tok);
    }
    if (seen.has(path)) return;
    seen.add(path);
    out.push(path);
  };
  /** The token at `i` when it is a WORD — a redirect's target can be nothing else. */
  const wordAt = (i: number): string | undefined =>
    toks[i]?.kind === "word" ? expand(toks[i]!) : undefined;

  /**
   * The sep at `j` is a lone `|` or `&`: a pipe or a background job — not
   * `||`/`&&`, and not the `&` of a `2>&1`, `&>` or `>&2` redirection.
   */
  const lone = (j: number, text: string): boolean =>
    toks[j]?.kind === "sep" &&
    toks[j]!.text === text &&
    !(toks[j - 1]?.kind === "sep" && toks[j - 1]!.text === text) &&
    !(toks[j + 1]?.kind === "sep" && toks[j + 1]!.text === text) &&
    !(text === "&" && (toks[j - 1]?.kind === "redirect" || toks[j + 1]?.kind === "redirect"));
  /** Open compound commands: `if`, loops, `case`, `{ }` — see the docblock's table. */
  const blocks: string[] = [];
  /** The cwd each open `{` started in: its closing `}`'s redirects open there. */
  const groups: Cwd[] = [];
  /** Open `( … )` subshells: the depth outside each, and the cwd to restore at its `)`. */
  const subshells: Array<Cwd & { depth: number }> = [];
  /** The cwd a `} > file` redirect opens in, for the rest of that command. */
  let redirBase: Cwd | undefined;
  /** A `cd` has run inside the current `"$(…)"`, so its later relative redirects are refused. */
  let subCd = false;
  const LOST: Cwd = { here: null, lost: true };
  const pushGroup = (): void => {
    blocks.push("{");
    groups.push({ here, lost });
  };

  // SHELL VARIABLES, for `python3 -` operands only (`expandOperand`). STRAIGHT
  // LINE ONLY: a name is known from a plain `NAME=value` among simple
  // commands joined by `;`, a newline or an `&&` chain. The first compound
  // keyword, function definition (not `f()(…)` glued to its subshell body),
  // `{ }` group, `( )` subshell, `[[`, `((`, `!`, `time`, pipe or background
  // `&` ends that for the rest of the command (`offLine`): which of its
  // paths ran, and when, is not followed.
  /** Names with a value this followed. */
  const vars = new Map<string, string>();
  /** Off the straight line: no name is known from here on. */
  let offLine = false;
  /**
   * Names a later link of an `&&` chain assigned: certain for the rest of that
   * chain, which runs only if the assignment did, and forgotten where it ends.
   */
  const chainVars = new Set<string>();
  /** Top-level assignments of the current simple command, applied at its end. */
  let pendingVars: Array<[string, string | null]> = [];
  const leaveLine = (): void => {
    offLine = true;
    vars.clear();
  };
  const applyPendingVars = (): void => {
    for (const [n, v] of pendingVars) {
      if (v === null || offLine) vars.delete(n);
      else vars.set(n, v);
    }
    pendingVars = [];
  };
  /**
   * The value a `NAME=value` word assigns, when it is a literal: no `$`
   * expansion and no backtick in it. An unquoted `~` right after the `=`
   * expands to the cwd's home (see `Tok.tilde`), else the value is unknown.
   */
  const assignedValue = (t: Tok): string | null => {
    const eq = t.text.indexOf("=");
    const v = t.text.slice(eq + 1);
    if (t.dollars?.length || v.includes("`")) return null;
    if (t.tilde && (v === "~" || v.startsWith("~/"))) return home ? home + v.slice(1) : null;
    return v;
  };
  /**
   * A `python3 -` operand as python receives it. `text` is null when it is not
   * known; `risky` when the word may split into several or vanish (an unquoted
   * glob, brace, backtick or `$` this cannot expand safely, or `$@`, `$*`, an
   * array's `[@]`/`[*]` or a prefix's `${!P@}`/`${!P*}` anywhere), which
   * moves every later operand to another `sys.argv` index.
   */
  const expandOperand = (t: Tok): { text: string | null; risky: boolean } => {
    if (t.split) return { text: null, risky: true };
    let text = "";
    let from = 0;
    for (const d of t.dollars ?? []) {
      // `$@`, `$*`, `${@…}`, `${*…}`, `${arr[@]…}`, and `${!P@}`/`${!P*}` (every
      // name starting with P): any number of words, quoted or not. `${!P@Q}`
      // too (bash 3.2: a bad substitution; bash 5: one word), and `${!1@}`
      // (a bad substitution in both).
      if (/^\$(?:[@*]|\{[!#]?(?:[@*]|[A-Za-z_][A-Za-z0-9_]*\[[@*]\])|\{![A-Za-z0-9_]*[@*])/.test(t.text.slice(d.at))) {
        return { text: null, risky: true };
      }
      text += t.text.slice(from, d.at);
      // The name ends at the next quote or escape too (`"$P"_bak`, `$P'x'`);
      // a `$` right before one (`$"P"`, `$'P'`) matches nothing.
      const stop = t.bounds?.find((b) => b > d.at) ?? t.text.length;
      const m = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/.exec(t.text.slice(d.at, stop));
      const v = m ? vars.get(m[1] ?? m[2]!) : undefined;
      if (v === undefined) return { text: null, risky: !d.quoted };
      // Unquoted, the value is split on whitespace and globbed: safe only when
      // it holds nothing either would act on, and is not empty (it would vanish).
      if (!d.quoted && (v === "" || /[\s*?[]/.test(v))) return { text: null, risky: true };
      text += v;
      from = d.at + m![0].length;
    }
    text += t.text.slice(from);
    if (t.tilde && home && text.startsWith("~/")) text = home + text.slice(1);
    return { text, risky: false };
  };

  // Where the current simple command starts, so `tee`/`sed`/`mv` are recognised
  // as the COMMAND and not as an argument of something else (`echo tee x`).
  let cmdStart = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    // Past a subshell's `)`: the cwd it inherited comes back, whatever it did.
    const sh = subshells.at(-1);
    if (sh && t.kind !== "word" && t.depth <= sh.depth) {
      subshells.pop();
      here = sh.here;
      lost = sh.lost;
      pending = null;
    }
    if (!t.sub) subCd = false;
    else if (t.kind === "word" && (t.text === "cd" || t.text === "pushd" || t.text === "popd")) subCd = true;
    if (t.kind === "redirect") {
      add(wordAt(i + 1), t.sub && subCd ? LOST : redirBase);
      continue;
    }
    // Inside a `"$(…)"`: part of one argument (see `Tok.sub`).
    if (t.sub) continue;
    if (t.kind === "sep") {
      // `<` and `<<` end the argument run without starting a new command.
      if (t.text === "|" || t.text === ";" || t.text === "&" || t.text === "\n") {
        // A `cd` piped or sent to the background runs in a subshell.
        if (pending && (lone(i, "|") || lone(i, "&"))) pending = { here: null, lost: true };
        applyPending();
        // A pipe or a background job runs its commands in subshells, a whole
        // `&&` list included: off the straight line.
        if (lone(i, "|") || lone(i, "&")) leaveLine();
        applyPendingVars();
        // An `&&` chain ends at anything but `&&`: its later links' names are
        // no longer certain.
        if (!(t.text === "&" && !lone(i, "&"))) {
          for (const n of chainVars) vars.delete(n);
          chainVars.clear();
        }
        cmdStart = i + 1;
        redirBase = undefined;
      }
      continue;
    }
    if (i !== cmdStart) continue;
    // RESERVED WORDS in front of the command: a block opener or closer, `then`,
    // `do`, a `case` pattern. Each is stepped over so the command after it is
    // recognised, and the blocks it opens are counted.
    let c = i;
    let header = false;
    for (;;) {
      const tc = toks[c];
      const w = tc?.kind === "word" && !tc.lit ? tc.text : null;
      if (w === null) break;
      if (w === "{") pushGroup();
      else if (w === "(") subshells.push({ here, lost, depth: tc!.open! });
      else if (w === "if" || w === "while" || w === "until") blocks.push(w);
      else if (w === "for" || w === "select" || w === "case") {
        blocks.push(w);
        header = true;
      } else if (w === "fi" || w === "done" || w === "esac" || w === "}") {
        const opens = { fi: ["if"], done: ["while", "until", "for", "select"], esac: ["case"], "}": ["{"] }[w]!;
        if (opens.includes(blocks.at(-1)!)) {
          blocks.pop();
          // A group's own redirect (`{ …; } > log`) is opened where it started.
          if (w === "}") redirBase = groups.pop();
        }
      } else if (!(w === "then" || w === "else" || w === "elif" || w === "do" || w === "!" || w === "time")) {
        if (!(blocks.at(-1) === "case" && w.endsWith(")"))) break;
      }
      c++;
      if (header) break;
    }
    // Every word stepped over is a compound keyword, `{`, `}`, `(`, `!`,
    // `time` or a `case` pattern: off the straight line.
    if (c > i) leaveLine();
    // `for x in …`, `case x in`: the words after are not a command.
    if (header) continue;
    // A FUNCTION HEADER — `f() {`, `f(){`, `f () {`, `function f {` — opens a
    // block (its body), and the body's first command follows the `{`.
    const hw = toks[c];
    if (hw?.kind === "word" && !hw.lit) {
      const fn = hw.text === "function";
      const nameAt = fn ? c + 1 : c;
      const nameTok = toks[nameAt];
      const paren = toks[c + 1]?.kind === "word" && toks[c + 1]!.text === "()";
      if ((fn || paren || /\(\)\{?$/.test(hw.text)) && nameTok?.kind === "word") {
        leaveLine();
        let b = -1;
        if (nameTok.text.endsWith("{") && nameTok.text !== "{") b = nameAt;
        else {
          let k = nameAt + 1;
          if (toks[k]?.kind === "word" && toks[k]!.text === "()") k++;
          if (toks[k]?.kind === "word" && !toks[k]!.lit && toks[k]!.text === "{") b = k;
        }
        if (b >= 0) {
          pushGroup();
          cmdStart = b + 1;
        }
        // Without its `{` yet, the body's `{` opens the block on a later line.
        i = Math.max(b, c);
        continue;
      }
    }
    // An ASSIGNMENT PREFIX hides the command word behind it (`FOO=1 cd /x`).
    // Skipped to FIND the command word, never to run it: a `cd` behind one is
    // refused rather than followed (see the docblock's table).
    const bare = c;
    while (c < toks.length && toks[c]!.kind === "word" && ASSIGNMENT_RE.test(toks[c]!.text)) c++;
    const envPrefixed = c > bare;
    let cmdWord = toks[c]?.kind === "word" ? toks[c]!.text : "";
    // `(cd /x && …)`: a subshell glued to its first command. It inherits the
    // cwd, and its `)` gives the outer one back (see the loop's top).
    if (toks[c]?.open !== undefined && cmdWord.startsWith("(")) {
      subshells.push({ here, lost, depth: toks[c]!.open! });
      cmdWord = cmdWord.replace(/^\(+/, "");
      leaveLine();
    }
    if (cmdWord === "[[") leaveLine();
    // The command word itself. `/usr/bin/tee` and `tee` are the same program.
    const name = cmdWord.slice(cmdWord.lastIndexOf("/") + 1);
    // The rest of this simple command, up to the next non-word token.
    let end = c + 1;
    while (end < toks.length && (toks[end]!.kind === "word" || toks[end]!.sub)) end++;
    const argToks = toks.slice(c + 1, end).filter((a) => !a.sub);
    const args = argToks.map((a) => expand(a));
    const positional = args.filter((a) => !a.startsWith("-"));
    // Resume after the command word. With none (`X=1` alone), the token at
    // `c` is the separator, which the loop must still see.
    i = toks[c]?.kind === "word" ? c : c - 1;
    // `a || cd /x` — `||` is two `|` separators to the tokenizer, and the
    // branch after one may never have run at all.
    const afterOr =
      cmdStart >= 2 &&
      toks[cmdStart - 1]?.kind === "sep" &&
      toks[cmdStart - 1]!.text === "|" &&
      toks[cmdStart - 2]?.kind === "sep" &&
      toks[cmdStart - 2]!.text === "|";
    // Inside a `$(…)` or backtick: a subshell's own. (A block, a `( )` or a
    // pipe has already left the straight line.)
    const nested = (toks[bare]?.depth ?? 0) > 0;
    // After `||`, an assignment may not have run, so it forgets the name.
    // After `&&` (the tokenizer drops a newline after it) it holds only to
    // the end of that `&&` chain (`chainVars`).
    const afterAnd =
      toks[cmdStart - 1]?.kind === "sep" &&
      toks[cmdStart - 1]!.text === "&" &&
      toks[cmdStart - 2]?.kind === "sep" &&
      toks[cmdStart - 2]!.text === "&";
    const chained = (n: string): void => {
      if (afterAnd) chainVars.add(n);
    };
    // VARIABLES. A prefix assignment (`P=x cmd`) is the command's own, not
    // the shell's: forgotten, because before a special builtin POSIX mode
    // (`sh`, `set -o posix`) keeps it. An assignment alone is followed only
    // on the straight line.
    const followable = toks[c]?.kind !== "word" && !nested && !afterOr;
    for (let k = bare; k < c; k++) {
      const n = toks[k]!.text.slice(0, toks[k]!.text.indexOf("="));
      if (followable) {
        pendingVars.push([n, assignedValue(toks[k]!)]);
        chained(n);
      }
      else vars.delete(n);
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*(?:\+=|=)/.test(cmdWord)) {
      // `(P=/x`, a subshell's own; `P+=x`, an append.
      vars.delete(cmdWord.slice(0, cmdWord.search(/\+?=/)));
    } else if (name === "export" && !argToks.some((a) => a.text.startsWith("-"))) {
      // `export P=/abs/x` assigns like `P=/abs/x`; `export P` changes nothing.
      for (const a of argToks) {
        if (!ASSIGNMENT_RE.test(a.text)) continue;
        const n = a.text.slice(0, a.text.indexOf("="));
        if (!nested && !afterOr) {
          pendingVars.push([n, assignedValue(a)]);
          chained(n);
        }
        else vars.delete(n);
      }
    } else if (
      ["export", "local", "declare", "typeset", "readonly", "read", "unset", "mapfile", "readarray", "let"].includes(
        name,
      )
    ) {
      // Each may set or clear any name it is handed, from input this cannot see.
      for (const a of argToks) {
        const n = /^[A-Za-z_][A-Za-z0-9_]*/.exec(a.text)?.[0];
        if (n) vars.delete(n);
      }
    } else if (name === "printf") {
      const v = argToks.findIndex((a) => a.text === "-v");
      const n = /^[A-Za-z_][A-Za-z0-9_]*/.exec(argToks[v + 1]?.text ?? "")?.[0];
      if (v >= 0 && n) vars.delete(n);
    } else if (name === "eval" || name === "source" || name === ".") {
      // Runs code this does not read: any name may have changed.
      vars.clear();
    }
    if (name === "pushd" || name === "popd") {
      // A cwd change this does not model. Refuse from here on.
      pending = { here: null, lost: true };
    } else if (
      PREFIX_COMMANDS.has(name) &&
      argToks.some((a) => a.text === "cd" || a.text === "pushd" || a.text === "popd")
    ) {
      // `sudo cd`, `command cd`: a cwd change this cannot follow as one.
      pending = { here: null, lost: true };
    } else if (name === "cd") {
      // Inside a block or a `(…)`/`$(…)`/backtick, or after a lone `|`: the cd
      // may not have run, or ran in a subshell.
      const cdNested = blocks.length > 0 || toks[c]!.depth > 0 || lone(cmdStart - 1, "|");
      const only = argToks.filter((a) => !a.text.startsWith("-"));
      const dir =
        envPrefixed || afterOr || cdNested
          ? null
          : only.length === 1
            ? cdTarget(expand(only[0]!, true))
            : null;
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
    } else if (PYTHON_RE.test(name)) {
      const stdin = pythonStdinBody(toks, c, command);
      if (stdin === null) continue;
      // Resolved like a shell target, against the cwd AT this command. A body
      // that `chdir`s moves python somewhere this does not follow.
      // `sys.argv[N]` is the Nth operand after the `-`, expanded as the shell
      // would; unknown from the first word that may split or vanish onward.
      const argv: Array<string | null> = [null];
      let sure = -1;
      for (const o of stdin.operands) {
        const e: { text: string | null; risky: boolean } =
          sure >= 0 ? { text: null, risky: true } : expandOperand(o);
        if (e.risky && sure < 0) sure = argv.length;
        argv.push(e.text);
      }
      const py = pythonWriteTargets(stdin.body, stdin.complete, {
        words: argv,
        sure: sure < 0 ? argv.length : sure,
      });
      for (const t of py.targets) if (!py.chdir || isAbsolute(t)) add(t);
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
 *
 * A SKILL BODY is dropped (see `SKILL_BODY_MARKER`): a user text block that
 * opens with the marker, or an `isMeta` string that does. Its keys are the
 * skill's examples, and its `ARGUMENTS:` tail goes with it because the
 * `<command-args>` entry or the Skill `tool_use` input carries the same
 * arguments (all 78 arg-tail pairs survive on the 2026-09-29 replay). Other
 * blocks of the same entry keep their keys: a hivemind channel line, the
 * command block. Only the block's START counts, so a block quoting the marker
 * mid-text is scanned whole.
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
  const skillBody = (text: unknown): boolean =>
    role === "user" && typeof text === "string" && text.startsWith(SKILL_BODY_MARKER);
  if (typeof content === "string") {
    // A string only as `isMeta`. The 91 non-meta sidechain strings opening with
    // the marker are forked-skill bodies (docker-build-push, recall) that carry
    // no example keys today; they are scanned, a known residual.
    if (!(obj.isMeta && skillBody(content))) scan(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      // Per BLOCK, meta or not: some CLI versions (seen 2.1.2–2.1.47) wrote the
      // body as the second block of a non-meta entry, after the command or
      // `Launching skill` block.
      if (block?.type === "text") {
        if (!skillBody(block.text)) scan(block.text);
      } else if (block?.type === "tool_use" && block.input && typeof block.input === "object") {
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
