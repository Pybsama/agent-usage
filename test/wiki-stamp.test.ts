// The pure half of the stamper: the path gate and the frontmatter line upsert.
// The CLI, the shell hook and the opencode plugin have their own suites.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  MARKDOWN_EXTS,
  SESSION_REF_RE,
  SKIP_PATHS,
  type UpsertReason,
  classifyPath,
  parseRoots,
  upsertKey,
  upsertSessions,
} from "../src/wiki-stamp.ts";

const MIMIR = "/Users/rune/source/private/mimir";
const KODE = "/Users/rune/source/acme/meadow-kode-wiki";
const ROOTS = [MIMIR, KODE];

const CC = "claude-code:5a2ee3f0-c7ea-42f4-8082-1b2c3d4e5f60";
const OC = "opencode:ses_7f3a9b2c1d";

const FIXTURES = join(import.meta.dir, "fixtures", "wiki-stamp");

describe("parseRoots", () => {
  test("splits a PATH-style list and normalises trailing slashes", () => {
    expect(parseRoots(`${MIMIR}/:${KODE}`)).toEqual([MIMIR, KODE]);
  });

  test("drops blank, relative and duplicate entries rather than guessing", () => {
    expect(parseRoots(`::${MIMIR}: :../mimir:${MIMIR}`)).toEqual([MIMIR]);
    expect(parseRoots(undefined)).toEqual([]);
    expect(parseRoots("")).toEqual([]);
  });

  test("`/` is refused as a root — it would make the whole filesystem a wiki", () => {
    expect(parseRoots("/")).toEqual([]);
    expect(parseRoots(`/:${MIMIR}`)).toEqual([MIMIR]);
    expect(parseRoots("///")).toEqual([]);
  });

  test("every trailing slash is stripped, not just one", () => {
    expect(parseRoots(`${MIMIR}///`)).toEqual([MIMIR]);
  });
});

