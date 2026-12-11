# shellcheck shell=bash
# Prerequisites checked BEFORE the install changes anything: the Node version,
# a C/C++ build toolchain, and Docker when a selected feature needs it.
#
# Each check reports, and where the platform allows it OFFERS to fix what is
# missing (through confirm_system_change, so --yes approves and --ci declines).
# What still blocks the install is collected in PREREQ_BLOCKERS and reported
# all at once by prereq_report, instead of the install stopping at the first
# missing tool and again, one re-run later, at the next.
#
# Sourced by install.sh. Expects PLATFORM, CI_LITE, FEATURES_NEED_DOCKER and
# the info/success/warning/confirm_system_change helpers.

# Supported Node majors. 22 is the floor (the services image is node:22) and 24
# the newest LTS the native modules are tested on. A newer major usually works,
# but a native module without a prebuilt binary for it is compiled from
# source, which needs the toolchain below.
NODE_SUPPORTED_MIN=22
NODE_SUPPORTED_MAX=24
NODE_RECOMMENDED=24

PREREQ_BLOCKERS=()

prereq_pkg_manager() {
    local pm
    for pm in apt-get dnf yum pacman; do
        command -v "$pm" >/dev/null 2>&1 && { printf '%s\n' "$pm"; return 0; }
    done
    return 1
}

# Run a command as root, keeping the proxy the install configured (sudo drops
# the environment by default, and apt behind a proxy then hangs).
prereq_sudo() {
    if [[ "$(id -u)" -eq 0 ]]; then "$@"; return; fi
    local env=()
    [[ -n "${http_proxy:-}" ]]  && env+=("http_proxy=$http_proxy")
    [[ -n "${https_proxy:-}" ]] && env+=("https_proxy=$https_proxy")
    [[ -n "${HTTP_PROXY:-}" ]]  && env+=("HTTP_PROXY=$HTTP_PROXY")
    [[ -n "${HTTPS_PROXY:-}" ]] && env+=("HTTPS_PROXY=$HTTPS_PROXY")
    [[ -n "${no_proxy:-}" ]]    && env+=("no_proxy=$no_proxy")
    sudo env "${env[@]+"${env[@]}"}" "$@"
}

# $USER is not set in every shell (containers, some sudo/su paths); under
# `set -u` a bare $USER aborts the install.
prereq_user() { printf '%s\n' "${USER:-$(id -un 2>/dev/null || echo "$(id -u)")}"; }

prereq_node_major() { node -v 2>/dev/null | sed 's/^v//' | cut -d. -f1; }

# nvm is a shell function, not a binary: source it into this shell so that
# `nvm use` changes the node this install runs with.
prereq_load_nvm() {
    command -v nvm >/dev/null 2>&1 && return 0
    local dir="${NVM_DIR:-$HOME/.nvm}"
    [[ -s "$dir/nvm.sh" ]] || return 1
    local restore
    restore="$(set +o | grep -E 'errexit|nounset')"
    set +eu
    # shellcheck disable=SC1091
    . "$dir/nvm.sh" >/dev/null 2>&1
    eval "$restore"
    command -v nvm >/dev/null 2>&1
}

prereq_nvm() {
    local restore rc=0
    restore="$(set +o | grep -E 'errexit|nounset')"
    set +eu
    nvm "$@" || rc=$?
    eval "$restore"
    return $rc
}

