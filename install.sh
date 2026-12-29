#!/bin/bash
# Agent-Agnostic Coding Tools - Universal Installation Script
# Supports: Claude Code (with MCP) and GitHub CoPilot (with fallbacks)
# Platforms: macOS, Linux, Windows (via WSL/Git Bash)
# Version: 2.0.0

# Check if script is being sourced or executed
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
    # Script is being executed directly
    SCRIPT_EXECUTED=true
    set -euo pipefail
else
    # Script is being sourced
    SCRIPT_EXECUTED=false
fi

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
PURPLE='\033[0;35m'
CYAN='\033[0;36m'
NC='\033[0m' # No Color

# Installation configuration
# Save original CODING_REPO before overwriting (for sandbox detection)
ORIGINAL_CODING_REPO="${CODING_REPO:-}"
CODING_REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_LOG="$CODING_REPO/install.log"

# Repository URLs - will be set based on CN/VPN detection

SEMANTIC_ANALYSIS_DIR="$CODING_REPO/integrations/semantic-analysis"

# Installation status tracking
INSIDE_CN=false
PROXY_WORKING=false
INSTALLATION_WARNINGS=()
INSTALLATION_FAILURES=()
SANDBOX_MODE=false
SKIP_ALL_SYSTEM_CHANGES=false
SKIPPED_SYSTEM_DEPS=()

# Unattended / CI controls (set by parse_args / env in main).
#   NON_INTERACTIVE  — never block on a prompt; take documented defaults.
#   ASSUME_YES       — auto-approve confirm_system_change prompts (--yes).
#   CI_LITE          — downgrade missing-infra HARD gates (Docker, agent CLI,
#                      core deps) to warnings so a portability run completes and
#                      reports a summary instead of aborting at the first gap.
#   DRY_RUN          — print the mutation manifest and exit 0 without touching
#                      anything (--dry-run).
NON_INTERACTIVE=false
UPDATE_PHASE=""
ASSUME_YES=false
CI_LITE=false
DRY_RUN=false

# Which agent configuration scope the user chose. See ask_agent_scope().
#   wrapper — nothing outside this repo is configured; bin/coding injects
#             everything per-launch. Bare `claude`/`copilot`/`opencode` are
#             byte-for-byte unaffected. THIS IS THE DEFAULT.
#   global  — hooks/MCP are written into the user's global agent configs, so
#             bare sessions are observed too. Opt-in only.
CODING_AGENT_SCOPE="wrapper"
# --reconfigure: ask the install questions again on a re-run.
INSTALL_RECONFIGURE=false
INSTALL_RERUN=false

# Incremental re-runs (step record, --clean, --redo) and the prerequisite
# checks that run before anything is changed.
# shellcheck source=scripts/lib/install-state.sh
source "$CODING_REPO/scripts/lib/install-state.sh"
# shellcheck source=scripts/lib/install-prereqs.sh
source "$CODING_REPO/scripts/lib/install-prereqs.sh"

# ─────────────────────────────────────────────────────────────────────────────
# Run one installation step under the --ci contract.
#
# WHY THIS EXISTS. `--ci` documents itself as downgrading missing-infra gates
# "from fatal to warnings, so a portability run completes with a summary". It
# did not. An audit of the 39 steps main() runs found TWELVE that can return
# non-zero, every call unguarded, with `set -euo pipefail` active — so any one of
# them killed the run mid-way and the summary was never printed. That is why no
# CI job had ever verified a complete install: it was not possible.
#
# Those returns are not requests to abort. Every one of them is preceded by a
# `warning` and often a "you can fix it later with…" hint, and several push onto
# INSTALLATION_WARNINGS — the author's intent is unmistakably "skip this step and
# carry on", which is exactly what a script with an end-of-run failure summary is
# built for. `error_exit` is this script's mechanism for a real abort.
#
# Scoped to CI_LITE deliberately. An interactive install keeps today's behaviour,
# because changing when a real user's install stops is a separate decision from
# making the documented --ci contract true. The same argument probably applies
# there too, and it is worth a follow-up.
# ─────────────────────────────────────────────────────────────────────────────
run_step() {
    local fn="$1"
    # Incremental: a step listed in install_step_spec (scripts/lib/install-state.sh)
    # that finished cleanly before, with the same inputs, is skipped.
    if install_step_is_current "$fn"; then
        info "✓ ${fn}: unchanged since ${INSTALL_STEP_RECORDED_AT:-the last install} — skipped (--redo ${fn} to run it)"
        INSTALL_SKIPPED_STEPS+=("$fn")
        return 0
    fi
    local warnings_before=${#INSTALLATION_WARNINGS[@]} failures_before=${#INSTALLATION_FAILURES[@]}
    # `local rc=0` then `|| rc=$?`, NOT `if ! "$fn"; then local rc=$?`: after a
    # negated test `$?` is the NEGATION's status, so the latter always reports 0
    # and the diagnostic would state the opposite of what happened. The `||`
    # form also keeps `set -e` from firing on the failure it is here to absorb.
    local rc=0
    "$fn" || rc=$?
    if [[ $rc -ne 0 ]]; then
        warning "Step ${fn}() returned ${rc} — continuing to the summary"
        INSTALLATION_FAILURES+=("${fn} did not complete (returned ${rc})")
    fi
    # Recorded only when it ran cleanly: a step that degraded (a warning or a
    # failure in the summary) runs again next time.
    if [[ $rc -eq 0 && ${#INSTALLATION_WARNINGS[@]} -eq $warnings_before \
          && ${#INSTALLATION_FAILURES[@]} -eq $failures_before ]]; then
        install_step_record "$fn"
    else
        install_step_forget "$fn"
    fi
    return 0
}

# Exit status for the whole install.
#
# This is the other half of run_step, and it is NOT optional. Recording a failed
# step and carrying on is only an improvement if the run still SAYS it failed;
# without this, extending run_step to interactive installs would trade "aborts
# early with a non-zero status" for "runs to the end and exits 0", which is worse
# for anything doing `./install.sh && …`. show_installation_status() only ever
# printed — it never affected the exit code.
#
# --ci is exempt on purpose. There, failures are expected environment gaps (no
# Docker daemon, no agent CLI, no credentials for the private submodules) and the
# documented contract is that a portability run "completes with a summary". CI
# asserts exit 0 for precisely that reason.
install_exit_status() {
    if [[ "$CI_LITE" == "true" ]]; then
        return 0
    fi
    if [[ ${#INSTALLATION_FAILURES[@]} -gt 0 ]]; then
        return 1
    fi
    return 0
}

# ─────────────────────────────────────────────────────────────────────────────
# MUTATION MANIFEST
#
# Every change this installer can make OUTSIDE the repo is declared here, in one
# place, and printed before anything happens. It is declarative on purpose: a
# prose list drifts from reality within a release or two, and the user's whole
# basis for consent is that this list is complete.
#
# Format:  scope|path|action|reversible|why
#
# scope:  repo   — inside $CODING_REPO. Safe: deleting the repo removes it.
#         home   — under $HOME, ours alone. Reversible by uninstall.sh.
#         global — a config file SHARED with the user's own tools. Changing these
#                  affects how bare agents behave. Requires explicit opt-in.
#         system — background services that persist across logins.
#
# uninstall.sh consumes the same table, so the two cannot drift apart.
# ─────────────────────────────────────────────────────────────────────────────
mutation_manifest() {
    cat <<'MANIFEST'
repo|$CODING_REPO/node_modules|create|yes|Node dependencies
repo|$CODING_REPO/.env|append|yes|local settings (history repo URL, feature flags)
repo|$CODING_REPO/.npmrc|create|yes|proxy for npm, only if env vars are not honoured
repo|$CODING_REPO/.git/hooks/pre-commit|replace|yes|knowledge-snapshot guard, which also runs actionlint on staged workflows (original saved as pre-commit.coding-orig) [feature:knowledge]
repo|$CODING_REPO/lib/km-core|checkout|yes|git submodule required for session logging
repo|$CODING_REPO/.coding/|create|yes|per-launch agent config, so nothing global has to change
repo|$CODING_REPO/.coding/history|create|yes|this checkout's session transcripts, in its own learning repo (ignored by this repo). An older .specstory/history here is moved into it [feature:lsl]
home|~/.coding/features.yaml|create|yes|which tier (or features) of coding you chose to install
home|~/.coding/scope|create|no|which tenant owns this machine's knowledge; also names the data root below. Not written if you decline to name one, and never overwritten
home|~/.coding/repos.yaml|create|yes|which GitHub instance your private history and knowledge repos go to, and which repo backs which project
home|~/.coding/data/<scope>/|create|no|your knowledge base and session history, optionally a checkout of YOUR private <scope>-history repo (cloned if it exists, never pushed without confirmation). uninstall.sh never deletes it — removing the scope while leaving this would strand the data behind an unresolvable name
home|~/bin/coding|symlink|yes|makes the `coding` command available on PATH
home|$SHELL_RC|one marker block|yes|exports CODING_REPO and NODE_USE_ENV_PROXY=1 (so Node's fetch honours your proxy), and adds bin/ to PATH
home|~/.gsd-browser/|create|yes|gsd-browser CLI, the mandated browser-automation tool; installer reuses a system Chrome when present and otherwise downloads Chrome for Testing. On macOS also writes config.toml [browser] path + a chromium.app symlink, pinning automation to Chrome for Testing so it cannot intercept AppleScript aimed at your own Chrome
home|~/.gsd-browser/src/|create|yes|only with Rust installed and your consent: gsd-browser and chromiumoxide source plus build output (~2 GB), used to replace the stock binary with one patched for the #fragment-navigation hang (scripts/build-gsd-browser.sh)
home|~/.local/pipx/venvs/mkdocs-material/|create|no|the docs toolchain (mkdocs-material + mkdocs-minify-plugin, as CI and the agent box install it) for `mkdocs build --strict`, via pipx, so nothing lands in a system Python. Remove with `pipx uninstall mkdocs-material`
home|~/.local/bin/actionlint|create|no|actionlint, so the pre-commit hook lints staged GitHub workflows as CI does (with Homebrew present: `brew install actionlint` instead). Remove with `rm ~/.local/bin/actionlint` or `brew uninstall actionlint`
global|~/.claude/settings.json|merge hooks|yes|OPT-IN: adds hooks that run for EVERY claude session, in every project
global|~/.claude.json|merge mcpServers|yes|OPT-IN: MCP servers visible to bare `claude` everywhere
global|~/.claude/commands/|copy skills|yes|OPT-IN: slash commands available to bare `claude` everywhere
global|~/.config/opencode/opencode.json|merge plugins|yes|OPT-IN: plugins load in every opencode session
global|~/.copilot/settings.json|enableFileHooks|yes|OPT-IN (separate): lets repo hooks fire in ANY of your repos
global|~/.copilot/config.json|add trustedFolders|yes|OPT-IN (separate): trusts this repo; rewrite drops JSONC comments
home|$CODING_REPO/../_work/rapid-llm-proxy|clone+build|no|the LLM proxy, its own repo, as a sibling of this checkout (an existing checkout is used as-is and never updated). uninstall.sh leaves it: its .env holds your provider keys [feature:llm-proxy]
system|~/Library/LaunchAgents/com.coding.llm-cli-proxy.plist|create+load|yes|OPT-IN: starts the LLM proxy at login (macOS) [feature:llm-proxy]
system|~/Library/LaunchAgents/com.coding.{lsl-lock-sweeper,sub-agent-*}.plist|create+load|yes|session-logging daemons: capture sub-agent transcripts, clear stale git locks in the history checkout (macOS) [feature:lsl]
system|~/Library/LaunchAgents/com.coding.{obs-api,digest-refs-sweeper}.plist|create+load|yes|the observations API every agent writes through, and its reference sweeper (macOS) [feature:observations]
system|~/Library/LaunchAgents/com.coding.prompt-classifier.plist|create+load|yes|the prompt-complexity judge the proxy asks (macOS) [feature:llm-proxy]
system|~/Library/LaunchAgents/com.coding.{measurement-reconciler,context-turns-sweeper}.plist|create+load|yes|binds live sessions to measurements, and prunes captured context turns (macOS) [feature:performance]
system|~/Library/LaunchAgents/com.coding.health-coordinator.plist|create+load|yes|the health coordinator: re-spawns dead session loggers, serves the features API (macOS) [feature:health]
home|~/.coding/guard/|create|yes|the guard's signing key, approver token, enrolled override factors (public keys / argon2id hashes only) and audit log; mounted into no container [feature:constraints]
system|~/Library/LaunchAgents/com.coding.guard.plist|create+load|yes|the host guard: signs override grants for the agent box, runs its fixed Docker verbs, keeps the audit log in ~/.coding/guard (macOS) [feature:constraints]
system|~/.config/systemd/user/llm-cli-proxy.service|create+enable|yes|OPT-IN: starts the LLM proxy at login (Linux) [feature:llm-proxy]
system|~/.config/systemd/user/{lsl-lock-sweeper,sub-agent-*}.{service,timer}|create+enable|yes|session-logging daemons: capture sub-agent transcripts, clear stale git locks in the history checkout (Linux/WSL, systemd user units) [feature:lsl]
system|~/.config/systemd/user/{obs-api,digest-refs-sweeper}.{service,timer}|create+enable|yes|the observations API every agent writes through, and its reference sweeper (Linux/WSL, systemd user units) [feature:observations]
system|~/.config/systemd/user/prompt-classifier.service|create+enable|yes|the prompt-complexity judge the proxy asks (Linux/WSL, systemd user unit) [feature:llm-proxy]
system|~/.config/systemd/user/{measurement-reconciler,context-turns-sweeper}.{service,timer}|create+enable|yes|binds live sessions to measurements, and prunes captured context turns (Linux/WSL, systemd user units) [feature:performance]
system|~/.config/systemd/user/health-coordinator.service|create+enable|yes|the health coordinator: re-spawns dead session loggers, serves the features API (Linux/WSL, systemd user unit) [feature:health]
system|~/.config/systemd/user/guard.service|create+enable|yes|the host guard: signs override grants for the agent box, runs its fixed Docker verbs, keeps the audit log in ~/.coding/guard (Linux/WSL, systemd user unit) [feature:constraints]
system|Scheduled Task \coding\claude-ctx-sweeper|create|yes|Windows only: hourly cleanup of stale status-line temp files, because nothing else ever reclaims %TEMP% (elsewhere this runs at agent launch and changes nothing)
MANIFEST
}

# Print the manifest grouped by scope, with a hard visual break between what is
# safe and what needs consent.
print_impact_manifest() {
    echo ""
    echo -e "${PURPLE}════════════════════════════════════════════════════════════════════${NC}"
    echo -e "${PURPLE}  WHAT THIS INSTALLER WILL CHANGE ON YOUR MACHINE${NC}"
    echo -e "${PURPLE}════════════════════════════════════════════════════════════════════${NC}"

    local scope path action reversible why line
    local shown_header=""

    for scope in repo home global system; do
        local any=false
        while IFS='|' read -r s path action reversible why; do
            [[ "$s" == "$scope" ]] || continue
            # Only show rows that can actually apply here. Listing a systemd unit
            # on macOS (or a LaunchAgent on Linux) makes the manifest look
            # careless and undermines its purpose as a consent document.
            case "$path" in
                *LaunchAgents*) [[ "$PLATFORM" == "macos" ]] || continue ;;
                *systemd*)      [[ "$PLATFORM" == "linux" || "$PLATFORM" == "wsl" ]] || continue ;;
                "Scheduled Task"*) [[ "$PLATFORM" == "windows" ]] || continue ;;
            esac
            # Same argument, one step further: a row for a feature the user did
            # not select will not happen, and the manifest's entire value is
            # that it is a complete and TRUE account of what will.
            #
            # Only filters once a selection exists. At --dry-run time it has not
            # been made yet, so every row shows — which is correct: the dry run
            # is showing the maximum, and says so.
            local row_feature="${why##*\[feature:}"
            if [[ "$row_feature" != "$why" ]]; then
                row_feature="${row_feature%%\]*}"
                if [[ -n "$ACTIVE_FEATURES" ]] && ! feature_on "$row_feature"; then continue; fi
                why="${why%% \[feature:*}"
            fi
            if [[ "$any" == "false" ]]; then
                any=true
                case "$scope" in
                    repo)
                        echo ""
                        echo -e "${GREEN}▸ Inside the repo — removed entirely if you delete it${NC}"
                        ;;
                    home)
                        echo ""
                        echo -e "${CYAN}▸ In your home directory — ours alone, reverted by ./uninstall.sh${NC}"
                        ;;
                    global)
                        echo ""
                        echo -e "${YELLOW}────────────────────────────────────────────────────────────────────${NC}"
                        echo -e "${YELLOW}▸ SHARED with your own tools — changes how BARE agents behave${NC}"
                        echo -e "${YELLOW}  Skipped unless you opt in. Default is NO.${NC}"
                        ;;
                    system)
                        echo ""
                        echo -e "${YELLOW}▸ Background services that survive logout${NC}"
                        echo -e "${YELLOW}  Skipped unless you opt in. Default is NO.${NC}"
                        ;;
                esac
            fi
            # Expand $CODING_REPO / $SHELL_RC / ~ for display.
            local shown="${path/\$CODING_REPO/$CODING_REPO}"
            shown="${shown/\$SHELL_RC/$SHELL_RC}"
            shown="${shown/#\~/$HOME}"
            printf "    %-58s %s\n" "$shown" "[$action]"
            printf "      └─ %s\n" "$why"
        done < <(mutation_manifest)
    done

    echo ""
    echo -e "${PURPLE}────────────────────────────────────────────────────────────────────${NC}"
    echo "  Everything above is reversible with ./uninstall.sh."
    echo "  Nothing else on your machine is touched. Bare 'claude', 'copilot' and"
    echo "  'opencode' keep working exactly as they do now unless you opt in."
    echo -e "${PURPLE}════════════════════════════════════════════════════════════════════${NC}"
    echo ""
}

# Safety: Confirm before any system-level modification
# Usage: confirm_system_change "action description" "risk warning"
# Returns: 0 if approved, 1 if declined
confirm_system_change() {
    local action="$1"
    local risk="$2"

    # Skip if user already chose to skip all
    if [[ "$SKIP_ALL_SYSTEM_CHANGES" == "true" ]]; then
        return 1
    fi

    # Unattended paths: --yes approves, --ci/--non-interactive declines (safe).
    if [[ "$ASSUME_YES" == "true" ]]; then
        info "[--yes] auto-approving system change: $action"
        return 0
    fi
    if [[ "$NON_INTERACTIVE" == "true" ]]; then
        info "[non-interactive] declining optional system change: $action"
        return 1
    fi

    echo ""
    echo -e "${YELLOW}╔══════════════════════════════════════════════════════════════════════╗${NC}"
    echo -e "${YELLOW}║               SYSTEM MODIFICATION REQUEST                            ║${NC}"
    echo -e "${YELLOW}╚══════════════════════════════════════════════════════════════════════╝${NC}"
    echo ""
    echo -e "${CYAN}Action:${NC} $action"
    echo ""
    echo -e "${RED}Risk:${NC} $risk"
    echo ""
    echo -e "${BLUE}Options:${NC}"
    echo -e "  ${GREEN}y${NC} = Proceed with this action"
    echo -e "  ${YELLOW}n${NC} = Skip this action (installation continues)"
    echo -e "  ${PURPLE}skip-all${NC} = Skip ALL remaining system modifications"
    echo ""
    read -p "$(echo -e ${CYAN}Your choice [y/N/skip-all]: ${NC})" response

    case "$response" in
        [yY]|[yY][eE][sS])
            return 0
            ;;
        skip-all|SKIP-ALL|Skip-all)
            SKIP_ALL_SYSTEM_CHANGES=true
            info "Skipping all remaining system modifications"
            return 1
            ;;
        *)
            return 1
            ;;
    esac
}

# Repository URLs
#
# There is no per-network repo selection any more: every submodule is cloned
# from its public github.com URL, which `git submodule update --init` reads
# straight out of .gitmodules. The eight MEMORY_VISUALIZER_*/SEMANTIC_ANALYSIS_*
# {CN,PUBLIC}_{SSH,HTTPS} variables that used to live here were dead code --
# declared, never referenced by anything in this script -- and the CN mirrors
# they named are retired.

# Platform detection
PLATFORM=""
SHELL_RC=""
detect_platform() {
    case "$(uname -s)" in
        Darwin*)
            PLATFORM="macos"
            ;;
        Linux*)
            # WSL reports "Linux" from `uname -s` but is NOT a native Linux host:
            # there is no launchd, `systemctl --user` may be absent entirely
            # (WSL1 and older WSL2 without systemd), and Docker is Docker Desktop
            # running on the Windows side. Detecting it as its own platform lets
            # those branches be skipped with an explanation instead of failing.
            if [[ -n "${WSL_DISTRO_NAME:-}" ]] \
               || grep -qiE 'microsoft|wsl' /proc/version 2>/dev/null; then
                PLATFORM="wsl"
            else
                PLATFORM="linux"
            fi
            ;;
        MINGW*|CYGWIN*|MSYS*)
            PLATFORM="windows"
            ;;
        *)
            echo -e "${RED}Unsupported platform: $(uname -s)${NC}"
            exit 1
            ;;
    esac

    # Detect actual shell in use (prefer accuracy over platform defaults)
    if [[ -n "$SHELL" ]]; then
        case "$SHELL" in
            */zsh)
                SHELL_RC="$HOME/.zshrc"
                ;;
            */bash)
                # Check which bash config exists and is used
                if [[ -f "$HOME/.bash_profile" ]]; then
                    SHELL_RC="$HOME/.bash_profile"
                elif [[ -f "$HOME/.bashrc" ]]; then
                    SHELL_RC="$HOME/.bashrc"
                else
                    SHELL_RC="$HOME/.bash_profile"  # Create if needed
                fi
                ;;
            *)
                # Fallback to platform default
                if [[ "$PLATFORM" == "macos" ]]; then
                    SHELL_RC="$HOME/.zshrc"
                else
                    SHELL_RC="$HOME/.bashrc"
                fi
                ;;
        esac
    else
        # No $SHELL set, use platform default
        if [[ "$PLATFORM" == "macos" ]]; then
            SHELL_RC="$HOME/.zshrc"
        else
            SHELL_RC="$HOME/.bashrc"
        fi
    fi
}

# Detect if we should run in sandbox mode
detect_sandbox_mode() {
    # Check if ORIGINAL_CODING_REPO is already set and points to a valid coding installation
    if [[ -n "$ORIGINAL_CODING_REPO" ]] && [[ -d "$ORIGINAL_CODING_REPO" ]] && [[ -f "$ORIGINAL_CODING_REPO/bin/coding" ]]; then
        local current_install="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

        # If ORIGINAL_CODING_REPO points to a different installation, use sandbox mode
        if [[ "$ORIGINAL_CODING_REPO" != "$current_install" ]]; then
            SANDBOX_MODE=true

            echo ""
            echo -e "${YELLOW}╔══════════════════════════════════════════════════════════════════════╗${NC}"
            echo -e "${YELLOW}║                                                                      ║${NC}"
            echo -e "${YELLOW}║                      ${RED}SANDBOX MODE DETECTED${YELLOW}                          ║${NC}"
            echo -e "${YELLOW}║                                                                      ║${NC}"
            echo -e "${YELLOW}╚══════════════════════════════════════════════════════════════════════╝${NC}"
            echo ""
            echo -e "${CYAN}A coding installation is already configured at:${NC}"
            echo -e "  ${GREEN}$ORIGINAL_CODING_REPO${NC}"
            echo ""
            echo -e "${CYAN}You are attempting to install to:${NC}"
            echo -e "  ${BLUE}$current_install${NC}"
            echo ""
            echo -e "${YELLOW}Installing in SANDBOX MODE to prevent conflicts.${NC}"
            echo ""
            echo -e "${CYAN}Sandbox mode will:${NC}"
            echo -e "  ${GREEN}✓${NC} NOT modify global shell configs (.zshrc, .bash_profile)"
            echo -e "  ${GREEN}✓${NC} Create local .activate file for manual sourcing"
            echo -e "  ${GREEN}✓${NC} Allow testing install.sh without pollution"
            echo ""
            echo -e "${CYAN}To use this installation after install completes:${NC}"
            echo -e "  ${BLUE}source $current_install/.activate${NC}"
            echo ""

            # Unattended: proceed with the sandbox install (it is non-mutating
            # by design). Interactive behaviour is unchanged (empty = cancel).
            local response
            if [[ "$NON_INTERACTIVE" == "true" ]]; then
                response="y"
                info "[non-interactive] proceeding with sandbox installation"
            else
                read -p "$(echo -e ${YELLOW}Continue with sandbox installation? [y/N]: ${NC})" response || response="n"
            fi
            case "$response" in
                [yY][eE][sS]|[yY])
                    info "Proceeding with sandbox installation..."
                    echo ""
                    ;;
                *)
                    info "Installation cancelled by user"
                    exit 0
                    ;;
            esac
        fi
    fi
}

# Logging functions
#
# Never let logging abort the install. If $INSTALL_LOG is not writable — a
# root-owned checkout, a read-only mount, a directory owned by another user —
# every log() call would fail, and under `set -e` the very first one killed the
# script with a bare "Permission denied" before any of our own diagnostics could
# explain why. Fall back to a temp file once, tell the user where it went, and
# carry on.
log() {
    if [[ "${INSTALL_LOG_WRITABLE:-unknown}" == "unknown" ]]; then
        if ( : >> "$INSTALL_LOG" ) 2>/dev/null; then
            INSTALL_LOG_WRITABLE=yes
        else
            local fallback="${TMPDIR:-/tmp}/coding-install-$$.log"
            echo -e "${YELLOW}⚠️  Cannot write $INSTALL_LOG — logging to $fallback instead${NC}" >&2
            INSTALL_LOG="$fallback"
            if ( : >> "$INSTALL_LOG" ) 2>/dev/null; then
                INSTALL_LOG_WRITABLE=yes
            else
                INSTALL_LOG_WRITABLE=no
            fi
        fi
    fi
    [[ "$INSTALL_LOG_WRITABLE" == "yes" ]] || return 0
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" >> "$INSTALL_LOG" 2>/dev/null || true
}

error_exit() {
    echo -e "${RED}ERROR: $1${NC}" >&2
    log "ERROR: $1"
    exit 1
}

success() {
    echo -e "${GREEN}✅ $1${NC}"
    log "SUCCESS: $1"
}

info() {
    echo -e "${BLUE}ℹ️  $1${NC}"
    log "INFO: $1"
}

warning() {
    echo -e "${YELLOW}⚠️  $1${NC}"
    log "WARNING: $1"
}

# ─────────────────────────────────────────────────────────────────────────────
# run_with_timeout <seconds> <command...>
#
# WHY THIS EXISTS. `timeout` is GNU coreutils. It is NOT present on a stock
# macOS, and this installer's own dependency gate treats it as SOFT: the user
# can decline `brew install coreutils` and the run continues with
# SKIPPED_SYSTEM_DEPS+=("coreutils"). So every bare `timeout` call site is
# conditional on a dependency we explicitly allow to be missing.
#
# The failure is silent rather than loud, which is what makes it worth a helper.
# `timeout 5s copilot --version` on a box without coreutils does not report
# "timeout not found" to the user — it fails, the guard reads that as "copilot
# did not respond", and the installer skips proxy setup for someone who has
# copilot installed and working. Same shape at the `git pull` sites: a missing
# binary is indistinguishable from a network stall.
#
# Resolution order: `timeout`, then `gtimeout` (Homebrew's un-prefixed name),
# then a bash-native watchdog. The identity probe matters on Windows, where
# `timeout` can resolve to C:\Windows\System32\timeout.exe — a completely
# different command (`timeout /t N`, pauses for a keypress). Matching on the
# coreutils banner rejects it rather than handing it arguments it will misread.
#
# The probe captures with $( ) instead of piping to `grep -q`: grep closing the
# pipe early sends SIGPIPE, pipefail turns that into a non-zero pipeline, and we
# would reject the very GNU timeout we were looking for.
#
# Returns 124 on timeout, matching GNU timeout, so call sites can tell "timed
# out" from "command failed" identically on all three platforms.
# ─────────────────────────────────────────────────────────────────────────────
CODING_TIMEOUT_BIN=""
CODING_TIMEOUT_RESOLVED=false

resolve_timeout_bin() {
    [[ "$CODING_TIMEOUT_RESOLVED" == "true" ]] && return 0
    CODING_TIMEOUT_RESOLVED=true
    local candidate ver
    for candidate in timeout gtimeout; do
        command -v "$candidate" >/dev/null 2>&1 || continue
        ver="$("$candidate" --version 2>/dev/null || true)"
        case "$ver" in
            *[Cc]oreutils*) CODING_TIMEOUT_BIN="$candidate"; return 0 ;;
        esac
    done
    CODING_TIMEOUT_BIN=""
    return 0
}

run_with_timeout() {
    local secs="$1"; shift
    resolve_timeout_bin

    if [[ -n "$CODING_TIMEOUT_BIN" ]]; then
        "$CODING_TIMEOUT_BIN" "${secs}s" "$@"
        return $?
    fi

    # No GNU timeout on this machine. Run the command in the background and let
    # a watchdog kill it. The watchdog's output goes to /dev/null so it never
    # holds open the pipe of a `$(run_with_timeout ...)` capture — otherwise the
    # substitution would block for the full timeout even when the command
    # finished immediately.
    "$@" &
    local cmd_pid=$!
    (
        rwt_elapsed=0
        while [[ "$rwt_elapsed" -lt "$secs" ]]; do
            kill -0 "$cmd_pid" 2>/dev/null || exit 0
            sleep 1
            # `rwt_elapsed=$(( ... + 1 ))`, never `((rwt_elapsed++))`: the latter
            # evaluates to the PRE-increment value, so at 0 it returns 1, and
            # under `set -e` bash 5 (Linux) aborts where bash 3.2 (macOS) does
            # not. That divergence has bitten this repo before.
            rwt_elapsed=$((rwt_elapsed + 1))
        done
        kill -TERM "$cmd_pid" 2>/dev/null || true
    ) >/dev/null 2>&1 &
    local dog_pid=$!

    local rc=0
    wait "$cmd_pid" 2>/dev/null || rc=$?
    kill -TERM "$dog_pid" 2>/dev/null || true
    wait "$dog_pid" 2>/dev/null || true

    # 143 = SIGTERM, i.e. the watchdog fired. Report it as GNU timeout would.
    [[ $rc -eq 143 ]] && rc=124
    return $rc
}

# Gate for anything that writes a config file SHARED with the user's own tools
# (~/.claude, ~/.claude.json, ~/.config/opencode, ~/.opencode, ~/.copilot).
#
# Requirement: installing this project MUST NOT change how bare `claude`,
# `copilot` or `opencode` behave. Those configs are global, so writing them
# changes every project on the machine — therefore they are opt-in only, and
# CODING_AGENT_SCOPE defaults to "wrapper".
#
# Usage, as the first line of any such function:
#     require_global_scope "what this would configure" || return 0
#
# In wrapper mode the equivalent capability is injected per-launch by bin/coding
# instead, so the feature is not lost for agents started through the wrapper.
require_global_scope() {
    local what="$1"
    if [[ "$CODING_AGENT_SCOPE" == "global" ]]; then
        return 0
    fi
    info "Skipping $what (wrapper-scoped install — your global agent config is untouched)"
    log "SKIP (wrapper scope): $what"
    return 1
}

# Set KEY=VALUE in the repo-local .env, replacing any existing line for KEY.
# Idempotent: re-running never appends a duplicate. Repo-local only — this
# never touches the user's shell environment or any file outside $CODING_REPO.
set_env_var() {
    local key="$1" value="$2"
    local env_file="$CODING_REPO/.env"

    [[ -f "$env_file" ]] || touch "$env_file"

    if grep -q "^${key}=" "$env_file" 2>/dev/null; then
        local tmp
        tmp="$(mktemp)"
        awk -v k="$key" -v v="$value" '
            $0 ~ "^" k "=" { print k "=" v; found=1; next }
            { print }
            END { if (!found) print k "=" v }
        ' "$env_file" > "$tmp" && mv "$tmp" "$env_file"
    else
        echo "${key}=${value}" >> "$env_file"
    fi
    log "Set ${key}=${value} in .env"
}

# ─────────────────────────────────────────────────────────────────────────────
# Proxy configuration for the install itself
#
# WHY THIS EXISTS: `npm install` resolves and downloads from the network, and
# native modules (fastembed -> onnxruntime-node) fetch prebuilt binaries from
# github.com in their lifecycle scripts. Behind a corporate proxy with no
# proxy env set, that fails with `getaddrinfo ENOTFOUND github.com` several
# minutes into the install. This must therefore run BEFORE any network step.
#
# INVARIANT: this function never unsets a proxy variable it did not set itself.
# scripts/detect-network.sh deliberately unsets HTTP_PROXY/HTTPS_PROXY when it
# cannot reach proxydetox — correct for a macOS launcher, actively harmful here,
# because on a corporate Linux box the user's own working proxy would be
# destroyed. We reuse its detection, never its mutation.
#
# Opt out entirely with CODING_INSTALL_PROXY=0.
# ─────────────────────────────────────────────────────────────────────────────

PROXY_SOURCE=""          # human-readable origin of the proxy we selected
NETWORK_DIRECT_OK=false  # true when github.com is reachable with no proxy
NETWORK_OK=true          # false once preflight proves the network is unusable;
                         # network-dependent steps then skip instead of failing

# Verify a proxy candidate by actually fetching through it. A listening port is
# not evidence; a 200/301 from github.com is.
_proxy_verifies() {
    local px="$1"
    [[ -n "$px" ]] || return 1
    curl -sS -o /dev/null --connect-timeout 6 --max-time 20 -x "$px" https://github.com/ >/dev/null 2>&1
}

_direct_verifies() {
    curl -sS -o /dev/null --connect-timeout 6 --max-time 20 --noproxy '*' https://github.com/ >/dev/null 2>&1
}

# Collect candidate proxies from the places corporate Linux/Windows boxes
# actually keep them. Order matters: the user's own environment wins.
_proxy_candidates() {
    local c

    # 1. Whatever the user already exported (captured before we touch anything).
    #    if/fi, not `[[ ]] && echo`: under `set -e` the failing AND-list would
    #    abort this function and silently truncate the candidate list.
    if [[ -n "${USER_PROXY:-}" ]]; then echo "$USER_PROXY"; fi

    # 2. An existing npm proxy config (honours a hand-written ~/.npmrc)
    if command -v npm >/dev/null 2>&1; then
        for c in $(npm config get https-proxy 2>/dev/null) $(npm config get proxy 2>/dev/null); do
            [[ "$c" == "null" || "$c" == "undefined" || -z "$c" ]] || echo "$c"
        done
    fi

    # 3. /etc/environment — the standard system-wide spot on Debian/Ubuntu
    if [[ -r /etc/environment ]]; then
        grep -hoiE '(https?_proxy)=["'"'"']?[^"'"'"'[:space:]]+' /etc/environment 2>/dev/null \
            | sed -E 's/^[^=]+=["'"'"']?//' || true
    fi

    # 4. APT's proxy — very common corporate footprint, and often the only one set
    if compgen -G "/etc/apt/apt.conf.d/*" >/dev/null 2>&1; then
        grep -hoiE 'Acquire::https?::Proxy[[:space:]]+"[^"]+"' /etc/apt/apt.conf.d/* 2>/dev/null \
            | sed -E 's/.*"([^"]+)".*/\1/' || true
    fi

    # 5. A local PAC-aware proxy (proxydetox / cntlm), the sanctioned Linux answer
    echo "http://127.0.0.1:3128"
}

