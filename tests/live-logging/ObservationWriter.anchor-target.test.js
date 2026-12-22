/**
 * ObservationWriter — where a written row is homed in the graph.
 *
 * Every Observation/Digest/Insight gets ONE `about` edge to the Project its
 * metadata names (lib/kb/graph-anchors.mjs). That edge is what keeps a new row
 * from landing as an orphan. Who wrote the row is provenance
 * (metadata.provenance), not an edge: the `capturedBy` edge this replaced
 * pointed every observation at the writer and every insight at the
 * consolidator.
 *
 * The negative cases matter as much: a failure to home must never fail the
 * write, and a row that already has a home (the key-insight build homes some
 * insights in a subsystem area) keeps it.
 */

import { jest } from '@jest/globals';

let ObservationWriter;

beforeAll(async () => {
  ({ ObservationWriter } = await import('../../src/live-logging/ObservationWriter.js'));
});

const CODING = { id: 'id-coding', name: 'Coding' };

/** Minimal store: Projects by ontology class, the row itself, its edges. */
function storeWith({ projects = [CODING], row = { metadata: { project: 'coding' } }, homes = [] } = {}) {
  return {
    getEntity: jest.fn(async () => row),
    findByOntologyClass: jest.fn(async (cls) => (cls === 'Project' ? projects : [])),
    findRelations: jest.fn(async ({ type }) => (type === 'about' ? homes : [])),
    addRelation: jest.fn(async () => {}),
    putEntity: jest.fn(async () => 'id-new-project'),
  };
}

const writer = () => new ObservationWriter({});

describe('home edge', () => {
  test('a row is homed by one `about` edge in the Project its metadata names', async () => {
    const store = storeWith();
    await writer()._anchorEntity(store, 'row-1');
    expect(store.addRelation).toHaveBeenCalledTimes(1);
    expect(store.addRelation.mock.calls[0][0]).toMatchObject({ from: 'row-1', to: CODING.id, type: 'about' });
  });

  test('no `capturedBy` edge is written', async () => {
    const store = storeWith();
    await writer()._anchorEntity(store, 'row-1');
    expect(store.addRelation.mock.calls.map(([r]) => r.type)).not.toContain('capturedBy');
  });

  test('the stored row\'s project wins; the caller\'s is the fallback', async () => {
    const store = storeWith({ projects: [CODING, { id: 'id-glass', name: 'Glass' }], row: { metadata: { project: 'glass' } } });
    await writer()._anchorEntity(store, 'row-1', 'coding');
    expect(store.addRelation.mock.calls[0][0]).toMatchObject({ to: 'id-glass' });

    const held = storeWith({ row: null });
    await writer()._anchorEntity(held, 'row-2', 'coding');
    expect(held.addRelation.mock.calls[0][0]).toMatchObject({ from: 'row-2', to: CODING.id, type: 'about' });
  });

  test('a missing Project is created, then homes the row', async () => {
    const store = storeWith({ projects: [] });
    await writer()._anchorEntity(store, 'row-1');
    expect(store.putEntity).toHaveBeenCalledTimes(1);
    expect(store.putEntity.mock.calls[0][0]).toMatchObject({ name: 'Coding', ontologyClass: 'Project' });
    expect(store.addRelation.mock.calls[0][0]).toMatchObject({ from: 'row-1', to: 'id-new-project', type: 'about' });
  });

  test('a row that already has a home keeps it', async () => {
    const store = storeWith({ homes: [{ from: 'row-1', to: 'id-area', type: 'about' }] });
    await writer()._anchorEntity(store, 'row-1');
    expect(store.addRelation).not.toHaveBeenCalled();
  });

  test('a row with no project stays unhomed', async () => {
    const store = storeWith({ row: { metadata: {} } });
    await writer()._anchorEntity(store, 'row-1');
    expect(store.addRelation).not.toHaveBeenCalled();
  });

  test('a store failure never fails the write', async () => {
    const store = storeWith();
    store.findRelations.mockRejectedValue(new Error('obs-api down'));
    const err = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await expect(writer()._anchorEntity(store, 'row-1')).resolves.toBeUndefined();
    err.mockRestore();
  });
});
