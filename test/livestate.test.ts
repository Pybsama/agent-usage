import { expect, test, describe } from "bun:test";
import {
  AGENT_FINISH_TOLERANCE_MS,
  AGENT_LINGER_MS,
  agentLiveState,
  agentWindowMs,
  isFoldedIdle,
  lastActiveAtMs,
  liveState,
  LOCAL_SIGNAL_LAG_MS,
  MAX_SIGNAL_SKEW_MS,
  REMOTE_SIGNAL_LAG_MS,
  signalLagByHost,
  WORKING_WINDOW_MS,
  type LiveSessionState,
  type LiveSignals,
} from "../src/livestate";
import { HeartbeatStore, parseHeartbeat, type Heartbeat } from "../src/heartbeat";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const T0 = 1_700_000_000_000;

function hb(over: Partial<Heartbeat> = {}): Heartbeat {
  return {
    host: "example-laptop",
    sessionId: "s1",
    cwd: "/Users/rune/source/private/claude-usage",
    model: "Fable 5",
    contextPct: 20,
    contextTokens: 100_000,
    sessionCostUSD: 1.5,
    sessionDurationMs: 60_000,
    sessionName: "a session",
    capturedAt: new Date(T0).toISOString(),
    ...over,
  };
}

/** No DB signals, local host — counters alone decide. */
const QUIET: LiveSignals = { transcriptMaxTsMs: null, runningAgentCount: 0, signalLagMs: 0 };

