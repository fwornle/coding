.DEFAULT_GOAL := help
PORT ?= 8000
VENV ?= .venv
BIN := $(VENV)/bin
# The pinned toolchain needs Python >= 3.10; macOS's /usr/bin/python3 is 3.9 and often first on PATH.
PYTHON ?= $(shell for p in python3.13 python3.12 python3.11 python3.10 python3; do \
  command -v $$p >/dev/null 2>&1 && $$p -c 'import sys; sys.exit(sys.version_info < (3,10))' 2>/dev/null && { echo $$p; break; }; done)

.PHONY: help
help: ## Show this help
	@grep -hE '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | sort | \
	  awk 'BEGIN{FS=":.*?## "}{printf "  \033[36m%-14s\033[0m %s\n", $$1, $$2}'

$(BIN)/mkdocs: requirements-docs.txt
	@test -n "$(PYTHON)" || { echo 'need Python >= 3.10 (brew install python)'; exit 1; }
	$(PYTHON) -m venv $(VENV)
	$(BIN)/pip install -q -r requirements-docs.txt pytest
	@touch $@

.PHONY: install
install: $(BIN)/mkdocs ## Create .venv and install the documentation toolchain

.PHONY: serve
serve: install ## Serve the site with live reload on http://127.0.0.1:$(PORT)
	$(BIN)/mkdocs serve -a 127.0.0.1:$(PORT)

.PHONY: build
build: install ## Strict build into site/ (fails on broken links, anchors, includes)
	$(BIN)/mkdocs build --strict

.PHONY: test
test: install ## Tier/nav structure checks, then parse every Mermaid diagram (needs Node)
	$(BIN)/pytest -q
	cd tools/mermaid-check && npm ci --no-audit --no-fund --silent && npm run --silent check

.PHONY: check
check: test build ## Everything a commit must pass
