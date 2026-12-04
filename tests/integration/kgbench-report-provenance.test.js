/**
 * Provenance markers in the report.
 *
 * The agent axis makes cells that look alike mean different things. A `grep` cell on claude
 * was CONFINED to Glob/Grep/Read by `--disallowedTools`; the same cell on opencode was merely
 * CONFIGURED with no MCP servers and kept every built-in it ships with. Both land in the
 * results file as `arm: "grep"`, and pooling them produces a median of two different
 * experiments — 96k tokens on copilot and 1k on claude have no meaningful midpoint.
 *
 * These tests pin that the report never presents such a number as though it were one
 * measurement, and that a single-agent claude run is completely unaffected.
 */

import { aggregate, renderMarkdown, provenanceOf, runArmIds } from '../../lib/kgbench/report.mjs';

const QUESTIONS = [{ id: 'L1', cls: 'lookup' }];
const META = { set: 'coding-v1', questionCount: 1, reps: 1, model: 'claude-sonnet-4.6', generatedAt: 'now' };

const claudeRow = (o = {}) => ({
  arm: 'grep', agent: 'claude', id: 'L1', cls: 'lookup', rep: 1, outcome: 'ok', score: 1,
  total_tokens: 1000, content_tokens: 200, tool_calls: 3, wall_s: 20,
  elicitation: 'stream-json', enforcement: { builtins: 'enforced' }, token_source: 'stream-json', ...o,
});
const opencodeRow = (o = {}) => ({
  arm: 'grep', agent: 'opencode', id: 'L1', cls: 'lookup', rep: 1, outcome: 'ok', score: 1,
  total_tokens: 118341, content_tokens: 9000, tool_calls: null, wall_s: 24,
  elicitation: 'answer-file', enforcement: { builtins: 'ungated' }, token_source: 'proxy-db-window', ...o,
});

const render = (rows) => renderMarkdown({ ...META, meta: META, ...aggregate(rows, { arms: ['grep'], questions: QUESTIONS }) });

const renderMeta = (rows, extra) => {
  const meta = { ...META, ...extra };
  return renderMarkdown({ ...meta, meta, ...aggregate(rows, { arms: ['grep'], questions: QUESTIONS }) });
};

describe('a partially void run says so before it shows a number', () => {
  // The incident that motivated this (coding-v1-x2: 192 claude cells valid, 192
  // copilot/opencode cells reading a previous cell's stale answer file) has since been
  // REPAIRED — those cells were re-run under the fix and x2 is whole again. The mechanism
  // stays tested because the next partial run will need it: a publishable subset is only
  // safe to publish if the header says which axis was dropped, and without it every count
  // below reads as a count over the full run.
  const md = renderMeta([claudeRow()], {
    agentFilter: {
      kept: ['claude'],
      excluded: ['copilot', 'opencode'],
      rowsExcluded: 192,
      reason: 'stale answer files — see PARTIAL-VOID.md',
    },
  });

  it('names the kept agent, the excluded agents, and the count', () => {
    expect(md).toContain('only `claude` cells are reported here');
    expect(md).toContain('192 cell(s) from `copilot`, `opencode` are excluded');
  });

  it('gives the reason rather than just asserting an exclusion', () => {
    expect(md).toContain('stale answer files — see PARTIAL-VOID.md');
  });

  it('warns ABOVE the first table, so no number is read as a full-run number', () => {
    const warnIdx = md.indexOf('Partial run:');
    const tableIdx = md.indexOf('| Arm | ranked |');
    expect(warnIdx).toBeGreaterThan(-1);
    expect(warnIdx).toBeLessThan(tableIdx);
  });

  it('stays silent for an ordinary whole run — the warning is not boilerplate', () => {
    expect(render([claudeRow()])).not.toContain('Partial run:');
  });
});

