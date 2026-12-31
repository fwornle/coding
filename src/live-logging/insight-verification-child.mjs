// The child of verifyInOwnProcess (insight-verification.mjs): one job in, verdicts out.

import { ObservationConsolidator } from './ObservationConsolidator.js';

const PROGRESS_EVERY = 100;

// The parent is gone (obs-api stopped): nobody is left to write the result.
process.on('disconnect', () => process.exit(0));

process.once('message', async ({ dbPath, insights }) => {
  try {
    const consolidator = new ObservationConsolidator({ dbPath });
    await consolidator.init();
    const roots = consolidator._defaultSearchRoots();
    const results = [];
    for (const insight of insights) {
      results.push(await consolidator.verifyInsight(insight, { roots, persist: false }));
      if (results.length % PROGRESS_EVERY === 0) process.send({ progress: results.length });
      // Between two insights, so a disconnect is noticed.
      await new Promise((r) => setImmediate(r));
    }
    process.send({ ok: true, results });
  } catch (err) {
    process.send({ ok: false, error: err.message });
  }
});
