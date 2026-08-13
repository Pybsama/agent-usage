// The PIPELINE page: the shipping-pipeline ledger of `GET /api/pipeline`, on
// screen instead of in a markdown file.
//
// Its own module for the same reason `liveview.ts`, `agentsheet.ts` and
// `searchpalette.ts` are, and on the same terms: it imports NOTHING from
// `webclient.ts`, so it can be DOM-tested without the entry point's route
// render and polling timers. What the entry point owes it is one line in
// `renderRoute`.
//
// WHAT THIS PAGE IS FOR. Five pipeline audits in a row were run by hand, each
// one a multi-agent archaeology dig through transcripts, and each one produced
// the same three artifacts: a table of every merge with its evidence, a card per
// campaign, and three compliance numbers. `pipeline-ledger.ts` derives them;
// this renders them. The rendering rules that matter:
//
//   * EVERY CELL CARRIES ITS EVIDENCE. A gate cell says how far from the merge
//     its line was stated and holds the quote in its tooltip, because the
//     association is a calibrated rule and a reader has to be able to disagree
//     with one row without re-deriving the whole ledger.
//   * PERCENTAGES ARE GATED, COUNTS ARE NOT. See `precisionBarMet` below.
//   * THE ALARM IS NEVER A PERCENTAGE and never rounds to zero. Silently
//     unreviewed merges are a count, in danger ink, with the rows underneath it
//     marked — one is a finding, and "3%" is not.

import { formatTokens, formatUsd, localHm, ymd } from "./format";
import { el, projectLabel } from "./liveview";
// GATE_MARKS is imported rather than re-spelled: its own header says it exists
// so the CLI report and this page cannot invent two vocabularies for the same
// three states. `pipeline-ledger.ts` has no imports at all — no `bun:sqlite`,
// no `node:*` — so it is safe in the browser bundle.
import {
  GATE_MARKS,
  isPrecisionBearing,
  PIPELINE_DEFAULT_DAYS,
  PIPELINE_MAX_DAYS,
  type AssociableGateKind,
  type CampaignCard,
  type PipelineCompliance,
  type PipelineMerge,
} from "./pipeline-ledger";
import { readPref, writePref } from "./pref";
import type { CampaignCensusRow } from "./store";
import { errorText, getJSON } from "./webshared";

/** A campaign card plus the spend half the route joins on (see `campaignUsage`). */
export interface PipelineCampaign extends CampaignCard {
  census: CampaignCensusRow[];
  /** Null when the session's usage rows are not on this machine yet. */
  totalTokens: number | null;
  costUSD: number | null;
}

/** The `GET /api/pipeline` envelope. */
export interface PipelinePayload {
  generatedAt: string;
  since: string;
  windowSec: number;
  afterPenalty: number;
  confirmCaveat: string;
  preStandardization: boolean;
  rulesStandardized: string;
  /**
   * The LATER boundary that belongs to the compressed campaign line alone. A
   * card older than this has NO DATA about its campaign-line gates rather than a
   * violation — `PipelineCampaign.preStandardPhrase` says which cards those are,
   * and this is the date they print.
   */
  campaignPhraseStandardizedDate: string;
  /** ...as the INSTANT, which is what a window's `since` is compared against. */
  campaignPhraseStandardized: string;
  /**
   * `rulesStandardized` for a READER. The constant became an Oslo-midnight
   * INSTANT in #118 (a bare UTC date drew the line two hours late), so the field
   * beside it now serialises as `2026-07-29T22:00:00.000Z` and this page was
   * printing that at the reader. Prose gets the date; comparisons get the
   * instant.
   */
  rulesStandardizedDate: string;
  /**
   * How old the rows behind these numbers are, as one sentence, or null when
   * every row is current. Phrased server-side (`markersVersionCaveat`) so the
   * page and the CLI report cannot say it differently.
   */
  markersVersionCaveat: string | null;
  precisionBarMet: boolean;
  compliance: PipelineCompliance;
  campaigns: PipelineCampaign[];
  merges: PipelineMerge[];
}

/**
 * The windows the page offers, in days — the two ends of the scale are the
 * route's own default and clamp, IMPORTED rather than re-typed. Both had been
 * spelled `14` and `90` here, which is two numbers to move on the day the route
 * moves one, and the widest button would then quietly ask for a window the route
 * refuses.
 */
