// The PLANS page's DOM, rendered from the REAL payload.
//
// THE RULE THIS FILE IS WRITTEN UNDER is "render the real payload and mutate
// your own fix": the fixtures below go through the exact path the ingest tick
// takes — `LivePlanIndex.refresh` → `corpus()` → `PlanRollupIndex.refresh` →
// `payload()` — and the page is handed what that produced. A hand-typed `plans`
// array would let the whole join be deleted with this suite green, because
// nothing in the assertions would have touched it (claude-usage #157's fix
// round: a test that passed props by hand let both fix lines be deleted with
// 2510 tests still passing).
//
// What is pinned here is what a reader can be MISLED by, and each of the four
// is a rule the prototype learned by getting it wrong:
//
//   * OVERLAPPING LEGS GET THEIR OWN LANE. Two bars on one lane read as one
//     longer session — the misreading the timeline exists to prevent.
//   * A HANDOVER SPANS THE GAP. The rule is drawn from the last end to the next
//     start, so its width IS the wait; a tick at the boundary said nothing.
//   * EVERY LEG STAYS COUNTABLE. A five-minute leg on a six-hour axis is 1.4%
//     and vanishes without the floor.
//   * NO DATA IS NOT A VIOLATION. Every merge of a plan predating the gate
//     standardization renders as "no data" — in the pill, in the flag AND on
//     the timeline, which is where the first cut of this page still drew 73 red
//     ticks on rows whose prose said "no data".
//
// HAPPY-DOM IS REGISTERED HERE, in this file, and unregistered in `afterAll` —
// the same contract `webclient.test.ts`, `searchpalette.test.ts` and
// `pipelineview.test.ts` document: registration replaces `globalThis.fetch`,
// and the server tests in this suite drive real Bun servers over the real one.

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LivePlanIndex } from "../src/planlive";
import { PlanRollupIndex, filterPlansSince } from "../src/planrollup";
import {
  PLAN_MIN_PATH_REFS,
  type PlanLeg,
  type PlansPayload,
  type PlanRollupRow,
} from "../src/plans";
import {
  PLAN_HANDOVER_MIN_PCT,
  PLAN_LEG_MIN_PCT,
  packLanes,
  planDuration,
  planTimeline,
  renderPlansPage,
  reviewMark,
  otherPlansOf,
  sortPlanRows,
} from "../src/plansview";
import { SqliteStore } from "../src/store";
import { stylesheet } from "../src/styles";
import {
  BACKLOG_SLUG,
  LINKED_REPO,
  PARALLEL_LONG,
  PARALLEL_SHORT,
  PARALLEL_SLUG,
  PARALLEL_TINY,
  PRESTANDARD_SLUG,
  SHARED_SESSION,
  SLATED_SLUG,
  UNCONFIRMED_PR,
  UNLINKED_REPO,
  WEAK_REF_SESSION,
  seedParallelLegs,
  seedPlanMerges,
  seedPlanStore,
  seedPreStandardMerge,
  seedSharedSession,
  seedUnconfirmedMerge,
  seedWeakRefSession,
  writeBacklogPlanFile,
  writeParallelPlanFile,
  writePlanDir,
  writePreStandardPlanFile,
} from "./plan-fixture";

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost:8787/" });
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

// ------------------------------------------------------------- the real payload
const dir = mkdtempSync(join(tmpdir(), "claude-usage-plansview-"));
let store: SqliteStore;
let payload: PlansPayload;

beforeAll(() => {
  store = new SqliteStore(join(dir, "usage.db"), { host: "mini" });
  seedPlanStore(store);
  seedPlanMerges(store);
  seedUnconfirmedMerge(store);
  seedParallelLegs(store);
  seedSharedSession(store);
  seedWeakRefSession(store);
  seedPreStandardMerge(store);
  const planDir = writePlanDir(dir);
  writeParallelPlanFile(planDir);
  writePreStandardPlanFile(planDir);
  writeBacklogPlanFile(planDir);
  const index = new LivePlanIndex({ planDir, muninnUrl: "http://muninn.test:3010" });
  const rollup = new PlanRollupIndex({
    planDir,
    muninnUrl: "http://muninn.test:3010",
    repoUrls: { [LINKED_REPO]: "RuneLind/claude-usage" },
  });
  index.refresh(store);
  rollup.refresh(store, index.corpus());
  payload = rollup.payload();
});

afterAll(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  document.body.replaceChildren();
});

const row = (slug: string): PlanRollupRow => {
  const r = payload.plans.find((p) => p.slug === slug);
  if (!r) throw new Error(`no row for ${slug} — the fixture did not produce one`);
  return r;
};

/** Render the page against a stubbed fetch that answers with the real payload. */
async function renderPage(body: PlansPayload = payload): Promise<HTMLElement> {
  const mount = document.createElement("div");
  document.body.append(mount);
  const saved = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof globalThis.fetch;
  try {
    await renderPlansPage(mount);
  } finally {
    globalThis.fetch = saved;
  }
  return mount;
}

const rowNode = (mount: HTMLElement, slug: string): HTMLElement => {
  const node = mount.querySelector<HTMLElement>(`.pl-plan[data-slug="${slug}"]`);
  if (!node) throw new Error(`no rendered row for ${slug}`);
  return node;
};

