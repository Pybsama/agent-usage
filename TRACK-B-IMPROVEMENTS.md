# Track B — improvement brief (for a fresh session to pick up)

Status: **RESOLVED 2026-07-07** — the chosen combination was **A1 (60 s push
with an mtime idle guard) + A3 (mini ingest 5→1 min; the installed plist had
drifted from this doc) + D2 (panel Min interval 10m→2m) + B1 (Infinity panel
on `/api/usage?bucket=hour`, built)**. A2 was rejected (launchd `WatchPaths`
is not recursive, so it can't see JSONL appends deep in the tree); D1 rejected
(global shared-datasource change, per-panel Min interval suffices); C1/C2
rejected per the single-writer principle. See `TRACK-B-PIPELINE.md` for the
as-built state. ⚠️ One manual step remains: install the updated push plist ON
the Mac Pro. Original brief below, kept for the reasoning.

Originally: problem statement / open design questions, written 2026-07-07.
Read `TRACK-B-PIPELINE.md` first (how it works today) and
`PLAN-trackB-grafana.md` (why it was built this way, and the Track A
post-mortem). This doc states what we'd like to be *better* and lays out the
candidate directions with their trade-offs — it does **not** prescribe a
solution. Pick, combine, or reject.

## What the owner wants improved

1. **Faster-updating graphs** — laptop usage currently lags up to ~10 min.
2. **No spikes** — the time-series bars are bunched because data arrives in
   10-min batches and Prometheus timestamps by ingest time, not message time.
3. **A better way to sync token usage generally** — open to rethinking the
   transport, not just tuning knobs.

These three are coupled: the spikes and the latency are both symptoms of the
**10-min batched, ingest-time-stamped push**. Fix the transport and you can fix
both at once.

## Hard constraints (do not design around these lightly)

- **The laptop cannot be reached inbound.** MDM compliance forbids sshd /
  Remote Login on the Mac Pro. All sync is **laptop-initiated outbound**. (This
  is why it's push, not pull. Confirmed 2026-07-05.)
- **The laptop is intermittently online** (a laptop, not a server). Anything on
  it must tolerate sleep/wake and offline gaps.
- **Single-writer is a feature.** The clean, `increase()`-friendly counters
  exist *because* one process (serve on the mini) owns the SQLite and the
  exposition. Track A's pain came from many concurrent writers. Don't
  reintroduce multi-writer collisions (`PLAN-trackB-grafana.md` §2).
- **Prometheus is 127.0.0.1-only on the mini**; Grafana/Prometheus run in
  colima containers reaching the host via `host.docker.internal`.

## The core tension

- Prometheus records counter growth at **scrape/ingest time**. To make Grafana's
  time distribution *correct*, the data must be timestamped by **message time**.
  Prometheus scrapes can't backdate samples, so this needs either (a) a smaller
  ingest granularity (so ingest time ≈ message time), or (b) a different
  exposition that carries message time.
- `increase()` needs a window ≥ ~2× the scrape interval, so "finer bars" and
  "60 s scrape" fight each other. Faster scrape (< 60 s) is bounded by the
  `/metrics` render cost / cache.

## Candidate directions

Grouped by which goal they serve. Most are composable.

### A. Reduce latency (cheapest wins)
- **A1. Shorten the laptop push interval** (`StartInterval 600` → e.g. 120 s or
  60 s). Pros: trivial, one plist value; smaller batches ⇒ smaller spikes and
  fresher data. Cons: more frequent rsync/battery/wake churn on the laptop; still
  interval-based, not event-based.
- **A2. Event-driven push** — replace the interval with a launchd `WatchPaths` /
  `fswatch` on `~/.claude/projects` so a push fires shortly after Claude Code
  writes. Pros: near-real-time, no idle polling. Cons: debounce needed (Claude
  writes frequently); more moving parts on the constrained laptop.
- **A3. Shorten mini ingest** (`--interval 1` → e.g. every 15–20 s). Only helps
  mini-local latency; laptop is still gated by A1/A2. Cheap.

### B. Kill the spikes (fix the root cause: message time)
- **B1. Message-time exposition via Grafana Infinity datasource** — the plan's
  designated escape hatch. serve already has message-time-bucketed, exact,
  project-attributed data (`store.dayTotalsFor` behind `/api/usage`). Add an
  hourly (or finer) bucket param and point an Infinity/JSON panel at it. Pros:
  *exact by construction*, no ingest-time distortion, no `increase()`, no spikes,
  no Prometheus retention limit. Cons: a Grafana plugin dependency; no PromQL /
  alerting on those panels; tied to endpoint shape. Good for the "this week by
  project" *graph* specifically.
- **B2. Finer ingest so ingest-time ≈ message-time** — combine A1/A2/A3 so data
  lands within seconds of being written; then the ingest-time spikes shrink
  toward the true message-time shape. Doesn't make it exact, just close. Keeps
  the pure-PromQL stack.
- **B3. Recording rule / smoothing** in Prometheus (e.g. average over a wider
  window). Cosmetic; doesn't fix placement. Low value.

### C. Rethink the transport (the "better way" the owner asked about)
- **C1. Push pre-aggregated metrics instead of raw transcripts.** A tiny exporter
  on the laptop reads its own `~/.claude/projects`, folds usage, and pushes to a
  **Prometheus Pushgateway** or via **remote_write** to the mini's Prometheus.
  Pros: no rsync of large transcript trees; laptop controls its own cadence.
  Cons: (a) reintroduces a *second writer* of the same series — the exact thing
  that made Track A collide; would need careful per-host series separation; (b)
  Pushgateway is designed for batch jobs and has its own staleness gotchas;
  (c) duplicates the pricing/fold logic onto the laptop. Weigh against the
  single-writer principle.
- **C2. OTLP from the laptop (Track A style) but only for tokens/cost** — the
  laptop already can run Claude Code's native OTel export (`enable-telemetry`).
  But Track A can't carry `project` and needs the fragile delta pipeline — the
  whole reason Track B exists. Probably a dead end for the project dimension;
  noted for completeness.
- **C3. Keep transcript push but make it incremental + frequent** — rsync is
  already incremental; the win is cadence (A1/A2). This is the lowest-risk
  "better sync": same architecture, just event-driven. Likely the pragmatic
  sweet spot.

### D. Correctness / hygiene (independent of the above)
- **D1. Set the Prometheus datasource `timeInterval: "60s"`** so Grafana knows
  the real scrape interval and `$__rate_interval` resolves correctly *without*
  per-panel Min intervals. Caveat: it's the **shared** datasource (other jobs
  scrape at 30 s); 60 s is ≥ their interval so still safe, but it's a global
  change — decide deliberately. Would let the by-project panels use a natural
  (finer) bucket once the transport is faster.
- **D2. Revisit the 10-min panel Min interval** once the transport is faster —
  with sub-minute ingest you can drop it toward 1–2 min for finer bars without
  reintroducing spikes.
- **D3. Collapse per-session worktree directories into their parent project.**
  Project count is inflated to ~180 by per-session git-worktree / tool dirs that
  each normalize to a distinct `project` (e.g.
  `MEADOW-7588-knowledge+serena-<epoch-ms>`, agent `isolation: worktree`
  checkouts). Each becomes its own counter series and clutters label pickers and
  legends. As a stopgap the by-project time-series panels filter out series with
  `$0` over the range (netgate commit `7c6b5a1`), but the series still exist in
  Prometheus. A real fix normalizes these paths back to the owning repo during
  ingest (`src/scan.ts` project derivation) — detect a worktree (`.git` file →
  `gitdir:` pointer) and attribute to its main working tree, or strip a known
  worktree-suffix pattern. Reduces cardinality at the source.

## A plausible target end-state (one option, not the answer)

Event-driven laptop push (A2) with debounce + faster mini ingest (A3) ⇒ data
lands within ~seconds of being written ⇒ ingest-time ≈ message-time ⇒ spikes
largely gone (B2). Then set the datasource `timeInterval` (D1) and drop the
panel Min interval to ~2 min (D2) for fresher, finer, smooth graphs — all still
pure PromQL. Keep B1 (Infinity on `/api/usage`) in reserve for any panel that
must be *exactly* message-time-accurate. Reject C1/C2 unless there's a reason to
abandon single-writer.

## Dead ends already ruled out (don't re-litigate)

- `increase()`/`rate()` on Track A's multi-writer cumulative counters →
  10–100× inflation. Windowed-delta hacks, `deltatocumulative`, etc. — see
  `PLAN-trackB-grafana.md` §2. Track B exists to avoid all of that.
- Pulling from the laptop — MDM blocks sshd. Push-only, period.

## Where to look

Pipeline + cadences: `TRACK-B-PIPELINE.md`. Design rationale + Track A
post-mortem + the escape-hatch decision: `PLAN-trackB-grafana.md`. Code:
`src/store.ts` (`metricsRows`, `dayTotalsFor`), `src/server.ts` (`/metrics`,
`/api/usage`), `src/metrics.ts`, `deploy/*.plist`. Netgate side: the scrape file
and dashboard JSON named in `TRACK-B-PIPELINE.md` §8.
