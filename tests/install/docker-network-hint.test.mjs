/**
 * A Docker build that failed on the network must get the proxy hint.
 *
 * A fresh install behind a corporate proxy died in `npm ci` with ECONNRESET ("network
 * aborted") 15 s into the download, after packages had already arrived — the way a proxy
 * that drops connections mid-transfer fails a build. _docker_network_hint did not know
 * those words, so the installer printed "Docker image build/pull failed" and nothing
 * about giving Docker the proxy. This runs the real function from install.sh.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const fn = readFileSync(path.join(REPO, 'install.sh'), 'utf8')
  .match(/^_docker_network_hint\(\) \{[\s\S]*?^\}$/m)?.[0];

/** Exit status of _docker_network_hint over a build log (0 = hint shown). */
function hint(log) {
  const dir = mkdtempSync(path.join(tmpdir(), 'net-hint-'));
  try {
    const file = path.join(dir, 'build.log');
    writeFileSync(file, log);
    // macos takes the Docker Desktop branch, which calls no docker command.
    const script = `warning() { :; }; info() { :; }; PLATFORM=macos\n${fn}\n_docker_network_hint "$1"`;
    try { execFileSync('bash', ['-c', script, 'x', file], { stdio: 'pipe' }); return 0; } catch (e) { return e.status; }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('the function is found in install.sh', () => {
  assert.ok(fn, '_docker_network_hint() not found in install.sh');
});

test('npm ECONNRESET / "network aborted" mid-download gets the hint', () => {
  // Verbatim from the failing build.
  assert.equal(hint('#16 15.45 npm error code ECONNRESET\n#16 15.45 npm error network aborted\n'), 0);
  assert.equal(hint('npm error network aborted\n'), 0);
  assert.equal(hint('Error: socket hang up\n'), 0);
});

test('the patterns it already knew still match', () => {
  assert.equal(hint('proxyconnect tcp: dial tcp 127.0.0.1:3128: connect: connection refused\n'), 0);
  assert.equal(hint('npm error code ETIMEDOUT\n'), 0);
});

test('a failure that is not the network gets no network hint', () => {
  assert.equal(hint("src/index.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.\n"), 1);
  assert.equal(hint('npm error code ERESOLVE\nnpm error ERESOLVE unable to resolve dependency tree\n'), 1);
});
