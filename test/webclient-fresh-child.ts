// A SECOND INSTANCE OF `src/webclient.ts`, IN A PROCESS OF ITS OWN.
//
// Not a test file — `test/webclient-fresh.test.ts` runs this as a child and
// asserts on the JSON it prints on stdout. The child is the whole point:
// `bun test` runs every test FILE in one process, so a second module instance
// taken anywhere in the suite replaces `src/webclient.ts`'s coverage entry with
// the few lines an instance that only evaluates its top level touches. Measured
// on the whole suite: 6.12% lines for a module the suite exercises to ~70%.
// A child process is not instrumented, so the instance costs nothing.
//
// Seeds `localStorage` FIRST and then imports, which is the property under test:
// the Codex-card preference must be READ at load, not merely written. A review
// mutated `readPref(...) !== "0"` to a bare `true` — the switch stops being a
// preference and the card is back on every reload — and the suite stayed green,
// because every other case imports the module once, before storage exists.

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Limits } from "../src/liveview";

GlobalRegistrator.register({ url: "http://localhost:8787/" });

const NOW = Date.parse("2026-08-15T12:00:00.000Z");
const DAY = 86_400_000;
const RESET = NOW + 2 * DAY;

/** A snapshot with a weekly window and no series — the flat-bar path. */
const LIMITS = {
  codex: {
    capturedAt: new Date(NOW - 4 * DAY).toISOString(),
    ageSeconds: 4 * 86_400,
    stale: true,
    usedPercentage: 54,
    // Real clock, not NOW: a past resetsAt renders the reset card.
    resetsAt: Math.round((Date.now() + 2 * DAY) / 1000),
    resetsInSeconds: 2 * 86_400,
    windowMinutes: 7 * 24 * 60,
    planType: "plus",
    model: null,
    tokens: null,
  },
  snapshot: {
    host: "mini",
    capturedAt: new Date(NOW - 60_000).toISOString(),
    ageSeconds: 60,
    stale: false,
    modelId: "claude-opus-5",
    modelDisplay: "Opus 5",
    fiveHour: null,
    sevenDay: {
      usedPercentage: 40,
      usedPercentageFine: null,
      resetsAt: Math.round(RESET / 1000),
      resetsInSeconds: Math.round((RESET - NOW) / 1000),
      windowStartSec: Math.round((RESET - 7 * DAY) / 1000),
      estimate: null,
      pace: null,
    },
  },
  fable: {
    windowStart: new Date(RESET - 7 * DAY).toISOString(),
    alignedToLimit: true,
  },
} as unknown as Limits;

const stored: Record<string, string> = {};
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => (Object.hasOwn(stored, k) ? stored[k]! : null),
    setItem: (k: string, v: string) => void (stored[k] = String(v)),
  },
});

// CAPTURED FROM HERE, not from the second import: BOTH instances run the boot
// guard and BOTH announce the missing `#app`. Leaving the first one on stderr
// makes the parent's "the child said nothing on stderr" check fail on noise
// this file expects.
const realWarn = console.warn;
const warned: string[] = [];
console.warn = (...args: unknown[]) => void warned.push(args.join(" "));

// The key, from the module itself rather than respelled — and this first import
// is the SAME instance the seed below must precede, so the read under test
// happens on the second one.
const { CODEX_CARD_PREF } = await import("../src/webclient");
stored[CODEX_CARD_PREF] = "0";

// The boot guard runs again on a second instance and calls `mount()` when there
// is an `#app`. This process builds no shell, so there is none; asserted rather
// than assumed, because a `mount()` here would start timers and fetches.
const appBeforeImport = document.getElementById("app") === null;

// Through a VARIABLE, not a literal: the query string is what makes this a
// second instance rather than the cached one, and `tsc` tries to resolve a
// literal specifier as a file path and cannot find `webclient.ts?…`. Bun
// resolves it at runtime, relative to this file, exactly as intended.
const FRESH_WEBCLIENT = "../src/webclient.ts?codexPrefRead=1";

let fresh: typeof import("../src/webclient");
try {
  fresh = (await import(FRESH_WEBCLIENT)) as typeof import("../src/webclient");
} finally {
  console.warn = realWarn;
}
// Both instances announced themselves, which is what proves the second one is a
// SECOND one rather than the module cache handing back the first.
const bootWarnings = warned.filter((w) => w.includes("no #app element")).length;

const labels = [
  ...(fresh.renderLimits(LIMITS, null) as HTMLElement).querySelectorAll<HTMLElement>(
    ".limit-label",
  ),
].map((n) => n.textContent);

// The ONLY thing this process writes to stdout, so the parent can parse it whole.
process.stdout.write(
  JSON.stringify({
    appBeforeImport,
    bootWarnings,
    warned: warned.join(" "),
    codexCardShown: fresh.codexCardShown(),
    labels,
  }),
);
await GlobalRegistrator.unregister();
