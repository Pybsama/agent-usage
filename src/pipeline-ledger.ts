// The shipping-pipeline LEDGER: what the marker events of src/pipeline-markers.ts
// mean once they are put next to each other.
//
// The extractor records atomic, order-independent facts ("this entry contains
// this marker"). Everything relational is deliberately deferred to here: which
// gate belongs to which merge, whether a gate is ABSENT, campaign vs ad-hoc,
// composed-but-never-merged, reviewed vs launched-and-crashed. This module is
// the one place those rules live, and it is PURE — it takes rows and returns a
// ledger, so the association rule can be tested against fixtures without a
// database, a filesystem or a clock.
//
// WHY NOT A SQL VIEW. The plan asked for views. Two of the three rules are
// views and live in `SCHEMA` (`pipeline_merge_event`, `pipeline_gate_event` —
// the merge-ok join and the noise defense). The third is not expressible: the
// gate association is a GLOBAL nearest-first assignment with a direction-weighted
// cost, in which each gate event is consumed by at most one merge and each merge
// takes at most one gate per kind. A correlated subquery cannot express
// consumption, and a per-merge "nearest gate" without it swaps the gates of two
// merges 90 seconds apart — measured on a real session, see
// `PIPELINE_ASSOC_MEASURED` case (2). So the SQL half selects the rows and this
// half assigns them.

/**
 * THE ASSOCIATION WINDOW, in seconds, calibrated 2026-08-07 against the
 * production corpus over 2026-07-30 → 2026-08-07: 91 deduplicated merges in 43
 * sessions carrying 89 before-the-merge and 21 after-the-merge gate events.
 *
 * Both the size and the direction weighting below are measured, not chosen:
 *
 * (1) SIZE — the per-merge gate classification is FLAT from 600 s to 3600 s
 *     (38 merges with a review floor, 41 with a split check, at every W in
 *     between). It is still climbing below 600 s (34/34 at 300 s) and does not
 *     move again until 7200 s. The reason is a bimodal gap: the furthest gate
 *     that changes a merge's classification sits at 452 s, and the next
 *     candidate on either side is at 3775 s. 1200 s is the middle of that empty
 *     band on a log scale, so it is the setting least sensitive to the corpus
 *     growing in either direction.
 *
 * (2) DIRECTION — the mandated shape is "state the gate, then merge", and the
 *     corpus agrees: 81% of gate events PRECEDE their nearest merge. But the
 *     closing summary restates them AFTER the merge tool call in the other 19%,
 *     so the window has to be two-directional, and an after-the-merge gate is
 *     structurally FURTHER from its own merge (median 157 s) than a before-the-
 *     merge one (median 27 s). Two real sessions pin the weight from both sides:
 *       * session f04e659e merged muninn#408 and mimir#1 53 s apart, with each
 *         merge's gate stated in the gap. Unweighted |Δ| gives the "session's
 *         2nd PR" line to #408 (+21 s) instead of mimir#1 (−31 s) and the two
 *         merges end up with each other's gates. Correct only if k > 1.41.
 *       * session efb4704d states #405's closing review floor 53 s after that
 *         merge and 649 s before the next one; a strict before-the-merge
 *         preference gives it to the wrong merge. Correct only if k < 12.2.
 *     k = 2 sits inside (1.41, 12.2) and reads as one sentence: a gate stated
 *     after the merge counts as twice as far away as one stated before it.
 *
 * The penalty applies to the WINDOW as well as to the ranking, so the effective
 * after-the-merge window is `PIPELINE_ASSOC_WINDOW_SEC / PIPELINE_AFTER_PENALTY`
 * = 600 s. Nothing is lost by that: the furthest after-the-merge gate that
 * changes a classification is at 230 s.
 */
export const PIPELINE_ASSOC_WINDOW_SEC = 1200;

/** See `PIPELINE_ASSOC_WINDOW_SEC` (2) — the direction weight, measured. */
export const PIPELINE_AFTER_PENALTY = 2;

/**
 * The corpus the two constants above were calibrated on, so a re-measurement has
 * one date to compare against — the same convention as
 * `PIPELINE_CORPUS_MEASURED` in the extractor.
 *
 * Three further facts measured in the same pass, each of which decided a rule
 * in this file rather than a number:
 *
 * - A gate event NEVER shares a transcript entry with a merge event: 0 of 2,918
 *   rows. The plan's "prefer the same assistant turn" tie-break is therefore
 *   inoperable on the stored columns (the CLI writes one entry per content
 *   block, and `pipeline_event` carries no message id) — and unnecessary, since
 *   same-turn events are seconds apart and already win on distance.
 * - The session-id fallback the plan held in reserve is NOT needed. Of the 623
 *   in-window events that have a `message_text` row for the same uuid, 0 carry a
 *   divergent session id; and of the 53 merges with no in-session review-floor
 *   gate, exactly 1 has a same-host gate in another session within the window —
 *   a different project 989 s away, i.e. a coincidence the fallback would turn
 *   into a false "covered". Session id stays the join key.
 * - 216 review launches in the window resolve to 213 `agent_links` rows and 204
 *   `review_run` verdicts. The 12 launches with no verdict are the
 *   "launched, no verdict" state below; orphan verdicts (a run with no linkable
 *   launch) are 0 today, and are still handled, because that is the direction in
 *   which losing a review would understate the alarm.
 */
export const PIPELINE_ASSOC_MEASURED = "2026-08-07";

/**
 * The skill span that means "this session is running a campaign", used as the
 * FALLBACK for `mode` when no `gate-campaign` line was associated. The marker is
 * primary because a skill span closes at the next real user turn while a
 * campaign runs for hours — so the span proves a campaign started and says
 * nothing about how far it reached.
 */
export const CAMPAIGN_SKILL = "fable-orchestrate";

/**
 * THE TYPED-REVIEW WINDOW, in seconds — how long before a merge a typed
 * `/code-review` still counts as that merge's review. Before the merge ONLY: a
 * review typed after a merge reviewed the next thing, not the one that landed.
 *
 * A separate constant from `PIPELINE_ASSOC_WINDOW_SEC`, because the two measure
 * different objects. A gate is a LINE stated next to the merge (median 27 s
 * before it). A typed `/code-review` is an agent RUN: the user types it, it
 * takes minutes, its findings are then applied, and only then does the merge
 * happen. Measured over the whole local corpus — 43 typed invocations, 42 with a
 * later merge in the same session — the six current-era ones sit 720, 911, 933,
 * 948, 1216 and 2291 s before their merge, so the gate's 1200 s window drops two
 * of them (claude-usage #50 and #49, both merges that WERE reviewed).
 *
 * SIZE, measured the same way the gate window was: over 2026-07-30 → 2026-08-07
 * the number of merges that get a typed review is 5 at 1200 s, 6 at 1800 s, and
 * then FLAT at 7 from 2400 s all the way to 5400 s. The whole-corpus deltas say
 * where the next move is: 2836, 3335, 3505 and 3573 s, and then a jump to 5483 s
 * and beyond — a review typed one day and the PR merged the next, which is not
 * the same review. 3600 s sits inside the plateau and below that jump, and reads
 * as one sentence: a review typed within the hour before a merge is that merge's
 * review.
 *
 * Association is still per merge and consuming, so a wider window cannot spread
 * one typed review across a session — it can only reach further back for the one
 * merge that has no nearer candidate.
 */
export const PIPELINE_REVIEW_TYPED_WINDOW_SEC = 3600;

