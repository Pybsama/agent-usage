import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  AgentProseReader,
  agentProseKey,
  MAX_AGENTS_PER_POLL,
  PROSE_CACHE_MAX,
  SENTENCE_MAX_CHARS,
  TAIL_FINAL_BYTES,
  TAIL_FIRST_BYTES,
  TAIL_RETRY_BYTES,
  type AgentProseTarget,
} from "../src/agent-prose";
import { tailScan } from "../src/transcripts";

/**
 * The real agent transcript this suite is built on — a reviewer subagent's own
 * `agent-*.jsonl`, payloads truncated, structure untouched: 18 lines, three of
 * them assistant prose, the last of which is the closing report at EOF. Its
 * session and agent ids are the real pair, which is what makes the ownership
 * guards testable at all.
 */
const FIXTURE = join(import.meta.dir, "fixtures", "agent-tail.jsonl");
const SESSION = "e36af3ae-bdb0-43ea-a408-0de89e117480";
const AGENT = "a2e25a3be7c44fc4b";
/** The closing report's first words and its own stamp. */
const LAST_SENTENCE_START = "## Verdict on the shape";
const LAST_SENTENCE_ISO = "2026-08-07T09:55:45.141Z";
/** The prose two entries earlier — what a reader that skipped the last must find. */
const EARLIER_SENTENCE = "Now let me read the supporting context.";

let dir: string;
const fixtureLines = (): string[] => readFileSync(FIXTURE, "utf8").split("\n").filter(Boolean);

/** Write a transcript into the temp dir and return its absolute path. */
function transcript(name: string, lines: string[]): string {
  const path = join(dir, name);
  writeFileSync(path, lines.length ? lines.join("\n") + "\n" : "");
  return path;
}

/**
 * A filler line of roughly `bytes` bytes that is a VALID transcript entry with
 * no prose in it — a tool call, which is what really separates an agent's
 * sentences.
 */
function filler(bytes: number, i: number): string {
  const line = JSON.stringify({
    type: "assistant",
    isSidechain: true,
    sessionId: SESSION,
    agentId: AGENT,
    uuid: `filler-${i}`,
    timestamp: "2026-08-07T09:53:00.000Z",
    message: { role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "Read", input: { pad: "" } }] },
  });
  const pad = Math.max(0, bytes - line.length);
  return line.replace('"pad":""', `"pad":"${"x".repeat(pad)}"`);
}