describe("liveState", () => {
  test("advancing counters read as working", () => {
    const first = liveState(null, hb(), QUIET, T0);
    // Nothing to compare the first beat against, so it can only start idle.
    expect(first.state).toBe("idle");
    expect(first.lastAdvancedAtMs).toBeNull();

    const second = liveState(first, hb({ sessionCostUSD: 1.6 }), QUIET, T0 + 10_000);
    expect(second.state).toBe("working");
    expect(second.sinceMs).toBe(T0 + 10_000);
    expect(second.lastAdvancedAtMs).toBe(T0 + 10_000);

    // contextTokens alone is enough too (a cache-read-only turn barely moves cost).
    const third = liveState(second, hb({ sessionCostUSD: 1.6, contextTokens: 101_000 }), QUIET, T0 + 20_000);
    expect(third.state).toBe("working");
    expect(third.lastAdvancedAtMs).toBe(T0 + 20_000);
  });

  test("flat counters past the working window read as idle", () => {
    const working = liveState(
      liveState(null, hb(), QUIET, T0),
      hb({ sessionCostUSD: 1.6 }),
      QUIET,
      T0 + 10_000,
    );
    expect(working.state).toBe("working");
    // Still inside the 90s window: a flat beat does NOT end the turn.
    const flat = liveState(working, hb({ sessionCostUSD: 1.6 }), QUIET, T0 + 60_000);
    expect(flat.state).toBe("working");
    // Past it, with nothing else saying otherwise.
    const gone = liveState(flat, hb({ sessionCostUSD: 1.6 }), QUIET, T0 + 10_000 + WORKING_WINDOW_MS + 1);
    expect(gone.state).toBe("idle");
  });

  test("a flat heartbeat preserves the state AND its sinceMs", () => {
    const a = liveState(null, hb(), QUIET, T0);
    const b = liveState(a, hb({ sessionCostUSD: 1.6 }), QUIET, T0 + 10_000);
    const c = liveState(b, hb({ sessionCostUSD: 1.6 }), QUIET, T0 + 30_000);
    const d = liveState(c, hb({ sessionCostUSD: 1.6 }), QUIET, T0 + 50_000);
    // "working 40s" must count from when work started, not from the last beat.
    expect(d.state).toBe("working");
    expect(d.sinceMs).toBe(T0 + 10_000);

    // ...and the same holds for a run of idle beats.
    const idle1 = liveState(d, hb({ sessionCostUSD: 1.6 }), QUIET, T0 + 200_000);
    const idle2 = liveState(idle1, hb({ sessionCostUSD: 1.6 }), QUIET, T0 + 260_000);
    expect(idle2.state).toBe("idle");
    expect(idle2.sinceMs).toBe(idle1.sinceMs);
  });

  test("transcript growth reads as working with the counters flat (the long-Bash case)", () => {
    // A single 30-minute Bash call freezes both counters; the transcript is the
    // only thing that still moves.
    const prev: LiveSessionState = {
      state: "idle",
      sinceMs: T0,
      lastCounters: { sessionCostUSD: 1.5, contextTokens: 100_000 },
      lastAdvancedAtMs: T0 - 600_000,
      lastSignalAtMs: null,
    };
    const next = liveState(
      prev,
      hb(),
      { transcriptMaxTsMs: T0 - 30_000, runningAgentCount: 0, signalLagMs: 0 },
      T0,
    );
    expect(next.state).toBe("working");
    // The transcript did not move a COUNTER, so the advance clock is untouched.
    expect(next.lastAdvancedAtMs).toBe(T0 - 600_000);
  });

  test("a remote host's 2.5-minute-old transcript still reads as working", () => {
    // The whole point of signalLagMs: a mac pro's rows arrive after an rsync
    // push plus an ingest pass, so a hard-working remote session NEVER has a
    // transcript timestamp inside a bare 90s window.
    const prev: LiveSessionState = {
      state: "idle",
      sinceMs: T0,
      lastCounters: { sessionCostUSD: 1.5, contextTokens: 100_000 },
      lastAdvancedAtMs: null,
      lastSignalAtMs: null,
    };
    const remote = liveState(
      prev,
      hb(),
      { transcriptMaxTsMs: T0 - 150_000, runningAgentCount: 0, signalLagMs: REMOTE_SIGNAL_LAG_MS },
      T0,
    );
    expect(remote.state).toBe("working");

    // The same signal on the LOCAL host (lag 0) is simply too old to count —
    // there is no push delay to forgive there.
    const local = liveState(
      prev,
      hb(),
      { transcriptMaxTsMs: T0 - 150_000, runningAgentCount: 0, signalLagMs: 0 },
      T0,
    );
    expect(local.state).toBe("idle");
  });

  test("remote transcript SILENCE never establishes idle on its own", () => {
    // Counters (from the machine itself, in the beat we just received) say the
    // session is working; the DB has nothing at all for it — a brand-new or
    // not-yet-synced session. A DB signal may only ever extend `working`.
    const first = liveState(null, hb(), { ...QUIET, signalLagMs: REMOTE_SIGNAL_LAG_MS }, T0);
    const second = liveState(
      first,
      hb({ sessionCostUSD: 2.0 }),
      { transcriptMaxTsMs: null, runningAgentCount: 0, signalLagMs: REMOTE_SIGNAL_LAG_MS },
      T0 + 10_000,
    );
    expect(second.state).toBe("working");

    // ...and an ANCIENT transcript timestamp is equally powerless against them.
    const third = liveState(
      second,
      hb({ sessionCostUSD: 2.0 }),
      {
        transcriptMaxTsMs: T0 - 86_400_000,
        runningAgentCount: 0,
        signalLagMs: REMOTE_SIGNAL_LAG_MS,
      },
      T0 + 20_000,
    );
    expect(third.state).toBe("working");
  });

  test("a running delegated agent reads as working even with everything else flat", () => {
    const prev: LiveSessionState = {
      state: "idle",
      sinceMs: T0,
      lastCounters: { sessionCostUSD: 1.5, contextTokens: 100_000 },
      lastAdvancedAtMs: null,
      lastSignalAtMs: null,
    };
    expect(
      liveState(prev, hb(), { transcriptMaxTsMs: null, runningAgentCount: 2, signalLagMs: 0 }, T0)
        .state,
    ).toBe("working");
    // ...and with no running agent the same flat session is honestly idle: the
    // signal only ever turns `working` ON.
    expect(liveState(prev, hb(), QUIET, T0).state).toBe("idle");
  });

  test("the sender's own clock is never a time source", () => {
    // capturedAt an hour in the future (or a day in the past) changes nothing:
    // every instant in the decision comes from the server's receive clock.
    const base = liveState(null, hb(), QUIET, T0);
    const future = liveState(
      base,
      hb({ sessionCostUSD: 1.6, capturedAt: new Date(T0 + 3_600_000).toISOString() }),
      QUIET,
      T0 + 10_000,
    );
    const past = liveState(
      base,
      hb({ sessionCostUSD: 1.6, capturedAt: new Date(T0 - 86_400_000).toISOString() }),
      QUIET,
      T0 + 10_000,
    );
    expect(future).toEqual(past);
    expect(future.sinceMs).toBe(T0 + 10_000);
    expect(future.lastAdvancedAtMs).toBe(T0 + 10_000);

    // A missing capturedAt is likewise a non-event.
    expect(
      liveState(base, hb({ sessionCostUSD: 1.6, capturedAt: null }), QUIET, T0 + 10_000),
    ).toEqual(future);
  });

  test("a counter appearing or vanishing counts as movement", () => {
    // A torn status-line write (seen in the wild) drops a field; the next full
    // beat brings it back. Ignoring absent keys would let that mask real work.
    const base = liveState(null, hb(), QUIET, T0);
    const torn = liveState(base, hb({ sessionCostUSD: null }), QUIET, T0 + 10_000);
    expect(torn.state).toBe("working");
    expect(torn.lastCounters.sessionCostUSD).toBeUndefined();
    const whole = liveState(torn, hb(), QUIET, T0 + 20_000);
    expect(whole.lastAdvancedAtMs).toBe(T0 + 20_000);
  });
});

