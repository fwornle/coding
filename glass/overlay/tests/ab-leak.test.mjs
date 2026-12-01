// tests/ab-leak.test.mjs — keeping the answer out of `glass ab` trials: the leak spec, the
// scan of what a model is sent, the trial's copy (excludes, no history, the containment
// scan), the agent's environment, the confinement plan per platform, and the report.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  buildLeakSpec, createLeakScanner, describeHits, globToRegExp, removeExcluded, scanTree, splitRequest, words,
} from '../lib/glass/ab-leak.mjs';
import { agentState, confineSupport, confinedCommand, runtimePaths } from '../lib/glass/ab-confine.mjs';
import { confinePlan, copyOptions, experimentFromArgs, prepareWorkspace, trialEnv } from '../lib/glass/ab-cli.mjs';
import { experimentReport, formatReport, keptOut, reportCsv } from '../lib/glass/ab.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-ab-leak-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const ANSWER = 'BasePolylinesDomainComparer::Compare builds an EgoLinesComparer and projects each reference point onto the nearest segment; an unmatched point counts as incorrect.';
const PROMPT = 'In the RDiff tool, how does polylines comparison work? Write ANSWER.md.';
const keyFile = path.join(tmp, 'answer-key.yaml');
fs.writeFileSync(keyFile, `questions:\n  - question: ${PROMPT}\n    golden_answer: ${ANSWER}\n`);
const spec = buildLeakSpec({ terms: ['EgoLinesComparer'], files: [keyFile], prompt: PROMPT });

test('leak spec: hashes only, the prompt\'s own passages dropped, a term in the prompt refused', () => {
  const json = JSON.stringify(spec);
  for (const w of ['egolinescomparer', 'EgoLinesComparer', 'projects each reference', 'polylines']) assert.ok(!json.toLowerCase().includes(w.toLowerCase()), `no plain ${w}`);
  assert.equal(spec.terms.length, 1);
  assert.equal(spec.files[0].label, 'answer-key.yaml');
  const all = buildLeakSpec({ files: [keyFile] });
  assert.ok(spec.files[0].hashes.length < all.files[0].hashes.length, 'windows of the prompt are not leaks');
  assert.throws(() => buildLeakSpec({ terms: ['polylines comparison'], prompt: PROMPT }), /is in the prompt/);
  assert.throws(() => buildLeakSpec({ terms: ['  ::  '] }), /no letters or digits/);
  assert.throws(() => buildLeakSpec({}), /needs a --leak-term or a --leak-file/);
  assert.throws(() => buildLeakSpec({ files: [path.join(tmp, 'missing')] }), /--leak-file/);
  assert.deepEqual(words('Ego-Lines_Comparer::Compare(x)'), ['ego', 'lines', 'comparer', 'compare', 'x']);
});

test('requests: what the model received and what it produced, on the three wires', () => {
  const anthropic = splitRequest({ system: 'sys', messages: [
    { role: 'user', content: 'q' }, { role: 'assistant', content: [{ type: 'tool_use', input: { cmd: 'mine' } }] },
    { role: 'user', content: [{ type: 'tool_result', content: 'from disk' }] },
  ] });
  assert.match(anthropic.received, /sys[\s\S]*from disk/);
  assert.match(anthropic.produced, /mine/);
  assert.doesNotMatch(anthropic.received, /mine/);
  const chat = splitRequest({ messages: [{ role: 'system', content: 's' }, { role: 'assistant', content: 'said', tool_calls: [{ function: { arguments: 'args' } }] }, { role: 'tool', content: 'out' }] });
  assert.match(chat.produced, /said[\s\S]*args/);
  assert.match(chat.received, /out/);
  const responses = splitRequest({ instructions: 'i', input: [{ type: 'function_call', arguments: 'call' }, { type: 'function_call_output', output: 'res' }, { type: 'reasoning', summary: [{ text: 'thought' }] }] });
  assert.match(responses.received, /i[\s\S]*res/);
  assert.match(responses.produced, /call[\s\S]*thought/);
  assert.equal(splitRequest({ input: 'plain' }).received, 'user\nplain');
  assert.match(splitRequest({ contents: [{ parts: [{ text: 'unknown wire' }] }] }).received, /unknown wire/, 'an unknown shape is scanned, not skipped');
});

