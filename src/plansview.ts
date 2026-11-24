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

import { renderCampaignCard, verdictMissingSuffix } from "./campaigncard";
import { formatDurationMinutes, formatRelative, formatTokens, formatUsd, ymd } from "./format";
import { el, projectLabel } from "./liveview";
import type { PlanLeg, PlanRollupPr, PlanRollupRow, PlansPayload } from "./plans";
// A VALUE import, and browser-safe on purpose: `rework.ts` value-imports only
// `plans.ts` (one regex), so nothing `bun:sqlite`-shaped rides in with it. The
// cell, the sort key and the chip all read the split through these two, which is
// what keeps them from disagreeing about the same row.
import {
  CENT_USD,
  RATIO_MIN_BUILD_USD,
  dispatchedUSD,
  hasTypedDispatch,
  reworkReading,
} from "./rework";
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
  /**
   * How many review waves this merge took — what makes a tick TALL.
   *
   * The axis already draws one mark per merge and the round count was reachable
   * only by hovering it. Carrying it here turns the same mark into the answer to
   * "which PR went round and round" at no extra ink. ZERO means no round was
   * readable at all, and draws like a plain tick: absence of evidence is not a
   * fix round.
   */
  rounds: number;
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
      rounds: pr.rounds,
      title:
        `${pr.prNumber === null ? "a numberless merge" : `#${pr.prNumber}`} · ` +
        `${pr.rounds} review round${pr.rounds === 1 ? "" : "s"}${pr.roundsSource === "inferred" ? " (inferred)" : ""} · ` +
        `${pr.findings} findings${verdictMissingSuffix(pr.verdictMissing)}` +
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

/**
 * THE ORDERINGS — the control this page did not have.
 *
 * Recency was the only order for as long as the page existed, and it is the
 * wrong one for the question the review numbers are on the page to answer: a PR
 * that took four review rounds sits wherever its plan's last leg happens to
 * fall, and finding it meant pressing the "3+ rounds" chip and reading every
 * surviving row's tooltips. A chip narrows; only an order RANKS.
 *
 * Every key here is DESCENDING and falls back to recency, so the second-order
 * arrangement is the one the reader already knows. Rows the key cannot speak for
 * — no rounds read, nothing executed — sort to the bottom rather than to zero:
 * the tiers are "this plan reworked a lot", "it did not" and "we cannot tell",
 * and a `?? 0` merges the last two.
 */
export const PLAN_SORTS = [
  { key: "recent", label: "recent" },
  { key: "rounds", label: "review rounds" },
  { key: "rework", label: "rework spend" },
  { key: "findings", label: "findings" },
  { key: "cost", label: "cost" },
  { key: "active", label: "active time" },
] as const;

/** DERIVED from the array above, so `planSortValue`'s switch cannot fall behind it. */
export type PlanSortKey = (typeof PLAN_SORTS)[number]["key"];

/** Is this a sort key the page offers? Guards the value read out of the hash. */
export function isPlanSortKey(value: string): value is PlanSortKey {
  return PLAN_SORTS.some((s) => s.key === value);
}

/**
 * The rank a key gives a row, or **null** for "this row cannot be ranked by this
 * key" — which is not last place, it is off the ladder. See `sortPlansBy`.
 *
 * `rounds` ranks on the WORST merge first and the amount of rework second
 * (`maxRounds` then `reworkRounds`), because "we reviewed one PR four times" and
 * "we reviewed four PRs twice" are different problems and the first is the one
 * the reader came for. The pair is packed into one number — `maxRounds * 100 +
 * reworkRounds` — rather than threaded through the comparator, and 100 is not a
 * guess: measured on the production corpus 2026-08-17 (~185 rows), the largest
 * `reworkRounds` is 10 and the largest `maxRounds` is 4, so a plan would have to
 * land 100 extra review waves before the second term could overflow the first.
 *
 * `findings`, `cost` and `active` ask their own version of the same "can this
 * row be ranked" question, and the answer is never the row's zero: a plan that
 * merged and had nothing found is KNOWN CLEAN and belongs above the backlog,
 * while a plan nothing has executed has no findings to have found. One
 * exception the key does not see: a merged row whose zero comes only from
 * verdict-missing reviews (ruling E3) is NOT known clean, yet still ranks 0.
 *
 * That is ALMOST the rule the metric cells print a `—` for, and where it differs
 * is worth naming, because NO cell keys off exactly what its sort key does:
 *
 *  - `findings`: the cell prints `—` for a zero (`row.findings ? … : "—"`), this
 *    key ranks on `row.merges` and so gives a merged row's zero a real 0 — 18
 *    corpus rows on 2026-08-17 have findings 0 with merges above 0. Known clean
 *    (absent verdict-missing reviews) is a measurement and the cell has no glyph for it; the ladder does, and it
 *    is above the plans nothing has executed.
 *  - `cost` and `active`: both cells key off `legs.length`, the same gate this
 *    does, so their `—` and this key's null agree row for row.
 *  - `rework`: the cell and this key call the SAME `hasTypedDispatch` on the
 *    same split, so they cannot drift — a `0×` cell ranks 0 and a `—` cell is
 *    unrankable, and `test/plansview.test.ts` asserts the pair rather than each
 *    side's own arithmetic.
 *
 * It is `merges` versus `legs.length` that opens the `findings` gap, and the gap
 * is wide: measured on the production corpus 2026-08-18 (185 rows), 38 rows have
 * findings 0 with legs but no merge (it was 39 the evening before — it drifts). This key seats all of them below the 18
 * known-clean rows instead of beside them, which is the whole point of asking
 * `merges` rather than `legs.length` here.
 */
export function planSortValue(row: PlanRollupRow, key: PlanSortKey): number | null {
  switch (key) {
    case "rounds":
      return row.maxRounds ? row.maxRounds * 100 + row.reworkRounds : null;
    // THE MONEY, NOT THE RATIO: $2 against $1 outranks $600 against $400 on the
    // quotient, and a reader choosing this order is looking for where the money
    // went. The ratio is what the CELL says; the order is the size. The tiers
    // come from `hasTypedDispatch` — the cell's own gate, so the ladder and the
    // cell cannot disagree about which tier a row is in; `typedUSD` says what
    // the three are.
    case "rework":
      return hasTypedDispatch(row.rework) ? row.rework.reworkUSD : null;
    case "findings":
      return row.merges ? row.findings : null;
    case "cost":
      return row.legs.length ? row.costUSD : null;
    case "active":
      return row.legs.length ? row.activeHours : null;
    case "recent":
      return null;
  }
}

/**
 * Rows in the chosen order, recency-tie-broken.
 *
 * Built on top of `sortPlanRows` rather than beside it: that function owns the
 * backlog tier and the null-`lastAt` rule, and re-deriving them here would be a
 * second answer to "what does recent mean" that could drift from the first.
 */
export function sortPlansBy(rows: readonly PlanRollupRow[], key: PlanSortKey): PlanRollupRow[] {
  const byRecency = sortPlanRows(rows);
  if (key === "recent") return byRecency;
  const rank = new Map(byRecency.map((r, i) => [r.slug, i]));
  return byRecency.sort((a, b) => {
    const va = planSortValue(a, key);
    const vb = planSortValue(b, key);
    if (va === null || vb === null) {
      if (va !== vb) return va === null ? 1 : -1;
    } else if (va !== vb) {
      return vb - va;
    }
    // A slug the recency pass never saw cannot exist — the map is built from the
    // same array — but if one ever did, `?? 0` would seat it at the TOP of its
    // tier, which is the opposite of every other unknown on this page. Infinity
    // sends it to the bottom, the same direction an unrankable value goes; the
    // equality guard is there because `Infinity - Infinity` is NaN, which a
    // comparator must never return.
    const ra = rank.get(a.slug) ?? Infinity;
    const rb = rank.get(b.slug) ?? Infinity;
    return ra === rb ? 0 : ra - rb;
  });
}

/**
 * THE PROVENANCE OF THE NUMBER THE ROUNDS CELL PRINTS — `~`, `?`, or nothing.
 *
 * The same two marks the opened row's merges table already puts beside a merge's
 * round count, on the header cell that summarizes them, so the two cannot
 * disagree about the same row. It matters because the ORDER ranks on `maxRounds`
 * — which folds in the clustered estimate (`inferred`) and the reviewed-but-
 * unnamed floor (`assumed`) — while the `2+ rounds` / `3+ rounds` chips
 * deliberately count labelled rounds only. Ranking on labelled rounds instead
 * would leave 71 of the corpus's 96 rows with a round count unrankable (measured
 * 2026-08-17) — every plan whose orchestrator never wrote a round label falls off
 * the ladder — so the order ranks the same number the cell prints, and the mark
 * says what that number rests on.
 *
 * The STRONGEST source among the merges that tie at the maximum wins, so a max
 * that a labelled merge reaches is unmarked even when an estimated merge reaches
 * it too: the number is stated by at least one merge. Measured 2026-08-17 over
 * the corpus's 96 rows with a round count: 25 unmarked, 56 `~`, 15 `?` — and the
 * four rows at the top of `?sort=rounds` (maxRounds 4, 4, 4, 3) are all labelled.
 */
