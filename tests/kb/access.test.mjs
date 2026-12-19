// KM roadmap P2: the knowledge-access operations behind `kb` and the opt-in
// `knowledge` MCP server, against stubbed obs-api / OKM backends.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import {
  createKbAccess, keyToUuid, uuidv7, parseCite, citeOf, sourceOf, resolveScope, KbError,
} from '../../lib/kb/access.mjs';
import { TOOLS, handleMessage, serve } from '../../lib/kb/mcp-server.mjs';

const CODING = 'http://coding.test';
const OKB = 'http://okb.test';

const ins = {
  id: '01a264bc-fa6e-7ae4-b0a4-e83ce4614fa6', name: 'Gate insight', entityType: 'Insight', layer: 'pattern',
  description: 'How the curation gate holds agent proposals.',
  metadata: { project: 'coding', confidence: 0.6, codeVerification: { referencedFiles: ['lib/kb/curation.mjs'], verificationRatio: 1, staleClaims: [] } },
};
const comp = {
  id: '019e5559-6a06-7188-8b21-36e27127ead4', name: 'CurationGate', entityType: 'SubComponent', layer: 'component',
  description: 'km-core gate.', metadata: { project: 'coding' },
};
const foreign = { id: '01a00000-0000-7000-8000-000000000001', name: 'Other team', entityType: 'Insight', metadata: { project: 'elsewhere' } };
const sym = {
  id: '9faeeb50-a18d-42ba-872f-d89b386d6cce', name: 'Validation timeouts', entityType: 'Symptom', layer: 'evidence',
  description: 'Timeouts calling validation.', metadata: { domain: 'raas', sourceRefs: [{ label: 'ADR-1', url: 'https://doc/1' }] },
};

function stubFetch({ calls = [], okbDown = false, changesetStatus = 'held' } = {}) {
  const coding = new Map([ins, comp, foreign].map((e) => [e.id, e]));
  const okb = new Map([[sym.id, sym]]);
  const rel = [{ source: ins.id, target: comp.id, attributes: { type: 'mentions' } }];
  const json = (data, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(data) });
  return async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: init.method, body });
    const store = u.origin === CODING ? coding : okb;
    if (u.origin === OKB && okbDown) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    if (u.pathname === '/api/retrieve') {
      return json({
        items: [
          { id: ins.id, tier: 'insights', score: 10, payload: { topic: ins.name } },
          { id: keyToUuid(comp.id), tier: 'kg_entities', score: 5, payload: { summary_preview: `${comp.name}\nkm-core gate.` } },
          { id: ins.id, tier: 'kg_entities', score: 4, payload: {} }, // same entity, second tier
          { id: foreign.id, tier: 'insights', score: 3, payload: {} },
        ],
      });
    }
    if (u.pathname === '/api/v1/search') {
      return json({ success: true, data: { results: [{ nodeId: `component:${comp.id}`, name: comp.name }] } });
    }
    if (u.pathname === '/api/okm/rca/lookup') {
      return json({ success: true, data: { totalCandidates: 1, matches: [{ entity: { ...sym, domain: 'raas' }, combinedScore: 0.8, confidence: { label: 'High' }, causalChain: [] }] } });
    }
    let m;
    if ((m = /^\/api\/v1\/entities\/(.+)$/.exec(u.pathname))) return json({ success: true, data: store.get(decodeURIComponent(m[1])) ?? null });
    if (u.pathname === '/api/v1/relations') {
      const from = u.searchParams.get('from');
      const to = u.searchParams.get('to');
      return json({ success: true, data: u.origin === CODING ? rel.filter((r) => (from ? r.source === from : r.target === to)) : [] });
    }
    if (u.pathname === '/api/v1/changesets' && init.method === 'POST') {
      return json({ success: true, data: { id: 'cs-1', status: changesetStatus, decision: { reason: 'untrusted proposer' } } }, 201);
    }
    return json({ success: false, error: 'no route' }, 404);
  };
}

const scopeCoding = { teams: ['coding'], projects: new Set(['coding']), okb: false, okbReason: 'not raas' };
const scopeAll = { teams: ['coding', 'raas'], projects: new Set(['coding']), okb: true, okbReason: 'team raas' };
const env = { KB_CODING_URL: CODING, OKM_API_URL: OKB, KB_VIEWER_URL: 'http://viewer.test' };
const make = (o = {}) => createKbAccess({ env, cwd: '/repo', scope: scopeAll, fetchImpl: stubFetch(o), ...o });