/**
 * How far back the ledger looks when no window is given — shared by
 * `report --pipeline` and `GET /api/pipeline` so the CLI and the API cannot
 * default to two different reports.
 *
 * 14 days rather than "everything": the ledger audits the CURRENT pipeline,
 * whose gate phrases were standardized in the round-5 fixes, and a report
 * reaching further back would measure the extractor against sessions that
 * predate the rules it looks for.
 */
export const PIPELINE_DEFAULT_DAYS = 14;

/**
 * The furthest back a `?days=` may reach, and why it is not a year.
 *
 * The ledger scores sessions against the gate phrases the round-5 fixes
 * standardized. Reaching further back does not measure compliance, it measures
 * how many sessions predate the rules: `?days=365` on the production corpus
 * reported 666 "silently unreviewed" merges, essentially all of them from before
 * any of these phrases were mandated. 90 days is a quarter — long enough for any
 * real audit question, short enough that the number stays about the current
 * pipeline. A window that still reaches past `PIPELINE_RULES_STANDARDIZED`
 * carries `preStandardization` in the payload rather than being refused.
 */
export const PIPELINE_MAX_DAYS = 90;

/**
 * When the gate phrases this ledger looks for became the mandated ones. Merges
 * before it are scored against rules that did not exist when they happened, so
 * every surface that can reach past it says so.
 */
export const PIPELINE_RULES_STANDARDIZED = "2026-07-30";

/** The gate kinds this ledger associates with a merge, in report order. */
export const ASSOCIABLE_GATE_KINDS = [
  "gate-review-floor",
  "gate-split-check",
  "gate-campaign",
  "gate-closing",
  "triviality",
  "ceremony-check",
] as const;

export type AssociableGateKind = (typeof ASSOCIABLE_GATE_KINDS)[number];

/** One row of `pipeline_merge_event` / `pipeline_gate_event`, as read. */
export interface LedgerEvent {
  host: string;
  sessionId: string | null;
  uuid: string;
  toolUseId: string;
  seq: number;
  timestamp: string;
  project: string;
  kind: string;
  prNumber: number | null;
  repo: string | null;
  quote: string;
  /** `pipeline_merge_event.merge_ok` — 0/1 as SQLite stores it. */
  mergeOk?: number;
}

/** A reviewer launch joined through `agent_links` to its verdict, if any. */
export interface LedgerReview {
  /** The launching `review-launch` event's tool_use_id; "" for an orphan run. */
  toolUseId: string;
  sessionId: string | null;
  /** The launch's own timestamp, or the verdict's for an orphan run. */
  timestamp: string;
  /** The PR the launch prompt named (`#N`), or null when it named none. */
  prNumber: number | null;
  agentId: string | null;
  /** Null when the launch produced no verdict — see `ReviewState`. */
  findingsCount: number | null;
  empirical: boolean;
  verdictQuote: string;
  /** Whether a `review_run` row exists at all. False = crashed / 529'd. */
  hasVerdict: boolean;
}

/** A `merge_confirm` row, keyed the same way the table is. */
export interface LedgerConfirm {
  project: string;
  prNumber: number;
  sha: string;
  subject: string;
  confirmedAt: string;
}

/** Everything the ledger is built from. Rows in, ledger out; no I/O. */
export interface LedgerInput {
  merges: LedgerEvent[];
  gates: LedgerEvent[];
  /** `review-typed` events — the typed `/code-review`, associated like a gate. */
  reviewTyped: LedgerEvent[];
  reviews: LedgerReview[];
  confirms: LedgerConfirm[];
  /** Sessions with a fable-orchestrate skill span — the campaign fallback. */
  campaignSessions: Set<string>;
  /**
   * Repo key → the key it is an ALIAS of, from `config.repoPaths`. One real
   * merge is routinely recorded under two keys — `gh pr merge 313 --repo
   * example-org/meadow-e2e-tests` in one Bash block and the squash message composed
   * in `/Users/rune/source/acme/meadow-e2e-tests` in another — and keying on the
   * raw string then splits it into two rows, one of which holds all the gates
   * and the other none. Applied before ANY keying, including `merge_confirm`'s.
   */
  repoAliases?: Map<string, string>;
  /** session_id -> harvested title, for the report's session column. */
  sessionTitles?: Map<string, string>;
  /** Merges before this instant are context only and are not reported. */
  sinceIso?: string;
}

/**
 * How a merge ended up in the ledger, and how sure we are that it landed.
 *
 * `merged` — a `gh pr merge` whose own tool_use_id got a non-error result, or a
 *   composition whose subject is in the repo's git history.
 * `merge-unconfirmed` — the command ran, no result was paired with it and git
 *   confirms nothing. Usually the command and its result fell either side of a
 *   scan increment; occasionally the merge really did fail.
 * `composed-unconfirmed` — a squash message was composed and nothing else. Never
 *   rendered as a merge: it is either a UI merge this box cannot see or an
 *   abandoned PR, and the two are only told apart by `merge_confirm`.
 */
export type MergeState = "merged" | "merge-unconfirmed" | "composed-unconfirmed";

/** An associated gate, with the signed distance that won it. */
export interface AssociatedGate {
  kind: AssociableGateKind;
  quote: string;
  /** Gate timestamp minus merge timestamp, in seconds. Negative = stated first. */
  deltaSec: number;
  /** The campaign INDEX for `gate-campaign` (from "PR 3/6"), else null. */
  campaignIndex: number | null;
}

/** What is known about the reviews aimed at one merge. */
export interface ReviewState {
  /** Verdicts that actually landed — the only positive evidence of a review. */
  verdicts: number;
  /** Launches with no verdict: crashed, 529'd, or still running. NOT reviewed. */
  launchedNoVerdict: number;
  /** Total findings across the verdicts (null-count verdicts contribute 0). */
  findings: number;
  /** Whether any verdict claimed the mandated empirical pass. */
  empirical: boolean;
  /**
   * A typed `/code-review` was ASSOCIATED WITH THIS MERGE — counts as reviewed.
   *
   * Per merge, never per session. A session fact here would mean one typed
   * review at 09:00 clears the alarm on every merge of the day, which is
   * precisely the silence the floor exists to catch; the event carries a
   * timestamp and is associated and consumed like a gate.
   */
  typed: boolean;
  /** The typed review's distance from the merge, in seconds (always ≤ 0). */
  typedDeltaSec: number | null;
}

/** One row of the ledger: a merge, and everything the pipeline said around it. */
export interface PipelineMerge {
  /** The repo key: an owner/repo coordinate, or a normalized checkout path. */
  repo: string;
  prNumber: number | null;
  sessionId: string | null;
  sessionTitle: string | null;
  host: string;
  project: string;
  timestamp: string;
  /** Which marker kind this row was built from (the precedence winner). */
  via: "merge-cmd" | "squash-composed";
  state: MergeState;
  /** Present when git confirmed the PR number in the repo's history. */
  confirm: LedgerConfirm | null;
  mode: "campaign" | "ad-hoc";
  /** "PR 3/6" from an associated campaign gate — an INDEX, never a PR number. */
  campaignIndex: number | null;
  gates: Partial<Record<AssociableGateKind, AssociatedGate>>;
  /**
   * HOW the review floor was stated for this merge, or null for not at all.
   *
   * `floor` — the long form, a `review floor:` line.
   * `campaign` — the MANDATED COMPRESSED campaign line, which states the
   *   mechanism inside itself ("campaign gate PR 3/6: reviewed by …"). It is
   *   the sanctioned shape for a campaign merge, so scoring it "floor not
   *   stated" would mark every compliant campaign merge a violation and fire
   *   the alarm on any of them whose reviewer crashed.
   * `skip` — a stated triviality ("review skipped: docs-only"), the floor's own
   *   exemption, which is a decision and not a silence.
   */
  floorStatedBy: "floor" | "campaign" | "skip" | null;
  /** A session-level fact, not an associated one — see `buildPipelineLedger`. */
  ciPaused: boolean;
  review: ReviewState;
  /** A verdict landed, or a typed /code-review was associated with this merge. */
  reviewed: boolean;
  /** Landed with no review evidence and no stated exemption. */
  unreviewed: boolean;
  /**
   * `unreviewed` AND the review floor was never stated in any of its forms. The
   * alarm — and the only number here that must never be wrong in the quiet
   * direction, which is why every input to it is a per-merge association.
   */
  silentUnreviewed: boolean;
  /**
   * 1-based position of this merge within its session's WHOLE merge history, by
   * time — not within the report's window. "The session's 2nd PR" is what the
   * split check is triggered by, and a window-relative index made the same merge
   * the session's 6th under one `--since` and its 4th under another.
   */
  indexInSession: number;
}

