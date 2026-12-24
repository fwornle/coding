# Coding

**A self-learning experience layer for AI coding assistants** — it captures your sessions,
builds knowledge from them, and stops known mistakes before they happen.

[:material-play-circle: Watch it explained in 2:44](video.md){ .md-button }

=== "⚡ Quick (~3 min)"

    ## In one paragraph

    Coding wraps whichever AI coding assistant you use — Claude Code, Copilot CLI, OpenCode or
    Pi — in a shared environment that records every session, extracts durable knowledge from that
    history, blocks known mistakes at the moment a tool is called, and reports what it all cost.
    The assistant is replaceable; the environment around it is the point.

    ## Install and run

    ```bash
    curl -fsSL https://github.com/fwornle/coding/releases/latest/download/coding-install.sh | bash
    source ~/.zshrc          # or ~/.bashrc
    coding                   # launches Claude Code with your tier wired up
    coding update            # later: install the newest release (the status line shows ⬆)
    ```

    The installer asks for a tier — `harness` (the default, no Docker), `learning`,
    `learning-perf` or `everything` — and options pass through, for example
    `| bash -s -- --features=learning`. See [Composing What Runs](guides/features.md).

    Developing `coding` itself? Clone it and run the installer from the checkout:

    ```bash
    git clone --recurse-submodules https://github.com/fwornle/coding ~/Agentic/coding
    cd ~/Agentic/coding && ./install.sh
    ```

    ## What you get

    | Feature | What it does for you |
    |---------|----------------------|
    | Live Session Logging | Records every prompt, tool call and response, secrets redacted |
    | Knowledge Management | Turns that history into a searchable graph — `vkb` to look at it |
    | Constraints | Blocks a bad tool call before it runs, with a suggested fix |
    | Health Monitoring | Supervises the services and restarts what dies |
    | Status Line | Health, cost and logging state, live in your tmux bar |
    | Multi-agent support | The same environment for Claude, Copilot, OpenCode and Pi |

    Which of these run depends on your tier: the default `harness` gives the launcher, status
    line, health monitoring and the LLM proxy; session logging, knowledge and constraints come
    with the larger tiers.

    ## Where to go next

    Check that it is healthy: the `[🏥●]` badge on the status line should be green, the
    dashboard at [localhost:3032](http://localhost:3032) shows each service, and
    `coding-features status` lists what your tier switched on. If all is well, read
    [Getting Started](getting-started/index.md); if not, go straight to
    [Verify & Repair](getting-started/verify-repair.md).

=== "📚 Full"

    --8<-- "_tiers/index.deep.md"
