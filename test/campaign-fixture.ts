// ONE campaign card, as a test factory.
//
// `test/campaigncard.test.ts` (the renderer's own rules) and
// `test/pipelineview.test.ts` (the page that used to draw cards and now points
// at them) had a byte-identical copy of this each. One object with two
// definitions is the shape a "the card reads the same on both pages" contract
// cannot be tested against — the two copies would drift at exactly the field
// that broke.
//
// A SEPARATE FILE rather than an export out of one of the two suites: importing
// a `*.test.ts` runs its `describe`s, its happy-dom registration and its
// `afterAll` unregister inside whichever suite imported it.
//
// `PipelineCampaign` is an alias of `CampaignCardData` since the fold, so this
// one type serves both callers.

import type { CampaignCardData } from "../src/plans";

/** The instant every date on the default card is set to. */
export const CAMPAIGN_CARD_T = "2026-08-05T21:43:00.000Z";

export function campaignCard(over: Partial<CampaignCardData> = {}): CampaignCardData {
  return {
    sessionId: "sess-aaaaaaaa-1",
    sessionTitle: "a campaign",
    project: "/Users/rune/source/private/muninn",
    startedAt: CAMPAIGN_CARD_T,
    endedAt: CAMPAIGN_CARD_T,
    merges: 2,
    campaignIndex: 2,
    campaignTotal: 4,
    reviewFloorStated: 2,
    reviewFloorSkipped: 0,
    splitCheckStated: 1,
    reviewed: 2,
    silentUnreviewed: 0,
    findings: 7,
    verdictMissing: 0,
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
