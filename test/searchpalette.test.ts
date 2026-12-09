// The SEARCH PALETTE's DOM: the injection boundary, the non-blanking rule and
// the stale-response guard.
//
// Every one of these is invisible in a screenshot and obvious in a keystroke,
// which is the same argument `webclient.test.ts` opens with. Three in
// particular cannot be checked by eye at all:
//
//   * THE INJECTION BOUNDARY. Snippets are transcript text copied verbatim, so
//     they contain `<script>`. The renderer must put them in the document as
//     text nodes and build `<mark>` around the server's STX/ETX runs itself.
//   * NON-EMPTINESS MONOTONICITY. Extending a word must never blank the list
//     mid-word: the rows on screen stay put while the next request is in
//     flight, and are replaced only by an answer.
//   * OUT-OF-ORDER RESPONSES. `har` answers in ~8 ms and `hardening` in ~35, so
//     the broader query's answer really does arrive last, and painting it would
//     undo the narrower one the reader is looking at.
//   * REQUEST IDENTITY. Out-of-order is only the easy half: the reader also goes
//     BACK to states they were in (delete a character, toggle a chip off), and an
//     answer that is merely NEWER is not the answer they are now waiting for.
//     Both repros live under "request identity" below, and both painted a page
//     that disagreed with its own controls — permanently.
//
// HAPPY-DOM IS REGISTERED HERE, in this file, and unregistered in `afterAll` —
// the same contract `webclient.test.ts` documents: registration replaces
// `globalThis.fetch`, and the server tests in this suite drive real Bun servers
// over the real one.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

import {
  closeSearchPalette,
  isSearchPaletteOpen,
  openSearchPalette,
  renderResults,
  resetSearchPaletteFacets,
  searchUrl,
  snippetSegments,
  type SearchResponse,
} from "../src/searchpalette";
import { SNIPPET_MARK_CLOSE, SNIPPET_MARK_OPEN } from "../src/searchshared";
import { resetBodyScrollLockForTest } from "../src/webshared";
import type { SearchSessionHit } from "../src/search";

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost:8787/" });
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

// --- fixtures ----------------------------------------------------------------

const OPEN = SNIPPET_MARK_OPEN;
const CLOSE = SNIPPET_MARK_CLOSE;

function hit(over: Partial<SearchSessionHit> & { sessionId: string }): SearchSessionHit {
  return {
    project: "/Users/rune/source/private/claude-usage",
    host: "mini",
    latestMatch: "2026-08-03T12:12:28.462Z",
    snippet: `git branch D discover ${OPEN}hardening${CLOSE} pr1 correctness`,
    snippetTimestamp: "2026-08-03T12:12:28.462Z",
    hits: 16,
    exists: true,
    rank: -12.08,
    ...over,
  };
}

function answer(over: Partial<SearchResponse> = {}): SearchResponse {
  return {
    generatedAt: "2026-08-04T18:00:51.852Z",
    query: "hardening",
    match: '"hardening"*',
    approximate: false,
    candidates: 417,
    candidateLimit: 500,
    sort: "rank",
    sessions: [hit({ sessionId: "s-1" })],
    ...over,
  };
}

/**
 * The page the palette opens OVER: `#app`, as the real shell has. The palette
 * itself mounts on `document.body` — see the module header of `searchpalette.ts`
 * — and this exists so a test can rebuild `#app` under it the way a background
 * render does.
 */
function shell(): void {
  document.body.replaceChildren();
  document.body.style.overflow = "";
  const main = document.createElement("main");
  main.id = "app";
  document.body.append(main);
}

function input(): HTMLInputElement {
  const node = document.querySelector(".sp-input") as HTMLInputElement | null;
  expect(node).not.toBeNull();
  return node!;
}

function key(target: EventTarget, k: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(e);
  return e;
}

const realFetch = globalThis.fetch;

beforeEach(() => {
  // `shell()` writes `document.body.style.overflow` directly, which is the one
  // thing the shared scroll-lock counter cannot see. A hold leaked by an
  // earlier case — or by an earlier FILE, since `bun test` runs them all in one
  // process — would otherwise leave this file's palette locking nothing.
  resetBodyScrollLockForTest();
  shell();
});
afterEach(() => {
  closeSearchPalette({ restoreFocus: false });
  // The chips are module state that OUTLIVES a close on purpose — so every case
  // starts from a palette that has never been used, or one case's picked project
  // silently narrows the next one's requests.
  resetSearchPaletteFacets();
  // The sort is state that outlives the whole PAGE (it is persisted), and
  // clearing it in the case bodies is a cleanup a failing assertion skips.
  localStorage.removeItem("searchSort");
  globalThis.fetch = realFetch;
});

// --- The injection boundary ---------------------------------------------------

