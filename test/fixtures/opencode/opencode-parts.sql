-- Drill-down fixture — SYNTHETIC, hand-built, LOADED ON TOP OF
-- `opencode-sanitized.sql`, never instead of it.
--
-- WHY A SECOND FILE. The base fixture's sessions each exist to pin one INGEST
-- concern (a dotted model id, an out-of-range timestamp, a malformed blob), and
-- three test files assert exact row and title COUNTS over it. Hanging a
-- conversation off those messages would have re-scored every one of those
-- counts to test a feature that reads a different table. So the drill-down gets
-- its own session, its own messages and the `part` table nothing before PR 5
-- read — additive, so every test that loads only the base file is untouched.
--
-- Same hygiene rule as the base file, and `test/opencode-ingest.test.ts` runs
-- the same checks over this text: every absolute path must be under `/repo`.
--
-- WHAT EACH PART IS FOR:
--   01  a typed user prompt.
--   02  `step-start`  — an API-turn boundary, NOT a step.
--   03  assistant prose — a `say` step, and the turn's first narration. Its
--       `time_created` COLUMN is deliberately 50 ms behind its blob's own
--       `time.start`, as is 05's, so which clock the reader prefers is
--       observable at all.
--   04  `reasoning`   — counted into `thinkTurns`, never rendered.
--   05  a completed `read` — a tool step with a file path and a duration.
--   06  a completed `bash` — the tool whose summary is its `description`.
--   07  a completed `edit` — the second op on the same file, so `files[]` rolls
--       one path up as 1 read + 1 edit rather than two rows.
--   08  an ERRORED `grep` — `state.error` instead of `state.output`, `err: true`.
--   09  `step-finish` — the other turn boundary, also not a step.
--   10  the turn's LAST prose — the prompt's `reply` and the feed's `result`.
--   11  a `subtask` part — opencode's slash command, `kind: "command"`.
--   12  a MALFORMED part blob — must be skipped without killing the read.
--   13  a CHILD session's prose, and
--   14  a child session's tool call — both excluded from the ROOT's main loop,
--       the way an `agent_id` line is excluded from a Claude session's.
--
-- The one assistant message with a `modelID` (02) is what gives the drill-down
-- session a usage row in `messages`, which is what the routes' provider
-- dispatch reads. Message 04 deliberately has none: it carries the malformed
-- part and must not add a row.

CREATE TABLE `part` (
	`id` text PRIMARY KEY,
	`message_id` text NOT NULL,
	`session_id` text NOT NULL,
	`time_created` integer NOT NULL,
	`time_updated` integer NOT NULL,
	`data` text NOT NULL
);
CREATE INDEX `part_session_idx` ON `part` (`session_id`);
CREATE INDEX `part_message_id_id_idx` ON `part` (`message_id`,`id`);

INSERT INTO `session`
  (`id`, `project_id`, `parent_id`, `slug`, `directory`, `title`, `version`, `time_created`, `time_updated`)
VALUES
  ('ses_drilldownrootxxxxxxxxxxxxx', 'prj_example', NULL, 'drilldown-root', '/repo/example', 'Drill-down root session', '0.0.0-fixture', 1788163199000, 1788163203000),
  ('ses_drilldownchildxxxxxxxxxxxx', 'prj_example', 'ses_drilldownrootxxxxxxxxxxxxx', 'drilldown-child', '/repo/example', 'Drill-down child session', '0.0.0-fixture', 1788163204000, 1788163204100);

INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_drill01userpromptxxxxxxxxx', 'ses_drilldownrootxxxxxxxxxxxxx', 1788163200000, 1788163200000,
   '{"role":"user","time":{"created":1788163200000}}'),
  ('msg_drill02assistantturnxxxxxx', 'ses_drilldownrootxxxxxxxxxxxxx', 1788163201000, 1788163201900,
   '{"role":"assistant","providerID":"anthropic","mode":"build","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0,"tokens":{"input":1,"output":1,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163201000},"modelID":"claude-opus-4.8"}'),
  ('msg_drill03subtaskcommandxxxxx', 'ses_drilldownrootxxxxxxxxxxxxx', 1788163202000, 1788163202000,
   '{"role":"user","time":{"created":1788163202000}}'),
  ('msg_drill04malformedpartxxxxxx', 'ses_drilldownrootxxxxxxxxxxxxx', 1788163203000, 1788163203000,
   '{"role":"assistant","providerID":"anthropic","mode":"build","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0,"tokens":{"input":1,"output":1,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163203000}}'),
  ('msg_drill05childassistantxxxxx', 'ses_drilldownchildxxxxxxxxxxxx', 1788163204000, 1788163204100,
   '{"role":"assistant","providerID":"anthropic","mode":"build","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0,"tokens":{"input":1,"output":1,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163204000},"modelID":"claude-opus-4.8"}');

