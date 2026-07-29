import { describe, expect, test } from "bun:test";
import {
  liveContextLeftPct,
  liveDuration,
  liveFolds,
  liveProjectedPct,
  liveQuietMs,
  liveStateLabel,
  reaperNote,
} from "../src/live-format";
import { IDLE_FOLD_MS } from "../src/livestate";

const T0 = 1_700_000_000_000;

describe("liveDuration", () => {
  test("seconds, then minutes, then hours, then days", () => {
    expect(liveDuration(0)).toBe("0s");
    expect(liveDuration(4_000)).toBe("4s");
    expect(liveDuration(59_400)).toBe("59s");
    expect(liveDuration(60_000)).toBe("1m");
    expect(liveDuration(59 * 60_000)).toBe("59m");
    expect(liveDuration(90 * 60_000)).toBe("1h 30m");
    expect(liveDuration(26 * 3_600_000)).toBe("1d 2h");
  });

  test("negatives floor at 0 and non-finite input never renders NaN", () => {
    expect(liveDuration(-5_000)).toBe("0s");
    expect(liveDuration(NaN)).toBe("—");
    expect(liveDuration(Infinity)).toBe("—");
  });
});

describe("liveQuietMs", () => {
  test("null when nothing ever saw the session move", () => {
    // Not 0 — the whole point. A cold server knows nothing about a 23-day-old
    // tab, and dating it "quiet 0s" both unfolds it and reads as fresh.
    expect(liveQuietMs(null, T0)).toBeNull();
    expect(liveQuietMs(NaN, T0)).toBeNull();
  });

  test("age from the last observed activity, floored at 0", () => {
    expect(liveQuietMs(T0 - 90_000, T0)).toBe(90_000);
    // A clock that ran backwards between server and payload must not go negative.
    expect(liveQuietMs(T0 + 5_000, T0)).toBe(0);
  });
});

describe("liveFolds", () => {
  test("working sessions never fold, however long they've run", () => {
    expect(liveFolds("working", 10 * IDLE_FOLD_MS, 10 * IDLE_FOLD_MS)).toBe(false);
  });

  test("idle sessions fold past the threshold", () => {
    expect(liveFolds("idle", IDLE_FOLD_MS, null)).toBe(false);
    expect(liveFolds("idle", IDLE_FOLD_MS + 1, null)).toBe(true);
  });

  test("never-observed sessions fall back to the session's own age", () => {
    // The ghost profile: open for days, never seen to move.
    expect(liveFolds("idle", null, 23 * 24 * 3_600_000)).toBe(true);
    // A session that has only been open two minutes stays visible.
    expect(liveFolds("idle", null, 120_000)).toBe(false);
    // No age at all is not evidence of a ghost.
    expect(liveFolds("idle", null, null)).toBe(false);
  });
});

describe("liveStateLabel", () => {
  test("state plus age when the session has been observed", () => {
    expect(liveStateLabel("working", T0 - 240_000, true, T0)).toBe("working 4m");
    expect(liveStateLabel("idle", T0 - 5_000, true, T0)).toBe("idle 5s");
  });

  test("an unparseable stateSinceIso renders the state, never 'working NaNs'", () => {
    expect(liveStateLabel("working", NaN, true, T0)).toBe("working");
  });

  test("a never-observed session renders as quiet, not as an age", () => {
    // `stateSinceIso` for these is only when the process first laid eyes on
    // them, which is not when they went quiet and must not be shown as one.
    expect(liveStateLabel("idle", T0 - 3_000, false, T0)).toBe("quiet");
  });
});

describe("liveProjectedPct", () => {
  test("burn over the remaining window, as a share of the budget", () => {
    // $6/h for 2h left = $12 of a $48 budget = 25%.
    expect(liveProjectedPct(6, "recent", 7_200, 48)).toBeCloseTo(25, 9);
  });

  test("null whenever any input is missing or the account pace isn't measured", () => {
    expect(liveProjectedPct(null, "recent", 7_200, 48)).toBeNull();
    expect(liveProjectedPct(6, "budget", 7_200, 48)).toBeNull();
    expect(liveProjectedPct(6, null, 7_200, 48)).toBeNull();
    // A zero or absent budget would divide by nothing.
    expect(liveProjectedPct(6, "recent", 7_200, 0)).toBeNull();
    expect(liveProjectedPct(6, "recent", 7_200, null)).toBeNull();
    expect(liveProjectedPct(6, "recent", null, 48)).toBeNull();
  });

  test("a burn of exactly zero still projects (0%), it is not 'unknown'", () => {
    expect(liveProjectedPct(0, "recent", 7_200, 48)).toBe(0);
  });
});

