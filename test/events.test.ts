// The hook-event pipeline (live-agents v2, PR 6): wire validation, the rate
// ceiling, and the transition table.
//
// The transition tests are the ones that matter. Every one of them is a
// scenario PR 0h actually exercised on one or both machines — a denied tool
// call, an ESC interrupt, an internal `SubagentStop`, a background task waking
// a session — because the whole reason this layer exists is that the previous
// one was built on a signal nobody had measured.

import { describe, expect, test } from "bun:test";
import {
  EVENT_SHED_EXEMPT,
  HEADLESS_ENTRYPOINT,
  HOOK_EVENTS,
  isInternalSubagentStop,
  parseHookEvent,
  SESSION_END_GONE_REASONS,
  TokenBucket,
  type HookEvent,
} from "../src/events";
import {
  applyHookEvent,
  emptyLiveState,
  IN_TOOL_MAX_AGE_MS,
  isGone,
  liveState,
  TOLD_DECAY_MS,
  type LiveSessionState,
} from "../src/livestate";

const T0 = Date.UTC(2026, 6, 29, 12, 0, 0);
const SID = "7f1c2d3e-4b5a-6789-abcd-ef0123456789";

/** One event as the capture script would send it, with sane defaults. */
function ev(over: Partial<HookEvent> & { event: HookEvent["event"] }): HookEvent {
  return {
    host: "example-laptop",
    sessionId: SID,
    source: null,
    reason: null,
    toolName: null,
    toolUseId: null,
    agentId: null,
    agentType: null,
    sessionTitle: null,
    model: null,
    cwd: "/Users/rune/source/private/claude-usage",
    entrypoint: "cli",
    pid: 4242,
    capturedAtMs: T0,
    ...over,
  };
}

/** Apply a sequence, threading the state through. Returns the final state. */
function run(
  start: LiveSessionState | null,
  steps: Array<[HookEvent, number]>,
): LiveSessionState {
  let s = start;
  for (const [e, at] of steps) s = applyHookEvent(s, e, at).next;
  return s ?? emptyLiveState(T0);
}

describe("parseHookEvent", () => {
  test("accepts the shape the capture script emits", () => {
    const p = parseHookEvent({
      host: "example-laptop",
      sessionId: SID,
      event: "PreToolUse",
      toolName: "Bash",
      toolUseId: "toolu_01ABC",
      cwd: "/tmp/x",
      entrypoint: "cli",
      pid: 4242,
      capturedAt: T0,
    });
    expect(p).not.toBeNull();
    expect(p!.event).toBe("PreToolUse");
    expect(p!.toolUseId).toBe("toolu_01ABC");
    expect(p!.capturedAtMs).toBe(T0);
  });

  test("rejects bodies with no usable identity or an unknown event", () => {
    expect(parseHookEvent(null)).toBeNull();
    expect(parseHookEvent([{ host: "h" }])).toBeNull();
    expect(parseHookEvent({ host: "h", sessionId: SID })).toBeNull();
    expect(parseHookEvent({ host: "h", sessionId: "a b", event: "Stop" })).toBeNull();
    expect(parseHookEvent({ host: "", sessionId: SID, event: "Stop" })).toBeNull();
    // An unknown event name is refused rather than stored as a bare pulse: this
    // server would have no idea whether it meant "started" or "ended".
    expect(parseHookEvent({ host: "h", sessionId: SID, event: "SessionSuspend" })).toBeNull();
    expect(parseHookEvent({ host: "h", sessionId: SID, event: "PermissionDenied" })).toBeNull();
  });

  test("every registered event name parses, and the set is the one the installer prints", () => {
    for (const name of HOOK_EVENTS) {
      expect(parseHookEvent({ host: "h", sessionId: SID, event: name })).not.toBeNull();
    }
    // Measured on both hosts across two deliberate denials: it never fires.
    expect(HOOK_EVENTS as readonly string[]).not.toContain("PermissionDenied");
    // Fired on the mini, not on the mac pro's probe — registered either way.
    expect(HOOK_EVENTS as readonly string[]).toContain("PostCompact");
  });

  test("optional fields degrade to null instead of failing the event", () => {
    const p = parseHookEvent({ host: "h", sessionId: SID, event: "Stop", toolUseId: 7, cwd: 3 });
    expect(p!.toolUseId).toBeNull();
    expect(p!.cwd).toBeNull();
    // Empty `agent_type` normalizes to null, which is exactly what the
    // internal-`SubagentStop` filter keys on.
    expect(parseHookEvent({ host: "h", sessionId: SID, event: "SubagentStop", agentType: "" })!
      .agentType).toBeNull();
  });

  test("a wildly future watermark is refused rather than installed", () => {
    // A watermark far in the future would silently discard the rest of that
    // session's events for as long as the record lived.
    const p = parseHookEvent({ host: "h", sessionId: SID, event: "Stop", capturedAt: 9e15 });
    expect(p!.capturedAtMs).toBeNull();
  });
});

