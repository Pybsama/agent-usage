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

import { orDash, renderCampaignCard, utcTitle, whenLabel } from "../src/campaigncard";
import { formatUsd } from "../src/format";
import type { CampaignCardData } from "../src/plans";
import { CAMPAIGN_CARD_T, campaignCard as campaign } from "./campaign-fixture";

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost:8787/" });
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const T = CAMPAIGN_CARD_T;
const PHRASE_DATE = "2026-08-07";

const card = (over: Partial<CampaignCardData> = {}): HTMLElement =>
  renderCampaignCard(campaign(over), PHRASE_DATE);

describe("the floor's exemption on the card", () => {
  test("red: a skipped merge prints `Review skipped N/M` beside the floor; none prints nothing", () => {
    const text = card({ reviewFloorStated: 1, reviewFloorSkipped: 1 }).textContent ?? "";
    expect(text).toContain("Review skipped1/2");
    expect(card().textContent ?? "").not.toContain("Review skipped");
  });
});

describe("the card's own class and shape", () => {
  test("the panel keeps `.pipe-camp`, which the phone sheet's full-bleed rule names", () => {
    // NOT decoration: `main .panel:not(.live-panel):not(.pipe-camp):not(…)` is
    // what keeps a card from bleeding to the viewport edge at 393px, because a
    // card is an ITEM IN A LIST rather than page furniture. Renaming this class
    // for the move to `#/plans` would have changed a phone layout silently.
    const node = card();
    expect(node.classList.contains("panel")).toBe(true);
    expect(node.classList.contains("pipe-camp")).toBe(true);
  });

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

  test("a missing reading renders as a dash, never as a zero", () => {
    // `campaignUsage` has no entry for a session whose usage rows are on the
    // other machine yet. "$0.00" would read as a campaign that cost nothing.
    const text = card({ totalTokens: null, costUSD: null }).textContent ?? "";
    expect(text).toContain("—");
    expect(text).not.toContain("$0.00");
    expect(orDash(null, formatUsd)).toBe("—");
    expect(orDash(0, formatUsd)).toBe("$0.00");
  });

  test("an unparseable endedAt is not NaN:NaN", () => {
    expect((card({ endedAt: "not-a-date" }).textContent ?? "")).toContain("not-a-date");
    expect(whenLabel("not-a-date")).toBe("not-a-date");
    expect(utcTitle("not-a-date")).toBe("not-a-date");
  });
});

describe("the two payload facts the ledger learned after this card", () => {
  test("a pre-phrase card reads NO DATA, not a zero-count violation", () => {
    const node = card({ preStandardPhrase: true, closingGate: false });
    const text = node.textContent ?? "";
    expect(text).toContain("no data");
    expect(text).toContain(`no data before ${PHRASE_DATE}`);
    // The absence is never painted as a finding, and the long-form floor count
    // is still printed rather than suppressed.
    expect(text).not.toContain("not stated");
    expect(node.querySelectorAll(".pipe-alarm")).toHaveLength(0);
    expect(text).toContain("2/2");
  });

  test("a card AFTER the boundary still says not stated, in danger ink", () => {
    const node = card({ preStandardPhrase: false, closingGate: false });
    const text = node.textContent ?? "";
    expect(text).toContain("not stated");
    expect(text).not.toContain("no data before");
    expect(node.querySelectorAll(".pipe-alarm").length).toBeGreaterThan(0);
  });

  test("the silently-unreviewed count is the alarm, in danger ink, and only when nonzero", () => {
    expect((card().textContent ?? "")).not.toContain("Silently unreviewed");
    const node = card({ silentUnreviewed: 2 });
    expect(node.textContent).toContain("Silently unreviewed");
    const alarm = [...node.querySelectorAll(".pipe-alarm")].map((n) => n.textContent);
    expect(alarm).toContain("2");
  });
});

describe("the money says what it is counted over", () => {
  test("both totals carry the session-scope tooltip", () => {
    // A fact about `campaignUsage` and not about any filter: the tiles above a
    // card on either page are window-scoped and the card is not, and nothing
    // else on it said so. The `filtered` sentence that used to sit beside this
    // went with `#/pipeline`'s cards.
    const scoped = [...card().querySelectorAll(".pipe-stat")].filter((n) =>
      (n.getAttribute("title") ?? "").includes("Whole-session spend"),
    );
    expect(scoped).toHaveLength(2);
    expect(card().textContent).not.toContain("Whole-session numbers");
  });
});

describe("a count with verdict-missing reviews in it says so (ruling E3)", () => {
  const findingsValue = (node: HTMLElement): string => {
    const stat = [...node.querySelectorAll(".pipe-stat")].find(
      (n) => n.querySelector(".k")?.textContent === "Findings",
    );
    return stat?.querySelector(".v")?.textContent ?? "";
  };

  test("every verdict missing never reads as a clean zero", () => {
    expect(findingsValue(card({ findings: 0, verdictMissing: 13 }))).toBe("0 · 13 verdict-missing");
  });

  test("a partial count names the verdicts it could not read", () => {
    expect(findingsValue(card({ findings: 13, verdictMissing: 6 }))).toBe("13 · 6 verdict-missing");
  });

  test("a card with every verdict counted prints the bare count", () => {
    expect(findingsValue(card({ findings: 7, verdictMissing: 0 }))).toBe("7");
  });
});
