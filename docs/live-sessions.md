# Live sessions

> Part of the [claude-usage docs](../README.md#documentation). Installing the
> hooks that feed this panel: [live-hooks.md](./live-hooks.md).

Everything else in this repo is **retrospective**: transcripts land on disk, the scanner
ingests them, rollups read the DB. That pipeline can only ever show you what a
session already finished, minutes late. The live layer is the other half —
*which sessions are open right now, on which machine, in which project, costing
what*.

**The signal is Claude Code's hook events, not the status line.** That is a
change: v1 of this layer took the status-line blob as its liveness signal on the
belief that a session renders every ~10 s whether or not it is doing anything. A
probe on the Mac Pro measured **zero renders across a 21-minute idle window** —
the status line is a *repaint side effect*, so on a machine without
`statusLine.refreshInterval` set, an idle session emits nothing at all. State is
therefore **told**, not inferred: `UserPromptSubmit` means working, `Stop` means
idle, and a `PreToolUse` with no matching `PostToolUse` yet means a tool call is
still running, which is what holds a twenty-minute Bash call `working` while the
CLI emits nothing in the middle. The status-line heartbeat is **demoted to a
counter feed** — it still carries cost, context and the session title, and it no
longer decides anything — and the old counter/transcript inference survives in
two roles only: as the corroboration that holds off the decay, and as the sole
verdict for a session no hook event has ever reached.

Three provenances therefore reach a row, and the panel says which:

* **told** — the CLI's own events. Unmarked, because it is the exact case.
* **inferred** — told `working`, then every event that would have ended the turn
  was lost, so the dashboard decayed it to idle after ten minutes without
  corroboration. Marked `· inferred`.
* **unarmed** — no hook event has ever reached this session, so it runs entirely
  on the pre-v2 inference. Marked `· no hooks`. Armedness is tracked **per
  session, never per host**: pasting the hooks arms a machine going forward, so a
  host legitimately has both kinds of row at once.

Sessions the hooks report as gone (`SessionEnd` with `clear`, `logout`,
`prompt_input_exit` or `other`) are **tombstoned out of the payload** rather than
deleted — a straggler `PostToolUse` that raced its `SessionEnd` is then discarded
against the tombstone instead of resurrecting the session, and a newer
`SessionStart`/`UserPromptSubmit` revives it, because `claude --resume` reuses the
session id. **A heartbeat revives it too**, once one status-line render interval
has passed (`TOMBSTONE_REVIVAL_GRACE_MS`, so a beat already in flight when the
session ended cannot undo a correct tombstone): the status line only renders for
a session that still exists, so a beat after a spurious `SessionEnd{other}` is
the session contradicting it — and without that the row stayed hidden for the
whole TTL and then came back as a *new* record with none of its history.

1. **Capture.** `scripts/capture-session-heartbeat.sh` reads the blob on stdin,
   condenses it to ~300 bytes (`session_id`, cwd, model, context %, session cost,
   and `session_name` — the real session title, straight from the blob) and POSTs
   it to the dashboard's `/api/heartbeat`. It self-throttles with a per-session
   stamp file under `${TMPDIR:-/tmp}/claude-usage-hb-$(id -u)` (uid-suffixed, so
   a foreign owner in a shared `/tmp` can't silently disable the throttle) —
   **not** under `~/.claude/projects/`, where a file
   rewritten every 10 s would keep the rsync push job's idle guard from ever
   firing. Delivery is best-effort: a failed POST is dropped, with no retry and
   no spool file. A heartbeat is only meaningful until the next one arrives, so a
   queued one has nothing left to say; dashboard down ⇒ live panel empty ⇒ true.

2. **Install.** Run the host-agnostic installer on **every** machine, including
   the dashboard host:

   ```bash
   bash deploy/install-capture-scripts.sh
   ```

   It wires *both* status-line captures (rate limits + heartbeat), each behind
   its own idempotence guard, symlinks the third capture — the Notification hook's
   `capture-needs-attention.sh`, which it deliberately does **not** register for
   you (see [Rollout](./live-hooks.md#rollout-registering-the-notification-hook)) — and picks the
   transport for the host it's run on:
   `localhost` on the dashboard host, the mini's Tailscale IP from a push-only
   machine. The wire lines invoke the scripts **in the checkout** and redirect
   their output (`>/dev/null 2>&1 &`) — an inherited stdout would stall the
   prompt for the curl timeout whenever the dashboard is unreachable. It also
   follows a symlinked `~/.claude/statusline.sh` to the real file before
   rewriting it (dotfiles-managed status lines stay linked), and restores its
   executable bit (Claude Code silently renders *nothing* if the status line
   isn't executable). `deploy/enable-telemetry-macpro.sh` calls it.

   The `~/.claude/*.sh` captures it installs are **always symlinks** into the
   checkout, so `git pull` updates them — which means the checkout has to
   outlive the install. There is no copy fallback: installing from a throwaway
   clone leaves dangling links and an error per status-line render.

3. **Alias the hosts.** Add every machine to `hostAliases` in the dashboard
   host's `claude-usage.json` and restart the server:

   ```json
   "hostAliases": { "example-mini": "mini", "example-laptop": "macpro" }
   ```

   Without this the server falls back to the host that session's rows were
   ingested under (one indexed lookup, memoized with a TTL — including the "no
   rows yet" answer every brand-new session gives), and finally to the raw
   hostname, grouped on its own and reported in `/api/live`'s `unaliasedHosts`
   plus a startup-style warning in the log. A visible extra host group is a bug
   report; silently merging one machine into another's numbers is not.

4. **Serve.** `GET /api/live` returns the sessions grouped by host. The store is
   in-memory (mirrored to a small JSON file under `data/` so a restart doesn't
   blank the panel), latest-write-wins per `(host, sessionId)`, and **existence
   is decoupled from heartbeats**: a record can be minted by a hook event alone,
   with no blob and no heartbeat clock at all. Three eviction bounds apply
   rather than one — a **tombstone** goes after ~10 minutes (it exists only to
   match stragglers, and is the first thing shed when a host nears its ceiling),
   an **armed** record after **24 h with no events on a host whose reaper is
   reporting, or ~90 minutes on one where it is not** (reaper coverage is
   per machine — the dashboard host sweeps in-process, a push-only host needs
   its launchd job installed — so the bound that the reaper pays for is granted
   per host, and tightens again within ~10 minutes if a sweep stops reporting),
   and an **unarmed** record keeps the shipped 15-minute heartbeat-silence
   bound. **Staleness is measured against
   the server's receive clock, never the heartbeat's own `capturedAt`** — the
   senders are different machines with independently drifting clocks, and
   trusting their timestamps would let a skewed host pin a dead session alive.

The store is fed by unauthenticated endpoints on a tailnet address, so it is
bounded on both axes: a minimum interval per session (heartbeats) or a per-host
token bucket (events), and a ceiling on sessions per host, with excess
**dropped** rather than errored (see `POST /api/heartbeat` and `POST /api/event`
in the API table). Because told-idle rows are now retained for up to 24 hours
rather than 15 minutes, that ceiling is much closer than it was, so it degrades rather than
locking out: **a new session key is never refused while a tombstone or a
long-quiet ghost is holding a slot** — those are shed first, in that order. A
*working* session is never shed, so a flood of invented session ids still cannot
push the real sessions out. Headless `claude -p` sessions (`sdk-cli` entrypoint)
never enter the store at all: 95 of 127 sessions on a sampled Mac Pro day were
headless, and storing them hidden would have burned the ceiling on invocations
that live six seconds. `total_duration_ms` from the blob is wall clock — it advances
on every render whether or not the session is doing anything — so it is reported
as the session's age and is never a work signal.

## Working or idle: the state machine

A heartbeat only proves a session EXISTS. The status line re-renders every ~10 s
for every open session forever, so on the real corpus PR 0 measured **4 of 6**
beating sessions as days-idle ghosts — terminal tabs nobody had closed. What
separates them from live work is which of the blob's numbers MOVED between two
beats, so `src/livestate.ts` folds three signals per `(host, sessionId)`:

1. **Counter advance** (`sessionCostUSD`, `contextTokens`) — the primary signal,
   and the only one the heartbeat carries by itself. PR 0 measured these moving
   every ~7-10 s during streaming work, p95 gap ~62 s, hence a **90 s working
   window** (`WORKING_WINDOW_MS`). Deliberately **not** `total_duration_ms`,
   which is liveness for the status line rather than for the session.
2. **Transcript growth**, from the DB — the newest **main-loop** `messages` row
   for the session (`agent_id IS NULL`). This covers turn boundaries and
   sessions whose heartbeats went missing — it does **not** rescue a single long
   tool call, because a 30-minute `Bash` writes one `tool_use` row when it starts
   and one `tool_result` row when it ends and nothing in between. Long-tool
   false-idle is a known, accepted gap for a tool the main loop runs.
   The main-loop scoping is load-bearing: a subagent writes its rows under its
   **parent's** `session_id`, so an unscoped `MAX(timestamp)` fires this signal
   on exactly the rows that fire signal 3, at the same lag — the two were one
   signal wearing two hats, and the delegation case below was covered by
   accident rather than by design.
3. **Running delegated agents** (`runningAgentCount`) — how many of the session's
   subagents `agentLiveState` currently calls `running`. A session whose work is
   entirely delegated moves no counters and grows no main transcript while its
   subagent runs, so with signal 2 scoped to the main loop this is the **only**
   thing that keeps it out of a false `idle`.

Signals 2 and 3 may only ever **extend** `working`; their silence is never
evidence of idleness, because DB-derived signals are late by construction. Each
host therefore carries a **signal lag** allowance added to the window for those
two signals only: ~150 s for an rsync'd remote (push + ingest + margin) and
~75 s for the dashboard's own machine, whose ingest loop still only runs once a
minute. The map is derived from the ingest roots (`signalLagByHost`), with bare
string roots — positional arguments and the no-config default — treated as this
machine; a host the roots don't name gets the conservative remote allowance.
Transcript timestamps more than 30 s in the **future** are discarded as clock
skew rather than read as evidence, or a host whose clock ran ahead would pin
every one of its sessions `working`, ghosts included.

**Where the fold happens is as load-bearing as what it decides.** The counter
signal folds on the **ingest path**, once per accepted heartbeat, because it
needs nothing but the beat; the DB/agent signals fold at **poll time**, because
that is the only place they exist, and re-age the counter window against the
current instant on the way through. Doing all of it at poll time froze every
session's clock whenever no browser was open — the first poll after a gap dated
a long-dead session `working` from *now*, which the client's `document.hidden`
guard turned into a fresh "working 0 s" on every tab refocus. Two rules follow
from the same concern: a flip to `idle` is **backdated** to the instant the
window expired, and a session nothing has ever observed moving reports
`lastActiveAtMs: null` rather than a fabricated age — the panel renders those as
indefinitely *quiet* and folds them away on the session's own wall-clock age.

The panel itself collapses anything idle for more than **30 minutes** into one
expandable line per host, and the server skips the per-session burn query for
exactly those sessions (it walks the session's whole row history — the timestamp
range is a post-filter on `idx_messages_session`, not a bound inside it). The
`$/h` **burn** — a tooltip clause on the row's cost cell and one summed chip in
the panel head since live-row v3, not a column of its own (see *The money rail*
below) — is measured over a 15-minute slice shifted back by the host's signal
lag, so a pushed remote's structurally un-ingested tail doesn't drag the rate
~17 % low and then multiply that error into the "% by reset" projection.

## The money rail

Every row of the panel ends in the **same fixed money column** — the session's
cost — so the money reads straight down the page instead of starting at a
different x on every line. It was a flex tail of pills until live-nesting PR 3,
which put each figure wherever the rest of the row happened to end.

It shipped as **four** tracks (`12ch 11ch 13ch 8ch` — cost, `$/h` burn,
`% by reset`, `% ctx`) and **live-row v3 cut it to one**. Three gaps plus those
tracks measure **329px**, which was 30 % of the row while the panel was the whole
page and became ~46 % of a **722px** row once the panel became one column of a
draggable split (#111/#112) — the width that started rendering project names as
`clau…`. (722px is the row's content inside the **768px** panel a 1600px window
gives at the default split: `P = 0.5·(W − 64)` for the page's padding and the
handle, then `P − 46` for the panel's and the row's own. An earlier cut of this
paragraph said "~44 % of a ~754px row", which was half the window with neither
subtraction made.) The cost alone measures **83.1px**, and the 246px goes straight into
`.live-main`, the residue cell that holds the row's identity.

**Nothing was deleted to get there:**

| left the rail | went to |
|---|---|
| `% ctx` | beside the age in `.live-main` — it qualifies the session's *state*, which is what `working 10m` says one gap to its left, and in the rail it was read down a column against three costs it has nothing to do with |
| `$/h` burn | the cost cell's **tooltip**, and the panel head, summed |
| `% by reset` | the same two places |

The head sum is the point of moving those two: the 5-hour bucket is
**account-wide**, so one row's `$52.88/h` is only readable added to every other
row's. The head reads `1 waiting · 2 working · 5 open · $89.32/h · 17 % by reset`,
summed across hosts, and a `null` figure contributes nothing (it means "not
measured yet", which is not zero) — when *no* row has one, the chip is not drawn
at all rather than reading `$0.00/h`.

**The counts span every session; the two money figures span the ones the panel
draws unfolded.** `5 open` is a census — a ghost idle for six hours is still an
open session — but a burn added out of rows sitting behind a closed `<details>`
is a number with no visible source, and near the 30-minute fold boundary a row
would leave the list on one repaint and keep counting in the sum on the next.
The head uses the same `liveFolds` call and the same clock the rows do.

The track is a **fixed `ch` width** (`12ch`), never `auto`: an auto track sizes to
its own row's content, so a parent's `$12.44` and a child's `$0.42` would size two
different columns and stop lining up. It is the one thing on the row that never
grows and never shrinks, and **every row draws the cell even when it has no
figure for it** — a subagent (which fills exactly the cost cell), the `main loop`
row (whose cell is empty, and which needs the rail purely as the right boundary
its tool tail would otherwise run straight past), and an idle ghost. A rail that
dropped its empty cell would slide a figure out from under the one above it,
which is the single failure this structure exists to prevent. That invariant —
**a child row fills exactly the cost cell** — is what "still a grid" is protecting;
it was never "four cells", which is why the cut did not break it.

Widths are measured, not guessed. A track's `ch` resolves against the **rail's**
11px font while the cost cell renders at **13px/650**, so the widest figure on
the row is sized in the narrowest font on it — the first cut of this rail gave
cost `8ch` (55.4px) for a `$1,234.56` that needs 68.6px, and it spilled. `12ch`
(83.1px) fits `$12,345.67` (77.2px) with ~6px of slack. The cell is `nowrap`: a
grid cell that wraps doesn't overflow, it breaks the figure over two lines and
doubles the row height.

A **zero** cost is muted on parent and subagent alike — same figure, same
column, so it must not read as two different numbers depending on which row it
sits on.

A **null** cost is muted too, and draws an **em dash** rather than nothing.
`sessionCostUSD` is null for a session that has never rendered a status line
(hook-born rows, before the first heartbeat), and such a row can still have a
DB-derived burn — so the cell has a tooltip worth reading. The rail is a grid
with `align-items: baseline`, where an empty cell is a zero-height box and its
tooltip can never be hovered; the dash is what makes the tooltip reachable, and
it says "no figure" rather than `$0.00`, which would be a figure. The `main loop`
row's cell has no tooltip and stays genuinely empty.

### What the row gives the identity cell back

The rail cut is one of five moves in live-row v3, all of which feed
`.live-main` — the cell that says *which session this is* and the only one that
grows. The other four:

- **The title takes leftovers only** (`flex-basis: 0`). `clau…` was never a width
  problem: with an `auto` basis a long title pushed the flex line into overflow
  and every shrinkable child gave up width in proportion — including the project
  name, which is the row's only identity and the one cell with no floor. A
  `min-width` floor on the project was tried first and **refuted**: a floor does
  not create room, it moves the cut, and main then clipped the age with no
  ellipsis.
- **No model pill while the tree is open.** The `main loop` row one line below
  prints the same model. A collapsed or treeless row keeps it — there is no
  second row to read it off.
- **The project, once per run of consecutive rows** inside one host block (never
  "seen anywhere": the panel is ordered by state and recency, so hiding a
  project's second appearance three rows down would read as a different session).
  It stands down on a row whose **title is also blank** — an untitled session
  already blanks its title cell, and suppressing both leaves a row identified by
  nothing. The suppression is a CSS cap on a cell whose text is still there, so
  the phone layout can hand the name straight back: down there the project *is*
  the identity.
- **`attach` is a glyph** — `❯_`, ~26px against ~60px for the word, with the
  sentence kept as the link's `aria-label` and tooltip. It is a control, not
  information.

Measured with `scripts/measure-live-row.ts` (headless Chrome against the running
dashboard, a fixed five-row corpus, defects = starved identity cell + clipped
project + clipped prose, counted on **every row** — parent lines and subagent
rows alike):

| panel | live-row v3 | + the fix round |
|---|---|---|
| 560px | 7 | 8 |
| 780px | 4 | 5 |
| 1006px | 2 | 2 |
| 560px viewport (phone) | 0 | 0 |

**The scope of these numbers is not what the first cut of the harness measured.**
It took the parent line per block and then the block's *first* prose node, so on
an expanded session every subagent row was invisible to it — a fan-out of six
counted as one line. The parent-only figures were 13→5, 8→2, 5→2, 0→0; the table
above is the current harness on both commits, which is the comparison that holds.

**The +1 at 560 and 780 is the project-once rule's fix showing its price.** The
run resets after a row that drew an open tree (see above); the row that was
suppressed behind one now prints a name its cell cannot fit at those widths, and
a printed-and-clipped name is a defect where a suppressed one is correctly not
counted. The rule is right — a label four lines up is not "the row above" — and
it is not free.

The rest of the residue at 780/1006 is one parent row — a 29-character project
name and a permission prompt in the marks cell — plus two subagent rows whose
tool tails clip; all of that prose is what the narration line (a later PR) takes
off the row.

The phone run's `0` is **weak evidence**: down there the block wraps `.live-main`
and uncaps the project, so only prose clipping can register at all. Loading the
page at 393px is what covers the phone — it is how the orphaned `% ctx` this
harness scored 0 on was found.

## The subagent tree

A session and everything it delegated to render as **one block**: the session's
own line, then a `main loop` row carrying its tool tail, then one indented row
per subagent (dot, type, **launch label**, model, age, that agent's own tool
tail, its **count chip**, cost). They used to be pills on the session's line, four at most, and they
took the width the title needed — a 60-character title was cut to 30 by a
fan-out nobody could read anyway. Running agents sort ahead of finished ones,
then by start time (as a **timestamp**, not lexically), then by id.

The **launch label** is what the launching call asked that agent to do
(`review:correctness`, from `agent_links.description`) — the only cell that
tells three simultaneous `opus-finder · Opus 5` rows apart. It renders as
nothing at all when absent, never as a placeholder.

The **count chip** (`7 tools`, live-row v3 PR 2) is the same chip the `main loop`
row draws, and the row's only cell about the agent's *work* rather than its
identity or its cost. It is **not** gated on the agent still running — a
`SubagentStop` clears the tool tail and deliberately leaves the count — and a
`null` draws nothing at all, never an em dash and never a `0`. Full contract in
the [`toolCount` field](#live-subagents-agents) below.

**Two cells on a child row shrink, and they take turns rather than sharing.**
The **tool tail** gives way first and all the way to nothing; only once it is
gone does the **launch label** begin to shorten. That is a lopsided
`flex-shrink` (1000 against the label's 1) and not the default pair of 1s,
which splits the missing pixels between the two in proportion to their base
widths and truncates *both* — measured at 1100px with a 64-char label beside a
115-char tail: the tail cut to 272px against a label-less sibling's 425px, and
the label still only 145px of the 326px it wanted. With the priority in place
the same row keeps its label whole at 326px and lets the tail go to 92px. The
label is the row's identity; the tail is 120 characters of someone else's
command line, and it is the same priority the parent line already applies to
its own. At ~900px and below the tail is fully collapsed and the label
ellipsises in turn (218px at 900, 18px at 700), down to zero width at ~650px
where every flexible cell on the page has already given up — it never
overflows, and its full text is in the span's own tooltip and in the row
tooltip at every width.

**The parent line is three cells**, in this order and no other:

1. **`.live-main`** — who the row is: twisty (or its inert slot), state dot,
   project, title, `attach` glyph, model pill, then the age and its `% ctx` as
   one group. It takes the leftover width (`flex: 1 1 0%`), and the **title** is the
   one thing in it that ellipsises. The title cell is emitted **empty** when the
   title equals the project label beside it — the end of `/api/live`'s title
   precedence is the basename of the session's cwd, so an untitled session
   (1018 of 17.7k in the corpus: no `session_name`, and no first prose prompt to
   harvest from a `/slash`-launched run) printed one word twice. Empty rather
   than absent, because it is the cell that grows: dropping it slid the pill and
   the age left against the project name. The phone sheet hides it at `:empty`,
   where it is a line of its own. Everything beside the title has a ceiling so
   there is leftover to take: the **model pill** is capped at `20ch` (`Opus 5
   (1M context)` fits in full; anything longer ellipsises with the whole label
   in its tooltip) and may not wrap — an `Opus 5 (1M context)` breaking over two
   lines is what made the shipped row twice as tall as it needed to be. The
   **project name** is capped *and* allowed to shrink away: it used to be
   `nowrap`, unshrinkable and unbounded, and `meadow-contribution-beregning` is
   190px taken straight off the title. A ceiling alone did not fix that (`20ch`
   of the inherited 14px is 186.6px — it cut 3px), so the cell gets `min-width:
   0` too and contributes **nothing** to the row's minimum; the untruncated path
   is in its tooltip. The whole cell **clips** rather than overlapping, for the
   widths below where even that is not enough: the twisty column (12), the dot
   (8), a `12ch` title (90.7), the model pill at its ceiling (124.6), the age
   (68.3), `% ctx` (50.6) and six 8px gaps are a hard **402.2px** floor, and
   without a clip they spilled onto the markers and the rail. (It was **294px**
   before live-row v3, on a row with no twisty column and no `% ctx`.)
2. **`.live-marks`** — what qualifies the row: the `compacting` chip, the
   honesty markers (`· inferred`, `· no hooks`), the waiting session's own
   message or `· probably finished`, then the tool tail. Nothing in it is a
   number. It is capped at **30 %** of the row, or it would claim its full
   content width before main saw a pixel (an auto flex-basis settles ahead of a
   zero one — measured: a long attention message left the title 90px and took
   703px). 30 % is what keeps main's 402.2px floor inside the row at the panel
   the default split gives a 1600px window — 768px, so 722px of row content:
   `C ≤ 1 − (402.2 + 99.1)/722 = 0.306`, and 30 % leaves 4.1px under it. (The
   figure was **32 %** against the old 294px floor at 1100px of *window*, and
   shipped as 31 % in live-row v3 — that one was solved at a 780px panel, which
   is half the window with the page padding and the split handle not taken off,
   so it sat above its own ceiling at the default split.) It clips
   **from the right**, which is why that append order is a
   priority order: the chip explaining a stalled session must not be the first
   thing the row drops, and the tool tail — 120 characters of someone else's
   command line, whose first word is the tool's name — is the right thing to
   lose first.
3. **`.live-rail`** — the one money column above (four until live-row v3).

The `main loop` row is **unconditional** once the tree renders — it is drawn
even when the session's own tail is null. Its one tail cell is a **ladder**,
first match wins:

| # | condition | tail |
|---|---|---|
| 1 | a sentence is known (`said`) | **the sentence**, `.live-tool.said` |
| 2 | no sentence, a live tool tail | the tool tail, `Bash · 12 tools` |
| 3 | neither, **working**, ≥1 agent running | `waiting on 4 subagents` |
| 4 | otherwise | `—` |

Row 1 is the point of the row: a tool name is true and unreadable, and one line
up in the same transcript the model wrote what it was doing. Row 2 is the
**ingest window** and is why the tool tail keeps its place rather than being
replaced — prose arrives on the ingest tick (~1 min), so a session younger than
that tick has said plenty and this dashboard has read none of it; a live tool
call is a worse answer than prose and a much better one than a blank. Row 3 is
delegation's ordinary shape (counted over **every** agent in the payload rather
than the ones the `+N more` cap draws). Row 4 claims nothing.

### What the tool tail says, and what it used to

The tail names the call and then says **how much this turn has done**, not which
call it is:

| `toolsThisTurn` | tail |
|---|---|
| a number | `Bash · 12 tools`, saturating at `64+ tools`; `toolSummary` moves to the cell's `title` |
| `null` (unknown) | `Bash run the suite` — the input summary, exactly as before |

The count is anchored to `stateSinceIso`, the same instant the row's own
`working 4m` counts from, so `working 4m · 12 tools` is twelve calls in those
four minutes by construction rather than by agreement.

**It replaced a command line.** The tail used to spend the whole cell on one
scalar out of `tool_input`, which is right for `Edit /src/server.ts` and wrong
for `Bash`, whose scalar is the command: an observed row read `Bash curl -s
"http://127.0.0.1:8787/api/live" -o /tmp/live.json -w "http %{ht…` — 120
characters of shell, clipped mid-format-string, to say a session is busy. The
count says that in eight characters and says something the command never did.
Two changes together got there; the second matters even where the first does not
apply:

- the count itself, which needs no query at all (see `toolsThisTurn` in
  [the API](./api.md)) — unlike the sentence above it, which is why solo rows get
  a count and never a sentence;
- **`description` before `command`** in the capture script's precedence list, so
  the summary that survives into the tooltip (and onto the row whenever the count
  is unknown) is the model's own one-line summary of the call. **About one Bash
  call in six still has none** — 5,406 of 6,470 across every transcript modified
  since 2026-08-05 carry a `description` — so `command` remains the fallback and
  the raw-shell tail has not disappeared, it has become the minority case. It
  changes `Bash` alone — `Read`/`Write`/`Edit` have no `description` and still show
  `file_path`, `Grep`/`Glob` show `pattern`, `WebSearch` `query`, and `Task`
  already fell through to `description`.

**Subagent rows are unchanged** and keep their input summary: the ring is fed by
the session's own `PreToolUse`, so there is no honest per-agent count to draw and
passing the parent's would credit the main loop's work to whichever agent
happened to be on screen.

**The gate is on the wait, not on the sentence.** Row 3 turns on
`state === "working"` — a `needs-attention` row is blocked on the reader, not on
its fan-out, and its parent line already says so; an `idle` row's turn has
ended, whatever outlives it. Row 4 is not gated on anything: it is the
unconditional fallback the ladder ends in, and a non-working row with no
sentence and no tool tail simply falls through to it. A sentence is not a claim
about now, it is a quotation carrying its own clock, so a blocked or idle
session still shows what it last said. The row also carries the **session's model**, so the tier split of
a delegating session (a Fable main loop over four Opus finders) reads inside the
block instead of off the pill at the far right of the line above. Near its
children's labels, not aligned with them — these rows are flex, with no shared
track. The two labels stay in different vocabularies on purpose: this one is the
heartbeat's display name, a child's is its raw model id.
Gating the row on the tail made it blink in and out on the parent's turn boundary
(the tail is null between tool calls), which shifted every agent row under it up
one line mid-poll and sent a click aimed at row N to row N−1.

The sentence in row 1 is `said` on the payload, and it is **brighter** than a
tool tail (`.live-tool.said` — a modifier on the shipped cell, so it inherits
the four rules that size and clip the tail, including the two 560px ones that
move it to its own line on a phone). A tool tail is 120 characters of someone
else's shell and is muted on purpose; this is the one thing on the row a reader
is meant to read. It **clips with an ellipsis** exactly as the tool tail does —
same cell, same `flex: 1 1000 auto`, same right boundary at the money rail. It
is the one tail cell **exempt from the `.idle` dimming**: an idle loop showing
what it signed off with is deliberate, so the sentence stays at opacity `.92`
where a quiet tool cell drops to `.5`.

**The sentence's tooltip is the cell's other half.** Three things live only
there: the sentence's own clock (`3m ago`), the full text the ellipsis took, and
**the live tool name the sentence displaced** (`now on Bash` while working,
`last tool call Bash` otherwise). The alternative was a trailing `· Bash` on the
row itself; measured against the prototype at 1100px it cost the sentence ~90px
of clip on every row to repeat the word "Bash" down four rows of five.

Neither clause guesses. A stamp this server cannot verify — unparseable, or
further ahead of its own clock than the 30 s skew allowance explains — is
**dropped**, not clamped: the duration helper floors at zero, so a fast-clocked
sender would otherwise read a permanent `0s ago` on a sentence `toolsSince` has
already called `null` for that same reason. And `between tool calls` is only
said of a loop that is between them — a blocked or idle row with no live tool
gets no tool clause at all.

Beside it, **two independent chips** — a **count** and a **wait** — since
live-row v3 PR 2. Each is drawn on its own terms and both can appear at once,
which is the ordinary shape of a delegating loop that is also doing its own
work: `12 tools · waiting on 4`.

| chip | drawn when | reads |
|---|---|---|
| count | `toolsThisTurn` is a non-negative integer | `12 tools`, `1 tool`, `64+ tools` at the cap |
| wait | working **and** ≥1 agent running | `waiting on 4` |
| — | `toolsThisTurn` is `null` (no count) / no agents running (no wait) | nothing at all |

**The count is `toolsThisTurn`, not `toolsSince`.** The campaign's rule is that
every actor on the panel answers one question — *how much has this one done in
its current stretch of work* — and for a main loop that stretch is its current
prompt. The sentence's own staleness (`toolsSince`) is still served and still
spelled out in the sentence's tooltip; it is no longer a chip on the row. The
count is a **lower bound** and saturates at 64, the size of the ring behind it,
drawn as `64+` — the label is the ring, so the number and the chip cannot
disagree. Both chips are drawn only on ladder row 1: on row 2 the tool tail
already renders the same count (`Bash · 12 tools`) and a chip beside it would
print the number twice.

**The wait used to be the count's other branch and is not any more**, and the
split is load-bearing rather than tidy. The old rule fired the wait only on
`toolsSince === 0` — a loop that had made no call since it last spoke, which was
exactly the loop worth calling blocked. Counting the *turn* instead makes that
zero unreachable on the only row that could show it: a `Task` dispatch is itself
a counted `PreToolUse`, so a delegating turn has at least one by construction.
The wait is now read off the session's own agent rows, which come from the
transcripts rather than from the memory-only ring — so, unlike the count, it
survives a restart intact and is drawn beside an unknown count without guessing.

The counter is deliberately allowed to say **"I don't know"**, and `null` is
that answer, distinct from `0`. A zero is a claim — the ring was watching and
the loop did nothing — and `0 tools` is how the row draws it; `null` draws no
element at all, never a placeholder and never a zero. The ring lives only in
memory (it is stripped from the
disk mirror, while the tool tail beside it is restored), so for the first
minutes after a `make restart` a session that has made twenty calls since it
last spoke has an empty ring; each record therefore remembers when its ring
started watching, and a sentence reports `null` unless it lands a full 30 s
**inside** that window. The allowance is added rather than subtracted on
purpose: the sentence's stamp and the window's are different machines' clocks,
so anything closer to the edge might have had its aftermath missed, and a
sentence written in the first 30 s of a ring's life reading `null` is the cheap
error. The expensive one is a zero on a session that is busy, which is the one
error the counter must not make: it exists to be trusted about whether a
quiet-looking loop is working. The mirror image is guarded too — a sender whose
clock runs minutes ahead of the dashboard's stamps its transcript ahead while
its tool events are clamped to `now + 30 s` on arrival, which would sort every
call below every sentence and read `0` forever, so a sentence further ahead of
this server than skew explains is `null` as well.

One **transient** is inherent, and the row is drawn expecting it. `said`
comes from the database and therefore lags the transcript by the ingest tick
(**~48–70 s, measured on production**), while the ring is real-time. So in the
window after the loop writes a new sentence S2 and before ingest sees it, the
row serves the *previous* sentence S1 alongside a count of the calls made since
S1 — every one of them true, and together an invitation to read "it stopped
narrating and kept working" about a loop that is narrating fine. It clears
itself on the next tick. It is not a bug to fix here: the sentence is
DB-derived by design (that is what makes it the same prose the drill-down
shows), and pairing a real-time count with a DB-derived instant is the trade.

**The whole tree folds, per session**, behind a ▸/▾ **twisty** at the head of the
parent line — the same glyphs the idle fold uses one level up. Its default is
the state of the session's agents, not a constant: a fan-out with **anything
still running** draws open, one that has **entirely returned** draws collapsed,
because the panel's job is the sessions doing something and a finished fan-out
is history. Touching the twisty overrides that for as long as the session lives.
The default is affordable only because expanding does no work — every agent row
is already in the payload. Its **hit box is the full height of the row**, not
the 15px of the glyph: everything else on that line navigates, so a press that
lands a few pixels high used to cost the reader the page they were on.

A **collapsed** block renders exactly like a session with no agents plus one
chip: `3 agents · 2 running`, accented while anything runs and muted once
nothing does, with the session's own tool tail back on the parent line and no
`main loop` row. The chip is a **status indicator, not a second control** — it
sits inside the parent row, so clicking it opens the session like the title
beside it; the twisty is the only thing on the row that toggles.

The state behind it is a `Map<sessionId, boolean>`, and the map is the point:
absent means *untouched, follow the default*, `true` and `false` mean the reader
chose. A membership Set could not tell "absent because untouched" from "absent
because collapsed", so a collapsed block whose session still had a running agent
would re-open on the next 10 s render — the reader's click undone by the poll,
four times a minute, on exactly the sessions worth collapsing. (The idle fold
gets away with a Set because its default is uniformly closed.) It is pruned
against every payload alongside the `+N more` set, so a recycled session id
follows the default rather than inheriting a stranger's collapse, and the toggle
repaints through the registered `repaintLive` — the poll is otherwise the only
renderer, and a click would look dead for up to ten seconds.

Three things return a block to *untouched*, and between them a choice cannot
outlive what it was made about. The session leaves the payload. **The session
reports no agents at all** — the wave boundary: the choice was made about a
fan-out that has since been torn down, the collapsed block draws no twisty while
it has nothing to fold, and a brand-new fan-out hours later must not start
silently folded. Or the reader **toggles back to what the default would have
given anyway**, which is an undo rather than a new standing order: without that,
collapse-then-reopen turned "untouched" into a permanent `true` and the block
went on drawing a finished fan-out for days. A **one-poll flicker** — a payload
that momentarily reports zero agents for a session that still has them — is
therefore enough to reset the choice; accepted, because the same flicker already
re-renders the block flat for that poll, and the alternative is state that
outlives its subject.

The first **6 agent** rows show and the rest collapse behind a `+N more` row
that expands in place — the cap counts agents only, so a session with a main
loop and 6 subagents draws 7 rows before anything collapses. Expanding is itself
capped at **40** rows; past that the row reads `show fewer · N not shown` rather
than truncating silently. A session that shrinks back under the cap **forgets**
its expansion (there would be no `+N more` row left to collapse it, and it would
otherwise re-expand by itself the next time it fanned out) — including while its
tree is **collapsed**, which is the one shape where the reader can see neither
the rows nor the `+N more` row that would clear it. That state is otherwise
independent of the twisty's: collapsing a block does not throw away which of its
agents the reader asked to see. A **folded** ghost keeps its one line, renders no
tree and gets **no twisty** — the fold wins — and a session with no agents keeps
the shipped one-line shape with its tail on the session line.

**The twisty's column is on every session row**, though, whether or not that row
has a control to put in it: a session with a tree gets the twisty, one without
(including a folded ghost, and one between fan-out waves) gets an inert slot of
the same 12px. Every session therefore starts at the same x and only real
children indent past it — the same rule the money rail applies to the right edge,
and the same idiom the projects tree uses for its own twisty. While the column
was conditional, a session that happened to be delegating sat 20px right of one
that wasn't, and adjacent sibling sessions read as parent and child: on a real
panel `muninn` rendered as an apparent subagent of the unrelated
`meadow-e2e-tests`, its name 2px from its own children's and 20px from its
siblings'. The slot carries no `data-twisty`, so it is invisible to the click
routing below, and `pointer-events: none`, so a click in that column belongs to
the row.

**A child row hangs under its parent's name.** The subagent indent is 36px,
which puts a child's dot at the same x as the project name on the session line
above it — so a fan-out reads as belonging to the session whose name it starts
under. It was 24px, a 4px step against the parent's dot, which was legible only
because the ├/└ connector, the smaller dot and the cost-only rail were carrying
the nesting; once the gutter above made the panel's left edge uniform, that 4px
was the only containment signal left on the page. The connector's vertical rule
stays put at the twisty's column whatever the indent is — that is what makes it
read as descending from the control — so the elbow's horizontal tick is what
widens to reach the deeper rows.

The block is also the **click target**, and that is not a detail. The panel is
re-rendered every 10 s and `swapLivePanel` keeps the node of every session still
present, copying the fresh children into it — so a block keeps the handler it
was created with for as long as its session lives, while its contents are
replaced wholesale. There is therefore exactly **one** handler shape, bound to
the block, for every session on the panel whether it has agents or not: a
session rendered flat that later fans out would otherwise keep a "go to the
session" handler and send every click on its new children to the parent. The
handler routes **positively**, and **controls before links**, in this order:
`[data-twisty]` opens or closes the session's tree (and navigates nowhere — it
reads the state it is toggling off the element's own `data-twisty`, never
recomputing it from the payload the block was born with, which the swap does not
refresh), `[data-more]` toggles the cap,
`[data-agent]` opens that agent's drill-down, `[data-parent-row]` opens the
session, and anything else (a press that straddled a swap and released on the
block itself) is **dropped**. The order is load-bearing: every branch matches
with `closest`, so a control drawn *inside* an agent row matches both selectors,
and testing the row first would navigate away from a button whose only job is to
toggle. The inverse rule — navigate unless the target is a child — is what would
turn a straddled click into a wrong one. Child rows never carry `data-session`:
a second one per session would collide in the swap's keep map. The swap defends
itself against that anyway, since the id comes from a payload this dashboard
does not author — a **duplicated** `data-session` drops out of the keep map
entirely, so both rows render fresh and the worst case is a lost node identity
rather than a row deleted from the page.

### The narration log

The sentence on the `main loop` row is the head of a list, and the row's own
**`▸` twisty** opens the rest: that session's sentences, **newest first, each
with the clock it was written at**, from `GET /api/session-prose?id=`. **Closed
by default**, fetched on expand, capped at **50 lines** — the heaviest sessions
in the corpus hold 228-338 assistant rows, and a twisty that unrolled 338 lines
under one live row would push every other host off the page (the same argument
`LIVE_AGENT_EXPANDED_MAX` makes about subagent rows one level up). It is
**session-scoped**: a compacted session's prose either side of the compaction is
one list, undistinguished.

A full 50 lines measures **992px** at 1400 and **1829px** at 393, so the log
itself **scrolls at 380px** (`max-height` on `.live-prose`) — 19 lines and 10
lines respectively — rather than pushing the rest of the page away. The cap in
the route bounds what is *served*; this one bounds what is *shown*. Each line's clock is the app's own `HH:MM`, tabular-figured so the text
column starts at one x all the way down; a line from a different calendar day
than the newest one widens to `MM-DD HH:MM`, because **2.5 %** of 50-line
windows span more than a day (the worst, 122 days) and a bare clock there is a
time with no day attached. The **first** line is marked as the one the row above
is showing — by position, since the corpus has sessions emitting four sentences
inside one second and matching on the stamp marked them all.

The control is drawn **only on ladder row 1** — beside a sentence. A `said` is
proof the session has at least one ingested assistant line, so a twisty next to
one always opens onto something; on rungs 2-4 there is no ingested prose at all
and the control's only possible answer would be "nothing written yet".

**The rows live in module state, not in the DOM, and that is not an
optimisation.** The panel is a pure function of the payload plus this module's
state, and the poll swap replaces every child of every block — so rows fetched
straight into the page would be deleted by the next tick, within 10 s, while the
reader was still reading them. The log therefore has **five** pieces of state
beside the tree's: the open-set, a per-session **row cache**, a failed-fetch
flag, the **re-fetch marker** (which `said.atIso` each session has already been
asked about), and an in-flight set.

The first four are **pruned** against every payload, like the expansion state
above them, and **reset at the wave boundary** — where `liveTreeOpen` is
dropped for a session reporting no agents. The cache is the one that would
show, since it otherwise holds a departed session's prose for the life of the
tab and a recycled id would open onto it; and since the twisty only exists on
the `main loop` row, an open log left across a gap between fan-outs springs
back hours later showing the previous wave's sentences for one paint.

**The in-flight set is deliberately not pruned.** It is not a record of
anything on screen — it is a live claim that a request is outstanding, owned by
that request and cleared by its own `finally`. Dropping the id mid-flight
re-opens the window the guard exists to close: a session that leaves the
payload and returns one poll later (a fold, a reap that undoes itself, a host
that misses a beat) would clear it, let the re-open fire a second concurrent
fetch, and the two would land in whichever order the network chose — measured,
with the older answer overwriting the newer.

**An open log re-reads when the row's sentence is newer than its head — it does
not prepend.** `/api/live` carries only the head sentence while ingest runs on a
~1-minute tick, so a tick routinely lands **several** sentences at once:
measured over the corpus's main-loop prose, **63.5 %** of consecutive sentences
are less than one tick apart. Prepending the head would silently drop every
sentence in between, and nothing on screen would reveal the hole.

A re-read is **not** 50 rows walked off an index: `idx_message_text_session`
indexes `session_id` alone, so the plan is an index seek plus a `TEMP B-TREE`
sort over *all* of that session's assistant rows, with the 50 taken off the top
(338 rows at the corpus's worst, **1 ms** measured). It is cheap because a
session is small, not because the limit is.

So: **one fetch per expand, plus one per newer head while open**, and an open
log on a quiet session costs nothing at all however long it is left open. That
bound is enforced by the re-fetch marker, not merely implied by it — the
staleness test runs on every paint including the one that *follows* a fetch, so
a route whose answer never catches up to `said` (a query divergence, a cursor
reset) once spun at a measured **1,768 requests in 35 s** from a single tab. A
fetch issued for a given `said.atIso` disarms the trigger for that value; only a
new sentence on the row above re-arms it. The reader's own click is not gated on
the marker, so re-opening is still the retry.

Three empty-ish states are drawn differently, because collapsing them is how a
reader learns to distrust the panel: `reading this session's lines…` for an
unresolved fetch, `nothing written yet` for a genuinely empty answer, and
`couldn't read this session's lines` for a failure. A failed fetch is still
cached **as empty** — a missing entry would make the staleness test true forever
— with a flag beside it carrying the difference, since "nothing written yet"
under a row that is visibly showing a sentence is the panel contradicting itself
in the space of two lines. Closing and re-opening is the retry.

**The control is `data-prose-twisty`, with its own branch ordered above
`[data-parent-row]`.** It sits inside the `main loop` row, which carries
`data-parent-row`, so an unrecognised control there falls straight through to
the drill-down navigation. Re-using `data-twisty` would be worse than useless:
`closest()` matches the element itself, so the **tree's** branch would fire and
collapse the block — deleting the very row the control is drawn on.

**The log draws inside `.live-kid`** and adds no indent of its own. That element
already pays the child column (36px; 20px under the phone query) and its
`::before` draws the tree's vertical at `left: 13px` straight down past the log
to the agent rows below. The log's own margin is therefore the row's 6px padding
and nothing more, so its left rule lands under the main-loop row's dot and the
two verticals read as two different things — the tree's spine and the log's left
edge — rather than as one doubled indent. Its lines **wrap**, the one place this
feature departs from the row above it: every tail on this panel is one clipped
line because it shares its row with the money rail, and the reason to open the
log at all is to read the sentences the row ellipsised. Times are **clocks, not
ages** — the rows on the panel are all "3m ago" because they are about now,
while a log is a column of moments and five relative ages down a column are
unreadable. The head line is marked in the accent, because the row directly
above the log is showing it and it would otherwise read as a duplicate of that
row rather than as its source.

## Needs attention: the red dot

The state machine above can tell a *busy* session from a *quiet* one. It cannot
tell a quiet session that finished from a quiet session that is **blocked on
you** — both have frozen counters and a frozen transcript, which is exactly the
case where looking at the panel is least useful and most tempting.

Claude Code has a hook for precisely that moment. The **`Notification`** hook
fires when the CLI needs the human: a permission prompt (*"Claude needs your
permission to use Bash"*, raised once the prompt has gone **6 seconds**
unanswered — answer faster than that and no hook fires at all) and a turn left
waiting for input past the idle timeout (60 seconds by default, and
configurable). `scripts/capture-needs-attention.sh` reads the hook's JSON on
stdin and POSTs `{ host, sessionId, message, capturedAt }` to `/api/attention`;
the session's row goes **red**, sorts to the top of its host group, and shows
`waiting 3m` plus a short excerpt of the hook's own message.

**The idle timer is the exception, on an armed session.** Its notification
(`idle_prompt`) fires 60 seconds after *every* `Stop`, so it cannot tell a
session that stopped to ask you something from one that simply finished — and
once the hooks tell us the session is idle, `Stop` has already dated that
exactly. Letting it through turned every session anyone walked away from red for
half an hour, in the same colour and at the same sort priority as one blocked at
a permission dialog, and overwrote the row's true idle age. So a told state
outranks it in both directions (see `/api/attention` above), and **red now means
the CLI is asking for a human**. Sessions with no hooks keep the timer, since
there it is the only signal there is.

**Not every `Notification` is a request.** The same event carries informational
notifications — `agent_completed` (*"code-reviewer finished"*), `auth_success` —
and a stamp for one of those would paint a *working* session red, top of the
panel, unfoldable for half an hour: the exact inversion of the distinction this
feature draws. So the subscription is filtered twice. The hook's `matcher` tests
`notification_type` and names only the request-shaped ones
(`permission_prompt|idle_prompt|agent_needs_input|worker_permission_prompt|elicitation_dialog|elicitation_url_dialog`
— an exact alternation, which is the CLI's fast path), and the capture script
re-checks the type itself and exits 0 silently on anything else, so a matcher
loosened back to `"*"` by a merge or an older snippet cannot restore the bug.

**Clearing it is the hard half, because nothing fires when you answer.** There is
no counterpart hook, so the stamp is cleared by *evidence that the session moved
again*:

- a **counter advance** on a heartbeat, *latched* and acted on at the first fold
  15 s or more after the stamp (`ATTENTION_CLEAR_GRACE_MS`) — the tool call that
  *raised* the prompt cost tokens, so the beat that straddles the prompt
  routinely carries an advance from the work that led to it, and clearing on that
  beat made the red dot live for less than one heartbeat period. The grace delays
  when the advance is *acted on*; it never discards it, or a prompt approved in
  the first few seconds (advance, then quiet) would leave the row red until the
  30-minute backstop;
- **main-transcript growth** stamped more than 30 s after the prompt. This is an
  instant-vs-instant comparison, so it is naturally lag-tolerant: a Mac Pro's
  answer row carries the moment it was *written* and clears the dot whenever it
  eventually lands, ~2.5 min later. The 30 s is `MAX_SIGNAL_SKEW_MS` of margin,
  because the row's timestamp is the *remote's* clock and the stamp is the
  server's — a host running a few seconds ahead would otherwise have the prompt's
  own `tool_use` row answer the prompt;
- **30 minutes** (`ATTENTION_STALE_MS`), the backstop for a prompt answered on a
  machine whose heartbeats then stopped (terminal closed, laptop shut). Remote
  *silence* never clears a stamp — only this bound does.

Two consequences worth stating outright. A needs-attention session is **never
folded away**, however long it has been quiet: quiet is the point, and the fold
exists to hide ghosts. And because a forgotten stamp would then own the top of
the panel forever, the stale bound is deliberately the **same 30 minutes** as
`IDLE_FOLD_MS` — a decayed stamp lands in the collapsed idle line in one step,
rather than sitting amber for another half hour first.

## Probably finished

A session that was `working` for more than **5 minutes**
(`FINISHED_HINT_MIN_WORK_MS`) and then goes quiet gets a transient
`finishedHint`, rendered as a muted `· probably finished` next to `idle 2m`. It
is a **hint**: nothing in the transcripts says a session finished, so this is the
*shape* of a finish (a long working spell that ended), shown for the first 5
minutes of the idle spell (`FINISHED_HINT_WINDOW_MS`) and then dropped.

The window is counted from the **backdated** instant the session went quiet, not
from when anything noticed, so a session that finished twenty minutes ago while
no browser was open does not announce itself as freshly finished at the next
poll. Anything below the 5-minute floor is an ordinary turn boundary — a session
flips working/idle several times a minute in conversation, and hinting on each
would make the marker mean nothing. No sound, no push: the marker is on the page.

Two idle flips deliberately earn **no** hint. A session tombstoned by a
`SessionEnd` (a `/clear`, a logout, a closed terminal) did not *finish* — it
exited, and its row leaves the payload in the same fold, so the hint would point
at nothing. And an idle reached by the **decay** (`inferred`) is the dashboard
admitting every event that would have ended the turn was lost: it fires ten
minutes after whatever really happened and cannot tell a finish from a kill. The
row still says `· inferred`, which is the honest statement; a "probably
finished" push is not.

## Rollout, forwarding and the reaper

Installing the hooks that produce all of the above, forwarding the two
attention-worthy events off the page, and the pid reaper that removes sessions
which died without saying so, are in [live-hooks.md](./live-hooks.md) — start
with its [Setup, in order](./live-hooks.md#setup-in-order) checklist.

## Live subagents (`agents[]`)

Each live session carries the subagents it has recently been running, rendered
as **indented rows under their parent** (see *The subagent tree* above) and
feeding signal 3. Per agent:

| field | meaning |
| --- | --- |
| `agentId` | the subagent's own id (`a` + 16 hex), the same one `subagents/agent-<id>.jsonl` is named for |
| `agentType` | its type, `COALESCE`d from `agent_types` (the agent's **own** transcript, available from its first assistant line) over the `agent_links` join (which needs both halves and so only resolves once the agent is finished). **null** only in the seconds-wide window before that first line is ingested, and for legacy transcripts that predate `attributionAgent` — rendered as a provisional untyped row, never as an error |
| `skill` | the skill the launch happened inside, when the link half recorded one |
| `description` | what the **launching call** asked this agent to do (`review:correctness`), from `agent_links.description` — the only thing that tells three simultaneous `opus-finder` rows apart. Sanitized and capped at 80 chars on the way into the DB, served unescaped (the panel appends it as a text node) and rendered **as nothing at all** when null, never as a placeholder. Where it renders it is **recoverable when clipped** — the full text is both the label's own `title` and a clause in the row tooltip, like every other truncatable cell on this panel. Several links can resolve to one `agent_id` (a resume, a re-delivered result half); the live query takes the **newest link row that says anything** whole (`MAX(rowid)` per agent, over the rows with a non-null payload), so the label, the type and the skill on a row always come from the same launch — and an empty result-half row landing later cannot blank an agent back out. The column is **forward-only**: it is filled from the launch lines ingested since it shipped and deliberately not backfilled (a backfill means a cursor reset, and a cursor reset rewrites `messages.host`), which the live panel does not need — it only ever shows agents from the last few minutes. Null is therefore routine, and mostly means one of: the launch carried no description, or the agent is **synchronous** and not linked yet (the description is on the launch line keyed by `tool_use_id`, and the `agent_id` that joins it arrives only on the result line — at launch for an async dispatch, on return for a sync one). The session page's full-history labels still come from a transcript read (`collectAgentDescriptions`), which is unchanged |
| `model` | the agent's dominant (max-cost) model across its rows |
| `state` | `running` \| `just-finished` (see below) |
| `tokens`, `costUSD` | the agent's **full** totals, over its whole history — never over the selection window, or a running agent's cost would fall as its early rows aged out |
| `startedAt` | its genuine first row, likewise unbounded, and the row sort key (after the running-first rank) |
| `toolName` | the tool **this agent** was last seen on (`Grep`), from its own `PreToolUse`/`PostToolUse` events. A subagent's tool hooks carry the *parent's* `session_id` — which is why they may never write the parent's tail — but their own `agent_id`, so they are kept keyed by agent instead of dropped. **null** for an agent on an unarmed host, for one whose `SubagentStop` has landed, and for one nothing has been heard from for 30 minutes (`IN_TOOL_MAX_AGE_MS`, applied **on read**, since an ESC interrupt mid-tool emits no closing event at all). Sanitized and capped exactly like the session's tail, on ingress and again on the way back off the disk mirror; the map is bounded at 32 agents per session, least-recently-active evicted first |
| `toolSummary` | the one scalar out of that call's `tool_input` (`phase( src/ --type ts`), ≤120 chars, null on the same terms as `toolName` and served **unescaped** for the same reason the session's is — the panel appends it as a text node |
| `toolCount` | **how many tool calls this agent has been observed making** (live-row v3 PR 2), drawn as the row's own `7 tools` chip — the agent's answer to the same question `toolsThisTurn` answers for the main loop. Its window is "since this dashboard first saw this agent do anything", and the counter entry's **existence is that window**: no entry means `null`, which draws **no element at all** — never an em dash, never a `0`. Nothing is compared against a timestamp, deliberately (an agent has no prompt of its own to anchor to, and comparing its transcript `startedAt` against the ring's server-clock window is the cross-clock bug this repo shipped once). Counted from `PreToolUse` **only**, gated on `tool_use_id` **and** `tool_name` — the tail above it is written from `PreToolUse` *and* both `PostToolUse` variants, so counting beside it scores every call twice, and it refuses a name-less event for the reason the tail does, so the chip never claims a call the cell beside it has no evidence of. That branch dedupes **Pre against Post and nothing else**: the `tool_use_id` gate is on the id being *present*, not on its identity, so a **re-delivered `PreToolUse`** bearing an id already counted increments again — the one direction in which "at least N" can read high, and the reason an id-set dedupe (unbounded per-agent memory) was priced and declined here exactly as it was for the main-loop ring. Unlike the loop's it **does not saturate**: the bound that protects the map is 32 agents per session, on the ingress's axis, not on how busy one agent was, so an agent that made 200 calls reads `200 tools` while the loop still reads `64+`. A **lower bound** all the same — hook POSTs are fire-and-forget. Unlike `toolName` it **survives that agent's `SubagentStop`**: the panel keeps drawing a returned agent as a `just-finished` row, and blanking the count there would empty most of a landed fan-out. Its only removals are the read-side 30-minute age-out (which **filters a copy** and leaves the stored entry alone, because an entry dropped and later re-created restarts at 1 and reports a confident wrong number) and LRU eviction past 32 agents — the one case that *can* be wrong, which the chip's tooltip states. **Stripped from the disk mirror** like the ring: a count restored from a previous process's observations is exactly what the nullability forbids, so for the first minutes after a `make restart` no agent row draws one |

`state` comes from `agentLiveState`: **`running`** = still writing rows inside
the (lag-compensated) 90 s working window with no recorded finish after its last
row; **`just-finished`** = its parent recorded it returning, kept for
`AGENT_LINGER_MS` (3 min) and then dropped; **dropped entirely** = too old to be
either, which includes an agent that stopped writing without ever returning
(crashed or cancelled) and every agent of a long-idle session — a stale agent
must never vouch for a session, or a folded ghost would unfold itself.

**How a finish is detected**, which is not what it looks like. The obvious
discriminator — the presence of an `agent_links` result half
(`toolUseResult.agentId`) — is wrong for async launches: the CLI writes that
line at **launch** time with `status: "async_launched"`, so reading it as a
finish marks the agent done the instant it starts. Synchronous launches are
**not** a legacy shape, though: they are roughly half of the result lines in the
local corpus and coexist with async ones in the same day's transcripts, and for
those the same line genuinely *is* the return. So a finish is either a
**terminal `toolUseResult.status`** or a
`<task-notification>` naming the agent under `<task-id>`. Terminal means the
whole set — `completed`, `failed`, `killed`, `stopped` — because a failed agent
has stopped just as thoroughly as a successful one, and some samples only ever
emit `failed`. Notification task ids are required to have the agent shape
(`a` + 16 hex): a backgrounded `Bash` is also a "task" and gets its own
notification with a short id, which is not an agent and must not enter
`agent_types`.

Since PR 8 there is a **second, exact writer**: a `SubagentStop` hook event
carries the agent's own `agent_id`, so an armed host files the finish within a
second of it happening instead of waiting for the transcript to be ingested
(minutes, for a pushed remote). It is a second writer to the same greatest-wins
column, not a replacement — a host with no hooks pasted still gets every finish
from the transcript path above. Two filters keep it honest: a `SubagentStop`
with an **empty `agent_type`** is Claude Code's internal title/summary agent
(it trails almost every `Stop` by ~2 s with a fresh id) and is ignored
everywhere; an `agent_id` the session was **never seen running a tool call
for** is ignored too — filing it would mint an `agent_types` row keyed on an id
no transcript will ever type; and the id must match the scanner's own
**`a` + 16 hex** agent-id shape, which is what stops an unauthenticated ingress
inventing `agent_types` vocabulary (the id charset alone admits `constructor`
and every other `Object.prototype` key). The id always comes from the hook
**payload**; `agent_transcript_path` — sent on `SubagentStop` only — is a
cross-check only, because ~8% of agents write to a flat project-level path that
a path-shape rule would drop.

The write itself is **buffered, not done on the request path**: the finish goes
into a small bounded in-memory queue (256, drop-oldest) that the recurring
ingest tick drains. `upsertAgentType` was the only DB write any handler did, and
this process opens SQLite behind `busy_timeout = 60000` — a write arriving while
the sync job holds the lock would stall *every* route for up to a minute over
one agent row. One tick of freshness is the right price: the agent rows are
DB-derived and lag-bound anyway, and even a tick late this beats the transcript
path by minutes.

`finished_at` is **greatest-wins**, not first-wins: an agent can be notified and
then resumed (~2 % of real task ids carry two terminal notifications more than a
minute apart), so the latest terminal instant is the one worth comparing against
the agent's last row. That comparison carries a ~1.5 s tolerance, because the two
instants are written by different processes into different files and a 1 ms
inversion would otherwise flip a finished agent back to `running` for a full
window.

### What an agent last said — built, not yet served

Live-row v3 PR 3 builds the mechanism behind a per-agent sentence and **changes
no payload**: nothing on `/api/live` calls it yet. The field and its renderer
land together in PR 4, because serving model prose for every live subagent over
an unauthenticated route with nothing drawing it is the shape this repo already
refused once (see the privacy note in [api.md](./api.md)). What exists today is
`src/agent-prose.ts`, `Store.liveAgentFiles`, and `tailScan` in
`transcripts.ts`, all under test.

**What PR 4 will narrate: agents *and* every non-folded live session.** The scope
was decided here rather than left to be discovered, and it has a **session-side
half** as well as the per-agent one this section is mostly about. Today `said` is
gated twice — the query is filtered to sessions that have recently-active
subagents (`routes.ts`), and the emission is skipped again when
`agents.length === 0` — and PR 4 **lifts both**, since lifting either alone still
sends those rows `said: null`. What it does *not* lift is the `folded` half of
the emission gate: a days-idle ghost still narrates nothing. The reason is the
panel's own claim — that one glance tells you what every actor is doing — which a
narration appearing only under sessions that happen to be delegating answers for
a minority of rows, leaving the rest on a tool name that says what is being
touched and never what for. The cost is measured, not assumed: running
`sessionsLastProse` for every beating session instead of the delegating ones
costs ~0.010 ms per added *ghost* row and ~1.0 ms per added *heavy* one (162-338
assistant rows), so a realistic 8-row panel pays roughly 0.5-7 ms per poll. The
exposure it widens is recorded as a deliberate acceptance in
[api.md's privacy note](./api.md#privacy-note), and
bounded exactly as `said` already is: one `sanitizeOneLine` pass at 240 chars, no
second copy.

**It has to be a file read.** `message_text` — the table `said` comes off — holds
**main-loop prose only**: the extractor drops sidechain entries by contract, so
a subagent's own words are indexed nowhere and the only copy is the
`agent-<id>.jsonl` the CLI is appending to right now. So this is the one thing
on the live panel that cannot be a query, and it is the reason `/api/live`'s
"no disk I/O" invariant is **deliberately** given up when PR 4 turns it on.

**Its own file or nothing.** The file comes from `Store.liveAgentFiles`, which is
`sessionAgentFiles` batched over the `(session, agent)` pairs `liveSessionAgents`
already computed inside `agentWindowMs` — same rule, same `HAVING file IS NOT
NULL`: the agent's own `agent-*.jsonl`, or the agent gets **no sentence** (it
keeps its count and its tail). A bare newest-`source_file` would be the *wrong*
value rather than a coarser one, because an agent's rows can also appear in its
parent's transcript (inline sidechain lines carry the agent id) and in a flat
project-level path — and tail-reading the parent's file prints the **main
loop's** newest sentence on the agent's row as the agent's own words. A fallback
ladder can cover a missing sentence; nothing covers a wrong one. Two further
guards make that failure impossible rather than unlikely: the scan requires
`isSidechain` on the entry (a main-loop line has none) and rejects an entry whose
own `agentId` names a different agent. In the corpus since 2026-07-01 all
**2,471** agents have their own file, none spans two, and all **3,737** prose
entries across 412 sampled agent transcripts carry both `isSidechain` and an
`agentId`.

**The read is a window off the end.** `tailScan` is `headScan`'s mirror image and
the first backwards reader in this repo: it takes the last *N* bytes, drops the
leading half-line (a byte offset lands mid-record, and that is also where a
sliced UTF-8 sequence is confined), and walks complete lines newest-first until
the caller says stop. Its cost is the window, not the file — 32 KB whether the
transcript is 412 KB or 100 MB.

**The ladder, and what it is really worth.** 32 KB first, then one 128 KB retry,
then nothing. Measured at the **end of a finished** transcript, 32 KB finds a
sentence for 97.86 % of 2,471 agents and the retry lifts that to 98.54 % — but
that is the flattering question. Asked the question the panel actually asks
(3,090 instants spread through 618 transcripts, "how far back from *here* is the
newest thing this agent had said by then"): **18.0 %** of instants have no prose
at all yet — a subagent's opening move is a tool call, and the median transcript
holds just 5 prose lines in 354 KB — and of the 82 % that do, 32 KB reaches
60.4 %, 128 KB 83.0 %, 512 KB 98.5 %. So roughly half of live agent rows will
carry a sentence at any moment, and that is a fact about how subagents write,
not about the window. A third 512 KB rung is left to PR 4 to decide with the
panel in front of it (1.70 ms/read against 0.64 ms at 32 KB, paid by exactly the
agents that miss and therefore never hit the cache).

**Three bounds keep it on a 10 s poll.** *Windowed*, above. *Cached*: keyed on
the file's `(mtime, size)` — an agent transcript is append-only, so an unchanged
pair means the newest entry is the one already remembered, **including when that
was a miss**; a warm poll costs one `stat` per agent (0.0022 ms) and no reads.
*Capped*: at most **32** agents read per poll (the busiest minute in the whole
corpus had 27 agents writing at once), shed **most-recently-active first, ties by
agent id** — a stated total order, because the server cannot know which rows the
client draws (twisty state is client-only) and an unordered shed would make the
same agent gain and lose its sentence between two polls of an unchanged panel.

**The sentence keeps its own timestamp.** `{ text, atIso }`, exactly as `said`
does: `atIso` is the entry's own stamp, validated `Date.parse`-able (an entry
with an unreadable stamp is skipped in favour of an older one), and it is both
the "said 4m ago" the tooltip will print and the anchor PR 4 counts the agent's
tool ring against. That arithmetic is only sound because both stamps are **one
machine's clock**, and that holds for a **remote** agent too: the hook's
`capturedAt` is stamped by `perl -MTime::HiRes` on the machine running the CLI,
and the transcript stamp is written by that same CLI on that same machine — rsync
(`-az --delete`, so `-t`) moves the bytes and preserves the times, it does not
restamp them. Checked on the newest macpro agent transcripts: the last entry's
stamp matches the rsync-preserved mtime to 0.4-0.8 s in 4 of 5 (the fifth is a
file appended after its snapshot, which is sync lag, not clock disagreement), and
a macpro heartbeat's `capturedAt` sits 0.4 s from this host's receive clock —
the same figure as a local session's, i.e. the two machines agree far inside
`MAX_SIGNAL_SKEW_MS`. What sync lag delays is the **arrival** of both signals,
which the panel already declares per host, not their agreement.