const target = (over: Partial<AgentProseTarget> = {}): AgentProseTarget => ({
  sessionId: SESSION,
  agentId: AGENT,
  file: FIXTURE,
  lastActivityIso: "2026-08-07T09:55:45.141Z",
  ...over,
});

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-prose-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("tailScan", () => {
  test("walks a real transcript backwards and stops at the first hit", async () => {
    const seen: number[] = [];
    let n = 0;
    const r = await tailScan(FIXTURE, TAIL_FIRST_BYTES, (line) => {
      seen.push(line.length);
      return ++n === 3;
    });
    expect(r).toEqual({ found: true, wholeFile: true, errored: false, linesOffered: 3 });
    expect(seen.length).toBe(3);
    // Newest first: the last line of the file is the first one offered.
    const lines = fixtureLines();
    expect(seen[0]).toBe(lines[lines.length - 1]!.length);
  });

  test("a window that did not reach byte 0 drops its half line", async () => {
    const lines = fixtureLines();
    const file = transcript("partial.jsonl", lines);
    const size = readFileSync(file).length;
    // A window that starts INSIDE the last line: the only complete line in it
    // is none at all, so nothing is offered and `wholeFile` is false.
    const offered: string[] = [];
    const r = await tailScan(file, 40, (line) => {
      offered.push(line);
      return false;
    });
    expect(size).toBeGreaterThan(1000);
    expect(offered).toEqual([]);
    // `linesOffered: 0` is the honest half of this: the window held no complete
    // line, so this pass examined nothing and `wholeFile: false` is the only
    // thing standing between it and a remembered miss.
    expect(r).toEqual({ found: false, wholeFile: false, errored: false, linesOffered: 0 });
  });

  test("a missing or unresolvable file is `wholeFile`, so no ladder retries it", async () => {
    expect(await tailScan(join(dir, "nope.jsonl"), TAIL_FIRST_BYTES, () => true)).toEqual({
      found: false,
      wholeFile: true,
      errored: false,
      linesOffered: 0,
    });
    // Relative key, no `sourceBase` to resolve it against.
    expect(await tailScan("subagents/agent-x.jsonl", TAIL_FIRST_BYTES, () => true)).toEqual({
      found: false,
      wholeFile: true,
      errored: false,
      linesOffered: 0,
    });
  });

  test("resolves a relative key against `sourceBase`, like every other reader", async () => {
    const rel = relative(import.meta.dir, FIXTURE);
    let hits = 0;
    const r = await tailScan(rel, TAIL_FIRST_BYTES, () => (++hits, true), { sourceBase: import.meta.dir });
    expect(r.found).toBe(true);
    expect(hits).toBe(1);
  });

  test("a file with no trailing newline still offers its last line", async () => {
    const file = join(dir, "no-newline.jsonl");
    writeFileSync(file, '{"a":1}\n{"b":2}');
    const offered: string[] = [];
    await tailScan(file, TAIL_FIRST_BYTES, (line) => {
      offered.push(line);
      return false;
    });
    expect(offered).toEqual(['{"b":2}', '{"a":1}']);
  });

  test("a window boundary landing exactly on a line start keeps that whole line", async () => {
    // The half-line drop is correct only when the leading fragment really is a
    // fragment. Size the window so its FIRST byte is a line's first byte and it
    // is a complete record — dropped, before this was fixed, because the
    // arithmetic came out even. Not invented for the test: it happens to 3 of
    // this corpus's 2,477 agent transcripts at the 128 KB rung, and it shows up
    // exactly as below — w-1 and w blind to a line that w+1 can see.
    const l1 = '{"n":1}';
    const l2 = '{"n":2}';
    const l3 = '{"n":3}';
    const file = transcript("boundary.jsonl", [l1, l2, l3]);
    const size = readFileSync(file).length;
    const startOfL2 = Buffer.byteLength(`${l1}\n`);
    /** The window whose first byte is `l2`'s first byte. */
    const w = size - startOfL2;
    const offered = async (bytes: number) => {
      const seen: string[] = [];
      await tailScan(file, bytes, (line) => (seen.push(line), false));
      return seen;
    };
    // One byte in: `l2` really is cut, and dropping it is right.
    expect(await offered(w - 1)).toEqual([l3]);
    // On the boundary: `l2` is whole and must survive. This is the regression.
    expect(await offered(w)).toEqual([l3, l2]);
    // One byte out: the same answer, which is the point — the result is not
    // supposed to be a step function of where the window happens to land.
    expect(await offered(w + 1)).toEqual([l3, l2]);
  });

  test("a read that FAILS is `errored`, and never claims the whole file was seen", async () => {
    // The distinction the retry ladder and the memo both hang off: a file that
    // could not be READ vouches for nothing, where a missing one vouches that
    // widening is pointless (asserted above as `wholeFile: true`).
    if (process.getuid?.() === 0) return; // root ignores the mode bits
    const file = transcript("eacces-scan.jsonl", fixtureLines());
    chmodSync(file, 0o000);
    try {
      expect(await tailScan(file, TAIL_FIRST_BYTES, () => true)).toEqual({
        found: false,
        wholeFile: false,
        errored: true,
        linesOffered: 0,
      });
    } finally {
      chmodSync(file, 0o644);
    }
  });

  test("CRLF line endings are still one entry per line", async () => {
    // Nothing here writes CRLF today, but the split is on "\n" alone and a
    // stray "\r" would ride along on every line — so pin that the parse
    // tolerates it rather than discovering it from a blank panel.
    const file = join(dir, "crlf.jsonl");
    writeFileSync(file, `${fixtureLines().join("\r\n")}\r\n`);
    const offered: string[] = [];
    await tailScan(file, TAIL_FIRST_BYTES, (line) => (offered.push(line), false));
    expect(offered.length).toBe(fixtureLines().length);
    expect(offered.every((l) => l.endsWith("\r"))).toBe(true);
    expect(JSON.parse(offered[0]!).type).toBe("assistant");
  });
});

