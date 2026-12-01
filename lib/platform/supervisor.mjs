/**
 * The coding supervisor: runs coding's host daemons where Linux has no user
 * service manager — WSL without `systemd=true`, and a login that nothing
 * started a `systemd --user` for.
 *
 * Before this existed such a machine got NO host daemons at all: install.sh
 * printed "enable systemd" and moved on, so obs-api, the guard, the health
 * coordinator and the transcript capture never ran, and every feature built on
 * them looked broken.
 *
 * It is deliberately not a service manager of its own design. It reads the
 * SAME unit files systemd would (systemd/<id>.service and .timer, rendered by
 * scripts/lib/systemd-unit.sh) and honours the handful of directives those
 * files use:
 *
 *   [Service] Type=simple|oneshot, WorkingDirectory, Environment (repeatable),
 *             ExecStart, Restart=always|on-failure|no, RestartSec,
 *             StandardOutput/StandardError=append:<file>
 *   [Timer]   OnActiveSec, OnUnitActiveSec
 *
 * so a daemon behaves the same under either, and enabling systemd later is a
 * re-run of install.sh, which moves every daemon over (remove() here, enable
 * there).
 *
 * Layout, under ~/.coding/supervisor (CODING_HOME honoured):
 *   units/<id>.service, units/<id>.timer   rendered units
 *   state.json     { disabled: [ids], restart: {id: seq} }  — what the CLI asks
 *   status.json    { pid, updatedAt, daemons: {id: {state, pid, since, runs, lastExit}} }
 *   supervisor.pid one live supervisor at a time (O_EXCL)
 *   supervisor.log the supervisor's own log
 *
 * What it cannot do: start itself at boot. Nothing on such a machine runs at
 * boot. `ensure` is called by install.sh and by every `coding` launch, so the
 * daemons come back with the first agent session after a WSL restart.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
/** The CLI the client side starts the supervisor with. */
export const SUPERVISOR_CLI = path.resolve(path.dirname(SELF), '..', '..', 'scripts', 'coding-supervisor.mjs');

/** ~/.coding/supervisor, with the same CODING_HOME seam as lib/scope/resolve.cjs. */
export function supervisorDir({ env = process.env, home } = {}) {
  return path.join(home || env.CODING_HOME || os.homedir(), '.coding', 'supervisor');
}

export const paths = (dir) => ({
  dir,
  units: path.join(dir, 'units'),
  state: path.join(dir, 'state.json'),
  status: path.join(dir, 'status.json'),
  pid: path.join(dir, 'supervisor.pid'),
  log: path.join(dir, 'supervisor.log'),
});

// ── unit files ─────────────────────────────────────────────────────────────

/** Parse a unit file into { Section: { Key: [values] } } — every key repeatable. */
export function parseUnit(text) {
  const out = {};
  let section = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) { section = sec[1]; out[section] ??= {}; continue; }
    const eq = line.indexOf('=');
    if (!section || eq < 0) continue;
    const key = line.slice(0, eq).trim();
    (out[section][key] ??= []).push(line.slice(eq + 1).trim());
  }
  return out;
}

const last = (unit, section, key) => unit?.[section]?.[key]?.at(-1);

/**
 * Split an ExecStart line into argv the way systemd does: whitespace between
 * words, "double" quotes with backslash escapes, 'single' quotes literal, and
 * `$$` for a literal `$` (the units write `"$$@"` to hand `$@` to sh -c).
 */
