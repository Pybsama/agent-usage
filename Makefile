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

.DEFAULT_GOAL := help

.PHONY: help
help: ## Show this help
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) \
		| awk 'BEGIN{FS=":.*?## "}{printf "  \033[36m%-12s\033[0m %s\n", $$1, $$2}'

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
typecheck: ## Type-check src/ and test/ with the pinned tsc (no emit)
	$(BUN) install --frozen-lockfile
	$(REPO)/node_modules/.bin/tsc --noEmit

.PHONY: test
test: typecheck ## Type-check, then run the test suite
	$(BUN) test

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
deploy: test install status ## Test, (re)install the LaunchAgent, then show status
	@echo "Deployed. Dashboard: http://localhost:8787/"

.PHONY: restart
restart: ## Restart the running dashboard (relaunch the launchd job)
	@launchctl kickstart -k $(DOMAIN)/$(LABEL)
	@echo "Restarted $(LABEL)."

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
