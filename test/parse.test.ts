import { expect, test, describe } from "bun:test";
import {
  agentCompletionFromEntry,
  agentLinksFromEntry,
  agentTypeFromEntry,
  assistantTextFromEntry,
  customTitleFromEntry,
  firstUserTextFromEntry,
  isSubagentTranscript,
  isUserTurnBoundary,
  mcpServersFromEntry,
  messageTextsFromEntry,
  MESSAGE_TEXT_MAX_BYTES,
  parseLine,
  skillInvocationsFromEntry,
  toolPathsFromEntry,
  truncateMessageText,
  userPromptFromEntry,
} from "../src/parse";

const ctx = {
  sourceFile: "/fake/file.jsonl",
  isProjectRoot: (p: string) => p === "/Users/rune/source/private/torrent-manager",
  fallbackProject: "-fallback-dir",
};

describe("parseLine", () => {
  test("parses an assistant usage line", () => {
    const row = parseLine(
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-07-03T10:00:00.000Z",
        cwd: "/Users/rune/source/private/torrent-manager",
        sessionId: "s1",
        requestId: "req_1",
        message: {
          id: "msg_1",
          model: "claude-opus-4-8",
          usage: {
            input_tokens: 100,
            output_tokens: 50,
            cache_read_input_tokens: 10,
            cache_creation_input_tokens: 200,
            cache_creation: {
              ephemeral_5m_input_tokens: 150,
              ephemeral_1h_input_tokens: 50,
            },
          },
        },
      }),
      ctx,
    );
    expect(row).not.toBeNull();
    expect(row!.dedupKey).toBe("msg_1 req_1");
    expect(row!.project).toBe("/Users/rune/source/private/torrent-manager");
    expect(row!.input).toBe(100);
    expect(row!.output).toBe(50);
    expect(row!.cacheRead).toBe(10);
    expect(row!.cacheWrite5m).toBe(150);
    expect(row!.cacheWrite1h).toBe(50);
  });

  test("missing requestId still parses with a null-suffixed dedup key", () => {
    const row = parseLine(
      JSON.stringify({
        type: "assistant",
        cwd: "/Users/rune/source/private/torrent-manager",
        message: {
          id: "msg_2",
          model: "claude-opus-4-8",
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      }),
      ctx,
    );
    expect(row).not.toBeNull();
    expect(row!.requestId).toBeNull();
    expect(row!.dedupKey).toBe("msg_2 ");
  });

  test("falls back to all-5m when cache_creation sub-object is absent", () => {
    const row = parseLine(
      JSON.stringify({
        type: "assistant",
        cwd: "/Users/rune/source/private/torrent-manager",
        requestId: "r",
        message: {
          id: "m",
          model: "claude-opus-4-8",
          usage: { input_tokens: 1, cache_creation_input_tokens: 300 },
        },
      }),
      ctx,
    );
    expect(row!.cacheWrite5m).toBe(300);
    expect(row!.cacheWrite1h).toBe(0);
  });

  test("skips <synthetic> entries", () => {
    expect(
      parseLine(
        JSON.stringify({
          type: "assistant",
          message: { id: "m", model: "<synthetic>", usage: { input_tokens: 9 } },
        }),
        ctx,
      ),
    ).toBeNull();
  });

  test("skips lines without a usage block", () => {
    expect(parseLine(JSON.stringify({ type: "mode" }), ctx)).toBeNull();
    expect(parseLine("", ctx)).toBeNull();
    expect(parseLine("not json", ctx)).toBeNull();
  });

  test("agentId comes from the line's field, else the subagent file path", () => {
    const usage = { input_tokens: 1 };
    const mk = (extra: object) =>
      JSON.stringify({
        type: "assistant",
        requestId: "r",
        message: { id: "m", model: "claude-opus-4-8", usage },
        ...extra,
      });
    // Main-session line in a main transcript: no agent.
    expect(parseLine(mk({}), ctx)!.agentId).toBeNull();
    // Explicit agentId field wins (old inline-sidechain format).
    expect(parseLine(mk({ agentId: "abc123" }), ctx)!.agentId).toBe("abc123");
    // Subagent file path fallback.
    const subCtx = { ...ctx, sourceFile: "/x/s1/subagents/agent-a9f.jsonl" };
    expect(parseLine(mk({}), subCtx)!.agentId).toBe("a9f");
  });

  test("uses fallback project when cwd is absent", () => {
    const row = parseLine(
      JSON.stringify({
        type: "assistant",
        requestId: "r",
        message: {
          id: "m",
          model: "claude-opus-4-8",
          usage: { input_tokens: 1 },
        },
      }),
      ctx,
    );
    expect(row!.project).toBe("-fallback-dir");
  });
});

describe("agentLinksFromEntry", () => {
  test("Agent/Task tool_use yields the type half (default general-purpose)", () => {
    const entry = {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "launching" },
          { type: "tool_use", id: "t1", name: "Agent", input: { subagent_type: "Explore" } },
          { type: "tool_use", id: "t2", name: "Task", input: { prompt: "x" } },
          { type: "tool_use", id: "t3", name: "Bash", input: { command: "ls" } },
        ],
      },
    };
    expect(agentLinksFromEntry(entry)).toEqual([
      { toolUseId: "t1", agentType: "Explore" },
      { toolUseId: "t2", agentType: "general-purpose" },
    ]);
  });

  test("the launch half also carries the call's description, when it wrote one", () => {
    const entry = {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "t1",
            name: "Agent",
            input: { subagent_type: "opus-finder", description: "review:correctness" },
          },
          // No description, and a blank one: neither may invent a label — an
          // empty string would still count as an observation downstream.
          { type: "tool_use", id: "t2", name: "Task", input: { prompt: "x" } },
          { type: "tool_use", id: "t3", name: "Agent", input: { description: "   " } },
        ],
      },
    };
    expect(agentLinksFromEntry(entry)).toEqual([
      { toolUseId: "t1", agentType: "opus-finder", description: "review:correctness" },
      { toolUseId: "t2", agentType: "general-purpose" },
      { toolUseId: "t3", agentType: "general-purpose" },
    ]);
  });

  test("a tool_result with toolUseResult.agentId yields the id half", () => {
    const entry = {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "launched" }],
      },
      toolUseResult: { agentId: "a1b2", isAsync: true, status: "running" },
    };
    expect(agentLinksFromEntry(entry)).toEqual([{ toolUseId: "t1", agentId: "a1b2" }]);
  });

  test("plain lines yield nothing", () => {
    expect(agentLinksFromEntry({ type: "user", message: { content: "hi" } })).toEqual([]);
    expect(agentLinksFromEntry({ type: "mode" })).toEqual([]);
    // A tool_result without an agentId in toolUseResult is not a link.
    expect(
      agentLinksFromEntry({
        message: { content: [{ type: "tool_result", tool_use_id: "t9" }] },
        toolUseResult: { stdout: "ok" },
      }),
    ).toEqual([]);
  });
});

