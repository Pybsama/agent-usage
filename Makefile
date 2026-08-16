# claude-usage — build/deploy/restart helpers.
#
# The dashboard runs as a per-user launchd LaunchAgent (deploy/*.plist). Those
# plists are templates with __BUN__ / __REPO__ placeholders; the install target
# renders them into ~/Library/LaunchAgents/ with real paths and loads the job.
#
# Common flow after editing code:  make restart
# First-time setup on a new host:  make deploy

SHELL := /bin/bash

# Absolute path to this checkout (dir containing this Makefile).
REPO  := $(patsubst %/,%,$(dir $(abspath $(lastword $(MAKEFILE_LIST)))))
# bun binary — override on the CLI if it lives elsewhere: make deploy BUN=/opt/bun
#
# EMPTY when bun is not on make's PATH, which is the point. This used to fall
# back to a hardcoded /Users/rune/.bun/bin/bun: on any other machine that path
# does not exist, and `make install-serve` rendered it into the plist and loaded
# the job without complaint. The failure then surfaced as a dashboard that never
# answered, with the reason four levels away in a launchd log. A version manager
# is enough to hit it — a mise/asdf shim is on an interactive PATH and not on
# make's — so the fallback was reachable on Rune's own hosts too, not only on a
# stranger's. `require-bun` below turns the empty case into a directed error.
BUN   ?= $(shell command -v bun 2>/dev/null)

# ON EVERY TARGET THAT SPENDS $(BUN), not only the one that bakes it into
# something outliving the run (the plist). An empty $(BUN) does not fail as
# "bun is missing" — it drops out of the recipe and leaves the shell reading
# the NEXT word as the command, so `make test` runs /usr/bin/install and
# answers with its usage block, and `make run` and `make backup` answer
# `run: No such file or directory`. Neither names bun or the fix, and both are
# worse than the hardcoded path they replace, which at least said which binary
# was not there. Measured on this branch before the guard spread past
# `install-serve` (commit 11aa708 — the guard's own parent still answers this
# way on any target it does not cover):
#
#   $ make typecheck BUN=      -> install: illegal option -- -  (+ a usage dump)
#   $ make run BUN=            -> make: run: No such file or directory
#
# `test` inherits it through `typecheck`; `restart` needs no guard because
# `typecheck-only` deliberately does not run bun.
#
# `-f` AS WELL AS `-x`, because `test -x` is true of a DIRECTORY and a directory
# is a realistic thing to be handed here — `BUN=$HOME/.bun/bin` (the dir, not the
# binary) or any tab completion that stopped one component short. Measured with
# `-x` alone: `make typecheck BUN=/tmp` printed `make: /tmp: Permission denied`,
# an undirected error naming neither bun nor the fix, which is the exact class
# this guard exists to remove.
define require-bun
	@test -n "$(BUN)" && test -f "$(BUN)" && test -x "$(BUN)" || { \
		echo "make: bun not found$(if $(BUN), at '$(BUN)')." >&2; \
		echo "  Pass an absolute path: make $@ BUN=/abs/path/to/bun" >&2; \
		echo "  (a mise/asdf shim works: BUN=\$$HOME/.local/share/mise/shims/bun)" >&2; \
		exit 1; }
endef

