// Measure the live row's cells against the RUNNING dashboard, in headless
// Chrome, at four widths — and count DEFECTS rather than eyeballing them.
//
//   bun run scripts/measure-live-row.ts [--base http://127.0.0.1:8787]
//                                       [--port 9223] [--json out.json] [--keep]
//                                       [--hide-chips]
//   bun run scripts/measure-live-row.ts --dump-fixture /tmp/live.json
//
// `--dump-fixture` writes the corpus below and exits without starting Chrome —
// it is how the "load the page and look" pass drives the same rows this counts.
//
// WHY THIS EXISTS. The stylesheet is a template literal inside src/server.ts:
// `tsc` sees a string and 1900 tests never render it, so "the row clips" is not
// a thing this repo can assert anywhere else (test/stylesheet.test.ts guards the
// structure and says so itself). The live-row v3 prototype
// (proto-live-row-v3.html) carried an inline rig that measured
// `scrollWidth > clientWidth` per cell; this is that rig, pointed at the real
// renderer, the real stylesheet and the real page.
//
// WHAT A DEFECT IS, verbatim from the prototype so the numbers compare:
//
//   * a STARVED identity cell — `.live-main` clipping its own nowrap children.
//     The age, the model pill and the ctx figure are `flex: 0 0 auto`: they
//     never shrink and never ellipsise, so main's own box is what cuts them and
//     a per-child check cannot see it. This is "working 46m" sliced mid-glyph.
//   * a CLIPPED PROJECT NAME — the row's only identity, and the one cell with
//     no floor.
//   * CLIPPED PROSE — the tool tail / sentence losing its summary.
//
// AN ELLIPSIS ON THE TITLE IS NOT A DEFECT. That cell is the designed elastic
// one: a 47-character prompt summary in a 12ch floor is SUPPOSED to end in an
// ellipsis, and counting it would report every healthy panel as broken. It is
// measured and printed, never added up.
//
// HOW THE PANEL IS PINNED, which is the part a reader of these numbers has to
// know, because "panel width" and "window width" have not been the same thing
// since the split landed (#111/#112):
//
//   * PANEL runs (560 / 780 / 1006) set a 1600x1000 viewport — comfortably over
//     the 1100px breakpoint, so `.row-top` really is two columns — and WRITE THE
//     SPLIT PREF (`localStorage.splitRowTop`, a fraction; see src/split.ts) to
//     put the live column at the target width. The fraction is solved by
//     measuring, not computed from the sheet: one probe at 0.5, then
//     `frac = target / (measured / 0.5)`, then a re-measure. The achieved width
//     is printed with every run — a target outside SPLIT_MIN/SPLIT_MAX
//     (0.25-0.75) cannot be reached and says so instead of lying.
//   * The VIEWPORT run (560) sets a 560x900 viewport instead. Below 1100px the
//     split is INERT — the row collapses to one column — so there the panel is
//     the window, and the <= 560px phone block is what is under test. The two
//     560s are therefore different measurements of different layouts, and both
//     are reported.
//
// THE CORPUS IS FIXED, and that is deliberate. The rows this measures are
// injected by shimming `fetch` for `/api/live` before the page's own script
// runs; everything else on the page is served by the real dashboard. The live
// corpus at any given minute is whatever happens to be running — usually two
// short-named rows, none of them the wide ones that break the layout — so
// measuring it would produce a number that changes with the weather and can
// never be compared across a branch. The payload below is the prototype's
// corpus, in the wire shape `/api/live` really serves.
//
// The empty export makes this a MODULE, which is what makes the top-level
// awaits below legal to `tsc` (TS1375).
export {};

