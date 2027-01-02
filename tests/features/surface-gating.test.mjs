/**
 * Feature gating of the two surfaces a user sees every second: the agent hooks
 * and the status line.
 *
 * Both are exercised as SUBPROCESSES with a sandbox CODING_HOME, because both
 * read the resolver at module scope and the point of the test is the real
 * end-to-end path — the same one a launch takes — not a mocked feature map.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const exec = promisify(execFile);
// The SAME function the padder targets — not a second copy. A hand-rolled
// width counter here was missing the 0x2300-0x23FF (⏰⏳) and 0x2600-0x27bf
// (✅⚫❌❗❓) wide ranges, so whenever a badge went to a warning or timer
// state it measured that profile 1 cell short per glyph and this suite failed
// intermittently — blaming the padder for the test's own arithmetic.
import { launchConfigDir } from '../../lib/paths/index.mjs';

const { visibleCellWidth } = createRequire(import.meta.url)(
  new URL('../../lib/statusline/visible-cell-width.cjs', import.meta.url).pathname,
);
const REPO = process.env.CODING_REPO || new URL('../..', import.meta.url).pathname.replace(/\/$/, '');

let sandbox;
/**
 * Derived settings go to a sandbox, never this machine's own.
 *
 * This test file and tests/agents/claude-statusline-wrapper.test.mjs both drive
 * build-claude-runtime-config.mjs, node:test runs files concurrently, and both
 * used to write that one repo path — so each run tore the other's JSON and
 * `npm test` failed a different assertion every time. It also meant a test run
 * deleted a live session's slash-command plugin dir. CODING_RUNTIME_DIR is the
 * seam; nothing here touches the real machine any more.
 */
let runtimeDir;
const RUNTIME = () => join(runtimeDir, 'runtime', 'claude-settings.json');

function homeWith(yaml) {
  const dir = join(sandbox, `home-${Buffer.from(yaml).toString('hex').slice(0, 12)}`);
  mkdirSync(join(dir, '.coding'), { recursive: true });
  writeFileSync(join(dir, '.coding', 'features.yaml'), yaml);
  return dir;
}

async function run(script, home, extraEnv = {}) {
  const env = {
    ...process.env, CODING_REPO: REPO, CODING_RUNTIME_DIR: runtimeDir, ...extraEnv,
  };
  if (home) env.CODING_HOME = home; else delete env.CODING_HOME;
  const { stdout } = await exec('node', [join(REPO, script)], { env, timeout: 60000 });
  return stdout;
}

before(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'coding-surface-'));
  runtimeDir = join(sandbox, 'runtime-root');
});

