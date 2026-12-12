---
name: kb
description: Search and read the coding knowledge base and the OKB (operational knowledge — RaaS / KPI-FW components, symptoms, root causes, resolutions) from the shell, with citable kb:// ids; mark items used/wrong/stale; propose KB changes for review. Use when the injected "Insights" are not enough, when the user asks what the KB knows about something, why a pipeline fails, or how a subsystem is designed, or when you find KB knowledge that is wrong or missing.
---

# /kb

`kb` (`bin/kb`) reaches both knowledge bases through `lib/kb/access.mjs`. Every result carries a
`cite` (`kb://<kb>/<entityType>/<id>`), a `source` line (files, sessions or document URL) and a
viewer link (`http://localhost:3032/viewer/<kb>?entity=<id>`).

Hook injection already puts the most relevant insights into each prompt. Reach for `kb` when
that is not enough: a follow-up question, a neighbour of an injected item, an OKB failure
pattern, or checking whether something is already known before you write it down.

## Commands

| Need | Command |
|---|---|
| Ranked hits across both KBs | `kb search <query> [--kb coding\|okb] [--type Insight] [--limit 10]` |
| Evidence for a question, cut to a token budget, one hop expanded | `kb retrieve <question> [--budget 2000]` |
| One entity: description, provenance, trust, relations | `kb get <cite\|id>` |
| Neighbours (depth 1–2) | `kb traverse <cite\|id> [--rel DEPENDS_ON] [--dir out\|in\|both] [--depth 2]` |
| Failure patterns / root causes / resolutions (OKB) | `kb rca <symptom> [--pipeline raas\|kpifw]` |
| Record that an item helped, is wrong, or is stale | `kb feedback <cite> used\|wrong\|stale --note "<why>"` |
| Propose a change (held for review, never applied directly) | `kb propose --data '<json>'` |
| What this directory may see | `kb scope` |

Add `--json` to any read command for the raw result.

## Rules

- **Cite what you rely on.** When an answer uses KB knowledge, give its `cite`. `kb retrieve`
  returns evidence, not an answer — you write the answer.
- **Check before trusting.** Look at `trust` (confidence, verification ratio, stale claims) and
  `source`. A KB item that disagrees with the code is wrong: say so and run
  `kb feedback <cite> wrong --note "<what the code says>"`. Use `stale` when it was true once.
- **Mark what helped**: `kb feedback <cite> used`. `wrong` / `stale` reports become update
  proposals: the gap miner (`node scripts/mine-kb-gaps.mjs`, daily via the health coordinator)
  turns them, and repo searches the KB could not answer, into held changesets.
- **Propose, don't write.** `kb propose` submits `source: agent`; the curation policy holds it
  until a person accepts it in the viewer's Changes view (`/viewer/<kb>?mode=changes`).
  Include a rationale and evidence (file paths, session ids, URLs):

  ```bash
  kb propose --data '{"kb":"coding","rationale":"…why…",
    "entities":[{"name":"…","entityType":"Detail","description":"…"}],
    "relations":[{"from":"<name in this proposal or id>","to":"kb://coding/…","type":"mentions"}],
    "evidence":["lib/kb/access.mjs:120"]}'
  ```

## Scope

- Coding KB: filtered to the teams of the repo you are in, like injection (`CODING_TEAMS`
  overrides).
- OKB: visible when those teams include `raas` or `kpifw` (`CODING_KB_OKB_TEAMS`), or with
  `CODING_KB_OKB=on`. Otherwise `kb search` covers the coding KB only and says why.

## MCP server (opt-in)

The same seven operations exist as the `knowledge` MCP server (`kb_search`, `kb_get`,
`kb_traverse`, `kb_retrieve`, `kb_rca_lookup`, `kb_feedback`, `kb_propose`). It is not
registered by default, because its schemas (about 850 tokens) would be charged to every
context window. To turn it on:

- for one launch: `CODING_KB_MCP=1 coding --claude`
- in another MCP config: `kb mcp-entry` (a server entry) or `kb mcp-entry --config` (a whole
  config)
- in kgbench: `--arms knowledge`

**In a box** (`coding --<agent> --box` / `--strict-box`) `kb` works the same: the box cannot
reach the backends, so `scripts/agent-box.mjs` runs the knowledge server on the host (scoped to
the box's workspace) and forwards it through the gate; `kb` finds it via `KB_RELAY_PORT`.
`CODING_KB_MCP=1` adds the MCP server inside the box as well.

Backends: obs-api `:12436` (coding KB) and OKM `:8090` (`OKM_API_URL`). If one is down,
`kb search` still answers from the other and adds a warning.
