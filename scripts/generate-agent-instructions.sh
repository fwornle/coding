#!/bin/bash
# generate-agent-instructions.sh
#
# Single entry point for propagating skills to ALL supported coding agents.
#
# Adding a new skill:
#   1. Drop a .md file into .claude/commands/
#   2. Run: ./scripts/generate-agent-instructions.sh
#   That's it — the skill becomes available in Claude, Copilot, and OpenCode.
#
# What it does per agent:
#   Claude   → copies .claude/commands/*.md to ~/.claude/commands/ (global slash commands)
#   Copilot  → generates .github/copilot-instructions.md (CLAUDE.md + skill catalog)
#   OpenCode → appends "Available Skills" section to CLAUDE.md (idempotent)
#   Agent Skills (copilot, opencode, pi) → ~/.coding/agent-skills/<name>/SKILL.md,
#              linked into ~/.agents/skills in global scope (pi: per launch otherwise)
#
# Opting a project out of the skill catalogs:
#   Put the line  <!-- coding:no-skill-catalog -->  anywhere in its CLAUDE.md.
#   Both catalogs (CLAUDE.md and .github/copilot-instructions.md) are then left
#   out — and an existing CLAUDE.md section is removed — so a published repo
#   doesn't advertise skills that live in this private coding repo, not in it.
#   The skills themselves still reach agents launched via `coding`.
#
# Machine-specific paths (home dir, repo path, username) are replaced with
# portable placeholders in EVERY output — the copied slash commands, the copilot
# instructions, and the skills section. See sanitize_paths().
#
# Usage:
#   ./scripts/generate-agent-instructions.sh [project_dir] [coding_repo]
#
# Called by:
#   - install.sh         (install time)
#   - agent-common-setup (every launch via `coding --<agent>`)

set -euo pipefail

PROJECT_DIR="${1:-$(pwd)}"
CODING_REPO="${2:-${CODING_REPO:-$(cd "$(dirname "$0")/.." && pwd)}}"

COMMANDS_DIR="$CODING_REPO/.claude/commands"
CLAUDE_MD="$PROJECT_DIR/CLAUDE.md"
NO_CATALOG_MARKER="<!-- coding:no-skill-catalog -->"

# ──────────────────────────────────────────────────────────────────────────────
# Helpers
# ──────────────────────────────────────────────────────────────────────────────

log() { echo "[agent-instructions] $*" >&2; }

# Whether a CLAUDE.md wants the skill catalogs (see "Opting a project out" above)
skill_catalog_wanted() {
    local claude_md="$1"
    ! grep -qF -- "$NO_CATALOG_MARKER" "$claude_md" 2>/dev/null
}

# Replace machine-specific paths with portable placeholders
sanitize_paths() {
    local home_dir="$HOME"
    local username
    username=$(whoami)

    sed \
        -e "s|${CODING_REPO}|\$CODING_REPO|g" \
        -e "s|${home_dir}|~|g" \
        -e "s|/Users/${username}|~|g" \
        -e "s|/home/${username}|~|g"
}

# Extract multi-line description from YAML frontmatter (handles folded scalar >)
extract_description() {
    local file="$1"
    local in_fm=false in_desc=false desc=""

    while IFS= read -r line; do
        if [[ "$line" == "---" ]]; then
            if $in_fm; then break; fi
            in_fm=true
            continue
        fi
        if ! $in_fm; then continue; fi

        if [[ "$line" =~ ^description: ]]; then
            in_desc=true
            local val="${line#description:}"
            val="${val#"${val%%[![:space:]]*}"}"  # trim leading space
            if [[ "$val" != ">" && -n "$val" ]]; then
                desc="$val"
            fi
            continue
        fi

        if $in_desc; then
            if [[ "$line" =~ ^[a-zA-Z_-]+: ]]; then break; fi
            local trimmed="${line#"${line%%[![:space:]]*}"}"
            if [[ -n "$trimmed" ]]; then
                desc="${desc:+$desc }$trimmed"
            fi
        fi
    done < "$file"
    echo "$desc"
}

