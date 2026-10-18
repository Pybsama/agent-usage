// The main-loop feed's kept-bytes budget, and the `api-request*` prefilter every
// transcript reader applies. Claude Code 2.1.300+ writes `api-request`,
// `api-request-blob` and `api-request-shape` lines that carry most of a new
// transcript's bytes and nothing a reader uses.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { closeSync, ftruncateSync, mkdtempSync, openSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_EFFORT_BUDGET,
  AGENT_EFFORT_RAW_CEILING,
  API_REQUEST_LINE_PREFIX,
  collectSessionEfforts,
  effortReadComplete,
  MAIN_LOOP_RAW_FACTOR,
  MAIN_LOOP_RAW_CEILING,
  collectAgentDetail,
  collectAgentSteps,
  collectMainLoopFeed,
  collectSessionPrompts,
  headScan,
  isApiRequestLine,
  tailScan,
} from "../src/transcripts";

const jl = (o: Record<string, unknown>) => JSON.stringify(o) + "\n";
const asst = (sid: string, uuid: string, ts: string, text: string, over: Record<string, unknown> = {}) =>
  jl({
    type: "assistant",
    sessionId: sid,
    uuid,
    timestamp: ts,
    message: { role: "assistant", id: `msg_${uuid}`, content: [{ type: "text", text }] },
    ...over,
  });
const usr = (sid: string, uuid: string, ts: string, content: string, over: Record<string, unknown> = {}) =>
  jl({ type: "user", sessionId: sid, uuid, timestamp: ts, message: { role: "user", content }, ...over });
/** An `api-request-blob` line of about `chars` characters. */
const apiLine = (sid: string, chars: number, type = "api-request-blob") =>
  jl({ type, sessionId: sid, hash: "h", message: { role: "user", content: "x".repeat(chars) } });
/**
 * An api-request line that would read as an assistant STEP if it were parsed:
 * JSON keeps the LAST duplicate key, so `type` parses as "assistant". Only a
 * prefilter on the raw text keeps it out.
 */
const asDecoy = (line: string) => API_REQUEST_LINE_PREFIX + '",' + line.slice(1); // {"type":"api-request","type":"assistant",…
const decoy = (sid: string, uuid: string, ts: string, text: string) => asDecoy(asst(sid, uuid, ts, text));
const bytes = (s: string) => Buffer.byteLength(s, "utf8");

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-keptbytes-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("constants", () => {
  test("isApiRequestLine matches the three new types and nothing else", () => {
    for (const t of ["api-request", "api-request-blob", "api-request-shape"])
      expect(isApiRequestLine(apiLine("s", 1, t))).toBe(true);
    expect(isApiRequestLine(asst("s", "u", "2026-10-17T10:00:00.000Z", '{"type":"api-request'))).toBe(false);
    expect(isApiRequestLine(' {"type":"api-request"}')).toBe(false);
  });

  test("the decoy really parses as an assistant line", () => {
    const line = decoy("s", "u", "2026-10-17T10:00:00.000Z", "leaked");
    expect(line.startsWith(API_REQUEST_LINE_PREFIX)).toBe(true);
    const o = JSON.parse(line);
    expect(o.type).toBe("assistant");
    expect(o.sessionId).toBe("s");
    expect(o.message.content[0].text).toBe("leaked");
  });
});

