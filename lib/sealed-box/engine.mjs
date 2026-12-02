// lib/sealed-box/engine.mjs — the container engine the agent box runs on: Docker or Podman.
//
// Both speak the same CLI for everything the box does (run, network, inspect, logs, volume,
// build). What differs is decided here, once:
//
//   - which binary (CODING_CONTAINER_ENGINE=docker|podman, default: docker if it answers,
//     else podman). A `docker` that is really podman (the podman-docker shim) counts as podman;
//   - how a container reaches the host's 127.0.0.1: Docker Desktop, Rancher Desktop, OrbStack
//     and a podman machine (macOS, Windows) answer a host name with the host's loopback; a
//     native engine does not, and the gate's ports are forwarded (box.mjs engineReach);
//   - rootless Podman maps the container's users into the user's subordinate ids, so the
//     files the agent writes on the mounted workspace would belong to a stranger: the box runs
//     with --userns=keep-id (your uid is your uid inside) and starts as root of that namespace
//     only for the entrypoint;
//   - which cgroup controllers a limit can use (rootless Podman without delegation has no cpu).
//
// Hardening and limits are the same on both: the box gets no capability beyond the three the
// entrypoint needs to hand the home over and drop to your user (and DAC_READ_SEARCH to see
// into a home that is already yours), no-new-privileges, a process cap, and — for a sealed
// box, where runs are compared — a fixed CPU and memory share.

import { spawnSync } from 'node:child_process';

const PROBE_TIMEOUT_MS = 15_000;

/** What the entrypoint needs as root: chown the home, setpriv to the user (uid, gid, groups). */
export const BOX_CAPS = ['CHOWN', 'SETUID', 'SETGID', 'DAC_READ_SEARCH'];

const cache = new Map();

/**
 * The container engine to use.
 * @returns {{ ok: boolean, reason?: string, bin: string, kind: 'docker'|'podman', rootless: boolean,
 *   remote: boolean, os: string, ncpu: number|null, memTotal: number|null, controllers: Set<string>|null,
 *   hostName: string }}
 *   Never null: when nothing answers, a docker engine with ok:false and the reason, so the
 *   caller's argv and messages still name a binary.
 */
export function containerEngine({ env = process.env, run = spawnSync } = {}) {
  const choice = String(env.CODING_CONTAINER_ENGINE || 'auto').trim().toLowerCase();
  const key = run === spawnSync ? choice : null; // injected runners (tests) are never cached
  if (key && cache.has(key)) return cache.get(key);
  if (choice !== 'auto' && choice !== 'docker' && choice !== 'podman') {
    return { ...probeless('docker'), reason: `CODING_CONTAINER_ENGINE=${choice}: use docker, podman or auto` };
  }
  const candidates = choice === 'auto' ? ['docker', 'podman'] : [choice];
  const failures = [];
  let found = null;
  for (const bin of candidates) {
    const e = probe(bin, run);
    if (e.ok) { found = e; break; }
    failures.push(`${bin}: ${e.reason}`);
  }
  const result = found || { ...probeless(candidates[0]), reason: failures.join('; ') };
  if (key && result.ok) cache.set(key, result);
  return result;
}

/** Forget the detected engine (a test, or after the user started one). */
export function resetContainerEngine() { cache.clear(); }

function probeless(bin) {
  return { ok: false, bin, kind: bin === 'podman' ? 'podman' : 'docker', rootless: false, remote: false, os: '', ncpu: null, memTotal: null, controllers: null, hostName: 'host.docker.internal' };
}

