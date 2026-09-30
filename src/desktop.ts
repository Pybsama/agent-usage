import type { buildLimits } from "./limits";
import type { readCodexUsage } from "./codex-usage";

type Limits = ReturnType<typeof buildLimits> & ReturnType<typeof readCodexUsage>;
type WindowInput = { usedPercentage: number; resetsAt: number } | null | undefined;

/** Small, versioned, read-only contract shared by the desktop clients. */
export function desktopUsage(limits: Limits, now = new Date()) {
  const nowSec = now.getTime() / 1000;
  const window = (w: WindowInput, capturedAt: string | undefined, stale: boolean) => {
    if (!w || !Number.isFinite(w.usedPercentage) || w.usedPercentage < 0 ||
        !Number.isFinite(w.resetsAt) || w.resetsAt <= nowSec) return null;
    const capturedMs = Date.parse(capturedAt ?? "");
    const reset = new Date(w.resetsAt * 1000);
    if (!Number.isFinite(reset.getTime())) return null;
    return {
      usedPercent: Math.min(100, w.usedPercentage),
      resetsAt: reset.toISOString(),
      capturedAt: Number.isFinite(capturedMs) ? capturedAt! : null,
      stale: stale || !Number.isFinite(capturedMs) || now.getTime() - capturedMs > 900_000,
    };
  };
  const snap = limits.snapshot;
  const claudeWeekly = window(snap?.sevenDay, snap?.capturedAt, snap?.stale ?? true);
  const claudeFive = window(snap?.fiveHour, snap?.capturedAt, snap?.stale ?? true);
  const pace = claudeWeekly && !claudeWeekly.stale ? snap?.sevenDay?.pace : null;
  const finite = (n: number | null | undefined) => typeof n === "number" && Number.isFinite(n) ? n : null;
  return {
    version: 1 as const,
    generatedAt: now.toISOString(),
    providers: [
      {
        id: "claude", name: "Claude Code", weekly: claudeWeekly, fiveHour: claudeFive,
        // These are total transcript tokens (including cache), not generation speed.
        tokensPerHour: claudeFive && !claudeFive.stale ? finite(snap?.fiveHour?.pace?.recentTokensPerHour) : null,
        pace: pace ? {
          percentPerHour: finite(pace.recentPctPerHour),
          allowancePerHour: finite(pace.allowancePctPerHour),
          projectedPercent: finite(pace.projectedEndPercentage),
        } : null,
      },
      {
        id: "codex", name: "Codex",
        weekly: window(limits.codex, limits.codex?.capturedAt, limits.codex?.stale ?? true),
        fiveHour: window(limits.codexFiveHour, limits.codexFiveHour?.capturedAt, limits.codexFiveHour?.stale ?? true),
        tokensPerHour: null, pace: null,
      },
    ],
  };
}