describe("TokenBucket", () => {
  test("a tool-heavy turn is accepted in full", () => {
    // PR 0h gate (e): 24 tool events in 23 s sustained, peak 6 in any one
    // second. Nothing about a real turn may ever be shed.
    const b = new TokenBucket();
    let ok = 0;
    for (let i = 0; i < 24; i++) if (b.take("macpro", T0 + i * 1000)) ok++;
    expect(ok).toBe(24);
    const burst = new TokenBucket();
    let peak = 0;
    for (let i = 0; i < 6; i++) if (burst.take("macpro", T0)) peak++;
    expect(peak).toBe(6);
  });

  test("a genuine flood is shed, but never a terminal event", () => {
    const b = new TokenBucket();
    let shed = 0;
    for (let i = 0; i < 200; i++) if (!b.take("macpro", T0)) shed++;
    expect(shed).toBeGreaterThan(0);
    // The same exhausted bucket still lets a `Stop` through — `Stop` clears the
    // whole in-tool set, and shedding it leaves a finished session pinned
    // working until an age bound expires.
    for (const name of [
      "Stop",
      "SessionStart",
      "SessionEnd",
      "UserPromptSubmit",
      "PostToolUse",
      "PostToolUseFailure",
    ]) {
      expect(EVENT_SHED_EXEMPT.has(name)).toBe(true);
      expect(b.take("macpro", T0, true)).toBe(true);
    }
  });

  test("UserPromptSubmit is exempt — it is the LAST clear a denial or an interrupt has", () => {
    // Amendment 4, and a measured failure: a headless flood emptied the host's
    // bucket, the next real prompt was shed, and the arm it would have cleared
    // sat for the full IN_TOOL_MAX_AGE_MS holding a finished session `working`.
    // A denial can end with no `Stop` at all and an ESC interrupt emits nothing
    // whatsoever, so for those turns this event is not one clear among several.
    const b = new TokenBucket();
    for (let i = 0; i < 200; i++) b.take("macpro", T0);
    expect(b.take("macpro", T0, EVENT_SHED_EXEMPT.has("PreToolUse"))).toBe(false);
    expect(b.take("macpro", T0, EVENT_SHED_EXEMPT.has("UserPromptSubmit"))).toBe(true);
  });

  test("the internal summariser is recognised without reaching any of this", () => {
    expect(isInternalSubagentStop(ev({ event: "SubagentStop", agentId: "ag1", agentType: null }))).toBe(true);
    expect(isInternalSubagentStop(ev({ event: "SubagentStop", agentId: "ag1", agentType: "Explore" }))).toBe(false);
    expect(isInternalSubagentStop(ev({ event: "Stop" }))).toBe(false);
    // The wire form is an EMPTY STRING; `parseHookEvent` normalises it to null,
    // which is what makes one predicate cover both.
    expect(parseHookEvent({ host: "h", sessionId: SID, event: "SubagentStop", agentType: "" })!.agentType).toBeNull();
  });

  test("the bucket is per host, and refills", () => {
    const b = new TokenBucket();
    for (let i = 0; i < 100; i++) b.take("macpro", T0);
    expect(b.take("macpro", T0)).toBe(false);
    // One machine flooding must not cost the other one anything.
    expect(b.take("mini", T0)).toBe(true);
    // ...and two seconds later the flooded host is whole again.
    expect(b.take("macpro", T0 + 2_000)).toBe(true);
  });
});

