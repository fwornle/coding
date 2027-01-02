# Learned-data cleanup: audit and plan

Status: audit done 2026-12-30. D1 decided the same day: **the folder stays `.coding/`**. Quarantine in
progress: `node scripts/quarantine.mjs status`. Nothing deleted.

How each item was judged: newest file, code references in coding, semantic-analysis,
constraint-monitor, km-core, graphify and rapid-llm-proxy (docs, plans and tests left out), installed
launchd jobs, container mounts, open files. "No reference" means no literal mention of the name; a
path built at runtime would be missed, which is what the quarantine guard is for.

## Finding: four roots, not one

| Root | Holds | Size |
|---|---|---|
| `<project>/.coding/` | the project's learned data (the private `*-history` checkout), plus launch runtime files | 5.5 GB in coding |
| `~/.coding/data/<scope>/` | the live store, token database, measurements, snapshots, and a second `kb/` | 34 GB |
| `coding/.data/` | everything mixed: shipped schema, indexes, experiments, state, logs, dead stores | 3.4 GB |
| loose in `coding/` | `.observations`, `.health`, `.logs`, `logs`, `.lsl`, `.codegraph`, `.pids`, … | ~760 MB |

## A. Learned data, in use

| Now | What |
|---|---|
| `.coding/history/YYYY/MM` | session transcripts (3.4 GB) |
| `.coding/history/logs` | classification logs, and `llm-proxy-export` (358 MB, token usage, not history) |
| `.coding/kb/knowledge-graph` | insights and graph (`coding.json`, 54 MB), observations and digests by month |
| `.coding/kb/insights` | insight documents and diagrams |
| `.coding/kb/usage` | token usage per user |
| `.coding/kb/observation-export` | derived copy, last written 2026-12-20 |
| `~/.coding/data/<scope>/kb/knowledge-graph/exports/projects`, `kb/usage/<x>` | the same, for projects without a checkout |
| `~/.coding/data/<scope>/kb/knowledge-graph/changesets` | review records |

## B. In use, but not learned data

| Now | What | Belongs in |
|---|---|---|
| `.data/ontologies`, `.data/ontologies-experiment`, `.data/knowledge-config.json` | shipped schema and config, tracked in the public repo | `config/` |
| `.data/kb-ab-sampler/{specs,mine-specs}`, `.data/kb-eval/baselines` | shipped test definitions, tracked | `config/` |
| `.lsl/config.json` | shipped config; only the deploy and test scripts name it | `config/`, or drop |
| `.data/graphify` (1.9 GB), `.data/fastembed-cache` | code index, model cache | machine: `var/cache` |
| `.data/{experiments,kgbench,kb-eval,redteam,retrieval-captures,prompt-classifier,intent-spine}` | measurement and evaluation | machine: `var/` |
| `.data/{agent-sessions,session-shutdowns.json,sub-agent-*,workflow-*,trace-history,step-timing-statistics.json}` | process state | machine: `var/state` |
| `.data/*.log`, `.data/logs`, `.logs`, `logs` | logs (`context-turns-sweeper.log` alone 246 MB) | machine: `var/logs`, rotated |
| `.health/*-transcript-monitor-state.json`, `.pids`, `.live-process-registry.json`, `.services-running.json`, `.mcp-sync` | process state | machine: `var/state` |
| `.observations/consolidation-heartbeat.json`, `.observations/pi-sessions` | state; pi's default session folder | machine: `var/state` |
| `.coding/{runtime,claude-plugin,session-state.json}` | per-launch files, inside the learned-data checkout | machine: `var/state` |

`.data/codegraph` (150 MB) is mounted and has a command, but the active code graph is graphify and
the index was last built 2026-12-04. Decide with the backend, not here.

## C. Quarantine candidates

