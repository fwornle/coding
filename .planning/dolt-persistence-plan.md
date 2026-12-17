# Plan: Dolt as km-core's persistence backend

**Status:** ready to implement · **Written:** 2026-12-14
**Evidence:** [`dolt-spike/`](dolt-spike/README.md) (measured on a copy of the live KB, scripts included)

## 1. Goal

Coding's knowledge stores move from LevelDB to Dolt. That covers consumer A (the online pipeline: obs-api, ObservationWriter, experiment KB, maintenance scripts) and consumer B (`integrations/semantic-analysis`):

- Entities, relations, records and tombstones are rows in a `dolt sql-server` running in the coding-services container.
- Every mutation is row-level SQL; there is no more whole-graph `graph:state` blob rewrite.
- One changeset = one Dolt commit, with the producer as author. Revert uses `DOLT_REVERT`.
- Relations are foreign-key checked.
- Per-entity history comes from `dolt_diff_entities`.
- Snapshot and restore use Dolt tags and work on the running server, with no restart.

Graphology stays the in-memory engine for reads, traversal and clustering. The JSON exports keep being written as the tracked, human-readable interchange.

**Why:** the spike measured, on 3,196 entities and 19,862 relations:

- **Writes:** 9.4 ms per write, against 149 ms and 24× more disk growth for LevelDB.
- **Hydrate:** about equal (90 ms vs 104 ms).
- **Merge:** a three-way merge per cell, where today's `mergeGraphs` silently loses concurrent edits and drops relations.
- **Restore:** 11 ms on the live server.

The live LevelDB was also corrupted on 2026-12-13 (`var/knowledge-graph/leveldb.corrupt-2026-12-13`).

## 2. Decisions (fixed)

| # | Decision |
|---|---|
| D-01 | Consumers A + B move now. OKM (system C, `_work/rapid-automations`) keeps km-core's LevelDB backend until its own follow-up. |
| D-02 | Hard cut-over for coding: no runtime backend flag. Migrate, verify, then coding stops opening LevelDB. Rollback is re-importing the JSON exports. km-core keeps its LevelDB backend only because OKM uses it. |
| D-03 | Old LevelDB directories are kept (not deleted) after migration. The migration prints their paths. |
| D-04 | `dolt sql-server` runs as a supervisord program in coding-services, with data in `${CODING_DATA_HOME}/var/dolt/`. It is published on **127.0.0.1:3850** only. |
| D-05 | One server, one database per store: `knowledge` (coding KB) and `experiments` (experiment KB). Connection details are resolved at the call site (`lib/paths`). **km-core never reads env vars** (existing rule D-28). |
| D-06 | Node client is `mysql2/promise` with a pool. Node never shells out to the `dolt` CLI. |
| D-07 | Tables: `entities(id PK …)`, `relations PK(from_id, type, to_id)`. Unknown attributes go to an `extra` JSON column, so nothing is lost. |
| D-08 | Foreign keys from `relations.from_id/to_id` to `entities.id`. Within one transaction, relations are deleted before their entity. |
| D-09 | JSON is written from the app (`JSON.stringify`). Never use SQL `JSON_SET` with literals, because decimal literals become strings. |
| D-10 | Comparisons ignore JSON key order, which Dolt normalises. (`changesets/undo.ts` `fingerprint()` already sorts keys.) |
| D-10a | `RecordStore` content (changesets, producer settings) moves to `records(prefix, id, value JSON)`. |
| D-10b | Tombstones move to `tombstones(kind, key, at, meta)`. The exporter still writes them into the JSON exports, because `merge.ts` stays for now. |
| D-10c | One outermost write call = one SQL transaction. Nested calls (`batch` ↔ `putEntity`) join the outer transaction. |
| D-11 | One changeset = one Dolt commit, authored `<producer> <<producer>@km-core>`. Writes outside a changeset are committed in debounced batches (5 s default). |
| D-12 | Snapshot ids keep the format `snapshot/<label>-<UTC-ts>`, now as Dolt tags. Old git snapshot tags are not migrated. |
| D-13 | Dolt is the shared source of truth, and each process's graphology is a cache. A process checks the database hash before reads and reloads when it changed. The single-owner rule for **writers** (`km-store-host.ts`) still applies. |

**Not in this plan:** `dolt push/pull` sync between machines (so `merge.ts` and the JSON-in-git exchange stay), OKM, changeset review on Dolt branches, and replacing graphology or Qdrant.

## 3. Ground rules for the implementation

- **No parallel versions:** no `DoltSnapshotManager`, `*V2`, `new*` or similar. Extend the existing classes.
- **Logging:** no `console.*` in source; the constraint hook blocks it. Use `process.stderr.write`, or `process.stdout.write` for a script's report.
- **SQL parameters:** every value is bound with `?`. Identifiers that can't be bound (database names, tags, commit hashes) are checked by regex before SQL is built:
  - database names: `^[A-Za-z][A-Za-z0-9_]{0,63}$`
  - commit hashes: `^[0-9a-v]{32}$`
  - tags: the existing snapshot id regex
- **No `REPLACE INTO`:** upserts use `INSERT … ON DUPLICATE KEY UPDATE`. `REPLACE` deletes the parent row and trips the foreign key.
- **Pass connections as variables:** e.g. `const dolt = doltConnection('knowledge'); new GraphKMStore({ dolt, exportDir, ontologyDir })`. A nested object literal inside the constructor call hides the call from the constraint-monitor `ontologyDir` rule. If the constraint regex flags `new ClassicLevel(` and similar, use `Reflect.construct` the way `migrate-sqlite-to-kmcore.mjs` does.
- **Submodules:** `lib/km-core` and `integrations/semantic-analysis` are submodules.
  - Commit inside each on a feature branch, then bump the pointer in coding.
  - Rebuild km-core (`cd lib/km-core && npm run build`) before coding or B code relies on new km-core API, since consumers import `dist/`.
  - Don't bump km-core's version (0.2.5): `tests/kb/km-core-version.test.mjs` pins OKM to the submodule version, and OKM is out of scope.