describe("the transition table", () => {
  test("UserPromptSubmit works, Stop idles, and the clock is the told instant", () => {
    const s1 = applyHookEvent(null, ev({ event: "UserPromptSubmit" }), T0).next;
    expect(s1.toldState).toBe("working");
    expect(s1.state).toBe("working");
    expect(s1.sinceMs).toBe(T0);
    const s2 = applyHookEvent(s1, ev({ event: "Stop", capturedAtMs: T0 + 60_000 }), T0 + 60_000)
      .next;
    expect(s2.toldState).toBe("idle");
    expect(s2.state).toBe("idle");
    // Told idle is dated to the instant the CLI said the turn ended — there is
    // no working window to backdate through, because nothing is being estimated.
    expect(s2.sinceMs).toBe(T0 + 60_000);
  });

  test("SessionStart is existence only and never resets a working session", () => {
    const working = applyHookEvent(null, ev({ event: "UserPromptSubmit" }), T0).next;
    // `SessionEnd{resume}` then `SessionStart{resume}` on the SAME id is what
    // `claude --resume` does; blanking the state there would be a false idle.
    const resumed = run(working, [
      [ev({ event: "SessionEnd", reason: "resume", capturedAtMs: T0 + 1_000 }), T0 + 1_000],
      [ev({ event: "SessionStart", source: "resume", capturedAtMs: T0 + 2_000 }), T0 + 2_000],
    ]);
    expect(isGone(resumed)).toBe(false);
    expect(resumed.toldState).toBe("working");
    expect(resumed.sinceMs).toBe(T0);
  });

  test("a brand-new SessionStart lands open/idle", () => {
    const s = applyHookEvent(null, ev({ event: "SessionStart", source: "startup" }), T0).next;
    expect(s.toldState).toBe("idle");
  });

  test("SessionEnd branches on the real 2.1.220 reason enum", () => {
    const gone = (reason: string) =>
      isGone(applyHookEvent(null, ev({ event: "SessionEnd", reason }), T0).next);
    // Measured on both hosts: `/clear` ends the session AND mints a new id, so
    // the old id never emits again and must not survive as a ghost.
    expect(gone("clear")).toBe(true);
    expect(gone("prompt_input_exit")).toBe(true);
    expect(gone("logout")).toBe(true);
    expect(gone("other")).toBe(true);
    // `resume` immediately precedes a SessionStart on the same id.
    expect(gone("resume")).toBe(false);
    expect(gone("bypass_permissions_disabled")).toBe(false);
    // An unknown reason is not gone — the PR 7 reaper decides, and a wrong
    // tombstone is worse than a late one.
    expect(gone("something-new")).toBe(false);
    expect(SESSION_END_GONE_REASONS.has("resume")).toBe(false);
  });

  test("Stop is unconditional — a background task waking a session cannot underflow", () => {
    // Hazard 1 (mini): a backgrounded task's completion produced an assistant
    // turn and a `Stop` with no preceding `UserPromptSubmit` at all.
    const s = applyHookEvent(null, ev({ event: "Stop" }), T0).next;
    expect(s.toldState).toBe("idle");
    expect(Object.keys(s.inTool)).toEqual([]);
  });

  test("SubagentStop with an empty agent_type is ignored ENTIRELY", () => {
    // Hazard 3 (mini): an internal title/summary agent trails almost every
    // `Stop` by ~2 s with a fresh agent_id. Treated as a pulse, it would flip
    // every told-idle session back to working two seconds after each turn.
    const idle = applyHookEvent(null, ev({ event: "Stop" }), T0).next;
    const after = applyHookEvent(
      idle,
      ev({ event: "SubagentStop", agentId: "abf234d98bcd6336b", agentType: null, capturedAtMs: T0 + 2_000 }),
      T0 + 2_000,
    );
    expect(after.outcome).toBe("ignored");
    expect(after.next.toldState).toBe("idle");
    // ...and it does not even advance the ordering clock, so a real event that
    // raced it is not discarded against a watermark an internal agent set.
    expect(after.next.toldWatermarkMs).toBe(T0);
  });

  test("a real SubagentStop is a pulse and never a set member", () => {
    const s = run(null, [
      [ev({ event: "UserPromptSubmit" }), T0],
      [
        ev({
          event: "SubagentStop",
          agentId: "abf234d98bcd6336b",
          agentType: "Explore",
          capturedAtMs: T0 + 5_000,
        }),
        T0 + 5_000,
      ],
    ]);
    expect(s.toldState).toBe("working");
    expect(Object.keys(s.inTool)).toEqual([]);
    expect(s.toldPulseAtMs).toBe(T0 + 5_000);
  });

  test("the compaction chip is set by PreCompact and cleared three ways", () => {
    const set = () => applyHookEvent(null, ev({ event: "PreCompact" }), T0).next;
    expect(set().compactionPending).toBe(true);
    // PostCompact (fired on the mini)...
    expect(
      applyHookEvent(set(), ev({ event: "PostCompact", capturedAtMs: T0 + 1 }), T0 + 1).next
        .compactionPending,
    ).toBe(false);
    // ...SessionStart{source:compact}, which arrives on the SAME session id...
    expect(
      applyHookEvent(set(), ev({ event: "SessionStart", source: "compact", capturedAtMs: T0 + 1 }), T0 + 1)
        .next.compactionPending,
    ).toBe(false);
    // ...and the next Stop, for the mac pro where PostCompact never fired.
    expect(
      applyHookEvent(set(), ev({ event: "Stop", capturedAtMs: T0 + 1 }), T0 + 1).next
        .compactionPending,
    ).toBe(false);
  });
});