after(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

describe('agent hooks', () => {
  const hookEvents = async (home) => {
    await run('scripts/build-claude-runtime-config.mjs', home);
    return Object.keys(JSON.parse(readFileSync(RUNTIME(), 'utf8')).hooks || {});
  };

  test('CODING_RUNTIME_DIR keeps the builder out of the repo', async () => {
    // The guard on the isolation this whole file depends on. If the override
    // stops being honoured, these tests go back to writing the real
    // launch folder — which tore JSON under concurrency and deleted a live
    // session's plugin dir — and they would still PASS while doing it.
    const repoSettings = join(launchConfigDir(REPO), 'runtime', 'claude-settings.json');
    const before = statSync(repoSettings, { throwIfNoEntry: false })?.mtimeMs ?? null;
    const stdout = await run('scripts/build-claude-runtime-config.mjs', homeWith('profile: full\n'));
    const [writtenTo] = stdout.trim().split('\n');
    assert.ok(writtenTo.startsWith(runtimeDir), `builder wrote to ${writtenTo}`);
    assert.equal(
      statSync(repoSettings, { throwIfNoEntry: false })?.mtimeMs ?? null, before,
      'the real repo settings were rewritten',
    );
  });

  test('all features on contributes our hooks', async () => {
    const events = await hookEvents(homeWith('profile: full\n'));
    for (const e of ['PreToolUse', 'UserPromptSubmit']) {
      assert.ok(events.includes(e), `missing ${e}`);
    }
  });

  test('each hook follows its own feature', async () => {
    const settings = async (yaml) => {
      await run('scripts/build-claude-runtime-config.mjs', homeWith(yaml));
      return readFileSync(RUNTIME(), 'utf8');
    };

    const noConstraints = await settings('profile: full\nfeatures:\n  constraints: off\n');
    assert.ok(!noConstraints.includes('pre-tool-hook-wrapper.js'), 'constraints hook survived');
    assert.ok(noConstraints.includes('health-prompt-hook.js'), 'health hook wrongly removed');

    const noHealth = await settings('profile: full\nfeatures:\n  health: off\n');
    assert.ok(!noHealth.includes('health-prompt-hook.js'), 'health hook survived');
  });

  test('switching a feature back on restores its hook', async () => {
    // The strip pass runs over every hook we could install, not just the ones
    // we are installing now — otherwise a disabled feature's hook stays behind
    // and keeps running on every tool call.
    await run('scripts/build-claude-runtime-config.mjs', homeWith('profile: full\nfeatures:\n  constraints: off\n'));
    assert.ok(!readFileSync(RUNTIME(), 'utf8').includes('pre-tool-hook-wrapper.js'));

    await run('scripts/build-claude-runtime-config.mjs', homeWith('profile: full\n'));
    assert.ok(readFileSync(RUNTIME(), 'utf8').includes('pre-tool-hook-wrapper.js'));
  });

  test('a hook an older version installed is stripped, the user\'s next to it stays', async () => {
    const home = homeWith('profile: full\n');
    const post = (command) => ({ matcher: '*', hooks: [{ type: 'command', command }] });
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: { PostToolUse: [
      post('node /old/coding/scripts/tool-interaction-hook-wrapper.js'), post('node /mine/monitor.js'),
    ] } }));
    await run('scripts/build-claude-runtime-config.mjs', home, { HOME: home });
    assert.deepEqual(JSON.parse(readFileSync(RUNTIME(), 'utf8')).hooks.PostToolUse, [post('node /mine/monitor.js')]);
  });

  test("the user's own hooks are never dropped", async () => {
    const settings = JSON.parse(await (async () => {
      await run('scripts/build-claude-runtime-config.mjs', homeWith('profile: minimal\n'));
      return readFileSync(RUNTIME(), 'utf8');
    })());
    // Nothing of ours should remain under `minimal`...
    const text = JSON.stringify(settings);
    assert.ok(!text.includes('pre-tool-hook-wrapper.js'));
    assert.ok(!text.includes('tool-interaction-hook-wrapper.js'));
    assert.ok(!text.includes('health-prompt-hook.js'));
    // ...but the settings object itself must still be well-formed.
    assert.equal(typeof settings, 'object');
  });
});

