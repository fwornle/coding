# Release Notes

Numbered releases since 8.0.0, and highlights since the v6.0 Knowledge Context Injection milestone grouped by subsystem.

=== "⚡ Quick (~3 min)"

    ## Latest releases

    | release | date | in short |
    |---------|------|----------|
    | 8.12.0 | 2027-01-02 | `coding team` joins or leaves a team in one step; logs, state and caches move out of the checkout into the data home |
    | 8.11.0 | 2026-12-30 | the installer asks where private history and knowledge repos go; `coding share` joins separate setups; fixes for native Linux Docker |
    | 8.10.0 | 2026-12-29 | the agent box closes known ways out: locked git settings, a home per project, a copy of coding for work on coding |
    | 8.9.0 | 2026-12-24 | seven relation types, key insights as the default view; needs one conversion command |
    | 8.3.0 | 2026-12-05 | `coding release-notes [-n N]` prints recent releases' notes; `coding update` shows what it brought in |
    | 8.2.3 | 2026-12-05 | workflows linted with `actionlint` in CI and before a commit; fuller generated notes |
    | 8.2.2 | 2026-12-04 | kgbench report covers every pass; cells start without a stale answer file |
    | 8.2.1 | 2026-12-02 | guard overrides need a checkable explanation; WSL-without-systemd install |
    | 8.2.0 | 2026-11-29 | dashboard links to the knowledge viewer |
    | 8.1.0 | 2026-11-28 | clickable **How the parts fit** map on the Features tab; viewer served on `:3032/viewer/` |
    | 8.0.1 | 2026-11-28 | one-line install, `coding update`, the `[⬆ x.y.z]` update badge |
    | 8.0.0 | 2026-11-27 | first numbered release: release channel, `teams`/`cluster` features, `run` and `agents` settings |

    ## Install or update

    ```bash
    curl -fsSL https://github.com/fwornle/coding/releases/latest/download/coding-install.sh | bash
    coding update              # an existing install; --rollback goes back
    coding release-notes -n 3  # what the newest releases changed
    ```

    **Knowledge bases (8.5.x):** every KB write is now a reviewable, reversible changeset,
    entities carry a trust score, injected items are cited, and `kb` asks both KBs directly —
    see [Curation & Review](knowledge-bases/curation.md).

    Older entries, from before numbered releases, are grouped by subsystem and dated. **Full**
    has every entry with its commits.

=== "📚 Full"

    --8<-- "_tiers/release-notes.deep.md"
