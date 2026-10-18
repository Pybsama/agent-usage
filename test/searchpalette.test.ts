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
  hitsLabel,
  isSearchPaletteOpen,
  matchesLabel,
  openSearchPalette,
  renderResults,
  resetSearchPaletteFacets,
  searchUrl,
  snippetSegments,
  SEARCH_DEBOUNCE_MS,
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

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Past the debounce, plus a turn for the response to be applied. */
const settle = (): Promise<void> => sleep(SEARCH_DEBOUNCE_MS + 30);

function input(): HTMLInputElement {
  const node = document.querySelector(".sp-input") as HTMLInputElement | null;
  expect(node).not.toBeNull();
  return node!;
}

/** Type into the field the way a keystroke does — value, then an `input` event. */
function type(text: string): void {
  const field = input();
  field.value = text;
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

function rows(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(".sp-row")];
}

function chipLabels(): string[] {
  return [...document.querySelectorAll(".sp-chip")].map((c) => c.textContent ?? "");
}

/** The chip on screen NOW — the row is rebuilt on every pick, so never hold one. */
function chipNamed(label: string): HTMLElement {
  const node = [...document.querySelectorAll<HTMLElement>(".sp-chip")].find(
    (c) => c.textContent === label,
  );
  if (!node) throw new Error(`no chip “${label}” — have ${chipLabels().join(", ")}`);
  return node;
}

function emptyText(): string {
  return document.querySelector(".sp-empty")?.textContent ?? "";
}

function statusText(): string {
  return document.querySelector(".sp-status")?.textContent ?? "";
}

function key(target: EventTarget, k: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(e);
  return e;
}

function projects(): string[] {
  return [...document.querySelectorAll(".sp-row .sp-project")].map((n) => n.textContent ?? "");
}

/**
 * A `fetch` stub that hands back a deferred per URL, so a test can decide the
 * ORDER two in-flight requests answer in.
 */
