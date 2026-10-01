// LIVE layer (live-agents v2, PR 7): the HOST-LOCAL PID REAPER — the only thing
// that can notice a session that died without saying so.
//
// WHY THIS EXISTS. PR 6 made session existence a TOLD fact: a record lives until
// a `SessionEnd` tombstones it or the told-idle bound ages it out. PR 0h then
// measured the hole in that contract on both machines: `kill -9` emits NOTHING,
// and Ctrl-C twice emits nothing either (the process survives it). A session
// that crashes, or whose terminal is killed outright, therefore sits on the panel
// as a healthy idle row for the whole told-idle bound. That bound is what PR 6
// deliberately held at 90 minutes — "shipping 24 h before anything can detect a
// gone session means every crashed session ghosts for a day" — and this module is
// the thing whose arrival lets it go to 24 h.
//
// THE SHAPE. Every hook event writes a tiny file to
// `~/.local/state/claude-usage/sessions/<sessionId>` naming the claude pid that
// owns that session. A sweep (this module in-process on the dashboard host, and
// `scripts/reap-sessions.sh` under launchd on a push-only host) reads that
// registry every 60 s, asks the OS whether each pid is still a live `claude`, and
// tells the dashboard `gone` for the ones that are not.
//
// FOUR THINGS ARE LOAD-BEARING, and each is a failure that was reasoned about
// rather than a precaution:
//
//   1. THE REGISTRY IS NOT IN `$TMPDIR`. macOS clears per-user temp dirs on
//      reboot, so a registry there would be EMPTY exactly when it matters most —
//      the sweep would examine nothing, report a clean pass, and leave a
//      screenful of pre-reboot sessions on the panel. `~/.local/state` survives
//      the reboot, which is what makes the boot-generation check below have
//      anything to work on.
//   2. A PID IS NOT AN IDENTITY. `/clear` mints a NEW session id on the SAME
//      claude process (measured on the mini: both ids on pid 43437), so pid is
//      many-to-one over session ids and the registry is keyed by sessionId,
//      never by pid. The pid is a fact ABOUT an entry, not its name.
//   3. A LIVE PID IS NOT PROOF. Pids are recycled, and a reboot recycles them
//      wholesale. So an entry carries the process's START TIME and the boot
//      generation alongside the pid, and a pid that is alive but whose `comm`
//      is not `claude`, or whose start time no longer matches, is a DIFFERENT
//      process wearing a dead session's number — the session is gone.
//   4. A MASS REAP IS ALMOST ALWAYS A BUG. The valve refuses any pass that would
//      mark more than half this host's CURRENT-BOOT claude PROCESSES gone, and
//      the only thing that exempts it is a VERIFIED "no `claude` process exists
//      on this machine at all". The reboot cohort is not an exemption from that
//      test at all — it is a separate, unconditional reap of the entries whose
//      boot generation is stale; see `planReap`.
//      PROCESSES, not entries, because of point 2: one process that has been
//      `/clear`ed twice owns three session ids, so counting entries made ONE
//      terminal closing read as a 75% mass reap. Measured on the mini
//      2026-08-05 — pid 6966 held 3 of 4 entries, the valve refused, and the
//      three corpses then sat on the panel refusing every subsequent pass.
//   5. EVERY PROBE FAILS CLOSED. `ps` that could not be run, `pgrep` that is
//      missing, a timeout — none of them are answers, and the whole module is
//      built so that "unknown" never reads as "dead" and never as "no claude on
//      this host" — and, since PR 45's review round, never as "stale boot"
//      either: an unprobed entry is `unknown` even when the boot generation
//      drifted, so an UNKNOWN ENTRY IS NEVER REAPED on any path. A pass whose
//      probes are broken reaps nothing at all, and the valve stays engaged (an
//      `unknown` sits in the valve's denominator, not in its numerator). The
//      failure this defends against was
//      the first one found by reading the code: an `execFileSync` that threw for
//      ANY reason returned the same value as "no such process".
//
// The transport is the EXISTING `/api/event` ingress with a `Reaped` event (see
// events.ts): routing `gone` through the same door as `SessionEnd` is what gives
// it the ordering rule, the tombstone shape and the resurrection rule for free,
// rather than a second, subtly different definition of what `gone` means.