configure_proxy_for_install() {
    # Node >= 24's built-in fetch() ignores HTTP(S)_PROXY unless this is set, so
    # every Node step behind a proxy fails with `fetch failed` (ENOTFOUND) while
    # curl through the same proxy works. Harmless without proxy vars (Node then
    # connects directly) and ignored by older Node — so set it unconditionally,
    # including under CODING_INSTALL_PROXY=0, where it makes Node honour the
    # environment "as-is" just like curl and npm do.
    export NODE_USE_ENV_PROXY=1

    if [[ "${CODING_INSTALL_PROXY:-1}" == "0" ]]; then
        info "Proxy auto-configuration disabled (CODING_INSTALL_PROXY=0) — using the environment as-is"
        return 0
    fi

    echo -e "\n${CYAN}🌐 Configuring network access for the installation...${NC}"

    # Capture the user's proxy BEFORE anything can modify the environment.
    USER_PROXY="${HTTPS_PROXY:-${https_proxy:-${HTTP_PROXY:-${http_proxy:-}}}}"

    # Reuse the launcher's detection library. It is written for `set -e` only,
    # so relax `set -u` across the source+call and restore it afterwards.
    local _had_u=0
    case "$-" in *u*) _had_u=1 ;; esac
    set +u
    : "${CODING_FORCE_CN:=}"
    if [[ -r "$CODING_REPO/scripts/detect-network.sh" ]]; then
        # shellcheck source=/dev/null
        source "$CODING_REPO/scripts/detect-network.sh" >/dev/null 2>&1 || true
        if declare -f detect_corporate_network >/dev/null 2>&1; then
            detect_corporate_network >/dev/null 2>&1 || true
        fi
    fi
    if [[ "$_had_u" == "1" ]]; then set -u; fi

    if [[ "${INSIDE_CN:-false}" == "true" ]]; then
        info "Corporate network detected"
    else
        info "Corporate network not detected (public or VPN-less)"
    fi

    # 1. Test the environment EXACTLY as npm will see it. If the user already
    #    has a working setup (proxy or not), change nothing at all.
    if curl -sS -o /dev/null --connect-timeout 8 --max-time 25 https://github.com/ >/dev/null 2>&1; then
        PROXY_WORKING=true
        if [[ -n "$USER_PROXY" ]]; then
            PROXY_SOURCE="$USER_PROXY"
            success "Your existing proxy works ($USER_PROXY) — leaving it untouched"
        else
            NETWORK_DIRECT_OK=true
            PROXY_SOURCE="direct"
            success "github.com reachable directly — no proxy needed"
        fi
        return 0
    fi

    # 2. The environment as-is does NOT work. If a proxy is configured, it is
    #    the likely culprit — check whether bypassing it succeeds. This is the
    #    one case where we override a user proxy, and only for this process:
    #    a verifiably broken proxy is not something to preserve.
    if [[ -n "$USER_PROXY" ]] && _direct_verifies; then
        warning "Configured proxy '$USER_PROXY' cannot reach github.com, but direct access works"
        info "  Bypassing it for this installation only (your shell config is not modified)"
        unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy
        NETWORK_DIRECT_OK=true
        PROXY_WORKING=true
        PROXY_SOURCE="direct (configured proxy bypassed)"
        return 0
    fi

    info "Neither direct access nor the current environment reaches github.com — searching for a proxy..."

    local cand seen=""
    while IFS= read -r cand; do
        [[ -n "$cand" ]] || continue
        # Normalise before dedup: bare host:port -> URL, and strip trailing
        # slashes so "…:3128/" and "…:3128" are not probed twice.
        [[ "$cand" == *://* ]] || cand="http://$cand"
        cand="${cand%%/}"
        case "$seen" in *"|$cand|"*) continue ;; esac
        seen="$seen|$cand|"

        info "  trying $cand ..."
        if _proxy_verifies "$cand"; then
            export HTTP_PROXY="$cand"  HTTPS_PROXY="$cand"
            export http_proxy="$cand"  https_proxy="$cand"
            # npm honours these and, unlike a config file, they propagate into
            # the child processes that native lifecycle scripts spawn.
            export npm_config_proxy="$cand" npm_config_https_proxy="$cand"

            # NO_PROXY is additive — never clobber what the user set.
            local base_no_proxy="localhost,127.0.0.1,::1,.bmwgroup.net"
            if [[ -n "${NO_PROXY:-${no_proxy:-}}" ]]; then
                export NO_PROXY="${NO_PROXY:-$no_proxy},$base_no_proxy"
            else
                export NO_PROXY="$base_no_proxy"
            fi
            export no_proxy="$NO_PROXY"

            PROXY_WORKING=true
            PROXY_SOURCE="$cand"
            success "Using proxy $cand for this installation"
            info "  (exported for this process only — your shell config is not modified)"
            return 0
        fi
    done < <(_proxy_candidates)

    # Nothing worked. Change NOTHING and let preflight fail with real guidance.
    PROXY_WORKING=false
    PROXY_SOURCE=""
    warning "No working proxy found — leaving your environment untouched"
    return 0
}

# Fail fast, before the expensive npm install, with an actionable message.
preflight_network() {
    echo -e "\n${CYAN}🔎 Verifying network reachability before installing dependencies...${NC}"

    local failed=()
    local host

    # With a proxy configured the client does not resolve the target itself —
    # the proxy does — so only DNS-check when we are going direct.
    if [[ -z "$PROXY_SOURCE" || "$PROXY_SOURCE" == "direct" ]]; then
        if ! python3 -c "import socket,sys; socket.gethostbyname('github.com')" >/dev/null 2>&1; then
            failed+=("DNS: cannot resolve github.com")
        fi
    fi

    for host in "https://github.com/" "https://registry.npmjs.org/"; do
        if ! curl -sS -o /dev/null --connect-timeout 8 --max-time 25 "$host" >/dev/null 2>&1; then
            failed+=("HTTP: cannot reach $host")
        fi
    done

    if [[ ${#failed[@]} -eq 0 ]]; then
        success "Network OK (via ${PROXY_SOURCE:-direct})"
        return 0
    fi

    echo ""
    echo -e "${RED}Network preflight failed:${NC}"
    local f; for f in "${failed[@]}"; do echo "  ✗ $f"; done
    echo ""
    echo -e "${YELLOW}This is the exact failure that kills 'npm install' several minutes in,${NC}"
    echo -e "${YELLOW}inside onnxruntime-node's postinstall (ENOTFOUND github.com).${NC}"
    echo ""
    echo -e "${CYAN}Detected:${NC}"
    echo "  corporate network : ${INSIDE_CN:-false}"
    echo "  proxy in use      : ${PROXY_SOURCE:-none}"
    echo ""
    echo -e "${CYAN}Fix one of these, then re-run ./install.sh:${NC}"
    echo "  • export https_proxy=http://<corp-proxy>:<port>   (check /etc/environment, or ask IT)"
    echo "  • run a local PAC-aware proxy (proxydetox, cntlm) on 127.0.0.1:3128"
    echo "  • connect to the VPN, or leave the corporate network entirely"
    echo ""

    if [[ "$CI_LITE" == "true" ]]; then
        # CI-lite exists to exercise the script's portability without a network.
        # Record the failure and let the run continue — but mark the network as
        # down so the steps that REQUIRE it skip cleanly instead of failing deep
        # inside npm with a misleading "Failed to install Node.js dependencies".
        warning "Network unreachable — continuing (CI-lite portability run)"
        info "  Network-dependent steps will be skipped, not attempted."
        NETWORK_OK=false
        INSTALLATION_FAILURES+=("Network preflight failed: ${failed[*]}")
        return 0
    fi

    error_exit "Network preflight failed — see the guidance above."
}

# Check for required dependencies
check_dependencies() {
    echo -e "${CYAN}🔍 Checking dependencies...${NC}"
    
    local missing_deps=()
    
    # Core dependencies
    if ! command -v git >/dev/null 2>&1; then
        missing_deps+=("git")
    fi
    
    if ! command -v node >/dev/null 2>&1; then
        missing_deps+=("node")
    else
        # Node.js exists - verify it actually works (catches library issues like simdjson mismatch)
        local node_health_output
        if ! node_health_output=$(node -e "console.log('ok')" 2>&1); then
            echo ""
            echo -e "${RED}╔══════════════════════════════════════════════════════════════════════╗${NC}"
            echo -e "${RED}║                                                                      ║${NC}"
            echo -e "${RED}║              ⚠️  NODE.JS IS BROKEN ⚠️                                  ║${NC}"
            echo -e "${RED}║                                                                      ║${NC}"
            echo -e "${RED}╚══════════════════════════════════════════════════════════════════════╝${NC}"
            echo ""
            echo -e "${YELLOW}Node.js is installed but fails to execute. This is commonly caused by${NC}"
            echo -e "${YELLOW}Homebrew library version mismatches (e.g., libsimdjson, libuv).${NC}"
            echo ""
            echo -e "${CYAN}Error:${NC}"
            # `|| true`: head -5 closes the pipe once it has its five lines,
            # echo takes SIGPIPE (141), and under pipefail+errexit that would
            # abort the installer in the middle of explaining a broken Node.
            echo "$node_health_output" | head -5 || true
            echo ""
            echo -e "${CYAN}Common causes and fixes:${NC}"
            echo -e "  ${GREEN}1.${NC} Library mismatch after Homebrew update - try: brew upgrade"
            echo -e "  ${GREEN}2.${NC} Use nvm for isolated Node management: nvm install --lts && nvm use --lts"
            echo -e "  ${GREEN}3.${NC} Check if libsimdjson needs linking: brew link simdjson"
            echo ""
            echo -e "${RED}IMPORTANT:${NC} This installer will NOT attempt to fix your Node installation."
            echo -e "           Please resolve this issue manually before proceeding."
            echo ""
            error_exit "Node.js is broken. Please fix it before running this installer."
        fi

        # Supported range: Node 22 (the services image is node:22; 18 and 20
        # are past end-of-life) to 24, the newest LTS the native modules are
        # tested on. WARNS rather than aborts, deliberately: hard-gating a
        # machine that works today is the mistake P1 removed when it stopped
        # hard-requiring plantuml and tmux. Outside the range, prereq_node_version
        # (scripts/lib/install-prereqs.sh) offers to switch with nvm.
        prereq_node_version
    fi

    if ! command -v npm >/dev/null 2>&1; then
        missing_deps+=("npm")
    fi
    
    if ! command -v python3 >/dev/null 2>&1; then
        missing_deps+=("python3")
    fi
    
    if ! command -v curl >/dev/null 2>&1; then
        missing_deps+=("curl")
    fi

    # ── Soft dependencies: report, never block ───────────────────────────────
    # None of these justify aborting the install:
    #
    #   jq       Every consumer has a non-jq fallback (setup_mcp_config, the
    #            Claude hook installer). Absence degrades, it does not break.
    #   plantuml install_plantuml() runs LATER in main() and offers both a
    #            "skip" option and a repo-local JAR fallback. Gating on it here
    #            aborted the install before its own installer could ever run —
    #            the gate and the installer for the same tool were inverted.
    #   tmux     Never used by install.sh at all. It is a launch-time need and
    #            is already enforced where it belongs, in config/agents/*.sh.
    #            On Windows the hint below even admits tmux is unavailable
    #            natively, yet the gate still killed the install.
    local soft_deps=()
    command -v jq       >/dev/null 2>&1 || soft_deps+=("jq")
    command -v plantuml >/dev/null 2>&1 || soft_deps+=("plantuml")
    command -v tmux     >/dev/null 2>&1 || soft_deps+=("tmux")

    # Platform-specific checks
    if [[ "$PLATFORM" == "macos" ]]; then
        if ! command -v brew >/dev/null 2>&1; then
            warning "Homebrew not found. Some installations may require manual setup."
        else
            # Check for GNU coreutils (provides timeout command needed by test scripts)
            if ! command -v timeout >/dev/null 2>&1; then
                if confirm_system_change \
                    "Install GNU coreutils via Homebrew (brew install coreutils)" \
                    "Provides the 'timeout' command needed for test scripts. Safe to install."; then
                    info "Installing GNU coreutils (for timeout command)..."
                    if brew install coreutils; then
                        # Add gnubin to PATH for this session
                        export PATH="/opt/homebrew/opt/coreutils/libexec/gnubin:$PATH"
                        success "GNU coreutils installed successfully"
                        info "Adding gnubin to PATH in shell config..."
                        # Add to shell config if not already there
                        if ! grep -q "coreutils/libexec/gnubin" "$SHELL_RC" 2>/dev/null; then
                            echo '' >> "$SHELL_RC"
                            echo '# GNU coreutils (provides timeout, etc.)' >> "$SHELL_RC"
                            echo 'export PATH="/opt/homebrew/opt/coreutils/libexec/gnubin:$PATH"' >> "$SHELL_RC"
                        fi
                    else
                        warning "Failed to install GNU coreutils. Some test scripts may not work."
                        SKIPPED_SYSTEM_DEPS+=("coreutils")
                    fi
                else
                    warning "Skipped coreutils installation. timeout command may not be available."
                    SKIPPED_SYSTEM_DEPS+=("coreutils")
                    info "To install manually: brew install coreutils"
                fi
            else
                success "GNU coreutils (timeout) is already available"
            fi
        fi
    fi
    
    if [[ ${#missing_deps[@]} -ne 0 ]]; then
        echo -e "${RED}Missing required dependencies: ${missing_deps[*]}${NC}"
        echo -e "${YELLOW}Please install the missing dependencies and run the installer again.${NC}"
        
        # Provide installation hints — these list ONLY the hard requirements.
        # Soft deps are reported separately below and never block.
        echo -e "\n${CYAN}Installation hints:${NC}"
        case "$PLATFORM" in
            macos)
                echo "  - Install Homebrew: /bin/bash -c \"\$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)\""
                echo "  - Then run: brew install git node python3 curl"
                ;;
            linux|wsl)
                echo "  - Ubuntu/Debian: sudo apt-get update && sudo apt-get install -y git nodejs npm python3 python3-pip curl"
                echo "  - RHEL/CentOS:   sudo yum install -y git nodejs npm python3 python3-pip curl"
                echo "  - Arch:          sudo pacman -S git nodejs npm python python-pip curl"
                ;;
            windows)
                echo "  - Install Git Bash: https://git-scm.com/downloads"
                echo "  - Install Node.js:  https://nodejs.org/"
                echo "  - Install Python:   https://www.python.org/downloads/"
                ;;
        esac
        if [[ "$CI_LITE" == "true" ]]; then
            warning "Missing core dependencies (${missing_deps[*]}) — continuing (CI-lite portability run)"
            INSTALLATION_FAILURES+=("Core dependencies missing: ${missing_deps[*]}")
        else
            # Not `exit 1` here: the checks below still run, so prereq_report
            # lists EVERYTHING missing in one go instead of one per re-run.
            PREREQ_BLOCKERS+=("Required tools missing: ${missing_deps[*]} (see the hints above)")
        fi
    fi

    if [[ ${#missing_deps[@]} -eq 0 ]]; then
        success "All required dependencies are installed"
    fi

    # Soft dependencies: inform, then carry on. Each line says what is lost and
    # who fixes it, so the user never has to guess whether it matters.
    if [[ ${#soft_deps[@]} -ne 0 ]]; then
        echo ""
        info "Optional tools not found: ${soft_deps[*]} (installation continues)"
        local _sd
        for _sd in "${soft_deps[@]}"; do
            case "$_sd" in
                jq)       echo "    • jq       — JSON edits fall back to python3/node. Install for cleaner merges." ;;
                plantuml) echo "    • plantuml — this installer offers to install it later, or use a repo-local JAR." ;;
                tmux)     echo "    • tmux     — only needed when you launch an agent via 'coding'; install before first use." ;;
            esac
        done
        INSTALLATION_WARNINGS+=("Optional tools missing: ${soft_deps[*]}")
    fi

    # The rest of what a fresh machine typically lacks (fresh Ubuntu/WSL has no
    # make/g++ and no Docker), checked and offered NOW, before any npm install
    # or image build. prereq_report stops here, once, with the full list.
    echo ""
    if [[ "$PLATFORM" != "windows" ]]; then prereq_build_tools; fi
    prereq_docker
    prereq_report
}

# A release tarball (lib/install/layout.cjs, scripts/release/build-tarball.mjs)
# carries every submodule VENDORED at its pinned SHA and has no .git anywhere, so
# "is it a git checkout?" is the wrong question there: the code is present and
# must not be pulled, initialised or re-cloned. release.json at the root is what
# marks a release tree; a non-empty package.json in the submodule is what marks
# it present.
is_release_tree() { [[ -f "$CODING_REPO/release.json" ]]; }
submodule_vendored() {
    is_release_tree && [[ -f "$1/package.json" || -f "$1/pyproject.toml" ]]
}

# Install semantic analysis MCP server (git submodule)
install_semantic_analysis() {
    skip_unless_feature knowledge "semantic analysis" || return 0
    echo -e "\n${CYAN}🧠 Installing semantic analysis MCP server (git submodule)...${NC}"

    cd "$CODING_REPO"

    # Check for both .git directory and .git file (for submodules)
    if submodule_vendored "$SEMANTIC_ANALYSIS_DIR"; then
        info "semantic-analysis is vendored in this release — nothing to fetch"
    elif [[ -d "$SEMANTIC_ANALYSIS_DIR/.git" ]] || [[ -f "$SEMANTIC_ANALYSIS_DIR/.git" ]]; then
        info "semantic-analysis submodule already exists, updating..."
        cd "$SEMANTIC_ANALYSIS_DIR"
        if run_with_timeout 10 git pull origin main 2>/dev/null; then
            success "semantic-analysis updated"
        else
            info "Could not update semantic-analysis (may be on specific commit)"
        fi
    else
        info "Initializing semantic-analysis submodule..."
        # On a machine that cannot reach the private remote this is missing
        # infra, and --ci promises to downgrade that class. It stays FATAL for
        # a real install, because a user without the semantic-analysis server has no working MCP layer and
        # should be told so immediately rather than discovering it later.
        #
        # More than one cause lands here, which is why the message does not
        # name one: no network to github.com, or the Docker install harness,
        # which builds from a tar of tracked files and so has no .git at all
        # ("not a git repository").
        if ! git submodule update --init --recursive integrations/semantic-analysis; then
            if [[ "$CI_LITE" == "true" ]]; then
                warning "Could not initialize the semantic-analysis submodule"
                info "  → the semantic-analysis MCP server will be unavailable."
                info "  → fix later with: git submodule update --init --recursive integrations/semantic-analysis && ./install.sh"
                INSTALLATION_FAILURES+=("semantic-analysis submodule unavailable (MCP server not built)")
                return 0
            fi
            error_exit "Failed to initialize semantic-analysis submodule"
        fi
    fi

    # Only proceed with build if we have the repository
    if [[ -d "$SEMANTIC_ANALYSIS_DIR" && -f "$SEMANTIC_ANALYSIS_DIR/package.json" ]]; then
        info "Installing semantic analysis dependencies..."
        cd "$SEMANTIC_ANALYSIS_DIR"

        # Check for Node.js
        if ! command -v node &> /dev/null; then
            warning "Node.js not found. Please install Node.js 22+ (LTS) to use semantic analysis."
            return 1
        fi

        # @fwornle/km-core is linked from the submodule (file:../../lib/km-core):
        # ensure_km_core_link() has built lib/km-core/dist by this point, and a
        # link carries no version in its name and no integrity hash to drift.

        # Install dependencies and build.
        #
        # --legacy-peer-deps: openai declares an optional peer dep on zod@^3.23.8
        # while this package needs zod@^4.3.6 (required by @modelcontextprotocol/sdk).
        # openai only arrives optionally via @rapid/llm-proxy, so relaxing peer
        # resolution is safe here and the alternative is a hard install failure.
        #
        # --ignore-scripts: same reason as km-core's install above —
        # onnxruntime-node's postinstall downloads a GPU binary straight from
        # github.com using undici, which ignores HTTP(S)_PROXY and so hangs or
        # fails outright behind a corporate proxy. Verified safe to skip here:
        # this package has no dependency that needs a postinstall to be usable
        # (no better-sqlite3, no node-gyp build). The one platform-specific
        # binary that does matter, fastembed's tokenizer, is installed
        # explicitly by install_fastembed_native().

        # A failure here leaves the knowledge feature without its server, so it
        # is a FAILURE of the install, not a warning the summary forgets.
        if ! npm install --legacy-peer-deps --ignore-scripts; then
            warning "Failed to install semantic analysis dependencies"
            INSTALLATION_FAILURES+=("semantic-analysis: npm install failed (see the npm error above)")
            cd "$CODING_REPO"
            return 1
        fi
        if ! npm run build; then
            warning "Failed to build semantic analysis server"
            INSTALLATION_FAILURES+=("semantic-analysis: build failed (see the build error above)")
            cd "$CODING_REPO"
            return 1
        fi

        # Make built server executable
        if [[ -f "dist/index.js" ]]; then
            chmod +x dist/index.js
        fi

        success "Semantic analysis MCP server installed successfully"
    else
        warning "Semantic analysis repository not available - skipping build"
    fi

    cd "$CODING_REPO"
}

# Install MCP Constraint Monitor with Professional Dashboard (git submodule)
install_constraint_monitor() {
    skip_unless_feature constraints "the constraint monitor" || return 0
    echo -e "\n${CYAN}🚦 Installing MCP Constraint Monitor with Professional Dashboard (git submodule)...${NC}"

    cd "$CODING_REPO"

    local constraint_monitor_dir="$CODING_REPO/integrations/constraint-monitor"

    # Initialize or update submodule (check for both .git directory and .git file)
    if submodule_vendored "$constraint_monitor_dir"; then
        info "constraint-monitor is vendored in this release — nothing to fetch"
    elif [[ -d "$constraint_monitor_dir/.git" ]] || [[ -f "$constraint_monitor_dir/.git" ]]; then
        info "constraint-monitor submodule already exists, updating..."
        cd "$constraint_monitor_dir"
        if run_with_timeout 10 git pull origin main 2>/dev/null; then
            success "constraint-monitor updated"
        else
            info "Could not update constraint-monitor (may be on specific commit)"
        fi
    else
        info "Initializing constraint-monitor submodule..."
        git submodule update --init --recursive integrations/constraint-monitor || {
            warning "Failed to initialize constraint-monitor submodule"
            info "You can manually clone: git clone https://github.com/fwornle/constraint-monitor.git integrations/constraint-monitor"
            INSTALLATION_WARNINGS+=("constraint-monitor: Failed to initialize submodule")
            return 1
        }
    fi

    # Install constraint monitor dependencies
    if [[ -d "$constraint_monitor_dir" && -f "$constraint_monitor_dir/package.json" ]]; then
        cd "$constraint_monitor_dir"

        # Run the constraint monitor's own install script (skip hooks - we handle those in main install)
        if [[ -f "install.sh" ]]; then
            info "Running constraint monitor installation (dependencies only)..."
            bash install.sh --skip-hooks || warning "Constraint monitor installation had issues"
        else
            # Fallback to manual installation if install.sh doesn't exist
            info "Installing constraint monitor dependencies..."
            npm install || warning "Failed to install constraint monitor dependencies"
        fi

        # Install professional dashboard dependencies
        if [[ -d "dashboard" ]]; then
            info "Installing professional dashboard dependencies..."
            cd dashboard

            # Prefer pnpm if available (Next.js works better with pnpm)
            if command -v pnpm >/dev/null 2>&1; then
                pnpm install || npm install || warning "Failed to install dashboard dependencies"
            else
                npm install || warning "Failed to install dashboard dependencies"
            fi

            cd ..
            success "Professional Dashboard dependencies installed"
            info "Dashboard runs on port 3030"
        else
            warning "Dashboard directory not found in constraint monitor"
        fi

        # better-sqlite3 is a native module: it ships a .node binary compiled
        # against one specific NODE_MODULE_VERSION. `npm install` above does NOT
        # rebuild it when the installed copy already satisfies the semver range —
        # it only rebuilds what it actually (re)installs — so a binary left over
        # from an earlier Node major survives untouched and fails at RUNTIME with
        # "was compiled against a different Node.js version". That is not
        # hypothetical here: d622385a3 settled this project on Node 22 LTS, so
        # anyone upgrading from an older default hits exactly this. Rebuild
        # against whatever Node is active right now.
        #
        # Non-fatal: on a machine with no toolchain (common on Windows without
        # Build Tools) the rebuild fails, and a warning is the right outcome —
        # the prebuilt binary may well be correct already.
        if [[ -d "node_modules/better-sqlite3" ]]; then
            npm rebuild better-sqlite3 >/dev/null 2>&1 \
                || warning "constraint-monitor: failed to rebuild better-sqlite3 for the active Node version"
        fi

        success "MCP Constraint Monitor with Professional Dashboard installed"
        info "Global monitoring supports multi-project constraint tracking"
        info "Hooks will be configured in the main installation process"
    else
        warning "Constraint monitor package.json not found"
        INSTALLATION_WARNINGS+=("constraint-monitor: Missing package.json")
    fi

    cd "$CODING_REPO"
}

# Install System Health Dashboard
# The align review page (`align ui`): the viewer's Changes view as its own bundle,
# integrations/unified-viewer/dist-align. align is core (no feature): the page is
# for reviewing source-alignment findings without a KB, or against one from the
# host. Needs the viewer's dependencies (build-time only); a failure is a warning,
# since align works without it (`align ui` then says how to build it).
install_align_review_page() {
    local viewer="$CODING_REPO/integrations/unified-viewer"
    [[ -f "$viewer/package.json" ]] || return 0
    echo -e "\n${CYAN}🔎 Building the align review page...${NC}"
    if (cd "$viewer" && { npm ci --no-audit --no-fund || npm install --no-audit --no-fund; } && npm run build:align) >>"$INSTALL_LOG" 2>&1 \
        && [[ -f "$viewer/dist-align/index.html" ]]; then
        success "align review page built (align ui)"
    else
        warning "align review page not built — align works without it; build it with: npm --prefix \"$viewer\" ci && npm --prefix \"$viewer\" run build:align"
        INSTALLATION_WARNINGS+=("align review page: build failed (see $INSTALL_LOG)")
    fi
    return 0
}

install_system_health_dashboard() {
    skip_unless_feature health "the health dashboard" || return 0
    echo -e "\n${CYAN}🏥 Installing System Health Dashboard...${NC}"

    if [[ ! -d "$CODING_REPO/integrations/system-health-dashboard" ]]; then
        warning "System Health Dashboard directory not found"
        return 1
    fi

    cd "$CODING_REPO/integrations/system-health-dashboard"

    if [[ ! -f "package.json" ]]; then
        warning "System Health Dashboard package.json not found"
        cd "$CODING_REPO"
        return 1
    fi

    info "Installing System Health Dashboard dependencies..."
    if ! npm install; then
        warning "Failed to install System Health Dashboard dependencies"
        INSTALLATION_FAILURES+=("health dashboard: npm install failed — the dashboard will not load")
        cd "$CODING_REPO"
        return 1
    fi
    success "System Health Dashboard dependencies installed"

    # Build the SPA: both servers (the container's static-server.js and the
    # host one) serve dist/, and a release tarball ships sources only. Without
    # this a first install served an empty dashboard. A dist/ that Docker
    # created as root on an earlier failed start (it is a bind source) cannot
    # be written; lib/docker/mounts.mjs hands such a directory back, and here
    # we only say how to fix it if that did not happen.
    local dist="$CODING_REPO/integrations/system-health-dashboard/dist"
    if [[ -d "$dist" && ! -w "$dist" ]]; then
        warning "$dist is not writable (created by Docker as root?)"
        info "  Fix with: sudo chown -R \"$(id -u):$(id -g)\" \"$dist\" — then re-run install.sh"
        INSTALLATION_FAILURES+=("health dashboard: $dist not writable — not built")
    else
        info "Building System Health Dashboard..."
        if npm run build; then
            success "System Health Dashboard built"
        else
            warning "System Health Dashboard build failed"
            INSTALLATION_FAILURES+=("health dashboard: build failed — re-run: npm --prefix \"$CODING_REPO/integrations/system-health-dashboard\" run build")
        fi
    fi
    info "Dashboard will run on port 3032 (frontend) and 3033 (API)"
    info "Access at: http://localhost:3032"

    cd "$CODING_REPO"
}

# Host-side prerequisites for the CodeGraph backend.
#
# CodeGraph itself is installed in the coding-services image, NOT on the host — the
# binary, its Node runtime and its SQLite index all live in the container. What has to
# exist on the host is only what Docker and the agents cannot create themselves:
#
#   1. .codegraph/  — the bind MOUNTPOINT. CODEGRAPH_DIR takes a plain directory name
#      and rejects absolute paths, so the index cannot be redirected to .data by env
#      alone; compose binds .data/codegraph over this path instead. Docker cannot
#      mkdir a mountpoint under a read-only parent, so the directory must pre-exist or
#      the container fails to start. NOTE the mountpoint the container actually
#      needs is /workspace/coding/.codegraph, i.e. ~/Agentic/coding/.codegraph —
#      which is this directory only for a checkout AT ~/Agentic/coding. For a
#      release tree or any other location, lib/docker/mounts.mjs creates it
#      (configure_docker_mode, and the launcher before every `up`).
#   2. .data/codegraph/ — the writable target of that bind.
#
# Non-fatal throughout, like install_graphify: a fresh clone without Docker should
# still complete an install.
_install_codegraph_support() {
    info "Preparing CodeGraph backend (container-side; host gets a mountpoint + shim)..."

    if ! mkdir -p "$CODING_REPO/.codegraph" "$CODING_REPO/.data/codegraph" 2>/dev/null; then
        warning "Could not create CodeGraph directories"
        INSTALLATION_WARNINGS+=("codegraph: could not create .codegraph / .data/codegraph")
        return 0
    fi
    touch "$CODING_REPO/.codegraph/.gitkeep" 2>/dev/null || true

    if [[ -f "$CODING_REPO/bin/codegraph" ]]; then
        chmod +x "$CODING_REPO/bin/codegraph" 2>/dev/null || true
        success "CodeGraph host shim ready (bin/codegraph → docker exec)"
    else
        warning "bin/codegraph shim missing"
        INSTALLATION_WARNINGS+=("codegraph: bin/codegraph shim missing")
    fi

    # A host-global install shadows the container one and can serve a different
    # version against a host-side index. Warn rather than uninstall — it may not be ours.
    # Identify by content, not path: any shim that delegates to `docker exec` is fine
    # wherever it lives, while a real binary on PATH is the problem regardless of name.
    local on_path
    on_path="$(command -v codegraph 2>/dev/null || true)"
    if [[ -n "$on_path" ]] && ! grep -q "docker exec" "$on_path" 2>/dev/null; then
        warning "A host-global 'codegraph' is on PATH at ${on_path}"
        warning "  It shadows the container backend and may be a different version."
        warning "  Remove with: npm -g uninstall @colbymchenry/codegraph"
        INSTALLATION_WARNINGS+=("codegraph: host-global install shadows the container backend")
    fi

    local active
    active="$(node "$CODING_REPO/scripts/code-graph-config.mjs" active 2>/dev/null || echo unknown)"
    info "  Active code-graph backend: ${active} (switch in config/code-graph.json)"
    info "  Build the index: docker exec coding-services codegraph-index.sh full"
}

# Install graphify (code knowledge graph; replaces the former code-graph-rag + Memgraph stack).
# Graphify builds a static graph.json and serves it over MCP from the coding-graphify
# container — no host Python/uv venv and no Memgraph database are required.
# gsd-browser — the browser-automation CLI this repo mandates for any UI check
# (CLAUDE.md: "Any time you need to drive, inspect, or screenshot a web page …
# use the gsd-browser CLI"). bin/gsd-browser is only a self-healing SHIM: it
# execs ${HOME}/.gsd-browser/bin/gsd-browser and exits 127 when that is absent.
#
# Nothing installed it. That gap was opened by the commit that removed
# `npx playwright install chromium` from here, whose own rationale was that
# "gsd-browser — the mandated tool — ships its own Chrome for Testing". True,
# but only on a machine where gsd-browser exists; a fresh checkout had neither.
#
# Failure is NEVER fatal. Every other install step still produces a working
# repo, and a missing browser tool costs UI verification, not the install.
# Keep gsd-browser's Chrome out of the user's own Chrome bundle (macOS only).
#
# gsd-browser's installer REUSES a system Chrome when it finds one, which on a
# Mac means both the automation browser and the user's browser run as bundle id
# com.google.Chrome. Apple Events are addressed by bundle id, so the two are
# indistinguishable to AppleScript and the automation instance answers FIRST:
# every `tell application "Google Chrome"` on the machine is silently retargeted
# into the headless automation profile.
#
# That is not theoretical. It broke bin/statusline-click, which found a dashboard
# tab, navigated it and reported success against a browser nobody could see —
# for hours, with no error anywhere, and it defeated its own verification because
# asking AppleScript what happened asks the wrong browser too. gsd-browser's
# daemon also leaks, so a single screenshot run shadows every AppleScript on the
# box until the next reboot.
#
# ONLY macOS. Linux and Windows have no Apple Event routing, so two Chrome
# instances there cannot intercept one another and reusing a system Chrome is
# exactly right — pinning a second browser would just cost disk.
pin_gsd_browser_bundle_split() {
    [[ "$PLATFORM" == "macos" ]] || return 0

    local cfg="${HOME}/.gsd-browser/config.toml"
    # Idempotent, and never overrides a deliberate choice: any existing `path`
    # under [browser] is the user's, whatever it points at.
    if [[ -f "$cfg" ]] && grep -qE '^[[:space:]]*path[[:space:]]*=' "$cfg"; then
        return 0
    fi

    # Playwright's "Google Chrome for Testing" is bundle id
    # com.google.chrome.for.testing, and the repo already depends on Playwright,
    # so on most machines this is already on disk and costs nothing.
    local app=""
    local candidate
    for candidate in "${HOME}"/Library/Caches/ms-playwright/chromium-*/chrome-mac*/"Google Chrome for Testing.app"; do
        [[ -d "$candidate" ]] && app="$candidate"   # last match wins = newest revision
    done

    if [[ -z "$app" ]]; then
        warning "gsd-browser will share the com.google.Chrome bundle with your own Chrome"
        info "  On macOS that lets automation intercept AppleScript aimed at your browser."
        info "  Fix after installing Playwright's browsers (npx playwright install chromium):"
        info "    ln -sfn ~/Library/Caches/ms-playwright/chromium-*/chrome-mac*/\"Google Chrome for Testing.app\" ~/.gsd-browser/chromium.app"
        info "    then add to ~/.gsd-browser/config.toml, under [browser]:"
        info "      path = \"\$HOME/.gsd-browser/chromium.app/Contents/MacOS/Google Chrome for Testing\""
        INSTALLATION_WARNINGS+=("gsd-browser: shares the Chrome bundle id with your browser; AppleScript automation may hit the wrong one")
        return 0
    fi

    # Symlink the .app, NOT the binary inside it: Chrome resolves ../Frameworks
    # from argv[0]'s directory, so a symlink straight to the executable dies with
    # a dlopen error for its own framework. The indirection also means a
    # Playwright upgrade (which prunes old revisions) is a one-line re-point.
    mkdir -p "${HOME}/.gsd-browser"
    ln -sfn "$app" "${HOME}/.gsd-browser/chromium.app"

    # The key is `path` under [browser] — it mirrors GSD_BROWSER_BROWSER_PATH.
    # `browser_path` parses fine and is then IGNORED, which looks identical to
    # working until you check which binary actually launched.
    [[ -f "$cfg" ]] || printf '# gsd-browser configuration.\n' > "$cfg"
    grep -q '^\[browser\]' "$cfg" || printf '\n[browser]\n' >> "$cfg"
    printf 'path = "%s/.gsd-browser/chromium.app/Contents/MacOS/Google Chrome for Testing"\n' "$HOME" >> "$cfg"
    success "gsd-browser pinned to Chrome for Testing (separate bundle id from your Chrome)"
}

# gsd-browser comes from open-gsd/gsd-browser: the original gsd-build project stopped at
# 0.1.25 and its installer host (install.gsd.build) now answers 502. Both the installer and
# the binary are pinned to one tag, so a new machine gets the version this repo was checked
# against (0.2.1 relaunches a browser that died in a lid-close sleep itself, and its
# `daemon stop` really stops) rather than whatever `main` holds that day. The installer
# keeps the layout the shim expects: ~/.gsd-browser/bin/gsd-browser.
#
# The prebuilt 0.2.1 hangs for 30 s on any same-document navigation
# (page.html#1 -> page.html#2) and every later command queues behind it: its
# chromiumoxide 0.9.1 never dispatches Page.frameStoppedLoading. So once a
# binary is in place, ensure_gsd_browser_patched replaces the stock pin with a
# local build carrying integrations/gsd-browser/chromiumoxide-frame-stopped-loading.patch
# (scripts/build-gsd-browser.sh). That build reports <pin>+frame-stopped-loading,
# which is the marker checked here. Drop this step once an upstream release
# ships the fix.
GSD_BROWSER_VERSION_PIN="0.2.1"
GSD_BROWSER_PATCH_MARK="frame-stopped-loading"
GSD_BROWSER_INSTALLER_URL="https://raw.githubusercontent.com/open-gsd/gsd-browser/v${GSD_BROWSER_VERSION_PIN}/install.sh"

# Path of a usable cargo, or nothing. Homebrew's rustup is keg-only (not on
# PATH) and rustup-init uses ~/.cargo/bin; scripts/build-gsd-browser.sh looks
# in the same places.
gsd_browser_find_cargo() {
    local d
    if command -v cargo >/dev/null 2>&1; then command -v cargo; return 0; fi
    for d in /opt/homebrew/opt/rustup/bin /usr/local/opt/rustup/bin "${HOME}/.cargo/bin"; do
        if [[ -x "${d}/cargo" ]]; then echo "${d}/cargo"; return 0; fi
    done
    return 0
}

# Replace a stock gsd-browser at the pinned version with the locally patched
# build. Needs cargo; a machine without Rust keeps the stock binary and is told
# what that costs. Never fatal.
ensure_gsd_browser_patched() {
    local gsd_bin="$1"
    local version
    version="$("$gsd_bin" --version 2>/dev/null | head -1)"

    if [[ "$version" == *"+${GSD_BROWSER_PATCH_MARK}"* ]]; then
        success "gsd-browser carries the fragment-navigation fix (${version})"
        return 0
    fi
    # Only the pinned stock release is known to need (and take) the patch. Any
    # other version came from `gsd-browser update`, the user's call; leave it.
    if [[ "$version" != "gsd-browser ${GSD_BROWSER_VERSION_PIN}" ]]; then
        info "gsd-browser is ${version:-of unknown version}, not the pinned ${GSD_BROWSER_VERSION_PIN}; not patching it"
        return 0
    fi

    if [[ -z "$(gsd_browser_find_cargo)" ]]; then
        warning "gsd-browser ${GSD_BROWSER_VERSION_PIN} is the stock build: navigating to a #fragment of the open page hangs for 30 s"
        info "  Fix: $(rustup_install_hint), then scripts/build-gsd-browser.sh"
        INSTALLATION_WARNINGS+=("gsd-browser: stock ${GSD_BROWSER_VERSION_PIN}; #fragment navigation hangs until scripts/build-gsd-browser.sh is run (needs Rust)")
        return 0
    fi

    if ! confirm_system_change \
        "build gsd-browser ${GSD_BROWSER_VERSION_PIN} from source with the chromiumoxide fix, replacing ${gsd_bin}" \
        "Clones open-gsd/gsd-browser v${GSD_BROWSER_VERSION_PIN} and downloads its crates into ~/.gsd-browser/src (build output ~2 GB, ~4 min). Stops the running gsd-browser daemon."; then
        warning "Kept the stock gsd-browser; #fragment navigation will hang for 30 s"
        info "  Build later: scripts/build-gsd-browser.sh"
        INSTALLATION_WARNINGS+=("gsd-browser: stock ${GSD_BROWSER_VERSION_PIN} kept (declined); #fragment navigation hangs")
        return 0
    fi

    info "Building the patched gsd-browser (a few minutes)..."
    if "${CODING_REPO}/scripts/build-gsd-browser.sh" "${GSD_BROWSER_VERSION_PIN}" >/dev/null 2>&1 \
        && [[ "$("$gsd_bin" --version 2>/dev/null)" == *"+${GSD_BROWSER_PATCH_MARK}"* ]]; then
        success "gsd-browser rebuilt with the fragment-navigation fix ($("$gsd_bin" --version 2>/dev/null | head -1))"
    else
        warning "Patched gsd-browser build failed; the stock binary is still installed"
        info "  Run scripts/build-gsd-browser.sh to see the error"
        INSTALLATION_WARNINGS+=("gsd-browser: patched build failed; stock ${GSD_BROWSER_VERSION_PIN} still installed")
    fi
}

install_gsd_browser() {
    echo -e "\n${CYAN}🌐 Installing gsd-browser (browser automation)...${NC}"

    # Same resolution the shim uses (bin/gsd-browser:33), so someone who has
    # pointed GSD_BROWSER_BIN at a vetted binary is not told it is missing and
    # offered a download they do not need.
    local gsd_bin="${GSD_BROWSER_BIN:-${HOME}/.gsd-browser/bin/gsd-browser}"

    # Idempotent: a working binary is left as it is. Deliberately not an
    # upgrade check — `gsd-browser update` is the supported upgrade path and is
    # the user's call, not the installer's. The one exception is the stock pin,
    # which ensure_gsd_browser_patched swaps for the patched build.
    if [[ -x "$gsd_bin" ]] && "$gsd_bin" --version >/dev/null 2>&1; then
        success "gsd-browser already installed ($("$gsd_bin" --version 2>/dev/null | head -1))"
        pin_gsd_browser_bundle_split
        ensure_gsd_browser_patched "$gsd_bin"
        return 0
    fi

    # Executing a remote script is a real system change, so it goes through the
    # same consent gate as every other one: --yes approves, --ci and
    # --non-interactive decline and the install continues without it.
    if ! confirm_system_change \
        "download and run the gsd-browser ${GSD_BROWSER_VERSION_PIN} installer (${GSD_BROWSER_INSTALLER_URL}), writing ~/.gsd-browser/" \
        "Fetches a remote shell script and executes it. It reuses a system Chrome/Chromium when one is present, and otherwise downloads Chrome for Testing (~150MB)."; then
        warning "Skipped gsd-browser install"
        info "  Install later: curl -fsSL ${GSD_BROWSER_INSTALLER_URL} | GSD_BROWSER_VERSION=${GSD_BROWSER_VERSION_PIN} bash"
        info "  Until then bin/gsd-browser exits 127 and UI verification is unavailable."
        INSTALLATION_WARNINGS+=("gsd-browser: not installed (declined); bin/gsd-browser will exit 127")
        return 0
    fi

    # curl honours the proxy configure_proxy_for_install() already resolved, so
    # a corporate box needs nothing extra here.
    info "Fetching the gsd-browser installer..."
    # GSD_BROWSER_SKIP_SKILL: its installer otherwise asks on /dev/tty which agents to
    # install a skill pack for — a prompt nobody sees behind >/dev/null, and one an
    # unattended --yes run cannot answer. This repo reaches gsd-browser through the
    # shim and CLAUDE.md, not that pack.
    if curl -fsSL "${GSD_BROWSER_INSTALLER_URL}" 2>/dev/null \
        | GSD_BROWSER_VERSION="${GSD_BROWSER_VERSION_PIN}" GSD_BROWSER_SKIP_SKILL=1 bash >/dev/null 2>&1; then
        if [[ -x "$gsd_bin" ]] && "$gsd_bin" --version >/dev/null 2>&1; then
            success "gsd-browser installed ($("$gsd_bin" --version 2>/dev/null | head -1))"
            pin_gsd_browser_bundle_split
            ensure_gsd_browser_patched "$gsd_bin"
        else
            # Installer exited 0 but produced nothing usable — report it rather
            # than let the first UI check fail with a bare 127 much later.
            warning "gsd-browser installer reported success but $gsd_bin is not runnable"
            INSTALLATION_WARNINGS+=("gsd-browser: installer succeeded but the binary is missing or not executable")
        fi
    else
        warning "gsd-browser install failed (network, proxy, or unsupported platform)"
        info "  Retry later: curl -fsSL ${GSD_BROWSER_INSTALLER_URL} | GSD_BROWSER_VERSION=${GSD_BROWSER_VERSION_PIN} bash"
        INSTALLATION_WARNINGS+=("gsd-browser: install failed; bin/gsd-browser will exit 127 until it is installed")
    fi
}

# The docs toolchain, so `mkdocs build --strict` runs on the host too — the
# same two packages deploy-docs.yml and docker/agent-box/Dockerfile install.
# pipx, not pip: one isolated venv, nothing in a system or Homebrew Python, and
# mkdocs-material picks the mkdocs version it supports (--include-deps exposes
# its `mkdocs`). Non-fatal: docs builds are for contributors, not for running.
install_docs_toolchain() {
    echo -e "\n${CYAN}📚 Installing the docs toolchain (mkdocs)...${NC}"

    # Idempotent: an mkdocs that already has the material theme and the minify
    # plugin is left alone, wherever it came from.
    if command -v mkdocs >/dev/null 2>&1 && _mkdocs_has_plugins "$(command -v mkdocs)"; then
        success "mkdocs already installed ($(mkdocs --version 2>/dev/null | awk '{print $3}'))"
        return 0
    fi

    if ! command -v pipx >/dev/null 2>&1; then
        warning "pipx not found — skipped the docs toolchain"
        info "  Install pipx (macOS: brew install pipx; Debian/Ubuntu: apt install pipx), then:"
        info "  pipx install --include-deps mkdocs-material && pipx inject mkdocs-material mkdocs-minify-plugin"
        INSTALLATION_WARNINGS+=("mkdocs: not installed (no pipx); mkdocs build --strict unavailable on this host")
        return 0
    fi

    if ! confirm_system_change \
        "pipx install mkdocs-material + mkdocs-minify-plugin (into ~/.local/pipx/venvs/mkdocs-material, command in ~/.local/bin)" \
        "Downloads the docs toolchain from PyPI into its own pipx venv. Needed only to build the docs locally (mkdocs build --strict)."; then
        warning "Skipped the docs toolchain"
        info "  Install later: pipx install --include-deps mkdocs-material && pipx inject mkdocs-material mkdocs-minify-plugin"
        INSTALLATION_WARNINGS+=("mkdocs: not installed (declined); mkdocs build --strict unavailable on this host")
        return 0
    fi

    if pipx install --include-deps mkdocs-material >/dev/null 2>&1 \
        && pipx inject mkdocs-material mkdocs-minify-plugin >/dev/null 2>&1; then
        local mk="${PIPX_BIN_DIR:-$HOME/.local/bin}/mkdocs"
        if [[ -x "$mk" ]] && _mkdocs_has_plugins "$mk"; then
            success "mkdocs installed ($("$mk" --version 2>/dev/null | awk '{print $3}'))"
            command -v mkdocs >/dev/null 2>&1 \
                || info "  $(dirname "$mk") is not on PATH yet — run: pipx ensurepath"
        else
            warning "pipx reported success but $mk is missing or lacks its plugins"
            INSTALLATION_WARNINGS+=("mkdocs: pipx install succeeded but $mk is not usable")
        fi
    else
        warning "mkdocs install failed (network, proxy or Python)"
        info "  Retry later: pipx install --include-deps mkdocs-material && pipx inject mkdocs-material mkdocs-minify-plugin"
        INSTALLATION_WARNINGS+=("mkdocs: install failed; mkdocs build --strict unavailable on this host")
    fi
}

# Does the mkdocs at $1 have the theme and plugin mkdocs.yml needs? Asks its
# own interpreter, so a bare mkdocs without material does not count.
_mkdocs_has_plugins() {
    local py
    py="$(head -1 "$1" 2>/dev/null | sed -n 's/^#!//p')"
    [[ -n "$py" ]] || return 1
    $py -c 'import material, mkdocs_minify_plugin' >/dev/null 2>&1
}

# actionlint, so the pre-commit hook can lint staged GitHub workflows the way
# .github/workflows/actionlint.yml does in CI. Without it the hook skips that
# check with a note, so this is for contributors and non-fatal. Homebrew when
# present (it brings shellcheck, which actionlint uses for run: steps);
# otherwise the pinned release binary CI uses, checked against its sha256.
ACTIONLINT_VERSION_PIN="1.7.12"
install_actionlint() {
    echo -e "\n${CYAN}🔎 Installing actionlint (GitHub workflow linter)...${NC}"

    if command -v actionlint >/dev/null 2>&1; then
        success "actionlint already installed ($(actionlint -version 2>/dev/null | head -1))"
        return 0
    fi

    local os arch sha=""
    case "$PLATFORM" in
        macos) os=darwin ;;
        linux|wsl) os=linux ;;
        *)
            info "actionlint: no automatic install on $PLATFORM; see https://github.com/rhysd/actionlint/releases"
            return 0
            ;;
    esac
    case "$(uname -m)" in
        x86_64|amd64) arch=amd64 ;;
        arm64|aarch64) arch=arm64 ;;
        *) arch="" ;;
    esac
    # From actionlint_<version>_checksums.txt. Change with ACTIONLINT_VERSION_PIN,
    # and keep .github/workflows/actionlint.yml on the same version.
    case "${os}_${arch}" in
        darwin_amd64) sha=5b44c3bc2255115c9b69e30efc0fecdf498fdb63c5d58e17084fd5f16324c644 ;;
        darwin_arm64) sha=aba9ced2dee8d27fecca3dc7feb1a7f9a52caefa1eb46f3271ea66b6e0e6953f ;;
        linux_amd64)  sha=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8 ;;
        linux_arm64)  sha=325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6 ;;
    esac

    local use_brew=false
    command -v brew >/dev/null 2>&1 && use_brew=true
    if [[ "$use_brew" == false && -z "$sha" ]]; then
        info "actionlint: no pinned binary for $(uname -m); see https://github.com/rhysd/actionlint/releases"
        return 0
    fi

    local what="download the actionlint ${ACTIONLINT_VERSION_PIN} release binary (sha256-checked) into ~/.local/bin"
    [[ "$use_brew" == true ]] && what="brew install actionlint (also installs shellcheck)"
    if ! confirm_system_change "$what" \
        "Lets the pre-commit hook lint staged GitHub workflows, as CI does. Only needed if you change .github/workflows."; then
        info "Skipped actionlint; the pre-commit hook skips workflow linting until it is installed (CI still lints)"
        return 0
    fi

    if [[ "$use_brew" == true ]]; then
        if brew install actionlint >/dev/null 2>&1 && command -v actionlint >/dev/null 2>&1; then
            success "actionlint installed ($(actionlint -version 2>/dev/null | head -1))"
        else
            warning "brew install actionlint failed"
            INSTALLATION_WARNINGS+=("actionlint: brew install failed; the pre-commit hook skips workflow linting")
        fi
        return 0
    fi

    local tgz="actionlint_${ACTIONLINT_VERSION_PIN}_${os}_${arch}.tar.gz"
    local tmp bindir="$HOME/.local/bin"
    tmp="$(mktemp -d)"
    if curl -fsSL --retry 3 -o "$tmp/$tgz" \
            "https://github.com/rhysd/actionlint/releases/download/v${ACTIONLINT_VERSION_PIN}/$tgz" \
        && [[ "$(_sha256_of "$tmp/$tgz")" == "$sha" ]] \
        && tar -xzf "$tmp/$tgz" -C "$tmp" actionlint \
        && mkdir -p "$bindir" && install -m 0755 "$tmp/actionlint" "$bindir/actionlint"; then
        success "actionlint ${ACTIONLINT_VERSION_PIN} installed in $bindir"
        case ":$PATH:" in
            *":$bindir:"*) ;;
            *) info "  $bindir is not on PATH yet; add it so git hooks find actionlint" ;;
        esac
        command -v shellcheck >/dev/null 2>&1 \
            || info "  shellcheck is not installed, so actionlint will not check run: scripts (install it with your package manager)"
    else
        warning "actionlint download failed, or its checksum did not match"
        INSTALLATION_WARNINGS+=("actionlint: not installed; the pre-commit hook skips workflow linting")
    fi
    rm -rf "$tmp"
}

_sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | awk '{print $1}'
    else
        shasum -a 256 "$1" | awk '{print $1}'
    fi
}

install_graphify() {
    skip_unless_feature codegraph "graphify" || return 0
    echo -e "\n${CYAN}🔗 Installing graphify code knowledge graph...${NC}"

    cd "$CODING_REPO"

    # Ensure the graphify submodule is initialized (best-effort)
    if submodule_vendored "$CODING_REPO/integrations/graphify"; then
        info "graphify is vendored in this release — nothing to fetch"
    elif info "Initializing graphify submodule..." && git submodule update --init integrations/graphify 2>/dev/null; then
        success "graphify submodule initialized"
    else
        warning "Could not initialize graphify submodule (integrations/graphify)"
        INSTALLATION_WARNINGS+=("graphify: submodule init failed")
    fi

    # Agent MCP registration is deliberately NOT done here. setup_mcp_config() runs
    # after this function and is the single registration path for every agent; a
    # second path here was silently overwritten by it, which is how OpenCode and
    # Copilot drifted onto a retired backend.

    success "graphify installed"
    _install_codegraph_support
    info "  - MCP server: http://localhost:3851/mcp (served by coding-graphify container)"

    cd "$CODING_REPO"
}

# Create universal command wrappers
create_command_wrappers() {
    echo -e "\n${CYAN}🔧 Creating command wrappers...${NC}"
    
    local bin_dir="$CODING_REPO/bin"
    mkdir -p "$bin_dir"
    
    # ukb command removed - use MCP server workflow instead

    # vkb wrapper removed: knowledge-management/vkb went with the VKB server
    # (2fb090da6). Writing a launcher for a missing target only moves the
    # failure to first use.
    
    
    # Note: Original scripts now use dynamic repo detection, no need to update paths
    
    success "Command wrappers created"
}

# Configure shell environment
configure_shell_environment() {
    echo -e "\n${CYAN}🐚 Configuring shell environment...${NC}"
    
    local claude_path_export="export PATH=\"$CODING_REPO/bin:\$PATH\""
    local claude_repo_export="export CODING_REPO=\"$CODING_REPO\""
    # Node >= 24's fetch() ignores HTTP(S)_PROXY without this — agents, hooks and
    # MCP servers then report `fetch failed` behind proxydetox while curl works.
    # No-op without proxy vars, so it is safe on every network.
    local node_proxy_export="export NODE_USE_ENV_PROXY=1"
    
    # ── REMOVED: the four-file "clean up old aliases" scrub ─────────────────
    #
    # This used to run SEVEN sequential `sed -i.bak` passes over ALL FOUR of
    # ~/.bashrc, ~/.bash_profile, ~/.zshrc and ~/.zprofile, on every single run,
    # with no confirmation and before the sandbox guard below (so even sandbox
    # mode mutated them). It was unsafe in three separate ways:
    #
    #   1. Not recoverable. Each pass overwrote the same `.bak`, so after pass 7
    #      the "backup" held the state after pass 6 — the user's original file
    #      was gone for good.
    #   2. Over-broad. `/CODING_REPO.*coding/d` deletes ANY line mentioning both,
    #      including a user's own unrelated exports, comments or aliases.
    #   3. Unnecessary. Everything this installer adds now lives inside one
    #      marker-delimited block in ONE file ($SHELL_RC), which is removed and
    #      re-appended below. That is inherently idempotent and needs no scrub.
    #
    # Legacy leftovers from the pre-2025 layout (vkb/claude-mcp aliases, a
    # CLAUDE_REPO export, ~/bin wrapper scripts hardcoding a path that no longer
    # exists on any machine) are NOT rewritten either — silently editing four of
    # the user's shell files to clean up after an old version is exactly the kind
    # of impact this installer must not have. uninstall.sh removes what we added;
    # anything older is the user's to keep or delete.

    # SANDBOX MODE: Only create local .activate file
    if [[ "$SANDBOX_MODE" == "true" ]]; then
        cat > "$CODING_REPO/.activate" << EOF
# Coding Tools - Sandbox Activation
# Source this file to activate this installation in your current shell:
#   source $CODING_REPO/.activate

export CODING_REPO="$CODING_REPO"
export PATH="$CODING_REPO/bin:\$PATH"
export NODE_USE_ENV_PROXY=1
EOF
        chmod +x "$CODING_REPO/.activate"

        warning "SANDBOX MODE: Global shell configs NOT modified"
        info "To activate this installation:"
        info "  source $CODING_REPO/.activate"
        return
    fi

    # NORMAL MODE: Modify shell config (ONLY ONE FILE based on detected shell)
    if grep -q "CODING_REPO.*$CODING_REPO" "$SHELL_RC" 2>/dev/null && grep -q "PATH.*$CODING_REPO/bin" "$SHELL_RC" 2>/dev/null \
       && grep -q "^export NODE_USE_ENV_PROXY=1" "$SHELL_RC" 2>/dev/null; then
        info "Shell already configured with correct paths in $SHELL_RC"
    else
        # Ask for confirmation before modifying shell config
        if ! confirm_system_change \
            "Modify shell configuration file: $SHELL_RC" \
            "This adds CODING_REPO, PATH and NODE_USE_ENV_PROXY exports. Changes can be reversed by uninstall.sh."; then
            warning "Skipped shell configuration modification"
            info "You can manually add these to your shell config:"
            info "  $claude_repo_export"
            info "  $claude_path_export"
            info "  $node_proxy_export"
            SKIPPED_SYSTEM_DEPS+=("shell-config")
        else
            # ONE-TIME pristine backup. The previous version wrote a new
            # ${SHELL_RC}.coding-backup.<timestamp> on EVERY run, so these
            # accumulated forever and were never pruned. Keep exactly one copy
            # of the file as it was before this installer first touched it.
            local backup_file="${SHELL_RC}.coding-orig"
            if [[ ! -f "$backup_file" ]]; then
                cp "$SHELL_RC" "$backup_file"
                info "Saved a one-time original: $backup_file"
            else
                info "Original already preserved at: $backup_file"
            fi

            # Remove OUR marker block if a previous run added one, then append a
            # fresh copy. Remove-then-append on a delimited block is what makes
            # this idempotent, with no .bak litter and no broad patterns that
            # could catch the user's own lines.
            local tmp_rc
            tmp_rc="$(mktemp)"
            awk '
                /^# === CODING TOOLS START/ { skip=1 }
                skip != 1 { print }
                /^# === CODING TOOLS END/   { skip=0 }
            ' "$SHELL_RC" > "$tmp_rc" && mv "$tmp_rc" "$SHELL_RC"

            # Add configuration to SINGLE shell config file with markers
            {
                echo ""
                echo "# === CODING TOOLS START (installed: $(date +%Y-%m-%d)) ==="
                echo "$claude_repo_export"
                echo "$claude_path_export"
                echo "$node_proxy_export"
                echo "# === CODING TOOLS END ==="
            } >> "$SHELL_RC"

            # Verify the modification didn't break the shell config
            if bash -n "$SHELL_RC" 2>/dev/null || zsh -n "$SHELL_RC" 2>/dev/null; then
                success "Configuration added to $SHELL_RC (one marker block)"
                info "Revert at any time with ./uninstall.sh, or delete the block between"
                info "  '# === CODING TOOLS START' and '# === CODING TOOLS END'"
            else
                warning "Shell config may have issues - restoring original"
                cp "$backup_file" "$SHELL_RC"
                INSTALLATION_WARNINGS+=("Shell config: Restored from original due to syntax issues")
            fi
        fi
    fi
    
    # Create a cleanup script for the current shell session
    mkdir -p "$CODING_REPO/scripts"
    cat > "$CODING_REPO/scripts/cleanup-aliases.sh" << 'EOF'
#!/bin/bash
# Cleanup aliases from current shell session
unalias vkb 2>/dev/null || true
unalias claude-mcp 2>/dev/null || true
unset -f vkb 2>/dev/null || true
unset -f claude-mcp 2>/dev/null || true
EOF
    chmod +x "$CODING_REPO/scripts/cleanup-aliases.sh"
    
    success "Shell environment configured and old aliases removed"
    info "If you still see old aliases, run: source $CODING_REPO/scripts/cleanup-aliases.sh"
}

# Setup MCP configuration
setup_mcp_config() {
    echo -e "\n${CYAN}⚙️  Setting up MCP configuration...${NC}"
    
    # Check if template file exists
    if [[ ! -f "$CODING_REPO/claude-code-mcp.json" ]]; then
        warning "claude-code-mcp.json template not found, skipping MCP configuration..."
        return
    fi
    
    # Check if .env file exists and source it
    if [[ -f "$CODING_REPO/.env" ]]; then
        info "Loading environment variables from .env file..."
        set -a
        source "$CODING_REPO/.env"
        set +a
    else
        warning ".env file not found. Using empty API keys - please configure them later."
    fi
    
    # Note: Original template is preserved as claude-code-mcp.json
    
    # Replace placeholders in the template
    local temp_file=$(mktemp)
    cp "$CODING_REPO/claude-code-mcp.json" "$temp_file"
    
    # Replace environment variables - use the actual CODING_REPO path
    sed -i.bak "s|{{CODING_TOOLS_PATH}}|$CODING_REPO|g" "$temp_file"
    sed -i.bak "s|{{PARENT_DIR}}|$(dirname "$CODING_REPO")|g" "$temp_file"
    sed -i.bak "s|{{LOCAL_CDP_URL}}|${LOCAL_CDP_URL:-ws://localhost:9222}|g" "$temp_file"
    sed -i.bak "s|{{ANTHROPIC_API_KEY}}|${ANTHROPIC_API_KEY:-}|g" "$temp_file"
    sed -i.bak "s|{{OPENAI_API_KEY}}|${OPENAI_API_KEY:-}|g" "$temp_file"
    sed -i.bak "s|{{XAI_API_KEY}}|${XAI_API_KEY:-}|g" "$temp_file"
    # Present in claude-code-mcp.json but previously unsubstituted, so every
    # generated agent config carried the literal placeholder text as its value.
    sed -i.bak "s|{{GROQ_API_KEY}}|${GROQ_API_KEY:-}|g" "$temp_file"
    sed -i.bak "s|{{GROK_API_KEY}}|${GROK_API_KEY:-${XAI_API_KEY:-}}|g" "$temp_file"
    sed -i.bak "s|{{OPENAI_BASE_URL}}|${OPENAI_BASE_URL:-}|g" "$temp_file"
    sed -i.bak "s|{{KNOWLEDGE_BASE_PATH}}|${KNOWLEDGE_BASE_PATH:-$CODING_REPO}|g" "$temp_file"
    sed -i.bak "s|{{CODING_DOCS_PATH}}|${CODING_DOCS_PATH:-$CODING_REPO/docs}|g" "$temp_file"
    
    # Replace the code-graph server entry with whatever config/code-graph.json says is
    # active. The template still carries a literal entry so the file stands alone and so
    # this step is a no-op when nothing has been switched; without the splice, changing
    # backends would update the Docker config but leave native mode on the old one.
    # Any non-active backend's serverName is dropped so two never register at once.
    #
    # With codegraph off, EVERY backend's entry is dropped: the processed file is
    # what the launcher and the user-level/opencode/copilot configs below are
    # built from, so leaving the entry would register an MCP server whose
    # container is never started.
    local codegraph_state=off
    feature_on codegraph && codegraph_state=on
    if command -v node >/dev/null 2>&1 && [[ -f "$CODING_REPO/config/code-graph.json" ]]; then
        if node -e '
            const fs = require("fs");
            const { execFileSync } = require("child_process");
            const [file, repo, codegraph] = process.argv.slice(1);
            const reg = JSON.parse(fs.readFileSync(repo + "/config/code-graph.json", "utf8"));
            const allNames = Object.values(reg.backends).map((b) => b.mcp.serverName);
            const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
            if (codegraph !== "on") {
                for (const n of allNames) delete cfg.mcpServers[n];
                fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
                process.stderr.write("code-graph: feature off, no MCP server registered\n");
                process.exit(0);
            }
            const run = (args) => execFileSync("node", [repo + "/scripts/code-graph-config.mjs", ...args], { encoding: "utf8" }).trim();
            const entry = JSON.parse(run(["mcp-entry", "--agent", "claude", "--flavor", "claude", "--named"]));
            const active = Object.keys(entry)[0];
            for (const n of allNames) if (n !== active) delete cfg.mcpServers[n];
            Object.assign(cfg.mcpServers, entry);
            fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
            process.stderr.write("code-graph backend: " + active + "\n");
        ' "$temp_file" "$CODING_REPO" "$codegraph_state" 2>&1; then
            :
        else
            warning "Could not resolve code-graph backend from registry; using the template's literal entry"
        fi
    fi

    # Save the processed version locally
    cp "$temp_file" "$CODING_REPO/claude-code-mcp-processed.json"
    
    # Fix common JSON syntax errors (trailing commas)
    if command -v python3 >/dev/null 2>&1; then
        python3 -c "
import json
import sys
try:
    with open('$CODING_REPO/claude-code-mcp-processed.json', 'r') as f:
        data = json.load(f)
    with open('$CODING_REPO/claude-code-mcp-processed.json', 'w') as f:
        json.dump(data, f, indent=2)
    print('JSON syntax validated and fixed')
except Exception as e:
    print(f'JSON validation failed: {e}', file=sys.stderr)
" || warning "JSON validation failed, but continuing..."
    fi
    
    info "Processed configuration saved to: claude-code-mcp-processed.json"
    
    # Setup USER-LEVEL cross-project configuration
    setup_user_level_mcp_config "$temp_file"
    
    # Setup project-level configuration (legacy support)
    setup_project_level_mcp_config "$temp_file"
    
    # Setup non-Claude agent MCP configurations
    setup_opencode_mcp_config "$temp_file"
    setup_copilot_mcp_config "$temp_file"
    
    # Clean up
    rm -f "$temp_file"
    
    success "MCP configuration setup completed (Claude, OpenCode, Copilot)"
}

# Setup user-level MCP configuration for cross-project use
setup_user_level_mcp_config() {
    local temp_file="$1"

    # ~/.claude.json is read by EVERY claude invocation in every project. In
    # wrapper mode bin/coding passes --mcp-config per launch instead (the seam
    # already exists in scripts/claude-mcp-launcher.sh), so bare `claude` sees
    # exactly the MCP servers it saw before this project was installed.
    require_global_scope "user-level MCP configuration (~/.claude.json)" || return 0

    # SANDBOX MODE: Skip global config modifications
    if [[ "$SANDBOX_MODE" == "true" ]]; then
        warning "SANDBOX MODE: Skipping user-level MCP configuration (~/.claude.json)"
        info "To use MCP servers, manually source: $CODING_REPO/claude-code-mcp-processed.json"
        return 0
    fi

    echo -e "\n${CYAN}📋 Setting up user-level MCP configuration (cross-project)...${NC}"

    # Read existing user configuration if it exists
    local user_config="$HOME/.claude.json"
    local user_config_backup=""
    
    if [[ -f "$user_config" ]]; then
        # ONE-TIME original, not a new copy per run. ~/.claude.json is often
        # large, and the old `.backup.<timestamp>` pattern grew without bound.
        user_config_backup="$user_config.coding-orig"
        if [[ ! -f "$user_config_backup" ]]; then
            cp "$user_config" "$user_config_backup"
            info "Saved a one-time original: $user_config_backup"
        fi

        # Merge with existing configuration
        local merged_config=$(mktemp)

        # NOTE: jq's `*` is a RECURSIVE merge, so the previous
        # `jq -s '.[0] * .[1]'` already preserved the user's own mcpServers
        # entries — it was not the data-loss bug it looks like at a glance, and an
        # earlier note in this project claiming otherwise was wrong. Verified:
        # a user server survives that expression untouched.
        #
        # The mcpServers line below is therefore explicit rather than corrective.
        # It pins the intent — union the two maps, ours winning only on a genuine
        # name collision — so a future reader does not "fix" it into a shallow
        # assignment, which WOULD lose the user's servers.
        if command -v jq >/dev/null 2>&1; then
            jq -s '
                .[0] as $user | .[1] as $ours
                | ($user * $ours)
                | .mcpServers = (($user.mcpServers // {}) + ($ours.mcpServers // {}))
            ' "$user_config" "$temp_file" > "$merged_config"
            cp "$merged_config" "$user_config"
            rm -f "$merged_config"
            success "Merged MCP configuration (your own servers preserved)"
        else
            # Fallback: overwrite mcpServers section only
            warning "jq not found, using simple merge (may overwrite existing MCP servers)"
            cp "$temp_file" "$user_config"
        fi
    else
        # No existing config, just copy
        cp "$temp_file" "$user_config"
        success "Created new user-level configuration"
    fi
    
    info "User-level MCP configuration: $user_config"
    echo -e "${GREEN}✅ This configuration will work in ALL your projects${NC}"
}

# Setup project-level MCP configuration (legacy support)
setup_project_level_mcp_config() {
    local temp_file="$1"
    
    echo -e "\n${CYAN}📁 Setting up project-level MCP configuration...${NC}"
    
    # Copy to user's Claude configuration directory (legacy app-specific config)
    local claude_config_dir=""
    case "$PLATFORM" in
        macos)
            claude_config_dir="$HOME/Library/Application Support/Claude"
            ;;
        linux|wsl)
            claude_config_dir="$HOME/.config/Claude"
            ;;
        windows)
            claude_config_dir="$APPDATA/Claude"
            if [[ -z "$claude_config_dir" ]]; then
                claude_config_dir="$HOME/AppData/Roaming/Claude"
            fi
            ;;
    esac
    
    if [[ -n "$claude_config_dir" ]] && [[ -d "$claude_config_dir" ]]; then
        cp "$temp_file" "$claude_config_dir/claude-code-mcp.json"
        info "Also installed to Claude app directory: $claude_config_dir/claude-code-mcp.json"
    else
        info "Claude app directory not found (this is normal for CLI-only usage)"
    fi
}

# Setup OpenCode MCP configuration
# OpenCode format: { "mcp": { "name": { "type": "local", "command": ["cmd", ...args], "enabled": true, "environment": {...} } } }
# MCP server names this installer owns in the non-Claude agent configs.
#
# Both converters below MERGE rather than replace, so anything a user adds by hand
# survives. That merge needs a prune list: without one, a server we stop shipping
# (e.g. code-graph-rag, retired with the Memgraph stack) would linger forever in
# every agent config, pointing at a backend that no longer exists.
#
# Only names on this list are ever removed. Retired names stay listed so existing
# installs get cleaned up.
MANAGED_MCP_KEYS="semantic-analysis constraint-monitor graphify code-graph-rag"