const PIPELINE_WINDOWS = [7, PIPELINE_DEFAULT_DAYS, 30, PIPELINE_MAX_DAYS];
const PIPELINE_DAYS_KEY = "pipelineDays";

function loadPipelineDays(): number {
  const raw = Number(readPref(PIPELINE_DAYS_KEY));
  return PIPELINE_WINDOWS.includes(raw) ? raw : PIPELINE_DEFAULT_DAYS;
}

/**
 * The table's filters. `""` means "all" for each — a filter the reader has not
 * set, never a repo literally named "".
 */
export interface MergeFilters {
  host: string;
  repo: string;
  mode: string;
}

export const NO_FILTERS: MergeFilters = { host: "", repo: "", mode: "" };

/** Whether any filter is narrowing — what the empty state has to say out loud. */
export function anyFilterSet(f: MergeFilters): boolean {
  return !!(f.host || f.repo || f.mode);
}

export function filterMerges(merges: PipelineMerge[], f: MergeFilters): PipelineMerge[] {
  return merges.filter(
    (m) =>
      (!f.host || m.host === f.host) &&
      (!f.repo || m.repo === f.repo) &&
      (!f.mode || m.mode === f.mode),
  );
}

/**
 * The BIG number of a coverage tile: a percentage only when the precision bar
 * has been met FOR THE GATE KIND THIS TILE COUNTS, a bare `n/of` count until
 * then, and `n/a` when the population is empty (`0%` of nothing is a claim about
 * nothing).
 *
 * TWO conditions, not one, and the second is why `kind` is a parameter rather
 * than a comment: `precisionBarMet` says a precision run cleared the ≥95% bar,
 * and that run was taken over `PRECISION_BEARING_GATE_KINDS` and over nothing
 * else. A tile counted over any other kind would be borrowing a bar never
 * measured against its own population. The rule, what was measured and what was
 * deliberately left out are documented once, on `PRECISION_BEARING_GATE_KINDS`
 * in `pipeline-ledger.ts`; this is only where the check is made.
 *
 * FLOORED, never rounded. `Math.round` prints "100%" at 199/200, and a coverage
 * tile that says a population is fully compliant when one member of it is not is
 * the one error this whole gate exists to prevent. Flooring can only understate.
 */
export function coverageBig(
  n: number,
  of: number,
  precisionBarMet: boolean,
  kind: AssociableGateKind,
): string {
  if (of <= 0) return "n/a";
  if (!precisionBarMet || !isPrecisionBearing(kind)) return `${n}/${of}`;
  return `${Math.floor((n / of) * 100)}%`;
}

/** `-30s` / `+157s` — the signed distance that won a gate its row. */
function signed(sec: number): string {
  return `${sec > 0 ? "+" : ""}${sec}s`;
}

