// The PLANS page: one row per mimir plan file, its legs on a timeline, and what
// it landed — `GET /api/plans` (`src/planrollup.ts`) on screen.
//
// Its own module on this repo's convention and on the same terms as
// `pipelineview.ts`: it imports NOTHING from `webclient.ts`, so it can be
// DOM-tested without the entry point's route render and polling timers, and it
// takes `el` from `liveview.ts` rather than re-implementing it (which is what
// `pipelineview.ts` does — a second `el` would be a second answer to how an
// attribute is set). What the entry point owes it is one line in `renderRoute`.
//
// TYPE-ONLY FROM `plans.ts`, never a value import of `planrollup.ts`: that
// module value-imports `bun:sqlite` through `./store`, and `webclient.ts` is
// bundled to `/app.js`. `test/planrollup.test.ts` pins the browser-safe side of
// that seam at declaration level; this import is the reason it exists.
//
// WHAT THIS PAGE IS FOR. `/api/pipeline` can say "session 6df781f2 landed five
// PRs"; it cannot say which PLAN they belonged to, and the plan is the unit work
// is actually planned in. So the row is the plan, and the three rendering rules
// underneath it are the ones the prototype learned by getting them wrong first:
//
//   * PARALLEL LEGS DROP TO A SECOND LANE. Two overlapping bars on one lane read
//     as one longer session, which is exactly the misreading the timeline exists
//     to prevent.
//   * A HANDOVER IS THE GAP, NOT THE BOUNDARY — a dotted rule spanning the whole
//     gap, because a tick at the seam is invisible at row scale and says nothing
//     about how long the work sat.
//   * EVERY LEG STAYS COUNTABLE. A 25-minute planning leg beside a 6-hour build
//     leg is 3% of the axis and disappears; the row's first job is "how many
//     sessions was this?", so a bar has a floor width.
//
// ...and the fourth, which is about numbers rather than pixels: BEFORE THE GATE
// PHRASES WERE STANDARDIZED, A MISSING REVIEW LINE IS NO DATA. Rendering it as
// the alarm turns the whole pre-July corpus into violations. `preStandard` is
// the payload's own per-row flag for it and this page reads it before it colours
// anything red.

import { formatDurationMinutes, formatRelative, formatTokens, formatUsd, ymd } from "./format";
import { el, projectLabel } from "./liveview";
import type { PlanLeg, PlanRollupPr, PlanRollupRow, PlansPayload } from "./plans";
import { errorText, getJSON } from "./webshared";

// ----------------------------------------------------------------- the geometry

/**
 * The floor width of a leg bar, in percent of the plan's own span.
 *
 * Taken from the prototype, where it was measured against the corpus's worst
 * ratio: `claude-usage-live-panel-phone`'s planning leg is 25 minutes beside a
 * build leg of six hours, i.e. 3% of the axis, and at row scale 3% of a 260px
 * timeline is 8px — countable. Below ~1.5% it is a smudge on the track.
 *
 * THE BAR STILL STARTS WHERE THE SESSION DID, with ONE exception, which the fix
 * round had to write down because two other places restated the rule without it:
 * a leg that ends at the axis end would start at 100% and run 1.6% past it, and
 * an absolutely-positioned overhang is a scrollbar on the row — so a FLOORED bar
 * at the very end of the axis is moved inward by up to its own floor width
 * (`left: min(left, 100 - width)`, eight bars on the real corpus). Everything
 * that points at a bar therefore has to point at its DRAWN start, not at the
 * leg's own time: see `planBarSpans` and the handover rule below.
 */
export const PLAN_LEG_MIN_PCT = 1.6;

/**
 * The floor width of a handover RULE, in percent of the plan's own span.
 *
 * The same argument as the leg floor and for the same reason — the row's caption
 * counts handovers, so a counted handover the axis does not show is a row that
 * disagrees with itself. Measured on the real corpus at the 260px desktop track
 * before this floor: 40 of 101 rules drew under a pixel and the shortest rounded
 * to 0.00px — an arrowhead with no rule behind it. 0.6% is 1.6px there and 2px
 * on the phone's full-width track.
 *
 * IT WIDENS LEFTWARD, unlike the leg floor: the rule's right end is the bar it
 * points at and must stay on it, so the overstatement goes into the tail, where
 * it says "there was a wait" rather than moving the resumption. The real gap
 * stays exact in the tooltip.
 */
export const PLAN_HANDOVER_MIN_PCT = 0.6;

/** How many lanes the timeline packs into. Two: a lane per side of "parallel". */
export const PLAN_TIMELINE_LANES = 2;

/** How many unlinked repo keys the window note names before it counts the rest. */
export const UNLINKED_REPOS_SHOWN = 4;

/** One leg, as a bar on the plan's own time axis. Percentages of the span. */
export interface PlanBar {
  legIndex: number;
  left: number;
  width: number;
  /** 1 or 2 — see `packLanes`. */
  lane: number;
  role: PlanLeg["role"];
  /** This leg's session also worked another plan — `PlanLeg.otherPlans`. */
  shared: boolean;
  title: string;
}

/** The dotted rule spanning a gap between two sequential legs. */
export interface PlanHandoverRule {
  left: number;
  width: number;
  gapHours: number;
  /** The leg the work resumed IN — the one carrying `handover`. */
  toLeg: number;
  title: string;
}

/** One merge, as a tick above the track. */
export interface PlanTick {
  left: number;
  /** Landed with no review evidence AND no stated floor — the one red mark. */
  alarm: boolean;
  title: string;
}