# The address the LaunchAgent's dashboard binds to, rendered into __HOST__.
#
# LOCALHOST BY DEFAULT, and that default is the security boundary rather than a
# preference: data/usage.db holds verbatim prompt text, tool inputs and tool
# results, and the server has no authentication in front of it. `serve`'s own
# default is still 0.0.0.0 — this is the installed, unattended, restarts-forever
# copy, which is the one worth making you say it:
#
#   make install-serve SERVE_HOST=127.0.0.1,100.64.0.10   # + Tailscale
#
# A COMMA LIST, NOT 0.0.0.0, is the reachable spelling worth reaching for: serve
# binds one listener per address in the one process, so naming loopback and this
# host's Tailscale address keeps the mac pro, the phone and `make smoke` while
# leaving the home LAN refused. `0.0.0.0` still works and still means every
# interface.
#
# ALL THREE SPELLINGS RE-RENDER, so all three take it. `install` is an alias for
# `install-serve` and `deploy` depends on `install` — and `deploy` is what the
# header of this file advertises for a new host, while `install` is the older
# muscle memory on both of ours. A re-render that silently narrows the bind is
# the failure this variable exists to make deliberate, and it does not care
# which of the three names you reached it by:
#
#   make deploy SERVE_HOST=127.0.0.1,100.64.0.10
#   make install SERVE_HOST=127.0.0.1,100.64.0.10
SERVE_HOST ?= 127.0.0.1

UID       := $(shell id -u)
AGENTS    := $(HOME)/Library/LaunchAgents
LABEL     := com.rune.claude-usage-serve
PLIST_SRC := deploy/$(LABEL).plist
PLIST_DST := $(AGENTS)/$(LABEL).plist
DOMAIN    := gui/$(UID)

# Where every launchd job writes stdout/stderr. NOT /tmp, which is where all
# four plists pointed until this: macOS purges /tmp on boot and periodically
# thereafter, so the log covering the crash was routinely gone before anyone
# looked, and a stray `/tmp/claude-usage-*.log` owned by another user would make
# the job fail to start with no log to say so. `~/Library/Logs/<app>` is the
# platform's own answer — per-user, permission-scoped, survives reboots, and it
# is where Console.app already looks. Outside the repo on purpose: logs must not
# be something a `git clean` or a moved checkout can delete.
#
# The mkdir below is belt-and-braces, NOT a requirement. launchd does create
# missing parents for StandardOutPath/StandardErrorPath — verified on Darwin
# 25.5.0 with throwaway agents, recursively, for one- and two-level gaps. An
# earlier version of this comment asserted the opposite; it was wrong, and a
# missing directory is therefore never the explanation for a missing log. We
# still mkdir because it costs nothing and gets 0755 rather than the 0744
# launchd creates.
LOGDIR    := $(HOME)/Library/Logs/claude-usage

# The DB `make backup` snapshots, and where the dated copies land. Overridable
# so the target can be exercised against a scratch copy: make backup DB=/tmp/x.db
DB        ?= $(REPO)/data/usage.db
BACKUPDIR ?= $(REPO)/data/backups

