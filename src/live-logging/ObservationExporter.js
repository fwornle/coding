/**
 * ObservationExporter - JSON export of observations, digests and insights.
 *
 * Writes the km-core store's Observation / Digest / Insight entities, in the
 * row shapes of `history-rows.js`, to `<data home>/kb/observation-export/`:
 *
 *   observations.json  — structured summaries (no raw messages; duds left out)
 *   digests.json       — daily thematic digests
 *   insights.json      — persistent project knowledge
 *   metadata.json      — export stats and timestamp
 *
 * A DERIVED view, rewritten from the store on every pass. It used to be the
 * only copy of anything older than the store's 7-day retention window, and
 * therefore merged "store ∪ what the file already had" — which also kept
 * every row the store had deliberately deleted. The store keeps the full
 * history now (nothing is pruned), so the export is exactly the store.
 *
 * The per-project slices in each learning checkout
 * (`<repo>/.coding/kb/observation-export/`) are no longer written: the full
 * history travels with the repo in km-core's month-sharded graph exports
 * (`lib/kb/layout.mjs`, `knowledge-graph/history/`), which hydrate reads.
 *
 * The export reads the store's graph directly, so it waits until a
 * progressive hydration has loaded all of it: a pass over the hot part only
 * would write a file missing the whole history.
 *
 * @module ObservationExporter
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  digestRow,
  insightRow,
  keepObservation,
  observationIdIndex,
  observationRow,
} from './history-rows.js';

export class ObservationExporter {
  /**
   * @param {Object} options
   * @param {Object} options.kmStore - km-core GraphKMStore. Must expose
   *   `.graph` (the Graphology instance); `whenHydrated()` / `hydration` are
   *   used when present.
   * @param {string} options.exportDir - Directory the files are written to.
   */
  constructor({ kmStore, exportDir }) {
    if (!kmStore) throw new Error('ObservationExporter: kmStore is required');
    if (!exportDir) throw new Error('ObservationExporter: exportDir is required');
    this.kmStore = kmStore;
    this.exportDir = exportDir;
    this._deferred = null;
  }

  /** False while a progressive hydration is still loading history. */
  _hydrated() {
    const h = this.kmStore.hydration;
    return !h || h.stage === 'complete';
  }

  /**
   * Export all three kinds. While the store is still hydrating, the pass is
   * deferred until it finishes (once, however many calls arrive meanwhile)
   * and `false` is returned; otherwise it runs now and returns `true`.
   */
  exportAll() {
    if (!this._hydrated()) {
      if (!this._deferred && typeof this.kmStore.whenHydrated === 'function') {
        this._deferred = this.kmStore.whenHydrated()
          .then(() => this.exportAll())
          .catch((err) => process.stderr.write(`[ObservationExporter] deferred export failed: ${err.message}\n`))
          .finally(() => { this._deferred = null; });
      }
      return false;
    }
    fs.mkdirSync(this.exportDir, { recursive: true });

    const allObservations = this._entities('Observation');
    const obsIndex = observationIdIndex(allObservations);
    const observations = allObservations.map(observationRow).filter(keepObservation)
      .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
    // Refs to a dud (left out above) would point at nothing in the file.
    const listed = new Set(observations.map((o) => o.id));
    const digests = this._entities('Digest')
      .map((e) => digestRow(e, obsIndex))
      .map((d) => ({ ...d, observationIds: d.observationIds.filter((id) => listed.has(id)) }))
      .sort((a, b) => (a.date || '').localeCompare(b.date || '') || (a.createdAt || '').localeCompare(b.createdAt || ''));
    const insights = this._entities('Insight').map(insightRow)
      .sort((a, b) => (b.confidence || 0) - (a.confidence || 0) || (b.lastUpdated || '').localeCompare(a.lastUpdated || ''));

    this._writeJSON('observations.json', observations);
    this._writeJSON('digests.json', digests);
    this._writeJSON('insights.json', insights);
    this._writeJSON('metadata.json', {
      exportedAt: new Date().toISOString(),
      counts: { observations: observations.length, digests: digests.length, insights: insights.length },
      source: 'km-core',
    });
    process.stderr.write(
      `[ObservationExporter] Exported ${observations.length} obs, ${digests.length} digests, ${insights.length} insights → ${this.exportDir}\n`,
    );
    return true;
  }

  /** Every node of `entityType` (as `findByOntologyClass` matches it). */
  _entities(entityType) {
    const graph = this.kmStore.graph;
    if (!graph) throw new Error('ObservationExporter: kmStore.graph not available');
    const out = [];
    for (const id of graph.nodes()) {
      const attrs = graph.getNodeAttributes(id);
      if (attrs && (attrs.entityType === entityType || attrs.ontologyClass === entityType)) out.push({ ...attrs, id });
    }
    return out;
  }

  /** Write JSON, skipping the write when the content is unchanged. */
  _writeJSON(filename, data) {
    const filePath = path.join(this.exportDir, filename);
    const content = JSON.stringify(data, null, 2) + '\n';
    try {
      if (fs.readFileSync(filePath, 'utf-8') === content) return;
    } catch { /* first write */ }
    const tmp = `${filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, content, 'utf-8');
    fs.renameSync(tmp, filePath);
  }
}
