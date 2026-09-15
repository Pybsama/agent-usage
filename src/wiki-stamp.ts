// The ONE line-upsert for a wiki page's provenance keys — `sessions`,
// `sessions_backfilled`, `jira` and `prs`.
//
// SINGLE WRITER, deliberately. Two callers reach these lines today: the Claude
// Code `PostToolUse` hook (`scripts/wiki-stamp-hook.sh`) and the opencode
// plugin (`deploy/opencode-wiki-stamp.js`). A third will: muninn's Link Jira is
// to shell out to the same CLI through `WIKI_STAMP_BIN` in PR 4a/PR 5 — no
// muninn code names that variable yet. All of them go through
// `scripts/wiki-stamp.ts`, which is a thin wrapper over this file. A second
// implementation of the upsert is what turns "append an id" into "rewrite the
// list", so there is exactly one — and `jira`/`prs`/`sessions_backfilled` are
// reachable through it (`--jira`, `--pr`, `--backfilled`) rather than being a
// claim about a writer that does not exist.
//
// WHY ONE LINE PER KEY, and why block lists are refused. The reader on the
// other side is muninn's `parseFrontmatter` (`src/wiki/store.ts`), not a YAML
// library: it matches `^([A-Za-z_][\w-]*):\s*(.*)$` per line, so the FIRST `:`
// splits key from value and a `:` inside the value is ordinary text; a value of
// the form `[...]` is handed to `splitInlineArray`, a top-level comma split
// that honors quotes. A block list (`sessions:` then `  - id`) parses as a
// value-less key opening a nested block and yields no array at all — so this
// module refuses to edit one rather than half-converting it. That same reader
// keeps the LAST line for a repeated key, which is why a page carrying two
// `sessions:` lines is refused too: writing into the first one is a stamp the
// reader never sees.
//
// The frontmatter block is located the way muninn locates it — leading `---`,
// closing fence found with `indexOf("\n---")` — so the stamper and the reader
// can never disagree about which lines are frontmatter. Two shapes that
// ordinary `startsWith`/`indexOf` gets wrong are handled explicitly: CRLF line
// endings (carried onto the line this module writes), and a body that merely
// OPENS with a thematic break, which is prose and not frontmatter at all.
//
// A LEADING BOM IS REFUSED, not accommodated. Skipping it for detection and
// writing it back is an INERT fix: the reader tests `content.startsWith("---")`
// and strips no BOM (`src/wiki/store.ts:819`), so it returns `{}` for that page
// and the stamp is invisible however carefully it was written. Agreeing with
// the reader is this module's contract, so such a page is refused with `bom`
// and the refusal is RECORDED — which is what makes a page the stamper cannot
// serve visible to the operator instead of silently unstamped.

/**
 * A session reference: `provider:id`. The charset is deliberately narrower than
 * YAML's: no comma, bracket or quote can reach `splitInlineArray`, so the value
 * needs no quoting and one id can never split into two.
 */
export const SESSION_REF_RE = /^[a-z][a-z0-9-]*:[A-Za-z0-9._-]{1,128}$/;

/** A Jira issue key, `PROJECT-1234`. */
export const JIRA_KEY_RE = /^[A-Z][A-Z0-9_]*-\d+$/;

/** A pull request, `owner/repo#n`. */
export const PR_REF_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+#\d+$/;

/** The `sessions_backfilled` marker is a plain ISO date. */
export const BACKFILL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Why a path is not stamped. Ordered as the gate applies them. */
export type SkipReason = "not-absolute" | "not-markdown" | "outside-roots" | "skip-list";

export type PathVerdict =
  | { stamp: true; root: string; rel: string }
  | { stamp: false; reason: SkipReason };

