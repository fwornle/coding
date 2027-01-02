Highlights since the v6.0 Knowledge Context Injection milestone (commit `0fdb7665`). Since
8.0.0 `coding` is also published as numbered releases; those entries come first, newest first.
Older entries are grouped by **subsystem** rather than strictly by date, newest first within
each, so that catching up on one area does not mean reading everything — read the subsystem you
work in; each group is self-contained.

Entries are written to be useful after the fact rather than at release time: alongside what
changed, they record what the change revealed, which is usually the part that transfers. Each
names its commits, so anything here can be traced back to the change that made it. Where a
change altered a contract — a storage format, a routing key, a command — the entry says what the
old behaviour was, because that is what you need when something in your own setup still assumes
it.

Read enough of them together and one shape dominates: **a process that reported success while
doing nothing**. A docs gate that skipped a build and went green. A backfill that was silently a
no-op. An index serving the wrong tree, producing a benchmark result clean enough to be called
"the finding". A classifier routed by a field nothing read. None of these announced themselves.
Each was found by measuring an outcome against ground truth rather than trusting the report —
which is why so many entries here pair a fix with a guard, and why several guards have their own
negative controls.

`coding release-notes [-n N]` prints the newest releases' notes in a terminal, and each release's
full notes are on its GitHub release page.

---

## Release 8.12.0 (2027-01-02)

- **`coding team` joins or leaves a team in one step.** A private team repo lists the team's projects
  and can hold its job classes. `coding team join <address>` shows a preview, asks, merges the
  knowledge of the projects you have, gives you a read-only copy of the others and sets up the
  membership. `coding team leave <id>` takes back exactly that. Joining uploads nothing. Every
  member needs 8.12.0. See [Teams & Shared Learning](guides/teams.md). (`0d94a5374`)
- **Runtime files leave the checkout.** Logs, state, caches, experiments and what each launch
  generates are in `~/.coding/data/<scope>/var/` now; `.data/`, `.logs/`, `.health/` and
  `.observations/` are no longer used. `coding update` moves what is there. Scripts of your own that
  read the old folders need the new paths: [Where Your Data Lives](reference/data-locations.md).
  (`1ba0b6171`, `5986e56ef`)
- **Logs are kept small.** A log over 20 MB is trimmed to its last 5 MB. (`98fc39d02`)
- **"All time" means all.** The demotion decisions on the dashboard no longer stop at 90 days.
  (`8fc86b430`)
- **Knowledge store.** Writes no longer serialize the whole graph, and Dolt limits its memory instead
  of being killed at the container's limit. (`e9bfd112a`, `dbb530bff`)
- **The tool hook that did nothing is gone.** New sessions no longer load it.
  (`6f2374a31`)

## Release 8.11.0 (2026-12-30)

- **The installer asks where your private repositories go.** Each project's history and knowledge
  repo is suggested on the GitHub instance you name: `github.com`, or your company's GitHub
  Enterprise host. Before, `bmw.ghe.com` or the first Enterprise login of `gh` was suggested
  without a question. The answer is `host:` in `~/.coding/repos.yaml`. An unattended install
  takes `--history-host=<host>`, and without it leaves the choice open and says so.
  **`coding update` does not ask:** set it once with
  `node ~/.coding/releases/current/lib/history/repo-link.mjs private-host <host>`. Until then the
  old suggestion stays. Repos already linked keep their remote. (`4e95d5160`)
- **`coding share` joins separately started setups.** A project's knowledge can live in a private
  repo of its own, next to the one for transcripts, and two machines or colleagues can join it
  later. Joining shows a preview, asks, backs up and merges; nothing is uploaded until
  `coding sync --push`. (`338be7a9c`, `8b9002bbd`)
- **Native Linux Docker.** The containers could not reach the health coordinator or obs-api, so the
  dashboard showed "Offline", and the knowledge store refused obs-api's login. Both work now. The
  dashboard's process list and Restart buttons work when the container user is not root.
  (`903813d58`, `c7f19b70f`)
- **Benchmark and experiment boxes see less.** A measured agent could read and change the LLM
  proxy's routing, settings and usage records. Now it reaches the model calls only. An older box
  image is refused with the command that rebuilds it. (`c355ceb0b`)
- **Copilot tokens are counted once, and in full.** A session through the proxy could be stored
  twice, and the calls made before its log existed were not counted for the session.
  (`861020719`, `8853a9d03`)
- **Context gauge.** Current Claude models are sized at 1M without opencode installed; a
  178K-token session showed 100 %. (`d54152f87`)
- **Also fixed:** the agent box starts from a partial clone of coding (`1fe4ba65b`); phones are
  offered the same signature algorithms on every Node version when enrolling an override factor
  (`e360adabf`); the summariser's off switch also stops the health coordinator (`f35ba3a22`).

## Release 8.10.0 (2026-12-29)

**After updating, run `coding box build`.** The launcher and the box image changed together, and
an older image does not know the new gate settings. The launcher offers the rebuild too.

- **The agent box closes known ways out.** Published escapes from other coding agents mostly left
  the sandbox alone: the agent wrote a file that a trusted program outside then ran. The box had
  the same gap. A git setting written inside it ran a script on the host at the next `git status`.
  Now git config, hooks and existing editor and agent settings are read-only in the box, and the
  launcher lists other changed files that your tools act on. coding's host services run git
  without repository hooks. [Escape Routes](core-systems/agent-box-escapes.md) shows every known
  way out, what stops it, and what is still to do. (`c111c1241`, `cec3427d7`, `faf708b7e`)
- **The box sees less.** coding's `.env` is covered, and only the current project's Claude
  transcripts are mounted. Before, every project's were, with `--strict-box` too. Of the LLM proxy
  only the model calls are reachable; its routing and settings were as well. (`c111c1241`)
