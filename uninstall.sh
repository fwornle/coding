#!/bin/bash
# Coding Tools System - Uninstall Script
# Removes installations but preserves data

set -euo pipefail

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

CODING_REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo -e "${YELLOW}🗑️  Coding Tools System - Uninstaller${NC}"
echo -e "${YELLOW}=========================================${NC}"
echo ""
echo -e "${RED}⚠️  WARNING: This will remove installed components${NC}"
echo -e "${GREEN}✅ Your knowledge data (.data/knowledge-graph/ and .data/knowledge-export/) will be preserved${NC}"
echo ""
read -p "Continue with uninstall? (y/N) " -n 1 -r
echo
if [[ ! $REPLY =~ ^[Yy]$ ]]; then
    echo "Uninstall cancelled."
    exit 0
fi

echo -e "\n${BLUE}🔧 Removing shell configuration...${NC}"
# Remove from common shell configs
for rc_file in "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.bash_profile"; do
    if [[ -f "$rc_file" ]]; then
        # Remove old Claude Knowledge Management System entries
        sed -i '/# Claude Knowledge Management System/,+3d' "$rc_file" 2>/dev/null || true
        # Remove new Coding Tools entries
        sed -i '/# Coding Tools - Start/,/# Coding Tools - End/d' "$rc_file" 2>/dev/null || true
        # Remove any CODING_TOOLS_PATH or CODING_REPO entries
        sed -i '/CODING_TOOLS_PATH/d' "$rc_file" 2>/dev/null || true
        sed -i '/CODING_REPO/d' "$rc_file" 2>/dev/null || true
        # Remove team configuration
        sed -i '/# Coding Tools - Team Configuration/,+1d' "$rc_file" 2>/dev/null || true
        sed -i '/CODING_TEAM/d' "$rc_file" 2>/dev/null || true
        # Remove any PATH additions for coding tools
        sed -i '/knowledge-management.*coding/d' "$rc_file" 2>/dev/null || true
        echo "  Cleaned $rc_file"
    fi
done

echo -e "\n${BLUE}🗑️  Removing installed components...${NC}"
# Remove bin directory
if [[ -d "$CODING_REPO/bin" ]]; then
    rm -rf "$CODING_REPO/bin"
    echo "  Removed bin directory"
fi

# Clean memory-visualizer (git submodule - preserve source)
if [[ -d "$CODING_REPO/integrations/memory-visualizer" ]]; then
    echo "  Cleaning memory-visualizer (git submodule)..."
    rm -rf "$CODING_REPO/integrations/memory-visualizer/node_modules"
    rm -rf "$CODING_REPO/integrations/memory-visualizer/dist"
    echo "    Removed build artifacts (source code preserved)"
fi

# Clean semantic analysis MCP server (git submodule - preserve source)
if [[ -d "$CODING_REPO/integrations/semantic-analysis" ]]; then
    echo "  Cleaning semantic analysis MCP server (git submodule)..."

    # Remove node_modules
    if [[ -d "$CODING_REPO/integrations/semantic-analysis/node_modules" ]]; then
        rm -rf "$CODING_REPO/integrations/semantic-analysis/node_modules"
        echo "    Removed Node.js dependencies"
    fi

    # Remove built dist directory
    if [[ -d "$CODING_REPO/integrations/semantic-analysis/dist" ]]; then
        rm -rf "$CODING_REPO/integrations/semantic-analysis/dist"
        echo "    Removed built TypeScript files"
    fi

    # Remove logs directory
    if [[ -d "$CODING_REPO/integrations/semantic-analysis/logs" ]]; then
        rm -rf "$CODING_REPO/integrations/semantic-analysis/logs"
        echo "    Removed semantic analysis logs"
    fi

    echo "    Git submodule source code preserved"
fi

# Clean up the LLM proxy's login service.
#
# This used to run only when integrations/llm-cli-proxy existed. That directory was
# removed when the proxy became its own repo, so the service was never removed and
# kept starting at every login after an "uninstall".
#
# The checkout itself (<parent>/_work/rapid-llm-proxy by default) is KEPT: its .env
# holds the user's provider keys, and it may be a checkout they use for other things.
if [[ -f "$HOME/Library/LaunchAgents/com.coding.llm-cli-proxy.plist" ]]; then
    echo "  Removing the LLM proxy LaunchAgent..."
    launchctl bootout "gui/$(id -u)/com.coding.llm-cli-proxy" 2>/dev/null \
        || launchctl unload "$HOME/Library/LaunchAgents/com.coding.llm-cli-proxy.plist" 2>/dev/null || true
    rm -f "$HOME/Library/LaunchAgents/com.coding.llm-cli-proxy.plist"
    echo "    Removed LaunchAgent"
