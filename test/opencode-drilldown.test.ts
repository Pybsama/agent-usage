// PR 5's reader: an opencode session's prose and tool calls, mapped out of
// opencode's `part` table into the envelopes the drill-down already renders.
//
// The risk this file exists for is NOT "does a part parse". It is that the
// mapping quietly answers a DIFFERENT question than the Claude reader answers
// with the same field name — a `reply` that is the turn's first narration
// instead of its last, a child session's tools counted into the parent's main
// loop, a `filesRead: 0` that the client reads as "the transcript is gone". Each
// of those renders plausibly and is wrong, so each has a test that fails when
// the mapping is mutated the other way.
//
// Fixtures are `test/fixtures/opencode/opencode-sanitized.sql` (the ingest
// corpus) plus `opencode-parts.sql` (this PR's conversation), loaded in that
// order — see the second file's header for why it is a second file.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  opencodeHandoff,
  opencodeMainFeed,
  opencodePrompts,
  opencodeToolCounts,
  opencodeToolSummary,
  opencodeTypedTurn,
  type OpencodeSessionRead,
  readOpencodeHandoffParts,
  readOpencodeSessionParts,
} from "../src/opencode-drilldown";
import { PROMPT_LIST_MAX, PROMPT_TEXT_MAX, REPLY_TEXT_MAX } from "../src/transcripts";

const FIXTURES = join(import.meta.dir, "fixtures", "opencode");
/** The drill-down fixture's root session — the one with a conversation in it. */
const ROOT = "ses_drilldownrootxxxxxxxxxxxxx";
/** Its child, whose parts must never reach the root's main loop. */
const CHILD = "ses_drilldownchildxxxxxxxxxxxx";
/** The session whose part rows carry a bulk clock three weeks off the messages'. */
const CLOCK = "ses_drilldownclockxxxxxxxxxxxx";
/** The session with a textless user message between two assistant turns. */
const WINDOW = "ses_drilldownwindowxxxxxxxxxxx";
/** The session whose user role carries machine text as well as typed text. */
const INJECT = "ses_drilldowninjectxxxxxxxxxxx";
/** The session whose assistant printed two checkpoints and quoted a third. */
const HANDOFF = "ses_drilldownhandoffxxxxxxxxxx";

let dir: string;
let ocPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-oc-drilldown-"));
  ocPath = join(dir, "opencode.db");
  const db = new Database(ocPath, { create: true });
  db.exec(readFileSync(join(FIXTURES, "opencode-sanitized.sql"), "utf8"));
  db.exec(readFileSync(join(FIXTURES, "opencode-parts.sql"), "utf8"));
  db.close();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const read = (id = ROOT, opts?: { byteBudget?: number }) =>
  readOpencodeSessionParts(ocPath, id, opts);

/**
 * A read built in memory, so a mapper can be given a shape the fixture does not
 * hold without a second SQL file. IN PROCESS, never through a shell capture:
 * the point is that the mapper sees exactly these parts.
 */
function synthetic(parts: OpencodeSessionRead["parts"]): OpencodeSessionRead {
  return { found: true, parts, byBytes: false };
}
/** A session id the byte-budget test creates rows for, in its own db copy. */
const WIDE = "ses_drilldownwidebytesxxxxxxxx";

/**
 * A `Database` stand-in that COUNTS the rows a read pulls out of it.
 *
 * The only way to see the difference between a query that materialises a
 * session and one that walks it: both return the same parts. It offers `.all()`
 * as well as `.iterate()`, so a reader that never fixed this fails on the count
 * rather than on a missing method — an existence-red would prove nothing here.
 */
function countingDb(rowCount: number, rowBytes: number) {
  const pulled = { n: 0 };
  const row = (i: number) => {
    pulled.n++;
    return {
      id: `prt_${i}`,
      message_id: "msg_1",
      time_created: 1788163200000,
      msg_time_created: 1788163200000,
      role: "user",
      data: JSON.stringify({ type: "text", text: `row ${i}` }),
      n: rowBytes,
    };
  };
  const walk = {
    get: () => null,
    all: () => Array.from({ length: rowCount }, (_, i) => row(i)),
    iterate: function* () {
      for (let i = 0; i < rowCount; i++) yield row(i);
    },
    finalize() {},
  };
  const db = {
    query(sql: string) {
      // The reader asks which tables exist (`opencodeSchema`): a v1 database.
      if (sql.includes("sqlite_master"))
        return { all: () => [{ name: "session" }, { name: "message" }, { name: "part" }] };
      if (sql.includes("pragma_table_info")) return { all: () => [] };
      if (sql.includes("FROM session"))
        return { get: () => ({ ok: 1 }), all: () => [], iterate: () => [][Symbol.iterator]() };
      return walk;
    },
    // The walk is `prepare`d, not `query`ed — see the reader's note on the
    // cached statement a break leaves mid-step. Both spellings answer here so
    // this stand-in keeps measuring the row count rather than the method name.
    prepare: (_sql: string) => walk,
    close() {},
  };
  return { db: db as unknown as Database, pulled };
}