export interface PlanTimeline {
  bars: PlanBar[];
  handovers: PlanHandoverRule[];
  ticks: PlanTick[];
  /** The axis ends, as ISO instants — the caption's two dates. */
  from: string | null;
  to: string | null;
}

const EMPTY_TIMELINE: PlanTimeline = {
  bars: [],
  handovers: [],
  ticks: [],
  from: null,
  to: null,
};

/** One leg's DRAWN interval on the axis, in percent — what a lane holds. */
export interface PlanBarSpan {
  left: number;
  width: number;
  /** This leg's end could not be read: the lane it takes is never freed. */
  openEnded: boolean;
}

/**
 * Where each leg is DRAWN, in percent of the span — floor and end-clamp applied,
 * or null for a leg that cannot be placed at all.
 *
 * ONE PASS, BEFORE THE LANES, and that ordering is the fix round's first
 * correction. The floor and the end-clamp used to be applied AFTER `packLanes`
 * had already seated the bars on their TRUE times, so a lane could hold two legs
 * that are sequential in time and overlapping on screen: measured on the real
 * corpus, six legs were more than half covered by a later bar in their own lane
 * (`muninn-share-summary` L5 drew a 4.2px box with 3.7px of it painted over).
 * "Every leg stays countable" is what the floor is FOR, and a bar painted over
 * is not countable — so what the lanes pack is the drawn geometry, which is the
 * only geometry that can overlap.
 */
export function planBarSpans(
  legs: readonly PlanLeg[],
  pct: (iso: string) => number | null,
): (PlanBarSpan | null)[] {
  return legs.map((leg) => {
    const left = pct(leg.startedAt);
    // NO READABLE START IS NO BAR. `planTimeline` drops the leg, and this says so
    // once for both callers — the old code let such a leg match lane 1 (a
    // `findIndex` predicate that was true on the first entry) and take a lane
    // for a bar that was never drawn.
    if (left === null) return null;
    const right = pct(leg.endedAt);
    const width = Math.min(100, Math.max(PLAN_LEG_MIN_PCT, (right ?? left) - left));
    return { left: Math.min(left, 100 - width), width, openEnded: right === null };
  });
}

/**
 * Which lane each leg draws in: the first lane whose last bar has already
 * ENDED, else the second.
 *
 * Not `leg.concurrent`, though on almost every corpus plan the two agree. That
 * flag says "this leg overlapped SOMETHING ahead of it", which is the right
 * question for a count and the wrong one for a lane: three sessions overlapping
 * in a chain put legs 2 and 3 in lane 2 on top of each other, and two bars
 * stacked in one lane is the same misreading as two bars stacked in the track.
 * Greedy packing answers the question the lane actually asks — "is this row
 * free?" — and degenerates to the flag for a simple overlapping pair.
 *
 * IT PACKS DRAWN INTERVALS, NOT TIMES (`planBarSpans`, above): the question is
 * whether two BOXES collide, and after the floor and the end-clamp the boxes are
 * not the times.
 *
 * A SPAN WITH NO READABLE END KEEPS ITS LANE FOREVER. The old code left that
 * lane's end at 0, which reads as "free" to every later leg — so the one state
 * in which we cannot know whether two legs overlapped was the one state that
 * stacked them. Infinity is the conservative reading of an unknown end: the lane
 * stays busy, and the next leg drops to the parallel lane.
 *
 * With more than two simultaneous legs the third lands in lane 2 anyway (there
 * is no third lane, and inventing one would make the row taller than the text
 * beside it). It is bounded rather than correct, and the caption's "N parallel"
 * count is what stays exact. That bound is what the corpus has left after this
 * round: of the six legs a later same-lane bar covered more than half of, three
 * were the floor's doing and are gone; the other three are two rows with three
 * and four legs running at once (`claude-hivemind-reply-correlation`,
 * `muninn-architecture-review-2026-06`), where no two-lane packing exists.
 */
export function packLanes(spans: readonly (PlanBarSpan | null)[]): number[] {
  const laneEnds: number[] = [];
  return spans.map((span) => {
    // A leg with nothing to draw claims nothing — and gets lane 1 for a bar that
    // does not exist.
    if (!span) return 1;
    let lane = laneEnds.findIndex((e) => e <= span.left);
    if (lane === -1) {
      lane = laneEnds.length < PLAN_TIMELINE_LANES ? laneEnds.length : PLAN_TIMELINE_LANES - 1;
    }
    laneEnds[lane] = Math.max(laneEnds[lane] ?? 0, span.openEnded ? Infinity : span.left + span.width);
    return lane + 1;
  });
}

/** A duration in hours, as prose: minutes under an hour, hours under two days, days above. */
export function planDuration(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours)) return "—";
  if (hours >= 48) {
    const days = hours / 24;
    return `${days >= 10 ? days.toFixed(0) : days.toFixed(1)} d`;
  }
  return formatDurationMinutes(hours * 60);
}

/**
 * The whole timeline of one plan, as percentages of its own span.
 *
 * THE AXIS ENDS AT THE LAST EVENT, NOT AT THE LAST LEG. A merge can land after
 * the session that made it has stopped emitting rows (`endedAt` is the last
 * usage row, the `gh pr merge` is a tool call the ledger timestamps on its own),
 * and a tick past 100% is a tick clipped off the row. So the axis takes the
 * later of the two ends, and only then are the marks placed.
 */