import { execFile } from "node:child_process";
import { readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { SESSION_ID_RE } from "./heartbeat";

/**
 * The host-local session registry, written by `capture-hook-event.sh`.
 *
 * DELIBERATELY NOT `$TMPDIR` — see point 1 in the file header. `~/.local/state`
 * is the XDG location for exactly this ("state that should persist between
 * application restarts but is not important enough for the data dir"), and on
 * macOS it has the property that actually matters here: nothing clears it on
 * reboot.
 */
export const DEFAULT_SESSION_REGISTRY_DIR = join(
  homedir(),
  ".local",
  "state",
  "claude-usage",
  "sessions",
);

/**
 * Sweep cadence. The acceptance test's unit — "gone within one reaper interval
 * (60 s) of the window closing" — so it is the interval the promise is written
 * against, not a tuning knob.
 */
export const REAPER_INTERVAL_MS = 60_000;

/**
 * Age at which a registry entry is swept regardless of what its pid says.
 *
 * The backstop for a leak, and leaks are expected rather than hypothetical: a
 * `kill -9`'d session never sends `SessionEnd`, and if the dashboard is
 * unreachable for a long stretch the reap POST fails and the entry is kept for
 * the next pass (deliberately — see `runReaperPass`). Sized above the store's
 * own 24 h told-idle bound so the registry never outlives the record it exists
 * to describe by more than half a day.
 */
export const REGISTRY_MAX_AGE_MS = 36 * 60 * 60_000;

/**
 * Tolerance, in seconds, when comparing two readings of `kern.boottime`.
 *
 * The `sec` field is the one compared and the `usec` field is deliberately
 * ignored: it JITTERS across sleep/wake on macOS (the kernel re-derives boot
 * time from the current clock minus uptime, and those two are re-synced on
 * wake), so a strict comparison of the full struct would report a "reboot" every
 * time the lid opened — and a reboot is one of the two things that EXEMPT a
 * mass reap from the safety valve. A few seconds of slack is far below any real
 * reboot interval and far above the observed jitter.
 */
export const BOOT_SEC_TOLERANCE = 5;

/**
 * Ceiling on registry files read in one pass. `~/.local/state` is ours, so this
 * is not an adversarial bound; it is the same instinct as the store's caps —
 * a runaway writer must not turn a 60 s timer into an unbounded `ps` storm.
 */
export const REGISTRY_MAX_ENTRIES = 512;

/** One session's registry entry, as written by the capture script. */
export interface RegistryEntry {
  /** The file's name: the Claude Code session id this entry is about. */
  sessionId: string;
  /** `$CLAUDE_PID` at the time of the last hook event, comm-verified there. */
  pid: number;
  /**
   * `ps -o lstart=` of that pid when the entry was written, whitespace-collapsed.
   *
   * The pid-reuse guard: a pid alive with a DIFFERENT start time is a different
   * process. Null when the capture script could not read it, in which case the
   * `comm` check is the only guard — deliberately still enough to reap, since
   * requiring it would make a `ps`-less host silently un-reapable.
   */
  startedAt: string | null;
  /** `kern.boottime`'s `sec` field when the entry was written. */
  bootSec: number | null;
  /** File mtime — the age sweep's clock, and nothing else's. */
  writtenAtMs: number;
}

/** What the OS says about one pid right now. */
export interface PidFacts {
  /** `ps -o comm=`, basename only — `claude` for a Claude Code process. */
  comm: string;
  /** `ps -o lstart=`, whitespace-collapsed; compared against the entry's. */
  startedAt: string;
}

/**
 * The three things a pid probe can say, and the third one is the point.
 *
 * `"dead"` is an ANSWER — `ps` ran and reported no such process. `"unknown"` is
 * the absence of one: `ps` could not be run, timed out, or exited in a way that
 * is not "no such process". Collapsing the two (which is what returning `null`
 * for both did) means a host whose `/bin/ps` is missing or slow reads as a host
 * where every session died, which is the single most destructive thing this
 * module can conclude.
 */
export type ProbeResult = PidFacts | "dead" | "unknown";

/**
 * Whether any `claude` process exists here — with the same third answer.
 *
 * `"none"` is the valve's one exemption, so it has to be a MEASUREMENT
 * (`pgrep` exited 1, meaning "ran, matched nothing"). A missing `pgrep`, a
 * PATH without it, or a timeout is `"unknown"`, which exempts nothing.
 */
export type ClaudePresence = "running" | "none" | "unknown";

/**
 * Per-entry verdict.
 *
 * `stale-boot` is dead AND evidence a reboot happened. `unknown` is an entry
 * whose pid could not be probed: it is NOT reaped, and it stays in the valve's
 * denominator, so a pass with broken probes shrinks towards doing nothing
 * instead of towards reaping everything.
 */
export type EntryVerdict = "alive" | "dead" | "stale-boot" | "unknown";

/** Why a >50% pass was allowed through the valve anyway. */
export type ValveExemption = "reboot" | "no-claude";

/** The outcome of one sweep, before any POST is attempted. */
export interface ReaperPlan {
  /** Registry entries considered this pass. */
  examined: number;
  /** The entries to tell the dashboard about, in registry order. */
  dead: RegistryEntry[];
  /**
   * True when the valve refused this pass's CURRENT-BOOT mass reap.
   *
   * Scoped to that cohort rather than to the pass, since PR 45's review round:
   * a stale-boot cohort reaps on its own evidence and is not what the ratio test
   * is about, so a refusal leaves `dead` holding the reboot corpses and nothing
   * else.
   */
  refused: boolean;
  /**
   * Why a pass that would otherwise have been refused, or that bypassed the
   * ratio test entirely, was allowed through.
   *
   *   * `no-claude` — the ratio test fired and a VERIFIED empty `pgrep` exempted
   *     it.
   *   * `reboot` — every entry examined was pre-reboot, so the ratio test had an
   *     empty denominator and never ran. Reported so that a whole-registry reap
   *     is never indistinguishable, on `/api/live`, from an ordinary quiet pass.
   */
  exemption: ValveExemption | null;
  /**
   * Entries whose pid could not be probed at all. Reported because a pass that
   * reaps nothing BECAUSE it could not see anything is a broken host, not a
   * healthy one, and the two must not look the same.
   */
  unknown: number;
  /**
   * The same, counted in the valve's own unit. Held alongside `unknown` rather
   * than replacing it: with this, `currentBootProcesses` and `deadProcesses`
   * account for the whole denominator, which the entry count cannot do once one
   * pid owns several unprobeable entries.
   */
  unknownProcesses: number;
  /**
   * Entries whose boot generation is the current one.
   *
   * Reported because it is the number that makes a refusal explicable, and
   * because getting it wrong is the subtle failure mode this design names
   * explicitly — see `planReap`.
   */
  currentBootEntries: number;
  /**
   * The valve's denominator: DISTINCT PIDS among those entries.
   *
   * Below `currentBootEntries` exactly when some process owns more than one
   * session id, which `/clear` makes routine — see `planReap`.
   */
  currentBootProcesses: number;
  /** The valve's numerator: distinct pids among the current-boot dead. */
  deadProcesses: number;
}

/**
 * Everything `planReap` needs to know about the world, injectable for tests.
 *
 * Both probes are SYNCHRONOUS LOOKUPS over facts already gathered — `planReap`
 * is a pure function over a snapshot. The gathering itself is one batched `ps`
 * and one `pgrep` per pass (`buildReaperContext`), off the event loop.
 */
export interface ReaperContext {
  /** `kern.boottime`'s `sec`, or null when it could not be read. */
  bootSec: number | null;
  /** What the OS says about a pid — including "could not find out". */
  probe: (pid: number) => ProbeResult;
  /** Whether ANY `claude` process exists on this host (`pgrep -x claude`). */
  claudePresence: () => ClaudePresence;
}

/** Two boot-time readings that are the same boot, within the jitter tolerance. */
export function sameBoot(a: number | null, b: number | null): boolean {
  // An unreadable boot time on EITHER side reads as "same boot", which is the
  // conservative direction on both counts: the entry stays in the valve's
  // denominator (so it cannot make a mass reap look small), and it is not
  // auto-reaped as a reboot corpse (so a missing `sysctl` cannot delete a live
  // session's row).
  if (a === null || b === null) return true;
  return Math.abs(a - b) <= BOOT_SEC_TOLERANCE;
}

/**
 * Whether these facts describe the very process the entry was written about.
 *
 * The full identity test: alive, `claude`, and — when the entry recorded one —
 * the SAME start time. An entry with no recorded start time falls back to the
 * `comm` check alone, deliberately: requiring it would make a host whose `ps`
 * failed once silently un-reapable forever.
 */
function isRecordedProcess(entry: RegistryEntry, facts: PidFacts): boolean {
  if (facts.comm !== "claude") return false;
  return entry.startedAt === null || facts.startedAt === entry.startedAt;
}

/**
 * Judge ONE registry entry against the OS.
 *
 * The order is the confidence order, with ONE cross-check that PR 45's review
 * round added and that is worth its cost:
 *
 * A stale boot generation used to be decided without touching the pid at all,
 * on the reasoning that after a reboot every recorded pid is meaningless. True
 * — but `kern.boottime` is DERIVED (the kernel re-computes it as now minus
 * uptime, and both are re-synced on wake), so a "stale boot generation" is not
 * only produced by reboots: a clock correction larger than `BOOT_SEC_TOLERANCE`
 * across a sleep/wake produces one too, and that verdict reaps EVERY session on
 * the host, unconditionally, valve and all. So before honouring it, ask the pid:
 * if it is alive, is `claude`, and carries the START TIME the entry recorded,
 * then this process cannot have been born before the boot the entry claims to
 * predate — the boot reading drifted, and the pid evidence wins. One `ps`
 * lookup out of a batch the pass already took, against a whole class of
 * host-wide false reaps.
 *
 * The start time is REQUIRED for that override (`entry.startedAt === null` does
 * not qualify), because after a genuine reboot a recycled pid whose `comm`
 * happens to be `claude` is exactly what the boot check exists to catch.
 */
export function judgeEntry(
  entry: RegistryEntry,
  ctx: ReaperContext,
): EntryVerdict {
  const facts = ctx.probe(entry.pid);
  if (!sameBoot(entry.bootSec, ctx.bootSec)) {
    if (
      typeof facts === "object" &&
      entry.startedAt !== null &&
      isRecordedProcess(entry, facts)
    ) {
      return "alive";
    }
    // ...and a cross-check the probe could not answer is not a cross-check. A
    // stale-boot verdict reaps unconditionally — outside the valve, on evidence
    // that is derived rather than measured — so it may only be honoured when
    // the pid was actually asked and did not vouch for the entry. Otherwise the
    // guard above is disabled in exactly the circumstance it was written for:
    // a pass whose `ps` is broken (the module's own rule 5), where every other
    // verdict correctly degrades to `unknown` and this one alone escalated to a
    // host-wide wipe.
    if (facts === "unknown") return "unknown";
    return "stale-boot";
  }
  // The probe could not answer. NOT dead: see `ProbeResult`.
  if (facts === "unknown") return "unknown";
  // No such process: the ordinary case, and the one the whole module is for.
  if (facts === "dead") return "dead";
  // Alive, but it is not claude — the pid was recycled by something else. Or
  // alive, claude, and a DIFFERENT claude: same number, different process, which
  // is the one case where every cheaper check says "alive" and the session is
  // nonetheless gone.
  return isRecordedProcess(entry, facts) ? "alive" : "dead";
}

/**
 * Decide which entries this pass would reap, and whether the valve allows it.
 *
 * THE VALVE'S DENOMINATOR IS THE DISTINCT PIDS OF CURRENT-BOOT ENTRIES — not
 * live pids, and (since 2026-08-05) not entries. Two separate mistakes are
 * being avoided, and the fix for each is what makes the other tempting:
 *
 *   * NOT LIVE PIDS. "Live" cannot mean "pid still running", because then an
 *     all-dead pass — the exact pass most worth refusing — is a division with
 *     an empty denominator, which no ratio test can catch. So the denominator
 *     is drawn from REGISTERED entries, dead ones included. Pre-reboot entries
 *     are excluded, or a stack of corpses from three boots ago would make every
 *     future mass reap look like a small fraction of a large host.
 *   * NOT ENTRIES. Entries are session ids, and pid → sessionId is many-to-one
 *     (point 2 in the file header: `/clear` mints a new id on the same
 *     process). Deaths arrive per PROCESS, so one terminal closing retires
 *     every id that process accumulated — and the entry count read that as a
 *     mass reap. Measured on the mini 2026-08-05: pid 6966 held 3 of the host's
 *     4 entries, so its ordinary exit scored 75% and was refused, whereupon the
 *     three corpses stayed in the denominator and re-refused every later pass
 *     until the 36 h `REGISTRY_MAX_AGE_MS` backstop. By pid it is 1 of 2, which
 *     passes. The refusal this test exists for — something really did kill most
 *     of the host's claudes — still scores the same, because those are distinct
 *     processes.
 *
 * THE REBOOT COHORT IS NOT AN EXEMPTION, since PR 45's review round. It used to
 * be: one stale-boot entry anywhere in the registry set `exemption = "reboot"`
 * and let the ENTIRE pass through, current-boot corpses included. That is two
 * unrelated claims welded together — "these four entries predate the reboot" is
 * evidence about those four entries and says nothing whatever about whether
 * this boot's twelve sessions really all died. A machine rebooted this morning
 * with one leftover entry therefore spent the rest of the day with its valve
 * disabled. So the two are scoped apart:
 *
 *   * the STALE-BOOT COHORT reaps unconditionally, on its own evidence. Every
 *     session from before the reboot is genuinely gone, and the ratio test has
 *     no bearing on it.
 *   * the CURRENT-BOOT ratio test runs REGARDLESS of whether such a cohort
 *     exists, and its one exemption is `no-claude`: `pgrep -x claude` ran and
 *     matched nothing, so there is no process left that any of these sessions
 *     could belong to. That covers quitting the terminal app and a `kill -9`
 *     sweep, neither of which changes `kern.boottime`. A `pgrep` that could not
 *     be RUN is not that answer and exempts nothing (see `ClaudePresence`).
 *
 * `exemption: "reboot"` survives for the one pass that genuinely bypasses the
 * valve: an all-stale-boot registry, where the denominator is zero and the ratio
 * test never runs at all. Without it that pass — which can reap every entry the
 * host has — reported `exemption: null, refused: false`, indistinguishable on
 * `/api/live` from a quiet pass that found nothing to do.
 *
 * LOGOUT IS NOT A VALVE CASE. It arrives as `SessionEnd{reason:"logout"}` on the
 * ordinary event path (the reason enum carries it, and PR 6 routes it to gone),
 * so it never reaches here as a mass reap needing an exemption.
 */
export function planReap(entries: RegistryEntry[], ctx: ReaperContext): ReaperPlan {
  const verdicts = entries.map((e) => [e, judgeEntry(e, ctx)] as const);
  // `unknown` verdicts sit in `currentBoot` and NOT in `deadCurrent`: they are
  // in the denominator (so a host whose probes are failing cannot make a mass
  // reap look like a small fraction) and out of the numerator (so they are never
  // reaped). Both halves of failing closed.
  const currentBoot = verdicts.filter(([, v]) => v !== "stale-boot");
  const staleBoot = verdicts.filter(([, v]) => v === "stale-boot").map(([e]) => e);
  const deadCurrent = currentBoot.filter(([, v]) => v === "dead").map(([e]) => e);

  // THE RATIO IS OVER PIDS, and a pid with a LIVE current-boot entry is not in
  // the numerator even when another entry recorded that same number before it
  // was recycled. That pid demonstrably has a running claude on it, so it is
  // not evidence of a death — and counting it as one was its own wedge: the
  // recycled entry's verdicts are stable across passes, so the pass refused
  // identically forever, which is the shape this whole change is removing.
  const currentBootPids = new Set(currentBoot.map(([e]) => e.pid));
  const livePids = new Set(
    currentBoot.filter(([, v]) => v === "alive").map(([e]) => e.pid),
  );
  const deadPids = new Set(
    deadCurrent.map((e) => e.pid).filter((pid) => !livePids.has(pid)),
  );

  let refused = false;
  let exemption: ValveExemption | null = null;
  // Strictly MORE than half. A host with one session, whose one session died, is
  // 100% and must still be reapable — which is why the exemption exists and why
  // `no-claude` is the one that covers it: one dead session on an otherwise
  // claude-less machine passes on the exemption, not on the ratio.
  if (currentBootPids.size > 0 && deadPids.size * 2 > currentBootPids.size) {
    if (ctx.claudePresence() === "none") exemption = "no-claude";
    else refused = true;
  }
  // The valve was never consulted (empty denominator) and the whole registry is
  // being reaped. Say so.
  if (exemption === null && !refused && staleBoot.length > 0 && currentBoot.length === 0) {
    exemption = "reboot";
  }

  return {
    examined: entries.length,
    dead: refused ? staleBoot : [...staleBoot, ...deadCurrent],
    refused,
    exemption,
    currentBootEntries: currentBoot.length,
    currentBootProcesses: currentBootPids.size,
    deadProcesses: deadPids.size,
    unknown: currentBoot.filter(([, v]) => v === "unknown").length,
    unknownProcesses: new Set(
      currentBoot.filter(([, v]) => v === "unknown").map(([e]) => e.pid),
    ).size,
  };
}

/**
 * Parse one registry file's body. Unknown keys are ignored, so a future field
 * costs a reader nothing; a missing `pid` is the only fatal omission.
 */
export function parseRegistryEntry(
  sessionId: string,
  text: string,
  writtenAtMs: number,
): RegistryEntry | null {
  let pid: number | null = null;
  let startedAt: string | null = null;
  let bootSec: number | null = null;
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq);
    const v = line.slice(eq + 1).trim();
    if (k === "pid") {
      const n = Number(v);
      // MACOS'S PID RANGE, not the wire field's wider bound. This number is
      // about to be handed to `ps -p` alongside every other entry's, and a pid
      // above the host's maximum makes `ps` reject the whole invocation with
      // `process id too large` — so one garbage entry would take the entire
      // batch's answer with it. Anything out of range is a malformed entry.
      if (Number.isInteger(n) && n > 0 && n <= 99_999) pid = n;
    } else if (k === "start") {
      // Whitespace-collapsed on both sides of the comparison: `ps -o lstart=`
      // pads single-digit days ("Fri Jul  3"), and the two readings can be
      // formatted by different `ps` invocations.
      startedAt = v.replace(/\s+/g, " ") || null;
    } else if (k === "boot") {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) bootSec = n;
    }
  }
  if (pid === null) return null;
  return { sessionId, pid, startedAt, bootSec, writtenAtMs };
}