describe("the fixture produces the shapes this page is about", () => {
  test("the payload really is the tick's own build", () => {
    // If this fails, everything below is testing a payload that never existed.
    expect(payload.configured).toBe(true);
    expect(payload.plans.length).toBeGreaterThanOrEqual(9);
    expect(payload.since).toBeNull();
    expect(payload.windowCaveat).toContain("FULL history");
  });

  test("two legs overlap, one is five minutes, and one session works two plans", () => {
    const p = row(PARALLEL_SLUG);
    expect(p.legs.map((l) => l.sessionId).sort()).toEqual(
      [PARALLEL_LONG, PARALLEL_SHORT, PARALLEL_TINY, SHARED_SESSION, WEAK_REF_SESSION].sort(),
    );
    expect(p.concurrentLegs).toBeGreaterThanOrEqual(2);
    expect(p.legs.find((l) => l.sessionId === PARALLEL_TINY)!.hours).toBeCloseTo(5 / 60, 6);
    // The shared session: attributed HERE (6 refs) while clearing the threshold
    // on the slated plan too (4).
    const shared = p.legs.find((l) => l.sessionId === SHARED_SESSION)!;
    expect(shared.refs).toBeGreaterThanOrEqual(PLAN_MIN_PATH_REFS);
    expect(shared.otherPlans).toEqual([SLATED_SLUG]);
    expect(p.otherPlanLegs).toBe(1);
  });

  test("the slated plan's MIDDLE merge never landed", () => {
    // The shape D1 is about, and it has to come out of the pipeline rather than
    // out of a spread: `landed`, `mergeUnconfirmed` and the order of `prs` are
    // three derived fields, and a hand-set one is a fixture agreeing with itself.
    const p = row(SLATED_SLUG);
    expect(p.slate).toEqual([1, 2, 3]);
    expect(p.prs.map((pr) => pr.state)).toEqual(["merged", "merge-unconfirmed", "merged"]);
    expect(p.prs.map((pr) => pr.prNumber)).toEqual([41, UNCONFIRMED_PR, 42]);
    expect(p.landed).toBe(2);
    expect(p.mergeUnconfirmed).toBe(1);
  });

  test("the pre-rules plan is preStandard with an unreviewed merge on it", () => {
    const p = row(PRESTANDARD_SLUG);
    expect(p.merges).toBe(1);
    expect(p.preStandard).toBe(true);
    expect(p.prs.filter((pr) => pr.silentUnreviewed).length).toBe(1);
  });
});

describe("the timeline geometry", () => {
  test("an overlapping pair gets the second lane; sequential legs share the first", () => {
    const p = row(PARALLEL_SLUG);
    const tl = planTimeline(p);
    const byLeg = new Map(tl.bars.map((b) => [b.legIndex, b]));
    const legOf = (sessionId: string) => p.legs.find((l) => l.sessionId === sessionId)!.index;
    expect(byLeg.get(legOf(PARALLEL_LONG))!.lane).toBe(1);
    // Starts inside the long leg — lane 1 is busy.
    expect(byLeg.get(legOf(PARALLEL_SHORT))!.lane).toBe(2);
    // ...and the leg that starts after everything ended is back on lane 1: a
    // lane is "is this row free", not "is this leg concurrent".
    expect(byLeg.get(legOf(PARALLEL_TINY))!.lane).toBe(1);
    expect(tl.bars.filter((b) => b.lane === 2).length).toBeGreaterThanOrEqual(1);
  });

  test("packLanes never invents a third lane, however deep the overlap", () => {
    // Three simultaneous legs is bounded rather than correct — stated in the
    // function, pinned here so a later "just add a lane" is a decision.
    const same = { left: 10, width: 40, openEnded: false };
    expect(new Set(packLanes([same, same, same]))).toEqual(new Set([1, 2]));
  });

  test("a handover is a rule SPANNING the gap, not a mark at the boundary", () => {
    const p = row(SLATED_SLUG);
    const tl = planTimeline(p);
    expect(tl.handovers.length).toBeGreaterThanOrEqual(1);
    const h = tl.handovers[0]!;
    expect(h.width).toBeGreaterThan(0);
    expect(h.gapHours).toBeGreaterThan(0);
    // The rule ENDS where the resuming leg starts — the property that makes its
    // width the wait rather than a decoration.
    const to = tl.bars.find((b) => b.legIndex === h.toLeg)!;
    expect(h.left + h.width).toBeCloseTo(to.left, 3);
    expect(h.title).toContain("handover");
  });

  test("a five-minute leg keeps the floor width, and nothing overhangs the track", () => {
    const p = row(PARALLEL_SLUG);
    const tiny = p.legs.find((l) => l.sessionId === PARALLEL_TINY)!;
    const tl = planTimeline(p);
    const bar = tl.bars.find((b) => b.legIndex === tiny.index)!;
    // Its true share of the axis is under the floor — that is the case.
    const trueWidth = (tiny.hours / ((Date.parse(p.lastAt!) - Date.parse(p.firstAt!)) / 3_600_000)) * 100;
    expect(trueWidth).toBeLessThan(PLAN_LEG_MIN_PCT);
    expect(bar.width).toBeCloseTo(PLAN_LEG_MIN_PCT, 6);
    // AND THE SAME WIDTH AS A NUMBER. The line above compares the drawn width to
    // the symbol the width was computed FROM, so it holds at any value of the
    // constant; the floor's whole content is which value. See the note on the
    // handover floor below, where that shape shipped a zeroed constant green.
    expect(bar.width).toBeGreaterThanOrEqual(1.6 - 1e-9);
    for (const b of tl.bars) expect(b.left + b.width).toBeLessThanOrEqual(100.001);
    for (const t of tl.ticks) expect(t.left).toBeLessThanOrEqual(100);
  });

  test("a plan nothing executed has no bars at all", () => {
    const backlog = payload.plans.find((p) => p.backlog);
    expect(backlog).toBeDefined();
    expect(planTimeline(backlog!).bars).toEqual([]);
  });

  test("the axis reaches the last MERGE, not just the last leg", () => {
    // A merge is timestamped by the ledger and can land after the session's
    // last usage row; an axis that stopped at `lastAt` clipped its tick off.
    const p = row(SLATED_SLUG);
    const late = { ...p, prs: [{ ...p.prs[0]!, mergedAt: "2026-09-01T00:00:00.000Z" }] };
    const tl = planTimeline(late);
    expect(tl.ticks[0]!.left).toBeCloseTo(100, 3);
    expect(Date.parse(tl.to!)).toBe(Date.parse("2026-09-01T00:00:00.000Z"));
  });
});