describe("agentTypeFromEntry", () => {
  const agentFile = "/p/s1/subagents/agent-a1.jsonl";

  test("an assistant line's attributionAgent types its own agent, from the line's id", () => {
    expect(
      agentTypeFromEntry(
        { type: "assistant", agentId: "a1", attributionAgent: "code-reviewer" },
        agentFile,
      ),
    ).toEqual({ agentId: "a1", agentType: "code-reviewer" });
  });

  test("falls back to the agent id in the path, like rowFromEntry does", () => {
    expect(agentTypeFromEntry({ attributionAgent: "Explore" }, agentFile)).toEqual({
      agentId: "a1",
      agentType: "Explore",
    });
  });

  test("main-session lines never yield a type", () => {
    // Real main transcripts DO carry the key — set to null — on some lines, and
    // they have no agent id at all. Both guards have to hold.
    expect(agentTypeFromEntry({ type: "user", attributionAgent: null }, "/p/s1.jsonl")).toBeNull();
    expect(agentTypeFromEntry({ type: "assistant" }, "/p/s1.jsonl")).toBeNull();
    expect(agentTypeFromEntry({ attributionAgent: "Explore" }, "/p/s1.jsonl")).toBeNull();
    expect(agentTypeFromEntry({ attributionAgent: "", agentId: "a1" }, agentFile)).toBeNull();
    expect(agentTypeFromEntry(null, agentFile)).toBeNull();
  });
});

describe("agentCompletionFromEntry", () => {
  const ts = "2026-07-03T10:05:00.000Z";

  test("an async launch is NOT a completion", () => {
    // The measured trap: every modern Agent launch is async, and its
    // toolUseResult.agentId half is written at LAUNCH time. Reading that as a
    // finish would mark every subagent finished the moment it started.
    expect(
      agentCompletionFromEntry({
        type: "user",
        timestamp: ts,
        toolUseResult: { agentId: "a1", isAsync: true, status: "async_launched" },
      }),
    ).toBeNull();
  });

  test("a synchronous completed tool result finishes AND types the agent", () => {
    expect(
      agentCompletionFromEntry({
        type: "user",
        timestamp: ts,
        toolUseResult: { agentId: "a1", status: "completed", agentType: "Explore" },
      }),
    ).toEqual({ agentId: "a1", agentType: "Explore", finishedAt: ts });
  });

  // A real subagent id: `a` + 16 hex, the shape 662 of 662 in the corpus have.
  const AID = "a0123456789abcdef";
  const notif = (id: string, status: string) =>
    `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n` +
    "<result>done</result>\n</task-notification>";

  test("a task-notification finishes an async agent, in all three shapes", () => {
    const blob = notif(AID, "completed");
    const expected = { agentId: AID, agentType: null, finishedAt: ts };
    // queue-operation content, the injected user turn, and the attachment copy.
    expect(agentCompletionFromEntry({ type: "queue-operation", timestamp: ts, content: blob })).toEqual(expected);
    expect(
      agentCompletionFromEntry({
        type: "user",
        timestamp: ts,
        message: { role: "user", content: blob },
      }),
    ).toEqual(expected);
    expect(
      agentCompletionFromEntry({ type: "attachment", timestamp: ts, attachment: { prompt: blob } }),
    ).toEqual(expected);
  });

  test("every TERMINAL status is a finish, not just completed", () => {
    // The corpus carries failed (80), killed (6) and stopped (2) as well, and
    // some samples only ever emit `failed`. Reading only `completed` left a dead
    // agent pulsing as `running` and its session `working` for a full window.
    for (const status of ["completed", "failed", "killed", "stopped"]) {
      expect(
        agentCompletionFromEntry({ type: "queue-operation", timestamp: ts, content: notif(AID, status) }),
      ).toEqual({ agentId: AID, agentType: null, finishedAt: ts });
      expect(
        agentCompletionFromEntry({
          type: "user",
          timestamp: ts,
          toolUseResult: { agentId: AID, status, agentType: "Explore" },
        }),
      ).toEqual({ agentId: AID, agentType: "Explore", finishedAt: ts });
    }
    // ...but a status that means the agent is still going is still not a finish.
    for (const status of ["async_launched", "in_progress", "queued"]) {
      expect(
        agentCompletionFromEntry({ type: "queue-operation", timestamp: ts, content: notif(AID, status) }),
      ).toBeNull();
      expect(
        agentCompletionFromEntry({
          type: "user",
          timestamp: ts,
          toolUseResult: { agentId: AID, status },
        }),
      ).toBeNull();
    }
  });

  test("a background-Bash task id is not an agent and never enters the store", () => {
    // Backgrounded shells are "tasks" too and get their own notifications with a
    // short base-36 id. Believing them would create agent_types rows for things
    // that are not agents, with a finish for an agent that never existed.
    for (const id of ["b3fpu18dh", "b9skq2", "task-1", ""]) {
      expect(
        agentCompletionFromEntry({ type: "queue-operation", timestamp: ts, content: notif(id, "completed") }),
      ).toBeNull();
    }
  });

  test("only notification-carrying entry types are scanned, and only small strings", () => {
    const blob = notif(AID, "completed");
    // Prose QUOTING a notification — a real occurrence in the corpus, on an
    // assistant line — is not a finish.
    expect(
      agentCompletionFromEntry({ type: "assistant", timestamp: ts, message: { content: blob } }),
    ).toBeNull();
    expect(agentCompletionFromEntry({ timestamp: ts, content: blob })).toBeNull();
    // ...and a megabyte of pasted content is skipped without being scanned.
    const fat = blob + "x".repeat(80 * 1024);
    expect(
      agentCompletionFromEntry({ type: "user", timestamp: ts, message: { content: fat } }),
    ).toBeNull();
  });

  test("a still-running notification and a timestampless line yield nothing", () => {
    expect(
      agentCompletionFromEntry({
        type: "queue-operation",
        timestamp: ts,
        content: notif(AID, "async_launched"),
      }),
    ).toBeNull();
    // No instant, no completion — never a finish dated from nothing.
    expect(
      agentCompletionFromEntry({
        toolUseResult: { agentId: AID, status: "completed" },
      }),
    ).toBeNull();
    expect(agentCompletionFromEntry({ type: "user", timestamp: ts, message: { content: "hi" } })).toBeNull();
  });
});