describe("liveContextLeftPct", () => {
  test("it prints the ROUNDED remainder, both ways", () => {
    // The threshold this rounding was introduced for is gone (PR 8 replaced the
    // 15%-remaining "compaction imminent" chip with the told `PreCompact` one),
    // but the rounding still decides what the chip SAYS, so both sides of the
    // half stay pinned.
    expect(liveContextLeftPct(84.6)).toBe(15);
    expect(liveContextLeftPct(84.4)).toBe(16);
  });

  test("an over-full context floors at 0 rather than going negative", () => {
    expect(liveContextLeftPct(103)).toBe(0);
  });
});

describe("liveStateLabel: waiting for a human", () => {
  const T0 = 1_700_000_000_000;

  test("a red row says how long the PROMPT has waited", () => {
    // "needs-attention 8m" reads like a status code; the row is waiting for the
    // human, so it says so.
    expect(liveStateLabel("needs-attention", T0, true, T0 + 8 * 60_000)).toBe("waiting 8m");
  });

  test("...even when nothing has ever seen the session move", () => {
    // The never-observed guard drops other states to a bare "quiet", which for
    // this one would hide the only row on the panel with a person waiting
    // behind it. Its instant is the stamp, which is known exactly.
    expect(liveStateLabel("needs-attention", T0, false, T0 + 180_000)).toBe("waiting 3m");
    expect(liveStateLabel("idle", T0, false, T0 + 180_000)).toBe("quiet");
  });

  test("an unparseable instant still names the state", () => {
    expect(liveStateLabel("needs-attention", NaN, true, T0)).toBe("waiting");
  });
});

describe("liveFolds: a waiting session is never folded", () => {
  test("however long it has been quiet", () => {
    // Quiet is the POINT — it is blocked on a human. The server decays a
    // forgotten stamp back to `idle` after 30 minutes, which is where the fold
    // gets it back.
    expect(liveFolds("needs-attention", 6 * 3600_000, 6 * 3600_000)).toBe(false);
    expect(liveFolds("needs-attention", null, 30 * 86_400_000)).toBe(false);
    expect(liveFolds("idle", 6 * 3600_000, 6 * 3600_000)).toBe(true);
  });
});

