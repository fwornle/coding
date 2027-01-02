# Teams & Shared Learning

How to group your repos into teams, choose what the knowledge viewer shows, and share what
`coding` learned with teammates. The design behind it is in
[Per-Repo Tenancy](../architecture/tenancy.md).

=== "⚡ Quick (~3 min)"

    ## Group repos into teams

    Open [localhost:3032/teams](http://localhost:3032/teams) (the people icon at the top
    right of the dashboard). Every repo `coding` found on this machine is a row; every team is
    a column. Tick a box to put a repo in a team.

    ![Dashboard → Teams](../images/dashboard-teams-tab.png)

    The chips under **Active teams** are the selection the knowledge viewer shows. Saved to
    `~/.coding/teams.yaml`.

    ## See it in the viewer

    The viewer's **Teams / Views** rail starts from the same selection and changes it both
    ways — toggle a team here and the dashboard follows.

    ![Viewer Teams rail](../images/viewer-teams-rail.png){: width="280" }

    ## Share with your team

    One person starts the team, in a project's folder:

    ```bash
    coding team create raas          # a private repo that lists what is shared
    ```

    Everyone else joins with the address it prints:

    ```bash
    coding team join <address>       # shows what you get and give, then asks
    coding team leave raas           # stops sharing; what you learned stays here
    ```

    ![Joining a team](../images/team-join.png)

    Shared: observations, digests, insights, the knowledge graph and job classes. Never shared:
    transcripts, raw messages, local paths, keys. Joining uploads nothing; your side goes out with
    `coding sync --push`, which asks first.

    In an agent chat, say "join our team's coding data" or type `/share`.

=== "📚 Full"

    --8<-- "_tiers/guides/teams.deep.md"