test('helpers: cite round-trip, point id, uuidv7, source line', () => {
  assert.deepEqual(parseCite('kb://okb/Symptom/abc'), { kb: 'okb', entityType: 'Symptom', id: 'abc' });
  assert.deepEqual(parseCite('evidence:abc'), { id: 'abc' });
  assert.equal(citeOf('coding', 'Insight', 'x'), 'kb://coding/Insight/x');
  // the value km-core's backfill gives the kg_entities point of this entity (verified live)
  assert.equal(keyToUuid('019e5559-6a06-7188-8b21-36e27127ead4'), '284a80ec-58b1-4e8e-b56b-fb9d2b41f278');
  assert.match(uuidv7(), /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(sourceOf(sym), 'ADR-1 — https://doc/1');
  assert.match(sourceOf(ins), /files: lib\/kb\/curation\.mjs/);
  // lineage counts, from arrays or from JSON strings
  assert.match(sourceOf({ metadata: { digest_ids: ['a', 'b'] } }), /from 2 digests/);
  assert.match(sourceOf({ metadata: { observation_ids: '["o1"]' } }), /from 1 observation$/);
  assert.equal(sourceOf({ metadata: { digest_ids: [] } }), 'unknown');
});

test('search: both KBs, kg_entities hits mapped back, duplicates and out-of-scope dropped, cited', async () => {
  const r = await make().search({ query: 'curation gate' });
  assert.deepEqual(r.kbs, ['coding', 'okb']);
  const cites = r.results.map((x) => x.cite);
  assert.ok(cites.includes(`kb://coding/Insight/${ins.id}`));
  assert.ok(cites.includes(`kb://coding/SubComponent/${comp.id}`), 'hashed point id resolved to the entity');
  assert.ok(cites.includes(`kb://okb/Symptom/${sym.id}`));
  assert.equal(new Set(cites).size, cites.length, 'no duplicates');
  assert.ok(!cites.some((c) => c.includes(foreign.id)), 'other team\'s project filtered');
  assert.equal(r.results.find((x) => x.kb === 'okb').url, `http://viewer.test/viewer/okb?entity=${sym.id}`);
});

test('search: OKB out of scope is skipped with a reason, not an error', async () => {
  const a = createKbAccess({ env, cwd: '/repo', scope: scopeCoding, fetchImpl: stubFetch() });
  const r = await a.search({ query: 'x' });
  assert.deepEqual(r.kbs, ['coding']);
  assert.match(r.warnings[0], /okb: not raas/);
  await assert.rejects(a.rcaLookup({ symptom: 'x' }), (e) => e instanceof KbError && e.code === 'out_of_scope');
  await assert.rejects(a.get({ id: `kb://okb/Symptom/${sym.id}` }), /OKB not in scope/);
});

test('search: one backend down degrades to a warning', async () => {
  const r = await make({ okbDown: true }).search({ query: 'x' });
  assert.ok(r.results.length > 0);
  assert.ok(r.warnings.some((w) => /OKB \(OKM\) unreachable .*ECONNREFUSED/.test(w)));
});

test('get: relations by type with cites; foreign project refused', async () => {
  const a = make();
  const g = await a.get({ id: ins.id });
  assert.equal(g.kb, 'coding');
  assert.deepEqual(g.relations['mentions (out)'], [{ cite: `kb://coding/SubComponent/${comp.id}`, name: comp.name }]);
  assert.equal(g.trust.confidence, 0.6);
  await assert.rejects(a.get({ id: foreign.id }), (e) => e.code === 'out_of_scope');
  await assert.rejects(a.get({ id: 'nope' }), (e) => e.code === 'not_found');
});

test('traverse: depth capped at 2, direction filter', async () => {
  const a = make();
  const t = await a.traverse({ id: ins.id, depth: 5 });
  assert.equal(t.depth, 2);
  assert.deepEqual(t.edges[0], { depth: 1, from: ins.id, to: comp.id, type: 'mentions' });
  const back = await a.traverse({ id: comp.id, direction: 'in' });
  assert.equal(back.edges[0].from, ins.id);
  const none = await a.traverse({ id: ins.id, direction: 'in' });
  assert.equal(none.edges.length, 0);
});

test('retrieve: evidence within the token budget, one-hop neighbours included, all cited', async () => {
  const r = await make().retrieve({ query: 'gate', budget: 5000 });
  assert.ok(r.tokensUsed <= r.budget);
  assert.ok(r.items.every((i) => i.cite.startsWith('kb://') && i.source));
  const tight = await make().retrieve({ query: 'gate', budget: 200 });
  assert.ok(tight.tokensUsed <= 200 && tight.items.length < r.items.length + 1);
});

test('retrieve: the budget buys full text, not 300-char snippets (P4 finding)', async () => {
  const saved = ins.description;
  const fact = 'THE-ANSWER-SITS-AT-CHAR-1500';
  ins.description = `${'context '.repeat(185)}${fact} and more.`; // ~1.5k chars
  try {
    const roomy = await make().retrieve({ query: 'gate', budget: 2000 });
    const top = roomy.items.find((i) => i.name === ins.name);
    assert.ok(top.text.includes(fact), 'the full text fits a 2000-token budget');
    assert.equal(top.truncated, undefined);
    assert.ok(roomy.tokensUsed <= roomy.budget);
    const tight = await make().retrieve({ query: 'gate', budget: 250 });
    const cut = tight.items.find((i) => i.name === ins.name);
    assert.ok(cut.truncated && !cut.text.includes(fact));
    assert.ok(cut.text.length >= 300, 'still at least the short text');
    assert.ok(tight.tokensUsed <= tight.budget);
  } finally {
    ins.description = saved;
  }
});

test('rcaLookup: maps matches to cited OKB items', async () => {
  const r = await make().rcaLookup({ symptom: 'timeouts', pipeline: 'raas' });
  assert.equal(r.matches[0].cite, `kb://okb/Symptom/${sym.id}`);
  assert.equal(r.matches[0].confidence, 'High');
});

test('feedback: appends JSONL; bad verdict refused', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-fb-'));
  const a = createKbAccess({ env, cwd: '/repo', scope: scopeAll, fetchImpl: stubFetch(), feedbackDir: dir, now: () => new Date('2026-12-12T10:00:00Z') });
  const r = await a.feedback({ id: `kb://coding/Insight/${ins.id}`, verdict: 'stale', note: 'renamed' });
  const line = JSON.parse(fs.readFileSync(path.join(dir, '2026-12-12.jsonl'), 'utf8').trim());
  assert.equal(r.recorded, true);
  assert.equal(line.verdict, 'stale');
  assert.equal(line.kb, 'coding');
  await assert.rejects(a.feedback({ id: ins.id, verdict: 'great' }), (e) => e.code === 'bad_input');
});