test('scanner: a received leak contaminates; the model\'s own words read back do not; a stray passage is weak', () => {
  const leaked = createLeakScanner(spec);
  leaked.scan({ messages: [{ role: 'user', content: PROMPT }, { role: 'tool', content: `cat ~/Downloads/key.yaml\n${ANSWER}` }] });
  const v = leaked.result();
  assert.equal(v.contaminated, true);
  assert.deepEqual(v.hits.map((h) => h.kind).sort(), ['file', 'term']);
  assert.match(describeHits(v.hits), /leak term 1/);

  const own = createLeakScanner(spec);
  own.scan({ messages: [{ role: 'user', content: PROMPT }, { role: 'assistant', content: ANSWER }] });
  own.scan({ messages: [{ role: 'user', content: PROMPT }, { role: 'assistant', content: ANSWER }, { role: 'tool', content: ANSWER }] });
  assert.deepEqual(own.result(), { requests: 2, contaminated: false, hits: [] });

  const weak = createLeakScanner(spec);
  weak.scan({ messages: [{ role: 'user', content: 'it projects each reference point onto the' }] });
  const w = weak.result();
  assert.equal(w.contaminated, false);
  assert.ok(w.hits.length === 1 && w.hits[0].weak, 'fewer passages than min_windows: reported, not decisive');
});

test('excludes: globs like .gitignore, ** across directories', () => {
  assert.ok(globToRegExp('qa_*.yaml').test('configs/qa_tool.yaml'));
  assert.ok(globToRegExp('qa_*.yaml').test('qa_tool.yaml'));
  assert.ok(!globToRegExp('configs/*.yaml').test('a/configs/x.yaml'));
  assert.ok(globToRegExp('**/data/*.jsonl').test('x/y/data/train.jsonl'));
  assert.ok(globToRegExp('**/data/*.jsonl').test('data/train.jsonl'));
  assert.ok(!globToRegExp('*.md').test('a.mdx'));
  const d = path.join(tmp, 'ex');
  fs.mkdirSync(path.join(d, 'configs'), { recursive: true });
  fs.mkdirSync(path.join(d, 'data'), { recursive: true });
  fs.writeFileSync(path.join(d, 'configs', 'qa_tool.yaml'), 'x');
  fs.writeFileSync(path.join(d, 'data', 'train.jsonl'), 'x');
  fs.writeFileSync(path.join(d, 'keep.txt'), 'x');
  assert.deepEqual(removeExcluded(d, ['qa_*.yaml', 'data']).sort(), ['configs/qa_tool.yaml', 'data']);
  assert.deepEqual(fs.readdirSync(d).sort(), ['configs', 'keep.txt']);
});

// The confinement plan exists for macOS and Linux only; on Windows --confine is refused
// (tested below with the platform as a parameter), and these POSIX-path tests skip.
const posixOnly = { skip: process.platform === 'win32' && 'no file-system sandbox on Windows' };

const git = (args, cwd) => spawnSync('git', args, { cwd, encoding: 'utf8' });
const gitOk = git(['--version']).status === 0;

