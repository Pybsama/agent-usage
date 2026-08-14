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
//   * A CARD IS NOT NARROWED BY A FILTER, AND SAYS SO. The filters pick which
//     rows and which cards are shown; the numbers on a card stay whole-session,
//     because half of them (findings, closing gate, spend) are session facts
//     that cannot be re-derived from a filtered row set.
//   * NO DATA IS NOT ZERO. A campaign card older than the day the compressed
//     campaign line was standardized reads "no data", never "not stated" in
//     danger ink: the phrase did not exist, so the absence is a channel and not
//     a finding.
//   * NO EFFORT, ANYWHERE. Per-dispatch effort is never persisted, so no census
//     row or tile may depend on it. Asserted against the rendered text, which is
//     the only place a stray column would actually show up.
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
    prNumber: 400,
    sessionId: "sess-aaaaaaaa-1",
    sessionTitle: "a campaign",
    host: "mini",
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
        campaignIndex: null,
      },
    },
    floorStatedBy: "floor",
    ciPaused: true,
    review: {
      verdicts: 1,
      launchedNoVerdict: 0,
      findings: 3,
      empirical: true,
      typed: false,
      typedDeltaSec: null,
    },
    reviewed: true,
    unreviewed: false,
    silentUnreviewed: false,
    indexInSession: 1,
    ...over,
  };
}

function campaign(over: Partial<PipelineCampaign> = {}): PipelineCampaign {
  return {
    sessionId: "sess-aaaaaaaa-1",
    sessionTitle: "a campaign",
    project: "/Users/rune/source/private/muninn",
    startedAt: T,
    endedAt: T,
    merges: 2,
    campaignIndex: 2,
    campaignTotal: 4,
    reviewFloorStated: 2,
    splitCheckStated: 1,
    reviewed: 2,
    silentUnreviewed: 0,
    findings: 7,
    closingGate: true,
    preStandardPhrase: false,
    ciPaused: true,
    census: [
      {
        agentType: "opus-implementer",
        dispatches: 3,
        models: ["claude-opus-5"],
        modelTokens: { "claude-opus-5": 1_200_000 },
        totalTokens: 1_200_000,
        costUSD: 12.5,
      },
    ],
    totalTokens: 2_000_000,
    costUSD: 30,
    ...over,
  };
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
          empirical: false,
          typed: false,
          typedDeltaSec: null,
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
});

describe("the two payload facts the ledger learned after this page", () => {
  test("a mixed-marker-version window says so, in the server's own words", async () => {
    const caveat = "Some rows below were extracted by an OLDER marker version (pipeline_event at v4";
    const { mount } = await mountPage(payload({ markersVersionCaveat: caveat }));
    expect(mount.textContent ?? "").toContain(caveat);
    // ...and a current window carries no such line at all.
    const clean = await mountPage(payload({ markersVersionCaveat: null }));
    expect(clean.mount.textContent ?? "").not.toContain("OLDER marker version");
  });

  test("a pre-phrase campaign card reads NO DATA, not a zero-count violation", async () => {
    const { mount } = await mountPage(
      payload({ campaigns: [campaign({ preStandardPhrase: true, closingGate: false })] }),
    );
    const text = mount.textContent ?? "";
    expect(text).toContain("no data");
    expect(text).toContain("no data before 2026-08-07");
    // The absence is never painted as a finding, and the long-form floor count
    // is still printed rather than suppressed.
    expect(text).not.toContain("not stated");
    // Scoped to the CARD — the page's own silently-unreviewed tile and alarm row
    // are a different population and are still supposed to be in danger ink.
    expect(mount.querySelectorAll(".pipe-camp .pipe-alarm")).toHaveLength(0);
    expect(text).toContain("2/2");
  });

  test("a card AFTER the boundary still says not stated, in danger ink", async () => {
    const { mount } = await mountPage(
      payload({ campaigns: [campaign({ preStandardPhrase: false, closingGate: false })] }),
    );
    // Scoped to the CARD: the campaign-gate TILE has its own no-data caveat for
    // the window, which is a different population and says so separately.
    const card = mount.querySelector(".pipe-camp")!;
    const text = card.textContent ?? "";
    expect(text).toContain("not stated");
    expect(text).not.toContain("no data before");
    expect(card.querySelectorAll(".pipe-alarm").length).toBeGreaterThan(0);
  });
});

