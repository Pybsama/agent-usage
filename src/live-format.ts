// Pure numeric/formatting helpers behind the LIVE panel.
//
// They live here rather than inline in `webclient.ts` for one reason: the web
// client has no test file at all (it is DOM-bound end to end), and the panel's
// arithmetic is exactly the part that must not be wrong — a projected share of
// the 5-hour limit, a state age, a context-remaining threshold. Everything in
// here takes numbers and returns numbers or strings, so `test/live-format.test.ts`
// can pin the boundaries the panel renders on.
//
// `format.ts` is the same idea for the retrospective panels; this is its live
// counterpart rather than an addition to it, because these helpers are only
// meaningful next to `livestate.ts`'s vocabulary (state ages, quiet sessions).

// `hbshared.ts`, not `heartbeat.ts`: this module is in the browser bundle and
// that import is what dragged the whole store into it. See `hbshared.ts`.
import { REAPER_FRESH_MS } from "./hbshared";
import { IDLE_FOLD_MS } from "./livestate";

/**
 * Compact duration for a state age: seconds under a minute, then minutes, then
 * hours, then days.
 *
 * `formatCountdown` can't be reused — it collapses everything under 30s to
 * "now", which is most of a working session's dot.
 */
export function liveDuration(ms: number): string {
  if (!Number.isFinite(ms)) return "—";
  const secs = Math.max(0, Math.round(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/**
 * How long a session has been quiet, or null when nothing has EVER seen it
 * move.
 *
 * Null is not "zero". `lastActiveAtMs` is null for a session this server
 * process has never observed advancing — a cold start, or a mirror-less restart
 * — which is the exact profile of the days-old ghosts the fold exists for (PR 0
 * found 4 of 6 beating sessions were re-rendering ghosts). Reading that as a
 * fresh age is what made those ghosts render "idle 3s" and stay unfolded for
 * the first 30 minutes of every server's life. Callers must render null as
 * indefinite quiet, never as a duration.
 */
export function liveQuietMs(lastActiveAtMs: number | null, nowMs: number): number | null {
  if (lastActiveAtMs === null || !Number.isFinite(lastActiveAtMs)) return null;
  return Math.max(0, nowMs - lastActiveAtMs);
}

/**
 * Whether a session folds into the host's "N idle sessions" line.
 *
 * Mirrors `isFoldedIdle` in livestate.ts (the server applies the same test to
 * decide whether the burn query is worth running), including its fallback for
 * the never-observed case: judged on the session's own wall-clock age, so a
 * brand-new session stays visible and a tab open for days does not.
 */
export function liveFolds(
  state: string,
  quietMs: number | null,
  sessionDurationMs: number | null,
): boolean {
  // `state !== "idle"` is what keeps a needs-attention row out of the fold, and
  // it has to: that row is quiet BECAUSE it is blocked on a human, so folding
  // it on quiet time would collapse the most important row on the panel exactly
  // when it starts to matter. The server decays a forgotten stamp back to
  // `idle` after 30 minutes (`ATTENTION_STALE_MS`), which is where the fold
  // gets it back.
  if (state !== "idle") return false;
  if (quietMs === null) return (sessionDurationMs ?? 0) > IDLE_FOLD_MS;
  return quietMs > IDLE_FOLD_MS;
}

/**
 * The "working 4m" / "idle 2h" label, or a state word alone when the age is
 * not knowable.
 *
 * Two ways it isn't: a `stateSinceIso` that doesn't parse (which rendered
 * "working NaNs"), and a never-observed-moving session, whose `stateSinceIso`
 * is only when this process first laid eyes on it. Both render as bare
 * "quiet" — the honest statement is that the session is not doing anything and
 * nobody here knows for how long.
 */
export function liveStateLabel(
  state: string,
  stateSinceMs: number,
  everActive: boolean,
  nowMs: number,
): string {
  // `needs-attention` is judged FIRST, before the never-observed guard: its
  // instant is the stamp the hook delivered, which is a known server-clock
  // moment whether or not this process ever saw the session's counters move. A
  // session that has been waiting eight minutes must say so — dropping it to
  // "quiet" would hide the one row on the panel that has a person waiting.
  // "waiting", not the state word: the row is waiting for the HUMAN, and
  // "needs-attention 8m" reads like a status code.
  if (state === "needs-attention") {
    return Number.isFinite(stateSinceMs)
      ? `waiting ${liveDuration(nowMs - stateSinceMs)}`
      : "waiting";
  }
  if (!everActive) return "quiet";
  if (!Number.isFinite(stateSinceMs)) return state;
  return `${state} ${liveDuration(nowMs - stateSinceMs)}`;
}

/**
 * Projected share of the 5-hour limit a session's current burn eats before the
 * reset, or null.
 *
 * Gated on the ACCOUNT pace having a `recent` basis — i.e. the account-level
 * window has enough measured burn to project from at all — and on a budget
 * being known. Younger sessions and quiet windows render nothing rather than a
 * projection built on a rate nobody measured.
 */
export function liveProjectedPct(
  burnPerHour: number | null,
  paceBasis: string | null | undefined,
  resetsInSeconds: number | null | undefined,
  costBudgetUSD: number | null | undefined,
): number | null {
  if (burnPerHour === null || paceBasis !== "recent") return null;
  if (!costBudgetUSD || typeof resetsInSeconds !== "number") return null;
  const pct = ((burnPerHour * (resetsInSeconds / 3600)) / costBudgetUSD) * 100;
  return Number.isFinite(pct) ? pct : null;
}

/**
 * Context remaining, ROUNDED — the same number the chip prints.
 *
 * Rounding lives here rather than at the call site so every consumer of the
 * figure sees the value the panel shows. It used to matter more: a warn
 * threshold was compared against the UNROUNDED number while the ROUNDED one was
 * printed, so "15% ctx" rendered with or without the urgent styling depending
 * on which side of 15.5 it fell — two rows claiming the same percentage and
 * disagreeing about whether it was urgent. That threshold is gone (PR 8: the
 * panel is TOLD about compaction by `PreCompact` instead of guessing from a
 * percentage), and this stays a plain rounded percentage.
 */
export function liveContextLeftPct(contextPct: number): number {
  return Math.round(Math.max(0, 100 - contextPct));
}

/** The per-host reaper fields of an `/api/live` payload, as the panel sees them. */
export interface ReaperFields {
  lastReaperIso?: string | null;
  reaperExamined?: number | null;
  reaperReaped?: number | null;
  reaperRefused?: boolean | null;
  reaperExemption?: string | null;
  /** The bound THIS host's told-idle rows actually live under (seconds). */
  toldIdleAfterSeconds?: number | null;
}

/** A one-line reaper note for a host header: what to print, and how loudly. */
export interface ReaperNote {
  text: string;
  /** True when the line should render warn-coloured rather than muted. */
  warn: boolean;
  /** The hover explanation — the whole reason a two-word line is enough. */
  title: string;
}

/**
 * How the exemption codes `reap-sessions.sh` sends read in a sentence.
 *
 * NULL-PROTOTYPE, and read through `Object.hasOwn` below — the same guard
 * `HostResolver` puts on its alias map, for the same reason. The server may grow
 * this vocabulary, this function promises to pass an unknown code through
 * verbatim, and on a plain object literal the code `"toString"` would answer
 * with an inherited function and render "allowed past the valve because
 * function toString() { [native code] }".
 */
const REAPER_EXEMPTIONS: Record<string, string> = Object.assign(
  Object.create(null) as Record<string, string>,
  {
    reboot: "the machine rebooted, so every registered pid is genuinely gone",
    "no-claude": "no claude process is running at all",
  },
);

/**
 * The reaper line for one host group, or null when there is nothing to say.
 *
 * WHY THIS EXISTS AT ALL. The sweep's healthy output is silence: a pass that
 * finds nothing dead writes no event, moves no row, and leaves no trace. So
 * "the reaper ran and everything is alive" and "the reaper has not run since
 * Tuesday" render as the identical panel — and under the second one every
 * session that dies without a `SessionEnd` ghosts for the host's full retention
 * bound. Same for the two loud cases: a refused >50% valve and a mass reap were
 * both `console.warn` on a server nobody tails. This line is the witness.
 *
 * STALENESS IS JUDGED ON `REAPER_FRESH_MS`, NOT ON A UI THRESHOLD OF ITS OWN.
 * That constant is what the server uses to decide whether a host keeps the 24 h
 * told-idle bound or drops to 90 minutes, so aligning to it makes the warn mean
 * exactly one thing a reader can act on: this host has lost (or is about to
 * lose) its reaper coverage, and its `toldIdleAfterSeconds` says so too. A
 * tighter UI threshold would have amber meaning "not yet a problem" half the
 * time, which is how a warning colour stops being read.
 *
 * `armed` gates the no-report case: a host whose sessions have never sent a hook
 * event has nothing for a reaper to sweep, so demanding one there would put a
 * permanent amber line on a machine that is behaving correctly.
 *
 * ...and so does `coveredToldIdleSeconds`, THE PAYLOAD'S COVERED-HOST BOUND,
 * which exists to survive a restart. Reaper reports are deliberately not
 * mirrored and the in-process sweep skips its first pass, so for up to a full
 * sweep interval after `make restart` every host has no report at all — while
 * the server's own startup grace is still treating them as covered. Without this
 * check the panel greeted every deploy with an amber "no pid sweep has EVER
 * reported for this host" on all hosts at once, under a tooltip that then said
 * rows are retained for 24 h — the covered number, contradicting the pill above
 * it. The host's own `toldIdleAfterSeconds` is the server's verdict on coverage;
 * when it still matches the covered bound, a missing report is this server's
 * youth and not a dead launchd job, and the honest thing to print is nothing.
 */
export function reaperNote(
  h: ReaperFields,
  nowMs: number,
  armed: boolean,
  coveredToldIdleSeconds?: number | null,
): ReaperNote | null {
  const bound =
    typeof h.toldIdleAfterSeconds === "number" && Number.isFinite(h.toldIdleAfterSeconds)
      ? liveDuration(h.toldIdleAfterSeconds * 1000)
      : null;
  const boundNote = bound
    ? ` Told-idle rows on this host are retained for ${bound} after their last event.`
    : "";

  if (!h.lastReaperIso) {
    if (!armed) return null;
    // The server still calls this host covered — startup grace, almost always.
    // Say nothing rather than accuse a launchd job that is about to report.
    if (
      typeof coveredToldIdleSeconds === "number" &&
      typeof h.toldIdleAfterSeconds === "number" &&
      h.toldIdleAfterSeconds === coveredToldIdleSeconds
    ) {
      return null;
    }
    return {
      text: "no reaper",
      warn: true,
      title:
        "No pid sweep has ever reported for this host, but its sessions do send " +
        "hook events — so a session killed with -9 or a closed terminal leaves a " +
        "row nothing can retire." +
        boundNote,
    };
  }

  const atMs = Date.parse(h.lastReaperIso);
  const known = Number.isFinite(atMs);
  const ageMs = known ? Math.max(0, nowMs - atMs) : null;
  // An unparseable timestamp is warn-worthy on its own: the counts are real but
  // nothing here can vouch for WHEN they were measured, which is the one thing
  // the report exists to say.
  const stale = ageMs === null || ageMs > REAPER_FRESH_MS;

  const parts: string[] = [
    ageMs === null
      ? "reaper (unknown age)"
      : stale
        ? `reaper stale — last pass ${liveDuration(ageMs)} ago`
        : `reaper ${liveDuration(ageMs)} ago`,
  ];
  if (typeof h.reaperExamined === "number" && Number.isFinite(h.reaperExamined)) {
    parts.push(`${h.reaperExamined} checked`);
  }
  if (typeof h.reaperReaped === "number" && Number.isFinite(h.reaperReaped)) {
    parts.push(`${h.reaperReaped} reaped`);
  }
  const refused = h.reaperRefused === true;
  if (refused) parts.push("valve refused");
  // BOTH OF THESE REFLECT THE LATEST PASS ONLY, and the two ages differ.
  // `refused` latches on its own: the sender keeps the registry entries and
  // re-refuses every pass while the condition holds, so the pill stays up until
  // someone fixes it. An EXEMPTION does not — the next pass a minute later
  // reports none — so a reboot-exempted mass reap is visible for one sweep
  // interval and only to a browser polling at that moment. Left as-is
  // deliberately: an exempted reap is the DESIGNED path out of a reboot, not a
  // fault, and latching it for an hour would put amber on every host after every
  // restart, which is the boy-who-cried-wolf failure this line is styled to
  // avoid. If a mass reap ever needs a durable record, it wants a server-side
  // latch with its own timestamp, not a longer read of this field.
  const exemption = h.reaperExemption || null;
  if (exemption) parts.push(`mass reap (${exemption})`);

  const why: string[] = [];
  if (stale) {
    why.push(
      ageMs === null
        ? "This host's last sweep report carries a timestamp that does not parse."
        : `This host's sweep has not reported for ${liveDuration(ageMs)} — longer ` +
          `than the ${liveDuration(REAPER_FRESH_MS)} that buys reaper coverage, so its ` +
          `launchd job may be dead.`,
    );
  }
  if (refused) {
    why.push(
      "The >50% safety valve REFUSED a mass reap: the sweep believed more than " +
        "half the claude processes this host has registered were dead. Its `ps` " +
        "check may be broken, or the machine really did empty — until it is " +
        "resolved, rows the sweep believes are dead are still on this panel.",
    );
  }
  if (exemption) {
    why.push(
      `A mass reap was allowed past the valve because ${
        Object.hasOwn(REAPER_EXEMPTIONS, exemption)
          ? REAPER_EXEMPTIONS[exemption]
          : `of the exemption "${exemption}"`
      }.`,
    );
  }
  if (!why.length) {
    why.push(
      `The pid sweep last ran ${liveDuration(ageMs ?? 0)} ago. It checks every ` +
        "session that has sent a hook event and retires the ones whose process is gone.",
    );
  }

  return {
    text: parts.join(" · "),
    warn: stale || refused || !!exemption,
    title: why.join(" ") + boundNote,
  };
}
