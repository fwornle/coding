# Per-Repo Tenancy

What `coding` learns in a repo belongs to that repo: it is kept next to it in `.coding/`,
optionally versioned in a private `<repo>-history` repo, and shared with teammates by git.
Teams are sets of repos, and they decide what the viewer shows and what an agent is told.

=== "⚡ Quick (~3 min)"

    ## The one idea

    **The repo is the unit of persistence and sharing.** Each repo `X` you work in gets a
    folder `X/.coding/` that holds everything learned there — session logs, observations,
    digests, insights, the knowledge-graph slice, token-usage measurements. That folder is
    its own small git repo (`X-history`), private, and ignored by `X` itself.

    ![Where learned data lives](../images/learned-data-layout.png)

    ## First launch in a repo

    The first `coding` in a repo asks once where its learned data should go:

    ![First-launch prompt](../images/learning-repo-prompt.png)

    | You answer | What happens |
    |---|---|
    | **Enter** | a private `X-history` on the GitHub instance you chose at install time is created (or reused) and checked out at `X/.coding/` |
    | **a teammate's URL** | their `X-history` is cloned — from now on you **share** what is learned in `X` |
    | **skip** | `X/.coding/` stays local and untracked; never asked again |

    The answer is kept in `~/.coding/repos.yaml`.

    ## Sharing

    ```bash
    coding sync              # what each learning repo has to push / pull
    coding sync --push       # asks, then pushes — nothing else ever pushes
    coding sync pull         # what every launch does in the background
    ```

    Commits are automatic (session end, every 30 minutes); **pushing is always your call**.

    To share with a team, without the transcripts: `coding team join <address>`. See
    [Teams & Shared Learning](../guides/teams.md).

    ## Teams

    A team is a named set of repos. Pick teams in **Dashboard → Teams**; the knowledge viewer
    follows that selection. Agents are scoped by the teams of the repo they run in — knowledge
    from another team is never injected.

=== "📚 Full"

    --8<-- "_tiers/architecture/tenancy.deep.md"