describe("reaperNote", () => {
  const T0 = 1_700_000_000_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const healthy = {
    lastReaperIso: iso(T0 - 42_000),
    reaperExamined: 5,
    reaperReaped: 0,
    reaperRefused: false,
    reaperExemption: null,
    toldIdleAfterSeconds: 86_400,
  };

  test("a healthy pass is one muted line with the counts", () => {
    const n = reaperNote(healthy, T0, true);
    expect(n).not.toBeNull();
    expect(n!.text).toBe("reaper 42s ago · 5 checked · 0 reaped");
    expect(n!.warn).toBe(false);
    // The retention bound the host is actually living under is in the hover —
    // it is the number that changes when coverage is lost.
    expect(n!.title).toContain("1d 0h");
  });

  test("zero examined still prints: an empty registry is a real report", () => {
    const n = reaperNote({ ...healthy, reaperExamined: 0 }, T0, true);
    expect(n!.text).toBe("reaper 42s ago · 0 checked · 0 reaped");
    expect(n!.warn).toBe(false);
  });

  test("a sweep that has stopped reporting goes warn, on the SERVER's threshold", () => {
    // REAPER_FRESH_MS is what decides whether the host keeps its 24 h bound, so
    // the amber means exactly "this host has lost reaper coverage" — nothing
    // vaguer. Just inside the window is still quiet.
    const justInside = reaperNote({ ...healthy, lastReaperIso: iso(T0 - 9 * 60_000) }, T0, true);
    expect(justInside!.warn).toBe(false);
    const outside = reaperNote(
      { ...healthy, lastReaperIso: iso(T0 - 31 * 60_000), toldIdleAfterSeconds: 5_400 },
      T0,
      true,
    );
    expect(outside!.warn).toBe(true);
    // The word is in the TEXT, not only in the colour.
    expect(outside!.text).toContain("reaper stale — last pass 31m ago");
    expect(outside!.title).toContain("launchd job may be dead");
    expect(outside!.title).toContain("1h 30m");
  });

  test("a refused valve is named, and outranks nothing — it is additive", () => {
    const n = reaperNote({ ...healthy, reaperExamined: 4, reaperRefused: true }, T0, true);
    expect(n!.warn).toBe(true);
    expect(n!.text).toBe("reaper 42s ago · 4 checked · 0 reaped · valve refused");
    expect(n!.title).toContain("REFUSED");
  });

  test("an exempted mass reap says which exemption let it through", () => {
    const n = reaperNote(
      { ...healthy, reaperExamined: 6, reaperReaped: 6, reaperExemption: "reboot" },
      T0,
      true,
    );
    expect(n!.warn).toBe(true);
    expect(n!.text).toBe("reaper 42s ago · 6 checked · 6 reaped · mass reap (reboot)");
    expect(n!.title).toContain("machine rebooted");
    // An exemption code this client has never heard of is still reported, not
    // swallowed — the server owns that vocabulary and may grow it.
    const odd = reaperNote({ ...healthy, reaperExemption: "future-code" }, T0, true);
    expect(odd!.text).toContain("mass reap (future-code)");
    expect(odd!.title).toContain('"future-code"');
  });

  test("no report on an ARMED host is the loud case; on an unarmed one, silence", () => {
    const armed = reaperNote({ toldIdleAfterSeconds: 5_400 }, T0, true, 86_400);
    expect(armed!.text).toBe("no reaper");
    expect(armed!.warn).toBe(true);
    expect(armed!.title).toContain("1h 30m");
    // A host whose sessions never sent a hook event has nothing to sweep, so a
    // permanent amber line there would be a false alarm about correct behaviour.
    expect(reaperNote({ toldIdleAfterSeconds: 5_400 }, T0, false, 86_400)).toBeNull();
    // Same for a payload that predates the reaper entirely.
    expect(reaperNote({}, T0, false)).toBeNull();
  });

  test("a restart's report-less minute stays SILENT while the server calls the host covered", () => {
    // Reaper reports are not mirrored and the in-process sweep skips its first
    // pass, so for up to a sweep interval after `make restart` every host has no
    // report — while the startup grace still hands it the covered bound. Amber
    // on every host on every deploy, under a tooltip promising 24 h retention,
    // is the amber-means-nothing failure this function is written against.
    expect(reaperNote({ toldIdleAfterSeconds: 86_400 }, T0, true, 86_400)).toBeNull();
    // Once the grace lapses the server drops THIS host to the uncovered bound,
    // and the same absent report becomes the accusation it always was.
    const lapsed = reaperNote({ toldIdleAfterSeconds: 5_400 }, T0, true, 86_400);
    expect(lapsed!.text).toBe("no reaper");
    expect(lapsed!.warn).toBe(true);
    // A payload with no covered bound to compare against (a server predating the
    // field) keeps the old behaviour rather than going silent on a real gap.
    expect(reaperNote({ toldIdleAfterSeconds: 5_400 }, T0, true, undefined)!.warn).toBe(true);
    // ...and coverage never silences a report that DID arrive and went stale:
    // the grace is a retention decision, not evidence the sweep is alive.
    const stale = reaperNote(
      { ...healthy, lastReaperIso: iso(T0 - 3 * 3600_000) },
      T0,
      true,
      86_400,
    );
    expect(stale!.warn).toBe(true);
  });

  test("an exemption code that collides with Object.prototype does not render a function", () => {
    // The map is null-prototype and read through Object.hasOwn — the same guard
    // HostResolver puts on its alias map. On a plain object literal this
    // rendered "allowed past the valve because function toString() {...}".
    const n = reaperNote({ ...healthy, reaperExemption: "toString" }, T0, true, 86_400);
    expect(n!.text).toContain("mass reap (toString)");
    expect(n!.title).toContain('of the exemption "toString"');
    expect(n!.title).not.toContain("native code");
    const c = reaperNote({ ...healthy, reaperExemption: "constructor" }, T0, true, 86_400);
    expect(c!.title).toContain('of the exemption "constructor"');
  });

  test("a timestamp that does not parse warns rather than rendering NaN", () => {
    const n = reaperNote({ ...healthy, lastReaperIso: "not-a-date" }, T0, true);
    expect(n!.text).toBe("reaper (unknown age) · 5 checked · 0 reaped");
    expect(n!.warn).toBe(true);
    expect(n!.text).not.toContain("NaN");
  });

  test("a clock-skewed future pass reads 0s, never a negative age", () => {
    const n = reaperNote({ ...healthy, lastReaperIso: iso(T0 + 30_000) }, T0, true);
    expect(n!.text).toBe("reaper 0s ago · 5 checked · 0 reaped");
    expect(n!.warn).toBe(false);
  });

  test("missing counts drop their segments instead of printing null", () => {
    const n = reaperNote(
      { lastReaperIso: iso(T0 - 5_000), reaperExamined: null, reaperReaped: null },
      T0,
      true,
    );
    expect(n!.text).toBe("reaper 5s ago");
    expect(n!.warn).toBe(false);
  });
});
