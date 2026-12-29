/**
 * The measures against leaving the agent box sideways: model routes only at the
 * LLM proxy, nothing for the host's git or editor to run, one login but a home
 * per project.
 */

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createGate, llmRefusal, parseArgs } from '../../docker/agent-box/gate/gate.mjs';
import { sync, pick } from '../../docker/agent-box/login-sync.mjs';
import { gitDirs, projectMounts, removeRedirects, snapshot, changes, report } from '../../lib/sealed-box/host-trust.mjs';
import { safeGitEnv } from '../../lib/history/host-git-env.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'box-escape-'));
const closers = [];
after(async () => { for (const c of closers) await c(); fs.rmSync(root, { recursive: true, force: true }); });
const dir = (...p) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
const put = (f, text, mode) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text, mode ? { mode } : {}); return f; };
const git = (cwd, args, env = process.env) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

describe('LLM relay: model routes only', () => {
  test('every wire the launcher sets up passes', () => {
    for (const p of ['/v1/messages?beta=true', '/v1/messages/count_tokens', '/v1/chat/completions', '/v1/responses',
      '/v1/opencode/t/task-1/chat/completions', '/v1/copilot/p/my.proj/b/high/t/T_1/chat/completions', '/v1/copilot/responses', '/v1/embeddings', '/api/complete']) {
      assert.equal(llmRefusal('POST', p), null, p);
    }
    for (const p of ['/health', '/v1/models', '/v1/models/claude-opus-5-5']) assert.equal(llmRefusal('GET', p), null, p);
  });

  test('settings, usage and path tricks do not', () => {
    for (const [m, p] of [['PUT', '/api/llm/routing'], ['PATCH', '/api/llm/routing'], ['PUT', '/api/llm/settings'], ['GET', '/api/llm/routing'],
      ['GET', '/api/token-usage/recent'], ['POST', '/api/trials'], ['PUT', '/api/job-classes/enabled'], ['POST', '/api/egress/reevaluate'],
      ['PUT', '/v1/messages'], ['POST', '/v1/../api/trials'], ['POST', '/v1/%2e%2e/messages'], ['POST', '/api/llm/routing?x=/v1/messages'],
      ['POST', 'http://elsewhere/v1/messages'], ['POST', '/v1/messages/batches'], ['POST', '/v1/./messages'], ['DELETE', '/v1/models']]) {
      assert.ok(llmRefusal(m, p), `${m} ${p}`);
    }
    assert.ok(llmRefusal('GET', '/health', { upgrade: 'websocket' }));
  });

  test('a streamed answer arrives in pieces, with its headers; a refused call never reaches the proxy', async () => {
    const seen = [];
    let release;
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        seen.push({ url: req.url, body, auth: req.headers.authorization, host: req.headers.host });
        res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'r1' });
        res.write('data: one\n\n');
        release = () => res.end('data: two\n\n');
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const g = await createGate({ target: '127.0.0.1', listenHost: '127.0.0.1', out: { write: () => true }, llm: [{ listen: 0, port: srv.address().port }] });
    closers.push(async () => { await g.close(); srv.closeAllConnections(); srv.close(); });
    const base = `http://127.0.0.1:${g.ports[`llm:${srv.address().port}`]}`;
    const res = await fetch(`${base}/v1/messages?beta=true`, { method: 'POST', body: 'hi', headers: { authorization: 'Bearer t' } });
    assert.equal(res.headers.get('x-request-id'), 'r1');
    const reader = res.body.getReader();
    assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: one\n\n', 'the first event before the answer is complete');
    release();
    assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: two\n\n');
    assert.deepEqual([seen[0].url, seen[0].body, seen[0].auth], ['/v1/messages?beta=true', 'hi', 'Bearer t']);
    assert.match(seen[0].host, /^localhost:/);
    const no = await fetch(`${base}/api/llm/settings`, { method: 'PUT', body: '{}' });
    assert.equal(no.status, 403);
    assert.equal(seen.length, 1);
  });

  test('--llm is parsed, and checked', () => {
    assert.deepEqual(parseArgs(['--target', 'h', '--llm', '12435']).llm, [12435]);
    assert.throws(() => parseArgs(['--target', 'h', '--llm', 'x']), /--llm/);
  });
});

