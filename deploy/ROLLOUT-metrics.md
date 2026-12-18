# Rollout checklist — `/metrics` Prometheus endpoint

Deploy steps for this repo's `/metrics` endpoint (the `src/metrics.ts` render +
`/metrics` route on the serve process). This is the agent-usage half of
feeding this repo's SQLite store into Grafana; the Prometheus scrape job and
Grafana dashboard live in the netgate-monitoring repo and are gated on this.

**Runs on:** the Mac mini `example-mini` (<your-tailscale-ip>) — the host running the
serve LaunchAgent (`com.rune.agent-usage-serve`). From the Mac Pro:
`ssh rune@<your-tailscale-ip>` (MagicDNS doesn't resolve on the mini; use the
Tailscale IP).

**Risk:** low — purely additive (one new route). The existing dashboard,
`/api/*`, and the ingest loop are untouched. No `bun install` needed (dev-types
only, no runtime deps); no plist change, so `make restart` is the whole rollout.

> **This checklist describes the ORIGINAL `/metrics` rollout (2026-07) and must
> not be followed verbatim for the 2026-08 ops-floor change.** That one *does*
> change the plists (log paths move out of `/tmp`), so `make restart` is **not**
> the whole rollout — a changed plist needs bootout + bootstrap, per host.
> Follow [`README.md`](README.md) in this directory instead; it also lists the
> five new pipeline-health series and the per-host delivery steps for the Mac
> Pro, which has no sshd to be copied into.

## 1. Pre-merge
- [ ] CI / `bun test` green (131 tests)
- [ ] PR reviewed and approved
- [ ] Merge to `main`

## 2. Update the mini's checkout
```bash
cd /Users/rune/source/private/claude-usage
git fetch origin && git status          # confirm on main, clean tree
git pull --ff-only origin main
git log --oneline -1                     # should show the merge commit with src/metrics.ts
```
- [ ] Fast-forwarded to the commit containing `src/metrics.ts`

## 3. Restart the serve job
```bash
make restart          # typecheck-only gate, then launchctl kickstart -k, then smoke
make status           # LABEL present with a live PID (not a non-zero exit code)
make logs             # clean startup + an ingest tick, no stack trace
```
`make restart` is no longer a bare kickstart: it refuses to relaunch unless
`tsc --noEmit` passes (leaving the OLD, working process serving) and it ends by
polling `/api/summary` for up to 30 s, so a job that comes back up and dies is a
red target rather than a silent one. The type check uses the already-installed
tsc and never touches the network.

- [ ] `make restart` printed a `smoke: … answered` line (not a smoke failure)
- [ ] `make status` shows a PID, no crash-loop
- [ ] `make logs` shows a clean startup + ingest tick

> Only run `make install` / `make deploy` if the plist changed — it didn't here,
> so `make restart` is correct. (Changing `--interval` is the case that needs
> `install`, since it re-renders the LaunchAgent.) **On the mini, both of those
> spellings need `SERVE_HOST=127.0.0.1,<your-tailscale-ip>`** — both reach `install-serve`, whose
> default renders `127.0.0.1`, and every check on this page stays green while the
> mac pro loses the host entirely.

## 4. Verify the endpoint is live and correct (on the mini)
```bash
# 200 + Prometheus content-type
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' localhost:8787/metrics

# Counters + TYPE lines present
curl -s localhost:8787/metrics | grep -E '^# TYPE claudeusage_(tokens|cost_usd)_total'

# Series count sane (~2k)
curl -s localhost:8787/metrics | grep -c '^claudeusage_tokens_total{'
```
- [ ] HTTP `200`, content-type `text/plain; version=0.0.4`
- [ ] `claudeusage_tokens_total` and `claudeusage_cost_usd_total` TYPE lines present
- [ ] Series count in the low thousands (was 1945 in dev)

**Invariant cross-check** — the `/metrics` token sum must equal the store's own
all-time total served at `/api/summary` (both read the same SQLite):
```bash
diff \
  <(curl -s localhost:8787/metrics | awk '/^claudeusage_tokens_total\{/{s+=$NF} END{print s}') \
  <(curl -s localhost:8787/api/summary | jq .allTime.totalTokens) \
  && echo "MATCH" || echo "MISMATCH — investigate before merging the scrape job"
```
- [ ] Prints `MATCH`
- [ ] Rate-limit block present if a fresh snapshot exists:
      `curl -s localhost:8787/metrics | grep claudeusage_ratelimit` → `..._stale 0`
      (a `1` just means no session refreshed the snapshot recently — not a deploy failure)

## 5. Confirm Prometheus's container can reach it (bridge to the scrape job)
The scrape job targets `host.docker.internal:8787`. Confirm that path resolves
from inside the running Prometheus container **before** merging the scrape PR:
```bash
docker exec prometheus wget -qO- http://host.docker.internal:8787/metrics | head -3
```
- [ ] Returns the `# HELP…` header (endpoint reachable on the scrape path)

## Rollback
Additive change, but if serve misbehaves:
```bash
git checkout <previous-commit> && make restart && make status
```
`make restart` type-checks before it relaunches and smokes afterwards, so a
rollback that does not compile stops with the old process still serving. On a
host with no `node_modules` (a fresh checkout) that gate has no tsc to run and
says so — run `make typecheck` **once** first to install the pinned one, then
retry the rollback. That install is the only network access in this sequence.

- [ ] Endpoint / dashboard healthy on the prior commit

## After this is green — the rest of the sequence
In the **netgate-monitoring** repo:
1. Merge the scrape-job PR (`scrape.d/claude-usage.yml`).
2. Restart Prometheus so it loads the new `scrape.d` file — there's no
   `--web.enable-lifecycle`, so: `docker restart prometheus`.
3. Confirm the `claude-usage` target is `UP` (Prometheus → Status → Targets).
4. Merge the dashboard PR (`claude-code-by-project.json`); Grafana auto-provisions
   it within ~30s.
5. Eyeball **"Claude Code — Usage by project"** in the `claude-code` folder.