- **Tests:** tests run against a real `dolt sql-server` (temp dir, free port, one database per test) and never a mock. Tests that build a `GraphKMStore` directly to exercise consumer logic may keep the LevelDB backend. Tests that go through a coding consumer's own construction path use Dolt.
- **Commits:** use one-word `type(scope):` prefixes (`feat(km-core): …`, `test(kb): …`). Release notes drop commits without them.
- **Dependencies:** pin exact versions.
  - Proposed: `mysql2@3.25.0` (published 2026-11-29; the 3.26.x line saw a burst of patch releases in early December) and Dolt **v2.8.3** (the version the spike ran).
  - **Ask the operator to confirm both before installing.**

## 4. Steps

The order matters. Steps 1 and 2 are independent of each other; 5, 6 and 7 can run in parallel; so can 8, 9 and 10.

### Step 1 — km-core: `DoltPersistence` and schema (`lib/km-core`)

**Files:** `package.json`, `.github/workflows/ci.yml`, `src/store/dolt-schema.ts` (new), `src/store/dolt-persistence.ts` (new), `src/store/persistence.ts`, `tests/_helpers/dolt-server.ts` (new), tests.

1. **Dependency and CI.**
   - `npm install --save-exact mysql2@<approved>`. Leave `classic-level` in place.
   - The CI workflow installs Dolt 2.8.3 from the GitHub release (`dolt-linux-amd64.tar.gz`), verifies a pinned `DOLT_SHA256`, and runs `dolt version`.