describe("main-loop feed: kept bytes", () => {
  test("api-request lines do not count: a file over the budget on disk still reads", async () => {
    const one = asst("kb1", "a1", "2026-10-17T10:00:00.000Z", "kept one");
    const two = asst("kb1", "a2", "2026-10-17T10:00:02.000Z", "kept two");
    const f = join(dir, "kb1.jsonl");
    writeFileSync(f, one + apiLine("kb1", 300) + apiLine("kb1", 300, "api-request") + two);
    const budget = bytes(one + two);
    expect(statSync(f).size).toBeGreaterThan(budget);
    expect(statSync(f).size).toBeLessThan(budget * MAIN_LOOP_RAW_FACTOR);

    const read = await collectMainLoopFeed([f], "kb1", { byteBudget: budget });
    expect(read.available).toBe(true);
    expect(read.reason).toBeUndefined();
    expect(read.truncation).toEqual({ byBytes: false });
    expect(read.filesRead).toBe(1);
    expect(read.steps.map((s) => s.text)).toEqual(["kept one", "kept two"]);
  });

  test("the budget running out MID-FILE keeps the prefix and flags byBytes", async () => {
    const lines = [1, 2, 3].map((i) => asst("kb2", `a${i}`, `2026-10-17T10:00:0${i}.000Z`, `step ${i}`));
    const f = join(dir, "kb2.jsonl");
    writeFileSync(f, lines[0]! + apiLine("kb2", 500) + lines[1]! + lines[2]!);
    // Exactly the first two kept lines: the third does not fit.
    const read = await collectMainLoopFeed([f], "kb2", { byteBudget: bytes(lines[0]! + lines[1]!) });
    expect(read.available).toBe(true);
    expect(read.reason).toBeUndefined();
    expect(read.truncation).toEqual({ byBytes: true });
    expect(read.filesRead).toBe(1);
    expect(read.steps.map((s) => s.text)).toEqual(["step 1", "step 2"]);
    expect(read.result).toBe("step 2");

    // A cut stops the whole read: a later file is not read either, even when
    // its line would fit in what is left.
    const h = join(dir, "kb2-long.jsonl");
    writeFileSync(h, lines[0]! + asst("kb2", "a9", "2026-10-17T10:00:09.000Z", "z".repeat(400)));
    const later = asst("kb2", "b1", "2026-10-17T11:00:00.000Z", "later file");
    const g = join(dir, "kb2-later.jsonl");
    writeFileSync(g, later);
    const both = await collectMainLoopFeed([h, g], "kb2", { byteBudget: bytes(lines[0]! + later) });
    expect(both.truncation).toEqual({ byBytes: true });
    expect(both.filesRead).toBe(1);
    expect(both.steps.map((s) => s.text)).toEqual(["step 1"]);
  });

  test("past the raw ceiling: file-too-large before a line is read", async () => {
    const one = asst("kb3", "a1", "2026-10-17T10:00:00.000Z", "kept one");
    const f = join(dir, "kb3.jsonl");
    writeFileSync(f, one + apiLine("kb3", 4000));
    const budget = bytes(one) + 10;
    // Kept bytes fit; raw bytes are over four budgets.
    expect(statSync(f).size).toBeGreaterThan(budget * MAIN_LOOP_RAW_FACTOR);
    const read = await collectMainLoopFeed([f], "kb3", { byteBudget: budget });
    expect(read.available).toBe(false);
    expect(read.reason).toBe("file-too-large");
    expect(read.truncation).toEqual({ byBytes: true });
    expect(read.filesRead).toBe(0);
    expect(read.steps).toEqual([]);

    // Just under the ceiling, the same file reads.
    const ok = await collectMainLoopFeed([f], "kb3", {
      byteBudget: Math.ceil(statSync(f).size / MAIN_LOOP_RAW_FACTOR),
    });
    expect(ok.available).toBe(true);
    expect(ok.steps.map((s) => s.text)).toEqual(["kept one"]);
  });

  test("with no budget override the raw ceiling is MAIN_LOOP_RAW_CEILING", async () => {
    // Sparse files: the ceiling refuses before a byte is read, so nothing streams.
    const over = join(dir, "kb6-over.jsonl");
    const at = join(dir, "kb6-at.jsonl");
    const sparse = (path: string, size: number) => {
      const fd = openSync(path, "w");
      ftruncateSync(fd, size);
      closeSync(fd);
    };
    sparse(over, MAIN_LOOP_RAW_CEILING + 1);
    const read = await collectMainLoopFeed([over], "kb6");
    expect(read.reason).toBe("file-too-large");
    expect(read.filesRead).toBe(0);
    // The same refusal from the budget side: one ceiling, applied to the list.
    const one = asst("kb6", "a1", "2026-10-17T10:00:00.000Z", "kept one");
    writeFileSync(at, one);
    const both = await collectMainLoopFeed([at, over], "kb6");
    expect(both.available).toBe(true);
    expect(both.truncation).toEqual({ byBytes: true });
    expect(both.steps.map((s) => s.text)).toEqual(["kept one"]);
    rmSync(over);
  });

  test("a first kept line over the whole budget: file-too-large, not an empty success", async () => {
    const f = join(dir, "kb5.jsonl");
    const big = asst("kb5", "a1", "2026-10-17T10:00:00.000Z", "y".repeat(400));
    writeFileSync(f, big);
    const budget = bytes(big) - 1;
    // Under the raw ceiling, so the file IS opened — and yields not one line.
    expect(statSync(f).size).toBeLessThan(budget * MAIN_LOOP_RAW_FACTOR);
    const read = await collectMainLoopFeed([f], "kb5", { byteBudget: budget });
    expect(read.available).toBe(false);
    expect(read.reason).toBe("file-too-large");
    expect(read.filesRead).toBe(0);
  });

  test("the prefilter: an api-request line shaped like a step is never parsed", async () => {
    const f = join(dir, "kb4.jsonl");
    writeFileSync(
      f,
      asst("kb4", "a1", "2026-10-17T10:00:00.000Z", "real step") +
        decoy("kb4", "d1", "2026-10-17T10:00:01.000Z", "leaked step"),
    );
    const read = await collectMainLoopFeed([f], "kb4");
    expect(read.steps.map((s) => s.text)).toEqual(["real step"]);
    expect(read.result).toBe("real step");
  });
});

