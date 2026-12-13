/**
 * generate-agent-instructions.sh rewrites a CLAUDE.md's skill catalog. It used
 * to do that through temp files in /tmp: on another filesystem (tmpfs, WSL) mv
 * is unlink + exclusive create, so a second sync writing the same file made it
 * fail with "File exists" (which aborted `coding update`), and mktemp's 0600
 * mode replaced the file's own. Now: one temp next to the file, one rename.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(REPO, 'scripts', 'generate-agent-instructions.sh');
const MARKER = '## Available Skills (Auto-Generated)';

let tmp;
let project;
let env;

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-instr-')));
  project = path.join(tmp, 'project');
  fs.mkdirSync(project);
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  env = { ...process.env, HOME: home, CODING_AGENT_SCOPE: 'wrapper' };
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const run = () => spawnSync('bash', [SCRIPT, project, REPO], { env, encoding: 'utf8' });
const runAsync = () => new Promise((resolve) => {
  const p = spawn('bash', [SCRIPT, project, REPO], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  p.on('close', (code) => resolve({ code, err }));
});

describe('CLAUDE.md skill catalog rewrite', () => {
  test('keeps the file mode, leaves no temp files, replaces the catalog once', () => {
    const md = path.join(project, 'CLAUDE.md');
    fs.writeFileSync(md, `# Project\n\nOwn text.\n\n${MARKER}\n\n- stale entry\n\n## Kept\n\nafter\n`);
    fs.chmodSync(md, 0o644);
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    const body = fs.readFileSync(md, 'utf8');
    assert.equal((fs.statSync(md).mode & 0o777).toString(8), '644');
    assert.equal(body.split(MARKER).length - 1, 1, 'exactly one catalog');
    assert.ok(!body.includes('stale entry'));
    assert.ok(body.includes('Own text.') && body.includes('## Kept'));
    assert.deepEqual(fs.readdirSync(project).filter((f) => f.startsWith('CLAUDE.md.')), []);
    assert.equal(run().status, 0);
    assert.equal(fs.readFileSync(md, 'utf8'), body, 'idempotent');
  });

  test('concurrent syncs all succeed and leave one catalog', async () => {
    const md = path.join(project, 'CLAUDE.md');
    const results = await Promise.all(Array.from({ length: 8 }, runAsync));
    for (const r of results) assert.equal(r.code, 0, r.err);
    const body = fs.readFileSync(md, 'utf8');
    assert.equal(body.split(MARKER).length - 1, 1);
    assert.deepEqual(fs.readdirSync(project).filter((f) => f.startsWith('CLAUDE.md.')), []);
  });

  test('an opted-out CLAUDE.md loses its catalog and gets none', () => {
    const md = path.join(project, 'CLAUDE.md');
    fs.writeFileSync(md, `# P\n<!-- coding:no-skill-catalog -->\n\n${MARKER}\n\n- old\n`);
    assert.equal(run().status, 0);
    assert.ok(!fs.readFileSync(md, 'utf8').includes(MARKER));
  });
});