# What `smoke` asks. Loopback rather than the tailnet address: this target is
# about the LOCAL job having come back up, not about reachability.
SMOKE_URL := http://127.0.0.1:8787/api/summary
# shellcheck's inputs — every scripts/*.sh and deploy/*.sh (both families are
# `#!/usr/bin/env bash`) EXCEPT live-attach.sh, which is zsh (#!/bin/zsh) and
# which shellcheck refuses outright with SC1071 rather than checking. Excluded,
# not fixed: it is not a bash script.
#
# Anchored on $(REPO) like every other path in this file: `make -f
# path/to/Makefile lint` keeps the CALLER's working directory, and a
# cwd-relative wildcard there expands to nothing — which does not fail, it runs
# shellcheck with zero file arguments (a usage dump and exit 3) and never
# reaches the plutil step below.
SHELL_SRC := $(filter-out $(REPO)/scripts/live-attach.sh,$(wildcard $(REPO)/scripts/*.sh $(REPO)/deploy/*.sh))

.DEFAULT_GOAL := help

.PHONY: help
help: ## Show this help
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) \
		| awk 'BEGIN{FS=":.*?## "}{printf "  \033[36m%-15s\033[0m %s\n", $$1, $$2}'

# `bun test` TRANSPILES rather than type-checks, so nothing in this repo ran
# `tsc` until this target existed: a missing interface field or a wrong type was
# only ever found at runtime. The local binary is called deliberately — `bunx
# tsc` re-resolves the package on every run, so `make test` (and therefore `make
# deploy`) would type-check with whatever major version resolves that day, which
# is TypeScript 7 today and something else tomorrow. `--frozen-lockfile` buys
# the same property from the other side: the version in bun.lock is the one this
# target checks with. Neither makes the target offline — a host with a cold bun
# cache still reaches the registry for that one install; what is pinned is WHAT
# gets fetched, not whether anything does.
#
# The binary is named off $(REPO) like every other path in this file (`run`,
# `install`): make's working directory need not be this checkout — `make -f
# path/to/Makefile` keeps the caller's — and a bare ./node_modules was the one
# recipe path that assumed otherwise.
.PHONY: typecheck
typecheck: ## Type-check src/, test/ and scripts/ with the pinned tsc (no emit)
	$(require-bun)
	$(BUN) install --frozen-lockfile
	$(REPO)/node_modules/.bin/tsc --noEmit

# The same check as `typecheck`, MINUS the install — so it can sit in front of
# `restart`. A restart must never reach the network: it is what you run when the
# dashboard is misbehaving, and a cold bun cache (or a sleeping registry) would
# turn "put the service back" into a hang. That costs the version pin here, so
# the frozen install keeps its enforcing site in `typecheck` and in CI.
#
# A missing binary is answered with a directed message rather than
# "No such file or directory": on a fresh checkout `make restart` is a plausible
# first command, and the fix is one other target.
.PHONY: typecheck-only
typecheck-only: ## Type-check with the already-installed tsc (no install, no network)
	@test -x $(REPO)/node_modules/.bin/tsc || { \
		echo "No pinned tsc at $(REPO)/node_modules/.bin/tsc — run \`make typecheck\` once to install it."; \
		exit 1; }
	@$(REPO)/node_modules/.bin/tsc --noEmit

.PHONY: test
test: typecheck ## Type-check, then run the test suite
	$(BUN) test

# CI's job 2, and the local read of the same answer — ONE spelling of the file
# set (SHELL_SRC above), called from both, so a script added later cannot be
# linted in one place and not the other.
#
# shellcheck is not installed on either host, so this fetches it through bunx
# when it has to. The npm package version is PINNED because it decides which
# shellcheck BINARY is fetched (4.1.0 -> shellcheck 0.11.0): an unpinned `bunx
# shellcheck` would lint locally with whatever released that week and disagree
# with CI about what is a finding.
#
# The fetch is retried ONCE, which is enough for a laptop's flaky minute and is
# NOT enough for CI: that fetch pulls the binary ANONYMOUSLY from GitHub
# releases, and the macOS runner fleet's shared egress IP is rate-limited there
# — 11 of 13 CI failures in the four days to 2026-08-04 were this one 403, and
# none was ever a real finding (#83). So CI no longer takes this path at all: it
# installs the pinned binary itself with an authenticated download and puts it
# on PATH, which the `command -v shellcheck` in the recipe below then finds.
# This branch is now the LOCAL path only.
#
# When even the retry fails (offline) this warns and carries on rather than
# failing — a convenience locally, but NOT acceptable in CI, where a skipped
# lint is a green tick that checked nothing. `LINT_STRICT=1` turns that skip
# into an error, and the workflow sets it.
LINT_STRICT ?= 0
SHELLCHECK_PKG := shellcheck@4.1.0
# The BINARY version $(SHELLCHECK_PKG) fetches, and the one CI downloads
# directly. The workflow reads it via `print-shellcheck-bin` rather than
# spelling a version of its own, for the same reason CI calls SHELL_SRC rather
# than re-globbing.
#
# These are still two numbers that must agree, though, and unlike SHELL_SRC no
# single value can express both — the npm package and the binary it fetches are
# versioned separately upstream. So the recipe below ASSERTS it instead:
# whichever shellcheck it ends up using has to report this version. That is
# what catches a SHELLCHECK_PKG bump that forgot this line (or a brew
# shellcheck on a laptop quietly disagreeing with CI about what a finding is).
SHELLCHECK_BIN := 0.11.0

.PHONY: lint
lint: ## Shellcheck scripts/ + deploy/ and plutil-lint deploy/ (as CI does)
	@sc="$$(command -v shellcheck || true)"; \
	if [ -z "$$sc" ] && command -v bunx >/dev/null 2>&1; then \
		for attempt in 1 2; do \
			if bunx $(SHELLCHECK_PKG) --version >/dev/null 2>&1; then sc="bunx $(SHELLCHECK_PKG)"; break; fi; \
			sleep 3; \
		done; \
	fi; \
	if [ -n "$$sc" ]; then \
		got="$$($$sc --version 2>/dev/null | sed -n 's/^version: //p')"; \
		if [ "$$got" != "$(SHELLCHECK_BIN)" ]; then \
			echo "lint: shellcheck is $${got:-unknown}, but SHELLCHECK_BIN pins $(SHELLCHECK_BIN) — findings here need not match CI's." >&2; \
			[ "$(LINT_STRICT)" = "1" ] && exit 1; \
		fi; \
		echo "lint: shellcheck ($$sc)"; $$sc $(SHELL_SRC); \
	elif [ "$(LINT_STRICT)" = "1" ]; then \
		echo "lint: no shellcheck and none fetchable, and LINT_STRICT=1 — refusing to report a lint that did not run. The fetch said:" >&2; \
		if command -v bunx >/dev/null 2>&1; then bunx $(SHELLCHECK_PKG) --version >&2 || true; \
		else echo "  (no bunx on PATH at all)" >&2; fi; \
		exit 1; \
	else echo "lint: WARNING — no shellcheck and none fetchable; skipping it (CI enforces it). \`brew install shellcheck\` to check here."; fi
	@plutil -lint $(REPO)/deploy/*.plist

# Read by ci.yml's install step. Bare `echo` and no `##` help text: this is a
# machine-read value, not a command anyone runs.
.PHONY: print-shellcheck-bin
print-shellcheck-bin:
	@echo $(SHELLCHECK_BIN)

.PHONY: run
run: ## Run the dashboard in the foreground (Ctrl-C to stop)
	$(require-bun)
	$(BUN) run src/main.ts serve --config $(REPO)/claude-usage.json --port 8787

# THIS TARGET INSTALLS ONE JOB — the dashboard's `serve`. It always did (LABEL
# is com.rune.claude-usage-serve), but it was called `install`, which reads like
# "install the deployment" and is not what any host wants:
#
#   * serve   — dashboard host only. This target. Templated (__BUN__, __REPO__,
#               __LOGDIR__).
#   * sync    — the PULL, dashboard host, retired in this deployment. Same three
#               placeholders, but no target: it is not installed here.
#   * push    — the SOURCE machine (the Mac Pro), which needs NO checkout and no
#               bun (just /usr/bin/rsync), so nothing here can install it and a
#               placeholder would have nothing to render it. Hardcoded paths,
#               installed by hand.
#   * reap    — non-dashboard hosts only (see deploy/install-capture-scripts.sh).
#               Hardcoded paths, installed by hand. It DOES need a checkout on
#               that host — it runs scripts/reap-sessions.sh out of one — which
#               is why its path is hardcoded rather than templated: nothing on
#               THIS machine knows where the clone on THAT one lives.
#
# A sed loop over deploy/*.plist would therefore be a no-op for half of them.
# deploy/README.md is the per-host instruction sheet for the other three.
.PHONY: install-serve
install-serve: ## Render the serve plist into ~/Library/LaunchAgents and load it
	$(require-bun)
	@mkdir -p $(AGENTS) $(LOGDIR)
	@sed -e 's#__BUN__#$(BUN)#g' -e 's#__REPO__#$(REPO)#g' -e 's#__LOGDIR__#$(LOGDIR)#g' \
		-e 's#__HOST__#$(SERVE_HOST)#g' \
		$(PLIST_SRC) > $(PLIST_DST)
	@echo "Wrote $(PLIST_DST) (BUN=$(BUN) REPO=$(REPO) LOGDIR=$(LOGDIR) SERVE_HOST=$(SERVE_HOST))"
	@launchctl bootout $(DOMAIN)/$(LABEL) 2>/dev/null || true
	@launchctl bootstrap $(DOMAIN) $(PLIST_DST)
	@echo "Loaded $(LABEL)."

# Kept as the old spelling: the README and deploy/ROLLOUT-metrics.md both say
# `make install`, and the muscle memory on both hosts is older than either.
.PHONY: install
install: install-serve ## Alias for install-serve (the dashboard job)

.PHONY: deploy
deploy: test install status ## Test, (re)install the LaunchAgent, then smoke it
	@$(MAKE) --no-print-directory smoke
	@echo "Deployed. Dashboard: http://localhost:8787/"

# GATED ON THE TYPE CHECK. `bun test` transpiles and launchd's job does too, so
# before this prerequisite existed the fastest way to put a type error into the
# running service was `make restart` — the job would come back up and fail at
# whichever request first touched the bad code. Refusing here costs a few
# seconds and leaves the OLD, working process serving.
#
# `smoke` runs from the recipe rather than as a prerequisite because make would
# otherwise satisfy it BEFORE the kickstart — i.e. smoke the process this target
# is about to replace.
.PHONY: restart
restart: typecheck-only ## Type-check, restart the dashboard, then smoke it
	@launchctl kickstart -k $(DOMAIN)/$(LABEL)
	@echo "Restarted $(LABEL)."
	@$(MAKE) --no-print-directory smoke

# `launchctl kickstart -k` RETURNS BEFORE THE LISTENER BINDS — it waits for the
# job to be spawned, not for it to be ready — so a single curl here fails
# intermittently on a perfectly healthy deploy. Measured on this host: the first
# attempt is refused outright and the second, a second later, answers. Poll
# instead, for 30 seconds, which is well past that.
#
# Bounded on the WALL CLOCK ($$SECONDS) rather than on an attempt count. An
# attempt costs a curl (up to `--max-time 2`) plus a 1s sleep, so a 30-ITERATION
# loop is a ~90s worst case wearing a "30s" label — and it also polls for only
# ~30s of real time when the connection is refused outright (a fast failure) and
# ~90s when it hangs. A deadline is the same 30s in both.
#
# `-fs` and not `-fsS` on every attempt BUT THE LAST: the early ones are
# EXPECTED to fail, and `curl: (7) Failed to connect` on the way to a green
# restart reads like a broken deploy. The last attempt is `-fsS` precisely
# because it is the one that ends in a failure message, and "connection refused"
# (job never came up) vs "operation timed out" (up but wedged) vs a 500 are
# three different mornings.
.PHONY: smoke
smoke: ## Curl the running dashboard until it answers (up to 30s)
	@budget=30; \
	while :; do \
		if [ $$((SECONDS + 3)) -ge $$budget ]; then \
			if curl -fsS --max-time 2 -o /dev/null $(SMOKE_URL); then \
				echo "smoke: $(SMOKE_URL) answered (after $${SECONDS}s)."; exit 0; fi; \
			echo "smoke: $(SMOKE_URL) did not answer within $${budget}s — check \`make status\` and \`make logs\`." >&2; \
			exit 1; \
		fi; \
		if curl -fs --max-time 2 -o /dev/null $(SMOKE_URL); then \
			echo "smoke: $(SMOKE_URL) answered (after $${SECONDS}s)."; exit 0; fi; \
		sleep 1; \
	done

.PHONY: start
start: ## Load/start the LaunchAgent (no re-render)
	@launchctl bootstrap $(DOMAIN) $(PLIST_DST) 2>/dev/null || launchctl kickstart $(DOMAIN)/$(LABEL)
	@echo "Started $(LABEL)."

.PHONY: stop
stop: ## Unload/stop the LaunchAgent
	@launchctl bootout $(DOMAIN)/$(LABEL) 2>/dev/null || true
	@echo "Stopped $(LABEL)."

.PHONY: uninstall
uninstall: stop ## Stop the job and remove its plist
	@rm -f $(PLIST_DST)
	@echo "Removed $(PLIST_DST)."

.PHONY: status
status: ## Show whether the job is loaded (PID / exit code)
	@launchctl list | grep -E '$(LABEL)|PID' || echo "$(LABEL): not loaded"

.PHONY: logs
logs: ## Tail the dashboard stdout+stderr logs
	@mkdir -p $(LOGDIR)
	@touch $(LOGDIR)/claude-usage-serve.out.log $(LOGDIR)/claude-usage-serve.err.log
	@tail -n 40 -f $(LOGDIR)/claude-usage-serve.out.log $(LOGDIR)/claude-usage-serve.err.log

# The pre-migration safety net. `VACUUM INTO` rather than `cp`, because the DB
# is WAL-mode with a live writer — see the header of scripts/backup-db.ts, which
# also explains why a second run in the same minute is refused rather than
# silently overwriting.
#
# NOT wired into `deploy` or any other target: this is a deliberate act taken
# before something risky, and a backup that runs automatically on every deploy
# is a backup nobody checks.
.PHONY: backup
backup: ## VACUUM INTO a dated snapshot under data/backups/ (run before a migration)
	$(require-bun)
	@$(BUN) run $(REPO)/scripts/backup-db.ts --db $(DB) --out $(BACKUPDIR)

# The one-shot search backfill, next to `backup` because it is the same kind of
# thing: a deliberate act against the live DB, run by hand, never wired into
# `deploy`. `--config` and not `--root`: the config is what labels each root
# with the host its rows belong to, and an unlabelled root is a mislabel that
# first-seen-wins makes permanent (see the script's header).
#
# ORDER MATTERS — `make backup && make backfill-search`, and run it right after
# deploying the code that creates the table. Rows the serve job writes before
# the backfill gets there take the low rowids, and the backfill's 265k
# historical rows then sort ABOVE them; the script refuses rather than doing
# that silently.
.PHONY: backfill-search
backfill-search: ## Populate message_text + the FTS index from the transcript trees (run `make backup` first)
	$(require-bun)
	@$(BUN) run $(REPO)/scripts/backfill-search.ts --config $(REPO)/claude-usage.json

# The one-shot pipeline-marker backfill: same kind of thing again, same
# `--config` reason (the host label per root), same `make backup` first.
#
# ORDER: deploy the code that creates the two tables, then
# `make backup && make backfill-pipeline ARGS=--force`. Why the order is less
# fragile than the search backfill's, and why `--force` is the NORMAL argument on
# a machine whose serve job has already written these tables, are both in the
# script's header — this comment used to restate them and was the fourth copy.
#
# WHICH ARGS: plain `--force` for a NEW marker kind (the walk finds rows that
# were never there), and `ARGS="--force --rebuild"` after a marker RULE changed,
# because insert-if-absent re-walks without re-extracting and a row keeps the
# column the old rule gave it forever. `--rebuild` deletes this walk's hosts'
# rows first, is config-mode only, and wants `make backup` before it.
#
# `ARGS` is the whole reason this target differs from `backfill-search`'s: on any
# deployed machine the tables are non-empty and the script (correctly) refuses
# without `--force`, so a target with no way to pass one is a target that cannot
# be run where it is needed. Not added to `backfill-search`, whose `--force`
# defeats an ordering constraint that is real.
.PHONY: backfill-pipeline
backfill-pipeline: ## Populate pipeline_event + review_run from the transcript trees (`make backup` first; ARGS=--force for a new marker kind, ARGS="--force --rebuild" after a marker rule change)
	$(require-bun)
	@$(BUN) run $(REPO)/scripts/backfill-pipeline.ts --config $(REPO)/claude-usage.json $(ARGS)
