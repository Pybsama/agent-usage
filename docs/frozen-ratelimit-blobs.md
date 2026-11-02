# Frozen rate-limit blobs — why the weekly gauge flapped, and the fix

*2026-07-07. Diagnosed and fixed on the mini; the MacBook needs the one-step
rollout at the bottom.*

## Symptom

The dashboard's **Weekly · all models** gauge jumped between wildly different
values (27% → 53% → 83% and back) within minutes, for days, surviving several
earlier fixes. The estimated budgets it back-extrapolated were absurd
(e.g. a ~$18.7k 5-hour budget), and right around a weekly rollover the Fable
gauge showed last week's full spend against the new week.

## Root cause

Claude Code re-renders an **idle** session's status line using the
`rate_limits` from that session's **last API turn**. An agent session that has
been sitting idle since July 1 therefore pipes a days-old blob into
`capture-ratelimits.sh` — stamped with a *fresh* capture timestamp. With
several long-lived sessions per host all overwriting one per-host snapshot
file, "freshest capture wins" kept resurrecting days-old percentages.

The Prometheus history showed the gauge bouncing between three tracks:

| Track | Source |
|-------|--------|
| ~26–27% | a mini session frozen since ~July 1 |
| ~52–53% | a mini session frozen since July 5 |
| 73→83% (growing) | the live truth (mostly the MacBook) |

All three are the **same account-wide counter** seen at different ages. It was
never separate limit buckets: the raw status-line blob contains only
`five_hour` and `seven_day`, and both hosts agreed on the exact reset instant.

**The tell:** a frozen blob carries a window whose `resets_at` already lies in
the past at capture time. A live session can never report a 5-hour window that
reset 44 hours ago.

## Fix (three layers)

1. **Capture side** — `scripts/capture-ratelimits.sh` refuses to write a blob
   whose anchor window (`five_hour`, else `seven_day`) expired more than
   15 minutes before capture. Frozen sessions simply stop overwriting the
   snapshot. It now also stores the full `rate_limits` object for future
   debugging.

2. **Read side** — `src/ratelimits.ts` gained `isFrozenBlob()`, and
   `freshestSnapshot()` prefers any live blob over a fresher frozen one,
   falling back to frozen-but-flagged-stale only when nothing live exists.
   This protects the dashboard against hosts still running the old capture
   script and against pre-existing poisoned files.

3. **Window expiry** — `buildLimits()` in `src/limits.ts` no longer shows a
   window whose reset has passed (briefly "n/a" after a rollover instead of
   last week's number), and rolls the weekly *cost* window forward so
   "Fable 5 this week" pins to the new week. Frozen-ness feeds the `stale`
   badge, which the web client now honors.

Deployed on the mini 2026-07-07 (`make restart`), poisoned snapshot deleted,
verified live: post-rollover the weekly gauge reads "n/a" until the first
post-reset API turn, then tracks the new week from ~0%.

## Rollout to the MacBook (example-laptop / "macpro" remote)

The mini's read-side filter already discards the MacBook's frozen writes, but
its capture script keeps producing them until the checkout there is updated.
Paste this prompt into a Claude Code session on the MacBook:

> In ~/source/private/claude-usage (or wherever the claude-usage repo is
> checked out — find it if not there): git pull origin main. The pull brings
> in a fix to scripts/capture-ratelimits.sh that rejects "frozen" rate-limit
> blobs — idle Claude sessions re-render their status line with rate_limits
> from their last API turn, so days-old percentages were being written with
> fresh timestamps and made the dashboard's weekly gauge flap. After pulling,
> verify the wiring: ~/.claude/statusline.sh must pipe the status-line JSON
> into that script, and on this machine CLAUDE_USAGE_RATELIMITS_DIR must
> point inside the rsync-synced transcript tree
> (~/.claude/projects/.claude-usage-ratelimits) so snapshots reach the mini —
> check how the script is currently invoked and preserve that setup. Then
> test: pipe a fake blob with "rate_limits.five_hour.resets_at" two days in
> the past into the script and confirm it writes nothing; pipe one with a
> future resets_at and confirm it writes a snapshot JSON containing a
> rate_limits object. Delete any existing snapshot file in that dir once
> (the mini re-receives a clean one on the next real status-line refresh).
> Nothing on this machine needs restarting — only the mini runs the server.
> Do not run bun test if dependencies aren't installed; the script test above
> is sufficient. Report what you changed and the test output.

No server runs on the MacBook, so the pull plus the script check is the whole
rollout.

## Follow-up incident (same day): blobs frozen WITHIN the current windows

*Historical, as at 2026-07-07. `freshestSnapshot()` and `bestSnapshot()` below
are both gone — see the 2026-09-01 entry for what replaced them.*

The expired-window tell only catches blobs older than the current 5-hour
window. A session idle for *under* five hours re-renders with percentages
from earlier in the **same** windows — future `resets_at`, fresh capture ts,
so every layer above waves it through. Observed as the dashboard reading
5h 0% / weekly 6% while Claude Desktop showed 41% / 14%: an idle blob from
just after the 15:00 five-hour reset kept overwriting the live snapshot, and
the gauge flapped with write order.

The durable fix drops "freshest wins" entirely. Limit windows are
back-to-back and account-wide, and `used_percentage` is monotonic within a
window, so the tuple *(weekly reset, weekly %, 5h reset, 5h %)* orders any
two payloads by when the API actually produced them — independent of capture
timestamps. Two layers again:

1. **Read side** — `freshestSnapshot()` became `bestSnapshot()`: among live
   blobs the most *advanced* payload wins, capture ts only breaks exact ties.
   An idle blob can never beat a live one no matter which host wrote last.
2. **Capture side** — `capture-ratelimits.sh` skips a write whose tuple sorts
   below the existing on-disk snapshot's (there is only one file per host, so
   a regressing overwrite would destroy live data the read side can't get
   back). Override: if the existing file is >30 min old, write anyway — that
   means no live session is refreshing it, and it keeps a legitimate downward
   recalculation (plan change) from wedging the file until the weekly reset.

   Since 2026-10-19 the capture tuple ranks the 5h reset above the weekly %:
   *(weekly reset, 5h reset, weekly %, 5h %)*. The 5h window is account-wide,
   so a later one means a later turn, and when a mid-window counter reset
   opens a new 5h window, that turn's lower weekly % is the true one. A reset
   that keeps the running 5h window is not covered. The file also records
   `five_hour_session`, the session whose five_hour it holds or carries; a
   five_hour-less blob from a different session in the same weekly window is
   refused, past the 30-minute override too. The exact conditions are in the
   script. Measured that day: four idle sessions re-rendered 90/64/62/58 %
   every 10 s while the live session reported 3 %, and the 90 % held the
   mini's file.

   Since 2026-11-01 a `five_hour`-less blob is dated by its session's last
   assistant row, kept in the file as `turned_at`, and the newest turn in the
   weekly window wins whatever its percentage. Ultra has no 5-hour limit, so
   blobs carry `seven_day` alone, and only the holder could write: macpro's file
   sat at 72 % through nine hours of active use. The transcript's mtime cannot do
   this job: a running session touches it hourly. A long turn whose row lands
   after another session's can show a slightly older reading until the next
   turn. Two sessions with turns in one second and different readings alternate
   until either turns again. A blob with no assistant row never replaces a
   clocked file, so if every blob went undated the file would freeze and show
   the stale badge. Over a file with no clock it falls back to the holder and
   tuple rules. A dated blob over such a file writes unless it is lower and its
   turn is no newer than the file's last write. Across
   hosts, `bestSnapshotFor` applies the same rule (step 3c in `rate-limits.md`).

