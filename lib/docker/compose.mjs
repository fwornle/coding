/**
 * How the coding-services stack is composed on this host: which compose files
 * and which PyTorch build. The ONE place that decides GPU passthrough, used by
 * every caller that builds or (re)creates the container — the launcher
 * (bin/coding-compose), install.sh, the updater and the guard's gated
 * `svc up`/`svc rebuild`. A caller that skipped it would silently recreate the
 * container without its GPU.
 *
 * GPU passthrough (docker/docker-compose.gpu.yml) is added when:
 *   - the host is Linux (WSL included): Docker Desktop on macOS has no GPU
 *     access, and Windows-native Docker is out of scope;
 *   - an NVIDIA driver answers (`nvidia-smi`);
 *   - Docker knows the NVIDIA Container Toolkit (`nvidia` in its runtimes).
 * CODING_GPU=auto (default) applies those checks; `off` never passes the GPU
 * through; `on` skips the runtime check (e.g. Docker Desktop's WSL backend,
 * which serves GPUs without listing an nvidia runtime) and fails when there
 * is no Linux host or no NVIDIA driver.
 *
 * The decision is made on the HOST, from the host's environment and devices.
 * The agent box has no Docker socket and reaches compose only through the
 * guard's signed-grant `svc up`/`svc rebuild`, which call this from the guard
 * daemon on the host — so an agent cannot switch the GPU on or off. The box
 * container itself never gets a GPU.
 *
 * The torch build follows: CODING_TORCH_BACKEND when set, else the newest
 * CUDA tag the driver supports when the GPU is passed through, else `cpu`.
 */

import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { SERVICES_IMAGE, describePrepared, prepareMounts } from './mounts.mjs';

export { SERVICES_IMAGE };

export const MAIN_COMPOSE_FILE = 'docker-compose.yml';
export const GPU_COMPOSE_FILE = 'docker-compose.gpu.yml';

/**
 * CUDA builds current PyTorch releases publish, newest first, as uv
 * --torch-backend tags with the minimum driver CUDA version each needs.
 * Older tags exist in uv but have no current torch wheels.
 */
export const TORCH_CUDA_TAGS = [
  { tag: 'cu130', major: 13, minor: 0 },
  { tag: 'cu129', major: 12, minor: 9 },
  { tag: 'cu128', major: 12, minor: 8 },
  { tag: 'cu126', major: 12, minor: 6 },
];

const GPU_MODES = new Set(['auto', 'on', 'off']);
const TORCH_BACKEND_RE = /^(cpu|cu\d{2,3}|rocm\d+(\.\d+)*|xpu)$/;

export class ComposeConfigError extends Error {}

/** "CUDA Version: 12.8" from `nvidia-smi` output → '12.8', else null. */
export function parseCudaVersion(nvidiaSmiOutput) {
  const m = /CUDA Version:\s*(\d+)\.(\d+)/.exec(String(nvidiaSmiOutput || ''));
  return m ? `${m[1]}.${m[2]}` : null;
}

/** Newest torch CUDA tag a driver supporting `cudaVersion` can run, else null. */
export function torchTagFor(cudaVersion) {
  const m = /^(\d+)\.(\d+)$/.exec(String(cudaVersion || ''));
  if (!m) return null;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  const fit = TORCH_CUDA_TAGS.find((t) => major > t.major || (major === t.major && minor >= t.minor));
  return fit ? fit.tag : null;
}

/** Whether `docker info --format '{{json .Runtimes}}'` lists the nvidia runtime. */
export function hasNvidiaRuntime(runtimesJson) {
  try {
    const runtimes = JSON.parse(String(runtimesJson || '').trim() || '{}');
    return !!runtimes && typeof runtimes === 'object' && Object.keys(runtimes).some((k) => k.toLowerCase() === 'nvidia');
  } catch {
    return false;
  }
}