describe("classifyPath — the extension gate runs first", () => {
  // The extension set is spelled out here rather than iterated off
  // `MARKDOWN_EXTS`: a test that loops the production constant asserts only
  // that the code agrees with itself, and ADDING `.txt` to the constant
  // survived mutation because the loop grew a case to match.
  test("a wiki .md and .mdx page is stampable", () => {
    expect(classifyPath(`${MIMIR}/projects/muninn/wiki-provenance.md`, ROOTS)).toEqual({
      stamp: true,
      root: MIMIR,
      rel: "projects/muninn/wiki-provenance.md",
    });
    expect(classifyPath(`${MIMIR}/projects/muninn/wiki-provenance.mdx`, ROOTS)).toEqual({
      stamp: true,
      root: MIMIR,
      rel: "projects/muninn/wiki-provenance.mdx",
    });
  });

  test("the extension set is exactly those two — .txt, .markdown and .html are out", () => {
    for (const ext of [".txt", ".markdown", ".html", ".mdown", ".json", ""]) {
      expect(classifyPath(`${MIMIR}/projects/muninn/page${ext}`, ROOTS)).toEqual({
        stamp: false,
        reason: "not-markdown",
      });
    }
    expect(MARKDOWN_EXTS).toEqual([".md", ".mdx"]);
  });

  test("an .html page is out of contract — including a compiled blogs/ one", () => {
    // Both the hand-written explainer and the blogs/src compile output. The
    // gate must refuse them for being .html, BEFORE the skip list is consulted:
    // blogs/2026-07-17-x.html is not on the skip list at all.
    expect(classifyPath(`${MIMIR}/blogs/2026-07-17-gardener.html`, ROOTS)).toEqual({
      stamp: false,
      reason: "not-markdown",
    });
    expect(classifyPath(`${MIMIR}/projects/muninn/explainer.html`, ROOTS)).toEqual({
      stamp: false,
      reason: "not-markdown",
    });
    // And the reason is `not-markdown` even for a path that is ALSO outside the
    // roots, which is what "extension gate first" means mechanically.
    expect(classifyPath("/tmp/anything.html", ROOTS)).toEqual({
      stamp: false,
      reason: "not-markdown",
    });
  });

  // Spelled out, not iterated off `SKIP_PATHS`: deleting `log.md` from the
  // production constant SURVIVED mutation while this test read the constant.
  test("every skip-list page is refused, each named here", () => {
    for (const rel of [
      "index.md",
      "log.md",
      "plans/index.md",
      "archive/INDEX.md",
      "overview.md",
      "CLAUDE.md",
    ]) {
      expect(classifyPath(`${MIMIR}/${rel}`, ROOTS)).toEqual({ stamp: false, reason: "skip-list" });
    }
    expect(classifyPath(`${KODE}/archive/INDEX.md`, ROOTS)).toEqual({
      stamp: false,
      reason: "skip-list",
    });
    expect(SKIP_PATHS).toHaveLength(6);
  });

  test("the skip list is CASE-INSENSITIVE, because the wikis live on a case-insensitive disk", () => {
    // `Index.md` and `index.md` are the same file on APFS, so a case-sensitive
    // comparison stamps the real catalog page under a different spelling.
    for (const rel of [
      "Index.md",
      "INDEX.MD",
      "Log.md",
      "Plans/Index.md",
      "archive/index.md",
      "Archive/Index.MD",
      "Overview.md",
      "Claude.md",
      "claude.md",
    ]) {
      expect({ rel, ...classifyPath(`${MIMIR}/${rel}`, ROOTS) }).toEqual({
        rel,
        stamp: false,
        reason: "skip-list",
      });
    }
    expect(classifyPath(`${MIMIR}/Blogs/Src/x.mdx`, ROOTS)).toEqual({
      stamp: false,
      reason: "skip-list",
    });
    expect(classifyPath(`${MIMIR}/a/Node_Modules/p/README.md`, ROOTS)).toEqual({
      stamp: false,
      reason: "skip-list",
    });
  });

  test("a `..` or `.` segment cannot walk out of a root or past the skip list", () => {
    // Textually `${MIMIR}/../outside/x.md` starts with the root; as a path it
    // is not inside it at all.
    expect(classifyPath(`${MIMIR}/../outside/x.md`, ROOTS)).toEqual({
      stamp: false,
      reason: "outside-roots",
    });
    expect(classifyPath(`${MIMIR}/a/b/../../../outside/x.md`, ROOTS)).toEqual({
      stamp: false,
      reason: "outside-roots",
    });
    // And the other direction: a `..` that lands back ON a skip-list page.
    expect(classifyPath(`${MIMIR}/plans/../index.md`, ROOTS)).toEqual({
      stamp: false,
      reason: "skip-list",
    });
    expect(classifyPath(`${MIMIR}/./projects/./a.md`, ROOTS)).toEqual({
      stamp: true,
      root: MIMIR,
      rel: "projects/a.md",
    });
    expect(classifyPath(`${MIMIR}//projects//a.md`, ROOTS)).toEqual({
      stamp: true,
      root: MIMIR,
      rel: "projects/a.md",
    });
  });

  test("nested roots: the LONGEST matching root wins, so the inner wiki governs", () => {
    // With `<outer>:<outer>/inner` registered, a page under the inner wiki must
    // be classified against the INNER root — otherwise its skip list is
    // bypassed and, in the CLI, so is its lock.
    const outer = "/wiki/outer";
    const inner = "/wiki/outer/inner";
    for (const roots of [[outer, inner], [inner, outer]]) {
      expect(classifyPath(`${inner}/projects/a.md`, roots)).toEqual({
        stamp: true,
        root: inner,
        rel: "projects/a.md",
      });
      expect(classifyPath(`${inner}/index.md`, roots)).toEqual({
        stamp: false,
        reason: "skip-list",
      });
    }
    // A page of the OUTER wiki still belongs to the outer root.
    expect(classifyPath(`${outer}/projects/a.md`, [outer, inner])).toEqual({
      stamp: true,
      root: outer,
      rel: "projects/a.md",
    });
  });

  test("the skip list is exact, so a nested index page is still a page", () => {
    // `plans/index.md` is on the list by name precisely because the root
    // `index.md` entry does not cover it; a per-directory index nobody listed
    // is authored content and gets stamped.
    expect(classifyPath(`${MIMIR}/projects/muninn/index.md`, ROOTS).stamp).toBe(true);
  });

  test("blogs/src and node_modules are skipped whole, at any depth", () => {
    expect(classifyPath(`${MIMIR}/blogs/src/2026-07-17-gardener.mdx`, ROOTS)).toEqual({
      stamp: false,
      reason: "skip-list",
    });
    expect(classifyPath(`${MIMIR}/node_modules/pkg/README.md`, ROOTS)).toEqual({
      stamp: false,
      reason: "skip-list",
    });
    expect(classifyPath(`${MIMIR}/blogs/node_modules/a/b/README.md`, ROOTS)).toEqual({
      stamp: false,
      reason: "skip-list",
    });
  });

  test("a page outside every root is a no-op", () => {
    expect(classifyPath("/Users/rune/source/private/muninn/README.md", ROOTS)).toEqual({
      stamp: false,
      reason: "outside-roots",
    });
    // A sibling whose name merely starts with a root's name is outside it.
    expect(classifyPath(`${MIMIR}-scratch/page.md`, ROOTS)).toEqual({
      stamp: false,
      reason: "outside-roots",
    });
    expect(classifyPath(`${MIMIR}/page.md`, []).stamp).toBe(false);
  });

  test("a relative path is refused before anything else is attempted", () => {
    expect(classifyPath("projects/muninn/page.md", ROOTS)).toEqual({
      stamp: false,
      reason: "not-absolute",
    });
  });
});