describe("skill / MCP / turn-boundary extractors", () => {
  test("Skill tool_use and <command-name> markers open spans", () => {
    expect(
      skillInvocationsFromEntry({
        message: {
          content: [
            { type: "tool_use", id: "t1", name: "Skill", input: { skill: "code-review", args: "main" } },
          ],
        },
      }),
    ).toEqual(["code-review"]);
    expect(
      skillInvocationsFromEntry({
        type: "user",
        message: { role: "user", content: "<command-name>/commit</command-name>\n<command-message>commit</command-message>" },
      }),
    ).toEqual(["commit"]);
    expect(skillInvocationsFromEntry({ message: { content: "hello" } })).toEqual([]);
  });

  test("mcpServersFromEntry extracts distinct server names", () => {
    expect(
      mcpServersFromEntry({
        message: {
          content: [
            { type: "tool_use", id: "a", name: "mcp__github__search_issues", input: {} },
            { type: "tool_use", id: "b", name: "mcp__github__get_issue", input: {} },
            { type: "tool_use", id: "c", name: "mcp__claude_ai_Context7__query-docs", input: {} },
            { type: "tool_use", id: "d", name: "Bash", input: {} },
          ],
        },
      }).sort(),
    ).toEqual(["claude_ai_Context7", "github"]);
  });

  test("isUserTurnBoundary: real prompts yes, tool results no", () => {
    expect(
      isUserTurnBoundary({ type: "user", message: { role: "user", content: "do the thing" } }),
    ).toBe(true);
    expect(
      isUserTurnBoundary({
        type: "user",
        message: { role: "user", content: [{ type: "text", text: "queued message" }] },
      }),
    ).toBe(true);
    expect(
      isUserTurnBoundary({
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] },
      }),
    ).toBe(false);
    expect(isUserTurnBoundary({ type: "assistant", message: { role: "assistant", content: [] } })).toBe(false);
    expect(isUserTurnBoundary({ type: "queue-operation" })).toBe(false);
  });
});