test('propose: submits source agent with new ids wired into relations', async () => {
  const calls = [];
  const a = createKbAccess({ env, cwd: '/repo', scope: scopeAll, fetchImpl: stubFetch({ calls }), agent: 'claude' });
  const r = await a.propose({
    rationale: 'add the missing gate component',
    entities: [{ name: 'NewThing', entityType: 'Detail' }],
    relations: [{ from: 'NewThing', to: `kb://coding/Insight/${ins.id}`, type: 'mentions' }],
  });
  assert.equal(r.status, 'held');
  const post = calls.find((c) => c.url.endsWith('/api/v1/changesets'));
  assert.equal(post.body.source, 'agent');
  assert.equal(post.body.kind, 'add');
  assert.equal(post.body.provenance.provider, 'claude');
  const put = post.body.ops[0];
  assert.equal(post.body.ops[1].relation.from, put.entity.id);
  assert.equal(post.body.ops[1].relation.to, ins.id);
  assert.equal(r.ids.NewThing, put.entity.id);
  await assert.rejects(a.propose({ rationale: 'x' }), (e) => e.code === 'bad_input');
  await assert.rejects(a.propose({ rationale: 'long enough reason', entities: [] }), /nothing to propose/);
});

test('resolveScope: OKB by team, forced by env', () => {
  const teamsOpts = { teamsDoc: { teams: { raas: { repos: [{ path: '/r/raas' }] } } }, repos: [] };
  assert.equal(resolveScope({ cwd: '/nonexistent', env: { CODING_TEAMS: 'raas' }, teamsOpts }).okb, true);
  assert.equal(resolveScope({ cwd: '/nonexistent', env: { CODING_TEAMS: 'coding' }, teamsOpts }).okb, false);
  assert.equal(resolveScope({ cwd: '/nonexistent', env: { CODING_TEAMS: 'coding', CODING_KB_OKB: 'on' }, teamsOpts }).okb, true);
  assert.equal(resolveScope({ cwd: '/nonexistent', env: { CODING_TEAMS: 'raas', CODING_KB_OKB: 'off' }, teamsOpts }).okb, false);
  assert.equal(resolveScope({ cwd: '/nonexistent', env: { CODING_TEAMS: 'coding', CODING_KB_OKB_TEAMS: 'coding' }, teamsOpts }).okb, true);
});