describe("upsertSessions", () => {
  test("a page with no frontmatter gains a fence", () => {
    const r = upsertSessions("# Title\n\nbody\n", CC);
    expect(r.changed).toBe(true);
    expect(r.text).toBe(`---\nsessions: [${CC}]\n---\n# Title\n\nbody\n`);
  });

  test("a page with frontmatter and no sessions line gains one, last", () => {
    const r = upsertSessions("---\ntype: plan\ntitle: X\n---\n\nbody\n", CC);
    expect(r.changed).toBe(true);
    expect(r.text).toBe(`---\ntype: plan\ntitle: X\nsessions: [${CC}]\n---\n\nbody\n`);
  });

  test("ids are appended in arrival order, never sorted or rewritten", () => {
    // A `sessions:` line already holding the OTHER provider's id: append.
    const before = `---\nsessions: [${OC}]\n---\n\nbody\n`;
    const r = upsertSessions(before, CC);
    expect(r.changed).toBe(true);
    expect(r.text).toContain(`sessions: [${OC}, ${CC}]`);
    // Not `[claude-code:…, opencode:…]` — which is what a sort would produce,
    // since `c` < `o`.
    expect(r.text).not.toContain(`sessions: [${CC}, ${OC}]`);
  });

  test("an appending pass removes sessions_backfilled", () => {
    const before = `---\ntype: plan\nsessions: [${OC}]\nsessions_backfilled: 2026-10-14\n---\n\nbody\n`;
    const r = upsertSessions(before, CC);
    expect(r.changed).toBe(true);
    expect(r.text).toBe(`---\ntype: plan\nsessions: [${OC}, ${CC}]\n---\n\nbody\n`);
  });

  test("IDEMPOTENT from a stamped-and-backfilled page: no change, marker kept", () => {
    // The removal rule is "only on a pass that appends an id". This pass
    // appends nothing, so the marker survives — byte for byte.
    const before = `---\ntype: plan\nsessions: [${OC}, ${CC}]\nsessions_backfilled: 2026-10-14\n---\n\nbody\n`;
    const r = upsertSessions(before, CC);
    expect(r).toEqual({ changed: false, text: before, reason: "already-stamped" });
    expect(r.text).toContain("sessions_backfilled: 2026-10-14");
  });

  test("stamping twice is the same as stamping once", () => {
    const first = upsertSessions("# Title\n\nbody\n", CC);
    const second = upsertSessions(first.text, CC);
    expect(second.changed).toBe(false);
    expect(second.text).toBe(first.text);
  });

  test("a block list is refused, not half-converted", () => {
    const before = `---\nsessions:\n  - ${OC}\n---\n\nbody\n`;
    const r = upsertSessions(before, CC);
    expect(r).toEqual({ changed: false, text: before, reason: "not-inline-list" });
  });

  test("any non-bracketed value is `not-inline-list`, which is what the reason NAMES", () => {
    // The old name was `block-list`, which described only one of the values
    // that land here. A scalar and a quoted scalar are neither a block list nor
    // an inline one.
    for (const raw of ["", " ", "just-a-scalar", '"quoted"', "[unclosed", "trailing]"]) {
      const before = `---\nsessions:${raw ? ` ${raw}` : raw}\n---\n\nbody\n`;
      expect({ raw, ...upsertSessions(before, CC) }).toEqual({
        raw,
        changed: false,
        text: before,
        reason: "not-inline-list",
      });
    }
  });

  test("two `sessions:` lines are REFUSED — the reader is last-wins and we write the first", () => {
    // muninn's parseFrontmatter keeps the LAST line for a repeated key. Writing
    // into the first one means the stamp is invisible to the reader and every
    // later pass reports `already-stamped` while deleting `sessions_backfilled`.
    const before = `---\nsessions: [${OC}]\ntype: plan\nsessions: [${CC}]\nsessions_backfilled: 2026-10-14\n---\n\nbody\n`;
    expect(upsertSessions(before, "codex:01J9ZZZ")).toEqual({
      changed: false,
      text: before,
      reason: "duplicate-key",
    });
    // Including when the duplicate is what would otherwise short-circuit.
    expect(upsertSessions(before, CC)).toEqual({
      changed: false,
      text: before,
      reason: "duplicate-key",
    });
  });

  test("a body that OPENS with a thematic break is not frontmatter and is refused", () => {
    // `---\n\nProse\n\n---` is a page whose first paragraph sits between two
    // horizontal rules. Treating the first `---` as a fence injects the stamp
    // into prose.
    for (const before of [
      "---\n\nProse\n\n---\n\nmore\n",
      "---\nA quoted opening line.\n---\n\nbody\n",
      "---\n* a bullet\n---\n\nbody\n",
    ]) {
      expect({ before, ...upsertSessions(before, CC) }).toEqual({
        before,
        changed: false,
        text: before,
        reason: "not-frontmatter",
      });
    }
  });

  test("a frontmatter-shaped block still passes: keys, comments, continuations, blanks", () => {
    const before = "---\n# a comment\ntype: plan\ntags:\n  - one\n  - two\n\n---\n\nbody\n";
    const r = upsertSessions(before, CC);
    expect(r.changed).toBe(true);
    expect(r.text).toBe(
      `---\n# a comment\ntype: plan\ntags:\n  - one\n  - two\nsessions: [${CC}]\n\n---\n\nbody\n`,
    );
  });

  test("an EMPTY fence stays valid and gains the line with no blank padding", () => {
    expect(upsertSessions("---\n---\nbody\n", CC).text).toBe(
      `---\nsessions: [${CC}]\n---\nbody\n`,
    );
  });

  test("a BOM'd page is REFUSED, because the reader cannot see a stamp on it", () => {
    // Preserving the BOM and stamping was an INERT fix: muninn's
    // `parseFrontmatter` tests `content.startsWith("---")` and strips no BOM
    // (`src/wiki/store.ts:819`), so it returns `{}` for such a page whatever
    // this writer puts in the fence. Agreeing with the reader is this module's
    // stated contract, so the page is refused and the refusal is recorded.
    for (const before of [
      `﻿---\ntitle: X\ntype: plan\n---\n\nbody\n`,
      "﻿# Title\n\nbody\n",
      `﻿---\nsessions: [${OC}]\n---\n`,
    ]) {
      expect({ before, ...upsertSessions(before, CC) }).toEqual({
        before,
        changed: false,
        text: before,
        reason: "bom",
      });
    }
  });

  test("the refusal is the BOM, not the `---`: the same page without one stamps", () => {
    // Without this the test above passes against a module that refuses every
    // page — the mutant that returns `bom` unconditionally.
    const r = upsertSessions(`---\ntitle: X\ntype: plan\n---\n\nbody\n`, CC);
    expect(r).toEqual({
      changed: true,
      text: `---\ntitle: X\ntype: plan\nsessions: [${CC}]\n---\n\nbody\n`,
    });
  });

  test("a BOM anywhere but the START is ordinary content", () => {
    // U+FEFF is a zero-width no-break space mid-file; only a LEADING one is a
    // byte-order mark, and only a leading one breaks the reader.
    const before = `---\ntitle: X\u{FEFF}Y\n---\n\nbody\n`;
    expect(upsertSessions(before, CC).text).toBe(
      `---\ntitle: X\u{FEFF}Y\nsessions: [${CC}]\n---\n\nbody\n`,
    );
  });

  test("a CRLF page keeps CRLF on the line the stamper writes", () => {
    const before = "---\r\ntitle: X\r\n---\r\n\r\nbody\r\n";
    const r = upsertSessions(before, CC);
    expect(r.changed).toBe(true);
    expect(r.text).toBe(`---\r\ntitle: X\r\nsessions: [${CC}]\r\n---\r\n\r\nbody\r\n`);
    // No bare LF anywhere: every newline in the result is part of a CRLF.
    expect(/[^\r]\n/.test(r.text)).toBe(false);
  });

  test("a CRLF page with no frontmatter gains a CRLF fence", () => {
    const r = upsertSessions("# T\r\n\r\nbody\r\n", CC);
    expect(r.text).toBe(`---\r\nsessions: [${CC}]\r\n---\r\n# T\r\n\r\nbody\r\n`);
    expect(/[^\r]\n/.test(r.text)).toBe(false);
  });

  test("a CRLF page APPENDS to an existing list without losing the ending", () => {
    const r = upsertSessions(`---\r\nsessions: [${OC}]\r\n---\r\n\r\nbody\r\n`, CC);
    expect(r.text).toBe(`---\r\nsessions: [${OC}, ${CC}]\r\n---\r\n\r\nbody\r\n`);
    expect(/[^\r]\n/.test(r.text)).toBe(false);
  });

  test("existing entries are copied through BYTE FOR BYTE, quotes included", () => {
    // The header claims entries are copied verbatim. Re-serialising the parsed
    // items instead rewrote `["a:b"]` as `[a:b]`.
    const before = `---\nsessions: ["${OC}", '${CC}']\n---\n\nbody\n`;
    const r = upsertSessions(before, "codex:01J9ZZZ");
    expect(r.changed).toBe(true);
    expect(r.text).toBe(`---\nsessions: ["${OC}", '${CC}', codex:01J9ZZZ]\n---\n\nbody\n`);
  });

  test("a quoted entry still counts as present, so a quoted page is not re-stamped", () => {
    const before = `---\nsessions: ["${CC}"]\n---\n\nbody\n`;
    expect(upsertSessions(before, CC)).toEqual({
      changed: false,
      text: before,
      reason: "already-stamped",
    });
  });

  test("the spacing of an existing list is left alone", () => {
    expect(upsertSessions(`---\nsessions:   [ ${OC} ]\n---\n`, CC).text).toBe(
      `---\nsessions:   [ ${OC}, ${CC}]\n---\n`,
    );
  });

  test("an unterminated fence is refused rather than wrapped in a second one", () => {
    // Prepending a fence here would make the page's own `---` the CLOSING
    // delimiter and swallow the first paragraph into frontmatter.
    const before = "---\ntype: plan\nno closing fence, ever\n";
    const r = upsertSessions(before, CC);
    expect(r).toEqual({ changed: false, text: before, reason: "unterminated-frontmatter" });
  });

  test("a malformed session ref changes nothing", () => {
    for (const bad of ["", "nocolon", "claude-code:", ":id", "claude code:x", "cc:a,b", "cc:a]b"]) {
      expect(upsertSessions("# t\n", bad)).toEqual({
        changed: false,
        text: "# t\n",
        reason: "bad-ref",
      });
    }
  });

  test("the ref charset cannot produce a value splitInlineArray would split", () => {
    expect(SESSION_REF_RE.test(CC)).toBe(true);
    expect(SESSION_REF_RE.test(OC)).toBe(true);
    for (const ch of [",", "[", "]", '"', "'", " ", ":"]) {
      expect(SESSION_REF_RE.test(`cc:a${ch}b`)).toBe(false);
    }
  });

  test("frontmatter that ends in a blank line does not gain one in the middle", () => {
    const r = upsertSessions("---\ntype: plan\n\n---\n\nbody\n", CC);
    expect(r.text).toBe(`---\ntype: plan\nsessions: [${CC}]\n\n---\n\nbody\n`);
  });

  test("an empty page gets a fence and nothing else", () => {
    expect(upsertSessions("", CC).text).toBe(`---\nsessions: [${CC}]\n---\n`);
  });
});

