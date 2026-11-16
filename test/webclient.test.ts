// The LIVE panel's DOM: the click contract, the subagent tree and the swap.
//
// The first test in this repo that drives real DOM, and it exists because
// live-nesting PR 2 made the panel's click routing something a reader cannot
// verify by eye: one handler on a block whose contents are replaced wholesale
// every 10s, routing four kinds of target, on a node that may have been created
// back when the session had no children at all. Every regression this file
// guards against is invisible in a screenshot and obvious in a click.
//
// HAPPY-DOM IS REGISTERED HERE, IN THIS FILE, and never as a repo-wide
// `test.preload`. Registration replaces `globalThis.fetch` with the DOM's, and
// four test files in this suite drive real Bun servers over `fetch`
// (server.test.ts alone makes ~50 calls). `afterAll` unregisters so the rest of
// the run gets its own fetch back.
//
// Most of it imports `liveview.ts` rather than `webclient.ts`, because that is
// where the panel lives. The entry point itself is now importable too — see the
// last describe in this file, which pins that: `webclient.ts` used to paint a
// route and install two polling timers by the mere act of being imported, and
// the test process would hang. That work moved into `mount()`.
//
// AND IT IS NO LONGER ONE FILE'S SUITE. The limits cards, the pacing prose and
// the burn-up chart moved to `limitspanel.ts`, and the marks the by-model and
// concurrency charts paint in common to `chartpaint.ts`, so the describes below
// import whichever module owns the thing under test — `limitspanel.ts` for the
// cards and the chart, `chartpaint.ts` for the weekly-budget overlay,
// `webclient.ts` for the by-model panel and the entry point's own state,
// `webshared.ts` for what both sides read. Where a describe straddles the seam
// it takes two bindings, named for their modules.
//
// ONE SERVER-SIDE IMPORT, deliberately: `../src/limits` for `FABLE_MODEL_LIKE`.
// The client may not import that module (it reaches `node:fs` through
// `ratelimits.ts`, and nothing in the browser bundle may), so the Fable prefix
// is spelled twice — and this file is the only place the two spellings can be
// pinned against each other. A test process has no such restriction.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { weekSegments } from "../src/series";

import {
  LIVE_AGENT_EXPANDED_MAX,
  LIVE_AGENT_ROW_MAX,
  liveAgentsExpanded,
  liveAttachUrl,
  liveFoldOpen,
  liveProseFragment,
  liveReaperOpen,
  liveSayOpen,
  liveTreeOpen,
  LIVE_NARRATION_PREF,
  LIVE_SAY_LINES_PREF,
  measureLiveClamps,
  renderLivePanel,
  resetLiveSayLines,
  setLiveNarration,
  setLiveRepaint,
  swapLivePanel,
  type LimitWindow,
  type Limits,
  type Live,
  type LiveAgentRow,
  type LiveSaid,
  type LiveSession,
  type Pace,
  type Projection,
} from "../src/liveview";
import { localHm, MD_TABLE, timelineTimeLabel } from "../src/format";
// The one server-side value this file pins a client constant against: the Fable
// card filters the shared weekly series by model, and its prefix has to be the
// same claim as the server's SQL `LIKE`. The client cannot import it (this
// module ends up in the browser bundle; `limits.ts` reaches `node:fs`), so the
// test is where the two spellings meet.
import { FABLE_MODEL_LIKE } from "../src/limits";
// No `slotOfWeek` import any more, and its absence is the point: the client used
// to restate the server's hour-of-week indexing and this file pinned the two
// copies together. The payload ships epoch ranges now, so there is no second
// definition to keep in step — and no zone in which the client can disagree.
import type { RecentModelSeries } from "../src/webshared";
import type { RowEffort } from "../src/format";
import type { TimelineSpan } from "../src/store";
// THE SHEET, for one cross-check the stylesheet's own tests cannot make: the
// phone `.hstats` grid's track count against the totals `renderHeader` actually
// renders. test/stylesheet.test.ts reads the sheet but renders no header; this
// file renders the header. The value only means something when both are here.
import { stylesheet } from "../src/styles";
// THE PLAN STRIP'S TEST IMPORTS ITS OWN SERVER-SIDE MACHINERY, and the file's
// "one server-side import" note above is now two: the strip is a JOIN, and a
// renderer test that typed its input by hand would pin nothing about it. See the
// describe at the foot of this file.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store";
import { LivePlanIndex } from "../src/planlive";
import {
  EXEC,
  NOSTEP,
  OVERSTEP,
  OVERSTEP_SLUG,
  LATE,
  READER,
  SLATED_SLUG,
  SLATELESS,
  STALEROUND,
  seedDispatch,
  seedPlanStore,
  seedSession,
  titleTheLateSession,
  writePlanDir,
} from "./plan-fixture";

beforeAll(() => {
  // A real origin, not `about:blank`: the assertions are all about `location.hash`.
  GlobalRegistrator.register({ url: "http://localhost:8787/" });
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

// --- fixtures ----------------------------------------------------------------

const NOW_ISO = "2026-07-31T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

function session(over: Partial<LiveSession> & { sessionId: string }): LiveSession {
  return {
    project: "/Users/rune/source/private/claude-usage",
    projectPending: false,
    title: "a live session",
    model: "Opus 5",
    cwd: null,
    contextPct: null,
    contextTokens: null,
    sessionCostUSD: 1.5,
    sessionDurationMs: 60_000,
    lastHeartbeatIso: NOW_ISO,
    lastHeartbeatAgeSeconds: 1,
    hooksFirstSeenIso: NOW_ISO,
    lastEventIso: NOW_ISO,
    state: "working",
    stateSinceIso: new Date(NOW_MS - 60_000).toISOString(),
    lastAdvancedAtMs: NOW_MS - 5_000,
    lastActiveAtMs: NOW_MS - 5_000,
    burnPerHour: null,
    // THE THREE CAMPAIGN FIELDS, spelled out because the type now REQUIRES them
    // (`| null`, not optional). A fixture that could leave them off is a fixture
    // that can silently measure a payload the server no longer sends.
    said: null,
    toolsSince: null,
    toolsThisTurn: null,
    ...over,
  };
}

function agent(over: Partial<LiveAgentRow> & { agentId: string }): LiveAgentRow {
  return {
    agentType: "opus-finder",
    skill: "fable-orchestrate",
    model: "claude-opus-5",
    state: "running",
    tokens: 1000,
    costUSD: 0.42,
    startedAt: new Date(NOW_MS - 120_000).toISOString(),
    toolName: null,
    toolSummary: null,
    // Required `| null` since PR 4's fix round — see `session` above.
    toolCount: null,
    said: null,
    toolsSince: null,
    ...over,
  };
}

function live(sessions: LiveSession[]): Live {
  return {
    generatedAt: NOW_ISO,
    staleAfterSeconds: 600,
    toldIdleAfterSeconds: 86_400,
    unaliasedHosts: [],
    hosts: [{ host: "mini", sessions, signalLagSeconds: 60, synced: false }],
  };
}

/** Render and mount, the way the overview does on first paint. */
function paint(l: Live): HTMLElement {
  const panel = renderLivePanel(l, null);
  expect(panel).not.toBeNull();
  document.body.replaceChildren(panel!);
  return panel!;
}

/** Re-render and swap, the way the 10s poll does. Returns the panel on screen. */
function poll(current: HTMLElement, l: Live): HTMLElement {
  const next = renderLivePanel(l, null);
  expect(next).not.toBeNull();
  swapLivePanel(current, next!);
  return next!;
}

function block(id: string): HTMLElement {
  const node = document.querySelector<HTMLElement>(`.live-row[data-session="${id}"]`);
  expect(node).not.toBeNull();
  return node!;
}

function agentIds(scope: HTMLElement): string[] {
  return [...scope.querySelectorAll<HTMLElement>("[data-agent]")].map((n) => n.dataset.agent!);
}

function click(node: Element): void {
  // CANCELABLE, like a real click. It used to be `{ bubbles: true }` alone, and
  // that is not a detail: `preventDefault()` on a non-cancelable event is a
  // silent no-op, so a test that suppressed a link's default action did not —
  // happy-dom went on to `window.open` the href for real, which is a real
  // network request out of the test process.
  node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

/** The per-session twisty, or null on a block that has no tree to open. */
function twisty(id: string): HTMLElement | null {
  return block(id).querySelector<HTMLElement>("[data-twisty]");
}

beforeEach(() => {
  liveAgentsExpanded.clear();
  liveFoldOpen.clear();
  liveTreeOpen.clear();
  // THE NARRATION PREFERENCE IS MODULE STATE TOO: a case that turns narration
  // off leaves every later case rendering a panel with no sentences on it, which
  // reads as twenty unrelated failures rather than as one. This resets the flag
  // AND the stored value in one call — `setLiveNarration` persists — and it goes
  // through that function rather than touching `localStorage` here, because one
  // describe below deletes the global outright to test a storage-blocked origin.
  setLiveNarration(true);
  setLiveRepaint(() => {});
  location.hash = "";
  document.body.replaceChildren();
});

// --- the click contract ------------------------------------------------------

describe("the live panel's click routing", () => {
  test("(a) a parent row still routes to its own session AFTER a swap", () => {
    const payload = live([session({ sessionId: "s1" })]);
    const first = paint(payload);
    const kept = block("s1");
    const next = poll(first, payload);

    // The point of the swap: the node in the document is the ORIGINAL object,
    // carrying the handler it was born with.
    expect(block("s1")).toBe(kept);
    expect(next.contains(kept)).toBe(true);

    click(kept.querySelector("[data-parent-row]")!);
    expect(location.hash).toBe("#/session/s1");
  });

  test("(b) a child row routes to the AGENT, never to the session", () => {
    const payload = live([
      session({ sessionId: "s1", agents: [agent({ agentId: "ag-7" })] }),
    ]);
    paint(payload);
    const row = document.querySelector<HTMLElement>('[data-agent="ag-7"]')!;

    click(row);
    expect(location.hash).toBe("#/session/s1/agent/ag-7");
    expect(location.hash).not.toBe("#/session/s1");
  });

  test("child rows carry data-agent and never data-session", () => {
    paint(
      live([
        session({
          sessionId: "s1",
          toolName: "Bash",
          toolSummary: "bun test",
          agents: [agent({ agentId: "ag-1" }), agent({ agentId: "ag-2" })],
        }),
      ]),
    );
    // Exactly one node per session may answer swapLivePanel's keep-map query —
    // a second would collide and one of the two would be dropped on the swap.
    expect(document.querySelectorAll(".live-row[data-session]").length).toBe(1);
    expect(block("s1").querySelectorAll("[data-session]").length).toBe(0);
    expect(agentIds(block("s1"))).toEqual(["ag-1", "ag-2"]);
    // The main-loop row is the SESSION's own line: it routes to the session.
    const main = block("s1").querySelector<HTMLElement>(".live-krow.main")!;
    expect(main.dataset.agent).toBeUndefined();
    click(main);
    expect(location.hash).toBe("#/session/s1");
  });

  test("a click that straddles the swap (target = the block) is dropped, not misrouted", () => {
    paint(live([session({ sessionId: "s1", agents: [agent({ agentId: "ag-1" })] })]));
    click(block("s1"));
    expect(location.hash).toBe("");
  });

  test("(d) a session rendered FLAT and then fanned out routes its new children", () => {
    // The regression the whole one-handler rule exists for: `swapLivePanel`
    // copies children and className and nothing else, so a block rendered
    // without agents keeps its original handler forever. If that handler had
    // been the flat "navigate to the session" one, every click on a child row
    // that appeared later would open the parent instead.
    const flat = live([session({ sessionId: "s1" })]);
    const first = paint(flat);
    const born = block("s1");
    expect(agentIds(born)).toEqual([]);

    const grown = live([
      session({
        sessionId: "s1",
        agents: [
          agent({ agentId: "ag-1" }),
          agent({ agentId: "ag-2" }),
          agent({ agentId: "ag-3" }),
        ],
      }),
    ]);
    poll(first, grown);
    expect(block("s1")).toBe(born); // same node, original handler

    click(document.querySelector('[data-agent="ag-2"]')!);
    expect(location.hash).toBe("#/session/s1/agent/ag-2");
  });

  test("a CONTROL nested inside an agent row toggles, and never navigates", () => {
    // The PR 4 footgun, pinned. Every branch of the handler matches with
    // `closest`, so a control drawn INSIDE a row matches the row's selector
    // too — and whichever branch is tested first wins. Controls must therefore
    // be tested before links, at any nesting depth. (PR 4 draws the per-row
    // twisty; the nesting itself is what this test fixes in place.)
    paint(live([session({ sessionId: "s1", agents: [agent({ agentId: "ag-1" })] })]));
    const row = document.querySelector<HTMLElement>('[data-agent="ag-1"]')!;
    const control = document.createElement("span");
    control.dataset.more = "";
    row.append(control);

    click(control);
    expect(liveAgentsExpanded.has("s1")).toBe(true);
    expect(location.hash).toBe(""); // NOT the agent's drill-down

    // The row around it still routes to the agent — the ordering fixes the
    // control, it does not disarm the row.
    click(row.querySelector(".live-ktype")!);
    expect(location.hash).toBe("#/session/s1/agent/ag-1");
  });

  test("the launch label rides the child row, and a missing one renders NOTHING", () => {
    // Three identical `opus-finder` rows say nothing about which finder is
    // stuck; the launching call's description does. A row without one is still
    // a complete row: no placeholder, no empty quotes.
    paint(
      live([
        session({
          sessionId: "s1",
          agents: [
            agent({ agentId: "ag-1", description: "review:correctness" }),
            agent({ agentId: "ag-2", description: null }),
            agent({ agentId: "ag-3" }), // a payload that predates the field
          ],
        }),
      ]),
    );
    const labelled = document.querySelector<HTMLElement>('[data-agent="ag-1"]')!;
    expect(labelled.querySelector(".live-kdesc")?.textContent).toBe("review:correctness");
    expect(document.querySelector('[data-agent="ag-2"] .live-kdesc')).toBeNull();
    expect(document.querySelector('[data-agent="ag-3"] .live-kdesc')).toBeNull();
    // It is drawn INSIDE the row and carries no handler of its own, so a click
    // on the label routes exactly where a click on the row does.
    click(labelled.querySelector(".live-kdesc")!);
    expect(location.hash).toBe("#/session/s1/agent/ag-1");
  });

  test("a clipped launch label is still readable — in its own title and the row's", () => {
    // The cell ELLIPSISES (it is one of the two shrinkable cells on the row),
    // and below ~900px it is the one still shrinking after the tool tail has
    // gone entirely. Every other truncatable thing on this panel — the model
    // pill, the project name, each rail cell — carries its untruncated value in
    // a tooltip, and this is the cell whose whole job is to be read. Both
    // targets, because at the widths where the label is a few characters and an
    // ellipsis, hitting the span itself is a far smaller target than the row.
    const long = "review:correctness of the live panel shrink priority rules and their tooltips";
    paint(
      live([
        session({
          sessionId: "s1",
          agents: [
            agent({ agentId: "ag-1", description: long, agentType: "opus-finder" }),
            agent({ agentId: "ag-2", description: null, agentType: "opus-finder" }),
          ],
        }),
      ]),
    );
    const row = document.querySelector<HTMLElement>('[data-agent="ag-1"]')!;
    expect(row.querySelector<HTMLElement>(".live-kdesc")!.title).toBe(long);
    expect(row.title).toContain(long);
    // A row with no label says nothing about one — the tooltip is composed of
    // the clauses that apply, and an absent label adds no empty clause.
    const bare = document.querySelector<HTMLElement>('[data-agent="ag-2"]')!;
    expect(bare.title).not.toContain("asked to");
  });

  test("a session with NO agents carries the same block shape and handler", () => {
    paint(live([session({ sessionId: "s1", toolName: "Read", toolSummary: "src/x.ts" })]));
    const only = block("s1");
    expect(only.querySelector("[data-parent-row]")).not.toBeNull();
    // SAME BLOCK SHAPE AS A DELEGATING SESSION (live-uniform PR 2): a
    // `.live-kids` holding the main-loop row, marked `.solo` so the stylesheet
    // can drop a connector that would descend from an empty twisty slot.
    const kids = only.querySelector<HTMLElement>(".live-kids")!;
    expect(kids.classList.contains("solo")).toBe(true);
    expect(kids.querySelectorAll(".live-krow").length).toBe(1);
    expect(kids.querySelector(".live-krow.main")).not.toBeNull();
    // The tool tail is gone from this row entirely since live-row v3 PR 4: its
    // name and summary are a tooltip — the MAIN-LOOP row's, since PR 2.
    expect(only.querySelector(".live-parent .live-tool")).toBeNull();
    expect(only.querySelector<HTMLElement>(".live-parent")!.title).toBe("");
    expect(only.querySelector<HTMLElement>(".live-krow.main")!.title).toContain("Read src/x.ts");
    click(only.querySelector(".live-title")!);
    expect(location.hash).toBe("#/session/s1");
  });
});

// --- the tree ----------------------------------------------------------------

describe("the subagent tree", () => {
  test("(c) child order is stable across two renders of shuffled input", () => {
    const running = (id: string, minutesAgo: number) =>
      agent({
        agentId: id,
        state: "running",
        startedAt: new Date(NOW_MS - minutesAgo * 60_000).toISOString(),
      });
    const done = (id: string, minutesAgo: number) =>
      agent({
        agentId: id,
        state: "just-finished",
        startedAt: new Date(NOW_MS - minutesAgo * 60_000).toISOString(),
      });
    // Running before finished, then startedAt, then agentId.
    const expected = ["r-old", "r-new", "d-old", "d-new"];

    const first = paint(
      live([
        session({
          sessionId: "s1",
          agents: [done("d-new", 1), running("r-new", 2), done("d-old", 9), running("r-old", 8)],
        }),
      ]),
    );
    expect(agentIds(block("s1"))).toEqual(expected);

    poll(
      first,
      live([
        session({
          sessionId: "s1",
          agents: [running("r-new", 2), done("d-old", 9), running("r-old", 8), done("d-new", 1)],
        }),
      ]),
    );
    expect(agentIds(block("s1"))).toEqual(expected);
  });

  test("the session's own SENTENCE and count move to a main-loop row when it has agents", () => {
    // THE DEFERRAL RULE, inherited from the tool tail this replaces (live-row v3
    // PR 4). `said`, `toolsSince` and `toolsThisTurn` are main-loop facts by
    // construction, so a session row and its `main loop` row describe the SAME
    // actor: printing the sentence on both would be one loop quoted twice, 26px
    // apart. A tree is drawn, so the parent line keeps neither.
    paint(
      live([
        session({
          sessionId: "s1",
          said: { text: "Dispatching the finders.", atIso: NOW_ISO, skipped: [], truncated: false },
          toolsThisTurn: 12,
          toolName: "Bash",
          toolSummary: "bun test",
          agents: [agent({ agentId: "ag-1" })],
        }),
      ]),
    );
    const b = block("s1");
    // Nothing on the parent line: no sentence of its own, no count, and no tool
    // tail at all (that cell is gone from this row — the name is in the tooltip).
    expect(b.querySelector(":scope > .live-say")).toBeNull();
    expect(b.querySelector(".live-parent .live-since")).toBeNull();
    expect(b.querySelector(".live-parent .live-tool")).toBeNull();
    // ...and both on the main-loop row, the sentence on its own second line.
    expect(b.querySelector(".live-krow.main .live-since")!.textContent).toBe("12 tools");
    expect(b.querySelector(".live-kid > .live-say")!.textContent).toBe(
      "Dispatching the finders.",
    );
    // THE TOOL NAME IS ONE HOVER AWAY, which is the deliberate loss this PR
    // takes: the row it used to sit on had no tooltip at all before now.
    expect(b.querySelector<HTMLElement>(".live-krow.main")!.title).toContain("now on Bash");
  });

  test("the main-loop row stays put when the session's tail cycles null", () => {
    // The reflow bug. A session's own tail is null between tool calls, so a
    // main-loop row gated on it appeared and disappeared roughly every 10s —
    // shifting every agent row under it up one line, mid-poll, which is exactly
    // how a click aimed at row N lands on row N−1.
    const withTail = (tool: string | null) =>
      live([
        session({
          sessionId: "s1",
          toolName: tool,
          toolSummary: tool ? "bun test" : null,
          agents: [agent({ agentId: "ag-1" }), agent({ agentId: "ag-2" })],
        }),
      ]);
    const rows = () => block("s1").querySelectorAll(".live-krow").length;

    const first = paint(withTail("Bash"));
    expect(rows()).toBe(3); // main loop + two agents
    // The row says the same thing at both ends of the cycle now — it has no
    // sentence, so it draws the `waiting on N` / dash cell either way. What
    // changes is the TOOLTIP, which is where the tool name went.
    expect(block("s1").querySelector<HTMLElement>(".live-krow.main")!.title).toContain(
      "now on Bash",
    );

    const second = poll(first, withTail(null)); // between tool calls
    expect(rows()).toBe(3);
    const main = block("s1").querySelector<HTMLElement>(".live-krow.main")!;
    expect(main).not.toBeNull();
    // The row is fixed; only its quiet cell speaks.
    expect(main.querySelector(".live-tool.idle")).not.toBeNull();
    expect(main.title).not.toContain("now on");
    // Still the session's own line, still clickable as one.
    click(main);
    expect(location.hash).toBe("#/session/s1");

    poll(second, withTail("Read"));
    expect(rows()).toBe(3);
    expect(block("s1").querySelector<HTMLElement>(".live-krow.main")!.title).toContain(
      "now on Read",
    );
  });

  test("the sentence is a SECOND LINE, and its absence leaves the quiet cell", () => {
    // WHAT REPLACED THE LADDER (live-row v3 PR 4). The sentence used to be rung
    // 1 of a four-rung tail and the tool tail rung 2, competing for one cell.
    // The sentence has a line of its own now, so there is nothing to outrank:
    // rung 2 is gone (its tool name moved into the row tooltip) and what is left
    // on the row is the `waiting on N` / dash cell — drawn exactly when there is
    // no sentence, so the fixed row never blinks empty.
    // `LiveSaid`, NOT ITS SHAPE SPELLED AGAIN. The payload grew `skipped` and
    // `truncated` and this helper's inline type did not, which is the drift the
    // exported type exists to make impossible: a third field arriving on the
    // wire has to reach this helper, not sit beside a local copy of the old
    // shape that still typechecks.
    const withSaid = (said: LiveSaid | null) =>
      live([
        session({
          sessionId: "s1",
          said,
          toolsSince: said ? 0 : null,
          toolName: "Bash",
          toolSummary: "bun test",
          // Running, because a fan-out that has entirely returned defaults
          // COLLAPSED and this test is about the row inside the tree.
          agents: [agent({ agentId: "ag-1" })],
        }),
      ]);

    const first = paint(withSaid({ text: "Verification done. Now implementing.", atIso: NOW_ISO, skipped: [], truncated: false }));
    const said = block("s1").querySelector<HTMLElement>(".live-kid > .live-say")!;
    expect(said.textContent).toBe("Verification done. Now implementing.");
    // NOTHING PRECEDES A SENTENCE ON ITS LINE. Since PR 4 the line's one child
    // is the CLIP that holds the rendered prose (the fold control is added only
    // where the text actually overflows), so "nothing precedes it" is now a
    // statement about the clip's first element rather than about the line having
    // no elements at all.
    expect(said.childElementCount).toBe(1);
    expect(said.firstElementChild!.className).toContain("live-say-clip");
    // ...and the row above it has no quiet cell while it is talking — two
    // accounts of the same loop on two adjacent lines is what this replaced.
    expect(block("s1").querySelector(".live-krow.main .live-tool")).toBeNull();

    // Same session, no ingested prose yet: no line at all, and the quiet cell
    // comes back so the fixed row still says something.
    poll(first, withSaid(null));
    expect(block("s1").querySelector(".live-say")).toBeNull();
    expect(block("s1").querySelector(".live-krow.main .live-tool.idle")).not.toBeNull();
  });

  test("the payload's prose structure is RENDERED, and the raw text stays in the tooltip", () => {
    // WHAT THIS TEST USED TO SAY, and why it changed. Between PR 1 and PR 4 the
    // server kept the newlines and this end did nothing with them, so this row
    // asserted the text node arrived verbatim under a 2-line clamp — the stated
    // resting state, debris and all. PR 4 is the renderer, so the same payload
    // now becomes real elements and `textContent` is no longer the source text.
    paint(
      live([
        session({
          sessionId: "s1",
          said: {
            text: "Ran the suite:\n\n- 2330 pass\n- 0 fail",
            atIso: NOW_ISO,
            skipped: [],
            truncated: true,
          },
          toolsSince: 0,
          agents: [agent({ agentId: "ag-1" })],
        }),
      ]),
    );
    const say = block("s1").querySelector<HTMLElement>(".live-kid > .live-say")!;
    const clip = say.querySelector<HTMLElement>(".live-say-clip")!;
    // A paragraph and a two-item list — the bullets are BULLETS now, not two
    // lines that begin with a hyphen.
    expect(clip.querySelector("p")!.textContent).toBe("Ran the suite:");
    expect([...clip.querySelectorAll("li")].map((n) => n.textContent)).toEqual([
      "2330 pass",
      "0 fail",
    ]);
    // AND EVERY LEAF IS A TEXT NODE, which is the contract that makes rendering
    // another machine's model output safe at all.
    for (const leaf of clip.querySelectorAll("*")) {
      for (const child of leaf.childNodes) {
        expect(child.nodeType === 1 || child.nodeType === 3).toBe(true);
      }
    }
    // THE TOOLTIP STILL CARRIES THE SOURCE, verbatim and with its newlines: the
    // rendered block is what the row shows, and the raw line is what the hover
    // box quotes — so nothing the renderer decides can hide what was said.
    expect(say.title).toContain("Ran the suite:\n\n- 2330 pass\n- 0 fail");
  });

  test("the sentence's tooltip carries its own clock and the tool name that left the row", () => {
    // The tooltip is the cell's other half, not decoration on it. A quotation
    // with no timestamp is a claim about NOW, and this one can be twenty tool
    // calls old; and the live tool name is the thing the sentence displaced, so
    // it has to be somewhere. Both are asserted because both were deliberate.
    paint(
      live([
        session({
          sessionId: "s1",
          said: { text: "Now implementing.", atIso: new Date(NOW_MS - 180_000).toISOString(), skipped: [], truncated: false },
          toolsSince: 12,
          toolName: "Bash",
          toolSummary: "bun test",
          agents: [agent({ agentId: "ag-1" })],
        }),
      ]),
    );
    const said = block("s1").querySelector<HTMLElement>(".live-kid > .live-say")!;
    expect(said.title).toContain("3m ago");
    expect(said.title).toContain("now on Bash");
    // The counter is spelled out for a reader who does not know what "+12" counts.
    expect(said.title).toContain("12 calls since");
    // And the ellipsis's other half: the full text, whatever the cell clipped.
    expect(said.title).toContain("Now implementing.");
  });

  test("the chip counts this turn's tools, and caps at the ring it is read from", () => {
    // COUNTED OVER THE TURN since live-row v3 PR 2, not over the sentence. The
    // panel now gives every actor the same answer — "how much has this one done
    // in its current stretch of work" — and for a main loop that stretch is its
    // prompt. The sentence's own staleness moves into the sentence's tooltip.
    const chip = (toolsThisTurn: number | null) => {
      document.body.replaceChildren();
      paint(
        live([
          session({
            sessionId: "s1",
            said: { text: "Dispatching the finders.", atIso: NOW_ISO, skipped: [], truncated: false },
            toolsThisTurn,
            toolName: null,
            agents: [agent({ agentId: "ag-1" }), agent({ agentId: "ag-2" })],
          }),
        ]),
      );
      return block("s1").querySelector<HTMLElement>(".live-krow.main .live-since:not(.wait)");
    };

    expect(chip(12)!.textContent).toBe("12 tools");
    expect(chip(1)!.textContent).toBe("1 tool");
    // A LOWER BOUND at the cap: hook POSTs are fire-and-forget and the ring
    // holds 64, so a flat "64" would be the one number here pretending to be
    // exact.
    expect(chip(64)!.textContent).toBe("64+ tools");
    expect(chip(64)!.title).toContain("at least 64");
  });

  test("an unknown count claims nothing, while the wait beside it still shows", () => {
    // THE WHOLE POINT OF THE NULL, and the PR 2 split's whole point beside it.
    // `null` is UNKNOWN — the minutes after a restart, when the ring is
    // memory-only while the tail beside it is restored from disk — so no count
    // is drawn at all rather than a confident zero.
    //
    // THE WAIT IS NOT AFFECTED BY THAT, and it used to be: the wait was the
    // other branch of one chip that the count picked between, so an unknown
    // count silently suppressed it. The wait is not a claim the ring makes —
    // "two of this session's agents are running" is read off the agent rows
    // right below it — so a restart that costs the count must not cost it too.
    const withCount = (toolsThisTurn: number | null) =>
      live([
        session({
          sessionId: "s1",
          said: { text: "Dispatching the finders.", atIso: NOW_ISO, skipped: [], truncated: false },
          toolsThisTurn,
          toolName: null,
          agents: [agent({ agentId: "ag-1" }), agent({ agentId: "ag-2" })],
        }),
      ]);

    const first = paint(withCount(0));
    const chips = () =>
      [...block("s1").querySelectorAll<HTMLElement>(".live-krow.main .live-since")].map(
        (c) => c.textContent,
      );
    // A ZERO IS A CLAIM and is drawn as one: the ring was watching this turn and
    // has seen nothing yet, which is the ordinary reading two seconds into a
    // prompt — and now it reads alongside the wait rather than instead of it.
    expect(chips()).toEqual(["0 tools", "waiting on 2"]);

    poll(first, withCount(null));
    expect(chips()).toEqual(["waiting on 2"]);
    // The sentence is unaffected: unknown busy-ness is not unknown prose.
    expect(block("s1").querySelector(".live-kid > .live-say")!.textContent).toBe(
      "Dispatching the finders.",
    );
  });

  test("a blocked session shows what it said and never claims a wait", () => {
    // The gate #99 put on the WAIT stays on the wait. A `needs-attention` row
    // is stopped at a permission prompt: its parent line says "waiting for
    // you", and a chip claiming it is waiting on the fan-out would be two
    // contradictory accounts of one blocked loop. The sentence is not a claim
    // about now — it is a quotation carrying its own clock — so it is still
    // RENDERED, which is what this asserts.
    // WHETHER IT IS SEEN IS A WIDTH QUESTION, and the answer is no at one width:
    // the phone block (<= 560px) hides a `main loop` sentence on any row that
    // draws an attention message, so the message can have the line. That is CSS
    // and this suite has no stylesheet — the assertion below is about the DOM
    // and is deliberately unchanged. See `.live-row:has(.live-attn-msg)` in
    // src/styles.ts and its guard in test/stylesheet.test.ts.
    for (const state of ["needs-attention", "idle"] as const) {
      document.body.replaceChildren();
      paint(
        live([
          session({
            sessionId: "s1",
            state,
            said: { text: "Waiting for your call on the migration.", atIso: NOW_ISO, skipped: [], truncated: false },
            toolsSince: 0,
            toolName: null,
            agents: [agent({ agentId: "ag-1" })],
          }),
        ]),
      );
      expect(block("s1").querySelector(".live-kid > .live-say")!.textContent).toBe(
        "Waiting for your call on the migration.",
      );
      expect(block("s1").querySelector(".live-krow.main .live-since")).toBeNull();
    }
  });

  test("BOTH chips on a delegating turn — the count and the wait are independent", () => {
    // THE PR 2 SPLIT, and the regression it was made to fix. The two chips used
    // to be branches of one ladder that `toolsSince` picked between, and the
    // exclusivity was fine while the count was "calls since the sentence": a
    // loop that had made none since it spoke was exactly the loop worth calling
    // blocked. Counting the TURN instead made the wait branch unreachable — a
    // `Task` dispatch is itself a counted `PreToolUse`, so a delegating turn has
    // at least one by construction and the `n === 0` the wait tested for cannot
    // happen on the only row that could show it. Two independent elements is
    // the fix, and this is the case that must draw both.
    paint(
      live([
        session({
          sessionId: "s1",
          said: { text: "Finders dispatched; reading the schema meanwhile.", atIso: NOW_ISO, skipped: [], truncated: false },
          toolsThisTurn: 12,
          toolName: "Read",
          agents: [agent({ agentId: "ag-1" }), agent({ agentId: "ag-2" })],
        }),
      ]),
    );
    const chips = [...block("s1").querySelectorAll<HTMLElement>(".live-krow.main .live-since")];
    expect(chips.map((c) => c.textContent)).toEqual(["12 tools", "waiting on 2"]);
    // The class is the whole visual difference between the panel's two chip
    // voices — muted border/muted text by default, the working dot's accent
    // under `.wait` — and nothing else in the DOM distinguishes them, so a
    // dropped class is a silent regression to one voice. The count is the quiet
    // one: bookkeeping. Only the claim about live subagents earns the accent.
    expect(chips.map((c) => c.classList.contains("wait"))).toEqual([false, true]);
  });

  test("a NEGATIVE counter is not a zero, and draws no COUNT at all", () => {
    // The guard is `Number.isInteger(n) && n >= 0`, not truthiness. Nothing on
    // this machine manufactures a negative, but the field crosses a network
    // boundary as a plain JSON number and `-1 tools` is not a thing a ring can
    // report. The wait beside it is unaffected — it is not read off this number.
    paint(
      live([
        session({
          sessionId: "s1",
          said: { text: "Dispatching the finders.", atIso: NOW_ISO, skipped: [], truncated: false },
          toolsThisTurn: -1,
          toolName: null,
          agents: [agent({ agentId: "ag-1" }), agent({ agentId: "ag-2" })],
        }),
      ]),
    );
    expect(block("s1").querySelector(".live-krow.main .live-since:not(.wait)")).toBeNull();
    // The sentence is unaffected — a broken counter is not broken prose.
    expect(block("s1").querySelector(".live-kid > .live-say")!.textContent).toBe(
      "Dispatching the finders.",
    );
  });

  test("an AGENT row draws its own count, and a finished one keeps it", () => {
    // CAMPAIGN ACCEPTANCE: every actor answers the same question. The agent's
    // stretch of work is "since this dashboard first saw it", which has no
    // anchor to compare against — the entry's existence IS the window — so the
    // count survives the agent's own `SubagentStop` and rides the `done` row for
    // the whole just-finished window. Blanking it there would empty most of a
    // landed fan-out, which is when a reader is actually looking.
    paint(
      live([
        session({
          sessionId: "s1",
          toolName: null,
          agents: [
            agent({ agentId: "ag-1", toolCount: 7, toolName: "Grep", toolSummary: "TODO src/" }),
            agent({ agentId: "ag-2", state: "just-finished", toolCount: 31 }),
            // No count at all: an unarmed host, an agent whose first call has
            // not landed, or the minutes after a restart. NO ELEMENT — never an
            // em dash and never a `0`.
            agent({ agentId: "ag-3" }),
          ],
        }),
      ]),
    );
    const chipOf = (id: string) =>
      block("s1").querySelector<HTMLElement>(`.live-krow[data-agent="${id}"] .live-since`);
    expect(chipOf("ag-1")!.textContent).toBe("7 tools");
    expect(chipOf("ag-2")!.textContent).toBe("31 tools");
    expect(chipOf("ag-3")).toBeNull();
    // AND IT DOES NOT SATURATE, unlike the loop's: the ring that bounds the
    // loop's count at 64 is a different structure, and borrowing its ceiling
    // would understate an agent that really did make 200 calls. The tooltip
    // carries the two caveats the number cannot: the lost-POST lower bound and
    // the re-sight case behind the 32-agent LRU.
    document.body.replaceChildren();
    paint(
      live([
        session({
          sessionId: "s1",
          toolName: null,
          agents: [agent({ agentId: "ag-1", toolCount: 200 })],
        }),
      ]),
    );
    const chip = chipOf("ag-1")!;
    expect(chip.textContent).toBe("200 tools");
    expect(chip.title).toContain("at least 200");
    expect(chip.title).toContain("re-sighted");
  });

  test("a whitespace-only sentence draws no line at all", () => {
    // `s.said.text` is TRUTHY for "   ". Drawing it gives the row a bright EMPTY
    // second line — the one output this feature must never produce. The server's
    // sanitizer nulls whitespace-only text today, so this is latent coupling
    // rather than a live bug, and the panel should not need a sanitizer two
    // modules away to know what it is rendering.
    paint(
      live([
        session({
          sessionId: "s1",
          said: { text: "   ", atIso: NOW_ISO, skipped: [], truncated: false },
          toolsSince: 4,
          toolName: "Bash",
          toolSummary: "bun test",
          agents: [agent({ agentId: "ag-1" })],
        }),
      ]),
    );
    expect(block("s1").querySelector(".live-say")).toBeNull();
    // ...and the row falls back to its quiet cell rather than going blank.
    expect(block("s1").querySelector(".live-krow.main .live-tool.idle")).not.toBeNull();
  });

  test("NO tool tail on a subagent row either — the name is in the row's tooltip", () => {
    // THE LAST CALLER WENT TOO (live-row v3 PR 4, fix round). The tail survived
    // here on the argument that an agent row "has no second account of itself",
    // and this PR falsified it twice over: the agent's own sentence tooltip says
    // `now on Grep` and the row's `title` says it again. Three actors each
    // naming a tool is the repetition the uniform line exists to remove — and
    // the tail was the copy that cost layout (780px went 4 counted defects → 2,
    // 560px 9 → 4, the deleted defects being this cell giving way).
    paint(
      live([
        session({
          sessionId: "s1",
          said: null,
          toolsSince: null,
          agents: [agent({ agentId: "ag-1", toolName: "Bash", toolSummary: "bun test" })],
        }),
      ]),
    );
    const row = block("s1").querySelector<HTMLElement>('.live-krow[data-agent="ag-1"]')!;
    expect(row.querySelector(".live-tool")).toBeNull();
    // Both halves survive in the tooltip — a running agent says `now on`, so the
    // row cannot be read as narrating an agent that has already returned.
    expect(row.title).toContain("now on: Bash bun test");
  });

  test("the count is a CHIP on every rung now, and the tool tail no longer prints it", () => {
    // WHAT #113 DID AND WHERE IT WENT. The tool tail used to swallow the count
    // (`Bash · 12 tools`) so the row would stop spending itself on 120
    // characters of shell. The tail is gone from this row entirely (live-row v3
    // PR 4) and the count is `liveCountChip`, drawn wherever it is non-null —
    // including on the rungs that used to suppress it because the tail was
    // already printing it. The name is in the row's tooltip.
    const drawn = (n: number | null) => {
      document.body.replaceChildren();
      paint(
        live([
          session({
            sessionId: "s1",
            said: null,
            toolsSince: null,
            toolsThisTurn: n,
            toolName: "Bash",
            toolSummary: "run the suite",
            agents: [agent({ agentId: "ag-1" })],
          }),
        ]),
      );
      return block("s1").querySelector<HTMLElement>(".live-krow.main .live-since:not(.wait)");
    };
    // A ZERO IS A CLAIM (the ring watched this turn and has seen nothing yet —
    // the ordinary reading two seconds into a prompt) and is drawn as one.
    expect(drawn(0)!.textContent).toBe("0 tools");
    expect(drawn(1)!.textContent).toBe("1 tool");
    expect(drawn(12)!.textContent).toBe("12 tools");
    // A LOWER BOUND at the cap: the ring holds 64, so a flat "64" would be the
    // one number on this row pretending to be exact.
    expect(drawn(64)!.textContent).toBe("64+ tools");
    expect(drawn(9999)!.textContent).toBe("64+ tools");
    // NULL IS UNKNOWN — a dashboard restarted mid-turn, whose ring is younger
    // than the turn it is being asked about. No chip, no placeholder, no zero.
    expect(drawn(null)).toBeNull();
    // And no tool tail on this row at any of them: the name is one hover away.
    expect(block("s1").querySelector(".live-krow.main .live-tool-name")).toBeNull();
    expect(block("s1").querySelector<HTMLElement>(".live-krow.main")!.title).toContain(
      "now on Bash run the suite",
    );
  });

  test("THE SCREENSHOT ROW: a solo session narrates and counts on its main-loop row", () => {
    // The row that started this — a solo session, no subagents. It read
    // `Bash curl -s
    // "http://127.0.0.1:8787/api/live" -o /tmp/live.json -w "http %{ht`: 120
    // characters of shell in `.live-marks`, the most width-starved cell on the
    // panel.
    //
    // AND IT IS THE ROW BOTH `said` GATES USED TO EXCLUDE. `said` was served
    // only to sessions with subagents, because it costs a database read; PR 4
    // lifted that gate and the query filter behind it together, so this row —
    // the commonest kind on the panel — finally says what it is doing rather
    // than which file it is touching.
    paint(
      live([
        session({
          sessionId: "s1",
          said: { text: "Measuring what the live payload actually costs.", atIso: NOW_ISO, skipped: [], truncated: false },
          toolsSince: 3,
          toolsThisTurn: 12,
          toolName: "Bash",
          toolSummary: "Measure /api/live payload composition",
          agents: [],
        }),
      ]),
    );
    const b = block("s1");
    // A MAIN-LOOP ROW EVEN WITH NOTHING TO DELEGATE TO (live-uniform PR 2), and
    // that is the inversion this PR is: the model, the count and the sentence sit
    // at the SAME x whether or not the session fanned out.
    expect(b.querySelector(".live-krow.main")).not.toBeNull();
    expect(b.querySelector(".live-kids")!.className).toBe("live-kids solo");
    // The count is a chip on that row, not in `.live-marks`.
    expect(b.querySelector(".live-marks .live-since")).toBeNull();
    expect(b.querySelector<HTMLElement>(".live-krow.main .live-since")!.textContent).toBe(
      "12 tools",
    );
    // ...and the sentence is a line of its own INSIDE the main-loop row's kid,
    // never a direct child of the block.
    expect(b.querySelector(":scope > .live-say")).toBeNull();
    const say = b.querySelector<HTMLElement>(".live-kid > .live-say")!;
    expect(say.textContent).toBe("Measuring what the live payload actually costs.");
    expect(say.title).toContain("3 calls since");
    expect(say.title).toContain("now on Bash");
    // The tool SUMMARY survives in a tooltip — the main-loop row's, which is the
    // row that has anything to say about the tool at all.
    expect(b.querySelector<HTMLElement>(".live-parent")!.title).toBe("");
    expect(b.querySelector<HTMLElement>(".live-krow.main")!.title).toContain(
      "Measure /api/live payload composition",
    );
  });

  test("ACCEPTANCE: solo, fan-out and collapsed put the same three facts in the same place", () => {
    // THE POINT OF live-uniform PR 2, as a structural pin. The model, the count
    // and the sentence are drawn by ONE function into ONE shape — a `.live-kid`
    // at the same 36px indent, holding a `.live-krow.main` — whether the session
    // delegated to five agents, to none, or has its fan-out collapsed away. A DOM
    // test cannot measure x, so what it holds is the structure the x comes from:
    // same ancestor chain, same classes, same order.
    const s = (id: string, agents: LiveAgentRow[]) =>
      session({
        sessionId: id,
        said: { text: `${id} is saying something.`, atIso: NOW_ISO, skipped: [], truncated: false },
        toolsThisTurn: 12,
        toolName: "Bash",
        agents,
      });
    const fan = [1, 2, 3, 4, 5].map((n) => agent({ agentId: `ag-${n}`, state: "just-finished" }));
    const first = paint(live([s("solo", []), s("fan", fan), s("shut", fan)]));
    // `shut` is collapsed by the reader; `fan` is opened by the reader, since a
    // fully returned fan-out defaults closed.
    click(twisty("fan")!);
    poll(first, live([s("solo", []), s("fan", fan), s("shut", fan)]));
    expect(agentIds(block("fan")).length).toBe(5);
    expect(agentIds(block("shut")).length).toBe(0);

    for (const id of ["solo", "fan", "shut"]) {
      const b = block(id);
      // The main-loop row is the FIRST kid of the block's `.live-kids`, which is
      // the LAST child of the block — one x, one vertical position, every shape.
      const kids = b.lastElementChild!;
      expect(kids.classList.contains("live-kids")).toBe(true);
      const kid = kids.firstElementChild!;
      expect(kid.className).toBe("live-kid"); // the 36px indent, on all three
      const row = kid.firstElementChild!;
      expect(row.className).toBe("live-krow main");
      // The three facts, in one order: type, model, count — then the sentence on
      // its own line inside the same kid.
      expect([...row.children].map((c) => c.className)).toEqual([
        "live-kdot main",
        "live-ktype",
        "live-kmodel",
        "live-since",
        "live-rail",
      ]);
      expect(row.querySelector(".live-kmodel")!.textContent).toBe("Opus 5");
      expect(row.querySelector(".live-since")!.textContent).toBe("12 tools");
      expect(kid.querySelector(":scope > .live-say")!.textContent).toBe(
        `${id} is saying something.`,
      );
      // …and none of the three is ALSO on the session line.
      expect(b.querySelector(".live-parent .live-model")).toBeNull();
      expect(b.querySelector(".live-marks .live-since")).toBeNull();
      // ANYWHERE IN THE BLOCK, not just as a direct child of it. `:scope >` is
      // the pin that says "the session line has no sentence under it", and it
      // passes just as happily if a SECOND copy is re-added inside `.live-parent`
      // or beside the main-loop row — which is exactly the regression the
      // one-sentence-per-actor rule exists to prevent. None of these fixtures'
      // agents say anything, so the loop's is the only sentence in the block.
      expect(b.querySelector(":scope > .live-say")).toBeNull();
      expect(b.querySelectorAll(".live-say").length).toBe(1);
    }
    // The ONE difference, and it is a marker for the stylesheet rather than a
    // layout of its own: only the agentless block is `.solo`, because only it has
    // an empty twisty slot for the connector to hang off.
    expect(block("solo").querySelector(".live-kids")!.className).toBe("live-kids solo");
    expect(block("fan").querySelector(".live-kids")!.className).toBe("live-kids");
    expect(block("shut").querySelector(".live-kids")!.className).toBe("live-kids");
    // No twisty at all on the agentless one — an "expand 0 subagents" control is
    // what the `.solo` connector rule exists because there is no such thing as.
    expect(twisty("solo")).toBeNull();
  });

  test("ACCEPTANCE, said = null: the count keeps its place ahead of the quiet cell", () => {
    // THE HALF THE MEASUREMENT FIXTURES COULD NOT SEE. Every shape measured for
    // live-uniform PR 2 carried a sentence, and a sentence-bearing row has no
    // quiet cell at all — so the shape that ships with narration OFF, or in the
    // minutes before the first prose lands, was never pinned.
    //
    // WHY IT MATTERS AT ALL: `.live-krow .live-tool` is `flex: 1 1000 auto`. It
    // GROWS as well as shrinks, so with the quiet cell emitted first it eats the
    // row's free width and pushes `12 tools` to the panel's right edge — while
    // the row one line below it, which happens to have said something, keeps the
    // same chip hard against the model. Two x for one chip, decided by prose:
    // the exact non-uniformity this PR exists to delete. A DOM test cannot
    // measure x, so it holds the ORDER the x comes from.
    const s = (id: string, agents: LiveAgentRow[]) =>
      session({ sessionId: id, said: null, toolsThisTurn: 12, toolName: null, agents });
    const fan = [1, 2, 3].map((n) => agent({ agentId: `ag-${n}` }));
    const first = paint(live([s("solo", []), s("fan", fan), s("shut", fan)]));
    click(twisty("shut")!); // a running fan-out defaults OPEN, so collapse this one
    poll(first, live([s("solo", []), s("fan", fan), s("shut", fan)]));
    expect(agentIds(block("fan")).length).toBe(3);
    expect(agentIds(block("shut")).length).toBe(0);

    for (const id of ["solo", "fan", "shut"]) {
      const row = block(id).querySelector<HTMLElement>(".live-krow.main")!;
      // THE COUNT IS THE FOURTH CELL in all three shapes, exactly where the
      // sentence-bearing rows above put it, and the elastic cell trails it.
      expect([...row.children].map((c) => c.className)).toEqual([
        "live-kdot main",
        "live-ktype",
        "live-kmodel",
        "live-since",
        "live-tool idle",
        "live-rail",
      ]);
      expect(row.querySelector(".live-since")!.textContent).toBe("12 tools");
      // No sentence anywhere in the block: this is the shape narration-off ships.
      expect(block(id).querySelectorAll(".live-say").length).toBe(0);
    }
    // …and the em-dash row is what a quiet SOLO session costs: uniformity has a
    // price and this is it, stated rather than discovered.
    expect(block("solo").querySelector<HTMLElement>(".live-krow.main .live-tool")!.textContent).toBe(
      "—",
    );
    for (const id of ["fan", "shut"]) {
      expect(block(id).querySelector<HTMLElement>(".live-krow.main .live-tool")!.textContent).toBe(
        "waiting on 3 subagents",
      );
    }
  });

  test("a subagent row never borrows the parent's count — and prints no `N` inside a cell", () => {
    // The ring is fed by the SESSION's own PreToolUse, so there is no honest
    // count to draw on a child row from it. Passing the parent's would be
    // attributing the main loop's work to whichever agent happened to be drawn.
    paint(
      live([
        session({
          sessionId: "s1",
          said: null,
          toolsSince: null,
          toolsThisTurn: 12,
          toolName: "Bash",
          toolSummary: "run the suite",
          agents: [agent({ agentId: "ag-1", toolName: "Grep", toolSummary: "toolsThisTurn" })],
        }),
      ]),
    );
    const kid = block("s1").querySelector<HTMLElement>('.live-krow[data-agent="ag-1"]')!;
    // The parent's `12 tools` is on the parent's own rung, never here: this
    // agent has no `toolCount`, so it draws no count chip at all.
    expect(kid.querySelector(".live-since")).toBeNull();
    // There has never been a count INSIDE a cell on an agent row, and since
    // live-row v3 PR 4 there is no such shape anywhere — no cell either: an
    // actor's count is a chip on the row, on every row of the panel.
    expect(kid.querySelector(".live-tool-n")).toBeNull();
    expect(kid.querySelector(".live-tool")).toBeNull();
  });

  test("the tooltip's tool clause reads `last tool call` on a session that is not working", () => {
    // The working side of this branch was tested and the other was not, and the
    // two say opposite things about the same field: `now on Bash` is a claim
    // about a live loop, `last tool call Bash` is a fact about a finished turn.
    paint(
      live([
        session({
          sessionId: "s1",
          state: "idle",
          said: { text: "All green — handing back.", atIso: NOW_ISO, skipped: [], truncated: false },
          toolsSince: 2,
          toolName: "Bash",
          toolSummary: "make test",
          agents: [agent({ agentId: "ag-1" })],
        }),
      ]),
    );
    const said = block("s1").querySelector<HTMLElement>(".live-kid > .live-say")!;
    expect(said.title).toContain("last tool call Bash");
    expect(said.title).not.toContain("now on Bash");
  });

  test("a blocked row's tooltip does not claim the loop is between tool calls", () => {
    // "between tool calls" describes a loop that is BETWEEN them. A
    // `needs-attention` session is stopped at a permission prompt — its parent
    // line says "waiting for you" — so the same tooltip asserting it is midway
    // through a turn is the row contradicting the line above it. A non-working
    // row with no live tool gets no tool clause at all.
    paint(
      live([
        session({
          sessionId: "s1",
          state: "needs-attention",
          said: { text: "Waiting for your call on the migration.", atIso: NOW_ISO, skipped: [], truncated: false },
          toolsSince: 0,
          toolName: null,
          agents: [agent({ agentId: "ag-1" })],
        }),
      ]),
    );
    const said = block("s1").querySelector<HTMLElement>(".live-kid > .live-say")!;
    expect(said.title).not.toContain("between tool calls");
    // The clauses it DOES keep are intact — this is a removal, not a blanking.
    expect(said.title).toContain("the last thing this session's own loop said");
    expect(said.title).toContain("no call since");
  });

  test("a sentence this server cannot date drops the clock rather than reading `0s ago`", () => {
    // `liveDuration` floors at zero, so a stamp AHEAD of `generatedAt` renders
    // "0s ago" — permanently, on a host whose clock runs fast, which is exactly
    // the case `toolsSince` already refuses to score (livestate's future-sentence
    // guard). The tooltip gets the counter's treatment: past the skew allowance,
    // the clock clause is dropped rather than clamped. An unparseable stamp is
    // the same answer by a different route, and had no test at all.
    const dated = (atIso: string) => {
      document.body.replaceChildren();
      paint(
        live([
          session({
            sessionId: "s1",
            said: { text: "Now implementing.", atIso, skipped: [], truncated: false },
            toolsSince: null,
            toolName: null,
            agents: [agent({ agentId: "ag-1" })],
          }),
        ]),
      );
      return block("s1").querySelector<HTMLElement>(".live-kid > .live-say")!.title;
    };

    // A minute into the future: past the 30s allowance, so undatable.
    expect(dated(new Date(NOW_MS + 60_000).toISOString())).not.toContain(" ago");
    expect(dated(new Date(NOW_MS + 60_000).toISOString())).toContain(
      "the last thing this session's own loop said",
    );
    // Not parseable at all — same answer.
    expect(dated("not a date")).not.toContain(" ago");
    // Inside the allowance the clock still renders: ordinary NTP drift must not
    // cost the reader the one number that says how stale the quotation is.
    expect(dated(new Date(NOW_MS + 5_000).toISOString())).toContain("0s ago");
    // And the ordinary past case is untouched.
    expect(dated(new Date(NOW_MS - 180_000).toISOString())).toContain("3m ago");
  });

  test("a quiet main loop names what it is waiting on instead of drawing a dash", () => {
    // LADDER ROW 3, shipped in #99 and unchanged by the sentence above it. A
    // null tail on a session that has fanned out is the ORDINARY shape of
    // delegation, not an absence: the loop dispatched and is waiting. The dash
    // it used to draw made the one row that explains the block the only row on
    // it with nothing to read.
    paint(
      live([
        session({
          sessionId: "s1",
          toolName: null,
          toolSummary: null,
          agents: [
            agent({ agentId: "ag-1" }),
            agent({ agentId: "ag-2" }),
            agent({ agentId: "ag-3", state: "just-finished" }),
          ],
        }),
      ]),
    );
    const tail = block("s1").querySelector<HTMLElement>(".live-krow.main .live-tool")!;
    // Two running, one returned — the count is of what is still going, which is
    // what the row's own dots say one line down.
    expect(tail.textContent).toBe("waiting on 2 subagents");
    expect(tail.title).toContain("2 of its");
    // No sentence, so no chip either: the chip belongs to ladder row 1.
    expect(block("s1").querySelector(".live-krow.main .live-since")).toBeNull();
  });

  test("one running subagent is singular, and a returned fan-out is back to the dash", () => {
    const one = paint(
      live([session({ sessionId: "s1", toolName: null, agents: [agent({ agentId: "ag-1" })] })]),
    );
    const tail = block("s1").querySelector<HTMLElement>(".live-krow.main .live-tool")!;
    expect(tail.textContent).toBe("waiting on 1 subagent");
    // The tooltip is singularized with the label, not left saying "1 … run".
    expect(tail.title).toContain("1 of its subagents runs");
    // Nothing running: there is genuinely nothing to name, and claiming a wait
    // on an empty set would be the panel inventing work. A returned fan-out
    // defaults COLLAPSED, so the row has to be asked for before it can be read.
    const done = live([
      session({
        sessionId: "s1",
        toolName: null,
        agents: [agent({ agentId: "ag-1", state: "just-finished" })],
      }),
    ]);
    const second = poll(one, done);
    click(block("s1").querySelector("[data-twisty]")!);
    poll(second, done);
    expect(block("s1").querySelector(".live-krow.main .live-tool")!.textContent).toBe("—");
  });

  test("a blocked or idle session claims no wait, whatever is running under it", () => {
    // Two accounts of one loop must not contradict each other. A row stopped at
    // a permission prompt says "waiting for you" on its parent line; the loop
    // is blocked on the reader, not on the fan-out. An idle session's turn has
    // ended — a background agent outliving it is not something the loop waits
    // on either. Both keep the dash, which claims nothing.
    for (const state of ["needs-attention", "idle"] as const) {
      document.body.replaceChildren();
      paint(
        live([
          session({
            sessionId: "s1",
            state,
            toolName: null,
            agents: [agent({ agentId: "ag-1" })],
          }),
        ]),
      );
      expect(block("s1").querySelector(".live-krow.main .live-tool")!.textContent).toBe("—");
    }
  });

  test("an AGENTLESS quiet cell mentions no subagents at all", () => {
    // THE TOOLTIP THAT OUTLIVED ITS PREMISE. Both strings on this row were
    // written when a `main loop` row implied a rendered fan-out beneath it —
    // the row only existed on a delegating session, and `!tree` returned before
    // the block was built. live-uniform PR 2 deleted both premises, and the
    // strings did not move: a solo session's visible cell said `—` while its
    // hover said "its subagents below are what is running". Captured from the
    // real DOM in the fix round's review, on a session that has never delegated
    // and cannot.
    paint(live([session({ sessionId: "s1", said: null, toolName: null, agents: [] })]));
    const cell = block("s1").querySelector<HTMLElement>(".live-krow.main .live-tool")!;
    expect(cell.textContent).toBe("—");
    expect(cell.title).toBe("this session's own loop is between tool calls");
    // The words the row must not say. Asserted as substrings rather than by
    // equality alone so a reworded clause cannot smuggle them back.
    expect(cell.title).not.toContain("subagent");
    expect(cell.title).not.toContain("below");
    // And a BUSY agentless loop names its tool with the same absent clause —
    // the branch above it in the ternary, which would otherwise be untested.
    document.body.replaceChildren();
    paint(
      live([
        session({ sessionId: "s1", said: null, toolName: "Bash", toolSummary: "make test", agents: [] }),
      ]),
    );
    const busy = block("s1").querySelector<HTMLElement>(".live-krow.main .live-tool")!;
    expect(busy.textContent).toBe("on Bash");
    expect(busy.title).toBe("this session's own loop is on Bash make test");
    expect(busy.title).not.toContain("subagent");
  });

  test("a COLLAPSED block's tooltips point at the twisty, not at rows that are hidden", () => {
    // THE OTHER HALF OF THE SAME PREMISE. `tree` no longer governs the main-loop
    // row — only the agent rows — so a collapsed block draws this row with
    // NOTHING under it. "the rows below are what is working" is then a claim
    // about a part of the page the reader closed. Both tooltips get the same
    // three-state treatment, so both are asserted here: the quiet cell (no
    // sentence) and the wait chip (a sentence).
    const s = (said: LiveSaid | null) =>
      live([
        session({
          sessionId: "s1",
          said,
          toolsThisTurn: 12,
          toolName: null,
          agents: [agent({ agentId: "ag-1" }), agent({ agentId: "ag-2" })],
        }),
      ]);
    // A running fan-out defaults OPEN, so the reader's click is what closes it.
    const first = paint(s(null));
    click(twisty("s1")!);
    const second = poll(first, s(null));
    expect(agentIds(block("s1")).length).toBe(0);
    const cell = block("s1").querySelector<HTMLElement>(".live-krow.main .live-tool")!;
    expect(cell.textContent).toBe("waiting on 2 subagents");
    expect(cell.title).toBe(
      "this session's own loop is between tool calls while 2 of its subagents run — " +
        "the block is collapsed — open the twisty to see them",
    );
    expect(cell.title).not.toContain("rows below");

    // THE WAIT CHIP, same block, same collapse, with a sentence to gate it on.
    const third = poll(second, s({ text: "Fanning out two finders.", atIso: NOW_ISO, skipped: [], truncated: false }));
    expect(agentIds(block("s1")).length).toBe(0);
    const chip = block("s1").querySelector<HTMLElement>(".live-krow.main .live-since.wait")!;
    expect(chip.textContent).toBe("waiting on 2");
    expect(chip.title).toBe(
      "2 of this session's subagents are still running — " +
        "the block is collapsed — open the twisty to see them",
    );
    expect(chip.title).not.toContain("rows below");

    // OPEN IT AGAIN and the original wording is back, because it is true again.
    click(twisty("s1")!);
    poll(third, s({ text: "Fanning out two finders.", atIso: NOW_ISO, skipped: [], truncated: false }));
    expect(agentIds(block("s1")).length).toBe(2);
    expect(
      block("s1").querySelector<HTMLElement>(".live-krow.main .live-since.wait")!.title,
    ).toBe("2 of this session's subagents are still running — the rows below are what is working");
  });

  test("the quiet cell does not claim `between tool calls` while the loop is on one", () => {
    // TWO ACCOUNTS OF ONE LOOP MUST NOT CONTRADICT EACH OTHER — the rule this
    // row exists for, applied to the row itself. With narration off (or on any
    // sentence-less row) the cell said "between tool calls while 2 subagents
    // run" at opacity .5, while the SAME row's `title` said "now on Bash". A
    // busy loop whispering that it is idle is the one thing this cell must not
    // do, so it names the tool, keeps the wait beside it, and is not dimmed.
    paint(
      live([
        session({
          sessionId: "s1",
          said: null,
          toolName: "Bash",
          toolSummary: "bun test",
          agents: [agent({ agentId: "ag-1" }), agent({ agentId: "ag-2" })],
        }),
      ]),
    );
    const cell = block("s1").querySelector<HTMLElement>(".live-krow.main .live-tool")!;
    // The wait survives beside the tool: with narration off this cell is the
    // ONLY place it is drawn, so replacing it wholesale would delete the fact.
    expect(cell.textContent).toBe("on Bash · waiting on 2");
    expect(cell.title).toContain("is on Bash bun test while 2 of its subagents run");
    expect(cell.title).not.toContain("between tool calls");
    expect(cell.className).toBe("live-tool idle busy");

    // A loop that really IS between calls says so, unchanged, and stays dim.
    document.body.replaceChildren();
    paint(
      live([
        session({
          sessionId: "s1",
          said: null,
          toolName: null,
          agents: [agent({ agentId: "ag-1" }), agent({ agentId: "ag-2" })],
        }),
      ]),
    );
    const quiet = block("s1").querySelector<HTMLElement>(".live-krow.main .live-tool")!;
    expect(quiet.textContent).toBe("waiting on 2 subagents");
    expect(quiet.title).toContain("is between tool calls");
    expect(quiet.className).toBe("live-tool idle");

    // AND A BLOCKED ROW NAMES NOTHING. `needs-attention` is stopped at a
    // permission prompt: its parent line says "waiting for you", and the tool it
    // was on when it stopped is not something it is "on" now.
    document.body.replaceChildren();
    paint(
      live([
        session({
          sessionId: "s1",
          state: "needs-attention",
          said: null,
          toolName: "Bash",
          agents: [agent({ agentId: "ag-1" })],
        }),
      ]),
    );
    expect(block("s1").querySelector<HTMLElement>(".live-krow.main .live-tool")!.textContent).toBe(
      "—",
    );
  });

  test("the wait counts every agent, not the ones the +N cap happens to draw", () => {
    // The cap is a rendering limit. A loop waiting on nine agents with six rows
    // shown is still waiting on nine, and a count taken off the drawn rows
    // would quietly shrink to the cap.
    paint(
      live([
        session({
          sessionId: "s1",
          toolName: null,
          agents: Array.from({ length: 9 }, (_, i) => agent({ agentId: `ag-${i}` })),
        }),
      ]),
    );
    expect(block("s1").querySelectorAll("[data-agent]").length).toBe(6);
    expect(block("s1").querySelector(".live-krow.main .live-tool")!.textContent).toBe(
      "waiting on 9 subagents",
    );
  });

  test("the main-loop row carries the session's model, in its children's column", () => {
    // The tier split of a delegating session, readable in one glance: the pill
    // that says so on the parent line sits columns away, at the far right of
    // the row above.
    paint(
      live([
        session({ sessionId: "s1", model: "Fable 5", agents: [agent({ agentId: "ag-1" })] }),
      ]),
    );
    const b = block("s1");
    expect(b.querySelector(".live-krow.main .live-kmodel")!.textContent).toBe("Fable 5");
    expect(b.querySelector<HTMLElement>('[data-agent="ag-1"] .live-kmodel')!.textContent).toBe(
      "opus-5",
    );
  });

  test("an UNTYPED agent's tooltip still carries its last tool call", () => {
    // The ternary this replaced branched the whole tooltip on `agentType`, so
    // an untyped row lost the one line that could identify it at all.
    //
    // Opened explicitly: this session's only agent has FINISHED, which since
    // PR 4 defaults the block to collapsed — so the row under test exists only
    // for a reader who asked for it.
    liveTreeOpen.set("s1", true);
    paint(
      live([
        session({
          sessionId: "s1",
          agents: [
            agent({
              agentId: "ag-1",
              agentType: null,
              state: "just-finished",
              toolName: "Edit",
              toolSummary: "src/x.ts",
            }),
          ],
        }),
      ]),
    );
    const row = document.querySelector<HTMLElement>('[data-agent="ag-1"]')!;
    expect(row.title).toContain("type not known yet");
    expect(row.title).toContain("last tool call: Edit src/x.ts");
    expect(row.title).toContain("started ");
  });

  test("rendering does not reorder the caller's retained payload", () => {
    // `renderLivePanel` used to sort `l.hosts` IN PLACE, writing to the payload
    // webclient.ts holds between polls and hands back to every repaint.
    const payload = live([session({ sessionId: "s1" })]);
    payload.hosts = [
      { host: "mini", sessions: [session({ sessionId: "s1" })], signalLagSeconds: 60, synced: false },
      {
        host: "macpro",
        sessions: [session({ sessionId: "s2" })],
        signalLagSeconds: 60,
        synced: false,
      },
    ];
    const before = payload.hosts.map((h) => h.host);
    paint(payload);
    expect(payload.hosts.map((h) => h.host)).toEqual(before);
    // …while the panel itself is still drawn in host order.
    expect([...document.querySelectorAll(".live-host .pill")].map((n) => n.textContent)).toEqual([
      "macpro",
      "mini",
    ]);
  });

  test("a duplicated session id costs node identity, never a row", () => {
    // A corrupt disk mirror can restore the same session under two host groups
    // (heartbeat.ts restores without deduping). A last-wins keep map plus
    // `replaceWith` — which MOVES a node — silently deleted one of the two.
    const dup = () =>
      live([session({ sessionId: "dup", title: "one" }), session({ sessionId: "dup", title: "two" })]);
    const first = paint(dup());
    expect(first.querySelectorAll('.live-row[data-session="dup"]').length).toBe(2);

    const second = poll(first, dup());
    expect(second.querySelectorAll('.live-row[data-session="dup"]').length).toBe(2);
    expect(document.querySelectorAll('.live-row[data-session="dup"]').length).toBe(2);
    // Both are still real, clickable blocks.
    for (const b of document.querySelectorAll<HTMLElement>('.live-row[data-session="dup"]')) {
      location.hash = "";
      click(b.querySelector("[data-parent-row]")!);
      expect(location.hash).toBe("#/session/dup");
    }
  });

  test("a finished agent does not narrate a live tool", () => {
    paint(
      live([
        session({
          sessionId: "s1",
          agents: [
            agent({ agentId: "run", state: "running", toolName: "Grep", toolSummary: "phase(" }),
            agent({
              agentId: "fin",
              state: "just-finished",
              toolName: "Edit",
              toolSummary: "src/x.ts",
            }),
          ],
        }),
      ]),
    );
    const running = document.querySelector<HTMLElement>('[data-agent="run"]')!;
    const finished = document.querySelector<HTMLElement>('[data-agent="fin"]')!;
    // Neither row DRAWS a tool cell any more (PR 4 fix round) — the distinction
    // moved into the tooltip, where it can be stated in words instead of implied
    // by a cell's presence.
    expect(running.querySelector(".live-tool")).toBeNull();
    expect(finished.querySelector(".live-tool")).toBeNull();
    expect(running.title).toContain("now on: Grep phase(");
    // Kept as what it is — the last thing that agent was seen doing.
    expect(finished.title).toContain("last tool call: Edit src/x.ts");
  });

  test("a prompt-authored tool summary is TEXT, never markup", () => {
    // A `Bash` summary is the command line verbatim — prompt-authored content
    // arriving from another machine. Since PR 4's fix round it reaches the panel
    // only through `title`, which is a PROPERTY assignment and never parsed as
    // markup; the tool NAME still reaches the quiet cell as a text node.
    paint(
      live([
        session({
          sessionId: "s1",
          toolName: "<b>Bash</b>",
          toolSummary: "<img src=x onerror=alert(1)>",
          said: null,
          agents: [
            agent({
              agentId: "ag-1",
              toolName: "Bash",
              toolSummary: "<img src=x onerror=alert(1)>",
            }),
          ],
        }),
      ]),
    );
    const row = document.querySelector<HTMLElement>('[data-agent="ag-1"]')!;
    expect(row.querySelector("img")).toBeNull();
    expect(row.title).toContain("<img src=x onerror=alert(1)>");
    // The main loop's quiet cell prints the NAME, as characters.
    const cell = block("s1").querySelector<HTMLElement>(".live-krow.main .live-tool")!;
    expect(cell.querySelector("b")).toBeNull();
    expect(cell.textContent).toContain("<b>Bash</b>");
  });

  test("a folded ghost stays ONE LINE — no sentence, and no stale count either", () => {
    // THE FOLD WINS, and since live-row v3 PR 4 it has to win over two things
    // rather than one. The sentence is the obvious half: a ghost is one line by
    // definition, and the server already nulls `said` for a row IT judges folded
    // (this asserts the CLIENT's own fold, on its own clock — the two can
    // disagree at the IDLE_FOLD_MS boundary, so the row on screen is the one
    // this decides).
    //
    // THE COUNT IS THE HALF THAT IS EASY TO MISS. `toolsThisTurn` is anchored to
    // the last `UserPromptSubmit` and cleared by `Stop` — but a turn that
    // DECAYED to idle never got a `Stop`, so the anchor survives and the payload
    // keeps serving a count. Drawn, it reads `12 tools` beside `idle 2h`: a
    // confident claim about a turn that ended hours ago, on the one row whose
    // whole job is to be quiet.
    const ghost = session({
      sessionId: "old",
      state: "idle",
      // Quiet for two hours: over IDLE_FOLD_MS, so it folds.
      lastActiveAtMs: NOW_MS - 2 * 60 * 60_000,
      stateSinceIso: new Date(NOW_MS - 2 * 60 * 60_000).toISOString(),
      toolName: "Bash",
      toolSummary: "sleep 1",
      said: { text: "Sleeping for a second before the next check.", atIso: NOW_ISO, skipped: [], truncated: false },
      toolsSince: 2,
      toolsThisTurn: 12,
      agents: [agent({ agentId: "ag-1" })],
    });
    paint(live([session({ sessionId: "s1" }), ghost]));
    const b = block("old");
    expect(b.closest("details.live-fold")).not.toBeNull();
    expect(b.querySelector(".live-kids")).toBeNull();
    expect(b.querySelector(".live-say")).toBeNull();
    expect(b.querySelector(".live-since")).toBeNull();
    // ONE LINE, exactly: the parent row and nothing else in the block.
    expect(b.children.length).toBe(1);
    // The tool name is still recoverable — the fold hides prose, not facts.
    expect(b.querySelector<HTMLElement>(".live-parent")!.title).toContain("Bash sleep 1");
  });
});

// --- the rail ----------------------------------------------------------------

describe("the money rail", () => {
  // ONE TRACK SINCE live-row v3, and these assertions moved from "four cells" to
  // "the full track list, cost first" rather than being deleted. The invariant
  // #62 established is that a CHILD ROW FILLS EXACTLY THE COST CELL — it was
  // never "four" — so what has to hold is that every rail on the panel emits the
  // same number of cells and that the cost is the first of them, whatever the
  // list is. Burn and % by reset are now the cost cell's tooltip, and `% ctx`
  // has moved out of the rail entirely (`.live-main`, beside the age).
  test("every rail on the panel has the same cells, parent and child alike", () => {
    // The alignment invariant, and the only part of it a DOM test can hold: the
    // tracks are fixed in CSS, so a parent's cost and a child's cost share an x
    // for as long as both rails have the same number of cells and the cost is
    // the first of them.
    paint(
      live([
        session({
          sessionId: "s1",
          burnPerHour: 3.2,
          contextPct: 25,
          agents: [agent({ agentId: "ag-1" }), agent({ agentId: "ag-2" })],
        }),
      ]),
    );
    const rails = [...block("s1").querySelectorAll(".live-rail")];
    // The session's own line + the `main loop` row + one per subagent. The main
    // loop row's cell is empty — it carries no figures — but a row with no rail
    // has no right boundary either, and its tool tail ran the full width of the
    // panel straight through the money column.
    expect(rails.length).toBe(4);
    for (const r of rails) expect(r.childElementCount).toBe(1);
    // The cost is cell ONE on every rail that carries one.
    for (const r of rails) {
      const first = r.firstElementChild!;
      expect(first.textContent === "" || first.classList.contains("live-cost")).toBe(true);
    }
    // A child fills exactly that cell and nothing else.
    const kid = document.querySelector<HTMLElement>('[data-agent="ag-1"] .live-rail')!;
    expect([...kid.children].map((c) => c.textContent)).toEqual(["$0.42"]);
  });

  test("burn and % by reset are the cost cell's tooltip, not columns of their own", () => {
    // They left the rail because "$52.88/h" on one row answers nothing a reader
    // acts on — the 5-hour bucket is account-wide, so a row's share only reads
    // added to the rest (the panel head does that). Nothing is DELETED, which is
    // what this holds: both figures are still on the row, in the cell they used
    // to sit beside.
    paint(
      live([
        session({ sessionId: "s1", sessionCostUSD: 12.5, burnPerHour: 3.2, contextPct: 25 }),
      ]),
    );
    const rail = block("s1").querySelector<HTMLElement>(".live-rail")!;
    expect(rail.textContent).toBe("$12.50");
    expect(rail.querySelector(".live-burn")).toBeNull();
    expect(rail.querySelector(".live-reset")).toBeNull();
    // `% ctx` is not in the rail at all any more — it is beside the age.
    expect(rail.querySelector(".live-ctx")).toBeNull();
    const cost = rail.querySelector<HTMLElement>(".live-cost")!;
    expect(cost.title).toContain("session cost (subagents included)");
    expect(cost.title).toContain("$3.20/h measured over the last 15 minutes");
  });

  test("a row with no burn yet says only what it knows", () => {
    // Composed from clauses rather than a template with holes in it: the first
    // minute of a session, and every remote row between syncs, has no burn.
    paint(live([session({ sessionId: "s1", sessionCostUSD: 12.5, burnPerHour: null })]));
    const cost = block("s1").querySelector<HTMLElement>(".live-cost")!;
    expect(cost.title).toBe("session cost (subagents included)");
  });

  test("the main loop row draws a rail too, and its cell is empty", () => {
    // The one row on the panel that had none. Its tool tail is `flex: 1 1 auto`,
    // so with nothing to its right it ran the full width of the panel and
    // crossed under the money column of every row above and below it.
    //
    // THE ONE GENUINELY EMPTY CELL ON THE PANEL, and this is the only test that
    // says so. A second test asserted the identical `childElementCount === 1`
    // and `textContent === ""` pair for a session with no figures — the same
    // claim about a different row, which is now a DIFFERENT claim (see below:
    // that row draws a dash, because it has a tooltip and an empty grid item
    // cannot be hovered). Empty here means empty: no text and nothing to hover.
    paint(
      live([session({ sessionId: "s1", toolName: "Bash", agents: [agent({ agentId: "ag-1" })] })]),
    );
    const main = block("s1").querySelector<HTMLElement>("[data-parent-row].live-krow")!;
    const rail = main.querySelector<HTMLElement>(".live-rail")!;
    expect(rail.childElementCount).toBe(1);
    expect(rail.textContent).toBe("");
    expect(rail.firstElementChild!.getAttribute("title")).toBeNull();
    // And it is the LAST thing on the row — the tail's right boundary, not a
    // cell wedged in front of it.
    expect(main.lastElementChild).toBe(rail);
  });

  test("a session with no cost still emits the cell, as a dash", () => {
    // Otherwise the first row of the night — no cost, no burn, no context — is
    // the one that shifts the column for everything under it. It is a DASH and
    // not an empty cell because the cell carries a tooltip: `.live-rail` is a
    // grid with `align-items: baseline`, so an empty item is zero-height and
    // nothing can hover it.
    paint(live([session({ sessionId: "s1", sessionCostUSD: null, burnPerHour: null })]));
    const rail = block("s1").querySelector<HTMLElement>(".live-rail")!;
    expect(rail.childElementCount).toBe(1);
    expect(rail.textContent).toBe("—");
    const cost = rail.querySelector<HTMLElement>(".live-cost")!;
    // Muted like a zero: it must not be the loudest thing in its own column.
    expect(cost.classList.contains("zero")).toBe(true);
    expect(cost.title).toBe("no cost yet — this session has never rendered a status line");
  });

  test("a NULL cost with a live burn still shows the burn — in the tooltip", () => {
    // THE REGRESSION THIS FILE MISSED. `sessionCostUSD` is null for a session
    // that has never rendered a status line (`rec.latest?.sessionCostUSD ?? null`
    // in routes.ts) — a hook-born row, the normal state of a session on a mac
    // that has not printed a status line yet. Its burn is DB-derived and can be
    // perfectly live. `railCell` returned early on a null text, BEFORE assigning
    // the tooltip, so both figures live-row v3 moved into that tooltip vanished
    // from the row entirely: an empty cell, and no way to reach either number.
    paint(live([session({ sessionId: "s1", sessionCostUSD: null, burnPerHour: 3.2 })]));
    const cost = block("s1").querySelector<HTMLElement>(".live-cost")!;
    expect(cost.textContent).toBe("—");
    expect(cost.title).toContain("no cost yet");
    expect(cost.title).toContain("$3.20/h measured over the last 15 minutes");
  });

  test("the rail carries only numbers — no pills sneak back into it", () => {
    paint(
      live([
        session({ sessionId: "s1", burnPerHour: 3.2, contextPct: 25, compactionPending: true }),
      ]),
    );
    expect(block("s1").querySelector(".live-rail .pill")).toBeNull();
  });

  test("a zero cost is muted on a child exactly as it is on its parent", () => {
    // Same figure, same column, one line apart: muting only the parent made
    // "$0.00" read as two different numbers depending on which row it sat on.
    paint(
      live([
        session({
          sessionId: "s1",
          sessionCostUSD: 0,
          agents: [agent({ agentId: "ag-0", costUSD: 0 }), agent({ agentId: "ag-1", costUSD: 4.2 })],
        }),
      ]),
    );
    const parentCost = block("s1").querySelector<HTMLElement>(".live-parent .live-cost")!;
    expect(parentCost.textContent).toBe("$0.00");
    expect(parentCost.classList.contains("zero")).toBe(true);

    const zeroKid = document.querySelector<HTMLElement>('[data-agent="ag-0"] .live-cost')!;
    expect(zeroKid.textContent).toBe("$0.00");
    expect(zeroKid.classList.contains("zero")).toBe(true);
    // And a child that HAS spent something keeps the full child weight — the
    // muting is about the figure, not about being a child.
    const paidKid = document.querySelector<HTMLElement>('[data-agent="ag-1"] .live-cost')!;
    expect(paidKid.textContent).toBe("$4.20");
    expect(paidKid.classList.contains("zero")).toBe(false);
  });
});

// --- the fifth cell ----------------------------------------------------------

describe("the honesty markers keep their place in the fifth cell", () => {
  // Dropping any of these is a regression of live-agents v2 PR 6: "we guessed"
  // and "the CLI said" must not be able to look identical. The rail gave the row
  // three structural cells, so the assertion is where they are, not just that
  // they exist — a marker that fell into the rail would be pushed out of a
  // fixed-width column by the next figure that lands there.
  const marks = (id: string) => block(id).querySelector<HTMLElement>(".live-marks")!;

  test("· inferred", () => {
    paint(live([session({ sessionId: "s1", inferred: true })]));
    expect(marks("s1").querySelector(".live-infer")?.textContent).toBe("· inferred");
  });

  test("· no hooks", () => {
    paint(live([session({ sessionId: "s1", hooksFirstSeenIso: null })]));
    expect(marks("s1").querySelector(".live-infer")?.textContent).toBe("· no hooks");
  });

  test("· probably finished", () => {
    paint(live([session({ sessionId: "s1", state: "idle", finishedHint: true })]));
    expect(marks("s1").querySelector(".live-finished")?.textContent).toBe("· probably finished");
  });

  test("compacting, and it is still a warn pill", () => {
    paint(live([session({ sessionId: "s1", compactionPending: true })]));
    const chip = marks("s1").querySelector<HTMLElement>(".warn-pill")!;
    expect(chip.textContent).toBe("compacting");
  });

  test("the waiting session's own message — and the count is NOT beside it", () => {
    paint(
      live([
        session({
          sessionId: "s1",
          state: "needs-attention",
          attentionMessage: "Claude needs your permission to use Bash",
          toolsThisTurn: 4,
          toolName: "Bash",
          toolSummary: "rm -rf /",
        }),
      ]),
    );
    const m = marks("s1");
    expect(m.querySelector(".live-attn-msg")?.textContent).toBe(
      "Claude needs your permission to use Bash",
    );
    // The tool tail left this cell in live-row v3 PR 4 and the COUNT took its
    // place; live-uniform PR 2 took the count too. Every non-folded session has
    // a `main loop` row now, so the chip is drawn there and this cell is back to
    // holding only what QUALIFIES the state to its left.
    expect(m.querySelector(".live-tool")).toBeNull();
    expect(m.querySelector(".live-since")).toBeNull();
    expect([...m.children].map((c) => c.className)).toEqual(["live-attn-msg"]);
    expect(
      block("s1").querySelector<HTMLElement>(".live-krow.main .live-since")!.textContent,
    ).toBe("4 tools");
    // ...and the command it quotes is one hover away rather than gone — on the
    // MAIN-LOOP row's tooltip, which is the row that names the tool now.
    expect(block("s1").querySelector<HTMLElement>(".live-krow.main")!.title).toContain("rm -rf /");
  });

  test("the compacting chip is FIRST in the cell — it is the last thing clipped", () => {
    // `.live-marks` clips from the right, so the last child in it is the first
    // to disappear on a narrow window; appended last, the chip was fully
    // invisible by ~460px of row width. It is the one element that explains a
    // session sitting still, so it goes ahead of everything that merely
    // qualifies a state the reader can already see.
    paint(
      live([
        session({
          sessionId: "s1",
          compactionPending: true,
          inferred: true,
          toolsThisTurn: 3,
          toolName: "Bash",
          toolSummary: "bun test",
        }),
      ]),
    );
    const kids = [...marks("s1").children].map((c) => c.className);
    expect(kids[0]).toBe("pill warn-pill");
    expect(kids).toEqual(["pill warn-pill", "live-infer"]);
  });

  test("THE FULL APPEND ORDER of the marks cell, which is a documented contract", () => {
    // The cell clips from the right, so this list IS the priority order and a
    // reordering is a silent change to what a narrow panel drops first. Every
    // member at once, in the one payload that can carry all of them: compacting,
    // an honesty marker, the collapsed block's agents summary, and the attention
    // message last.
    //
    // THE COUNT IS NO LONGER A MEMBER (live-uniform PR 2). It joined this cell in
    // live-row v3 PR 4 for the rows with no `main loop` row to carry it; every
    // non-folded row has one now, so the chip is on that row and this cell has
    // one fewer thing to drop.
    paint(
      live([
        session({
          sessionId: "s1",
          state: "needs-attention",
          attentionMessage: "Claude needs your permission to use Bash",
          compactionPending: true,
          inferred: true,
          toolsThisTurn: 12,
          // A returned fan-out defaults COLLAPSED, which is the state that draws
          // the summary chip and keeps the count on the parent line.
          agents: [agent({ agentId: "ag-1", state: "just-finished" })],
        }),
      ]),
    );
    expect([...marks("s1").children].map((c) => c.className)).toEqual([
      "pill warn-pill",
      "live-infer",
      "live-agents-sum idle",
      "live-attn-msg",
    ]);
    // …and the count that left is on the collapsed block's main-loop row, which
    // a collapsed block keeps: the twisty hides the AGENT rows and nothing else.
    expect(
      block("s1").querySelector<HTMLElement>(".live-krow.main .live-since")!.textContent,
    ).toBe("12 tools");
  });

  test("the markers sit AFTER the age, which is what they qualify", () => {
    // They used to be appended before it ("· inferred idle 4m") because the age
    // element was built early and appended late to one flat flex row.
    paint(live([session({ sessionId: "s1", state: "idle", inferred: true })]));
    const row = block("s1").querySelector<HTMLElement>(".live-parent")!;
    const order = [...row.children].map((c) => c.className);
    expect(order).toEqual(["live-main", "live-marks", "live-rail"]);
    // The age is the last thing in the identity cell — inside `.live-when`,
    // which holds it and its `% ctx` together across the phone's line wrap.
    const when = row.querySelector(".live-main")!.lastElementChild!;
    expect(when.classList.contains("live-when")).toBe(true);
    expect(when.firstElementChild!.classList.contains("live-age")).toBe(true);
  });
});

// --- the capped cells on the parent line -------------------------------------

describe("the project name is capped, and says so in its tooltip", () => {
  // The cell is nowrap and `flex: 0 0 auto` — it neither wraps nor shrinks — so
  // an uncapped one took unbounded width straight off the title beside it
  // (`acme-billing-reconciliation-v2`, a stand-in for a real 30-character
  // project name, measured 205px). The ceiling is in CSS;
  // what this file can hold is that nothing is LOST to it.
  test("the full path is the tooltip, whatever the label got cut to", () => {
    paint(
      live([
        session({
          sessionId: "s1",
          project: "/Users/rune/source/work/acme-billing-reconciliation-v2",
        }),
      ]),
    );
    const p = block("s1").querySelector<HTMLElement>(".live-proj")!;
    expect(p.textContent).toBe("acme-billing-reconciliation-v2");
    expect(p.title).toBe("/Users/rune/source/work/acme-billing-reconciliation-v2");
  });

  test("a pending project keeps saying it is provisional", () => {
    // The tooltip is now set on every row, so the one row whose tooltip has
    // something more important to say must not lose it to the default.
    paint(
      live([session({ sessionId: "s1", project: "/tmp/scratch", projectPending: true })]),
    );
    const p = block("s1").querySelector<HTMLElement>(".live-proj")!;
    expect(p.classList.contains("muted")).toBe(true);
    expect(p.title).toContain("not ingested yet");
    expect(p.title).toContain("/tmp/scratch");
  });

  test("an untitled session prints the project name ONCE", () => {
    // `/api/live`'s title precedence ends in the basename of the cwd, which is
    // the label the cell beside it already carries — so `claude-usage
    // claude-usage` was one word, twice, saying nothing the second time.
    paint(
      live([
        session({
          sessionId: "s1",
          project: "/Users/rune/source/private/claude-usage",
          title: "claude-usage",
        }),
      ]),
    );
    const b = block("s1");
    expect(b.querySelector(".live-proj")!.textContent).toBe("claude-usage");
    // The cell stays and goes EMPTY: it is the only growing child of
    // `.live-main`, so dropping it slid the model pill and the age left against
    // the project name — an untitled row's `working 2m` at a different x than
    // every titled row around it. (The phone sheet hides it at `:empty`.)
    const t = b.querySelector<HTMLElement>(".live-title")!;
    expect(t.textContent).toBe("");
  });

  test("a session with a real title of its own keeps it", () => {
    paint(
      live([
        session({
          sessionId: "s1",
          project: "/Users/rune/source/private/claude-usage",
          title: "Investigate Claude usage display information",
        }),
      ]),
    );
    expect(block("s1").querySelector(".live-title")!.textContent).toBe(
      "Investigate Claude usage display information",
    );
  });
});

// --- the project, once per run of consecutive rows ---------------------------

describe("the project name is drawn once per run of consecutive rows", () => {
  // live-row v3, cheap win 2. Under `mini` three rows in a row read
  // `claude-usage` at up to 20ch each, in the cell the row is starved of. The
  // rule is scoped to CONSECUTIVE rows inside one host group — the panel is
  // ordered by state and recency, not grouped by project, so hiding a project's
  // second appearance three rows below its first would read as a different
  // session rather than as the same one.
  //
  // SINCE live-uniform PR 2 IT RUNS ON ONE ARM ONLY, and that is the correct
  // outcome rather than the rule quietly breaking. The run is broken by a block
  // that drew child rows (`.live-kids`), because past those the suppressed name
  // no longer refers to the line DIRECTLY ABOVE — and every non-folded session
  // now draws a `main loop` row, so the LIVE list suppresses nothing. The FOLD's
  // ghosts get no `.live-kids` at all, so consecutive ghosts really are
  // consecutive lines and the rule still applies to them: that is where the run
  // mechanics below are pinned.
  /**
   * What each row's project cell SAYS — a repeat is reported as "" because the
   * desktop sheet caps it to zero width (`.live-proj.repeat`, styles.ts).
   *
   * The text itself stays in the DOM on purpose and is asserted separately: the
   * suppression has to be undoable per width, because the phone layout makes the
   * project the row's identity (it gives the title its own line and hides the
   * model outright), and CSS cannot restore text that was never rendered.
   */
  const projects = () =>
    [...document.querySelectorAll<HTMLElement>(".live-row .live-proj")].map((n) =>
      n.classList.contains("repeat") ? "" : n.textContent,
    );

  /** Same state and age on every row, so `live.sort` keeps the payload's order. */
  const row = (id: string, over: Partial<LiveSession> = {}) =>
    session({ sessionId: id, state: "idle", stateSinceIso: NOW_ISO, ...over });

  /** Quiet for an hour, so `liveFolds` puts it behind the fold. */
  const ghost = (id: string, over: Partial<LiveSession> = {}) =>
    row(id, {
      title: id,
      lastHeartbeatIso: new Date(NOW_MS - 3_600_000).toISOString(),
      lastHeartbeatAgeSeconds: 3600,
      lastActiveAtMs: NOW_MS - 3_600_000,
      stateSinceIso: new Date(NOW_MS - 3_600_000).toISOString(),
      ...over,
    });

  /** The same reading of the cell, scoped to one host's fold. */
  const foldedProjects = (fold: HTMLElement) =>
    [...fold.querySelectorAll<HTMLElement>(".live-proj")].map((n) =>
      n.classList.contains("repeat") ? "" : n.textContent,
    );

  test("ON THE LIVE LIST IT STANDS DOWN: every row prints its own name", () => {
    // live-uniform PR 2. Each of these blocks draws a `main loop` row, so the
    // name a suppressed row would be relying on is no longer the line above it —
    // and the rule restarts on every row of the list. The width it was buying
    // goes back to the project cell, which is the point of noting it here.
    paint(
      live([
        row("s1", { title: "one" }),
        row("s2", { title: "two" }),
        row("s3", { title: "three" }),
      ]),
    );
    expect(projects()).toEqual(["claude-usage", "claude-usage", "claude-usage"]);
    // The CELL is still emitted on every row, and none of them carries the class.
    expect(document.querySelectorAll(".live-row .live-proj").length).toBe(3);
    expect(document.querySelectorAll(".live-row .live-proj.repeat").length).toBe(0);
    // The reason, read off the DOM rather than assumed: child rows were drawn.
    expect(document.querySelectorAll(".live-row .live-kids").length).toBe(3);
  });

  test("…including a COLLAPSED block, which also has a main-loop row now", () => {
    // This used to be the one live shape that did NOT restart the run, because a
    // collapsed block rendered exactly one line. It renders two now — the
    // session line and its `main loop` row — so it breaks the run like the rest.
    // (One finished agent, which is what `liveTreeDefaultOpen` closes a block
    // for.)
    paint(
      live([
        row("s1", { title: "one", agents: [agent({ agentId: "ag-1", state: "just-finished" })] }),
        row("s2", { title: "two" }),
      ]),
    );
    const kids = block("s1").querySelector<HTMLElement>(".live-kids")!;
    // COLLAPSED, and the block still has its `.live-kids`: exactly one row in it,
    // the main loop's, and no agent row. Not `.solo` — this session HAS agents,
    // and its connector descends from a real twisty.
    expect(kids.classList.contains("solo")).toBe(false);
    expect([...kids.querySelectorAll(".live-krow")].map((n) => n.className)).toEqual([
      "live-krow main",
    ]);
    expect(kids.querySelector("[data-agent]")).toBeNull();
    // …and the agents summary is still the parent line's, saying what is hidden.
    expect(block("s1").querySelector(".live-marks .live-agents-sum")).not.toBeNull();
    expect(projects()).toEqual(["claude-usage", "claude-usage"]);
  });

  test("INSIDE THE FOLD the run still works: the second ghost goes empty", () => {
    paint(live([row("s1", { title: "live one" }), ghost("g1"), ghost("g2")]));
    const fold = document.querySelector<HTMLElement>(".live-fold")!;
    // The first ghost prints its project even though the live row above it has
    // the same one — the fold starts its own run — and the second is the repeat.
    expect(foldedProjects(fold)).toEqual(["claude-usage", ""]);
    // The reason the rule survives here: a ghost draws no child rows at all.
    expect(fold.querySelector(".live-kids")).toBeNull();
  });

  test("a different project in the middle restarts the fold's run", () => {
    paint(
      live([
        ghost("g1"),
        ghost("g2", { project: "/Users/rune/source/private/muninn" }),
        ghost("g3"),
      ]),
    );
    // NOT "seen anywhere": g3 repeats g1's project two rows on, and prints it.
    expect(foldedProjects(document.querySelector<HTMLElement>(".live-fold")!)).toEqual([
      "claude-usage",
      "muninn",
      "claude-usage",
    ]);
  });

  test("two consecutive UNTITLED ghosts in one project both keep the name", () => {
    // THE INTERACTION WITH #99's BLANK-TITLE RULE, and the reason this rule
    // carries a second condition at all. An untitled session's title IS the
    // project's basename (`/api/live`'s last title fallback), so the title cell
    // is already blanked to stop the row saying one word twice. Suppressing the
    // project on top of that would leave a row identified by NOTHING — a dot, a
    // model pill and an age. The blank-title rule wins; this one stands down.
    paint(
      live([
        ghost("g1", { title: "claude-usage" }),
        ghost("g2", { title: "claude-usage" }),
        ghost("g3", { title: "claude-usage" }),
      ]),
    );
    const fold = document.querySelector<HTMLElement>(".live-fold")!;
    expect(foldedProjects(fold)).toEqual(["claude-usage", "claude-usage", "claude-usage"]);
    expect([...fold.querySelectorAll<HTMLElement>(".live-title")].map((n) => n.textContent)).toEqual(
      ["", "", ""],
    );
  });

  test("a titled ghost after an untitled one still compares against the name shown", () => {
    // The untitled row above kept its project, so the titled row below it IS a
    // repeat and is suppressed — the run is unbroken, which is the whole reason
    // the rule stands down rather than resetting the run.
    paint(live([ghost("g1", { title: "claude-usage" }), ghost("g2", { title: "a real title" })]));
    expect(foldedProjects(document.querySelector<HTMLElement>(".live-fold")!)).toEqual([
      "claude-usage",
      "",
    ]);
  });

  test("a suppressed ghost keeps the NAME in the DOM, and the full path in its tooltip", () => {
    // The cap is in CSS, not in the text — see `projects()` above. This is the
    // assertion the phone block depends on: `.live-main .live-proj` there gives
    // the cell its width back, and it can only give back a name that is there.
    paint(live([ghost("g1"), ghost("g2")]));
    const second = block("g2").querySelector<HTMLElement>(".live-proj")!;
    expect(second.classList.contains("repeat")).toBe(true);
    expect(second.textContent).toBe("claude-usage");
    expect(second.title).toBe("/Users/rune/source/private/claude-usage");
    // …and the row that printed it does NOT carry the class.
    expect(block("g1").querySelector(".live-proj")!.classList.contains("repeat")).toBe(false);
  });

  test("a host boundary restarts the fold's run", () => {
    // A group is a heading: its first row is never a repeat of the row above the
    // heading, and each host renders its own fold.
    const l = live([ghost("g1")]);
    l.hosts.push({
      host: "macpro",
      sessions: [ghost("g2"), ghost("g3")],
      signalLagSeconds: 60,
      synced: true,
    });
    paint(l);
    // Hosts render sorted by name: macpro's fold of two, then mini's fold of one.
    const folds = [...document.querySelectorAll<HTMLElement>(".live-fold")];
    expect(folds.map((f) => foldedProjects(f))).toEqual([
      ["claude-usage", ""],
      ["claude-usage"],
    ]);
  });
});

// --- the four cheap wins ------------------------------------------------------

describe("the model pill, the ctx figure and the panel head", () => {
  test("no model pill on a live row — the main loop row prints it", () => {
    // live-row v3, cheap win 1, generalised by live-uniform PR 2: the pill is
    // the largest fixed item in `.live-main` after the title's floor (124.6px at
    // its 20ch ceiling), and EVERY non-folded row now has a `main loop` row one
    // line below saying the same thing for the same actor.
    paint(live([session({ sessionId: "s1", agents: [agent({ agentId: "ag-1" })] })]));
    const parent = block("s1").querySelector<HTMLElement>(".live-parent")!;
    expect(parent.querySelector(".live-model")).toBeNull();
    // …and it is not lost: the main-loop row below carries the model.
    expect(block("s1").querySelector(".live-krow.main .live-kmodel")!.textContent).toBe("Opus 5");
  });

  test("a COLLAPSED block reads its model off its main-loop row too", () => {
    // It kept the parent-line pill until live-uniform PR 2, because collapsing
    // took the `main loop` row away with the agent rows. The twisty governs only
    // the agent rows now, so the row that carries the model is still there.
    const first = paint(live([session({ sessionId: "s1", agents: [agent({ agentId: "ag-1" })] })]));
    click(block("s1").querySelector("[data-twisty]")!);
    poll(first, live([session({ sessionId: "s1", agents: [agent({ agentId: "ag-1" })] })]));
    expect(block("s1").querySelector(".live-parent .live-model")).toBeNull();
    expect(block("s1").querySelector<HTMLElement>(".live-krow.main .live-kmodel")!.textContent).toBe(
      "Opus 5",
    );
  });

  test("a SOLO row reads it off its main-loop row, at the same selector", () => {
    // The alignment this PR is for: a session that delegated to nothing puts its
    // model in the same element, inside the same 36px column, as one that fanned
    // out — so the two read down one x rather than two.
    paint(live([session({ sessionId: "s1" })]));
    expect(block("s1").querySelector(".live-parent .live-model")).toBeNull();
    expect(block("s1").querySelector<HTMLElement>(".live-krow.main .live-kmodel")!.textContent).toBe(
      "Opus 5",
    );
  });

  test("A FOLDED GHOST KEEPS THE PARENT-LINE PILL — it has no second row", () => {
    // The re-gate, pinned. `!tree` became `folded` rather than being deleted:
    // the fold draws no `.live-kids` at all, so deleting the branch would have
    // lost the model — and the tool tooltip beside it — on every idle ghost.
    paint(
      live([
        session({ sessionId: "s1" }),
        session({
          sessionId: "old",
          state: "idle",
          lastActiveAtMs: NOW_MS - 2 * 60 * 60_000,
          stateSinceIso: new Date(NOW_MS - 2 * 60 * 60_000).toISOString(),
          toolName: "Bash",
          toolSummary: "sleep 1",
        }),
      ]),
    );
    const ghost = block("old");
    expect(ghost.closest("details.live-fold")).not.toBeNull();
    expect(ghost.querySelector(".live-kids")).toBeNull();
    expect(ghost.querySelector<HTMLElement>(".live-parent .live-model")!.textContent).toBe("Opus 5");
    expect(ghost.querySelector<HTMLElement>(".live-parent")!.title).toContain("Bash sleep 1");
  });

  test("ctx sits beside the age, inside the identity cell", () => {
    // live-row v3, cheap win 4: it is the one rail figure that is not money — it
    // qualifies the session's state, which is what `working 1m` says one gap to
    // its left.
    paint(live([session({ sessionId: "s1", contextPct: 25 })]));
    const main = block("s1").querySelector<HTMLElement>(".live-main")!;
    const ctx = main.querySelector<HTMLElement>(".live-ctx")!;
    expect(ctx).not.toBeNull();
    expect(ctx.textContent).toBe("75% ctx");
    expect(ctx.title).toBe("context window remaining");
    // Directly after the age, which is what it qualifies, and last in the cell.
    expect(ctx.previousElementSibling!.classList.contains("live-age")).toBe(true);
    // ONE ITEM WITH THE AGE, not a loose sibling of it: `.live-main` wraps on a
    // phone and flex breaks lines by item, so as two the pair was split and
    // `% ctx` orphaned onto a line of its own between the project and the title.
    const when = main.lastElementChild!;
    expect(when.classList.contains("live-when")).toBe(true);
    expect(when.lastElementChild).toBe(ctx);
  });

  test("a session with no context figure draws no cell for it", () => {
    paint(live([session({ sessionId: "s1", contextPct: null })]));
    expect(block("s1").querySelector(".live-ctx")).toBeNull();
  });

  test("the panel head carries the burn and % by reset the rail stopped shouting", () => {
    // Summed across every session and every host on purpose: the 5-hour bucket
    // is account-wide, so one row's share only means something added to the
    // rest. The per-row values are still in each cost cell's tooltip.
    const l = live([
      session({ sessionId: "s1", burnPerHour: 3.2 }),
      session({ sessionId: "s2", burnPerHour: 1.05 }),
    ]);
    l.hosts.push({
      host: "macpro",
      sessions: [session({ sessionId: "s3", burnPerHour: 0.75 })],
      signalLagSeconds: 60,
      synced: true,
    });
    const panel = paint(l);
    const head = panel.querySelector<HTMLElement>(".panel-head")!;
    expect(head.querySelector<HTMLElement>(".live-head-burn")!.textContent).toBe("$5.00/h");
    // Two children only: the heading and one summary span. `.panel-head` is
    // `justify-content: space-between`, which with four would spread all four
    // evenly across the head instead of pinning the summary right.
    expect(head.childElementCount).toBe(2);
    expect(head.textContent).toContain("3 working · 3 open · $5.00/h");
  });

  test("a FOLDED ghost's burn is not in the head sum, but it is in the open count", () => {
    // The head summed every session in the payload, folded ones included — so a
    // row the panel had just collapsed behind a closed `<details>` went on
    // contributing to a figure whose source the reader cannot see. Near the
    // 30-minute boundary that is live: the row leaves the list on one repaint
    // and its burn would keep counting on the next.
    //
    // The counts are deliberately NOT scoped the same way: "2 open" is a census,
    // and the fold's own summary line accounts for the row it hides.
    const ghost = session({
      sessionId: "g1",
      state: "idle",
      burnPerHour: 9.99,
      lastHeartbeatIso: new Date(NOW_MS - 3_600_000).toISOString(),
      lastHeartbeatAgeSeconds: 3600,
      lastActiveAtMs: NOW_MS - 3_600_000,
      stateSinceIso: new Date(NOW_MS - 3_600_000).toISOString(),
    });
    const panel = paint(live([session({ sessionId: "s1", burnPerHour: 3.2 }), ghost]));
    expect(document.querySelector(".live-fold")).not.toBeNull();
    const head = panel.querySelector<HTMLElement>(".panel-head")!;
    expect(head.querySelector<HTMLElement>(".live-head-burn")!.textContent).toBe("$3.20/h");
    expect(head.textContent).toContain("1 working · 2 open");
  });

  test("every visible row folded away — no burn chip at all", () => {
    // The other end of the same rule: not "$0.00/h", which would be a claim the
    // house is spending nothing while a ghost burns behind the fold.
    const ghost = session({
      sessionId: "g1",
      state: "idle",
      burnPerHour: 9.99,
      lastHeartbeatIso: new Date(NOW_MS - 3_600_000).toISOString(),
      lastHeartbeatAgeSeconds: 3600,
      lastActiveAtMs: NOW_MS - 3_600_000,
      stateSinceIso: new Date(NOW_MS - 3_600_000).toISOString(),
    });
    const panel = paint(live([ghost]));
    expect(panel.querySelector(".live-head-burn")).toBeNull();
  });

  test("no burn anywhere — the head says nothing rather than $0.00/h", () => {
    // `null` is "not measured yet", which is not zero: an overnight panel of
    // freshly restored rows would otherwise claim the house is spending nothing.
    const panel = paint(live([session({ sessionId: "s1", burnPerHour: null })]));
    const head = panel.querySelector<HTMLElement>(".panel-head")!;
    expect(head.querySelector(".live-head-burn")).toBeNull();
    expect(head.querySelector(".live-head-reset")).toBeNull();
    // The depth switch rides beside the narration toggle and is drawn only while
    // narration is on (PR 4) — a control for how many lines of prose to draw
    // says nothing at all when no prose is drawn.
    expect(head.textContent).toBe("Live sessions1 working · 1 open · narration on · 8 lines");
  });
});

// --- the +N more cap ---------------------------------------------------------

describe("the +N more cap", () => {
  const many = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      agent({
        agentId: `ag-${String(i).padStart(2, "0")}`,
        startedAt: new Date(NOW_MS - (n - i) * 60_000).toISOString(),
      }),
    );

  test("caps at six and offers the rest", () => {
    paint(live([session({ sessionId: "s1", agents: many(8) })]));
    const b = block("s1");
    expect(agentIds(b).length).toBe(LIVE_AGENT_ROW_MAX);
    expect(b.querySelector<HTMLElement>("[data-more]")?.textContent).toBe("+2 more");
  });

  test("expansion survives the swap", () => {
    const payload = live([session({ sessionId: "s1", agents: many(8) })]);
    const first = paint(payload);
    click(block("s1").querySelector("[data-more]")!);
    expect(liveAgentsExpanded.has("s1")).toBe(true);
    // Expanding navigates nowhere — it is a control, not a link.
    expect(location.hash).toBe("");

    // The repaint the click asked for, and then a poll on top of it: the
    // expansion is module state, so both renders must honour it.
    const second = poll(first, payload);
    expect(agentIds(block("s1")).length).toBe(8);
    expect(block("s1").querySelector<HTMLElement>("[data-more]")?.textContent).toBe("show fewer");

    poll(second, payload);
    expect(agentIds(block("s1")).length).toBe(8);
  });

  test("the toggle asks webclient for the repaint rather than doing it itself", () => {
    let repaints = 0;
    setLiveRepaint(() => {
      repaints++;
    });
    paint(live([session({ sessionId: "s1", agents: many(8) })]));
    click(block("s1").querySelector("[data-more]")!);
    expect(repaints).toBe(1);
    click(block("s1").querySelector("[data-more]")!); // still the pre-repaint DOM
    expect(repaints).toBe(2);
    expect(liveAgentsExpanded.has("s1")).toBe(false); // toggled back off
  });

  test("a session that shrinks under the cap forgets it was expanded", () => {
    // There is no `+N more` row below the cap, so an expansion set here could
    // never be cleared by the reader — the session would silently re-expand the
    // next time it fanned out.
    const first = paint(live([session({ sessionId: "s1", agents: many(8) })]));
    click(block("s1").querySelector("[data-more]")!);
    expect(liveAgentsExpanded.has("s1")).toBe(true);

    const shrunk = poll(first, live([session({ sessionId: "s1", agents: many(3) })]));
    expect(liveAgentsExpanded.has("s1")).toBe(false);
    expect(agentIds(block("s1")).length).toBe(3);
    expect(block("s1").querySelector("[data-more]")).toBeNull();

    // Grows again: collapsed, the way a session nobody expanded is drawn.
    poll(shrunk, live([session({ sessionId: "s1", agents: many(8) })]));
    expect(agentIds(block("s1")).length).toBe(LIVE_AGENT_ROW_MAX);
    expect(block("s1").querySelector<HTMLElement>("[data-more]")?.textContent).toBe("+2 more");
  });

  test("it forgets the expansion while the block is COLLAPSED, too", () => {
    // The cleanup used to sit inside the tree, below the collapsed block's
    // early return — so the one shape where the reader can see nothing at all
    // was the one shape that kept its stale expansion. A later wave then came
    // back fully expanded, with no `+N more` click anywhere in its history.
    const first = paint(live([session({ sessionId: "s1", agents: many(8) })]));
    click(block("s1").querySelector("[data-more]")!);
    expect(liveAgentsExpanded.has("s1")).toBe(true);

    const second = poll(first, live([session({ sessionId: "s1", agents: many(8) })]));
    click(twisty("s1")!); // fold the whole tree away
    const third = poll(second, live([session({ sessionId: "s1", agents: many(2) })]));
    // Still collapsed: the block keeps its `.live-kids` (the main-loop row lives
    // there now) and draws no agent row inside it.
    expect(block("s1").querySelector("[data-agent]")).toBeNull();
    expect(block("s1").querySelector("[data-more]")).toBeNull();
    expect(liveAgentsExpanded.has("s1")).toBe(false); // …and forgotten anyway

    const fourth = poll(third, live([session({ sessionId: "s1", agents: many(9) })]));
    click(twisty("s1")!); // open it again
    poll(fourth, live([session({ sessionId: "s1", agents: many(9) })]));
    expect(agentIds(block("s1")).length).toBe(LIVE_AGENT_ROW_MAX);
    expect(block("s1").querySelector<HTMLElement>("[data-more]")?.textContent).toBe("+3 more");
    expect(liveAgentsExpanded.has("s1")).toBe(false);
  });

  test("the expanded list is capped too, and says how many it is not drawing", () => {
    const n = LIVE_AGENT_EXPANDED_MAX + 5;
    paint(live([session({ sessionId: "s1", agents: many(n) })]));
    click(block("s1").querySelector("[data-more]")!);
    poll(document.querySelector<HTMLElement>(".live-panel")!, live([
      session({ sessionId: "s1", agents: many(n) }),
    ]));
    expect(agentIds(block("s1")).length).toBe(LIVE_AGENT_EXPANDED_MAX);
    expect(block("s1").querySelector<HTMLElement>("[data-more]")?.textContent).toBe(
      "show fewer · 5 not shown",
    );
  });

  test("the +N state and the twisty's state are independent", () => {
    // Collapsing a block does not throw away which of its agents the reader had
    // asked to see: they answer different questions ("show me this family" vs
    // "show me all of it"), and re-opening a block must not silently undo the
    // second one.
    const payload = live([session({ sessionId: "s1", agents: many(8) })]);
    const first = paint(payload);
    click(block("s1").querySelector("[data-more]")!);
    expect(liveAgentsExpanded.has("s1")).toBe(true);

    const second = poll(first, payload);
    click(twisty("s1")!); // collapse
    const third = poll(second, payload);
    // The main-loop row survives a collapse (live-uniform PR 2); the agent rows
    // are what went.
    expect([...block("s1").querySelectorAll(".live-krow")].map((n) => n.className)).toEqual([
      "live-krow main",
    ]);
    expect(liveAgentsExpanded.has("s1")).toBe(true); // untouched by the collapse

    click(twisty("s1")!); // open it again
    poll(third, payload);
    expect(agentIds(block("s1")).length).toBe(8); // still expanded past the cap
  });

  test("expansion state is pruned against the payload — including on a quiet night", () => {
    liveAgentsExpanded.add("gone");
    liveAgentsExpanded.add("s1");
    paint(live([session({ sessionId: "s1", agents: many(8) })]));
    expect([...liveAgentsExpanded]).toEqual(["s1"]);

    // The case a prune inside the per-session loop would never reach: every
    // session went away, so the panel returns null before any row is rendered.
    expect(renderLivePanel(live([]), null)).toBeNull();
    expect([...liveAgentsExpanded]).toEqual([]);
  });
});

// --- the per-session collapse twisty -----------------------------------------

describe("the per-session collapse twisty", () => {
  const running = (id: string) => agent({ agentId: id, state: "running" });
  const finished = (id: string) => agent({ agentId: id, state: "just-finished" });

  /** A session with one running and two finished agents — the default-open shape. */
  const busy = (agents = [running("r-1"), finished("d-1"), finished("d-2")]) =>
    live([
      session({
        sessionId: "s1",
        toolName: "Bash",
        toolSummary: "bun test",
        toolsThisTurn: 12,
        said: { text: "Fanning out the reviewers.", atIso: NOW_ISO, skipped: [], truncated: false },
        toolsSince: 1,
        agents,
      }),
    ]);

  test("a click collapses the block, and the choice is remembered as FALSE", () => {
    const first = paint(busy());
    expect(agentIds(block("s1")).length).toBe(3);

    click(twisty("s1")!);
    // `false`, not "absent": absent would mean untouched, and this session has a
    // running agent, so the default would re-open it on the very next render.
    expect(liveTreeOpen.get("s1")).toBe(false);

    // The same payload, re-rendered: still collapsed — the main-loop row stays,
    // the agent rows go. That is the whole of what the twisty governs now.
    poll(first, busy());
    expect(agentIds(block("s1")).length).toBe(0);
    expect([...block("s1").querySelectorAll(".live-krow")].map((n) => n.className)).toEqual([
      "live-krow main",
    ]);
    expect(twisty("s1")!.dataset.twisty).toBe("closed");
  });

  test("a collapsed block with a RUNNING agent survives two poll swaps", () => {
    // The acceptance line, and the reason this state is a Map rather than a Set.
    // With membership-only state the reader's click would be undone by the poll
    // four times a minute on exactly the sessions worth collapsing.
    const first = paint(busy());
    click(twisty("s1")!);

    // THE FULL className LIST, not just the agent ids. Since live-uniform PR 2 a
    // collapsed block is not an EMPTY block — it keeps its `main loop` row — so
    // "no agents" no longer distinguishes "the collapse held" from "the whole
    // `.live-kids` was lost on the swap". Both readings satisfy `length === 0`.
    const rows = () => [...block("s1").querySelectorAll(".live-krow")].map((n) => n.className);
    const second = poll(first, busy());
    expect(agentIds(block("s1")).length).toBe(0);
    expect(rows()).toEqual(["live-krow main"]);
    const third = poll(second, busy());
    expect(agentIds(block("s1")).length).toBe(0);
    expect(rows()).toEqual(["live-krow main"]);
    expect(liveTreeOpen.get("s1")).toBe(false);
    // …and it is still the same node, with the handler it was born with.
    expect(third.contains(block("s1"))).toBe(true);
  });

  test("untouched: a running fan-out defaults OPEN, a finished one defaults collapsed", () => {
    paint(busy([running("r-1"), finished("d-1")]));
    expect(agentIds(block("s1")).length).toBe(2);
    expect(twisty("s1")!.dataset.twisty).toBe("open");
    expect(block("s1").querySelector(".live-agents-sum")).toBeNull();

    document.body.replaceChildren();
    liveTreeOpen.clear();
    paint(busy([finished("d-1"), finished("d-2")]));
    expect(agentIds(block("s1")).length).toBe(0);
    expect(twisty("s1")!.dataset.twisty).toBe("closed");
    expect(block("s1").querySelector(".live-agents-sum")).not.toBeNull();
  });

  test("a defaulted-collapsed block that the reader OPENS stays open", () => {
    const payload = () => busy([finished("d-1"), finished("d-2")]);
    const first = paint(payload());
    expect(agentIds(block("s1")).length).toBe(0);

    click(twisty("s1")!);
    expect(liveTreeOpen.get("s1")).toBe(true);
    const second = poll(first, payload());
    expect(agentIds(block("s1")).length).toBe(2);
    poll(second, payload());
    expect(agentIds(block("s1")).length).toBe(2);
  });

  test("the toggle asks webclient for the repaint rather than doing it itself", () => {
    // A hand-rolled `replaceWith` here detaches the node the poll loop holds and
    // the panel never updates again — the same trap the `+N more` row documents.
    let repaints = 0;
    setLiveRepaint(() => {
      repaints++;
    });
    paint(busy());
    click(twisty("s1")!);
    expect(repaints).toBe(1);
  });

  test("the twisty never navigates, open or closed", () => {
    const first = paint(busy());
    click(twisty("s1")!); // collapse
    expect(location.hash).toBe("");

    const second = poll(first, busy());
    click(twisty("s1")!); // expand again
    expect(location.hash).toBe("");
    // Open again, and drawn open — as an UNDO, not as a new standing order:
    // this session has a running agent, so open is what the default gives.
    poll(second, busy());
    expect(agentIds(block("s1")).length).toBe(3);
  });

  test("an exact undo restores UNTOUCHED rather than pinning the block", () => {
    // Collapse then re-open on a session whose default is open. Writing the new
    // state unconditionally left a standing `true` behind, and there was no
    // gesture that gave the block back to the default — so it kept drawing a
    // fan-out that had entirely finished for as long as the session lived.
    const first = paint(busy());
    click(twisty("s1")!); // collapse — against the default, so it is recorded
    expect(liveTreeOpen.get("s1")).toBe(false);

    const second = poll(first, busy());
    click(twisty("s1")!); // and back
    expect(liveTreeOpen.has("s1")).toBe(false); // untouched again, not `true`

    // The proof that it matters: the agents finish, and the default applies.
    poll(second, busy([finished("r-1"), finished("d-1"), finished("d-2")]));
    expect(agentIds(block("s1")).length).toBe(0);
    expect(twisty("s1")!.dataset.twisty).toBe("closed");
  });

  test("a toggle AGAINST the default is still recorded", () => {
    // The other half of the undo rule: the entry is only dropped when the new
    // state is what an untouched block would draw. This one is not.
    const payload = () => busy([finished("d-1"), finished("d-2")]);
    const first = paint(payload()); // default: collapsed
    click(twisty("s1")!); // open it
    expect(liveTreeOpen.get("s1")).toBe(true);
    poll(first, payload());
    expect(agentIds(block("s1")).length).toBe(2);
  });

  test("the default is read off THIS render, not the payload the block was born with", () => {
    // The staleness trap the twisty's `data-twisty` already guards for the
    // current state, now for the DEFAULT half too: the handler is a closure
    // over the session the block was created with, and here every agent in it
    // has since finished. Recomputing the default from that closure would call
    // this collapse "the default" and drop it.
    const first = paint(busy()); // one running agent — default open
    const second = poll(first, busy([finished("r-1"), finished("d-1")])); // all done now
    expect(twisty("s1")!.dataset.twistyDefaultWide).toBe("closed");

    click(twisty("s1")!); // open, against the CURRENT default
    expect(liveTreeOpen.get("s1")).toBe(true);
    poll(second, busy([finished("r-1"), finished("d-1")]));
    expect(agentIds(block("s1")).length).toBe(2);
  });

  test("a wave boundary — an interval with NO agents — resets the choice", () => {
    // The collapse was a choice about a fan-out. When the fan-out is gone the
    // block renders no twisty at all, so the state is unreachable: a brand-new
    // wave hours later would start silently folded with nothing on screen
    // saying why.
    const nine = Array.from({ length: 9 }, (_, i) => running(`r-${i}`));
    const first = paint(busy(nine));
    click(twisty("s1")!); // collapse it by hand
    expect(liveTreeOpen.get("s1")).toBe(false);

    // One interval with no agents at all: the session is still here, between
    // waves. `pruneLiveExpansion` does not cover this — the session never left.
    const second = poll(first, busy([]));
    expect(twisty("s1")).toBeNull();
    expect(liveTreeOpen.has("s1")).toBe(false);

    // The next fan-out defaults OPEN again, like any untouched block with
    // something running.
    poll(second, busy(nine));
    expect(twisty("s1")!.dataset.twisty).toBe("open");
    expect(agentIds(block("s1")).length).toBe(LIVE_AGENT_ROW_MAX);
  });

  test("the collapsed chip counts what the payload says", () => {
    paint(busy([running("r-1"), running("r-2"), finished("d-1")]));
    click(twisty("s1")!);
    const first = poll(document.querySelector<HTMLElement>(".live-panel")!, busy([
      running("r-1"),
      running("r-2"),
      finished("d-1"),
    ]));
    const chip = block("s1").querySelector<HTMLElement>(".live-agents-sum")!;
    // …and, since the phone campaign's PR 4, what the hidden rows COST: three
    // agents at the fixture's own $0.42 each. It is a fold of figures already on
    // the page (each agent row draws its own in `.live-rail`), which is why it
    // can be summed into a chip without inventing a number.
    expect(chip.textContent).toBe("3 agents · 2 running · $1.26");
    // Accented while anything is still running…
    expect(chip.classList.contains("idle")).toBe(false);
    // The chip is a status indicator, not a second control: clicking it opens
    // the session like the rest of the line it sits on.
    click(chip);
    expect(location.hash).toBe("#/session/s1");

    // …and muted once nothing is.
    poll(first, busy([finished("d-1"), finished("d-2")]));
    const done = block("s1").querySelector<HTMLElement>(".live-agents-sum")!;
    expect(done.textContent).toBe("2 agents · 0 running · $0.84");
    expect(done.classList.contains("idle")).toBe(true);
  });

  /**
   * Collapse a fan-out and hand back its chip.
   *
   * The click is CONDITIONAL because the desktop default is not: a fan-out with
   * anything running draws open and has to be closed, one that has entirely
   * returned already draws closed and clicking it would OPEN it — and the chip
   * this returns only exists on a closed block. An unconditional click made
   * every all-finished case in this file dereference a null.
   */
  const collapsedChip = (agents: LiveAgentRow[]): HTMLElement => {
    const first = paint(busy(agents));
    if (twisty("s1")!.dataset.twisty === "open") {
      click(twisty("s1")!);
      poll(first, busy(agents)); // the repaint the toggle asks webclient for
    }
    return block("s1").querySelector<HTMLElement>(".live-agents-sum")!;
  };

  test("the chip draws one PIP per agent, coloured by what each is doing", () => {
    // The running split as a shape, ahead of the words that say it in numbers
    // (phone PR 4). The chip is the ordinary sight on a phone now — a fan-out
    // defaults closed there — so what it says is what a phone reader gets.
    const chip = collapsedChip([running("r-1"), running("r-2"), finished("d-1")]);
    expect([...chip.querySelectorAll(".live-pip")].map((n) => n.className)).toEqual([
      "live-pip",
      "live-pip",
      "live-pip done",
    ]);
    // The dots say the same thing the words beside them do, so they are not
    // announced twice.
    expect(chip.querySelector(".live-agents-pips")!.getAttribute("aria-hidden")).toBe("true");
    // …and they add NOTHING to the chip's text: the pins on its `textContent`
    // elsewhere in this file are pins on the words, not on the geometry.
    expect(chip.textContent).toBe("3 agents · 2 running · $1.26");
  });

  test("…and stops drawing them past the row cap rather than capping the run", () => {
    // A capped run of dots would be the chip claiming a fan-out is smaller than
    // it is, which is the one thing this label must never do. Above the cap the
    // words carry it alone.
    const chip = collapsedChip(
      Array.from({ length: LIVE_AGENT_ROW_MAX + 1 }, (_, i) => running(`r-${i}`)),
    );
    expect(chip.querySelectorAll(".live-pip").length).toBe(0);
    expect(chip.textContent).toBe("7 agents · 7 running · $2.94");
  });

  test("an unpriced fan-out draws no cost at all, never a $0.00", () => {
    // Zero is a CLAIM here — "these agents cost nothing" — and the ordinary
    // reading is "nothing has priced them yet": a host between ingests, an agent
    // whose first status line has not landed. Blank is the honest one.
    const chip = collapsedChip([
      { ...running("r-1"), costUSD: 0 },
      { ...finished("d-1"), costUSD: 0 },
    ]);
    expect(chip.querySelector(".live-agents-cost")).toBeNull();
    expect(chip.textContent).toBe("2 agents · 1 running");
  });

  test("the chip's tooltip says what the figure IS, and claims no share of the session", () => {
    // UNPINNED UNTIL THE FIX ROUND, which is how it came to make an arithmetic
    // claim nothing checks. It read "$1.26 of this session's cost is theirs" —
    // a part/whole statement about two figures from DIFFERENT PIPELINES: the
    // parent rail's cost comes off the status-line heartbeat, this sum is
    // ingested per-agent cost out of the transcripts. On the real panel the
    // "part" was measured at $4.38 against a $1.00 "whole", and a session whose
    // heartbeat carries no cost showed a delegated figure over a blank parent.
    // What is true is what the chip folds: the rows behind the twisty.
    const chip = collapsedChip([running("r-1"), running("r-2"), finished("d-1")]);
    expect(chip.title).toBe(
      "this session has 2 of 3 subagents still running — open the twisty to see them as rows" +
        ". the rows behind it cost $1.26 in all",
    );
    // …and no cost clause at all when there is no cost, rather than a "$0.00 of".
    const free = collapsedChip([{ ...finished("d-1"), costUSD: 0 }]);
    expect(free.title).toBe(
      "this session's 1 subagent has returned — open the twisty to see it as a row",
    );
  });

  test("the chip rounds each row before adding, so it EQUALS the rows it folds", () => {
    // Measured mismatch: three agents drawn as `$0.01` each (the rail formats to
    // two decimals) summed to `$0.02` on the chip, because the sum happened
    // first and the rounding once. A reader who opens the block to check finds
    // three ones and a chip that says two. Rounding per row into whole cents —
    // the unit the column is read in — makes the chip equal that column by
    // construction.
    const cheap = [0.004, 0.004, 0.004].map((c, i) => ({ ...finished(`d-${i}`), costUSD: c }));
    const chip = collapsedChip(cheap);
    // Each row draws $0.00 (0.4 of a cent), so the chip draws nothing — where a
    // sum-then-round said 0.012 > 0 and rendered the `$0.00` this chip's own
    // rule forbids.
    expect(chip.querySelector(".live-agents-cost")).toBeNull();

    const half = [0.005, 0.005, 0.005].map((c, i) => ({ ...finished(`d-${i}`), costUSD: c }));
    const rounded = collapsedChip(half);
    expect(rounded.querySelector(".live-agents-cost")!.textContent).toBe(" · $0.03");
  });

  test("…and 'rounds it the way the rail does' means the rail's OWN rounding", () => {
    // THE FIX ROUND'S BUG, and the reason the test above did not catch it: it
    // used 0.005, where `Math.round(x * 100)` and `formatUsd` happen to agree.
    // They do not agree in general. `formatUsd` goes through `toLocaleString`,
    // which rounds the shortest decimal that round-trips ("0.145") half away from
    // zero; `x * 100` rounds the BINARY double, and 0.145 * 100 is
    // 14.499999999999998. Measured on the panel: three agents at 0.145 drew
    // `$0.15` on their rails and `$0.42` on the chip — the exact "the chip
    // disagrees with the rows it folds" defect this whole rule exists to stop,
    // one carry lower.
    //
    // ASSERTED AGAINST THE DRAWN RAILS, not against a literal I computed: the
    // claim is "the chip equals this column", so the column is what it is
    // compared to. The three literals are the carries `x * 100` gets wrong
    // (14.4999… / 100.4999… / 857.4999…).
    for (const [cost, rails, chipText] of [
      [0.145, "$0.15", " · $0.45"],
      [1.005, "$1.01", " · $3.03"],
      [8.575, "$8.58", " · $25.74"],
    ] as const) {
      // RUNNING agents, so the desktop default draws the block OPEN and the rows
      // are on screen to be read; `collapsedChip` then closes it for the chip.
      const agents = [0, 1, 2].map((i) => ({ ...running(`r-${i}`), costUSD: cost }));
      // Open first, and read what the rows themselves say.
      paint(busy(agents));
      const drawn = [...block("s1").querySelectorAll(".live-kcost")].map((n) => n.textContent);
      expect(drawn).toEqual([rails, rails, rails]);
      document.body.replaceChildren();
      liveTreeOpen.clear();
      // …then fold it, and require the chip to be their sum, in cents.
      const chip = collapsedChip(agents);
      expect(chip.querySelector(".live-agents-cost")!.textContent).toBe(chipText);
      document.body.replaceChildren();
      liveTreeOpen.clear();
    }
  });

  test("one non-finite cost costs the chip that agent, not the whole figure", () => {
    // Measured: a single `NaN` poisoned the `reduce`, the `> 0` gate went false,
    // and a real $0.42 DISAPPEARED off the chip rather than being mis-stated.
    // The rest of the fan-out is still true, so the rest of the fan-out is what
    // is drawn.
    const chip = collapsedChip([
      { ...running("r-1"), costUSD: Number.NaN },
      finished("d-1"), // the fixture's own $0.42
    ]);
    expect(chip.textContent).toBe("2 agents · 1 running · $0.42");
  });

  test("…and the agent's own rail draws that agent muted rather than emphatic", () => {
    // The other half of one story: `formatUsd` already prints a non-finite as
    // `$0.00`, but the rail's zero test was `=== 0`, which is false for `NaN` —
    // so the one row in the column with no real figure was the one drawn at full
    // emphasis. Both readers of `costUSD` now treat a non-number as the muted
    // zero it renders as.
    paint(busy([{ ...running("r-1"), costUSD: Number.NaN }]));
    const rail = block("s1").querySelector<HTMLElement>('[data-agent="r-1"] .live-kcost')!;
    expect(rail.textContent).toBe("$0.00");
    expect(rail.className).toBe("live-cost live-kcost zero");
  });

  test("a collapsed block keeps its main-loop row and hides only the agents", () => {
    const first = paint(busy());
    // The parent line never carries these — open or collapsed, the `main loop`
    // row is where the session's own narration and count live.
    expect(block("s1").querySelector(":scope > .live-say")).toBeNull();
    expect(block("s1").querySelector(".live-parent .live-since")).toBeNull();

    click(twisty("s1")!);
    poll(first, busy());
    const b = block("s1");
    // EXACTLY ONE ROW IN THE BLOCK'S `.live-kids`: the main loop's. This used to
    // be zero rows and no `.live-kids` at all — collapsing took the session's own
    // model, count and sentence with the agents, and moved all three back up onto
    // the parent line at a different x. The twisty governs the AGENT rows only.
    expect([...b.querySelectorAll(".live-krow")].map((n) => n.className)).toEqual([
      "live-krow main",
    ]);
    expect(b.querySelector(".live-kids")).not.toBeNull();
    expect(b.querySelector("[data-agent]")).toBeNull();
    // The chip on the parent line is what says how much is hidden.
    expect(b.querySelector<HTMLElement>(".live-marks .live-agents-sum")!.textContent).toBe(
      "3 agents · 1 running · $1.26",
    );
    // The sentence and the count stayed on the main-loop row, at the child indent.
    expect(b.querySelector(":scope > .live-say")).toBeNull();
    expect(b.querySelector(".live-kid > .live-say")!.textContent).toBe(
      "Fanning out the reviewers.",
    );
    expect(b.querySelector(".live-marks .live-since")).toBeNull();
    expect(b.querySelector<HTMLElement>(".live-krow.main .live-since:not(.wait)")!.textContent).toBe(
      "12 tools",
    );
    // The rail is untouched: one per row, the same track list on both, and still
    // the last child of the row it belongs to. (Two now, not one — the main-loop
    // row draws its own empty rail so its elastic cell has the same right
    // boundary its siblings have.)
    const rails = [...b.querySelectorAll(".live-rail")];
    expect(rails.length).toBe(2);
    expect(rails.map((r) => r.childElementCount)).toEqual([1, 1]);
    expect(b.querySelector<HTMLElement>(".live-parent")!.lastElementChild).toBe(rails[0]!);
    expect(b.querySelector<HTMLElement>(".live-krow.main")!.lastElementChild).toBe(rails[1]!);
  });

  // --- PHONE WIDTH (the phone campaign's PR 4) -----------------------------
  //
  // THE WIDTH IS TWO THINGS, and the fix round is what made that true. The
  // RENDER's width is an ARGUMENT — `renderLivePanel`'s third parameter, read
  // from `matchMedia` at the two call sites in `webclient.ts` and threaded
  // down — so a render is pinned by passing a boolean. The TAP's width is an
  // ENVIRONMENT: `toggleTwisty` calls `phoneViewport()` at the click, because a
  // reader can rotate between the render and the tap and a render-time snapshot
  // writes exactly the pins the exact-undo rule exists to prevent.
  //
  // So these cases set BOTH: `setWidth` drives happy-dom's own viewport (which
  // its `matchMedia` answers against — verified) and the helpers pass the
  // matching boolean. A case that set only one of them would be testing a
  // reader who rotated, which is what the last two cases in this block do ON
  // PURPOSE.
  const setWidth = (px: number): void => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- happy-dom's own control surface
    (window as unknown as { happyDOM: { setViewport: (v: { width: number }) => void } }).happyDOM.setViewport(
      { width: px },
    );
  };
  const PHONE_PX = 393; // iPhone 15/16 portrait, the campaign's own device
  const DESKTOP_PX = 1024; // happy-dom's default, restated so the reset is explicit
  afterEach(() => setWidth(DESKTOP_PX));

  const paintNarrow = (l: Live): HTMLElement => {
    setWidth(PHONE_PX);
    const panel = renderLivePanel(l, null, true);
    expect(panel).not.toBeNull();
    document.body.replaceChildren(panel!);
    return panel!;
  };
  const pollNarrow = (current: HTMLElement, l: Live): HTMLElement => {
    setWidth(PHONE_PX);
    const next = renderLivePanel(l, null, true);
    expect(next).not.toBeNull();
    swapLivePanel(current, next!);
    return next!;
  };

  test("a phone defaults a RUNNING fan-out CLOSED — and the desktop does not", () => {
    // THE DISCRIMINATOR, and the reason it is one assertion over two renders of
    // ONE payload: a "phone" case that silently ran at desktop width would pass
    // every other assertion in this block, because the desktop answer for a
    // running fan-out (open) is what the panel has always given. The two arms
    // must disagree, or the narrow arm is not narrow.
    const payload = busy(); // one running agent, two finished
    paintNarrow(payload);
    expect(twisty("s1")!.dataset.twisty).toBe("closed");
    expect(agentIds(block("s1")).length).toBe(0);
    // …and the chip that says what is behind it, which is what default-closed
    // puts on screen.
    expect(block("s1").querySelector(".live-agents-sum")).not.toBeNull();

    document.body.replaceChildren();
    liveTreeOpen.clear();
    setWidth(DESKTOP_PX);
    paint(payload); // the SAME payload, desktop width
    expect(twisty("s1")!.dataset.twisty).toBe("open");
    expect(agentIds(block("s1")).length).toBe(3);
  });

  test("the twisty's own default says CLOSED at phone width, so a tap OPENS", () => {
    // THE BROKEN VERSION THIS GUARDS. The handler deletes the reader's entry
    // when a toggle lands back on the default, so the default it compares
    // against has to be the PHONE's on a phone. Leave the width out of that
    // comparison and a tap to open requests the default, the entry is DELETED,
    // and the next repaint folds the row again — the control would visibly do
    // nothing on the campaign's headline row.
    //
    // AND THE ATTRIBUTE IS THE WIDE ANSWER, deliberately: `liveTwisty` writes
    // `data-twisty-default-wide` — what a DESKTOP would default this fan-out to
    // — because the width is put back on at the tap. A running fan-out is open
    // on a desktop, so "open" here beside a block drawn closed is the whole
    // shape of the fix.
    const first = paintNarrow(busy());
    expect(twisty("s1")!.dataset.twistyDefaultWide).toBe("open");
    expect(twisty("s1")!.dataset.twisty).toBe("closed");

    click(twisty("s1")!);
    expect(liveTreeOpen.get("s1")).toBe(true); // recorded, not deleted

    // AND IT SURVIVES A REPAINT — the 10s poll, which is where the broken
    // version undoes the tap.
    const second = pollNarrow(first, busy());
    expect(agentIds(block("s1")).length).toBe(3);
    expect(twisty("s1")!.dataset.twisty).toBe("open");
    pollNarrow(second, busy());
    expect(agentIds(block("s1")).length).toBe(3);
  });

  test("closing at phone width IS the default, so nothing is pinned", () => {
    // The other side of the same rule, and the reason the only pin a phone can
    // write is `true`: a tap that closes a block the phone already draws closed
    // is an exact undo, so the entry goes rather than being written as `false`.
    const first = paintNarrow(busy());
    click(twisty("s1")!); // open — recorded
    expect(liveTreeOpen.get("s1")).toBe(true);
    const second = pollNarrow(first, busy());
    click(twisty("s1")!); // and closed again — back to untouched
    expect(liveTreeOpen.has("s1")).toBe(false);
    pollNarrow(second, busy());
    expect(agentIds(block("s1")).length).toBe(0);
  });

  test("a phone's pin follows the reader to a DESKTOP and shows once the fan-out ends", () => {
    // The persistence consequence, stated as a test rather than left to the
    // PR body: the entry is not width-scoped. While something is running the
    // desktop default is open too, so the pin is invisible; once everything has
    // returned the desktop default is closed and the pin is what keeps the
    // block open.
    const first = paintNarrow(busy());
    click(twisty("s1")!);
    expect(liveTreeOpen.get("s1")).toBe(true);
    setWidth(DESKTOP_PX);
    poll(first, busy([finished("r-1"), finished("d-1"), finished("d-2")])); // desktop
    expect(twisty("s1")!.dataset.twistyDefaultWide).toBe("closed");
    expect(agentIds(block("s1")).length).toBe(3);
  });

  test("…and the wave boundary clears it, on a phone render like any other", () => {
    // `pruneLiveExpansion` covers the session leaving the payload; this covers
    // the fan-out ending while the session stays. Both are width-blind, which
    // is what keeps a phone tap from outliving the thing it was about.
    const first = paintNarrow(busy());
    click(twisty("s1")!);
    expect(liveTreeOpen.get("s1")).toBe(true);
    const second = pollNarrow(first, busy([])); // one interval with no agents
    expect(twisty("s1")).toBeNull();
    expect(liveTreeOpen.has("s1")).toBe(false);
    // The next wave starts closed again, like any untouched phone block.
    pollNarrow(second, busy());
    expect(twisty("s1")!.dataset.twisty).toBe("closed");
  });

  // --- ROTATION: the window between a render and a tap ----------------------
  //
  // Both of these were executed by hand on the real page before they were
  // written down, and both wrote a pin the design says is impossible. The cause
  // was one attribute: the twisty used to carry this render's EFFECTIVE default
  // (width included), and the handler compared against it however long ago that
  // render happened. The fix splits the comparison — the agents' half stays in
  // the DOM (it is the half that goes stale on a poll), the width's half is
  // read at the click.
  //
  // NEITHER CASE REPAINTS FIRST, on purpose. `mount()` now repaints the panel
  // on a `PHONE_MEDIA` change, so in the ordinary run of things the render
  // catches up within a frame — but the listener is one gate away from not
  // firing (an unmounted panel, a route that is not the overview), and the
  // handler must be right on its own. These pin the handler.

  test("rotate phone -> desktop between the render and the tap: no forever-open pin", () => {
    // The block was drawn CLOSED (phone) and is now being read on a DESKTOP,
    // where a running fan-out's default is open. Tapping it open is therefore
    // asking for the default — "untouched" — and must DELETE, not record.
    // Against the shipped version this wrote `true`, pinning open a block whose
    // default was open anyway: harmless until the fan-out finished, at which
    // point the desktop default flips to closed and the block stayed open for
    // the life of the tab.
    paintNarrow(busy());
    expect(twisty("s1")!.dataset.twisty).toBe("closed");
    setWidth(DESKTOP_PX); // the reader turns the phone, or opens the laptop
    click(twisty("s1")!);
    expect(liveTreeOpen.has("s1")).toBe(false);
  });

  test("rotate desktop -> phone between the render and the tap: no `false` pin", () => {
    // The mirror, and the one that falsified a documented invariant: "the only
    // pin a phone can write is `true`". The block was drawn OPEN (desktop) and
    // is now being read on a PHONE, where the default is closed — so closing it
    // is an exact undo and must delete. Against the shipped version it wrote
    // `false`, the pin the phone is documented as being unable to write, and
    // the block then stayed folded through a whole new fan-out.
    paint(busy()); // desktop render: a running fan-out opens
    expect(twisty("s1")!.dataset.twisty).toBe("open");
    setWidth(PHONE_PX);
    click(twisty("s1")!);
    expect(liveTreeOpen.has("s1")).toBe(false);
  });

  // --- THE HOST HEADER'S REAPER REPORT (the phone campaign's PR 5) ----------
  //
  // A HEALTHY REPORT IS A WHOLE WRAPPED LINE of the host header at 393px, and
  // the host header is chrome above the first live row — the one budget this
  // campaign is spending. So on a phone it collapses to a one-word chip whose
  // tap reveals BOTH halves (the counts and the `title` prose a touch screen
  // can never hover for), and everywhere else it is the line it always was.

  /** A payload whose host reported a sweep `agoMs` ago — the healthy arm. */
  const swept = (agoMs: number): Live => {
    const l = live([session({ sessionId: "s1" })]);
    l.hosts[0]!.lastReaperIso = new Date(NOW_MS - agoMs).toISOString();
    l.hosts[0]!.reaperExamined = 3;
    l.hosts[0]!.reaperReaped = 0;
    l.hosts[0]!.toldIdleAfterSeconds = 86_400;
    return l;
  };

  test("a phone collapses a HEALTHY reaper report to a tap; a desktop keeps the line", () => {
    // THE DISCRIMINATOR IS THE PAIR, as everywhere else in this block: a "phone"
    // case that silently ran wide would pass every assertion below except the
    // desktop one, which asserts the opposite of it on the same payload.
    liveReaperOpen.clear();
    const narrow = paintNarrow(swept(60_000));
    const chip = narrow.querySelector<HTMLElement>(".live-reaper-tap")!;
    expect(chip).not.toBeNull();
    expect(chip.tagName).toBe("BUTTON"); // focusable, Enter/Space, no ev.repeat guard needed
    expect(chip.textContent).toBe("reaper");
    expect(chip.getAttribute("aria-expanded")).toBe("false");
    const full = narrow.querySelector<HTMLElement>(".live-reaper-full")!;
    expect(full).not.toBeNull();
    expect(full.classList.contains("open")).toBe(false);
    // BOTH HALVES ARE IN IT. The counts are what the desktop line says; the
    // prose is what the desktop only shows on hover, and is the half a phone
    // could not reach at all before this.
    expect(full.textContent).toContain("3 checked");
    expect(full.textContent).toContain("pid sweep");

    const wide = paint(swept(60_000));
    expect(wide.querySelector(".live-reaper-tap")).toBeNull();
    expect(wide.querySelector(".live-reaper-full")).toBeNull();
    expect(wide.querySelector<HTMLElement>(".live-reaper")!.textContent).toContain("3 checked");
  });

  test("a WARN report keeps its line even on a phone", () => {
    // The one report worth the pixels it costs. `live()` builds a host with no
    // sweep at all and sessions that DO send hook events, which is exactly the
    // "no reaper" warn note — a machine whose killed sessions nothing can
    // retire. Hiding that behind a tap would be hiding the only state this note
    // exists to surface.
    liveReaperOpen.clear();
    const panel = paintNarrow(live([session({ sessionId: "s1" })]));
    expect(panel.querySelector(".live-reaper-tap")).toBeNull();
    const note = panel.querySelector<HTMLElement>(".live-reaper.alarm")!;
    expect(note).not.toBeNull();
    expect(note.textContent).toBe("no reaper");
  });

  test("the tap survives the 10s swap, and the host leaving clears it", () => {
    // MODULE STATE, NOT DOM STATE, and this is why: the panel is rebuilt and
    // swapped every ten seconds, so a report held open by a flag on the node
    // closes itself under the reader within one poll — the same failure the
    // per-session twisty's map exists to prevent.
    liveReaperOpen.clear();
    const first = paintNarrow(swept(60_000));
    click(first.querySelector<HTMLElement>(".live-reaper-tap")!);
    expect(liveReaperOpen.has("mini")).toBe(true);
    expect(first.querySelector(".live-reaper-full")!.classList.contains("open")).toBe(true);
    const next = pollNarrow(first, swept(70_000));
    expect(next.querySelector(".live-reaper-full")!.classList.contains("open")).toBe(true);
    expect(next.querySelector(".live-reaper-tap")!.getAttribute("aria-expanded")).toBe("true");

    // …and the entry does not outlive the host. The key is a name an
    // unauthenticated `POST /api/reaper` can invent, so it must not accumulate.
    const elsewhere = swept(60_000);
    elsewhere.hosts[0]!.host = "macpro";
    pollNarrow(next, elsewhere);
    expect(liveReaperOpen.has("mini")).toBe(false);
  });

  test("and the CHIP's focus survives the swap too, keyed by host", () => {
    // THE TWISTY'S DEFECT, ON THE PANEL'S OTHER CONTROL (PR 5 fix round). No
    // `.live-host` header survives `swapLivePanel` — its keep map is
    // `.live-row[data-session]` and nothing else — so the focused chip is
    // destroyed on every 10s poll and `document.activeElement` falls to BODY,
    // four times a minute, on the control a phone reader has just tapped.
    liveReaperOpen.clear();
    const two = (): Live => {
      const l = swept(60_000);
      const second = JSON.parse(JSON.stringify(l.hosts[0]!)) as (typeof l.hosts)[number];
      second.host = "macpro";
      l.hosts.push(second);
      return l;
    };
    const first = paintNarrow(two());
    const chips = () => [...document.querySelectorAll<HTMLElement>("[data-reaper-host]")];
    // TWO HOSTS, because "keyed by host" is the claim: a refocus that took the
    // first chip on the panel would pass with one.
    expect(chips().map((c) => c.dataset.reaperHost)).toEqual(["macpro", "mini"]);
    const before = chips().find((c) => c.dataset.reaperHost === "mini")!;
    before.focus();
    expect(document.activeElement).toBe(before);

    const second = pollNarrow(first, two());
    const after = chips().find((c) => c.dataset.reaperHost === "mini")!;
    expect(after).not.toBe(before); // the header really was rebuilt
    expect(document.activeElement).toBe(after);

    // AND NOT ONTO A NEIGHBOUR when the host leaves the payload: the remaining
    // chip is focusable and must not be handed a focus that was never its.
    const gone = swept(60_000);
    gone.hosts[0]!.host = "macpro";
    pollNarrow(second, gone);
    const stranger = chips();
    expect(stranger.length).toBe(1);
    expect(document.activeElement).not.toBe(stranger[0]!);
  });

  // --- KEYBOARD AND AT ------------------------------------------------------

  test("the twisty is a button to the keyboard, and Enter/Space toggle it", () => {
    // NOT A NICETY SINCE PR 4. A phone folds its fan-outs by default, so this
    // control is the ONLY route to a session's agent rows — and it is a
    // `<span>` with a click handler, which fires on neither key by itself. A
    // pointer-only route to the panel's only hidden content is unreachable
    // content.
    const first = paintNarrow(busy());
    const tw = twisty("s1")!;
    expect(tw.getAttribute("role")).toBe("button");
    expect(tw.getAttribute("tabindex")).toBe("0");
    // The state, in the attribute AT sees — and it is the same fact
    // `data-twisty` carries for the handler, so the two must never disagree.
    expect(tw.getAttribute("aria-expanded")).toBe("false");
    // The glyph is not a name: "▸ button" is what a bare `role="button"`
    // announces here.
    expect(tw.getAttribute("aria-label")).toBe(tw.title);

    const key = (node: Element, k: string) =>
      node.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
    key(tw, "Enter");
    expect(liveTreeOpen.get("s1")).toBe(true);
    const second = pollNarrow(first, busy());
    expect(agentIds(block("s1")).length).toBe(3);
    expect(twisty("s1")!.getAttribute("aria-expanded")).toBe("true");

    // Space is the other half of the same promise, and it closes it again —
    // back to the phone's own default, so nothing is pinned.
    key(twisty("s1")!, " ");
    expect(liveTreeOpen.has("s1")).toBe(false);
    pollNarrow(second, busy());
    expect(agentIds(block("s1")).length).toBe(0);
  });

  test("a held Space toggles ONCE, not at the OS repeat rate", () => {
    // A native `<button>` activates Space on KEYUP, so holding it never repeats.
    // This handler is on keydown, so without the `ev.repeat` guard a held key
    // would toggle the block tens of times — each one a full panel repaint — and
    // land on whichever parity the reader happened to release on. The repeats
    // are still SWALLOWED (`defaultPrevented`), because the alternative is the
    // panel — a scroll container — paging down under them.
    paintNarrow(busy());
    const tw = twisty("s1")!;
    const press = (repeat: boolean) => {
      const ev = new KeyboardEvent("keydown", {
        key: " ",
        repeat,
        bubbles: true,
        cancelable: true,
      });
      tw.dispatchEvent(ev);
      return ev;
    };
    expect(press(false).defaultPrevented).toBe(true);
    expect(liveTreeOpen.get("s1")).toBe(true); // the one toggle the reader meant
    for (let i = 0; i < 9; i++) {
      // Held: still swallowed (no page-down), but the state does not move — an
      // odd number of repeats would otherwise have closed it again.
      expect(press(true).defaultPrevented).toBe(true);
    }
    expect(liveTreeOpen.get("s1")).toBe(true);
  });

  test("focus survives the repaint the toggle asks for, and the 10s poll too", () => {
    // MEASURED, on the real panel: `swapLivePanel` keeps the BLOCK's identity and
    // `replaceChildren`s its contents, so the focused twisty is destroyed and
    // `document.activeElement` fell to BODY — after a keyboard toggle, and again
    // on EVERY poll while merely sitting on the control. A keyboard reader lost
    // the panel four times a minute, and "open it, then close it again" needed a
    // fresh Tab in between.
    const first = paintNarrow(busy());
    const before = twisty("s1")!;
    before.focus();
    expect(document.activeElement).toBe(before);

    // 1. THE TOGGLE'S OWN REPAINT (Enter, then the swap `liveRepaint` stands in
    //    for here — the file's `beforeEach` installs a no-op repaint).
    before.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    const second = pollNarrow(first, busy());
    const after = twisty("s1")!;
    expect(after).not.toBe(before); // the element really was rebuilt
    expect(document.activeElement).toBe(after);
    // …and it is the SAME SESSION's control, which is the claim that matters on
    // a panel where rows reorder between polls.
    expect(after.closest("[data-session]")!.getAttribute("data-session")).toBe("s1");

    // 2. THE IDLE POLL: no gesture at all, just ten seconds passing.
    const third = pollNarrow(second, busy());
    expect(document.activeElement).toBe(twisty("s1")!);
    expect(document.activeElement).not.toBe(after);

    // 3. AND NOT WHERE THERE IS NOTHING TO FOCUS: the session leaves the payload,
    //    so focus is dropped rather than moved onto a neighbouring row's control.
    const other = live([session({ sessionId: "s2", agents: [agent({ agentId: "b" })] })]);
    pollNarrow(third, other);
    expect(document.querySelector('[data-session="s1"]')).toBeNull(); // really gone
    const stranger = document.querySelector('[data-session="s2"] [data-twisty]');
    expect(stranger).not.toBeNull();
    expect(document.activeElement).not.toBe(stranger);
  });

  test("a repaint moves focus only when the twisty had it", () => {
    // The guard's other side: `swapLivePanel` must not GRAB focus. A poll that
    // focused the panel while the reader was typing in the search palette — or
    // anywhere else on the page — would be a worse bug than the one above.
    const first = paintNarrow(busy());
    const elsewhere = document.createElement("input");
    document.body.append(elsewhere);
    elsewhere.focus();
    expect(document.activeElement).toBe(elsewhere);
    pollNarrow(first, busy());
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
  });

  test("…and a key that is not Enter or Space does nothing at all", () => {
    // The guard is on the KEY, not on the target: a row that swallowed every
    // keydown would eat the page's own bindings (⌘K, `/`, Escape) whenever the
    // focus ring happened to be inside the live panel.
    paintNarrow(busy());
    const tw = twisty("s1")!;
    const ev = new KeyboardEvent("keydown", { key: "k", bubbles: true, cancelable: true });
    tw.dispatchEvent(ev);
    expect(liveTreeOpen.has("s1")).toBe(false);
    expect(ev.defaultPrevented).toBe(false);
  });

  test("a folded ghost has no twisty — the fold wins", () => {
    const ghost = session({
      sessionId: "old",
      state: "idle",
      lastActiveAtMs: NOW_MS - 2 * 60 * 60_000,
      stateSinceIso: new Date(NOW_MS - 2 * 60 * 60_000).toISOString(),
      agents: [agent({ agentId: "ag-1" })],
    });
    paint(live([session({ sessionId: "s1" }), ghost]));
    expect(twisty("old")).toBeNull();
    expect(block("old").querySelector(".live-agents-sum")).toBeNull();
  });

  test("a session with no agents has no twisty either", () => {
    paint(live([session({ sessionId: "s1", toolName: "Read" })]));
    expect(twisty("s1")).toBeNull();
  });

  test("a pruned session id does not resurrect, and a recycled one follows the default", () => {
    const first = paint(busy());
    click(twisty("s1")!); // collapsed by hand
    expect(liveTreeOpen.get("s1")).toBe(false);

    // The session goes away entirely — the quiet-night path, above the guard.
    expect(renderLivePanel(live([]), null)).toBeNull();
    expect(liveTreeOpen.has("s1")).toBe(false);

    // A brand-new session that happens to reuse the id must not inherit a
    // stranger's collapse: it has a running agent, so it opens.
    poll(first, busy());
    expect(agentIds(block("s1")).length).toBe(3);
    expect(twisty("s1")!.dataset.twisty).toBe("open");
  });

  test("the twisty leads the parent line and does not disturb its three cells", () => {
    paint(busy());
    const row = block("s1").querySelector<HTMLElement>(".live-parent")!;
    expect([...row.children].map((c) => c.className)).toEqual([
      "live-main",
      "live-marks",
      "live-rail",
    ]);
    const main = row.querySelector<HTMLElement>(".live-main")!;
    expect(main.firstElementChild!.className).toBe("live-twisty");
    expect(main.children[1]!.className).toBe("live-dot working");
  });
});

// --- one left edge for every session row -------------------------------------

describe("the twisty's column is on every parent row", () => {
  /** The twisty column of a block — the control or the empty slot. */
  const gutter = (id: string) =>
    block(id).querySelector<HTMLElement>(".live-parent .live-main > .live-twisty");

  test("a treeless session reserves the column the nesting one spends", () => {
    // THE BUG, structurally. The column was appended only to a session that had
    // subagents, so a nesting row started 20px (12 of column, 8 of the gap)
    // right of a flat one — and a reader measures an indent against the row
    // above, not against an absent baseline. On the live panel `muninn` (one
    // subagent) rendered indented under `acme-platform-e2e` (none), two
    // unrelated projects, with muninn's own children only 4px further right
    // than the parent it had apparently acquired.
    paint(
      live([
        session({ sessionId: "flat" }),
        session({ sessionId: "nest", agents: [agent({ agentId: "ag-1" })] }),
      ]),
    );
    for (const id of ["flat", "nest"]) {
      const main = block(id).querySelector<HTMLElement>(".live-parent .live-main")!;
      // Same two things, in the same order, on both: the column then the dot.
      expect(main.firstElementChild!.classList.contains("live-twisty")).toBe(true);
      expect(main.children[1]!.classList.contains("live-dot")).toBe(true);
    }
    // Only the nesting one gets a control; both get the space.
    expect(twisty("nest")).not.toBeNull();
    expect(twisty("flat")).toBeNull();
    expect(gutter("flat")!.classList.contains("empty")).toBe(true);
  });

  test("the slot is not a control: no data-twisty, no role, no tab stop", () => {
    // `data-twisty` is what the block's handler and every test above read as
    // "there is a tree here". A slot that carried it would be a control that
    // toggles nothing, and `twisty()` would start matching treeless blocks.
    //
    // AND THE THREE ATTRIBUTES PR 4 ADDED TO THE REAL CONTROL MUST NOT REACH IT
    // (fix round). `liveTwisty` now writes `role="button"`, `tabindex="0"` and
    // `data-twisty-default-wide`; `liveTwistySlot` is a separate function, so the
    // way they arrive here is someone unifying the two. `tabindex` is the one
    // with teeth: it would put a Tab stop on every treeless session — most of the
    // panel, most of the time — that announces as a button and does nothing.
    // (This replaces an assertion on `data-twisty-default`, an attribute that
    // stopped existing when the width came off it and which therefore passed on
    // every element in the document, including this one.)
    paint(live([session({ sessionId: "flat", toolName: "Read" })]));
    const slot = gutter("flat")!;
    expect(slot.dataset.twisty).toBeUndefined();
    expect(slot.dataset.twistyDefaultWide).toBeUndefined();
    expect(slot.getAttribute("role")).toBeNull();
    expect(slot.getAttribute("tabindex")).toBeNull();
    expect(slot.getAttribute("aria-label")).toBeNull();
    expect(slot.textContent).toBe("");
    expect(slot.getAttribute("aria-hidden")).toBe("true");
    expect(slot.title).toBe("");
    // The CONTROL carries all four, on the same payload shape — so this test
    // fails if the two functions are ever unified, rather than passing because
    // nothing writes those attributes any more (which is how the assertion this
    // replaced went vacuous).
    paint(live([session({ sessionId: "nest", agents: [agent({ agentId: "ag-1" })] })]));
    const control = twisty("nest")!;
    expect(control.getAttribute("role")).toBe("button");
    expect(control.getAttribute("tabindex")).toBe("0");
    expect(control.dataset.twistyDefaultWide).toBeDefined();
    // The slot's fourth inertness — `pointer-events: none`, which hands a click
    // in this column back to the row — is a SHEET fact and is pinned on the
    // parsed value in test/server.test.ts ("the stylesheet survives Bun's CSS
    // parser…"), since jsdom/happy-dom do no layout.
  });

  test("a click in the empty column belongs to the row, and toggles nothing", () => {
    // The stylesheet's `pointer-events: none` hands the click to the row, but
    // jsdom does not do layout, so this pins the JS half: the slot is inside
    // `[data-parent-row]` and carries no toggle of its own.
    let repaints = 0;
    setLiveRepaint(() => {
      repaints++;
    });
    paint(live([session({ sessionId: "flat" })]));
    click(gutter("flat")!);
    expect(location.hash).toBe("#/session/flat");
    expect(repaints).toBe(0);
    expect(liveTreeOpen.has("flat")).toBe(false);
  });

  test("a folded ghost and a between-waves session keep the column too", () => {
    // Both render through `.live-parent` with `nests === false`. They are
    // sessions, so they belong on the sessions' left edge — the fold suppresses
    // the TREE, not the row's alignment with its siblings.
    const ghost = session({
      sessionId: "old",
      state: "idle",
      lastActiveAtMs: NOW_MS - 2 * 60 * 60_000,
      stateSinceIso: new Date(NOW_MS - 2 * 60 * 60_000).toISOString(),
      agents: [agent({ agentId: "ag-1" })],
    });
    const first = paint(live([session({ sessionId: "s1", agents: [agent({ agentId: "a" })] }), ghost]));
    expect(twisty("old")).toBeNull();
    expect(gutter("old")!.classList.contains("empty")).toBe(true);

    // The fan-out returns; the session stays, now treeless. Its row must not
    // slide 20px left while its neighbours hold still.
    poll(first, live([session({ sessionId: "s1", agents: [] }), ghost]));
    expect(twisty("s1")).toBeNull();
    expect(gutter("s1")!.classList.contains("empty")).toBe(true);
  });

  test("slot and control swap both ways across a poll, one element either way", () => {
    // The direction that matters most, and the one the case above does not
    // cover: a FLAT session gaining its first subagent. `swapLivePanel` keeps
    // the block node and copies fresh children into it, so this is where a
    // stale gutter would survive — two `.live-twisty` in one row, or a slot
    // still sitting in front of a session that now has a tree.
    const flat = () => live([session({ sessionId: "s1" })]);
    const nesting = () => live([session({ sessionId: "s1", agents: [agent({ agentId: "ag-1" })] })]);
    const gutters = () => block("s1").querySelectorAll(".live-parent .live-main > .live-twisty");

    const first = paint(flat());
    const born = block("s1");
    expect(gutters().length).toBe(1);
    expect(twisty("s1")).toBeNull();

    // …gains a fan-out.
    const second = poll(first, nesting());
    expect(block("s1")).toBe(born); // same node, the handler it was born with
    expect(gutters().length).toBe(1);
    expect(twisty("s1")!.dataset.twisty).toBe("open");
    expect(gutter("s1")!.classList.contains("empty")).toBe(false);

    // …and loses it again.
    poll(second, flat());
    expect(block("s1")).toBe(born);
    expect(gutters().length).toBe(1);
    expect(twisty("s1")).toBeNull();
    expect(gutter("s1")!.classList.contains("empty")).toBe(true);
    // Nothing left anywhere claiming to be a control.
    expect(document.querySelectorAll("[data-twisty]").length).toBe(0);
  });
});

describe("the uniform sentence line", () => {
  // LIVE-ROW V3 PR 4: one node, three actors. The session's own line, the
  // `main loop` row and every subagent row draw their narration through
  // `liveSentence`, on a second line under the row that owns it. What this
  // suite pins is the part a screenshot cannot: WHO each line belongs to, which
  // is a routing fact, and the three tooltip rules the ring's shape forces.

  test("all three actors draw the same node, at their own indents", () => {
    paint(
      live([
        session({
          sessionId: "s1",
          said: { text: "Fanning out two reviewers.", atIso: NOW_ISO, skipped: [], truncated: false },
          toolsSince: 3,
          toolsThisTurn: 12,
          agents: [
            agent({
              agentId: "ag-1",
              said: { text: "Reading livestate.ts before I judge the guard.", atIso: NOW_ISO, skipped: [], truncated: false },
              toolsSince: 2,
              toolCount: 9,
            }),
          ],
        }),
      ]),
    );
    const b = block("s1");
    // The session defers to its `main loop` row (a tree is drawn), so exactly
    // two sentences: the loop's and the agent's, each inside its own `.live-kid`.
    const lines = [...b.querySelectorAll<HTMLElement>(".live-say")];
    expect(lines.map((l) => l.textContent)).toEqual([
      "Fanning out two reviewers.",
      "Reading livestate.ts before I judge the guard.",
    ]);
    // ONE NODE: same class, same shape, whoever is speaking.
    expect(lines.every((l) => l.className === "live-say")).toBe(true);
    // A LINE OF ITS OWN, and a SIBLING of the row rather than a cell in it —
    // which is exactly why each line has to carry its own routing attribute.
    for (const line of lines) {
      expect(line.parentElement!.className).toBe("live-kid");
      expect(line.previousElementSibling!.classList.contains("live-krow")).toBe(true);
      // Nothing precedes a sentence: the line's one child is its clip (PR 4).
      expect(line.childElementCount).toBe(1);
      expect(line.firstElementChild!.className).toContain("live-say-clip");
    }
  });

  test("ROUTING: an agent's sentence goes to the AGENT, the loop's to the session", () => {
    // THE MISROUTE THIS PREVENTS. The block handler tests `[data-agent]` FIRST
    // and returns, so an agent's sentence carrying `data-parent-row` would open
    // the SESSION — a wrong destination, which is worse than a dead click — and
    // one carrying neither attribute would do nothing at all. Both failures are
    // invisible in a screenshot.
    paint(
      live([
        session({
          sessionId: "s1",
          said: { text: "Fanning out two reviewers.", atIso: NOW_ISO, skipped: [], truncated: false },
          agents: [
            agent({ agentId: "ag-1", said: { text: "Reading livestate.ts.", atIso: NOW_ISO, skipped: [], truncated: false } }),
          ],
        }),
      ]),
    );
    const [loopLine, agentLine] = [...block("s1").querySelectorAll<HTMLElement>(".live-say")];
    expect(loopLine!.dataset.parentRow).toBe("");
    expect(loopLine!.dataset.agent).toBeUndefined();
    expect(agentLine!.dataset.agent).toBe("ag-1");
    expect(agentLine!.dataset.parentRow).toBeUndefined();

    click(agentLine!);
    expect(location.hash).toBe("#/session/s1/agent/ag-1");
    location.hash = "";
    click(loopLine!);
    expect(location.hash).toBe("#/session/s1");
  });

  test("a SOLO session's sentence carries data-parent-row and routes to it", () => {
    // It sits inside the block's `.live-kids` now (live-uniform PR 2), under the
    // main-loop row — but it is still the SESSION's sentence, so it still carries
    // `data-parent-row` and still opens the session rather than an agent.
    paint(
      live([
        session({
          sessionId: "s1",
          said: { text: "Measuring the payload.", atIso: NOW_ISO, skipped: [], truncated: false },
          agents: [],
        }),
      ]),
    );
    expect(block("s1").querySelector(":scope > .live-say")).toBeNull();
    const line = block("s1").querySelector<HTMLElement>(".live-kid > .live-say")!;
    expect(line.dataset.parentRow).toBe("");
    expect(line.dataset.agent).toBeUndefined();
    click(line);
    expect(location.hash).toBe("#/session/s1");
  });

  test("an agent with NO sentence draws no line — never the parent's words", () => {
    // CAMPAIGN ACCEPTANCE #4. An agent whose own transcript could not be
    // resolved, or whose newest prose fell outside the reader's window, has no
    // sentence. The row keeps its count; it must not inherit the loop's line,
    // which is the one misattribution this whole mechanism exists to prevent.
    paint(
      live([
        session({
          sessionId: "s1",
          said: { text: "The loop's own words.", atIso: NOW_ISO, skipped: [], truncated: false },
          agents: [
            agent({ agentId: "ag-1", said: null, toolCount: 9 }),
            agent({ agentId: "ag-2", toolCount: 4 }), // a payload predating the field
          ],
        }),
      ]),
    );
    for (const id of ["ag-1", "ag-2"]) {
      const kid = block("s1").querySelector<HTMLElement>(`.live-krow[data-agent="${id}"]`)!
        .parentElement!;
      expect(kid.querySelector(".live-say")).toBeNull();
      expect(kid.querySelector(".live-since")!.textContent).toContain("tools");
    }
    // The only sentence on the panel is the loop's, and it is not on either row.
    expect(block("s1").querySelectorAll(".live-say").length).toBe(1);
  });

  test("TOOLTIP: the count clause is ABSENT for a null, and never `0 calls since`", () => {
    // A NULL IS UNKNOWN, and the ways to one are all real: a cold ring after a
    // restart (the per-agent counter map is stripped from the disk mirror), an
    // unarmed host, a sentence older than the window the ring can vouch for. A
    // zero is a CLAIM — "it has done nothing since it spoke" — and printing one
    // for an unknown is the single failure this field exists to prevent.
    const titleOf = (toolsSince: number | null | undefined) => {
      document.body.replaceChildren();
      paint(
        live([
          session({
            sessionId: "s1",
            agents: [
              agent({
                agentId: "ag-1",
                said: { text: "Reading the guard.", atIso: NOW_ISO, skipped: [], truncated: false },
                toolsSince,
              }),
            ],
          }),
        ]),
      );
      return block("s1").querySelector<HTMLElement>('.live-say[data-agent="ag-1"]')!.title;
    };
    expect(titleOf(null)).not.toContain("since");
    expect(titleOf(undefined)).not.toContain("since"); // a payload predating the field
    // A REAL ZERO IS STILL DRAWN, and differently — that is the whole point of
    // holding the two apart.
    expect(titleOf(0)).toContain("no call since");
    expect(titleOf(1)).toContain("1 call since");
    expect(titleOf(7)).toContain("7 calls since");
  });

  test("TOOLTIP: a saturated ring reads `64 or more`, never a confident 64", () => {
    // The ring holds `MAX_TOOL_RING` stamps, so an agent that made 200 calls
    // since it last spoke returns exactly 64 — every stamp in the ring is at or
    // after the sentence. Printing that as "64 calls since" would be the one
    // number on this panel pretending to be exact.
    paint(
      live([
        session({
          sessionId: "s1",
          said: { text: "The loop is busy too.", atIso: NOW_ISO, skipped: [], truncated: false },
          toolsSince: 64,
          agents: [
            agent({
              agentId: "ag-1",
              said: { text: "Grinding through the fixtures.", atIso: NOW_ISO, skipped: [], truncated: false },
              toolsSince: 64,
            }),
          ],
        }),
      ]),
    );
    for (const line of block("s1").querySelectorAll<HTMLElement>(".live-say")) {
      expect(line.title).toContain("64 or more calls since");
      expect(line.title).not.toContain(" 64 calls since");
    }
  });

  test("TOOLTIP: the full text survives whatever the line clipped", () => {
    // The panel's standing rule for every cell that can ellipsise. The sentence
    // is one nowrap line, so at a narrow panel it is the cell that gets cut —
    // and it is the one thing on the row a reader opened the panel to read.
    const long = "A ".repeat(120) + "end.";
    paint(
      live([
        session({ sessionId: "s1", said: { text: long, atIso: NOW_ISO, skipped: [], truncated: false }, agents: [] }),
      ]),
    );
    const line = block("s1").querySelector<HTMLElement>(".live-say")!;
    expect(line.textContent).toBe(long);
    expect(line.title).toContain(long);
  });
});

/**
 * THE MARKDOWN RENDERER (live-uniform PR 4).
 *
 * The vocabulary is small and every item in it was chosen from a measurement of
 * what the panel actually draws, so this suite is one row per construct plus the
 * two contracts that make rendering another machine's model output safe: every
 * leaf is a text node, and a link renders as a LABEL and never as an anchor.
 */
describe("the narration renderer", () => {
  /** Render into a detached host and hand back the element for querying. */
  const render = (src: string): HTMLElement => {
    const host = document.createElement("div");
    host.appendChild(liveProseFragment(src));
    return host;
  };

  test("a heading becomes one weighted line, not six sizes", () => {
    // 34.8% of drawn messages carry a heading. The LEVEL is deliberately
    // dropped: this is a row on a panel, not a page.
    const h = render("### Verdict on the shape\n\nand the rest");
    expect(h.querySelector(".say-h")!.textContent).toBe("Verdict on the shape");
    expect(h.querySelector("p")!.textContent).toBe("and the rest");
    // A `#` with no space is a real thing models write (`#1`, a colour) and is
    // NOT a heading.
    expect(render("#1 is the culprit").querySelector(".say-h")).toBeNull();
  });

  test("bullets become a list, and consecutive prose lines become one paragraph", () => {
    const h = render("Ran it:\n- one\n- two");
    expect([...h.querySelectorAll("li")].map((n) => n.textContent)).toEqual(["one", "two"]);
    // THE SOFT BREAK IS A SPACE, which is CommonMark's rule and the model's own
    // intent when it hard-wraps its prose. This is also why the fold's depth
    // counts RENDERED lines rather than source ones: 16 wrapped lines of one
    // paragraph are three lines on screen, and a depth that counted `\n` would
    // fold a sentence that visibly fits.
    expect(render("alpha\nbeta\ngamma").querySelectorAll("p").length).toBe(1);
    expect(render("alpha\nbeta\ngamma").querySelector("p")!.textContent).toBe("alpha beta gamma");
    // A blank line is a real paragraph break.
    expect(render("alpha\n\nbeta").querySelectorAll("p").length).toBe(2);
  });

  test("a fence becomes a <pre>, and an unterminated one is marked as cut", () => {
    const closed = render("look:\n```js\nconst x = 1;\n```\ndone");
    expect(closed.querySelector("pre")!.textContent).toBe("const x = 1;");
    expect(closed.querySelector("pre")!.classList.contains("cut")).toBe(false);
    // AN UNTERMINATED FENCE IS A TRUNCATED ONE — it stays code and SAYS it was
    // cut, rather than being mashed into a paragraph. A cut can only ever be at
    // the end, so there is nothing after it to swallow.
    const open = render("look:\n```sh\nmake test\nmake lint");
    expect(open.querySelector("pre")!.classList.contains("cut")).toBe(true);
    expect(open.querySelector("pre")!.textContent).toBe("make test\nmake lint");
    // The closer must match the opener's character and width — the same rule the
    // server's skip and `hasOpenFence` count by.
    expect(render("x\n~~~~\nbody\n~~~\nmore").querySelector("pre")!.textContent).toContain("~~~");
  });

  test("inline markup resolves, and bold recurses into code", () => {
    const h = render("Ran **2330 pass** in `src/routes.ts` — see *that*.");
    expect(h.querySelector("strong")!.textContent).toBe("2330 pass");
    expect(h.querySelector("code")!.textContent).toBe("src/routes.ts");
    expect(h.querySelector("em")!.textContent).toBe("that");
    // `**`routes.ts`**` is a real and common shape: a flat pass renders it as
    // bold text with the backticks still in it, which looks exactly like the
    // leak this renderer exists to remove.
    const nested = render("**`routes.ts:188`**");
    expect(nested.querySelector("strong code")!.textContent).toBe("routes.ts:188");
    expect(nested.textContent).not.toContain("`");
    // Code spans are LEAVES: their content is literal by definition.
    expect(render("`**not bold**`").querySelector("code")!.textContent).toBe("**not bold**");
    expect(render("`**not bold**`").querySelector("strong")).toBeNull();
  });

  test("a link renders as a LABEL and never as a link", () => {
    // 13.6% of drawn messages carry `[text](url)`, so leaving the syntax raw is
    // debris — but a panel polling every 10 seconds is not a place for
    // model-authored click targets, on an unauthenticated route carrying another
    // machine's output. The label renders, the URL goes to the tooltip.
    const h = render("See [the plan](https://example.com/x) for the rest.");
    expect(h.querySelector("a")).toBeNull();
    const label = h.querySelector<HTMLElement>(".say-link")!;
    expect(label.textContent).toBe("the plan");
    expect(label.title).toBe("https://example.com/x");
    expect(h.textContent).not.toContain("](");
  });

  test("a rule becomes an <hr>, and the unbuilt vocabulary stays plain text", () => {
    expect(render("a\n\n---\n\nb").querySelector("hr")).not.toBeNull();
    // EXPLICITLY NOT BUILT — numbered lists, blockquotes, nested lists. All are
    // <=2.1% AND harmless as plain text, which is the pair that decides it;
    // ```, --- and (since tables landed) a pipe GRID are not harmless, which is
    // why they are in.
    // ...and "plain text" is asserted, not just "no element": the point of the
    // carve-out is that the syntax is HARMLESS left as written, which is only
    // true if the characters actually survive. (Consecutive lines join with a
    // space, so a numbered list arrives as one run-on paragraph — which is the
    // shape the 1.4% measurement was taken against.)
    expect(render("1. first\n2. second").querySelector("ol")).toBeNull();
    expect(render("1. first\n2. second").textContent).toBe("1. first 2. second");
    expect(render("> quoted").querySelector("blockquote")).toBeNull();
    expect(render("> quoted").textContent).toBe("> quoted");
  });

  test("a pipe GRID becomes a real table; a pipe run that is not one stays text", () => {
    // THE MEASUREMENT THAT LEFT TABLES OUT WAS RIGHT ABOUT THE FREQUENCY AND
    // WRONG ABOUT THE CONSEQUENCE: the paragraph path joins soft breaks with a
    // space, so an unparsed table is not "the syntax, harmlessly" — it is every
    // row mashed onto one line. That is what this asserts against.
    const h = render("Counted:\n\n| Area | Lines |\n|---|--:|\n| `src/` | 69,326 |\n| test/ | 64,884 |");
    const table = h.querySelector("table")!;
    expect([...table.querySelectorAll("th")].map((n) => n.textContent)).toEqual(["Area", "Lines"]);
    expect([...table.querySelectorAll("tbody tr")].map((r) =>
      [...r.querySelectorAll("td")].map((c) => c.textContent),
    )).toEqual([
      ["src/", "69,326"],
      ["test/", "64,884"],
    ]);
    // The cells go through this renderer's OWN inline half — so a backticked
    // path is a <code> and not four characters of backtick-flavoured text.
    expect(table.querySelector("td code")!.textContent).toBe("src/");
    // Alignment travels as a CLASS (`--:` is right), never as an inline style.
    expect(table.querySelectorAll(".say-al-r").length).toBe(3);
    expect(table.querySelector("[style]")).toBeNull();
    // THE SCROLLER IS PART OF THE CONTRACT, not decoration: `.live-say-clip`
    // clips both axes, so a table wider than the row is unreachable without it.
    expect(h.querySelector(".say-tablewrap > table")).not.toBeNull();
    // The prose around it is untouched.
    expect(h.querySelector("p")!.textContent).toBe("Counted:");

    // NOT A TABLE WITHOUT A DELIMITER ROW, and a pipe run that is not tabular
    // (a diagram, a pasted shell pipeline) keeps every character it was written
    // with — the same fallback the sheet's renderer takes.
    expect(render("| a | b |").querySelector("table")).toBeNull();
    expect(render("| a | b |").textContent).toBe("| a | b |");
    const pipeline = "| grep -n foo \\\n| sort -u";
    expect(render(pipeline).querySelector("table")).toBeNull();
    expect(render(pipeline).textContent).toContain("sort -u");
    // NOT A TABLE *AND* NOT A PARAGRAPH: a multi-line run keeps its breaks in a
    // `pre` (see the next test). Named here too, because this assertion pair
    // stayed green through that change and stopped pinning the shape.
    expect(render(pipeline).querySelector("pre.say-pipes")).not.toBeNull();
    // A HEADER THAT IS ITSELF A DELIMITER ROW is ASCII art, not a table.
    expect(render("|---|---|\n|---|---|\n| a | b |").querySelector("table")).toBeNull();
  });

  test("a table's cells are text nodes too, and a run is scanned ONCE", () => {
    // The file's standing invariant, asserted inside a cell: the table path is
    // new markup and would be the one place a `<script>` could slip through.
    const h = render("| a | b |\n|---|---|\n| <script>x</script> | **bold** |");
    expect(h.querySelector("script")).toBeNull();
    expect(h.querySelector("td")!.textContent).toBe("<script>x</script>");
    expect(h.querySelector("td strong")!.textContent).toBe("bold");

    // ONE ATTEMPT PER RUN, because the run is consumed whether or not it is a
    // grid. What this pins is that a long non-grid pipe block stays LINEAR: the
    // shape it protects against is a fallback that leaves the run unconsumed,
    // where every line in it starts a scan of the rest and a 400-line block
    // costs ~80,000 line tests instead of ~800.
    //
    // COUNTED, NOT TIMED. The first cut asserted wall-clock under 250ms, which
    // is ~70x the gap it was meant to catch (3.5ms quadratic against 1.8ms
    // linear), so it stayed green through the mutation. The count does not.
    const lines = 400;
    const big = Array.from({ length: lines }, (_, i) => `| row ${i} without a delimiter`).join("\n");
    const real = MD_TABLE.test.bind(MD_TABLE);
    let calls = 0;
    MD_TABLE.test = (s: string): boolean => {
      calls++;
      return real(s);
    };
    let wide: HTMLElement;
    try {
      wide = render(big);
    } finally {
      // DELETED, not re-assigned: this is a module-scope object shared with
      // every later test in the file, and assigning `RegExp.prototype.test`
      // back leaves an own property shadowing the prototype's — behaviourally
      // identical today (no `/g`, no `/y`), and a trap the moment either
      // changes.
      delete (MD_TABLE as { test?: unknown }).test;
    }
    expect(calls).toBeLessThan(lines * 4);
    expect(wide.querySelector("table")).toBeNull();
    expect(wide.textContent).toContain("| row 399 without a delimiter");
  });

  test("a pipe run that is not a grid KEEPS ITS LINE BREAKS", () => {
    // The other half of the branch above, and the reason it consumes the run
    // either way: what reaches here is an ASCII box, a wrapped query plan, a
    // pasted shell pipeline — the shapes the paragraph path's space-join hurts
    // most. The sheet's renderer has always given them a preformatted block.
    const box = "| +-----+\n| | a b |\n| +-----+";
    const pre = render(box).querySelector("pre")!;
    expect(pre.classList.contains("say-pipes")).toBe(true);
    expect(pre.textContent).toBe(box);
    // Including the case `parseTableText` REFUSES rather than delete text from:
    // a code span over-splits on its own pipe, and the excess is real report
    // text. The sheet sends that run back to preformatted; so does this.
    const oversplit = "| a | b |\n|--|--|\n| `x|y` | 2 |";
    expect(render(oversplit).querySelector("table")).toBeNull();
    expect(render(oversplit).querySelector("pre")!.textContent).toBe(oversplit);
    // A LONE pipe line is prose, not a diagram: no breaks to protect, and
    // boxing `| separator` would be a visible change to rows this has no
    // business touching.
    expect(render("| a | b |").querySelector("pre")).toBeNull();
    expect(render("| a | b |").textContent).toBe("| a | b |");
  });

  test("EVERY LEAF IS A TEXT NODE — model text is never assigned as HTML", () => {
    // The contract that makes this safe at all. The server strips controls and
    // BIDI on the way out; this end is what makes `<script>` render as
    // characters rather than parse.
    const hostile = "<script>alert(1)</script> **<img src=x onerror=y>**";
    const h = render(hostile);
    expect(h.querySelector("script")).toBeNull();
    expect(h.querySelector("img")).toBeNull();
    expect(h.textContent).toContain("<script>alert(1)</script>");
    for (const node of h.querySelectorAll("*")) {
      for (const child of node.childNodes) {
        expect(child.nodeType === 1 || child.nodeType === 3).toBe(true);
      }
    }
  });
});

/**
 * THE FOLD: the depth preference, the per-row override, and the measured clamp.
 *
 * `measureLiveClamps` is exercised DIRECTLY because happy-dom has no layout —
 * `scrollHeight` is 0 for everything, which is exactly the "cannot measure"
 * case the function is written to leave alone. The heights are stubbed so the
 * decision it makes is testable without a browser; the browser pass that
 * confirms the real geometry is the acceptance rig, not this file.
 */
describe("the sentence fold", () => {
  const tall = Array.from({ length: 14 }, (_, i) => `- finding ${i + 1}`).join("\n");
  const withTall = () =>
    live([
      session({
        sessionId: "s1",
        said: { text: tall, atIso: NOW_ISO, skipped: [], truncated: false },
        agents: [],
      }),
    ]);
  /** Give a clip a fake geometry, since happy-dom lays nothing out. */
  const stub = (clip: HTMLElement, full: number, box: number): void => {
    Object.defineProperty(clip, "scrollHeight", { value: full, configurable: true });
    Object.defineProperty(clip, "clientHeight", { value: box, configurable: true });
  };

  test("the default depth clamps and carries its own line count", () => {
    const panel = paint(withTall());
    const clip = panel.querySelector<HTMLElement>(".live-say-clip")!;
    expect(clip.classList.contains("clamped")).toBe(true);
    // The sheet owns the arithmetic; the client owns the depth.
    expect(clip.style.getPropertyValue("--say-lines")).toBe("8");
    // No control until something has MEASURED an overflow — a clamp that turns
    // out to fit must not leave a control that reveals nothing.
    expect(panel.querySelector(".live-say-more")).toBeNull();
  });

  test("measuring adds the control only where the text really overflows", () => {
    const panel = paint(withTall());
    const clip = panel.querySelector<HTMLElement>(".live-say-clip")!;
    stub(clip, 270, 133);
    measureLiveClamps(panel);
    expect(clip.classList.contains("clamped")).toBe(true);
    expect(panel.querySelector(".live-say-more")!.textContent).toBe("▾ more");
    // ...and where it does NOT overflow, the clamp is REMOVED rather than left
    // to fade a sentence that fits.
    const p2 = paint(withTall());
    const c2 = p2.querySelector<HTMLElement>(".live-say-clip")!;
    stub(c2, 100, 133);
    measureLiveClamps(p2);
    expect(c2.classList.contains("clamped")).toBe(false);
    expect(p2.querySelector(".live-say-more")).toBeNull();
    // A 2px TOLERANCE: a box whose content matches it to within sub-pixel
    // rounding (11.5px x 1.45 is 16.675px) must not grow a permanent control.
    const p3 = paint(withTall());
    const c3 = p3.querySelector<HTMLElement>(".live-say-clip")!;
    stub(c3, 134, 133);
    measureLiveClamps(p3);
    expect(p3.querySelector(".live-say-more")).toBeNull();
  });

  test("an unmeasurable DOM is left clamped rather than told it fits", () => {
    // happy-dom reports 0 for both, which is the same answer a real browser
    // gives before first layout. Stripping the clamp there would show the whole
    // sentence for one frame on every poll; leaving it shows text with a control
    // one measurement away, which is the safe failure.
    const panel = paint(withTall());
    const clip = panel.querySelector<HTMLElement>(".live-say-clip")!;
    expect(clip.scrollHeight).toBe(0);
    measureLiveClamps(panel);
    expect(clip.classList.contains("clamped")).toBe(true);
  });

  test("the control opens THAT row only, and its state survives the poll", () => {
    const panel = paint(withTall());
    const clip = panel.querySelector<HTMLElement>(".live-say-clip")!;
    stub(clip, 270, 133);
    measureLiveClamps(panel);
    panel.querySelector<HTMLElement>(".live-say-more")!.click();
    const after = paint(withTall());
    const openClip = after.querySelector<HTMLElement>(".live-say-clip")!;
    expect(openClip.classList.contains("clamped")).toBe(false);
    expect(after.querySelector(".live-say-more")!.textContent).toBe("▴ fewer lines");
    expect(liveSayOpen.has("s1")).toBe(true);
    // Clicking again folds it back.
    after.querySelector<HTMLElement>(".live-say-more")!.click();
    expect(liveSayOpen.has("s1")).toBe(false);
  });

  test("an expanded row whose sentence got SHORT loses its control and its state", () => {
    // The fold key outlives the sentence: it is pruned by the session leaving
    // the payload, while the text is replaced every 10s poll. So a row expanded
    // when it ran to thirty lines would otherwise keep a "▴ fewer lines" control
    // after the loop's next line is two words — a control that folds nothing.
    const panel = paint(withTall());
    const clip = panel.querySelector<HTMLElement>(".live-say-clip")!;
    stub(clip, 270, 133);
    measureLiveClamps(panel);
    panel.querySelector<HTMLElement>(".live-say-more")!.click();
    expect(liveSayOpen.has("s1")).toBe(true);
    // Next poll: the same session, a two-word sentence.
    const next = paint(
      live([
        session({
          sessionId: "s1",
          said: { text: "ok", atIso: NOW_ISO, skipped: [], truncated: false },
          agents: [],
        }),
      ]),
    );
    const shortClip = next.querySelector<HTMLElement>(".live-say-clip")!;
    expect(shortClip.classList.contains("was-open")).toBe(true);
    // A one-line box against an eight-line depth: nothing to fold.
    stub(shortClip, 19, 19);
    measureLiveClamps(next);
    expect(next.querySelector(".live-say-more")).toBeNull();
    expect(liveSayOpen.has("s1")).toBe(false);
  });

  test("the fold state is pruned when its session leaves the payload", () => {
    liveSayOpen.add("s1");
    liveSayOpen.add("ghost-session");
    liveSayOpen.add("ag-1");
    paint(
      live([
        session({
          sessionId: "s1",
          said: { text: "still here", atIso: NOW_ISO, skipped: [], truncated: false },
          agents: [agent({ agentId: "ag-1" })],
        }),
      ]),
    );
    // BOTH KINDS OF KEY are swept: a sentence's fold key is its session's id on
    // a `main loop` row and its AGENT's on a subagent row, so a present-set of
    // session ids alone would forget every expanded agent sentence each poll.
    expect(liveSayOpen.has("s1")).toBe(true);
    expect(liveSayOpen.has("ag-1")).toBe(true);
    expect(liveSayOpen.has("ghost-session")).toBe(false);
    liveSayOpen.clear();
  });

  test("the head's depth switch cycles, persists, and drops the per-row overrides", () => {
    liveSayOpen.add("s1");
    const panel = paint(withTall());
    const depth = [...panel.querySelectorAll<HTMLElement>(".panel-head button")].find((b) =>
      /lines/.test(b.textContent ?? ""),
    )!;
    expect(depth.textContent).toBe("8 lines");
    depth.click();
    expect(localStorage.getItem(LIVE_SAY_LINES_PREF)).toBe("all");
    // THE OVERRIDES GO WITH IT: they are exceptions to a default, and once the
    // reader moves the default they are answers to a question nobody is asking.
    expect(liveSayOpen.size).toBe(0);
    // "all" means no clamp at all.
    const wide = paint(withTall());
    expect(wide.querySelector(".live-say-clip")!.classList.contains("clamped")).toBe(false);
    // RESTORE THE MODULE'S OWN COPY, not just the storage behind it. The depth
    // is a module-scope `let` read once at import, so clearing `localStorage`
    // alone would leave every test below this one running at "all" — and it
    // would pass, silently, until one of them asserted a clamp.
    localStorage.removeItem(LIVE_SAY_LINES_PREF);
    resetLiveSayLines();
    expect(paint(withTall()).querySelector(".live-say-clip")!.classList.contains("clamped")).toBe(
      true,
    );
  });
});

/**
 * THE BLOB CHIP: what a turn that was a payload and nothing else looks like.
 *
 * 18.0% of everything this panel draws is a fenced block with no prose under it.
 * Before this PR those rows drew the payload itself, eight lines of JSON on the
 * rows with the least to say; the skip removes it server-side and the chip is
 * what says so, because "stated as a chip, never silently dropped" is the rule.
 */
describe("the skipped-payload chip", () => {
  test("a payload-only turn is ONE chip and a plain statement", () => {
    const panel = paint(
      live([
        session({
          sessionId: "s1",
          said: {
            text: "",
            atIso: NOW_ISO,
            skipped: [{ lang: "json", bytes: 812 }],
            truncated: false,
          },
          agents: [],
        }),
      ]),
    );
    const clip = panel.querySelector<HTMLElement>(".live-say-clip")!;
    expect(clip.querySelector(".say-blob")!.textContent).toBe("⟨json 812 B⟩");
    expect(clip.textContent).toContain("no prose in this turn");
    // AN EMPTY SENTENCE IS STILL A SENTENCE when there is a chip to draw: the
    // row exists, which is the whole point of the skip.
    expect(panel.querySelectorAll(".live-say").length).toBe(1);
  });

  test("a chip precedes the sentence it was hiding, on the same line", () => {
    const panel = paint(
      live([
        session({
          sessionId: "s1",
          said: {
            text: "No unread emails worth notifying about.",
            atIso: NOW_ISO,
            skipped: [{ lang: "json", bytes: 2048 }],
            truncated: false,
          },
          agents: [],
        }),
      ]),
    );
    const first = panel.querySelector<HTMLElement>(".live-say-clip p")!;
    // Inside the first paragraph rather than above it: a chip on its own line
    // would cost a line of the depth on every skipped row.
    expect(first.firstElementChild!.className).toBe("say-blob");
    expect(first.firstElementChild!.textContent).toBe("⟨json 2.0 KB⟩");
    expect(first.textContent).toContain("No unread emails worth notifying about.");
  });

  test("an unlabelled block says its size and does not guess a language", () => {
    const panel = paint(
      live([
        session({
          sessionId: "s1",
          said: { text: "", atIso: NOW_ISO, skipped: [{ lang: "", bytes: 40 }], truncated: false },
          agents: [],
        }),
      ]),
    );
    expect(panel.querySelector(".say-blob")!.textContent).toBe("⟨40 B⟩");
  });

  test("the tooltip says the server cut the text — the one reader of `truncated`", () => {
    // The field was write-only until review found it: the renderer decides
    // `pre.cut` from the TEXT (strictly better — a sentence can be truncated by
    // the line cap with every fence closed), so the flag's real consumer is the
    // hover box, where it saves the reader parsing an ellipsis the model may
    // well have typed itself.
    const say = (truncated: boolean): string => {
      const panel = paint(
        live([
          session({
            sessionId: "s1",
            said: { text: "Ran the suite…", atIso: NOW_ISO, skipped: [], truncated },
            agents: [],
          }),
        ]),
      );
      return panel.querySelector<HTMLElement>(".live-say")!.title;
    };
    expect(say(true)).toContain("cut short by the server");
    // ...and an untruncated sentence ending in the model's OWN ellipsis does not
    // claim to have been cut.
    expect(say(false)).not.toContain("cut short");
  });

  test("a drag that selected text does not navigate the panel away", () => {
    // The sentence used to be a two-line clamp; it is now a block containing
    // `<code>` and a scrollable `<pre>` — content whose whole purpose invites
    // selection. Without the guard, mousedown-drag-mouseup inside the prose
    // fires a click on `.live-say[data-parent-row]` and routes the page away
    // mid-copy.
    const panel = paint(
      live([
        session({
          sessionId: "s1",
          said: { text: "path is src/routes.ts", atIso: NOW_ISO, skipped: [], truncated: false },
          agents: [agent({ agentId: "ag-1" })],
        }),
      ]),
    );
    const before = location.hash;
    const sel = { isCollapsed: false };
    const orig = globalThis.getSelection;
    (globalThis as { getSelection?: unknown }).getSelection = () => sel;
    try {
      panel.querySelector<HTMLElement>(".live-say")!.click();
      expect(location.hash).toBe(before);
      // ...AND THE GUARD SITS BELOW THE CONTROLS, which is the half that was
      // wrong first. Chrome does not collapse a selection on mousedown over a
      // button, so with the guard at the top of the handler the exact sequence
      // it exists for — select a path, then reach for the twisty or "▾ more" —
      // had its first click eaten. A control must still fire while text is
      // selected.
      const twisty = panel.querySelector<HTMLElement>("[data-twisty]");
      if (twisty) {
        const openBefore = liveTreeOpen.get("s1");
        twisty.click();
        expect(liveTreeOpen.get("s1")).not.toBe(openBefore);
      }
      // A collapsed selection is an ordinary click and still routes.
      sel.isCollapsed = true;
      panel.querySelector<HTMLElement>(".live-say")!.click();
      expect(location.hash).not.toBe(before);
    } finally {
      (globalThis as { getSelection?: unknown }).getSelection = orig;
      location.hash = before;
    }
  });

  test("the chip shares a line with a paragraph or a heading, and not with a list", () => {
    const chipWith = (text: string): HTMLElement => {
      const panel = paint(
        live([
          session({
            sessionId: "s1",
            said: {
              text,
              atIso: NOW_ISO,
              skipped: [{ lang: "json", bytes: 9 }],
              truncated: false,
            },
            agents: [],
          }),
        ]),
      );
      return panel.querySelector<HTMLElement>(".live-say-clip")!;
    };
    // A paragraph and a heading both take inline content, so the chip goes
    // INSIDE and costs no line of the depth.
    expect(chipWith("plain words").querySelector("p")!.firstElementChild!.className).toBe(
      "say-blob",
    );
    expect(chipWith("## A heading").querySelector(".say-h")!.firstElementChild!.className).toBe(
      "say-blob",
    );
    // A LIST cannot host it — a bare span prepended to a `<ul>` would sit
    // outside every `<li>` — so the chips get their own line and that is what
    // the markup says. Bullets lead 39.7% of served sentences and headings
    // 36.2%, so this branch is the common case rather than the edge, which is
    // what an earlier `nodeName === "P"` test got wrong.
    const list = chipWith("- one\n- two");
    expect(list.firstElementChild!.className).toBe("say-blobs");
    expect(list.querySelector("ul")).not.toBeNull();
    expect(list.querySelector("li")!.querySelector(".say-blob")).toBeNull();
  });

  test("two chips keep the order the server sent them in", () => {
    const panel = paint(
      live([
        session({
          sessionId: "s1",
          said: {
            text: "words",
            atIso: NOW_ISO,
            skipped: [
              { lang: "json", bytes: 1 },
              { lang: "sh", bytes: 2 },
            ],
            truncated: false,
          },
          agents: [],
        }),
      ]),
    );
    // Inserting each chip before `firstChild` rather than before a fixed anchor
    // reverses the run; this is the row that catches it.
    expect([...panel.querySelectorAll(".say-blob")].map((n) => n.textContent)).toEqual([
      "⟨json 1 B⟩",
      "⟨sh 2 B⟩",
    ]);
  });

  test("a blank sentence with NOTHING skipped still draws no line at all", () => {
    // The other half of the contract, and the reason `liveSaid`'s trim test
    // stays: an empty sentence is legal only when there is a chip in its place.
    const panel = paint(
      live([
        session({
          sessionId: "s1",
          said: { text: "   ", atIso: NOW_ISO, skipped: [], truncated: false },
          agents: [],
        }),
      ]),
    );
    expect(panel.querySelector(".live-say")).toBeNull();
  });
});

describe("the narration preference", () => {
  // CAMPAIGN ACCEPTANCE #5: off means ONE LINE PER ROW and every count still
  // present. The preference turns off narration, not measurement.
  const fanout = () =>
    live([
      session({
        sessionId: "s1",
        said: { text: "Fanning out two reviewers.", atIso: NOW_ISO, skipped: [], truncated: false },
        toolsThisTurn: 12,
        agents: [
          agent({
            agentId: "ag-1",
            said: { text: "Reading livestate.ts.", atIso: NOW_ISO, skipped: [], truncated: false },
            toolCount: 9,
          }),
        ],
      }),
      session({
        sessionId: "s2",
        said: { text: "Measuring the payload.", atIso: NOW_ISO, skipped: [], truncated: false },
        toolsThisTurn: 3,
        agents: [],
      }),
    ]);

  test("ON by default, and the toggle says what it will do", () => {
    paint(fanout());
    expect(document.querySelectorAll(".live-say").length).toBe(3);
    const toggle = document.querySelector<HTMLElement>(".live-narr-toggle")!;
    expect(toggle.textContent).toBe("narration on");
    expect(toggle.title).toContain("hide the sentence line");
  });

  test("OFF: no sentence anywhere, every COUNT still drawn, one line per row", () => {
    // ON, first, so the difference is measured rather than asserted: the
    // `main loop` row carries a `waiting on 1` chip beside its sentence.
    paint(fanout());
    expect(
      block("s1").querySelector<HTMLElement>(".live-krow.main .live-since.wait")!.textContent,
    ).toBe("waiting on 1");

    setLiveNarration(false);
    document.body.replaceChildren();
    paint(fanout());
    expect(document.querySelectorAll(".live-say").length).toBe(0);
    // The COUNTS are untouched — that is the promise this preference makes, and
    // it is a promise about counts specifically.
    expect(
      [...document.querySelectorAll<HTMLElement>(".live-since:not(.wait)")].map(
        (c) => c.textContent,
      ),
    ).toEqual(["12 tools", "9 tools", "3 tools"]);
    // THE WAIT CHIP IS NOT A COUNT AND DOES NOT SURVIVE, and saying so is the
    // point of this assertion. The chip is gated on the sentence (`liveMainRow`)
    // because the quiet cell it would sit beside makes the same claim in words —
    // so with narration off the chip goes and the QUIET CELL is what carries the
    // wait. The fact survives; the chip does not, and a PR body promising "the
    // same count chips" would be wrong about exactly this one.
    expect(block("s1").querySelector(".live-krow.main .live-since.wait")).toBeNull();
    expect(block("s1").querySelector<HTMLElement>(".live-krow.main .live-tool")!.textContent).toBe(
      "waiting on 1 subagent",
    );
    // ONE LINE PER ROW, structurally: since live-uniform PR 2 EVERY live block is
    // its parent row plus a `.live-kids`, and with narration off each `.live-kid`
    // inside it holds exactly one row and no sentence line.
    expect([...block("s2").children].map((c) => c.className)).toEqual([
      "live-parent",
      "live-kids solo",
    ]);
    expect([...block("s1").children].map((c) => c.className)).toEqual([
      "live-parent",
      "live-kids",
    ]);
    for (const kid of document.querySelectorAll(".live-kid")) {
      expect(kid.children.length).toBe(1);
    }
    expect(document.querySelector<HTMLElement>(".live-narr-toggle")!.textContent).toBe(
      "narration off",
    );
  });

  test("the choice is persisted, so a reload comes back off", () => {
    // The pref survives the page, which is the whole reason it is stored rather
    // than held in the panel: the panel is rebuilt from scratch every 10 s and
    // from scratch again on every load.
    paint(fanout());
    click(document.querySelector<HTMLElement>(".live-narr-toggle")!);
    expect(localStorage.getItem(LIVE_NARRATION_PREF)).toBe("0");
    // A fresh render — what a reload does — reads the stored value back.
    setLiveNarration(localStorage.getItem(LIVE_NARRATION_PREF) !== "0");
    document.body.replaceChildren();
    paint(fanout());
    expect(document.querySelectorAll(".live-say").length).toBe(0);

    click(document.querySelector<HTMLElement>(".live-narr-toggle")!);
    expect(localStorage.getItem(LIVE_NARRATION_PREF)).toBe("1");
    document.body.replaceChildren();
    paint(fanout());
    expect(document.querySelectorAll(".live-say").length).toBe(3);
  });

  test("the toggle is a control, not a link — it never navigates", () => {
    // It lives in the panel head rather than on a row, so nothing should route
    // it anywhere; the assertion is here because every other clickable thing on
    // this panel does navigate, and a future head handler must not change that.
    paint(fanout());
    click(document.querySelector<HTMLElement>(".live-narr-toggle")!);
    expect(location.hash).toBe("");
  });
});

describe("the attach link", () => {
  // `.invalid` is the RFC 2606 reserved TLD: guaranteed never to resolve, on any
  // network. It used to be the author's real tailnet host, and that is not a
  // cosmetic difference — happy-dom follows an anchor's default action with a
  // real fetch, so the suite was firing requests at a machine that, on the
  // tailnet, is a LIVE WRITABLE ttyd. Off the tailnet it merely filled the run
  // with ECONNREFUSED noise. The navigation is also suppressed outright below.
  const TTYD = "http://ttyd.invalid:7681";
  /** The same payload, with a ttyd base on its one host group. */
  function withBase(l: Live, base: string | null): Live {
    l.hosts[0]!.attachBase = base;
    return l;
  }
  const attach = (id: string) => block(id).querySelector<HTMLAnchorElement>("[data-attach]");

  test("a row under zmx on a host with a ttyd gets a link to that session", () => {
    paint(withBase(live([session({ sessionId: "s1", zmxSession: "supa-1a2b3c4d" })]), TTYD));
    const a = attach("s1")!;
    expect(a).not.toBeNull();
    expect(a.getAttribute("href")).toBe("http://ttyd.invalid:7681/?arg=supa-1a2b3c4d");
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    expect(a.closest(".live-main")).not.toBeNull();
  });

  test("it is a GLYPH, and the sentence it replaced is its accessible name", () => {
    // live-row v3, cheap win 3: the word cost ~60px of `.live-main` on every zmx
    // row and the chip is a CONTROL, not information. The cut is only allowed
    // because nothing is lost by it — so what this test holds is the second
    // half: a link whose visible text is two punctuation characters MUST carry
    // the sentence as its accessible name, or a screen reader announces "❯_".
    paint(withBase(live([session({ sessionId: "s1", zmxSession: "supa-1a2b3c4d" })]), TTYD));
    const a = attach("s1")!;
    expect(a.textContent).toBe("❯_");
    // The accessible name names the SESSION too. A page with five of these has
    // five identical links otherwise, which is the ambiguity the title already
    // avoids for a sighted reader.
    expect(a.getAttribute("aria-label")).toBe(
      "attach to this session's terminal (zmx supa-1a2b3c4d)",
    );
    expect(a.title).toBe("open this session's terminal (zmx supa-1a2b3c4d) in a new tab");
    // The WORD is gone from the LINK — this is the width the cut was made for.
    // Asserted on the link and not on the row's whole `textContent`, which was
    // over-matching by a mile: it passed only as long as no OTHER cell on the
    // row ever contained the substring "attach", so a tool tail like
    // `Bash git attach` or a title with the word in it would have failed a test
    // about a glyph.
    expect(a.textContent).not.toContain("attach");
  });

  test("the chip sits between the title and the trailing info, not at the end", () => {
    // WHERE it sits is the whole of the guarantee, because `.live-main` clips
    // from the right and DOM order is therefore priority order. Appended last —
    // which is how this shipped — the chip was the first thing the cell dropped:
    // measured in headless Chrome against the real stylesheet, whole only at
    // >= 860px of window and INVISIBLE at <= 800px. Emitted here it is whole
    // down to 690px. A test on the position is the only cheap way to hold that,
    // since happy-dom has no layout to measure.
    paint(withBase(live([session({ sessionId: "s1", zmxSession: "supa-1a2b3c4d" })]), TTYD));
    const main = block("s1").querySelector<HTMLElement>(".live-main")!;
    const kids = [...main.children].map((c) => c.className.split(" ")[0]);
    expect(kids).toContain("live-attach");
    expect(kids.indexOf("live-attach")).toBe(kids.indexOf("live-title") + 1);
    // Everything the chip must outlive is behind it: on a live row that is the
    // age with its `% ctx` (one item, `.live-when`) — the model pill left this
    // cell in live-uniform PR 2 and is now a folded ghost's alone.
    expect(kids).not.toContain("pill");
    expect(kids.indexOf("live-attach")).toBeLessThan(kids.indexOf("live-when"));
    // And it is NOT the cell's last child, which is the arrangement that failed.
    expect(main.lastElementChild!.classList.contains("live-attach")).toBe(false);

    // ON A FOLDED GHOST the pill is still there, and the chip is still ahead of
    // it: that row is the one shape where both are in this cell at once.
    document.body.replaceChildren();
    paint(
      withBase(
        live([
          session({ sessionId: "s1" }),
          session({
            sessionId: "old",
            zmxSession: "supa-1a2b3c4d",
            state: "idle",
            lastActiveAtMs: NOW_MS - 2 * 60 * 60_000,
            stateSinceIso: new Date(NOW_MS - 2 * 60 * 60_000).toISOString(),
          }),
        ]),
        TTYD,
      ),
    );
    const ghostMain = block("old").querySelector<HTMLElement>(".live-main")!;
    const ghostKids = [...ghostMain.children].map((c) => c.className.split(" ")[0]);
    // PRESENCE FIRST, THEN ORDER — and the first two lines are the fix rather
    // than belt-and-braces. `indexOf` returns −1 for a class that is not there,
    // and −1 is less than every real index, so both `toBeLessThan`s below pass
    // unchanged if the attach chip or the model pill vanishes from a folded
    // ghost entirely. An ordering test that a deletion satisfies is not a test.
    expect(ghostKids).toContain("live-attach");
    expect(ghostKids).toContain("pill");
    expect(ghostKids.indexOf("live-attach")).toBeLessThan(ghostKids.indexOf("pill"));
    expect(ghostKids.indexOf("pill")).toBeLessThan(ghostKids.indexOf("live-when"));
  });

  test("a FOLDED row carries the attach link too", () => {
    // A folded row is a session the panel has stopped shouting about — an idle
    // one, a ghost — and it is exactly the row you attach to in order to find
    // out what happened to it. It already worked; this states it, so that a
    // future change to what a folded row renders has to decide on purpose.
    const l = withBase(
      live([
        session({ sessionId: "s1", zmxSession: "supa-live" }),
        session({
          sessionId: "s2",
          zmxSession: "supa-ghost",
          state: "idle",
          // Old enough to fold: no heartbeat inside the stale window.
          lastHeartbeatIso: new Date(NOW_MS - 3_600_000).toISOString(),
          lastHeartbeatAgeSeconds: 3600,
          lastActiveAtMs: NOW_MS - 3_600_000,
          stateSinceIso: new Date(NOW_MS - 3_600_000).toISOString(),
        }),
      ]),
      TTYD,
    );
    paint(l);
    const folded = document.querySelector<HTMLElement>(".live-fold")!;
    expect(folded).not.toBeNull();
    const ghost = folded.querySelector<HTMLElement>('.live-row[data-session="s2"]')!;
    expect(ghost).not.toBeNull();
    const a = ghost.querySelector<HTMLAnchorElement>("[data-attach]")!;
    expect(a).not.toBeNull();
    expect(a.getAttribute("href")).toBe("http://ttyd.invalid:7681/?arg=supa-ghost");
  });

  test("no ttyd base on the host — no link, and no placeholder", () => {
    paint(withBase(live([session({ sessionId: "s1", zmxSession: "supa-1a2b3c4d" })]), null));
    expect(attach("s1")).toBeNull();
    expect(block("s1").textContent).not.toContain("attach");
  });

  test("no zmx name on the session — no link, and no placeholder", () => {
    // Both shapes of "this session is not under zmx": an explicit null, and a
    // payload from a server that predates the field.
    paint(
      withBase(
        live([session({ sessionId: "s1", zmxSession: null }), session({ sessionId: "s2" })]),
        TTYD,
      ),
    );
    expect(attach("s1")).toBeNull();
    expect(attach("s2")).toBeNull();
  });

  test("clicking it opens the terminal WITHOUT navigating the page behind it", () => {
    // The link is inside `[data-parent-row]`, so without its own branch in the
    // block handler the same click would also route the page to the drill-down.
    paint(withBase(live([session({ sessionId: "s1", zmxSession: "supa-1a2b3c4d" })]), TTYD));
    // SUPPRESS THE DEFAULT ACTION, and only it. What is under test is that the
    // row's own handler does not route the page — the browser opening the tab
    // is the browser's job, and in happy-dom "opening" it means a real network
    // fetch at whatever host the fixture names. This listener runs LAST (the
    // block handler is on the row and bubbles first), so the assertion below
    // still sees whatever that handler did.
    const stop = (e: Event) => e.preventDefault();
    document.addEventListener("click", stop);
    try {
      click(attach("s1")!);
    } finally {
      document.removeEventListener("click", stop);
    }
    expect(location.hash).toBe("");
    // …while the row around it still routes.
    click(block("s1").querySelector(".live-title")!);
    expect(location.hash).toBe("#/session/s1");
  });

  test("liveAttachUrl: both halves required, trailing slash absorbed, name encoded", () => {
    expect(liveAttachUrl(TTYD, "supa-1a2b")).toBe("http://ttyd.invalid:7681/?arg=supa-1a2b");
    expect(liveAttachUrl(TTYD + "/", "supa-1a2b")).toBe("http://ttyd.invalid:7681/?arg=supa-1a2b");
    expect(liveAttachUrl(null, "supa-1a2b")).toBeNull();
    expect(liveAttachUrl(TTYD, null)).toBeNull();
    expect(liveAttachUrl(undefined, undefined)).toBeNull();
    // The server drops a name like this before it ever reaches a row; the
    // escaping is done where the URL is built anyway, not one process away.
    expect(liveAttachUrl(TTYD, "a b&c=d")).toBe("http://ttyd.invalid:7681/?arg=a%20b%26c%3Dd");
  });

  test("liveAttachUrl refuses a non-http base on its own, whatever the config allows", () => {
    // `parseConfig` refuses these already. That is a rule in another process at
    // another time, and this is the function that actually produces an href, so
    // it does not get to depend on that rule staying as strict as it is today.
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "//evil.example",
      "/relative",
      "ftp://h:7681",
    ]) {
      expect(liveAttachUrl(bad, "supa-1a2b")).toBeNull();
    }
    // …and an UPPERCASE scheme is not one of them. Schemes are case-insensitive
    // and parseConfig now accepts "HTTP://…", so a bare startsWith("http")
    // would have dropped the link on a correct config.
    expect(liveAttachUrl("HTTP://ttyd.invalid:7681", "supa-1a2b")).toBe(
      "HTTP://ttyd.invalid:7681/?arg=supa-1a2b",
    );
    expect(liveAttachUrl("https://ttyd.invalid", "supa-1a2b")).toBe(
      "https://ttyd.invalid/?arg=supa-1a2b",
    );
  });
});

// --- the entry seam ----------------------------------------------------------

describe("the client's entry seam", () => {
  // The four facts this block exists for:
  //
  //   1. Importing `webclient.ts` is INERT, and SAYS SO. It used to paint a route
  //      and install two polling timers at module scope, which is why the header
  //      of this file used to state the entry point could not be imported at all.
  //      The `#app` guard that replaced the module-scope boot warns when it
  //      declines to boot, so a shell that has lost its root never becomes a
  //      blank page with a clean console.
  //   2. `mount()` is IDEMPOTENT. Nothing inside it can dedupe itself — a second
  //      call would install a second pair of intervals, and `addEventListener`
  //      cannot collapse the hashchange/keydown/visibilitychange handlers either,
  //      because each call hands it a fresh closure.
  //   3. `mount()` WIRES THE LIVE REPAINT. That assertion lives inside the mount
  //      test on purpose: the file-level `beforeEach` above installs a no-op
  //      repaint before every test in this file, which is the very hook `mount()`
  //      overwrites. Asserted in any later test it would be checking the
  //      beforeEach's stub and passing without proving anything.
  //   4. `mount()` boots the dashboard on an origin where `localStorage` THROWS
  //      on every touch — the WRITE path as much as the read one. Three of the
  //      five reads ran at module scope, so on such an origin nothing lost a mere
  //      preference: the module failed to evaluate and the page was blank.
  //      (`pref.ts` owns the guard now.)
  //
  // Everything below runs with storage blocked, the successful renders included:
  // the whole client working through a throwing `localStorage` is the claim.
  //
  // SEVEN of `pref.ts`'s ten call sites execute in here — the three module-scope
  // reads (on import), the calibration fold's read and its `toggle` write, and
  // the timeline effort pref's lazy read and its toggle-click write. Two of those
  // seven carry a failing assertion rather than mere coverage: the calibration
  // read blanks the whole overview when unguarded (renderRoute catches it and
  // paints an error box instead of the page), and the effort write aborts its own
  // click handler before the rebuild, leaving the button's label one press behind.
  // The remaining three sites are `setOverviewWindow`, `setOverviewMetric` and the
  // project page's tab — all writes, all in-memory-first like the two covered here.

  const NOW = "2026-07-31T12:00:00.000Z";
  const PROJECT = "/Users/rune/source/private/claude-usage";
  const SESSION = "sess-entry-seam";
  const zeros = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    totalTokens: 0,
    costUSD: 0,
    messages: 0,
  };
  const some = { ...zeros, input: 10, output: 5, totalTokens: 15, costUSD: 1.5, messages: 2 };
  const model = { model: "claude-opus-5", totalTokens: 15, costUSD: 1.5, messages: 2, priced: true };

  /** The twelve routes `loadOverview` awaits, plus the live payload riding along. */
  const API: Record<string, unknown> = {
    "/api/summary": {
      host: "mini",
      generatedAt: NOW,
      allTime: some,
      today: some,
      thisWeek: some,
      thisMonth: some,
      unknownModel: [],
    },
    "/api/projects": {
      projects: [
        {
          ...some,
          project: PROJECT,
          lastActivity: NOW,
          sessionCount: 1,
          hosts: ["mini"],
          costThisWeek: 1.5,
        },
      ],
    },
    "/api/models": { models: [model] },
    "/api/agents": { agents: [] },
    "/api/tags": { tags: [] },
    "/api/limits": {
      snapshot: null,
      fable: {
        windowStart: NOW,
        alignedToLimit: false,
        totalTokens: 15,
        totalCostUSD: 1.5,
        fableTokens: 0,
        fableCostUSD: 0,
        tokenShare: 0,
        costShare: 0,
        estimate: null,
        calibration: null,
      },
    },
    // NON-EMPTY on purpose, and it is the difference between this block covering
    // three of the ten `pref.ts` sites and covering seven. `renderFableHistory`
    // returns at its `if (!weeks.length)` guard on an empty payload — one line
    // above the `readPref` that, unguarded, throws out of the overview render and
    // costs the reader the entire page.
    "/api/limits/calibration": {
      weeks: [
        {
          windowStart: NOW,
          resetsAt: null,
          points: [{ at: NOW, spentUSD: 1.5, pct: 3 }],
          fit: { budgetUSD: 50, offsetUSD: 0 },
          fableCostUSD: 1.5,
          fableTokens: 15,
          totalCostUSD: 1.5,
          current: true,
        },
      ],
    },
    "/api/recent": {
      window: { sinceIso: NOW, nowIso: NOW, windowMinutes: 10080 },
      projects: [{ project: PROJECT, tokens: 15, costUSD: 1.5, byModel: [] }],
      models: [{ model: "claude-opus-5", tokens: 15, costUSD: 1.5 }],
    },
    "/api/recent-series": {
      bucketMinutes: 60,
      buckets: [],
      models: [],
      window: "10080",
      windowMinutes: 10080,
      sinceIso: NOW,
      generatedAt: NOW,
    },
    // The weekly by-model series, per provider, with ONE real bucket so the
    // panel renders its caption instead of its empty state. Keyed by the whole
    // query because that is the only thing the provider switch changes about
    // the request — see the stub's own note.
    ...Object.fromEntries(
      ["claude", "opencode"].map((p) => [
        `/api/recent-series?window=weekly&provider=${p}`,
        {
          bucketMinutes: 60,
          buckets: [
            {
              start: NOW,
              models: { "claude-opus-5": { tokens: 15, costUSD: 1.5 } },
              messages: 1,
              input: 15,
              output: 0,
              cacheRead: 0,
            },
          ],
          models: [{ model: "claude-opus-5", tokens: 15, costUSD: 1.5 }],
          window: "weekly",
          windowMinutes: 10080,
          sinceIso: NOW,
          generatedAt: NOW,
        },
      ]),
    ),
    "/api/delegation": { window: "10080", generatedAt: NOW, parents: [] },
    "/api/concurrency": {
      window: "10080",
      windowMinutes: 10080,
      sinceIso: NOW,
      generatedAt: NOW,
      bucketMinutes: 60,
      gapMinutes: 5,
      peak: 0,
      peakAtIso: null,
      spans: 0,
      buckets: [],
    },
    // The session carries a RUNNING subagent so its block has a twisty — which is
    // the gesture that calls the repaint hook, and therefore the only way to tell
    // `mount()`'s wiring apart from the no-op the file's `beforeEach` installs.
    "/api/live": live([
      session({ sessionId: "s1", agents: [agent({ agentId: "ag-1", state: "running" })] }),
    ]),
    // The project page's own route (see the hashchange test below).
    "/api/sessions": { sessions: [] },
    // The PLANS page's route. An EMPTY corpus deliberately: what this file tests
    // is the entry point's wiring — the body class, the subtitle and the two
    // header controls a route that owns its body has to take down — and the page
    // itself is tested against the real rollup payload, built through the ingest
    // tick's own path, in `test/plansview.test.ts`.
    "/api/plans": {
      generatedAt: NOW,
      refreshedAt: NOW,
      refreshMs: 12,
      refreshError: null,
      configured: true,
      since: null,
      maxDays: 3650,
      windowCaveat: "a caveat",
      censusScope: "merge-bearing-legs",
      muninnUrl: null,
      preStandardization: true,
      rulesStandardized: NOW,
      rulesStandardizedDate: "2026-07-30",
      campaignPhraseStandardizedDate: "2026-08-07",
      roundGapMin: 12,
      totals: {
        plans: 0,
        executed: 0,
        backlog: 0,
        legs: 0,
        handovers: 0,
        merges: 0,
        landed: 0,
        mergeUnconfirmed: 0,
        findings: 0,
        costUSD: 0,
        totalTokens: 0,
        unlinkedPrs: 0,
        numberlessMerges: 0,
      },
      unlinkedRepos: [],
      plans: [],
      unplannedCampaigns: [],
    },
    // …and the session drill-down's, for the effort-preference pair.
    "/api/session": {
      meta: { title: "the entry seam", createdAt: NOW },
      project: PROJECT,
      hosts: ["mini"],
      firstActivity: NOW,
      lastActivity: NOW,
      totals: some,
      models: [model],
      hours: [],
      skills: [],
      mcp: [],
      agents: [{ ...some, agentType: "(main session)" }],
    },
    "/api/session-timeline": {
      sessionId: SESSION,
      generatedAt: NOW,
      main: {
        agentId: null,
        agentType: null,
        skill: null,
        model: "claude-opus-5",
        startIso: NOW,
        endIso: NOW,
        costUSD: 1.5,
        totalTokens: 15,
        messages: 2,
        workflowId: null,
      },
      // Empty on purpose: a timeline with subagents fires a second
      // (`/api/session-agent-previews`) fetch this block has no use for.
      agents: [],
    },
    "/api/session-prompts": {
      sessionId: SESSION,
      generatedAt: NOW,
      available: false,
      reason: "no-transcript",
      truncation: { byBytes: false, byCount: false },
      filesMissing: 0,
      prompts: [],
    },
    // A read that SUCCEEDED and named a level: that is what makes the timeline
    // rebuild after first paint and render the effort toggle at all (see
    // `effortChangesTimeline`), and the toggle is the click that reaches the
    // preference WRITE.
    "/api/session-extras": {
      sessionId: SESSION,
      generatedAt: NOW,
      available: true,
      main: { high: 3 },
      agents: {},
      aiTitle: null,
      mainFilesRead: 1,
      mainByBytes: false,
      truncation: { byBytes: false },
      filesMissing: 0,
      filesRead: 1,
    },
    // One agent WITH a feed, so the sheet has both layouts available to pick
    // between — the layout-default test at the foot of this block is the only
    // place in the file where the sheet is opened on a module that was imported
    // while `localStorage` was throwing.
    "/api/session-agent": {
      agentId: "ag-1",
      prompt: "do the thing",
      result: "did the thing",
      toolCounts: { Bash: 2 },
      available: true,
      promptTruncated: false,
      resultTruncated: false,
      steps: [
        { kind: "say", ts: NOW, text: "starting", textChars: 8 },
        { kind: "tool", ts: NOW, tool: "Bash", summary: "ls", input: "{}", durMs: 5 },
        { kind: "tool", ts: NOW, tool: "Bash", summary: "pwd", input: "{}", durMs: 5 },
      ],
      files: [],
      errors: 0,
      thinkTurns: 0,
    },
  };

  let client: typeof import("../src/webclient");
  /** What the document and the timer count looked like the instant after the import. */
  let bodyAtImport = -1;
  let intervalsAtImport = -1;
  /** Whatever the module's `#app` guard said on its way past. */
  const warnsAtImport: string[] = [];
  let intervals = 0;
  /** Every request the stub below served — the rotation test asserts it doesn't move. */
  let apiCalls = 0;
  /**
   * ...and the URLs themselves, QUERY INCLUDED, which is the only place the
   * provider switch is visible from outside: the stub answers off the pathname,
   * so two providers get byte-identical payloads and the assertion that the
   * switch did anything at all has to be made on what was ASKED.
   */
  const fetched: string[] = [];
  const realSetInterval = globalThis.setInterval;
  const realFetch = globalThis.fetch;
  // happy-dom installs `localStorage` as an OWN property of `globalThis`, so the
  // override below must be UNDONE with the descriptor rather than deleted:
  // deleting it leaves every later file in this process with a `localStorage`
  // that is a ReferenceError, not a working storage.
  const realLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  // Whatever `setInterval` handed back — a `number` under the DOM lib, a
  // `Timeout` under bun's — narrowed to what `clearInterval` will take.
  const timerIds: Parameters<typeof clearInterval>[0][] = [];
  /** The two polling callbacks `mount()` installs, keyed by their period. */
  const tickFns = new Map<number, () => void>();
  /** The five nodes the shell's HTML provides, retained across the body wipes. */
  const shell: HTMLElement[] = [];

  beforeAll(async () => {
    // A blocked origin: the property ACCESS throws, not just the call — which is
    // what a SecurityError from `localStorage` actually looks like.
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError: storage is blocked for this origin");
      },
    });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      apiCalls++;
      const url = new URL(String(input), "http://localhost:8787/");
      fetched.push(url.pathname + url.search);
      // QUERY-KEYED FIRST, pathname second. Almost every entry answers off the
      // path alone — the payload is a fixture and the query is noise. The two
      // exceptions are the by-model series under a named provider, which the
      // provider-switch test needs NON-EMPTY on both sides: with no buckets the
      // panel draws its empty state and there is no caption to read.
      const body = API[url.pathname + url.search] ?? API[url.pathname];
      if (body === undefined) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch;
    // Counted, not stubbed: the timers `mount()` installs are the real ones, and
    // they are cleared in `afterAll` so a 10s poll cannot outlive the file.
    globalThis.setInterval = ((fn: TimerHandler, ms?: number, ...rest: unknown[]) => {
      intervals++;
      // KEPT, NOT JUST COUNTED (PR 5 fix round): the 60s tick's own guard list is
      // what stops a background refresh tearing down an open dialog, and the only
      // way to assert a guard is to RUN the callback. Waiting 60s of wall clock
      // for the real timer is not a test; calling the function this hands back is.
      if (typeof fn === "function") tickFns.set(ms ?? 0, fn as () => void);
      const id = realSetInterval(fn, ms, ...rest);
      timerIds.push(id);
      return id;
    }) as typeof globalThis.setInterval;

    // THE IMPORT ITSELF IS THE FIRST ASSERTION: the document is empty here, so
    // the module's browser entry finds no `#app` and boots nothing — loudly.
    const realWarn = console.warn;
    console.warn = (...args: unknown[]) => void warnsAtImport.push(args.join(" "));
    try {
      client = await import("../src/webclient");
    } finally {
      console.warn = realWarn;
    }
    bodyAtImport = document.body.childElementCount;
    intervalsAtImport = intervals;

    for (const [tag, id] of [
      ["div", "sub"],
      ["div", "hwindow"],
      ["div", "hstats"],
      ["div", "refreshDot"],
      ["main", "app"],
    ] as const) {
      const node = document.createElement(tag);
      node.id = id;
      shell.push(node);
    }
  });

  afterAll(() => {
    for (const id of timerIds) clearInterval(id);
    globalThis.setInterval = realSetInterval;
    globalThis.fetch = realFetch;
    // RESTORED, not deleted — see `realLocalStorage`.
    if (realLocalStorage) Object.defineProperty(globalThis, "localStorage", realLocalStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });

  // The outer `beforeEach` empties the body, and these are the very nodes
  // `mount()` bound — so they go back in rather than being rebuilt.
  beforeEach(() => {
    document.body.append(...shell);
  });

  /** Spin the loop until `done()`, or give up after ~1s of ticks. */
  async function settle(done: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
  }

  /**
   * The overview, mounted and painted.
   *
   * EVERY test below starts here rather than leaning on the one before it: with
   * `mount()` idempotent this costs nothing after the first call, and a test that
   * depended on its predecessor's mount failed outright under `bun test -t`.
   */
  /** Back to the overview with the Claude segment active — every test's baseline. */
  async function openOverviewAndClaude(app: HTMLElement): Promise<void> {
    location.hash = "";
    window.dispatchEvent(new Event("hashchange"));
    await settle(() => document.querySelector(".layout") !== null);
    const seg = document.getElementById("hwindow")?.querySelector<HTMLElement>(".seg:last-of-type");
    const claude = seg ? [...seg.querySelectorAll("button")][0] : null;
    if (claude && claude.className !== "active") {
      click(claude);
      await settle(() => app.querySelector(".live-panel") !== null);
    }
  }

  async function mounted(): Promise<HTMLElement> {
    client.mount();
    await settle(() => document.querySelector(".layout") !== null);
    return document.getElementById("app")!;
  }

  test("importing the module paints nothing, installs no timer, and says so", () => {
    // The hang this file's header used to document, pinned from the other side.
    expect(bodyAtImport).toBe(0);
    expect(intervalsAtImport).toBe(0);
    expect(typeof client.mount).toBe("function");
    // …and the half that is not silence. A guard that declines to boot has to
    // announce it: on the real page a missing `#app` is a broken shell, and the
    // module-scope version at least threw a TypeError where this would otherwise
    // leave a blank page and an empty console.
    expect(warnsAtImport.join("\n")).toContain("#app");
  });

  test("mount() boots and renders the overview with localStorage throwing", async () => {
    expect(() => localStorage.getItem("anything")).toThrow(); // the origin under test
    const app = await mounted();

    expect(app.querySelector(".layout")).not.toBeNull();
    expect(app.textContent).toContain("claude-usage");
    // The live panel came up too, from the payload that rides the overview.
    expect(app.querySelector('.live-row[data-session="s1"]')).not.toBeNull();
    // …and the preferences that could not be read fell back to their defaults:
    // 7d is the window bar's, and it is the active button.
    const active = document.getElementById("hwindow")!.querySelector("button.active");
    expect(active?.textContent).toBe("7d");

    // The two polls are installed by `mount()`, and only by `mount()`.
    expect(intervals).toBe(2);

    // THE LIVE REPAINT IS MOUNT'S, and this is the only place in the file where
    // that can be established: the file-level `beforeEach` puts a no-op back
    // before the next test starts. The subagent is `running`, so its block draws
    // open by default; clicking the twisty asks `liveview.ts` for a repaint, and
    // ONLY a real one takes the row back out of the document. Under the no-op the
    // expansion map flips and the DOM does not move.
    expect(document.querySelector('[data-agent="ag-1"]')).not.toBeNull();
    click(document.querySelector('.live-row[data-session="s1"] [data-twisty]')!);
    expect(document.querySelector('[data-agent="ag-1"]')).toBeNull();

    // THE CALIBRATION FOLD, the pref site that costs the whole page when it is
    // unguarded: `renderFableHistory` reads it while building the panel, inside
    // `renderRoute`'s try — so an unguarded read paints an error box instead of
    // the dashboard, and every assertion above fails with it.
    const fold = app.querySelector<HTMLDetailsElement>("details.panel")!;
    expect(fold.textContent).toContain("Fable weekly calibration history");
    expect(fold.open).toBe(false); // the blocked read fell back to "closed"
    // Its `toggle` listener is the matching WRITE. Executed, not asserted: happy-dom
    // reports a throwing listener the way a browser does — to the console, without
    // propagating — and nothing follows the write inside that handler, so an
    // unguarded `setItem` here costs a console line and nothing observable. The
    // write with teeth is the effort toggle's, further down.
    fold.open = true;
    expect(fold.open).toBe(true);
  });

  test("a second mount() installs no second timer and no second listener", async () => {
    await mounted();
    const before = intervals;
    // Both halves of what a non-idempotent second call would do, counted at the
    // source. The listener half is the one that cannot be seen by eye:
    // `addEventListener` gets a FRESH closure each call, so it has nothing to
    // dedupe and the page would route every hashchange twice.
    const added: string[] = [];
    const realWindowAdd = window.addEventListener;
    const realDocAdd = document.addEventListener;
    window.addEventListener = function (this: Window, type: string, ...rest: unknown[]) {
      added.push("window:" + type);
      return (realWindowAdd as (...a: unknown[]) => void).call(this, type, ...rest);
    } as typeof window.addEventListener;
    document.addEventListener = function (this: Document, type: string, ...rest: unknown[]) {
      added.push("document:" + type);
      return (realDocAdd as (...a: unknown[]) => void).call(this, type, ...rest);
    } as typeof document.addEventListener;
    try {
      client.mount();
    } finally {
      window.addEventListener = realWindowAdd;
      document.addEventListener = realDocAdd;
    }
    expect(intervals).toBe(before);
    expect(added).toEqual([]);
  });

  test("crossing the phone breakpoint repaints the mounted panel, with no fetch", async () => {
    // THE LISTENER `mount()` INSTALLS, executed rather than counted. The phone
    // default is decided in JS at render time (`renderLivePanel`'s third
    // argument), so CSS re-laying-out on a rotation is not enough — without this
    // listener a reader who turns the phone keeps the desktop's answer until the
    // next SUCCESSFUL, UNGATED poll, which on a drill-down or a hidden tab is
    // unbounded.
    //
    // DRIVEN BY THE VIEWPORT, NOT BY A SYNTHETIC EVENT, and that is a measured
    // choice: happy-dom's `matchMedia` returns a FRESH MediaQueryList per call
    // (verified: `matchMedia(q) !== matchMedia(q)`), so dispatching `change` on
    // one built here reaches no listener at all and would pass against a client
    // that registered nothing. `happyDOM.setViewport` fires the real crossing on
    // the object `mount()` actually subscribed to — verified the same way, by
    // watching a listener on an earlier instance fire.
    const app = await mounted();
    const setViewport = (width: number): void =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- happy-dom's own control surface
      (window as unknown as { happyDOM: { setViewport: (v: { width: number }) => void } })
        .happyDOM.setViewport({ width });
    const twistyState = (): string | undefined =>
      app.querySelector<HTMLElement>('.live-row[data-session="s1"] [data-twisty]')?.dataset.twisty;
    const callsBefore = apiCalls;
    try {
      // NO PRE-STATE ASSERTION, deliberately: this block's tests share ONE
      // mounted document (the shell nodes are re-appended rather than rebuilt,
      // and `mount()` is idempotent), so the panel arrives here in whatever state
      // the previous test's twisty click left it — measured, it is CLOSED when
      // the file runs whole and OPEN under `-t`. Both crossings below assert what
      // the repaint PRODUCED, which is the listener's whole claim and is
      // independent of where it started.
      setViewport(393); // the reader turns the phone
      expect(twistyState()).toBe("closed");
      expect(document.querySelector('[data-agent="ag-1"]')).toBeNull();
      // …and the chip that stands in for the folded rows is what they get.
      expect(app.querySelector(".live-agents-sum")).not.toBeNull();

      // Back again, because a one-way repaint would leave a rotated-back reader
      // on the phone's layout until a poll landed.
      setViewport(1024);
      expect(twistyState()).toBe("open");
      expect(document.querySelector('[data-agent="ag-1"]')).not.toBeNull();
    } finally {
      setViewport(1024);
    }
    // REPAINT, NOT REFRESH: nothing about the payload changed, only the width
    // that reads it, so a rotation must not cost a request.
    expect(apiCalls).toBe(callsBefore);
  });

  test("the provider switch re-points the data and changes exactly three surfaces", async () => {
    // ACCEPTANCE ITEM 8, driven end to end through the real client: flipping the
    // switch must change WHAT THE PANELS COUNT and nothing else. The three
    // deliberate exceptions — the live panel goes away, the three limit cards go
    // `n/a`, and search stays Claude-blind — are each asserted here rather than
    // described, because "only the data moved" is a claim about the DOM.
    // A REAL SEVEN-DAY SNAPSHOT FOR THE WHOLE OF THIS TEST, and it is the fixture
    // that makes the "nothing else moved" claim testable at all. The block's own
    // `/api/limits` carries `snapshot: null`, under which the limits panel draws
    // one sentence and NO cards and the by-model chart has no weekly budget to
    // overlay — so every Claude-quota surface this switch must not leak was
    // absent from both sides of the flip and the comparison was vacuous.
    //
    // With one, the Claude side renders three measured cards and the cumulative
    // "share of the weekly budget" overlay, and the opencode side has to be
    // asserted to render neither. `estimate` is what `weeklyBudgetFor` needs;
    // `pace` stays null so the fallback burn line is the only other thing the
    // chart could draw.
    const noSnapshot = API["/api/limits"];
    API["/api/limits"] = {
      ...(noSnapshot as Record<string, unknown>),
      snapshot: {
        host: "mini",
        capturedAt: NOW,
        ageSeconds: 30,
        stale: false,
        modelId: "claude-opus-5",
        modelDisplay: "Opus 5",
        fiveHour: null,
        sevenDay: {
          usedPercentage: 40,
          usedPercentageFine: null,
          resetsAt: Math.round(Date.parse(NOW) / 1000) + 86_400,
          resetsInSeconds: 86_400,
          windowStartSec: Math.round(Date.parse(NOW) / 1000) - 6 * 86_400,
          estimate: {
            costBudgetUSD: 100,
            costRemainingUSD: 60,
            tokenBudget: 1_000_000,
            tokenRemaining: 600_000,
          },
          // ONLY `allowanceUSDPerHour` matters here, and it is the OTHER half of
          // the Claude quota the chart can draw: above a 7-day span there is no
          // budget to overlay, so `renderSeriesPanel` falls through to the burn
          // line and puts the weekly allowance on it as a reference. Under
          // opencode that line is a Claude quota drawn across another corpus's
          // columns, so the assertions below pin it absent there and present on
          // the same window under Claude.
          pace: {
            elapsedSeconds: 6 * 86_400,
            elapsedFraction: 6 / 7,
            remainingSeconds: 86_400,
            avgPctPerHour: 0.3,
            allowancePctPerHour: 0.6,
            recentPctPerHour: 0.4,
            basis: "recent",
            projectedEndPercentage: 50,
            averageProjectedEndPercentage: 48,
            exhaustsInSeconds: null,
            status: "ok",
            allowanceUSDPerHour: 0.6,
            recentUSDPerHour: 0.4,
            allowanceTokensPerHour: 6000,
            recentTokensPerHour: 4000,
            projection: null,
          },
        },
      },
    };
    try {
      const app = await mounted();
      // ONE REFRESH TICK, and it is what gets the snapshot above onto the page
      // at all: this block's module state survives between tests, `limits` is
      // already non-null from an earlier mount, and `renderRoute` only calls
      // `loadOverview` when one of the twelve payloads is missing. The 60s tick
      // is the same route the real page takes, and it is what the calibration
      // test one screen down uses for the same reason.
      tickFns.get(60_000)!();
      await settle(() => !!app.querySelector(".limits-panel .limit-card"));
      const bar = document.getElementById("hwindow")!;
      const seg = () => bar.querySelector<HTMLElement>(".seg:last-of-type")!;
      const providerButtons = () => [...seg().querySelectorAll("button")];
      const labels = () => providerButtons().map((b) => b.textContent);
      /** Every limit card's name, in DOM order. */
      const cardLabels = () =>
        [...app.querySelectorAll(".limits-panel .limit-card")].map(
          (c) => c.querySelector(".limit-label")?.textContent,
        );
      /** ...and just the ones the phone strip has open (`data-open`). */
      const openCardLabels = () =>
        [...app.querySelectorAll(".limits-panel .limit-card[data-open]")].map(
          (c) => c.querySelector(".limit-label")?.textContent,
        );
      expect(labels()).toEqual(["Claude Code", "opencode"]);
      // The active segment IS the state, and it is announced as well as styled.
      expect(providerButtons()[0]!.className).toBe("active");
      expect(providerButtons()[0]!.getAttribute("aria-pressed")).toBe("true");
      expect(providerButtons()[1]!.getAttribute("aria-pressed")).toBe("false");

      /**
       * THE PANEL SET AND THE LAYOUT, as a comparable shape: the layout's rows in
       * order, and inside each row the panels it holds, named by their heading.
       *
       * BY HEADING AND NOT BY DOM: a panel's INSIDES are exactly what the switch
       * is allowed to change (that is what "re-points the data" means), so a
       * comparison that descended into them could only ever fail. What must not
       * move is which panels exist and which row each sits in. The splitter's own
       * handle is dropped for the same reason `is-split` is below — it is the live
       * panel's removal showing through, not a second change.
       */
      const shape = () =>
        [...app.querySelectorAll<HTMLElement>(".layout > *")].map((row) => [
          row.className.replace(" is-split", ""),
          // A row that IS a panel (the limits block and the concurrency chart sit
          // full width, straight in the layout) is a leaf: descending into it
          // would compare the very insides the switch is allowed to re-point.
          row.classList.contains("panel")
            ? [row.querySelector("h2")?.textContent ?? row.className]
            : [...row.children]
                .filter((c) => !c.classList.contains("split-handle"))
                .map((c) => c.querySelector("h2")?.textContent ?? c.className),
        ]);
      const claudeShape = shape();
      // Baseline: the live panel is up, and it is inside the top row.
      expect(app.querySelector(".live-panel")).not.toBeNull();
      // ...and the FIRST paint's own default open card, which is the other end
      // of the round-trip assertion at the bottom of this test.
      expect(openCardLabels()).toEqual(["Weekly · all models"]);
      expect(JSON.stringify(claudeShape)).toContain("Live sessions");

      fetched.length = 0;
      click(providerButtons()[1]!);
      await settle(() => app.querySelector(".live-panel") === null);

      // (1) EVERY provider-parameterised endpoint carried the new provider…
      for (const path of [
        "/api/summary",
        "/api/projects",
        "/api/models",
        "/api/agents",
        "/api/tags",
        "/api/recent",
        "/api/recent-series",
        "/api/delegation",
        "/api/concurrency",
      ]) {
        const asked = fetched.filter((u) => u.startsWith(path + "?"));
        expect(asked.length).toBeGreaterThan(0);
        // `/api/recent-series` is asked for TWICE — once for the overview chart
        // (which follows the switch) and once for the weekly gauge's own curve
        // (which never does). Both are checked, by name, below.
        if (path !== "/api/recent-series") {
          for (const u of asked) expect(u).toContain("provider=opencode");
        }
      }
      // …and the two that must NOT: `/api/limits` is Claude-only unconditionally,
      // and the weekly gauge's burn-up series is PINNED to Claude because it is
      // the projection's measured input.
      for (const u of fetched.filter((x) => x.startsWith("/api/limits"))) {
        expect(u).not.toContain("provider=");
      }
      expect(fetched).toContain(
        "/api/recent-series?window=weekly&bucket=60&provider=claude",
      );
      expect(
        fetched.some(
          (u) => u.startsWith("/api/recent-series?window=") && u.includes("provider=opencode"),
        ),
      ).toBe(true);

      // (2) THE LIVE PANEL IS ABSENT, not empty. The registry behind `/api/live`
      // is provider-blind, so left in place it would show CLAUDE sessions under an
      // opencode heading.
      expect(app.querySelector(".live-panel")).toBeNull();

      // (3) THE THREE LIMIT CARDS READ `n/a`, keeping their slots and their names.
      const cards = [...app.querySelectorAll(".limits-panel .limit-card")];
      expect(cards.map((c) => c.querySelector(".limit-label")?.textContent)).toEqual([
        "5-hour session",
        "Fable 5 weekly",
        "Weekly · all models",
      ]);
      for (const c of cards) expect(c.querySelector(".limit-pct")?.textContent).toBe("n/a");
      // ...AND THE CALIBRATION HISTORY GETS THE SAME TREATMENT: the panel keeps
      // its slot (the shape comparison below would catch its removal) and its
      // body empties. It is a fit of CLAUDE's Fable weekly cap, so a table of
      // rows here would be Claude dollars under a heading pointed elsewhere.
      const hist = [...app.querySelectorAll<HTMLElement>(".layout > details.panel")].find(
        (d) => d.querySelector("h2")?.textContent === "Fable weekly calibration history",
      )!;
      expect(hist).toBeDefined();
      expect(hist.querySelector("table")).toBeNull();
      expect(hist.querySelector("summary .muted")?.textContent).toBe("n/a");

      // ...AND NOTHING ELSE MOVED: the same rows, holding the same panels, with
      // "Live sessions" the ONE removal — a shape the layout already takes on a
      // machine where every session has gone stale.
      const openShape = shape();
      expect(openShape).toEqual(
        claudeShape.map(([cls, panels]) => [
          cls,
          (panels as string[]).filter((h) => h !== "Live sessions"),
        ]),
      );

      // ACCEPTANCE ITEM 9, the caption. "Since reset" is one BUTTON label under
      // both providers (three phone-width measurements in styles.ts are taken
      // against that exact string), so the reset it means is named in the chart's
      // note instead — and under opencode that is the 1st of the month.
      click([...bar.querySelectorAll("button")].find((b) => b.textContent === "Since reset")!);
      await settle(() => (app.querySelector(".series-note")?.textContent ?? "").includes("Since"));
      const note = app.querySelector(".series-note")!.textContent ?? "";
      expect(note).toContain("Since the 1st of the month");
      // ...AND NO CLAUDE QUOTA IS DRAWN OVER THESE COLUMNS. `/api/limits` is
      // fetched under both providers (it feeds the `n/a` panel), so without the
      // gate in `renderSeriesPanel` the snapshot above puts Claude's weekly
      // BUDGET on this chart: the cumulative "share of the weekly budget"
      // overlay, its dotted even-burn companion, and the hover readout's
      // denominator — over a month of opencode spend. The note names whichever
      // line was drawn, so it is where the leak is visible.
      expect(note).not.toContain("weekly");
      expect(note).toContain("burn");
      expect(app.querySelector(".series-cum")).toBeNull();
      expect(app.querySelector(".series-even")).toBeNull();
      // The heading form stays short, and still says which reset. TWO SPELLINGS
      // OF IT, because they come from two functions: `overviewScopeLabel` heads
      // the Model split panel, and `seriesWindowLabel` names the window in an
      // empty state — the concurrency panel has no buckets in this fixture, so it
      // is the one that renders. A mutation sweep found the second unpinned when
      // only the first was asserted.
      expect(app.textContent).toContain("Since the monthly reset");
      expect(app.querySelector(".panel-concurrency, .layout")!.textContent).toContain(
        "No activity in this window (since the monthly reset)",
      );

      // BACK, because a one-way switch is not a switch. The live panel returns and
      // the limits panel goes back to its measured branch.
      click(providerButtons()[0]!);
      await settle(() => app.querySelector(".live-panel") !== null);
      expect(app.querySelector(".live-panel")).not.toBeNull();
      // THE MEASURED BRANCH, WITH ITS DEFAULT OPEN CARD — and this is the half
      // the round trip could not see while the fixture carried no snapshot,
      // because "no cards" was the shape on BOTH sides of the flip.
      //
      // `renderLimits` carries the phone strip's open set across a rebuild by
      // reading it off the panel on screen (`carriedOpenCards`), and the
      // `n/a` panel is the panel on screen at this moment. Three placeholder
      // cards with no `data-open` answered an EMPTY-BUT-TRUTHY set, which took
      // the carry branch and skipped the weekly-open default: on a phone, one
      // flip out and back collapsed every card for the life of the tab.
      expect(openCardLabels()).toEqual(["Weekly · all models"]);
      // ...and they are the MEASURED cards, whose middle slot names the window
      // it actually found ("this week") where the placeholder names the slot
      // ("weekly") — which is a second reason the open set cannot simply be
      // carried across the flip: the two branches do not agree on that card's
      // identity, and `carriedOpenCards` keys on the label.
      expect(cardLabels()).toEqual([
        "5-hour session",
        "Fable 5 this week",
        "Weekly · all models",
      ]);
      expect(
        app.querySelector(".limits-panel .limit-card:last-child .limit-pct")?.textContent,
      ).toContain("40");
      expect(app.querySelector(".series-note")!.textContent).toContain(
        "Since the weekly limit reset",
      );
      // Put the window back for whatever runs next in this file.
      click([...bar.querySelectorAll("button")].find((b) => b.textContent === "7d")!);
      await settle(() => false);
    } finally {
      API["/api/limits"] = noSnapshot;
    }
  });

  test("a host with no opencode rows is not offered the switch, and a stored pref for it falls back", async () => {
    // THE MINI, PERMANENTLY. opencode lives on macpro by ruling and nothing
    // rsyncs a non-Claude row, so on the dashboard host the switch was one click
    // to an all-zero page that survived a reload with nothing on it saying why.
    // `/api/summary` now reports which corpora the database actually holds — a
    // fact about the machine, identical on both arms — and the control is drawn
    // only where there is something to switch to.
    const app = await mounted();
    const bar = document.getElementById("hwindow")!;
    // See the rotation test below on why this drives the real viewport rather
    // than dispatching a synthetic event.
    const setViewport = (width: number): void =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- happy-dom's own control surface
      (window as unknown as { happyDOM: { setViewport: (v: { width: number }) => void } })
        .happyDOM.setViewport({ width });
    const segs = () => [...bar.querySelectorAll<HTMLElement>(".seg")];
    const providerLabels = () =>
      segs()
        .flatMap((sg) => [...sg.querySelectorAll("button")].map((b) => b.textContent))
        .filter((t) => t === "Claude Code" || t === "opencode");
    // The fixture carries no `providersPresent` at all, which is the
    // older-server case: the control is drawn, because hiding it on a host that
    // does have two corpora is the worse mistake.
    expect(providerLabels()).toEqual(["Claude Code", "opencode"]);

    const prev = API["/api/summary"];
    try {
      API["/api/summary"] = {
        ...(prev as Record<string, unknown>),
        providersPresent: ["claude"],
      };
      tickFns.get(60_000)!();
      await settle(() => providerLabels().length === 0);
      expect(providerLabels()).toEqual([]);
      // ...and the window scale and metric toggle are untouched: this removes a
      // control, it does not rebuild the bar.
      expect(segs().length).toBe(2);
      expect(
        [...segs()[1]!.querySelectorAll("button")].map((b) => b.textContent),
      ).toEqual(["Cost", "Tokens"]);

      // THE PHONE SHEET TOO, which is the other place the switch is reachable —
      // and it is gated on the same `windowBarMount` flag, so a fix in one and
      // not the other leaves the control alive on the device it is hardest to
      // explain a zero page on.
      setViewport(393);
      await settle(() => bar.querySelector(".window-chip") !== null);
      click(bar.querySelector<HTMLElement>(".window-chip")!);
      const sheet = document.querySelector(".wpick")!;
      expect(sheet.querySelector(".wpick-provider")).toBeNull();
      expect(sheet.textContent).not.toContain("Data");
      click(document.querySelector<HTMLElement>(".wpick-scrim")!);
      setViewport(1400);
      await settle(() => bar.querySelector(".window-chip") === null);

      // ...AND A STORED PREFERENCE FOR THE ABSENT CORPUS FALLS BACK. Reached
      // here the way it is reached in life — the rows go away while the page is
      // pointed at them — since this block's `localStorage` throws by design and
      // no pref can be seeded. `providersPresent` arrives WITH the batch that
      // was already issued under the stale provider, so the fallback can only
      // happen after it lands.
      API["/api/summary"] = {
        ...(prev as Record<string, unknown>),
        providersPresent: ["claude", "opencode"],
      };
      tickFns.get(60_000)!();
      await settle(() => providerLabels().length === 2);
      click([...segs()[2]!.querySelectorAll("button")][1]!);
      await settle(() => app.querySelector(".live-panel") === null);
      expect(app.querySelector(".live-panel")).toBeNull(); // opencode is live

      fetched.length = 0;
      API["/api/summary"] = {
        ...(prev as Record<string, unknown>),
        providersPresent: ["claude"],
      };
      tickFns.get(60_000)!();
      await settle(() => app.querySelector(".live-panel") !== null);
      // Back on Claude — the panels, the requests, and the control that is now
      // gone because there is nothing left to switch to.
      expect(app.querySelector(".live-panel")).not.toBeNull();
      expect(providerLabels()).toEqual([]);
      expect(fetched.some((u) => u.startsWith("/api/projects?provider=claude"))).toBe(true);
    } finally {
      API["/api/summary"] = prev;
      tickFns.get(60_000)!();
      await settle(() => false);
      await openOverviewAndClaude(app);
    }
  });

  test("a repaint mid-flip never draws one provider's numbers under the other's chrome", async () => {
    // `setOverviewProvider` assigns `overviewProvider` and persists it BEFORE
    // awaiting the batch, and every panel renders off module state — so any
    // synchronous repaint in that window (a Cost/Tokens click, an expand toggle,
    // a hashchange, the 60s tick) drew the OLD corpus's numbers under the NEW
    // corpus's chrome. `setOverviewWindow` nulls what it is about to replace for
    // exactly this reason; this setter did not, and a FAILED batch left the page
    // mixed indefinitely, since `renderRoute`'s `!summary || ...` guard sees a
    // non-null payload and never refetches.
    //
    // Driven with the batch held open: the switch is clicked, `/api/summary`
    // hangs, and Tokens is clicked underneath it.
    const app = await mounted();
    const realFetch = globalThis.fetch;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    // A DIFFERENT TOTAL PER PROVIDER, which is what makes "whose numbers are on
    // screen" a question the DOM can answer. Query-keyed on the opencode side
    // only, so every other test in this block keeps the fixture it had.
    API["/api/summary?provider=opencode"] = {
      ...(API["/api/summary"] as Record<string, unknown>),
      allTime: { ...some, costUSD: 99.99 },
    };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/api/summary?provider=opencode")) await held;
      return realFetch(input, init);
    }) as typeof globalThis.fetch;
    /**
     * The header's "All time" figure — the ONE number on this page that is only
     * ever the summary's. `$1.50` also appears in the projects table (a fixture
     * the switch does not re-point here), so a whole-document text search would
     * be answering about the wrong panel.
     */
    const headerAllTime = () =>
      [...document.querySelectorAll(".hstat")]
        .find((h) => h.querySelector(".label")?.textContent === "All time")
        ?.querySelector(".val")?.textContent ?? null;
    try {
      // Claude's page, whole: its total on screen and its live panel up.
      expect(headerAllTime()).toBe("$1.50");
      expect(app.querySelector(".live-panel")).not.toBeNull();

      const bar = document.getElementById("hwindow")!;
      const seg = bar.querySelector<HTMLElement>(".seg:last-of-type")!;
      click([...seg.querySelectorAll("button")][1]!); // → opencode, now in flight
      // ...and a repaint underneath it, from a control that does not refetch.
      click([...bar.querySelectorAll("button")].find((b) => b.textContent === "Tokens")!);
      await settle(() => false);

      // THE INVARIANT: whatever is on screen is ONE provider's. The chrome that
      // moves with the switch is the live panel (suppressed under opencode) and
      // the limits cards (`n/a`); the numbers are the header totals. Claude's
      // $1.50 may only appear beside Claude's chrome.
      const opencodeChrome = app.querySelector(".live-panel") === null;
      const claudeNumbers = headerAllTime() === "$1.50";
      expect([opencodeChrome, claudeNumbers]).not.toEqual([true, true]);

      // ...and when the batch finally lands, the page is opencode's, whole.
      release();
      await settle(() => headerAllTime() === "$99.99");
      expect(app.querySelector(".live-panel")).toBeNull();
      expect(headerAllTime()).toBe("$99.99");
    } finally {
      release();
      globalThis.fetch = realFetch;
      delete API["/api/summary?provider=opencode"];
      click(
        [...document.getElementById("hwindow")!.querySelectorAll("button")].find(
          (b) => b.textContent === "Cost",
        )!,
      );
      await openOverviewAndClaude(app);
    }
  });

  test("a flip whose batch FAILS leaves a usable page, and a switch that still switches", async () => {
    // The other half of the bargain the test above pins. Nulling the held
    // payloads before the batch is what keeps a mid-flip repaint honest, but on
    // a FAILED batch it also armed `renderRoute`'s `!summary || …` guard, which
    // called `loadOverview` again, which threw again — into `renderRoute`'s own
    // catch, which clears the window bar and replaces the whole page with a
    // one-line error. That is the dashboard gone, the switch with it, for as
    // long as the failure lasts (the 60s poll is the next thing that could
    // rebuild it) — and it is strictly worse than what the flip replaced: the
    // window setter beside it has always kept the page and put the failure in
    // the chart panel.
    //
    // So a failed flip is NOT a flip: the provider, the preference and the
    // twelve payloads all go back, and the error is drawn inline.
    const app = await mounted();
    const realFetch = globalThis.fetch;
    // Every opencode-scoped request, not just one: a batch that fails fails at
    // the network, and `Promise.all` rejecting is the same either way.
    let failing = true;
    API["/api/summary?provider=opencode"] = {
      ...(API["/api/summary"] as Record<string, unknown>),
      allTime: { ...some, costUSD: 99.99 },
    };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (failing && String(input).includes("provider=opencode")) {
        throw new Error("network is down");
      }
      return realFetch(input, init);
    }) as typeof globalThis.fetch;
    /** The header's "All time" figure — see the test above on why this one. */
    const headerAllTime = () =>
      [...document.querySelectorAll(".hstat")]
        .find((h) => h.querySelector(".label")?.textContent === "All time")
        ?.querySelector(".val")?.textContent ?? null;
    const bar = document.getElementById("hwindow")!;
    const providerButtons = () => [
      ...bar.querySelectorAll<HTMLElement>(".seg:last-of-type button"),
    ];
    try {
      expect(headerAllTime()).toBe("$1.50");
      click(providerButtons()[1]!); // → opencode, which cannot load
      await settle(() => app.querySelector(".warn") !== null);

      // THE PAGE IS STILL A PAGE: the layout, the header totals and the live
      // panel, not a bare error box.
      expect(app.querySelector(".layout")).not.toBeNull();
      expect(headerAllTime()).toBe("$1.50");
      expect(app.querySelector(".live-panel")).not.toBeNull();
      // ...the failure is said INSIDE a panel, which is what the window setter
      // has always done...
      expect(app.querySelector(".panel .warn")?.textContent).toContain("network is down");
      // ...and the control is still there, still operable, and back on the
      // provider whose numbers are on screen — a switch stuck on a corpus the
      // page is not showing is the same lie the nulling exists to prevent.
      expect(providerButtons().map((b) => b.textContent)).toEqual([
        "Claude Code",
        "opencode",
      ]);
      expect(providerButtons()[0]!.className).toBe("active");
      expect(providerButtons()[0]!.getAttribute("aria-pressed")).toBe("true");

      failing = false;
      click(providerButtons()[1]!);
      await settle(() => headerAllTime() === "$99.99");
      expect(headerAllTime()).toBe("$99.99");
      expect(app.querySelector(".live-panel")).toBeNull(); // opencode's chrome
      expect(app.querySelector(".panel .warn")).toBeNull(); // and the error is gone
    } finally {
      failing = false;
      globalThis.fetch = realFetch;
      delete API["/api/summary?provider=opencode"];
      await openOverviewAndClaude(app);
    }
  });

  test("a stale provider preference falls back on a PROJECT page too, not only on the overview", async () => {
    // The fallback fix round 1 added lives inside `loadOverview`, and
    // `renderRoute` returns on the `#/project/…` branch well before it — so the
    // page this is worst on was the one route it did not reach. A stored
    // `opencode` on a host with no opencode rows, plus a deep link or a reload
    // on a project page, gave an all-zero page with no control anywhere on it to
    // undo the preference (the switch is drawn in the overview's header only).
    // That is the exact state the fallback exists to make unreachable, so the
    // project route asks the same question before it fetches anything.
    const app = await mounted();
    const bar = document.getElementById("hwindow")!;
    const providerButtons = () => [
      ...bar.querySelectorAll<HTMLElement>(".seg:last-of-type button"),
    ];
    // Both corpora present, so the flip below is legitimate when it happens…
    API["/api/summary?provider=opencode"] = {
      ...(API["/api/summary"] as Record<string, unknown>),
      providersPresent: ["claude", "opencode"],
    };
    try {
      click(providerButtons()[1]!);
      await settle(() => app.querySelector(".live-panel") === null);
      expect(providerButtons()[1]!.className).toBe("active");

      // …and then the rows go away — the same way the overview's own test
      // reaches this state, since `localStorage` throws in this block and no
      // preference can be seeded directly. What is left is a live `opencode`
      // preference that the next summary will refute.
      API["/api/summary?provider=opencode"] = {
        ...(API["/api/summary"] as Record<string, unknown>),
        providersPresent: ["claude"],
      };
      fetched.length = 0;
      location.hash = "#/project/" + encodeURIComponent(PROJECT);
      window.dispatchEvent(new Event("hashchange"));
      await settle(() => app.textContent!.includes("All projects"));

      // THE QUESTION IS ASKED FIRST — one summary, under the preference being
      // checked, which is the only request that may carry `opencode` here…
      expect(fetched.filter((u) => u.startsWith("/api/summary?provider=opencode"))).toHaveLength(1);
      // …and THE PAGE'S OWN FETCHES CARRY CLAUDE: the session list, its title
      // upgrade, and the project list behind the tab badge.
      const scoped = fetched.filter(
        (u) => u.includes("provider=") && !u.startsWith("/api/summary?"),
      );
      expect(scoped.some((u) => u.startsWith("/api/sessions?"))).toBe(true);
      for (const u of scoped) expect(u).toContain("provider=claude");

      // ...and the preference really moved, not just this one page's query:
      // back on the overview the switch is on Claude without anyone clicking it,
      // over a page that was REFETCHED — the twelve payloads the refuted corpus
      // left behind go with it, or the overview would paint opencode's numbers
      // under Claude's switch (and `renderDetail` would have reused its project
      // list for the tab badge).
      fetched.length = 0;
      location.hash = "";
      window.dispatchEvent(new Event("hashchange"));
      await settle(() => document.querySelector(".layout") !== null);
      expect(providerButtons()[0]!.className).toBe("active");
      expect(fetched.some((u) => u.startsWith("/api/projects?provider=claude"))).toBe(true);
    } finally {
      delete API["/api/summary?provider=opencode"];
      await openOverviewAndClaude(app);
    }
  });

  test("a project-route probe that lands after a newer route changes nothing", async () => {
    // `renderRoute`'s `if (token !== routeReq) return` sits AFTER the awaited
    // `reconcileProviderPref`, so it could only discard a PAGE — never a
    // mutation that had already happened. Interleave a slow probe with a
    // navigation and the fallback fired on behalf of a route nobody was on:
    // the overview repainted under `opencode`, the superseded probe then
    // resolved against a claude-only `providersPresent` and moved
    // `overviewProvider` and the stored preference to `claude` underneath it,
    // and dropped the twelve payloads on the way out. Nothing repainted, so the
    // switch still read `opencode` — and clicking `Claude Code` hit
    // `setOverviewProvider`'s `p === overviewProvider` and returned. The switch
    // was DEAD until a reload, and the reload silently changed corpus.
    //
    // So the staleness check lives INSIDE `reconcileProviderPref`, ahead of
    // every mutation: one call site cannot be the place it is spelled, because
    // the window between the await and the caller's guard is exactly where the
    // damage happens.
    const app = await mounted();
    const bar = document.getElementById("hwindow")!;
    const providerButtons = () => [
      ...bar.querySelectorAll<HTMLElement>(".seg:last-of-type button"),
    ];
    /** The header's "All time" figure — see the mid-flip test on why this one. */
    const headerAllTime = () =>
      [...document.querySelectorAll(".hstat")]
        .find((h) => h.querySelector(".label")?.textContent === "All time")
        ?.querySelector(".val")?.textContent ?? null;
    const opencodeSummary = (present: string[]): Record<string, unknown> => ({
      ...(API["/api/summary"] as Record<string, unknown>),
      allTime: { ...some, costUSD: 99.99 },
      providersPresent: present,
    });
    API["/api/summary?provider=opencode"] = opencodeSummary(["claude", "opencode"]);
    const realFetch = globalThis.fetch;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    try {
      // Both corpora present, so this flip is legitimate and the page it paints
      // is opencode's whole: its own total, and no live panel.
      click(providerButtons()[1]!);
      await settle(() => headerAllTime() === "$99.99");
      expect(app.querySelector(".live-panel")).toBeNull();

      // EXACTLY ONE request held — the project route's probe. Anything the
      // overview needs afterwards has to be let through, or there is no newer
      // route for the probe to be superseded BY.
      let probeIssued = false;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!probeIssued && String(input).includes("/api/summary?provider=opencode")) {
          probeIssued = true;
          await gate;
        }
        return realFetch(input, init);
      }) as typeof globalThis.fetch;

      location.hash = "#/project/" + encodeURIComponent(PROJECT);
      window.dispatchEvent(new Event("hashchange"));
      // The detail branch empties the header stats before it awaits the probe,
      // which is what makes "this route got as far as the probe" observable.
      await settle(() => probeIssued && headerAllTime() === null);
      expect(probeIssued).toBe(true);
      expect(headerAllTime()).toBeNull();

      // ...and the reader goes back to the overview before the probe answers.
      // DRAINED to quiescence before the release, and this is not belt-and-braces:
      // happy-dom dispatches its OWN `hashchange` for each assignment above on a
      // later task, so without the drain two more overview renders arrive after
      // the release and repaint whatever the probe did to module state — which
      // would let this test pass on the strength of a repaint rather than on the
      // guard. Quiet here means the next paint can only be one this test asks for.
      location.hash = "";
      window.dispatchEvent(new Event("hashchange"));
      await settle(() => false);
      expect(headerAllTime()).toBe("$99.99"); // opencode's page, repainted
      expect(providerButtons()[1]!.className).toBe("active");

      // What the stale probe is about to report: opencode is gone. Set now
      // because the stub builds its body when it finally runs, at release.
      API["/api/summary?provider=opencode"] = opencodeSummary(["claude"]);
      release();
      await settle(() => false);

      // NOTHING MOVED. The page is still opencode's and so is the switch — the
      // probe belonged to a route that no longer owns anything.
      //
      // These three are PRECONDITIONS, not the pin: they hold under the unfixed
      // code too, because the silent write repaints nothing. They are here to
      // stop the click below passing vacuously — on a page that had already gone
      // back to Claude, `.live-panel` would be up before anyone clicked.
      expect(headerAllTime()).toBe("$99.99");
      expect(app.querySelector(".live-panel")).toBeNull();
      expect(providerButtons()[1]!.className).toBe("active");
      // ...and the switch still SWITCHES, which is the half a silent write to
      // `overviewProvider` takes away: `setOverviewProvider` returns early when
      // the click names the provider module state already claims.
      click(providerButtons()[0]!);
      await settle(() => app.querySelector(".live-panel") !== null);
      expect(app.querySelector(".live-panel")).not.toBeNull();
      expect(headerAllTime()).toBe("$1.50");
      expect(providerButtons()[0]!.className).toBe("active");
    } finally {
      release();
      globalThis.fetch = realFetch;
      delete API["/api/summary?provider=opencode"];
      await openOverviewAndClaude(app);
    }
  });

  test("the project page's title upgrade carries the provider, and is memoized by it", async () => {
    // `/api/session-titles` upgrades the rows `/api/sessions` just listed, and
    // both are now scoped — so the fetch has to carry the active provider, and
    // the memo that fires it at most once per project has to be keyed by the
    // provider too. Keyed by the project alone it said "already fetched" about
    // the OTHER corpus's list: flip the switch, reopen the same project, and the
    // upgrade never runs again for the life of the tab.
    const app = await mounted();
    const prevSessions = API["/api/sessions"];
    API["/api/sessions"] = {
      sessions: [
        {
          ...zeros,
          sessionId: SESSION,
          project: PROJECT,
          lastActivity: NOW,
          firstActivity: NOW,
          hosts: ["mini"],
          title: "short",
        },
      ],
    };
    API["/api/session-titles"] = { project: PROJECT, titles: {} };
    const titleCalls = () => fetched.filter((u) => u.startsWith("/api/session-titles"));
    try {
      const openProject = async () => {
        location.hash = "#/project/" + encodeURIComponent(PROJECT);
        window.dispatchEvent(new Event("hashchange"));
        await settle(() => app.textContent!.includes("All projects"));
      };
      const openOverview = async () => {
        location.hash = "";
        window.dispatchEvent(new Event("hashchange"));
        await settle(() => document.querySelector(".layout") !== null);
      };

      fetched.length = 0;
      await openProject();
      await settle(() => titleCalls().length > 0);
      expect(titleCalls()).toHaveLength(1);
      expect(titleCalls()[0]).toContain("provider=claude");

      // The memo still holds WITHIN a provider: leaving and coming back does not
      // pay for the head scan again.
      await openOverview();
      await openProject();
      await settle(() => false);
      expect(titleCalls()).toHaveLength(1);

      // ...and it does NOT hold across the switch.
      await openOverview();
      const bar = document.getElementById("hwindow")!;
      const seg = bar.querySelector<HTMLElement>(".seg:last-of-type")!;
      click([...seg.querySelectorAll("button")][1]!);
      await settle(() => app.querySelector(".live-panel") === null);
      await openProject();
      await settle(() => titleCalls().length > 1);
      expect(titleCalls()).toHaveLength(2);
      expect(titleCalls()[1]).toContain("provider=opencode");
    } finally {
      API["/api/sessions"] = prevSessions;
      delete API["/api/session-titles"];
      // Back to Claude and to the overview for whatever runs next in this file.
      await openOverviewAndClaude(app);
    }
  });

  test("at phone width the window scale is a chip and a picker (the campaign's PR 5)", async () => {
    // ELEVEN STOPS IS A MENU, NOT A TOOLBAR at 393px — the scale measured 475px
    // of content in a 367px box, so seven of its options were reachable only by
    // a blind sideways swipe. This is that repair, driven end to end: the same
    // `matchMedia` question `renderLivePanel` asks, so the viewport is what
    // decides it, exactly as on the device.
    const app = await mounted();
    const setViewport = (width: number): void =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- happy-dom's own control surface
      (window as unknown as { happyDOM: { setViewport: (v: { width: number }) => void } })
        .happyDOM.setViewport({ width });
    const bar = document.getElementById("hwindow")!;
    try {
      // THE DESKTOP ARM FIRST, on the same mounted page: eleven buttons in a
      // segment, the active one named. A phone arm that silently ran wide would
      // pass everything below it and this is what makes that impossible.
      // 11 stops + Cost/Tokens + the two-segment provider switch.
      expect(bar.querySelectorAll(".seg button").length).toBe(15);
      expect(bar.querySelector(".window-chip")).toBeNull();

      // The crossing itself repaints the bar — the listener `mount()` installs,
      // which until PR 5 only repainted the live panel. Without it a reader who
      // rotates keeps a control the width has outgrown.
      setViewport(393);
      const chip = bar.querySelector<HTMLElement>(".window-chip")!;
      expect(chip).not.toBeNull();
      expect(chip.tagName).toBe("BUTTON"); // Enter/Space for free, Space on keyup
      expect(chip.textContent).toContain("7d"); // the stored default, named
      expect(bar.querySelector(".seg")).toBeNull(); // …and the scale is gone
      // The money stays: it is what a glance is for.
      expect(bar.querySelector(".window-bar-total")).not.toBeNull();

      // …and the sheet it opens carries the whole scale plus the metric toggle.
      click(chip);
      const sheet = document.querySelector<HTMLElement>(".wpick")!;
      expect(sheet).not.toBeNull();
      expect(chip.getAttribute("aria-expanded")).toBe("true");
      // THE DIALOG'S OWN NAME, which is the only thing a screen reader hears
      // when it opens. It is no longer a window picker — the sheet carries the
      // window stops, "Show" (Cost/Tokens) and "Data" (the provider switch) —
      // and "Activity window" announced two of those three as something they
      // are not. The section that IS the activity window keeps that heading in
      // its own row.
      expect(sheet.getAttribute("aria-label")).toBe("View options");
      expect(sheet.querySelectorAll(".wpick-list button").length).toBe(11);
      // Four sheet segments now: Cost/Tokens plus the two-segment provider
      // switch, which reuses ".wpick-metric"'s sizing and adds
      // ".wpick-provider" to stay distinguishable.
      expect(sheet.querySelectorAll(".wpick-metric button").length).toBe(4);
      expect(
        [...sheet.querySelectorAll(".wpick-provider button")].map((b) => b.textContent),
      ).toEqual(["Claude Code", "opencode"]);
      // `button.active` MEANS ONE THING ON THIS PAGE — the desktop scale, the
      // tab strip and this sheet all say "on" that way, which is also what the
      // pin at the top of this block reads.
      expect(sheet.querySelector<HTMLElement>(".wpick-list button.active")!.textContent).toBe(
        "Last 7 days",
      );

      // A pick drives the SAME path the desktop buttons drive, and takes the
      // sheet down on the click rather than when the four fetches land.
      const before = apiCalls;
      click(
        [...sheet.querySelectorAll<HTMLElement>(".wpick-list button")].find(
          (b) => b.textContent === "Last 24 hours",
        )!,
      );
      expect(document.querySelector(".wpick")).toBeNull();
      await settle(() => apiCalls >= before + 4);
      expect(apiCalls).toBeGreaterThanOrEqual(before + 4);
      await settle(() => bar.querySelector(".window-chip")?.textContent?.includes("24h") === true);
      expect(bar.querySelector(".window-chip")!.textContent).toContain("24h");

      // Escape closes it, and STOPS — the window-level Escape collapses an
      // expanded panel, which a reader dismissing a sheet has not asked for.
      click(bar.querySelector<HTMLElement>(".window-chip")!);
      expect(document.querySelector(".wpick")).not.toBeNull();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(document.querySelector(".wpick")).toBeNull();
      expect(document.querySelector(".wpick-scrim")).toBeNull();

      // Back to the desktop: the scale returns, and the picker cannot be left
      // hanging over a page whose chip no longer exists.
      setViewport(1024);
      expect(bar.querySelectorAll(".seg button").length).toBe(15);
      expect(document.querySelector(".wpick")).toBeNull();
      expect(app.querySelector(".layout")).not.toBeNull(); // the page is still the page
    } finally {
      setViewport(1024);
      // The window this test moved is persisted, and every later test in this
      // block mounts the same module: put it back.
      const seg = bar.querySelector<HTMLElement>(".seg");
      const back = [...(seg?.querySelectorAll<HTMLElement>("button") ?? [])].find(
        (b) => b.textContent === "7d",
      );
      if (back) click(back);
      await settle(
        () => document.querySelector("#hwindow .seg button.active")?.textContent === "7d",
      );
    }
  });

  // ---------------------------------------------------------- the fix round --
  // Four defects the PR's own acceptance pass could not see, because each of
  // them needs a SECOND event after the gesture: a poll, a rebuild, a Tab.

  test("a detail route keeps the header subtitle a phone needs — the HOST", async () => {
    // `.htitle { display: none }` at <= 560px hid `#sub` with the app's name, and
    // `#sub` is not one caption: on a session page it is `<project> · <hosts>`,
    // and `d.hosts` has no second display site anywhere on that page (grepped).
    // mini vs macpro is an invariant this repo is built around, so a phone reader
    // could not tell which machine a session ran on. The sheet's rule is now
    // scoped by a class this writes; here is the class, on all three routes.
    const app = await mounted();
    const sub = document.getElementById("sub")!;
    expect(document.body.classList.contains("route-overview")).toBe(true);

    location.hash = "#/session/" + encodeURIComponent(SESSION);
    window.dispatchEvent(new Event("hashchange"));
    await settle(() => app.querySelector(".back") !== null);
    expect(document.body.classList.contains("route-overview")).toBe(false);
    // The whole point: the payload's host, on screen, at phone width.
    expect(sub.textContent).toContain("mini");

    location.hash = "#/project/" + encodeURIComponent(PROJECT);
    window.dispatchEvent(new Event("hashchange"));
    await settle(() => app.textContent!.includes("All projects"));
    expect(document.body.classList.contains("route-overview")).toBe(false);
    expect(sub.textContent).toBe(PROJECT);

    location.hash = "";
    window.dispatchEvent(new Event("hashchange"));
    await settle(() => document.body.classList.contains("route-overview"));
    expect(document.body.classList.contains("route-overview")).toBe(true);
    // …and the overview is BACK ON SCREEN before this test yields. The class is
    // set at the top of `renderRoute` and the page is painted twelve fetches
    // later, so returning here on the class alone leaves a render in flight that
    // lands inside whichever test runs next — and that render ends in
    // `setWindowBar`, which is exactly what the next test is about.
    await settle(() => document.querySelector(".layout") !== null);
  });

  test("a renamed session's H1 is its name: above a cached ai-title, and not repainted by a late one", async () => {
    const app = await mounted();
    const session = API["/api/session"] as { meta: unknown };
    const extras = API["/api/session-extras"] as { aiTitle: string | null };
    const saved = { meta: session.meta, aiTitle: extras.aiTitle };
    const h1Text = () => app.querySelector("h1.session-headline")?.textContent ?? null;
    const visit = async (id: string) => {
      const asked = fetched.length;
      location.hash = "#/session/" + id;
      window.dispatchEvent(new Event("hashchange"));
      await settle(() =>
        fetched.slice(asked).some((u) => u.startsWith("/api/session-extras?id=" + id)),
      );
      // The extras fetch has been ASKED; let its answer land and repaint.
      for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 5));
    };
    try {
      extras.aiTitle = "Claude's own summary of the session";
      // The control: not renamed, so the late ai-title upgrades the H1.
      session.meta = { title: "the stored prompt title", renamed: false, createdAt: NOW };
      await visit("h1-plain");
      expect(h1Text()).toBe("Claude's own summary of the session");

      session.meta = { title: "build-work-thread-grouping", renamed: true, createdAt: NOW };
      // First visit: no cached extras, so the late answer is the repaint to refuse.
      await visit("h1-renamed");
      expect(h1Text()).toBe("build-work-thread-grouping");
      // Second visit: the ai-title is CACHED at first paint, and still ranks below.
      location.hash = "";
      window.dispatchEvent(new Event("hashchange"));
      await settle(() => document.querySelector(".layout") !== null);
      await visit("h1-renamed");
      expect(h1Text()).toBe("build-work-thread-grouping");
    } finally {
      session.meta = saved.meta;
      extras.aiTitle = saved.aiTitle;
      location.hash = "";
      window.dispatchEvent(new Event("hashchange"));
      await settle(() => document.querySelector(".layout") !== null);
    }
  });

  test("a page that owns its body takes down the header's two overview controls", async () => {
    // `#/plans` and `#/pipeline` render their whole page into `#app`, and the
    // header's window bar and totals scope FOUR all-projects panels that are not
    // on screen there — a control claiming to scope a page it does not reach.
    // Both are also in the `route-overview` condition, which is the class that
    // hides the Home pill: a route missing from it offers "go back to the
    // overview" ON a page that is not the overview. That condition was one
    // route long before this PR, which is exactly how a second one gets missed.
    const app = await mounted();
    const sub = document.getElementById("sub")!;
    const hstats = document.getElementById("hstats")!;
    const hwindow = document.getElementById("hwindow")!;
    expect(document.body.classList.contains("route-overview")).toBe(true);
    expect(hwindow.childElementCount).toBeGreaterThan(0);

    expect(document.body.classList.contains("route-pipeline")).toBe(false);

    location.hash = "#/plans";
    window.dispatchEvent(new Event("hashchange"));
    await settle(() => app.querySelector(".pl-page") !== null);
    expect(app.querySelector(".pl-page")).not.toBeNull();
    expect(document.body.classList.contains("route-overview")).toBe(false);
    expect(sub.textContent).toBe("plan overview");
    expect(hstats.childElementCount).toBe(0);
    expect(hwindow.childElementCount).toBe(0);
    // …AND THE LEDGER'S CLASS IS OFF HERE, which is the half of the phone nav
    // swap this file has to hold. `route-pipeline` drives four rules in the
    // sheet's `<= 560px` block that trade the ledger's self-linking "Pipeline"
    // pill for the plans one; `test/stylesheet.test.ts` guards those four rules,
    // but NOTHING guarded the class they hang off, and deleting the one
    // `classList.toggle` line left the whole feature dead with the suite green.
    // On this route in particular the class being STUCK ON would hide the pill
    // that leads back to the ledger, which is the plans page's only way there.
    expect(document.body.classList.contains("route-pipeline")).toBe(false);

    // The sibling route the condition already covered, asserted with it so the
    // two cannot drift apart.
    location.hash = "#/pipeline";
    window.dispatchEvent(new Event("hashchange"));
    await settle(() => sub.textContent === "shipping pipeline");
    expect(document.body.classList.contains("route-overview")).toBe(false);
    expect(document.body.classList.contains("route-pipeline")).toBe(true);

    // A QUERY ON THE PLANS HASH IS STILL THE PLANS ROUTE. Both sites matched the
    // string exactly, so the first facet or filter mirrored into the hash would
    // have fallen through to the OVERVIEW — with the plans page's teardown never
    // run, i.e. a back/forward that silently changes which page you are on.
    location.hash = "#/plans?status=shipped";
    window.dispatchEvent(new Event("hashchange"));
    await settle(() => app.querySelector(".pl-page") !== null);
    expect(document.body.classList.contains("route-overview")).toBe(false);
    expect(document.body.classList.contains("route-pipeline")).toBe(false);
    expect(sub.textContent).toBe("plan overview");
    expect(hwindow.childElementCount).toBe(0);

    // ...AND THE SAME IS TRUE OF THE PIPELINE HASH, which was fixed on `#/plans`
    // alone: `#/pipeline` was still compared as a whole string at both of its own
    // sites, so the identical defect stayed on the identical route. Its window
    // control is in days, and a day count mirrored into the hash is exactly the
    // first thing that would put a query on it.
    location.hash = "#/pipeline?days=30";
    window.dispatchEvent(new Event("hashchange"));
    await settle(() => sub.textContent === "shipping pipeline");
    expect(document.body.classList.contains("route-overview")).toBe(false);
    // The swap has to survive the query too, and this is the route whose hash is
    // likeliest to carry one: a tidy back to `hash === "#/pipeline"` at the match
    // site would leave the ledger's phone header holding a pill to itself again,
    // on the one view whose window control is a day count.
    expect(document.body.classList.contains("route-pipeline")).toBe(true);
    expect(hstats.childElementCount).toBe(0);
    expect(hwindow.childElementCount).toBe(0);

    location.hash = "";
    window.dispatchEvent(new Event("hashchange"));
    await settle(() => document.body.classList.contains("route-overview"));
    expect(document.body.classList.contains("route-overview")).toBe(true);
    // ...and the overview is back on screen with its bar before this test
    // yields — see the note in the test above about a render left in flight.
    await settle(() => document.querySelector(".layout") !== null);
    await settle(() => hwindow.childElementCount > 0);
    expect(hwindow.childElementCount).toBeGreaterThan(0);
  });

  test("H is the way home from a subpage, and is not a key while the reader types", async () => {
    // WHAT IT REPLACES is a chain of one-step-UP controls: `.back` on a session
    // page goes to its PROJECT, not to the front page, so the overview was two
    // or three Escapes away from a drilled-in agent. The header's home pill is
    // the pointer half and needs no JS (it is an `<a href="#">` in the shell);
    // this key is the half that can be deleted without anything else noticing.
    const app = await mounted();
    location.hash = "#/session/" + encodeURIComponent(SESSION);
    window.dispatchEvent(new Event("hashchange"));
    await settle(() => app.querySelector(".back") !== null);
    const onSession = location.hash;

    // AN `h` TYPED INTO A FIELD IS AN `h` — the whole class of them, not just
    // the palette's query. The project page's session filter is an `input`, and
    // a `contenteditable` is the one a tag check alone would miss; all four arms
    // of the guard are exercised because a tidy can narrow it to one.
    for (const make of [
      () => document.createElement("input"),
      () => document.createElement("textarea"),
      () => document.createElement("select"),
      () => {
        const n = document.createElement("div");
        n.setAttribute("contenteditable", "true");
        // happy-dom derives `isContentEditable` from the attribute; assert it,
        // because a false here would make this arm pass for the wrong reason.
        return n;
      },
    ]) {
      const field = make();
      document.body.append(field);
      if (field.tagName === "DIV") expect(field.isContentEditable).toBe(true);
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "h", bubbles: true }));
      expect(location.hash).toBe(onSession);
      // THE BINDING ONE SCREEN UP IS THE SAME GUARD, and until this line nothing
      // covered it: narrowing `/`'s copy to `tag === "INPUT"` left the whole file
      // green, so a tidy of the pair would have shipped a palette that opens on a
      // `/` typed into a textarea. The two are read and edited together; they are
      // asserted together.
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));
      // CLEAN UP BEFORE ASSERTING, because the failure this catches poisons the
      // file if it is left standing: an open palette keeps a CAPTURE-phase
      // document keydown listener and a scroll lock, and an assertion that
      // throws never reaches a line after it. Measured with the guard narrowed
      // to `INPUT`: every later test in this file went to its 1s settle ceiling
      // and the run stopped looking like a failure and started looking like a
      // hang. Escape is the palette's own door, and a no-op when it is shut.
      const strayPalette = document.querySelector(".sp-palette") !== null;
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(strayPalette).toBe(false);
      field.remove();
    }

    // …and a MODIFIED h belongs to the system or the browser, not to this page:
    // ⌘H hides the window on macOS.
    for (const mod of ["metaKey", "ctrlKey", "altKey"] as const) {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "h", bubbles: true, [mod]: true }));
      expect(location.hash).toBe(onSession);
    }

    // A HELD KEY IS ONE REQUEST. Harmless today (the second write is a no-op),
    // but the sheet's own bare-letter bindings guard `repeat` and this is the
    // same class of key.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "h", bubbles: true, repeat: true }));
    expect(location.hash).toBe(onSession);

    // The key itself. Both cases, because a shifted `H` is the same request.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "H", bubbles: true }));
    expect(location.hash).toBe("");
    // …and the overview is back on screen before this test yields, for the
    // reason the route test above records: a render left in flight lands inside
    // whichever test runs next.
    window.dispatchEvent(new Event("hashchange"));
    await settle(() => document.body.classList.contains("route-overview"));
    await settle(() => document.querySelector(".layout") !== null);
  });

  test("…and H does not navigate out from under an open search palette", async () => {
    // THE PALETTE GUARD IS THE ONLY LOCK ON THIS DOOR, and nothing else in the
    // suite can see it: `paletteKeydown` stops only the keys it handles (Escape,
    // Tab, the arrows, Enter), so an `h` from anywhere in the dialog that is not
    // its text field — the ✕, a result row the Tab cycle reached — arrives at
    // this binding like any other. A reader inside a dialog is not asking to
    // leave the page underneath it.
    const app = await mounted();
    location.hash = "#/session/" + encodeURIComponent(SESSION);
    window.dispatchEvent(new Event("hashchange"));
    await settle(() => app.querySelector(".back") !== null);
    const onSession = location.hash;

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }),
    );
    await settle(() => document.querySelector(".sp-palette") !== null);
    expect(document.querySelector(".sp-palette")).not.toBeNull();

    // `document` for a target, which is exactly the case the typing guard cannot
    // answer: no tag, no `isContentEditable`, and the palette still up.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "h", bubbles: true }));
    expect(location.hash).toBe(onSession);
    expect(document.querySelector(".sp-palette")).not.toBeNull();

    // …and the same key one Escape later is the way home again, which is what
    // makes the guard a guard rather than a deletion.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle(() => document.querySelector(".sp-palette") === null);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "h", bubbles: true }));
    expect(location.hash).toBe("");
    window.dispatchEvent(new Event("hashchange"));
    await settle(() => document.body.classList.contains("route-overview"));
    await settle(() => document.querySelector(".layout") !== null);
  });

  test("a background refresh cannot take the open picker down", async () => {
    // THE 60s TICK ENDS IN `renderRoute`, `renderRoute` ends in `setWindowBar`,
    // and `setWindowBar` is the one place the picker is guaranteed to come down —
    // so before the guard, a reader on a phone reading down the eleven stops
    // watched the sheet vanish on the minute, mid-choice. Same for the
    // visibilitychange handler, which is the moment a reader COMES BACK to a tab
    // they left with the sheet open.
    const setViewport = (width: number): void =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- happy-dom's own control surface
      (window as unknown as { happyDOM: { setViewport: (v: { width: number }) => void } })
        .happyDOM.setViewport({ width });
    await mounted();
    const bar = document.getElementById("hwindow")!;
    try {
      setViewport(393);
      // Drain first: a render still in flight from an earlier test would end in
      // `setWindowBar` and close the sheet for a reason that is not the tick.
      await settle(() => false);
      click(bar.querySelector<HTMLElement>(".window-chip")!);
      expect(document.querySelector(".wpick")).not.toBeNull();

      const tick = tickFns.get(60_000)!;
      expect(typeof tick).toBe("function"); // the callback, not a stub of it
      tick();
      await settle(() => false); // give any refresh it DID start time to land
      expect(document.querySelector(".wpick")).not.toBeNull();
      expect(document.querySelector(".wpick-scrim")).not.toBeNull();

      document.dispatchEvent(new Event("visibilitychange"));
      await settle(() => false);
      expect(document.querySelector(".wpick")).not.toBeNull();
    } finally {
      document.querySelector(".wpick-close")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true }),
      );
      setViewport(1024);
    }
  });

  test("a background refresh gives the reader their focus back", async () => {
    // THE TICK ENDS IN `renderRoute`, AND `renderRoute` REPLACES THE PAGE —
    // `setWindowBar` for the header's controls, `app.replaceChildren` for
    // everything else. Measured over CDP at 393x852 before the fix:
    // `document.activeElement` went from the control the reader had pressed to
    // `<body>` on the minute, so their next press did nothing and the way back
    // was a tab from the top of the page.
    //
    // ON A WINDOW-SCALE BUTTON specifically, because those carry NO class
    // (`windowButton`) — the case a tag+class+position key gets wrong on its own
    // and the reason the restore prefers an unambiguous label match.
    const app = await mounted();
    await settle(() => false); // drain any render still in flight
    const stop = (): HTMLButtonElement =>
      [...document.getElementById("hwindow")!.querySelectorAll("button")].find(
        (b) => b.textContent === "6h",
      )!;
    const before = stop();
    before.focus();
    expect(document.activeElement).toBe(before);

    const calls = apiCalls;
    tickFns.get(60_000)!();
    // Waited out to the REPAINT, not to the first request: `apiCalls` moves the
    // instant the tick's twelve fetches are issued, which is a second before
    // the page they will rebuild is on screen.
    await settle(() => !before.isConnected);
    // THE REFRESH STILL HAPPENED. A "fix" that kept the focus by not rebuilding
    // the page would pass every assertion below and be the wrong repair.
    expect(apiCalls).toBeGreaterThan(calls);
    expect(before.isConnected).toBe(false); // the old bar really was replaced
    expect(app.querySelector(".layout")).not.toBeNull();

    // …on the NEW node, which is the whole point: the reader's next press lands.
    expect(document.activeElement).toBe(stop());
    expect(document.activeElement).not.toBe(document.body);
  });

  test("a live-panel reorder does not hand the keyboard to another session", async () => {
    // THE REGRESSION THIS PAIR OF CALLS ALMOST SHIPPED. `swapLivePanel` already
    // carries focus BY SESSION ID; the generic restore ran after it, and its
    // key (tag+class+label+position) cannot tell two rows apart — every twisty
    // reads `▸`, every attach link `❯_`. The rows re-sort by state on every
    // poll, so ten seconds after a session flips to `waiting` the reader's
    // keyboard was on a DIFFERENT session's control, and Enter opened it.
    //
    // Through the real 10s tick and the real payload, because the misland is a
    // property of the two mechanisms MEETING: either one alone is correct.
    await mounted();
    const realLive = API["/api/live"];
    const rows = (states: LiveSession["state"][]) =>
      live(
        ["aaa", "bbb", "ccc"].map((id, i) =>
          session({
            sessionId: id,
            title: id,
            state: states[i]!,
            agents: [agent({ agentId: `ag-${id}`, state: "running" })],
          }),
        ),
      );
    try {
      API["/api/live"] = rows(["working", "working", "working"]);
      tickFns.get(10_000)!();
      await settle(() => document.querySelectorAll(".live-row[data-session]").length === 3);
      const sessionOf = (n: Element | null) =>
        n?.closest<HTMLElement>("[data-session]")?.dataset.session ?? null;
      const twistyOf = (id: string) =>
        document
          .querySelector<HTMLElement>(`.live-row[data-session="${id}"]`)!
          .querySelector<HTMLElement>("[data-twisty]")!;
      twistyOf("bbb").focus();
      expect(sessionOf(document.activeElement)).toBe("bbb");

      const order = () =>
        [...document.querySelectorAll<HTMLElement>(".live-row[data-session]")].map(
          (r) => r.dataset.session,
        );
      const was = order();
      // bbb needs a human, so it sorts away from where it was.
      API["/api/live"] = rows(["working", "needs-attention", "working"]);
      tickFns.get(10_000)!();
      await settle(() => JSON.stringify(order()) !== JSON.stringify(was));
      // THE PRECONDITION, asserted rather than assumed: with the order
      // unchanged this test cannot fail whatever the code does.
      expect(order()).not.toEqual(was);
      // Whatever the order is now, the keyboard is on the session the reader
      // put it on — or nowhere. It is never on a different one.
      expect(sessionOf(document.activeElement)).toBe("bbb");

      // AND THE CASE THAT DEFEATED THE FIRST TWO ATTEMPTS AT A FIX: the
      // reader's own session LEAVES. Refusing the positional branch did not
      // help here — with bbb gone the last `▸` in the panel is unique, so a
      // label match fired and put the keyboard on another session's twisty,
      // where Enter opens that session. Nowhere is the right answer.
      API["/api/live"] = live(
        ["aaa", "ccc"].map((id) =>
          session({
            sessionId: id,
            title: id,
            state: "working",
            agents: [agent({ agentId: `ag-${id}`, state: "running" })],
          }),
        ),
      );
      tickFns.get(10_000)!();
      await settle(() => document.querySelectorAll(".live-row[data-session]").length === 2);
      expect(sessionOf(document.activeElement)).toBeNull();

      // AND THROUGH THE OTHER TIMER, which is how the first cut measured as
      // complete and was not: the 60s route render rebuilds this same panel by
      // a different path, and it applies the page-wide key. Both cases again.
      API["/api/live"] = rows(["working", "working", "working"]);
      tickFns.get(10_000)!();
      await settle(() => document.querySelectorAll(".live-row[data-session]").length === 3);
      twistyOf("bbb").focus();
      expect(sessionOf(document.activeElement)).toBe("bbb");

      API["/api/live"] = rows(["working", "needs-attention", "working"]);
      const before60 = order();
      tickFns.get(60_000)!();
      await settle(() => JSON.stringify(order()) !== JSON.stringify(before60));
      expect(order()).not.toEqual(before60); // the precondition, not assumed
      expect(sessionOf(document.activeElement)).not.toBe("aaa");
      expect(sessionOf(document.activeElement)).not.toBe("ccc");

      API["/api/live"] = live(
        ["aaa", "ccc"].map((id) =>
          session({
            sessionId: id,
            title: id,
            state: "working",
            agents: [agent({ agentId: `ag-${id}`, state: "running" })],
          }),
        ),
      );
      tickFns.get(60_000)!();
      await settle(() => document.querySelectorAll(".live-row[data-session]").length === 2);
      expect(sessionOf(document.activeElement)).toBeNull();
    } finally {
      API["/api/live"] = realLive;
      tickFns.get(10_000)!();
      await settle(() => false);
    }
  });

  test("a calibration survives the tick that does not save it, and not the one that does", async () => {
    // THE WHOLE CALIBRATION STORY, end to end through `mount()`: the real form,
    // the real 60s tick, the real save. Two halves that pull in opposite
    // directions and are the reason the draft is module state rather than
    // something read off the page — from the DOM, the rebuild at the end of a
    // successful save is indistinguishable from a tick.
    //
    // The block's own `/api/limits` carries no snapshot (nothing here needs
    // one), so this case lends it one for the length of the test — a Fable card
    // is what has a calibration control at all.
    await mounted();
    const noSnapshot = API["/api/limits"];
    API["/api/limits"] = {
      ...(noSnapshot as Record<string, unknown>),
      snapshot: {
        host: "mini",
        capturedAt: NOW,
        ageSeconds: 30,
        stale: false,
        modelId: "claude-opus-5",
        modelDisplay: "Opus 5",
        fiveHour: null,
        sevenDay: {
          usedPercentage: 40,
          usedPercentageFine: null,
          resetsAt: Math.round(Date.parse(NOW) / 1000) + 86_400,
          resetsInSeconds: 86_400,
          windowStartSec: Math.round(Date.parse(NOW) / 1000) - 6 * 86_400,
          estimate: null,
          pace: null,
        },
      },
    };
    // The POST answers with a Limits payload, exactly as the route does.
    API["/api/limits/calibrate"] = API["/api/limits"];
    try {
      tickFns.get(60_000)!();
      await settle(() => !!document.querySelector(".limit-card"));
      const link = [...document.querySelectorAll("a")].find(
        (a) => a.textContent === "enter Desktop %",
      )!;
      click(link);
      const typed = document.querySelector<HTMLInputElement>(".cal-input")!;
      typed.value = "61.5";
      typed.dispatchEvent(new Event("input", { bubbles: true }));

      // A tick with the number half-typed: the refresh HAPPENS (the guard this
      // replaced would have skipped it) and the value comes back with it.
      const calls = apiCalls;
      tickFns.get(60_000)!();
      await settle(() => !typed.isConnected);
      expect(apiCalls).toBeGreaterThan(calls);
      expect(document.querySelector<HTMLInputElement>(".cal-input")?.value).toBe("61.5");

      // A NAVIGATION ENDS IT, which is what the DOM-only form got for free.
      // Without the reset, a thumb that brushes "enter Desktop %" on a phone
      // arms a draft that reopens the form on every later visit for the life of
      // the tab — with the link that would undo it no longer drawn.
      location.hash = "#/plans";
      window.dispatchEvent(new Event("hashchange"));
      await settle(() => !document.body.classList.contains("route-overview"));
      location.hash = "";
      window.dispatchEvent(new Event("hashchange"));
      await settle(() => !!document.querySelector(".limit-card"));
      expect(document.querySelector(".cal-input")).toBeNull();

      // Back to a typed draft for the save leg.
      click(
        [...document.querySelectorAll("a")].find((a) => a.textContent === "enter Desktop %")!,
      );
      const retyped = document.querySelector<HTMLInputElement>(".cal-input")!;
      retyped.value = "61.5";
      retyped.dispatchEvent(new Event("input", { bubbles: true }));

      // …and the save spends it. Without the clear in `submitCalibration`, the
      // rebuild that save ends in brings the form straight back — with the
      // number the reader just committed still sitting in it.
      click(
        [...document.querySelectorAll<HTMLButtonElement>("button.cal-btn")].find(
          (b) => b.textContent === "Save",
        )!,
      );
      await settle(() => document.querySelector(".cal-input") === null);
      expect(document.querySelector(".cal-input")).toBeNull();
      tickFns.get(60_000)!();
      await settle(() => false);
      expect(document.querySelector(".cal-input")).toBeNull();
    } finally {
      API["/api/limits"] = noSnapshot;
      delete API["/api/limits/calibrate"];
      client.resetCalibrationDraft();
      tickFns.get(60_000)!();
      await settle(() => false);
    }
  });

  test("the sheet marks the page inert, and hands it back on every close path", async () => {
    // `aria-modal="true"` IS AN ANNOUNCEMENT, NOT AN ENFORCEMENT (agentsheet.ts
    // says so at its own `applyInert`): without this, Tab from the last row walked
    // out onto the Pipeline link and every control behind the scrim. Driven in
    // headless Chrome as well — from the sheet's last control, Tab reaches
    // `<body>` and then comes back to the sheet's ✕; it never lands on page
    // content.
    const setViewport = (width: number): void =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- happy-dom's own control surface
      (window as unknown as { happyDOM: { setViewport: (v: { width: number }) => void } })
        .happyDOM.setViewport({ width });
    await mounted();
    const bar = document.getElementById("hwindow")!;
    const app = document.getElementById("app")!;
    try {
      setViewport(393);
      const open = () => click(bar.querySelector<HTMLElement>(".window-chip")!);
      const marked = () =>
        [...document.body.children].filter((n) => n.hasAttribute("inert")).length;

      open();
      const sheet = document.querySelector<HTMLElement>(".wpick")!;
      const scrim = document.querySelector<HTMLElement>(".wpick-scrim")!;
      expect(app.hasAttribute("inert")).toBe(true);
      expect(sheet.hasAttribute("inert")).toBe(false);
      expect(scrim.hasAttribute("inert")).toBe(false);
      // Everything on the page except the sheet and its scrim.
      expect(marked()).toBe(document.body.childElementCount - 2);

      // …and each close path gives it all back. The ✕ is a close path of its
      // own — the only touch dismiss on a split-screen viewport, where the
      // scrim is a 76px strip (measured at 393x420).
      document.querySelector<HTMLElement>(".wpick-close")!.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true }),
      );
      expect(document.querySelector(".wpick")).toBeNull();
      expect(marked()).toBe(0);

      open();
      expect(marked()).toBeGreaterThan(0);
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(marked()).toBe(0);

      open();
      expect(marked()).toBeGreaterThan(0);
      document.querySelector<HTMLElement>(".wpick-scrim")!.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true }),
      );
      expect(marked()).toBe(0);

      // AND THE ROTATION, which is the close path nobody presses: `setWindowBar`
      // takes the picker down when the bar is rebuilt, and an `inert` left behind
      // there is a dead page with no dialog on it to explain why.
      open();
      expect(marked()).toBeGreaterThan(0);
      setViewport(1024);
      expect(document.querySelector(".wpick")).toBeNull();
      expect(marked()).toBe(0);
    } finally {
      setViewport(1024);
    }
  });

  test("closing the picker does not stamp over a dialog that outranks it", async () => {
    // THE SCROLL LOCK IS RE-ENTRANT and this picker is closed by things that are
    // not a reader dismissing it — every `setWindowBar`, i.e. every route change
    // and every rotation. So: open the picker (it locks the body), press ⌘K over
    // it (the palette wants the page still too), then rotate. The rotation's
    // `setWindowBar` closes the picker OUT OF ORDER, and unlocking the page
    // there leaves it scrolling behind an open dialog's scrim.
    //
    // AND THE OTHER END OF THE SAME SEQUENCE, which is the half this PR closed:
    // the two dialogs used to keep a saved overflow string EACH, so the palette
    // captured the picker's own "hidden" on the way in and wrote it back on the
    // way out — a page stuck unscrollable with no dialog on screen until a
    // reload. Only the FIRST locker knows the page's own value, which is why
    // there is now one depth counter in `webshared.ts` and not three strings.
    const setViewport = (width: number): void =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- happy-dom's own control surface
      (window as unknown as { happyDOM: { setViewport: (v: { width: number }) => void } })
        .happyDOM.setViewport({ width });
    const palette = await import("../src/searchpalette");
    const shared = await import("../src/webshared");
    await mounted();
    const bar = document.getElementById("hwindow")!;
    // The precondition the whole sequence is measured against: nobody holds the
    // lock, and the page's own overflow is "" — which is the value that must
    // come back at the end.
    expect(shared.bodyScrollLockDepth()).toBe(0);
    expect(document.body.style.overflow).toBe("");
    try {
      setViewport(393);
      await settle(() => false);
      click(bar.querySelector<HTMLElement>(".window-chip")!);
      expect(document.querySelector(".wpick")).not.toBeNull();
      expect(document.body.style.overflow).toBe("hidden");
      expect(shared.bodyScrollLockDepth()).toBe(1);

      palette.openSearchPalette();
      expect(palette.isSearchPaletteOpen()).toBe(true);
      expect(document.body.style.overflow).toBe("hidden");
      // TWO holders, not two saved copies of "hidden".
      expect(shared.bodyScrollLockDepth()).toBe(2);

      setViewport(1024); // the rotation, which rebuilds the bar and closes us
      expect(document.querySelector(".wpick")).toBeNull();
      // The palette is still up, so the page behind it is still locked.
      expect(palette.isSearchPaletteOpen()).toBe(true);
      expect(document.body.style.overflow).toBe("hidden");
      expect(shared.bodyScrollLockDepth()).toBe(1);

      // ...and the last holder leaving restores the page's OWN value. Before
      // the counter this read "hidden" — the picker's lock, captured by the
      // palette and handed back to a page with no dialog on it.
      palette.closeSearchPalette({ restoreFocus: false });
      expect(shared.bodyScrollLockDepth()).toBe(0);
      expect(document.body.style.overflow).toBe("");
    } finally {
      palette.closeSearchPalette({ restoreFocus: false });
      setViewport(1024);
    }
  });

  // TWO CASES, IN ORDER, AND THE FIRST ONE LEAKS ON PURPOSE. The counter is
  // module state and `bun test` runs every file in one process, so a hold that
  // outlives its case outlives its FILE — and the fixtures that write
  // `document.body.style.overflow` directly (`searchpalette.test.ts`'s
  // `shell()`) put the DOM back without the counter knowing. The pair below is
  // that sequence: hold leaked, property cleared behind it, and then the next
  // dialog to open finds `lockBodyScroll` doing nothing at all.
  describe("a leaked hold cannot disable the lock for the next caller", () => {
    // IN `afterAll`, NOT AT THE END OF CASE TWO. A failing assertion there
    // skips the rest of its body, so a reset written inline is exactly the
    // cleanup that does not run on the day it matters — and the leak this pair
    // creates on purpose would then travel into the sheet cases below.
    afterAll(async () => {
      const shared = await import("../src/webshared");
      shared.resetBodyScrollLockForTest();
      document.body.style.overflow = "";
    });

    test("case one leaks a hold", async () => {
      const shared = await import("../src/webshared");
      shared.resetBodyScrollLockForTest();
      document.body.style.overflow = "";
      shared.lockBodyScroll();
      // ...and no `unlockBodyScroll`. A dialog whose close path throws, or a
      // case that fails an assertion between open and close, ends exactly here.
      expect(shared.bodyScrollLockDepth()).toBe(1);
    });

    test("case two still locks the page", async () => {
      const shared = await import("../src/webshared");
      // The fixture write, verbatim from `searchpalette.test.ts`'s `shell()`.
      // The counter cannot see it, so the depth is still 1 while the page
      // scrolls.
      document.body.style.overflow = "";
      shared.lockBodyScroll();
      // THE ASSERTION: with the assignment inside `if (depth === 0)` this reads
      // "" — the page scrolls behind an open dialog for the rest of the run.
      expect(document.body.style.overflow).toBe("hidden");
    });
  });

  test("a pick leaves focus on the chip that replaced the one it went through", async () => {
    // Escape restored focus and a PICK did not: the chip a reader pressed through
    // is destroyed by the rebuild the pick causes, and a destroyed element takes
    // focus to `<body>`. Measured on the page before the fix, and the same defect
    // the twisty had at every 10s poll.
    const setViewport = (width: number): void =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- happy-dom's own control surface
      (window as unknown as { happyDOM: { setViewport: (v: { width: number }) => void } })
        .happyDOM.setViewport({ width });
    await mounted();
    const bar = document.getElementById("hwindow")!;
    try {
      setViewport(393);
      const chip = bar.querySelector<HTMLElement>(".window-chip")!;
      // THE ACCESSIBLE NAME IS THE VALUE, and it is rebuilt with the chip so it
      // cannot drift from the text beside it. The `title` is gone: it is a hover
      // affordance on a control that exists only where nothing hovers.
      expect(chip.getAttribute("aria-label")).toBe("Activity window: 7d");
      expect(chip.getAttribute("title")).toBeNull();

      click(chip);
      click(
        [...document.querySelectorAll<HTMLElement>(".wpick-list button")].find(
          (b) => b.textContent === "Last 24 hours",
        )!,
      );
      await settle(() => bar.querySelector(".window-chip")?.textContent?.includes("24h") === true);
      const fresh = bar.querySelector<HTMLElement>(".window-chip")!;
      expect(fresh.textContent).toContain("24h");
      expect(fresh.getAttribute("aria-label")).toBe("Activity window: 24h");
      // The one that matters: not `<body>`, and not the detached node either.
      expect(document.activeElement).toBe(fresh);
    } finally {
      setViewport(1024);
      const seg = bar.querySelector<HTMLElement>(".seg");
      const back = [...(seg?.querySelectorAll<HTMLElement>("button") ?? [])].find(
        (b) => b.textContent === "7d",
      );
      if (back) click(back);
      await settle(
        () => document.querySelector("#hwindow .seg button.active")?.textContent === "7d",
      );
    }
  });

  test("the hashchange route came up with the mount, and repaints on a change", async () => {
    // The other half of the seam: the listeners moved into `mount()` with the
    // boot block, so the router is live only once something has mounted — which
    // is why this starts by mounting rather than inheriting the test above's.
    const app = await mounted();
    location.hash = "#/project/" + encodeURIComponent(PROJECT);
    window.dispatchEvent(new Event("hashchange"));
    await settle(() => app.textContent!.includes("All projects"));
    expect(app.textContent).toContain("All projects");
    location.hash = "";
  });

  test("a session route's effort toggle survives a throwing setItem", async () => {
    const app = await mounted();
    location.hash = "#/session/" + encodeURIComponent(SESSION);
    window.dispatchEvent(new Event("hashchange"));
    // The toggle is absent on first paint (the extras fetch has not answered, and
    // a control with nothing to reveal is worse than none) and appears when the
    // payload lands and rebuilds the panel — which is also when the effort
    // preference is READ for the first time, lazily, out of the render path.
    await settle(() => document.querySelector("button.tl-effort-toggle") !== null);
    const toggle = app.querySelector<HTMLElement>("button.tl-effort-toggle")!;
    expect(toggle.textContent).toBe("effort: auto"); // the blocked read's default

    // …and the WRITE with teeth. `setEffortDisplay` sets the in-memory value and
    // then persists; unguarded, the throw takes the rest of the click handler
    // with it — including the rebuild — and the button keeps the label it was
    // pressed with while the chart behind it has already changed.
    click(toggle);
    await settle(
      () =>
        document.querySelector("button.tl-effort-toggle")?.textContent === "effort: always",
    );
    expect(document.querySelector("button.tl-effort-toggle")!.textContent).toBe(
      "effort: always",
    );
    location.hash = "";
  });

  test("the agent sheet boots on the STORY when storage is blocked", async () => {
    // THE ONE PLACE IN THIS FILE WHERE THIS CAN BE ASKED. The sheet's layout
    // choice is read from `pref.ts` at MODULE SCOPE — once, when the module is
    // first evaluated — and this block's `beforeAll` is what evaluates it: it
    // blocks storage and then imports `webclient.ts`, which pulls
    // `agentsheet.ts` in behind it. By the time the sheet's own describe runs,
    // the read has long since happened and cannot be re-run (bun shares one
    // module registry across a file and across the run).
    //
    // So the assertion is the boot itself: with the property access throwing,
    // `readPref` answers null, null is not "log", and the reader gets the
    // Story. An unguarded read here would not have been a preference that
    // failed to load — it would have been the client module failing to
    // evaluate, and a blank page.
    expect(() => localStorage.getItem("agentSheetLayout")).toThrow();
    const sheet = await import("../src/agentsheet");
    await mounted();
    sheet.openAgentSheet(SESSION, {
      agentId: "ag-1",
      agentType: "general-purpose",
      skill: null,
      model: "claude-opus-5",
      startIso: NOW,
      endIso: NOW,
      costUSD: 1.5,
      totalTokens: 15,
      messages: 2,
      workflowId: null,
    });
    try {
      await settle(() => document.querySelector(".agent-detail .story") !== null);
      const node = document.querySelector<HTMLElement>(".agent-sheet")!;
      expect(node.querySelector(".agent-detail")!.classList.contains("story-layout")).toBe(true);
      expect(node.querySelector(".log")).toBeNull();
      const story = node.querySelector<HTMLButtonElement>('.sheet-btn[data-layout="story"]')!;
      const log = node.querySelector<HTMLButtonElement>('.sheet-btn[data-layout="log"]')!;
      expect(story.getAttribute("aria-pressed")).toBe("true");
      expect(log.getAttribute("aria-pressed")).toBe("false");
      // …and the Log is offered rather than dead: this agent HAS a feed, so the
      // blocked origin costs the reader a remembered choice and nothing else.
      expect(log.disabled).toBe(false);
    } finally {
      sheet.closeAgentSheet({ restoreFocus: false });
    }
  });

  // IT MUST NOT COME BEFORE "mount() boots and renders the overview", and the
  // reason is that test's own, narrower than "shared state": it asserts
  // `intervals === 2` and calls itself "the only place in the file where" the
  // real live repaint can be established, because the file-level `beforeEach`
  // puts a no-op back afterwards. Both facts hold for the FIRST `mount()` only,
  // so the extra `mounted()` below it turns its twisty assertion red —
  // reproduced twice while placing this. Last in the block is simply the
  // position that cannot break anything.
  test("the header totals are Week/Month/All time, and the phone grid has a track each", async () => {
    await mounted();
    const labels = [...document.querySelectorAll("#hstats .hstat .label")].map((e) =>
      e.textContent!.trim(),
    );
    // NO "TODAY" — it cost 95px of the overview header's one-line threshold
    // (1750px with it, 1655px without; swept at 1px on the running page).
    // `renderHeader` carries the whole record, including what that bought and
    // what it cost: no surface on the overview states today's spend now.
    expect(labels).toEqual(["Week", "Month", "All time"]);

    // AND THE PHONE BLOCK'S GRID KNOWS HOW MANY THERE ARE. `.hstats` is a fixed
    // N-up grid under `<= 560px` — a flex row wrapped 3 + 1 there and spent a
    // whole line on ALL TIME — so a track count that disagrees with this list is
    // an empty column holding a third of a phone's width, and nothing else in
    // the suite can see it: the sheet is a template literal `tsc` reads as a
    // string, and the structural guards read braces rather than values. Both
    // mutants were run: `repeat(4)` and a re-added Today each fail here alone.
    const grid = stylesheet.match(/\.hstats\s*\{[^}]*grid-template-columns:\s*repeat\((\d+)/);
    expect(grid).not.toBeNull();
    expect(Number(grid![1])).toBe(labels.length);
  });
});

// --- the weekly gauge's burn-up chart ----------------------------------------
//
// The chart replaces the weekly card's bar, so its one non-negotiable property
// is that it cannot contradict the number printed above it. It is drawn from
// COST (per-message, with timestamps) while the gauge reads a limit PERCENTAGE
// off the status line — two different currencies — and the only thing keeping
// them honest is the scaling in `whenChart`, which is invisible in a
// screenshot and would stay invisible while drifting. Hence a test that reads
// the curve's head back out of the path data and compares it to the gauge.
describe("whenChart", () => {
  let limits: typeof import("../src/limitspanel");
  beforeAll(async () => {
    limits = await import("../src/limitspanel");
  });

  const START = Date.parse("2026-07-28T10:00:00.000Z");
  const RESET = Date.parse("2026-08-04T10:00:00.000Z");
  const NOW = Date.parse("2026-08-03T18:00:00.000Z");
  const BUCKET_MIN = 180;

  /** A weekly series whose per-bucket costs are exactly `costs`, oldest first. */
  function seriesOf(costs: number[]): Parameters<typeof limits.whenChart>[0] {
    return {
      bucketMinutes: BUCKET_MIN,
      buckets: costs.map((c, i) => ({
        start: new Date(START + i * BUCKET_MIN * 60_000).toISOString(),
        models: c > 0 ? { "claude-opus-5": { tokens: c * 1000, costUSD: c } } : {},
        messages: c > 0 ? 1 : 0,
        input: 0,
        output: 0,
        cacheRead: 0,
      })),
      models: [],
      window: "weekly",
      windowMinutes: Math.round((NOW - START) / 60_000),
      sinceIso: new Date(START).toISOString(),
      generatedAt: new Date(NOW).toISOString(),
    } as Parameters<typeof limits.whenChart>[0];
  }

  /** The weekly card's own options: the day grid, both extras, no projection. */
  function optsOf(usedPct: number): Parameters<typeof limits.whenChart>[1] {
    return { reset: RESET, usedPct, pace: null, underlay: true, axis: "day" };
  }

  /** The curve is the only stroked, unfilled path; read its last point back. */
  function headPct(node: Node): number {
    const line = (node as HTMLElement).querySelector<SVGPathElement>('path[fill="none"]')!;
    const pts = line.getAttribute("d")!.split(/[ML]/).filter(Boolean);
    const y = Number(pts[pts.length - 1]!.trim().split(/\s+/)[1]);
    const plotH = limits.WHEN_H - limits.WHEN_TOP_PAD;
    return ((limits.WHEN_H - y) / plotH) * 100;
  }

  test("the curve ends on the gauge's percentage, whatever the costs are", () => {
    // Three wildly different SHAPES of the same week. The head of the curve is
    // the gauge's number in all three: that is the invariant the whole design
    // rests on, and the one a drifting cost-per-percent would break first.
    for (const costs of [
      [500, 400, 0, 0, 0, 0, 12, 900], // front-loaded, then a pause, then a spike
      [1, 1, 1, 1, 1, 1, 1, 1], // perfectly even
      [0, 0, 0, 0, 0, 0, 0, 7], // everything in the last bucket
    ]) {
      for (const used of [3, 47, 93, 100]) {
        const drawn = limits.whenChart(seriesOf(costs), optsOf(used))!;
        expect(drawn).not.toBeNull();
        expect(headPct(drawn.node)).toBeCloseTo(used, 5);
      }
    }
  });

  test("falls back to the bar when there is no shape worth drawing", () => {
    // Each of these is a card that must still render — as the plain bar it has
    // always been. A chart is an extra; a gauge that vanishes is a regression.
    expect(limits.whenChart(null, optsOf(50))).toBeNull();
    expect(limits.whenChart(seriesOf([]), optsOf(50))).toBeNull();
    expect(limits.whenChart(seriesOf([0, 0, 0]), optsOf(0))).toBeNull();
    // A reset that has already passed (a stale snapshot the roll-forward has not
    // caught) would put the window's right edge left of its left edge.
    const past = { ...optsOf(50), reset: START - 60_000 };
    expect(limits.whenChart(seriesOf([1, 2, 3]), past)).toBeNull();
  });

  test("the weekday cells are sized to each day's real share of the window", () => {
    // The window is reset-to-reset, so its first and last days are PARTIAL —
    // equal cells drift off the midnight gridlines drawn beside them. The grows
    // are fractions of the window and so must sum to 1, and the two edge days
    // must be strictly smaller than a whole one.
    const node = limits.whenChart(seriesOf([5, 5, 5, 5, 5, 5, 5, 5]), optsOf(60))!.node;
    const cells = [...(node as HTMLElement).querySelectorAll<HTMLElement>(".when-axis span")];
    const grows = cells.map((c) => Number(c.style.flexGrow));
    expect(cells.length).toBeGreaterThanOrEqual(7);
    // 5, not more: the grows round-trip through a CSS string, which serializes
    // to ~1e-6 — a sub-micron error at any width a card has ever had.
    expect(grows.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 5);
    const whole = 86_400_000 / (RESET - START);
    expect(grows[0]!).toBeLessThan(whole);
    expect(grows[grows.length - 1]!).toBeLessThan(whole);
    for (const g of grows) expect(g).toBeGreaterThan(0);
  });
});

// Three defects an adversarial review found in the chart above, each of which
// paints OUTSIDE the plot area or mislabels it, and none of which any assertion
// here would have caught. `.when` is `overflow: visible` on purpose (the cap's
// stroke and a modest overrun have to survive), so "outside the box" means
// "over the card", not "clipped".
describe("whenChart edge geometry", () => {
  let limits: typeof import("../src/limitspanel");
  beforeAll(async () => {
    limits = await import("../src/limitspanel");
  });

  const BUCKET_MIN = 180;

  function chart(opts: {
    startMs: number;
    resetMs: number;
    nowMs: number;
    costs: number[];
    firstBucketMs?: number;
    projected?: number;
  }): HTMLElement {
    const first = opts.firstBucketMs ?? opts.startMs;
    const series = {
      bucketMinutes: BUCKET_MIN,
      buckets: opts.costs.map((c, i) => ({
        start: new Date(first + i * BUCKET_MIN * 60_000).toISOString(),
        models: c > 0 ? { "claude-opus-5": { tokens: 1000, costUSD: c } } : {},
        messages: c > 0 ? 1 : 0,
        input: 0,
        output: 0,
        cacheRead: 0,
      })),
      models: [],
      window: "weekly",
      windowMinutes: Math.round((opts.nowMs - opts.startMs) / 60_000),
      sinceIso: new Date(opts.startMs).toISOString(),
      generatedAt: new Date(opts.nowMs).toISOString(),
    };
    return limits.whenChart(series as Parameters<typeof limits.whenChart>[0], {
      reset: opts.resetMs,
      usedPct: 80,
      pace:
        opts.projected === undefined
          ? null
          : ({ projectedEndPercentage: opts.projected, projection: null } as never),
      underlay: true,
      axis: "day",
    })!.node as HTMLElement;
  }

  test("weekday cells stay on the weekday across a DST transition", () => {
    // Europe/Oslo falls back on 2026-10-25. Stepping the gridlines by a fixed
    // 86_400_000 ms walks off local midnight there and never recovers: the axis
    // came out `… SA SU SU MO …` — a duplicate Sunday, and every later day
    // labelled one weekday early, with the SVG gridlines an hour off to match.
    const start = Date.parse("2026-10-21T10:00:00.000Z");
    const reset = Date.parse("2026-10-28T10:00:00.000Z");
    const node = chart({
      startMs: start,
      resetMs: reset,
      nowMs: Date.parse("2026-10-27T10:00:00.000Z"),
      costs: Array.from({ length: 40 }, () => 5),
    });
    const labels = [...node.querySelectorAll(".when-axis span")].map((c) => c.textContent);
    // Whatever the runner's locale calls them, consecutive cells are distinct
    // days — a repeat is the transition being counted twice.
    for (let i = 1; i < labels.length; i++) expect(labels[i]).not.toBe(labels[i - 1]!);
    // And each cell's tooltip day must match the boundary it was built from.
    const cells = [...node.querySelectorAll<HTMLElement>(".when-axis span")];
    expect(new Set(cells.map((c) => c.title)).size).toBe(cells.length);
  });

  test("a runaway projection is clamped to the top of the box", () => {
    // 260% at the reset is routine on a burst (the flat-bar path clamps to 100).
    // Unclamped it was stroked 8px ABOVE the viewBox — i.e. across the "% used"
    // number, since .when does not clip.
    const start = Date.parse("2026-07-28T10:00:00.000Z");
    const node = chart({
      startMs: start,
      resetMs: Date.parse("2026-08-04T10:00:00.000Z"),
      nowMs: Date.parse("2026-08-01T10:00:00.000Z"),
      costs: [10, 20, 30, 40],
      projected: 260,
    });
    for (const line of node.querySelectorAll<SVGLineElement>("line")) {
      for (const attr of ["y1", "y2"]) {
        expect(Number(line.getAttribute(attr))).toBeGreaterThanOrEqual(0);
      }
    }
  });

  test("a first bucket that predates the window start is clipped to the left edge", () => {
    // `recentByModelBuckets` floors bucket starts onto the global bucket grid,
    // so buckets[0].start precedes sinceIso whenever the reset is not on a
    // bucket boundary — which is the LIVE case: sinceIso 10:00Z, first bucket
    // 09:00Z. That column was drawn at a negative x, outside the chart.
    const start = Date.parse("2026-07-28T10:00:00.000Z");
    const node = chart({
      startMs: start,
      resetMs: Date.parse("2026-08-04T10:00:00.000Z"),
      nowMs: Date.parse("2026-08-01T10:00:00.000Z"),
      costs: [10, 20, 30, 40],
      firstBucketMs: start - 60 * 60_000, // the real one-hour underhang
    });
    const rects = [...node.querySelectorAll<SVGRectElement>("rect")];
    expect(rects.length).toBeGreaterThan(0);
    for (const r of rects) {
      expect(Number(r.getAttribute("x"))).toBeGreaterThanOrEqual(0);
      expect(Number(r.getAttribute("width"))).toBeGreaterThan(0);
    }
  });
});

// --- the Fable card's model filter -------------------------------------------
//
// The Fable card draws its curve from the SAME series object the weekly card
// fetched, so the filter is the only thing that makes it a Fable curve at all.
// Every failure mode below is silent: the wrong models are drawn under a Fable
// cap, or nothing is, and the card falls back to a bar with no error anywhere.
describe("whenChart's model filter", () => {
  // Two modules: the chart is the limits panel's, the prefix it is filtered by
  // is the entry point's — `fableCard`, its only caller, stayed there.
  let limits: typeof import("../src/limitspanel");
  let client: typeof import("../src/webclient");
  beforeAll(async () => {
    limits = await import("../src/limitspanel");
    client = await import("../src/webclient");
  });

  const START = Date.parse("2026-07-28T10:00:00.000Z");
  const RESET = Date.parse("2026-08-04T10:00:00.000Z");
  const NOW = Date.parse("2026-08-03T18:00:00.000Z");
  const BUCKET_MIN = 180;

  /** A weekly series whose buckets carry an explicit per-model cost split. */
  function mixed(buckets: Array<Record<string, number>>): Parameters<typeof limits.whenChart>[0] {
    return {
      bucketMinutes: BUCKET_MIN,
      buckets: buckets.map((models, i) => ({
        start: new Date(START + i * BUCKET_MIN * 60_000).toISOString(),
        models: Object.fromEntries(
          Object.entries(models).map(([m, c]) => [m, { tokens: c * 1000, costUSD: c }]),
        ),
        messages: 1,
        input: 0,
        output: 0,
        cacheRead: 0,
      })),
      models: [],
      window: "weekly",
      windowMinutes: Math.round((NOW - START) / 60_000),
      sinceIso: new Date(START).toISOString(),
      generatedAt: new Date(NOW).toISOString(),
    } as Parameters<typeof limits.whenChart>[0];
  }

  function curve(
    series: Parameters<typeof limits.whenChart>[0],
    modelFilter?: string,
  ): string | null {
    const drawn = limits.whenChart(series, { reset: RESET, usedPct: 50, pace: null, modelFilter });
    if (!drawn) return null;
    return (drawn.node as HTMLElement)
      .querySelector<SVGPathElement>('path[fill="none"]')!
      .getAttribute("d");
  }

  // Opus and Fable in the same week, spent at opposite ends of it: the account
  // curve rises early, the Fable curve rises late. If the filter is missing the
  // two are identical, which is exactly the defect this exists to catch.
  const week = [
    { "claude-opus-5": 40, "claude-fable-5": 1 },
    { "claude-opus-5": 40, "claude-fable-5": 1 },
    { "claude-opus-5": 1, "claude-fable-5": 40 },
    { "claude-opus-5": 1, "claude-fable-5": 40 },
  ];

  test("the filtered curve has a different SHAPE from the unfiltered one", () => {
    expect(curve(mixed(week), "claude-fable")).not.toBe(curve(mixed(week)));
  });

  test("it matches as a PREFIX, so dated variants count as the same model", () => {
    // `claude-fable-5-20260812` is the shape the ids actually take, and the
    // server matches the family with `claude-fable%`. A bucket holding both the
    // bare id and a dated one has to draw as ONE curve summing them — an
    // equality test against either id would draw half the spend under a gauge
    // counting all of it.
    // Same per-bucket Fable totals as `week`, but the family is spelled two ways
    // and the ids do not overlap in time — so a filter that catches only one of
    // them draws a visibly different week.
    const split = week.map((b, i) => ({
      "claude-opus-5": b["claude-opus-5"]!,
      [i < 2 ? "claude-fable-5" : "claude-fable-5-20260812"]: b["claude-fable-5"]!,
    }));
    expect(curve(mixed(split), "claude-fable")).toBe(curve(mixed(week), "claude-fable"));
    expect(curve(mixed(split), "claude-fable-5-2")).not.toBe(curve(mixed(split), "claude-fable"));
  });

  test("`fromMs` drops the spend before a Fable-only reset, and only that", () => {
    const from = (fromMs: number) => {
      const drawn = limits.whenChart(mixed(week), {
        reset: RESET,
        usedPct: 50,
        pace: null,
        modelFilter: "claude-fable",
        fromMs,
      })!;
      return (drawn.node as HTMLElement)
        .querySelector<SVGPathElement>('path[fill="none"]')!
        .getAttribute("d");
    };
    // A reset at bucket 2's start draws the week with buckets 0–1's Fable gone…
    const zeroed = week.map((b, i) => (i < 2 ? { ...b, "claude-fable-5": 0 } : b));
    expect(from(START + 2 * BUCKET_MIN * 60_000)).toBe(curve(mixed(zeroed), "claude-fable"));
    // …a reset INSIDE bucket 1 keeps that bucket (hourly granularity)…
    const keep1 = week.map((b, i) => (i < 1 ? { ...b, "claude-fable-5": 0 } : b));
    expect(from(START + 1.5 * BUCKET_MIN * 60_000)).toBe(curve(mixed(keep1), "claude-fable"));
    // …and a start at the series' own start changes nothing.
    expect(from(START)).toBe(curve(mixed(week), "claude-fable"));
    // The even-burn reference starts where the narrowed window does, the
    // window the card's pace notes measure against.
    const fromAt = START + 2 * BUCKET_MIN * 60_000;
    const svg = limits.whenChart(mixed(week), {
      reset: RESET,
      usedPct: 50,
      pace: null,
      modelFilter: "claude-fable",
      fromMs: fromAt,
    })!.node as HTMLElement;
    const line = svg.querySelector<SVGLineElement>('line[stroke-dasharray="3 3"]')!;
    const box = svg.matches("svg.when") ? svg : svg.querySelector("svg.when")!;
    const width = Number(box.getAttribute("viewBox")!.split(" ")[2]);
    const expectX = ((fromAt - START) / (RESET - START)) * width;
    expect(Number(line.getAttribute("x1"))).toBeCloseTo(expectX, 6);
  });

  test("a filter that matches nothing draws no chart at all", () => {
    // The `!(total > 0)` bail. Null is the honest answer — a flat bar beats a
    // curve scaled to a percentage none of the drawn spend belongs to.
    expect(curve(mixed(week), "claude-haiku")).toBeNull();
  });

  test("the filtered curve still ends on the gauge's percentage", () => {
    // The scaling invariant is per-drawing, not per-account: the Fable curve is
    // scaled to the FABLE gauge's number, which is the one printed above it.
    const drawn = limits.whenChart(mixed(week), {
      reset: RESET,
      usedPct: 37,
      pace: null,
      modelFilter: "claude-fable",
    })!;
    const d = (drawn.node as HTMLElement)
      .querySelector<SVGPathElement>('path[fill="none"]')!
      .getAttribute("d")!;
    const last = d.split(/[ML]/).filter(Boolean).pop()!.trim().split(/\s+/);
    const plotH = limits.WHEN_H - limits.WHEN_TOP_PAD;
    expect(((limits.WHEN_H - Number(last[1])) / plotH) * 100).toBeCloseTo(37, 5);
  });

  test("the client's Fable prefix is the server's LIKE pattern", () => {
    // Two spellings of one fact, in two modules that cannot import each other
    // (`limits.ts` reaches `node:fs`). A drift here scales a curve drawn for one
    // set of models to a gauge counting another.
    //
    // The client half lives in `webclient.ts`, not next to the chart: `fableCard`
    // — its only caller — stayed with the entry point's state.
    expect(FABLE_MODEL_LIKE).toBe(client.FABLE_MODEL_PREFIX + "%");
  });
});

// --- the wiring, not the chart ------------------------------------------------
//
// The chart tests above hand `whenChart` a `dark` array directly, which checks
// the drawing and NOTHING about how a payload reaches it. A review proved the
// gap empirically: deleting `dark: l.quietHours` from the weekly card, and
// reverting the series panel to read `projection.dark`, both left the whole
// suite green — the exact regression this change exists to prevent, invisible.
// So these two drive the REAL render functions with a real payload, in the state
// that matters: `projection: null` (the quantisation gate fired) and
// `quietHours` present.
describe("quiet hours reach the charts from the payload", () => {
  let client: typeof import("../src/webclient");
  beforeAll(async () => {
    client = await import("../src/webclient");
  });

  const START = Date.parse("2026-07-28T10:00:00.000Z");
  const RESET = Date.parse("2026-08-04T10:00:00.000Z");
  const NOW = Date.parse("2026-08-03T18:00:00.000Z");
  const HOUR_ = 3_600_000;
  /** A night inside the window, well clear of both ends. */
  const NIGHT: [number, number] = [START + 20 * HOUR_, START + 26 * HOUR_];

  function series(bucketMinutes = 60): RecentModelSeries {
    const n = Math.floor((NOW - START) / (bucketMinutes * 60_000));
    return {
      bucketMinutes,
      buckets: Array.from({ length: n }, (_, i) => ({
        start: new Date(START + i * bucketMinutes * 60_000).toISOString(),
        // Both families in every bucket: the Fable card draws the SAME series
        // through `modelFilter`, so a fixture of pure Opus spend leaves it a
        // zero-cost week and no chart at all to shade.
        models: {
          "claude-opus-5": { tokens: 1000, costUSD: 5 },
          "claude-fable-5": { tokens: 500, costUSD: 1 },
        },
        messages: 1,
        input: 0,
        output: 0,
        cacheRead: 0,
      })),
      models: [],
      window: "weekly",
      windowMinutes: Math.round((NOW - START) / 60_000),
      sinceIso: new Date(START).toISOString(),
      generatedAt: new Date(NOW).toISOString(),
    } as unknown as RecentModelSeries;
  }

  /** The gated weekly window: a gauge under the floor, and NO projection. */
  function gatedLimits(quietHours?: Array<[number, number]>): Limits {
    const pace = {
      elapsedSeconds: Math.round((NOW - START) / 1000),
      elapsedFraction: (NOW - START) / (RESET - START),
      remainingSeconds: Math.round((RESET - NOW) / 1000),
      avgPctPerHour: 0.05,
      allowancePctPerHour: 5,
      recentPctPerHour: 0.05,
      basis: "recent" as const,
      projectedEndPercentage: 4,
      averageProjectedEndPercentage: 4,
      exhaustsInSeconds: null,
      status: "ok" as const,
      allowanceUSDPerHour: 10,
      recentUSDPerHour: 1,
      allowanceTokensPerHour: null,
      recentTokensPerHour: null,
      projection: null,
    };
    return {
      quietHours,
      snapshot: {
        host: "mini",
        capturedAt: new Date(NOW - 60_000).toISOString(),
        ageSeconds: 60,
        stale: false,
        modelId: "claude-opus-5",
        modelDisplay: "Opus 5",
        fiveHour: null,
        sevenDay: {
          usedPercentage: 3,
          usedPercentageFine: null,
          resetsAt: Math.round(RESET / 1000),
          resetsInSeconds: Math.round((RESET - NOW) / 1000),
          windowStartSec: Math.round(START / 1000),
          estimate: {
            costBudgetUSD: 1000,
            costRemainingUSD: 970,
            tokenBudget: 1_000_000,
            tokenRemaining: 970_000,
          },
          pace,
        },
      },
      fable: { windowStart: new Date(START).toISOString(), alignedToLimit: true } as Limits["fable"],
    } as Limits;
  }

  /**
   * A projection carrying `dark` — the field an OLDER server shipped the ranges
   * in, and the one every renderer keeps as its fallback.
   *
   * TWO ranges, against `NIGHT`'s one, and both at different hours-of-week from
   * it. Counting is then enough to say WHICH source was read, on both renderers
   * and without pixel arithmetic — and it survives `darkSpansIn`'s weekly
   * tiling, which makes any two ranges an equal number of local days apart
   * indistinguishable on the series grid.
   */
  const OTHER: Array<[number, number]> = [
    [START + 50 * HOUR_, START + 52 * HOUR_],
    [START + 70 * HOUR_, START + 72 * HOUR_],
  ];

  function withProjection(l: Limits, dark: Array<[number, number]>): Limits {
    l.snapshot!.sevenDay!.pace!.projection = {
      points: [
        [NOW, 3],
        [RESET, 40],
      ],
      landing: 40,
      emptyAt: null,
      status: "ok",
      ratePerRunningHour: 12,
      sparePerRunningHour: 8,
      dark,
    } as Projection;
    return l;
  }

  const nights = (node: HTMLElement) =>
    [...node.querySelectorAll<SVGRectElement>("svg.when rect")].filter(
      (r) => r.getAttribute("opacity") === "0.05",
    ).length;
  const bands = (node: HTMLElement) => node.querySelectorAll(".series-dark").length;

  test("the weekly card's counter-reset line: suggested, declared, absent", async () => {
    const note = (l: Limits) =>
      (client.renderLimits(l, series()) as HTMLElement).querySelector<HTMLElement>(".reset-note");
    // An older server ships no block: no line at all.
    expect(note(gatedLimits())).toBeNull();
    const at = new Date(NOW - 12 * HOUR_).toISOString();
    const seenAt = new Date(NOW - 11 * HOUR_).toISOString();
    const suggested = gatedLimits();
    suggested.weeklyReset = {
      declared: null,
      suggested: { at, seenAt, fromPct: 57.99, toPct: 1 },
      fableDeclared: null,
    };
    // A server that predates Fable-only resets ships no `fableDeclared` and
    // ignores `scope`, so a Fable button there would declare an ALL-MODELS
    // reset: it is not offered.
    const legacy = gatedLimits();
    legacy.weeklyReset = { declared: null, suggested: { at, seenAt, fromPct: 57.99, toPct: 1 } };
    expect(
      [...note(legacy)!.querySelectorAll("button.cal-btn")].map((b) => b.textContent),
    ).toEqual(["Mark reset"]);
    const s = note(suggested)!;
    expect(s.textContent).toContain("counter dropped 58% → 1%");
    expect(s.textContent).toContain("a mid-window reset?");
    const btn = s.querySelector<HTMLButtonElement>("button.cal-btn")!;
    expect(btn.textContent).toBe("Mark reset");
    expect(btn.title).toContain(new Date(at).toLocaleString());
    // Without a predecessor run the drop has no "from".
    const orphan = gatedLimits();
    orphan.weeklyReset = { declared: null, suggested: { at, seenAt, fromPct: null, toPct: 1 } };
    expect(note(orphan)!.textContent).toContain("counter dropped to 1%");
    // The click sends the instant the button showed, not an empty body: a
    // second drop landing between render and click must not be confirmed
    // under this one's wording.
    const realFetch = globalThis.fetch;
    const bodies: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/api/limits/reset")) {
        bodies.push(String(init?.body));
        return new Response(JSON.stringify(suggested), { status: 200 });
      }
      return realFetch(input, init);
    }) as typeof globalThis.fetch;
    try {
      btn.click();
      await new Promise((r) => setTimeout(r, 0));
      // The second reading of the same drop: only Fable was reset. Same
      // instant, its own scope — re-rendered, since the first click disabled
      // both buttons.
      const fableBtn = [...note(suggested)!.querySelectorAll<HTMLButtonElement>("button.cal-btn")].find(
        (b) => b.textContent === "Fable reset",
      )!;
      expect(fableBtn.title).toContain("leave the weekly window alone");
      fableBtn.click();
      await new Promise((r) => setTimeout(r, 0));
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(bodies).toEqual([
      JSON.stringify({ at, scope: "weekly" }),
      JSON.stringify({ at, scope: "fable" }),
    ]);
    // Declared: the line says so and carries no control.
    const declared = gatedLimits();
    declared.weeklyReset = { declared: { at, declaredAt: at }, suggested: null };
    const dn = note(declared)!;
    expect(dn.textContent).toContain("counters reset");
    expect(dn.textContent).toContain("the window starts there");
    expect(dn.querySelector("button")).toBeNull();
  });

  test("the weekly card shades a gated window from `quietHours`", () => {
    const withRanges = client.renderLimits(gatedLimits([NIGHT]), series()) as HTMLElement;
    // The control is the SAME payload minus the field — which is what the card
    // saw before this change, since the projection it used to read is null here.
    const without = client.renderLimits(gatedLimits(), series()) as HTMLElement;
    expect(nights(withRanges)).toBeGreaterThan(0);
    expect(nights(without)).toBe(0);
    // And no band: the gate withheld the projection, so there is nothing to draw
    // one around. This is the pairing the whole change turns on — shading back,
    // band still gone.
    expect(withRanges.textContent).toContain("hours you rarely work");
    expect(withRanges.textContent).not.toContain("likely range");
  });

  test("the by-model series shades a gated window from `quietHours`", () => {
    const panel = client.renderSeriesPanel(series(), gatedLimits([NIGHT])) as HTMLElement;
    const bare = client.renderSeriesPanel(series(), gatedLimits()) as HTMLElement;
    expect(panel.querySelectorAll(".series-dark").length).toBeGreaterThan(0);
    expect(bare.querySelectorAll(".series-dark").length).toBe(0);
    // The note is a reading of what was drawn, so it moves with the bands.
    expect(panel.querySelector(".series-note")!.textContent).toContain("hours you rarely work");
    expect(bare.querySelector(".series-note")!.textContent).not.toContain("hours you rarely work");
  });

  test("the weekly pace line is Claude's quota, and is not drawn under another provider", () => {
    // THE SECOND HALF OF THE QUOTA GATE, and the one the acceptance test's own
    // window cannot reach. Above a 7-day span there is no weekly BUDGET to
    // overlay (`weeklyBudgetFor` returns null past `WEEK_MINUTES`), so the panel
    // falls through to the burn line and puts `sevenDay.pace`'s allowance on it
    // as a reference — and opencode's "Since reset" IS that span: month-to-date,
    // 44,640 minutes at the end of a long month. Left ungated, a chart of
    // opencode spend carried a line reading "weekly pace $10.00/h" off Claude's
    // account-wide quota.
    // 60-min buckets against a month-wide `windowMinutes`: the two are
    // independent here, and the narrow bucket is deliberate — the night shading
    // asserted at the bottom is off above 12h buckets
    // (`DARK_SHADING_MAX_BUCKET_MINUTES`), and one fixture through all four
    // renders is worth more than realism about a column width nothing under
    // test reads.
    const s = series(60);
    s.windowMinutes = 44_640;
    const label = (n: HTMLElement) => n.querySelector(".series-pace-lbl")?.textContent ?? null;
    const claude = client.renderSeriesPanel(s, gatedLimits(), {
      provider: "claude",
    }) as HTMLElement;
    const opencode = client.renderSeriesPanel(s, gatedLimits(), {
      provider: "opencode",
    }) as HTMLElement;
    expect(label(claude)).toBe("weekly pace $10.00/h");
    expect(claude.querySelector(".series-pace")).not.toBeNull();
    expect(label(opencode)).toBeNull();
    expect(opencode.querySelector(".series-pace")).toBeNull();

    // ...AND THE NIGHT SHADING IS NOT GATED WITH IT, which is the difference
    // between this fix and the one-character version of it (passing `null` for
    // the whole payload at the call site). `quietHours` is four weeks of when
    // this machine is idle — the human's sleep, not a quota — and it reads the
    // same whichever corpus the columns count. Without it a flat overnight
    // stretch of opencode columns reads as a stall.
    const shaded = client.renderSeriesPanel(s, gatedLimits([NIGHT]), {
      provider: "opencode",
    }) as HTMLElement;
    expect(bands(shaded)).toBeGreaterThan(0);
  });

  test("the by-model axis tops out a step above its columns, not a rung above", () => {
    // The RENDERED surface the axis change is for. Nothing else in the suite
    // reads a tick label off a chart, so the whole path from `chartScale` to
    // the axis text was unpinned — a reviewer landed three separate wiring
    // mutations that passed all 2614 tests.
    //
    // $131.47 columns — the real peak week that started this. Rounding the STEP
    // draws $40s to a $160 top; rounding the TOP draws niceMax(131.47) = $150
    // and ticks of $37.50. So this pins the change itself, not merely that some
    // labels appear. (A $32.90 fixture does NOT: 40 is a rung, so both roundings
    // agree there — the first version of this test proved nothing.)
    const s = series();
    for (const b of s.buckets) b.models = { "claude-opus-5": { tokens: 1000, costUSD: 131.47 } };
    const panel = client.renderSeriesPanel(s, gatedLimits()) as HTMLElement;
    const labels = [...panel.querySelectorAll("svg.series-chart text[text-anchor=end]")].map(
      (t) => t.textContent,
    );
    expect(labels).toEqual(["$0.00", "$40.00", "$80.00", "$120.00", "$160.00"]);
    expect(new Set(labels).size).toBe(labels.length);
  });

  // --- the OTHER direction of version skew ----------------------------------
  //
  // A cached `app.js` against a rolled-back server, or a client newer than the
  // payload it is handed: no `quietHours`, but a live projection still carrying
  // `dark`. Both renderers must fall back rather than lose every night — and
  // both must PREFER the top-level field when they have it, or the change is
  // structurally undone while still looking green. The first round pinned this
  // on `whenChart` and left the series panel open: deleting its fallback, and
  // separately inverting its precedence, both passed.
  test("an old payload's `projection.dark` still shades both charts", () => {
    const old = withProjection(gatedLimits(), OTHER);
    expect(nights(client.renderLimits(old, series()) as HTMLElement)).toBe(OTHER.length);
    expect(bands(client.renderSeriesPanel(series(), old) as HTMLElement)).toBe(OTHER.length);
  });

  test("`quietHours` wins over `projection.dark` on both charts", () => {
    // Distinct instants in the two fields, so "which one was read" is a count.
    const both = withProjection(gatedLimits([NIGHT]), OTHER);
    expect(nights(client.renderLimits(both, series()) as HTMLElement)).toBe(1);
    expect(bands(client.renderSeriesPanel(series(), both) as HTMLElement)).toBe(1);
  });

  test("the Fable card reads the shared field too, not its own projection", () => {
    // Latent rather than live — the Fable chart only draws when there is a live
    // weekly window, which is exactly when its own ungated projection carries an
    // identical copy, so today the two sources agree by construction. The wiring
    // is pinned anyway because the comment on it CLAIMS they can never disagree,
    // and an unpinned claim is the kind that quietly stops being true.
    const l = gatedLimits([NIGHT]);
    l.fable = {
      ...l.fable,
      fableCostUSD: 40,
      estimate: {
        budgetUSD: 400,
        source: "config",
        estimatedUsedPercentage: 10,
        estimatedRemainingUSD: 360,
        pace: {
          ...l.snapshot!.sevenDay!.pace!,
          projection: {
            points: [
              [NOW, 10],
              [RESET, 30],
            ],
            landing: 30,
            emptyAt: null,
            status: "ok",
            ratePerRunningHour: 2,
            sparePerRunningHour: 4,
            dark: OTHER,
          } as Projection,
        },
      },
    } as Limits["fable"];
    const cards = [...(client.renderLimits(l, series()) as HTMLElement).querySelectorAll<HTMLElement>(
      ".limit-card",
    )];
    const fable = cards.find((c) => c.textContent?.includes("Fable"))!;
    expect(nights(fable)).toBe(1);
  });

  test("a Fable-only reset reaches the Fable card's curve and says so", () => {
    // Driven through `renderLimits`, so deleting the card's `fromMs` wiring
    // fails here even though `whenChart`'s own test stays green.
    const fableCurveOf = (reset: boolean) => {
      const l = gatedLimits();
      l.fable = {
        ...l.fable,
        windowStart: new Date(reset ? START + 72 * HOUR_ : START).toISOString(),
        fableReset: reset,
        fableCostUSD: 40,
        estimate: {
          budgetUSD: 400,
          source: "config",
          estimatedUsedPercentage: 10,
          estimatedRemainingUSD: 360,
          pace: l.snapshot!.sevenDay!.pace!,
        },
      } as Limits["fable"];
      const card = [...(client.renderLimits(l, series()) as HTMLElement).querySelectorAll<HTMLElement>(
        ".limit-card",
      )].find((c) => c.textContent?.includes("Fable"))!;
      return {
        d: card.querySelector<SVGPathElement>('svg.when path[fill="none"]')!.getAttribute("d"),
        text: card.textContent ?? "",
        title: card.title,
      };
    };
    const plain = fableCurveOf(false);
    const narrowed = fableCurveOf(true);
    expect(narrowed.d).not.toBe(plain.d);
    expect(narrowed.text).toContain("Fable reset");
    expect(plain.text).not.toContain("Fable reset");
    // The share is of spend since the reset, and the label says so.
    expect(narrowed.title).toContain("of your spend since the Fable reset");
    expect(plain.title).toContain("of your weekly spend");
    // The bootstrap card (no estimate) words its share line the same way.
    const bare = gatedLimits();
    bare.fable = { ...bare.fable, fableReset: true, fableCostUSD: 40, fableTokens: 1000, estimate: null } as Limits["fable"];
    const bareCard = [...(client.renderLimits(bare, series()) as HTMLElement).querySelectorAll<HTMLElement>(
      ".limit-card",
    )].find((c) => c.textContent?.includes("Fable"))!;
    expect(bareCard.textContent).toContain("of spend since the Fable reset");
  });
});

// --- the Codex card's switch --------------------------------------------------
//
// Driven through the REAL `renderLimits` rather than through `limitCard`, for
// the reason the describe above exists: the preference is WIRING — three lines
// spread across the head, the card's condition and the grid class — and a test
// that called `limitCard` directly would check a card nobody asked for while
// leaving all three deletable with the suite green.
describe("the Codex · weekly card can be switched off", () => {
  let client: typeof import("../src/webclient");
  beforeAll(async () => {
    client = await import("../src/webclient");
  });
  /**
   * A WORKING `localStorage`, which no test at this point in the file has: the
   * entry-seam describe above deletes the property in its `afterAll` (see its
   * `realLocalStorage` note — happy-dom installs storage in a `beforeAll`, so
   * the descriptor it captured at collection time was `undefined` and "restore"
   * means "remove"). Every later test runs on a storage-less origin, which the
   * render path survives by design (`pref.ts` swallows it) and which is useless
   * for asserting that a choice was persisted. Installed per test and removed
   * again, so nothing outside this block sees it.
   */
  let stored: Record<string, string>;
  beforeEach(() => {
    stored = {};
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => (Object.hasOwn(stored, k) ? stored[k]! : null),
        setItem: (k: string, v: string) => void (stored[k] = String(v)),
      },
    });
    // Module state, like the narration flag the file-level `beforeEach` resets:
    // a case that leaves the card off makes every later case here render three
    // columns, which reads as unrelated failures rather than as one.
    client.setCodexCard(true);
    // Same argument for the calibration draft: a case that leaves one behind
    // renders the Fable card with its form OPEN, and every later case looking
    // for the "enter Desktop %" link finds nothing.
    client.resetCalibrationDraft();
  });
  afterEach(() => {
    Reflect.deleteProperty(globalThis, "localStorage");
  });
  afterAll(() => {
    client.setCodexCard(true);
  });

  const NOW = Date.parse("2026-08-15T12:00:00.000Z");
  const DAY = 86_400_000;
  const RESET = NOW + 2 * DAY;
  /** A snapshot with a weekly window and no series — the flat-bar path. */
  function limitsWith(codex: Limits["codex"]): Limits {
    return {
      codex,
      snapshot: {
        host: "mini",
        capturedAt: new Date(NOW - 60_000).toISOString(),
        ageSeconds: 60,
        stale: false,
        modelId: "claude-opus-5",
        modelDisplay: "Opus 5",
        fiveHour: null,
        sevenDay: {
          usedPercentage: 40,
          usedPercentageFine: null,
          resetsAt: Math.round(RESET / 1000),
          resetsInSeconds: Math.round((RESET - NOW) / 1000),
          windowStartSec: Math.round((RESET - 7 * DAY) / 1000),
          estimate: null,
          pace: null,
        },
      },
      fable: {
        windowStart: new Date(RESET - 7 * DAY).toISOString(),
        alignedToLimit: true,
      },
    } as unknown as Limits;
  }

  /**
   * The shape the live payload actually has: stale, and days from its reset.
   * `resetsAt` is REAL-CLOCK relative, not NOW-relative: the card reads it
   * against `Date.now()`, and a fixed NOW that has slipped into the past made
   * every case here render the reset card while asserting on "54%".
   */
  const CODEX = {
    capturedAt: new Date(NOW - 4 * DAY).toISOString(),
    ageSeconds: 4 * 86_400,
    stale: true,
    usedPercentage: 54,
    resetsAt: Math.floor(Date.now() / 1000) + 2 * 86_400,
    resetsInSeconds: 2 * 86_400,
    windowMinutes: 7 * 24 * 60,
    planType: "plus",
    model: null,
    tokens: null,
  } as NonNullable<Limits["codex"]>;

  /** A week of hourly buckets — the weekly card's chart needs one to draw. */
  function series(): RecentModelSeries {
    const start = RESET - 7 * DAY;
    const n = Math.floor((NOW - start) / 3_600_000);
    return {
      bucketMinutes: 60,
      buckets: Array.from({ length: n }, (_, i) => ({
        start: new Date(start + i * 3_600_000).toISOString(),
        // BOTH families, for the reason the other series fixture in this file
        // spells out: the Fable card draws this same series through a model
        // filter, so pure-Opus spend leaves it a zero-cost week and no chart —
        // and "the charts survived the re-render" would then be one chart.
        models: {
          "claude-opus-5": { tokens: 1000, costUSD: 5 },
          "claude-fable-5": { tokens: 500, costUSD: 1 },
        },
        messages: 1,
        input: 0,
        output: 0,
        cacheRead: 0,
      })),
      models: [],
      window: "weekly",
      windowMinutes: Math.round((NOW - start) / 60_000),
      sinceIso: new Date(start).toISOString(),
      generatedAt: new Date(NOW).toISOString(),
    } as unknown as RecentModelSeries;
  }

  /** happy-dom's viewport, which is what `phoneViewport()`'s query reads. */
  const setWidth = (px: number): void => {
    (
      window as unknown as { happyDOM: { setViewport: (v: { width: number }) => void } }
    ).happyDOM.setViewport({ width: px });
  };

  const labels = (panel: HTMLElement) =>
    [...panel.querySelectorAll<HTMLElement>(".limit-label")].map((n) => n.textContent);
  // SCOPED TO THE META LINE, not to the panel: "inside the meta line rather
  // than as a third child of the head" is the placement two comments call
  // load-bearing (`.limits-head` is `space-between`), and a panel-wide query
  // cannot tell a switch that moved out of it from one that did not.
  const switchIn = (panel: HTMLElement) =>
    panel.querySelector<HTMLButtonElement>(".limits-head > .sub .limits-toggle");
  const cardNamed = (panel: HTMLElement, label: string) =>
    [...panel.querySelectorAll<HTMLElement>(".limit-card")].find(
      (c) => c.querySelector(".limit-label")?.textContent === label,
    )!;
  const openCards = (panel: HTMLElement) =>
    [...panel.querySelectorAll<HTMLElement>(".limit-card[data-open]")].map(
      (c) => c.querySelector(".limit-label")?.textContent,
    );

  test("ON by default: a fourth column, and a switch that says which way it is", () => {
    const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    expect(labels(panel)).toEqual([
      "5-hour session",
      "Fable 5 this week",
      "Weekly · all models",
      "Codex · weekly",
    ]);
    // The grid class and the card are one decision: four columns declared with
    // three cards in them leaves a 1fr hole where the fourth was.
    expect(panel.classList.contains("has-codex")).toBe(true);
    expect(switchIn(panel)!.textContent).toBe("codex on");
    expect(switchIn(panel)!.title).toContain("hide the Codex");
    // The state is in the label, which is no state at all to a screen reader.
    expect(switchIn(panel)!.getAttribute("aria-pressed")).toBe("true");
  });

  test("the 5-hour card names the Ultra plan only when the server reports no window", () => {
    const base = limitsWith(CODEX);
    const render = (fiveHourReported: boolean | undefined) =>
      cardNamed(
        client.renderLimits(
          { ...base, snapshot: { ...base.snapshot!, fiveHourReported } } as Limits,
          null,
        ) as HTMLElement,
        "5-hour session",
      ).querySelector(".limit-note")?.textContent;
    expect(render(false)).toBe("No 5-hour limit on Ultra");
    // A reported window that has merely expired ships fiveHour: null too.
    expect(render(true)).toBeUndefined();
    // A payload from an older server says nothing.
    expect(render(undefined)).toBeUndefined();
  });

  test("OFF: no column, no `has-codex`, and the switch is still there", () => {
    client.setCodexCard(false);
    const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    expect(labels(panel)).toEqual([
      "5-hour session",
      "Fable 5 this week",
      "Weekly · all models",
    ]);
    expect(panel.classList.contains("has-codex")).toBe(false);
    // THE SWITCH SURVIVES ITS OWN OFF STATE. It is the only control that can
    // bring the card back, so a switch gated on the card — the obvious reading
    // of "hide the Codex UI" — would be a one-way door.
    expect(switchIn(panel)!.textContent).toBe("codex off");
    expect(switchIn(panel)!.title).toContain("show Codex");
    expect(switchIn(panel)!.getAttribute("aria-pressed")).toBe("false");
  });

  test("both Codex windows share the toggle, including five-hour-only snapshots", () => {
    const limits = limitsWith(CODEX);
    limits.codexFiveHour = { ...CODEX, usedPercentage: 31, windowMinutes: 300 };
    const panel = client.renderLimits(limits, null) as HTMLElement;
    expect(labels(panel).slice(-2)).toEqual(["Codex · 5-hour session", "Codex · weekly"]);
    expect(panel.classList.contains("has-codex-both")).toBe(true);
    expect(cardNamed(panel, "Codex · 5-hour session").querySelector(".limit-pct")!.textContent)
      .toBe("31% used");
    expect(cardNamed(panel, "Codex · weekly").querySelector(".limit-pct")!.textContent)
      .toBe("54% used");
    limits.codex = null;
    const fiveOnly = client.renderLimits(limits, null) as HTMLElement;
    expect(labels(fiveOnly)).toContain("Codex · 5-hour session");
    expect(switchIn(fiveOnly)).not.toBeNull();
    client.setCodexCard(false);
    const hidden = client.renderLimits(limits, null) as HTMLElement;
    expect(labels(hidden)).not.toContain("Codex · 5-hour session");
    expect(hidden.classList.contains("has-codex")).toBe(false);
    expect(switchIn(hidden)).not.toBeNull();
  });

  // Real-clock relative: the card reads `resetsAt` against `Date.now()`, and
  // `resetsInSeconds` is left at the stale positive value a payload captured
  // before the reset carries, so only the clock read can see the reset.
  test("a window past its reset reads 'window reset', not a current percentage", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const limits = limitsWith({
      ...CODEX,
      usedPercentage: 8,
      resetsAt: nowSec - 3 * 3600,
      resetsInSeconds: 120,
    });
    limits.codexFiveHour = {
      ...CODEX,
      usedPercentage: 48,
      windowMinutes: 300,
      resetsAt: nowSec - 5 * 60,
      resetsInSeconds: 0,
    };
    const panel = client.renderLimits(limits, null) as HTMLElement;
    for (const [label, pct, ago] of [
      ["Codex · 5-hour session", 48, "5m ago"],
      ["Codex · weekly", 8, "3h ago"],
    ] as const) {
      const card = cardNamed(panel, label);
      expect(card.querySelector(".limit-reset")!.textContent).toBe("window reset");
      expect(card.textContent).not.toContain("resets now");
      const big = card.querySelector(".limit-pct")!;
      expect(big.classList.contains("muted")).toBe(true);
      expect(big.textContent).toBe(`${pct}% last`);
      // An EMPTY track, not no track: the number column keeps its bar row.
      expect(card.querySelector(".limit-track")).not.toBeNull();
      expect(card.querySelector(".limit-fill")).toBeNull();
      expect(card.querySelector(".limit-note")!.textContent).toBe(
        `window reset ${ago} · last reading ${pct}% before it`,
      );
    }
  });

  test("exactly at resetsAt the window reads as reset; a millisecond before, as live", () => {
    const resetSec = 1_800_000_000;
    const limits = limitsWith({ ...CODEX, resetsAt: resetSec, resetsInSeconds: 0 });
    const now = spyOn(Date, "now");
    try {
      now.mockReturnValue(resetSec * 1000);
      const at = cardNamed(client.renderLimits(limits, null) as HTMLElement, "Codex · weekly");
      expect(at.querySelector(".limit-reset")!.textContent).toBe("window reset");
      expect(at.querySelector(".limit-pct")!.textContent).toBe("54% last");
      now.mockReturnValue(resetSec * 1000 - 1);
      const before = cardNamed(client.renderLimits(limits, null) as HTMLElement, "Codex · weekly");
      expect(before.querySelector(".limit-reset")!.textContent).toBe("resets now");
      expect(before.querySelector(".limit-pct")!.textContent).toBe("54% used");
    } finally {
      now.mockRestore();
    }
  });

  test("a window not yet reset keeps the countdown and the live percentage", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const panel = client.renderLimits(
      limitsWith({ ...CODEX, resetsAt: nowSec + 2 * 86_400, resetsInSeconds: 2 * 86_400 }),
      null,
    ) as HTMLElement;
    const card = cardNamed(panel, "Codex · weekly");
    expect(card.querySelector(".limit-reset")!.textContent).toBe("resets 2d 0h");
    const big = card.querySelector(".limit-pct")!;
    expect(big.classList.contains("muted")).toBe(false);
    expect(big.textContent).toBe("54% used");
    expect(card.querySelector(".limit-fill")).not.toBeNull();
    expect(card.textContent).not.toContain("window reset");
  });

  test("no Codex on the machine: no card and no switch to offer", () => {
    const panel = client.renderLimits(limitsWith(null), null) as HTMLElement;
    expect(labels(panel)).not.toContain("Codex · weekly");
    expect(switchIn(panel)).toBeNull();
  });

  test("the click swaps the panel in place, and the choice is persisted", () => {
    const panel = client.renderLimits(limitsWith(CODEX), series()) as HTMLElement;
    document.body.append(panel);
    // The chart the INJECTED series draws — the seam `renderLimits`' own note
    // says the second argument exists for. The re-render has to pass it on: a
    // handler that called `renderLimits(l)` would fall back to the module's
    // `weeklySeries` (null until the overview fetch runs) and quietly swap
    // every card's curve for its flat bar.
    const curves = (p: HTMLElement) => p.querySelectorAll("svg.when").length;
    expect(curves(panel)).toBeGreaterThan(0);
    click(switchIn(panel)!);
    // IN PLACE: the panel has no repaint hook of its own, so the handler
    // re-renders itself over the node in the document. The original object is
    // gone from the page and its replacement is what the reader now sees — the
    // assertion is on the DOCUMENT, not on the returned node, because a handler
    // that built a fresh panel and dropped it on the floor would pass any test
    // that only re-rendered.
    expect(panel.isConnected).toBe(false);
    const shown = document.body.querySelector<HTMLElement>(".limits-panel")!;
    expect(labels(shown)).not.toContain("Codex · weekly");
    expect(shown.classList.contains("has-codex")).toBe(false);
    expect(curves(shown)).toBeGreaterThan(0);
    expect(localStorage.getItem(client.CODEX_CARD_PREF)).toBe("0");

    // And back, from the switch on the panel that replaced it.
    click(switchIn(shown)!);
    const again = document.body.querySelector<HTMLElement>(".limits-panel")!;
    expect(labels(again)).toContain("Codex · weekly");
    expect(again.classList.contains("has-codex")).toBe(true);
    expect(localStorage.getItem(client.CODEX_CARD_PREF)).toBe("1");
  });

  test("the press keeps its own focus, so the next press goes somewhere", () => {
    // The rebuild removes the button mid-press. Measured before the fix:
    // activeElement went from the switch to `<body>`, and a keyboard reader's
    // second Enter did nothing at all — the way back was a tab from the top of
    // the page (the switch is ~28 stops in).
    const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    document.body.append(panel);
    const toggle = switchIn(panel)!;
    toggle.focus();
    expect(document.activeElement).toBe(toggle);

    click(toggle);
    const shown = document.body.querySelector<HTMLElement>(".limits-panel")!;
    expect(document.activeElement).toBe(switchIn(shown)!);
    // And the second press lands, which is the thing the reader actually lost.
    click(document.activeElement as HTMLElement);
    expect(labels(document.body.querySelector<HTMLElement>(".limits-panel")!)).toContain(
      "Codex · weekly",
    );
  });

  test("...but a press that had no focus does not acquire it", () => {
    // The CONDITION, not just the call. Refocusing unconditionally passes every
    // assertion above and is wrong on any engine where tapping a button leaves
    // `activeElement` on the body (iOS Safari): the reader touches a control
    // once and gets a focus ring plus a scroll jump they did not ask for.
    const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    document.body.append(panel);
    expect(document.activeElement).not.toBe(switchIn(panel)!);

    click(switchIn(panel)!);
    const shown = document.body.querySelector<HTMLElement>(".limits-panel")!;
    expect(labels(shown)).not.toContain("Codex · weekly"); // it still flipped
    expect(document.activeElement).not.toBe(switchIn(shown)!);
  });

  test("on a phone the carried-over rows are announced as open, not just drawn open", () => {
    // `aria-expanded` is set only under 560px (`phoneViewport()`), so the whole
    // ARIA half of the carry-over is invisible to every other case here — which
    // ran at happy-dom's 1024px default. Deleting those two lines left the
    // suite green: a VoiceOver reader would hear "collapsed" on two visibly
    // expanded rows, and the only gate would not notice.
    setWidth(393);
    try {
      const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
      document.body.append(panel);
      const aria = (p: HTMLElement) =>
        [...p.querySelectorAll<HTMLElement>(".limit-card")].map((c) => [
          c.querySelector(".limit-label")?.textContent,
          c.getAttribute("aria-expanded"),
        ]);
      click(cardNamed(panel, "5-hour session"));
      expect(aria(panel)).toEqual([
        ["5-hour session", "true"],
        ["Fable 5 this week", "false"],
        ["Weekly · all models", "true"],
        ["Codex · weekly", "false"],
      ]);

      click(switchIn(panel)!);
      const shown = document.body.querySelector<HTMLElement>(".limits-panel")!;
      expect(aria(shown)).toEqual([
        ["5-hour session", "true"],
        ["Fable 5 this week", "false"],
        ["Weekly · all models", "true"],
      ]);
    } finally {
      setWidth(1024);
    }
  });

  // "the stored value is READ at load, not merely written" LIVES IN
  // `test/webclient-fresh.test.ts`, and its absence from this block is
  // deliberate. It takes a second instance of `webclient.ts` through an
  // `import("…?codexPrefRead=1")`, and Bun's coverage files that instance as a
  // second module under the same path without merging the two: an instance that
  // only evaluates its top level dragged `src/webclient.ts` to 6.12% lines for
  // this whole suite. In its own file it costs its own process instead.

  test("the weekly card is the one that starts open, Codex or no Codex", () => {
    // BY NAME, not by position. `openable.at(-1)` made this the CODEX card
    // whenever Codex was present — so the phone strip opened by default onto
    // the one reading nothing refreshes, and the switch moved which row that
    // was on every press.
    expect(openCards(client.renderLimits(limitsWith(CODEX), null) as HTMLElement)).toEqual([
      "Weekly · all models",
    ]);
    expect(openCards(client.renderLimits(limitsWith(null), null) as HTMLElement)).toEqual([
      "Weekly · all models",
    ]);
  });

  test("a flip keeps the rows the reader had tapped open", () => {
    // The rebuild is the whole mechanism, so everything the reader had done to
    // the strip is on the floor unless it is carried across. On a phone that is
    // the reading position: tap two rows open, hide a column you do not use,
    // and both rows collapse under you.
    const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    document.body.append(panel);
    // Through the real delegated listener, not `setAttribute` — the tap path is
    // what a reader has, and it is the thing that must survive.
    click(cardNamed(panel, "5-hour session"));
    click(cardNamed(panel, "Weekly · all models")); // the default-open one, closed
    expect(openCards(panel)).toEqual(["5-hour session"]);

    click(switchIn(panel)!);
    const shown = document.body.querySelector<HTMLElement>(".limits-panel")!;
    expect(openCards(shown)).toEqual(["5-hour session"]);
  });

  /**
   * What the 60s overview refresh does to this panel, which is the same rebuild
   * from a different caller: `renderRoute` builds a whole new one and drops it
   * over the one on screen. Driven here rather than through `mount()` because
   * the entry seam's `/api/limits` carries no snapshot and therefore no cards —
   * the tick's own wiring is pinned in that block, on the focus it keeps.
   */
  const backgroundRebuild = (panel: HTMLElement, l: Limits): HTMLElement => {
    // BUILT WHILE THE OLD ONE IS STILL ON SCREEN. That order is the mechanism,
    // not an incidental: the open set is read off the connected panel, so a
    // caller that detached first would carry nothing and this test would be
    // asserting the default.
    const next = client.renderLimits(l, null) as HTMLElement;
    panel.replaceWith(next);
    return next;
  };

  test("a background rebuild keeps the rows the reader tapped open", () => {
    // Measured over CDP at 393x852 before the fix: open cards were
    // ["5-hour session", "Weekly · all models"] before the tick and
    // ["Weekly · all models"] — the DEFAULT — seventy seconds later. Every tap
    // on this strip lives in the DOM and nowhere else.
    const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    document.body.append(panel);
    click(cardNamed(panel, "5-hour session"));
    click(cardNamed(panel, "Weekly · all models")); // the default-open one, closed
    expect(openCards(panel)).toEqual(["5-hour session"]);

    const next = backgroundRebuild(panel, limitsWith(CODEX));
    expect(openCards(next)).toEqual(["5-hour session"]);
    // AND AGAIN, because the carry-over reads the DOM: a second tick must carry
    // what the first one carried, not fall back to the default once the panel
    // the reader actually tapped is off the page.
    expect(openCards(backgroundRebuild(next, limitsWith(CODEX)))).toEqual(["5-hour session"]);
  });

  test("...and on a phone announces the carried rows, not just draws them", () => {
    // `aria-expanded` is set only under 560px, so this half of the carry-over is
    // invisible to every case here that runs at happy-dom's 1024px default.
    setWidth(393);
    try {
      const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
      document.body.append(panel);
      click(cardNamed(panel, "Codex · weekly"));
      const next = backgroundRebuild(panel, limitsWith(CODEX));
      expect(
        [...next.querySelectorAll<HTMLElement>(".limit-card")].map((c) => [
          c.querySelector(".limit-label")?.textContent,
          c.getAttribute("aria-expanded"),
        ]),
      ).toEqual([
        ["5-hour session", "false"],
        ["Fable 5 this week", "false"],
        ["Weekly · all models", "true"],
        ["Codex · weekly", "true"],
      ]);
    } finally {
      setWidth(1024);
    }
  });

  test("a panel that is not on the page carries nothing — the default stands", () => {
    // The other half of the condition, and the one that keeps the first paint
    // right: a detached previous panel is not what the reader is looking at.
    const detached = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    click(cardNamed(detached, "5-hour session")); // opened, but never on screen
    expect(openCards(detached)).toEqual(["5-hour session", "Weekly · all models"]);
    expect(openCards(client.renderLimits(limitsWith(CODEX), null) as HTMLElement)).toEqual([
      "Weekly · all models",
    ]);
  });

  const calInput = (root: ParentNode): HTMLInputElement | null =>
    root.querySelector<HTMLInputElement>(".cal-input");
  const calLink = (root: ParentNode): HTMLElement =>
    [...root.querySelectorAll("a")].find((a) => a.textContent === "enter Desktop %")!;
  const calBtn = (root: ParentNode, text: string): HTMLElement =>
    [...root.querySelectorAll<HTMLButtonElement>("button.cal-btn")].find(
      (b) => b.textContent === text,
    )!;

  // --- where the control LIVES ----------------------------------------------
  //
  // Every calibration test above and below runs on `limitsWith`, whose fable
  // block carries NO estimate — so all of them exercise the plain-link corner
  // and none of them can see the estimate card at all. That is not an oversight
  // to leave standing: on the card the reader actually has, the opener is the
  // BADGE, and moving it there is what this pair of shapes exists for. Without
  // these four the whole change is invisible to a green suite.
  //
  // The estimate is the minimum `fableCard` needs to take its first branch: a
  // budget, a percentage and no pace (no chart either — this fixture ships no
  // series, so the flat-bar path draws).
  //
  // `source` AND `calibration` are set independently, because the server sets
  // them independently: `src/limits.ts` reads `source` off the week's `fit` and
  // `calibration.points` off its `points`, and `fitCalibration` returns null
  // with points present whenever the fit is refused — a lone reading under
  // `MIN_SINGLE_POINT_FIT_PCT` (10 %), or a corrupt one parsed away. So the
  // ordinary first calibration of a week, entered at 7 %, is `points: 1` with
  // `source: "config"`, and the user's own `data/fable-calibration.json` has
  // such a week. A fixture that derives one from the other cannot express it.
  const withEstimate = (
    calibration: Limits["fable"]["calibration"] = null,
    source: "config" | "calibrated" = "config",
  ): Limits => {
    const l = limitsWith(CODEX);
    l.fable = {
      ...l.fable,
      fableCostUSD: 40,
      fableTokens: 1000,
      costShare: 0.1,
      calibration,
      estimate: {
        budgetUSD: 400,
        offsetUSD: 0,
        source,
        estimatedUsedPercentage: 10,
        estimatedRemainingUSD: 360,
        pace: null,
      },
    } as unknown as Limits["fable"];
    return l;
  };
  const fableCardOf = (panel: HTMLElement) => cardNamed(panel, "Fable 5 weekly");
  const opener = (card: HTMLElement) =>
    card.querySelector<HTMLElement>(".limit-top .cal-wrap > a")!;

  test("on the estimate card the badge IS the opener — no link beside it", () => {
    // The measurement behind the shape (see `calibrateControl`): at 1440px with
    // the Codex card on, the corner holds 160.9px and a link plus the badge
    // needs 165.9, so the pair wrapped and the header grew a second line — the
    // exact misalignment moving the control out of the notes was meant to
    // remove.
    const card = fableCardOf(client.renderLimits(withEstimate(), null) as HTMLElement);
    const a = opener(card);
    // It is the badge, not a link that happens to sit where one would — and it
    // carries `cal-open`, which after this move is the ONLY selector giving the
    // control a pointer cursor and the only half of `a.badge.cal-open:hover`
    // that a rename could take with it. Dropping the class leaves a badge with
    // no signal whatsoever that it is a control, on desktop as well as touch,
    // and no layout to fail — so it is asserted here or it is not asserted.
    expect(a.classList.contains("badge")).toBe(true);
    expect(a.classList.contains("cal-open")).toBe(true);
    expect(a.textContent).toBe("estimated");
    // No second affordance anywhere on the card — a link ADDED next to the
    // badge is precisely the version that wrapped.
    expect([...card.querySelectorAll("a")].map((n) => n.textContent)).toEqual(["estimated"]);
    // The badge does not look like a control, so the title is what says it is
    // one. Its absence is a silent regression: everything still renders.
    expect(a.title).toContain("Claude Desktop");
  });

  test("...and the form opens in the corner, not in a note line", () => {
    // THE POINT OF THE MOVE, stated structurally because happy-dom cannot
    // measure the row it saves: the control is a child of `.limit-top`, which
    // every card draws in both states, and NOT of the note stack under the pace
    // verdict — the one line that made this column taller than its neighbours,
    // and (`.limit-card:not([data-open]) .limit-note`) the one a collapsed
    // phone card hides out from under an open form.
    const panel = client.renderLimits(withEstimate(), null) as HTMLElement;
    document.body.append(panel);
    const card = fableCardOf(panel);
    // Idle first — where a control left behind in the notes would still be.
    expect(card.querySelector(".limit-note .cal-wrap")).toBeNull();
    click(opener(card));
    expect(card.querySelector(".limit-top .cal-input")).not.toBeNull();
    expect(card.querySelector(".limit-note .cal-input")).toBeNull();
    // Cancel puts the badge back where the form was.
    click(calBtn(card, "Cancel"));
    expect(card.querySelector(".cal-input")).toBeNull();
    expect(opener(card).textContent).toBe("estimated");
  });

  test("the shape WITHOUT a badge keeps the full wording — it is the bootstrap", () => {
    // A fit alone can supply the budget (`src/limits.ts` takes
    // `fit?.budgetUSD ?? fableWeeklyBudgetUSD`), so this card is the only path
    // by which a reader with nothing configured ever reaches an estimate. It
    // cannot be the hidden affordance — and its corner is empty anyway.
    const card = cardNamed(
      client.renderLimits(limitsWith(CODEX), null) as HTMLElement,
      "Fable 5 this week",
    );
    const a = opener(card);
    expect(a.textContent).toBe("enter Desktop %");
    // Explicitly NOT a badge — that is the whole difference between the shapes.
    expect(a.classList.contains("badge")).toBe(false);
    // ...but it carries `cal-open` too: that class is what makes both openers
    // look clickable, and this shape is the one a phone reader can act on.
    expect(a.classList.contains("cal-open")).toBe(true);
  });

  const POINTS = { points: 3, lastAt: new Date(NOW - 7_200_000).toISOString(), lastPct: 97 };

  test("a fitted line reads 'calibrated', and its provenance is the hover", () => {
    // Two things at once, because one fixture produces both and neither had
    // coverage: the badge's OTHER string — the `est.source === "calibrated"`
    // branch — and the fact that "calibrated ×3 · last … (97%)", a visible
    // prefix on the old note line and wider than the corner it moved into,
    // rides along in the title rather than being dropped. On a touch device
    // that hover is unreachable; that cost is recorded on `fableCard` and was
    // taken deliberately, so what this pins is that the string still EXISTS.
    const card = fableCardOf(
      client.renderLimits(withEstimate(POINTS, "calibrated"), null) as HTMLElement,
    );
    expect(opener(card).textContent).toBe("calibrated");
    const t = opener(card).title;
    expect(t).toContain("calibrated ×3");
    expect(t).toContain("(97%)");
  });

  test("points WITHOUT a fit still say 'estimated' — the first day of a week", () => {
    // The state a fixture deriving one field from the other cannot express, and
    // the one a reader actually hits first: `fitCalibration` refuses a lone
    // reading under MIN_SINGLE_POINT_FIT_PCT, so `points` is 1-and-up while
    // `source` is still "config". The badge must follow the FIT (there is no
    // calibrated line yet) and the hover must still report the points.
    const card = fableCardOf(
      client.renderLimits(withEstimate(POINTS, "config"), null) as HTMLElement,
    );
    expect(opener(card).textContent).toBe("estimated");
    expect(opener(card).title).toContain("calibrated ×3");
  });

  test("a silent error span carries no child node — `.cal-err:empty` reads those", () => {
    // The rule that keeps a quiet form one line tall matches on CHILD NODES, so
    // this is the half a layout-free suite can still pin: with no error the span
    // must be childless, and after one it must not be. What it catches is the
    // building spelling — collapsing the ternary back to `el(…, draft.error)`
    // appends a zero-length text node and fails this line (mutation-checked).
    // What it does NOT catch, checked rather than assumed: `paintDraft`'s
    // `?? ""` fallback, because every caller assigns `calDraft.error` a string
    // first, so `?? " "` survives the suite — and is unreachable on the page for
    // the same reason, which is why it stays a fallback and not a finding.
    const panel = client.renderLimits(withEstimate(), null) as HTMLElement;
    document.body.append(panel);
    const card = fableCardOf(panel);
    click(opener(card));
    expect(card.querySelector(".cal-err")!.childNodes.length).toBe(0);

    const input = calInput(card)!;
    input.value = "250";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    click(calBtn(card, "Save")); // client-side rejection, no request
    expect(card.querySelector(".cal-err")!.childNodes.length).toBeGreaterThan(0);
    expect(card.querySelector(".cal-err")!.textContent).toContain("0–100");

    // ...and the keystroke that answers the complaint takes it off the page,
    // rather than leaving it for whatever rebuild comes next: in the corner a
    // stale message holds every card 20px taller until it goes.
    input.value = "97";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(card.querySelector(".cal-err")!.textContent).toBe("");
    expect(card.querySelector(".cal-err")!.childNodes.length).toBe(0);
  });

  test("a half-typed calibration comes back after a background rebuild", () => {
    // THE STATE THAT USED TO STOP THE CLOCK. The first fix deferred the refresh
    // while the form was open, and a review measured what that bought: a form
    // left open — or one whose Save FAILED, which leaves the input up — held the
    // whole dashboard at 0 requests for as long as it stood, with nothing on the
    // page to say so. Carried instead, so nothing is deferred and nothing
    // starves.
    const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    document.body.append(panel);
    click(calLink(panel));
    const input = calInput(panel)!;
    input.value = "61.5";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    const next = backgroundRebuild(panel, limitsWith(CODEX));
    expect(calInput(next)).not.toBeNull();
    expect(calInput(next)!.value).toBe("61.5");
    // …and again, because the draft is module state and a second tick must not
    // read it back off a page that no longer holds the form.
    expect(calInput(backgroundRebuild(next, limitsWith(CODEX)))!.value).toBe("61.5");
  });

  test("...without taking the keyboard from wherever the reader moved it", () => {
    // The reopened form must not take the keyboard: a reader who typed a number
    // and tabbed on would have the caret yanked back into it on every tick.
    // Putting it back when they DID leave it there is the page-wide restore's
    // job. Note this holds for TWO reasons and the test cannot tell them apart
    // — the `focus: false` argument, and the fact that a rebuild builds the
    // panel detached, where `focus()` does nothing anyway (see `edit`).
    const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    document.body.append(panel);
    click(calLink(panel));
    calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));
    const elsewhere = panel.querySelector<HTMLButtonElement>(".limits-toggle")!;
    elsewhere.focus();

    const next = backgroundRebuild(panel, limitsWith(CODEX));
    expect(calInput(next)).not.toBeNull();
    expect(document.activeElement).not.toBe(calInput(next));
  });

  test("Cancel and Escape end the draft, so the form does not come back", () => {
    const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    document.body.append(panel);

    click(calLink(panel));
    calInput(panel)!.value = "40";
    calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));
    click(calBtn(panel, "Cancel"));
    expect(calInput(backgroundRebuild(panel, limitsWith(CODEX)))).toBeNull();

    const back = document.body.querySelector<HTMLElement>(".limits-panel")!;
    click(calLink(back));
    calInput(back)!.value = "40";
    calInput(back)!.dispatchEvent(new Event("input", { bubbles: true }));
    calInput(back)!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(calInput(backgroundRebuild(back, limitsWith(CODEX)))).toBeNull();
  });

  test("an empty form is carried too — it is the reader's tap, not a stray node", () => {
    // The guard this replaced could not tell an empty form from a typed one and
    // starved on both. The carry does not need to: an empty form costs nothing
    // to rebuild and the reader keeps the thing they opened.
    const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    document.body.append(panel);
    click(calLink(panel));
    expect(calInput(panel)!.value).toBe("");
    expect(calInput(backgroundRebuild(panel, limitsWith(CODEX)))).not.toBeNull();
  });

  test("a rejected value keeps its complaint across a rebuild", () => {
    // The draft used to carry the VALUE alone. Press Save on an out-of-range
    // number, look away, and the tick handed back the rejected number with the
    // complaint deleted — which reads exactly like a value not yet submitted,
    // and equally like one that saved.
    const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    document.body.append(panel);
    click(calLink(panel));
    const input = calInput(panel)!;
    input.value = "250";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    click(calBtn(panel, "Save")); // client-side rejection, no request
    expect(panel.querySelector(".cal-err")!.textContent).toContain("0–100");

    const next = backgroundRebuild(panel, limitsWith(CODEX));
    expect(calInput(next)!.value).toBe("250");
    expect(next.querySelector(".cal-err")!.textContent).toContain("0–100");
  });

  test("...and the next keystroke clears it, because it answers the complaint", () => {
    const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    document.body.append(panel);
    click(calLink(panel));
    calInput(panel)!.value = "250";
    calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));
    click(calBtn(panel, "Save"));
    calInput(panel)!.value = "97";
    calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));
    expect(backgroundRebuild(panel, limitsWith(CODEX)).querySelector(".cal-err")!.textContent)
      .toBe("");
  });

  test("a save in flight cannot be submitted twice by a rebuild", () => {
    // `save.setAttribute("disabled")` lives on the NODE. A tick inside the one
    // to three seconds of a slow POST handed back a fresh, ENABLED Save with
    // the number still in the box — and a reader who pressed it again wrote two
    // calibration points to the production database from one reading.
    const real = globalThis.fetch;
    let posts = 0;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (String(input).includes("/api/limits/calibrate")) {
        posts++;
        return new Promise<Response>(() => {}); // in flight, forever
      }
      return Promise.resolve(new Response("{}", { headers: { "content-type": "application/json" } }));
    }) as typeof globalThis.fetch;
    try {
      const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
      document.body.append(panel);
      click(calLink(panel));
      calInput(panel)!.value = "61.5";
      calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));
      click(calBtn(panel, "Save"));
      expect(posts).toBe(1);

      // The rebuild that lands mid-flight: the value comes back, and so does
      // the disabled Save — and pressing it anyway is refused by the flag,
      // which is the half that does not depend on the attribute.
      const next = backgroundRebuild(panel, limitsWith(CODEX));
      expect(calInput(next)!.value).toBe("61.5");
      expect(calBtn(next, "Save").hasAttribute("disabled")).toBe(true);
      calBtn(next, "Save").removeAttribute("disabled"); // as a stale rebuild would
      click(calBtn(next, "Save"));
      expect(posts).toBe(1);
    } finally {
      globalThis.fetch = real;
    }
  });

  test("a keystroke while a save is in flight is not a second submit", () => {
    // The re-entry guard reads the draft's in-flight id, and `oninput` used to
    // write a bare `submitting: false` — so one character typed during the one
    // to three seconds of a POST re-armed Enter. Measured on the live page as
    // two POSTs from one reading, which is two calibration points in the
    // production database.
    const real = globalThis.fetch;
    let posts = 0;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (String(input).includes("/api/limits/calibrate")) {
        posts++;
        return new Promise<Response>(() => {});
      }
      return Promise.resolve(new Response("{}", { headers: { "content-type": "application/json" } }));
    }) as typeof globalThis.fetch;
    try {
      const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
      document.body.append(panel);
      click(calLink(panel));
      const input = calInput(panel)!;
      input.value = "61.5";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      click(calBtn(panel, "Save"));
      expect(posts).toBe(1);

      input.value = "61.6"; // a correction, mid-flight
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(posts).toBe(1);
      // …and the rebuild the tick brings still knows a save is in flight.
      expect(calBtn(backgroundRebuild(panel, limitsWith(CODEX)), "Save").hasAttribute("disabled"))
        .toBe(true);
    } finally {
      globalThis.fetch = real;
    }
  });

  test("a save that fails AFTER Cancel does not resurrect the form", () => {
    // The rejection can land seconds after the reader dismissed the form. The
    // unconditional catch re-armed the draft, so the next tick re-opened a form
    // they had already walked away from, carrying an error about it.
    const real = globalThis.fetch;
    let reject: (() => void) | null = null;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (String(input).includes("/api/limits/calibrate"))
        return new Promise<Response>((res) => {
          reject = () => res(new Response(JSON.stringify({ error: "boom" }), { status: 500 }));
        });
      return Promise.resolve(new Response("{}", { headers: { "content-type": "application/json" } }));
    }) as typeof globalThis.fetch;
    const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    document.body.append(panel);
    click(calLink(panel));
    calInput(panel)!.value = "61.5";
    calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));
    click(calBtn(panel, "Save"));
    click(calBtn(panel, "Cancel"));
    expect(calInput(panel)).toBeNull();

    return Promise.resolve()
      .then(() => reject!())
      .then(() => new Promise((r) => setTimeout(r, 10)))
      .then(() => {
        expect(calInput(backgroundRebuild(panel, limitsWith(CODEX)))).toBeNull();
      })
      .finally(() => {
        globalThis.fetch = real;
      });
  });

  test("a save that SUCCEEDS after Cancel does not discard the reading typed since", () => {
    // The failure path learned to ask whose draft it is; the success path had
    // not. A reader who decides a slow save has hung, cancels, re-opens and
    // types the number they actually mean loses it the moment the abandoned
    // POST returns 200 — and the value written to the database is the one they
    // walked away from, with nothing on screen to say so.
    const real = globalThis.fetch;
    let land: (() => void) | null = null;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (String(input).includes("/api/limits/calibrate"))
        return new Promise<Response>((res) => {
          land = () =>
            res(
              new Response(JSON.stringify(limitsWith(CODEX)), {
                headers: { "content-type": "application/json" },
              }),
            );
        });
      return Promise.resolve(
        new Response(JSON.stringify({ weeks: [] }), {
          headers: { "content-type": "application/json" },
        }),
      );
    }) as typeof globalThis.fetch;
    const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    document.body.append(panel);
    click(calLink(panel));
    calInput(panel)!.value = "61.5";
    calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));
    click(calBtn(panel, "Save"));
    click(calBtn(panel, "Cancel"));
    click(calLink(panel));
    calInput(panel)!.value = "88";
    calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));

    return Promise.resolve()
      .then(() => land!())
      .then(() => new Promise((r) => setTimeout(r, 20)))
      .then(() => {
        // The reader's own reading is still there, on screen and in the draft.
        expect(calInput(panel)!.value).toBe("88");
        expect(calInput(backgroundRebuild(panel, limitsWith(CODEX)))!.value).toBe("88");
      })
      .finally(() => {
        globalThis.fetch = real;
      });
  });

  test("two saves in flight: the abandoned one cannot answer for the live one", () => {
    // Cancel clears the in-flight marker, so the reader who decides a slow save
    // has hung and starts another has TWO POSTs open — and with a boolean
    // marker the first one's rejection answered for the second. Measured: the
    // new reading was written to the database by POST #2, and the reader was
    // shown POST #1's error with Save re-enabled, so the obvious next press
    // wrote a third calibration point for one reading.
    const real = globalThis.fetch;
    const settle: { fail?: () => void; land?: () => void } = {};
    let posts = 0;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (String(input).includes("/api/limits/calibrate")) {
        const n = ++posts;
        return new Promise<Response>((res) => {
          if (n === 1)
            settle.fail = () =>
              res(new Response(JSON.stringify({ error: "boom" }), { status: 500 }));
          else
            settle.land = () =>
              res(
                new Response(JSON.stringify(limitsWith(CODEX)), {
                  headers: { "content-type": "application/json" },
                }),
              );
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ weeks: [] }), {
          headers: { "content-type": "application/json" },
        }),
      );
    }) as typeof globalThis.fetch;
    const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    document.body.append(panel);
    click(calLink(panel));
    calInput(panel)!.value = "61.5";
    calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));
    click(calBtn(panel, "Save")); // #1, and it will be abandoned
    click(calBtn(panel, "Cancel"));
    click(calLink(panel));
    calInput(panel)!.value = "88";
    calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));
    click(calBtn(panel, "Save")); // #2, the one the reader is waiting on
    expect(posts).toBe(2);

    return Promise.resolve()
      .then(() => settle.fail!())
      .then(() => new Promise((r) => setTimeout(r, 10)))
      .then(() => {
        // The abandoned failure says nothing: no error, and the save the reader
        // IS waiting on is still marked in flight.
        expect(panel.querySelector(".cal-err")!.textContent).toBe("");
        expect(calBtn(panel, "Save").hasAttribute("disabled")).toBe(true);
        settle.land!();
      })
      .then(() => new Promise((r) => setTimeout(r, 20)))
      .then(() => {
        // …and its success closes the form, which is how the reader learns the
        // 88 they typed is the number that landed.
        expect(calInput(backgroundRebuild(panel, limitsWith(CODEX)))).toBeNull();
      })
      .finally(() => {
        globalThis.fetch = real;
      });
  });

  test("...and an abandoned save that SUCCEEDS first does not close the live one", () => {
    // The mirror of the case above, and the one that keeps the success guard an
    // identity rather than "is a save in flight": POST #1 was abandoned but
    // lands 200 while #2 is still going. Clearing the draft on it closes the
    // form under the reader with their reading still unsent, and the card
    // redraws from the abandoned response as if that were the number they
    // confirmed.
    const real = globalThis.fetch;
    const settle: { first?: () => void } = {};
    let posts = 0;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (String(input).includes("/api/limits/calibrate")) {
        const n = ++posts;
        return new Promise<Response>((res) => {
          if (n === 1)
            settle.first = () =>
              res(
                new Response(JSON.stringify(limitsWith(CODEX)), {
                  headers: { "content-type": "application/json" },
                }),
              );
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ weeks: [] }), {
          headers: { "content-type": "application/json" },
        }),
      );
    }) as typeof globalThis.fetch;
    const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    document.body.append(panel);
    click(calLink(panel));
    calInput(panel)!.value = "61.5";
    calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));
    click(calBtn(panel, "Save"));
    click(calBtn(panel, "Cancel"));
    click(calLink(panel));
    calInput(panel)!.value = "88";
    calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));
    click(calBtn(panel, "Save"));
    expect(posts).toBe(2);

    return Promise.resolve()
      .then(() => settle.first!())
      .then(() => new Promise((r) => setTimeout(r, 20)))
      .then(() => {
        // The reader is still waiting on their own save, with their own number.
        expect(calInput(panel)!.value).toBe("88");
        expect(calInput(backgroundRebuild(panel, limitsWith(CODEX)))!.value).toBe("88");
      })
      .finally(() => {
        globalThis.fetch = real;
      });
  });

  test("a stale response does not repaint the card over the live one's", () => {
    // Everything after the POST in `submitCalibration` writes shared page state
    // — the limits payload, both series, the history — and two POSTs can be
    // open. Ungated, the LAST arrival won: measured on the running dashboard as
    // the Fable card reverting from `calibrated ×9` to `calibrated ×1` when the
    // abandoned save's 200 landed second.
    //
    // Counted in REQUESTS, because that is where the write is observable from
    // here: a response that wins issues the three refetches, a superseded one
    // issues none.
    const real = globalThis.fetch;
    const settle: Record<number, () => void> = {};
    let posts = 0;
    let gets = 0;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/limits/calibrate")) {
        const n = ++posts;
        return new Promise<Response>((res) => {
          settle[n] = () =>
            res(
              new Response(JSON.stringify(limitsWith(CODEX)), {
                headers: { "content-type": "application/json" },
              }),
            );
        });
      }
      gets++;
      return Promise.resolve(
        new Response(JSON.stringify({ weeks: [] }), {
          headers: { "content-type": "application/json" },
        }),
      );
    }) as typeof globalThis.fetch;
    const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    document.body.append(panel);
    click(calLink(panel));
    calInput(panel)!.value = "61.5";
    calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));
    click(calBtn(panel, "Save")); // #1 — abandoned below
    click(calBtn(panel, "Cancel"));
    click(calLink(panel));
    calInput(panel)!.value = "88";
    calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));
    click(calBtn(panel, "Save")); // #2 — the live one
    expect(posts).toBe(2);

    return Promise.resolve()
      .then(() => settle[2]!()) // the live save lands first…
      .then(() => new Promise((r) => setTimeout(r, 20)))
      .then(() => {
        expect(gets).toBeGreaterThan(0); // it painted
        const afterLive = gets;
        settle[1]!(); // …and the abandoned one arrives afterwards
        return new Promise((r) => setTimeout(r, 20)).then(() => {
          expect(gets).toBe(afterLive); // it painted nothing
        });
      })
      .finally(() => {
        globalThis.fetch = real;
      });
  });

  test("a save that failed does not bar the older one that actually landed", () => {
    // THE WATERMARK ONLY MOVES ON A WIN, and a failure never reaches it — so
    // when the live save 500s and the abandoned one's 200 arrives afterwards,
    // that 200 is the only real server state there is and it must paint. The
    // shape matters because the two counters now sit side by side in one
    // closure: `wins()` comparing against the ISSUED id instead of the APPLIED
    // one passes every other test in this file and silently discards this
    // response — the point landed, the card never shows it, and the reader has
    // just been told the save failed.
    const real = globalThis.fetch;
    const settle: Record<number, (ok: boolean) => void> = {};
    let posts = 0;
    let gets = 0;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (String(input).includes("/api/limits/calibrate")) {
        const n = ++posts;
        return new Promise<Response>((res) => {
          settle[n] = (ok: boolean) =>
            res(
              ok
                ? new Response(JSON.stringify(limitsWith(CODEX)), {
                    headers: { "content-type": "application/json" },
                  })
                : new Response(JSON.stringify({ error: "boom" }), { status: 500 }),
            );
        });
      }
      gets++;
      return Promise.resolve(
        new Response(JSON.stringify({ weeks: [] }), {
          headers: { "content-type": "application/json" },
        }),
      );
    }) as typeof globalThis.fetch;
    const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    document.body.append(panel);
    click(calLink(panel));
    calInput(panel)!.value = "61.5";
    calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));
    click(calBtn(panel, "Save")); // #1 — abandoned, and it will SUCCEED
    click(calBtn(panel, "Cancel"));
    click(calLink(panel));
    calInput(panel)!.value = "88";
    calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));
    click(calBtn(panel, "Save")); // #2 — the live one, and it will FAIL
    expect(posts).toBe(2);

    return Promise.resolve()
      .then(() => settle[2]!(false))
      .then(() => new Promise((r) => setTimeout(r, 20)))
      .then(() => {
        expect(panel.querySelector(".cal-err")!.textContent).toContain("boom");
        const afterFailure = gets;
        settle[1]!(true);
        return new Promise((r) => setTimeout(r, 20)).then(() => {
          // The older 200 wins, because nothing newer ever landed.
          expect(gets).toBeGreaterThan(afterFailure);
        });
      })
      .finally(() => {
        globalThis.fetch = real;
      });
  });

  test("a save left in flight by a navigation does not answer for the next one", () => {
    // `resetCalibrationDraft` is what a route change calls, so a save can still
    // be running when the reader comes back and starts another — two POSTs
    // again, this time separated by a navigation rather than by Cancel.
    //
    // WHAT THIS DOES NOT PIN, said plainly because the test used to claim it:
    // the ids never restarting. A review measured that rewinding them passes
    // this case anyway, and that both halves of the rewind are invisible to the
    // whole suite (one aliases ids; the other discards every ordinary save in
    // silence). That invariant is held by SCOPE instead — `calSubmit` is a
    // closure with no binding to rewind — which is why there is no test for it
    // here and should not be one pretending to be.
    const real = globalThis.fetch;
    const settle: Record<number, () => void> = {};
    let posts = 0;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (String(input).includes("/api/limits/calibrate")) {
        const n = ++posts;
        return new Promise<Response>((res) => {
          settle[n] = () =>
            res(
              new Response(JSON.stringify(limitsWith(CODEX)), {
                headers: { "content-type": "application/json" },
              }),
            );
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ weeks: [] }), {
          headers: { "content-type": "application/json" },
        }),
      );
    }) as typeof globalThis.fetch;
    const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    document.body.append(panel);
    click(calLink(panel));
    calInput(panel)!.value = "61.5";
    calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));
    click(calBtn(panel, "Save")); // in flight when the reader leaves

    client.resetCalibrationDraft(); // what leaving the overview does
    const back = backgroundRebuild(panel, limitsWith(CODEX));
    expect(calInput(back)).toBeNull();
    click(calLink(back));
    calInput(back)!.value = "88";
    calInput(back)!.dispatchEvent(new Event("input", { bubbles: true }));
    click(calBtn(back, "Save"));
    expect(posts).toBe(2);

    return Promise.resolve()
      .then(() => settle[1]!()) // the one from before the navigation
      .then(() => new Promise((r) => setTimeout(r, 20)))
      .then(() => {
        // The live save is still the live save: its form is open, still marked
        // in flight, and holding the reader's number.
        expect(calInput(back)!.value).toBe("88");
        expect(calBtn(back, "Save").hasAttribute("disabled")).toBe(true);
      })
      .finally(() => {
        globalThis.fetch = real;
      });
  });

  test("a mid-flight correction is what the failure comes back with", () => {
    // The catch used to read `input.value` off ITS OWN input, which a rebuild
    // may have detached — so a reader who corrected the number while the POST
    // flew got the OLD number back when it failed, and the next Save would have
    // submitted a value they had already replaced. The draft is the reading;
    // this closure's node is not.
    const real = globalThis.fetch;
    let reject: (() => void) | null = null;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (String(input).includes("/api/limits/calibrate"))
        return new Promise<Response>((res) => {
          reject = () => res(new Response(JSON.stringify({ error: "boom" }), { status: 500 }));
        });
      return Promise.resolve(new Response("{}", { headers: { "content-type": "application/json" } }));
    }) as typeof globalThis.fetch;
    const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    document.body.append(panel);
    click(calLink(panel));
    calInput(panel)!.value = "61.5";
    calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));
    click(calBtn(panel, "Save"));
    // The tick lands mid-flight: the form comes back, still in flight, and the
    // reader corrects the reading on the NEW input.
    const next = backgroundRebuild(panel, limitsWith(CODEX));
    calInput(next)!.value = "88";
    calInput(next)!.dispatchEvent(new Event("input", { bubbles: true }));

    return Promise.resolve()
      .then(() => reject!())
      .then(() => new Promise((r) => setTimeout(r, 10)))
      .then(() => {
        expect(calInput(next)!.value).toBe("88");
        expect(next.querySelector(".cal-err")!.textContent).toContain("boom");
        expect(calInput(backgroundRebuild(next, limitsWith(CODEX)))!.value).toBe("88");
      })
      .finally(() => {
        globalThis.fetch = real;
      });
  });

  test("...nor overwrite the reading the reader has typed since", () => {
    // Dismiss, re-open, type the CORRECT number — and only then does the old
    // POST fail. Writing this closure's stale `input.value` into the draft made
    // the next tick replace the number on screen with the old one, and the next
    // Save would have submitted a value nobody typed.
    const real = globalThis.fetch;
    let reject: (() => void) | null = null;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (String(input).includes("/api/limits/calibrate"))
        return new Promise<Response>((res) => {
          reject = () => res(new Response(JSON.stringify({ error: "boom" }), { status: 500 }));
        });
      return Promise.resolve(new Response("{}", { headers: { "content-type": "application/json" } }));
    }) as typeof globalThis.fetch;
    const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
    document.body.append(panel);
    click(calLink(panel));
    calInput(panel)!.value = "61.5";
    calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));
    click(calBtn(panel, "Save"));
    click(calBtn(panel, "Cancel"));
    click(calLink(panel));
    calInput(panel)!.value = "88";
    calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));

    return Promise.resolve()
      .then(() => reject!())
      .then(() => new Promise((r) => setTimeout(r, 10)))
      .then(() => {
        expect(calInput(panel)!.value).toBe("88");
        expect(calInput(backgroundRebuild(panel, limitsWith(CODEX)))!.value).toBe("88");
      })
      .finally(() => {
        globalThis.fetch = real;
      });
  });

  test("a failed save reaches the reader even when its own error span is gone", () => {
    // The rejection can land AFTER a rebuild, and then the span this closure
    // built is detached: writing the message there is writing it nowhere, and
    // pressing Save produced no feedback at all.
    const real = globalThis.fetch;
    let reject: (() => void) | null = null;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (String(input).includes("/api/limits/calibrate"))
        return new Promise<Response>((res) => {
          reject = () => res(new Response(JSON.stringify({ error: "boom" }), { status: 500 }));
        });
      return Promise.resolve(new Response("{}", { headers: { "content-type": "application/json" } }));
    }) as typeof globalThis.fetch;
    try {
      const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
      document.body.append(panel);
      click(calLink(panel));
      calInput(panel)!.value = "61.5";
      calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));
      click(calBtn(panel, "Save"));
      const detachedErr = panel.querySelector(".cal-err")!;

      const next = backgroundRebuild(panel, limitsWith(CODEX));
      expect(detachedErr.isConnected).toBe(false);
      return Promise.resolve()
        .then(() => reject!())
        .then(() => new Promise((r) => setTimeout(r, 10)))
        .then(() => {
          expect(next.querySelector(".cal-err")!.textContent).toContain("boom");
          expect(calBtn(next, "Save").hasAttribute("disabled")).toBe(false);
        })
        .finally(() => {
          globalThis.fetch = real;
        });
    } catch (e) {
      globalThis.fetch = real;
      throw e;
    }
  });

  test("a snapshot arriving into a card-less panel still opens the weekly row", () => {
    // The panel `renderLimits` draws with no snapshot is a `.limits-panel` with
    // one sentence and ZERO cards. Its open set is an empty Set — which is
    // truthy — so the carry branch ran and left the whole strip collapsed the
    // minute the first snapshot landed. The first paint on a fresh machine, on
    // the phone layout that needs a row open to look alive.
    const cardless = client.renderLimits(
      { ...limitsWith(CODEX), snapshot: null } as unknown as Limits,
      null,
    ) as HTMLElement;
    document.body.append(cardless);
    expect(cardless.querySelectorAll(".limit-card").length).toBe(0);

    expect(openCards(backgroundRebuild(cardless, limitsWith(CODEX)))).toEqual([
      "Weekly · all models",
    ]);
  });
});

describe("the focus key a rebuild is restored from", () => {
  // `webshared.ts`, not the entry point: `chartwidth.ts` swaps a panel too and
  // must not import `webclient.ts`, so the pair lives where both can reach it.
  let shared: typeof import("../src/webshared");
  beforeAll(async () => {
    shared = await import("../src/webshared");
  });

  /** A row of buttons with no class at all — the window scale's own shape. */
  const bar = (labels: string[], cls = ""): HTMLElement => {
    const row = document.createElement("div");
    for (const text of labels) {
      const b = document.createElement("button");
      if (cls) b.className = cls;
      b.textContent = text;
      row.append(b);
    }
    document.body.append(row);
    return row;
  };
  const named = (root: HTMLElement, text: string): HTMLElement =>
    [...root.querySelectorAll("button")].find((b) => b.textContent === text)!;
  const idle = () =>
    document.activeElement === document.body || document.activeElement === null;

  test("an unambiguous label beats the position, so a shifted tree keeps the focus", () => {
    // THE CASE THE PAGE CANNOT STAGE. The window scale's eleven stops carry no
    // class (`windowButton`), so a key of tag+class+position says "the third
    // classless BUTTON in the document" — and anything earlier on the page
    // gaining one (a live panel that grew a row) moves that answer to a
    // DIFFERENT control. Landing the focus on the wrong button is worse than
    // dropping it, and it is silent.
    const first = bar(["1h", "3h", "6h"]);
    named(first, "6h").focus();
    const spot = shared.captureFocus();

    const next = bar(["new", "1h", "3h", "6h"]);
    first.remove();
    shared.restoreFocus(spot);
    expect(document.activeElement).toBe(named(next, "6h"));
  });

  test("...and the position carries the control that relabels itself", () => {
    // The other half, and the reason the label is not the whole key: the Codex
    // switch's press IS the rebuild, and the button it comes back as says the
    // opposite of what it said when the focus was captured.
    const first = bar(["codex on"], "limits-toggle");
    named(first, "codex on").focus();
    const spot = shared.captureFocus();

    const next = bar(["codex off"], "limits-toggle");
    first.remove();
    shared.restoreFocus(spot);
    expect(document.activeElement).toBe(named(next, "codex off"));
  });

  test("an AMBIGUOUS label falls to the position, and does not take the first match", () => {
    // The live panel's five `▾ more` buttons all read the same, so the label
    // cannot pick between them. A review mutated `named.length === 1` to
    // `>= 1` — every one of those readers would be thrown to the FIRST session's
    // control — and the whole suite stayed green.
    const first = bar(["▾ more", "▾ more", "▾ more"], "live-say-more");
    const second = [...first.querySelectorAll("button")][1]!;
    second.focus();
    const spot = shared.captureFocus();

    const next = bar(["▾ more", "▾ more", "▾ more"], "live-say-more");
    first.remove();
    shared.restoreFocus(spot);
    expect(document.activeElement).toBe([...next.querySelectorAll("button")][1]!);
  });

  test("...but refuses the position when the field changed size", () => {
    // A session ended between the two renders, so "the Nth `▾ more`" is a
    // DIFFERENT session's control. Dropping the focus is the honest answer;
    // moving it somewhere the reader did not put it is not.
    //
    // THE FIRST index, not the last: at the last one the shrunken list has no
    // such slot, `peers[nth]` is `undefined` and the focus is dropped whether
    // the refusal is there or not — which is exactly how a mutation of it
    // survived a round of this test.
    const first = bar(["▾ more", "▾ more", "▾ more"], "live-say-more");
    [...first.querySelectorAll("button")][0]!.focus();
    const spot = shared.captureFocus();

    const next = bar(["▾ more", "▾ more"], "live-say-more");
    first.remove();
    shared.restoreFocus(spot);
    expect(idle()).toBe(true);
    expect(document.activeElement).not.toBe([...next.querySelectorAll("button")][0]!);
  });

  test("a node that survived but LOST the focus is still restored", () => {
    // The early return is "still there AND still focused", and the second half
    // is not implied by the first: a rebuild can leave a node in place and
    // still take the keyboard off it (a blur, or `inert` under a modal). A
    // review mutated the condition down to `isConnected` alone and the whole
    // suite stayed green.
    const row = bar(["1h"]);
    const btn = named(row, "1h");
    btn.focus();
    const spot = shared.captureFocus();
    btn.blur();
    expect(idle()).toBe(true);

    shared.restoreFocus(spot);
    expect(document.activeElement).toBe(btn);
  });

  test("the label is bounded, so a whole panel's prose is not the key", () => {
    // `focusText` slices at 40 chars. Deleting the slice survived a mutation
    // pass: the key would then carry however much text a control wraps — a
    // whole session block for a card-shaped one — and two controls that differ
    // only past the fortieth character are ambiguous ON PURPOSE, because the
    // tail of a long label is the part that changes between renders.
    const long = (tail: string) => "a calibration point from the last window " + tail;
    const first = bar([long("one"), long("two")], "wordy");
    [...first.querySelectorAll("button")][1]!.focus();
    const spot = shared.captureFocus();
    expect(spot!.text.length).toBe(40);

    const next = bar([long("one"), long("two")], "wordy");
    first.remove();
    shared.restoreFocus(spot);
    // Ambiguous by design → the position answers, and it is the right one.
    expect(document.activeElement).toBe([...next.querySelectorAll("button")][1]!);
  });

  test("the restore asks not to scroll", () => {
    // Measured over CDP on the real page: a plain `focus()` from a scrolled
    // phone view jumps scrollY 1300 → 844, which is the whole limits strip
    // leaving the screen on the minute. happy-dom does not lay out or scroll,
    // so the OPTION is what a test can hold on to — the behaviour behind it is
    // in the acceptance run.
    const first = bar(["1h"]);
    named(first, "1h").focus();
    const spot = shared.captureFocus();
    const next = bar(["1h"]);
    first.remove();

    const target = named(next, "1h");
    const seen: unknown[] = [];
    const realFocus = target.focus.bind(target);
    target.focus = (opts?: unknown) => {
      seen.push(opts);
      realFocus();
    };
    shared.restoreFocus(spot);
    expect(seen).toEqual([{ preventScroll: true }]);
  });

  test("nothing focused, nothing captured — and nothing restored", () => {
    // The unattended page, which is the page the 60s refresh exists for. A
    // capture that returned a spot for `<body>` would hand the focus to some
    // arbitrary first element on every tick.
    bar(["1h", "3h"]);
    expect(idle()).toBe(true);
    expect(shared.captureFocus()).toBeNull();
    shared.restoreFocus(null);
    expect(idle()).toBe(true);
  });

  test("...and the root element counts as nothing focused too", () => {
    // `<html>` is what `document.activeElement` reports on a document whose
    // body has gone (and what some engines report before first paint). Without
    // this arm the capture returns a spot keyed `HTML|` and the restore hands
    // the keyboard to the root element on every tick.
    document.documentElement.focus();
    if (document.activeElement !== document.documentElement) {
      // happy-dom may decline to focus it at all, which is the same outcome.
      expect(shared.captureFocus()).toBeNull();
      return;
    }
    expect(shared.captureFocus()).toBeNull();
  });

  test("a control that genuinely went away leaves the focus where the browser put it", () => {
    const first = bar(["1h", "3h"]);
    named(first, "3h").focus();
    const spot = shared.captureFocus();
    first.remove(); // the panel emptied; there is no 3h in the new tree
    expect(() => shared.restoreFocus(spot)).not.toThrow();
    expect(idle()).toBe(true);
  });

  test("a repaint that did not take the focus leaves it exactly where it is", () => {
    // The live panel repaints six times a minute and most of those repaints do
    // not touch the focused control at all. A restore that runs anyway can MOVE
    // the keyboard: same key, same peer COUNT, different order — one session
    // ended above the reader's row and another started below it — and
    // `peers[nth]` is a sibling while their own control is still there.
    const row = document.createElement("div");
    const mk = (): HTMLElement => {
      const b = document.createElement("button");
      b.className = "live-say-more";
      b.textContent = "▾ more";
      row.append(b);
      return b;
    };
    const [first, mine, third] = [mk(), mk(), mk()];
    document.body.append(row);
    mine!.focus();
    const spot = shared.captureFocus();

    first!.remove(); // a session above ended…
    mk(); // …and one below started: three peers again, different order
    shared.restoreFocus(spot);
    expect(document.activeElement).toBe(mine);
    expect(document.activeElement).not.toBe(third);
  });

  test("a node whose tag name is not a valid selector is still found", () => {
    // `focusPeers` used to build a CSS TYPE SELECTOR out of `tagName`. Measured
    // in Chrome: the case worry that first justified the change is unfounded
    // (`foreignObject` matches either way), but a PREFIXED name does not merely
    // miss — `document.querySelectorAll("x:widget")` throws SyntaxError, inside
    // a repaint. The `*` scan has no such failure mode.
    //
    // happy-dom does not reproduce Chrome's selector engine, so what this holds
    // is that the scan finds a namespaced node by key at all; the throw itself
    // is in the acceptance run (`x:widget` → SyntaxError, `*` → found).
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const odd = document.createElementNS("http://example.com/ns", "x:widget");
    odd.setAttribute("class", "tl-label");
    svg.append(odd);
    document.body.append(svg);
    expect(shared.focusPeers("x:widget|tl-label")).toEqual([odd]);
  });
});

describe("a chart panel's relayout keeps the focus", () => {
  let chart: typeof import("../src/chartwidth");
  beforeAll(async () => {
    chart = await import("../src/chartwidth");
  });

  test("replaceChartPanel carries the focus onto the replacement", () => {
    // THE SWAP THAT RUNS AFTER EVERYONE ELSE HAS BEEN CAREFUL. `renderRoute`
    // restores the focus right after `app.replaceChildren` — and then the chart
    // observer's first callback, which is undebounced by design, replaces the
    // by-model panel a frame later and takes it straight back to `<body>`.
    // Traced on the running dashboard at 1440x900 across a real 60s tick, with
    // the focus on that panel's Expand button.
    const build = (): HTMLElement => {
      const panel = document.createElement("div");
      panel.className = "panel";
      const btn = document.createElement("button");
      btn.className = "expand-btn";
      btn.textContent = "⤢ Expand";
      panel.append(btn);
      return panel;
    };
    const panel = build();
    document.body.append(panel);
    const before = panel.querySelector<HTMLButtonElement>(".expand-btn")!;
    before.focus();
    expect(document.activeElement).toBe(before);

    const next = build();
    chart.replaceChartPanel(panel, next);
    expect(before.isConnected).toBe(false);
    expect(document.activeElement).toBe(next.querySelector(".expand-btn"));
  });
});

// --- the five-hour card's hour grid ------------------------------------------
describe("whenChart's hour grid", () => {
  let limits: typeof import("../src/limitspanel");
  beforeAll(async () => {
    limits = await import("../src/limitspanel");
  });

  const HOUR = 3_600_000;
  // A five-hour window that opens ten minutes before a LOCAL hour boundary —
  // built through the local clock rather than from a UTC literal, so the same
  // arithmetic holds in a half-hour zone (Asia/Kolkata is UTC+05:30, where
  // epoch-aligned hours are half past the local hour).
  const anchor = new Date(Date.parse("2026-08-06T09:00:00.000Z"));
  anchor.setMinutes(50, 0, 0);
  const START = anchor.getTime();
  const RESET = START + 5 * HOUR;
  const NOW = START + 3 * HOUR;

  function chart(axis: "day" | "hour"): HTMLElement {
    const series = {
      bucketMinutes: 15,
      buckets: Array.from({ length: 12 }, (_, i) => ({
        start: new Date(START + i * 15 * 60_000).toISOString(),
        models: { "claude-opus-5": { tokens: 1000, costUSD: 5 } },
        messages: 1,
        input: 0,
        output: 0,
        cacheRead: 0,
      })),
      models: [],
      window: "fivehour",
      windowMinutes: 300,
      sinceIso: new Date(START).toISOString(),
      generatedAt: new Date(NOW).toISOString(),
    };
    return limits.whenChart(series as Parameters<typeof limits.whenChart>[0], {
      reset: RESET,
      usedPct: 40,
      pace: null,
      axis,
      shading: false,
    })!.node as HTMLElement;
  }

  const cellsOf = (n: HTMLElement) => [...n.querySelectorAll<HTMLElement>(".when-axis span")];

  test("the day grid collapses a five-hour window — which is why this grid exists", () => {
    // The motivation, pinned rather than asserted in a comment: one cell per
    // local day means one cell (two if the window crosses midnight) for the
    // whole card, and no gridline inside it at all.
    expect(cellsOf(chart("day")).length).toBeLessThanOrEqual(2);
  });

  test("one cell per local hour, each labelled with its own hour", () => {
    const cells = cellsOf(chart("hour"));
    // Opens at :50, so it crosses five local hour boundaries: six cells.
    expect(cells.length).toBe(6);
    const grows = cells.map((c) => Number(c.style.flexGrow));
    expect(grows.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 5);
    // Labels are the LOCAL hour of each cell's start, in sequence — computed
    // here the same way the axis computes it, so the assertion holds in any zone
    // (and across the DST hour, where two cells can share a number).
    for (let i = 1; i < cells.length; i++) {
      const at = new Date(START);
      at.setMinutes(0, 0, 0);
      at.setHours(at.getHours() + i);
      expect(cells[i]!.textContent).toBe(String(at.getHours()));
    }
    // Exactly one cell is marked current — the one holding `now`.
    expect(cells.filter((c) => c.className === "when-today").length).toBe(1);
  });

  test("a sliver cell keeps its width and loses its label", () => {
    // `.when-axis span` is overflow:hidden, so a 10-minute cell (3.3% of a
    // 5-hour span) clips `14` to `1` — a DIFFERENT hour, not a missing one.
    const cells = cellsOf(chart("hour"));
    expect(cells[0]!.textContent).toBe("");
    // The cell is still there and still the right width: the labels are what is
    // suppressed, never the geometry the gridlines are aligned to.
    expect(Number(cells[0]!.style.flexGrow)).toBeCloseTo(10 / 300, 5);
    expect(cells[0]!.title).not.toBe("");
    // …and the neighbouring full hour, at 20% of the span, is labelled.
    expect(cells[1]!.textContent).not.toBe("");
    expect(Number(cells[1]!.style.flexGrow)).toBeCloseTo(60 / 300, 5);
  });

  test("the gridlines are drawn on the same boundaries as the cells", () => {
    // Label and gridline locked together is the property the proportional sizing
    // exists for; drawing the cells on hours and the lines on midnights would
    // give this window five labels and no line.
    const node = chart("hour");
    const grid = [...node.querySelectorAll<SVGLineElement>("line")].filter(
      (l) => l.getAttribute("stroke") === "var(--border)",
    );
    expect(grid.length).toBe(cellsOf(node).length - 1);
    // Each line sits on its cell's right edge: the cumulative grow, as a
    // fraction of the 400-unit viewBox.
    const grows = cellsOf(node).map((c) => Number(c.style.flexGrow));
    let acc = 0;
    for (let i = 0; i < grid.length; i++) {
      acc += grows[i]!;
      expect(Number(grid[i]!.getAttribute("x1"))).toBeCloseTo(acc * 400, 3);
    }
  });
});

// --- the axis across a DST fall-back -----------------------------------------
//
// The one hour of the year the hour grid can get wrong, and it gets it wrong
// SILENTLY: one cell twice as wide as its neighbours under a single label.
describe("the hour axis across a DST fall-back", () => {
  let limits: typeof import("../src/limitspanel");
  beforeAll(async () => {
    limits = await import("../src/limitspanel");
  });

  const HOUR = 3_600_000;
  // Europe/Oslo falls back on 2026-10-25: 03:00 CEST becomes 02:00 CET, so the
  // local hour "2" happens twice and 00:00Z-01:00Z is the repeat.
  const START = Date.parse("2026-10-24T22:30:00.000Z");
  const RESET = START + 5 * HOUR;
  const NOW = START + 4 * HOUR;

  /**
   * Run `fn` with the process in `tz`, then put the zone back.
   *
   * Restored by NAME rather than by deleting `process.env.TZ`: a delete leaves
   * Bun on whatever zone was last set, so a test that tidied up that way would
   * silently move every later test in this file into Los Angeles. The current
   * zone is read off `Intl` for the same reason — `process.env.TZ` is unset in
   * a normal run, and unset is not a value that can be restored.
   */
  function inZone<T>(tz: string, fn: () => T): T {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    process.env.TZ = tz;
    try {
      return fn();
    } finally {
      process.env.TZ = zone;
    }
  }

  function axisCells(): Array<{ label: string; grow: number; title: string }> {
    const series = {
      bucketMinutes: 15,
      buckets: Array.from({ length: 16 }, (_, i) => ({
        start: new Date(START + i * 15 * 60_000).toISOString(),
        models: { "claude-opus-5": { tokens: 1000, costUSD: 5 } },
        messages: 1,
        input: 0,
        output: 0,
        cacheRead: 0,
      })),
      models: [],
      window: "fivehour",
      windowMinutes: 300,
      sinceIso: new Date(START).toISOString(),
      generatedAt: new Date(NOW).toISOString(),
    };
    const node = limits.whenChart(series as Parameters<typeof limits.whenChart>[0], {
      reset: RESET,
      usedPct: 40,
      pace: null,
      axis: "hour",
      shading: false,
    })!.node as HTMLElement;
    return [...node.querySelectorAll<HTMLElement>(".when-axis span")].map((c) => ({
      label: c.textContent ?? "",
      grow: Number(c.style.flexGrow),
      title: c.title,
    }));
  }

  test("both 02:00 hours get their own cell, and no cell is two hours wide", () => {
    const cells = inZone("Europe/Oslo", axisCells);
    // 22:30Z opens at 00:30 CEST; the window runs to 03:30Z = 04:30 CET. Six
    // cells: the :30 stub, FOUR whole hours, and the closing stub.
    //
    // `setHours(getHours() + 1)` produces five, because it steps 01:00 CEST →
    // 02:00 CEST → 03:00 CET and never lands on 02:00 CET: the two 02:00 hours
    // come back as one cell of 2/5 under a single "2".
    expect(cells.length).toBe(6);
    for (const c of cells.slice(1, -1)) expect(c.grow).toBeCloseTo(1 / 5, 5);
    // Both 02:00s, adjacent and labelled the same — which is what the clock
    // did. Their own hover ranges are what tell them apart.
    expect(cells.map((c) => c.label)).toEqual(["0", "1", "2", "2", "3", "4"]);
    expect(cells[2]!.title).not.toBe(cells[3]!.title);
    // …and the two stubs are half an hour each, so the widths still sum to 1.
    expect(cells.reduce((a, c) => a + c.grow, 0)).toBeCloseTo(1, 5);
  });

  test("a zone with no transition that day is unaffected", () => {
    // The control arm: the same instants in a zone that does not shift keep a
    // strictly increasing set of labels.
    const cells = inZone("Asia/Kolkata", axisCells);
    const labelled = cells.filter((c) => c.label !== "").map((c) => Number(c.label));
    expect(labelled).toEqual([...labelled].sort((a, b) => a - b));
    expect(new Set(labelled).size).toBe(labelled.length);
    for (const c of cells.slice(1, -1)) expect(c.grow).toBeCloseTo(1 / 5, 5);
  });
});

// --- which axis cell reads as "now" ------------------------------------------
describe("the axis's current cell", () => {
  let limits: typeof import("../src/limitspanel");
  beforeAll(async () => {
    limits = await import("../src/limitspanel");
  });

  const HOUR = 3_600_000;

  function cells(opts: {
    startMs: number;
    resetMs: number;
    generatedAt: number;
    axis: "day" | "hour";
    bucketMinutes: number;
  }): Array<{ label: string; cls: string; grow: number }> {
    const n = Math.max(1, Math.round((opts.generatedAt - opts.startMs) / (opts.bucketMinutes * 60_000)));
    const series = {
      bucketMinutes: opts.bucketMinutes,
      buckets: Array.from({ length: n }, (_, i) => ({
        start: new Date(opts.startMs + i * opts.bucketMinutes * 60_000).toISOString(),
        models: { "claude-opus-5": { tokens: 1000, costUSD: 5 } },
        messages: 1,
        input: 0,
        output: 0,
        cacheRead: 0,
      })),
      models: [],
      window: opts.axis === "hour" ? "fivehour" : "weekly",
      windowMinutes: Math.round((opts.resetMs - opts.startMs) / 60_000),
      sinceIso: new Date(opts.startMs).toISOString(),
      generatedAt: new Date(opts.generatedAt).toISOString(),
    };
    const node = limits.whenChart(series as Parameters<typeof limits.whenChart>[0], {
      reset: opts.resetMs,
      usedPct: 40,
      pace: null,
      axis: opts.axis,
      shading: false,
    })!.node as HTMLElement;
    return [...node.querySelectorAll<HTMLElement>(".when-axis span")].map((c) => ({
      label: c.textContent ?? "",
      cls: c.className,
      grow: Number(c.style.flexGrow),
    }));
  }

  test("a blank sliver that holds `now` gets a mark instead of a label", () => {
    // `.when-today` is a text colour, so on a cell whose label was suppressed
    // for width it draws NOTHING — and the last cell of every window is exactly
    // such a sliver, which is where the highlight is needed most. The extra
    // class is what the sheet hangs a non-text mark on.
    const reset = new Date();
    reset.setMinutes(8, 0, 0); // 8 minutes past a local hour
    const resetMs = reset.getTime();
    const startMs = resetMs - 5 * HOUR;
    const got = cells({
      startMs,
      resetMs,
      generatedAt: resetMs - 60_000, // one minute before the reset
      axis: "hour",
      bucketMinutes: 15,
    });
    const last = got[got.length - 1]!;
    expect(last.label).toBe("");
    expect(last.grow).toBeCloseTo(8 / 300, 5); // 8 minutes of a 5-hour span
    expect(last.cls).toBe("when-today when-tick");
    // Nothing else is marked, and no labelled cell ever carries the mark.
    expect(got.filter((c) => c.cls.includes("when-today")).length).toBe(1);
    expect(got.filter((c) => c.cls.includes("when-tick") && c.label !== "").length).toBe(0);
  });

  test("a labelled current cell keeps the plain class", () => {
    const reset = new Date();
    reset.setMinutes(8, 0, 0);
    const resetMs = reset.getTime();
    const startMs = resetMs - 5 * HOUR;
    const got = cells({
      startMs,
      resetMs,
      generatedAt: startMs + 2.5 * HOUR, // mid-window, inside a whole hour
      axis: "hour",
      bucketMinutes: 15,
    });
    const current = got.filter((c) => c.cls.includes("when-today"));
    expect(current.length).toBe(1);
    expect(current[0]!.cls).toBe("when-today");
    expect(current[0]!.label).not.toBe("");
  });

  test("the day grid falls back to the cell for `generatedAt`'s own day", () => {
    // `nowMs` is the SERIES' generatedAt, and it is not guaranteed to be inside
    // [start, reset): a series fetched either side of a rollover, or simply a
    // stale one, puts it outside. Containment alone would then bold NOTHING on
    // an axis that has always bolded the day-of-`nowMs` cell — a silent
    // behaviour change, and the rule restored here is the pre-PR one exactly
    // (`d.toDateString() === new Date(nowMs).toDateString()`).
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    // The window opens at NOON, so its first cell is a half day — and a
    // generatedAt an hour before that is on the same local day as that cell
    // while being outside the window.
    const startMs = midnight.getTime() - 5 * 24 * HOUR + 12 * HOUR;
    const resetMs = startMs + 7 * 24 * HOUR;
    const got = cells({ startMs, resetMs, generatedAt: startMs - HOUR, axis: "day", bucketMinutes: 60 });
    expect(got.filter((c) => c.cls.includes("when-today")).length).toBe(1);
    expect(got[0]!.cls).toBe("when-today");
    const day = new Date(startMs - HOUR)
      .toLocaleDateString(undefined, { weekday: "short" })
      .slice(0, 2)
      .toUpperCase();
    expect(got[0]!.label).toBe(day);
  });

  test("…and marks nothing when no cell shares that day either", () => {
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const startMs = midnight.getTime() - 5 * 24 * HOUR + 12 * HOUR;
    const resetMs = startMs + 7 * 24 * HOUR;
    // Three weeks before the window: no containment, and no day match.
    const got = cells({
      startMs,
      resetMs,
      generatedAt: startMs - 21 * 24 * HOUR,
      axis: "day",
      bucketMinutes: 60,
    });
    expect(got.filter((c) => c.cls.includes("when-today")).length).toBe(0);
  });

  test("the hour grid gets no such fallback — it marks nothing", () => {
    // "the same hour number, some other day" is not a cell a reader would
    // accept as now, so a five-hour window that does not contain the instant
    // says so by marking nothing.
    const reset = new Date();
    reset.setMinutes(8, 0, 0);
    const resetMs = reset.getTime();
    const startMs = resetMs - 5 * HOUR;
    const got = cells({
      startMs,
      resetMs,
      generatedAt: startMs - HOUR,
      axis: "hour",
      bucketMinutes: 15,
    });
    expect(got.filter((c) => c.cls.includes("when-today")).length).toBe(0);
  });
});

// --- the two gates on the five-hour series -----------------------------------
describe("the five-hour card's series URL and window match", () => {
  // ONE module: both gates are the limits panel's. The URL builder reads nothing
  // but its argument — the calls below hand it stubs and `null` — so it sits with
  // the window match it pairs with rather than beside the fetch that issues it.
  let limits: typeof import("../src/limitspanel");
  beforeAll(async () => {
    limits = await import("../src/limitspanel");
  });

  const HOUR = 3_600_000;
  const FIVE_HOUR_SEC = 5 * 3600;
  // Both carry `provider=claude` since the provider switch landed: the 5-hour
  // card reads a Claude quota whichever corpus the overview is pointed at, so
  // its curve is pinned rather than following the switch.
  const BUCKET = "/api/recent-series?window=fivehour&bucket=15&provider=claude";
  const LADDER = "/api/recent-series?window=fivehour&provider=claude";

  /** A `Limits` stub carrying nothing but the countdown the URL depends on. */
  const withResetIn = (seconds: number) =>
    ({ snapshot: { fiveHour: { resetsInSeconds: seconds } } }) as unknown as Parameters<
      typeof limits.fiveHourSeriesUrl
    >[0];

  test("a window younger than the bucket takes the ladder, not a 400", () => {
    // `/api/recent-series` refuses a bucket wider than the span it resolved, and
    // `?window=fivehour` resolves to the ELAPSED part of the window — under 15
    // minutes for the first quarter-hour after every reset. Measured against a
    // scratch server on a fresh window: `bucket=15` is a 400, the ladder serves
    // 2-minute buckets.
    expect(limits.fiveHourSeriesUrl(withResetIn(FIVE_HOUR_SEC))).toBe(LADDER); // 0 min in
    expect(limits.fiveHourSeriesUrl(withResetIn(FIVE_HOUR_SEC - 60))).toBe(LADDER); // 1 min
    expect(limits.fiveHourSeriesUrl(withResetIn(FIVE_HOUR_SEC - 14 * 60))).toBe(LADDER);
  });

  test("from the bucket's own age onward it pins the grid", () => {
    expect(limits.fiveHourSeriesUrl(withResetIn(FIVE_HOUR_SEC - 15 * 60))).toBe(BUCKET);
    expect(limits.fiveHourSeriesUrl(withResetIn(FIVE_HOUR_SEC - 60 * 60))).toBe(BUCKET);
    expect(limits.fiveHourSeriesUrl(withResetIn(30))).toBe(BUCKET);
  });

  test("an unknown window takes the ladder — unknown is not `wide enough`", () => {
    // The very first load, before any `/api/limits` payload has arrived.
    expect(limits.fiveHourSeriesUrl(null)).toBe(LADDER);
    expect(limits.fiveHourSeriesUrl({ snapshot: null } as never)).toBe(LADDER);
  });

  /** A series claiming to be anchored to the window ending at `resetMs`. */
  const seriesFor = (startMs: number, bucketMinutes = 15) =>
    ({
      bucketMinutes,
      sinceIso: new Date(startMs).toISOString(),
    }) as unknown as Parameters<typeof limits.fiveSeriesMatches>[0];

  test("a series from the PREVIOUS window is rejected", () => {
    // The label still says "fivehour", truthfully, about the other window —
    // and drawn against this reset the span is up to 10 h with the curve
    // squashed into the left half of a chart whose axis claims otherwise.
    const resetMs = Date.parse("2026-08-07T15:00:00.000Z");
    const five = { resetsAt: resetMs / 1000 };
    expect(limits.fiveSeriesMatches(seriesFor(resetMs - 5 * HOUR), five)).toBe(true);
    expect(limits.fiveSeriesMatches(seriesFor(resetMs - 10 * HOUR), five)).toBe(false);
    expect(limits.fiveSeriesMatches(seriesFor(resetMs), five)).toBe(false);
  });

  test("the tolerance is one bucket, and it is the SERIES' bucket", () => {
    const resetMs = Date.parse("2026-08-07T15:00:00.000Z");
    const five = { resetsAt: resetMs / 1000 };
    const start = resetMs - 5 * HOUR;
    // Just inside / just outside one 15-minute bucket.
    expect(limits.fiveSeriesMatches(seriesFor(start + 14 * 60_000), five)).toBe(true);
    expect(limits.fiveSeriesMatches(seriesFor(start + 15 * 60_000), five)).toBe(false);
    // The ladder's 2-minute grid tightens it, rather than keeping 15 minutes of
    // slack a 2-minute chart never earned.
    expect(limits.fiveSeriesMatches(seriesFor(start + 14 * 60_000, 2), five)).toBe(false);
    expect(limits.fiveSeriesMatches(seriesFor(start + 60_000, 2), five)).toBe(true);
  });

  test("an unparseable start is a mismatch, not a NaN comparison", () => {
    const five = { resetsAt: Date.parse("2026-08-07T15:00:00.000Z") / 1000 };
    expect(
      limits.fiveSeriesMatches({ bucketMinutes: 15, sinceIso: "nonsense" } as never, five),
    ).toBe(false);
  });
});

// --- the Fable card's offset clamp -------------------------------------------
describe("the Fable card's chart under the calibration offset", () => {
  let limits: typeof import("../src/limitspanel");
  beforeAll(async () => {
    limits = await import("../src/limitspanel");
  });

  const fable = (fableCostUSD: number, offsetUSD: number | undefined) =>
    ({
      fableCostUSD,
      estimate: offsetUSD === undefined ? null : { offsetUSD, budgetUSD: 1217 },
    }) as unknown as Parameters<typeof limits.fableChartSuppressed>[0];

  test("spend under the offset suppresses the chart", () => {
    // The gauge clamps to 0 there, so the curve would be a flat line along the
    // floor under a projection rising off it — three marks disagreeing about
    // one window. Verified end to end on a scratch server at $337.15 spent
    // against a $500 offset: `~0% used`, flat bar, no `svg.when`.
    expect(limits.fableChartSuppressed(fable(337.15, 500))).toBe(true);
    expect(limits.fableChartSuppressed(fable(500, 500))).toBe(true);
  });

  test("spend past the offset draws it", () => {
    expect(limits.fableChartSuppressed(fable(337.15, 300))).toBe(false);
    expect(limits.fableChartSuppressed(fable(500.01, 500))).toBe(false);
  });

  test("no offset and no estimate are both left alone", () => {
    // At `offsetUSD` 0 the gauge is `spent / budget`, which is 0 only when
    // nothing was spent — and `whenChart` already bails on a window with no
    // spend, so there is nothing here to suppress.
    expect(limits.fableChartSuppressed(fable(0, 0))).toBe(false);
    expect(limits.fableChartSuppressed(fable(337.15, 0))).toBe(false);
    expect(limits.fableChartSuppressed(fable(0, undefined))).toBe(false);
  });
});

// --- the hour-by-hour projection on the weekly card --------------------------
//
// Everything below guards ONE seam: `pace.projection` is present on the weekly
// window and null on the other two, and the card is supposed to read that field
// rather than its own label to decide what to draw and what to say. A rewrite
// that "upgraded" all three cards would pass a screenshot review and print
// dollars-per-running-hour on a five-hour window that has no such model.
describe("the projection's chart, verdict and note lines", () => {
  let limits: typeof import("../src/limitspanel");
  beforeAll(async () => {
    limits = await import("../src/limitspanel");
  });

  const START = Date.parse("2026-07-28T10:00:00.000Z");
  const RESET = Date.parse("2026-08-04T10:00:00.000Z");
  const NOW = Date.parse("2026-08-01T12:00:00.000Z");
  const HOUR = 3_600_000;
  const BUCKET_MIN = 180;

  function seriesOf(costs: number[]): Parameters<typeof limits.whenChart>[0] {
    return {
      bucketMinutes: BUCKET_MIN,
      buckets: costs.map((c, i) => ({
        start: new Date(START + i * BUCKET_MIN * 60_000).toISOString(),
        models: c > 0 ? { "claude-opus-5": { tokens: 1000, costUSD: c } } : {},
        messages: c > 0 ? 1 : 0,
        input: 0,
        output: 0,
        cacheRead: 0,
      })),
      models: [],
      window: "weekly",
      windowMinutes: Math.round((NOW - START) / 60_000),
      sinceIso: new Date(START).toISOString(),
      generatedAt: new Date(NOW).toISOString(),
    } as Parameters<typeof limits.whenChart>[0];
  }

  /**
   * A projection shaped the way `project()` guarantees: `points[0]` is the
   * measured percentage at `now`, the path is non-decreasing, and it ends
   * exactly at the reset.
   */
  function projectionOf(over: Partial<Projection> = {}): Projection {
    const points: Array<[number, number]> = [];
    const hours = Math.round((RESET - NOW) / HOUR);
    for (let i = 0; i <= hours; i++) points.push([NOW + i * HOUR, 40 + i * 0.4]);
    return {
      points,
      landing: points[points.length - 1]![1],
      emptyAt: null,
      status: "ok",
      ratePerRunningHour: 12.4,
      sparePerRunningHour: 8.1,
      dark: [],
      ...over,
    };
  }

  function paceOf(projection: Projection | null): Pace {
    return {
      elapsedSeconds: Math.round((NOW - START) / 1000),
      elapsedFraction: (NOW - START) / (RESET - START),
      remainingSeconds: Math.round((RESET - NOW) / 1000),
      avgPctPerHour: 0.5,
      allowancePctPerHour: 0.8,
      recentPctPerHour: 0.7,
      basis: "recent",
      projectedEndPercentage: 92,
      averageProjectedEndPercentage: 71,
      exhaustsInSeconds: null,
      status: "tight",
      allowanceUSDPerHour: 9,
      recentUSDPerHour: 8,
      allowanceTokensPerHour: 1_000_000,
      recentTokensPerHour: 900_000,
      projection,
    };
  }

  function drawnWith(projection: Projection | null, shading = true, band = false) {
    return limits.whenChart(seriesOf([5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5]), {
      reset: RESET,
      usedPct: 40,
      pace: paceOf(projection),
      shading,
      underlay: true,
      band,
    })!;
  }

  /**
   * A projection carrying the band the weekly payload ships: emitted at the
   * curve's OWN instants (that is the server's contract — see `band()`), and
   * pinched onto the measurement at `points[0]`.
   */
  function withBand(over: Partial<Projection> = {}): Projection {
    const p = projectionOf(over);
    const spread = (i: number, pp: number) => (i / (p.points.length - 1)) * pp;
    return {
      ...p,
      p10: p.points.map(([t, pct], i) => [t, pct - spread(i, 12)] as [number, number]),
      p90: p.points.map(([t, pct], i) => [t, pct + spread(i, 28)] as [number, number]),
    };
  }

  function chartWith(projection: Projection | null, shading = true): HTMLElement {
    return drawnWith(projection, shading).node as HTMLElement;
  }

  /** Every path in the SVG, as `[x, y]` point lists. */
  function paths(node: HTMLElement): Array<{ el: SVGPathElement; pts: Array<[number, number]> }> {
    return [...node.querySelectorAll<SVGPathElement>("path")].map((el) => ({
      el,
      pts: el
        .getAttribute("d")!
        .split(/[ML]/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => {
          const [a, b] = s.split(/\s+/);
          return [Number(a), Number(b)] as [number, number];
        }),
    }));
  }

  /**
   * The dashed projection path, identified by its own `"2 3"` pattern. It used
   * to be "the only stroked path carrying a dasharray", which stopped being true
   * when the band grew two `"1 2"` edges — and those are drawn FIRST, so the
   * looser match would have silently started returning a band edge.
   */
  function projPath(node: HTMLElement) {
    return paths(node).find(
      (p) =>
        p.el.getAttribute("fill") === "none" && p.el.getAttribute("stroke-dasharray") === "2 3",
    );
  }

  test("the projection is drawn as a PATH, anchored on the printed percentage", () => {
    // The two properties a straight line to `projectedEndPercentage` cannot
    // have: more than one segment, and a head that is the measured number rather
    // than an extrapolation of it. `points[0] === usedPercentage` is a server
    // guarantee (`project()` offsets the WHOLE curve), so a kink at "now" here
    // would be the renderer inventing one.
    const node = chartWith(projectionOf());
    const p = projPath(node)!;
    expect(p).toBeDefined();
    expect(p.pts.length).toBeGreaterThan(2);
    const head = node.querySelector<SVGCircleElement>("circle")!;
    // Precision 1, because the path rounds to 2dp on the way into the `d`
    // attribute — a hundredth of a viewBox unit is a hundredth of a pixel.
    expect(p.pts[0]![1]).toBeCloseTo(Number(head.getAttribute("cy")), 1);
    expect(p.pts[0]![0]).toBeCloseTo(Number(head.getAttribute("cx")), 1);
    // Non-decreasing in percent == non-increasing in y: cumulative spend cannot
    // refund itself, and an inverted y-mapping would draw exactly that.
    for (let i = 1; i < p.pts.length; i++) {
      expect(p.pts[i]![1]).toBeLessThanOrEqual(p.pts[i - 1]![1] + 1e-9);
    }
  });

  test("a landing past 200% is clamped to the top of the box, not to the number", () => {
    // `landing` is unbounded above — 176 and 349 measured against the real
    // corpus on a two-hour-old window. The payload keeps the figure; the
    // RENDERER caps the drawing, and `.when` does not clip, so an uncapped path
    // is painted across the "% used" text above the card.
    const hours = Math.round((RESET - NOW) / HOUR);
    const steep: Array<[number, number]> = [];
    for (let i = 0; i <= hours; i++) steep.push([NOW + i * HOUR, 40 + i * 2]);
    const node = chartWith(projectionOf({ points: steep, landing: 349, status: "over" }));
    for (const p of paths(node)) {
      for (const [, y] of p.pts) expect(y).toBeGreaterThanOrEqual(0);
    }
  });

  test("a single-point projection falls back to the ghost line (defensive)", () => {
    // `points.length === 1` is what `project()` returns once the reset has
    // passed: the anchor at `now` and no segment. Drawing a path from it yields
    // an invisible one-point stroke, so the card keeps the line it always drew.
    //
    // UNREACHABLE FROM TODAY'S PAYLOAD, and the test is here anyway: `win()` in
    // `limits.ts` returns null for a window whose `resetsAt` has passed, so that
    // window never reaches a browser at all. What this guards is the renderer
    // surviving the shape, not a live path — an earlier comment claimed it was
    // the live one, which would have made the next reader wire a card to it.
    const node = chartWith(projectionOf({ points: [[NOW, 40]] }));
    expect(projPath(node)).toBeUndefined();
    // …and the ORIGINAL strength of that assertion, restored explicitly. When
    // `projPath` was "the only stroked dashed path" this line ruled out every
    // dashed path on the chart; narrowing it to the `"2 3"` pattern (so it could
    // not match a band edge) quietly reduced it to ruling out one. The claim
    // being made is that a one-point projection draws NO stroked dashed path at
    // all — no curve, and no band around a curve that is not there.
    const dashedPaths = paths(node).filter(
      (p) => p.el.getAttribute("fill") === "none" && p.el.getAttribute("stroke-dasharray"),
    );
    expect(dashedPaths).toHaveLength(0);
    const ghost = [...node.querySelectorAll<SVGLineElement>("line")].filter(
      (l) => l.getAttribute("stroke-dasharray") === "2 3",
    );
    expect(ghost.length).toBe(1);
  });

  test("night shading lands on the payload's own epochs, in any zone", () => {
    // THE defect this shape exists to kill. The payload used to carry 168
    // hour-of-week SLOT FLAGS and the client re-derived the index in the
    // BROWSER's zone: a browser nine hours west of the server rotated the whole
    // set by nine slots and shaded the curve's steepest segments (0.536 %/h
    // under the shading against 0.310 %/h outside it — the inversion of the
    // truth) with nothing anywhere reporting an error.
    //
    // Ranges are instants, so the assertion is exact and needs no zone at all:
    // the rect is at x(from) and ends at x(to), by pure epoch arithmetic. There
    // is no longer any local-time call on this path to drift.
    const from = NOW + 30 * HOUR;
    const to = from + 3 * HOUR;
    const node = chartWith(projectionOf({ dark: [[from, to]] }));
    const bands = [...node.querySelectorAll<SVGRectElement>("rect")].filter(
      (r) => r.getAttribute("opacity") === "0.05",
    );
    // ONE rect for three contiguous hours, not three: abutting rects under
    // `preserveAspectRatio: none` show hairline seams between them.
    expect(bands.length).toBe(1);
    const span = RESET - START;
    expect(Number(bands[0]!.getAttribute("x"))).toBeCloseTo(((from - START) / span) * 400, 6);
    expect(Number(bands[0]!.getAttribute("width"))).toBeCloseTo(((to - from) / span) * 400, 6);
  });

  test("a missing `dark` field is no shading, never a broken overview", () => {
    // Version skew: a cached `app.js` against a rolled-back server. The old code
    // subscripted the field and threw inside `renderLimits`, which does not cost
    // you a card — it costs you the whole overview.
    const stale = { ...projectionOf(), dark: undefined } as unknown as Projection;
    const node = chartWith(stale);
    expect(node.querySelectorAll("rect").length).toBeGreaterThan(0);
    expect(
      [...node.querySelectorAll<SVGRectElement>("rect")].filter(
        (r) => r.getAttribute("opacity") === "0.05",
      ).length,
    ).toBe(0);
    // And the note lines still speak, from the same stale payload.
    expect(limits.paceNotes(paceOf(stale))[0]!.textContent).toContain("while running");
  });

  // --- the nights without a curve --------------------------------------------
  //
  // The state this pair exists for: the first 48 h of a week under 10%, where
  // the server withholds the projection (`PROJECTION_MIN_USED_PCT`) but ships
  // `quietHours` all the same. The chart used to read the ranges off the
  // projection alone, so those two days had no nights on any of the three charts
  // that draw them.
  function shadeRects(node: HTMLElement) {
    return [...node.querySelectorAll<SVGRectElement>("rect")].filter(
      (r) => r.getAttribute("opacity") === "0.05",
    );
  }

  test("`dark` shades a chart that has no projection at all", () => {
    const from = NOW + 30 * HOUR;
    const to = from + 3 * HOUR;
    const drawn = limits.whenChart(seriesOf([5, 5, 5, 5, 5, 5, 5, 5]), {
      reset: RESET,
      usedPct: 40,
      pace: paceOf(null),
      shading: true,
      dark: [[from, to]],
      underlay: true,
    })!;
    const node = drawn.node as HTMLElement;
    const bands = shadeRects(node);
    expect(bands.length).toBe(1);
    const span = RESET - START;
    expect(Number(bands[0]!.getAttribute("x"))).toBeCloseTo(((from - START) / span) * 400, 6);
    // The key names what was drawn, and a shaded chart with no key row is a mark
    // no reader can identify.
    expect(drawn.marks.some((m) => m.kind === "shading")).toBe(true);
    // Still no curve: the gate withheld the projection, and nothing here may
    // draw one in its place.
    expect(projPath(node)).toBeUndefined();
  });

  test("`dark` wins over the projection's own copy", () => {
    // They carry identical ranges in production (`test/limits.test.ts` pins
    // that), so the preference is only ever visible when they differ — which is
    // exactly the version-skew case: a payload whose `quietHours` is fresh and
    // whose projection is whatever the gate allowed. Distinct instants here so
    // the winner is unambiguous.
    const opt = NOW + 30 * HOUR;
    const proj = NOW + 50 * HOUR;
    const node = limits.whenChart(seriesOf([5, 5, 5, 5, 5, 5, 5, 5]), {
      reset: RESET,
      usedPct: 40,
      pace: paceOf(projectionOf({ dark: [[proj, proj + HOUR]] })),
      shading: true,
      dark: [[opt, opt + HOUR]],
      underlay: true,
    })!.node as HTMLElement;
    const bands = shadeRects(node);
    expect(bands.length).toBe(1);
    const span = RESET - START;
    expect(Number(bands[0]!.getAttribute("x"))).toBeCloseTo(((opt - START) / span) * 400, 6);
  });

  test("no `dark` falls back to the projection's copy", () => {
    // A cached `app.js` against a rolled-back server, or the reverse. Either way
    // the older field is still read, and the shading survives version skew.
    const from = NOW + 30 * HOUR;
    const node = chartWith(projectionOf({ dark: [[from, from + HOUR]] }));
    expect(shadeRects(node).length).toBe(1);
  });

  test("the headroom and the night bands never stack on the same pixels", () => {
    // 0.04 under 0.05 composites to 0.088 — not the 0.05 the key shows, and the
    // density step landed exactly on the head circle, so the chart grew an edge
    // at "now" that meant nothing. The headroom is CARVED around the bands, so
    // every painted pixel carries exactly one weight.
    const dark: Array<[number, number]> = [
      [NOW + 5 * HOUR, NOW + 12 * HOUR],
      [NOW + 29 * HOUR, NOW + 36 * HOUR],
    ];
    const node = chartWith(projectionOf({ dark }));
    const spans = (opacity: string) =>
      [...node.querySelectorAll<SVGRectElement>("rect")]
        .filter((r) => r.getAttribute("opacity") === opacity && r.getAttribute("y") === "0")
        .map((r) => [Number(r.getAttribute("x")), Number(r.getAttribute("width"))] as const)
        .map(([x, w]) => [x, x + w] as const);
    const head = spans("0.04");
    const bands = spans("0.05");
    expect(bands.length).toBe(2);
    // Three headroom pieces: now→first band, between the bands, last band→edge.
    expect(head.length).toBe(3);
    for (const [hl, hr] of head) {
      for (const [bl, br] of bands) {
        // Disjoint: the headroom piece ends before the band starts, or begins
        // after it ends. Never both painted over the same pixel.
        expect(hr <= bl + 1e-9 || hl >= br - 1e-9).toBe(true);
      }
    }
    // And together they still tile the whole future: no unpainted gap appeared.
    const covered = [...head, ...bands]
      .filter(([l]) => l >= head[0]![0] - 1e-9)
      .reduce((a, [l, r]) => a + (r - l), 0);
    expect(covered).toBeCloseTo(400 - head[0]![0], 4);
  });

  test("shading and the underlay are per-card options, not always-on", () => {
    const dark: Array<[number, number]> = [[START, RESET]];
    const on = chartWith(projectionOf({ dark }));
    const shaded = (n: HTMLElement, opacity: string) =>
      [...n.querySelectorAll<SVGRectElement>("rect")].filter(
        (r) => r.getAttribute("opacity") === opacity,
      ).length;
    expect(shaded(on, "0.05")).toBe(1);
    expect(shaded(chartWith(projectionOf({ dark }), false), "0.05")).toBe(0);
    // …and with no projection there is no profile to shade from, whatever the
    // option says.
    expect(shaded(chartWith(null), "0.05")).toBe(0);

    const noUnderlay = limits.whenChart(seriesOf([5, 5, 5, 5]), {
      reset: RESET,
      usedPct: 40,
      pace: paceOf(null),
      underlay: false,
    })!.node as HTMLElement;
    expect(shaded(noUnderlay, "0.16")).toBe(0);
  });

  test("the key is built from the marks the chart says it drew", () => {
    // Every row here used to be re-derived from the payload beside the chart
    // rather than from the chart, and every way the two can disagree, they did.
    const drawn = drawnWith(withBand({ dark: [[NOW + HOUR, NOW + 4 * HOUR]] }), true, true);
    const kinds = drawn.marks.map((m) => m.kind).sort();
    expect(kinds).toEqual(["band", "evenburn", "projection", "shading", "underlay"]);
    // The dashed marks carry the dasharray they were STROKED with, so the key
    // can draw a dashed swatch rather than a solid block for a dashed line.
    const proj = drawn.marks.find((m) => m.kind === "projection")!;
    const path = projPath(drawn.node as HTMLElement)!;
    expect(proj.dash).toBe(path.el.getAttribute("stroke-dasharray"));
    expect(proj.color).toBe(path.el.getAttribute("stroke")!);
    expect(proj.opacity).toBe(path.el.getAttribute("opacity")!);
    expect(drawn.marks.find((m) => m.kind === "evenburn")!.dash).toBe("3 3");

    // No dark hours in the window ⇒ no shading row, even though the option is on
    // and a projection exists. This is the row that used to appear regardless.
    expect(drawnWith(projectionOf({ dark: [] })).marks.map((m) => m.kind)).not.toContain("shading");
    // No projection ⇒ the ghost line, and the key names IT, at ITS opacity.
    const ghost = drawnWith(null).marks.find((m) => m.kind === "projection")!;
    expect(ghost.opacity).toBe("0.5");
  });

  test("the band is a filled polygon with its own dashed edges, in the curve's hue", () => {
    const drawn = drawnWith(withBand(), true, true);
    const node = drawn.node as HTMLElement;
    const stroke = projPath(node)!.el.getAttribute("stroke")!;
    // ONE ENTITY, ONE HUE: the prototype's fixed violet becomes the projection
    // stroke's own `gaugeColor(landing)`, so a band and a curve on the same card
    // can never disagree about what colour this prediction is. And no CSS: the
    // stylesheet is a template literal with no compiler, so this ships as SVG
    // attributes or not at all.
    const fill = paths(node).find(
      (p) => p.el.getAttribute("fill") === stroke && p.el.getAttribute("opacity") === "0.22",
    );
    expect(fill).toBeDefined();
    // Closed: up the P90 edge and back down the P10 one, so the fill composites
    // exactly once rather than doubling where two half-areas overlap.
    expect(fill!.el.getAttribute("d")!.endsWith("Z")).toBe(true);
    const edges = paths(node).filter((p) => p.el.getAttribute("stroke-dasharray") === "1 2");
    expect(edges.length).toBe(2);
    for (const e of edges) {
      expect(e.el.getAttribute("fill")).toBe("none");
      expect(e.el.getAttribute("stroke")).toBe(stroke);
      expect(e.el.getAttribute("opacity")).toBe("0.45");
      // Stretched viewBox: without this the 1px edge thickens with the card.
      expect(e.el.getAttribute("vector-effect")).toBe("non-scaling-stroke");
    }
    // Under the curve and the projection — the band is the width, they are the
    // reading. (`paths` is in document order, which is paint order in SVG.)
    const els = paths(node).map((p) => p.el);
    expect(els.indexOf(fill!.el)).toBeLessThan(els.indexOf(projPath(node)!.el));
    // The key row reproduces all three weights, so the swatch is the drawing.
    const mark = drawn.marks.find((m) => m.kind === "band")!;
    expect(mark.color).toBe(stroke);
    expect(mark.opacity).toBe("0.22");
    expect(mark.edgeOpacity).toBe("0.45");
    expect(mark.edgeDash).toBe("1 2");
  });

  test("no band without the payload fields, and none without the card asking", () => {
    // TWO independent gates, and the point of testing both is that either one
    // alone would let a Fable card draw an interval nothing has backtested.
    const asked = drawnWith(projectionOf(), true, true);
    expect(asked.marks.map((m) => m.kind)).not.toContain("band");
    expect(paths(asked.node as HTMLElement).filter(
      (p) => p.el.getAttribute("stroke-dasharray") === "1 2",
    ).length).toBe(0);
    const carried = drawnWith(withBand(), true, false);
    expect(carried.marks.map((m) => m.kind)).not.toContain("band");
    // …and no band around a curve the chart never drew: `points.length === 1`
    // falls back to the straight ghost, and an area with no path in it is not a
    // prediction's width.
    const single = drawnWith(withBand({ points: [[NOW, 40]] }), true, true);
    expect(single.marks.map((m) => m.kind)).not.toContain("band");
  });

  test("the band's key row is a filled block inside its own dashed edges", () => {
    // A `WhenMark` used to carry exactly one colour/opacity/dash, which can say
    // "a 0.22 area" or "a 0.45 dashed line" but not "a 0.22 area bounded by 0.45
    // dashed lines". Splitting the band into two rows would claim the chart drew
    // two marks; a plain block would put a solid swatch beside a dashed-edged
    // area. Hence the third, composite shape — still ONE row.
    const legend = limits.whenLegend(drawnWith(withBand(), true, true).marks)!;
    const rows = [...legend.querySelectorAll(".recent-legend-row")];
    expect(rows.filter((r) => r.textContent!.includes("likely range")).length).toBe(1);
    const row = rows.find((r) => r.textContent!.includes("likely range"))!;
    const rect = row.querySelector("rect")!;
    expect(rect.getAttribute("opacity")).toBe("0.22");
    const lines = [...row.querySelectorAll("line")];
    expect(lines.length).toBe(2);
    for (const l of lines) {
      expect(l.getAttribute("opacity")).toBe("0.45");
      expect(l.getAttribute("stroke-dasharray")).toBe("1 2");
    }
    // Same hue as the area it describes, not one re-derived from the payload.
    expect(rect.getAttribute("fill")).toBe(lines[0]!.getAttribute("stroke"));
  });

  /** Every band artefact on a chart: the fill, the two dashed edges, the key row. */
  function bandArtefacts(drawn: NonNullable<ReturnType<typeof limits.whenChart>>) {
    const node = drawn.node as HTMLElement;
    const legend = limits.whenLegend(drawn.marks);
    return {
      edges: paths(node).filter((p) => p.el.getAttribute("stroke-dasharray") === "1 2").length,
      fills: paths(node).filter((p) => p.el.getAttribute("opacity") === "0.22").length,
      marks: drawn.marks.filter((m) => m.kind === "band").length,
      rows: legend
        ? [...legend.querySelectorAll(".recent-legend-row")].filter((r) =>
            r.textContent!.includes("likely range"),
          ).length
        : 0,
    };
  }

  test("edges that do not pair up draw nothing at all", () => {
    // The polygon walks `p90` forward and `p10` BACK, so mismatched lengths do
    // not throw — they join two paths that were never a pair and fill the
    // triangle between them. Probed on a 2-point edge against a 100-point one:
    // a silent wedge across the card, with a legend row calling it a likely
    // range. Length equality is the cheapest thing that rules it out.
    const p = withBand();
    const short = drawnWith({ ...p, p10: p.p10!.slice(0, 2) }, true, true);
    expect(bandArtefacts(short)).toEqual({ edges: 0, fills: 0, marks: 0, rows: 0 });
    // A ONE-VERTEX band is the mirror image: it draws no visible area, but the
    // old `length &&` gate still pushed the mark, so the key grew a row for
    // something that is not on the chart.
    const single = drawnWith(
      { ...p, p10: [p.p10![0]!], p90: [p.p90![0]!] },
      true,
      true,
    );
    expect(bandArtefacts(single)).toEqual({ edges: 0, fills: 0, marks: 0, rows: 0 });
  });

  test("a band entirely above the chart's ceiling is dropped, not flattened", () => {
    // `y()` clamps to the top of the box, so a band every vertex of which is
    // above the ceiling collapses onto y = 0: a ZERO-AREA polygon plus two
    // dashed edges exactly on top of each other, which paints as a hairline
    // border along the top of the card — and `.when` is `overflow: visible`, so
    // half of that stroke lands outside the chart, over the "% used" text.
    //
    // DEFENSIVE, like the single-point projection above: today's payload pinches
    // `p10[0]` onto the measured percentage, which is 0-100, while the ceiling
    // is (WHEN_H / (WHEN_H - WHEN_TOP_PAD)) x 100 ≈ 105.9 — so the lower edge's
    // first vertex cannot clip. It becomes reachable the moment that padding
    // ratio changes, and the failure mode is a mark painted outside its own card.
    const p = projectionOf({ landing: 400, status: "over" });
    const high = drawnWith(
      {
        ...p,
        p10: p.points.map(([t]) => [t, 300] as [number, number]),
        p90: p.points.map(([t]) => [t, 400] as [number, number]),
      },
      true,
      true,
    );
    expect(bandArtefacts(high)).toEqual({ edges: 0, fills: 0, marks: 0, rows: 0 });
    // A band that clips only PARTLY still draws — the top edge riding the ceiling
    // is honest (the bar clamps the same way) and the area below it is real.
    const partial = drawnWith(
      {
        ...p,
        p10: p.points.map(([t, pct]) => [t, pct] as [number, number]),
        p90: p.points.map(([t]) => [t, 400] as [number, number]),
      },
      true,
      true,
    );
    expect(bandArtefacts(partial).marks).toBe(1);
  });

  test("the cap line is painted over the band, not under it", () => {
    // The band fill takes `gaugeColor(landing)`, which for a hot landing is the
    // SAME `var(--danger)` as the 100% cap line. Drawn first, the cap then sat
    // under a 0.22 wash of its own colour and disappeared exactly when the week
    // was heading over it. Still under the curve and the projection.
    const node = drawnWith(withBand({ landing: 96, status: "over" }), true, true)
      .node as HTMLElement;
    const order = [...node.querySelectorAll("*")];
    const cap = order.find(
      (n) => n.tagName === "line" && n.getAttribute("stroke") === "var(--danger)",
    )!;
    const fill = paths(node).find((p) => p.el.getAttribute("opacity") === "0.22")!;
    expect(order.indexOf(fill.el)).toBeLessThan(order.indexOf(cap));
    expect(order.indexOf(cap)).toBeLessThan(order.indexOf(projPath(node)!.el));
  });

  test("a band that rounds to zero width prints no likely clause", () => {
    // `likely 44–44%` reads as a bug rather than as certainty. Reachable on a
    // degenerate weekday pool, where the resampler contributes no spread at all
    // and the two edges can land within half a point of each other.
    const p = projectionOf({ emptyAt: null, landing: 44 });
    const pinched: Projection = {
      ...p,
      p10: p.points.map(([t, pct]) => [t, pct - 0.1] as [number, number]),
      p90: p.points.map(([t, pct]) => [t, pct + 0.1] as [number, number]),
    };
    expect(limits.formatWhen(pinched, 1000)).toBe("lands ~44% at reset");
    // Reversed ends are ordered at the format site rather than trusted from the
    // payload — free, and `likely 78–44%` would be the worse failure.
    const banded = withBand({ emptyAt: null, landing: 44 });
    const swapped: Projection = { ...banded, p10: banded.p90, p90: banded.p10 };
    expect(limits.formatWhen(swapped, 1000)).toBe(limits.formatWhen(banded, 1000));
    expect(limits.formatWhen(swapped, 1000)).toMatch(/likely \d+–\d+%$/);
  });

  test("the widened verdict reaches the rendered card, not just formatWhen", () => {
    // `renderLimits` is not exported, so this drives `paceNotes` — the function
    // it delegates every note line to, and the one that actually builds the
    // element. What is being checked is that the longer sentence survives the
    // pill + text-node assembly rather than only the string helper.
    const notes = limits.paceNotes(paceOf(withBand({ emptyAt: null, landing: 92 })));
    const verdict = notes[notes.length - 1]!;
    expect(verdict.className).toBe("limit-note");
    expect(verdict.querySelector(".pace-pill")).not.toBeNull();
    expect(verdict.textContent).toContain("lands ~92% at reset · likely ");
    expect(verdict.textContent).toMatch(/likely \d+–\d+%$/);
  });

  test("formatWhen answers with an instant when the window empties", () => {
    const empty = Date.parse("2026-08-03T17:33:00.000Z");
    const p = projectionOf({ emptyAt: empty, status: "over" });
    const remaining = Math.round((RESET - NOW) / 1000);
    const text = limits.formatWhen(p, remaining);
    // A weekday and a wall-clock time, plus how much of the window it costs you.
    expect(text).toMatch(/^empty ~\w+ \d{2}:\d{2} · \d/);
    expect(text).toContain("before the reset");
    expect(text).toContain(localHm(new Date(empty)));
  });

  test("formatWhen names the day for the two days that have names", () => {
    const p = (ms: number) => projectionOf({ emptyAt: ms, status: "over" });
    const rem = Math.round((RESET - NOW) / 1000);
    // "Sat 14:00" three hours from now reads as a week away.
    const soon = new Date(NOW);
    soon.setHours(soon.getHours() + 3);
    expect(limits.formatWhen(p(soon.getTime()), rem)).toContain("today ");
    const tomorrow = new Date(NOW);
    tomorrow.setDate(tomorrow.getDate() + 1);
    expect(limits.formatWhen(p(tomorrow.getTime()), rem)).toContain("tomorrow ");
  });

  test("formatWhen says `next` for the weekday seven days out", () => {
    // A weekly window is exactly seven days wide, so its far end lands on
    // TODAY'S weekday name: a fresh window that empties a week from now says
    // "Mon" on a Monday, which reads as five minutes ago.
    const rem = Math.round((RESET - NOW) / 1000);
    const week = new Date(NOW);
    week.setDate(week.getDate() + 7);
    const text = limits.formatWhen(projectionOf({ emptyAt: week.getTime() }), rem);
    const weekday = week.toLocaleDateString(undefined, { weekday: "short" });
    expect(text).toContain(`next ${weekday} `);
  });

  test("formatWhen is past tense once the window is already empty", () => {
    // `project()` pins `emptyAt` to `now` the moment the gauge reads 100%, so
    // this is the ≥100% card — and "empty ~today 15:38", printed at 15:38, is a
    // prediction about the past.
    const rem = Math.round((RESET - NOW) / 1000);
    const text = limits.formatWhen(projectionOf({ emptyAt: NOW, status: "over" }), rem);
    expect(text).toStartWith(`empty since ${localHm(new Date(NOW))}`);
    expect(text).not.toContain("~");
  });

  test("formatWhen drops the countdown clause inside the last minute", () => {
    // `formatCountdown` answers "now" at or under 30 seconds, and
    // "· now before the reset" is not a sentence.
    const p = projectionOf({ emptyAt: NOW + 20 * HOUR, status: "over" });
    const text = limits.formatWhen(p, Math.round((NOW + 20 * HOUR - NOW) / 1000) + 20);
    expect(text).not.toContain("before the reset");
    expect(text).toStartWith("empty ~");
  });

  test("formatWhen keeps the unclamped landing when the window never empties", () => {
    expect(limits.formatWhen(projectionOf({ emptyAt: null, landing: 349 }), 1000)).toBe(
      "lands ~349% at reset",
    );
  });

  test("formatWhen quotes the band's landing interval, and only that branch", () => {
    // The clause is the TERMINAL P10/P90 pair — the only column that answers the
    // same question `lands ~N%` does.
    const p = withBand({ emptyAt: null, landing: 92 });
    const hi = p.p90![p.p90!.length - 1]![1];
    const lo = p.p10![p.p10!.length - 1]![1];
    expect(limits.formatWhen(p, 1000)).toBe(
      `lands ~92% at reset · likely ${Math.round(lo)}–${Math.round(hi)}%`,
    );
    // Without the fields — every card but the weekly one, and any older server —
    // the sentence is exactly what it was.
    expect(limits.formatWhen(projectionOf({ emptyAt: null, landing: 92 }), 1000)).toBe(
      "lands ~92% at reset",
    );
    // And NOT on the `empty ~…` branch: that names an instant, and a percentage
    // range is not a spread on a clock time.
    const emptying = withBand({ emptyAt: NOW + 20 * HOUR, status: "over" });
    expect(limits.formatWhen(emptying, Math.round((RESET - NOW) / 1000))).not.toContain("likely");
  });

  test("an empty projection path falls back to the straight-line lines", () => {
    // `points[0]` is read for "now". An empty array there is not a blank card —
    // it is a throw inside `renderLimits` that takes the whole overview down.
    // `project()` always returns the anchor, so this is version skew.
    const broken = projectionOf({ points: [], emptyAt: NOW + HOUR });
    const [rates, verdict] = limits.paceNotes(paceOf(broken));
    expect(rates!.textContent).toBe("0.7%/h now (≈ $8.00/h) · 0.8%/h to spare");
    expect(verdict!.textContent).toContain("lands ~92% at reset");
    // And called directly it still answers rather than throwing: `landing` needs
    // no anchor, so it is the one figure a pathless projection can still print.
    expect(limits.formatWhen(broken, 1000)).toBe(`lands ~${Math.round(broken.landing)}% at reset`);
  });

  test("the projection's note lines are $/RUNNING hour, and say what they know", () => {
    const [rates, verdict] = limits.paceNotes(paceOf(projectionOf()));
    expect(rates!.textContent).toBe("≈ $12.40/h while running · $8.10/h to spare");
    // The risk this clause exists to cover: the card would otherwise read as a
    // measurement of the week ahead rather than a projection off four weeks of
    // habit.
    expect(rates!.title).toContain("last 4 weeks");
    // The pill takes the PROJECTION's status, not the pace's ("tight" here), so
    // it cannot contradict the sentence it introduces.
    expect(verdict!.querySelector(".pace-pill")!.className).toBe("pace-pill ok");
    expect(verdict!.textContent).toContain("lands ~");
  });

  test("a window without a projection keeps today's two lines verbatim", () => {
    // The 5-hour and Fable cards, and any weekly window before the status line
    // first reports 1%. Structural, not literal: `now` vs `avg` and the inline
    // $/h both depend on the basis.
    const [rates, verdict] = limits.paceNotes(paceOf(null));
    expect(rates!.textContent).toBe("0.7%/h now (≈ $8.00/h) · 0.8%/h to spare");
    expect(verdict!.querySelector(".pace-pill")!.className).toBe("pace-pill tight");
    expect(verdict!.textContent).toContain("lands ~92% at reset");
    expect(rates!.title).not.toContain("last 4 weeks");
  });

  // A CLAUDE GAUGE THE STATUS LINE REPORTS AT 100%. `computePace` pins
  // `exhaustsInSeconds` to 0 there, and `formatCountdown(0)` is the word "now",
  // so the "over" branch used to compose "empty in now — ~4d 2h short of the
  // reset". This lives with the Claude cases, not with the opencode ones,
  // because `paceNotes` is SHARED: the opencode budget card is what made the
  // branch routine (its percentage is unclamped), but the wording change
  // reaches every card and nothing here covered the 100% case.
  test("a window already at its limit says so, rather than 'empty in now'", () => {
    const spent: Pace = {
      ...paceOf(null),
      status: "over",
      exhaustsInSeconds: 0,
      remainingSeconds: 4 * 86_400 + 2 * 3600,
      projectedEndPercentage: 140,
    };
    const [, verdict] = limits.paceNotes(spent);
    expect(verdict!.textContent).toContain("already empty");
    expect(verdict!.textContent).toContain("4d 2h still to go");
    expect(verdict!.textContent).not.toContain("empty in now");
    expect(verdict!.querySelector(".pace-pill")!.className).toBe("pace-pill over");
  });

  // ...and a window genuinely running out keeps the countdown it always had.
  test("a window still burning down keeps the 'empty in' countdown", () => {
    const burning: Pace = {
      ...paceOf(null),
      status: "over",
      exhaustsInSeconds: 3600,
      remainingSeconds: 4 * 86_400,
      projectedEndPercentage: 140,
    };
    const [, verdict] = limits.paceNotes(burning);
    expect(verdict!.textContent).toContain("empty in 1h");
    expect(verdict!.textContent).toContain("short of the reset");
    expect(verdict!.textContent).not.toContain("already empty");
  });

  test("the null-budget window (0% used) still gets today's lines", () => {
    // `estimateLimit` returns null at `usedPercentage: 0`, so there is no
    // budget, no projection, and every $ figure on the block is null. The card
    // must still render both lines rather than printing "≈ $NaN/h".
    const bare: Pace = {
      ...paceOf(null),
      avgPctPerHour: 0,
      recentPctPerHour: null,
      basis: "average",
      projectedEndPercentage: 0,
      averageProjectedEndPercentage: 0,
      status: "ok",
      allowanceUSDPerHour: null,
      recentUSDPerHour: null,
      allowanceTokensPerHour: null,
      recentTokensPerHour: null,
    };
    const [rates, verdict] = limits.paceNotes(bare);
    expect(rates!.textContent).toBe("0%/h avg · 0.8%/h to spare");
    expect(rates!.textContent).not.toContain("NaN");
    expect(verdict!.textContent).toContain("lands ~0% at reset");
  });
});

// --- the subagent drill-down SHEET (agent-sheet PR 2) ------------------------
//
// Everything this block guards is invisible in a screenshot and obvious in a key
// press: an overlay that survives navigation, a body scroll lock that is never
// released, a focus trap that lets Tab escape onto the bars behind the scrim, a
// staleness guard that goes stale on a window drag and strands a cold agent on
// its skeleton forever.
//
// It drives the REAL render (`renderSessionTimeline`) rather than the sheet in
// isolation, because most of what can break lives in the seam between them — the
// rebuild rule, the two teardown paths, the traversal set. `mount()` is
// deliberately NOT used: it belongs to the entry-seam block above, it is
// idempotent (so only one block in this file can own it), and its polling timers
// have no business in a test about a dialog.
describe("the subagent sheet", () => {
  let client: typeof import("../src/webclient");
  let sheet: typeof import("../src/agentsheet");

  const SESSION = "sess-sheet";
  const T0 = Date.parse("2026-07-31T09:00:00.000Z");

  /**
   * EVERY TEST GETS ITS OWN AGENT IDS. The response cache in `agentsheet.ts` is
   * module-level, keyed `<session>:<agent>`, and deliberately has no reset — it
   * mirrors immutable transcript history, so nothing in the app ever needs to
   * clear it. Reusing `a1` across tests therefore served the FIRST test's report
   * to all the others, which is how this counter came to exist.
   */
  let idn = 0;
  const id = (n: number): string => `a${idn}-${n}`;

  /** What `/api/session-agent` answers, per agent id. Set per test. */
  let details: Record<string, unknown> = {};
  /** Agent ids whose response is HELD until the test releases it — the cold path. */
  let held: Record<string, ((v: unknown) => void) | null> = {};
  /** How many `/api/session-agent` requests the stub has answered, per agent id. */
  let fetches: Record<string, number> = {};
  /** …and how many `/api/session-agent-step` ones, which are a different event. */
  let stepFetches: Record<string, number> = {};
  /**
   * The real `fetch`, captured in `beforeAll` and NOT at describe-collection
   * time. Bun collects every `describe` body in this file before a single test
   * runs, and `test/happydom.ts` registers happy-dom's globals somewhere in
   * there — a `const realFetch = globalThis.fetch` at this level can therefore
   * capture whichever `fetch` happened to be installed at collection, and
   * `afterAll` would then restore that one over the registrar's. Captured where
   * it is used, one line above the stub that replaces it, the pair cannot drift.
   */
  let realFetch: typeof globalThis.fetch;
  /**
   * THE ROUTER FROM THE BLOCK ABOVE, HELD OFF.
   *
   * `mount()` is once per process and the entry-seam block owns it, so its
   * `hashchange` → `renderRoute` listener is still on `window` here. Two facts
   * make that fatal for this block: happy-dom fires `hashchange` for
   * `history.pushState` as well as for a hash assignment (browsers do not), and
   * it fires it a TICK LATE — so every `pushSessionHash` this block provokes
   * lands a route render in the middle of the very next `await`, which
   * `resetAgentSelection`s the open sheet away and paints a 404 error box over
   * the page. A capture-phase listener registered later still runs FIRST on the
   * target itself, which is what makes this suppression possible at all.
   *
   * What it does NOT hide: the route transitions this block cares about are
   * driven directly, through the exported `openAgentFromRoute` (the same-session
   * fast path's whole body) and `resetAgentSelection` (the route teardown).
   */
  const holdOffRouter = (e: Event): void => e.stopImmediatePropagation();

  beforeAll(async () => {
    client = await import("../src/webclient");
    sheet = await import("../src/agentsheet");
    window.addEventListener("hashchange", holdOffRouter, true);
    realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost:8787/");
      const agent = url.searchParams.get("agent") ?? "";
      // `/api/session-agent-step` — one step at full length, served out of the
      // same `details` the list came from, exactly as the real route re-reads
      // the same file. Counted apart: a test about how many times the SHEET
      // fetched must not be moved by a reader opening a call.
      if (url.pathname.endsWith("/session-agent-step")) {
        stepFetches[agent] = (stepFetches[agent] ?? 0) + 1;
        const list = details[agent] as { steps?: unknown[]; filesPrefix?: string } | undefined;
        if (list === undefined) return new Response("not found", { status: 404 });
        const index = Number(url.searchParams.get("step"));
        return new Response(
          JSON.stringify({
            agentId: agent,
            index,
            available: true,
            step: list.steps?.[index] ?? null,
            ...(list.filesPrefix === undefined ? {} : { filesPrefix: list.filesPrefix }),
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      fetches[agent] = (fetches[agent] ?? 0) + 1;
      const body = details[agent];
      if (body === undefined) return new Response("not found", { status: 404 });
      if (Object.hasOwn(held, agent)) {
        await new Promise<void>((r) => {
          held[agent] = r as unknown as (v: unknown) => void;
        });
      }
      return new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch;
  });
  afterAll(() => {
    globalThis.fetch = realFetch;
    window.removeEventListener("hashchange", holdOffRouter, true);
    sheet.closeAgentSheet({ restoreFocus: false });
    client.resetAgentSelection();
  });

  /** One timeline span; `agentId: null` is a main-loop or unlinked row. */
  function span(agentId: string | null, over: Partial<TimelineSpan> = {}): TimelineSpan {
    return {
      agentId,
      agentType: "general-purpose",
      skill: null,
      model: "claude-opus-5",
      // Long stopped, so `maybeStillRunning` is false unless a test says otherwise.
      startIso: new Date(T0).toISOString(),
      endIso: new Date(T0 + 60_000).toISOString(),
      costUSD: 1.25,
      totalTokens: 1000,
      messages: 7,
      workflowId: null,
      ...over,
    };
  }

  function timeline(agents: TimelineSpan[]): import("../src/webclient").SessionTimeline {
    return {
      sessionId: SESSION,
      generatedAt: new Date(T0).toISOString(),
      main: span(null, { agentType: null }),
      agents,
    };
  }

  function detail(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      agentId: "x",
      prompt: "do the thing",
      result: "did the thing",
      toolCounts: { Bash: 2 },
      available: true,
      promptTruncated: false,
      resultTruncated: false,
      ...over,
    };
  }

  /** Let the microtask queue and the fetch stub settle. */
  async function tick(): Promise<void> {
    for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 1));
  }

  /**
   * A session page with `agents` on its chart, painted into `#app` the way
   * `renderSessionDetail` paints it — the sheet mounts as a CHILD of that node,
   * so the test document has to have one.
   */
  function paintTimeline(agents: TimelineSpan[]): HTMLElement {
    const app = document.createElement("main");
    app.id = "app";
    document.body.append(app);
    app.append(client.renderSessionTimeline(timeline(agents), 900));
    return app;
  }

  function bars(): SVGElement[] {
    return [...document.querySelectorAll<SVGElement>("rect[data-agent-bar]")];
  }
  function barFor(agentId: string): SVGElement {
    const n = bars().find((b) => b.getAttribute("data-agent-bar") === agentId);
    expect(n).toBeDefined();
    return n!;
  }
  function press(key: string, over: KeyboardEventInit = {}): void {
    document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...over }));
  }
  function sheetNode(): HTMLElement | null {
    return document.querySelector<HTMLElement>(".agent-sheet");
  }
  function panelInert(): boolean {
    return document.getElementById("app")!.querySelector(".panel")!.hasAttribute("inert");
  }
  /**
   * Put the URL somewhere without spending a history entry — `replaceState`, not
   * `location.hash =`, so the `history.length` assertions below are measuring
   * what the app did and not what the setup did.
   */
  function setHash(h: string): void {
    history.replaceState(null, "", h);
  }

  beforeEach(() => {
    idn++;
    details = {};
    held = {};
    fetches = {};
    stepFetches = {};
    setHash("#");
    // Every test leaves through this door, so a failure mid-test cannot leak a
    // scroll lock or a document key binding into the next one.
    sheet.closeAgentSheet({ restoreFocus: false });
    client.resetAgentSelection();
    document.body.replaceChildren();
  });

  // --- the traversal set ----------------------------------------------------

  test("the J/K set leads with the main loop, then every agent WITH an id", () => {
    // The main-loop span is not in `agents` at all (it is `t.main`), so it is
    // prepended under the sentinel — it is the first row the chart draws and it
    // has a transcript of its own to open. A subagent row with no id has none:
    // no URL, no fetch, nothing to open, so it stays out. The server's start
    // order must survive.
    const t = timeline([span(id(1)), span(null), span(id(2)), span(id(3))]);
    expect(client.timelineAgentOrder(t)).toEqual(["main", id(1), id(2), id(3)]);
  });

  test("a session with no main-loop row does not put the sentinel in the set", () => {
    // `t.main` is null when the payload has no main span, and a traversal set
    // that named it anyway would step J onto a row that is not drawn.
    const t = { ...timeline([span(id(1))]), main: null };
    expect(client.timelineAgentOrder(t)).toEqual([id(1)]);
  });

  test("the main-loop row is a control, keyed by the sentinel", () => {
    paintTimeline([span(id(1))]);
    // Two rows are drawn (main + one agent); BOTH are clickable now, and the
    // main one carries the sentinel rather than a null it could not put in an
    // attribute at all.
    expect(bars().map((b) => b.getAttribute("data-agent-bar"))).toEqual(["main", id(1)]);
    expect(document.querySelectorAll("rect.tl-click").length).toBe(2);
  });

  // --- opening, closing, and where focus goes -------------------------------

  test("clicking a bar opens the sheet; Escape closes it and focus returns to that bar", async () => {
    details = { [id(2)]: detail() };
    paintTimeline([span(id(1)), span(id(2))]);
    const bar = barFor(id(2));
    (bar as unknown as HTMLElement).focus();
    click(bar);
    await tick();

    const node = sheetNode();
    expect(node).not.toBeNull();
    expect(node!.getAttribute("role")).toBe("dialog");
    expect(node!.getAttribute("aria-modal")).toBe("true");
    expect(node!.textContent).toContain("did the thing");
    // Focus is INSIDE the dialog, not left on the bar behind the scrim.
    expect(node!.contains(document.activeElement)).toBe(true);
    expect(document.body.style.overflow).toBe("hidden");

    press("Escape");
    expect(sheetNode()).toBeNull();
    // …and back on the bar that opened it — re-queried by id, never held.
    expect(document.activeElement).toBe(barFor(id(2)) as unknown as Element);
  });

  test("the scrim closes it too, and the close rewrites the hash without a second entry", async () => {
    details = { [id(1)]: detail() };
    paintTimeline([span(id(1)), span(id(2))]);
    setHash("#/session/" + SESSION);
    const before = history.length;
    click(barFor(id(1)));
    await tick();
    expect(location.hash).toBe("#/session/" + SESSION + "/agent/" + id(1));
    // Entering the drill-down PUSHES once.
    expect(history.length).toBe(before + 1);

    click(document.querySelector(".agent-scrim")!);
    expect(sheetNode()).toBeNull();
    expect(location.hash).toBe("#/session/" + SESSION);
    // Leaving it REPLACES: a whole drill-down costs one press of Back.
    expect(history.length).toBe(before + 1);
  });

  test("J walks the rows in start order and wraps through the main loop, on ONE history entry", async () => {
    for (const n of [1, 2, 3]) details[id(n)] = detail();
    // The main loop is a destination now, and it LEADS the set — so the wrap
    // past the last agent lands on it rather than back on the first agent.
    details["main"] = detail({ agentId: "main", prompt: null });
    paintTimeline([span(id(1)), span(id(2)), span(id(3))]);
    setHash("#/session/" + SESSION);
    click(barFor(id(1)));
    await tick();
    const afterOpen = history.length;
    const at = (n: number) => "#/session/" + SESSION + "/agent/" + id(n);
    const atMain = "#/session/" + SESSION + "/agent/main";

    press("j");
    await tick();
    expect(location.hash).toBe(at(2));
    press("j");
    await tick();
    expect(location.hash).toBe(at(3));
    // …and round the end, onto the main loop and then back to the first agent.
    press("j");
    await tick();
    expect(location.hash).toBe(atMain);
    press("j");
    await tick();
    expect(location.hash).toBe(at(1));
    press("k");
    await tick();
    expect(location.hash).toBe(atMain);
    press("k");
    await tick();
    expect(location.hash).toBe(at(3));
    press("k");
    await tick();
    expect(location.hash).toBe(at(2));

    // Seven moves, zero new entries.
    expect(history.length).toBe(afterOpen);
    expect(sheetNode()!.textContent).toContain("did the thing");
    expect(barFor(id(2)).classList.contains("tl-selected")).toBe(true);
    expect(barFor(id(1)).classList.contains("tl-selected")).toBe(false);
  });

  test("the ARROWS are the reader's — they scroll the report, they do not walk agents", async () => {
    // They used to do both, `preventDefault`ed on the false premise that
    // ArrowDown would scroll the page behind the scrim (`body { overflow:
    // hidden }` already prevents that). The cost was the only keyboard way to
    // read a long report: the sheet body is the scroll container, and Arrow /
    // Page / Space are how a keyboard drives one.
    for (const n of [1, 2]) details[id(n)] = detail();
    paintTimeline([span(id(1)), span(id(2))]);
    setHash("#/session/" + SESSION);
    click(barFor(id(1)));
    await tick();
    const at1 = "#/session/" + SESSION + "/agent/" + id(1);
    expect(location.hash).toBe(at1);

    for (const key of ["ArrowDown", "ArrowUp", "PageDown", " "]) {
      press(key);
      await tick();
      // Neither the agent nor the URL moved…
      expect(location.hash).toBe(at1);
    }
    expect(sheetNode()!.textContent).toContain("did the thing");

    // …and the body is a control the keyboard can actually land on and drive.
    const body = sheetNode()!.querySelector<HTMLElement>(".sheet-body")!;
    expect(body.getAttribute("tabindex")).toBe("0");
    expect(body.getAttribute("role")).toBe("region");
    expect(body.getAttribute("aria-label")).toBeTruthy();
    // It is in the sheet's Tab cycle, so Tab reaches it without leaving the
    // dialog (the trap only knows about focusable descendants).
    const focusables = [
      ...sheetNode()!.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ];
    expect(focusables).toContain(body);
  });

  test("J/K starts the next agent's report at the TOP, a show-more keeps the reader's place", async () => {
    // One node is reused for every agent's body, and its scroll restore was
    // unconditional — so stepping to the next agent dropped the reader wherever
    // they had been in the previous one's report.
    for (const n of [1, 2]) details[id(n)] = detail({ result: "L".repeat(5000) });
    paintTimeline([span(id(1)), span(id(2))]);
    click(barFor(id(1)));
    await tick();
    const body = sheetNode()!.querySelector<HTMLElement>(".sheet-body")!;

    // A same-agent repaint (the clamp toggle) RESTORES.
    body.scrollTop = 240;
    click(sheetNode()!.querySelector<HTMLElement>('.show-more[data-block="result"]')!);
    expect(body.scrollTop).toBe(240);

    // A different agent is an arrival, not a return.
    body.scrollTop = 240;
    press("j");
    await tick();
    expect(location.hash).toContain(id(2));
    expect(sheetNode()!.querySelector<HTMLElement>(".sheet-body")!.scrollTop).toBe(0);
  });

  test("Tab from the last control in the sheet returns to the first", async () => {
    details = { [id(1)]: detail() };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();

    const node = sheetNode()!;
    // The same set the trap walks — which is not "the buttons": the scroll
    // container is a tab stop too (it is how a keyboard scrolls the report), and
    // it is the LAST one, so a cycle asserted over buttons alone would be
    // asserting against a trap that no longer exists.
    const focusable = [
      ...node.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ];
    expect(focusable.length).toBeGreaterThan(1);
    expect(focusable[focusable.length - 1]!.classList.contains("sheet-body")).toBe(true);
    focusable[focusable.length - 1]!.focus();
    press("Tab");
    expect(document.activeElement).toBe(focusable[0]!);
    // …and backwards off the first.
    press("Tab", { shiftKey: true });
    expect(document.activeElement).toBe(focusable[focusable.length - 1]!);
    // The page behind the scrim is inert while it is up — `aria-modal` alone is
    // an announcement, not an enforcement.
    expect(panelInert()).toBe(true);
  });

  // --- the two teardown paths ----------------------------------------------

  test("a route change takes the overlay, the scroll lock AND the key bindings", async () => {
    details = { [id(1)]: detail() };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    expect(sheetNode()).not.toBeNull();

    // What every route change runs on its way out.
    client.resetAgentSelection();

    expect(sheetNode()).toBeNull();
    expect(document.querySelector(".agent-scrim")).toBeNull();
    expect(document.body.style.overflow).toBe("");
    expect(panelInert()).toBe(false);
    // The bindings are gone: J on a page with no sheet must not touch the hash.
    setHash("#/nowhere");
    press("j");
    await tick();
    expect(location.hash).toBe("#/nowhere");
  });

  test("browser Back within a session — the path that never reaches the route reset", async () => {
    details = { [id(1)]: detail() };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    expect(sheetNode()).not.toBeNull();

    // `renderRoute`'s same-session fast path, verbatim: it calls the open hook
    // with whatever the URL says (here, no agent) and RETURNS —
    // `resetAgentSelection` never runs, so this is the only thing that can close
    // the sheet.
    client.openAgentFromRoute(null);

    expect(sheetNode()).toBeNull();
    expect(document.querySelector(".agent-scrim")).toBeNull();
    expect(document.body.style.overflow).toBe("");
    expect(panelInert()).toBe(false);
    setHash("#/nowhere");
    press("j");
    await tick();
    expect(location.hash).toBe("#/nowhere");
  });

  test("a deep link opens the sheet without a click", async () => {
    details = { [id(2)]: detail() };
    paintTimeline([span(id(1)), span(id(2))]);
    // What the session route does at the bottom of its first paint.
    client.openAgentFromRoute(id(2));
    await tick();
    expect(sheetNode()!.textContent).toContain("did the thing");
    expect(barFor(id(2)).classList.contains("tl-selected")).toBe(true);
  });

  // --- the rebuild rule -----------------------------------------------------

  test("a rebuild with the sheet open leaves it alone — node, expansion and scroll", async () => {
    details = { [id(1)]: detail({ result: "L".repeat(5000) }) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();

    const node = sheetNode()!;
    // Expand the clamped report, then scroll the body.
    click(node.querySelector<HTMLElement>('.show-more[data-block="result"]')!);
    expect(node.textContent).toContain("show less");
    const body = node.querySelector<HTMLElement>(".sheet-body")!;
    body.scrollTop = 120;

    // The real late-payload rebuild. It re-issues `applyAgent` for the open
    // agent against a chart of brand-new nodes.
    client.rebuildOpenTimeline();
    await tick();

    // Same node, same expansion, same place — and the bar highlight followed the
    // rebuild onto the NEW bar.
    expect(sheetNode()).toBe(node);
    expect(node.textContent).toContain("show less");
    expect(body.scrollTop).toBe(120);
    expect(barFor(id(1)).classList.contains("tl-selected")).toBe(true);
    // …and the focus trap survived it. "Do nothing to the sheet" has exactly one
    // exception: the panel behind the scrim is a NEW node, and the `inert` that
    // was on the old one went out of the document with it.
    expect(panelInert()).toBe(true);
  });

  test("a cold agent's response still lands after a rebuild — the moved staleness guard", async () => {
    // The exact deep-link + extras race. The old guard hung off the per-render
    // detail slot, which the rebuild destroyed; it only self-healed because the
    // rebuild re-issued the fetch. Under the rebuild rule it cannot, so a guard
    // that went stale here would strand this sheet on its skeleton forever.
    details = { [id(1)]: detail({ result: "the late answer" }) };
    held = { [id(1)]: null };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    expect(sheetNode()!.textContent).toContain("Loading prompt…");

    client.rebuildOpenTimeline();
    await tick();
    expect(sheetNode()!.textContent).toContain("Loading prompt…");

    held[id(1)]!(null); // the response lands, on a chart that has been replaced
    await tick();
    expect(sheetNode()!.textContent).toContain("the late answer");
  });

  test("the dead layout buttons say WHICH kind of nothing they are dead for", async () => {
    // Three states, three sentences. "No steps to lay out for this agent" is a
    // claim about the transcript, and it was being made about a response that
    // had not arrived and about one that never did.
    const titles = () =>
      [...sheetNode()!.querySelectorAll<HTMLButtonElement>(".sheet-btn[data-layout]")].map(
        (b) => b.title,
      );
    details = { [id(1)]: withSteps(steps(4), { result: "done" }) };
    held = { [id(1)]: null };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    expect(titles()).toEqual(["loading the feed…", "loading the feed…"]);

    held[id(1)]!(null);
    await tick();
    // The feed landed: both buttons live, and the pressed pair is back.
    expect(titles()).toEqual([
      "chapters, with the outline and the rails",
      "every step as one filterable list",
    ]);
    expect(sheetNode()!.querySelector('.sheet-btn[data-layout="story"]')!.getAttribute(
      "aria-pressed",
    )).toBe("true");

    // …and a fetch that FAILED is not evidence about the transcript either. The
    // stub 404s an agent it has no fixture for, which is what `getJSON` rejects
    // on.
    held = {};
    details = {};
    paintTimeline([span(id(2))]);
    click(barFor(id(2)));
    await tick();
    expect(sheetNode()!.querySelector(".sheet-body .warn")).not.toBeNull();
    expect(titles()).toEqual([
      "couldn't load this agent's feed",
      "couldn't load this agent's feed",
    ]);
    // Pressing one over the error does not swap the message for a skeleton —
    // `pickLayout` refuses on the same predicate the paint uses.
    click(sheetNode()!.querySelector<HTMLElement>('.sheet-btn[data-layout="log"]')!);
    expect(sheetNode()!.querySelector(".sheet-body .warn")).not.toBeNull();
  });

  // --- the empty states -----------------------------------------------------

  test("row 1: no prompt and no report — the reason IS the body", async () => {
    details = {
      [id(1)]: detail({
        prompt: null,
        result: null,
        available: false,
        reason: "file-missing",
        toolCounts: {},
      }),
    };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const node = sheetNode()!;
    expect(node.querySelector(".agent-empty")!.textContent).toBe(
      "This agent's transcript is no longer on disk.",
    );
    // …and nothing else competing with it: no report line, no Prompt block.
    expect(node.querySelectorAll(".agent-empty").length).toBe(1);
    expect(node.querySelector(".agent-block")).toBeNull();
    expect(node.textContent).not.toContain("No final report recorded");
  });

  test("row 1 tolerates a response with NO reason at all", async () => {
    // The third `available: false` path in transcripts.ts (an unresolvable
    // relative key) sets no `reason`, and a bare `AGENT_REASONS[reason]` lookup
    // would put `undefined` on screen.
    details = {
      [id(1)]: detail({ prompt: null, result: null, available: false, toolCounts: {} }),
    };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    expect(sheetNode()!.querySelector(".agent-empty")!.textContent).toBe(
      "No prompt recorded for this agent.",
    );
  });

  test("row 2: a reason WITH a report — the report renders, the reason is scoped to the prompt", async () => {
    details = {
      [id(1)]: detail({ prompt: null, result: "the finding", reason: "no-prompt-in-agent-file" }),
    };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const node = sheetNode()!;
    expect(node.textContent).toContain("the finding");
    // The "pre-warmed and never given a task" copy would be falsified by the
    // report above it — so it belongs to the Prompt block and nowhere else.
    const empty = node.querySelector<HTMLElement>(".agent-empty")!;
    const block = empty.closest(".agent-block");
    expect(block).not.toBeNull();
    expect(block!.querySelector(".agent-block-label")!.textContent).toBe("Prompt");
    expect(empty.textContent).toContain("pre-warmed");
  });

  test("row 3: still running reads differently from finished-with-no-report", async () => {
    details = { [id(1)]: detail({ result: null }), [id(2)]: detail({ result: null }) };
    const now = Date.now();
    paintTimeline([
      // Last message a moment ago: inside the window where silence is
      // indistinguishable from ingest lag.
      span(id(1), {
        startIso: new Date(now - 30_000).toISOString(),
        endIso: new Date(now - 5_000).toISOString(),
      }),
      span(id(2)), // 2026-07-31, long stopped
    ]);

    click(barFor(id(1)));
    await tick();
    expect(sheetNode()!.querySelector(".agent-empty")!.textContent).toBe(
      "Still running — no final report yet.",
    );

    click(barFor(id(2)));
    await tick();
    expect(sheetNode()!.querySelector(".agent-empty")!.textContent).toContain(
      "No final report recorded",
    );
  });

  // --- the header -----------------------------------------------------------

  test("the header states what the span knows, and renders no effort pill it cannot back", async () => {
    details = { [id(1)]: detail() };
    paintTimeline([span(id(1), { skill: "fable-orchestrate" })]);
    click(barFor(id(1)));
    await tick();
    const node = sheetNode()!;
    const stats = [...node.querySelectorAll(".sheet-stat .k")].map((n) => n.textContent);
    // No `steps` and no `files` — this response carries no feed, and the header
    // does not get to state a count it has not been given. "tool calls" IS
    // there: it comes from `toolCounts`, which the route sources from the DETAIL
    // half (read from the PARENT's transcript) and which is non-empty here.
    expect(stats).toEqual(["messages", "tool calls", "duration", "cost", "tokens", "clock"]);
    expect(node.querySelector(".sheet-stats")!.textContent).toContain("7");
    const pills = [...node.querySelectorAll(".pill")].map((n) => n.textContent);
    expect(pills).toContain("skill: fable-orchestrate");
    // `/api/session-extras` has not landed, so the effort read is `pending` —
    // and a pending read gets NO pill rather than a wrong one.
    expect(pills.some((p) => p!.includes("effort"))).toBe(false);
    // Both layouts are offered, and neither is live: this response carries no
    // feed. `aria-disabled` rather than `disabled`, so the reason in the title
    // is reachable by keyboard — see `paintLayoutButtons`.
    const buttons = [...node.querySelectorAll<HTMLButtonElement>(".sheet-actions button")];
    expect(buttons.map((b) => b.textContent)).toEqual(["Story", "Log", "↑", "↓", "✕"]);
    expect(buttons[1]!.getAttribute("aria-disabled")).toBe("true");
    expect(buttons[1]!.disabled).toBe(false);
  });

  test("the effort pill arrives with a LATE /api/session-extras, on an already-open sheet", async () => {
    // The deep-link case, which is every cold open: the sheet reads effort at
    // open, `/api/session-extras` lands after first paint, and the rebuild it
    // triggers is (correctly) a no-op for an open sheet — so without a seam of
    // its own this sheet could never show the pill the README promises.
    details = { [id(1)]: detail() };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const pills = () => [...sheetNode()!.querySelectorAll(".pill")].map((n) => n.textContent);
    expect(pills().some((p) => p!.includes("effort"))).toBe(false);

    // The payload lands: the seam's `effortFor` now has an answer where a
    // moment ago it had `known: false`. (Re-registering the host is what the
    // real rebuild does too — see `renderSessionTimeline`.)
    let effortKnown = false;
    sheet.setAgentSheetHost({
      openAgent: (a) => client.openAgentFromRoute(a),
      pushHash: () => {},
      agentOrder: () => [id(1)],
      effortFor: (): RowEffort => ({
        known: effortKnown,
        levels: [{ level: "high", count: 4 }],
      }),
      flashPrompt: () => {},
      sessionPrompts: () => null,
    });
    effortKnown = true;

    // …and the route asks the open sheet to re-read that ONE field.
    sheet.refreshAgentSheetHeader();
    expect(pills().some((p) => p!.includes("effort"))).toBe(true);
    // Idempotent: a second landing must not stack a second pill.
    sheet.refreshAgentSheetHeader();
    expect(pills().filter((p) => p!.includes("effort")).length).toBe(1);
    // …and it drops again if the answer goes away, rather than going stale.
    effortKnown = false;
    sheet.refreshAgentSheetHeader();
    expect(pills().some((p) => p!.includes("effort"))).toBe(false);
  });

  // --- what a NON-final answer is worth ------------------------------------

  test("a still-running agent is re-asked on every open — the answer is not pinned", async () => {
    // `available: false` and a null `result` are deliberately NOT cached (see
    // `cacheAgentDetail`), and the paint buffer that holds them for the page's
    // life must not stand in for the fetch: consulting it instead told the
    // reader "Still running — no final report yet" for as long as the tab was
    // open, however long ago the agent actually filed its report.
    const now = Date.now();
    details = { [id(1)]: detail({ result: null }) };
    paintTimeline([
      span(id(1), {
        startIso: new Date(now - 30_000).toISOString(),
        endIso: new Date(now - 5_000).toISOString(),
      }),
    ]);

    click(barFor(id(1)));
    await tick();
    expect(sheetNode()!.querySelector(".agent-empty")!.textContent).toBe(
      "Still running — no final report yet.",
    );
    expect(fetches[id(1)]).toBe(1);

    client.openAgentFromRoute(null);
    expect(sheetNode()).toBeNull();

    // The agent finished while the sheet was shut.
    details[id(1)] = detail({ result: "the report, at last" });
    click(barFor(id(1)));
    await tick();
    expect(fetches[id(1)]).toBe(2);
    expect(sheetNode()!.textContent).toContain("the report, at last");
    expect(sheetNode()!.querySelector(".agent-empty")).toBeNull();

    // …and now that the answer IS final, it is cached: a third open costs
    // nothing, which is what makes the refetch above a policy and not a leak.
    client.openAgentFromRoute(null);
    click(barFor(id(1)));
    await tick();
    expect(fetches[id(1)]).toBe(2);
  });

  // --- an agent id that names nothing ---------------------------------------

  test("routing to an unknown agent id closes the sheet instead of stranding it", async () => {
    for (const n of [1, 2]) details[id(n)] = detail({ result: "report " + n });
    paintTimeline([span(id(1)), span(id(2))]);
    click(barFor(id(1)));
    await tick();
    expect(sheetNode()!.textContent).toContain("report 1");

    // Back/Forward onto an entry whose agent this session no longer carries.
    client.openAgentFromRoute("no-such-agent");
    await tick();

    // NOT "still showing agent 1 under a URL naming another one".
    expect(sheetNode()).toBeNull();
    expect(barFor(id(1)).classList.contains("tl-selected")).toBe(false);
    expect(document.body.style.overflow).toBe("");
    expect(panelInert()).toBe(false);
  });

  test("a COLD deep link to an unknown agent rewrites the dead hash away", async () => {
    // Nothing was open to close, so the page renders correctly and the address
    // bar is the only thing left claiming an agent that does not exist — which a
    // refresh or a share reproduces, and which makes the next `pushSessionHash`
    // REPLACE (it sees a drilled-in hash) instead of pushing.
    details = { [id(1)]: detail() };
    setHash("#/session/" + SESSION + "/agent/bogus");
    const before = history.length;
    const app = paintTimeline([span(id(1))]);
    // What the session route runs at the bottom of its first paint.
    client.openAgentDeepLink(SESSION, "bogus");

    expect(sheetNode()).toBeNull();
    expect(location.hash).toBe("#/session/" + SESSION);
    // A correction, not a navigation: no new entry to press Back through.
    expect(history.length).toBe(before);
    expect(app.querySelector(".panel")).not.toBeNull(); // the page itself is fine
  });

  // --- the seam's own teardown ----------------------------------------------

  test("a route change drops the host seam, so J cannot reach the departed session", async () => {
    details = { [id(1)]: detail() };
    paintTimeline([span(id(1)), span(id(2))]);
    click(barFor(id(1)));
    await tick();

    client.resetAgentSelection();
    // The whole page goes, exactly as `app.replaceChildren` takes it.
    document.body.replaceChildren();

    // Nothing must be able to open a sheet or write that session's id into the
    // URL from here — the seam captured the departed `SessionTimeline` and every
    // closure over it.
    setHash("#/nowhere");
    client.openAgentFromRoute(id(1));
    await tick();
    expect(sheetNode()).toBeNull();
    expect(location.hash).toBe("#/nowhere");
  });

  test("a session with nothing to draw installs no host of its own", async () => {
    // The "No timeline data." early return sits ABOVE the registration, so
    // without an explicit null this page inherited the PREVIOUS session's seam.
    details = { [id(1)]: detail() };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    expect(sheetNode()).not.toBeNull();
    sheet.closeAgentSheet({ restoreFocus: false });

    // An agent-less session's panel, rendered over the top.
    const app = document.getElementById("app")!;
    app.replaceChildren(
      client.renderSessionTimeline(
        { sessionId: "other", generatedAt: new Date(T0).toISOString(), main: null, agents: [] },
        900,
      ),
    );
    expect(app.textContent).toContain("No timeline data.");

    // J on a page with no bars must not step the old session's agents.
    setHash("#/session/other");
    press("j");
    await tick();
    expect(location.hash).toBe("#/session/other");
  });

  // --- what a screen reader is told -----------------------------------------

  test("the dialog, its controls and its body are all named", async () => {
    details = { [id(1)]: detail() };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const node = sheetNode()!;

    // Named by the TITLE ROW, so J/K re-announces the agent rather than
    // repeating one constant string for every agent walked through.
    const labelledBy = node.getAttribute("aria-labelledby");
    expect(labelledBy).toBeTruthy();
    const title = document.getElementById(labelledBy!);
    expect(title).not.toBeNull();
    expect(title!.tagName).toBe("H2");
    expect(title!.textContent).toContain("general-purpose");

    // Glyph buttons announce their job, not their glyph.
    const byText = (t: string) =>
      [...node.querySelectorAll<HTMLButtonElement>(".sheet-actions button")].find(
        (b) => b.textContent === t,
      )!;
    expect(byText("↑").getAttribute("aria-label")).toBe("Previous agent");
    expect(byText("↓").getAttribute("aria-label")).toBe("Next agent");
    expect(byText("✕").getAttribute("aria-label")).toBe("Close");
    // NO PRESSED STATE while the pair is dead — this agent carries no feed, so
    // neither layout is on screen and `aria-pressed="true"` would be a claim
    // about a body that is not rendered. (The pressed pair, on an agent that
    // HAS a feed, is asserted in the Log block below.) The reason is on the
    // buttons instead, reachable because they are only `aria-disabled`.
    expect(byText("Story").hasAttribute("aria-pressed")).toBe(false);
    expect(byText("Log").hasAttribute("aria-pressed")).toBe(false);
    expect(byText("Story").getAttribute("aria-disabled")).toBe("true");
    expect(byText("Story").title).toBe("no steps to lay out for this agent");

    // Loading → content and agent → agent are silent DOM swaps otherwise — but
    // the live region is a SMALL status node, not the body: `aria-live` on the
    // body announced the entire report, and J/K queues one report per press.
    expect(node.querySelector(".sheet-body")!.hasAttribute("aria-live")).toBe(false);
    const status = node.querySelector<HTMLElement>(".sheet-status")!;
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.textContent).toContain("general-purpose");
    expect(status.textContent!.length).toBeLessThan(120);

    // The bar says what it DOES (opens a dialog) rather than claiming a
    // disclosure state it has not had since the panel became a modal.
    expect(barFor(id(1)).getAttribute("aria-haspopup")).toBe("dialog");
    expect(barFor(id(1)).hasAttribute("aria-expanded")).toBe(false);
  });

  test("a detached sheet root refuses keys and cleans up after itself", async () => {
    details = { [id(1)]: detail() };
    paintTimeline([span(id(1)), span(id(2))]);
    setHash("#/session/" + SESSION);
    click(barFor(id(1)));
    await tick();
    expect(document.body.style.overflow).toBe("hidden");

    // A route that replaced `#app` some other way: the NODE goes, the scroll
    // lock and this document listener do not.
    document.getElementById("app")!.remove();
    const hash = location.hash;

    press("j");
    await tick();
    // No step onto a foreign page…
    expect(location.hash).toBe(hash);
    // …and the document-level leftovers are gone rather than waiting for the
    // next open to notice them.
    expect(document.body.style.overflow).toBe("");
    press("j");
    await tick();
    expect(location.hash).toBe(hash);
  });

  test("closing falls back to the chart when the originating bar is gone", async () => {
    details = { [id(1)]: detail() };
    const app = paintTimeline([span(id(1)), span(id(2))]);
    click(barFor(id(1)));
    await tick();

    // The bar that opened this is replaced by a chart that does not carry it —
    // focus would otherwise drop to <body> and a keyboard reader would restart
    // from the top of the document.
    app.replaceChildren(client.renderSessionTimeline(timeline([span(id(3))]), 900));
    sheet.closeAgentSheet();
    expect(document.activeElement).not.toBe(document.body);
    expect((document.activeElement as Element).classList.contains("tl-click")).toBe(true);
  });

  test("K with the open agent missing from the traversal set goes BACKWARDS", async () => {
    // A missing index used to read as 0, which sent K forwards to the second
    // agent — the one thing "previous agent" cannot mean.
    for (const n of [1, 2, 3]) details[id(n)] = detail();
    paintTimeline([span(id(1)), span(id(2)), span(id(3))]);
    setHash("#/session/" + SESSION);
    click(barFor(id(1)));
    await tick();

    // Re-register a seam whose order does not contain the open agent — what a
    // payload that dropped the row leaves behind.
    sheet.setAgentSheetHost({
      openAgent: (a) => client.openAgentFromRoute(a),
      pushHash: (a) => setHash("#/session/" + SESSION + (a ? "/agent/" + a : "")),
      agentOrder: () => [id(2), id(3)],
      effortFor: () => ({ known: false, levels: [] }),
      flashPrompt: () => {},
      sessionPrompts: () => null,
    });

    press("k");
    await tick();
    // The LAST of the set, not the first and not the second.
    expect(location.hash).toContain(id(3));
  });

  // --- the step ribbon ------------------------------------------------------
  //
  // The GEOMETRY is tested where it lives, in `test/ribbon.test.ts`, which needs
  // no DOM. What is here is the half that only a document can answer: how many
  // tick NODES the strip ends up with, what a click on one does to the feed, and
  // that the strip is absent rather than empty when there is nothing to draw.
  //
  // happy-dom reports `clientWidth: 0`, so `ribbonWidth()` falls through to the
  // viewport — 1024px, which is a stable width to assert exact counts against.

  const RIBBON_W = Math.round(1024 * 0.956) - 32; // 947, the strip's inner width

  function ticks(): HTMLElement[] {
    return [...(sheetNode()?.querySelectorAll<HTMLElement>(".ribbon .tick") ?? [])];
  }
  function ribbonTop(): string {
    return sheetNode()?.querySelector(".ribbon-top")?.textContent ?? "";
  }
  /** Put the strip in one spacing mode, whatever the persisted preference was. */
  function setSpacing(mode: "even" | "time"): void {
    if (ribbonTop().includes("real time") !== (mode === "time")) press("t");
  }
  /** N tool steps, one every `everyMs`, `Bash` unless told otherwise. */
  function steps(n: number, over: (i: number) => Record<string, unknown> = () => ({})) {
    return Array.from({ length: n }, (_, i) => ({
      kind: "tool",
      ts: new Date(T0 + i * 1000).toISOString(),
      tool: "Bash",
      summary: "step " + i,
      input: "{}",
      durMs: 100,
      ...over(i),
    }));
  }
  /** A merged `?steps=1` response. */
  function withSteps(s: unknown[], over: Record<string, unknown> = {}) {
    return detail({
      steps: s,
      files: [],
      errors: 0,
      thinkTurns: 0,
      ...over,
    });
  }

  test("the sheet asks for the feed on the SAME fetch — ?steps=1, once", async () => {
    let url = "";
    const realGet = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      url = String(input);
      return realGet(input, init);
    }) as typeof globalThis.fetch;
    try {
      details = { [id(1)]: withSteps(steps(4)) };
      paintTimeline([span(id(1))]);
      click(barFor(id(1)));
      await tick();
    } finally {
      globalThis.fetch = realGet;
    }
    expect(url).toContain("/api/session-agent?id=");
    expect(url).toContain("&steps=1");
    // One response, one cache key, no second round trip for the feed.
    expect(fetches[id(1)]).toBe(1);
  });

  test("tick count: 4 steps → 4 ticks, in BOTH spacing modes", async () => {
    details = { [id(1)]: withSteps(steps(4)) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();

    setSpacing("even");
    expect(ticks().length).toBe(4);
    expect(ribbonTop()).toContain("4 steps");
    expect(ribbonTop()).toContain("one tick each");
    expect(ticks().map((t) => t.dataset.step)).toEqual(["0", "1", "2", "3"]);

    press("t");
    expect(ribbonTop()).toContain("spaced by real time");
    expect(ticks().length).toBe(4);
    setSpacing("even");
  });

  test("tick count: the 892-step agent BUCKETS instead of clipping", async () => {
    // The agent the clipping rule exists for (session 0080d3b9…, agent a28c747):
    // 892 ticks need 1,783px and the strip has 947.
    details = { [id(1)]: withSteps(steps(892)) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();

    setSpacing("even");
    // The strip SAYS its resolution, and the DOM matches what it said. "up to"
    // is optional in the pattern because 892 does not divide by the bucket size
    // — the last tick stands for fewer steps, and the caption hedges when it
    // does (see `ribbonLabel`).
    const said = /1 tick = (?:up to )?(\d+) steps/.exec(ribbonTop());
    expect(said).not.toBeNull();
    const perTick = Number(said![1]);
    expect(perTick).toBeGreaterThan(1);
    expect(ticks().length).toBe(Math.ceil(892 / perTick));
    // …and it fits: a tick is 2px plus a 1px gap.
    expect(ticks().length * 3).toBeLessThanOrEqual(RIBBON_W + 1);

    // T mode: positioned by clock, and NO TWO TICKS OVERLAP. This is the
    // assertion index bucketing cannot make — the ticks are placed by time.
    press("t");
    const timed = ticks();
    expect(timed.length).toBeGreaterThan(0);
    expect(timed.length).toBeLessThanOrEqual(892);
    const lefts = timed.map((t) => Number.parseFloat(t.style.left));
    for (const l of lefts) expect(Number.isFinite(l)).toBe(true);
    for (let i = 1; i < lefts.length; i++) {
      // [left, left+3) intervals, in order, disjoint.
      expect(lefts[i]!).toBeGreaterThanOrEqual(lefts[i - 1]! + 3);
    }
    expect(lefts[lefts.length - 1]! + 3).toBeLessThanOrEqual(RIBBON_W);
    setSpacing("even");
  });

  test("0 steps draws no strip at all — not a zero-height one", async () => {
    // An empty ribbon is a bordered box with nothing in it, which reads as a
    // chart that failed rather than as an agent with no steps.
    details = { [id(1)]: withSteps([]) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    expect(sheetNode()!.querySelector(".ribbon-wrap")).toBeNull();
    expect(ticks().length).toBe(0);
    // The slot itself stays — `T` and a resize need somewhere to write.
    expect(sheetNode()!.querySelector(".sheet-ribbon")).not.toBeNull();
    expect(sheetNode()!.querySelector(".sheet-ribbon")!.childNodes.length).toBe(0);
  });

  test("row 4: a zero-tool agent gets a LABELLED ribbon, not a legend", async () => {
    // 739 agents corpus-wide are narration only. Their ticks still draw (they
    // are the way into the rows), but six legend swatches would be six colours
    // the ribbon can never show.
    details = {
      [id(1)]: withSteps(
        [0, 1].map((i) => ({
          kind: "say",
          ts: new Date(T0 + i * 4000).toISOString(),
          text: "thinking about it",
          textChars: 17,
        })),
        { toolCounts: {} },
      ),
    };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    setSpacing("even");
    expect(sheetNode()!.querySelector(".ribbon-none")!.textContent).toBe(
      "this agent called no tools",
    );
    expect(sheetNode()!.querySelector(".ribbon-legend")).toBeNull();
    // Two narration ticks, both on the base height — the 1,000ms denominator
    // floor, which is what a feed with no durations lands on.
    expect(ticks().length).toBe(2);
    for (const t of ticks()) {
      expect(t.style.height).toBe("6px");
      expect(t.classList.contains("k-say")).toBe(true);
    }
  });

  test("clicking a tick reveals that step's row, opening the run it is folded into", async () => {
    details = {
      [id(1)]: withSteps(steps(6, (i) => (i === 3 ? { tool: "Edit", summary: "store.ts" } : {}))),
    };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    setSpacing("even");

    // Folded: six calls, one run chip, and NO step rows until something opens it.
    expect(sheetNode()!.querySelectorAll(".step-row").length).toBe(0);
    expect(sheetNode()!.querySelector(".run-chip")!.textContent).toContain("6 calls");

    click(ticks()[3]!);
    const rows = [...sheetNode()!.querySelectorAll<HTMLElement>(".step-row")];
    expect(rows.length).toBe(6);
    expect(rows[3]!.textContent).toContain("store.ts");
    expect(rows[3]!.querySelector(".step-dot")!.classList.contains("k-edit")).toBe(true);
    expect(rows[3]!.classList.contains("step-flash")).toBe(true);
    expect(ticks()[3]!.classList.contains("sel")).toBe(true);
    // …and only that one.
    expect(sheetNode()!.querySelectorAll(".step-flash").length).toBe(1);
    expect(sheetNode()!.querySelectorAll(".tick.sel").length).toBe(1);
    // The run STAYS open — the reveal is a way in, not a peek.
    expect(sheetNode()!.querySelector(".run-head")!.getAttribute("aria-expanded")).toBe("true");
  });

  test("a tick on a NARRATION step lands on the chapter it opens", async () => {
    // A narration line is not a row in the story — it is the chapter's heading —
    // so its tick has to reveal the chapter, and the chapter carries the same
    // `data-step` the tick does.
    details = {
      [id(1)]: withSteps([
        { kind: "say", ts: new Date(T0).toISOString(), text: "first", textChars: 5 },
        { kind: "tool", ts: new Date(T0 + 1000).toISOString(), tool: "Bash", summary: "ls", durMs: 5 },
        { kind: "say", ts: new Date(T0 + 2000).toISOString(), text: "second", textChars: 6 },
      ]),
    };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    setSpacing("even");
    click(ticks()[2]!);
    const flashed = sheetNode()!.querySelector<HTMLElement>(".step-flash")!;
    expect(flashed.classList.contains("chapter")).toBe(true);
    expect(flashed.dataset.step).toBe("2");
    expect(flashed.textContent).toContain("second");
  });

  test("a tick on the narration the fold DROPPED lands on the report card", async () => {
    // The trailing chapter that IS the report has no chapter to scroll to, and
    // the ribbon still draws its tick — so it goes to where that text lives.
    const report = "All done: the suite is green.";
    details = {
      [id(1)]: withSteps(
        [
          { kind: "tool", ts: new Date(T0).toISOString(), tool: "Bash", summary: "bun test", durMs: 9 },
          { kind: "say", ts: new Date(T0 + 1000).toISOString(), text: report, textChars: report.length },
        ],
        { result: report },
      ),
    };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    setSpacing("even");
    click(ticks()[1]!);
    const flashed = sheetNode()!.querySelector<HTMLElement>(".step-flash")!;
    expect(flashed.classList.contains("report-card")).toBe(true);
  });

  test("the ticks are a graphic, not 892 tab stops", async () => {
    // Everything the ribbon encodes is a row in the feed, which IS reachable;
    // putting a button per tick in a modal's tab cycle would mean Tabbing 226
    // times to reach the report.
    details = { [id(1)]: withSteps(steps(20)) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    expect(sheetNode()!.querySelector(".ribbon")!.getAttribute("aria-hidden")).toBe("true");
    expect(sheetNode()!.querySelectorAll(".ribbon button").length).toBe(0);
    const focusable = [
      ...sheetNode()!.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ];
    expect(focusable.some((n) => n.classList.contains("tick"))).toBe(false);
  });

  // --- the header the feed completes ----------------------------------------

  test("the header states steps, tool calls, files and a red error pill", async () => {
    // The acceptance agent (6ef8ee8e… / a90d49e22f80caafe): 226 steps, 198 tool
    // calls, 27 files, 4 tool errors.
    details = {
      [id(1)]: withSteps(steps(226), {
        toolCounts: { Bash: 120, Read: 78 },
        files: Array.from({ length: 27 }, (_, i) => ({ path: "f" + i, reads: 1, edits: 0, writes: 0 })),
        errors: 4,
        thinkTurns: 46,
      }),
    };
    paintTimeline([span(id(1), { messages: 180 })]);
    click(barFor(id(1)));
    await tick();
    const node = sheetNode()!;
    const strip = [...node.querySelectorAll(".sheet-stat")].map((n) => [
      n.querySelector(".k")!.textContent,
      n.querySelector(".v")!.textContent,
    ]);
    expect(strip).toEqual([
      ["messages", "180"],
      ["steps", "226"],
      ["tool calls", "198"],
      ["files", "27"],
      ["duration", strip[4]![1]!],
      ["cost", "$1.25"],
      ["tokens", strip[6]![1]!],
      ["clock", strip[7]![1]!],
    ]);
    const errs = node.querySelector<HTMLElement>(".sheet-errs")!;
    expect(errs.textContent).toBe("4 tool errors");
    expect(errs.classList.contains("pill-err")).toBe(true);
    // Thinking is ONE pill for the run — the route serves no per-block prose.
    expect([...node.querySelectorAll(".agent-tools .pill")].map((n) => n.textContent)).toContain(
      "⋯ thought ×46",
    );
    // The live region says the same thing, short enough to be worth announcing.
    expect(node.querySelector(".sheet-status")!.textContent).toBe(
      "general-purpose · 226 steps · 198 tool calls · 4 tool errors",
    );
  });

  test("one error is singular, and no errors is no pill", async () => {
    details = {
      [id(1)]: withSteps(steps(2), { errors: 1 }),
      [id(2)]: withSteps(steps(2), { errors: 0 }),
    };
    paintTimeline([span(id(1)), span(id(2))]);
    click(barFor(id(1)));
    await tick();
    expect(sheetNode()!.querySelector(".sheet-errs")!.textContent).toBe("1 tool error");
    click(barFor(id(2)));
    await tick();
    expect(sheetNode()!.querySelector(".sheet-errs")).toBeNull();
  });

  test("a budget-starved narration row states its size instead of being blank", async () => {
    details = {
      [id(1)]: withSteps(
        [
          { kind: "say", ts: new Date(T0).toISOString(), textChars: 4211 },
          { kind: "tool", ts: new Date(T0 + 900).toISOString(), tool: "Bash", summary: "ls", durMs: 6 },
        ],
        { textOmitted: true },
      ),
    };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    expect(sheetNode()!.querySelector(".chapter-say")!.textContent).toContain(
      "narration omitted (4,211 chars)",
    );
    // …and the feed says once, under the report, that the previews stopped —
    // in the SAME words the Log uses (`PREVIEWS_CUT`), on the same condition.
    expect(sheetNode()!.querySelectorAll(".previews-cut").length).toBe(1);
    expect(sheetNode()!.querySelector(".previews-cut")!.textContent).toBe(
      "step previews stop partway down",
    );
    // The RAIL says the same thing the feed does, on the same evidence.
    expect(sheetNode()!.querySelector(".out-item")!.textContent).toContain("(narration omitted)");
  });

  test("a budget-starved TRAILING narration is not a ghost chapter under the card", async () => {
    // The dominant long-agent shape: the last thing an agent says is its report,
    // and when the response budget drops that prose the step keeps only its
    // count. Printed, it was a second "narration omitted (4,211 chars)" chapter
    // sitting directly under the card holding those very characters.
    details = {
      [id(1)]: withSteps(
        [
          { kind: "tool", ts: new Date(T0).toISOString(), tool: "Bash", summary: "bun test", durMs: 8 },
          { kind: "say", ts: new Date(T0 + 900).toISOString(), textChars: 4211 },
        ],
        { result: "**Done.** The suite is green.", textOmitted: true },
      ),
    };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const node = sheetNode()!;
    expect(node.textContent).not.toContain("narration omitted");
    // One chapter left — the leading run — so the outline is still drawn.
    expect(node.querySelectorAll(".chapter").length).toBe(1);
    expect(node.querySelector(".story-outline .agent-block-label")!.textContent).toBe("1 chapter");
  });

  test("an agent whose ONLY narration is its report gets no outline and no empty heading", async () => {
    // Four agents in this corpus have exactly this shape. Every step folds into
    // the report card, so "0 chapters" over an empty list under an empty "What
    // it did" heading was three pieces of furniture for a story with none.
    const report = "All 12 tests pass.";
    details = {
      [id(1)]: withSteps(
        [{ kind: "say", ts: new Date(T0).toISOString(), text: report, textChars: report.length }],
        { result: report },
      ),
    };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const node = sheetNode()!;
    expect(node.querySelectorAll(".chapter").length).toBe(0);
    expect(node.querySelector(".story-outline")).toBeNull();
    expect(node.querySelector(".story-lbl")).toBeNull();
    expect(node.textContent).not.toContain("0 chapters");
    // The grid loses the column the outline would have sat in, or the feed
    // starts 214px in from nothing.
    expect(node.querySelector(".story")!.classList.contains("story-solo")).toBe(true);
    // …and the report and the right rail are both still there.
    expect(node.querySelector(".report-card .card-body")!.textContent).toContain(report);
    expect(node.querySelector(".story-rail")).not.toBeNull();
  });

  // --- empty-state row 5 ----------------------------------------------------

  test("row 5: stepsReason gets the STEPS sentence, never the prompt one", async () => {
    // The real fallback agent: session f9278761…, agent
    // aside_question-f369fdb0eea526ca — `available: true`, no prompt, no report,
    // no steps, and the SAME reason key on both halves of the response.
    details = {
      [id(1)]: withSteps([], {
        prompt: null,
        result: null,
        toolCounts: {},
        reason: "no-agent-lines-in-transcript",
        stepsReason: "no-agent-lines-in-transcript",
      }),
    };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const node = sheetNode()!;
    expect(node.querySelector(".agent-empty")!.textContent).toBe(
      "This agent's lines are no longer in the transcript this session recorded — no steps to show.",
    );
    // Row 5 beats row 1: the prompt-shaped copy for the same key must not appear.
    expect(node.textContent).not.toContain("prompt unavailable");
    expect(node.querySelectorAll(".agent-empty").length).toBe(1);
  });

  test("row 5 does NOT swallow a report the detail half recovered", async () => {
    // A fallback agent whose prompt came from its launching Task call carries a
    // real prompt AND `stepsReason` — one key cannot answer both questions,
    // which is why the server keeps them apart.
    details = {
      [id(1)]: withSteps([], {
        prompt: "go and look",
        result: "here is what I found",
        stepsReason: "no-agent-lines-in-transcript",
      }),
    };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const node = sheetNode()!;
    expect(node.textContent).toContain("here is what I found");
    expect(node.textContent).toContain("go and look");
    // …and the steps sentence is scoped to a labelled Steps block of its own.
    const empty = node.querySelector<HTMLElement>(".step-empty")!;
    expect(empty.closest(".agent-block")!.querySelector(".agent-block-label")!.textContent).toBe(
      "Steps",
    );
    expect(empty.textContent).toContain("no steps to show");
  });

  // --- the cache, with the feed aboard --------------------------------------

  test("a FINAL steps response is cached: re-opening costs no second fetch", async () => {
    details = { [id(1)]: withSteps(steps(4)) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    expect(ticks().length).toBe(4);
    expect(fetches[id(1)]).toBe(1);

    client.openAgentFromRoute(null);
    click(barFor(id(1)));
    await tick();
    // Same predicate as before the feed existed (`available` AND a non-null
    // `result`) — the merged response needed no rule of its own.
    expect(fetches[id(1)]).toBe(1);
    expect(ticks().length).toBe(4);
  });

  test("a still-running agent re-fetches, and its feed grows with it", async () => {
    const now = Date.now();
    details = { [id(1)]: withSteps(steps(2), { result: null }) };
    paintTimeline([
      span(id(1), {
        startIso: new Date(now - 30_000).toISOString(),
        endIso: new Date(now - 5_000).toISOString(),
      }),
    ]);
    click(barFor(id(1)));
    await tick();
    setSpacing("even");
    expect(ticks().length).toBe(2);
    expect(fetches[id(1)]).toBe(1);

    client.openAgentFromRoute(null);
    details[id(1)] = withSteps(steps(9), { result: "done at last" });
    click(barFor(id(1)));
    await tick();
    expect(fetches[id(1)]).toBe(2);
    expect(ticks().length).toBe(9);
    expect(sheetNode()!.textContent).toContain("done at last");
  });

  // --- what the review round added ------------------------------------------

  test("an unreadable feed states NO counts — not zero ones", async () => {
    // The real row-5 agent (session f9278761…, agent
    // aside_question-f369fdb0eea526ca): the route always ships `steps: []`, so
    // an unreadable feed arrives as an empty array with a `stepsReason` beside
    // it — and `if (d.steps)` is true for that. The header said "0 steps · 0
    // files" over a body saying the steps were unreadable, and the live region
    // SPOKE it.
    details = {
      [id(1)]: withSteps([], {
        prompt: "go and look",
        result: "here is what I found",
        toolCounts: { Bash: 4, Read: 2 },
        stepsReason: "no-agent-lines-in-transcript",
      }),
    };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const node = sheetNode()!;
    const keys = [...node.querySelectorAll(".sheet-stat .k")].map((n) => n.textContent);
    expect(keys).not.toContain("steps");
    expect(keys).not.toContain("files");
    // …but the tool-call count IS there: `toolCounts` comes from the DETAIL
    // half, read from the parent's transcript, and survives the agent's own
    // lines being gone. Gating it on the feed would hide a number that is known.
    expect(keys).toContain("tool calls");
    expect(node.querySelector(".sheet-stats")!.textContent).toContain("6");
    const said = node.querySelector(".sheet-status")!.textContent!;
    expect(said).not.toContain("0 steps");
    expect(said).toContain("6 tool calls");
  });

  test("an unreadable feed with an empty histogram states nothing at all", async () => {
    details = {
      [id(1)]: withSteps([], {
        prompt: "go and look",
        result: "here is what I found",
        toolCounts: {},
        stepsReason: "file-missing",
      }),
    };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const keys = [...sheetNode()!.querySelectorAll(".sheet-stat .k")].map((n) => n.textContent);
    expect(keys).toEqual(["messages", "duration", "cost", "tokens", "clock"]);
    expect(sheetNode()!.querySelector(".sheet-status")!.textContent).toBe("general-purpose");
  });

  test("T with a modifier held is not T — and does not persist a flip", async () => {
    // Cmd+T is "new tab" in every browser this page runs in, and it was flipping
    // the ribbon's spacing AND writing the flip to localStorage on the way past.
    details = { [id(1)]: withSteps(steps(4)) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    setSpacing("even");

    // A storage of our own, because an earlier block in this file deletes the
    // global one in its teardown. The WRITE is half the defect: the flip was
    // persisted, so a stray Cmd+T followed the reader across reloads.
    const store: Record<string, string> = {};
    const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store[k] ?? null,
        setItem: (k: string, v: string) => {
          store[k] = String(v);
        },
      },
    });
    try {
      for (const mod of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }]) {
        press("t", mod);
        expect(ribbonTop()).toContain("one tick each");
        expect(store.agentRibbonTime).toBeUndefined();
      }
      // The bare key still works, which is the point of the guard being narrow.
      press("t");
      expect(ribbonTop()).toContain("spaced by real time");
      expect(store.agentRibbonTime).toBe("1");
      setSpacing("even");
    } finally {
      if (had) Object.defineProperty(globalThis, "localStorage", had);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  });

  test("J and K with a modifier held do not walk agents", async () => {
    for (const n of [1, 2]) details[id(n)] = detail();
    paintTimeline([span(id(1)), span(id(2))]);
    setHash("#/session/" + SESSION);
    click(barFor(id(1)));
    await tick();
    press("j", { metaKey: true });
    press("k", { ctrlKey: true });
    press("j", { altKey: true });
    await tick();
    expect(location.hash).not.toContain(id(2));
    press("j");
    await tick();
    expect(location.hash).toContain(id(2));
  });

  test("a say step with no text and no size is a blank chapter, not an omission claim", async () => {
    // `narration omitted (0 chars)` announced a loss that never happened. The
    // omission claim keys on `textChars`, which is the evidence there was prose.
    details = {
      [id(1)]: withSteps([
        { kind: "say", ts: new Date(T0).toISOString() },
        { kind: "say", ts: new Date(T0 + 1000).toISOString(), textChars: 0 },
      ]),
    };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const says = [...sheetNode()!.querySelectorAll<HTMLElement>(".chapter-say")];
    expect(says.length).toBe(2);
    for (const s of says) {
      expect(s.textContent).not.toContain("narration omitted");
      expect(s.textContent).toBe("");
    }
  });

  test("no ribbon where the feed's ROWS do not render — a tick with no target", async () => {
    // Row 1's early return: no prompt and no report, so `renderSheetBody`
    // returns the reason line and never reaches the feed — however many steps
    // came back. The ticks drew anyway, each one a pointer cursor over a click
    // that silently did nothing.
    details = {
      [id(1)]: withSteps(steps(6), {
        prompt: null,
        result: null,
        reason: "no-prompt-in-agent-file",
      }),
      // …and `stepsReason` winning while `steps[]` is non-empty: the body prints
      // the Steps sentence in place of the rows.
      [id(2)]: withSteps(steps(6), { stepsReason: "file-too-large" }),
    };
    paintTimeline([span(id(1)), span(id(2))]);
    for (const n of [1, 2]) {
      click(barFor(id(n)));
      await tick();
      expect(sheetNode()!.querySelectorAll(".step-row").length).toBe(0);
      expect(sheetNode()!.querySelector(".ribbon-wrap")).toBeNull();
      expect(ticks().length).toBe(0);
    }
  });

  test("the error pill is NOT inside the node that names the dialog", async () => {
    // It arrives with the detail fetch, and appending it into the labelled <h2>
    // renamed the dialog half a second after it opened — a second announcement
    // of the count the live region had just made.
    details = { [id(1)]: withSteps(steps(4), { errors: 4 }) };
    paintTimeline([span(id(1), { skill: "fable-orchestrate", workflowId: "wf-1" })]);
    click(barFor(id(1)));
    await tick();
    const node = sheetNode()!;
    const heading = node.querySelector<HTMLElement>("#" + node.getAttribute("aria-labelledby")!)!;
    expect(heading.tagName).toBe("H2");
    expect(heading.textContent).not.toContain("tool error");
    const errs = node.querySelector<HTMLElement>(".sheet-errs")!;
    expect(errs.textContent).toBe("4 tool errors");
    expect(heading.contains(errs)).toBe(false);
    // …and it is still the same visual row.
    expect(errs.parentElement!.classList.contains("sheet-title-row")).toBe(true);
    // The identity pills keep a fixed order whatever landed first.
    expect([...heading.querySelectorAll(".pill")].map((n) => n.textContent)).toEqual([
      "skill: fable-orchestrate",
      "wf-1",
      "opus-5",
    ]);
  });

  test("an effort read with a known level but no WORD renders no pill", async () => {
    details = { [id(1)]: detail() };
    paintTimeline([span(id(1))]);
    sheet.setAgentSheetHost({
      openAgent: (a) => client.openAgentFromRoute(a),
      pushHash: () => {},
      agentOrder: () => [id(1)],
      // `known: true` with nothing to say — `formatRowEffort` returns "", and
      // `"" + " effort"` is a truthy string, so this used to render a pill
      // reading just " effort".
      effortFor: (): RowEffort => ({ known: true, levels: [] }),
      flashPrompt: () => {},
      sessionPrompts: () => null,
    });
    click(barFor(id(1)));
    await tick();
    expect(sheetNode()!.querySelector(".sheet-effort")).toBeNull();
  });

  test("a resize is debounced, and the SELECTION survives the re-bucketing", async () => {
    details = { [id(1)]: withSteps(steps(300)) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    setSpacing("even");
    const wide = ticks().length;
    expect(wide).toBe(300);

    click(ticks()[137]!);
    expect(sheetNode()!.querySelectorAll(".tick.sel").length).toBe(1);

    const viewport = (w: number) =>
      (window as unknown as { happyDOM: { setViewport(v: { width: number }): void } }).happyDOM
        .setViewport({ width: w });
    try {
      viewport(400);
      // A drag is dozens of events; a full re-plan per event rebuilds ~470 nodes
      // each time. NOTHING happens until the drag settles.
      for (let i = 0; i < 20; i++) window.dispatchEvent(new Event("resize"));
      expect(ticks().length).toBe(wide);

      await new Promise((r) => setTimeout(r, 220));
      const narrow = ticks().length;
      expect(narrow).toBeLessThan(wide);
      // Re-bucketed, so no tick's representative is step 137 any more — and the
      // mark used to vanish with it. It is the tick whose RANGE contains 137.
      const sel = [...sheetNode()!.querySelectorAll<HTMLElement>(".tick.sel")];
      expect(sel.length).toBe(1);
      expect(Number(sel[0]!.dataset.step)).not.toBe(137);
      const at = [...ticks()].indexOf(sel[0]!);
      expect(at).toBe(Math.floor(137 / Math.ceil(300 / narrow)));
    } finally {
      viewport(1024);
      await new Promise((r) => setTimeout(r, 220));
    }
  });
  // --- the STORY: chapters, folded runs, the rails and the report card -------

  /**
   * A feed shaped like the acceptance agent's (session 6ef8ee8e… / agent
   * a90d49e22f80caafe): 226 steps, 28 narration lines, the second chapter's run
   * 28 calls long, and a last narration that IS the report.
   */
  function storyFeed(report: string) {
    const out: Record<string, unknown>[] = [];
    let at = 0;
    const push = (s: Record<string, unknown>) => out.push({ ts: new Date(T0 + at++ * 500).toISOString(), ...s });
    for (let ch = 0; ch < 27; ch++) {
      push({ kind: "say", text: `## Chapter ${ch + 1}\n\nnow the **plists**.`, textChars: 30 });
      const calls = ch === 1 ? 28 : 2;
      for (let i = 0; i < calls; i++) {
        const tool = ch === 1 ? (i < 21 ? "Bash" : i < 27 ? "Read" : "Write") : "Bash";
        push({
          kind: "tool",
          tool,
          summary: `${tool.toLowerCase()} call ${i}`,
          // 21×400 + 6×200 + 283 = 9,883 ms — the real second chapter's total.
          durMs: ch === 1 ? (i === 27 ? 283 : i < 21 ? 400 : 200) : 10,
          outChars: 120,
          ...(ch === 1 && (i === 3 || i === 9) ? { err: true } : {}),
        });
      }
    }
    push({ kind: "say", text: report, textChars: report.length });
    return out;
  }

  test("the fold: 28 narration lines, 27 chapters, and the report not said twice", async () => {
    const report = "**Branch:** `ops-floor` · **PR:** #72 — everything landed.";
    details = { [id(1)]: withSteps(storyFeed(report), { result: report }) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const node = sheetNode()!;
    const says = node.querySelectorAll(".chapter").length;
    expect(says).toBe(27);
    expect(node.querySelectorAll(".out-item").length).toBe(27);
    expect(node.querySelector(".story-outline .agent-block-label")!.textContent).toBe("27 chapters");
    // The report is on screen ONCE — in the card, not also as a chapter.
    expect(node.querySelectorAll(".report-card").length).toBe(1);
    expect([...node.querySelectorAll(".chapter-say")].some((n) => n.textContent!.includes("ops-floor")))
      .toBe(false);
  });

  test("the second chapter's chip says what the run did, errors in their own span", async () => {
    const report = "done";
    details = { [id(1)]: withSteps(storyFeed(report), { result: report }) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const chip = [...sheetNode()!.querySelectorAll<HTMLElement>(".run-chip")][1]!;
    expect(chip.textContent).toBe("28 calls · Bash×21, Read×6, Write×1 · 9.9s · 2 errors");
    expect(chip.querySelector(".run-errs")!.textContent).toBe("2 errors");
    // 28 swatches, in the ribbon's own palette, so a folded run still has texture.
    const run = chip.closest(".run")!;
    expect(run.querySelectorAll(".swatches i").length).toBe(28);
    expect(run.querySelectorAll(".swatches i.k-err").length).toBe(2);
  });

  test("opening a run lists its calls; opening a call fetches it in full", async () => {
    const report = "done";
    details = { [id(1)]: withSteps(storyFeed(report), { result: report }) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const node = sheetNode()!;
    const head = [...node.querySelectorAll<HTMLElement>(".run-head")][1]!;
    expect(node.querySelectorAll(".step-row").length).toBe(0);
    click(head);
    const rows = [...node.querySelectorAll<HTMLElement>(".run[data-run='1'] .step-row")];
    expect(rows.length).toBe(28);
    expect(rows[0]!.textContent).toContain("bash call 0");

    click(rows[0]!);
    expect(rows[0]!.getAttribute("aria-expanded")).toBe("true");
    await tick();
    const panel = node.querySelector<HTMLElement>(".step-expand")!;
    expect(panel.textContent).toContain("input");
    expect(panel.textContent).toContain("result");
    expect(stepFetches[id(1)]).toBe(1);
    // A second open of the SAME call is served from the cache, not the network.
    click(rows[0]!);
    click(rows[0]!);
    await tick();
    expect(stepFetches[id(1)]).toBe(1);
    // Closing the run takes the rows with it — a collapsed run holds no nodes,
    // so 226 steps never become 226 tab stops.
    click(head);
    expect(node.querySelectorAll(".run[data-run='1'] .step-row").length).toBe(0);
  });

  test("the outline entry names the chapter with its prose, not its markers", async () => {
    details = { [id(1)]: withSteps(storyFeed("done"), { result: "done" }) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const first = sheetNode()!.querySelector<HTMLElement>(".out-item")!;
    expect(first.textContent).toBe("1Chapter 1 · 2");
  });

  test("the report card is clamped, and the toggle expands it in place", async () => {
    const report = "# Result\n\nIt **worked**.";
    details = { [id(1)]: withSteps(storyFeed(report), { result: report }) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const node = sheetNode()!;
    const body = node.querySelector<HTMLElement>(".report-card .card-body")!;
    expect(body.classList.contains("clamped")).toBe(true);
    // Rendered as NODES: a heading element and a <strong>, never markup text.
    expect(body.querySelector("h3")!.textContent).toBe("Result");
    expect(body.querySelector("strong")!.textContent).toBe("worked");
    click(node.querySelector<HTMLElement>(".report-card .show-more")!);
    expect(node.querySelector(".report-card .card-body")!.classList.contains("clamped")).toBe(false);
    expect(node.querySelector(".report-card .show-more")!.textContent).toBe("collapse");
  });

  test("the right rail: the histogram, the thought pill and the files with their counts", async () => {
    details = {
      [id(1)]: withSteps(storyFeed("done"), {
        result: "done",
        toolCounts: { Bash: 175, Read: 22, Write: 1 },
        thinkTurns: 46,
        files: [
          { path: "server.ts", reads: 8, edits: 11, writes: 0 },
          { path: "store.ts", reads: 2, edits: 0, writes: 0 },
        ],
        filesPrefix: "src/",
      }),
    };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const rail = sheetNode()!.querySelector<HTMLElement>(".story-rail")!;
    const pills = [...rail.querySelectorAll(".pill")].map((n) => n.textContent);
    expect(pills).toEqual(["Bash ×175", "Read ×22", "Write ×1", "⋯ thought ×46"]);
    // `filesPrefix`'s one consumer: said ONCE, as the rail's subheading.
    expect(rail.querySelector(".rail-sub")!.textContent).toBe("all under src/");
    const rows = [...rail.querySelectorAll<HTMLElement>(".file-row")].map((n) => [
      n.querySelector(".file-p")!.textContent,
      n.querySelector(".file-c")!.textContent,
    ]);
    expect(rows).toEqual([["server.ts", "e11 r8"], ["store.ts", "r2"]]);
    // The full path is still recoverable, on the row's title.
    expect(rail.querySelector<HTMLElement>(".file-p")!.title).toBe("src/server.ts");
    // The histogram is in the RAIL now, not doubled at the top of the body.
    expect(sheetNode()!.querySelectorAll(".agent-tools").length).toBe(1);
  });

  test("row 4 on the rails: a zero-tool agent is labelled empty, and still reports", async () => {
    // 739 agents corpus-wide are narration only. Their rails are the facts they
    // do not have, and a rail that simply disappears reads as one that broke.
    const report = "Nothing to change — the file already said it.";
    details = {
      [id(1)]: withSteps(
        [0, 1].map((i) => ({
          kind: "say",
          ts: new Date(T0 + i * 4000).toISOString(),
          text: "reading it back",
          textChars: 15,
        })),
        // …with a thinking block, which is the real shape of this case (the
        // narration-only agent 35e231 has exactly one) and the one that used to
        // hide the statement behind a lone thought pill.
        { result: report, toolCounts: {}, files: [], thinkTurns: 1 },
      ),
    };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const rail = sheetNode()!.querySelector<HTMLElement>(".story-rail")!;
    const empties = [...rail.querySelectorAll(".rail-none")].map((n) => n.textContent);
    expect(empties).toEqual(["this agent called no tools", "no files touched"]);
    // The thought pill stays — it is a different fact, not a substitute.
    expect([...rail.querySelectorAll(".pill")].map((n) => n.textContent)).toEqual(["⋯ thought ×1"]);
    // …and the report renders normally above it.
    expect(sheetNode()!.querySelector(".report-card .card-body")!.textContent).toContain(report);
  });

  // --- the markdown renderer: NODES, never markup ---------------------------
  //
  // WHAT THE THREE TESTS BELOW ACTUALLY COVER, because an earlier version of
  // this note claimed more than they do:
  //
  //  (a) and (b) are BEHAVIOURAL. They prove the payload reaches the screen as
  //      text and spawns no element — which is the invariant a reader cares
  //      about. They do NOT distinguish this implementation from one that
  //      escaped the same string and assigned it to innerHTML: correct escaping
  //      produces exactly these DOM assertions. That was the overclaim.
  //  (c) is the one that pins the IMPLEMENTATION, by reading the source for an
  //      innerHTML assignment. It is a TRIPWIRE and not an adversary: a
  //      determined `node["inner" + "HTML"] = …`, a `Range.createContextualFragment`
  //      or a `DOMParser` walks straight past its two regexes. It catches the
  //      realistic failure — someone reaching for the fast path in a hurry —
  //      which is the failure that has actually happened in this codebase.
  //
  // Together they are a floor, not a proof. The proof is structural: the parse
  // half emits tokens whose payload is literal text and the render half only
  // ever calls createElement/append.

  test("a payload in a report renders as TEXT, and creates no elements", async () => {
    // (a) Behavioural. See the note above for what this does and does not rule out.
    const payload = 'pwn <img src=x onerror=alert(1)> and <script>alert(1)</script> end';
    details = { [id(1)]: withSteps(storyFeed(payload), { result: payload }) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const body = sheetNode()!.querySelector<HTMLElement>(".report-card .card-body")!;
    expect(body.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(body.textContent).toContain("<script>alert(1)</script>");
    expect(body.querySelectorAll("script, img").length).toBe(0);
    // Nothing anywhere in the sheet was talked into an element by that text.
    expect(sheetNode()!.querySelectorAll("script, img, iframe, object, embed").length).toBe(0);
  });

  test("the same payload in a NARRATION line is the same non-event", async () => {
    const payload = '<img src=x onerror=alert(1)><script>alert(1)</script>';
    details = {
      [id(1)]: withSteps([
        { kind: "say", ts: new Date(T0).toISOString(), text: payload, textChars: payload.length },
        { kind: "tool", ts: new Date(T0 + 1000).toISOString(), tool: "Bash", summary: payload, durMs: 4 },
      ]),
    };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const node = sheetNode()!;
    expect(node.querySelector(".chapter-say")!.textContent).toBe(payload);
    expect(node.querySelectorAll("script, img").length).toBe(0);
    // …including the tool summary on the row inside the run.
    click(node.querySelector<HTMLElement>(".run-head")!);
    expect(node.querySelector(".step-what")!.textContent).toBe(payload);
    expect(node.querySelectorAll("script, img").length).toBe(0);
  });

  test("(b, behavioural) the renderer returns a DocumentFragment", () => {
    const frag = sheet.renderMarkdown("# hi\n\n<script>alert(1)</script>");
    expect(frag).toBeInstanceOf(DocumentFragment);
    // A fragment of ELEMENTS: the payload is one of them, as text.
    const host = document.createElement("div");
    host.append(frag);
    expect(host.querySelectorAll("script").length).toBe(0);
    expect(host.textContent).toContain("<script>alert(1)</script>");
    // A link's href can only ever be http(s) — the parser emits no other scheme.
    const links = document.createElement("div");
    links.append(sheet.renderMarkdown("[x](javascript:alert(1)) and https://ok.test/y"));
    expect([...links.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([
      "https://ok.test/y",
    ]);
  });

  test("(c, the tripwire) agentsheet.ts assigns innerHTML nowhere", async () => {
    // The one test above that pins the IMPLEMENTATION rather than the behaviour,
    // because (a) and (b) pass for an escape-then-innerHTML renderer too. A
    // tripwire, not an adversary — see the note at the head of this section.
    const src = await Bun.file(new URL("../src/agentsheet.ts", import.meta.url)).text();
    expect(src).not.toMatch(/\binnerHTML\s*[+]?=/);
    expect(src).not.toMatch(/insertAdjacentHTML|outerHTML\s*=|document\.write/);
  });

  // --- what the parser fixes look like on screen ----------------------------

  test("markdown that used to render wrong: breaks, italics, tables, rules, depths", () => {
    const host = document.createElement("div");
    // P3 — a bare file list keeps its lines instead of collapsing onto one.
    host.append(sheet.renderMarkdown("Files:\nsrc/format.ts\nsrc/agentsheet.ts"));
    expect(host.querySelectorAll("p br").length).toBe(2);

    // P4 — bold is a wrapper; the power operator is not emphasis.
    host.replaceChildren(sheet.renderMarkdown("**see `x` and [p](https://e.test/p)** vs 2 ** 3 ** 4"));
    expect(host.querySelector("strong code")!.textContent).toBe("x");
    expect(host.querySelector("strong a")!.getAttribute("href")).toBe("https://e.test/p");
    expect(host.textContent).toContain("2 ** 3 ** 4");
    host.replaceChildren(sheet.renderMarkdown("an *emphatic* word"));
    expect(host.querySelector("em")!.textContent).toBe("emphatic");

    // P5 — an interrupted numbered list resumes at 2, not back at 1.
    host.replaceChildren(sheet.renderMarkdown("1. a\nplain\n2. b"));
    const ols = [...host.querySelectorAll("ol")];
    expect(ols.map((o) => o.getAttribute("start"))).toEqual([null, "2"]);

    // P6 — a pipe table is a real table, and `---` is a rule.
    host.replaceChildren(sheet.renderMarkdown("| a | b |\n|---|---|\n| 1 | 2 |\n\n---\n\ntail"));
    expect(host.querySelectorAll("table.md-table th").length).toBe(2);
    expect([...host.querySelectorAll("table.md-table td")].map((n) => n.textContent)).toEqual(["1", "2"]);
    expect(host.querySelectorAll("hr.md-hr").length).toBe(1);

    // P7 — four levels are four tags, and a fence's info string survives.
    host.replaceChildren(sheet.renderMarkdown("# a\n\n## b\n\n### c\n\n#### d\n\n```ts\nx\n```"));
    expect([...host.querySelectorAll(".md-h")].map((n) => n.tagName.toLowerCase())).toEqual([
      "h3", "h4", "h5", "h6",
    ]);
    expect(host.querySelector<HTMLElement>("pre.md-pre")!.dataset.lang).toBe("ts");

    // P2 — CRLF prose renders exactly as LF prose does.
    const lf = document.createElement("div");
    lf.append(sheet.renderMarkdown("## Head\n\n- one\n- two"));
    host.replaceChildren(sheet.renderMarkdown("## Head\r\n\r\n- one\r\n- two"));
    expect(host.innerHTML).toBe(lf.innerHTML);
  });

  test("a table's cells keep their inline markup, their alignment and their scroller", () => {
    const host = document.createElement("div");
    host.append(
      sheet.renderMarkdown(
        "| Mutation | Result |\n| :-- | --: |\n| `x` → `y` | **1 fail** |\n| drop the guard | **3 fail** |",
      ),
    );
    // The wrapper, not the table, is what scrolls — a <table> ignores its own
    // `overflow`, so without this box a wide table pushes the card's column
    // wide and the card's `overflow: hidden` clips the right-hand columns.
    expect(host.querySelector(".md-tablewrap > table.md-table")).not.toBeNull();
    // Cells are span runs through `appendSpans`, so code and bold work inside
    // them — which is the whole point: the mutation matrix that prompted this
    // is nothing but code spans and bold verdicts.
    expect([...host.querySelectorAll("td code")].map((n) => n.textContent)).toEqual(["x", "y"]);
    expect([...host.querySelectorAll("td strong")].map((n) => n.textContent)).toEqual([
      "1 fail",
      "3 fail",
    ]);
    // Alignment rides on CLASSES. The renderer sets no `style` attribute
    // anywhere in the sheet and this is the one block that was tempted to.
    const cells = [...host.querySelectorAll("tbody tr:first-child td")];
    expect(cells.map((n) => n.className)).toEqual(["md-td", "md-td md-al-r"]);
    expect(host.querySelectorAll("[style]").length).toBe(0);
  });

  test("a table cell cannot smuggle markup — the same contract every other block holds", () => {
    const host = document.createElement("div");
    host.append(sheet.renderMarkdown("| a | b |\n|---|---|\n| <script>x</script> | <img onerror=y> |"));
    const tds = [...host.querySelectorAll("td")];
    // Text nodes, and eight characters of `<script>` on screen. Asserted on the
    // TABLE path specifically because it is the newest way into `appendSpans`.
    expect(tds.map((n) => n.textContent)).toEqual(["<script>x</script>", "<img onerror=y>"]);
    expect(host.querySelector("script")).toBeNull();
    expect(host.querySelector("img")).toBeNull();
  });

  test("a pipe run that is not a table still renders preformatted, columns intact", () => {
    const host = document.createElement("div");
    const src = "| just | some | pipes |\n| more | pipes | here |";
    host.append(sheet.renderMarkdown(src));
    expect(host.querySelector("table")).toBeNull();
    // `md-pipes`, the class the old `md-table` became when `md-table` moved to
    // the real table. Same dashed, monospace, line-preserving treatment.
    expect(host.querySelector("pre.md-pipes")!.textContent).toBe(src);
  });

  test("P1: a huge report is parsed to a bound and its tail printed verbatim", () => {
    const host = document.createElement("div");
    const long = "a line of a very long report\n".repeat(4_000); // ~116k chars
    const t = performance.now();
    host.append(sheet.renderMarkdown(long));
    // Rendering, not just parsing — the whole path a report card takes on open.
    expect(performance.now() - t).toBeLessThan(400);
    const tail = host.querySelector<HTMLElement>("pre.md-tail")!;
    expect(tail).not.toBeNull();
    // NOTHING IS LOST. The parsed head puts its line breaks in <br> elements
    // rather than in text, so the comparison is on the non-whitespace
    // characters — every one of which is still on screen, the tail's included.
    const bare = (s: string) => s.replace(/\s+/g, "");
    expect(bare(host.textContent!)).toBe(bare(long));
    expect(tail.textContent!.endsWith("a line of a very long report\n")).toBe(true);
  });

  // --- the run chip: bucketed swatches, and a duration that says what it is ---

  test("a long run buckets its swatches instead of clipping the error out of view", async () => {
    // 100 calls with the ONLY error at call 90 — past the 60-mark budget, so a
    // clipping strip drew sixty clean marks in the chip built to show exactly
    // that failure.
    const feed = Array.from({ length: 100 }, (_, i) => ({
      kind: "tool",
      ts: new Date(T0 + i * 100).toISOString(),
      tool: "Bash",
      summary: `call ${i}`,
      durMs: 5,
      ...(i === 90 ? { err: true } : {}),
    }));
    details = { [id(1)]: withSteps(feed, { result: "done" }) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const marks = [...sheetNode()!.querySelectorAll(".swatches i")];
    expect(marks.length).toBeLessThanOrEqual(60);
    // The error won its bucket (ribbon.ts's `representative`), so it is on screen.
    expect(marks.filter((n) => n.classList.contains("k-err")).length).toBe(1);
    expect(sheetNode()!.querySelector<HTMLElement>(".swatches")!.title).toBe("1 mark = 2 calls");
  });

  test("the run chip's duration is labelled tool time, apart from the wall clock", async () => {
    details = { [id(1)]: withSteps(storyFeed("done"), { result: "done" }) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const chip = [...sheetNode()!.querySelectorAll<HTMLElement>(".run-chip")][1]!;
    const dur = chip.querySelector<HTMLElement>(".run-dur")!;
    expect(dur.textContent).toBe("9.9s");
    expect(dur.title).toContain("not wall clock");
    // The chip still READS as one line — the split is for the title, not the copy.
    expect(chip.textContent).toBe("28 calls · Bash×21, Read×6, Write×1 · 9.9s · 2 errors");
  });

  // --- the outline is capped like the rails are ------------------------------

  test("a 78-chapter agent does not put 78 buttons in the dialog's tab cycle", async () => {
    const feed: Record<string, unknown>[] = [];
    for (let ch = 0; ch < 78; ch++) {
      feed.push({ kind: "say", ts: new Date(T0 + ch * 2000).toISOString(), text: `Chapter ${ch + 1}`, textChars: 9 });
      feed.push({ kind: "tool", ts: new Date(T0 + ch * 2000 + 500).toISOString(), tool: "Bash", summary: "x", durMs: 3 });
    }
    details = { [id(1)]: withSteps(feed, { result: "done" }) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const node = sheetNode()!;
    expect(node.querySelectorAll(".chapter").length).toBe(78);
    expect(node.querySelectorAll(".out-item").length).toBe(40);
    expect(node.querySelector(".out-more")!.textContent).toBe("+38 more below");
    // The count in the heading is still the TRUTH about the agent, not about
    // how many entries the rail chose to draw.
    expect(node.querySelector(".story-outline .agent-block-label")!.textContent).toBe("78 chapters");
  });

  // --- the single-step fetch: dedupe, no null caching, a usable error --------

  test("rapid toggles of one step make ONE request, not three", async () => {
    details = { [id(1)]: withSteps(storyFeed("done"), { result: "done" }) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const node = sheetNode()!;
    click([...node.querySelectorAll<HTMLElement>(".run-head")][1]!);
    const row = node.querySelector<HTMLElement>(".run[data-run='1'] .step-row")!;
    // Open, close, open — before a single response has landed.
    click(row);
    click(row);
    click(row);
    await tick();
    expect(stepFetches[id(1)]).toBe(1);
  });

  test("a step the transcript does not have yet is NOT cached as an answer", async () => {
    // The route's `step: null` means "not there — the file may still be being
    // written", which is a fact about this moment. Cached, it became permanent.
    details = { [id(1)]: withSteps(storyFeed("done"), { result: "done" }) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const node = sheetNode()!;
    click([...node.querySelectorAll<HTMLElement>(".run-head")][1]!);
    const row = node.querySelector<HTMLElement>(".run[data-run='1'] .step-row")!;
    // Make the stub answer `step: null` for THIS row's index, as the route can.
    const at = Number(row.dataset.step);
    const list = details[id(1)] as { steps: unknown[] };
    const held = list.steps[at];
    list.steps[at] = null;
    click(row);
    await tick();
    expect(stepFetches[id(1)]).toBe(1);
    // The step lands on disk. Reopening asks AGAIN rather than repeating itself.
    list.steps[at] = held;
    click(row);
    click(row);
    await tick();
    expect(stepFetches[id(1)]).toBe(2);
    expect(node.querySelector(".step-expand")!.textContent).toContain("input");
  });

  test("a failed step fetch says what to do, not what the URL was", async () => {
    details = { [id(1)]: withSteps(storyFeed("done"), { result: "done" }) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const node = sheetNode()!;
    click([...node.querySelectorAll<HTMLElement>(".run-head")][1]!);
    // The stub 404s any agent it has no `details` entry for; drop this one.
    const list = details[id(1)];
    delete details[id(1)];
    click(node.querySelector<HTMLElement>(".run[data-run='1'] .step-row")!);
    await tick();
    details[id(1)] = list;
    const warn = node.querySelector(".step-expand .warn")!;
    expect(warn.textContent).toBe(
      "Couldn't load this step — close it and open it again to retry. (HTTP 404)",
    );
    expect(warn.textContent).not.toContain("/api/");
  });

  // --- the MAIN LOOP's story, chaptered by typed prompt ---------------------
  //
  // Everything here is `agent=main`. The prompt list reaches the sheet through
  // the host seam and nowhere else, so each test re-registers the host over the
  // one `renderSessionTimeline` installed — which is what a rebuild does too.

  describe("prompt chapters", () => {
    const ts = (ms: number): string => new Date(T0 + ms).toISOString();
    /** One typed prompt, with everything the heading can render. */
    function prompt(over: Record<string, unknown> = {}): Record<string, unknown> {
      return {
        timestamp: ts(1000),
        text: "fix the failing test",
        kind: "prompt",
        truncated: false,
        reply: null,
        replyTruncated: false,
        cost: null,
        ...over,
      };
    }
    /** Paint the chart, hand the sheet `prompts`, and open the MAIN row. */
    async function openMain(
      feed: unknown[],
      prompts: unknown[] | null,
      over: Record<string, unknown> = {},
    ): Promise<HTMLElement> {
      details = { main: withSteps(feed, { agentId: "main", prompt: null, ...over }) };
      paintTimeline([span(id(1))]);
      sheet.setAgentSheetHost({
        openAgent: (a) => client.openAgentFromRoute(a),
        pushHash: () => {},
        agentOrder: () => ["main", id(1)],
        effortFor: (): RowEffort => ({ known: false, levels: [] }),
        flashPrompt: () => {},
        sessionPrompts: () => prompts as never,
      });
      click(barFor("main"));
      await tick();
      return sheetNode()!;
    }
    /**
     * The shape every test below leans on: three prompts, one of which did
     * nothing at all, over a feed that lands in two of them.
     *
     * Prompt 0's reply IS its closing narration, byte for byte — the ordinary
     * case, and the one the duplicated-prose fix is about. Prompt 2's is not.
     */
    const FEED = [
      { kind: "say", ts: ts(2000), text: "Starting the work", textChars: 17 },
      { kind: "tool", ts: ts(3000), tool: "Bash", summary: "bun test", durMs: 12 },
      { kind: "say", ts: ts(4000), text: "All green.", textChars: 10 },
      { kind: "tool", ts: ts(21000), tool: "Read", summary: "docs.md", durMs: 4 },
      { kind: "say", ts: ts(22000), text: "Halfway there", textChars: 13 },
    ];
    const PROMPTS = [
      prompt({ reply: "All green.", cost: { mainUSD: 1.5 } }),
      prompt({ timestamp: ts(10000), text: "/reload-skills", kind: "command", cost: { mainUSD: 0 } }),
      prompt({ timestamp: ts(20000), text: "now write it up", reply: "Wrote it up in docs/." }),
    ];

    test("one heading per typed prompt: number, clock, cost, and the prompt itself", async () => {
      const node = await openMain(FEED, PROMPTS);
      const heads = [...node.querySelectorAll<HTMLElement>(".prompt-chapter")];
      expect(heads.map((h) => h.dataset.prompt)).toEqual(["0", "1", "2"]);
      expect(heads[0]!.querySelector(".pc-n")!.textContent).toBe("1");
      expect(heads[0]!.querySelector(".pc-text")!.textContent).toBe("fix the failing test");
      // A slash command says so, and the clock carries its DATE — the stat strip
      // above it does, and two chapters a day apart both reading "11:00" is the
      // shape that made this necessary.
      expect(heads[1]!.querySelector(".pill")!.textContent).toBe("/command");
      expect(heads[0]!.querySelector(".pc-t")!.textContent).toMatch(/^\d\d-\d\d \d\d:\d\d$/);
      // The window's own chip, summed over its sub-chapters — and ABSENT, not
      // "0 calls", for the prompt that did no work.
      expect(heads[0]!.querySelector(".pc-chip")!.textContent).toContain("1 call · Bash×1");
      expect(heads[1]!.querySelector(".pc-chip")).toBeNull();
    });

    test("a peer prompt's chapter carries the same `from <name>` pill, tooltip included", async () => {
      const node = await openMain(FEED, [
        prompt({ kind: "peer", from: "muninn-a6", reply: "All green.", cost: { mainUSD: 1.5 } }),
        prompt({ timestamp: ts(10000), kind: "peer", from: null, cost: { mainUSD: 0 } }),
      ]);
      const pills = [...node.querySelectorAll<HTMLElement>(".prompt-chapter .pc-meta .pill")];
      expect(pills.map((p) => [p.textContent, p.title])).toEqual([
        ["from muninn-a6", sheet.PEER_PILL_TITLE],
        ["from another session", sheet.PEER_PILL_TITLE],
      ]);
      expect(sheet.PEER_PILL_TITLE).toBe("Sent by another Claude session, not typed");
    });

    test("money only where it was measured, and it says which money it is", async () => {
      const node = await openMain(FEED, PROMPTS);
      const heads = [...node.querySelectorAll<HTMLElement>(".prompt-chapter")];
      expect(heads[0]!.querySelector(".pc-cost")!.textContent).toBe("$1.50");
      // A genuinely free window IS measured and prints `$0.00`…
      expect(heads[1]!.querySelector(".pc-cost")!.textContent).toBe("$0.00");
      // …but `cost: null` is "nobody could attribute this", and a zero there
      // would state a fact nobody measured.
      expect(heads[2]!.querySelector(".pc-cost")).toBeNull();
      // The Prompts panel's chip for the same prompt is `totalUSD` and includes
      // the subagents; this one cannot. Said on the number, not left to be
      // discovered by comparing two panels.
      expect(heads[0]!.querySelector(".pc-cost")!.getAttribute("title")).toContain(
        "subagent runs it launched are not included",
      );
    });

    test("the heading counts what it HID, and discloses the server's own cut too", async () => {
      // The rendered slice is surrogate-stripped and `trimEnd`ed after the clamp,
      // so a remainder computed as `length - 400` claims fewer characters are
      // hidden than really are. And `truncated` is a second, larger cut that this
      // heading was the only place in the app unable to mention.
      const text = "x".repeat(400) + "   \n\n" + "y".repeat(50);
      const node = await openMain(FEED, [prompt({ text, truncated: true, reply: "All green." })]);
      const more = node.querySelector(".pc-more")!.textContent!;
      expect(more).toBe("55 more chars, and the prompt itself was cut by a read limit");
      // 400 shown + 55 hidden = every character of the payload accounted for.
      expect(node.querySelector(".pc-text")!.textContent!.length).toBe(401); // 400 + "…"
    });

    test("the reply card is DROPPED when the closing narration already says it", async () => {
      const node = await openMain(FEED, PROMPTS);
      // Prompt 0's reply is its last narration, byte for byte. One copy on
      // screen, not two — the whole point.
      expect(node.textContent!.match(/All green\./g)!.length).toBe(1);
      const cards = [...node.querySelectorAll<HTMLElement>(".reply-card")];
      expect(cards.length).toBe(1);
      expect(cards[0]!.textContent).toContain("Wrote it up in docs/.");
      // …and that chapter carries the affordance instead, so the reading "each
      // chapter ends with the model's sign-off" survives without the prose.
      const marked = [...node.querySelectorAll<HTMLElement>(".chapter-reply")];
      expect(marked.length).toBe(1);
      expect(marked[0]!.querySelector(".chapter-say")!.textContent).toContain("All green.");
      expect(marked[0]!.querySelector(".pc-reply-lbl")!.textContent).toBe("Reply");
      // The prompt that produced no prose at all gets neither — an empty card
      // under `/reload-skills` reads as a card that failed to render.
      expect(node.querySelectorAll(".prompt-chapter")[1]!.nextElementSibling!.className).toContain(
        "prompt-chapter",
      );
    });

    test("a CAPPED reply is a prefix of the same prose — the fuller narration stays", async () => {
      // `replyTruncated` means the wire reply is the first 4k of the message the
      // feed's narration also holds. Printing the card would show LESS of the
      // same text, twice.
      const said = "All green, and here is the long version of why.";
      const feed = [
        { kind: "tool", ts: ts(3000), tool: "Bash", summary: "bun test", durMs: 12 },
        { kind: "say", ts: ts(4000), text: said, textChars: said.length },
      ];
      const node = await openMain(feed, [
        prompt({ reply: "All green, and here is", replyTruncated: true }),
      ]);
      expect(node.querySelector(".reply-card")).toBeNull();
      expect(node.querySelector(".chapter-reply .chapter-say")!.textContent).toBe(said);
      expect(node.textContent).not.toContain("cut at 4k chars");
    });

    test("a narration the budget dropped is not an echo — the card renders", async () => {
      // `textOmitted`: the step arrives with a COUNT of prose and none of it, so
      // the card is the only place the reply exists on screen.
      const feed = [
        { kind: "tool", ts: ts(3000), tool: "Bash", summary: "bun test", durMs: 12 },
        { kind: "say", ts: ts(4000), textChars: 4211 },
      ];
      const node = await openMain(feed, [prompt({ reply: "All green." })], { textOmitted: true });
      expect(node.querySelector(".reply-card .card-body")!.textContent).toContain("All green.");
      // The label rides in the report card's own `.card-head` bar — one set of
      // rules for both cards, rather than a second copy under a `.reply-card >`.
      expect(node.querySelector(".reply-card .card-head .agent-block-label")!.textContent).toBe(
        "Reply",
      );
      expect(node.querySelector(".chapter-reply")).toBeNull();
    });

    test("the outline is the PROMPT layer: one entry each, anchored on data-prompt", async () => {
      const node = await openMain(FEED, PROMPTS);
      // Four narration chapters underneath; the rail counts the three things the
      // reader typed, which is what they think in.
      expect(node.querySelectorAll(".chapter").length).toBe(4);
      expect(node.querySelector(".story-outline .agent-block-label")!.textContent).toBe(
        "3 chapters",
      );
      const items = [...node.querySelectorAll<HTMLElement>(".out-item")];
      expect(items.map((n) => n.dataset.prompt)).toEqual(["0", "1", "2"]);
      // `data-ch` is a CHAPTER index on the narration rail. Carrying a prompt
      // index under that name is how a future scroll-spy reads the wrong number.
      expect(items.some((n) => n.hasAttribute("data-ch"))).toBe(false);
      expect(items.map((n) => n.textContent)).toEqual([
        "1fix the failing test · 1",
        "2/reload-skills",
        "3now write it up · 1",
      ]);
      // The EMPTY window still gets an entry — the reader typed it — and it
      // scrolls to the prompt HEADING, which is the only node it has.
      expect(node.querySelector('.prompt-chapter[data-prompt="1"]')).not.toBeNull();
    });

    test("main mode suppresses the delegation prompt and the report card", async () => {
      const node = await openMain(FEED, PROMPTS, { result: "Halfway there" });
      // It was not delegated — `prompt: null` is the design, and a "Prompt"
      // block answering it with a reason line reports a failure about a thing
      // that never existed.
      expect([...node.querySelectorAll(".agent-block-label")].map((n) => n.textContent)).not
        .toContain("Prompt");
      // …and `d.result` is the last chapter's own prose, so a card pinned at the
      // top of the feed would be a third copy of it.
      expect(node.querySelector(".report-card")).toBeNull();
    });

    test("a session with NO typed prompts is not told its list is incomplete", async () => {
      // 4.9% of the corpus: bot-driven sessions whose every turn was machine-
      // injected. The read SUCCEEDED — there is simply nothing to cut the story
      // at — so it folds by narration in silence.
      const node = await openMain(FEED, [], { result: "Halfway there" });
      expect(node.querySelector(".prompt-chapter")).toBeNull();
      expect(node.textContent).not.toContain("the prompt list is incomplete");
      expect(node.querySelectorAll(".chapter").length).toBeGreaterThan(0);
    });

    test("a REFUSED list is the one case that says the chaptering was withheld", async () => {
      // `null` from the host means the list cannot be trusted to chapter
      // anything — a chaptering missing one prompt does not lose that chapter,
      // it merges it into the one before. Said out loud, because the difference
      // is otherwise invisible: the same feed, chaptered a different way.
      const node = await openMain(FEED, null, { result: "Halfway there" });
      expect(node.querySelector(".prompt-chapter")).toBeNull();
      expect(node.textContent).toContain("the prompt list is incomplete");
    });

    test("a CUT feed marks the prompts it never reached, and says where it stopped", async () => {
      // `truncation.byBytes`: the feed is a chronological prefix ending at 4 s,
      // while `/api/session-prompts` read the whole file — so prompts 1 and 2
      // (10 s, 20 s) arrive with replies and no steps, and used to render as
      // answered prompts that did no work.
      const cut = FEED.slice(0, 3);
      const node = await openMain(cut, PROMPTS, { truncation: { byBytes: true } });
      const heads = [...node.querySelectorAll<HTMLElement>(".prompt-chapter")];
      expect(heads.map((h) => h.dataset.prompt)).toEqual(["0", "1", "2"]);
      const unread = (h: HTMLElement): string | undefined =>
        h.querySelector(".pc-unread")?.textContent ?? undefined;
      expect(unread(heads[0]!)).toBeUndefined();
      expect(unread(heads[1]!)).toBe("not read — the feed stops before this prompt");
      expect(unread(heads[2]!)).toBe("not read — the feed stops before this prompt");
      // The past-the-cut reply is not shown as an answer to work the sheet has
      // no record of.
      expect(node.textContent).not.toContain("Wrote it up in docs/.");
      // The note names the clock of the last step it returned.
      const label = timelineTimeLabel(new Date(Date.parse(cut[2]!.ts)), true);
      const note = [...node.querySelectorAll(".previews-cut")].map((n) => n.textContent).join("|");
      expect(note).toContain(`the feed stops at ${label}`);
    });

    test("the cut boundary: the LAST step's clock, and a prompt at that clock is read", async () => {
      // Steps at 2 s, 3 s and 4 s; the cut is at 4 s. A prompt at 3 s sits
      // between the first and the last step (read), one at exactly 4 s owns the
      // last step (read, partly), one 1 ms later is past the cut (not read).
      const cut = FEED.slice(0, 3);
      const prompts = [
        prompt({ reply: null }),
        prompt({ timestamp: ts(3000), text: "between", reply: "Reply to between." }),
        prompt({ timestamp: ts(4000), text: "at the cut", reply: "Reply to at the cut." }),
        prompt({ timestamp: ts(4001), text: "just after", reply: "Reply to just after." }),
      ];
      const node = await openMain(cut, prompts, { truncation: { byBytes: true } });
      const heads = [...node.querySelectorAll<HTMLElement>(".prompt-chapter")];
      expect(heads.map((h) => h.dataset.prompt)).toEqual(["0", "1", "2", "3"]);
      const unread = (h: HTMLElement): boolean => h.querySelector(".pc-unread") !== null;
      expect(heads.map(unread)).toEqual([false, false, false, true]);
      expect(node.textContent).toContain("Reply to between.");
      expect(node.textContent).not.toContain("Reply to just after.");
    });

    test("the chapter the cut lands IN says it is partly read and drops its reply", async () => {
      // `/api/session-prompts` read the whole file, so prompt 2's reply is the
      // END of a turn this feed holds only the start of.
      const cut = FEED.slice(0, 3);
      const prompts = [
        prompt({ reply: null }),
        prompt({ timestamp: ts(2500), text: "the cut turn", reply: "Reply to the whole turn." }),
        prompt({ timestamp: ts(10000), text: "after", reply: "Reply to after." }),
      ];
      const node = await openMain(cut, prompts, { truncation: { byBytes: true } });
      const partial = [...node.querySelectorAll<HTMLElement>(".pc-partial")];
      expect(partial.map((n) => n.textContent)).toEqual([
        "partly read — the feed stops inside this turn",
      ]);
      // After the turn's last step, before the next prompt's heading.
      expect(partial[0]!.previousElementSibling!.classList.contains("chapter")).toBe(true);
      expect((partial[0]!.nextElementSibling as HTMLElement).dataset.prompt).toBe("2");
      expect(node.textContent).not.toContain("Reply to the whole turn.");
      expect(node.querySelector(".reply-card")).toBeNull();
    });

    test("uncut, the same chapter is whole: no marker, and its reply is shown", async () => {
      const prompts = [
        prompt({ reply: null }),
        prompt({ timestamp: ts(2500), text: "the cut turn", reply: "Reply to the whole turn." }),
        prompt({ timestamp: ts(10000), text: "after", reply: "Reply to after." }),
      ];
      const node = await openMain(FEED.slice(0, 3), prompts, { truncation: { byBytes: false } });
      expect(node.querySelector(".pc-partial") !== null).toBe(false);
      expect(node.textContent).toContain("Reply to the whole turn.");
    });

    test("an UNCUT feed marks nothing, whatever its prompts hold", async () => {
      const node = await openMain(FEED.slice(0, 3), PROMPTS, { truncation: { byBytes: false } });
      expect(node.querySelector(".pc-unread")).toBeNull();
      expect(node.textContent).toContain("Wrote it up in docs/.");
      expect(node.textContent).not.toContain("the feed stops");
    });

    test("a subagent is untouched by any of it, whatever the host is holding", async () => {
      // The differential the sheet's whole design rests on: the prompt layer is
      // main-mode only, so a subagent opened with the same host registered gets
      // the narration fold, its delegation prompt and its report card.
      details = {
        main: withSteps(FEED, { agentId: "main", prompt: null }),
        [id(1)]: withSteps(FEED, { result: "did the thing" }),
      };
      paintTimeline([span(id(1))]);
      sheet.setAgentSheetHost({
        openAgent: (a) => client.openAgentFromRoute(a),
        pushHash: () => {},
        agentOrder: () => ["main", id(1)],
        effortFor: (): RowEffort => ({ known: false, levels: [] }),
        flashPrompt: () => {},
        sessionPrompts: () => PROMPTS as never,
      });
      click(barFor(id(1)));
      await tick();
      const node = sheetNode()!;
      expect(node.querySelector(".prompt-chapter")).toBeNull();
      expect(node.querySelector(".reply-card")).toBeNull();
      expect(node.querySelector(".chapter-reply")).toBeNull();
      expect(node.querySelector(".report-card .agent-block-label")!.textContent).toBe(
        "Final report",
      );
      expect([...node.querySelectorAll(".agent-block-label")].map((n) => n.textContent)).toContain(
        "Prompt",
      );
      // The narration rail, keyed the way it always was.
      expect([...node.querySelectorAll<HTMLElement>(".out-item")][0]!.dataset.ch).toBe("0");
    });

    test("the scrolling body announces itself as the main loop, not as a report", async () => {
      const node = await openMain(FEED, PROMPTS);
      expect(node.querySelector(".sheet-body")!.getAttribute("aria-label")).toBe("Main loop");
      // …and steps back to the agent's name on the very next row, since the node
      // is mounted once and lives across every J/K step.
      details[id(1)] = withSteps(FEED, { result: "did the thing" });
      click(barFor(id(1)));
      await tick();
      expect(sheetNode()!.querySelector(".sheet-body")!.getAttribute("aria-label")).toBe(
        "Agent report",
      );
    });

    test("a live main loop is NOT cached as final — reopening re-asks", async () => {
      // `available && result !== null` means immutable history for a subagent,
      // whose file stops being written when it returns. `agent=main` reads the
      // session's own transcript, which for the session you are working in is
      // still growing: cached, the counts froze and every prompt typed after the
      // first open rendered as a chapter with no steps in it.
      await openMain(FEED, PROMPTS, { result: "Halfway there" });
      expect(fetches["main"]).toBe(1);
      client.openAgentFromRoute(null);
      expect(sheetNode()).toBeNull();
      click(barFor("main"));
      await tick();
      expect(fetches["main"]).toBe(2);
    });

    // --- the main loop's empty states, in words BOTH corpora can hear -------
    //
    // `agent=main` serves two providers now, and the route mirrors `reason`
    // into `stepsReason`, so the sentence on screen is row 5's — with row 1's
    // twin behind an envelope that ships no feed. All four were pinned by
    // nothing: reverting any of them went green, and one of them told an
    // opencode reader about a transcript its session does not have.

    /** An empty main response: no reply, no tools, whatever reason keys. */
    function noFeed(over: Record<string, unknown>): Record<string, unknown> {
      return { result: null, toolCounts: {}, ...over };
    }

    test("no main-loop steps names neither a transcript nor a delegated agent", async () => {
      // `opencodeMainFeed` emits this key for a session whose rows produced no
      // feed step at all — 9 of 78 live opencode sessions. Those have no
      // transcript FILE and no delegated agent's lines, so the sentence that
      // named both was false for every one of them.
      const node = await openMain(
        [],
        null,
        noFeed({
          reason: "no-main-loop-lines-in-transcript",
          stepsReason: "no-main-loop-lines-in-transcript",
        }),
      );
      expect(node.querySelector(".agent-empty")!.textContent).toBe(
        "This session's history holds nothing the main loop recorded of its own — no steps to show.",
      );
    });

    test("…and row 1's twin of that sentence, on an envelope with no feed", async () => {
      // `steps` absent is an older server answering `?steps=1`: row 5 has no
      // key to fire on and `MAIN_REASONS` answers instead. Its own assertion —
      // the two tables are separate objects and have drifted apart before.
      const node = await openMain(
        [],
        null,
        noFeed({ steps: undefined, reason: "no-main-loop-lines-in-transcript" }),
      );
      expect(node.querySelector(".agent-empty")!.textContent).toBe(
        "This session's history holds nothing the main loop recorded of its own.",
      );
    });

    test("a budget-squeezed read says HISTORY: the opencode read has no file to be large", async () => {
      const node = await openMain(
        [],
        null,
        noFeed({ reason: "file-too-large", stepsReason: "file-too-large" }),
      );
      expect(node.querySelector(".agent-empty")!.textContent).toBe(
        "This session's history is too large to read on demand — no steps to show.",
      );
    });

    test("…and row 1's twin of THAT one", async () => {
      const node = await openMain([], null, noFeed({ steps: undefined, reason: "file-too-large" }));
      expect(node.querySelector(".agent-empty")!.textContent).toBe(
        "This session's history is too large to read on demand.",
      );
    });
  });

  // --- the LOG: the flat list, its chips, and the layout choice -------------
  //
  // DECLARED LAST IN THIS BLOCK, and that is not tidiness. `sheetLayout` is a
  // PREFERENCE: it is module state that deliberately outlives a sheet, a close
  // and an agent, so a test that leaves it on Log would fail every Story
  // assertion above it. The `afterEach` below puts it back, and the ordering is
  // the second line of defence for the case where it cannot (a test that
  // failed before its sheet was open).
  describe("the Log layout", () => {
    /** The Story/Log pair, by the attribute `paintLayoutButtons` writes from. */
    function layoutBtn(which: "story" | "log"): HTMLButtonElement | null {
      return (
        sheetNode()?.querySelector<HTMLButtonElement>(`.sheet-btn[data-layout="${which}"]`) ?? null
      );
    }
    function logRows(): HTMLElement[] {
      return [...(sheetNode()?.querySelectorAll<HTMLElement>(".log-list .step-row") ?? [])];
    }
    function chips(): string[] {
      return [...(sheetNode()?.querySelectorAll<HTMLElement>(".log-chip") ?? [])].map(
        (n) => n.textContent!,
      );
    }
    /** Open `agentId`'s sheet and put it in the Log. */
    async function openLog(agentId: string): Promise<HTMLElement> {
      paintTimeline([span(agentId)]);
      click(barFor(agentId));
      await tick();
      click(layoutBtn("log")!);
      return sheetNode()!;
    }

    /**
     * A WORKING `localStorage`, which nothing else in this file has.
     *
     * The entry-seam block above deletes the property on its way out — see its
     * `realLocalStorage` note: happy-dom installs storage in a `beforeAll`, so
     * the descriptor that block captured while the describes were being
     * collected was `undefined`, and "restore" means "remove". Every test in
     * this file therefore runs on an origin with NO storage, which is a fine
     * default for the sheet and useless for asserting that a choice was
     * persisted. One is installed per test and removed again, so nothing
     * outside this block ever sees it.
     */
    let stored: Record<string, string>;
    beforeEach(() => {
      stored = {};
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: {
          getItem: (k: string) => (Object.hasOwn(stored, k) ? stored[k]! : null),
          setItem: (k: string, v: string) => void (stored[k] = String(v)),
        },
      });
    });

    afterEach(() => {
      // Back to the Story, by the only control that can do it. A test that left
      // no sheet open leaves the flag set — which is why this block is last.
      const story = layoutBtn("story");
      if (story && story.getAttribute("aria-disabled") !== "true") click(story);
      Reflect.deleteProperty(globalThis, "localStorage");
    });

    test("every step is a row, and the chips count what is actually there", async () => {
      details = { [id(1)]: withSteps(storyFeed("done"), { result: "done" }) };
      const node = await openLog(id(1));
      // 27 narration lines + 80 calls + the trailing narration that IS the
      // report. NOTHING is folded away: the 28 narration lines are rows here,
      // where in the Story they are chapter headings and the last of them is
      // dropped into the report card.
      expect(node.querySelectorAll(".log-list .step-row").length).toBe(108);
      expect(node.querySelectorAll(".log-list .step-row.step-say").length).toBe(28);
      expect(node.querySelectorAll(".chapter").length).toBe(0);
      expect(node.querySelectorAll(".out-item").length).toBe(0);
      // Edit and Write fold into ONE chip; every other tool gets its own, busiest
      // first, and the counts are over the whole feed rather than the filter.
      expect(chips()).toEqual([
        "everything108",
        "narration28",
        "Bash73",
        "Read6",
        "edit/write1",
        "errors2",
      ]);
    });

    test("the main loop's last message is a REPLY here, never a FINAL REPORT", async () => {
      // The Log keeps the block — this layout has no prompt chapters and so no
      // reply chapter for it to repeat, and it is the question every row is
      // being read against. What it does not keep is the delegation vocabulary:
      // the main loop filed no report for anyone, it answered the reader.
      details = {
        main: withSteps(storyFeed("done"), { agentId: "main", prompt: null, result: "**Done.**" }),
      };
      paintTimeline([span(id(1))]);
      click(barFor("main"));
      await tick();
      click(layoutBtn("log")!);
      const node = sheetNode()!;
      expect(node.querySelector(".report-card .agent-block-label")!.textContent).toBe("Final reply");
      expect(node.querySelector(".log-side")!.getAttribute("aria-label")).toBe(
        "Final reply and standing facts",
      );
      // Suppressed in BOTH layouts, on the same argument.
      expect([...node.querySelectorAll(".agent-block-label")].map((n) => n.textContent)).not
        .toContain("Prompt");
    });

    test("a subagent's Log is unchanged — the report, its label and its prompt", async () => {
      details = { [id(1)]: withSteps(storyFeed("done"), { result: "**Done.**" }) };
      const node = await openLog(id(1));
      expect(node.querySelector(".report-card .agent-block-label")!.textContent).toBe(
        "Final report",
      );
      expect(node.querySelector(".log-side")!.getAttribute("aria-label")).toBe(
        "Final report and standing facts",
      );
      expect([...node.querySelectorAll(".agent-block-label")].map((n) => n.textContent)).toContain(
        "Prompt",
      );
    });

    test("the chips name themselves, and a press is spoken", async () => {
      details = { [id(1)]: withSteps(storyFeed("done"), { result: "done" }) };
      const node = await openLog(id(1));
      // The row is a named GROUP: seven loose buttons with no stated purpose is
      // what it announced as before.
      const row = node.querySelector<HTMLElement>(".log-filters")!;
      expect(row.getAttribute("role")).toBe("group");
      expect(row.getAttribute("aria-label")).toBe("filter steps");
      // The label and the count are two nodes with no separator between them,
      // so the computed name was the run-on "Bash73".
      const bash = node.querySelector<HTMLElement>('.log-chip[data-chip="tool:Bash"]')!;
      expect(bash.textContent).toBe("Bash73");
      expect(bash.getAttribute("aria-label")).toBe("Bash, 73 steps");
      // …and singular where it is one.
      const one = node.querySelector<HTMLElement>('.log-chip[data-chip="edit"]')!;
      expect(one.getAttribute("aria-label")).toBe("edit/write, 1 step");
      // 108 rows becoming 2 was a silent DOM swap: aria-pressed says which chip
      // is on and nothing said what that did to the list.
      click(node.querySelector<HTMLElement>('.log-chip[data-chip="err"]')!);
      expect(node.querySelector(".sheet-status")!.textContent).toBe("2 of 108 steps · errors");
      click(node.querySelector<HTMLElement>('.log-chip[data-chip="all"]')!);
      expect(node.querySelector(".sheet-status")!.textContent).toBe(
        "108 of 108 steps · everything",
      );
    });

    test("NotebookEdit is in edit/write, exactly as the ribbon colours it", async () => {
      // The disagreement this closes: `stepKind` paints all three edit-coloured,
      // and the chip used to match two of them.
      const feed = [
        { kind: "tool", ts: new Date(T0).toISOString(), tool: "Edit", summary: "a.ts", durMs: 4 },
        { kind: "tool", ts: new Date(T0 + 10).toISOString(), tool: "Write", summary: "b.ts", durMs: 4 },
        {
          kind: "tool",
          ts: new Date(T0 + 20).toISOString(),
          tool: "NotebookEdit",
          summary: "c.ipynb",
          durMs: 4,
        },
      ];
      details = { [id(1)]: withSteps(feed) };
      const node = await openLog(id(1));
      // Its own chip SURVIVES — a notebook cell is a different place to have
      // changed the tree — while Edit and Write still give theirs up.
      expect(chips()).toEqual(["everything3", "NotebookEdit1", "edit/write3"]);
      click(node.querySelector<HTMLElement>('.log-chip[data-chip="edit"]')!);
      expect(logRows().length).toBe(3);
      // …and the three ticks the reader clicked from are the three rows.
      expect([...node.querySelectorAll(".log-list .step-dot.k-edit")].length).toBe(3);
    });

    test("the report column is FIRST in the document, whatever the grid does", async () => {
      details = { [id(1)]: withSteps(storyFeed("done"), { result: "done" }) };
      const node = await openLog(id(1));
      // Reading and focus order are the DOM's: with the list first, the
      // report's own expand button was focus stop 233 of 236. The stylesheet
      // moves the column right at wide widths (`.log-side { order: 1 }`).
      const kids = [...node.querySelector(".log")!.children].map((n) => n.className);
      expect(kids).toEqual(["log-side", "log-list"]);
      // It is a scroller of its own (sticky, and taller than the viewport), so
      // it is a tab stop with a name, on the same argument as `.sheet-body`.
      const side = node.querySelector<HTMLElement>(".log-side")!;
      expect(side.getAttribute("tabindex")).toBe("0");
      expect(side.getAttribute("role")).toBe("region");
      expect(side.getAttribute("aria-label")).toBeTruthy();
    });

    test("the side column keeps its scroll through a show more", async () => {
      details = { [id(1)]: withSteps(storyFeed("done"), { result: "done" }) };
      const node = await openLog(id(1));
      const side = () => node.querySelector<HTMLElement>(".log-side")!;
      side().scrollTop = 300;
      // The repaint a "show more" costs rebuilds the whole body — and the
      // report is IN this column, so the toggle used to throw the reader back
      // to the top of the very thing they were reading.
      click(node.querySelector<HTMLElement>('.report-card .show-more[data-block="result"]')!);
      expect(side().scrollTop).toBe(300);
    });

    test("the errors chip leaves exactly the failed rows, and nothing else", async () => {
      // Four errors on the acceptance agent; the fixture's two, plus two more.
      const feed = storyFeed("done");
      let seen = 0;
      for (const s of feed) if (s.kind === "tool" && ++seen % 40 === 0) s.err = true;
      details = { [id(1)]: withSteps(feed, { result: "done", errors: 4 }) };
      const node = await openLog(id(1));
      const errChip = [...node.querySelectorAll<HTMLElement>(".log-chip")].find((n) =>
        n.textContent!.startsWith("errors"),
      )!;
      expect(errChip.textContent).toBe("errors4");
      click(errChip);
      const rows = logRows();
      expect(rows.length).toBe(4);
      expect(rows.every((r) => r.classList.contains("step-err"))).toBe(true);
      // The pressed chip is the one that was clicked — re-queried, because the
      // repaint replaced it — and its count still speaks for the whole feed: a
      // filter that re-counted itself would always read `errors 4`.
      const on = node.querySelector<HTMLElement>(".log-chip.on")!;
      expect(on.textContent).toBe("errors4");
      expect(on.getAttribute("aria-pressed")).toBe("true");
      expect(on.dataset.chip).toBe("err");
      expect(chips()[0]).toBe("everything108");
      // …and back: `everything` restores every row, including the narration.
      click(node.querySelector<HTMLElement>('.log-chip[data-chip="all"]')!);
      expect(logRows().length).toBe(108);
    });

    test("a chip that would match nothing is not rendered at all", async () => {
      // No errors and no narration: a run of four clean tool calls.
      details = { [id(1)]: withSteps(steps(4)) };
      const node = await openLog(id(1));
      expect(chips()).toEqual(["everything4", "Bash4"]);
      expect(node.querySelector('.log-chip[data-chip="err"]')).toBeNull();
      expect(node.querySelector('.log-chip[data-chip="say"]')).toBeNull();
      expect(node.querySelector('.log-chip[data-chip="edit"]')).toBeNull();
    });

    test("a narration row is plain text, and opens into rendered markdown", async () => {
      const say = {
        kind: "say",
        ts: new Date(T0).toISOString(),
        text: "## Rewiring the plists\n\nNow the **plists**.",
        textChars: 44,
      };
      details = { [id(1)]: withSteps([say, ...steps(2)]) };
      const node = await openLog(id(1));
      const row = node.querySelector<HTMLElement>(".step-row.step-say")!;
      // ONE LINE, whitespace collapsed, and the markers are still the author's
      // characters — the row is text, not a second renderer.
      expect(row.querySelector(".step-say-what")!.textContent).toBe(
        "## Rewiring the plists Now the **plists**.",
      );
      expect(row.querySelector(".step-say-what")!.querySelector("h4")).toBeNull();
      expect(row.dataset.step).toBe("0");

      click(row);
      await tick();
      const panel = node.querySelector<HTMLElement>(".step-expand")!;
      // The same single-step route the tool rows use, and PR 4's renderer on the
      // way back: a heading element and a <strong>, never markup text.
      expect(stepFetches[id(1)]).toBe(1);
      expect(panel.querySelector(".step-lbl")!.textContent).toBe("narration");
      expect(panel.querySelector("h4")!.textContent).toBe("Rewiring the plists");
      expect(panel.querySelector("strong")!.textContent).toBe("plists");
      expect(panel.textContent).not.toContain("no input recorded");
    });

    test("the report sits in the side column, and it is the same card", async () => {
      const report = "# Result\n\nIt **worked**.";
      details = { [id(1)]: withSteps(storyFeed(report), { result: report }) };
      const node = await openLog(id(1));
      expect(node.querySelectorAll(".report-card").length).toBe(1);
      expect(node.querySelector(".log-side .report-card")).not.toBeNull();
      expect(node.querySelector(".log-list .report-card")).toBeNull();
      // The rail's blocks and the prompt ride along beside it, so the standing
      // facts are not something you have to switch layouts to read.
      expect(node.querySelector(".log-side .log-rail")).not.toBeNull();
      expect(node.querySelector(".log-side .agent-block .prompt-body")).not.toBeNull();
      // PR 4's clamp toggle, unchanged, on the node the focus restore names.
      const body = node.querySelector<HTMLElement>(".report-card .card-body")!;
      expect(body.classList.contains("clamped")).toBe(true);
      click(node.querySelector<HTMLElement>('.report-card .show-more[data-block="result"]')!);
      expect(
        node.querySelector<HTMLElement>(".report-card .card-body")!.classList.contains("clamped"),
      ).toBe(false);
      // The filter survived the repaint the toggle costs.
      expect(logRows().length).toBe(108);
    });

    test("a tick reveals its row, dropping a filter that would have hidden it", async () => {
      const feed = storyFeed("done");
      details = { [id(1)]: withSteps(feed, { result: "done" }) };
      const node = await openLog(id(1));
      // A clean Bash call, hidden behind the errors chip.
      click(node.querySelector<HTMLElement>('.log-chip[data-chip="err"]')!);
      expect(logRows().length).toBe(2);
      // Step 4 is chapter 2's first Bash call — clean, so the errors chip hides
      // it. (0 is a narration, 1–2 chapter 1's calls, 3 the next narration.)
      const tick = node.querySelector<HTMLElement>('.ribbon .tick[data-step="4"]');
      expect(tick).not.toBeNull();
      click(tick!);
      // THE RULE: the tick wins. The filter goes back to `everything` — the one
      // move that cannot fail whatever the step is — and the row is flashed.
      expect(node.querySelector(".log-chip.on")!.textContent).toBe("everything108");
      expect(logRows().length).toBe(108);
      const flashed = node.querySelectorAll<HTMLElement>(".step-flash");
      expect(flashed.length).toBe(1);
      expect(flashed[0]!.dataset.step).toBe("4");
      expect(flashed[0]!.classList.contains("step-row")).toBe(true);
      // A tick for a step the filter would have kept leaves it alone.
      click(node.querySelector<HTMLElement>('.log-chip[data-chip="say"]')!);
      const sayTick = node.querySelector<HTMLElement>('.ribbon .tick[data-step="0"]')!;
      click(sayTick);
      expect(node.querySelector(".log-chip.on")!.textContent).toBe("narration28");
      expect(node.querySelector<HTMLElement>(".step-flash")!.dataset.step).toBe("0");
    });

    test("the layout outlives the sheet and the agent, and never touches the URL", async () => {
      details = {
        [id(1)]: withSteps(storyFeed("done"), { result: "done" }),
        [id(2)]: withSteps(steps(3)),
      };
      paintTimeline([span(id(1)), span(id(2))]);
      setHash(`#/session/${SESSION}`);
      click(barFor(id(1)));
      await tick();
      click(layoutBtn("log")!);
      expect(sheetNode()!.querySelector(".log")).not.toBeNull();
      // Through pref.ts, the only sanctioned localStorage path — and the hash is
      // untouched by it, which is what makes a shared link open on the
      // RECIPIENT's layout rather than on the sender's.
      expect(stored["agentSheetLayout"]).toBe("log");
      expect(location.hash).not.toContain("log");
      expect(location.hash).not.toContain("layout");

      // Closed, and re-opened on a DIFFERENT agent: the choice is the reader's,
      // not the sheet's and not the agent's.
      press("Escape");
      expect(sheetNode()).toBeNull();
      click(barFor(id(2)));
      await tick();
      expect(sheetNode()!.querySelector(".log")).not.toBeNull();
      expect(sheetNode()!.querySelector(".story")).toBeNull();
      expect(layoutBtn("log")!.getAttribute("aria-pressed")).toBe("true");
      expect(layoutBtn("story")!.getAttribute("aria-pressed")).toBe("false");
      expect(location.hash).toBe(`#/session/${SESSION}/agent/${id(2)}`);
    });

    test("the filter is per AGENT, and switching back to the Story keeps it", async () => {
      details = {
        [id(1)]: withSteps(storyFeed("done"), { result: "done" }),
        [id(2)]: withSteps(storyFeed("done"), { result: "done" }),
      };
      paintTimeline([span(id(1)), span(id(2))]);
      click(barFor(id(1)));
      await tick();
      click(layoutBtn("log")!);
      click(sheetNode()!.querySelector<HTMLElement>('.log-chip[data-chip="err"]')!);
      expect(logRows().length).toBe(2);
      // A round trip through the Story is the reader looking at the same run
      // another way — the chip row states which filter is on, so it is not
      // hidden state and it is theirs to keep.
      click(layoutBtn("story")!);
      expect(sheetNode()!.querySelector(".story")).not.toBeNull();
      click(layoutBtn("log")!);
      expect(logRows().length).toBe(2);
      // …but the next AGENT starts at `everything`: the chips are built from
      // its own steps, and a filter with no chip to un-press is a dead end.
      press("j");
      await tick();
      expect(sheetNode()!.querySelector(".log-chip.on")!.textContent).toBe("everything108");
      expect(logRows().length).toBe(108);
    });

    test("a switch survives a throwing setItem, exactly as the ribbon's does", async () => {
      details = { [id(1)]: withSteps(steps(4)) };
      paintTimeline([span(id(1))]);
      click(barFor(id(1)));
      await tick();
      const working = Object.getOwnPropertyDescriptor(globalThis, "localStorage")!;
      // The property ACCESS throws, not just the call — which is what a
      // SecurityError from `localStorage` actually looks like.
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        get() {
          throw new Error("SecurityError: storage is blocked for this origin");
        },
      });
      try {
        click(layoutBtn("log")!);
        // The page honours the choice for its own lifetime; only the memory of
        // it across a reload is lost. `writePref` swallows, and the repaint that
        // follows it in the same handler still ran.
        expect(sheetNode()!.querySelector(".log")).not.toBeNull();
        expect(layoutBtn("log")!.getAttribute("aria-pressed")).toBe("true");
      } finally {
        Object.defineProperty(globalThis, "localStorage", working);
      }
      expect(stored["agentSheetLayout"]).toBeUndefined();
    });

    test("an agent with no feed cannot be laid out either way, and says so", async () => {
      details = { [id(1)]: detail({ stepsReason: "file-missing" }) };
      paintTimeline([span(id(1))]);
      click(barFor(id(1)));
      await tick();
      // Both buttons dead, on the same predicate the ribbon and the body use:
      // there is nothing to lay out, and a control that visibly does nothing
      // when pressed is worse than one that says why. `aria-disabled` keeps them
      // FOCUSABLE, which is the only way that "why" reaches a keyboard reader;
      // `pickLayout` is what refuses the press.
      expect(layoutBtn("story")!.getAttribute("aria-disabled")).toBe("true");
      expect(layoutBtn("log")!.getAttribute("aria-disabled")).toBe("true");
      expect(layoutBtn("log")!.title).toBe("no steps to lay out for this agent");
      // Pressed anyway: nothing happens, and the Story does not appear either.
      click(layoutBtn("log")!);
      expect(sheetNode()!.querySelector(".log")).toBeNull();
      expect(sheetNode()!.querySelector(".log")).toBeNull();
      expect(sheetNode()!.querySelector(".story")).toBeNull();
      expect(sheetNode()!.querySelector(".step-empty")!.textContent).toContain("no longer on disk");
    });
  });
});

// --- the by-model panel's cumulative weekly-budget overlay --------------------
//
// The drawing was the untested half: `weekSegments` is pinned in
// test/series.test.ts, but everything between its output and the SVG — which
// segments get a diagonal, what a one-column segment draws, where the caption
// lands — lived only in a browser. Two of the defects this suite now pins were
// found by loading the page, not by reading the code.
describe("drawWeeklyPctOverlay", () => {
  // Two modules: the overlay is one of the marks `chartpaint.ts` paints for the
  // by-model panel, the label it has to match is shared — one string in
  // `webshared.ts` read by this overlay AND by the weekly card's key, which is
  // the whole point of the assertion below.
  let paint: typeof import("../src/chartpaint");
  let shared: typeof import("../src/webshared");
  beforeAll(async () => {
    paint = await import("../src/chartpaint");
    shared = await import("../src/webshared");
  });

  const HOUR = 3_600_000;
  const RESET = Date.parse("2026-08-11T00:00:00.000Z");
  const WEEK = 7 * 24 * HOUR;
  // The panel's own geometry (renderSeriesPanel), so the caption's clamp is
  // measured against the same plot floor the x-axis labels sit under.
  const GEOM = { padL: 44, padR: 34, padT: 8, plotH: 182, W: 720 };

  /**
   * Draw `n` hourly columns starting `hoursIn` into the week named by
   * `weekStartMs`, and hand back the SVG.
   */
  function draw(o: {
    startMs: number;
    n: number;
    perCol: number;
    gaugePct: number;
    weekStartMs?: number;
    lastSettledIdx?: number;
  }): SVGElement {
    const starts = Array.from({ length: o.n }, (_, i) => o.startMs + i * HOUR);
    const totals = Array.from({ length: o.n }, () => o.perCol);
    const weekStartMs = o.weekStartMs ?? RESET - WEEK;
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    paint.drawWeeklyPctOverlay(svg, {
      segments: weekSegments(starts, totals, {
        budget: 1000,
        gaugePct: o.gaugePct,
        resetMs: RESET,
        weekStartMs,
        bucketMinutes: 60,
      }),
      startsMs: starts,
      bucketMinutes: 60,
      lastSettledIdx: o.lastSettledIdx ?? o.n - 1,
      step: (GEOM.W - GEOM.padL - GEOM.padR) / o.n,
      ...GEOM,
    });
    return svg;
  }

  const q = (svg: SVGElement, sel: string) => [...svg.querySelectorAll(sel)];
  const yOf = (pct: number) => GEOM.padT + GEOM.plotH - (pct / 100) * GEOM.plotH;
  /** Read a percentage back off a y coordinate (the inverse of the drawer's yR). */
  const pctOf = (y: number) => ((GEOM.padT + GEOM.plotH - y) / GEOM.plotH) * 100;

  test("the right axis is the fixed 25/50/75/100, not a data-derived scale", () => {
    const svg = draw({ startMs: RESET - WEEK + 100 * HOUR, n: 6, perCol: 10, gaugePct: 75 });
    const labels = q(svg, ".series-axis-r").map((n) => n.textContent);
    expect(labels).toEqual(["25%", "50%", "75%", "100%"]);
  });

  test("the curve's last point IS the gauge, and it splits at lastSettledIdx", () => {
    const svg = draw({
      startMs: RESET - WEEK + 100 * HOUR,
      n: 6,
      perCol: 10, // 6 x $10 = 6% in-window, under a gauge of 75
      gaugePct: 75,
      lastSettledIdx: 3,
    });
    const solid = q(svg, "polyline.series-cum:not(.series-cum-filling)");
    const tail = q(svg, "polyline.series-cum-filling");
    expect(solid.length).toBe(1);
    expect(tail.length).toBe(1);
    // The split SHARES the boundary column, so the two runs join up rather than
    // leaving a gap: 0-3 solid, 3-5 filling.
    expect(solid[0]!.getAttribute("points")!.split(" ").length).toBe(4);
    expect(tail[0]!.getAttribute("points")!.split(" ").length).toBe(3);
    const last = tail[0]!.getAttribute("points")!.split(" ").pop()!;
    expect(pctOf(Number(last.split(",")[1]))).toBeCloseTo(75, 6);
  });

  test("a ONE-COLUMN segment still draws its value (the first hour of a week)", () => {
    // For up to one bucket after every reset the live week owns a single column.
    // A 2-point polyline draws nothing, which used to leave the anchored
    // segment — the entire point of the overlay — as a bare seam rule.
    const svg = draw({ startMs: RESET - WEEK - 2 * HOUR, n: 3, perCol: 10, gaugePct: 5 });
    const seams = q(svg, ".series-seam");
    expect(seams.length).toBe(1); // one boundary between the two segments
    const ticks = q(svg, "line.series-cum");
    expect(ticks.length).toBe(1);
    // At the gauge, and a real width — not a zero-length line.
    expect(pctOf(Number(ticks[0]!.getAttribute("y1")))).toBeCloseTo(5, 6);
    expect(Number(ticks[0]!.getAttribute("x2")) - Number(ticks[0]!.getAttribute("x1")))
      .toBeGreaterThan(1);
    // Its diagonal is a real diagonal too, not a point.
    const evens = q(svg, ".series-even");
    const anchoredEven = evens[evens.length - 1]!;
    expect(Number(anchoredEven.getAttribute("x2")) - Number(anchoredEven.getAttribute("x1")))
      .toBeGreaterThan(1);
  });

  test("a REBASED older segment carries no diagonal and no shading", () => {
    // Its curve starts at 0 because that week's `used %` was never recorded, so
    // an absolute week-position diagonal beside it would read a week that ended
    // over budget as far under pace.
    const svg = draw({
      startMs: RESET - WEEK - 6 * HOUR, // opens 6 buckets into the older week
      n: 10,
      perCol: 10,
      gaugePct: 5,
    });
    const segs = q(svg, "g");
    expect(segs.length).toBe(2);
    expect(segs[0]!.getAttribute("opacity")).toBe("0.45"); // partial → most dimmed
    expect(segs[0]!.querySelectorAll(".series-even").length).toBe(0);
    expect(segs[0]!.querySelectorAll(".series-ahead").length).toBe(0);
    expect(segs[0]!.querySelectorAll(".series-cum").length).toBeGreaterThan(0);
    // The anchored one keeps both.
    expect(segs[1]!.querySelectorAll(".series-even").length).toBe(1);
  });

  test("an older segment that opens ON its week start keeps its diagonal", () => {
    const svg = draw({ startMs: RESET - 2 * WEEK, n: 200, perCol: 1, gaugePct: 5 });
    const segs = q(svg, "g");
    expect(segs.length).toBe(2);
    expect(segs[0]!.getAttribute("opacity")).toBe("0.75"); // dimmed, but judged
    expect(segs[0]!.querySelectorAll(".series-even").length).toBe(1);
  });

  test("no `.series-ahead` polygon on a week that was never ahead of pace", () => {
    // An unstyled `<polygon>` paints solid black; a zero-area one is an element
    // waiting for that to happen. The last 12 h of a week at 5% used: the curve
    // sits an order of magnitude under a diagonal that is nearly at 100.
    const under = draw({ startMs: RESET - 12 * HOUR, n: 12, perCol: 0.1, gaugePct: 5 });
    expect(q(under, ".series-ahead").length).toBe(0);
    // …and it IS drawn when the week really is running hot: 100 h in, 80% spent
    // against an even burn that would be at 60.
    const over = draw({ startMs: RESET - WEEK, n: 100, perCol: 8, gaugePct: 80 });
    expect(q(over, ".series-ahead").length).toBe(1);
  });

  test("the caption names the anchored segment's diagonal and stays in the plot", () => {
    // Late in a week the diagonal is high, so BELOW it — the placement that
    // clears the curve — is the ordinary case. Mid-column of a 12-column window
    // ending at the reset is 5 h out, i.e. an even burn of 100 × 163/168.
    const late = draw({ startMs: RESET - 12 * HOUR, n: 12, perCol: 10, gaugePct: 90 });
    const lbl = late.querySelector(".series-even-lbl")!;
    expect(lbl.textContent).toBe(shared.EVEN_BURN_LABEL);
    // In the anchored segment's own <g>, not floating over the whole chart.
    expect((lbl.parentNode as SVGElement).tagName).toBe("g");
    expect((lbl.parentNode as SVGElement).querySelectorAll(".series-even").length).toBe(1);
    expect(Number(lbl.getAttribute("y"))).toBeGreaterThan(yOf((100 * 163) / 168));

    // THE DEFECT: the first hours of a week put the diagonal on the plot floor,
    // where a caption 12px BELOW it lands on the x-axis labels (which sit at
    // `H − padB + 12`, i.e. at or below the floor) and neither is readable. It
    // has to flip above instead of leaving the plot.
    const early = draw({ startMs: RESET - WEEK, n: 12, perCol: 0.1, gaugePct: 1 });
    const y = Number(early.querySelector(".series-even-lbl")!.getAttribute("y"));
    expect(y).toBeLessThanOrEqual(GEOM.padT + GEOM.plotH - 3);
    expect(y).toBeGreaterThanOrEqual(GEOM.padT);
  });

  test("the caption is dropped on a segment too narrow to hold it", () => {
    // 100 columns across a reset leaves the anchored segment two columns wide —
    // ~13 units against the caption's measured 104.
    const svg = draw({ startMs: RESET - WEEK - 98 * HOUR, n: 100, perCol: 10, gaugePct: 5 });
    expect(svg.querySelector(".series-even-lbl")).toBeNull();
  });
});

// --- The weekly gauge's one-decimal reading ----------------------------------
//
// Printed wherever the payload carries one. The digit is DERIVED
// (`interpolateGaugePct`, weeklygauge.ts) and the integer is reported, so the
// two must never disagree — including about color, which is why the ramp keeps
// reading the integer.
describe("the card's used-% resolution", () => {
  let limits: typeof import("../src/limitspanel");
  beforeAll(async () => {
    limits = await import("../src/limitspanel");
  });

  const win = (usedPercentage: number, usedPercentageFine: number | null): LimitWindow => ({
    usedPercentage,
    usedPercentageFine,
    resetsAt: 0,
    resetsInSeconds: 3600,
    windowStartSec: 0,
    estimate: null,
    pace: null,
  });
  const shown = (w: LimitWindow): string =>
    limits.windowCard("Weekly · all models", w).querySelector(".limit-pct")!.textContent!;

  test("prints the refinement when the window carries one", () => {
    expect(shown(win(94, 94.3))).toBe("94.3% used");
  });

  test("keeps the integer when it does not", () => {
    // Every card but the weekly one, and the weekly one below the low-gauge
    // floor or before its first tick of the week.
    expect(shown(win(94, null))).toBe("94% used");
  });

  test("holds the decimal place on a whole-numbered refinement", () => {
    // Not "94" — a big number that grows and drops a digit as spend arrives
    // reads as a rendering bug, not as precision.
    expect(shown(win(94, 94))).toBe("94.0% used");
  });

  test("ramps on the INTEGER, so color cannot lead the reported gauge", () => {
    // 49.9 is under the warn mark and 50 is not: the card that reports 50 must
    // be amber whatever its decimal says, and the one reporting 49 must not.
    const amber = limits.windowCard("w", win(50, 50.4)).querySelector(".limit-pct") as HTMLElement;
    const plain = limits.windowCard("w", win(49, 49.9)).querySelector(".limit-pct") as HTMLElement;
    expect(amber.style.color).toBe("var(--warn)");
    expect(plain.style.color).toBe("");
  });
});

// THE PLAN STRIP, rendered from the REAL join rather than from a typed-out
// `plan` object.
//
// The rule this campaign works under is "render the real payload and mutate your
// own fix". A `plan: { step: 2, total: 6, … }` literal in a fixture would let
// `planlive.ts` be deleted wholesale with every assertion below still green,
// because nothing in the test would have executed a line of it. So the objects
// under test come out of `LivePlanIndex` over a real store and a real
// mimir-shaped plan directory — the same code path `/api/live` runs — and only
// the surrounding session row (state, cost, model) is fixture.
describe("the live panel's plan strip", () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-usage-plan-strip-"));
  let store: SqliteStore;
  let index: LivePlanIndex;
  /** The same index with no muninn base — the strip that has nothing to click. */
  let linkless: LivePlanIndex;

  beforeAll(() => {
    store = new SqliteStore(join(dir, "usage.db"), { host: "mini" });
    seedPlanStore(store);
    const planDir = writePlanDir(dir);
    index = new LivePlanIndex({ planDir, muninnUrl: "http://muninn.test:3010" });
    index.refresh(store);
    linkless = new LivePlanIndex({ planDir });
    linkless.refresh(store);
  });

  afterAll(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Render one session carrying whatever the real join says about it. */
  function stripFor(sessionId: string, from: () => LivePlanIndex = () => index): HTMLElement | null {
    const plan = from().observeLive(store, [sessionId]).strip(store, sessionId);
    paint(live([session({ sessionId, plan })]));
    return block(sessionId).querySelector<HTMLElement>(".live-plan");
  }

  function coordOf(sessionId: string): string {
    const strip = stripFor(sessionId);
    expect(strip).not.toBeNull();
    return strip!.querySelector<HTMLElement>(".live-plan-coord")!.textContent ?? "";
  }

  test("a campaign session reads plan, step of total, round and leg", () => {
    const strip = stripFor(EXEC);
    expect(strip).not.toBeNull();
    const name = strip!.querySelector<HTMLAnchorElement>("a.live-plan-name")!;
    expect(name.textContent).toBe(SLATED_SLUG);
    expect(name.getAttribute("href")).toBe(
      `http://muninn.test:3010/wiki?wiki=mimir&page=${SLATED_SLUG}`,
    );
    expect(name.getAttribute("target")).toBe("_blank");
    expect(strip!.querySelector<HTMLElement>(".live-plan-coord")!.textContent).toBe(
      "PR 2 of 3 · round 3 · leg 2 of 2",
    );
    // The plan's real title and its handover count are the tooltip's, not the
    // line's — the line has a 360px phone to fit inside.
    expect(strip!.title).toContain("The live strip demo plan");
    expect(strip!.title).toContain("leg 2 of 2");
    expect(strip!.title).toContain("1 of them after a handover");
  });

  test("no slate: `PR 1` bare, with no denominator invented", () => {
    // The majority case, and the one Blocker 3 is about: 126 of 177 corpus plan
    // files name no PR ordinals at all.
    expect(coordOf(SLATELESS)).toBe("PR 1 · leg 1 of 1");
  });

  test("a step past its slate drops the denominator, not the step", () => {
    // `PR 5 of 2` reads as a bug in the dashboard; the plan grew. Rare (1 of the
    // 34 slated plans with a PR-numbered label, 2026-08-14) and a reading rule
    // rather than a frequency one — see `livePlanStepText`.
    expect(coordOf(OVERSTEP)).toBe("PR 5 · leg 1 of 1");
  });

  test("no PR-numbered label: the round and the legs still render", () => {
    // This is why the round and the leg pair are NOT gated on the step
    // fragment — the majority of qualifying sessions never number a PR, and a
    // strip that vanished with the step would be absent when it is most useful.
    expect(coordOf(NOSTEP)).toBe("round 2 · leg 1 of 1");
  });

  test("moving to the next PR drops the previous PR's round from the line", () => {
    // Rendered, because the line is where the defect was READ: `PR 2 of 3 ·
    // round 2` on a session whose round 2 was PR 1's.
    expect(coordOf(STALEROUND)).toBe("PR 2 of 3 · leg 1 of 1");
  });

  test("a session that only read the plan draws no strip at all", () => {
    // The gate, seen from the renderer: no `plan`, no line — not an empty one.
    expect(index.observeLive(store, [READER]).strip(store, READER)).toBeNull();
    expect(stripFor(READER)).toBeNull();
  });

  test("without a muninn base the strip renders, unlinked", () => {
    const strip = stripFor(EXEC, () => linkless);
    expect(strip).not.toBeNull();
    expect(strip!.querySelector("a.live-plan-name")).toBeNull();
    expect(strip!.querySelector<HTMLElement>(".live-plan-name")!.textContent).toBe(SLATED_SLUG);
    expect(strip!.querySelector<HTMLElement>(".live-plan-coord")!.textContent).toBe(
      "PR 2 of 3 · round 3 · leg 2 of 2",
    );
  });

  test("a leg the warm attribution has not seen yet is still counted", () => {
    // THE RACE THIS EXISTS FOR: `session_meta.title` and the warm index are
    // written by the same ingest tick, so a title can be harvested between two
    // refreshes. The session is then identifiable (its title and its path
    // references agree) while the corpus attribution — built at the last
    // refresh — has never heard of it. Folding it into its plan's leg set
    // explicitly is what keeps it from reading "leg 2 of 2" as the third leg.
    titleTheLateSession(store);
    const plan = index.observeLive(store, [LATE]).strip(store, LATE);
    expect(plan).toMatchObject({ slug: SLATED_SLUG, step: 3, leg: 3, legs: 3, handovers: 2 });
    expect(coordOf(LATE)).toBe("PR 3 of 3 · leg 3 of 3");
  });

  test("a folded ghost's strip is suppressed by the server, and by the fold here", () => {
    // The server sends `plan: null` for a folded row (same rule as `said`), and
    // the client's fold returns before the strip is appended. Both halves are
    // restated because the two folds run on different clocks; this pins the
    // client's.
    const plan = index.observeLive(store, [EXEC]).strip(store, EXEC);
    expect(plan).not.toBeNull();
    paint(
      live([
        session({
          sessionId: EXEC,
          plan,
          state: "idle",
          stateSinceIso: new Date(NOW_MS - 6 * 3600_000).toISOString(),
          lastActiveAtMs: NOW_MS - 6 * 3600_000,
          sessionDurationMs: 8 * 3600_000,
        }),
      ]),
    );
    expect(document.querySelector(".live-plan")).toBeNull();
  });

  test("a strip with no leg (first-prompt only, not in the corpus) renders no leg", () => {
    // Two path refs and a title naming no plan: identified live through the
    // first prompt, never counted by `/api/plans`, so the server sends null legs.
    const own = new SqliteStore(join(dir, "legless.db"), { host: "mini" });
    try {
      seedPlanStore(own);
      for (const [id, label] of [["legless-step-00001", "Implement PR 1: the thing"], ["legless-bare-00001", "Implement the thing"]]) {
        seedSession(own, {
          sessionId: id, slug: OVERSTEP_SLUG, refs: 2, title: "keep going",
          startedAt: "2026-08-14T12:00:00.000Z", endedAt: "2026-08-14T13:00:00.000Z",
        });
        own.upsertText({
          sessionId: id, uuid: `${id}-u0`, kind: "user", project: "/Users/rune/source/private/claude-usage",
          timestamp: "2026-08-14T12:00:00.000Z", text: `execute plans/${OVERSTEP_SLUG}.mdx`,
        });
        seedDispatch(own, {
          sessionId: id, agentId: `${id}-a1`, at: "2026-08-14T12:10:00.000Z",
          type: "opus-implementer", description: label,
        });
      }
      const idx = new LivePlanIndex({ planDir: join(dir, "plans") });
      idx.refresh(own);
      const poll = idx.observeLive(own, ["legless-step-00001", "legless-bare-00001"]);
      const render = (sessionId: string) => {
        const plan = poll.strip(own, sessionId);
        expect(plan).toMatchObject({ slug: OVERSTEP_SLUG, leg: null, legs: null, handovers: null });
        paint(live([session({ sessionId, plan })]));
        return block(sessionId).querySelector<HTMLElement>(".live-plan")!;
      };
      const stepped = render("legless-step-00001");
      expect(stepped.querySelector<HTMLElement>(".live-plan-coord")!.textContent).toBe("PR 1 of 2");
      expect(stepped.title).toBe(
        "The third slated plan. Identified by this session's own opening prompt and the plan files it read, one ingest tick behind (a minute).",
      );
      // Nothing to coordinate: no coord cell, so no dangling `· ` separator.
      const bare = render("legless-bare-00001");
      expect(bare.querySelector(".live-plan-name")!.textContent).toBe(OVERSTEP_SLUG);
      expect(bare.querySelector(".live-plan-coord")).toBeNull();
    } finally {
      own.close();
    }
  });
});

// THE COPY AFFORDANCES on the session drill-down: the prompt rows, the
// opening-prompt card and the Handoff panel.
//
// Two things here are invisible in a screenshot and obvious in a click, which is
// the bar this file was created to clear.
//
// FIDELITY. The whole reason the buttons exist is that what lands on the
// clipboard must be the transcript's bytes — a resume prompt or a pasted stack
// trace that comes back reflowed is worse than no button. So these drive the
// real render functions and read back what was handed to `navigator.clipboard`,
// rather than asserting that a button is present.
//
// THE SUMMARY CLICK CONTRACT. A `<button>` inside a `<summary>` still toggles
// its `<details>` unless the handler preventDefaults — the rule `.prompt-locate`
// already held, now held in `copyButton` for every site at once. A copy that
// silently collapses the row the user was reading is exactly the kind of
// regression a rendered DOM test catches and a type-checker cannot.
describe("the prompt and handoff copy buttons", () => {
  let client: typeof import("../src/webclient");
  beforeAll(async () => {
    client = await import("../src/webclient");
  });

  /**
   * Drain the microtask queue past the button's own await chain (click →
   * `copyText` → the clipboard promise → the label swap). A fixed number of
   * `Promise.resolve()`s would be counting the awaits of code under test.
   */
  const settle = () => new Promise((r) => setTimeout(r, 0));

  /**
   * What the last click handed to the clipboard, or null if nothing did. A
   * BOX and not a bare `let`: the only writes happen inside a closure the
   * checker cannot follow, so it would narrow the variable to `null` and reject
   * every comparison against a string.
   */
  const clip: { text: string | null } = { text: null };
  beforeEach(() => {
    clip.text = null;
    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (t: string) => {
          clip.text = t;
        },
      },
    });
  });

  /**
   * The multi-line prompt every fidelity assertion below uses: tabs, a blank
   * line, trailing spaces on a line, and leading indent. Every one of those is
   * something a naive "read the rendered text back out" copy would destroy.
   */
  const RAW = "Fix the parser  \n\n\tkeep\tthis\tindent\n  and these two spaces";

  const prompt = (over: Record<string, unknown> = {}) => ({
    timestamp: "2026-08-25T10:00:00.000Z",
    text: RAW,
    kind: "prompt" as const,
    truncated: false,
    cost: null,
    ...over,
  });

  const payload = (over: Record<string, unknown> = {}) =>
    ({
      sessionId: "s1",
      generatedAt: "2026-08-25T11:00:00.000Z",
      available: true,
      truncation: { byBytes: false, byCount: false },
      filesMissing: 0,
      prompts: [prompt()],
      ...over,
    }) as any;

  test("a prompt row's copy button hands over the RAW text, byte for byte", async () => {
    const panel = client.renderPromptsPanel(payload());
    document.body.replaceChildren(panel);
    const btn = panel.querySelector<HTMLElement>(".prompt-copy")!;
    expect(btn).not.toBeNull();
    btn.click();
    await settle();
    expect(clip.text).toBe(RAW);
  });

  test("clicking it does NOT toggle the row it sits in", async () => {
    // Row 0 auto-opens when no opening card is above it, so drive the SECOND
    // row: a collapsed one, where a leaked toggle is unambiguous.
    const panel = client.renderPromptsPanel(payload({ prompts: [prompt(), prompt()] }));
    document.body.replaceChildren(panel);
    const rows = panel.querySelectorAll<HTMLDetailsElement>("details.prompt-row");
    expect(rows.length).toBe(2);
    expect(rows[1]!.open).toBe(false);
    rows[1]!.querySelector<HTMLElement>(".prompt-copy")!.click();
    await settle();
    expect(rows[1]!.open).toBe(false);
    expect(clip.text).toBe(RAW);
    // ...and the open row stays open, the same leak in the other direction.
    expect(rows[0]!.open).toBe(true);
    rows[0]!.querySelector<HTMLElement>(".prompt-copy")!.click();
    await settle();
    expect(rows[0]!.open).toBe(true);
  });

  test("a peer prompt is labelled with its sender in the row and on the opening card", () => {
    const peer = prompt({ kind: "peer", from: "muninn-a6" });
    const panel = client.renderPromptsPanel(payload({ prompts: [peer, prompt({ kind: "peer", from: null })] }));
    const pills = [...panel.querySelectorAll<HTMLElement>("details.prompt-row summary .pill")].map(
      (p) => [p.textContent, p.title],
    );
    const tip = "Sent by another Claude session, not typed";
    expect(pills).toEqual([
      ["from muninn-a6", tip],
      ["from another session", tip],
    ]);
    const label = client.openingPromptCard(peer as any, false).querySelector(".opening-label")!.textContent!;
    expect(label.startsWith("Opening prompt · from muninn-a6")).toBe(true);
    // A typed prompt carries neither.
    expect(client.renderPromptsPanel(payload()).querySelector("details.prompt-row summary .pill")).toBeNull();
    expect(
      client.openingPromptCard(prompt() as any, false).querySelector(".opening-label")!.textContent!,
    ).not.toContain("from ");
  });

  // THE CUT'S CAUSE IS NOT ALWAYS THE 100k CAP. `truncated` is also set by the
  // opencode reader when its byte budget stopped the read inside the prompt's
  // own message, and that prompt can be 40 characters long — so a sentence
  // naming 100k states a cause the payload never claimed. What every site may
  // say is the part that is true of both: the text is incomplete.
  test("the cut note names a read limit, not a character count it cannot vouch for", () => {
    const p = prompt({ truncated: true });
    const panel = client.renderPromptsPanel(payload({ prompts: [p] }));
    document.body.replaceChildren(panel);
    const row = panel.querySelector<HTMLElement>(".prompt-cut")!;
    expect(row.textContent).toBe("prompt text incomplete — cut by a read limit");
    const card = client.openingPromptCard(p as any, false);
    expect(card.querySelector<HTMLElement>(".opening-foot .sub")!.textContent).toBe(
      `${RAW.length} chars shown — cut by a read limit`,
    );
    // ...and the untruncated prompt still says nothing at all.
    const plain = client.renderPromptsPanel(payload());
    expect(plain.querySelector(".prompt-cut")).toBeNull();
    expect(
      client.openingPromptCard(prompt() as any, false).querySelector<HTMLElement>(
        ".opening-foot .sub",
      )!.textContent,
    ).toBe(`${RAW.length} chars`);
  });

  // COPY-WITH-WARNING, not disable. 100k chars is nearly always the whole of
  // what the reader came for, and a dead button leaves them with
  // select-all-inside-a-scrollbox. The label is where the cut is restated at the
  // moment of the click.
  test("a truncated prompt still copies, and says so in its label", async () => {
    const panel = client.renderPromptsPanel(payload({ prompts: [prompt({ truncated: true })] }));
    document.body.replaceChildren(panel);
    const btn = panel.querySelector<HTMLElement>(".prompt-copy")!;
    expect((btn as HTMLButtonElement).disabled).toBe(false);
    expect(btn.getAttribute("aria-label")).toBe("Copy prompt (incomplete — cut by a read limit)");
    expect(btn.getAttribute("title")).toContain("cut by a read limit");
    btn.click();
    await settle();
    expect(clip.text).toBe(RAW);
    expect(btn.textContent).toBe("copied (cut) ✓");
    // The feedback moves the aria-label with the visible text — a screen reader
    // reading the static one would announce that nothing happened.
    expect(btn.getAttribute("aria-label")).toBe("copied (cut) ✓");
  });

  test("an untruncated prompt's feedback is the plain one", async () => {
    const panel = client.renderPromptsPanel(payload());
    document.body.replaceChildren(panel);
    const btn = panel.querySelector<HTMLElement>(".prompt-copy")!;
    btn.click();
    await settle();
    expect(btn.textContent).toBe("copied ✓");
    expect(btn.classList.contains("copied")).toBe(true);
  });

  test("the opening-prompt card copies the same raw text", async () => {
    const opening = client.openingPrompt(payload())!;
    expect(opening).not.toBeNull();
    const card = client.openingPromptCard(opening, false);
    document.body.replaceChildren(card);
    const btn = card.querySelector<HTMLElement>(".opening-foot .copy-btn")!;
    expect(btn).not.toBeNull();
    btn.click();
    await settle();
    expect(clip.text).toBe(RAW);
  });

  // THE PLAIN-HTTP FALLBACK. The dashboard is browsed over http on a Tailscale
  // IP, which is not a secure context: `navigator.clipboard` is absent or its
  // promise rejects, and `copyText` falls through to the hidden textarea. What
  // this pins is that the fallback RUNS and that the button reports honestly
  // when even that fails — a silent "copied ✓" over a clipboard that never
  // received anything is the failure mode that matters.
  test("with no clipboard API the button falls back and still reports", async () => {
    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    const sel: { text: string | null } = { text: null };
    const doc = document as any;
    const prevExec = doc.execCommand;
    doc.execCommand = (cmd: string) => {
      if (cmd !== "copy") return false;
      // The textarea the fallback selects is the live document's — read what it
      // is holding, which is the only place the fidelity claim can be checked
      // on this path.
      const ta = document.querySelector<HTMLTextAreaElement>("textarea");
      sel.text = ta ? ta.value : null;
      return true;
    };
    try {
      const panel = client.renderPromptsPanel(payload());
      document.body.append(panel);
      const btn = panel.querySelector<HTMLElement>(".prompt-copy")!;
      btn.click();
      await settle();
      expect(sel.text).toBe(RAW);
      expect(btn.textContent).toBe("copied ✓");
    } finally {
      doc.execCommand = prevExec;
    }
  });

  test("a rejecting clipboard falls back too, and a failed fallback says so", async () => {
    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async () => {
          throw new Error("not a secure context");
        },
      },
    });
    const doc = document as any;
    const prevExec = doc.execCommand;
    doc.execCommand = () => false;
    try {
      const panel = client.renderPromptsPanel(payload());
      document.body.append(panel);
      const btn = panel.querySelector<HTMLElement>(".prompt-copy")!;
      btn.click();
      await settle();
      expect(btn.textContent).toBe("copy failed");
      expect(btn.getAttribute("aria-label")).toBe("copy failed");
    } finally {
      doc.execCommand = prevExec;
    }
  });
});

// The Handoff panel: present only when the session printed a fence, absent —
// with no placeholder — for the great majority that never ran the skill.
describe("the Handoff panel", () => {
  let client: typeof import("../src/webclient");
  beforeAll(async () => {
    client = await import("../src/webclient");
  });

  const HANDOFF = "Continue the round-7 work.\n\n\tstep one\n\tstep two  ";

  test("renders the prompt verbatim, as a text node", () => {
    const panel = client.renderHandoffPanel({
      sessionId: "s1",
      generatedAt: "2026-08-25T11:00:00.000Z",
      available: true,
      handoff: HANDOFF,
      timestamp: "2026-08-25T10:00:00.000Z",
    })!;
    expect(panel).not.toBeNull();
    expect(panel.querySelector("h2")!.textContent).toBe("Handoff prompt");
    const body = panel.querySelector<HTMLElement>(".handoff-body")!;
    expect(body.textContent).toBe(HANDOFF);
    // Untrusted transcript content: one text node, no parsed markup.
    expect(body.childNodes.length).toBe(1);
    expect(body.childNodes[0]!.nodeType).toBe(3);
  });

  // The transcript is untrusted input and this panel prints it at full width —
  // the one place a `<script>` in a resume prompt would land.
  test("markup in the prompt is text, not DOM", () => {
    const evil = "<img src=x onerror=alert(1)>\n<script>boom()</script>";
    const panel = client.renderHandoffPanel({
      sessionId: "s1",
      generatedAt: "",
      available: true,
      handoff: evil,
    })!;
    const body = panel.querySelector<HTMLElement>(".handoff-body")!;
    expect(body.textContent).toBe(evil);
    expect(body.querySelector("img")).toBeNull();
    expect(body.querySelector("script")).toBeNull();
  });

  test("copies the prompt exactly", async () => {
    const clip: { text: string | null } = { text: null };
    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (t: string) => {
          clip.text = t;
        },
      },
    });
    const panel = client.renderHandoffPanel({
      sessionId: "s1",
      generatedAt: "",
      available: true,
      handoff: HANDOFF,
    })!;
    document.body.replaceChildren(panel);
    panel.querySelector<HTMLElement>(".panel-head .copy-btn")!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(clip.text).toBe(HANDOFF);
  });

  // A POSSIBLY-STALE HIT WARNS. `truncation.byBytes` / `filesMissing` on the
  // SUCCESS branch mean a newer transcript file was cut short or missing, so a
  // later checkpoint may exist above what the scan read.
  test("a hit from an incomplete read carries a warning line", () => {
    const withWarn = (over: Record<string, unknown>) =>
      client.renderHandoffPanel({
        sessionId: "s1",
        generatedAt: "",
        available: true,
        handoff: HANDOFF,
        ...over,
      } as any)!.querySelector(".warn");
    expect(withWarn({ truncation: { byBytes: true } })?.textContent).toContain("newer transcript");
    expect(withWarn({ filesMissing: 1 })?.textContent).toContain("newer transcript");
    // ...and a complete read stays quiet, or the warning means nothing.
    expect(withWarn({ truncation: { byBytes: false }, filesMissing: 0 })).toBeNull();
    expect(withWarn({})).toBeNull();
  });

  // NO PANEL, NO PLACEHOLDER. Most sessions never run /checkpoint-handoff, and
  // a panel that appears on every one of them to say nothing is noise.
  test("no fence means no panel at all", () => {
    for (const p of [
      { available: false, reason: "no-handoff" },
      { available: false, reason: "file-missing" },
      { available: true },
      { available: true, handoff: "" },
      { available: true, handoff: "   \n\t" },
    ]) {
      expect(
        client.renderHandoffPanel({ sessionId: "s1", generatedAt: "", ...p } as any),
      ).toBeNull();
    }
  });

  // WHO RAN IT. "Did I already paste this?" is the panel's most-asked question,
  // so the answer is always on the panel: a link per run, or "not run yet".
  test("lists the sessions that ran the handoff, each a link", () => {
    const panel = client.renderHandoffPanel({
      sessionId: "s1",
      generatedAt: "",
      available: true,
      handoff: HANDOFF,
      ranBy: [
        { sessionId: "run-a", at: "2026-08-25T12:00:00.000Z", host: "mini" },
        { sessionId: "run/b", at: "2026-08-26T09:30:00.000Z", host: "macpro" },
      ],
    })!;
    const line = panel.querySelector<HTMLElement>(".handoff-runs")!;
    const links = Array.from(line.querySelectorAll<HTMLAnchorElement>("a.handoff-run"));
    expect(links.length).toBe(2);
    expect(links[0]!.getAttribute("href")).toBe("#/session/run-a");
    // Session ids are URL-encoded into the hash, as every other session link is.
    expect(links[1]!.getAttribute("href")).toBe("#/session/run%2Fb");
    expect(links[0]!.textContent).toContain("on mini");
    expect(links[1]!.textContent).toContain("on macpro");
    expect(line.textContent).toMatch(/^run .* · and /);
    // The runs line sits ABOVE the prompt body, with the other summary lines.
    expect(line.compareDocumentPosition(panel.querySelector(".handoff-body")!) & 4).toBe(4);
  });

  test("says so when no session ran it", () => {
    const line = client
      .renderHandoffPanel({ sessionId: "s1", generatedAt: "", available: true, handoff: HANDOFF, ranBy: [] })!
      .querySelector<HTMLElement>(".handoff-runs")!;
    expect(line.textContent).toContain("not run yet");
    expect(line.querySelector("a")).toBeNull();
    // An envelope from before the field existed reads the same way.
    const old = client
      .renderHandoffPanel({ sessionId: "s1", generatedAt: "", available: true, handoff: HANDOFF })!
      .querySelector<HTMLElement>(".handoff-runs")!;
    expect(old.textContent).toContain("not run yet");
  });
});

// --- the opencode monthly budget card ----------------------------------------
//
// Driven through the REAL `renderLimits` for the reason the Codex describe
// above gives: the card is WIRING — a payload field, a slot in the placeholder
// grid, the strip's default-open and the panel's `data-provider` stamp — and a
// test that called `limitCard` directly would leave every one of those
// deletable with the suite green.
describe("the provider switch's other side draws a budget gauge", () => {
  let client: typeof import("../src/webclient");
  // The card builder and its label live in `limitspanel.ts` (it touches no
  // module state, so `webclient.ts`'s own seam puts it there); the panel that
  // places it is `renderLimits`. Both are dynamic imports for the same reason
  // every other describe in this file uses them — happy-dom is registered here.
  let OPENCODE_BUDGET_LABEL: string;
  beforeAll(async () => {
    client = await import("../src/webclient");
    ({ OPENCODE_BUDGET_LABEL } = await import("../src/limitspanel"));
  });

  const NOW = Date.parse("2026-09-16T12:00:00.000Z");
  const HOUR = 3_600_000;

  /** The `/api/limits` envelope with (or without) an opencode budget block. */
  function limitsWith(budget: Limits["opencodeBudget"]): Limits {
    return {
      codex: null,
      opencodeBudget: budget,
      snapshot: null,
      fable: { windowStart: new Date(NOW).toISOString(), alignedToLimit: true },
    } as unknown as Limits;
  }

  /** $50 of a $400 month, half the month elapsed — the ordinary reading. */
  const BUDGET = {
    budgetUSD: 400,
    spentUSD: 50,
    totalTokens: 2_000_000,
    usedPercentage: 12.5,
    remainingUSD: 350,
    // A UTC RENDERING OF A LOCAL MIDNIGHT, which east of UTC is the previous
    // month's last day — the real shape `buildOpencodeBudget` emits, and the one
    // the first draft's fixture papered over by using a UTC midnight.
    windowStart: "2026-08-31T22:00:00.000Z",
    windowEnd: "2026-09-30T22:00:00.000Z",
    windowStartDate: "2026-09-01",
    elapsedFraction: 0.5,
    resetsInSeconds: 15 * 86_400,
    pace: {
      elapsedSeconds: 15 * 86_400,
      elapsedFraction: 0.5,
      remainingSeconds: 15 * 86_400,
      avgPctPerHour: 0.0347,
      allowancePctPerHour: 0.243,
      recentPctPerHour: 0.05,
      basis: "recent",
      projectedEndPercentage: 30.5,
      averageProjectedEndPercentage: 25,
      exhaustsInSeconds: null,
      status: "ok",
      allowanceUSDPerHour: 0.97,
      recentUSDPerHour: 0.2,
      allowanceTokensPerHour: null,
      recentTokensPerHour: null,
      projection: null,
    },
  } as NonNullable<Limits["opencodeBudget"]>;

  const labels = (panel: HTMLElement) =>
    [...panel.querySelectorAll<HTMLElement>(".limit-label")].map((n) => n.textContent);
  // BY THE EXPORTED CONST, not a second spelling of the string. `cardLabel`
  // uses this text as the card's identity across a rebuild, so a test that
  // respells it cannot notice the two drifting apart.
  const budgetCard = (panel: HTMLElement) =>
    [...panel.querySelectorAll<HTMLElement>(".limit-card")].find(
      (c) => c.querySelector(".limit-label")?.textContent === OPENCODE_BUDGET_LABEL,
    )!;

  test("a seat reading adds a line naming the gap and the reading", () => {
    const panel = client.renderLimits(
      limitsWith({
        ...BUDGET,
        spentUSD: 64,
        measuredUSD: 50,
        reported: { usd: 64, at: new Date(Date.now() - 3 * HOUR).toISOString(), gapUSD: 14 },
      }),
      null,
      "opencode",
    ) as HTMLElement;
    const text = budgetCard(panel).textContent;
    expect(text).toContain("incl. +$14.00 outside opencode");
    expect(text).toContain("seat read $64.00 3h ago");
    expect(budgetCard(panel).title).toContain("seat's own reading");
    // No reading, no line.
    const plain = client.renderLimits(limitsWith(BUDGET), null, "opencode") as HTMLElement;
    expect(budgetCard(plain).textContent).not.toContain("outside opencode");
    expect(budgetCard(plain).title).not.toContain("seat's own reading");
  });

  // A reading under the fold is not negative spend outside opencode; it
  // corrects opencode's list-price estimate down.
  test("a seat reading under the fold reads as a correction", () => {
    const panel = client.renderLimits(
      limitsWith({
        ...BUDGET,
        spentUSD: 45,
        measuredUSD: 50,
        reported: { usd: 45, at: new Date(Date.now() - 3 * HOUR).toISOString(), gapUSD: -5 },
      }),
      null,
      "opencode",
    ) as HTMLElement;
    const text = budgetCard(panel).textContent;
    expect(text).toContain("incl. −$5.00 correction to the seat's figure");
    expect(text).not.toContain("outside opencode");
  });

  test("the first slot becomes a gauge and the other two keep their n/a", () => {
    const panel = client.renderLimits(limitsWith(BUDGET), null, "opencode") as HTMLElement;
    // THE PANEL SET DOES NOT CHANGE, which is the switch's own rule: three
    // slots under both providers, whatever is in them.
    // THE GAUGE TAKES FABLE'S SLOT. The two real quota windows keep theirs, so
    // the sentence under the panel ("the 5-hour and weekly windows are Claude
    // Code's own quota") names cards that are actually on screen. A gauge in
    // slot 0 displaced `5-hour session` and left that sentence lying.
    expect(labels(panel)).toEqual([
      "5-hour session",
      "Copilot · monthly",
      "Weekly · all models",
    ]);
    expect(labels(panel)).not.toContain("Fable 5 weekly");
    const card = budgetCard(panel);
    expect(card.querySelector(".limit-pct")?.textContent).toContain("13");
    expect(card.querySelector(".limit-fill")).not.toBeNull();
    expect(card.textContent).toContain("$50.00 of $400.00");
    expect(card.textContent).toContain("$350.00 left");
    // The other two are placeholders, and carry the marker the strip and the
    // open-state carry both read.
    const others = [...panel.querySelectorAll<HTMLElement>(".limit-card")].filter(
      (c) => c !== card,
    );
    for (const c of others) {
      expect(c.querySelector(".limit-pct")?.textContent).toBe("n/a");
      expect(c.classList.contains("limit-card-na")).toBe(true);
    }
    expect(card.classList.contains("limit-card-na")).toBe(false);
    // ...AND THE PLACEHOLDERS ARE NOT ROWS OF THE PHONE STRIP. The grid is
    // wired for the one card that opens, so the chevron and the tap target both
    // stop at the marker: a chevron over the word "n/a" promises something to
    // open, and a tap that sets `data-open` on a placeholder writes a choice the
    // reader never made into the record the next paint reads back.
    expect(card.querySelector(".limit-chev")).not.toBeNull();
    for (const c of others) expect(c.querySelector(".limit-chev")).toBeNull();
    const na = others[0]!;
    na.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    expect(na.hasAttribute("data-open")).toBe(false);
    // The real card still takes its tap, so the assertion above is about the
    // marker and not about a listener that was never attached.
    card.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    expect(card.hasAttribute("data-open")).toBe(false); // it started open; one tap closes it
    card.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    expect(card.hasAttribute("data-open")).toBe(true);
  });

  test("with no budget configured the panel is exactly what it was", () => {
    const panel = client.renderLimits(limitsWith(null), null, "opencode") as HTMLElement;
    expect(labels(panel)).toEqual([
      "5-hour session",
      "Fable 5 weekly",
      "Weekly · all models",
    ]);
    for (const c of panel.querySelectorAll(".limit-card")) {
      expect(c.querySelector(".limit-pct")?.textContent).toBe("n/a");
    }
    // No chevrons: three placeholders are not a strip, and a tap target over
    // the word "n/a" opens nothing.
    expect(panel.querySelector(".limit-chev")).toBeNull();
    expect(panel.textContent).toContain("nothing is reported rather than something estimated");
  });

  // A payload from a server older than the field carries no key at all, which
  // must read as "no budget" and not throw on the way to the placeholder branch.
  test("a payload without the field reads as no budget", () => {
    const l = { codex: null, snapshot: null, fable: {} } as unknown as Limits;
    const panel = client.renderLimits(l, null, "opencode") as HTMLElement;
    expect(labels(panel)[0]).toBe("5-hour session");
  });

  test("the tick, the ghost and the verdict come from the pace block", () => {
    const card = budgetCard(client.renderLimits(limitsWith(BUDGET), null, "opencode") as HTMLElement);
    // Half the month gone: the even-burn mark sits at 50%. From top-level
    // `elapsedFraction`, not from `pace` — pinned by the pace-less case below.
    expect(card.querySelector<HTMLElement>(".limit-tick")!.style.left).toBe("50%");
    // 13% used projected to land at 31% — a ghost from the fill to there.
    expect(card.querySelector<HTMLElement>(".limit-proj")!.style.left).toBe("13%");
    expect(card.textContent).toContain("lands ~31% at reset");
    expect(card.querySelector(".pace-pill")?.textContent).toBe("on pace");
    // The corner counts down to the 1st, not to a weekly reset.
    expect(card.querySelector(".limit-reset")?.textContent).toContain("resets");
  });

  // The gauge is deliberately unclamped: a bar pinned at 100 cannot be told
  // apart from a month that landed exactly on its allowance, and the wording
  // has to stop saying "left" once there is none.
  test("past the cap it reads over 100% and says how far over", () => {
    const over = {
      ...BUDGET,
      spentUSD: 460,
      usedPercentage: 115,
      remainingUSD: -60,
      pace: { ...BUDGET.pace!, projectedEndPercentage: 130, status: "over" as const, exhaustsInSeconds: 0 },
    };
    const card = budgetCard(client.renderLimits(limitsWith(over), null, "opencode") as HTMLElement);
    expect(card.querySelector(".limit-pct")?.textContent).toContain("115");
    expect(card.textContent).toContain("$60.00 over");
    expect(card.textContent).not.toContain("left");
    // The fill is clamped to the track even though the number is not.
    expect(card.querySelector<HTMLElement>(".limit-fill")!.style.width).toBe("100%");
    // ALREADY EMPTY, not "empty in now". `computePace` pins `exhaustsInSeconds`
    // to 0 once the gauge reaches 100, and `formatCountdown(0)` is the word
    // "now", so the general branch composed "empty in now" — a routine reading
    // on this card, whose percentage is deliberately unclamped.
    expect(card.textContent).toContain("already empty");
    expect(card.textContent).not.toContain("empty in now");
  });

  // The hover names the LOCAL month start. `windowStart` is a UTC rendering of
  // a local midnight, so slicing it — which the first draft did — labels the
  // September window "since 2026-08-31" and claims a 39-day fold.
  test("the hover dates the fold from windowStartDate, not the ISO instant", () => {
    const card = budgetCard(client.renderLimits(limitsWith(BUDGET), null, "opencode") as HTMLElement);
    const title = card.getAttribute("title") ?? "";
    expect(title).toContain("since 2026-09-01");
    expect(title).not.toContain("2026-08-31");
    expect(title).toContain("list price");
  });

  // THE FIRST 48 HOURS OF A MONTH ship `pace: null` — the common case on the
  // 1st and 2nd, not an error state. What must survive it is everything that is
  // a POSITION rather than a forecast: the gauge, the spend line and the
  // even-burn tick. Only the ghost and the verdict wait.
  //
  // The tick is the load-bearing half. It reads top-level `elapsedFraction`
  // precisely so it does not vanish with `pace`; a card that took it from
  // `pace.elapsedFraction` would leave the reader, for two days, with a
  // percentage and nothing to judge it against.
  test("without a pace block the gauge, the spend line and the tick still draw", () => {
    const card = budgetCard(
      client.renderLimits(limitsWith({ ...BUDGET, pace: null }), null, "opencode") as HTMLElement,
    );
    expect(card.querySelector(".limit-pct")?.textContent).toContain("13");
    expect(card.textContent).toContain("$50.00 of $400.00");
    expect(card.querySelector<HTMLElement>(".limit-tick")!.style.left).toBe("50%");
    // ...and the two forecasts are the things that are gone.
    expect(card.querySelector(".limit-proj")).toBeNull();
    expect(card.querySelector(".pace-pill")).toBeNull();
    expect(card.textContent).not.toContain("at reset");
  });

  // THE CARRY STOPS AT THE SWITCH. Both panels now hold a real card, so
  // `carriedOpenCards` no longer short-circuits on an all-placeholder panel —
  // and the two sides draw different labels, so a set carried across the flip
  // names nothing on the panel being built and every card comes back collapsed.
  test("the phone strip's open state does not cross the provider switch", () => {
    const opencode = client.renderLimits(limitsWith(BUDGET), null, "opencode") as HTMLElement;
    expect(opencode.getAttribute("data-provider")).toBe("opencode");
    // The budget card is the one the first paint opens.
    expect(
      [...opencode.querySelectorAll<HTMLElement>(".limit-card[data-open]")].map(
        (c) => c.querySelector(".limit-label")?.textContent,
      ),
    ).toEqual([OPENCODE_BUDGET_LABEL]);
    // Put it on screen, then draw the Claude panel against it. Without the
    // provider check the carried set is `["Copilot · monthly"]`, which matches
    // no Claude card and leaves the whole strip shut.
    document.body.append(opencode);
    try {
      const claude = client.renderLimits(
        {
          codex: null,
          opencodeBudget: null,
          snapshot: {
            host: "mini",
            capturedAt: new Date(NOW - 60_000).toISOString(),
            ageSeconds: 60,
            stale: false,
            modelId: "claude-opus-5",
            modelDisplay: "Opus 5",
            fiveHour: null,
            sevenDay: {
              usedPercentage: 40,
              usedPercentageFine: null,
              resetsAt: Math.round((NOW + 48 * HOUR) / 1000),
              resetsInSeconds: 48 * 3600,
              windowStartSec: Math.round((NOW - 120 * HOUR) / 1000),
              estimate: null,
              pace: null,
            },
          },
          fable: { windowStart: new Date(NOW).toISOString(), alignedToLimit: true },
        } as unknown as Limits,
        null,
        "claude",
      ) as HTMLElement;
      expect(claude.getAttribute("data-provider")).toBe("claude");
      expect(
        [...claude.querySelectorAll<HTMLElement>(".limit-card[data-open]")].map(
          (c) => c.querySelector(".limit-label")?.textContent,
        ),
      ).toEqual(["Weekly · all models"]);
    } finally {
      opencode.remove();
    }
  });
});
