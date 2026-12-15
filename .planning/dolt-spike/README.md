# Dolt spike — findings

**Run:** 2026-12-14 · Dolt 2.8.3 · Node 25.8 · mysql2 3 · graphology 0.25.4 · classic-level 3
**Data:** copy of the live coding KB (`~/.coding/data/coding/kb/knowledge-graph/exports/general.json` + `projects/*.json`, merged with km-core's own `mergeGraphs`) — **3,196 entities, 19,862 relations**, all `(from, type, to)` triples distinct.
**Scripts:** this folder (see "Reproduce" at the end). **Plan:** [`../dolt-persistence-plan.md`](../dolt-persistence-plan.md). Nothing in the repo or the live data home was written.

## Question

Can Dolt replace km-core's persistence layer — the LevelDB `graph:state` blob
(`lib/km-core/src/store/persistence.ts:109`), the per-domain JSON exports that
travel through git, the union merge with tombstones (`store/merge.ts`) and the
git-tag snapshots (`snapshots/SnapshotManager.ts`) — without giving up
graphology as the in-memory graph?

## Schema used

```sql
entities (id PK, name, entity_type, ontology_class, layer, description LONGTEXT,
          created_at, updated_at, valid_from, valid_until, role,
          created_by JSON, legacy_id JSON, enriched_context JSON, metadata JSON,
          embedding JSON, extra JSON,            -- extra = any attribute not mapped to a column
          KEY(ontology_class), KEY(name(191)))
relations (from_id, type, to_id, metadata JSON, created_at, valid_from,
           PRIMARY KEY (from_id, type, to_id), KEY(to_id))
```

`(from, type, to)` as primary key matches the identity `merge.ts` already uses
for relations (graphology edge keys are per-process and are not identity).
`createdBy` must be JSON — it is an object on part of the data.

## Results

### Fidelity, size, speed

| Measure | Dolt (via `dolt sql-server` + mysql2) | Today (LevelDB `graph:state` blob) |
|---|---|---|
| Round-trip | 3,196 / 3,196 entities identical (order-insensitive) | — |
| Bulk load + first commit | 1.1 s | — |
| On-disk size | 25 MB; 12.2 MB after `dolt_gc` with 203 commits | 89 MB after 200 writes, before compaction |
| Hydrate into graphology (median of 5) | 90 ms | 104 ms |
| 200 single-entity writes | **9.4 ms/write, +2.5 MB** (one Dolt commit per write) | **149 ms/write, +61 MB** |
| 3-hop out-reach from `Coding` (2,314 nodes) | 19.5 ms (recursive CTE) | 2.6 ms (graphology BFS) |

### Two machines, one remote, concurrent edits

m1 and m2 are clones of one file remote. Both edit, m1 pushes, m2 pulls.
The same edits run through `mergeGraphs([m2, m1])` with m2 five minutes newer.

| Scenario | Dolt `pull` | km-core `mergeGraphs` |
|---|---|---|
| S1 different columns of one entity | both kept | **m1's description lost** — newest copy wins whole |
| S2 same column, different values | conflict, base/ours/theirs in `dolt_conflicts_entities` | m2 wins silently |
| S3 delete vs edit | conflict (`modified` vs `removed`) | edit wins silently |
| S4 different keys of the `metadata` JSON cell | both kept (JSON auto-merge) | **m1's key lost** |
| S5 both sides add relations | both kept | both kept |
| S6 relation added to an entity deleted on the other side | no FK: merges to 1 dangling row. **With FK:** `dolt_constraint_violations_relations` reports it | **relation dropped**, not reported in `dangling` |

### Snapshot / restore / history (live server, no restart)

- `DOLT_TAG` → bulk-delete 301 Observations + 555 relations → commit.
- `SELECT … AS OF 'snapshot/…'` returns the pre-delete count instantly.
- `dolt_diff_stat(tag, HEAD)` gives exact per-table add/delete/modify counts.
- `DOLT_RESET('--hard', tag)` restores in **11 ms** on the running server. Today's restore needs a process restart (Phase 44 S-2).
- Per-entity change history: `dolt_diff_entities` (2 rows for an entity changed once). `dolt_history_entities` returns the row at **every** commit (201 rows), not only the commits that changed it.

## Gotchas found

1. **SQL decimal literals in JSON become strings.** `JSON_SET(metadata,'$.x',0.91)` stores `"0.91"`; `CAST(0.91 AS DOUBLE)` and JSON written by the app (`JSON.stringify` via mysql2) stay numeric. **Rule: JSON is written from the app, never patched with SQL literals.**
2. **JSON key order is not preserved.** Any test or fingerprint that compares serialized entities must canonicalize (km-core `fingerprint()` in `changesets/undo.ts` needs checking).
3. **mysql2 decodes JSON columns already.** A JSON string value comes back as a JS string — do not `JSON.parse` again.
4. **Dangling relations need a foreign key.** Without one, S6 merges silently; with `FOREIGN KEY (from_id|to_id) REFERENCES entities(id)` Dolt reports it as a constraint violation. The FK changes delete order (relations before entities) — `GraphKMStore.deleteEntity` already removes edges with the node.
5. **No embedded engine for Node.** The embedded driver is Go-only; Node talks MySQL protocol to `dolt sql-server`. Dolt already runs on this machine for `.beads`; for the coding-services container it is one more process (or sidecar).
6. **Commit granularity is a design choice.** Commit-per-write measured fine (9.4 ms); the natural unit is one commit per km-core changeset.

## Design implications

- **Keep graphology** as the read/traversal/clustering engine; Dolt replaces only what sits underneath (`PersistenceManager`, exporter-as-sync, `merge.ts`, `SnapshotManager`). Traversal through SQL is 7× slower and has no use here.
- **Write-through:** every `putEntity` / `addRelation` / `deleteEntity` / `batch` becomes row-level SQL inside a transaction. That removes the multi-MB blob rewrite, which caused the 4.6 GB / OOM-kill incident documented on `persistOnClose`.
- **One changeset = one Dolt commit**, author = producer. A changeset under review can live on a branch; `DOLT_PREVIEW_MERGE_CONFLICTS` gives the gate its conflict view; `DOLT_REVERT` replaces hand-built undo.
- **Sync:** `dolt push/pull` to a remote (file, DoltHub or self-hosted `dolt sql-server` remote) replaces JSON-in-git. Conflicts and constraint violations go to a review queue rather than being auto-resolved.
- **Snapshots:** the `/api/v1/snapshots` contract (Phase 44) can stay byte-identical, implemented with `DOLT_TAG` / `AS OF` / `DOLT_RESET`, with no `restartRequired`.
- **JSON export stays** as a read-only interchange and fallback for installs without Dolt; hydrate-from-JSON becomes import-into-Dolt.
- **Three consumers** (coding A, semantic-analysis B, OKM C) share `GraphKMStore`. The backend must be selectable per consumer during cut-over.

## Reproduce

```bash
S=<scratch dir>; mkdir -p $S/data $S/bench $S/a/kg
cp -R ~/.coding/data/coding/kb/knowledge-graph/exports $S/data/
cp .planning/dolt-spike/*.mjs .planning/dolt-spike/*.sh $S/bench/ && (cd $S/bench && npm init -y && npm i mysql2@3 graphology@0.25.4 classic-level@3)
(cd $S/a/kg && dolt init) && (cd $S/a && dolt sql-server --port 13306 --host 127.0.0.1 &)
cd $S/bench && node load.mjs 13306 && node perf.mjs 13306 && bash merge-dolt.sh $S \
  && node merge-kmcore.mjs && node ops.mjs 13306 && node gc.mjs
```

## Validation Architecture

How the implementation proves itself. Every check runs against a real `dolt sql-server`, never a mock.

| Dimension | Check | Pass criterion |
|---|---|---|
| Fidelity | Migrate the live merged export; read every entity back through the Dolt backend; compare field by field, key-order-insensitive | 100 % of entities and relations identical; counts equal source |
| Repository API parity | Run km-core's existing `GraphKMStore` test suite with the Dolt backend selected | Same pass set as the LevelDB backend |
| Write path | Single `putEntity` on the live-size KB, including commit | ≤ 20 ms median; no full-graph rewrite (rows changed = 1 in `dolt_diff`) |
| Hydrate | Cold open of the live-size KB into graphology | ≤ 150 ms median |
| Changesets | Apply a changeset → exactly one Dolt commit with producer as author; revert → `DOLT_REVERT` commit; entity back to prior state | Commit count and row state asserted |
| Snapshots | `POST /api/v1/snapshots`, mutate, `POST …/restore` on the running server | State equals tag; no restart; response shape still passes the Phase 44 Zod contract |
| History | `dolt_diff_entities` for an entity edited k times | k + 1 rows (added + k modified) |
| Referential integrity | Insert a relation to a missing entity | Rejected by FK |
| Multi-process coherence | Process 1 writes; process 2 (read-only store) reads | Process 2 sees the write on its next read |
| Crash safety | Kill `dolt sql-server` (SIGKILL) during a write burst; restart | Server starts; data equals last committed state; no manual repair |
| Consumers | grep: no coding/semantic-analysis consumer constructs a LevelDB-backed store | 0 matches outside km-core's own LevelDB backend + OKM |
| Container | `supervisorctl status dolt` RUNNING; health dashboard shows Dolt | Both true after `coding` restart |

Test infrastructure: one `dolt sql-server` per test run on a free port with a temp data dir, one database per test file (`CREATE DATABASE t_<uuid>`), torn down after the run.