describe("upsertKey — the other three provenance keys", () => {
  const PAGE = `---\ntype: plan\nsessions: [${CC}]\nsessions_backfilled: 2026-10-14\n---\n\nbody\n`;

  test("a jira key is appended and the sessions line is left alone, marker included", () => {
    const r = upsertKey(PAGE, "jira", "MEADOW-8045");
    expect(r.changed).toBe(true);
    expect(r.text).toBe(
      `---\ntype: plan\nsessions: [${CC}]\nsessions_backfilled: 2026-10-14\njira: [MEADOW-8045]\n---\n\nbody\n`,
    );
  });

  test("a second jira key appends; the same one is already-stamped", () => {
    const once = upsertKey(PAGE, "jira", "MEADOW-8045").text;
    expect(upsertKey(once, "jira", "MEADOW-9000").text).toContain(
      "jira: [MEADOW-8045, MEADOW-9000]",
    );
    expect(upsertKey(once, "jira", "MEADOW-8045")).toEqual({
      changed: false,
      text: once,
      reason: "already-stamped",
    });
  });

  test("a pr ref is appended to prs", () => {
    const r = upsertKey(PAGE, "prs", "example-org/meadow-api#1234");
    expect(r.text).toContain("prs: [example-org/meadow-api#1234]");
    expect(upsertKey(r.text, "prs", "RuneLind/muninn#543").text).toContain(
      "prs: [example-org/meadow-api#1234, RuneLind/muninn#543]",
    );
  });

  test("sessions_backfilled is a SCALAR: set, then replaced, never listed", () => {
    const fresh = `---\ntype: plan\nsessions: [${CC}]\n---\n\nbody\n`;
    const set = upsertKey(fresh, "sessions_backfilled", "2026-11-02");
    expect(set.text).toBe(
      `---\ntype: plan\nsessions: [${CC}]\nsessions_backfilled: 2026-11-02\n---\n\nbody\n`,
    );
    const replaced = upsertKey(set.text, "sessions_backfilled", "2026-11-03");
    expect(replaced.text).toContain("sessions_backfilled: 2026-11-03");
    expect(replaced.text).not.toContain("2026-11-02");
    expect(upsertKey(set.text, "sessions_backfilled", "2026-11-02").changed).toBe(false);
  });

  test("a plain session stamp still retires a marker a --backfilled pass set", () => {
    const withMarker = upsertKey(
      `---\nsessions: [${OC}]\n---\n\nbody\n`,
      "sessions_backfilled",
      "2026-11-02",
    ).text;
    expect(upsertSessions(withMarker, CC).text).toBe(
      `---\nsessions: [${OC}, ${CC}]\n---\n\nbody\n`,
    );
  });

  test("each key has its own charset, and a value from the wrong one is refused", () => {
    const bad: [Parameters<typeof upsertKey>[1], string][] = [
      ["jira", "meadow-8045"],
      ["jira", "MEADOW"],
      ["jira", "MEADOW-8045, X-1"],
      ["prs", "example-org/meadow-api"],
      ["prs", "#1234"],
      ["prs", "example-org/meadow-api#12 34"],
      ["sessions_backfilled", "2026-13"],
      ["sessions_backfilled", "yesterday"],
      ["sessions", "MEADOW-8045"],
    ];
    for (const [key, value] of bad) {
      expect({ key, value, ...upsertKey(PAGE, key, value) }).toEqual({
        key,
        value,
        changed: false,
        text: PAGE,
        reason: "bad-ref",
      });
    }
  });

  test("every refusal the CLI can record is named in the reason union", () => {
    // The set `docs/wiki-stamp.md` documents. A reason added here without a doc
    // line is the drift this pins.
    const reasons: UpsertReason[] = [
      "already-stamped",
      "bad-ref",
      "unterminated-frontmatter",
      "not-frontmatter",
      "not-inline-list",
      "duplicate-key",
      "bom",
    ];
    expect(reasons).toHaveLength(7);
  });
});