| Item | Size | Newest | Why |
|---|---|---|---|
| `.health/verification-history` | 285 MB | 2026-05-07 | 19,963 reports; no code names it |
| `.data/ukb-trace-reports` | 159 MB | 2026-03-06 | only in `.gitignore` |
| `.data/workflow-configs` | 0.2 MB | 2026-05-23 | only in `.gitignore` |
| `.data/knowledge-graph` | 44 MB | 2026-11-10 | pre-Dolt stores. **Still named** by `docker/entrypoint.sh` (creates it), `DatabaseManager.js`, `backfill-insight-mentions.mjs`, a semantic-analysis check |
| `.data/knowledge-graph.legacy-pre-42.2.bak`, `.bak.old` | 19 MB | 2026-05-25 | no reference |
| `.data/exports/coding.json` | 1.4 MB | 2026-10-02 | frozen snapshot. **Still named** by `KnowledgeQueryService.js` |
| `~/.coding/data/<scope>/kb/knowledge-export` | <0.1 MB | 2026-05-26 | same old viewer code |
| `.data/backups` | 7.6 MB | 2026-09-19 | one-off backups |
| `.observations/observations.db*` | 7.8 MB | 2026-06-05 | archived store. **Still named** by `lib/kb-gaps/verify.mjs` and one-off scripts |
| `.observations/token-usage.db` | 0.2 MB | 991 rows, to 2026-10-01 | a stray copy; check that its rows are in the live database first |
| `.data/llm-proxy`, `.data/token-usage.db`, `.data/token_usage.db`, `~/.coding/data/<scope>/var/token-usage.db` | ~0 | 2026-12-22 | empty strays. The proxy creates them when `LLM_PROXY_DATA_DIR` is unset: fix that fallback first |
| `.data/etm*.log`, `live-*` leftovers, `ontology-debug.log`, `semantic-analyzer-debug.log`, `last-verification-*.iso`, `batch-debug.json`, `backfill-*.json`, `78-05-smoke-run.log`, `routing-proof`, `ukb-logs`, `ukb-processes.json`, loose `*.md` reports | ~30 MB | mixed | finished one-off output; check each before moving |
| retired LevelDB: `~/.coding/data/<scope>/var/knowledge-graph`, `.data/experiments/leveldb` | 205 MB + | 2026-12-17 | already guarded by `retire-leveldb.mjs` |
| `~/.coding/data/<scope>/var/{backups,observation-reobserve,observation-dedup,migrate-cold-store,*-backup-*.tar.gz}` | ~206 MB | 2026-12-20 | migration leftovers |
| `.playwright-mcp`, `.browser-profiles`, `.ruff_cache`, `.claude-resume`, `.coding-tools`, `.spec-workflow` | ~2 MB | 2026-04 | tools no longer used; `.claude-resume` and `.spec-workflow` are tracked in git |

Not learned data, but the biggest item: `~/.coding/data/<scope>/var/run-snapshots`, 28 GB in 379
entries, newest 2026-12-01. The disk is 93 % full (37 GB free). Needs a retention rule.

Likely dead code to remove with its data: `KnowledgeQueryService`, `DatabaseManager`,
`UKBDatabaseWriter`, `KnowledgeExportService` (only test scripts and each other import them; none is
a container program). Confirm against `bin/` and `lib/adapters` first.

### Corrections made while preparing the move

The catalogue in `lib/quarantine/index.mjs` is what counts. Left out of it, against the table above:

- `last-verification-*.iso`, `ukb-processes.json`, `ukb-logs`, `batch-debug.json`: live state.
- `ontology-debug.log`, `semantic-analyzer-debug.log`, `etm.log`: old, but code still writes them.
  They go with the logs (B).
- `.observations/token-usage.db`: 991 rows of semantic-analysis usage (2026-09-08 to 10-01, 92 M
  input tokens) without an exact match in the live database. Explain that first.
- `.data/llm-proxy`, the empty `token-usage.db` files: the proxy recreates them when
  `LLM_PROXY_DATA_DIR` is unset. Fix the fallback in rapid-llm-proxy first.
- `kb/knowledge-export`, `var/observation-{dedup,reobserve}`, `var/migrate-cold-store`: named by code
  or scripts that still work.
- The retired LevelDB folders keep their own guard (`retire-leveldb.mjs`).

