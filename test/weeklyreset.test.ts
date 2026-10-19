import { expect, test, describe } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectCounterReset,
  effectiveWindowStartISO,
  latestDeclaredReset,
  loadWeeklyResetHistory,
  parseWeeklyResetHistory,
  saveWeeklyResetHistory,
  type WeeklyResetHistory,
} from "../src/weeklyreset";
import type { WeeklyGaugeWeek } from "../src/weeklygauge";

const NOW = Date.parse("2026-09-05T08:00:00Z") / 1000;
const decl = (at: string): WeeklyResetHistory["resets"][number] => ({
  at,
  declaredAt: at,
  resetsAt: null,
});

describe("latestDeclaredReset / effectiveWindowStartISO", () => {
  test("the most recently DECLARED reset wins, not the latest instant nor the last entry", () => {
    // A correction: 20:37 was declared first, then the operator found the last
    // pre-drop capture was 19:49 and declared that. The newer declaration
    // binds even though its instant is earlier and it sits first in the file.
    const first = { ...decl("2026-09-04T20:37:00Z"), declaredAt: "2026-09-05T08:00:00Z" };
    const fix = { ...decl("2026-09-04T19:49:48Z"), declaredAt: "2026-09-05T08:05:00Z" };
    expect(latestDeclaredReset({ resets: [fix, first] }, NOW + 3600)!.at).toBe("2026-09-04T19:49:48Z");
    expect(latestDeclaredReset({ resets: [first, fix] }, NOW + 3600)!.at).toBe("2026-09-04T19:49:48Z");
    // A second drop in the same window is a newer declaration with a later
    // instant — the same rule reads it the same way.
    const h = { resets: [decl("2026-07-15T14:40:00Z"), decl("2026-09-04T19:49:48Z")] };
    expect(latestDeclaredReset(h, NOW)!.at).toBe("2026-09-04T19:49:48Z");
  });

  test("a reset in the future is not yet a reset", () => {
    const h = { resets: [decl("2026-09-06T00:00:00Z")] };
    expect(latestDeclaredReset(h, NOW)).toBeNull();
    expect(effectiveWindowStartISO("2026-07-15T14:40:00Z", h, NOW)).toBe("2026-07-15T14:40:00Z");
  });

  test("the LATER of the config clamp and the declared reset binds", () => {
    const h = { resets: [decl("2026-09-04T19:49:48Z")] };
    expect(effectiveWindowStartISO("2026-07-15T14:40:00Z", h, NOW)).toBe("2026-09-04T19:49:48Z");
    expect(effectiveWindowStartISO("2026-09-05T01:00:00Z", h, NOW)).toBe("2026-09-05T01:00:00Z");
    expect(effectiveWindowStartISO(undefined, h, NOW)).toBe("2026-09-04T19:49:48Z");
    expect(effectiveWindowStartISO(undefined, null, NOW)).toBeUndefined();
    expect(effectiveWindowStartISO("2026-07-15T14:40:00Z", { resets: [] }, NOW)).toBe(
      "2026-07-15T14:40:00Z",
    );
  });
});