setup_opencode_mcp_config() {
    local temp_file="$1"

    # Rewrites ~/.config/opencode/opencode.json. In wrapper mode the launcher
    # supplies MCP servers via OPENCODE_CONFIG_CONTENT instead.
    require_global_scope "OpenCode MCP configuration (~/.config/opencode/opencode.json)" || return 0

    echo -e "\n${CYAN}📋 Setting up OpenCode MCP configuration...${NC}"
    
    if [[ "$SANDBOX_MODE" == "true" ]]; then
        warning "SANDBOX MODE: Skipping OpenCode MCP configuration"
        return 0
    fi
    
    local opencode_config="$HOME/.config/opencode/opencode.json"
    
    if [[ ! -f "$opencode_config" ]]; then
        info "OpenCode config not found at $opencode_config, skipping..."
        return 0
    fi
    
    if ! command -v python3 >/dev/null 2>&1; then
        warning "python3 not found, skipping OpenCode MCP config..."
        return 0
    fi
    
    # ONE-TIME original instead of a new timestamped copy per run — those
    # accumulated indefinitely and were never pruned.
    if [[ ! -f "$opencode_config.coding-orig" ]]; then
        cp "$opencode_config" "$opencode_config.coding-orig"
        info "Saved a one-time original: $opencode_config.coding-orig"
    fi
    
    # Convert Claude MCP format to OpenCode MCP format and merge into existing config
    python3 -c "
import json, sys

# Read Claude MCP config (processed template)
with open('$temp_file', 'r') as f:
    claude_config = json.load(f)

# Read existing OpenCode config
with open('$opencode_config', 'r') as f:
    oc_config = json.load(f)

# Convert Claude mcpServers to OpenCode mcp format
mcp_servers = claude_config.get('mcpServers', {})
managed = set('$MANAGED_MCP_KEYS'.split())
oc_mcp = {}

for name, server in mcp_servers.items():
    env = server.get('env', {})

    # Transport-aware. An HTTP server has no command to run, so emitting the
    # local shape for it produces command:[''] — a silently broken entry.
    if server.get('type') in ('http', 'sse') or server.get('url'):
        oc_mcp[name] = {
            'type': 'remote',
            'url': server.get('url', ''),
            'enabled': True,
        }
    else:
        oc_mcp[name] = {
            'type': 'local',
            'command': [server.get('command', '')] + server.get('args', []),
            'enabled': True,
        }
    if env:
        oc_mcp[name]['environment'] = env

# Merge, do not replace: drop only the managed names we are no longer shipping,
# keep every hand-added server, then apply the current set.
existing = oc_config.get('mcp', {})
for name in list(existing):
    if name in managed and name not in oc_mcp:
        del existing[name]
existing.update(oc_mcp)
oc_config['mcp'] = existing

with open('$opencode_config', 'w') as f:
    json.dump(oc_config, f, indent=2)

print(f'Configured {len(oc_mcp)} MCP servers for OpenCode')
" || { warning "Failed to configure OpenCode MCP"; return 0; }
    
    success "OpenCode MCP configuration updated: $opencode_config"
}

# Setup Copilot MCP configuration (VS Code / GitHub Copilot)
# Copilot format: { "servers": { "name": { "type": "stdio", "command": "...", "args": [...], "env": {...} } } }
setup_copilot_mcp_config() {
    local temp_file="$1"
    
    echo -e "\n${CYAN}📋 Setting up Copilot MCP configuration...${NC}"
    
    if [[ "$SANDBOX_MODE" == "true" ]]; then
        warning "SANDBOX MODE: Skipping Copilot MCP configuration"
        return 0
    fi
    
    if ! command -v python3 >/dev/null 2>&1; then
        warning "python3 not found, skipping Copilot MCP config..."
        return 0
    fi
    
    # Create .vscode directory if it doesn't exist
    local vscode_dir="$CODING_REPO/.vscode"
    mkdir -p "$vscode_dir"
    
    local copilot_mcp="$vscode_dir/mcp.json"
    
    # Convert Claude MCP format to Copilot MCP format
    python3 -c "
import json, sys

# Read Claude MCP config (processed template)
with open('$temp_file', 'r') as f:
    claude_config = json.load(f)

# Convert Claude mcpServers to Copilot servers format
import os
mcp_servers = claude_config.get('mcpServers', {})
managed = set('$MANAGED_MCP_KEYS'.split())
copilot_servers = {}

for name, server in mcp_servers.items():
    # Transport-aware, same reasoning as the OpenCode converter above. Without
    # the http branch every HTTP server landed as stdio with an empty command,
    # which is why Copilot had no working code-graph server at all.
    if server.get('type') in ('http', 'sse') or server.get('url'):
        copilot_servers[name] = {
            'type': 'http',
            'url': server.get('url', ''),
        }
    else:
        copilot_servers[name] = {
            'type': 'stdio',
            'command': server.get('command', ''),
            'args': server.get('args', []),
        }
    env = server.get('env', {})
    if env:
        copilot_servers[name]['env'] = env

# Merge into any existing file rather than overwriting it wholesale.
copilot_config = {'servers': {}}
if os.path.exists('$copilot_mcp'):
    try:
        with open('$copilot_mcp', 'r') as f:
            copilot_config = json.load(f)
        copilot_config.setdefault('servers', {})
    except (ValueError, OSError):
        copilot_config = {'servers': {}}

existing = copilot_config['servers']
for name in list(existing):
    if name in managed and name not in copilot_servers:
        del existing[name]
existing.update(copilot_servers)

with open('$copilot_mcp', 'w') as f:
    json.dump(copilot_config, f, indent=2)

print(f'Configured {len(copilot_servers)} MCP servers for Copilot')
" || { warning "Failed to configure Copilot MCP"; return 0; }
    
    success "Copilot MCP configuration created: $copilot_mcp"
}

# Report where knowledge management keeps its data.
#
# This used to import git-tracked JSON exports into LevelDB on a fresh
# install. That step is RETIRED, not broken-and-skipped: the exports stopped
# being tracked when 119 MB of knowledge base left the repo, so
# `.data/knowledge-export` does not exist in a clone and the probe could never
# fire. At the data root the JSON is written FROM the LevelDB by the exporter,
# which makes importing it back at install time circular rather than a seed.
#
# Rebuilding a wiped LevelDB from the last export is a RECOVERY task, not an
# install step — km-core's own hydrate() does it when the store opens.
initialize_shared_memory() {
    skip_unless_feature knowledge "knowledge management" || return 0
    echo -e "\n${CYAN}📝 Initializing knowledge management...${NC}"

    local data_home
    if ! data_home="$("$CODING_REPO/bin/coding-data-home" 2>/dev/null)"; then
        warning "Could not resolve the data root — knowledge paths unknown"
        INSTALLATION_WARNINGS+=("Knowledge: data root unresolved")
        return 0
    fi

    info "Knowledge is stored under the data root, outside this repo:"
    echo "  • $data_home/var/knowledge-graph/leveldb (live graph, auto-persisted)"
    echo "  • $data_home/kb/knowledge-graph/exports/ (JSON exports)"

    if [[ -d "$data_home/var/knowledge-graph/leveldb" ]]; then
        info "Existing graph found — it will be opened as-is"
    else
        info "No graph yet — knowledge will be created as you work"
    fi

    success "Knowledge management system ready"
}

# Create example configuration files
create_example_configs() {
    echo -e "\n${CYAN}📄 Creating example configuration files...${NC}"
    
    # Create .env.example for MCP servers (only if it doesn't exist)
    if [[ ! -f "$CODING_REPO/.env.example" ]]; then
        info "Creating .env.example file..."
        cat > "$CODING_REPO/.env.example" << 'EOF'
# Claude Knowledge Management System - Environment Variables

# API Keys
ANTHROPIC_API_KEY=your-anthropic-api-key

# Primary coding tools path (set automatically by installer)
# This is the main path used throughout the system
CODING_TOOLS_PATH=/path/to/coding/repo

# For claude-logger MCP server
# No specific environment variables required

# For constraint-monitor system
XAI_API_KEY=your-xai-api-key
OPENAI_API_KEY=your-openai-api-key

# Admin API keys for real-time usage/billing data in status line
# These are DIFFERENT from regular API keys - they have org-level permissions
# Anthropic: Create at console.anthropic.com -> Settings -> Admin API Keys (format: sk-ant-admin-...)
ANTHROPIC_ADMIN_API_KEY=your-anthropic-admin-api-key
# OpenAI: Create at platform.openai.com/settings/organization/admin-keys
OPENAI_ADMIN_API_KEY=your-openai-admin-api-key

# Custom paths (optional)
# CODING_REPO=/path/to/coding/repo (legacy, now uses CODING_TOOLS_PATH)

# Default knowledge views to display in VKB viewer
# Comma-separated list of views (e.g., "coding,ui,resi")
KNOWLEDGE_VIEW=coding,ui
EOF
    else
        info ".env.example already exists, skipping creation"
    fi
    
    # Create actual .env file if it doesn't exist
    if [[ ! -f "$CODING_REPO/.env" ]]; then
        info "Creating .env file with default settings..."
        cat > "$CODING_REPO/.env" << EOF
# Claude Knowledge Management System - Environment Variables

# API Keys
ANTHROPIC_API_KEY=

# Project path - automatically set by installer
CLAUDE_PROJECT_PATH=$CODING_REPO

# For constraint-monitor system
GROK_API_KEY=
OPENAI_API_KEY=

# Admin API keys for real-time usage/billing data in status line
# These are DIFFERENT from regular API keys - they have org-level permissions
# Anthropic: Create at console.anthropic.com -> Settings -> Admin API Keys (format: sk-ant-admin-...)
ANTHROPIC_ADMIN_API_KEY=
# OpenAI: Create at platform.openai.com/settings/organization/admin-keys
OPENAI_ADMIN_API_KEY=

# Default knowledge views to display in VKB viewer
KNOWLEDGE_VIEW=coding,ui
EOF
        success ".env file created with project paths"
    else
        # Update existing .env file to add KNOWLEDGE_VIEW if missing
        if ! grep -q "KNOWLEDGE_VIEW" "$CODING_REPO/.env"; then
            info "Adding KNOWLEDGE_VIEW to existing .env file..."
            echo "" >> "$CODING_REPO/.env"
            echo "# Default knowledge views to display in VKB viewer" >> "$CODING_REPO/.env"
            echo "KNOWLEDGE_VIEW=coding,ui" >> "$CODING_REPO/.env"
        fi

        # Update existing .env file to add Admin API keys if missing
        if ! grep -q "ANTHROPIC_ADMIN_API_KEY" "$CODING_REPO/.env"; then
            info "Adding Admin API keys to existing .env file..."
            echo "" >> "$CODING_REPO/.env"
            echo "# Admin API keys for real-time usage/billing data in status line" >> "$CODING_REPO/.env"
            echo "# These are DIFFERENT from regular API keys - they have org-level permissions" >> "$CODING_REPO/.env"
            echo "# Anthropic: Create at console.anthropic.com -> Settings -> Admin API Keys (format: sk-ant-admin-...)" >> "$CODING_REPO/.env"
            echo "ANTHROPIC_ADMIN_API_KEY=" >> "$CODING_REPO/.env"
            echo "# OpenAI: Create at platform.openai.com/settings/organization/admin-keys" >> "$CODING_REPO/.env"
            echo "OPENAI_ADMIN_API_KEY=" >> "$CODING_REPO/.env"
        fi
    fi
    
    success "Example configuration files created"
}

# Verify installation
verify_installation() {
    echo -e "\n${CYAN}🔍 Verifying installation...${NC}"
    
    local errors=0
    
    # vkb check removed with the server it verified. It was an error_exit on a
    # path the retirement deleted, so a fresh install aborted here.
    
    # Check Constraint Monitor with Professional Dashboard
    if [[ -d "$CODING_REPO/integrations/constraint-monitor" ]]; then
        success "MCP Constraint Monitor (standalone) configured"
        if [[ -d "$CODING_REPO/integrations/constraint-monitor/dashboard" ]]; then
            success "Professional Dashboard (port 3030) installed"
        else
            warning "Professional Dashboard not found"
        fi
    else
        warning "Constraint monitor system not installed"
    fi

    # Check System Health Dashboard
    if [[ -d "$CODING_REPO/integrations/system-health-dashboard" ]]; then
        if [[ -d "$CODING_REPO/integrations/system-health-dashboard/node_modules" ]]; then
            success "System Health Dashboard (ports 3032/3033) installed"
        else
            warning "System Health Dashboard dependencies not installed"
        fi
    else
        warning "System Health Dashboard not found"
    fi
    
    # Check Semantic Analysis MCP server
    if [[ -f "$CODING_REPO/integrations/semantic-analysis/dist/index.js" ]]; then
        success "Semantic Analysis MCP server is built"
    else
        warning "Semantic Analysis MCP server not built"
    fi

    # Check gsd-browser. A warning, never an error: it is the one component whose
    # install needs the network at a moment the rest of the install does not, and
    # a declined or failed download must not fail an otherwise good install. Same
    # resolution as bin/gsd-browser:33 so a vetted GSD_BROWSER_BIN counts.
    if [[ -x "${GSD_BROWSER_BIN:-${HOME}/.gsd-browser/bin/gsd-browser}" ]]; then
        success "gsd-browser is available (UI verification)"
    else
        warning "gsd-browser not installed — bin/gsd-browser will exit 127; UI verification unavailable"
    fi

    
    
    if [[ $errors -eq 0 ]]; then
        success "Installation verification passed!"
    else
        warning "Installation completed with warnings. Some features may not work correctly."
    fi
}

# Detect available coding agents
detect_agents() {
    info "Detecting available coding agents..."
    
    local agents_found=()
    
    # Check for Claude Code
    if command -v claude >/dev/null 2>&1; then
        agents_found+=("claude")
        success "✓ Claude Code detected"
    else
        warning "Claude Code not found"
    fi
    
    # Check for the GitHub Copilot CLI — the standalone `copilot` binary
    # (npm @github/copilot), which is what config/agents/copilot.sh launches.
    # The old `gh copilot` extension is retired by GitHub; looking for it made
    # the installer miss a correctly installed Copilot CLI. Bounded for the
    # same reason as setup_llm_cli_proxy(): a VS Code Copilot Chat shim named
    # `copilot` can hang on --version.
    local copilot_version=""
    if command -v copilot >/dev/null 2>&1; then
        copilot_version=$(run_with_timeout 5 copilot --version 2>/dev/null | head -1 || true)
    fi
    if [[ -n "$copilot_version" ]]; then
        agents_found+=("copilot")
        success "✓ GitHub Copilot CLI detected ($copilot_version)"
    elif command -v copilot >/dev/null 2>&1; then
        warning "A 'copilot' on PATH did not answer --version within 5s ($(command -v copilot))"
        info "  If that is the VS Code Copilot Chat shim, install the CLI: npm install -g @github/copilot"
    else
        warning "GitHub Copilot CLI not found"
        info "  Install with: npm install -g @github/copilot"
    fi

    # OpenCode: optional. Below the minimum in lib/agents/agent-versions.mjs it
    # still starts, but `opencode run` exits before printing the answer, so the
    # version is checked here rather than left for a silent headless failure.
    if command -v opencode >/dev/null 2>&1; then
        local opencode_version opencode_short
        opencode_version=$(run_with_timeout 10 opencode --version 2>/dev/null | head -1 || true)
        agents_found+=("opencode")
        success "✓ OpenCode detected (${opencode_version:-unknown version})"
        opencode_short=$(node "$CODING_REPO/lib/agents/agent-versions.mjs" check opencode 2>&1 || true)
        [[ -n "$opencode_short" ]] && warning "$opencode_short"
    fi

    if [ ${#agents_found[@]} -eq 0 ]; then
        if [[ "$CI_LITE" == "true" ]]; then
            warning "No coding agent CLI (Claude Code / GitHub Copilot) found — continuing (CI-lite portability run)"
            INSTALLATION_FAILURES+=("No coding agent CLI found")
            return 0
        fi
        error_exit "No supported coding agents found. Please install Claude Code (npm install -g @anthropic-ai/claude-code) or the GitHub Copilot CLI (npm install -g @github/copilot)."
        return 1
    fi
    
    info "Found agents: ${agents_found[*]}"
    return 0
}

# Retire the CODING_TEAM export older installs wrote into the shell rc.
#
# It was a per-INSTALL team ("coding ui" by default) that the copilot adapter
# stamped on everything it wrote, whatever repo the work was in. Teams are now
# sets of repos (config/teams.yaml, ~/.coding/teams.yaml, Dashboard → Teams)
# and an entity names the REPO it was learned in, so nothing reads it any more.
# Removes exactly the three lines this installer wrote, nothing the user wrote.
retire_coding_team_export() {
    [[ "$SANDBOX_MODE" == "true" ]] && return 0
    [[ -f "$SHELL_RC" ]] || return 0
    grep -q '^# Coding Tools - Team Configuration$' "$SHELL_RC" 2>/dev/null || return 0

    local tmp_rc
    tmp_rc="$(mktemp)"
    awk '
        /^# Coding Tools - Team Configuration$/ { drop=2; next }
        drop > 0 && /^# Modify this variable to change team scope/ { drop--; next }
        drop > 0 && /^export CODING_TEAM=/ { drop=0; next }
        { drop=0; print }
    ' "$SHELL_RC" > "$tmp_rc" && cat "$tmp_rc" > "$SHELL_RC"   # keeps a symlinked rc and its mode
    rm -f "$tmp_rc"
    info "Removed the old CODING_TEAM export from $SHELL_RC — teams are now sets of repos (Dashboard → Teams)"
}

# Build Docker infrastructure — the only supported deployment mode. Native
# mode (host processes for MCP servers, dashboards, semantic-analysis) was
# removed; Docker is mandatory because the supervisor/coordinator/dashboard
# stack assumes a single source of truth for service lifecycle.
configure_docker_mode() {
    # Docker is required only by knowledge, codegraph and constraints. With all
    # three off there is nothing to build, and DEMANDING it would be the single
    # biggest reason a proxy-only or logging-only install still could not work
    # on a machine that has no Docker Desktop — which is most of the point of
    # offering those profiles at all.
    if [[ "$FEATURES_NEED_DOCKER" != "true" ]]; then
        resolve_feature_selection_once
    fi
    if [[ "$FEATURES_NEED_DOCKER" != "true" ]]; then
        info "Skipping Docker setup — no selected feature runs in a container"
        # The MCP config is still generated: it is where the codegraph server
        # entry is decided, and with codegraph off it must be written EMPTY
        # rather than left stale from a previous install.
        if [[ -x "$CODING_REPO/scripts/generate-docker-mcp-config.sh" ]]; then
            "$CODING_REPO/scripts/generate-docker-mcp-config.sh" >/dev/null 2>&1 \
                || warning "Could not generate MCP config"
        fi
        return 0
    fi

    echo -e "\n${CYAN}🐳 Docker Setup${NC}"
    echo ""
    echo "All coding services (MCP servers, dashboards, semantic-analysis,"
    echo "constraint-monitor, embedding listener) run in Docker. The only"
    echo "host-side processes are bin/coding itself, the LSL transcript"
    echo "monitor, the LLM proxy on :12435, and bin/init-history.sh."

    if ! command -v docker &>/dev/null; then
        if [[ "$CI_LITE" == "true" ]]; then
            warning "Docker not installed — skipping Docker setup (CI-lite portability run)"
            INSTALLATION_FAILURES+=("Docker not installed (image build skipped)")
            return 0
        fi
        if [[ "$PLATFORM" == "wsl" ]]; then
            error_exit "No docker command in this WSL shell. With Docker Desktop: enable Settings → Resources → WSL integration for this distro, then open a NEW terminal and re-run install.sh. (Or install docker-ce inside WSL.)"
        fi
        error_exit "Docker is required but not installed. Install Docker Desktop first: https://www.docker.com/products/docker-desktop"
    fi

    local docker_err=""
    if ! docker_err=$(docker info 2>&1 >/dev/null); then
        if [[ "$CI_LITE" == "true" ]]; then
            warning "Docker daemon not reachable — skipping Docker setup (CI-lite portability run)"
            INSTALLATION_FAILURES+=("Docker daemon not reachable (image build skipped)")
            return 0
        fi
        error_exit "$(_docker_unreachable_message "$docker_err")"
    fi

    # The .docker-mode marker is kept for backwards compatibility — older
    # scripts still test for it. It's effectively always on now.
    touch "$CODING_REPO/.docker-mode"

    if [[ -f "$CODING_REPO/docker/docker-compose.yml" ]]; then
        # compose interpolates the WHOLE file on every subcommand, `build`
        # included, and the data-root mount plus the scope are both fail-closed
        # (`:?`). Without these two exports this step died on interpolation and
        # reported it as "Docker build had issues" — a fresh install produced a
        # warning that named the wrong cause and left no image behind.
        if ! CODING_DATA_HOME="$("$CODING_REPO/bin/coding-data-home" --ensure 2>/dev/null)"            || ! CODING_SCOPE="$("$CODING_REPO/bin/coding-data-home" --scope 2>/dev/null)"; then
            warning "Could not resolve the data root/scope — skipping image build"
            INSTALLATION_FAILURES+=("Docker: data root unresolved, no image built — $(_docker_features_label) unusable")
            return 0
        fi
        export CODING_DATA_HOME CODING_SCOPE

        # Build the services image AND pull the two stock images (qdrant,
        # redis) now: they used to be pulled first at launch, so a proxy
        # problem surfaced only then. The output is kept to classify a failure.
        # A failure is an install FAILURE naming what is lost: the dockerized
        # features are on, and without their images they cannot run.
        # bin/coding-compose adds GPU passthrough and the matching torch build
        # on a Linux host with an NVIDIA GPU (lib/docker/compose.mjs); say
        # which it decided before the long build starts.
        local compose="$CODING_REPO/bin/coding-compose" build_log rc=0
        build_log="$(mktemp "${TMPDIR:-/tmp}/coding-docker-build.XXXXXX")"
        info "GPU: $("$compose" --explain 2>&1 | head -1)"
        info "Building Docker images (this may take a few minutes)..."
        ( _docker_build_proxy_env
          "$compose" build && "$compose" pull qdrant redis
        ) 2>&1 | tee "$build_log" || rc=$?
        if [[ $rc -eq 0 ]]; then
            success "Docker images built"
        else
            warning "Docker image build/pull failed — $(_docker_features_label) will not run"
            _docker_network_hint "$build_log" || info "  Build output: $build_log"
            INSTALLATION_FAILURES+=("Docker images not built — $(_docker_features_label) unusable (see the hint above; output: $build_log)")
        fi

        # Every host path compose bind-mounts must exist, owned by the user,
        # BEFORE the first `up` — otherwise the engine creates it its own way:
        # as root on Linux/WSL, or not at all under a read-only parent
        # (~/Agentic:/workspace:ro + /workspace/coding/.codegraph), and the
        # read-only model cache hides the model the image just pre-warmed.
        # lib/docker/mounts.mjs does it from `docker compose config`, so it
        # follows the compose file; the launcher repeats it before every `up`.
        info "Preparing Docker bind mounts (directories, mountpoints, embedding model)..."
        local prep_out prep_rc=0
        prep_out="$("$compose" --prepare 2>&1)" || prep_rc=$?
        [[ -n "$prep_out" ]] && printf '%s\n' "$prep_out" | sed 's/^coding-compose: /  /'
        if [[ $prep_rc -eq 0 ]]; then
            success "Docker bind mounts ready"
        else
            warning "Some Docker bind mounts need attention (see above) — the launcher retries this on every start"
            INSTALLATION_WARNINGS+=("Docker bind mounts: $(printf '%s\n' "$prep_out" | grep -c 'warning:' || true) issue(s) — run: $compose --prepare")
        fi
    fi

    if [[ -x "$CODING_REPO/scripts/generate-docker-mcp-config.sh" ]]; then
        info "Generating Docker MCP configuration..."
        "$CODING_REPO/scripts/generate-docker-mcp-config.sh" || warning "Could not generate Docker MCP config"
    fi

    success "Docker setup complete"
    info "  Use 'coding --claude' or 'coding --copilot' to launch the agent against the dockerized stack"
}

# ── Docker helpers for configure_docker_mode ─────────────────────────────────

# Why `docker info` failed, as an actionable message. "Docker is not running"
# for every failure sent people to restart a daemon that was fine: on Linux and
# WSL the usual cause right after installing Docker is a user just added to the
# `docker` group, which only takes effect in a NEW login shell.
_docker_unreachable_message() {
    local err="$1"
    if grep -qi 'permission denied' <<<"$err"; then
        if id -nG 2>/dev/null | grep -qw docker || getent group docker 2>/dev/null | grep -qw "${USER:-$(id -un)}"; then
            echo "Docker is running, but this shell cannot use it yet: you are in the 'docker' group, and the membership only takes effect in a new login shell.
  → open a NEW terminal (or run: newgrp docker), then re-run install.sh"
        else
            echo "Docker is running, but ${USER:-this user} may not use its socket.
  → sudo usermod -aG docker \$USER, then open a NEW terminal and re-run install.sh"
        fi
    elif [[ "$PLATFORM" == "wsl" ]] && grep -qiE 'cannot connect|is the docker daemon running|no such file' <<<"$err"; then
        echo "The docker CLI cannot reach a daemon from WSL.
  → Docker Desktop: start it, and enable Settings → Resources → WSL integration for this distro; then open a NEW terminal
  → docker-ce inside WSL: sudo service docker start
  docker said: ${err:0:200}"
    elif grep -qiE 'cannot connect|is the docker daemon running' <<<"$err"; then
        echo "The Docker daemon is not running. Start Docker (Docker Desktop, or: sudo systemctl start docker), then re-run install.sh.
  docker said: ${err:0:200}"
    else
        echo "Docker is not responding: ${err:0:300}"
    fi
}

# Run in the SUBSHELL that builds images: the host proxy as docker build args
# (docker/docker-compose.yml passes HTTP(S)_PROXY / NO_PROXY through, and docker
# never takes them from the shell). A proxy on the host's loopback — the usual
# corporate setup (proxydetox / cntlm on 127.0.0.1:3128) — is the container's
# own loopback inside a build: Docker Desktop reaches the host as
# host.docker.internal; a native engine (Linux, docker-ce in WSL) has no such
# name in builds, so there the build runs on the host network instead. Never
# call this in the installer's own shell: its host-side steps need 127.0.0.1.
_docker_build_proxy_env() {
    local desktop=false name value
    [[ "$(docker info --format '{{.OperatingSystem}}' 2>/dev/null)" == *"Docker Desktop"* ]] && desktop=true
    local loopback=false
    for name in HTTP_PROXY HTTPS_PROXY http_proxy https_proxy; do
        value="${!name:-}"
        [[ -z "$value" ]] && continue
        if [[ "$value" =~ ^([A-Za-z][A-Za-z0-9+.-]*://([^@/]*@)?)(127\.0\.0\.1|localhost|\[::1\])([:/].*)?$ ]]; then
            loopback=true
            if $desktop; then export "$name=${BASH_REMATCH[1]}host.docker.internal${BASH_REMATCH[4]}"; fi
        fi
    done
    if $loopback && ! $desktop; then export CODING_BUILD_NETWORK=host; fi
    return 0
}

# The Docker-backed features this install has switched on, for messages.
_docker_features_label() {
    local f out=()
    for f in knowledge codegraph constraints; do
        feature_on "$f" 2>/dev/null && out+=("$f")
    done
    if [[ ${#out[@]} -eq 0 ]]; then echo "the dockerized services"; else (IFS=,; echo "${out[*]}" | sed 's/,/, /g'); fi
}

# A failed image build/pull that looks like the network: say how to give
# Docker the proxy. Instructions only — the installer never changes machine-wide
# network settings itself.
_docker_network_hint() {
    local log="$1"
    # ECONNRESET / "network aborted" / "socket hang up": npm's words when a connection that
    # was working is cut mid-download, the usual way a corporate proxy fails a build. They
    # were missing, so that failure printed the bare warning and no hint at all.
    grep -qiE 'proxyconnect|dial tcp|i/o timeout|TLS handshake timeout|x509|no such host|Could not resolve|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|ECONNRESET|connection refused|connection reset|network aborted|socket hang up|temporary failure in name resolution' "$log" 2>/dev/null || return 1
    local proxy="${HTTPS_PROXY:-${https_proxy:-${HTTP_PROXY:-${http_proxy:-}}}}"
    warning "This looks like a network problem: Docker could not reach the registry or a package mirror."
    info "  Behind a corporate proxy, Docker needs the proxy itself (the shell's HTTP(S)_PROXY is not enough):"
    if [[ "$PLATFORM" == "linux" ]] || { [[ "$PLATFORM" == "wsl" ]] && [[ "$(docker info --format '{{.OperatingSystem}}' 2>/dev/null)" != *"Docker Desktop"* ]]; }; then
        info "  • dockerd: create /etc/systemd/system/docker.service.d/http-proxy.conf with"
        info "      [Service]"
        info "      Environment=\"HTTP_PROXY=${proxy:-http://proxy:port}\" \"HTTPS_PROXY=${proxy:-http://proxy:port}\" \"NO_PROXY=localhost,127.0.0.1\""
        info "    then: sudo systemctl daemon-reload && sudo systemctl restart docker"
        info "    (WSL without systemd: export the same variables in /etc/default/docker, then sudo service docker restart)"
    else
        info "  • Docker Desktop → Settings → Resources → Proxies → Manual: HTTP and HTTPS = ${proxy:-your proxy},"
        info "    bypass = localhost,127.0.0.1,host.docker.internal — then Apply & restart"
    fi
    info "  Then re-run: install.sh (or: docker compose -f \"$CODING_REPO/docker/docker-compose.yml\" build)"
    return 0
}

# Install PlantUML for diagram generation
install_plantuml() {
    skip_unless_feature knowledge "PlantUML (UKB diagrams)" || return 0
    info "Installing PlantUML for diagram generation..."

    # Check if already installed
    if command -v plantuml >/dev/null 2>&1; then
        success "✓ PlantUML already installed"
        return 0
    fi

    # Offer choice: system package manager or self-contained JAR
    echo ""
    echo -e "${CYAN}PlantUML is not installed. Choose installation method:${NC}"
    echo -e "  ${GREEN}1${NC} = Self-contained JAR in coding repo ${YELLOW}(Recommended - no system changes)${NC}"
    echo -e "  ${GREEN}2${NC} = System package manager (brew/apt-get)"
    echo -e "  ${GREEN}3${NC} = Skip PlantUML (diagram generation won't work)"
    echo ""
    read_or_default plantuml_choice "" "$(echo -e ${CYAN}Your choice [1/2/3]: ${NC})"

    case "$plantuml_choice" in
        1)
            # Self-contained JAR - no system changes
            install_plantuml_jar
            ;;
        2)
            # System package manager - requires confirmation
            case "$PLATFORM" in
                macos)
                    if command -v brew >/dev/null 2>&1; then
                        if confirm_system_change \
                            "Install PlantUML via Homebrew (brew install plantuml)" \
                            "Homebrew may update other packages as dependencies. This can affect other tools."; then
                            info "Installing PlantUML via Homebrew..."
                            if brew install plantuml; then
                                success "✓ PlantUML installed via Homebrew"
                            else
                                warning "Failed to install PlantUML via Homebrew, trying JAR fallback..."
                                install_plantuml_jar
                            fi
                        else
                            info "Using JAR fallback instead..."
                            install_plantuml_jar
                        fi
                    else
                        warning "Homebrew not found, using JAR fallback..."
                        install_plantuml_jar
                    fi
                    ;;
                linux|wsl)
                    if command -v apt-get >/dev/null 2>&1; then
                        if confirm_system_change \
                            "Install PlantUML via apt-get (sudo apt-get install plantuml)" \
                            "Requires sudo privileges. May install additional dependencies."; then
                            info "Installing PlantUML via apt-get..."
                            if sudo apt-get update && sudo apt-get install -y plantuml; then
                                success "✓ PlantUML installed via apt-get"
                            else
                                warning "Failed to install PlantUML via apt-get, trying JAR fallback..."
                                install_plantuml_jar
                            fi
                        else
                            info "Using JAR fallback instead..."
                            install_plantuml_jar
                        fi
                    elif command -v yum >/dev/null 2>&1; then
                        if confirm_system_change \
                            "Install PlantUML via yum (sudo yum install plantuml)" \
                            "Requires sudo privileges. May install additional dependencies."; then
                            info "Installing PlantUML via yum..."
                            if sudo yum install -y plantuml; then
                                success "✓ PlantUML installed via yum"
                            else
                                warning "Failed to install PlantUML via yum, trying JAR fallback..."
                                install_plantuml_jar
                            fi
                        else
                            info "Using JAR fallback instead..."
                            install_plantuml_jar
                        fi
                    elif command -v pacman >/dev/null 2>&1; then
                        if confirm_system_change \
                            "Install PlantUML via pacman (sudo pacman -S plantuml)" \
                            "Requires sudo privileges. May install additional dependencies."; then
                            info "Installing PlantUML via pacman..."
                            if sudo pacman -S --noconfirm plantuml; then
                                success "✓ PlantUML installed via pacman"
                            else
                                warning "Failed to install PlantUML via pacman, trying JAR fallback..."
                                install_plantuml_jar
                            fi
                        else
                            info "Using JAR fallback instead..."
                            install_plantuml_jar
                        fi
                    else
                        warning "No supported package manager found, using JAR fallback..."
                        install_plantuml_jar
                    fi
                    ;;
                *)
                    warning "Unknown platform, using JAR fallback..."
                    install_plantuml_jar
                    ;;
            esac
            ;;
        3|*)
            warning "Skipping PlantUML installation. Diagram generation will not work."
            SKIPPED_SYSTEM_DEPS+=("plantuml")
            ;;
    esac
}

# Fallback installation using PlantUML JAR
install_plantuml_jar() {
    info "Installing PlantUML JAR fallback..."
    
    # Check if Java is available
    if ! command -v java >/dev/null 2>&1; then
        warning "Java not found. PlantUML JAR requires Java to run."
        INSTALLATION_WARNINGS+=("PlantUML: Java required but not found")
        return 1
    fi
    
    # Create local bin directory
    local bin_dir="$CODING_REPO/bin"
    mkdir -p "$bin_dir"
    
    # Download PlantUML JAR
    local plantuml_jar="$bin_dir/plantuml.jar"
    info "Downloading PlantUML JAR..."
    
    if curl -L -o "$plantuml_jar" "https://github.com/plantuml/plantuml/releases/download/v1.2023.12/plantuml-1.2023.12.jar"; then
        # Create wrapper script
        local plantuml_script="$bin_dir/plantuml"
        cat > "$plantuml_script" << 'EOF'
#!/bin/bash
java -jar "$(dirname "$0")/plantuml.jar" "$@"
EOF
        chmod +x "$plantuml_script"
        
        # Add to PATH in .activate if not already there
        if [ -f "$CODING_REPO/.activate" ] && ! grep -q "$bin_dir" "$CODING_REPO/.activate"; then
            echo "export PATH=\"$bin_dir:\$PATH\"" >> "$CODING_REPO/.activate"
        fi
        
        success "✓ PlantUML JAR installed to $bin_dir"
        info "Note: PlantUML added to PATH via .activate script"
    else
        warning "Failed to download PlantUML JAR"
        INSTALLATION_WARNINGS+=("PlantUML: Failed to download JAR")
        return 1
    fi
}

# Update DMR_HOST in .env.ports for cross-platform container access
# Windows containers need host.docker.internal to reach host services
update_dmr_host_config() {
    local dmr_host="$1"
    local env_ports_file="${CODING_REPO:-.}/.env.ports"

    if [[ ! -f "$env_ports_file" ]]; then
        warning ".env.ports not found - skipping DMR_HOST update"
        return 0
    fi

    # Check current DMR_HOST value
    local current_host=$(grep "^DMR_HOST=" "$env_ports_file" 2>/dev/null | cut -d'=' -f2)

    if [[ "$current_host" != "$dmr_host" ]]; then
        info "Updating DMR_HOST=$dmr_host in .env.ports"
        if grep -q "^DMR_HOST=" "$env_ports_file"; then
            # Update existing line
            sed -i.bak "s/^DMR_HOST=.*/DMR_HOST=$dmr_host/" "$env_ports_file"
            rm -f "${env_ports_file}.bak"
        else
            # Add after DMR_PORT line
            sed -i.bak "/^DMR_PORT=/a\\
DMR_HOST=$dmr_host" "$env_ports_file"
            rm -f "${env_ports_file}.bak"
        fi
        success "✓ DMR_HOST configured for $(uname -s)"
    fi
}

# Detect and report available GPU acceleration for local LLM inference
# This is informational - DMR/llama.cpp handles the actual backend selection
detect_gpu_acceleration() {
    local gpu_info=""

    case "$(uname -s)" in
        Darwin)
            # macOS - check for Apple Silicon (Metal) or Intel
            if [[ "$(uname -m)" == "arm64" ]]; then
                gpu_info="Apple Silicon (Metal acceleration)"
            else
                gpu_info="Intel Mac (CPU only)"
            fi
            ;;
        Linux)
            # Check for NVIDIA GPU
            if command -v nvidia-smi >/dev/null 2>&1; then
                local nvidia_gpu=$(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | head -1)
                if [[ -n "$nvidia_gpu" ]]; then
                    gpu_info="NVIDIA: $nvidia_gpu (CUDA)"
                fi
            fi
            # Check for AMD GPU
            if [[ -z "$gpu_info" ]] && command -v rocm-smi >/dev/null 2>&1; then
                gpu_info="AMD GPU (ROCm)"
            fi
            # Fallback to CPU
            if [[ -z "$gpu_info" ]]; then
                gpu_info="CPU (AVX2/AVX512 if available)"
            fi
            ;;
        MINGW*|MSYS*|CYGWIN*)
            # Windows - check for NVIDIA
            if command -v nvidia-smi >/dev/null 2>&1; then
                local nvidia_gpu=$(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | head -1)
                if [[ -n "$nvidia_gpu" ]]; then
                    gpu_info="NVIDIA: $nvidia_gpu (CUDA)"
                fi
            fi
            if [[ -z "$gpu_info" ]]; then
                gpu_info="CPU (DirectML fallback available)"
            fi
            ;;
        *)
            gpu_info="Unknown platform"
            ;;
    esac

    info "Hardware acceleration: $gpu_info"
}