// The argv rule, the split's own stops, and the payload's own types — all
// imported rather than restated. The third is the one that earns its keep in
// `make test`: `scripts/` is inside the tsconfig include, so typing the fixture
// as `Live` makes a drift in what `/api/live` serves a TYPE ERROR here instead
// of a harness that quietly measures a shape the dashboard no longer sends.
import { optionalArg } from "./argv";
import type { Live, LiveHost, LiveSession } from "../src/liveview";
import { SPLIT_MAX, SPLIT_MIN, clampSplit } from "../src/split";

const base = optionalArg("--base") ?? "http://127.0.0.1:8787";
const cdpPort = Number(optionalArg("--port") ?? 9223);
const jsonOut = optionalArg("--json");
const keep = process.argv.includes("--keep");
// THE CONTROL ARM. `--hide-chips` measures the same corpus with every
// ".live-since" display:none'd — the count and wait chips gone and nothing else
// changed. It exists because "the chips cost a clip" is otherwise an assumption:
// a rung-1 sentence in a narrow cell clips at some widths whatever is beside it,
// and the only way to tell that apart from a chip pushing it over is to remove
// the chips and re-measure. Run it alongside the ordinary run and diff.
const hideChips = process.argv.includes("--hide-chips");

// --------------------------------------------------------------- the corpus --
// The prototype's rows, in the wire shape. Ages are relative to the run so the
// row renders "working 10m" rather than a date from whenever this was written.
const now = Date.now();
const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
const PROJ = "/Users/rune/source/private/claude-usage";

function sess(over: Partial<LiveSession> & { sessionId: string }): LiveSession {
  return {
    project: PROJ,
    projectPending: false,
    title: null,
    model: "Fable 5",
    cwd: PROJ,
    zmxSession: null,
    contextPct: 25,
    contextTokens: 250_000,
    sessionCostUSD: 0,
    sessionDurationMs: 3_600_000,
    lastHeartbeatIso: iso(1_000),
    lastHeartbeatAgeSeconds: 1,
    hooksFirstSeenIso: iso(3_600_000),
    lastEventIso: iso(20_000),
    inferred: false,
    compactionPending: false,
    toolName: null,
    toolSummary: null,
    said: null,
    toolsSince: null,
    toolsThisTurn: null,
    state: "working",
    stateSinceIso: iso(600_000),
    attentionMessage: null,
    finishedHint: false,
    lastAdvancedAtMs: now - 20_000,
    lastActiveAtMs: now - 20_000,
    burnPerHour: null,
    agents: [],
    ...over,
  };
}

function host(over: Partial<LiveHost> & { host: string }): LiveHost {
  return {
    sessions: [],
    lastReaperIso: iso(36_000),
    reaperExamined: 3,
    reaperReaped: 0,
    reaperRefused: false,
    reaperExemption: null,
    toldIdleAfterSeconds: 86_400,
    signalLagSeconds: 150,
    synced: false,
    attachBase: null,
    ...over,
  };
}