export function splitExec(line) {
  const argv = [];
  let word = null;
  let i = 0;
  const push = (c) => { word = (word ?? '') + c; };
  while (i < line.length) {
    const c = line[i];
    if (c === '$' && line[i + 1] === '$') { push('$'); i += 2; continue; }
    if (/\s/.test(c)) { if (word !== null) { argv.push(word); word = null; } i++; continue; }
    if (c === '"' || c === "'") {
      const q = c;
      word ??= '';
      i++;
      while (i < line.length && line[i] !== q) {
        if (q === '"' && line[i] === '\\' && i + 1 < line.length) { word += line[i + 1]; i += 2; continue; }
        if (line[i] === '$' && line[i + 1] === '$') { word += '$'; i += 2; continue; }
        word += line[i++];
      }
      if (i >= line.length) throw new Error(`unterminated ${q} in ExecStart: ${line}`);
      i++;
      continue;
    }
    if (c === '\\' && i + 1 < line.length) { push(line[i + 1]); i += 2; continue; }
    push(c);
    i++;
  }
  if (word !== null) argv.push(word);
  // ExecStart prefixes (-, @, +, !, :) are not used by coding's units; refuse
  // rather than run a mangled command.
  if (argv[0] && /^[-@+!:]/.test(argv[0])) throw new Error(`ExecStart prefix not supported: ${argv[0]}`);
  return argv;
}

/** systemd time span → ms: "30", "30s", "5min", "1h", "250ms", "1h 30min". */
export function parseSpan(value, fallbackMs = 0) {
  if (value === undefined || value === '') return fallbackMs;
  const units = { ms: 1, s: 1000, sec: 1000, m: 60000, min: 60000, h: 3600000, hr: 3600000, d: 86400000 };
  let total = 0;
  let matched = false;
  for (const m of String(value).matchAll(/(\d+(?:\.\d+)?)\s*([a-z]*)/gi)) {
    const unit = (m[2] || 's').toLowerCase();
    if (!(unit in units)) throw new Error(`time span unit not supported: ${value}`);
    total += Number(m[1]) * units[unit];
    matched = true;
  }
  return matched ? total : fallbackMs;
}

/** Environment=A=1 "B=two words" → {A:'1', B:'two words'}. */
function parseEnvironment(values = []) {
  const env = {};
  for (const v of values) {
    for (const assignment of splitExec(v)) {
      const eq = assignment.indexOf('=');
      if (eq > 0) env[assignment.slice(0, eq)] = assignment.slice(eq + 1);
    }
  }
  return env;
}

/** One daemon's spec from its rendered .service (and optional .timer). */
export function daemonSpec(id, serviceText, timerText) {
  const svc = parseUnit(serviceText);
  const exec = last(svc, 'Service', 'ExecStart');
  if (!exec) throw new Error(`${id}: no ExecStart`);
  const spec = {
    id,
    type: last(svc, 'Service', 'Type') || 'simple',
    argv: splitExec(exec),
    cwd: last(svc, 'Service', 'WorkingDirectory'),
    env: parseEnvironment(svc.Service?.Environment),
    restart: last(svc, 'Service', 'Restart') || 'no',
    // systemd's default RestartSec is 100ms; a floor of 1s keeps a crash loop
    // from pinning a CPU.
    restartMs: Math.max(1000, parseSpan(last(svc, 'Service', 'RestartSec'), 100)),
    stdout: last(svc, 'Service', 'StandardOutput'),
    stderr: last(svc, 'Service', 'StandardError'),
    timer: null,
  };
  if (timerText) {
    const tmr = parseUnit(timerText);
    spec.timer = {
      firstMs: parseSpan(last(tmr, 'Timer', 'OnActiveSec'), 0),
      everyMs: parseSpan(last(tmr, 'Timer', 'OnUnitActiveSec'), 0),
    };
    if (!spec.timer.everyMs) throw new Error(`${id}: timer without OnUnitActiveSec`);
  }
  return spec;
}

/** Every daemon whose unit is installed in `unitsDir`. */
export function loadSpecs(unitsDir, { log = () => {} } = {}) {
  const specs = new Map();
  let files = [];
  try { files = fs.readdirSync(unitsDir); } catch { return specs; }
  for (const f of files.filter((x) => x.endsWith('.service')).sort()) {
    const id = f.slice(0, -'.service'.length);
    try {
      const timerFile = path.join(unitsDir, `${id}.timer`);
      specs.set(id, daemonSpec(id,
        fs.readFileSync(path.join(unitsDir, f), 'utf8'),
        fs.existsSync(timerFile) ? fs.readFileSync(timerFile, 'utf8') : undefined));
    } catch (err) {
      log(`${id}: unit not usable — ${err.message}`);
    }
  }
  return specs;
}

