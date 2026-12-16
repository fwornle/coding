// A km-core store for ObservationWriter suites, injected as `kmStore`.
//
// These suites test the writer's own logic (gates, dedup, stamps), not
// persistence, so the store is LevelDB in the test's tmpdir. The writer leaves
// an injected store to its owner: afterEach calls closeTestKmStores().

import path from 'node:path';
import { GraphKMStore, defaultOntologyDir } from '@fwornle/km-core';

const opened = [];

/** Open a store under `dir` (leveldb/ + exports/). */
export async function openTestKmStore(dir) {
  const dbPath = path.join(dir, 'leveldb');
  const exportDir = path.join(dir, 'exports');
  const ontologyDir = defaultOntologyDir();
  const store = new GraphKMStore({ dbPath, exportDir, ontologyDir });
  await store.open();
  opened.push(store);
  return store;
}

/** Close every store openTestKmStore opened. */
export async function closeTestKmStores() {
  while (opened.length) {
    try { await opened.pop().close(); } catch { /* already closed */ }
  }
}
