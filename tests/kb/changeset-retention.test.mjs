// tests/kb/changeset-retention.test.mjs — lib/kb/changeset-retention.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  changesetRetentionDays, pruneChangesets, PRUNED_STATUSES, DEFAULT_RETENTION_DAYS,
} from '../../lib/kb/changeset-retention.mjs';

test('retention days: default, explicit, off, and junk falls back to the default', () => {
  assert.equal(changesetRetentionDays({}), DEFAULT_RETENTION_DAYS);
  assert.equal(changesetRetentionDays({ KM_CHANGESET_RETENTION_DAYS: '14' }), 14);
  for (const off of ['0', 'off', 'false', 'OFF']) assert.equal(changesetRetentionDays({ KM_CHANGESET_RETENTION_DAYS: off }), null);
  assert.equal(changesetRetentionDays({ KM_CHANGESET_RETENTION_DAYS: 'soon' }), DEFAULT_RETENTION_DAYS);
});

test('reviewed and open changesets are never in the pruned set', () => {
  for (const kept of ['held', 'proposed', 'accepted', 'rejected']) assert.ok(!PRUNED_STATUSES.includes(kept), kept);
});

test('pruneChangesets hands the gate the days, the statuses and dryRun', async () => {
  const calls = [];
  const gate = { compact: async (days, opts) => { calls.push([days, opts]); return 3; } };
  const r = await pruneChangesets(gate, { days: 7, dryRun: true });
  assert.equal(r.removed, 3);
  assert.deepEqual(calls, [[7, { statuses: [...PRUNED_STATUSES], dryRun: true }]]);
  await assert.rejects(pruneChangesets(gate, { days: 0 }));
  await assert.rejects(pruneChangesets(null, { days: 7 }));
});
