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

**On a phone (≤560px) the parent row's rail leaves the column** and rides at the
end of line 1 instead, at its own content width, so the session's cost sits one
gap right of the `% ctx` beside its age (phone campaign PR 3 — see [the phone
layout](./dashboard.md#phone-layout-portrait--560px)). It keeps declaring the
same track list, which `test/stylesheet.test.ts` still checks; the column it
protects is the one the **subagent** rails draw, and those keep their own
full-width line at that width. A session line has exactly one cost **in the
rail** and nothing to line it up against, which is what makes the trade cheap:
the full-width strip cost ~21.5px a row (129px across the harness's six) on the
panel a phone has the least room for.

> **One exception since PR 4, and it is a fold rather than a second cost.** A
> *collapsed* session line also carries the delegated figure on its
> `●●○ 3 agents · 2 running · $16.81` chip. That is not a second money cell — it
> is the agent rows' own rails, summed, standing in for the column the fold took
> off the screen, and it is drawn inside `.live-marks`, not in the rail. It is
> **not a share of the session's cost**: see [the subagent
> tree](#the-subagent-tree) for why the two figures come from different
> pipelines and must never be put in a part/whole sentence.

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
- **No model pill on a live row.** The `main loop` row one line below prints the
  same model, and since live-uniform PR 2 every non-folded row has one. Only a
  **folded ghost** keeps the pill — the fold draws no child rows, so there is no
  second row to read the model off.
- **The project, once per run of consecutive rows** inside one host block (never
  "seen anywhere": the panel is ordered by state and recency, so hiding a
  project's second appearance three rows down would read as a different session).
  It stands down on a row whose **title is also blank** — an untitled session
  already blanks its title cell, and suppressing both leaves a row identified by
  nothing. The suppression is a CSS cap on a cell whose text is still there, so
  the phone layout can hand the name straight back: down there the project *is*
  the identity. Since live-uniform PR 2 **it applies to the fold's ghosts only**:
  the run is broken by any block that drew child rows, and every live block now
  draws a `main loop` row, so a live row's project cell always prints. The width
  that gives back to `.live-proj` (up to 20ch per row) is the one width effect of
  that PR.
- **`attach` is a glyph** — `❯_`, ~26px against ~60px for the word, with the
  sentence kept as the link's `aria-label` and tooltip. It is a control, not
  information. **On a phone (≤560px) it is not drawn at all**: it opens a `ttyd`
  terminal, which a 393px screen with no real keyboard cannot use, so the
  control cannot do the thing it offers — and a control that fails when pressed
  costs the line it sits on as well as the press. The rule is one
  `.live-attach { display: none }` in the phone block; the desktop chip is
  untouched. See [the phone layout](./dashboard.md#phone-layout-portrait--560px).

Measured with `scripts/measure-live-row.ts` (headless Chrome against the running
dashboard, a fixed **eight-session** corpus, defects = starved identity cell +
clipped project + clipped prose, counted on **every row** — parent lines and
subagent rows alike):

| arm | live-row v3 | + the fix round |
|---|---|---|
| 560px panel | 7 | 8 |
| 780px panel | 4 | 5 |
| 1006px panel | 2 | 2 |
| 560px viewport (phone block) | 0 | 0 |
| 393x852 phone (iPhone 14 Pro) | — | — |

**These two columns are a historical record, not a reproducible run.** They were
measured against the corpus as it stood then; it has grown since (a narrated
table row landed with live-panel table support), so a fresh run reports its own
numbers — 3 / 1 / 1 / 0 / 0 at the time that row was added, all of them on the
corpus's deliberately long project name and none on the table row.

The phone arm is a **later addition** and has no column here: it landed after
both commits above, so there is no reading of it on either. It scores 0 defects
on the current tree — and that 0 says less than the others do, because the arm
exists to measure **height** (chrome above row 1, per-block heights, rows per
screen), which no defect count can show. See `docs/dashboard.md`.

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
own line, then its `main loop` row, then one indented row per subagent (dot,
type, **launch label**, model, age, its **count chip**, cost).
They used to be pills on the session's line, four at most, and they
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
   `nowrap`, unshrinkable and unbounded, and `acme-billing-reconciliation-v2`, a
   stand-in for a real 30-character project name, is 205px taken straight off
   the title. A ceiling alone did not fix that (`20ch`
   of the inherited 14px is 186.6px — it cut 18px), so the cell gets `min-width:
   0` too and contributes **nothing** to the row's minimum; the untruncated path
   is in its tooltip. The whole cell **clips** rather than overlapping, for the
   widths below where even that is not enough: the twisty column (12), the dot
   (8), a `12ch` title (90.7), the model pill at its ceiling (124.6), the age
   (68.3), `% ctx` (50.6) and six 8px gaps are a hard **402.2px** floor, and
   without a clip they spilled onto the markers and the rail. (It was **294px**
   before live-row v3, on a row with no twisty column and no `% ctx`.)
   **Since live-uniform PR 2 the pill term describes the FOLDED row**, which is
   the only row that still carries a model pill — a live row's model moved to its
   `main loop` row. The floor is therefore a **safe upper bound** for a live row
   rather than a measurement of one: it is 124.6px looser than the live row needs,
   and every consumer of the number below (the 30 % cap on `.live-marks`) wants an
   upper bound. It is left at 402.2 rather than re-cut per row shape, because two
   floors would be two numbers to keep in step for a cap that only one of them can
   bind.
2. **`.live-marks`** — what qualifies the row, in the append order that IS the
   priority order: the `compacting` chip, the honesty markers (`· inferred`,
   `· no hooks`), the collapsed block's agents summary, then the waiting
   session's own message or `· probably finished`. The attention message loses
   first because it is the longest thing here.
   **The count is no longer a member** (live-uniform PR 2): it joined this cell
   in live-row v3 PR 4 for the rows that had no `main loop` row to carry it, and
   every non-folded row has one now, so the chip is drawn there instead. A
   folded ghost draws no count anywhere — a decay to idle leaves the turn anchor
   standing, so it would otherwise print `12 tools` beside `idle 4h`.
   **The cell** `.live-marks` is capped at **30 %** of the row — the antecedent is
   the cell, not the count that just left it — or it would claim its full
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
   thing the row drops, and the attention message — the longest thing in the
   cell, and the one that wraps to its own line on a phone — is the right thing
   to lose first.
3. **`.live-rail`** — the one money column above (four until live-row v3). On a
   phone this cell is reordered onto line 1 beside the age and `% ctx`; only the
   subagent rails still draw a column there.

### The row shape: every live session has a main-loop row

**Since live-uniform PR 2 the shape does not depend on whether the session
delegated.** Every session the fold did not take draws a `.live-kids` block whose
first child is its `main loop` row, so the **model, the count and the sentence
are at one x on every row of the panel**. The session line is **identity, state
and money** and nothing else.

- **The twisty governs the agent rows only.** A collapsed block keeps its
  main-loop row (and therefore its model, count and sentence) and draws no
  subagent rows; its `●●○ 3 agents · 2 running · $16.81` chip on the parent line
  is still what says how much is hidden. **At ≤560px that is the default state**
  — see the twisty section below.
- **No twisty at zero agents** — a session that delegated to nothing gets
  `liveTwistySlot`'s inert column (12px on a desktop, **28px at ≤560px**, where
  the slot inherits PR 4's widened control), never an "expand 0 subagents"
  control. Its
  `.live-kids` carries a **`.solo`** marker class and the stylesheet drops
  `.live-kid`'s connector there: the rule and elbow are drawn at `left: 13px`, i.e.
  descending *from the twisty*, and there is no twisty on that block. (At ≤560px
  the connector is dropped on **every** block — see the phone layout — so there
  the marker class is redundant rather than load-bearing.) The **36px
  indent stays** — it is what puts a solo session's three facts at the same x as a
  delegating session's. The class is what the sheet keys on rather than child
  count, because a *collapsed* block also renders exactly one `.live-kid` and
  there the connector is correct. The class is keyed on **the same boolean the
  twisty is drawn from** (`nests`), not on a second `agents.length === 0` written
  out beside it: "no twisty to descend from" is the twisty's own condition
  restated, and two expressions for it would agree only by ordering luck.
- **`liveTreeDefaultOpen` keeps its meaning** (`agents.some(running)`, or a flat
  `false` on a phone — see the twisty section below) and now governs only the
  agent rows; an agentless session is not affected by it.
- **A folded ghost gets no `.live-kids` at all** — one line is what the fold is
  for. It is therefore the one row that still carries the **model pill** and the
  **tool-name tooltip** on the parent line: those branches were re-gated from
  `!tree` to `folded` rather than deleted, because a ghost has no second row to
  read either fact off.

The `main loop` row is **unconditional** — it is drawn even when the session has
nothing to report. Since live-row v3 PR 4 it is two lines rather than one cell of
a ladder:

| line | what is on it |
|---|---|
| 1 | `main loop`, the model, the **count** (`12 tools`), and then **either** the **wait** chip (`waiting on 4`, when there is a sentence) **or** one quiet cell saying why there is not |
| 2 | **the sentence**, `.live-say`, when there is one — except at **≤560px on a row that draws an attention message**, where it gives that message the line (see [The sentence line](#the-sentence-line)) |

**The count is emitted before the quiet cell, and that order is what makes the x
uniform.** The quiet cell is the row's one elastic member (`flex: 1 1000 auto`),
and `1000` is the *shrink* factor — the `1` in front of it is **grow**. Emitted
ahead of the chip, the cell absorbs the row's free width and pushes the chip to
the panel's right edge. **Measured** in headless Chrome against the running
dashboard, 1600px window / 698px panel: a sentence-less row put `12 tools` at
**x=619** while the row one line below it, which had spoken, kept it at
**x=208.5** — the same chip at two x, decided by prose. With the chip first,
**208.5 in both shapes**; its x is pinned by the nowrap cells before it
(`main loop`, the model). The ≤560px block has always rendered it this way
(`.live-krow .live-tool` is `order: 3`; the chips are order 0 — measured x=176.5
either way at 393px), so this is the desktop DOM catching up to the phone.

**The old rung 2 is gone, and that is the deliberate loss.** The ladder used to
fall from the sentence to `Bash · 12 tools`, because `said` arrives on the ingest
tick (~1 min) while a tool call is live. The count survives that fall — it is a
chip now, drawn on every rung — and the tool **name** moves into the row's own
`title`, one hover away. It was the cell the sentence had to share a line with,
and the sentence is the one thing on the row a reader is meant to read.

**The quiet cell is not removed.** `waiting on 4 subagents` is the only thing a
sentence-less delegating loop says about itself, and the `—` keeps a fixed row
from blinking empty; it is also the row's one elastic member, so without it a
sentence-less row is three nowrap cells and a fixed rail with nothing to absorb a
narrow panel. It is drawn exactly when there is no sentence, which is also why
the **wait chip** is gated on the sentence: the cell already says `waiting on 4
subagents`, and a `waiting on 4` chip beside it would be the same claim twice on
one line in two voices.

**And it does not claim to be idle when it is not.** A loop that is mid-call says
so — `on Bash · waiting on 2` rather than `waiting on 2 subagents`, and at
opacity `.78` rather than `.5`. It said "between tool calls" unconditionally
until PR 4's fix round, at half opacity, on rows whose own `title` one hover away
said `now on Bash`: two accounts of one loop contradicting each other, which is
the failure this row exists to prevent. The wait stays beside the tool name
because with narration off this cell is the *only* place it is drawn. A
`needs-attention` or `idle` row still names nothing — it is not "on" the tool it
stopped at, and its parent line already says what it is waiting for.

**And neither tooltip asserts rows that are not on the page.** Both of this row's
strings — the quiet cell's and the wait chip's — used to end "the rows below are
what is working", which was true by construction while a `main loop` row implied a
rendered fan-out beneath it. live-uniform PR 2 deleted both halves of that premise
(every session draws this row; the twisty hides the agent rows *without* taking it
along), so the clause is now derived from what the row knows — `agents.length` and
the same `tree` boolean the twisty is drawn from — in three states:

| the block | the trailing clause |
|---|---|
| no agents | **none at all**. A solo session's `—` cell said "its subagents below are what is running" — a fan-out it does not have and cannot have |
| collapsed | `the block is collapsed — open the twisty to see them` — the rows exist, the reader closed them, and the honest form of "below" points at the control that brings them back |
| open | `the rows below are what is working`, which is true exactly here |

### What the count says, and what it used to

**The count is a chip on every row of this panel now** (`12 tools`), and the tool
tail it used to live inside is **gone from every row** — live-row v3 PR 4 took it
off the parent line and off the `main loop` row, where the sentence line replaced
it, and the same PR's fix round took it off subagent rows too. It survived there
for one review round on the argument that an agent row has "no second account of
itself", which the PR itself falsified twice over: the agent's own sentence
tooltip already says `now on Grep`, and the row's `title` says it a third time.
Three actors each naming a tool is exactly the repetition the uniform line exists
to remove — and the tail was the copy that cost layout (measured on the
acceptance corpus, removing it took 780px from 4 counted defects to 2 and 560px
from 9 to 4, the deleted defects being that cell giving way).

| row | what says what it is doing |
|---|---|
| a session's own line | **nothing** since live-uniform PR 2 — identity, state and money only; its main-loop row one line down says it all. A **folded ghost** is the exception: no count, no sentence, and the tool name in the row's own `title` |
| the `main loop` row | the **sentence** under it, plus `12 tools` and `waiting on 4`; the tool name is in the row's `title` — or, with no sentence, in the quiet cell itself |
| a subagent row | its **own sentence** under it, plus `9 tools` beside it; the tool name is in the row's `title` (`now on: Grep src/` while running, `last tool call: …` once returned) |

**It replaced a command line.** The tail used to spend the whole cell on one
scalar out of `tool_input`, which is right for `Edit /src/server.ts` and wrong
for `Bash`, whose scalar is the command: an observed row read `Bash curl -s
"http://127.0.0.1:8787/api/live" -o /tmp/live.json -w "http %{ht…` — 120
characters of shell, clipped mid-format-string, to say a session is busy. The
count says that in eight characters and says something the command never did.
Two changes together got there; the second matters even where the first does not
apply:

- the count itself, which needs no query at all (see `toolsThisTurn` in
  [the API](./api.md)) — it was the answer for solo rows while the sentence was
  gated to delegating ones, and PR 4 lifted that gate so those rows now get both;
- **`description` before `command`** in the capture script's precedence list, so
  the summary that survives into the tooltip — which since PR 4's fix round is
  the only place it is drawn at all — is the model's own one-line summary of the
  call. **About one Bash call in six still has none** — 5,406 of 6,470 across every transcript modified
  since 2026-08-05 carry a `description` — so `command` remains the fallback and
  the raw-shell tail has not disappeared, it has become the minority case. It
  changes `Bash` alone — `Read`/`Write`/`Edit` have no `description` and still show
  `file_path`, `Grep`/`Glob` show `pattern`, `WebSearch` `query`, and `Task`
  already fell through to `description`.

**A subagent's count is never the session's**: the main-loop ring is fed by the
session's own `PreToolUse`, so drawing it on a child row would credit the main
loop's work to whichever agent happened to be on screen. An agent's own count is
`toolCount`, a separate per-agent counter, and it is a chip on the row.

**The gate is on the wait, not on the sentence.** The wait turns on
`state === "working"` — a `needs-attention` row is blocked on the reader, not on
its fan-out, and its parent line already says so; an `idle` row's turn has
ended, whatever outlives it. A sentence is not a claim about now, it is a
quotation carrying its own clock, so a blocked or idle session still shows what
it last said. The row also carries the **session's model**, so the tier split of
a delegating session (a Fable main loop over four Opus finders) reads inside the
block instead of off the pill at the far right of the line above. Near its
children's labels, not aligned with them — these rows are flex, with no shared
track. The two labels stay in different vocabularies on purpose: this one is the
heartbeat's display name, a child's is its raw model id.
Gating the row on the tail made it blink in and out on the parent's turn boundary
(the tail is null between tool calls), which shifted every agent row under it up
one line mid-poll and sent a click aimed at row N to row N−1.

The sentence on line 2 is `said` on the payload. It is **its own line**
(`.live-say`), not a cell on the row — that is what live-row v3 PR 4 changed, and
the [sentence-line section](#the-sentence-line) below is where its geometry,
clamp and routing live. It shipped as `.live-tool.said`, a modifier on the
tool-tail cell, which meant it inherited the four rules that sized and clipped
that cell and shared a flex line with the model, the chips and the rail — being
the only elastic member there, it was the one that gave way. It is **brighter**
than the quiet cell beside it (opacity `.92` against `.5`): the cell is a
placeholder, and this is the one thing on the row a reader is meant to read. It
does not ellipsise on one line; since live-uniform PR 4 it renders as a block
**clamped to the reader's chosen depth** (default 8 rendered lines — see [the
sentence line](#the-sentence-line)) and keeps its full source text in its own
tooltip.

**The sentence's tooltip is the line's other half.** Three things live only
there: the sentence's own clock (`3m ago`), the full text the clamp cut, and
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
| wait | working **and** ≥1 agent running **and** this row drew a sentence | `waiting on 4` |
| — | `toolsThisTurn` is `null` (no count) / no agents running (no wait) | nothing at all |

**The wait chip's third condition is the sentence**, and it is not a detail: with
no sentence the row draws its quiet cell instead, and that cell already says
`waiting on 2 subagents` in words. Two accounts of one wait on one line, in two
voices, is what the gate prevents — so with narration **off** the chip is gone
from every row and the cell is what carries the wait. (`api.md` states the same
gate on the field.)

**The count is `toolsThisTurn`, not `toolsSince`.** The campaign's rule is that
every actor on the panel answers one question — *how much has this one done in
its current stretch of work* — and for a main loop that stretch is its current
prompt. The sentence's own staleness (`toolsSince`) is still served and still
spelled out in the sentence's tooltip; it is no longer a chip on the row. The
count is a **lower bound** and saturates at 64, the size of the ring behind it,
drawn as `64+` — the label is the ring, so the number and the chip cannot
disagree. **The count is drawn on every rung now.** It used to be suppressed
whenever the tool tail drew, because the tail printed the same number itself
(`Bash · 12 tools`) and two copies on one row is worse than none — but the ladder
has no second rung any more (see above, and the tail is gone from every row), so
the chip is the only place this number appears and it is drawn wherever
`toolsThisTurn` is non-null.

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
lands a few pixels high used to cost the reader the page they were on. (That is
the **desktop** claim, and it does not survive into the ≤560px block, where
`.live-main` wraps and the twisty owns line 1's band only — see the tap box
below.)

**On a phone (≤560px) every fan-out defaults CLOSED, whatever is running.** That
is the one width-dependent decision this panel makes in script rather than in
CSS — `renderLivePanel(l, lim, narrow)` takes the answer as a parameter,
`webclient.ts` reads `PHONE_MEDIA` (`webshared.ts`, the sheet's own
`(max-width: 560px)` as a string, pinned against the stylesheet's media list by
`test/stylesheet.test.ts`) at both of its call sites, and `liveRow` threads it
into `liveTreeExpanded`. Measured at 393×852 on the harness's six-row corpus,
the change is **1180px of panel → 817px**, and the tallest row **362px →
161px**. See [the phone layout](./dashboard.md#phone-layout-portrait--560px).

**The render's width and the tap's width are read separately, and that is the
mechanism.** The click handler deletes the reader's entry when a toggle lands on
what an untouched block would draw *right now*, and "right now" has two
dimensions that go stale differently:

- **the agents** go stale on a poll, so that half lives in the DOM. `liveTwisty`
  writes `data-twisty-default-wide` — the **desktop** answer for this render's
  agents — and the handler reads it back rather than recomputing it from the
  payload its closure was born with.
- **the width** goes stale on a *rotation*, so that half is read at the click
  (`phoneViewport()`), where the narrow answer is unconditionally closed.

It shipped with one attribute carrying both, and a reader who rotated between a
render and a tap wrote exactly the pins this rule exists to prevent — both
directions executed by hand: phone → desktop pinned a block open forever, and
desktop → phone wrote the `false` pin a phone is documented as unable to write.
`test/webclient.test.ts` has a case per direction.

**A crossing of the breakpoint repaints the panel** rather than waiting for a
poll. `mount()` listens on the `PHONE_MEDIA` `MediaQueryList` and calls the same
`repaintLive` the `+N more` toggle uses — no fetch, and not gated on
`location.hash`, `document.hidden` or a fetch having succeeded, all four of
which gate the 10 s poll. (It *is* gated on the panel being mounted, by
`repaintLive`'s own `liveNode?.isConnected` check.) The limits strip's ARIA
still waits for the next full render; that trade is stated in `renderLimits` and
is unchanged.

The **pin a phone can write is one-sided**: opening is against the default and is
recorded, closing *is* the default and deletes. So the only entry a phone
produces is `true` — true of a rotated reader too, since the width is read at
the tap — it is not width-scoped, and it follows the reader to a desktop:
invisible while anything is still running (open is the default there too),
visible once everything has returned. Both of the clears below apply to it
unchanged.

**The twisty is a button to the keyboard and to AT.** `role="button"`,
`tabindex="0"`, `aria-expanded` synced to the state it draws, an `aria-label`
carrying the same sentence as the tooltip (the glyph is not a name), and an
Enter/Space handler on the block that reaches the same toggle path as a click.
Not a nicety since PR 4: with a phone's fan-outs folded by default this control
is the **only** route to a session's agent rows, and a `<span>` with a click
handler fires on neither key.

Three details make it *usable* from a keyboard rather than merely reachable, all
of them measured on the running panel:

* **Focus survives every repaint.** `swapLivePanel` keeps the block and rebuilds
  its children, so the focused twisty is destroyed and focus fell to `<body>` —
  after a keyboard toggle *and* on every 10s poll while sitting on the control.
  The swap now notes the focused twisty's **session** before it detaches and
  re-focuses that session's control after. A session that left the payload gets
  nothing back rather than having focus moved onto a neighbour.
* **A held Space toggles once.** A native `<button>` activates Space on keyup;
  this handler is on keydown, so `ev.repeat` is ignored — after `preventDefault`,
  so a held key still cannot page the scrolling panel.
* **`:focus-visible` draws the page's accent ring**, `outline-offset: -1px`
  rather than the `+1px` the other rings use: the control sits at `.live-main`'s
  left and top edges and that box clips, which cut two of the ring's four edges
  at a positive offset (photographed at 393×852, both themes).

A **collapsed** block keeps its `main loop` row and hides the subagent rows,
plus one chip on the parent line: `●●○ 3 agents · 2 running · $16.81`, accented
while anything runs and muted once nothing does. (Until live-uniform PR 2
collapsing took the main-loop row too, and the session's own model, count and
sentence moved back up onto the parent line at a different x.) The chip is a
**status indicator, not a second control** — it sits inside the parent row, so
clicking it opens the session like the title beside it; the twisty is the only
thing on the row that toggles. Default-closed on a phone is what puts it on
screen most of the time, which is why it says three things rather than one:

- **the pips** — one dot per agent, accent while it runs and **`--muted`** grey
  once it has returned, so "2 of 3 still going" is read rather than subtracted.
  The returned dot is `--muted` and not `--border` because a pip is a non-text
  graphic carrying information: `--border` on `--panel` measures **1.33:1** in
  dark and **1.36:1** in light, under WCAG's 3:1 floor, and below it `●●○`
  degrades to `●●` — the chip reading as a *smaller* fan-out than it is.
  `--muted` measures **5.61:1 / 4.93:1** and is the colour the chip already
  speaks in when nothing is running.
  **A fan-out over the 6-row cap draws no pips at all, by design**: capping the
  run would be the chip claiming a fan-out is smaller than it is, so past the cap
  the words carry it alone. `aria-hidden` — the words beside them say the same
  thing.
- **the words**, unchanged: `3 agents · 2 running`.
- **the delegated cost** — the hidden rows' own `costUSD`, summed. It is a *fold*
  of figures already on the page (each agent row draws its own in `.live-rail`),
  not a new number. **Each row is rounded to whole cents before the sum**, so the
  chip equals the column it stands in for: sum-then-round made three `$0.01` rows
  read `$0.02` on the chip. The rounding is `formatUsd`'s **own output**
  (`usdCentsDrawn`), not `Math.round(x * 100)`, which is a different rounding:
  three agents at `0.145` drew `$0.15` on their rails and `$0.42` on the chip.
  A **non-finite** cost is skipped rather than summed —
  one `NaN` used to poison the reduce and erase the whole figure.
  **Omitted entirely at zero**, never `$0.00` — an unpriced fan-out is the
  ordinary reading (a host between ingests, an agent whose first status line has
  not landed) and zero would be a claim. Rounding first is what makes that true
  of a sub-cent fan-out too.
  **It is not a share of the session's cost, and the tooltip does not say it
  is.** It reads "the rows behind it cost $X in all". The parent rail's figure
  comes off the **status-line heartbeat**; this sum is **ingested** per-agent
  cost out of the transcripts — two pipelines with two lags, and no part/whole
  relation between them. The tooltip used to claim one; measured on the real
  panel the "part" was **$4.38** against a **$1.00** "whole", and a session whose
  heartbeat carried no cost showed a delegated figure over a blank parent.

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
tree and gets **no twisty** — the fold wins — and a session with no agents gets no
twisty either, but still draws its `main loop` row (see the row shape above).

**The twisty's column is on every session row**, though, whether or not that row
has a control to put in it: a session with a tree gets the twisty, one without
(including a folded ghost, and one between fan-out waves) gets an inert slot of
the same 12px — **28px at ≤560px**, where the twisty is the only way to reach a
session's subagents at all and a 12px column is not a control a thumb can hit.
The slot takes the width with it, so the panel keeps one left edge either way;
the measured tap box there is **28 × 30px**, and every pixel of it toggles. The
height is `align-self: stretch` over line 1's band plus an **asymmetric**
padding/margin pair — **8px up, 1px down**. It shipped symmetric at 8px, a
claimed 28 × 37, and the bottom 9px of that was a lie: `.live-main` **wraps** at
this width, so the overhang reached into the wrapped line below, where
`.live-main .live-title` is a later sibling and wins the hit test. Swept with
`elementFromPoint` at 393px, a tap toggled to **dy=28** and **navigated from
dy=29 to dy=41**. Upward there is nothing to collide with (the row's own padding
band), so that half keeps its 8px; downward the box now stops at the 1px
`row-gap`, i.e. the last pixel before the title's box. Not solved with a
`z-index` — lifting the twisty over the title would lay an invisible bar across
the title's own tap area on every wrapped row, which is the same defect pointing
the other way. Every session therefore starts at the same x and only real
children indent past it — the same rule the money rail applies to the right edge,
and the same idiom the projects tree uses for its own twisty. While the column
was conditional, a session that happened to be delegating sat 20px right of one
that wasn't, and adjacent sibling sessions read as parent and child: on a real
panel `muninn` rendered as an apparent subagent of the unrelated
`acme-platform-e2e`, its name 2px from its own children's and 20px from its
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

**None of that is drawn at ≤560px.** PR 4 sets `content: none` on both of
`.live-kid`'s pseudo-elements there: the rule and its elbow spent ~30px of a
393px screen restating a relation the panel already states twice — by the one
indent step (36px at that width too), and by the child row's own dot and type
colour. Three tellings of one relation is two too many where every pixel of the
text column is contested, and the rail is the telling that costs a drawn line at
the left edge of every row. The `.solo` marker above is therefore redundant *at
that width only* — it is about a block with no twisty, this is about a screen.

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
reads the state it is toggling off the element's own `data-twisty` and the
default's agent half off `data-twisty-default-wide`, never recomputing either
from the payload the block was born with, which the swap does not refresh; the
default's *width* half it reads live, at the click), `[data-more]` toggles the cap,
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

### The sentence line

**One node, three actors** (live-row v3 PR 4). A session's own row, its
`main loop` row and every subagent row draw their narration through the same
element, on a **second line under the row that owns it**. Before PR 4 the
sentence was a modifier on the tool-tail cell (`.live-tool.said`) and therefore
shared a flex line with the model, the chips and the rail — being the only
elastic cell there, it was the one that gave way. It owns a line now, and
**nothing else is allowed on that line**.

**Who gets one.** Every non-folded live session, its main loop, and every live
subagent whose own transcript yields a readable line. The session row and the
`main loop` row describe the **same actor** — `said`, `toolsSince` and
`toolsThisTurn` are main-loop facts by construction, since `setToolTail` is
main-loop-only and `sessionsLastProse` reads a table that excludes subagent
files — so the sentence and the count are drawn on the `main loop` row and
**never on the session line**. Since live-uniform PR 2 every non-folded session
has such a row, so the deferral is unconditional rather than a rule with two
cases. A **folded ghost** gets neither: one line is what the fold is for.

**The indents are one per level** — and since live-uniform PR 2 there is only
**one live level**: every sentence on the panel is a child's, because every
sentence belongs to a `main loop` row or an agent row inside a `.live-kid`. A
child's sentence adds **14px inside `.live-kid`'s own 36px**, i.e. 50px. The
parent-level **26px** (6px of row padding + the 12px twisty column + the 8px gap,
which lands exactly under the **state dot**) is kept in the sheet as the base of
that cascade and as a **stated fallback**, not as a case anything renders today.

**On a phone (≤560px) the child's indent is the desktop's** since the phone
campaign's PR 4 widened the twisty column there from 12px to 28px: every indent
in that block is re-derived from it, so `.live-kid` is **36px** (28 + the row's
8px gap) and the child's sentence is that plus the same 14px, i.e. **50px** —
the same two numbers the desktop uses, arrived at independently. `.live-marks`
and the title take the same 36px. The **parent-level fallback is not re-cut**,
and the reason is now that *nothing renders it*: since live-uniform PR 2 no
sentence exists at parent level. Were one emitted again it would want **42px**
here (6px of row padding + 28 + 8) against the desktop's 26 — the two are
measured from different origins, which is the trap this note exists for.
`.live-marks` is a *child* of the row, so its `padding-left` sits inside the
row's own 6px; `.live-say` is a *sibling*, so the same number lands 6px **left**
of the dot it is meant to line up under, which is a left edge that steps outward
on the one line that is prose. Measured at 393px: the twisty's box runs x=18–46,
the parent dot and every indented line start at **x=54**, the child dot is at 54
and its sentence's text at 62 (see [the phone
layout](./dashboard.md#every-panel-is-full-bleed-on-the-phone)).

**Rendered as a block, clamped to a depth you choose** (live-uniform PR 4). This
is the one place the panel departs from every other prose cell on it: those are
all one clipped line because they *share* a line with the money rail; this one
owns its line, and a sentence you cannot finish reading is the feature not
happening.

The 240-char cap and the two-line clamp it used to wear were **co-designed** —
240 characters was about two rendered lines, which is exactly why the clamp was
two. Both are gone. The server caps at **1000** chars and 16 lines, and the
client renders a small markdown subset into real elements: headings, `**bold**`,
`` `code` ``, fenced blocks, bullets, `---` and **pipe tables**. Everything else
the corpus carries is ≤2.1% *and* harmless as plain text, so numbered lists,
blockquotes and nested lists are deliberately **not** built.

**Tables were in that carve-out and came out of it**, because the second half of
the test failed rather than the first: a table is rare (1.4%) and *not* harmless
left alone. The paragraph path joins soft line breaks with a space — CommonMark's
rule and the model's own intent when it hard-wraps prose — so an unrendered table
arrives as every row mashed onto one line of pipes. The grid is parsed by
`parseTableText` (format.ts), shared with the session page's renderer so the
corpus-measured edge cases live in one place: escaped pipes, the code-span
over-split that must not drop text, and the cell budget. The **cells** are
rendered here, by the panel's own inline half, so a cell's `[label](url)` obeys
the no-anchors rule below exactly as a paragraph's does. A run is scanned **once**
— it is consumed whether or not it turned out to be a grid, so no later line in it
can start a second scan. A **multi-line** run that is not a grid keeps its line
breaks in a
`pre.say-pipes`, the panel's copy of the sheet's `md-pipes`: what reaches there
is an ASCII box, a wrapped query plan or the code-span over-split the parser
refuses rather than delete text from, and the paragraph path's space-join is
what made those unreadable. A **single** pipe line stays prose — it has no
breaks to protect, and this is the one place the two renderers differ, since the
sheet preformats a one-line run too. A table wider than the row scrolls inside
its own wrapper (`.say-tablewrap`); the row itself never grows a horizontal
scrollbar.

**Links render as labels, never as links.** 13.6% of drawn messages carry
`[text](url)`, so leaving the syntax raw is debris — but a panel polling every
10 seconds is not a place for model-authored click targets. The label renders
with a dotted underline, the URL goes to the tooltip, and nothing navigates.

**Model text is never assigned as HTML.** Every leaf the renderer emits is a text
node, the same contract `el()` holds, which is why this renders *a* markdown
rather than accepting *any*.

**The depth is a preference** — `liveSayLines`, stored beside `liveNarration`,
cycling `2 → 4 → 8 → all` from a switch in the panel head and defaulting to
**8**. It counts **rendered** lines, not source ones: consecutive prose lines are
one paragraph and a soft break is a space, so a model's hard-wrapped paragraph
folds by what it looks like rather than by how it was typed. A sentence that
overflows the depth fades at its last line and grows a **`▾ more`** control that
opens *that row only*; the head switch moves the default for every row and drops
the per-row overrides with it. Measured over 200 real sentences at the shipped
renderer: median 1 rendered line, p90 9.1, and **12.0%** run past the default
depth. The full source text is in the line's own tooltip either way.

**A turn that was a payload and nothing else draws one chip.** 19.8% of drawn
messages open with a fenced block and **18.0%** are a fenced block with no prose
under it at all; the server skips the leading fences to *find* the sentence, and
what it dropped is stated as `⟨json 812 B⟩` rather than silently discarded. When
there was no prose under it the row reads `⟨json 812 B⟩ no prose in this turn`
instead of eight lines of JSON — see [what was
skipped](#what-was-skipped-and-why-the-server-does-the-skipping).

**And on a phone a row that carries an attention message does not draw it**
(phone campaign PR 3). Such a row already spends a line on `.live-attn-msg` —
the hook's own words about what it is asking to run — and the session's own
sentence is what it was thinking one tool call before it stopped. The phone
block hides the second (`.live-row:has(.live-attn-msg) .live-kid:has(>
.live-krow.main) > .live-say`), which is a **trade, not a saving**: the
attention message is the reason to open this panel on a phone, and it takes the
line. Only the session's own loop — a blocked session's **subagents** can still
be running, and their sentences are about a different actor. Above 560px both
lines are drawn, unchanged.

**The gate is the message, not the red dot**, and that distinction is the rule's
correctness rather than a detail. `attentionMessage` is a **designed nullable**
(the capture hook and the heartbeat mirror both post attention stamps with no
message), and the cell is rendered only when the state *and* the message are
both there — so a rule keyed on `.live-dot.needs-attention` hid the sentence on
blocked rows that had **nothing to put in its place**, leaving a red row that
said neither what it last thought nor what it is asking for. Keyed on
`.live-attn-msg`, the sentence gives way only to a message that is actually on
the page. Measured at 393px on the harness's blocked row: **138px** with a
message (sentence hidden), **154.8px** with the message nulled and everything
else equal (sentence drawn).

**The routing attribute is not cosmetic.** The block's click handler tests
`[data-agent]` **first** and returns on the first match, and a sentence is a
*sibling* of the row it belongs to rather than a cell inside it — so `closest()`
from a click on it finds nothing the row carries. Each line therefore carries its
own owner's attribute: `data-agent="<id>"` on an agent's, `data-parent-row` on the
session's and the loop's. An agent sentence carrying `data-parent-row` would
navigate to the **session** (a misroute, which is worse than a dead click); one
carrying neither would do nothing at all.

**The tooltip is the line's other half**, and it carries what the line cannot:
the sentence's own **clock** (a quotation with no timestamp is a claim about
now, and this one can be twenty tool calls old), the count of calls made **since**
it was written, the full text an ellipsis took, and — on the two loop rows — the
live **tool name** the sentence displaced. Neither the clock nor the count
guesses: a stamp this server cannot verify is *dropped* rather than clamped, and
a null count renders as **no clause at all**, never `0 calls since`. A saturated
ring reads `64 or more calls since` rather than a confident 64.

### What was skipped, and why the server does the skipping

A turn that opens `` ```json `` … `` ``` `` and *then* says *"No unread emails
worth notifying about"* has its sentence **underneath** the payload. So the
sanitizer drops the leading fenced blocks before either cap runs, and the order
is the whole reason this lives server-side: cap first and the 1000-character
budget is spent on JSON, truncating away the only prose the turn contained.

- **Only a *leading* run is skipped.** A turn that opens with prose keeps its
  code block exactly as written — the block is content the reader can see the
  point of. Blank lines between two opening blocks are part of the run.
- **An unterminated leading fence consumes the turn**: it is one open code block,
  there is no sentence under it, and the row is the chip.
- **What went is stated, never silently dropped.** `said.skipped` is
  `{ lang, bytes }[]`, `bytes` counts the block's *content* in UTF-8 (the fence
  lines are markup), and `lang` is the info string's first word — `""` for a
  fence that labelled itself with nothing, which the chip draws as `⟨40 B⟩`.
- **`[]` and `null` are different answers.** `[]` is "the skip ran and found
  nothing to drop", which every row this server serves now says; `null` means the
  skip did not run at all, and is only true of a server older than this PR.
- **The list is bounded at 4 entries**, and the bytes past the bound are folded
  into the last one with its `lang` cleared rather than dropped — an undercount
  with nothing on the row to say so is the silent truncation this codebase
  refuses everywhere else. It never fires on real data: the longest leading run
  in the drawn corpus is **one** block.
- **An agent's walk keeps going.** A payload-only turn ends the main loop's row —
  it has only one candidate — but a subagent reader is already walking backwards
  through its own transcript, and an agent's older *prose* beats its newest
  *payload*. The blob is remembered and served only if the walk exhausts.
  Measured at 2,905 simulated live instants across 581 agent transcripts, this
  changes which window rung the walk needs on **none** of them.

### Narration, on and off

The sentence line is a **preference** — `liveNarration`, **default on**, drawn as
a small text toggle in the panel head beside the summed burn. Off means exactly
two things, and they are a layout promise rather than a hidden string: **one line
per row**, and **every count still drawn**. It turns off narration, not
measurement — a reader who finds the model's prose distracting still gets
`12 tools`, which is the number the panel is scanned for.

**"One line per row" is a promise about rows, and since live-uniform PR 2 a
session is two of them**: its own line and its `main loop` row. What narration
off removes is the *third* line — the sentence — from each of those, so a quiet
solo session with narration off is exactly two lines (`.live-parent` plus a
`.live-kid` holding one `.live-krow.main`), not one. Structurally: every
non-folded block is `.live-parent` + `.live-kids`, and with narration off each
`.live-kid` inside it holds exactly one child and no `.live-say`.

**The wait chip is the one thing that does go**, and the honest statement of the
promise names it. That chip is gated on the sentence (see the chip table above),
so with narration off the `main loop` row falls back to its **quiet cell** and
`waiting on 2 subagents` is what is on screen instead — the same fact at the same
x, in words rather than as a chip. "Every count still drawn" is true of counts;
it was never true of the wait chip.

The preference is stored (it survives a reload) and applied in one place,
`liveSaid`, so nothing can draw a line behind its back — though one line is
**suppressed** behind its back, in CSS only: at ≤560px a row carrying an
attention message hides its `main loop` sentence (above). The line is rendered
and then not displayed, which is why `liveSaid` is still the single renderer.

**The narration log is gone.** Until PR 4 the `main loop` row carried a `▸`
twisty that opened that session's last 50 sentences, newest first, each with the
clock it was written at, from `GET /api/session-prose?id=`. The sentence is on
every row now, so the log had nothing left to add that the panel does not already
show — and its route was the one live endpoint that took *any* session id rather
than a live one, serving several hours of a loop's thinking over an
unauthenticated port to a single caller. The route, its store method, its client
cache and its five module-scope containers went with it.

## The plan strip: which plan, which round, which leg

A running campaign says what it is *doing* on every line of this panel and
nothing about **where in a plan it is**. The strip is that line: one compact row
between a session's own line and its `main loop` row, reading

```
demo-live-strip-plan · PR 2 of 3 · round 3 · leg 2 of 2
```

The slug links to the plan in muninn's wiki reader (`config.muninnUrl`); the
plan's real title, its handover count and how the session was identified are in
the tooltip, because the line has a 360px phone to fit inside. It is **per
session, never one strip at the top**: two machines can run campaigns at once.

**Every fragment is optional except the legs (absent only after the first-prompt
fallback, below), and the nulls are the majority, not an error state.** `PR 2 of 3` needs the plan document to carry a slate — 51 of
177 corpus plan files do — and `PR 2` alone is what the other 126 render. A step
past its slate (`PR 5` against a slate of 2) drops the denominator rather than
printing `PR 5 of 2`, which reads as a dashboard bug rather than as a plan that
grew. That is a rule about the reading, not about the frequency: over the whole
corpus attribution 1 of the 34 slated **plans** that carry a PR-numbered label
oversteps it, and under this strip's own gate it has never fired at all (the 34
**sessions** that ever dispatched an implementer cover 13 slated plans and 0
oversteps, 2026-08-14). `round 3` needs a dispatch label that named a round. The
round and the leg pair render **independently** of the step fragment, because
half the qualifying sessions never number a PR (17 of those 34 sessions do,
17 do not — an even split) and a strip gated on the step would be absent
exactly when it is most useful.

**The step reads `PR n` or `P<n>`, with an optional sub-slice letter.** A campaign that labels its slices
`Implement P3 theme page` renders `PR 3`; before 2026-10-31 it rendered no step,
and the strip showed a bare `round 1` with no PR to belong to.

**The round belongs to the step, not to the session.** Only round labels
dispatched *at or after* the instant the step last changed value are candidates,
so moving on to the next PR clears the previous one's round rather than carrying
it along — the live dashboard read `PR 2 of 6 · round 2` on this campaign's own
session, where round 2 was PR 1's. A sub-slice letter is a change (`PR 1b` after
`PR 1a`); a same-slice label is not (`P1 class check`, `Rebuild P2 v3`, a second
implementer on the same PR), so the round survives it. A round label that names
another slice is skipped, because pipelined campaigns dispatch `P2 fix round 1`
after `Implement P3` and `PR 1a fix round 2` after `Implement PR 1b`. A round
label the skip cannot tell apart from the current slice still counts: one naming
no slice, or a letter on only one side (`Fix round 2 PR 1` while on `PR 1b`). A session with no step label keeps every round it has, since there
is no step to scope to.

### How a live session is matched to a plan

Three conditions, all required — the strip renders for a session that

1. **names the plan in its own DB title** (`session_meta.title`, the harvested
   first prompt — explicitly *not* the panel's `title`, which prefers Claude
   Code's auto-generated session name) — or, when that title names no plan, in
   its **first prompt** (the earliest typed or peer-sent prompt, which the
   120-char title cap and a peer launch never reach), and
2. **read that same plan file**: the strongest extension-anchored match over that
   session's `message_text(kind='paths')` rows names the same slug, and
3. **dispatched an implementation-class subagent** (`opus-implementer`) at some
   point in its life. That query is session-lifetime and latched, deliberately
   *not* `/api/live`'s own `agents[]`, which drops an agent quiet for 90 s — the
   strip would appear and vanish through one campaign.

**Both signals are required because one of them is not enough, and that is
measured rather than cautious.** The design was "the title, else the path match";
a hand-check of the ten most recent campaign sessions found one where the path
match alone was wrong — a session whose subject was a *review of the
orchestration skill*, which read one plan file six times while **writing** it and
dispatched an implementer at work that landed elsewhere. Attributing it would
have put "PR n · round r" on a plan the session was authoring. Requiring both
signals costs coverage and is the safe direction: over the corpus (re-measured
2026-08-14), 34 of 18,655 sessions have ever dispatched an implementer, the
one-signal rule identifies a plan for 34 of them and this one for **12**. The 22
that lose it opened with a prose prompt, or with a prompt long enough that
`SESSION_TITLE_MAX` (120 chars) truncated before the path.

A session that merely **read** a plan file therefore draws nothing, which is the
point: a wrong attribution is worse than no strip.

**The first-prompt fallback.** Condition 1 reads the first prompt only when the
title names no plan. Over a snapshot of the production corpus (2026-10-18), it
adds 30 sessions that pass all three conditions (72 → 102 of the 659 sessions
with a plan path ref), each hand-checked as a real execution, and removes none.
It is **live only**: the corpus attribution behind `/api/plans` and the leg
grouping reads titles and paths alone. Reading the first prompt there changed 24
corpus attributions (21 new, 3 reassigned) on the 2026-10-18 snapshot; 11
hand-judged as sessions that mentioned or read the plan without executing it.
So a session found through the fallback that the corpus does not hold under the
same slug (1 of the 30: `c5000e3d`, two path refs, under `PLAN_MIN_PATH_REFS`)
shows the plan, step and round but **no leg**, and is not counted in its
siblings' legs: a session found only through its first prompt never adds a
leg `/api/plans` does not count. Two older gaps remain: the rollup's ledger
extension counts merge sessions outside the corpus that the strip does not
(3 strips on the 2026-10-18 snapshot), and a title harvested between two ticks
is counted on the strip one tick before `/api/plans`.

### Freshness: one ingest tick, not the poll

Every field on the strip — the plan, the step, the round, the legs — is derived
from `messages`, `message_text`, `session_meta` and `agent_links`, all of which
are written by transcript **ingest**. Nothing on it comes from the hook path: a
`Task` description reaches the hooks only as a transient `toolSummary`. So the
strip is **at most one ingest tick old — one minute on the shipping host**, which
passes `--interval 1`, and refreshing it on the 10-second poll would spend 60× the
work to display the same answer.

That is why the corpus-wide half of the join is warmed on the ingest tick beside
`warmWindowHourly`, and outside the roots guard for the same reason that one is —
a pure remote receiver ingests nothing itself and is the host most dependent on
the sync job's writes. The path refs are **incremental** (2026-11-24): a refresh
folds in only the `message_text` rows above the previous one's id watermark, so
the steady state costs **~45 ms median** (measured on a copy of the production
db, 302 plans, 443k text rows). A **full rescan** costs **~780-880 ms median**
there, and runs on the first refresh, when the plan slug set changes, and when
the watermark no longer matches the table — the row count up to it dropped or
the row at it changed, which is how a hand delete or a reused id shows up
(`planPathRowsSince`, ~6.5 ms per refresh: two watermark reads of ~3 ms, in
one read transaction that does not block the writer). `src/planlive.ts` and
`docs/architecture.md` quote the same figures. Before the change every refresh
was a full one: **p50 221 ms** over the deployed server's last 1,440 tick lines
on 2026-09-05 (210 plan files), which is what the 1,100 ms budget was derived
from. The **first** refresh in a process is a full rescan and more: it parses
every plan file (the mtime cache starts empty) and pays whatever the page cache
is missing — **median 165 ms and worst 10,851 ms** over the 75 boots in the
2026-09-05 log (5 of them over the 1,100 ms budget, next-worst
3,364 ms), a tail rather than the "0.1-1 s" range this page used to give. A boot
line is identified as the last `[plans]` line **before** a `Claude Usage
dashboard on …` banner — the boot tick runs synchronously inside `startServer`
and the banner is printed after it returns, so the first line *after* a banner is
the process's second tick; `PLAN_INDEX_BUDGET_MS` owns the rule, the
budget-note discriminator that confirms it and the full distribution. It runs on
the boot tick, before the server serves anything, and inside the tick's try/catch
either way.

The plan files are re-read per tick but re-*parsed* only when their mtime moves.
`/api/live` does not read the index directly at all: it names its live set once
and takes back an immutable **snapshot** that its row loop reads, so an ingest
tick landing at the route's `await` — the per-agent sentence read — cannot reshape
a payload half-built, and two concurrent polls cannot renumber each other's legs.
A poll that moves neither the generation nor the live set gets the same snapshot
object back, caches filled, and costs a map lookup and no query at all.

The same tick then builds the plan **rollup** the plan page is served from
(`src/planrollup.ts`, `GET /api/plans`) off the attribution this refresh just
produced — one attribution per host, so the strip and the page cannot disagree
about how many legs a plan has, and the plan files are read once between them.
That half cost **~440 ms** warm in-process on the production corpus when it was
last measured in place (2026-08-17, with the build-vs-rework split folded into
the dispatch query — **+17 to +25 ms** for it, as the median of the paired
differences over two alternating A/B runs against `763ffce`; the ledger, the
per-session aggregates, the dispatch labels and their money, and a
`campaignUsage` census over the merge-bearing legs plus the ledger's campaign
sessions). The budget line is a corpus-growth signal on the deployed server
rather than a regression detector: as of **2026-08-17 23:30** its last 200 ticks
ran 391-1019 ms, median 560, p75 723, and crossed the then-500 ms budget on
**140 of them** with none of that code in — and that count is a moving window
that went 156, 148, 140 across one evening, so read it as drift and never as a
verdict on a change. That drift is what the **2026-09-05 re-baseline** answered:
by then the deployed p50 was 670 ms and the budget pair became **1,100 / 1,450**,
chosen so the two terms print under 100 `[plans]` lines a day between them
(measured 80/day; see `PLAN_INDEX_BUDGET_MS`). The whole tick and its per-stage
breakdown are now exported too — `claudeusage_tick_duration_seconds` and
`claudeusage_tick_stage_seconds{stage="plans"}` on `/metrics`.

Both halves run on **every `plansEveryNTicks`-th tick that is not shed** —
ticks 1, 6, 11, … at the default of 5 (config key `plansEveryNTicks`, a
positive integer; `1` runs them on every tick). The boot tick always runs
them. At 5, plan data — the live strip's plan pill and P-slice label included —
can lag by about 5–6 minutes, since a tick starts 60 s after the previous one
ends; a shed adds to that, up to a 20-tick gap between runs at 5. A
cadence-skipped tick is not a shed tick: it spends no shed skip and reaches
neither half of the backoff below, so the backoff counts DUE ticks, the ones
that would have run the pair. A tick whose wall clock
exceeds the ingest interval and **either would have fitted inside it without
them** (`elapsed − plans ≤ interval`) **or spent at least half itself on them**
(`plans ≥ elapsed / 2`) sheds the pair — the attribution refresh and the
rollup together, since the rollup is built off `planIndex.corpus()` — on the
next 1, 2, 4 … due ticks, doubling per consecutive overrun, capped at the
fewest due-tick skips (never under one) that stretch the gap between runs to
17 ticks (at 5: 1, 2 then 3 due ticks, a 20-tick gap; at 1: 16 ticks), and
resetting on the first tick that fits with them included (`src/tickloop.ts`).
What `/api/plans` `shed` serves is in real ticks; at N > 1 the shed line gives
both the due ticks skipped and the real ticks to the next refresh. An overrun that is neither — a small
rollup behind a slow scan, a cold boot — sheds nothing and logs
`[plans] overrun (… not shed)` once per run instead: shedding would neither make
those ticks fit nor meaningfully shorten them, so it would buy a stale page for
nothing.

So under load **the live strip's plan attribution goes stale by the same ticks
as the plan page** — but not in the way "no refresh" suggests, because
`observeLive` resolves the LIVE set on every poll (title + path + dispatch gate,
against the corpus the last refresh left behind). What actually goes stale is
narrower: a plan whose **file** is new, since the strip can only match slugs the
last `refresh` read off disk; and the leg universe those matches are numbered
in, since sessions ingested since the last refresh are not in `attribution` — so
a live session on a genuinely new plan shows no plan, and one on a known plan
can report `leg 2 of 2` where a fresh corpus would say `leg 2 of 3`. The page
says how old its rollup is (`refreshedAt`, rendered as "Rolled up N ago on the
ingest tick", and `shed` beside it names the shed explicitly — see
[api.md](./api.md)); the strip does not, which is the cost of the shed. The
decision is logged once (`[plans] shed (tick 93.8 s > 60.0 s interval, …)`) and
counted by `claudeusage_tick_stage_shed_total{stage="plans"}`.

Neither half is in
`ingestStats.lastDurationMs` — that is taken before the warm calls run, which is
why the tick prints a `[plans]` line when a count moves or either refresh runs
over budget.

A **configured directory holding no plan files** skips the corpus query outright
rather than scanning 281k rows a minute to attribute sessions to zero slugs.

**No `planDir` in the config turns the surface off** — no index, no plan work on
the tick, `plan: null` on every session. mimir lives on one machine; this is a
per-host fact, not a default. With `planDir` set and `muninnUrl` absent the strip
still renders, unlinked.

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

**What the panel shows of it** is a note on each **host header**, beside the host
pill and the `synced host` caveat: `reaper 47s ago · 3 checked · 0 reaped` while
the sweep is healthy, and an amber `no reaper` / `reaper stale — last pass 4h
ago` / `valve refused` when it is not, each with the explanation in its `title`.
**On a phone (≤ 560px) a healthy report is collapsed to the word `reaper` and
opens on a tap**, which reveals the counts *and* the `title` prose a touch screen
can never hover for; a warn report keeps its line at every width. The host header
is chrome above the first live row, which is the budget the phone layout is
spending — see *The header is a chip and two lines* in
[dashboard.md](./dashboard.md#phone-layout-portrait--560px). The tap state lives
in `liveReaperOpen` (`liveview.ts`), keyed by host and pruned against every
payload, so it survives the panel's 10 s swap and does not outlive the host.

**What it saves is one wrapped line on the host that has a caveat**, and the
first record of it here overclaimed. Re-measured at 393×852 by rendering each
header both ways on the running page: `macpro` (pill + `synced host — costs up
to ~3 min behind` + the report) is **35px as a line and 20.5px as a chip**, and
`mini` (pill + the report, no caveat) is **20.5px either way** — it never
wrapped. So the saving is ~14px in total, on one host, not "the same again on
the second".

**The chip is a real tap target** (fix round): 5px of vertical padding takes its
hit box to a measured **34 × 26.5px** — over the 24px WCAG 2.2 floor on both axes,
where the bare text box was 34 × 17 — and a matching negative margin hands the
height back to the flex line, so the header stays 20.5px. Vertical only: a
horizontal pad would overhang into the 8px gap before the caveat beside it. Its
**keyboard focus survives the 10 s swap**, keyed by host (`data-reaper-host`,
read by `swapLivePanel`) — no host header keeps its identity across that swap, so
before this the focused chip was destroyed and focus fell to `<body>` four times
a minute, the same defect the twisty had.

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

### What an agent last said

Live-row v3 PR 3 built the mechanism behind a per-agent sentence and **changed no
payload**; PR 4 wired it into the poll, in the merge that also renders it —
serving model prose for every live subagent over an unauthenticated route with
nothing drawing it is the shape this repo already refused once (see the privacy
note in [api.md](./api.md)). It is `src/agent-prose.ts`, `Store.liveAgentFiles`
and `tailScan` in `transcripts.ts`.

**What PR 4 narrates: agents *and* every non-folded live session.** The scope was
decided in PR 3 rather than left to be discovered, and it has a **session-side
half** as well as the per-agent one this section is mostly about. `said` used to
be gated twice — the query was filtered to sessions that have recently-active
subagents (`routes.ts`), and the emission was skipped again when
`agents.length === 0` — and PR 4 **lifted both**, since lifting either alone
still sends those rows `said: null`. What it does *not* lift is the `folded` half
of the emission gate: a days-idle ghost still narrates nothing. The reason is the
panel's own claim — that one glance tells you what every actor is doing — which a
narration appearing only under sessions that happen to be delegating answers for
a minority of rows, leaving the rest on a tool name that says what is being
touched and never what for. The cost is measured, not assumed: running
`sessionsLastProse` for every beating session instead of the delegating ones
costs ~0.010 ms per added *ghost* row and ~1.0 ms per added *heavy* one (162-338
assistant rows), so a realistic 8-row panel pays roughly 0.5-7 ms per poll —
**and PR 4 pays it only when the answer can have changed**: `said` is memoized
per session against `sessionActivitySpans`' `lastIso` (`MAX(timestamp)` over
`messages`), and only the sessions whose key moved go into the batch's id list,
so the query stays one call with a short list. The key is deliberately *not* the
payload's `lastActiveAtMs`, whose clock freezes outside `WORKING_WINDOW_MS` —
keyed on that, an idle row would be served its sentence from the memo forever,
which is precisely the row this design keeps sentences on. The **accepted gap**:
`lastIso` is a MAX over `messages` while `said` reads `message_text`, so a
synthetic or interrupt assistant line moves the sentence without moving the key
and the memo holds the old one until the next usage-bearing row lands. Measured
on the production database, **0.09 %** of sessions disagree that way. The
exposure it widens is recorded as a deliberate acceptance in
[api.md's privacy note](./api.md#privacy-note), and
bounded exactly as `said` already is — the two go through the *same function*: one
`sanitizeProse` pass at 1000 chars and 16 lines, no second copy. Since the prose
payload that pass **keeps the newlines** (it strips the C0 *and C1* controls, the
BIDI overrides and the zero-width set — ZWSP, soft hyphen, word joiner, BOM —
folds U+2028/U+2029/U+0085 to real newlines so the line cap counts what a browser
will draw, expands leading tabs to two spaces, and still collapses every other
horizontal whitespace) and
walks the cut back off a dangling `**`, an unclosed backtick, a `[label](url`
fragment or a lone block marker; an unterminated ``` fence is left as the cut found
it, and a **bare fence line is never rewritten** — the parity rule used to slice a
closing ` ``` ` into an open one. Those walk-back rules apply only to the line the
CUT itself split: on the line-cap path the 16th line is whole, and running them
there deleted the model's own `Use 2**32 as the bound.` back to `Use 2`. A cut the
walk-back empties falls back to the blind slice rather than to `null` — **which is
the one carve-out in the no-dangling-markup promise, and a contract rather than a
bug**: such a row is served with its markup dangling and `truncated: true`,
because no sentence (session row) and a stale sentence (agent row) were both
worse. It fires on **26 of 60,000** real sentences, 0.9 % of the 21,929 that were
cut, and every one is a turn that opened with a JSON payload rather than with
prose; handling those as blobs belongs to the renderer PR, not to the sanitizer.
Fence rules apply at **any** indent and in both spellings (` ``` ` and `~~~`),
deliberately wider than CommonMark's four-space limit — a line the walk-back
refuses to rewrite must also be a line the fence accounting can see, and a
four-space-indented closer was neither. And the truncation mark's position is
part of the shape: **the `…` is the last character except when the cut ends in a
fence**, where it precedes the closing fence line so the closer stays valid. Both sentences are `{ text, atIso, skipped, truncated }` — `truncated` says the
text stops rather than ends, and `skipped` is `null` on every row until the
leading-fence skip lands, which is why it ships now rather than with that PR.

**It has to be a file read.** `message_text` — the table `said` comes off — holds
**main-loop prose only**: the extractor drops sidechain entries by contract, so
a subagent's own words are indexed nowhere and the only copy is the
`agent-<id>.jsonl` the CLI is appending to right now. So this is the one thing
on the live panel that cannot be a query, and it is the reason `/api/live`'s
"no disk I/O" invariant is **deliberately** given up — PR 4 is where that
became true rather than planned.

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

**The ladder, and what it is really worth.** 32 KB, then 128 KB, then 512 KB,
then nothing — a wider rung is walked only when the one before it both missed and
did not already see the whole file. Measured at the **end of a finished**
transcript, 32 KB finds a sentence for 97.86 % of 2,471 agents and the second
rung lifts that to 98.54 % — but that is the flattering question. Asked the
question the panel actually asks (3,090 instants spread through 618 transcripts,
"how far back from *here* is the newest thing this agent had said by then"):
**18.0 %** of instants have no prose at all yet — a subagent's opening move is a
tool call, and the median transcript holds just 5 prose lines in 354 KB — and of
the 82 % that do, 32 KB reaches 60.4 %, 128 KB 83.0 %, 512 KB 98.5 %. So roughly
half of live agent rows carry a sentence at any moment, and that is a fact about
how subagents write, not about the window.

**The 512 KB rung was PR 4's decision, made with the panel open.** PR 3 left it
out rather than declining it, on the grounds that the agents it recovers are the
ones writing fastest and would therefore pay every rung on every poll. The look
settled it the other way: on a real live fan-out of two agents the shipped
32+128 ladder found **0 of 2** sentences and 32+512 found **1 of 2** — the
recovered agent's newest line sat ~200 KB back in a 0.37 MB transcript, which is
an ordinary shape a few minutes into a tool run. What it costs, measured on the
32 **largest** live agent transcripts (120 MB between them), every one a cache
miss, which is the cap's worst case and not a case anything has been observed
reaching: **23-50 ms** cold at 32+128 against **34-62 ms** at 32+512, and warm
**1.4-2.4 ms** either way, because the rungs are only walked on a miss. (The pair
was measured twice in alternating order in fresh processes: the OS page cache
flatters whichever ladder runs second, and in the first ordering 512 KB came out
*faster* than 128.)

**And it does not fix everything — on numbers much smaller than PR 4 first
wrote down.** That paragraph said the unrecoverable case was an agent "hours into
a tool run with a 5.72 MB transcript"; re-measured over the 120 most recent agent
transcripts, **53 of them (44 %)** contain at least one stretch where more than
512 KB of tool traffic sits between a prose line and the next one. The smallest
such file is **0.56 MB**, the median **2.1 MB**, and the gap opens in a **median
5.2 minutes** — the fastest inside one minute, from a single wide tool result
(one image read fills the window on its own). So "the sentence goes out of reach"
is a **minutes-scale, sub-megabyte** event on a busy agent, not an hours-scale
multi-megabyte one, and any row can hit it.

**The behaviour there is contract-correct and self-healing**, which is why the
answer is a wider rung rather than a different design: the row keeps its count,
draws **no line** rather than a stale one, and gets its sentence back the moment
the agent writes the next one. What the rung buys is the *ordinary* case, and the
ordinary case is close: measured over the 40 most recent agent transcripts, the
newest prose sits **4.3–18.6 KB from the end** (median 9.1 KB) — 40 of 40 inside
the *first* 32 KB rung. The ladder is not paying for the median row, it is paying
for the tail, where a row is mid-tool-run and 512 KB is the difference between a
sentence and a count on its own.

**Three bounds keep it on a 10 s poll.** *Windowed*, above. *Cached*: keyed on
the file's `(mtime, size)` — an agent transcript is append-only, so an unchanged
pair means the newest entry is the one already remembered, **including when that
was a miss**; a warm poll costs one `stat` per agent (0.0022 ms) and no reads.
*Capped*: at most **32** agents read per poll (the busiest minute in the whole
corpus had 27 agents writing at once), shed **most-recently-active first, ties by
agent id** — a stated total order, because the server cannot know which rows the
client draws (twisty state is client-only) and an unordered shed would make the
same agent gain and lose its sentence between two polls of an unchanged panel.

**The sentence keeps its own timestamp.** `{ text, atIso, skipped, truncated }`,
exactly as `said`
does: `atIso` is the entry's own stamp, validated `Date.parse`-able (an entry
with an unreadable stamp is skipped in favour of an older one), and it is both
the "said 4m ago" the tooltip prints and the anchor the agent's tool ring is
counted against — `toolsSince` on the agent row, which is `agentToolsSinceAnchor`
over `AgentToolCount.ring`. That ring is **append-ordered by arrival, not sorted
by stamp** (a straggler POST parks an old stamp at the end), so the count is a
FILTER and never an index; a **cold** ring answers `null` rather than `0`, since
the counter map is stripped from the disk mirror and a restart must not report an
hour-old sentence as unaccompanied; and because the ring holds at most 64 stamps,
a count that reaches 64 is drawn as **"64 or more calls since"** and never as an
exact number. That arithmetic is only sound because both stamps are **one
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