describe("the in-tool set", () => {
  test("parallel tool calls converge to empty, and the first clear frees no sibling", () => {
    // The mac pro measured three `PreToolUse` before any `PostToolUse`. A
    // boolean here would be cleared by the first sibling to finish.
    let s = run(null, [[ev({ event: "UserPromptSubmit" }), T0]]);
    for (const id of ["tu-a", "tu-b", "tu-c"]) {
      s = applyHookEvent(s, ev({ event: "PreToolUse", toolUseId: id, capturedAtMs: T0 + 1 }), T0 + 1).next;
    }
    expect(Object.keys(s.inTool).sort()).toEqual(["tu-a", "tu-b", "tu-c"]);
    s = applyHookEvent(s, ev({ event: "PostToolUse", toolUseId: "tu-a", capturedAtMs: T0 + 2 }), T0 + 2).next;
    expect(Object.keys(s.inTool).sort()).toEqual(["tu-b", "tu-c"]);
    s = applyHookEvent(s, ev({ event: "PostToolUseFailure", toolUseId: "tu-b", capturedAtMs: T0 + 3 }), T0 + 3).next;
    s = applyHookEvent(s, ev({ event: "PostToolUse", toolUseId: "tu-c", capturedAtMs: T0 + 4 }), T0 + 4).next;
    expect(Object.keys(s.inTool)).toEqual([]);
  });

  test("a subagent's tool hooks pulse but never arm — the ids are the PARENT's", () => {
    const s = run(null, [
      [ev({ event: "UserPromptSubmit" }), T0],
      [ev({ event: "PreToolUse", toolUseId: "tu-sub", agentId: "ag1", capturedAtMs: T0 + 1 }), T0 + 1],
    ]);
    expect(Object.keys(s.inTool)).toEqual([]);
    expect(s.toldState).toBe("working");
  });

  test("A FAKE 20-MINUTE BASH CALL STAYS WORKING THROUGHOUT — the named acceptance test", () => {
    // The plan's acceptance test, clock-injected: submit a prompt, run a
    // three-minute (here twenty-minute) Bash call, and assert the session is
    // still working at every instant in between, with NO events arriving. This
    // is the whole reason the set suspends the decay: the CLI emits nothing at
    // all between `PreToolUse` and `PostToolUse`, so there is no evidence to
    // decay against and the arm IS the evidence.
    let s = run(null, [
      [ev({ event: "UserPromptSubmit" }), T0],
      [ev({ event: "PreToolUse", toolName: "Bash", toolUseId: "tu-long", capturedAtMs: T0 + 1_000 }), T0 + 1_000],
    ]);
    for (let m = 1; m <= 20; m++) {
      // A poll every minute, with nothing to fold but the clock — exactly what
      // `/api/live` does. The old decay would have fired at minute 10.
      s = liveState(s, null, { transcriptMaxTsMs: null, runningAgentCount: 0, signalLagMs: 0 }, T0 + m * 60_000);
      expect(s.state).toBe("working");
      expect(s.inferred).toBe(false);
    }
    const done = applyHookEvent(
      s,
      ev({ event: "PostToolUse", toolUseId: "tu-long", capturedAtMs: T0 + 20 * 60_000 + 5_000 }),
      T0 + 20 * 60_000 + 5_000,
    ).next;
    expect(Object.keys(done.inTool)).toEqual([]);
    const stopped = applyHookEvent(
      done,
      ev({ event: "Stop", capturedAtMs: T0 + 20 * 60_000 + 6_000 }),
      T0 + 20 * 60_000 + 6_000,
    ).next;
    expect(stopped.state).toBe("idle");
  });

  test("a lost PostToolUse cannot pin a session working forever", () => {
    // The ESC-interrupt case measured on both hosts: mid-tool, the interrupt
    // emits NOTHING, so the arm has no clearing event at all.
    let s = run(null, [
      [ev({ event: "UserPromptSubmit" }), T0],
      [ev({ event: "PreToolUse", toolUseId: "tu-x", capturedAtMs: T0 + 1_000 }), T0 + 1_000],
    ]);
    const past = T0 + IN_TOOL_MAX_AGE_MS + TOLD_DECAY_MS + 60_000;
    s = liveState(s, null, null, past);
    expect(s.toldState).toBe("idle");
    expect(s.inferred).toBe(true);
  });

  test("interrupt -> no Stop -> the next UserPromptSubmit clears the set and the red row", () => {
    let s = run(null, [
      [ev({ event: "UserPromptSubmit" }), T0],
      [ev({ event: "PreToolUse", toolUseId: "tu-x", capturedAtMs: T0 + 1_000 }), T0 + 1_000],
    ]);
    // The permission dialog raised a needs-attention stamp that nothing clears
    // (ESC-dismissing it emits no event — measured on both hosts).
    s = { ...s, needsAttentionAtMs: T0 + 2_000, attentionMessage: "Claude needs your permission" };
    s = applyHookEvent(s, ev({ event: "UserPromptSubmit", capturedAtMs: T0 + 90_000 }), T0 + 90_000).next;
    expect(Object.keys(s.inTool)).toEqual([]);
    expect(s.needsAttentionAtMs).toBeNull();
    expect(s.state).toBe("working");
  });

  test("denial -> no Stop -> the next UserPromptSubmit clears the set and the red row", () => {
    // Contradiction 2 (mini): after a denial the model did not continue — two
    // full turns produced ZERO `Stop` events. A denied `PreToolUse` arms and
    // nothing ever clears it but the next prompt or the decay.
    let s = run(null, [
      [ev({ event: "UserPromptSubmit" }), T0],
      [ev({ event: "PreToolUse", toolName: "Write", toolUseId: "tu-denied", capturedAtMs: T0 + 1_000 }), T0 + 1_000],
    ]);
    expect(Object.keys(s.inTool)).toEqual(["tu-denied"]);
    s = { ...s, needsAttentionAtMs: T0 + 7_000, attentionMessage: "permission to use Write" };
    s = applyHookEvent(s, ev({ event: "UserPromptSubmit", capturedAtMs: T0 + 120_000 }), T0 + 120_000).next;
    expect(Object.keys(s.inTool)).toEqual([]);
    expect(s.needsAttentionAtMs).toBeNull();
  });
});