let seq = 0;
function part(
  role: "user" | "assistant",
  type: string,
  data: Record<string, unknown>,
  messageId = "m1",
): OpencodeSessionRead["parts"][number] {
  seq++;
  return {
    id: `prt_${String(seq).padStart(4, "0")}`,
    messageId,
    role,
    type,
    ts: "2026-08-31T08:00:00.000Z",
    data: { type, ...data },
  };
}

describe("readOpencodeSessionParts", () => {
  test("a session opencode no longer holds is `found: false`, not an empty read", () => {
    // The distinction the whole degradation path rests on: the routes serve the
    // old `no-transcript` envelope for this, and real content for a session that
    // is there but quiet.
    const gone = read("ses_neverexistedxxxxxxxxxxxxxx");
    expect(gone.found).toBe(false);
    expect(gone.parts).toEqual([]);
    // ...and a session that IS there reads.
    expect(read().found).toBe(true);
  });

  test("the ROOT's own parts only — a child session's are not the main loop", () => {
    const root = read();
    // 12 part rows are filed under the root; one blob is malformed and dropped.
    expect(root.parts).toHaveLength(11);
    expect(root.parts.every((p) => p.data?.type === p.type)).toBe(true);
    // The child's two parts are readable in their own right...
    expect(read(CHILD).parts).toHaveLength(2);
    // ...and appear in NEITHER the root's parts nor anything derived from them.
    expect(root.parts.some((p) => p.data?.text === "child agent narration")).toBe(false);
    expect(Object.keys(opencodeToolCounts(root))).not.toContain("glob");
  });

  test("a malformed part blob is skipped, and the parts around it still read", () => {
    const parts = read().parts;
    // The malformed row is the only `text` part with no `text` field; if the
    // JSON.parse guard were gone the whole read would throw instead.
    expect(parts.map((p) => p.type)).toEqual([
      "text",
      "step-start",
      "text",
      "reasoning",
      "tool",
      "tool",
      "tool",
      "tool",
      "step-finish",
      "text",
      "subtask",
    ]);
  });

  test("the byte budget cuts a PREFIX and says so", () => {
    // Small enough to stop after the first few parts. What comes back must be
    // the OLDEST parts (a feed that opens mid-session is unreadable), and the
    // flag is what lets the routes withhold a histogram counted off half a
    // session.
    const cut = read(ROOT, { byteBudget: 200 });
    expect(cut.byBytes).toBe(true);
    expect(cut.parts.length).toBeGreaterThan(0);
    expect(cut.parts.length).toBeLessThan(11);
    expect(cut.parts[0]!.data.text).toBe("Wire the drill-down to opencode");
    // A budget that fits everything sets nothing.
    expect(read().byBytes).toBe(false);
  });

  test("the budget STOPS the read — rows past it are never pulled", () => {
    // The claim on `OPENCODE_PART_BYTE_BUDGET` is that one request reads at most
    // 16 MiB. `.all()` materialises every row of the session before the budget
    // loop ever runs, which bounds nothing; only an `.iterate()` that stops can.
    // A fake handle is what makes "how many rows were pulled" observable at all
    // — the property is invisible in the returned value.
    const { db, pulled } = countingDb(1_000, 80);
    const got = readOpencodeSessionParts("unused", "s", { db, byteBudget: 200 });
    expect(got.found).toBe(true);
    // Two rows of 80 fit; the third is what trips the budget and stops the walk.
    expect(got.parts).toHaveLength(2);
    expect(got.byBytes).toBe(true);
    expect(pulled.n).toBeLessThanOrEqual(3);
  });

  test("a budget-stopped read leaves the connection reusable", () => {
    // `db.query()` CACHES its statement by SQL text, and breaking out of
    // `.iterate()` leaves that cached statement mid-step: on bun 1.3.10 the NEXT
    // read of the same SQL on the same handle throws "bad parameter or other API
    // misuse" (measured — it needs a bound parameter to reproduce). The routes
    // path opens a handle per request and so never saw it, and its try/catch
    // would have degraded the page to "no transcript" without a word.
    const db = new Database(ocPath, { readonly: true });
    try {
      const first = readOpencodeSessionParts(ocPath, ROOT, { db, byteBudget: 200 });
      expect(first.byBytes).toBe(true);
      expect(first.parts.length).toBeGreaterThan(0);
      const second = readOpencodeSessionParts(ocPath, ROOT, { db, byteBudget: 200 });
      expect(second.byBytes).toBe(true);
      expect(second.parts).toEqual(first.parts);
      // ...and a full read on the same handle after two squeezed ones.
      expect(readOpencodeSessionParts(ocPath, ROOT, { db }).byBytes).toBe(false);
    } finally {
      db.close();
    }
  });

  test("the budget is spent in BYTES, not in characters", () => {
    // `length()` on a TEXT column counts CHARACTERS. The docstring, the routes
    // and `docs/session-drilldown.md` all promise bytes, and on this corpus the
    // two differ by 0.61% — small, and still the difference between a bound that
    // holds and one that is off by whatever the multibyte content happens to be.
    const db = new Database(ocPath);
    const blob = JSON.stringify({ type: "text", text: "😀".repeat(50) });
    db.query(
      "INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated)" +
        " VALUES (?, 'prj_example', NULL, 'wide', '/repo/example', 'Wide', '0.0.0-fixture', 1788163600000, 1788163600000)",
    ).run(WIDE);
    db.query(
      "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, 1788163600000, 1788163600000, ?)",
    ).run("msg_wide01userxxxxxxxxxxxxxxxx", WIDE, '{"role":"user","time":{"created":1788163600000}}');
    db.query(
      "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, 1788163600000, 1788163600000, ?)",
    ).run("prt_wide01usertextxxxxxxxxxxxx", "msg_wide01userxxxxxxxxxxxxxxxx", WIDE, blob);
    // The premise, read back through SQLite rather than asserted from JS —
    // `String.length` counts UTF-16 units and agrees with NEITHER of the two
    // numbers this test is about. 75 characters, 225 bytes; the budget sits
    // between them.
    const size = db
      .query("SELECT length(data) AS c, length(CAST(data AS BLOB)) AS b FROM part WHERE id = ?")
      .get("prt_wide01usertextxxxxxxxxxxxx") as { c: number; b: number };
    db.close();
    expect(size.c).toBeLessThan(120);
    expect(size.b).toBeGreaterThan(120);
    const got = read(WIDE, { byteBudget: 120 });
    expect(got.byBytes).toBe(true);
    expect(got.parts).toEqual([]);
    // ...and a budget above the BYTE size takes it.
    expect(read(WIDE, { byteBudget: 400 }).parts).toHaveLength(1);
  });

  test("timestamps come off the blob's own clock, not the part row's column", () => {
    // The fixture puts those 50 ms apart precisely so this is observable: the
    // column is a copy the writer sets independently, and a tool row's column is
    // updated when the call RETURNS.
    const say = read().parts.find((p) => p.data?.text === "I'll read the store first.")!;
    expect(say.ts).toBe(new Date(1788163201100).toISOString()); // blob `time.start`
    expect(say.ts).not.toBe(new Date(1788163201050).toISOString()); // the column
    const tool = read().parts.find((p) => p.data?.tool === "read")!;
    expect(tool.ts).toBe(new Date(1788163201300).toISOString()); // `state.time.start`
    expect(tool.ts).not.toBe(new Date(1788163201250).toISOString());
    // A part with no clock of its own falls back to the column rather than
    // losing its place.
    const stepStart = read().parts.find((p) => p.type === "step-start")!;
    expect(stepStart.ts).toBe(new Date(1788163201000).toISOString());
  });

  test("a clockless part takes its MESSAGE's time, never the part row's column", () => {
    // The column is the poisoned one: on the live database 731 part rows share
    // a single bulk-migration value three weeks off the conversation they
    // belong to, and a user text part almost never carries a blob clock (431 of
    // 455). `m.time_created` is the same clock the read already ORDERS by.
    const parts = read(CLOCK).parts;
    const bulk = new Date(1790000000000).toISOString();
    const typed = parts.find((p) => p.data?.text === "Fix the clock")!;
    expect(typed.ts).toBe(new Date(1788163300000).toISOString());
    expect(typed.ts).not.toBe(bulk);
    const closing = parts.find((p) => p.data?.text === "Done.")!;
    expect(closing.ts).toBe(new Date(1788163330000).toISOString());
    expect(closing.ts).not.toBe(bulk);
    // ...and a part that HAS a clock of its own still outranks its message's:
    // an assistant turn's parts really are minutes apart inside one message.
    const say = parts.find((p) => p.data?.text === "Working on it.")!;
    expect(say.ts).toBe(new Date(1788163311000).toISOString());
    expect(say.ts).not.toBe(new Date(1788163310000).toISOString());
  });

  test("prompts of a bulk-clocked session are stamped in conversation order", () => {
    // What the wrong column costs a READER, not just a field: both prompts of
    // this session carry the same bulk value, so the drill-down showed two
    // prompts at one instant three weeks after the work they opened.
    const got = opencodePrompts(read(CLOCK));
    expect(got.prompts.map((p) => p.timestamp)).toEqual([
      new Date(1788163300000).toISOString(),
      new Date(1788163320000).toISOString(),
    ]);
  });
});