test('MCP: seven tools on one page, small schema, errors as tool results', async () => {
  assert.equal(TOOLS.length, 7);
  const access = make();
  const list = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { access });
  assert.equal(list.result.tools.length, 7);
  assert.equal(list.result.nextCursor, undefined);
  // what registering the server costs every context window — keep it small
  assert.ok(JSON.stringify(list.result.tools).length / 4 < 1200, 'tool schemas over ~1.2k tokens');
  const init = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2024-11-05' } }, { access });
  assert.equal(init.result.protocolVersion, '2024-11-05');
  assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, { access }), null);
  const bad = await handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'kb_feedback', arguments: { id: 'x', verdict: 'meh' } } }, { access });
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /^bad_input:/);
  const unknown = await handleMessage({ jsonrpc: '2.0', id: 4, method: 'resources/list' }, { access });
  assert.equal(unknown.error.code, -32601);
});

test('MCP: stdio round trip', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let buf = '';
  output.on('data', (d) => { buf += d; });
  const done = serve({ input, output, access: make() });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'kb_rca_lookup', arguments: { symptom: 'timeouts' } } })}\n`);
  input.write('not json\n');
  input.end();
  await done;
  const msgs = buf.trim().split('\n').map((l) => JSON.parse(l));
  const call = msgs.find((m) => m.id === 1);
  assert.match(call.result.content[0].text, /kb:\/\/okb\/Symptom\//);
  assert.ok(msgs.some((m) => m.error?.code === -32700));
});

test('inject: the host fixes cwd and scope; the caller picks query, budget, threshold, capture id', async () => {
  let sent = null;
  const fetchImpl = async (url, init) => {
    sent = { url, body: JSON.parse(init.body) };
    return new Response(JSON.stringify({ markdown: '## Insights', meta: { results_count: 1 } }), { status: 200 });
  };
  const a = createKbAccess({ env: { ...env, CODING_TEAMS: 'coding' }, cwd: '/repo', scope: scopeAll, fetchImpl, agent: 'claude' });
  const r = await a.inject({ query: 'q'.repeat(3000), budget: 99999, threshold: 0.1, task_id: 'sess-1', cwd: '/elsewhere', teams: 'other' });
  assert.equal(r.markdown, '## Insights');
  assert.equal(sent.url, `${CODING}/api/retrieve`);
  assert.equal(sent.body.query.length, 500);
  assert.equal(sent.body.budget, 5000);
  assert.equal(sent.body.threshold, 0.5);
  assert.equal(sent.body.task_id, 'sess-1');
  assert.deepEqual(sent.body.context, { cwd: '/repo', project: 'repo', agent: 'claude', teams: 'coding' });
  await assert.rejects(a.inject({ query: '  ' }), (e) => e.code === 'bad_input');
});

test('MCP: coding/inject is a method, not a listed tool', async () => {
  const access = { inject: async (p) => ({ markdown: `for ${p.query}` }) };
  const ok = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'coding/inject', params: { query: 'x' } }, { access });
  assert.equal(ok.result.markdown, 'for x');
  assert.ok(!TOOLS.some((t) => t.name.includes('inject')));
  const bad = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'coding/inject', params: {} }, { access: { inject: async () => { throw new KbError('inject needs a query', 'bad_input'); } } });
  assert.match(bad.error.message, /^bad_input:/);
});

test('retrieval client: KB_RELAY_PORT routes the hook through the knowledge relay', async () => {
  const net = await import('node:net');
  const { callRetrieval } = await import('../../src/hooks/retrieval-client.js');
  const seen = [];
  const server = net.createServer((sock) => {
    const access = { inject: async (p) => { seen.push(p); return { markdown: '## from relay', meta: { results_count: 1 } }; } };
    serve({ input: sock, output: sock, access });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const env = { KB_RELAY_PORT: String(server.address().port), KB_RELAY_HOST: '127.0.0.1' };
    const r = await callRetrieval({ query: 'how', budget: 3000, threshold: 0.7, context: { agent: 'claude', cwd: '/x' }, task_id: 't1', env });
    assert.equal(r.markdown, '## from relay');
    assert.deepEqual(seen[0], { query: 'how', budget: 3000, threshold: 0.7, agent: 'claude', task_id: 't1' });
    // relay gone → null, never a throw
    const none = await callRetrieval({ query: 'how', timeout: 2000, env: { KB_RELAY_PORT: '1', KB_RELAY_HOST: '127.0.0.1' } });
    assert.equal(none, null);
  } finally {
    server.close();
  }
});