export function planTimeline(row: PlanRollupRow): PlanTimeline {
  if (!row.legs.length || !row.firstAt || !row.lastAt) return EMPTY_TIMELINE;
  const t0 = Date.parse(row.firstAt);
  const lastMerge = row.prs.reduce((a, pr) => Math.max(a, Date.parse(pr.mergedAt) || 0), 0);
  const t1 = Math.max(Date.parse(row.lastAt), lastMerge);
  if (!Number.isFinite(t0) || !Number.isFinite(t1)) return EMPTY_TIMELINE;
  const span = Math.max(1, t1 - t0);
  const pct = (iso: string): number | null => {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return null;
    return Math.min(100, Math.max(0, ((t - t0) / span) * 100));
  };

  const spans = planBarSpans(row.legs, pct);
  const lanes = packLanes(spans);
  const bars: PlanBar[] = [];
  const handovers: PlanHandoverRule[] = [];
  let latestEnd: string | null = null;
  row.legs.forEach((leg, i) => {
    const span = spans[i];
    if (!span) return;
    if (leg.handover && latestEnd !== null) {
      const from = pct(latestEnd);
      if (from !== null && leg.gapHours !== null) {
        // THE RULE ENDS WHERE THE BAR IS DRAWN. It used to end at the leg's own
        // start, which is a different place for the eight corpus bars the
        // end-clamp moves inward — and the arrowhead then landed INSIDE the bar
        // it points at, by up to 3.8px. The floor is the other half: it may only
        // move the rule's TAIL, never its head.
        const to = span.left;
        const left = Math.max(0, Math.min(from, to - PLAN_HANDOVER_MIN_PCT));
        handovers.push({
          left,
          width: Math.max(0, to - left),
          gapHours: leg.gapHours,
          toLeg: leg.index,
          title:
            `handover — ${planDuration(leg.gapHours)} gap, ` +
            `work resumed in a new session (leg ${leg.index})`,
        });
      }
    }
    bars.push({
      legIndex: leg.index,
      left: span.left,
      width: span.width,
      lane: lanes[i] ?? 1,
      role: leg.role,
      shared: leg.otherPlans.length > 0,
      title:
        `Leg ${leg.index} · ${leg.role}${leg.concurrent ? " (parallel)" : ""} · ` +
        `${leg.startedAt.slice(0, 16).replace("T", " ")} · ${planDuration(leg.hours)} · ` +
        `${leg.merges} merge${leg.merges === 1 ? "" : "s"} · ${formatUsd(leg.costUSD)}` +
        (leg.otherPlans.length ? `\nalso worked: ${leg.otherPlans.join(", ")}` : ""),
    });
    if (Number.isFinite(Date.parse(leg.endedAt)) && (latestEnd === null || leg.endedAt > latestEnd)) {
      latestEnd = leg.endedAt;
    }
  });

  const ticks: PlanTick[] = [];
  for (const pr of row.prs) {
    const left = pct(pr.mergedAt);
    if (left === null) continue;
    ticks.push({
      left,
      // THE ALARM IS GATED BY `preStandard` HERE TOO, and this is where it was
      // missed first: the row's pill read "no data" while its timeline drew the
      // same merge as a red tick, so a plan from May rendered as 30 violations
      // on the axis and none in the prose. Measured on the corpus before the
      // gate: 73 red ticks across rows carrying 2 alarms between them.
      alarm: pr.silentUnreviewed && !row.preStandard,
      title:
        `${pr.prNumber === null ? "a numberless merge" : `#${pr.prNumber}`} · ` +
        `${pr.rounds} review round${pr.rounds === 1 ? "" : "s"}${pr.roundsSource === "inferred" ? " (inferred)" : ""} · ` +
        `${pr.findings} findings` +
        (pr.silentUnreviewed
          ? row.preStandard
            ? " · no review line stated, and none was standardized yet — no data"
            : " · SILENTLY UNREVIEWED"
          : ""),
    });
  }
  return { bars, handovers, ticks, from: row.firstAt, to: new Date(t1).toISOString() };
}

// --------------------------------------------------------------- the row rules

/**
 * Most recently worked first, and the backlog last.
 *
 * A plan nothing has executed has no `lastAt` at all, and sorting nulls into the
 * same key as a date puts 36 never-started plans wherever the comparator's
 * coercion happens to land them. They are their own tier, ordered by the plan
 * file's own mtime — the only "recent" a backlog plan has.
 */
export function sortPlanRows(rows: readonly PlanRollupRow[]): PlanRollupRow[] {
  return [...rows].sort((a, b) => {
    if (!!a.lastAt !== !!b.lastAt) return a.lastAt ? -1 : 1;
    if (a.lastAt && b.lastAt) return b.lastAt.localeCompare(a.lastAt) || a.slug.localeCompare(b.slug);
    return b.mtimeIso.localeCompare(a.mtimeIso) || a.slug.localeCompare(b.slug);
  });
}

/** How a row's review-shaped numbers may be rendered. See `reviewMark`. */
export interface ReviewMark {
  text: string;
  /** `bad` is the alarm and is reserved for a real one — see below. */
  tone: "bad" | "muted";
  title: string;
}

/**
 * The review mark on a row, or null when the row has nothing to say.
 *
 * TWO STATES AND THEY ARE NOT THE SAME NUMBER, which is the whole point:
 *
 *   * Every one of this plan's merges predates the day the gate phrases were
 *     standardized (`preStandard`): a missing review line is then NO DATA, not
 *     a violation — the phrase the extractor looks for did not exist yet — so
 *     the mark is muted, says "no data", and carries the date in its tooltip.
 *     `?days=365` on the pipeline page made exactly this mistake and reported
 *     the entire pre-July corpus as unreviewed.
 *   * Otherwise a silently-unreviewed merge is the alarm this whole ledger
 *     exists to raise, and it is a COUNT in danger ink. Never a percentage:
 *     one is a finding, and "3%" is not.
 */
