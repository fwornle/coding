// lib/glass/skills.mjs — `glass skills`: make the agent skills glass ships
// (<package>/skills/<name>/SKILL.md) visible to the agents.
//
// One link per skill and skill root, pointing into the installed package, so a
// `glass update` (same install path) updates the skill with no re-run:
//   ~/.agents/skills/<name>  Agent Skills standard: pi, opencode, copilot
//   ~/.claude/skills/<name>  claude
//
// Explicit only: wiring.mjs never edits the user's own config, and neither does a
// session launch — `glass skills install` is the one place glass writes there.
// An entry glass did not make (a rapid-toolkit install of the same skill, the
// user's own copy) is never replaced or removed; it is reported and left alone.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PKG_ROOT } from './home.mjs';

export const SKILLS_DIR = path.join(PKG_ROOT, 'skills');

/** The skill roots glass links into, and the agents that read each. */
export function skillRoots(home = os.homedir()) {
  return [
    { dir: path.join(home, '.agents', 'skills'), agents: 'pi, opencode, copilot' },
    { dir: path.join(home, '.claude', 'skills'), agents: 'claude' },
  ];
}

/** The skills this package ships: directories holding a SKILL.md. */
export function shippedSkills(skillsDir = SKILLS_DIR) {
  if (!fs.existsSync(skillsDir)) return [];
  return fs.readdirSync(skillsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(skillsDir, e.name, 'SKILL.md')))
    .map((e) => e.name)
    .sort();
}

/** 'missing' | 'linked' (points at our copy) | 'other' (anything else at that path). */
function stateOf(dest, src) {
  let st;
  try { st = fs.lstatSync(dest); } catch { return 'missing'; }
  if (!st.isSymbolicLink()) return 'other';
  try { return path.resolve(path.dirname(dest), fs.readlinkSync(dest)) === path.resolve(src) ? 'linked' : 'other'; } catch { return 'other'; }
}

function plan({ home = os.homedir(), skillsDir = SKILLS_DIR } = {}) {
  const rows = [];
  for (const name of shippedSkills(skillsDir)) {
    for (const root of skillRoots(home)) {
      const src = path.join(skillsDir, name);
      const dest = path.join(root.dir, name);
      rows.push({ name, src, dest, agents: root.agents, state: stateOf(dest, src) });
    }
  }
  return rows;
}

/** Link every shipped skill into every root where nothing else is. */
export function installSkills(opts) {
  return plan(opts).map((r) => {
    if (r.state !== 'missing') return { ...r, result: r.state === 'linked' ? 'already' : 'skipped' };
    fs.mkdirSync(path.dirname(r.dest), { recursive: true });
    // A junction needs no privilege on Windows; elsewhere the type is ignored.
    fs.symlinkSync(r.src, r.dest, process.platform === 'win32' ? 'junction' : 'dir');
    return { ...r, result: 'linked' };
  });
}

/** Remove only the links glass made. */
export function removeSkills(opts) {
  return plan(opts).map((r) => {
    if (r.state !== 'linked') return { ...r, result: r.state === 'other' ? 'kept' : 'absent' };
    fs.unlinkSync(r.dest);
    return { ...r, result: 'removed' };
  });
}

export const listSkills = (opts) => plan(opts);

const SAY = {
  linked: (r) => `linked   ${r.dest}  (${r.agents})`,
  already: (r) => `ok       ${r.dest}  (${r.agents})`,
  skipped: (r) => `skipped  ${r.dest}: something else is there (not glass's link) — left alone`,
  removed: (r) => `removed  ${r.dest}`,
  kept: (r) => `kept     ${r.dest}: not glass's link`,
  absent: () => null,
};

export const SKILLS_USAGE = `glass skills [list|install|remove]
  list      the skills glass ships and where each agent sees them (default)
  install   link them into ~/.agents/skills (pi, opencode, copilot) and ~/.claude/skills (claude)
  remove    remove those links (never an entry glass did not make)`;

/** `glass skills …`; `out` writes one line (the CLI's writer). */
export function skillsCmd(argv, { out, home, skillsDir }) {
  const sub = argv[0] ?? 'list';
  const opts = { ...(home ? { home } : {}), ...(skillsDir ? { skillsDir } : {}) };
  if (sub === 'install' || sub === 'remove') {
    const rows = sub === 'install' ? installSkills(opts) : removeSkills(opts);
    if (!rows.length) { out('this glass ships no skills'); return 0; }
    for (const r of rows) { const line = SAY[r.result](r); if (line) out(line); }
    if (sub === 'install') out('new agent sessions pick the skills up; running ones need a restart');
    return 0;
  }
  if (sub === 'list') {
    const rows = listSkills(opts);
    if (!rows.length) { out('this glass ships no skills'); return 0; }
    for (const r of rows) {
      const where = r.state === 'linked' ? 'installed' : r.state === 'other' ? 'another copy is there' : 'not installed';
      out(`${r.name.padEnd(12)} ${r.dest}  (${r.agents}): ${where}`);
    }
    if (rows.some((r) => r.state === 'missing')) out('install with: glass skills install');
    return 0;
  }
  out(SKILLS_USAGE);
  return sub === 'help' ? 0 : 2;
}
