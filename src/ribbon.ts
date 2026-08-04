// The agent sheet's STEP RIBBON, as arithmetic — no DOM in this file.
//
// WHY IT IS ITS OWN MODULE. The strip under the sheet header is one tick per
// step, coloured by work kind and scaled by duration, and the only interesting
// thing about it is what happens when the steps outnumber the pixels: the
// prototype this campaign was designed against silently clipped its 892-step agent,
// which needs 1,783px of ticks in a strip that is never wider than ~1,400. The
// answer — bucket k steps per tick, and in time mode merge until nothing
// overlaps — is a geometry problem with an exact answer, and an exact answer
// deserves a test that does not need a browser to run. Everything here is pure:
// `agentsheet.ts` turns a plan into nodes and does nothing else.
//
// The vocabulary (kind colours, the sqrt height, the 1,000ms denominator floor)
// is ported from that prototype, which is the artifact the design was read
// against on real transcripts.

import type { AgentStep } from "./transcripts";

/**
 * What a tick is coloured by. A NEW palette, deliberately not the model palette
 * the timeline uses: this ribbon answers "what kind of work", and two charts on
 * one page meaning different things by the same hue is worse than either chart
 * being wrong on its own. The tokens are `--k-*` in the stylesheet.
 */
export type RibbonKind = "say" | "bash" | "read" | "edit" | "other" | "err";

/** The legend, in the order it reads. */
export const RIBBON_LEGEND: readonly { kind: RibbonKind; label: string }[] = [
  { kind: "say", label: "narration" },
  { kind: "bash", label: "bash" },
  { kind: "read", label: "read/search" },
  { kind: "edit", label: "edit/write" },
  { kind: "other", label: "other" },
  { kind: "err", label: "error" },
];

/** One step's colour. Errors always win — they are the thing you scan for. */
export function stepKind(s: AgentStep): RibbonKind {
  if (s.err) return "err";
  if (s.kind === "say") return "say";
  switch (s.tool) {
    case "Bash":
      return "bash";
    case "Read":
    case "Grep":
    case "Glob":
    case "ToolSearch":
      return "read";
    case "Edit":
    case "Write":
    case "NotebookEdit":
      return "edit";
    default:
      return "other";
  }
}

/**
 * Tick geometry, in px.
 *
 * `TICK_MIN_W` + `TICK_GAP` is the SLOT a tick needs, and it is what decides
 * when bucketing starts: below one slot per step the strip cannot show them all,
 * whatever CSS is asked to do about it. `TICK_MAX_W` keeps a 12-step agent from
 * rendering as a row of 100px slabs and keeps ribbon LENGTH comparable between
 * agents — a short agent's ribbon visibly stops short of a long one's instead of
 * both filling the width.
 */
export const TICK_MIN_W = 2;
export const TICK_GAP = 1;
export const TICK_MAX_W = 12;
/** Time mode positions ticks absolutely, so they need a width of their own. */
export const TIME_TICK_W = 3;

/**
 * The strip's own height, as the stylesheet declares it — `.ribbon { height }`
 * at full width, and the `max-width: 560px` value under it.
 *
 * THESE ARE NOT DECORATION, they are the range the duration encoding is drawn
 * in, and a tick taller than its strip is a silently clipped measurement inside
 * `overflow: hidden`. The desktop pair (6 base + 28 range) was ported from the
 * prototype; the phone strip is 22px, so every step past ~33% of `maxDur` used
 * to render at the identical clipped height — the exact defect class this module
 * exists to prevent, on the viewport where it is hardest to notice.
 *
 * `agentsheet.ts` MEASURES the strip and passes the answer in; these are the
 * fallbacks for a DOM with no layout, and the ratio `tickHeight` scales by.
 */
export const RIBBON_H = 34;
export const RIBBON_H_NARROW = 22;
/** The `max-width` of the stylesheet's narrow media query, mirrored. */
export const RIBBON_NARROW_MAX = 560;
const TICK_BASE_H = 6;
const TICK_RANGE_H = 28;

