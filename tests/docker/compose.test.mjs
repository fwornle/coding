/**
 * GPU passthrough and torch-build decision for the coding-services stack
 * (lib/docker/compose.mjs): Linux + NVIDIA driver + NVIDIA Container Toolkit,
 * CODING_GPU=auto|on|off, and the torch CUDA tag the driver supports.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildProxyEnv, buildsImages, ComposeConfigError, composeFileArgs, composeSetup, detectGpu, hasNvidiaRuntime,
  parseCudaVersion, torchMismatchWarning, torchTagFor,
} from '../../lib/docker/compose.mjs';

const SMI = '| NVIDIA-SMI 570.86.15   Driver Version: 570.86.15   CUDA Version: 12.8 |';
const RUNTIMES_WITH_NVIDIA = '{"io.containerd.runc.v2":{"path":"runc"},"nvidia":{"path":"nvidia-container-runtime"},"runc":{"path":"runc"}}';
const RUNTIMES_PLAIN = '{"io.containerd.runc.v2":{"path":"runc"},"runc":{"path":"runc"}}';

/** A fake host: which commands answer, and with what. */
function host({ smi = SMI, runtimes = RUNTIMES_WITH_NVIDIA, image = 'cpu' } = {}) {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'nvidia-smi') return smi === null ? { ok: false, stdout: '' } : { ok: true, stdout: smi };
    if (cmd === 'docker' && args[0] === 'info') return runtimes === null ? { ok: false, stdout: '' } : { ok: true, stdout: runtimes };
    if (cmd === 'docker' && args[0] === 'image') return image === null ? { ok: false, stdout: '' } : { ok: true, stdout: `${image}\n` };
    return { ok: false, stdout: '' };
  };
  return { run, calls };
}

describe('parsing', () => {
  test('driver CUDA version from nvidia-smi', () => {
    assert.equal(parseCudaVersion(SMI), '12.8');
    assert.equal(parseCudaVersion('no gpu here'), null);
  });
  test('newest torch CUDA tag the driver supports', () => {
    assert.equal(torchTagFor('13.1'), 'cu130');
    assert.equal(torchTagFor('12.9'), 'cu129');
    assert.equal(torchTagFor('12.8'), 'cu128');
    assert.equal(torchTagFor('12.7'), 'cu126');
    assert.equal(torchTagFor('12.4'), null, 'older than any current torch CUDA build');
    assert.equal(torchTagFor(null), null);
  });
  test('nvidia runtime in docker info', () => {
    assert.equal(hasNvidiaRuntime(RUNTIMES_WITH_NVIDIA), true);
    assert.equal(hasNvidiaRuntime(RUNTIMES_PLAIN), false);
    assert.equal(hasNvidiaRuntime('not json'), false);
  });
});