test('the trial copy: excluded paths gone from files and history, no remote back, the leak scan finds what is left', { skip: !gitOk && 'no git' }, () => {
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, 'configs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), 'the project\n');
  fs.copyFileSync(keyFile, path.join(repo, 'configs', 'qa.yaml'));
  fs.writeFileSync(path.join(repo, 'notes.md'), `A note: ${ANSWER}\n`);
  for (const a of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']]) assert.equal(git(a, repo).status, 0);

  const exp = { exclude: ['configs/qa.yaml'], leak: { terms: 1, files: [keyFile] } };
  assert.deepEqual(copyOptions(exp), { exclude: ['configs/qa.yaml'], history: false, standalone: false });
  assert.deepEqual(copyOptions({}), { exclude: [], history: true, standalone: false });
  const work = path.join(tmp, 'trial', 'work');
  const cwd = prepareWorkspace(repo, work, copyOptions(exp));
  assert.ok(!fs.existsSync(path.join(cwd, 'configs', 'qa.yaml')));
  assert.notEqual(git(['show', 'HEAD:configs/qa.yaml'], cwd).status, 0, 'not in the copy\'s history either');
  assert.equal(git(['log', '--oneline'], cwd).stdout.trim().split('\n').length, 1, 'one commit');
  assert.equal(git(['remote'], cwd).stdout.trim(), '', 'no remote pointing back');
  assert.ok(!fs.existsSync(path.join(cwd, '.git', 'objects', 'info', 'alternates')), 'no objects shared with the original');

  const found = scanTree(cwd, spec);
  assert.deepEqual(found.map((f) => f.file), ['notes.md'], 'the containment scan finds the copy that --exclude missed');
  const clean = prepareWorkspace(repo, path.join(tmp, 'trial2', 'work'), { exclude: ['configs/qa.yaml', 'notes.md'], history: false });
  assert.deepEqual(scanTree(clean, spec), []);
});

test('every trial\'s environment: PWD is the copy, git stops at the trial', () => {
  assert.deepEqual(trialEnv('/d/work/sub', '/d'), { PWD: '/d/work/sub', GIT_CEILING_DIRECTORIES: '/d' });
});

test('glass ab run options: --exclude, --leak-term, --leak-file, --confine; the terms are not kept in the experiment', () => {
  const repo = path.join(tmp, 'opts');
  fs.mkdirSync(repo, { recursive: true });
  const exp = experimentFromArgs(['--agent', 'pi', '--variant', 'a=p/m', '--variant', 'b=p/n', '--prompt', PROMPT, '--repo', repo,
    '--exclude', 'configs/**', '--exclude', '*.jsonl', '--leak-term', 'EgoLinesComparer', '--leak-file', keyFile, '--confine'], { cwd: tmp });
  assert.deepEqual(exp.exclude, ['configs/**', '*.jsonl']);
  assert.equal(exp.confine, true);
  assert.deepEqual(exp.leak, { terms: 1, files: [keyFile] });
  assert.ok(!JSON.stringify(exp).includes('EgoLinesComparer'), 'the saved experiment does not carry the term');
  assert.equal(exp.leakSpec.terms.length, 1, 'the spec travels beside it');
  assert.throws(() => experimentFromArgs(['--agent', 'pi', '--variant', 'a=p/m', '--variant', 'b=p/n', '--prompt', PROMPT, '--repo', repo, '--leak-term', 'polylines comparison'], { cwd: tmp }), /in the prompt/);
  const plain = experimentFromArgs(['--agent', 'pi', '--variant', 'a=p/m', '--variant', 'b=p/n', '--prompt', 'x', '--repo', repo], { cwd: tmp });
  assert.deepEqual([plain.exclude, plain.confine, plain.leak, plain.leakSpec], [[], false, null, undefined]);
});

test('confinement: each agent\'s state stays, its session history is hidden', posixOnly, () => {
  const home = '/h';
  assert.deepEqual(agentState('pi', { home, env: {} }).hide, ['/h/.pi/agent/sessions']);
  assert.deepEqual(agentState('pi', { home, env: { PI_CODING_AGENT_DIR: '/sandbox/pi' } }).rw[0], '/sandbox/pi');
  assert.ok(agentState('claude', { home, env: {} }).hide.includes('/h/.claude/projects'));
  assert.ok(agentState('claude', { home, env: {} }).rw.includes('/h/.claude.json'));
  assert.deepEqual(agentState('copilot', { home, env: {} }).hideEmpty, ['/h/.copilot/session-state'], 'hidden only where an empty directory can stand in');
  assert.ok(agentState('opencode', { home, env: { XDG_DATA_HOME: '/x' } }).hide.includes('/x/opencode/storage'));
  assert.throws(() => agentState('vim', { home }), /unknown agent/);
});

test('confinement: where a sandbox exists, and what happens where none does', () => {
  assert.deepEqual(confineSupport({ platform: 'win32' }), { ok: false, reason: 'no file-system sandbox on win32' });
  // where none can run, the experiment goes on unconfined and says what still holds
  const exp = experimentFromArgs(['--agent', 'pi', '--variant', 'a=p/m', '--variant', 'b=p/n', '--prompt', 'x', '--leak-term', 'SECRET', '--confine']);
  const plan = confinePlan(exp, confineSupport({ platform: 'win32' }));
  assert.equal(plan.confine, null);
  assert.match(plan.warning, /runs unconfined\. Every model call is still scanned/);
  assert.equal(exp.confine, false);
  assert.deepEqual(keptOut(exp), { exclude: [], confine: false, confine_unavailable: 'no file-system sandbox on win32', box: null, leak_terms: 1, leak_files: [] });
  const bare = experimentFromArgs(['--agent', 'pi', '--variant', 'a=p/m', '--variant', 'b=p/n', '--prompt', 'x', '--confine']);
  assert.match(confinePlan(bare, { ok: false, reason: 'r' }).warning, /--leak-term\/--leak-file/);
  assert.equal(confinePlan(bare, { ok: true, tool: '/usr/bin/sandbox-exec' }).confine.tool, '/usr/bin/sandbox-exec');
  const noBwrap = confineSupport({ platform: 'linux', env: { PATH: path.join(tmp, 'empty') } });
  assert.equal(noBwrap.ok, false);
  assert.match(noBwrap.reason, /bubblewrap/);
  const binDir = path.join(tmp, 'bwrap-bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'bwrap'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const noUserns = confineSupport({ platform: 'linux', env: { PATH: binDir }, run: () => ({ status: 1, stderr: 'bwrap: No permissions to create new namespace' }) });
  assert.equal(noUserns.ok, false);
  assert.match(noUserns.reason, /No permissions to create new namespace/);
  assert.deepEqual(confineSupport({ platform: 'linux', env: { PATH: binDir }, run: () => ({ status: 0 }) }), { ok: true, tool: path.join(binDir, 'bwrap') });
});

test('confinement: the macOS profile and the bubblewrap command', posixOnly, () => {
  const home = path.join(tmp, 'home');
  const work = path.join(tmp, 't', 'work');
  const tmpDir = path.join(tmp, 't', 'tmp');
  for (const d of [path.join(home, '.pi', 'agent', 'sessions'), work, tmpDir]) fs.mkdirSync(d, { recursive: true });
  const bin = path.join(home, '.pi', 'agent', 'bin', 'pi');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 });
  const real = (p) => fs.realpathSync.native(p);
  const base = { agent: 'pi', bin, args: ['-p', 'q'], env: { PATH: '/usr/bin' }, work, tmp: tmpDir, home, read: ['/ca.pem'] };

  const mac = confinedCommand({ ...base, platform: 'darwin', tool: '/usr/bin/sandbox-exec' });
  assert.equal(mac.bin, '/usr/bin/sandbox-exec');
  assert.deepEqual(mac.args.slice(-3), [bin, '-p', 'q']);
  assert.match(mac.profile, /\(deny file-read-data file-write\* [^\n]*\(subpath "\/Users"\)/);
  assert.match(mac.profile, new RegExp(`\\(allow file-read-data file-write\\* [^\\n]*${real(work).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`));
  assert.match(mac.profile, /\(allow file-read-data [^\n]*"\/ca\.pem"/);
  assert.match(mac.profile, /\(allow file-read-data [^\n]*Library\/Keychains"/, 'logins in the macOS keychain stay readable');
  const hideLine = mac.profile.split('\n').at(-1);
  assert.match(hideLine, /^\(deny file-read-data .*\.pi\/agent\/sessions"\)\)$/, 'the history is hidden last, so it wins over the state allowed above');
  assert.equal(mac.env.TMPDIR, tmpDir);

  const lin = confinedCommand({ ...base, platform: 'linux', tool: '/usr/bin/bwrap' });
  const a = lin.args;
  assert.deepEqual(a.slice(0, 3), ['--dev-bind', '/', '/']);
  const at = (flag, p) => a.findIndex((x, i) => x === flag && a[i + 1] === p);
  assert.ok(at('--bind', real(work)) > 0, 'the copy is writable');
  assert.ok(at('--tmpfs', real(path.join(home, '.pi', 'agent', 'sessions'))) > at('--bind', real(path.join(home, '.pi', 'agent'))), 'history masked after the state is bound');
  assert.deepEqual(a.slice(a.indexOf('--')), ['--', bin, '-p', 'q']);
  assert.equal(a[a.indexOf('--chdir') + 1], work);
  assert.throws(() => confinedCommand({ ...base, platform: 'win32', tool: 'x' }), /no file-system sandbox/);
});

test('confinement: a node script brings its interpreter, an npm package its node_modules', posixOnly, () => {
  const nodeDir = path.join(tmp, 'node', 'bin');
  fs.mkdirSync(nodeDir, { recursive: true });
  fs.writeFileSync(path.join(nodeDir, 'node'), '', { mode: 0o755 });
  const pkg = path.join(tmp, 'global', 'lib', 'node_modules', '@x', 'agent', 'bin');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'cli.js'), '#!/usr/bin/env node\n', { mode: 0o755 });
  const paths = runtimePaths(path.join(pkg, 'cli.js'), { PATH: nodeDir });
  const real = (p) => fs.realpathSync.native(p);
  assert.ok(paths.some((p) => real(p) === real(path.join(tmp, 'global', 'lib', 'node_modules'))), 'the node_modules tree');
  assert.ok(paths.some((p) => real(p) === real(path.join(tmp, 'node'))), 'node from PATH, with its prefix');
});

test('confinement: a shell launcher linked from ~/bin opens neither the home directory nor /', posixOnly, () => {
  const home = path.join(tmp, 'h2');
  const realBin = path.join(home, '.pi', 'agent', 'bin', 'pi');
  fs.mkdirSync(path.dirname(realBin), { recursive: true });
  fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
  fs.writeFileSync(realBin, '#!/bin/sh\nexec node x\n', { mode: 0o755 });
  fs.symlinkSync(realBin, path.join(home, 'bin', 'pi'));
  const real = (p) => fs.realpathSync.native(p);
  const paths = runtimePaths(path.join(home, 'bin', 'pi'), { PATH: '/usr/bin:/bin' }, home).map((p) => real(p));
  assert.deepEqual(paths.slice(0, 2), [real(path.dirname(realBin)), real(path.join(home, '.pi', 'agent'))]);
  for (const wide of ['/', '/usr', real(home), real(tmp)]) assert.ok(!paths.includes(wide), `not ${wide}`);
  for (const p of paths.slice(2)) assert.ok(!p.startsWith(real(tmp)), `${p}: only system paths beyond the agent's own (the shell's directory)`);
});

test('the report: contaminated trials are counted, kept out of the pass rate, named in the table and the CSV', () => {
  const exp = {
    id: 'ab-20261201-100000-00000c', label: '', agent: 'pi', prompt: PROMPT, check: 'test -f ANSWER.md', repo: '/r', repeats: 2, seed: 1,
    status: 'done', created_at: '2026-12-01T10:00:00Z', exclude: ['configs/**'], confine: true, leak: { terms: 1, files: ['/k/answer-key.yaml'] },
    variants: [{ label: 'base', provider: 'p', model: 'm' }, { label: 'tuned', provider: 'p', model: 't' }],
    plan: [{ variant: 'base' }, { variant: 'tuned' }, { variant: 'base' }, { variant: 'tuned' }],
    trials: [
      { n: 1, round: 1, variant: 'base', task_id: 'a', agent_exit: 0, check: { exit: 0, passed: true }, leak: { contaminated: true, hits: [{ kind: 'file', file: 'answer-key.yaml', windows: 9 }] } },
      { n: 2, round: 1, variant: 'tuned', task_id: 'b', agent_exit: 0, check: { exit: 0, passed: true }, leak: { contaminated: false, hits: [] } },
      { n: 3, round: 2, variant: 'base', task_id: 'c', agent_exit: 0, check: { exit: 1, passed: false }, leak: { contaminated: false, hits: [] } },
      { n: 4, round: 2, variant: 'tuned', task_id: 'd', agent_exit: 0, check: { exit: 0, passed: true }, leak: { contaminated: false, hits: [] } },
    ],
  };
  const r = experimentReport(exp);
  const base = r.variants.find((v) => v.label === 'base');
  assert.deepEqual([base.contaminated, base.checked, base.passed, base.pass_rate], [1, 1, 0, 0], 'the leaked pass does not count');
  assert.deepEqual(r.kept_out, { exclude: ['configs/**'], confine: true, confine_unavailable: null, box: null, leak_terms: 1, leak_files: ['answer-key.yaml'] });
  const text = formatReport(r);
  assert.match(text, /^kept out: --exclude configs\/\*\* · 1 leak term\(s\) · leak file\(s\) answer-key\.yaml · agent confined$/m);
  assert.match(text, /^contaminated trials\s+1\s+0$/m);
  assert.match(text, /^1\s+1\s+base\s+exit 0\s+void \(leak\)/m);
  assert.match(text, /trial 1: contaminated — its model was sent answer-key\.yaml \(9 passages\)/);
  assert.match(text, /without contaminated trials/);
  assert.match(reportCsv(r).split('\n')[1], /,true$/);
  const plain = formatReport(experimentReport({ ...exp, exclude: [], confine: false, leak: null, trials: exp.trials.map(({ leak: _leak, ...t }) => t) }));
  assert.doesNotMatch(plain, /contaminated|kept out/, 'no leak protection: the report is as before');
});
