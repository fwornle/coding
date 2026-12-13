// KM roadmap P6: one km-core version across coding and OKM.
//   coding + semantic-analysis  link the submodule (file:../../lib/km-core)
//   OKM                         pins a GitHub release tarball of km-core
// Fails when semantic-analysis goes back to a packed copy, or when OKM's pin
// and the submodule disagree (bump one, bump the other). The OKM half runs
// where an OKM checkout is (OKM_DIR, else the usual place) and skips
// elsewhere; OKM's own tests/unit/km-core-version.test.ts checks its install.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const json = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const KM = json(path.join(ROOT, 'lib/km-core/package.json')).version;
const OKM = process.env.OKM_DIR
  || path.join(os.homedir(), 'Agentic/_work/rapid-automations/integrations/operational-knowledge-management');

test('semantic-analysis links the km-core submodule', { skip: !fs.existsSync(path.join(ROOT, 'integrations/semantic-analysis/package.json')) }, () => {
  const dep = json(path.join(ROOT, 'integrations/semantic-analysis/package.json')).dependencies['@fwornle/km-core'];
  assert.equal(dep, 'file:../../lib/km-core');
});

test('OKM pins the km-core release of the submodule version', { skip: !fs.existsSync(path.join(OKM, 'package.json')) && 'no OKM checkout' }, () => {
  const dep = json(path.join(OKM, 'package.json')).dependencies['@fwornle/km-core'];
  assert.equal(dep, `https://github.com/fwornle/km-core/releases/download/v${KM}/fwornle-km-core-${KM}.tgz`,
    `OKM pins ${dep}; lib/km-core is ${KM}`);
});
