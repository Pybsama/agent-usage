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

  test("a tool event carries ONE scalar out of tool_input, as the tool tail", async () => {
    // PR 8's tool tail: `Bash: bun test` on the row. It is the one thing taken
    // out of `tool_input`, and it is a SCALAR — the object itself (a whole file
    // on a Write, a patch on an Edit) still never leaves the machine.
    const body = await capture(
      JSON.stringify({
        session_id: "abc-123",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_use_id: "toolu_01ABC",
        tool_input: { command: "bun test", timeout: 120000, description: "run the suite" },
      }),
    );
    expect(body!.toolName).toBe("Bash");
    expect(body!.toolSummary).toBe("bun test");
    // `command` beats `description`: the row is more useful saying what RAN
    // than saying what the model called it.
    expect(JSON.stringify(body)).not.toContain("run the suite");
  });

  test("the tool summary reads the right field per tool, and is CAPPED at 120", async () => {
    const read = await capture(
      JSON.stringify({
        session_id: "abc-123",
        hook_event_name: "PostToolUse",
        tool_name: "Read",
        tool_input: { file_path: "/Users/rune/source/private/claude-usage/src/server.ts" },
      }),
    );
    expect(read!.toolSummary).toBe(
      "/Users/rune/source/private/claude-usage/src/server.ts",
    );

    // A heredoc pasted into a Bash call is thousands of characters. Capping in
    // the SENDER means it costs a few characters of a label rather than the
    // 4 KB ingress refusing the whole event.
    const huge = await capture(
      JSON.stringify({
        session_id: "abc-123",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "C".repeat(9_000) },
      }),
    );
    expect((huge!.toolSummary as string).length).toBe(120);
    expect(JSON.stringify(huge).length).toBeLessThan(4096);
  });

  test("NEVER forwards prompt, tool_input, tool_response, last_assistant_message or compact_summary", async () => {
    // `compact_summary` was measured at 9,758 bytes on the mini. The payload is
    // BUILT from a dozen scalar fields, so none of this can leak by accident.
    // The tool-tail summary is gated on the three tool hooks, so a `tool_input`
    // riding a `PostCompact` — as it does below — yields nothing at all.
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

  /**
   * Every capped field at once, so one payload can be filled to the brim.
   *
   * `fill` is the character each field is padded with: ASCII for the cap
   * lengths, a two-byte one for the wire-size worst case.
   */
  const stuffed = (event: string, fill: string) => ({
    session_id: "abc-123",
    hook_event_name: event,
    source: fill.repeat(500),
    reason: fill.repeat(500),
    session_title: fill.repeat(5_000),
    cwd: "/very/deep/" + fill.repeat(4_000),
    tool_name: fill.repeat(500),
    tool_use_id: "toolu_" + "A".repeat(500),
    tool_input: { command: fill.repeat(9_000) },
    agent_id: "a" + "b".repeat(500),
    agent_type: fill.repeat(500),
    agent_transcript_path: "/" + fill.repeat(4_000) + "/agent-x.jsonl",
    model: fill.repeat(500),
  });

  test("every free-text field is CAPPED, so an oversize one cannot cost the event", async () => {
    // Measured: a session named with a pasted paragraph produced a 5,000-char
    // `session_title` and a 5.3 KB body, which the 4 KB ingress refused — and
    // the event it refused was the `SessionStart`, so that session got no
    // title, no model and no row until its next prompt. Selecting scalar fields
    // is not by itself a size bound; capping them is.
    //
    // Table-driven over the EVENT, because two fields are gated on it: the tool
    // tail rides the three tool hooks, and the agent transcript path rides
    // `SubagentStop` alone. A cap that only holds on the event that cannot
    // carry the field is not a cap.
    const cases: Array<[string, Record<string, number | null>]> = [
      ["SessionStart", { sessionTitle: 200, cwd: 512, toolName: 64, model: 128,
        source: 32, toolSummary: null, agentTranscriptPath: null }],
      ["PreToolUse", { toolSummary: 120, toolUseId: 128, agentId: 128, agentType: 64,
        agentTranscriptPath: null }],
      // CORROBORATION ONLY (PR 8): the id a finish is filed under is `agent_id`.
      // The path exists so the two can be compared and a disagreement logged —
      // a path-shape rule alone would drop the ~8% of agents whose transcripts
      // sit outside a `/subagents/` layout — and a console.warn cross-check does
      // not get 512 of a 4 KB budget.
      ["SubagentStop", { agentTranscriptPath: 256, agentId: 128, agentType: 64,
        reason: 32, toolSummary: null }],
    ];
    for (const [event, caps] of cases) {
      const body = await capture(JSON.stringify(stuffed(event, "T")), {
        CLAUDE_CODE_ENTRYPOINT: "cli",
      });
      expect(body).not.toBeNull();
      // Comfortably inside EVENT_MAX_BYTES (4096) — the cap the server enforces
      // on Content-Length before it reads a byte.
      expect(JSON.stringify(body).length).toBeLessThan(4096);
      for (const [field, cap] of Object.entries(caps)) {
        if (cap === null) expect(body![field]).toBeNull();
        // ...at exactly the lengths the server's own parser caps to.
        else expect((body![field] as string).length).toBe(cap);
      }
    }
  });

  test("the WORST-CASE body is still under the 4 KB ingress with two-byte characters", async () => {
    // Every cap in this script is a CHARACTER count, and the server's limit is a
    // BYTE count on Content-Length. A Norwegian path plus a Norwegian session
    // title is not exotic on these machines, and it doubles the lot — so the sum
    // of the caps has to clear 4096 with two bytes per character, not one.
    for (const event of ["PreToolUse", "SubagentStop", "SessionStart"]) {
      const body = await capture(JSON.stringify(stuffed(event, "ø")), {
        CLAUDE_CODE_ENTRYPOINT: "cli",
      });
      expect(body).not.toBeNull();
      const bytes = new TextEncoder().encode(JSON.stringify(body)).length;
      expect(bytes).toBeLessThan(4096);
    }
  });

  test("a non-object tool_input costs the TAIL and never the event", async () => {
    // `.tool_input.command` is a hard jq ERROR on a string, an array or a
    // number: jq exits 5, the program yields nothing, the body comes back empty
    // and the script posts NOTHING AT ALL. A lost `PreToolUse`/`PostToolUse` is
    // not a missing label, it is a corrupted in-tool set — an arm with no clear
    // pins a finished session `working` for the full age bound.
    for (const toolInput of ['"just a string"', "[1,2]", "42", "true", "null"]) {
      const body = await capture(
        `{"session_id":"abc-123","hook_event_name":"PreToolUse",` +
          `"tool_name":"Bash","tool_use_id":"toolu_01ABC","tool_input":${toolInput}}`,
      );
      expect(body).not.toBeNull();
      expect(body!.event).toBe("PreToolUse");
      // The pairing half of the payload is intact, which is the whole point.
      expect(body!.toolUseId).toBe("toolu_01ABC");
      expect(body!.toolName).toBe("Bash");
      expect(body!.toolSummary).toBeNull();
    }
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

  test("the agent transcript path rides SubagentStop and NOTHING else", async () => {
    // The comment beside it always claimed "`SubagentStop` only"; now the jq
    // says so too. Its one consumer is a console.warn cross-check on a finish,
    // so a `PreToolUse` paying 256 characters of a 4 KB budget for it would be
    // the field most likely to push a legitimate event over the ingress.
    const path = "/Users/rune/.claude/projects/p/s/subagents/agent-abf234d98bcd6336b.jsonl";
    const stop = await capture(
      JSON.stringify({
        session_id: "abc-123",
        hook_event_name: "SubagentStop",
        agent_id: "abf234d98bcd6336b",
        agent_type: "Explore",
        agent_transcript_path: path,
      }),
    );
    expect(stop!.agentTranscriptPath).toBe(path);
    const pre = await capture(
      JSON.stringify({
        session_id: "abc-123",
        hook_event_name: "PreToolUse",
        tool_name: "Task",
        agent_id: "abf234d98bcd6336b",
        agent_transcript_path: path,
      }),
    );
    expect(pre!.agentTranscriptPath).toBeNull();
  });
});
