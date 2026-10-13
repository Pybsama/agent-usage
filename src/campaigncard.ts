// THE CAMPAIGN CARD — one fable-orchestrate session's merges, its gate strip and
// its dispatch census, rendered the same way wherever it appears.
//
// It used to live in `pipelineview.ts` and be drawn on `#/pipeline` only. It
// moved here when the cards moved to `#/plans` (one card under the plan row its
// session worked, plus an "Unplanned campaigns" section for the cards no plan
// row shows), because the acceptance rule for that move was that no campaign
// may lose its surface AND that a card must read identically wherever it is
// drawn (under a plan row, in the unplanned section — the object itself is the
// one `/api/pipeline` still serves): two renderers would have been two answers
// to "what does this campaign's Reviewed n/m say", differing first at the edges — a null token total, a pre-phrase
// closing gate — which is exactly where the card is load-bearing.
//
// Its own module rather than a re-export out of `pipelineview.ts`: that module
// owns a PAGE (a fetch, a window preference, filter state), and `plansview.ts`
// importing it would drag all of that into the plans bundle path for one
// function. It imports `el`/`projectLabel` from `liveview.ts`, which is what
// both pages already do, and nothing from `webclient.ts`.
//
// A CARD IS WHOLE-SESSION AND NOTHING NARROWS IT. `#/pipeline` used to pass a
// `filtered` flag so a card could say so while a host/repo/mode filter was
// narrowing the table under it; that page draws no cards now, and on `#/plans` a
// card sits under the plan row whose leg IS its session, where no control can
// narrow it at all. The flag and its sentence are gone with the surface that
// needed them. The session-scope tooltip on the money stays, because that is a
// fact about `campaignUsage` rather than about a filter.
//
// THE CLASS ON THE PANEL IS `.pipe-camp` AND STAYS THAT WAY. The phone sheet's
// full-bleed exclusion names it (`main .panel:not(…):not(.pipe-camp):not(…)`,
// see docs/dashboard.md) because a card is an ITEM IN A LIST rather than page
// furniture, and `test/stylesheet.test.ts` reads that selector. Renaming the
// class to something page-neutral would silently give every card a 12px bleed
// on a 393px viewport.

import { formatTokens, formatUsd, localHm, ymd } from "./format";
import { el, projectLabel } from "./liveview";
import type { CampaignCardData } from "./plans";
import type { CampaignCensusRow } from "./store";