- **One box home per project.** Boxes of all projects used to share one home folder. Only the Claude
  login is still shared. If Copilot does not go through the LLM proxy, log it in once per project,
  and `opencode --continue` in a box starts fresh. In a box, `git config`, `git remote add` and
  `git branch -m` now fail or complain: run them in a host shell. (`c111c1241`)
- **Work on coding itself happens in a copy.** The host runs its services, status line and launcher
  from a coding checkout, so a boxed agent no longer writes there. `coding box changes` shows its
  work, `coding box apply` brings it over after you have seen it, and `coding box discard` drops it.
  This concerns git checkouts of coding only. (`8699c67f0`)
- **The old batch pipeline is gone (breaking).** "batch" now means wave-analysis everywhere.
  `semantic checkpoint reset` and `semantic workflow run --sync` no longer exist, and batch-,
  incremental- and complete-analysis cannot be started. Reports of old runs stay in History.
  (`b454609d6`, `48bd69ee0`)
- **Routing view.** The Sessions menu lists every session of the time window. It was built from at
  most 200 calls, so a busy agent pushed the others out. The window buttons are at the top of the
  tab. (`323b95643`, `1abf47e60`)
- **Agent box docs in five short pages**, each with a Quick and a Full tab. On every tabbed page, a
  link to a heading in a closed tab now opens that tab. (`af0f292df`)

## Release 8.9.0 (2026-12-24)

- **One relation vocabulary, and one command to run after updating.** The knowledge graph's edges
  are now seven types: `contains`, `about`, `mentions`, `derived_from`, `serves`, `supersedes` and
  `related_to`. Each observation, digest and insight has one home, an `about` edge to its project
  or subsystem area. The old `capturedBy` edge pointed at whatever had written the row, not at what
  the row was about. New rows use the new types at once, but **an existing knowledge base is not
  converted by the update**. Until it is, the viewer does not place older rows in the tree, because
  it no longer reads `includes`, `parent-child`, `has_insight` or `capturedBy` as placement. With
  the `knowledge` feature on, run this once after updating, while no consolidation is running:
  `node ~/.coding/releases/current/scripts/kb-consolidate-relations.mjs --apply`. In a git checkout,
  run `node scripts/kb-consolidate-relations.mjs --apply`. Without `--apply` it only prints what it
  would change. Running it again changes nothing. (`eb0da7488`, `4752060f0`, `a88c99658`,
  `02d8f08f6`)
- **Key insights are the default view.** The Insights tab and the viewer's condensed levels show
  one key insight per subsystem. The topic insights it was built from fold behind it, and
  retrieval prefers the key insight when both match. (`f9f7450ae`, `68289a14b`, `94e2a4930`)
- **Private and archived insights are never injected.** Archived insights had kept their search
  entries, so one could be injected in place of the insight that replaced it. (`144edaf05`,
  `15f331ece`)
- **Imported history is not digested twice.** The consolidator read only `digested_at`, not the
  archive's `digestedAt`, and wrote about 1,300 digests over observations that already had one.
  Insight synthesis now reads live digests from the last 14 days; `INSIGHT_SYNTH_MAX_AGE_DAYS`
  changes the window (0 = no limit). (`5133c1a4a`, `737ea4123`)
- **Learning or session logging can be off for one project.** In `~/.coding/features.yaml`,
  `projects: { <id>: { observations: off } }` keeps a repo's sessions out of the knowledge base;
  `lsl: off` stops its session log too. A project can only turn these off. (`28394f200`,
  `60a204c98`)
- **Images reach a model that can read them.** The Offload settings have an Image model row, and
  opencode's config now says which models read images. Before, opencode replaced a pasted image
  with an error sentence. The Image model row needs a rapid-llm-proxy with `target.vision`; an
  existing proxy checkout is not updated by `coding update`. (`66ca2a4a3`, `5f9de44b5`)
- **Routing view.** Agent sessions are in one menu, every row is dated, and compactions are marked.
  (`64b411313`, `54a9f57db`, `d372a21d6`)
- **Resumed Copilot sessions are stored in full.** Only the first closing of a session was stored;
  each later one now adds what was used since. (`e0ec8da91`)

## Release 8.8.0 (2026-12-21)

- **Agent turns are demoted to the cluster or answered by one standard model.** pi, opencode
  and copilot start on `proxy-auto`, which leaves the choice to the proxy. A model picked in
  the agent is honoured and never demoted, and two launches had turned every turn into a pick
  without anyone choosing one. pi restored the model a resumed session last used: 269 of
  335 pi calls in one day ran on an Opus pick from an earlier run. opencode took its
  `opencode.json` default (`rapid-proxy/claude-sonnet-5`), about 1,600 calls in December, none
  of them demotable. Every pi launch now passes `--model rapid-proxy-pi/proxy-auto`; your own
  `--model` still wins. opencode's session config sets `rapid-proxy/proxy-auto`;
  `CODING_OPENCODE_MODEL` still overrides it. A turn that is not demoted is answered by
  `proxy_auto.standard_model` (rapid-llm-proxy `llm-routing.yaml`, default `claude-opus-5.5`),
  whatever band it declared. Background services keep the models their routes configure. Per
  machine, **Token Usage → Settings → Offload → Standard model** overrides it. glass shows the
  same field.
