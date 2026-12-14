/**
 * Findings → a readable report, grouped by the source that should change:
 * the shape the per-source changesets (A2) will take.
 */

const PRIO = { P1: 0, P2: 1, P3: 2 };

const where = (s) => {
  const l = s.locator ?? {};
  const lines = l.lines ? `:${l.lines[0]}${l.lines[1] !== l.lines[0] ? `-${l.lines[1]}` : ''}` : '';
  if (s.sourceKind === 'confluence') return `page ${l.pageId} v${l.version} "${s.title}"`;
  return `${l.path}@${String(l.commit ?? '').slice(0, 9)}${lines}`;
};

const quote = (q) => (q ? `> ${q.replace(/\n/g, '\n> ')}` : '> (nothing on this)');

export function renderMarkdown(doc) {
  const live = doc.findings.filter((f) => !f.dismissed);
  const groups = new Map();
  for (const f of live) {
    const keys = f.proposal.length ? f.proposal.map((p) => p.source) : ['undecided'];
    for (const k of keys) {
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(f);
    }
  }
  const out = [];
  out.push(`# Source alignment — run ${doc.run.id}`);
  out.push('');
  out.push(`Snapshot ${doc.run.snapshot}. ${doc.checked.length} items checked, ${live.length} findings`
    + ` (${live.filter((f) => f.status === 'new').length} new), ${doc.findings.length - live.length} dismissed by the second reading,`
    + ` ${doc.resolved.length} resolved since the last run, ${doc.pending.length} pending (model call failed).`);
  const u = doc.run.units;
  if (u) out.push(u.full ? `Full run: every target judged (${u.judged}).` : `${u.judged} targets judged; ${u.reused} unchanged since the last run, their earlier answers reused.`);
  const agreeing = live.filter((f) => f.readings.agree === true).length;
  const reread = live.filter((f) => f.readings.agree !== null).length;
  if (reread) out.push(`Readings agree on the supported side for ${agreeing} of ${reread} re-read findings.`);
  out.push('');
  for (const [src, list] of [...groups.entries()].sort((a, b) => (a[0] === 'undecided') - (b[0] === 'undecided') || a[0].localeCompare(b[0]))) {
    out.push(src === 'undecided' ? '## Undecided — an owner has to choose' : `## Changes to ${src}`);
    out.push('');
    for (const f of list.sort((a, b) => PRIO[a.priority] - PRIO[b.priority])) {
      const p = f.proposal.find((x) => x.source === src);
      out.push(`### ${f.priority} · ${f.kind} · ${f.topic}${f.status === 'new' ? ' · new' : ''}`);
      for (const s of f.sides) {
        out.push(`**${s.source}** — ${where(s)}${s.quoteVerified ? '' : ' — ⚠ quote not found verbatim'}${s.url ? ` — ${s.url}` : ''}`);
        out.push(quote(s.quote));
        out.push('');
      }
      const sup = f.supports.side === 'undecided' ? 'undecided' : `supports ${f.supports.side}`;
      out.push(`Judge: ${sup}${f.supports.by === 'precedence' ? ' (direction from precedence)' : f.supports.by === 'one-reading' ? ' (one reading only; the other could not tell)' : ''} — ${f.supports.reason}`);
      if (f.readings.second && f.readings.second !== 'pending') out.push(`Second reading: ${f.readings.agree ? 'agrees' : 'does not agree'} — ${f.readings.second.reason}`);
      if (p) {
        out.push(`Proposed (${p.action}): ${p.proposed || '(no text proposed)'}`);
      }
      out.push(`<sub>finding ${f.id}</sub>`);
      out.push('');
    }
  }
  if (doc.resolved.length) {
    out.push('## Resolved since the last run');
    for (const f of doc.resolved) out.push(`- ${f.kind}: ${f.sides.map((s) => s.title).join(' ↔ ')} (${f.id})`);
    out.push('');
  }
  if (doc.pending.length) {
    out.push('## Pending (re-run to retry)');
    for (const p of doc.pending) out.push(`- ${p.target} (${p.stage}): ${p.error}`);
  }
  return out.join('\n');
}
