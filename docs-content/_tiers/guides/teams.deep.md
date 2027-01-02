## The Teams tab

[localhost:3032/teams](http://localhost:3032/teams) — the people icon at the top right of the
dashboard — is a grid: every repo `coding` found on this machine is a row, every team a column.

| Part | What it does |
|---|---|
| **Active teams** chips | the selection the viewer shows (click to toggle) |
| **Repos on this machine** | the discovery scan of `$HOME` (depth 4): git repos with a `.coding/` (or a legacy, not yet migrated `.specstory/history`) — see [Discovery](#discovery) |
| **Learning repo** column | where that repo's learned data is pushed; `—` means no choice yet (asked at the next `coding` launch there) |
| team columns | membership — a repo may be in several teams |
| **Rescan** | re-runs discovery now (it otherwise refreshes every 10 minutes) |

**Add team** creates your own team; its delete button removes a team of yours (shipped teams
cannot be deleted). Only `~/.coding/teams.yaml` is written; the shipped `config/teams.yaml`
declares no memberships.

## What a selection changes — and what it does not

| Surface | Uses |
|---|---|
| Knowledge viewer (graph, rail counts, History, LSL strip) | the **active selection** |
| Dashboard pages that read obs-api with `?teams=` | the teams requested |
| **Knowledge injection** into an agent | the teams of the **repo the agent runs in** — not the selection |

So narrowing the viewer to one team never hides knowledge from an agent working elsewhere.
A repo that is in no team gets only its own project's knowledge.

## The viewer

![Unified viewer with the Teams rail](../images/viewer-team-filter.png)

The rail lists **Projects** (repos), **Teams** and **Views**; the number next to each is the
count of entities it admits. The line at the top names the dashboard's selection and links
there. The canvas redraws only when the selection actually changes — the next section explains
how.

## How the selection stays in sync

One writer: the health coordinator (`:3034`, `PUT /teams`) owns `~/.coding/teams.yaml`. Both
front-ends go through it.

| From | Path | Reads back |
|---|---|---|
| Dashboard → Teams | `/api/teams-config` on the dashboard, reverse-proxied to the coordinator | refetches on window focus and every 15 s; its store assigns only fields that changed |
| Viewer Teams rail | `PUT /api/teams/active` on obs-api (debounced), forwarded to the coordinator | polls `GET /api/teams` every 15 s |

The viewer remembers what it last wrote, so reading its own write back is not mistaken for a
dashboard change, and a poll answer that started before a click (or while the click's write was
pending) is ignored. A poll that brings nothing new writes nothing into the store — which is
why the graph does not redraw while you look at it.

## Discovery

`lib/teams/discover.mjs`: roots `discovery.roots` (default `~`), depth 4, skipping dot-dirs,
symlinks and an ignore list, never descending into a repo it has classified. A repo counts
when it is a git repo with `.coding/` or a legacy `.specstory/history` (one not yet migrated). The result is cached in
`<data home>/var/projects.json` for 10 minutes; **Rescan** (`POST /teams/discover`) refreshes
it now. Inside the `coding-services` container the cache is read through the data-home mount
and `$HOME/Agentic/…` is mapped to `/workspace/…`.

## Joining a team

A **team repo** is a small private git repo with a `team.yaml`. It lists the team's projects and
where each one's knowledge is, and can hold the team's [job classes](../job-classes.md). It contains
names and addresses, no learned data.

```yaml
# team.yaml, written by `coding team`
id: raas
label: RaaS
projects:
  - id: rapid-automations
    knowledge: https://github.com/acme/rapid-automations-knowledge.git
    code: https://github.com/acme/rapid-automations.git
```

`coding team join <address>` shows a preview, asks, and then does this for each project:

| The project is… | What happens |
|---|---|
| checked out here | your knowledge and the team's are merged, after a backup |
| not here | you get a read-only copy; it is joined at your first `coding` launch in that project |
| listed, but nothing uploaded yet | reported; join again later |
| out of reach (no access, or public) | reported and skipped; the others are joined |

It also adds the team to `~/.coding/teams.yaml` and uses its job classes. Your own entries there are
kept. `coding team leave <id>` takes back exactly what joining added.

| Command | Does |
|---|---|
| `coding team` | the teams joined here, and the state of each project |
| `coding team create <id> [<address>]` | start a team with this folder's project (`--label`, `--job-classes`) |
| `coding team add <id>` | add this folder's project to a team |
| `coding team join <address or id>` | join, or take up what was added since |
| `coding team leave <id>` | stop sharing |

`--dry-run` only previews. `--repo <dir>` names another project than this folder's. `--upload` also
uploads the knowledge of the projects you add. Without it, teammates get nothing until you run
`coding sync --push`.

**Who can read it.** Access to the repos is the access to the data. `create` and `add` print the repos
to give your teammates write access to; do that on GitHub. Public repos are refused.

**Who summarises.** One machine turns a project's observations into digests, otherwise everyone pays
for the same work. The first one does it; change it with `coding share summarise here|elsewhere`.

**A team that only has job classes so far** becomes a team repo with
`coding team create <id> <address of the classes repo>`.

Every member needs a version of coding that has `coding team`. An older one sorts `team.yaml` away
in its own copy when it joins the classes.

To share a single project without a team, use `coding share join`.

## Sharing transcripts too

The steps above leave the transcripts out. To share those as well, a teammate uses your
`X-history` repo, which holds everything:

1. **You** work in repo `X`. Learned data lands in `X/.coding/` and is committed locally at
   session end and every 30 minutes.
2. `coding sync` lists every learning repo with commits to push; the status line shows
   `[P:n]` while `n` of them are waiting (see [Status line](#status-line)).
3. `coding sync --push` asks, then pushes.
4. **A teammate** launches `coding` in `X` and pastes your `X-history` URL at the prompt
   (or Enter, if their default already points at it). The repo is cloned into their
   `X/.coding/`.
5. Every later launch pulls; obs-api merges what arrived and the next prompt can use it.

The day-to-day commands:

```bash
coding sync                   # what each learning repo has to push / pull
coding sync pull --repo .     # pull one repo now
coding sync commit            # commit everywhere, push nothing
coding sync --push [--yes]    # push (asks unless --yes)
```

## The learning-repo column

It shows the remote recorded in `~/.coding/repos.yaml` for each repo; `—` means the first
`coding` launch there has not happened yet (or was unattended, so nothing was decided). To
change a recorded remote, edit `repos.yaml` and point the checkout at it:

```bash
git -C <repo>/.coding remote set-url origin <url>
coding sync --push --repo <repo>
```

## Shared learning repos

For a repo a teammate does not have checked out, add its learning repo's remote to a team
instead:

```yaml
# ~/.coding/teams.yaml
teams:
  raas:
    repos:
      - https://bmw.ghe.com/alice/rapid-automations-history.git
```

A `repos:` entry that is only a remote is listed under **Shared learning repos** on the Teams
tab with its state (`local` = you have the checkout, `shared` = cloned, `missing`). **Clone N
missing** calls `POST /teams/sync` on the coordinator, which clones it read-only into
`<data home>/var/shared/<X>/` (`~/.coding/data/<scope>/var/shared/` by default;
`lib/teams/shared.mjs`), and `coding sync pull` keeps it current. Shared clones are pull-only:
`coding sync pull` discards local changes in them first, and obs-api reads them but never
writes there.

## Choosing what runs: the Features tab

The settings icon next to Teams opens **Features**: the installed tier as a profile, and a
switch per feature. Dependencies are explained inline ("Turning this off also switches off
…"), and the chip next to each says when a change takes effect — on save, or for new
sessions only. The map beside the list shows the same switches as a picture; click a box
or a family title to switch it.

![Dashboard → Features](../images/features-editor.png)

The same from a shell: `coding-features status`, `coding-features profile learning`,
`coding-features set performance off`.

## Endpoints

| Endpoint | Server | Does |
|---|---|---|
| `GET /teams` · `PUT /teams` | coordinator `:3034` | read / patch `~/.coding/teams.yaml` (`teams`, `active`) |
| `POST /teams/discover` | coordinator | rescan repos |
| `POST /teams/sync` | coordinator | clone missing shared repos |
| `/api/teams-config/*` | dashboard `:3032` | proxy of the three above |
| `GET /api/teams` | obs-api `:12436` | teams with resolved `projects` and `active` (the viewer's source) |
| `PUT /api/teams/active` | obs-api | the viewer's write path, forwarded to the coordinator |
| `?teams=a,b` | obs-api read routes | filter entities, observations, digests, insights, LSL sessions |

## Status line

`[P:n]` appears while `n` learning checkouts have local commits nobody pushed. It reads
`<data home>/var/sync-state.json`, which the coordinator refreshes every 30 minutes and every
`coding sync` rewrites — never git directly, so the status line stays fast.
