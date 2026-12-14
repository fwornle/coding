import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { alignmentStats, describeAlignmentChip, describeAlignmentOverview, renderStats } from '../../lib/align/precision.mjs';

const cs = (status, finding, extra = {}) => ({
  status, createdAt: extra.createdAt ?? '2026-12-10T00:00:00Z', kind: 'source-edit',
  finding: { kind: 'contradiction', readings: { agree: true }, supports: { by: 'judge' }, sides: [{ quoteVerified: true }], ...finding },
  sourceEdits: extra.edits ?? [{}], outcomes: extra.outcomes ?? [], review: extra.review,
});

describe('alignmentStats', () => {
  test('precision overall and per group; held and discarded are not decisions', () => {
    const s = alignmentStats([
      cs('accepted', {}, { review: { by: 'a', at: '2026-12-12T00:00:00Z' } }),
      cs('accepted', { kind: 'outdated' }),
      cs('rejected', { readings: { agree: false } }, { review: { by: 'a', at: '2026-12-13T00:00:00Z' } }),
      cs('rejected', { supports: { by: 'precedence' }, readings: { agree: null }, sides: [{ quoteVerified: false }] }),
      cs('held', {}, { createdAt: '2026-12-01T00:00:00Z' }),
      cs('discarded', {}),
    ]);
    assert.deepEqual([s.total, s.accepted, s.rejected, s.held, s.discarded, s.precision], [5, 2, 2, 1, 1, 0.5]);
    assert.deepEqual(s.byAgreement['readings agree'], { held: 1, accepted: 2, rejected: 0, precision: 1 });
    assert.equal(s.byAgreement['readings differ'].precision, 0);
    assert.equal(s.byAgreement['one reading'].precision, 0);
    assert.equal(s.byBasis.precedence.rejected, 1);
    assert.equal(s.byQuotes['a quote not found'].precision, 0);
    assert.equal(s.byKind.outdated.precision, 1);
    assert.equal(s.heldOldestAt, '2026-12-01T00:00:00Z');
    assert.equal(s.lastDecidedAt, '2026-12-13T00:00:00Z');
  });

  test('nothing decided: precision is null, not 0', () => {
    const s = alignmentStats([cs('held', {})]);
    assert.equal(s.precision, null);
    assert.match(renderStats(s), /nothing decided yet/);
    assert.equal(alignmentStats([]).total, 0);
  });

  test('accepted edits by outcome: per edit, the latest wins, -1 covers the whole changeset', () => {
    const s = alignmentStats([
      cs('accepted', {}, { edits: [{}, {}], outcomes: [{ edit: 0, status: 'failed' }, { edit: 0, status: 'done' }] }),
      cs('accepted', {}, { edits: [{}], outcomes: [{ edit: -1, status: 'skipped' }] }),
      cs('accepted', {}, { edits: [{}] }),
    ]);
    assert.deepEqual(s.outcomes, { done: 1, failed: 0, skipped: 1, waiting: 2 });
    assert.match(renderStats(s), /1 done, 0 failed, 1 skipped, 2 waiting/);
  });
});

describe('describeAlignmentChip', () => {
  const now = Date.parse('2026-12-14T00:00:00Z');
  test('hidden with no alignment findings', () => {
    assert.equal(describeAlignmentChip(alignmentStats([]), now).show, false);
  });
  test('held count, age, precision by agreement, failed edits as attention', () => {
    const s = alignmentStats([
      cs('held', {}, { createdAt: '2026-12-11T00:00:00Z' }),
      cs('accepted', {}, { outcomes: [{ edit: 0, status: 'failed' }] }),
      cs('rejected', { readings: { agree: false } }),
    ]);
    const chip = describeAlignmentChip(s, now);
    assert.deepEqual([chip.show, chip.text, chip.tone], [true, '1', 'attention']);
    assert.match(chip.title, /1 finding held for review, oldest 3 days old/);
    assert.match(chip.title, /Precision 50 %: 1 of 2 decided/);
    assert.match(chip.title, /readings agree 100 %, readings differ 0 %/);
    assert.match(chip.title, /0 done, 1 failed/);
  });
  test('nothing held, nothing failed: idle', () => {
    const chip = describeAlignmentChip(alignmentStats([cs('accepted', {}, { outcomes: [{ edit: 0, status: 'done' }] })]), now);
    assert.deepEqual([chip.text, chip.tone], ['0', 'idle']);
  });
});

describe('describeAlignmentOverview (coding KB + OKB)', () => {
  const now = Date.parse('2026-12-14T00:00:00Z');
  test('held summed over KBs, a section per KB, the link to the KB with the most held, an unreachable KB named', () => {
    const coding = alignmentStats([cs('held', {}, { createdAt: '2026-12-13T00:00:00Z' })]);
    const okb = alignmentStats([cs('held', {}), cs('held', {}), cs('accepted', {}, { outcomes: [{ edit: 0, status: 'done' }] })]);
    const o = describeAlignmentOverview([
      { name: 'coding', label: 'coding KB', href: '/c', stats: coding },
      { name: 'okb', label: 'OKB', href: '/o', stats: okb },
      { name: 'x', label: 'other', href: '/x', error: 'ECONNREFUSED' },
    ], now);
    assert.deepEqual([o.show, o.text, o.tone, o.href], [true, '3', 'waiting', '/o']);
    assert.match(o.title, /^coding KB:\n {2}1 finding held/);
    assert.match(o.title, /OKB:\n {2}2 findings held/);
    assert.match(o.title, /other: not reachable \(ECONNREFUSED\)/);
    assert.match(o.title, /of OKB \(new tab\)\.$/);
  });
  test('no findings anywhere: hidden', () => {
    assert.equal(describeAlignmentOverview([{ name: 'c', label: 'c', href: '/c', stats: alignmentStats([]) }]).show, false);
  });
});