describe("the prefilter in the other readers", () => {
  test("session prompts never see an api-request line", async () => {
    const f = join(dir, "kp1.jsonl");
    writeFileSync(
      f,
      usr("kp1", "u1", "2026-10-17T10:00:00.000Z", "real prompt") +
        asDecoy(usr("kp1", "u2", "2026-10-17T10:00:01.000Z", "leaked prompt")),
    );
    const read = await collectSessionPrompts([f], "kp1");
    expect(read.prompts.map((p) => p.text)).toEqual(["real prompt"]);
  });

  test("an agent's own file drops the decoy", async () => {
    const f = join(dir, "agent-kag1.jsonl");
    writeFileSync(
      f,
      usr("kag", "u1", "2026-10-17T10:00:00.000Z", "do it") +
        asst("kag", "a1", "2026-10-17T10:00:01.000Z", "real report") +
        decoy("kag", "d1", "2026-10-17T10:00:02.000Z", "leaked report"),
    );
    const d = await collectAgentDetail(f, "kag", "kag1");
    expect(d.result).toBe("real report");
    const s = await collectAgentSteps(f, "kag", "kag1");
    expect(s.steps.map((x) => x.text)).toEqual(["real report"]);
  });

  test("headScan and tailScan never offer an api-request line", async () => {
    const f = join(dir, "kh1.jsonl");
    writeFileSync(f, apiLine("kh1", 10) + asst("kh1", "a1", "2026-10-17T10:00:00.000Z", "x") + apiLine("kh1", 10));
    const head: string[] = [];
    await headScan(f, (l) => (head.push(l), false));
    const tail: string[] = [];
    await tailScan(f, 1 << 20, (l) => (tail.push(l), false));
    expect(head.length).toBe(1);
    expect(tail.length).toBe(1);
    expect(head.some(isApiRequestLine) || tail.some(isApiRequestLine)).toBe(false);
  });
});

