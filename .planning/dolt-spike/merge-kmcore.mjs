// Step 4b: the same concurrent edits, merged by today's km-core mergeGraphs().
import fs from 'node:fs';
import { KMCORE, SPIKE, log } from './common.mjs';
const { mergeGraphs } = await import(`${KMCORE}/store/merge.js`);

const E1 = '019eb544-0ee7-7283-b559-e614ac9f180c', E2 = '019eb544-0eea-702a-8a52-7d34c67b3f4e',
  E3 = '019eb544-0eee-757a-92ab-31d77b52811f', E4 = '019eb544-0ef3-7961-a9d1-77058aa2994d',
  E5 = '019eb544-0efa-7be8-9960-aa15ec3a1ae3', E6 = '019eb544-0f05-75ba-a64b-7ae8e00dd0fd';
const base = fs.readFileSync(`${SPIKE}/data/merged.json`, 'utf8');
const T1 = '2026-12-14T10:00:00.000Z', T2 = '2026-12-14T10:05:00.000Z';   // m2 edits 5 min after m1

function machine(at, edits) {
  const g = JSON.parse(base);
  g.attributes.kmTombstones ??= { entities: {}, relations: {} };
  const node = id => g.nodes.find(n => n.key === id).attributes;
  const api = {
    set(id, patch) { Object.assign(node(id), patch, { updatedAt: at }); },
    setMeta(id, patch) { const a = node(id); a.metadata = { ...a.metadata, ...patch }; a.updatedAt = at; },
    del(id) {
      g.nodes = g.nodes.filter(n => n.key !== id);
      g.edges = g.edges.filter(e => e.source !== id && e.target !== id);
      g.attributes.kmTombstones.entities[id] = { at };
    },
    rel(from, type, to) { g.edges.push({ key: `${type}-${at}`, source: from, target: to, attributes: { from, type, to, createdAt: at } }); },
  };
  edits(api); return g;
}
const m1 = machine(T1, m => {
  m.set(E1, { description: 'm1 rewrote the description' });
  m.set(E2, { description: 'm1 says A' });
  m.del(E3);
  m.setMeta(E4, { confidence: 0.91 });
  m.rel(E6, 'spike_m1', E1);
  m.del(E5);
});
const m2 = machine(T2, m => {
  m.set(E1, { role: 'm2 set the role' });
  m.set(E2, { description: 'm2 says B' });
  m.set(E3, { description: 'm2 edited after m1 deleted' });
  m.setMeta(E4, { topic: 'm2 topic' });
  m.rel(E6, 'spike_m2', E2);
  m.rel(E1, 'spike_m2_to_deleted', E5);
});

const { graph, dangling } = mergeGraphs([m2, m1]);     // m2 is "local" (LevelDB first), m1 arrived by git pull
const a = id => graph.nodes.find(n => n.key === id)?.attributes;
log('S1 different fields :', { description: a(E1).description.slice(0, 30), role: a(E1).role ?? null });
log('S2 same field       :', { description: a(E2).description, conflictReported: false });
log('S3 delete vs edit   :', { survives: !!a(E3), description: a(E3)?.description ?? null, conflictReported: false });
log('S4 JSON keys        :', { confidence: a(E4).metadata.confidence, topic: a(E4).metadata.topic.slice(0, 30) });
log('S5 new relations    :', graph.edges.filter(e => /^spike_m[12]$/.test(e.attributes.type)).map(e => e.attributes.type));
log('S6 rel to deleted   :', { entityPresent: !!a(E5), keptAsDangling: dangling.map(d => d.edge.attributes.type) });
const s6 = graph.edges.filter(e => e.attributes.type === 'spike_m2_to_deleted');
log('S6 detail           :', { edgeInMergedGraph: s6.length, endpointExists: s6.map(e => !!a(e.target)) });