describe("opencodePrompts", () => {
  test("one prompt per user MESSAGE, with the turn's closing prose as its reply", () => {
    const got = opencodePrompts(read());
    expect(got.prompts).toHaveLength(2);
    expect(got.prompts[0]).toEqual({
      timestamp: new Date(1788163200000).toISOString(),
      text: "Wire the drill-down to opencode",
      kind: "prompt",
      truncated: false,
      // THE LAST prose of the turn, not the first. The turn says "I'll read the
      // store first." before it says this; a mapper that kept the first narration
      // would put that string here and still look right.
      reply: "Done - the reader is wired.",
      replyTruncated: false,
    });
    expect(got.byBytes).toBe(false);
    expect(got.byCount).toBe(false);
  });

  test("a subtask part is a COMMAND turn, rendered as typed", () => {
    const cmd = opencodePrompts(read()).prompts[1]!;
    // `/review`, not the expanded reviewer prompt the part also carries: the
    // Claude side renders a command turn as the user typed it.
    expect(cmd.kind).toBe("command");
    expect(cmd.text).toBe("/review");
    expect(cmd.text).not.toContain("code reviewer");
    // Nothing answered it in the fixture, so the reply is null rather than the
    // PREVIOUS turn's sign-off leaking forward.
    expect(cmd.reply).toBeNull();
  });

  test("several text parts of one message are ONE prompt", () => {
    const got = opencodePrompts(
      synthetic([
        part("user", "text", { text: "first block" }, "mA"),
        part("user", "text", { text: "second block" }, "mA"),
        part("user", "text", { text: "a later message" }, "mB"),
      ]),
    );
    expect(got.prompts.map((p) => p.text)).toEqual([
      "first block\n\nsecond block",
      "a later message",
    ]);
  });

  test("a user message with nothing typed produces no prompt at all", () => {
    // opencode files an attached image as a `file` part with no text. That is
    // not a typed prompt, and an empty row in the list would be worse than none.
    const got = opencodePrompts(
      synthetic([part("user", "file", { mime: "image/png", filename: "clip" }, "mA")]),
    );
    expect(got.prompts).toEqual([]);
  });

  test("a user message with nothing typed CLOSES the previous prompt's reply", () => {
    // The documented contract is "the LAST assistant text part before the NEXT
    // USER MESSAGE". A message that produces no prompt is still a user message,
    // so the prose after it answers something the reader never sees — captioning
    // the prompt above with it is a caption under the wrong picture. Live: 15
    // such messages across 11 sessions.
    const got = opencodePrompts(read(WINDOW));
    expect(got.prompts).toHaveLength(1);
    expect(got.prompts[0]!.text).toBe("What does the store do?");
    expect(got.prompts[0]!.reply).toBe("It writes usage rows.");
    expect(got.prompts[0]!.reply).not.toBe("Post-compaction narration nobody asked for.");
  });

  test("the same rule in process: a file-only message between two turns", () => {
    // The fixture shape, isolated — and with a SECOND prompt after it, so the
    // test also pins that the window reopens rather than staying shut.
    const got = opencodePrompts(
      synthetic([
        part("user", "text", { text: "first" }, "mA"),
        part("assistant", "text", { text: "answer to first" }, "mB"),
        part("user", "file", { filename: "clip.png" }, "mC"),
        part("assistant", "text", { text: "orphan narration" }, "mD"),
        part("user", "text", { text: "second" }, "mE"),
        part("assistant", "text", { text: "answer to second" }, "mF"),
      ]),
    );
    expect(got.prompts.map((p) => [p.text, p.reply])).toEqual([
      ["first", "answer to first"],
      ["second", "answer to second"],
    ]);
  });

  test("machine-injected user text is not a prompt, and closes the window", () => {
    // The Claude reader drops its own injections (`userPromptFromEntry` filters
    // compact summaries, collapsed `<`-leading text and `[Request interrupted…`).
    // opencode's injections are BRACKET-prefixed: `[BACKGROUND TASK COMPLETED]`,
    // `[search-mode]`, `[SYSTEM REMINDER …]`, `[hivemind …]` — 44 of 455 live
    // user text parts start with `[`, all 44 machine text.
    const got = opencodePrompts(read(INJECT));
    expect(got.prompts.some((p) => p.text.includes("BACKGROUND TASK COMPLETED"))).toBe(false);
    expect(got.prompts.some((p) => p.text.startsWith("["))).toBe(false);
    // ...and it closed the previous prompt's reply window, being a user message
    // like any other — the prose it triggered belongs to no served prompt.
    expect(got.prompts[0]!.reply).toBe("Shipped.");
    expect(got.prompts[0]!.reply).not.toBe("Reading the background results now.");
  });

  test("a skill expansion is served as the command the user typed", () => {
    // opencode puts the WHOLE skill body in the user text part and closes it
    // with its own `Base directory for this skill: …` footer; what follows the
    // footer is what the user typed. 24 live parts carry that footer, 6 with a
    // typed tail — one of them 20,598 characters of skill body headlining the
    // drill-down as the session's "Opening prompt".
    const got = opencodePrompts(read(INJECT));
    expect(got.prompts.map((p) => [p.kind, p.text])).toEqual([
      ["prompt", "Ship the reader"],
      ["command", "/create-pr og push og saa start ci"],
      ["command", "/commit"],
    ]);
    // Nothing of the expanded body survives into the list.
    expect(got.prompts.some((p) => p.text.includes("Step 0"))).toBe(false);
    expect(got.prompts.some((p) => p.text.includes("Base directory"))).toBe(false);
    // The turn that answered the command still hangs off it.
    expect(got.prompts[1]!.reply).toBe("Opened the PR.");
  });

  test("a long PASTED brief is still a prompt — length is not the signal", () => {
    // The guard against over-filtering, and it is a measurement rather than a
    // worry: the live corpus holds 20+ user texts over 2,500 characters that are
    // pasted reviewer/executor briefs, not expansions. Nothing but the two
    // structural markers may drop a prompt.
    const brief =
      "You are a code reviewer. Review pull request #310.\n\n## Rules\n" + "detail. ".repeat(600);
    const got = opencodePrompts(
      synthetic([
        part("user", "text", { text: brief }, "mA"),
        part("user", "text", { text: "# Create Pull Request\n\nbody, no footer" }, "mB"),
      ]),
    );
    expect(got.prompts.map((p) => p.kind)).toEqual(["prompt", "prompt"]);
    expect(got.prompts[0]!.text).toBe(brief);
    // A markdown heading is NOT a marker either: an expansion is recognised by
    // opencode's footer, never by looking like documentation.
    expect(got.prompts[1]!.text).toBe("# Create Pull Request\n\nbody, no footer");
  });

  /** opencode's expansion envelope, spelled exactly as `SKILL_FOOTER_RE` reads it. */
  const skillFooter = (base: string) =>
    `\nBase directory for this skill: ${base}\n` +
    "Relative paths in this skill (e.g., scripts/, references/) are relative to this base directory.\n";

  test("the typed tail follows the LAST footer, not the first", () => {
    // A prompt that QUOTES a skill file — pasted in for review — carries a
    // footer inside the quoted body as well as opencode's own at the end.
    // `exec` returns the FIRST match, so everything after the quoted footer,
    // second footer included, was served as "what the user typed" under the
    // QUOTED skill's name.
    const text =
      "Review this skill for me:\n\n# Quoted skill\n\nIts body." +
      skillFooter("/synthetic-home/.claude/skills/quoted") +
      "\n(end of the paste)\n\n# Review\n\nRun the review." +
      skillFooter("/synthetic-home/.claude/skills/review") +
      "and be strict about the empirical pass";
    expect(opencodeTypedTurn(text)).toEqual({
      kind: "command",
      text: "/review and be strict about the empirical pass",
    });
  });

  test("a base directory that basenames to `..` names no skill either", () => {
    // The guard enumerates the basenames that identify nothing — `/` and `.`
    // were in it, `..` was not, so such a footer served the turn as a command
    // called `/..` instead of falling through to the text as it stands.
    const text = "# body\n" + skillFooter("/synthetic-home/.claude/skills/..") + "the tail";
    expect(opencodeTypedTurn(text)).toEqual({ kind: "prompt", text });
  });

  test("prompt and reply are capped at their own limits, and say so", () => {
    const long = "p".repeat(PROMPT_TEXT_MAX + 10);
    const longReply = "r".repeat(REPLY_TEXT_MAX + 10);
    const got = opencodePrompts(
      synthetic([
        part("user", "text", { text: long }, "mA"),
        part("assistant", "text", { text: longReply }, "mB"),
      ]),
    );
    expect(got.prompts[0]!.text).toHaveLength(PROMPT_TEXT_MAX);
    expect(got.prompts[0]!.truncated).toBe(true);
    expect(got.prompts[0]!.reply).toHaveLength(REPLY_TEXT_MAX);
    expect(got.prompts[0]!.replyTruncated).toBe(true);
  });

  test("past PROMPT_LIST_MAX the NEWEST prompts win, and byCount says so", () => {
    const parts = [];
    for (let i = 0; i < PROMPT_LIST_MAX + 3; i++)
      parts.push(part("user", "text", { text: `prompt ${i}` }, `m${i}`));
    const got = opencodePrompts(synthetic(parts));
    expect(got.byCount).toBe(true);
    expect(got.prompts).toHaveLength(PROMPT_LIST_MAX);
    expect(got.prompts[got.prompts.length - 1]!.text).toBe(`prompt ${PROMPT_LIST_MAX + 2}`);
    expect(got.prompts[0]!.text).toBe("prompt 3");
  });

  test("a squeeze that cut a prompt's own message marks that prompt truncated", () => {
    // A byte squeeze stops the read at a PART, and a user message is several of
    // them. So the last prompt can come back with only the text that fitted —
    // and `truncated: false` beside it is a claim the read cannot support.
    const got = opencodePrompts({
      found: true,
      byBytes: true,
      parts: [part("user", "text", { text: "the half that fitted" }, "mA")],
    });
    expect(got.prompts[0]!.truncated).toBe(true);
  });

  test("...and a squeeze that landed AFTER the message leaves the prompt alone", () => {
    // The cut is always at the end of the parts, so the message at risk is the
    // one the LAST part belongs to. Here that is an assistant message: the
    // prompt above it was read whole, and flagging it would be a second lie.
    const got = opencodePrompts({
      found: true,
      byBytes: true,
      parts: [
        part("user", "text", { text: "read whole" }, "mA"),
        part("assistant", "text", { text: "answered" }, "mB"),
      ],
    });
    expect(got.prompts[0]!.truncated).toBe(false);
  });

  test("...nor one that ended on a LATER user message that typed nothing", () => {
    // The flag belongs to the message the read stopped INSIDE, and "the last
    // part has role user" is not that test. Two shapes end a squeeze on a user
    // part of a message that produces no prompt at all — a machine-injected
    // bracket block, and a file attachment — and in both the prompt that got
    // flagged was an EARLIER one that was read whole.
    const parts = (last: OpencodeSessionRead["parts"][number]) => [
      part("user", "text", { text: "read whole" }, "mA"),
      part("assistant", "text", { text: "answered" }, "mB"),
      last,
    ];
    const injected = opencodePrompts({
      found: true,
      byBytes: true,
      parts: parts(part("user", "text", { text: "[BACKGROUND TASK COMPLETED] finder 2" }, "mC")),
    });
    expect(injected.prompts.map((p) => p.text)).toEqual(["read whole"]);
    expect(injected.prompts[0]!.truncated).toBe(false);

    const attached = opencodePrompts({
      found: true,
      byBytes: true,
      parts: parts(part("user", "file", { filename: "spec.pdf" }, "mC")),
    });
    expect(attached.prompts.map((p) => p.text)).toEqual(["read whole"]);
    expect(attached.prompts[0]!.truncated).toBe(false);
  });

  test("...and a squeeze inside the prompt's OWN multi-part message still flags it", () => {
    // The other direction, so the fix above cannot be "never flag anything": the
    // read stopped after a part of the very message that produced the prompt, so
    // the text really is partial.
    const got = opencodePrompts({
      found: true,
      byBytes: true,
      parts: [
        part("user", "text", { text: "first half" }, "mA"),
        part("user", "file", { filename: "attached.png" }, "mA"),
      ],
    });
    expect(got.prompts.map((p) => p.text)).toEqual(["first half"]);
    expect(got.prompts[0]!.truncated).toBe(true);
  });

  test("`byBytes` rides through from the read", () => {
    const got = opencodePrompts({ ...read(), byBytes: true });
    expect(got.byBytes).toBe(true);
  });
});