/** One campaign's card: the merges of one fable-orchestrate session. */
export interface CampaignCard {
  sessionId: string;
  sessionTitle: string | null;
  project: string;
  startedAt: string;
  endedAt: string;
  merges: number;
  /** The highest "PR N/M" index and its stated total, when one was stated. */
  campaignIndex: number | null;
  campaignTotal: number | null;
  reviewFloorStated: number;
  splitCheckStated: number;
  reviewed: number;
  silentUnreviewed: number;
  closingGate: boolean;
  ciPaused: boolean;
}

/** The three compliance numbers the audit rounds were spent computing by hand. */
export interface PipelineCompliance {
  merges: number;
  /**
   * Merges the ledger knows landed — the DENOMINATOR for every review number
   * below it. A composition that was never confirmed and a merge whose result
   * was lost cannot be reviewed-or-not; counting them in the denominator
   * understated every review percentage by whatever share of the window they
   * happened to be.
   */
  landed: number;
  /** Same as `landed`; kept because callers and tests already read this name. */
  merged: number;
  mergeUnconfirmed: number;
  composedUnconfirmed: number;
  /** The floor stated in either of its forms — long, or the compressed campaign line. */
  reviewFloorStated: number;
  /** ...and the floor's stated EXEMPTION ("review skipped: docs-only"), separately. */
  reviewFloorSkipped: number;
  splitCheckStated: number;
  reviewed: number;
  unreviewed: number;
  silentUnreviewed: number;
  /** Sessions that reached a 2nd merge — the split check's countable trigger. */
  sessionsPast2ndPR: number;
  /** ...of which stated a split check at or after that 2nd merge. */
  sessionsWithSplitCheck: number;
}

export interface PipelineLedger {
  merges: PipelineMerge[];
  campaigns: CampaignCard[];
  compliance: PipelineCompliance;
  windowSec: number;
  afterPenalty: number;
}

/**
 * How a merge's gate/review classification reads in one cell of the report.
 * Exported so the CLI and (later) the dashboard cannot invent two vocabularies
 * for the same three states.
 */
export const GATE_MARKS = {
  present: "yes",
  absent: "—",
  exempt: "skip",
} as const;

const CAMPAIGN_TOTAL_RE = /\bPR\s*\d+\s*(?:\/|\s+of\s+)\s*(\d+)\b/i;

/**
 * A `--subject "…"` in a merge command's quote — the merge's own claim about
 * which commit it is about to write, and the only subject a `merge-cmd` row has.
 * Absent from two thirds of them (the subject is routinely a shell substitution
 * or read from a file), which is why the confirm rule below can only REQUIRE a
 * subject match when there is a subject to match.
 */
const MERGE_SUBJECT_FLAG_RE = /--subject[= ]\s*(?:"([^"]*)"|'([^']*)'|(\S+))/;

/**
 * Milliseconds of an ISO instant, or NaN. Every caller must check: a malformed
 * timestamp otherwise PASSES the window comparisons (every arithmetic
 * comparison against NaN is false, including the `> windowSec` rejection) and
 * then renders as `NaN s` in the report.
 */
const msOf = (iso: string) => Date.parse(iso);

/** Two ISO instants, in order, both parseable. */
const bothTimed = (a: number, b: number) => !Number.isNaN(a) && !Number.isNaN(b);

/**
 * A commit subject reduced to what two spellings of the same subject share:
 * whitespace collapsed, case folded. Nothing else — the `(#N)` suffix is part of
 * the identity (it is what the squash merge mints), and stripping punctuation
 * would let two different one-word subjects for the same PR number match.
 */
function normalizeSubject(s: string): string {
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * `config.repoPaths` as the ledger's ALIAS map: every key that names the same
 * checkout resolves to one canonical key.
 *
 * The corpus needs it because one real merge is recorded under two keys — `gh pr
 * merge 313 --repo example-org/meadow-e2e-tests` in one Bash block and the squash
 * message composed in `/Users/rune/source/acme/meadow-e2e-tests` in another. The
 * CHECKOUT PATH is the canonical side, because it is what the majority of rows
 * already carry and what `merge_confirm` scrapes.
 */
export function repoAliasMap(repoPaths?: Record<string, string>): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const [key, path] of Object.entries(repoPaths ?? {})) {
    const canonical = path.replace(/\/+$/, "");
    aliases.set(key, canonical);
    aliases.set(canonical, canonical);
  }
  return aliases;
}

/** One deduplicated merge: everything one PR's Bash blocks said about it. */
interface MergeRow {
  key: string;
  /** The precedence winner, for timestamp/host/project/session. */
  ev: LedgerEvent;
  /** The CANONICAL repo key — aliases resolved, one per Bash block. */
  repo: string;
  prNumber: number | null;
  mergeOk: boolean;
  /** The composed or announced subject, when the events carry one. */
  subject: string | null;
  via: "merge-cmd" | "squash-composed";
}

/**
 * The repo ONE Bash block was aimed at.
 *
 * A block that composes a squash message and runs `gh pr merge` in the same
 * command produces two events, and the extractor derived their `repo` columns by
 * two different rules — so one real merge could be recorded as two repos and
 * split into two ledger rows, one holding the verdicts and the other holding the
 * alarm. Measured on the production corpus: 27 (session, PR) groups disagreed,
 * among them session 05c4a046's mimir#3, whose SAME `tool_use_id` produced a
 * muninn row with a verdict and a mimir row with none.
 *
 * The rule is EXPLICIT-WINS: an event whose `repo` differs from the entry's own
 * `project` had a `-R` flag or a `cd` to read, and one that equals it may simply
 * have fallen back. The merge command is asked first, because its rule (the last
 * `cd` BEFORE the verb) is the one that describes where the merge ran.
 */
function blockRepo(cmd: LedgerEvent | undefined, comp: LedgerEvent | undefined): string {
  const explicit = [cmd, comp].find((e) => e && e.repo && e.repo !== e.project);
  if (explicit) return explicit.repo!;
  const any = cmd ?? comp!;
  return any.repo ?? any.project;
}

