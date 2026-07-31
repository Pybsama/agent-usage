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
// It imports `liveview.ts`, never `webclient.ts`: importing the entry point
// paints a route and installs three timers, and the test process would hang.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

import {
  LIVE_AGENT_EXPANDED_MAX,
  LIVE_AGENT_ROW_MAX,
  liveAgentsExpanded,
  liveFoldOpen,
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
  node.dispatchEvent(new MouseEvent("click", { bubbles: true }));
}

beforeEach(() => {
  liveAgentsExpanded.clear();
  liveFoldOpen.clear();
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