const LIVE_FIXTURE: Live = {
  generatedAt: new Date(now).toISOString(),
  staleAfterSeconds: 900,
  toldIdleAfterSeconds: 86_400,
  toldIdleNoReaperSeconds: 5_400,
  unaliasedHosts: [],
  hosts: [
    host({
      host: "macpro",
      synced: true,
      sessions: [
        sess({
          sessionId: "00000001-0000-4000-8000-000000000001",
          project: "/Users/rune/source/private/muninn",
          title: "Review collaboration workflow and fable-orchestrate skill",
          state: "idle",
          stateSinceIso: iso(1_680_000),
          contextPct: 33,
          sessionCostUSD: 81.98,
          burnPerHour: null,
        }),
      ],
    }),
    host({
      host: "mini",
      attachBase: "http://mini.invalid:7681",
      sessions: [
        // The EXPANDED case: a fan-out, so the parent drops its model pill and
        // the tool tail lives on the `main loop` row.
        sess({
          sessionId: "00000002-0000-4000-8000-000000000002",
          title: "Execute pipeline-ledger plan with R5-5 findings",
          zmxSession: "supa-8d79dbed",
          contextPct: 25,
          sessionCostUSD: 189.24,
          burnPerHour: 52.88,
          stateSinceIso: iso(600_000),
          toolName: "Bash",
          toolSummary: "bun test test/webclient.test.ts",
          toolsThisTurn: 12,
          agents: [
            {
              agentId: "ag-1",
              agentType: "opus-implementer",
              skill: "fable-orchestrate",
              model: "claude-opus-5",
              state: "running",
              tokens: 2_448_921,
              costUSD: 11.23,
              startedAt: iso(1_380_000),
              toolName: "Bash",
              toolSummary: "Lengthen waits in the shoot script",
              description: "Implement PR B2 dashboard page",
              // THE PER-AGENT COUNT (live-row v3 PR 2), on the corpus because
              // the chip is real width on the narrowest rows on the panel: a
              // subagent row carries a launch label AND a tool tail inside a box
              // already narrower than its parent's. A corpus without it would
              // measure a row this branch does not draw.
              toolCount: 41,
            },
            {
              agentId: "ag-2",
              agentType: "opus-implementer",
              skill: "fable-orchestrate",
              model: "claude-opus-5",
              state: "running",
              tokens: 900_000,
              costUSD: 3.7,
              startedAt: iso(660_000),
              toolName: "Bash",
              toolSummary: "Inspect Explore detector matches",
              description: "Implement acceptance-fix PR",
              toolCount: 7,
            },
            // THE NULL-COUNT ROW, and it is in THIS block deliberately. It used
            // to be the finished agent of the collapsed session below, which
            // renders no row at all (`liveTreeDefaultOpen` closes a block whose
            // agents have all returned), so the corpus claimed a case it never
            // drew. A RUNNING agent in an expanded block is the shape that
            // actually reaches the measurement: `null` is the ordinary reading
            // — an unarmed host, a first call that has not landed, the minutes
            // after a restart — and the row must be measured WITHOUT the chip so
            // "the chip costs nothing here" is a comparison and not an
            // assumption. It carries a tool tail and a launch label like its
            // siblings, so the only difference between it and the row above is
            // the chip.
            {
              agentId: "ag-4",
              agentType: "opus-finder",
              skill: "fable-orchestrate",
              model: "claude-opus-5",
              state: "running",
              tokens: 420_000,
              costUSD: 1.88,
              startedAt: iso(240_000),
              toolName: "Grep",
              toolSummary: "PIPELINE_MARKERS_SOURCE src/",
              description: "Review the marker contract",
              toolCount: null,
            },
          ],
        }),
        // LADDER RUNG 1: a delegating loop that has SAID something. This is the
        // row live-row v3 PR 2 changed and the corpus did not have — no fixture
        // session set `said`, so every `main loop` row measured before it was a
        // rung-2 tool tail and the count/wait chips were never in a measured
        // row at any width. It is the panel's most crowded first line: four
        // order-0 nowrap cells (`main loop`, the model, `12 tools`,
        // `waiting on 2`) around one elastic sentence, and at <= 560px they all
        // share line 1 with the twisty.
        //
        // TWO RUNNING AGENTS so the wait chip is drawn (`waiting on 2`) and
        // reads two digits wide rather than one; a longer model name than its
        // siblings' `Fable 5` because the phone block's cap is on the MODEL and
        // a cap that never binds is not measured.
        sess({
          sessionId: "00000006-0000-4000-8000-000000000006",
          title: "Fix round on the live-row v3 agent counter",
          zmxSession: "supa-77c31de0",
          model: "Opus 5 (1M context)",
          contextPct: 41,
          sessionCostUSD: 62.4,
          burnPerHour: 18.9,
          stateSinceIso: iso(300_000),
          said: {
            text:
              "Now let me check whether the read-side age-out really fires for an " +
              "agent that has gone quiet.",
            atIso: iso(45_000),
          },
          toolsSince: 3,
          toolsThisTurn: 12,
          agents: [
            {
              agentId: "ag-5",
              agentType: "opus-finder",
              skill: "fable-orchestrate",
              model: "claude-opus-5",
              state: "running",
              tokens: 610_000,
              costUSD: 2.41,
              startedAt: iso(300_000),
              toolName: "Read",
              toolSummary: "src/livestate.ts",
              description: "review:correctness",
              toolCount: 9,
            },
            {
              agentId: "ag-6",
              agentType: "opus-finder",
              skill: "fable-orchestrate",
              model: "claude-opus-5",
              state: "running",
              tokens: 480_000,
              costUSD: 1.97,
              startedAt: iso(280_000),
              toolName: "Bash",
              toolSummary: "bun test test/events.test.ts",
              description: "review:harness",
              toolCount: 4,
            },
          ],
        }),
        // The COLLAPSED case: one finished agent, so the block is closed by
        // default (`liveTreeDefaultOpen`), the chip appears and the tail comes
        // back to the parent line — the widest the marks cell ever gets.
        sess({
          sessionId: "00000003-0000-4000-8000-000000000003",
          title: "Execute pipeline-ledger plan with R5-5 findings",
          zmxSession: "supa-152bf72e",
          contextPct: 23,
          sessionCostUSD: 165.79,
          burnPerHour: 35.32,
          stateSinceIso: iso(3_720_000),
          toolName: "Bash",
          toolSummary: "Backup, restart, backfill v3 markers and diff the two ledger tables",
          toolsThisTurn: 12,
          agents: [
            {
              agentId: "ag-3",
              agentType: "opus-finder",
              skill: null,
              model: "claude-opus-5",
              state: "just-finished",
              tokens: 100_000,
              costUSD: 1.02,
              startedAt: iso(3_000_000),
              toolName: null,
              toolSummary: null,
              description: null,
            },
          ],
        }),
        sess({
          sessionId: "00000004-0000-4000-8000-000000000004",
          title: "Add override option to fable-orchestrate for night runs",
          zmxSession: "supa-aa11bb22",
          state: "idle",
          stateSinceIso: iso(900_000),
          contextPct: 6,
          sessionCostUSD: 1.59,
          burnPerHour: 1.12,
          toolName: "Read",
          toolSummary: "~/.claude/skills/fable-orchestrate/SKILL.md",
          toolsThisTurn: 3,
        }),
        sess({
          sessionId: "00000005-0000-4000-8000-000000000005",
          project: "/Users/rune/source/acme/meadow-contribution-beregning",
          title: "Rewrite the avgift rounding tests",
          model: "Opus 5 (1M context)",
          state: "needs-attention",
          stateSinceIso: iso(120_000),
          contextPct: 59,
          sessionCostUSD: 4.02,
          burnPerHour: null,
          inferred: true,
          attentionMessage: "Bash(rm -rf node_modules/.cache)",
          toolName: "Bash",
          toolSummary: "rm -rf node_modules/.cache",
          toolsThisTurn: 1,
        }),
      ],
    }),
  ],
};

