## Why changesets

Before December 2026, about twenty places in coding (and eight in the OKM server) wrote to a
knowledge graph by calling the store directly. Nothing recorded who proposed a change or why,
nothing could stop a bad one, and nothing could take one back: an audit in May found 27 % of
new insights were near-duplicates of existing ones.

Now every write is a **changeset**: the same store operations the writer would have run,
wrapped with who proposes them, why, and on what evidence. A **curation gate** in km-core
(`lib/km-core/src/changesets/`) checks it against the KB's **curation policy** and applies it,
holds it for a person, or discards it. Applied changesets go through the store's atomic
`batch()`, so store events, exports and the Qdrant sync work exactly as before.

Both KBs work this way: the coding KB through obs-api (`:12436`), the OKB through the OKM server
(`:8090`). Both mount the same km-core `/api/v1/changesets` routes, and the viewer's Changes view
is the same panel for both.

??? info "Background: what a changeset contains"

    | Field | Meaning |
    |---|---|
    | `id` | UUIDv7 (sorts by time) |
    | `source` | who proposes it: `observation`, `consolidation`, `wave-analysis`, `okb-ingest`, `rca`, `verifier`, `gap-miner`, `agent`, `human`, `migration`, `source-alignment` |
    | `kind` | `add`, `update`, `merge`, `supersede`, `delete`, `reclassify`, `ontology`, `source-edit` (km-core ≥ 0.2.3) |
    | `ops` | the store operations (`putEntity`, `deleteEntity`, `addRelation`, `removeRelation`, `mergeAttributes`) |
    | `ontologyOps` | class edits, kind `ontology` only (`putClass` / `deleteClass`) |
    | `provenance` | `{ provider, model, runId, timestamp }` — required |
    | `rationale` | one line saying why — required |
    | `evidence` | `[{ kind, ref, excerpt? }]`: session lines, retrieval captures, URLs |
    | `groupId` | changesets reviewed (and reverted) together, e.g. one wave-analysis run |
    | `layer` | L0–L3 in the coding KB, when known |
    | `status`, `decision` | where it stands, and which policy rule decided (`rule` index, `reason`, `similarity`) |
    | `review` | `{ by, at, note, batch }` once a person accepted or rejected it |
    | `undo`, `reverts` | what applying changed, and each time it was undone |
    | `joined`, `aliases` | follow-up writes folded into a held changeset (see below) |
    | `sourceEdits`, `finding` | kind `source-edit` only: edits to a source outside the KB (Confluence, a pack, docs, code) and the alignment finding behind them; no `ops` |
    | `outcomes` | kind `source-edit`, once accepted: what carrying it out did, per edit (`done` / `failed` / `skipped`, with the PR or comment link or the error) (km-core ≥ 0.2.4) |

    Types: `lib/km-core/src/changesets/types.ts`.

## The lifecycle

![A changeset is proposed, then applied, held, discarded or failed; a held one is accepted or rejected; an applied or accepted one can be reverted, for good or back to held](../images/kb-changeset-lifecycle.png)

| Status | Means | Written to the graph? |
|---|---|---|
| `proposed` | submitted, policy not yet evaluated (a moment) | no |
| `applied` | the policy said apply; the ops ran | yes |
| `held` | waits for a person | no — a held entity is **not** in the graph |
| `accepted` | a person accepted it; the ops ran then | yes |
| `rejected` | a person rejected it (with an optional note) | no |
| `discarded` | the policy said discard, or its producer withdrew it while held (`review.note` says why; km-core ≥ 0.2.5) | no |
| `failed` | applying threw (on submit or on accept); nothing was written | no |
| `reverted` | undone after it was applied or accepted | no longer |

An undo can also send a changeset back to `held` instead of `reverted` — that is what the
evaluation gate does, so the change is reviewed rather than lost.

## Who writes, and what the policy does with it

The coding KB's policy is `config/curation-policy.yaml`. A rule names any of `source`, `kind`,
`entityType`, `layer` and `nearDuplicateAbove`; every field it names must match, fields it
leaves out match anything. **The first matching rule wins; if none matches, the change is
held** (`default: hold`).

| Rule (in order) | Decision | Why |
|---|---|---|
| `source: [human, migration]` | apply | a person or a maintenance script acting on purpose; the changeset is the audit trail |
| `source: observation`, kind `add`/`update`/`delete` | apply | raw observations and their retention pruning: high volume, low risk |
| `source: consolidation`, kind `add`, entity `Insight`, `evidenceBelow: 2` | **hold** | a new insight whose source digests span fewer than 2 days |
| `source: consolidation`, kind `add`/`update` | apply | digests and insights from online learning |
| `source: verifier`, kind `update` | apply | FRESH / PARTIAL / STALE stamps only |
| kind `merge`/`supersede`/`delete` | **hold** | hard to undo |
| kind `reclassify`/`ontology` | **hold** | a class change ripples through linking, whoever proposes it |
| `source: wave-analysis` | apply | a run reads back what it wrote, so it applies as it goes, grouped per run for review |
| `source: [agent, gap-miner]` | **hold** | untrusted proposers |