Removed with their data: `KnowledgeQueryService` and the classes around it, and the one-off scripts
that opened the old SQLite store or the frozen exports.

## Quarantine and guard

1. Fix or remove the code that still names an item (the bold rows), so a hit means a surprise.
2. Move items to `~/.coding/quarantine/<date>/`, with a manifest: old path, size, checksums, reason.
   Not inside the repo or a Spotlight-indexed folder.
3. Leave a decoy at each old path: a read-only folder with one marker file.
   - **Write**: fails at once with a permission error; a changed or replaced decoy is reported.
   - **Read**: opening a file moves its access time (checked on this Mac: APFS does this). Spotlight
     and `git status` only move the folder's own time, which is ignored. A security scanner opens
     every new file once, which the move waits out.
   - Checking only whether a path *exists* leaves no trace. The build test (4) covers that side.
4. A test fails the build when source code names a quarantined path.
5. The health dashboard shows it, by extending the existing retired-LevelDB check.
6. Delete after 30 days without a hit, and after one full run of each: UKB workflow, experiment,
   kgbench, install, update. Deleting is asked for separately.

## Target structure

```
<project>/<learned data>/       one private git repo per project (*-history)
  transcripts/YYYY/MM/          session transcripts
  classification/               how sessions were assigned to projects
  observations/YYYY-MM.json     observations and digests
  graph/<project>.json          insights and entities
  documents/                    insight documents and diagrams
  usage/                        token usage

~/.coding/data/<scope>/var/     this machine only, never shared
  store/ measurements/ experiments/ cache/ state/ logs/

coding/config/                  everything shipped: ontologies, test definitions
```

Every path comes from `lib/paths`; the test above also rejects hand-built paths.

## D1 (decided 2026-12-30: `.coding/`): what the learned-data folder is called

- **`.coding/`** (now, decided 2026-10-03). Unique to coding, already in 22 projects.
- **`.data/`** (asked for 2026-12-30). A generic name: `rapid-automations`, `rapid-llm-proxy` and
  `operational-knowledge-management` already have a `.data/` of their own, tracked in the last one.
  In coding itself `.data/` must first be emptied of shipped files, because a folder cannot be both
  part of the public repo and a private repo. Moves 22 checkouts, the container mounts and every
  other user's checkout.

Either way the structure inside is the same, and coding ends up with one such folder.

## *-history or *-knowledge

They are linked, one way: digest → observation ids; observation → transcript path. In December's
file 560 of coding's 899 observations also hold the raw messages. Knowledge is usable without the
transcripts, so the only real difference is who may read it.

Recommendation: one `*-history` repo per project. Make a `*-knowledge` repo only for a project whose
insights go to someone who must not read the transcripts. `coding share` does that already and
strips raw messages.

## Order of work

1. D1. 2. Remove dead readers and the proxy fallback. 3. Quarantine C with the guard.
4. Move B out of `.data`. 5. Reshape A, one project first, then the rest. 6. Delete after the wait.
7. Then the earlier plan: automatic push, joining by URL, membership record, docs and slide.

## Run snapshots (done 2026-12-30)

29.1 GB → about 11 GB on disk, 379 → 343 snapshots; free disk space 36 → 54 GB. Removed: the
`.planning` and LevelDB copies in every snapshot (no restore reads them) and 36 snapshots nothing
names. `smoke-spec` stays: it is the baseline of all committed mine-specs. 260 identical files share
space as APFS clones (checksums verified). A sandbox restore of `smoke-spec` was byte-identical twice.
List: `~/.coding/data/<scope>/var/run-snapshots-cleanup-2026-12-30.json`.

## Emptying `coding/.data`: steps

Each step: code, tests, move the data, restart what uses it, check, then the next.

1. **Host daemons' logs and state** (done 2026-12-30) → `var/logs`, `var/state`: `logsDir()` /
   `stateDir()` in `lib/paths`, placeholder `__CODING_VAR__` in the launchd and systemd templates.
   The daemon installers carry old files over (`lib/runtime/move-out-of-repo.mjs`). The health
   coordinator trims logs over 20 MB to their last 5 MB, hourly. The context-turns sweeper no longer
   logs every fresh file. Snapshots no longer copy `.planning`.
   `digest-refs-sweeper` failed at every run (its input had moved) and is retired: job and scripts in
   `~/.coding/quarantine/digest-refs-sweeper`, its log under the quarantine guard.