// The corpus on its own, for anything else that wants to drive the page with
// the same rows — the screenshot pass for the "load the page and look" gate is
// the reason this exists, and sharing the payload is what makes the picture and
// the numbers describe the same panel.
const dump = optionalArg("--dump-fixture");
if (dump) {
  await Bun.write(dump, JSON.stringify(LIVE_FIXTURE, null, 2));
  console.log(`wrote ${dump}`);
  process.exit(0);
}

// ------------------------------------------------------------------- the rig --
// The page-side half, injected before the document's own scripts. It shims
// `fetch` for `/api/live` only; everything else goes to the real server.
const SHIM = `
(() => {
  const FIXTURE = ${JSON.stringify(LIVE_FIXTURE)};
  const real = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    if (String(url).includes("/api/live")) {
      // The payload /api/live really serves — the object itself, no envelope
      // (see getJSON in webshared.ts). "generatedAt" is regenerated per call so
      // a 10s poll does not re-render an ever-older clock: every age on the
      // panel is measured against it.
      const body = JSON.parse(JSON.stringify(FIXTURE));
      body.generatedAt = new Date().toISOString();
      return Promise.resolve(new Response(JSON.stringify(body), {
        status: 200, headers: { "content-type": "application/json" },
      }));
    }
    return real(input, init);
  };
})();
`;