describe("detectCounterReset", () => {
  const W = "2026-09-01T10:00:00.000Z";
  const run = (
    spendBasis: string,
    points: Array<[string, number]>,
    windowStart = W,
  ): WeeklyGaugeWeek => ({
    windowStart,
    resetsAt: "2026-09-08T10:00:00.000Z",
    spendBasis,
    points: points.map(([at, pct]) => ({ at, pct, spentUSD: 0 })),
  });
  // The 2026-09-04 shape, as the production record held it: one run from the
  // window start up to 58%, and a second opened by the drop to 1%.
  const before = run(W, [
    ["2026-09-02T22:12:46.000Z", 1],
    ["2026-09-04T19:49:48.000Z", 58],
  ]);
  const after = run("2026-09-04T19:49:48.000Z", [
    ["2026-09-04T20:37:00.000Z", 1],
    ["2026-09-05T07:09:00.000Z", 8],
  ]);

  test("a run based after the window start is a drop, proposed at its basis", () => {
    const s = detectCounterReset({ weeks: [before, after] }, W, null)!;
    expect(s).toEqual({
      at: "2026-09-04T19:49:48.000Z",
      seenAt: "2026-09-04T20:37:00.000Z",
      fromPct: 58,
      toPct: 1,
    });
    // Array order is not recency: the same answer with the runs swapped.
    expect(detectCounterReset({ weeks: [after, before] }, W, null)).toEqual(s);
  });

  test("a run a SMALL drop opened is not offered as a reset", () => {
    // The 2026-10-18 shape: 99→98 from a stale reading, which the card
    // offered and the operator confirmed.
    const top = run(W, [["2026-09-04T19:49:48.000Z", 99]]);
    const dip = run("2026-09-04T19:49:48.000Z", [["2026-09-05T00:28:45.000Z", 98]]);
    expect(detectCounterReset({ weeks: [top, dip] }, W, null)).toBeNull();
  });

  test("a run that began at the window start is no drop", () => {
    expect(detectCounterReset({ weeks: [before] }, W, null)).toBeNull();
  });

  test("a declared reset at or after the drop silences it; an earlier one does not", () => {
    const rec = { weeks: [before, after] };
    expect(detectCounterReset(rec, W, decl("2026-09-04T19:49:48.000Z"))).toBeNull();
    expect(detectCounterReset(rec, W, decl("2026-09-05T00:00:00Z"))).toBeNull();
    expect(detectCounterReset(rec, W, decl("2026-09-03T00:00:00Z"))).not.toBeNull();
  });

  test("a drop-run answers to its basis too, so a declared key still finds it", () => {
    // Once the reset is declared the window start IS the basis; the run must
    // still be found there (or the tick opens a duplicate beside it), and with
    // the declaration in hand it is no longer a suggestion.
    const rec = { weeks: [before, after] };
    expect(detectCounterReset(rec, "2026-09-04T19:49:48Z", null)!.at).toBe("2026-09-04T19:49:48.000Z");
    expect(detectCounterReset(rec, "2026-09-04T19:49:48Z", decl("2026-09-04T19:49:48Z"))).toBeNull();
    // A different window altogether is nobody's business.
    expect(detectCounterReset(rec, "2026-08-01T10:00:00Z", null)).toBeNull();
  });

  test("fromPct is the predecessor's HIGHEST reading, and null without a predecessor", () => {
    const unordered = run(W, [
      ["2026-09-02T22:12:46.000Z", 1],
      ["2026-09-04T10:00:00.000Z", 58],
      ["2026-09-04T19:49:48.000Z", 57],
    ]);
    expect(detectCounterReset({ weeks: [unordered, after] }, W, null)!.fromPct).toBe(58);
    expect(detectCounterReset({ weeks: [after] }, W, null)!.fromPct).toBeNull();
    // Two runs ending at the basis (a hand-merged record) is ambiguous, not
    // "whichever came last in the file".
    const twin = run(W, [["2026-09-04T19:49:48.000Z", 30]], "2026-08-25T10:00:00.000Z");
    expect(detectCounterReset({ weeks: [before, twin, after] }, W, null)!.fromPct).toBeNull();
    // An empty run beside the drop-run is not a predecessor and not a crash.
    const empty = run("2026-08-25T10:00:00.000Z", [], "2026-08-25T10:00:00.000Z");
    expect(detectCounterReset({ weeks: [empty, after] }, W, null)!.fromPct).toBeNull();
  });

  test("no record, no runs, or an empty run -> null", () => {
    expect(detectCounterReset(null, W, null)).toBeNull();
    expect(detectCounterReset({ weeks: [] }, W, null)).toBeNull();
    expect(detectCounterReset({ weeks: [run("2026-09-04T19:49:48Z", [])] }, W, null)).toBeNull();
  });
});

describe("parse / load / save", () => {
  test("keeps well-formed entries and drops junk", () => {
    const h = parseWeeklyResetHistory(
      JSON.stringify({
        resets: [
          { at: "2026-09-04T19:49:48Z", declaredAt: "2026-09-05T08:00:00Z", resetsAt: null },
          { at: "not a date" },
          null,
          { at: "2026-07-15T14:40:00Z" },
        ],
      }),
    );
    expect(h.resets.map((r) => r.at)).toEqual(["2026-09-04T19:49:48Z", "2026-07-15T14:40:00Z"]);
    expect(h.resets[1]!.declaredAt).toBe("2026-07-15T14:40:00Z");
    // An unparseable declaredAt falls back to the instant rather than surviving
    // as NaN, which `latestDeclaredReset` could never displace.
    const bad = parseWeeklyResetHistory(
      JSON.stringify({ resets: [{ at: "2026-09-04T19:49:48Z", declaredAt: "whenever" }, { at: "2026-09-05T08:00:00Z", declaredAt: "2026-09-05T08:00:00Z" }] }),
    );
    expect(bad.resets[0]!.declaredAt).toBe("2026-09-04T19:49:48Z");
    expect(latestDeclaredReset(bad, Date.parse("2026-09-06T00:00:00Z") / 1000)!.at).toBe("2026-09-05T08:00:00Z");
  });

  test("rejects non-JSON and the wrong shape", () => {
    expect(() => parseWeeklyResetHistory("nope")).toThrow(/valid JSON/);
    expect(() => parseWeeklyResetHistory("{}")).toThrow(/resets array/);
  });

  test("a missing or unreadable file loads as empty; save round-trips", () => {
    const d = mkdtempSync(join(tmpdir(), "claude-usage-wr-"));
    try {
      const p = join(d, "weekly-reset.json");
      expect(loadWeeklyResetHistory(p)).toEqual({ resets: [] });
      writeFileSync(p, "garbage");
      expect(loadWeeklyResetHistory(p)).toEqual({ resets: [] });
      const h = { resets: [decl("2026-09-04T19:49:48Z")] };
      saveWeeklyResetHistory(p, h);
      expect(JSON.parse(readFileSync(p, "utf8"))).toEqual(h);
      expect(loadWeeklyResetHistory(p)).toEqual(h);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
