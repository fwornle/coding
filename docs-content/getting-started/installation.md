# Installation

Prerequisites, the install itself, and what it puts on your machine.

=== "⚡ Quick (~3 min)"

    ## Install

    ```bash
    curl -fsSL https://github.com/fwornle/coding/releases/latest/download/coding-install.sh | bash
    source ~/.zshrc          # or ~/.bashrc
    cd ~/my-project && coding
    ```

    This installs the latest release into `~/.coding/releases/<version>/` and runs its
    installer. Options go after `bash -s --`, e.g. `| bash -s -- --features=learning`.
    To develop `coding` itself, clone it instead:
    [Developing coding itself](#developing-coding-itself).

    ## The two questions

    **1 — agent scope.** Enter (`n`) keeps your global agent configs untouched: only sessions
    started through `coding` are logged and get knowledge injected.

    ![Question 1: agent scope](../images/install-agent-scope.png)

    **2 — tier.** Each tier is a superset of the one before. Enter installs `harness`.

    | Tier | Adds | Docker |
    |---|---|---|
    | `harness` | agent launcher, status line, health monitoring (coordinator + dashboard), LLM proxy + token measurement | no |
    | `learning` | session logging, online learning (observations → digests → insights), UKB batch learning, knowledge viewer, teams | yes |
    | `learning-perf` | performance measurement | yes |
    | `everything` | constraints (guardrails), code graph, cluster tab | yes |

    Change it any time: `coding-features profile <tier>`, or Dashboard → Features. See
    [Configuration](configuration.md).

    ## The first launch in each repo

    With a `learning` tier, the first `coding` in a repo asks where its learned data goes —
    Enter creates a private `<repo>-history`, a teammate's URL shares theirs, `skip` keeps it
    local. See [Per-Repo Tenancy](../architecture/tenancy.md).

    ## What you need

    Node.js 22 LTS or newer, `curl`, `tar` and a SHA-256 tool (the one-liner checks these), plus
    `git`, `jq` and `tmux`. Docker (**running**, not just installed) only for `learning` and up.

    === "macOS"

        ```bash
        brew install git node jq tmux && brew install --cask docker
        ```

    === "Linux / WSL2"

        ```bash
        sudo apt update && sudo apt install -y git nodejs npm jq tmux
        curl -fsSL https://get.docker.com | sh
        ```

    On Windows, install inside **WSL** (with systemd enabled in `/etc/wsl.conf`); there is no
    native Windows installer.

    ## What it does to your machine

    Lists everything it would touch before the first change, prompts before each system-level
    change (answer `skip-all` to decline the rest), and keeps a one-time backup of every file
    it modifies (`<file>.coding-orig`). The code goes to `~/.coding/releases/<version>/`, your
    settings to `~/.coding/features.yaml` and runtime data to `~/.coding/data/`. Updating
    later: [Updating](updating.md).

    ## If it fails

    Most first-run failures are Docker not running, or a shell not reloaded since the install.
    [Verify & Repair](verify-repair.md) works through the rest.

=== "📚 Full"

    --8<-- "_tiers/getting-started/installation.deep.md"