Near-duplicate insights are not held any more (since 2026-12-21): the rule
(`nearDuplicateAbove: 0.9`) held about 500 consolidation insights at similarity 0.91–0.93,
and reviewers accepted them wholesale. The mechanism stays: a rule with `nearDuplicateAbove`
holds again. Its score comes from the writer, not from km-core: obs-api embeds the new
insight and asks the Qdrant `insights` collection for its best match. Without a score (index
down) the rule is skipped, and the next rule decides.

Rule order matters. The `reclassify`/`ontology` rule sits **before** the wave-analysis rule:
when it came after, a wave run's class proposal was applied unreviewed. A test now pins that
order.

??? info "Background: the OKB's policy"

    The OKM server has its own `config/curation-policy.yaml` (in the `rapid-automations`
    repository) with the same shape and default. The differences: a new `FailurePattern` from
    the RCA import is held together with its `SUPPORTED_BY` links (it generalises from single
    incidents), while incidents and RCA runs apply; documentation ingest (`okb-ingest`) applies,
    because the pipeline links what it extracts in the same run, and the source-authority tiers
    rank it instead. Its escape hatch is `OKB_CHANGESETS=0`.

### Where each source comes from (coding KB)

| Source | Writer |
|---|---|
| `observation` | obs-api's observation writer, pruner and LSL resolver |
| `consolidation` | the consolidator: digests, insights and their edges (a new insight and its edges are one changeset) |
| `verifier` | the truthfulness verifier |
| `wave-analysis` | a wave-analysis run, which executes inside obs-api; `groupId` `wave-analysis-<jobId>` (other workflow runs write as `consolidation`, grouped the same way) |
| `gap-miner` | `scripts/mine-kb-gaps.mjs` ([Building the Knowledge](../guides/knowledge-workflows.md)) |
| `agent` | `kb propose` / the knowledge MCP's `kb_propose` ([Knowledge Injection](../architecture/knowledge-injection.md)) |
| `human` | dashboard and viewer actions, maintenance endpoints |
| `migration` | backfill and repair scripts, through `migrationStore()` in `lib/kb/curation.mjs` |

## Reviewing

### The Changes view

`http://localhost:3032/viewer/coding?mode=changes` (VKB) or
`http://localhost:3032/viewer/okb?mode=changes` (VOKB); **Changes** in the viewer's top bar
switches to it from the graph.

![The Changes view: summary line, status filters, three held changesets, one expanded](../images/viewer-changes-view.png)

- The **summary line** counts held (with the oldest's age), applied, rejected, discarded and
  failed changesets.
- The **filters** list Held (the default), Applied (applied and accepted), Rejected, Discarded,
  Failed, or All.
- Each card shows status, source, kind, the number of ops and their age, the rationale, and the
  policy decision with its reason (and the similarity, for a near-duplicate). **Show changes**
  opens with a summary ("23 updated (DocumentSource): description"), then lists every op with
  the entity's name and class (click the name to select it on the graph) and each changed field
  as a word diff, before → after. For an applied changeset "before" is the state the gate
  recorded just before applying it; for a held one it is the entity as it is now. Changesets
  applied before undo existed show only the new values. A near-duplicate hold also shows the
  **closest existing entity** it matched, with a diff of the two (holds from before
  2026-12-14 do not record the match). Class edits, the evidence and the provenance follow.
- **Accept** applies a held changeset; **Reject** asks for an optional note. Enter your name in
  **Reviewer** once (kept in the browser) so reviews are attributed.
- Tick several held cards (or **Select all**) and **Accept selected** to accept them in one
  request. More than one accepted together get a shared batch id, so the evaluation gate can
  judge and revert them as one unit.

- **Graph & sources / Graph / Sources** narrows the list: changes to this graph, or
  **source edits** — findings of [source alignment](source-alignment.md), which propose edits to
  Confluence, a pack or the code. A source-edit card shows both quotes with links and lines, the
  judge's verdict, each proposed edit as a diff, and what accepting it does (**on accept:
  pull-request**, …). Accepting changes nothing in the graph: `align apply` carries it out later,
  and the card then shows the outcome (the PR link, or the error).
