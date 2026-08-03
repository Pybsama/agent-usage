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

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

import {
  LIVE_AGENT_EXPANDED_MAX,
  LIVE_AGENT_ROW_MAX,
  liveAgentsExpanded,
  liveAttachUrl,
  liveFoldOpen,
  liveTreeOpen,
  renderLivePanel,
  setLiveRepaint,
  swapLivePanel,
  type Live,
  type LiveAgentRow,
  type LiveSession,
} from "../src/liveview";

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
    expect(only.querySelector(".live-kids")).toBeNull();
    // The tool tail stays on the parent line when there is no tree to move it to.
    expect(only.querySelector(".live-parent .live-tool")?.textContent).toBe("Readsrc/x.ts");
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

  test("the session's own tool tail moves to a main-loop row when it has agents", () => {
    paint(
      live([
        session({
          sessionId: "s1",
          toolName: "Bash",
          toolSummary: "bun test",
          agents: [agent({ agentId: "ag-1" })],
        }),
      ]),
    );
    const b = block("s1");
    expect(b.querySelector(".live-parent .live-tool")).toBeNull();
    expect(b.querySelector(".live-krow.main .live-tool")?.textContent).toBe("Bashbun test");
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
    expect(block("s1").querySelector(".live-krow.main .live-tool")?.textContent).toBe(
      "Bashbun test",
    );

    const second = poll(first, withTail(null)); // between tool calls
    expect(rows()).toBe(3);
    const main = block("s1").querySelector<HTMLElement>(".live-krow.main")!;
    expect(main).not.toBeNull();
    // The row is fixed; only its tail cell goes quiet.
    expect(main.querySelector(".live-tool.idle")).not.toBeNull();
    // Still the session's own line, still clickable as one.
    click(main);
    expect(location.hash).toBe("#/session/s1");

    poll(second, withTail("Read"));
    expect(rows()).toBe(3);
    expect(block("s1").querySelector(".live-krow.main .live-tool")?.textContent).toBe(
      "Readbun test",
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
    expect(running.querySelector(".live-tool")?.textContent).toBe("Grepphase(");
    expect(finished.querySelector(".live-tool")).toBeNull();
    // Kept as what it is — the last thing that agent was seen doing.
    expect(finished.title).toContain("last tool call: Edit src/x.ts");
  });

  test("a prompt-authored tool summary is TEXT, never markup", () => {
    paint(
      live([
        session({
          sessionId: "s1",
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
    expect(row.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  test("a folded ghost stays one line and keeps its tail on the parent row", () => {
    const ghost = session({
      sessionId: "old",
      state: "idle",
      // Quiet for two hours: over IDLE_FOLD_MS, so it folds.
      lastActiveAtMs: NOW_MS - 2 * 60 * 60_000,
      stateSinceIso: new Date(NOW_MS - 2 * 60 * 60_000).toISOString(),
      toolName: "Bash",
      toolSummary: "sleep 1",
      agents: [agent({ agentId: "ag-1" })],
    });
    paint(live([session({ sessionId: "s1" }), ghost]));
    const b = block("old");
    expect(b.closest("details.live-fold")).not.toBeNull();
    expect(b.querySelector(".live-kids")).toBeNull();
    expect(b.querySelector(".live-parent .live-tool")?.textContent).toBe("Bashsleep 1");
  });
});

// --- the rail ----------------------------------------------------------------

describe("the four-column rail", () => {
  test("every rail on the panel has exactly four cells, parent and child alike", () => {
    // The alignment invariant, and the only part of it a DOM test can hold: the
    // tracks are fixed in CSS, so a parent's cost and a child's cost share an x
    // for as long as both rails have the same number of cells and the cost is
    // the first of them. A child that emitted its cost ALONE would render it in
    // the burn column of the row above it.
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
    // loop row's four cells are all empty — it carries no figures — but a row
    // with no rail has no right boundary either, and its tool tail ran the full
    // width of the panel straight through the four money columns.
    expect(rails.length).toBe(4);
    for (const r of rails) expect(r.childElementCount).toBe(4);
    // The cost is cell ONE on every rail that carries one.
    for (const r of rails) {
      const first = r.firstElementChild!;
      expect(first.textContent === "" || first.classList.contains("live-cost")).toBe(true);
    }
    // A child fills only that cell; the other three stay empty rather than
    // letting its cost slide left into a column it does not belong in.
    const kid = document.querySelector<HTMLElement>('[data-agent="ag-1"] .live-rail')!;
    expect([...kid.children].map((c) => c.textContent)).toEqual(["$0.42", "", "", ""]);
  });

  test("the main loop row draws a rail too, and every cell of it is empty", () => {
    // The one row on the panel that had none. Its tool tail is `flex: 1 1 auto`,
    // so with nothing to its right it ran the full width of the panel and
    // crossed under the four money columns of every row above and below it.
    paint(
      live([session({ sessionId: "s1", toolName: "Bash", agents: [agent({ agentId: "ag-1" })] })]),
    );
    const main = block("s1").querySelector<HTMLElement>("[data-parent-row].live-krow")!;
    const rail = main.querySelector<HTMLElement>(".live-rail")!;
    expect(rail.childElementCount).toBe(4);
    expect(rail.textContent).toBe("");
    // And it is the LAST thing on the row — the tail's right boundary, not a
    // cell wedged in front of it.
    expect(main.lastElementChild).toBe(rail);
  });

  test("a session missing every figure still emits four cells", () => {
    // Otherwise the first row of the night — no cost, no burn, no context — is
    // the one that shifts the column for everything under it.
    paint(live([session({ sessionId: "s1", sessionCostUSD: null, burnPerHour: null })]));
    const rail = block("s1").querySelector<HTMLElement>(".live-rail")!;
    expect(rail.childElementCount).toBe(4);
    expect(rail.textContent).toBe("");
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

  test("the waiting session's own message, and the tool tail", () => {
    paint(
      live([
        session({
          sessionId: "s1",
          state: "needs-attention",
          attentionMessage: "Claude needs your permission to use Bash",
          toolName: "Bash",
          toolSummary: "rm -rf /",
        }),
      ]),
    );
    const m = marks("s1");
    expect(m.querySelector(".live-attn-msg")?.textContent).toBe(
      "Claude needs your permission to use Bash",
    );
    expect(m.querySelector(".live-tool")?.textContent).toBe("Bashrm -rf /");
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
          toolName: "Bash",
          toolSummary: "bun test",
        }),
      ]),
    );
    const kids = [...marks("s1").children].map((c) => c.className);
    expect(kids[0]).toBe("pill warn-pill");
    expect(kids).toEqual(["pill warn-pill", "live-infer", "live-tool"]);
  });

  test("the markers sit AFTER the age, which is what they qualify", () => {
    // They used to be appended before it ("· inferred idle 4m") because the age
    // element was built early and appended late to one flat flex row.
    paint(live([session({ sessionId: "s1", state: "idle", inferred: true })]));
    const row = block("s1").querySelector<HTMLElement>(".live-parent")!;
    const order = [...row.children].map((c) => c.className);
    expect(order).toEqual(["live-main", "live-marks", "live-rail"]);
    expect(row.querySelector(".live-main")!.lastElementChild!.classList.contains("live-age")).toBe(
      true,
    );
  });
});

// --- the capped cells on the parent line -------------------------------------

describe("the project name is capped, and says so in its tooltip", () => {
  // The cell is nowrap and `flex: 0 0 auto` — it neither wraps nor shrinks — so
  // an uncapped one took unbounded width straight off the title beside it
  // (`meadow-contribution-beregning` measured 190px). The ceiling is in CSS;
  // what this file can hold is that nothing is LOST to it.
  test("the full path is the tooltip, whatever the label got cut to", () => {
    paint(
      live([
        session({
          sessionId: "s1",
          project: "/Users/rune/source/acme/meadow-contribution-beregning",
        }),
      ]),
    );
    const p = block("s1").querySelector<HTMLElement>(".live-proj")!;
    expect(p.textContent).toBe("meadow-contribution-beregning");
    expect(p.title).toBe("/Users/rune/source/acme/meadow-contribution-beregning");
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
    expect(block("s1").querySelector(".live-kids")).toBeNull(); // still collapsed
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
    expect(block("s1").querySelector(".live-krow")).toBeNull();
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
    live([session({ sessionId: "s1", toolName: "Bash", toolSummary: "bun test", agents })]);

  test("a click collapses the block, and the choice is remembered as FALSE", () => {
    const first = paint(busy());
    expect(agentIds(block("s1")).length).toBe(3);

    click(twisty("s1")!);
    // `false`, not "absent": absent would mean untouched, and this session has a
    // running agent, so the default would re-open it on the very next render.
    expect(liveTreeOpen.get("s1")).toBe(false);

    // The same payload, re-rendered: still collapsed.
    poll(first, busy());
    expect(block("s1").querySelectorAll(".live-krow").length).toBe(0);
    expect(twisty("s1")!.dataset.twisty).toBe("closed");
  });

  test("a collapsed block with a RUNNING agent survives two poll swaps", () => {
    // The acceptance line, and the reason this state is a Map rather than a Set.
    // With membership-only state the reader's click would be undone by the poll
    // four times a minute on exactly the sessions worth collapsing.
    const first = paint(busy());
    click(twisty("s1")!);

    const second = poll(first, busy());
    expect(block("s1").querySelectorAll(".live-krow").length).toBe(0);
    const third = poll(second, busy());
    expect(block("s1").querySelectorAll(".live-krow").length).toBe(0);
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
    expect(twisty("s1")!.dataset.twistyDefault).toBe("closed");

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
    expect(chip.textContent).toBe("3 agents · 2 running");
    // Accented while anything is still running…
    expect(chip.classList.contains("idle")).toBe(false);
    // The chip is a status indicator, not a second control: clicking it opens
    // the session like the rest of the line it sits on.
    click(chip);
    expect(location.hash).toBe("#/session/s1");

    // …and muted once nothing is.
    poll(first, busy([finished("d-1"), finished("d-2")]));
    const done = block("s1").querySelector<HTMLElement>(".live-agents-sum")!;
    expect(done.textContent).toBe("2 agents · 0 running");
    expect(done.classList.contains("idle")).toBe(true);
  });

  test("a collapsed block renders like a session with no agents, plus the chip", () => {
    const first = paint(busy());
    expect(block("s1").querySelector(".live-parent .live-tool")).toBeNull();

    click(twisty("s1")!);
    poll(first, busy());
    const b = block("s1");
    expect(b.querySelectorAll(".live-krow").length).toBe(0); // no main loop, no agents
    expect(b.querySelector(".live-kids")).toBeNull();
    // The tool tail comes back to the parent line it left when the tree opened.
    expect(b.querySelector(".live-parent .live-tool")?.textContent).toBe("Bashbun test");
    // The rail is untouched: still one four-cell rail, still last on the row.
    const rails = [...b.querySelectorAll(".live-rail")];
    expect(rails.length).toBe(1);
    expect(rails[0]!.childElementCount).toBe(4);
    expect(b.querySelector<HTMLElement>(".live-parent")!.lastElementChild).toBe(rails[0]!);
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
    // subagent) rendered indented under `meadow-e2e-tests` (none), two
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

  test("the slot is not a control: no data-twisty, no glyph, aria-hidden", () => {
    // `data-twisty` is what the block's handler and every test above read as
    // "there is a tree here". A slot that carried it would be a control that
    // toggles nothing, and `twisty()` would start matching treeless blocks.
    paint(live([session({ sessionId: "flat", toolName: "Read" })]));
    const slot = gutter("flat")!;
    expect(slot.dataset.twisty).toBeUndefined();
    expect(slot.dataset.twistyDefault).toBeUndefined();
    expect(slot.textContent).toBe("");
    expect(slot.getAttribute("aria-hidden")).toBe("true");
    expect(slot.title).toBe("");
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
    expect(a.textContent).toBe("attach");
    expect(a.closest(".live-main")).not.toBeNull();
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
    // Everything the chip must outlive is behind it: the model pill and the age.
    expect(kids.indexOf("live-attach")).toBeLessThan(kids.indexOf("live-age"));
    expect(kids.indexOf("live-attach")).toBeLessThan(kids.indexOf("pill"));
    // And it is NOT the cell's last child, which is the arrangement that failed.
    expect(main.lastElementChild!.classList.contains("live-attach")).toBe(false);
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
  };

  let client: typeof import("../src/webclient");
  /** What the document and the timer count looked like the instant after the import. */
  let bodyAtImport = -1;
  let intervalsAtImport = -1;
  /** Whatever the module's `#app` guard said on its way past. */
  const warnsAtImport: string[] = [];
  let intervals = 0;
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
      const url = new URL(String(input), "http://localhost:8787/");
      const body = API[url.pathname];
      if (body === undefined) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch;
    // Counted, not stubbed: the timers `mount()` installs are the real ones, and
    // they are cleared in `afterAll` so a 10s poll cannot outlive the file.
    globalThis.setInterval = ((fn: TimerHandler, ms?: number, ...rest: unknown[]) => {
      intervals++;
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
});

// --- the weekly gauge's burn-up chart ----------------------------------------
//
// The chart replaces the weekly card's bar, so its one non-negotiable property
// is that it cannot contradict the number printed above it. It is drawn from
// COST (per-message, with timestamps) while the gauge reads a limit PERCENTAGE
// off the status line — two different currencies — and the only thing keeping
// them honest is the scaling in `weeklyWhenChart`, which is invisible in a
// screenshot and would stay invisible while drifting. Hence a test that reads
// the curve's head back out of the path data and compares it to the gauge.
describe("weeklyWhenChart", () => {
  let client: typeof import("../src/webclient");
  beforeAll(async () => {
    client = await import("../src/webclient");
  });

  const START = Date.parse("2026-07-28T10:00:00.000Z");
  const RESET = Date.parse("2026-08-04T10:00:00.000Z");
  const NOW = Date.parse("2026-08-03T18:00:00.000Z");
  const BUCKET_MIN = 180;

  /** A weekly series whose per-bucket costs are exactly `costs`, oldest first. */
  function seriesOf(costs: number[]): Parameters<typeof client.weeklyWhenChart>[0] {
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
    } as Parameters<typeof client.weeklyWhenChart>[0];
  }

  function windowOf(usedPercentage: number): Parameters<typeof client.weeklyWhenChart>[1] {
    return {
      usedPercentage,
      resetsAt: Math.floor(RESET / 1000),
      resetsInSeconds: Math.floor((RESET - NOW) / 1000),
      estimate: null,
      pace: null,
    } as Parameters<typeof client.weeklyWhenChart>[1];
  }

  /** The curve is the only stroked, unfilled path; read its last point back. */
  function headPct(node: Node): number {
    const line = (node as HTMLElement).querySelector<SVGPathElement>('path[fill="none"]')!;
    const pts = line.getAttribute("d")!.split(/[ML]/).filter(Boolean);
    const y = Number(pts[pts.length - 1]!.trim().split(/\s+/)[1]);
    const plotH = client.WHEN_H - client.WHEN_TOP_PAD;
    return ((client.WHEN_H - y) / plotH) * 100;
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
        const node = client.weeklyWhenChart(seriesOf(costs), windowOf(used))!;
        expect(node).not.toBeNull();
        expect(headPct(node)).toBeCloseTo(used, 5);
      }
    }
  });

  test("falls back to the bar when there is no shape worth drawing", () => {
    // Each of these is a card that must still render — as the plain bar it has
    // always been. A chart is an extra; a gauge that vanishes is a regression.
    expect(client.weeklyWhenChart(null, windowOf(50))).toBeNull();
    expect(client.weeklyWhenChart(seriesOf([]), windowOf(50))).toBeNull();
    expect(client.weeklyWhenChart(seriesOf([0, 0, 0]), windowOf(0))).toBeNull();
    // A reset that has already passed (a stale snapshot the roll-forward has not
    // caught) would put the window's right edge left of its left edge.
    const past = { ...windowOf(50), resetsAt: Math.floor(START / 1000) - 60 };
    expect(client.weeklyWhenChart(seriesOf([1, 2, 3]), past)).toBeNull();
  });

  test("the weekday cells are sized to each day's real share of the window", () => {
    // The window is reset-to-reset, so its first and last days are PARTIAL —
    // equal cells drift off the midnight gridlines drawn beside them. The grows
    // are fractions of the window and so must sum to 1, and the two edge days
    // must be strictly smaller than a whole one.
    const node = client.weeklyWhenChart(seriesOf([5, 5, 5, 5, 5, 5, 5, 5]), windowOf(60))!;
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
describe("weeklyWhenChart edge geometry", () => {
  let client: typeof import("../src/webclient");
  beforeAll(async () => {
    client = await import("../src/webclient");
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
    const w = {
      usedPercentage: 80,
      resetsAt: Math.floor(opts.resetMs / 1000),
      resetsInSeconds: Math.floor((opts.resetMs - opts.nowMs) / 1000),
      estimate: null,
      pace:
        opts.projected === undefined
          ? null
          : ({ projectedEndPercentage: opts.projected } as never),
    };
    return client.weeklyWhenChart(
      series as Parameters<typeof client.weeklyWhenChart>[0],
      w as Parameters<typeof client.weeklyWhenChart>[1],
    ) as HTMLElement;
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