describe('detectGpu', () => {
  test('auto on Linux with driver and toolkit: GPU, torch from the driver', async () => {
    const d = await detectGpu({ platform: 'linux', env: {}, run: host().run });
    assert.equal(d.gpu, true);
    assert.equal(d.torchBackend, 'cu128');
  });
  test('auto off the Linux host: no GPU, CPU torch, and nothing probed', async () => {
    const h = host();
    for (const platform of ['darwin', 'win32']) {
      const d = await detectGpu({ platform, env: {}, run: h.run });
      assert.deepEqual([d.gpu, d.torchBackend], [false, 'cpu']);
      assert.match(d.reason, /Linux-only/);
    }
    assert.deepEqual(h.calls, []);
  });
  test('auto without a driver, or without the toolkit: no GPU', async () => {
    const noDriver = await detectGpu({ platform: 'linux', env: {}, run: host({ smi: null }).run });
    assert.deepEqual([noDriver.gpu, noDriver.torchBackend], [false, 'cpu']);
    const noToolkit = await detectGpu({ platform: 'linux', env: {}, run: host({ runtimes: RUNTIMES_PLAIN }).run });
    assert.deepEqual([noToolkit.gpu, noToolkit.torchBackend], [false, 'cpu']);
    assert.match(noToolkit.reason, /Container Toolkit/);
  });
  test('a driver too old for current torch CUDA builds: GPU passed, torch stays CPU', async () => {
    const d = await detectGpu({ platform: 'linux', env: {}, run: host({ smi: 'CUDA Version: 12.2' }).run });
    assert.deepEqual([d.gpu, d.torchBackend], [true, 'cpu']);
    assert.match(d.reason, /older than 12\.6/);
  });
  test('CODING_GPU=off never passes the GPU, even where it could', async () => {
    const h = host();
    const d = await detectGpu({ platform: 'linux', env: { CODING_GPU: 'off' }, run: h.run });
    assert.deepEqual([d.gpu, d.torchBackend], [false, 'cpu']);
    assert.deepEqual(h.calls, []);
  });
  test('CODING_GPU=on skips the runtime check but fails closed without Linux or a driver', async () => {
    const d = await detectGpu({ platform: 'linux', env: { CODING_GPU: 'on' }, run: host({ runtimes: RUNTIMES_PLAIN }).run });
    assert.deepEqual([d.gpu, d.torchBackend], [true, 'cu128']);
    await assert.rejects(detectGpu({ platform: 'darwin', env: { CODING_GPU: 'on' }, run: host().run }), ComposeConfigError);
    await assert.rejects(detectGpu({ platform: 'linux', env: { CODING_GPU: 'on' }, run: host({ smi: null }).run }), ComposeConfigError);
  });
  test('CODING_TORCH_BACKEND overrides the torch build; bad values fail closed', async () => {
    const d = await detectGpu({ platform: 'darwin', env: { CODING_TORCH_BACKEND: 'cu126' }, run: host().run });
    assert.deepEqual([d.gpu, d.torchBackend], [false, 'cu126']);
    await assert.rejects(detectGpu({ env: { CODING_TORCH_BACKEND: 'cu128; rm -rf /' }, run: host().run }), ComposeConfigError);
    await assert.rejects(detectGpu({ env: { CODING_GPU: 'maybe' }, run: host().run }), ComposeConfigError);
  });
});

describe('compose files and warnings', () => {
  test('the GPU file is added only when the GPU is passed through', () => {
    assert.deepEqual(composeFileArgs('/r', false), ['-f', '/r/docker/docker-compose.yml']);
    assert.deepEqual(composeFileArgs('/r', true), ['-f', '/r/docker/docker-compose.yml', '-f', '/r/docker/docker-compose.gpu.yml']);
  });
  test('composeSetup hands compose the torch build as CODING_TORCH_BACKEND', async () => {
    const s = await composeSetup('/r', { platform: 'linux', env: {}, run: host().run });
    assert.equal(s.fileArgs.length, 4);
    assert.deepEqual(s.env, { CODING_TORCH_BACKEND: 'cu128' });
  });
  test('warns when the image torch does not match, not when it does or there is no image', async () => {
    const want = { torchBackend: 'cu128', reason: 'x' };
    assert.match(await torchMismatchWarning(want, { run: host({ image: 'cpu' }).run }), /Rebuild/);
    assert.match(await torchMismatchWarning(want, { run: host({ image: '<no value>' }).run }), /torch 'cpu'/, 'an unlabelled image is CPU');
    assert.equal(await torchMismatchWarning(want, { run: host({ image: 'cu128' }).run }), null);
    assert.equal(await torchMismatchWarning(want, { run: host({ image: null }).run }), null);
  });
});

describe('build proxy', () => {
  const LOOP = { HTTP_PROXY: 'http://127.0.0.1:3128', https_proxy: 'http://user:pw@localhost:3128/', NO_PROXY: 'localhost' };
  test('Docker Desktop: a loopback proxy becomes host.docker.internal, case for case', () => {
    assert.deepEqual(buildProxyEnv(LOOP, { desktop: true }), {
      HTTP_PROXY: 'http://host.docker.internal:3128',
      https_proxy: 'http://user:pw@host.docker.internal:3128/',
    });
  });
  test('a native engine builds on the host network instead', () => {
    assert.deepEqual(buildProxyEnv(LOOP, { desktop: false }), { CODING_BUILD_NETWORK: 'host' });
  });
  test('a remote proxy, or none, is left alone', () => {
    assert.deepEqual(buildProxyEnv({ HTTP_PROXY: 'http://proxy.corp:8080' }, { desktop: true }), {});
    assert.deepEqual(buildProxyEnv({}, { desktop: false }), {});
  });
  test('only build and up --build build images', () => {
    assert.equal(buildsImages(['build', 'coding-services']), true);
    assert.equal(buildsImages(['up', '-d', '--build']), true);
    assert.equal(buildsImages(['up', '-d', 'coding-services']), false);
  });
});