/**
 * Read the registry directory, dropping entries that are malformed or older than
 * `maxAgeMs` (which are also DELETED — the age sweep that backstops registry
 * leaks, done here because this is the only pass that walks the dir).
 *
 * A missing directory is not an error: it is what a host looks like before the
 * hooks are pasted, and the reaper's correct behaviour there is a clean pass
 * examining nothing.
 */
export function readRegistry(
  dir: string,
  nowMs: number,
  maxAgeMs = REGISTRY_MAX_AGE_MS,
): RegistryEntry[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: RegistryEntry[] = [];
  for (const name of names) {
    const path = join(dir, name);
    let writtenAtMs: number;
    try {
      writtenAtMs = statSync(path).mtimeMs;
    } catch {
      continue;
    }
    // THE AGE SWEEP RUNS FIRST, on EVERY name, and both halves of that are
    // fixes from PR 45's review round:
    //
    //   * before the name check, because the names it used to skip are exactly
    //     the ones nothing else deletes. The capture script's `.<sid>.<pid>`
    //     temp file is left behind whenever a hook process dies between the
    //     write and the `mv`, and `readRegistry` skipping it meant the mini's
    //     registry accumulated them forever. `reap-sessions.sh` has always aged
    //     them out (its `find -delete` does not look at names), so this is also
    //     the two implementations agreeing again.
    //   * before the entry cap, because a cap that `break`s first means entry
    //     513 onward is never aged either — the leak backstop switched off by
    //     the very condition (a full registry) that most needs it.
    if (nowMs - writtenAtMs > maxAgeMs) {
      try {
        unlinkSync(path);
      } catch {
        /* a file we cannot delete is one we simply skip next pass too */
      }
      continue;
    }
    // The file NAME is the session id and reaches `/api/event` as one, so it is
    // held to the same charset the ingress validates — a stray file dropped in
    // this dir must not become a POST body.
    //
    // A LEADING DOT is refused on top of that, and it is not hygiene: the
    // capture script writes each entry to `.<sessionId>.<pid>` and moves it into
    // place, and `SESSION_ID_RE` happily matches that temp name. Reading one
    // would mint a phantom entry for a session id that does not exist, whose pid
    // is by construction dead, which the sweep would then dutifully report gone.
    if (name.startsWith(".") || !SESSION_ID_RE.test(name)) continue;
    // The probe set is capped, the age sweep above is not: `continue`, never
    // `break`.
    if (out.length >= REGISTRY_MAX_ENTRIES) continue;
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    const entry = parseRegistryEntry(name, text, writtenAtMs);
    if (entry) out.push(entry);
  }
  return out;
}