export function reviewMark(row: PlanRollupRow, rulesStandardizedDate: string): ReviewMark | null {
  const silent = row.prs.filter((pr) => pr.silentUnreviewed).length;
  if (row.merges === 0) return null;
  if (row.preStandard) {
    return {
      text: silent ? `${silent} unreviewed — no data` : "review evidence — no data",
      tone: "muted",
      title:
        `Every merge on this plan landed before ${rulesStandardizedDate}, when the gate ` +
        "phrases were standardized. A merge with no stated review floor before that date " +
        "is no data, not a violation — so this is not the alarm.",
    };
  }
  if (!silent) return null;
  return {
    text: `${silent} silently unreviewed`,
    tone: "bad",
    title: "Landed with no review evidence and no stated review floor in any form.",
  };
}

/** The other plans this row's sessions also worked, deduped — the shared marker. */
export function otherPlansOf(row: PlanRollupRow): string[] {
  return [...new Set(row.legs.flatMap((l) => l.otherPlans))].sort();
}

// ----------------------------------------------------------------- the painting

function pill(text: string, cls = "", title = ""): HTMLElement {
  return el("span", { class: `pl-pill${cls ? ` ${cls}` : ""}`, ...(title ? { title } : {}) }, text);
}

function metric(value: string, label: string, cls = ""): HTMLElement {
  return el(
    "div",
    { class: `pl-m${cls ? ` ${cls}` : ""}` },
    el("div", { class: "pl-m-v" }, value),
    el("div", { class: "pl-m-l" }, label),
  );
}

function timelineNode(row: PlanRollupRow): HTMLElement {
  const tl = planTimeline(row);
  const box = el("div", { class: "pl-tl" }, el("div", { class: "pl-tl-track" }));
  if (!tl.bars.length) {
    box.append(
      el(
        "div",
        { class: "pl-tl-cap" },
        el("span", {}, "no session has executed this plan"),
      ),
    );
    return box;
  }
  // Rules FIRST, so a leg bar always paints over its own edge of the gap.
  for (const h of tl.handovers) {
    box.append(
      el("div", {
        class: "pl-tl-hand",
        style: `left:${h.left.toFixed(3)}%;width:${h.width.toFixed(3)}%`,
        title: h.title,
      }),
    );
  }
  for (const b of tl.bars) {
    box.append(
      el("div", {
        class:
          `pl-tl-leg pl-role-${b.role}` +
          (b.lane > 1 ? " pl-lane2" : "") +
          (b.shared ? " pl-shared" : ""),
        style: `left:${b.left.toFixed(3)}%;width:${b.width.toFixed(3)}%`,
        title: b.title,
      }),
    );
  }
  for (const t of tl.ticks) {
    box.append(
      el("div", {
        class: `pl-tl-tick${t.alarm ? " pl-alarm" : ""}`,
        style: `left:${t.left.toFixed(3)}%`,
        title: t.title,
      }),
    );
  }
  const parallel = row.concurrentLegs ? ` · ${row.concurrentLegs} parallel` : "";
  box.append(
    el(
      "div",
      { class: "pl-tl-cap" },
      el("span", {}, tl.from ? ymd(new Date(tl.from)) : "—"),
      el(
        "span",
        {},
        `${row.legs.length} leg${row.legs.length === 1 ? "" : "s"} · ` +
          `${row.handovers} handover${row.handovers === 1 ? "" : "s"}${parallel}`,
      ),
      el("span", {}, tl.to ? ymd(new Date(tl.to)) : "—"),
    ),
  );
  return box;
}

function legsTable(row: PlanRollupRow): HTMLElement {
  if (!row.legs.length) return el("div", { class: "pl-empty" }, "Never executed.");
  const body = el("tbody", {});
  for (const leg of row.legs) {
    // The join between two legs gets its OWN row. It is the thing the page
    // exists to make visible, and a number in a cell hides it.
    if (leg.handover) {
      body.append(
        el(
          "tr",
          { class: "pl-note-row" },
          el(
            "td",
            { class: "pl-note", colspan: "6" },
            `↳ handover — ${planDuration(leg.gapHours)} gap, work resumed in a new session`,
          ),
        ),
      );
    } else if (leg.concurrent) {
      body.append(
        el(
          "tr",
          { class: "pl-note-row" },
          el("td", { class: "pl-note pl-note-par", colspan: "6" }, "↳ ran in parallel with the leg above"),
        ),
      );
    }
    const shared = leg.otherPlans.length
      ? el(
          "span",
          {
            class: "pl-pill pl-violet",
            title: `This session also referenced: ${leg.otherPlans.join(", ")}`,
          },
          "shared",
        )
      : null;
    const who = el("td", { class: "pl-trunc", title: leg.title ?? leg.sessionId }, leg.title ?? leg.sessionId);
    body.append(
      el(
        "tr",
        {},
        el("td", { class: "pl-r" }, String(leg.index)),
        // THREE ROLES, THREE TONES — and it is the timeline's own encoding, not a
        // second one: a `read` bar is drawn at .55 opacity there while the table
        // gave `plan` and `read` the same violet pill, so the two halves of the
        // row disagreed about whether the distinction exists. Quiet rather than
        // faded, because a pill is border-and-text and opacity would take it
        // under the sheet's 4.5:1 floor.
        el(
          "td",
          {},
          pill(
            leg.role,
            leg.role === "build" ? "pl-info" : leg.role === "plan" ? "pl-violet" : "",
            leg.role === "read" ? "read the plan and dispatched no implementer" : "",
          ),
          ...(shared ? [" ", shared] : []),
        ),
        who,
        el("td", { class: "pl-mono" }, `${leg.host} · ${projectLabel(leg.project)}`),
        el("td", { class: "pl-r" }, planDuration(leg.hours)),
        el("td", { class: "pl-r" }, `${leg.merges || "—"} · ${formatUsd(leg.costUSD)}`),
      ),
    );
  }
  return el(
    "table",
    { class: "pl-table" },
    el(
      "thead",
      {},
      el(
        "tr",
        {},
        el("th", { class: "pl-r" }, "#"),
        el("th", {}, "role"),
        el("th", {}, "session"),
        el("th", {}, "host · project"),
        el("th", { class: "pl-r" }, "dur"),
        el("th", { class: "pl-r" }, "PRs · cost"),
      ),
    ),
    body,
  );
}