2. Evaluation data → `var/`, in two parts:
   a. (done 2026-12-30) `kb-eval`, `kb-ab-sampler` output, `redteam`, `retrieval-captures`,
      `prompt-classifier`, `intent-spine`, `routing-proof`: `evalDir()` in `lib/paths`, moved by
      `lib/runtime/move-out-of-repo.mjs`. 336 files, checksums equal.
   b. (done 2026-12-30) `experiments`, `kgbench` → `experimentsDir()`, `kgbenchDir()`; new restore
      sandboxes → `var/run-restores` (outside the repo, so they no longer find its `node_modules`;
      experiment cells already ran that way). One module, `lib/experiments/run-dirs.mjs`, says where
      runs are and refuses a run folder outside. The mover leaves a folder that has a live run.
      No image rebuild was needed: `lib/experiments` and `lib/kgbench` are bind-mounted, and their
      API runs in obs-api on the host. `docs/puml/experiment-measurement-architecture.puml` still
      draws the experiment store as LevelDB: step 7.
   After a merge that replaces `integrations/system-health-dashboard/server.js`, restart the container:
   the single-file mount keeps the old file, and a restart of the program alone fails.
3. **Caches** (done 2026-12-31): `graphify`, `codegraph`, `fastembed-cache` → `var/cache/{graphify,codegraph,fastembed}`:
   `cacheDir()` in `lib/paths`. The container mounts them, so `prepareMounts` (`lib/docker/mounts.mjs`)
   moves them right before a container is created; `coding update` therefore still carries them once.
   `.data/graphify/metadata.json` is no longer tracked. Left for step 4, together with the other
   changes in the submodule: the path semantic-analysis falls back to when `GRAPHIFY_OUT` is unset
   (compose and obs-api set it), and its message. The diagrams (`docs/puml`) follow in step 7.
4. **Workflow state shared with the container** (done 2026-12-31): progress, abort, checkpoints, timing,
   reports, `trace-history`, `ukb-*`, `entity-embeddings.json` → `var/workflow` (`workflowDir()`);
   `agent-sessions`, the weekly `last-*.iso` marks, `llm-usage-costs.json` → `var/state`; `logs/` and the
   loose logs → `var/logs`. Moved by the daemon installers and by `prepareMounts`; the last write wins.
   Another project's repo keeps its reports in its own `.data/`. Nothing writes `workflow-logs` (225 MB)
   and `workflow-exit.log` since the separate runner went (2026-09); the reader is removed, the files
   are for step 6, with `batch-debug.json`.
5. **Shipped files → `config/`** (done 2026-12-31): `ontologies`, `ontologies-experiment`,
   `kb-ab-sampler/{specs,mine-specs}`, `kb-eval/baselines`. The container mounts `config/ontologies`
   read-only (nothing writes there). `knowledge-config.json` had no reader and is gone; the codegraph
   gate result is in `docs/benchmarks/code-graph`, its index sidecar next to the index. Nothing under
   `.data/` is tracked, `coding update` does not carry the old copies, and experiment sandboxes are
   stripped of `config/kb-ab-sampler` and `config/kb-eval` (both spell out graded answers).
6. **Leftovers quarantined, mount dropped** (done 2026-12-31): `workflow-logs`, `workflow-exit.log`,
   `batch-debug.json`, the ontology suggestions, the strays of the proxy tools. The container has no
   `/coding/.data` any more; its user comes from the owner of `/coding/data`. On the host `.data/` holds
   only decoys until the quarantine is deleted (step 7, from 2027-01-30 on, asked for separately);
   `quarantine.mjs status` and the health card report any new entry in it. Live places that still used it
   moved: model probe results, avenue worktrees (`var/avenues`), the token scripts' default database.
   Still naming old `.data/knowledge-export` or `observation-export` paths: one-off scripts, `bin/{clean,fix}-knowledge-base`,
   the copilot adapters and four semantic-analysis agents. They only read, and find nothing.
