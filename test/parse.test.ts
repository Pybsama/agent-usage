import { expect, test, describe } from "bun:test";
import { parseLine } from "../src/parse";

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
