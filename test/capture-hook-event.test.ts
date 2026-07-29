// scripts/capture-hook-event.sh — THE EXIT-CODE INVARIANT.
//
// This file exists because of an incident, not a hypothesis. During PR 0h a
// hook that exited non-zero BLOCKED EVERY TOOL IN EVERY SESSION on the machine
// — settings.json is host-global and the matcher is `*` — including the tool
// call needed to remove it. Recovery required a shell outside the agent. A
// `PreToolUse` hook that exits 2 blocks the user's tool call by documented
// design, and other non-zero exits surface as errors.
//
// So the contract this script has to keep is not "usually works": it is ALWAYS
// EXIT 0, and NEVER WRITE A BYTE to stdout or stderr (a hook that prints on
// `PreToolUse` is a hook that talks to the model). These tests drive the three
// failure modes the plan named — a malformed payload, a missing `jq`, an
// unreachable server — plus the empty and binary-garbage cases, and assert both
// halves of the contract each time.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "scripts", "capture-hook-event.sh");

/** An address nothing listens on: port 1 on loopback, refused immediately. */
const DEAD_URL = "http://127.0.0.1:1/api/event";

const GOOD = JSON.stringify({
  session_id: "7f1c2d3e-4b5a-6789-abcd-ef0123456789",
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_use_id: "toolu_01ABC",
  cwd: "/Users/rune/source/private/claude-usage",
});

async function run(
  stdin: string,
  env: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn({
    cmd: ["/bin/bash", SCRIPT],
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "", CLAUDE_USAGE_EVENT_URL: DEAD_URL, ...env },
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code: await proc.exited, stdout, stderr };
}

describe("capture-hook-event.sh always exits 0 and says nothing", () => {
  test("a well-formed payload against an UNREACHABLE server", async () => {
    // The normal state of this deployment: the mini sleeps, and the mac pro's
    // POSTs are refused. `--max-time 1` plus backgrounding is the whole budget.
    const r = await run(GOOD);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });

  test("a MALFORMED payload", async () => {
    for (const bad of ["not json at all", "{", "", "null", "[]", '{"session_id": 7}']) {
      const r = await run(bad);
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("");
    }
  });

  test("a payload with a hostile session id, which is refused rather than sent", async () => {
    // It becomes a map key on the server and a path component in PR 7's local
    // registry, so it is charset-checked here as well as there.
    const r = await run(
      JSON.stringify({ session_id: "../../etc/passwd", hook_event_name: "Stop" }),
    );
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
  });

  test("an unknown hook event is dropped without a POST", async () => {
    const r = await run(
      JSON.stringify({ session_id: "abc-123", hook_event_name: "SessionSuspend" }),
    );
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
  });

  test("NO JQ on PATH", async () => {
    // A PATH with a shell and nothing else is the strongest realistic form of
    // the missing-jq case: no jq, no curl, no perl. The script still has to be
    // a no-op rather than an error the CLI surfaces on every tool call.
    const bin = mkdtempSync(join(tmpdir(), "no-jq-"));
    symlinkSync("/bin/bash", join(bin, "bash"));
    const r = await run(GOOD, { PATH: bin });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });

  test("binary garbage on stdin", async () => {
    const r = await run(" not a payload ÿ");
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });
});