/**
 * Pages that never carry provenance, matched as EXACT root-relative paths,
 * case-insensitively (both wikis live on a case-insensitive filesystem, where
 * `Index.md` and `index.md` are one file).
 *
 * Exact rather than by basename because matching `index.md` by basename would
 * also skip a future per-directory index that IS a page worth attributing, and
 * the plan lists `plans/index.md` separately precisely because the root
 * `index.md` entry does not already cover it.
 *
 * This is the plan's list, NOT an enumeration of every catalog-shaped file in
 * the two wikis — mimir also has a root `README.md`, which is deliberately not
 * here. Adding to the list is a contract change, not a bug fix.
 */
export const SKIP_PATHS: readonly string[] = [
  "index.md",
  "log.md",
  "plans/index.md",
  "archive/INDEX.md",
  "overview.md",
  "CLAUDE.md",
];

/**
 * Directory prefixes that are skipped whole. `blogs/src/` is the compile
 * pipeline's INPUT — its output is `.html`, which the extension gate already
 * refuses — and a `node_modules/` at any depth is vendored code, not a page.
 * Spelled lowercase; the comparison lowercases the path.
 */
export const SKIP_DIR_PREFIXES: readonly string[] = ["blogs/src/"];

/** The stamper touches these two extensions and nothing else. */
export const MARKDOWN_EXTS: readonly string[] = [".md", ".mdx"];

/**
 * Collapse `.`, `..` and repeated separators out of an absolute path, purely
 * textually.
 *
 * The gate below is a prefix test, and a prefix test believes
 * `<root>/../outside/x.md` is inside `<root>`. This is the lexical half of the
 * fix; the CLI adds the other half (`realpathSync` on the file's directory and
 * on each root) because a symlink is not something text can resolve.
 */
export function normalizeAbsPath(p: string): string {
  if (!p.startsWith("/")) return p;
  const out: string[] = [];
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
 * Split `WIKI_STAMP_ROOTS` — a `:`-separated list of absolute wiki roots, the
 * same idiom as `PATH`. Blank entries and relative entries are dropped rather
 * than guessed at, and each surviving entry is normalised so the prefix test
 * below is exact.
 *
 * `/` IS REFUSED. As a root it makes every markdown file on the machine a wiki
 * page, which is the one configuration error whose blast radius is the whole
 * disk. It is dropped silently, like any other unusable entry.
 */
export function parseRoots(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(":")) {
    const t = part.trim();
    if (!t || !t.startsWith("/")) continue;
    const norm = normalizeAbsPath(t);
    if (norm === "/") continue;
    if (!out.includes(norm)) out.push(norm);
  }
  return out;
}

/**
 * Decide whether an absolute path is a stampable wiki page.
 *
 * EXTENSION GATE FIRST, THEN THE SKIP LIST — the order the contract names. An
 * `.html` page is out of contract entirely: it gets no fence, no line, nothing,
 * whatever its name. The skip list then removes the markdown pages that are
 * catalogs or instructions rather than authored content.
 *
 * THE LONGEST MATCHING ROOT WINS. With nested roots (`<outer>:<outer>/inner`)
 * first-match-wins classifies an inner page against the outer wiki, which
 * bypasses the inner wiki's skip list AND — in the CLI — its lock, so the stamp
 * lands while the inner root's lock is held by someone else. That is the exact
 * loss the lock exists to prevent.
 */
export function classifyPath(rawPath: string, roots: string[]): PathVerdict {
  if (!rawPath.startsWith("/")) return { stamp: false, reason: "not-absolute" };
  const absPath = normalizeAbsPath(rawPath);
  const lower = absPath.toLowerCase();
  if (!MARKDOWN_EXTS.some((e) => lower.endsWith(e))) {
    return { stamp: false, reason: "not-markdown" };
  }
  // A root is a directory, so a page under it is `<root>/<rel>` and never the
  // root itself. `parseRoots` refuses `/`, the one root that would already end
  // in a separator.
  let root: string | undefined;
  for (const r of roots) {
    if (!absPath.startsWith(`${r}/`)) continue;
    if (root === undefined || r.length > root.length) root = r;
  }
  if (!root) return { stamp: false, reason: "outside-roots" };
  const rel = absPath.slice(root.length + 1);
  const relLower = rel.toLowerCase();
  if (SKIP_PATHS.some((p) => p.toLowerCase() === relLower)) {
    return { stamp: false, reason: "skip-list" };
  }
  if (SKIP_DIR_PREFIXES.some((p) => relLower.startsWith(p))) {
    return { stamp: false, reason: "skip-list" };
  }
  if (
    relLower === "node_modules" ||
    relLower.startsWith("node_modules/") ||
    relLower.includes("/node_modules/")
  ) {
    return { stamp: false, reason: "skip-list" };
  }
  return { stamp: true, root, rel };
}