describe("firstUserTextFromEntry", () => {
  const user = (content: unknown, extra: Record<string, unknown> = {}) => ({
    type: "user",
    message: { role: "user", content },
    ...extra,
  });

  test("string content: collapsed prose", () => {
    expect(firstUserTextFromEntry(user("  Fix   the\n  bug  "))).toBe(
      "Fix the bug",
    );
  });

  test("block content: first text block wins", () => {
    expect(
      firstUserTextFromEntry(
        user([
          { type: "text", text: "Refactor the parser" },
          { type: "text", text: "second block ignored" },
        ]),
      ),
    ).toBe("Refactor the parser");
  });

  test("sidechain and meta lines are skipped", () => {
    expect(firstUserTextFromEntry(user("hi", { isSidechain: true }))).toBeNull();
    expect(firstUserTextFromEntry(user("hi", { isMeta: true }))).toBeNull();
  });

  test("a typed command is titled as the user typed it", () => {
    expect(
      firstUserTextFromEntry(
        user("<command-name>/commit</command-name>\n<command-args>and push</command-args>"),
      ),
    ).toBe("/commit and push");
    // Args carry the author's newlines; a title is one line.
    expect(
      firstUserTextFromEntry(
        user("<command-name>/x</command-name>\n<command-args>a\n\n  b</command-args>"),
      ),
    ).toBe("/x a b");
    // A `!`-mode shell turn is NOT a title, args or not: `! ls` names the key
    // pressed exactly as `/clear` does, and it displaced 15 stored prose titles
    // in the measurement (2026-09-22). The prompt path still lists it.
    expect(firstUserTextFromEntry(user("<bash-input>ls -la</bash-input>"))).toBeNull();
    expect(firstUserTextFromEntry(user("<bash-input>ls</bash-input>"))).toBeNull();
    expect(userPromptFromEntry(user("<bash-input>ls -la</bash-input>"))).toEqual({
      kind: "command",
      text: "! ls -la",
    });
  });

  test("an ARGLESS command is not a title — the harvest falls through", () => {
    // `/clear` names the key the user pressed, not the session. 518 of 543
    // stored titles would have moved to one (measured 2026-09-22); the prompt
    // path still lists it, because there it IS the turn that happened.
    expect(
      firstUserTextFromEntry(
        user("<command-name>/clear</command-name>\n<command-args></command-args>"),
      ),
    ).toBeNull();
    expect(firstUserTextFromEntry(user("<command-name>/review</command-name>"))).toBeNull();
    expect(
      userPromptFromEntry(user("<command-name>/clear</command-name>")),
    ).toEqual({ kind: "command", text: "/clear" });
  });

  test("XML-ish noise and malformed envelopes are still skipped", () => {
    expect(
      firstUserTextFromEntry(user("<local-command-stdout>Set model</local-command-stdout>")),
    ).toBeNull();
    expect(firstUserTextFromEntry(user("<task-notification>done</task-notification>"))).toBeNull();
    // An envelope with no name, and an empty `!`-turn: recognised but not
    // renderable, so neither a title nor a fall-through to raw tags.
    expect(firstUserTextFromEntry(user("<command-args>only args</command-args>"))).toBeNull();
    expect(firstUserTextFromEntry(user("<bash-input></bash-input>"))).toBeNull();
  });

  test("interrupt pseudo-user lines are skipped", () => {
    expect(
      firstUserTextFromEntry(user("[Request interrupted by user]")),
    ).toBeNull();
    expect(
      firstUserTextFromEntry(user("[Request interrupted by user for tool use]")),
    ).toBeNull();
  });

  test("tool-result turns and empty/non-user entries yield null", () => {
    expect(
      firstUserTextFromEntry(
        user([{ type: "tool_result", tool_use_id: "t", content: "ok" }]),
      ),
    ).toBeNull();
    expect(firstUserTextFromEntry(user("   "))).toBeNull();
    expect(firstUserTextFromEntry(user([]))).toBeNull();
    expect(
      firstUserTextFromEntry({ type: "assistant", message: { role: "assistant", content: "x" } }),
    ).toBeNull();
  });

  test("long prose is truncated to a bounded length", () => {
    const long = "word ".repeat(100).trim();
    const title = firstUserTextFromEntry(user(long))!;
    expect(title.length).toBeLessThanOrEqual(120);
    expect(title.endsWith("…")).toBe(true);
  });

  // The `max` override backs /api/session-titles, which renders the same first
  // prompt in a much wider row than the stored 120-char title column.
  describe("max override", () => {
    test("raises the cap: text between the default and max survives whole", () => {
      const long = "x".repeat(200);
      expect(firstUserTextFromEntry(user(long), 300)).toBe(long);
      // ...and is cut at the DEFAULT cap when max is not passed.
      expect(firstUserTextFromEntry(user(long))!.length).toBe(120);
    });

    test("the ellipsis is appended ONLY when the text was cut", () => {
      // Exactly at the cap: no cut, so no ellipsis.
      const exact = "y".repeat(50);
      expect(firstUserTextFromEntry(user(exact), 50)).toBe(exact);
      expect(firstUserTextFromEntry(user(exact), 50)!.endsWith("…")).toBe(false);
      // Shorter than the cap: likewise untouched.
      expect(firstUserTextFromEntry(user("short"), 50)).toBe("short");
      // One character over: cut, ellipsis, and the total stays within the cap.
      const over = "y".repeat(51);
      const cut = firstUserTextFromEntry(user(over), 50)!;
      expect(cut).toBe("y".repeat(49) + "…");
      expect(cut.length).toBe(50);
    });

    test("lowering the cap tightens it, and the cap counts COLLAPSED chars", () => {
      expect(firstUserTextFromEntry(user("abcdefghij"), 4)).toBe("abc…");
      // Whitespace is collapsed before the measurement, so the newlines in this
      // 3-word prompt do not eat into the budget.
      expect(firstUserTextFromEntry(user("one\n\n  two   three"), 13)).toBe("one two three");
    });

    test("the cap applies to prose only — noise is still dropped, not truncated", () => {
      expect(firstUserTextFromEntry(user("<local-command-stdout>x</local-command-stdout>"), 300)).toBeNull();
      expect(firstUserTextFromEntry(user("[Request interrupted by user]"), 300)).toBeNull();
    });

    test("a command title is CAPPED like prose, not dropped", () => {
      const args = "z".repeat(200);
      const title = firstUserTextFromEntry(
        user(`<command-name>/fable-orchestrate</command-name><command-args>${args}</command-args>`),
      )!;
      expect(title.length).toBe(120);
      expect(title.startsWith("/fable-orchestrate z")).toBe(true);
      expect(title.endsWith("…")).toBe(true);
    });
  });

  // The envelope the CLI wraps a PASTE in. Its close tag repeats the open tag's
  // attributes (`</pasted_content id="1a7d">`), which is the spelling these
  // assertions pin: the well-formed `</pasted_content>` is not what is on disk.
  describe("pasted_content envelopes", () => {
    const pasted = (id: string, body: string) =>
      `<pasted_content id="${id}">\n${body}\n</pasted_content id="${id}">\n`;

    test("a turn that OPENS with a paste is titled by the pasted text", () => {
      expect(
        firstUserTextFromEntry(user("\n\n" + pasted("1a7d", "Fresh session to execute the plan"))),
      ).toBe("Fresh session to execute the plan");
    });

    test("text typed after the paste is kept", () => {
      expect(
        firstUserTextFromEntry(user(pasted("5caf", "the brief") + "\nWhy is this failing?")),
      ).toBe("the brief Why is this failing?");
    });

    test("consecutive pastes are both unwrapped", () => {
      expect(
        firstUserTextFromEntry(user(pasted("a", "one") + pasted("b", "two"))),
      ).toBe("one two");
    });

    test("a paste in the MIDDLE of a turn is left exactly as it was", () => {
      // Titles that are correct today must not move, and prose that merely
      // QUOTES the tag must not be rewritten.
      const mid = "We have " + pasted("5caf", "plans/x.mdx");
      expect(firstUserTextFromEntry(user(mid))).toBe(
        'We have <pasted_content id="5caf"> plans/x.mdx </pasted_content id="5caf">',
      );
    });

    test("the close tag is matched on the open tag's ATTRIBUTES, whitespace aside", () => {
      // The CLI spells both tags with exactly one leading space, so nothing on
      // disk exercises the tolerance — pin it here, or the comparison can be
      // tightened to an exact match without a test noticing.
      expect(
        firstUserTextFromEntry(
          user('<pasted_content id="1a7d">\nthe brief\n</pasted_content  id="1a7d" >'),
        ),
      ).toBe("the brief");
    });

    test("an UNBALANCED envelope is left alone, and so stays dropped", () => {
      expect(firstUserTextFromEntry(user('<pasted_content id="1a7d">\nno close tag'))).toBeNull();
      // A close tag for a DIFFERENT paste does not close this one.
      expect(
        firstUserTextFromEntry(
          user('<pasted_content id="1a7d">\nbody\n</pasted_content id="9999">'),
        ),
      ).toBeNull();
    });

    test("the prompt path unwraps the same envelope", () => {
      expect(userPromptFromEntry(user("\n\n" + pasted("1a7d", "line one\nline two")))).toEqual({
        kind: "prompt",
        text: "line one\nline two",
      });
    });

    test("a command envelope INSIDE a paste is still a command", () => {
      // `/foo` pasted from a handoff reads as the command it is.
      expect(
        userPromptFromEntry(
          user(pasted("1a7d", "<command-name>/commit</command-name><command-args>x</command-args>")),
        ),
      ).toEqual({ kind: "command", text: "/commit x" });
    });
  });
});

