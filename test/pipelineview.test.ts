// The PIPELINE page's DOM: the two display rules that are contract rather than
// polish, and the filter round trip.
//
//   * PERCENTAGES ARE GATED, COUNTS ARE NOT. A percentage is a claim about a
//     denominator, and three conditions have to hold before one is printed: the
//     payload's `precisionBarMet` flag, the tile's own gate kind being in
//     `PRECISION_BEARING_GATE_KINDS` (a STRICT subset — the property asserted
//     here, because while it was an alias for the whole list the check could
//     never fire), and the window not reaching back past the day that tile's
//     rule was standardized. Both halves of the flag are still tested with it
//     flipped true, because it is a payload field and a client must render
//     either value correctly. The alarm tile is a count under all of them —
//     gating an alarm behind a measurement of its own precision is how an alarm
//     gets turned off.
//   * THE FILTERS NARROW THE TABLE AND NOTHING ELSE. They used to narrow the
//     campaign cards too; the cards are on `#/plans` now (one under the plan row
//     whose leg is that campaign's session), and what is left here is a POINTER
//     line — pinned, because the header's plans pill is hidden at <=560px and
//     that line is a phone reader's only route to a card from this page. The
//     card's own display rules moved with it, to `test/campaigncard.test.ts`.
//   * NO EFFORT, ANYWHERE. Per-dispatch effort is never persisted, so no tile
//     may depend on it. Asserted against the rendered text, which is the only
//     place a stray column would actually show up.
//
// HAPPY-DOM IS REGISTERED HERE, in this file, and unregistered in `afterAll` —
// the same contract `webclient.test.ts` and `searchpalette.test.ts` document:
// registration replaces `globalThis.fetch`, and the server tests in this suite
// drive real Bun servers over the real one. This file replaces it a second time
// with a stub, and puts happy-dom's own back in `afterEach`.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

import {
  anyFilterSet,
  coverageBig,
  filterMerges,
  renderPipelinePage,
  repoOptions,
  type PipelineCampaign,
  type PipelinePayload,
} from "../src/pipelineview";
import {
  ASSOCIABLE_GATE_KINDS,
  PIPELINE_PRECISION_BAR_MET,
  PRECISION_BEARING_GATE_KINDS,
  type AssociableGateKind,
  type PipelineMerge,
} from "../src/pipeline-ledger";
import { campaignCard } from "./campaign-fixture";

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost:8787/" });
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

let domFetch: typeof globalThis.fetch;
beforeEach(() => {
  domFetch = globalThis.fetch;
  localStorage.clear();
  location.hash = "";
});
afterEach(() => {
  globalThis.fetch = domFetch;
  // The mounts are appended to a document that lives for the whole file, and a
  // page left attached keeps answering `document.activeElement` and
  // `querySelector` for the next test. `renderPipelinePage` now restores focus
  // across a repaint, which is exactly the kind of global state a stale mount
  // makes ambiguous.
  document.body.replaceChildren();
});

const T = "2026-08-06T12:00:00.000Z";

function merge(over: Partial<PipelineMerge> = {}): PipelineMerge {
  return {
    repo: "/Users/rune/source/private/muninn",
    repoKeyUnresolved: false,
    prNumber: 400,
    sessionId: "sess-aaaaaaaa-1",
    sessionTitle: "a campaign",
    host: "mini",
    provider: "claude",
    project: "/Users/rune/source/private/muninn",
    timestamp: T,
    via: "merge-cmd",
    state: "merged",
    confirm: null,
    mode: "campaign",
    campaignIndex: 2,
    gates: {
      "gate-review-floor": {
        kind: "gate-review-floor",
        quote: "review floor: reviewed by code-reviewer, incl. empirical",
        deltaSec: -30,
        channel: "prose",
        campaignIndex: null,
      },
    },
    floorStatedBy: "floor",
    gated: true,
    gatedBy: "gate",
    gateChannel: "prose",
    ciPaused: true,
    review: {
      verdicts: 1,
      launchedNoVerdict: 0,
      findings: 3,
      verdictMissing: 0,
      placedBy: {},
      empirical: true,
      typed: false,
      typedDeltaSec: null,
      modelRun: false,
      modelRunDeltaSec: null,
    },
    reviewed: true,
    unreviewed: false,
    silentUnreviewed: false,
    rebuildCheckMissing: false,
    rebuildUnmatched: false,
    indexInSession: 1,
    ...over,
  };
}

/**
 * The card, from the shared factory — pinned to THIS file's `T` so a card and
 * the merges beside it stay in one window. The page draws no cards any more;
 * what still reads `campaigns[]` is the pointer's count.
 */
function campaign(over: Partial<PipelineCampaign> = {}): PipelineCampaign {
  return campaignCard({ startedAt: T, endedAt: T, ...over });
}