describe("opencodeToolCounts", () => {
  test("one entry per tool name, and the object has no prototype", () => {
    const counts = opencodeToolCounts(read());
    expect({ ...counts }).toEqual({ read: 1, bash: 1, edit: 1, grep: 1 });
    expect(Object.getPrototypeOf(counts)).toBeNull();
  });

  test("only the ASSISTANT's tool parts count — the feed's rule, applied once", () => {
    // `/api/session-tools` and the agent sheet's own `toolCounts` must not be
    // able to disagree about the same session. 0 live rows carry a tool part
    // under `role: user` today, which is exactly when a divergence is cheap to
    // remove and impossible to notice.
    const r = synthetic([
      part("assistant", "tool", { tool: "bash", state: { status: "completed" } }, "mA"),
      part("user", "tool", { tool: "read", state: { status: "completed" } }, "mB"),
    ]);
    expect({ ...opencodeToolCounts(r) }).toEqual({ bash: 1 });
    expect({ ...opencodeMainFeed(r).toolCounts }).toEqual({ ...opencodeToolCounts(r) });
  });

  test("a tool named `__proto__` lands as an own key", () => {
    const counts = opencodeToolCounts(
      synthetic([part("assistant", "tool", { tool: "__proto__", state: { status: "completed" } })]),
    );
    expect(Object.keys(counts)).toEqual(["__proto__"]);
    expect(({} as any).polluted).toBeUndefined();
  });
});

