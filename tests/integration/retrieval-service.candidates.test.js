/**
 * retrieve({candidates}): unsaved entities retrieved as if the KB held them —
 * the gap miner's "would this draft be found for its own question" replay
 * (KM roadmap, remaining gap G1).
 *
 * A candidate goes through the same steps as stored knowledge: scored against
 * the query vector (cosine, as its Qdrant point would be), keyword search,
 * fusion, trust (its own entity, not a stale index point), budget. One with a
 * stored entity's id replaces that entity. `meta.candidates` reports each.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Graph from 'graphology';

const origStderrWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = function quiet(chunk, ...rest) {
  if (typeof chunk === 'string' && /^\[(RetrievalService|WorkingMemory|working-memory)\]/.test(chunk)) return true;
  return origStderrWrite(chunk, ...rest);
};

describe('retrieve() with candidates', () => {
  let RetrievalService;
  let codingRoot;

  // Two-dimensional "embeddings" padded to 384: the query and the dolt text point
  // the same way, everything else is orthogonal.
  const vec = (x, y) => [x, y, ...new Array(382).fill(0)];
  const embedOne = async (text) => (/dolt|sql-server/i.test(text) ? vec(1, 0.05) : vec(0, 1));

  const stored = {
    id: 'i-stored', name: 'Statusline renderer', entityType: 'Insight', description: 'How the tmux statusline is drawn.',
    updatedAt: '2026-10-01T00:00:00Z',
    metadata: { topic: 'Statusline renderer', summary: 'How the tmux statusline is drawn.', project: 'coding', confidence: 0.9 },
  };
  const draft = {
    id: 'i-draft', name: 'Dolt sql-server port for the knowledge store', entityType: 'Insight',
    description: 'The knowledge store runs on a dolt sql-server on port 3850 inside coding-services.',
    metadata: {
      topic: 'Dolt sql-server port for the knowledge store',
      summary: 'The knowledge store runs on a dolt sql-server on port 3850 inside coding-services.',
      project: 'coding', confidence: 0.5, source: 'gap-miner',
    },
  };

  function makeService() {
    const graph = new Graph();
    graph.addNode(stored.id, stored);
    const store = { graph, getEntity: async (id) => (id === stored.id ? stored : null), findByOntologyClass: async () => [] };
    const svc = new RetrievalService({ codingRoot, judge: async (_q, c) => c, kmStoreGetter: () => store });
    svc._initialized = true;
    svc.embeddingService = { embedOne };
    svc.qdrantClient = {
      search: async (collection) => (collection === 'insights'
        ? [{ id: stored.id, score: 0.2, payload: { topic: stored.metadata.topic, summary_preview: stored.description, project: 'coding' } }]
        : []),
    };
    return svc;
  }

  beforeAll(async () => {
    ({ RetrievalService } = await import('../../src/retrieval/retrieval-service.js'));
    codingRoot = mkdtempSync(path.join(tmpdir(), 'candidates-'));
  });
  afterAll(() => rmSync(codingRoot, { recursive: true, force: true }));

  const question = 'which port does the dolt sql-server of the knowledge store listen on';

  test('without the draft nothing answers; with it, the draft is injected and reported', async () => {
    const svc = makeService();
    const before = await svc.retrieve(question, { budget: 1000, threshold: 0.75, judge: false });
    expect(before.items.map((i) => i.id)).not.toContain('i-draft');
    expect(before.meta.candidates).toBeUndefined();

    const after = await svc.retrieve(question, { budget: 1000, threshold: 0.75, judge: false, candidates: [draft] });
    expect(after.items.map((i) => String(i.id))).toContain('i-draft');
    const [c] = after.meta.candidates;
    expect(c).toMatchObject({ id: 'i-draft', injected: true, rank: 1, semantic: true, keyword: true, droppedAt: null });
    expect(c.similarity).toBeGreaterThan(0.75);
    // trust came from the draft itself, and it carries a cite like stored knowledge
    expect(after.items.find((i) => String(i.id) === 'i-draft').cite).toMatch(/i-draft/);
  });

  test('a draft about something else is not injected, and the report says where it fell out', async () => {
    const svc = makeService();
    const offTopic = { ...draft, id: 'i-off', name: 'Tmux colours', description: 'Colours of tmux panes.', metadata: { ...draft.metadata, topic: 'Tmux colours', summary: 'Colours of tmux panes.' } };
    const res = await svc.retrieve(question, { budget: 1000, threshold: 0.75, judge: false, candidates: [offTopic] });
    const [c] = res.meta.candidates;
    expect(c.injected).toBe(false);
    expect(c.rank).toBeNull();
    expect(c.droppedAt).toMatch(/search|idf-floor/);
  });

  test('a candidate with a stored id replaces the stored entity everywhere', async () => {
    const svc = makeService();
    const rewritten = { ...stored, description: 'The dolt sql-server statusline segment shows the knowledge store port.', metadata: { ...stored.metadata, summary: 'The dolt sql-server statusline segment shows the knowledge store port.' } };
    const res = await svc.retrieve(question, { budget: 1000, threshold: 0.75, judge: false, candidates: [rewritten] });
    const hits = res.items.filter((i) => String(i.id) === stored.id);
    expect(hits).toHaveLength(1);
    expect(res.meta.candidates[0]).toMatchObject({ id: stored.id, injected: true, semantic: true });
    expect(res.markdown).toMatch(/statusline segment shows/);
  });
});
