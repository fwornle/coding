/**
 * `coding --version` and `coding --help`: answered as the first word, before
 * any startup work, and the help lists every subcommand bin/coding dispatches.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describeVersion } from '../../scripts/coding-version.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = join(REPO, 'bin', 'coding');
const SOURCE = readFileSync(BIN, 'utf8');
const VERSION = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version;

const run = (...argv) => execFileSync('bash', [BIN, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

describe('coding --version', () => {
  for (const flag of ['--version', '-V', 'version']) {
    test(`${flag} prints one line with the package version`, () => {
      const out = run(flag);
      assert.match(out, new RegExp(`^coding ${VERSION.replace(/\./g, '\\.')} \\((release|dev checkout [^)]+)\\)\\n$`));
    });
  }

  test('piped output carries no terminal escape sequence', () => {
    assert.doesNotMatch(run('--version'), /\x1b/);
  });

  test('a tree under the releases dir is a release', () => {
    const home = mkdtempSync(join(tmpdir(), 'coding-version-'));
    const rel = join(home, '.coding', 'releases', '9.9.9');
    mkdirSync(rel, { recursive: true });
    writeFileSync(join(rel, 'package.json'), '{"version":"9.9.9"}');
    assert.equal(describeVersion(rel, { homeDir: home }), 'coding 9.9.9 (release)');
  });

  test('any other tree is a dev checkout, named by path', () => {
    const home = mkdtempSync(join(tmpdir(), 'coding-version-'));
    const dev = join(home, 'src', 'coding');
    mkdirSync(dev, { recursive: true });
    writeFileSync(join(dev, 'package.json'), '{"version":"1.2.3"}');
    assert.match(describeVersion(dev, { homeDir: home }), /^coding 1\.2\.3 \(dev checkout .*src\/coding/);
  });
});

describe('coding --help', () => {
  const help = run('--help');

  test('help, -h and --help print the same text', () => {
    assert.equal(run('-h'), help);
    assert.equal(run('help'), help);
  });

  test('every first-word subcommand bin/coding dispatches is documented', () => {
    const dispatched = [...SOURCE.matchAll(/if \[\[ "\$\{1:-\}" == "([a-z-]+)" \]\]/g)].map((m) => m[1]);
    assert.ok(dispatched.includes('update'), 'bin/coding no longer dispatches update?');
    for (const sub of dispatched) {
      assert.match(help, new RegExp(`^\\s+${sub}\\b`, 'm'), `help does not list "${sub}"`);
    }
  });

  test('update and --version are in the help', () => {
    assert.match(help, /^\s+update --check/m);
    assert.match(help, /--version, -V/);
  });
});
