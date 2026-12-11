/**
 * Prerequisites checked before the install changes anything
 * (scripts/lib/install-prereqs.sh): Node range, build tools, Docker.
 *
 * A fresh Ubuntu/WSL has no make, no C++ compiler and no Docker, and nvm's
 * default is the newest Node. Each of those used to surface deep inside the
 * install, one per re-run. These run the real functions with a PATH that holds
 * only stubs, so the presence of every tool is under the test's control.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, chmodSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LIB = path.join(REPO, 'scripts', 'lib', 'install-prereqs.sh');
// Core utilities the library itself uses; everything else comes from stubs.
const CORE = ['sed', 'cut', 'grep', 'head', 'tr', 'cat', 'env', 'sh', 'id'];

function sandbox() {
  const dir = mkdtempSync(path.join(tmpdir(), 'install-prereqs-'));
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  for (const tool of CORE) {
    for (const d of ['/usr/bin', '/bin']) {
      if (existsSync(path.join(d, tool))) { symlinkSync(path.join(d, tool), path.join(bin, tool)); break; }
    }
  }
  const stub = (name, body) => {
    const p = path.join(bin, name);
    rmSync(p, { force: true }); // a core-utility symlink: never write through it
    writeFileSync(p, `#!/bin/sh\necho "${name} $*" >> "${dir}/calls"\n${body}\n`);
    chmodSync(p, 0o755);
  };
  const calls = () => (existsSync(path.join(dir, 'calls')) ? readFileSync(path.join(dir, 'calls'), 'utf8') : '');
  return { dir, bin, stub, calls, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Run `body` with the library sourced; returns { out, status }. */
function run(sb, body, vars = '') {
  const script = `
set -euo pipefail
RED=; NC=; info() { echo "INFO $*"; }; success() { echo "OK $*"; }; warning() { echo "WARN $*"; }
confirm_system_change() { [[ "\${APPROVE:-no}" == yes ]]; }
resolve_feature_selection_once() { :; }
_docker_unreachable_message() { echo "unreachable: $1"; }
INSTALLATION_WARNINGS=(); INSTALLATION_FAILURES=(); SKIPPED_SYSTEM_DEPS=()
PLATFORM=wsl; CI_LITE=false; FEATURES_NEED_DOCKER=true; USER=tester
${vars}
source "${LIB}"
${body}`;
  try {
    const out = execFileSync('/bin/bash', ['-c', script], {
      encoding: 'utf8', env: { PATH: sb.bin, HOME: sb.dir, NVM_DIR: path.join(sb.dir, 'nvm') },
    });
    return { out, status: 0 };
  } catch (e) { return { out: `${e.stdout}${e.stderr}`, status: e.status }; }
}

test('build tools present: nothing offered', () => {
  const sb = sandbox();
  try {
    sb.stub('make', ''); sb.stub('g++', '');
    const { out } = run(sb, 'prereq_build_tools; echo "warn=${#INSTALLATION_WARNINGS[@]}"');
    assert.match(out, /OK Build tools present/);
    assert.match(out, /warn=0/);
  } finally { sb.cleanup(); }
});

test('fresh Ubuntu without make: approved, installs build-essential through sudo', () => {
  const sb = sandbox();
  try {
    sb.stub('apt-get', ''); sb.stub('sudo', 'shift 0; exit 0');
    const { out } = run(sb, 'prereq_build_tools', 'APPROVE=yes');
    assert.match(out, /WARN Build tools missing: make a C\+\+ compiler/);
    assert.match(sb.calls(), /sudo env sh -c apt-get update && apt-get install -y build-essential/);
    assert.match(out, /OK Build tools installed/);
  } finally { sb.cleanup(); }
});

test('build tools declined: a warning with the manual command, install continues', () => {
  const sb = sandbox();
  try {
    sb.stub('apt-get', '');
    const { out, status } = run(sb, 'prereq_build_tools; echo "warn=${#INSTALLATION_WARNINGS[@]}"');
    assert.equal(status, 0);
    assert.match(out, /install manually: sudo apt-get update && apt-get install -y build-essential/);
    assert.match(out, /warn=1/);
  } finally { sb.cleanup(); }
});

test('the proxy the install configured reaches sudo', () => {
  const sb = sandbox();
  try {
    sb.stub('apt-get', ''); sb.stub('sudo', '');
    run(sb, 'prereq_build_tools', 'APPROVE=yes; https_proxy=http://proxy:3128');
    assert.match(sb.calls(), /sudo env https_proxy=http:\/\/proxy:3128 sh -c/);
  } finally { sb.cleanup(); }
});

test('Node in range: silent', () => {
  const sb = sandbox();
  try {
    sb.stub('node', 'echo v24.11.0');
    const { out } = run(sb, 'prereq_node_version; echo "warn=${#INSTALLATION_WARNINGS[@]}"');
    assert.doesNotMatch(out, /WARN/);
    assert.match(out, /warn=0/);
  } finally { sb.cleanup(); }
});