describe("the rendered row", () => {
  test("renders one row per plan file, ordered most-recently-worked first", async () => {
    const mount = await renderPage();
    const rows = [...mount.querySelectorAll(".pl-plan")];
    expect(rows.length).toBe(payload.plans.length);
    expect(rows.map((r) => (r as HTMLElement).dataset.slug)).toEqual(
      sortPlanRows(payload.plans).map((p) => p.slug),
    );
    // The backlog is last and marked, never dropped: it is half of what a plan
    // page answers.
    const backlogged = rows.filter((r) => r.classList.contains("pl-backlog"));
    expect(backlogged.length).toBeGreaterThan(0);
    expect(rows.at(-1)!.classList.contains("pl-backlog")).toBe(true);
  });

  test("a row carries the plan's identity, its counts and its mimir link", async () => {
    const mount = await renderPage();
    const node = rowNode(mount, SLATED_SLUG);
    const text = node.textContent ?? "";
    expect(text).toContain("The live strip demo plan");
    expect(text).toContain(SLATED_SLUG);
    const p = row(SLATED_SLUG);
    const metrics = [...node.querySelectorAll(".pl-m")].map((m) => m.textContent);
    expect(metrics.some((m) => m?.includes("PRs"))).toBe(true);
    expect(node.querySelector(".pl-metrics")!.textContent).toContain(String(p.landed));
    const link = node.querySelector<HTMLAnchorElement>('a[href*="wiki"]')!;
    expect(link.getAttribute("href")).toBe(p.url);
  });

  test("the second lane, the dotted rule and the shared hatch are on the ROW, not just in the geometry", async () => {
    const mount = await renderPage();
    const node = rowNode(mount, PARALLEL_SLUG);
    expect(node.querySelectorAll(".pl-tl-leg.pl-lane2").length).toBeGreaterThanOrEqual(1);
    expect(node.querySelectorAll(".pl-tl-leg.pl-shared").length).toBe(1);
    expect(rowNode(mount, SLATED_SLUG).querySelectorAll(".pl-tl-hand").length).toBeGreaterThanOrEqual(1);
    // ...and each bar's inline geometry is the geometry function's, not a
    // second computation in the painter.
    const tl = planTimeline(row(PARALLEL_SLUG));
    const styles = [...node.querySelectorAll<HTMLElement>(".pl-tl-leg")].map((b) => b.style.width);
    expect(styles).toEqual(tl.bars.map((b) => `${b.width.toFixed(3)}%`));
  });

  test("a row fed by a shared session says so, and names the other plan", async () => {
    const mount = await renderPage();
    const node = rowNode(mount, PARALLEL_SLUG);
    const pill = [...node.querySelectorAll(".pl-meta .pl-pill")].find((p) =>
      p.textContent?.includes("shared session"),
    );
    expect(pill).toBeDefined();
    expect(pill!.getAttribute("title")).toContain(SLATED_SLUG);
    expect(otherPlansOf(row(PARALLEL_SLUG))).toEqual([SLATED_SLUG]);
    // A row whose sessions worked one plan only carries no marker at all.
    expect(otherPlansOf(row(PRESTANDARD_SLUG))).toEqual([]);
    expect(rowNode(mount, PRESTANDARD_SLUG).textContent).not.toContain("shared session");
  });

  test("pre-standardization merges are NO DATA — in the pill, the flag and the tick", async () => {
    const mount = await renderPage();
    const node = rowNode(mount, PRESTANDARD_SLUG);
    expect(node.textContent).toContain("no data");
    expect(node.textContent).not.toContain("silently unreviewed");
    // The alarm ink is nowhere on this row — not on a pill and not on a tick.
    expect(node.querySelectorAll(".pl-bad").length).toBe(0);
    expect(node.querySelectorAll(".pl-tl-tick.pl-alarm").length).toBe(0);
    expect(planTimeline(row(PRESTANDARD_SLUG)).ticks.every((t) => !t.alarm)).toBe(true);
    // ...and the mark says WHY, with the date the payload carries.
    const mark = reviewMark(row(PRESTANDARD_SLUG), payload.rulesStandardizedDate)!;
    expect(mark.tone).toBe("muted");
    expect(mark.title).toContain(payload.rulesStandardizedDate);
  });

  test("the alarm IS raised on a post-standardization silent merge", async () => {
    // The other half of the rule: `preStandard` mutes a real count, so a test
    // that only pinned the muted case would pass with the alarm deleted.
    const p = row(PRESTANDARD_SLUG);
    const modern: PlanRollupRow = {
      ...p,
      preStandard: false,
      prs: p.prs.map((pr) => ({ ...pr, mergedAt: "2026-08-12T09:00:00.000Z" })),
    };
    const mark = reviewMark(modern, payload.rulesStandardizedDate)!;
    expect(mark.tone).toBe("bad");
    expect(mark.text).toContain("silently unreviewed");
    expect(planTimeline(modern).ticks.some((t) => t.alarm)).toBe(true);
  });

  test("opening a row renders the legs, the merges and the slate; closing removes them", async () => {
    const mount = await renderPage();
    const node = rowNode(mount, SLATED_SLUG);
    expect(node.querySelector(".pl-body")).toBeNull();
    node.querySelector<HTMLElement>(".pl-head")!.click();
    const body = node.querySelector(".pl-body")!;
    const p = row(SLATED_SLUG);
    expect(body.textContent).toContain(`Legs — ${p.legs.length} session`);
    expect(body.textContent).toContain(`Merges — ${p.prs.length}`);
    // The handover gets its own annotation ROW in the legs table.
    expect(body.querySelectorAll(".pl-note-row").length).toBeGreaterThanOrEqual(1);
    expect(body.querySelector(".pl-note")!.textContent).toContain("handover");
    // The linked PR is a link; the unlinked one is a number and NOT a link.
    const linked = p.prs.find((pr) => pr.repo === LINKED_REPO && pr.prNumber !== null)!;
    const unlinked = p.prs.find((pr) => pr.repo === UNLINKED_REPO)!;
    const hrefs = [...body.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs).toContain(linked.url);
    expect(body.textContent).toContain(`#${unlinked.prNumber}`);
    expect(hrefs.some((h) => h?.includes(`/pull/${unlinked.prNumber}`))).toBe(false);
    node.querySelector<HTMLElement>(".pl-head")!.click();
    expect(node.querySelector(".pl-body")).toBeNull();
  });

  test("the note describes THIS page's window — the whole corpus — and no control it lacks", async () => {
    // The page fetches `/api/plans` with no query, so `payload.since` is null on
    // every render this client can produce. The note said what `?since` would do
    // to a window the reader has no way to set, which is a caption about the
    // route rather than about the page.
    const mount = await renderPage();
    const note = mount.querySelector(".pl-note-box")!.textContent ?? "";
    expect(note).toContain("Every plan file");
    expect(note.toLowerCase()).not.toContain("since");
    expect(note).toContain(payload.rulesStandardizedDate);
    expect(mount.querySelector(".pl-caveat")).not.toBeNull();
    // ...and the route's own windowing still works on the payload — it is served
    // and documented (`docs/api.md`), just not steered from this page.
    const windowed = filterPlansSince(payload, new Date(Date.now() - 30 * 86_400_000).toISOString());
    const mount2 = await renderPage(windowed);
    expect(mount2.querySelectorAll(".pl-plan").length).toBe(windowed.plans.length);
    expect(windowed.plans.length).toBeLessThan(payload.plans.length);
  });

  test("a host with no planDir says the feature is off rather than showing an empty list", async () => {
    const off: PlansPayload = { ...payload, configured: false, plans: [] };
    const mount = await renderPage(off);
    expect(mount.querySelector(".pl-plan")).toBeNull();
    expect(mount.textContent).toContain("No plan directory is configured");
  });

  test("a failed rebuild is visible on the page, not only in the log", async () => {
    const broken: PlansPayload = { ...payload, refreshError: "disk on fire", refreshMs: null };
    const mount = await renderPage(broken);
    expect(mount.querySelector(".pl-note-box")!.textContent).toContain("disk on fire");
  });
});

