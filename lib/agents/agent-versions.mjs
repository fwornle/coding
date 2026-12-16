// lib/agents/agent-versions.mjs — the oldest agent CLI versions coding and glass work with.
//
// Below these an agent still starts, so nothing else notices: the minimum names
// what breaks and how to move past it. Used by `glass doctor`, coding's OpenCode
// launcher (config/agents/opencode.sh) and install.sh — warnings only, never a
// refusal to start.
//
//   node lib/agents/agent-versions.mjs check <agent> [<bin>]
//     prints one warning line on stderr when <bin> (default: the agent's name)
//     reports a version below the minimum; silent otherwise. Always exits 0.
import { spawnSync } from 'node:child_process';
import { isMainModule } from '../utils/esm-cli.js';

export const MIN_VERSIONS = {
  copilot: {
    min: [1, 0, 93],
    why: 'it calls the public Copilot host (VS Code\'s bundled 1.0.81 does)',
    fix: 'put the npm @github/copilot CLI first on PATH',
  },
  opencode: {
    min: [1, 17, 0],
    why: '`opencode run` exits before printing the answer — headless runs (glass ab, Gas City, scripts) get no output, with exit 0',
    fix: 'curl -fsSL https://opencode.ai/install | bash -s -- --no-modify-path',
  },
};

/** [major, minor, patch] from an agent's --version output, or null. */
export function parseVersion(text) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ''));
  return m ? m.slice(1, 4).map(Number) : null;
}

/** Negative when a is older than b. */
export const compareVersions = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/**
 * The minimum `version` falls short of, or null (no minimum for the agent, an
 * unreadable version, or new enough).
 * @returns {{agent: string, version: number[], min: number[], why: string, fix: string} | null}
 */
export function belowMinimum(agent, version) {
  const req = MIN_VERSIONS[agent];
  if (!req || !version) return null;
  return compareVersions(version, req.min) < 0 ? { agent, version, ...req } : null;
}

/** One line for a shortfall: what is installed, the minimum, what breaks, the fix. */
export function shortfallLine(s, bin = s.agent) {
  return `${s.agent} ${s.version.join('.')} (${bin}) is below ${s.min.join('.')}: ${s.why} — ${s.fix}`;
}

/** `<bin> --version`, bounded (a wedged CLI must not hang a launch or an install). */
export function versionOf(bin, { timeout = 10_000 } = {}) {
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout });
  return parseVersion(`${r.stdout || ''}${r.stderr || ''}`);
}

if (isMainModule(import.meta.url)) {
  const [cmd, agent, bin = agent] = process.argv.slice(2);
  if (cmd !== 'check' || !agent) {
    process.stderr.write('usage: agent-versions.mjs check <agent> [<bin>]\n');
  } else {
    const s = belowMinimum(agent, versionOf(bin));
    if (s) process.stderr.write(`⚠️  ${shortfallLine(s, bin)}\n`);
  }
  process.exit(0);
}
