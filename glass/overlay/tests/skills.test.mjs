/**
 * `glass skills`: links the shipped skills into ~/.agents/skills and ~/.claude/skills,
 * and never replaces or removes an entry glass did not make.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installSkills, removeSkills, listSkills, shippedSkills, skillsCmd, SKILLS_DIR } from '../lib/glass/skills.mjs';

function fixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-skills-'));
  const skillsDir = path.join(tmp, 'pkg', 'skills');
  fs.mkdirSync(path.join(skillsDir, 'align'), { recursive: true });
  fs.writeFileSync(path.join(skillsDir, 'align', 'SKILL.md'), '---\nname: align\n---\n');
  fs.mkdirSync(path.join(skillsDir, 'not-a-skill'));
  return { home: path.join(tmp, 'home'), skillsDir };
}

test('the package ships the align skill', () => {
  assert.ok(shippedSkills().includes('align'), `no skills/align/SKILL.md under ${SKILLS_DIR}`);
});

test('install links into both roots; a second install changes nothing', () => {
  const { home, skillsDir } = fixture();
  const first = installSkills({ home, skillsDir });
  assert.deepEqual(first.map((r) => r.result), ['linked', 'linked']);
  for (const root of ['.agents', '.claude']) {
    const dest = path.join(home, root, 'skills', 'align');
    assert.equal(fs.realpathSync(dest), fs.realpathSync(path.join(skillsDir, 'align')));
    assert.ok(fs.existsSync(path.join(dest, 'SKILL.md')));
  }
  assert.deepEqual(installSkills({ home, skillsDir }).map((r) => r.result), ['already', 'already']);
  assert.deepEqual(listSkills({ home, skillsDir }).map((r) => r.state), ['linked', 'linked']);
});

test("another install of the same skill is left alone by install and remove", () => {
  const { home, skillsDir } = fixture();
  const theirs = path.join(home, '.agents', 'skills', 'align');
  fs.mkdirSync(theirs, { recursive: true });
  fs.writeFileSync(path.join(theirs, 'SKILL.md'), 'rapid-toolkit copy');
  assert.deepEqual(installSkills({ home, skillsDir }).map((r) => r.result), ['skipped', 'linked']);
  assert.deepEqual(removeSkills({ home, skillsDir }).map((r) => r.result), ['kept', 'removed']);
  assert.equal(fs.readFileSync(path.join(theirs, 'SKILL.md'), 'utf8'), 'rapid-toolkit copy');
  assert.equal(fs.existsSync(path.join(home, '.claude', 'skills', 'align')), false);
});

test('glass skills: list → install → remove, and an unknown subcommand is usage', () => {
  const { home, skillsDir } = fixture();
  const lines = [];
  const out = (l) => lines.push(l);
  assert.equal(skillsCmd([], { out, home, skillsDir }), 0);
  assert.match(lines.join('\n'), /not installed[\s\S]*glass skills install/);
  lines.length = 0;
  assert.equal(skillsCmd(['install'], { out, home, skillsDir }), 0);
  assert.equal(lines.filter((l) => l.startsWith('linked')).length, 2);
  lines.length = 0;
  assert.equal(skillsCmd(['remove'], { out, home, skillsDir }), 0);
  assert.equal(lines.filter((l) => l.startsWith('removed')).length, 2);
  assert.equal(skillsCmd(['bogus'], { out, home, skillsDir }), 2);
});
