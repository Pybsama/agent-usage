// THE `handoff` FENCE: the contract with the `checkpoint-handoff` skill, from
// the string parser out to the endpoint.
//
// Every test here is about ONE risk, and it is not "does a fence parse". It is
// that this feature's own documentation QUOTES the thing it looks for — the
// skill file, the brief that commissioned it, this comment — so a scanner that
// pattern-matches the info string mints handoffs out of prose ABOUT handoffs.
// That is the round-6 gate-marker lesson, and the defence is structural: the
// fence state machine, the closing-fence requirement, and the placeholder
// refusal. The quotation cases below are therefore the point of the file, not
// its edge cases.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store";
import { UsageScanner } from "../src/scan";
import { startServer, type RunningServer } from "../src/server";
import { HANDOFF_RUN_PREFIX_CHARS } from "../src/store";
import {
  collectSessionHandoff,
  extractHandoffFence,
  HANDOFF_FENCE_PREFILTER,
  HANDOFF_INFO_STRING,
} from "../src/transcripts";

const SESSION = "handoff-sess";
const ROOT = "/Users/rune/source/private/torrent-manager";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-usage-handoff-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The fence, assembled from the constant so the test cannot drift off it. */
const fence = (body: string) => "```" + HANDOFF_INFO_STRING + "\n" + body + "\n```";

