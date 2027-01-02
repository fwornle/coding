---
name: share
description: Join, leave or start a team that shares what coding learned (observations, digests, insights, knowledge graph, job classes) through private repos, or share a single project with a colleague or another machine. Use when the user wants to join or leave a team, share coding data with a colleague or another machine, add a project to a team, asks why data from another machine is missing, or wants to stop sharing. Triggers on "join the team", "leave the team", "share my observations", "use shared data", "join our coding data", "same data on both machines".
---

# /share

Access to the private repos is what grants access to the data.

| the user wants | command |
|---|---|
| join a team, or take up what was added to it | `coding team join <address or id>` |
| leave a team | `coding team leave <id>` |
| start a team with this project | `coding team create <id>` |
| add this project to a team | `coding team add <id>` |
| see teams and their projects | `coding team` |
| share one project, no team | `coding share join [<address>]` |
| share the session transcripts too | asked at the first `coding` launch in a repo |

Never shared by these commands: transcripts, raw messages and local paths (removed before every
commit), keys, `.env`, guard files, databases. Transcripts hold everything that was typed: suggest
them only to someone who asks for them.

## Joining a team

1. Ask for the team's address if you do not have it. Then `coding team join <address> --dry-run`, and
   show the user what they get and give.
2. After their yes: `coding team join <address> --yes`. It backs up the local side and uploads nothing.
3. Report each project: joined, read-only (not on this machine; joins at its first launch), or not
   joined, with the reason.
4. Uploading their side is its own decision. Ask, then `coding sync --push --repo <project dir> --yes`.
   That also uploads the project's transcripts to the user's own private history repo; say so.

## Starting a team, or adding a project

1. In the project's folder: `coding team create <id> --dry-run` (or `add`). Show the preview.
2. After their yes, run it with `--yes`. This creates private repos that do not exist yet and uploads
   `team.yaml`, which holds only project names and repo addresses.
3. Teammates get nothing until the knowledge is uploaded. Ask; `--upload` in step 2 does it.
4. Pass on what it prints: the join command, and the repos each teammate needs write access to. Giving
   access is done on GitHub, by the user.

A team that has only a job-class repo becomes one with `coding team create <id> <that address>`.

## Leaving

Ask, then `coding team leave <id> --yes`. What was learned stays on this machine, also what came from
teammates; the team's repos do not change.

## Who summarises

Only one machine should turn a project's observations into digests; otherwise each pays for the same
work. The first machine does it. Change it with `coding share summarise here|elsewhere`.

## Good to know

- A public repo, or one whose privacy cannot be checked, is refused. Do not work around that.
- "does not exist, or you have no access": the user needs access on GitHub first.
- The project folder should have the same name on every machine. Another name is found through its
  code repo, unless knowledge was already collected under it.
- Every machine that shares needs a version of coding that has `coding team`.
