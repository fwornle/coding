/**
 * tests/live-logging/ObservationExporter.source-field.test.js
 *
 * Two row-shape contracts of the JSON export:
 *
 * 1. `metadata.source` reaches observations.json (Phase 51 Plan 51-16 UAT:
 *    the projection once dropped it, and every consumer saw `source=None`).
 *
 * 2. A digest's observation refs resolve to the observation rows' ids. The
 *    writer hands out an observation's LEGACY id, and digests store those;
 *    observation rows are keyed by the graph id. The old exporter compared the
 *    two directly, found no match, and stripped every recent digest's refs as
 *    "dangling" — 2026-12-20: all digests since the km-core cutover had zero
 *    observations in the export while the graph held 205 valid edges.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ObservationExporter } from '../../src/live-logging/ObservationExporter.js';

function fakeKmStore(entities) {
  const byId = new Map(entities.map((e) => [e.id, e]));
  return { graph: { nodes: () => [...byId.keys()], getNodeAttributes: (id) => byId.get(id) } };
}

const obs = (id, legacy, metadata = {}) => ({
  id,
  entityType: 'Observation',
  ontologyClass: 'Observation',
  description: `Intent: ${id}`,
  createdAt: '2026-12-01T10:00:00.000Z',
  legacyId: legacy ? { system: 'A', id: legacy } : undefined,
  metadata: { agent: 'claude', project: 'coding', quality: 'normal', ...metadata },
});

let tmpDir;
let exportDir;
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'observation-exporter-'));
  exportDir = path.join(tmpDir, 'export');
});
afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const read = (f) => JSON.parse(fs.readFileSync(path.join(exportDir, f), 'utf-8'));

describe('ObservationExporter — metadata.source round-trip', () => {
  test('exporter carries metadata.source through to observations.json', () => {
    new ObservationExporter({
      kmStore: fakeKmStore([
        obs('o-live', null, { source: 'sub-agent' }),
        obs('o-backfill', null, { source: 'sub-agent-backfill' }),
        obs('o-regular', null),
      ]),
      exportDir,
    }).exportAll();
    const bySource = Object.fromEntries(read('observations.json').map((r) => [r.id, r.source]));
    expect(bySource).toEqual({ 'o-live': 'sub-agent', 'o-backfill': 'sub-agent-backfill', 'o-regular': null });
  });
});

describe('ObservationExporter — digest → observation refs', () => {
  test('legacy-id refs resolve to graph ids; unknown refs and duds are dropped', () => {
    const dud = obs('o-dud', 'legacy-dud', { quality: 'low' });
    dud.description = 'Intent: none.\nResult: No actionable content.';
    new ObservationExporter({
      kmStore: fakeKmStore([
        obs('019f-graph-a', 'legacy-a'),
        obs('019f-graph-b', null),
        dud,
        {
          id: '019f-digest',
          entityType: 'Digest',
          ontologyClass: 'Digest',
          name: 'theme',
          createdAt: '2026-12-01T12:00:00.000Z',
          legacyId: { system: 'A', id: 'legacy-digest' },
          metadata: { date: '2026-12-01', observation_ids: ['legacy-a', '019f-graph-b', 'legacy-dud', 'gone'] },
        },
      ]),
      exportDir,
    }).exportAll();
    const [digest] = read('digests.json');
    expect(digest.id).toBe('legacy-digest'); // insights' digest_ids use legacy ids
    expect(digest.observationIds).toEqual(['019f-graph-a', '019f-graph-b']);
    const listed = new Set(read('observations.json').map((o) => o.id));
    for (const id of digest.observationIds) expect(listed.has(id)).toBe(true);
  });
});
