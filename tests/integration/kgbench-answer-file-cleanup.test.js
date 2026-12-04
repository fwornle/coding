/**
 * Every cell starts without an answer file, whatever its agent.
 *
 * Cells of all agents share one tree. The runner used to remove `.kgbench-answer.md` only
 * before a cell whose agent answers through it, so in coding-v1-box2 the last opencode
 * answer (T4's) stayed at the tree root through every later claude pass, and hybrid/claude
 * cells found it with Grep.
 */
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAgent } from '../../lib/kgbench/runner.mjs';
import { ANSWER_FILE } from '../../lib/kgbench/agents.mjs';

const arm = { id: 'grep', model: 'm', allowedTools: ['Read'], mcpConfig: { mcpServers: {} } };

// A claude-shaped adapter (stream-json, no answer file) whose binary does not exist, so the
// cell ends on the spawn-error path without running anything.
const streamJsonAgent = {
  id: 'claude', binary: 'kgbench-test-no-such-binary', model: 'm',
  elicitation: 'stream-json', answerFile: null, argv: () => [],
};

describe('runAgent removes a leftover answer file before every cell', () => {
  let dir;
  beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), 'kgbench-ansfile-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('for an agent that does not answer through the file', async () => {
    writeFileSync(path.join(dir, ANSWER_FILE), 'CODEGRAPH_MAX_DEPTH does not exist.\n');
    await runAgent({ prompt: 'Q', arm, cwd: dir, agent: streamJsonAgent, noDeny: true });
    expect(existsSync(path.join(dir, ANSWER_FILE))).toBe(false);
  });

  it('for an agent that does', async () => {
    writeFileSync(path.join(dir, ANSWER_FILE), 'an earlier cell\'s answer\n');
    await runAgent({
      prompt: 'Q', arm, cwd: dir, noDeny: true,
      agent: { ...streamJsonAgent, id: 'opencode', elicitation: 'answer-file', answerFile: ANSWER_FILE },
    });
    expect(existsSync(path.join(dir, ANSWER_FILE))).toBe(false);
  });
});