export function maxRoundsMark(row: PlanRollupRow): string {
  if (!row.maxRounds) return "";
  const at = row.prs.filter((pr) => pr.rounds === row.maxRounds);
  if (at.some((pr) => pr.roundsSource === "labelled")) return "";
  if (at.some((pr) => pr.roundsSource === "inferred")) return "~";
  // Everything left is `assumed`, and the fourth source — `none` — cannot reach
  // here: a PR only carries it with `rounds: 0`, and this row's max is above 0
  // (`plans.ts`, where `assumed` exists precisely so a reviewed merge with no
  // named round is not left at `none`). Falling through to "" would be the one
  // wrong answer available — an unreadable provenance printed as a stated one.
  return "?";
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

// -------------------------------------------------------------------- the facets

/** One chip: a predicate over a plan row, plus the label and the hash token. */
export interface PlanFacet {
  /** `<group>:<value>` — what the hash carries. Unique across every group. */
  key: string;
  label: string;
  test: (row: PlanRollupRow) => boolean;
  /**
   * What THIS chip's predicate does that its label cannot say, above the
   * general definition of the count — the `specific` half of `define()`.
   *
   * It is a statement about the PREDICATE, not a definition of a number, which
   * is why it lives here rather than in `planGlossary`: "rounds" means one
   * thing on this page and the glossary says it once, but "this chip counts
   * only the merges whose rounds were stated" is a fact about the filter. The
   * two chips that narrow harder than their label suggests carry one.
   */
  note?: string;
}

/** One chip row. Chips inside it are OR'd; groups are AND'd — see `planRowMatches`. */
export interface PlanFacetGroup {
  key: string;
  label: string;
  facets: PlanFacet[];
}

/** How many repo chips the repo group offers, most merges first. */
export const PLAN_REPO_FACETS = 8;

/**
 * The order the status chips take when the corpus writes them.
 *
 * The VALUES are data-derived (below) and this only orders them: a plan_status
 * nobody has heard of still gets a chip, at the end, rather than a row that no
 * combination of chips can reach. The list is the lifecycle's own order, which
 * is not alphabetical and is what a reader scans for.
 */
const STATUS_ORDER = ["proposed", "ready", "in-flight", "shipped", "blocked", "superseded"];

/** The status chip key for a row — the same normalization the status DOT takes. */
function statusValue(row: PlanRollupRow): string {
  return (row.planStatus ?? "").toLowerCase().trim();
}

/**
 * The chip rows, built from the payload the page is about to render.
 *
 * TWO KINDS OF GROUP, and the split is deliberate. `status`, `repo` and `host`
 * are DATA-DERIVED — whatever values the corpus actually writes — because a
 * hard-coded list is a row the chips cannot reach the first time someone writes
 * a new `plan_status` or lands in a new repo, and nothing would say so. The
 * other three are FIXED predicates, because "2+ handovers" is a question, not a
 * value, and no amount of reading the corpus produces it.
 *
 * A FIXED CHIP THAT MATCHES NOTHING IN THE WHOLE CORPUS IS DROPPED rather than
 * shown disabled. It is not a filter — it is a control whose only possible
 * answer is the empty list — and on a deployment that has never run a campaign,
 * or never worked a plan on both machines, several of these would be exactly
 * that. The live counts below are a different thing: a chip that matches nothing
 * UNDER THE CURRENT SELECTION stays, dimmed, because that zero is news about the
 * selection rather than about the corpus.
 */
export function planFacetGroups(rows: readonly PlanRollupRow[]): PlanFacetGroup[] {
  const groups: PlanFacetGroup[] = [];

  const statuses = [...new Set(rows.map(statusValue))];
  statuses.sort((a, b) => {
    // Unknown values sort after the lifecycle, and "" (no plan_status at all)
    // after those: it is the absence of an answer, not one of the answers.
    const rank = (s: string) => (s === "" ? 2 : STATUS_ORDER.includes(s) ? 0 : 1);
    return rank(a) - rank(b) || STATUS_ORDER.indexOf(a) - STATUS_ORDER.indexOf(b) || a.localeCompare(b);
  });
  if (statuses.length > 1) {
    groups.push({
      key: "status",
      label: "status",
      facets: statuses.map((s) => ({
        key: `status:${s}`,
        label: s === "" ? "no status" : s,
        test: (row: PlanRollupRow) => statusValue(row) === s,
      })),
    });
  }

  const fixed = (key: string, label: string, facets: PlanFacet[]): void => {
    // See the note above: a chip no row in the corpus can satisfy is not shown.
    const live = facets.filter((f) => rows.some((r) => f.test(r)));
    if (live.length) groups.push({ key, label, facets: live });
  };

  fixed("shape", "shape", [
    { key: "shape:handover", label: "handed over", test: (r) => r.handovers >= 1 },
    { key: "shape:handover2", label: "2+ handovers", test: (r) => r.handovers >= 2 },
    { key: "shape:parallel", label: "parallel sessions", test: (r) => r.concurrentLegs >= 1 },
    { key: "shape:shared", label: "shared sessions", test: (r) => r.otherPlanLegs >= 1 },
    { key: "shape:multirepo", label: "multi-repo", test: (r) => new Set(r.prs.map((p) => p.repo)).size > 1 },
    { key: "shape:multihost", label: "both machines", test: (r) => r.hosts.length > 1 },
    { key: "shape:campaign", label: "campaign merges", test: (r) => r.prs.some((p) => p.mode === "campaign") },
  ]);

  // THE ROUNDS CHIPS COUNT STATED ROUNDS ONLY, and that is the plan's own
  // named risk being honoured rather than shipped: the clustered estimate "has
  // never been validated against a hand count — do that before it is given a
  // filter chip that implies precision". It has not been, so the chip does not
  // imply it. Measured on the production corpus: the ungated chip returned 22
  // rows for "2+ rounds" and 11 of them took their maximum from an inferred
  // (`~`) source, i.e. half the answer was the unvalidated estimate.
  //
  // `pr.rounds` on a labelled merge, not `rr.labelled`: `rounds` is what the
  // row's own cell prints, and a chip that disagreed with the number beside it
  // would be a third answer to the same question.
  const labelledRounds = (row: PlanRollupRow): number =>
    row.prs.reduce((a, p) => (p.roundsSource === "labelled" ? Math.max(a, p.rounds) : a), 0);
  const ROUNDS_NOTE =
    "Counts only merges whose round count comes from the orchestrator's own ROUND LABELS. " +
    "A round estimated by clustering verdict times (the `~` in a rounds cell) is left out: " +
    "that estimate has never been checked against a hand count, and a filter chip would " +
    "state a precision it does not have.";

  fixed("review", "review", [
    { key: "review:r2", label: "2+ rounds", test: (r) => labelledRounds(r) >= 2, note: ROUNDS_NOTE },
    { key: "review:r3", label: "3+ rounds", test: (r) => labelledRounds(r) >= 3, note: ROUNDS_NOTE },
    // THE SPEND CHIP, beside the two count chips — the same question asked of
    // the money instead of the waves, and they do not select the same rows: a
    // plan can pass every PR in one round and still have spent three dollars
    // reviewing per dollar building, which is the shape that says the code was
    // hard to get right rather than that the process was slow.
    //
    // THE PREDICATE IS `isHotRework`, shared with the cell's warn ink, and it
    // reads the tenth the cell PRINTS — see there. The rows with rework and no
    // build spend are real and often large; they are excluded rather than
    // ranked, and they are on the page as their own dollar figure in the cell,
    // not as a ratio this chip could rank.
    {
      key: "review:rework2",
      label: "2× rework spend",
      test: (r) => isHotRework(r),
      note:
        "Rows whose dispatched review-and-fix spend is at least 2.0× their dispatched build " +
        "spend, judged on the tenth the cell prints — a raw 1.96 prints 2.0× and qualifies. " +
        `Only rows with at least $${RATIO_MIN_BUILD_USD} of labelled build spend can qualify — on the rest ` +
        "the building happened in the main loop, which carries no label, and there is no " +
        "denominator to divide by rather than a small one.",
    },
    // THE ALARM CHIP CARRIES THE PAGE'S OWN GATE. `preStandard` means a missing
    // review line is no data rather than a violation, and a chip that ignored
    // that would hand the reader a list of "silently unreviewed" plans the rows
    // underneath it all render as "no data" — the page disagreeing with its own
    // filter. The pre-standard rows get their own chip beside it instead.
    {
      key: "review:silent",
      label: "silently unreviewed",
      test: (r) => !r.preStandard && r.prs.some((p) => p.silentUnreviewed),
    },
    // ...and the chip beside it is the rows that HAVE something missing, not
    // every row from before the standardization. `preStandard` is
    // `prs.length > 0 && every(…)` (src/plans.ts), so the old
    // `preStandard && merges > 0` had a dead second clause and matched all 78
    // pre-standard rows on the production corpus. Only 39 render the `no data`
    // pill this chip's label names (most of the other 39 are fully reviewed;
    // a handful carry a warn pill or only unconfirmed merges — still not this
    // pill). What the reader asked for by pressing it is the 39 that do.
    {
      key: "review:nodata",
      label: "review — no data",
      test: (r) => r.preStandard && r.prs.some((p) => p.silentUnreviewed),
      note:
        "Plans carrying a merge with no review evidence, ALL of whose merges landed before " +
        "the gate phrases were standardized — so the absence is no data rather than the " +
        "alarm. A pre-standard plan whose merges were reviewed is not in it.",
    },
    // THE SAME GATE, and it was missing here: on the production corpus 45 of
    // 45 matches were pre-standard rows, where the empirical pass did not yet
    // exist to be claimed. The chip was reporting the absence of a rule as a
    // breach of it — this page's founding misreading, in the one place the
    // gate had not been applied. (It leaves the chip matching nothing on
    // today's corpus, so the bar drops it, which is the correct answer: every
    // merge landing since the standardization does claim one.)
    {
      key: "review:noempirical",
      label: "no empirical pass",
      test: (r) => !r.preStandard && r.merges > 0 && !r.prs.some((p) => p.empirical),
      note:
        "Plans whose merges all landed AFTER the gate phrases were standardized, and none " +
        "of which claimed the empirical pass. Pre-standard plans are excluded: the pass was " +
        "not mandated then, so its absence there is no data rather than a deficiency.",
    },
  ]);

  fixed("activity", "activity", [
    { key: "activity:landed", label: "has landed PRs", test: (r) => r.landed > 0 },
    { key: "activity:backlog", label: "never started", test: (r) => r.backlog },
    { key: "activity:unconfirmed", label: "merge unconfirmed or queued", test: (r) => r.mergeUnconfirmed > 0 },
    { key: "activity:slate", label: "has a slate", test: (r) => r.slate.length > 0 },
  ]);

  // The repo chips are the corpus's own, capped: the production ledger names
  // 14 repo keys and a phone cannot hold that row.
  //
  // RANKED BY THE NUMBER THE CHIP SHOWS — plan ROWS, which is what every chip
  // on this bar counts — and not by merge EVENTS, which is what it used to
  // rank by. The two orders disagree on the real corpus (`/private/tmp` has 3
  // merges from 1 plan, `yggdrasil` 2 from 2), so the bar was sorted by a
  // number it does not print and read as mis-sorted by the one it does.
  //
  // THE CAP HAS A COST AND IT IS STATED RATHER THAN SOFTENED: this group,
  // unlike `status` and `host`, does NOT reach every row. 4 merge-bearing rows
  // on the production corpus are reachable by no repo chip (it was 5 under the
  // merge ranking) — see docs/dashboard.md, where the data-derived claim is
  // scoped to the two groups that really are complete.
  const repoCounts = new Map<string, number>();
  for (const r of rows) {
    for (const repo of new Set(r.prs.map((pr) => pr.repo))) {
      repoCounts.set(repo, (repoCounts.get(repo) ?? 0) + 1);
    }
  }
  const repos = [...repoCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, PLAN_REPO_FACETS);
  if (repos.length > 1) {
    groups.push({
      key: "repo",
      label: "repo",
      facets: repos.map(([repo]) => ({
        key: `repo:${repo}`,
        label: projectLabel(repo),
        test: (row: PlanRollupRow) => row.prs.some((p) => p.repo === repo),
      })),
    });
  }

  const hosts = [...new Set(rows.flatMap((r) => r.hosts))].sort();
  if (hosts.length > 1) {
    groups.push({
      key: "host",
      label: "host",
      facets: hosts.map((h) => ({
        key: `host:${h}`,
        label: h,
        test: (row: PlanRollupRow) => row.hosts.includes(h),
      })),
    });
  }

  return groups;
}

/**
 * Does this row survive the selection? OR within a group, AND across groups.
 *
 * The shape a reader expects from a faceted list, and the reason "shipped +
 * blocked" returns both rather than nothing: two chips in one group are two
 * answers to the same question. Two chips in DIFFERENT groups are two
 * questions, and both have to hold.
 *
 * A KEY NO GROUP OFFERS IS IGNORED, not treated as a filter that matches
 * nothing. Hashes are links people keep: a chip dropped from the bar (a repo
 * that fell out of the top eight, a plan_status nothing writes any more) would
 * otherwise turn every saved link naming it into a permanently empty page.
 */
export function planRowMatches(
  row: PlanRollupRow,
  groups: readonly PlanFacetGroup[],
  selected: ReadonlySet<string>,
): boolean {
  for (const group of groups) {
    const active = group.facets.filter((f) => selected.has(f.key));
    if (!active.length) continue;
    if (!active.some((f) => f.test(row))) return false;
  }
  return true;
}

/** The rows the selection leaves, in the order they came in. */
export function planRowsMatching(
  rows: readonly PlanRollupRow[],
  groups: readonly PlanFacetGroup[],
  selected: ReadonlySet<string>,
): PlanRollupRow[] {
  return rows.filter((row) => planRowMatches(row, groups, selected));
}

/**
 * The number on each chip: how many rows it would leave, given the OTHER
 * groups' current selection.
 *
 * ITS OWN GROUP IS EXCLUDED FROM THE BASE, and that is the whole design. A count
 * computed under the full selection would read 0 on every unpressed chip in a
 * group that has one pressed — "shipped" pressed, and "blocked" reading 0 when
 * pressing it would show 6 more rows.
 *
 * WHAT THE NUMBER PROMISES DEPENDS ON THE GROUP, and the two readings are not
 * the same sentence — the earlier version of this block claimed only the first
 * and was wrong about half the chips on the bar:
 *
 *   * A chip in a group with NOTHING pressed narrows, so its count is the size
 *     of the list a click would land on: an intersection preview.
 *   * A chip in a group that already has one pressed is an ALTERNATIVE, because
 *     chips inside a group are OR'd. Clicking it ADDS its rows to what is on
 *     screen — pressing `blocked` (6) beside a pressed `shipped` (110) leaves
 *     116, not 6.
 *
 * Both readings come out of the same base for the same reason: the group being
 * counted is the one group left out of it. `docs/dashboard.md` says this in the
 * same two halves.
 */
export function planFacetCounts(
  rows: readonly PlanRollupRow[],
  groups: readonly PlanFacetGroup[],
  selected: ReadonlySet<string>,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const group of groups) {
    const others = groups.filter((g) => g.key !== group.key);
    const base = rows.filter((row) => planRowMatches(row, others, selected));
    for (const facet of group.facets) counts.set(facet.key, base.filter((r) => facet.test(r)).length);
  }
  return counts;
}

