// lib/glass/ab-cli.mjs — `glass ab`: run an A/B experiment, list them, report one.
//
//   glass ab run --agent pi|opencode|claude|copilot --variant <label>=<provider>/<model> (twice or more)
//                --prompt "…" | --prompt-file <f>  [--repeats N] [--check "<cmd>"] [--repo <dir>]
//                [--label <name>] [--timeout <s>] [--check-timeout <s>] [--seed N] [--keep]
//                [--before-trial "<cmd>"] [--before-trial-timeout <s>] [--agent-arg <arg>]…
//                [--exclude <glob>]… [--leak-term <text>]… [--leak-file <file>]… [--confine]
//   glass ab list [--json]
//   glass ab report [<id>|latest] [--json|--csv]
//
// A trial: a fresh copy of the repository (its uncommitted and untracked changes
// included), a glass session of its own (tagged with the experiment, variant and
// trial), the --before-trial hook if any (a failing one fails the trial before
// the agent starts), the agent run non-interactively in that copy with its output
// kept, then the check, also in the copy. Its exit code is the trial's pass or fail.
// The copy is removed afterwards unless --keep.
//
// Keeping the answer out (ab-leak.mjs, ab-confine.mjs): --exclude removes paths from
// every copy; --leak-term/--leak-file name what must not reach the model, which
// makes the copy history-free, refuses a run whose copy still contains it, and scans
// every model call of every trial (a hit marks the trial contaminated, outside the
// pass rate); --confine runs the agent in the platform's file-system sandbox. Every
// trial's agent gets PWD pinned to its copy and git stopped at the copy's edge.
//
// The daemon measures every call as for `glass <agent>`; the report joins the
// experiment file to the token DB by task id, through the daemon (GET /api/ab/<id>),
// so the CLI and the UI's A/B page read one computation.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

import { glassHome, glassPaths, glassPort } from './home.mjs';
import { closeSession, openSession } from './client.mjs';
import { sessionEnv } from './wiring.mjs';
import { opencodeConfig, piProviders, sessionRelays, copilotEnterprise } from './coexist.mjs';
import { hostPort, openDoor, sessionHeaders, throughDoor, tunnelHosts } from './ab-door.mjs';
import { proxyEnvOf } from './egress.mjs';
import { cmdLine } from './spawn.mjs';
import { WINDOW, buildLeakSpec, describeHits, removeExcluded, scanTree } from './ab-leak.mjs';
import { confineSupport, confinedCommand } from './ab-confine.mjs';
import { BOX_HOME_VOLUME, BOX_IMAGE, boxSupport, boxedCommand, boxedShell, describeBoxEngine, returnLogin, stageHostConfig, startBoxNet, takeLogin } from '../sealed-box/box.mjs';
import {
  AB_AGENTS, agentArgs, experimentId, formatReport, parseVariant, reportCsv, runExperiment, saveExperiment, schedule,
  seededRandom, trialDir,
} from './ab.mjs';