describe("opencodeToolSummary", () => {
  // The table exists because opencode spells every tool name and input key
  // differently from Claude, so `toolSummary`'s cases would ALL miss and every
  // step would render 90 characters of JSON.
  test("each case reads as a line, not as JSON", () => {
    expect(opencodeToolSummary("bash", { command: "ls", description: "List it" })).toBe("List it");
    expect(opencodeToolSummary("bash", { command: "ls -la\nsecond line" })).toBe("ls -la");
    expect(opencodeToolSummary("read", { filePath: "/repo/example/src/store.ts" })).toBe("store.ts");
    expect(opencodeToolSummary("read", { filePath: "/repo/a.ts", offset: 40 })).toBe("a.ts @40");
    expect(opencodeToolSummary("edit", { filePath: "/repo/example/x.ts" })).toBe("x.ts");
    expect(opencodeToolSummary("write", { filePath: "/repo/example/y.ts" })).toBe("y.ts");
    expect(opencodeToolSummary("grep", { pattern: "TODO", path: "/repo/example" })).toBe(
      "/TODO/ example",
    );
    expect(opencodeToolSummary("glob", { pattern: "**/*.ts" })).toBe("**/*.ts");
    expect(opencodeToolSummary("task", { description: "Explore the repo" })).toBe(
      "Explore the repo",
    );
    expect(opencodeToolSummary("webfetch", { url: "https://example.test/x" })).toBe(
      "https://example.test/x",
    );
    expect(opencodeToolSummary("todowrite", { todos: [1, 2, 3] })).toBe("3 items");
    // 56 live calls — over the 30-call bar the table's own comment sets, and the
    // only tool over it without a case. Its input is a list of question objects,
    // so the default branch rendered 90 characters of nested JSON.
    expect(
      opencodeToolSummary("question", {
        questions: [{ header: "Jira-nummer", question: "Which prefix?", options: [] }],
      }),
    ).toBe("Jira-nummer");
    expect(opencodeToolSummary("question", { questions: [{ question: "Squash merge?" }] })).toBe(
      "Squash merge?",
    );
    expect(
      opencodeToolSummary("question", { questions: [{ header: "A" }, { header: "B" }] }),
    ).toBe("A (+1 more)");
  });

  test("a case with a missing input key renders nothing, never `undefined`", () => {
    // `grep` interpolated its pattern straight into a regex-looking string, so a
    // call recorded without one printed the literal line `/undefined/` into the
    // sheet. An errored part can carry `state` with no `input` at all.
    expect(opencodeToolSummary("grep", {})).toBe("");
    expect(opencodeToolSummary("grep", { path: "/repo/example/src" })).toBe("src");
    expect(opencodeToolSummary("question", {})).toBe("");
  });

  test("an unknown tool falls back to capped JSON, never to an empty line", () => {
    expect(opencodeToolSummary("some_mcp_tool", { a: 1 })).toBe('{"a":1}');
    const long = opencodeToolSummary("some_mcp_tool", { a: "z".repeat(400) });
    expect(long).toHaveLength(91);
    expect(long.endsWith("…")).toBe(true);
    // A call with no recorded input at all — reachable: an errored part can
    // carry `state` without `state.input`. `{}` is the honest render; the one
    // thing it must not be is the string "undefined" printed into the sheet.
    expect(opencodeToolSummary("some_mcp_tool", undefined)).toBe("{}");
    expect(opencodeToolSummary("some_mcp_tool", null)).toBe("{}");
  });
});