# Emit a markdown bullet list of all skills
# Usage: emit_skill_list [prefix]
#   prefix="/"  → "- **/playwright-cli** ..."
#   prefix=""   → "- **playwright-cli** ..."
emit_skill_list() {
    local prefix="${1:-}"
    for cmd_file in "$COMMANDS_DIR"/*.md; do
        [[ -f "$cmd_file" ]] || continue
        local name
        name=$(basename "$cmd_file" .md)
        local desc
        desc=$(extract_description "$cmd_file")
        if [[ -z "$desc" ]]; then
            # Use grep's own -m1 (stop after first match) instead of piping to
            # `head -1`: with `set -o pipefail`, head closing the pipe early
            # sends grep a SIGPIPE (exit 141), which — combined with `set -e` —
            # aborts the whole script when this is called as `desc=$(...)`.
            # The `|| true` covers the other half: a file with no matching line
            # exits 1, which would abort just as surely.
            desc=$(grep -m1 -v '^#\|^---\|^$' "$cmd_file" || true)
        fi
        echo "- **${prefix}${name}** (\`.claude/commands/$name.md\`): $desc"
    done
}

# The skills whose owning feature is on (lib/features/skills.cjs), space-separated.
# Empty when node is missing or the resolver fails: callers then take every skill
# (fails open — a launcher that cannot ask must not silently drop skills).
enabled_skill_names() {
    command -v node >/dev/null 2>&1 || return 0
    CODING_REPO="$CODING_REPO" node -e '
        const [repo, ...names] = process.argv.slice(1);
        const { isEnabled } = require(repo + "/lib/features/resolve.cjs");
        const { skillEnabled } = require(repo + "/lib/features/skills.cjs");
        process.stdout.write(names.filter((n) => skillEnabled(n, isEnabled)).join(" "));
    ' "$CODING_REPO" $(cd "$COMMANDS_DIR" && ls -1 *.md 2>/dev/null | sed 's/\.md$//') 2>/dev/null || true
}

# ──────────────────────────────────────────────────────────────────────────────
# 1. Claude: install slash commands globally
# ──────────────────────────────────────────────────────────────────────────────
install_claude_global() {
    # ~/.claude/commands/ is global: anything copied there becomes a slash
    # command for EVERY claude session in every project. A wrapper-scoped
    # install must not touch it — bin/coding passes the repo's commands via
    # --plugin-dir per launch instead, which also keeps them live rather than
    # letting stale copies accumulate in $HOME.
    #
    # Read the scope from .env so this script behaves correctly whether it is
    # invoked by install.sh or standalone at agent-launch time.
    local scope="${CODING_AGENT_SCOPE:-}"
    if [[ -z "$scope" && -f "$CODING_REPO/.env" ]]; then
        scope="$(grep -m1 '^CODING_AGENT_SCOPE=' "$CODING_REPO/.env" 2>/dev/null | cut -d= -f2- || true)"
    fi
    if [[ "${scope:-wrapper}" != "global" ]]; then
        log "Claude: skipping global ~/.claude/commands (wrapper-scoped install)"
        return 0
    fi

    local target="$HOME/.claude/commands"
    mkdir -p "$target"

    [[ -d "$COMMANDS_DIR" ]] || { log "No .claude/commands/ dir — skipping Claude global"; return 0; }

    # Sanitised, not copied. This header promises portable placeholders in all
    # generated output, and until now this path was the exception: a raw `cp` shipped
    # whatever absolute paths a skill happened to contain straight into the user's
    # GLOBAL ~/.claude/commands, where they apply in every project on every machine.
    # The copilot output has been going through sanitize_paths all along; this is the
    # same treatment for the one output that was missing it.
    #
    # Only skills whose owning feature is on (lib/features/skills.cjs): a
    # disabled feature's skill would only offer a command that fails. A copy
    # from an earlier, larger selection is removed for the same reason. No node
    # means no way to ask, so every skill is installed (fails open).
    local enabled_skills
    enabled_skills="$(enabled_skill_names)"
    local count=0 name
    for cmd_file in "$COMMANDS_DIR"/*.md; do
        [[ -f "$cmd_file" ]] || continue
        name="$(basename "$cmd_file" .md)"
        if [[ -n "$enabled_skills" && " $enabled_skills " != *" $name "* ]]; then
            rm -f "$target/$name.md"
            continue
        fi
        sanitize_paths < "$cmd_file" > "$target/$(basename "$cmd_file")"
        count=$((count + 1))
    done

    _CLAUDE_GLOBAL_INSTALLED=true
    log "Claude: installed $count skill(s) → $target"
}

# ──────────────────────────────────────────────────────────────────────────────
# 1b. Agent Skills (copilot, opencode, pi): <name>/SKILL.md
# ──────────────────────────────────────────────────────────────────────────────
# Copilot, OpenCode and pi load real skills from the Agent Skills locations
# (~/.agents/skills/<name>/SKILL.md); without this they only had the catalog
# line pointing at .claude/commands/<name>.md. Two steps:
#
#   tree   $AGENT_SKILLS_DIR/<name>/SKILL.md — every enabled skill, sanitised
#          like the Claude copies, rebuilt from scratch each run (so a disabled
#          or deleted skill disappears). Both scopes: in wrapper scope pi.sh
#          links it into pi's per-launch agent dir instead of $HOME.
#   links  GLOBAL SCOPE ONLY, like ~/.claude/commands: ~/.agents/skills/<name>
#          → the tree. An entry coding did not make (rapid-toolkit's or glass's
#          align, the user's own) is never replaced; a link of ours whose skill
#          is gone is removed.
AGENT_SKILLS_DIR="${CODING_AGENT_SKILLS_DIR:-$HOME/.coding/agent-skills}"

build_agent_skills_tree() {
    [[ -d "$COMMANDS_DIR" ]] || return 0
    local enabled_skills name tmp
    enabled_skills="$(enabled_skill_names)"
    mkdir -p "$(dirname "$AGENT_SKILLS_DIR")"
    tmp="$(mktemp -d "${AGENT_SKILLS_DIR%/}.XXXXXX")" || { log "Agent Skills: cannot write next to $AGENT_SKILLS_DIR — skipped"; return 0; }
    for cmd_file in "$COMMANDS_DIR"/*.md; do
        [[ -f "$cmd_file" ]] || continue
        name="$(basename "$cmd_file" .md)"
        [[ -n "$enabled_skills" && " $enabled_skills " != *" $name "* ]] && continue
        # Agent Skills needs name + description frontmatter; a command without it is not a skill.
        head -1 "$cmd_file" | grep -q '^---$' || continue
        mkdir -p "$tmp/$name"
        sanitize_paths < "$cmd_file" > "$tmp/$name/SKILL.md"
    done
    # The swap (remove the old tree, move the new one in) is two steps, so
    # concurrent syncs (several agents starting at once) take turns: otherwise
    # one removes a tree another is moving in ("Directory not empty"), or moves
    # its tree INTO the other's instead of replacing it. mkdir is the lock
    # (atomic, and portable where flock is not); a lock older than the wait is
    # from a killed sync and is taken over.
    local lock="${AGENT_SKILLS_DIR%/}.lock" waited=0
    until mkdir "$lock" 2>/dev/null; do
        if (( waited >= 100 )); then rm -rf "$lock"; waited=0; continue; fi
        sleep 0.1; waited=$((waited + 1))
    done
    rm -rf "$AGENT_SKILLS_DIR"
    mv "$tmp" "$AGENT_SKILLS_DIR"
    rmdir "$lock"
}

link_agent_skills_global() {
    local scope="${CODING_AGENT_SCOPE:-}"
    if [[ -z "$scope" && -f "$CODING_REPO/.env" ]]; then
        scope="$(grep -m1 '^CODING_AGENT_SCOPE=' "$CODING_REPO/.env" 2>/dev/null | cut -d= -f2- || true)"
    fi
    [[ "${scope:-wrapper}" == "global" ]] || return 0
    local target="$HOME/.agents/skills" linked=0 skipped="" dest name
    mkdir -p "$target"
    for dir in "$AGENT_SKILLS_DIR"/*/; do
        [[ -f "$dir/SKILL.md" ]] || continue
        name="$(basename "$dir")"; dest="$target/$name"
        if [[ -L "$dest" && "$(readlink "$dest")" == "$AGENT_SKILLS_DIR/$name" ]]; then linked=$((linked + 1)); continue; fi
        if [[ -e "$dest" || -L "$dest" ]]; then skipped+=" $name"; continue; fi
        ln -s "$AGENT_SKILLS_DIR/$name" "$dest" && linked=$((linked + 1))
    done
    # Our links whose skill left the tree (feature off, skill deleted).
    for dest in "$target"/*; do
        [[ -L "$dest" && "$(readlink "$dest")" == "$AGENT_SKILLS_DIR/"* && ! -e "$dest" ]] && rm -f "$dest"
    done
    local note=""
    [[ -n "$skipped" ]] && note="; left alone (not made by coding):$skipped"
    log "Agent Skills: $linked skill(s) → $target (copilot, opencode, pi)$note"
}

# ──────────────────────────────────────────────────────────────────────────────
# 2. Copilot: generate .github/copilot-instructions.md
# ──────────────────────────────────────────────────────────────────────────────
generate_copilot_instructions() {
    local target_dir="$1"
    local github_dir="$target_dir/.github"
    local output="$github_dir/copilot-instructions.md"

    mkdir -p "$github_dir"

    {
        cat <<'HEADER'
<!-- AUTO-GENERATED by scripts/generate-agent-instructions.sh — do not edit manually -->
# Copilot Instructions

These instructions are generated from the project's CLAUDE.md and available skills
so that GitHub Copilot CLI follows the same conventions as other agents.

Paths shown as `$CODING_REPO` refer to the root of this repository.
Paths shown as `~` refer to the user's home directory.

HEADER

        if [[ -f "$CLAUDE_MD" ]]; then
            echo "## Project Guidelines"
            echo ""
            # Strip the auto-generated skills section (OpenCode marker) before including,
            # since Copilot gets its own skills section below.
            local marker="## Available Skills (Auto-Generated)"
            awk -v marker="$marker" '
                BEGIN { skip=0 }
                $0 == marker { skip=1; next }
                skip && /^## / { skip=0 }
                !skip { print }
            ' "$CLAUDE_MD" | tail -n +2 | sanitize_paths
            echo ""
        fi

        if [[ -d "$COMMANDS_DIR" ]] && skill_catalog_wanted "$CLAUDE_MD"; then
            echo "## Available Skills"
            echo ""
            echo "The following skills are available. When a task matches a skill's description,"
            echo "read the full skill file and follow its instructions."
            echo ""
            emit_skill_list ""
            echo ""
        fi

    } > "$output"

    log "Copilot: generated $output"
}

# ──────────────────────────────────────────────────────────────────────────────
# 3. OpenCode: append skill catalog to CLAUDE.md
#    (OpenCode reads CLAUDE.md but has no slash command system)
#
#    Also called against $HOME/CLAUDE.md (see main()): that file used to carry
#    a hand-copied "Available Skills (Auto-Generated)" section that nothing
#    ever regenerated, so it silently drifted out of sync with .claude/commands/
#    (missing constraints.md and semantic.md for weeks). Labeling a section
#    "Auto-Generated" is a promise that this script keeps it current — so any
#    CLAUDE.md carrying that marker must be a target this function is called on.
# ──────────────────────────────────────────────────────────────────────────────
ensure_skill_references_in_claude_md() {
    local claude_md="$1"

    [[ -f "$claude_md" ]] || return 0
    [[ -d "$COMMANDS_DIR" ]] || return 0

    local marker="## Available Skills (Auto-Generated)"

    # One pass into a temp file NEXT TO the target, then one rename. A temp in
    # /tmp sits on another filesystem (tmpfs, WSL), where mv is not a rename
    # but unlink + exclusive create: a second sync writing the same file in
    # between made it fail with "File exists" and aborted `coding update`.
    # mktemp's files are 0600, so the target's mode is copied over first.
    local temp
    temp=$(mktemp "$claude_md.XXXXXX") || return 1
    # Remove the existing auto-generated section (idempotent), then strip
    # trailing newlines so appending doesn't accumulate empties (perl: portable
    # across macOS/Linux).
    awk -v marker="$marker" '
        BEGIN { skip=0 }
        $0 == marker { skip=1; next }
        skip && /^## / { skip=0 }
        !skip { print }
    ' "$claude_md" | perl -0777 -pe 's/\n+\z/\n/' > "$temp"

    if skill_catalog_wanted "$temp"; then
        {
            echo ""
            echo "$marker"
            echo ""
            echo "These skills are defined in \`.claude/commands/\` and provide reusable workflows."
            echo "Read the full skill file when a task matches its description."
            echo ""
            emit_skill_list "/"
            echo ""
        } >> "$temp"
    fi

    perl -e 'chmod((stat $ARGV[0])[2] & 07777, $ARGV[1])' "$claude_md" "$temp"
    mv -f "$temp" "$claude_md"

    if ! skill_catalog_wanted "$claude_md"; then
        log "OpenCode: $claude_md opts out of the skill catalog — left out"
        return 0
    fi

    log "OpenCode: updated skill references in $claude_md"
}

# ──────────────────────────────────────────────────────────────────────────────
# Main
# ──────────────────────────────────────────────────────────────────────────────
main() {
    log "Syncing skills to all agents (project=$PROJECT_DIR)"

    # Always do all three — one skill addition, all agents updated
    install_claude_global
    build_agent_skills_tree
    link_agent_skills_global
    generate_copilot_instructions "$PROJECT_DIR"
    ensure_skill_references_in_claude_md "$CLAUDE_MD"

    # Keep the user's global ~/CLAUDE.md skill catalog in sync too, if it has
    # one. Independent of CODING_AGENT_SCOPE: that setting controls whether
    # ~/.claude/commands/ gets the actual command files (global slash-command
    # install), which is a different thing from whether ~/CLAUDE.md's doc
    # section lists the project's skills accurately.
    local home_claude_md="$HOME/CLAUDE.md"
    if [[ -f "$home_claude_md" && "$home_claude_md" != "$CLAUDE_MD" ]] \
        && grep -qF -- "## Available Skills (Auto-Generated)" "$home_claude_md" 2>/dev/null; then
        ensure_skill_references_in_claude_md "$home_claude_md"
    fi

    # Be accurate about what actually happened: in wrapper-scoped installs the
    # global Claude command dir was deliberately skipped, and claiming otherwise
    # would send someone hunting for files that were never written.
    if [[ "${_CLAUDE_GLOBAL_INSTALLED:-false}" == "true" ]]; then
        log "Done — skills active in Claude (global), Copilot, OpenCode and pi (~/.agents/skills)"
    else
        log "Done — skills active for Copilot and OpenCode; Claude gets them per-launch via 'coding' (wrapper-scoped)"
    fi
}

main "$@"
