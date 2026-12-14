# Source alignment — keeping Confluence, knowledge packs and code consistent

Living plan. Started 2026-12-14. Update the phase table and the session log each session.

## The problem

The OKB ingests Confluence, knowledge packs, MkDocs and code (graphify) as they stand, one
source at a time. None of the ingest pipelines compares them. The comparison has been done
once, by hand, in `~/Agentic/_work/source-alignment` (2026-12-11/12, `crosscheck.py`,
`fetch_confluence.py`, `verify_change_requests.py`, hand-written `code-findings/*.md`), and
fed into the OKB as "open corrections" by `_work/okm-rebuild/ingest-findings.py` and
`ingest-deltas.py`. It worked, but it lives outside every repo, cannot be re-run, writes
markdown instead of reviewable changesets, and nothing applies a fix.

## Decisions

1. **A separate step, not part of ingest.** Ingest stays per source and deterministic; it only
   records exact provenance on every node (Confluence page id + version, pack path + commit,
   code repo + commit). Alignment reads several sources, needs an LLM and the code, and its
   fixes go to the sources themselves, not into the graph.
2. **No source is the master by default** (user, 2026-12-14). A pack is often derived from
   Confluence, but it can be better than the page (more context), and some packs were written
   from scratch. Code is usually right about behaviour, but a contradiction can be a code bug.
   So a finding states what each side says, with verbatim quotes, and the judge says which
   side its evidence supports and why. Precedence is CONFIG (per source pair and per topic
   kind), used to propose a direction, never to suppress a finding. "Only in the pack" is a
   proposal to add it to Confluence as much as a drift.
   The 2026-12-11 `crosscheck.py` prompt ("Confluence is the authoritative master") is
   therefore not carried over.
3. **What accepting a finding does is configurable** (user, 2026-12-14): per target source and
   finding kind — edit the Confluence page, comment on it, open a pack PR, open a code issue or
   draft PR, export a change request for the owner — in `align.yaml`, and from a config button
   on the changeset page (the button writes the same file).
4. **Reuse the judging that exists**:
   - `lib/kgbench/judge.mjs` — judge pinned to a strong model independent of the subject;
     per-item booleans over a checklist instead of a free-form score; tri-state, never throws
     (proxy down → pending, the run keeps what it has).
   - `lib/job-classes/replay-judge.mjs` — each comparison judged twice with the order
     swapped; a verdict only when both readings agree (cancels position bias).
   - `lib/job-classes/measure.mjs` — Cohen's kappa between two judge passes, to report how
     stable the judge is.
   - the proxy client (`proxyTeacher`), factored out to `lib/llm/proxy-complete.mjs` so the
     alignment code does not pull in job-classes' team/git closure.
5. **Standalone first, integrated when present** (user, 2026-12-14). The tool must run on a
   machine without coding: zero-dependency Node ESM in `lib/align/` (vendored js-yaml from
   `lib/features/vendor/`), its own CLI (`align`), its own skill file, extracted into a
   standalone package the same way glass is (`glass/manifest.yaml` pattern). The model call
   is injected: rapid-llm-proxy when reachable, otherwise the agent running the skill does the
   judging (`align check --emit-prompts` / `align ingest-judgments`). With coding or glass
   present, findings become changesets in the KB (km-core `source-edit`) and show in their
   viewers' Changes view.
6. **Appliers run where the credentials are, not in the KB** (A3). Accepting only records the
   decision; `align apply` carries out accepted findings with the action configured at that
   moment and records each outcome on the changeset (km-core 0.2.4 `outcomes`). An edit that
   cannot be placed fails with the reason and is listed for doing by hand — never a silent
   switch to another action. Decision 3's "the button writes the same file" became: the button
   writes the KB's settings (km-core 0.2.4 producer settings), which win over align.yaml while
   they exist, and `align config --pull` writes them into align.yaml. A viewer in a container
   cannot write a file on the machine that runs `align`.

## Findings format (A1)

One JSON document per run (`<workdir>/runs/<run-id>/findings.json`):

```text
run       id, started, config hash, model, snapshot ids
sources   per source: kind (confluence | pack | mkdocs | code), ref (space / repo + commit),
          items fetched
findings  id (stable hash of kind + both locators + normalised quotes)
          kind        contradiction | outdated | missing-here | only-here | code-finding
          topic       short label
          sides[]     source, locator (page id + version + heading | repo@commit:path:line),
                      url, quote (verbatim), quoteVerified
          supports    which side the judge's evidence supports, or "undecided"; reason
          proposal    per side that should change: target source, locator, current text,
                      proposed text, priority P1–P3
          readings    the two judge readings (order swapped) and whether they agree
          status      new | still-open | resolved (vs the previous run)
```