# Setup local LLM inference via Docker Model Runner (DMR)
# DMR uses llama.cpp backend via Docker Desktop's Model Runner feature
# Port configured in .env.ports as DMR_PORT (default: 12434)
#
# GPU/Hardware Support (automatic via llama.cpp):
# - Apple Silicon: Metal acceleration (built-in, no setup needed)
# - NVIDIA GPU: CUDA acceleration (requires CUDA toolkit)
# - AMD GPU: Vulkan/ROCm acceleration
# - CPU: Always available fallback (AVX2/AVX512 optimized)
# How to get a Rust toolchain on this platform (gsd-browser patch build).
rustup_install_hint() {
    if [[ "$(uname -s)" == "Darwin" ]]; then
        printf '%s' "brew install rustup && rustup default stable"
    else
        printf '%s' "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y && . \"\$HOME/.cargo/env\""
    fi
}

setup_local_llm() {
    skip_unless_feature llm-proxy "local LLM inference (a proxy offload target)" || return 0
    local dmr_port="${DMR_PORT:-12434}"
    local dmr_host="localhost"

    info "Setting up local LLM inference (optional)..."

    # Detect platform for DMR_HOST configuration
    # Windows containers need host.docker.internal to reach host services
    case "$(uname -s)" in
        MINGW*|MSYS*|CYGWIN*)
            dmr_host="host.docker.internal"
            info "Windows detected - using DMR_HOST=host.docker.internal"
            ;;
        *)
            dmr_host="localhost"
            ;;
    esac

    # Check if Docker is available
    if ! command -v docker >/dev/null 2>&1; then
        warning "Docker not installed - skipping local LLM setup"
        info "Install Docker Desktop to enable local LLM inference"
        SKIPPED_SYSTEM_DEPS+=("local-llm")
        return 0
    fi

    # Check if Docker Desktop Model Runner is available
    if docker model --help >/dev/null 2>&1; then
        info "Docker Model Runner (DMR) is available"

        # Report detected hardware acceleration
        detect_gpu_acceleration

        # Check if DMR is enabled on the correct port
        if curl -s "http://localhost:${dmr_port}/engines/v1/models" >/dev/null 2>&1; then
            success "✓ DMR already running on port ${dmr_port}"
            update_dmr_host_config "$dmr_host"
            ensure_dmr_model || true  # warns itself; local LLM stays optional
            return 0
        fi

        # DMR is available but not enabled - ask user
        echo ""
        echo -e "${CYAN}Docker Model Runner (DMR) is available but not enabled.${NC}"
        echo -e "  DMR provides local LLM inference via llama.cpp"
        echo -e "  ${GREEN}y${NC} = Enable DMR on port ${dmr_port}"
        echo -e "  ${GREEN}n${NC} = Skip (coding tools will use cloud APIs only)"
        echo ""
        read_or_default enable_dmr_choice "n" "$(echo -e ${CYAN}Enable Docker Model Runner? [y/N]: ${NC})"

        case "$enable_dmr_choice" in
            [yY]|[yY][eE][sS])
                info "Enabling Docker Model Runner on port ${dmr_port}..."
                local dmr_err=""
                if dmr_err=$(docker desktop enable model-runner --tcp "${dmr_port}" 2>&1); then
                    success "✓ DMR enabled on port ${dmr_port}"
                    sleep 2  # Give it time to start
                    update_dmr_host_config "$dmr_host"
                    ensure_dmr_model || true  # warns itself; local LLM stays optional
                else
                    # DMR is OPTIONAL: warn and carry on. This used to `return 1`,
                    # which under `set -euo pipefail` ended the whole install right
                    # here (seen on WSL 2026-12-11), before the proxy, the
                    # integrations, the launcher and the summary.
                    warning "Failed to enable DMR (may require Docker Desktop restart)"
                    [[ -n "$dmr_err" ]] && info "  docker said: $(printf '%s' "$dmr_err" | head -n 3)"
                    if [[ -n "${WSL_DISTRO_NAME:-}" ]]; then
                        info "  On WSL, enable it from Windows instead: in Docker Desktop settings turn on Docker Model Runner and its host-side TCP support (port ${dmr_port}),"
                        info "  or in PowerShell: docker desktop enable model-runner --tcp ${dmr_port}"
                    fi
                    INSTALLATION_WARNINGS+=("DMR: Failed to enable - try: docker desktop enable model-runner --tcp ${dmr_port}")
                fi
                return 0
                ;;
            *)
                info "Skipping DMR setup (optional component)"
                SKIPPED_SYSTEM_DEPS+=("dmr")
                return 0
                ;;
        esac
    else
        info "Docker Model Runner not available (requires Docker Desktop 4.40+)"
        info "To enable DMR, upgrade Docker Desktop and run: docker desktop enable model-runner --tcp ${dmr_port}"
        SKIPPED_SYSTEM_DEPS+=("dmr")
        return 0
    fi
}

# Ensure DMR has the required model downloaded
ensure_dmr_model() {
    local model="ai/llama3.2"
    local dmr_port="${DMR_PORT:-12434}"
    info "Ensuring DMR model '$model' is available..."

    # Check if DMR is accessible
    if ! curl -s "http://localhost:${dmr_port}/engines/v1/models" >/dev/null 2>&1; then
        warning "DMR not accessible on port ${dmr_port}"
        return 1
    fi

    # Check if model exists
    if curl -s "http://localhost:${dmr_port}/engines/v1/models" | grep -q "llama3.2"; then
        success "✓ Model '$model' already available"
        return 0
    fi

    # Pull the model
    info "Pulling model '$model' (this may take a few minutes)..."
    if docker model pull "$model" 2>/dev/null; then
        success "✓ Model '$model' downloaded"
    else
        warning "Failed to pull model '$model'"
        info "Try manually: docker model pull $model"
        INSTALLATION_WARNINGS+=("DMR: Failed to pull model $model")
        return 1
    fi
}

# Setup LLM CLI Proxy - HTTP bridge to host CLI tools (claude, copilot, pi)
# for Docker containers. Port 12435, adjacent to DMR's port 12434.
# The proxy is not optional for a tier that names it: every tier's token
# measurement, routing and background LLM calls go through it, so an install
# that "succeeds" without it is a broken install that says it is fine. Abort,
# naming the access that is missing.
#
# --ci is the exception, by the same contract as run_step: there a missing
# credential is an expected environment gap, recorded as a failure in the
# summary instead of ending the run.
llm_proxy_unavailable() {
    local what="$1"; shift
    local line
    if [[ "$CI_LITE" == "true" ]]; then
        warning "  LLM proxy: $what"
        for line in "$@"; do info "  $line"; done
        INSTALLATION_FAILURES+=("LLM proxy: $what")
        return 0
    fi
    echo "" >&2
    for line in "$@"; do echo -e "${YELLOW}  $line${NC}" >&2; done
    echo -e "${YELLOW}  Then re-run ./install.sh.${NC}" >&2
    error_exit "The LLM proxy is part of the selected tier, but $what."
}

setup_llm_cli_proxy() {
    skip_unless_feature llm-proxy "the LLM CLI proxy" || return 0
    local proxy_port="${LLM_CLI_PROXY_PORT:-12435}"
    # The proxy is its own repo, checked out as a SIBLING of this one. That location
    # is not a choice made here: lib/lsl/token/task-id.mjs, the measurement scripts and
    # scripts/llm-proxy-service.sh all resolve <parent>/_work/rapid-llm-proxy, so a
    # checkout anywhere else needs RAPID_LLM_PROXY_DIR set for every one of them.
    local proxy_dir="${RAPID_LLM_PROXY_DIR:-$(cd "$CODING_REPO/.." && pwd)/_work/rapid-llm-proxy}"
    # The public repo for everyone; inside the corporate network the internal one,
    # which also carries the corporate gateway provider. RAPID_LLM_PROXY_REPO wins.
    local proxy_repo_default="https://github.com/fwornle/rapid-llm-proxy.git"
    [[ "${INSIDE_CN:-false}" == "true" ]] && proxy_repo_default="https://bmw.ghe.com/adpnext-apps/rapid-llm-proxy.git"
    local proxy_repo="${RAPID_LLM_PROXY_REPO:-$proxy_repo_default}"
    local has_cli=false

    info "Setting up LLM CLI Proxy (optional)..."

    # Check if claude CLI is available.
    # The `|| true` is load-bearing: if `claude --version` ever emits more than
    # one line, `head -1` closes the pipe and the writer takes SIGPIPE (exit
    # 141); with `set -o pipefail` that becomes the substitution's status, and
    # `set -e` then kills install.sh on this line. Same shape as the copilot
    # probe below. Bounded too, for the same reason as copilot: a wedged CLI
    # must not hang an unattended install.
    if command -v claude >/dev/null 2>&1; then
        local claude_version
        claude_version=$(run_with_timeout 10 claude --version 2>/dev/null | head -1 || true)
        success "  claude CLI found: ${claude_version:-unknown version}"
        has_cli=true
    else
        info "  claude CLI not found"
        echo ""
        echo -e "  ${CYAN}The 'claude' CLI enables routing LLM requests through your Claude Max subscription.${NC}"
        echo -e "  Install: ${GREEN}npm install -g @anthropic-ai/claude-code${NC}"
        if confirm_system_change \
            "Install claude CLI globally via npm" \
            "Runs: npm install -g @anthropic-ai/claude-code"; then
            if npm install -g @anthropic-ai/claude-code 2>/dev/null; then
                success "  claude CLI installed"
                has_cli=true
            else
                warning "  Failed to install claude CLI"
            fi
        fi
    fi

    # Check if the GitHub Copilot CLI is available. The binary is named
    # `copilot`, NOT `copilot-cli` — this probe looked for a name that does not
    # exist, so it reported "not found (optional)" on every machine, including
    # ones where copilot was installed and working.
    #
    # Bounded, because `command -v copilot` can resolve to the VS Code Copilot
    # Chat extension's shim (~/.config/Code/User/globalStorage/
    # github.copilot-chat/copilotCli/copilot) rather than the real CLI. That shim
    # re-launches the `code` binary to answer --version, which can block forever
    # in a headless or non-interactive shell — so a stray shim on PATH would
    # otherwise hang the whole install.
    if command -v copilot >/dev/null 2>&1; then
        local copilot_version
        copilot_version=$(run_with_timeout 5 copilot --version 2>/dev/null | head -1 || true)
        if [[ -n "$copilot_version" ]]; then
            success "  copilot CLI found: $copilot_version"
            has_cli=true
        else
            info "  copilot CLI on PATH did not respond within 5s (skipping)"
        fi
    else
        info "  copilot CLI not found (optional)"
    fi

    # Check for the pi coding agent.
    #
    # pi belongs in this probe because it is a PROXY CLIENT: config/agents/pi.sh
    # points it at 127.0.0.1:12435 and every pi turn routes through
    # `fg-chat/pi`. Before this block a machine with pi but neither claude nor
    # copilot left has_cli=false, so the whole proxy setup below was skipped —
    # and pi came up with nothing to talk to.
    #
    # `command -v pi` is an exact lookup; never substring-match a two-character
    # binary name against a process or PATH listing.
    if command -v pi >/dev/null 2>&1; then
        local pi_version
        pi_version=$(run_with_timeout 10 pi --version 2>/dev/null | head -1 || true)
        success "  pi CLI found: ${pi_version:-unknown version}"
        has_cli=true
    else
        info "  pi CLI not found (optional)"
        echo ""
        echo -e "  ${CYAN}'pi' is a coding agent that routes through the local LLM proxy.${NC}"
        echo -e "  Install: ${GREEN}npm install -g @earendil-works/pi-coding-agent${NC}"
        if confirm_system_change \
            "Install pi CLI globally via npm" \
            "Runs: npm install -g @earendil-works/pi-coding-agent"; then
            if npm install -g @earendil-works/pi-coding-agent 2>/dev/null; then
                success "  pi CLI installed"
                has_cli=true
            else
                warning "  Failed to install pi CLI"
            fi
        fi
    fi

    # Whether or not pi is installed right now, say where its guard rails come
    # from — they are NOT written by this installer.
    #
    # config/agents/pi.sh installs them into PI_CODING_AGENT_DIR on every launch
    # (models.json, extensions/, APPEND_SYSTEM.md), which is what keeps a bare
    # `pi` outside this wrapper byte-for-byte unaffected and means a user who
    # installs pi LATER still gets them. An installer-time copy would have to be
    # re-done by hand after every update, and would write into a directory the
    # user owns under CODING_AGENT_SCOPE=global.
    info "  pi guard rails (no-unbounded-fs-scan) install per launch via bin/coding"

    # No agent CLI is NOT a reason to skip. Selecting the llm-proxy feature is the
    # consent, and the proxy serves more than the CLIs: API-key providers (Gaia,
    # OpenAI, Groq, …) and the background LLM calls of observations, knowledge
    # and performance. This used to return here, so a km-perf install on a
    # machine without claude/copilot/pi silently got no proxy at all, and the
    # clean-room test could never reach the code below. Say what it means instead.
    if [[ "$has_cli" != "true" ]]; then
        info "  No agent CLI found — installing the proxy anyway (it was selected)."
        info "  Until a CLI is installed or a key is put in the proxy's .env, no provider can answer."
    fi

    # Get the proxy checkout. integrations/llm-cli-proxy, which this step used to
    # build, was removed when the proxy became its own repo — so for every install
    # since, this step found nothing, said "nothing to build" and skipped, and no
    # fresh machine ever had a proxy.
    if [[ ! -d "$proxy_dir/.git" && ! -f "$proxy_dir/package.json" ]]; then
        info "Cloning the LLM proxy into $proxy_dir"
        mkdir -p "$(dirname "$proxy_dir")"
        if ! run_with_timeout 300 git clone --quiet "$proxy_repo" "$proxy_dir" >>"$INSTALL_LOG" 2>&1; then
            llm_proxy_unavailable "could not clone $proxy_repo" \
                "This needs READ access to $proxy_repo, with git credentials for HTTPS" \
                "if it is not public. Or clone it to $proxy_dir yourself, or point" \
                "RAPID_LLM_PROXY_REPO at https://github.com/fwornle/rapid-llm-proxy.git."
            return 0
        fi
    else
        info "Using the LLM proxy checkout at $proxy_dir (not updated — it is your checkout)"
    fi

    # Build it. dist/ is gitignored and the bridge imports ../dist/*.js, so an unbuilt
    # checkout fails at the first request with an import error that never mentions
    # the build. `npm ci` runs `prepare`, which is the build; the explicit build after
    # it covers a checkout whose node_modules was already current.
    #
    # NOT --ignore-scripts, unlike km-core: better-sqlite3 (the token-usage DB) gets
    # its native binding from its install script, and without it the proxy cannot
    # record a single token row.
    info "Building the LLM proxy (output: $INSTALL_LOG)..."
    if (cd "$proxy_dir" && { npm ci || npm install; } && npm run build) >>"$INSTALL_LOG" 2>&1 \
        && [[ -f "$proxy_dir/dist/index.js" && -f "$proxy_dir/proxy-bridge/server.mjs" ]]; then
        success "  LLM proxy built"
    else
        llm_proxy_unavailable "the build failed in $proxy_dir — see $INSTALL_LOG" \
            "npm needs to reach its registry (and github.com for better-sqlite3's" \
            "native binding); behind a corporate proxy, check HTTPS_PROXY."
        return 0
    fi

    # Provider keys live in the proxy checkout's own .env, the one file its launcher
    # sources. Never written here: the installer has no keys to put in it, and a
    # copied template would read as "configured". Say where it goes instead.
    if [[ ! -f "$proxy_dir/.env" ]]; then
        info "  No provider keys yet. Copy $proxy_dir/.env.example to .env and fill in"
        info "  what you have — a provider without a key just drops out of the routing chain."
    fi

    # The prompt-complexity judge's hybrid strategy wants a kNN model that is
    # GENERATED, not shipped (.data/prompt-classifier/knn-model.json). Without it
    # the judge falls back to its LLM path (fallback_to_llm: true): it degrades,
    # it does not fail. Saying so here is cheaper than someone finding the gap later.
    if [[ ! -f "$CODING_REPO/.data/prompt-classifier/knn-model.json" ]]; then
        info "  Prompt judge: no kNN model, so it uses its LLM fallback. Optional:"
        info "    node scripts/train-prompt-classifier-knn.mjs"
    fi

    # Check if already running
    if port_listening "$proxy_port"; then
        success "  LLM CLI Proxy already running on port $proxy_port"
        return 0
    fi

    # A login-persistent background service is a bigger commitment than any
    # config edit: it keeps running after the install, after logout, and after
    # the user has forgotten about it. `--yes` used to auto-approve it via
    # confirm_system_change, which is the wrong default for "unattended".
    # Require explicit consent, exactly like the global agent configs.
    if [[ "${CODING_INSTALL_SYSTEM_SERVICES:-0}" != "1" ]]; then
        info "Not installing an autostart service for the LLM proxy"
        info "  It runs on demand when you use 'coding'. For a login-persistent"
        info "  service, re-run with CODING_INSTALL_SYSTEM_SERVICES=1."
        log "SKIP: LLM proxy autostart service (not opted in)"
        return 0
    fi

    # Offer to install as persistent service.
    # Dispatch on $PLATFORM, not `uname -s`: WSL reports "Linux" but frequently
    # has no user systemd instance (WSL1, and WSL2 without systemd enabled), so
    # the Linux branch would install a unit that can never start.
    case "$PLATFORM" in
        macos)
            create_llm_proxy_launchd "$proxy_dir" "$proxy_port"
            ;;
        linux|wsl)
            # Only when a user manager answers: WSL without systemd (and a Linux login
            # nothing started one for) has the binary but no bus, and a unit written
            # there can never start.
            # shellcheck source=scripts/lib/systemd-unit.sh
            source "$CODING_REPO/scripts/lib/systemd-unit.sh"
            if systemd_user_available; then
                create_llm_proxy_systemd "$proxy_dir" "$proxy_port"
            else
                info "  No systemd user manager — no autostart service installed."
                systemd_user_unavailable_hint | sed 's/^/  /'
                info "  Until then, start it manually: bash $CODING_REPO/scripts/llm-proxy-service.sh"
                INSTALLATION_WARNINGS+=("LLM proxy: no autostart (no systemd user manager); start manually or enable systemd")
            fi
            ;;
        *)
            info "  Start manually: bash $CODING_REPO/scripts/llm-proxy-service.sh"
            ;;
    esac
}

# Create macOS LaunchAgent for LLM CLI Proxy
#
# Rendered from launchd/com.coding.llm-cli-proxy.plist like every other plist, so it
# carries no machine path but the repo's. It used to be a heredoc that exec'd
# <proxy>/dist/server.js directly — skipping start-llm-proxy.sh, and with it the
# network probe, the .env keys and the port guard — and logged into the proxy
# checkout. The plist that actually ran on the developer's machine was hand-made and
# matched neither.
create_llm_proxy_launchd() {
    local proxy_dir="$1"
    local proxy_port="$2"
    local plist_path="$HOME/Library/LaunchAgents/com.coding.llm-cli-proxy.plist"

    if ! confirm_system_change \
        "Install the LLM proxy as a LaunchAgent (starts at login)" \
        "Creates $plist_path"; then
        info "  Start manually: bash $CODING_REPO/scripts/llm-proxy-service.sh"
        return 0
    fi

    # shellcheck source=scripts/lib/launchd-plist.sh
    source "$CODING_REPO/scripts/lib/launchd-plist.sh"
    local rendered
    # Explicit XXXXXX template: GNU coreutils mktemp (first on PATH with Homebrew's
    # gnubin) refuses a bare `-t prefix`, which made this step report "failed to render".
    rendered="$(mktemp "${TMPDIR:-/tmp}/llm-cli-proxy-plist.XXXXXX")"
    if ! render_plist "$CODING_REPO/launchd/com.coding.llm-cli-proxy.plist" "$rendered" "$CODING_REPO"; then
        rm -f "$rendered"
        warning "  Could not render the LaunchAgent plist — not installed"
        INSTALLATION_WARNINGS+=("LLM proxy: LaunchAgent plist failed to render")
        return 0
    fi

    # Pin the node this installer ran under when launchd's PATH would not find it
    # (nvm/fnm/asdf put node under $HOME, never on a service PATH).
    local node_path
    node_path="$(command -v node)"
    case ":/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:" in
        *":$(dirname "$node_path"):"*) ;;
        *) /usr/libexec/PlistBuddy -c "Add :EnvironmentVariables:NODE_BIN string $node_path" "$rendered" ;;
    esac
    # A non-default port has to reach both the service script and the bridge.
    if [[ "$proxy_port" != "12435" ]]; then
        /usr/libexec/PlistBuddy -c "Add :EnvironmentVariables:LLM_PROXY_PORT string $proxy_port" "$rendered"
    fi
    if [[ "$proxy_dir" != "$(cd "$CODING_REPO/.." && pwd)/_work/rapid-llm-proxy" ]]; then
        /usr/libexec/PlistBuddy -c "Add :EnvironmentVariables:RAPID_LLM_PROXY_DIR string $proxy_dir" "$rendered"
    fi

    mkdir -p "$HOME/Library/LaunchAgents" "$CODING_REPO/.logs"

    # Every agent launched through `coding` talks to this proxy, so the reload must
    # never leave the job unloaded: that is ECONNREFUSED in every running session,
    # and the health coordinator's kickstart cannot restart a job launchd no longer
    # has. bootout returns before the job is gone, so an immediate bootstrap loses
    # the race ("Bootstrap failed: 5") — and this used to discard that error.
    local service="gui/$(id -u)/com.coding.llm-cli-proxy" _wait
    if [[ -f "$plist_path" ]] && cmp -s "$rendered" "$plist_path" \
        && launchctl print "$service" >/dev/null 2>&1; then
        # Same definition already loaded: a restart picks up new proxy code.
        rm -f "$rendered"
        launchctl kickstart -k "$service" 2>&1 | sed 's/^/  /' || true
    else
        launchctl bootout "$service" 2>/dev/null || true
        for _wait in 1 2 3 4 5 6 7 8 9 10; do
            launchctl print "$service" >/dev/null 2>&1 || break
            sleep 1
        done
        mv "$rendered" "$plist_path"
        local _try _err=""
        for _try in 1 2 3; do
            if _err="$(launchctl bootstrap "gui/$(id -u)" "$plist_path" 2>&1)"; then
                _err=""
                break
            fi
            sleep 2
        done
        if [[ -n "$_err" ]]; then
            warning "  launchctl bootstrap failed: $_err"
            info "  Retry: launchctl bootstrap gui/\$(id -u) $plist_path"
            INSTALLATION_WARNINGS+=("LLM proxy: LaunchAgent installed but not loaded (launchctl bootstrap: $_err)")
            return 0
        fi
    fi

    # The listening port alone is not proof: health is what agents' launchers gate
    # on. Startup hydrates the token history first, which can take ~30s.
    local _up=""
    for _wait in $(seq 1 30); do
        if curl -sf -o /dev/null --max-time 2 "http://127.0.0.1:${proxy_port}/health" 2>/dev/null; then
            _up=1
            break
        fi
        sleep 2
    done
    if [[ -n "$_up" ]]; then
        success "  LLM proxy running as a LaunchAgent on port $proxy_port"
    else
        warning "  LaunchAgent loaded but the proxy is not answering /health on port $proxy_port"
        info "  Why it did not start: $CODING_REPO/.logs/llm-proxy-service.log"
        INSTALLATION_WARNINGS+=("LLM proxy: loaded but /health on port $proxy_port did not answer within 60s")
    fi
}

# Register the status-line temp-file sweeper as a Windows Scheduled Task.
#
# A NO-OP ON EVERY OTHER PLATFORM, and that is the design rather than an omission. The
# sweep runs from the agent launch path (bin/coding) on all four platforms and needs no
# scheduler; macOS purges /var/folders and Linux ships systemd-tmpfiles for /tmp, so there
# the launch-time sweep plus the OS covers it. Windows reclaims %TEMP% never, which is why
# it alone gets a timer.
#
# Consent is `confirm_system_change` and NOT the CODING_INSTALL_SYSTEM_SERVICES gate the
# LLM proxy uses. That gate guards a login-persistent daemon; this is an hourly cleanup
# task, and confirm_system_change already declines under --ci/non-interactive and approves
# under --yes. Declining costs nothing: the launch-time sweep still reclaims the files.
# The host daemons every enabled feature owns: launchd agents on macOS, systemd user
# units on Linux and WSL.
#
# Until this step existed install.sh installed exactly ONE daemon (the LLM
# proxy, in setup_llm_cli_proxy). obs-api, the health coordinator, the sub-agent
# capture daemons and the sweepers existed on the developer's machine only
# because they had been installed there by hand — a km or km-perf install got
# none of them, so observations never landed and nothing re-spawned a dead ETM.
#
# Which daemons a feature owns is lib/features/daemons.mjs's DAEMONS, read here
# rather than restated, so this step cannot drift from what apply-features and
# the status line believe. The proxy is excluded: setup_llm_cli_proxy installs
# it, including the systemd unit on Linux.
#
# Templates: launchd/com.coding.<id>.plist, systemd/<id>.service (+ <id>.timer for
# an interval job). WSL without systemd (and a Linux login without a user manager)
# runs the same units under scripts/coding-supervisor.mjs, which install.sh starts
# and every `coding` launch re-starts — it does not survive a WSL restart on its own,
# so the user is still told how to enable systemd, which would start them at login.
# ─────────────────────────────────────────────────────────────────────────────
# Override factors for the agent box (feature: constraints).
#
# An agent in the box cannot bypass a rule unless the user approves in the host
# browser with an enrolled factor: Touch ID / Windows Hello, a phone passkey (QR
# code), a FIDO2 security key, or a password — several allowed, recovery codes
# on the first. Enrolment needs a browser and a person, so an unattended run
# only says how to do it later. Plan: .planning/guardrail-hardening.md, item 3.
# ─────────────────────────────────────────────────────────────────────────────
setup_guard_factors() {
    if ! feature_on constraints; then
        return 0
    fi
    local guard="$CODING_REPO/scripts/coding-guard.mjs"
    if ! node "$guard" status >/dev/null 2>&1; then
        warning "Guard daemon not running — enrol override factors later with: coding guard enroll"
        return 0
    fi
    if node "$guard" factors 2>/dev/null | grep -qv '^nothing enrolled'; then
        info "Override factors already enrolled ($(node "$guard" factors | tail -1)) — manage them with: coding guard enroll"
        return 0
    fi
    if [[ "$NON_INTERACTIVE" == "true" ]]; then
        info "No override factors enrolled yet — run: coding guard enroll"
        return 0
    fi
    echo ""
    info "Agents in the box need YOUR approval to bypass a rule. Choose how you prove it's you:"
    info "  - this computer (Touch ID / Windows Hello)   - your phone (scan a QR code)"
    info "  - a security key (YubiKey)                    - a password"
    local reply
    read_or_default reply "y" "Open the enrolment page in your browser now? [Y/n] "
    if [[ "$reply" =~ ^[Nn] ]]; then
        info "Skipped — enrol later with: coding guard enroll"
        return 0
    fi
    node "$guard" enroll
    read_or_default reply "" "Press Enter when you have enrolled your factors (and saved the recovery codes)... "
    node "$guard" factors || true
}

install_feature_daemons() {
    local tpl_dir tpl_fmt installer
    case "$PLATFORM" in
        macos)
            tpl_dir="$CODING_REPO/launchd"; tpl_fmt="com.coding.%s.plist"
            installer="$CODING_REPO/scripts/install-launchd-daemons.sh" ;;
        linux|wsl)
            tpl_dir="$CODING_REPO/systemd"; tpl_fmt="%s.service"
            installer="$CODING_REPO/scripts/install-systemd-daemons.sh" ;;
        *)
            info "Skipping host daemons — there is no service manager for $PLATFORM (use WSL)"
            return 0 ;;
    esac
    resolve_feature_selection_once

    local ids
    ids="$(node --input-type=module -e '
        const [, daemonsMod, active, tplDir, tplFmt] = process.argv;
        const { DAEMONS } = await import(daemonsMod);
        const { existsSync } = await import("node:fs");
        const on = new Set(active.split(/\s+/).filter(Boolean));
        const out = [];
        for (const [id, feature] of Object.entries(DAEMONS)) {
          if (!on.has(feature) || id === "llm-cli-proxy") continue;
          if (existsSync(`${tplDir}/${tplFmt.replace("%s", id)}`)) out.push(id);
          else process.stderr.write(`no template for ${id} in ${tplDir} (feature ${feature}) — not installed\n`);
        }
        process.stdout.write(out.join(" "));
    ' "$CODING_REPO/lib/features/daemons.mjs" "$ACTIVE_FEATURES" "$tpl_dir" "$tpl_fmt")" || {
        warning "Could not read the daemon list from lib/features/daemons.mjs"
        return 1
    }

    if [[ -z "$ids" ]]; then
        info "No host daemons for this feature selection"
        return 0
    fi
    info "Installing host daemons: $ids"
    local rc=0
    # shellcheck disable=SC2086  # word-splitting the id list is the point
    CODING_REPO="$CODING_REPO" bash "$installer" $ids || rc=$?
    if [[ $rc -eq 4 ]]; then
        # No systemd user manager: running under the coding supervisor (the
        # installer printed how to enable systemd).
        INSTALLATION_WARNINGS+=("Host daemons run under the coding supervisor (no systemd): they restart with each 'coding' launch, not at login — enable systemd and re-run ./install.sh for that")
        return 0
    fi
    if [[ $rc -eq 3 ]]; then
        # CODING_NO_SUPERVISOR=1 and no systemd user manager.
        INSTALLATION_WARNINGS+=("Host daemons NOT installed: no systemd user manager (enable systemd, then re-run ./install.sh)")
        return 0
    fi
    return $rc
}

setup_claude_ctx_sweeper() {
    [[ "$PLATFORM" == "windows" ]] || return 0

    local installer="$CODING_REPO/scripts/install-claude-ctx-sweeper-schtasks.sh"
    [[ -f "$installer" ]] || return 0

    if ! confirm_system_change \
        "Register an hourly Windows Scheduled Task to delete stale status-line temp files" \
        "Creates the scheduled task \\coding\\claude-ctx-sweeper. Removed by ./uninstall.sh."; then
        info "  Skipped the scheduled task — temp files are still swept at agent launch."
        return 0
    fi

    if bash "$installer"; then
        success "✓ Scheduled Task \\coding\\claude-ctx-sweeper registered (hourly)"
    else
        # Never fatal: the launch-time sweep is the guarantee, the task is the extra.
        warning "  Could not register the scheduled task — temp files are still swept at agent launch"
        INSTALLATION_WARNINGS+=("claude-ctx sweeper: scheduled task not registered; sweeping happens at agent launch instead")
    fi
}

# Create Linux systemd user service for LLM CLI Proxy
#
# Rendered from systemd/llm-cli-proxy.service like every other unit, so it runs the
# same scripts/llm-proxy-service.sh as the LaunchAgent: both platforms get the
# launcher's network probe, the .env keys and the port guard, and both log under the
# data home. Per-machine values the template cannot know are added as Environment=
# lines only when they differ from the default, as the PlistBuddy edits do on macOS.
create_llm_proxy_systemd() {
    local proxy_dir="$1"
    local proxy_port="$2"
    local unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    local service_path="$unit_dir/llm-cli-proxy.service"

    if ! confirm_system_change \
        "Install the LLM proxy as a systemd user service" \
        "Creates $service_path"; then
        info "  Start manually: bash $CODING_REPO/scripts/llm-proxy-service.sh"
        return 0
    fi

    # shellcheck source=scripts/lib/systemd-unit.sh
    source "$CODING_REPO/scripts/lib/systemd-unit.sh"
    local rendered
    rendered="$(mktemp "${TMPDIR:-/tmp}/llm-cli-proxy-unit.XXXXXX")"
    if ! render_unit "$CODING_REPO/systemd/llm-cli-proxy.service" "$rendered" \
            "$CODING_REPO" "$(dirname "$(command -v node)")"; then
        rm -f "$rendered"
        warning "  Could not render the systemd unit — not installed"
        INSTALLATION_WARNINGS+=("LLM proxy: systemd unit failed to render")
        return 0
    fi
    if [[ "$proxy_port" != "12435" ]]; then
        unit_add_env "$rendered" LLM_PROXY_PORT "$proxy_port"
    fi
    if [[ "$proxy_dir" != "$(cd "$CODING_REPO/.." && pwd)/_work/rapid-llm-proxy" ]]; then
        unit_add_env "$rendered" RAPID_LLM_PROXY_DIR "$proxy_dir"
    fi

    mkdir -p "$unit_dir" "$CODING_REPO/.logs"
    mv "$rendered" "$service_path"
    systemctl --user daemon-reload
    systemctl --user enable llm-cli-proxy.service >/dev/null 2>&1 || true
    if ! systemctl --user restart llm-cli-proxy.service; then
        warning "  systemctl --user restart llm-cli-proxy failed"
        info "  Why: journalctl --user -u llm-cli-proxy -n 50"
        INSTALLATION_WARNINGS+=("LLM proxy: systemd unit installed but did not start")
        return 0
    fi

    # Same gate as the LaunchAgent path: /health, not "the unit is active" — the
    # service is active while it is still hydrating the token history (~30s).
    local _up="" _wait
    for _wait in $(seq 1 30); do
        if curl -sf -o /dev/null --max-time 2 "http://127.0.0.1:${proxy_port}/health" 2>/dev/null; then
            _up=1
            break
        fi
        sleep 2
    done
    if [[ -n "$_up" ]]; then
        success "  LLM proxy running as a systemd user service on port $proxy_port"
    else
        warning "  systemd unit active but the proxy is not answering /health on port $proxy_port"
        info "  Why it did not start: $CODING_REPO/.logs/llm-proxy-service.log, journalctl --user -u llm-cli-proxy"
        INSTALLATION_WARNINGS+=("LLM proxy: unit started but /health on port $proxy_port did not answer within 60s")
    fi
}

