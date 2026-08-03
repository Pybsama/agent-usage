// scripts/capture-needs-attention.sh — THE FILTER IS THE FEATURE.
//
// This script turns Claude Code's `Notification` hook into the red "waiting for
// a human" row on the LIVE panel. The interesting half is what it REFUSES: the
// same event also carries purely informational notifications (`agent_completed`
// — "code-reviewer finished" — and `auth_success`), and a stamp for one of those
// paints a session that is happily WORKING red, sort-first and unfoldable for
// half an hour. That inverts the exact distinction the feature exists to draw.
//
// The subscription is filtered twice on purpose — once by the settings.json
// `matcher`, once by the script itself — so that a matcher loosened back to "*"
// (a merge, someone pasting an older snippet) cannot restore the bug. Only the
// second filter is testable from here, and it is the one that has to hold on its
// own.
//
// HERMETIC: `CLAUDE_USAGE_ATTENTION_URL` defaults to the LIVE dashboard, so
// `run()` seeds it with a refused loopback address and every test that wants a
// real POST goes through oneShotServer(). See test/capture-env.ts.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  cleanupTempDirs,
  DEAD_URL,
  HOST,
  oneShotServer,
  posixBinWithout,
  tempDir,
} from "./capture-env.ts";

const SCRIPT = join(import.meta.dir, "..", "scripts", "capture-needs-attention.sh");

const SID = "7f1c2d3e-4b5a-6789-abcd-ef0123456789";

/** The six `notification_type`s that mean "a human is being asked for". */
const REQUESTS = [
  "permission_prompt",
  "idle_prompt",
  "agent_needs_input",
  "worker_permission_prompt",
  "elicitation_dialog",
  "elicitation_url_dialog",
];

const freshStampDir = () => tempDir("cu-attn-");

// Every dir above is a real mkdtemp in $TMPDIR and this file makes one per
// spawn, so without this the suite leaves ~80 of them behind on every run.
afterAll(cleanupTempDirs);

async function run(
  stdin: string,
  env: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn({
    cmd: ["/bin/bash", SCRIPT],
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      // Seeded before the spread, so a test that forgets to override it is
      // refused by loopback rather than posting at the live dashboard.
      CLAUDE_USAGE_ATTENTION_URL: DEAD_URL,
      ...env,
      // AFTER the spread, and lazily: as a seed before it, `freshStampDir()`
      // ran on every call and its dir was then thrown away by the caller's
      // override — one leaked mkdtemp per spawn for nothing.
      CLAUDE_USAGE_ATTENTION_STAMP_DIR:
        env.CLAUDE_USAGE_ATTENTION_STAMP_DIR ?? freshStampDir(),
    },
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code: await proc.exited, stdout, stderr };
}

/**
 * Run against a one-shot server and report what (if anything) it POSTed.
 *
 * `waitMs` is only ever spent when NOTHING arrives — the race short-circuits on
 * the first request — and this script's curl is synchronous (unlike
 * capture-hook-event.sh's, which is backgrounded), so by the time `run()`
 * resolves any POST has already been served. The margin is paranoia, and the
 * refusal tests below pass a small one so a loop of them stays inside bun's
 * 5s per-test budget.
 */
