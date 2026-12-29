// lib/glass/cli.mjs — the `glass` command.
//
//   glass <claude|copilot|opencode|pi> [--no-intercept] [--no-tmux] [agent args…]
//   glass env <agent> [--no-intercept] [--pid <n>]   wiring for bin/glass-exec
//   glass ui | status | doctor | stop | uninstall [--yes] | daemon | --version | help
//   glass ab run|list|report             A/B experiments (ab-cli.mjs)
//   glass statusline | watch | click <tag> | report <ctx|net>   the status line
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { spawnSync } from 'node:child_process';

import { glassHome, glassPort, glassPaths, PKG_ROOT } from './home.mjs';
import { AGENTS, sessionEnv } from './wiring.mjs';
import { ensurePiCompaction, removePiCompaction } from './pi-settings.mjs';
import {
  ensureDaemon, health, openSession, closeSession, listSessions, recentRows, stopDaemon, statusline as fetchStatusline, contextTurns,
  copilotQuotaView, usageSources, keepDaemon,
} from './client.mjs';
import { ghDoctorLines, ghEnvIn, runGh } from './copilot-quota.mjs';
import { runAgent, cmdLine } from './spawn.mjs';
import { upstreamProxy, proxyEnvOf } from './egress.mjs';
import { coexistWarnings, sessionRelays } from './coexist.mjs';
import { configuredBrowser, openUrl } from './open-url.mjs';
import { chosenBrowser } from '../statusline/browser-tab.mjs';
import { renderStatusline, renderReport, uiLinks, TAGS } from './statusline.mjs';
import { tmuxWanted, launchInTmux, configureStatus, popup, message, selfCommand, agentMouseEnv, holdQuickExit } from './tmux.mjs';
import { update, run as execSync, viewFailureHint, RELEASE_REPO } from './update.mjs';
import { showReleaseNotes, parseLast } from './release-notes.mjs';
import { loadCostDefaults } from './cost.mjs';
import { billingProblems } from '../cost/billing-rules.mjs';
import { jobClassesCmd } from './job-classes-cli.mjs';
import { abCmd } from './ab-cli.mjs';
import { main as alignMain } from '../align/cli.mjs';
import { skillsCmd, removeSkills } from './skills.mjs';
import { belowMinimum, shortfallLine } from '../agents/agent-versions.mjs';

const PI_RELAY_EXTENSION = path.join(PKG_ROOT, 'lib', 'glass', 'pi-relay-extension.mjs');

const out = (line = '') => process.stdout.write(`${line}\n`);
const err = (line) => process.stderr.write(`${line}\n`);
const VERSION = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8')).version;

const HELP = `glass ${VERSION} — token measurement and context insight for coding agents

  glass claude|copilot|opencode|pi [--no-intercept] [--no-tmux] [args…]   run an agent, measured
  glass-exec [args…] run an agent measured in glass's place, for launchers that start the
                     agent themselves (Gas City): agent from GLASS_AGENT, else GC_PROVIDER
  glass env <agent>  the wiring glass-exec evals: a session bound to the calling shell
  glass ui           open the UI (Token Usage, Sessions + context) in the browser
  glass browser      the browser glass opens: edge, chrome or default (no argument: show it)
  glass status       daemon, live sessions, latest rows
  glass doctor       agent binaries, CA, egress, daemon, other local proxies
  glass stop         stop the daemon; running sessions start the next one within seconds
                     (it also exits by itself when idle)
  glass update       install the latest release (needs gh; --check only reports)
  glass release-notes  what the last releases changed (-n N, default 5; needs gh)
  glass uninstall    stop the daemon and delete ${glassHome()} (asks first; --yes skips)
  glass watch        a live status line for the newest session (--task <id> for another)
  glass job-classes  what kind of job each turn is, labelled with your Copilot account (off
                     until \`glass job-classes on\`); join <url> a team's taxonomy; measure
  glass ab           A/B: one agent and prompt on two or more models, interleaved and
                     repeated, each trial checked by your --check command (glass ab help)
  glass align        compare Confluence, knowledge packs, MkDocs and code; review the
                     findings (glass align ui) and carry out accepted fixes (glass align help)
  glass skills       the agent skills glass ships (align): list, install (links them for
                     claude, copilot, opencode and pi), remove

Data: GLASS_HOME (default ~/.glass). Port: GLASS_PORT (default 12445).
--no-intercept: copilot/opencode/pi run without TLS interception (not measured by the proxy).
--no-tmux (or GLASS_NO_TMUX=1): run the agent in this terminal, not in a tmux session with
glass's status line. Without tmux, claude gets the status line as its own statusLine
(GLASS_NO_STATUSLINE=1 turns that off); for the other agents use glass watch in a split.`;

