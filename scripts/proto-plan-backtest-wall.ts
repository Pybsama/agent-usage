#!/usr/bin/env bun
/**
 * Estimator selection done properly — the two corrections a plan review forced:
 *
 *  1. LABEL ATTRIBUTION. The positional zip credits limit-projection with a
 *     6th landed step that never landed (no `PR 6:` implementer exists; #109
 *     was the first-day rule). That row is fabricated evidence and is dropped
 *     here, since the plan's primary attribution is label-based.
 *  2. WALL-CLOCK GROUND TRUTH. The UI renders "lands HH:MM–HH:MM", so the
 *     quantity to predict is wall time remaining until the campaign's last
 *     merge — not the sum of remaining step durations, which for the flagship
 *     campaign understates by 26% (421 vs 566 min).
 *
 * A prediction is made at the instant each step merges, using only what was
 * known then. Run after: bun scripts/proto-plan-progress.ts --out /tmp/pp.json
 */
// Marks this file a MODULE — see the note in proto-plan-backtest.ts. Without it
// both scripts share one global scope and every top-level name collides.
export {};

const data = JSON.parse(await Bun.file(process.argv[2] ?? "/tmp/pp.json").text());

/** Steps with no label-bearing agent are not evidence the label engine would have. */
const LABEL_RE = /^PR\s*\d+\s*:/i;

const usable = (s: any) =>
  s.state === "done" && typeof s.minutes === "number" && s.minutes > 0 && s.agents.length > 0;

/**
 * positional — every landed step, as the prototype's merge-order zip sees it.
 * labels     — only steps an implementer claimed by plan index. Honest, but
 *              only one campaign is labelled, so n=4: decides nothing.
 * corrected  — THE SAMPLE THE PLAN QUOTES. Drop a step only where we can PROVE
 *              the zip invented it: its campaign has labels and this step has
 *              none. Campaigns with no labels at all keep their steps, since
 *              there is no better evidence available for them.
 */
type Mode = "positional" | "labels" | "corrected";

function campaignsFor(mode: Mode) {
  return data.campaigns
    .map((c: any) => {
      let steps = c.steps.filter(usable);
      const labelled = (s: any) => s.agents.some((a: any) => LABEL_RE.test(a.description ?? ""));
      const campaignHasLabels = steps.some(labelled);
      if (mode === "labels" || (mode === "corrected" && campaignHasLabels)) {
        steps = steps.filter(labelled);
      }
      return { slug: c.plan.slug, steps, startedAt: c.startedAt };
    })
    .filter((c: any) => c.steps.length >= 3);
}

const ESTIMATORS = {
  "minutes per plan line": (done: any[], rest: any[], elapsed: number) => {
    const dl = done.reduce((a, s) => a + s.lines, 0);
    return dl ? (elapsed / dl) * rest.reduce((a, s) => a + s.lines, 0) : NaN;
  },
  "average of steps so far": (done: any[], rest: any[], elapsed: number) =>
    (elapsed / done.length) * rest.length,
  "same as the last step": (done: any[], rest: any[], _e: number, lastGap: number) =>
    lastGap * rest.length,
} as const;

function stat(v: number[]) {
  const s = [...v].sort((a, b) => a - b);
  return {
    med: s[Math.floor(s.length / 2)],
    mean: v.reduce((a, b) => a + b, 0) / v.length,
    p90: s[Math.min(s.length - 1, Math.floor(s.length * 0.9))],
  };
}

for (const mode of ["positional", "labels", "corrected"] as const) {
  const camps = campaignsFor(mode);
  const err: Record<string, number[]> = {};
  for (const k of Object.keys(ESTIMATORS)) err[k] = [];
  let points = 0;

  for (const c of camps) {
    const start = Date.parse(c.startedAt);
    const merged = c.steps.map((s: any) => Date.parse(s.mergedAt)).sort((a: number, b: number) => a - b);
    const last = merged[merged.length - 1];
    for (let k = 1; k < c.steps.length; k++) {
      const now = merged[k - 1];                    // prediction made when step k landed
      const actual = (last - now) / 60000;          // WALL minutes still to run
      if (actual <= 0) continue;
      const done = c.steps.slice(0, k), rest = c.steps.slice(k);
      const elapsed = (now - start) / 60000;        // wall minutes consumed so far
      const lastGap = (merged[k - 1] - (k >= 2 ? merged[k - 2] : start)) / 60000;
      points++;
      for (const [name, fn] of Object.entries(ESTIMATORS)) {
        const p = (fn as any)(done, rest, elapsed, lastGap);
        err[name].push(Number.isFinite(p) && p >= 0 ? Math.abs(p - actual) / actual : 1);
      }
    }
  }

  console.log(`\n=== ${mode.toUpperCase()} attribution — predicting remaining WALL minutes`);
  console.log(`    ${camps.length} campaigns, ${camps.reduce((a: number, c: any) => a + c.steps.length, 0)} steps, ${points} prefix points`);
  for (const [k, v] of Object.entries(err)) {
    const t = stat(v);
    console.log(
      `    ${k.padEnd(24)} median ${(t.med * 100).toFixed(0).padStart(3)}%  ` +
        `mean ${(t.mean * 100).toFixed(0).padStart(3)}%  p90 ${(t.p90 * 100).toFixed(0).padStart(3)}%`,
    );
  }
}