INSERT INTO `part` (`id`, `message_id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('prt_drillp01usertextxxxxxxxxxx', 'msg_drill01userpromptxxxxxxxxx', 'ses_drilldownrootxxxxxxxxxxxxx', 1788163200000, 1788163200000,
   '{"type":"text","text":"Wire the drill-down to opencode"}'),
  ('prt_drillp02stepstartxxxxxxxxx', 'msg_drill02assistantturnxxxxxx', 'ses_drilldownrootxxxxxxxxxxxxx', 1788163201000, 1788163201000,
   '{"type":"step-start","snapshot":"deadbeef"}'),
  ('prt_drillp03saytextxxxxxxxxxxx', 'msg_drill02assistantturnxxxxxx', 'ses_drilldownrootxxxxxxxxxxxxx', 1788163201050, 1788163201050,
   '{"type":"text","text":"I''ll read the store first.","time":{"start":1788163201100,"end":1788163201200}}'),
  ('prt_drillp04reasoningxxxxxxxxx', 'msg_drill02assistantturnxxxxxx', 'ses_drilldownrootxxxxxxxxxxxxx', 1788163201200, 1788163201200,
   '{"type":"reasoning","text":"","time":{"start":1788163201200,"end":1788163201300}}'),
  ('prt_drillp05toolreadxxxxxxxxxx', 'msg_drill02assistantturnxxxxxx', 'ses_drilldownrootxxxxxxxxxxxxx', 1788163201250, 1788163201250,
   '{"type":"tool","callID":"call_fixture_read","tool":"read","state":{"status":"completed","input":{"filePath":"/repo/example/src/store.ts"},"output":"1: export class SqliteStore {}","title":"read store.ts","time":{"start":1788163201300,"end":1788163201325}}}'),
  ('prt_drillp06toolbashxxxxxxxxxx', 'msg_drill02assistantturnxxxxxx', 'ses_drilldownrootxxxxxxxxxxxxx', 1788163201400, 1788163201400,
   '{"type":"tool","callID":"call_fixture_bash","tool":"bash","state":{"status":"completed","input":{"command":"ls src","description":"List the source directory"},"output":"store.ts\n","time":{"start":1788163201400,"end":1788163201410}}}'),
  ('prt_drillp07tooleditxxxxxxxxxx', 'msg_drill02assistantturnxxxxxx', 'ses_drilldownrootxxxxxxxxxxxxx', 1788163201500, 1788163201500,
   '{"type":"tool","callID":"call_fixture_edit","tool":"edit","state":{"status":"completed","input":{"filePath":"/repo/example/src/store.ts","oldString":"a","newString":"b"},"output":"edited","time":{"start":1788163201500,"end":1788163201540}}}'),
  ('prt_drillp08toolerrorxxxxxxxxx', 'msg_drill02assistantturnxxxxxx', 'ses_drilldownrootxxxxxxxxxxxxx', 1788163201600, 1788163201600,
   '{"type":"tool","callID":"call_fixture_grep","tool":"grep","state":{"status":"error","input":{"pattern":"nothing","path":"/repo/example"},"error":"Tool execution aborted","time":{"start":1788163201600,"end":1788163201601}}}'),
  ('prt_drillp09stepfinishxxxxxxxx', 'msg_drill02assistantturnxxxxxx', 'ses_drilldownrootxxxxxxxxxxxxx', 1788163201700, 1788163201700,
   '{"type":"step-finish","reason":"stop","cost":0,"tokens":{"total":3,"input":1,"output":2,"reasoning":0,"cache":{"read":0,"write":0}}}'),
  ('prt_drillp10lastsayxxxxxxxxxxx', 'msg_drill02assistantturnxxxxxx', 'ses_drilldownrootxxxxxxxxxxxxx', 1788163201800, 1788163201800,
   '{"type":"text","text":"Done - the reader is wired.","time":{"start":1788163201800,"end":1788163201900}}'),
  ('prt_drillp11subtaskxxxxxxxxxxx', 'msg_drill03subtaskcommandxxxxx', 'ses_drilldownrootxxxxxxxxxxxxx', 1788163202000, 1788163202000,
   '{"type":"subtask","agent":"build","command":"review","description":"review changes","prompt":"You are a code reviewer."}'),
  ('prt_drillp12malformedxxxxxxxxx', 'msg_drill04malformedpartxxxxxx', 'ses_drilldownrootxxxxxxxxxxxxx', 1788163203000, 1788163203000,
   '{"type":"text","text":"truncated'),
  ('prt_drillp13childsayxxxxxxxxxx', 'msg_drill05childassistantxxxxx', 'ses_drilldownchildxxxxxxxxxxxx', 1788163204000, 1788163204000,
   '{"type":"text","text":"child agent narration"}'),
  ('prt_drillp14childtoolxxxxxxxxx', 'msg_drill05childassistantxxxxx', 'ses_drilldownchildxxxxxxxxxxxx', 1788163204100, 1788163204100,
   '{"type":"tool","callID":"call_fixture_child","tool":"glob","state":{"status":"completed","input":{"pattern":"**/*.ts"},"output":"src/store.ts","time":{"start":1788163204100,"end":1788163204110}}}');

-- ---------------------------------------------------------------------------
-- THE CLOCK SESSION. Its whole purpose is that the two clocks DISAGREE: every
-- `part` row below carries `time_created = 1790000000000` (2026-09-21), three
-- weeks after the conversation its `message` rows date to (2026-08-31). That is
-- the live shape, not an invention — 731 parts in the real database share one
-- bulk-migration value, and a reader that stamps a prompt from `p.time_created`
-- files every dollar of such a session before its first prompt.
--
-- The base drill-down session cannot see this: there, the two clocks agree to
-- within 50 ms, so preferring the wrong one still renders plausibly.
--
--   c01  a user text part with NO clock of its own -> must take its MESSAGE's.
--   c02  assistant prose WITH `time.start` -> the part's own clock still wins.
--   c03  a second typed prompt, again clockless.
--   c04  the closing prose, clockless -> its message's clock.
--
-- Messages c02/c04 carry a `modelID`, so each is a priced usage row 10 s after
-- the prompt it answers — which is what makes the per-prompt cost buckets
-- observable end to end.
INSERT INTO `session`
  (`id`, `project_id`, `parent_id`, `slug`, `directory`, `title`, `version`, `time_created`, `time_updated`)
VALUES
  ('ses_drilldownclockxxxxxxxxxxxx', 'prj_example', NULL, 'drilldown-clock', '/repo/example', 'Drill-down clock session', '0.0.0-fixture', 1788163300000, 1788163330000);

INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_clock01userpromptxxxxxxxxx', 'ses_drilldownclockxxxxxxxxxxxx', 1788163300000, 1788163300000,
   '{"role":"user","time":{"created":1788163300000}}'),
  ('msg_clock02assistantturnxxxxxx', 'ses_drilldownclockxxxxxxxxxxxx', 1788163310000, 1788163311000,
   '{"role":"assistant","providerID":"anthropic","mode":"build","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0,"tokens":{"input":1,"output":1,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163310000},"modelID":"claude-opus-4.8"}'),
  ('msg_clock03userpromptxxxxxxxxx', 'ses_drilldownclockxxxxxxxxxxxx', 1788163320000, 1788163320000,
   '{"role":"user","time":{"created":1788163320000}}'),
  ('msg_clock04assistantturnxxxxxx', 'ses_drilldownclockxxxxxxxxxxxx', 1788163330000, 1788163330000,
   '{"role":"assistant","providerID":"anthropic","mode":"build","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0,"tokens":{"input":1,"output":1,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163330000},"modelID":"claude-opus-4.8"}');

INSERT INTO `part` (`id`, `message_id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('prt_clockp01usertextxxxxxxxxxx', 'msg_clock01userpromptxxxxxxxxx', 'ses_drilldownclockxxxxxxxxxxxx', 1790000000000, 1790000000000,
   '{"type":"text","text":"Fix the clock"}'),
  ('prt_clockp02saytextxxxxxxxxxxx', 'msg_clock02assistantturnxxxxxx', 'ses_drilldownclockxxxxxxxxxxxx', 1790000000000, 1790000000000,
   '{"type":"text","text":"Working on it.","time":{"start":1788163311000,"end":1788163311500}}'),
  ('prt_clockp03usertextxxxxxxxxxx', 'msg_clock03userpromptxxxxxxxxx', 'ses_drilldownclockxxxxxxxxxxxx', 1790000000000, 1790000000000,
   '{"type":"text","text":"And again"}'),
  ('prt_clockp04saytextxxxxxxxxxxx', 'msg_clock04assistantturnxxxxxx', 'ses_drilldownclockxxxxxxxxxxxx', 1790000000000, 1790000000000,
   '{"type":"text","text":"Done."}');

-- ---------------------------------------------------------------------------
-- THE REPLY-WINDOW SESSION. A user message with NOTHING TYPED in it — an
-- attached file, a compaction marker — sits between two assistant turns. It
-- produces no prompt, and it must still CLOSE the previous prompt's reply
-- window: the prose that follows it answers a message the reader cannot see,
-- and hanging it on the prompt above is a caption under the wrong picture.
-- Measured: 15 such messages across 11 live sessions.
--
--   w01/w02  a typed prompt and the answer that closes its turn.
--   w03      a user message carrying only a `file` part.
--   w04      prose after it — belongs to w03's turn, so to no served prompt.
INSERT INTO `session`
  (`id`, `project_id`, `parent_id`, `slug`, `directory`, `title`, `version`, `time_created`, `time_updated`)
VALUES
  ('ses_drilldownwindowxxxxxxxxxxx', 'prj_example', NULL, 'drilldown-window', '/repo/example', 'Drill-down reply-window session', '0.0.0-fixture', 1788163400000, 1788163430000);

INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_win01userpromptxxxxxxxxxxx', 'ses_drilldownwindowxxxxxxxxxxx', 1788163400000, 1788163400000,
   '{"role":"user","time":{"created":1788163400000}}'),
  ('msg_win02assistantturnxxxxxxxx', 'ses_drilldownwindowxxxxxxxxxxx', 1788163410000, 1788163410000,
   '{"role":"assistant","providerID":"anthropic","mode":"build","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0,"tokens":{"input":1,"output":1,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163410000},"modelID":"claude-opus-4.8"}'),
  ('msg_win03userfileonlyxxxxxxxxx', 'ses_drilldownwindowxxxxxxxxxxx', 1788163420000, 1788163420000,
   '{"role":"user","time":{"created":1788163420000}}'),
  ('msg_win04assistantturnxxxxxxxx', 'ses_drilldownwindowxxxxxxxxxxx', 1788163430000, 1788163430000,
   '{"role":"assistant","providerID":"anthropic","mode":"build","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0,"tokens":{"input":1,"output":1,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163430000},"modelID":"claude-opus-4.8"}');

