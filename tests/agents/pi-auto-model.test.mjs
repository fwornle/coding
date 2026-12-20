/**
 * pi.sh _pi_auto_model_args: every pi launch starts on proxy-auto, a resumed
 * session too, unless the user named a model. pi restores a session's last model
 * only when no --model is given (pi sdk.js), so without the flag a pick from an
 * earlier run (Ctrl+P, /model) stayed in force on every --continue — and a
 * picked model is never demoted by the proxy.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function argsFor(userArgs) {
  const quoted = userArgs.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(' ');
  const script = `
    set -e
    source "${repo}/config/agents/pi.sh"
    AGENT_COMMAND_ARGS=()
    AGENT_USER_ARGS=(${quoted})
    _pi_auto_model_args
    printf '%s\\n' "\${AGENT_COMMAND_ARGS[@]}"
  `;
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, CODING_REPO: repo } });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.split('\n').filter(Boolean);
}

test('a plain launch and a resume start on proxy-auto', () => {
  assert.deepEqual(argsFor([]), ['--model', 'rapid-proxy-pi/proxy-auto']);
  assert.deepEqual(argsFor(['--continue']), ['--model', 'rapid-proxy-pi/proxy-auto']);
  assert.deepEqual(argsFor(['-r', 'fix the build']), ['--model', 'rapid-proxy-pi/proxy-auto']);
});

test('a model or provider the user names wins', () => {
  assert.deepEqual(argsFor(['--model', 'rapid-proxy-pi/claude-opus-5.5']), []);
  assert.deepEqual(argsFor(['--model=qwen-laptop/qwen3.8-27b-local']), []);
  assert.deepEqual(argsFor(['-c', '--provider', 'qwen-laptop', '--model', 'x']), []);
});