// ── state (what the user asked for) ────────────────────────────────────────

export function readState(p) {
  try {
    const s = JSON.parse(fs.readFileSync(p.state, 'utf8'));
    return { disabled: Array.isArray(s.disabled) ? s.disabled : [], restart: s.restart && typeof s.restart === 'object' ? s.restart : {} };
  } catch {
    return { disabled: [], restart: {} };
  }
}

function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

export const writeState = (p, state) => writeJson(p.state, state);

export function readStatus(p) {
  try { return JSON.parse(fs.readFileSync(p.status, 'utf8')); } catch { return null; }
}

/** The pid of the live supervisor, or null (a stale pid file is not one). */
export function livePid(p, { isAlive = pidAlive } = {}) {
  let pid;
  try { pid = Number(fs.readFileSync(p.pid, 'utf8').trim()); } catch { return null; }
  return Number.isInteger(pid) && pid > 0 && isAlive(pid) ? pid : null;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); } catch (err) { if (err.code !== 'EPERM') return false; }
  // A recycled pid belongs to something else; /proc says what (Linux only).
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    return cmd.includes('coding-supervisor');
  } catch {
    return true;
  }
}

// ── the supervisor process ─────────────────────────────────────────────────

/** Open a StandardOutput= target as a file descriptor, or 'ignore'. */
function openOutput(target, cwd) {
  if (!target || target === 'inherit' || target === 'journal') return 'ignore';
  const m = /^(append|file|truncate):(.+)$/.exec(target);
  if (!m) return 'ignore';
  const file = path.resolve(cwd || '/', m[2]);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return fs.openSync(file, m[1] === 'append' ? 'a' : 'w');
}

/** The environment a user manager hands a unit: little, plus the unit's own. */
export function unitEnv(spec, base = process.env) {
  const keep = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR',
    'XDG_RUNTIME_DIR', 'CODING_HOME', 'WSL_DISTRO_NAME', 'WSL_INTEROP'];
  const env = {};
  for (const k of keep) if (base[k] !== undefined) env[k] = base[k];
  env.PATH = '/usr/local/bin:/usr/bin:/bin';
  return { ...env, ...spec.env };
}

export class Supervisor {
  /**
   * @param {{dir: string, spawnImpl?: Function, log?: (msg: string) => void,
   *          timers?: {setTimeout: Function, clearTimeout: Function}, now?: () => number}} opts
   */
  constructor({ dir, spawnImpl = spawn, log = () => {}, timers = globalThis, now = Date.now }) {
    this.p = paths(dir);
    this.spawnImpl = spawnImpl;
    this.log = log;
    this.timers = timers;
    this.now = now;
    /** id → { spec, child, timer, state, since, runs, lastExit, wanted } */
    this.daemons = new Map();
    this.restartSeen = null;
    this.stopping = false;
  }

  /** Bring the running set in line with the installed units and state.json. */
  reload() {
    const specs = loadSpecs(this.p.units, { log: this.log });
    const state = readState(this.p);
    const disabled = new Set(state.disabled);

    for (const [id, d] of this.daemons) {
      const spec = specs.get(id);
      if (!spec || disabled.has(id)) { this.stopDaemon(id, spec ? 'disabled' : 'removed'); this.daemons.delete(id); continue; }
      if (JSON.stringify(spec) !== JSON.stringify(d.spec)) {
        this.log(`${id}: unit changed — restarting`);
        this.stopDaemon(id, 'unit changed');
        this.daemons.delete(id);
      }
    }
    for (const [id, spec] of specs) {
      if (disabled.has(id) || this.daemons.has(id)) continue;
      this.daemons.set(id, { spec, child: null, timer: null, state: 'starting', since: this.now(), runs: 0, lastExit: null, wanted: true });
      this.begin(id);
    }
    // Restart requests are counters. The first reload takes the counters as
    // they stand (requests from before this supervisor started are moot: it
    // just started everything); after that, any change is a request.
    const first = this.restartSeen === null;
    if (first) this.restartSeen = {};
    for (const [id, seq] of Object.entries(state.restart)) {
      if (first) { this.restartSeen[id] = seq; continue; }
      if (seq !== (this.restartSeen[id] ?? 0)) {
        this.restartSeen[id] = seq;
        if (this.daemons.has(id)) this.restartDaemon(id);
      }
    }
    this.writeStatus();
  }

