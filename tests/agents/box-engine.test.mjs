// The container engine under the agent box (lib/sealed-box/engine.mjs): Docker or Podman,
// the flags every box runs with, and the CPU / memory / process limits.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  BOX_CAPS, boxLimits, boxSecurityArgs, containerEngine, describeEngine, engineIsDesktop, gateHostArgs, gateSecurityArgs, memoryBytes,
} from '../../lib/sealed-box/engine.mjs';
import { boxRunArgs, gateRunArgs } from '../../scripts/agent-box.mjs';

/** A fake CLI: per binary, the --version line and the info line (null = not installed). */
const cli = (engines) => (bin, args) => {
  const e = engines[bin];
  if (!e) return { error: new Error(`spawn ${bin} ENOENT`) };
  if (args[0] === '--version') return { status: 0, stdout: `${e.version}\n` };
  if (args[0] === 'info') return e.info === null ? { status: 1, stderr: 'Cannot connect to the daemon' } : { status: 0, stdout: `${e.info}\n` };
  return { status: 0, stdout: '' };
};
const DOCKER_DESKTOP = { version: 'Docker version 29.9.3, build 5457199', info: 'Docker Desktop|12|8319172608|["name=seccomp,profile=builtin","name=cgroupns"]' };
const PODMAN_ROOTLESS = { version: 'podman version 6.2.1', info: 'linux|8|16000000000|true|false|[cpu io memory pids]' };

describe('containerEngine — which engine', () => {
  test('auto: docker when it answers', () => {
    const e = containerEngine({ env: {}, run: cli({ docker: DOCKER_DESKTOP, podman: PODMAN_ROOTLESS }) });
    assert.equal(e.ok, true);
    assert.equal(e.bin, 'docker');
    assert.equal(e.kind, 'docker');
    assert.equal(engineIsDesktop(e), true);
    assert.equal(e.ncpu, 12);
  });

  test('auto: podman when docker is missing or its daemon is down', () => {
    for (const docker of [undefined, { ...DOCKER_DESKTOP, info: null }]) {
      const e = containerEngine({ env: {}, run: cli({ docker, podman: PODMAN_ROOTLESS }) });
      assert.equal(e.bin, 'podman');
      assert.equal(e.rootless, true);
      assert.equal(e.hostName, 'host.containers.internal');
    }
  });

  test('a docker that is really podman (podman-docker) counts as podman', () => {
    const e = containerEngine({ env: {}, run: cli({ docker: PODMAN_ROOTLESS }) });
    assert.equal(e.bin, 'docker');
    assert.equal(e.kind, 'podman');
  });

  test('CODING_CONTAINER_ENGINE picks one; nothing running names both and stays docker-shaped', () => {
    const run = cli({ docker: DOCKER_DESKTOP, podman: PODMAN_ROOTLESS });
    assert.equal(containerEngine({ env: { CODING_CONTAINER_ENGINE: 'podman' }, run }).bin, 'podman');
    assert.match(containerEngine({ env: { CODING_CONTAINER_ENGINE: 'lxc' }, run }).reason, /use docker, podman or auto/);
    const none = containerEngine({ env: {}, run: cli({}) });
    assert.equal(none.ok, false);
    assert.equal(none.bin, 'docker');
    assert.match(none.reason, /docker: not installed.*podman: not installed/);
  });

  test('desktop or native: how the gate reaches the host', () => {
    const native = describeEngine('docker', 'docker', 'Ubuntu 24.04.1 LTS|4|8000000000|[]');
    assert.equal(engineIsDesktop(native), false);
    assert.deepEqual(gateHostArgs(native), ['--add-host', 'host.docker.internal:host-gateway']);
    const machine = describeEngine('podman', 'podman', 'linux|4|8000000000|true|true|[cpu memory pids]');
    assert.equal(engineIsDesktop(machine), true, 'a podman machine answers its host name with the host');
    assert.deepEqual(gateHostArgs(machine), []);
    const rootful = describeEngine('podman', 'podman', 'linux|4|8000000000|false|false|[cpu memory pids]');
    assert.deepEqual(gateHostArgs(rootful), ['--add-host', 'host.containers.internal:host-gateway']);
  });
});

describe('box flags', () => {
  test('every box: all capabilities dropped but the entrypoint\'s, no new privileges', () => {
    const docker = describeEngine('docker', 'docker', 'Docker Desktop|12|1|[]');
    const argv = boxSecurityArgs(docker);
    assert.deepEqual(argv.slice(0, 2), ['--cap-drop', 'ALL']);
    for (const c of BOX_CAPS) assert.ok(argv.join(' ').includes(`--cap-add ${c}`));
    assert.deepEqual(BOX_CAPS, ['CHOWN', 'SETUID', 'SETGID', 'DAC_READ_SEARCH']);
    assert.ok(argv.join(' ').includes('--security-opt no-new-privileges'));
    assert.ok(!argv.includes('--userns'));
  });

  test('rootless podman: keep-id, and the entrypoint starts as root of the namespace', () => {
    const argv = boxSecurityArgs(describeEngine('podman', 'podman', PODMAN_ROOTLESS.info));
    assert.match(argv.join(' '), /--userns keep-id --user 0:0 --uts private$/);
    const rootful = boxSecurityArgs(describeEngine('podman', 'podman', 'linux|8|1|false|false|[cpu]'));
    assert.ok(!rootful.includes('--userns'));
  });

  test('the gate: nobody, read-only, no capabilities, a process cap', () => {
    assert.deepEqual(gateSecurityArgs(), ['--user', '65534:65534', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '256']);
  });
});

