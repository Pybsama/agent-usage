// scratch acceptance harness (not committed)
import { weekSegments, weeklyOverlayFor } from "../src/series";
const BASE = "http://127.0.0.1:8787";
const lim = await (await fetch(`${BASE}/api/limits`)).json();
const gauge = Math.round(lim.snapshot.sevenDay.usedPercentage);
console.log(`gauge (WEEKLY · ALL MODELS, as printed) = ${gauge}%`);
console.log("| window | metric | buckets | line's right-hand end | gauge | Δ |");
console.log("| --- | --- | --- | --- | --- | --- |");
for (const win of ["weekly", "60", "180", "360", "720", "1440", "10080"]) {
  const s = await (await fetch(`${BASE}/api/recent-series?window=${win}`)).json();
  for (const metric of ["cost", "tokens"] as const) {
    const totals = s.buckets.map((b: any) =>
      Object.values(b.models).reduce((n: number, u: any) => n + (metric === "cost" ? u.costUSD : u.tokens), 0),
    );
    const starts = s.buckets.map((b: any) => Date.parse(b.start));
    const o = weeklyOverlayFor(lim, metric, s.windowMinutes);
    if (!o) { console.log(`| ${win} | ${metric} | ${s.buckets.length} | (fallback: burn line) | ${gauge} | — |`); continue; }
    const segs = weekSegments(starts, totals, { ...o, bucketMinutes: s.bucketMinutes });
    const last = segs[segs.length - 1]!;
    const end = last.cum[last.cum.length - 1]!;
    console.log(
      `| ${win} | ${metric} | ${s.buckets.length} × ${s.bucketMinutes}m | **${end.toFixed(2)}%** | ${gauge} | ${(end - gauge).toFixed(4)} |`,
    );
  }
}
