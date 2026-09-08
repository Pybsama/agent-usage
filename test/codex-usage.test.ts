import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCodexUsage, readCodexWeeklyUsage } from "../src/codex-usage";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function rollout(lines: unknown[]): string {
  const root = mkdtempSync(join(tmpdir(), "codex-usage-"));
  dirs.push(root);
  const day = join(root, "2026", "08", "09");
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, "rollout.jsonl"), lines.map((x) => JSON.stringify(x)).join("\n") + "\n");
  return root;
}

describe("readCodexWeeklyUsage", () => {
  test("reads five-hour usage in either slot, with independent reset freshness", () => {
    for (const swap of [false, true]) {
      const five = { used_percent: 31, window_minutes: 300, resets_at: 1786273200 };
      const week = { used_percent: 54, window_minutes: 10080, resets_at: 1787000000 };
      const root = rollout([{
        timestamp: "2026-08-09T11:00:00.000Z",
        type: "event_msg",
        payload: { type: "token_count", rate_limits: {
          primary: swap ? week : five, secondary: swap ? five : week,
        } },
      }]);
      const usage = readCodexUsage(root, new Date("2026-08-09T11:01:00.000Z"));
      expect(usage.codexFiveHour).toMatchObject({ usedPercentage: 31, windowMinutes: 300, stale: true, resetsInSeconds: 0 });
      expect(usage.codex).toMatchObject({ usedPercentage: 54, windowMinutes: 10080, stale: false });
    }
  });

  test("does not invent a missing five-hour window", () => {
    const root = rollout([{
      timestamp: "2026-08-09T11:00:00.000Z",
      type: "event_msg",
      payload: { type: "token_count", rate_limits: {
        primary: { used_percent: 54, window_minutes: 10080, resets_at: 1787000000 },
        secondary: null,
      } },
    }]);
    expect(readCodexUsage(root).codexFiveHour).toBeNull();
  });

  test("reads the newest seven-day quota and cumulative session tokens", () => {
    const root = rollout([
      { type: "turn_context", payload: { model: "gpt-5.6-sol" } },
      {
        timestamp: "2026-08-09T10:00:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 1200,
              cached_input_tokens: 800,
              output_tokens: 90,
              reasoning_output_tokens: 20,
              total_tokens: 1290,
            },
          },
          rate_limits: {
            primary: { used_percent: 17.5, window_minutes: 10080, resets_at: 1787000000 },
            secondary: { used_percent: 3, window_minutes: 300, resets_at: 1786400000 },
            plan_type: "plus",
          },
        },
      },
    ]);
    const got = readCodexWeeklyUsage(root, new Date("2026-08-09T10:01:00.000Z"));
    expect(got).toMatchObject({
      capturedAt: "2026-08-09T10:00:00.000Z",
      ageSeconds: 60,
      stale: false,
      usedPercentage: 17.5,
      resetsAt: 1787000000,
      windowMinutes: 10080,
      planType: "plus",
      model: "gpt-5.6-sol",
      tokens: { input: 1200, cachedInput: 800, output: 90, reasoningOutput: 20, total: 1290 },
    });
  });

  test("accepts the weekly window in secondary and ignores malformed lines", () => {
    const root = rollout([
      { broken: true },
      {
        timestamp: "2026-08-09T11:00:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            primary: { used_percent: 4, window_minutes: 300, resets_at: 1786400000 },
            secondary: { used_percent: 22, window_minutes: 10080, resets_at: 1787000000 },
          },
        },
      },
    ]);
    expect(readCodexWeeklyUsage(root, new Date("2026-08-09T11:01:00.000Z")))
      .toMatchObject({ usedPercentage: 22, tokens: null });
  });

  test("is absent when disabled or no rollout has a weekly window", () => {
    expect(readCodexWeeklyUsage(null)).toBeNull();
    expect(readCodexWeeklyUsage(rollout([{ type: "session_meta", payload: {} }]))).toBeNull();
  });
});