describe("the payload it builds", () => {
  /** Run the script against a one-shot server and return the body it POSTed. */
  async function capture(stdin: string, env: Record<string, string> = {}) {
    let received: unknown = null;
    let resolveGot: () => void;
    const got = new Promise<void>((r) => {
      resolveGot = r;
    });
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        received = await req.json();
        resolveGot();
        return new Response("{}", { headers: { "content-type": "application/json" } });
      },
    });
    try {
      const r = await run(stdin, {
        CLAUDE_USAGE_EVENT_URL: `http://127.0.0.1:${srv.port}/api/event`,
        ...env,
      });
      expect(r.code).toBe(0);
      // The curl is BACKGROUNDED (hooks are synchronous on the tool path), so
      // the POST can land after the script has already exited.
      await Promise.race([got, Bun.sleep(3000)]);
      return received as Record<string, unknown> | null;
    } finally {
      srv.stop(true);
    }
  }

  test("carries identity, the tool ids, the entrypoint and a millisecond watermark", async () => {
    const before = Date.now();
    const body = await capture(GOOD, { CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_PID: "4242" });
    expect(body).not.toBeNull();
    expect(body!.sessionId).toBe("7f1c2d3e-4b5a-6789-abcd-ef0123456789");
    expect(body!.event).toBe("PreToolUse");
    // `tool_use_id` is what makes arms pair with their own clears — a set keyed
    // by anything else is corrupted by parallel tool calls.
    expect(body!.toolUseId).toBe("toolu_01ABC");
    expect(body!.toolName).toBe("Bash");
    expect(body!.cwd).toBe("/Users/rune/source/private/claude-usage");
    // The honest headless discriminator: nothing in any hook PAYLOAD
    // distinguishes `claude -p` from a TUI.
    expect(body!.entrypoint).toBe("cli");
    expect(body!.pid).toBe(4242);
    // MILLISECONDS, from perl — BSD `date` has no %N, and a whole-second
    // watermark cannot order two PreToolUse measured at the same millisecond.
    expect(typeof body!.capturedAt).toBe("number");
    expect(body!.capturedAt as number).toBeGreaterThanOrEqual(before - 1000);
    expect(String(body!.capturedAt).length).toBeGreaterThanOrEqual(13);
    // ~350 bytes, as designed.
    expect(JSON.stringify(body).length).toBeLessThan(600);
  });

  test("NEVER forwards prompt, tool_input, tool_response, last_assistant_message or compact_summary", async () => {
    // `compact_summary` was measured at 9,758 bytes on the mini. The payload is
    // BUILT from a dozen scalar fields, so none of this can leak by accident.
    const fat = JSON.stringify({
      session_id: "abc-123",
      hook_event_name: "PostCompact",
      trigger: "manual",
      compact_summary: "S".repeat(9758),
      prompt: "the user's private prompt",
      tool_input: { command: "cat ~/.ssh/id_ed25519" },
      tool_response: "secret output",
      last_assistant_message: "the model's reply",
      cwd: "/tmp",
    });
    const body = await capture(fat, { CLAUDE_CODE_ENTRYPOINT: "cli" });
    expect(body).not.toBeNull();
    const wire = JSON.stringify(body);
    expect(wire).not.toContain("SSSS");
    expect(wire).not.toContain("private prompt");
    expect(wire).not.toContain("id_ed25519");
    expect(wire).not.toContain("secret output");
    expect(wire).not.toContain("model's reply");
    expect(wire.length).toBeLessThan(400);
  });

  test("every free-text field is CAPPED, so an oversize one cannot cost the event", async () => {
    // Measured: a session named with a pasted paragraph produced a 5,000-char
    // `session_title` and a 5.3 KB body, which the 4 KB ingress refused — and
    // the event it refused was the `SessionStart`, so that session got no
    // title, no model and no row until its next prompt. Selecting scalar fields
    // is not by itself a size bound; capping them is.
    const body = await capture(
      JSON.stringify({
        session_id: "abc-123",
        hook_event_name: "SessionStart",
        source: "startup",
        session_title: "T".repeat(5_000),
        cwd: "/very/deep/" + "path/".repeat(400),
        tool_name: "N".repeat(500),
        model: "M".repeat(500),
      }),
      { CLAUDE_CODE_ENTRYPOINT: "cli" },
    );
    expect(body).not.toBeNull();
    // Comfortably inside EVENT_MAX_BYTES (4096) — the cap the server enforces
    // on Content-Length before it reads a byte.
    expect(JSON.stringify(body).length).toBeLessThan(4096);
    // ...at exactly the lengths the server's own parser would have capped to.
    expect((body!.sessionTitle as string).length).toBe(200);
    expect((body!.cwd as string).length).toBe(512);
    expect((body!.toolName as string).length).toBe(64);
    expect((body!.model as string).length).toBe(128);
  });

  test("carries the SubagentStop discriminators, empty agent_type included", async () => {
    // The server ignores `SubagentStop` with an empty `agent_type` entirely (an
    // internal title agent trails almost every Stop with a fresh agent_id), so
    // the field has to arrive for it to be judged on.
    const body = await capture(
      JSON.stringify({
        session_id: "abc-123",
        hook_event_name: "SubagentStop",
        agent_id: "abf234d98bcd6336b",
        agent_type: "",
        cwd: "/tmp",
      }),
    );
    expect(body!.agentId).toBe("abf234d98bcd6336b");
    expect(body!.agentType).toBe("");
  });
});