describe("AgentProseReader", () => {
  test("finds the newest sentence in the last 32 KB, with its own timestamp", async () => {
    const r = await new AgentProseReader().read([target()]);
    const s = r.sentences.get(agentProseKey(SESSION, AGENT))!;
    expect(s.text.startsWith(LAST_SENTENCE_START)).toBe(true);
    expect(s.atIso).toBe(LAST_SENTENCE_ISO);
    expect(r.filesRead).toBe(1);
    expect(r.retries).toBe(0);
    expect(r.shed).toBe(0);
  });

  test("the sentence is sanitized to one capped line", async () => {
    const s = (await new AgentProseReader().read([target()])).sentences.get(
      agentProseKey(SESSION, AGENT),
    )!;
    // The fixture's closing report is a multi-paragraph markdown block.
    expect(s.text.includes("\n")).toBe(false);
    expect(s.text.length).toBeLessThanOrEqual(SENTENCE_MAX_CHARS);
    expect(s.text.endsWith("…")).toBe(true);
    expect(Number.isFinite(Date.parse(s.atIso))).toBe(true);
  });

  test("control characters and BIDI overrides never reach the field", async () => {
    const file = transcript("nasty.jsonl", [
      JSON.stringify({
        type: "assistant",
        isSidechain: true,
        sessionId: SESSION,
        agentId: AGENT,
        timestamp: "2026-08-07T10:00:00.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "done\u0000 ‮reversed‬\n\nwith  gaps" }],
        },
      }),
    ]);
    const s = (await new AgentProseReader().read([target({ file })])).sentences.get(
      agentProseKey(SESSION, AGENT),
    )!;
    expect(s.text).toBe("done reversed with gaps");
  });

  test("a sentence only reachable by the 128 KB retry is found on the second rung", async () => {
    const lines = fixtureLines();
    // The closing report, then 64 KB of tool calls on top of it: out of a 32 KB
    // window, inside a 128 KB one.
    const padded = [...lines, ...Array.from({ length: 32 }, (_, i) => filler(2048, i))];
    const file = transcript("retry.jsonl", padded);
    expect(readFileSync(file).length).toBeGreaterThan(TAIL_FIRST_BYTES);
    expect(readFileSync(file).length).toBeLessThan(TAIL_RETRY_BYTES);

    // EVERY rung collapsed onto the first, which is what disabling the ladder
    // means since live-row v3 PR 4 added the third one: a rung at or below the
    // one before it is dropped, so this reader walks exactly one window.
    const narrow = await new AgentProseReader({
      retryBytes: TAIL_FIRST_BYTES,
      finalBytes: TAIL_FIRST_BYTES,
    }).read([target({ file })]);
    expect(narrow.sentences.size).toBe(0);
    expect(narrow.retries).toBe(0);

    const ladder = await new AgentProseReader().read([target({ file })]);
    const s = ladder.sentences.get(agentProseKey(SESSION, AGENT))!;
    expect(s.text.startsWith(LAST_SENTENCE_START)).toBe(true);
    expect(ladder.retries).toBe(1);
  });

  test("a sentence past 128 KB is found on the THIRD rung, and only there", async () => {
    // THE RUNG LIVE-ROW V3 PR 4 ADDED, with the panel open: on a real fan-out
    // the 32+128 ladder found 0 of 2 sentences and 32+512 found 1 of 2, because
    // an agent a few minutes into a tool run buries its last line under a few
    // hundred KB of tool traffic. This is that shape as a fixture.
    const padded = [
      ...fixtureLines(),
      ...Array.from({ length: 100 }, (_, i) => filler(2048, i)),
    ];
    const file = transcript("thirdrung.jsonl", padded);
    const size = readFileSync(file).length;
    expect(size).toBeGreaterThan(TAIL_RETRY_BYTES);
    expect(size).toBeLessThan(TAIL_FINAL_BYTES);

    // Two rungs: the sentence is out of reach and the row draws none.
    const twoRung = await new AgentProseReader({ finalBytes: TAIL_RETRY_BYTES }).read([
      target({ file }),
    ]);
    expect(twoRung.sentences.size).toBe(0);

    // Three: found, and `retries` still says "this file needed more than the
    // first window" — it counts files, not rungs.
    const ladder = await new AgentProseReader().read([target({ file })]);
    expect(ladder.sentences.get(agentProseKey(SESSION, AGENT))!.text.startsWith(
      LAST_SENTENCE_START,
    )).toBe(true);
    expect(ladder.retries).toBe(1);
    expect(ladder.filesRead).toBe(1);
  });

  test("collapsing the ladder takes ALL THREE knobs — the final keeps its default", async () => {
    // A SHARP EDGE PINNED BY A TEST RATHER THAN BY PROSE. The knobs are
    // independent and each keeps its own default, so `{firstBytes: N,
    // retryBytes: N}` is not "one rung": the untouched 512 KB final is still
    // wider than N and is still walked. A reader who assumes otherwise thinks
    // they are measuring a 32 KB window and is measuring a half-megabyte one.
    const padded = [...fixtureLines(), ...Array.from({ length: 100 }, (_, i) => filler(2048, i))];
    const file = transcript("shadow.jsonl", padded);
    const size = readFileSync(file).length;
    expect(size).toBeGreaterThan(TAIL_RETRY_BYTES);
    expect(size).toBeLessThan(TAIL_FINAL_BYTES);

    // Two knobs: the 512 KB final survives and swallows the whole file, so the
    // sentence ~200 KB back IS found. Not one rung.
    const twoKnobs = await new AgentProseReader({
      firstBytes: TAIL_FIRST_BYTES,
      retryBytes: TAIL_FIRST_BYTES,
    }).read([target({ file })]);
    expect(twoKnobs.sentences.size).toBe(1);
    expect(twoKnobs.retries).toBe(1);

    // Three: genuinely one rung, and the sentence stays out of reach.
    const oneRung = await new AgentProseReader({
      firstBytes: TAIL_FIRST_BYTES,
      retryBytes: TAIL_FIRST_BYTES,
      finalBytes: TAIL_FIRST_BYTES,
    }).read([target({ file })]);
    expect(oneRung.sentences.size).toBe(0);
    expect(oneRung.retries).toBe(0);
  });

  test("a descending input cannot produce a descending ladder", async () => {
    // A second pass that reads strictly FEWER bytes than the first can only
    // find less — it is a wasted read by construction. The old `filter` fold
    // produced exactly that whenever a DROPPED rung was strictly smaller than
    // the last kept one: `[8192, 2048, 4096]` dropped the 2048 (not > 8192) and
    // then kept the 4096 (> the INPUT's 2048), giving 8192 → 4096. Measured
    // over every ordering of the three knobs, this is the only class of input
    // where the two folds disagree — which is why it is the test.
    //
    // Observed through `retries`, which is "did this file need more than the
    // first window": with a sentence out of reach of every rung, a two-rung
    // ladder walks twice and reports 1, a one-rung ladder walks once and
    // reports 0.
    const padded = [...fixtureLines(), ...Array.from({ length: 12 }, (_, i) => filler(2048, i))];
    const file = transcript("descending.jsonl", padded);
    expect(readFileSync(file).length).toBeGreaterThan(8192);

    const r = await new AgentProseReader({
      firstBytes: 8192,
      retryBytes: 2048,
      finalBytes: 4096,
    }).read([target({ file })]);
    expect(r.sentences.size).toBe(0);
    expect(r.retries).toBe(0);
  });

  test("no sentence within any rung is an absent entry, never a blank one", async () => {
    const file = transcript(
      "toolsonly.jsonl",
      Array.from({ length: 96 }, (_, i) => filler(2048, i)),
    );
    const r = await new AgentProseReader().read([target({ file })]);
    expect(r.sentences.size).toBe(0);
    expect(r.filesRead).toBe(1);
    expect(r.retries).toBe(1);
  });

  test("whitespace-only prose is skipped in favour of an older real line", async () => {
    const file = transcript("blank.jsonl", [
      ...fixtureLines().slice(0, 6),
      JSON.stringify({
        type: "assistant",
        isSidechain: true,
        sessionId: SESSION,
        agentId: AGENT,
        timestamp: "2026-08-07T09:56:00.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "  ​ " }] },
      }),
    ]);
    const s = (await new AgentProseReader().read([target({ file })])).sentences.get(
      agentProseKey(SESSION, AGENT),
    )!;
    expect(s.text).toBe(EARLIER_SENTENCE);
  });

  test("an unparseable timestamp is skipped in favour of an older line", async () => {
    const file = transcript("badstamp.jsonl", [
      ...fixtureLines().slice(0, 6),
      JSON.stringify({
        type: "assistant",
        isSidechain: true,
        sessionId: SESSION,
        agentId: AGENT,
        timestamp: "not-a-date",
        message: { role: "assistant", content: [{ type: "text", text: "newest, undatable" }] },
      }),
    ]);
    const s = (await new AgentProseReader().read([target({ file })])).sentences.get(
      agentProseKey(SESSION, AGENT),
    )!;
    expect(s.text).toBe(EARLIER_SENTENCE);
  });

  test("malformed tail lines are stepped over, not fatal", async () => {
    const file = transcript("malformed.jsonl", [
      ...fixtureLines(),
      "{not json at all",
      "",
      '{"type":"assistant"}',
      "null",
    ]);
    const s = (await new AgentProseReader().read([target({ file })])).sentences.get(
      agentProseKey(SESSION, AGENT),
    )!;
    expect(s.text.startsWith(LAST_SENTENCE_START)).toBe(true);
  });

  test("a line belonging to another session or another agent is not this agent's sentence", async () => {
    const foreign = (over: Record<string, unknown>) =>
      JSON.stringify({
        type: "assistant",
        isSidechain: true,
        sessionId: SESSION,
        agentId: AGENT,
        timestamp: "2026-08-07T09:57:00.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "someone else's line" }] },
        ...over,
      });
    const file = transcript("foreign.jsonl", [
      ...fixtureLines().slice(0, 6),
      foreign({ sessionId: "11111111-2222-3333-4444-555555555555" }),
      foreign({ agentId: "someotheragent" }),
    ]);
    const s = (await new AgentProseReader().read([target({ file })])).sentences.get(
      agentProseKey(SESSION, AGENT),
    )!;
    expect(s.text).toBe(EARLIER_SENTENCE);
  });

  test("the harness's own error text is not what the agent said", async () => {
    const file = transcript("apierror.jsonl", [
      ...fixtureLines().slice(0, 6),
      JSON.stringify({
        type: "assistant",
        isSidechain: true,
        isApiErrorMessage: true,
        sessionId: SESSION,
        agentId: AGENT,
        timestamp: "2026-08-07T09:58:00.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "API Error: 529 Overloaded" }] },
      }),
    ]);
    const s = (await new AgentProseReader().read([target({ file })])).sentences.get(
      agentProseKey(SESSION, AGENT),
    )!;
    expect(s.text).toBe(EARLIER_SENTENCE);
  });

  test("a missing file, and an unresolvable key, are agents with no sentence", async () => {
    const r = await new AgentProseReader().read([
      target({ agentId: "gone", file: join(dir, "not-here.jsonl") }),
      target({ agentId: "unresolvable", file: "subagents/agent-rel.jsonl" }),
    ]);
    expect(r.sentences.size).toBe(0);
    expect(r.filesRead).toBe(0);
    expect(r.retries).toBe(0);
  });

  test("even handed the parent's transcript, the main loop's line is never the agent's", async () => {
    // `liveAgentFiles` drops an agent with no own file rather than falling back
    // to the parent's transcript (see its own test), so this file should be
    // unreachable. Guarded from this side anyway, because printing the MAIN
    // LOOP's newest sentence on a subagent's row is the one failure a fallback
    // ladder cannot undo: a main-loop entry carries no `isSidechain`.
    const parent = transcript("parent.jsonl", [
      JSON.stringify({
        type: "assistant",
        sessionId: SESSION,
        timestamp: "2026-08-07T09:59:00.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "the MAIN LOOP's newest line" }] },
      }),
    ]);
    const r = await new AgentProseReader().read([target({ file: parent })]);
    expect(r.sentences.size).toBe(0);
  });

  test("an unchanged file is answered from cache without a read; a grown one is re-read", async () => {
    const file = transcript("cached.jsonl", fixtureLines());
    const reader = new AgentProseReader();
    const first = await reader.read([target({ file })]);
    expect(first.filesRead).toBe(1);
    expect(first.cacheHits).toBe(0);

    const second = await reader.read([target({ file })]);
    expect(second.filesRead).toBe(0);
    expect(second.cacheHits).toBe(1);
    expect(second.sentences.get(agentProseKey(SESSION, AGENT))!.atIso).toBe(LAST_SENTENCE_ISO);

    // Grown: same reader, new sentence.
    writeFileSync(
      file,
      readFileSync(file, "utf8") +
        JSON.stringify({
          type: "assistant",
          isSidechain: true,
          sessionId: SESSION,
          agentId: AGENT,
          timestamp: "2026-08-07T10:01:00.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "and one more thing" }] },
        }) +
        "\n",
    );
    const third = await reader.read([target({ file })]);
    expect(third.filesRead).toBe(1);
    expect(third.cacheHits).toBe(0);
    expect(third.sentences.get(agentProseKey(SESSION, AGENT))!.text).toBe("and one more thing");
  });

  test("a remembered MISS is a cache hit too — an unchanged file misses again for free", async () => {
    const file = transcript(
      "missonly.jsonl",
      Array.from({ length: 96 }, (_, i) => filler(2048, i)),
    );
    const reader = new AgentProseReader();
    const first = await reader.read([target({ file })]);
    expect(first.filesRead).toBe(1);
    const second = await reader.read([target({ file })]);
    expect(second.filesRead).toBe(0);
    expect(second.cacheHits).toBe(1);
    expect(second.sentences.size).toBe(0);
  });

  test("a FAILED read is not a remembered miss — the next poll still gets the sentence", async () => {
    // The poison this guards against: the memo key is (mtime, size), and the
    // things that make a read fail — EACCES, an I/O blip, a remote root that
    // went away — move NEITHER. So a `null` remembered here is unreachable for
    // the life of the process, and a finished agent's only sentence is gone.
    // `chmod` is the deterministic stand-in: it moves ctime and nothing else,
    // so the key below is byte-for-byte what it was when the read failed.
    if (process.getuid?.() === 0) return; // root ignores the mode bits
    const file = transcript("eacces.jsonl", fixtureLines());
    const reader = new AgentProseReader();
    chmodSync(file, 0o000);
    try {
      const blocked = await reader.read([target({ file })]);
      expect(blocked.sentences.size).toBe(0);
      // Not counted as a read either: `filesRead` is files actually OPENED, and
      // the `stat` succeeding is not the read succeeding.
      expect(blocked.filesRead).toBe(0);
      expect(blocked.cacheHits).toBe(0);
    } finally {
      chmodSync(file, 0o644);
    }
    const recovered = await reader.read([target({ file })]);
    expect(recovered.cacheHits).toBe(0);
    expect(recovered.filesRead).toBe(1);
    expect(recovered.sentences.get(agentProseKey(SESSION, AGENT))!.atIso).toBe(LAST_SENTENCE_ISO);

    // The contrast, on the same reader: a file that was READ and genuinely held
    // no prose IS remembered — the fix narrows what gets memoized, it does not
    // turn the miss cache off. (See also the remembered-MISS test above.)
    const barren = transcript(
      "eacces-contrast.jsonl",
      Array.from({ length: 96 }, (_, i) => filler(2048, i)),
    );
    expect((await reader.read([target({ file: barren })])).filesRead).toBe(1);
    expect((await reader.read([target({ file: barren })])).cacheHits).toBe(1);
  });

  test("a prose line wider than EVERY rung is a documented miss, remembered as one", async () => {
    // The contract this reader ships with, stated so a later rung change is a
    // deliberate act: a single entry bigger than the widest window has no
    // newline inside that window, so the window holds no complete line and the
    // ladder runs out. That must be a quiet absent row — not a throw, and not a
    // fragment of JSON rendered as prose. (The size moved with the ladder in
    // live-row v3 PR 4: the widest window is 512 KB now, not 128.)
    const huge = JSON.stringify({
      type: "assistant",
      isSidechain: true,
      sessionId: SESSION,
      agentId: AGENT,
      timestamp: "2026-08-07T10:02:00.000Z",
      message: { role: "assistant", content: [{ type: "text", text: `big ${"x".repeat(600 * 1024)}` }] },
    });
    expect(huge.length).toBeGreaterThan(TAIL_FINAL_BYTES);
    const file = transcript("oversized.jsonl", [...fixtureLines(), huge]);
    const reader = new AgentProseReader();
    const first = await reader.read([target({ file })]);
    expect(first.sentences.size).toBe(0);
    expect(first.filesRead).toBe(1);
    expect(first.retries).toBe(1);
    // And it IS a genuine miss, so the second poll costs one `stat` — the
    // opposite of the errored case above.
    const second = await reader.read([target({ file })]);
    expect(second.cacheHits).toBe(1);
    expect(second.filesRead).toBe(0);
  });

  test("a CRLF transcript still yields the agent's sentence", async () => {
    const file = join(dir, "crlf-reader.jsonl");
    writeFileSync(file, `${fixtureLines().join("\r\n")}\r\n`);
    const s = (await new AgentProseReader().read([target({ file })])).sentences.get(
      agentProseKey(SESSION, AGENT),
    )!;
    expect(s.text.startsWith(LAST_SENTENCE_START)).toBe(true);
    expect(s.atIso).toBe(LAST_SENTENCE_ISO);
  });

  test("a file that is rewritten to the same size is still re-read (mtime moves)", async () => {
    const file = transcript("rewritten.jsonl", fixtureLines());
    const reader = new AgentProseReader();
    await reader.read([target({ file })]);
    const bytes = readFileSync(file, "utf8");
    writeFileSync(file, bytes);
    const when = new Date(Date.now() + 5_000);
    utimesSync(file, when, when);
    const again = await reader.read([target({ file })]);
    expect(again.filesRead).toBe(1);
  });

  test("the cache is bounded and evicts least-recently-used", async () => {
    const reader = new AgentProseReader({ cacheMax: 2 });
    const files = ["lru-a.jsonl", "lru-b.jsonl", "lru-c.jsonl"].map((n) =>
      transcript(n, fixtureLines()),
    );
    const t = (file: string, agentId = AGENT) => target({ file, agentId });
    await reader.read([t(files[0]!)]);
    await reader.read([t(files[1]!)]);
    // Touch A so B becomes the least recently used, then push C in.
    await reader.read([t(files[0]!)]);
    await reader.read([t(files[2]!)]);
    // A and C are cached; B was evicted and costs a read again.
    expect((await reader.read([t(files[0]!)])).cacheHits).toBe(1);
    expect((await reader.read([t(files[2]!)])).cacheHits).toBe(1);
    expect((await reader.read([t(files[1]!)])).filesRead).toBe(1);
  });

  test("a cached entry is never handed to a different agent", async () => {
    // Two agents pointed at one file — the shape `liveAgentFiles` makes
    // unreachable, guarded anyway because a cache that answered the wrong agent
    // would be misattribution arriving through the back door.
    const file = transcript("shared.jsonl", fixtureLines());
    const reader = new AgentProseReader();
    const a = await reader.read([target({ file })]);
    expect(a.sentences.size).toBe(1);
    const b = await reader.read([target({ file, agentId: "otheragent" })]);
    expect(b.cacheHits).toBe(0);
    expect(b.filesRead).toBe(1);
    expect(b.sentences.size).toBe(0);
  });

  test("the cap sheds most-recently-active last, ties by agent id — the same rows every poll", async () => {
    /** One agent, one file, as the own-file rule guarantees. */
    const own = (agentId: string) =>
      transcript(`cap-${agentId}.jsonl`, [
        JSON.stringify({
          type: "assistant",
          isSidechain: true,
          sessionId: SESSION,
          agentId,
          timestamp: "2026-08-07T09:00:00.000Z",
          message: { role: "assistant", content: [{ type: "text", text: `${agentId} said this` }] },
        }),
      ]);
    const targets: AgentProseTarget[] = [
      target({ agentId: "bbb", lastActivityIso: "2026-08-07T09:00:00.000Z", file: own("bbb") }),
      target({ agentId: "aaa", lastActivityIso: "2026-08-07T09:00:00.000Z", file: own("aaa") }),
      target({ agentId: "ccc", lastActivityIso: "2026-08-07T11:00:00.000Z", file: own("ccc") }),
      target({ agentId: "ddd", lastActivityIso: "2026-08-07T10:00:00.000Z", file: own("ddd") }),
    ];
    const reader = new AgentProseReader({ cap: 2 });
    const r = await reader.read(targets);
    expect(r.shed).toBe(2);
    // Newest two survive: ccc (11:00) and ddd (10:00).
    expect([...r.sentences.keys()].sort()).toEqual(
      [agentProseKey(SESSION, "ccc"), agentProseKey(SESSION, "ddd")].sort(),
    );
    // Deterministic under a reordered input — the shed is a function of the
    // rows, not of the order the query returned them in.
    const shuffled = [targets[3]!, targets[0]!, targets[2]!, targets[1]!];
    const again = await new AgentProseReader({ cap: 2 }).read(shuffled);
    expect([...again.sentences.keys()].sort()).toEqual([...r.sentences.keys()].sort());
    // And the tie between aaa and bbb breaks by id, not by arrival.
    const tied = await new AgentProseReader({ cap: 3 }).read(shuffled);
    expect(tied.sentences.has(agentProseKey(SESSION, "aaa"))).toBe(true);
    expect(tied.sentences.has(agentProseKey(SESSION, "bbb"))).toBe(false);

    // THE CONTRACT AS THE PANEL EXPERIENCES IT: same reader, same rows, two
    // consecutive polls — the same agents keep their sentence and the same ones
    // go without. Reorder-invariance above is a property of the sort; this is
    // the property a user would notice being broken, and the second poll runs
    // off the cache, so it exercises a different path to the same answer.
    const poll2 = await reader.read(targets);
    expect([...poll2.sentences.keys()].sort()).toEqual([...r.sentences.keys()].sort());
    expect(poll2.shed).toBe(r.shed);
    expect(poll2.cacheHits).toBe(2);
    expect(poll2.filesRead).toBe(0);
  });

  test("no targets is no work", async () => {
    const r = await new AgentProseReader().read([]);
    expect(r).toEqual({ sentences: new Map(), filesRead: 0, cacheHits: 0, shed: 0, retries: 0 });
  });

  test("the shipped bounds are the ones the panel will run with", () => {
    expect(TAIL_FIRST_BYTES).toBe(32 * 1024);
    expect(TAIL_RETRY_BYTES).toBe(128 * 1024);
    expect(MAX_AGENTS_PER_POLL).toBe(32);
    expect(PROSE_CACHE_MAX).toBe(256);
    // The cap and the cache must not fight: a full poll has to fit.
    expect(PROSE_CACHE_MAX).toBeGreaterThanOrEqual(MAX_AGENTS_PER_POLL);
  });
});
