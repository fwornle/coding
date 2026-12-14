/**
 * How good are the findings? Precision from the reviewers' decisions on the
 * KB's source-alignment changesets: accepted / (accepted + rejected).
 * Held ones are not counted yet; discarded ones (withdrawn, not judged by a
 * person) never are. Broken down by what the judge knew about each finding,
 * so the numbers say which findings to trust (A4).
 *
 * Zero dependencies: `align stats` and the dashboard's chip both use it.
 */

const ACCEPTED = new Set(['accepted', 'applied']);

const bucket = () => ({ held: 0, accepted: 0, rejected: 0, precision: null });

function count(b, status) {
  if (status === 'held') b.held += 1;
  else if (ACCEPTED.has(status)) b.accepted += 1;
  else if (status === 'rejected') b.rejected += 1;
}

function settle(b) {
  const decided = b.accepted + b.rejected;
  b.precision = decided ? b.accepted / decided : null;
  return b;
}

/** What the two readings said: both chose the same side, not, or only one ran. */
export function agreementOf(finding) {
  const a = finding?.readings?.agree;
  return a === true ? 'readings agree' : a === false ? 'readings differ' : 'one reading';
}

/** The verdict's basis: the judge, one reading of two, or precedence (the judge could not tell). */
export function basisOf(finding) {
  return { judge: 'judge', 'one-reading': 'one reading decided', precedence: 'precedence' }[finding?.supports?.by] ?? 'unknown';
}

/**
 * Stats over source-alignment changesets (any status, as the KB lists them).
 * `byKind`, `byAgreement`, `byBasis`, `byQuotes` each map a label to
 * { held, accepted, rejected, precision }.
 */
export function alignmentStats(changesets) {
  const all = bucket();
  const groups = { byKind: {}, byAgreement: {}, byBasis: {}, byQuotes: {} };
  const outcomes = { done: 0, failed: 0, skipped: 0, waiting: 0 };
  let discarded = 0;
  let heldOldestAt = null;
  let lastSubmittedAt = null;
  let lastDecidedAt = null;
  for (const cs of changesets ?? []) {
    const f = cs.finding ?? {};
    const status = cs.status;
    if (status === 'discarded') { discarded += 1; continue; }
    count(all, status);
    const labels = {
      byKind: f.kind ?? cs.kind ?? 'unknown',
      byAgreement: agreementOf(f),
      byBasis: basisOf(f),
      byQuotes: (f.sides ?? []).every((s) => s.quoteVerified !== false) ? 'quotes verbatim' : 'a quote not found',
    };
    for (const [g, label] of Object.entries(labels)) {
      groups[g][label] ??= bucket();
      count(groups[g][label], status);
    }
    if (status === 'held' && (!heldOldestAt || cs.createdAt < heldOldestAt)) heldOldestAt = cs.createdAt;
    if (cs.createdAt && (!lastSubmittedAt || cs.createdAt > lastSubmittedAt)) lastSubmittedAt = cs.createdAt;
    const decidedAt = cs.review?.at;
    if (decidedAt && status !== 'held' && (!lastDecidedAt || decidedAt > lastDecidedAt)) lastDecidedAt = decidedAt;
    if (ACCEPTED.has(status)) {
      const edits = (cs.sourceEdits ?? []).length;
      const last = new Map();
      for (const o of cs.outcomes ?? []) last.set(o.edit, o.status);
      const whole = last.get(-1);
      for (let i = 0; i < edits; i++) {
        const st = last.get(i) ?? whole;
        if (st && st in outcomes) outcomes[st] += 1;
        else outcomes.waiting += 1;
      }
    }
  }
  settle(all);
  for (const g of Object.values(groups)) for (const b of Object.values(g)) settle(b);
  return { ...all, discarded, total: all.held + all.accepted + all.rejected, ...groups, outcomes, heldOldestAt, lastSubmittedAt, lastDecidedAt };
}

const pct = (p) => (p === null ? '—' : `${Math.round(p * 100)} %`);