describe("signalLagByHost", () => {
  test("local roots get the local ingest lag, pushed remotes the push+ingest one", () => {
    const lag = signalLagByHost(
      [
        { dir: "/Users/rune/.claude/projects", host: "mini" },
        { dir: "data/remote/macpro", host: "macpro", remote: true },
      ],
      "mini",
    );
    // NOT 0: the dashboard's own ingest loop runs once a minute, so even a
    // local row is up to a minute old before it can be seen here.
    expect(lag.mini).toEqual({ lagMs: LOCAL_SIGNAL_LAG_MS, remote: false });
    expect(lag.macpro).toEqual({ lagMs: REMOTE_SIGNAL_LAG_MS, remote: true });
    expect(LOCAL_SIGNAL_LAG_MS).toBeGreaterThanOrEqual(60_000);
    // The allowance covers rsync push (60s) + ingest (60s) with margin.
    expect(REMOTE_SIGNAL_LAG_MS).toBeGreaterThanOrEqual(120_000);
  });

  test("bare STRING roots are this machine, not an empty map", () => {
    // `resolveRoots` hands back plain strings for positional roots and for the
    // no-config default — the common single-machine setup. Skipping them left
    // the map empty, so every host fell through to the REMOTE default and the
    // panel labelled the local machine a synced host.
    const lag = signalLagByHost(["/Users/rune/.claude/projects"], "mini");
    expect(lag.mini).toEqual({ lagMs: LOCAL_SIGNAL_LAG_MS, remote: false });
    // A RootConfig with no explicit host is local too, and lands on the same key.
    expect(signalLagByHost([{ dir: "/x" }], "mini").mini?.remote).toBe(false);
  });

  test("a host declared twice with conflicting settings warns (last write still wins)", () => {
    const dupes: string[] = [];
    const lag = signalLagByHost(
      [
        { dir: "/local", host: "macpro" },
        { dir: "data/remote/macpro", host: "macpro", remote: true },
      ],
      "mini",
      { onDuplicate: (h) => dupes.push(h) },
    );
    expect(dupes).toEqual(["macpro"]);
    expect(lag.macpro).toEqual({ lagMs: REMOTE_SIGNAL_LAG_MS, remote: true });
    // Declaring the same host twice IDENTICALLY is not a conflict.
    const quiet: string[] = [];
    signalLagByHost(
      [
        { dir: "/a", host: "mini" },
        { dir: "/b", host: "mini" },
      ],
      "mini",
      { onDuplicate: (h) => quiet.push(h) },
    );
    expect(quiet).toEqual([]);
  });
});

