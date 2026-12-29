---
name: share
description: Join separately started coding setups so they share what they learned about a project (observations, digests, insights, knowledge graph, job classes) through a private repo. Use when the user wants to share coding data with a colleague or another machine, join someone's shared data, asks why data from another machine is missing, or wants to stop sharing. Triggers on "share my observations", "use shared data", "join our coding data", "same data on both machines".
---

# /share

`coding share` joins what separate machines or people learned about one project. Run it in the
project's folder. Access to the private repo is what grants access to the data.

## What can be shared, and how

| data | repo | command |
|---|---|---|
| observations, digests, insights, knowledge graph | `<project>-knowledge` | `coding share join <url>` |
| job classes (which prompts go to a local model) | the team's package | `coding job-classes init` / `join --team <id> --repo <url>` |
| session transcripts | `<project>-history` | asked at the first `coding` launch in a repo |

Never shared: raw messages and local paths (removed before every commit), keys, `.env`, guard files,
databases.

## Steps

1. Ask which data they want to share if they did not say. Transcripts hold everything that was typed:
   suggest them only to someone who asks for them.
2. `coding share status`, then `coding share check <url>`. A public repo, or one whose privacy cannot
   be checked, is refused. Do not work around that.
3. `coding share join <url> --dry-run` and show the user the numbers.
4. After their yes: `coding share join <url> --yes`. It backs up the local side, merges both and
   commits locally. Nothing is uploaded, except that a repo that does not exist yet is created
   (empty and private).
5. Uploading is its own decision. Ask, then `coding sync --push --repo <project dir> --yes`.
6. Verify with `coding share status`.

## Who summarises

Every machine receives the raw observations, so only one should turn a project's observations into
digests; otherwise each pays for the same work and duplicates appear. The first machine does it, and a
machine that joins existing data leaves it to the others. Change it with
`coding share summarise here|elsewhere`.

## Good to know

- The project folder needs the same name on both machines, or an `id:` in `~/.coding/teams.yaml`.
- A folder without git needs `--init-git`; ask before you add it.
- `coding share leave` stops sharing and keeps all data on this machine.
- Every machine that shares needs a version of coding that has `coding share`.