function deferredFetch(): {
  calls: string[];
  pendingCount: () => number;
  resolve: (urlPart: string, body: SearchResponse) => void;
  reject: (urlPart: string, status: number) => void;
} {
  // A QUEUE PER URL, not one slot: the same URL can legitimately be out twice
  // (the reader deleted back to a query whose first request is still in flight,
  // and the palette re-issued it), and a Map of single resolvers silently
  // dropped the first one — which is the very case these tests exist to pin.
  const pending = new Map<string, ((r: Response) => void)[]>();
  const calls: string[] = [];
  // @ts-expect-error — the stub only implements what `getJSON` uses.
  globalThis.fetch = (url: string) => {
    const key = String(url);
    calls.push(key);
    return new Promise<Response>((res) => {
      const q = pending.get(key);
      if (q) q.push(res);
      else pending.set(key, [res]);
    });
  };
  /** Exact URL wins; otherwise the ONE substring match — an ambiguous part is a
   *  test asking for a request it cannot name, and answers the wrong one. */
  const find = (part: string): ((r: Response) => void) => {
    const keys = pending.has(part) ? [part] : [...pending.keys()].filter((k) => k.includes(part));
    if (!keys.length) throw new Error(`no request in flight matching ${part}: ${calls.join(", ")}`);
    if (keys.length > 1) throw new Error(`ambiguous: ${part} matches ${keys.join(", ")}`);
    const q = pending.get(keys[0]!)!;
    const r = q.shift()!;
    if (!q.length) pending.delete(keys[0]!);
    return r;
  };
  return {
    calls,
    pendingCount: () => [...pending.values()].reduce((n, q) => n + q.length, 0),
    resolve: (part, body) =>
      find(part)(new Response(JSON.stringify(body), { status: 200 })),
    reject: (part, status) => find(part)(new Response("nope", { status })),
  };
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

  test("a snippet with no markers is one plain run", () => {
    expect(snippetSegments("plain")).toEqual([{ text: "plain", mark: false }]);
    expect(snippetSegments("")).toEqual([]);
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

  test("an existing session is a link into the drill-down", () => {
    const list = renderResults(answer({ sessions: [hit({ sessionId: "abc-123" })] }));
    const row = list.querySelector(".sp-row")!;
    expect(row.tagName).toBe("A");
    expect(row.getAttribute("href")).toBe("#/session/abc-123");
    expect(row.querySelector(".sp-nodata")).toBeNull();
  });

  test("exists:false is NOT a link and says why", () => {
    const list = renderResults(
      answer({ sessions: [hit({ sessionId: "ghost", exists: false })] }),
    );
    const row = list.querySelector(".sp-row")!;
    expect(row.tagName).not.toBe("A");
    expect(row.getAttribute("href")).toBeNull();
    expect(row.getAttribute("aria-disabled")).toBe("true");
    expect(row.querySelector(".sp-nodata")!.textContent).toBe("no usage data");
  });

  test("the quoted line carries its own date when it is not the row's", () => {
    const same = renderResults(answer({ sessions: [hit({ sessionId: "a" })] }));
    expect(same.querySelector(".sp-snip-date")).toBeNull();
    const differs = renderResults(
      answer({
        sessions: [
          hit({ sessionId: "b", snippetTimestamp: "2026-07-02T11:16:27.358Z" }),
        ],
      }),
    );
    expect(differs.querySelector(".sp-snip-date")).not.toBeNull();
  });

  test("an empty answer with a reason shows the reason, not 'no results'", () => {
    const list = renderResults(
      answer({ sessions: [], query: "ha", reason: "q must be at least 3 characters" }),
    );
    expect(list.querySelector(".sp-empty")!.textContent).toBe(
      "q must be at least 3 characters",
    );
  });
});

// --- Approximate labelling ----------------------------------------------------

describe("hit counts", () => {
  test("an exact answer counts exactly", () => {
    expect(hitsLabel(16, false)).toBe("16 hits");
    expect(hitsLabel(1, false)).toBe("1 hit");
    expect(matchesLabel(answer({ candidates: 417 }))).toBe("417 matching lines");
  });

  test("an approximate answer is a floor, capped at the candidate limit", () => {
    expect(hitsLabel(16, true)).toBe("16+ hits");
    expect(matchesLabel(answer({ approximate: true, candidates: 500 }))).toBe(
      "500+ matching lines — ranked the newest 500",
    );
    // Not "ranked" when it wasn't: under `sort=recent` the same capped window
    // was ordered by date, and calling that a ranking claims the top row won on
    // relevance.
    expect(
      matchesLabel(answer({ approximate: true, candidates: 500, sort: "recent" })),
    ).toBe("500+ matching lines — took the newest 500");
  });

  test("the rows say so too", () => {
    const list = renderResults(answer({ approximate: true, candidates: 500 }));
    expect(list.querySelector(".sp-hits")!.textContent).toBe("16+ hits");
  });
});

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

// --- The live palette ---------------------------------------------------------

describe("the palette", () => {
  test("opens onto document.body, locks the page, and closes back", () => {
    openSearchPalette();
    expect(isSearchPaletteOpen()).toBe(true);
    // BODY, not `#app` — see the module header. A route render replaces `#app`,
    // and a palette parented there is destroyed by any such render that is not a
    // navigation.
    expect(document.querySelector("#app .sp-palette")).toBeNull();
    expect(document.body.querySelector(":scope > .sp-palette")).not.toBeNull();
    expect(document.body.style.overflow).toBe("hidden");
    closeSearchPalette();
    expect(isSearchPaletteOpen()).toBe(false);
    expect(document.querySelector(".sp-palette")).toBeNull();
    expect(document.body.style.overflow).toBe("");
  });

  test("an #app rebuild under an open palette leaves it alone", async () => {
    // THE BOOTSTRAP RACE, reproduced in headless Chrome before this test existed:
    // press the header button while the first `renderRoute` is still awaiting its
    // fetches, and the render's `app.replaceChildren` used to wipe the palette
    // node while `paletteRoot` stayed set — a detached input to type into, and a
    // permanently-true `isSearchPaletteOpen()` that gates the 60 s refresh off.
    const f = deferredFetch();
    openSearchPalette();
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    document.getElementById("app")!.replaceChildren(document.createElement("div"));
    f.resolve("q=hardening", answer());
    await sleep(5);
    expect(isSearchPaletteOpen()).toBe(true);
    expect(document.querySelector(".sp-input")).not.toBeNull();
    expect(rows()).toHaveLength(1);
  });

  test("Escape closes it", () => {
    openSearchPalette();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(isSearchPaletteOpen()).toBe(false);
  });

  test("Escape stops at the palette — window never sees it", () => {
    // `webclient.ts` binds Escape on WINDOW to collapse an expanded panel, and
    // window is the last hop of the bubble path: it runs AFTER the palette has
    // closed itself, so an `isSearchPaletteOpen()` guard there reads false and
    // collapses the panel behind the scrim. The palette must stop the event, not
    // merely handle it. (Reproduced in headless Chrome on the real page before
    // this test existed: one Escape closed the palette AND the expanded panel.)
    const seen: string[] = [];
    const spy = (): void => {
      seen.push("window");
    };
    window.addEventListener("keydown", spy);
    try {
      openSearchPalette();
      input().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(isSearchPaletteOpen()).toBe(false);
      expect(seen).toEqual([]);
      // Only Escape is claimed: ⌘K while the palette is open must still reach
      // the window binding that re-focuses it.
      openSearchPalette();
      input().dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }),
      );
      expect(seen).toEqual(["window"]);
    } finally {
      window.removeEventListener("keydown", spy);
    }
  });

  test("a query below the floor is never sent", async () => {
    const f = deferredFetch();
    openSearchPalette();
    type("h");
    await settle();
    type("ha");
    await settle();
    expect(f.calls).toEqual([]);
    type("har");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toContain("q=har");
  });

  test("keystrokes inside the debounce window make ONE request", async () => {
    const f = deferredFetch();
    openSearchPalette();
    type("har");
    type("hard");
    type("harde");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    expect(f.calls).toEqual(["/api/search?q=harde"]);
  });

  test("extending a word never blanks the rows mid-flight", async () => {
    const f = deferredFetch();
    openSearchPalette();

    type("har");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve("q=har", answer({ query: "har", sessions: [hit({ sessionId: "a" })] }));
    await sleep(5);
    expect(rows()).toHaveLength(1);

    // The next word's request goes out and STAYS out: nothing on screen moves
    // while it is in flight.
    type("harde");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    expect(f.calls).toHaveLength(2);
    expect(rows()).toHaveLength(1);

    // A third keystroke on top of the second, still with nothing answered.
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    expect(rows()).toHaveLength(1);

    f.resolve(
      "q=hardening",
      answer({
        query: "hardening",
        sessions: [hit({ sessionId: "a" }), hit({ sessionId: "b" })],
      }),
    );
    await sleep(5);
    expect(rows()).toHaveLength(2);
  });

  test("an overtaken response never repaints over a newer one", async () => {
    const f = deferredFetch();
    openSearchPalette();

    type("har");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    expect(f.calls).toHaveLength(2);

    // The NARROW query answers first...
    f.resolve(
      "q=hardening",
      answer({
        query: "hardening",
        sessions: [hit({ sessionId: "narrow", project: "/x/narrow" })],
      }),
    );
    await sleep(5);
    expect(projects()).toEqual(["narrow"]);

    // ...and the broad one, issued earlier, lands late. It is dropped.
    f.resolve(
      "q=har",
      answer({
        query: "har",
        sessions: [hit({ sessionId: "broad", project: "/x/broad" })],
      }),
    );
    await sleep(5);
    expect(projects()).toEqual(["narrow"]);
  });

  test("a failed search keeps the rows and says so", async () => {
    const f = deferredFetch();
    openSearchPalette();
    type("har");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve("q=har", answer({ query: "har", sessions: [hit({ sessionId: "a" })] }));
    await sleep(5);
    expect(rows()).toHaveLength(1);

    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.reject("q=hardening", 503);
    await sleep(5);
    expect(rows()).toHaveLength(1);
    const status = document.querySelector(".sp-status")!;
    expect(status.textContent).toContain("Search failed");
    expect(status.className).toContain("sp-status-warn");
  });

  test("deleting back under the floor clears the list", async () => {
    const f = deferredFetch();
    openSearchPalette();
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve("q=hardening", answer());
    await sleep(5);
    expect(rows()).toHaveLength(1);

    type("ha");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    expect(rows()).toHaveLength(0);
    expect(document.querySelector(".sp-empty")!.textContent).toContain("at least 3");
  });

  test("clicking a result opens the drill-down and closes the palette", async () => {
    const f = deferredFetch();
    location.hash = "";
    openSearchPalette();
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve("q=hardening", answer({ sessions: [hit({ sessionId: "abc-123" })] }));
    await sleep(5);

    const row = rows()[0]!;
    row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(location.hash).toBe("#/session/abc-123");
    expect(isSearchPaletteOpen()).toBe(false);
    expect(document.body.style.overflow).toBe("");
    location.hash = "";
  });

  test("Enter opens the selected row; a session with no usage data does not", async () => {
    const f = deferredFetch();
    location.hash = "";
    openSearchPalette();
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve(
      "q=hardening",
      answer({
        sessions: [hit({ sessionId: "ghost", exists: false }), hit({ sessionId: "real" })],
      }),
    );
    await sleep(5);

    // Selection starts on the first row, which is the ghost.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(location.hash).toBe("");
    expect(isSearchPaletteOpen()).toBe(true);
    expect(document.querySelector(".sp-status")!.textContent).toContain("no usage rows");

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(location.hash).toBe("#/session/real");
    location.hash = "";
  });

  test("facet chips are built from the results and narrow the next request", async () => {
    const f = deferredFetch();
    openSearchPalette();
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve(
      "q=hardening",
      answer({
        sessions: [
          hit({ sessionId: "a", project: "/x/alpha", host: "mini" }),
          hit({ sessionId: "b", project: "/x/beta", host: "macpro" }),
        ],
      }),
    );
    await sleep(5);

    const chips = [...document.querySelectorAll(".sp-chip")].map((c) => c.textContent);
    expect(chips).toContain("alpha");
    expect(chips).toContain("beta");
    expect(chips).toContain("macpro");
    expect(chips).toContain("assistant");
    // `user` rows hold peer messages too, and the chip says so.
    expect(chipNamed("user").title).toBe("Only text you typed, and messages another session sent");

    const alpha = [...document.querySelectorAll<HTMLElement>(".sp-chip")].find(
      (c) => c.textContent === "alpha",
    )!;
    alpha.click();
    await sleep(5);
    expect(f.calls[f.calls.length - 1]).toBe(
      "/api/search?q=hardening&project=%2Fx%2Falpha",
    );
    // The chip row is rebuilt on every pick, so the pressed state is read off
    // the node that is now on screen — `alpha` above is the detached one.
    const alphaNow = [...document.querySelectorAll<HTMLElement>(".sp-chip")].find(
      (c) => c.textContent === "alpha",
    )!;
    expect(alphaNow.getAttribute("aria-pressed")).toBe("true");
    // And the pool it came from survives the narrowing that hid its siblings —
    // otherwise there would be no chip left to click to get back.
    expect([...document.querySelectorAll(".sp-chip")].map((c) => c.textContent)).toContain(
      "beta",
    );
  });

  test("the sort chips reorder the answer and say so", async () => {
    const f = deferredFetch();
    openSearchPalette();
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve("q=hardening", answer());
    await sleep(5);
    // The default is pressed before anything is clicked: one of the two is
    // always on, since there is no unsorted state to reach.
    expect(chipLabels()).toContain("best match");
    expect(chipNamed("best match").getAttribute("aria-pressed")).toBe("true");
    expect(chipNamed("newest").getAttribute("aria-pressed")).toBe("false");

    chipNamed("newest").click();
    await sleep(5);
    expect(f.calls).toContain("/api/search?q=hardening&sort=recent");

    f.resolve("sort=recent", answer({ sort: "recent", sessions: [hit({ sessionId: "s-1" })] }));
    await sleep(5);
    expect(chipNamed("newest").getAttribute("aria-pressed")).toBe("true");
    expect(chipNamed("best match").getAttribute("aria-pressed")).toBe("false");
    // The status line names the order, because the choice PERSISTS: the reader
    // who meets a newest-first list tomorrow did not click anything today.
    expect(statusText()).toContain("newest first");
    expect(localStorage.getItem("searchSort")).toBe("recent");

    // Re-clicking the active chip is not a toggle back to "unsorted" — and the
    // URL is unchanged, so it is deduped against what is on screen and issues
    // no second row request.
    const before = f.calls.length;
    chipNamed("newest").click();
    await sleep(5);
    expect(f.calls.slice(before)).not.toContain("/api/search?q=hardening&sort=recent");
    expect(chipNamed("newest").getAttribute("aria-pressed")).toBe("true");
  });

  test("the chips are the QUERY's, not the order's — a sort switch cannot take one away", async () => {
    // A response carries the top 30 sessions, so a pool derived from a
    // newest-first answer is derived from a DIFFERENT 30: measured against the
    // live corpus, `hardening` offered eight project chips ranked and four by
    // date, and five projects lost the only control that could narrow to them.
    // So the pool keeps its own (canonical-order) request, the way it already
    // does under a narrowing facet.
    const f = deferredFetch();
    openSearchPalette();
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve(
      "q=hardening",
      answer({
        sessions: [
          hit({ sessionId: "a", project: "/x/alpha", host: "mini" }),
          hit({ sessionId: "b", project: "/x/beta", host: "macpro" }),
        ],
      }),
    );
    await sleep(5);
    expect(chipLabels()).toContain("beta");

    chipNamed("newest").click();
    await sleep(5);
    // ONE request. The pool for this query is already cached from the answer
    // above, so the reorder costs the rows and nothing else.
    expect(f.calls).toContain("/api/search?q=hardening&sort=recent");
    expect(f.pendingCount()).toBe(1);

    // The newest-first answer holds only alpha — and must NOT be allowed to
    // shrink the chip row to it.
    f.resolve(
      "sort=recent",
      answer({
        sort: "recent",
        sessions: [hit({ sessionId: "a", project: "/x/alpha", host: "mini" })],
      }),
    );
    await sleep(5);
    expect(chipLabels()).toContain("beta");
    expect(chipLabels()).toContain("macpro");

    // A NEW QUERY under the sort is where the pool's own request appears: two go
    // out, and only the canonical-order one may paint chips.
    type("hardened");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    expect(f.calls).toContain("/api/search?q=hardened&sort=recent");
    expect(f.calls).toContain("/api/search?q=hardened");
    f.resolve(
      "q=hardened&sort=recent",
      answer({
        query: "hardened",
        sort: "recent",
        sessions: [hit({ sessionId: "a", project: "/x/alpha", host: "mini" })],
      }),
    );
    await sleep(5);
    f.resolve(
      "/api/search?q=hardened",
      answer({
        query: "hardened",
        sessions: [
          hit({ sessionId: "a", project: "/x/alpha", host: "mini" }),
          hit({ sessionId: "c", project: "/x/gamma", host: "macpro" }),
        ],
      }),
    );
    await sleep(5);
    expect(chipLabels()).toContain("gamma");
    // The ROWS are still the newest-first answer's — the pool request paints
    // chips only.
    expect(rows()).toHaveLength(1);
    expect(statusText()).toContain("newest first");
  });

  test("resetting the palette does not leave the old order in flight", async () => {
    // `resetSearchPaletteFacets` clears the filters by re-running the search, so
    // it must drop the sort BEFORE that run: otherwise the request that goes out
    // still carries `sort=recent`, is still the wanted URL when it lands, and
    // paints newest-first rows under a chip row that repainted as "best match".
    const f = deferredFetch();
    openSearchPalette();
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve("q=hardening", answer());
    await sleep(5);
    chipNamed("newest").click();
    await sleep(5);
    f.resolve("sort=recent", answer({ sort: "recent" }));
    await sleep(5);

    resetSearchPaletteFacets();
    await sleep(5);
    expect(f.calls[f.calls.length - 1]).not.toContain("sort=");
    expect(chipNamed("best match").getAttribute("aria-pressed")).toBe("true");
  });

  test("a failed pool refresh keeps the chips it had", async () => {
    // THE PRE-FEATURE BEHAVIOUR, deliberately returned to. Four review rounds
    // went into deciding WHICH held pools were safe to drop on a failure, and
    // every rule was wrong in a way only a repro found — `q` alone, then
    // same-or-wider `kind` (backwards: `any` is the union), then the failed URL
    // (wiped a pool the reader had returned to), then the wanted URL (wiped the
    // pool the rows on screen came from, permanently). The chips are stale, as
    // stale as they were before the sort gave the pool its own request, and the
    // next keystroke replaces them; a stale chip naming a project this query
    // cannot match is a real, PRE-EXISTING cost that this PR does not make
    // worse and does not undertake to fix.
    const f = deferredFetch();
    openSearchPalette();
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve("q=hardening", answer({ sessions: [hit({ sessionId: "a", project: "/x/alpha" })] }));
    await sleep(5);
    chipNamed("newest").click();
    await sleep(5);
    f.resolve("sort=recent", answer({ sort: "recent" }));
    await sleep(5);
    expect(chipLabels()).toContain("alpha");

    type("hardened");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve("q=hardened&sort=recent", answer({ query: "hardened", sort: "recent" }));
    f.reject("/api/search?q=hardened", 503);
    await sleep(5);
    expect(chipLabels()).toContain("alpha");
    // No retry, no poller: the failure costs exactly one request.
    const after = f.calls.length;
    await sleep(120);
    expect(f.calls.length).toBe(after);

    // The next keystroke is what replaces them.
    type("hardenedx");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve("q=hardenedx&sort=recent", answer({ query: "hardenedx", sort: "recent" }));
    f.resolve(
      "/api/search?q=hardenedx",
      answer({ query: "hardenedx", sessions: [hit({ sessionId: "c", project: "/x/gamma" })] }),
    );
    await sleep(5);
    expect(chipLabels()).toContain("gamma");
    expect(chipLabels()).not.toContain("alpha");
  });

  test("narrowing while the pool's URL is in flight as ROWS still refreshes the chips", async () => {
    // The pool request must NOT dedupe against `inFlight`. `settle` drops an
    // answer whose URL is no longer `wantedUrl` before it can feed the pool, so
    // a row request that stops being wanted — the reader clicks a chip while it
    // is in flight, which is the ordinary way to narrow a search — never becomes
    // the pool, and a skip on that URL means nothing asks again. The chip row
    // then keeps the PREVIOUS query's projects, which return no rows here.
    const f = deferredFetch();
    openSearchPalette();
    type("harden");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve("q=harden", answer({ sessions: [hit({ sessionId: "a", project: "/x/alpha" })] }));
    await sleep(5);
    expect(chipLabels()).toContain("alpha");

    // `hardening`'s ROW request is out, and it is also the pool URL.
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    // …and the reader narrows before it lands, so that answer is about to be
    // dropped as unwanted.
    chipNamed("alpha").click();
    await sleep(5);
    expect(f.calls.filter((u) => u === "/api/search?q=hardening")).toHaveLength(2);

    f.resolve(
      "/api/search?q=hardening",
      answer({ query: "hardening", sessions: [hit({ sessionId: "c", project: "/x/gamma" })] }),
    );
    f.resolve(
      "/api/search?q=hardening",
      answer({ query: "hardening", sessions: [hit({ sessionId: "c", project: "/x/gamma" })] }),
    );
    await sleep(5);
    expect(chipLabels()).toContain("gamma");
  });

  test("the same pool URL out twice is matched by ISSUE, not by URL", async () => {
    // Type forward and back and the same pool URL is genuinely out twice. A
    // handler that recognized itself by URL let the STALE copy claim the state —
    // it ran the drop and spent the retry — and then refused the FRESH copy's
    // success by the same comparison, leaving the chip row empty with a good
    // answer for that exact URL already in hand.
    const f = deferredFetch();
    openSearchPalette();
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve("q=hardening", answer());
    await sleep(5);
    chipNamed("newest").click();
    await sleep(5);
    f.resolve("sort=recent", answer({ sort: "recent" }));
    await sleep(5);

    type("hardened"); // pool request #1 for ?q=hardened — held
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    type("hardenedx");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    type("hardened"); // pool request #2 for the SAME url
    await sleep(SEARCH_DEBOUNCE_MS + 10);

    // The stale copy fails first; it owns nothing, so it must not spend the
    // retry or empty the row on the fresh copy's behalf…
    f.reject("/api/search?q=hardened", 503);
    await sleep(5);
    // …and the fresh copy's answer must still be accepted.
    f.resolve(
      "/api/search?q=hardened",
      answer({ query: "hardened", sessions: [hit({ sessionId: "z", project: "/x/zeta" })] }),
    );
    await sleep(5);
    expect(chipLabels()).toContain("zeta");
  });

  test("a pool answer for a query deleted below the floor paints nothing", async () => {
    const f = deferredFetch();
    openSearchPalette();
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve("q=hardening", answer());
    await sleep(5);
    chipNamed("newest").click();
    await sleep(5);
    f.resolve("sort=recent", answer({ sort: "recent" }));
    await sleep(5);

    type("hardened");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    // The reader deletes their way out of the query while its pool request is
    // still out; the answer must not repaint chips for a search that is gone.
    type("ha");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve(
      "/api/search?q=hardened",
      answer({ query: "hardened", sessions: [hit({ sessionId: "z", project: "/x/zeta" })] }),
    );
    await sleep(5);
    expect(chipLabels()).not.toContain("zeta");
    expect(emptyText()).toContain("at least 3 characters");
  });

  test("a failed sort switch says which order the kept rows are in", async () => {
    // The rows survive a failed request on purpose. What must not survive is the
    // chip claiming an order those rows do not have, with nothing to correct it.
    const f = deferredFetch();
    openSearchPalette();
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve("q=hardening", answer());
    await sleep(5);
    chipNamed("newest").click();
    await sleep(5);
    f.reject("sort=recent", 503);
    await sleep(5);
    expect(rows()).toHaveLength(1);
    expect(statusText()).toContain("ordered by best match");

    // AND IT STOPS SAYING IT once the rows are current again. Switching back
    // issues nothing (that URL is already on screen), so without a repaint the
    // red failure line outlived the mismatch it described.
    chipNamed("best match").click();
    await sleep(5);
    expect(statusText()).not.toContain("Search failed");
    expect(statusText()).toContain("1 session");
  });

  test("sorting is not a filter: an empty answer under it is not blamed on chips", async () => {
    // `anyFilter()` drives the empty state's copy and its Clear-filters button.
    // A sort narrows nothing, so an empty answer while it is on is a genuine
    // no-hits answer — offering "clear filters" there is an undo for something
    // the reader never did.
    const f = deferredFetch();
    openSearchPalette();
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve("q=hardening", answer());
    await sleep(5);
    chipNamed("newest").click();
    await sleep(5);
    f.resolve("sort=recent", answer({ sort: "recent", sessions: [] }));
    await sleep(5);
    expect(emptyText()).toBe("No sessions match “hardening”.");
    expect(document.querySelector(".sp-empty .sp-chip")).toBeNull();
  });

  test("a response for a closed palette paints nothing", async () => {
    const f = deferredFetch();
    openSearchPalette();
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    closeSearchPalette();
    f.resolve("q=hardening", answer());
    await sleep(5);
    expect(document.querySelector(".sp-row")).toBeNull();
    expect(isSearchPaletteOpen()).toBe(false);
  });

  test("the same URL is never asked for twice", async () => {
    const f = deferredFetch();
    openSearchPalette();
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    expect(f.calls).toHaveLength(1);

    // Still in flight: a cursor move, a shift press, a re-typed identical value
    // — and the trailing space that `capQuery` trims away — are all the SAME
    // search, and the dedupe is why none of them costs a round trip.
    type("hardening");
    type("hardening ");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    expect(f.calls).toHaveLength(1);

    f.resolve("q=hardening", answer());
    await sleep(5);
    // And answered: the URL on screen is not re-fetched either.
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    expect(f.calls).toHaveLength(1);
    expect(rows()).toHaveLength(1);
  });

  test("↑ from the top wraps to the bottom, ↓ from the bottom to the top", async () => {
    const f = deferredFetch();
    openSearchPalette();
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve(
      "q=hardening",
      answer({
        sessions: [
          hit({ sessionId: "a", project: "/x/one" }),
          hit({ sessionId: "b", project: "/x/two" }),
          hit({ sessionId: "c", project: "/x/three" }),
        ],
      }),
    );
    await sleep(5);
    const selected = (): string =>
      document.querySelector(".sp-row-sel .sp-project")?.textContent ?? "";
    expect(selected()).toBe("one"); // an answer selects its first row

    key(document, "ArrowUp");
    expect(selected()).toBe("three");
    key(document, "ArrowDown");
    expect(selected()).toBe("one");
    key(document, "ArrowDown");
    key(document, "ArrowDown");
    expect(selected()).toBe("three");
  });

  test("the facet selection survives a close, and narrows the next search", async () => {
    const f = deferredFetch();
    openSearchPalette();
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve(
      "q=hardening",
      answer({
        sessions: [
          hit({ sessionId: "a", project: "/x/alpha" }),
          hit({ sessionId: "b", project: "/x/beta" }),
        ],
      }),
    );
    await sleep(5);
    chipNamed("alpha").click();
    await sleep(5);
    closeSearchPalette();

    // Re-opening to refine the search you just ran must not hand back an
    // unfiltered one — the chips and their pool are deliberately kept.
    openSearchPalette();
    expect(chipNamed("alpha").getAttribute("aria-pressed")).toBe("true");
    expect(chipLabels()).toContain("beta");
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    expect(f.calls[f.calls.length - 1]).toBe("/api/search?q=hardening&project=%2Fx%2Falpha");
  });

  test("an above-floor query with nothing answered yet says it is searching", async () => {
    const f = deferredFetch();
    openSearchPalette();
    type("ha");
    await settle();
    expect(emptyText()).toContain("at least 3");

    // The below-floor hint is about a field with two characters in it. Nine
    // characters and a request in flight is a different state, and telling that
    // reader to keep typing is telling them the thing they did wrong is the
    // thing they did.
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    expect(emptyText()).toBe("Searching…");

    f.resolve("q=hardening", answer());
    await sleep(5);
    expect(rows()).toHaveLength(1);

    // ...and once rows are up the non-blanking rule takes over again: the next
    // query's request must not replace them with "Searching…".
    type("hardening pr");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    expect(rows()).toHaveLength(1);
  });

  test("clicking a row with no usage data explains itself, like Enter does", async () => {
    const f = deferredFetch();
    location.hash = "";
    openSearchPalette();
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve("q=hardening", answer({ sessions: [hit({ sessionId: "ghost", exists: false })] }));
    await sleep(5);

    rows()[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(statusText()).toContain("no usage rows");
    expect(location.hash).toBe("");
    expect(isSearchPaletteOpen()).toBe(true);

    // AND THE EXPLANATION SURVIVES A CLICK THAT CHANGES NOTHING. Clicking the
    // already-active sort chip issues no request (that URL is on screen), and
    // the repaint that clears a stale FAILURE message from this same line must
    // not take this one with it — it answers a click the reader just made, and
    // the click they make next is often on a chip while still reading it.
    chipNamed("best match").click();
    await sleep(5);
    expect(statusText()).toContain("no usage rows");
  });
});