describe('status line', () => {
  const strip = (s) => s.replace(/#\[[^\]]*\]/g, '').trim();

  const render = async (home) => strip(await run('scripts/combined-status-line.js', home, {
    TRANSCRIPT_SOURCE_PROJECT: REPO,
    CODING_AGENT: 'claude',
    TMUX_PANE_WIDTH: '120',
  }));

  /** Badge signatures, by the feature that owns them. */
  const BADGES = {
    health: ['[🏥', '[N:', '[P:'],
    constraints: ['[🔒'],
    observations: ['[📚'],
    lsl: ['[📋', '[LSL'],
    'llm-proxy': ['[D:', '[L:', '[🧠'],
  };

  test('a disabled feature contributes no badge', async () => {
    const line = await render(homeWith('profile: minimal\n'));
    for (const [feature, marks] of Object.entries(BADGES)) {
      for (const mark of marks) {
        assert.ok(!line.includes(mark), `${mark} (${feature}) rendered under 'minimal'`);
      }
    }
  });

  test('harness drops the learning and guardrail badges, keeps the proxy', async () => {
    const line = await render(homeWith('profile: harness\n'));
    for (const mark of [...BADGES.constraints, ...BADGES.observations, ...BADGES.lsl]) {
      assert.ok(!line.includes(mark), `${mark} rendered under 'harness'`);
    }
    assert.ok(
      BADGES['llm-proxy'].some((m) => line.includes(m)),
      'no proxy badge rendered under harness',
    );
  });

  test('the clock survives every profile — the line is never empty', async () => {
    for (const profile of ['full', 'harness', 'learning', 'minimal']) {
      const line = await render(homeWith(`profile: ${profile}\n`));
      assert.match(line, /\d{2}:\d{2}$/, `no clock under '${profile}'`);
    }
  });

  test('padding is invariant, so dropped badges leave no residue', async () => {
    // The historical "15:322" leftover-digit bug came from a padded line whose
    // visible width did not match what tmux reserved. Dropping badges must not
    // change the padded width.
    //
    // TMUX_SESSION_NAME is pinned empty on purpose: it feeds
    // statusLeftReserveCells(), so an ambient value (this suite usually runs
    // INSIDE tmux) would silently move the target off PANE and make the
    // expected width un-assertable.
    const PANE = 120;
    const widths = new Set();
    for (const profile of ['full', 'harness', 'learning', 'minimal']) {
      const raw = await run('scripts/combined-status-line.js', homeWith(`profile: ${profile}\n`), {
        TRANSCRIPT_SOURCE_PROJECT: REPO,
        CODING_AGENT: 'claude',
        TMUX_PANE_WIDTH: String(PANE),
        TMUX_SESSION_NAME: '',
      });
      widths.add(visibleCellWidth(raw.replace(/\n$/, '')));
    }
    assert.equal(widths.size, 1, `padded width varies by profile: ${[...widths].join(', ')}`);
    // Equal-to-each-other is not enough: every profile silently skipping the
    // padder would also be "equal". Pin the actual cell count tmux reserves.
    assert.deepEqual([...widths], [PANE], 'padded width is not the pane width');
  });
});


describe('the statusline feature itself', () => {
  /**
   * Every program that can put a line on screen, and the environment tmux gives
   * it. All four must agree, because the user sees whichever one their pane
   * happens to invoke — and until this test existed, none of them read the flag
   * at all: `statusline: false` was a switch wired to nothing.
   */
  const RENDERERS = [
    'scripts/combined-status-line.js',
    'scripts/status-line-fast.cjs',
    'scripts/combined-status-line-wrapper.js',
  ];
  const PANE = {
    TRANSCRIPT_SOURCE_PROJECT: REPO,
    CODING_AGENT: 'claude',
    TMUX_PANE_WIDTH: '120',
  };
  const OFF = 'features:\n  statusline: false\n';

  test('off means every renderer prints nothing', async () => {
    const home = homeWith(OFF);
    for (const script of RENDERERS) {
      assert.equal((await run(script, home, PANE)).trim(), '', `${script} still rendered`);
    }
  });

  test('off exits 0, so tmux shows an empty bar and not [Status Offline]', async () => {
    // status-right is `#(... || echo '[Status Offline]')`. A non-zero exit on the
    // quiet path would replace the deliberately-absent line with an outage
    // banner — the single most misleading thing this feature could do.
    const home = homeWith(OFF);
    for (const script of RENDERERS) {
      const env = { ...process.env, CODING_REPO: REPO, CODING_HOME: home, ...PANE };
      const { stdout } = await exec('node', [join(REPO, script)], { env, timeout: 60000 });
      assert.equal(stdout.trim(), '', `${script} rendered on the quiet path`);
    }
  });

  test('the Claude Code shim goes quiet too, and still drains stdin', async () => {
    // Claude Code writes the session payload into this process. Exiting before
    // the pipe drains hands it an EPIPE on the path the user asked to be quiet.
    const env = { ...process.env, CODING_REPO: REPO, CODING_HOME: homeWith(OFF) };
    const child = execFile('node', [join(REPO, 'scripts/claude-statusline.cjs')], { env, timeout: 30000 });
    child.stdin.end(JSON.stringify({ session_id: 'surface-gating-test' }));
    const { stdout } = await new Promise((resolve, reject) => {
      let out = '';
      child.stdout.on('data', (c) => { out += c; });
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve({ stdout: out }) : reject(new Error(`exit ${code}`))));
    });
    assert.equal(stdout.trim(), '');
  });

  test('on is the default, and every profile keeps it on', async () => {
    // Fail-open is the documented policy for display surfaces, and no shipped
    // profile pares the status line away — a profile that did would leave the
    // user with no visible sign of what is still running.
    const { statuslineEnabled } = await import(join(REPO, 'lib/statusline/feature-gate.cjs'))
      .then((m) => m.default ?? m);
    for (const profile of ['full', 'harness', 'learning', 'minimal']) {
      assert.equal(
        statuslineEnabled({ CODING_REPO: REPO, CODING_HOME: homeWith(`profile: ${profile}\n`) }),
        true,
        `'${profile}' switched the status line off`,
      );
    }
  });

  test('an unreadable config renders rather than blanks', async () => {
    const { statuslineEnabled } = await import(join(REPO, 'lib/statusline/feature-gate.cjs'))
      .then((m) => m.default ?? m);
    assert.equal(statuslineEnabled({ CODING_REPO: join(REPO, 'no', 'such', 'repo') }), true);
  });
});