/** A merge timestamp as local date + time, the way every other page shows one. */
function whenLabel(iso: string): string {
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
function utcTitle(iso: string): string {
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
function orDash(v: number | null | undefined, fmt: (n: number) => string): string {
  return v === null || v === undefined ? "—" : fmt(v);
}

/** A repo key shortened for a cell: a checkout path becomes its last segment. */
function shortRepo(repo: string): string {
  return repo.startsWith("/") ? (repo.split("/").at(-1) ?? repo) : repo;
}

/** One `.card` tile: a label, a big reading, and the population it is read over. */
function tile(label: string, big: string, small: string, alarm = false): HTMLElement {
  const card = el("div", { class: alarm ? "card pipe-alarm-card" : "card" });
  card.append(
    el("div", { class: "label" }, label),
    el("div", { class: alarm ? "big pipe-alarm" : "big" }, big),
    el("div", { class: "small" }, small),
  );
  return card;
}

/**
 * The standing compliance tiles — the round-6 target, read over the WINDOW.
 *
 * Deliberately not moved by the table's filters, and the note under them says
 * so. These are the audit's own numbers: the split-check tile in particular is
 * counted over sessions and over each session's whole merge history (a session
 * that reached its 2nd PR before the window still counts as having reached it),
 * which no client-side filter over the window's rows can reconstruct. A tile
 * that silently re-derived three of the four from filtered rows and took the
 * fourth from the server would be four numbers about three populations.
 */
function renderTiles(p: PipelinePayload): HTMLElement {
  const c = p.compliance;
  const met = p.precisionBarMet;
  // A WINDOW-LEVEL condition on top of the kind check, and both coverage tiles
  // need their own: a percentage over a window that reaches back past the day its
  // rule was written is a claim about merges that could not have obeyed it.
  //
  // The campaign line has its own, LATER boundary. A window reaching past it has
  // a campaign-gate DENOMINATOR that is partly unmeasurable: those merges were
  // made when the compressed phrase did not exist, so their absence is NO DATA
  // rather than a violation — the same fact a pre-phrase card renders as "no
  // data" instead of 0-of-N. Measured on the real corpus, a default 14-day window
  // puts 85 of its 96 landed campaign merges before that boundary.
  const campaignLineMeasurable = p.since >= p.campaignPhraseStandardized;
  // The split check's boundary is the EARLIER, general one: the phrase was
  // standardized on `rulesStandardized`, and a session that ran before it is NO
  // DATA about a rule that did not exist. On today's default 14-day window this
  // is false, which is why that tile reads as a count.
  const splitCheckMeasurable = p.since >= p.rulesStandardized;
  const cards = el("div", { class: "cards" });
  cards.append(
    tile(
      "Merges landed",
      String(c.landed),
      `${c.merges} in window · ${c.mergeUnconfirmed} unconfirmed · ` +
        `${c.composedUnconfirmed} composed only`,
    ),
    // Each coverage tile names the gate kind its numerator is counted over and
    // `coverageBig` checks it against `PRECISION_BEARING_GATE_KINDS`, whose header
    // is the one account of what that list holds and why. `gate-campaign` is NOT
    // in it — no measured population — so this tile is a count today whatever the
    // window is; the boundary condition rides along because it is the reason the
    // caveat sentence below prints, and because it must already be in place on the
    // day a real campaign-line population is measured.
    tile(
      "Campaign gate line",
      coverageBig(
        c.campaignGateStated,
        c.campaignLanded,
        met && campaignLineMeasurable,
        "gate-campaign",
      ),
      c.campaignLanded
        ? `${c.campaignGateStated} of ${c.campaignLanded} landed campaign merges` +
          (campaignLineMeasurable
            ? ""
            : ` · no data before ${p.campaignPhraseStandardizedDate}`)
        : "no campaign merges in this window",
    ),
    tile(
      "Split check by the 2nd PR",
      coverageBig(
        c.sessionsWithSplitCheck,
        c.sessionsPast2ndPR,
        met && splitCheckMeasurable,
        "gate-split-check",
      ),
      c.sessionsPast2ndPR
        ? `${c.sessionsWithSplitCheck} of ${c.sessionsPast2ndPR} sessions past a 2nd PR` +
          (splitCheckMeasurable ? "" : ` · no data before ${p.rulesStandardizedDate}`)
        : "no session reached a 2nd PR",
    ),
    // A COUNT, always, and never gated by the precision bar: this is the alarm
    // the audits exist to raise, and an alarm behind a measurement of its own
    // precision is an alarm that has been turned off.
    tile(
      "Silently unreviewed",
      String(c.silentUnreviewed),
      c.silentUnreviewed
        ? `of ${c.landed} landed — no verdict AND no floor stated`
        : `none of ${c.landed} landed merges`,
      c.silentUnreviewed > 0,
    ),
  );
  return cards;
}

/**
 * The id a filter select carries, so `paint()` can put the reader's focus back on
 * the control they just used — see the focus/scroll restore in `renderPipelinePage`.
 */
export const filterSelectId = (key: keyof MergeFilters): string => `pipe-filter-${key}`;

/**
 * Repo options, labelled by last path segment — DISAMBIGUATED when two checkouts
 * share one. `~/source/private/muninn` and `~/source/work/muninn` both read
 * "muninn", which is two identical-looking options that filter to different rows;
 * a colliding label takes its parent segment too ("private/muninn"). The full key
 * is on the option's tooltip either way, and the list is sorted by what the reader
 * sees rather than by the path behind it.
 */
export function repoOptions(repos: string[]): { value: string; label: string }[] {
  const seen = new Map<string, number>();
  for (const r of repos) seen.set(shortRepo(r), (seen.get(shortRepo(r)) ?? 0) + 1);
  return repos
    .map((value) => {
      const base = shortRepo(value);
      if ((seen.get(base) ?? 0) < 2) return { value, label: base };
      const parent = value.split("/").filter(Boolean).at(-2);
      return { value, label: parent ? `${parent}/${base}` : base };
    })
    .sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value));
}