describe("the ordering rule", () => {
  test("a PostToolUse that overtakes its Stop is discarded", () => {
    const stopped = run(null, [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0],
      [ev({ event: "PreToolUse", toolUseId: "tu-1", capturedAtMs: T0 + 1_000 }), T0 + 1_000],
      [ev({ event: "Stop", capturedAtMs: T0 + 5_000 }), T0 + 5_000],
    ]);
    expect(stopped.state).toBe("idle");
    // The straggler carries an OLDER watermark, so terminal precedence falls
    // out of the comparison rather than needing a case of its own.
    const raced = applyHookEvent(
      stopped,
      ev({ event: "PostToolUse", toolUseId: "tu-1", capturedAtMs: T0 + 4_000 }),
      T0 + 6_000,
    );
    expect(raced.outcome).toBe("stale");
    expect(raced.next.state).toBe("idle");
  });

  test("equal watermarks are accepted — receive order is the tie-break", () => {
    // Two `PreToolUse` at the IDENTICAL millisecond were measured on the mac
    // pro. Discarding ties would drop one arm and leave the set unbalanced.
    let s = applyHookEvent(null, ev({ event: "PreToolUse", toolUseId: "a", capturedAtMs: T0 }), T0).next;
    const r = applyHookEvent(s, ev({ event: "PreToolUse", toolUseId: "b", capturedAtMs: T0 }), T0);
    expect(r.outcome).toBe("applied");
    expect(Object.keys(r.next.inTool).sort()).toEqual(["a", "b"]);
  });

  test("a post-tombstone straggler is discarded against the tombstone", () => {
    const gone = run(null, [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0],
      [ev({ event: "SessionEnd", reason: "prompt_input_exit", capturedAtMs: T0 + 10_000 }), T0 + 10_000],
    ]);
    expect(isGone(gone)).toBe(true);
    const straggler = applyHookEvent(
      gone,
      ev({ event: "PostToolUse", toolUseId: "tu-1", capturedAtMs: T0 + 9_000 }),
      T0 + 11_000,
    );
    expect(straggler.outcome).toBe("stale");
    expect(isGone(straggler.next)).toBe(true);
    // Even a straggler with NO watermark at all (a sender with no perl) is
    // refused: it would otherwise sail past the comparison and un-kill it.
    const noWatermark = applyHookEvent(
      gone,
      ev({ event: "PostToolUse", toolUseId: "tu-1", capturedAtMs: null }),
      T0 + 11_000,
    );
    expect(isGone(noWatermark.next)).toBe(true);
  });

  test("reaped -> resumed -> reappears: a newer SessionStart revives the record", () => {
    // Claude Code REUSES the session id on `--resume` (measured), so a
    // tombstone must not brick that session for its whole TTL.
    const gone = run(null, [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0],
      [ev({ event: "SessionEnd", reason: "other", capturedAtMs: T0 + 10_000 }), T0 + 10_000],
    ]);
    expect(isGone(gone)).toBe(true);
    const revived = applyHookEvent(
      gone,
      ev({ event: "SessionStart", source: "resume", capturedAtMs: T0 + 600_000 }),
      T0 + 600_000,
    );
    expect(revived.outcome).toBe("applied");
    expect(isGone(revived.next)).toBe(false);
    // ...but an OLDER SessionStart does not: it is a straggler from before the
    // exit, not evidence the session came back.
    const stale = applyHookEvent(
      gone,
      ev({ event: "SessionStart", source: "startup", capturedAtMs: T0 + 5_000 }),
      T0 + 601_000,
    );
    expect(stale.outcome).toBe("stale");
    expect(isGone(stale.next)).toBe(true);
  });
});