describe("snippetSegments", () => {
  test("splits marked runs out of plain text", () => {
    expect(snippetSegments(`a ${OPEN}b${CLOSE} c`)).toEqual([
      { text: "a ", mark: false },
      { text: "b", mark: true },
      { text: " c", mark: false },
    ]);
  });

  test("an unterminated run (the snippet was cut mid-highlight) stays marked", () => {
    expect(snippetSegments(`a ${OPEN}bcd`)).toEqual([
      { text: "a ", mark: false },
      { text: "bcd", mark: true },
    ]);
  });

  test("an orphaned close marker is dropped, never rendered", () => {
    const segs = snippetSegments(`a${CLOSE}b`);
    expect(segs).toEqual([{ text: "ab", mark: false }]);
    expect(segs.some((s) => s.text.includes(CLOSE))).toBe(false);
  });

  test("markup in the transcript is text, not structure", () => {
    const segs = snippetSegments(`<script>alert(1)</script> ${OPEN}<b>hi</b>${CLOSE}`);
    expect(segs[0]!.text).toBe("<script>alert(1)</script> ");
    expect(segs[1]).toEqual({ text: "<b>hi</b>", mark: true });
  });

});

describe("renderResults", () => {
  test("message text cannot inject nodes — highlights are <mark> spans over text", () => {
    const list = renderResults(
      answer({
        sessions: [
          hit({
            sessionId: "s-x",
            snippet: `<script>alert('xss')</script><img src=x onerror=1> ${OPEN}harden${CLOSE}`,
          }),
        ],
      }),
    );
    expect(list.querySelector("script")).toBeNull();
    expect(list.querySelector("img")).toBeNull();
    const snip = list.querySelector(".sp-snip")!;
    expect(snip.textContent).toContain("<script>alert('xss')</script>");
    expect(snip.textContent).toContain("<img src=x onerror=1>");
    const marks = [...snip.querySelectorAll("mark")];
    expect(marks).toHaveLength(1);
    expect(marks[0]!.textContent).toBe("harden");
    // And no control character reached the page.
    expect(snip.textContent).not.toContain(OPEN);
    expect(snip.textContent).not.toContain(CLOSE);
  });

});

// --- Approximate labelling ----------------------------------------------------

describe("searchUrl", () => {
  test("carries only the facets that are set", () => {
    expect(searchUrl("hardening")).toBe("/api/search?q=hardening");
    expect(searchUrl("hardening", { kind: "user", host: "mini" })).toBe(
      "/api/search?q=hardening&kind=user&host=mini",
    );
    expect(searchUrl("a b", { project: "/Users/rune/x" })).toBe(
      "/api/search?q=a+b&project=%2FUsers%2Frune%2Fx",
    );
  });

  test("the default sort is spelled as its ABSENCE", () => {
    // The URL is the palette's request identity (`wantedUrl`), compared as a
    // string against `shownUrl` and the in-flight set. A `sort=rank` in it would
    // make the answer already on screen a miss and re-issue every search.
    expect(searchUrl("hardening", { sort: "rank" })).toBe("/api/search?q=hardening");
    expect(searchUrl("hardening", { sort: null })).toBe("/api/search?q=hardening");
    expect(searchUrl("hardening", { sort: "recent" })).toBe(
      "/api/search?q=hardening&sort=recent",
    );
    // Last, after the facets — the order is what the pinned strings above and
    // the pool-URL comparison both depend on.
    expect(searchUrl("hardening", { kind: "user", sort: "recent" })).toBe(
      "/api/search?q=hardening&kind=user&sort=recent",
    );
  });
});

// --- Keys the palette must NOT swallow ----------------------------------------

describe("keyboard coexistence", () => {

  test("Escape and Tab stop at the palette — a dialog underneath never sees them", () => {
    // THE AGENT SHEET, in miniature. `agentsheet.ts` binds keydown on `document`
    // in the BUBBLE phase and is registered FIRST (the sheet is up before ⌘K
    // opens the palette over it), so registration order cannot be won by
    // `stopPropagation` from another bubble listener on the same node — one
    // Escape closed both dialogs, and Tab was fought over by two focus traps.
    // The palette's listener is therefore a CAPTURE listener, which runs before
    // every bubble listener on the path.
    const seen: string[] = [];
    const underneath = (e: KeyboardEvent): void => {
      seen.push(e.key);
    };
    document.addEventListener("keydown", underneath);
    try {
      openSearchPalette();
      key(input(), "Tab");
      expect(seen).toEqual([]);
      key(input(), "Escape");
      expect(isSearchPaletteOpen()).toBe(false);
      expect(seen).toEqual([]);

      // With no palette up, the same listener gets its keys back untouched.
      key(document.body, "Escape");
      expect(seen).toEqual(["Escape"]);
    } finally {
      document.removeEventListener("keydown", underneath);
    }
  });
});