- **One view of "was it demoted, and why not".** The proxy turns each call into one verdict
  (demoted, standard, picked, fallback, failed) and one plain reason with its numbers, such as
  "has images (cluster is text-only)", "cluster busy — 1 in flight, limit 1" or
  "~110305 > 100000 tokens". It serves them from `GET /api/token-usage/decisions` in the shared
  `usage-api.mjs`, so coding's proxy and glass's daemon answer the same way at the same path.
  Before, the coding and glass dashboards each parsed `attempt_trail` themselves, differently.
  **Token Usage → Routing** now opens with one line per agent and the calls under it. The policy
  ladder, flow and per-route cards are folded under "How the policy works". glass's Routing page
  shows the same component, and Recent Calls has a Verdict column.
- **glass sessions restart a stopped daemon.** `glass stop`, or a crashed daemon, left every
  running session on "connection refused" until a new `glass` command happened to start one.
  Each `glass <agent>` now checks every 5 s and starts the daemon when it does not answer.

## Release 8.7.0 (2026-12-20)

- **The knowledge store keeps the full observation and digest history.** Until now obs-api
  deleted observations and digests older than 7 days (`ObservationPruner`), and the JSON
  "cold store" (`observation-export/*.json`) was the only copy of anything older. The Dolt
  migration copied the pruned store, so Dolt held one week. `scripts/migrate-cold-store-to-dolt.mjs`
  imported the archive: on this machine that was 11,005 observations, 5,834 digests and about
  26,000 lineage edges. Ids were recovered from Dolt and git history. Rows deleted on purpose,
  and insights deleted earlier, were kept out and listed in a report. The pruner is gone.
  `/api/coding/observations`, `/api/coding/digests` and insight lineage now read the store.
  `observation-export/*.json` is a derived copy of the store, no longer merged with its previous
  contents (that merge also kept deleted rows alive).
- **Progressive hydration (km-core 0.2.6).** obs-api serves the last 14 days (`KM_HOT_DAYS`)
  after about 0.4 s and loads older history in the background in about 3 s. `/health` reports
  `hydration.stage` as `warm` or `complete`. Reads that need the older history, and all writes and
  exports, wait for it.
- **History exports by month.** Observations and digests go to
  `.coding/kb/knowledge-graph/history/<project>/<YYYY-MM>.json`, so a closed month is committed
  once. The per-repo `kb/observation-export/` slices are no longer written.
- **What the import revealed:** every digest since the km-core cutover (June) had lost its
  observation links in the export. Digests reference observations by legacy id, the export keyed
  observations by graph id, and the mismatch was stripped as "dangling". The originals survived in
  each digest's metadata, and the export now resolves them.
- The VKB viewer requests `historyDays=14`, so it downloads 30 MB instead of 74 MB. Viewer stats
  are computed once per 5 s for all clients. The dashboard's cold-store snowflake badge is gone.

## Release 8.3.0 (2026-12-05)

- **`coding release-notes [-n N]`** prints what the newest N releases changed (default 5), the
  installed one marked; `coding update` prints the notes of the releases it brought in
  (`306b709d`).
- **glass** releases carry their own notes — coding's merged PRs since the release before — and
  `glass release-notes` reads them back (`f948d4e2`).
- **kgbench** labels opencode cells' calls with the cell id, and glass files kgbench calls under
  `kgbench-<agent>` (`84c19a22`, `c02eb189`).

---

## Release 8.2.3 (2026-12-05)

- The generated release notes also list the other conventional commits (`af4ec19e`).
- GitHub workflows are linted with `actionlint` — in CI, and before a commit by the pre-commit
  hook, which runs the checkout's own guard; the installer offers to install `actionlint`
  (`cb02f21c`, `ce1959c8`, `eba0df5e`).
- Release jobs GitHub cancelled for want of a runner are re-run (`c6207d2d`).

---

## Release 8.2.2 (2026-12-04)

- **kgbench:** the report covers every pass's arms, not only the last pass's (`e0ead6db`), and
  every cell starts without an answer file, whatever its agent (`f219f08c`).
- **install:** the image build survives npm connection resets and explains them (`d87ea9af`).

---

## Release 8.2.1 (2026-12-02)

- **Guard:** an override request needs an explanation the user can check (`bf03fdb5`).
- **glass:** keeps the answer out of glass A/B trials (`3ce93bda`) and relays plain-HTTP
  providers — Copilot's BYOK provider and those in opencode's project config (`c3976654`,
  `7fe7bcb0`).
- **install:** on WSL without systemd the host daemons run under the coding supervisor
  (`368b8475`); fixes from release installs on WSL/Linux — symlinked release, Copilot CLI,
  Docker proxy, guard links (`b2c1aa10`). The `coding-services` build fails loudly on npm errors
  (`c716371c`).

---

## Release 8.2.0 (2026-11-29)

- The dashboard links to the knowledge viewer from the nav bar and the knowledge pages
  (`d2b0269b`).

---

## Release 8.1.0 (2026-11-28)

- **A map on the Features tab.** The dashboard's Features tab gains **How the parts fit**, a
  clickable map beside the feature list. Click a box to switch that feature, or a family title
  (Learning, LLM & measurement, Guardrails & code, Monitoring) to switch the whole family.
  Dependencies are honoured exactly as in the list — a box whose dependency is off will not
  switch on and says what is missing — and nothing is saved until **Save & apply**
  (`68422fbb`, `8676d469`). See [Composing What Runs](guides/features.md).
- **Knowledge viewer in the container.** The container serves the knowledge viewer on
  `:3032/viewer/` (`546a89f7`).

---

## Release 8.0.2 (2026-11-28)

A patch release.

- The generated release notes list `wip(...)` work and name the one-line install in their
  Install section (`73e01fcd`).
- `coding releases` and `coding update` no longer crash with an unhandled `EPIPE` when their
  output goes into a pipe that closes early (`coding releases status | head`).

---

## Release 8.0.1 (2026-11-28)

The first release that installs and updates itself.

