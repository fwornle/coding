# VOKB reference — 2026-12-05

The original VOKB rebuilt from OKM HEAD (`6c61bec`), served on `localhost:3002` by `okb-services`,
API on `:8090` (`/api/v1/*` + `/api/okm/*`). This is what `/viewer/okb` must match.

## How it was rebuilt

- `viewer/`: `npm run build` on the host (the container bind-mounts `viewer/dist`).
- image: `docker compose build okb && docker compose up -d okb` in `docker/`.
- Rollback: image `docker-okb:pre-head-20261205` (April build, legacy `/api/*`) and
  `/Users/Q284340/Agentic/_work/okm-backups/2026-12-05/{okm-data,viewer-dist}.tgz`.

HEAD did not build as committed; three local, uncommitted fixes in the OKM repo:

| File | Change | Why |
|---|---|---|
| `vendor/rapid-llm-proxy-2.0.0.tgz` | added (copy of `_work/rapid-llm-proxy/…`) | `package.json` resolves it at `../../../rapid-llm-proxy/`, outside the build context |
| `docker/Dockerfile` | copy `vendor/*.tgz` (was only `rapid-llm-proxy-*`); place 2.0.0 at `/rapid-llm-proxy/`; `ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip` | km-core tarball was never copied; lockfile path; onnxruntime-node downloads the CUDA build on linux-x64 |
| `docker/docker-compose.yml` | `platform: linux/amd64` | fastembed 2.1.0 pins `@anush008/tokenizers` 0.0.0, which has no linux-arm64 binary; server crashed with `Cannot find module '@anush008/tokenizers-linux-arm64-gnu'` |

The amd64 image runs under Rosetta. A native arm64 image needs fastembed / tokenizers ≥ 0.6.0.

## Verified

- Health: `healthy`. Stats: 1665 nodes, 5221 edges, 1321 evidence, 344 patterns, 44 orphans,
  88% connected (identical to the April server). `/api/v1/export` 1665 / 5221.
- 200 on `/api/v1/{export,stats,entities,relations,ontology/classes,snapshots}`,
  `/api/okm/{rca/status,rca/dirs,patterns/trending,llm/settings,llm/history,llm/metrics,snapshots}`.
  404 on `/api/v1/stream` (VOKB doesn't use it) and on all legacy `/api/*`.
- All of VOKB's requests return 200; Stats shows 176 runs / 49 snapshots.
- `.data/exports/*.json` byte-identical to the backup (server did not rewrite data).

## Screenshots (1920×1080)

| File | View |
|---|---|
| `vokb-01-triage-light` | Issue Triage default |
| `vokb-02-incident-light` | incident detail (Symptoms / Root Causes / Resolutions) |
| `vokb-03-graph-selected-light` | View in Graph: focus mode + Entity Details |
| `vokb-04..06-*-light` | Evolution / Confidence / Timeline sub-tabs |
| `vokb-07-expanded-light` | relationship row, Argo sources, Raw Metadata expanded |
| `vokb-08-tour-light` | Guided Tour |
| `vokb-09-leftrail-light` | Legend + left rail sections expanded |
| `vokb-10-graph-noselect-light` | graph without selection + Recent Entities |
| `vokb-11-stats-light`, `vokb-12-llm-light` | Stats, LLM dialogs |
| `vokb-13-triage-dark`, `vokb-14-graph-noselect-dark` | dark mode |

Side effect: the unified viewer's `/viewer/okb` (Phase-61 `'legacy'` adapter on `/api/entities`,
`/api/relations`) now gets 404s and renders nothing. It is replaced by the OKB profile (plan S4).