function probe(bin, run) {
  const ver = run(bin, ['--version'], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
  if (ver.error || ver.status !== 0) {
    return { ...probeless(bin), reason: `not installed (${(ver.error?.message || ver.stderr || '').trim().split('\n')[0]})` };
  }
  const kind = /podman/i.test(`${ver.stdout || ''}`) ? 'podman' : 'docker';
  const format = kind === 'podman'
    ? '{{.Host.OS}}|{{.Host.CPUs}}|{{.Host.MemTotal}}|{{.Host.Security.Rootless}}|{{.Host.ServiceIsRemote}}|{{.Host.CgroupControllers}}|{{.Host.CgroupManager}}'
    : '{{.OperatingSystem}}|{{.NCPU}}|{{.MemTotal}}|{{json .SecurityOptions}}';
  const info = run(bin, ['info', '--format', format], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
  if (info.error || info.status !== 0) {
    return { ...probeless(bin), kind, reason: `not running (${(info.error?.message || info.stderr || info.stdout || '').trim().split('\n')[0]})` };
  }
  return describeEngine(bin, kind, `${info.stdout || ''}`.trim());
}

/** Parse the probe's one line. Exported for tests. */
export function describeEngine(bin, kind, line) {
  const f = line.split('|');
  const num = (s) => (Number.isFinite(Number(s)) && Number(s) > 0 ? Number(s) : null);
  if (kind === 'podman') {
    const listed = /\[(.*)\]/.exec(f[5] || '');
    const rootless = f[3] === 'true';
    // Rootless podman sets a limit only through systemd's delegation: under the cgroupfs
    // manager it lists the controllers it sees but can create no cgroup to apply them in.
    const delegated = !(rootless && f[6] === 'cgroupfs');
    return {
      ok: true, bin, kind, os: f[0] || '', ncpu: num(f[1]), memTotal: num(f[2]),
      rootless, remote: f[4] === 'true',
      controllers: !delegated ? new Set() : listed ? new Set(listed[1].split(/\s+/).filter(Boolean)) : null,
      // podman adds host.containers.internal to every container's /etc/hosts
      hostName: 'host.containers.internal',
    };
  }
  return {
    ok: true, bin, kind, os: f[0] || '', ncpu: num(f[1]), memTotal: num(f[2]),
    rootless: /name=rootless/.test(f[3] || ''), remote: false, controllers: null,
    hostName: 'host.docker.internal',
  };
}

/**
 * Does the engine answer its host name with the host's loopback? A desktop engine does
 * (Docker Desktop, Rancher Desktop, OrbStack, a podman machine); a native one does not.
 */
export function engineIsDesktop(engine) {
  if (engine.kind === 'podman') return engine.remote;
  return /Docker Desktop|Rancher Desktop|OrbStack/i.test(engine.os || '');
}

/**
 * How the gate container (on the engine's default network) reaches the host. A desktop
 * engine resolves its host name itself; a native one maps it to the bridge's gateway, where
 * box.mjs's forwarders listen.
 */
export function gateHostArgs(engine) {
  if (engineIsDesktop(engine)) return [];
  // rootless podman: its own host.containers.internal (pasta's alias for the host) is the way
  if (engine.kind === 'podman' && engine.rootless) return [];
  return ['--add-host', `${engine.hostName}:host-gateway`];
}

/**
 * The flags every box (agent) container runs with, whatever it is for: capabilities, no new
 * privileges, the user namespace on rootless Podman.
 */
export function boxSecurityArgs(engine) {
  const argv = ['--cap-drop', 'ALL'];
  for (const c of BOX_CAPS) argv.push('--cap-add', c);
  argv.push('--security-opt', 'no-new-privileges');
  // keep-id: your uid is your uid inside, so the workspace keeps its owner; the entrypoint
  // still starts as root (of the namespace only) to hand over the home and drop to you.
  if (engine.kind === 'podman' && engine.rootless) argv.push('--userns', 'keep-id', '--user', '0:0');
  // The box's hostname is its guard session (scripts/agent-box.mjs): its own UTS namespace,
  // even where containers.conf shares the host's (utsns = "host"), which refuses --hostname.
  if (engine.kind === 'podman') argv.push('--uts', 'private');
  return argv;
}

/**
 * The gate's flags: nobody, read-only, no capabilities, a small process cap. On podman also a
 * file log: the gate says it is ready in its log, and podman's default driver is often
 * journald, which `podman logs` cannot read back for a rootless user without journal access
 * (or at all where no journal runs) — the box would wait for a gate that is long up.
 */
export function gateSecurityArgs(engine = null) {
  const argv = ['--user', '65534:65534', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'];
  if (!engine?.controllers || engine.controllers.has('pids')) argv.push('--pids-limit', '256');
  if (engine?.kind === 'podman') argv.push('--log-driver', 'k8s-file');
  return argv;
}

/**
 * Defaults per kind of box. `sealed`: a trial that is measured — a fixed CPU and memory
 * share, so cells compare and one cell cannot starve the rest. `interactive`: your own
 * session — only a memory ceiling below the engine's total, so a runaway agent cannot take
 * down the services sharing the engine (coding-services runs in the same VM).
 */
const DEFAULTS = {
  sealed: { cpus: 2, memory: '4g', pids: 4096 },
  interactive: { cpus: null, memory: 0.75, pids: 4096 },
};

/**
 * CPU, memory and process limits. CODING_BOX_CPUS / CODING_BOX_MEMORY / CODING_BOX_PIDS
 * override (a number of CPUs; bytes with k/m/g, or a fraction of the engine's memory such as
 * 0.5; a process count); `off` lifts one. A limit the engine cannot apply (CPUs beyond what
 * it has; a cgroup controller rootless Podman was not delegated) is clamped or skipped, and
 * said so in `notes`.
 * @returns {{ args: string[], applied: {cpus:number|null, memory:string|null, pids:number|null}, notes: string[] }}
 */
export function boxLimits(engine, { profile = 'sealed', env = process.env } = {}) {
  const d = DEFAULTS[profile] || DEFAULTS.sealed;
  const notes = [];
  const pick = (name, dflt) => {
    const raw = env[name];
    if (raw === undefined || raw === '') return dflt;
    if (/^(off|none|0)$/i.test(String(raw).trim())) return null;
    return String(raw).trim();
  };
  const can = (controller) => !engine.controllers || engine.controllers.has(controller);

  let cpus = pick('CODING_BOX_CPUS', d.cpus);
  if (cpus !== null) {
    cpus = Number(cpus);
    if (!Number.isFinite(cpus) || cpus <= 0) { notes.push(`CODING_BOX_CPUS=${env.CODING_BOX_CPUS}: not a number of CPUs — no CPU limit`); cpus = null; }
    else if (engine.ncpu && cpus > engine.ncpu) { notes.push(`${cpus} CPUs asked, the engine has ${engine.ncpu}: limited to ${engine.ncpu}`); cpus = engine.ncpu; }
    if (cpus !== null && !can('cpu')) { notes.push(`no CPU limit: ${engine.kind} has no cpu cgroup controller here (rootless without systemd delegation)`); cpus = null; }
  }

  let memory = pick('CODING_BOX_MEMORY', d.memory);
  if (memory !== null) {
    memory = memoryBytes(memory, engine.memTotal);
    if (memory === null) notes.push(`CODING_BOX_MEMORY=${env.CODING_BOX_MEMORY ?? d.memory}: not a size (or a fraction without a known engine total) — no memory limit`);
    else if (!can('memory')) { notes.push(`no memory limit: ${engine.kind} has no memory cgroup controller here`); memory = null; }
  }

  let pids = pick('CODING_BOX_PIDS', d.pids);
  if (pids !== null) {
    pids = Number(pids);
    if (!Number.isInteger(pids) || pids <= 0) { notes.push(`CODING_BOX_PIDS=${env.CODING_BOX_PIDS}: not a process count — no process limit`); pids = null; }
    else if (!can('pids')) { notes.push(`no process limit: ${engine.kind} has no pids cgroup controller here`); pids = null; }
  }

  const args = [];
  if (cpus !== null) args.push('--cpus', String(cpus));
  if (memory !== null) args.push('--memory', memory, '--memory-swap', memory); // no swap beyond it
  if (pids !== null) args.push('--pids-limit', String(pids));
  return { args, applied: { cpus, memory, pids }, notes };
}

/**
 * A memory size for --memory: "4g"/"512m"/"1073741824" as given (normalised to lower case),
 * a fraction (0 < f < 1) of the engine's total in whole MiB. null if neither.
 */
export function memoryBytes(value, total) {
  const s = String(value).trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(s) && Number(s) > 0 && Number(s) < 1) {
    if (!total) return null;
    return `${Math.floor((total * Number(s)) / 1048576)}m`;
  }
  if (/^\d+[kmg]?b?$/.test(s) && parseInt(s, 10) > 0) return s.replace(/b$/, '');
  return null;
}