describe("the ordering rule gates TRANSITIONS, not set membership", () => {
  test("a delayed sibling PreToolUse still arms, and holds the session through a long tool call", () => {
    // The sequence, all of it ordinary: A starts, A finishes (the watermark is
    // now A's end), and only then does B's `PreToolUse` — CAPTURED while A was
    // still running — arrive off a racing fire-and-forget POST. Discarding the
    // whole event threw B's arm away, so a 20-minute Bash had nothing holding
    // it and the decay flipped the session idle MID-TOOL.
    let s = applyHookEvent(null, ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0).next;
    s = applyHookEvent(s, ev({ event: "PreToolUse", toolUseId: "tu-a", capturedAtMs: T0 + 1_000 }), T0 + 1_000).next;
    s = applyHookEvent(s, ev({ event: "PostToolUse", toolUseId: "tu-a", capturedAtMs: T0 + 1_500 }), T0 + 1_500).next;
    expect(Object.keys(s.inTool)).toEqual([]);
    expect(s.toldWatermarkMs).toBe(T0 + 1_500);

    const late = applyHookEvent(
      s,
      ev({ event: "PreToolUse", toolName: "Bash", toolUseId: "tu-b", capturedAtMs: T0 + 1_005 }),
      T0 + 2_000,
    );
    // The ORDERING verdict is unchanged — this event may not move the told
    // state, and says so...
    expect(late.outcome).toBe("stale");
    expect(late.next.toldWatermarkMs).toBe(T0 + 1_500);
    // ...but its arm is not the ordering's business.
    expect(Object.keys(late.next.inTool)).toEqual(["tu-b"]);

    // Twenty minutes of nothing at all — well past the decay horizon.
    let held = late.next;
    for (let m = 1; m <= 20; m++) {
      held = liveState(held, null, null, T0 + m * 60_000);
      expect(held.state).toBe("working");
      expect(held.inferred).toBe(false);
    }
    // ...and B's own clear ends it, on the same footing as any other.
    const done = applyHookEvent(
      held,
      ev({ event: "PostToolUse", toolUseId: "tu-b", capturedAtMs: T0 + 21 * 60_000 }),
      T0 + 21 * 60_000,
    ).next;
    expect(Object.keys(done.inTool)).toEqual([]);
    expect(liveState(done, null, null, T0 + 21 * 60_000 + TOLD_DECAY_MS + 1_000).toldState).toBe(
      "idle",
    );
  });

  test("a stale clear still disarms — removes are idempotent by tool id", () => {
    let s = applyHookEvent(null, ev({ event: "PreToolUse", toolUseId: "tu-a", capturedAtMs: T0 + 5_000 }), T0).next;
    // A `PostToolUse` whose watermark lost the race to something newer still
    // has to remove its own id, or the set leaks an arm that suspends the decay.
    const r = applyHookEvent(
      s,
      ev({ event: "PostToolUse", toolUseId: "tu-a", capturedAtMs: T0 + 1_000 }),
      T0 + 6_000,
    );
    expect(r.outcome).toBe("stale");
    expect(Object.keys(r.next.inTool)).toEqual([]);
  });

  test("a terminal event needs a STRICTLY newer watermark to be overturned", () => {
    // Equal watermarks are otherwise accepted (two `PreToolUse` at the same
    // millisecond were measured), but a `PostToolUse` stamped the same
    // millisecond as the `Stop` and received after it is the turn's last tool
    // reporting in — not the turn restarting. It used to flip idle -> working
    // until the decay noticed, ten minutes later.
    const stopAt = T0 + 5_000;
    const stopped = run(null, [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0],
      [ev({ event: "PreToolUse", toolUseId: "tu-1", capturedAtMs: T0 + 1_000 }), T0 + 1_000],
      [ev({ event: "Stop", capturedAtMs: stopAt }), stopAt],
    ]);
    expect(stopped.toldTerminalWmMs).toBe(stopAt);
    const tied = applyHookEvent(
      stopped,
      ev({ event: "PostToolUse", toolUseId: "tu-1", capturedAtMs: stopAt }),
      stopAt + 50,
    );
    expect(tied.outcome).toBe("stale");
    expect(tied.next.toldState).toBe("idle");
    expect(tied.next.state).toBe("idle");
    // One millisecond later is a genuinely new turn's first tool, and lands.
    const newer = applyHookEvent(
      stopped,
      ev({ event: "PreToolUse", toolUseId: "tu-2", capturedAtMs: stopAt + 1 }),
      stopAt + 60,
    );
    expect(newer.outcome).toBe("applied");
    expect(newer.next.toldState).toBe("working");
    // The strictness applies to the TERMINAL state only: once a normal event
    // has landed, ties are accepted again as they always were.
    const tieAfter = applyHookEvent(
      newer.next,
      ev({ event: "PreToolUse", toolUseId: "tu-3", capturedAtMs: stopAt + 1 }),
      stopAt + 70,
    );
    expect(tieAfter.outcome).toBe("applied");
  });

  test("a queued prompt tying its Stop's millisecond still opens the turn", () => {
    // Typed while working, submitted the instant the turn ends: the
    // `UserPromptSubmit` can carry the same `capturedAt` as the `Stop`. The
    // terminal strictness exempts turn-openers, or the row would sit idle
    // until the first `PreToolUse` of the new turn.
    const stopAt = T0 + 5_000;
    const stopped = run(null, [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0],
      [ev({ event: "Stop", capturedAtMs: stopAt }), stopAt],
    ]);
    const queued = applyHookEvent(
      stopped,
      ev({ event: "UserPromptSubmit", capturedAtMs: stopAt }),
      stopAt + 40,
    );
    expect(queued.outcome).toBe("applied");
    expect(queued.next.toldState).toBe("working");
    // A strictly OLDER opener still loses on the plain-watermark clause.
    const older = applyHookEvent(
      stopped,
      ev({ event: "UserPromptSubmit", capturedAtMs: stopAt - 1 }),
      stopAt + 40,
    );
    expect(older.outcome).toBe("stale");
    expect(older.next.toldState).toBe("idle");
  });

  test("a gone SessionEnd gets the same strictness as a Stop", () => {
    const endAt = T0 + 5_000;
    const gone = run(null, [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0],
      [ev({ event: "SessionEnd", reason: "other", capturedAtMs: endAt }), endAt],
    ]);
    expect(gone.toldTerminalWmMs).toBe(endAt);
    // (The tombstone refuses it too — this asserts the watermark half is armed.)
    expect(isGone(gone)).toBe(true);
  });
});