## Phases

| Phase | What | Status |
|---|---|---|
| A1 | `lib/align/`: config + findings format, snapshots (Confluence via confcli with code blocks, git files at a commit), retrieval (TF-IDF, port), symmetric judge with two readings, quote verification with locators, `align snapshot / check / report`; re-run on the 2026-12-11 targets and compare | done 2026-12-14 (code-side checks still TF-IDF only; graphify retrieval is open) |
| A2 | Findings → changesets (`source-edit`, km-core) reviewable in the Changes view; accept = export only | done 2026-12-14 in coding; OKB needs km-core 0.2.3 released + OKM pinned |
| A3 | Appliers per target, chosen by `align.yaml` actions (Confluence edit/comment via confcli, pack PR, code issue/draft PR, owner change request); config button | done 2026-12-14 in coding (km-core 0.2.4 local; OKB needs 0.2.4 released + OKM pinned; confcli `comment` needs rapid-toolkit merged) |
| A4 | Incremental re-checks (a finding records what it depends on), dashboard chip, precision from accept/reject | done 2026-12-14 in coding |
| A5 | Standalone extraction (manifest, package, install check) | done 2026-12-14 in coding (package built and checked; where it is published is open) |

## Session log

- 2026-12-14 — plan written; existing judges surveyed (decision 4); A1 built: `lib/align/`
  (config, snapshot, retrieve, quotes, judge, check, report, cli), `bin/align`, `/align` skill,
  `config/align.example.yaml`, `lib/llm/proxy-complete.mjs` (job-classes' `proxyTeacher` now
  delegates to it), proxy route `bg-source-alignment` (high, never offloaded; rapid-llm-proxy
  config). Tests: `tests/align/align.test.mjs`.
  Comparison run: pack raas-foundations concepts at b7040ac (the state the 2026-12-11 run saw)
  against the 40 Confluence pages that run used as context. Old run: 27 findings, no second
  reading. New: 17 raw, 8 dismissed by the second reading, 9 kept, all quotes verbatim, readings
  agree on 5. Lessons folded in: (1) the second reading must ask a question per kind — asking
  "incompatible?" of a missing fact dismissed 8 of 8 missing-here findings; (2) one undecided
  reading is not a disagreement; (3) crosscheck.py's IDF log(N/(1+df)) is ≤ 0 for common words
  in a small corpus (smoothed to log(1+N/df)); (4) the 20 % common-word cut only from 20 items.
  Open for A1 follow-up: code retrieval via graphify instead of TF-IDF; a run over code.
- 2026-12-14 — A2: km-core 0.2.3 (kind `source-edit`, source `source-alignment`, `sourceEdits` +
  `finding`; accepting changes no graph), coding policy holds every `source-edit`;
  `lib/align/changesets.mjs` + `align submit / export`; viewer Changes view: **Sources** scope,
  finding card (both quotes, lines, links, verdict, second reading, edit diff + action).
  First run against code: coding's Curation docs vs km-core's changeset code — 2 findings, both
  real (the docs lack `source-edit` and the accept-bulk route), both readings agree; submitted
  to the coding KB and left held for review.
