// ONE test, and it runs its subject in a CHILD PROCESS.
//
// The subject is what `webclient.ts` does at import time, which the single
// shared instance every other case uses has already done — so it needs a second
// instance (`import("…?codexPrefRead=1")`). That instance is why
// `src/webclient.ts` reported 6.12% lines for a suite that exercises it to
// ~70%: Bun's coverage files a second module under the same path and does not
// merge the two, and `bun test` runs every test FILE in ONE process, so moving
// the import to its own file moves the problem without fixing it (measured:
// 6.12% whole-suite either way).
//
// A child process is not instrumented. `test/webclient-fresh-child.ts` does the
// seeding and the fresh import and prints one JSON object; this file asserts on
// it. Whole-suite `src/webclient.ts` then reads its true 70.8%.

import { expect, test } from "bun:test";
import { join } from "node:path";

test(
  "the stored value is READ at load, not merely written",
  async () => {
    // The write is a prop; the read at import is the wiring. A review mutated
    // `readPref(...) !== "0"` to a bare `true` — the switch stops being a
    // preference and the card is back on every reload — and the suite stayed
    // green. The child seeds storage FIRST and takes a fresh instance.
    //
    // `process.execPath`, NOT "bun": `make test BUN=/abs/path/to/bun` is a
    // documented invocation of this suite and that path need not be on `PATH`.
    // Spelling the runtime by name fails there with `Executable not found in
    // $PATH: "bun"` (measured), which is a red test on a machine where nothing
    // is wrong. `process.execPath` is whichever runtime is running this file,
    // which is the one the child should be.
    const child = Bun.spawn(
      [process.execPath, "run", join(import.meta.dir, "webclient-fresh-child.ts")],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    // The child's own failure must read as a failure here, not as an unparsable
    // blank — `JSON.parse("")` throws a message that says nothing about why.
    //
    // NOT `stderr === ""`. A runtime is allowed to write to stderr without
    // anything being wrong (a deprecation notice, an experimental-feature line
    // from a future Bun), and pinning it empty makes this test fail on the day
    // that happens rather than on the day the wiring breaks. What still cannot
    // appear is a line that says something went wrong; the lines themselves are
    // the assertion so a failure prints what the child actually said.
    const errorLines = err.split("\n").filter((l) => /error/i.test(l));
    expect({ code, errorLines }).toEqual({ code: 0, errorLines: [] });

    const r = JSON.parse(out) as {
      appBeforeImport: boolean;
      bootWarnings: number;
      warned: string;
      codexCardShown: boolean;
      labels: string[];
    };
    // The child builds no shell, so each instance's boot guard finds no `#app`
    // and starts no timers or fetches. It announces itself on the way past;
    // asserted so the capture cannot hide a DIFFERENT complaint.
    expect(r.appBeforeImport).toBe(true);
    expect(r.warned).toContain("no #app element");
    // TWO announcements, which is what proves the query-string import really did
    // evaluate a second instance rather than getting the cached first one back —
    // without which this test would pass on any module state at all.
    expect(r.bootWarnings).toBe(2);
    // THE ASSERTION: storage said off, so the fresh instance boots off.
    expect(r.codexCardShown).toBe(false);
    expect(r.labels).not.toContain("Codex · weekly");
    // ...and the cards that are NOT the preference are still drawn, so "off"
    // cannot be a render that failed.
    expect(r.labels).toContain("Weekly · all models");
  },
  // A CHILD PROCESS IS THE ONE THING IN THIS SUITE THAT CAN HANG: a Bun that
  // never starts, or a child wedged before its single `console.log`, leaves
  // both `Response` reads pending forever and the default per-test timeout is
  // the whole run's. 30 s is ~15x the measured cold spawn-and-import (~1.9 s).
  30_000,
);