/**
 * The measurement, run inside the page.
 *
 * EVERY ROW, NOT EVERY BLOCK — and the first cut of this got that wrong. It
 * took `.live-parent` per block and then `blockEl.querySelector(".live-tool,
 * .said-text")`, a FIRST MATCH ANYWHERE IN THE BLOCK: on an expanded session
 * that resolved to the `main loop` row's tail, and every subagent row under it
 * — each with a launch label and a tool tail of its own, in a row that is
 * indented and therefore narrower than its parent — was invisible to the count.
 * A fan-out of six was measured as one line. Both `.live-parent` and every
 * `.live-krow` are measured here, each against its own cells.
 *
 * `.said-text` is gone from the selector rather than kept as a placeholder: the
 * sentence renders as `.live-tool.said` (see `liveMainRow`), which the remaining
 * half already matches. There is no element with that class on the page.
 */
const MEASURE = `
(() => {
  const panel = document.querySelector(".live-panel");
  if (!panel) return { error: "no .live-panel on the page" };
  ${hideChips ? `for (const c of panel.querySelectorAll(".live-since")) c.style.display = "none";` : ``}
  const clipped = (n) => !!n && n.scrollWidth > n.clientWidth + 1;
  const text = (n) => (n && n.textContent) || "";
  const rows = [];
  let defects = 0;
  for (const blockEl of panel.querySelectorAll(".live-row")) {
    for (const row of blockEl.querySelectorAll(".live-parent, .live-krow")) {
      // The "+N more" control is a row in the DOM and nothing in the layout:
      // no identity cell, no rail, one short label that cannot clip.
      if (row.classList.contains("live-kmore")) continue;
      const parent = row.classList.contains("live-parent");
      const main = row.querySelector(".live-main");
      const rail = row.querySelector(".live-rail");
      const proj = row.querySelector(".live-proj");
      const title = row.querySelector(".live-title");
      // The child row's own identity: its launch label, or "main loop".
      const label = row.querySelector(".live-kdesc");
      const tail = row.querySelector(".live-tool");
      const starved = clipped(main);
      // A SUPPRESSED REPEAT IS NOT A CLIPPED NAME. The project-once rule caps
      // the cell at zero width and leaves the text in the DOM (so the phone
      // block can take it back), which makes \`scrollWidth > clientWidth\` true
      // by construction on every repeat. Counting those would report the cheap
      // win as five new defects.
      const projClipped = !!proj && !proj.classList.contains("repeat") && clipped(proj);
      const tailClipped = clipped(tail);
      if (starved) defects++;
      if (projClipped) defects++;
      if (tailClipped) defects++;
      rows.push({
        parent,
        name: parent
          ? text(proj)
          : text(row.querySelector(".live-ktype")) || "child",
        project: text(proj),
        projectRepeat: !!proj && proj.classList.contains("repeat"),
        mainPx: Math.round(main ? main.clientWidth : 0),
        rowPx: Math.round(row.clientWidth),
        railPx: Math.round(rail ? rail.getBoundingClientRect().width : 0),
        starved,
        projClipped,
        tailClipped,
        // Reported, never counted: both cells are designed to ellipsise — the
        // title on a parent line, the launch label on a child (which gives way
        // only after its tool tail is gone; see docs/live-sessions.md).
        titleEllipsis: clipped(title),
        labelEllipsis: clipped(label),
        hasTail: !!tail,
        // HOW MANY CHIPS THIS ROW DREW (".live-since": the count, the wait, or
        // both). Reported, never counted as a defect — it is the evidence that
        // the corpus actually exercises live-row v3 PR 2 at this width, which
        // a table of clip verdicts cannot show on its own. A run whose chip
        // column is all zeroes is measuring the pre-PR panel.
        // VISIBLE ones: "--hide-chips" leaves them in the DOM, and a control arm
        // that still reported "2" would be indistinguishable from the real run.
        chips: [...row.querySelectorAll(".live-since")]
          .filter((n) => n.offsetParent !== null).length,
      });
    }
  }
  return {
    panelPx: Math.round(panel.getBoundingClientRect().width),
    documentPx: Math.round(document.documentElement.scrollWidth),
    viewportPx: window.innerWidth,
    rows,
    defects,
  };
})();
`;

