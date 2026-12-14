/**
 * Findings → changesets in a KB (A2, .planning/source-alignment.md).
 *
 * One changeset per finding, kind `source-edit` (km-core ≥ 0.2.3): its
 * `sourceEdits` are the finding's proposals (target, current text, proposed
 * text, action), its `finding` the finding itself, its evidence both quotes
 * with their links. `groupId` = `align:<run>:<source to change>`, so the
 * review can take one source at a time. A finding the judge left undecided
 * goes in with no edits: an owner has to choose.
 *
 * A finding is submitted once: a later run that finds it again (same id)
 * leaves the existing changeset alone, whatever its status — so a rejected
 * finding is not raised again.
 *
 * Accepting changes nothing in the graph. `align apply` (apply.mjs) carries
 * the accepted ones out and records each outcome here; `align export` writes
 * them all as change requests per source, whatever their action.
 */

import { fileURLToPath } from 'node:url';
import { reviewStore } from './review-store.mjs';

export const SOURCE = 'source-alignment';
export const KIND = 'source-edit';

const short = (s, n = 140) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** The parts of a finding a reviewer reads (no raw prompts, no full texts). */
function compactFinding(f) {
  return {
    id: f.id, kind: f.kind, topic: f.topic, priority: f.priority, status: f.status,
    sides: f.sides.map((s) => ({
      role: s.role, source: s.source, sourceKind: s.sourceKind, itemId: s.itemId, title: s.title,
      url: s.url, locator: s.locator, quote: s.quote, quoteVerified: s.quoteVerified,
    })),
    supports: f.supports,
    readings: { agree: f.readings.agree, first: f.readings.first, second: f.readings.second },
  };
}

export function changesetFor(doc, f) {
  const target = f.proposal[0]?.source ?? 'undecided';
  const t = f.sides[0];
  const edits = f.proposal.map((p) => {
    const s = f.sides.find((x) => x.source === p.source);
    return {
      target: { kind: p.sourceKind, source: p.source, itemId: p.itemId, title: s.title, url: s.url, locator: s.locator },
      current: p.current,
      proposed: p.proposed,
      action: p.action,
    };
  });
  const verdict = f.supports.side === 'undecided' ? 'undecided — an owner has to choose' : `evidence supports ${f.supports.side}`;
  return {
    source: SOURCE,
    kind: KIND,
    ops: [],
    sourceEdits: edits,
    finding: compactFinding(f),
    groupId: `align:${doc.run.id}:${target}`,
    provenance: { provider: 'align', model: doc.run.judge?.process ?? 'none', runId: doc.run.id, timestamp: doc.run.startedAt },
    rationale: `${f.priority} ${f.kind} (${f.topic}) in "${t.title}": ${verdict}. ${short(f.supports.reason, 400)}`,
    evidence: f.sides.map((s) => ({ kind: s.sourceKind, ref: s.url || s.itemId, excerpt: short(s.quote, 600) })),
  };
}

