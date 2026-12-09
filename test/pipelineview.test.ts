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
    windowAt: T,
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

});

describe("the page", () => {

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
    const floorCellOf = async (over: Partial<PipelineMerge>) => {
      const { mount } = await mountPage(payload({ merges: [merge(over)], campaigns: [] }));
      return mount.querySelector("table.pipe-table tbody tr")!.children[5]!;
    };
    test("pin: under a campaign-stated floor the campaign line stands alone (mutant: floor mark shown under `campaign`)", async () => {
      // `campaign` means no floor line counted; one on the row is uncredited.
      const cell = await floorCellOf({ floorStatedBy: "campaign", gates: { "gate-campaign": PLAIN, "gate-review-floor": FLOOR } });
      expect(cell.textContent).toBe("campaign (-5s)");
    });
    test("pin: a skip-form campaign gate the floor did not count reads — (mutant: no `floorStatedBy` guard)", async () => {
      const cell = await floorCellOf({ floorStatedBy: null, gates: { "gate-campaign": CAMPAIGN_SKIP } });
      expect(cell.textContent).toBe("—");
    });
  });

});