/** The project name a session is filed under: the enclosing git checkout, else the cwd. */
export function projectOf(cwd) {
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return path.basename(dir);
    const up = path.dirname(dir);
    if (up === dir) return path.basename(path.resolve(cwd));
    dir = up;
  }
}

/** pi's proxy-auto compaction reserve (pi-settings.mjs); a failure never stops the run. */
function piCompaction(env, err) {
  try {
    const r = ensurePiCompaction({ env, glassHome: glassHome(env) });
    if (r.written) err(`glass: pi compacts proxy-auto sessions early now (${r.file})`);
    else if (r.reason !== 'already set' && process.env.GLASS_VERBOSE) err(`glass: ${r.file} left alone — ${r.reason}`);
  } catch (e) {
    err(`glass: could not set pi's compaction reserve: ${e.message}`);
  }
}

/** The agent's executable: GLASS_<AGENT>_BIN, else its name on PATH. */
export function agentBin(agent, env = process.env) {
  return env[`GLASS_${agent.toUpperCase()}_BIN`] || agent;
}

/** First match of `bin` on PATH (PATHEXT on Windows), or null. */
export function whichBin(bin, env = process.env) {
  if (bin.includes('/') || bin.includes('\\')) return fs.existsSync(bin) ? bin : null;
  const exts = process.platform === 'win32' ? (env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of (env.PATH || '').split(path.delimiter)) {
    for (const ext of exts) {
      const cand = path.join(dir, bin + ext);
      try { if (fs.statSync(cand).isFile()) return cand; } catch { /* next */ }
    }
  }
  return null;
}

function versionOf(bin) {
  // A .cmd shim runs only through cmd.exe (spawn.mjs); there the path is escaped, or a
  // space in it (C:\Users\Jane Doe\…) splits the command.
  const win = process.platform === 'win32';
  const r = win
    ? spawnSync(cmdLine(bin, ['--version']), { encoding: 'utf8', timeout: 15_000, shell: true })
    : spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 15_000 });
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(`${r.stdout || ''}${r.stderr || ''}`);
  return m ? m.slice(1, 4).map(Number) : null;
}

const older = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** Value of `--name <value>` in argv, or undefined. */
function opt(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

/**
 * Claude Code's own statusLine for this run (no tmux): a settings file passed
 * with --settings, removed afterwards. The user's settings are not edited.
 */
export function claudeStatusSettings(file, { port, taskId }) {
  const [node, bin] = selfCommand();
  const command = `"${node}" "${bin}" statusline --format ansi --port ${port} --task ${taskId}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ statusLine: { type: 'command', command, padding: 0 } }, null, 2)}\n`);
  return file;
}

/**
 * Where to find the status line when this run has none: no tmux bar, and an
 * agent other than Claude Code (the only one that takes a status line of glass's).
 */
export function watchHint(agent, platform = process.platform) {
  if (agent === 'claude') return null;
  const split = platform === 'win32' ? ' (Windows Terminal: wt split-pane, or Alt+Shift+D)' : '';
  return `glass: no status line for ${agent} without tmux — run \`glass watch\` in a split pane${split}`;
}

// From this version on a stopping daemon leaves its live sessions for the next
// one to re-adopt (daemon.mjs), so replacing it costs no session.
const KEEPS_SESSIONS = [0, 1, 6];

/** Whether a daemon can be replaced now: it has no live session, or keeps them across a restart. */
function replaceable(h) {
  const v = /^(\d+)\.(\d+)\.(\d+)/.exec(h.glass || '')?.slice(1, 4).map(Number);
  return !h.sessions || Boolean(v && older(v, KEEPS_SESSIONS) >= 0);
}

/**
 * A daemon of this glass version. One of another version left running after an
 * update is replaced — at once when it keeps its sessions across a restart (or
 * has none); an older one with live sessions keeps serving them, and this run
 * joins it with a warning.
 */
