#!/bin/bash
# Claude MCP launcher - starts Claude with MCP config and loads shared knowledge

# Colors for output
GREEN='\033[0;32m'
BLUE='\033[0;34m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# Get the coding repo directory from environment or fallback to script location
if [[ -n "$CODING_REPO" ]]; then
    CODING_REPO_DIR="$CODING_REPO"
else
    # Fallback: assume script is in the repo root
    CODING_REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

# Export for Claude Code to know where the knowledge base is
export CODING_KNOWLEDGE_BASE="$CODING_REPO_DIR/.data/knowledge-graph"
export CODING_KNOWLEDGE_EXPORT="$CODING_REPO_DIR/.data/knowledge-export"
export CODING_TOOLS_PATH="$CODING_REPO_DIR"

# Path to the MCP config file
# Docker is the only supported mode — prefer claude-code-mcp-docker.json,
# fall back to MCP_CONFIG env or the processed default if the docker config
# hasn't been generated yet (install.sh runs generate-docker-mcp-config.sh).
if [[ -f "$CODING_REPO_DIR/claude-code-mcp-docker.json" ]]; then
    MCP_CONFIG="$CODING_REPO_DIR/claude-code-mcp-docker.json"
    echo -e "${BLUE}🐳 Using Docker MCP config${NC}"
elif [[ -n "$MCP_CONFIG" ]] && [[ -f "$MCP_CONFIG" ]]; then
    echo -e "${BLUE}Using MCP config from environment: $MCP_CONFIG${NC}"
else
    MCP_CONFIG="$CODING_REPO_DIR/claude-code-mcp-processed.json"
fi

# Check if the MCP config file exists
if [[ ! -f "$MCP_CONFIG" ]]; then
    echo "Error: MCP config file not found at $MCP_CONFIG"
    exit 1
fi

# ─────────────────────────────────────────────────────────────────────────────
# Wrapper-scoped configuration (the default since P2).
#
# A wrapper-scoped install writes NOTHING into ~/.claude, so the hooks and slash
# commands this project provides have to be supplied per launch instead. Both
# are session-scoped flags, so a bare `claude` in another terminal is completely
# unaffected — which is the entire point.
#
#   --settings    a DERIVED copy of the user's own settings.json with our hooks
#                 merged in (their hooks are preserved; see the generator).
#   --plugin-dir  this repo's .claude/commands as a session-only plugin, so the
#                 commands stay live rather than going stale in ~/.claude/commands.
#
# In global scope these live in ~/.claude and need no per-launch flags, so the
# extra arguments are simply omitted.
# ─────────────────────────────────────────────────────────────────────────────
CLAUDE_SCOPE_ARGS=()
_coding_scope="${CODING_AGENT_SCOPE:-}"
if [[ -z "$_coding_scope" && -f "$CODING_REPO_DIR/.env" ]]; then
    _coding_scope="$(grep -m1 '^CODING_AGENT_SCOPE=' "$CODING_REPO_DIR/.env" 2>/dev/null | cut -d= -f2- || true)"
fi
if [[ "${_coding_scope:-wrapper}" != "global" ]]; then
    if _runtime_out="$(CODING_REPO="$CODING_REPO_DIR" node "$CODING_REPO_DIR/scripts/build-claude-runtime-config.mjs" 2>/dev/null)"; then
        _derived_settings="$(sed -n '1p' <<<"$_runtime_out")"
        _plugin_dir="$(sed -n '2p' <<<"$_runtime_out")"
        [[ -f "$_derived_settings" ]] && CLAUDE_SCOPE_ARGS+=(--settings "$_derived_settings")
        [[ -d "$_plugin_dir" ]]      && CLAUDE_SCOPE_ARGS+=(--plugin-dir "$_plugin_dir")
        echo -e "${BLUE}🔒 Wrapper-scoped: hooks and skills injected for this session only${NC}"
    else
        echo -e "${YELLOW}⚠️  Could not build per-launch Claude config — hooks/skills may be inactive${NC}"
    fi