function prCell(pr: PlanRollupPr): HTMLElement {
  const label = pr.prNumber === null ? "—" : `#${pr.prNumber}`;
  // NO GUESSED LINK, ever: `url` is null both when nothing maps the repo and
  // when the merge carried no number, and a wrong link on an audit page is
  // worse than no link. The number still renders in both cases.
  if (!pr.url) {
    return el(
      "td",
      { title: pr.prNumber === null ? "a bare `gh pr merge` — no PR number to link" : `${pr.repo} is not in repoUrls` },
      label,
    );
  }
  return el("td", {}, el("a", { href: pr.url, target: "_blank", rel: "noopener" }, label));
}

function prsTable(row: PlanRollupRow, roundGapMin: number): HTMLElement {
  if (!row.prs.length) {
    return el("div", { class: "pl-empty" }, "No merge in the ledger names this plan.");
  }
  // THE SUBJECT COLUMN IS CONDITIONAL. A merge subject comes from the squash
  // message when the ledger caught one, and 71% of corpus merges have none —
  // 75 of the 107 rows with merges have none AT ALL, where the column was a
  // quarter of the table's width holding a column of dashes.
  const anySubject = row.prs.some((pr) => pr.subject);
  const body = el("tbody", {});
  for (const pr of row.prs) {
    const flags: (HTMLElement | string)[] = [];
    if (pr.silentUnreviewed) {
      flags.push(
        pill(
          row.preStandard ? "no data" : "silent",
          row.preStandard ? "" : "pl-bad",
          row.preStandard
            ? "This merge predates the gate-phrase standardization: no stated floor is no data."
            : "Landed with no review evidence and no stated floor.",
        ),
      );
    } else if (pr.unreviewed) {
      flags.push(pill("unreviewed", "pl-warn"));
    }
    if (pr.empirical) flags.push(pill("empirical", "pl-ok", "a verdict claimed the mandated empirical pass"));
    if (pr.state !== "merged") {
      flags.push(pill(pr.state, "", "the ledger saw the merge command but never a confirmation"));
    }
    body.append(
      el(
        "tr",
        {},
        prCell(pr),
        ...(anySubject
          ? [el("td", { class: "pl-trunc", title: pr.subject ?? "" }, pr.subject ?? "—")]
          : []),
        el("td", { class: "pl-r" }, `L${pr.legIndex}`),
        el(
          "td",
          {
            class: "pl-r",
            title:
              pr.roundsSource === "labelled"
                ? "from the orchestrator's own round labels"
                : pr.roundsSource === "inferred"
                  ? `inferred by clustering verdict times more than ${roundGapMin} min apart`
                  : pr.roundsSource === "assumed"
                    ? "reviewed, but nothing named a round — at least one"
                    : "no reviewer evidence",
          },
          `${pr.rounds}${pr.roundsSource === "inferred" ? "~" : pr.roundsSource === "assumed" ? "?" : ""}`,
        ),
        el("td", { class: "pl-r" }, pr.findings ? String(pr.findings) : "—"),
        el("td", {}, ...(flags.length ? interleave(flags) : ["—"])),
      ),
    );
  }
  return el(
    "table",
    { class: "pl-table" },
    el(
      "thead",
      {},
      el(
        "tr",
        {},
        el("th", {}, "PR"),
        ...(anySubject ? [el("th", {}, "subject")] : []),
        el("th", { class: "pl-r" }, "leg"),
        el("th", { class: "pl-r", title: "review rounds; ~ inferred from verdict timing, ? assumed" }, "rnd"),
        el("th", { class: "pl-r" }, "find"),
        el("th", {}, "flags"),
      ),
    ),
    body,
  );
}

function interleave(nodes: (HTMLElement | string)[]): (HTMLElement | string)[] {
  return nodes.flatMap((n, i) => (i ? [" ", n] : [n]));
}

/**
 * Is this row's slate provably paired with its merges, one for one?
 *
 * Three conditions, and a row has to meet all three: the ordinals are exactly
 * 1..n, there are no more merges than the slate has steps, and EVERY merge on
 * the row landed. Anything else and the position of a merge in `prs` (which is
 * merge ORDER) says nothing about which slate step it was.
 *
 * Measured on the corpus (2026-08-15, 51 slated rows): 2 rows number their
 * slates from 2 (`muninn-factcheck-inline-annotation` is 2/3/4 with merges
 * #401-#404) and 16 landed more merges than the plan has steps — the first two
 * are a subset of those 16, so 16 rows in all fail the first two conditions.
 * The third excludes 2 more, both claude-usage's own, for 33 paired rows.
 *
 * THE THIRD CONDITION IS THE ONE THAT IS NOT ABOUT COUNTING. `done` on a tile is
 * `i < row.landed` — an index into the merges that LANDED — while `prs[i]`
 * indexes every merge the row has, landed or not, so an unlanded merge anywhere
 * in the order slides the two apart from there on. On
 * `claude-usage-plan-overview` (slate 1..6; #156 merged, #157 merge-unconfirmed,
 * #158 merged) tile 2 painted done and said "landed as #157", which never
 * landed, while tile 3 painted NOT done and said "landed as #158", which did.
 * Pairing against the landed subset instead would not fix it: which STEP the
 * unconfirmed merge belongs to is precisely what is unknown, so every step after
 * it is a guess. The claim is dropped for the WHOLE row — including tiles
 * before the gap, which were provably right (2 corpus rows lose those) — a
 * deliberately blunt rule: partial identity beside dropped identity would
 * invite exactly the misreading the drop exists to prevent — the count on the tiles and the heading's own
 * "n unconfirmed" still carry everything the row does know.
 */