fi
if [[ -f "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/llm-cli-proxy.service" ]]; then
    echo "  Removing the LLM proxy systemd service..."
    systemctl --user stop llm-cli-proxy.service 2>/dev/null || true
    systemctl --user disable llm-cli-proxy.service 2>/dev/null || true
    rm -f "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/llm-cli-proxy.service"
    systemctl --user daemon-reload 2>/dev/null || true
    echo "    Removed systemd service"
fi
# The host daemons install.sh's install_feature_daemons step created. Exactly the
# ones with a template in launchd/ — that directory is what the installer can
# install — so a com.coding.* job someone created by hand is left alone.
for _tpl in "$CODING_REPO"/launchd/com.coding.*.plist; do
    [[ -f "$_tpl" ]] || continue
    _label="$(basename "$_tpl" .plist)"
    [[ "$_label" == "com.coding.llm-cli-proxy" ]] && continue  # handled above
    _plist="$HOME/Library/LaunchAgents/$_label.plist"
    [[ -f "$_plist" ]] || continue
    echo "  Removing LaunchAgent $_label..."
    launchctl bootout "gui/$(id -u)/$_label" 2>/dev/null || true
    rm -f "$_plist"
done

# Their Linux twins: exactly the units with a template in systemd/, the timer before
# its service (stopping only the service of an interval job leaves the timer to start
# it again). The proxy's unit is handled above.
_unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
_units_removed=false
for _tpl in "$CODING_REPO"/systemd/*.service; do
    [[ -f "$_tpl" ]] || continue
    _id="$(basename "$_tpl" .service)"
    [[ "$_id" == "llm-cli-proxy" ]] && continue
    [[ -f "$_unit_dir/$_id.service" || -f "$_unit_dir/$_id.timer" ]] || continue
    echo "  Removing systemd user unit $_id..."
    for _u in "$_id.timer" "$_id.service"; do
        [[ -f "$_unit_dir/$_u" ]] || continue
        systemctl --user disable --now "$_u" 2>/dev/null || true
        rm -f "$_unit_dir/$_u"
    done
    _units_removed=true
done
if [[ "$_units_removed" == true ]]; then
    systemctl --user daemon-reload 2>/dev/null || true
fi

# The same daemons where no systemd ran them (WSL without systemd): stop the
# coding supervisor and drop its units. Its state and logs are kept with the data.
_sup_units="${CODING_HOME:-$HOME}/.coding/supervisor/units"
if compgen -G "$_sup_units/*.service" >/dev/null 2>&1; then
    echo "  Stopping the coding supervisor and removing its units..."
    node "$CODING_REPO/scripts/coding-supervisor.mjs" shutdown 2>/dev/null || true
    rm -f "$_sup_units"/*.service "$_sup_units"/*.timer
fi

_proxy_dir="${RAPID_LLM_PROXY_DIR:-$(cd "$CODING_REPO/.." && pwd)/_work/rapid-llm-proxy}"
if [[ -d "$_proxy_dir" ]]; then
    echo "  KEPT the LLM proxy checkout at $_proxy_dir (its .env holds your provider keys)"
fi

# Remove the Windows scheduled task for the status-line temp-file sweeper.
#
# Unconditional and quiet by design: it exists only on Windows and only if the user
# accepted it at install time, so "no such task" is the common case, not an error. The
# sweeper itself needs no uninstalling — it is a repo script invoked from the launch path,
# and deleting the repo removes it.
#
# install.sh's mutation_manifest() declares this as the row
# `system|Scheduled Task \coding\claude-ctx-sweeper|create|yes|...`; the two are
# hand-mirrored, so keep them in step.
if command -v schtasks.exe >/dev/null 2>&1 || command -v schtasks >/dev/null 2>&1; then
    SCHTASKS_BIN="$(command -v schtasks.exe 2>/dev/null || command -v schtasks)"
    if "$SCHTASKS_BIN" /Query /TN '\coding\claude-ctx-sweeper' >/dev/null 2>&1; then
        echo -e "\n${BLUE}🧹 Removing status-line temp-file sweeper task...${NC}"
        "$SCHTASKS_BIN" /Delete /F /TN '\coding\claude-ctx-sweeper' >/dev/null 2>&1 || true
        echo "  Removed scheduled task \\coding\\claude-ctx-sweeper"
    fi
fi

# Clean up Mastra OpenCode plugin
echo -e "\n${BLUE}🧠 Removing Mastra OpenCode plugin...${NC}"

# Remove @mastra/opencode from node_modules
if npm list @mastra/opencode >/dev/null 2>&1; then
    npm uninstall @mastra/opencode 2>/dev/null || true
    echo "  Removed @mastra/opencode package"
else
    echo "  @mastra/opencode not installed -- skipping"
fi

# Remove .opencode/mastra.json plugin config
if [[ -f "$CODING_REPO/.opencode/mastra.json" ]]; then
    rm -f "$CODING_REPO/.opencode/mastra.json"
    echo "  Removed .opencode/mastra.json plugin config"
    # Remove .opencode/ dir if empty
    rmdir "$CODING_REPO/.opencode" 2>/dev/null || true
else
    echo "  .opencode/mastra.json not found -- skipping"
fi

# Preserve .observations/ directory (user data, same as .data/ preservation pattern)
if [[ -d "$CODING_REPO/.observations" ]]; then
    echo -e "  ${GREEN}Preserved .observations/ directory (contains observation data)${NC}"
fi

# Clean up the retired Mastracode AGENT.
#
# NOT the same thing as the @mastra/opencode block above, despite the shared
# vendor name: that is an observational-memory PLUGIN for OpenCode and is still
# in use. This block is about `mastracode`, the standalone coding-agent CLI that
# `coding --mastra` used to launch, replaced by pi (`coding --pi`).
#
# The reason this exists at all: config/agents/mastra.sh generated
# ~/.mastracode/hooks.json wiring six lifecycle events to a transcript-writer
# script inside this repo. That hooks file OUTLIVES the uninstall — every later
# `mastracode` launch keeps appending to .observations/transcripts/ and keeps
# invoking a script path that no longer exists. Removing it is the whole point.
echo -e "\n${BLUE}🗑️  Removing retired Mastracode agent integration...${NC}"

# The hooks file is OURS — generated by the launcher, so we delete it outright.
if [[ -f "$HOME/.mastracode/hooks.json" ]]; then
    rm -f "$HOME/.mastracode/hooks.json"
    echo "  Removed ~/.mastracode/hooks.json (lifecycle transcript hooks)"
    # Only if we left it empty — never clobber anything the user put there.
    rmdir "$HOME/.mastracode" 2>/dev/null && echo "  Removed empty ~/.mastracode/"
else
    echo "  ~/.mastracode/hooks.json not found -- skipping"
fi

# Everything below is the USER's, not ours: OAuth credentials, and transcripts
# that are observation source data. Report, do not delete.
_mastra_support="$HOME/Library/Application Support/mastracode"
[[ ! -d "$_mastra_support" ]] && _mastra_support="$HOME/.local/share/mastracode"
if [[ -d "$_mastra_support" ]]; then
    echo -e "  ${GREEN}Preserved $_mastra_support${NC}"
    echo "    (holds mastracode OAuth credentials + the rapid-proxy-mastra customProvider)"
    echo "    Remove by hand if you no longer want mastracode at all:"
    echo "      rm -rf \"$_mastra_support\""
fi

_mastra_transcript="$CODING_REPO/.observations/transcripts/mastra-transcript.jsonl"
if [[ -f "$_mastra_transcript" ]]; then
    echo -e "  ${GREEN}Preserved mastra-transcript.jsonl${NC} ($(wc -l < "$_mastra_transcript" | tr -d ' ') lines of observation source data)"
fi

if command -v mastracode >/dev/null 2>&1; then
    echo "  mastracode CLI still installed at $(command -v mastracode)"
    echo "    Remove it with: npm uninstall -g mastracode"
fi

# Clean up compaction-guard plugin
echo -e "\n${BLUE}🛡️  Removing compaction-guard plugin...${NC}"

# Remove the plugin from ~/.opencode/plugins/
if [[ -f "$HOME/.opencode/plugins/compaction-guard.js" ]]; then
    rm -f "$HOME/.opencode/plugins/compaction-guard.js"
    echo "  Removed ~/.opencode/plugins/compaction-guard.js"
    # Remove plugins/ dir if empty
    rmdir "$HOME/.opencode/plugins" 2>/dev/null || true
else
    echo "  compaction-guard.js not found in ~/.opencode/plugins/ -- skipping"
fi

# Remove compaction settings and plugin registration from opencode.json
if command -v jq &> /dev/null && [[ -f "$HOME/.config/opencode/opencode.json" ]]; then
    OPENCODE_JSON="$HOME/.config/opencode/opencode.json"

    # Remove compaction settings
    if jq -e '.compaction' "$OPENCODE_JSON" > /dev/null 2>&1; then
        TMP_JSON=$(mktemp)
        jq 'del(.compaction)' "$OPENCODE_JSON" > "$TMP_JSON" \
            && mv "$TMP_JSON" "$OPENCODE_JSON" \
            && echo "  Removed compaction settings from opencode.json" \
            || { echo "  Failed to update opencode.json"; rm -f "$TMP_JSON"; }
    fi

    # Remove compaction-guard from plugin array
    PLUGIN_PATH="$HOME/.opencode/plugins/compaction-guard.js"
    if jq -e '.plugin' "$OPENCODE_JSON" > /dev/null 2>&1; then
        TMP_JSON=$(mktemp)
        jq --arg p "$PLUGIN_PATH" '.plugin = [.plugin[] | select(. != $p)] | if .plugin == [] then del(.plugin) else . end' "$OPENCODE_JSON" > "$TMP_JSON" \
            && mv "$TMP_JSON" "$OPENCODE_JSON" \
            && echo "  Removed compaction-guard from plugin array in opencode.json" \
            || { echo "  Failed to update opencode.json plugin array"; rm -f "$TMP_JSON"; }
    fi
fi

# Clean up knowledge-injection plugin (per-prompt KB injection for OpenCode)
echo -e "\n${BLUE}🧠 Removing knowledge-injection plugin...${NC}"
if [[ -f "$HOME/.opencode/plugins/knowledge-injection.js" ]]; then
    rm -f "$HOME/.opencode/plugins/knowledge-injection.js"
    echo "  Removed ~/.opencode/plugins/knowledge-injection.js"
    rmdir "$HOME/.opencode/plugins" 2>/dev/null || true
else
    echo "  knowledge-injection.js not found in ~/.opencode/plugins/ -- skipping"
fi
if command -v jq &> /dev/null && [[ -f "$HOME/.config/opencode/opencode.json" ]]; then
    OPENCODE_JSON="$HOME/.config/opencode/opencode.json"
    PLUGIN_PATH="$HOME/.opencode/plugins/knowledge-injection.js"
    if jq -e '.plugin' "$OPENCODE_JSON" > /dev/null 2>&1; then
        TMP_JSON=$(mktemp)
        jq --arg p "$PLUGIN_PATH" '.plugin = [.plugin[] | select(. != $p)] | if .plugin == [] then del(.plugin) else . end' "$OPENCODE_JSON" > "$TMP_JSON" \
            && mv "$TMP_JSON" "$OPENCODE_JSON" \
            && echo "  Removed knowledge-injection from plugin array in opencode.json" \
            || { echo "  Failed to update opencode.json plugin array"; rm -f "$TMP_JSON"; }
    fi
fi

# Revert Copilot filesystem-hook enablement (symmetric with install_copilot_file_hooks).
# Removes enableFileHooks and drops the coding repo from trustedFolders — leaves other
# trusted folders intact. Uses node (config.json is JSONC; jq can't parse it).
echo -e "\n${BLUE}🪝 Disabling Copilot filesystem hooks...${NC}"
if command -v node &> /dev/null; then
    CODING_SETTINGS="$HOME/.copilot/settings.json" node -e '
      const fs=require("fs"); const p=process.env.CODING_SETTINGS; let d={};
      try { d=JSON.parse(fs.readFileSync(p,"utf8")); } catch { return; }
      delete d.enableFileHooks; fs.writeFileSync(p, JSON.stringify(d,null,2));
    ' 2>/dev/null && echo "  Removed enableFileHooks from ~/.copilot/settings.json"
    CODING_CONFIG="$HOME/.copilot/config.json" CODING_TRUST="$CODING_REPO" node -e '
      const fs=require("fs"); const p=process.env.CODING_CONFIG;
      let raw=""; try { raw=fs.readFileSync(p,"utf8"); } catch { return; }
      const nc=raw.split("\n").filter(l=>!l.trim().startsWith("//")).join("\n");
      let d={}; try { d=JSON.parse(nc); } catch { return; }
      if(Array.isArray(d.trustedFolders)) d.trustedFolders=d.trustedFolders.filter(f=>f!==process.env.CODING_TRUST);
      fs.writeFileSync(p, JSON.stringify(d,null,2));
    ' 2>/dev/null && echo "  Untrusted $CODING_REPO in ~/.copilot/config.json"
fi

# Note: memory-visualizer and semantic-analysis are git submodules
# and have already been cleaned above

# Remove .coding-tools directory
if [[ -d "$HOME/.coding-tools" ]]; then
    rm -rf "$HOME/.coding-tools"
    echo "  Removed ~/.coding-tools"
fi

# Remove logs
rm -f "$CODING_REPO/install.log" 2>/dev/null || true
# ukb removed - no temp logs to clean
rm -f /tmp/vkb-server.* 2>/dev/null || true

# Remove MCP configuration files
echo -e "\n${BLUE}🔧 Removing MCP configuration files...${NC}"
rm -f "$CODING_REPO/claude-code-mcp-processed.json" 2>/dev/null || true

# Remove user-level MCP configuration (optional - ask user)
echo ""
read -p "Remove user-level MCP configuration? This affects all projects using Claude Code. (y/N) " -n 1 -r
echo
if [[ $REPLY =~ ^[Yy]$ ]]; then
    USER_MCP_CONFIG="$HOME/.config/claude-code-mcp.json"
    if [[ -f "$USER_MCP_CONFIG" ]]; then
        rm -f "$USER_MCP_CONFIG"
        echo "  Removed user-level MCP configuration"
    fi

    # Remove from Claude app directory
    if [[ "$OSTYPE" == "darwin"* ]]; then
        CLAUDE_CONFIG_DIR="$HOME/Library/Application Support/Claude"
    elif [[ "$OSTYPE" == "linux-gnu"* ]]; then
        CLAUDE_CONFIG_DIR="$HOME/.config/Claude"
    elif [[ "$OSTYPE" == "msys" ]] || [[ "$OSTYPE" == "win32" ]]; then
        CLAUDE_CONFIG_DIR="${APPDATA:-$HOME/AppData/Roaming}/Claude"
    fi

    if [[ -n "$CLAUDE_CONFIG_DIR" ]] && [[ -f "$CLAUDE_CONFIG_DIR/claude-code-mcp.json" ]]; then
        rm -f "$CLAUDE_CONFIG_DIR/claude-code-mcp.json"
        echo "  Removed Claude app MCP configuration"
    fi
else
    echo "  Keeping user-level MCP configuration"
fi

# Remove constraint monitor and LSL hooks
echo -e "\n${BLUE}🔗 Removing Hooks (Constraints + LSL)...${NC}"
SETTINGS_FILE="$HOME/.claude/settings.json"

if [[ ! -f "$SETTINGS_FILE" ]]; then
    echo "  No settings file found - hooks already removed"
else
    # Check if jq is available
    if ! command -v jq >/dev/null 2>&1; then
        echo -e "${YELLOW}  ⚠️  jq not found - cannot automatically remove hooks${NC}"
        echo "  Please manually edit: $SETTINGS_FILE"
        echo "  Remove PreToolUse hooks containing 'pre-tool-hook-wrapper.js'"
        echo "  Remove PostToolUse hooks containing 'tool-interaction-hook-wrapper.js'"
    else
        # Backup settings file
        BACKUP_FILE="${SETTINGS_FILE}.backup.$(date +%Y%m%d_%H%M%S)"
        cp "$SETTINGS_FILE" "$BACKUP_FILE"
        echo "  Backed up settings to: $BACKUP_FILE"

        # Remove both PreToolUse and PostToolUse hooks
        TEMP_FILE=$(mktemp)
        jq 'if .hooks.PreToolUse then
                .hooks.PreToolUse = [
                    .hooks.PreToolUse[] |
                    select(.hooks[]?.command | contains("pre-tool-hook-wrapper.js") | not)
                ]
            else . end |
            if .hooks.PreToolUse == [] then
                del(.hooks.PreToolUse)
            else . end |
            if .hooks.PostToolUse then
                .hooks.PostToolUse = [
                    .hooks.PostToolUse[] |
                    select(.hooks[]?.command | contains("tool-interaction-hook-wrapper.js") | not)
                ]
            else . end |
            if .hooks.PostToolUse == [] then
                del(.hooks.PostToolUse)
            else . end' "$SETTINGS_FILE" > "$TEMP_FILE"

        # Validate and apply
        if jq empty "$TEMP_FILE" 2>/dev/null; then
            mv "$TEMP_FILE" "$SETTINGS_FILE"
            echo "  ✅ Removed PreToolUse and PostToolUse hooks from settings"
        else
            rm -f "$TEMP_FILE"
            echo -e "${RED}  ❌ Failed to update settings - JSON validation failed${NC}"
            echo "  Original settings preserved in: $BACKUP_FILE"
        fi
    fi
fi

echo -e "\n${BLUE}🗑️  Removing knowledge databases...${NC}"
# Remove .data directory with database files (optional - ask user)
if [[ -d "$CODING_REPO/.data" ]]; then
    echo ""
    read -p "Remove .data directory (contains SQLite knowledge database)? This will delete all learning history. (y/N) " -n 1 -r
    echo
    if [[ $REPLY =~ ^[Yy]$ ]]; then
        rm -rf "$CODING_REPO/.data"
        echo "  Removed .data directory"
    else
        echo -e "${GREEN}  Kept .data directory with knowledge database${NC}"
    fi
fi

# Inform about Qdrant collections
echo -e "\n${YELLOW}ℹ️  Note about Qdrant collections:${NC}"
echo "  If you were using Qdrant for vector search, you may want to remove collections:"
echo "    docker exec qdrant-container /bin/sh -c \"rm -rf /qdrant/storage/collections/knowledge_*\""
echo "  Or stop the Qdrant container:"
echo "    docker stop qdrant-container"

echo -e "\n${GREEN}✅ Uninstall completed!${NC}"
echo -e "${GREEN}📊 Your knowledge data preservation status:${NC}"

# Check for GraphDB and knowledge exports
if [[ -d "$CODING_REPO/.data/knowledge-graph" ]]; then
    echo "   $CODING_REPO/.data/knowledge-graph/ - PRESERVED (GraphDB)"
fi

if [[ -d "$CODING_REPO/.data/knowledge-export" ]]; then
    EXPORT_FILES=$(find "$CODING_REPO/.data/knowledge-export" -name "*.json" 2>/dev/null || true)
    if [[ -n "$EXPORT_FILES" ]]; then
        echo -e "${GREEN}📊 Knowledge export files preserved:${NC}"
        echo "$EXPORT_FILES" | while read -r file; do
            [[ -n "$file" ]] && echo "   $(basename "$file")"
        done
    fi
fi

# ─────────────────────────────────────────────────────────────────────────────
# Items the mutation manifest in install.sh declares but this script used to
# miss entirely: the ~/bin/coding symlink, global slash commands, the git
# pre-commit hook, and the one-time .coding-orig originals.
#
# install.sh's mutation_manifest() is the shared source of truth for what may
# have been changed; keep the two in step when adding a new mutation.
# ─────────────────────────────────────────────────────────────────────────────
echo ""
echo -e "${BLUE}🧹 Removing remaining installed artifacts...${NC}"

# 1. The `coding` command symlink.
if [[ -L "$HOME/bin/coding" ]]; then
    rm -f "$HOME/bin/coding"
    echo "  Removed ~/bin/coding symlink"
    rmdir "$HOME/bin" 2>/dev/null || true
elif [[ -e "$HOME/bin/coding" ]]; then
    echo "  ~/bin/coding exists but is not our symlink — left alone"
fi

# 1b. The per-machine feature selection.
#
# Ours alone (~/.coding is created by this project and nothing else writes
# there), so it goes with the install rather than being left behind to
# silently shape a future one.
if [[ -f "$HOME/.coding/features.yaml" ]]; then
    rm -f "$HOME/.coding/features.yaml"
    echo "  Removed ~/.coding/features.yaml (feature selection)"
    rmdir "$HOME/.coding" 2>/dev/null || true
fi

# 1c. The install scope and the data root are KEPT, and said out loud.
#
# Both are `reversible|no` in install.sh's mutation manifest. ~/.coding/scope
# names the tenant that owns the knowledge base, and ~/.coding/data/<scope>/ IS
# the knowledge base plus the session history. Removing the scope while leaving
# the data would strand it behind a name nothing can resolve any more, so neither
# goes. The rmdir above fails harmlessly while they remain, which is correct.
if [[ -f "$HOME/.coding/scope" ]]; then
    _kept_root="$("$CODING_REPO/bin/coding-data-home" 2>/dev/null || true)"
    echo "  KEPT ~/.coding/scope and your knowledge base:"
    echo "        ${_kept_root:-~/.coding/data/<scope>}"
    echo "        (delete it by hand if you really mean to lose it)"
fi

# 2. Global slash commands, but ONLY the files that came from this repo.
if [[ -d "$HOME/.claude/commands" && -d "$CODING_REPO/.claude/commands" ]]; then
    _removed=0
    for _f in "$CODING_REPO/.claude/commands"/*.md; do
        [[ -f "$_f" ]] || continue
        _base="$(basename "$_f")"
        if [[ -f "$HOME/.claude/commands/$_base" ]]; then
            rm -f "$HOME/.claude/commands/$_base"
            _removed=$((_removed + 1))
        fi
    done
    if [[ $_removed -gt 0 ]]; then
        echo "  Removed $_removed slash command(s) from ~/.claude/commands (yours kept)"
    fi
    rmdir "$HOME/.claude/commands" 2>/dev/null || true
fi

# 3. The git pre-commit hook — restore the user's original if we saved one.
_hook="$CODING_REPO/.git/hooks/pre-commit"
if [[ -f "$_hook.coding-orig" ]]; then
    mv "$_hook.coding-orig" "$_hook"
    echo "  Restored your original pre-commit hook"
elif [[ -f "$_hook" ]] && grep -q "okb\|OKB" "$_hook" 2>/dev/null; then
    rm -f "$_hook"
    echo "  Removed the OKB snapshot-guard pre-commit hook"
fi

# 4. Repo-local per-launch runtime config (regenerated on demand, safe to drop).
if [[ -d "$CODING_REPO/.coding" ]]; then
    rm -rf "$CODING_REPO/.coding/runtime" "$CODING_REPO/.coding/claude-plugin"
    rmdir "$CODING_REPO/.coding" 2>/dev/null || true
    echo "  Removed repo-local per-launch agent config (.coding/)"
fi

# 5. Report the one-time originals rather than deleting them: they are the user's
#    safety net, and the earlier per-run `.backup.<timestamp>` files may still be
#    littering their home directory from older installs.
_origs=$(ls -1 "$HOME"/.zshrc.coding-orig "$HOME"/.bashrc.coding-orig \
              "$HOME"/.bash_profile.coding-orig "$HOME"/.claude.json.coding-orig \
              "$HOME"/.claude/settings.json.coding-orig \
              "$HOME"/.config/opencode/opencode.json.coding-orig 2>/dev/null || true)
if [[ -n "$_origs" ]]; then
    echo ""
    echo -e "${GREEN}💾 Pre-install originals kept (delete when you are satisfied):${NC}"
    echo "$_origs" | while read -r _o; do [[ -n "$_o" ]] && echo "   $_o"; done
fi
_stale=$(ls -1 "$HOME"/*.coding-backup.* 2>/dev/null | head -5 || true)
if [[ -n "$_stale" ]]; then
    echo ""
    echo -e "${YELLOW}⚠️  Older installs left timestamped backups you may want to prune:${NC}"
    echo "$_stale" | while read -r _o; do [[ -n "$_o" ]] && echo "   $_o"; done
    echo "   (newer installs keep a single .coding-orig instead)"
fi

if [[ -d "$CODING_REPO/.data" ]]; then
    echo -e "${GREEN}📊 Knowledge database preserved:${NC}"
    echo "   $CODING_REPO/.data/knowledge.db (SQLite database with learning history)"
fi

echo ""
echo "To reinstall, run: ./install.sh"
echo "Your team configuration will need to be set up again during installation."