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
BUN   ?= $(shell command -v bun 2>/dev/null || echo /Users/rune/.bun/bin/bun)

UID       := $(shell id -u)
AGENTS    := $(HOME)/Library/LaunchAgents
LABEL     := com.rune.claude-usage-serve
PLIST_SRC := deploy/$(LABEL).plist
PLIST_DST := $(AGENTS)/$(LABEL).plist
DOMAIN    := gui/$(UID)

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
# The fetch is retried ONCE. It reaches npm and then GitHub releases for the
# binary, and it failed on this branch's first CI run and succeeded three
# minutes later on the same commit — with LINT_STRICT below that transient is a
# red build on a diff that is fine.
#
# When even the retry fails (offline) this warns and carries on rather than
# failing — a convenience locally, but NOT acceptable in CI, where a skipped
# lint is a green tick that checked nothing. `LINT_STRICT=1` turns that skip
# into an error, and the workflow sets it.
LINT_STRICT ?= 0
SHELLCHECK_PKG := shellcheck@4.1.0

.PHONY: lint
lint: ## Shellcheck scripts/ + deploy/ and plutil-lint deploy/ (as CI does)
	@sc="$$(command -v shellcheck || true)"; \
	if [ -z "$$sc" ] && command -v bunx >/dev/null 2>&1; then \
		for attempt in 1 2; do \
			if bunx $(SHELLCHECK_PKG) --version >/dev/null 2>&1; then sc="bunx $(SHELLCHECK_PKG)"; break; fi; \
			sleep 3; \
		done; \
	fi; \
	if [ -n "$$sc" ]; then echo "lint: shellcheck ($$sc)"; $$sc $(SHELL_SRC); \
	elif [ "$(LINT_STRICT)" = "1" ]; then \
		echo "lint: no shellcheck and none fetchable, and LINT_STRICT=1 — refusing to report a lint that did not run. The fetch said:" >&2; \
		if command -v bunx >/dev/null 2>&1; then bunx $(SHELLCHECK_PKG) --version >&2 || true; \
		else echo "  (no bunx on PATH at all)" >&2; fi; \
		exit 1; \
	else echo "lint: WARNING — no shellcheck and none fetchable; skipping it (CI enforces it). \`brew install shellcheck\` to check here."; fi
	@plutil -lint $(REPO)/deploy/*.plist

.PHONY: run
run: ## Run the dashboard in the foreground (Ctrl-C to stop)
	$(BUN) run src/main.ts serve --config $(REPO)/claude-usage.json --port 8787

.PHONY: install
install: ## Render the plist into ~/Library/LaunchAgents and load it
	@mkdir -p $(AGENTS)
	@sed -e 's#__BUN__#$(BUN)#g' -e 's#__REPO__#$(REPO)#g' $(PLIST_SRC) > $(PLIST_DST)
	@echo "Wrote $(PLIST_DST) (BUN=$(BUN) REPO=$(REPO))"
	@launchctl bootout $(DOMAIN)/$(LABEL) 2>/dev/null || true
	@launchctl bootstrap $(DOMAIN) $(PLIST_DST)
	@echo "Loaded $(LABEL)."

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
	@tail -n 40 -f /tmp/claude-usage-serve.out.log /tmp/claude-usage-serve.err.log