export async function daemonFor({ home, port, env, version = VERSION, warn = err }) {
  let h = await ensureDaemon({ home, port, env });
  if (h && h.glass !== version) {
    if (replaceable(h)) {
      await stopDaemon(port, { waitMs: 10_000 });
      h = await ensureDaemon({ home, port, env });
    } else {
      warn(`glass: the running daemon is glass ${h.glass}, this is ${version} — it keeps serving its ${h.sessions} live session(s) and this one; after they end, glass stop starts ${version} next time`);
    }
  }
  return h;
}

// coding's launcher flags. glass has no agent box, so they must not slip
// through to the agent as options of its own (pi stops on an unknown flag).
const CODING_ONLY_FLAGS = ['--box', '--strict-box', '--no-box'];

async function runMeasured(agent, argv) {
  const codingFlag = argv.find((a) => CODING_ONLY_FLAGS.includes(a));
  if (codingFlag) {
    err(`glass: ${codingFlag} is a coding launcher option — glass runs ${agent} on this machine, it has no agent box. Use \`coding ${agent} ${codingFlag}\` for the box, or \`glass ${agent}\` without it.`);
    return 2;
  }
  const intercept = !argv.includes('--no-intercept');
  const args = argv.filter((a) => a !== '--no-intercept' && a !== '--no-tmux');
  const home = glassHome();
  const port = glassPort();
  const baseEnv = { ...process.env };
  const bin = agentBin(agent);
  const p = glassPaths(home);
  const useTmux = tmuxWanted({ argv, which: whichBin });

  // Outside tmux: run this same command inside a tmux session of its own.
  if (useTmux && !process.env.TMUX) {
    const code = launchInTmux({ agent, args: argv.filter((a) => a !== '--no-tmux'), runDir: p.run });
    if (code !== null) return code;
  }

  // opencode and pi providers on plain HTTP never reach HTTPS_PROXY: the daemon relays
  // them. github-copilot is relayed too, to its Copilot API host: opencode then sends
  // its own login to the daemon by configuration (coexist.mjs sessionRelays).
  const relays = sessionRelays(agent, { env: baseEnv, cwd: process.cwd(), port, intercept });
  const up = await daemonFor({ home, port, env: baseEnv });
  if (up?.update) err(`glass ${up.update} is available (this is ${VERSION}) — glass update, or click ⬆ on the status line`);
  const session = up ? await openSession(port, {
    agent, intercept, cwd: process.cwd(), project: projectOf(process.cwd()), pid: process.pid, relays,
    // The tmux session this run is in: the daemon starts the task id with it, so
    // every call's row names the session the user sees (glass-claude-0688).
    tmux: baseEnv.GLASS_TMUX_NAME,
    // This shell's proxy settings: the daemon adopts them if they differ from
    // its own (it may have been started from another shell, on another network).
    proxyEnv: proxyEnvOf(baseEnv),
  }) : null;
  if (!session) {
    err(`glass: daemon not reachable on 127.0.0.1:${port} — running ${agent} unmeasured (log: ${path.join(glassPaths(home).logs, 'daemon.log')})`);
    return runAgent(bin, args, baseEnv);
  }
  const { env, note } = sessionEnv(agent, baseEnv, {
    port, taskId: session.taskId, token: session.token, caPath: session.caPath, project: projectOf(process.cwd()), intercept, relays,
  });
  if (process.env.GLASS_VERBOSE) err(`glass: ${session.taskId} — ${note}`);
  if (agent === 'pi') piCompaction(baseEnv, err);

  let restore = () => {};
  let agentArgs = args;
  let settings = null;
  if (useTmux && process.env.TMUX) {
    restore = configureStatus({ taskId: session.taskId, port, tmpDir: p.run });
    // The line printed above is gone once the agent draws its screen: say it again
    // across the status bar for a few seconds; the status line's notice stays.
    if (up.update) message({ text: `glass ${up.update} is available — Run: glass update, or click ⬆ on the status line` });
    // The agent keeps its mouse and selects by itself, unless
    // GLASS_AGENT_MOUSE=off (tmux.mjs agentMouseEnv).
    Object.assign(env, agentMouseEnv(agent, baseEnv));
  } else if (agent === 'claude' && !process.env.GLASS_NO_STATUSLINE && !args.includes('--settings')) {
    settings = claudeStatusSettings(path.join(p.run, `${session.taskId}.settings.json`), { port, taskId: session.taskId });
    agentArgs = ['--settings', settings, ...args];
  } else {
    const hint = watchHint(agent);
    if (hint) err(hint);
  }
  // pi takes its relays from glass's extension, for this run (wiring.mjs GLASS_PI_RELAYS).
  if (env.GLASS_PI_RELAYS) agentArgs = ['-e', PI_RELAY_EXTENSION, ...agentArgs];
  const started = Date.now();
  const stopWatch = keepDaemon({ home, port, env: baseEnv });
  const code = await runAgent(bin, agentArgs, env);
  stopWatch();
  await holdQuickExit({ agent, code, elapsedMs: Date.now() - started });
  restore();
  if (settings) fs.rmSync(settings, { force: true });
  await closeSession(port, session.token);
  if (process.env.GLASS_TMUX_EXIT_FILE) {
    try { fs.writeFileSync(process.env.GLASS_TMUX_EXIT_FILE, String(code)); } catch { /* outer gone */ }
  }
  return code;
}

