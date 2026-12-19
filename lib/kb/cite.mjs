// How a KB item is cited (KM roadmap P2, P5): `kb://<kb>/<entityType>/<id>`
// plus one line naming where its knowledge came from. Shared by the kb CLI /
// MCP server (lib/kb/access.mjs) and the injection block
// (src/retrieval/token-budget.js), so a cite the hook injects is the cite
// `kb get` resolves.

export const citeOf = (kb, entityType, id) => `kb://${kb}/${entityType || 'Entity'}/${id}`;

/** coding keeps some metadata objects as JSON strings. */
function obj(v) {
  if (v && typeof v === 'object') return v;
  if (typeof v === 'string' && v.startsWith('{')) { try { return JSON.parse(v); } catch { return null; } }
  return null;
}

/** An id list stored as an array or as a JSON string. */
function list(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string' && v.startsWith('[')) { try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch { return []; } }
  return [];
}

/** One line naming where an entity's knowledge came from. */
export function sourceOf(entity) {
  const m = entity?.metadata ?? {};
  const refs = Array.isArray(m.sourceRefs) ? m.sourceRefs : [];
  if (refs.length) {
    const r = refs[0];
    return [r.label || r.title, r.url].filter(Boolean).join(' — ') + (refs.length > 1 ? ` (+${refs.length - 1} more)` : '');
  }
  const files = obj(m.codeVerification)?.referencedFiles;
  const prov = obj(m.provenance);
  const by = prov?.createdBy ?? prov?.lastConfirmedBy;
  const parts = [];
  if (Array.isArray(files) && files.length) parts.push(`files: ${files.slice(0, 3).join(', ')}${files.length > 3 ? ', …' : ''}`);
  const sessions = m.sessionIds ?? m.sessions ?? (m.sessionId ? [m.sessionId] : null);
  if (Array.isArray(sessions) && sessions.length) parts.push(`sessions: ${sessions.slice(0, 2).join(', ')}`);
  // Lineage: what the consolidator built this from. `kb get` lists the
  // matching synthesizedFrom / derivedFrom edges.
  const digests = list(m.digest_ids);
  if (digests.length) parts.push(`from ${digests.length} digest${digests.length === 1 ? '' : 's'}`);
  const observations = list(m.observation_ids);
  if (observations.length) parts.push(`from ${observations.length} observation${observations.length === 1 ? '' : 's'}`);
  if (by?.provider) parts.push(`by ${by.provider}${by.runId ? ` run ${by.runId}` : ''}${by.timestamp ? ` at ${by.timestamp.slice(0, 10)}` : ''}`);
  return parts.join('; ') || 'unknown';
}

