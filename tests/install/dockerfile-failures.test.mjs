/**
 * No Dockerfile may hide a failed npm step.
 *
 * docker/Dockerfile.coding-services had `2>/dev/null || true` on every npm
 * install and build. Behind a corporate proxy that produced an image that
 * built, an install that reported success, and a container without the code
 * graph or the dashboards, with the reason discarded. A step that must not
 * fail the build has to say why in a way this test can see; none does today.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** RUN instructions with their continuation lines joined, and the line they start on. */
function runSteps(text) {
  const steps = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*RUN\s/.test(lines[i])) continue;
    const start = i + 1;
    let body = lines[i];
    while (/\\\s*$/.test(lines[i]) && i + 1 < lines.length) body += `\n${lines[++i]}`;
    steps.push({ line: start, body });
  }
  return steps;
}

test('no RUN step running npm/npx discards its failure or its error output', () => {
  const files = execFileSync('git', ['ls-files'], { cwd: REPO, encoding: 'utf8' })
    .split('\n').filter((f) => /(^|\/)Dockerfile[^/]*$/.test(f));
  assert.ok(files.includes('docker/Dockerfile.coding-services'));
  const offenders = [];
  for (const f of files) {
    for (const { line, body } of runSteps(readFileSync(path.join(REPO, f), 'utf8'))) {
      const code = body.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
      if (/\b(npm|npx)\s/.test(code) && /\|\|\s*(true|:)\b|2>\s*\/dev\/null/.test(code)) offenders.push(`${f}:${line}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('the parser sees a masked step (so an empty result above means something)', () => {
  const steps = runSteps('FROM x\nRUN a && \\\n    npm install 2>/dev/null || true\nRUN echo ok\n');
  assert.equal(steps.length, 2);
  assert.match(steps[0].body, /npm install 2>\/dev\/null \|\| true/);
});
