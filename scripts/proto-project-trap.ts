// scratch: what the overlay would claim if the project Stats tab were passed `lim`
import { weekSegments, weeklyOverlayFor } from "../src/series";
const BASE = "http://127.0.0.1:8787";
const lim = await (await fetch(`${BASE}/api/limits`)).json();
const all = await (await fetch(`${BASE}/api/recent-series?window=10080`)).json();
const recent = await (await fetch(`${BASE}/api/recent?window=10080`)).json();
const proj = recent.projects[3].project;
const s = await (await fetch(`${BASE}/api/recent-series?window=10080&project=${encodeURIComponent(proj)}`)).json();
const sum = (x: any) => x.buckets.reduce((n: number, b: any) => n + Object.values(b.models).reduce((m: number, u: any) => m + u.costUSD, 0), 0);
const o = weeklyOverlayFor(lim, "cost", s.windowMinutes)!;
const totals = s.buckets.map((b: any) => Object.values(b.models).reduce((n: number, u: any) => n + (u as any).costUSD, 0));
const starts = s.buckets.map((b: any) => Date.parse(b.start));
const segs = weekSegments(starts, totals, { ...o, bucketMinutes: s.bucketMinutes });
const last = segs[segs.length - 1]!;
console.log("project:", proj);
console.log("project 7d cost:", sum(s).toFixed(2), "of account", sum(all).toFixed(2),
  `= ${((sum(s) / sum(all)) * 100).toFixed(1)}%`);
const inWin = totals.slice(last.from, last.to + 1).reduce((a: number, b: number) => a + b, 0);
console.log("segments:", segs.length, "anchored cols:", last.from, "-", last.to);
console.log("project spend inside the anchored segment: $" + inWin.toFixed(2),
  "=", ((inWin / o.budget) * 100).toFixed(2) + "% of the weekly budget");
console.log("gauge:", o.gaugePct, "offset:", last.offset.toFixed(2), "endpoint:", last.cum[last.cum.length - 1]!.toFixed(2));