/**
 * The height denominator: the longest step, floored at one second.
 *
 * THE FLOOR IS THE NO-DURATION GUARD, and it is a better one than testing
 * `maxDur <= 0` and bailing out: an agent where only some steps resolved still
 * gets honest relative heights for the ones that did. The case that reaches it
 * is the zero-tool agent whose steps are all narration — 739 of them in this
 * corpus, and narration carries no `durMs` at all — which lands every tick on
 * the 6px base rather than on a division by zero.
 *
 * A loop rather than `Math.max(1000, ...steps.map(…))`: spreading 892 elements
 * is fine and spreading 100k is a stack overflow, and the loop skips a NaN
 * `durMs` instead of poisoning the maximum with it.
 */
export function ribbonMaxDur(steps: readonly AgentStep[]): number {
  let max = 1000;
  for (const s of steps) {
    const d = s.durMs;
    if (typeof d === "number" && Number.isFinite(d) && d > max) max = d;
  }
  return max;
}

/**
 * A tick's height for a duration, in a strip `stripH` px tall. `sqrt`, not
 * linear: one four-minute step would otherwise flatten every other tick onto the
 * base and the texture would be gone.
 *
 * THE STRIP'S HEIGHT IS AN ARGUMENT because the encoding has to fit inside it.
 * The base/range split keeps the desktop numbers exactly as the prototype had
 * them (6 + 28 at 34px) and scales both to whatever the strip actually measures,
 * so the tallest tick is exactly as tall as the strip and never one px more —
 * `overflow: hidden` turns "one px more" into a chart that silently stops
 * encoding anything above a third of `maxDur`.
 */
export function tickHeight(
  durMs: number | undefined,
  maxDur: number,
  stripH: number = RIBBON_H,
): number {
  const d = typeof durMs === "number" && Number.isFinite(durMs) && durMs > 0 ? durMs : 0;
  const m = maxDur > 0 ? maxDur : 1000;
  const h = Number.isFinite(stripH) && stripH > 0 ? stripH : RIBBON_H;
  // At least 2px of base: a zero-duration tick still has to be a visible mark,
  // and it is the click target for its whole bucket.
  const base = Math.max(
    2,
    Math.min(h, Math.round((TICK_BASE_H / (TICK_BASE_H + TICK_RANGE_H)) * h)),
  );
  const range = Math.max(0, h - base);
  return base + Math.round(range * Math.sqrt(Math.min(1, d / m)));
}

/** One rendered tick. */
export interface RibbonTick {
  /** Index into `steps[]` of the step this tick reveals when clicked. */
  step: number;
  kind: RibbonKind;
  height: number;
  /** How many steps it stands for — 1 unless it was bucketed or merged. */
  count: number;
  /**
   * The bucket this tick covers, `[from, to)` into `steps[]`.
   *
   * Carried rather than left implicit because a REPAINT has to find the tick a
   * selection belongs to, and `step` alone cannot answer that: a resize changes
   * `perTick`, which changes every bucket's representative, so the selected
   * index matches no tick's `step` any more and the mark silently vanished.
   * A range still contains it.
   */
  from: number;
  to: number;
  /** Time mode only: px from the strip's left edge. */
  left?: number;
}

export interface RibbonPlan {
  ticks: RibbonTick[];
  /** Even mode: steps per tick. 1 means one tick each. */
  perTick: number;
  /** The strip width, in px, this plan was computed for. */
  width: number;
  mode: "even" | "time";
}

/**
 * Which step of `[from, to)` a bucketed tick stands for: an error if the bucket
 * has one, then the longest. Both halves matter — the error is what the reader
 * is scanning for, and among steps that are all fine (or all errors) the longest
 * is the one worth landing on.
 *
 * EXPORTED because the sheet's run chips bucket their swatch strips on exactly
 * this rule (`renderRun` in agentsheet.ts). Two graphics of the same feed that
 * disagreed about which call a mark stands for would be two graphics.
 */
export function representative(steps: readonly AgentStep[], from: number, to: number): number {
  let best = from;
  for (let i = from + 1; i < to; i++) {
    const a = steps[best]!;
    const b = steps[i]!;
    if (a.err && !b.err) continue;
    if (b.err && !a.err) {
      best = i;
      continue;
    }
    if ((b.durMs ?? 0) > (a.durMs ?? 0)) best = i;
  }
  return best;
}