describe("extractHandoffFence", () => {
  test("the plain case: the inner text comes back verbatim", () => {
    expect(extractHandoffFence(fence("Continue the round-7 work."))).toBe(
      "Continue the round-7 work.",
    );
  });

  // Formatting fidelity is the whole reason the panel exists — a prompt that
  // comes back reflowed is worse than no panel. Tabs, blank lines, trailing
  // spaces on a line and leading indent all survive; only the fence's own line
  // boundaries are consumed.
  test("tabs, blank lines, indent and trailing spaces all survive", () => {
    const body = "Line one  \n\n\tindented\twith\ttabs\n  two spaces in";
    expect(extractHandoffFence(fence(body))).toBe(body);
  });

  test("prose either side of the fence is not part of it", () => {
    const msg = "Here is the resume prompt:\n\n" + fence("the prompt") + "\n\nCopy it from the panel.";
    expect(extractHandoffFence(msg)).toBe("the prompt");
  });

  // THE QUOTATION TRAP, in the exact shape the skill file writes it: a
  // ```handoff block nested inside a ````markdown block. The state machine sees
  // the ```` opener first, so the ``` line inside it is CONTENT and never an
  // opener — which is why this is a structural refusal and not a heuristic.
  test("a fence quoted inside a four-backtick block mints nothing", () => {
    const quoted = "````markdown\n" + fence("<resume prompt>") + "\n````";
    expect(extractHandoffFence(quoted)).toBeNull();
    // ...and the same with a real-looking body, which is what a session
    // discussing this feature would write.
    const quotedReal = "````markdown\n" + fence("Continue the work.") + "\n````";
    expect(extractHandoffFence(quotedReal)).toBeNull();
  });

  test("a fence quoted inside a tilde block mints nothing", () => {
    expect(extractHandoffFence("~~~markdown\n" + fence("Continue.") + "\n~~~")).toBeNull();
  });

  // The skill's own placeholder. A message reproducing the documentation at TOP
  // level (no outer fence) has still stated no prompt.
  test("the skill's <resume prompt> placeholder is refused", () => {
    expect(extractHandoffFence(fence("<resume prompt>"))).toBeNull();
  });

  test("an empty or whitespace-only fence is refused", () => {
    expect(extractHandoffFence(fence(""))).toBeNull();
    expect(extractHandoffFence(fence("   \n\t"))).toBeNull();
  });

  // An opener with no closer cannot swallow the rest of a message. The skill
  // always emits the closing line; failing closed here is the safe direction.
  test("an unclosed fence is refused", () => {
    expect(extractHandoffFence("```handoff\nthe prompt, and then nothing")).toBeNull();
  });

  // ACCEPTED, NOT FIXED, and pinned here so it stays a decision: a FOREIGN
  // unclosed fence above a real handoff swallows it. The ```handoff line carries
  // an info string so it cannot close the ```js block, and the handoff's own
  // closer closes that instead. Every fix is a second pass that ignores fence
  // state, and a pass that ignores fence state is the quotation trap coming
  // back in — so this fails silently and on purpose.
  test("a foreign unclosed fence above a handoff swallows it (accepted)", () => {
    expect(extractHandoffFence("```js\nconst x = 1\n\n```handoff\nreal prompt\n```")).toBeNull();
  });

  test("a fence with a different info string is not a handoff", () => {
    expect(extractHandoffFence("```handoff-prompt\nnope\n```")).toBeNull();
    expect(extractHandoffFence("```bash\nnope\n```")).toBeNull();
    expect(extractHandoffFence("```\nnope\n```")).toBeNull();
  });

  // LAST fence wins inside a message, mirroring the newest-wins rule the
  // session-level scan holds: a message that shows an example before printing
  // the real thing ends with the real thing.
  test("the last handoff fence in a message wins", () => {
    expect(extractHandoffFence(fence("older") + "\n\nthen:\n\n" + fence("newer"))).toBe("newer");
  });

  test("other fenced blocks between two handoff fences do not confuse the state", () => {
    const msg = fence("first") + "\n```bash\nmake test\n```\n" + fence("second");
    expect(extractHandoffFence(msg)).toBe("second");
  });

  // CommonMark: up to three spaces of indent still opens a fence, and a closer
  // may be longer than its opener. The body is de-indented by the OPENER'S
  // indent — CommonMark's own rule, and the thing that keeps a handoff printed
  // inside a list item from copying out shifted two columns.
  test("an indented fence and an over-long closer are still a fence", () => {
    expect(extractHandoffFence("   ```handoff\n   body\n   `````")).toBe("body");
  });

  test("de-indent never cuts into a line indented less than its opener", () => {
    // Opener at 3, body at 1: only the one space it actually has comes off.
    expect(extractHandoffFence("   ```handoff\n a\n     b\n   ```")).toBe("a\n  b");
  });

  test("a tab in the body is content, never indent", () => {
    expect(extractHandoffFence("  ```handoff\n\tkeep\n  ```")).toBe("\tkeep");
  });

  // THE TILDE INFO-STRING HOLE. A tilde fence MAY carry a backtick in its info
  // string where a backtick fence may not. Sharing one info-string class made
  // this opener fail to match at all — so it never opened, and the ```handoff
  // it was quoting was read as a top-level opener. A quotation minting a
  // handoff is the exact failure the state machine exists to prevent.
  test("a tilde fence whose info string holds a backtick still quotes", () => {
    const quoted = "~~~ text with `code`\n" + fence("LEAKED") + "\n~~~";
    expect(extractHandoffFence(quoted)).toBeNull();
  });

  test("CRLF line endings do not break the fence lines", () => {
    expect(extractHandoffFence("```handoff\r\nthe prompt\r\n```\r\n")).toBe("the prompt\r");
  });

  // THE PREFILTER IS A SUPERSET. Both arms skip any line or message without
  // `HANDOFF_FENCE_PREFILTER` before this function sees it, so an opener this
  // function takes and the prefilter rejects would extract in a unit test and
  // never in production.
  test("it accepts only openers that pass the prefilter", () => {
    const msg = (opener: string) => opener + "\nthe prompt\n" + (opener.includes("~") ? "~~~~" : "````");
    // Trailing whitespace after the info string is trimmed, Unicode included,
    // as it always was; the line still contains the prefilter.
    const accepted = ["```handoff", "````handoff", "   ```handoff", "```handoff  ", "```handoff\u000b", "```handoff\u3000"];
    const rejected = ["``` handoff", "```\thandoff", "~~~handoff", "~~~ handoff"];
    expect(accepted.map((o) => msg(o).includes(HANDOFF_FENCE_PREFILTER))).toEqual(accepted.map(() => true));
    expect(accepted.map((o) => extractHandoffFence(msg(o)))).toEqual(accepted.map(() => "the prompt"));
    expect(rejected.map((o) => msg(o).includes(HANDOFF_FENCE_PREFILTER))).toEqual(rejected.map(() => false));
    expect(rejected.map((o) => extractHandoffFence(msg(o)))).toEqual(rejected.map(() => null));
  });
});