# Is anything listening on a local TCP port? bash's /dev/tcp rather than lsof, which
# is not installed on a minimal Debian/Ubuntu (or WSL) image; `ss` is Linux-only.
port_listening() {
    (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null
}

# Install Node.js dependencies for agent-agnostic functionality
install_node_dependencies() {
    info "Installing Node.js dependencies for agent-agnostic functionality..."

    if [ ! -f "$CODING_REPO/package.json" ]; then
        error_exit "package.json not found. This is required for agent-agnostic functionality."
        return 1
    fi

    # Preflight already proved the network is unusable. Attempting npm here would
    # fail several minutes later with a misleading error; skip explicitly instead.
    # (Only reachable under --ci, which downgrades preflight to a warning.)
    if [[ "$NETWORK_OK" != "true" ]]; then
        warning "Skipping Node.js dependencies — no usable network (see preflight above)"
        INSTALLATION_FAILURES+=("Node.js dependencies skipped: no network")
        return 0
    fi

    cd "$CODING_REPO"

    # Never let any sub-install download a browser. gsd-browser is the mandated
    # browser tool (see CLAUDE.md) and ships its own Chrome for Testing.
    export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

    # --ignore-scripts is the fix for the corporate-network install failure.
    # Without it, fastembed -> onnxruntime-node runs a postinstall that downloads
    # a ~200MB prebuilt binary from github.com, which dies with
    # `getaddrinfo ENOTFOUND github.com` behind a proxy and takes the whole
    # install with it (this step used to be fatal).
    #
    # This mirrors what the container build has done all along —
    # docker/Dockerfile.coding-services: `npm ci --ignore-scripts || npm install --ignore-scripts`
    # followed by an explicit arch-specific native install. The host path simply
    # never got the same treatment.
    #
    # NOT --omit=optional: the onnxruntime and tokenizer binaries ARE
    # optionalDependencies, so omitting them is precisely what breaks fastembed.
    if npm ci --ignore-scripts || npm install --ignore-scripts; then
        success "✓ Node.js dependencies installed"
    else
        # Fatal for a real install — without node_modules nothing downstream
        # means anything, and the user needs to know immediately rather than read
        # it off a summary of cascading failures.
        #
        # Downgraded under --ci for the same reason as every other infra gate:
        # the contract is that a portability run completes with a summary. The
        # case that prompted this was the harness's proxy-only shape, where npm
        # died of its OWN internal bug ("npm error Exit handler never called!")
        # behind squid — not something about this installer, and not a reason to
        # abandon the run and report nothing.
        #
        # NOTE this makes exit status alone insufficient to prove npm worked in
        # CI, so .github/workflows/cross-platform-lite.yml asserts the
        # "Node.js dependencies installed" line explicitly. Downgrading a gate
        # without moving its assertion somewhere just deletes the check.
        if [[ "$CI_LITE" == "true" ]]; then
            warning "Failed to install Node.js dependencies — continuing (CI-lite portability run)"
            info "  → everything downstream that needs node_modules will also fail; see the summary"
            INSTALLATION_FAILURES+=("Node.js dependencies failed to install")
            return 0
        fi
        error_exit "Failed to install Node.js dependencies"
    fi

    # Because scripts were skipped, native modules must be built explicitly.
    # Each is rebuilt individually so one failure does not mask the others.
    #
    # These packages ship as `prebuild-install || node-gyp rebuild`: they try to
    # download a prebuilt binary for the exact node/OS/arch, and fall back to
    # compiling from source. When no prebuilt matches AND no toolchain is
    # present, the fallback fails — so the actionable remedy is almost always
    # "install build tools". (Note this is not caused by --ignore-scripts: a
    # plain `npm install` runs the same script with the same outcome.)
    local native_mod rebuild_log native_failed=0
    for native_mod in better-sqlite3 classic-level; do
        # One log per module, kept only on failure so the path we print is real.
        rebuild_log="${TMPDIR:-/tmp}/coding-rebuild-${native_mod}.log"
        info "Building native bindings for $native_mod..."
        if npm rebuild "$native_mod" >"$rebuild_log" 2>&1; then
            success "✓ $native_mod native bindings built"
            rm -f "$rebuild_log" 2>/dev/null || true
        else
            native_failed=1
            warning "$native_mod native build failed"
            # Surface the actual cause instead of swallowing it.
            local reason
            reason="$(grep -m1 -iE "gyp ERR! stack Error|not ok|command not found|No such file" "$rebuild_log" 2>/dev/null | head -c 200 || true)"
            # NOTE: if/fi, not `[[ ]] && info`. Under `set -e` a bare AND-list
            # whose test fails returns non-zero and aborts the installer.
            if [[ -n "$reason" ]]; then info "  cause: $reason"; fi
            if ! command -v cc >/dev/null 2>&1 && ! command -v gcc >/dev/null 2>&1; then
                info "  No C compiler found — that is the likely cause. Install build tools:"
                case "$PLATFORM" in
                    macos)        info "    xcode-select --install" ;;
                    linux|wsl)    info "    sudo apt-get install -y build-essential   (or: dnf groupinstall 'Development Tools')" ;;
                    windows)      info "    npm install --global windows-build-tools   (or install Visual Studio Build Tools)" ;;
                esac
            fi
            info "  Impact: $([[ "$native_mod" == "better-sqlite3" ]] && echo "local knowledge databases" || echo "LevelDB-backed graph storage") will not work until this is fixed."
            info "  Full log: $rebuild_log"
            INSTALLATION_WARNINGS+=("Native build failed: $native_mod (see $rebuild_log)")
        fi
    done
    [[ "$native_failed" == "0" ]] || log "One or more native builds failed; logs retained under ${TMPDIR:-/tmp}"

    # Tokenizer FIRST: install_fastembed_native runs `npm install <pkg> --no-save`
    # in the root, and npm prunes everything package.json does not declare — which
    # includes the @fwornle/km-core link. In this order the clean room's obs-api
    # died with "Cannot find package '@fwornle/km-core'".
    install_fastembed_native
    ensure_km_core_link

    # The root's own TypeScript (src/**/*.ts → dist/). dist/ is gitignored, and
    # JS under src/ imports it by relative path — src/retrieval/retrieval-service.js
    # loads ../../dist/embedding/embedding-service.js — so a fresh clone that never
    # ran this has an obs-api that starts, accepts a write, then dies on its first
    # embedding before the store's export debounce persists anything. The clean
    # room caught exactly that. Nothing here ran `npm run build` for the root.
    #
    # AFTER ensure_km_core_link: src/embedding/backfill.ts imports
    # @fwornle/km-core, so building before the link fails with TS2307 and a
    # fresh install shipped no dist/ at all.
    info "Building the root TypeScript (src/ → dist/)..."
    if npm run build >>"$INSTALL_LOG" 2>&1 && [[ -f "$CODING_REPO/dist/embedding/embedding-service.js" ]]; then
        success "✓ root TypeScript built"
    else
        warning "Root TypeScript build failed — see $INSTALL_LOG"
        info "  → retrieval and embeddings in obs-api will fail until: npm run build"
        INSTALLATION_WARNINGS+=("root TypeScript build failed — obs-api retrieval/embeddings unavailable")
    fi
}

# ─────────────────────────────────────────────────────────────────────────────
# @fwornle/km-core: submodule + node_modules link
#
# km-core is consumed as `@fwornle/km-core` but is NOT a package.json dependency
# — it is the lib/km-core git submodule, reached through a symlink at
# node_modules/@fwornle/km-core. Two things therefore have to be true, and
# neither happened automatically before:
#
#   1. The submodule must be checked out. install.sh initialised every OTHER
#      submodule but never this one, so on a fresh clone lib/km-core was empty.
#   2. The symlink must exist. `npm ci` wipes node_modules, and because the
#      package is not declared, npm prunes it as extraneous — so switching to
#      `npm ci` actively deletes it.
#
# When it is missing, every ETM spawn dies instantly with
#   ERR_MODULE_NOT_FOUND: Cannot find package '@fwornle/km-core'
#     imported from src/live-logging/ObservationWriter.js
# which surfaces as a red LSL badge while the health API still reports green.
#
# It is deliberately NOT added to package.json as a `file:` dependency: that
# would make a failed submodule fetch (no network, no SSH key, CN restrictions)
# abort the ENTIRE install, instead of degrading to "session logging disabled".
# ─────────────────────────────────────────────────────────────────────────────
# Print km-core's declared dependencies that are NOT installed in its OWN
# node_modules (space-separated; empty when complete). Deliberately not
# require.resolve: that walks up into the root's node_modules and answers for a
# copy km-core will not get once it is resolved through the link.
km_core_deps_missing() {
    (cd "$1" && node -e '
      const fs = require("fs"), path = require("path");
      const deps = Object.keys(require("./package.json").dependencies || {});
      const missing = deps.filter((d) => !fs.existsSync(path.join("node_modules", d, "package.json")));
      process.stdout.write(missing.join(" "));
    ' 2>/dev/null) || printf 'package.json-unreadable'
}

ensure_km_core_link() {
    local km_src="$CODING_REPO/lib/km-core"
    local scope_dir="$CODING_REPO/node_modules/@fwornle"
    local link="$scope_dir/km-core"

    # 1. Check out the submodule if it is missing or empty.
    if [[ ! -f "$km_src/package.json" ]]; then
        info "Initializing lib/km-core submodule..."
        if ! (cd "$CODING_REPO" && git submodule update --init lib/km-core >/dev/null 2>&1); then
            warning "Could not initialize the lib/km-core submodule"
            info "  → live session logging (LSL) and observations will be unavailable."
            info "  → fix later with: git submodule update --init lib/km-core && ./install.sh"
            INSTALLATION_WARNINGS+=("km-core submodule unavailable — LSL/observations disabled")
            return 0
        fi
    fi

    # 2. km-core has its own dependencies (graphology, classic-level, fastembed…).
    #    Stripping them breaks semantic-analysis and the experiment API.
    #
    #    Checking only "does node_modules/ exist" is not enough — it has been
    #    observed sitting there populated with nothing but stray transitive
    #    scoped packages (e.g. @napi-rs, @esbuild) while every direct dependency
    #    (graphology, classic-level, …) is missing, so resolution still fails
    #    silently. Verify a direct dependency actually resolves instead.
    #
    #    And it must look INSIDE km-core. `require.resolve('graphology')` run from
    #    lib/km-core walks up and finds the ROOT's node_modules/graphology (the root
    #    depends on it too), so it passed on a km-core tree holding 15 stray scoped
    #    dirs and no uuidv7 — the clean room then failed with "@fwornle/km-core is
    #    linked but does not import cleanly" and blamed dist/. km_core_deps_missing
    #    checks every declared dependency in km-core's own node_modules.
    if [[ -n "$(km_core_deps_missing "$km_src")" ]]; then
        info "Installing km-core dependencies..."
        # Output to the install log, not /dev/null: a registry that answers 502
        # half-way through (seen through a corporate proxy) left a partial tree,
        # and with the output discarded the only visible symptom was tsc failing
        # on graphology's types two steps later — nothing pointed at the network.
        (cd "$km_src" && { npm ci --ignore-scripts || npm install --ignore-scripts; } >>"$INSTALL_LOG" 2>&1) || true
        local km_missing
        km_missing="$(km_core_deps_missing "$km_src")"
        if [[ -n "$km_missing" ]]; then
            warning "km-core dependencies did not install (registry/network?) — missing: $km_missing — see $INSTALL_LOG"
            info "  → live session logging (LSL) and the knowledge store need them."
            info "  → fix later with: (cd lib/km-core && npm ci) && ./install.sh"
            INSTALLATION_WARNINGS+=("km-core dependencies missing — LSL/observations/knowledge disabled (network?)")
            return 0
        fi
    fi

    # 2b. km-core is TypeScript and nothing imports it without a compiled dist/.
    #     `dist/` is NOT tracked in the submodule (`git ls-files dist` is empty),
    #     so a fresh clone has none, and neither step 1 nor step 2 produces it:
    #     package.json declares no `prepare`/`prepack` script, so even `npm pack`
    #     would happily ship an empty tarball. Step 4 below already anticipated
    #     this — "check that lib/km-core/dist exists (it may need building)" —
    #     but only ever reported it. Build it.
    #
    #     Must run BEFORE install_semantic_analysis(), which packs this directory
    #     into the tarball its package.json pins. It does: ensure_km_core_link is
    #     called from install_node_dependencies, several steps earlier in main().
    if [[ ! -f "$km_src/dist/index.js" ]]; then
        info "Building km-core (tsc)..."
        (cd "$km_src" && npm run build >>"$INSTALL_LOG" 2>&1) \
            || warning "km-core build had problems — see $INSTALL_LOG"
    fi

    # 3. (Re)create the symlink. Relative target so the repo stays movable.
    mkdir -p "$scope_dir"
    if [[ -L "$link" || -e "$link" ]]; then
        rm -rf "$link"
    fi
    ln -s "../../lib/km-core" "$link"

    # 4. Verify by resolution, not by file existence.
    if (cd "$CODING_REPO" && node -e "import('@fwornle/km-core').then(()=>process.exit(0),()=>process.exit(1))" >/dev/null 2>&1); then
        success "✓ @fwornle/km-core linked and resolvable"
    else
        warning "@fwornle/km-core is linked but does not import cleanly"
        info "  → check that lib/km-core/dist exists (it may need building)"
        INSTALLATION_WARNINGS+=("km-core present but not importable")
    fi
}

# fastembed's tokenizer ships as per-platform prebuilt packages. --ignore-scripts
# skips the platform selection, so install the right one explicitly. This is a
# host-side port of docker/Dockerfile.coding-services' arch-conditional step.
#
# fastembed is genuinely needed on the HOST (obs-api owns retrieval — see
# src/retrieval/retrieval-service.js) as well as in the container (the
# embedding-listener in docker/supervisord.conf), so this is not optional work.
install_fastembed_native() {
    local os arch pkg
    os="$(uname -s)"
    arch="$(uname -m)"

    case "$os:$arch" in
        Darwin:*)                 pkg="@anush008/tokenizers-darwin-universal" ;;
        Linux:x86_64|Linux:amd64) pkg="@anush008/tokenizers-linux-x64-gnu" ;;
        Linux:aarch64|Linux:arm64) pkg="@anush008/tokenizers-linux-arm64-gnu" ;;
        MINGW*:*|MSYS*:*|CYGWIN*:*) pkg="@anush008/tokenizers-win32-x64-msvc" ;;
        *)                        pkg="" ;;
    esac

    if [[ -n "$pkg" ]]; then
        info "Installing platform tokenizer for fastembed ($os/$arch)..."
        npm install "$pkg" --no-save --ignore-scripts >/dev/null 2>&1 || true
    else
        warning "No known fastembed tokenizer build for $os/$arch"
    fi

    # Verify rather than assume. onnxruntime-node is prebuilt-only — there is no
    # source-build fallback — so on an unsupported platform (musl, exotic arch)
    # host-side embeddings simply cannot work. Degrade explicitly instead of
    # letting obs-api crash at runtime: retrieval then defers to the container's
    # embedding listener, which is a supported Debian/glibc target.
    if node -e "require('fastembed')" >/dev/null 2>&1; then
        success "✓ fastembed loads on this host"
    else
        warning "fastembed cannot load on this platform ($os/$arch)"
        info "  → host-side semantic retrieval will be disabled; the container's"
        info "    embedding listener is unaffected, so knowledge features still work."
        INSTALLATION_WARNINGS+=("fastembed unavailable on host ($os/$arch) — host retrieval disabled")
        set_env_var CODING_EMBEDDINGS_HOST off
    fi
}

# Re-check host embeddings AFTER every npm install has run, and repair if needed.
#
# WHY A SECOND, LATER CHECK. install_fastembed_native() runs inside
# install_node_dependencies, and ANY later `npm install` in the repo root
# reconciles the tree against package-lock.json and PRUNES anything installed
# with --no-save. (The one that did it was install_mastra_opencode's
# `npm install @mastra/opencode@latest`, since removed — it also rewrote the
# tracked package.json and pruned the @fwornle/km-core link. Kept as a guard.) —
# which is exactly how the platform tokenizer gets there on linux/arm64.
# Reproduced directly: a --no-save package is present after its own install and
# GONE after any subsequent `npm install` in the same directory.
#
# Only arm64 Linux is affected. @anush008/tokenizers@0.0.0 — the version pinned
# in package-lock.json — declares just three platform builds
# (darwin-universal, linux-x64-gnu, win32-x64-msvc), so on those three the
# tokenizer comes from `npm ci` and pruning cannot touch it. arm64 has no
# upstream build at that version, so it depends entirely on the --no-save
# workaround, and therefore on nothing pruning it afterwards.
#
# AND THE CHECK ITSELF WAS TOO WEAK: `require('fastembed')` succeeds without a
# working tokenizer, so the earlier verification passed while the install was
# being quietly undone behind it. `require('@anush008/tokenizers')` is the
# decisive one — it loads the native binding and fails with
# "Cannot find module '@anush008/tokenizers-<platform>'" when the build is absent.
verify_host_embeddings() {
    cd "$CODING_REPO"

    # The km-core link is pruned by the same thing that prunes the tokenizer (any
    # root `npm install`), and nothing else re-checks it after the last one. This
    # is that last point, so check it here regardless of the tokenizer's state.
    if ! node -e "import('@fwornle/km-core').then(()=>process.exit(0),()=>process.exit(1))" >/dev/null 2>&1; then
        info "@fwornle/km-core no longer resolves after later npm installs — relinking..."
        ensure_km_core_link
    fi

    if node -e "require('@anush008/tokenizers')" >/dev/null 2>&1; then
        success "✓ host embeddings: platform tokenizer loads"
        return 0
    fi

    info "Platform tokenizer missing after later npm installs — repairing..."
    install_fastembed_native
    # That repair is itself a pruning `npm install`, so the km-core link it just
    # removed has to come back. Idempotent; quiet when nothing is wrong.
    ensure_km_core_link

    if node -e "require('@anush008/tokenizers')" >/dev/null 2>&1; then
        success "✓ host embeddings: platform tokenizer restored"
    else
        warning "Host embeddings unavailable: no working platform tokenizer"
        info "  → host-side semantic retrieval is disabled; the container's"
        info "    embedding listener is unaffected, so knowledge features still work."
        INSTALLATION_WARNINGS+=("Host embeddings disabled (no platform tokenizer)")
        set_env_var CODING_EMBEDDINGS_HOST off
    fi
    return 0
}

# Prepare the knowledge data directory and report Qdrant (the graph itself is
# km-core LevelDB, created by obs-api on first start)
initialize_knowledge_databases() {
    skip_unless_feature knowledge "knowledge database setup" || return 0
    echo -e "\n${CYAN}📊 Initializing Continuous Learning Knowledge Databases...${NC}"

    cd "$CODING_REPO"

    # Create .data directory for knowledge databases
    local data_dir="$CODING_REPO/.data"
    if [[ ! -d "$data_dir" ]]; then
        info "Creating .data directory for knowledge databases..."
        mkdir -p "$data_dir"
        success ".data directory created"
    else
        info ".data directory already exists"
    fi

    # Check if Qdrant is available (optional)
    local qdrant_available=false
    info "Checking Qdrant availability (optional for vector search)..."
    if run_with_timeout 3 curl -s http://localhost:6333/health >/dev/null 2>&1; then
        qdrant_available=true
        success "✓ Qdrant is running on localhost:6333"
    else
        info "Qdrant not running (optional - vector search features will be disabled)"
        info "To enable Qdrant: docker run -d -p 6333:6333 qdrant/qdrant"
    fi

    # The VKB server used to hold the LevelDB lock here and the graph step was
    # skipped when it was up. It is retired (2fb090da6), so nothing holds it.

    # Add environment variables for database paths if not already in .env
    if [[ -f "$CODING_REPO/.env" ]]; then
        if ! grep -q "QDRANT_URL" "$CODING_REPO/.env"; then
            echo "" >> "$CODING_REPO/.env"
            echo "# Continuous Learning Knowledge System - Database Configuration" >> "$CODING_REPO/.env"
            echo "QDRANT_URL=http://localhost:6333" >> "$CODING_REPO/.env"
        fi
    fi

    success "Knowledge databases ready for use"
}


# Create unified launcher
setup_unified_launcher() {
    info "Setting up unified launcher..."

    # SANDBOX MODE: Skip global launcher installation
    if [[ "$SANDBOX_MODE" == "true" ]]; then
        warning "SANDBOX MODE: Skipping unified launcher installation (~/.bin)"
        info "To use 'coding' command, add to PATH: export PATH=\"$CODING_REPO/bin:\$PATH\""
        return 0
    fi

    local bin_dir="$HOME/bin"
    mkdir -p "$bin_dir"

    # Create symlink to coding
    if [ -f "$CODING_REPO/bin/coding" ]; then
        ln -sf "$CODING_REPO/bin/coding" "$bin_dir/coding"
        success "✓ coding launcher created in $bin_dir"

        # Add to PATH if not already there
        if [[ ":$PATH:" != *":$bin_dir:"* ]]; then
            info "Adding $bin_dir to PATH in $SHELL_RC"
            echo "export PATH=\"$bin_dir:\$PATH\"" >> "$SHELL_RC"
        fi
    else
        error_exit "coding script not found"
        return 1
    fi
}

# [DEPRECATED] VSCode extension removed in favor of native agent integration
# The vscode-km-copilot extension has been removed as part of the agent-agnostic
# architecture update. Integration is now handled through the unified agent API.
# See: lib/agent-api/ for the new adapter-based architecture
# Optional: Set up admin/management API keys for real-time spend tracking
setup_api_admin_keys() {
    info "API Admin Key Setup (for real-time spend tracking in status bar)"
    info "This step is optional - press Enter to skip each provider."

    if [[ ! -f "$CODING_REPO/scripts/setup-api-keys.js" ]]; then
        warning "setup-api-keys.js not found, skipping admin key setup"
        return 0
    fi

    if confirm_system_change \
        "Run interactive API admin key setup" \
        "This will prompt for optional admin API keys (Anthropic, OpenAI, xAI) and write them to .env"; then
        node "$CODING_REPO/scripts/setup-api-keys.js" || {
            warning "API key setup encountered errors (non-fatal)"
        }
    else
        info "Skipping API admin key setup (can run later: node scripts/setup-api-keys.js)"
    fi
}

# ─────────────────────────────────────────────────────────────────────────────
# Git-URL accessors. Handle both `https://host/owner/name.git` and
# `git@host:owner/name.git`, with or without a `user@` in the https form.
# ─────────────────────────────────────────────────────────────────────────────
git_url_host() {
    local u="$1"
    case "$u" in
        git@*:*)  u="${u#git@}"; printf '%s' "${u%%:*}" ;;
        *://*)    u="${u#*://}"; u="${u#*@}"; printf '%s' "${u%%/*}" ;;
    esac
    return 0
}

# owner/name, suitable for `gh repo view` / `gh repo create`.
git_url_slug() {
    local u="${1%.git}"
    case "$u" in
        git@*:*)  printf '%s' "${u##*:}" ;;
        *://*)    u="${u#*://}"; u="${u#*@}"; printf '%s' "${u#*/}" ;;
    esac
    return 0
}

# The tools repo's own learning checkout: `<coding>/.coding/` (the
# coding-history repo — history/ + kb/), exactly like every other repo coding
# runs in (per-repo tenancy T7; lib/history/repo-link.mjs). It no longer depends
# on the install scope: the scope only names this machine's runtime home (D7).
history_home() {
    printf '%s' "$CODING_REPO/.coding"
    return 0
}