describe('boxLimits', () => {
  const docker = describeEngine('docker', 'docker', 'Docker Desktop|12|8319172608|[]');

  test('sealed: a fixed share, so cells compare', () => {
    const l = boxLimits(docker, { profile: 'sealed', env: {} });
    assert.deepEqual(l.applied, { cpus: 2, memory: '4g', pids: 4096 });
    assert.deepEqual(l.args, ['--cpus', '2', '--memory', '4g', '--memory-swap', '4g', '--pids-limit', '4096']);
    assert.deepEqual(l.notes, []);
  });

  test('interactive: a memory ceiling under the engine\'s total, no CPU limit', () => {
    const l = boxLimits(docker, { profile: 'interactive', env: {} });
    assert.equal(l.applied.cpus, null);
    assert.equal(l.applied.memory, `${Math.floor((8319172608 * 0.75) / 1048576)}m`);
    assert.equal(l.applied.pids, 4096);
  });

  test('overrides, off, clamping and nonsense', () => {
    assert.deepEqual(boxLimits(docker, { env: { CODING_BOX_CPUS: '4', CODING_BOX_MEMORY: '8G', CODING_BOX_PIDS: 'off' } }).applied,
      { cpus: 4, memory: '8g', pids: null });
    const many = boxLimits(docker, { env: { CODING_BOX_CPUS: '64' } });
    assert.equal(many.applied.cpus, 12);
    assert.match(many.notes[0], /64 CPUs asked, the engine has 12/);
    const bad = boxLimits(docker, { env: { CODING_BOX_MEMORY: 'lots', CODING_BOX_CPUS: 'x' } });
    assert.equal(bad.applied.memory, null);
    assert.equal(bad.applied.cpus, null);
    assert.equal(bad.notes.length, 2);
  });

  test('a cgroup controller the engine lacks: that limit is skipped, and said', () => {
    const noCpu = describeEngine('podman', 'podman', 'linux|8|16000000000|true|false|[memory pids]');
    const l = boxLimits(noCpu, { env: {} });
    assert.equal(l.applied.cpus, null);
    assert.equal(l.applied.memory, '4g');
    assert.match(l.notes.join(' '), /no cpu cgroup controller/);
  });

  test('memoryBytes', () => {
    assert.equal(memoryBytes('4g'), '4g');
    assert.equal(memoryBytes('512MB'), '512m');
    assert.equal(memoryBytes('0.5', 2 * 1073741824), '1024m');
    assert.equal(memoryBytes('0.5', null), null);
    assert.equal(memoryBytes('-1g'), null);
  });
});

describe('the interactive box (scripts/agent-box.mjs) carries them', () => {
  const base = {
    agent: 'claude', args: [], env: {}, cwd: '/work/proj', codingRepo: '/work/coding', home: '/home/u',
    platform: 'linux', exists: () => false, guardDir: '/home/u/.coding/guard',
  };

  test('docker: capabilities, no-new-privileges, the limits given', () => {
    const limits = boxLimits(describeEngine('docker', 'docker', 'Ubuntu|4|8000000000|[]'), { profile: 'interactive', env: {} });
    const s = boxRunArgs({ ...base, limits }).join(' ');
    assert.match(s, /--cap-drop ALL --cap-add CHOWN --cap-add SETUID --cap-add SETGID --cap-add DAC_READ_SEARCH --security-opt no-new-privileges --memory \d+m --memory-swap \d+m --pids-limit 4096/);
    assert.match(s, /--add-host host\.docker\.internal:host-gateway/, 'native docker on Linux, open network: host-gateway as before');
  });

  test('rootless podman: keep-id; the gate targets host.containers.internal', () => {
    const engine = describeEngine('podman', 'podman', PODMAN_ROOTLESS.info);
    assert.match(boxRunArgs({ ...base, engine }).join(' '), /--userns keep-id --user 0:0/);
    const gate = gateRunArgs({ name: 'b', agent: 'claude', ports: [1], network: 'n', engine });
    assert.deepEqual(gate.slice(gate.indexOf('--target'), gate.indexOf('--target') + 2), ['--target', 'host.containers.internal']);
    assert.ok(!gate.includes('--add-host'), 'rootless: podman\'s own host.containers.internal (pasta), no host-gateway');
    assert.ok(gate.join(' ').includes('--log-driver k8s-file'), 'the gate\'s ready line readable without journal access');
  });

  test('no engine given: Docker, desktop off Linux — what the argv was before', () => {
    const gate = gateRunArgs({ name: 'b', agent: 'claude', ports: [1], network: 'n', platform: 'darwin' });
    assert.ok(!gate.includes('--add-host'));
    assert.ok(gate.includes('host.docker.internal'));
  });
});

describe('rootless podman forwarders (lib/sealed-box/box.mjs)', () => {
  test('only this machine\'s own connections get through', async () => {
    const { isLocalAddress } = await import('../../lib/sealed-box/box.mjs');
    const nics = () => ({ eth0: [{ family: 'IPv4', address: '172.17.0.3' }], lo: [{ family: 'IPv4', address: '127.0.0.1' }] });
    assert.equal(isLocalAddress('172.17.0.3', nics), true, 'pasta connects from the host\'s own address');
    assert.equal(isLocalAddress('::ffff:172.17.0.3', nics), true);
    assert.equal(isLocalAddress('127.0.0.1', nics), true);
    assert.equal(isLocalAddress('172.17.0.9', nics), false, 'a neighbour on the LAN');
    assert.equal(isLocalAddress(undefined, nics), false);
  });
});