/** What each `PipelineMerge.mode` reads as in the filter bar. */
const MODE_LABELS: Record<string, string> = {
  campaign: "Campaign only",
  "ad-hoc": "Ad-hoc only",
};

/** The filter bar: host, repo and mode, over the merges the window returned. */
function renderFilters(
  merges: PipelineMerge[],
  filters: MergeFilters,
  onChange: () => void,
): HTMLElement {
  const bar = el("div", { class: "pipe-filters" });
  const distinct = (pick: (m: PipelineMerge) => string) =>
    [...new Set(merges.map(pick))].filter(Boolean).sort();

  const select = (
    key: keyof MergeFilters,
    allLabel: string,
    options: { value: string; label: string }[],
  ): void => {
    const sel = el("select", { "aria-label": allLabel, id: filterSelectId(key) });
    sel.append(el("option", { value: "" }, allLabel));
    for (const o of options) {
      const opt = el("option", { value: o.value, title: o.value }, o.label);
      if (o.value === filters[key]) opt.setAttribute("selected", "selected");
      sel.append(opt);
    }
    // The value has to be set after the options exist; `selected` alone is the
    // DEFAULT selection, which a reader's own later choice would not survive.
    sel.value = filters[key];
    sel.onchange = () => {
      filters[key] = sel.value;
      onChange();
    };
    bar.append(sel);
  };

  select(
    "host",
    "All hosts",
    distinct((m) => m.host).map((h) => ({ value: h, label: h })),
  );
  select("repo", "All repos", repoOptions(distinct((m) => m.repo)));
  // Mode is offered from the window's OWN rows like the two beside it, rather
  // than from a hardcoded pair. A static list is what let `mode` be left out of
  // the stale-filter prune in `load()`: with all three selects derived from the
  // payload, all three prune for the same reason and by the same rule.
  select(
    "mode",
    "Campaign + ad-hoc",
    distinct((m) => m.mode).map((v) => ({ value: v, label: MODE_LABELS[v] ?? v })),
  );
  return bar;
}

/** The floor cell: both facts, never one standing in for the other. */
function floorCell(m: PipelineMerge): HTMLElement {
  const gate = m.gates["gate-review-floor"];
  const campaign = m.gates["gate-campaign"];
  const trivial = m.gates["triviality"];
  const parts: string[] = [];
  // The campaign line carries its distance like every other gate cell on the row.
  // It was the one cell printing a bare word, which read as a weaker fact than
  // the "yes (-30s)" beside it when it is the same fact stated in one line.
  const byCampaign = m.floorStatedBy === "campaign";
  if (byCampaign) parts.push(campaign ? `campaign (${signed(campaign.deltaSec)})` : "campaign");
  else if (gate) parts.push(`${GATE_MARKS.present} (${signed(gate.deltaSec)})`);
  // A stated triviality is the floor's own exemption and a separate statement —
  // a merge can carry both, and the report prints both.
  if (trivial) parts.push(GATE_MARKS.exempt);
  const cell = el("td", {}, parts.length ? parts.join(" + ") : GATE_MARKS.absent);
  // The tooltip quotes THE LINE THIS CELL NAMES. Falling through to the triviality
  // quote under a "campaign" label would put one gate's words behind another's,
  // which is the one thing a cell whose whole job is evidence must not do.
  const quote = byCampaign ? campaign?.quote : (gate?.quote ?? trivial?.quote);
  if (quote) cell.title = quote;
  return cell;
}

/** A gate cell for one kind: the mark, the signed delta, the quote in the tooltip. */
function gateCell(m: PipelineMerge, kind: AssociableGateKind): HTMLElement {
  const g = m.gates[kind];
  const cell = el("td", {}, g ? `${GATE_MARKS.present} (${signed(g.deltaSec)})` : GATE_MARKS.absent);
  if (g) cell.title = g.quote;
  return cell;
}

/** The reviews cell — the same sentence the markdown report writes. */
function reviewsLabel(m: PipelineMerge): string {
  const r = m.review;
  if (!r.verdicts && !r.launchedNoVerdict && r.typed) {
    return `/code-review typed (${r.typedDeltaSec}s)`;
  }
  return (
    `${r.verdicts} verdict${r.verdicts === 1 ? "" : "s"}` +
    (r.launchedNoVerdict ? `, ${r.launchedNoVerdict} no verdict` : "") +
    (r.verdicts && r.empirical ? ", empirical" : "") +
    (r.typed ? ", /code-review typed" : "")
  );
}

