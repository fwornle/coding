/**
 * install.sh asks which GitHub instance private history and knowledge repos go
 * to (ask_private_repo_host). Behavioural: the function is cut out of install.sh
 * and run with a throwaway HOME, answers on stdin.
 *
 * Runner: node --test tests/install/private-repo-host.test.mjs
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const INSTALL = readFileSync(join(REPO, 'install.sh'), 'utf8');
const cut = (name) => {
  const m = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm').exec(INSTALL);
  assert.ok(m, `${name} not found in install.sh`);
  return m[0];
};
const root = mkdtempSync(join(tmpdir(), 'private-host-'));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

function ask(answers, { logins = {}, recorded, interactive = true, rerun = false, reconfigure = false, host = '' } = {}) {
  const home = join(root, `home${n += 1}`);
  mkdirSync(join(home, '.config', 'gh'), { recursive: true });
  mkdirSync(join(home, '.coding'), { recursive: true });
  writeFileSync(join(home, '.config', 'gh', 'hosts.yml'), Object.entries(logins).map(([h, u]) => `${h}:\n    user: ${u}\n`).join(''));
  const registry = join(home, '.coding', 'repos.yaml');
  if (recorded) writeFileSync(registry, `host: ${recorded}\nrepos: {}\n`);
  const script = [
    'set -euo pipefail', "PURPLE='' NC=''", 'INSTALLATION_WARNINGS=()',
    'info() { echo "$*"; }; warning() { echo "WARN $*"; }; success() { echo "OK $*"; }',
    `NON_INTERACTIVE=${!interactive} INSTALL_RERUN=${rerun} INSTALL_RECONFIGURE=${reconfigure}`,
    cut('read_or_default'), cut('ask_private_repo_host'), 'ask_private_repo_host',
  ].join('\n');
  const env = { PATH: process.env.PATH, HOME: home, CODING_HOME: home, CODING_REPO: REPO, ...(host ? { CODING_HISTORY_HOST: host } : {}) };
  const r = spawnSync('bash', ['-c', script], { env, input: answers, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const text = existsSync(registry) ? readFileSync(registry, 'utf8') : '';
  return { out: r.stdout + r.stderr, host: /^host: (.*)$/m.exec(text)?.[1] };
}

const BOTH = { 'bmw.ghe.com': 'Corp-Me', 'github.com': 'me' };

describe('which GitHub instance private repos go to', () => {
  test('a login is picked by number, a host by name', () => {
    const r = ask('2\n', { logins: BOTH });
    assert.equal(r.host, 'github.com/me');
    assert.match(r.out, /1\) bmw\.ghe\.com\/Corp-Me\n\s+2\) github\.com\/me/);
    assert.equal(ask('github.com\n', { logins: BOTH }).host, 'github.com');
    assert.equal(ask('github.com/my-org\n', { logins: BOTH }).host, 'github.com/my-org');
  });

  test('Enter takes the suggestion', () => {
    assert.equal(ask('\n', { logins: BOTH }).host, 'bmw.ghe.com/Corp-Me');
    assert.equal(ask('\n', { logins: { 'github.com': 'me' } }).host, 'github.com/me');
  });

  test('without a gh login there, it asks for the account and says how to log in', () => {
    const r = ask('\nme\n');
    assert.equal(r.host, 'github.com/me');
    assert.match(r.out, /gh auth login --hostname github\.com/);
  });

  test('a wrong answer is asked again; skip and end of input record nothing', () => {
    assert.equal(ask('9\n1\n', { logins: BOTH }).host, 'bmw.ghe.com/Corp-Me');
    assert.equal(ask('nonsense\nx\ngithub.com\n', { logins: BOTH }).host, 'github.com');
    assert.equal(ask('skip\n', { logins: BOTH }).host, undefined);
    assert.equal(ask('', { logins: BOTH }).host, undefined);
  });

  test('a re-run keeps the answer; --reconfigure offers it as the default', () => {
    assert.doesNotMatch(ask('', { logins: BOTH, recorded: 'github.com/me', rerun: true }).out, /WHERE SHOULD/);
    const r = ask('\n', { logins: BOTH, recorded: 'github.com/me', rerun: true, reconfigure: true });
    assert.match(r.out, /WHERE SHOULD/);
    assert.equal(r.host, 'github.com/me');
    assert.match(ask('1\n', { logins: BOTH, rerun: true }).out, /WHERE SHOULD/, 'an install older than the question is asked');
  });

  test('unattended: --history-host decides, otherwise nothing is guessed', () => {
    assert.equal(ask('', { logins: BOTH, interactive: false, host: 'github.com' }).host, 'github.com');
    const r = ask('', { logins: BOTH, interactive: false });
    assert.equal(r.host, undefined);
    assert.match(r.out, /WARN No GitHub instance/);
  });

  test('it is asked before the history repo is set up, on every tier', () => {
    const main = INSTALL.slice(INSTALL.indexOf('\nmain() {'));
    assert.ok(main.indexOf('    ask_private_repo_host\n') > main.indexOf('    check_dependencies\n'));
    assert.ok(main.indexOf('    ask_private_repo_host\n') < main.indexOf('    setup_history_repo\n'));
    assert.doesNotMatch(cut('ask_private_repo_host'), /skip_unless_feature/);
  });
});