/** A value quoted for a POSIX shell. */
export function shQuote(v) {
  return `'${String(v).replace(/'/g, `'\\''`)}'`;
}

/** Shell lines that turn `base` into `env`: export what is new or changed, unset what is gone. */
export function shellExports(base, env) {
  const lines = [];
  for (const [k, v] of Object.entries(env)) if (base[k] !== v) lines.push(`export ${k}=${shQuote(v)}`);
  for (const k of Object.keys(base)) if (!(k in env)) lines.push(`unset ${k}`);
  return lines;
}

/**
 * `glass env <agent> [--no-intercept] [--pid <n>]`: open a measured session for a
 * process glass does not start, and print its wiring as shell lines to eval
 * (bin/glass-exec does, then execs the agent in its own place). The session is
 * bound to `--pid` (default: the calling shell) and ends when that process does.
 * No daemon → nothing printed: the agent runs unmeasured, as with `glass <agent>`.
 */
async function envCmd(argv) {
  const [agent, ...rest] = argv;
  if (!AGENTS.includes(agent)) {
    err(`usage: glass env <${AGENTS.join('|')}> [--no-intercept] [--pid <n>]`);
    return 2;
  }
  const intercept = !rest.includes('--no-intercept');
  const pid = Number(opt(rest, '--pid')) || process.ppid;
  const home = glassHome();
  const port = glassPort();
  const baseEnv = { ...process.env };
  const relays = sessionRelays(agent, { env: baseEnv, cwd: process.cwd(), port, intercept });
  const up = await daemonFor({ home, port, env: baseEnv });
  const project = baseEnv.GLASS_PROJECT || projectOf(process.cwd());
  const session = up ? await openSession(port, {
    agent, intercept, cwd: process.cwd(), project, pid, relays, proxyEnv: proxyEnvOf(baseEnv), tmux: baseEnv.GLASS_TMUX_NAME,
  }) : null;
  if (!session) {
    err(`glass: daemon not reachable on 127.0.0.1:${port} — running ${agent} unmeasured (log: ${path.join(glassPaths(home).logs, 'daemon.log')})`);
    return 0;
  }
  const { env, note } = sessionEnv(agent, baseEnv, {
    port, taskId: session.taskId, token: session.token, caPath: session.caPath, project, intercept, relays,
  });
  if (process.env.GLASS_VERBOSE) err(`glass: ${session.taskId} — ${note}`);
  if (agent === 'pi') piCompaction(baseEnv, err);
  for (const l of shellExports(baseEnv, env)) out(l);
  // pi takes its relays from glass's extension (wiring.mjs GLASS_PI_RELAYS).
  if (env.GLASS_PI_RELAYS) out(`set -- -e ${shQuote(PI_RELAY_EXTENSION)} "$@"`);
  return 0;
}

// ── status line ──

async function statuslineCmd(argv) {
  const port = Number(opt(argv, '--port')) || glassPort();
  const format = opt(argv, '--format') || 'plain';
  const task = opt(argv, '--task') || undefined;
  const r = await fetchStatusline(port, task);
  if (r.state === 'none') { out(format === 'tmux' ? '[glass ●] (no live session)' : '[glass ●] no live session'); return 0; }
  out(renderStatusline(r.data, { format, port }));
  return 0;
}

// What a terminal sends on its own, not a key: status reports (CSI ? … n|c|y, e.g.
// tmux passing on a colour-scheme change, \e[?997;1n, the moment a popup opens in an
// xterm.js terminal), focus in/out, mouse events, OSC and DCS replies.
const TERMINAL_REPORT = /\x1b\[\?[\d;]*\$?[ncy]|\x1b\[[IO]|\x1b\[<[\d;]*[Mm]|\x1b\[M[\s\S]{3}|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[\s\S]*?\x1b\\/g;

/** Whether input is only terminal reports — no key the user pressed. */
export function isTerminalReport(data) {
  const s = Buffer.isBuffer(data) ? data.toString('latin1') : String(data);
  return s.length > 0 && s.replace(TERMINAL_REPORT, '') === '';
}

/** Hold a popup open until a real key; terminal reports arriving meanwhile are skipped. */
export async function waitForKey(input = process.stdin, output = process.stdout) {
  if (!input.isTTY) return;
  output.write('\n[press any key]');
  input.setRawMode(true);
  input.resume();
  await new Promise((resolve) => {
    const onData = (data) => {
      if (isTerminalReport(data)) return;
      input.off('data', onData);
      resolve();
    };
    input.on('data', onData);
  });
  input.setRawMode(false);
  input.pause();
}

async function report(argv) {
  const which = argv[0];
  if (!['ctx', 'net'].includes(which)) { err('glass report: ctx or net'); return 2; }
  const port = Number(opt(argv, '--port')) || glassPort();
  const r = await fetchStatusline(port, opt(argv, '--task'));
  const turns = r.data && which === 'ctx' ? await contextTurns(port, r.data.task_id) : [];
  out(r.state === 'none' ? 'No live glass session.' : renderReport(TAGS[which], { d: r.data, turns, port, caPath: r.data?.ca_path }));
  if (argv.includes('--hold')) await waitForKey();
  return 0;
}

/**
 * What a tmux status-line click does: open a UI page, or — the ctx and network
 * fields — their report in a popup over the pane, the page the field links to
 * without tmux when no popup shows (the explainer, the /report/net page).
 */
export function clickTarget(tag, links) {
  if (tag === TAGS.health) return { open: links.root };
  if (tag === TAGS.tok) return { open: links.session };
  if (tag === TAGS.cost) return { open: links.cost };
  if (tag === TAGS.off) return { open: links.models };
  if (tag === TAGS.ctx) return { popup: 'ctx', title: 'glass · context window', fallback: links.explain };
  if (tag === TAGS.net) return { popup: 'net', title: 'glass · network', fallback: links.network };
  if (tag === TAGS.upd) return { run: ['update', '--hold'], title: 'glass · update', fallback: links.root };
  return null;
}

/**
 * A status-line click (tmux run-shell). Always exits 0: tmux shows a failing
 * run-shell as a view the user must dismiss, with the bare command line in it.
 * No browser opener → the URL on the status line instead.
 */
async function click(argv) {
  const client = opt(argv, '--client');
  const open = async (url, origin) => {
    if (!(await openUrl(url, origin))) message({ client, text: `glass: no browser to open ${url} — glass browser edge|chrome (or install wslu on WSL)` });
    return 0;
  };
  const tag = argv[0];
  const port = Number(opt(argv, '--port')) || glassPort();
  const task = opt(argv, '--task') || undefined;
  const links = uiLinks(port, task);
  const target = clickTarget(tag, links);
  if (!target) { message({ client, text: `glass: unknown status field ${tag}` }); return 0; }
  // Any open glass UI tab is re-used and navigated (macOS), as coding's
  // dashboards are: the origin is the reuse prefix.
  const origin = links.root;
  if (target.open) return open(target.open, origin);
  const shown = popup({
    client, pane: opt(argv, '--pane'), title: target.title,
    argv: target.run ? [...selfCommand(), ...target.run]
      : [...selfCommand(), 'report', target.popup, '--port', String(port), ...(task ? ['--task', task] : []), '--hold'],
  });
  if (shown) return 0;
  return open(target.fallback, origin);
}

/** A live one-line status bar in this terminal (no tmux: a split pane next to the agent). */
async function watch(argv) {
  const port = Number(opt(argv, '--port')) || glassPort();
  const task = opt(argv, '--task') || undefined;
  const format = process.stdout.isTTY ? 'ansi' : 'plain';
  let stop = false;
  process.on('SIGINT', () => { stop = true; });
  process.stdout.on('error', () => { stop = true; }); // the reader went away (a closed split, `| head`)
  while (!stop) {
    const r = await fetchStatusline(port, task);
    const line = r.state === 'ok' ? renderStatusline(r.data, { format, port })
      : r.state === 'none' ? '[glass ●] waiting for a session…' : renderStatusline(null, { format, port });
    if (process.stdout.isTTY) process.stdout.write(`\r\x1b[2K${line}`);
    else out(line);
    for (let i = 0; i < 10 && !stop; i++) await new Promise((res) => setTimeout(res, 200));
  }
  if (process.stdout.isTTY) process.stdout.write('\n');
  return 0;
}

/** `glass browser [edge|chrome|default]`: show or set config.json's `browser`. */
function browserCmd(argv) {
  const file = glassPaths(glassHome()).config;
  let config = {};
  if (fs.existsSync(file)) {
    try { config = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
      err(`glass: ${file} is not valid JSON (${e.message}) — fix it first`);
      return 1;
    }
  }
  const want = argv[0];
  if (!want) {
    const set = configuredBrowser(file);
    const env = process.env.BROWSER;
    out(`browser: ${set ? `${set} (glass browser)` : env ? `${env} (BROWSER)` : 'default — Chrome on macOS, the system default elsewhere'}`);
    return 0;
  }
  if (want === 'default') delete config.browser;
  else if (chosenBrowser({ BROWSER: want })) config.browser = chosenBrowser({ BROWSER: want });
  else { err(`glass: unknown browser '${want}' — edge, chrome or default`); return 1; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  out(`browser: ${config.browser || 'default'} — status-line clicks and glass ui open there from now on`);
  return 0;
}

async function ui() {
  const home = glassHome();
  const port = glassPort();
  if (!(await daemonFor({ home, port, env: { ...process.env } }))) {
    err(`glass: daemon not reachable on 127.0.0.1:${port} (log: ${path.join(glassPaths(home).logs, 'daemon.log')})`);
    return 1;
  }
  const url = `http://127.0.0.1:${port}/`;
  out(url);
  if (!(await openUrl(url, url))) err('glass: no browser opener found — open the URL above yourself');
  return 0;
}

async function status() {
  const port = glassPort();
  const h = await health(port);
  if (!h) {
    out(`glass daemon: not running (port ${port})`);
    return 0;
  }
  out(`glass daemon: running — glass ${h.glass}, pid ${h.pid}, 127.0.0.1:${h.port}, data ${h.data}`);
  if (h.glass !== VERSION) out(`  ! this glass is ${VERSION} — the daemon is replaced once it has no live session (glass stop)`);
  const sessions = (await listSessions(port)) || [];
  out(`live sessions: ${sessions.length}`);
  for (const s of sessions) out(`  ${s.taskId}  ${s.agent}${s.intercept ? '' : ' (no intercept)'}  ${s.project}  since ${s.started_at}`);
  const rows = (await recentRows(port, 8)) || [];
  out(`latest rows: ${rows.length ? '' : '(none)'}`);
  for (const r of rows) {
    out(`  ${r.timestamp}  ${String(r.agent || '').padEnd(8)} ${String(r.model || '').padEnd(24)} in ${r.input_tokens} out ${r.output_tokens} cache ${r.cache_read_tokens || 0}/${r.cache_write_tokens || 0}  ${r.task_id || '(unbound)'}`);
  }
  return 0;
}

async function doctor() {
  const home = glassHome();
  const port = glassPort();
  const p = glassPaths(home);
  let problems = 0;
  out(`glass ${VERSION} on Node ${process.version} (${process.platform})`);
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < 22 || (maj === 22 && min < 13)) { out('  ✗ Node >= 22.13 required (node:sqlite)'); problems++; }
  out(`data home: ${home}`);
  out(`interception CA: ${fs.existsSync(path.join(p.ca, 'ca.pem')) ? path.join(p.ca, 'ca.pem') : '(created on first daemon start)'}`);
  out(`egress proxy: ${upstreamProxy(process.env, port) || '(direct)'}`);
  // A bad billing rule is skipped when pricing, so a typo would price silently
  // at the standing rate — this is where it gets said.
  const rules = loadCostDefaults(home);
  const ruleProblems = billingProblems(rules);
  out(`cost settings: ${(rules.periods || []).length} dated rule(s), ${Object.keys(rules.copilotPrices || {}).length} measured Copilot rate(s)`);
  for (const l of ruleProblems) { out(`  ✗ ${l}`); problems++; }
  for (const agent of AGENTS) {
    const bin = whichBin(agentBin(agent));
    if (!bin) { out(`  - ${agent}: not found on PATH`); continue; }
    const v = versionOf(bin);
    let line = `  ✓ ${agent}: ${bin}${v ? ` (${v.join('.')})` : ''}`;
    const short = belowMinimum(agent, v);
    if (short) {
      line = `  ✗ ${shortfallLine(short, bin)}`;
      problems++;
    }
    out(line);
  }
  const h = await health(port);
  out(`daemon: ${h ? `running, glass ${h.glass}, pid ${h.pid}, ${h.sessions} session(s)` : 'not running (starts with the first glass <agent>)'}`);
  if (h && h.glass !== VERSION) out(`  ! daemon is glass ${h.glass}, this is ${VERSION} — it is replaced once it has no live session (glass stop)`);
  // Without gh the only sign was one line in the Cost tab: say it here.
  const ghPath = whichBin('gh');
  let config = {};
  try { config = JSON.parse(fs.readFileSync(p.config, 'utf8')); } catch { /* none */ }
  for (const l of ghDoctorLines({
    ghPath,
    auth: ghPath ? await runGh(['auth', 'status', '--json', 'hosts'], ghEnvIn(path.join(p.run, 'gh'))) : null,
    config,
    view: h ? await copilotQuotaView(port) : null,
    host: RELEASE_REPO.split('/')[0],
  })) out(l);
  // Warnings, not problems: glass still runs, it just measures less (or twice).
  const warnings = coexistWarnings({ port });
  const figures = h ? (await usageSources(port))?.coding?.warning : '';
  if (figures) warnings.push(figures);
  if (warnings.length) out('warnings (glass runs, but measures less or twice):');
  for (const w of warnings) out(`  ! ${w}`);
  return problems ? 1 : 0;
}

