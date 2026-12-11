/**
 * setup_local_llm is OPTIONAL: a failure to enable Docker Model Runner must not
 * end the install.
 *
 * On WSL (2026-12-11) `docker desktop enable model-runner` failed, the function
 * returned 1, and under `set -euo pipefail` install.sh stopped right there —
 * before the proxy, the integrations, the launcher and the summary.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, chmodSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const INSTALL = readFileSync(path.join(REPO, 'install.sh'), 'utf8');
const fn = (name) => INSTALL.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}$`, 'm'))?.[0];

function run({ wsl = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'install-llm-'));
  try {
    const bin = path.join(dir, 'bin');
    mkdirSync(bin);
    // docker: `model --help` works (DMR available), `desktop enable` fails.
    writeFileSync(path.join(bin, 'docker'), `#!/bin/bash
if [[ "$1" == model ]]; then exit 0; fi
if [[ "$1" == desktop ]]; then echo "unknown command: docker desktop" >&2; exit 1; fi
exit 0
`);
    // curl: nothing listens on the DMR port.
    writeFileSync(path.join(bin, 'curl'), '#!/bin/bash\nexit 7\n');
    chmodSync(path.join(bin, 'docker'), 0o755);
    chmodSync(path.join(bin, 'curl'), 0o755);
    const script = `
set -euo pipefail
info() { echo "INFO $*"; }; success() { echo "OK $*"; }; warning() { echo "WARN $*"; }
skip_unless_feature() { return 0; }
detect_gpu_acceleration() { :; }
update_dmr_host_config() { :; }
read_or_default() { printf -v "$1" '%s' y; }
INSTALLATION_WARNINGS=(); INSTALLATION_FAILURES=(); SKIPPED_SYSTEM_DEPS=()
CYAN= GREEN= NC=
${fn('setup_local_llm')}
setup_local_llm
echo "CONTINUED warnings=\${#INSTALLATION_WARNINGS[@]}"
`;
    return execFileSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, ...(wsl ? { WSL_DISTRO_NAME: 'Ubuntu' } : {}) },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a DMR enable failure warns and the install continues', () => {
  const out = run();
  assert.match(out, /WARN Failed to enable DMR/);
  assert.match(out, /docker said: unknown command: docker desktop/);
  assert.match(out, /CONTINUED warnings=1/);
});

test('on WSL the warning says how to enable DMR from Windows', () => {
  assert.match(run({ wsl: true }), /PowerShell: docker desktop enable model-runner --tcp 12434/);
});

test('main() runs setup_local_llm through run_step', () => {
  assert.match(INSTALL, /^\s+run_step setup_local_llm\b/m);
  assert.doesNotMatch(INSTALL, /^\s+setup_local_llm\s*(#|$)/m);
});