/** A KB at http(s)://…, or a local review store at file://… (review-store.mjs). */
async function call(base, path, init) {
  if (base.startsWith('file:')) {
    const body = init?.body ? JSON.parse(init.body) : null;
    const who = init?.headers?.['x-reviewer'];
    const res = await reviewStore(fileURLToPath(base))(init?.method ?? 'GET', path, who && body && !body.by ? { ...body, by: who } : body);
    return { status: res.status, body: res.body };
  }
  const r = await fetch(`${base.replace(/\/$/, '')}/api/v1${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', accept: 'application/json', ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(60_000),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}

async function api(base, path, init, { missing } = {}) {
  const { status, body } = await call(base, path, init);
  if (status === 404 && !body?.error?.startsWith?.('changeset')) {
    throw new Error(missing ?? `${base} records no changesets (no /api/v1/changesets): its km-core is older than 0.2.3 or has no curation gate`);
  }
  if (!body?.success) throw new Error(`${path}: ${body?.error ?? `HTTP ${status}`}`);
  return body.data;
}

/** Every alignment changeset the KB holds, any status. */
export async function existingChangesets(kbUrl) {
  return api(kbUrl, `/changesets?source=${SOURCE}&limit=100000`);
}

/**
 * Submit a run's findings. Dismissed findings are left out; findings already
 * submitted (any status) are skipped. Returns what happened per finding.
 */
export async function submitRun(doc, { kbUrl, dryRun = false } = {}) {
  const seen = new Map((await existingChangesets(kbUrl)).map((cs) => [cs.finding?.id, cs]));
  const out = [];
  for (const f of doc.findings) {
    if (f.dismissed) { out.push({ finding: f.id, result: 'dismissed' }); continue; }
    const prior = seen.get(f.id);
    if (prior) { out.push({ finding: f.id, result: `exists (${prior.status})`, changeset: prior.id }); continue; }
    if (dryRun) { out.push({ finding: f.id, result: 'would submit' }); continue; }
    const cs = await api(kbUrl, '/changesets', { method: 'POST', body: JSON.stringify(changesetFor(doc, f)) });
    seen.set(f.id, cs); // a finding twice in one run is submitted once
    out.push({ finding: f.id, result: cs.status, changeset: cs.id });
  }
  return out;
}

/**
 * Held changesets whose finding the run reports as resolved (gone from the
 * sources) or covered by a broader finding: withdrawn (km-core ≥ 0.2.5,
 * `discarded`, not a rejection, so precision is untouched). An older KB
 * gets the list only. Returns what happened per changeset.
 */
export async function withdrawResolved(doc, { kbUrl, dryRun = false, existing = null } = {}) {
  const held = new Map((existing ?? await existingChangesets(kbUrl)).filter((cs) => cs.status === 'held').map((cs) => [cs.finding?.id, cs]));
  const why = new Map();
  for (const f of doc.resolved ?? []) why.set(f.id, `resolved in run ${doc.run.id}: no longer found in the sources`);
  for (const f of doc.findings) for (const id of f.covers ?? []) why.set(id, `covered in run ${doc.run.id} by finding ${f.id}`);
  const out = [];
  for (const [id, reason] of why) {
    const cs = held.get(id);
    if (!cs) continue;
    if (dryRun) { out.push({ finding: id, changeset: cs.id, result: 'would withdraw', reason }); continue; }
    try {
      await api(kbUrl, `/changesets/${cs.id}/withdraw`, { method: 'POST', body: JSON.stringify({ by: 'align', note: reason }) },
        { missing: `${kbUrl}: its km-core is older than 0.2.5 (no withdraw)` });
      out.push({ finding: id, changeset: cs.id, result: 'withdrawn', reason });
    } catch (err) {
      out.push({ finding: id, changeset: cs.id, result: 'still held', reason, error: err.message });
    }
  }
  return out;
}

const TOO_OLD = (base) => `${base}: its km-core is older than 0.2.4 (no outcomes or settings)`;

/** Record what carrying out an accepted changeset did (km-core ≥ 0.2.4). */
export async function recordOutcome(kbUrl, id, outcome) {
  return api(kbUrl, `/changesets/${encodeURIComponent(id)}/outcome`, {
    method: 'POST', headers: { 'x-reviewer': outcome.by ?? 'align' }, body: JSON.stringify(outcome),
  }, { missing: TOO_OLD(kbUrl) });
}

/** The KB's settings for source alignment (the viewer's config button), or null. */
export async function getSettings(kbUrl) {
  try {
    return await api(kbUrl, `/changesets/settings/${SOURCE}`, undefined, { missing: TOO_OLD(kbUrl) });
  } catch (err) {
    // km-core 0.2.3 reads `settings` as a changeset id.
    if (err.message === TOO_OLD(kbUrl) || /changeset settings not found/.test(err.message)) return null;
    throw err;
  }
}

export async function putSettings(kbUrl, settings, by) {
  return api(kbUrl, `/changesets/settings/${SOURCE}`, {
    method: 'PUT', headers: { 'x-reviewer': by }, body: JSON.stringify({ settings }),
  }, { missing: TOO_OLD(kbUrl) });
}

/**
 * Accepted alignment changesets → one change-request document per source.
 * Returns { [sourceId]: markdown }.
 */
export function changeRequests(changesets) {
  const bySource = new Map();
  for (const cs of changesets) {
    for (const e of cs.sourceEdits ?? []) {
      if (!bySource.has(e.target.source)) bySource.set(e.target.source, []);
      bySource.get(e.target.source).push({ cs, e });
    }
  }
  const out = {};
  for (const [source, list] of bySource) {
    const lines = [`# Change requests for ${source}`, ''];
    lines.push(`${list.length} accepted change${list.length === 1 ? '' : 's'}, found by source alignment and accepted in review.`, '');
    const byItem = new Map();
    for (const x of list) {
      const k = x.e.target.title || x.e.target.itemId;
      if (!byItem.has(k)) byItem.set(k, []);
      byItem.get(k).push(x);
    }
    for (const [item, xs] of byItem) {
      lines.push(`## ${item}`, '');
      if (xs[0].e.target.url) lines.push(xs[0].e.target.url, '');
      for (const { cs, e } of xs) {
        const f = cs.finding ?? {};
        lines.push(`### ${f.priority ?? ''} ${f.kind ?? ''} — ${e.action}`.trim());
        lines.push(e.current ? `Now:\n\n> ${e.current.replace(/\n/g, '\n> ')}\n` : 'Now: (not there)\n');
        lines.push(`Proposed:\n\n> ${(e.proposed || '(no text proposed)').replace(/\n/g, '\n> ')}\n`);
        const other = (f.sides ?? []).find((s) => s.source !== e.target.source);
        if (other) lines.push(`Because ${other.source} says (${other.url || other.itemId}):\n\n> ${String(other.quote || '(nothing)').replace(/\n/g, '\n> ')}\n`);
        if (f.supports?.reason) lines.push(`Judge: ${f.supports.reason}\n`);
        lines.push(`Accepted by ${cs.review?.by ?? 'unknown'}${cs.review?.note ? ` — ${cs.review.note}` : ''}. Changeset ${cs.id}.`, '');
      }
    }
    out[source] = lines.join('\n');
  }
  return out;
}