/** Run a command; resolves { ok, stdout } and never rejects. */
export function runQuiet(cmd, args, { timeout = 10_000 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, encoding: 'utf8' }, (err, stdout) => {
      resolve({ ok: !err, stdout: stdout || '' });
    });
  });
}

/**
 * Decide GPU passthrough and the torch build for this host.
 * @returns {Promise<{ gpu: boolean, torchBackend: string, reason: string }>}
 * @throws {ComposeConfigError} on an invalid setting, or CODING_GPU=on where
 *   the host cannot do it (fail closed: this decides how a container starts).
 */
export async function detectGpu({ platform = process.platform, env = process.env, run = runQuiet } = {}) {
  const mode = String(env.CODING_GPU || 'auto').trim().toLowerCase();
  if (!GPU_MODES.has(mode)) throw new ComposeConfigError(`CODING_GPU must be auto, on or off (got '${env.CODING_GPU}')`);
  const forced = String(env.CODING_TORCH_BACKEND || '').trim();
  if (forced && !TORCH_BACKEND_RE.test(forced)) {
    throw new ComposeConfigError(`CODING_TORCH_BACKEND must be cpu, a CUDA tag such as cu128, rocm<version> or xpu (got '${forced}')`);
  }
  const result = (gpu, reason, cuda = null) => {
    if (forced) return { gpu, torchBackend: forced, reason: `${reason}; torch ${forced} (CODING_TORCH_BACKEND)` };
    if (!gpu) return { gpu, torchBackend: 'cpu', reason: `${reason}; torch cpu` };
    const tag = torchTagFor(cuda);
    if (tag) return { gpu, torchBackend: tag, reason: `${reason}; torch ${tag} (driver CUDA ${cuda})` };
    return {
      gpu,
      torchBackend: 'cpu',
      reason: `${reason}; torch cpu: driver CUDA ${cuda ?? 'unknown'} is older than ${TORCH_CUDA_TAGS.at(-1).major}.${TORCH_CUDA_TAGS.at(-1).minor}, which current torch CUDA builds need`,
    };
  };

  if (mode === 'off') return result(false, 'GPU passthrough off (CODING_GPU=off)');
  if (platform !== 'linux') {
    if (mode === 'on') throw new ComposeConfigError(`CODING_GPU=on needs a Linux host (this one is ${platform}); Docker on ${platform} cannot pass a GPU through`);
    return result(false, `GPU passthrough is Linux-only (this host: ${platform})`);
  }
  const smi = await run('nvidia-smi', []);
  if (!smi.ok) {
    if (mode === 'on') throw new ComposeConfigError('CODING_GPU=on, but nvidia-smi failed: no NVIDIA driver on this host');
    return result(false, 'no NVIDIA GPU (nvidia-smi failed or is missing)');
  }
  const cuda = parseCudaVersion(smi.stdout);
  if (mode === 'on') return result(true, 'GPU passthrough on (CODING_GPU=on)', cuda);
  const info = await run('docker', ['info', '--format', '{{json .Runtimes}}']);
  if (!info.ok || !hasNvidiaRuntime(info.stdout)) {
    return result(false, 'NVIDIA GPU found, but Docker lists no nvidia runtime (install the NVIDIA Container Toolkit, or set CODING_GPU=on for a Docker that serves GPUs without one)');
  }
  return result(true, 'GPU passthrough on (NVIDIA GPU and Container Toolkit found)', cuda);
}


/**
 * A warning when the image's torch build does not match the decision (the
 * `coding.torch-backend` label the Dockerfile sets), else null. The launcher
 * only runs `up`, never `build`, so a host that gained its GPU toolkit after
 * the image was built would get a GPU its CPU torch cannot use, silently.
 * An image without the label predates it and was built for CPU.
 */