/** Plain-text table for `align stats`. */
export function renderStats(s) {
  const out = [];
  out.push(`Findings in the KB: ${s.total} (${s.held} held, ${s.accepted} accepted, ${s.rejected} rejected${s.discarded ? `, ${s.discarded} discarded` : ''}).`);
  out.push(s.accepted + s.rejected
    ? `Precision: ${pct(s.precision)} of ${s.accepted + s.rejected} decided findings were accepted.`
    : 'Precision: nothing decided yet — accept or reject findings in the Changes view (Sources).');
  for (const [title, g] of [['By kind', s.byKind], ['By the two readings', s.byAgreement], ['By the verdict\'s basis', s.byBasis], ['By quotes', s.byQuotes]]) {
    const rows = Object.entries(g).sort((a, b) => b[1].accepted + b[1].rejected + b[1].held - (a[1].accepted + a[1].rejected + a[1].held));
    if (!rows.length) continue;
    out.push('');
    out.push(`${title}:`);
    for (const [label, b] of rows) {
      out.push(`  ${label.padEnd(22)} ${pct(b.precision).padStart(5)}   ${b.accepted} accepted, ${b.rejected} rejected, ${b.held} held`);
    }
  }
  const o = s.outcomes;
  if (o.done + o.failed + o.skipped + o.waiting) {
    out.push('');
    out.push(`Accepted edits: ${o.done} done, ${o.failed} failed, ${o.skipped} skipped, ${o.waiting} waiting for \`align apply\`.`);
  }
  return out.join('\n');
}

function age(ms) {
  const h = Math.floor(ms / 3_600_000);
  if (h < 1) return `${Math.max(1, Math.floor(ms / 60_000))} min`;
  if (h < 48) return `${h} h`;
  return `${Math.floor(h / 24)} days`;
}

/**
 * The dashboard's Align chip: { show, text, tone, title }. Hidden while the KB
 * holds no alignment findings at all; the count is what waits for review.
 * tone: idle (nothing held) | waiting | attention (an accepted edit failed).
 */
export function describeAlignmentChip(s, now = Date.now()) {
  if (!s || s.total === 0) return { show: false, text: '', tone: 'idle', title: '' };
  const lines = [];
  lines.push(s.held === 0
    ? 'Source alignment: no finding waits for review.'
    : `Source alignment: ${s.held} finding${s.held === 1 ? '' : 's'} held for review, oldest ${age(now - Date.parse(s.heldOldestAt))} old.`);
  const decided = s.accepted + s.rejected;
  if (decided) {
    lines.push(`Precision ${pct(s.precision)}: ${s.accepted} of ${decided} decided findings accepted.`);
    const parts = Object.entries(s.byAgreement).filter(([, b]) => b.precision !== null).map(([l, b]) => `${l} ${pct(b.precision)}`);
    if (parts.length > 1) lines.push(`  ${parts.join(', ')}.`);
  } else {
    lines.push('Precision: nothing decided yet.');
  }
  const o = s.outcomes;
  if (o.done + o.failed + o.skipped + o.waiting) {
    lines.push(`Accepted edits: ${o.done} done, ${o.failed} failed, ${o.waiting} waiting for \`align apply\`.`);
  }
  lines.push('Click to open the alignment findings in the knowledge viewer (new tab).');
  return {
    show: true,
    text: String(s.held),
    tone: o.failed > 0 ? 'attention' : s.held === 0 ? 'idle' : 'waiting',
    title: lines.join('\n'),
  };
}

/**
 * The chip over several KBs (the coding KB and the OKB): `kbs` is
 * [{ name, label, href, stats } | { name, label, href, error }]. Shown when any
 * KB holds alignment findings; the count is what waits for review across them;
 * the link goes to the KB with the most held (else the first with findings).
 */
export function describeAlignmentOverview(kbs, now = Date.now()) {
  const withFindings = kbs.filter((k) => k.stats?.total > 0);
  if (!withFindings.length) return { show: false, text: '', tone: 'idle', title: '', href: null };
  const held = withFindings.reduce((n, k) => n + k.stats.held, 0);
  const failed = withFindings.some((k) => k.stats.outcomes.failed > 0);
  const lines = [];
  for (const k of kbs) {
    if (k.error) { lines.push(`${k.label}: not reachable (${k.error})`); continue; }
    if (!k.stats?.total) continue;
    const one = describeAlignmentChip(k.stats, now).title.split('\n').filter((l) => !/^Click to open/.test(l));
    lines.push(`${k.label}:`, ...one.map((l) => `  ${l.replace(/^Source alignment: /, '')}`));
  }
  const target = [...withFindings].sort((a, b) => b.stats.held - a.stats.held)[0];
  lines.push(`Click to open the alignment findings of ${target.label} (new tab).`);
  return {
    show: true,
    text: String(held),
    tone: failed ? 'attention' : held === 0 ? 'idle' : 'waiting',
    title: lines.join('\n'),
    href: target.href,
  };
}