# Derive the default private-history repo URL.
#
# WHY DERIVED RATHER THAN HARDCODED: this installer used to carry one
# developer's absolute path (`$HOME/Agentic/_work/rapid-automations`) and wrote
# a git hook into that unrelated repo on every machine that ran it. Naming a
# specific git host here would repeat exactly that mistake in a public
# installer. The default is instead assembled from what this machine can
# actually see, strongest signal first: the instance the user named
# (ask_private_repo_host) before any guess.
history_default_url() {
    local host="" owner="" name origin live home scope
    # Named after the SCOPE, not this checkout. It used to be this checkout's
    # basename plus `-history`, which is `coding-history` on every clone — the
    # tools author's own history repo, offered to every colleague.
    scope="$("$CODING_REPO/bin/coding-data-home" --require-scope 2>/dev/null || true)"
    name="${scope:-YOUR-SCOPE}-history"

    # 1. An existing checkout outranks everything, including .env: it is where
    #    this machine demonstrably pushes today.
    home="$(history_home)"
    if [[ -n "$home" && -e "$home/.git" ]]; then
        live="$(git -C "$home" remote get-url origin 2>/dev/null || true)"
        if [[ -n "$live" ]]; then printf '%s' "$live"; return 0; fi
    fi

    # The answer to ask_private_repo_host (or CODING_HISTORY_HOST): host[/owner].
    host="$(node "$CODING_REPO/lib/history/repo-link.mjs" private-host 2>/dev/null || true)"
    if [[ "$host" == */* ]]; then owner="${host#*/}"; host="${host%%/*}"; fi

    # 2. Prefer a gh-authenticated host that is NOT github.com. Session
    #    transcripts are private by nature, so when the user has an Enterprise
    #    host available that is the better guess than the public one.
    if [[ -z "$host" ]] && command -v gh >/dev/null 2>&1; then
        local h
        while read -r h; do
            [[ -n "$h" && "$h" != "github.com" ]] || continue
            gh auth status --hostname "$h" >/dev/null 2>&1 || continue
            host="$h"; break
        done < <(gh auth status 2>&1 | grep -E '^[a-zA-Z0-9][a-zA-Z0-9.-]*$' || true)
    fi

    # 3. Otherwise the host this repo itself came from.
    origin="$(git -C "$CODING_REPO" remote get-url origin 2>/dev/null || true)"
    [[ -n "$host" ]] || host="$(git_url_host "$origin")"
    [[ -n "$host" ]] || host="github.com"

    if [[ -z "$owner" ]] && command -v gh >/dev/null 2>&1 && gh auth status --hostname "$host" >/dev/null 2>&1; then
        owner="$(GH_HOST="$host" gh api user --jq .login 2>/dev/null || true)"
    fi
    # No fallback to the owner of THIS repo's origin: that is whoever published
    # the tools, never the person installing them, and it pointed a colleague
    # without gh at the author's private history. Unknown stays unknown, and
    # the YOUR-ACCOUNT placeholder makes setup_history_repo print the recipe.
    [[ -n "$owner" ]] || owner="YOUR-ACCOUNT"

    printf '%s' "https://${host}/${owner}/${name}.git"
    return 0
}

# What is at the far end of that URL? Echoes exactly one of:
#   unknown    — cannot tell (no gh for that host, and git ls-remote failed)
#   absent     — no such repo (gh can see the host, or a local path is missing)
#   empty      — repo exists with no commits (freshly created: needs seeding)
#   populated  — repo exists with content (needs cloning)
#   public     — repo exists but is PUBLIC, which disqualifies it outright
history_repo_state() {
    # One implementation for every learning repo: lib/history/repo-link.mjs
    # (gh when it is authenticated to the host; otherwise an anonymous
    # github.com check for public-ness and `git ls-remote` for the rest).
    # Runs before npm install — the module needs only node and vendored code.
    local state
    state="$(node "$CODING_REPO/lib/history/repo-link.mjs" state "$1" 2>/dev/null)" || state=""
    case "$state" in
        public|absent|empty|populated|unknown) echo "$state" ;;
        *) echo "unknown" ;;
    esac
    return 0
}

# Print the manual recipe. Used whenever we cannot (or must not) automate, so
# that a user on a host gh cannot reach is never left without a path forward.
history_manual_recipe() {
    local url="$1" slug
    slug="$(git_url_slug "$url")"
    cat <<EOF

  To do this yourself:
    1. Create a NEW PRIVATE, EMPTY repository named "${slug:-<owner>/<name>}"
       (no README, no license, no .gitignore)
    2. Put its URL in .env as CODING_HISTORY_REPO=$url and run

         bin/init-history.sh

       It links $(history_home) to it and pushes the empty layout; existing
       transcripts are committed locally — publish them with: coding sync --push

EOF
    return 0
}

# Configure the private session-history side-repo of the tools repo itself.
#
# What coding learns while working on coding — verbatim session transcripts
# (full prompts, full responses, file paths, occasionally secrets that slipped
# past redaction) and the knowledge it extracted — lives in <coding>/.coding/,
# gitignored here, backed by a SEPARATE PRIVATE repo so it can't leak via a
# public clone. The same layout every repo gets (lib/history/repo-link.mjs).
#
# This step asks for that repo's URL, stores it in .env as CODING_HISTORY_REPO,
# and delegates to bin/init-history.sh → repo-link, which refuses a public
# repo, creates a missing one (gh, private), clones a populated one (a
# teammate's history is shared), and seeds an empty one with the layout only.
# Transcripts are never pushed from here (D3): `coding sync --push`.
setup_history_repo() {
    skip_unless_feature lsl "session-history repository" || return 0
    info "Configuring private session-history repository"

    local env_file="$CODING_REPO/.env"
    local hist_dir existing=""
    hist_dir="$(history_home)"

    if [[ -f "$env_file" ]] && grep -q '^CODING_HISTORY_REPO=' "$env_file"; then
        # grep -m1 rather than `| head -1`: head closing the pipe SIGPIPEs grep
        # (141), which pipefail+errexit turn into an abort of the whole install
        # on a .env that happens to carry two CODING_HISTORY_REPO lines.
        existing="$(grep -m1 '^CODING_HISTORY_REPO=' "$env_file" | cut -d= -f2- || true)"
    fi

    local derived live=""
    derived="$(history_default_url)"
    if [[ -d "$hist_dir/.git" ]]; then
        live="$(git -C "$hist_dir" remote get-url origin 2>/dev/null || true)"
    fi

    cat <<EOF

  ──────────────────────────────────────────────────────────────────
  PRIVATE SESSION-HISTORY REPO

  What coding learns while you work on coding itself lives in this
  checkout's own learning repo, ignored by this repo:
    $hist_dir
      history/YYYY/MM/<file>     verbatim session transcripts
      history/logs/              classification + operational logs
      kb/                        knowledge exports and insight documents
  (knowledge-management/insights is a symlink into it.) Every other
  repo you run coding in gets the same layout.

  Back it with a SEPARATE PRIVATE repo so conversation content
  (including occasional unredacted secrets, internal paths, stakeholder
  names) can't leak, and so a clone of these tools never carries anyone
  else's history.

  Any host your team can reach works — GitHub, GitHub Enterprise,
  GitLab, Gitea. The suggested URL below is on the instance you chose
  for your private repos.
  ──────────────────────────────────────────────────────────────────

EOF

    # The .env value and the actual checkout can disagree — and when they do,
    # .env is the one that is wrong, because the checkout is what has been
    # pushed to. .env is only read where there is no checkout yet, so a bogus
    # value is never exercised on this machine and breaks only on a fresh clone.
    if [[ -n "$existing" && -n "$live" && "${existing%.git}" != "${live%.git}" ]]; then
        warning "CODING_HISTORY_REPO in .env does not match the live checkout"
        echo "      .env       : $existing"
        echo "      actual repo: $live"
        echo "      The checkout wins — .env would only be used on a fresh clone,"
        echo "      where it would fail silently and leave you with an empty dir."
        INSTALLATION_WARNINGS+=("History: .env URL != checkout remote (offered correction)")
    fi

    local repo_url="" reply="" state=""
    if [[ -n "$existing" || -n "$live" ]]; then
        echo "  Currently configured: ${existing:-(none)}"
        if [[ -n "$live" ]]; then echo "  Live checkout       : $live"; fi
        read_or_default reply "${live:-$existing}" "  Repo URL [Enter=${live:-$existing}, or paste another]: "
        repo_url="${reply:-${live:-$existing}}"
    else
        # Unattended runs must never invent a remote for transcripts, so the
        # non-interactive default is "skip" even though a URL is displayed.
        read_or_default reply "" "  Repo URL [Enter=$derived, 'skip' to opt out]: "
        if [[ "$NON_INTERACTIVE" != "true" && -z "$reply" ]]; then
            reply="$derived"
        fi
        if [[ "$reply" == "skip" ]]; then reply=""; fi
        repo_url="$reply"
    fi

    # Resolve the far end only while there is no checkout to link yet.
    if [[ -n "$repo_url" && ! -d "$hist_dir/.git" && "$repo_url" != *YOUR-ACCOUNT* ]]; then
        state="$(history_repo_state "$repo_url")"
        log "History repo state for $repo_url: $state"
    fi

    if [[ -z "$repo_url" ]]; then
        warning "No private history repo configured — using a local-only checkout."
        INSTALLATION_WARNINGS+=("History: no private repo configured (local-only)")
    elif [[ "$repo_url" == *YOUR-ACCOUNT* ]]; then
        warning "Could not derive your account name — history left local-only."
        history_manual_recipe "$repo_url"
        repo_url=""
    elif [[ "$state" == "public" ]]; then
        warning "$repo_url is PUBLIC — refusing to keep transcripts there."
        echo "      Make it private, or choose a different repo, then re-run."
        INSTALLATION_WARNINGS+=("History: configured repo is public — not used")
        repo_url=""
    elif [[ "$state" == "absent" && "$NON_INTERACTIVE" == "true" ]]; then
        # Creating a remote repository is a decision, not a side effect of an
        # unattended run.
        info "Unattended run: $repo_url does not exist — not creating it"
        history_manual_recipe "$repo_url"
        repo_url=""
    else
        set_env_var CODING_HISTORY_REPO "$repo_url"
        success "Saved CODING_HISTORY_REPO to .env"
    fi

    # The checkout itself: one implementation for every repo. It also lays out
    # .coding/ and both symlinks when no repo was chosen, so the LSL services
    # have somewhere to write.
    if [[ -x "$CODING_REPO/bin/init-history.sh" ]]; then
        "$CODING_REPO/bin/init-history.sh" || warning "init-history.sh exited non-zero"
    else
        # First-run before init-history.sh has been chmod'd or in a partial
        # checkout — make sure the dirs exist so we don't break later steps.
        mkdir -p "$hist_dir/history/logs/classification"
    fi

    if [[ -n "$repo_url" && -d "$hist_dir/.git" ]]; then
        success "Session history: $hist_dir → $(git -C "$hist_dir" remote get-url origin 2>/dev/null || echo "$repo_url")"
    elif [[ -n "$repo_url" ]]; then
        warning "Session history is not linked to $repo_url yet — see the [history] lines above"
        INSTALLATION_WARNINGS+=("History: $repo_url not linked (local-only for now)")
    fi
    return 0
}

show_usage() {
    cat <<EOF
Agent-Agnostic Coding Tools — Universal Installer

USAGE:
  ./install.sh [OPTIONS]

OPTIONS:
      --dry-run             Print everything this installer would change, then
                            exit 0 having touched NOTHING (not even the log).
                            Start here if you want to know the blast radius.
  -y, --yes                 Unattended: auto-approve system changes, never prompt.
                            Does NOT imply global agent scope or background
                            services — see the note below.
      --ci, --non-interactive
                            Unattended: never prompt (take safe defaults, DECLINE
                            optional system changes) AND downgrade missing-infra
                            gates (Docker / agent CLI / core deps) from fatal to
                            warnings, so a portability run completes with a summary.
      --global-agents       Configure your USER-LEVEL agent config, so the hooks,
                            MCP servers and slash commands also apply to bare
                            claude/copilot/opencode sessions in every project.
                            Default is wrapper scope: bare agents are untouched.
      --features=<tier>     Which tier to install, without asking:
                              harness        launcher, status line, health,
                                             LLM proxy + token measurement (no Docker)
                              learning       + LSL, online + UKB learning, viewer
                              learning-perf  + performance measurement
                              everything     + constraints + code graph
                            Also a profile name (\`coding-features profiles\`) or a
                            comma-separated feature list. Unattended default: harness.
      --clean               Full install: forget which steps already finished and
                            remove the node_modules folders the installer created.
                            Without it a re-run is incremental: steps that finished
                            cleanly and whose inputs (lockfiles, submodule commits,
                            Node major, selected features) did not change are
                            skipped, and the earlier answers are kept.
      --reconfigure         On a re-run, ask the install questions again (agent
                            scope, tier) instead of keeping the earlier answers.
      --history-host <host>[/<owner>]
                            The GitHub instance for your private history and
                            knowledge repos, e.g. github.com or
                            github.example.com/my-org. Asked when absent; an
                            unattended run without it leaves it unset.
      --redo <step>[,<step>]
                            Run these steps even if they are recorded as done,
                            e.g. --redo install_constraint_monitor.
  -h, --help                Show this help and exit.

ENVIRONMENT:
  CODING_INSTALL_FEATURES=<tier>   Same as --features.
  CI=true                          Same as --ci (auto-detected on CI runners).
  CODING_INSTALL_YES=1             Same as --yes.
  CODING_INSTALL_CI=1              Same as --ci.
  CODING_INSTALL_GLOBAL_AGENTS=1   Same as --global-agents.
  CODING_INSTALL_SYSTEM_SERVICES=1 Install the login-persistent LLM proxy service
                                   (launchd / systemd). Off by default.
  CODING_INSTALL_COPILOT_HOOKS=1   Enable copilot filesystem hooks. This CANNOT be
                                   scoped per launch, so it stays off even under
                                   --global-agents and must be asked for by name.
  CODING_HISTORY_HOST=<host>       Same as --history-host.
  CODING_OKB_CONSUMER_REPOS=a:b    Extra repos to receive the OKB pre-commit hook.
                                   Empty by default.

Default (no flags) is the interactive install: prompts work as before and
missing Docker / agent CLI / core dependencies abort with guidance.

WHY --yes DOES NOT IMPLY GLOBAL SCOPE: an unattended run must never silently
reconfigure how your agents behave outside this project, so agent scope and
background services invert the usual --yes semantics and require explicit
opt-in. See docs/install-scope-and-host-impact.md.
EOF
}

# parse_args — populate the unattended-mode globals from flags + environment.
# Unknown flags are warned-and-ignored (preserves the historically lenient
# behaviour; e.g. a stray --skip-hooks must never abort the root installer).
parse_args() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            -y|--yes)                    ASSUME_YES=true; NON_INTERACTIVE=true ;;
            --ci|--non-interactive)      NON_INTERACTIVE=true; CI_LITE=true ;;
            # --dry-run must be truly side-effect free, including the install
            # log: writing $CODING_REPO/install.log would contradict "nothing
            # was changed". Redirect it to a temp file for the duration.
            --dry-run)                   DRY_RUN=true; NON_INTERACTIVE=true
                                         INSTALL_LOG="${TMPDIR:-/tmp}/coding-install-dryrun.log" ;;
            --global-agents)             CODING_INSTALL_GLOBAL_AGENTS=1 ;;
            # Which parts of `coding` to install and run. A tier
            # (harness|learning|learning-perf|everything), another profile name
            # or a comma-separated feature list. Absent = ask interactively
            # (default harness); unattended default is harness.
            --features=*)                CODING_INSTALL_FEATURES="${1#*=}" ;;
            --scope=*)                   CODING_INSTALL_SCOPE="${1#*=}" ;;
            --scope)                     shift; CODING_INSTALL_SCOPE="${1:-}" ;;
            --history-host=*)            export CODING_HISTORY_HOST="${1#*=}" ;;
            --history-host)              shift; export CODING_HISTORY_HOST="${1:-}" ;;
            --features)                  shift; CODING_INSTALL_FEATURES="${1:-harness}" ;;
            -h|--help)                   show_usage; exit 0 ;;
            --skip-hooks)                : ;;  # accepted, no-op at root level
            # Re-runs are incremental: finished steps whose inputs did not
            # change are skipped, earlier answers are kept.
            --clean)                     INSTALL_CLEAN=true ;;
            --reconfigure)               INSTALL_RECONFIGURE=true ;;
            --redo=*)                    v="${1#*=}"; INSTALL_REDO="$INSTALL_REDO ${v//,/ }" ;;
            --redo)                      shift; v="${1:-}"; INSTALL_REDO="$INSTALL_REDO ${v//,/ }" ;;
            # Run by `coding update` (lib/install/update.mjs), never by hand:
            # build = dependencies/builds in a release folder, before the flip;
            # register = paths stored outside the tree, from releases/current,
            # after it. See run_update_phase.
            --update=build|--update=register)
                                         UPDATE_PHASE="${1#*=}"; NON_INTERACTIVE=true ;;
            # Fatal, never "ignored": an ignored typo used to fall through to a FULL
            # unattended install — test-coding.sh's "check-only" mode called
            # `install.sh --update-mcp-config` and reinstalled the machine.
            *)                           echo "install.sh: unknown option: $1" >&2
                                         echo "Run ./install.sh --help for the options." >&2
                                         exit 2 ;;
        esac
        shift
    done

    # Environment overrides (CI systems set CI=true).
    [[ "${CI:-}" == "true" ]] && { NON_INTERACTIVE=true; CI_LITE=true; }
    [[ -n "${CODING_INSTALL_YES:-}" ]] && { ASSUME_YES=true; NON_INTERACTIVE=true; }
    [[ -n "${CODING_INSTALL_CI:-}" ]] && { NON_INTERACTIVE=true; CI_LITE=true; }
    # CODING_INSTALL_FEATURES is honoured whether it came from the flag above or
    # from the environment, so a CI matrix can set it once for the whole job.
    CODING_INSTALL_FEATURES="${CODING_INSTALL_FEATURES:-}"
    CODING_INSTALL_SCOPE="${CODING_INSTALL_SCOPE:-}"

    # No controlling TTY on stdin → force non-interactive so `read` under
    # `set -e` can never abort on EOF (the failure mode of piped/CI runs).
    [[ -t 0 ]] || NON_INTERACTIVE=true

    if [[ "$NON_INTERACTIVE" == "true" ]]; then
        info "Running non-interactively (assume_yes=$ASSUME_YES, ci_lite=$CI_LITE)"
    fi
}

# read_or_default VAR DEFAULT PROMPT...
# Interactive behaviour is byte-identical to a bare `read -r -p` (the user's
# input, including empty, is preserved). Only NON_INTERACTIVE or an EOF on stdin
# substitutes DEFAULT — so no prompt can abort an unattended run under `set -e`.
read_or_default() {
    local __var="$1" __def="$2"; shift 2
    if [[ "$NON_INTERACTIVE" == "true" ]]; then
        printf -v "$__var" '%s' "$__def"
        return 0
    fi
    local __reply
    read -r -p "$*" __reply || __reply="$__def"
    printf -v "$__var" '%s' "$__reply"
}

# ─────────────────────────────────────────────────────────────────────────────
# The one question that decides host impact.
#
# DEFAULT IS "wrapper" (no). Note this deliberately INVERTS the semantics of
# confirm_system_change(), where --yes auto-approves: an unattended run must
# never silently reconfigure the user's global agent setup. Choosing global
# non-interactively requires the explicit CODING_INSTALL_GLOBAL_AGENTS=1 or
# --global-agents.
# ─────────────────────────────────────────────────────────────────────────────
# ─────────────────────────────────────────────────────────────────────────────
# WHICH PARTS TO INSTALL
#
# The second question that shapes the install: one of four tiers, each a
# superset of the last (harness → learning → learning-perf → everything). The
# default is harness, never `full` — that is the developer profile and carries
# lsl-redirect. A re-run offers the current selection as the default, so an
# existing user pressing Enter gets no change at all.
#
# Writes ~/.coding/features.yaml. Everything downstream (this script's own skip
# logic, bin/coding, the service starter, the container entrypoint, the hooks,
# the status line, the dashboard) reads the same resolver, so this one answer
# decides the whole shape of the install.
#
# See docs/architecture/features.md.
# ─────────────────────────────────────────────────────────────────────────────
# ─────────────────────────────────────────────────────────────────────────────
# WHICH TENANT OWNS THIS MACHINE'S KNOWLEDGE
#
# Writes ~/.coding/scope. Nothing wrote it before, even though the resolver's
# docstring claimed this installer did — so every install resolved the inert
# placeholder `default`, and every knowledge-writing path then had to either
# refuse or invent a tenant. The code now refuses (lib/scope requireScope), which
# only works if the question actually gets asked.
#
# A SEPARATE QUESTION FROM CODING_TEAM, deliberately. CODING_TEAM is a
# per-observation node attribute; this is a per-machine property that also names
# the data root (~/.coding/data/<scope>/). Conflating them is the trap lib/scope
# exists to prevent.
#
# THE DEFAULT IS EMPTY, NEVER `coding`. An installer that defaults to this repo's
# own tenant is the original bug with extra steps — and worse once the consent
# manifest claims the user chose it.
# ─────────────────────────────────────────────────────────────────────────────
ask_install_scope() {
    local scope_file="$HOME/.coding/scope"

    # Never overwrite. Unlike features.yaml this is not just a preference: the
    # scope names the data root, so rewriting it MOVES the knowledge base and
    # session history, orphaning everything under the old name. Changing it is a
    # migration, not a re-install.
    if [[ -s "$scope_file" ]]; then
        local current
        current="$("$CODING_REPO/bin/coding-data-home" --scope 2>/dev/null || echo '?')"
        info "Install scope already set: $current ($scope_file)"
        info "  To change it (this MOVES your knowledge base):"
        info "    node $CODING_REPO/scripts/migrate-data-home.mjs --help"
        return 0
    fi

    local choice="${CODING_INSTALL_SCOPE:-}"

    # An exported CODING_SCOPE is a reasonable suggestion but not an answer:
    # persisting it means a later launcher resolves the same tenant without the
    # environment variable being set.
    local suggestion="${choice:-${CODING_SCOPE:-}}"
    if [[ "$suggestion" == "default" ]]; then suggestion=""; fi

    if [[ -z "$choice" && "$NON_INTERACTIVE" != "true" ]]; then
        echo ""
        echo -e "${PURPLE}────────────────────────────────────────────────────────────────────${NC}"
        echo -e "${PURPLE}  WHICH TENANT OWNS THIS MACHINE'S KNOWLEDGE?${NC}"
        echo -e "${PURPLE}────────────────────────────────────────────────────────────────────${NC}"
        echo ""
        echo "  This names the knowledge base this machine writes to, and the"
        echo "  directory it lives in: ~/.coding/data/<scope>/"
        echo ""
        echo "  Use your team id — e.g. raas, resi, ui — or 'coding' if you work"
        echo "  on the coding tools repo itself."
        echo ""
        echo "  Leave it blank to decide later. The stack still installs and runs;"
        echo "  paths that WRITE knowledge will refuse until it is set, rather than"
        echo "  tagging your work with a tenant nobody owns."
        echo ""
        read_or_default choice "$suggestion" "  Scope${suggestion:+ [$suggestion]}: "
    fi
    choice="${choice:-$suggestion}"
    # Trim, so a stray space does not become part of a directory name.
    choice="$(printf '%s' "$choice" | tr -d '[:space:]')"

    if [[ -z "$choice" ]]; then
        warning "No install scope set — knowledge-writing paths will refuse until one exists"
        info "  Set it later with: echo <team-id> > ~/.coding/scope"
        INSTALLATION_WARNINGS+=("No install scope set (echo <team-id> > ~/.coding/scope)")
        return 0
    fi

    # Validate by RUNNING the resolver, not by a second copy of SCOPE_RE in bash.
    # --require-scope also rejects the literal `default`, which a bash regex here
    # would have to know about separately.
    if ! CODING_SCOPE="$choice" "$CODING_REPO/bin/coding-data-home" --require-scope >/dev/null 2>&1; then
        warning "'$choice' is not usable as a scope"
        CODING_SCOPE="$choice" "$CODING_REPO/bin/coding-data-home" --require-scope 2>&1 | sed 's/^/    /' || true
        INSTALLATION_WARNINGS+=("Install scope '$choice' rejected; none was written")
        return 0
    fi

    mkdir -p "$HOME/.coding"
    # The comment line is safe: readScopeFile skips blank and '#' lines.
    printf '# Written by install.sh on %s\n%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$choice" > "$scope_file"
    success "Install scope set to '$choice' ($scope_file)"
    info "  Your knowledge base: $("$CODING_REPO/bin/coding-data-home" 2>/dev/null || echo '~/.coding/data/'"$choice")"
}

# ─────────────────────────────────────────────────────────────────────────────
# WHERE PRIVATE HISTORY AND KNOWLEDGE REPOS GO
#
# coding keeps a private <project>-history (and, when shared, <project>-knowledge)
# repo per project. Which GitHub instance those belong on is the user's call:
# someone logged in to both github.com and an Enterprise host used to get the
# Enterprise one without a question. Recorded as `host:` in ~/.coding/repos.yaml
# (lib/history/repo-link.mjs), which is what every later suggestion reads.
#
# Asked on every tier: changing the tier later needs no re-install, so an install
# that starts without session logging would otherwise never be asked. Nothing is
# created here, and repos already linked keep their remote.
# ─────────────────────────────────────────────────────────────────────────────
ask_private_repo_host() {
    local link="$CODING_REPO/lib/history/repo-link.mjs"
    local choice="${CODING_HISTORY_HOST:-}" current=""
    current="$(env -u CODING_HISTORY_HOST node "$link" private-host 2>/dev/null || true)"

    if [[ -z "$choice" && -n "$current" ]]; then
        if [[ "$NON_INTERACTIVE" == "true" || ( "$INSTALL_RERUN" == "true" && "$INSTALL_RECONFIGURE" != "true" ) ]]; then
            info "Private history and knowledge repos: $current (change it with --reconfigure)"
            return 0
        fi
    fi
    if [[ -z "$choice" && "$NON_INTERACTIVE" == "true" ]]; then
        warning "No GitHub instance chosen for private history and knowledge repos"
        info "  Choose one with --history-host=<host>, or: node $link private-host <host>"
        INSTALLATION_WARNINGS+=("No GitHub instance chosen for private repos (--history-host=<host>)")
        return 0
    fi

    if [[ -n "$choice" ]]; then
        if ! choice="$(node "$link" private-host "$choice")"; then
            INSTALLATION_WARNINGS+=("'${CODING_HISTORY_HOST:-}' is not a git host; none was recorded")
            return 0
        fi
        success "Private history and knowledge repos go to $choice"
        return 0
    fi

    local accounts suggestion="$current" host user n=0
    accounts="$(node "$link" accounts 2>/dev/null || true)"
    echo ""
    echo -e "${PURPLE}────────────────────────────────────────────────────────────────────${NC}"
    echo -e "${PURPLE}  WHERE SHOULD YOUR PRIVATE REPOSITORIES GO?${NC}"
    echo -e "${PURPLE}────────────────────────────────────────────────────────────────────${NC}"
    echo ""
    echo "  coding can back up what it learns in each of your projects: session"
    echo "  history and knowledge. Each project gets a private repository of its"
    echo "  own, on the GitHub instance you name here (used from the learning"
    echo "  tier up). Transcripts hold prompts and code, so pick an instance"
    echo "  that may store them."
    echo ""
    if [[ -n "$accounts" ]]; then
        echo "  You are logged in to:"
        while read -r host user; do
            n=$((n + 1))
            echo "    $n) $host/$user"
            # Private by nature: an Enterprise login is the better suggestion.
            if [[ -z "$current" && "$host" != "github.com" && -z "$suggestion" ]]; then suggestion="$host/$user"; fi
        done <<< "$accounts"
        if [[ -z "$suggestion" ]]; then read -r host user <<< "$accounts"; suggestion="$host/$user"; fi
        echo ""
    fi
    suggestion="${suggestion:-github.com}"
    echo "  Enter a number, or a host such as github.com or github.example.com;"
    echo "  add /<owner> for an organisation. 'skip' decides later."
    echo ""

    local reply="" recorded="" tries=0
    while [[ -z "$recorded" && $tries -lt 3 ]]; do
        tries=$((tries + 1))
        read_or_default reply "skip" "  GitHub instance [$suggestion]: "
        reply="$(printf '%s' "${reply:-$suggestion}" | tr -d '[:space:]')"
        if [[ "$reply" == "skip" ]]; then break; fi
        if [[ "$reply" =~ ^[0-9]+$ ]]; then
            reply="$(printf '%s\n' "$accounts" | awk -v n="$reply" 'NR == n && NF == 2 { print $1 "/" $2 }')"
            if [[ -z "$reply" ]]; then echo "  No such number."; continue; fi
        fi
        # The owner is gh's login there; without one, only the user knows it.
        if [[ "$reply" != */* ]] && ! grep -q "^$reply " <<< "$accounts"; then
            local owner=""
            read_or_default owner "" "  Your account or organisation on $reply: "
            owner="$(printf '%s' "$owner" | tr -d '[:space:]')"
            if [[ -n "$owner" ]]; then reply="$reply/$owner"; fi
        fi
        recorded="$(node "$link" private-host "$reply")" || recorded=""
    done

    if [[ -z "$recorded" ]]; then
        warning "No GitHub instance chosen for private history and knowledge repos"
        info "  Choose one later: ./install.sh --reconfigure, or node $link private-host <host>"
        INSTALLATION_WARNINGS+=("No GitHub instance chosen for private repos (./install.sh --reconfigure)")
        return 0
    fi
    success "Private history and knowledge repos go to $recorded"
    if ! grep -q "^${recorded%%/*} " <<< "$accounts"; then
        info "  Log in so coding can create them for you: gh auth login --hostname ${recorded%%/*}"
    fi
}

ACTIVE_FEATURES=""          # space-separated ids, set by resolve_feature_selection
FEATURES_NEED_DOCKER="true" # conservative default until resolved

ask_feature_selection() {
    local choice="${CODING_INSTALL_FEATURES:-}"

    # `keep` — used by `coding-features repair` — means "a selection already
    # exists; do not touch it". Re-answering the question would overwrite an
    # explicit per-feature configuration with whatever profile name happened to
    # be passed, which is the opposite of repairing it.
    if [[ "$choice" == "keep" ]]; then
        resolve_feature_selection
        info "Keeping the existing feature selection: ${ACTIVE_FEATURES:-(none)}"
        return 0
    fi

    # An existing selection is also kept in an unattended run with nothing
    # specified, for the same reason: re-running the installer to pick up a
    # fix must not silently reset which parts of the system are installed.
    # An INTERACTIVE re-run asks again, offering the current selection as the
    # default, so changing tier is just re-running ./install.sh.
    local current=""
    if [[ -f "$HOME/.coding/features.yaml" ]]; then
        if [[ -z "$choice" && "$INSTALL_RERUN" == "true" && "$INSTALL_RECONFIGURE" != "true" ]]; then
            resolve_feature_selection
            info "Feature selection kept from the last install: ${ACTIVE_FEATURES:-(none)}"
            info "  Change it with --reconfigure, or: coding-features profile <name>"
            return 0
        fi
        if [[ -z "$choice" && "$NON_INTERACTIVE" == "true" ]]; then
            resolve_feature_selection
            info "Existing feature selection found — keeping it: ${ACTIVE_FEATURES:-(none)}"
            info "  Change it with: coding-features profile <name>"
            return 0
        fi
        current="$(node "$CODING_REPO/bin/coding-features" profile 2>/dev/null || true)"
        [[ -n "$current" && "$current" != "(none)" ]] || current="keep"
    fi

    if [[ -z "$choice" && "$NON_INTERACTIVE" != "true" ]]; then
        local default="${current:-harness}"
        echo ""
        echo -e "${PURPLE}────────────────────────────────────────────────────────────────────${NC}"
        echo -e "${PURPLE}  WHICH TIER DO YOU WANT?${NC}"
        echo -e "${PURPLE}────────────────────────────────────────────────────────────────────${NC}"
        echo ""
        echo "  1) harness        agent launcher, status line, health monitoring"
        echo "                    (coordinator + dashboard), LLM proxy + token measurement."
        echo "                    No Docker."
        echo "  2) learning       harness + session logging, online learning (observations,"
        echo "                    digests, insights), UKB batch learning, knowledge viewer."
        echo "                    Needs Docker."
        echo "  3) learning-perf  learning + performance measurement. Needs Docker."
        echo "  4) everything     learning-perf + constraints (guardrails) + code graph."
        echo "                    Needs Docker."
        echo ""
        if [[ "$current" == "keep" ]]; then
            echo "  Enter keeps your current per-feature selection."
        elif [[ -n "$current" ]]; then
            echo "  Current selection: $current (Enter keeps it)."
        fi
        echo "  Any of this can be changed later with \`coding-features\`, or in the"
        echo "  dashboard under Features. Nothing here is permanent."
        echo ""
        read_or_default choice "$default" "Choice [1-4, or a profile name] (default: $default): "
        case "$choice" in
            "") choice="$default" ;;
            1) choice="harness" ;;
            2) choice="learning" ;;
            3) choice="learning-perf" ;;
            4) choice="everything" ;;
        esac
        if [[ "$choice" == "keep" ]]; then
            resolve_feature_selection
            info "Keeping the existing feature selection: ${ACTIVE_FEATURES:-(none)}"
            return 0
        fi
    fi

    # Unattended with no selection anywhere: the smallest tier. It needs no
    # Docker, so it cannot fail on a machine without Docker Desktop — and an
    # absent features.yaml would resolve to all-on, which is the developer's
    # profile (lsl-redirect included), never right for anyone else.
    [[ -n "$choice" ]] || choice="harness"
    CODING_INSTALL_FEATURES="$choice"

    # Always written, `full` included: the file IS the record of the choice, and
    # skipping it for one value would leave an older selection in force.
    if [[ -x "$CODING_REPO/bin/coding-features" ]] && command -v node >/dev/null 2>&1; then
        mkdir -p "$HOME/.coding"
        if [[ "$choice" == *","* ]]; then
            # A comma-separated list: start from nothing, switch on what was named.
            {
                echo "# Written by install.sh --features=$choice"
                echo "profile: minimal"
                echo "features:"
                local f
                IFS=',' read -ra _feature_list <<< "$choice"
                for f in "${_feature_list[@]}"; do
                    echo "  ${f// /}: on"
                done
            } > "$HOME/.coding/features.yaml"
        else
            printf '# Written by install.sh --features=%s\nprofile: %s\n' "$choice" "$choice" \
                > "$HOME/.coding/features.yaml"
        fi

        # Validate immediately rather than at first launch. A typo'd profile
        # name written here would otherwise abort `coding --claude` days later,
        # with nothing pointing back at the install.
        if ! node "$CODING_REPO/bin/coding-features" status >/dev/null 2>&1; then
            warning "  '$choice' is not a valid feature selection — falling back to harness"
            printf '# Written by install.sh (fallback from invalid %s)\nprofile: harness\n' "$choice" \
                > "$HOME/.coding/features.yaml"
            CODING_INSTALL_FEATURES="harness"
            INSTALLATION_WARNINGS+=("Feature selection '$choice' was invalid; installed the harness tier instead")
        else
            success "  Feature selection: $choice"
        fi
    else
        # Fails OPEN like resolve_feature_selection: no resolver means no way to
        # record a tier, so install everything rather than silently skip steps.
        warning "  Cannot write a feature selection yet (node or bin/coding-features missing) — installing everything"
        CODING_INSTALL_FEATURES="full"
    fi

    resolve_feature_selection
}

# Resolve a selection for DISPLAY only, without writing anything.
#
# print_impact_manifest() runs before ask_feature_selection() — deliberately,
# since the manifest is the consent document and must precede the first
# mutation. But when --features was passed explicitly the answer is already
# known, and a manifest listing rows that will not happen is a worse consent
# document than one that is complete.
#
# CODING_FEATURE_PROFILE is the resolver's own env layer, so this reads the
# real resolution of that profile without creating a file --dry-run promised
# not to create.
preview_feature_selection() {
    local choice="${CODING_INSTALL_FEATURES:-}"
    [[ -n "$choice" && "$choice" != "keep" && "$choice" != *","* ]] || return 0
    [[ -x "$CODING_REPO/bin/coding-features" ]] || return 0
    command -v node >/dev/null 2>&1 || return 0

    local listed
    listed="$(CODING_FEATURE_PROFILE="$choice" node "$CODING_REPO/bin/coding-features" list 2>/dev/null | tr '\n' ' ')" || return 0
    [[ -n "$listed" ]] || return 0
    ACTIVE_FEATURES="$listed"
    _FEATURES_RESOLVED=true
}

# Populate ACTIVE_FEATURES / FEATURES_NEED_DOCKER from the resolver.
#
# Fails OPEN: if the resolver cannot run, every feature counts as enabled and
# the installer behaves exactly as it did before this existed. An installer that
# silently skipped steps because it could not read a config would be far worse
# than one that installs too much.
resolve_feature_selection() {
    ACTIVE_FEATURES=""
    FEATURES_NEED_DOCKER="true"

    if [[ -x "$CODING_REPO/bin/coding-features" ]] && command -v node >/dev/null 2>&1; then
        ACTIVE_FEATURES="$(node "$CODING_REPO/bin/coding-features" list 2>/dev/null | tr '\n' ' ')" || ACTIVE_FEATURES=""
        FEATURES_NEED_DOCKER="$(node -e '
            const { loadFeatures } = require(process.argv[1]);
            process.stdout.write(String(loadFeatures({force: true}).needsDocker));
        ' "$CODING_REPO/lib/features/resolve.cjs" 2>/dev/null)" || FEATURES_NEED_DOCKER="true"
    fi

    [[ -n "$ACTIVE_FEATURES" ]] || ACTIVE_FEATURES="lsl lsl-redirect observations knowledge codegraph constraints llm-proxy performance teams cluster health statusline"
    [[ -n "$FEATURES_NEED_DOCKER" ]] || FEATURES_NEED_DOCKER="true"
}

# Is a feature part of this install? Used to skip setup steps.
feature_on() {
    resolve_feature_selection_once
    case " $ACTIVE_FEATURES " in
        *" $1 "*) return 0 ;;
        *) return 1 ;;
    esac
}

_FEATURES_RESOLVED=false
resolve_feature_selection_once() {
    [[ "$_FEATURES_RESOLVED" == "true" ]] && return 0
    resolve_feature_selection
    _FEATURES_RESOLVED=true
}

# Skip an install step whose feature is off, and say so once.
#
# Named for what it protects rather than what it checks, so the call sites read
# as intent: `skip_unless_feature knowledge "Semantic analysis" || return 0`.
skip_unless_feature() {
    local feature="$1" what="$2"
    if feature_on "$feature"; then return 0; fi
    info "Skipping $what — feature '$feature' is not part of this install"
    return 1
}

ask_agent_scope() {
    # Explicit opt-in wins, interactive or not.
    if [[ "${CODING_INSTALL_GLOBAL_AGENTS:-0}" == "1" ]]; then
        CODING_AGENT_SCOPE="global"
        info "Agent scope: GLOBAL (explicitly requested)"
        set_env_var CODING_AGENT_SCOPE global
        return 0
    fi

    # An incremental re-run keeps the earlier answer; --reconfigure asks again.
    if [[ "$INSTALL_RERUN" == "true" && "$INSTALL_RECONFIGURE" != "true" ]]; then
        local kept
        kept="$(grep -m1 '^CODING_AGENT_SCOPE=' "$CODING_REPO/.env" 2>/dev/null | cut -d= -f2- || true)"
        if [[ "$kept" == "global" || "$kept" == "wrapper" ]]; then
            CODING_AGENT_SCOPE="$kept"
            info "Agent scope: $(echo "$kept" | tr '[:lower:]' '[:upper:]') (kept from the last install; --reconfigure to change)"
            return 0
        fi
    fi

    if [[ "$NON_INTERACTIVE" == "true" ]]; then
        # An unattended RE-run keeps the scope this machine already chose. Forcing
        # wrapper here made cleanup_stale_global_artifacts remove a global
        # install's commands, hooks and plugins — a repair run (test-coding.sh)
        # silently stripped the developer's bare-agent setup.
        local recorded
        recorded="$(grep -m1 '^CODING_AGENT_SCOPE=' "$CODING_REPO/.env" 2>/dev/null | cut -d= -f2- || true)"
        if [[ "$recorded" == "global" ]]; then
            CODING_AGENT_SCOPE="global"
            info "Agent scope: GLOBAL (kept from .env — this machine chose it earlier)"
            return 0
        fi
        CODING_AGENT_SCOPE="wrapper"
        info "Agent scope: WRAPPER-SCOPED (default for unattended runs)"
        info "  Global agent configs are NOT modified. Re-run with --global-agents to opt in."
        set_env_var CODING_AGENT_SCOPE wrapper
        return 0
    fi

    echo ""
    echo -e "${CYAN}Observe agents launched WITHOUT the 'coding' wrapper?${NC}"
    echo ""
    echo "  Session logging and knowledge injection always work for agents you"
    echo "  start via 'coding'. Extending that to bare 'claude' / 'copilot' /"
    echo "  'opencode' requires editing their GLOBAL config files, which changes"
    echo "  their behaviour in every project on this machine."
    echo ""
    echo -e "  ${GREEN}n${NC} (default) — wrapper-scoped. Nothing outside this repo is configured."
    echo "                 Bare agents behave exactly as they do today."
    echo -e "  ${YELLOW}y${NC}           — also write hooks/MCP into ~/.claude, ~/.config/opencode."
    echo "                 Reversible with ./uninstall.sh."
    echo ""
    local reply
    read_or_default reply "n" "$(echo -e "${CYAN}Observe bare agent sessions too? [y/N]: ${NC}")"
    case "$reply" in
        [Yy]*)
            CODING_AGENT_SCOPE="global"
            info "Agent scope: GLOBAL — bare agent sessions will be observed"
            ;;
        *)
            CODING_AGENT_SCOPE="wrapper"
            success "Agent scope: WRAPPER-SCOPED — your global agent configs stay untouched"
            ;;
    esac
    set_env_var CODING_AGENT_SCOPE "$CODING_AGENT_SCOPE"
}