describe("events that are NOT state claims", () => {
  /** An UNARMED record that the counter inference has correctly read working. */
  const inferredWorking = (): LiveSessionState => ({
    ...emptyLiveState(T0),
    state: "working",
    sinceMs: T0,
    lastAdvancedAtMs: T0,
    lastCounters: { sessionCostUSD: 1 },
  });

  test("PreCompact records the chip and does NOT bootstrap a told idle", () => {
    // Told state outranks inference, so bootstrapping `idle` here pinned a
    // compacting session idle for the whole compaction window — the one moment
    // it is most obviously busy.
    const s = applyHookEvent(inferredWorking(), ev({ event: "PreCompact", capturedAtMs: T0 + 1_000 }), T0 + 1_000).next;
    expect(s.compactionPending).toBe(true);
    expect(s.toldState).toBeNull();
    expect(s.state).toBe("working");
    // ...and the next poll still reads the counters, not a fabricated verdict.
    expect(liveState(s, null, null, T0 + 30_000).state).toBe("working");
  });

  test("PostCompact and a non-gone SessionEnd are the same: no told state on an unarmed record", () => {
    for (const e of [
      ev({ event: "PostCompact", capturedAtMs: T0 + 1_000 }),
      ev({ event: "SessionEnd", reason: "resume", capturedAtMs: T0 + 1_000 }),
      ev({ event: "SessionEnd", reason: "bypass_permissions_disabled", capturedAtMs: T0 + 1_000 }),
      ev({ event: "SessionEnd", reason: "something-new", capturedAtMs: T0 + 1_000 }),
    ]) {
      const s = applyHookEvent(inferredWorking(), e, T0 + 1_000).next;
      expect(s.toldState).toBeNull();
      expect(s.state).toBe("working");
      expect(isGone(s)).toBe(false);
    }
  });

  test("they still ARM the record and still pulse — existence is the store's job, not a verdict's", () => {
    const s = applyHookEvent(null, ev({ event: "PreCompact", capturedAtMs: T0 }), T0).next;
    expect(s.toldPulseAtMs).toBe(T0);
    expect(s.toldWatermarkMs).toBe(T0);
  });

  test("a brand-new SessionStart still lands told-idle — it really has done nothing yet", () => {
    expect(applyHookEvent(null, ev({ event: "SessionStart", source: "startup" }), T0).next.toldState).toBe("idle");
  });
});

describe("told tool clears against a live permission stamp", () => {
  /** Mid-turn, two tools armed, and a stamp raised by the second of them. */
  const stamped = (): LiveSessionState => ({
    ...emptyLiveState(T0),
    state: "needs-attention",
    sinceMs: T0,
    toldState: "working",
    toldAtMs: T0 - 5_000,
    toldPulseAtMs: T0 - 2_000,
    toldWatermarkMs: T0 - 2_000,
    inTool: { "tu-read": T0 - 2_000, "tu-bash": T0 - 1_500 },
    needsAttentionAtMs: T0,
    attentionMessage: "Claude needs your permission to use Bash",
  });

  test("a SIBLING tool's completion, captured before the prompt, does not wipe the red row", () => {
    // The measured shape: a 3-way parallel burst, one of them raising the
    // dialog, and a sibling finishing a second later. Its `PostToolUse` cleared
    // the stamp while the dialog was still on screen — a PR 4 regression.
    const sib = applyHookEvent(
      stamped(),
      ev({ event: "PostToolUse", toolUseId: "tu-read", capturedAtMs: T0 - 500 }),
      T0 + 1_000,
    );
    expect(sib.next.needsAttentionAtMs).toBe(T0);
    expect(sib.next.attentionMessage).not.toBeNull();
    expect(sib.next.state).toBe("needs-attention");
    // The arm still cleared — the two halves are independent.
    expect(Object.keys(sib.next.inTool)).toEqual(["tu-bash"]);
  });

  test("a tool event captured AFTER the prompt still clears it — the told clear survives", () => {
    // This is the shipped PR 6 behaviour and must not regress: approving the
    // dialog produces tool events the CLI stamps after the prompt, and they
    // outrank the counter latch.
    const after = applyHookEvent(
      stamped(),
      ev({ event: "PreToolUse", toolUseId: "tu-next", capturedAtMs: T0 + 500 }),
      T0 + 1_000,
    );
    expect(after.next.needsAttentionAtMs).toBeNull();
    expect(after.next.state).toBe("working");
  });

  test("UserPromptSubmit and Stop clear unconditionally, whatever their watermark", () => {
    // Amendment 4: the next prompt is the ONLY reliable clear for a denial or
    // an ESC interrupt, so it may never be conditioned on anything.
    const prompt = applyHookEvent(
      stamped(),
      ev({ event: "UserPromptSubmit", capturedAtMs: T0 - 500 }),
      T0 + 1_000,
    );
    expect(prompt.next.needsAttentionAtMs).toBeNull();
    expect(prompt.next.state).toBe("working");
    const stop = applyHookEvent(stamped(), ev({ event: "Stop", capturedAtMs: T0 - 500 }), T0 + 1_000);
    expect(stop.next.needsAttentionAtMs).toBeNull();
    expect(stop.next.state).toBe("idle");
  });
});