- The **⚙** at the right of the toolbar, beside Select all, sets what accepting a source-alignment
  finding does, per source kind and finding kind (comment, edit, pull request, issue, change
  request, none). It is saved in the KB and wins over the `actions` in `align.yaml`.

- **Revert** sits on every applied or accepted card that has an undo record. It asks for an
  optional note and whether the changeset goes **back to review** (held again) or is reverted
  for good. If something it touched has changed since, the card shows the server's reason and
  offers **Revert anyway**, which overwrites the later change. Reverted cards say who reverted
  them, and the **Reverted** filter lists them. Whole groups and bulk-accept batches are
  reverted through the API (below) or by the evaluation gate.

### The dashboard reminder

The Health page of the dashboard (`http://localhost:3032`) has a **Knowledge viewer | Review N |
Align N** control in its header, beside *Constraint Dashboard* and *Logger*. In **Review N**, N is the number of held changesets in the coding KB, polled every 60 seconds from
obs-api's `/api/v1/changesets/summary`. The chip turns **amber** once the oldest held changeset
has waited more than 3 days; the tooltip names the oldest age and any failed changesets. A
click opens the coding KB's Changes view.

Next to it, **Align N** appears once a KB holds source-alignment findings. N counts the findings
held in the coding KB and the OKB together. The tooltip gives each KB's held count, the precision
of the decided findings, and accepted edits that are done, failed or still waiting for
`align apply`. The chip turns amber when an accepted edit failed. A click opens Sources in the
KB with the most held findings.

All three open the viewer in one tab: a later click switches to that tab — and moves it to the
view clicked — instead of opening another. The plain **Knowledge viewer** button leaves the tab
where it is. Only a tab the dashboard opened is found this way; a viewer opened by `vkb` or by
hand is a separate tab.

### Undo

The gate records, for every apply, the state each touched entity and relation had before and a
fingerprint of what it wrote. A revert restores the before-state — but refuses when something
it touched has changed since (a later change would be silently lost), unless forced. Three
scopes:

| Scope | Route |
|---|---|
| one changeset | `POST /api/v1/changesets/:id/revert` |
| a group (one wave-analysis or RCA-import run) | `POST /api/v1/changesets/revert-group` with `{ "groupId": "…" }` |
| a bulk accept | `POST /api/v1/changesets/revert-group` with `{ "batch": "…" }` |

`"hold": true` puts the changesets back in the review queue instead of `reverted`.
Changesets applied before undo existed have no undo record and are skipped.

## Held entities and follow-up writes

A held entity is not in the graph until someone accepts it. Writes that come *after* it and
refer to it would otherwise go wrong — the first "accept all" of the queue (2026-12-13) left
about 100 orphan nodes and 23 insights with no project above them. Since km-core 0.2.2 the gate
folds two kinds of follow-up into the held changeset instead of storing them on their own:

| Case | Reason code | What happens |
|---|---|---|
| a write names an entity that only a held changeset adds (a relation to it, an attribute merge) | `names-held-entity` | it joins that changeset and lands when it is accepted; applied on its own it would fail and never be retried |
| the same source proposes the same entity (type and normalised name) again while the first is held | `same-entity-proposed-again` | the held content is replaced instead of stacking a second copy; `aliases` maps the new id to the kept one, so later references resolve |

Both are listed on the held changeset under `joined` (id, time, reason, rationale). In the
Changes view they show up as extra ops on the same card — a consolidation entry with its
`derivedFrom` links is one card with several ops.

## The evaluation gate

Writes apply as they go, so the gate judges a unit *after* it applied and undoes it if needed.
The health coordinator runs `scripts/kb-eval.mjs auto` every 15 minutes; once a unit has been
quiet for 15 minutes it runs the KB's scenario set:

- each wave-analysis run (its `groupId`) and, for the OKB, each RCA-import run;
- each **bulk accept of more than 50 changesets** (its batch id);
- both sets weekly.

A drop of more than 3 points against the last passing run is a **HOLD**: the unit is reverted to
*held*, with the scenarios that flipped as the note. The scores, the scenario sets and the
verdicts are explained on [Knowledge-Base Evaluation Gate](../measurement/kb-eval.md).

## Ontology edits are changesets too