- 2026-12-14 — A3: `lib/align/apply.mjs` (`align apply`, `align config`): comment / edit
  (confcli; `confcli comment` added to rapid-toolkit), pull-request / draft-pr (git worktree from
  the source's base, one PR per source, edits placed by verbatim quote or by the quoted lines),
  issue (gh), change-request (file), none; ledger `<workdir>/applied.json`. km-core 0.2.4:
  `outcomes` + `POST /changesets/:id/outcome`, producer settings `GET|PUT
  /changesets/settings/:source`. Viewer: **⚙ On accept…** in Sources (actions per source kind ×
  finding kind, saved to the KB), each edit shows the action in force and its outcome (link,
  error, or "waiting for align apply"). Tests: `tests/align/apply.test.mjs` (real git + bare
  origin, faked gh/confcli, in-process km-core API).
- 2026-12-14 — A4: `align check` is incremental. A unit (target + retrieved context) has a key
  over both content hashes, the context picked, the judge settings and the prompt code (hash of
  `extractMessages`/`rereadMessages`, so a prompt edit re-judges without a version bump). It
  stores the raw answers. Same key and no failed call → reused, re-parsed and rebuilt (so
  precedence/actions changes apply). `--full` asks everything. Findings carry `dependsOn`
  (unit key, hashes of both sides); `run.units` counts judged/reused. `lib/align/precision.mjs`:
  `align stats` gives precision = accepted/(accepted+rejected), by kind, readings agreement,
  verdict basis and verbatim quotes, plus edit outcomes. Dashboard: **Align N** chip (held
  count, precision tooltip, amber on a failed edit) via `/api/align/summary` on the dashboard
  server. Viewer: `?scope=sources` opens the Changes view on Sources. Not done: a chip for the
  OKB (the dashboard reads only the coding KB); precision does not yet feed back into the judge.
- 2026-12-14 — A5: `align/manifest.yaml` (every file listed, coding's layout kept so nothing
  is rewritten; overlay `align/overlay`: package.json, README) + `scripts/align/extract.mjs`
  (`--out [--pack]`, `--check`). It reuses glass's import scanner, not its extractor: glass's
  carries a token-DB smoke, a UI build, release notes and two targets. Verify: closed imports, no
  packages (align has none), computed sites as declared, no unreached code. Smoke = the install
  check: the shipped tests, `npm pack`, `npm install -g` into a temp prefix, `align help` +
  `align doctor` from the installed binary. Provenance `EXTRACTED.json` (coding commit + a hash
  per file, no timestamps; two extractions are identical; `--check` ignores it and compares the
  files). `align doctor [-c]`: node, git, confcli (+ `comment`, CONFLUENCE_URL), gh login per
  source host, each git source's ref (and whether it is behind origin), proxy, KB version. The
  doctor found the OKB config's pack checkout 2 commits behind origin/main: the 12:08 run judged
  b7040ac, before pack PR #10. The KB-side tests moved from apply.test.mjs into
  changesets.test.mjs, so apply.test.mjs ships. Package: 24 files, 42 shipped tests. Open: where
  to publish it (a repo, or a release asset of coding).
- 2026-12-14 — Finding identity (before the deployments). A fresh judgment re-words quotes, so
  the 15:52 re-check of the OKB pack (now `origin/main`, after pack PR #10) matched none of the
  8 KB findings by id. Fix: `rawId` (the quote hash) carries the earlier id; otherwise a match call
  (`matchMessages`: same kind, same item pair, "does finding 2 cover finding 1's fact") adopts the
  first covered id and lists further ones in `covers` (covered = neither new nor resolved).
  `align check --previous <run>`. km-core 0.2.5 (branch feat/withdraw, unreleased): `withdraw`
  → discarded with a note; `align submit` withdraws resolved/covered held findings. Live re-check
  against the 12:08 run: 2 kept their id (including the accepted one → PR #11), 7 resolved. Two
  of those (14-day grace period, `useCacheVersionGroup`) were checked as really fixed by pack
  PR #10. Not submitted yet (OKM needs 0.2.5).
  A3 follow-up: apply opened pack PR #11; a missing-here addition with no anchor lands at the
  end of the file (after the footnotes).
- 2026-12-14 — Deployments step 2, `align ui`. `lib/align/review-store.mjs`: the changesets API
  (source-edit subset, km-core envelope) over `<workdir>/review.json`. `file:` KB URLs go there,
  and it is the CLI's default without `kb.url`. `lib/align/ui-server.mjs`: node:http with the
  page plus `/api/v1/*` (local store, or passed through to kb.url), one server per workdir
  (`ui.json`), opens the browser. The page is `integrations/unified-viewer/align-ui/` (the
  Changes view, opened on Sources, theme hook), built by `npm run build:align` → `dist-align/`.
  Manifest `build:` ships it as `ui/` (the extractor runs the script and does not scan browser
  code). Package: 30 files, 48 shipped tests. Verified: local review (9 findings, accept in the
  page → `stats` / `apply --dry-run` see it), and the installed package's `align ui` against the
  OKB.
- 2026-12-14 — Deployments steps 4–5. coding: `install_align_review_page` (install.sh,
  install-state spec; builds `dist-align` for `align ui`, a warning on failure); the dashboard's
  Align chip reads the coding KB and the OKB (`describeAlignmentOverview`, link to the KB with
  the most held). glass: the align files in glass/manifest.yaml, a second build entry
  (unified-viewer align-ui → `align-ui/`), `glass align …` dispatches to align's CLI, README row
  and docs page. The page lives at `align-ui/` in the package and in glass (glass's `ui/` is its
  own UI). Verified: both glass targets extract closed (public deny-clean), glass 230/230 on the
  tree, `glass align stats` and `glass align ui` from the tree.
  Waiting for the user: push coding, publish rapid-toolkit (PR + hand-edit patch), km-core 0.2.5
  release + OKM pin, glass release.