// ------------------------------------------------------------------- the hash

/** The route this page lives on. The facets are its query. */
export const PLANS_HASH = "#/plans";

/**
 * The selection as a URL — a view of this page is a link.
 *
 * TWO PARAMS. `f` holds the pressed chip keys comma-separated and sorted:
 * `#/plans?f=repo%3Amuninn,status%3Ashipped`. Sorted so the same view is the
 * same string (two readers who pressed the same two chips in the other order
 * send each other the same link), and each key percent-encoded so a repo key
 * with a slash or a comma in it cannot forge a second key. `webclient.ts`
 * matches this route by PREFIX for exactly this reason. `sort` holds the order,
 * and only when it is not the default.
 */
export function planFacetHash(selected: ReadonlySet<string>, sort: PlanSortKey = "recent"): string {
  const keys = [...selected].sort();
  const params: string[] = [];
  if (keys.length) params.push(`f=${keys.map(encodeURIComponent).join(",")}`);
  // THE DEFAULT ORDER WRITES NO PARAM, so the link a reader who changed nothing
  // copies is the `#/plans` it has always been — and an old saved link, which
  // carries no `sort`, keeps meaning exactly what it meant.
  if (sort !== "recent") params.push(`sort=${sort}`);
  return params.length ? `${PLANS_HASH}?${params.join("&")}` : PLANS_HASH;
}

/**
 * The order a hash asks for, defaulting to `recent`.
 *
 * Same never-throws discipline as `planFacetSelection` — the value is decoded
 * the same way, so an escaped-but-legal spelling (`%72ounds`) names the same
 * order the encoder would have written — and one more rule: an unknown key is
 * the default rather than an error, because this value reaches `planSortValue`'s
 * switch and a typo in a hand-edited URL would otherwise be a blank page.
 *
 * THE FIRST `sort=` WITH A VALUE DECIDES, valid or not. A valueless `sort` — the
 * bare word, no `=` — is not a spelling of this param at all and is skipped, so
 * `?sort&sort=cost` is cost; the rule is about which of several `sort=` wins.
 * Scanning on for a key this page KNOWS is what it rejects: that made a
 * duplicated param answer to two rules at once — `?sort=cost&sort=rounds` meant
 * cost and `?sort=nope&sort=rounds` meant rounds — so a stale param hiding
 * behind a typo could take over the page. One param, one answer, and a bad first
 * one costs the reader the default order rather than a different one.
 */
export function planSortFromHash(hash: string): PlanSortKey {
  const q = hash.indexOf("?");
  if (q < 0) return "recent";
  for (const part of hash.slice(q + 1).split("&")) {
    const eq = part.indexOf("=");
    if (eq < 0 || part.slice(0, eq) !== "sort") continue;
    let value = part.slice(eq + 1);
    try {
      value = decodeURIComponent(value);
    } catch {
      // A malformed escape is an unreadable order, not an unreadable page.
      return "recent";
    }
    return isPlanSortKey(value) ? value : "recent";
  }
  return "recent";
}

/**
 * The selection a hash carries. Never throws.
 *
 * HAND-PARSED RATHER THAN `URLSearchParams`, which is not pedantry: that class
 * decodes the value before this code can split it, so a `%2C` inside a key —
 * exactly what the encoder writes to keep a comma out of the separator —
 * becomes a separator on the way back. Split first, decode second.
 *
 * A malformed escape (`%zz`, from a hand-edited or truncated URL) makes
 * `decodeURIComponent` throw, and the throw would be on the render path of the
 * whole page: an unreadable token is dropped instead.
 */