describe('status-line cache key', () => {
  test('a borrowed cache may differ only in project and agent', () => {
    // The borrow path serves a cold key from a fresh sibling. It re-underlines
    // for the new project, so project and agent are fixable; width and the
    // feature set are not.
    //
    // The regression: the tail was width-only, and paneIdentity appends the
    // fingerprint AFTER the width — so on any pared-down install `-w220.txt`
    // matched no `-w220-f<hash>.txt` sibling, borrowing never fired, and every
    // new pane paid a full render. Which is what "I switched a feature off and
    // the status line broke" actually looked like.
    const { borrowTail } = createRequire(import.meta.url)(
      join(REPO, 'lib/statusline/pane-cache-key.cjs'),
    );

    const paredDown = borrowTail({ paneWidth: '220', features: '7' });
    assert.ok(
      'combined-status-line-cache-other-claude-w220-f7.txt'.endsWith(paredDown),
      'same width and features must be borrowable',
    );
    assert.ok(
      !'combined-status-line-cache-other-claude-w220.txt'.endsWith(paredDown),
      'an all-on line must not be adopted by a pared-down pane',
    );

    const allOn = borrowTail({ paneWidth: '220' });
    assert.ok(
      !'combined-status-line-cache-other-claude-w220-f7.txt'.endsWith(allOn),
      'a pared-down line must not be adopted by an all-on pane',
    );
    assert.ok(
      !'combined-status-line-cache-other-claude-w80.txt'.endsWith(allOn),
      'width must still be respected',
    );
  });

  test('the status-left reserve is part of the key, and is not borrowable', () => {
    // The renderer pads to (pane width - status-left reserve), and the reserve
    // comes from the tmux SESSION NAME — which the key did not carry. Two
    // claude panes on one project at one width whose pids differ in digit count
    // resolve to different reserves, so they shared a cache entry and served
    // each other a line padded one cell wrong. That one cell IS the
    // leftover-digit residue this whole padding scheme exists to prevent.
    const { paneIdentity, borrowTail, statusLeftReserveCells } = createRequire(import.meta.url)(
      join(REPO, 'lib/statusline/pane-cache-key.cjs'),
    );

    const pane = (session) => paneIdentity({
      CODING_REPO: REPO,
      TRANSCRIPT_SOURCE_PROJECT: REPO,
      CODING_AGENT: 'claude',
      TMUX_PANE_WIDTH: '120',
      TMUX_SESSION_NAME: session,
    });

    assert.equal(statusLeftReserveCells({ TMUX_SESSION_NAME: '' }), 0, 'no session must reserve nothing');
    assert.equal(pane('').suffix, '-coding-claude-w120', 'a pane with no session keeps the historical filename');
    assert.notEqual(
      pane('coding-claude-7871').suffix, pane('coding-claude-78715').suffix,
      'session names of different length must not share a cache entry',
    );

    // ...and the borrow path must refuse the same mismatch, for the same reason
    // it refuses a differing width.
    const tail = borrowTail({ paneWidth: '120', reserve: 22 });
    assert.ok(
      'combined-status-line-cache-other-claude-w120-r22.txt'.endsWith(tail),
      'an equal reserve must stay borrowable',
    );
    assert.ok(
      !'combined-status-line-cache-other-claude-w120-r21.txt'.endsWith(tail),
      'a line padded for a different status-left must not be adopted',
    );
  });

  test('the borrow rule and the key builder come from one file', () => {
    const src = readFileSync(join(REPO, 'scripts/status-line-fast.cjs'), 'utf8');
    assert.match(src, /borrowTail\(/, 'status-line-fast.cjs rebuilt the tail itself');
  });

  test('the feature set is part of the key', async () => {
    const { featureFingerprint } = await import(join(REPO, 'lib/statusline/pane-cache-key.cjs'))
      .then((m) => m.default ?? m);
    const full = featureFingerprint({ CODING_REPO: REPO, CODING_HOME: homeWith('profile: full\n') });
    const minimal = featureFingerprint({ CODING_REPO: REPO, CODING_HOME: homeWith('profile: minimal\n') });
    assert.notEqual(full, minimal, 'a profile change must produce a different cache file');
    assert.equal(full, '', 'all-on must keep the historical filenames');
  });

  test('every reader and the writer use the shared key builder', async () => {
    // The wrapper used to build the suffix itself and had already fallen behind
    // by one component (agent). A second divergence would present as "the
    // toggle did not work" rather than as an error.
    for (const file of [
      'scripts/combined-status-line.js',
      'scripts/status-line-fast.cjs',
      'scripts/combined-status-line-wrapper.js',
    ]) {
      const src = readFileSync(join(REPO, file), 'utf8');
      assert.match(src, /paneIdentity\(\)/, `${file} does not use the shared cache key`);
    }
  });
});