/**
 * Deduplicate the merge-shaped events of ONE session into one row per merge.
 *
 * TWO STAGES, and the order is the fix: `tool_use_id` FIRST, then (repo, PR).
 * Two events sharing a `tool_use_id` are two readings of ONE Bash block and
 * cannot be two merges whatever their columns say — so they are collapsed before
 * anything is keyed on a repo that one of them may have derived wrongly.
 *
 * PRECEDENCE across blocks, measured: the normal flow fires BOTH kinds for the
 * same PR — the squash message is composed onto the clipboard and the `gh pr
 * merge` that follows carries it as `--subject`. `merge-cmd` wins outright,
 * because it is the event that says a merge was ATTEMPTED; `squash-composed`
 * contributes a row only when its PR has no merge command in the session at all,
 * and that row can never be `merged` without a git confirmation. Facts are
 * UNIONED across the blocks that survive: a composition in one block and the
 * merge in the next is one merge with a subject and a result.
 *
 * A bare `gh pr merge` (current branch) carries no PR number, and two of them in
 * one session are two merges — so a null number keys on the block's own uuid
 * rather than collapsing them into one row.
 */
function dedupeMerges(evs: LedgerEvent[], canon: (repo: string) => string): MergeRow[] {
  const blocks = new Map<string, LedgerEvent[]>();
  for (const e of evs) {
    if (e.kind !== "merge-cmd" && e.kind !== "squash-composed") continue;
    // A prose-side row would carry no tool_use_id; these never do, but the
    // fallback keeps two such events from collapsing into one merge.
    const bk = e.toolUseId ? `id\x1f${e.toolUseId}` : `uuid\x1f${e.uuid}\x1f${e.seq}`;
    const list = blocks.get(bk);
    if (list) list.push(e);
    else blocks.set(bk, [e]);
  }

  const byKey = new Map<string, MergeRow>();
  for (const [bk, list] of blocks) {
    const cmd = list.find((e) => e.kind === "merge-cmd");
    const comp = list.find((e) => e.kind === "squash-composed");
    const ev = cmd ?? comp!;
    const repo = canon(blockRepo(cmd, comp));
    const prNumber = cmd?.prNumber ?? comp?.prNumber ?? null;
    const subjectFlag = cmd ? MERGE_SUBJECT_FLAG_RE.exec(cmd.quote) : null;
    const row: MergeRow = {
      key: `${repo}\x1f${prNumber ?? bk}`,
      ev,
      repo,
      prNumber,
      mergeOk: list.some((e) => !!e.mergeOk),
      subject: comp?.quote ?? subjectFlag?.[1] ?? subjectFlag?.[2] ?? subjectFlag?.[3] ?? null,
      via: cmd ? "merge-cmd" : "squash-composed",
    };
    const prev = byKey.get(row.key);
    if (!prev) {
      byKey.set(row.key, row);
      continue;
    }
    // A command beats a composition; between two commands the CONFIRMED one
    // wins, and otherwise the earlier one (already held) stays. The FACTS union
    // either way — the key is the same merge.
    const take =
      row.via === "merge-cmd" && (prev.via !== "merge-cmd" || (!prev.mergeOk && row.mergeOk));
    const winner = take ? row : prev;
    byKey.set(row.key, {
      ...winner,
      mergeOk: prev.mergeOk || row.mergeOk,
      subject: prev.subject ?? row.subject,
    });
  }
  // Deterministic order for everything downstream, including the exact
  // assignment's tie-break: time first, then the entry uuid. Two merges with the
  // SAME timestamp are real (PR #104 merged two in one second), and the gate-side
  // keys alone cannot tell them apart.
  return [...byKey.values()].sort(
    (a, b) => a.ev.timestamp.localeCompare(b.ev.timestamp) || a.ev.uuid.localeCompare(b.ev.uuid),
  );
}

/**
 * The direction-weighted cost of associating `gate` with a merge at `mergeMs`,
 * or null when it is outside the window. See `PIPELINE_ASSOC_WINDOW_SEC`.
 *
 * `beforeOnly` is what the typed-review association uses: a `/code-review` typed
 * AFTER a merge did not review it.
 */
function assocCost(
  gateMs: number,
  mergeMs: number,
  windowSec: number,
  afterPenalty: number,
  beforeOnly = false,
): { cost: number; deltaSec: number } | null {
  // NaN in, nothing out. Without this a malformed timestamp passes every
  // comparison below (all of them are false against NaN, including the
  // rejection) and renders as `NaN s` on a row that was never really scored.
  if (!bothTimed(gateMs, mergeMs)) return null;
  const deltaSec = (gateMs - mergeMs) / 1000;
  if (beforeOnly && deltaSec > 0) return null;
  const cost = deltaSec > 0 ? deltaSec * afterPenalty : -deltaSec;
  if (cost > windowSec) return null;
  return { cost, deltaSec };
}

/**
 * Above this many candidate events of one kind in one session, the exact
 * assignment falls back to the greedy walk. Chosen with room to spare: the
 * busiest session in the production corpus states 4 gates of a kind, so the DP
 * below runs at 2^4 states and the fallback has never been reached. It exists so
 * a pathological session degrades in cost rather than in memory.
 */
const EXACT_ASSIGN_MAX_EVENTS = 12;

/** One legal (merge, event) pairing and what it costs. */
interface AssocCandidate {
  merge: number;
  event: number;
  cost: number;
  deltaSec: number;
}

/**
 * THE ASSIGNMENT: which event of one kind goes to which merge, exactly.
 *
 * Each event is taken by at most one merge and each merge takes at most one
 * event, so this is a bipartite assignment and greedy nearest-first is not the
 * same thing. Greedy can STRAND a gate: a merge with two candidates takes the
 * globally cheapest one, which happens to be the only candidate the next merge
 * had, and that merge is then reported as having stated nothing — a false
 * `silentUnreviewed`, the one direction this ledger must not be wrong in.
 *
 * The objective is lexicographic: cover as MANY merges as possible first, then
 * minimize the total distance. Sessions are tiny (16 merges and 4 gates of a
 * kind at the corpus maximum), so this is an exhaustive DP over the subset of
 * events already used — exact, not a heuristic — with the greedy walk kept as
 * the fallback above `EXACT_ASSIGN_MAX_EVENTS`.
 *
 * DETERMINISM. Candidates are pre-sorted by cost and then by the event's own
 * (timestamp, uuid, seq) AND the merge's (timestamp, uuid): gate-side keys alone
 * do not disambiguate two merges competing at equal cost, and merges sharing a
 * timestamp to the second are real (PR #104 landed two of them).
 */
function assignExact(
  mergeCount: number,
  eventCount: number,
  cands: AssocCandidate[],
): Map<number, AssocCandidate> {
  const out = new Map<number, AssocCandidate>();
  if (!cands.length) return out;
  if (eventCount > EXACT_ASSIGN_MAX_EVENTS) {
    const used = new Set<number>();
    for (const c of cands) {
      if (used.has(c.event) || out.has(c.merge)) continue;
      used.add(c.event);
      out.set(c.merge, c);
    }
    return out;
  }

  const byMerge: AssocCandidate[][] = Array.from({ length: mergeCount }, () => []);
  for (const c of cands) byMerge[c.merge]!.push(c);

  // best(i, mask) — the best (pairs, cost) achievable from merge i onward with
  // `mask` of the events already spent. `pick` records the choice so the walk
  // back down is the same one the values were computed from.
  const memo = new Map<number, { pairs: number; cost: number; pick: AssocCandidate | null }>();
  const best = (i: number, mask: number): { pairs: number; cost: number; pick: AssocCandidate | null } => {
    if (i >= mergeCount) return { pairs: 0, cost: 0, pick: null };
    const memoKey = i * (1 << eventCount) + mask;
    const hit = memo.get(memoKey);
    if (hit) return hit;
    // Leaving this merge unassigned is always legal, and is the last option
    // considered so that an equal-value assignment wins over a skip.
    let bestVal = { ...best(i + 1, mask), pick: null as AssocCandidate | null };
    for (const c of byMerge[i]!) {
      const bit = 1 << c.event;
      if (mask & bit) continue;
      const rest = best(i + 1, mask | bit);
      const val = { pairs: rest.pairs + 1, cost: rest.cost + c.cost, pick: c };
      if (val.pairs > bestVal.pairs || (val.pairs === bestVal.pairs && val.cost < bestVal.cost)) {
        bestVal = val;
      }
    }
    memo.set(memoKey, bestVal);
    return bestVal;
  };

  let mask = 0;
  for (let i = 0; i < mergeCount; i++) {
    const pick = best(i, mask).pick;
    if (!pick) continue;
    out.set(i, pick);
    mask |= 1 << pick.event;
  }
  return out;
}