describe("peer messages (another Claude session's prompts)", () => {
  const wrap = (tag: string, attrs: string, body: string) =>
    `Another Claude session sent a message:\n<${tag} ${attrs}>\n${body}\n</${tag}>\n\nThis came from another Claude session.`;
  const cross = (body: string) =>
    wrap("cross-session-message", 'from="uds:/tmp/x.sock" from-name="tag-name" from-mode="prompting"', body);
  const peer = (content: unknown, origin: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    type: "user",
    isMeta: true,
    message: { role: "user", content },
    origin: { kind: "peer", ...origin },
    ...extra,
  });

  test("a cross-session message is a prompt of kind peer, text from origin.body", () => {
    const e = peer(cross("tag body"), { name: "muninn-a6", body: "Launch from muninn-a6:\nrun it" });
    expect(userPromptFromEntry(e)).toEqual({
      kind: "peer",
      text: "Launch from muninn-a6:\nrun it",
      from: "muninn-a6",
    });
    expect(firstUserTextFromEntry(e)).toBe("Launch from muninn-a6: run it");
  });

  test("with no usable origin.body or name, the tag's inner text and from-name stand in", () => {
    for (const origin of [{}, { body: "   ", name: " " }]) {
      expect(userPromptFromEntry(peer(cross("line one\nline two"), origin))).toEqual({
        kind: "peer",
        text: "line one\nline two",
        from: "tag-name",
      });
    }
  });

  test("a peer body that starts with `<` is still the prompt and the title", () => {
    const e = peer(cross("<b>x</b>"), { body: "<!-- note --> do it" });
    expect(userPromptFromEntry(e)?.text).toBe("<!-- note --> do it");
    expect(firstUserTextFromEntry(e)).toBe("<!-- note --> do it");
  });

  test("a subagent hand-back stays excluded, even one quoting a peer tag", () => {
    const plain = peer(wrap("agent-message", 'from="a1"', "[Subagent hand-back] done"), {
      body: "[Subagent hand-back] done",
    });
    const quoting = peer(
      wrap("agent-message", 'from="a1"', "the report quotes <cross-session-message from-name=\"x\">"),
      { body: "report" },
    );
    for (const e of [plain, quoting]) {
      expect(userPromptFromEntry(e)).toBeNull();
      expect(firstUserTextFromEntry(e)).toBeNull();
    }
  });

  test("the older untagged peer format stays excluded", () => {
    const e = peer("Another Claude session sent a message:\nReply with exactly: OK", {});
    expect(userPromptFromEntry(e)).toBeNull();
    expect(firstUserTextFromEntry(e)).toBeNull();
  });

  test("a non-peer isMeta line stays excluded, tag or not", () => {
    for (const origin of [{ kind: "system" }, undefined]) {
      const e = { type: "user", isMeta: true, message: { role: "user", content: cross("x") }, origin };
      expect(userPromptFromEntry(e)).toBeNull();
      expect(firstUserTextFromEntry(e)).toBeNull();
    }
  });

  test("a sidechain peer line stays excluded", () => {
    const e = peer(cross("x"), { body: "x" }, { isSidechain: true });
    expect(userPromptFromEntry(e)).toBeNull();
    expect(firstUserTextFromEntry(e)).toBeNull();
  });

  test("an argless slash command in a peer body is no title, but is a prompt", () => {
    const bare = peer(cross("/clear"), { body: "  /clear\n" });
    expect(firstUserTextFromEntry(bare)).toBeNull();
    expect(userPromptFromEntry(bare)?.kind).toBe("peer");
    const withArgs = peer(cross("x"), { body: "/fable-orchestrate --overnight\nplans/x.mdx" });
    expect(firstUserTextFromEntry(withArgs)).toBe("/fable-orchestrate --overnight plans/x.mdx");
  });

  test("a peer prompt lands in message_text as a user row", () => {
    const e = { ...peer(cross("x"), { body: "searchable body" }), uuid: "u1", sessionId: "s" };
    expect(messageTextsFromEntry(e, ctx).map((r) => [r.kind, r.text])).toEqual([
      ["user", "searchable body"],
    ]);
  });

  test("customTitleFromEntry reads the /rename line, a blank name as a clear", () => {
    expect(
      customTitleFromEntry({ type: "custom-title", customTitle: " build-x ", sessionId: "s1" }),
    ).toEqual({ sessionId: "s1", customTitle: "build-x" });
    expect(
      customTitleFromEntry({ type: "custom-title", customTitle: "  ", sessionId: "s1" }),
    ).toEqual({ sessionId: "s1", customTitle: "" });
    expect(customTitleFromEntry({ type: "agent-name", agentName: "x", sessionId: "s1" })).toBeNull();
    expect(customTitleFromEntry({ type: "custom-title", customTitle: "x" })).toBeNull();
  });
});