/**
 * After an update the running daemon is the old glass: replace it when that costs no
 * session. With live sessions the new one starts at once — running agents send their
 * traffic through it, and it re-adopts their sessions; without any, the next
 * `glass <agent>` starts it — or, with `restart` (an update started from the UI,
 * which needs a daemon to come back to), the new one starts at once.
 */
export async function replaceAfterUpdate({ latest, restart = false, home = glassHome(), port = glassPort(), env = process.env, say = out }) {
  const h = await health(port, 15_000); // read as stopped, a busy daemon would stay the old glass
  if (!h) { say(`the next glass <agent> starts glass ${latest}`); return null; }
  if (!replaceable(h)) {
    say(`the glass ${h.glass} daemon keeps serving its ${h.sessions} live session(s); after they end, glass stop — the next glass <agent> then starts ${latest}`);
    return h;
  }
  await stopDaemon(port, { waitMs: 10_000 });
  if (!h.sessions && !restart) { say(`stopped the glass ${h.glass} daemon; the next glass <agent> starts ${latest}`); return null; }
  const n = await ensureDaemon({ home, port, env });
  say(n ? `replaced the glass ${h.glass} daemon with glass ${n.glass}${h.sessions ? `; its ${h.sessions} live session(s) carry on` : ''}`
    : `stopped the glass ${h.glass} daemon, but glass ${latest} did not start — glass doctor`);
  return n;
}