describe("main-transcript fallback (readTranscriptLines): raw ceiling = its budget", () => {
  // An agent with no file of its own, read out of the parent's main transcript.
  const agentLines = (sid: string) =>
    usr(sid, "u1", "2026-10-17T10:00:00.000Z", "agent task", { agentId: "fa1" }) +
    asst(sid, "a1", "2026-10-17T10:00:01.000Z", "agent report", { agentId: "fa1" });

  test("one raw byte over the budget is refused up front, though the kept bytes fit", async () => {
    // The fallback sits on a click route: its IO bound stays main's old refusal
    // point (the budget, raw), not a multiple of it.
    const kept = agentLines("kf1");
    const f = join(dir, "kf1.jsonl");
    writeFileSync(f, kept + apiLine("kf1", 300));
    const size = statSync(f).size;
    expect(bytes(kept)).toBeLessThan(size - 1);
    const d = await collectAgentDetail(f, "kf1", "fa1", { byteBudget: size - 1 });
    expect(d.available).toBe(false);
    expect(d.reason).toBe("file-too-large");
    const s = await collectAgentSteps(f, "kf1", "fa1", { byteBudget: size - 1 });
    expect(s.available).toBe(false);
    expect(s.reason).toBe("file-too-large");
    // At exactly the budget it reads, api-request line dropped.
    const ok = await collectAgentDetail(f, "kf1", "fa1", { byteBudget: size });
    expect(ok.available).toBe(true);
    expect(ok.prompt).toBe("agent task");
    expect(ok.result).toBe("agent report");
    const okSteps = await collectAgentSteps(f, "kf1", "fa1", { byteBudget: size });
    expect(okSteps.steps.map((x) => x.text)).toEqual(["agent report"]);
  });

  test("raw past the budget: file-too-large, with nothing folded", async () => {
    const kept = agentLines("kf2");
    const f = join(dir, "kf2.jsonl");
    writeFileSync(f, kept + asst("kf2", "p1", "2026-10-17T10:00:02.000Z", "parent prose"));
    const budget = bytes(kept); // the parent's line does not fit
    const d = await collectAgentDetail(f, "kf2", "fa1", { byteBudget: budget });
    expect(d.available).toBe(false);
    expect(d.reason).toBe("file-too-large");
    expect(d.prompt).toBeNull();
    expect(Object.keys(d.toolCounts)).toEqual([]);
    const s = await collectAgentSteps(f, "kf2", "fa1", { byteBudget: budget });
    expect(s.available).toBe(false);
    expect(s.reason).toBe("file-too-large");
    expect(s.steps).toEqual([]);
  });
});

