// Measure the live row's cells against the RUNNING dashboard, in headless
// Chrome, across FIVE ARMS — three panel widths, a 560px viewport and a 393x852
// phone — and count DEFECTS rather than eyeballing them.
//
//   bun run scripts/measure-live-row.ts [--base http://127.0.0.1:8787]
//                                       [--port 9223] [--json out.json] [--keep]
//                                       [--hide-chips] [--narration-off] [--phone]
//                                       [--window weekly|<minutes>]
//   bun run scripts/measure-live-row.ts --dump-fixture /tmp/live.json
//
// `--dump-fixture` writes the corpus below and exits without starting Chrome —
// it is how the "load the page and look" pass drives the same rows this counts.
//
// WHY THIS EXISTS. The stylesheet is a template literal in src/styles.ts:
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
//   * CLIPPED PROSE — the `main loop` row's quiet cell, or the sentence line,
//     losing text HORIZONTALLY.
//
// AN ELLIPSIS ON THE TITLE IS NOT A DEFECT. That cell is the designed elastic
// one: a 47-character prompt summary in a 12ch floor is SUPPOSED to end in an
// ellipsis, and counting it would report every healthy panel as broken. It is
// measured and printed, never added up.
//
// NEITHER IS THE SENTENCE'S DEPTH CLAMP, on exactly the same logic, and the
// `clamp` column exists so that exemption is a measured number rather than an
// unexamined one. Since live-uniform PR 4 that clamp is a max-height on
// `.live-say-clip` at the reader's chosen depth (default 8 rendered lines) — it
// cuts in HEIGHT, the row grows its own "more" control when it engages, the full
// source text is in the line's own tooltip, and the corpus deliberately carries
// a cap-length sentence (built from `SENTENCE_MAX_CHARS`, not typed) so the
// column is exercised at every width. Reported for eyes; never summed. A
// HORIZONTAL clip on the same node is a different thing — that is the layout
// failing rather than the design engaging — and it still counts.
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
//   * The PHONE run (393x852, deviceScaleFactor 3, `mobile: true`) is the real
//     device this panel is read on, and it is the only arm that emulates one.
//     It measures HEIGHT rather than clipping — how much chrome sits above row
//     1, how tall each row is, and therefore how many rows a thumb gets — so it
//     is the arm every phone-layout target is derived from. `mobile: true` is
//     confined to it on purpose: `setViewport` defaults it off, so the panel
//     runs above keep the desktop metrics their baseline was taken with. What
//     that flag does and does not buy is spelled out at the call site — it is
//     the viewport half of a device, not the whole device.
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
//
// THAT GUARD IS ONLY AS STRONG AS THE TYPE, which is why live-row v3 PR 4's fix
// round made the campaign's six fields REQUIRED `| null` rather than optional
// (`said`, `toolsSince`, `toolsThisTurn` on a session; `toolCount`, `said`,
// `toolsSince` on an agent). While they were optional this comment overclaimed:
// a `routes.ts` that stopped emitting any of them would have typechecked
// everywhere, here included, and this harness would have gone on measuring a
// panel with no sentences and reported it as clean. `routes.ts` already emitted
// all six unconditionally; the type now says so.
import { optionalArg } from "./argv";
import type { Live, LiveHost, LiveSession } from "../src/liveview";
import { SPLIT_MAX, SPLIT_MIN, clampSplit } from "../src/split";
import { SENTENCE_MAX_CHARS, SENTENCE_MAX_LINES } from "../src/agent-prose";

/**
 * A sentence of EXACTLY `SENTENCE_MAX_CHARS`, built rather than typed.
 *
 * The literal it replaces was 240 characters and was captioned "exactly
 * SENTENCE_MAX_CHARS, the longest string the server can ever serve" — true when
 * written and false the moment live-uniform PR 4 raised the cap to 1000, which
 * left the clamp column measuring a sentence 24% of the size it claims. Built
 * from the constant, it cannot drift again.
 *
 * REAL SHAPE, not padding: blocks and newlines, because the depth clamp counts
 * RENDERED lines and a single run-on paragraph folds to a handful of them. The
 * tail is trimmed to land on the cap exactly, then given the server's own
 * ellipsis, since a cap-length sentence is a cut one by definition.
 */
