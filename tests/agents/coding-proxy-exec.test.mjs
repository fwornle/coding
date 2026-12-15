// tests/agents/coding-proxy-exec.test.mjs
//
// bin/coding-proxy-exec starts a harness for a non-coding launcher (Gas City):
// it picks the harness from CODING_PROXY_AGENT / GC_PROVIDER, applies the
// proxy-routing wiring, and execs the harness with the launcher's arguments.
// A stub harness on PATH prints its argv and the routed env; a local HTTP
// server stands in for the proxy's /health and /v1/models.
//
// Runner: node --test tests/agents/coding-proxy-exec.test.mjs

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WRAPPER = fileURLToPath(new URL('../../bin/coding-proxy-exec', import.meta.url));

let server; let port; let stubDir;

before(async () => {
  server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/health') return res.end('{"status":"ok"}');
    if (req.url.startsWith('/v1/models')) return res.end('{"object":"list","data":[{"id":"claude-opus-5.5"}]}');
    res.statusCode = 404; return res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;

  stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpe-'));
  const stub = '#!/usr/bin/env bash\nprintf "ARGV:%s\\n" "$*"\nenv | grep -E "^(ANTHROPIC_|COPILOT_PROVIDER_BASE_URL|CODING_PROJECT_ID)" | sort\n';
  for (const name of ['claude', 'copilot']) {
    fs.writeFileSync(path.join(stubDir, name), stub, { mode: 0o755 });
  }
});

after(() => {
  server.close();
  fs.rmSync(stubDir, { recursive: true, force: true });
});

// Async: the stub proxy runs in this process, so a blocking spawn would starve it.
function run(env, args = [], proxyPort = port) {
  return new Promise((resolve) => {
    const child = spawn(WRAPPER, args, {
      cwd: stubDir,
      env: { PATH: `${stubDir}:${process.env.PATH}`, HOME: process.env.HOME, LLM_PROXY_PORT: String(proxyPort), LLM_CLI_PROXY_PORT: String(proxyPort), ...env },
    });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test('GC_PROVIDER=claude routes claude through the proxy and keeps the launcher args', async () => {
  // An inherited key would make claude bypass the proxy; the wrapper must drop it.
  const r = await run({ GC_PROVIDER: 'claude', GC_CITY: '/x/my-city', ANTHROPIC_API_KEY: '1' },
    ['--dangerously-skip-permissions', '--session-id', 'abc']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^ARGV:--dangerously-skip-permissions --session-id abc$/m);
  assert.match(r.stdout, new RegExp(`^ANTHROPIC_BASE_URL=http://127\\.0\\.0\\.1:${port}$`, 'm'));
  assert.match(r.stdout, /^CODING_PROJECT_ID=my-city$/m);
  assert.doesNotMatch(r.stdout, /ANTHROPIC_API_KEY/);
  assert.match(r.stderr, /\[coding-proxy-exec\] .*claude → proxy/);
});

test('CODING_PROXY_AGENT overrides GC_PROVIDER', async () => {
  const r = await run({ GC_PROVIDER: 'claude', CODING_PROXY_AGENT: 'copilot', CODING_PROJECT_ID: 'p1' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`^COPILOT_PROVIDER_BASE_URL=http://127\\.0\\.0\\.1:${port}/v1/copilot/p/p1`, 'm'));
});

test('an unknown or missing harness exits 2 without starting anything', async () => {
  assert.equal((await run({})).status, 2);
  const r = await run({ GC_PROVIDER: 'gemini' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown harness 'gemini'/);
});

test('an unreachable proxy aborts the launch (fail-closed)', async () => {
  // Port 1: nothing listens; the route phase probes it and gives up.
  const r = await run({ GC_PROVIDER: 'claude' }, [], 1);
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.stdout, /ARGV:/);
  assert.match(r.stderr, /LLM proxy unreachable/);
});

test('CODING_PROXY_ROUTE=0 starts the harness direct', async () => {
  const r = await run({ GC_PROVIDER: 'claude', CODING_PROXY_ROUTE: '0' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^ARGV:$/m);
  assert.doesNotMatch(r.stdout, /ANTHROPIC_BASE_URL/);
});