describe("fix round 1: a cut before the first step, the refusal envelope, unterminated last lines", () => {
  test("a kept-bytes cut before the first main-loop step is file-too-large, not 'nothing recorded'", async () => {
    // A fork-like head: the kept bytes go on lines that emit no main-loop step
    // (an agent's), and the cut lands before the main loop's first line.
    const agentLine = asst("kz1", "g1", "2026-10-17T10:00:00.000Z", "agent prose", { agentId: "ag" });
    const main = asst("kz1", "m1", "2026-10-17T10:00:01.000Z", "main step");
    const f = join(dir, "kz1.jsonl");
    writeFileSync(f, agentLine + main);
    const read = await collectMainLoopFeed([f], "kz1", { byteBudget: bytes(agentLine) + 5 });
    expect(read.truncation).toEqual({ byBytes: true });
    expect(read.steps).toEqual([]);
    expect(read.reason).toBe("file-too-large");
    // Read whole, the same file is not empty.
    const whole = await collectMainLoopFeed([f], "kz1");
    expect(whole.steps.map((s) => s.text)).toEqual(["main step"]);
  });

  test("a whole read with no main-loop line still says no-main-loop-lines-in-transcript", async () => {
    const f = join(dir, "kz2.jsonl");
    writeFileSync(f, asst("kz2", "g1", "2026-10-17T10:00:00.000Z", "agent prose", { agentId: "ag" }));
    const read = await collectMainLoopFeed([f], "kz2");
    expect(read.truncation).toEqual({ byBytes: false });
    expect(read.reason).toBe("no-main-loop-lines-in-transcript");
  });

  test("a fallback refusal ships a fresh empty envelope", async () => {
    // The agent's lines latch every accumulator before the cut: a tool_use, an
    // errored tool_result, a thinking turn, and (textBudget 10) textOmitted.
    const sid = "kz3";
    const a = { agentId: "fz" };
    const kept =
      usr(sid, "u1", "2026-10-17T10:00:00.000Z", "agent task", a) +
      jl({
        type: "assistant",
        sessionId: sid,
        uuid: "a1",
        timestamp: "2026-10-17T10:00:01.000Z",
        agentId: "fz",
        message: {
          role: "assistant",
          id: "msg_a1",
          content: [
            { type: "thinking", thinking: "hmm" },
            { type: "text", text: "a long enough preview to blow the text budget" },
            { type: "tool_use", id: "t1", name: "Bash", input: { command: "false" } },
          ],
        },
      }) +
      jl({
        type: "user",
        sessionId: sid,
        uuid: "u2",
        timestamp: "2026-10-17T10:00:02.000Z",
        agentId: "fz",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "boom" }] },
      });
    const f = join(dir, "kz3.jsonl");
    writeFileSync(f, kept + asst(sid, "p1", "2026-10-17T10:00:03.000Z", "parent prose"));
    const budget = bytes(kept);
    // Read whole, the accumulators are all set — so the refusal has something to drop.
    const whole = await collectAgentSteps(f, sid, "fz", { byteBudget: bytes(kept) * 2, textBudget: 10 });
    expect(whole.available).toBe(true);
    expect(whole.textOmitted).toBe(true);
    expect(whole.toolCounts.Bash).toBe(1);
    expect(whole.errors).toBe(1);
    expect(whole.thinkTurns).toBe(1);

    const s = await collectAgentSteps(f, sid, "fz", { byteBudget: budget, textBudget: 10 });
    expect(s).toEqual({
      available: false,
      steps: [],
      files: [],
      toolCounts: Object.create(null),
      errors: 0,
      thinkTurns: 0,
      reason: "file-too-large",
    });
    expect(Object.keys(s.toolCounts)).toEqual([]);
    expect("textOmitted" in s).toBe(false);

    const d = await collectAgentDetail(f, sid, "fz", { byteBudget: budget });
    expect(d).toEqual({
      prompt: null,
      result: null,
      toolCounts: Object.create(null),
      available: false,
      promptTruncated: false,
      resultTruncated: false,
      reason: "file-too-large",
    });
    expect(Object.keys(d.toolCounts)).toEqual([]);
  });

  test("a main file with no final newline that fits the budget exactly is read whole", async () => {
    const one = asst("kz4", "a1", "2026-10-17T10:00:00.000Z", "step 1");
    const two = asst("kz4", "a2", "2026-10-17T10:00:01.000Z", "step 2").slice(0, -1); // no "\n"
    const f = join(dir, "kz4.jsonl");
    writeFileSync(f, one + two);
    const read = await collectMainLoopFeed([f], "kz4", { byteBudget: statSync(f).size });
    expect(read.truncation).toEqual({ byBytes: false });
    expect(read.reason).toBeUndefined();
    expect(read.steps.map((s) => s.text)).toEqual(["step 1", "step 2"]);
  });

  test("a fallback file with no final newline that fits the budget exactly is read", async () => {
    const lines =
      usr("kz5", "u1", "2026-10-17T10:00:00.000Z", "agent task", { agentId: "f5" }) +
      asst("kz5", "a1", "2026-10-17T10:00:01.000Z", "agent report", { agentId: "f5" });
    const f = join(dir, "kz5.jsonl");
    writeFileSync(f, lines.slice(0, -1));
    const budget = statSync(f).size;
    const d = await collectAgentDetail(f, "kz5", "f5", { byteBudget: budget });
    expect(d.available).toBe(true);
    expect(d.result).toBe("agent report");
    const s = await collectAgentSteps(f, "kz5", "f5", { byteBudget: budget });
    expect(s.available).toBe(true);
    expect(s.steps.map((x) => x.text)).toEqual(["agent report"]);
  });

  test("an unterminated final api-request line is skipped by all three readers", async () => {
    // Main feed (streamTranscriptFiles).
    const m = join(dir, "kz6.jsonl");
    writeFileSync(
      m,
      asst("kz6", "a1", "2026-10-17T10:00:00.000Z", "real step") +
        decoy("kz6", "d1", "2026-10-17T10:00:01.000Z", "leaked step").slice(0, -1),
    );
    const feed = await collectMainLoopFeed([m], "kz6");
    expect(feed.steps.map((s) => s.text)).toEqual(["real step"]);
    expect(feed.result).toBe("real step");

    // Fallback (readTranscriptLines).
    const fb = join(dir, "kz7.jsonl");
    writeFileSync(
      fb,
      usr("kz7", "u1", "2026-10-17T10:00:00.000Z", "agent task", { agentId: "f7" }) +
        asst("kz7", "a1", "2026-10-17T10:00:01.000Z", "real report", { agentId: "f7" }) +
        asDecoy(asst("kz7", "d1", "2026-10-17T10:00:02.000Z", "leaked report", { agentId: "f7" })).slice(0, -1),
    );
    const d = await collectAgentDetail(fb, "kz7", "f7");
    expect(d.result).toBe("real report");
    const s = await collectAgentSteps(fb, "kz7", "f7");
    expect(s.steps.map((x) => x.text)).toEqual(["real report"]);

    // headScan: the decoy is the trailing line, and the only one left to offer.
    const h = join(dir, "kz8.jsonl");
    writeFileSync(h, asst("kz8", "a1", "2026-10-17T10:00:00.000Z", "x") + apiLine("kz8", 10).slice(0, -1));
    const head: string[] = [];
    await headScan(h, (l) => (head.push(l), false));
    expect(head.length).toBe(1);
    expect(head.some(isApiRequestLine)).toBe(false);
  });
});