  begin(id) {
    const d = this.daemons.get(id);
    if (d.spec.timer) this.schedule(id, d.spec.timer.firstMs);
    else this.launch(id);
  }

  schedule(id, ms) {
    const d = this.daemons.get(id);
    if (!d) return;
    d.state = 'scheduled';
    d.nextRun = this.now() + ms;
    d.timer = this.timers.setTimeout(() => {
      d.timer = null;
      if (!d.wanted || this.stopping) return;
      // OnUnitActiveSec counts from the last activation, so the next run is
      // booked when this one starts. A run still going at the next tick is
      // skipped, as systemd does for a oneshot that is still activating.
      this.schedule(id, d.spec.timer.everyMs);
      if (!d.child) this.launch(id);
    }, ms);
    this.writeStatus();
  }

  launch(id) {
    const d = this.daemons.get(id);
    if (!d || d.child) return;
    const { spec } = d;
    let out = 'ignore';
    let err = 'ignore';
    try {
      out = openOutput(spec.stdout, spec.cwd);
      err = spec.stderr === spec.stdout ? out : openOutput(spec.stderr, spec.cwd);
    } catch (e) {
      this.log(`${id}: cannot open its log — ${e.message}`);
    }
    let child;
    try {
      child = this.spawnImpl(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd, env: unitEnv(spec), stdio: ['ignore', out, err], detached: true,
      });
    } catch (e) {
      child = null;
      this.log(`${id}: spawn failed — ${e.message}`);
    } finally {
      for (const fd of new Set([out, err])) if (typeof fd === 'number') { try { fs.closeSync(fd); } catch { /* closed */ } }
    }
    if (!child) { this.exited(id, null, 127); return; }
    d.child = child;
    d.runs += 1;
    d.state = 'running';
    d.since = this.now();
    d.pid = child.pid;
    child.on('error', (e) => { this.log(`${id}: ${e.message}`); this.exited(id, child, 127); });
    child.on('exit', (code, signal) => this.exited(id, child, code ?? (signal ? 128 : 1)));
    this.log(`${id}: started (pid ${child.pid})`);
    this.writeStatus();
  }

  exited(id, child, code) {
    const d = this.daemons.get(id);
    if (!d || (child && d.child !== child)) return;
    d.child = null;
    d.pid = null;
    d.lastExit = code;
    if (!d.wanted || this.stopping) return;
    if (d.spec.timer) {
      d.state = 'scheduled';
      if (code !== 0) this.log(`${id}: run exited ${code}`);
    } else if (d.spec.restart === 'always' || (d.spec.restart === 'on-failure' && code !== 0)) {
      d.state = 'restarting';
      this.log(`${id}: exited ${code} — restarting in ${d.spec.restartMs / 1000}s`);
      d.timer = this.timers.setTimeout(() => { d.timer = null; if (d.wanted && !this.stopping) this.launch(id); }, d.spec.restartMs);
    } else {
      d.state = code === 0 ? 'exited' : 'failed';
      this.log(`${id}: exited ${code}`);
    }
    this.writeStatus();
  }

  stopDaemon(id, why) {
    const d = this.daemons.get(id);
    if (!d) return;
    d.wanted = false;
    if (d.timer) { this.timers.clearTimeout(d.timer); d.timer = null; }
    if (d.child) {
      this.log(`${id}: stopping (${why})`);
      killTree(d.child);
      d.child = null;
    }
    d.state = 'stopped';
  }

  restartDaemon(id) {
    const d = this.daemons.get(id);
    this.stopDaemon(id, 'restart requested');
    this.daemons.set(id, { ...d, child: null, timer: null, wanted: true, state: 'starting' });
    this.begin(id);
  }

  shutdown() {
    this.stopping = true;
    for (const id of this.daemons.keys()) this.stopDaemon(id, 'supervisor stopping');
    this.writeStatus();
  }

  snapshot() {
    const daemons = {};
    for (const [id, d] of this.daemons) {
      daemons[id] = { state: d.state, pid: d.pid ?? null, since: d.since, runs: d.runs, lastExit: d.lastExit,
        ...(d.spec.timer ? { everySec: d.spec.timer.everyMs / 1000, nextRun: d.nextRun ?? null } : {}) };
    }
    return { pid: process.pid, updatedAt: this.now(), daemons };
  }

  writeStatus() {
    try { writeJson(this.p.status, this.snapshot()); } catch (e) { this.log(`status not written: ${e.message}`); }
  }
}