describe("told state vs the demoted inference layer", () => {
  test("told idle STAYS idle with fresh transcript rows inside the lag window", () => {
    // The regression this whole precedence rule exists to prevent: without it a
    // told `Stop` on the mac pro is flipped back to working at the very next
    // poll by rows still landing from the finished turn, for up to
    // WORKING_WINDOW_MS + REMOTE_SIGNAL_LAG_MS (~4 min).
    const stopped = applyHookEvent(null, ev({ event: "Stop" }), T0).next;
    const polled = liveState(
      stopped,
      null,
      { transcriptMaxTsMs: T0 - 5_000, runningAgentCount: 2, signalLagMs: 150_000 },
      T0 + 10_000,
    );
    expect(polled.state).toBe("idle");
    expect(polled.sinceMs).toBe(T0);
  });

  test("an UNARMED record keeps the shipped inference verdict", () => {
    // A host with no hooks pasted, or a session that has never emitted: the
    // pre-v2 machinery is the sole verdict, and this is what saves it.
    const unarmed = emptyLiveState(T0);
    expect(unarmed.toldState).toBeNull();
    const working = liveState(
      unarmed,
      null,
      { transcriptMaxTsMs: T0 - 5_000, runningAgentCount: 0, signalLagMs: 0 },
      T0,
    );
    expect(working.state).toBe("working");
    expect(working.toldState).toBeNull();
  });

  test("the decay fires with the inferred marker, and corroboration holds it off", () => {
    const working = applyHookEvent(null, ev({ event: "UserPromptSubmit" }), T0).next;
    // Just inside the decay: still working, still told.
    const inside = liveState(working, null, null, T0 + TOLD_DECAY_MS - 1_000);
    expect(inside.state).toBe("working");
    expect(inside.inferred).toBe(false);
    // Past it with nothing corroborating: idle, and marked as a guess.
    const decayed = liveState(working, null, null, T0 + TOLD_DECAY_MS + 1_000);
    expect(decayed.state).toBe("idle");
    expect(decayed.inferred).toBe(true);
    // Backdated to when the evidence ran out — never "idle 0s" at the first
    // fold that happens to notice.
    expect(decayed.sinceMs).toBe(T0 + TOLD_DECAY_MS);
    // ...and a transcript signal at minute 9 pushes it out by a full window:
    // inference is DEMOTED, not deleted, and this is the job it kept.
    const corroborated = liveState(
      working,
      null,
      { transcriptMaxTsMs: T0 + 9 * 60_000, runningAgentCount: 0, signalLagMs: 0 },
      T0 + 9 * 60_000,
    );
    const later = liveState(corroborated, null, null, T0 + TOLD_DECAY_MS + 1_000);
    expect(later.state).toBe("working");
  });

  test("a new told transition clears the inferred marker", () => {
    const working = applyHookEvent(null, ev({ event: "UserPromptSubmit" }), T0).next;
    const decayed = liveState(working, null, null, T0 + TOLD_DECAY_MS + 1_000);
    expect(decayed.inferred).toBe(true);
    const again = applyHookEvent(decayed, ev({ event: "UserPromptSubmit", capturedAtMs: T0 + 1e6 }), T0 + 1e6).next;
    expect(again.inferred).toBe(false);
    expect(again.state).toBe("working");
  });
});

describe("the headless discriminator", () => {
  test("sdk-cli is the entrypoint value the store suppresses", () => {
    expect(HEADLESS_ENTRYPOINT).toBe("sdk-cli");
    expect(parseHookEvent({ host: "h", sessionId: SID, event: "SessionStart", entrypoint: "sdk-cli" })!
      .entrypoint).toBe("sdk-cli");
  });
});