/** The provenance keys this module can write, and what a valid value is. */
export type ProvenanceKey = "sessions" | "jira" | "prs" | "sessions_backfilled";

type KeySpec = {
  /** A flow list that gets appended to, or a scalar that gets replaced. */
  kind: "list" | "scalar";
  value: RegExp;
  /** Whether an appending pass retires `sessions_backfilled`. Only `sessions` does. */
  retiresBackfilled: boolean;
};

export const PROVENANCE_KEYS: Record<ProvenanceKey, KeySpec> = {
  sessions: { kind: "list", value: SESSION_REF_RE, retiresBackfilled: true },
  jira: { kind: "list", value: JIRA_KEY_RE, retiresBackfilled: false },
  prs: { kind: "list", value: PR_REF_RE, retiresBackfilled: false },
  sessions_backfilled: { kind: "scalar", value: BACKFILL_DATE_RE, retiresBackfilled: false },
};

export type UpsertReason =
  | "already-stamped"
  | "bad-ref"
  | "unterminated-frontmatter"
  | "not-frontmatter"
  | "not-inline-list"
  | "duplicate-key"
  | "bom";

export type UpsertResult =
  | { changed: true; text: string }
  | { changed: false; text: string; reason: UpsertReason };

/**
 * A UTF-8 BOM. Invisible, and enough to make the READER's `startsWith("---")`
 * false — which is why a page carrying one is refused rather than stamped.
 */
const BOM = "﻿";

/**
 * Mirror of muninn's `splitInlineArray` (`src/wiki/store.ts`): split an inline
 * array body on top-level commas, honoring quotes. Duplicated rather than
 * imported because the two repos do not depend on each other — the point is
 * that this writer and that reader agree about where one id ends.
 */
