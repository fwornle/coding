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

    ## Share with a teammate

    ```bash
    coding sync --push       # you: push what was learned (asks first)
    ```

    Your teammate starts `coding` in their checkout of the same repo and gives your
    `<repo>-history` URL at the first-launch prompt. From then on their launches pull your
    knowledge, and yours pull theirs.

=== "📚 Full"

    --8<-- "_tiers/guides/teams.deep.md"
