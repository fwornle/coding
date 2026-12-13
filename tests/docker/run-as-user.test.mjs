/**
 * coding-services runs its programs as the host user, not root.
 *
 * Its writable mounts are the host's directories: files root wrote there
 * (graphify's 0600 AST cache) could not be deleted by the user, and
 * `coding update` could not read them to carry .data into the next release.
 * entrypoint.sh takes the ids from the owner of /coding/.data and supervisord
 * starts every program as CODING_RUN_USER. Asserted against the files' text:
 * a test that needs a Docker daemon gets skipped where it matters.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => readFileSync(join(REPO, p), 'utf8');
const supervisord = read('docker/supervisord.conf');
const entrypoint = read('docker/entrypoint.sh');
const dockerfile = read('docker/Dockerfile.coding-services');

describe('coding-services programs run as the host user', () => {
  test('every supervisord program runs as CODING_RUN_USER', () => {
    const sections = supervisord.split(/^(?=\[)/m).filter((s) => s.startsWith('[program:'));
    assert.ok(sections.length >= 8, `only ${sections.length} programs found`);
    for (const s of sections) {
      const name = s.match(/^\[program:([^\]]+)\]/)[1];
      assert.match(s, /^user=%\(ENV_CODING_RUN_USER\)s$/m, `${name} has no user=%(ENV_CODING_RUN_USER)s`);
    }
  });

  test('the image defaults CODING_RUN_USER, so supervisord parses without the entrypoint', () => {
    assert.match(dockerfile, /^ENV CODING_RUN_USER=root$/m);
  });

  test('the entrypoint takes the ids from /coding/.data and exports CODING_RUN_USER', () => {
    assert.match(entrypoint, /stat -c %u:%g \/coding\/\.data/);
    assert.match(entrypoint, /CODING_RUN_USER=node/);
    assert.match(entrypoint, /^export CODING_RUN_USER$/m);
  });

  test('the user is switched before supervisord starts', () => {
    assert.ok(entrypoint.indexOf('export CODING_RUN_USER') < entrypoint.lastIndexOf('exec "$@"'));
  });

  test('a root-owned .data keeps the old behaviour', () => {
    assert.match(entrypoint, /if \[ "\$run_uid" != "0" \]/);
  });
});