/**
 * Score every legal pairing of these merges with these events, in the
 * deterministic order `assignExact` relies on.
 */
function candidatesFor(
  rows: MergeRow[],
  events: LedgerEvent[],
  windowSec: number,
  afterPenalty: number,
  beforeOnly = false,
): AssocCandidate[] {
  const cands: AssocCandidate[] = [];
  for (let m = 0; m < rows.length; m++) {
    const mergeMs = msOf(rows[m]!.ev.timestamp);
    for (let g = 0; g < events.length; g++) {
      const scored = assocCost(msOf(events[g]!.timestamp), mergeMs, windowSec, afterPenalty, beforeOnly);
      if (scored) cands.push({ merge: m, event: g, ...scored });
    }
  }
  cands.sort(
    (x, y) =>
      x.cost - y.cost ||
      events[x.event]!.timestamp.localeCompare(events[y.event]!.timestamp) ||
      events[x.event]!.uuid.localeCompare(events[y.event]!.uuid) ||
      events[x.event]!.seq - events[y.event]!.seq ||
      rows[x.merge]!.ev.timestamp.localeCompare(rows[y.merge]!.ev.timestamp) ||
      rows[x.merge]!.ev.uuid.localeCompare(rows[y.merge]!.ev.uuid),
  );
  return cands;
}

/**
 * Build the ledger.
 *
 * The gate association runs per SESSION and is GLOBAL NEAREST-FIRST within it:
 * every (merge, gate) pair inside the window is scored, the pairs are walked in
 * ascending cost, and a pair is taken when its gate is still unconsumed and its
 * merge has no gate of that kind yet. Walking merge-by-merge instead lets the
 * session's FIRST merge claim a gate that belongs to its second — the shape that
 * a session merging two repos 53 s apart actually produces.
 *
 * `ci-paused` is deliberately NOT associated. "The repo's CI is paused" is a
 * fact about the session, stated once and true for every merge in it, and
 * associating it would hand it to whichever merge happened to be nearest and
 * report the others as running under CI.
 */