export async function torchMismatchWarning(decision, { run = runQuiet } = {}) {
  const res = await run('docker', ['image', 'inspect', SERVICES_IMAGE, '--format', '{{index .Config.Labels "coding.torch-backend"}}']);
  if (!res.ok) return null; // no image yet: the next build uses the decision
  const raw = res.stdout.trim();
  const built = raw && raw !== '<no value>' ? raw : 'cpu';
  if (built === decision.torchBackend) return null;
  return `the coding-services image has torch '${built}', this host wants '${decision.torchBackend}' (${decision.reason}). `
    + 'Rebuild it: coding-compose build coding-services && coding-compose up -d coding-services';
}

/**
 * CODING_DATA_HOME and CODING_SCOPE, as `codingRepo`'s own bin/coding-data-home
 * resolves them (`--ensure` creates the root first, as the launcher does).
 *
 * docker-compose.yml refuses to interpolate without either (`:?`, see
 * tests/paths/compose-contract.test.mjs), so EVERY caller that creates a
 * container must state both. The launcher exports them itself; `coding update`
 * did not, so its final step (recreate coding-services onto the new release)
 * failed, and so did the switch back — the update rolled back every time.
 * Asked of the given tree's binary, so an update resolves them with the code
 * it is switching TO.
 */
export function resolveDataEnv(codingRepo, { timeout = 15_000 } = {}) {
  const bin = path.join(codingRepo, 'bin', 'coding-data-home');
  const ask = (args) => new Promise((resolve, reject) => {
    execFile(process.execPath, [bin, ...args], { timeout, encoding: 'utf8' }, (err, stdout) => {
      const out = (stdout || '').trim();
      if (err || !out) reject(new Error(`bin/coding-data-home ${args.join(' ')} failed${err ? `: ${err.message}` : ' (empty)'}`));
      else resolve(out);
    });
  });
  return Promise.all([ask(['--ensure']), ask(['--scope'])])
    .then(([dataHome, scope]) => ({ CODING_DATA_HOME: dataHome, CODING_SCOPE: scope }));
}

/** `-f` arguments for `docker compose`: the main file, plus the GPU file when passed through. */
export function composeFileArgs(codingRepo, gpu) {
  const dir = path.join(codingRepo, 'docker');
  const files = [path.join(dir, MAIN_COMPOSE_FILE), ...(gpu ? [path.join(dir, GPU_COMPOSE_FILE)] : [])];
  return files.flatMap((f) => ['-f', f]);
}

/**
 * Everything a compose caller needs: the `-f` arguments and the environment
 * additions (the build arg compose reads as CODING_TORCH_BACKEND).
 */
export async function composeSetup(codingRepo, opts = {}) {
  const decision = await detectGpu(opts);
  return {
    ...decision,
    fileArgs: composeFileArgs(codingRepo, decision.gpu),
    env: { CODING_TORCH_BACKEND: decision.torchBackend },
  };
}

const PROXY_VARS = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'];
const LOOPBACK_PROXY_RE = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/(?:[^@/]*@)?)(127\.0\.0\.1|localhost|\[::1\])([:/].*)?$/;

/**
 * Proxy environment for an image build (install.sh's _docker_build_proxy_env,
 * the same rule): docker-compose.yml passes HTTP(S)_PROXY into RUN steps, and
 * a proxy on the host's loopback (proxydetox / cntlm on 127.0.0.1:3128) is the
 * build container's OWN loopback there — npm then stalls ~10 min and dies with
 * "Exit handler never called!". Docker Desktop reaches the host as
 * host.docker.internal; a native engine has no such name in builds, so there
 * the build runs on the host network (CODING_BUILD_NETWORK=host) instead.
 * Returns only the variables to override.
 */
export function buildProxyEnv(env, { desktop }) {
  const out = {};
  let loopback = false;
  for (const name of PROXY_VARS) {
    const m = LOOPBACK_PROXY_RE.exec(String(env[name] || ''));
    if (!m) continue;
    loopback = true;
    if (desktop) out[name] = `${m[1]}host.docker.internal${m[3] ?? ''}`;
  }
  if (loopback && !desktop) out.CODING_BUILD_NETWORK = 'host';
  return out;
}

/** Whether compose will create containers, so their bind sources must be ready first. */
export function createsContainers(argv) {
  return ['up', 'create', 'run'].some((verb) => argv.includes(verb));
}

