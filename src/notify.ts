// LIVE layer (live-agents PR 4): optional forwarding of the two attention-worthy
// live events to a user-supplied command.
//
// The panel is a page you have to be looking at. Two of its states are worth
// knowing about when you are NOT looking — a session waiting at a permission
// prompt, and a long-running session that just went quiet — so `notifyCommand`
// hands those to whatever the user already uses for notifications (ntfy,
// terminal-notifier, a shell script). It is OFF unless configured: this
// dashboard has never pushed anything at anyone, and a monitoring tool that
// starts making noise the moment you upgrade it is a bad neighbour.
//
// Three rules define the whole module, and each one is a way this could
// otherwise hurt the thing it observes:
//
//   1. NEVER ON THE REQUEST PATH. `forward` returns as soon as the child is
//      spawned; nothing awaits its exit, and every failure — a missing binary,
//      a non-zero exit, a spawn that throws — is logged and swallowed. A
//      notifier that can 500 `/api/heartbeat` would take down the live layer to
//      deliver a push about it.
//   2. NO SHELL, EVER. The command is an ARGV ARRAY handed to `Bun.spawn`
//      verbatim; the payload goes in on STDIN as JSON. There is no string to
//      interpolate a session title into, so a session named `; rm -rf ~` is a
//      seven-character title and nothing else. This is why the config field is
//      an array rather than the string a `sh -c` design would need.
//   3. RATE-LIMITED PER SESSION PER EVENT. A session can only earn one forward
//      of each kind every `NOTIFY_MIN_INTERVAL_MS`. The state machine already
//      only fires these on transitions, so this is the backstop for a session
//      that flaps (answer a prompt, hit another one, answer it) — the failure
//      mode it prevents is a phone that buzzes twelve times in a minute, which
//      is how a useful notification becomes one you turn off.

import { hasFinishedHint, type LiveSessionState } from "./livestate";

/** Minimum spacing between forwards of the SAME event for the SAME session. */
export const NOTIFY_MIN_INTERVAL_MS = 3 * 60_000;

/**
 * Ceiling on remembered (session, event) pairs.
 *
 * The map is fed by whatever is in the heartbeat store, which is itself capped —
 * so this is belt to that braces, and it bounds the notifier independently of
 * anything upstream. Trimming costs at worst one extra forward for a session
 * that has been quiet long enough to fall out of a full map.
 */
const MAX_RATE_KEYS = 1024;

/** How long a forwarding child may run before it is killed. */
export const NOTIFY_KILL_AFTER_MS = 10_000;

/** How long after the SIGTERM a still-running child is SIGKILLed. */
export const NOTIFY_HARD_KILL_GRACE_MS = 1_000;

/** The two events worth waking someone for. */
export type NotifyEventKind = "needs-attention" | "done-hint";

/**
 * Which of the two events a fold just STARTED, given the state it replaced.
 *
 * Lives here rather than inline in the server for the reason `livestate.ts`
 * gives for itself: this is a timing decision, easy to get subtly wrong, and it
 * has to be checkable at fixed instants without a server or a clock.
 *
 * Both tests compare the two STAMPS rather than the two `state` words. That is
 * what makes a SECOND permission prompt (a new `needsAttentionAtMs` while the
 * row is already red) its own event, and what keeps a run of identical folds —
 * the poll path re-folds every 10 s per open browser — from re-firing the first
 * one.
 *
 * The done-hint carries an extra condition, `hasFinishedHint`, and it is not
 * belt-and-braces: `finishedHintUntilMs` is derived from a BACKDATED `sinceMs`,
 * so the first fold to notice a session that went quiet fifteen minutes ago
 * arms a hint that has ALREADY expired. The row correctly renders nothing;
 * without this test the push said "probably finished" about it anyway. A
 * restart, or the first poll after a gap with no browser open, produces exactly
 * that — which is to say it fired on the schedule of the DASHBOARD's downtime
 * rather than the session's.
 */
export function startedEvents(
  prev: LiveSessionState | null,
  next: LiveSessionState,
  nowMs: number,
): NotifyEventKind[] {
  const fired: NotifyEventKind[] = [];
  if (
    next.needsAttentionAtMs !== null &&
    next.needsAttentionAtMs !== (prev?.needsAttentionAtMs ?? null)
  ) {
    fired.push("needs-attention");
  }
  if (
    next.finishedHintUntilMs !== null &&
    next.finishedHintUntilMs !== (prev?.finishedHintUntilMs ?? null) &&
    hasFinishedHint(next, nowMs)
  ) {
    fired.push("done-hint");
  }
  return fired;
}

/** The JSON object written to the command's stdin. One line, newline-terminated. */
export interface NotifyPayload {
  event: NotifyEventKind;
  /** Dashboard host label (`mini` / `macpro`), not the raw hostname. */
  host: string;
  sessionId: string;
  /** Normalized project of the session's rows, or a cwd fallback; may be null. */
  project: string | null;
  /** The session's live title, when the blob carried one. */
  title: string | null;
  /**
   * For `needs-attention`, the sanitized excerpt of the CLI's hook message
   * ("Claude needs your permission to use Bash"). Null for `done-hint`, which
   * has no message of its own.
   */
  message: string | null;
  /** Server-clock instant of the event, ISO 8601. */
  at: string;
}