function payload(over: Partial<PipelinePayload> = {}): PipelinePayload {
  return {
    generatedAt: T,
    since: "2026-07-30T00:00:00.000Z",
    windowSec: 1200,
    afterPenalty: 2,
    confirmCaveat: "Confirmations are read from the local checkout without a git fetch.",
    preStandardization: false,
    // The instant, as the payload carries it since #118 — and the date beside it,
    // which is what prose must print.
    rulesStandardized: "2026-07-29T22:00:00.000Z",
    rulesStandardizedDate: "2026-07-30",
    campaignPhraseStandardizedDate: "2026-08-07",
    campaignPhraseStandardized: "2026-08-06T22:00:00.000Z",
    markersVersionCaveat: null,
    precisionBarMet: false,
    compliance: {
      merges: 4,
      landed: 4,
      merged: 4,
      mergeUnconfirmed: 0,
      mergeQueued: 0,
      composedUnconfirmed: 0,
      reviewFloorStated: 3,
      reviewFloorSkipped: 0,
      splitCheckStated: 1,
      reviewed: 3,
      unreviewed: 1,
      silentUnreviewed: 1,
      sessionsPast2ndPR: 2,
      sessionsWithSplitCheck: 1,
      campaignLanded: 4,
      campaignGateStated: 3,
      gatedMerges: 3,
      gatedByCommand: 1,
      gatedByProse: 2,
      verifyStatements: 4,
      verifyRounds: 2,
      verifySkips: 1,
      verifyWithDefectSlot: 1,
      verifyDefectRounds: 0,
      verifyInertFolded: 0,
      verifyWithInjectedSlot: 0,
      verifyInjectedRounds: 0,
      classChecks: 0,
      rebuildChecks: 0,
      verifyScoped: 0,
      verifyWithItems: 0,
      verifyUnstated: 0,
      rebuildCheckMissing: 0,
      verifyUnmatched: 0,
      rebuildUnmatched: 0,
      verifyItemRounds: 0,
      verifyItemsSum: 0,
      verifyPageCorrectionRounds: 0,
      verifyPageCorrectionItems: 0,
      verifyPageCorrectionInjected: 0,
      verifyInjectedSum: 0,
      verifyByBatch: [],
      verifyByItems: [],
      recheckStatements: 0,
      rechecks: 0,
      recheckUnstated: 0,
    },
    campaigns: [campaign()],
    merges: [
      merge(),
      merge({
        prNumber: 401,
        host: "macpro",
        repo: "/Users/rune/source/private/mimir",
        mode: "ad-hoc",
        campaignIndex: null,
        sessionId: "sess-bbbbbbbb-2",
        sessionTitle: "an ad-hoc session",
        gates: {},
        floorStatedBy: null,
        reviewed: false,
        unreviewed: true,
        silentUnreviewed: true,
        review: {
          verdicts: 0,
          launchedNoVerdict: 1,
          findings: 0,
          verdictMissing: 0,
          placedBy: {},
          empirical: false,
          typed: false,
          typedDeltaSec: null,
          modelRun: false,
          modelRunDeltaSec: null,
        },
      }),
    ],
    ...over,
  };
}