const HELP = `glass ab — the same agent and prompt on two or more models, measured side by side

  glass ab run --agent pi --variant base=local-llama/Qwen/Qwen3.5-4B --variant tuned=cluster/my-adapter \\
               --prompt "Fix the failing test in cart.py" --check "python -m pytest -q" --repeats 3
  glass ab list [--json]                       experiments, newest first
  glass ab report [<id>|latest] [--json|--csv] the comparison (also: glass ui → A/B)

run options
  --agent <a>          ${AB_AGENTS.join(' | ')}
  --variant <l>=<p>/<m> label = provider/model as the agent names them (claude, copilot: label=model);
                       give it once per variant, at least twice
  --prompt <text>      the task (or --prompt-file <file>)
  --repeats <n>        rounds; each round runs every variant once, in a random order (default 1)
  --check <cmd>        run in the trial's copy after the agent; exit 0 = pass. Without it there
                       is no pass rate: glass has no judge of its own
  --repo <dir>         the repository each trial copies (default: here), uncommitted changes included
  --label <name>       a name for the experiment
  --timeout <s>        per agent run (default 1800); --check-timeout <s> per check (default 600)
  --seed <n>           the order's random seed (default: random, recorded)
  --before-trial <cmd> run before every trial, in the trial's copy, through the system shell, with
                       GLASS_AB_EXPERIMENT, GLASS_AB_VARIANT (label), GLASS_AB_TRIAL (number) and
                       GLASS_AB_MODEL (provider/model) set — e.g. to put a server on the variant's
                       weights. Non-zero exit or timeout fails the trial: no agent, no check
  --before-trial-timeout <s>  per hook run (default 60)
  --keep               keep each trial's copy (default: removed after its check)
  --agent-arg <arg>    one more argument for the agent (repeatable)

keeping the answer out of the trial
  --exclude <glob>     remove matching paths from every copy (repeatable; ** spans directories,
                       a pattern without / matches a name at any depth)
  --leak-term <text>   text the model must not be sent: a class name from the answer, the
                       answer file's name (repeatable)
  --leak-file <file>   a file whose content must not reach the model, e.g. the answer key
                       (repeatable; matched by ${WINDOW}-word passages, minus those in the prompt)
                       With either: copies have no git history, a copy that still contains
                       the leak refuses the run, and every model call of every trial is
                       scanned; a trial whose model was sent the leak counts as contaminated
                       and stays out of the pass rate
  --confine            run the agent in a file-system sandbox (macOS: sandbox-exec; Linux:
                       bubblewrap): it sees its copy, its own installation and state (without
                       its session history) and the system's directories, nothing else of
                       the machine. Where no sandbox can run (Windows; containers without
                       user namespaces) the agent runs unconfined, with a warning: the scan
                       of --leak-term/--leak-file is what holds on every platform
  --box                run the agent in a container instead: coding's agent box (coding box
                       build), the same on macOS, Windows and Linux. It sees its copy and a
                       fresh home with its login only — no history — on a network whose only
                       way out is glass. Needs Docker; claude and copilot need a login made
                       inside the box once (coding --<agent> --box). Refused where it cannot run.
                       The --check runs in a box of its own too: the agent may have changed
                       what it starts
  --box-allow <host>   with --box: one more host (host or host:port) the agent may connect to
                       (repeatable). Without it: glass's model hosts, the agent's login hosts
                       and the providers in its config. What was refused is listed per trial
  --check-on-host      with --box: run the --check on this machine instead, for one that needs
                       tools the box image lacks. It runs files the agent changed, as you
  --box-image <image>  the box image (default ${BOX_IMAGE})
  --box-home <volume>  the volume the agents' logins are copied from (default ${BOX_HOME_VOLUME})`;

function parseArgs(argv) {
  const a = { variants: [], agentArgs: [], exclude: [], leakTerms: [], leakFiles: [], boxAllow: [], flags: new Set() };
  const lists = { '--variant': 'variants', '--agent-arg': 'agentArgs', '--exclude': 'exclude', '--leak-term': 'leakTerms', '--leak-file': 'leakFiles', '--box-allow': 'boxAllow' };
  const value = ['--agent', '--prompt', '--prompt-file', '--repeats', '--check', '--repo', '--label', '--timeout', '--check-timeout', '--seed',
    '--before-trial', '--before-trial-timeout', '--box-image', '--box-home'];
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (lists[k]) {
      if (argv[i + 1] === undefined) throw new Error(`${k} needs a value`);
      a[lists[k]].push(argv[++i]);
    } else if (value.includes(k)) {
      if (argv[i + 1] === undefined) throw new Error(`${k} needs a value`);
      a[k.slice(2)] = argv[++i];
    } else if (k.startsWith('--')) a.flags.add(k);
    else (a.positional ||= []).push(k);
  }
  return a;
}

