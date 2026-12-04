/**
 * A question's evidence pointer must still point at the evidence.
 *
 * The verifier used to accept any `path:line` whose line existed. Line numbers drift
 * with every edit above them, so a drifted pointer kept passing while it named an
 * unrelated line — 13 of 30 had, including B2's, whose fail-closed abort had moved to
 * another file entirely. These tests pin the contract of lib/kgbench/evidence.mjs.
 */

import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkEvidence, evidencePath } from '../../lib/kgbench/evidence.mjs';

let repo;
beforeAll(() => {
  repo = mkdtempSync(path.join(tmpdir(), 'kgbench-evidence-'));
  writeFileSync(path.join(repo, 'a.sh'), ['#!/bin/sh', 'echo setup', 'abort_launch "fail-closed"', 'echo done'].join('\n'));
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe('checkEvidence', () => {
  test('a bare path cites the whole file and only has to exist', () => {
    expect(checkEvidence('a.sh', repo).ok).toBe(true);
    expect(checkEvidence('missing.sh', repo)).toMatchObject({ ok: false, problem: expect.stringContaining('missing') });
  });

  test('a bare path:line is refused — nothing would catch it drifting', () => {
    const r = checkEvidence('a.sh:3', repo);
    expect(r.ok).toBe(false);
    expect(r.problem).toMatch(/bare line reference/);
  });

  test('passes when the cited line carries the expected text', () => {
    expect(checkEvidence({ at: 'a.sh:3', expect: 'fail-closed' }, repo).ok).toBe(true);
  });

  test('a drifted pointer fails and names where the text moved to', () => {
    // The old verifier passed this: line 2 exists.
    const r = checkEvidence({ at: 'a.sh:2', expect: 'fail-closed' }, repo);
    expect(r.ok).toBe(false);
    expect(r.problem).toMatch(/now at line 3/);
  });

  test('text gone from the file says so — a premise check, not a renumbering', () => {
    const r = checkEvidence({ at: 'a.sh:3', expect: 'no such text' }, repo);
    expect(r.ok).toBe(false);
    expect(r.problem).toMatch(/no longer anywhere in the file/);
  });

  test('matches the cited line only, not a neighbour', () => {
    expect(checkEvidence({ at: 'a.sh:4', expect: 'fail-closed' }, repo).ok).toBe(false);
  });

  test('refuses an entry with no expect text, and an out-of-range line', () => {
    expect(checkEvidence({ at: 'a.sh:3' }, repo).problem).toMatch(/no "expect"/);
    expect(checkEvidence({ at: 'a.sh:3', expect: '  ' }, repo).problem).toMatch(/no "expect"/);
    expect(checkEvidence({ at: 'a.sh:99', expect: 'x' }, repo).problem).toMatch(/out of range/);
  });
});

test('evidencePath strips the line number from either shape', () => {
  expect(evidencePath('dir/a.sh')).toBe('dir/a.sh');
  expect(evidencePath({ at: 'dir/a.sh:12', expect: 'x' })).toBe('dir/a.sh');
});