/**
 * How a child process is started. Injected so the tests can assert what would
 * have been spawned without spawning anything — the real one is `Bun.spawn`.
 */
export type SpawnFn = (cmd: string[], stdin: Uint8Array) => void;

export interface NotifierOptions {
  /** Argv array from `config.notifyCommand`; null/empty disables forwarding. */
  command?: string[] | null;
  spawn?: SpawnFn;
  minIntervalMs?: number;
  /** Called instead of `console.warn` in tests. */
  onError?: (message: string) => void;
}

/** The default spawner: no shell, payload on stdin, output discarded. */
const bunSpawn: SpawnFn = (cmd, stdin) => {
  const proc = Bun.spawn({
    cmd,
    stdin,
    // The child's output is not ours to relay: a chatty notifier would
    // interleave with the server's own log, and its stderr is its business.
    stdout: "ignore",
    stderr: "ignore",
  });
  // Not awaited — see rule 1. The timer is the only thing that keeps a wedged
  // child (a notifier waiting on a network that isn't there) from accumulating
  // one process per event for the life of the server.
  //
  // SIGTERM first, then SIGKILL a second later: a curl blocked in a syscall, or
  // a notifier that traps TERM to "finish sending", ignores the polite signal —
  // and a kill that a wedged child can decline is not a bound on anything. The
  // second timer is cleared by the same `exited` handler as the first, so a
  // child that does die on TERM is never signalled twice.
  const kill = setTimeout(() => {
    try {
      proc.kill();
    } catch {
      // Already gone, which is the good case.
    }
  }, NOTIFY_KILL_AFTER_MS);
  const hardKill = setTimeout(() => {
    try {
      proc.kill("SIGKILL");
    } catch {
      // Already gone, which is the good case.
    }
  }, NOTIFY_KILL_AFTER_MS + NOTIFY_HARD_KILL_GRACE_MS);
  const done = () => {
    clearTimeout(kill);
    clearTimeout(hardKill);
  };
  void proc.exited.then(done, done);
};

/**
 * Fire-and-forget forwarder for the two live events, rate-limited per session.
 *
 * `enabled` is false when no command is configured, which is the default and
 * the case every existing deployment is in. Callers do not have to check it:
 * `forward` on a disabled notifier is a no-op that returns false.
 */
export class Notifier {
  private readonly command: string[] | null;
  private readonly spawnFn: SpawnFn;
  private readonly minIntervalMs: number;
  private readonly onError: (message: string) => void;
  private readonly lastSentMs = new Map<string, number>();

  constructor(opts: NotifierOptions = {}) {
    const cmd = opts.command ?? null;
    this.command = cmd && cmd.length ? [...cmd] : null;
    this.spawnFn = opts.spawn ?? bunSpawn;
    this.minIntervalMs = opts.minIntervalMs ?? NOTIFY_MIN_INTERVAL_MS;
    this.onError = opts.onError ?? ((m) => console.warn(m));
  }

  get enabled(): boolean {
    return this.command !== null;
  }

  /**
   * Forward one event, unless forwarding is disabled or this session already
   * had one of this kind recently. Returns whether a child was spawned, which
   * is what the tests assert on; no caller does anything with it.
   */
  forward(payload: NotifyPayload, nowMs: number): boolean {
    if (!this.command) return false;
    const key = `${payload.event}:${payload.sessionId}`;
    const last = this.lastSentMs.get(key);
    if (last !== undefined && nowMs - last < this.minIntervalMs) return false;
    try {
      // Newline-terminated so a `while read line` consumer works, and so does
      // `jq` on a stream of them.
      this.spawnFn(this.command, new TextEncoder().encode(`${JSON.stringify(payload)}\n`));
    } catch (e) {
      // A missing binary lands here. Logged once per event rather than
      // disabling the notifier: the command may come back (a notifier daemon
      // restarting), and silently giving up on notifications is worse than a
      // repeated line in a log nobody reads.
      //
      // The rate-limit slot is deliberately NOT consumed on this path, and the
      // return is false: a spawn that never happened must not suppress the next
      // three minutes of that event for that session, and `forward`'s contract
      // is "was a child spawned". A transient failure (a notifier binary being
      // replaced mid-upgrade) would otherwise cost the event it failed on AND
      // the one after it.
      this.onError(
        `[live] notifyCommand failed to spawn (${this.command[0]}): ${(e as Error).message}`,
      );
      return false;
    }
    this.lastSentMs.set(key, nowMs);
    this.trim(nowMs);
    return true;
  }

  /** Drop the oldest rate-limit keys once the map outgrows its ceiling. */
  private trim(nowMs: number): void {
    if (this.lastSentMs.size <= MAX_RATE_KEYS) return;
    for (const [k, v] of this.lastSentMs) {
      if (nowMs - v >= this.minIntervalMs) this.lastSentMs.delete(k);
    }
    // Map iteration is insertion order, so this sheds the least recently added.
    for (const k of this.lastSentMs.keys()) {
      if (this.lastSentMs.size <= MAX_RATE_KEYS) break;
      this.lastSentMs.delete(k);
    }
  }
}