export function buildPipelineLedger(input: LedgerInput): PipelineLedger {
  const {
    merges: mergeEvents,
    gates,
    reviewTyped,
    reviews,
    confirms,
    campaignSessions,
    repoAliases,
    sessionTitles,
    sinceIso,
  } = input;

  const canon = (repo: string) => repoAliases?.get(repo) ?? repo;
  const confirmByKey = new Map<string, LedgerConfirm>();
  for (const c of confirms) confirmByKey.set(`${canon(c.project)}\x1f${c.prNumber}`, c);

  const sessions = new Map<
    string,
    { merges: LedgerEvent[]; gates: LedgerEvent[]; typed: LedgerEvent[] }
  >();
  const bucket = (sid: string | null) => {
    const key = sid ?? "";
    let b = sessions.get(key);
    if (!b) sessions.set(key, (b = { merges: [], gates: [], typed: [] }));
    return b;
  };
  for (const e of mergeEvents) bucket(e.sessionId).merges.push(e);
  for (const e of gates) bucket(e.sessionId).gates.push(e);
  for (const e of reviewTyped) bucket(e.sessionId).typed.push(e);

  const out: PipelineMerge[] = [];
  /** Split-check compliance, scored per session from the RAW gate list. */
  const splitCompliance = new Map<string, { past2nd: boolean; stated: boolean }>();

  for (const [sessionKey, b] of sessions) {
    if (!b.merges.length) continue;
    const sessionId = sessionKey || null;
    // The session's WHOLE merge history, not the window's slice — see
    // `PipelineMerge.indexInSession`. The store reads merges by session
    // membership for exactly this reason.
    const rows = dedupeMerges(b.merges, canon);
    if (!rows.length) continue;

    // --- gate association ----------------------------------------------------
    // Per KIND, and exact: a merge takes at most one gate of a kind, a gate is
    // taken by at most one merge, and the assignment maximizes coverage before
    // it minimizes distance. See `assignExact`.
    const assigned = rows.map(() => ({}) as Partial<Record<AssociableGateKind, AssociatedGate>>);
    for (const kind of ASSOCIABLE_GATE_KINDS) {
      const events = b.gates.filter((g) => g.kind === kind);
      if (!events.length) continue;
      const picks = assignExact(
        rows.length,
        events.length,
        candidatesFor(rows, events, PIPELINE_ASSOC_WINDOW_SEC, PIPELINE_AFTER_PENALTY),
      );
      for (const [m, c] of picks) {
        const gate = events[c.event]!;
        assigned[m]![kind] = {
          kind,
          quote: gate.quote,
          deltaSec: Math.round(c.deltaSec),
          campaignIndex: kind === "gate-campaign" ? gate.prNumber : null,
        };
      }
    }

    // --- typed-review association --------------------------------------------
    // Same machinery, its own window, and BEFORE the merge only. A session fact
    // here — "someone typed /code-review at some point today" — would clear the
    // alarm on every merge of the session, which is the silence the floor exists
    // to catch.
    const typedFor = assignExact(
      rows.length,
      b.typed.length,
      candidatesFor(rows, b.typed, PIPELINE_REVIEW_TYPED_WINDOW_SEC, PIPELINE_AFTER_PENALTY, true),
    );

    // Session-level facts: see the note on `buildPipelineLedger` for ci-paused.
    const ciPaused = b.gates.some((g) => g.kind === "ci-paused");
    const isCampaignSession = sessionId !== null && campaignSessions.has(sessionId);
    // MODE. The campaign MARKER is primary per merge; the skill span is only the
    // fallback for a session that stated no campaign line at all. A session that
    // ran a campaign and then merged something ad-hoc would otherwise have every
    // one of its merges stamped `campaign` by the span.
    const hasCampaignMarker = b.gates.some((g) => g.kind === "gate-campaign");

    // --- review association --------------------------------------------------
    // By PR NUMBER first — the launch prompt names one in 147 of 152 real briefs
    // — and only then by nearest merge, which is what an UNNUMBERED brief or an
    // orphan verdict has to fall back to. A review that names a PR this session
    // never merged falls back to NOTHING: attaching it to the nearest merge is
    // how a review of #51 came to clear the alarm on #52.
    const sessionReviews = reviews.filter((r) => (r.sessionId ?? "") === sessionKey);
    const reviewByRow = new Map<number, LedgerReview[]>();
    const windowMs = PIPELINE_ASSOC_WINDOW_SEC * 1000;
    for (const r of sessionReviews) {
      const at = msOf(r.timestamp);
      let target: number | undefined;
      if (r.prNumber !== null) {
        // Two repos, one PR number, one session: the nearest in time. `repo` is
        // the discriminator one would want, and `review-launch` rows do not
        // carry one — the launch names a PR, not a checkout. A review that names
        // a PR this session did NOT merge attaches to nothing.
        const byPr = rows.flatMap((row, i) => (row.prNumber === r.prNumber ? [i] : []));
        if (byPr.length && !Number.isNaN(at)) {
          target = byPr.reduce((best, i) =>
            Math.abs(msOf(rows[i]!.ev.timestamp) - at) <
            Math.abs(msOf(rows[best]!.ev.timestamp) - at)
              ? i
              : best,
          );
        } else {
          target = byPr[0];
        }
      } else if (!Number.isNaN(at)) {
        // The UNNUMBERED fallback, bounded by ORDER rather than by a window. A
        // review reviews what comes after it, so it attaches to the first merge
        // at or after it — which is a real bound (no merge can hold a review
        // stated after a later merge) and does not cut off the legitimate long
        // waits: a real fan-out runs 10 to 337 minutes before its merge, so a
        // ±20-minute window would have dropped most of them. The only reach
        // BACKWARDS is a review with no merge after it at all, which is
        // window-bounded because there is nothing else to bound it.
        const after = rows.findIndex((row) => msOf(row.ev.timestamp) >= at);
        if (after >= 0) target = after;
        else {
          const last = rows.length - 1;
          if (Math.abs(msOf(rows[last]!.ev.timestamp) - at) <= windowMs) target = last;
        }
      }
      if (target === undefined) continue;
      const list = reviewByRow.get(target);
      if (list) list.push(r);
      else reviewByRow.set(target, [r]);
    }

    // Split-check compliance, from the RAW session gate list rather than from
    // the associations. A compliant three-merge session whose single split-check
    // line was consumed by its first merge scored a violation for the other two.
    if (sessionId) {
      const second = rows[1];
      const secondMs = second ? msOf(second.ev.timestamp) : NaN;
      splitCompliance.set(sessionId, {
        past2nd: !!second,
        stated:
          !!second &&
          b.gates.some(
            (g) =>
              g.kind === "gate-split-check" &&
              bothTimed(msOf(g.timestamp), secondMs) &&
              // "at or after the 2nd merge", with the association window's own
              // tolerance: the mandated order is state-then-merge, so the line
              // that covers the 2nd PR is routinely seconds BEFORE it.
              msOf(g.timestamp) >= secondMs - windowMs,
          ),
      });
    }

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const e = row.ev;
      const confirm = confirmOf(row, confirmByKey);
      const state: MergeState =
        row.via === "merge-cmd"
          ? row.mergeOk || confirm
            ? "merged"
            : "merge-unconfirmed"
          : confirm
            ? "merged"
            : "composed-unconfirmed";

      const gatesFor = assigned[i]!;
      const campaignGate = gatesFor["gate-campaign"];
      const rs = reviewByRow.get(i) ?? [];
      const typedPick = typedFor.get(i);
      const review: ReviewState = {
        verdicts: rs.filter((r) => r.hasVerdict).length,
        launchedNoVerdict: rs.filter((r) => !r.hasVerdict).length,
        findings: rs.reduce((n, r) => n + (r.hasVerdict ? (r.findingsCount ?? 0) : 0), 0),
        empirical: rs.some((r) => r.hasVerdict && r.empirical),
        typed: !!typedPick,
        typedDeltaSec: typedPick ? Math.round(typedPick.deltaSec) : null,
      };
      const reviewed = review.verdicts > 0 || review.typed;
      // A merge that never landed cannot be an unreviewed MERGE. The composed-
      // unconfirmed rows are still reported — as their own state — but they do
      // not inflate the alarm with PRs that may have been abandoned on purpose.
      // `merge-unconfirmed` is the same class for the same reason: the command
      // ran and its result was lost across a scan increment, so the ledger does
      // not know that anything landed.
      const landed = state === "merged";
      const exempt = gatesFor["triviality"] !== undefined;
      const unreviewed = landed && !reviewed && !exempt;
      // The review floor being STATED is what makes an unreviewed merge a
      // deliberate one rather than a silent one. The MANDATED COMPRESSED
      // campaign line counts: it states the mechanism inside itself, and keying
      // only on the long form scores every compliant campaign merge a violation.
      // A launch that produced no verdict never counts: its presence must not
      // suppress the alarm.
      const floorStatedBy = exempt
        ? "skip"
        : gatesFor["gate-review-floor"]
          ? "floor"
          : campaignGate
            ? "campaign"
            : null;
      out.push({
        repo: row.repo,
        prNumber: row.prNumber,
        sessionId,
        sessionTitle: (sessionId && sessionTitles?.get(sessionId)) || null,
        host: e.host,
        project: e.project,
        timestamp: e.timestamp,
        via: row.via,
        state,
        confirm,
        mode: (hasCampaignMarker ? !!campaignGate : isCampaignSession) ? "campaign" : "ad-hoc",
        campaignIndex: campaignGate?.campaignIndex ?? null,
        gates: gatesFor,
        floorStatedBy,
        ciPaused,
        review,
        reviewed,
        unreviewed,
        silentUnreviewed: unreviewed && floorStatedBy === null,
        indexInSession: i + 1,
      });
    }
  }

  out.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  const reported = sinceIso ? out.filter((m) => m.timestamp >= sinceIso) : out;
  return {
    merges: reported,
    campaigns: campaignCards(reported, gates, sessionTitles),
    compliance: complianceOf(reported, splitCompliance),
    windowSec: PIPELINE_ASSOC_WINDOW_SEC,
    afterPenalty: PIPELINE_AFTER_PENALTY,
  };
}

/**
 * The git confirmation for one merge, or null.
 *
 * The PR NUMBER alone is not enough, and the corpus says so twice: a mimir wiki
 * commit titled "muninn: source-drafter attempt ledger … (#416)" confirmed
 * mimir#416, and a 2026-03 commit confirmed a muninn#3 that a 2026-07 session
 * had never merged. `(#N)` is minted per repo and reused forever, so the SUBJECT
 * is the identity and the number is only the index.
 *
 * The subject is compared when the merge has one — always for a composition
 * (whose quote IS the composed subject line, and which is the only row a
 * confirmation can promote to "merged"), and for a merge command whenever its
 * `--subject` survived into the quote. A command whose subject was a shell
 * substitution has nothing to compare, and falls back to the number: its own
 * `merge-ok` is the evidence that it landed, and a confirmation can only move it
 * from `merge-unconfirmed`, which is already excluded from the alarm.
 */
function confirmOf(row: MergeRow, confirmByKey: Map<string, LedgerConfirm>): LedgerConfirm | null {
  if (row.prNumber === null) return null;
  const confirm = confirmByKey.get(`${row.repo}\x1f${row.prNumber}`);
  if (!confirm) return null;
  if (row.subject && normalizeSubject(confirm.subject) !== normalizeSubject(row.subject)) {
    return null;
  }
  return confirm;
}