const positiveInt = (raw, name, fallback) => {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer`);
  return n;
};

/** The experiment a `glass ab run` command line describes (validated; throws a usage error). */
export function experimentFromArgs(argv, { cwd = process.cwd(), now = new Date(), random = Math.random } = {}) {
  const a = parseArgs(argv);
  if (!AB_AGENTS.includes(a.agent)) throw new Error(`--agent must be one of ${AB_AGENTS.join(', ')}`);
  const variants = a.variants.map((v) => parseVariant(v, a.agent));
  if (variants.length < 2) throw new Error('give --variant at least twice');
  const labels = new Set(variants.map((v) => v.label));
  if (labels.size !== variants.length) throw new Error('each --variant needs its own label');
  const prompt = a['prompt-file'] ? fs.readFileSync(path.resolve(cwd, a['prompt-file']), 'utf8').trim() : a.prompt;
  if (!prompt) throw new Error('--prompt (or --prompt-file) is required');
  const repo = path.resolve(cwd, a.repo || '.');
  if (!fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) throw new Error(`--repo ${repo} is not a directory`);
  const repeats = positiveInt(a.repeats, '--repeats', 1);
  const seed = a.seed === undefined ? Math.floor(random() * 2 ** 31) : Number(a.seed);
  if (!Number.isInteger(seed)) throw new Error('--seed must be an integer');
  const leakFiles = a.leakFiles.map((f) => path.resolve(cwd, f));
  // The spec is hashes only; the terms themselves are not kept anywhere the agent could read.
  const leakSpec = a.leakTerms.length || leakFiles.length ? buildLeakSpec({ terms: a.leakTerms, files: leakFiles, prompt }) : null;
  const exp = {
    id: experimentId(now), label: a.label || '', agent: a.agent, prompt, check: a.check || null, repo,
    repeats, seed, timeout_s: positiveInt(a.timeout, '--timeout', 1800), check_timeout_s: positiveInt(a['check-timeout'], '--check-timeout', 600),
    before_trial: a['before-trial'] || null, before_trial_timeout_s: positiveInt(a['before-trial-timeout'], '--before-trial-timeout', 60),
    keep: a.flags.has('--keep'), agent_args: a.agentArgs,
    exclude: a.exclude, confine: a.flags.has('--confine'),
    box: a.flags.has('--box') || a['box-image'] || a['box-home'] ? { image: a['box-image'] || BOX_IMAGE, volume: a['box-home'] || BOX_HOME_VOLUME, ...(a.flags.has('--check-on-host') ? { check_on_host: true } : {}), ...(a.boxAllow.length ? { allow: a.boxAllow } : {}) } : null,
    leak: leakSpec ? { terms: leakSpec.terms.length, files: leakFiles } : null,
    variants, plan: schedule(variants, repeats, seededRandom(seed)), trials: [],
    status: 'planned', pid: process.pid, created_at: now.toISOString(), finished_at: null,
  };
  if (a.flags.has('--check-on-host') && !exp.box) throw new Error('--check-on-host goes with --box; without it the check runs on this machine anyway');
  if (a.boxAllow.length && !exp.box) throw new Error('--box-allow goes with --box');
  for (const h of a.boxAllow) if (!hostPort(h)) throw new Error(`--box-allow ${h}: give a host name, or host:port`);
  if (exp.box && exp.confine) throw new Error('--box and --confine are two ways to confine the agent: give one');
  // Not part of the saved experiment (JSON.stringify skips it): runCmd writes it next to it.
  if (leakSpec) Object.defineProperty(exp, 'leakSpec', { value: leakSpec, enumerable: false });
  return exp;
}

// ── the working copy ──

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  return r.status === 0 ? r.stdout : null;
}
const zlist = (s) => (s || '').split('\0').filter(Boolean);

/**
 * A copy of `repo` at `dest` as the user has it now: for a git checkout, a clone
 * at HEAD (sharing the objects, so it is quick) with every path that differs
 * from HEAD — staged, unstaged, deleted — and every untracked, not ignored file
 * laid over it. Ignored files (node_modules, .venv, build output) are not
 * copied. Anything else: a plain recursive copy.
 * @returns {string} the directory the agent starts in (the repo's place in the copy)
 */
export function prepareWorkspace(repo, dest, { exclude = [], history = true, standalone = false } = {}) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const top = git(['rev-parse', '--show-toplevel'], repo)?.trim();
  if (!top) {
    fs.cpSync(repo, dest, { recursive: true, verbatimSymlinks: true });
    removeExcluded(dest, exclude);
    return dest;
  }
  const head = git(['rev-parse', '--verify', '-q', 'HEAD'], top)?.trim();
  if (git(['clone', '--quiet', '--shared', '--no-checkout', top, dest], top) === null) throw new Error(`git clone of ${top} failed`);
  if (head) {
    const branch = git(['symbolic-ref', '--short', '-q', 'HEAD'], top)?.trim();
    const ok = branch ? git(['checkout', '--quiet', '-B', branch, head], dest) : git(['checkout', '--quiet', '--detach', head], dest);
    if (ok === null) throw new Error(`checkout of ${head} in the copy failed`);
  }
  const changed = head ? zlist(git(['diff', '--name-only', '--no-renames', '-z', 'HEAD'], top)) : zlist(git(['ls-files', '-z'], top));
  const untracked = zlist(git(['ls-files', '-z', '--others', '--exclude-standard'], top));
  for (const rel of new Set([...changed, ...untracked])) {
    const from = path.join(top, rel);
    const to = path.join(dest, rel);
    if (fs.existsSync(from) || isLink(from)) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true, force: true });
    } else {
      fs.rmSync(to, { force: true, recursive: true });
    }
  }
  removeExcluded(dest, exclude);
  if (!history) withoutHistory(dest);
  else if (standalone) ownObjects(dest);
  // git names the top by its real path (/private/var/… on macOS for /var/…), and on
  // Windows by its long name where the temp dir may arrive as 8.3 (RUNNER~1). Only the
  // native realpath expands short names; the JS one leaves them, and the relative
  // path then climbs out of the copy back into the original.
  return path.join(dest, path.relative(fs.realpathSync.native(top), fs.realpathSync.native(repo)));
}

/**
 * Replace a copy's repository by a new one with a single commit of its files: no
 * history to `git show` an excluded file from, no objects shared with the original,
 * no remote pointing back at it.
 */
function withoutHistory(dest) {
  fs.rmSync(path.join(dest, '.git'), { recursive: true, force: true });
  const id = ['-c', 'user.name=glass ab', '-c', 'user.email=glass-ab@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];
  if (git(['init', '--quiet'], dest) === null || git([...id, 'add', '--all'], dest) === null
    || git([...id, 'commit', '--quiet', '--no-verify', '--allow-empty', '-m', 'glass ab trial copy'], dest) === null) {
    throw new Error(`the trial copy's history could not be replaced in ${dest}`);
  }
}