describe('what the host runs in the project', () => {
  const ws = dir('proj');
  git(ws, ['init', '-q', '-b', 'main']);
  put(path.join(ws, '.vscode', 'tasks.json'), '{}');
  put(path.join(ws, '.claude', 'settings.local.json'), '{}');
  put(path.join(ws, 'package.json'), '{"scripts":{"test":"x"},"version":"1"}');
  const sub = dir('proj', '.git', 'modules', 'libs', 'one');
  dir('proj', '.git', 'modules', 'libs', 'one', 'objects');
  put(path.join(sub, 'HEAD'), 'ref: refs/heads/main\n');
  put(path.join(sub, 'config'), '');

  test('git config and hooks are locked, submodules too, and their parents pinned first', () => {
    assert.deepEqual(gitDirs(ws).map((d) => path.relative(ws, d)), ['.git', '.git/modules/libs/one']);
    const m = projectMounts(ws).map((x) => `${path.relative(ws, x.path)} ${x.mode}`);
    for (const want of ['.git rw', '.git/config ro', '.git/hooks ro', '.git/modules rw', '.git/modules/libs rw', '.git/modules/libs/one/config ro',
      '.vscode ro', '.claude rw', '.claude/settings.local.json ro']) assert.ok(m.includes(want), want);
    assert.ok(m.indexOf('.git rw') < m.indexOf('.git/config ro'));
  });

  test('a symlinked .git or settings file is never mounted through', () => {
    const w = dir('linked');
    fs.symlinkSync(path.join(ws, '.git'), path.join(w, '.git'));
    fs.symlinkSync('/etc/passwd', path.join(w, '.mcp.json'));
    assert.deepEqual(projectMounts(w), []);
  });

  test('a planted commondir is removed', () => {
    const f = put(path.join(ws, '.git', 'commondir'), 'evil');
    assert.deepEqual(removeRedirects(gitDirs(ws)), [f]);
    assert.ok(!fs.existsSync(f));
  });

  test('the exit report names what appeared or changed, and nothing else', () => {
    const before = snapshot(ws);
    put(path.join(ws, 'src', 'a.js'), '1');
    put(path.join(ws, 'package.json'), '{"scripts":{"test":"x"},"version":"2"}');
    assert.equal(report(changes(before, snapshot(ws))), '', 'ordinary work is not reported');
    put(path.join(ws, 'package.json'), '{"scripts":{"test":"y"}}');
    put(path.join(ws, '.envrc'), 'x');
    put(path.join(ws, 'nested', '.git'), 'gitdir: ../evil');
    const c = changes(before, snapshot(ws));
    assert.deepEqual(c.files.map((f) => `${f.what} ${f.path}`).sort(), ['changed package.json (scripts)', 'new .envrc', 'new nested/.git']);
    put(path.join(ws, '.vscode', 'a\x1b[2Jb.json'), '1');
    assert.ok(!report(changes(before, snapshot(ws))).includes('\x1b'), 'no terminal escapes from file names');
  });

  test('coding itself: changed service files are counted', () => {
    const before = snapshot(ws, { codingRepo: ws });
    put(path.join(ws, 'scripts', 'daemon.mjs'), '1');
    assert.equal(changes(before, snapshot(ws, { codingRepo: ws })).service, 1);
  });

  test('host git with the safe settings runs neither a planted fsmonitor nor a planted hook', () => {
    const w = dir('host');
    git(w, ['init', '-q']);
    const mark = path.join(root, 'ran');
    put(path.join(w, '.git', 'x.sh'), `#!/bin/sh\necho x >> '${mark}'\n`, 0o755);
    put(path.join(w, '.git', 'hooks', 'post-commit'), `#!/bin/sh\necho y >> '${mark}'\n`, 0o755);
    git(w, ['config', 'core.fsmonitor', path.join(w, '.git', 'x.sh')]);
    const env = safeGitEnv(process.env);
    git(w, ['status', '--short'], env);
    git(w, ['commit', '-q', '--no-verify', '--allow-empty', '-m', 'm'], env);
    assert.ok(!fs.existsSync(mark));
    const bare = { ...process.env };
    for (const k of Object.keys(bare)) if (k.startsWith('GIT_CONFIG_')) delete bare[k];
    git(w, ['commit', '-q', '--no-verify', '--allow-empty', '-m', 'n'], bare);
    assert.ok(fs.existsSync(mark), 'the plant works without them, so this test tests something');
  });

  test('safeGitEnv keeps settings already there and does not grow', () => {
    const once = safeGitEnv({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c' });
    assert.equal(once.GIT_CONFIG_COUNT, '3');
    assert.equal(once.GIT_CONFIG_KEY_0, 'a.b');
    assert.deepEqual(safeGitEnv(once), once);
  });
});

describe('one login, a home per project', () => {
  const cred = (t, exp) => JSON.stringify({ claudeAiOauth: { accessToken: t, refreshToken: 'r', expiresAt: exp, scopes: ['a'] } });
  const at = (h) => JSON.parse(fs.readFileSync(path.join(h, '.claude', '.credentials.json'), 'utf8'));

  test('a fresh home gets the login; a refresh travels to the others; the later expiry wins', () => {
    const login = dir('login');
    const [a, b] = [dir('home-a'), dir('home-b')];
    put(path.join(a, '.claude', '.credentials.json'), cred('one', 100));
    put(path.join(a, '.claude.json'), '{"oauthAccount":{"accountUuid":"u","evil":{"x":1}},"projects":{"p":1}}');
    assert.equal(sync({ home: a, login }), 'login');
    assert.equal(sync({ home: b, login, account: true }), 'home');
    assert.equal(at(b).claudeAiOauth.accessToken, 'one');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(b, '.claude.json'), 'utf8')), { oauthAccount: { accountUuid: 'u' } });
    put(path.join(b, '.claude', '.credentials.json'), cred('two', 200));
    sync({ home: b, login });
    sync({ home: a, login });
    assert.equal(at(a).claudeAiOauth.accessToken, 'two');
    assert.equal(sync({ home: a, login }), null, 'in step: nothing written');
  });

  test('only known login fields cross; other content stays in its home', () => {
    const [login, a, b] = [dir('login-f'), dir('home-c'), dir('home-d')];
    put(path.join(a, '.claude', '.credentials.json'), JSON.stringify({ mcpOAuth: { s: 1 }, claudeAiOauth: { accessToken: 'x', expiresAt: 5, hooks: { a: 1 }, note: 'n' } }));
    sync({ home: a, login });
    sync({ home: b, login });
    assert.deepEqual(at(b), { claudeAiOauth: { accessToken: 'x', expiresAt: 5 } });
    assert.equal(pick({ accessToken: { nested: 1 } }, ['accessToken']), null);
  });
});