// --- Request identity ---------------------------------------------------------
//
// Both of these paint a page that disagrees with its own controls, and both
// survive every later keystroke, because the state that is wrong is the state
// the palette compares against. They were found by execution, not by reading.

describe("request identity", () => {
  test("deleting back to a query already on screen ignores the longer one's answer", async () => {
    const f = deferredFetch();
    openSearchPalette();

    type("har");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve("q=har", answer({ query: "har", sessions: [hit({ sessionId: "a", project: "/x/har" })] }));
    await sleep(5);
    expect(projects()).toEqual(["har"]);

    type("hard");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    expect(f.calls).toHaveLength(2);

    // Deleted back BEFORE `hard` answers. The URL for `har` is the one on
    // screen, so nothing is fetched — and `hard`'s answer, which is NEWER than
    // anything shown, is now an answer to a question the reader withdrew. A
    // sequence-number guard accepts it: the field reads `har` and the rows read
    // `hard`, and no later keystroke fixes it because the two never disagree
    // again.
    type("har");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    expect(f.calls).toHaveLength(2);

    f.resolve(
      "q=hard",
      answer({ query: "hard", sessions: [hit({ sessionId: "b", project: "/x/hard" })] }),
    );
    await sleep(5);
    expect(projects()).toEqual(["har"]);
    expect(input().value).toBe("har");
  });

  test("deleting back to a query whose answer never landed asks again", async () => {
    const f = deferredFetch();
    openSearchPalette();

    // Same shape, one step earlier: `har` has NOT been accepted when the reader
    // extends and deletes back — its answer was dropped as stale while `hard`
    // was wanted. So `har` is now neither on screen nor in flight, and the
    // dedupe must not read "already have it" off either. It asks again.
    type("har");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    type("hard");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve("/api/search?q=har", answer({ query: "har", sessions: [hit({ sessionId: "a" })] }));
    await sleep(5);
    expect(rows()).toHaveLength(0); // dropped: `hard` is what is wanted

    type("har");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    const harCalls = f.calls.filter((c) => c === "/api/search?q=har");
    expect(harCalls).toHaveLength(2);

    f.resolve("q=hard", answer({ query: "hard", sessions: [hit({ sessionId: "b" })] }));
    await sleep(5);
    expect(rows()).toHaveLength(0);

    f.resolve(
      "q=har",
      answer({ query: "har", sessions: [hit({ sessionId: "a", project: "/x/har" })] }),
    );
    await sleep(5);
    expect(projects()).toEqual(["har"]);
  });

  test("a chip toggled off before its answer lands does not filter the page invisibly", async () => {
    const f = deferredFetch();
    openSearchPalette();
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve(
      "q=hardening",
      answer({
        sessions: [
          hit({ sessionId: "a", project: "/x/alpha" }),
          hit({ sessionId: "b", project: "/x/beta" }),
        ],
      }),
    );
    await sleep(5);
    expect(rows()).toHaveLength(2);

    chipNamed("alpha").click();
    await sleep(5);
    expect(f.calls).toHaveLength(2);

    // Off again while the filtered request is still out. The wanted URL is the
    // unfiltered one, which is already on screen — so no request goes out, and
    // the filtered answer that lands next is not an answer to anything the
    // palette asked. Accepting it applied a filter with every chip reading
    // `aria-pressed="false"`: no way to see it, no way to undo it.
    chipNamed("alpha").click();
    await sleep(5);
    expect(f.calls).toHaveLength(2);

    f.resolve(
      "/api/search?q=hardening&project=%2Fx%2Falpha",
      answer({ sessions: [hit({ sessionId: "a", project: "/x/alpha" })] }),
    );
    await sleep(5);
    expect(rows()).toHaveLength(2);
    expect(chipNamed("alpha").getAttribute("aria-pressed")).toBe("false");
  });
});