describe("the page", () => {
  test("renders tiles, the merges table and a campaign card", async () => {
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
    // The campaign card: PRs landed, findings, the dispatch census, the money.
    expect(text).toContain("Dispatches by agent type");
    expect(text).toContain("opus-implementer");
    expect(text).toContain("×3");
    expect(text).toContain("$30.00");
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

  test("a filter narrows the table and the cards, and can be cleared", async () => {
    const { mount, urls } = await mountPage(payload());
    const host = [...mount.querySelectorAll("select")].find((s) =>
      (s.textContent ?? "").includes("All hosts"),
    )!;
    host.value = "macpro";
    host.dispatchEvent(new Event("change"));
    // Only the ad-hoc macpro merge is left — and its session is not a campaign,
    // so the campaign card goes with it rather than describing hidden rows.
    expect(mount.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(mount.textContent).toContain("#401");
    expect(mount.textContent).not.toContain("Dispatches by agent type");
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

  test("a filtered card keeps its whole-session numbers AND says that it has", async () => {
    // THE HUGINN REPRO. One campaign session, six landed PRs across three repos
    // (8 such multi-repo campaign sessions in the 90-day corpus). Filtering to
    // one repo left the table with a single row under a card still reading "PRs
    // landed 6 · Silently unreviewed 2" — six merges, one of them visible.
    const shared = { sessionId: "sess-cccccccc-3", sessionTitle: "a three-repo campaign" };
    const repos = ["/Users/rune/source/private/huginn", "/Users/rune/source/private/muninn"];
    const p = payload({
      merges: [
        merge({ ...shared, repo: repos[0]!, prNumber: 95 }),
        merge({ ...shared, repo: repos[1]!, prNumber: 318 }),
        merge({ ...shared, repo: repos[1]!, prNumber: 319 }),
      ],
      campaigns: [campaign({ ...shared, merges: 3, reviewed: 3, reviewFloorStated: 3 })],
    });
    const { mount } = await mountPage(p);
    const repo = [...mount.querySelectorAll("select")].find((s) =>
      (s.textContent ?? "").includes("All repos"),
    )!;
    repo.value = repos[0]!;
    repo.dispatchEvent(new Event("change"));

    expect(mount.querySelectorAll("tbody tr")).toHaveLength(1);
    // The card is still here — its session has a visible row — and its numbers
    // are still the session's three, not the one row on screen. `findings`,
    // `closingGate` and the spend are session facts aggregated server-side, so
    // there is no honest way to re-derive the card from the filtered rows.
    const card = mount.querySelector(".pipe-camp")!;
    expect(card.textContent).toContain("3/3");
    // What changes is that it SAYS SO, and only while a filter is narrowing.
    expect(card.textContent).toContain("Whole-session numbers");
    repo.value = "";
    repo.dispatchEvent(new Event("change"));
    expect(mount.querySelector(".pipe-camp")!.textContent).not.toContain("Whole-session numbers");
  });

  test("ad-hoc only means ad-hoc only — cards included", async () => {
    // Mode is a per-MERGE fact, so a campaign session with one merge the
    // extractor scored ad-hoc kept its card under the filter that asked for
    // everything except campaigns.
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
    // ...and "campaign only" keeps the card it describes.
    mode.value = "campaign";
    mode.dispatchEvent(new Event("change"));
    expect(mount.querySelectorAll(".pipe-camp")).toHaveLength(1);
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
                campaignIndex: 2,
              },
              triviality: {
                kind: "triviality",
                quote: "review skipped: docs-only",
                deltaSec: -400,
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

  test("a merge reviewed only by a typed /code-review says that, and nothing else", async () => {
    const { mount } = await mountPage(
      payload({
        merges: [
          merge({
            review: {
              verdicts: 0,
              launchedNoVerdict: 0,
              findings: 0,
              empirical: false,
              typed: true,
              typedDeltaSec: -95,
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

  test("an unparseable endedAt is not NaN:NaN", async () => {
    // Its neighbour `startedAt` had the guard and this one did not.
    const { mount } = await mountPage(
      payload({ campaigns: [campaign({ endedAt: "not-a-date" })] }),
    );
    expect(mount.textContent).not.toContain("NaN");
    expect(mount.querySelector(".pipe-camp")!.textContent).toContain("not-a-date");
  });

  test("a route that has moved on is never painted over", async () => {
    const mount = document.createElement("div");
    document.body.append(mount);
    stubFetch(payload());
    await renderPipelinePage(mount, () => true);
    expect(mount.querySelector("table")).toBeNull();
  });
});
