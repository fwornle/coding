import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { autoConsolidationEnabled } from '../../lib/knowledge/consolidation-cadence.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cadence-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const settingsFile = path.join(dir, 'llm-settings.json');
const withFile = (text) => { fs.writeFileSync(settingsFile, text); return autoConsolidationEnabled({ settingsFile }); };

test('on when nothing was configured', () => {
  assert.equal(autoConsolidationEnabled({ settingsFile: path.join(dir, 'absent.json') }), true);
  assert.equal(withFile('{}'), true);
});
test('the switch decides', () => {
  assert.equal(withFile('{"consolidationCadence":{"enabled":false}}'), false);
  assert.equal(withFile('{"consolidationCadence":{"enabled":true}}'), true);
});
test('an unreadable settings file never switches it on', () => {
  assert.equal(withFile('{"consolidationCadence":'), false);
});
test('the coordinator asks before it triggers', () => {
  const src = fs.readFileSync(new URL('../../scripts/health-coordinator.js', import.meta.url), 'utf8');
  const cond = src.slice(src.indexOf('const CONSOLIDATION_THRESHOLD'), src.indexOf('[auto-consolidation] triggering'));
  assert.match(cond, /autoConsolidationEnabled\(\)/);
});
