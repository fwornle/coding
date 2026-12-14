# shellcheck shell=bash
# Incremental installs: remember which expensive install steps finished, and
# with which inputs, so a re-run skips what has not changed.
#
# Sourced by install.sh. Expects CODING_REPO and the info/success/warning
# helpers; everything else is defined here. No associative arrays: macOS ships
# bash 3.2.
#
# A step is skipped only when ALL of these hold:
#   - an earlier run recorded it as finished cleanly (exit 0, and it added no
#     warning or failure to the summary);
#   - its fingerprint is unchanged: the step's own code (`declare -f`), the
#     Node major, the selected features, and the content of its input files
#     (lockfiles) and git HEADs;
#   - everything it produces still exists (e.g. node_modules was not deleted).
# `--redo <step>` forces one step, `--clean` forgets everything.

INSTALL_CLEAN="${INSTALL_CLEAN:-false}"
INSTALL_REDO="${INSTALL_REDO:-}"            # space-separated step names
# shellcheck disable=SC2034  # read by install.sh (run_step, the summary)
INSTALL_SKIPPED_STEPS=()

# One state file per code root: a dev checkout and each release folder keep
# their own record. cksum is POSIX, so it exists everywhere install.sh runs.
install_state_file() {
    if [[ -n "${CODING_INSTALL_STATE_FILE:-}" ]]; then
        printf '%s\n' "$CODING_INSTALL_STATE_FILE"
        return
    fi
    local key
    key="$(printf '%s' "$CODING_REPO" | cksum | cut -d' ' -f1)"
    printf '%s\n' "$HOME/.coding/install-state/$key.tsv"
}

# What a step reads and what it leaves behind. Inputs: repo-relative files
# (content hashed; "missing" if absent) or git:<dir> (that checkout's HEAD).
# Outputs: repo-relative paths that must still exist for a skip.
# Steps not listed here are never skipped.
install_step_spec() {
    case "$1" in
        install_node_dependencies)
            STEP_INPUTS="package.json package-lock.json git:lib/km-core"
            STEP_OUTPUTS="node_modules" ;;
        install_semantic_analysis)
            STEP_INPUTS="git:integrations/semantic-analysis integrations/semantic-analysis/package-lock.json git:lib/km-core"
            STEP_OUTPUTS="integrations/semantic-analysis/node_modules" ;;
        install_constraint_monitor)
            STEP_INPUTS="git:integrations/constraint-monitor integrations/constraint-monitor/package-lock.json integrations/constraint-monitor/dashboard/package-lock.json"
            STEP_OUTPUTS="integrations/constraint-monitor/node_modules" ;;
        install_system_health_dashboard)
            STEP_INPUTS="git:integrations/system-health-dashboard integrations/system-health-dashboard/package-lock.json"
            STEP_OUTPUTS="integrations/system-health-dashboard/node_modules integrations/system-health-dashboard/dist/index.html" ;;
        install_align_review_page)
            STEP_INPUTS="integrations/unified-viewer/package-lock.json integrations/unified-viewer/align-ui/main.tsx integrations/unified-viewer/src/panels/ChangesPanel.tsx integrations/unified-viewer/src/api/ApiClient.ts"
            STEP_OUTPUTS="integrations/unified-viewer/dist-align/index.html" ;;
        *)  return 1 ;;
    esac
    return 0
}

# node_modules folders the installer creates; --clean removes exactly these.
install_managed_node_modules() {
    local d
    for d in . lib/km-core integrations/memory-visualizer integrations/semantic-analysis \
             integrations/constraint-monitor integrations/constraint-monitor/dashboard \
             integrations/system-health-dashboard integrations/unified-viewer; do
        [[ -d "$CODING_REPO/$d/node_modules" ]] && printf '%s\n' "$CODING_REPO/$d/node_modules"
    done
    return 0
}

_install_hash() { cksum | cut -d' ' -f1; }

