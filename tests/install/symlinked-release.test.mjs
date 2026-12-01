/**
 * A release runs through a symlink: ~/.coding/releases/current → 8.2.0, and
 * every service unit and CLI shim names scripts by the `current` spelling.
 * Node resolves symlinks for the main module's import.meta.url but keeps
 * process.argv[1] as typed, so a raw comparison of the two never matched:
 * the main block was skipped, the process exited 0 with no output, systemd
 * restarted it forever, and `coding guard enroll` printed no link.
 *
 * lib/utils/esm-cli.js isMainModule() compares real paths; these tests run
 * real entry points through a symlinked copy of the repo layout.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
/** Exit codes of the fixture module: it reports by its status, not by printing. */
const MAIN = 10;
const IMPORTED = 11;
let TMP;
let LINK;

before(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'symlinked-release-'));
  LINK = path.join(TMP, 'current');
  fs.symlinkSync(REPO, LINK, 'dir');
});
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const run = (file) => spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 20_000 });

describe('entry points started through a symlinked release dir', () => {
  test('isMainModule: a module run through a symlink is the main module; an imported one is not', { skip: process.platform === 'win32' }, () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'mod-'));
    const helper = path.join(REPO, 'lib', 'utils', 'esm-cli.js');
    fs.writeFileSync(path.join(dir, 'entry.mjs'),
      `import { isMainModule } from ${JSON.stringify(helper)};\nprocess.exitCode = isMainModule(import.meta.url) ? ${MAIN} : ${IMPORTED};\n`);
    fs.writeFileSync(path.join(dir, 'importer.mjs'), "import './entry.mjs';\n");
    const linked = path.join(TMP, `link-${path.basename(dir)}`);
    fs.symlinkSync(dir, linked, 'dir');
    assert.strictEqual(run(path.join(linked, 'entry.mjs')).status, MAIN, 'through the symlink');
    assert.strictEqual(run(path.join(dir, 'entry.mjs')).status, MAIN, 'by its real path');
    assert.strictEqual(run(path.join(linked, 'importer.mjs')).status, IMPORTED, 'imported, not run');
  });

  test('a real CLI (coding-guard) prints its usage through the symlink instead of exiting silently', { skip: process.platform === 'win32' }, () => {
    const res = run(path.join(LINK, 'scripts', 'coding-guard.mjs'));
    assert.strictEqual(res.status, 64, `exit ${res.status}, stderr: ${res.stderr}`);
    assert.match(res.stderr, /usage: coding guard/);
  });

  test('no entry point compares process.argv[1] with import.meta.url by spelling', () => {
    // Every such check must go through isMainModule (or realpath both sides).
    const out = spawnSync('git', ['grep', '-n', '-E', 'process\\.argv\\[1\\].*import\\.meta\\.url|import\\.meta\\.url.*process\\.argv\\[1\\]',
      '--', 'scripts', 'lib', 'src', ':!scripts/glass', ':!scripts/fix-esm-paths.js', ':!lib/utils/esm-cli.js'], { cwd: REPO, encoding: 'utf8' }).stdout;
    const offenders = out.split('\n').filter((l) => l && !/realpathSync/.test(l));
    assert.deepStrictEqual(offenders, []);
  });
});