/** One assistant prose entry, as the transcript writes them. */
const said = (
  text: string,
  over: Record<string, unknown> = {},
): string =>
  JSON.stringify({
    type: "assistant",
    sessionId: SESSION,
    uuid: `u-${Math.abs(hash(text))}`,
    timestamp: "2026-08-25T10:00:00.000Z",
    cwd: ROOT,
    requestId: `req-${Math.abs(hash(text))}`,
    message: {
      id: `msg-${Math.abs(hash(text))}`,
      role: "assistant",
      model: "claude-opus-4-8",
      content: [{ type: "text", text }],
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
    ...over,
  });

function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return h;
}

/** Write a transcript into the temp dir and return its absolute path. */
function transcript(name: string, lines: string[]): string {
  const path = join(dir, name);
  writeFileSync(path, lines.join("\n") + "\n");
  return path;
}

describe("collectSessionHandoff", () => {
  test("finds the fence, and reports the entry's timestamp", async () => {
    const f = transcript("one.jsonl", [said("no fence here"), said(fence("the prompt"))]);
    const got = await collectSessionHandoff([f], SESSION);
    expect(got.text).toBe("the prompt");
    expect(got.timestamp).toBe("2026-08-25T10:00:00.000Z");
    expect(got.truncated).toBe(false);
    expect(got.filesRead).toBe(1);
  });

  // Tail-first is the DEFINITION of "newest wins", not an optimisation: the
  // scan walks the window backwards and stops at the first acceptance.
  test("the newest fence in the file wins", async () => {
    const f = transcript("newest.jsonl", [
      said(fence("older handoff")),
      said("some work in between"),
      said(fence("newest handoff")),
    ]);
    expect((await collectSessionHandoff([f], SESSION)).text).toBe("newest handoff");
  });

  // A fork replays its parent's lines verbatim, sessionId included. The
  // parent's handoff is the parent's.
  test("another session's fence in the same file is ignored", async () => {
    const f = transcript("replayed.jsonl", [
      said(fence("ours")),
      said(fence("theirs"), { sessionId: "some-other-session" }),
    ]);
    expect((await collectSessionHandoff([f], SESSION)).text).toBe("ours");
  });

  test("a subagent's fence is not the session's handoff", async () => {
    const f = transcript("sidechain.jsonl", [said(fence("subagent said this"), { isSidechain: true })]);
    const got = await collectSessionHandoff([f], SESSION);
    expect(got.text).toBeNull();
    expect(got.truncated).toBe(false);
  });

  test("a harness meta turn is not the session's handoff", async () => {
    const f = transcript("meta.jsonl", [said(fence("injected"), { isMeta: true })]);
    expect((await collectSessionHandoff([f], SESSION)).text).toBeNull();
  });

  test("a user turn quoting the fence mints nothing", async () => {
    const f = transcript("user.jsonl", [
      JSON.stringify({
        type: "user",
        sessionId: SESSION,
        uuid: "uq",
        timestamp: "2026-08-25T09:00:00.000Z",
        message: { role: "user", content: "print it like this:\n" + fence("do the thing") },
      }),
    ]);
    expect((await collectSessionHandoff([f], SESSION)).text).toBeNull();
  });

  // Files come back newest-first (`ORDER BY lastTs DESC`), and a resumed
  // session's newer file must answer before its parent's.
  test("the newest FILE answers first", async () => {
    const newer = transcript("newer.jsonl", [said(fence("from the newer file"))]);
    const older = transcript("older.jsonl", [said(fence("from the older file"))]);
    expect((await collectSessionHandoff([newer, older], SESSION)).text).toBe(
      "from the newer file",
    );
  });

  test("an older file answers when the newest states none", async () => {
    const newer = transcript("newer2.jsonl", [said("just work, no checkpoint")]);
    const older = transcript("older2.jsonl", [said(fence("from the older file"))]);
    expect((await collectSessionHandoff([newer, older], SESSION)).text).toBe(
      "from the older file",
    );
  });

  // "No handoff in the tail we could afford" is not "no handoff" — the reason
  // the endpoint answers is different, and the flag is what carries it.
  test("a window that never reached byte 0 reports truncated, not absent", async () => {
    const f = transcript("deep.jsonl", [said(fence("buried")), ...Array.from({ length: 40 }, (_, i) => said(`filler ${i}`))]);
    const got = await collectSessionHandoff([f], SESSION, { ladder: [200] });
    expect(got.text).toBeNull();
    expect(got.truncated).toBe(true);
  });

  // A rung is a window of KEPT bytes: api-request lines after the fence fill
  // the raw 1000-byte window, but what is kept behind the fence fits in it.
  test("api-request lines behind the fence do not push it out of the rung", async () => {
    const api = (i: number) => JSON.stringify({ type: "api-request", sessionId: SESSION, id: `r${i}`, pad: "x".repeat(100) });
    const f = transcript("api-tail.jsonl", [
      said("older prose that pushes the fence off byte 0"),
      said(fence("past the api lines")),
      ...Array.from({ length: 8 }, (_, i) => api(i)),
      said("ok"),
    ]);
    const got = await collectSessionHandoff([f], SESSION, { ladder: [1000] });
    expect(got.text).toBe("past the api lines");
    expect(got.truncated).toBe(false);
  });

  test("the ladder widens until it reaches the fence", async () => {
    const f = transcript("deep2.jsonl", [said(fence("buried")), ...Array.from({ length: 40 }, (_, i) => said(`filler ${i}`))]);
    const got = await collectSessionHandoff([f], SESSION, { ladder: [200, 1 << 20] });
    expect(got.text).toBe("buried");
    expect(got.truncated).toBe(false);
  });

  // MISSING IS NOT READ-AND-EMPTY. `tailScan` answers a missing file with
  // `wholeFile: true` — correct for a retry ladder, wrong for this counter — so
  // existence is probed separately. The endpoint's `reason` turns on it: an
  // aged-out transcript must say `file-missing`, not "this session printed no
  // handoff". It also raises `truncated`, because a file nobody could open is
  // the strongest form of "something we did not see".
  test("a missing file is counted as missing, never thrown", async () => {
    const got = await collectSessionHandoff([join(dir, "not-here.jsonl")], SESSION);
    expect(got.text).toBeNull();
    expect(got.truncated).toBe(true);
    expect(got.filesRead).toBe(0);
    expect(got.filesMissing).toBe(1);
  });

  // THE STALE-HANDOFF REGRESSION. `truncated` used to be cleared on any hit, so
  // a newest file whose window could not reach its head returned the PARENT
  // file's older checkpoint stamped as complete — a previous phase's resume
  // prompt offered as the current one, which is the failure this whole feature
  // exists to prevent.
  test("a hit from an older file stays flagged when a newer one was cut short", async () => {
    const filler = Array.from({ length: 60 }, (_, i) => said(`filler ${i}`));
    const newer = transcript("stale-new.jsonl", [said(fence("NEWER, unreachable")), ...filler]);
    const older = transcript("stale-old.jsonl", [said(fence("older checkpoint"))]);
    const got = await collectSessionHandoff([newer, older], SESSION, { ladder: [2000] });
    expect(got.text).toBe("older checkpoint");
    expect(got.truncated).toBe(true);
  });

  // ...and the same doubt from the other direction: a newer file we could not
  // open at all is the strongest form of "something newer was not seen".
  test("a hit stays flagged when a newer file was missing", async () => {
    const older = transcript("stale-old2.jsonl", [said(fence("older checkpoint"))]);
    const got = await collectSessionHandoff([join(dir, "gone-newer.jsonl"), older], SESSION);
    expect(got.text).toBe("older checkpoint");
    expect(got.truncated).toBe(true);
    expect(got.filesMissing).toBe(1);
  });

  // A complete read must NOT raise the doubt — the flag is only useful if it
  // means something.
  test("a hit with every newer file read in full is not flagged", async () => {
    const newer = transcript("clean-new.jsonl", [said("no checkpoint here")]);
    const older = transcript("clean-old.jsonl", [said(fence("the checkpoint"))]);
    const got = await collectSessionHandoff([newer, older], SESSION);
    expect(got.text).toBe("the checkpoint");
    expect(got.truncated).toBe(false);
  });

  test("a missing newest file does not stop an older one from answering", async () => {
    const older = transcript("older3.jsonl", [said(fence("still here"))]);
    const got = await collectSessionHandoff([join(dir, "gone.jsonl"), older], SESSION);
    expect(got.text).toBe("still here");
    expect(got.filesMissing).toBe(1);
    expect(got.filesRead).toBe(1);
  });
});