describe("folding at ingest time, not poll time", () => {
  // The bug this whole split exists for: with the fold happening only inside
  // GET /api/live, a session's clock froze whenever nobody was polling.
  test("no polls for 110s, then one poll: idle, and BACKDATED", () => {
    // Beats keep arriving every 10s while no browser is open. Each one folds
    // the counter signal on the ingest path.
    let st = liveState(null, hb(), null, T0);
    st = liveState(st, hb({ sessionCostUSD: 1.6 }), null, T0 + 10_000);
    expect(st.state).toBe("working");
    const stoppedAt = T0 + 10_000;
    for (let t = 20_000; t <= 110_000; t += 10_000) {
      st = liveState(st, hb({ sessionCostUSD: 1.6 }), null, T0 + t);
    }
    // 110s after the last move, the ingest path alone has it idle already...
    expect(st.state).toBe("idle");
    // ...and dated to when the 90s window EXPIRED, not to the beat that noticed.
    expect(st.sinceMs).toBe(stoppedAt + WORKING_WINDOW_MS);

    // The first poll after all that must not fabricate freshness.
    const polled = liveState(st, null, QUIET, T0 + 115_000);
    expect(polled.state).toBe("idle");
    expect(polled.sinceMs).toBe(stoppedAt + WORKING_WINDOW_MS);
    // 15s of idleness (105s since the last move, less the 90s window), not "idle 0s".
    expect(T0 + 115_000 - polled.sinceMs).toBe(15_000);
  });

  test("re-polling with no new evidence is idempotent", () => {
    let st = liveState(null, hb(), null, T0);
    st = liveState(st, hb({ sessionCostUSD: 1.6 }), null, T0 + 10_000);
    const a = liveState(st, null, QUIET, T0 + 20_000);
    const b = liveState(a, null, QUIET, T0 + 25_000);
    const c = liveState(b, null, QUIET, T0 + 30_000);
    expect(c.state).toBe("working");
    expect(c.sinceMs).toBe(a.sinceMs);
    expect(c.lastAdvancedAtMs).toBe(T0 + 10_000);
  });

  test("a transcript signal seen at one poll survives the ingest folds between polls", () => {
    // Counters frozen for 10 minutes; a poll sees fresh transcript rows.
    const prev: LiveSessionState = {
      state: "idle",
      sinceMs: T0,
      lastCounters: { sessionCostUSD: 1.5, contextTokens: 100_000 },
      lastAdvancedAtMs: T0 - 600_000,
      lastSignalAtMs: null,
    };
    const polled = liveState(prev, null, { ...QUIET, transcriptMaxTsMs: T0 - 5_000 }, T0);
    expect(polled.state).toBe("working");
    // A beat arrives 10s later with the counters still flat and no DB access.
    const beat = liveState(polled, hb(), null, T0 + 10_000);
    expect(beat.state).toBe("working");
    expect(beat.sinceMs).toBe(polled.sinceMs);
    // ...and the evidence expires on its own window if no poll renews it.
    const later = liveState(beat, hb(), null, T0 + WORKING_WINDOW_MS + 1_000);
    expect(later.state).toBe("idle");
  });
});

describe("cold state — never observed moving", () => {
  test("a first observation claims no freshness and folds by session age", () => {
    const cold = liveState(null, hb(), QUIET, T0);
    expect(cold.state).toBe("idle");
    expect(cold.lastAdvancedAtMs).toBeNull();
    expect(cold.lastSignalAtMs).toBeNull();
    expect(lastActiveAtMs(cold)).toBeNull();

    // A 23-day-old ghost tab folds IMMEDIATELY on a cold server rather than
    // reading "idle 3s" and staying visible for 30 minutes.
    expect(isFoldedIdle(cold, 23 * 24 * 3_600_000, T0)).toBe(true);
    // A genuinely brand-new session does not.
    expect(isFoldedIdle(cold, 90_000, T0)).toBe(false);
    // ...and neither does anything that is working.
    expect(isFoldedIdle({ ...cold, state: "working" }, 23 * 24 * 3_600_000, T0)).toBe(false);
  });

  test("the first-observation instant never refreshes", () => {
    const a = liveState(null, hb(), QUIET, T0);
    const b = liveState(a, hb(), QUIET, T0 + 600_000);
    expect(b.sinceMs).toBe(a.sinceMs);
  });

  test("once a signal vouches, the fold switches to the real activity clock", () => {
    const cold = liveState(null, hb(), QUIET, T0);
    const seen = liveState(cold, null, { ...QUIET, transcriptMaxTsMs: T0 - 5_000 }, T0);
    expect(lastActiveAtMs(seen)).toBe(T0);
    const later = liveState(seen, null, QUIET, T0 + 31 * 60_000);
    expect(later.state).toBe("idle");
    expect(isFoldedIdle(later, 90_000, T0 + 31 * 60_000)).toBe(true);
  });
});