/** Replace a running daemon of another version by this glass; one of this version is left alone. */
export async function replaceStale({ version = VERSION, port = glassPort(), ...o }) {
  const h = await health(port, 15_000);
  return h && h.glass !== version ? replaceAfterUpdate({ latest: version, restart: true, port, ...o }) : h;
}

async function uninstall(argv) {
  const home = glassHome();
  await stopDaemon(glassPort(), { waitMs: 10_000 });
  if (!fs.existsSync(home)) { out(`nothing to remove (${home} does not exist)`); return 0; }
  if (!argv.includes('--yes')) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(`Delete ${home} (token DB, captures, CA, logs)? [y/N] `);
    rl.close();
    if (!/^y(es)?$/i.test(answer.trim())) { out('kept'); return 1; }
  }
  // What glass wrote into pi's settings.json comes out first: its receipt is in the home.
  for (const r of removePiCompaction({ glassHome: home })) if (r.result !== 'gone') out(`${r.file}: ${r.result}`);
  // Retries: on Windows an antivirus scan or a just-exited process can hold a file briefly.
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  // The skill links point into the package, which `npm rm -g glass` removes next.
  for (const r of removeSkills()) if (r.result === 'removed') out(`removed ${r.dest}`);
  out(`removed ${home} — remove the package with: npm rm -g glass`);
  return 0;
}