describe("/api/session-handoff", () => {
  let store: SqliteStore;
  let running: RunningServer;
  let base: string;
  let srvDir: string;

  beforeAll(async () => {
    srvDir = mkdtempSync(join(tmpdir(), "claude-usage-handoff-srv-"));
    const projects = join(srvDir, "projects");
    const proj = join(projects, "-Users-rune-source-private-torrent-manager");
    mkdirSync(proj, { recursive: true });
    writeFileSync(
      join(proj, `${SESSION}.jsonl`),
      [said("working on it"), said("done.\n\n" + fence("Continue the round-7 work.\n\n\tstep one"))].join("\n") + "\n",
    );
    writeFileSync(
      join(proj, "quiet-sess.jsonl"),
      [said("no checkpoint here", { sessionId: "quiet-sess" })].join("\n") + "\n",
    );
    // Two sessions that PASTED the handoff as their prompt (one with an edited
    // tail and a stray leading newline — the opening is what matches), one
    // that typed something else, and the printing session itself quoting it.
    for (const [sid, ts, text] of [
      ["runner-late", "2026-08-26T09:00:00.000Z", "Continue the round-7 work.\n\n\tstep one\n\nAlso: skip PR 2."],
      ["runner-early", "2026-08-25T12:00:00.000Z", "\nContinue the round-7 work.\n\n\tstep one"],
      ["other-sess", "2026-08-25T13:00:00.000Z", "Continue the round-8 work.\n\n\tstep one"],
      [SESSION, "2026-08-25T14:00:00.000Z", "Continue the round-7 work.\n\n\tstep one"],
      // Same opening, typed BEFORE the fence was printed (10:00): a run cannot
      // predate its handoff, so this is an earlier handoff's paste, not ours.
      ["runner-before", "2026-08-25T09:30:00.000Z", "Continue the round-7 work.\n\n\tstep one"],
    ] as const) {
      writeFileSync(
        join(proj, `${sid}-run.jsonl`),
        JSON.stringify({
          type: "user",
          sessionId: sid,
          uuid: `up-${sid}`,
          timestamp: ts,
          cwd: ROOT,
          message: { role: "user", content: text },
        }) + "\n",
      );
    }
    store = new SqliteStore(join(srvDir, "srv.db"), { host: "test-host" });
    const scanner = new UsageScanner({
      isProjectRoot: (p) => p === ROOT,
      cursors: store,
      rows: store,
      links: store,
      tags: store,
      text: store,
    });
    scanner.scan([projects]);
    running = await startServer({
      heartbeatPath: null,
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(srvDir, "no-ratelimits"),
    });
    base = `http://127.0.0.1:${running.port}`;
  });

  afterAll(() => {
    running.stop();
    store.close();
    rmSync(srvDir, { recursive: true, force: true });
  });

  const get = async (path: string) => {
    const r = await fetch(base + path);
    return { status: r.status, body: (await r.json()) as any };
  };

  // Same status contract as `/api/session-prompts`, which is the point of
  // giving this its own endpoint rather than a field on `/api/session`.
  test("no id is a 400", async () => {
    const r = await get("/api/session-handoff");
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("id is required");
  });

  test("an unknown session is a 404", async () => {
    const r = await get("/api/session-handoff?id=nope");
    expect(r.status).toBe(404);
    expect(r.body.error).toBe("session not found");
  });

  test("the fence comes back verbatim, tabs and blank line included", async () => {
    const r = await get("/api/session-handoff?id=" + SESSION);
    expect(r.status).toBe(200);
    expect(r.body.available).toBe(true);
    expect(r.body.handoff).toBe("Continue the round-7 work.\n\n\tstep one");
    expect(r.body.reason).toBeUndefined();
    // A complete read says so on the SUCCESS branch too — that is what lets the
    // panel keep quiet instead of warning on every handoff.
    expect(r.body.truncation).toEqual({ byBytes: false });
    expect(r.body.filesMissing).toBe(0);
  });

  // WHO RAN IT rides on the success branch: the sessions whose typed prompt
  // opens with the fence text, oldest first — an edited tail and leading
  // whitespace still match, a different opening does not, and the printing
  // session's own quotation of it is not a run.
  test("the sessions that pasted the handoff come back, oldest first", async () => {
    const r = await get("/api/session-handoff?id=" + SESSION);
    expect(r.body.ranBy).toEqual([
      { sessionId: "runner-early", at: "2026-08-25T12:00:00.000Z", host: "test-host" },
      { sessionId: "runner-late", at: "2026-08-26T09:00:00.000Z", host: "test-host" },
    ]);
  });

  // THE 200-CHARACTER CAP, pinned at its boundary: a paste edited AFTER the
  // cap still matches, one edited INSIDE it does not. The fixture above is
  // shorter than the cap, so without this a store that compared the whole
  // text would pass every other test here.
  test("a paste edited beyond the prefix cap matches; one edited inside it does not", () => {
    const long = "L".repeat(HANDOFF_RUN_PREFIX_CHARS + 50);
    const at = (i: number) => `2026-08-27T10:0${i}:00.000Z`;
    for (const [sid, text] of [
      ["cap-after", long.slice(0, HANDOFF_RUN_PREFIX_CHARS + 10) + "EDITED TAIL"],
      ["cap-inside", long.slice(0, HANDOFF_RUN_PREFIX_CHARS - 10) + "EDITED"],
      ["cap-exact", long.slice(0, HANDOFF_RUN_PREFIX_CHARS)],
    ] as const) {
      store.upsertText({ sessionId: sid, uuid: "cap-" + sid, kind: "user", project: ROOT, host: "h", timestamp: at(sid.length % 10), text });
    }
    expect(store.handoffRuns("printer", long, null).map((r) => r.sessionId).sort()).toEqual(["cap-after", "cap-exact"]);
  });

  // The ordinary answer — most sessions never run the skill — and the client
  // renders nothing at all for it.
  // `filesMissing > 0` FOLDS INTO `truncated`, the rule /api/session-prompts
  // states: "couldn't read far enough", never "no handoff was printed". Driven
  // through the collector rather than the route, which would need a doctored DB
  // to reach the same state.
  test("a partially-missing read is truncated, never no-handoff", async () => {
    const older = transcript("partial.jsonl", [said("no checkpoint here")]);
    const got = await collectSessionHandoff([join(dir, "aged-out.jsonl"), older], SESSION);
    expect(got.text).toBeNull();
    expect(got.filesRead).toBe(1);
    expect(got.filesMissing).toBe(1);
    // The route reads exactly this pair to pick its reason.
    expect(got.filesRead === 0).toBe(false);
    expect(got.truncated || got.filesMissing > 0).toBe(true);
  });

  test("a session with no fence is a 200 saying why", async () => {
    const r = await get("/api/session-handoff?id=quiet-sess");
    expect(r.status).toBe(200);
    expect(r.body.available).toBe(false);
    expect(r.body.reason).toBe("no-handoff");
    expect(r.body.handoff).toBeUndefined();
    // The scan facts ride on every branch, as the neighbouring routes' do.
    expect(r.body.truncation).toEqual({ byBytes: false });
    expect(r.body.filesMissing).toBe(0);
  });
});