/** What one command did: its exit status, its output, and whether it RAN. */
interface CommandResult {
  /** Exit status, or null when the command could not be run or was killed. */
  status: number | null;
  stdout: string;
  /**
   * Anything the command wrote to stderr.
   *
   * Read, not discarded, because `ps` uses the SAME exit status for "ran,
   * matched nothing" and "your arguments were wrong" — see `probePids`, where
   * telling those apart is the difference between "every session on this host is
   * dead" and "ask again later".
   */
  stderr: string;
}

/**
 * Run one short command OFF THE EVENT LOOP, and report how it went.
 *
 * `execFileSync` was the original shape here and it was wrong twice over. It
 * blocks: the sweep runs inside a `setInterval` in the dashboard's server
 * process, so one `ps` per registry entry — up to 512 of them, each with a 2 s
 * timeout — is a worst case measured in minutes of frozen ingress, on the
 * process that is also serving `/api/live`. And it throws one undifferentiated
 * exception for "no such process", "no such binary" and "timed out", which is
 * the fail-open bug this module now takes some care to avoid. This returns the
 * status instead of throwing, so every caller has to say what each status means.
 *
 * ABSOLUTE PATHS HERE, BARE NAMES IN THE SHELL, and the asymmetry is deliberate
 * rather than drift. This runs inside a long-lived server process whose `PATH`
 * is whatever launchd handed it, so naming `/bin/ps` is both faster and one
 * fewer thing an environment can change under it. `reap-sessions.sh` calls
 * `ps`/`pgrep`/`sysctl` bare because a shell script is the thing you want to be
 * able to run under a stubbed `PATH` — which is exactly how its tests drive the
 * valve's `pgrep` branches, and there is no equivalent seam for a compiled-in
 * absolute path. Both resolve to the same macOS binaries in production.
 */