function splitInlineArray(body: string): string[] {
  const items: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (const ch of body) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ",") {
      if (current.trim()) items.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

/**
 * Is this line shaped like frontmatter? A key, an indented continuation or list
 * item, a `#` comment, or blank.
 *
 * This is what tells a frontmatter fence from a page whose body OPENS with a
 * thematic break (`---\n\nProse\n\n---`). Both start with `---` and both have a
 * later `\n---`; only one of them is frontmatter, and injecting a `sessions:`
 * line into the other puts it in the middle of the prose.
 */
function frontmatterShaped(line: string): boolean {
  const s = line.replace(/\r$/, "");
  if (s.trim() === "") return true;
  return /^[A-Za-z_][\w-]*:/.test(s) || /^[ \t]/.test(s) || s.startsWith("#");
}

/**
 * Append `value` to (or, for a scalar key, set) one provenance line.
 *
 * THE RULES THIS ENCODES:
 *
 * 1. **Arrival order, never sorted.** A new entry goes on the end and the
 *    existing ones are copied through BYTE FOR BYTE — quoting, spacing and the
 *    other provider's ids included. The list is edited in place as text rather
 *    than parsed and re-serialised, because re-serialising is what rewrites
 *    `["a:b"]` as `[a:b]` while the header claims it copies entries verbatim.
 * 2. **`sessions_backfilled` is removed only on an APPENDING `sessions` pass.**
 *    The marker says "this list came from history, not from a live stamp". A
 *    pass that finds the id already present changes nothing at all, marker
 *    included; so does a `--jira` or `--pr` append, which says nothing about
 *    where the session list came from.
 * 3. **A page with no frontmatter gains a fence.** A page that OPENS a fence
 *    and never closes it is refused instead: prepending a second fence there
 *    would make the page's own `---` the closing delimiter and swallow its
 *    first paragraph into frontmatter.
 * 4. **A repeated key is refused.** The reader is last-wins; this writer edits
 *    the first line it finds.
 * 5. **A page with a leading BOM is refused.** The reader returns `{}` for it,
 *    so any stamp written there is invisible — see the file header.
 */
export function upsertKey(text: string, key: ProvenanceKey, value: string): UpsertResult {
  const spec = PROVENANCE_KEYS[key];
  if (!spec || !spec.value.test(value)) return { changed: false, text, reason: "bad-ref" };

  if (text.startsWith(BOM)) return { changed: false, text, reason: "bom" };

  const firstNl = text.indexOf("\n");
  const eol = firstNl > 0 && text[firstNl - 1] === "\r" ? "\r\n" : "\n";
  const newValue = spec.kind === "list" ? `[${value}]` : value;

  if (!text.startsWith("---")) {
    return { changed: true, text: `---${eol}${key}: ${newValue}${eol}---${eol}${text}` };
  }

  // Located exactly as muninn's parseFrontmatter locates it.
  const end = text.indexOf("\n---", 3);
  const headerNl = text.indexOf("\n");
  if (end === -1 || headerNl === -1 || headerNl > end) {
    return { changed: false, text, reason: "unterminated-frontmatter" };
  }
  const head = text.slice(0, headerNl + 1);
  const body = text.slice(headerNl + 1, end);
  const rest = text.slice(end);

  const lines = body.split("\n");
  if (!lines.every(frontmatterShaped)) return { changed: false, text, reason: "not-frontmatter" };

  const keyRe = new RegExp(`^${key}:`);
  const hits: number[] = [];
  for (let i = 0; i < lines.length; i++) if (keyRe.test(lines[i]!)) hits.push(i);
  if (hits.length > 1) return { changed: false, text, reason: "duplicate-key" };
  const idx = hits.length === 1 ? hits[0]! : -1;

  let out: string[];
  if (idx >= 0) {
    const line = lines[idx]!;
    let nextLine: string;
    if (spec.kind === "list") {
      const m = new RegExp(`^(${key}:[ \\t]*)\\[(.*)\\]([ \\t]*\\r?)$`).exec(line);
      if (!m) return { changed: false, text, reason: "not-inline-list" };
      const inner = m[2]!;
      if (splitInlineArray(inner).includes(value)) {
        return { changed: false, text, reason: "already-stamped" };
      }
      const kept = inner.replace(/[ \t]+$/, "");
      nextLine = `${m[1]}[${kept ? `${kept}, ${value}` : value}]${m[3]}`;
    } else {
      const m = new RegExp(`^${key}:[ \\t]*(.*?)([ \\t]*\\r?)$`).exec(line)!;
      if (m[1] === value) return { changed: false, text, reason: "already-stamped" };
      nextLine = `${key}: ${value}${m[2]}`;
    }
    out = lines.slice();
    out[idx] = nextLine;
  } else {
    const nextLine = `${key}: ${newValue}${eol === "\r\n" ? "\r" : ""}`;
    if (body === "") {
      // An empty fence (`---\n---`). Splitting it gives one blank line; putting
      // the new line BESIDE that blank would pad the fence with one.
      out = [nextLine];
    } else {
      // After the last non-blank frontmatter line, so a block that ends in a
      // blank line does not gain one in the middle.
      let at = lines.length;
      while (at > 0 && lines[at - 1]!.trim() === "") at--;
      out = [...lines.slice(0, at), nextLine, ...lines.slice(at)];
    }
  }
  if (spec.retiresBackfilled) out = out.filter((l) => !/^sessions_backfilled:/.test(l));

  return { changed: true, text: head + out.join("\n") + rest };
}

/** `upsertKey(text, "sessions", ref)` — the write-time stamp, and the common case. */
export function upsertSessions(text: string, ref: string): UpsertResult {
  return upsertKey(text, "sessions", ref);
}
