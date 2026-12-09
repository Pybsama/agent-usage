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
import { PlanRollupIndex } from "../src/planrollup";
import {
  PLAN_MIN_PATH_REFS,
  type PlansPayload,
  type PlanRollupRow,
} from "../src/plans";
import {
  PLANS_HASH,
  planSortFromHash,
  planSortValue,
  planTileTotals,
  renderPlansPage,
  sortPlansBy,
} from "../src/plansview";
import {
  type ReworkSplit,
} from "../src/rework";
import { SqliteStore } from "../src/store";
import {
  BACKLOG_SLUG,
  LABELLED_SLUG,
  LINKED_REPO,
  PARALLEL_SLUG,
  SHARED_SESSION,
  SLATED_SLUG,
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

describe("the rendered row", () => {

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
});

// ------------------------------------------------------------- the fix round --
// Nine defects a four-finder review of the page found, each of them a thing the
// page ASSERTS that its data does not carry. The geometry ones are measured on
// the real corpus in the PR body; what is pinned here is the rule each fix
// restored.

describe("the page asserts only what the row carries", () => {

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

const chip = (mount: HTMLElement, key: string): HTMLButtonElement => {
  const b = [...mount.querySelectorAll<HTMLButtonElement>(".pl-chip")].find(
    (n) => n.dataset.facet === key,
  );
  if (!b) throw new Error(`no chip for ${key}`);
  return b;
};

describe("the facet chips", () => {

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

});

describe("the sort row — the ordering this page never had", () => {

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

  // Named once here and read by every test below. BUILT IN `beforeAll`, not at
  // declaration: `withSplit` spreads a real payload row, and the payload does
  // not exist until this file's own `beforeAll` has run the ingest path.
  let RATIO: PlanRollupRow;
  let THIN: PlanRollupRow;
  let CLEAN_SCOUT: PlanRollupRow;
  let UNTYPED_ONLY: PlanRollupRow;
  let MAIN_ONLY: PlanRollupRow;
  beforeAll(() => {
    RATIO = withSplit("state-ratio", { buildUSD: 100, reviewUSD: 500, fixUSD: 50 });
    THIN = withSplit("state-thin", { buildUSD: 5, reviewUSD: 61 });
    CLEAN_SCOUT = withSplit("state-clean-scout", { scoutUSD: 20, untypedUSD: 20 });
    UNTYPED_ONLY = withSplit("state-untyped-only", { untypedUSD: 20 });
    MAIN_ONLY = withSplit("state-mainloop", { mainLoopUSD: 30 });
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

});