/** A merge timestamp as local date + time, the way every other page shows one. */
export function whenLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${ymd(d)} ${localHm(d)}`;
}

/**
 * The time half of the same, with the SAME guard. Its neighbour had it and this
 * one did not: an unparseable `endedAt` rendered "NaN:NaN" on a campaign card.
 */
function hmLabel(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : localHm(d);
}

/**
 * WHICH CLOCK EACH SURFACE SPEAKS, since the two disagreed on screen: the page
 * reads in LOCAL time like every other date the dashboard shows ("23:43"), while
 * `report --pipeline` prints UTC because it is an audit artifact that gets pasted
 * between machines ("21:43"). The same merge under two vocabularies is a reader
 * comparing a page against a report and concluding the ledger is wrong, so every
 * local timestamp on this page carries the UTC instant in its tooltip. Said in
 * one sentence in docs/dashboard.md too.
 */
export function utcTitle(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * A count that only exists once the machine has the session's usage rows. ONE
 * rule for both surfaces that print one — the card's totals and the census rows
 * under them — because they disagreed: a card said "—" where its own census said
 * "0" / "$0.00", which reads as a campaign that dispatched agents for free. The
 * census fields are non-null in `CampaignCensusRow` today, so this is the guard
 * for what arrives over the wire rather than a branch the type system can see.
 */
export function orDash(v: number | null | undefined, fmt: (n: number) => string): string {
  return v === null || v === undefined ? "—" : fmt(v);
}

/** One census line: an agent type, how many of it ran, and what they cost. */
function censusRow(row: CampaignCensusRow): HTMLElement {
  return el(
    "div",
    { class: "pipe-census-row" },
    el("span", { class: "pipe-census-type" }, row.agentType),
    el("span", { class: "pipe-census-n" }, `×${row.dispatches}`),
    // The model comes from the attribution the Agents tab already reads. There
    // is no effort column here and there cannot be one: effort is never
    // persisted (see store.campaignUsage), so it stays a drill-down fact.
    el("span", { class: "pipe-census-model muted" }, row.models.join(", ")),
    // Same null → "—" rule as the card's own totals above (`orDash`): "0" and
    // "$0.00" are readings, and a missing reading must not look like one.
    el("span", { class: "pipe-census-num" }, orDash(row.totalTokens, formatTokens)),
    el("span", { class: "pipe-census-num" }, orDash(row.costUSD, formatUsd)),
  );
}

/**
 * The suffix a findings count carries when verdicts behind it had no closing
 * `Verdict:` line (ruling E3): their findings are unknown, so a bare `0` or `—`
 * would read as a clean review. One spelling for the card and the plans page.
 */
export function verdictMissingSuffix(verdictMissing: number): string {
  return verdictMissing ? ` · ${verdictMissing} verdict-missing` : "";
}

/** A `k`/`v` pair of a campaign card's stat strip. */
function stat(k: string, v: string, alarm = false, title = ""): HTMLElement {
  return el(
    "div",
    title ? { class: "pipe-stat", title } : { class: "pipe-stat" },
    el("div", { class: "k" }, k),
    el("div", { class: alarm ? "v pipe-alarm" : "v" }, v),
  );
}

/**
 * The label a campaign-line gate gets on a card that predates the phrase.
 *
 * NO DATA, not a violation. The compressed "campaign gate PR N/M:" shape was
 * mandated a week after the rest of the rules, and campaigns older than that
 * wrote `**Pre-merge gate**` / `Landing gate:` instead — so rendering their
 * closing gate as "not stated" in danger ink invents a finding out of a phrase
 * that did not exist. Same sentence the CLI report writes for the same card.
 */
const NO_PHRASE_DATA = "no data";

/**
 * What the money on a card is counted over. SESSION-scoped, not window-scoped
 * (`store.campaignUsage`): a campaign is a session, and a card reading "3
 * dispatches" because the other nine ran twenty minutes before the window opened
 * would be a wrong number about the campaign it names. Worth one tooltip because
 * the tiles above it ARE window-scoped, and nothing on the card said so.
 */
const SESSION_SCOPE_NOTE =
  "Whole-session spend, not the window's slice — a campaign is a session.";

/** Render one campaign card. */
export function renderCampaignCard(c: CampaignCardData, phraseDate: string): HTMLElement {
  const panel = el("div", { class: "panel pipe-camp" });
  const head = el("div", { class: "pipe-camp-head" });
  const title = el(
    "a",
    { class: "pipe-camp-title", title: c.sessionTitle ?? c.project },
    c.sessionTitle ?? projectLabel(c.project),
  );
  title.onclick = () => {
    location.hash = "#/session/" + encodeURIComponent(c.sessionId);
  };
  head.append(title);
  if (c.campaignIndex !== null) {
    head.append(
      el(
        "span",
        { class: "pill" },
        `PR ${c.campaignIndex}${c.campaignTotal ? `/${c.campaignTotal}` : ""}`,
      ),
    );
  }
  if (c.ciPaused) {
    head.append(
      el("span", { class: "pill", title: "CI paused — review is the only gate" }, "CI paused"),
    );
  }
  head.append(
    el(
      "span",
      {
        class: "pill muted",
        title: `${c.sessionId} · ${utcTitle(c.startedAt)} → ${utcTitle(c.endedAt)}`,
      },
      `${whenLabel(c.startedAt)} → ${hmLabel(c.endedAt)}`,
    ),
  );
  panel.append(head);

  const stats = el("div", { class: "pipe-stats" });
  // The floor number is PRINTED rather than suppressed on a pre-phrase card —
  // the long-form floor still counts and still landed — but it carries the same
  // caveat as the two no-data readings beside it: inside a campaign the
  // compressed line IS the floor statement, so on such a card a low floor count
  // is partly an absent channel rather than an absent statement.
  const noPhrase = c.preStandardPhrase
    ? `Campaign-line gates: no data before ${phraseDate}, when the compressed ` +
      `"campaign gate PR N/M:" phrase was standardized. Long-form floors still counted.`
    : "";
  stats.append(
    stat("PRs landed", String(c.merges)),
    stat("Reviewed", `${c.reviewed}/${c.merges}`),
    stat("Floor stated", `${c.reviewFloorStated}/${c.merges}`, false, noPhrase),
    // The floor's exemption, counted apart as the window's tile row counts it.
    ...(c.reviewFloorSkipped
      ? [stat("Review skipped", `${c.reviewFloorSkipped}/${c.merges}`, false, "Stated triviality: the floor's exemption, not the floor met.")]
      : []),
    stat("Split check", `${c.splitCheckStated}/${c.merges}`),
    stat("Findings", String(c.findings) + verdictMissingSuffix(c.verdictMissing)),
    c.preStandardPhrase
      ? stat("Closing gate", NO_PHRASE_DATA, false, noPhrase)
      : stat("Closing gate", c.closingGate ? "stated" : "not stated", !c.closingGate),
    // Null rather than 0 when the session's usage rows have not reached this
    // machine: "$0.00" would read as a campaign that cost nothing.
    stat("Tokens", orDash(c.totalTokens, formatTokens), false, SESSION_SCOPE_NOTE),
    stat("Cost", orDash(c.costUSD, formatUsd), false, SESSION_SCOPE_NOTE),
  );
  if (c.silentUnreviewed) {
    stats.append(stat("Silently unreviewed", String(c.silentUnreviewed), true));
  }
  panel.append(stats);
  // Said out loud on the card, not only in a tooltip: "no data" on its own reads
  // as a bug, and the reader has to be told what channel is missing and why.
  if (noPhrase) panel.append(el("div", { class: "pipe-note-line muted" }, noPhrase));
  panel.append(el("div", { class: "pipe-census-head muted" }, "Dispatches by agent type"));
  if (c.census.length) {
    // No class: the census rows carry their own grid and this is only their
    // container. A hook the sheet never styles is a hook that gets styled by
    // accident later.
    const list = el("div", {});
    for (const row of c.census) list.append(censusRow(row));
    panel.append(list);
  } else {
    panel.append(
      el("div", { class: "pipe-empty muted" }, "No subagent dispatches recorded for this session."),
    );
  }
  return panel;
}