function run(file: string, args: string[], env?: NodeJS.ProcessEnv): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { encoding: "utf8", timeout: 2000, maxBuffer: 1 << 20, env },
      (err, stdout, stderr) => {
        if (!err) return resolve({ status: 0, stdout, stderr: stderr ?? "" });
        // `code` is the EXIT STATUS when the process ran and exited non-zero,
        // and something else entirely (a string like `ENOENT`, or absent for a
        // timeout kill) when it did not. Only the number is an answer.
        const code = (err as { code?: unknown }).code;
        resolve({
          status: typeof code === "number" ? code : null,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
        });
      },
    );
  });
}

/** `kern.boottime`'s `sec` field, or null when it cannot be read. */
export async function readBootSec(): Promise<number | null> {
  const { status, stdout: out } = await run("/usr/sbin/sysctl", ["-n", "kern.boottime"]);
  if (status !== 0) return null;
  // `[^a-z]` before `sec` on purpose: the line is
  // `{ sec = 1783110258, usec = 673437 }`, and a pattern that can also match
  // inside `usec` reads the MICROSECONDS as the boot generation — a number
  // that changes on every boot AND on nothing else, so every entry would look
  // pre-reboot and every pass would be valve-exempt.
  const m = /(?:^|[^a-z])sec\s*=\s*(\d+)/.exec(out);
  return m ? Number(m[1]) : null;
}