function capture(payload: unknown, env: Record<string, string> = {}, waitMs = 2000) {
  return oneShotServer(async (url) => {
    // No stamp dir seeded here: `run()` already defaults to a fresh one when
    // the caller supplies none, and seeding it here made a second dir per
    // capture that the spread immediately discarded.
    const r = await run(JSON.stringify(payload), {
      ...env,
      CLAUDE_USAGE_ATTENTION_URL: url,
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  }, waitMs);
}

/** capture() tuned for the assertion "it posted nothing". */
const captureNoPost = (payload: unknown, env: Record<string, string> = {}) =>
  capture(payload, env, 400);

const prompt = (over: Record<string, unknown> = {}) => ({
  session_id: SID,
  hook_event_name: "Notification",
  notification_type: "permission_prompt",
  message: "Claude needs your permission to use Bash",
  cwd: "/Users/rune/source/private/claude-usage",
  ...over,
});

describe("capture-needs-attention.sh posts a request for a human", () => {
  test("a permission prompt reaches /api/attention with the row's fields", async () => {
    const { body, path, method, contentType } = await capture(prompt());
    expect(path).toBe("/api/probe");
    // The verb and the content type are half the contract: `/api/attention`
    // only matches `req.method === "POST"`, so a script edited to any other
    // verb still delivers a body to THIS server and would pass every assertion
    // below while ingesting nothing at all in production.
    expect(method).toBe("POST");
    expect(contentType).toBe("application/json");
    expect(body).not.toBeNull();
    expect(body!.host).toBe(HOST);
    expect(body!.sessionId).toBe(SID);
    expect(body!.message).toBe("Claude needs your permission to use Bash");
    // Carried since PR 6 so the server can weigh it against a told working/idle
    // state — `idle_prompt` in particular is a timer, not a request, and the
    // server can only override what it can see.
    expect(body!.notificationType).toBe("permission_prompt");
    expect(typeof body!.capturedAt).toBe("string");
    expect(body!.capturedAt as string).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  test("EVERY request-shaped notification_type is accepted", async () => {
    for (const notification_type of REQUESTS) {
      const { body } = await capture(prompt({ notification_type }));
      expect(body).not.toBeNull();
      expect(body!.notificationType).toBe(notification_type);
    }
  });

  test("the message is CUT to 200 characters before it goes on the wire", async () => {
    // Cut here as well as on the server: there is no reason to put 4 KB on the
    // wire to have ~120 characters of it shown on a row.
    const { body } = await capture(prompt({ message: "M".repeat(5000) }));
    expect((body!.message as string).length).toBe(200);
  });

  test("a non-string message becomes null rather than costing the stamp", async () => {
    const { body } = await capture(prompt({ message: { text: "structured" } }));
    expect(body).not.toBeNull();
    expect(body!.message).toBeNull();
    expect(body!.sessionId).toBe(SID);
  });
});

describe("...and refuses everything that is not one", () => {
  test("INFORMATIONAL notifications never post — this is the whole filter", async () => {
    // `agent_completed` is the dangerous one: a session whose subagent just
    // returned is WORKING, and painting it red is the opposite of the feature.
    for (const notification_type of ["agent_completed", "auth_success", "anything_else"]) {
      const { body } = await captureNoPost(prompt({ notification_type }));
      expect(body).toBeNull();
    }
  });

  test("an ABSENT notification_type is refused with the rest, not waved through", async () => {
    // The matcher tests the same field, so a CLI that stopped sending it would
    // never fire this hook at all — "missing" means an unknown sender, not an
    // old one, and fail-closed is the only safe reading.
    const { body } = await captureNoPost({
      session_id: SID,
      hook_event_name: "Notification",
      message: "something",
    });
    expect(body).toBeNull();
  });

  test("a hostile session id is refused rather than sanitised", async () => {
    // It becomes a path component here (the stamp file) and a map key on the
    // server, so it is charset-checked in both places.
    for (const session_id of ["../../etc/passwd", "a/b", "with space", "semi;colon"]) {
      const { body } = await captureNoPost(prompt({ session_id }));
      expect(body).toBeNull();
    }
  });

  test("no session_id at all posts nothing", async () => {
    const { body } = await captureNoPost(prompt({ session_id: "" }));
    expect(body).toBeNull();
  });
});

describe("the self-throttle", () => {
  test("a second notification inside the window does not post again", async () => {
    // The hook fires once per prompt, so in normal operation this never trips —
    // it is the guard against a hook wired into something that loops.
    const dir = freshStampDir();
    const first = await capture(prompt(), {
      CLAUDE_USAGE_ATTENTION_STAMP_DIR: dir,
      CLAUDE_USAGE_ATTENTION_MIN_SECONDS: "600",
    });
    expect(first.body).not.toBeNull();
    expect(existsSync(join(dir, SID))).toBe(true);

    const second = await captureNoPost(prompt(), {
      CLAUDE_USAGE_ATTENTION_STAMP_DIR: dir,
      CLAUDE_USAGE_ATTENTION_MIN_SECONDS: "600",
    });
    expect(second.body).toBeNull();
  });

  test("MIN_SECONDS=0 lets every notification through", async () => {
    const dir = freshStampDir();
    for (let i = 0; i < 2; i++) {
      const { body } = await capture(prompt(), {
        CLAUDE_USAGE_ATTENTION_STAMP_DIR: dir,
        CLAUDE_USAGE_ATTENTION_MIN_SECONDS: "0",
      });
      expect(body).not.toBeNull();
    }
  });

  test("a GARBAGE stamp is read as 'never', not as an error", async () => {
    // The stamp is written by this script and by nothing else, but it lives in
    // a shared /tmp; a non-numeric one must not wedge the throttle shut.
    const dir = freshStampDir();
    writeFileSync(join(dir, SID), "not-a-timestamp");
    const { body } = await capture(prompt(), {
      CLAUDE_USAGE_ATTENTION_STAMP_DIR: dir,
      CLAUDE_USAGE_ATTENTION_MIN_SECONDS: "600",
    });
    expect(body).not.toBeNull();
    expect(readFileSync(join(dir, SID), "utf8")).toMatch(/^\d+$/);
  });

  test("its stamp dir is its OWN — a heartbeat stamp does not silence it", async () => {
    // The two throttles are independent by design: a shared dir would let the
    // heartbeat's 12-hour sweep delete stamps this script is still counting
    // against, and vice versa. Asserted by name so a future "tidy-up" that
    // merges the two dirs fails here.
    const dir = freshStampDir();
    await capture(prompt(), { CLAUDE_USAGE_ATTENTION_STAMP_DIR: dir });
    expect(readdirSync(dir)).toContain(SID);
  });
});

describe("it fails quietly, always", () => {
  test("an UNREACHABLE dashboard is a silent exit 0", async () => {
    // The normal state of this deployment: the mini sleeps and the mac pro's
    // POSTs are refused. `--max-time 1` is the entire budget, and it is spent
    // while a human is already being asked a question.
    const r = await run(JSON.stringify(prompt()));
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });

  test("malformed, empty and binary stdin all exit 0 silently", async () => {
    for (const bad of ["", "{", "not json", "null", "[]", '{"session_id": 7}', " ÿ x"]) {
      const r = await run(bad);
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("");
    }
  });

  test("NO JQ and NO CURL are each a silent no-op", async () => {
    for (const missing of [["jq"], ["curl"], ["jq", "curl"]]) {
      const r = await run(JSON.stringify(prompt()), { PATH: posixBinWithout(...missing) });
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("");
    }
  });

  test("a stamp dir it cannot create costs nothing", async () => {
    const r = await run(JSON.stringify(prompt()), {
      CLAUDE_USAGE_ATTENTION_STAMP_DIR: "/dev/null/not-a-dir",
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });

  test("a dashboard that ACCEPTS and never answers is bounded by --max-time", async () => {
    // The failure mode the flag exists to prevent, and the one a refused
    // connection cannot exercise: a dashboard that completes the TCP handshake
    // and then never replies (swapping, wedged, half-deployed). Without
    // `--max-time` this hook hangs — while a human is already waiting on the
    // prompt it fired for. The script's own header claims the bound; this is
    // what checks it.
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Promise<Response>(() => {}), // accepted, never answered
    });
    try {
      const t0 = Date.now();
      const r = await run(JSON.stringify(prompt()), {
        CLAUDE_USAGE_ATTENTION_URL: `http://127.0.0.1:${srv.port}/api/attention`,
      });
      const elapsedMs = Date.now() - t0;
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("");
      // `--max-time 1` plus spawn overhead. Deliberately well inside bun's 5s
      // per-test budget, so an unbounded curl fails this assertion rather than
      // timing the whole test out with a less obvious message.
      expect(elapsedMs).toBeLessThan(3000);
    } finally {
      srv.stop(true);
    }
    // Explicit budget rather than bun's 5s default: measured ~1.1s here, and an
    // unbounded curl never returns at all, so the cap is what turns that into a
    // named failure instead of a suite that sits there.
  }, 4000);

  test("a dashboard that answers 500 is still a silent exit 0", async () => {
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("boom", { status: 500 }),
    });
    try {
      const r = await run(JSON.stringify(prompt()), {
        CLAUDE_USAGE_ATTENTION_URL: `http://127.0.0.1:${srv.port}/api/attention`,
      });
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("");
    } finally {
      srv.stop(true);
    }
  });
});