prereq_node_version() {
    local major
    major="$(prereq_node_major)"
    [[ -n "$major" ]] || return 0
    if (( major >= NODE_SUPPORTED_MIN && major <= NODE_SUPPORTED_MAX )); then
        return 0
    fi

    if (( major < NODE_SUPPORTED_MIN )); then
        warning "Node.js $major is below the supported floor ($NODE_SUPPORTED_MIN LTS)"
        info "  → services run on node:22 in Docker; Node 18 and 20 are past end-of-life"
    else
        warning "Node.js $major is newer than the tested range ($NODE_SUPPORTED_MIN–$NODE_SUPPORTED_MAX LTS)"
        info "  → a native module with no prebuilt binary for Node $major is compiled"
        info "    from source, which needs make and a C++ compiler"
    fi

    if prereq_load_nvm; then
        if confirm_system_change \
            "Switch to Node $NODE_RECOMMENDED LTS with nvm (nvm install $NODE_RECOMMENDED; nvm alias default $NODE_RECOMMENDED)" \
            "Installs Node $NODE_RECOMMENDED next to Node $major and makes it the default for new shells. Node $major stays installed: 'nvm use $major' switches back."; then
            if prereq_nvm install "$NODE_RECOMMENDED" && prereq_nvm alias default "$NODE_RECOMMENDED" \
                && prereq_nvm use "$NODE_RECOMMENDED" >/dev/null; then
                hash -r
                success "Now on Node $(node -v) for this install and for new shells"
                return 0
            fi
            warning "nvm could not switch to Node $NODE_RECOMMENDED — continuing on Node $major"
        fi
    else
        info "  → switch with your Node manager, e.g.: nvm install $NODE_RECOMMENDED && nvm alias default $NODE_RECOMMENDED"
    fi
    INSTALLATION_WARNINGS+=("Node.js $major is outside the supported range $NODE_SUPPORTED_MIN–$NODE_SUPPORTED_MAX")
    return 0
}

prereq_has_cxx() {
    command -v c++ >/dev/null 2>&1 || command -v g++ >/dev/null 2>&1 || command -v clang++ >/dev/null 2>&1
}

# make + a C++ compiler: node-gyp needs both whenever a native module has no
# prebuilt binary for this Node/platform (fresh Ubuntu has neither).
prereq_build_tools() {
    local missing=()
    command -v make >/dev/null 2>&1 || missing+=("make")
    prereq_has_cxx || missing+=("a C++ compiler")
    if [[ ${#missing[@]} -eq 0 ]]; then
        success "Build tools present (make, C++ compiler)"
        return 0
    fi

    warning "Build tools missing: ${missing[*]}"
    info "  → needed to compile a native module when no prebuilt binary fits this Node version"

    local pm cmd=""
    case "$PLATFORM" in
        macos) cmd="xcode-select --install" ;;
        linux|wsl)
            pm="$(prereq_pkg_manager || true)"
            case "$pm" in
                apt-get) cmd="apt-get update && apt-get install -y build-essential" ;;
                dnf|yum) cmd="$pm groupinstall -y 'Development Tools'" ;;
                pacman)  cmd="pacman -S --needed --noconfirm base-devel" ;;
            esac ;;
    esac

    if [[ "$PLATFORM" == "macos" ]]; then
        info "  → install the Command Line Tools: xcode-select --install (opens a dialog), then re-run"
    elif [[ -n "$cmd" ]] && confirm_system_change "Install build tools: sudo $cmd" \
            "Installs the standard compiler toolchain from your distribution's repositories (needs sudo)."; then
        if prereq_sudo sh -c "$cmd"; then
            success "Build tools installed"
            return 0
        fi
        warning "Build tools installation failed"
    elif [[ -n "$cmd" ]]; then
        info "  → install manually: sudo $cmd"
    fi
    INSTALLATION_WARNINGS+=("Build tools missing (${missing[*]}): native modules need a prebuilt binary")
    SKIPPED_SYSTEM_DEPS+=("build-tools")
    return 0
}

# Docker Engine from the distribution (Ubuntu/Debian: docker.io + compose v2),
# the daemon started, and the user added to the docker group.
prereq_install_docker_engine() {
    local pm
    pm="$(prereq_pkg_manager || true)"
    if [[ "$pm" != "apt-get" ]]; then
        info "  → automatic install is offered on Debian/Ubuntu only; see https://docs.docker.com/engine/install/"
        return 1
    fi
    prereq_sudo sh -c 'apt-get update && { apt-get install -y docker.io docker-compose-v2 || apt-get install -y docker.io docker-compose-plugin; }' \
        || return 1
    if command -v systemctl >/dev/null 2>&1 && systemctl is-system-running >/dev/null 2>&1; then
        prereq_sudo systemctl enable --now docker || true
    else
        prereq_sudo service docker start || true   # WSL without systemd
    fi
    prereq_sudo usermod -aG docker "$(prereq_user)" || true
    return 0
}