/**
 * Whether a glass subcommand's arguments ask for help: `--help` or `-h` anywhere
 * before a `--`. Checked before dispatch because the subcommands do not parse it
 * themselves — `glass update --help` installed a release, `glass uninstall --help`
 * stopped the daemon and offered to delete GLASS_HOME. An agent's own arguments
 * (`glass claude --help`) are the agent's and never reach this.
 */
export function wantsHelp(rest) {
  const end = rest.indexOf('--');
  return (end < 0 ? rest : rest.slice(0, end)).some((a) => a === '--help' || a === '-h');
}

export async function main(argv) {
  const [cmd, ...rest] = argv;
  // A reader that went away (`glass status | head`) ends the output, not with a crash.
  process.stdout.on('error', (e) => { if (e.code === 'EPIPE') process.exit(0); });
  if (AGENTS.includes(cmd)) return runMeasured(cmd, rest);
  if (cmd !== undefined && wantsHelp(rest)) {
    if (cmd === 'ab') return abCmd(['help'], { out, err, daemonFor, agentBin, whichBin, projectOf, piExtension: PI_RELAY_EXTENSION });
    if (cmd === 'align') return alignMain(['help'], { out, err });
    out(HELP);
    return 0;
  }
  switch (cmd) {
    case 'env': return envCmd(rest);
    case 'ui': return ui();
    case 'browser': return browserCmd(rest);
    case 'statusline': return statuslineCmd(rest);
    case 'report': return report(rest);
    case 'click': return click(rest);
    case 'watch': return watch(rest);
    case 'status': return status();
    case 'job-classes': return jobClassesCmd(rest, { out, err });
    case 'align': return alignMain(rest, { out, err });
    case 'skills': return skillsCmd(rest, { out });
    case 'ab': return abCmd(rest, { out, err, daemonFor, agentBin, whichBin, projectOf, piExtension: PI_RELAY_EXTENSION });
    case 'doctor': return doctor();
    case 'stop': {
      const stopped = await stopDaemon(glassPort());
      out(stopped ? 'glass daemon stopping' : 'glass daemon was not running');
      return 0;
    }
    case 'update': {
      const restart = rest.includes('--restart');
      let installed = false;
      const code = await update({
        version: VERSION, out, err, check: rest.includes('--check'),
        afterInstall: async (latest) => {
          installed = true;
          out('');
          showReleaseNotes({ exec: execSync, repo: RELEASE_REPO, version: latest, after: VERSION, out, err, hint: viewFailureHint });
          out('');
          await replaceAfterUpdate({ latest, restart });
        },
      });
      // Nothing to install, but the daemon may still be the glass from before the last update.
      if (restart && !installed && code === 0 && !rest.includes('--check')) await replaceStale({});
      if (rest.includes('--hold')) await waitForKey(); // the status line's popup
      return code;
    }
    case 'release-notes': {
      const last = parseLast(rest);
      if (last === null) { err('usage: glass release-notes [-n N]'); return 2; }
      return showReleaseNotes({ exec: execSync, repo: RELEASE_REPO, version: VERSION, last, out, err, hint: viewFailureHint });
    }
    case 'uninstall': return uninstall(rest);
    case '--version': case '-v': out(VERSION); return 0;
    case undefined: case 'help': case '--help': case '-h': out(HELP); return 0;
    default:
      err(`glass: unknown command "${cmd}"\n\n${HELP}`);
      return 2;
  }
}