# ─────────────────────────────────────────────────────────────────────────────
# Migration: global → wrapper.
#
# Choosing wrapper scope stops us WRITING global config, but it does not undo
# what an earlier global-mode install already wrote. Those artifacts are still
# live, so bare agents would remain affected and the user's choice would be
# quietly untrue. Detect the leftovers and offer to remove them.
#
# Everything here is surgical: only entries naming THIS repo or our own known
# filenames are touched. The user's own hooks, plugins and commands are left
# exactly as they are.
# ─────────────────────────────────────────────────────────────────────────────
cleanup_stale_global_artifacts() {
    [[ "$CODING_AGENT_SCOPE" == "wrapper" ]] || return 0

    local found=()

    # 1. Slash commands previously copied into the global dir.
    local cmd_leftovers=()
    if [[ -d "$HOME/.claude/commands" && -d "$CODING_REPO/.claude/commands" ]]; then
        local f base
        for f in "$CODING_REPO/.claude/commands"/*.md; do
            [[ -f "$f" ]] || continue
            base="$(basename "$f")"
            [[ -f "$HOME/.claude/commands/$base" ]] && cmd_leftovers+=("$base")
        done
        [[ ${#cmd_leftovers[@]} -gt 0 ]] && found+=("~/.claude/commands: ${#cmd_leftovers[@]} command(s) from this repo")
    fi

    # 2. Our hooks inside the user's global Claude settings.
    local hooks_present=false
    if [[ -f "$HOME/.claude/settings.json" ]] && grep -q "$CODING_REPO" "$HOME/.claude/settings.json" 2>/dev/null; then
        hooks_present=true
        found+=("~/.claude/settings.json: hooks pointing at this repo")
    fi

    # 3. OpenCode plugins copied under $HOME.
    local oc_leftovers=()
    local p
    for p in compaction-guard knowledge-injection; do
        [[ -f "$HOME/.opencode/plugins/$p.js" ]] && oc_leftovers+=("$p.js")
    done
    [[ ${#oc_leftovers[@]} -gt 0 ]] && found+=("~/.opencode/plugins: ${#oc_leftovers[@]} plugin(s)")

    if [[ ${#found[@]} -eq 0 ]]; then
        return 0
    fi

    echo ""
    warning "This machine still carries GLOBAL agent configuration from an earlier install:"
    local item
    for item in "${found[@]}"; do echo "    • $item"; done
    echo ""
    info "You chose wrapper-scoped, so these are the reason bare agents would still"
    info "be affected. Removing them completes the switch. Your own hooks, plugins"
    info "and commands are not touched."
    echo ""

    local reply
    read_or_default reply "y" "$(echo -e "${CYAN}Remove this project's global leftovers? [Y/n]: ${NC}")"
    case "$reply" in
        [Nn]*)
            warning "Left in place — bare agents will still load this project's config"
            INSTALLATION_WARNINGS+=("Stale global agent config left in place (wrapper scope chosen)")
            return 0
            ;;
    esac

    # Remove only the command files that came from this repo.
    local base
    for base in "${cmd_leftovers[@]:-}"; do
        [[ -n "$base" ]] || continue
        rm -f "$HOME/.claude/commands/$base" && info "  removed ~/.claude/commands/$base"
    done
    rmdir "$HOME/.claude/commands" 2>/dev/null || true

    # Strip only hook entries whose command names this repo.
    if [[ "$hooks_present" == "true" ]]; then
        local settings="$HOME/.claude/settings.json"
        if [[ ! -f "$settings.coding-orig" ]]; then
            cp "$settings" "$settings.coding-orig"
            info "  saved a one-time original: $settings.coding-orig"
        fi
        if node -e '
            const fs = require("fs");
            const [file, repo] = process.argv.slice(1);
            const s = JSON.parse(fs.readFileSync(file, "utf8"));
            let removed = 0;
            for (const ev of Object.keys(s.hooks || {})) {
                const before = s.hooks[ev].length;
                s.hooks[ev] = s.hooks[ev].filter(
                    (e) => !(e.hooks || []).some((h) => (h.command || "").includes(repo)),
                );
                removed += before - s.hooks[ev].length;
                if (s.hooks[ev].length === 0) delete s.hooks[ev];
            }
            if (s.hooks && Object.keys(s.hooks).length === 0) delete s.hooks;
            fs.writeFileSync(file, JSON.stringify(s, null, 2) + "\n");
            process.stderr.write(`removed ${removed} hook entr${removed === 1 ? "y" : "ies"}\n`);
        ' "$settings" "$CODING_REPO" 2>&1 | while read -r l; do info "  $l"; done; then
            :
        else
            warning "  could not edit $settings — remove the hooks naming $CODING_REPO by hand"
        fi
    fi

    # OpenCode plugins: delete the files and drop their entries from the config.
    for p in "${oc_leftovers[@]:-}"; do
        [[ -n "$p" ]] || continue
        rm -f "$HOME/.opencode/plugins/$p" && info "  removed ~/.opencode/plugins/$p"
    done
    rmdir "$HOME/.opencode/plugins" 2>/dev/null || true
    local oc_json="$HOME/.config/opencode/opencode.json"
    if [[ -f "$oc_json" ]] && grep -q "$CODING_REPO\|compaction-guard\|knowledge-injection" "$oc_json" 2>/dev/null; then
        node -e '
            const fs = require("fs");
            const [file, repo] = process.argv.slice(1);
            const c = JSON.parse(fs.readFileSync(file, "utf8"));
            if (Array.isArray(c.plugin)) {
                const before = c.plugin.length;
                c.plugin = c.plugin.filter(
                    (p) => !String(p).includes(repo)
                        && !String(p).includes("compaction-guard")
                        && !String(p).includes("knowledge-injection"),
                );
                if (c.plugin.length === 0) delete c.plugin;
                if (before !== (c.plugin || []).length) {
                    fs.writeFileSync(file, JSON.stringify(c, null, 2) + "\n");
                    process.stderr.write("dropped plugin entries from opencode.json\n");
                }
            }
        ' "$oc_json" "$CODING_REPO" 2>&1 | while read -r l; do info "  $l"; done || true
    fi

    success "Global leftovers removed — bare agents now behave as they did before this project"
}

write_activate_script() {
    cat > "$CODING_REPO/.activate" << EOF
#!/bin/bash
# Activate Agent-Agnostic Coding Tools environment
export CODING_REPO="$CODING_REPO"
export PATH="$CODING_REPO/bin:\$PATH"
echo "✅ Agent-Agnostic Coding Tools environment activated!"
echo "Command 'coding' is now available."
echo ""
echo "Usage:"
echo "  coding           # Use best available agent"
echo "  coding --copilot # Force CoPilot"
echo "  coding --claude  # Force Claude Code"
EOF
    chmod +x "$CODING_REPO/.activate"
}

# ── coding update phases ────────────────────────────────────────────────────
# `coding update` re-runs only what a NEW release needs, in two halves split by
# the flip of ~/.coding/releases/current (docs/architecture/release-layout.md):
#
#   build     run as <releases>/<ver>/install.sh BEFORE the flip. Only steps that
#             write inside this tree (npm installs, builds). Nothing outside the
#             tree changes, so a failure needs no undo — the old release runs on.
#   register  run as <releases>/current/install.sh AFTER the flip. CODING_REPO is
#             then the `current` path (this script keeps the logical pwd), so
#             every path the steps store — MCP config, agent settings, hooks,
#             daemons, .activate — names `current`, never a version folder.
#
# Left out on purpose — one-time machine setup the first install did, steps that
# prompt, and steps that are destructive unattended: cleanup_stale_global_
# artifacts (deletes by default under NI), setup_api_admin_keys (reads stdin
# even with --yes), setup_history_repo (the learning checkout is carried over),
# plantuml/gsd-browser/docs toolchain/local LLM, the LLM proxy (its own repo),
# shell rc and ~/bin (they already name `current`), guard enrolment.
run_update_phase() {
    is_release_tree || error_exit "--update=$UPDATE_PHASE runs inside a release folder (no release.json in $CODING_REPO)"
    info "coding update: $UPDATE_PHASE phase in $CODING_REPO"
    CODING_INSTALL_FEATURES=keep
    ask_agent_scope           # reads the carried .env; NI never prompts
    ask_feature_selection     # keep: the existing ~/.coding/features.yaml
    case "$UPDATE_PHASE" in
        build)
            configure_proxy_for_install
            preflight_network
            check_dependencies
            run_step install_node_dependencies
            run_step install_semantic_analysis
            run_step install_constraint_monitor
            run_step install_system_health_dashboard
            run_step install_align_review_page
            install_graphify
            create_example_configs
            run_step verify_host_embeddings
            ;;
        register)
            setup_mcp_config
            run_step install_compaction_guard
            run_step install_knowledge_injection
            run_step install_copilot_file_hooks
            install_skills
            create_project_local_settings
            run_step install_feature_daemons
            run_step install_constraint_monitor_hooks
            write_activate_script
            ;;
    esac
    install_exit_status
}

main() {
    parse_args "$@"
    if [[ -n "${UPDATE_PHASE:-}" ]]; then
        INSTALL_LOG="$CODING_REPO/install-update.log"
        detect_platform
        detect_sandbox_mode
        run_update_phase
        return
    fi
    echo -e "${PURPLE}🚀 Agent-Agnostic Coding Tools - Universal Installer${NC}"
    echo -e "${PURPLE}=====================================================${NC}"
    echo ""

    # Initialize log
    # `|| true`: this is the FIRST write to the log, and on a root-owned or
    # read-only checkout it failed under `set -e` and killed the install with a
    # bare "Permission denied". log() below handles the fallback properly.
    echo "Installation started at $(date)" > "$INSTALL_LOG" 2>/dev/null || true
    log "Platform: $(uname -s)"
    log "Coding repo: $CODING_REPO"

    # Detect platform
    detect_platform
    info "Detected platform: $PLATFORM"
    info "Shell config file: $SHELL_RC"

    # Detect if sandbox mode should be used
    detect_sandbox_mode
    if [[ "$SANDBOX_MODE" == "true" ]]; then
        log "Running in SANDBOX MODE"
    fi

    # Disclose everything BEFORE the first mutation. --dry-run stops here, so
    # the manifest is also a way to inspect the installer without running it.
    #
    # When --features named a profile, resolve it first (read-only) so the
    # manifest lists only what will actually happen.
    preview_feature_selection
    print_impact_manifest
    if [[ "$DRY_RUN" == "true" ]]; then
        success "Dry run — nothing was changed."
        info "Re-run without --dry-run to install."
        exit 0
    fi

    # Incremental by default; --clean starts from nothing.
    if [[ "$INSTALL_CLEAN" == "true" ]]; then
        install_clean_state
    elif install_is_rerun; then
        INSTALL_RERUN=true
        info "Re-run: steps that finished before and whose inputs did not change are skipped"
        info "  (--clean for a full install, --reconfigure to answer the questions again)"
    fi

    # The single question that decides host impact (default: wrapper-scoped).
    ask_agent_scope

    # The second question: which tier to install (default: harness).
    # Runs BEFORE any install step, so the skips below act on the answer.
    ask_feature_selection

    # Choosing wrapper does not undo what an earlier global install wrote, so
    # offer to remove those leftovers — otherwise the choice is quietly untrue.
    cleanup_stale_global_artifacts

    # Network FIRST. Everything below this line may hit the network, and the
    # heaviest step (install_node_dependencies -> native postinstalls fetching
    # from github.com) is the one that fails hardest without a proxy. Detecting
    # the network after that step — as this script used to — is useless.
    configure_proxy_for_install
    preflight_network

    # Run installation steps
    check_dependencies
    run_step detect_agents
    ask_install_scope
    ask_private_repo_host
    retire_coding_team_export
    setup_history_repo
    run_step install_node_dependencies
    initialize_knowledge_databases
    install_plantuml
    install_gsd_browser
    install_docs_toolchain
    install_actionlint
    run_step setup_local_llm  # optional: a failure is a warning, never an abort
    setup_llm_cli_proxy  # HTTP bridge for claude/copilot CLI in Docker
    setup_claude_ctx_sweeper  # Windows-only scheduled task; a no-op elsewhere
    run_step install_semantic_analysis
    run_step install_constraint_monitor
    run_step install_system_health_dashboard
    run_step install_align_review_page
    install_graphify
    configure_docker_mode
    create_command_wrappers
    run_step setup_unified_launcher
    configure_shell_environment
    initialize_shared_memory
    create_example_configs
    setup_mcp_config
    run_step install_compaction_guard
    run_step install_knowledge_injection
    run_step install_copilot_file_hooks
    install_skills
    create_project_local_settings
    # AFTER every npm install: the last one prunes --no-save packages, so the
    # host-embeddings verdict is only true once nothing else will run npm.
    run_step verify_host_embeddings
    run_step install_feature_daemons  # after every npm step: the daemons run from node_modules
    run_step setup_guard_factors      # after the daemons: enrolment talks to the guard daemon
    run_step install_okb_snapshot_guard
    run_step install_constraint_monitor_hooks
    verify_installation
    setup_api_admin_keys

    # Create activation script for immediate use
    write_activate_script
    
    # Installation status report
    show_installation_status

    log "Installation completed"

    # Reflect real failures in the exit status. See install_exit_status().
    install_exit_status
}

# Show comprehensive installation status
show_installation_status() {
    echo ""
    echo -e "${PURPLE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"

    if [[ ${#INSTALLATION_FAILURES[@]} -eq 0 && ${#INSTALLATION_WARNINGS[@]} -eq 0 ]]; then
        echo -e "${GREEN}🎉 Installation completed successfully!${NC}"
    elif [[ ${#INSTALLATION_FAILURES[@]} -eq 0 ]]; then
        echo -e "${YELLOW}⚠️  Installation completed with warnings${NC}"
    else
        echo -e "${RED}❌ Installation completed with some failures${NC}"
    fi

    echo -e "${PURPLE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"

    if [[ ${#INSTALL_SKIPPED_STEPS[@]} -gt 0 ]]; then
        echo -e "\n${BLUE}↻ Unchanged since the last install, skipped:${NC} ${INSTALL_SKIPPED_STEPS[*]}"
        echo -e "  ${CYAN}Force one with --redo <step>, everything with --clean.${NC}"
    fi

    # Show skipped system changes (important safety info)
    if [[ ${#SKIPPED_SYSTEM_DEPS[@]} -gt 0 ]]; then
        echo -e "\n${BLUE}ℹ️  Skipped system changes (at your request):${NC}"
        for skipped in "${SKIPPED_SYSTEM_DEPS[@]}"; do
            echo -e "  ${BLUE}•${NC} $skipped"
        done
        echo -e "  ${CYAN}These can be installed manually later if needed.${NC}"
    fi

    # Show warnings
    if [[ ${#INSTALLATION_WARNINGS[@]} -gt 0 ]]; then
        echo -e "\n${YELLOW}⚠️  Warnings:${NC}"
        for warning in "${INSTALLATION_WARNINGS[@]}"; do
            echo -e "  ${YELLOW}•${NC} $warning"
        done
    fi

    # Show failures
    if [[ ${#INSTALLATION_FAILURES[@]} -gt 0 ]]; then
        echo -e "\n${RED}❌ Failures:${NC}"
        for failure in "${INSTALLATION_FAILURES[@]}"; do
            echo -e "  ${RED}•${NC} $failure"
        done
        echo ""
        echo -e "${RED}⚠️  IMPORTANT: Some components failed to install!${NC}"
        echo -e "${RED}   The system may not work fully until these issues are resolved.${NC}"
        if [[ "$INSIDE_CN" == true && "$PROXY_WORKING" == false ]]; then
            echo -e "${YELLOW}   Hint: External repository access is blocked. Try:${NC}"
            echo -e "${YELLOW}   1. Configure your proxy settings${NC}"
            echo -e "${YELLOW}   2. Run installer from outside corporate network${NC}"
        fi
    fi

    echo ""
    echo -e "${CYAN}📋 Next steps:${NC}"
    echo -e "   ${CYAN}⚡ To start using commands immediately:${NC} source .activate"

    if [[ ${#INSTALLATION_FAILURES[@]} -eq 0 ]]; then
        echo ""
        echo -e "${GREEN}Happy knowledge capturing! 🧠${NC}"
    fi
}

# Install compaction-guard plugin to prevent "Bad Request" during OpenCode compaction.
# When sessions grow too large (many tool calls, base64 images, large outputs),
# the compaction request itself can exceed API proxy limits. This plugin truncates
# old tool outputs and enriches compaction prompts to keep payloads manageable.
# Also configures compaction.reserved=40000 in opencode.json to trigger compaction earlier.
install_compaction_guard() {
    # Writes ~/.opencode/plugins/ and ~/.config/opencode/opencode.json, so it
    # would load in EVERY opencode session. In wrapper mode bin/coding supplies
    # the plugin through OPENCODE_CONFIG_CONTENT instead (config/agents/opencode.sh).
    require_global_scope "OpenCode compaction-guard plugin (global ~/.opencode)" || return 0

    echo -e "\n${CYAN}🛡️  Installing OpenCode compaction-guard plugin...${NC}"

    local OPENCODE_HOME="$HOME/.opencode"
    local OPENCODE_CONFIG="$HOME/.config/opencode"
    local PLUGIN_SRC="$CODING_REPO/plugins/opencode/compaction-guard.js"
    local PLUGIN_DST="$OPENCODE_HOME/plugins/compaction-guard.js"

    # --- 1. Install the plugin file ---
    if [[ ! -f "$PLUGIN_SRC" ]]; then
        warning "compaction-guard.js not found at $PLUGIN_SRC -- skipping plugin install"
        INSTALLATION_WARNINGS+=("Compaction guard: plugin source not found")
        return 1
    fi

    mkdir -p "$OPENCODE_HOME/plugins"
    cp "$PLUGIN_SRC" "$PLUGIN_DST"
    success "Installed compaction-guard plugin → $PLUGIN_DST"

    # --- 2. Ensure @opencode-ai/plugin SDK is available (needed for type hints) ---
    if [[ -d "$OPENCODE_HOME/node_modules/@opencode-ai/plugin" ]]; then
        info "@opencode-ai/plugin SDK already present"
    else
        info "Installing @opencode-ai/plugin SDK in $OPENCODE_HOME..."
        (cd "$OPENCODE_HOME" && npm install @opencode-ai/plugin@latest 2>>"$INSTALL_LOG") \
            && success "@opencode-ai/plugin SDK installed" \
            || warning "@opencode-ai/plugin SDK install failed (plugin may still work)"
    fi

    # --- 3. Update opencode.json with compaction settings and plugin registration ---
    local OPENCODE_JSON="$OPENCODE_CONFIG/opencode.json"
    if [[ -f "$OPENCODE_JSON" ]]; then
        if command -v jq &> /dev/null; then
            local TMP_JSON
            local needs_update=false

            # 3a. Add compaction settings if missing
            if jq -e '.compaction' "$OPENCODE_JSON" > /dev/null 2>&1; then
                info "compaction settings already present in opencode.json -- skipping"
            else
                info "Adding compaction settings to opencode.json..."
                TMP_JSON=$(mktemp)
                jq '. + {"compaction": {"auto": true, "prune": true, "reserved": 40000}}' "$OPENCODE_JSON" > "$TMP_JSON" \
                    && mv "$TMP_JSON" "$OPENCODE_JSON" \
                    && success "Added compaction.reserved=40000 to opencode.json" \
                    || { warning "Failed to update opencode.json"; rm -f "$TMP_JSON"; }
            fi

            # 3b. Register plugin in opencode.json so OpenCode actually loads it
            local PLUGIN_PATH="$PLUGIN_DST"
            if jq -e '.plugin' "$OPENCODE_JSON" > /dev/null 2>&1; then
                # plugin key exists -- check if our path is already in the array
                if jq -e --arg p "$PLUGIN_PATH" '.plugin | map(select(. == $p)) | length > 0' "$OPENCODE_JSON" > /dev/null 2>&1; then
                    info "compaction-guard already registered in opencode.json plugin array"
                else
                    info "Adding compaction-guard to existing plugin array..."
                    TMP_JSON=$(mktemp)
                    jq --arg p "$PLUGIN_PATH" '.plugin += [$p]' "$OPENCODE_JSON" > "$TMP_JSON" \
                        && mv "$TMP_JSON" "$OPENCODE_JSON" \
                        && success "Added compaction-guard to plugin array in opencode.json" \
                        || { warning "Failed to update opencode.json plugin array"; rm -f "$TMP_JSON"; }
                fi
            else
                info "Adding plugin array with compaction-guard to opencode.json..."
                TMP_JSON=$(mktemp)
                jq --arg p "$PLUGIN_PATH" '. + {"plugin": [$p]}' "$OPENCODE_JSON" > "$TMP_JSON" \
                    && mv "$TMP_JSON" "$OPENCODE_JSON" \
                    && success "Registered compaction-guard plugin in opencode.json" \
                    || { warning "Failed to add plugin array to opencode.json"; rm -f "$TMP_JSON"; }
            fi
        else
            warning "jq not available -- cannot update opencode.json automatically"
            info "Manually add to $OPENCODE_JSON:"
            info '  "compaction": {"auto": true, "prune": true, "reserved": 40000}'
            info "  \"plugin\": [\"$PLUGIN_DST\"]"
        fi
    else
        info "opencode.json not found at $OPENCODE_JSON -- skipping compaction config"
        info "(OpenCode will use defaults; create the file to customize compaction)"
    fi

    success "Compaction-guard installation complete"
}

# Install the knowledge-injection plugin — per-prompt KB injection for OpenCode,
# mirroring the Claude Code UserPromptSubmit hook. Makes OpenCode runs carry the
# ~1000-token retrieved-knowledge block (Working Memory + semantic Insights/Digests/
# Entities/Observations), so the model uses it AND the Performance-tab "Retrieved
# Knowledge" modal populates for OpenCode runs (previously always empty for them).
install_knowledge_injection() {
    # Same reasoning as install_compaction_guard: global ~/.opencode write,
    # replaced per-launch by OPENCODE_CONFIG_CONTENT in wrapper mode.
    require_global_scope "OpenCode knowledge-injection plugin (global ~/.opencode)" || return 0

    echo -e "\n${CYAN}🧠 Installing OpenCode knowledge-injection plugin...${NC}"

    local OPENCODE_HOME="$HOME/.opencode"
    local OPENCODE_JSON="$HOME/.config/opencode/opencode.json"
    local PLUGIN_SRC="$CODING_REPO/plugins/opencode/knowledge-injection.js"
    local PLUGIN_DST="$OPENCODE_HOME/plugins/knowledge-injection.js"

    if [[ ! -f "$PLUGIN_SRC" ]]; then
        warning "knowledge-injection.js not found at $PLUGIN_SRC -- skipping plugin install"
        INSTALLATION_WARNINGS+=("Knowledge injection: plugin source not found")
        return 1
    fi

    mkdir -p "$OPENCODE_HOME/plugins"
    cp "$PLUGIN_SRC" "$PLUGIN_DST"
    success "Installed knowledge-injection plugin → $PLUGIN_DST"

    # Register in the opencode.json plugin array (append — must not clobber the
    # compaction-guard entry install_compaction_guard added just before us).
    # OpenCode also auto-loads ~/.opencode/plugins/*.js, so this is belt-and-suspenders.
    if [[ -f "$OPENCODE_JSON" ]] && command -v jq &> /dev/null; then
        local TMP_JSON
        if jq -e '.plugin' "$OPENCODE_JSON" > /dev/null 2>&1; then
            if jq -e --arg p "$PLUGIN_DST" '.plugin | map(select(. == $p)) | length > 0' "$OPENCODE_JSON" > /dev/null 2>&1; then
                info "knowledge-injection already registered in opencode.json plugin array"
            else
                TMP_JSON=$(mktemp)
                jq --arg p "$PLUGIN_DST" '.plugin += [$p]' "$OPENCODE_JSON" > "$TMP_JSON" \
                    && mv "$TMP_JSON" "$OPENCODE_JSON" \
                    && success "Added knowledge-injection to plugin array in opencode.json" \
                    || { warning "Failed to update opencode.json plugin array"; rm -f "$TMP_JSON"; }
            fi
        else
            TMP_JSON=$(mktemp)
            jq --arg p "$PLUGIN_DST" '. + {"plugin": [$p]}' "$OPENCODE_JSON" > "$TMP_JSON" \
                && mv "$TMP_JSON" "$OPENCODE_JSON" \
                && success "Registered knowledge-injection plugin in opencode.json" \
                || { warning "Failed to add plugin array to opencode.json"; rm -f "$TMP_JSON"; }
        fi
    fi

    success "Knowledge-injection installation complete"
}

# Enable Copilot CLI filesystem hooks so the repo's .github/hooks/hooks.json bridge
# actually fires. Copilot gates these behind TWO settings that are OFF by default —
# without both, the entire copilot integration (KB injection via postToolUse
# additionalContext, constraint monitoring, observation capture) stays dormant and
# no live test would catch it (the contract test only checks hooks.json schema):
#   1. enableFileHooks: true   (user settings — ~/.copilot/settings.json)
#   2. the repo folder in trustedFolders (~/.copilot/config.json)
# Both edits are idempotent and fail-open (node — copilot ships node; jq can't parse
# the JSONC config.json). Per-avenue KB injection still honors CODING_KNOWLEDGE_INJECTION=0.
install_copilot_file_hooks() {
    # THIS ONE IS A SEPARATE OPT-IN, off even in global scope.
    #
    # `copilot` has no per-launch equivalent for enableFileHooks: there is no
    # flag and no config-dir env var (only --additional-mcp-config is
    # session-scoped). So unlike claude and opencode, this capability CANNOT be
    # made wrapper-scoped — it is inherently global, and switching it on lets a
    # repo's own .github/hooks/hooks.json fire in ANY of the user's repositories.
    #
    # It therefore needs its own explicit consent, not merely "global scope".
    # With it off, copilot under `coding` still gets MCP and transcript capture;
    # only the postToolUse knowledge-injection path is dormant.
    if [[ "${CODING_INSTALL_COPILOT_HOOKS:-0}" != "1" ]]; then
        info "Skipping Copilot filesystem hooks (opt in with CODING_INSTALL_COPILOT_HOOKS=1)"
        info "  Why separate: copilot has no per-launch hook switch, so this is"
        info "  unavoidably global — it would let repo hooks fire in all your repos."
        log "SKIP: copilot file hooks (not opted in)"
        return 0
    fi

    echo -e "\n${CYAN}🪝  Enabling Copilot CLI filesystem hooks...${NC}"
    local SETTINGS="$HOME/.copilot/settings.json"
    local CONFIG="$HOME/.copilot/config.json"

    if ! command -v node &> /dev/null; then
        warning "node not found — cannot enable copilot file hooks automatically"
        info "Manually: set \"enableFileHooks\": true in $SETTINGS and add \"$CODING_REPO\" to trustedFolders in $CONFIG"
        return 1
    fi

    # 1. enableFileHooks in the clean-JSON user settings file.
    CODING_SETTINGS="$SETTINGS" node -e '
      const fs=require("fs"); const p=process.env.CODING_SETTINGS; let d={};
      try { d=JSON.parse(fs.readFileSync(p,"utf8")); } catch {}
      d.enableFileHooks=true;
      fs.mkdirSync(require("path").dirname(p),{recursive:true});
      fs.writeFileSync(p, JSON.stringify(d,null,2));
    ' 2>>"$INSTALL_LOG" && success "Set enableFileHooks: true in ~/.copilot/settings.json" \
      || warning "Failed to update ~/.copilot/settings.json"

    # 2. Trust the repo folder in the JSONC-format config.json (strip // comments to parse).
    if [[ -f "$CONFIG" ]]; then
        CODING_CONFIG="$CONFIG" CODING_TRUST="$CODING_REPO" node -e '
          const fs=require("fs"); const p=process.env.CODING_CONFIG;
          let raw=""; try { raw=fs.readFileSync(p,"utf8"); } catch {}
          const nc=raw.split("\n").filter(l=>!l.trim().startsWith("//")).join("\n");
          let d={}; try { d=JSON.parse(nc); } catch {}
          d.trustedFolders=Array.isArray(d.trustedFolders)?d.trustedFolders:[];
          if(!d.trustedFolders.includes(process.env.CODING_TRUST)) d.trustedFolders.push(process.env.CODING_TRUST);
          fs.writeFileSync(p, JSON.stringify(d,null,2));
        ' 2>>"$INSTALL_LOG" && success "Trusted $CODING_REPO in ~/.copilot/config.json" \
          || warning "Failed to update ~/.copilot/config.json trustedFolders"
    else
        info "~/.copilot/config.json not found — copilot will create it + prompt for folder trust on first run"
    fi

    success "Copilot filesystem hooks enabled (KB injection via postToolUse is live)"
}

# Install skills to all supported agents (Claude global, Copilot, OpenCode)
# Adding a skill: drop .md into .claude/commands/ → this function handles the rest.
install_skills() {
    echo -e "\n${CYAN}📝 Installing skills to all agents...${NC}"

    if [[ -x "$CODING_REPO/scripts/generate-agent-instructions.sh" ]]; then
        "$CODING_REPO/scripts/generate-agent-instructions.sh" "$CODING_REPO" "$CODING_REPO"
        success "Skills synced to Claude (global), Copilot, and OpenCode"
    else
        warning "scripts/generate-agent-instructions.sh not found or not executable"
    fi
}

# Create project-local settings for the coding repo itself
create_project_local_settings() {
    echo -e "\n${CYAN}📝 Creating Project-Local Settings...${NC}"

    local project_settings_dir="$CODING_REPO/.claude"
    local project_settings_file="$project_settings_dir/settings.local.json"

    # Create .claude directory if needed
    mkdir -p "$project_settings_dir"

    # Create settings.local.json with platform-specific paths
    cat > "$project_settings_file" << 'EOF'
{
  "permissions": {
    "allow": [
      "Bash(npm run api:*)",
      "Bash(TRANSCRIPT_DEBUG=true node scripts/enhanced-transcript-monitor.js --test)",
      "Bash(node:*)",
      "Bash(plantuml:*)",
      "Bash(bin/coding:*)",
      "Bash(cp:*)",
      "Bash(cat:*)",
      "Bash(timeout:*)",
      "Bash(watch:*)",
      "Bash(find:*)",
      "Bash(CODING_REPO=CODING_REPO_PLACEHOLDER node CODING_REPO_PLACEHOLDER/scripts/combined-status-line.js)",
      "Bash(kill:*)",
      "Bash(pkill:*)",
      "Bash(grep:*)",
      "Bash(lsof:*)",
      "Bash(curl:*)",
      "Bash(PORT=3030 npm run dev)",
      "Bash(constraints:*)",
      "Bash(npm start)",
      "Bash(git rm:*)",
      "Bash(npm run:*)",
      "Bash(chmod:*)",
      "Bash(./test-individual-constraints.sh:*)",
      "Bash(docker stop:*)",
      "Bash(docker rm:*)",
      "Bash(docker-compose up:*)",
      "Bash(docker logs:*)",
      "Bash(docker restart:*)",
      "Bash(PORT=3031 npm run api)",
      "Bash(git checkout:*)",
      "Bash(xargs kill:*)",
      "mcp__mcp-git-ingest__git_directory_structure",
      "mcp__mcp-git-ingest__git_read_important_files",
      "WebSearch",
      "Bash(git remote get-url:*)",
      "Bash(basename:*)",
      "Bash(PORT=3030 npm run dashboard)",
      "Bash(sort:*)",
      "Bash(awk:*)",
      "Bash(PORT=3031 node src/dashboard-server.js)",
      "Bash(jq:*)",
      "Bash(npm install:*)",
      "Read(//USER_HOME_PLACEHOLDER/.claude/**)",
      "WebFetch(domain:console.groq.com)",
      "Read(//private/tmp/**)",
      "Bash(./collect-test-results.js)",
      "WebFetch(domain:github.com)",
      "Bash(ps:*)",
      "Bash(git submodule:*)",
      "Bash(git config:*)",
      "Bash(git restore:*)",
      "Bash(git diff:*)",
      "Bash(xargs -I {} git restore --source=HEAD {})",
      "WebFetch(domain:claude.ai)",
      "Bash(semantic:*)",
      "Bash(for coll in ontology-coding ontology-raas ontology-resi ontology-agentic ontology-ui)",
      "Bash(do echo -n \"$coll: \")",
      "Bash(done)",
      "Bash(npm test:*)",
      "Bash(docker info:*)",
      "Bash(SYSTEM_HEALTH_API_PORT=3033 pnpm api:*)",
      "Bash(git add:*)",
      "Bash(git commit:*)",
      "Bash(rm:*)",
      "Bash(npm view:*)",
      "Bash(while read name)",
      "Bash(do [ ! -f \"docs/presentation/images/$name.png\" ])",
      "Bash(echo:*)",
      "Bash(git fetch:*)"
    ],
    "deny": [],
    "ask": []
  }
}
EOF
    # NOTE: hooks are NOT set here. The constraint hook is registered by
    # scripts/build-claude-runtime-config.mjs (feature-gated); a second copy
    # here ran the guard twice per tool call and ignored `constraints off`.
    # NOTE: statusLine is NOT set here — tmux provides the status bar for all
    # coding sessions. See tmux-session-wrapper.sh and status-line-fast.cjs.

    # Replace placeholders with actual paths
    sed -i.bak "s|CODING_REPO_PLACEHOLDER|$CODING_REPO|g" "$project_settings_file"
    sed -i.bak "s|USER_HOME_PLACEHOLDER|$HOME|g" "$project_settings_file"
    rm -f "$project_settings_file.bak"

    success "Created .claude/settings.local.json with platform-specific paths"
}

# Install OKB snapshot guard pre-commit hooks
# Prevents .data/ files from being accidentally committed with unrelated changes.
# Only allows .data/ commits when OKB_SNAPSHOT=1 is explicitly set.
install_okb_snapshot_guard() {
    skip_unless_feature knowledge "the OKB snapshot guard" || return 0
    echo -e "\n${CYAN}Installing OKB snapshot guard hooks...${NC}"

    local hook_template="$CODING_REPO/scripts/hooks/pre-commit-okb-guard.sh"
    if [[ ! -f "$hook_template" ]]; then
        warning "OKB pre-commit hook template not found at $hook_template"
        return 1
    fi

    # Install in coding repo itself: the dispatcher, which runs the guard from
    # whichever checkout is committing (scripts/hooks/pre-commit-dispatch.sh
    # says why a copy of the guard went wrong across branches and worktrees).
    local coding_hook="$CODING_REPO/.git/hooks/pre-commit"
    local dispatcher="$CODING_REPO/scripts/hooks/pre-commit-dispatch.sh"
    if [[ -d "$CODING_REPO/.git/hooks" ]]; then
        # Preserve an existing hook once before overwriting it. This used to be a
        # bare `cp`, so anyone with their own pre-commit hook lost it silently on
        # every install — and had no way to get it back. One of ours (the
        # dispatcher, or the guard copy earlier installs made) is not theirs.
        if [[ -f "$coding_hook" ]] && ! cmp -s "$coding_hook" "$dispatcher" \
            && ! grep -qE "keep knowledge-base content out of a code commit|OKB BASELINE GUARD" "$coding_hook"; then
            if [[ ! -f "$coding_hook.coding-orig" ]]; then
                cp "$coding_hook" "$coding_hook.coding-orig"
                info "Existing pre-commit hook preserved as pre-commit.coding-orig"
            fi
        fi
        cp "$dispatcher" "$coding_hook"
        chmod +x "$coding_hook"
        success "OKB snapshot guard installed in coding repo"
    fi

    # Install in consumer repos that have OKB as a submodule.
    #
    # This list used to be hardcoded to "$HOME/Agentic/_work/rapid-automations" —
    # one developer's machine baked into an installer everyone runs, writing a
    # git hook into an unrelated repository. It is now opt-in and empty by
    # default: set CODING_OKB_CONSUMER_REPOS to a colon-separated list of repo
    # paths if you actually want this.
    local consumer_repos=()
    if [[ -n "${CODING_OKB_CONSUMER_REPOS:-}" ]]; then
        IFS=':' read -r -a consumer_repos <<< "$CODING_OKB_CONSUMER_REPOS"
    fi
    local repo
    for repo in "${consumer_repos[@]:-}"; do
        [[ -n "$repo" ]] || continue
        local submodule_hooks_dir="$repo/.git/modules/integrations/operational-knowledge-management/hooks"
        if [[ -d "$submodule_hooks_dir" ]]; then
            # Preserve whatever was there before we overwrite it.
            if [[ -f "$submodule_hooks_dir/pre-commit" && ! -f "$submodule_hooks_dir/pre-commit.coding-orig" ]]; then
                cp "$submodule_hooks_dir/pre-commit" "$submodule_hooks_dir/pre-commit.coding-orig"
            fi
            cp "$hook_template" "$submodule_hooks_dir/pre-commit"
            chmod +x "$submodule_hooks_dir/pre-commit"
            success "OKB snapshot guard installed in $(basename "$repo") OKB submodule"
        else
            warning "CODING_OKB_CONSUMER_REPOS: no OKB submodule hooks dir in $repo — skipped"
        fi
    done
}

# Install constraint monitor hooks and LSL logging hooks
install_constraint_monitor_hooks() {
    # ~/.claude/settings.json hooks fire for EVERY claude session in every
    # project — this is the single biggest "did installing this change my setup?"
    # surface. In wrapper mode bin/coding derives a settings file containing
    # these hooks and passes it with --settings per launch, so the user's own
    # ~/.claude/settings.json is never read-modify-written.
    require_global_scope "global Claude hooks (~/.claude/settings.json)" || return 0

    echo -e "\n${CYAN}🔗 Installing Hooks (Constraints + LSL)...${NC}"

    # SANDBOX MODE: Skip global hooks installation
    if [[ "$SANDBOX_MODE" == "true" ]]; then
        warning "SANDBOX MODE: Skipping global hooks installation (~/.claude/settings.json)"
        info "Hooks will NOT be active in sandbox mode"
        info "To use hooks, install from the primary coding installation"
        return 0
    fi

    # NODE.JS HEALTH CHECK: Verify Node.js works before installing hooks
    # This prevents broken hooks from crashing Claude if Node.js has library issues
    # (e.g., Homebrew simdjson/libuv version mismatch)
    info "Verifying Node.js health before hook installation..."
    local node_test_output
    if ! node_test_output=$(node -e "console.log('ok')" 2>&1); then
        echo ""
        echo -e "${RED}╔══════════════════════════════════════════════════════════════════════╗${NC}"
        echo -e "${RED}║                                                                      ║${NC}"
        echo -e "${RED}║              ⚠️  NODE.JS HEALTH CHECK FAILED ⚠️                       ║${NC}"
        echo -e "${RED}║                                                                      ║${NC}"
        echo -e "${RED}╚══════════════════════════════════════════════════════════════════════╝${NC}"
        echo ""
        echo -e "${YELLOW}Node.js failed to execute. This is often caused by Homebrew library${NC}"
        echo -e "${YELLOW}version mismatches (e.g., simdjson, libuv).${NC}"
        echo ""
        echo -e "${CYAN}Error output:${NC}"
        # Same SIGPIPE guard as the health-check path above.
        echo "$node_test_output" | head -5 || true
        echo ""
        echo -e "${CYAN}Common causes and fixes:${NC}"
        echo -e "  ${GREEN}1.${NC} Library mismatch after Homebrew update - try: brew upgrade"
        echo -e "  ${GREEN}2.${NC} Use nvm for isolated Node management: nvm install --lts && nvm use --lts"
        echo -e "  ${GREEN}3.${NC} Check if libsimdjson needs linking: brew link simdjson"
        echo ""
        echo -e "${RED}IMPORTANT:${NC} This installer will NOT attempt to fix your Node installation."
        echo ""
        warning "SKIPPING hook installation to prevent Claude from crashing"
        warning "Please fix Node.js manually, then re-run: ./install.sh"
        INSTALLATION_WARNINGS+=("Hooks: Skipped - Node.js health check failed")
        return 1
    fi
    success "Node.js health check passed"

    # Delegated to build-claude-runtime-config.mjs, which owns "what does coding
    # need in Claude's settings" for BOTH scopes. It installs only the hooks
    # whose feature is on (PreToolUse → constraints, PostToolUse → lsl,
    # UserPromptSubmit → health + observations), strips the ones whose feature is off, merges
    # by script name so the user's own hooks survive, and writes nothing when
    # the result already matches disk.
    #
    # This used to be a jq merge of its own that added all three hooks
    # unconditionally, so a --global-agents install with constraints off still
    # ran the constraint check on every tool call in every project.
    #
    # Ordering note: this must run AFTER GSD is installed, since GSD is what
    # puts gsd-statusline.js in settings.json and the builder wraps it.
    # Re-running the installer, or launching via `coding`, repairs the order.
    local settings_file="$HOME/.claude/settings.json"
    mkdir -p "$HOME/.claude"
    # ONE-TIME original, which uninstall.sh knows about.
    if [[ -f "$settings_file" && ! -f "${settings_file}.coding-orig" ]]; then
        cp "$settings_file" "${settings_file}.coding-orig"
        info "Saved a one-time original: ${settings_file}.coding-orig"
    fi

    if CODING_REPO="$CODING_REPO" node "$CODING_REPO/scripts/build-claude-runtime-config.mjs" --install-global >>"$INSTALL_LOG" 2>&1; then
        success "Hooks asserted in ~/.claude/settings.json"
        feature_on constraints && info "  - PreToolUse: Constraint monitoring (blocks violations)"
        feature_on lsl && info "  - PostToolUse: LSL logging (captures interactions)"
        feature_on health && info "  - UserPromptSubmit: System health verification"
        feature_on observations && info "  - UserPromptSubmit: Knowledge injection (KB insights per prompt)"
        info "  - StatusLine: wrapped (context gauge shown once, in the tmux bar)"
    else
        warning "Failed to update ~/.claude/settings.json — see $INSTALL_LOG"
        INSTALLATION_WARNINGS+=("Hooks: global settings not written")
        return 1
    fi
}

# Run main function — only when executed directly, so the script can be sourced
# (e.g. by tests / CI) to exercise individual functions without installing.
if [[ "$SCRIPT_EXECUTED" == "true" ]]; then
    main "$@"
fi