export function planFacetSelection(hash: string): Set<string> {
  const q = hash.indexOf("?");
  if (q < 0) return new Set();
  const out = new Set<string>();
  for (const part of hash.slice(q + 1).split("&")) {
    const eq = part.indexOf("=");
    if (eq < 0 || part.slice(0, eq) !== "f") continue;
    for (const token of part.slice(eq + 1).split(",")) {
      if (!token) continue;
      try {
        out.add(decodeURIComponent(token));
      } catch {
        // Unreadable token, readable page.
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- the glossary

/** Every derived number this page can define. See `planGlossary`. */
export type PlanTerm =
  | "showing"
  | "chipCount"
  | "plans"
  | "executed"
  | "backlog"
  | "legs"
  | "handovers"
  | "landed"
  | "findings"
  | "cost"
  | "rounds"
  | "reworkRounds"
  | "rework"
  | "sort"
  | "active"
  | "silent"
  | "silentNoData"
  | "unreviewed"
  | "empirical"
  | "shared"
  | "census"
  | "handoverGap"
  | "parallel"
  | "slate"
  | "unconfirmed"
  | "queued"
  | "merges"
  | "lastRun"
  | "campaign"
  | "unplanned";

/**
 * What every derived number on this page MEANS, in one place.
 *
 * WRITTEN BECAUSE `findings` WAS READ AS "DEFECTS IN THE CODE" ON FIRST SIGHT,
 * and it is not: it is what the reviewers SAID, summed across a fan-out, not
 * deduped and not adjudicated — so it scales with how wide the fan-out was at
 * least as much as with how bad the code was, and a 0 means "found little OR
 * did not say". A number whose name is a plain English word is exactly the kind
 * that gets read as its plain English meaning, so every one of them on this
 * page carries its definition and a visible mark that there is one to read.
 *
 * ONE OBJECT, not a title string at each site: the same number is on a tile, on
 * a row and in a section heading, and three hand-written tooltips are three
 * definitions that drift. It is a FUNCTION because two of the definitions quote
 * the payload's own constants — the clustering gap and the standardization date
 * — and a definition that hard-codes a number the server can change is the
 * failure this page's `windowCaveat` note already had once.
 */
export function planGlossary(
  payload: Pick<
    PlansPayload,
    | "roundGapMin"
    | "rulesStandardizedDate"
    | "campaignPhraseStandardizedDate"
    | "unplannedCampaigns"
  >,
): Record<PlanTerm, string> {
  // READ OFF THE CARDS, not asserted about the corpus. "Every one of them
  // predates <date>" was true of the 12 unplanned sessions this page was built
  // against and would have gone on being printed after the first post-phrase
  // campaign went unattributed. No cards, or none of them pre-phrase, and the
  // clause is simply absent rather than vacuously true.
  const cards = payload.unplannedCampaigns;
  const preStandard = cards.filter((c) => c.preStandardPhrase).length;
  const preStandardClause = preStandard
    ? ` ${preStandard} of the ${cards.length} shown predate ` +
      `${payload.campaignPhraseStandardizedDate}, so their campaign-line gates read "no data" ` +
      "rather than as violations."
    : "";
  return {
    showing:
      "How many plan rows the chips leave, out of every plan file in the directory. " +
      "Chips inside one group are OR'd; different groups are AND'd.",
    chipCount:
      "How many plan rows this chip would show, counted under the OTHER groups' current " +
      "selection — its own group is deliberately left out of that base, or every unpressed " +
      "chip beside a pressed one would read 0 while pressing it showed rows. What the " +
      "number promises depends on where it is: in a group with nothing pressed it is the " +
      "list a click lands on, but in a group that already has a chip pressed it is an " +
      "ALTERNATIVE — chips inside one group are OR'd, so clicking it adds those rows to " +
      "what is on screen rather than narrowing to them.",
    plans:
      "Plan documents in the mimir plan directory, matching the chips above — including " +
      "the ones no session has executed yet.",
    executed: "Plans at least one attributed session has worked. The rest are the backlog.",
    backlog:
      "Plans no session has executed. They are still rows: what has NOT been started is " +
      "half of what this page answers. They report no cost and no hours rather than a " +
      "measured zero.",
    legs:
      "Sessions that worked these plans, oldest first. A plan built across two handovers " +
      "has three legs. A session that also worked another plan is counted once, here.",
    handovers:
      "Boundaries where work stopped in one session and resumed in a new one. Sessions " +
      "that ran BESIDE each other are parallel, not handovers, and are counted separately.",
    landed:
      "Merges the ledger attributes to this plan and saw land. A merge the ledger saw " +
      "commanded but never confirmed is counted apart, and a squash message composed with " +
      "nothing landing is not counted at all.",
    findings:
      "Issues the REVIEWERS REPORTED, summed across every verdict on every merge of this " +
      "plan. Three things it is not: (1) not confirmed-real — a finding later judged wrong " +
      "or waived still counts; (2) not deduped across finders — a five-finder fan-out that " +
      "all flag one bug reports it five times, so this grows with the width of the fan-out " +
      "as much as with the state of the code; (3) not a cleanliness signal when low — a " +
      "verdict with no closing count contributes 0, so 0 means 'found little OR did not " +
      "say' — reviews that reported with no closing count are counted beside it as 'N " +
      "verdict-missing' (a launch that never reported is in neither). To ask whether it " +
      "was reviewed at all, read the review marks instead.",
    cost:
      "The full token cost of every session attributed to this plan — main loop and every " +
      "subagent, priced from the static table. Not just the implementation: planning and " +
      "review legs are in it. A session that also worked another plan is charged once, " +
      "here, because the join gives a session to exactly one plan.",
    rounds:
      "The most review ROUNDS any single merge of this plan needed. A round is one WAVE of " +
      "reviewers — a five-finder fan-out is round 1, sending the PR back after fixes is " +
      "round 2. Taken from the orchestrator's own round labels where they exist; where they " +
      "do not, ESTIMATED by clustering verdict times more than " +
      `${payload.roundGapMin} min apart and marked "~". That estimate has never been ` +
      'checked against a hand count. A "?" means the merge was reviewed but nothing named ' +
      "a round: at least one.",
    reworkRounds:
      "The small number beside it is every EXTRA wave this plan's merges took — the sum of " +
      "(rounds − 1) over them. The big number is the worst single merge; this is how much of " +
      "that there was. One PR reviewed four times and four PRs reviewed twice both read as " +
      '"4" alone, and they are not the same problem.',
    rework:
      "How much of this plan's DISPATCHED spend went to reviewing and fixing, per dollar " +
      "spent building — read mostly from what each subagent was sent to do (its Task label), " +
      "because `general-purpose` was the implementer, the reviewer and the scout depending on " +
      "the month; the agent type only breaks ties the label leaves open (an unlabelled " +
      "opus-finder is a review, an unlabelled Explore is a scout — a label always wins). " +
      `Shown as a ratio only where there is at least $${RATIO_MIN_BUILD_USD} ` +
      "of labelled build spend to divide by; otherwise the rework dollars alone. " +
      "THE MAIN LOOP IS ON NEITHER SIDE: it plans, applies fixes itself and writes prose in " +
      "one stream, it is the largest single slice of the money on these sessions, and nothing " +
      "in the data separates it — so a ratio that swallowed it would be deciding the answer " +
      "by assumption. Open a row to see the whole split, main loop included. " +
      "HAND-CHECKED on a 48-label sample: which side a labelled dispatch falls on was right " +
      "45 times; which HALF of rework it is (review or fix) was not, so the two are only ever " +
      "added together. Unlabelled dispatches are counted apart and never divided by, and a " +
      "plan whose dispatches were ALL unlabelled shows — rather than 0×: nothing here " +
      "can tell whether it reworked.",
    sort:
      "Which number puts the rows in order. The chips above choose WHICH plans are shown; " +
      "this chooses the order they are shown in, and the two are independent. Every order is " +
      "highest-first and falls back to most-recent. A plan the chosen number cannot speak " +
      "for — no rounds read, no dispatch to call rework, nothing executed — sorts to the " +
      "bottom rather than to zero. " +
      "Ordering by review rounds ranks on the same number the rounds cell prints, estimates " +
      'included, so a "~" row is ranked on a clustered guess: the cell says which.',
    active:
      "The sessions' own wall-clock, summed — NOT the calendar span. A plan handed over " +
      "across three days can be six hours active. Overlapping legs are summed as they ran, " +
      "so a plan with parallel sessions can be active for longer than it lasted.",
    silent:
      "Merges that landed with no review evidence AND no stated review floor in any form. " +
      "The alarm this ledger exists to raise, and the one number here that must never be " +
      "wrong in the quiet direction. A count, never a share.",
    silentNoData:
      "Merges with no stated review floor, all of them landing before " +
      `${payload.rulesStandardizedDate}, when the gate phrases were standardized. Before ` +
      "that date a missing gate line is NO DATA, not a violation — the phrase the extractor " +
      "looks for did not exist yet — which is why this is not rendered as the alarm.",
    unreviewed:
      "Merges that landed with nothing this extractor can see as a review — no verdict, no " +
      "typed `/code-review` — but whose session DID state a review floor somewhere. NOT the " +
      "alarm, and the distinction is the point: the claim was made and only the evidence is " +
      "missing. The alarm is the case beside it, where neither exists.",
    empirical:
      "A reviewer's verdict claimed the mandated empirical pass — that the changed code was " +
      "executed against real data, not merely typechecked and unit-tested. It is the " +
      "reviewer's CLAIM, recorded, not a check that the pass happened. Only merges landing " +
      `after ${payload.rulesStandardizedDate} were asked for one, so its absence on a plan ` +
      "whose merges all predate that is no data rather than a miss. (A `no empirical pass` " +
      "chip exists but counts only post-standardization rows, and the bar drops it while " +
      "nothing matches — zero rows on the corpus this was measured on.)",
    shared:
      "Legs whose session also referenced another plan often enough to clear the same " +
      "threshold this plan was joined on. The join gives each session to exactly one plan, " +
      "so these are the legs whose hours and money were not spent on this plan alone. A " +
      "count of legs, never a split of the cost — the join does not know how it divided.",
    census:
      "Subagent dispatches folded by agent type, with what they cost. It covers this plan's " +
      "MERGE-BEARING legs only — the heading says how many of the plan's legs that is — so " +
      "it is not the whole plan's dispatch history.",
    handoverGap:
      "How long the work sat between one session stopping and the next resuming. Measured " +
      "from the last usage row of the earlier leg to the first of the later one, so an idle " +
      "editor and a night's sleep look the same to it.",
    parallel:
      "This leg's session overlapped in time with one ahead of it. Parallel work is not a " +
      "handover: no time passed between them, and both are counted on the row.",
    slate:
      "The PR ordinals the plan file's own slate names, beside the count of merges that " +
      "landed. It COUNTS; it does not identify which merge is which step unless the pairing " +
      "is provable — ordinals exactly 1..n, no more merges than steps, and every merge " +
      "landed. Anything else and the position of a merge says nothing about its step.",
    unconfirmed:
      "The ledger saw the merge command but never a confirmation that it landed. Counted " +
      "apart from the landed merges rather than assumed either way.",
    queued:
      "The merge command's own result said the PR was put in a merge queue (or set to " +
      "auto-merge), not merged. It lands only when the repo's git history or the export " +
      "confirms it; a queue run can still fail or be removed.",
    merges:
      "Every merge the ledger attributes to this plan, landed or not — the landed ones, " +
      "and the ones whose confirmation never arrived.",
    lastRun:
      "When the most recent session attributed to this plan last emitted a usage row. A " +
      "plan nothing has executed has none, and sorts into its own tier at the bottom.",
    campaign:
      "One card per leg whose session ran as a CAMPAIGN — a fable-orchestrate run, which the " +
      "ledger recognises from the compressed campaign gate line on its merges (or, failing " +
      "that, from the skill span). Every number on a card is that SESSION's whole campaign " +
      "history: its campaign-mode merges, how many of them were reviewed, whether the floor " +
      "and the split check were stated, the findings across every verdict, and the session's " +
      "own tokens, cost and subagent dispatches. It is not narrowed by anything on this page " +
      "— a card under a plan row IS the whole leg. Cards used to live on the Pipeline page, " +
      "which could not say which plan a campaign belonged to.",
    unplanned:
      "Campaign sessions the ledger sees that NO plan row shows — usually because the join " +
      "found no plan for the session, by path references or by title; also a session claimed " +
      "by title whose usage rows have not synced yet. They are here so that folding the " +
      "cards into this page cannot make a campaign disappear: on the full corpus — this " +
      "page's default window — every campaign is either under a plan row or in this " +
      "section. The chips above filter PLAN ROWS and do not narrow this section. The window " +
      "does, and it narrows the two halves by DIFFERENT rules: a leg's card rides its plan " +
      "row, which is kept for a leg or a merge in the window, while a card here is kept on " +
      "its own last merge and drops whole when that falls outside." +
      preStandardClause,
  };
}

/**
 * Mark a node as carrying a definition: the tooltip AND the visible affordance.
 *
 * BOTH, ALWAYS, from one call — which is the point of the helper. A tooltip
 * nobody knows is there explains nothing, and the sheet's `.pl-def` is what
 * says it is there (a dotted underline and a help cursor). Two separate steps
 * would eventually ship one without the other, and the one that goes missing is
 * always the mark, because the author already knows the tooltip is there.
 *
 * A site with something SPECIFIC to say keeps it, above the definition: the
 * shared pill names the other plans, the rounds cell names which source that
 * number came from. The general definition follows a blank line.
 */
function define<T extends HTMLElement>(node: T, definition: string, specific = ""): T {
  node.setAttribute("title", specific ? `${specific}\n\n${definition}` : definition);
  node.classList.add("pl-def");
  return node;
}

// ----------------------------------------------------------------- the painting

/** What the painters below carry: the payload, and its glossary built once. */
interface PlanCtx {
  payload: PlansPayload;
  g: Record<PlanTerm, string>;
}

function pill(text: string, cls = "", title = ""): HTMLElement {
  return el("span", { class: `pl-pill${cls ? ` ${cls}` : ""}`, ...(title ? { title } : {}) }, text);
}

/**
 * The rounds cell in WORDS — what a screen reader gets instead of `2~+1`.
 *
 * It has to say all three things the glyphs say, because the label replaces the
 * cell's text rather than annotating it: the count, what that count rests on
 * (`~` is the clustering estimate, `?` the reviewed-but-unnamed floor, and both
 * are read here as the hedge they are) and the extra waves. Only rows whose cell
 * carries a mark or a second number get one — a bare `2` under a `rounds` label
 * already reads correctly, and a label restating it would be noise.
 */
function roundsAria(row: PlanRollupRow, mark: string): string {
  const head =
    mark === "~"
      ? `an estimated ${row.maxRounds}`
      : mark === "?"
        ? `at least ${row.maxRounds}`
        : `${row.maxRounds}`;
  const rounds = `${head} round${row.maxRounds === 1 ? "" : "s"}`;
  if (!row.reworkRounds) return rounds;
  return `${rounds}, ${row.reworkRounds} extra review wave${row.reworkRounds === 1 ? "" : "s"}`;
}

/** A pill whose number has a definition — the pill, plus the mark that says so. */
function definedPill(text: string, cls: string, definition: string, specific = ""): HTMLElement {
  return define(pill(text, cls), definition, specific);
}

/**
 * One number in the right-hand block, with an optional SECOND number beside it.
 *
 * The second is deliberately not a second metric cell: `+6` next to `4` on the
 * rounds cell is a qualification of that number — how much rework there was
 * around the worst merge — and giving it a cell of its own would put a bare `6`
 * under a label the reader has to hold in their head to read the pair.
 */
function metric(
  value: string,
  label: string,
  definition: string,
  cls = "",
  sup = "",
  aria = "",
): HTMLElement {
  // THE SECOND NUMBER IS A GLYPH, not a sentence: `2+1` read out is a sum, and
  // the `~` beside it is a tilde. So a labelled cell says the whole pair in
  // words instead, which is why the caller's `aria` has to cover the mark too.
  //
  // `role="img"` IS WHAT MAKES THE LABEL LAND. A bare `<div>` maps to `generic`,
  // and ARIA PROHIBITS naming that role, so the `aria-label` is not a name at
  // all there — it is an attribute an AT is entitled to drop. `img` is a naming
  // role, and it is the smallest one that fits: this cell is a picture of a
  // number, not a group or a status.
  //
  // ...and the role is not enough by itself. ARIA says an `img`'s children are
  // presentational; CHROMIUM DOES NOT PRUNE THEM. Measured over CDP on a
  // four-case page: `<div role="img" aria-label="…">2~<span aria-hidden>+1</span>`
  // still exposes `StaticText "2~"` un-ignored, while the same div with the
  // value ALSO inside an `aria-hidden` span exposes no children at all — the
  // same empty child list a real `<img alt>` has. So on a labelled cell every
  // glyph is wrapped and hidden and the label is the only thing left to
  // announce; on an unlabelled one the text node stays bare, because hiding it
  // there would take the number away and put nothing in its place.
  const labelled = Boolean(aria);
  const v = el(
    "div",
    { class: "pl-m-v", ...(labelled ? { role: "img", "aria-label": aria } : {}) },
    labelled ? el("span", { "aria-hidden": "true" }, value) : value,
  );
  if (sup) v.append(el("span", { class: "pl-m-sup", "aria-hidden": "true" }, sup));
  return define(
    el("div", { class: `pl-m${cls ? ` ${cls}` : ""}` }, v, el("div", { class: "pl-m-l" }, label)),
    definition,
  );
}

/**
 * A rework ratio as this page draws it — `5.5×`, `<0.1×`, `0×`.
 *
 * ONE FUNCTION FOR THE CELL AND THE SENTENCE, which state the same quotient a
 * few pixels apart: two `toFixed(1)` calls are two answers waiting to disagree
 * about a boundary.
 *
 * `<0.1×` UNDER A TENTH, never a broken-looking `0.0×` in a column whose other
 * rows say `5.5×` (measured 2026-08-18: `claude-usage-drilldown-layout-v2`,
 * $0.93 of review against $130.42 of build — 0.0071). A TRUE ZERO is `0×` and
 * not `0.0×` either: a decimal place on a zero suggests the rounded-down small
 * number `<0.1×` exists to keep separate.
 */
function ratioText(value: number): string {
  if (value === 0) return "0×";
  return value < 0.1 ? "<0.1×" : `${value.toFixed(1)}×`;
}

/**
 * Is this row's rework at least 2× — the cell's warn ink AND the `2× rework
 * spend` chip, which have to select the same rows.
 *
 * ON THE PRINTED TENTH, not the raw quotient. A row at 1.96 prints `2.0×`
 * through `ratioText`, and reading the raw value here left the page showing a
 * `2.0×` that was neither coloured nor in the chip — the page disagreeing with
 * itself in a way a reader can see. What prints `2.0×` is hot; `1.9×` (1.94
 * raw) is not. A null reading is excluded rather than ranked 0: no denominator
 * worth dividing by is not "at least 2×".
 */
function isHotRework(row: PlanRollupRow): boolean {
  const { value } = reworkReading(row.rework);
  return value !== null && Number(value.toFixed(1)) >= 2;
}

/**
 * The rework cell's face: `5.5×`, or the reason there is no ratio.
 *
 * EIGHT STATES (six faces — `docs/dashboard.md` folds the two `—` and the two
 * `0×` reasons into one row each), and collapsing any two of them tells a lie the page is otherwise
 * careful not to tell:
 *
 *   * a RATIO, where there was at least $10 of labelled build spend to divide by
 *     (`RATIO_MIN_BUILD_USD` — see `reworkReading`, where the floor is measured);
 *   * `<0.1×` for a real ratio under a tenth — see `ratioText`;
 *   * `$61.00`, the rework spend ALONE, where there is rework but no denominator
 *     (`thin-build`/`no-build`). This is not "no rework": measured on the
 *     production corpus 2026-08-18, 59 of 185 rows are in this state — 49 with no
 *     labelled build at all (it happened in the main loop, which carries no label)
 *     and 10 with some, under the $10 floor. Printing `—` there would hide real money;
 *   * `0×` where TYPED dispatches were read and none of them was review or fix —
 *     whether or not there was a denominator. A measurement, and the one cell
 *     value on this page that says a plan did not rework;
 *   * `0×` again where the rework is under half a cent (`CENT_USD`): the same
 *     claim by another route, since the alternatives are a `<0.1×` that says
 *     there WAS rework and a `$0.00` that shows a dollar figure of nothing;
 *   * `—` where nothing was dispatched at all, though the plan has legs: the
 *     whole session was the main loop, so there is nothing here to split;
 *   * `—` where every dispatch was UNLABELLED — see `typedUSD`, which carries
 *     why that is not a `0×`;
 *   * `—` on a backlog row, which reaches it through the SAME test — no legs, no
 *     dispatches — which is why there is one branch for the three and not three.
 *
 * The gate is `hasTypedDispatch` and not `legs.length`, and it is the same call
 * the `rework` sort key makes: the cell and the ladder answer "can this row be
 * spoken for" with one function, so a row printing `0×` ranks 0 and a row
 * printing `—` is unrankable, always.
 *
 * NO ARIA LABEL, unlike the rounds cell: every state here is read out correctly
 * as written (`<` is announced "less than"), so a label could only restate it.
 */
function reworkText(row: PlanRollupRow): string {
  if (!hasTypedDispatch(row.rework)) return "—";
  const { value } = reworkReading(row.rework);
  if (value !== null) return ratioText(value);
  return row.rework.reworkUSD >= CENT_USD ? formatUsd(row.rework.reworkUSD) : "0×";
}

function timelineNode(row: PlanRollupRow, g: Record<PlanTerm, string>): HTMLElement {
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
      define(
        el("div", {
          class: "pl-tl-hand",
          style: `left:${h.left.toFixed(3)}%;width:${h.width.toFixed(3)}%`,
        }),
        g.handoverGap,
        h.title,
      ),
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
        // `pl-rounds2` / `pl-rounds3` and nothing finer: measured on the corpus
        // 2026-08-17, 398 merges carry five 4-round marks and two 3-round ones,
        // so a per-round height would be a scale drawn for seven marks. Two
        // steps — "came back once", "came back more than once" — is what a 3px
        // mark can actually show.
        class:
          `pl-tl-tick${t.alarm ? " pl-alarm" : ""}` +
          (t.rounds >= 3 ? " pl-rounds3" : t.rounds === 2 ? " pl-rounds2" : ""),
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
      // THE CAPTION IS WHERE THE AXIS'S NUMBERS ARE DEFINED. The bars, the
      // dotted rules and the ticks each carry their own tooltip, but a 3px mark
      // cannot wear a dotted underline — so the counts underneath them are the
      // pointable version, and they carry the definitions of all three.
      define(
        el(
          "span",
          {},
          `${row.legs.length} leg${row.legs.length === 1 ? "" : "s"} · ` +
            `${row.handovers} handover${row.handovers === 1 ? "" : "s"}${parallel}`,
        ),
        `${g.legs}\n\n${g.handovers}${row.concurrentLegs ? `\n\n${g.parallel}` : ""}`,
      ),
      el("span", {}, tl.to ? ymd(new Date(tl.to)) : "—"),
    ),
  );
  return box;
}

function legsTable(row: PlanRollupRow, g: Record<PlanTerm, string>): HTMLElement {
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
          define(
            el(
              "td",
              { class: "pl-note", colspan: "6" },
              `↳ handover — ${planDuration(leg.gapHours)} gap, work resumed in a new session`,
            ),
            g.handoverGap,
          ),
        ),
      );
    } else if (leg.concurrent) {
      body.append(
        el(
          "tr",
          { class: "pl-note-row" },
          define(
            el("td", { class: "pl-note pl-note-par", colspan: "6" }, "↳ ran in parallel with the leg above"),
            g.parallel,
          ),
        ),
      );
    }
    const shared = leg.otherPlans.length
      ? define(
          el("span", { class: "pl-pill pl-violet" }, "shared"),
          g.shared,
          `This session also referenced: ${leg.otherPlans.join(", ")}`,
        )
      : null;
    // EVERY LEG IS A DRILL-DOWN, not just the merge-bearing one. The campaign
    // card below carries the only `#/session/…` on the page, so a plan with no
    // campaign (no merges, no dispatches) named its sessions and then offered no
    // way to open one. A leg exists only because `planSessionAggregates` found
    // usage rows for it, so the target is never the empty page the search
    // palette guards against.
    const who = el(
      "td",
      { class: "pl-trunc", title: leg.title ?? leg.sessionId },
      el(
        "a",
        { class: "pl-session", href: `#/session/${encodeURIComponent(leg.sessionId)}` },
        leg.title ?? leg.sessionId,
      ),
    );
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
        define(el("th", { class: "pl-r" }, "dur"), g.active),
        define(el("th", { class: "pl-r" }, "PRs · cost"), `${g.landed}\n\n${g.cost}`),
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