function capLengthSentence(): string {
  // BOTH CAPS, NOT ONE. `sanitizeProse` applies `SENTENCE_MAX_LINES` BEFORE the
  // char cap, so the longest string the server can put in this field is the
  // longest that satisfies both \u2014 and a first version of this function honoured
  // only the char cap and produced 19 lines, a shape no row can ever hold. The
  // lines are therefore long rather than numerous.
  const lines = [
    "--overnight already exists and does most of this, so before adding a flag:",
    "",
    "- what it skips is the handoff pause, never the closing gate itself, and",
    "  the difference is the whole question a reader of this row has to answer",
    "- whether the split check still halts an unattended run at its own next",
    "  merge, which is the part the flag would quietly change for every repo",
    "- the ledger parses these phrases, so a wording change is a code change",
    "  in `pipeline-markers.ts` and has to land in the same sitting as the skill",
    "- and the closing gate has to enumerate every landed PR with its reviewer",
    "  mechanism, which is the line that makes an unattended run auditable",
    "- measured over the last four campaigns, the pause cost 11 minutes total",
    "  against the 40 it saves when a reviewer disagrees with the plan's frame",
  ];
  let out = lines.join("\n");
  // Land on the cap EXACTLY: pad the last line if short, trim it if long, then
  // give it the server's own ellipsis, since a cap-length sentence is a cut one.
  if (out.length < SENTENCE_MAX_CHARS - 1) {
    out += "x".repeat(SENTENCE_MAX_CHARS - 1 - out.length);
  }
  out = out.slice(0, SENTENCE_MAX_CHARS - 1) + "\u2026";
  // ASSERTED, NOT HOPED. This fixture's whole job is to be the biggest thing the
  // panel can be asked to draw; one that quietly is not makes every clamp number
  // in the table below a measurement of the wrong question.
  const lineCount = out.split("\n").length;
  if (out.length !== SENTENCE_MAX_CHARS || lineCount > SENTENCE_MAX_LINES) {
    throw new Error(
      `capLengthSentence: ${out.length} chars / ${lineCount} lines \u2014 the server caps at ` +
        `${SENTENCE_MAX_CHARS} / ${SENTENCE_MAX_LINES}, so this fixture is not a shape it can serve`,
    );
  }
  return out;
}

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
// THE NARRATION-OFF ARM (live-row v3 PR 4). The sentence line is a preference
// (`liveNarration`, default on), and "off" is a LAYOUT PROMISE the panel makes:
// one line per row, every count still drawn. Measuring it means writing the pref
// on the dashboard's own origin before the page paints — not display:none'ing
// `.live-say`, which would leave the node in the DOM and measure a layout the
// reader never gets. What this run reports is therefore a table with an empty
// `sentence` column and the same `chips` column as the ordinary run; a run where
// those two disagree is the promise broken.
const narrationOff = process.argv.includes("--narration-off");
// PHONE-ONLY, for iterating on the <= 560px block without paying for the other
// FOUR arms — the three panel widths and the 560px viewport, each a split-pref
// write and a full reload — and without the 1600x1000 probe that solves the
// split fraction for them, which under this flag would have no consumer at all.
// The phone arm runs in EVERY run — the panel widths are what its numbers are
// read against — and this flag only drops the others.
const phoneOnly = process.argv.includes("--phone");
// THE WINDOW THE HEADER IS MEASURED AT — `weekly` (`Since reset`, the widest
// chip label there is) or any of the scale's own minute values. Unset means the
// client's stored default, `7d`. See `writePrefs`, which is what writes it.
// VALIDATED HERE, because the client will not: `loadOverviewWindow` falls back
// to 7d for any value off the scale, so a typo (`--window weeekly`, `--window
// 90`) would silently measure the default and report it as the asked-for run.
// A wrong value is a usage error (scripts/argv.ts doctrine), not a default.
// The minute list mirrors OVERVIEW_WINDOWS in src/webclient.ts — update both.
const windowPref = optionalArg("--window");
const KNOWN_WINDOWS = new Set([
  "weekly", "60", "180", "360", "720", "1440", "10080", "43200", "129600",
  "259200", "525600",
]);
if (windowPref && !KNOWN_WINDOWS.has(windowPref)) {
  console.error(
    `--window ${windowPref} is not on the scale (weekly or one of: ${[...KNOWN_WINDOWS].slice(1).join(", ")})`,
  );
  process.exit(1);
}
// What the tables and JSON carry: a `--window weekly` run must be tellable
// apart from a default one, or "both labels measured" is not reproducible.
const windowLabel = windowPref ?? "7d (default)";