describe("opencodeMainFeed", () => {
  test("prose and tool calls become steps; turn boundaries and reasoning do not", () => {
    const feed = opencodeMainFeed(read());
    expect(feed.steps.map((s) => s.kind)).toEqual([
      "say",
      "tool",
      "tool",
      "tool",
      "tool",
      "say",
    ]);
    // `step-start` and `step-finish` are API-turn boundaries and would render as
    // two blank rows; `reasoning` is counted and never rendered, exactly as the
    // Claude feed serves `thinkTurns` and no thinking prose.
    expect(feed.thinkTurns).toBe(1);
    expect(feed.steps.some((s) => s.kind === "say" && !s.text)).toBe(false);
    expect(feed.available).toBe(true);
    expect(feed.reason).toBeUndefined();
  });

  test("a tool step carries its summary, input, output, duration and path", () => {
    const step = opencodeMainFeed(read()).steps[1]!;
    expect(step.tool).toBe("read");
    expect(step.summary).toBe("store.ts");
    expect(step.input).toContain('"filePath": "/repo/example/src/store.ts"');
    expect(step.out).toBe("1: export class SqliteStore {}");
    expect(step.outChars).toBe("1: export class SqliteStore {}".length);
    // 1788163201325 - 1788163201300.
    expect(step.durMs).toBe(25);
    expect(step.err).toBeUndefined();
  });

  test("an errored call is flagged, and its ERROR is what lands in `out`", () => {
    const step = opencodeMainFeed(read()).steps.find((s) => s.tool === "grep")!;
    expect(step.err).toBe(true);
    // opencode puts an error in `state.error` and leaves `state.output` unset;
    // reading only `output` would show the reader a blank result for exactly the
    // steps they most want to read.
    expect(step.out).toBe("Tool execution aborted");
    expect(opencodeMainFeed(read()).errors).toBe(1);
  });

  test("files are rolled up per path and shortened by their common directory", () => {
    const feed = opencodeMainFeed(read());
    // ONE row for store.ts, read once and edited once — not two rows.
    expect(feed.files).toEqual([{ path: "store.ts", reads: 1, edits: 1, writes: 0 }]);
    expect(feed.filesPrefix).toBe("/repo/example/src/");
    // ...and the step paths were cut by the SAME prefix, or the sheet would
    // print a path the header says is already stripped.
    expect(feed.steps.filter((s) => s.path).map((s) => s.path)).toEqual([
      "store.ts",
      "store.ts",
    ]);
  });

  test("`result` is the last prose, and the read reports itself as complete", () => {
    const feed = opencodeMainFeed(read());
    expect(feed.result).toBe("Done - the reader is wired.");
    expect(feed.resultTruncated).toBe(false);
    expect(feed.truncation).toEqual({ byBytes: false });
    expect(feed.filesMissing).toBe(0);
    // NOT 0: the client reads `filesRead: 0` as "the transcript is gone" and
    // paints `file-missing` over a feed that read perfectly.
    expect(feed.filesRead).toBe(1);
  });

  test("a session with no parts is an empty feed with a reason, not a failure", () => {
    const feed = opencodeMainFeed(synthetic([]));
    expect(feed.available).toBe(true);
    expect(feed.reason).toBe("no-main-loop-lines-in-transcript");
    expect(feed.steps).toEqual([]);
    expect(feed.result).toBeNull();
  });

  test("a feed squeezed down to nothing reports the SQUEEZE, not an absence", () => {
    // "Every line belongs to a delegated agent" and "the budget ran out before
    // the first step" are different facts, and the client renders the first as a
    // sentence about the session rather than about the read.
    const feed = opencodeMainFeed({ found: true, parts: [], byBytes: true });
    expect(feed.reason).toBe("file-too-large");
    expect(feed.truncation).toEqual({ byBytes: true });
    expect(feed.available).toBe(true);
  });

  test("`skipPreviews` builds every step and serializes no preview", () => {
    const feed = opencodeMainFeed(read(), { skipPreviews: true });
    expect(feed.steps).toHaveLength(6);
    expect(feed.steps.every((s) => s.text === undefined && s.input === undefined)).toBe(true);
    // The skeleton survives — this mode still answers `toolCounts` and `result`.
    expect({ ...feed.toolCounts }).toEqual({ read: 1, bash: 1, edit: 1, grep: 1 });
    expect(feed.result).toBe("Done - the reader is wired.");
    expect(feed.steps[1]!.summary).toBe("store.ts");
  });

  test("the text budget LATCHES: a short preview AFTER a refused one is refused too", () => {
    // The property, spelled so the test can fail for it: testing each step on
    // its own is non-monotonic — previews would REAPPEAR below a feed that
    // already said it had run out, and the reader could not tell a step with
    // nothing to show from one that could not afford to show it.
    const feed = opencodeMainFeed(
      synthetic([
        part("assistant", "text", { text: "a".repeat(20) }, "mA"),
        part("assistant", "text", { text: "b".repeat(50) }, "mA"),
        part("assistant", "text", { text: "cc" }, "mA"),
      ]),
      { textBudget: 30 },
    );
    expect(feed.textOmitted).toBe(true);
    expect(feed.steps[0]!.text).toBe("a".repeat(20));
    // 20 + 50 does not fit, so this one is refused and the budget latches...
    expect(feed.steps[1]!.text).toBeUndefined();
    // ...and this two-character preview, which 20 + 2 would have fitted, is
    // refused BECAUSE of the latch and not because of arithmetic.
    expect(feed.steps[2]!.text).toBeUndefined();
    // Skeletons survive the squeeze, which is what keeps the feed readable.
    expect(feed.steps.map((s) => s.textChars)).toEqual([20, 50, 2]);
  });

  test("a squeezed feed keeps every tool step's skeleton", () => {
    const feed = opencodeMainFeed(read(), { textBudget: 30 });
    expect(feed.textOmitted).toBe(true);
    expect(feed.steps[1]!.tool).toBe("read");
    expect(feed.steps[1]!.summary).toBe("store.ts");
    expect(feed.steps[1]!.outChars).toBe(30);
    expect(feed.steps[1]!.durMs).toBe(25);
    expect(feed.steps[1]!.out).toBeUndefined();
    expect(feed.steps[1]!.input).toBeUndefined();
  });

  test("`fullStep` returns ONE step uncapped and pays for no other preview", () => {
    const wide = "w".repeat(2_000);
    const parts = [
      part("assistant", "text", { text: "narration" }, "mA"),
      part("assistant", "tool", {
        tool: "bash",
        state: { status: "completed", input: { command: "x" }, output: wide },
      }, "mA"),
    ];
    const feed = opencodeMainFeed(synthetic(parts), { fullStep: 1 });
    // Uncapped: the list would have cut this to 600 chars plus a banner.
    expect(feed.steps[1]!.out).toBe(wide);
    expect(feed.steps[1]!.out).toHaveLength(2_000);
    // ...and the other step was still BUILT — the index a client read off the
    // list has to be the index it can ask for — but carries no preview.
    expect(feed.steps).toHaveLength(2);
    expect(feed.steps[0]!.kind).toBe("say");
    expect(feed.steps[0]!.text).toBeUndefined();
    expect(feed.steps[0]!.textChars).toBe("narration".length);
  });

  test("a squeezed read is reported through `truncation.byBytes`", () => {
    const feed = opencodeMainFeed(read(ROOT, { byteBudget: 200 }));
    expect(feed.truncation).toEqual({ byBytes: true });
    // Still available — a PREFIX of the session is a partial answer, not a
    // failed one, and the client keeps the steps it has.
    expect(feed.available).toBe(true);
  });
});