describe("the small pure rules", () => {
  test("planDuration reads minutes, hours and days", () => {
    expect(planDuration(null)).toBe("—");
    expect(planDuration(0.25)).toBe("15 min");
    expect(planDuration(6)).toBe("6 h");
    expect(planDuration(72)).toBe("3.0 d");
  });

  test("sortPlanRows keeps the backlog in its own tier", () => {
    const sorted = sortPlanRows(payload.plans);
    const firstBacklog = sorted.findIndex((p) => p.backlog);
    expect(firstBacklog).toBeGreaterThan(0);
    expect(sorted.slice(firstBacklog).every((p) => p.backlog)).toBe(true);
  });

  test("a plan with no merges has no review mark at all", () => {
    const none = payload.plans.find((p) => p.merges === 0)!;
    expect(reviewMark(none, payload.rulesStandardizedDate)).toBeNull();
  });
});

// ------------------------------------------------------------- the fix round --
// Nine defects a four-finder review of the page found, each of them a thing the
// page ASSERTS that its data does not carry. The geometry ones are measured on
// the real corpus in the PR body; what is pinned here is the rule each fix
// restored.

/**
 * The parallel row, its legs replaced by the shape that breaks the floor: a
 * six-hour build, then two five-minute legs three minutes apart at the very end
 * of the axis.
 *
 * Both tiny legs are far under `PLAN_LEG_MIN_PCT`, so the floor widens each to
 * 1.6% of a 553-minute axis while their true gap is 0.5% — and the second one
 * ends AT the axis end, which is where the right-edge clamp moves a bar left.
 * Six real corpus legs are in the first state and eight in the second.
 */
