// Jest setup for every suite.
//
// KM roadmap P1: obs-api and the KB scripts journal held / reviewed
// changesets next to the graph exports in the user's data home. A test that
// holds one must not write it there, so every jest run journals into a
// temp dir unless a test chose its own.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

if (!process.env.KM_CHANGESET_JOURNAL_DIR) {
  process.env.KM_CHANGESET_JOURNAL_DIR = mkdtempSync(path.join(tmpdir(), 'jest-changeset-journal-'));
}
