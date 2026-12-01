#!/usr/bin/env node
/**
 * coding-supervisor — runs coding's host daemons on Linux/WSL when there is no
 * systemd user manager. See lib/platform/supervisor.mjs for the why.
 *
 *   coding-supervisor ensure              start the supervisor unless it runs
 *   coding-supervisor status [--json]     what runs, what waits, what failed
 *   coding-supervisor enable <id>...      run these (again)       — like systemctl enable --now
 *   coding-supervisor disable <id>...     stop these and keep them stopped
 *   coding-supervisor restart <id>...     restart a running daemon
 *   coding-supervisor remove <id>...      disable and delete the unit (moving to systemd)
 *   coding-supervisor shutdown            stop the supervisor and every daemon it runs
 *   coding-supervisor run                 the supervisor itself (foreground; `ensure` starts it)
 *
 * Exit codes: 0 ok, 1 failed, 2 usage, 3 the supervisor is not running (status).
 */

import fs from 'node:fs';
import path from 'node:path';
import { isMainModule as isMainEntry } from '../lib/utils/esm-cli.js';
import {
  supervisorDir, paths, Supervisor, acquirePidFile, ensureRunning, signalReload, livePid,
  setEnabled, requestRestart, readStatus, readState, isInstalledHere,
} from '../lib/platform/supervisor.mjs';

const say = (msg) => process.stdout.write(`${msg}\n`);
const warn = (msg) => process.stderr.write(`[coding-supervisor] ${msg}\n`);

function runForeground(p) {
  if (!acquirePidFile(p)) {
    warn(`already running (pid ${livePid(p)})`);
    return 0;
  }
  const stamp = () => new Date().toISOString();
  const sup = new Supervisor({ dir: p.dir, log: (m) => process.stdout.write(`${stamp()} ${m}\n`) });
  const release = () => {
    try { if (fs.readFileSync(p.pid, 'utf8').trim() === String(process.pid)) fs.unlinkSync(p.pid); } catch { /* gone */ }
  };
  const quit = (sig) => {
    process.stdout.write(`${stamp()} ${sig} — stopping every daemon\n`);
    sup.shutdown();
    release();
    // Give the SIGTERMed children a moment to go before the group leader does.
    setTimeout(() => process.exit(0), 500);
  };
  process.on('SIGTERM', () => quit('SIGTERM'));
  process.on('SIGINT', () => quit('SIGINT'));
  process.on('SIGHUP', () => sup.reload());
  process.on('exit', release);
  process.stdout.write(`${stamp()} supervisor up (pid ${process.pid}), units in ${p.units}\n`);
  sup.reload();
  // A safety net for a missed SIGHUP (a CLI that wrote state.json and crashed
  // before signalling): re-read once a minute.
  setInterval(() => sup.reload(), 60_000);
  return null; // keep running
}

function fmtStatus(p) {
  const pid = livePid(p);
  const status = readStatus(p);
  const disabled = new Set(readState(p).disabled);
  const lines = [pid ? `supervisor running (pid ${pid}) — ${p.dir}` : `supervisor NOT running — start it: coding-supervisor ensure`];
  const ids = new Set([...Object.keys(status?.daemons ?? {}), ...disabled]);
  for (const id of [...ids].sort()) {
    const d = status?.daemons?.[id];
    if (disabled.has(id)) { lines.push(`  ${id.padEnd(26)} disabled`); continue; }
    if (!pid || !d) { lines.push(`  ${id.padEnd(26)} not running`); continue; }
    const extra = [d.pid ? `pid ${d.pid}` : '', d.everySec ? `every ${d.everySec}s` : '',
      d.lastExit !== null && d.lastExit !== undefined ? `last exit ${d.lastExit}` : '', `runs ${d.runs}`].filter(Boolean).join(', ');
    lines.push(`  ${id.padEnd(26)} ${d.state}${extra ? ` (${extra})` : ''}`);
  }
  return lines.join('\n');
}

export async function main(argv = process.argv.slice(2)) {
  const [cmd, ...rest] = argv;
  const p = paths(supervisorDir());
  const ids = rest.filter((a) => !a.startsWith('--')).map((a) => a.replace(/^com\.coding\./, '').replace(/\.(service|timer)$/, ''));

  switch (cmd) {
    case 'run':
      return runForeground(p);
    case 'ensure': {
      const r = await ensureRunning(p);
      if (!r.pid) { warn(`did not start — see ${p.log}`); return 1; }
      say(r.started ? `supervisor started (pid ${r.pid})` : `supervisor already running (pid ${r.pid})`);
      return 0;
    }
    case 'status': {
      if (rest.includes('--json')) {
        say(JSON.stringify({ running: Boolean(livePid(p)), dir: p.dir, state: readState(p), status: readStatus(p) }, null, 2));
      } else {
        say(fmtStatus(p));
      }
      return livePid(p) ? 0 : 3;
    }
    case 'enable':
    case 'disable':
    case 'restart':
    case 'remove': {
      if (!ids.length) { warn(`usage: coding-supervisor ${cmd} <id>...`); return 2; }
      const missing = cmd === 'remove' ? [] : ids.filter((id) => !isInstalledHere(p, id));
      if (missing.length) { warn(`not installed under the supervisor: ${missing.join(' ')}`); return 1; }
      if (cmd === 'restart') for (const id of ids) requestRestart(p, id);
      else setEnabled(p, ids, cmd === 'enable');
      if (cmd === 'remove') {
        for (const id of ids) for (const ext of ['service', 'timer']) fs.rmSync(path.join(p.units, `${id}.${ext}`), { force: true });
        setEnabled(p, ids, true); // no stale "disabled" entry for a unit that is gone
      }
      // A restart of a daemon whose supervisor died is a start of all of them:
      // nothing runs until it is back.
      if (cmd === 'enable' || cmd === 'restart') {
        const r = await ensureRunning(p);
        if (!r.pid) { warn(`supervisor did not start — see ${p.log}`); return 1; }
      }
      signalReload(p);
      const done = { enable: 'enabled', disable: 'disabled', restart: 'restart requested', remove: 'removed' }[cmd];
      say(`${done}: ${ids.join(' ')}`);
      return 0;
    }
    case 'shutdown': {
      const pid = livePid(p);
      if (!pid) { say('supervisor not running'); return 0; }
      process.kill(pid, 'SIGTERM');
      for (let i = 0; i < 50 && livePid(p); i++) await new Promise((r) => setTimeout(r, 100));
      say(livePid(p) ? `supervisor (pid ${pid}) still running` : 'supervisor stopped');
      return livePid(p) ? 1 : 0;
    }
    default:
      warn('usage: coding-supervisor ensure | status [--json] | enable|disable|restart|remove <id>... | shutdown | run');
      return 2;
  }
}

if (isMainEntry(import.meta.url)) {
  main().then((code) => { if (code !== null) process.exitCode = code; }, (err) => { warn(err.stack || err.message); process.exitCode = 1; });
}