// ------------------------------------------------------------- the CDP client --
type CdpResult = Record<string, unknown>;

class Cdp {
  private ws: WebSocket;
  private id = 0;
  private pending = new Map<
    number,
    { resolve: (v: CdpResult) => void; reject: (e: Error) => void }
  >();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String((ev as MessageEvent).data)) as {
        id?: number;
        error?: { message: string };
        result?: CdpResult;
      };
      if (msg.id === undefined) return;
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result ?? {});
    });
  }

  static async open(url: string): Promise<Cdp> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("CDP socket failed")), { once: true });
    });
    return new Cdp(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<CdpResult> {
    const id = ++this.id;
    return new Promise<CdpResult>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP timeout: ${method}`));
      }, 30_000);
    });
  }

  /** `Runtime.evaluate` with the result brought back as JSON. */
  async eval<T>(expression: string): Promise<T> {
    const r = (await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as { result?: { value?: T }; exceptionDetails?: { text?: string } };
    if (r.exceptionDetails) throw new Error(`page threw: ${r.exceptionDetails.text}`);
    return r.result?.value as T;
  }

  close(): void {
    this.ws.close();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- the driver --
const chrome =
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const profile = `/tmp/measure-live-row-${process.pid}`;

/**
 * REFUSE A PORT THAT IS ALREADY ANSWERING, before anything is spawned.
 *
 * `/json/list` on a busy 9223 answers from whatever browser is already there —
 * a previous run left with `--keep`, a Chrome someone is debugging in, the CDP
 * rig from another script — and this harness would attach to it, drive ITS
 * page, and print numbers for a window nobody set the viewport of. A wrong
 * number that looks like a measurement is worse than a crash, and the spawned
 * Chrome's own `--remote-debugging-port` failure is silent (it logs to a stderr
 * this pipes to /dev/null and then runs on as an ordinary browser).
 */
async function portIsBusy(): Promise<boolean> {
  try {
    const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, {
      signal: AbortSignal.timeout(1500),
    });
    return r.ok;
  } catch {
    return false;
  }
}

function spawnChrome(): Bun.Subprocess {
  return Bun.spawn(
    [
      chrome,
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
}

async function targetUrl(): Promise<string> {
  for (let i = 0; i < 100; i++) {
    try {
      const list = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()) as {
        type: string;
        webSocketDebuggerUrl: string;
      }[];
      const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch {
      // not up yet
    }
    await sleep(100);
  }
  throw new Error("Chrome never exposed a page target");
}

interface RunResult {
  label: string;
  mode: "panel" | "viewport";
  target: number;
  viewport: string;
  splitPref: string;
  achievedPanelPx: number;
  defects: number;
  rows: {
    parent: boolean;
    name: string;
    project: string;
    projectRepeat: boolean;
    mainPx: number;
    rowPx: number;
    railPx: number;
    starved: boolean;
    projClipped: boolean;
    tailClipped: boolean;
    titleEllipsis: boolean;
    labelEllipsis: boolean;
    hasTail: boolean;
    chips: number;
  }[];
  documentPx: number;
}

// EVERYTHING THAT CAN FAIL IS INSIDE THE TRY, and the `finally` owns the two
// things this process created. `const cdp = await Cdp.open(await targetUrl())`
// used to sit above it: a target discovery that threw — the wrong Chrome path,
// a port that never opened, a page target that never appeared — left the
// spawned browser running with nobody holding a handle to it, once per attempt.
if (await portIsBusy()) {
  console.error(
    `refusing to run: something is already answering CDP on 127.0.0.1:${cdpPort}. ` +
      `Chrome would fail to take the port silently and this would measure THAT ` +
      `browser's page instead. Close it, or pass --port with a free one.`,
  );
  process.exit(1);
}
let proc: Bun.Subprocess | null = null;
let client: Cdp | null = null;
try {
  proc = spawnChrome();
  client = await Cdp.open(await targetUrl());
  const cdp = client;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: SHIM });

  /** Load the dashboard and wait until the live panel has painted. */
  async function load(): Promise<void> {
    await cdp.send("Page.navigate", { url: base + "/" });
    for (let i = 0; i < 120; i++) {
      await sleep(100);
      const ok = await cdp.eval<boolean>(`!!document.querySelector(".live-panel .live-row")`);
      if (ok) {
        // One more frame so the split's own attach/apply has run.
        await sleep(200);
        return;
      }
    }
    throw new Error("the live panel never painted — is the dashboard running?");
  }

  async function setViewport(width: number, height: number): Promise<void> {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }

  async function writeSplit(frac: number): Promise<void> {
    await cdp.eval(`localStorage.setItem("splitRowTop", ${JSON.stringify(String(frac))})`);
  }

  async function measure(): Promise<Omit<RunResult, "label" | "mode" | "target" | "viewport" | "splitPref">> {
    const m = await cdp.eval<{
      error?: string;
      panelPx: number;
      documentPx: number;
      rows: RunResult["rows"];
      defects: number;
    }>(MEASURE);
    if (m.error) throw new Error(m.error);
    return {
      achievedPanelPx: m.panelPx,
      defects: m.defects,
      rows: m.rows,
      documentPx: m.documentPx,
    };
  }

  const results: RunResult[] = [];

  // ---- the three PANEL widths -------------------------------------------
  // 1600x1000: over the 1100px breakpoint, so `.row-top` is genuinely two
  // columns and the stored fraction is what decides the live column's width.
  const VW = 1600;
  const VH = 1000;
  await setViewport(VW, VH);
  // THE FIRST LOAD COMES BEFORE THE FIRST WRITE, and that order is not
  // cosmetic: `localStorage` on `about:blank` is an opaque origin and the
  // property access itself throws. The pref has to be written on the
  // dashboard's own origin, which means visiting it first and reloading.
  await load();
  await writeSplit(0.5);
  await load();
  const probe = await measure();
  // panel(frac) is linear in frac: probe once and solve, rather than hard-coding
  // the page's padding and the handle's column here (three places that have
  // drifted before — see CHART_COLUMN_GAP / SPLIT_HANDLE_PX).
  const perFrac = probe.achievedPanelPx / 0.5;

  for (const target of [560, 780, 1006]) {
    const want = target / perFrac;
    // The page's OWN clamp, imported rather than re-typed: this line was an
    // inline `Math.min(0.75, Math.max(0.25, …))`, which is `clampSplit` spelled
    // out with its two stops as literals — three copies of the same pair of
    // numbers, in a rig whose whole job is to report what the page does.
    const frac = clampSplit(want);
    await writeSplit(frac);
    await load();
    const m = await measure();
    if (Math.abs(m.achievedPanelPx - target) > 3) {
      console.warn(
        `  ! ${target}px panel not reachable at ${VW}px of viewport — the split ` +
          `stops at ${SPLIT_MIN}/${SPLIT_MAX} (asked ${want.toFixed(3)}, used ${frac}, ` +
          `got ${m.achievedPanelPx}px)`,
      );
    }
    results.push({
      label: `${target}px PANEL`,
      mode: "panel",
      target,
      viewport: `${VW}x${VH}`,
      splitPref: `splitRowTop=${frac}`,
      ...m,
    });
  }

  // ---- the 560px VIEWPORT run -------------------------------------------
  // Below 1100px `.row-top` is one column and the split rule is inert, so the
  // panel IS the window; at <= 560px the phone block restacks the row. The
  // stored fraction is left where it is precisely to show it does nothing here.
  await setViewport(560, 900);
  await load();
  const phone = await measure();
  results.push({
    label: "560px VIEWPORT (phone block)",
    mode: "viewport",
    target: 560,
    viewport: "560x900",
    splitPref: "inert below 1100px (one column)",
    ...phone,
  });

  // -------------------------------------------------------------- report --
  const pad = (s: string, n: number) => s.padEnd(n);
  const num = (n: string | number, w: number) => String(n).padStart(w);
  const parents = results[0]!.rows.filter((r) => r.parent).length;
  console.log(
    `\nlive row geometry — ${base}, ${results[0]!.rows.length} rows of fixture ` +
      `(${parents} parent, ${results[0]!.rows.length - parents} child)\n`,
  );
  for (const r of results) {
    console.log(
      `${r.label}  ·  viewport ${r.viewport}  ·  ${r.splitPref}  ·  ` +
        `panel measured ${r.achievedPanelPx}px  ·  document ${r.documentPx}px`,
    );
    console.log(
      `  ${pad("row", 24)}${num("main", 7)}${num("rail", 7)}  ` +
        `${pad("identity", 10)}${pad("project", 10)}${pad("prose", 10)}${pad("elastic", 10)}` +
        `${pad("chips", 6)}`,
    );
    for (const row of r.rows) {
      // Child rows are indented in the report the way they are on the panel, so
      // a clipped tail can be read against the row it belongs to.
      const name = row.parent
        ? (row.projectRepeat ? "= " : "") + row.name
        : "  └ " + row.name;
      console.log(
        `  ${pad(name.slice(0, 23), 24)}` +
          `${num(row.mainPx, 7)}${num(row.railPx, 7)}  ` +
          `${pad(row.parent ? (row.starved ? "STARVED" : "ok") : "—", 10)}` +
          `${pad(row.parent ? (row.projClipped ? "CLIPPED" : "ok") : "—", 10)}` +
          `${pad(row.hasTail ? (row.tailClipped ? "CLIPPED" : "ok") : "—", 10)}` +
          `${pad(row.titleEllipsis || row.labelEllipsis ? "ellipsis" : "ok", 10)}` +
          `${pad(row.chips ? String(row.chips) : "—", 6)}`,
      );
    }
    console.log(`  => ${r.defects} defect${r.defects === 1 ? "" : "s"}\n`);
  }
  console.log(
    "defects: " + results.map((r) => `${r.label.split(" ")[0]}=${r.defects}`).join("  "),
  );

  if (jsonOut) {
    await Bun.write(jsonOut, JSON.stringify({ base, at: new Date().toISOString(), results }, null, 2));
    console.log(`\nwrote ${jsonOut}`);
  }
} finally {
  client?.close();
  if (!keep) {
    proc?.kill();
    // THE PROFILE DIRECTORY IS THIS PROCESS'S TOO. It is pid-suffixed, so every
    // run left another `/tmp/measure-live-row-<pid>` behind — a few MB of Chrome
    // profile each, forever, for a script whose whole life is one measurement.
    // Removed only alongside the kill: `--keep` leaves the browser alive to poke
    // at, and deleting the profile out from under it is how you get a Chrome
    // that cannot write its own preferences.
    await Bun.$`rm -rf ${profile}`.quiet().nothrow();
  }
}
