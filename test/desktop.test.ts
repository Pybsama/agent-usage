import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { desktopUsage } from "../src/desktop";
import { windowState, quotaColor as gnomeColor } from "../desktop/gnome/model.js";
import { quotaColor, DESKTOP_HTML } from "../src/desktop-page";
import { fixtureLimits } from "../scripts/desktop-qa";

const now = new Date("2026-09-22T10:00:00Z");
const capturedAt = now.toISOString();
const resetsAt = now.getTime() / 1000 + 3600;
const input = (overrides: object = {}) => ({ snapshot: null, codex: null, codexFiveHour: null, ...overrides }) as Parameters<typeof desktopUsage>[0];

describe("desktop quota contract", () => {
  test("QA scenarios exercise real normalisation", () => {
    expect(desktopUsage(fixtureLimits("fresh", now), now).providers.map(p => p.weekly?.usedPercent)).toEqual([42, 18]);
    expect(desktopUsage(fixtureLimits("stale", now), now).providers.every(p => p.weekly?.stale && p.pace === null)).toBe(true);
    for (const scenario of ["missing", "expired"] as const)
      expect(desktopUsage(fixtureLimits(scenario, now), now).providers.every(p => p.weekly === null && p.fiveHour === null)).toBe(true);
  });
  test("Codex is available without a Claude snapshot", () => {
    const payload = desktopUsage(input({ codex: { usedPercentage: 42, resetsAt, capturedAt, stale: false } }), now);
    expect(payload.providers[0]!.weekly).toBeNull();
    expect(payload.providers[1]!.weekly?.usedPercent).toBe(42);
  });
  test("expired, missing and invalid measurements are never zero usage", () => {
    for (const reset of [resetsAt - 3600, NaN, Infinity, 1e20]) {
      expect(desktopUsage(input({ codex: { usedPercentage: 42, resetsAt: reset, capturedAt, stale: false } }), now).providers[1]!.weekly).toBeNull();
    }
  });
  test("old source timestamps are stale even when transport is fresh", () => {
    const payload = desktopUsage(input({ codex: { usedPercentage: 42, resetsAt, capturedAt: "2026-09-22T09:00:00Z", stale: false } }), now);
    expect(payload.providers[1]!.weekly?.stale).toBe(true);
  });
  test("zero is a valid measured value", () => {
    expect(desktopUsage(input({ codex: { usedPercentage: 0, resetsAt, capturedAt, stale: false } }), now).providers[1]!.weekly?.usedPercent).toBe(0);
  });
});

describe("GNOME quota rendering", () => {
  test("quota bars progress from provider accent through orange to red at exact boundaries", () => {
    // Guard against diverging again from the dashboard's own thresholds.
    const dashboard = readFileSync(new URL("../src/limitspanel.ts", import.meta.url), "utf8");
    const warn = Number(dashboard.match(/const GAUGE_WARN_PCT = (\d+);/)?.[1]);
    const danger = Number(dashboard.match(/const GAUGE_DANGER_PCT = (\d+);/)?.[1]);
    expect([warn, danger]).toEqual([50, 80]);
    for (const percent of [0, warn - 0.01, warn, danger - 0.01, danger, 84, 100]) {
      const level = percent >= danger ? "danger" : percent >= warn ? "warn" : "normal";
      expect(gnomeColor(percent)).toBe({normal: "", warn: "#f0a35e", danger: "#f85149"}[level]);
      expect(quotaColor(percent)).toBe({normal: "", warn: "var(--quota-warn)", danger: "var(--quota-danger)"}[level]);
    }
    expect(DESKTOP_HTML).toContain(`const quotaColor=${quotaColor.toString()};`);
  });
  const w = { usedPercent: 42, resetsAt: new Date(resetsAt * 1000).toISOString(), capturedAt, stale: false };
  test("marks retained values offline and drops expired values", () => {
    expect(windowState(w, false, now.getTime()).text).toBe("42%");
    expect(windowState(w, true, now.getTime()).text).toBe("~42%");
    expect(windowState(w, false, now.getTime() + 3600_000).text).toBe("—");
  });
  test("advances freshness with the clock and rejects corrupt values", () => {
    expect(windowState(w, false, now.getTime() + 901_000).text).toBe("~42%");
    expect(windowState({ ...w, usedPercent: NaN }, false, now.getTime()).text).toBe("—");
    expect(windowState(null, false, now.getTime()).text).toBe("—");
  });
});