/** The longest duration in `[from, to)` — a bucket is as tall as its tallest. */
function bucketDur(steps: readonly AgentStep[], from: number, to: number): number {
  let d = 0;
  for (let i = from; i < to; i++) {
    const v = steps[i]!.durMs;
    if (typeof v === "number" && Number.isFinite(v) && v > d) d = v;
  }
  return d;
}

/**
 * One tick per step across `width` px — or, when they will not fit, one tick per
 * `k` steps.
 *
 * The strip is a flex row, so the WIDTH of a tick is CSS's problem
 * (`flex: 1 1 0` between `TICK_MIN_W` and `TICK_MAX_W`); the count is this
 * function's, and it is the half CSS gets wrong. Given more ticks than slots,
 * flex shrinks them past `min-width` and the overflow is simply clipped: the
 * 892-step agent lost its last third with nothing on screen saying so.
 */
export function evenPlan(
  steps: readonly AgentStep[],
  width: number,
  stripH: number = RIBBON_H,
): RibbonPlan {
  const n = steps.length;
  if (n === 0) return { ticks: [], perTick: 1, width, mode: "even" };
  const maxTicks = Math.max(1, Math.floor((width + TICK_GAP) / (TICK_MIN_W + TICK_GAP)));
  const perTick = Math.max(1, Math.ceil(n / maxTicks));
  const maxDur = ribbonMaxDur(steps);
  const ticks: RibbonTick[] = [];
  for (let from = 0; from < n; from += perTick) {
    const to = Math.min(n, from + perTick);
    const rep = representative(steps, from, to);
    ticks.push({
      step: rep,
      kind: stepKind(steps[rep]!),
      height: tickHeight(bucketDur(steps, from, to), maxDur, stripH),
      count: to - from,
      from,
      to,
    });
  }
  return { ticks, perTick, width, mode: "even" };
}

/**
 * Ticks positioned by WALL CLOCK, so the idle gaps a step list hides become
 * visible — the twenty minutes an agent spent inside one `Bash` are a shape here
 * and a single row anywhere else.
 *
 * INDEX BUCKETING CANNOT SAVE THIS MODE, which is why it has a rule of its own:
 * ticks are placed by time, so any burst that clusters in a few hundred ms
 * overlaps however few ticks the whole strip has. Instead, time-ADJACENT ticks
 * are merged until none overlap — a group starts at the first member's left edge
 * and swallows everyone who would land inside it. Consecutive groups therefore
 * differ by at least `TIME_TICK_W`, and since the left edges are monotonic that
 * is non-overlap for the whole strip, which `test/ribbon.test.ts` asserts pair by
 * pair on the real 892-step feed.
 *
 * Zero is the FIRST STEP'S timestamp, not the agent span's: the strip is about
 * the steps, and anchoring it to a span this module does not receive would leave
 * a plan that could not be computed from its own argument.
 */