// THE PHONE'S VISIBLE HEIGHT, and the one number here that is not measured.
// WHERE 752 COMES FROM: the phone arm's own 852 CSS px less ~100 for Safari's
// two bars at rest (the address bar and the bottom toolbar), which is the
// commonly cited chrome for this device class. NOBODY HERE MEASURED IT ON A
// DEVICE — it is an assumption, stated so it can be argued with, and worth ±a
// few px. Every other figure this script prints came off a real layout.
// IT IS ALSO CONSERVATIVE ON PURPOSE: iOS Safari COLLAPSES those bars as soon
// as you scroll, which hands a scrolling reader back most of that 100px — so
// `rowsScrolled` is a floor, and the real thumb sees at least that many rows.
// `rowsAtRest`, which is the unscrolled count, is the one 752 is exactly right
// for. Counted only on the arms whose viewport IS the scroll box; see the note
// on `rowsAtRest` in RunResult.
const PHONE_VISIBLE_PX = 752;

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
          // AN IDLE ROW NARRATES TOO (live-row v3 PR 4): the sentence is a
          // quotation carrying its own clock, so a loop showing what it signed
          // off with is right rather than stale. It has no count — a told-idle
          // turn cleared its anchor — which is exactly the row that proves the
          // sentence line is not gated on the chip beside it.
          said: {
            text:
              "Both skills reviewed. The collaboration doc and fable-orchestrate " +
              "disagree in one place only, and I have written that up rather than " +
              "changing either.",
            atIso: iso(1_690_000),
            skipped: [],
            truncated: false,
          },
          toolsSince: null,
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
          // The delegating loop's own sentence, on the `main loop` row's second
          // line — the widest of the three indents this PR introduced (50px).
          said: {
            text:
              "Waiting on two executors: the dashboard page and the acceptance-fix " +
              "PR, then I will re-run the ledger backfill and check the two tables " +
              "agree.",
            atIso: iso(90_000),
            skipped: [],
            truncated: false,
          },
          toolsSince: 7,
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
              // A SUBAGENT'S OWN SENTENCE (live-row v3 PR 4) — the row that
              // could not have one before this PR, since `message_text` holds no
              // sidechain prose. It sits at the same 50px as the `main loop`
              // row's, one x per nesting level.
              said: {
                text:
                  "The shoot script was racing the server: three of six frames " +
                  "captured before the panel had painted. Lengthening the waits " +
                  "fixed it.",
                atIso: iso(120_000),
                skipped: [],
                truncated: false,
              },
              toolsSince: 4,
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
              // A SATURATED counter beside a sentence: 64 stamps in a 64-stamp
              // ring all landed after this line, so the tooltip must read "64 or
              // more calls since" and never a confident 64.
              said: {
                text: "Re-running the suite with the fixture the reviewer asked for.",
                atIso: iso(300_000),
                skipped: [],
                truncated: false,
              },
              toolsSince: 64,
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
              // THE SENTENCE-LESS AGENT, and it is the acceptance case that
              // matters most: no resolvable file, or no prose in the window, must
              // draw NO line at all — never a blank one, and never the parent's
              // words on a child row. It keeps its tool tail and (here) its null
              // count, so the only difference from its siblings is the sentence.
              said: null,
              toolsSince: null,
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
            skipped: [],
            truncated: false,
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
              said: {
                text: "The cold-ring guard is the half that was missing; measuring it now.",
                atIso: iso(60_000),
                skipped: [],
                truncated: false,
              },
              toolsSince: 2,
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
              said: null,
              toolsSince: null,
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
          // A COLLAPSED block, so the sentence and the count stay on the PARENT
          // line — the deferral rule the tool tail already had, inherited. This
          // is the widest `.live-marks` the panel ever draws (compacting chip
          // aside): the count, the agents summary and no main-loop row to defer
          // to.
          said: {
            text:
              "Backfill is done and the two ledger tables agree on all 118 markers. " +
              "Restarting the dashboard, then I will diff v2 against v3 on the same " +
              "window.",
            atIso: iso(3_700_000),
            skipped: [],
            truncated: false,
          },
          toolsSince: 0,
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
              // A FINISHED AGENT WITH NOTHING TO SAY, spelled out rather than
              // omitted: the three campaign fields are required `| null` now, so
              // the guard this fixture's `Live` type exists for actually binds.
              toolCount: null,
              said: null,
              toolsSince: null,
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
          // THE ROW THE GATE LIFT EXISTS FOR: no subagents at all, so before
          // this PR it was served `said: null` by two independent gates and drew
          // a tool tail. It is a treeless session, so its sentence goes on the
          // PARENT line at 26px.
          //
          // AND IT CARRIES THE CAP-LENGTH SENTENCE — exactly
          // `SENTENCE_MAX_CHARS`, the longest string the server can ever serve
          // in this field, BUILT FROM THE CONSTANT (`capLengthSentence`) rather
          // than typed. Without one in the corpus the depth clamp is never
          // exercised at any width and the harness's clamp column is all zeroes
          // on every arm, which is the same blindness as not measuring it — and
          // a hand-typed literal delivers exactly that the first time the cap
          // moves, which is what happened at 240.
          //
          // AND IT CARRIES THE REAL SHAPE OF ONE, since the prose payload's fix
          // round. A 240-character sentence is a CUT one by definition, so it
          // ends in the server's own ellipsis and reports `truncated: true`; and
          // it has newlines in it, because 88.3% of main-loop sentences and
          // 99.6% of agent ones do now that `sanitizeProse` stops flattening
          // them. The first version of this fixture was patched mechanically —
          // `skipped: [], truncated: false` appended, one line, no breaks —
          // and `dashboard.md` bills this corpus as "the exact wire shape",
          // which it then was not: the clamp column was measuring a paragraph
          // the server cannot produce.
          said: {
            text: capLengthSentence(),
            atIso: iso(920_000),
            skipped: [],
            truncated: true,
          },
          toolsSince: 1,
        }),
        // THE PAYLOAD-ONLY ROW (live-uniform PR 4), which is 18.0% of what this
        // panel draws and could not be produced by this corpus at all until the
        // skip shipped. It earns its place on WIDTH, not novelty: the chip is a
        // "white-space: nowrap" element with its own border and margin sitting
        // where prose would otherwise wrap, so it is a real contributor on a
        // 393px row and the one row shape whose sentence cannot ellipsise.
        sess({
          sessionId: "00000009-0000-4000-8000-000000000009",
          // A SHORT project on purpose: this row is here to measure the CHIP,
          // and reusing the corpus's one already-clipping project name would
          // score the same identity defect twice and say nothing new about it.
          project: "/Users/rune/source/private/mimir",
          title: "Reconcile the September invoice batch",
          model: "Opus 5 (1M context)",
          contextPct: 22,
          sessionCostUSD: 0.61,
          burnPerHour: 2.1,
          toolName: "Bash",
          toolSummary: "jq . batch.json",
          toolsThisTurn: 4,
          said: {
            text: "",
            atIso: iso(60_000),
            skipped: [{ lang: "json", bytes: 8124 }],
            truncated: false,
          },
          toolsSince: 2,
        }),
        sess({
          sessionId: "00000005-0000-4000-8000-000000000005",
          project: "/Users/rune/source/work/acme-billing-reconciliation-v2",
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
          // A BLOCKED row still shows what it said before it stopped, on the 20ch
          // project label that is this corpus's worst identity cell. The count is
          // beside the attention message in `.live-marks`, which is the squeeze
          // the append order is documented for.
          said: {
            text: "Clearing the stale build cache before re-running the rounding suite.",
            atIso: iso(130_000),
            skipped: [],
            truncated: false,
          },
          toolsSince: 0,
        }),
        // THE WIDEST CONTENT THIS PANEL CAN DRAW, which is what earns it a row:
        // a table's min-content width has no relation to the row it is in, and
        // unlike every other block here it cannot be wrapped to fit. Its
        // horizontal scroller (".say-tablewrap") is therefore a layout claim
        // that only a rendered page can check — the phone arm is the one that
        // decides it.
        //
        // THE TEXT IS A REAL NARRATION, the one the table renderer was built
        // for, WIDENED ON PURPOSE — and the widening is measured rather than
        // guessed. On the phone arm the sentence column is 313px: the real
        // table at four columns measures 277px and simply fits, which would
        // exercise nothing; at six it measures 474px and the wrapper scrolls
        // (scrollWidth 474 against clientWidth 313). That is the case
        // ".say-tablewrap" exists for, and this row is where both of the
        // stylesheet's cell rules were caught, each by looking at the picture:
        //
        //   * inheriting ".live-say"'s "overflow-wrap: anywhere", the table
        //     collapsed to the 313px column by breaking "69,326" across two
        //     lines — narrower, and unreadable.
        //   * with the sheet's "width: auto", it squeezed to 461.8px against a
        //     natural 474.5px, spending the difference on one hyphen-broken
        //     cell: that row measured 37.4px where every other row is 21.2px,
        //     and the cell that caused it was off-screen to the right.
        sess({
          sessionId: "00000007-0000-4000-8000-000000000007",
          title: "Count lines in repository",
          state: "idle",
          stateSinceIso: iso(1_080_000),
          contextPct: 95,
          sessionCostUSD: 0.44,
          model: "Opus 5 (1M context)",
          said: {
            text:
              "~152k lines tracked total. Breakdown:\n\n" +
              "| Area | Lines | Files | Share | Comments | Largest |\n" +
              "|---|---:|---:|---:|---:|---|\n" +
              "| `src/` (44 modules) | 69,326 | 44 | 45.6% | 31.2% | `webclient.ts` |\n" +
              "| `test/` | 64,884 | 62 | 42.7% | 12.8% | `webclient.test.ts` |\n" +
              "| `scripts/` | 6,117 | 21 | 4.0% | 24.1% | `measure-live-row.ts` |\n" +
              "| `docs/` + md | 8,137 | 14 | 5.4% | — | `dashboard.md` |\n" +
              "| deploy/plists/yml/json | ~780 | 6 | 0.5% | — | `serve.plist` |\n\n" +
              "Roughly 1:1 code:test.",
            atIso: iso(1_090_000),
            skipped: [],
            truncated: false,
          },
          toolsSince: 3,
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
 * TWO PROSE CELLS ARE MEASURED, and they are different elements since live-row
 * v3 PR 4. `.live-tool` is now only the `main loop` row's quiet cell (`waiting
 * on 2 subagents` / `on Bash · waiting on 2`) — the tool tail came off every row
 * in PR 4's fix round — and `.live-say` is THE SENTENCE LINE, which is not a
 * cell on the row at all but a sibling line under it. Both clip from the right
 * and both count as CLIPPED PROSE, because both carry the text a reader opened
 * this panel to read.
 *
 * AND ONE THING IS MEASURED BUT NOT COUNTED: `sayOverflow`, the sentence running
 * past its depth clamp. See the note beside it — the clamp is the sentence's
 * designed elastic behaviour, the same exemption the title's ellipsis and the
 * launch label's already get, so it is reported for eyes rather than scored.
 * A horizontal clip on the same node still counts.
 *
 * The selector was `.live-tool, .said-text` until PR 3 fixed half of it: there
 * has never been a `.said-text` on this page (the shipped sentence was
 * `.live-tool.said`, which the other half already matched), and the fix left the
 * check pointing at a class that PR 4 then moved. It names the real one now.
 *
 * `.live-say` IS FOUND FROM THE BLOCK, NOT FROM THE ROW, and that is the one
 * place this measurement cannot use `row.querySelector`: the sentence is a
 * SIBLING of the row it belongs to (a child of `.live-row` for a session, of
 * `.live-kid` for a `main loop` or agent row), so a row-scoped query would find
 * nothing and report every sentence on the panel as absent.
 */
const MEASURE = `
(() => {
  const panel = document.querySelector(".live-panel");
  if (!panel) return { error: "no .live-panel on the page" };
  ${hideChips ? `for (const c of panel.querySelectorAll(".live-since")) c.style.display = "none";` : ``}
  const clipped = (n) => !!n && n.scrollWidth > n.clientWidth + 1;
  const text = (n) => (n && n.textContent) || "";
  const rows = [];
  // THE BLOCKS, which are a different thing from the rows below and the reason
  // this list exists at all. A ".live-row" is the whole SESSION block — its
  // parent line, its "main loop" row, its subagents, its sentences — and what
  // the phone arm asks is how tall that block is and how wide its text column
  // is. The loop below iterates ".live-parent, .live-krow" INSIDE it, so
  // "row.clientWidth" there is a line's width, not a block's; the two answer
  // different questions and both are reported under their own names.
  const blocks = [];
  let defects = 0;
  for (const blockEl of panel.querySelectorAll(".live-row")) {
    const brect = blockEl.getBoundingClientRect();
    blocks.push({
      // The block's identity on the wire — src/liveview.ts sets it here and
      // nowhere else, so a height can be read against the fixture session that
      // produced it rather than against a position in the list.
      session: blockEl.dataset.session || "",
      y: Math.round(brect.top + window.scrollY),
      heightPx: Math.round(brect.height),
      // ".live-row"'s OWN clientWidth: the text column every line in the block
      // is laid out inside, and the box a margin-inline inset would shrink.
      textPx: Math.round(blockEl.clientWidth),
    });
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
      // THE SENTENCE LINE, off the row's PARENT — see the header. A parent row's
      // sentence is the ".live-say" directly inside ".live-row"; a child row's is
      // the one inside its own ".live-kid". ":scope >" keeps a session's sentence
      // from being credited to its "main loop" row, and vice versa.
      // NO BACKTICKS IN HERE: this comment lives inside the MEASURE template
      // literal, and one would close it and break the whole rig (the same trap
      // the stylesheet in src/styles.ts documents for itself).
      const say = row.parentElement
        ? row.parentElement.querySelector(":scope > .live-say")
        : null;
      const starved = clipped(main);
      // A SUPPRESSED REPEAT IS NOT A CLIPPED NAME. The project-once rule caps
      // the cell at zero width and leaves the text in the DOM (so the phone
      // block can take it back), which makes \`scrollWidth > clientWidth\` true
      // by construction on every repeat. Counting those would report the cheap
      // win as five new defects.
      const projClipped = !!proj && !proj.classList.contains("repeat") && clipped(proj);
      const tailClipped = clipped(tail);
      // THE CLIP IS THE MEASURED NODE, NOT ".live-say" (live-uniform PR 4). The
      // clamp moved onto a child — ".live-say-clip.clamped" carries the
      // max-height and the overflow, while ".live-say" declares neither — so
      // both checks below read the clip when there is one. Measuring the old
      // node did not FAIL, which is the dangerous part: a block with visible
      // overflow has scrollHeight === clientHeight, so the clamp column printed
      // 0 on every row at every width and looked like a clean panel.
      const clip = say ? say.querySelector(":scope > .live-say-clip") : null;
      const sayBox = clip || say;
      const sayClipped = clipped(sayBox);
      // THE CLAMP, REPORTED AND NEVER COUNTED — the sentence running past the
      // reader's chosen depth. Measured on the VERTICAL axis because that is the
      // axis the clamp works on: the clip's max-height cuts the box at
      // "--say-lines" lines, so a longer sentence overflows in HEIGHT, not in
      // width, and the horizontal check above cannot see it at all.
      // WHY IT IS NOT A DEFECT: the depth clamp is the sentence's DESIGNED
      // elastic behaviour, exactly as the ellipsis is the title's and the launch
      // label's — those are already reported-not-counted here for the same
      // reason. The row grows its own "more" control when it engages, and the
      // full source text is in the line's own tooltip whatever it does. What IS
      // a defect is a HORIZONTAL clip, which means the layout failed rather than
      // the design engaging: that is "sayClipped" above and it still counts.
      const sayOverflow = !!sayBox && sayBox.scrollHeight > sayBox.clientHeight + 1;
      if (starved) defects++;
      if (projClipped) defects++;
      if (tailClipped) defects++;
      if (sayClipped) defects++;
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
        hasSay: !!say,
        sayClipped,
        sayOverflow,
        // WHAT ".live-marks" IS DOING, on the row where it exists. It is the
        // parent line's second cell — the compacting chip, the honesty markers,
        // the count and the attention message — and since live-row v3 PR 4 it
        // carries the COUNT that the tool tail used to render for it. It clips
        // from the right by design (that is its job), so this is REPORTED and
        // never counted: what would be a defect is main's own starvation, which
        // is already measured. The width is what a reader of these numbers wants
        // when a chip goes missing at one width and not another.
        marksPx: Math.round(
          row.querySelector(".live-marks")
            ? row.querySelector(".live-marks").getBoundingClientRect().width
            : 0,
        ),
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
  // THE PAGE HEADER, measured because PR 5 of the phone campaign proposes to
  // hide half of it: it is the tallest single thing between the top of the
  // document and the first row, and "chrome above row 1" is only actionable
  // split into the header and the rest.
  const header = document.querySelector("header");
  return {
    panelPx: Math.round(panel.getBoundingClientRect().width),
    documentPx: Math.round(document.documentElement.scrollWidth),
    viewportPx: window.innerWidth,
    headerPx: Math.round(header ? header.getBoundingClientRect().height : 0),
    rows,
    blocks,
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
  /**
   * THE ARM'S SHORT NAME, and the reason it is a field rather than the first
   * word of `label`: the summary line used to key on `label.split(" ")[0]`, and
   * two arms are 560px — the panel one and the viewport one — so it printed
   * `560px=3  …  560px=0` and a reader could not tell which layout either
   * number belonged to. `<width>-<mode>` distinguishes them by construction.
   */
  key: string;
  /**
   * The activity window the run was measured under — `--window`'s value, or
   * "7d (default)" when unset. Carried per arm so a `--window weekly` JSON is
   * distinguishable from a default one; the header's chip label (and so its
   * wrap behaviour and height) depends on it.
   */
  window: string;
  mode: "panel" | "viewport" | "phone";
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
    hasSay: boolean;
    sayClipped: boolean;
    sayOverflow: boolean;
    marksPx: number;
    chips: number;
  }[];
  documentPx: number;
  /** The page `<header>`'s height — the top half of the chrome above row 1. */
  headerPx: number;
  /** `.live-row` blocks, in panel order: what the phone arm is about. */
  blocks: { session: string; y: number; heightPx: number; textPx: number }[];
  /** Document y of the first block — the chrome above row 1, all of it. */
  firstRowY: number;
  /** `.live-row`'s clientWidth (the first block's) — see `textPxMin/Max`. */
  textPx: number;
  /** The narrowest `.live-row` clientWidth across the blocks. */
  textPxMin: number;
  /** The widest. Equal to `textPxMin` on a panel where every block shares it. */
  textPxMax: number;
  /**
   * EVERY BLOCK'S HEIGHT ADDED. Not a span and not a scroll height: the gaps
   * BETWEEN blocks are not in it (that is `spanPx`), and neither is the chrome
   * above row 1 (that is `firstRowY`), so total scroll is `firstRowY + spanPx`
   * plus whatever follows the panel. This is the sum the `<= 1000px for six
   * rows` phone target is stated against, which is why it is kept beside the
   * span rather than replaced by it.
   */
  blocksPx: number;
  /**
   * FIRST ROW'S TOP TO LAST ROW'S BOTTOM — the real vertical extent of the
   * block list, gaps included. Larger than `blocksPx` by exactly the inter-block
   * gaps; still not total scroll, which also includes the chrome above row 1.
   */
  spanPx: number;
  /**
   * Blocks entirely inside `PHONE_VISIBLE_PX` with the page unscrolled — and
   * `null` on the PANEL arms, where the question is meaningless twice over.
   * Those arms run at 1600x1000, so a 752px phone screen is not the screen they
   * describe; and above 1100px `.row-top .live-panel` is `max-height: 460px;
   * overflow-y: auto` (src/styles.ts), so the panel's own scroll box is 460px
   * and a count against 752 is against the wrong box entirely. Only the arms
   * whose VIEWPORT is the scroll box — the 560px viewport run and the phone —
   * carry a number here.
   */
  rowsAtRest: number | null;
  /** The best run of consecutive blocks that fits `PHONE_VISIBLE_PX`, or null. */
  rowsScrolled: number | null;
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

  // THE DEFAULTS ARE THE OLD LITERALS, and that is the whole point of the two
  // new arguments. Every arm shares this call, so making the phone's
  // `mobile: true` the function's behaviour rather than one caller's argument
  // would have mobile-emulated the 1600x1000 panel runs too and moved the
  // baseline the phone campaign compares against, silently, in the same commit
  // that introduced the thing to compare.
  async function setViewport(
    width: number,
    height: number,
    deviceScaleFactor = 1,
    mobile = false,
  ): Promise<void> {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor,
      mobile,
    });
  }

  /**
   * THE NON-SPLIT PREFS, on their own so the phone-only path can write them.
   * They used to live inside `writeSplit`, which is why `--phone --narration-off`
   * worked at all: the phone arm never writes a split, and the only reason its
   * narration pref was set was the probe's `writeSplit(0.5)` on the way past.
   * Skipping that probe (which `--phone` now does) would have silently turned
   * `--narration-off` into a no-op on exactly the arm it is most read on.
   * Like the split, this has to be written on the dashboard's own origin and
   * needs a reload after to take effect.
   */
  async function writePrefs(): Promise<void> {
    await cdp.eval(
      narrationOff
        ? `localStorage.setItem("liveNarration", "0")`
        : `localStorage.removeItem("liveNarration")`,
    );
    // AND THE ACTIVITY WINDOW, because the HEADER is part of what the phone arm
    // measures and the window's own label is the widest thing in it. At the
    // stored default (`7d`) the chip is 47px; at `weekly` it reads `Since reset`
    // and is 99px, which is the label the header's second line either fits or
    // does not — the PR 5 fix round found the dot wrapping to a third line at
    // 360/375px on exactly that arm, at 215px of chrome against a 200px gate.
    // Left alone (not written) when the flag is absent, so an ordinary run still
    // measures the default the reader most often has.
    if (windowPref) {
      await cdp.eval(`localStorage.setItem("overviewWindow", ${JSON.stringify(windowPref)})`);
    }
  }

  async function writeSplit(frac: number): Promise<void> {
    await cdp.eval(`localStorage.setItem("splitRowTop", ${JSON.stringify(String(frac))})`);
    // Written beside the split and on every write: both prefs have to exist
    // before the page's own script reads them.
    await writePrefs();
  }

  /**
   * @param viewportPinned whether the WINDOW is this arm's scroll box — true for
   * the 560px viewport arm and the phone, false for the panel arms, where
   * `.row-top .live-panel` scrolls inside its own 460px cap and a count of rows
   * per phone screen would describe neither the screen nor the box. Decides
   * whether `rowsAtRest`/`rowsScrolled` are counted or left `null`.
   */
  async function measure(
    viewportPinned: boolean,
  ): Promise<
    Omit<RunResult, "label" | "key" | "window" | "mode" | "target" | "viewport" | "splitPref">
  > {
    const m = await cdp.eval<{
      error?: string;
      panelPx: number;
      documentPx: number;
      headerPx: number;
      rows: RunResult["rows"];
      blocks: RunResult["blocks"];
      defects: number;
    }>(MEASURE);
    if (m.error) throw new Error(m.error);
    const b = m.blocks;
    // THE TWO COUNTS, off the blocks' real geometry rather than off their
    // heights added: the gap between two blocks is part of what a reader has to
    // scroll past, so a sum of heights would overcount how many rows fit by
    // exactly the gaps it dropped.
    //
    // AT REST is anchored at the top of the document — every block that ends
    // above the fold with nothing scrolled. SCROLLED is the best a reader can
    // do by scrolling anywhere: the longest run of CONSECUTIVE blocks whose
    // first top and last bottom are within one screen.
    const rowsAtRest = viewportPinned
      ? b.filter((x) => x.y + x.heightPx <= PHONE_VISIBLE_PX).length
      : null;
    let scrolled = 0;
    for (let i = 0; i < b.length; i++) {
      let k = 0;
      while (i + k < b.length && b[i + k]!.y + b[i + k]!.heightPx - b[i]!.y <= PHONE_VISIBLE_PX) k++;
      if (k > scrolled) scrolled = k;
    }
    const last = b[b.length - 1];
    return {
      achievedPanelPx: m.panelPx,
      defects: m.defects,
      rows: m.rows,
      documentPx: m.documentPx,
      headerPx: m.headerPx,
      blocks: b,
      firstRowY: b[0]?.y ?? 0,
      textPx: b[0]?.textPx ?? 0,
      textPxMin: b.length ? Math.min(...b.map((x) => x.textPx)) : 0,
      textPxMax: b.length ? Math.max(...b.map((x) => x.textPx)) : 0,
      blocksPx: b.reduce((sum, x) => sum + x.heightPx, 0),
      spanPx: last && b[0] ? last.y + last.heightPx - b[0].y : 0,
      rowsAtRest,
      rowsScrolled: viewportPinned ? scrolled : null,
    };
  }

  const results: RunResult[] = [];

  // ---- the three PANEL widths, and the 560px VIEWPORT ---------------------
  // 1600x1000: over the 1100px breakpoint, so `.row-top` is genuinely two
  // columns and the stored fraction is what decides the live column's width.
  //
  // THE WHOLE DESKTOP HALF IS INSIDE THE `--phone` GUARD, probe included. The
  // probe's only product is `perFrac`, which only the two arms below consume, so
  // under `--phone` it was a viewport override, two full page loads and a
  // measure whose result nothing read.
  const VW = 1600;
  const VH = 1000;
  if (!phoneOnly) {
    await setViewport(VW, VH);
    // THE FIRST LOAD COMES BEFORE THE FIRST WRITE, and that order is not
    // cosmetic: `localStorage` on `about:blank` is an opaque origin and the
    // property access itself throws. The pref has to be written on the
    // dashboard's own origin, which means visiting it first and reloading.
    await load();
    await writeSplit(0.5);
    await load();
    const probe = await measure(false);
    // panel(frac) is linear in frac: probe once and solve, rather than
    // hard-coding the page's padding and the handle's column here (three places
    // that have drifted before — see CHART_COLUMN_GAP / SPLIT_HANDLE_PX).
    const perFrac = probe.achievedPanelPx / 0.5;

    for (const target of [560, 780, 1006]) {
      const want = target / perFrac;
      // The page's OWN clamp, imported rather than re-typed: this line was an
      // inline `Math.min(0.75, Math.max(0.25, …))`, which is `clampSplit`
      // spelled out with its two stops as literals — three copies of the same
      // pair of numbers, in a rig whose whole job is to report what the page
      // does.
      const frac = clampSplit(want);
      await writeSplit(frac);
      await load();
      // `false`: this arm's scroll box is the panel's own 460px cap, not the
      // window — see the note on `rowsAtRest`.
      const m = await measure(false);
      if (Math.abs(m.achievedPanelPx - target) > 3) {
        console.warn(
          `  ! ${target}px panel not reachable at ${VW}px of viewport — the split ` +
            `stops at ${SPLIT_MIN}/${SPLIT_MAX} (asked ${want.toFixed(3)}, used ${frac}, ` +
            `got ${m.achievedPanelPx}px)`,
        );
      }
      results.push({
        label: `${target}px PANEL`,
        key: `${target}px-panel`,
        window: windowLabel,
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
    // stored fraction is left where it is precisely to show it does nothing
    // here.
    await setViewport(560, 900);
    // The split pref is left where it is (it does nothing below 1100px), but the
    // narration pref is not a split and still has to be right for this run.
    await writeSplit(clampSplit(1006 / perFrac));
    await load();
    const narrow = await measure(true);
    results.push({
      label: "560px VIEWPORT (phone block)",
      key: "560px-vp",
      window: windowLabel,
      mode: "viewport",
      target: 560,
      viewport: "560x900",
      splitPref: "inert below 1100px (one column)",
      ...narrow,
    });
  }

  // ---- the 393px PHONE run ----------------------------------------------
  // An iPhone 14 Pro: 393x852 CSS px, a 3x screen, and mobile emulation on, so
  // the `width=device-width` meta in INDEX_HTML resolves the way it does on the
  // device rather than the way it does in a narrow desktop window. Same phone
  // block as the 560px run above (both are <= 560px) at the width it is
  // actually read at — and it is the arm the height numbers come from.
  //
  // WHAT `mobile: true` DOES NOT BUY, because the name promises more than the
  // flag: it is the VIEWPORT half of a device and nothing else. No user-agent
  // override and no touch emulation go with it (`Emulation.setUserAgentOverride`
  // / `setTouchEmulationEnabled` are not sent). Measured in this browser with
  // the flag on: `navigator.userAgent` still says `Macintosh; Intel Mac OS X`,
  // `navigator.maxTouchPoints` is 0, and `(hover: hover)` / `(pointer: fine)`
  // both still match while `(hover: none)` / `(pointer: coarse)` do not — the
  // only thing that moved was `innerWidth`. The sheet has no `@media (hover:
  // none)` rule today, so nothing is being missed; one added tomorrow would go
  // unexercised here and this arm would report it as fine.
  await setViewport(393, 852, 3, true);
  if (phoneOnly) {
    // The prefs the skipped probe used to write on the way past — same origin
    // rule as above, so: visit, write, reload. Without this `--phone
    // --narration-off` would measure a narrated panel and call it narration-off.
    await load();
    await writePrefs();
  }
  await load();
  const phone = await measure(true);
  results.push({
    label: "393px PHONE (iPhone 14 Pro)",
    key: "393px-phone",
    window: windowLabel,
    mode: "phone",
    target: 393,
    viewport: "393x852 @3x mobile",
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
      `narration ${narrationOff ? "OFF" : "on"}  ·  window ${r.window}  ·  ` +
        `panel measured ${r.achievedPanelPx}px  ·  document ${r.documentPx}px`,
    );
    // THE HEIGHT HALF, printed before the clip table because it is what the
    // phone campaign reads. Every figure here is measured; the counts are the
    // only derived ones and they are printed rather than left to the reader,
    // because "how many rows does a thumb get" is the acceptance item.
    console.log(
      `  chrome: header block ${r.headerPx}px · first .live-row at y=${r.firstRowY}px · ` +
        // ONE NUMBER ONLY WHEN THE BLOCKS AGREE. "every block shares it" was an
        // assertion nobody checked: the text column is a per-block box, and a
        // block that gets a different one (a scrollbar, a future inset) would
        // have been hidden behind block 0's width.
        (r.textPxMin === r.textPxMax
          ? `.live-row clientWidth ${r.textPx}px`
          : `.live-row clientWidth ${r.textPxMin}-${r.textPxMax}px (VARIES)`),
    );
    // TWO DIFFERENT HEIGHTS, PRINTED AS TWO. The sum is the one the phone
    // target ("six rows under 1000px") is stated against; the span is what a
    // reader actually scrolls past, gaps included. Neither is total scroll —
    // that is `firstRowY` on top of the span.
    console.log(
      `  ${r.blocks.length} blocks · ${r.blocksPx}px of row · span ${r.spanPx}px`,
    );
    // ROWS-PER-SCREEN ONLY WHERE THE VIEWPORT IS THE SCROLL BOX. On a panel arm
    // this described a 752px screen that arm does not have, against a panel that
    // scrolls inside its own 460px cap — "6 scrolled" inside a 460px box.
    if (r.rowsAtRest !== null && r.rowsScrolled !== null) {
      console.log(
        `  rows in ${PHONE_VISIBLE_PX}px: ${r.rowsAtRest} at rest · ${r.rowsScrolled} scrolled ` +
          `(best consecutive run)`,
      );
    }
    console.log(`  ${pad("data-session (.live-row block)", 40)}${num("y", 6)}${num("height", 8)}${num("width", 7)}`);
    for (const b of r.blocks) {
      console.log(`  ${pad(b.session, 40)}${num(b.y, 6)}${num(b.heightPx, 8)}${num(b.textPx, 7)}`);
    }
    console.log(
      // The column is `height`, so the total under it is the SUM — the span is
      // on the line above, where it cannot be mistaken for a column total.
      `  ${pad(`all ${r.blocks.length} rows (sum)`, 40)}${num("", 6)}${num(r.blocksPx, 8)}\n`,
    );
    console.log(
      `  ${pad("row", 24)}${num("main", 7)}${num("marks", 7)}${num("rail", 7)}  ` +
        `${pad("identity", 10)}${pad("project", 10)}${pad("tail", 10)}${pad("sentence", 10)}` +
        `${pad("clamp", 10)}${pad("elastic", 10)}${pad("chips", 6)}`,
    );
    for (const row of r.rows) {
      // Child rows are indented in the report the way they are on the panel, so
      // a clipped tail can be read against the row it belongs to.
      const name = row.parent
        ? (row.projectRepeat ? "= " : "") + row.name
        : "  └ " + row.name;
      console.log(
        `  ${pad(name.slice(0, 23), 24)}` +
          `${num(row.mainPx, 7)}${num(row.marksPx, 7)}${num(row.railPx, 7)}  ` +
          `${pad(row.parent ? (row.starved ? "STARVED" : "ok") : "—", 10)}` +
          `${pad(row.parent ? (row.projClipped ? "CLIPPED" : "ok") : "—", 10)}` +
          `${pad(row.hasTail ? (row.tailClipped ? "CLIPPED" : "ok") : "—", 10)}` +
          `${pad(row.hasSay ? (row.sayClipped ? "CLIPPED" : "ok") : "—", 10)}` +
          // REPORTED, NEVER SUMMED — the clamp doing its job, not a failure.
          `${pad(row.hasSay ? (row.sayOverflow ? "folded" : "fits") : "—", 10)}` +
          `${pad(row.titleEllipsis || row.labelEllipsis ? "ellipsis" : "ok", 10)}` +
          `${pad(row.chips ? String(row.chips) : "—", 6)}`,
      );
    }
    console.log(`  => ${r.defects} defect${r.defects === 1 ? "" : "s"}\n`);
  }
  console.log(
    "defects: " + results.map((r) => `${r.key}=${r.defects}`).join("  "),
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