/** A shared clone borrows the original's objects by path; a container sees no such path. */
function ownObjects(dest) {
  const alternates = path.join(dest, '.git', 'objects', 'info', 'alternates');
  if (!fs.existsSync(alternates)) return;
  if (git(['repack', '-a', '-d', '-q'], dest) === null) throw new Error(`the trial copy's objects could not be made its own in ${dest}`);
  fs.rmSync(alternates, { force: true });
}

function isLink(p) {
  try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
}

// ── running a command, its output to a file ──

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    return;
  }
  try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ }
  setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, 5000).unref();
}

/**
 * Run `bin args` (or, with `shell`, the command line `bin`) in `cwd`, stdout and
 * stderr to `logFile`, no stdin. Its own process group, so a timeout or Ctrl-C
 * stops what it started too.
 * @returns {Promise<{ exit: number|null, wall_ms: number, timed_out: boolean, aborted: boolean, error?: string }>}
 */
export function runCaptured(bin, args, { cwd, env, logFile, timeoutMs, signal = null, shell = false }) {
  return new Promise((resolve) => {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const fd = fs.openSync(logFile, 'a');
    const win = process.platform === 'win32';
    const t0 = Date.now();
    let child;
    try {
      child = shell || win
        ? spawn(shell ? bin : cmdLine(bin, args, env), { cwd, env, stdio: ['ignore', fd, fd], shell: true, detached: !win, windowsHide: true })
        : spawn(bin, args, { cwd, env, stdio: ['ignore', fd, fd], detached: true });
    } catch (err) {
      fs.closeSync(fd);
      resolve({ exit: null, wall_ms: 0, timed_out: false, aborted: false, error: `could not start ${bin}: ${err.message}` });
      return;
    }
    let timedOut = false;
    let aborted = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    const onAbort = () => { aborted = true; killTree(child); };
    signal?.addEventListener('abort', onAbort, { once: true });
    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { fs.closeSync(fd); } catch { /* closed */ }
      resolve({ wall_ms: Date.now() - t0, timed_out: timedOut, aborted, ...r });
    };
    child.on('error', (err) => done({ exit: null, error: `could not start ${bin}: ${err.message}` }));
    child.on('exit', (code, sig) => done({ exit: code ?? (sig ? 128 + (sig === 'SIGKILL' ? 9 : 15) : 1) }));
  });
}

// ── the per-trial hook ──

/** What the --before-trial command sees: which experiment, variant and trial it prepares. */
export function beforeTrialEnv(baseEnv, exp, trial, variant) {
  return {
    ...baseEnv,
    GLASS_AB_EXPERIMENT: exp.id,
    GLASS_AB_VARIANT: variant.label,
    GLASS_AB_TRIAL: String(trial.n),
    GLASS_AB_MODEL: `${variant.provider ? `${variant.provider}/` : ''}${variant.model}`,
  };
}

/**
 * Run the experiment's --before-trial command for one trial, like the check:
 * through the system shell, in the trial's copy, its output in before.log.
 * @returns {Promise<null | { record: object, failure: string|null }>} null without
 *   a hook; else the record for the trial and, when it failed, the reason.
 */
export async function runBeforeTrial(exp, trial, variant, { cwd, dir, baseEnv, signal = null, run = runCaptured }) {
  if (!exp.before_trial) return null;
  const timeoutS = exp.before_trial_timeout_s || 60;
  const h = await run(exp.before_trial, [], {
    cwd, env: beforeTrialEnv(baseEnv, exp, trial, variant), logFile: path.join(dir, 'before.log'),
    timeoutMs: timeoutS * 1000, signal, shell: true,
  });
  const record = { exit: h.exit, wall_ms: h.wall_ms, timed_out: h.timed_out, ...(h.error ? { error: h.error } : {}) };
  const failure = h.aborted ? 'aborted'
    : h.error ? `before-trial failed (${h.error})`
      : h.timed_out ? `before-trial timed out after ${timeoutS} s`
        : h.exit !== 0 ? `before-trial failed (exit ${h.exit})` : null;
  return { record, failure };
}

// ── one trial, for real ──