export function timePlan(
  steps: readonly AgentStep[],
  width: number,
  stripH: number = RIBBON_H,
): RibbonPlan {
  const n = steps.length;
  if (n === 0) return { ticks: [], perTick: 1, width, mode: "time" };
  const usable = Math.max(1, width - TIME_TICK_W);

  // `t1` is the MAXIMUM parsable stamp, not the last one seen. Transcript stamps
  // are wall clock and do go backwards (see the monotonic clamp below), and a
  // single out-of-order stamp at the END would otherwise be the denominator: one
  // stamp two seconds after the first collapses a thirty-minute agent onto two
  // ticks, with no error anywhere to say the whole span was thrown away.
  let t0 = NaN;
  let t1 = NaN;
  for (const s of steps) {
    const t = Date.parse(s.ts);
    if (!Number.isFinite(t)) continue;
    if (!Number.isFinite(t0)) t0 = t;
    if (!Number.isFinite(t1) || t > t1) t1 = t;
  }
  // No parsable stamp anywhere: every step lands at 0 and merges into one tick,
  // which is the honest picture of a feed with no clock in it.
  const total = Number.isFinite(t0) && Number.isFinite(t1) ? Math.max(1, t1 - t0) : 1;

  const lefts: number[] = new Array(n);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const t = Date.parse(steps[i]!.ts);
    // A stamp that will not parse inherits its predecessor's position rather
    // than jumping to 0 — the sequence is the one thing the feed is sure of.
    let x = Number.isFinite(t) && Number.isFinite(t0) ? ((t - t0) / total) * usable : prev;
    x = Math.round(Math.min(usable, Math.max(0, x)));
    // Transcript stamps are wall clock and go backwards (a result line has been
    // seen stamped a millisecond before its own call). Monotonic left edges are
    // what makes the merge below a non-overlap proof rather than a hope.
    if (x < prev) x = prev;
    lefts[i] = x;
    prev = x;
  }

  const maxDur = ribbonMaxDur(steps);
  const ticks: RibbonTick[] = [];
  for (let from = 0; from < n; ) {
    const left = lefts[from]!;
    let to = from + 1;
    while (to < n && lefts[to]! < left + TIME_TICK_W) to++;
    const rep = representative(steps, from, to);
    ticks.push({
      step: rep,
      kind: stepKind(steps[rep]!),
      height: tickHeight(bucketDur(steps, from, to), maxDur, stripH),
      count: to - from,
      from,
      to,
      left,
    });
    from = to;
  }
  return { ticks, perTick: 1, width, mode: "time" };
}

/** The plan for a mode, in a strip `width` × `stripH` px. */
export function ribbonPlan(
  steps: readonly AgentStep[],
  width: number,
  timeMode: boolean,
  stripH: number = RIBBON_H,
): RibbonPlan {
  return timeMode ? timePlan(steps, width, stripH) : evenPlan(steps, width, stripH);
}

/**
 * The strip's caption. It must SAY when a tick is not one step: a bucketed
 * ribbon that reads "one tick each" is a chart lying about its own resolution,
 * which is the thing the prototype's silent clip did.
 */
export function ribbonLabel(plan: RibbonPlan, stepCount: number): string {
  let spacing: string;
  if (plan.mode === "time") {
    spacing = "spaced by real time";
    let widest = 1;
    for (const t of plan.ticks) if (t.count > widest) widest = t.count;
    if (widest > 1) spacing += ` · 1 tick = up to ${widest} steps`;
  } else if (plan.perTick > 1) {
    // "UP TO", when the last bucket is short. `perTick` is a ceiling
    // (`ceil(n / maxTicks)`), so an odd step count over even buckets leaves one
    // final tick standing for fewer steps than the caption claims — and a flat
    // "1 tick = 2 steps" is a statement about the chart's resolution that one of
    // its own ticks does not keep. Read off the LAST TICK rather than recomputed
    // from `stepCount`, so the caption cannot disagree with the plan it labels.
    const last = plan.ticks[plan.ticks.length - 1];
    const exact = !last || last.count === plan.perTick;
    spacing = `1 tick = ${exact ? "" : "up to "}${plan.perTick} steps`;
  } else {
    spacing = "one tick each";
  }
  // "1 steps" is the kind of thing a reader stops on, and a one-step agent is a
  // real shape here (an agent that narrated once and returned).
  const noun = stepCount === 1 ? "step" : "steps";
  return `${stepCount.toLocaleString()} ${noun} · ${spacing} · height = duration · press T to switch`;
}

/**
 * `mm:ss` from the feed's start — the offset a step row is labelled with.
 * Minutes are not wrapped at 60: `184:07` is a fact about a three-hour agent and
 * `04:07` would be a lie about it.
 */
export function stepOffsetLabel(iso: string, startMs: number): string {
  const t = Date.parse(iso);
  const d = Number.isFinite(t) && Number.isFinite(startMs) ? Math.max(0, t - startMs) / 1000 : 0;
  const m = Math.floor(d / 60);
  const s = Math.floor(d % 60);
  return `${m < 10 ? "0" : ""}${m}:${s < 10 ? "0" : ""}${s}`;
}
