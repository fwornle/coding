/**
 * The review store without a KB: the changesets API that align and the
 * Changes view use (km-core ≥ 0.2.5's /api/v1/changesets routes, the
 * source-edit subset), kept in one JSON file in the workdir. `align submit /
 * apply / stats / config` reach it through `file:` URLs (changesets.mjs), and
 * `align ui` serves it over HTTP, so a machine without coding or a KB reviews
 * the same way. Every finding is held: there is no policy to apply.
 *
 * A request is (method, path under /api/v1, body) → { status, body } with
 * km-core's envelope ({ success, data } / { success: false, error }).
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const EMPTY = { version: 1, changesets: [], settings: {} };

function load(file) {
  try {
    return { ...EMPTY, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (err) {
    if (err.code === 'ENOENT') return structuredClone(EMPTY);
    throw new Error(`${file}: ${err.message}`);
  }
}

function save(file, doc) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

const ok = (data) => ({ status: 200, body: { success: true, data } });
const err = (status, error) => ({ status, body: { success: false, error } });

const OUTCOME_STATUSES = ['done', 'failed', 'skipped'];
const STATUSES = ['proposed', 'applied', 'held', 'accepted', 'rejected', 'discarded', 'failed', 'reverted'];

function summary(doc) {
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  let heldOldestAt = null;
  for (const cs of doc.changesets) {
    counts[cs.status] = (counts[cs.status] ?? 0) + 1;
    if (cs.status === 'held' && (!heldOldestAt || cs.createdAt < heldOldestAt)) heldOldestAt = cs.createdAt;
  }
  return { kb: 'local', ...counts, heldOldestAt };
}

/** A request handler over the store file. `now` and `id` are injectable for tests. */
export function reviewStore(file, { now = () => new Date(), id = randomUUID } = {}) {
  return async function request(method, urlPath, body = null) {
    const u = new URL(urlPath, 'http://local');
    const parts = u.pathname.replace(/^\/+|\/+$/g, '').split('/').map(decodeURIComponent);
    const doc = load(file);
    const find = (cid) => doc.changesets.find((c) => c.id === cid);
    const by = (b) => (typeof b?.by === 'string' && b.by.trim()) || 'unknown';

    if (parts[0] === 'entities') return { status: 404, body: { success: false, error: 'no graph in a local review' } };
    if (parts[0] !== 'changesets') return err(404, 'Not Found');

    if (parts.length === 1) {
      if (method === 'GET') {
        const want = u.searchParams.get('status')?.split(',').filter(Boolean);
        const source = u.searchParams.get('source');
        const limit = Number(u.searchParams.get('limit')) || 200;
        const list = doc.changesets
          .filter((c) => (!want || want.includes(c.status)) && (!source || c.source === source))
          .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
          .slice(0, limit);
        return ok(list);
      }
      if (method === 'POST') {
        if (body?.kind !== 'source-edit') return err(400, 'a local review holds source-edit changesets only');
        const at = now().toISOString();
        const cs = {
          ...body, id: id(), createdAt: at, status: 'held',
          decision: { action: 'hold', rule: -1, reason: 'local review: every finding is held for a person', at },
        };
        doc.changesets.push(cs);
        save(file, doc);
        return ok(cs);
      }
    }
    if (parts[1] === 'summary' && method === 'GET') return ok(summary(doc));
    if (parts[1] === 'settings' && parts[2]) {
      if (method === 'GET') return ok(doc.settings[parts[2]] ?? null);
      if (method === 'PUT') {
        const s = { source: parts[2], settings: body?.settings ?? {}, by: by(body), at: now().toISOString() };
        doc.settings[parts[2]] = s;
        save(file, doc);
        return ok(s);
      }
    }
    if (parts[1] === 'accept-bulk' && method === 'POST') {
      const out = [];
      for (const cid of body?.ids ?? []) {
        const cs = find(cid);
        if (!cs || cs.status !== 'held') { out.push({ id: cid, status: cs?.status ?? 'missing', error: cs ? `changeset ${cid} is ${cs.status}, not held` : `changeset ${cid} not found` }); continue; }
        cs.status = 'accepted';
        cs.review = { by: by(body), at: now().toISOString() };
        out.push({ id: cid, status: 'accepted' });
      }
      save(file, doc);
      return ok(out);
    }
    const cs = parts[1] ? find(parts[1]) : null;
    if (parts.length === 2 && method === 'GET') return cs ? ok(cs) : err(404, `changeset ${parts[1]} not found`);
    if (parts.length === 3 && method === 'POST') {
      if (!cs) return err(404, `changeset ${parts[1]} not found`);
      const verb = parts[2];
      if (verb === 'outcome') {
        if (cs.status !== 'accepted') return err(409, `changeset ${cs.id} is ${cs.status}, not accepted`);
        if (!OUTCOME_STATUSES.includes(body?.status)) return err(409, `outcome status must be one of ${OUTCOME_STATUSES.join(', ')}`);
        (cs.outcomes ??= []).push({ edit: body.edit ?? -1, action: body.action, status: body.status, ...(body.ref ? { ref: body.ref } : {}), ...(body.error ? { error: body.error } : {}), by: by(body), at: now().toISOString() });
        save(file, doc);
        return ok(cs);
      }
      if (verb === 'revert') return err(409, 'a local review has nothing to revert: accepting a finding changes no graph');
      const to = { accept: 'accepted', reject: 'rejected', withdraw: 'discarded' }[verb];
      if (!to) return err(404, 'Not Found');
      if (cs.status !== 'held') return err(409, `changeset ${cs.id} is ${cs.status}, not held`);
      cs.status = to;
      cs.review = { by: by(body), at: now().toISOString(), ...(body?.note ? { note: body.note } : {}) };
      save(file, doc);
      return ok(cs);
    }
    return err(404, 'Not Found');
  };
}

/** Where a config's local review lives. */
export const localStorePath = (cfg) => path.join(cfg.workdir, 'review.json');
