/**
 * lib/network/tick-gap.mjs — sleep vs. stalled event loop.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { classifyTickGap, SLEEP_MIN_UNACCOUNTED_MS } from '../../lib/network/tick-gap.mjs';

const tickMs = 5_000;

describe('classifyTickGap', () => {
  it('an on-time tick is normal', () => {
    assert.equal(classifyTickGap({ wallGapMs: 5_020, monoGapMs: 5_018, tickMs }).kind, 'normal');
  });

  it('a long gap the monotonic clock also saw is a stall, not a wake', () => {
    // 2026-12-19: 106s gap on battery, no sleep in pmset
    const r = classifyTickGap({ wallGapMs: 106_000, monoGapMs: 105_900, tickMs });
    assert.equal(r.kind, 'stall');
  });

  it('wall time the monotonic clock did not count is sleep', () => {
    const r = classifyTickGap({ wallGapMs: 600_000, monoGapMs: 5_000, tickMs });
    assert.equal(r.kind, 'sleep');
    assert.equal(r.sleptMs, 595_000);
  });

  it('a short sleep inside a normal-looking gap still counts as sleep', () => {
    const r = classifyTickGap({ wallGapMs: 12_000, monoGapMs: 12_000 - SLEEP_MIN_UNACCOUNTED_MS, tickMs });
    assert.equal(r.kind, 'sleep');
  });

  it('a wall clock stepped backwards (NTP) is not sleep', () => {
    assert.equal(classifyTickGap({ wallGapMs: 2_000, monoGapMs: 5_000, tickMs }).kind, 'normal');
  });
});