function slatePairs1To1(row: PlanRollupRow): boolean {
  return (
    row.slate.every((o, i) => o === i + 1) &&
    row.prs.length <= row.slate.length &&
    row.landed === row.prs.length
  );
}

/**
 * The plan's own PR slate beside what landed.
 *
 * IT COUNTS, IT DOES NOT IDENTIFY — the fix round's correction, and the same
 * principle as the never-guessed PR link two functions up. The strip used to zip
 * `slate[i]` to `prs[i]` and assert "PR 2 — landed as #401" from the pairing,
 * which is wrong wherever the ordinals are not 1-based (tile 2 named step 3's
 * merge) and lossy wherever there are more merges than steps (#404 rendered
 * nowhere). What the data really carries is a COUNT of landed merges, so that is
 * what fills the tiles; the identity claim survives only where it is provable.
 *
 * ONE QUANTITY PER NAME in the heading: `landed` is what the row's PRs metric
 * counts, and the heading counted `prs.length` instead — eight corpus rows
 * differ, because a `merge-unconfirmed` is not a landed PR. Both are on the
 * heading now, named apart.
 */
function slateNode(row: PlanRollupRow): HTMLElement | null {
  if (!row.slate.length) return null;
  const identified = slatePairs1To1(row);
  const steps = el("div", { class: "pl-steps" });
  row.slate.forEach((ordinal, i) => {
    const done = i < row.landed;
    const got = identified ? row.prs[i] : undefined;
    steps.append(
      el(
        "div",
        {
          class: `pl-step${done ? " pl-step-done" : ""}`,
          title: got
            ? `PR ${ordinal} — landed as ${got.prNumber === null ? "an unnumbered merge" : `#${got.prNumber}`}`
            : done
              ? // "n of m steps have a landed merge" reads as arithmetic gone
                // wrong the moment n > m: 15 of the corpus's 51 slated rows have
                // landed > steps (16 have MERGES > steps, but one of those has
                // landed 0 and paints no done tile). A plan that grew past its
                // own slate looked like a bug in
                // the page. The heading right above already names the overflow.
                `PR ${ordinal} — ${row.landed} landed across ${row.slate.length} ` +
                `step${row.slate.length === 1 ? "" : "s"}; which merge is which is not recorded`
              : `PR ${ordinal} — no merge landed for it`,
        },
        String(ordinal),
      ),
    );
  });
  const extra = row.landed - row.slate.length;
  return el(
    "div",
    { class: "pl-sect" },
    el(
      "h3",
      {},
      `Plan slate — ${row.slate.length} step${row.slate.length === 1 ? "" : "s"}, ` +
        `${row.landed} landed` +
        (row.mergeUnconfirmed ? `, ${row.mergeUnconfirmed} unconfirmed` : "") +
        (extra > 0 ? `, ${extra} beyond the slate` : ""),
    ),
    steps,
  );
}

function detailNode(row: PlanRollupRow, payload: PlansPayload): HTMLElement {
  const body = el("div", { class: "pl-body" });
  if (row.statusNote) body.append(el("div", { class: "pl-note-block" }, row.statusNote));
  body.append(
    el(
      "div",
      { class: "pl-cols2" },
      el(
        "div",
        { class: "pl-sect" },
        el(
          "h3",
          {},
          `Legs — ${row.legs.length} session${row.legs.length === 1 ? "" : "s"}, ` +
            `${row.handovers} handover${row.handovers === 1 ? "" : "s"}`,
        ),
        legsTable(row),
      ),
      el(
        "div",
        { class: "pl-sect" },
        el("h3", {}, `Merges — ${row.prs.length}`),
        prsTable(row, payload.roundGapMin),
      ),
    ),
  );
  const slate = slateNode(row);
  if (slate) body.append(slate);
  // The census is the per-agent-type dispatch fold, and it covers the plan's
  // MERGE-BEARING legs alone (`censusScope`) — so it says which legs, always.
  if (row.census.length) {
    body.append(
      el(
        "div",
        { class: "pl-sect" },
        el(
          "h3",
          {},
          `Dispatches — ${row.censusLegs} of ${row.legs.length} leg${row.legs.length === 1 ? "" : "s"} ` +
            "(the merge-bearing ones)",
        ),
        el(
          "div",
          { class: "pl-census" },
          ...row.census.map((c) =>
            pill(
              `${c.agentType} ×${c.dispatches} · ${formatUsd(c.costUSD)}`,
              "",
              `${formatTokens(c.totalTokens)} tokens · ${c.models.join(", ")}`,
            ),
          ),
        ),
      ),
    );
  }
  const foot = el("div", { class: "pl-foot" });
  if (row.url) {
    foot.append(
      el("a", { class: "pl-pill pl-info", href: row.url, target: "_blank", rel: "noopener" }, "Open plan in mimir ↗"),
    );
  }
  foot.append(pill(row.relPath, "pl-mono", row.relPath));
  if (row.tags.length) foot.append(pill(row.tags.join(" · ")));
  body.append(foot);
  return body;
}