describe("userPromptFromEntry", () => {
  const user = (content: unknown, extra: Record<string, unknown> = {}) => ({
    type: "user",
    message: { role: "user", content },
    ...extra,
  });

  test("prose keeps newlines and internal spacing, ends trimmed", () => {
    expect(userPromptFromEntry(user("\n  line one\n\n  line two  \n"))).toEqual({
      kind: "prompt",
      text: "line one\n\n  line two",
    });
  });

  test("prose is never length-capped by the parser", () => {
    const long = "x".repeat(5_000);
    expect(userPromptFromEntry(user(long))?.text.length).toBe(5_000);
  });

  test("block content: EVERY text block is kept, joined by newline", () => {
    // The title path keeps only the first block (differential-tested); the
    // prompt path must not silently lose the rest of a multi-part turn.
    expect(
      userPromptFromEntry(
        user([
          { type: "text", text: "Refactor the parser" },
          { type: "text", text: "and add a test" },
        ]),
      ),
    ).toEqual({ kind: "prompt", text: "Refactor the parser\nand add a test" });
  });

  test("prose that merely QUOTES command tags stays prose", () => {
    // Real regression: a 7.2k-char prompt discussing the tags came back as a
    // fabricated `/review 811`, and one quoting only <command-message> vanished.
    const prose =
      "The command branch triggers on <command-name> anywhere, so a prompt " +
      "quoting <command-args>811</command-args> is rewritten. See <command-name>/review</command-name>.";
    expect(userPromptFromEntry(user(prose))).toEqual({ kind: "prompt", text: prose });
    const noName = "Discussing <command-message>foo</command-message> in prose.";
    expect(userPromptFromEntry(user(noName))).toEqual({ kind: "prompt", text: noName });
  });

  test("pasted markup prompts survive: <! is the exception, not just <!--", () => {
    const doctype = '<!DOCTYPE html>\n<html><body>look at this</body></html>';
    expect(userPromptFromEntry(user(doctype))).toEqual({
      kind: "prompt",
      text: doctype,
    });
  });

  test("<bash-input> turns are typed !-mode commands", () => {
    expect(userPromptFromEntry(user("<bash-input>git status</bash-input>"))).toEqual({
      kind: "command",
      text: "! git status",
    });
    // Empty envelope is noise, not a turn.
    expect(userPromptFromEntry(user("<bash-input></bash-input>"))).toBeNull();
  });

  test("other injected tags stay dropped", () => {
    for (const t of [
      "<task-notification>done</task-notification>",
      "<local-command-stdout>ok</local-command-stdout>",
      "<conversation_history>…</conversation_history>",
      "<some-future-tag>x</some-future-tag>",
    ]) {
      expect(userPromptFromEntry(user(t))).toBeNull();
    }
  });

  test("slash command renders as the user typed it, in either tag order", () => {
    const expected = { kind: "command", text: "/commit and push" } as const;
    expect(
      userPromptFromEntry(
        user(
          "<command-message>commit is running…</command-message>\n" +
            "<command-name>/commit</command-name>\n" +
            "<command-args>and push</command-args>",
        ),
      ),
    ).toEqual(expected);
    // Tag order varies across CLI versions; args before name must work too.
    expect(
      userPromptFromEntry(
        user(
          "<command-args>and push</command-args>\n" +
            "<command-name>/commit</command-name>",
        ),
      ),
    ).toEqual(expected);
  });

  test("slash command with empty args is just the command", () => {
    expect(
      userPromptFromEntry(
        user("<command-name>/model</command-name>\n<command-args></command-args>"),
      ),
    ).toEqual({ kind: "command", text: "/model" });
    expect(
      userPromptFromEntry(user("<command-name>model</command-name>")),
    ).toEqual({ kind: "command", text: "/model" });
  });

  test("multi-line command args are preserved", () => {
    expect(
      userPromptFromEntry(
        user("<command-name>/pr</command-name><command-args>a\nb</command-args>"),
      ),
    ).toEqual({ kind: "command", text: "/pr a\nb" });
  });

  test("a command envelope with no name is dropped", () => {
    expect(userPromptFromEntry(user("<command-args>x</command-args>"))).toBeNull();
  });

  test("an HTML-comment-leading prompt is a real prompt", () => {
    expect(
      userPromptFromEntry(user("<!-- research:jira -->\nWhat blocks release?")),
    ).toEqual({
      kind: "prompt",
      text: "<!-- research:jira -->\nWhat blocks release?",
    });
  });

  test("other XML-ish injected noise is dropped without enumerating tags", () => {
    for (const noise of [
      "<local-command-stdout>Set model</local-command-stdout>",
      "<conversation_history>…</conversation_history>",
      "<task-notification>agent done</task-notification>",
      "<some-future-tag>whatever</some-future-tag>",
    ]) {
      expect(userPromptFromEntry(user(noise))).toBeNull();
    }
  });

  test("interrupts, tool results, sidechain/meta and empties are dropped", () => {
    expect(userPromptFromEntry(user("[Request interrupted by user]"))).toBeNull();
    expect(
      userPromptFromEntry(user("[Request interrupted by user for tool use]")),
    ).toBeNull();
    expect(
      userPromptFromEntry(
        user([{ type: "tool_result", tool_use_id: "t", content: "ok" }]),
      ),
    ).toBeNull();
    expect(userPromptFromEntry(user("hi", { isSidechain: true }))).toBeNull();
    expect(userPromptFromEntry(user("hi", { isMeta: true }))).toBeNull();
    expect(userPromptFromEntry(user("   "))).toBeNull();
    expect(userPromptFromEntry(user([]))).toBeNull();
    expect(
      userPromptFromEntry({
        type: "assistant",
        message: { role: "assistant", content: "x" },
      }),
    ).toBeNull();
  });

  test("a compaction boundary is not a prompt anybody typed", () => {
    // The CLI writes it as an ordinary prose user turn, so only the flag tells
    // it apart. Left in, it listed as a prompt AND stranded the interrupted
    // turn's closing prose on that phantom row.
    const summary =
      "This session is being continued from a previous conversation that ran out of context.";
    expect(
      userPromptFromEntry(user(summary, { isCompactSummary: true })),
    ).toBeNull();
    // The flag is what does it — the same text without one is a real prompt.
    expect(userPromptFromEntry(user(summary))).toEqual({
      kind: "prompt",
      text: summary,
    });
  });

  test("the title path stays conservative about the same entries", () => {
    // `<!--` is a prompt but never a title. A command with ARGS is now both,
    // and by the same rendering — a session launched as one slash command used
    // to have no title at all and was listed by its session id. An argless one
    // is a prompt only.
    expect(firstUserTextFromEntry(user("<!-- research:jira --> hi"))).toBeNull();
    expect(
      firstUserTextFromEntry(user("<command-name>/commit</command-name>")),
    ).toBeNull();
    expect(
      firstUserTextFromEntry(
        user("<command-name>/commit</command-name><command-args>and push</command-args>"),
      ),
    ).toBe("/commit and push");
    // A compaction boundary is dropped from the PROMPT path only: the title
    // path is differential-tested against the scanner's historical output, and
    // a resumed session whose first user line is the summary has it stored as
    // its title. Changing that would rewrite existing titles.
    expect(
      firstUserTextFromEntry(user("Continued from a previous conversation.", { isCompactSummary: true })),
    ).toBe("Continued from a previous conversation.");
  });
});