function crowdedTail(): PlanRollupRow {
  const p = row(PARALLEL_SLUG);
  const base = p.legs[0]!;
  const leg = (over: Partial<PlanLeg>): PlanLeg => ({ ...base, ...over });
  return {
    ...p,
    firstAt: "2026-08-12T09:00:00.000Z",
    lastAt: "2026-08-12T18:13:00.000Z",
    prs: [],
    legs: [
      leg({
        index: 1,
        startedAt: "2026-08-12T09:00:00.000Z",
        endedAt: "2026-08-12T15:00:00.000Z",
        handover: false,
        concurrent: false,
        gapHours: null,
      }),
      leg({
        index: 2,
        startedAt: "2026-08-12T18:00:00.000Z",
        endedAt: "2026-08-12T18:05:00.000Z",
        handover: true,
        concurrent: false,
        gapHours: 3,
      }),
      leg({
        index: 3,
        startedAt: "2026-08-12T18:08:00.000Z",
        endedAt: "2026-08-12T18:13:00.000Z",
        handover: true,
        concurrent: false,
        gapHours: 0.05,
      }),
    ],
  };
}

describe("the geometry keeps every leg countable AND separate", () => {
  test("a floored bar never runs over the next bar in its own lane", () => {
    // The floor was applied AFTER the lanes were packed, so a lane packed on
    // TRUE times seated two bars whose DRAWN boxes overlap: measured on the real
    // corpus, six legs were more than half covered by a later bar in their own
    // lane (`muninn-share-summary` L5: a 4.2px box with 3.7px of it hidden).
    // "Every leg stays countable" is the rule the floor exists for, and a bar
    // painted over is not countable.
    const tl = planTimeline(crowdedTail());
    expect(tl.bars.length).toBe(3);
    for (const b of tl.bars) expect(b.width).toBeGreaterThanOrEqual(PLAN_LEG_MIN_PCT - 1e-9);
    // ...and 1.6% is 4.2px on the 260px desktop track, stated as a number for the
    // reason the handover floor below spells out.
    for (const b of tl.bars) expect(b.width).toBeGreaterThanOrEqual(1.6 - 1e-9);
    for (const lane of [1, 2]) {
      const inLane = tl.bars.filter((b) => b.lane === lane).sort((a, b) => a.left - b.left);
      for (let i = 1; i < inLane.length; i++) {
        const prev = inLane[i - 1]!;
        expect(inLane[i]!.left).toBeGreaterThanOrEqual(prev.left + prev.width - 1e-9);
      }
    }
    // ...and the crowding is real: the two tails DO share a lane's worth of axis,
    // so the fix is a lane, not a coincidence.
    expect(new Set(tl.bars.map((b) => b.lane))).toEqual(new Set([1, 2]));
  });

  test("a handover rule ends where its bar is DRAWN, not where the leg started", () => {
    // The right-edge clamp moves a floored bar at the axis end inward (eight
    // corpus bars), and the rule still ran to the unclamped start — so the
    // dotted arrowhead landed INSIDE the bar it points at, by up to 3.8px.
    const tl = planTimeline(crowdedTail());
    expect(tl.handovers.length).toBe(2);
    for (const h of tl.handovers) {
      const to = tl.bars.find((b) => b.legIndex === h.toLeg)!;
      expect(h.left + h.width).toBeCloseTo(to.left, 6);
    }
    // The clamp really did bite on the last bar — otherwise this test is vacuous.
    const last = tl.bars.find((b) => b.legIndex === 3)!;
    expect(last.left + last.width).toBeCloseTo(100, 6);
    expect(last.left).toBeLessThan(99);
  });

  test("every counted handover gets a mark wide enough to see", () => {
    // 40 of 101 corpus rules drew under one pixel on the 260px desktop track,
    // the shortest rounding to 0.00px: the caption counted a handover the axis did not
    // show. The floor widens the rule LEFTWARD, so the arrowhead stays on the
    // bar and only the tail is overstated — the same trade the leg floor makes.
    const tl = planTimeline(crowdedTail());
    const short = tl.handovers.find((h) => h.toLeg === 3)!;
    expect(short.gapHours).toBeLessThan(0.1);
    // AS A NUMBER, not as `>= PLAN_HANDOVER_MIN_PCT`. That was the same symbol the
    // width is floored FROM, so it held for every value the constant could take:
    // setting `PLAN_HANDOVER_MIN_PCT = 0` — deleting the floor this test is named
    // after — shipped this file 38 pass / 0 fail. 0.6% is the measured value (1.6px
    // on the 260px desktop track, 2px on the phone's full-width one), and a floor
    // assertion still permits raising it.
    for (const h of tl.handovers) expect(h.width).toBeGreaterThanOrEqual(0.6 - 1e-9);
    // The tooltip still carries the real gap — the floor is pixels, not data.
    expect(short.title).toContain(planDuration(short.gapHours));
  });

  test("an unreadable timestamp neither frees a lane nor claims lane 1", () => {
    // Two branches, both silent: an unparseable `endedAt` left the lane's end at
    // 0, so the lane read as free forever and bars stacked in it — the exact
    // misreading lanes exist to prevent — and an unparseable `startedAt` matched
    // lane 1 (`findIndex` returned 0 on the first entry) for a bar that is never
    // drawn at all.
    const p = crowdedTail();
    const legs = p.legs.map((l, i) =>
      i === 0 ? { ...l, endedAt: "not-a-timestamp" } : i === 2 ? { ...l, startedAt: "nonsense" } : l,
    );
    const tl = planTimeline({ ...p, legs });
    // The leg with no readable start is not on the axis...
    expect(tl.bars.map((b) => b.legIndex)).toEqual([1, 2]);
    // ...and the open-ended leg keeps its lane, so the next bar drops to lane 2.
    expect(tl.bars.find((b) => b.legIndex === 1)!.lane).toBe(1);
    expect(tl.bars.find((b) => b.legIndex === 2)!.lane).toBe(2);
    // Directly, on the packer: a span with no end never frees its lane.
    expect(
      packLanes([
        { left: 0, width: 10, openEnded: true },
        { left: 50, width: 10, openEnded: false },
      ]),
    ).toEqual([1, 2]);
    // ...and a leg with nothing to draw claims nothing.
    expect(packLanes([null, { left: 0, width: 10, openEnded: false }])).toEqual([1, 1]);
  });
});