describe('a multi-pass run states what the passes did, and never guesses why', () => {
  // THE DEFECT THIS PINS. The note read "later passes added reps to a subset of questions"
  // for ANY run spanning more than one commit. That is one reason a run spans commits, and
  // it was the wrong one for coding-v1-x2, whose last pass REPLACED every copilot and
  // opencode cell after they were voided for reading stale answer files. Provenance is the
  // section nobody re-reads, so a fabricated explanation survives republication unchallenged.
  const multiPass = {
    commit: 'ccc333', agents: ['copilot', 'opencode'],
    history: [
      { commit: 'aaa111', agents: ['claude', 'copilot', 'opencode'] },
      { commit: 'bbb222', agents: ['claude', 'copilot', 'opencode'] },
    ],
  };

  it('names each pass with the agents it covered', () => {
    const md = renderMeta([claudeRow()], multiPass);
    expect(md).toContain('in 3 pass(es)');
    expect(md).toContain('`ccc333` (copilot, opencode)');
    expect(md).toContain('`aaa111` (claude, copilot, opencode)');
  });

  it('no longer claims later passes added reps', () => {
    const md = renderMeta([claudeRow()], multiPass);
    expect(md).not.toContain('added reps to a subset of questions');
  });

  it('keeps the warning that cells span tree states', () => {
    expect(renderMeta([claudeRow()], multiPass)).toContain('Cells are not all from one tree state');
  });

  it('prints the commit alone for passes recorded before the agents field existed', () => {
    // Backfilling a reason onto an old pass would be inventing provenance, not recovering it.
    const md = renderMeta([claudeRow()], { commit: 'ccc333', history: [{ commit: 'aaa111' }] });
    expect(md).toContain('`aaa111`');
    expect(md).not.toMatch(/`aaa111` \(/);
  });

  it('stays silent for a single-commit run — the note is not boilerplate', () => {
    const md = renderMeta([claudeRow()], { commit: 'aaa111', history: [{ commit: 'aaa111' }] });
    expect(md).not.toContain('Assembled across');
  });
});

describe('a single-agent claude run is untouched by the agent axis', () => {
  const md = render([claudeRow(), claudeRow({ id: 'L1', rep: 2 })]);

  it('prints no dagger, no per-agent table and no provenance section', () => {
    expect(md).not.toContain('†');
    expect(md).not.toContain('## Per agent');
    expect(md).not.toContain('## Measurement provenance');
  });

  it('leaves byArmAgent null so nothing downstream has to special-case it', () => {
    const rep = aggregate([claudeRow()], { arms: ['grep'], questions: QUESTIONS });
    expect(rep.byArmAgent).toBeNull();
    expect(rep.agents).toEqual(['claude']);
  });
});

describe('an unenforced arm is marked where its numbers appear, not only at the bottom', () => {
  const md = render([claudeRow(), opencodeRow()]);

  it('daggers the arm in both the Overall and Reliability tables', () => {
    const overall = md.slice(md.indexOf('## Overall'), md.indexOf('## Per agent'));
    const reliability = md.slice(md.indexOf('## Reliability'), md.indexOf('## Measurement provenance'));
    expect(overall).toContain('| grep † |');
    expect(reliability).toContain('| grep † |');
  });

  it('warns ABOVE the pooled table, before the reader meets the number', () => {
    const overallIdx = md.indexOf('## Overall');
    const warnIdx = md.indexOf('Pooled across 2 agents');
    const tableIdx = md.indexOf('| Arm | ranked |');
    expect(warnIdx).toBeGreaterThan(overallIdx);
    expect(warnIdx).toBeLessThan(tableIdx);
  });

  it('splits the real numbers out per agent', () => {
    expect(md).toContain('## Per agent');
    expect(md).toMatch(/\| grep \| claude \|.*enforced \| stream-json \|/);
    expect(md).toMatch(/\| grep \| opencode \|.*ungated \| answer-file \|/);
  });

  it('renders a missing tool trace as a dash and says a dash is not a zero', () => {
    expect(md).toMatch(/\| grep \| opencode \|[^\n]*\| — \|/);
    // Asserts the INVARIANT, not one phrasing of it. The wording changed when copilot and
    // opencode gained tool-trace parsers — the old sentence claimed only claude reports a
    // trace, which then contradicted the very column it explained. What must never change
    // is that a dash is stated to be unmeasured rather than zero.
    expect(md).toMatch(/dash[^.]*\*\*not measured\*\*, (?:not|never) zero/);
  });
});

describe('token provenance is stated per source', () => {
  it('tabulates which cells came from where', () => {
    const md = render([claudeRow(), opencodeRow()]);
    expect(md).toContain('| `stream-json` | 1 |');
    expect(md).toContain('| `proxy-db-window` | 1 |');
    expect(md).toContain('a time join');
  });

  it('distinguishes session attribution from a time join, because they differ in kind', () => {
    // A window sums rows by TIMESTAMP and cannot tell a neighbouring cell's trailing calls
    // from this cell's; session attribution charges whole sessions that BEGAN here. Both are
    // inferred rather than tagged, so the table has to say which one produced a number.
    const md = render([claudeRow(), opencodeRow({ token_source: 'proxy-db-session' })]);
    expect(md).toContain('| `proxy-db-session` | 1 |');
    expect(md).toMatch(/BEGAN while the cell ran/);
  });

  it('surfaces an ambiguous window as a blockquote warning, without naming a cause', () => {
    // The warning has named the wrong cause twice — first concurrent work on the machine, then a
    // neighbouring cell bleeding across the boundary. Both were wrong for the same 21 rows, which
    // were simply RETRIED cells owning one session per attempt. Retries no longer flag at all, so
    // whatever reaches this warning now is genuinely unexplained; asserting the absence of a
    // confident cause is the point of the test, not incidental to it.
    const md = render([claudeRow(), opencodeRow({ token_ambiguous: true })]);
    expect(md).toContain('start inside a SINGLE attempt');
    expect(md).toContain('is priced correctly without appearing');
    expect(md).not.toMatch(/re-run those cells on an otherwise idle machine/);
    expect(md).not.toMatch(/bleeding across the window boundary/);
  });

  it('says unmeasured cells still rank on correctness', () => {
    const md = render([claudeRow(), opencodeRow({ token_source: 'unmeasured', total_tokens: null, content_tokens: null })]);
    expect(md).toContain('| `unmeasured` | 1 |');
    expect(md).toContain('still ranks on correctness');
  });
});

describe('provenanceOf', () => {
  it('reports enforced only when EVERY row was — one ungated cell makes the label over-claim', () => {
    expect(provenanceOf([claudeRow()]).builtins_enforced).toBe(true);
    expect(provenanceOf([claudeRow(), opencodeRow()]).builtins_enforced).toBe(false);
  });

  it('infers the pre-axis default for rows written before agents existed', () => {
    // r6/r7 rows carry no `agent`, `elicitation` or `enforcement` — they were all claude.
    const legacy = { arm: 'grep', id: 'L1', cls: 'lookup', rep: 1, outcome: 'ok', score: 1, total_tokens: 900 };
    const p = provenanceOf([legacy]);
    expect(p.agents).toEqual(['claude']);
    expect(p.builtins_enforced).toBe(true);
    expect(p.token_sources).toEqual({ 'stream-json': 1 });
  });

  it('counts a row with no tokens at all as unmeasured, not as a zero-token cell', () => {
    const p = provenanceOf([{ arm: 'grep', agent: 'copilot', outcome: 'ok', total_tokens: null }]);
    expect(p.token_sources).toEqual({ unmeasured: 1 });
  });
});

describe('runArmIds — the arms of every pass, not only the last', () => {
  const arm = (id) => ({ id });

  it('keeps grep when a later pass re-ran only the graph arms (coding-v1-box2)', () => {
    const meta = { arms: [arm('graphify'), arm('codegraph'), arm('hybrid')], history: [{ commit: '7d009c68' }] };
    const rows = ['grep', 'graphify', 'codegraph', 'hybrid'].map((a) => ({ arm: a }));
    expect(runArmIds(meta, rows)).toEqual(['grep', 'graphify', 'codegraph', 'hybrid']);
  });

  it('takes earlier passes from history first', () => {
    const meta = { arms: [arm('hybrid')], history: [{ arms: ['grep', 'hybrid'] }] };
    expect(runArmIds(meta, [])).toEqual(['grep', 'hybrid']);
  });

  it('is the manifest list for a single-pass run', () => {
    expect(runArmIds({ arms: [arm('grep'), arm('graphify')] }, [{ arm: 'grep' }])).toEqual(['grep', 'graphify']);
  });
});
