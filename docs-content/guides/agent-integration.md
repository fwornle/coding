# Agent Integration

Adding a coding agent takes one config file. This is what that file contains and what it
buys you.

=== "⚡ Quick (~3 min)"

    ## One file

    Create `config/agents/<name>.sh`:

    ```bash
    AGENT_NAME="myagent"
    AGENT_DISPLAY_NAME="MyAgent"
    AGENT_COMMAND="myagent"
    AGENT_SESSION_PREFIX="myagent"
    AGENT_SESSION_VAR="MYAGENT_SESSION_ID"
    AGENT_TRANSCRIPT_FMT="myagent"
    AGENT_ENABLE_PIPE_CAPTURE=true
    AGENT_PROMPT_REGEX='>\s+([^\n\r]+)[\n\r]'
    AGENT_REQUIRES_COMMANDS="myagent"

    agent_check_requirements() {
      command -v myagent &>/dev/null || { _agent_log "myagent not on PATH"; exit 1; }
    }
    ```

    ## Try it

    ```bash
    coding --agent myagent --dry-run    # is the config discovered
    coding --agent myagent              # launch it
    ```

    ## What you get without writing it

    Container startup, session logging, tmux wrapping with the shared status bar, knowledge
    injection, constraint enforcement, health monitoring, pipe-pane I/O capture, and session
    registration and cleanup.

    The proof that one file is really enough: the OpenCode integration is about 20 lines of
    shell, plus comments.

    ## Started by another launcher

    When a tool such as Gas City starts the agent itself, `bin/coding-proxy-exec` gives it
    the same proxy routing without the `coding` launcher:
    [Gas City & Other Launchers](gas-city.md).

=== "📚 Full"

    --8<-- "_tiers/guides/agent-integration.deep.md"