Same MacBook rollout note applies: pull there so its capture script stops
writing regressions into the synced snapshot; the mini's read side is
protected either way as long as any machine has a live session (since
2026-11-01, once every host writes a clock: see step 3c in `rate-limits.md`).

Rolled out to the MacBook 2026-07-07: pulled, regression-skip verified
against a scratch dir (write 40/14 → skip 0/6 → write 42/15). Note the
MacBook runs an INSTALLED copy at `~/.claude/capture-ratelimits.sh`, not the
repo script directly like the mini does — that drift is what delayed this
fix reaching it. The installed path is now a symlink to the repo script
(done same day), so future pulls land automatically.

## Third incident (2026-09-01): one blob cannot supply both cards

The dashboard read weekly **82%** for 43 minutes while the account was at
**95%**, and no restart shifted it — the state was on disk and in the wall
clock, not in the process.

`isFrozenBlob` judged a whole payload by one window:

```ts
const w = s.fiveHour ?? s.sevenDay;
return !!w && w.resetsAt < nowSec - FROZEN_BLOB_GRACE_SECONDS;
```

Two asymmetries fall out of that `??`, and they met. The mini held the true
weekly reading, but its session went quiet across the 07:20 five-hour boundary;
fifteen minutes later the **whole** blob was branded frozen and dropped. macpro's
blob carries `"five_hour": null`, so with only its weekly window left to judge it
could not be branded frozen at any point that week — and its 53-minute-old 82%
was the last blob standing. The weekly gauge reads a drop as a mid-window counter
reset and splits its record into a fresh run: six phantom resets in 24 hours,
twice to 0%.

**Three fix rounds each shipped a blocker**, because they were all patching a
selection rule that cannot be made correct — the provenance rule a single winner
needs is non-transitive, so "the single best blob" is not a well-defined thing to
ask for. See `docs/rate-limits.md` for the cycle and the four-step per-window
selector that replaced it (`bestSnapshotFor`). The whole-payload judgement
survives only as `frozenByAnchorWindow` — the rule quoted above, kept verbatim —
which the `stale` flag and the weekly-gauge record still use and selection does
not. Two questions it raised were split out rather than patched further; see
`plans/claude-usage-ratelimit-provenance-and-record-gate` in the wiki.

The capture side is unchanged, and one measured fact about it is worth keeping:
its write gate is anchored to **capture** time while the reader's grace is
anchored to **read** time, so a payload whose 5-hour window died inside the
15-minute band *is* written (verified against real stdin: dead 60 s / 899 s /
900 s → written; 901 s → refused). "A dead `five_hour` on disk means the file
stopped being written" is a hint, not a guarantee.

CI was green on all three defective rounds. It is not a gate for this class.