describe("the page asserts only what the row carries", () => {
  /** A slate whose ordinals do not start at 1 — two corpus rows are this shape. */
  function gappedSlate(): PlanRollupRow {
    // `muninn-factcheck-inline-annotation`: slate 2/3/4, merges #401-#404. Zipped
    // positionally, tile "2" claimed to have landed as #401 (step 2 landed #402)
    // and #404 rendered nowhere at all.
    const p = row(SLATED_SLUG);
    return { ...p, slate: [2, 3, 4], total: 4 };
  }

  test("a slate tile counts landed merges instead of naming one it cannot identify", async () => {
    const p = gappedSlate();
    const mount = await renderPage({ ...payload, plans: [p] });
    rowNode(mount, p.slug).querySelector<HTMLElement>(".pl-head")!.click();
    const tiles = [...mount.querySelectorAll<HTMLElement>(".pl-step")];
    expect(tiles.map((t) => t.textContent)).toEqual(["2", "3", "4"]);
    // Done-ness is the COUNT of landed merges, so it survives a slate that does
    // not start at 1...
    expect(tiles.filter((t) => t.classList.contains("pl-step-done")).length).toBe(p.landed);
    // ...and no tile claims a merge the pairing cannot support.
    for (const t of tiles) expect(t.getAttribute("title")).not.toContain("landed as");
    // A 1..n slate whose merges ALL landed, and no more of them than there are
    // steps, IS a provable pairing — and keeps the identity it can prove.
    const clean = await renderPage({ ...payload, plans: [row(PARALLEL_SLUG)] });
    rowNode(clean, PARALLEL_SLUG).querySelector<HTMLElement>(".pl-head")!.click();
    const first = clean.querySelector(".pl-step")!;
    expect(first.getAttribute("title")).toContain(`landed as #${row(PARALLEL_SLUG).prs[0]!.prNumber}`);
  });

  test("a merge that never landed takes the identity claim off every tile", async () => {
    // `prs` is merge ORDER and `done` is a COUNT of landed merges, so the two
    // indexed DIFFERENT lists the moment a merge in the middle did not land. On
    // `claude-usage-plan-overview` (#156 merged, #157 merge-unconfirmed, #158
    // merged) tile 2 painted done and titled itself "landed as #157" — the one
    // that did not land — while tile 3 painted NOT done and titled itself
    // "landed as #158", the one that did. Two of the corpus's 51 slated rows are
    // in this state; both are claude-usage's own.
    const p = row(SLATED_SLUG);
    const mount = await renderPage({ ...payload, plans: [p] });
    rowNode(mount, p.slug).querySelector<HTMLElement>(".pl-head")!.click();
    const tiles = [...mount.querySelectorAll<HTMLElement>(".pl-step")];
    expect(tiles.map((t) => t.textContent)).toEqual(["1", "2", "3"]);
    for (const t of tiles) {
      expect(t.getAttribute("title")).not.toContain("landed as");
      expect(t.getAttribute("title")).not.toContain(`#${UNCONFIRMED_PR}`);
    }
    // Done-ness still counts the merges that DID land — the count survives, only
    // the identity goes.
    expect(tiles.filter((t) => t.classList.contains("pl-step-done")).length).toBe(2);
    expect(tiles.filter((t) => t.classList.contains("pl-step-done")).length).toBe(p.landed);
    // The heading is where the unconfirmed merge is still reported.
    const head = [...mount.querySelectorAll("h3")].find((h) => h.textContent?.includes("slate"))!;
    expect(head.textContent).toContain("1 unconfirmed");
  });

  test("more landed merges than steps does not read as arithmetic gone wrong", async () => {
    // 16 of the corpus's 51 slated rows have more MERGES than their plan named
    // steps. The tile read "PR 1 — 2 of 1 steps have a landed merge", which is a
    // page that looks broken rather than a plan that grew — and the overflow is
    // already named, correctly, in the heading right above it.
    // `slate` is the plan FILE's own list, so overriding it overrides an input;
    // `landed` stays the pipeline's.
    const p = { ...row(SLATED_SLUG), slate: [1], total: 1 };
    const mount = await renderPage({ ...payload, plans: [p] });
    rowNode(mount, p.slug).querySelector<HTMLElement>(".pl-head")!.click();
    const tile = mount.querySelector(".pl-step")!;
    expect(tile.getAttribute("title")).toContain("2 landed across 1 step");
    expect(tile.getAttribute("title")).not.toContain("2 of 1");
    const head = [...mount.querySelectorAll("h3")].find((h) => h.textContent?.includes("slate"))!;
    expect(head.textContent).toContain("1 beyond the slate");
  });

  test("the slate header, the metric tile and the slate pill are one number each", async () => {
    // Three ways to say "how many": the header counted `prs.length` while the
    // metric tile counted `landed` (eight corpus rows differ), and the row's
    // pill counted the slate's greatest ordinal while the section counted its
    // steps (two rows differ). Same quantity, one name.
    const p = { ...gappedSlate(), landed: 2, merges: 3, mergeUnconfirmed: 1 };
    const mount = await renderPage({ ...payload, plans: [p] });
    const node = rowNode(mount, p.slug);
    expect(node.querySelector(".pl-metrics")!.textContent).toContain("2");
    expect(node.querySelector(".pl-meta")!.textContent).toContain("3-step slate");
    expect(node.querySelector(".pl-meta")!.textContent).toContain("numbered to 4");
    node.querySelector<HTMLElement>(".pl-head")!.click();
    const head = [...node.querySelectorAll("h3")].find((h) => h.textContent?.includes("slate"))!;
    expect(head.textContent).toContain("3 steps");
    expect(head.textContent).toContain("2 landed");
    expect(head.textContent).toContain("1 unconfirmed");
  });

  test("a plan nothing executed says nothing about its cost or its hours", async () => {
    // PRs, rounds and findings already rendered "—" on a backlog row while cost
    // and active printed "$0.00" and "0 min" — a measured zero for work that was
    // never done. 35 of 177 rows are in that state.
    const mount = await renderPage();
    const node = rowNode(mount, BACKLOG_SLUG);
    const metrics = [...node.querySelectorAll(".pl-m")].map((m) => m.textContent);
    expect(row(BACKLOG_SLUG).legs.length).toBe(0);
    expect(metrics.filter((m) => m?.startsWith("—")).length).toBe(5);
    expect(node.querySelector(".pl-metrics")!.textContent).not.toContain("$0.00");
    expect(node.querySelector(".pl-metrics")!.textContent).not.toContain("0 min");
  });

  test("the merges table drops the subject column when no merge has a subject", async () => {
    // 71% of corpus merges carry no subject, and 75 of the 107 rows with merges
    // have none at all — a quarter of the table's width spent on a column of
    // dashes.
    const p = row(SLATED_SLUG);
    const bare = { ...p, prs: p.prs.map((pr) => ({ ...pr, subject: null })) };
    const mount = await renderPage({ ...payload, plans: [bare] });
    rowNode(mount, p.slug).querySelector<HTMLElement>(".pl-head")!.click();
    const heads = [...mount.querySelectorAll(".pl-table th")].map((th) => th.textContent);
    expect(heads).not.toContain("subject");
    // ...and it is back the moment one merge has one.
    const withOne = {
      ...p,
      prs: p.prs.map((pr, i) => ({ ...pr, subject: i === 0 ? "the join" : null })),
    };
    const mount2 = await renderPage({ ...payload, plans: [withOne] });
    rowNode(mount2, p.slug).querySelector<HTMLElement>(".pl-head")!.click();
    expect([...mount2.querySelectorAll(".pl-table th")].map((th) => th.textContent)).toContain(
      "subject",
    );
    expect(mount2.querySelector(".pl-body")!.textContent).toContain("the join");
  });

  test("the legs table separates a read leg from a plan leg, as the timeline does", async () => {
    // The timeline fades a `read` bar to .55 opacity; the table gave `plan` and
    // `read` the same violet pill, so the two encodings disagreed about whether
    // the distinction exists.
    const p = row(PARALLEL_SLUG);
    const roles: PlanLeg["role"][] = ["build", "plan", "read"];
    const legs = p.legs.slice(0, 3).map((l, i) => ({ ...l, role: roles[i]! }));
    const mount = await renderPage({ ...payload, plans: [{ ...p, legs }] });
    rowNode(mount, p.slug).querySelector<HTMLElement>(".pl-head")!.click();
    const pills = [...mount.querySelectorAll(".pl-table tbody tr td:nth-child(2) .pl-pill")];
    const classOf = (text: string) =>
      pills.find((n) => n.textContent === text)!.getAttribute("class");
    expect(classOf("build")).not.toBe(classOf("plan"));
    expect(classOf("read")).not.toBe(classOf("plan"));
  });

  test("a long slug is recoverable at phone width — it ellipsizes and keeps its title", async () => {
    const mount = await renderPage();
    const slug = rowNode(mount, SLATED_SLUG).querySelector(".pl-meta .pl-pill.pl-mono")!;
    expect(slug.textContent).toBe(SLATED_SLUG);
    expect(slug.getAttribute("title")).toBe(SLATED_SLUG);
    rowNode(mount, SLATED_SLUG).querySelector<HTMLElement>(".pl-head")!.click();
    const foot = mount.querySelector(".pl-foot .pl-pill.pl-mono")!;
    expect(foot.getAttribute("title")).toBe(row(SLATED_SLUG).relPath);
  });

  test("a plan_status is lowercased before it becomes a class, not silently truncated", async () => {
    // The sanitizer stripped everything outside `[a-z-]`, so a frontmatter
    // `Shipped` became the class `hipped` — no rule, no dot, no error.
    const p = { ...row(SLATED_SLUG), planStatus: "Shipped" };
    const mount = await renderPage({ ...payload, plans: [p] });
    const dot = rowNode(mount, p.slug).querySelector(".pl-dot")!;
    expect(dot.getAttribute("class")).toContain("pl-status-shipped");
  });

  test("no plan_status gets its own dot rule, and superseded stops looking like it", async () => {
    // The painter emits `pl-status-none` and the sheet had no rule for it, so it
    // fell through to `.pl-dot`'s --muted fill — pixel-identical to superseded.
    // Two meanings, one mark, in both themes. The sheet has no compiler and this
    // class has no corpus row today (all 177 carry a plan_status), which is
    // exactly the pairing that regresses unseen.
    const p = { ...row(SLATED_SLUG), planStatus: null };
    const mount = await renderPage({ ...payload, plans: [p] });
    const dot = rowNode(mount, p.slug).querySelector(".pl-dot")!;
    expect(dot.getAttribute("class")).toContain("pl-status-none");
    expect(dot.getAttribute("title")).toBe("no plan_status");
    // ...and the sheet answers the two classes DIFFERENTLY, which is the half a
    // DOM assertion cannot see.
    expect(stylesheet).toContain(".pl-status-none {");
    const superseded = /\.pl-status-superseded\s*\{[^}]*\}/.exec(stylesheet)![0];
    expect(superseded).toContain("box-shadow");
    expect(superseded).not.toMatch(/background:\s*var\(--muted\)/);
  });

  test("the shared marker holds its bar: two references are not a shared plan", async () => {
    // `PLAN_MIN_PATH_REFS` is the whole meaning of the marker — every campaign
    // session opens a handful of unrelated plan files while reading the wiki, so
    // a marker read at "referenced at all" is always on and says nothing.
    // Dropping the bar to 1 ships green without this leg: it takes the corpus's
    // marker from 66 sessions to 135.
    const p = row(PARALLEL_SLUG);
    const weak = p.legs.find((l) => l.sessionId === WEAK_REF_SESSION)!;
    expect(weak.refs).toBeGreaterThanOrEqual(PLAN_MIN_PATH_REFS);
    // It read the OTHER plan twice — under the bar, so it is not shared with it.
    expect(weak.otherPlans).toEqual([]);
    // ...while the session that read it four times still is.
    expect(p.legs.find((l) => l.sessionId === SHARED_SESSION)!.otherPlans).toEqual([SLATED_SLUG]);
    expect(p.otherPlanLegs).toBe(1);
    const mount = await renderPage();
    expect(rowNode(mount, PARALLEL_SLUG).querySelector(".pl-meta")!.textContent).toContain(
      "1 shared session",
    );
  });

  test("a failed fetch keeps the page it failed on — heading, back link and all", async () => {
    // The error path replaced the whole mount with one line of text, so a reader
    // whose fetch failed lost the back link and had no way off the page but the
    // browser's own.
    const mount = document.createElement("div");
    document.body.append(mount);
    const saved = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof globalThis.fetch;
    try {
      await renderPlansPage(mount);
    } finally {
      globalThis.fetch = saved;
    }
    expect(mount.querySelector(".warn")!.textContent).toContain("connection refused");
    expect(mount.querySelector(".back")).not.toBeNull();
    expect(mount.querySelector(".pl-h1")!.textContent).toBe("Plan overview");
  });
});
