/**
 * The path, wiki-link and file-name TOKENS of a session's first prompt or
 * title — what `/api/files?sessions=1` returns as each session's `text`.
 *
 * EXTRACTION ONLY, NO MATCHING. This service knows neither a wiki's pages nor
 * the other wikis, so it hands back every candidate and the caller (muninn)
 * decides which ones name a page. Noise here costs a failed lookup there; a
 * missed token costs a session that never gets linked, so the rules lean wide.
 */

import { homedir } from "node:os";

export interface WikiLinkToken {
  /** The `wiki=` (or legacy `bot=`) parameter, or null when the link names neither. */
  wiki: string | null;
  /** The `relPath=` parameter, URL-decoded. */
  relPath: string;
}

export interface PromptTokens {
  /** Slash-bearing tokens that end in a file extension; `~/` expanded, otherwise as written. */
  paths: string[];
  /** Reader links (`…?wiki=<name>&relPath=<encoded>`), decoded. */
  links: WikiLinkToken[];
  /** Bare file names with an extension (no slash). */
  files: string[];
}

/** Per-list cap, so one pasted directory listing cannot balloon the payload. */
export const PROMPT_TOKENS_MAX = 100;

/**
 * http(s) and file URLs. A paren group without whitespace inside is kept whole
 * (`encodeURIComponent` leaves `(` `)` unencoded, so `a(b).mdx` is one name);
 * an unbalanced `)` — the close of a markdown `[t](url)` — ends the URL, and so
 * do the typographic quotes, `…`, `—` and `→` that end a bare path.
 */
const URL_RE = /(?:https?|file):\/\/(?:[^\s<>"'`()[\]“”‘’«»…—→]|\([^\s<>"'`()[\]“”‘’«»…—→]*\))+/gu;
/** An extension: a letter first, so `3.5` and `v1.2` are not files. */
const EXT_RE = /\.[\p{L}][\p{L}\p{N}]{0,9}$/u;
const FILE_RE = /^[\p{L}\p{N}_][\p{L}\p{N}_.+-]*\.[\p{L}][\p{L}\p{N}]{0,9}$/u;
/** `e.g`, `i.e` — single letters between dots are prose, not files. */
const ABBREV_RE = /^(?:\p{L}\.)+\p{L}$/u;
/** Characters that end a token in prose and markdown, typographic quotes, `…`, `—` and `→` included. */
const SPLIT_RE = /[\s"'`<>()[\]{}|,;*“”‘’«»…—→]+/u;
/** Sentence punctuation and markdown emphasis (`**`, `_`, `~~`) after a token. */
const TRAILING_RE = /[.,:;!?*_~]+$/;

/** Sentence punctuation after a token. */
const bare = (x: string): string => x.replace(/[.,:;!?]+$/, "");

const isWrap = (c: string | undefined): boolean => c === "_" || c === "~";

/**
 * `_x_`, `__x__`, `~~x~~` wrap the token; a lone leading `_` (`_drafts/`) is
 * part of the name, and a `~` right before `/` is the home of `~/`. Index scans,
 * not a regex: a backtracking `^([_~]+)(.+?)[_~]+$` took 91 s on 8,192 `_`.
 */
const unwrap = (t: string): string => {
  let i = 0;
  while (isWrap(t[i])) i++;
  if (i > 0 && t[i] === "/" && t[i - 1] === "~") i--;
  let j = t.length;
  while (j > i && isWrap(t[j - 1])) j--;
  return i > 0 && j === t.length ? t : t.slice(i, j);
};

/**
 * A `#anchor` (`#heading`, `#L12-L20`) after a file name, and a `:12`, `:12-20`
 * or `:12:3` line locator, name a place in the file, not a file.
 */
const stripLocator = (t: string): string => {
  const hash = t.indexOf("#");
  if (hash > 0 && EXT_RE.test(t.slice(0, hash))) t = t.slice(0, hash);
  return t.replace(/:\d+(?:-\d+)?(?::\d+)?$/, "");
};

export function promptTokens(text: string, home: string = homedir()): PromptTokens {
  const paths = new Set<string>();
  const files = new Set<string>();
  const links = new Map<string, WikiLinkToken>();

  for (const raw of text.match(URL_RE) ?? []) {
    let url: URL;
    try {
      // `&amp;` is an HTML-escaped `&`: unescaped, `amp;relPath` would be the key.
      url = new URL(raw.replace(TRAILING_RE, "").replace(/&amp;/g, "&"));
    } catch {
      continue;
    }
    if (url.protocol === "file:") {
      let p: string;
      try {
        p = decodeURIComponent(url.pathname);
      } catch {
        continue;
      }
      if (p.includes("/") && EXT_RE.test(p)) paths.add(p);
      continue;
    }
    const relPath = url.searchParams.get("relPath");
    if (relPath) {
      // `||`, not `??`: an empty `wiki=` names no wiki and falls back to `bot=`.
      const wiki = url.searchParams.get("wiki") || url.searchParams.get("bot") || null;
      links.set(JSON.stringify([wiki, relPath]), { wiki, relPath });
    }
  }

  // URLs are consumed above and blanked here, so their pieces are not read
  // again as paths (`localhost:3010/wiki` has a slash; `?relPath=` is encoded).
  // `a/…/b.md` elides the middle; dropping the `/` after `…` keeps the tail relative.
  for (const piece of text.replace(URL_RE, " ").replace(/…\//g, " ").split(SPLIT_RE)) {
    let t = stripLocator(bare(unwrap(bare(piece.replace(/^[@]+/, "")))));
    if (!t || t.includes("://")) continue;
    if (t.startsWith("~/")) t = `${home.replace(/\/$/, "")}/${t.slice(2)}`;
    if (t.includes("/")) {
      if (EXT_RE.test(t)) paths.add(t);
    } else if (FILE_RE.test(t) && !ABBREV_RE.test(t)) {
      files.add(t);
    }
  }

  return {
    paths: [...paths].slice(0, PROMPT_TOKENS_MAX),
    links: [...links.values()].slice(0, PROMPT_TOKENS_MAX),
    files: [...files].slice(0, PROMPT_TOKENS_MAX),
  };
}