A class added, changed or removed is a changeset of kind `ontology`. Both policies hold every
one, whoever proposes it; accepting it rewrites the ontology file and reloads the live
registry, and it can be reverted. Wave-analysis' ontology auto-extend proposes classes this
way. See [Ontology](../core-systems/ontology.md#ontology-changes-are-changesets).

## Trust follows the review

Accepting or rejecting a changeset feeds the **trust score** of the entities it touched (an
agent's proposal starts at a lower authority than a person's), and the gate recomputes trust for
everything an apply touched. How trust is computed and used:
[Knowledge Injection → Trust and citations](../architecture/knowledge-injection.md#trust-and-citations).

## API

Served by obs-api on `:12436` for the coding KB and by OKM on `:8090` for the OKB, under
`/api/v1` (`lib/km-core/src/api/handlers/changesets.ts`). The write routes are not mounted on a
read-only router.

| Method and path | Does |
|---|---|
| `GET /changesets?status=held,failed&source=&groupId=&limit=` | list (newest first, default limit 200) |
| `GET /changesets/summary` | count per status plus `heldOldestAt` |
| `GET /changesets/:id` | one changeset |
| `POST /changesets` | submit (201; 422 when it failed) |
| `POST /changesets/:id/accept` | accept a held one (`{ by, note }`; 409 when not held) |
| `POST /changesets/:id/reject` | reject a held one (`{ by, note }`) |
| `POST /changesets/accept-bulk` | accept `{ ids: [...] }`; returns the `batch` id |
| `POST /changesets/:id/withdraw` | the producer takes back a held one → `discarded` (`{ by, note }`; km-core ≥ 0.2.5) |
| `POST /changesets/:id/outcome` | record what carrying out an accepted `source-edit` did (`{ edit, action, status, ref?, error? }`; km-core ≥ 0.2.4) |
| `GET`/`PUT /changesets/settings/:source` | a producer's settings, e.g. what accepting a source-alignment finding does (the ⚙; km-core ≥ 0.2.4) |
| `POST /changesets/:id/revert` | undo one (`{ hold, force, note }`) |
| `POST /changesets/revert-group` | undo `{ groupId }` or `{ batch }` (`{ hold, force, note }`) |

The reviewer is `by` in the body, else the `X-Reviewer` header, else `unknown`.

### Worked example

A consolidation cycle proposes a new entry (here a digest) whose text the Qdrant `insights`
index finds 94 % similar to an insight the KB already has. Trimmed output:

```bash
curl -s 'localhost:12436/api/v1/changesets?status=held&limit=1' | jq '.data[0] | {id, source, kind, decision, joined}'
```

```json
{
  "id": "01a27379-0c9f-79ae-81dc-49106f32d2ec",
  "source": "consolidation",
  "kind": "add",
  "decision": { "action": "hold", "rule": 2, "reason": "near-duplicate of an existing insight", "similarity": 0.941 },
  "joined": [
    { "id": "01a27379-0fdc-…", "why": "names-held-entity", "rationale": "consolidation: 1× addRelation" }
  ]
}
```

`rule: 2` was the third rule of the policy (counted from 0), the near-duplicate one, removed
since (the example dates from before). The
consolidator then wrote the entry's `derivedFrom` edges; they named the held entity, so they
joined it. Accept it, and the entry and its edges land together:

```bash
curl -s -X POST localhost:12436/api/v1/changesets/01a27379-0c9f-79ae-81dc-49106f32d2ec/accept \
  -H 'Content-Type: application/json' -d '{"by":"alice","note":"distinct enough"}'
```

or reject it, and none of them do. Had it been accepted by mistake:

```bash
curl -s -X POST localhost:12436/api/v1/changesets/01a27379-0c9f-79ae-81dc-49106f32d2ec/revert \
  -H 'Content-Type: application/json' -d '{"by":"alice","hold":true}'
```

## Storage

Changesets live as keyed records in the KB's own LevelDB, next to the graph. Held, reviewed,
discarded, failed and reverted ones are also journaled as one JSON file each under the data
home's `kb/knowledge-graph/changesets/` (beside the graph exports), so a LevelDB rebuild does not
lose the review queue. Applied ones are not journaled: the entity carries `metadata.changeset`,
which travels in the exports.

## Escape hatch and enforcement

- **`KM_CHANGESETS=0`** in obs-api's environment makes the coding KB's writers write directly
  again; the `/api/v1/changesets` routes keep working. A policy file that fails to load also
  leaves the gate off, and says so on stderr. The OKB's switch is `OKB_CHANGESETS=0`.
- **`tests/kb/writers-gated.test.mjs`** fails the build when a file opens a `GraphKMStore` and
  writes to it without going through `lib/kb/curation.mjs` (`labelledStore`, `migrationStore`
  or `createCurationGate`). A regex over `putEntity(` alone cannot tell a gated store from a raw
  one, so the rule is enforced where a store is opened. The experiment KB
  (`lib/experiments/store.mjs`) is exempt: it holds run records, not knowledge.
- semantic-analysis' private store (its stdio MCP path, used only when there is no obs-api) is
  not gated; production wave runs go through obs-api.