describe("assistantTextFromEntry", () => {
  const asst = (content: unknown, extra: Record<string, unknown> = {}) => ({
    type: "assistant",
    ...extra,
    message: { role: "assistant", content },
  });

  test("joins the prose blocks of an assistant entry", () => {
    expect(
      assistantTextFromEntry(asst([{ type: "text", text: "  Done.  " }])),
    ).toBe("Done.");
    expect(
      assistantTextFromEntry(
        asst([
          { type: "text", text: "First." },
          { type: "tool_use", id: "t", name: "Read", input: {} },
          { type: "text", text: "Second." },
        ]),
      ),
    ).toBe("First.\nSecond.");
  });

  test("entries with no prose of their own yield null", () => {
    expect(
      assistantTextFromEntry(asst([{ type: "tool_use", id: "t", name: "Read", input: {} }])),
    ).toBeNull();
    expect(assistantTextFromEntry(asst([{ type: "text", text: "   " }]))).toBeNull();
    expect(assistantTextFromEntry(asst([]))).toBeNull();
    // A string content shape never appears on assistant entries in the wild;
    // treated as "no blocks" rather than guessed at.
    expect(assistantTextFromEntry(asst("plain"))).toBeNull();
  });

  test("CLI-synthesised API error text is not the model's prose", () => {
    // Written as an assistant entry, and LAST in an aborted turn, so without
    // the flag check "last one wins" would show the harness's failure notice
    // under the reply label.
    expect(
      assistantTextFromEntry(
        asst([{ type: "text", text: "API Error: 529 Overloaded." }], {
          isApiErrorMessage: true,
          error: "server_error",
          apiErrorStatus: 529,
        }),
      ),
    ).toBeNull();
  });

  test("sidechain, meta and non-assistant entries are not the main loop's prose", () => {
    expect(
      assistantTextFromEntry(asst([{ type: "text", text: "report" }], { isSidechain: true })),
    ).toBeNull();
    expect(
      assistantTextFromEntry(asst([{ type: "text", text: "report" }], { isMeta: true })),
    ).toBeNull();
    expect(
      assistantTextFromEntry({ type: "user", message: { role: "user", content: "hi" } }),
    ).toBeNull();
    expect(assistantTextFromEntry(null)).toBeNull();
  });
});

describe("toolPathsFromEntry", () => {
  const asst = (content: unknown, extra: Record<string, unknown> = {}) => ({
    type: "assistant",
    ...extra,
    message: { role: "assistant", content },
  });
  const use = (name: string, input: unknown) => ({
    type: "tool_use",
    id: `t_${name}`,
    name,
    input,
  });

  test("reads file_path from Read/Edit/Write and command from Bash", () => {
    expect(
      toolPathsFromEntry(asst([use("Read", { file_path: "/a/b.ts", offset: 1 })])),
    ).toBe("a b ts");
    expect(
      toolPathsFromEntry(
        asst([use("Edit", { file_path: "/a/b.ts", old_string: "x", new_string: "y" })]),
      ),
    ).toBe("a b ts");
    expect(
      toolPathsFromEntry(asst([use("Write", { file_path: "/a/b.ts", content: "…" })])),
    ).toBe("a b ts");
    expect(toolPathsFromEntry(asst([use("Bash", { command: "git log -n 3" })]))).toBe(
      "git log n 3",
    );
  });

  test("several blocks on one entry join into one line, in order", () => {
    expect(
      toolPathsFromEntry(
        asst([
          { type: "text", text: "prose is not a path" },
          use("Read", { file_path: "/src/store.ts" }),
          use("Bash", { command: "bun test" }),
        ]),
      ),
    ).toBe("src store ts bun test");
  });

  test("separators are pre-split and runs of whitespace collapsed", () => {
    // A snippet concern, not a matching one: unicode61 splits on these anyway.
    expect(
      toolPathsFromEntry(
        asst([use("Read", { file_path: "/Users/rune/my-repo/some_file.test.ts" })]),
      ),
    ).toBe("Users rune my repo some file test ts");
    expect(
      toolPathsFromEntry(asst([use("Bash", { command: "ls   -la  ./dir" })])),
    ).toBe("ls la dir");
  });

  test("tools this extractor does not read contribute nothing", () => {
    // Named exhaustively in the doc comment; Grep's `pattern` is the model's
    // guess rather than a path the session touched, and an Agent launch is
    // already covered by agent_links.
    expect(
      toolPathsFromEntry(
        asst([
          use("Grep", { pattern: "TODO", path: "/src" }),
          use("Glob", { pattern: "**/*.ts" }),
          use("Agent", { subagent_type: "Explore", prompt: "look" }),
          use("mcp__github__search_issues", { q: "x" }),
        ]),
      ),
    ).toBeNull();
  });

  test("entries with no usable tool input yield null", () => {
    expect(toolPathsFromEntry(asst([{ type: "text", text: "just prose" }]))).toBeNull();
    expect(toolPathsFromEntry(asst([use("Read", { file_path: "   " })]))).toBeNull();
    expect(toolPathsFromEntry(asst([use("Bash", { timeout: 5 })]))).toBeNull();
    expect(toolPathsFromEntry(asst("plain"))).toBeNull();
    expect(toolPathsFromEntry(null)).toBeNull();
  });

  test("sidechain and meta entries yield nothing", () => {
    // A subagent's Read calls are as unwanted in the search corpus as its prose.
    // The prose extractors inherit this from their shared predicate; this one
    // has to state it.
    const blocks = [use("Read", { file_path: "/a/b.ts" })];
    expect(toolPathsFromEntry(asst(blocks, { isSidechain: true }))).toBeNull();
    expect(toolPathsFromEntry(asst(blocks, { isMeta: true }))).toBeNull();
  });

  test("a user tool_result line is not a tool_use line", () => {
    // Tool RESULTS stay out of the corpus entirely — that is file content.
    expect(
      toolPathsFromEntry({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t_Read", content: "file body" }],
        },
      }),
    ).toBeNull();
  });

  test("only the MODEL's own blocks count — the same entry gate as the prose", () => {
    // Nothing in today's corpus carries tool_use outside assistant/assistant
    // (measured: all 322,907 such entries), so this gate is about what CANNOT
    // arrive later: a harness-authored line that embeds tool_use blocks would
    // otherwise put paths in the corpus, which neither prose extractor allows.
    const blocks = [use("Read", { file_path: "/a/b.ts" })];
    expect(toolPathsFromEntry({ type: "system", message: { role: "assistant", content: blocks } }))
      .toBeNull();
    expect(toolPathsFromEntry({ type: "assistant", message: { role: "user", content: blocks } }))
      .toBeNull();
    expect(toolPathsFromEntry({ type: "assistant", message: { content: blocks } })).toBeNull();
  });
});

