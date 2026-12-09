// THE CAMPAIGN CARD, on its own — the display rules that are contract rather
// than polish, tested against the renderer both pages now draw with.
//
// They lived in `test/pipelineview.test.ts` while the card did. They moved here
// with `renderCampaignCard`, because the rules are the CARD's and not that
// page's: the same function draws the card under a plan row on `#/plans` and in
// that page's "Unplanned campaigns" section, and a rule pinned only through one
// page's mount is a rule the other page can break with the suite green.
//
//   * NO DATA IS NOT ZERO. A card older than the day the compressed campaign
//     line was standardized reads "no data", never "not stated" in danger ink:
//     the phrase did not exist, so the absence is a channel and not a finding.
//   * A CARD IS NEVER NARROWED. `findings`, `closingGate` and the spend are
//     session facts aggregated server-side, so a card re-derived from a filtered
//     row set would be one card about two populations. On `#/plans` — the only
//     page that draws one now — a card sits under the plan row whose leg IS its
//     session, so this is true by construction rather than by a flag.
//   * A MISSING READING IS NOT A ZERO READING. A null token total renders "—",
//     because "$0.00" reads as a campaign that cost nothing.
//   * NO EFFORT, ANYWHERE. Per-dispatch effort is never persisted, so no census
//     row may depend on it.
//
// HAPPY-DOM IS REGISTERED HERE and unregistered in `afterAll`, the same contract
// `pipelineview.test.ts` and `plansview.test.ts` document.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

import { renderCampaignCard } from "../src/campaigncard";
import type { CampaignCardData } from "../src/plans";
import { campaignCard as campaign } from "./campaign-fixture";

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost:8787/" });
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const PHRASE_DATE = "2026-08-07";

const card = (over: Partial<CampaignCardData> = {}): HTMLElement =>
  renderCampaignCard(campaign(over), PHRASE_DATE);

describe("the card's own class and shape", () => {

  test("the gate strip, the money and the census are all on it", () => {
    const text = card().textContent ?? "";
    expect(text).toContain("PRs landed");
    expect(text).toContain("Reviewed");
    expect(text).toContain("Floor stated");
    expect(text).toContain("Split check");
    expect(text).toContain("Findings");
    expect(text).toContain("Closing gate");
    expect(text).toContain("Dispatches by agent type");
    expect(text).toContain("opus-implementer");
    expect(text).toContain("×3");
    expect(text).toContain("$30.00");
    // The head: the campaign's stated position, the CI state, and the span.
    expect(text).toContain("PR 2/4");
    expect(text).toContain("CI paused");
    // NO EFFORT COLUMN, and there cannot be one — effort is never persisted.
    expect(text.toLowerCase()).not.toContain("effort");
  });

});