// --- Facet chips over time ----------------------------------------------------

describe("the chip pool", () => {
  test("follows the query while a project filter is up", async () => {
    const f = deferredFetch();
    openSearchPalette();
    type("har");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve(
      "q=har",
      answer({
        query: "har",
        sessions: [
          hit({ sessionId: "a", project: "/x/alpha" }),
          hit({ sessionId: "b", project: "/x/beta" }),
        ],
      }),
    );
    await sleep(5);
    chipNamed("alpha").click();
    await sleep(5);
    f.resolve(
      "/api/search?q=har&project=%2Fx%2Falpha",
      answer({ query: "har", sessions: [hit({ sessionId: "a", project: "/x/alpha" })] }),
    );
    await sleep(5);
    expect(chipLabels()).toContain("beta");

    // A NEW QUERY under the filter. The rows come from the filtered request; the
    // chips cannot, so the pool gets its own unfiltered one. Without it the row
    // kept offering the PREVIOUS query's projects — click one and the answer is
    // zero rows for a project that has nothing to do with what was typed.
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    expect(f.calls).toContain("/api/search?q=hardening");
    expect(f.calls).toContain("/api/search?q=hardening&project=%2Fx%2Falpha");

    f.resolve(
      "/api/search?q=hardening",
      answer({
        query: "hardening",
        sessions: [
          hit({ sessionId: "c", project: "/x/gamma" }),
          hit({ sessionId: "d", project: "/x/delta" }),
        ],
      }),
    );
    await sleep(5);
    expect(chipLabels()).toContain("gamma");
    expect(chipLabels()).not.toContain("beta");
    // ...and the chip that IS applied stays on the row even though the new
    // query's pool has never heard of it. Otherwise the filter is invisible AND
    // unclickable: pressed nowhere, undoable nowhere.
    expect(chipNamed("alpha").getAttribute("aria-pressed")).toBe("true");
    // The pool refresh is chips only: it must not paint rows the reader did not
    // ask for (those belong to the filtered request, still in flight).
    expect(rows()).toHaveLength(1);
    expect(projects()).toEqual(["alpha"]);
  });

  test("an empty answer under a filter says so, and offers the undo", async () => {
    const f = deferredFetch();
    openSearchPalette();
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve(
      "q=hardening",
      answer({ sessions: [hit({ sessionId: "a", project: "/x/alpha" })] }),
    );
    await sleep(5);
    chipNamed("alpha").click();
    await sleep(5);
    f.resolve(
      "/api/search?q=hardening&project=%2Fx%2Falpha",
      answer({ query: "hardening", sessions: [] }),
    );
    await sleep(5);

    // "No sessions match “hardening”" is a false statement while a chip is
    // narrowing the corpus to one project — and it is exactly the state a reader
    // reaches by picking a project and then typing.
    expect(emptyText()).toContain("with the active filters");
    // The chip that caused it is still on the row and still reads as pressed —
    // the empty state and the chips have to tell the same story.
    expect(chipNamed("alpha").getAttribute("aria-pressed")).toBe("true");
    const clear = document.querySelector<HTMLElement>(".sp-empty .sp-chip")!;
    expect(clear.textContent).toBe("Clear filters");
    clear.click();
    await sleep(5);
    expect(f.calls[f.calls.length - 1]).toBe("/api/search?q=hardening");
    expect(chipNamed("alpha").getAttribute("aria-pressed")).toBe("false");
  });
});