7. **Dead readers and diagrams** (done 2027-01-01): 13 one-off scripts and modules, 4 files of semantic-analysis
   and the old export readers in its agents are gone; 29 diagrams shown nowhere are deleted, the 16 on the
   site and in the README show the present storage. Left: pages under `docs/` from before the site
   (continuous learning, GraphDB migration, memory systems, …) with their own old diagrams; text and picture
   agree there, both describe the system of 2025.
8. From 2027-01-30: delete the quarantine if it stayed quiet (asked for separately).

## The other runtime folders (2027-01-01)

| Was | Is |
|---|---|
| `.logs/`, `logs/` | `var/logs` (`logsDir()`); the status line's files → `var/state/statusline` (`statusLineDir()`); prompt traces of the knowledge workflow → `var/logs/prompt-traces` (`promptTracesDir()`), deleted after 14 days by the health coordinator |
| `.health/` | `var/state/transcript-monitor` (`transcriptMonitorDir()`) |
| `.mcp-sync/violation-history.json` | `var/state`; the container reads it through its mount of the data home, the extra mount is gone |
| `.pids/`, `.services-running.json`, `.live-process-registry.json` | `var/state` (`stateFile(name)`) |
| `<project>/.observations/pi-sessions` | `var/pi-sessions/<project path>` (`piSessionsDir()`), moved per project once pi has been idle for a day |
| `.observations/config.json` | `config/observations.json` |
| `.observations/consolidation-heartbeat.json` | `var/state` |

Moved by `moveCheckoutFiles()` and `movePiSessions()` in `lib/runtime/move-out-of-repo.mjs`, which the
daemon installers run. A path in `config/health-verification-rules.json` that starts with `var:` lies in
the data home. `tests/runtime` rejects new code that names one of the old folders.

Removed: the deployment script of the old LSL system with its `.lsl/config.json`, `AgentAgnosticCache`,
the event logger, the violation capture service, and the buffer between the PostToolUse hook and the live
logging coordinator. The coordinator generated the hook as CommonJS inside this ES-module repo, so it never loaded. The
hook is unregistered since 2027-01-02, on the host and in the box policy; an empty `scripts/tool-interaction-hook-wrapper.js`
stays until no session from before is left.

Quarantined: `.cache`, `.claude-resume`, `.spec-workflow`, `.ruff_cache`, `.lsl`, the old verifier's
files, and `.observations/token-usage.db`: 991 calls of semantic-analysis (2026-09-08 to 10-01, 95 M
tokens). Two were already in the live database, from the Claude transcripts; the other 989 were
imported on 2027-01-01, marked `tool_call_id = 'import:observations-token-usage:<old id>'`. The old
format did not separate cached input, so their cost at list price is too high. The hourly JSON exports
do not contain them: a token database rebuilt from the exports needs the import again.

## Per-launch files, old folders elsewhere, teams (2027-01-02)

- `.coding/runtime`, `.coding/claude-plugin`, `<project>/.coding/session-state.json` → `var/state/{features,launch,last-session}`
  (`featuresSnapshotFile()`, `launchConfigDir()`, `lastSessionFile()`). The container mounts `var/state/features` where it
  mounted `.coding/runtime`. `removeLaunchFiles()` drops the old copies once no running session uses them.
- On the host the embedding model is read from `var/cache/fastembed`; `local_cache/` in the checkout is then unused.
- Old `.specstory/` folders in nine other projects and in `_work` (checked by checksum): no current transcripts in them. They
  hold classification logs, trajectories and archives of 2025 and early 2026, mostly tracked in those projects' own
  git repos. Left alone: removing them is a commit in each of those repos.
- Step 5 of "Order of work" (renaming the folders inside `.coding/`) is dropped: it touches every project's repo and gains little.
- Step 7 there: joining by URL is `coding team join` (`lib/teams/membership.mjs`), with docs and slide. Open: the video.