/**
 * Parse ONE line of `ps -o pid=,lstart=,comm=`, or null if it isn't one.
 *
 * The field order is not cosmetic: `comm` can contain spaces (it is a path on
 * many processes) while `pid` is one token and `lstart` is exactly five
 * whitespace-separated ones, so putting the fixed-width fields first makes the
 * split unambiguous. `comm` is reduced to its basename, because a Claude Code
 * process reports a bare `claude` on both machines today and a future build
 * shipping an absolute path must not silently make every session unreapable.
 */
function parsePsLine(line: string): { pid: number; facts: PidFacts } | null {
  const parts = line.trim().split(/\s+/);
  if (parts.length < 7) return null;
  const pid = Number(parts[0]);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const startedAt = parts.slice(1, 6).join(" ");
  const comm = parts.slice(6).join(" ");
  return { pid, facts: { comm: comm.split("/").pop() || comm, startedAt } };
}

/**
 * What the OS says about EVERY pid in the registry — ONE `ps` for the pass.
 *
 * It used to be one `execFileSync` per entry, which is both the blocking cost
 * (see `run`) and a linear pile of forks on the dashboard's own process every
 * 60 s. `ps -p` takes a comma list and prints one line per pid that exists,
 * which is the whole batch in a single call; a pid that is absent from the
 * output ran and was not found, which is the `"dead"` answer.
 *
 * FAILING CLOSED IS THE OTHER HALF. Only two statuses are answers: 0 (ran,
 * printed what it found) and 1 (ran, matched nothing — every pid asked about is
 * dead). Anything else, including "could not run `ps` at all", makes the whole
 * batch `"unknown"`, and an unknown pid is never reaped.
 */
export async function probePids(pids: number[]): Promise<Map<number, ProbeResult>> {
  const out = new Map<number, ProbeResult>();
  const wanted = [...new Set(pids)];
  if (wanted.length === 0) return out;
  const { status, stdout, stderr } = await run(
    "/bin/ps",
    ["-o", "pid=,lstart=,comm=", "-p", wanted.join(",")],
    // `lstart`'s month and weekday names are locale-dependent, and the two
    // readings being compared are taken by different processes (the capture
    // script and this sweep) that may not share an environment.
    { ...process.env, LC_ALL: "C" },
  );
  // `ps` EXITS 1 FOR TWO DIFFERENT THINGS, and this was measured rather than
  // reasoned about: "matched none of these pids" (stdout empty, stderr empty)
  // and "I did not like your arguments" — `ps: process id too large` for a
  // number above the host's pid range, which one garbage registry entry is
  // enough to produce for the WHOLE batch. Reading the second as the first is
  // the batching version of the fail-open bug this module exists to avoid: one
  // malformed entry would report every session on the host as dead.
  if (status !== 0 && !(status === 1 && stderr.trim() === "")) {
    for (const pid of wanted) out.set(pid, "unknown");
    return out;
  }
  const found = new Map<number, PidFacts>();
  if (status === 0) {
    for (const line of stdout.split("\n")) {
      const parsed = parsePsLine(line);
      if (parsed) found.set(parsed.pid, parsed.facts);
    }
  }
  for (const pid of wanted) out.set(pid, found.get(pid) ?? "dead");
  return out;
}

/**
 * Whether any `claude` process exists on this host — the valve's one exemption.
 *
 * THE STATUS IS THE WHOLE ANSWER, and the reason this is not a boolean is the
 * bug it replaces: a `catch` around `execFileSync` returned `false` — "no claude
 * on this host", the exemption that lets a mass reap through — for a missing
 * `pgrep`, a PATH without it, a timeout and a fork failure alike. The one
 * failure mode a safety valve must not have is being disabled by the same
 * breakage that makes its input wrong.
 */
export async function claudePresence(): Promise<ClaudePresence> {
  const { status, stdout } = await run("/usr/bin/pgrep", ["-x", "claude"]);
  if (status === 0) return stdout.trim().length > 0 ? "running" : "unknown";
  // Exit 1 is `pgrep`'s "ran, matched nothing" — a measurement, and the only
  // thing that exempts a mass reap.
  if (status === 1) return "none";
  return "unknown";
}