/** One card per campaign session, newest first. */
function campaignCards(
  merges: PipelineMerge[],
  gates: LedgerEvent[],
  sessionTitles?: Map<string, string>,
): CampaignCard[] {
  const bySession = new Map<string, PipelineMerge[]>();
  for (const m of merges) {
    if (m.mode !== "campaign" || !m.sessionId) continue;
    const list = bySession.get(m.sessionId);
    if (list) list.push(m);
    else bySession.set(m.sessionId, [m]);
  }
  const closingBySession = new Set(
    gates.filter((g) => g.kind === "gate-closing").map((g) => g.sessionId ?? ""),
  );
  // The campaign's stated SIZE ("PR 3/6" -> 6) is only in the gate line's text;
  // the extractor stores the index in its own column and leaves the total in the
  // quote, so this is the one place it is re-read, and only from a gate quote.
  // `PR 3 of 6` is accepted alongside `PR 3/6`: the mandated form is the slash,
  // but the prose form appears in real lines and used to null the total silently.
  const totalBySession = new Map<string, number>();
  for (const g of gates) {
    if (g.kind !== "gate-campaign") continue;
    const m = CAMPAIGN_TOTAL_RE.exec(g.quote);
    if (m) totalBySession.set(g.sessionId ?? "", Number(m[1]));
  }
  const cards: CampaignCard[] = [];
  for (const [sessionId, rows] of bySession) {
    const sorted = [...rows].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    cards.push({
      sessionId,
      sessionTitle: sessionTitles?.get(sessionId) ?? null,
      project: sorted[0]!.project,
      startedAt: sorted[0]!.timestamp,
      endedAt: sorted.at(-1)!.timestamp,
      merges: sorted.length,
      campaignIndex: sorted.reduce<number | null>(
        (max, m) =>
          m.campaignIndex !== null && (max === null || m.campaignIndex > max)
            ? m.campaignIndex
            : max,
        null,
      ),
      campaignTotal: totalBySession.get(sessionId) ?? null,
      // Both forms count, exactly as they do per merge — inside a campaign the
      // compressed line IS the floor statement.
      reviewFloorStated: sorted.filter(
        (m) => m.floorStatedBy === "floor" || m.floorStatedBy === "campaign",
      ).length,
      splitCheckStated: sorted.filter((m) => m.gates["gate-split-check"]).length,
      reviewed: sorted.filter((m) => m.reviewed).length,
      silentUnreviewed: sorted.filter((m) => m.silentUnreviewed).length,
      closingGate: closingBySession.has(sessionId),
      ciPaused: sorted.some((m) => m.ciPaused),
    });
  }
  return cards.sort((a, b) => b.endedAt.localeCompare(a.endedAt));
}

/**
 * The compliance counts.
 *
 * The split-check number is the only one that is not a per-merge sum: the rule
 * is "state it when the session lands its 2nd PR", so the denominator is
 * SESSIONS that reached a 2nd merge and the numerator is those that stated a
 * split check at or after it. Counting per merge would score a compliant
 * three-merge session at 2/3 forever.
 */
function complianceOf(
  merges: PipelineMerge[],
  splitCompliance: Map<string, { past2nd: boolean; stated: boolean }>,
): PipelineCompliance {
  // Only sessions that put a merge in the REPORTED window are scored; the map
  // itself is built from each session's whole history, so a session that reached
  // its 2nd PR before the window still counts as having reached it.
  const reportedSessions = new Set(merges.map((m) => m.sessionId).filter((s): s is string => !!s));
  let sessionsPast2ndPR = 0;
  let sessionsWithSplitCheck = 0;
  for (const sid of reportedSessions) {
    const s = splitCompliance.get(sid);
    if (!s?.past2nd) continue;
    sessionsPast2ndPR++;
    if (s.stated) sessionsWithSplitCheck++;
  }
  // The review numbers are counted over merges that LANDED, numerator and
  // denominator alike. A floor stated for a composition that was never confirmed
  // is not a compliance fact about a merge, and counting it produced a review
  // floor "stated on 2 of 1 landed merges" — 200%.
  const landedRows = merges.filter((m) => m.state === "merged");
  return {
    merges: merges.length,
    landed: landedRows.length,
    merged: landedRows.length,
    mergeUnconfirmed: merges.filter((m) => m.state === "merge-unconfirmed").length,
    composedUnconfirmed: merges.filter((m) => m.state === "composed-unconfirmed").length,
    reviewFloorStated: landedRows.filter(
      (m) => m.floorStatedBy === "floor" || m.floorStatedBy === "campaign",
    ).length,
    reviewFloorSkipped: landedRows.filter((m) => m.floorStatedBy === "skip").length,
    splitCheckStated: merges.filter((m) => m.gates["gate-split-check"]).length,
    reviewed: landedRows.filter((m) => m.reviewed).length,
    unreviewed: merges.filter((m) => m.unreviewed).length,
    silentUnreviewed: merges.filter((m) => m.silentUnreviewed).length,
    sessionsPast2ndPR,
    sessionsWithSplitCheck,
  };
}

// --- The round-N report starter --------------------------------------------

/**
 * The ledger as markdown: a merges table, one card per campaign, and the three
 * compliance counts.
 *
 * This is the artifact five pipeline audits in a row produced by hand, each at
 * the cost of a multi-agent transcript-archaeology run. It is deliberately a
 * STARTER and not a verdict: every row carries the quote and the delta that put
 * it there, so the reader can disagree with an association without re-deriving
 * the whole thing.
 *
 * PURE — takes the ledger and an optional refresh report, returns a string. No
 * clock (the caller passes `generatedAt`), no store, no git.
 */