function planRowNode(row: PlanRollupRow, payload: PlansPayload): HTMLElement {
  const article = el("article", {
    class: `pl-plan${row.backlog ? " pl-backlog" : ""}`,
    "data-slug": row.slug,
  });

  const ident = el("div", { class: "pl-ident" });
  const title = el("div", { class: "pl-title" });
  title.append(
    el("span", {
      // LOWERCASE FIRST, then strip: the sanitizer used to drop every character
      // outside `[a-z-]`, so a frontmatter `Shipped` became the class `hipped` —
      // no rule, no dot colour, and nothing anywhere that says so.
      class: `pl-dot pl-status-${(row.planStatus ?? "none").toLowerCase().replace(/[^a-z-]/g, "")}`,
      title: row.planStatus ?? "no plan_status",
    }),
    el("span", {}, row.title),
  );
  if (row.url) {
    const link = el(
      "a",
      { class: "pl-pill pl-info", href: row.url, target: "_blank", rel: "noopener", "data-stop": "1" },
      "mimir ↗",
    );
    title.append(link);
  }
  ident.append(title);
  if (row.description) ident.append(el("div", { class: "pl-desc" }, row.description));

  // THE SLUG CARRIES ITS OWN TITLE because the pill ellipsizes: the longest
  // corpus slug is 355.8px wide in a 360px viewport, and before the sheet's
  // max-width it simply ran off the row with no way to read the rest.
  const meta = el("div", { class: "pl-meta" }, pill(row.slug, "pl-mono", row.slug));
  const repos = [...new Set(row.prs.map((pr) => projectLabel(pr.repo)))];
  if (repos.length) meta.append(pill(repos.join(", ")));
  // STEPS, NOT THE GREATEST ORDINAL — the pill counted `total` (the slate's max)
  // while the detail's heading counted its LENGTH, and two corpus rows number
  // their slates from 2, so the two disagreed by one on the same row. The pill
  // counts steps like the heading does, and says so when the numbering does not
  // start at 1 rather than quietly picking one of the two.
  if (row.slate.length) {
    meta.append(
      pill(
        `${row.slate.length}-step slate` +
          (row.total !== null && row.total !== row.slate.length ? ` (numbered to ${row.total})` : ""),
      ),
    );
  }
  meta.append(pill(row.lastAt ? formatRelative(row.lastAt) : "never run"));
  if (row.handovers) meta.append(pill(`${row.handovers} handover${row.handovers > 1 ? "s" : ""}`, "pl-violet"));
  if (row.concurrentLegs) meta.append(pill(`${row.concurrentLegs} parallel`, "pl-violet"));
  // THE SHARED-SESSION MARKER. 39 merge-bearing corpus sessions clear the path
  // threshold on more than one plan and a session is assigned to exactly one of
  // them, so these are the rows whose hours and dollars were not spent on this
  // plan alone (re-measured 2026-08-15; the plan's own figure was 44, taken
  // before the join's title anchor landed). Named plans in the tooltip, a count
  // on the face — never a fraction of the cost, which the join does not know.
  const shared = otherPlansOf(row);
  if (shared.length) {
    meta.append(
      pill(
        `${row.otherPlanLegs} shared session${row.otherPlanLegs === 1 ? "" : "s"}`,
        "pl-violet",
        "A session attributed here also worked, at the same reference threshold: " +
          `${shared.join(", ")}. Its cost and hours count once, on this plan.`,
      ),
    );
  }
  if (row.hosts.length > 1) meta.append(pill(row.hosts.join(" + ")));
  const mark = reviewMark(row, payload.rulesStandardizedDate);
  if (mark) meta.append(pill(mark.text, mark.tone === "bad" ? "pl-bad" : "", mark.title));
  ident.append(meta);

  // A PLAN NOTHING RAN HAS NO MEASURED ZERO. PRs, rounds and findings already
  // said "—" on the 35 backlog rows while cost and active printed "$0.00" and
  // "0 min", which is a measurement of work that was never done — the same
  // no-data-is-not-a-violation rule this page applies to review evidence.
  const ran = row.legs.length > 0;
  const metrics = el(
    "div",
    { class: "pl-metrics" },
    metric(row.landed ? String(row.landed) : "—", "PRs"),
    metric(row.maxRounds ? String(row.maxRounds) : "—", "rounds", row.maxRounds >= 3 ? "pl-hot" : ""),
    metric(row.findings ? String(row.findings) : "—", "findings"),
    metric(ran ? formatUsd(row.costUSD) : "—", "cost"),
    metric(planDuration(ran ? row.activeHours : null), "active"),
  );

  const head = el("div", { class: "pl-head" }, ident, el("div", {}, timelineNode(row)), metrics);
  article.append(head);

  // Expand in place rather than repainting the list: 177 rows is a repaint the
  // reader would feel on every disclosure, and the detail is this row's alone.
  let detail: HTMLElement | null = null;
  head.onclick = (ev) => {
    if ((ev.target as HTMLElement | null)?.closest?.("[data-stop]")) return;
    if (detail) {
      detail.remove();
      detail = null;
      article.classList.remove("pl-open");
      return;
    }
    detail = detailNode(row, payload);
    article.append(detail);
    article.classList.add("pl-open");
  };
  return article;
}

