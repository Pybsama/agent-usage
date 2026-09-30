// Synthetic desktop QA, with no credentials, transcript reads or database writes.
// Run: bun scripts/desktop-qa.ts (127.0.0.1:8799).
import { desktopUsage } from "../src/desktop";
import { DESKTOP_HTML } from "../src/desktop-page";

export const scenarios = ["fresh", "stale", "missing", "expired", "zero", "high", "offline"] as const;
export type Scenario = typeof scenarios[number];
export function fixtureLimits(scenario: Scenario, now = new Date()) {
  const stale = scenario === "stale";
  const capturedAt = new Date(now.getTime() - (stale ? 1800_000 : 0)).toISOString();
  const percent = (value: number) => scenario === "zero" ? 0 : scenario === "high" ? 95 : value;
  const window = (value: number, seconds: number) => ({
    usedPercentage: percent(value),
    resetsAt: now.getTime() / 1000 + (scenario === "expired" ? -1 : seconds),
  });
  const pace = {
    recentTokensPerHour: 240_000, recentPctPerHour: 0.4,
    allowancePctPerHour: 0.6, projectedEndPercentage: 78,
  };
  const missing = scenario === "missing";
  return {
    snapshot: missing ? null : {
      capturedAt, stale,
      fiveHour: { ...window(11, 7200), pace },
      sevenDay: { ...window(42, 259200), pace },
    },
    codex: missing ? null : { ...window(18, 345600), capturedAt, stale },
    codexFiveHour: missing ? null : { ...window(7, 10800), capturedAt, stale },
  } as unknown as Parameters<typeof desktopUsage>[0];
}

if (import.meta.main) {
  const port = Number(process.env.DESKTOP_QA_PORT ?? 8799);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 8787)
    throw new Error("Use a spare port from 1024 to 65535, never the production port 8787");
  let scenario: Scenario = "fresh";
  const server = Bun.serve({
    hostname: "127.0.0.1", port,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/qa/scenario" && request.method === "POST") {
        const input = await request.text();
        if (!scenarios.includes(input as Scenario)) return new Response("Unknown scenario", {status: 400});
        scenario = input as Scenario;
        return Response.json({scenario});
      }
      if (request.method !== "GET") return new Response("Method not allowed", {status: 405});
      if (path === "/desktop") return new Response(DESKTOP_HTML, {headers: {"content-type": "text/html; charset=utf-8"}});
      if (path === "/api/desktop" || path === "/api/limits") {
        if (scenario === "offline") return new Response("QA: simulated unavailable dashboard", {status: 503});
        const data = fixtureLimits(scenario);
        return Response.json(path === "/api/desktop" ? desktopUsage(data) : data, {headers: {"cache-control": "no-store"}});
      }
      if (path === "/") return new Response("Desktop QA dashboard link works. Synthetic data only — no real account information.");
      return new Response("Not found", {status: 404});
    },
  });
  console.log(`Desktop QA: http://127.0.0.1:${server.port}/desktop (synthetic data)`);
  process.on("SIGTERM", () => { server.stop(); process.exit(); });
}
