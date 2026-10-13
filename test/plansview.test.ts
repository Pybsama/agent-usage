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
  PLAN_SORTS,
  isPlanSortKey,
  maxRoundsMark,
  packLanes,
  planDuration,
  planFacetCounts,
  planFacetGroups,
  planFacetHash,
  planFacetSelection,
  planGlossary,
  planRowsMatching,
  planSortFromHash,
  planSortValue,
  planTileTotals,
  planTimeline,
  renderPlansPage,
  reviewMark,
  otherPlansOf,
  sortPlanRows,
  sortPlansBy,
} from "../src/plansview";
import {
  RATIO_MIN_BUILD_USD,
  type ReworkSplit,
  dispatchedUSD,
  reworkReading,
  typedUSD,
} from "../src/rework";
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
  WINDOW_SINCE,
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
    // A FIXED window: the fixture's legs carry fixed dates (see `WINDOW_SINCE`).
    const windowed = filterPlansSince(payload, WINDOW_SINCE);
    const mount2 = await renderPage(windowed);
    expect(windowed.plans.length).toBeGreaterThan(0);
    expect(mount2.querySelectorAll(".pl-plan").length).toBe(windowed.plans.length);
    expect(windowed.plans.length).toBeLessThan(payload.plans.length);
  });

  test("a host with no planDir says the feature is off rather than showing an empty list", async () => {
    const off: PlansPayload = { ...payload, configured: false, plans: [] };
    const mount = await renderPage(off);
    expect(mount.querySelector(".pl-plan")).toBeNull();
    expect(mount.textContent).toContain("No plan directory is configured");
  });

  test("a shed rollup says so, instead of reading as a dead loop", async () => {
    // "Rolled up 17 minutes ago on the ingest tick (663 ms)" is the same
    // sentence a hung tick would print, and at the backoff's 16-tick cap it is
    // what the page shows while the loop is perfectly healthy and shedding on
    // purpose (`src/tickloop.ts`). One line beside it, from the payload's
    // `shed`, is the difference.
    const shedding: PlansPayload = {
      ...payload,
      shed: { skippedTicks: 9, nextRefreshInTicks: 8 },
    };
    const note = (await renderPage(shedding)).querySelector(".pl-note-box")!;
    expect(note.textContent).toContain(
      "Plan refresh shed under load, 9 ticks since the last rollup; " +
        "the next one is 8 ticks away.",
    );
    // ...and the rollup's own age is still there: the shed line explains that
    // line rather than replacing it.
    expect(note.textContent).toContain("on the ingest tick");
  });

  test("the shed line singularises, and is ABSENT when the loop is keeping up", async () => {
    const one: PlansPayload = {
      ...payload,
      shed: { skippedTicks: 1, nextRefreshInTicks: 1 },
    };
    expect((await renderPage(one)).querySelector(".pl-note-box")!.textContent).toContain(
      "shed under load, 1 tick since the last rollup; the next one is 1 tick away.",
    );
    // The healthy page carries nothing extra — the field is null, and this is
    // the assertion that stops the line from becoming permanent furniture.
    const healthy: PlansPayload = { ...payload, shed: null };
    expect(
      (await renderPage(healthy)).querySelector(".pl-note-box")!.textContent,
    ).not.toContain("shed under load");
  });

  test("the first interval of a shed says only the half that is true yet", async () => {
    // The loop decides to shed at the BOTTOM of the tick that overran and skips
    // nothing until the TOP of the next one, so `/api/plans` reports the run
    // with `skippedTicks: 0` for a whole interval (`PlanShedBackoff.shedding`).
    // "0 ticks since the last rollup" reads as a bug on a page whose whole job
    // there is to say the staleness is deliberate.
    const armed: PlansPayload = {
      ...payload,
      shed: { skippedTicks: 0, nextRefreshInTicks: 2 },
    };
    const text = (await renderPage(armed)).querySelector(".pl-note-box")!.textContent;
    expect(text).toContain("Plan refresh shed under load; the next one is 2 ticks away.");
    expect(text).not.toContain("0 tick");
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
    //
    // ALL SIX CELLS NOW, and the rework cell is the one that had a second wrong
    // answer available: a plan nothing dispatched has `reworkUSD` 0, so a cell
    // keying off the money alone would print `0×` here — "this plan reworked
    // nothing", stated about work that never happened.
    const mount = await renderPage();
    const node = rowNode(mount, BACKLOG_SLUG);
    const metrics = [...node.querySelectorAll(".pl-m")].map((m) => m.textContent);
    expect(row(BACKLOG_SLUG).legs.length).toBe(0);
    expect(metrics.filter((m) => m?.startsWith("—")).length).toBe(6);
    expect(node.querySelector(".pl-metrics")!.textContent).not.toContain("0×");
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
      verdictMissing: t.verdictMissing,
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

describe("the sort row — the ordering this page never had", () => {
  const sortChip = (mount: HTMLElement, key: string): HTMLButtonElement => {
    const b = [...mount.querySelectorAll<HTMLButtonElement>(".pl-sortbar .pl-chip")].find(
      (n) => n.dataset.sort === key,
    );
    if (!b) throw new Error(`no sort chip for ${key}`);
    return b;
  };

  /**
   * The row `?sort=rounds` must put first, computed the way the code ranks —
   * highest `maxRounds * 100 + reworkRounds`, recency breaking a tie.
   *
   * IT DOES NOT GUARD THE PACKING, and the docstring that claimed it did was
   * wrong. Measured on this fixture: exactly two rows carry any rounds at all
   * (`demo-labelled-rounds-plan` and `demo-reviewed-rounds-plan`) and they are
   * identical on both halves — max 2, rework 1 — so nothing here can tell
   * `maxRounds * 100 + reworkRounds` from `maxRounds` alone, and mutating the
   * packing leaves every test below green. What actually pins it is the
   * dedicated `planSortValue` test above, which builds the two rows that
   * disagree by hand. This helper's job is narrower: name the expected top row
   * without hard-coding a slug that a fixture change would silently invalidate.
   *
   * The tie is broken by RECENCY rather than by `payload.plans`' incoming
   * order, because recency is what the page falls back to — resting on array
   * order would make the deep-link assertion pass by coincidence.
   */
  const worstByRounds = (): PlanRollupRow =>
    sortPlanRows(payload.plans).reduce((a, b) =>
      b.maxRounds * 100 + b.reworkRounds > a.maxRounds * 100 + a.reworkRounds ? b : a,
    );

  test("six orders, rework spend among them now that the split rides the row", async () => {
    // `rework spend` was withheld while the split did not exist — a chip that
    // cannot rank is worse than an absent one — and it is here now that the row
    // carries `rework`. `PlanSortKey` is derived from this array, which is what
    // keeps `planSortValue`'s switch exhaustive without a stub case.
    expect(PLAN_SORTS.map((s) => s.key)).toEqual([
      "recent",
      "rounds",
      "rework",
      "findings",
      "cost",
      "active",
    ]);
    expect(isPlanSortKey("rework")).toBe(true);
    const mount = await renderPage();
    expect(mount.querySelectorAll(".pl-sortbar .pl-chip").length).toBe(PLAN_SORTS.length);
  });

  test("the row is a NAMED GROUP of pressed chips — not a radiogroup it cannot honour", async () => {
    // `role="radio"` PROMISES ARROW KEYS: a radiogroup is one tab stop with
    // Left/Right moving and selecting inside it, and a screen-reader user who
    // hears "radio, 1 of 5" and presses Right on these gets nothing. Announcing
    // a keyboard contract the page does not implement is worse than the plain
    // buttons, so the role is gone and the single-choice reading is carried by
    // the group's name plus exactly one pressed chip.
    const mount = await renderPage();
    const group = mount.querySelector(".pl-sortbar .pl-fgroup")!;
    expect(group.getAttribute("role")).toBe("group");
    expect(group.getAttribute("aria-label")).toBe("sort");
    const chips = [...mount.querySelectorAll<HTMLButtonElement>(".pl-sortbar .pl-chip")];
    expect(chips.every((c) => c.getAttribute("role") === null)).toBe(true);
    expect(chips.every((c) => c.getAttribute("aria-checked") === null)).toBe(true);
    expect(chips.filter((c) => c.getAttribute("aria-pressed") === "true").length).toBe(1);
    // EXACTLY ONE, and the rest explicitly off rather than absent: an unpressed
    // chip with no `aria-pressed` is not a toggle at all to a listener, and the
    // "one of these" reading rests on the other four being audibly off.
    expect(chips.filter((c) => c.getAttribute("aria-pressed") === "false").length).toBe(
      chips.length - 1,
    );
    // Same spelling as the FILTER chips above, which is the point: one chip
    // vocabulary on the page, keyboard behaviour included.
    expect(chip(mount, "activity:backlog").getAttribute("aria-pressed")).toBe("false");
  });

  test("`rounds` ranks on the WORST merge first and the amount of rework second", () => {
    // The pair, not either alone: "we reviewed one PR four times" and "we
    // reviewed four PRs twice" are different problems, and the first is the one
    // the reader came for.
    const worse = { maxRounds: 4, reworkRounds: 0 } as PlanRollupRow;
    const more = { maxRounds: 2, reworkRounds: 9 } as PlanRollupRow;
    expect(planSortValue(worse, "rounds")!).toBeGreaterThan(planSortValue(more, "rounds")!);
    // ...and within one `maxRounds`, the amount breaks the tie.
    const tie = { maxRounds: 4, reworkRounds: 3 } as PlanRollupRow;
    expect(planSortValue(tie, "rounds")!).toBeGreaterThan(planSortValue(worse, "rounds")!);
    // The packing survives the corpus's own extremes, measured 2026-08-17: the
    // largest reworkRounds is 10 against a largest maxRounds of 4, so the second
    // term is nowhere near overflowing the first.
    const packed = { maxRounds: 1, reworkRounds: 99 } as PlanRollupRow;
    const next = { maxRounds: 2, reworkRounds: 0 } as PlanRollupRow;
    expect(planSortValue(next, "rounds")!).toBeGreaterThan(planSortValue(packed, "rounds")!);
  });

  test("a row the key cannot speak for goes to the BOTTOM, not to zero", () => {
    // "This plan reworked a lot", "it did not" and "we cannot tell" are three
    // tiers, and a `?? 0` merges the last two — putting a plan whose rounds
    // nobody could read among the clean ones.
    const rows = [
      { slug: "unreadable", maxRounds: 0, reworkRounds: 0, lastAt: "2026-08-16", mtimeIso: "" },
      { slug: "clean", maxRounds: 1, reworkRounds: 0, lastAt: "2026-08-01", mtimeIso: "" },
      { slug: "bad", maxRounds: 3, reworkRounds: 2, lastAt: "2026-08-02", mtimeIso: "" },
    ] as PlanRollupRow[];
    expect(sortPlansBy(rows, "rounds").map((r) => r.slug)).toEqual(["bad", "clean", "unreadable"]);
  });

  test("KNOWN CLEAN is not UNKNOWN: zero findings on a merged plan outranks a backlog row", () => {
    // The prototype's `row.findings || null` sent every plan that merged and had
    // nothing found into the same unrankable tier as a plan nothing has ever
    // executed. A merged plan with no findings is a measurement; a backlog row
    // has nothing to have found.
    const merged = { merges: 2, findings: 0 } as PlanRollupRow;
    const backlog = { merges: 0, findings: 0 } as PlanRollupRow;
    expect(planSortValue(merged, "findings")).toBe(0);
    expect(planSortValue(backlog, "findings")).toBeNull();
    // ...and the same rule on the two spend keys, which read `legs` because a
    // plan can carry legs and no merge at all.
    const ran = { legs: [{}], costUSD: 0, activeHours: 0 } as unknown as PlanRollupRow;
    const never = { legs: [], costUSD: 0, activeHours: 0 } as unknown as PlanRollupRow;
    expect(planSortValue(ran, "cost")).toBe(0);
    expect(planSortValue(never, "cost")).toBeNull();
    expect(planSortValue(ran, "active")).toBe(0);
    expect(planSortValue(never, "active")).toBeNull();
  });

  test("equal values fall back to the page's own recency order", () => {
    const ordered = sortPlansBy(payload.plans, "findings");
    for (let i = 1; i < ordered.length; i++) {
      const a = planSortValue(ordered[i - 1]!, "findings");
      const b = planSortValue(ordered[i]!, "findings");
      if (a !== null && b !== null && a === b) {
        // Same key ⇒ the more recent of the two is first.
        expect((ordered[i - 1]!.lastAt ?? "") >= (ordered[i]!.lastAt ?? "")).toBe(true);
      }
    }
  });

  test("`recent` is the identity — the order the page has always had", () => {
    expect(sortPlansBy(payload.plans, "recent").map((r) => r.slug)).toEqual(
      sortPlanRows(payload.plans).map((r) => r.slug),
    );
  });

  test("pressing a sort chip MOVES THE EXISTING NODES, so an open row stays open", async () => {
    // The property the whole `paint` path is built around: `append` on a node
    // already in the tree moves it. A rebuild would close every disclosure the
    // reader had opened — the state they are sorting IN ORDER to reach — and
    // re-measure every timeline besides.
    history.replaceState(null, "", PLANS_HASH);
    const mount = await renderPage();
    const first = shownSlugs(mount)[0]!;
    rowNode(mount, first).querySelector<HTMLElement>(".pl-head")!.click();
    expect(rowNode(mount, first).classList.contains("pl-open")).toBe(true);
    const node = rowNode(mount, first);

    sortChip(mount, "rounds").click();
    // The SAME element object, still open, in a new position.
    expect(rowNode(mount, first).isSameNode(node)).toBe(true);
    expect(node.classList.contains("pl-open")).toBe(true);
    expect(shownSlugs(mount)[0]).not.toBe(first);
    const worst = worstByRounds();
    expect(worst.maxRounds).toBeGreaterThan(0);
    expect(shownSlugs(mount)[0]).toBe(worst.slug);
  });

  test("the order is in the URL, the default writes no param, and old links still mean what they meant", async () => {
    history.replaceState(null, "", PLANS_HASH);
    const mount = await renderPage();
    sortChip(mount, "cost").click();
    expect(location.hash).toBe(`${PLANS_HASH}?sort=cost`);
    expect(planSortFromHash(location.hash)).toBe("cost");
    // Back to the default and the param goes away entirely.
    sortChip(mount, "recent").click();
    expect(location.hash).toBe(PLANS_HASH);
    expect(planFacetHash(new Set())).toBe(PLANS_HASH);
    // A saved link from before this control existed carries no `sort` and is
    // still the recency page it was.
    expect(planSortFromHash(`${PLANS_HASH}?f=activity%3Abacklog`)).toBe("recent");
    // An unknown key is the default, not a blank page: this value reaches a
    // switch, and a hand-edited URL must cost the reader an ordering at most.
    expect(planSortFromHash(`${PLANS_HASH}?sort=nonsense`)).toBe("recent");
    // Both params together, in one hash, either way round.
    expect(planFacetHash(new Set(["activity:backlog"]), "rounds")).toBe(
      `${PLANS_HASH}?f=activity%3Abacklog&sort=rounds`,
    );
    expect(planSortFromHash(`${PLANS_HASH}?sort=rounds&f=activity%3Abacklog`)).toBe("rounds");
    expect(planFacetSelection(`${PLANS_HASH}?f=activity%3Abacklog&sort=rounds`)).toEqual(
      new Set(["activity:backlog"]),
    );
  });

  test("THE FIRST `sort` DECIDES, whatever it says — and it is percent-decoded", () => {
    // A hash carrying the param twice must resolve the same way whether or not
    // the first one is a key this page knows. Scanning for the first VALID one
    // made `?sort=cost&sort=rounds` mean cost and `?sort=nope&sort=rounds` mean
    // rounds — the same URL shape answering to two different rules, and the
    // second one letting a stale param behind a typo take over the page.
    expect(planSortFromHash(`${PLANS_HASH}?sort=cost&sort=rounds`)).toBe("cost");
    expect(planSortFromHash(`${PLANS_HASH}?sort=nope&sort=rounds`)).toBe("recent");
    // Decoded like the facet keys beside it: a hand-edited or middleware-mangled
    // URL that escapes an ordinary letter still names the same order.
    expect(planSortFromHash(`${PLANS_HASH}?sort=%72ounds`)).toBe("rounds");
    // ...and a malformed escape is a readable page with the default order, never
    // a throw on the render path.
    expect(planSortFromHash(`${PLANS_HASH}?sort=%zz`)).toBe("recent");
  });

  test("pressing `recent` on a garbage `sort` SCRUBS IT, though the order does not change", async () => {
    // The page already read `?sort=bogus` as recent, so pressing `recent` was a
    // no-op and the reader could not get rid of the param that made them press
    // it. The order the URL states and the order on screen have to agree.
    history.replaceState(null, "", `${PLANS_HASH}?sort=bogus`);
    const mount = await renderPage();
    const before = shownSlugs(mount);
    sortChip(mount, "recent").click();
    expect(location.hash).toBe(PLANS_HASH);
    expect(shownSlugs(mount)).toEqual(before);
    // A filter beside it survives the scrub — only the order is rewritten.
    history.replaceState(null, "", `${PLANS_HASH}?f=activity%3Abacklog&sort=bogus`);
    const filtered = await renderPage();
    sortChip(filtered, "recent").click();
    expect(location.hash).toBe(`${PLANS_HASH}?f=activity%3Abacklog`);
  });

  test("REORDERING IS NOT A NAVIGATION — it replaces, never pushes", async () => {
    // Back on this page already means "leave the filtered view". A push per
    // sort press would make it mean "undo one ordering" instead.
    history.replaceState(null, "", PLANS_HASH);
    const mount = await renderPage();
    const before = history.length;
    sortChip(mount, "rounds").click();
    sortChip(mount, "findings").click();
    expect(history.length).toBe(before);
  });

  test("the unsorted page is byte-for-byte the order it has always had, and says nothing in the URL", async () => {
    history.replaceState(null, "", PLANS_HASH);
    const mount = await renderPage();
    expect(shownSlugs(mount)).toEqual(sortPlanRows(payload.plans).map((r) => r.slug));
    expect(location.hash).toBe(PLANS_HASH);
    expect(sortChip(mount, "recent").getAttribute("aria-pressed")).toBe("true");
  });

  test("a deep link opens already sorted, with the chip pressed", async () => {
    history.replaceState(null, "", `${PLANS_HASH}?sort=rounds`);
    const mount = await renderPage();
    expect(sortChip(mount, "rounds").getAttribute("aria-pressed")).toBe("true");
    expect(shownSlugs(mount)[0]).toBe(worstByRounds().slug);
  });

  test("sorting and filtering are independent — the chips choose which, the sort chooses order", async () => {
    history.replaceState(null, "", `${PLANS_HASH}?sort=rounds`);
    const mount = await renderPage();
    const all = shownSlugs(mount);
    chip(mount, "activity:landed").click();
    const filtered = shownSlugs(mount);
    expect(filtered.length).toBeLessThan(all.length);
    // The survivors keep the order they had in the unfiltered list.
    expect(filtered).toEqual(all.filter((s) => filtered.includes(s)));
    // ...and the sort survived the toggle, in the DOM and in the URL.
    expect(sortChip(mount, "rounds").getAttribute("aria-pressed")).toBe("true");
    expect(location.hash).toContain("sort=rounds");
  });
});

describe("how much rework there was, on the row and on the axis", () => {
  test("`reworkRounds` is the extra waves, summed over the plan's merges", () => {
    // Derived in the rollup from the PRs already on the row — no query of its
    // own. The labelled fixture plan lands two merges: one that took two rounds
    // and one whose rounds nothing states.
    const p = row(LABELLED_SLUG);
    expect(p.prs.map((pr) => pr.rounds)).toEqual([2, 0]);
    expect(p.maxRounds).toBe(2);
    expect(p.reworkRounds).toBe(1);
    // A merge with no readable round contributes 0, never −1.
    expect(payload.plans.every((r) => r.reworkRounds >= 0)).toBe(true);
    expect(row(BACKLOG_SLUG).reworkRounds).toBe(0);
  });

  test("the rounds cell prints the worst merge, WHERE THAT NUMBER CAME FROM, and the extra waves", async () => {
    const mount = await renderPage();
    const roundsCell = (slug: string): string =>
      [...rowNode(mount, slug).querySelectorAll(".pl-m")]
        .find((m) => m.querySelector(".pl-m-l")?.textContent === "rounds")!
        .querySelector(".pl-m-v")!.textContent!;
    // Stated rounds: no mark, and one extra wave beside them.
    expect(roundsCell(LABELLED_SLUG)).toBe("2+1");
    // Clustered rounds: the same `~` the opened row's merges table prints, so
    // the ranked number and the audit trail cannot disagree about this row.
    expect(row(REVIEWED_SLUG).prs.every((pr) => pr.roundsSource === "inferred")).toBe(true);
    expect(roundsCell(REVIEWED_SLUG)).toBe("2~+1");
    // A backlog row has no rounds at all and says so — no zero, no mark.
    expect(roundsCell(BACKLOG_SLUG)).toBe("—");
  });

  test("the pair is not read out as ARITHMETIC — `2+1` is two rounds and one more wave", async () => {
    // `2+1` and `2~+1` are two numbers and a provenance mark sharing a cell, and
    // a screen reader has no way to know that: it reads the run of glyphs, which
    // is a sum and a tilde. The mark and the second number are hidden and the
    // cell says the whole thing in words instead.
    const mount = await renderPage();
    const value = (slug: string): HTMLElement =>
      [...rowNode(mount, slug).querySelectorAll(".pl-m")]
        .find((m) => m.querySelector(".pl-m-l")?.textContent === "rounds")!
        .querySelector<HTMLElement>(".pl-m-v")!;
    const labelled = value(LABELLED_SLUG);
    expect(labelled.querySelector(".pl-m-sup")!.getAttribute("aria-hidden")).toBe("true");
    expect(labelled.getAttribute("aria-label")).toBe("2 rounds, 1 extra review wave");
    // The PRINTED text is untouched — this is what a sighted reader scans, and
    // the glyphs are the compact form the column was designed around.
    expect(labelled.textContent).toBe("2+1");
    // An estimated max says so in the words too, since the label replaces the
    // `~` for a listener rather than sitting beside it.
    expect(value(REVIEWED_SLUG).getAttribute("aria-label")).toBe(
      "an estimated 2 rounds, 1 extra review wave",
    );
    // Nothing to disambiguate, nothing added: a plain number needs no label, and
    // neither does a row with no rounds at all.
    expect(value(BACKLOG_SLUG).getAttribute("aria-label")).toBeNull();
    expect(value(BACKLOG_SLUG).querySelector(".pl-m-sup")).toBeNull();
    // THE LABEL ONLY REPLACES THE TEXT IF THE ROLE LETS IT. A bare `<div>` is
    // `generic`, which ARIA PROHIBITS naming: the label is dropped and the `~`
    // is read out as a tilde anyway — measured over CDP before this line
    // existed. `img` is a naming role and hides its children from the tree, so
    // the words are what a listener gets and the glyphs are not. It goes on
    // exactly the cells that carry a label, and nowhere else: a plain number
    // announced as an image would be worse than the div it replaced.
    for (const slug of [LABELLED_SLUG, REVIEWED_SLUG, BACKLOG_SLUG]) {
      const v = value(slug);
      expect(v.getAttribute("role")).toBe(v.getAttribute("aria-label") === null ? null : "img");
    }
    expect(labelled.getAttribute("role")).toBe("img");
    // ...and the role is not enough on its own. ARIA says an `img`'s children
    // are presentational; CHROMIUM DOES NOT PRUNE THEM — measured over CDP on a
    // four-case page: `role="img" aria-label="…"` wrapping a bare text node
    // still exposes `StaticText "2~"`, while the same div with the text inside
    // an `aria-hidden` span exposes no children at all (as a real `<img alt>`
    // does). So the glyphs are wrapped and hidden, and the label is the only
    // thing left to announce.
    const hidden = [...labelled.children].filter((c) => c.getAttribute("aria-hidden") === "true");
    expect(hidden.length).toBe(labelled.children.length);
    expect(labelled.childNodes.length).toBe(hidden.length);
    expect(hidden.map((c) => c.textContent).join("")).toBe("2+1");
    // The unlabelled cell keeps its bare text node: hiding it there would take
    // the number away from a listener and leave nothing in its place.
    const plain = value(BACKLOG_SLUG);
    expect(plain.childNodes.length).toBe(1);
    expect(plain.querySelector("[aria-hidden]")).toBeNull();
    // ...across the whole page, not only the three fixtures above: every
    // labelled cell on any row carries the role, and no unlabelled one does.
    const cells = [...mount.querySelectorAll<HTMLElement>(".pl-m-v")];
    expect(cells.length).toBeGreaterThan(3);
    expect(
      cells.filter((c) => (c.getAttribute("aria-label") === null) !== (c.getAttribute("role") === null)),
    ).toEqual([]);
  });

  test("the provenance mark takes the STRONGEST source among the merges tied at the maximum", () => {
    // A max that a labelled merge reaches is stated, whatever else reached it —
    // and `assumed` is the weakest reading of all: reviewed, with nothing naming
    // a round. Measured over the corpus 2026-08-17: of the 96 rows with a round
    // count, 25 print no mark, 56 print `~` and 15 print `?`.
    const p = row(LABELLED_SLUG);
    const pr = p.prs[0]!;
    const mixed = {
      ...p,
      maxRounds: 2,
      prs: [pr, { ...pr, roundsSource: "inferred" as const }],
    };
    expect(maxRoundsMark(mixed)).toBe("");
    expect(maxRoundsMark({ ...mixed, prs: [{ ...pr, roundsSource: "inferred" as const }] })).toBe("~");
    expect(
      maxRoundsMark({
        ...mixed,
        maxRounds: 1,
        prs: [{ ...pr, rounds: 1, roundsSource: "assumed" as const }],
      }),
    ).toBe("?");
    expect(maxRoundsMark(row(BACKLOG_SLUG))).toBe("");
  });

  test("a merge that came back is a TALLER TICK, and the alarm still outranks it", async () => {
    const mount = await renderPage();
    const ticks = [...rowNode(mount, LABELLED_SLUG).querySelectorAll(".pl-tl-tick")];
    // Two merges: the two-round one grows, the one with no readable round does
    // not — absence of evidence is not a fix round.
    expect(ticks.length).toBe(2);
    expect(ticks.filter((t) => t.classList.contains("pl-rounds2")).length).toBe(1);
    expect(ticks.filter((t) => t.classList.contains("pl-rounds3")).length).toBe(0);
    expect(planTimeline(row(LABELLED_SLUG)).ticks.map((t) => t.rounds)).toEqual([2, 0]);
    // Three rounds and up is the second step, and there is no third.
    const deep = {
      ...row(LABELLED_SLUG),
      prs: row(LABELLED_SLUG).prs.map((pr) => ({ ...pr, rounds: 4 })),
    };
    const deepMount = await renderPage({ ...payload, plans: [deep] });
    const deepTicks = [...deepMount.querySelectorAll(".pl-tl-tick")];
    expect(deepTicks.every((t) => t.classList.contains("pl-rounds3"))).toBe(true);
    // The red mark keeps its colour whatever its rounds: the sheet's alarm
    // override is what says so, and both classes are on the same node.
    const alarming = {
      ...row(LABELLED_SLUG),
      preStandard: false,
      prs: row(LABELLED_SLUG).prs.map((pr) => ({ ...pr, rounds: 2, silentUnreviewed: true })),
    };
    const alarmMount = await renderPage({ ...payload, plans: [alarming] });
    const both = [...alarmMount.querySelectorAll(".pl-tl-tick")];
    expect(both.every((t) => t.classList.contains("pl-alarm") && t.classList.contains("pl-rounds2"))).toBe(true);
    // The three-class override has to pin the GEOMETRY, not only the colour.
    // It ties `.pl-tl-tick.pl-rounds3` on specificity and only wins by sitting
    // later in the sheet, so every property that rule sets must be restated
    // here or an alarm that also came back silently takes the rounds mark's
    // height and width — and stops being the widest mark on the axis, which is
    // the one dimension left that says "find this one first".
    // Anchored at the start of a line, or `.pl-tl-tick` would find the shared
    // `cursor: help` rule it appears in the middle of.
    const decls = (selector: string): string =>
      new RegExp(`^\\s*${selector.replace(/[.*+?^$()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`, "m").exec(
        stylesheet,
      )?.[1] ?? "";
    const combined = decls(".pl-tl-tick.pl-alarm.pl-rounds2, .pl-tl-tick.pl-alarm.pl-rounds3");
    expect(combined).toContain("background: var(--danger)");
    expect(combined).toMatch(/height:\s*\d+px/);
    expect(combined).toMatch(/width:\s*\d+px/);
    const px = (block: string, prop: string): number =>
      Number(new RegExp(`${prop}:\\s*(\\d+)px`).exec(block)?.[1] ?? NaN);
    // ...and the alarm really is wider than the marks it outranks, in the plain
    // rule and in the combined one alike.
    const alarmWidth = px(decls(".pl-tl-tick.pl-alarm"), "width");
    const roundsWidth =
      px(decls(".pl-tl-tick.pl-rounds3"), "width") || px(decls(".pl-tl-tick"), "width");
    expect(alarmWidth).toBeGreaterThan(roundsWidth);
    expect(px(combined, "width")).toBe(alarmWidth);
  });

  test("the rounds cell carries BOTH definitions, and the sort has its own", async () => {
    const mount = await renderPage();
    const cell = [...rowNode(mount, LABELLED_SLUG).querySelectorAll(".pl-m")].find(
      (m) => m.querySelector(".pl-m-l")?.textContent === "rounds",
    )!;
    const g = planGlossary(payload);
    expect(cell.getAttribute("title")).toContain(g.rounds);
    expect(cell.getAttribute("title")).toContain(g.reworkRounds);
    expect(g.reworkRounds).toContain("(rounds − 1)");
    // The sort row's own label is where the ordering is defined, including the
    // caveat it inherits: ranking by rounds ranks partly on an estimate.
    expect(mount.querySelector(".pl-sortbar .pl-fgroup-l")!.getAttribute("title")).toBe(g.sort);
    expect(g.sort).toContain("bottom rather than to zero");
    expect(g.sort).toContain("clustered guess");
  });
});

// ------------------------------------------------- build vs. rework, on screen
//
// THE CELL HAS SIX REACHABLE STATES AND A SEVENTH NO CORPUS ROW REACHES, and the
// states are the feature: every one of them is a different claim about a plan,
// and the two the prototype collapsed ("no rework" against "no denominator", and
// a true zero against a rounded-down small ratio) are the two a reader would act
// on wrongly. Each is asserted through the RENDERED CELL rather than against a
// pure function, because the state that shipped wrong was a wiring one — the
// cell reading the money where the sort key reads the dispatches.
//
// The rows are built by spreading a REAL payload row and replacing its split,
// which is the mutation under test; the fixture corpus cannot produce a $10
// build leg, and a hand-typed row would let the cell's gate be deleted with this
// file green (claude-usage #157).
describe("what the rework cell says, and what it refuses to say", () => {
  const ZERO: ReworkSplit = {
    buildUSD: 0,
    reviewUSD: 0,
    fixUSD: 0,
    planReviewUSD: 0,
    scoutUSD: 0,
    untypedUSD: 0,
    mainLoopUSD: 0,
    reworkUSD: 0,
  };
  /**
   * A row whose split is exactly this, `reworkUSD` DERIVED — never passed in.
   * The payload's own invariant (`test/planrollup.test.ts`) is that rework is
   * review + fix, and a fixture free to disagree with it would be testing a row
   * the server cannot produce.
   */
  const withSplit = (
    slug: string,
    split: Partial<ReworkSplit>,
    extra: Partial<PlanRollupRow> = {},
  ): PlanRollupRow => {
    const rework = { ...ZERO, ...split };
    return {
      ...row(LABELLED_SLUG),
      slug,
      ...extra,
      rework: { ...rework, reworkUSD: rework.reviewUSD + rework.fixUSD },
    };
  };
  const cellOf = (mount: HTMLElement, slug: string): HTMLElement =>
    [...rowNode(mount, slug).querySelectorAll<HTMLElement>(".pl-m")].find(
      (m) => m.querySelector(".pl-m-l")?.textContent === "rework",
    )!;
  const cellText = (mount: HTMLElement, slug: string): string =>
    cellOf(mount, slug).querySelector(".pl-m-v")!.textContent!;

  // Named once here and read by every test below. BUILT IN `beforeAll`, not at
  // declaration: `withSplit` spreads a real payload row, and the payload does
  // not exist until this file's own `beforeAll` has run the ingest path.
  let RATIO: PlanRollupRow;
  let TENTH: PlanRollupRow;
  let THIN: PlanRollupRow;
  let NO_BUILD: PlanRollupRow;
  let CLEAN_RATIO: PlanRollupRow;
  let CLEAN_SCOUT: PlanRollupRow;
  let SUBCENT: PlanRollupRow;
  let UNTYPED_ONLY: PlanRollupRow;
  let MAIN_ONLY: PlanRollupRow;
  beforeAll(() => {
    RATIO = withSplit("state-ratio", { buildUSD: 100, reviewUSD: 500, fixUSD: 50 });
    TENTH = withSplit("state-tenth", { buildUSD: 130.42, reviewUSD: 0.93 });
    THIN = withSplit("state-thin", { buildUSD: 5, reviewUSD: 61 });
    NO_BUILD = withSplit("state-nobuild", { untypedUSD: 20, reviewUSD: 61 });
    CLEAN_RATIO = withSplit("state-clean-ratio", { buildUSD: 50 });
    CLEAN_SCOUT = withSplit("state-clean-scout", { scoutUSD: 20, untypedUSD: 20 });
    SUBCENT = withSplit("state-subcent", { untypedUSD: 20, buildUSD: 15, reviewUSD: 0.004 });
    UNTYPED_ONLY = withSplit("state-untyped-only", { untypedUSD: 20 });
    MAIN_ONLY = withSplit("state-mainloop", { mainLoopUSD: 30 });
  });

  test("all eight states, each one a different claim about the plan", async () => {
    const rows = [RATIO, TENTH, THIN, NO_BUILD, CLEAN_RATIO, CLEAN_SCOUT, SUBCENT, UNTYPED_ONLY, MAIN_ONLY];
    const mount = await renderPage({ ...payload, plans: [...rows, row(BACKLOG_SLUG)] });

    // 1. A RATIO, where there was enough labelled build spend to divide by.
    expect(RATIO.rework.reworkUSD / RATIO.rework.buildUSD).toBe(5.5);
    expect(cellText(mount, "state-ratio")).toBe("5.5×");
    // 2. `<0.1×` UNDER A TENTH, never a broken-looking `0.0×`. The figures are
    // the corpus's own smallest ratio, re-derived over the served payload
    // 2026-08-18: `claude-usage-drilldown-layout-v2`, $0.93 of review against
    // $130.42 of labelled build spend — 0.0071.
    expect(TENTH.rework.reworkUSD / TENTH.rework.buildUSD).toBeCloseTo(0.0071, 4);
    expect(cellText(mount, "state-tenth")).toBe("<0.1×");
    // 3 & 4. REWORK WITH NO DENOMINATOR IS THE MONEY ITSELF, under both bases.
    // `—` here would hide real spend: on the production corpus 2026-08-18 this
    // is 59 of 185 rows, where the building happened in the main loop.
    expect(cellText(mount, "state-thin")).toBe("$61.00");
    expect(cellText(mount, "state-nobuild")).toBe("$61.00");
    // 5. A TRUE ZERO, with a denominator — the seventh state, which no corpus
    // row reaches (nothing has $10 of build and no rework at all). `toFixed(1)`
    // on a 0 would print `0.0×`, which reads as a small number rounded down:
    // the one thing `<0.1×` exists to keep separate.
    expect(reworkReading(CLEAN_RATIO.rework).value).toBe(0);
    expect(cellText(mount, "state-clean-ratio")).toBe("0×");
    // 6. ...and a true zero with no denominator either. TYPED dispatches were
    // read — $20 of scout — and none of them was review or fix: a measurement,
    // not an absence. The unlabelled $20 beside it is not what earns the claim.
    expect(typedUSD(CLEAN_SCOUT.rework)).toBe(20);
    expect(cellText(mount, "state-clean-scout")).toBe("0×");
    // 7. SUB-CENT REWORK IS ZERO, because the money it would otherwise print is
    // `$0.00` and the ratio it would otherwise print is a `<0.1×` that says
    // there was rework. $0.004 of review against $15 of build is a real ratio
    // (0.00027) and a cell that stated it would be reporting rounding noise.
    expect(reworkReading(SUBCENT.rework).basis).toBe("ratio");
    expect(cellText(mount, "state-subcent")).toBe("0×");
    // ...and the same sub-cent rework with a TYPED scout and NO build must not
    // reach the money branch and print `$0.00` — that branch is guarded by the
    // same cent, and this row is the only one that reaches it.
    const subcentNoBuild = withSplit("state-subcent-scout", { scoutUSD: 20, reviewUSD: 0.004 });
    const mount2 = await renderPage({ ...payload, plans: [subcentNoBuild] });
    expect(cellText(mount2, "state-subcent-scout")).toBe("0×");
    // 8. ONLY UNLABELLED DISPATCHES IS `—`, not `0×`. `src/rework.ts` measured
    // that residual as holding builds AND reviews it cannot tell apart, so a
    // `0×` here would assert "this plan did not rework" exactly where the
    // classifier has no idea — see `typedUSD`.
    expect(dispatchedUSD(UNTYPED_ONLY.rework)).toBe(20);
    expect(typedUSD(UNTYPED_ONLY.rework)).toBe(0);
    expect(cellText(mount, "state-untyped-only")).toBe("—");
    // 9. NOTHING DISPATCHED IS `—`, though the plan ran: the whole session was
    // the main loop, so there is nothing here to split. The prototype printed a
    // bare `0` for this, which says the plan reworked nothing.
    expect(MAIN_ONLY.legs.length).toBeGreaterThan(0);
    expect(dispatchedUSD(MAIN_ONLY.rework)).toBe(0);
    expect(cellText(mount, "state-mainloop")).toBe("—");
    // ...and a backlog row reaches the same `—` through the same test.
    expect(cellText(mount, BACKLOG_SLUG)).toBe("—");
    // NO `0.0×` ANYWHERE ON THE PAGE, whatever the row.
    expect(mount.textContent).not.toContain("0.0×");
  });

  test("the cell and the sort key answer `can this row be spoken for` with ONE function", async () => {
    // The failure this pins is not arithmetic, it is DRIFT: a cell gated on
    // `legs.length` and a key gated on `reworkUSD > 0` both look right alone and
    // disagree about exactly the rows in between — a plan that dispatched and
    // reworked nothing, and one that dispatched nothing at all.
    const mount = await renderPage({ ...payload, plans: [CLEAN_SCOUT, UNTYPED_ONLY, MAIN_ONLY] });
    expect(cellText(mount, "state-clean-scout")).toBe("0×");
    expect(planSortValue(CLEAN_SCOUT, "rework")).toBe(0);
    expect(cellText(mount, "state-untyped-only")).toBe("—");
    expect(planSortValue(UNTYPED_ONLY, "rework")).toBeNull();
    expect(cellText(mount, "state-mainloop")).toBe("—");
    expect(planSortValue(MAIN_ONLY, "rework")).toBeNull();
    // The rule stated as the rule, over every state above: a cell that prints
    // `—` is unrankable and every other cell has a rank.
    for (const r of [
      RATIO,
      TENTH,
      THIN,
      NO_BUILD,
      CLEAN_RATIO,
      CLEAN_SCOUT,
      SUBCENT,
      UNTYPED_ONLY,
      MAIN_ONLY,
    ]) {
      const page = await renderPage({ ...payload, plans: [r] });
      const dash = cellText(page, r.slug) === "—";
      expect(planSortValue(r, "rework") === null).toBe(dash);
    }
  });

  test("sub-cent rework is zero on BOTH sides of the denominator question", async () => {
    // The eighth state has two halves and they take different branches: with a
    // denominator the ratio branch would print `<0.1×` (rework there was), and
    // without one the money branch would print `$0.00` (a dollar figure of
    // nothing). Both are the same claim — nothing was reworked — and both are
    // `0×`... except that a sub-cent TYPED total is not a typed dispatch at all,
    // so the no-build half falls through to `—` on the `typedUSD` gate above.
    const noBuild = withSplit("state-subcent-nobuild", { untypedUSD: 20, reviewUSD: 0.004 });
    const mount = await renderPage({ ...payload, plans: [SUBCENT, noBuild] });
    expect(cellText(mount, "state-subcent")).toBe("0×");
    expect(cellText(mount, "state-subcent-nobuild")).toBe("—");
    expect(planSortValue(noBuild, "rework")).toBeNull();
  });

  test("`rework spend` ranks on the MONEY, in three tiers", () => {
    // Not on the ratio: $2 against $1 is 2× and $600 against $400 is 1.5×, and
    // the reader pressing this chip is looking for where the money went.
    expect(planSortValue(THIN, "rework")).toBe(61);
    expect(planSortValue(RATIO, "rework")).toBe(550);
    const ordered = sortPlansBy([MAIN_ONLY, UNTYPED_ONLY, CLEAN_SCOUT, THIN, RATIO], "rework").map(
      (r) => r.slug,
    );
    expect(ordered.slice(0, 3)).toEqual(["state-ratio", "state-thin", "state-clean-scout"]);
    // The three tiers, named: reworked / typed-and-clean / no typed dispatch.
    // The last tier holds BOTH the row that dispatched nothing and the row whose
    // dispatches were all unlabelled — neither can be spoken for.
    expect(planSortValue(CLEAN_SCOUT, "rework")).toBe(0);
    expect(planSortValue(UNTYPED_ONLY, "rework")).toBeNull();
    expect(planSortValue(MAIN_ONLY, "rework")).toBeNull();
  });

  test("the 2× chip selects on the RATIO, and a thin build cannot buy its way in", async () => {
    // The chip and the cell's warn ink read the same `reworkReading`, so the
    // coloured rows and the selected rows are the same rows — and a row with
    // $500 of rework against $5 of build is NOT among them: 100× would be the
    // largest number on the page, computed from a denominator this page has
    // already measured as too thin to state (`RATIO_MIN_BUILD_USD`).
    const huge = withSplit("state-huge-thin", { buildUSD: 5, reviewUSD: 500 });
    const under = withSplit("state-under", { buildUSD: 100, reviewUSD: 190 });
    const rows = [RATIO, huge, under, NO_BUILD, CLEAN_RATIO, UNTYPED_ONLY, MAIN_ONLY];
    const facet = planFacetGroups(rows)
      .find((g) => g.key === "review")!
      .facets.find((f) => f.key === "review:rework2")!;
    expect(rows.filter((r) => facet.test(r)).map((r) => r.slug)).toEqual(["state-ratio"]);
    expect(huge.rework.buildUSD).toBeLessThan(RATIO_MIN_BUILD_USD);
    expect(reworkReading(under.rework).value).toBe(1.9);
    // ...and on the page: the chip's count is the predicate's count, pressing it
    // leaves exactly those rows, and the warn ink is on the same row.
    const mount = await renderPage({ ...payload, plans: rows });
    expect(chipCount(mount, "review:rework2")).toBe(1);
    chip(mount, "review:rework2").click();
    expect(shownSlugs(mount)).toEqual(["state-ratio"]);
    expect(cellOf(mount, "state-ratio").classList.contains("pl-hot")).toBe(true);
    expect(cellOf(mount, "state-under").classList.contains("pl-hot")).toBe(false);
    expect(cellOf(mount, "state-huge-thin").classList.contains("pl-hot")).toBe(false);
  });

  test("hot is what the cell PRINTS, not the raw quotient behind it", async () => {
    // Two failures at once, and the first is the one a reader sees: a raw 1.96
    // prints `2.0×` — the cell's own `toFixed(1)` — while a raw threshold leaves
    // it un-coloured and out of the chip, so the page shows a `2.0×` row and a
    // chip that says there are none. The second is that the threshold itself was
    // unpinned: `>= 2` mutated to `> 2` and the whole suite stayed green, since
    // no fixture sat ON it. `EXACT` is that fixture.
    const OVER = withSplit("state-hot-round", { buildUSD: 100, reviewUSD: 196 });
    const EXACT = withSplit("state-hot-exact", { buildUSD: 100, reviewUSD: 200 });
    const UNDER = withSplit("state-hot-under", { buildUSD: 100, reviewUSD: 194 });
    const rows = [OVER, EXACT, UNDER];
    const mount = await renderPage({ ...payload, plans: rows });
    expect(cellText(mount, "state-hot-round")).toBe("2.0×");
    expect(cellText(mount, "state-hot-exact")).toBe("2.0×");
    expect(cellText(mount, "state-hot-under")).toBe("1.9×");
    // The ink and the chip read one helper, so what prints `2.0×` is coloured
    // AND selected, and `1.9×` is neither.
    expect(rows.map((r) => cellOf(mount, r.slug).classList.contains("pl-hot"))).toEqual([
      true,
      true,
      false,
    ]);
    const facet = planFacetGroups(rows)
      .find((g) => g.key === "review")!
      .facets.find((f) => f.key === "review:rework2")!;
    expect(rows.filter((r) => facet.test(r)).map((r) => r.slug)).toEqual([
      "state-hot-round",
      "state-hot-exact",
    ]);
    expect(chipCount(mount, "review:rework2")).toBe(2);
  });

  test("the opened row takes the ratio apart — and draws the two slices it may not use", async () => {
    const split = withSplit("state-bar", {
      buildUSD: 100,
      reviewUSD: 500,
      fixUSD: 50,
      planReviewUSD: 10,
      scoutUSD: 5,
      untypedUSD: 25,
      mainLoopUSD: 300,
    });
    const mount = await renderPage({ ...payload, plans: [split] });
    rowNode(mount, "state-bar").querySelector<HTMLElement>(".pl-head")!.click();
    const segs = [...mount.querySelectorAll<HTMLElement>(".pl-rw-seg")];
    // Every class with money in it, main loop and unlabelled included: a bar
    // that left them out would agree with the ratio by omission.
    expect(segs.map((s) => s.className.replace("pl-rw-seg pl-rw-", ""))).toEqual([
      "build",
      "review",
      "fix",
      "planrev",
      "scout",
      "untyped",
      "main",
    ]);
    // ...at FULL WIDTH — the widths are the whole spend, not the typed part, so
    // they sum to 100 and the main loop is 300 of the 990.
    const widths = segs.map((s) => Number(/width:([\d.]+)%/.exec(s.getAttribute("style")!)![1]));
    expect(widths.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 2);
    expect(widths[6]!).toBeCloseTo((300 / 990) * 100, 2);
    // DOLLARS IN EVERY TOOLTIP, never the share the width already draws — the
    // page-wide rule, asserted here because this is the one node that HAS a
    // share to leak.
    for (const s of segs) {
      const title = s.getAttribute("title")!;
      expect(title).toContain(" of $990.00");
      expect(title).not.toContain("%");
    }
    expect(segs[0]!.getAttribute("title")).toBe("build — $100.00 of $990.00");
    // The legend names each slice with its money, so the bar is readable
    // without a hover at all.
    const legend = mount.querySelector(".pl-rw-legend")!.textContent!;
    expect(legend).toContain("main loop $300.00");
    expect(legend).toContain("unlabelled $25.00");
    // THE SENTENCE STATES ITS OWN DENOMINATOR, and the ratio in it is the cell's
    // ratio — one formatter, so they cannot round differently.
    const note = mount.querySelector(".pl-rw-note")!.textContent!;
    expect(note).toContain("$550.00 reviewing and fixing per $100.00 building — 5.5×.");
    expect(note).toContain("The main loop ($300.00) is on neither side");
    expect(cellText(mount, "state-bar")).toBe("5.5×");

    // A CLASS WITH NO MONEY IN IT IS NOT A SLICE. The filter is `usd > 0` and a
    // `>= 0` there survives every assertion above — the widths still sum to 100
    // — while drawing a 2px `min-width` sliver for every empty class and listing
    // it in the legend as `$0.00`. Same fixture with scout spent nowhere.
    const zero = withSplit("state-bar-zero", {
      buildUSD: 100,
      reviewUSD: 500,
      fixUSD: 50,
      planReviewUSD: 10,
      scoutUSD: 0,
      untypedUSD: 25,
      mainLoopUSD: 300,
    });
    const zeroMount = await renderPage({ ...payload, plans: [zero] });
    rowNode(zeroMount, "state-bar-zero").querySelector<HTMLElement>(".pl-head")!.click();
    expect(
      [...zeroMount.querySelectorAll<HTMLElement>(".pl-rw-seg")].map((s) =>
        s.className.replace("pl-rw-seg pl-rw-", ""),
      ),
    ).toEqual(["build", "review", "fix", "planrev", "untyped", "main"]);
    const zeroLegend = zeroMount.querySelector(".pl-rw-legend")!.textContent!;
    expect(zeroLegend).not.toContain("scout");
    expect(zeroLegend).not.toContain("$0.00");
  });

  test("the sentence says WHICH kind of no-denominator it is, and `<0.1×` reaches it too", async () => {
    const noteFor = async (r: PlanRollupRow): Promise<string> => {
      const mount = await renderPage({ ...payload, plans: [r] });
      rowNode(mount, r.slug).querySelector<HTMLElement>(".pl-head")!.click();
      return mount.querySelector(".pl-rw-note")!.textContent!;
    };
    // Under the floor: the build spend is stated rather than hidden, because
    // "$5.00 of labelled build spend" is what makes the refusal auditable.
    const thin = await noteFor(THIN);
    expect(thin).toContain(
      "$61.00 went to reviewing and fixing, against $5.00 of labelled build spend — under the $10 floor",
    );
    // Nothing labelled as building at all is a different fact about the plan.
    const noBuild = await noteFor(NO_BUILD);
    expect(noBuild).toContain("No dispatch here was labelled as building");
    // ...and where unlabelled money exists the sentence may not send the building
    // to the main loop, because the slice right above it is the other candidate.
    expect(noBuild).toContain("the main loop, or in a dispatch whose label does not say.");
    const noUntyped = withSplit("state-nobuild-clean", { scoutUSD: 20, reviewUSD: 61 });
    expect(await noteFor(noUntyped)).toContain("the building happened in the main loop.");
    // NEITHER OF THEM MAY SAY "RATIO". Both branches have just declined to state
    // one, and the tail then told the reader the main loop was "on neither side
    // of that ratio" — naming a number the sentence refused to compute. The word
    // is absent from both, tail included; it belongs to the branch that has one.
    expect(thin).not.toContain("ratio");
    expect(noBuild).not.toContain("ratio");
    expect(await noteFor(RATIO)).toContain("on neither side of that ratio");
    // The sentence takes the same sub-tenth and zero forms the cell does.
    expect(await noteFor(TENTH)).toContain("per $130.42 building — <0.1×.");
    expect(await noteFor(CLEAN_RATIO)).toContain("per $50.00 building — 0×.");
  });

  test("no dispatch, no bar — the same gate the cell prints `—` on", async () => {
    // A bar of one main-loop segment is not a breakdown of anything, and drawing
    // one under a cell that declined to state a ratio would be the page arguing
    // with itself.
    const mount = await renderPage({ ...payload, plans: [MAIN_ONLY, row(BACKLOG_SLUG)] });
    for (const slug of ["state-mainloop", BACKLOG_SLUG]) {
      rowNode(mount, slug).querySelector<HTMLElement>(".pl-head")!.click();
      expect(rowNode(mount, slug).querySelector(".pl-rw-bar")).toBeNull();
      expect([...rowNode(mount, slug).querySelectorAll("h3")].map((h) => h.textContent)).not.toContain(
        "Build vs. rework",
      );
    }
  });

  test("the BAR's gate is `dispatchedUSD` and the CELL's is `typedUSD`, on purpose", async () => {
    // The one row where the two gates disagree, and the disagreement is the
    // design: an unlabelled dispatch is money the bar must show at full width
    // (it is a fifth of some rows' spend) and a claim the cell may not make. So
    // the cell says `—` and the bar under it is drawn — with `unlabelled` and
    // `main loop` as its only slices, which is exactly what there is to say.
    const mount = await renderPage({ ...payload, plans: [UNTYPED_ONLY] });
    expect(cellText(mount, "state-untyped-only")).toBe("—");
    rowNode(mount, "state-untyped-only").querySelector<HTMLElement>(".pl-head")!.click();
    const bar = rowNode(mount, "state-untyped-only").querySelector(".pl-rw-bar");
    expect(bar).not.toBeNull();
    expect([...bar!.querySelectorAll<HTMLElement>(".pl-rw-seg")].map((s) =>
      s.className.replace("pl-rw-seg pl-rw-", ""),
    )).toEqual(["untyped"]);
  });

  test("the cell carries its definition, and the sheet gives every segment a colour", async () => {
    const mount = await renderPage({ ...payload, plans: [RATIO] });
    const g = planGlossary(payload);
    expect(cellOf(mount, "state-ratio").getAttribute("title")).toBe(g.rework);
    expect(g.rework).toContain("45 times");
    expect(g.rework).toContain("$10");
    // The sheet has no compiler: a segment class with no rule is an invisible
    // slice of a bar whose widths still add up, which is the failure mode this
    // whole file's style guards exist for.
    for (const key of ["build", "review", "fix", "planrev", "scout", "untyped", "main"]) {
      expect(new RegExp(`\\.pl-rw-${key} \\{[^}]*background(-color)?:`).test(stylesheet)).toBe(true);
    }
    expect(/\.pl-rw-bar \{[^}]*overflow: hidden/.test(stylesheet)).toBe(true);
    // THE UNLABELLED SLICE MUST BE SEEN, and the prototype's ink for it was a
    // token this sheet does not define (`--border2`), which renders as --border:
    // 1.21:1 against the bar's own --panel2, i.e. empty track where $87.66 of
    // one corpus row's spend is. It carries the main loop's ink at a lower
    // opacity plus the sheet's own hatch instead — the class nobody may fold
    // into the ratio is the one that must not disappear.
    const untyped = /\.pl-rw-untyped \{([^}]*)\}/.exec(stylesheet)![1]!;
    expect(untyped).not.toContain("--border");
    expect(untyped).toContain("var(--muted)");
    expect(untyped).toContain("repeating-linear-gradient");
    // AND THE HATCH IS THEME-AWARE, because one hatch is not. White stripes lift
    // a dark slice off a dark track and DIM a dark slice on a light one —
    // measured over CDP, the light theme's unlabelled slice went 1.558 flat to
    // 1.275 striped, below the flat ink it was supposed to make visible. The
    // light block redraws the same texture in black.
    const lightBlocks = stylesheet
      .split("@media (prefers-color-scheme: light) {")
      .slice(1)
      .map((b) => b.slice(0, b.indexOf("\n  }")));
    expect(lightBlocks.length).toBeGreaterThan(0);
    expect(
      lightBlocks.some((b) => /\.pl-rw-untyped \{[^}]*rgba\(0, 0, 0/.test(b)),
    ).toBe(true);
    // The merges table's own call-out has a rule too — colour AND weight, since
    // colour alone at 11px in a dense table is a hint rather than a mark.
    expect(/\.pl-hot-n \{[^}]*color: var\(--warn\)[^}]*font-weight: 600/.test(stylesheet)).toBe(true);
  });

  test("the opened row says WHICH merge came back", async () => {
    // The row header ranks the plan on its worst merge; the table is in merge
    // order, so without a mark the answer is found by reading every row of it.
    const mount = await renderPage();
    rowNode(mount, LABELLED_SLUG).querySelector<HTMLElement>(".pl-head")!.click();
    // The MERGES table, found by its own `rnd` column rather than by position:
    // an opened row holds the legs table too, and the column count moves with
    // whether any merge carries a subject.
    const table = [...rowNode(mount, LABELLED_SLUG).querySelectorAll("table.pl-table")].find((t) =>
      [...t.querySelectorAll("th")].some((th) => th.textContent === "rnd"),
    )!;
    const at = [...table.querySelectorAll("th")].findIndex((th) => th.textContent === "rnd");
    const rounds = [...table.querySelectorAll("tbody tr")].map(
      (tr) => [...tr.querySelectorAll("td")][at]!,
    );
    expect(row(LABELLED_SLUG).prs.map((pr) => pr.rounds)).toEqual([2, 0]);
    expect(rounds.map((td) => td.classList.contains("pl-hot-n"))).toEqual([true, false]);
    // The same step the axis takes above it — two rounds, not three — so the
    // tick and the table point at the same merge.
    expect(planTimeline(row(LABELLED_SLUG)).ticks.map((t) => t.rounds >= 2)).toEqual([true, false]);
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

describe("a findings count with verdict-missing reviews in it says so (ruling E3)", () => {
  // Every verdict on the plan's first merge had no closing line: findings 0,
  // which this page draws as `—` — the same glyph as a clean PR.
  const missingPayload = (): PlansPayload => {
    const body = structuredClone(payload) as PlansPayload;
    const r = body.plans.find((p) => p.slug === SLATED_SLUG)!;
    const pr = r.prs[0]!;
    pr.findings = 0;
    pr.verdictMissing = 6;
    r.findings = r.prs.reduce((a, p) => a + p.findings, 0);
    r.verdictMissing = 6;
    return body;
  };

  test("the row's findings cell, the merges table, the tick and the tile all name them", async () => {
    const mount = await renderPage(missingPayload());
    const node = rowNode(mount, SLATED_SLUG);
    const cell = [...node.querySelectorAll(".pl-m")].find(
      (m) => m.querySelector(".pl-m-l")?.textContent === "findings",
    )!;
    expect(cell.textContent).toContain("6 verdict-missing");
    expect(cell.querySelector("[aria-label]")?.getAttribute("aria-label")).toContain("6 verdict-missing");
    const ticks = [...node.querySelectorAll<HTMLElement>("[title]")].map((t) => t.title);
    expect(ticks.some((t) => t.includes("0 findings · 6 verdict-missing"))).toBe(true);
    node.querySelector<HTMLElement>(".pl-head")!.click();
    const cells = [...node.querySelectorAll(".pl-table tbody td")].map((td) => td.textContent);
    expect(cells).toContain("— · 6 verdict-missing");
    const tile = [...mount.querySelectorAll(".pl-tile")].find(
      (t) => t.querySelector(".pl-tile-l")?.textContent === "findings",
    )!;
    expect(tile.textContent).toContain("6 verdict-missing");
    // Said as a pair, not one glued number: a label in words, every glyph
    // under it hidden, and a separator for copied text.
    const v = tile.querySelector<HTMLElement>(".pl-tile-v")!;
    const n = v.textContent!.match(/^(\d+) · 6 verdict-missing$/)?.[1];
    expect(n).toBeDefined();
    expect(v.getAttribute("role")).toBe("img");
    expect(v.getAttribute("aria-label")).toBe(`${n} findings, 6 verdict-missing`);
    expect([...v.childNodes].every((c) => (c as Element).getAttribute?.("aria-hidden") === "true")).toBe(true);
  });

  test("a row with every verdict counted keeps the bare count", async () => {
    const mount = await renderPage();
    expect(mount.textContent).not.toContain("verdict-missing");
  });
});