describe("transcript timestamps from a skewed clock", () => {
  test("rows dated far in the FUTURE are no evidence at all", () => {
    const prev: LiveSessionState = {
      state: "idle",
      sinceMs: T0,
      lastCounters: { sessionCostUSD: 1.5, contextTokens: 100_000 },
      lastAdvancedAtMs: null,
      lastSignalAtMs: null,
    };
    // A host running 10 minutes ahead: without a lower bound this pinned every
    // one of its sessions `working` (ghosts included) for the whole skew.
    const skewed = liveState(
      prev,
      null,
      { ...QUIET, transcriptMaxTsMs: T0 + 600_000, signalLagMs: REMOTE_SIGNAL_LAG_MS },
      T0,
    );
    expect(skewed.state).toBe("idle");

    // Small negative ages are ordinary inter-host jitter and still count.
    const jitter = liveState(
      prev,
      null,
      { ...QUIET, transcriptMaxTsMs: T0 + 5_000, signalLagMs: REMOTE_SIGNAL_LAG_MS },
      T0,
    );
    expect(jitter.state).toBe("working");

    // The boundary itself.
    const edge = (aheadMs: number) =>
      liveState(prev, null, { ...QUIET, transcriptMaxTsMs: T0 + aheadMs }, T0).state;
    expect(edge(MAX_SIGNAL_SKEW_MS)).toBe("working");
    expect(edge(MAX_SIGNAL_SKEW_MS + 1)).toBe("idle");
  });
});