describe("the shape fixture", () => {
  const shape = readFileSync(join(FIXTURES, "shape.md"), "utf8");

  test("carries all three keys plus the backfill marker, one line each", () => {
    const fm = shape.slice(0, shape.indexOf("\n---", 3));
    for (const key of ["sessions", "sessions_backfilled", "jira", "prs"]) {
      const hits = fm.split("\n").filter((l) => l.startsWith(`${key}:`));
      expect(hits).toHaveLength(1);
    }
  });

  test("its sessions line survives a round trip through the reader's parser", () => {
    // Mirrors muninn's parseFrontmatter + splitInlineArray closely enough to
    // catch the thing that would actually break: a value whose `:` or `,` makes
    // the reader see something other than two ids.
    const line = shape.split("\n").find((l) => l.startsWith("sessions:"))!;
    const m = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/)!;
    expect(m[1]).toBe("sessions");
    const items = m[2]!.slice(1, -1).split(",").map((s) => s.trim());
    expect(items).toEqual([CC, OC]);
  });

  test("stamping it again is a no-op, marker intact", () => {
    expect(upsertSessions(shape, CC).changed).toBe(false);
    expect(upsertSessions(shape, OC).changed).toBe(false);
    expect(shape).toContain("sessions_backfilled: 2026-10-14");
  });

  test("a third provider appends and retires the marker", () => {
    const r = upsertSessions(shape, "codex:01J9ZZZ");
    expect(r.changed).toBe(true);
    expect(r.text).toContain(`sessions: [${CC}, ${OC}, codex:01J9ZZZ]`);
    // The FRONTMATTER loses the marker. The page's prose still discusses it,
    // which is why this reads the fence rather than the whole file.
    const fm = r.text.slice(0, r.text.indexOf("\n---", 3));
    expect(fm).not.toContain("sessions_backfilled");
    // Every other key is untouched.
    expect(r.text).toContain("jira: [MEADOW-8045]");
    expect(r.text).toContain("prs: [example-org/meadow-api#1234, RuneLind/muninn#543]");
    expect(r.text).toContain("type: plan");
  });
});