function prsTable(row: PlanRollupRow, ctx: PlanCtx): HTMLElement {
  const { g } = ctx;
  const roundGapMin = ctx.payload.roundGapMin;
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
        definedPill(
          row.preStandard ? "no data" : "silent",
          row.preStandard ? "" : "pl-bad",
          row.preStandard ? g.silentNoData : g.silent,
        ),
      );
    } else if (pr.unreviewed) {
      // ITS OWN DEFINITION, not the alarm's. This pill used to carry `silent`
      // — "no review evidence AND no stated review floor" — underneath its own
      // sentence saying this is NOT that case, so the tooltip contradicted its
      // first line. A definition that argues with the text above it is worse
      // than no definition.
      flags.push(definedPill("unreviewed", "pl-warn", g.unreviewed));
    }
    if (pr.empirical) flags.push(definedPill("empirical", "pl-ok", g.empirical));
    if (pr.state !== "merged") {
      flags.push(definedPill(pr.state, "", pr.state === "queued" ? g.queued : g.unconfirmed));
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
        define(
          el(
            "td",
            // THE MERGE THAT CAME BACK gets the same warn ink its tick has on
            // the axis above. Opening a row is how a reader gets from "this
            // plan's worst merge took 4 rounds" to WHICH merge, and the table is
            // in merge order — so without a mark the answer is found by reading
            // every row of it. Two rounds and not three, the same step the axis
            // takes: coming back once is the thing being pointed at.
            { class: `pl-r${pr.rounds >= 2 ? " pl-hot-n" : ""}` },
            `${pr.rounds}${pr.roundsSource === "inferred" ? "~" : pr.roundsSource === "assumed" ? "?" : ""}`,
          ),
          g.rounds,
          pr.roundsSource === "labelled"
            ? "From the orchestrator's own round labels — this one is stated, not estimated."
            : pr.roundsSource === "inferred"
              ? `An ESTIMATE: verdict times more than ${roundGapMin} min apart were clustered ` +
                "into rounds. Nothing in the transcript named these rounds."
              : pr.roundsSource === "assumed"
                ? "Reviewed, but nothing named a round — so this is a floor of one, not a count."
                : "No reviewer evidence at all.",
        ),
        define(
          el(
            "td",
            { class: "pl-r" },
            (pr.findings ? String(pr.findings) : "—") + verdictMissingSuffix(pr.verdictMissing),
          ),
          g.findings,
        ),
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
        define(el("th", { class: "pl-r" }, "rnd"), g.rounds),
        define(el("th", { class: "pl-r" }, "find"), g.findings),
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
function slateNode(row: PlanRollupRow, g: Record<PlanTerm, string>): HTMLElement | null {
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
    define(
      el(
        "h3",
        {},
        `Plan slate — ${row.slate.length} step${row.slate.length === 1 ? "" : "s"}, ` +
          `${row.landed} landed` +
          (row.mergeUnconfirmed ? `, ${row.mergeUnconfirmed} unconfirmed or queued` : "") +
          (extra > 0 ? `, ${extra} beyond the slate` : ""),
      ),
      `${g.slate}\n\n${g.landed}${row.mergeUnconfirmed ? `\n\n${g.unconfirmed}\n\n${g.queued}` : ""}`,
    ),
    steps,
  );
}

/**
 * THE ROW'S REWORK NUMBER, TAKEN APART — a bar of every class of this plan's
 * spend, in the disclosure where there is room to be audited.
 *
 * The cell in the header states a ratio; this is the arithmetic behind it, and
 * the two slices nobody may fold into that ratio are on the bar at FULL WIDTH:
 * `unlabelled` (dispatched, but the label does not say what for) and `main loop`
 * (the orchestrating session, the largest slice on this corpus). Drawing them
 * short, or leaving them off, would make the bar agree with the ratio by
 * omission — and a reader who wants to argue with the number is exactly who this
 * section is for.
 *
 * NULL WHEN NOTHING WAS DISPATCHED — `dispatchedUSD`, and THIS GATE IS WIDER
 * THAN THE CELL'S ON PURPOSE. The cell asks `hasTypedDispatch`, because `0×` is
 * a claim about what the dispatches were for and unlabelled money cannot support
 * one; the bar only shows money, and unlabelled money is money. So a row whose
 * dispatches were all unlabelled prints `—` in its cell and still gets a bar
 * here — one slice, saying exactly what there is to say. A bar of one main-loop
 * segment, on the other hand, is not a breakdown of anything.
 */