/** Serve one payload to the page and answer nothing else. */
function stubFetch(p: PipelinePayload): { urls: string[] } {
  const urls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    urls.push(String(url));
    return new Response(JSON.stringify(p), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof globalThis.fetch;
  return { urls };
}

async function mountPage(p: PipelinePayload): Promise<{ mount: HTMLElement; urls: string[] }> {
  const mount = document.createElement("div");
  document.body.append(mount);
  const { urls } = stubFetch(p);
  await renderPipelinePage(mount);
  return { mount, urls };
}

describe("the merge filters", () => {
  const rows = [
    merge({ host: "mini", repo: "/a", mode: "campaign" }),
    merge({ host: "macpro", repo: "/a", mode: "ad-hoc" }),
    merge({ host: "macpro", repo: "/b", mode: "campaign" }),
  ];

  test("an unset filter means ALL, not a repo literally named empty", () => {
    expect(filterMerges(rows, { host: "", repo: "", mode: "" })).toHaveLength(3);
    expect(anyFilterSet({ host: "", repo: "", mode: "" })).toBe(false);
  });

  test("the three narrow independently and compose", () => {
    expect(filterMerges(rows, { host: "macpro", repo: "", mode: "" })).toHaveLength(2);
    expect(filterMerges(rows, { host: "", repo: "/a", mode: "" })).toHaveLength(2);
    expect(filterMerges(rows, { host: "", repo: "", mode: "campaign" })).toHaveLength(2);
    expect(filterMerges(rows, { host: "macpro", repo: "/a", mode: "campaign" })).toHaveLength(0);
    expect(anyFilterSet({ host: "", repo: "", mode: "ad-hoc" })).toBe(true);
  });
});

describe("the precision gate on coverage tiles", () => {
  test("a count until the bar is met, a percentage after", () => {
    expect(coverageBig(3, 4, false, "gate-split-check")).toBe("3/4");
    expect(coverageBig(3, 4, true, "gate-split-check")).toBe("75%");
  });

  test("an empty population is n/a, never 0%", () => {
    // "0% of no campaign merges" is a claim about nothing, and it reads as a
    // total compliance failure.
    expect(coverageBig(0, 0, false, "gate-campaign")).toBe("n/a");
    expect(coverageBig(0, 0, true, "gate-campaign")).toBe("n/a");
  });

  test("a percentage is FLOORED, so 100% means 100%", () => {
    // Math.round printed "100%" at 199/200 — a coverage tile claiming a
    // population is clean while one member of it is not is the single error
    // this whole gate exists to prevent. Flooring can only understate.
    expect(coverageBig(199, 200, true, "gate-split-check")).toBe("99%");
    expect(coverageBig(200, 200, true, "gate-split-check")).toBe("100%");
    expect(coverageBig(1, 300, true, "gate-split-check")).toBe("0%");
  });

  test("the bar is only borrowable by a kind the precision run measured", () => {
    // The flag says A precision run cleared the bar; the run was taken over
    // PRECISION_BEARING_GATE_KINDS and over nothing else.
    for (const kind of PRECISION_BEARING_GATE_KINDS) {
      expect(coverageBig(3, 4, true, kind)).toBe("75%");
    }
    // ...and the excluded kinds are REAL members of AssociableGateKind, passed
    // without a cast. The test used to reach for `"ci-paused" as
    // AssociableGateKind` — a lie that made this pass while the constant it was
    // guarding was an alias for the whole list and the guard could never fire.
    const excluded: AssociableGateKind[] = ["gate-campaign", "gate-closing"];
    for (const kind of excluded) {
      expect(PRECISION_BEARING_GATE_KINDS as readonly AssociableGateKind[]).not.toContain(kind);
      expect(coverageBig(3, 4, true, kind)).toBe("3/4");
    }
  });

  test("the precision list is a STRICT subset of the associable kinds", () => {
    // The property the guard needs and did not have: if the two lists are equal,
    // every tile passes the membership check and the second condition is dead
    // code. `gate-campaign` and `gate-closing` are out because the corpus holds
    // no real events of either — nothing was measured, so nothing may be shown
    // as a percentage.
    expect(PRECISION_BEARING_GATE_KINDS.length).toBeLessThan(ASSOCIABLE_GATE_KINDS.length);
    for (const kind of PRECISION_BEARING_GATE_KINDS) {
      expect(ASSOCIABLE_GATE_KINDS as readonly string[]).toContain(kind);
    }
    // The FLAG's value, pinned. The route echoes the constant, so a test that
    // compares payload-to-constant passes whatever it is set to; this is the
    // one place that says which way it is meant to be flipped today.
    expect(PIPELINE_PRECISION_BAR_MET).toBe(true);
  });

  test("the campaign-gate tile is a COUNT, at every window, until it is measured", async () => {
    // Not a boundary effect: even with the bar met and the whole window on the
    // near side of the campaign-phrase boundary, the tile counts — its kind is
    // not in the measured population. A "0%" here would be a confident claim
    // about merges that had no phrase to state.
    const { mount } = await mountPage(
      payload({ precisionBarMet: true, since: "2026-08-07T00:00:00.000Z" }),
    );
    const text = mount.textContent ?? "";
    expect(text).toContain("3/4");
    expect(text).not.toContain("75%");
    // The split check IS measured, and this window is past both boundaries.
    expect(text).toContain("50%");
    // The alarm stays a count under either flag.
    expect(text).toContain("no verdict AND no floor stated");
    expect(text).not.toContain("gate-event precision has not");
  });

  test("a window reaching past a rule's own start date keeps THAT tile a count", async () => {
    // 85 of the real 14-day window's 96 landed campaign merges predate the
    // compressed phrase, so their missing gate line is NO DATA, not a violation.
    // The split check has the same shape against the EARLIER boundary, and had
    // no guard at all: on the default window it was printing a percentage over
    // sessions that ran before the phrase was mandated.
    const { mount } = await mountPage(
      payload({ precisionBarMet: true, since: "2026-07-20T00:00:00.000Z" }),
    );
    const text = mount.textContent ?? "";
    expect(text).toContain("3/4");
    expect(text).toContain("no data before 2026-08-07");
    expect(text).toContain("1/2");
    expect(text).toContain("no data before 2026-07-30");
    expect(text).not.toContain("%");
  });

  test("...and BETWEEN the two boundaries only the later tile degrades", async () => {
    // The two dates are a WEEK apart and each tile reads its own. Every other
    // case here sits before both or after both, so the pair could be swapped —
    // split check reading the campaign line's boundary and vice versa — with the
    // whole suite green. A window opened between them is the only input that
    // tells the two booleans apart.
    const { mount } = await mountPage(
      payload({ precisionBarMet: true, since: "2026-08-01T00:00:00.000Z" }),
    );
    const text = mount.textContent ?? "";
    // The split check's phrase was standardized before this window opened, so it
    // divides...
    expect(text).toContain("50%");
    expect(text).not.toContain("no data before 2026-07-30");
    // ...while the compressed campaign line's was not, so that one is a count
    // and says why.
    expect(text).toContain("3/4");
    expect(text).toContain("no data before 2026-08-07");
  });
});

describe("the payload facts the ledger learned after this page", () => {
  test("a mixed-marker-version window says so, in the server's own words", async () => {
    // The ONLY test that pins `markersVersionCaveat` reaching the page at all,
    // and it is unrelated to the campaign cards — it was deleted with the card
    // block it happened to sit beside, and is restored here. Both directions,
    // because a renderer that prints the caveat unconditionally is the other
    // way to be wrong.
    const caveat = "Some rows below were extracted by an OLDER marker version (pipeline_event at v4";
    const { mount } = await mountPage(payload({ markersVersionCaveat: caveat }));
    expect(mount.textContent ?? "").toContain(caveat);
    expect(mount.querySelector(".warn")?.textContent).toContain(caveat);
    // ...and a current window carries no such line at all.
    const clean = await mountPage(payload({ markersVersionCaveat: null }));
    expect(clean.mount.textContent ?? "").not.toContain("OLDER marker version");
    expect(clean.mount.querySelector(".warn")).toBeNull();
  });
});

describe("the page", () => {
  test("renders tiles, the merges table and the pointer to where the cards live", async () => {
    const { mount, urls } = await mountPage(payload());
    expect(urls).toEqual(["/api/pipeline?days=14"]);
    const text = mount.textContent ?? "";
    expect(text).toContain("Shipping pipeline");
    // Two merge rows, newest first, with the evidence columns present.
    expect(mount.querySelectorAll("tbody tr")).toHaveLength(2);
    expect(text).toContain("#400");
    expect(text).toContain("#401");
    // The gate cell carries the signed distance AND the quote it came from.
    const floorCell = [...mount.querySelectorAll("td")].find((td) =>
      (td.textContent ?? "").includes("(-30s)"),
    );
    expect(floorCell).toBeDefined();
    expect(floorCell!.getAttribute("title")).toContain("review floor:");
    // NO CARD ON THIS PAGE ANY MORE — they are on `#/plans`, one under the plan
    // row whose leg is the campaign's session. What is left is a POINTER, and
    // it is pinned because the header's plans pill is hidden at <=560px: with
    // this line gone a phone reader has no way from here to a card at all.
    expect(mount.querySelectorAll(".pipe-camp")).toHaveLength(0);
    expect(text).not.toContain("Dispatches by agent type");
    const link = mount.querySelector<HTMLAnchorElement>(".pipe-camp-link")!;
    expect(link).not.toBeNull();
    expect(link.getAttribute("href")).toBe("#/plans");
    expect(link.textContent).toContain("Plans page");
    // WHERE, not just which page: 82 of the corpus's 94 cards sit inside a
    // collapsed plan-row disclosure, so a reader who follows this link and sees
    // only the Unplanned section would conclude the rest were lost.
    expect(link.textContent).toContain("under the plan row that ran them");
    expect(link.textContent).toContain("Unplanned campaigns");
    // ...and the count the section's heading used to print rides with it, so
    // the line still answers "were there any campaigns in this window?". RAN,
    // not merged: `ledger.campaigns` counts a session whose merges are all
    // `merge-unconfirmed` too, and "merged" claimed something the count does
    // not check.
    expect(text).toContain("1 campaign session ran in this window");
  });

  test("the gated tile is a COUNT beside the per-merge counters, never a percentage", async () => {
    // R7-4's tile. It is a count whatever `precisionBarMet` says, because two of
    // the three shapes behind `gated` rest on `gate-campaign`/`gate-closing` —
    // the two associable kinds with no measured precision population, see
    // `PRECISION_BEARING_GATE_KINDS`. The per-merge counters stay on the page
    // beside it: they are the series rounds 5..7 are compared on, and a metric
    // that changes definition and name in one round cannot be compared to its
    // own history.
    for (const precisionBarMet of [false, true]) {
      // A window that starts AFTER both standardization boundaries, so the two
      // measurable-window conditions are true and the only thing keeping this
      // tile a count is the tile itself.
      const { mount } = await mountPage(
        payload({ precisionBarMet, since: "2026-08-20T00:00:00.000Z" }),
      );
      const cards = [...mount.querySelectorAll(".card")];
      const byLabel = (label: string) =>
        cards.find((c) => c.querySelector(".label")?.textContent === label);
      const gated = byLabel("Gated merges")!;
      expect(gated).toBeDefined();
      expect(gated.querySelector(".big")!.textContent).toBe("3/4");
      expect(gated.querySelector(".small")!.textContent).toContain("closing gate");
      // The historical counters, unmoved and still on the page.
      expect(byLabel("Campaign gate line")).toBeDefined();
      expect(byLabel("Split check by the 2nd PR")).toBeDefined();
      expect(byLabel("Silently unreviewed")).toBeDefined();
      document.body.replaceChildren();
    }
  });

  test("...and reads n/a over an empty window, never 0/0", () => {
    // The gated tile's count comes from `coverageCount`, shared with the CLI
    // report's row for the same measure — and its empty-population branch had no
    // test on either surface: widening `of > 0` to `of >= 0` printed "0/0" here
    // and the whole suite stayed green. `0/0` is not a small number, it is a
    // division nobody may make.
    const empty = { ...payload().compliance };
    for (const k of Object.keys(empty) as (keyof typeof empty)[])
      (empty as Record<string, unknown>)[k] = Array.isArray(empty[k]) ? [] : 0;
    return mountPage(payload({ compliance: empty, merges: [], campaigns: [] })).then(
      ({ mount }) => {
        const byLabel = (label: string) =>
          [...mount.querySelectorAll(".card")].find(
            (c) => c.querySelector(".label")?.textContent === label,
          );
        expect(byLabel("Gated merges")!.querySelector(".big")!.textContent).toBe("n/a");
        // The campaign tile's own empty branch, which `coverageBig` owns — asserted
        // beside it so a reader can see the two helpers agree on the empty case.
        expect(byLabel("Campaign gate line")!.querySelector(".big")!.textContent).toBe("n/a");
        document.body.replaceChildren();
      },
    );
  });

  test("the note under the tiles states BOTH association passes", async () => {
    // It promised "±1200s of the merge" and nothing else while the ledger had
    // gained a PR-scoped rescue that reaches past it — a sentence that was
    // wrong on screen and caught only by loading the page. The markdown report's
    // twin sentence got a test in the same round and this one did not, which is
    // how it would go stale again.
    const { mount } = await mountPage(payload());
    const note = mount.querySelector(".pipe-note")!.textContent ?? "";
    expect(note).toContain("gates associated within ±1200s of the merge");
    expect(note).toContain("after the merge counts 2× its distance");
    expect(note).toContain("a gate naming one PR rescues that merge if nothing did");
  });

  test("no campaign in the window still prints the line, plural and all", async () => {
    // The zero case is the one a reader needs the sentence for: an empty
    // Campaigns section with only a link reads as a page that failed to load
    // something. The plural is asserted because it is hand-written.
    const { mount } = await mountPage(payload({ campaigns: [] }));
    expect(mount.textContent).toContain("0 campaign sessions ran in this window.");
    expect(mount.querySelector(".pipe-camp-link")).not.toBeNull();
  });

  test("the pointer counts the window's campaigns and is never narrowed by a filter", async () => {
    // The count is the PAYLOAD's, not the filtered rows': the cards it points
    // at are whole-session objects on a page with its own (wider) window, so a
    // number that shrank with this page's host filter would be a promise about
    // the other page that this page cannot keep.
    const { mount } = await mountPage(
      payload({ campaigns: [campaign(), campaign({ sessionId: "sess-dddddddd-4" })] }),
    );
    expect(mount.textContent).toContain("2 campaign sessions ran in this window");
    const host = [...mount.querySelectorAll("select")].find((s) =>
      (s.textContent ?? "").includes("All hosts"),
    )!;
    host.value = "macpro";
    host.dispatchEvent(new Event("change"));
    expect(mount.textContent).toContain("2 campaign sessions ran in this window");
    expect(mount.querySelector(".pipe-camp-link")).not.toBeNull();
  });

  test("coverage tiles are counts while the precision bar is unmet", async () => {
    const { mount } = await mountPage(payload());
    const bigs = [...mount.querySelectorAll(".card .big")].map((n) => n.textContent);
    expect(bigs).toContain("3/4"); // campaign gate line
    expect(bigs).toContain("1/2"); // split check by the 2nd PR
    expect(bigs.some((b) => (b ?? "").includes("%"))).toBe(false);
    expect(mount.textContent).toContain("show counts, not percentages");
  });

  test("...and a percentage once it is met — the same number, one flag apart", async () => {
    // `since` is on the near side of both boundaries. Only the split check can
    // read as a percentage today: the campaign tile's kind has no measured
    // population (see the count test above).
    const { mount } = await mountPage(
      payload({ precisionBarMet: true, since: "2026-08-07T00:00:00.000Z" }),
    );
    const bigs = [...mount.querySelectorAll(".card .big")].map((n) => n.textContent);
    expect(bigs).toContain("50%");
    expect(bigs).toContain("3/4");
    // The alarm is NOT one of them: it is a count under either flag.
    expect(mount.querySelector(".pipe-alarm-card .big")?.textContent).toBe("1");
  });

  test("the silent-unreviewed alarm marks its tile and its row", async () => {
    const { mount } = await mountPage(payload());
    expect(mount.querySelector(".pipe-alarm-card")).not.toBeNull();
    expect(mount.querySelectorAll("tr.pipe-alarm-row")).toHaveLength(1);
    // Zero is not an alarm.
    const quiet = payload();
    quiet.compliance.silentUnreviewed = 0;
    quiet.merges = [merge()];
    const clean = await mountPage(quiet);
    expect(clean.mount.querySelector(".pipe-alarm-card")).toBeNull();
    expect(clean.mount.querySelectorAll("tr.pipe-alarm-row")).toHaveLength(0);
  });

  test("a filter narrows the table, and can be cleared", async () => {
    const { mount, urls } = await mountPage(payload());
    const host = [...mount.querySelectorAll("select")].find((s) =>
      (s.textContent ?? "").includes("All hosts"),
    )!;
    host.value = "macpro";
    host.dispatchEvent(new Event("change"));
    // Only the ad-hoc macpro merge is left. THE TABLE is what the filters narrow
    // now — the cards they also used to narrow are on `#/plans`.
    expect(mount.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(mount.textContent).toContain("#401");
    // A filter change is CLIENT-SIDE: the route is asked once per window, not
    // once per keystroke on a control.
    expect(urls).toHaveLength(1);

    // ...and an empty result says the filters are why, with a way out.
    const repo = [...mount.querySelectorAll("select")].find((s) =>
      (s.textContent ?? "").includes("All repos"),
    )!;
    repo.value = "/Users/rune/source/private/muninn";
    repo.dispatchEvent(new Event("change"));
    expect(mount.querySelectorAll("tbody tr")).toHaveLength(0);
    expect(mount.textContent).toContain("No merges match the active filters");
    const clear = [...mount.querySelectorAll("button")].find(
      (b) => b.textContent === "Clear filters",
    )!;
    clear.click();
    expect(mount.querySelectorAll("tbody tr")).toHaveLength(2);
  });

  test("`mode` still narrows the table, and only the table", async () => {
    // It used to hide the campaign CARDS too ("ad-hoc only means ad-hoc only"),
    // which mattered because `mode` is a per-MERGE fact and session membership
    // alone kept a campaign session's card under an ad-hoc filter. With the
    // cards on `#/plans` the filter is a row filter and nothing else, and the
    // pointer beside it is deliberately unmoved — see the test above.
    const { mount } = await mountPage(
      payload({
        merges: [merge(), merge({ prNumber: 402, mode: "ad-hoc", campaignIndex: null })],
      }),
    );
    const mode = [...mount.querySelectorAll("select")].find((s) =>
      (s.textContent ?? "").includes("Campaign + ad-hoc"),
    )!;
    mode.value = "ad-hoc";
    mode.dispatchEvent(new Event("change"));
    expect(mount.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(mount.querySelectorAll(".pipe-camp")).toHaveLength(0);
    mode.value = "campaign";
    mode.dispatchEvent(new Event("change"));
    expect(mount.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(mount.querySelectorAll(".pipe-camp")).toHaveLength(0);
  });

  test("the select the reader is using keeps its focus across the repaint", async () => {
    // A filter change rebuilds the whole page, controls included. Without this
    // the focus fell to <body> on every change, so a keyboard reader could not
    // arrow through the options of the select they had just opened.
    const { mount } = await mountPage(payload());
    const host = [...mount.querySelectorAll("select")].find((s) =>
      (s.textContent ?? "").includes("All hosts"),
    )!;
    host.focus();
    host.value = "macpro";
    host.dispatchEvent(new Event("change"));
    const after = document.activeElement as HTMLElement | null;
    expect(after?.id).toBe("pipe-filter-host");
    // The same element is gone (replaceChildren); it is the id that carries.
    expect(after).not.toBe(host);
    expect((after as HTMLSelectElement).value).toBe("macpro");
  });

  test("repo options are disambiguated when two checkouts share a basename", async () => {
    // Two "muninn"s in one list is two identical options that filter to
    // different rows.
    expect(
      repoOptions([
        "/Users/rune/source/work/muninn",
        "/Users/rune/source/private/muninn",
        "/Users/rune/source/private/huginn",
      ]),
    ).toEqual([
      { value: "/Users/rune/source/private/huginn", label: "huginn" },
      { value: "/Users/rune/source/private/muninn", label: "private/muninn" },
      { value: "/Users/rune/source/work/muninn", label: "work/muninn" },
    ]);
  });

  test("a window change refetches, because the route does the windowing", async () => {
    const { mount, urls } = await mountPage(payload());
    const seg = mount.querySelector(".seg")!;
    const b30 = [...seg.querySelectorAll("button")].find((b) => b.textContent === "30d")!;
    b30.click();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(urls).toEqual(["/api/pipeline?days=14", "/api/pipeline?days=30"]);
    // ...and it is remembered for the next visit.
    expect(localStorage.getItem("pipelineDays")).toBe("30");
  });

  test("a filter the new window has never heard of is dropped, not left invisible", async () => {
    // Found by driving 14d → 7d against the real corpus. The filter survived
    // the refetch, its select (built from the new payload) had no such option
    // and so read "All hosts", and the table was narrowed to nothing by a
    // control that showed nothing set — unclearable.
    const wide = payload();
    const narrow = payload({ merges: [merge()], campaigns: [] }); // mini only
    const mount = document.createElement("div");
    document.body.append(mount);
    let served = wide;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(served), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof globalThis.fetch;
    await renderPipelinePage(mount);
    const host = [...mount.querySelectorAll("select")].find((s) =>
      (s.textContent ?? "").includes("All hosts"),
    )!;
    host.value = "macpro";
    host.dispatchEvent(new Event("change"));
    expect(mount.querySelectorAll("tbody tr")).toHaveLength(1);

    served = narrow;
    const b7 = [...mount.querySelectorAll(".seg button")].find((b) => b.textContent === "7d")!;
    (b7 as HTMLElement).click();
    await new Promise((r) => setTimeout(r, 0));
    // The macpro row is gone from the corpus, so the filter goes with it —
    // rather than hiding the one row the window does have.
    expect(mount.querySelectorAll("tbody tr")).toHaveLength(1);
    const host2 = [...mount.querySelectorAll("select")].find((s) =>
      (s.textContent ?? "").includes("All hosts"),
    )!;
    expect(host2.value).toBe("");
  });

  test("a pre-standardization window says so rather than reporting confidently", async () => {
    const { mount } = await mountPage(payload({ preStandardization: true }));
    const warn = mount.querySelector(".warn")?.textContent ?? "";
    expect(warn).toContain("2026-07-30");
    // The DATE, not the Oslo-midnight instant the constant became in #118 — the
    // page shipped `2026-07-29T22:00:00.000Z` at the reader against the real
    // payload, which is both wrong-looking and off by a day.
    expect(warn).not.toContain("T22:00:00");
  });

  test("NOTHING on the page depends on per-dispatch effort", async () => {
    // Spot (d) of the plan, asserted where it would actually show: effort is
    // never persisted, so a census column or a tile reading it would render
    // empty forever. The word must not appear at all.
    const { mount } = await mountPage(payload({ precisionBarMet: true }));
    expect((mount.textContent ?? "").toLowerCase()).not.toContain("effort");
    expect(mount.innerHTML.toLowerCase()).not.toContain("effort");
  });

  test("a failed fetch is an error box, not a blank page", async () => {
    const mount = document.createElement("div");
    document.body.append(mount);
    globalThis.fetch = (async () =>
      new Response("nope", { status: 500 })) as unknown as typeof globalThis.fetch;
    await renderPipelinePage(mount);
    expect(mount.querySelector(".warn")?.textContent).toContain("500");
  });

  test("a row opens its session, and a row without one is not clickable", async () => {
    const { mount } = await mountPage(payload());
    const rows = [...mount.querySelectorAll("tbody tr")];
    (rows[0] as HTMLElement).click();
    expect(location.hash).toBe("#/session/sess-aaaaaaaa-1");
    location.hash = "";
    // A merge whose session the ledger never learned has nothing to open, and
    // the row says so with the class rather than an inline style.
    const orphan = await mountPage(payload({ merges: [merge({ sessionId: null })], campaigns: [] }));
    const dead = orphan.mount.querySelector("tbody tr")!;
    expect(dead.className).toContain("pipe-row-dead");
    (dead as HTMLElement).click();
    expect(location.hash).toBe("");
  });

  test("the evidence columns: a positive delta is signed, a repo is shortened", async () => {
    // `signed()` had only ever been rendered from a negative delta — the
    // mandated shape — so the branch that marks a gate stated AFTER the merge
    // was never asserted. 19% of the real corpus takes it.
    const { mount } = await mountPage(
      payload({
        merges: [
          merge({
            repo: "acme-org/acme-api",
            gates: {
              "gate-review-floor": {
                kind: "gate-review-floor",
                quote: "review floor: reviewed by code-reviewer",
                deltaSec: 157,
                channel: "prose",
                campaignIndex: null,
              },
            },
          }),
        ],
        campaigns: [],
      }),
    );
    const text = mount.textContent ?? "";
    expect(text).toContain("(+157s)");
    // An owner/repo coordinate is left whole; a checkout PATH is cut to its last
    // segment (the other rows in this file are `/Users/…/muninn` → "muninn").
    expect(text).toContain("acme-org/acme-api");
  });

  test("a floor stated by the campaign line carries its distance and its own quote", async () => {
    // The cell printed a bare "campaign" beside neighbours reading "yes (-30s)",
    // which reads as a weaker fact than it is — and its tooltip could fall
    // through to the triviality quote, putting one gate's words under another's
    // label.
    const { mount } = await mountPage(
      payload({
        merges: [
          merge({
            floorStatedBy: "campaign",
            gates: {
              "gate-campaign": {
                kind: "gate-campaign",
                quote: "campaign gate PR 2/4: reviewed by code-reviewer, incl. empirical",
                deltaSec: -12,
                channel: "prose",
                campaignIndex: 2,
              },
              triviality: {
                kind: "triviality",
                quote: "review skipped: docs-only",
                deltaSec: -400,
                channel: "prose",
                campaignIndex: null,
              },
            },
          }),
        ],
        campaigns: [],
      }),
    );
    const cell = [...mount.querySelectorAll("td")].find((td) =>
      (td.textContent ?? "").startsWith("campaign ("),
    )!;
    expect(cell.textContent).toContain("campaign (-12s)");
    expect(cell.getAttribute("title")).toContain("campaign gate PR 2/4");
    expect(cell.getAttribute("title")).not.toContain("docs-only");
  });

  test("red: a campaign gate opening on `review skipped:` reads `campaign + skip`, not —", async () => {
    // v30 sets `floorStatedBy: "skip"` with no `gates.triviality` row; the cell
    // printed GATE_MARKS.absent with no tooltip.
    const { mount } = await mountPage(
      payload({
        merges: [
          merge({
            floorStatedBy: "skip",
            gates: {
              "gate-campaign": {
                kind: "gate-campaign",
                quote: "campaign gate PR 4/4: review skipped: config-only; split check: 4 PRs",
                deltaSec: -5,
                channel: "command",
                campaignIndex: 4,
              },
            },
          }),
        ],
        campaigns: [],
      }),
    );
    const cell = [...mount.querySelectorAll("td")].find((td) =>
      (td.textContent ?? "").startsWith("campaign ("),
    );
    expect(cell?.textContent).toBe("campaign (-5s) + skip");
    expect(cell?.getAttribute("title")).toContain("review skipped: config-only");
  });

  // Fix round 2 batch 3 (G5): the cell shows every fact it has.
  describe("G5: the floor cell beside a campaign gate", () => {
    const CAMPAIGN_SKIP = {
      kind: "gate-campaign",
      quote: "campaign gate PR 4/4: review skipped: config-only; split check: 4 PRs",
      deltaSec: -5,
      channel: "command",
      campaignIndex: 4,
    } as const;
    const PLAIN = { ...CAMPAIGN_SKIP, quote: "campaign gate PR 4/4: reviewed by code-reviewer" };
    const FLOOR = {
      kind: "gate-review-floor",
      quote: "review floor: reviewed by code-reviewer, incl. empirical",
      deltaSec: -30,
      channel: "prose",
      campaignIndex: null,
    } as const;
    const TRIVIAL = { kind: "triviality", quote: "review skipped: docs-only", deltaSec: -40, channel: "prose", campaignIndex: null } as const;
    const floorCellOf = async (over: Partial<PipelineMerge>) => {
      const { mount } = await mountPage(payload({ merges: [merge(over)], campaigns: [] }));
      return mount.querySelector("table.pipe-table tbody tr")!.children[5]!;
    };
    test("red: a skip-form campaign gate beside a floor line keeps the floor's `yes (δ)`", async () => {
      const cell = await floorCellOf({ floorStatedBy: "skip", gates: { "gate-campaign": CAMPAIGN_SKIP, "gate-review-floor": FLOOR } });
      expect(cell.textContent).toBe("yes (-30s) + campaign (-5s) + skip");
      expect(cell.getAttribute("title")).toBe(`${FLOOR.quote}\n${CAMPAIGN_SKIP.quote}`);
    });
    test("pin: a plain campaign row reads `campaign (δ)` alone (mutant: `trivial || byCampaign`)", async () => {
      const cell = await floorCellOf({ floorStatedBy: "campaign", gates: { "gate-campaign": PLAIN } });
      expect(cell.textContent).toBe("campaign (-5s)");
    });
    test("pin: under a campaign-stated floor the campaign line stands alone (mutant: floor mark shown under `campaign`)", async () => {
      // `campaign` means no floor line counted; one on the row is uncredited.
      const cell = await floorCellOf({ floorStatedBy: "campaign", gates: { "gate-campaign": PLAIN, "gate-review-floor": FLOOR } });
      expect(cell.textContent).toBe("campaign (-5s)");
    });
    test("pin: a standalone triviality beside a plain campaign gate reads `skip` (mutant: no skip-form test)", async () => {
      const cell = await floorCellOf({ floorStatedBy: "skip", gates: { "gate-campaign": PLAIN, triviality: TRIVIAL } });
      expect(cell.textContent).toBe("skip");
      expect(cell.getAttribute("title")).toBe(TRIVIAL.quote);
    });
    test("pin: a skip-form campaign gate the floor did not count reads — (mutant: no `floorStatedBy` guard)", async () => {
      const cell = await floorCellOf({ floorStatedBy: null, gates: { "gate-campaign": CAMPAIGN_SKIP } });
      expect(cell.textContent).toBe("—");
    });
  });

  test("a merge reviewed only by a model-started /code-review says model-run", async () => {
    const reviewOf = (over: Record<string, unknown>) => ({
      verdicts: 0,
      launchedNoVerdict: 0,
      findings: 0,
      verdictMissing: 0,
      placedBy: {},
      empirical: false,
      typed: false,
      typedDeltaSec: null,
      modelRun: false,
      modelRunDeltaSec: null,
      ...over,
    });
    const label = async (review: Record<string, unknown>) => {
      const { mount } = await mountPage(
        payload({ merges: [merge({ review: reviewOf(review) as any })], campaigns: [] }),
      );
      return mount.querySelector(".pipe-reviews")!.textContent;
    };
    expect(await label({ modelRun: true, modelRunDeltaSec: -40 })).toBe("/code-review model-run (-40s)");
    expect(
      await label({ typed: true, typedDeltaSec: -95, modelRun: true, modelRunDeltaSec: -40 }),
    ).toBe("/code-review typed (-95s), /code-review model-run (-40s)");
    expect(await label({ verdicts: 1, empirical: true, modelRun: true, modelRunDeltaSec: -40 })).toBe(
      "1 verdict, empirical, /code-review model-run",
    );
  });

  test("a merge reviewed only by a typed /code-review says that, and nothing else", async () => {
    const { mount } = await mountPage(
      payload({
        merges: [
          merge({
            review: {
              verdicts: 0,
              launchedNoVerdict: 0,
              findings: 0,
              verdictMissing: 0,
              placedBy: {},
              empirical: false,
              typed: true,
              typedDeltaSec: -95,
              modelRun: false,
              modelRunDeltaSec: null,
            },
          }),
        ],
        campaigns: [],
      }),
    );
    const cell = mount.querySelector(".pipe-reviews")!;
    expect(cell.textContent).toBe("/code-review typed (-95s)");
    // ...and never the "0 verdicts" sentence, which would read as a reviewer
    // that ran and found nothing.
    expect(cell.textContent).not.toContain("verdict,");
  });

  test("local on the face, UTC in the tooltip — the two surfaces' vocabularies", async () => {
    const { mount } = await mountPage(payload());
    const when = mount.querySelector(".pipe-when")!;
    // The CLI report prints this same merge in UTC; without the tooltip a reader
    // comparing the two concludes the ledger is two hours wrong.
    expect(when.getAttribute("title")).toBe("2026-08-06 12:00 UTC");
    // And the window's own start date is LOCAL like every other date here:
    // slicing the UTC instant printed the previous day east of UTC.
    const since = new Date("2026-07-30T00:00:00.000Z");
    const local = `${since.getFullYear()}-${String(since.getMonth() + 1).padStart(2, "0")}-${String(
      since.getDate(),
    ).padStart(2, "0")}`;
    expect(mount.textContent).toContain(`Since ${local}`);
  });

  test("a route that has moved on is never painted over", async () => {
    const mount = document.createElement("div");
    document.body.append(mount);
    stubFetch(payload());
    await renderPipelinePage(mount, () => true);
    expect(mount.querySelector("table")).toBeNull();
  });
});

// Round-13 R13-3: a merge GitHub reports and no session recorded.
describe("landed-unledgered on the page", () => {
  test("the Merges-landed tile counts it and the row's state names it, with a dead row", async () => {
    const p = payload();
    // Not in `merges` (fix round 1): the tile prints it beside the total.
    p.compliance = { ...p.compliance, landedUnledgered: 1 };
    p.merges = [
      ...p.merges,
      merge({ prNumber: 3535, state: "landed-unledgered", via: "export", sessionId: null, sessionTitle: null, indexInSession: 0 }),
    ];
    const { mount } = await mountPage(p);
    const card = [...mount.querySelectorAll(".card")].find((c) => c.querySelector(".label")?.textContent === "Merges landed")!;
    expect(card.querySelector(".small")!.textContent).toBe("4 in window + 1 landed without a row · 0 unconfirmed · 0 composed only");
    const row = [...mount.querySelectorAll(".pipe-table tbody tr")].find((r) => r.textContent?.includes("#3535"))!;
    const cell = [...row.querySelectorAll("td")].find((td) => td.textContent === "landed-unledgered")!;
    expect(cell.getAttribute("title")).toMatch(/no session recorded the merge/);
    expect(row.classList.contains("pipe-row-dead")).toBe(true);
  });

  test("its Reviews cell says no evidence and its Session cell no session (fix round 1)", async () => {
    const p = payload();
    p.compliance = { ...p.compliance, landedUnledgered: 1 };
    p.merges = [
      ...p.merges,
      merge({ prNumber: 3535, state: "landed-unledgered", via: "export", sessionId: null, sessionTitle: null, provider: "unknown", indexInSession: 0 }),
    ];
    const { mount } = await mountPage(p);
    const row = [...mount.querySelectorAll(".pipe-table tbody tr")].find((r) => r.textContent?.includes("#3535"))!;
    const cells = [...row.querySelectorAll("td")].map((td) => td.textContent);
    expect(cells.slice(-2)).toEqual(["no evidence", "no session"]);
  });
});