describe("fix round 2: the raw ceiling's value and the newline charge", () => {
  const MIB = 1024 * 1024;
  /** One kept line, then api-request lines (free) padding the file to exactly `size` raw bytes. */
  const padded = (path: string, sid: string, size: number) => {
    const head = asst(sid, "a1", "2026-10-17T10:00:00.000Z", "kept one");
    const overhead = bytes(apiLine(sid, 0));
    const parts = [head];
    let left = size - bytes(head);
    const chunk = 64 * 1024;
    while (left > chunk + overhead) {
      parts.push(apiLine(sid, chunk - overhead));
      left -= chunk;
    }
    parts.push(apiLine(sid, left - overhead));
    writeFileSync(path, parts.join(""));
    expect(statSync(path).size).toBe(size);
  };

  test("the production raw ceiling is 64 MiB: a file of exactly that reads, one byte over is refused", async () => {
    const f = join(dir, "kr1.jsonl");
    padded(f, "kr1", 64 * MIB);
    const at = await collectMainLoopFeed([f], "kr1");
    expect(at.available).toBe(true);
    expect(at.truncation).toEqual({ byBytes: false });
    expect(at.steps.map((s) => s.text)).toEqual(["kept one"]);
    padded(f, "kr1", 64 * MIB + 1);
    const over = await collectMainLoopFeed([f], "kr1");
    expect(over.reason).toBe("file-too-large");
    expect(over.filesRead).toBe(0);
    rmSync(f);
  });

  test("an injected budget scales the raw ceiling by four: budget×4 reads, one byte over is refused", async () => {
    const f = join(dir, "kr2.jsonl");
    const budget = 1000;
    padded(f, "kr2", budget * 4);
    const at = await collectMainLoopFeed([f], "kr2", { byteBudget: budget });
    expect(at.available).toBe(true);
    expect(at.truncation).toEqual({ byBytes: false });
    expect(at.steps.map((s) => s.text)).toEqual(["kept one"]);
    padded(f, "kr2", budget * 4 + 1);
    const over = await collectMainLoopFeed([f], "kr2", { byteBudget: budget });
    expect(over.reason).toBe("file-too-large");
    expect(over.filesRead).toBe(0);
  });

  test("every kept line is charged its newline: a budget one byte short cuts the last line", async () => {
    const lines = [1, 2, 3].map((i) => asst("kn1", `a${i}`, `2026-10-17T10:00:0${i}.000Z`, `step ${i}`));
    const f = join(dir, "kn1.jsonl");
    writeFileSync(f, lines.join(""));
    const exact = bytes(lines.join(""));
    const whole = await collectMainLoopFeed([f], "kn1", { byteBudget: exact });
    expect(whole.truncation).toEqual({ byBytes: false });
    expect(whole.steps.map((s) => s.text)).toEqual(["step 1", "step 2", "step 3"]);
    // Uncharged newlines would leave three bytes of slack and read all three.
    const short = await collectMainLoopFeed([f], "kn1", { byteBudget: exact - 1 });
    expect(short.truncation).toEqual({ byBytes: true });
    expect(short.steps.map((s) => s.text)).toEqual(["step 1", "step 2"]);
  });
});