/**
 * EVIDENCE TABLE A, live: one row per merge, newest first, every gate carrying
 * the distance that won it. Rows open the session they were merged from.
 */
function renderMergesTable(rows: PipelineMerge[], filters: MergeFilters, onClear: () => void): HTMLElement {
  const panel = el("div", { class: "panel" });
  panel.append(el("h2", {}, `Merges (${rows.length})`));
  if (!rows.length) {
    const empty = el(
      "div",
      { class: "pipe-empty muted" },
      anyFilterSet(filters)
        ? "No merges match the active filters."
        : "No merges in this window.",
    );
    // "No merges" is a false statement when a repo filter is hiding forty of
    // them — the same rule the search palette's empty state follows.
    if (anyFilterSet(filters)) {
      const btn = el("button", { class: "show-more", type: "button" }, "Clear filters");
      btn.onclick = onClear;
      empty.append(" ", btn);
    }
    panel.append(empty);
    return panel;
  }

  const table = el("table", { class: "pipe-table" });
  const head = el("tr");
  for (const [label, cls] of [
    ["When", ""],
    ["Repo", ""],
    ["PR", "num"],
    ["State", ""],
    ["Mode", ""],
    ["Gate: floor", ""],
    ["Gate: split", ""],
    ["Reviews", ""],
    ["Session", ""],
  ] as [string, string][]) {
    head.append(el("th", cls ? { class: cls } : {}, label));
  }
  table.append(el("thead", {}, head));

  const body = el("tbody");
  for (const m of rows) {
    const tr = el("tr", m.silentUnreviewed ? { class: "pipe-alarm-row" } : {});
    const state = el("td", {}, m.state);
    if (m.silentUnreviewed) {
      state.append(el("span", { class: "pipe-alarm", title: "Silently unreviewed" }, " ⚠︎"));
    }
    tr.append(
      // LOCAL on the face, UTC in the tooltip — see `utcTitle`: the CLI report
      // prints the same merge in UTC, and without this the two read as a
      // two-hour disagreement about when it landed.
      el("td", { class: "pipe-when", title: utcTitle(m.timestamp) }, whenLabel(m.timestamp)),
      el("td", { title: m.repo }, shortRepo(m.repo)),
      el("td", { class: "num" }, m.prNumber === null ? GATE_MARKS.absent : `#${m.prNumber}`),
      state,
      el(
        "td",
        {},
        m.mode + (m.campaignIndex === null ? "" : ` ${m.campaignIndex}`),
      ),
      floorCell(m),
      gateCell(m, "gate-split-check"),
      el("td", { class: "pipe-reviews" }, reviewsLabel(m)),
      el(
        "td",
        {
          class: "muted",
          title: (m.sessionTitle ?? "") + (m.ciPaused ? " · CI paused" : ""),
        },
        `${m.sessionId ? m.sessionId.slice(0, 8) : GATE_MARKS.absent} #${m.indexInSession}`,
      ),
    );
    if (m.sessionId) {
      tr.onclick = () => {
        // A whole-row click target and a cell full of quoted evidence are in
        // tension: selecting a PR number or a repo path ends in a mouseup inside
        // the row, and the page navigated away with the selection still on screen.
        // A non-empty selection means the gesture was a drag, not a click.
        if (globalThis.getSelection?.()?.isCollapsed === false) return;
        location.hash = "#/session/" + encodeURIComponent(m.sessionId!);
      };
    } else {
      tr.classList.add("pipe-row-dead");
    }
    body.append(tr);
  }
  table.append(body);
  panel.append(el("div", { class: "pipe-scroll" }, table));
  return panel;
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

function renderCampaignCard(
  c: PipelineCampaign,
  phraseDate: string,
  filtered: boolean,
): HTMLElement {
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
    stat("Split check", `${c.splitCheckStated}/${c.merges}`),
    stat("Findings", String(c.findings)),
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
  // WHOLE-SESSION NUMBERS, said whenever a filter is narrowing. Reproduced with
  // repo=huginn on the 90-day corpus: the table dropped to one row while this
  // card still read "PRs landed 6 · Silently unreviewed 2" — six merges across
  // three repos, of which the reader could see one. The card is not re-derived
  // from the filtered rows because it cannot be: `findings`, `closingGate` and
  // the spend are session facts the ledger aggregates server-side, so a card
  // built half from filtered rows and half from the payload would be one card
  // about two populations. It says which one it is instead.
  if (filtered) {
    panel.append(
      el(
        "div",
        { class: "pipe-note-line muted" },
        "Whole-session numbers — a campaign is a session, so these are not narrowed " +
          "by the filters above. The table is.",
      ),
    );
  }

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

/** The campaign section: one card per campaign session left by the filters. */
function renderCampaigns(
  campaigns: PipelineCampaign[],
  phraseDate: string,
  filtered: boolean,
): HTMLElement {
  // Likewise unclassed: the section's spacing is `.pipe-section`'s and each
  // card is its own `.panel`, so this wrapper had a name and no rule.
  const wrap = el("div", {});
  wrap.append(el("h2", { class: "pipe-section" }, `Campaigns (${campaigns.length})`));
  if (!campaigns.length) {
    wrap.append(
      // NOT `pipe-camp`, though the phone sheet's full-bleed exclusion would
      // read as an argument for it: that class means "a campaign card is on
      // the page" and the suite counts it as one. So this note bleeds on a
      // phone while the cards it stands in for do not — which is right anyway,
      // a page-level note is not an item in a list of none.
      el("div", { class: "panel muted" }, "No campaign sessions match this window and filters."),
    );
    return wrap;
  }
  for (const c of campaigns) wrap.append(renderCampaignCard(c, phraseDate, filtered));
  return wrap;
}

/**
 * The window bar. A window change is a REFETCH (the route does the windowing,
 * and `indexInSession` and the split-check denominator are computed from each
 * session's whole history server-side), so it cannot be a client-side filter
 * the way host/repo/mode are.
 */
function renderWindowSeg(days: number, onPick: (d: number) => void): HTMLElement {
  const seg = el("div", { class: "seg" });
  for (const d of PIPELINE_WINDOWS) {
    const b = el("button", d === days ? { class: "active" } : {}, `${d}d`);
    b.onclick = () => onPick(d);
    seg.append(b);
  }
  return seg;
}

/** The line under the title: what the window is, and every caveat that applies. */
function renderNote(p: PipelinePayload): HTMLElement {
  const note = el("div", { class: "pipe-note muted" });
  // The LOCAL date, like every other date on this dashboard. Sliced off the UTC
  // instant it printed the previous day for any reader east of UTC — a 7-day
  // window opening at Oslo midnight is `…T22:00:00Z` on the day before.
  note.append(
    `Since ${ymd(new Date(p.since))} · gates associated within ±${p.windowSec}s of the merge ` +
      `(after the merge counts ${p.afterPenalty}× its distance) · generated ` +
      `${whenLabel(p.generatedAt)}. The tiles above are the window's own numbers — ` +
      `the filters below narrow the table, and which campaign cards are shown, ` +
      `but never the numbers on a card or a tile.`,
  );
  if (!p.precisionBarMet) {
    note.append(
      el(
        "div",
        { class: "pipe-note-line" },
        "Coverage tiles show counts, not percentages: gate-event precision has not " +
          "been measured against the ≥95% bar yet. The silently-unreviewed alarm is a " +
          "count either way.",
      ),
    );
  }
  if (p.preStandardization) {
    note.append(
      el(
        "div",
        { class: "warn" },
        `This window reaches back past ${p.rulesStandardizedDate}, when these gate phrases ` +
          "were standardized. Merges before that date are scored against rules that did " +
          "not exist yet.",
      ),
    );
  }
  // A ledger built from rows an OLDER extractor wrote renders byte-identically
  // to a rebuilt one — that is exactly why the stamp is now read and shown. The
  // sentence is the server's, never re-phrased here.
  if (p.markersVersionCaveat) {
    note.append(el("div", { class: "warn" }, p.markersVersionCaveat));
  }
  note.append(el("div", { class: "pipe-note-line" }, p.confirmCaveat));
  return note;
}

/**
 * Render the Pipeline page into `mount`.
 *
 * `stale()` is the entry point's route guard: this awaits a fetch before its
 * single `replaceChildren`, so a reader who navigated away in the meantime must
 * not have this page painted over whatever they went to.
 */
export async function renderPipelinePage(
  mount: HTMLElement,
  stale: () => boolean = () => false,
): Promise<void> {
  let days = loadPipelineDays();
  // Filters start clear on every visit. They are derived from the window's own
  // rows, so a remembered `repo=muninn` on a window with no muninn merges would
  // greet the reader with an empty table and a control that looks unset.
  const filters: MergeFilters = { ...NO_FILTERS };
  // Latest-issued-wins across window clicks, on top of the route guard: two
  // rapid clicks can resolve out of order, and the older answer must not paint
  // under the newer window's active button.
  let req = 0;

  const page = el("div", {});
  const back = el("a", { class: "back" }, "← All projects");
  back.onclick = () => {
    location.hash = "";
  };

  const paint = (p: PipelinePayload) => {
    const rows = filterMerges(p.merges, filters);
    const sessions = new Set(rows.map((m) => m.sessionId));
    // "Ad-hoc only" means ad-hoc only, cards included. Session membership alone
    // was not enough: `mode` is a per-MERGE fact, so a campaign session with one
    // merge the extractor scored ad-hoc kept its card under the filter that asked
    // for everything except campaigns.
    const campaigns =
      filters.mode === "ad-hoc" ? [] : p.campaigns.filter((c) => sessions.has(c.sessionId));
    const clear = () => {
      Object.assign(filters, NO_FILTERS);
      paint(p);
    };
    // The reader's place in the page, across a full rebuild: the select they are
    // using (a change event leaves it focused — and on a keyboard it is where the
    // next arrow-key press goes) and how far right the merges table was scrolled.
    const focusedId = (document.activeElement as HTMLElement | null)?.id ?? "";
    const scrollLeft = page.querySelector(".pipe-scroll")?.scrollLeft ?? 0;
    page.replaceChildren(
      back,
      el("h1", { class: "pipe-h1" }, "Shipping pipeline"),
      el(
        "div",
        { class: "pipe-controls" },
        renderWindowSeg(days, (d) => {
          if (d === days) return;
          days = d;
          writePref(PIPELINE_DAYS_KEY, String(d));
          void load();
        }),
        renderFilters(p.merges, filters, () => paint(p)),
      ),
      renderTiles(p),
      renderNote(p),
      renderMergesTable(rows, filters, clear),
      renderCampaigns(campaigns, p.campaignPhraseStandardizedDate, anyFilterSet(filters)),
    );
    // Only this page's own controls are re-focused, and by a KNOWN id rather
    // than by echoing back whatever was focused — the ids are literals here, so
    // nothing from the payload reaches a selector.
    const refocus = (Object.keys(filters) as (keyof MergeFilters)[]).find(
      (k) => filterSelectId(k) === focusedId,
    );
    if (refocus) page.querySelector<HTMLElement>(`#${filterSelectId(refocus)}`)?.focus();
    const scroller = page.querySelector(".pipe-scroll");
    if (scroller && scrollLeft) scroller.scrollLeft = scrollLeft;
  };

  const load = async (): Promise<void> => {
    const mine = ++req;
    mount.replaceChildren(el("div", { class: "loading" }, "Loading pipeline…"));
    let p: PipelinePayload;
    try {
      p = await getJSON<PipelinePayload>(`/api/pipeline?days=${days}`);
    } catch (e) {
      if (stale() || mine !== req) return;
      mount.replaceChildren(el("div", { class: "warn" }, `Error: ${errorText(e)}`));
      return;
    }
    if (stale() || mine !== req) return;
    // A filter set on the OLD window may name a host or a repo the new one has
    // never heard of. Keeping it would narrow the table to nothing while its
    // own select — whose options come from the new payload — reads "All hosts":
    // a page that disagrees with its own controls, and permanently, since the
    // reader cannot clear a filter the control does not show. Measured on the
    // real corpus at 14d → 7d.
    // ALL THREE, not two: a 7-day window with no campaign merges in it left
    // `mode=campaign` set behind a select rebuilt from the new payload, which is
    // the same unclearable state for the same reason.
    const hosts = new Set(p.merges.map((m) => m.host));
    const repos = new Set(p.merges.map((m) => m.repo));
    const modes = new Set<string>(p.merges.map((m) => m.mode));
    if (filters.host && !hosts.has(filters.host)) filters.host = "";
    if (filters.repo && !repos.has(filters.repo)) filters.repo = "";
    if (filters.mode && !modes.has(filters.mode)) filters.mode = "";
    paint(p);
    mount.replaceChildren(page);
  };

  await load();
}