function reworkNode(row: PlanRollupRow, g: Record<PlanTerm, string>): HTMLElement | null {
  const r = row.rework;
  if (dispatchedUSD(r) === 0) return null;
  const parts = [
    { key: "build", label: "build", usd: r.buildUSD },
    { key: "review", label: "review", usd: r.reviewUSD },
    { key: "fix", label: "fix", usd: r.fixUSD },
    { key: "planrev", label: "plan review", usd: r.planReviewUSD },
    { key: "scout", label: "scout", usd: r.scoutUSD },
    { key: "untyped", label: "unlabelled", usd: r.untypedUSD },
    { key: "main", label: "main loop", usd: r.mainLoopUSD },
  ].filter((p) => p.usd > 0);
  const total = parts.reduce((a, p) => a + p.usd, 0);

  const bar = el("div", { class: "pl-rw-bar" });
  for (const p of parts) {
    bar.append(
      el("div", {
        class: `pl-rw-seg pl-rw-${p.key}`,
        // The width is the only place a share is allowed to exist on this page,
        // and it exists as geometry rather than as a number a reader can quote.
        style: `width:${((p.usd / total) * 100).toFixed(3)}%`,
        // DOLLARS IN THE TOOLTIP, never the share the width already draws. This
        // page prints no percentage anywhere, tooltips included
        // (`test/plansview.test.ts` walks the text AND every `[title]`), because
        // a rate here would sit one row away from the ledger's compliance
        // counts, which may only be rendered as rates where an extraction
        // precision was measured. The bar is a proportion drawn; the text stays
        // money.
        title: `${p.label} — ${formatUsd(p.usd)} of ${formatUsd(total)}`,
      }),
    );
  }
  const legend = el("div", { class: "pl-rw-legend" });
  for (const p of parts) {
    legend.append(
      el(
        "span",
        { class: "pl-rw-key" },
        el("i", { class: `pl-rw-sw pl-rw-${p.key}` }),
        `${p.label} ${formatUsd(p.usd)}`,
      ),
    );
  }
  // THE SENTENCE STATES THE RATIO'S OWN DENOMINATOR, because `5.5×` with no
  // dollars beside it is the kind of number that gets quoted without them — and
  // the two cases with no ratio have to say WHICH of the two they are, since
  // "under the floor" and "nothing was labelled as building at all" are
  // different facts about a plan. `ratioText` is shared with the cell above, so
  // the sentence cannot round the quotient differently from the number it
  // explains.
  const reading = reworkReading(r);
  const verdict =
    reading.value !== null
      ? `${formatUsd(r.reworkUSD)} reviewing and fixing per ${formatUsd(r.buildUSD)} building — ` +
        `${ratioText(reading.value)}.`
      : reading.basis === "thin-build"
        ? `${formatUsd(r.reworkUSD)} went to reviewing and fixing, against ${formatUsd(r.buildUSD)} ` +
          `of labelled build spend — under the $${RATIO_MIN_BUILD_USD} floor this page needs before it ` +
          "divides one by the other."
        : `${formatUsd(r.reworkUSD)} went to reviewing and fixing. No dispatch here was labelled as ` +
          "building, so there is no denominator: the building happened in the main loop" +
          // ...OR IN A DISPATCH THAT DOES NOT SAY. On a row with unlabelled money the
          // bare sentence names a place the building went, and the slice right above it
          // is the other candidate — the same over-claim `typedUSD` exists to refuse.
          (r.untypedUSD > 0 ? ", or in a dispatch whose label does not say." : ".");
  // ...AND THE TAIL NAMES WHAT THE SENTENCE ACTUALLY STATED. On the two branches
  // above that declined to state a ratio, "on neither side of that ratio" points
  // at a number the reader was just told does not exist.
  const side = reading.value !== null ? "that ratio" : "that split";
  return el(
    "div",
    { class: "pl-sect" },
    define(el("h3", {}, "Build vs. rework"), g.rework),
    bar,
    legend,
    el(
      "div",
      { class: "pl-rw-note" },
      `${verdict} The main loop (${formatUsd(r.mainLoopUSD)}) is on neither side of ${side} — it ` +
        "plans, applies fixes itself and writes prose in one stream that nothing in the data " +
        "separates.",
    ),
  );
}