// --- Keys the palette must NOT swallow ----------------------------------------

describe("keyboard coexistence", () => {
  test("Enter on a focused control is that control's, not the result list's", async () => {
    const f = deferredFetch();
    location.hash = "";
    openSearchPalette();
    type("hardening");
    await sleep(SEARCH_DEBOUNCE_MS + 10);
    f.resolve("q=hardening", answer({ sessions: [hit({ sessionId: "abc-123" })] }));
    await sleep(5);

    // The document-level Enter used to be unconditional, so tabbing to the ✕ and
    // pressing Enter NAVIGATED to a session — and a chip, whose only keyboard
    // activation IS Enter, could not be pressed at all.
    const close = document.querySelector<HTMLElement>(".sp-close")!;
    const onClose = key(close, "Enter");
    expect(onClose.defaultPrevented).toBe(false);
    expect(location.hash).toBe("");
    expect(isSearchPaletteOpen()).toBe(true);

    const onChip = key(chipNamed("any"), "Enter");
    expect(onChip.defaultPrevented).toBe(false);
    expect(location.hash).toBe("");

    // The field is not a control in that sense: Enter there is "open the
    // selected row", which is the whole point of the type-ahead.
    key(input(), "Enter");
    expect(location.hash).toBe("#/session/abc-123");
    location.hash = "";
  });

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