describe("truncateMessageText", () => {
  test("leaves anything within the cap untouched", () => {
    expect(truncateMessageText("short")).toBe("short");
    const exact = "a".repeat(MESSAGE_TEXT_MAX_BYTES);
    expect(truncateMessageText(exact)).toBe(exact);
  });

  test("cuts to the cap in BYTES, not characters", () => {
    // The budget being defended is index size, and one emoji is four bytes of
    // it: a char-counting cap would store 4x what it promised.
    const emoji = "🙂".repeat(MESSAGE_TEXT_MAX_BYTES); // 4 bytes each
    const cut = truncateMessageText(emoji);
    expect(Buffer.from(cut, "utf8").length).toBe(MESSAGE_TEXT_MAX_BYTES);
    // Counted in CODEPOINTS: `.length` is UTF-16 units, and each of these is
    // two of those on top of being four bytes.
    expect([...cut].length).toBe(MESSAGE_TEXT_MAX_BYTES / 4);
  });

  test("never cuts mid-codepoint", () => {
    // 8191 bytes of ASCII then a 3-byte character straddling the boundary: a
    // naive byte slice would store a U+FFFD that no query can match.
    const s = "a".repeat(MESSAGE_TEXT_MAX_BYTES - 1) + "€" + "tail";
    const cut = truncateMessageText(s);
    expect(cut).toBe("a".repeat(MESSAGE_TEXT_MAX_BYTES - 1));
    expect(cut).not.toContain("�");
  });
});

describe("isSubagentTranscript", () => {
  test("basename agent-*.jsonl, wherever it sits", () => {
    // 696 files in the rsync'd macpro tree use this FLAT layout with no
    // `subagents/` component at all, so the path rule alone misses every one.
    expect(isSubagentTranscript("/p/-proj/agent-a0123456789abcdef.jsonl")).toBe(true);
    expect(isSubagentTranscript("/p/-proj/s/subagents/agent-a01.jsonl")).toBe(true);
  });

  test("any /subagents/ path component, whatever the basename", () => {
    // 42 files under a `subagents/` dir are not named `agent-*`.
    expect(isSubagentTranscript("/p/-proj/s/subagents/chain-1.jsonl")).toBe(true);
    expect(isSubagentTranscript("/p/subagents/x/y/deep.jsonl")).toBe(true);
  });

  test("main transcripts are not excluded", () => {
    expect(isSubagentTranscript("/p/-proj/9f0c-4b1a.jsonl")).toBe(false);
    // A project dir merely NAMED after an agent, and a session file whose id
    // starts with the letters: neither is a subagent transcript.
    expect(isSubagentTranscript("/p/-Users-rune-agent-tools/9f0c.jsonl")).toBe(false);
    expect(isSubagentTranscript("/p/-proj/agentic.jsonl")).toBe(false);
  });
});

describe("messageTextsFromEntry", () => {
  const tctx = { ...ctx, host: "mini" };
  const entry = (o: Record<string, unknown>) => ({
    uuid: "u1",
    sessionId: "s1",
    timestamp: "2026-08-01T10:00:00.000Z",
    cwd: "/Users/rune/source/private/torrent-manager",
    ...o,
  });

  test("a typed user turn yields one user row, stamped with its location", () => {
    expect(
      messageTextsFromEntry(
        entry({ type: "user", message: { role: "user", content: "fix the scanner" } }),
        tctx,
      ),
    ).toEqual([
      {
        sessionId: "s1",
        uuid: "u1",
        kind: "user",
        project: "/Users/rune/source/private/torrent-manager",
        host: "mini",
        timestamp: "2026-08-01T10:00:00.000Z",
        text: "fix the scanner",
      },
    ]);
  });

  test("one assistant entry can yield BOTH prose and paths", () => {
    // Which is why the row key is (uuid, kind) and not uuid.
    const out = messageTextsFromEntry(
      entry({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "On it." },
            { type: "tool_use", id: "t", name: "Read", input: { file_path: "/a/b.ts" } },
          ],
        },
      }),
      tctx,
    );
    expect(out.map((r) => [r.kind, r.text])).toEqual([
      ["assistant", "On it."],
      ["paths", "a b ts"],
    ]);
  });

  test("text is stored already truncated", () => {
    const long = "x".repeat(MESSAGE_TEXT_MAX_BYTES * 2);
    const [row] = messageTextsFromEntry(
      entry({ type: "user", message: { role: "user", content: long } }),
      tctx,
    );
    expect(row!.text.length).toBe(MESSAGE_TEXT_MAX_BYTES);
  });

  test("an entry with no uuid yields nothing", () => {
    // The CLI's `mode` / `permission-mode` / snapshot bookkeeping lines. The row
    // identity is (uuid, kind); a row that cannot be identified cannot be
    // de-duplicated on a re-read.
    expect(
      messageTextsFromEntry(
        { type: "user", sessionId: "s1", message: { role: "user", content: "hi" } },
        tctx,
      ),
    ).toEqual([]);
  });

  test("project falls back to the directory name when the entry has no cwd", () => {
    const [row] = messageTextsFromEntry(
      entry({ cwd: undefined, type: "user", message: { role: "user", content: "hi" } }),
      tctx,
    );
    expect(row!.project).toBe("-fallback-dir");
  });

  test("machine-injected and sidechain turns are not searchable", () => {
    const content = "This session is being continued from a previous conversation";
    expect(
      messageTextsFromEntry(
        entry({ type: "user", isMeta: true, message: { role: "user", content } }),
        tctx,
      ),
    ).toEqual([]);
    expect(
      messageTextsFromEntry(
        entry({ type: "user", isSidechain: true, message: { role: "user", content } }),
        tctx,
      ),
    ).toEqual([]);
    // A compaction boundary is prose nobody typed.
    expect(
      messageTextsFromEntry(
        entry({ type: "user", isCompactSummary: true, message: { role: "user", content } }),
        tctx,
      ),
    ).toEqual([]);
  });

  test("harness-authored assistant text is out, which NARROWS the corpus", () => {
    // Documented in the extractor: "assistant text" means what the MODEL said,
    // never what the harness said on its behalf, so an API error notice is not
    // findable by searching for it.
    expect(
      messageTextsFromEntry(
        entry({
          type: "assistant",
          isApiErrorMessage: true,
          message: {
            role: "assistant",
            content: [{ type: "text", text: "API Error: 529 Overloaded." }],
          },
        }),
        tctx,
      ),
    ).toEqual([]);
  });
});