describe("tailScan: kept-bytes widening", () => {
  // A prose line, then `api` bytes of api-request lines, then a short kept tail.
  const prose = (text: string) => asst("tw", "p1", "2026-10-17T10:00:00.000Z", text);
  const tool = jl({ type: "assistant", sessionId: "tw", uuid: "t1", message: { role: "assistant", content: [] } });
  const isProse = (l: string) => l.includes('"uuid":"p1"');
  const write = (name: string, body: string) => {
    const f = join(dir, name);
    writeFileSync(f, body);
    return f;
  };

  // The window holds the two api lines, the tool line and 200 bytes of the
  // ~1 KB prose line, which it drops as a fragment.
  const behind = () => prose("behind the blobs ".repeat(60)) + apiLine("tw", 3000) + apiLine("tw", 3000) + tool;
  const behindWindow = () => bytes(apiLine("tw", 3000) + apiLine("tw", 3000) + tool) + 200;

  test("api lines in the window push it back by their size", async () => {
    const f = write("tw1.jsonl", behind());
    const window = behindWindow();
    expect((await tailScan(f, window, isProse)).found).toBe(false);
    const wide = await tailScan(f, window, isProse, { rawCeiling: 4 * window });
    expect(wide.found).toBe(true);
    expect(wide.wholeFile).toBe(true);
  });

  test("the raw ceiling bounds the widening", async () => {
    const f = write("tw2.jsonl", behind());
    const window = behindWindow();
    const capped = await tailScan(f, window, isProse, { rawCeiling: window + 100 });
    expect(capped.found).toBe(false);
    expect(capped.wholeFile).toBe(false);
  });

  test("a window with no api lines never widens", async () => {
    const pad = Array.from({ length: 20 }, () => tool).join("");
    const f = write("tw3.jsonl", prose("out of reach") + pad);
    const window = bytes(pad);
    const plain = await tailScan(f, window, isProse);
    const wide = await tailScan(f, window, isProse, { rawCeiling: 1 << 20 });
    expect(wide).toEqual(plain);
    expect(wide.found).toBe(false);
  });

  test("a line the window cut in half, multi-byte text included, is re-read whole", async () => {
    const text = "æøå ".repeat(200);
    const p = prose(text);
    const f = write("tw4.jsonl", tool + p + apiLine("tw", 3000) + tool);
    // The window starts inside the prose line's æøå run: the byte in front of
    // it (the probe byte) is a UTF-8 continuation byte, 0xA5 of "å".
    const window = bytes(apiLine("tw", 3000) + tool) + 301;
    let seen = "";
    const r = await tailScan(f, window, (l) => (isProse(l) ? ((seen = l), true) : false), { rawCeiling: 1 << 20 });
    expect(r.found).toBe(true);
    expect(seen).toBe(p.slice(0, -1));
    expect(JSON.parse(seen).message.content[0].text).toBe(text);
  });
});

describe("agent effort read: kept bytes", () => {
  const eff = (sid: string, uuid: string, effort: string) =>
    jl({ type: "assistant", sessionId: sid, uuid, effort, message: { role: "assistant", content: [] } });

  test("api lines are free under the kept budget; the raw ceiling still refuses", async () => {
    const f = join(dir, "ke1.jsonl");
    const body = eff("ke1", "e1", "high") + apiLine("ke1", 2000) + eff("ke1", "e2", "high");
    writeFileSync(f, body);
    const kept = bytes(eff("ke1", "e1", "high") + eff("ke1", "e2", "high"));
    const read = await collectSessionEfforts([f], null, { byteBudget: kept, rawCeiling: bytes(body) });
    expect(effortReadComplete(read)).toBe(true);
    expect(read.efforts).toEqual({ high: 2 });
    // Whole-file mode, the old charge, refuses the same file at the same budget.
    expect(effortReadComplete(await collectSessionEfforts([f], null, { byteBudget: kept }))).toBe(false);
    const refused = await collectSessionEfforts([f], null, { byteBudget: kept, rawCeiling: bytes(body) - 1 });
    expect(refused.byBytes).toBe(true);
    expect(refused.filesRead).toBe(0);
  });

  test("kept bytes over the budget withhold the map", async () => {
    const f = join(dir, "ke2.jsonl");
    const body = eff("ke2", "e1", "high") + eff("ke2", "e2", "low");
    writeFileSync(f, body);
    const read = await collectSessionEfforts([f], null, { byteBudget: bytes(body) - 1, rawCeiling: 4 * bytes(body) });
    expect(read.byBytes).toBe(true);
    expect(effortReadComplete(read)).toBe(false);
  });

  test("the route's raw ceiling is four times its kept budget", () => {
    expect(AGENT_EFFORT_RAW_CEILING).toBe(4 * AGENT_EFFORT_BUDGET);
  });
});