else
    # GLOBAL SCOPE — re-assert this project's hooks and status line in the
    # user's own ~/.claude/settings.json before launching.
    #
    # Global scope passes no --settings, so nothing else keeps that file in
    # step. It drifts for one specific, recurring reason: reinstalling or
    # updating GSD rewrites `statusLine` back to gsd-statusline.js, which brings
    # the duplicated context meter back (the tmux bar renders the gauge now, so
    # Claude's own copy of it is redundant). Re-asserting here means the next
    # `coding --claude` repairs that instead of the user re-running an installer.
    #
    # Cheap and quiet by design: the script writes nothing when the merged
    # result already matches disk, so the steady state is a read. Failure is
    # non-fatal — a launch must not depend on being able to write that file.
    if _global_out="$(CODING_REPO="$CODING_REPO_DIR" node "$CODING_REPO_DIR/scripts/build-claude-runtime-config.mjs" --install-global 2>&1 >/dev/null)"; then
        if grep -q 'asserted in' <<<"$_global_out"; then
            echo -e "${BLUE}🌍 Global scope: coding hooks + status line re-asserted in ~/.claude/settings.json${NC}"
        fi
    fi
fi

# ─────────────────────────────────────────────────────────────────────────────
# MCP scoping for this launch.
#
# --mcp-config alone is ADDITIVE: Claude Code still loads ~/.claude.json's own
# mcpServers AND the claude.ai account connectors (Google Calendar, Gmail,
# Drive) that arrive with the OAuth login and live in no file on disk. Those
# connectors alone are ~21 KB of tool schema — more than both coding servers
# used to cost combined — charged to every context window whether or not a
# calendar is ever touched.
#
# --strict-mcp-config restricts the session to $MCP_CONFIG. Verified: with it,
# `claude -p "list your mcp__ tools"` answers NONE against an empty config;
# without it, the same probe lists all nine Calendar tools. (`claude mcp list`
# reads config directly and ignores the flag, so it is not a valid probe.)
#
# This is scoped to launches through this wrapper. A bare `claude` in any other
# terminal — including one started inside this repo — is untouched, which is the
# whole point of wrapper scope. Set CODING_MCP_STRICT=0 to opt out for a launch
# that genuinely needs a personal MCP server (mirrors CODING_PROXY_ROUTE=0).
# ─────────────────────────────────────────────────────────────────────────────
if [[ "${CODING_MCP_STRICT:-1}" != "0" ]]; then
    CLAUDE_SCOPE_ARGS+=(--strict-mcp-config)
    echo -e "${BLUE}🔒 MCP scoped to this project's config (CODING_MCP_STRICT=0 to opt out)${NC}"
fi

# ─────────────────────────────────────────────────────────────────────────────
# Knowledge MCP (KM roadmap P2) — OPT-IN per launch: CODING_KB_MCP=1.
#
# Its seven tool schemas (~850 tokens) would be paid in every context window,
# so it is not in the generated config. Hook injection stays the default path
# and the `kb` CLI (+ /kb skill) reaches the same operations for free. The
# entry comes from `kb mcp-entry --config`, a stdio server started by Claude
# in the session's cwd — that cwd is the team scope, so nothing else is needed.
# ─────────────────────────────────────────────────────────────────────────────
EXTRA_MCP_CONFIGS=()
if [[ "${CODING_KB_MCP:-0}" == "1" ]]; then
    if _kb_cfg="$(node "$CODING_REPO_DIR/bin/kb" mcp-entry --config 2>/dev/null)"; then
        EXTRA_MCP_CONFIGS+=("$_kb_cfg")
        echo -e "${BLUE}🧠 Knowledge MCP enabled for this launch (CODING_KB_MCP=1)${NC}"
    else
        echo -e "${YELLOW}⚠️  CODING_KB_MCP=1 but \`kb mcp-entry\` failed — launching without it${NC}"
    fi
fi

# Display minimal startup information
echo -e "${BLUE}🚀 Starting Claude Code with MCP Integration${NC}"

# Check if shared memory exists and show summary
if [[ -f "$SHARED_MEMORY" ]]; then
    entity_count=$(jq '.entities | length' "$SHARED_MEMORY" 2>/dev/null || echo "0")
    relation_count=$(jq '.relations | length' "$SHARED_MEMORY" 2>/dev/null || echo "0")
    echo -e "${GREEN}🧠 Knowledge Base: $entity_count entities, $relation_count relations${NC}"
    
    # Create startup reminder for Claude
    SYNC_DIR="$CODING_REPO_DIR/.mcp-sync"
    mkdir -p "$SYNC_DIR"
    cat > "$SYNC_DIR/startup-reminder.md" << 'STARTUP_EOF'
# 🚨 CLAUDE CODE STARTUP CHECKLIST 🚨

## MANDATORY FIRST STEPS:

