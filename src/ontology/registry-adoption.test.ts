/**
 * Unit tests for Phase 42 Plan 03 — adopting km-core's OntologyRegistry
 * in place of B's deleted OntologyManager.
 *
 * RED gate:
 *   This file is added before OntologyManager.ts is removed and the two
 *   callers (ontology-classification-agent.ts + tools.ts) are rewired.
 *   The tests assert the post-state.
 *
 * GREEN gate:
 *   After Task 2 lands the rewire + the new LegacyOntologyAdapter, all 5
 *   behavior assertions pass and the build is clean.
 *
 * Run via: `npm run build && node --test dist/ontology/registry-adoption.test.js`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Resolve the repo-root + the flattened ontology directory.
// `dirname(__filename)` at test runtime resolves under dist/ontology/.
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
// Walk up 3 levels: dist/ontology -> dist -> semantic-analysis ->
// integrations -> coding. Plus `config/ontologies`.
const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..');
const ONTOLOGY_DIR = join(REPO_ROOT, 'config', 'ontologies');

// `src/` resolves to the on-disk source tree (not the compiled dist/).
const SRC_DIR = resolve(__dirname, '..', '..', 'src');

describe('Phase 42 Plan 03 — registry adoption', () => {
  // Test 1: zero `import.*OntologyManager` matches across src/
  it('Test 1: no `import.*OntologyManager` references remain in src/', () => {
    const matches = grepDir(SRC_DIR, /^.*import.*OntologyManager.*$/m);
    assert.deepEqual(
      matches,
      [],
      `expected ZERO import statements referencing OntologyManager, got: ${JSON.stringify(matches, null, 2)}`,
    );
  });

  // Test 2: zero `new OntologyManager(...)` instantiations
  it('Test 2: no `new OntologyManager` constructor calls remain in src/', () => {
    const matches = grepDir(SRC_DIR, /new\s+OntologyManager\b/);
    assert.deepEqual(
      matches,
      [],
      'expected ZERO `new OntologyManager` calls, got: ' + JSON.stringify(matches, null, 2),
    );
  });

  // Test 3: new km-core registry instantiation in ontology-classification-agent.ts
  // uses an absolute path matching the Docker bind-mount layout (/coding/config/ontologies)
  // OR resolves the host path at runtime via process.env / process.cwd.
  it('Test 3: ontology-classification-agent.ts wires `OntologyRegistry` to a Docker-internal ontology dir', () => {
    const path = join(SRC_DIR, 'agents', 'ontology-classification-agent.ts');
    const source = readFileSync(path, 'utf8');
    assert.match(
      source,
      /OntologyRegistry/,
      'expected the agent to reference OntologyRegistry',
    );
    // The agent must wire an ontologyDir that points at the flattened layout.
    // Accept either a literal '/coding/config/ontologies' (Docker bind-mount) or
    // a runtime-resolved path that joins 'config/ontologies' (host-side run).
    const wiresDir =
      source.includes('/coding/config/ontologies') ||
      source.includes("config/ontologies");
    assert.ok(
      wiresDir,
      'expected the agent to wire ontologyDir at config/ontologies (Docker absolute or host-relative)',
    );
  });

  // Test 4: km-core's `isValidClass` semantics replace OntologyManager's
  // `hasEntityClass` in the new adapter / agent path.
  it('Test 4: km-core registry surface (isValidClass) is exercised where hasEntityClass used to be', async () => {
    // Dynamic import — the registry sub-path resolves only at runtime inside
    // the container or when km-core is symlinked under node_modules.
    const m = await import('@fwornle/km-core');
    const registry = new m.OntologyRegistry({ ontologyDir: ONTOLOGY_DIR });
    assert.equal(typeof registry.isValidClass, 'function');
    // The flattened layout has Component declared in coding-ontology.json.
    assert.equal(registry.isValidClass('Component'), true);
    // A class that is not in any ontology must return false.
    assert.equal(registry.isValidClass('NonExistentClassXyz123'), false);
  });

  // Test 5: every ontology file in the flat directory (one with `meta` and
  // `classes`) is loaded as a domain; display settings and the old-format upper
  // are not. Component (coding-ontology.json) and Detail (D-53b) resolve.
  it('Test 5: km-core registry loads every flattened ontology file and resolves Component + Detail', async () => {
    const m = await import('@fwornle/km-core');
    const registry = new m.OntologyRegistry({ ontologyDir: ONTOLOGY_DIR });

    const expected = readdirSync(ONTOLOGY_DIR)
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(readFileSync(join(ONTOLOGY_DIR, f), 'utf8')))
      .filter((o) => o.meta?.name && o.classes)
      .map((o) => o.meta.name as string);
    for (const name of ['upper', 'coding-ontology', 'coding.lower']) {
      assert.ok(expected.includes(name), `${name} must be on disk`);
    }
    assert.deepEqual([...registry.getLoadedDomains()].sort(), expected.sort());

    // hasClass semantics (km-core named isValidClass): verify Component +
    // Detail both resolve.
    assert.equal(registry.isValidClass('Component'), true, 'Component must be valid');
    assert.equal(registry.isValidClass('Detail'), true, 'Detail must be valid (D-53b)');
  });
});

// ---------------------------------------------------------------------------
// Tiny grep helper — walks the src/ tree and returns matches.
// ---------------------------------------------------------------------------

function grepDir(root: string, pattern: RegExp): string[] {
  const out: string[] = [];
  walk(root, (file) => {
    if (!file.endsWith('.ts')) return;
    if (file.endsWith('.test.ts')) return; // tests describe the absence; don't self-match
    const content = readFileSync(file, 'utf8');
    for (const line of content.split('\n')) {
      if (pattern.test(line)) {
        out.push(`${file}: ${line.trim()}`);
      }
    }
  });
  return out;
}

function walk(dir: string, visit: (file: string) => void): void {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, visit);
    else if (st.isFile()) visit(full);
  }
}