/**
 * Gather every fact one pass needs, in TWO subprocesses, off the event loop.
 *
 * The context handed to `planReap` is then a pure snapshot lookup, which is what
 * keeps that function a testable function of its inputs rather than something
 * that shells out per entry while holding the server's only thread.
 */
export async function buildReaperContext(pids: number[]): Promise<ReaperContext> {
  const [bootSec, probes, presence] = await Promise.all([
    readBootSec(),
    probePids(pids),
    claudePresence(),
  ]);
  return {
    bootSec,
    probe: (pid) => probes.get(pid) ?? "unknown",
    claudePresence: () => presence,
  };
}

/** What one completed sweep did, as reported to `/api/live`. */
export interface ReaperReport {
  atMs: number;
  examined: number;
  reaped: number;
  refused: boolean;
  exemption: ValveExemption | null;
}

/**
 * Latest sweep report per host — the `lastReaperIso` source.
 *
 * SEPARATE FROM THE GONE EVENTS ON PURPOSE. A pass that examines twelve live
 * sessions and reaps none sends no `Reaped` at all, so without a report of its
 * own "the reaper ran and everything was healthy" and "the reaper has been dead
 * for a week" would be the same observation — which is precisely the state a
 * silent background job most needs to be able to deny.
 */
export class ReaperReports {
  private readonly byHost = new Map<string, ReaperReport>();
  private readonly maxHosts: number;

  constructor(maxHosts = 64) {
    this.maxHosts = maxHosts;
  }

  record(host: string, report: ReaperReport): void {
    this.byHost.set(host, report);
    // Map iteration is insertion order; re-`set`ting an existing host keeps its
    // position, so this drops the hosts first seen longest ago.
    for (const k of this.byHost.keys()) {
      if (this.byHost.size <= this.maxHosts) break;
      this.byHost.delete(k);
    }
  }

  get(host: string): ReaperReport | null {
    return this.byHost.get(host) ?? null;
  }

  /**
   * Every host that has ever reported a pass, in first-seen order.
   *
   * Exists so `/api/live` can render a host that has a reaper but no live
   * sessions at all: that host group is built from live RECORDS, so a machine
   * whose sessions have all ended vanishes from the payload entirely — taking
   * `lastReaperIso` with it, and with it the only evidence that the sweep on
   * that machine is still running. "No sessions" and "no reaper" are exactly the
   * two states this class exists to tell apart.
   */
  hosts(): string[] {
    return [...this.byHost.keys()];
  }

  /** Whether `host` reported a pass within `freshMs` — see `HeartbeatStore`. */
  isFresh(host: string, nowMs: number, freshMs: number): boolean {
    const r = this.byHost.get(host);
    return r !== undefined && nowMs - r.atMs <= freshMs;
  }
}

/**
 * How long a window of applied reaps is remembered, per host.
 *
 * One minute is one sweep interval, so the cap below is "what one pass may do",
 * which is the unit a runaway sweep actually arrives in.
 */
export const REAP_WINDOW_MS = 60_000;

/**
 * Slack added to the per-host reap cap.
 *
 * The cap is a fraction of the host's live rows, and a fraction is the wrong
 * shape at the small end: a host with one live session, or three, must still be
 * able to have all of them end normally within a minute. Two is above the
 * observed churn of a real machine and far below a wipe.
 */
export const REAP_WINDOW_SLACK = 2;

/**
 * THE SERVER'S OWN BOUND ON REAPING — the second half of the safety valve.
 *
 * The valve in `planReap` is the SENDER's, and a sender-side check is advisory
 * by construction: `reap-sessions.sh` runs on a machine the dashboard does not
 * control, an older copy of it may still be installed there, and the ingress it
 * POSTs to is unauthenticated on the tailnet. So the exact failure the valve
 * exists to prevent — one broken host wiping its whole panel — is reachable
 * without the valve ever having been consulted.
 *
 * This is the answer: per host, per rolling window, refuse to APPLY more reaps
 * than half of that host's live rows plus a little slack. It is deliberately not
 * a copy of the valve (it has no idea what a boot generation is, and cannot: it
 * sees one session at a time) but the same instinct at the other end of the
 * wire, sized so that ordinary attrition never touches it and a wipe always
 * does. A refused reap is answered 200 with a distinct outcome, so the sender
 * KEEPS its registry entry and retries next pass — the cap costs a real dead
 * session one interval, not its only chance of being noticed.
 *
 * IT IS A RATE LIMIT, NOT A CEILING, and the difference is worth being exact
 * about because "bounds the damage" reads like the latter. A sender that keeps
 * retrying a wipe still converges on one: roughly half the rows go in the first
 * window, half of the rest in the next, and a host is empty after two or three
 * minutes. What actually STOPS a wrong wipe is elsewhere — the sender's >50%
 * valve, the host-match check, the never-creates and never-arms rules, and the
 * 15 s revival grace that lets a wrongly reaped live session come straight back
 * on its own heartbeat. This window only slows a runaway down, which is exactly
 * what is needed to keep one broken sweep from blanking a panel between two
 * polls, and to leave a `refused` line in the log while it is happening.
 */
export class ReapWindow {
  private readonly byHost = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly slack: number;
  private readonly maxHosts: number;

  constructor(windowMs = REAP_WINDOW_MS, slack = REAP_WINDOW_SLACK, maxHosts = 64) {
    this.windowMs = windowMs;
    this.slack = slack;
    this.maxHosts = maxHosts;
  }