/** Whether compose will build images: `build`, or `up --build`. */
export function buildsImages(argv) {
  return argv.includes('build') || argv.includes('--build');
}

const USAGE = `usage: coding-compose [--explain] <docker compose arguments…>

Runs \`docker compose\` on coding's compose files, adding GPU passthrough on a
Linux host with an NVIDIA GPU (lib/docker/compose.mjs).
  --explain   print the decision and the compose files, run nothing
  --prepare   create/seed every bind-mount source (lib/docker/mounts.mjs) and
              exit; exits 1 when something is left to fix. \`up\`, \`create\`
              and \`run\` do this first on their own.
Environment: CODING_GPU=auto|on|off (default auto), CODING_TORCH_BACKEND=<tag>`;

/** CLI entry (bin/coding-compose). Returns the exit code. */
export async function main(argv = process.argv.slice(2), { codingRepo, env = process.env } = {}) {
  const repo = codingRepo || env.CODING_REPO || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    process.stdout.write(`${USAGE}\n`);
    return argv.length === 0 ? 2 : 0;
  }
  let setup;
  try {
    setup = await composeSetup(repo, { env });
  } catch (err) {
    if (err instanceof ComposeConfigError) {
      process.stderr.write(`coding-compose: ${err.message}\n`);
      return 2;
    }
    throw err;
  }
  if (argv[0] === '--explain') {
    process.stdout.write(`${setup.reason}\ncompose files: ${setup.fileArgs.filter((a) => a !== '-f').join(' ')}\n`);
    const warning = await torchMismatchWarning(setup);
    if (warning) process.stdout.write(`warning: ${warning}\n`);
    return 0;
  }
  // Run outside the launcher (by hand, or by an agent's `svc`), the two
  // variables compose requires are not exported: resolve what is missing,
  // first of all — preparing the mounts reads the compose file too.
  let dataEnv = {};
  if (!env.CODING_DATA_HOME || !env.CODING_SCOPE) {
    try {
      const resolved = await resolveDataEnv(repo);
      dataEnv = Object.fromEntries(Object.entries(resolved).filter(([k]) => !env[k]));
    } catch (err) {
      process.stderr.write(`coding-compose: ${err.message}\n`);
    }
  }
  // Creating a container: make every bind source exist, owned by the user,
  // before the engine does it its own way (root-owned on Linux/WSL, or not at
  // all under a read-only parent). Never blocks: `up` reports its own errors.
  if (argv[0] === '--prepare' || createsContainers(argv)) {
    const composeEnv = { ...env, ...dataEnv, CODING_REPO: repo, ...setup.env };
    const result = await prepareMounts({ fileArgs: setup.fileArgs, codingRepo: repo, env: composeEnv });
    for (const line of describePrepared(result)) process.stderr.write(`coding-compose: ${line}\n`);
    if (argv[0] === '--prepare') return result.warnings.length ? 1 : 0;
  }
  // Starting a container: say so when its image's torch cannot use the GPU it gets.
  if (argv.includes('up')) {
    const warning = await torchMismatchWarning(setup);
    if (warning) process.stderr.write(`coding-compose: warning: ${warning}\n`);
  }
  let proxyEnv = {};
  if (buildsImages(argv)) {
    const os = await runQuiet('docker', ['info', '--format', '{{.OperatingSystem}}']);
    proxyEnv = buildProxyEnv(env, { desktop: os.ok && os.stdout.includes('Docker Desktop') });
  }
  return new Promise((resolve) => {
    const child = spawn('docker', ['compose', ...setup.fileArgs, ...argv], {
      env: { ...env, ...dataEnv, CODING_REPO: repo, ...setup.env, ...proxyEnv },
      stdio: 'inherit',
    });
    child.on('error', (err) => {
      process.stderr.write(`coding-compose: cannot run docker: ${err.message}\n`);
      resolve(127);
    });
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  });
}