test('Node 26 without nvm: warns, names the toolchain need and the switch command', () => {
  const sb = sandbox();
  try {
    sb.stub('node', 'echo v26.1.0');
    const { out } = run(sb, 'prereq_node_version; echo "warn=${#INSTALLATION_WARNINGS[@]}"');
    assert.match(out, /WARN Node.js 26 is newer than the tested range \(22–24 LTS\)/);
    assert.match(out, /nvm install 24 && nvm alias default 24/);
    assert.match(out, /warn=1/);
  } finally { sb.cleanup(); }
});

test('Node 26 with nvm, approved: installs 24, makes it the default and uses it', () => {
  const sb = sandbox();
  try {
    sb.stub('node', 'echo v26.1.0');
    mkdirSync(path.join(sb.dir, 'nvm'));
    // A stand-in nvm: records its calls; `use 24` switches the stub node.
    writeFileSync(path.join(sb.dir, 'nvm', 'nvm.sh'), `
nvm() { echo "nvm $*" >> "${sb.dir}/calls"
  if [ "$1" = use ]; then printf '#!/bin/sh\\necho v24.11.0\\n' > "${sb.bin}/node"; fi; }`);
    const { out } = run(sb, 'prereq_node_version; echo "warn=${#INSTALLATION_WARNINGS[@]}"', 'APPROVE=yes');
    assert.match(sb.calls(), /nvm install 24\nnvm alias default 24\nnvm use 24/);
    assert.match(out, /OK Now on Node v24.11.0/);
    assert.match(out, /warn=0/);
  } finally { sb.cleanup(); }
});

test('Docker not needed by the selected features: not checked', () => {
  const sb = sandbox();
  try {
    const { out } = run(sb, 'prereq_docker; echo "blockers=${#PREREQ_BLOCKERS[@]}"', 'FEATURES_NEED_DOCKER=false');
    assert.match(out, /blockers=0/);
  } finally { sb.cleanup(); }
});

test('Docker missing on WSL, declined: explains both routes and blocks', () => {
  const sb = sandbox();
  try {
    const { out } = run(sb, 'prereq_docker; echo "blockers=${#PREREQ_BLOCKERS[@]}"');
    assert.match(out, /Docker Desktop on Windows: Settings → Resources → WSL integration/);
    assert.match(out, /Docker Engine inside this distro/);
    assert.match(out, /blockers=1/);
  } finally { sb.cleanup(); }
});

test('Docker missing on WSL, approved: installs docker.io + compose, starts it, adds the user', () => {
  const sb = sandbox();
  try {
    sb.stub('apt-get', ''); sb.stub('sudo', '');
    run(sb, 'prereq_docker', 'APPROVE=yes');
    const calls = sb.calls();
    assert.match(calls, /apt-get install -y docker\.io docker-compose-v2/);
    assert.match(calls, /sudo env service docker start/);
    assert.match(calls, /sudo env usermod -aG docker tester/);
  } finally { sb.cleanup(); }
});

test('Docker just installed, group not active in this shell: says to open a new terminal', () => {
  const sb = sandbox();
  try {
    sb.stub('docker', 'echo "permission denied while trying to connect to the Docker daemon socket" >&2; exit 1');
    // id: the database already lists the group, this shell's groups do not.
    sb.stub('id', 'if [ "$1" = -nG ] && [ -n "$2" ]; then echo "tester docker"; elif [ "$1" = -nG ]; then echo tester; else echo 1000; fi');
    const { out } = run(sb, 'prereq_docker; printf "%s\\n" "${PREREQ_BLOCKERS[@]}"');
    assert.match(out, /just added to the docker group.*open a new terminal \(or run 'newgrp docker'\)/);
  } finally { sb.cleanup(); }
});

test('Docker running: no blocker', () => {
  const sb = sandbox();
  try {
    sb.stub('docker', 'exit 0');
    const { out } = run(sb, 'prereq_docker; echo "blockers=${#PREREQ_BLOCKERS[@]}"');
    assert.match(out, /OK Docker is running/);
    assert.match(out, /blockers=0/);
  } finally { sb.cleanup(); }
});

test('prereq_report lists every blocker at once and stops; --ci records them instead', () => {
  const sb = sandbox();
  try {
    const body = 'PREREQ_BLOCKERS=("Required tools missing: git" "Docker: not installed"); prereq_report; echo "failures=${#INSTALLATION_FAILURES[@]}"';
    const stop = run(sb, body);
    assert.equal(stop.status, 1);
    assert.match(stop.out, /Required tools missing: git[\s\S]*Docker: not installed/);
    assert.match(stop.out, /cannot continue[\s\S]*steps that already finished are skipped/);
    assert.doesNotMatch(run(sb, body, 'CI_LITE=true').out, /cannot continue/);
    const ci = run(sb, body, 'CI_LITE=true');
    assert.equal(ci.status, 0);
    assert.match(ci.out, /failures=2/);
  } finally { sb.cleanup(); }
});

test('no $USER in the environment (containers, su): the Docker check does not abort', () => {
  const sb = sandbox();
  try {
    const { out, status } = run(sb, 'unset USER; prereq_docker; echo "blockers=${#PREREQ_BLOCKERS[@]}"');
    assert.equal(status, 0, out);
    assert.match(out, /blockers=1/);
  } finally { sb.cleanup(); }
});