function detailNode(row: PlanRollupRow, ctx: PlanCtx): HTMLElement {
  const { g } = ctx;
  const body = el("div", { class: "pl-body" });
  if (row.statusNote) body.append(el("div", { class: "pl-note-block" }, row.statusNote));
  body.append(
    el(
      "div",
      { class: "pl-cols2" },
      el(
        "div",
        { class: "pl-sect" },
        define(
          el(
            "h3",
            {},
            `Legs — ${row.legs.length} session${row.legs.length === 1 ? "" : "s"}, ` +
              `${row.handovers} handover${row.handovers === 1 ? "" : "s"}`,
          ),
          `${g.legs}\n\n${g.handovers}`,
        ),
        legsTable(row, g),
      ),
      el(
        "div",
        { class: "pl-sect" },
        define(el("h3", {}, `Merges — ${row.prs.length}`), g.merges),
        prsTable(row, ctx),
      ),
    ),
  );
  const slate = slateNode(row, g);
  if (slate) body.append(slate);
  const split = reworkNode(row, g);
  if (split) body.append(split);
  // The census is the per-agent-type dispatch fold, and it covers the plan's
  // MERGE-BEARING legs alone (`censusScope`) — so it says which legs, always.
  if (row.census.length) {
    body.append(
      el(
        "div",
        { class: "pl-sect" },
        define(
          el(
            "h3",
            {},
            `Dispatches — ${row.censusLegs} of ${row.legs.length} leg${row.legs.length === 1 ? "" : "s"} ` +
              "(the merge-bearing ones)",
          ),
          g.census,
        ),
        el(
          "div",
          { class: "pl-census" },
          ...row.census.map((c) =>
            definedPill(
              `${c.agentType} ×${c.dispatches} · ${formatUsd(c.costUSD)}`,
              "",
              g.census,
              `${formatTokens(c.totalTokens)} tokens · ${c.models.join(", ")}`,
            ),
          ),
        ),
      ),
    );
  }
  // THE CAMPAIGN CARDS OF THIS ROW'S LEGS — the whole gate strip (Reviewed n/m,
  // Floor stated, Split check, Findings, Closing gate, Tokens, Cost, the
  // dispatch census) the Pipeline page used to carry, now under the plan the
  // campaign was run for. Ordered by leg, which is oldest-first, so a plan built
  // across two campaigns reads in the order it happened rather than in the
  // ledger's newest-first one.
  // `flatMap` and not `filter` + `l.campaign!`: the assertion was the only thing
  // telling the compiler the two lines agree, and it would have gone on
  // compiling if they stopped.
  const campaignCards = row.legs.flatMap((l) => (l.campaign ? [l.campaign] : []));
  if (campaignCards.length) {
    body.append(
      el(
        "div",
        { class: "pl-sect" },
        define(
          el(
            "h3",
            {},
            `Campaigns — ${campaignCards.length} session${campaignCards.length === 1 ? "" : "s"}`,
          ),
          g.campaign,
        ),
        ...campaignCards.map((c) =>
          renderCampaignCard(c, ctx.payload.campaignPhraseStandardizedDate),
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

function planRowNode(row: PlanRollupRow, ctx: PlanCtx): HTMLElement {
  const { payload, g } = ctx;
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
      definedPill(
        `${row.slate.length}-step slate` +
          (row.total !== null && row.total !== row.slate.length ? ` (numbered to ${row.total})` : ""),
        "",
        g.slate,
      ),
    );
  }
  meta.append(definedPill(row.lastAt ? formatRelative(row.lastAt) : "never run", "", g.lastRun));
  if (row.handovers) {
    meta.append(definedPill(`${row.handovers} handover${row.handovers > 1 ? "s" : ""}`, "pl-violet", g.handovers));
  }
  if (row.concurrentLegs) {
    meta.append(definedPill(`${row.concurrentLegs} parallel`, "pl-violet", g.parallel));
  }
  // THE SHARED-SESSION MARKER. 39 merge-bearing corpus sessions clear the path
  // threshold on more than one plan and a session is assigned to exactly one of
  // them, so these are the rows whose hours and dollars were not spent on this
  // plan alone (re-measured 2026-08-15; the plan's own figure was 44, taken
  // before the join's title anchor landed). Named plans in the tooltip, a count
  // on the face — never a fraction of the cost, which the join does not know.
  const shared = otherPlansOf(row);
  if (shared.length) {
    meta.append(
      definedPill(
        `${row.otherPlanLegs} shared session${row.otherPlanLegs === 1 ? "" : "s"}`,
        "pl-violet",
        g.shared,
        `A session attributed here also worked, at the same reference threshold: ${shared.join(", ")}.`,
      ),
    );
  }
  if (row.hosts.length > 1) meta.append(pill(row.hosts.join(" + ")));
  const mark = reviewMark(row, payload.rulesStandardizedDate);
  if (mark) {
    meta.append(
      definedPill(
        mark.text,
        mark.tone === "bad" ? "pl-bad" : "",
        mark.tone === "bad" ? g.silent : g.silentNoData,
        mark.title,
      ),
    );
  }
  ident.append(meta);

  // A PLAN NOTHING RAN HAS NO MEASURED ZERO. PRs, rounds and findings already
  // said "—" on the 35 backlog rows while cost and active printed "$0.00" and
  // "0 min", which is a measurement of work that was never done — the same
  // no-data-is-not-a-violation rule this page applies to review evidence.
  const ran = row.legs.length > 0;
  const roundsMark = maxRoundsMark(row);
  const metrics = el(
    "div",
    { class: "pl-metrics" },
    metric(row.landed ? String(row.landed) : "—", "PRs", g.landed),
    // THE ROUNDS CELL SAYS THREE THINGS NOW. The worst merge's round count is
    // what it always showed; the `~`/`?` beside it is where that number came
    // from — the same marks the opened row's merges table prints, on the cell
    // the ORDER ranks (`maxRoundsMark`) — and the superscript is `reworkRounds`,
    // the extra waves across the whole plan. One 4-round PR and four 2-round PRs
    // are different problems and read identically as "rounds: 4"; see
    // `planSortValue`, which ranks on exactly that pair.
    metric(
      row.maxRounds ? `${row.maxRounds}${roundsMark}` : "—",
      "rounds",
      `${g.rounds}\n\n${g.reworkRounds}`,
      row.maxRounds >= 3 ? "pl-hot" : "",
      row.reworkRounds > 0 ? `+${row.reworkRounds}` : "",
      roundsMark || row.reworkRounds > 0 ? roundsAria(row, roundsMark) : "",
    ),
    // A count over verdicts with no closing line says so in the same `.pl-m-sup`
    // slot as the rounds cell, so `—` never reads as clean when nothing was counted.
    metric(
      row.findings ? String(row.findings) : "—",
      "findings",
      g.findings,
      "",
      row.verdictMissing ? `${row.verdictMissing} verdict-missing` : "",
      row.verdictMissing ? `${row.findings} findings, ${row.verdictMissing} verdict-missing` : "",
    ),
    // THE REWORK CELL IS THE ROUNDS CELL'S QUESTION ASKED OF THE MONEY, and it
    // is a sixth cell rather than a second number on `cost` because it is not a
    // qualification of the cost: a plan can be cheap and mostly rework. The warn
    // ink and the `2× rework spend` chip call one `isHotRework`, so the coloured
    // rows and the selected rows cannot come apart.
    metric(reworkText(row), "rework", g.rework, isHotRework(row) ? "pl-hot" : ""),
    metric(ran ? formatUsd(row.costUSD) : "—", "cost", g.cost),
    metric(planDuration(ran ? row.activeHours : null), "active", g.active),
  );

  const head = el("div", { class: "pl-head" }, ident, el("div", {}, timelineNode(row, g)), metrics);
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
    detail = detailNode(row, ctx);
    article.append(detail);
    article.classList.add("pl-open");
  };
  return article;
}

/**
 * The eight headline tiles, summed over the rows CURRENTLY SHOWN.
 *
 * NOT `payload.totals`, which is what they used to read — and the difference is
 * the whole reason the chips can be trusted: a tile that keeps saying "177
 * plans, $4,000" while the list underneath it holds nine rows is a page
 * contradicting itself, and the reader has no way to tell which half is
 * answering their question. With nothing pressed the two agree exactly, and
 * `test/plansview.test.ts` pins that against the server's own sums — which is
 * what keeps this fold honest rather than merely consistent.
 */
export function planTileTotals(rows: readonly PlanRollupRow[]): {
  plans: number;
  executed: number;
  backlog: number;
  legs: number;
  handovers: number;
  landed: number;
  findings: number;
  verdictMissing: number;
  costUSD: number;
} {
  const sum = (f: (r: PlanRollupRow) => number): number => rows.reduce((a, r) => a + f(r), 0);
  return {
    plans: rows.length,
    executed: rows.filter((r) => !r.backlog).length,
    backlog: rows.filter((r) => r.backlog).length,
    legs: sum((r) => r.legs.length),
    handovers: sum((r) => r.handovers),
    landed: sum((r) => r.landed),
    findings: sum((r) => r.findings),
    verdictMissing: sum((r) => r.verdictMissing),
    costUSD: sum((r) => r.costUSD),
  };
}

function tilesNode(rows: readonly PlanRollupRow[], g: Record<PlanTerm, string>): HTMLElement {
  const t = planTileTotals(rows);
  // A tile with a superscript follows `metric()`: the label says the pair in
  // words and every glyph under it is hidden. The ` · ` keeps copied text from
  // gluing the two numbers into one ("1671335").
  const tile = (label: string, value: string, definition: string, sup = "", aria = ""): HTMLElement =>
    define(
      el(
        "div",
        { class: "pl-tile" },
        el("div", { class: "pl-tile-l" }, label),
        sup
          ? el(
              "div",
              { class: "pl-tile-v", role: "img", "aria-label": aria },
              el("span", { "aria-hidden": "true" }, value),
              el("span", { class: "pl-m-sup", "aria-hidden": "true" }, ` · ${sup}`),
            )
          : el("div", { class: "pl-tile-v" }, value),
      ),
      definition,
    );
  return el(
    "div",
    { class: "pl-tiles" },
    tile("plans", String(t.plans), g.plans),
    tile("executed", String(t.executed), g.executed),
    tile("backlog", String(t.backlog), g.backlog),
    tile("legs", String(t.legs), g.legs),
    tile("handovers", String(t.handovers), g.handovers),
    tile("PRs landed", String(t.landed), g.landed),
    tile(
      "findings",
      String(t.findings),
      g.findings,
      t.verdictMissing ? `${t.verdictMissing} verdict-missing` : "",
      `${t.findings} findings, ${t.verdictMissing} verdict-missing`,
    ),
    tile("cost", formatUsd(t.costUSD), g.cost),
  );
}

/**
 * The chip bar: one row per group, each chip carrying its LIVE count.
 *
 * Rebuilt on every paint rather than mutated, because both halves of a chip
 * change: the pressed state and the number. `onToggle` is the only way state
 * moves — this function reads the selection and never writes it.
 */
function facetsNode(
  groups: readonly PlanFacetGroup[],
  counts: ReadonlyMap<string, number>,
  selected: ReadonlySet<string>,
  countDefinition: string,
  showClear: boolean,
  onToggle: (key: string) => void,
  onClear: () => void,
): HTMLElement {
  const bar = el("div", { class: "pl-facets" });
  for (const group of groups) {
    // `data-group` is not decoration: the bar is REBUILT on every toggle, and
    // it is what lets each group's sideways scroll offset be carried across
    // the swap (`paint`). Read off the node rather than built into a selector,
    // for the same reason `data-facet` is.
    const row = el(
      "div",
      { class: "pl-fgroup", "data-group": group.key },
      el("span", { class: "pl-fgroup-l" }, group.label),
    );
    for (const facet of group.facets) {
      const on = selected.has(facet.key);
      const n = counts.get(facet.key) ?? 0;
      // THE COUNT IS A DERIVED NUMBER AND CARRIES ITS DEFINITION, like every
      // other number on this page — it was the last one that did not, and the
      // hardest: its base is the OTHER groups' selection, which is the rule
      // that puts "blocked 6" beside a pressed "shipped". The mark goes on the
      // NUMBER rather than the button (the sheet opts `.pl-chip` out of the
      // underline and keeps its pointer cursor): a chip is a control whose
      // cursor already means "press me", so `help` there would be a lie about
      // what a click does.
      const chip = define(
        el(
          "button",
          {
            type: "button",
            class: `pl-chip${on ? " pl-on" : ""}${!on && n === 0 ? " pl-chip-empty" : ""}`,
            "aria-pressed": on ? "true" : "false",
            "data-facet": facet.key,
          },
          el("span", { class: "pl-chip-l" }, facet.label),
          el("span", { class: "pl-chip-n" }, String(n)),
        ),
        countDefinition,
        facet.note,
      );
      // A ZERO-COUNT CHIP IS DISABLED ONLY WHILE IT IS UNPRESSED. Pressing one
      // can only produce an empty list, so it is a dead control — but the same
      // chip PRESSED with a count of 0 is the state a reader has to be able to
      // click their way out of, and disabling it would trap them there with no
      // control left to clear.
      if (!on && n === 0) chip.disabled = true;
      chip.onclick = () => onToggle(facet.key);
      row.append(chip);
    }
    bar.append(row);
  }
  // THE CLEAR ROW IS ALWAYS THERE; only the button inside it comes and goes.
  // The bar used to grow a line when the first chip was pressed and lose it
  // again on clear — the page moving under the cursor that is doing the
  // pressing, and moving MOST on the phone, where the bar is directly above
  // the first row. The row's height is reserved in the sheet.
  const clearRow = el("div", { class: "pl-fclear" });
  if (showClear) {
    const clear = el("button", { type: "button", class: "pl-chip pl-chip-clear" }, "clear filters");
    clear.onclick = onClear;
    clearRow.append(clear);
  }
  bar.append(clearRow);
  return bar;
}

/**
 * The SORT row — the same chip vocabulary as the filters, one row below them.
 *
 * Chips and not a `<select>`, though a select is the usual control for this and
 * would have been three lines: on this page a chip already means "a way of
 * narrowing the list", the reader's eye is already on that bar, and the two
 * questions — which rows, in what order — belong beside each other. It also
 * keeps the phone layout honest, where a native select opens a full-screen
 * picker over the rows the reader is trying to reorder.
 *
 * The row is REBUILT on change like the facet bar, for the same reason: both
 * halves of a chip move (the pressed state, and which one is pressed), and a
 * rebuild is one code path instead of two.
 */
function sortNode(
  active: PlanSortKey,
  definition: string,
  onPick: (key: PlanSortKey) => void,
): HTMLElement {
  const row = el(
    "div",
    // A NAMED GROUP, and deliberately NOT a radiogroup. Exactly one of these is
    // in effect, which is the radio pattern's semantics — but the pattern is a
    // package: `role="radiogroup"` promises the group is ONE tab stop and that
    // Left/Right move and select within it, and a screen-reader user who hears
    // "radio, 1 of 5" and presses Right on these gets nothing. Implementing the
    // roving tabindex to keep that promise would also take the plain tabbing the
    // reader already has on the filter bar above and make this one row behave
    // differently. So: `group` with a name, five buttons, exactly one pressed —
    // the single choice is carried by the name and the count of pressed chips
    // rather than by a role whose keyboard contract is not honoured.
    //
    // The `aria-label` is not redundant with the visible "sort" span below it:
    // a plain span sitting inside a container is not a labelling relationship,
    // so without it the group is announced as an unnamed group.
    //
    // `data-group` for the same reason the facet groups carry one: the bar is
    // rebuilt on every press and this is what carries the sideways scroll
    // offset across the swap on a phone.
    {
      class: "pl-fgroup",
      "data-group": "sort",
      role: "group",
      "aria-label": "sort",
    },
    define(el("span", { class: "pl-fgroup-l" }, "sort"), definition),
  );
  for (const s of PLAN_SORTS) {
    const on = s.key === active;
    const chip = el(
      "button",
      {
        type: "button",
        // The same chip as a filter chip, spelled the same way down to the ARIA
        // — an order has no count to show, and an absent element needs no class
        // of its own to be absent. `aria-pressed` on all five, not only on the
        // active one: an unpressed chip with the attribute absent is not a
        // toggle at all to a listener, and "exactly one of these is on" is a
        // reading that rests on the other four being audibly off.
        class: `pl-chip${on ? " pl-on" : ""}`,
        "aria-pressed": on ? "true" : "false",
        "data-sort": s.key,
      },
      el("span", { class: "pl-chip-l" }, s.label),
    );
    chip.onclick = () => onPick(s.key);
    row.append(chip);
  }
  return row;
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
/**
 * THE CAMPAIGNS NO PLAN FILE CLAIMS, below the plan rows.
 *
 * The section exists for one reason and the reason is the acceptance test of
 * the whole fold: `#/pipeline` used to draw a card for every campaign session,
 * and moving the cards under plan rows would have dropped every campaign the
 * join cannot attribute. 12 of the corpus's 94 campaign sessions are in that
 * state (all 2026-07-07 → 07-25, pre-standardization), so the section is not
 * hypothetical.
 *
 * ALWAYS RENDERED, empty or not, and the empty state says what it means rather
 * than disappearing: "no campaign is unclaimed" is a real and good answer, and a
 * section that vanishes cannot distinguish it from a section that was never
 * built.
 *
 * WHAT NARROWS IT, said on the section itself because the controls above it are
 * about something else: the facet chips filter PLAN ROWS and a campaign with no
 * plan row is not one, so they do not touch this list and neither do the tiles,
 * which sum the shown rows. The window does narrow it (`filterPlansSince`), and
 * today's page asks for no window at all. That note is rendered EMPTY OR NOT —
 * an empty list is exactly where a reader needs to be told which controls could
 * have emptied it.
 *
 * AND THE EMPTY SENTENCE IS WINDOW-AWARE, because the global one was false the
 * moment a window was set: 12 unplanned cards exist on the corpus and a 14-day
 * `?since` shows none of them (their last merge is older), so "every campaign
 * the ledger sees is claimed by a plan file" would report a windowed absence as
 * a fact about the corpus.
 */
function unplannedNode(payload: PlansPayload, g: Record<PlanTerm, string>): HTMLElement {
  const cards = payload.unplannedCampaigns;
  const wrap = el("div", { class: "pl-unplanned" });
  wrap.append(
    define(el("h2", { class: "pl-h2" }, `Unplanned campaigns (${cards.length})`), g.unplanned),
  );
  wrap.append(
    el(
      "div",
      { class: "pl-note-line pl-dim" },
      "Campaign sessions the ledger sees that no plan file claims — the join found no plan " +
        "for the session, by path reference or by title. The chips above filter plan rows and " +
        "do not narrow this list; the tiles do not count it.",
    ),
  );
  if (!cards.length) {
    wrap.append(
      el(
        "div",
        { class: "pl-empty" },
        payload.since
          ? "No unclaimed campaign in this window — one whose last merge landed before it " +
              "drops out whole, and is not counted here."
          : "Every campaign the ledger sees is claimed by a plan file.",
      ),
    );
    return wrap;
  }
  for (const c of cards) {
    wrap.append(renderCampaignCard(c, payload.campaignPhraseStandardizedDate));
  }
  return wrap;
}

function noteNode(payload: PlansPayload): HTMLElement {
  const note = el("div", { class: "pl-note-box" });
  note.append(
    el(
      "div",
      { class: "pl-note-line" },
      "Every plan file in the directory is a row, and every count on a row is that plan's " +
        "whole history. The chips choose which rows are shown and the tiles sum the shown " +
        "ones; neither changes what a single row counts.",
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
  // ...and WHY it is old, when it is old on purpose. The line above alone reads
  // as a dead loop at the shed's cap — "Rolled up 25 minutes ago on the ingest
  // tick (663 ms)" at the default cadence is the same sentence a hung tick
  // would print. One
  // line, only while the shed is actually on (the field is null otherwise), so
  // the healthy page is unchanged.
  if (payload.shed) {
    const { skippedTicks, nextRefreshInTicks } = payload.shed;
    // ZERO SKIPPED IS A REAL STATE, and it lasts a whole interval: the loop
    // decides to shed at the BOTTOM of the tick that overran, and the page
    // counts from the next tick on (`PlanShedBackoff.shedding`). "0
    // ticks since the last rollup" would read as a bug, so that first interval
    // says only the half that is true yet.
    note.append(
      el(
        "div",
        { class: "pl-note-line pl-dim" },
        "Plan refresh shed under load" +
          (skippedTicks > 0
            ? `, ${skippedTicks} tick${skippedTicks === 1 ? "" : "s"} since the last rollup`
            : "") +
          `; the next one is ${nextRefreshInTicks} tick` +
          `${nextRefreshInTicks === 1 ? "" : "s"} away.`,
      ),
    );
  }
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

  const ctx: PlanCtx = { payload, g: planGlossary(payload) };
  const rows = sortPlanRows(payload.plans);
  if (!rows.length) {
    page.append(tilesNode(rows, ctx.g), noteNode(payload));
    page.append(el("div", { class: "pl-empty" }, "The plan directory holds no plan files."));
    // ...and the unplanned section STILL RENDERS here: with no plan files at
    // all, every campaign the ledger sees is unclaimed, and that is exactly the
    // state a page whose only content is "no plan files" would hide.
    page.append(unplannedNode(payload, ctx.g));
    mount.replaceChildren(page);
    return;
  }

  // THE FILTER STATE LIVES IN THE HASH AND NOWHERE ELSE. This module has no
  // module-level mutable state — that is what lets the page be torn down by a
  // `replaceChildren` and nothing else — so the selection is a local of this
  // render, seeded from the URL and written back to it. A reload, a deep link
  // and a Back press all arrive the same way: `webclient.ts` re-runs this
  // function, and this line reads the answer.
  const groups = planFacetGroups(rows);
  let selected = planFacetSelection(location.hash);
  // Seeded from the URL like the selection, and for the same reasons — a deep
  // link into "worst rounds first" is the link worth sending someone.
  let sort: PlanSortKey = planSortFromHash(location.hash);

  // BUILT ONCE, HIDDEN AND SHOWN. A filter change repaints neither the rows nor
  // their timelines: 177 rows is a rebuild the reader feels, and it would also
  // close every row they had opened — which is the state a reader filters IN
  // ORDER to reach.
  const built = rows.map((row) => ({ row, node: planRowNode(row, ctx) }));
  const rowsBox = el("div", { class: "pl-rows" }, ...built.map((b) => b.node));
  const nodeBySlug = new Map(built.map((b) => [b.row.slug, b.node]));
  const filteredEmpty = el(
    "div",
    { class: "pl-empty", hidden: "" },
    "No plan matches these chips. Every group has to be satisfied — chips within one group " +
      "are alternatives, chips in different groups are all required.",
  );
  const showing = define(el("div", { class: "pl-showing" }), ctx.g.showing);
  let facetBar: HTMLElement = el("div", { class: "pl-facets" });
  let sortBar: HTMLElement = el("div", { class: "pl-facets pl-sortbar" });
  let tiles: HTMLElement = el("div", { class: "pl-tiles" });
  page.append(
    facetBar,
    sortBar,
    tiles,
    showing,
    noteNode(payload),
    rowsBox,
    filteredEmpty,
    // BELOW the rows and OUTSIDE the repaint: `paint` hides and shows rows and
    // rebuilds the tiles and the chips, and this section is none of those — it
    // is not a plan row, so no chip can narrow it and nothing here has to be
    // rebuilt when one is pressed.
    unplannedNode(payload, ctx.g),
  );

  /**
   * Is anything the CHIPS offer actually selected?
   *
   * Not `selected.size`: a key no group offers is kept in the hash on purpose
   * (saved links outlive the chip list, see `planRowMatches`) and filters
   * nothing, so `#/plans?f=nosuch:key` is an unfiltered page. Both things that
   * ask "is this a filtered view" — the clear button, and whether a toggle is
   * ENTERING one — have to ask it this way, or the page offers a control that
   * clears nothing and Back becomes unpredictable on exactly those links.
   */
  const effective = (sel: ReadonlySet<string>): boolean =>
    groups.some((group) => group.facets.some((f) => sel.has(f.key)));

  const paint = (): void => {
    const shown = new Set(planRowsMatching(rows, groups, selected).map((r) => r.slug));
    for (const b of built) b.node.hidden = !shown.has(b.row.slug);
    // REORDER BY MOVING THE EXISTING NODES, never by rebuilding them. `append`
    // on a node already in the tree MOVES it, so a row the reader opened stays
    // open and its timeline is not re-measured — the same property the hide/show
    // above was built for. Rebuilding every row instead is a repaint the reader
    // feels AND the disclosure they lose.
    //
    // ...and only when the arrangement actually differs, because a move is a
    // remove-and-insert and takes focus out of whatever was inside the row (an
    // opened row carries links). A filter toggle therefore does not touch the
    // rows' order at all.
    const order = sortPlansBy(rows, sort);
    if (order.some((r, i) => rowsBox.children[i] !== nodeBySlug.get(r.slug))) {
      for (const r of order) {
        const node = nodeBySlug.get(r.slug);
        if (node) rowsBox.append(node);
      }
    }
    filteredEmpty.hidden = shown.size > 0;
    showing.textContent =
      shown.size === rows.length
        ? `Showing all ${rows.length} plans.`
        : `Showing ${shown.size} of ${rows.length} plans.`;
    const nextTiles = tilesNode(
      built.filter((b) => shown.has(b.row.slug)).map((b) => b.row),
      ctx.g,
    );
    tiles.replaceWith(nextTiles);
    tiles = nextTiles;
    // The chip the reader is ON, across the rebuild: a click leaves the button
    // focused, and on a keyboard that is where the next Tab starts from.
    // Matched by reading `data-facet` off each node rather than by building a
    // selector out of it — a repo key is payload data and has no business in a
    // query string.
    const focused = (document.activeElement as HTMLElement | null)?.dataset?.facet;
    // ...and the SIDEWAYS OFFSET of each group, which on a phone is the only
    // way to reach the chips past the edge. The rebuild hands back a fresh node
    // scrolled to 0; it only ever looked fine because the focus restore above
    // scrolls the focused chip back into view, and a touch tap focuses nothing.
    const offsets = new Map<string, number>();
    for (const box of facetBar.querySelectorAll<HTMLElement>(".pl-fgroup")) {
      if (box.dataset.group) offsets.set(box.dataset.group, box.scrollLeft);
    }
    const nextFacets = facetsNode(
      groups,
      planFacetCounts(rows, groups, selected),
      selected,
      ctx.g.chipCount,
      effective(selected),
      toggle,
      clear,
    );
    facetBar.replaceWith(nextFacets);
    facetBar = nextFacets;
    if (focused) {
      [...nextFacets.querySelectorAll<HTMLButtonElement>(".pl-chip")]
        .find((b) => b.dataset.facet === focused)
        ?.focus();
    }
    // AFTER the focus restore, which scrolls a box of its own accord: putting
    // the reader's own offset back last makes the two agree, since the chip
    // they just pressed was on screen at that offset a moment ago.
    for (const box of nextFacets.querySelectorAll<HTMLElement>(".pl-fgroup")) {
      const at = offsets.get(box.dataset.group ?? "");
      if (at) box.scrollLeft = at;
    }

    // The sort row takes the same focus and offset care as the facet bar above,
    // because it is rebuilt the same way and a keyboard reader tabbing along it
    // would otherwise be dropped at the top of the document on every press.
    const sortFocused = (document.activeElement as HTMLElement | null)?.dataset?.sort;
    const sortOffset = sortBar.querySelector<HTMLElement>(".pl-fgroup")?.scrollLeft ?? 0;
    const nextSort = el("div", { class: "pl-facets pl-sortbar" }, sortNode(sort, ctx.g.sort, pick));
    sortBar.replaceWith(nextSort);
    sortBar = nextSort;
    if (sortFocused) {
      [...nextSort.querySelectorAll<HTMLButtonElement>(".pl-chip")]
        .find((b) => b.dataset.sort === sortFocused)
        ?.focus();
    }
    const sortBox = nextSort.querySelector<HTMLElement>(".pl-fgroup");
    if (sortBox && sortOffset) sortBox.scrollLeft = sortOffset;
  };

  // NEVER `location.hash = …`, which fires `hashchange` and re-runs the router
  // over a page that has already applied the change (`webclient.ts` documents
  // the same rule for the session page). `pushState` is silent, and Back then
  // arrives as a real navigation: the router re-enters this function and the
  // seed line above reads the older selection out of the URL.
  //
  // ONE ENTRY PER FILTERING EPISODE, not one per toggle. Every toggle used to
  // push, so Back replayed the toggles one at a time — and each replay is a
  // re-entry into this function: a refetch, a rebuild, and every row the reader
  // had opened closed again. Opening a row is the state a reader filters IN
  // ORDER to reach, and what Back means on a filtered list is "leave it". So
  // entering a filtered view from an unfiltered one (or from another route)
  // pushes, and every toggle after that replaces — clearing included, which is
  // what keeps Back short (one press after toggles; clearing leaves one
  // duplicate entry, so up to two) rather than landing back in the
  // filter. The URL is written either way, so deep links are unaffected.
  function commit(next: Set<string>): void {
    const wasFiltered = effective(planFacetSelection(location.hash));
    selected = next;
    const hash = planFacetHash(selected, sort);
    if (hash !== location.hash) {
      if (wasFiltered) history.replaceState(null, "", hash);
      else history.pushState(null, "", hash);
    }
    paint();
  }
  function toggle(key: string): void {
    const next = new Set(selected);
    if (!next.delete(key)) next.add(key);
    commit(next);
  }
  function clear(): void {
    commit(new Set());
  }
  /**
   * Change the order. ALWAYS `replaceState`, never a push.
   *
   * Reordering is not a navigation — the same rows are on screen, in another
   * arrangement — and pushing would make Back mean "undo one sort press" on a
   * page whose Back the filter code above already worked to keep meaning "leave
   * this view". The URL still updates, so the link stays copyable.
   */
  function pick(key: PlanSortKey): void {
    // THE HASH IS REWRITTEN EVEN WHEN THE ORDER DOES NOT CHANGE. `#/plans?sort=
    // bogus` already renders as `recent`, so an early `key === sort` return left
    // the reader pressing `recent` at a URL that kept saying something else and
    // no way to get rid of it. The repaint is what the early return is for, and
    // that is still skipped: nothing moved.
    const changed = key !== sort;
    sort = key;
    const hash = planFacetHash(selected, sort);
    if (hash !== location.hash) history.replaceState(null, "", hash);
    if (changed) paint();
  }

  paint();
  mount.replaceChildren(page);
}
