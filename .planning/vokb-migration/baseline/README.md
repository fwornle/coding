# VKB baseline — 2026-12-05

The reference state of `/viewer/coding` before the VOKB migration touches the unified viewer.
Plan: `.planning/vokb-unified-migration.md` (§4 "VKB gate").

**Code:** coding `59c6d716`. The bundle served on `:3032` is byte-identical to a fresh `vite build`
of that source (same asset hashes: `index-CgKol4or.js`, `index-dWI28wQf.css`, `vendor-graph-URO_u-6e.js`,
`vendor-markdown-DunEf35g.js`, `vendor-react-DaMNQbqF.js`, `vendor-icons-4GBDDw2m.js`).

## Files

| File | What |
|---|---|
| `vitest.json` | unit tests: **1106 / 1106 pass** |
| `e2e.json`, `e2e-passlist.json` | `npx playwright test --project=unified-viewer` against Vite on :5173: **32 passed, 4 skipped, 44 failed, 1 timed out** (81) |
| `fp-*.json` | structural fingerprints from `../vkb-fingerprint.js` |
| `vkb-*.png` | screenshots, 1920×1080, `:3032/viewer/coding` |

Bundle (production build, uncompressed): `index` 547.18 kB, `vendor-markdown` 334.97 kB,
`vendor-graph` 170.08 kB, `vendor-react` 133.98 kB, `GraphQualityPanel` 14.94 kB,
`IssueTriageView` 11.34 kB, `vendor-icons` 9.68 kB, `HierarchyNavigator` 6.73 kB,
`TrendingPanel` 5.05 kB, CSS 78.11 kB.

## Fingerprint states

All on `:3032/viewer/coding` after the graph has loaded ("Showing N of M nodes" with N > 0):

| File | State |
|---|---|
| `fp-default-light.json` | fresh load, D3 renderer, light |
| `fp-selected-light.json` | node "Coding" selected (element-dispatched click), Default sub-tab |
| `fp-selected-dark.json` | same, theme toggled to dark |
| `fp-selected-sigma.json` | same, renderer toggled to Sigma |

The fingerprint excludes live data (counts, card titles, LSL ticks). Rerunning `default-light` on
unchanged code gave **zero differing keys**, so any diff means the UI changed.

### Refresh 2026-12-05 (after S7 and the quirk fixes, coding `e983bebc5`)

The four `fp-*.json` files were recaptured on current data; the other files are
unchanged from the original baseline. Two captures in a row gave zero differing
keys. Against the old fingerprints only live-data items moved:

- default: `+etm-tail-trigger-badge` (live ETM tail status), `+legend-source-auto`
  (a new entity source in the coding KB)
- selected (light, dark, sigma): `-lsl-nofm-badge`, `-lsl-tick-*`, `-view-insight-document`
  / control "View Insight Document", `+lsl-empty-state`, `+legend-source-auto`
  (the selected node "Coding" currently has no LSL ticks and no insight document)

The same differences appeared with `main`'s pre-fix OntologyFilter swapped in,
so they come from the data, not from code.

```bash
gsd-browser eval "$(cat .planning/vokb-migration/vkb-fingerprint.js)"
```

Run all four states and diff them in one go with `.planning/vokb-migration/vkb-gate.sh <outdir>`
(against Vite on :5173). `fpdiff.py` ignores the URL and `etm-tail-trigger-badge`: that badge is
the unread-observation count and appears whenever observations arrive, so it is live data (S2 saw
it only in the new capture, S3 only in the baseline).

## The E2E suite was already red

45 of 81 fail on unchanged code, so the gate is "**same pass list**", not "all green". Causes seen:

- **Stale specs:** e.g. `55-coding-surfaces` expects `hierarchy-navigator` mounted on load; it now
  lives in the collapsed *Hierarchy* section and mounts only when opened. Similar for teams,
  sub-tab and legend testids.
- **Load race:** the coding graph takes minutes to paint on the dev server ("Loading coding
  graph…"); count assertions run before it arrives.
- **Flaky under load:** `55-coding-surfaces` + `56.1-many-to-many` alone fail 4 tests, against 6 in
  the full run. Before calling a newly failing test a regression, rerun its file alone 3× (see
  memory `reference_flaky_tests_under_load`).

Repairing the suite is a separate task; the migration must not add failures to it.

## Not in the baseline

- `vkb-08` (Markdown tab): there is no Markdown tab for a coding entity; the screenshot was dropped.
- Pixel diffs: node positions and counts move with live data (3895 → 3900 nodes during capture), so
  screenshots are for eyeballing only; fingerprints are the gate.
