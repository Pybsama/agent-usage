#!/usr/bin/env bun
/**
 * Backtest the plan-progress ETA estimators over the extracted campaigns.
 *
 * The table this prints is the ONLY source for the numbers quoted in
 * mimir/plans/claude-usage-plan-progress.mdx. Two independent reviewers could
 * not reproduce an earlier hand-computed version of it — because nothing
 * computed it. Run:
 *
 *   bun scripts/proto-plan-progress.ts --out /tmp/pp.json
 *   bun scripts/proto-plan-backtest.ts /tmp/pp.json
 */
// Marks this file a MODULE. Without it tsc treats a script with no import or
// export as a global, so its top-level `data`/`usable`/`ESTIMATORS` collide with
// the sibling backtest script's, and top-level `await` is rejected outright.
export {};

const path = process.argv[2] ?? "/tmp/pp.json";
const data = JSON.parse(await Bun.file(path).text());

/**
 * A step counts as evidence only if it landed AND we know how long it took AND
 * an agent worked it — a campaign row with no agents is a session that watched
 * a plan, not one that executed it.
 */
const usable = (s: any) =>
  s.state === "done" && typeof s.minutes === "number" && s.minutes > 0 && s.agents.length > 0;

const campaigns = data.campaigns
  .map((c: any) => ({ slug: c.plan.slug, sessionId: c.sessionId, steps: c.steps.filter(usable),
                      wallMinutes: c.wallMinutes }))
  .filter((c: any) => c.steps.length >= 3);

const rows = campaigns.flatMap((c: any) => c.steps);

function corr(a: number[], b: number[]): number {
  const n = a.length;
  const ma = a.reduce((x, y) => x + y, 0) / n, mb = b.reduce((x, y) => x + y, 0) / n;
  let nu = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) { nu += (a[i] - ma) * (b[i] - mb); da += (a[i] - ma) ** 2; db += (b[i] - mb) ** 2; }
  return nu / Math.sqrt(da * db);
}

const ESTIMATORS: Record<string, (done: any[], rest: any[], f: (s: any) => number) => number> = {
  "minutes per plan line": (done, rest, f) => {
    const dl = done.reduce((a, s) => a + s.lines, 0);
    return dl ? (done.reduce((a, s) => a + f(s), 0) / dl) * rest.reduce((a, s) => a + s.lines, 0) : NaN;
  },
  "average of steps so far": (done, rest, f) =>
    (done.reduce((a, s) => a + f(s), 0) / done.length) * rest.length,
  "same as the last step": (done, rest, f) => f(done[done.length - 1]) * rest.length,
  "linear trend so far": (done, rest, f) => {
    const n = done.length;
    if (n < 2) return f(done[0]) * rest.length;
    const mx = (n - 1) / 2, my = done.reduce((a, s) => a + f(s), 0) / n;
    let nu = 0, de = 0;
    done.forEach((s, i) => { nu += (i - mx) * (f(s) - my); de += (i - mx) ** 2; });
    const b = de ? nu / de : 0, a0 = my - b * mx;
    return rest.reduce((acc, _s, j) => acc + Math.max(5, a0 + b * (n + j)), 0);
  },
};

function stat(v: number[]) {
  const s = [...v].sort((a, b) => a - b);
  return {
    med: s[Math.floor(s.length / 2)],
    mean: v.reduce((a, b) => a + b, 0) / v.length,
    p90: s[Math.min(s.length - 1, Math.floor(s.length * 0.9))],
  };
}

console.log(`campaigns with >=3 landed steps: ${campaigns.length}`);
for (const c of campaigns) {
  const sum = c.steps.reduce((a: number, s: any) => a + s.minutes, 0);
  console.log(
    `  ${c.slug.padEnd(42)} steps=${c.steps.length}  step-minutes=${sum}  wall=${c.wallMinutes}` +
      `  min/line=${(sum / c.steps.reduce((a: number, s: any) => a + s.lines, 0)).toFixed(2)}` +
      `  r=${c.steps.length >= 3 ? corr(c.steps.map((s: any) => s.lines), c.steps.map((s: any) => s.minutes)).toFixed(2) : "n/a"}`,
  );
}
console.log(`\nlanded steps: ${rows.length}`);
console.log(`pooled corr(plan lines, minutes) = ${corr(rows.map((r: any) => r.lines), rows.map((r: any) => r.minutes)).toFixed(3)}`);

for (const [label, f] of [["MINUTES", (s: any) => s.minutes], ["COST", (s: any) => s.cost]] as const) {
  const err: Record<string, number[]> = {};
  for (const k of Object.keys(ESTIMATORS)) err[k] = [];
  let points = 0;
  for (const c of campaigns) {
    for (let k = 1; k < c.steps.length; k++) {
      const done = c.steps.slice(0, k), rest = c.steps.slice(k);
      const actual = rest.reduce((a: number, s: any) => a + f(s), 0);
      if (!actual) continue;
      points++;
      for (const [k2, fn] of Object.entries(ESTIMATORS)) {
        const p = fn(done, rest, f);
        err[k2].push(Number.isFinite(p) ? Math.abs(p - actual) / actual : 1);
      }
    }
  }
  console.log(`\npredicting remaining ${label}  (${points} prefix points)`);
  for (const [k, v] of Object.entries(err)) {
    const t = stat(v);
    console.log(
      `  ${k.padEnd(24)} median ${(t.med * 100).toFixed(0).padStart(3)}%  ` +
        `mean ${(t.mean * 100).toFixed(0).padStart(3)}%  p90 ${(t.p90 * 100).toFixed(0).padStart(3)}%`,
    );
  }
}