function tilesNode(payload: PlansPayload): HTMLElement {
  const t = payload.totals;
  const tile = (label: string, value: string): HTMLElement =>
    el("div", { class: "pl-tile" }, el("div", { class: "pl-tile-l" }, label), el("div", { class: "pl-tile-v" }, value));
  return el(
    "div",
    { class: "pl-tiles" },
    tile("plans", String(t.plans)),
    tile("executed", String(t.executed)),
    tile("backlog", String(t.backlog)),
    tile("legs", String(t.legs)),
    tile("handovers", String(t.handovers)),
    tile("PRs landed", String(t.landed)),
    tile("findings", String(t.findings)),
    tile("cost", formatUsd(t.costUSD)),
  );
}

/**
 * What this page is showing — printed, not implied.
 *
 * IT DESCRIBES THE PAGE, NOT THE ROUTE, which is the fix round's correction. The
 * note used to render the server's `windowCaveat` verbatim ("`since` selects
 * which PLANS are shown…") and to branch on `payload.since` — and this client
 * fetches `/api/plans` with no query, so `since` is null on every render it can
 * produce. Both of those branches were unreachable, and what the reader was left
 * with was a caption explaining a control the page does not have. `?since` is
 * real and stays documented where it can be used, in `docs/api.md`; if a window
 * control is ever added HERE, the sentence comes back with it.
 */
function noteNode(payload: PlansPayload): HTMLElement {
  const note = el("div", { class: "pl-note-box" });
  note.append(
    el(
      "div",
      { class: "pl-note-line" },
      "Every plan file in the directory, and every count on a row is that plan's whole history.",
    ),
  );
  if (payload.preStandardization) {
    note.append(
      el(
        "div",
        { class: "pl-caveat" },
        `This window reaches back past ${payload.rulesStandardizedDate}, when the gate phrases ` +
          "were standardized. On a plan whose merges all predate it, a missing review line is " +
          "no data rather than a violation, and the row says so instead of raising the alarm.",
      ),
    );
  }
  if (payload.refreshError) {
    note.append(el("div", { class: "pl-caveat" }, `Last rebuild failed: ${payload.refreshError}`));
  }
  if (payload.totals.unlinkedPrs) {
    // The operator's to-do list, and it is a LIST OF NAMES — but on a phone the
    // corpus's 14 unlinked repo keys are a screenful (measured on the running
    // dashboard 2026-08-15, which maps no repo at all), so the names are capped
    // and the COUNT is not. The full list is one hover away and in the payload.
    const shown = payload.unlinkedRepos.slice(0, UNLINKED_REPOS_SHOWN);
    const rest = payload.unlinkedRepos.length - shown.length;
    note.append(
      el(
        "div",
        { class: "pl-note-line", title: payload.unlinkedRepos.join("\n") },
        `${payload.totals.unlinkedPrs} merge${payload.totals.unlinkedPrs === 1 ? "" : "s"} carry a PR ` +
          `number no repoUrls entry can link (${payload.unlinkedRepos.length} repo` +
          `${payload.unlinkedRepos.length === 1 ? "" : "s"}: ${shown.join(", ")}` +
          `${rest > 0 ? `, and ${rest} more` : ""})` +
          (payload.totals.numberlessMerges
            ? `; ${payload.totals.numberlessMerges} more carry no number at all.`
            : "."),
      ),
    );
  }
  note.append(
    el(
      "div",
      { class: "pl-note-line pl-dim" },
      (payload.refreshedAt
        ? `Rolled up ${formatRelative(payload.refreshedAt)} on the ingest tick`
        : "Not rolled up yet") + (payload.refreshMs === null ? "." : ` (${payload.refreshMs} ms).`),
    ),
  );
  return note;
}

/**
 * Render the Plans page into `mount`.
 *
 * `stale()` is the entry point's route guard: this awaits a fetch before its
 * single `replaceChildren`, so a reader who navigated away in the meantime must
 * not have this page painted over whatever they went to.
 */
export async function renderPlansPage(
  mount: HTMLElement,
  stale: () => boolean = () => false,
): Promise<void> {
  mount.replaceChildren(el("div", { class: "loading" }, "Loading plans…"));
  // THE FRAME IS BUILT BEFORE THE FETCH, so the error path keeps it. It used to
  // replace the whole mount with one line of text: a reader whose fetch failed
  // lost the heading and the back link with it, and the only way off the page
  // was the browser's own control.
  const back = el("a", { class: "back" }, "← All projects");
  back.onclick = () => {
    location.hash = "";
  };
  const page = el("div", { class: "pl-page" }, back, el("h1", { class: "pl-h1" }, "Plan overview"));

  let payload: PlansPayload;
  try {
    payload = await getJSON<PlansPayload>("/api/plans");
  } catch (e) {
    if (stale()) return;
    page.append(el("div", { class: "warn" }, `Error: ${errorText(e)}`));
    mount.replaceChildren(page);
    return;
  }
  if (stale()) return;

  if (!payload.configured) {
    // Absence is this surface's off switch, and it is a CONFIG fact: no
    // `planDir` on this host. Saying so beats an empty list that reads as "no
    // plans exist".
    page.append(
      el(
        "div",
        { class: "pl-empty" },
        "No plan directory is configured on this host (`planDir` in claude-usage.json).",
      ),
    );
    mount.replaceChildren(page);
    return;
  }

  page.append(tilesNode(payload), noteNode(payload));
  const rows = sortPlanRows(payload.plans);
  if (!rows.length) {
    page.append(el("div", { class: "pl-empty" }, "The plan directory holds no plan files."));
  } else {
    page.append(el("div", { class: "pl-rows" }, ...rows.map((row) => planRowNode(row, payload))));
  }
  mount.replaceChildren(page);
}