describe("opencodeHandoff", () => {
  const NEWEST = "Resume the opencode handoff reader at phase 2.\n\nRead /repo/example/plan.md first.";
  const say = (id: string, messageId: string, text: string, ts = "2026-08-31T00:00:00.000Z") => ({
    id,
    messageId,
    role: "assistant" as const,
    type: "text",
    ts,
    data: { type: "text", text },
  });

  test("the newest assistant message with a fence wins", () => {
    const got = opencodeHandoff(readOpencodeHandoffParts(ocPath, HANDOFF));
    expect(got).toEqual({ text: NEWEST, timestamp: new Date(1788163632000).toISOString() });
  });

  test("the targeted read returns only the candidate messages' text parts", () => {
    const targeted = readOpencodeHandoffParts(ocPath, HANDOFF);
    expect(targeted.found).toBe(true);
    expect(targeted.byBytes).toBe(false);
    // Text parts of every message with a prefilter hit — h02, h04 (both), h05's
    // quotation, h06's user paste (role is filtered in `opencodeHandoff`). The
    // tool parts, h04's malformed part, h07/h08's compaction summaries and h09
    // (malformed message data, so no role) are not returned.
    expect(targeted.parts.map((p) => p.id)).toEqual([
      "prt_hndp02oldfencexxxxxxxxxxxx",
      "prt_hndp04saytextxxxxxxxxxxxxx",
      "prt_hndp06fencexxxxxxxxxxxxxxx",
      "prt_hndp07quotexxxxxxxxxxxxxxx",
      "prt_hndp09userpastexxxxxxxxxxx",
    ]);
    expect(readOpencodeHandoffParts(ocPath, "ses_nosuchsessionxxxxxxxxxxxxx").found).toBe(false);
  });

  test("a fence split across two text parts of ONE message is still read", () => {
    const got = opencodeHandoff(
      synthetic([say("p1", "m1", "```handoff\nfirst half"), say("p2", "m1", "second half\n```")]),
    );
    expect(got.text).toBe("first half\nsecond half");
  });

  test("a session that printed no fence has no handoff", () => {
    expect(opencodeHandoff(readOpencodeHandoffParts(ocPath, ROOT))).toEqual({
      text: null,
      timestamp: null,
    });
  });
});