describe("agentLiveState", () => {
  test("an unfinished agent writing rows inside the window is running", () => {
    expect(agentLiveState(T0 - 10_000, null, 0, T0)).toBe("running");
    expect(agentLiveState(T0 - WORKING_WINDOW_MS, null, 0, T0)).toBe("running");
  });

  test("a returned agent lingers briefly, then drops", () => {
    expect(agentLiveState(T0 - 10_000, T0 - 9_000, 0, T0)).toBe("just-finished");
    expect(agentLiveState(T0 - AGENT_LINGER_MS, T0 - AGENT_LINGER_MS, 0, T0)).toBe(
      "just-finished",
    );
    expect(
      agentLiveState(T0 - AGENT_LINGER_MS - 1_000, T0 - AGENT_LINGER_MS - 1_000, 0, T0),
    ).toBeNull();
  });

  test("a RESUMED agent reads running again, not finished forever", () => {
    // A task-notification fires every time an agent stops, and the same agent
    // can be sent another message. Rows written AFTER the recorded finish are
    // the agent plainly still working, so the flag alone never decides.
    expect(agentLiveState(T0 - 5_000, T0 - 60_000, 0, T0)).toBe("running");
  });

  test("the row-vs-finish comparison tolerates cross-file write ordering", () => {
    // The two instants come from different FILES written by different processes
    // (the agent's transcript and its parent's), so their ordering is only
    // approximate. Without tolerance a 1 ms inversion flipped a finished agent
    // back to `running` for a full window — a pulsing chip on a dead agent.
    const finish = T0 - 10_000;
    expect(agentLiveState(finish + 1, finish, 0, T0)).toBe("just-finished");
    expect(agentLiveState(finish + AGENT_FINISH_TOLERANCE_MS, finish, 0, T0)).toBe(
      "just-finished",
    );
    // ...and just past it is a real resume again, which must still read running.
    expect(agentLiveState(finish + AGENT_FINISH_TOLERANCE_MS + 1, finish, 0, T0)).toBe(
      "running",
    );
    // The tolerance is far too narrow to mask a genuine resume (measured in
    // tens of seconds at minimum).
    expect(agentLiveState(T0 - 5_000, T0 - 60_000, 0, T0)).toBe("running");
  });

  test("an agent that stopped writing without returning drops out too", () => {
    // Crashed, cancelled, or simply beyond the allowance: not evidence of
    // anything, so it neither renders nor vouches for the session.
    expect(agentLiveState(T0 - WORKING_WINDOW_MS - 1_000, null, 0, T0)).toBeNull();
    expect(agentLiveState(T0 - 3 * 86_400_000, null, 0, T0)).toBeNull();
    // ...which is what keeps a days-idle ghost session from being unfolded by a
    // stale agent: no verdict, so `runningAgentCount` stays 0.
    const old = T0 - 3 * 86_400_000;
    expect(agentLiveState(old, old, REMOTE_SIGNAL_LAG_MS, T0)).toBeNull();
  });

  test("recency is lag-compensated per host, like every other DB signal", () => {
    // A pushed remote's rows are minutes old even mid-burst. Without the
    // allowance its busiest session would show no running agents at all.
    const age = WORKING_WINDOW_MS + 60_000;
    expect(agentLiveState(T0 - age, null, 0, T0)).toBeNull();
    expect(agentLiveState(T0 - age, null, REMOTE_SIGNAL_LAG_MS, T0)).toBe("running");
    expect(agentLiveState(T0 - age, null, LOCAL_SIGNAL_LAG_MS, T0)).toBe("running");
  });

  test("a future-dated row past the skew bound is no evidence at all", () => {
    // Small negative ages are honest clock drift between machines; a host
    // running minutes ahead would otherwise pin every one of its agents running.
    expect(agentLiveState(T0 + 5_000, null, 0, T0)).toBe("running");
    expect(agentLiveState(T0 + MAX_SIGNAL_SKEW_MS + 1_000, null, 0, T0)).toBeNull();
    expect(agentLiveState(NaN, null, 0, T0)).toBeNull();
    // An unparseable finish instant is ignored, never read as "finished at NaN".
    expect(agentLiveState(T0 - 5_000, NaN, 0, T0)).toBe("running");
  });

  test("the query window covers the widest verdict either state can reach", () => {
    expect(agentWindowMs(0)).toBe(Math.max(WORKING_WINDOW_MS, AGENT_LINGER_MS));
    expect(agentWindowMs(REMOTE_SIGNAL_LAG_MS)).toBe(
      Math.max(WORKING_WINDOW_MS, AGENT_LINGER_MS) + REMOTE_SIGNAL_LAG_MS,
    );
    // Anything the window excludes could only ever have been dropped anyway.
    const oldest = T0 - agentWindowMs(REMOTE_SIGNAL_LAG_MS) - 1;
    expect(agentLiveState(oldest, null, REMOTE_SIGNAL_LAG_MS, T0)).toBeNull();
    expect(agentLiveState(oldest, oldest, REMOTE_SIGNAL_LAG_MS, T0)).toBeNull();
  });
});

describe("derived state across a mirror reload", () => {
  test("a restart resumes the state machine instead of resetting every clock", () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-usage-livestate-"));
    const path = join(dir, "heartbeats.json");
    try {
      const nowMs = Date.now();
      const a = new HeartbeatStore({ path, mirrorIntervalMs: 0 });
      const beat = parseHeartbeat(hb() as unknown)!;
      a.record(beat, { host: "macpro", via: "alias" }, nowMs);
      const rec = a.entries(nowMs)[0]!;
      const derived = liveState(null, beat, QUIET, nowMs);
      const working: LiveSessionState = { ...derived, state: "working", sinceMs: nowMs - 240_000 };
      a.setDerived(rec, working, nowMs);
      a.mirror(nowMs, true);

      // A deploy restarts the process; the store reloads from the mirror.
      const b = new HeartbeatStore({ path });
      const reloaded = b.entries(nowMs)[0]!;
      expect(reloaded.derived).toEqual(working);
      // ...so the very next beat is compared against real counters (rather than
      // reading idle for one beat) and "working 4m" keeps counting.
      const next = liveState(reloaded.derived, hb({ sessionCostUSD: 9 }) , QUIET, nowMs + 10_000);
      expect(next.state).toBe("working");
      expect(next.sinceMs).toBe(nowMs - 240_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
