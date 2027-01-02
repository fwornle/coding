# Persisting and sharing knowledge

What `coding` learns in a repo is persisted **in that repo's learning
checkout** (`<repo>/.coding/`, see [teams.md](teams.md)) and shared with
teammates **by git**. There is still one live store per machine (obs-api owns
the knowledge store); the repo is the unit of persistence and sharing.

## Where the knowledge graph is written

`lib/kb/layout.mjs` gives km-core an *export layout*: one JSON file per
**project** (`metadata.project`, else the legacy `metadata.team`, else
`general`).

| Project has… | File |
|---|---|
| a `.coding/` that the outer repo ignores (linked **or** skipped) — the tools repo included (T7) | `<repo>/.coding/kb/knowledge-graph/<project>.json` |
| a shared clone of a teammate's repo (T5) | read from `<data home>/var/shared/<X>/kb/…`, **never written** |
| neither (no checkout on this machine) | `<data home>/kb/knowledge-graph/exports/projects/<project>.json` |

A repo that has a `.coding/` but was never launched since T3 does not ignore it
yet, so it gets no file there (it would show up in the user's own `git status`).

Observations, digests and insights are km-core entities, so they travel the
same way. The store keeps the full observation/digest history (nothing is pruned
since 2026-12-20), so those two classes are filed by month instead of in the
project's one file: `knowledge-graph/history/<project>/<YYYY-MM>.json`. A closed
month never changes, so git stores it once, and an export after a write rewrites
only the current month. Hydrate reads the month files like any other export.
The per-project `kb/observation-export/` slices are no longer written; their rows
were imported into the store (`scripts/migrate-cold-store-to-dolt.mjs`).

Two layout modes:

- **owner** — obs-api, the only process that writes into repos.
- **local** — the container's stores (semantic-analysis). They read every file
  but write only `exports/general.json` in the data home (`/workspace` is
  mounted read-only). Reading everything matters: a store that never sees the
  owner's tombstones would keep re-exporting what the owner deleted.

## Hydrate is a merge

`km-core/src/store/merge.ts` merges LevelDB and every file the layout names:

- entities by id — the copy with the newest `updatedAt` wins (ties: LevelDB /
  the live graph);
- relations by `(from, type, to)` — the graphology edge key is per process and
  collides across machines;
- deletions as **tombstones** (`attributes.kmTombstones`, kept 90 days): a
  tombstone beats every copy not edited after it;
- a relation to an entity this machine does not have (another project, not
  checked out here) is kept aside and written back to the file it came from —
  dropping it would delete it for the teammate who has both ends.

This replaces "JSON wins only if it has more nodes than LevelDB".

Files are written in canonical order (sorted by key) and only when their
content changed, so two machines holding the same graph produce identical
files and git sees no change.

**A file changed under the store** (a `git pull` merged a teammate's version)
is never overwritten: the exporter notices the file is not what it last wrote,
skips it, and the store merges it in (`reloadSources()`) before the next write.

## Sync (D3)

`lib/history/sync.mjs`, CLI `coding sync`:

| When | What | Who |
|---|---|---|
| session start | commit local changes, then **pull** (+ refresh shared clones); obs-api `POST /api/kb/reload` when HEAD moved | launcher (`pull_learning_repo`, background) |
| session end | **local commit** | launcher exit trap |
| every 30 min | **local commit** of every checkout; refresh `var/sync-state.json` | health coordinator |
| on request | commit, list what would be pushed, ask, **push** | `coding sync --push` (`--yes` skips the question) |

Nothing else ever pushes. The status line shows `[P:n]` when `n` learning
checkouts have commits nobody pushed yet (read from `sync-state.json`, never
git).

Conflicts: each checkout registers a git merge driver for `kb/**/*.json`
(`.gitattributes` + local `merge.coding-kb.driver` →
`lib/kb/merge-driver.mjs`), which merges a graph file with the same rule as
hydrate (month files included; the driver decides by content) and an
observation-export file by row id. Anything else that still
conflicts aborts the merge, leaves the checkout as it was, and is reported.

Shared clones are pull-only: local changes in them are discarded before a pull.

The reload goes to the obs-api of the same data home: obs-api records its port
in `<data home>/var/obs-api.json` when it listens, and `coding sync` reads it
(falling back to `OBSERVATIONS_API_PORT`, then 12436) — so a second
installation on one machine never reloads the first one's
(`lib/kb/obs-api-endpoint.mjs`).

A teammate's observation history reaches this store through their month files
in the shared clone, like every other entity.

## Joining separately started setups

`coding share` (`lib/history/share.mjs`, skill `/share`) joins what two machines or
people learned about one project before they shared anything. The knowledge then
lives in a private repo of its own, so access to it can be granted without the
transcripts:

| repo | checkout | holds |
|---|---|---|
| `<project>-history` | `.coding/` | transcripts, and the knowledge while it is not shared |
| `<project>-knowledge` | `.coding/knowledge/` | observations, digests, insights, graph, usage |

- **Join** previews both sides, asks, backs up the local side to
  `<data home>/var/share-backups/`, merges by entity id and commits locally. It
  never pushes; `coding sync --push` does.
- **Raw messages and local paths** are removed by a git clean filter
  (`lib/kb/share-filter.mjs`) in that checkout. It is `required`: if it cannot run,
  the commit fails.
- **One machine summarises a project.** `summarise: elsewhere` in
  `~/.coding/repos.yaml` keeps this machine from digesting a project's
  observations, synthesising its insights or rolling up its parents
  (`lib/knowledge/summariser.mjs`). Joining a repo that has content sets it.
- The history repo's own `kb/` is not removed: that would delete it on every
  machine that pulls. It is no longer written.
- Every sharing machine needs a version with `coding share`.

## Teams: joining several projects at once

`coding team` (`lib/teams/membership.mjs`) puts one command over the above. A team repo holds
`team.yaml`: id, label, and per project its knowledge repo and its code repo; optionally the team's
`job-classes/`. It is cloned to `<data home>/var/shared/<name>/` and pulled like any shared clone.

- `join` plans each project (`link`, `clone`, `done`, `waiting`, `blocked`), asks once, and applies.
  One project that fails does not undo the others; joining again takes it up.
- What it added is kept in `~/.coding/teams.yaml` under `shared:` (`linked`, `added`, `boundClasses`,
  `created`, `activated`). `leave` undoes exactly that. A project another joined team also uses
  stays linked and passes to that team.
- A project not on this machine is a remote-only `repos:` entry. Its first launch turns it into a
  joined one (`attach`, from the launch pull): its own empty checkout would otherwise hide the clone.
- `create` and `add` push `team.yaml`, never knowledge, unless `--upload` is given; that pushes the
  knowledge checkout only, never the transcripts beside it.
- `team.yaml` comes from a teammate: ids and addresses are checked before use (no `ext::`, no
  leading `-`, no path in an id).

## Retrieval without a vector index

Injection is hybrid: Qdrant search plus a keyword search over the live km-core
store (`src/retrieval/keyword-search.js` — query terms, IDF-weighted, title
hits doubled, insights + kg_entities, the team filter applied before the
limit). The keyword hits carry the Qdrant point id of the same entity, so they
fuse with vector hits in RRF. With Qdrant empty or down, injection still finds
what the store holds — a teammate's pushed insight included.

## Embedding what arrives by git

Embeddings are made on write (`embedding:new` → the listener), and injection
reads Qdrant only, so what a teammate pushed was invisible to agents. obs-api
therefore runs the idempotent backfill (`dist/embedding/backfill.js`, skips
points whose content hash and preview version are unchanged) 60 s after
startup and after every `/api/kb/reload` that changed the graph — one pass at a
time, a trigger during a pass queues one more (`lib/kb/embed-index.mjs`). The
first pass on a machine embeds the whole backlog (≈150 s for 3.9k points);
after that a pass embeds only the delta (3 s for one pulled insight). The same pass
deletes the `kg_entities` points of tombstoned entities by exact id
(`src/embedding/tombstones.ts`); a key re-created after its deletion keeps
its point.

## Commands

```bash
coding sync                 # status of every learning checkout
coding sync pull --repo .   # what the launcher runs
coding sync commit          # local commit everywhere
coding sync --push          # asks, then pushes
coding team join <url>      # a whole team
coding team leave <id>
coding share                # what each project shares
coding share join <url>     # preview, ask, back up, merge
coding share join           # the same, with <project>-knowledge on your private-repo host
curl -s localhost:12436/api/kb/layout | jq   # which project is written where
curl -s -X POST localhost:12436/api/kb/reload # merge pulled files into the live graph
```