/** SIGTERM the daemon's process group (detached:true made it a leader), SIGKILL after 10s. */
function killTree(child) {
  const signal = (sig) => {
    try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } }
  };
  signal('SIGTERM');
  const t = setTimeout(() => signal('SIGKILL'), 10_000);
  t.unref?.();
  child.once?.('exit', () => clearTimeout(t));
}

// ── client side: what the CLI and lib/features/daemons.mjs call ────────────

/** Take the single-instance lock. Returns false when another supervisor holds it. */
export function acquirePidFile(p, { isAlive = pidAlive } = {}) {
  fs.mkdirSync(p.dir, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(p.pid, String(process.pid), { flag: 'wx' });
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (livePid(p, { isAlive })) return false;
      try { fs.unlinkSync(p.pid); } catch { /* raced */ }
    }
  }
  return false;
}

/** Start the supervisor in the background unless one is running. Returns its pid. */
export async function ensureRunning(p, { spawnImpl = spawn, node = process.execPath, waitMs = 3000 } = {}) {
  const pid = livePid(p);
  if (pid) return { pid, started: false };
  fs.mkdirSync(p.dir, { recursive: true });
  const log = fs.openSync(p.log, 'a');
  const child = spawnImpl(node, [SUPERVISOR_CLI, 'run'], { detached: true, stdio: ['ignore', log, log], env: process.env });
  fs.closeSync(log);
  child.unref?.();
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const now = livePid(p);
    if (now) return { pid: now, started: true };
    await new Promise((r) => setTimeout(r, 100));
  }
  return { pid: null, started: false };
}

/** Tell the live supervisor to re-read state.json and the units. */
export function signalReload(p) {
  const pid = livePid(p);
  if (!pid) return false;
  try { process.kill(pid, 'SIGHUP'); return true; } catch { return false; }
}

export function setEnabled(p, ids, enabled) {
  const state = readState(p);
  const disabled = new Set(state.disabled);
  for (const id of ids) (enabled ? disabled.delete(id) : disabled.add(id));
  writeState(p, { ...state, disabled: [...disabled].sort() });
}

export function requestRestart(p, id) {
  const state = readState(p);
  writeState(p, { ...state, restart: { ...state.restart, [id]: (state.restart[id] ?? 0) + 1 } });
}

export const isInstalledHere = (p, id) => fs.existsSync(path.join(p.units, `${id}.service`));

/** Ids the supervisor reports as up: running, restarting, or a timer between runs. */
export function runningIds(p) {
  if (!livePid(p)) return new Set();
  const status = readStatus(p);
  const disabled = new Set(readState(p).disabled);
  const out = new Set();
  for (const [id, d] of Object.entries(status?.daemons ?? {})) {
    if (!disabled.has(id) && ['running', 'restarting', 'scheduled', 'starting'].includes(d.state)) out.add(id);
  }
  return out;
}
