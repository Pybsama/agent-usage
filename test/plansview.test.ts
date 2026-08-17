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
  PLANS_HASH,
  PLAN_HANDOVER_MIN_PCT,
  PLAN_LEG_MIN_PCT,
  packLanes,
  planDuration,
  planFacetCounts,
  planFacetGroups,
  planFacetHash,
  planFacetSelection,
  planGlossary,
  planRowsMatching,
  planTileTotals,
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
  CAMPAIGN,
  CAMPAIGN_PR_A,
  CAMPAIGN_PR_B,
  CAMPAIGN_SLUG,
  FLOORED_PR,
  LABELLED_PR,
  LABELLED_SLUG,
  LINKED_REPO,
  PARALLEL_LONG,
  PARALLEL_SHORT,
  PARALLEL_SLUG,
  PARALLEL_TINY,
  PRESTANDARD_SLUG,
  REVIEWED_SLUG,
  SHARED_SESSION,
  ORPHAN_CAMPAIGN,
  ORPHAN_CAMPAIGN_AT,
  SLATED_SLUG,
  UNCONFIRMED_PR,
  UNLINKED_REPO,
  WEAK_REF_SESSION,
  seedCampaignLeg,
  seedOrphanCampaign,
  seedParallelLegs,
  seedPlanMerges,
  seedPlanStore,
  seedPreStandardMerge,
  seedReviewedRoundsLegs,
  seedSharedSession,
  seedUnconfirmedMerge,
  seedWeakRefSession,
  writeBacklogPlanFile,
  writeCampaignPlanFile,
  writeParallelPlanFile,
  writePlanDir,
  writePreStandardPlanFile,
  writeReviewedPlanFiles,
} from "./plan-fixture";
import { campaignCard } from "./campaign-fixture";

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
  seedReviewedRoundsLegs(store);
  seedCampaignLeg(store);
  seedOrphanCampaign(store);
  const planDir = writePlanDir(dir);
  writeParallelPlanFile(planDir);
  writePreStandardPlanFile(planDir);
  writeBacklogPlanFile(planDir);
  writeReviewedPlanFiles(planDir);
  writeCampaignPlanFile(planDir);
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
  // The page's filter state IS the hash, so a test that deep-links leaves it
  // set for the next one. Put it back rather than making every test defensive.
  history.replaceState(null, "", "/");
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

  test("every leg opens its session, including on a plan with no campaign card", async () => {
    // THE GAP THIS PINS: the campaign card carried the page's only
    // `#/session/…`, so a plan whose legs never ran a campaign named three
    // sessions and gave no way to open one. Chosen by shape, not by slug — a
    // fixture that grows a campaign onto this plan must not quietly make the
    // test assert the covered case again.
    const p = payload.plans.find((r) => r.legs.length >= 2 && r.legs.every((l) => !l.campaign));
    expect(p).toBeDefined();
    const mount = await renderPage();
    const node = rowNode(mount, p!.slug);
    node.querySelector<HTMLElement>(".pl-head")!.click();
    const body = node.querySelector(".pl-body")!;
    expect(body.querySelector(".pipe-camp")).toBeNull();
    const links = [...body.querySelectorAll<HTMLAnchorElement>("a.pl-session")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(
      p!.legs.map((l) => `#/session/${encodeURIComponent(l.sessionId)}`),
    );
    expect(links.map((a) => a.textContent)).toEqual(p!.legs.map((l) => l.title ?? l.sessionId));
  });

  test("a session id that needs escaping is escaped into the href", async () => {
    // EVERY FIXTURE ID IS A UUID, so `encodeURIComponent` is identity on all of
    // them and the test above passes with the call deleted — measured, 85/0.
    // The real payload is still what renders; one leg's id is perturbed on the
    // way in, which is the only way this line is reachable at all. It is the
    // hash router's contract on the other side (`decodeURIComponent`, the same
    // pair `searchpalette` and the session page use), not decoration.
    const body: PlansPayload = JSON.parse(JSON.stringify(payload));
    const p = body.plans.find((r) => r.legs.length >= 2 && r.legs.every((l) => !l.campaign))!;
    p.legs[0]!.sessionId = "a b/c?d#e";
    const mount = await renderPage(body);
    const node = rowNode(mount, p.slug);
    node.querySelector<HTMLElement>(".pl-head")!.click();
    const href = node.querySelector<HTMLAnchorElement>("a.pl-session")!.getAttribute("href");
    expect(href).toBe("#/session/a%20b%2Fc%3Fd%23e");
    // The `/` is the one that matters: the route parser matches `[^/]+` for the
    // id, so a raw slash reads as an `/agent/` tail and opens the wrong thing.
    expect(href).not.toContain("a b/c");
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

// ---------------------------------------------------------------- the facets --
// The chips filter the list, and their counts are what makes them usable: a chip
// that does not say what it would leave is a control the reader has to press to
// understand. Two rules carry the whole design, and both are pinned here against
// hand-computed expectations on the fixture's own rows:
//
//   * OR WITHIN A GROUP, AND ACROSS GROUPS. Two chips in one group are two
//     answers to the same question; two chips in different groups are two
//     questions. "handed over + parallel" returns both, not their intersection.
//   * A CHIP'S COUNT EXCLUDES ITS OWN GROUP'S SELECTION. Otherwise every
//     unpressed chip beside a pressed one reads 0 while pressing it would show
//     rows — the count has to answer "what do I get if I add this?".

/** The slugs actually on screen — a filtered row is hidden, not removed. */
const shownSlugs = (mount: HTMLElement): string[] =>
  [...mount.querySelectorAll<HTMLElement>(".pl-plan")]
    .filter((n) => !n.hidden)
    .map((n) => n.dataset.slug!);

const chip = (mount: HTMLElement, key: string): HTMLButtonElement => {
  const b = [...mount.querySelectorAll<HTMLButtonElement>(".pl-chip")].find(
    (n) => n.dataset.facet === key,
  );
  if (!b) throw new Error(`no chip for ${key}`);
  return b;
};
const chipCount = (mount: HTMLElement, key: string): number =>
  Number(chip(mount, key).querySelector(".pl-chip-n")!.textContent);

describe("the facet chips", () => {
  const groups = () => planFacetGroups(payload.plans);

  test("a group is only offered when the corpus has more than one answer to it", () => {
    // Every fixture plan is `plan_status: ready` and every leg is on `mini`, so
    // a status group and a host group would be one chip each: a control with a
    // single setting, which cannot narrow anything. The two data-derived groups
    // that DO have more than one value are here.
    const keys = groups().map((g) => g.key);
    expect(keys).not.toContain("status");
    expect(keys).not.toContain("host");
    expect(keys).toEqual(["shape", "review", "activity", "repo"]);
    // ...and they appear the moment the data does, which is the half that would
    // otherwise ship a page with no status chips on the real corpus.
    const mixed = payload.plans.map((p, i) => ({
      ...p,
      planStatus: i === 0 ? "shipped" : "ready",
      hosts: i === 0 ? ["macpro"] : p.hosts,
    }));
    const withBoth = planFacetGroups(mixed);
    expect(withBoth.map((g) => g.key)).toContain("status");
    expect(withBoth.map((g) => g.key)).toContain("host");
    // The status chip's value is the plan_status LOWERCASED, the same
    // normalization the status dot takes — `Shipped` and `shipped` are one chip.
    const shifted = planFacetGroups(mixed.map((p, i) => ({ ...p, planStatus: i === 0 ? "Shipped" : "ready" })));
    const status = shifted.find((g) => g.key === "status")!;
    expect(status.facets.map((f) => f.key).sort()).toEqual(["status:ready", "status:shipped"]);
  });

  test("a fixed chip nothing in the corpus can satisfy is dropped, not shown dead", () => {
    // `no empirical pass` counts post-standardization rows only and matches
    // none of them here, so the chip is dropped: a control whose only possible
    // answer is the empty list is not a filter. The chips that DO have a row are
    // all here — `campaign merges` among them since the fixture grew a campaign
    // leg, which is the case this assertion used to stand in for.
    const shape = groups().find((g) => g.key === "shape")!;
    expect(shape.facets.map((f) => f.key)).toContain("shape:campaign");
    expect(shape.facets.map((f) => f.key)).toContain("shape:handover");
    // THE DROP RULE ITSELF, over every group rather than over one chip that
    // happens to be dead today: a chip is offered only where a row answers it.
    for (const g of groups()) {
      for (const f of g.facets) {
        expect(planRowsMatching(payload.plans, groups(), new Set([f.key])).length).toBeGreaterThan(0);
      }
    }
    // ...and the campaign chip really does select the campaign row and only it.
    expect(
      planRowsMatching(payload.plans, groups(), new Set(["shape:campaign"])).map((p) => p.slug),
    ).toEqual([CAMPAIGN_SLUG]);
  });

  test("chips inside one group are OR'd", () => {
    const g = groups();
    const both = planRowsMatching(payload.plans, g, new Set(["shape:handover", "shape:parallel"]));
    // Hand-computed off the rows themselves, not off the facet machinery.
    const expected = payload.plans.filter((p) => p.handovers >= 1 || p.concurrentLegs >= 1);
    expect(both.map((p) => p.slug).sort()).toEqual(expected.map((p) => p.slug).sort());
    expect(both.length).toBe(2);
    // ...and it really is a union: each chip alone leaves fewer rows than both.
    expect(planRowsMatching(payload.plans, g, new Set(["shape:parallel"])).length).toBe(1);
  });

  test("chips in different groups are AND'd", () => {
    const g = groups();
    const sel = new Set(["shape:handover", "activity:unconfirmed"]);
    const rows = planRowsMatching(payload.plans, g, sel);
    const expected = payload.plans.filter((p) => p.handovers >= 1 && p.mergeUnconfirmed > 0);
    expect(rows.map((p) => p.slug)).toEqual(expected.map((p) => p.slug));
    expect(rows.length).toBe(1);
    // The intersection is a real narrowing of both sides, so this cannot pass
    // by the two conditions happening to select the same rows.
    expect(planRowsMatching(payload.plans, g, new Set(["shape:handover"])).length).toBe(2);
  });

  test("a chip's count leaves its OWN group's selection out, and applies every other", () => {
    const g = groups();
    // With "never started" pressed, one row is on screen — and the sibling chip
    // in the same group still counts the three rows IT would show. Under the
    // full selection that number would be 0, and the reader would be looking at
    // a control that says pressing it changes nothing.
    const sel = new Set(["activity:backlog"]);
    expect(planRowsMatching(payload.plans, g, sel).length).toBe(1);
    const counts = planFacetCounts(payload.plans, g, sel);
    expect(counts.get("activity:landed")).toBe(
      payload.plans.filter((p) => p.landed > 0).length,
    );
    expect(counts.get("activity:landed")).toBe(6);
    // ...while a chip in ANOTHER group is counted under the selection: nothing
    // that never started has a handover.
    expect(counts.get("shape:handover")).toBe(0);
    // And with nothing pressed at all, every count is the plain corpus count.
    const open = planFacetCounts(payload.plans, g, new Set());
    expect(open.get("shape:handover")).toBe(payload.plans.filter((p) => p.handovers >= 1).length);
  });

  test("the alarm chip carries the page's own no-data gate", () => {
    // A `preStandard` row's missing review line is no data, not a violation —
    // the rule the whole page is built on. A chip that ignored it would hand
    // back a list of "silently unreviewed" plans whose own rows all say "no
    // data": the page disagreeing with its filter. The pre-standard rows have
    // their own chip beside it.
    const g = groups();
    const silent = planRowsMatching(payload.plans, g, new Set(["review:silent"]));
    expect(silent.length).toBeGreaterThan(0);
    expect(silent.every((p) => !p.preStandard)).toBe(true);
    expect(silent.map((p) => p.slug)).not.toContain(PRESTANDARD_SLUG);
    const nodata = planRowsMatching(payload.plans, g, new Set(["review:nodata"]));
    // ...and "no data" is the rows with a merge that has NO REVIEW EVIDENCE,
    // not every pre-standard row. `preStandard` is `prs.length > 0 && every(…)`
    // (src/plans.ts), so the old `preStandard && merges > 0` had a dead second
    // clause and selected all 78 pre-standard rows on the production corpus —
    // only 39 of which render the `no data` pill the label names.
    // `REVIEWED_SLUG` is one of the excluded rows: fully reviewed, no pill.
    expect(row(REVIEWED_SLUG).preStandard).toBe(true);
    expect(row(REVIEWED_SLUG).prs.some((pr) => pr.silentUnreviewed)).toBe(false);
    expect(nodata.map((p) => p.slug)).toEqual([PRESTANDARD_SLUG]);
  });

  test("`no empirical pass` is gated on the same no-data rule the page is built on", () => {
    // 45 of 45 matches on the production corpus were pre-standard rows, where
    // the mandated empirical pass did not exist to be claimed: the chip was
    // reporting the absence of a rule as a breach of it, which is the exact
    // reading `preStandard` exists to prevent everywhere else on this page.
    const g = planFacetGroups(payload.plans);
    const rows = planRowsMatching(payload.plans, g, new Set(["review:noempirical"]));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((p) => !p.preStandard)).toBe(true);
    expect(rows.map((p) => p.slug)).not.toContain(PRESTANDARD_SLUG);
    // The pre-standard row it drops really is a row with no empirical pass —
    // so this cannot pass by the fixture simply having none of them.
    expect(row(PRESTANDARD_SLUG).prs.some((pr) => pr.empirical)).toBe(false);
    // ...and the definition says why it is not counted.
    expect(planGlossary(payload).empirical).toContain(payload.rulesStandardizedDate);
  });

  test("the rounds chips count STATED rounds, never the clustering estimate", () => {
    // The plan's own risk note: the clustered estimate "has never been
    // validated against a hand count — do that before it is given a filter chip
    // that implies precision". It never was, so the chip counts the merges
    // whose rounds come from the orchestrator's own labels. Measured on the
    // production corpus: 11 of the 22 rows the ungated chip returned had their
    // maximum from an inferred (`~`) source.
    const g = planFacetGroups(payload.plans);
    const two = planRowsMatching(payload.plans, g, new Set(["review:r2"]));
    expect(two.map((p) => p.slug)).toEqual([LABELLED_SLUG]);
    // The excluded row really does have 2 rounds — from clustering, not a label.
    const est = row(REVIEWED_SLUG);
    expect(est.maxRounds).toBe(2);
    expect(est.prs.every((pr) => pr.roundsSource !== "labelled")).toBe(true);
    // The label stays "2+ rounds"; the restriction is stated in the chip's own
    // tooltip rather than crammed into it.
    const chipFacet = g.find((x) => x.key === "review")!.facets.find((f) => f.key === "review:r2")!;
    expect(chipFacet.label).toBe("2+ rounds");
    expect(chipFacet.note!.toLowerCase()).toContain("round labels");
  });

  test("clicking a chip filters the list, updates every count and writes the URL", async () => {
    const mount = await renderPage();
    expect(shownSlugs(mount).length).toBe(payload.plans.length);
    expect(chipCount(mount, "shape:handover")).toBe(2);
    chip(mount, "activity:backlog").click();
    expect(shownSlugs(mount)).toEqual([BACKLOG_SLUG]);
    expect(chip(mount, "activity:backlog").getAttribute("aria-pressed")).toBe("true");
    // The counts are LIVE: the other group's chips now count within the
    // selection, and the chip's own group does not.
    expect(chipCount(mount, "shape:handover")).toBe(0);
    expect(chipCount(mount, "activity:landed")).toBe(6);
    // A zero-count chip is dead while unpressed — pressing it could only empty
    // the list — and the pressed one is never disabled, or there would be no
    // control left to clear it with.
    expect(chip(mount, "shape:handover").disabled).toBe(true);
    expect(chip(mount, "activity:backlog").disabled).toBe(false);
    expect(location.hash).toBe(`${PLANS_HASH}?f=activity%3Abacklog`);
    // ...and clearing puts everything back, hash included.
    mount.querySelector<HTMLButtonElement>(".pl-chip-clear")!.click();
    expect(shownSlugs(mount).length).toBe(payload.plans.length);
    expect(location.hash).toBe(PLANS_HASH);
  });

  test("the clear button appears only for a selection the chips can act on", async () => {
    // `#/plans?f=nosuch:key` keeps the unknown key in the URL on purpose —
    // saved links outlive the chip list — but nothing is filtered, and the page
    // used to offer "clear filters" over the whole unfiltered corpus.
    history.replaceState(null, "", `${PLANS_HASH}?f=nosuch%3Akey`);
    const mount = await renderPage();
    expect(shownSlugs(mount).length).toBe(payload.plans.length);
    expect(mount.querySelector(".pl-chip-clear")).toBeNull();
    // Its ROW is there either way: the bar grew a line when the first chip was
    // pressed and lost it again on clear, which moves the page under the cursor
    // that is doing the pressing.
    expect(mount.querySelector(".pl-fclear")).not.toBeNull();
    chip(mount, "activity:landed").click();
    expect(mount.querySelector(".pl-chip-clear")).not.toBeNull();
    expect(mount.querySelectorAll(".pl-fclear").length).toBe(1);
    // The unknown key survives the toggle, which is what makes the link keep.
    expect(planFacetSelection(location.hash).has("nosuch:key")).toBe(true);
  });

  test("a phone group's sideways scroll survives the bar's rebuild", async () => {
    // The bar is rebuilt on every toggle (both halves of a chip change), and a
    // fresh node scrolls back to 0. It only ever LOOKED fine because the
    // focused chip is re-focused after the swap and focus scrolls its box into
    // view — which a touch tap does not do. So each group's offset is carried
    // across by key.
    const mount = await renderPage();
    const group = (k: string): HTMLElement =>
      mount.querySelector<HTMLElement>(`.pl-fgroup[data-group="${k}"]`)!;
    expect(group("shape")).not.toBeNull();
    group("shape").scrollLeft = 120;
    group("activity").scrollLeft = 40;
    // Cleared, as an iOS tap leaves it: the focus path must not be what saves it.
    (document.activeElement as HTMLElement | null)?.blur?.();
    chip(mount, "activity:landed").click();
    expect(group("shape").scrollLeft).toBe(120);
    expect(group("activity").scrollLeft).toBe(40);
  });

  test("a selection that matches nothing says so, and stays escapable", async () => {
    const mount = await renderPage();
    chip(mount, "activity:backlog").click();
    chip(mount, "shape:handover").disabled = false; // the reader cannot, but the hash can
    chip(mount, "shape:handover").click();
    expect(shownSlugs(mount)).toEqual([]);
    const empty = mount.querySelector<HTMLElement>(".pl-empty")!;
    expect(empty.hidden).toBe(false);
    expect(empty.textContent).toContain("No plan matches these chips");
    expect(mount.querySelector(".pl-chip-clear")).not.toBeNull();
  });

  test("filtering does not repaint the rows — an opened row stays open", async () => {
    // The reason the rows are hidden rather than rebuilt: a reader filters in
    // order to reach a row, and a rebuild would close the one they had open (and
    // repaint 177 timelines to do it).
    const mount = await renderPage();
    const node = rowNode(mount, PARALLEL_SLUG);
    node.querySelector<HTMLElement>(".pl-head")!.click();
    const body = node.querySelector(".pl-body");
    expect(body).not.toBeNull();
    chip(mount, "shape:parallel").click();
    expect(shownSlugs(mount)).toContain(PARALLEL_SLUG);
    expect(rowNode(mount, PARALLEL_SLUG)).toBe(node);
    expect(node.querySelector(".pl-body")).toBe(body);
  });

  test("the tiles sum the rows on screen — and with nothing pressed, the server's own totals", () => {
    // The tiles used to read `payload.totals` whatever was filtered, which is a
    // page contradicting itself. Recomputing them client-side is only safe if
    // the recomputation AGREES with the server on the unfiltered case, which is
    // what this pins — the fold is checked against the pipeline's own sums
    // rather than against itself.
    const all = planTileTotals(payload.plans);
    const t = payload.totals;
    expect(all).toEqual({
      plans: t.plans,
      executed: t.executed,
      backlog: t.backlog,
      legs: t.legs,
      handovers: t.handovers,
      landed: t.landed,
      findings: t.findings,
      costUSD: t.costUSD,
    });
    const one = planTileTotals(payload.plans.filter((p) => p.slug === PARALLEL_SLUG));
    expect(one.plans).toBe(1);
    expect(one.legs).toBe(row(PARALLEL_SLUG).legs.length);
    expect(one.legs).toBeLessThan(t.legs);
  });

  test("the tiles on the page follow the chips", async () => {
    const mount = await renderPage();
    const tileValues = () => [...mount.querySelectorAll(".pl-tile-v")].map((n) => n.textContent);
    expect(tileValues()[0]).toBe(String(payload.totals.plans));
    chip(mount, "activity:backlog").click();
    expect(tileValues()[0]).toBe("1");
    expect(mount.querySelector(".pl-showing")!.textContent).toBe(
      `Showing 1 of ${payload.plans.length} plans.`,
    );
  });
});

describe("the URL is the filter state", () => {
  test("a selection round-trips through the hash, sorted and escaped", () => {
    const sel = new Set(["status:in-flight", "repo:/Users/rune/source/private/claude-usage"]);
    const hash = planFacetHash(sel);
    // Sorted, so the same view is the same link whichever order the chips were
    // pressed in; each key escaped, so a repo key's own slashes and commas
    // cannot forge a second key.
    expect(hash).toBe(`${PLANS_HASH}?f=repo%3A%2FUsers%2Frune%2Fsource%2Fprivate%2Fclaude-usage,status%3Ain-flight`);
    expect(planFacetSelection(hash)).toEqual(sel);
    expect(planFacetHash(new Set())).toBe(PLANS_HASH);
    expect(planFacetSelection(PLANS_HASH)).toEqual(new Set());
    expect(planFacetSelection("")).toEqual(new Set());
  });

  test("a key holding the separator survives the round trip", () => {
    // The reason the parser is hand-written: `URLSearchParams` decodes the value
    // BEFORE this code can split it, so a `%2C` inside a key — exactly what the
    // encoder writes to keep a comma out of the separator — comes back as a
    // separator and one facet becomes two.
    const sel = new Set(["repo:a,b", "repo:c"]);
    expect(planFacetSelection(planFacetHash(sel))).toEqual(sel);
  });

  test("a malformed hash is dropped, not thrown — the page still renders", async () => {
    // `decodeURIComponent("%zz")` throws, and this is on the render path of the
    // whole page: a hand-edited or truncated URL must cost the reader a filter,
    // not the page.
    expect(planFacetSelection(`${PLANS_HASH}?f=%zz,activity%3Abacklog`)).toEqual(
      new Set(["activity:backlog"]),
    );
    history.replaceState(null, "", `${PLANS_HASH}?f=%zz`);
    const mount = await renderPage();
    expect(shownSlugs(mount).length).toBe(payload.plans.length);
  });

  test("a whole filtering episode is ONE history entry", async () => {
    // Every toggle used to push one. Back then replayed the toggles one at a
    // time, and each replay is a full re-render — which closes every row the
    // reader had opened, i.e. the state they filtered in order to reach. What
    // Back means on a filtered list is "leave it", so the episode pushes once
    // on the way in and replaces from then on.
    history.replaceState(null, "", PLANS_HASH);
    const before = history.length;
    const mount = await renderPage();
    chip(mount, "activity:landed").click();
    expect(history.length).toBe(before + 1);
    chip(mount, "shape:handover").click();
    chip(mount, "shape:parallel").click();
    expect(history.length).toBe(before + 1);
    // The URL is still the whole state — the deep link is unaffected.
    expect(planFacetSelection(location.hash)).toEqual(
      new Set(["activity:landed", "shape:handover", "shape:parallel"]),
    );
    // Clearing belongs to the same episode: it replaces, so the single Back
    // that leaves the filtered view still leaves the page.
    mount.querySelector<HTMLButtonElement>(".pl-chip-clear")!.click();
    expect(history.length).toBe(before + 1);
    expect(location.hash).toBe(PLANS_HASH);
    // ...and filtering again after a clear is a NEW episode, so it pushes.
    chip(mount, "activity:landed").click();
    expect(history.length).toBe(before + 2);
  });

  test("an ineffective hash key does not count as being in a filtered state", async () => {
    // The push/replace decision reads the EFFECTIVE selection, the same one the
    // clear button reads: a preserved unknown key filters nothing, so the first
    // real chip press is still an entry into a filtered view and still pushes.
    history.replaceState(null, "", `${PLANS_HASH}?f=nosuch%3Akey`);
    const before = history.length;
    const mount = await renderPage();
    chip(mount, "activity:landed").click();
    expect(history.length).toBe(before + 1);
  });

  test("a deep link renders filtered, with its chips already pressed", async () => {
    history.replaceState(null, "", `${PLANS_HASH}?f=activity%3Abacklog`);
    const mount = await renderPage();
    expect(shownSlugs(mount)).toEqual([BACKLOG_SLUG]);
    expect(chip(mount, "activity:backlog").getAttribute("aria-pressed")).toBe("true");
    expect(mount.querySelector(".pl-tile-v")!.textContent).toBe("1");
  });

  test("a key no chip offers is ignored rather than emptying the page", () => {
    // Hashes are links people keep. A repo that falls out of the top eight, or a
    // plan_status nothing writes any more, would otherwise turn every saved link
    // naming it into a permanently empty list with no control that explains it.
    const g = planFacetGroups(payload.plans);
    expect(planRowsMatching(payload.plans, g, new Set(["status:gone"])).length).toBe(
      payload.plans.length,
    );
  });

  test("Back is a re-render from the older hash, and reproduces that view", async () => {
    // What a Back press actually does here: `webclient.ts` hears `hashchange`
    // and re-runs `renderRoute`, which re-enters `renderPlansPage`, which seeds
    // its selection from `location.hash`. So the assertion is that the URL the
    // click pushed is the whole state — render it again and the same view comes
    // back. (The click uses `pushState`, which is silent by design: assigning
    // `location.hash` would re-run the router over a page that has already
    // applied the change. Both entries are real history entries, so the browser
    // press lands on the first one.)
    const first = await renderPage();
    chip(first, "activity:landed").click();
    const oneChip = location.hash;
    chip(first, "shape:handover").click();
    const twoChips = location.hash;
    expect(twoChips).not.toBe(oneChip);
    expect(shownSlugs(first).length).toBe(2);
    history.replaceState(null, "", oneChip);
    const back = await renderPage();
    expect(shownSlugs(back).length).toBe(6);
    expect(chip(back, "activity:landed").getAttribute("aria-pressed")).toBe("true");
    expect(chip(back, "shape:handover").getAttribute("aria-pressed")).toBe("false");
  });
});

// -------------------------------------------------------------- the glossary --
// `findings` was read as "defects in the code" on first sight, and it is not: it
// is what the reviewers SAID, summed across a fan-out, not deduped and not
// adjudicated — so a 0 means "found little OR did not say". Every derived number
// on this page carries its definition, and a VISIBLE MARK that there is one.

describe("every derived number says what it is", () => {
  /** The page with a row opened, so the detail's numbers are on it too. */
  async function openedPage(): Promise<HTMLElement> {
    const mount = await renderPage();
    rowNode(mount, SLATED_SLUG).querySelector<HTMLElement>(".pl-head")!.click();
    rowNode(mount, PARALLEL_SLUG).querySelector<HTMLElement>(".pl-head")!.click();
    return mount;
  }

  test("every node marked as defined carries a real definition", async () => {
    const mount = await openedPage();
    const defined = [...mount.querySelectorAll<HTMLElement>(".pl-def")];
    expect(defined.length).toBeGreaterThan(30);
    for (const node of defined) {
      const title = node.getAttribute("title") ?? "";
      // A definition, not a label: the shortest entry in the glossary is a
      // sentence. This is what stops the mark being applied to a bare number.
      expect(title.length).toBeGreaterThan(40);
    }
  });

  test("every number in the tiles and the metrics is a DEFINED node", async () => {
    // A DOM walk, not a grep: every leaf inside the two all-derived containers
    // is found by reading the tree, so a tile added later without a definition
    // fails here without anyone remembering to add it to a list.
    const mount = await openedPage();
    for (const container of [".pl-tiles", ".pl-metrics"]) {
      const boxes = [...mount.querySelectorAll<HTMLElement>(`${container} > *`)];
      expect(boxes.length).toBeGreaterThan(0);
      for (const box of boxes) {
        expect(box.classList.contains("pl-def")).toBe(true);
        expect(/[\d—]/.test(box.textContent ?? "")).toBe(true);
      }
    }
  });

  test("every chip's COUNT is a defined node — the walk reaches the bar", async () => {
    // Acceptance 9 is "every derived number on this page says what it is", and
    // `.pl-chip-n` was the one derived number with no definition anywhere. It
    // is also the subtlest: its base is the OTHER groups' selection, which is
    // what puts "blocked 6" beside a pressed "shipped".
    //
    // THE MARK GOES ON THE NUMBER, NOT THE WHOLE BUTTON — the choice this test
    // documents. A chip is a control whose cursor already means "press me", so
    // `.pl-def`'s help cursor and full-box underline are opted out of on
    // `.pl-chip` exactly as they are on `.pl-tile` and `.pl-m`, and the dotted
    // underline lands on the count itself.
    const mount = await renderPage();
    const chips = [...mount.querySelectorAll<HTMLElement>(".pl-chip[data-facet]")];
    expect(chips.length).toBeGreaterThan(5);
    for (const c of chips) {
      expect(c.classList.contains("pl-def")).toBe(true);
      expect((c.getAttribute("title") ?? "").length).toBeGreaterThan(40);
      expect(c.querySelector(".pl-chip-n")).not.toBeNull();
    }
    // The visible half, in the sheet that has no compiler.
    expect(stylesheet).toContain(".pl-chip.pl-def { text-decoration: none; cursor: pointer; }");
    expect(/\.pl-chip\.pl-def \.pl-chip-n \{[^}]*underline dotted/.test(stylesheet)).toBe(true);
  });

  test("the count's definition names its base AND says a same-group click ADDS rows", async () => {
    // One glossary entry behind every chip. It has to carry both readings: the
    // count previews an intersection only for a group nothing is pressed in,
    // while a second chip in a pressed group is an ALTERNATIVE and can only
    // widen what is on screen.
    const mount = await renderPage();
    const t = chip(mount, "activity:landed").getAttribute("title")!;
    expect(t).toContain(planGlossary(payload).chipCount);
    expect(t.toLowerCase()).toContain("other groups");
    expect(t.toLowerCase()).toContain("adds those rows");
    // ...and it is really both cases, not a restatement: pressing a chip beside
    // a pressed sibling grows the list.
    chip(mount, "activity:backlog").click();
    const one = shownSlugs(mount).length;
    chip(mount, "activity:landed").click();
    expect(shownSlugs(mount).length).toBeGreaterThan(one);
  });

  test("`unreviewed` has its own definition, not the alarm's", async () => {
    // The pill rendered `silent`'s definition — "no review evidence AND no
    // stated review floor" — underneath its own sentence saying this is NOT
    // that case. A definition contradicting the line above it is worse than
    // none.
    const mount = await renderPage();
    rowNode(mount, LABELLED_SLUG).querySelector<HTMLElement>(".pl-head")!.click();
    const pill = [...rowNode(mount, LABELLED_SLUG).querySelectorAll<HTMLElement>(".pl-pill")].find(
      (n) => n.textContent === "unreviewed",
    )!;
    expect(pill).toBeDefined();
    const g = planGlossary(payload);
    expect(pill.getAttribute("title")).toContain(g.unreviewed);
    expect(pill.getAttribute("title")).not.toContain(g.silent);
    // The two really are different claims: one says the floor was stated.
    expect(g.unreviewed).not.toBe(g.silent);
    expect(row(LABELLED_SLUG).prs.some((pr) => pr.prNumber === FLOORED_PR && pr.unreviewed)).toBe(true);
  });

  test("the `empirical` flag is a defined pill like its siblings", async () => {
    // It kept a `title` when the flags around it became defined pills, so it
    // was the one flag with an explanation and no mark saying so — and the mark
    // is the half that goes missing, because the author already knows the
    // tooltip is there.
    const mount = await renderPage();
    rowNode(mount, LABELLED_SLUG).querySelector<HTMLElement>(".pl-head")!.click();
    const pill = [...rowNode(mount, LABELLED_SLUG).querySelectorAll<HTMLElement>(".pl-pill")].find(
      (n) => n.textContent === "empirical",
    )!;
    expect(pill).toBeDefined();
    expect(pill.classList.contains("pl-def")).toBe(true);
    expect(pill.getAttribute("title")).toContain(planGlossary(payload).empirical);
  });

  test("the row's own number-bearing pills, captions and headings are defined", async () => {
    const mount = await openedPage();
    const parallel = rowNode(mount, PARALLEL_SLUG);
    // MATCHED BY PATTERN, not by substring: the row's own slug is
    // `demo-parallel-legs-plan`, so "contains parallel" finds the slug pill —
    // which is exactly the node the last test asserts is NOT defined.
    const definedText = (root: ParentNode, sel: string, needle: RegExp): void => {
      const node = [...root.querySelectorAll<HTMLElement>(sel)].find((n) =>
        needle.test((n.textContent ?? "").trim()),
      );
      if (!node) throw new Error(`no ${sel} matching ${needle}`);
      expect(node.classList.contains("pl-def")).toBe(true);
      expect((node.getAttribute("title") ?? "").length).toBeGreaterThan(40);
    };
    definedText(parallel, ".pl-meta .pl-pill", /^\d+ handovers?$/);
    definedText(parallel, ".pl-meta .pl-pill", /^\d+ parallel$/);
    definedText(parallel, ".pl-meta .pl-pill", /^\d+ shared sessions?$/);
    definedText(parallel, ".pl-meta .pl-pill", /^\d+-step slate/);
    definedText(parallel, ".pl-meta .pl-pill", /ago$|^never run$/);
    definedText(parallel, ".pl-tl-cap span", /^\d+ legs? · /);
    definedText(parallel, ".pl-sect h3", /^Legs —/);
    definedText(parallel, ".pl-sect h3", /^Merges —/);
    definedText(parallel, ".pl-sect h3", /^Plan slate —/);
    definedText(parallel, ".pl-sect h3", /^Dispatches —/);
    definedText(parallel, ".pl-census .pl-pill", /×\d+/);
    definedText(parallel, ".pl-table th", /^rnd$/);
    definedText(parallel, ".pl-table th", /^find$/);
    definedText(parallel, ".pl-table th", /^dur$/);
    definedText(parallel, ".pl-note", /handover/);
    definedText(parallel, ".pl-note-par", /parallel/);
    definedText(rowNode(mount, PRESTANDARD_SLUG), ".pl-meta .pl-pill", /no data/);
    definedText(mount, ".pl-showing", /^Showing/);
  });

  test("the mark is not sprayed: what is not a derived number does not carry it", async () => {
    // The other half of the walk above. A class applied everywhere would satisfy
    // every assertion here and mean nothing on the page — a dotted underline
    // under the slug and the plan title is noise, and noise is what teaches a
    // reader to stop hovering.
    const mount = await openedPage();
    const node = rowNode(mount, SLATED_SLUG);
    expect(node.querySelector(".pl-meta .pl-pill.pl-mono")!.classList.contains("pl-def")).toBe(false);
    expect(node.querySelector(".pl-title")!.classList.contains("pl-def")).toBe(false);
    expect(node.querySelector(".pl-dot")!.classList.contains("pl-def")).toBe(false);
    expect(mount.querySelector(".pl-note-box")!.classList.contains("pl-def")).toBe(false);
  });

  test("the specific fact survives beside the general definition", async () => {
    // A site with something of its own to say keeps it ABOVE the definition —
    // the shared pill names the other plans, the rounds cell names where that
    // number came from. Replacing one with the other was the obvious wrong turn.
    const mount = await openedPage();
    const shared = [...rowNode(mount, PARALLEL_SLUG).querySelectorAll(".pl-meta .pl-pill")].find((p) =>
      p.textContent?.includes("shared session"),
    )!;
    const title = shared.getAttribute("title")!;
    expect(title).toContain(SLATED_SLUG);
    expect(title).toContain(planGlossary(payload).shared);
    // The merges table, found by its own heading — a row holds two `.pl-table`s
    // and the legs one comes first.
    const merges = [...rowNode(mount, SLATED_SLUG).querySelectorAll(".pl-sect")].find((s) =>
      s.querySelector("h3")?.textContent?.startsWith("Merges —"),
    )!;
    const rnd = [...merges.querySelectorAll("td.pl-r")].find((td) =>
      /^\d+[~?]?$/.test(td.textContent ?? ""),
    )!;
    expect(rnd.getAttribute("title")).toContain(planGlossary(payload).rounds);
  });

  test("the glossary quotes the payload's own constants, never a copy of them", () => {
    // Two definitions name a number the server owns — the verdict-clustering gap
    // and the standardization date — and a definition that hard-codes either is
    // the failure the window note already had once: prose about a value the
    // server has since changed.
    const g = planGlossary({
      roundGapMin: 47,
      rulesStandardizedDate: "2031-01-01",
      campaignPhraseStandardizedDate: "2032-02-02",
      unplannedCampaigns: [campaignCard({ preStandardPhrase: true })],
    });
    expect(g.rounds).toContain("47 min");
    expect(g.silentNoData).toContain("2031-01-01");
    // ...and the THIRD, which the campaign cards' no-data reading is drawn on.
    // It is a clause about the cards in hand — see the test below.
    expect(g.unplanned).toContain("2032-02-02");
    // The `~` estimate is never presented as a measurement: the plan's own
    // warning is that it has never been checked against a hand count.
    expect(g.rounds).toContain("ESTIMATE");
    expect(g.rounds).toContain("never been checked");
    // And the one that started all this says what a 0 is.
    expect(g.findings).toContain("did not say");
  });

  test("the `unplanned` definition READS THE CARDS instead of asserting a corpus fact", () => {
    // "Every one of them predates <date>" was a fact about the corpus this page
    // was built against, baked into a live tooltip: the moment one post-phrase
    // campaign goes unattributed the definition is a lie, and nothing would say
    // so. The count is read off the cards the payload actually carries — and
    // there is no clause at all when there are none to count.
    const base = {
      roundGapMin: 47,
      rulesStandardizedDate: "2031-01-01",
      campaignPhraseStandardizedDate: "2032-02-02",
    };
    const pre = campaignCard({ preStandardPhrase: true });
    const post = campaignCard({ preStandardPhrase: false });
    expect(planGlossary({ ...base, unplannedCampaigns: [] }).unplanned).not.toContain("2032-02-02");
    expect(planGlossary({ ...base, unplannedCampaigns: [post] }).unplanned).not.toContain(
      "2032-02-02",
    );
    const mixed = planGlossary({ ...base, unplannedCampaigns: [pre, post, pre] }).unplanned;
    expect(mixed).toContain("2 of the 3");
    expect(mixed).toContain("2032-02-02");
    // ...and the partition claim is bounded to the window it holds on: under
    // `?since` a leg's card rides its plan row while an unplanned card is kept
    // on its own last merge, so "every campaign is on one of the two" is only
    // true on the default, full-corpus window.
    expect(mixed).toContain("full corpus");
  });

  test("no number this page DERIVES is a percentage", async () => {
    // The rule the whole plans surface is built on: one silently-unreviewed
    // merge is a finding, and "3 percent" is not. Titles included — the
    // definitions are text the reader reads, and a rate smuggled into one is
    // the same claim.
    //
    // THE PLAN'S OWN PROSE IS EXCLUDED, and that exclusion is the honest scope
    // rather than a hole: `description` and `status_note` are the wiki author's
    // sentences, rendered verbatim, and three plans on the real corpus have a
    // percentage in one ("Anthropic legitimately shrank the file by 72%"). The
    // rule is about what this page COMPUTES; rewriting an author's prose to
    // satisfy it would be a different and worse bug.
    const mount = await openedPage();
    chip(mount, "activity:landed").click();
    for (const verbatim of mount.querySelectorAll(".pl-desc, .pl-note-block")) verbatim.remove();
    const text = mount.textContent ?? "";
    expect(text).not.toContain("%");
    expect(text.toLowerCase()).not.toContain("percent");
    for (const node of mount.querySelectorAll("[title]")) {
      const title = node.getAttribute("title") ?? "";
      expect(title).not.toContain("%");
      expect(title.toLowerCase()).not.toContain("percent");
    }
  });

  test("the sheet gives the mark something to see, in one place", () => {
    // The DOM half of the affordance is a class; the visible half is here, and
    // the sheet has no compiler. A `.pl-def` with no rule is a tooltip nobody
    // knows is there, which is the exact failure this whole feature is written
    // against.
    const rule = /\.pl-def \{[^}]*\}/.exec(stylesheet)![0];
    expect(rule).toContain("cursor: help");
    expect(rule).toContain("underline dotted");
    // The two BLOCK sites opt out of the underline on the box and put it on the
    // label instead — underlining a tile would underline its number too.
    expect(stylesheet).toContain(".pl-tile.pl-def, .pl-m.pl-def { text-decoration: none; }");
    expect(stylesheet).toContain(".pl-tile.pl-def .pl-tile-l, .pl-m.pl-def .pl-m-l {");
  });
});

// ---------------------------------------------------------- the campaign cards
//
// THE FOLD'S OWN ACCEPTANCE RULE, on the fixture: NO CAMPAIGN LOSES ITS SURFACE.
// The cards used to be drawn on `#/pipeline`, one per campaign session in the
// window. They are here now — under the plan row whose leg IS that session — so
// the campaigns the join cannot attribute would have gone with the move unless
// something caught them. `unplannedCampaigns` is that something, and both halves
// of the split are pinned here against the REAL rollup, not against props.
describe("the campaign cards", () => {
  test("the fixture really produces one card of each kind", () => {
    // If this fails, everything below is testing a payload that never existed.
    const campaignLeg = row(CAMPAIGN_SLUG).legs.find((l) => l.sessionId === CAMPAIGN)!;
    expect(campaignLeg.campaign).toBeDefined();
    expect(campaignLeg.campaign!.merges).toBe(2);
    expect(campaignLeg.campaign!.campaignIndex).toBe(2);
    // The TOTAL is re-read out of the gate line's own quote — the extractor
    // stores the index in a column and leaves the total in the text.
    expect(campaignLeg.campaign!.campaignTotal).toBe(4);
    expect(campaignLeg.campaign!.closingGate).toBe(true);
    expect(campaignLeg.campaign!.census.map((c) => c.agentType)).toEqual(["opus-implementer"]);
    // ...and the unattributed one is in the payload's own list, exactly once.
    expect(payload.unplannedCampaigns.map((c) => c.sessionId)).toEqual([ORPHAN_CAMPAIGN]);
    // A leg-borne card is NEVER also in the unplanned list: the two are a
    // partition of the ledger's campaigns, not two overlapping views of them.
    const onRows = new Set(
      payload.plans.flatMap((p) => p.legs.filter((l) => l.campaign).map((l) => l.sessionId)),
    );
    expect(onRows.has(CAMPAIGN)).toBe(true);
    expect(onRows.has(ORPHAN_CAMPAIGN)).toBe(false);
  });

  test("a card's own numbers are the CARD's, not the leg's", () => {
    // The reason the whole card rides on the leg instead of the five fields the
    // leg is missing: two of the ones that look duplicated are different
    // numbers. The card's span is its first and last MERGE; the leg's is the
    // session's first and last usage row.
    const leg = row(CAMPAIGN_SLUG).legs.find((l) => l.sessionId === CAMPAIGN)!;
    expect(leg.campaign!.startedAt).toBe("2026-08-12T10:00:00.000Z");
    expect(leg.campaign!.endedAt).toBe("2026-08-12T12:00:00.000Z");
    expect(leg.startedAt).toBe("2026-08-12T08:00:00.000Z");
    expect(leg.endedAt).toBe("2026-08-12T14:00:00.000Z");
    // ...and the money agrees, which is the property worth being able to check:
    // the card's comes from `campaignUsage` and the leg's from
    // `planSessionAggregates`, two queries folded apart.
    expect(leg.campaign!.totalTokens).toBe(leg.totalTokens);
    expect(leg.campaign!.costUSD).toBeCloseTo(leg.costUSD, 10);
  });

  test("the plan row's disclosure draws the card, with the gate strip on it", async () => {
    const mount = await renderPage();
    const node = rowNode(mount, CAMPAIGN_SLUG);
    // Closed, there is no card: the detail is built on the first click.
    expect(node.querySelectorAll(".pipe-camp")).toHaveLength(0);
    node.querySelector<HTMLElement>(".pl-head")!.click();
    const cards = node.querySelectorAll(".pipe-camp");
    expect(cards).toHaveLength(1);
    // The section heading is the row's; the strip is the card's.
    expect(node.textContent).toContain("Campaigns — 1 session");
    const text = cards[0]!.textContent ?? "";
    expect(text).toContain("PRs landed");
    expect(text).toContain("2/2"); // Reviewed is 0/2 here; Floor stated is 2/2.
    expect(text).toContain("Split check");
    expect(text).toContain("Closing gate");
    expect(text).toContain("stated");
    expect(text).toContain("Dispatches by agent type");
    expect(text).toContain("opus-implementer");
    // NEVER the filter sentence: nothing on this page narrows a card, so a card
    // here must not claim it is a whole-session reading of a filtered set.
    expect(text).not.toContain("Whole-session numbers");
    // A CAMPAIGN LEG IS STILL A LEG, and its title is still the way into that
    // session. Pinned on this side too because the card is the reason the link
    // exists at all: with only the no-card plan asserted, narrowing the anchor
    // to `!leg.campaign` — the exact shape the old page had — passed.
    const legs = [...node.querySelectorAll<HTMLAnchorElement>("a.pl-session")];
    expect(legs.map((a) => a.getAttribute("href"))).toEqual(
      row(CAMPAIGN_SLUG).legs.map((l) => `#/session/${encodeURIComponent(l.sessionId)}`),
    );
  });

  test("a plan with no campaign leg draws no card and no heading", async () => {
    const mount = await renderPage();
    const node = rowNode(mount, SLATED_SLUG);
    node.querySelector<HTMLElement>(".pl-head")!.click();
    expect(node.querySelectorAll(".pipe-camp")).toHaveLength(0);
    expect(node.textContent).not.toContain("Campaigns —");
  });

  test("the Unplanned campaigns section renders NON-EMPTY, with its count", async () => {
    const mount = await renderPage();
    const section = mount.querySelector<HTMLElement>(".pl-unplanned")!;
    expect(section).not.toBeNull();
    expect(section.querySelector("h2")!.textContent).toBe("Unplanned campaigns (1)");
    // A card, drawn by the SAME renderer as the one under a plan row.
    expect(section.querySelectorAll(".pipe-camp")).toHaveLength(1);
    expect(section.textContent).toContain("PRs landed");
    expect(section.textContent).toContain("opus-finder");
    // One line of prose saying what this is, and what does and does not narrow
    // it — the chips above it filter plan rows, and this is not one.
    expect(section.textContent).toContain("no plan file claims");
    expect(section.textContent).toContain("do not narrow this list");
    // The heading carries a definition, like every derived number on this page.
    expect(section.querySelector("h2")!.classList.contains("pl-def")).toBe(true);
  });

  test("...and the empty state says so rather than disappearing", async () => {
    const mount = await renderPage({ ...payload, unplannedCampaigns: [] });
    const section = mount.querySelector<HTMLElement>(".pl-unplanned")!;
    expect(section.querySelector("h2")!.textContent).toBe("Unplanned campaigns (0)");
    expect(section.querySelectorAll(".pipe-camp")).toHaveLength(0);
    expect(section.textContent).toContain("Every campaign the ledger sees is claimed by a plan");
    // The note is the section's, not the card list's: what does and does not
    // narrow this list is exactly what a reader looking at an empty one needs.
    expect(section.textContent).toContain("do not narrow this list");
  });

  test("the empty state under a WINDOW says the window, not a global fact", async () => {
    // "Every campaign the ledger sees is claimed by a plan file" is false under
    // `?since`: on the production corpus 12 unplanned cards exist and a 14-day
    // window shows none of them, because their last merge fell outside it. The
    // section must not report a windowed absence as a corpus fact.
    const mount = await renderPage({
      ...payload,
      since: "2026-08-14T00:00:00.000Z",
      unplannedCampaigns: [],
    });
    const section = mount.querySelector<HTMLElement>(".pl-unplanned")!;
    const text = section.textContent ?? "";
    expect(text).toContain("in this window");
    expect(text).not.toContain("Every campaign the ledger sees is claimed by a plan");
    expect(section.textContent).toContain("do not narrow this list");
  });

  test("a chip narrows the plan rows and leaves the unplanned section alone", async () => {
    // The section is not a plan row, so no chip can select or deselect it — and
    // the section says that out loud rather than leaving the reader to infer it
    // from a count that never moves.
    const mount = await renderPage();
    chip(mount, "activity:backlog").click();
    expect(shownSlugs(mount)).toEqual([BACKLOG_SLUG]);
    const section = mount.querySelector<HTMLElement>(".pl-unplanned")!;
    expect(section.querySelector("h2")!.textContent).toBe("Unplanned campaigns (1)");
    expect(section.querySelectorAll(".pipe-camp")).toHaveLength(1);
  });

  test("`?since` drops an unplanned card whole, on its LAST merge", async () => {
    // The row rule, applied to a card: a window that opens after the campaign's
    // last merge hides it; one that opens before keeps it, WHOLE.
    const after = new Date(Date.parse(ORPHAN_CAMPAIGN_AT) + 60_000).toISOString();
    const before = new Date(Date.parse(ORPHAN_CAMPAIGN_AT) - 60_000).toISOString();
    expect(filterPlansSince(payload, after).unplannedCampaigns).toHaveLength(0);
    const kept = filterPlansSince(payload, before).unplannedCampaigns;
    expect(kept).toHaveLength(1);
    // WHOLE: byte for byte the card the full-corpus payload carried.
    expect(kept[0]).toBe(payload.unplannedCampaigns[0]);
    const mount = await renderPage(filterPlansSince(payload, after));
    const section = mount.querySelector<HTMLElement>(".pl-unplanned")!;
    expect(section.querySelector("h2")!.textContent).toBe("Unplanned campaigns (0)");
  });
});
