# Getting Started

Install, choose what runs, start your first session, and keep it up to date. About five
minutes for the `harness` tier, a little longer with Docker.

=== "⚡ Quick (~3 min)"

    ## Install

    ```bash
    curl -fsSL https://github.com/fwornle/coding/releases/latest/download/coding-install.sh | bash
    source ~/.zshrc          # or ~/.bashrc
    cd ~/my-project && coding
    ```

    The one-liner downloads the latest release, checks its checksum, unpacks it into
    `~/.coding/releases/<version>/` and runs that release's installer. Developing `coding`
    itself? Clone it instead: see [Installation](installation.md#developing-coding-itself).

    ## Two questions

    The installer asks whether bare agents should be observed too (Enter = no, only sessions
    started via `coding`), and which **tier** to install:

    ![Which tier](../images/install-tier-menu.png)

    `harness` needs no Docker. `learning` and up add session logging, online learning, the
    knowledge viewer and team sharing, and need Docker running.

    ## Configure

    Change the tier, or switch single features, any time:

    ```bash
    coding-features profile learning       # switch tier
    coding-features set codegraph on       # one feature
    coding-features status                 # what is on, and why anything is off
    ```

    Or click through it in **Dashboard → Features** at [localhost:3032/features](http://localhost:3032/features).
    The map beside the list shows how the parts depend on each other. See
    [Configuration](configuration.md).

    ## Update

    When a release is out, the status line shows `[⬆ x.y.z]` and the dashboard shows a banner.

    ```bash
    coding update              # install it beside the current one, switch, restart
    coding update --rollback   # back to the previous release
    ```

    See [Updating](updating.md).

    ## Check it worked

    The status line under the agent shows `[🏥●]` green when the system is healthy. For the
    full picture open the dashboard at [localhost:3032](http://localhost:3032). If something is
    not green: [Verify & Repair](verify-repair.md).

=== "📚 Full"

    --8<-- "_tiers/getting-started/index.deep.md"
