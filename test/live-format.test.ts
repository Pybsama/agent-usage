import { describe, expect, test } from "bun:test";
import {
  LIVE_CONTEXT_WARN_PCT,
  liveContextLeftPct,
  liveDuration,
  liveFolds,
  liveProjectedPct,
  liveQuietMs,
  liveStateLabel,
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
  test("the chip's threshold and its label read the same rounded number", () => {
    // 84.6% consumed => 15.4 remaining => prints "15%", and must therefore also
    // WARN at 15 — comparing the raw 15.4 against the threshold made two rows
    // both printing "15% ctx" disagree about whether it was urgent.
    const left = liveContextLeftPct(84.6);
    expect(left).toBe(15);
    expect(left <= LIVE_CONTEXT_WARN_PCT).toBe(true);

    // 84.4% consumed => 15.6 remaining => prints "16%", and does not warn.
    const above = liveContextLeftPct(84.4);
    expect(above).toBe(16);
    expect(above <= LIVE_CONTEXT_WARN_PCT).toBe(false);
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