- **One-line install.** Each release publishes `coding-install.sh`. On a new machine:

    ```bash
    curl -fsSL https://github.com/fwornle/coding/releases/latest/download/coding-install.sh | bash
    ```

    It downloads the release tarball, checks it against its `.sha256`, installs it into
    `~/.coding/releases/<version>` and runs that release's installer. Installer options pass
    through: `| bash -s -- --features=learning`. `scripts/release/verify-install.sh` checks
    an install on macOS, Linux and WSL (`25521555`, `f2b61334`, `231cf994`).
- **`coding update`** downloads, verifies, installs beside the current release, switches and
  restarts; `--check` only reports, `--rollback` goes back, `--pull` updates a development
  checkout from git (`f426e241`, `8eb17678`). The latest release is found by its download
  redirect rather than the rate-limited GitHub API (`53fd17cb`).
- **Update notice.** When a newer release is out the status line shows `[⬆ x.y.z]` (click it
  to run `coding update`) and the dashboard shows a banner with an **Update** button and the
  release notes (`3879a81c`). The status line reads the coordinator's cached check and never
  touches the network itself.

---

## Release 8.0.0 (2026-11-27)

The first numbered release; `v7.x` remain milestones. Changes since the v7.3 milestone.

- **Release channel.** A release workflow with gates, a tarball per release and the
  `coding-services` image on GHCR (`b7f580d9`, `50299469`). Installs keep versioned folders
  under `~/.coding/releases/` with a `current` link and a stable code root, so daemons
  registered once survive a switch (`96919002`). `coding releases status|list|use
  <version>|rollback|adopt|remove` manages them.
- **Teams and Cluster are features.** `teams` (the sharing layer: Teams tab, teammates'
  shared repos, team-wide injection, gate publishing; needs `lsl`) and `cluster` (the on-prem
  GPU cluster tab; needs `observations`) can be switched like any other, bringing the
  catalogue to twelve (`f07ca6db`, `900f7026`).
- **Job-class labelling switch.** Labelling, a sub-switch of `llm-proxy`, is switched on the
  Features tab under LLM Proxy and stored on the proxy (`GET`/`PUT
  /api/job-classes/enabled`) as this machine's choice over the team's (`f07ca6db`).
- **Run mode and offered agents.** Two settings beside the features: `run:` (`auto`, `box`,
  `strict-box`, `host`; `auto` = the agent box while `constraints` is on, else the host) and
  `agents:` (which agents `coding` offers). Both are on the Features tab and in
  `coding-features run` / `coding-features agents` (`5206a095`).
- **Core written down.** Every command and dashboard route maps to a feature or to core, and
  a test fails on one that does not (`0996cd71`).
- **Agent box and guard.** Agents run in a container under a guard they cannot edit; overrides
  are approved only through the host guard, with Touch ID, phone, security key or password
  (`6ea4c045`, `916f0a3e`, `d027cf2c`, `551e3c1c`).