1. **Query VKB for patterns:**
   ```
   vkb search "ConditionalLoggingPattern"
   vkb search "ReduxStateManagementPattern"
   vkb search "ClaudeCodeStartupPattern"
   ```

2. **Apply patterns immediately:**
   - ❌ NEVER use console.log 
   - ✅ ALWAYS use Logger class
   - ❌ NEVER use local React state
   - ✅ ALWAYS use Redux patterns

3. **Knowledge Management Rules:**
   - ❌ NEVER edit GraphDB files (.data/knowledge-graph/) directly
   - ✅ ALWAYS use: semantic workflow run wave-analysis --team coding
   - ✅ Use vkb to visualize knowledge graph
   - ❌ There is NO working knowledge-base CLI by the old name - a constraint blocks it
   - 📊 Knowledge stored in GraphDB, exported to .data/knowledge-export/*.json

4. **Verify logging is working:**
   - Check if today's session is being logged
   - Ensure the repo's history dir (.coding/history)

## ⚠️ FAILURE TO FOLLOW = ARCHITECTURAL MISTAKES ⚠️

STARTUP_EOF

fi

# Run knowledge sync preparation  
SYNC_SCRIPT="$CODING_REPO_DIR/scripts/sync-shared-knowledge.sh"
if [[ -x "$SYNC_SCRIPT" ]]; then
    "$SYNC_SCRIPT" > /dev/null 2>&1
fi

# Validate MCP services are ready before starting Claude
VALIDATION_SCRIPT="$CODING_REPO_DIR/scripts/validate-mcp-startup.sh"
if [[ -x "$VALIDATION_SCRIPT" ]]; then
    echo -e "${YELLOW}🔍 Validating MCP services...${NC}"
    if ! "$VALIDATION_SCRIPT"; then
        echo -e "${RED}❌ MCP services validation failed${NC}"
        echo -e "${YELLOW}💡 Try running: ./start-services.sh${NC}"
        exit 1
    fi
    echo -e "${GREEN}✅ MCP services validated successfully${NC}"
fi

# Set up post-session conversation logging
POST_SESSION_LOGGER="$CODING_REPO_DIR/scripts/post-session-logger.js"
FALLBACK_LOGGER="$CODING_REPO_DIR/scripts/post-session-logger.js"
if [[ -f "$POST_SESSION_LOGGER" ]]; then
    
    # Set up trap to trigger post-session logging on exit
    cleanup() {
        # Prevent multiple cleanup runs
        if [[ "$CLEANUP_RUNNING" == "true" ]]; then
            return 0
        fi
        export CLEANUP_RUNNING=true

        echo -e "${GREEN}✅ Session complete${NC}"

        # Docker containers persist across sessions — no cleanup needed.
        # LSL (Live Session Logging) handles transcript capture during the session.

        # Check if LSL captured the session (look for recent .md files with correct naming pattern)
        local session_found=false
        source "$CODING_REPO_DIR/scripts/lib/history-dir.sh"
        for project_dir in "$(pwd)" "$CODING_REPO_DIR"; do
            local history_dir
            history_dir="$(repo_history_dir "$project_dir")"
            if [[ -d "$history_dir" ]]; then
                # LSL files are named: YYYY-MM-DD_HHMM-HHMM_<hash>.{md,jsonl}
                local recent_files=$(find "$history_dir" \( -name "*.md" -o -name "*.jsonl" \) -newermt '10 minutes ago' 2>/dev/null | head -1)
                if [[ -n "$recent_files" ]]; then
                    session_found=true
                    break
                fi
            fi
        done

        if [[ "$session_found" == "true" ]]; then
            echo -e "${GREEN}📄 Session logged by LSL${NC}"
        fi
    }
    # Register trap for multiple signals to ensure it runs
    trap cleanup EXIT INT TERM HUP
    
    # Launch Claude normally (without exec to preserve trap)
    # Run Claude directly with proper argument handling
    NODE_NO_WARNINGS=1 claude --mcp-config "$MCP_CONFIG" "${EXTRA_MCP_CONFIGS[@]}" "${CLAUDE_SCOPE_ARGS[@]}" "$@"
    CLAUDE_EXIT_CODE=$?
    
    # Exit with Claude's exit code (this will trigger the trap)
    exit $CLAUDE_EXIT_CODE
else
    # Launch Claude without logging
    NODE_NO_WARNINGS=1 exec claude --mcp-config "$MCP_CONFIG" "${EXTRA_MCP_CONFIGS[@]}" "${CLAUDE_SCOPE_ARGS[@]}" "$@"
fi