prereq_docker() {
    resolve_feature_selection_once
    if [[ "$FEATURES_NEED_DOCKER" != "true" ]]; then
        return 0
    fi

    if ! command -v docker >/dev/null 2>&1; then
        warning "Docker is not installed — the selected features need it ($(_docker_features_label 2>/dev/null || echo 'knowledge, codegraph, constraints'))"
        case "$PLATFORM" in
            wsl)
                info "  Two ways to get Docker in WSL:"
                info "    a) Docker Desktop on Windows: Settings → Resources → WSL integration → enable this distro,"
                info "       then open a NEW terminal"
                info "    b) Docker Engine inside this distro (offered next)"
                ;;
            macos|windows)
                info "  → install Docker Desktop: https://www.docker.com/products/docker-desktop"
                ;;
        esac
        if [[ "$PLATFORM" == "wsl" || "$PLATFORM" == "linux" ]] && confirm_system_change \
            "Install Docker Engine (sudo apt-get install docker.io docker-compose-v2; start it; add $(prereq_user) to the docker group)" \
            "Installs Docker from your distribution's repositories and lets your user run it without sudo. Skip this if you use Docker Desktop's WSL integration."; then
            if prereq_install_docker_engine; then
                success "Docker Engine installed"
            else
                warning "Docker Engine installation failed"
            fi
        fi
        if ! command -v docker >/dev/null 2>&1; then
            PREREQ_BLOCKERS+=("Docker: not installed (needed by the selected features; or pick the harness tier, which needs no Docker)")
            return 0
        fi
    fi

    local err
    if err="$(docker info 2>&1 >/dev/null)"; then
        success "Docker is running"
        return 0
    fi

    # `id -nG $USER` reads the group database; `id -nG` the groups this shell
    # actually has. Membership granted a moment ago is only in the former until
    # a new login.
    if [[ "$err" == *"ermission denied"* ]]; then
        if id -nG "$(prereq_user)" 2>/dev/null | grep -qw docker && ! id -nG 2>/dev/null | grep -qw docker; then
            PREREQ_BLOCKERS+=("Docker: you were just added to the docker group, which only applies to new logins — open a new terminal (or run 'newgrp docker') and re-run")
        else
            PREREQ_BLOCKERS+=("Docker: permission denied on the Docker socket — run 'sudo usermod -aG docker $(prereq_user)', open a new terminal and re-run")
        fi
        return 0
    fi

    if [[ "$PLATFORM" == "wsl" || "$PLATFORM" == "linux" ]] && [[ "$err" == *"Cannot connect"* || "$err" == *"Is the docker daemon running"* ]] \
        && ! docker info --format '{{.OperatingSystem}}' 2>/dev/null | grep -q "Docker Desktop" \
        && confirm_system_change "Start the Docker daemon (sudo service docker start)" "Starts the Docker Engine service in this distro."; then
        prereq_sudo service docker start >/dev/null 2>&1 || true
        if docker info >/dev/null 2>&1; then
            success "Docker daemon started"
            return 0
        fi
    fi

    PREREQ_BLOCKERS+=("Docker: $(_docker_unreachable_message "$err" 2>/dev/null | head -1 || echo "$err")")
    return 0
}

# Everything that still blocks, in one list. --ci records instead of exiting.
prereq_report() {
    [[ ${#PREREQ_BLOCKERS[@]} -eq 0 ]] && return 0
    local b
    echo ""
    if [[ "$CI_LITE" == "true" ]]; then
        echo -e "${RED}These would stop a normal install (--ci: recorded, continuing):${NC}"
        for b in "${PREREQ_BLOCKERS[@]}"; do echo -e "  ${RED}•${NC} $b"; done
        for b in "${PREREQ_BLOCKERS[@]}"; do INSTALLATION_FAILURES+=("Prerequisite: $b"); done
        return 0
    fi
    echo -e "${RED}The install cannot continue until these are fixed:${NC}"
    for b in "${PREREQ_BLOCKERS[@]}"; do echo -e "  ${RED}•${NC} $b"; done
    echo ""
    info "Nothing heavy has run yet. After fixing the above, re-run install.sh:"
    info "  steps that already finished are skipped (use --clean for a full install)."
    exit 1
}
