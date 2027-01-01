/**
 * What the Performance tab shows for the KB evaluation (KM roadmap P4):
 * per KB the committed baseline, the latest run and the recent gate
 * verdicts, read from the data home's kb-eval folder (scripts/kb-eval.mjs writes it).
 * Served by obs-api as GET /api/kb-eval/summary.
 */

import fs from 'node:fs';
import path from 'node:path';

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const files = (d, prefix) => { try { return fs.readdirSync(d).filter((f) => f.startsWith(prefix) && f.endsWith('.json')).sort(); } catch { return []; } };

export function kbEvalSummary({ dir, baselineDir, setDir, kbs = ['coding', 'okb'], gates = 10 } = {}) {
  const out = { kbs: {}, state: null };
  const state = readJson(path.join(dir, 'state.json'));
  if (state) out.state = { since: state.since ?? null, weeklyAt: state.weeklyAt ?? null, units: Object.keys(state.gated ?? {}).length };
  for (const kb of kbs) {
    const set = setDir ? readJson(path.join(setDir, `${kb}.json`)) : null;
    const baseline = readJson(path.join(baselineDir, `${kb}.json`));
    const runs = files(path.join(dir, 'runs'), `${kb}-`);
    const latest = runs.length ? readJson(path.join(dir, 'runs', runs.at(-1))) : null;
    const gateRecs = files(path.join(dir, 'gate'), `${kb}-`).slice(-gates).reverse()
      .map((f) => readJson(path.join(dir, 'gate', f))).filter(Boolean)
      .map((g) => ({
        at: g.at, unit: g.unit ?? null, hold: g.hold, drop: g.drop, reason: g.reason,
        flippedDown: g.flippedDown ?? [], flippedUp: g.flippedUp ?? [],
        passRate: g.summary?.passRate ?? null,
        reverted: g.revert?.reverted?.length ?? 0, revertError: g.revert?.error ?? g.revert?.failed?.error ?? null,
      }));
    out.kbs[kb] = {
      scenarios: set?.scenarios?.length ?? null,
      selection: set?.selection ?? null,
      baseline: baseline ? { at: baseline.at, summary: baseline.summary } : null,
      latest: latest ? { at: latest.at, summary: latest.summary } : null,
      gates: gateRecs,
    };
  }
  return out;
}