export function renderPipelineMarkdown(
  ledger: PipelineLedger,
  opts: {
    generatedAt: string;
    sinceIso: string;
    /** The `merge_confirm` refresh that ran before this, if one did. */
    refresh?: { ranAt: string; caveat: string; lines: string[] } | null;
  },
): string {
  const c = ledger.compliance;
  const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : "n/a");
  const out: string[] = [];
  out.push(`# Shipping-pipeline ledger — since ${opts.sinceIso}`);
  out.push("");
  out.push(
    `Generated ${opts.generatedAt}. Gate association: ±${ledger.windowSec}s of the ` +
      `merge, with a gate stated AFTER the merge counting ${ledger.afterPenalty}× ` +
      `its distance (so ${Math.round(ledger.windowSec / ledger.afterPenalty)}s ` +
      `after, ${ledger.windowSec}s before). Every number below is derived from ` +
      `marker events, never from prose read at report time.`,
  );
  out.push("");

  out.push("## Compliance");
  out.push("");
  out.push("| Measure | Count | Of | Share |");
  out.push("|---|---:|---:|---:|");
  /** One compliance row: measure, count, and the population it is counted over. */
  const row = (label: string, n: number | string, of: number, ofLabel = "") =>
    out.push(`| ${label} | ${n} | ${of}${ofLabel} | ${pct(Number(n) || 0, of)} |`);
  out.push(`| Merges in window | ${c.merges} | | |`);
  row("...landed (merge-ok or git-confirmed)", c.landed, c.merges);
  row("...merged, result unconfirmed", c.mergeUnconfirmed, c.merges);
  row("...composed, unconfirmed", c.composedUnconfirmed, c.merges);
  // The review rows are counted over LANDED merges, numerator and denominator
  // alike — see `PipelineCompliance.landed`.
  row("Review floor stated (long form or campaign line)", c.reviewFloorStated, c.landed, " landed");
  row("...or exempted (stated triviality)", c.reviewFloorSkipped, c.landed, " landed");
  row(
    "Split check stated by the 2nd PR",
    c.sessionsWithSplitCheck,
    c.sessionsPast2ndPR,
    " sessions",
  );
  row("Reviewed (a verdict landed, or /code-review typed)", c.reviewed, c.landed, " landed");
  row("Unreviewed (no verdict, no stated triviality)", c.unreviewed, c.landed, " landed");
  out.push(
    `| **Silently unreviewed** (unreviewed AND no review floor stated) | ` +
      `**${c.silentUnreviewed}** | ${c.landed} landed | ${pct(c.silentUnreviewed, c.landed)} |`,
  );
  out.push("");
  out.push(
    "A reviewer LAUNCH with no verdict (crashed, 529'd, still running) counts as " +
      "NOT reviewed — its presence must never suppress the alarm. The review rows " +
      "are counted over merges the ledger knows LANDED: a composition that was " +
      "never confirmed cannot be a reviewed-or-not merge.",
  );
  out.push("");

  out.push("## Merges");
  out.push("");
  out.push("| When | Repo | PR | State | Mode | Gate: floor | Gate: split | Reviews | Session |");
  out.push("|---|---|---:|---|---|---|---|---|---|");
  for (const m of ledger.merges) {
    const gate = (k: AssociableGateKind) => {
      const g = m.gates[k];
      return g ? `${GATE_MARKS.present} (${signed(g.deltaSec)})` : GATE_MARKS.absent;
    };
    // Both facts, never one standing in for the other: a stated triviality and a
    // stated floor are different statements and a merge can carry both.
    const floor = [
      m.floorStatedBy === "campaign" ? "campaign" : gate("gate-review-floor"),
      m.gates["triviality"] ? GATE_MARKS.exempt : "",
    ]
      .filter(Boolean)
      .join(" + ");
    const reviews =
      m.review.verdicts || m.review.launchedNoVerdict || !m.review.typed
        ? `${m.review.verdicts} verdict${m.review.verdicts === 1 ? "" : "s"}` +
          (m.review.launchedNoVerdict ? `, ${m.review.launchedNoVerdict} no verdict` : "") +
          (m.review.verdicts && m.review.empirical ? ", empirical" : "") +
          (m.review.typed ? ", /code-review typed" : "")
        : `/code-review typed (${m.review.typedDeltaSec}s)`;
    out.push(
      `| ${m.timestamp.slice(0, 16).replace("T", " ")} | ${short(m.repo)} | ` +
        `${m.prNumber === null ? "—" : `#${m.prNumber}`} | ${m.state}` +
        `${m.silentUnreviewed ? " ⚠︎" : ""} | ${m.mode}` +
        `${m.campaignIndex === null ? "" : ` ${m.campaignIndex}`} | ${floor} | ` +
        `${gate("gate-split-check")} | ${reviews} | ` +
        `${m.sessionId ? m.sessionId.slice(0, 8) : "—"} #${m.indexInSession}` +
        `${m.ciPaused ? " · CI paused" : ""} |`,
    );
  }
  out.push("");

  if (ledger.campaigns.length) {
    out.push("## Campaigns");
    out.push("");
    for (const card of ledger.campaigns) {
      const size =
        card.campaignIndex === null
          ? ""
          : ` · stated PR ${card.campaignIndex}${card.campaignTotal ? `/${card.campaignTotal}` : ""}`;
      out.push(
        `### ${card.sessionTitle ?? short(card.project)} — ${card.sessionId.slice(0, 8)}${size}`,
      );
      out.push("");
      out.push(
        `- ${card.merges} merge${card.merges === 1 ? "" : "s"}, ` +
          `${card.startedAt.slice(0, 16).replace("T", " ")} → ${card.endedAt.slice(11, 16)}` +
          (card.ciPaused ? " · CI paused, review is the only gate" : ""),
      );
      out.push(
        `- review floor stated ${card.reviewFloorStated}/${card.merges}, ` +
          `split check ${card.splitCheckStated}/${card.merges}, ` +
          `reviewed ${card.reviewed}/${card.merges}` +
          (card.silentUnreviewed ? `, **${card.silentUnreviewed} silently unreviewed**` : ""),
      );
      out.push(`- closing gate: ${card.closingGate ? "stated" : "**not stated**"}`);
      out.push("");
    }
  }

  if (opts.refresh) {
    out.push("## merge_confirm refresh");
    out.push("");
    out.push(`Ran ${opts.refresh.ranAt}.`);
    out.push("");
    for (const line of opts.refresh.lines) out.push(`- ${line}`);
    out.push("");
    out.push(`> ${opts.refresh.caveat}`);
    out.push("");
  }

  out.push("## Quotes");
  out.push("");
  out.push("The line that put each gate on the row above, in merge order.");
  out.push("");
  for (const m of ledger.merges) {
    const gates = ASSOCIABLE_GATE_KINDS.map((k) => m.gates[k]).filter(
      (g): g is AssociatedGate => !!g,
    );
    if (!gates.length) continue;
    out.push(`- **${short(m.repo)}${m.prNumber === null ? "" : ` #${m.prNumber}`}**`);
    for (const g of gates) {
      out.push(`  - \`${g.kind}\` ${signed(g.deltaSec)}: ${oneLine(g.quote)}`);
    }
  }
  out.push("");
  return out.join("\n");
}

/**
 * `--since` / `?since=` as an instant — ONE parser, shared by the CLI and the
 * route.
 *
 * They had drifted into two, and measurably: the CLI accepted `--since
 * 2026-99-99`, silently reported a window starting in 2034 and exited 0, while
 * the route 400'd the same string. A bare `--since` with no value was dropped on
 * the floor and the report covered the default 14 days without saying so.
 *
 * A bare `YYYY-MM-DD` means the start of that LOCAL day, matching every other
 * date the dashboard shows (day buckets are local, to match ccusage). The
 * ROUND-TRIP check is the one `parseSearchBound` already writes for the same
 * reason: `new Date` rolls a bad date over rather than rejecting it, so
 * `2026-02-30` becomes March 2 unless the parse is checked against the input.
 *
 * Throws `RangeError` — a report silently covering the wrong window is worse
 * than an error, because its numbers look exactly as authoritative.
 */
export function parsePipelineSince(raw: string | undefined, nowMs: number): string {
  if (raw === undefined) {
    return new Date(nowMs - PIPELINE_DEFAULT_DAYS * 86_400_000).toISOString();
  }
  const since = raw.trim();
  if (!since) throw new RangeError("since is empty (use YYYY-MM-DD or an ISO instant)");
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(since);
  if (dateOnly) {
    const [, y, m, d] = dateOnly as unknown as [string, string, string, string];
    const at = new Date(Number(y), Number(m) - 1, Number(d), 0, 0, 0, 0);
    if (
      Number.isNaN(at.getTime()) ||
      at.getFullYear() !== Number(y) ||
      at.getMonth() !== Number(m) - 1 ||
      at.getDate() !== Number(d)
    ) {
      throw new RangeError(`since ${since} is not a real date`);
    }
    return at.toISOString();
  }
  const at = Date.parse(since);
  if (!Number.isFinite(at)) {
    throw new RangeError(`since ${since} is not a date (use YYYY-MM-DD or an ISO instant)`);
  }
  return new Date(at).toISOString();
}

/**
 * A signed distance in seconds, as the report writes it everywhere: a leading
 * `+` only for a gate stated AFTER the merge. Spelled once, because the three
 * places that wrote it by hand are three places to disagree about the sign.
 */
const signed = (deltaSec: number) => `${deltaSec > 0 ? "+" : ""}${deltaSec}s`;

/** The last path segment of a checkout path; an owner/repo coordinate whole. */
function short(repo: string): string {
  return repo.startsWith("/") ? (repo.split("/").at(-1) ?? repo) : repo;
}

/**
 * A quote flattened onto one line and capped.
 *
 * No pipe escaping: the only caller renders quotes as list items inside a code
 * span, where `\|` is two literal characters rather than an escape. (It used to
 * escape them for a table it is not in, and the backslashes showed.)
 */
function oneLine(s: string): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > 200 ? `${flat.slice(0, 199)}…` : flat;
}