  /**
   * May this host tombstone one more session right now, given how many live rows
   * it currently has? Records the reap when the answer is yes.
   *
   * THE DENOMINATOR IS THE HOST'S ROW COUNT AT THE START OF THE WINDOW —
   * `liveRows` (what is left) plus what this window has already tombstoned. It
   * has to be reconstructed that way rather than read live, because each applied
   * reap REMOVES a live row: a denominator that shrinks with the numerator would
   * make the cap tighten as it was used, and a host with three sessions could
   * never lose its third one.
   */
  allow(host: string, liveRows: number, nowMs: number): boolean {
    const cutoff = nowMs - this.windowMs;
    const applied = (this.byHost.get(host) ?? []).filter((t) => t > cutoff);
    if (applied.length >= Math.floor((liveRows + applied.length) / 2) + this.slack) {
      // Kept (pruned) even on refusal, so a flood cannot age its own window out
      // by never being allowed to write to it.
      this.byHost.set(host, applied);
      return false;
    }
    applied.push(nowMs);
    this.byHost.set(host, applied);
    // Bounded like every other per-host map fed by an unauthenticated ingress;
    // Map iteration is insertion order, so this drops the oldest host.
    for (const k of this.byHost.keys()) {
      if (this.byHost.size <= this.maxHosts) break;
      this.byHost.delete(k);
    }
    return true;
  }

  /**
   * Give back the slot `allow` just granted, for a reap that did NOT tombstone.
   *
   * `allow` has to run BEFORE the transition — it is the thing that decides
   * whether the transition happens at all — but not every permitted reap lands.
   * A `Reaped` that loses to a newer watermark comes back `stale`: nothing was
   * tombstoned, and the sender, which only deletes its registry entry on
   * `applied`/`tombstoned`, sends the very same reap again next pass. Without a
   * refund one such entry burns a slot a minute forever, and the budget that is
   * supposed to be protecting this host's rows is spent on a session that is
   * never going to be reaped — a live-lock in the direction of NOT reaping the
   * genuinely dead ones queued behind it.
   *
   * Matched on the exact instant `allow` recorded, so it can only ever remove a
   * slot this pass put there.
   */
  refund(host: string, nowMs: number): void {
    const applied = this.byHost.get(host);
    if (applied === undefined) return;
    const i = applied.lastIndexOf(nowMs);
    if (i >= 0) applied.splice(i, 1);
  }
}

/** Everything `runReaperPass` needs beyond the registry itself. */
export interface ReaperPassOptions {
  dir: string;
  nowMs: number;
  ctx?: ReaperContext;
  maxAgeMs?: number;
  /**
   * Tell the dashboard one session is gone. Returns whether the claim LANDED —
   * a reap that could not be delivered must not delete its registry entry, or a
   * dashboard that was asleep for one tick would leave the row on the panel with
   * nothing left to notice it again.
   *
   * "Landed" means TOMBSTONED (or already tombstoned, or unknown to the server).
   * A claim the server accepted but did not act on — one the record's watermark
   * ruled stale, one the server's own per-host reap cap refused — must answer
   * `false`, which is the fix for the same losing-the-retry bug the shell had:
   * a `stale` verdict is 200 and is NOT a tombstone, so deleting on it left a
   * dead session on the panel for the whole told-idle bound with nothing left
   * anywhere that could notice it again.
   */
  reap: (sessionId: string) => boolean | Promise<boolean>;
}

/**
 * One complete sweep: read, judge, valve, report, delete what was reaped.
 *
 * Used directly by the in-process sweep on the dashboard host.
 * `scripts/reap-sessions.sh` is the same algorithm in shell for a push-only host
 * that has no server process of its own — the duplication is inherent to there
 * being two kinds of host, and both are tested against the same cases.
 */
export async function runReaperPass(opts: ReaperPassOptions): Promise<ReaperReport> {
  const entries = readRegistry(opts.dir, opts.nowMs, opts.maxAgeMs);
  const ctx: ReaperContext = opts.ctx ?? (await buildReaperContext(entries.map((e) => e.pid)));
  const plan = planReap(entries, ctx);
  let reaped = 0;
  for (const entry of plan.dead) {
    if (!(await opts.reap(entry.sessionId))) continue;
    reaped++;
    try {
      // THE RE-CHECK: mtime and parsed identity. Everything between reading the registry and getting
      // here is asynchronous — one `ps`, one `pgrep`, and a `Reaped` the server
      // may have taken a moment over — and a `claude --resume` in that window
      // rewrites this exact file with a LIVE pid. Deleting the file we planned
      // against would then delete a live session's registration and leave it
      // unreapable until its next hook event. Only the file this pass actually
      // judged is ours to remove. The mtime alone cannot say so: a rewrite in
      // the same mtime tick leaves it unchanged, so the parsed identity has to
      // match too.
      const path = join(opts.dir, entry.sessionId);
      if (statSync(path).mtimeMs !== entry.writtenAtMs) continue;
      const now = parseRegistryEntry(entry.sessionId, readFileSync(path, "utf8"), entry.writtenAtMs);
      if (
        now?.pid !== entry.pid ||
        now.startedAt !== entry.startedAt ||
        now.bootSec !== entry.bootSec
      ) {
        continue;
      }
      unlinkSync(path);
    } catch {
      /* already gone, or not ours to delete — the age sweep is the backstop */
    }
  }
  return {
    atMs: opts.nowMs,
    examined: plan.examined,
    reaped,
    refused: plan.refused,
    exemption: plan.exemption,
  };
}