install_step_fingerprint() {
    local fn="$1" part
    install_step_spec "$fn" || return 1
    {
        declare -f "$fn"
        printf 'node=%s\n' "$(node -v 2>/dev/null | sed 's/^v//' | cut -d. -f1)"
        printf 'features=%s\n' "${ACTIVE_FEATURES:-}"
        for part in $STEP_INPUTS; do
            case "$part" in
                git:*)
                    printf '%s=%s\n' "$part" \
                        "$(git -C "$CODING_REPO/${part#git:}" rev-parse HEAD 2>/dev/null || echo none)" ;;
                *)
                    if [[ -f "$CODING_REPO/$part" ]]; then
                        printf '%s=%s\n' "$part" "$(_install_hash < "$CODING_REPO/$part")"
                    else
                        printf '%s=missing\n' "$part"
                    fi ;;
            esac
        done
    } | _install_hash
}

_install_redo_requested() {
    local s
    for s in $INSTALL_REDO; do [[ "$s" == "$1" ]] && return 0; done
    return 1
}

# 0 = skip the step (recorded, unchanged, outputs present).
install_step_is_current() {
    local fn="$1" file fp out recorded
    [[ "$INSTALL_CLEAN" == "true" ]] && return 1
    _install_redo_requested "$fn" && return 1
    install_step_spec "$fn" || return 1
    for out in $STEP_OUTPUTS; do
        [[ -e "$CODING_REPO/$out" ]] || return 1
    done
    file="$(install_state_file)"
    [[ -f "$file" ]] || return 1
    fp="$(install_step_fingerprint "$fn")" || return 1
    recorded="$(awk -F'\t' -v s="$fn" '$1 == s { print $2 "\t" $3 }' "$file" | tail -1)"
    [[ "${recorded%%$'\t'*}" == "$fp" ]] || return 1
    # shellcheck disable=SC2034  # read by run_step in install.sh
    INSTALL_STEP_RECORDED_AT="${recorded#*$'\t'}"
    return 0
}

install_step_record() {
    local fn="$1" file fp tmp
    install_step_spec "$fn" || return 0
    fp="$(install_step_fingerprint "$fn")" || return 0
    file="$(install_state_file)"
    mkdir -p "$(dirname "$file")" 2>/dev/null || return 0
    tmp="$file.tmp.$$"
    {
        [[ -f "$file" ]] && awk -F'\t' -v s="$fn" '$1 != s' "$file"
        printf '%s\t%s\t%s\n' "$fn" "$fp" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    } > "$tmp" 2>/dev/null && mv "$tmp" "$file" 2>/dev/null || rm -f "$tmp"
    return 0
}

install_step_forget() {
    local file
    file="$(install_state_file)"
    [[ -f "$file" ]] || return 0
    awk -F'\t' -v s="$1" '$1 != s' "$file" > "$file.tmp.$$" && mv "$file.tmp.$$" "$file"
}

# True when an earlier install of this code root left a record: the run is a
# re-run, so its earlier answers stand unless --reconfigure or --clean.
install_is_rerun() {
    [[ "$INSTALL_CLEAN" == "true" ]] && return 1
    [[ -s "$(install_state_file)" ]]
}

# --clean: forget every recorded step and remove the node_modules folders the
# installer creates, so the run that follows is a full install.
install_clean_state() {
    local file dirs=() d
    file="$(install_state_file)"
    while IFS= read -r d; do [[ -n "$d" ]] && dirs+=("$d"); done < <(install_managed_node_modules)
    info "--clean: full install. This removes the install record and ${#dirs[@]} node_modules folder(s):"
    for d in "${dirs[@]+"${dirs[@]}"}"; do info "    ${d#"$CODING_REPO"/}"; done
    rm -f "$file"
    for d in "${dirs[@]+"${dirs[@]}"}"; do rm -rf "$d"; done
    success "Install record and node_modules removed"
}