INSERT INTO `part` (`id`, `message_id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('prt_winp01usertextxxxxxxxxxxxx', 'msg_win01userpromptxxxxxxxxxxx', 'ses_drilldownwindowxxxxxxxxxxx', 1788163400000, 1788163400000,
   '{"type":"text","text":"What does the store do?"}'),
  ('prt_winp02saytextxxxxxxxxxxxxx', 'msg_win02assistantturnxxxxxxxx', 'ses_drilldownwindowxxxxxxxxxxx', 1788163410000, 1788163410000,
   '{"type":"text","text":"It writes usage rows."}'),
  ('prt_winp03userfilexxxxxxxxxxxx', 'msg_win03userfileonlyxxxxxxxxx', 'ses_drilldownwindowxxxxxxxxxxx', 1788163420000, 1788163420000,
   '{"type":"file","mime":"text/plain","filename":"notes.txt","url":"/repo/example/notes.txt"}'),
  ('prt_winp04saytextxxxxxxxxxxxxx', 'msg_win04assistantturnxxxxxxxx', 'ses_drilldownwindowxxxxxxxxxxx', 1788163430000, 1788163430000,
   '{"type":"text","text":"Post-compaction narration nobody asked for."}');

-- ---------------------------------------------------------------------------
-- THE MACHINE-TEXT SESSION. Not everything opencode files under `role: user`
-- was typed by a person. Two shapes, both measured on the live database:
--
--   * a BRACKET-PREFIXED injected block — `[BACKGROUND TASK COMPLETED]`,
--     `[search-mode]`, `[SYSTEM REMINDER …]`, `[hivemind …]`. 44 of 455 live
--     user text parts start with `[`, and all 44 are machine text.
--   * a SKILL EXPANSION — the whole body of a skill file, closed by opencode's
--     own `Base directory for this skill: …` footer, with whatever the user
--     typed after it. 24 live parts; 6 carry a typed tail.
--
--   i01/i02  an ordinary typed prompt and its answer.
--   i03      an injected block: no prompt, and it closes i01's reply window.
--   i04      the prose it triggered — answers a message nobody typed.
--   i05/i06  a skill expansion WITH a typed tail, and its answer.
--   i07      a skill expansion with no tail: the command alone.
INSERT INTO `session`
  (`id`, `project_id`, `parent_id`, `slug`, `directory`, `title`, `version`, `time_created`, `time_updated`)
VALUES
  ('ses_drilldowninjectxxxxxxxxxxx', 'prj_example', NULL, 'drilldown-inject', '/repo/example', 'Drill-down machine-text session', '0.0.0-fixture', 1788163500000, 1788163560000);

INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_inj01userpromptxxxxxxxxxxx', 'ses_drilldowninjectxxxxxxxxxxx', 1788163500000, 1788163500000,
   '{"role":"user","time":{"created":1788163500000}}'),
  ('msg_inj02assistantturnxxxxxxxx', 'ses_drilldowninjectxxxxxxxxxxx', 1788163510000, 1788163510000,
   '{"role":"assistant","providerID":"anthropic","mode":"build","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0,"tokens":{"input":1,"output":1,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163510000},"modelID":"claude-opus-4.8"}'),
  ('msg_inj03userinjectedxxxxxxxxx', 'ses_drilldowninjectxxxxxxxxxxx', 1788163520000, 1788163520000,
   '{"role":"user","time":{"created":1788163520000}}'),
  ('msg_inj04assistantturnxxxxxxxx', 'ses_drilldowninjectxxxxxxxxxxx', 1788163530000, 1788163530000,
   '{"role":"assistant","providerID":"anthropic","mode":"build","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0,"tokens":{"input":1,"output":1,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163530000},"modelID":"claude-opus-4.8"}'),
  ('msg_inj05userskillxxxxxxxxxxxx', 'ses_drilldowninjectxxxxxxxxxxx', 1788163540000, 1788163540000,
   '{"role":"user","time":{"created":1788163540000}}'),
  ('msg_inj06assistantturnxxxxxxxx', 'ses_drilldowninjectxxxxxxxxxxx', 1788163550000, 1788163550000,
   '{"role":"assistant","providerID":"anthropic","mode":"build","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0,"tokens":{"input":1,"output":1,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163550000},"modelID":"claude-opus-4.8"}'),
  ('msg_inj07userskillbarexxxxxxxx', 'ses_drilldowninjectxxxxxxxxxxx', 1788163560000, 1788163560000,
   '{"role":"user","time":{"created":1788163560000}}');

INSERT INTO `part` (`id`, `message_id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('prt_injp01usertextxxxxxxxxxxxx', 'msg_inj01userpromptxxxxxxxxxxx', 'ses_drilldowninjectxxxxxxxxxxx', 1788163500000, 1788163500000,
   '{"type":"text","text":"Ship the reader"}'),
  ('prt_injp02saytextxxxxxxxxxxxxx', 'msg_inj02assistantturnxxxxxxxx', 'ses_drilldowninjectxxxxxxxxxxx', 1788163510000, 1788163510000,
   '{"type":"text","text":"Shipped."}'),
  ('prt_injp03userinjectedxxxxxxxx', 'msg_inj03userinjectedxxxxxxxxx', 'ses_drilldowninjectxxxxxxxxxxx', 1788163520000, 1788163520000,
   '{"type":"text","text":"[BACKGROUND TASK COMPLETED] Task \"Scan the repo\" finished in 0s. Use background_output with task_id=\"bg_fixture\" to get results."}'),
  ('prt_injp04saytextxxxxxxxxxxxxx', 'msg_inj04assistantturnxxxxxxxx', 'ses_drilldowninjectxxxxxxxxxxx', 1788163530000, 1788163530000,
   '{"type":"text","text":"Reading the background results now."}'),
  ('prt_injp05userskillxxxxxxxxxxx', 'msg_inj05userskillxxxxxxxxxxxx', 'ses_drilldowninjectxxxxxxxxxxx', 1788163540000, 1788163540000,
   '{"type":"text","text":"# Create Pull Request\n\n## Step 0 - detect repo mode\n\nRun the remote check, then write the description.\n\nBase directory for this skill: /synthetic-home/.claude/skills/create-pr\nRelative paths in this skill (e.g., scripts/, references/) are relative to this base directory.\n\nog push og saa start ci"}'),
  ('prt_injp06saytextxxxxxxxxxxxxx', 'msg_inj06assistantturnxxxxxxxx', 'ses_drilldowninjectxxxxxxxxxxx', 1788163550000, 1788163550000,
   '{"type":"text","text":"Opened the PR."}'),
  ('prt_injp07userskillbarexxxxxxx', 'msg_inj07userskillbarexxxxxxxx', 'ses_drilldowninjectxxxxxxxxxxx', 1788163560000, 1788163560000,
   '{"type":"text","text":"# Commit\n\nStage, then write the message.\n\nBase directory for this skill: /synthetic-home/.claude/skills/commit\nRelative paths in this skill (e.g., scripts/, references/) are relative to this base directory."}');

-- ---------------------------------------------------------------------------
-- THE HANDOFF SESSION. The handoff route serves the newest `handoff` fence
-- the ASSISTANT printed, per message, with the Claude arm's quotation rules.
--
--   h01/h02  a prompt, and an OLDER checkpoint's fence — outranked by h04.
--   h03/h04  a second checkpoint: prose, a tool call, then the fence in a
--            separate text part of the same message. This is the answer.
--   h05      later prose that only QUOTES the fence inside ````markdown, plus a
--            tool part whose OUTPUT holds a bare fence: neither states one.
--   h06      a USER message carrying a fence — pasted, not printed.
--   h07/h08  compaction summaries restating the fence, one per marker
--            (`summary: true`, `mode: "compaction"`): a summary, not a checkpoint.
--   h09      a message whose own `data` is MALFORMED, with a fenced text part:
--            it must cost only itself, never the whole read.
-- h04 also carries a MALFORMED part holding the prefilter, so the targeted
-- read's `json_valid` guard on `part.data` is exercised.
INSERT INTO `session`
  (`id`, `project_id`, `parent_id`, `slug`, `directory`, `title`, `version`, `time_created`, `time_updated`)
VALUES
  ('ses_drilldownhandoffxxxxxxxxxx', 'prj_example', NULL, 'drilldown-handoff', '/repo/example', 'Drill-down handoff session', '0.0.0-fixture', 1788163600000, 1788163680000);

INSERT INTO `message` (`id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('msg_hnd01userpromptxxxxxxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163600000, 1788163600000,
   '{"role":"user","time":{"created":1788163600000}}'),
  ('msg_hnd02assistantturnxxxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163610000, 1788163610000,
   '{"role":"assistant","providerID":"anthropic","mode":"build","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0,"tokens":{"input":1,"output":1,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163610000},"modelID":"claude-opus-4.8"}'),
  ('msg_hnd03userpromptxxxxxxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163620000, 1788163620000,
   '{"role":"user","time":{"created":1788163620000}}'),
  ('msg_hnd04assistantturnxxxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163630000, 1788163633000,
   '{"role":"assistant","providerID":"anthropic","mode":"build","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0,"tokens":{"input":1,"output":1,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163630000},"modelID":"claude-opus-4.8"}'),
  ('msg_hnd05assistantquotexxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163640000, 1788163640000,
   '{"role":"assistant","providerID":"anthropic","mode":"build","path":{"cwd":"/repo/example","root":"/repo/example"},"cost":0,"tokens":{"input":1,"output":1,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1788163640000}}'),
  ('msg_hnd06userpastexxxxxxxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163650000, 1788163650000,
   '{"role":"user","time":{"created":1788163650000}}'),
  ('msg_hnd07summaryxxxxxxxxxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163660000, 1788163660000,
   '{"role":"assistant","summary":true,"mode":"build","time":{"created":1788163660000}}'),
  ('msg_hnd08compactionxxxxxxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163670000, 1788163670000,
   '{"role":"assistant","mode":"compaction","time":{"created":1788163670000}}'),
  ('msg_hnd09malformedmsgxxxxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163680000, 1788163680000,
   '{"role":"assistant","summary":tru');

INSERT INTO `part` (`id`, `message_id`, `session_id`, `time_created`, `time_updated`, `data`) VALUES
  ('prt_hndp01usertextxxxxxxxxxxxx', 'msg_hnd01userpromptxxxxxxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163600000, 1788163600000,
   '{"type":"text","text":"Checkpoint this phase"}'),
  ('prt_hndp02oldfencexxxxxxxxxxxx', 'msg_hnd02assistantturnxxxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163610000, 1788163610000,
   '{"type":"text","text":"```handoff\nResume phase 1.\n```"}'),
  ('prt_hndp03usertextxxxxxxxxxxxx', 'msg_hnd03userpromptxxxxxxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163620000, 1788163620000,
   '{"type":"text","text":"Checkpoint again"}'),
  ('prt_hndp04saytextxxxxxxxxxxxxx', 'msg_hnd04assistantturnxxxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163631000, 1788163631000,
   '{"type":"text","text":"Plan updated. Resume prompt:","time":{"start":1788163631000,"end":1788163631100}}'),
  ('prt_hndp05toolbashxxxxxxxxxxxx', 'msg_hnd04assistantturnxxxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163631500, 1788163631500,
   '{"type":"tool","callID":"call_fixture_hnd","tool":"bash","state":{"status":"completed","input":{"command":"git status","description":"Show status"},"output":"clean\n","time":{"start":1788163631500,"end":1788163631510}}}'),
  ('prt_hndp06fencexxxxxxxxxxxxxxx', 'msg_hnd04assistantturnxxxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163632000, 1788163632000,
   '{"type":"text","text":"```handoff\nResume the opencode handoff reader at phase 2.\n\nRead /repo/example/plan.md first.\n```","time":{"start":1788163632000,"end":1788163632900}}'),
  ('prt_hndp07quotexxxxxxxxxxxxxxx', 'msg_hnd05assistantquotexxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163640000, 1788163640000,
   '{"type":"text","text":"The skill prints:\n\n````markdown\n```handoff\n<resume prompt>\n```\n````"}'),
  ('prt_hndp08tooloutxxxxxxxxxxxxx', 'msg_hnd05assistantquotexxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163640500, 1788163640500,
   '{"type":"tool","callID":"call_fixture_hnd2","tool":"read","state":{"status":"completed","input":{"filePath":"/repo/example/notes.md"},"output":"```handoff\nA fence inside a file.\n```","time":{"start":1788163640500,"end":1788163640510}}}'),
  ('prt_hndp09userpastexxxxxxxxxxx', 'msg_hnd06userpastexxxxxxxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163650000, 1788163650000,
   '{"type":"text","text":"```handoff\nA pasted prompt.\n```"}'),
  ('prt_hndp10malformedxxxxxxxxxxx', 'msg_hnd04assistantturnxxxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163632500, 1788163632500,
   '{"type":"text","text":"```handoff truncated'),
  ('prt_hndp11summaryxxxxxxxxxxxxx', 'msg_hnd07summaryxxxxxxxxxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163660000, 1788163660000,
   '{"type":"text","text":"```handoff\nSummary restating the checkpoint.\n```"}'),
  ('prt_hndp12compactionxxxxxxxxxx', 'msg_hnd08compactionxxxxxxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163670000, 1788163670000,
   '{"type":"text","text":"```handoff\nCompaction restating the checkpoint.\n```"}'),
  ('prt_hndp13malformedmsgxxxxxxxx', 'msg_hnd09malformedmsgxxxxxxxxx', 'ses_drilldownhandoffxxxxxxxxxx', 1788163680000, 1788163680000,
   '{"type":"text","text":"```handoff\nFrom a malformed message.\n```"}');