/** How a trial's copy is made: excluded paths out, and no history when anything is kept out. */
/** "; podman, 2 CPUs, 4g, 4096 processes" — the box's engine and limits for the run's header. */
export function boxLimitText(runtime) {
  if (!runtime) return '';
  const l = runtime.limits || {};
  const parts = [runtime.engine + (runtime.rootless ? ' rootless' : '')];
  if (l.cpus) parts.push(`${l.cpus} CPUs`);
  if (l.memory) parts.push(l.memory);
  if (l.pids) parts.push(`${l.pids} processes`);
  return `; ${parts.join(', ')}`;
}

export function copyOptions(exp) {
  const exclude = exp.exclude || [];
  return { exclude, history: !exclude.length && !exp.leak, standalone: Boolean(exp.box) };
}

/**
 * What every trial's processes get: PWD is the copy (an inherited PWD names the
 * directory glass ab was started in, and an agent that trusts it works there), and
 * git stops at the trial's directory instead of finding a repository above it.
 */
export function trialEnv(cwd, dir) {
  return { PWD: cwd, GIT_CEILING_DIRECTORIES: dir };
}

/**
 * The trial runner `runExperiment` calls: everything here has a side effect —
 * the copy, the session, the agent, the check. `run` (runCaptured) is
 * injectable so the orchestration can be tested with a stand-in agent.
 */
