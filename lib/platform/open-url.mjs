/**
 * Open a URL in the user's browser, on every platform, and SAY whether it
 * worked.
 *
 * The guard's enrol and approval pages used to run `xdg-open` on anything that
 * was not macOS or Windows. WSL reports `linux`, usually has no xdg-open, and
 * `spawn` of a missing binary does not throw — it emits 'error' later — so the
 * CLI said "opened the factor page" when nothing opened (or crashed on the
 * unhandled 'error'), and the link it printed lacked the token. Same openers,
 * same order as bin/statusline-click, which learned this the hard way first.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';

/** macos | windows | wsl | linux | unknown. WSL is its own case: it reaches the Windows shell. */
export function browserPlatform({ env = process.env, platform = process.platform, readVersion } = {}) {
  if (env.OPEN_URL_PLATFORM) return env.OPEN_URL_PLATFORM;
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  if (platform === 'linux') {
    if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return 'wsl';
    try {
      const version = readVersion ? readVersion() : fs.readFileSync('/proc/version', 'utf8');
      if (/microsoft/i.test(version)) return 'wsl';
    } catch { /* no /proc/version: plain Linux */ }
    return 'linux';
  }
  return 'unknown';
}

/**
 * The openers to try, in order: [command, args before the URL]. On WSL the
 * empty "" is start's window TITLE argument — without it the URL becomes the
 * title and nothing opens.
 */
export function openersFor(platform) {
  switch (platform) {
    case 'macos': return [['open', []]];
    case 'windows': return [['cmd', ['/c', 'start', '""']], ['powershell', ['-NoProfile', 'Start-Process']]];
    case 'wsl': return [['wslview', []], ['cmd.exe', ['/c', 'start', '""']], ['powershell.exe', ['-NoProfile', 'Start-Process']]];
    case 'linux': return [['xdg-open', []], ['gio', ['open']], ['sensible-browser', []], ['x-www-browser', []]];
    default: return [];
  }
}

/**
 * One opener: resolves true when it started and did not fail within
 * `settleMs` (an opener that exits 0, or is still running, has handed the URL
 * on), false when it is missing or exits non-zero.
 */
function tryOpener([cmd, args], url, { spawnImpl, settleMs, cwd }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(cmd, [...args, url], { stdio: 'ignore', detached: true, ...(cwd ? { cwd } : {}) });
    } catch {
      resolve(false);
      return;
    }
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.unref?.(); } catch { /* already gone */ }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(true), settleMs);
    child.on('error', () => finish(false));
    child.on('exit', (code) => finish(code === 0));
  });
}

/**
 * Open `url`. Returns { ok, via, tried, platform }: `via` is the opener that
 * took it, `tried` every opener attempted. Never throws.
 */
export async function openUrl(url, { env = process.env, platform, spawnImpl = spawn, settleMs = 1500 } = {}) {
  const plat = platform ?? browserPlatform({ env });
  const tried = [];
  // cmd.exe warns about (and may refuse) a UNC working directory such as \\wsl$\…
  const cwd = plat === 'wsl' && fs.existsSync('/mnt/c') ? '/mnt/c' : undefined;
  for (const opener of openersFor(plat)) {
    const name = [opener[0], ...opener[1]].join(' ');
    tried.push(name);
    if (await tryOpener(opener, url, { spawnImpl, settleMs, cwd })) return { ok: true, via: name, tried, platform: plat };
  }
  return { ok: false, via: null, tried, platform: plat };
}