2. **Test helper** `tests/_helpers/dolt-server.ts`:
   - `HAS_DOLT`.
   - `startDoltServer()`: temp dir; `DOLT_ROOT_PATH=<tmp>/root` with its own `user.name`/`user.email` (so the operator's global Dolt config is never touched); free port; `dolt sql-server --host 127.0.0.1 --port <p> --data-dir <tmp>/data`; poll `SELECT 1` for up to 20 s.
   - The returned server has `stop()` (SIGTERM), `kill()` (SIGKILL) and `start()` (respawn on the same data dir).
   - `createTestDatabase(server)` gives a database `t_<12 hex>` and a `drop()` for it.
   - Use one server per test file and no `globalSetup`, so the crash test can own and kill its server.
3. **`dolt-schema.ts`**: `DOLT_SCHEMA_STATEMENTS`, four `CREATE TABLE IF NOT EXISTS`:
   - `entities` — the spike's columns: `id` VARCHAR(64) PK, `name` VARCHAR(512) NOT NULL, `entity_type`, `ontology_class`, `layer`, `description` LONGTEXT, `created_at`, `updated_at`, `valid_from`, `valid_until`, `role`, and JSON columns `created_by`, `legacy_id`, `enriched_context`, `metadata`, `embedding`, `extra`. Keys `ix_class(ontology_class)` and `ix_name(name(191))`.
   - `relations` — `from_id`, `type`, `to_id`, `metadata` JSON, `created_at`, `valid_from`, **`valid_until`**, **`extra` JSON**; PK `(from_id, type, to_id)`; `KEY ix_to(to_id)`; constraints `fk_rel_from` and `fk_rel_to` referencing `entities(id)`. `valid_until` and `extra` fix a spike gap: Relation has `validUntil`, and unknown relation attributes must survive.
   - `records(prefix VARCHAR(128), id VARCHAR(255), value JSON, PK(prefix, id))`.
   - `tombstones(kind ENUM('entity','relation'), key VARCHAR(512), at VARCHAR(40), meta JSON, PK(kind, key))`.
4. **Lossless row mappers** `entityRow`/`relationRow`/`rowToEntity`/`rowToRelation`, ported from `dolt-spike/common.mjs`, with these rules:
   - `undefined` maps to NULL.
   - An explicit `null` goes into `extra` as `null`, so it survives the round trip.
   - `embedding: []` is stored rather than dropped.
   - Unknown attributes go to `extra`, which is spread last on read.
   - Output never contains a key with value `undefined`.
   - **mysql2 already decodes JSON columns, so don't `JSON.parse` them again.**
5. **`persistence.ts`**:
   - Extract `readMerged`'s body into an exported `readMergedSources(layout, base)`.
   - Add an `interface PersistenceBackend extends RecordStore` with `hydrate`, `readMerged`, `lastReport`, `persistGraph` and `close`.
   - `PersistenceManager implements PersistenceBackend`; LevelDB behaviour is unchanged.
6. **`dolt-persistence.ts`**, `class DoltPersistence implements PersistenceBackend`.
   - **Options:** `DoltStoreOptions = { url?, host?, port?, user?, password?, database, readOnly?, createDatabase?, commitDebounceMs? (5000), commitAuthor?, coherenceMs? (1000), poolSize? (4), connectTimeoutMs? (30000) }`.
   - **Database helpers:** `createDoltDatabase(opts)` and `dropDoltDatabase(opts)`, with the database name checked by regex.
   - **Connect:** create the pool, then retry `SELECT 1` with backoff from 250 ms to 4 s. On final failure throw an error naming `host:port/database` and pointing at supervisord program `dolt`. **Never include the password.**
   - **Schema:** `ensureSchema()` runs the statements and commits `km-core: schema` when `dolt_status` shows new tables. Read-only stores skip it and fail clearly if `entities` is missing.
   - **`readGraph()`:** rows → `SerializedGraph`. Edge key = `relationKey(from, type, to)`. Tombstone rows go to `attributes.kmTombstones`, in the exact `Tombstone` shape from `merge.ts`.
   - **`hydrate()`:**
     - `readGraph()`, then `readMergedSources(layout, base)`.
     - Unless read-only, `syncGraph(merged)`, which imports the JSON exports into Dolt, then commits `km-core: import JSON exports (<e> entities, <r> relations)` if rows changed.
     - Write exactly one stderr summary line.
   - **`syncGraph(target)`:**
     - Diff against `readGraph()` with canonical key-sorted JSON and write only the differences.
     - Skip relations whose endpoint is absent; those are merge's "dangling" set.
   - **`applyChanges(changes)`:**
     - Serialised by an internal mutex; one connection; one transaction.
     - Order: upsert entities (chunks of 200), upsert relations (chunks of 1000), delete relations (by triple plus the incident edges of deleted entities), delete entities, then upsert/delete tombstones.
     - Roll back on error.
   - **`replaceAll(graph)`:** one transaction that replaces entities, relations and tombstones and leaves records untouched.
   - **`RecordStore` methods:** keep the `PersistenceManager` reserved-prefix error (`record prefix 'graph' is reserved`). Read-only stores throw on put/delete.
   - `persistGraph()` is a no-op. `close()` ends the pool.

**Done when** the integration tests against a real server pass:
- **Schema:** two hydrates on an empty database leave one schema commit.
- **Foreign key:** a relation to a missing entity rejects and the transaction rolls back.
- **Fidelity:** a fixture entity with `createdBy` as an object, `legacyId`, `embedding: []`, `validUntil: null`, an unknown attribute, and `metadata.score = 0.91` read back as a number. Plus a relation with `validUntil` and an unknown attribute.
- **Records:** round trip, including the reserved-prefix error.
- **Tombstones:** present after a round trip.
- **Import:** a JSON import goes through once; a second hydrate imports 0 rows.
- **`replaceAll`:** leaves records untouched.
- **Read-only:** rejects writes and doesn't import.
- `tsc --noEmit` is clean, and the existing LevelDB `persistence.test.ts` is unchanged and green.

### Step 2 — Runtime: paths, container, health (coding)

**Files:** `lib/paths/data-home.cjs`, `lib/paths/index.mjs`, `docker/dolt-serve.sh` (new), `docker/supervisord.conf`, `docker/Dockerfile.coding-services`, `docker/docker-compose.yml`, `lib/kb/dolt-probe.mjs` (new), `scripts/process-state-manager.js`, `scripts/health-verifier.js`, `config/health-verification-rules.json`, `tests/helpers/dolt-test-server.mjs` (new), `.github/workflows/tests.yml`, tests.

1. **`lib/paths`:**
   - `DOLT_DEFAULT_PORT = 3850`.
   - `doltDataDir()` = `<var>/dolt`.
   - `doltConnection(database, env = process.env)` parses `KM_DOLT_URL` (default `mysql://root@127.0.0.1:3850`), decodes user and password, omits an empty password, validates the database name, and rejects any scheme other than `mysql:`. This is the one place that reads the env.
   - Update the layout doc block: `var/dolt/` is the live store; `var/knowledge-graph/leveldb` is the pre-Dolt store, kept until the operator deletes it.
   - Keep `graphDbDir` exported, because the migration reads it.
2. **`docker/dolt-serve.sh`** (POSIX sh, modelled on `graphify-serve.sh`):
   - `DATA=${CODING_DATA_HOME:-/coding/data}/var/dolt` and `DOLT_ROOT_PATH=$DATA/.doltroot`.
   - Set the global user only if unset.
   - `dolt init` any missing `knowledge` and `experiments` databases.
   - Copy `give_back()` so files stay owned by the host user, but stat `/coding/data`.
   - `exec dolt sql-server --host 0.0.0.0 --port ${DOLT_PORT:-3850} --data-dir "$DATA"`. Binding 0.0.0.0 inside the container is fine; compose limits the host side to 127.0.0.1.
3. **`supervisord.conf`:** add `[program:dolt]`.
   - `command=/usr/local/bin/dolt-serve.sh`, `priority=40` (before semantic-analysis at 100).
   - `stopsignal=TERM`, `stopwaitsecs=30`, `autorestart=true`.
   - Log to stdout/stderr.
   - One protocol comment line: `; MySQL protocol on :3850 — NOT MCP …`.
4. **Dockerfile:**
   - Pinned install: `ARG DOLT_VERSION=2.8.3`; amd64/arm64 chosen from `TARGETARCH`; sha256 pinned per architecture; downloaded through the build proxy like the other downloads.
   - Then `dolt version`.
   - Copy `dolt-serve.sh` into the image.
   - `ENV DOLT_PORT=3850` and `EXPOSE 3850`.
5. **Compose:**
   - Port `"127.0.0.1:3850:3850"`.
   - Env `DOLT_PORT=3850` and `KM_DOLT_URL=mysql://root@127.0.0.1:3850`.
   - No new volume: `var/dolt` is under the existing data-home mount.
6. **Health:**
   - `lib/kb/dolt-probe.mjs` → `probeDolt({host, port, timeoutMs})` reads the MySQL handshake: byte 4 = `0x0a`, then the version string. It never throws, and adds no mysql2 dependency in the coding root.
   - `process-state-manager.js` probes next to Qdrant.
   - `health-verifier.js` gets a `dolt_availability` block, copied from `qdrant_availability`.
   - Add the rule to `health-verification-rules.json` with severity `error`.
7. **Test harness** `tests/helpers/dolt-test-server.mjs` → `ensureDoltForTests()`.
   - If `KM_DOLT_URL` is already set, reuse it.
   - Otherwise start a temp server on a free port, set `KM_DOLT_URL`, kill it on exit, and memoise per process.
   - Fail with a clear "install Dolt 2.8.3" message when `dolt` is missing.
   - CI installs Dolt the same way as km-core.

**Done when:**
- The `doltConnection` unit tests pass: default, `KM_DOLT_URL` with credentials, bad database name, bad scheme.
- The compose contract test asserts `127.0.0.1:3850:3850` and no `0.0.0.0:3850`.
- The probe tests pass: valid handshake, no listener, error packet.
- `sh -n docker/dolt-serve.sh` is clean.

### Step 3 — `GraphKMStore` on Dolt with write-through (`lib/km-core`)

**Files:** `src/store/GraphKMStore.ts`, `src/store/types.ts`, `src/index.ts`, `tests/unit/graph-store.test.ts`, new `tests/integration/dolt/store-write-through.test.ts`.

1. **Backend option:**
   - `dbPath` becomes optional; add `dolt?: DoltStoreOptions`.
   - Pass exactly one, otherwise throw `GraphKMStore: pass exactly one of dbPath (LevelDB) or dolt (Dolt)`.
   - Getters `backend: 'leveldb' | 'dolt'` and `readOnly`.
   - `persistOnClose` has no effect on Dolt.
2. **Read-only:** export `StoreReadOnlyError`. Every public mutation (`putEntity`, `deleteEntity`, `addRelation`, `removeRelationByKey`, `batch`, `mergeAttributes`, `restore`, `reloadSources`) throws it first on read-only stores.
3. **Write journal (D-10c):** an `AsyncLocalStorage<WriteJournal>`.
   - The journal tracks touched entity ids, relation triples and tombstone keys.
   - `writeScope(fn)`: if a journal is active, just run `fn` (it joins the outer transaction). Otherwise run `fn` under a new journal, then build `DoltChanges` from the **current graph state** of every touched key (present → upsert, absent → delete) and `applyChanges` once.
   - Use `AsyncLocalStorage` and not a depth counter, so concurrent independent calls stay separate.
   - **On failure** (`fn` or `applyChanges` throws): reload the graph from Dolt (`reloadFromDolt()`), then rethrow.
4. **Touch points:**
   - Wrap every public mutation in `writeScope`.
   - `putEntity` touches its entity; its supersession branch's nested `batch`/`addRelation` joins automatically.
   - `deleteEntity` touches every incident relation **before** `dropNode`, plus the entity and its tombstone.
   - `addRelation` (both branches) and `removeRelationByKey` (resolve the triple before dropping, plus its tombstone).
   - The inline relation drop in `batch`, `mergeAttributes`, and anything that mutates `kmTombstones`.
   - Event emission and `exporter.scheduleExport` stay where they are.
   - With LevelDB everything here is a no-op.
5. **Lifecycle:**
   - `open()`: Dolt hydrate already imports. If tombstone pruning removed entries, sync them back.
   - `restore()` and `reloadSources()`: `syncGraph(graph.export())`.
   - `close()`: Dolt skips `persistGraph`, flushes the exporter, then closes the pool.
6. **Exports from `index.ts`:** `DoltStoreOptions`, `createDoltDatabase`, `dropDoltDatabase`, `StoreReadOnlyError`.

**Done when:**
- **Both backends:** `graph-store.test.ts` runs on both via `describe.each(['leveldb', 'dolt'])` with **no assertion changes**. Only tests that inspect LevelDB files are skipped on Dolt, each with a reason.
- **Write-through suite:**
  - One `putEntity` on a 500-entity store gives `dolt_diff('HEAD','WORKING','entities')` count = 1.
  - A batch (3 puts, 2 relations, 1 removal) calls `applyChanges` once.
  - The supersession put calls `applyChanges` once.
  - Deleting an entity with 3 relations raises no FK error and leaves a tombstone row.
  - With `applyChanges` mocked to reject once: the write rejects, memory reloads from Dolt, and the next write succeeds.
  - A read-only store rejects writes.
  - `restore` is idempotent (0 rows the second time).
  - Two concurrent puts give two separate transactions.

### Step 4 — Versioning, coherence, crash safety, performance (`lib/km-core`)

**Files:** `src/store/dolt-persistence.ts`, `src/store/GraphKMStore.ts`, `src/store/types.ts`, `src/index.ts`, `tests/_helpers/dolt-writer-child.ts`, `tests/integration/dolt/{versioning,coherence,crash-safety,performance}.test.ts`.

1. **`DoltPersistence` primitives** (regex-check hashes and tags before building SQL):
   - `commit(message, author)` → `CALL DOLT_COMMIT('-a', '-m', ?, '--author', ?)`; "nothing to commit" → `{committed: false}`.
   - `headHash()` (`HASHOF('HEAD')`) and `dbHash()` (`DOLT_HASHOF_DB()`; if 2.8.3 lacks it, use the `@@<db>_working` session variable and note it).
   - `createTag`, and `listTags(prefix)` from `dolt_tags`.
   - `resetHard(ref)`: save `records` rows, `DOLT_RESET('--hard', ?)`, write records back, commit if changed. A restore must not roll back changeset records.
   - `commitTouches(hash)` via `dolt_diff('<hash>~1','<hash>',<table>)`.
   - `revert(hash)` → `DOLT_REVERT`. On error, `DOLT_RESET('--hard')` and rethrow.
   - `entityHistory(id)` from `dolt_diff_entities` (excluding `WORKING`), joined to `dolt_log`.
2. **Store API.** All of these return null or "not-versioned" on LevelDB and never throw there.
   - `versioned`.
   - **Debounced commit:** after each successful outermost `applyChanges`, an `unref()`ed timer (`commitDebounceMs`; 0 = immediately) commits `km-core: <n> write(s)`. `close()` makes the final commit.
   - **`commitVersion(message, author)`:** waits for in-flight writes, cancels the timer, and commits with author `<name> <<name>@km-core>` (name sanitised to `[A-Za-z0-9._-]`).
   - **`createSnapshotTag`** (allowed on read-only stores) **and `listSnapshotTags`.**
   - **`restoreToTag(name)`:** commit pending writes, `resetHard`, `reloadFromDolt`, emit `store:reloaded`, schedule a JSON export.
   - **`revertCommit(hash, scope)`:**
     - Commit pending writes first.
     - **Refuse with `outside-scope`** if the commit touched any entity or relation outside `scope`, or any record row. Dolt's working set is shared by all writers on the branch, so one commit can carry another writer's rows.
     - Otherwise `revert`, reload and emit. A failure returns `conflict`.
   - **`entityHistory(id)`.**
   - **`toSerialized()`:** a copy of the live graph, for the migration's verification.
3. **Coherence (D-13):**
   - `ensureFresh()` runs at the start of every public read and every outermost write scope.
   - At most every `coherenceMs` (default 1000; 0 = every read) it compares `dbHash()` with `lastSeenHash`.
   - On a difference it does a **full reload** (90 ms measured), emits `store:reloaded` and schedules an export if writable. It also does a full reload as a 60 s backstop.
   - Concurrent calls share one in-flight reload.
   - **Own writes don't trigger reloads:** `applyChanges` returns `{before, after}` hashes. If `before === lastSeenHash`, adopt `after`; else mark the cache stale.
   - Public `refresh()`.
   - Read-only stores take the same path but never export.

**Done when:**
- **Versioning:**
  - The debounce folds 2 writes into 1 commit.
  - `commitVersion` uses the right author, and a second call with nothing pending makes no commit.
  - A tag, then 3 mutations, then `restoreToTag` restores the **same** store instance; records written after the tag survive.
  - In-scope revert works; out-of-scope revert is refused with nothing changed.
  - History: 1 `added` + 3 `modified`.
  - An injected hash like `x; DROP TABLE entities` is rejected before any SQL runs.
  - A LevelDB store reports "not versioned".
- **Coherence:**
  - Same process: a read-only reader with `coherenceMs: 0` sees the writer's put.
  - **A second OS process** (child script via `npx tsx`) writes, and the parent sees it on its next read.
  - 5 own writes and reads cause 0 reloads.
  - 20 reads leave `dolt_status` empty (reads never write).
- **Crash safety:**
  - A burst of 200 puts with `server.kill()` (SIGKILL) after about 100 acknowledged.
  - Restart on the same data dir with no repair step.
  - Every acknowledged id is present. If Dolt only guarantees committed data across SIGKILL, assert state = last commit with no partial rows instead, and write down what was measured.
- **Performance** (skipped in CI): a synthetic graph of 3,200 entities (30 % with 384-dim embeddings) and 20,000 relations:
  - hydrate median **≤ 150 ms**;
  - put + commit median **≤ 20 ms**;
  - reload time reported.

### Step 5 — Changesets as Dolt commits (`lib/km-core`)

**Files:** `src/changesets/{gate,types,gated-store}.ts`, `tests/integration/dolt/changesets-dolt.test.ts`.

1. **Types:** `ChangeSet.commit?: string`; `ChangeSetRevert.commit?` and `method?: 'dolt-revert' | 'undo-ops'`.
2. **Commit message:** `changesetCommitMessage(cs)` = `<kind>: <first line of rationale, ≤72 chars> [<id>]`. `ChangeSet` has no title field, so the title is derived.
3. **`gate.apply()`** on a versioned store:
   - **Before** capturing undo, commit pending writes: `commitVersion('km-core: pending writes before <id>', 'km-core')`.
   - **After** applying, commit `commitVersion(changesetCommitMessage(cs), cs.source)` and store `cs.commit`.
   - The changeset **record** is saved after that commit, so it lands in the next commit. This keeps `DOLT_REVERT` of the changeset from reverting its own record.
4. **`gate.revert()`:** keep all existing checks.
   - If `cs.commit` exists, call `revertCommit(cs.commit, scope from cs.undo)`.
   - If that reverts, record `method: 'dolt-revert'`.
   - Otherwise log the reason, run the existing `undoOps`, commit `revert: …` as `cs.source`, and record `method: 'undo-ops'`.
   - Changesets without `commit` (older ones, or LevelDB) behave exactly as today.
5. **Gated store:** `gated-store.ts` hides `commitVersion`, `restoreToTag` and `revertCommit`. Gated writers can't step around the gate; migrations use `.raw`. If the wrapper is a Proxy, refuse these three names explicitly.

**Done when:**
- An accepted changeset (2 entities + 1 relation) makes exactly one commit, with the derived message and `online-learning <online-learning@km-core>` as author.
- `cs.commit` is persisted in the record.
- Revert produces a `Revert…` commit and removes the rows.
- The fingerprint holds after reopen: no false conflict caused by key order.
- Outside-scope, the revert falls back to undo-ops and still makes a commit.
- A changeset without `commit` reverts via undo-ops.
- A direct write just before an apply lands in its own pre-flush commit, not in the changeset commit.

### Step 6 — Snapshots on Dolt tags, history endpoint (`lib/km-core`)

**Files:** `src/snapshots/{SnapshotManager,index}.ts`, `src/api/handlers/{snapshots,entities}.ts`, `src/api/{router,contracts,index}.ts`, `src/index.ts`, `tests/integration/dolt/snapshots-dolt.test.ts`.

1. **`SnapshotManager` options:** `{ exportDir } | { store }`.
   - `exportDir` is the git-tag backend, kept byte-for-byte for OKM.
   - `store` is the Dolt-tag backend and requires `store.versioned`.
   - Getter `backend: 'git' | 'dolt'`.
2. **Dolt branch** — same validation and messages as the git branch:
   - **create:** label regex; same tag name; `commitVersion('snapshot: <label>')` unless the store is read-only; `createSnapshotTag`; return the Phase 44 shape `{ id, label, timestamp, commit_sha, message, domains_present: [] }`.
   - **list:** from `listSnapshotTags('snapshot/')`.
   - **restore:** id regex plus `confirmDestructive`; the tag must exist; `restoreToTag`; return `{ restored: true, id, commit_sha }`.
3. **Snapshot handler:**
   - The store is versioned → Dolt manager. Else `snapshotDir` given → git manager. Else a GET-only stub.
   - Creating a snapshot still calls `exportJson()`.
   - **The Dolt restore response has no `restartRequired` or `restartCommand`**; the git response is unchanged.
   - Update the router JSDoc.
4. **History endpoint:** `GET /entities/:id/history` → `{ success: true, data: EntityHistoryEntry[] }`. A non-versioned store gets 501 `entity history requires a Dolt-backed store`. It's also registered on read-only routers.
5. **Contracts:** `EntityHistoryEntrySchema` and `EntityHistoryResponseSchema` in `contracts.ts`, exported. Rebuild `dist`.

**Done when** HTTP tests on a Dolt-backed store pass:
- create → 201 with the Phase 44 shape;
- after a mutation: restore without confirm → 400; with confirm → 200 with no `restartRequired`, and the **same** store instance shows the restored entities;
- list is newest first;
- an invalid id (`snapshot/../../x`) is rejected with nothing executed;
- history returns 3 entries and passes Zod;
- a LevelDB store gets 501.

The existing git `snapshot-roundtrip` and `api-router` tests are unchanged and green.

### Step 7 — Migration script (coding)

**File:** `scripts/migrate-kb-to-dolt.mjs` (header modelled on `migrate-sqlite-to-kmcore.mjs`), plus `tests/kb/migrate-kb-to-dolt.test.mjs`.

**Flags:**
- `--store=knowledge|experiments|all` (default all)
- `--dry-run`
- `--verify` (verify only)
- `--exports-only` (skip LevelDB; use after a corruption)
- `--layout=owner|domain` (default `owner` = obs-api's layout)
- `--repo=<dir>`
- `--leveldb=<dir>` (source override, for rehearsals)
- `--database=<name>` (single-store only)
- `--help`

**Exit codes:** 0 ok or already migrated; 1 verification mismatch; 2 usage, connection or source error. JSON report on stdout, progress on stderr.

**Per store:**
1. **Read the sources.**
   - LevelDB via `ClassicLevel`: `graph:state`, plus every other key as a record (`prefix:id`, JSON value).
   - **If LevelDB is locked or unreadable, exit 2** with "stop obs-api / container writers, or use `--exports-only`".
   - All JSON files from the layout.
   - `merged = mergeGraphs([leveldbState, ...json])`.
2. **Open the target:** `doltConnection(<db>)` with `createDatabase: true` and `commitDebounceMs: 0`.
3. **Idempotent:** if verification already passes, report `already-migrated` and write nothing.
4. **Write:**
   - `store.restore(merged)` (bypasses the gate by design: bulk import of already-curated data), then `putRecord` each LevelDB record.
   - `commitVersion('migration: LevelDB + JSON exports → Dolt (<store>)', 'migrate-kb-to-dolt')`.
   - **Never call `exportJson`.** The migration leaves every export file untouched.
5. **Verify** with a fresh read-only store and `toSerialized()`:
   - equal id sets and relation-key sets;
   - **exact** canonical JSON per entity and relation;
   - equal tombstone keys;
   - equal record counts per prefix.
   - List up to 20 mismatches.
6. **Report** counts and the kept LevelDB paths. **Never delete anything:** no `rmSync`, `unlink` or `rm -rf` in the file.

**Done when** tests on a throwaway server pass:
- migrate a LevelDB + JSON fixture with records;
- a rerun reports `already-migrated` with no new commit;
- `--verify` passes;
- a tampered row makes `--verify` exit 1;
- a locked LevelDB exits 2;
- `--exports-only` works;
- export files are byte-identical afterwards.

### Step 8 — Coding consumers on Dolt

**8a. obs-api** (`scripts/observations-api-server.mjs`):
- `KG_DOLT = doltConnection('knowledge')`; construct with `dolt: KG_DOLT` instead of `dbPath`.
- **Retry init:** if init fails, reset `_kmStoreInit = null` so the next request retries, because Dolt may start after obs-api. Log the error without the password.
- Mount the km-core routes **without** `snapshotDir`/`restartCommand`.
- `/stats` `activeSnapshot` comes from `new SnapshotManager({ store })` when the store is versioned.
- Startup log line `km-core Dolt: host:port/knowledge`.

**8b. `scripts/kb-snapshot.mjs`:** keep the git tags of the JSON exports, which are still the sync path. Add `snapshotDolt({ label: 'weekly' })`: a read-only store plus `SnapshotManager({ store }).createSnapshot`. A Dolt failure never fails the git snapshots.

**8c. ObservationWriter:**
- `kmStoreDbPath` → `kmStoreDolt` (a connection object).
- The default `kmStoreExportDir` becomes `graphExportsDir()`.
- Update the comments and mentions in `SpecstoryBatchConverter.js` and `enhanced-transcript-monitor.js`.

**8d. Experiment KB** (`lib/experiments/store.mjs`):
- `openExperimentStore({ repoRoot, readOnly, dolt })`.
- Database `experiments` for the repo itself, else `experiments_<sha256(repoRoot)[:12]>`, which keeps per-repoRoot isolation.
- `commitDebounceMs: 0`.
- Read-only opens are Dolt read-only stores. Drop `dbPath` and `persistOnClose`.
- Rewrite the JSDoc to describe current behaviour only; no incident history. Fix the comments in `experiment-api.mjs`.

**8e. Maintenance scripts:**
- **Writers** (`backfill-insight-mentions`, `backfill-l2-subsystem-class`, `backfill-project-tag`, `repair-ck-ontology-class`, `repair-rollup-parent-class`): `doltConnection(args.database ?? 'knowledge')`. Replace `--db-path` with `--database`. Header note: writers run only while obs-api is stopped, or through it.
- **`sync-graph-to-qdrant.js`:** read-only store, `--database`.
- **`reproject-online.mjs`:** throwaway database `reproject_<pid>_<ts>`, dropped in `finally`.

**8f. Repro sandbox:**
- `lib/repro/kb-capture.mjs` `hydrateSandbox` imports into a per-sandbox database `sbx_<sha256(sandboxDir)[:16]>` (never `knowledge`).
- It writes a marker file `knowledge-graph/dolt-database` and returns `{ hydrated, database, exportDir }`.
- `restore-snapshot.mjs` follows suit.
- `experiment-restore.mjs` excludes the marker from the digest instead of the old `leveldb/` subtree.

**8g. Constraint example:**
- In `config/constraints/constraint-monitor.yaml`, rewrite only the `suggestion:` example of the `ontologyDir` rule to the Dolt form (`const dolt = doltConnection('knowledge'); new GraphKMStore({ dolt, exportDir, ontologyDir })`). The pattern stays.
- `tests/kb/writers-gated.test.mjs` asserts that the rule still matches `new GraphKMStore({ dolt, exportDir: x })` and does not match it once `ontologyDir` is added.

**8h. Tests:**
- **New `tests/kb/dolt-consumers.test.mjs`:**
  - `openExperimentStore` works on Dolt and isolates per repoRoot;
  - a read-only open rejects writes;
  - ObservationWriter opens lazily from `kmStoreDolt` and creates no `leveldb` directory.
- **New `tests/integration/obs-api.dolt-snapshots.test.js` (jest):**
  - Inject a Dolt-backed store with `_testHooks.setKMStoreForTest` and mount obs-api's own routes (`mountV1RoutesForTest`).
  - `POST /api/v1/snapshots` → mutate → restore without confirm → 400 → restore with confirm → 200 with no `restartRequired`.
  - The same server shows the tagged state, and `/api/v1/stats` `activeSnapshot.hash` equals the tag's commit.
  - If that fails, fix obs-api, not the test.
- **Existing suites** (mechanical):
  - The 15 experiment suites, the seed fixture and `tests/repro/run-link.test.mjs` each get `await ensureDoltForTests()`.
  - The 4 ObservationWriter jest suites inject a `kmStore` instead of passing `kmStoreDbPath`.

### Step 9 — semantic-analysis on Dolt (`integrations/semantic-analysis`)

1. **`src/data-paths.ts`:** `DataPaths` gains `doltDataDir()` and `doltConnection(database)`, and the runtime shape check requires both. Remove `graphDbDir` only if nothing in B still uses it.
2. **`src/sse-server.ts`:**
   - Delete the `IN_CONTAINER` / `KM_DB_PATH` private-LevelDB workaround and its comment.
   - Construct with `dolt: DATA.doltConnection('knowledge')`.
   - Comment: the container and host obs-api share one database, and each reloads when the other writes.
3. **`src/storage/km-store-host.ts`:**
   - Construct with the Dolt connection.
   - The open-failure message points at supervisord `dolt` and `docker exec coding-services supervisorctl status dolt`, without the password.
   - The ownership rule (single-owner writers), `borrow`, `release` and `KmStoreNotReadyError` are unchanged.
4. **Wave-controller comment:** fix it (≈L576).
5. **B scripts:**
   - **Readers** (`verify-knowledge-graph-store.mjs`, `42-07-sync-qdrant.mjs`): read-only Dolt with `--database`.
   - **Writers** (`augment-team-field-42.2.mjs`, `backfill-coding-anchor-42.2.mjs`): `--database` instead of `--source-dir`.
   - **`migrate-leveldb-to-kmcore.mjs`:** the source stays the legacy UKB LevelDB; the target becomes Dolt. Its test starts a throwaway server, or skips with a reason when `dolt` is missing.

**Done when** `npm run build` in B passes and B's tests are green.

### Step 10 — Guard, full suites, rehearsal

1. **New `tests/kb/dolt-cutover.test.mjs`:**
   - **Scope:** walk `scripts/`, `src/`, `lib/` (excluding `lib/km-core/`), `bin/`, and B's `src` and `scripts`. Skip tests, fixtures, `dist` and `node_modules`.
   - Every `new GraphKMStore(` argument list must contain `dolt` and not `dbPath`.
   - `graphDbDir(` appears only in the allow-list: `scripts/migrate-kb-to-dolt.mjs`, `scripts/migrate-data-home.mjs`, `lib/paths/`.
   - Stale allow-list entries fail the test.
2. **Health rules:** in `config/health-verification-rules.json` set `leveldb_lock_check` and `leveldb_accessibility` to `enabled: false` with a note. Don't delete them; OKM tooling shares the names.
3. **Full suites:**
   - Run: `cd lib/km-core && npm test && npm run build`; `npm test` at the root (both runners); `npm run build` in B.
   - Fix regressions caused by this work.
   - List any suite that was already red on `main`, with evidence.
4. **Rehearsal** on a copy of the live data against a scratch server (port 13306, temp `DOLT_ROOT_PATH`):
   - Copy the live LevelDB (`graphDbDir()`) and `.data/experiments/leveldb`.
   - Run the migration with `--leveldb=<copy> --database=rehearsal_knowledge`, and the same for experiments. Add `--exports-only` if the copy doesn't open.
   - Rerun each to confirm `already-migrated`, then `--verify`.
   - Measure hydrate (median of 5), put + commit (median of 20), and size after `DOLT_GC`.
   - **Targets:** 0 mismatches, hydrate ≤ 150 ms, write ≤ 20 ms, ≤ 30 MB.
   - **Nothing in the live data home is written.**

**Result (2026-12-15, commit 61b775ff4):** 0 mismatches, write 11.0 ms. Two targets were missed, and the operator **accepted both**:
- **Size 109 MB (target 30 MB).** The space is changeset history: 19,765 records holding 226 MB of JSON, which the spike didn't store. The LevelDB for the same data is 128 MB. Pruning changesets is follow-up 4.
- **Hydrate 174 ms (target 150 ms).** The SQL takes 72–112 ms, the same as the spike. The rest is km-core's fresh-open work, paid once per process start.

### Step 11 — Live cut-over (the operator runs this; the implementing agent prepares it and stops)

**Changed from the first draft after checking the live setup on 2026-12-15:**
- **The migration runs before the new container starts**, on a host `dolt sql-server` (dolt 2.8.3 is on the host) over the same data directory. On an empty `knowledge` database, the container's semantic-analysis opens a writable store at startup, which imports the JSON exports (`hydrate()` → `syncGraph` → commit "km-core: import JSON exports"). Both programs belong to the `knowledge` feature, so semantic-analysis can't be held back on its own. The migration would then run against a database that isn't empty. `restore()` merges into what is already there, so the run would differ from the rehearsal, and an entity that only LevelDB had deleted could come back. Migrating first keeps the live run the same as the rehearsal.
- **obs-api has `KeepAlive: true`**, so `launchctl kill TERM` just restarts it, on the new code. Stop it with `bootout`.
- **Supervisord programs are in groups**: `backend-services:dolt` and `backend-services:semantic-analysis`. A bare `dolt` gives "no such process". The hints in semantic-analysis and in the health rule are fixed to match.
- **The health coordinator** (launchd, running since 2026-12-13) must restart to pick up step 10's change to which rules are reported.

All commands run from the coding repo on `feat/dolt-persistence`. Run `export CODING_DATA_HOME="$(bin/coding-data-home)"` first; it should print `~/.coding/data/coding`.

**0. Preflight (live services untouched)**
```sh
bin/coding-compose build coding-services          # ~10 min; rewrites the loopback proxy itself
docker image inspect docker-coding-services --format '{{.Created}}'   # must be today; a failed build keeps the old image
lsof -nP -iTCP:3850 -sTCP:LISTEN                  # must print nothing
ls "$CODING_DATA_HOME/var/dolt" 2>&1              # must be "No such file" (no earlier attempt)
```

**1. Stop the writers**
```sh
launchctl bootout gui/$(id -u)/com.coding.obs-api
docker exec coding-services supervisorctl stop backend-services:semantic-analysis
lsof +D "$CODING_DATA_HOME/var/knowledge-graph/leveldb" | grep node   # must print nothing
lsof +D .data/experiments/leveldb | grep node                          # must print nothing
```
The ETMs keep running. They write through obs-api's HTTP API and don't open the store, so keep this window short.

**2. Host Dolt server over the live data directory** (same layout and author config as `docker/dolt-serve.sh`, bound to loopback)
```sh
D="$CODING_DATA_HOME/var/dolt"; mkdir -p "$D/.doltroot"
export DOLT_ROOT_PATH="$D/.doltroot"
dolt config --global --get user.name  >/dev/null || dolt config --global --add user.name  km-core
dolt config --global --get user.email >/dev/null || dolt config --global --add user.email km-core@km-core
dolt sql-server --host 127.0.0.1 --port 3850 --data-dir "$D" > /tmp/dolt-cutover.log 2>&1 &
echo $! > /tmp/dolt-cutover.pid
```

**3. Migrate and verify** (the rehearsal took about 75 s for knowledge)
```sh
node scripts/migrate-kb-to-dolt.mjs --store=all   > /tmp/dolt-cutover-report.json; echo "exit=$?"
node scripts/migrate-kb-to-dolt.mjs --store=all --verify; echo "exit=$?"
```
Expect `exit=0` both times, 0 mismatches, and the kept LevelDB paths printed. Counts should be **equal to or slightly above** the rehearsal (knowledge 4,105 entities / 25,493 relations / 5,472 tombstones / 19,765 changeset records; experiments 7,038 / 4,801). They can be higher because obs-api kept writing after the rehearsal copy was taken. Fewer means stop. If LevelDB won't open (exit 2), rerun with `--exports-only`.

**4. Hand over to the container**
```sh
kill "$(cat /tmp/dolt-cutover.pid)"; sleep 3; lsof -nP -iTCP:3850 -sTCP:LISTEN   # must print nothing
bin/coding-compose up -d coding-services
docker exec coding-services supervisorctl status backend-services:dolt backend-services:semantic-analysis   # both RUNNING
node scripts/migrate-kb-to-dolt.mjs --store=all --verify; echo "exit=$?"   # 0: the container's server sees the migrated data
```

**5. Start obs-api and the health coordinator**
```sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.coding.obs-api.plist
launchctl kickstart -k gui/$(id -u)/com.coding.health-coordinator
grep '\[km-core/dolt\] hydrate:' /tmp/obs-api.log | tail -1
curl -s localhost:12436/api/v1/stats
```
The hydrate line and `/stats` should match the counts in the report. A short "import JSON exports" diff at hydrate is expected: that is the T4 union merge picking up exports newer than the migration.

**6. Live snapshot with no restart**
```sh
PID0=$(launchctl print gui/$(id -u)/com.coding.obs-api | awk '/^\tpid/{print $3}')
ID=$(curl -s -XPOST localhost:12436/api/v1/snapshots -H 'content-type: application/json' -d '{"label":"cutover"}' \
     | node -pe 'JSON.parse(require("fs").readFileSync(0)).data.id')
curl -s -XPOST "localhost:12436/api/v1/snapshots/$(node -pe 'encodeURIComponent(process.argv[1])' "$ID")/restore" \
     -H 'content-type: application/json' -d '{"confirmDestructive":true}'
```
Expect 201 on create and 200 on restore, with no `restartRequired`, and the obs-api pid still equal to `$PID0`.

**7. Dashboard and viewer:** http://localhost:3032 shows `dolt_availability` green and no LevelDB checks. The VKB viewer renders the entity count from step 3. Check both with `gsd-browser`, per the browser rule.

**8. D-03:** `ls "$CODING_DATA_HOME/var/knowledge-graph/leveldb" .data/experiments/leveldb` both still exist.

**Rollback:** `launchctl bootout` obs-api, check out `main` (with `git submodule update`), rebuild and `up` the container through `bin/coding-compose`, then `launchctl bootstrap` obs-api. The JSON exports and the LevelDB directories are untouched, so nothing else is needed. `var/dolt` can stay where it is; nothing on `main` reads it.

## 5. Risks and how the plan handles them

| Risk | Handling |
|---|---|
| Two processes (host obs-api, container B) cache the graph | Coherence check before reads (D-13) plus a 60 s backstop; single-owner rule for writers stays |
| A Dolt commit carries another writer's rows (shared working set) | Pending writes are committed before a changeset applies; `revertCommit` refuses `outside-scope` and falls back to undo-ops |
| Dolt not up when obs-api starts (launchd vs container) | Connect with backoff; obs-api retries init on the next request |
| JSON number and key-order quirks | Write JSON from the app; compare canonically; tests assert `typeof score === 'number'` |
| SIGKILL during writes | The crash suite measures and asserts recovery without a repair step |
| Constraint-monitor regex blind spots | Connections passed as variables; a test pins the rule's behaviour |
| `DOLT_HASHOF_DB()` missing in 2.8.3 | Fallback to the `@@<db>_working` session variable, recorded |

## 6. Follow-ups (separate work)

1. `dolt push/pull` to a remote. Then retire `merge.ts`, the tombstones-in-JSON and the JSON-in-git exchange, and add a review queue for conflicts and constraint violations.
2. OKM onto Dolt. Then delete km-core's LevelDB backend and bump km-core's version together with OKM's pin.
3. Changeset review on Dolt branches (`DOLT_PREVIEW_MERGE_CONFLICTS`).
4. **Done:** prune old changeset records (`records` rows with prefix `changeset`). obs-api prunes finished ones after 7 days (`lib/kb/changeset-retention.mjs`, km-core `compact({ statuses, dryRun })`). Measured on a copy of the live database: deleting the rows frees no disk (131 MB before and after `DOLT_GC`), because history keeps them; pruning plus a history squash takes it to 26 MB. `scripts/kb-squash-history.mjs` is the operator command for the squash.