See [Composing What Runs](guides/features.md) and the
[command reference](reference/commands.md#install-and-update).

---

## Knowledge Bases — curated, trusted and cited (2026-12-12 to 2026-12-14)

Both knowledge bases now change only through reviewable, reversible changesets, rank by a
shared trust score and cite every item they hand an agent. Shipped in 8.5.0 (changesets, `kb`,
gap miner, evaluation gate, trust), 8.5.2 (one upper ontology, ontology changesets, weekly
snapshots) and 8.5.3 (snapshot tags pushed); the held-entity fix (km-core 0.2.2) and the
dashboard chip are on `main` since.

- **Changesets and curation.** Every write is a changeset that `config/curation-policy.yaml`
  applies, holds or discards (first match wins, default hold); held ones are reviewed in the
  viewer's Changes view; `KM_CHANGESETS=0` is the escape hatch, and
  `tests/kb/writers-gated.test.mjs` keeps new writers behind the gate (`674e64be3`, `dd6403fbd`).
  The OKB has its own policy.
- **`kb` CLI and an opt-in knowledge MCP server** over both KBs, with `kb://` citations
  (`5caf781c8`).
- **Gap miner**: a daily run, while you are active, proposes held fixes for what sessions
  searched for and the KB lacked (`90c655c47`).
- **Evaluation gate with undo**: a wave-analysis run, RCA import or bulk accept of more than 50
  that costs more than 3 points of the scenario pass rate is reverted to held (`c16882b5a`,
  `d423cedc1`).
- **Trust score** in km-core; retrieval ranks by it and drops items below 0.35; every injected
  item ends with its cite (`cb469b8f9`).
- **One upper ontology** for both KBs, class edits as changesets (`6735bd8e3`); weekly
  `snapshot/weekly-*` tags on the learning checkouts, pushed only over commits origin already
  has (`3bcace17e`, `b48dd5005`).
- **Held entities** (km-core 0.2.2): a write that names an entity still under review joins its
  changeset, and a repeated proposal of the same entity replaces the held copy instead of
  stacking another (`ba87c67e2`). The first "accept all" of the queue had left about 100
  orphans and 23 insights without a project before this; the repair ran as revertible
  changesets.
- **Review N** chip in the dashboard's nav bar, amber once the oldest held changeset is older
  than 3 days (`4cdf37287`).

See [Curation & Review](knowledge-bases/curation.md).

---

## LSL — pi session format, a Sessions tab, and two redaction defects (2026-08-28)

The LSL corpus now stores tranches as **pi session JSONL** instead of the ETM's
bespoke markdown. Only the serialization changed: hourly files, the filename
structure, the 5-layer classification, rotation and redirect handling are
untouched by design.

- **One emitter, two paths.** `PiSessionWriter` is shared by the live monitor and
  the backfill, so live and converted output cannot diverge.
- **Backfill run across all 7 history repos.** 22,543 markdown parts → 20,186
  session files. The unit of work is a *chain*, because rotation splits mid-token
  and a part cannot be parsed alone. Every repo carries a pushed `pre-pi-format`
  tag; markdown was deleted only where git could restore it; 12 chains in
  unrecognised formats are quarantined with their markdown intact.
- **Sessions tab** (before Observations) renders transcripts through pi's own
  export shell, in light and dark. See the
  [Health Dashboard guide](guides/health-dashboard.md#sessions-tab).

Measuring the conversion against ground truth — rather than trusting it — caught
five silent, data-losing bugs, three of them in the backfill itself and all
before any write:

| Defect | Effect |
|--------|--------|
| Chains with no anchor and no prompt-set heading | Produced nothing while their markdown was deleted (256 chains, 6,747 tool calls) |
| Blocks before the first anchor | Discarded (17 chains, 21,037 blocks) — one 34 MB chain carries its only anchor 23.5 MB in |
| A chain converting to nothing | Passed verification vacuously, then had every part unlinked |
| `aws_secret_truncated` backtracking | Pinned the monitor at ~100% CPU — **alive**, so health checks passed, but silent for over an hour |
| `aws_secret_standalone` matching any 40-char token | Every git SHA written as `<AWS_SECRET_REDACTED>` |

The last two had been corrupting the corpus at *write* time for as long as they
existed. Both redaction defects are now guarded — the backtracking one by a time
bound rather than a pattern assertion, so it keeps covering patterns added later.

See [LSL — Session format](core-systems/lsl.md#session-format).

---

## Measurement & Experiments — cross-agent runner, live KB axis, grouped dashboard (2026-07-23)

The v7.3 cross-agent experiment harness became a genuine measurement instrument:

- **Live knowledge-injection axis.** `env: kb-on` now injects **gated** knowledge into each cell via the agent's native channel (`lib/experiments/cell-injection.mjs`); previously the axis was inert. The gate (`src/retrieval/retrieval-service.js` + `relevance-judge.js`) applies an IDF floor + an LLM relevance judge and **fails CLOSED** for experiment cells — "useful know-how, or nothing." Injection now defaults **off** unless `kb-on`.
- **Sandbox hardening.** Every cell restores into an isolated worktree; `neutralizeSandboxRules()` strips restored rules files and a post-cell escape guard + `PWD`-pin keep the agent inside its sandbox (a restored `CLAUDE.md`'s hardcoded path had leaked opencode writes to the real repo).
- **Honest scoring.** The judge is pinned to **Opus 4.8**; `runJudge({forceScore})` scores empty spec cells as failures; a scratch-index diffstat + post-restore baseline commit make new-file deliverables scoreable without restore noise.
- **Dashboard.** The Runs table now **groups by experiment-run** (collapsible parents + an ambient bucket); the Compare tab merged two-run and variant-matrix views; a new **Avenues** tab ranks forked spans (promote / prune); and per-value **score tooltips** surface the judge's rationale.

See the [Measurement Tutorial](measurement/tutorial.md) and the new [Dashboard Reference](measurement/dashboard-reference.md).

---

## Knowledge Injection — Copilot per-turn injection is now version-adaptive multi-channel (2026-07-19)

GitHub Copilot previously received only a session-start baseline; per-turn injection was blocked because Copilot filesystem hooks can only inject via an `additionalContext` field, and *which* event's `additionalContext` is honored changes between Copilot versions (`postToolUse` on ≤ 1.0.71; `userPromptSubmitted` newly on 1.0.72+, where `postToolUse` went flaky). A fixed channel was never upgrade-safe.

`src/hooks/copilot-channel-capabilities.js` now maps the installed Copilot version to the set of channels to emit on, and that set *is* the deduplication:

| Copilot version | Emit set | Result |
|-----------------|----------|--------|
| ≤ 1.0.71 | `postToolUse` only | injected once |
| 1.0.72 – 1.0.x | `userPromptSubmitted` only | injected once, no duplicate |
| unknown / ≥ 1.1.0 | both (fail-safe) | delivery guaranteed, tolerates one duplicate |

Retrieval runs at most once per turn (block cached in the session stash; the fail-safe second channel reuses it). Overrides: `COPILOT_KB_CHANNELS` (force set / `none`), `COPILOT_VERSION` (test). `scripts/verify-copilot-hook-injection.sh` reports which channel delivers after an upgrade, to keep the map honest. Resolver + end-to-end tests under `tests/experiments/copilot-*.test.mjs`.

See [Knowledge Context Injection](architecture/knowledge-injection.md#github-copilot-per-turn-version-adaptive-multi-channel).

---

## Observational Memory — SQLite → km-core cutover complete (2026-06-05)

Phase 44 Plans 12 → 18 finished cutting every production code path off the legacy `.observations/observations.db` SQLite file. The file was archived to `.observations/observations.db.archived.2026-06-05` after Plan 44-18 Tasks 1-4 landed (commits `cf6c8da45` → `c837dc421`).

| Surface | Path | Pre-cutover | Post-cutover |
|---------|------|-------------|--------------|
| Write path | `src/live-logging/ObservationWriter.js` | SQLite single-owner writer (Plan 44-13) | km-core `GraphKMStore.putEntity` |
| Consolidator + insights re-synth | `src/live-logging/ObservationConsolidator.js` | SQLite reads for day-range scan + insight metadata | km-core `findByOntologyClass` + `getEntity` (Plan 44-17) |
| Retention pruner | `src/live-logging/ObservationPruner.js` | SQLite cutoff DELETE | km-core `findByOntologyClass` + per-entity `deleteEntity` (Plan 44-18 Task 2) |
| Retrieval freshness-rerank | `src/retrieval/retrieval-service.js` | SQLite `json_extract` over insights | km-core `getEntity` per insight id (Plan 44-18 Task 3) |
| obs-api `/health` | `scripts/observations-api-server.mjs` | reported `dbPath` + `dbExists` for the SQLite file | reports km-core readiness only (Plan 44-18 Task 5) |

The deferred Plan 44-12 § "fully unused observations.db" success criterion — carried through 44-13, 44-14, 44-17 — is now honored. obs-api keeps running cleanly with no SQLite handle; the `DB_PATH` constant was dropped from the script in the Task 5 cleanup commit. The archived file is preserved in `.observations/` (gitignored under `*.db.archived*`) for one-shot historical inspection should a regression need pre-cutover data.

---

## Constraint System

A run-through of the persisted `violation-history.json` showed that 9,387 of 9,780 lifetime violations (96 %) were `no-magic-numbers` — its `\b\d{2,}\b` pattern matched any 2+ digit number including port numbers, PIDs, and Bash command digits. Critical-severity rules like `no-hardcoded-secrets` had fired exactly once in the same window. A second sweep uncovered a config split-brain: host hooks loaded `${CODING_REPO}/.constraint-monitor.yaml` while the in-container dashboard loaded a stale `integrations/mcp-constraint-monitor/constraints.yaml`. Same rules diverged across the two — `no-console-log` ran as `error` on the host but `warning` in the dashboard.

| Change | Where | Effect |
|--------|-------|--------|
| `no-magic-numbers` retired | YAMLs across all projects + integration defaults | Dashboard noise dropped from ~9.8k entries to ~80 real violations |
| Single canonical config | `.constraint-monitor.yaml` is the only source; bind-mounted into the container; `findProjectConfig()` throws when missing instead of falling back | Dashboard, hooks and tests now agree on the rule set |
| `semantic_validation` removed | Stripped flag from all YAMLs; deleted the LLM-suppression branch in `constraint-engine.js` | Regex matches are authoritative — `no-hardcoded-secrets`, `no-eval-usage`, `debug-not-speculate`, `no-ukb-bash-command` all fire reliably again |
| Engine errors re-thrown | `checkConstraintsDirectly` no longer returns zero violations on engine failure | Surface bugs (split-brain, missing config, …) instead of pretending nothing was checked |
| `no-backup-files` rule corrected | Added `applies_to: file_path` + `tool_filter: ['Edit','Write']` | The filename-only pattern now actually matches filenames |

See [Constraint System](core-systems/constraints.md).

---

## Health Monitoring

### Phase 33 follow-on: statusline + ETM pipeline (May 8)

Five intertwined bugs surfaced during a single debugging pass after the Phase 33 coordinator cutover. All fixed; published-doc set rewritten.

| Symptom | Root cause | Fix |
|---------|-----------|-----|
| `monitoring:health-verifier STOPPED` permanent on dashboard | `[program:health-verifier]` ran `health-verifier.js start`, but the daemon subcommand was deleted in plan 33-04. Block had been kept with `autostart=false` as a transitional shim. | Removed the supervisord block entirely (treatment matches the earlier `browser-access` removal). |
| `[LSL🔴]` red on healthy panes; "RA" project missing from rollup | The badge logic in `combined-status-line.js` matched only by `(tmuxPane, project)` then `(sid, project)` keys; ETMs are project-singletons and inherit only the launcher's TMUX_PANE/CLAUDE_SESSION_ID, so per-pane lookups missed. | Added a project-level fallback that aggregates "best verdict" across all heartbeat entries for the project; also `degraded` heartbeats now correctly surface as `[LSL🟡]`. |
| LSL files stop appearing; observations stop appearing; ETMs report `running` for hours with `exchangeCount=0` | The host-side ETM inherited `CODING_TOOLS_PATH=/coding` (the in-container bind-mount path) from the `claude-mcp` launcher. The redactor tried to load `/coding/.specstory/config/redaction-patterns.json` (doesn't exist on host); `initialize()` threw *after* the singleton variable was assigned, so every later `redact()` call returned "not initialized" and stalled the whole pipeline. | New `resolveHostCodingPath()` rejects in-container paths and falls back to `__dirname/..`. Redactor singleton is now assigned only after `initialize()` resolves so a thrown init doesn't poison the cache. |
| `[🏥⏰]` stale verifier badge stuck for 28 h | `getHealthVerifierStatus()` read `.health/verification-status.json`. Plan 33-04 retired the file but the badge still tried. | Migrated to `GET :3034/health/state`; synthesizes `criticalCount` / `overallStatus` from coordinator services + databases + container probe. |
| Right-edge residue: `12:411`, `12:5096`, `13:0656` | Two stacked layers: (a) the wrapper did `.trim()` on cached output, dropping all space padding; (b) tmux's `#(shell-cmd)` then strips trailing ASCII whitespace from the producer output. Padding was being lost twice. | Wrapper preserves trailing whitespace. Producer pads to ≥220 codepoints (lower-bound cell count, computed via `[...s].length`) and ends with a non-breaking space (U+00A0) that survives ASCII trim. tmux always truncates to exactly 200 cells, fully overwriting prior-render residue. |
| Project shows 🟢 despite hours of inactivity (cooling lifecycle broken) | Phase 33's coordinator surfaces `lsl_by_project` as a 3-state rollup; the per-project user-activity age (the signal the lifecycle depends on) was never plumbed through. | Statusline now stats `lsl[*].transcriptPath` mtime client-side and buckets into the documented thresholds. The 🟢 → 🟠 → 🟤 → ⚫ → 💤 lifecycle is restored. |

See [Health Monitoring](architecture/health-monitoring.md), [Status Line](guides/status-line.md), and the updated [`health-monitoring-overview.png`](images/health-monitoring-overview.png) / [`health-coordinator-architecture.png`](images/health-coordinator-architecture.png) diagrams.

### `host.docker.internal` rewriting

The host-side `health-verifier` daemon kept reporting the LLM CLI proxy "unavailable" because `host.docker.internal` doesn't resolve outside Docker (the rule is shared with the in-container verifier, where it works). `checkHTTPHealth` now rewrites `host.docker.internal:*` → `localhost:*` when running on the host (`/.dockerenv` not present).

### Bind-mount staleness supervision

macOS Docker Desktop occasionally caches single-file bind-mounts and stops reflecting later host edits — what the dashboard saw inside the container was a truncated snapshot of `server.js` (195901 bytes vs 200086 on the host), which broke startup with a syntax error mid-line.

A new `verifyBindMountFreshness` check compares host `stat` vs `docker exec stat` for each watched file. On size mismatch it raises a `bind_mount_freshness` violation and the `refresh_bind_mounts` remediation runs `docker-compose up -d --force-recreate coding-services`.

![Bind-mount staleness detection](images/bind-mount-staleness-detection.png)

Watched files: `.constraint-monitor.yaml`, `.global-lsl-registry.json`, `server.js`, `consolidate-observations.js`. Add more in `config/health-verification-rules.json` under `services.bind_mount_freshness.files`.

See [Health Monitoring](architecture/health-monitoring.md).

---

## Observational Memory

### Single-owner observations gateway (May 3)

Periodic `observations.db.corrupted-*` files (10+ in 8 days) were traced to the canonical SQLite-on-Docker-Desktop-Mac corruption pattern: the host transcript monitor and the in-container dashboard both opened the file across the bind-mount boundary, and Apple Virtualization VM bind-mounts don't provide mmap coherence for SQLite's WAL/SHM shared memory.

A new host service — the **Observations API server** at `scripts/observations-api-server.mjs` (port 12436) — is now the single owner of `observations.db`. Every other consumer reaches the DB exclusively through this HTTP gateway:

| Consumer | Before | After |
|----------|--------|-------|
| Transcript monitor | `new ObservationWriter()` (direct SQLite) | `new ObservationApiClient()` POSTing `/api/observations/messages` |
| Dashboard reads (9 endpoints) | per-process readonly handle | thin HTTP forwarders to `host.docker.internal:12436` |
| Dashboard `POST /api/retrieve` | RetrievalService in container, opens DB | forward to host (RetrievalService runs in-process inside obs-api) |
| Dashboard `POST /api/consolidation/run` | spawn `consolidate-observations.js` child | forward to host (ObservationConsolidator runs in-process inside obs-api) |
| Container `.observations` mount | bind-mounted rw | **mount removed entirely** |

Pattern mirrors the OKB/VKB approach: one process owns the DB, everyone else over HTTP. Same five-phase rollout structure (build, migrate reads, migrate writes, migrate consolidation, drop bind mount). Verified by zero new corruption files in the 48 h window after cutover.

![Observation pipeline (single-owner host gateway)](images/observation-pipeline.png)

![Consolidation flow with in-process heartbeat](images/consolidator-heartbeat-flow.png)

### Per-project consolidation (Apr 26)

Phases A/B/C/D made the pipeline project-aware end-to-end:

- Observations carry a `project` column populated by the LSL classifier
- `ObservationConsolidator` partitions observations by project before LLM grouping
- Insight synthesis runs per project — no more cross-project narrative bleed
- Digests/Insights pages have a project selector; API accepts `?project=<name>`

### Consolidator heartbeat + orphan sweep (Apr, superseded May 3)

Detached spawn originally protected the SQLite WAL across dashboard restarts but left orphans immortal — a 21-hour 0%-CPU run on the live dashboard prompted the work. The CLI wrote `.observations/consolidation-heartbeat.json` every ~2 s; any stderr line refreshed it; the dashboard swept stale heartbeats on startup.

This whole arrangement was **superseded by the single-owner gateway above**: consolidation now runs in-process inside the host obs-api server, which already owns the SQLite handle. No spawn, no second writer, no orphan-child timeout enforcement to worry about. The heartbeat file is still written (now by the obs-api itself) and surfaced via `/api/consolidation/status` so the dashboard's progress indicator continues to work.

### Mixed-topic safeguards in the knowledge graph

A bug walk-through discovered a "GSD Statusline and Hook Integration" entity that bundled a GSD changelog with an LSL tmux-indicator description. Cause: fuzzy name dedup at Jaccard ≥ 0.7 with no content check — `hook` + `integration` overlap was enough to trigger a merge.

Three guards now run in `persistence-agent.ts`:

| Gate | Threshold | Notes |
|------|-----------|-------|
| Name match | Jaccard ≥ 0.85 over non-generic words; stop-list filters `hook`, `integration`, `system`, … | Requires ≥1 shared non-generic word |
| Content veto | Observation Jaccard ≥ 0.15 | Refuses merges where content disagrees |
| Mixed-topic detector | Pairwise observation Jaccard < 0.10 sets `metadata.mixed_topics: true` | Surfaced as an amber panel in the VKB Node Details |

### Sanitizer + redaction-pattern correction

- `ObservationSanitizer` repairs legacy `<AWS_SECRET_REDACTED>frag` corruption using sibling fields as the recovery oracle (e.g. matches by basename across `modifiedFiles` arrays).
- The `aws_secret_standalone` regex got lookarounds so a 40-char run inside a base64-like path can no longer be eaten as a "secret".

See [Observational Memory](core-systems/observational-memory.md).

---

![Digests page after the fix — clean list, redaction tokens shown as small sky-blue spans](images/log-digests.png)

![Observations page with project filter, time-range selector, and the same redaction-token treatment in compact summaries](images/observations-page.png)

![VKB knowledge graph after the entity split — GSD update and LSL tmux indicator are now separate nodes](images/vkb-knowledge-graph.png)

---

## Token Usage

### Phase 36: per-(window, user) hourly exports + model-name canonicalization + treemap hover (May 16)

The Token Usage dashboard had two structural problems and one cosmetic one. All three closed in Phase 36 (7 plans).

**Per-(window, user) hourly exports.** The single `.data/llm-proxy-export/token-usage.json` blob ballooned past 600 KB / 1457 rows after ~24 h on a single contributor and would have caused git merge conflicts as soon as a second user pushed exports. Switched to the same filesystem convention LSL uses: `YYYY/MM/YYYY-MM-DD_HHMM-HHMM_<hash6>.json`. The time-window string is now sourced from the health coordinator's new `/health/state.lsl_meta.current_window` field (single source of truth, computed by `getTimeWindow(utcToLocalTime(now))`); the proxy fetches with a 30 s cache + local fallback. The 6-char user-hash is exported by the wrapper script (`_work/rapid-llm-proxy/bin/start-llm-proxy.sh`) as `LLM_PROXY_USER_HASH` before `exec node`, derived from `scripts/user-hash-generator.js` — same hash logic used everywhere else in the project so it cross-machine-reproduces deterministically.

**Cross-user merge contract.** A `user_hash` column and `UNIQUE INDEX (user_hash, id)` discriminate rows. `hydrateFromExports()` runs on every proxy boot (the old `count > 0 → return` early-exit is gone) and recursively walks `<baseDir>/**/*.json`, inserting with `ON CONFLICT(user_hash, id) DO NOTHING`. After `git pull` brings down a peer's `..._<other-hash>.json`, the next proxy kickstart ingests it and the peer's rows appear in the dashboard alongside yours. The composite key supplies idempotency, not skipping.

**`.gitignore` cleanup.** `.db-wal` / `.db-shm` / `.db-journal` weren't covered by the old `*.db` rule, so `.data/llm-proxy/` kept showing dirty in `git status` whenever the SQLite WAL had data. Replaced the single `*.db` line with explicit per-suffix entries matching the existing `.data/knowledge.db` precedent. `!.data/llm-proxy-export/` allow-list preserves the new per-hour files for git.

**Model-name canonicalization.** The "By Model" panel was showing 8 rows for what is really 3 Claude models — each provider returns its own spelling and the proxy was recording the raw string verbatim. `canonicalizeModelName(raw)` now lives next to the existing model-maps in `proxy-bridge/server.mjs` and is applied once at the `logTokenCall` site. The raw spelling is preserved per row in a new `model_raw` column (same PRAGMA-guarded ALTER pattern as `user_hash`) so debugging "did Copilot serve the dated snapshot or the rolling alias?" still works. An idempotent backfill on proxy init rewrites pre-existing rows once (`WHERE model_raw IS NULL`); re-runs are no-ops.

| Family | Variants seen pre-canonicalization | Canonical |
|---|---|---|
| Sonnet 4.6 | `claude-sonnet-4-6` (CLI), `claude-sonnet-4.6` (Copilot), `Claude Sonnet 4.6` (Anthropic), bare `sonnet` (CLI fallback) | `claude-sonnet-4.6` |
| Haiku 4.5 | `claude-haiku-4-5-20251001` (Copilot dated), `claude-haiku-4.5`, `Claude Haiku 4.5` | `claude-haiku-4.5` |
| Opus 4.6 | (proactive) | `claude-opus-4.6` |

**Treemap hover tooltip.** The "Hover for details" subtitle on the Token Consumption by Process treemap was aspirational — `recharts.Treemap` had no `<Tooltip>` child, and the inline label only renders for boxes ≥ 40×30 px so smaller processes were silent. Added a `TreemapTooltip` component (process / total / in/out split / calls / avg latency) wired as a Tooltip child, plus an SVG `<title>` element inside each rect for screen-reader/native-browser fallback. Playwright-verified on both small (`reap-final`, 81×44 px) and large (`observation-writer`, 981×352 px) boxes.

See [Token Usage](architecture/token-usage.md) and the updated [`token-usage-architecture.png`](images/token-usage-architecture.png) / [`health-mon-tokens-usage.png`](images/health-mon-tokens-usage.png) diagrams.

---

## Dashboard / VKB rendering

| Fix | Symptom |
|-----|---------|
| `escapeHtml` pre-pass in `renderMarkdown` | `<USER_ID_REDACTED>` rendered as an unknown HTML element and disappeared, producing visually broken paths like `/Users//Agentic/...` |
| Redaction-token styling | All `<*_REDACTED>` markers now render as smaller (`text-[0.78em]`) sky-blue spans across observations, digests, and insights |
| `renderWithRedactionStyling` helper | Plain-text path renders (digest `filesTouched`, observation compact-row summaries) get the same treatment |
| VKB mixed-topic panel | Entities with `metadata.mixed_topics: true` get an amber warning in the Node Details sidebar |
| Hanging-indent bullets | Wrapped bullet text now aligns to the body, not under the marker |

---

## Other

- `coding-services` Docker config: `CODING_REPO=/coding` env var; bind-mounts for `.constraint-monitor.yaml`, `.mcp-sync/`, the dashboard `server.js`, and the consolidator CLI.
- `gsd-update` workflow: bumped to GSD `1.38.5` after the previous run; 7 custom skills (codecraft-zuul-api, ddad-rpu, find-docs, fix-vulnerabilities, get-codeowner, raas-api, s3-session-search) were preserved across the install.
- Cross-team relations + project-anchor connection in the KG so insights from online learning attach to the right project node.