export function createTrialRunner({
  port, home, bin, baseEnv, project, piExtension, signal, run = runCaptured, log = () => {}, leakPath = null, confine = null, box = null,
  docker = (args) => spawnSync(box?.support?.engine?.bin || 'docker', args, { stdio: 'ignore', timeout: 60_000 }),
  spawnBox = spawnSync,
}) {
  const data = glassPaths(home).data;
  return async function runTrial(trial, variant, exp, progress = () => {}) {
    const dir = trialDir(data, exp.id, trial);
    const work = path.join(dir, 'work');
    try {
      progress('copying');
      return await runIn(prepareWorkspace(exp.repo, work, copyOptions(exp)), dir, trial, variant, exp, progress);
    } finally {
      if (!exp.keep) fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  };

  async function runIn(cwd, dir, trial, variant, exp, progress) {
    // The hook before the session opens: a trial it fails has no agent run to measure.
    if (exp.before_trial) progress('before-trial');
    const hook = await runBeforeTrial(exp, trial, variant, { cwd, dir, baseEnv, signal, run });
    if (hook) {
      log(`  before-trial ${hook.failure || 'ok'} in ${(hook.record.wall_ms / 1000).toFixed(1)} s`);
      if (hook.failure) {
        return { task_id: null, wall_ms: null, agent_exit: null, timed_out: false, error: hook.failure, before_trial: hook.record, check: null };
      }
    }
    const relays = sessionRelays(exp.agent, { env: baseEnv, cwd, port, intercept: true });
    let reason = '';
    const session = await openSession(port, {
      agent: exp.agent, intercept: true, cwd, project, pid: process.pid, relays, proxyEnv: proxyEnvOf(baseEnv),
      ab: { experiment: exp.id, variant: variant.label, trial: trial.n },
      ...(leakPath ? { leak: leakPath } : {}),
    }, (why) => { reason = why; });
    if (!session) throw new Error(`the glass daemon on 127.0.0.1:${port} did not open a session: ${reason}`);
    const { env } = sessionEnv(exp.agent, baseEnv, {
      port, taskId: session.taskId, token: session.token, caPath: session.caPath, project, intercept: true, relays,
    });
    Object.assign(env, trialEnv(cwd, dir));
    delete env.OLDPWD;
    let args = agentArgs(exp.agent, variant, exp.prompt, exp.agent_args);
    if (env.GLASS_PI_RELAYS) args = ['-e', piExtension, ...args];
    let command = { bin, args, env };
    if (confine) {
      const tmp = path.join(dir, 'tmp');
      fs.mkdirSync(tmp, { recursive: true });
      command = confinedCommand({
        tool: confine.tool, agent: exp.agent, bin, args, env, work: path.join(dir, 'work'), tmp, home: baseEnv.HOME || undefined,
        // what the session's environment names: the CA (or its bundle), the pi relay
        // extension, a config file the user points the agent at
        read: [session.caPath, env.NODE_EXTRA_CA_CERTS, env.GLASS_PI_RELAYS ? piExtension : null, env.OPENCODE_CONFIG, env.COPILOT_PROVIDERS_CONFIG]
          .filter((p) => typeof p === 'string' && path.isAbsolute(p)),
      });
    }
    let boxName = null;
    let login = null;
    if (box) {
      // a container instead: its own copy of the host config, the trial copy mounted
      boxName = `glass-ab-${exp.id}-${trial.n}`;
      const staged = stageHostConfig(exp.agent, { env, home: baseEnv.HOME || baseEnv.USERPROFILE || os.homedir(), dir });
      try {
        login = takeLogin({ agent: exp.agent, box: box.support, dir, name: boxName, run: spawnBox });
      } catch (err) {
        await closeSession(port, session.token);
        throw err;
      }
      // the box reaches the door, not the daemon: this trial's model calls and logins only
      const homeDir = baseEnv.HOME || baseEnv.USERPROFILE || os.homedir();
      const providers = exp.agent === 'opencode' ? Object.values(opencodeConfig(baseEnv, homeDir, cwd).providers).map((q) => q?.options?.baseURL)
        : exp.agent === 'pi' ? Object.values(piProviders(baseEnv, homeDir)).map((q) => q?.baseUrl) : [];
      box.door.open({
        agent: exp.agent, token: session.token, relays: Object.keys(relays), headers: sessionHeaders(env.ANTHROPIC_CUSTOM_HEADERS),
        tunnels: tunnelHosts(exp.agent, {
          env: baseEnv, providerUrls: providers.filter((u) => typeof u === 'string'), enterprise: copilotEnterprise(exp.agent, baseEnv, homeDir), allow: exp.box?.allow || [],
        }),
      });
      command = boxedCommand({
        login, agent: exp.agent, args, env: throughDoor(env, baseEnv, port, box.door.port), baseEnv, work: path.join(dir, 'work'), cwd, dir, box: box.support, net: box.net, name: boxName,
        read: [session.caPath].filter((p) => typeof p === 'string' && path.isAbsolute(p)),
        argFiles: env.GLASS_PI_RELAYS && piExtension ? [piExtension] : [],
        piDir: staged.piDir,
      });
    }
    let agent;
    let span = null;
    progress('agent', { task_id: session.taskId });
    try {
      agent = await run(command.bin, command.args, { cwd, env: command.env, logFile: path.join(dir, 'agent.log'), timeoutMs: exp.timeout_s * 1000, signal });
    } finally {
      // stopping the docker client does not stop its container: a timed-out agent would run on
      if (boxName) {
        docker(['rm', '-f', boxName]);
        const refused = box.door.shut();
        if (refused.length) log(`  refused in the box: ${refused.slice(0, 5).join('; ')}${refused.length > 5 ? `; and ${refused.length - 5} more` : ''} (a host the task needs: --box-allow)`);
        try { returnLogin({ agent: exp.agent, box: box.support, login, name: boxName, run: spawnBox }); } catch { /* the volume keeps the login it has */ }
      }
      span = await closeSession(port, session.token);
    }
    const leak = leakPath ? span?.meta?.leak || { contaminated: null, hits: [], error: 'the daemon returned no leak verdict' } : null;
    const result = {
      task_id: session.taskId, wall_ms: agent.wall_ms, agent_exit: agent.exit, timed_out: agent.timed_out,
      ...(agent.error ? { error: agent.error } : agent.aborted ? { error: 'aborted' } : {}),
      check: null,
      ...(hook ? { before_trial: hook.record } : {}),
      ...(leak ? { leak } : {}),
    };
    log(`  agent ${agent.error ? agent.error : agent.timed_out ? `timed out after ${exp.timeout_s} s` : `exit ${agent.exit}`} in ${(agent.wall_ms / 1000).toFixed(1)} s · ${session.taskId}`);
    if (leak) {
      log(leak.contaminated ? `  leak: CONTAMINATED — the model was sent ${describeHits(leak.hits.filter((h) => !h.weak))}; this trial stays out of the pass rate`
        : leak.contaminated === false ? `  leak: clean (${leak.requests} model call(s) scanned${leak.unscanned ? `, ${leak.unscanned} unreadable` : ''}${leak.hits.length ? `; weak: ${describeHits(leak.hits)}` : ''})`
          : `  leak: no verdict (${leak.error})`);
    }
    if (exp.check && !agent.aborted) {
      progress('check');
      const opts = { cwd, logFile: path.join(dir, 'check.log'), timeoutMs: exp.check_timeout_s * 1000, signal };
      let c;
      if (box && !exp.box?.check_on_host) {
        const name = `${boxName}-check`;
        const cmd = boxedShell({ command: exp.check, env: trialEnv(cwd, dir), baseEnv, work: path.join(dir, 'work'), cwd, box: box.support, name });
        try { c = await run(cmd.bin, cmd.args, { ...opts, env: cmd.env }); } finally { docker(['rm', '-f', name]); }
        if (c.exit === 127) log('  check: a command was not found in the box image — see check.log; --check-on-host runs it on this machine');
      } else {
        c = await run(exp.check, [], { ...opts, env: { ...baseEnv, ...trialEnv(cwd, dir) }, shell: true });
      }
      result.check = { exit: c.exit, passed: c.exit === 0 && !c.timed_out, wall_ms: c.wall_ms, timed_out: c.timed_out, ...(c.error ? { error: c.error } : {}) };
      log(`  check ${result.check.passed ? 'pass' : c.timed_out ? 'timed out' : `fail (exit ${c.exit})`}`);
    }
    return result;
  }
}

/**
 * What --confine does where it runs. Confinement is the extra layer; the scan of every model
 * call is what holds on every platform. So where no sandbox can run, the experiment goes on
 * unconfined, records why, and the warning says what still protects it.
 */
export function confinePlan(exp, support) {
  if (support.ok) return { confine: support, warning: null };
  exp.confine = false;
  exp.confine_unavailable = support.reason;
  return {
    confine: null,
    warning: `glass ab: --confine: no file-system sandbox here (${support.reason}); the agent runs unconfined. `
      + (exp.leakSpec ? 'Every model call is still scanned, and a trial whose model was sent the leak stays out of the pass rate.'
        : 'Name what must not reach the model with --leak-term/--leak-file to have every model call scanned.'),
  };
}

// ── the command ──

async function api(port, route) {
  const r = await fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(15_000) });
  const j = await r.json().catch(() => null);
  if (r.status === 404 && /no route/.test(j?.error || '')) throw new Error('the running glass daemon has no A/B reads — glass stop, then try again');
  if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`);
  return j;
}

/**
 * @param {string[]} argv
 * @param {object} deps  from cli.mjs: out, err, daemonFor, agentBin, whichBin, projectOf, piExtension
 */
export async function abCmd(argv, deps) {
  const { out, err } = deps;
  const [sub, ...rest] = argv;
  const home = glassHome();
  const port = glassPort();
  try {
    if (sub === 'run') return await runCmd(rest, { ...deps, home, port });
    if (sub === 'list' || sub === 'report') {
      if (!(await deps.daemonFor({ home, port, env: { ...process.env } }))) {
        err(`glass: daemon not reachable on 127.0.0.1:${port}`);
        return 1;
      }
      if (sub === 'list') {
        const { experiments } = await api(port, '/api/ab');
        if (rest.includes('--json')) { out(JSON.stringify(experiments, null, 2)); return 0; }
        if (!experiments.length) { out('no experiments yet — glass ab run …'); return 0; }
        for (const e of experiments) {
          out(`${e.id}  ${e.status.padEnd(11)} ${e.agent.padEnd(8)} ${e.trials}/${e.planned} trials  ${e.variants.map((v) => v.label).join(' vs ')}${e.label ? `  · ${e.label}` : ''}`);
        }
        return 0;
      }
      let id = rest.find((x) => !x.startsWith('--')) || 'latest';
      if (id === 'latest') {
        const { experiments } = await api(port, '/api/ab');
        if (!experiments.length) { err('glass ab report: no experiments yet'); return 1; }
        id = experiments[0].id;
      }
      const { report } = await api(port, `/api/ab/${encodeURIComponent(id)}`);
      if (rest.includes('--json')) out(JSON.stringify(report, null, 2));
      else if (rest.includes('--csv')) out(reportCsv(report));
      else out(formatReport(report));
      return 0;
    }
    out(HELP);
    return sub === undefined || sub === 'help' || sub === '--help' ? 0 : 2;
  } catch (e) {
    err(`glass ab: ${e.message}`);
    return 2;
  }
}

async function runCmd(argv, { out, err, home, port, daemonFor, agentBin, whichBin, projectOf, piExtension }) {
  const exp = experimentFromArgs(argv);
  // In the box the agent is the image's; on the host, the one on PATH.
  const bin = exp.box ? exp.agent : whichBin(agentBin(exp.agent));
  if (!bin) throw new Error(`${exp.agent} is not on PATH (or GLASS_${exp.agent.toUpperCase()}_BIN)`);
  const baseEnv = { ...process.env };
  delete baseEnv.OLDPWD;
  const { confine, warning } = exp.confine ? confinePlan(exp, confineSupport({ env: baseEnv })) : { confine: null };
  if (warning) err(warning);
  let boxSup = null;
  if (exp.box) {
    // Unlike --confine, --box names a setup (Docker, the image, a login in the box): where
    // it is missing that is a step to take, not a platform's limit — so the run waits for it.
    boxSup = boxSupport({ agent: exp.agent, image: exp.box.image, volume: exp.box.volume });
    if (!boxSup.ok) {
      err(`glass ab: --box cannot run: ${boxSup.reason}`);
      return 2;
    }
    if (!boxSup.volume) exp.box.volume = null;
    // the engine and the limits every trial runs under, on the record: compare like with like
    const runtime = describeBoxEngine(boxSup);
    if (runtime) exp.box.runtime = runtime;
    for (const note of boxSup.limits?.notes || []) err(`glass ab: --box: ${note}`);
  }
  // Unmeasured trials would compare nothing: no daemon, no experiment.
  if (!(await daemonFor({ home, port, env: baseEnv }))) {
    err(`glass: daemon not reachable on 127.0.0.1:${port} — an A/B run needs it (log: ${path.join(glassPaths(home).logs, 'daemon.log')})`);
    return 1;
  }
  const data = glassPaths(home).data;
  const save = (e) => saveExperiment(data, e);
  // Containment, verified before any trial: a copy the way trials get it, scanned.
  if (exp.leakSpec) {
    const probe = path.join(data, 'ab', exp.id, 'preflight');
    try {
      const found = scanTree(prepareWorkspace(exp.repo, path.join(probe, 'work'), copyOptions(exp)), exp.leakSpec);
      if (found.length) {
        err(`glass ab: the trial copy still contains what must not reach the model — not starting:`);
        for (const f of found.slice(0, 20)) err(`  ${f.file}: ${describeHits(f.hits)}`);
        if (found.length > 20) err(`  … and ${found.length - 20} more`);
        err('Remove them from every copy with --exclude <glob>.');
        fs.rmSync(path.join(data, 'ab', exp.id), { recursive: true, force: true });
        return 2;
      }
    } finally {
      fs.rmSync(probe, { recursive: true, force: true });
    }
  }
  save(exp);
  const leakPath = exp.leakSpec ? path.join(data, 'ab', exp.id, 'leak.json') : null;
  if (leakPath) fs.writeFileSync(leakPath, `${JSON.stringify(exp.leakSpec)}\n`, { mode: 0o600 });
  out(`glass ab ${exp.id}: ${exp.agent}, ${exp.variants.map((v) => v.label).join(' vs ')}, ${exp.repeats} round(s), seed ${exp.seed}`);
  out(`  live: http://127.0.0.1:${port}/#/ab?id=${exp.id}`);
  if (exp.leak || exp.exclude.length || confine || exp.box) {
    out(`  kept out: ${[
      exp.exclude.length ? `${exp.exclude.length} --exclude pattern(s)` : '',
      exp.leak ? `${exp.leak.terms} leak term(s), ${exp.leak.files.length} leak file(s); copies without history; every model call scanned` : '',
      confine ? `agent confined (${path.basename(confine.tool)})` : '',
      exp.box ? `agent in a box (${exp.box.image}; login from ${exp.box.volume || 'nowhere'}${boxLimitText(exp.box.runtime)})` : '',
      exp.box && exp.check ? (exp.box.check_on_host ? 'check on this machine (--check-on-host)' : 'check in a box too') : '',
    ].filter(Boolean).join('; ')}`);
  }
  let boxNet = null;
  let door = null;
  if (exp.box) {
    try {
      const { interceptHostsOf } = await import('./daemon.mjs');
      door = await openDoor({ port, interceptHosts: interceptHostsOf(home) });
      boxNet = await startBoxNet({ id: exp.id, agent: exp.agent, image: exp.box.image, ports: [door.port], env: baseEnv, ...(boxSup.engine ? { engine: boxSup.engine } : {}) });
    } catch (e) {
      await door?.close();
      err(`glass ab: --box: ${e.message}`);
      fs.rmSync(path.join(data, 'ab', exp.id), { recursive: true, force: true });
      return 2;
    }
  }

  const controller = new AbortController();
  let interrupts = 0;
  const onSigint = () => {
    interrupts += 1;
    if (interrupts > 1) process.exit(130);
    err('glass ab: stopping after this trial’s agent is stopped (Ctrl-C again to quit at once)');
    controller.abort();
  };
  process.on('SIGINT', onSigint);
  try {
    await runExperiment(exp, {
      save, signal: controller.signal, log: out,
      runTrial: createTrialRunner({
        port, home, bin, baseEnv, project: projectOf(exp.repo), piExtension, signal: controller.signal, log: out, leakPath, confine,
        box: boxNet ? { support: boxSup, net: boxNet, door } : null,
      }),
    });
  } finally {
    boxNet?.stop();
    await door?.close();
    process.off('SIGINT', onSigint);
  }
  out('');
  try {
    const { report } = await api(port, `/api/ab/${exp.id}`);
    out(formatReport(report));
  } catch (e) {
    err(`glass ab: the report could not be read (${e.message}) — glass ab report ${exp.id}`);
  }
  return exp.status === 'done' ? 0 : 130;
}
