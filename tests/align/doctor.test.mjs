// lib/align A5: align doctor, the install check — every external call faked.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { doctor, renderDoctor } from '../../lib/align/doctor.mjs';
import { parseConfig } from '../../lib/align/config.mjs';

const CFG = `
sources:
  - { id: conf, kind: confluence, pages: ['1'] }
  - { id: pack, kind: pack, repo: /p, ref: main }
checks: [{ target: pack, against: [conf] }]
kb: { url: 'http://kb' }
`;

/** run(cmd, args) answers from a table keyed by "cmd arg0 arg1…"; unknown → not found. */
const fakeRun = (table) => (cmd, args) => {
  const key = [cmd, ...args].join(' ');
  for (const [k, v] of Object.entries(table)) if (key.startsWith(k)) return { status: 0, stdout: '', stderr: '', ...v };
  return { status: null, stdout: '', stderr: '', error: 'ENOENT' };
};
const ALL = {
  'git --version': {}, 'confcli --help': {}, 'confcli comment --help': {}, 'gh --version': {},
  'git -C /p remote get-url origin': { stdout: 'https://ghe.example/o/pack.git\n' },
  'gh auth status --hostname ghe.example': {},
  'git -C /p rev-parse --git-dir': {}, 'git -C /p rev-parse --verify': { stdout: 'abcdef1234\n' },
  'git -C /p rev-list --count': { stdout: '0\n' },
};
const up = async (url) => (url.includes('/changesets/settings/') ? { status: 200, body: { success: true, data: null } } : { status: 200 });
const env = { CONFLUENCE_URL: 'https://c' };
const by = (r) => Object.fromEntries(r.checks.map((c) => [c.name, c.status]));

describe('align doctor', () => {
  const cfg = parseConfig(CFG, { baseDir: '/' });

  test('everything there: ready', async () => {
    const r = await doctor(cfg, { run: fakeRun(ALL), get: up, env, nodeVersion: '22.1.0' });
    assert.deepEqual(by(r), { node: 'ok', git: 'ok', confcli: 'ok', 'gh ghe.example': 'ok', 'source pack': 'ok', 'LLM proxy': 'ok', KB: 'ok' });
    assert.equal(r.ok, true);
    assert.match(renderDoctor(r), /ready$/);
  });

  test('what the config uses must be there; what it does not is a warning at most', async () => {
    const noGh = { ...ALL }; delete noGh['gh --version'];
    const r = await doctor(cfg, { run: fakeRun(noGh), get: up, env, nodeVersion: '16.0.0' });
    assert.equal(by(r).node, 'fail');
    assert.equal(by(r).gh, 'fail'); // pack → pull-request by default
    assert.equal(r.ok, false);
    const noComment = { ...ALL }; delete noComment['confcli comment --help'];
    assert.match((await doctor(cfg, { run: fakeRun(noComment), get: up, env })).checks.find((c) => c.name === 'confcli').detail, /without `comment`/);
    const prOff = parseConfig(`${CFG}actions: { pack: { default: change-request } }\n`, { baseDir: '/' });
    assert.equal(by(await doctor(prOff, { run: fakeRun(noGh), get: up, env })).gh, undefined);
  });

  test('a source behind its origin, a missing proxy and an older KB are warnings', async () => {
    const behind = { ...ALL, 'git -C /p rev-list --count': { stdout: '2\n' } };
    const old = async (url) => (url.includes('/changesets/settings/') ? { status: 404, body: { success: false, error: 'changeset settings not found' } } : { status: 0, error: 'ECONNREFUSED' });
    const r = await doctor(cfg, { run: fakeRun(behind), get: old, env });
    assert.deepEqual([by(r)['source pack'], by(r)['LLM proxy'], by(r).KB], ['warn', 'warn', 'warn']);
    assert.match(r.checks.find((c) => c.name === 'source pack').detail, /2 commits behind origin\/main/);
    assert.equal(r.ok, true);
  });

  test('no config: the basics only', async () => {
    const r = await doctor(null, { run: fakeRun(ALL), get: up, env });
    assert.deepEqual(r.checks.map((c) => c.name), ['node', 'git', 'confcli', 'gh', 'LLM proxy']);
  });
});
