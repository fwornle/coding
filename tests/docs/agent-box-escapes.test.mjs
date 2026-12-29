/**
 * The agent-box escape-route pictures (docs + overview deck) and the table on
 * the Agent Box page come from ONE list, scripts/render-agent-box-escapes-svg.mjs.
 * Edit the list and re-run the script, never the SVGs or the table by hand.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderRoutes, renderCatalogue, withTable, ROUTES, CATALOGUE, STATUS, SOURCES } from '../../scripts/render-agent-box-escapes-svg.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => readFileSync(join(REPO, p), 'utf8');
const RUN = 'run: node scripts/render-agent-box-escapes-svg.mjs';
const rows = CATALOGUE.filter((r) => typeof r !== 'string');

describe('agent-box escape routes', () => {
  test('the committed files are what the lists render', () => {
    assert.equal(read('docs-content/images/agent-box-escape-routes.svg'), renderRoutes(), RUN);
    assert.equal(read('docs-content/images/agent-box-escape-catalogue.svg'), renderCatalogue(), RUN);
    const doc = read('docs-content/_tiers/core-systems/agent-box-escapes.deep.md');
    assert.match(doc, /:start [^\n]*-->\n\n\| /, 'without the blank line the table renders as text');
    assert.equal(withTable(doc), doc, RUN);
  });

  test('every row has a known status and known sources', () => {
    for (const r of ROUTES) assert.ok(STATUS[r.status], r.tries);
    for (const [status, tries, seen] of rows) {
      assert.ok(STATUS[status], tries);
      for (const s of seen) assert.ok(SOURCES[s], `${tries}: no link for ${s}`);
    }
  });

  test('a row that is not stopped says what is left to do', () => {
    for (const [status, tries, , , todo] of rows) assert.equal(Boolean(todo), status !== 'held', tries);
  });

  test('the docs page and the overview deck show the routes', () => {
    assert.match(read('docs-content/core-systems/agent-box-escapes.md'), /\(\.\.\/images\/agent-box-escape-routes\.svg\)/);
    assert.match(read('docs-content/overview.md'), /\(images\/agent-box-escape-routes\.svg\)/);
  });
});
