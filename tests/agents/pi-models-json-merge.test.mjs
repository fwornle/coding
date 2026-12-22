// tests/agents/pi-models-json-merge.test.mjs
//
// writePiModelsJson (lib/agents/proxy-routing.mjs; run by config/agents/pi.sh's
// agent_pre_launch) must MERGE into an existing models.json rather than replace it.
//
// Why this is a test and not a comment: under CODING_AGENT_SCOPE=global the
// config dir IS the user's own ~/.pi/agent, so the writer's target is a file
// the project does not own. It used to be a plain `cat > "$models_file"`, which
// silently destroyed any provider the user had authored there. The comment
// above agent_pre_launch asserted the opposite ("we never rewrite a
// user-authored ~/.pi/agent/models.json") and had been true only while wrapper
// was the only scope. Code and comment now agree; these tests are what keeps
// them agreeing.
//
// The contract, mirroring writePiSettings for settings.json:
//   a. We own `rapid-proxy-pi` and `qwen-laptop` outright and rewrite them every
//      launch — the proxy port and the qwen base URL
//      move between launches, so a stale entry is worse than no entry.
//   b. Every other provider, and every other top-level key, survives untouched.
//   c. An absent or unparseable file is not an error: we start from {}.
//   d. The scratch file the writer stages through is never left behind.
//
// Strategy: call the writer against a temp dir and read the JSON back. The
// installers further down are still bash: those source pi.sh in a subprocess
// with --norc --noprofile — on macOS /bin/bash sources ~/.bashrc even for
// `bash -c`, which is how a developer's exported CODING_REPO leaks into an
// otherwise isolated env.
//
// Runner: node --test tests/agents/pi-models-json-merge.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writePiModelsJson, writePiSettings, PROXY_AUTO_MODEL, PI_PROXY_AUTO_RESERVE_TOKENS } from '../../lib/agents/proxy-routing.mjs';
import { listModelIds, modelsFor, resolveValue } from '../../config/agents/pi-extensions/coding-model-discovery.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PI_SH = path.resolve(REPO_ROOT, 'config', 'agents', 'pi.sh');

const OURS = ['rapid-proxy-pi', 'qwen-laptop'];

/** Run writePiModelsJson against `cfgDir`. Returns the parsed models.json. */
function writeModels(cfgDir) {
  writePiModelsJson(cfgDir, {});
  return JSON.parse(readFileSync(path.join(cfgDir, 'models.json'), 'utf8'));
}

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-models-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('a fresh config dir gets exactly our two providers', () => {
  withTempDir((dir) => {
    const doc = writeModels(dir);
    assert.deepEqual(Object.keys(doc.providers).sort(), [...OURS].sort());
  });
});

test('a user-authored provider and top-level key survive the merge', () => {
  withTempDir((dir) => {
    writeFileSync(path.join(dir, 'models.json'), JSON.stringify({
      providers: {
        'my-own-ollama': {
          api: 'openai-completions',
          baseUrl: 'http://127.0.0.1:11434/v1',
          models: [{ id: 'llama3', name: 'hand-written', input: ['text'] }],
        },
      },
      userTopLevelKey: 'must survive',
    }, null, 2));

    const doc = writeModels(dir);

    // (b) — the foreign provider is untouched, not merely present.
    assert.equal(doc.providers['my-own-ollama'].models[0].name, 'hand-written');
    assert.equal(doc.providers['my-own-ollama'].baseUrl, 'http://127.0.0.1:11434/v1');
    assert.equal(doc.userTopLevelKey, 'must survive');
    // (a) — ours are there alongside it.
    for (const id of OURS) assert.ok(doc.providers[id], `${id} missing`);
  });
});

test('a stale entry under one of OUR ids is replaced, not merged into', () => {
  withTempDir((dir) => {
    writeFileSync(path.join(dir, 'models.json'), JSON.stringify({
      providers: {
        'rapid-proxy-pi': { api: 'STALE', baseUrl: 'http://127.0.0.1:9999/v1', models: [] },
      },
    }, null, 2));

    const doc = writeModels(dir);
    const ours = doc.providers['rapid-proxy-pi'];
    assert.equal(ours.api, 'openai-completions');
    assert.notEqual(ours.baseUrl, 'http://127.0.0.1:9999/v1');
    assert.ok(ours.models.length > 0, 'stale empty models[] survived');
  });
});

test('the proxy model declares image input, the direct-dial laptop model does not', () => {
  // The proxy's OpenAI shim preserves image_url parts on the OpenAI-native legs,
  // so pi may attach an image there — pi gates on this field in
  // core/tools/read.js (getNonVisionImageNote) and drops the image before the
  // request leaves when it is absent. qwen-laptop is dialled direct, never
  // through that shim, and the llama.cpp build serving it is not a vision model.
  withTempDir((dir) => {
    const doc = writeModels(dir);
    assert.deepEqual(doc.providers['rapid-proxy-pi'].models[0].input, ['text', 'image']);
    assert.deepEqual(doc.providers['qwen-laptop'].models[0].input, ['text']);
  });
});

test('an unparseable existing file is recovered from, not propagated', () => {
  withTempDir((dir) => {
    writeFileSync(path.join(dir, 'models.json'), 'not json at all {{{');
    const doc = writeModels(dir);
    assert.deepEqual(Object.keys(doc.providers).sort(), [...OURS].sort());
  });
});

test('a top-level JSON array is treated as absent rather than crashing', () => {
  withTempDir((dir) => {
    writeFileSync(path.join(dir, 'models.json'), '["not", "an", "object"]');
    const doc = writeModels(dir);
    assert.deepEqual(Object.keys(doc.providers).sort(), [...OURS].sort());
  });
});

test('no scratch or temp files are left behind', () => {
  withTempDir((dir) => {
    writeModels(dir);
    assert.deepEqual(readdirSync(dir).sort(), ['extensions', 'models.json']);
    assert.deepEqual(readdirSync(path.join(dir, 'extensions')).sort(), ['coding-model-discovery.ts', 'coding-proxy-headers.ts']);
    assert.ok(!existsSync(path.join(dir, 'models.json.coding-ours')));
    assert.ok(!existsSync(path.join(dir, 'models.json.tmp')));
  });
});

// ── the routed default and the picker ────────────────────────────────────────

test('the proxy provider defaults to proxy-auto, which the proxy routes by band', () => {
  // Any id the proxy lists is a choice its route honours; proxy-auto is listed
  // by nobody, so the default keeps band routing, classifier and offload.
  withTempDir((dir) => {
    const doc = writeModels(dir);
    assert.deepEqual(doc.providers['rapid-proxy-pi'].models.map((m) => m.id), [PROXY_AUTO_MODEL]);
    writePiSettings(dir);
    const s = JSON.parse(readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    assert.equal(s.defaultProvider, 'rapid-proxy-pi');
    assert.equal(s.defaultModel, PROXY_AUTO_MODEL);
  });
});

test('enabledModels scopes whole providers, each still provider-qualified', () => {
  // A bare id also matches pi's github-copilot login and routes around the
  // proxy; a provider glob cannot, and it takes in every discovered model.
  withTempDir((dir) => {
    writePiSettings(dir);
    const s = JSON.parse(readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    assert.deepEqual(s.enabledModels, ['rapid-proxy-pi/*', 'qwen-laptop/*']);
  });
});

test('proxy-auto compacts early, and a reserve the user set stays', () => {
  // A context grown past the local-demotion ceiling goes to the standard model;
  // compacting at ~80k keeps proxy-auto turns demotable.
  withTempDir((dir) => {
    writePiSettings(dir);
    let s = JSON.parse(readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    assert.equal(s.compaction.modelOverrides['rapid-proxy-pi/proxy-auto'].reserveTokens, PI_PROXY_AUTO_RESERVE_TOKENS);
    s.compaction.enabled = true;
    s.compaction.modelOverrides['rapid-proxy-pi/proxy-auto'].reserveTokens = 50000;
    s.compaction.modelOverrides['other/m'] = { reserveTokens: 1 };
    writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(s));
    writePiSettings(dir);
    s = JSON.parse(readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    assert.equal(s.compaction.modelOverrides['rapid-proxy-pi/proxy-auto'].reserveTokens, 50000);
    assert.equal(s.compaction.modelOverrides['other/m'].reserveTokens, 1);
    assert.equal(s.compaction.enabled, true);
  });
});

// ── the model discovery extension ────────────────────────────────────────────

const SEEDED = {
  api: 'openai-completions',
  baseUrl: 'http://192.0.2.10:8000/v1/',
  apiKey: '$CK',
  headers: { 'x-agent': 'pi' },
  models: [{ id: 'known', name: 'Known', input: ['text', 'image'], contextWindow: 200000, reasoning: true }],
};

test('discovery lists /models with the provider key and headers', async () => {
  let seen = null;
  const fetchImpl = async (url, init) => {
    seen = { url, init };
    return new Response(JSON.stringify({ data: [{ id: 'a' }, { id: 'b' }, { id: 'a' }, {}] }));
  };
  const ids = await listModelIds(SEEDED, { CK: 'k1' }, undefined, fetchImpl);
  assert.deepEqual(ids, ['a', 'b']);
  assert.equal(seen.url, 'http://192.0.2.10:8000/v1/models');
  assert.equal(seen.init.headers.authorization, 'Bearer k1');
  assert.equal(seen.init.headers['x-agent'], 'pi');
});

test('discovery yields nothing when the endpoint fails or does not answer', async () => {
  assert.deepEqual(await listModelIds(SEEDED, {}, undefined, async () => new Response('down', { status: 503 })), []);
  assert.deepEqual(await listModelIds(SEEDED, {}, undefined, async () => { throw new Error('ECONNREFUSED'); }), []);
});

test('discovered models take the configured shape; configured ones keep their own and stay', () => {
  const models = modelsFor(SEEDED, ['new-one', 'known']);
  assert.deepEqual(models.map((m) => m.id), ['known', 'new-one']);
  // A configured id the endpoint does not list (the proxy's proxy-auto) is kept.
  assert.deepEqual(modelsFor(SEEDED, ['other']).map((m) => m.id), ['known', 'other']);
  assert.equal(models[0].name, 'Known');
  assert.equal(models[1].name, 'new-one');
  assert.deepEqual(models[1].input, ['text', 'image']);
  assert.equal(models[1].contextWindow, 200000);
  for (const m of models) assert.ok(m.cost && m.maxTokens, `${m.id} lacks cost/maxTokens`);
});

test('an endpoint that lists nothing leaves the configured models', () => {
  assert.deepEqual(modelsFor(SEEDED, []).map((m) => m.id), ['known']);
  assert.deepEqual(modelsFor({ ...SEEDED, models: [] }, []), []);
});

test('provider values resolve like pi resolves them', () => {
  assert.equal(resolveValue('literal', {}), 'literal');
  assert.equal(resolveValue('$A-${B}', { A: '1', B: '2' }), '1-2');
  assert.equal(resolveValue('$$x', {}), '$x');
  assert.equal(resolveValue('!printf hi', {}), 'hi');
  assert.equal(resolveValue(undefined, {}), '');
});

// ── the one-time backup ──────────────────────────────────────────────────────
//
// models.json is rewritten on EVERY launch (the proxy port moves), so a per-launch backup would litter the config dir. What is
// worth keeping is the original as it stood before this project first touched
// it — the same one-time-original approach install.sh takes with .coding-orig
// and build-claude-runtime-config.mjs with .coding-pre-global.

/** Run the writer and return the backup's contents, or null if absent. */
function backupOf(dir) {
  const p = path.join(dir, 'models.json.coding-orig');
  return existsSync(p) ? readFileSync(p, 'utf8') : null;
}

test('the pre-existing file is backed up once', () => {
  withTempDir((dir) => {
    const original = JSON.stringify({ providers: { mine: { api: 'x' } }, userKey: 'original' });
    writeFileSync(path.join(dir, 'models.json'), original);
    writeModels(dir);
    assert.equal(JSON.parse(backupOf(dir)).userKey, 'original');
  });
});

test('a later launch does NOT overwrite the backup with the merged file', () => {
  withTempDir((dir) => {
    writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ providers: {}, userKey: 'original' }));
    writeModels(dir);
    // Mutate the live file the way a later launch (or the user) would, then
    // launch again. A backup taken per-launch would now say "changed later" and
    // the true original would be gone — which is the whole thing it exists to
    // prevent.
    const live = JSON.parse(readFileSync(path.join(dir, 'models.json'), 'utf8'));
    live.userKey = 'changed later';
    writeFileSync(path.join(dir, 'models.json'), JSON.stringify(live));
    writeModels(dir);
    assert.equal(JSON.parse(backupOf(dir)).userKey, 'original');
  });
});

test('no backup is invented when there was nothing to back up', () => {
  withTempDir((dir) => {
    writeModels(dir);
    assert.equal(backupOf(dir), null);
  });
});

// ── the extension marker guard ───────────────────────────────────────────────
//
// Under global scope the extensions dir is ~/.pi/agent/extensions, which the
// user owns. Our sources carry a line-1 marker and the copy is verbatim, so the
// installer can tell a file it wrote from one the user authored — the same
// contract _pi_write_append_system keeps for APPEND_SYSTEM.md.

/** Run _pi_install_extensions against `cfgDir`. */
function installExtensions(cfgDir) {
  const script = `
_agent_log() { :; }
source "${PI_SH}"
_pi_install_extensions "${cfgDir}"
`;
  const result = spawnSync('bash', ['--norc', '--noprofile', '-c', script], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: process.env.HOME || '/tmp',
      CODING_REPO: REPO_ROOT,
    },
  });
  assert.equal(result.status, 0, `installer failed: ${result.stderr}`);
}

function installSessionLogPrompt(cfgDir, scope = 'wrapper') {
  const script = `
_agent_log() { :; }
source "${PI_SH}"
_pi_install_session_log_prompt "${cfgDir}" "${scope}"
`;
  const result = spawnSync('bash', ['--norc', '--noprofile', '-c', script], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: process.env.HOME || '/tmp',
      CODING_REPO: REPO_ROOT,
    },
  });
  assert.equal(result.status, 0, `prompt installer failed: ${result.stderr}`);
}

test('the canonical /sl prompt is installed for wrapper-scoped pi sessions', () => {
  withTempDir((dir) => {
    installSessionLogPrompt(dir);
    assert.equal(
      readFileSync(path.join(dir, 'prompts', 'sl.md'), 'utf8'),
      readFileSync(path.join(REPO_ROOT, '.claude', 'commands', 'sl.md'), 'utf8'),
    );
  });
});

test('a global user-authored /sl prompt is left untouched', () => {
  withTempDir((dir) => {
    const prompts = path.join(dir, 'prompts');
    mkdirSync(prompts);
    const target = path.join(prompts, 'sl.md');
    writeFileSync(target, 'my session-log workflow\n');
    installSessionLogPrompt(dir, 'global');
    assert.equal(readFileSync(target, 'utf8'), 'my session-log workflow\n');
  });
});

test('extensions install into a fresh dir', () => {
  withTempDir((dir) => {
    installExtensions(dir);
    const files = readdirSync(path.join(dir, 'extensions'));
    assert.ok(files.length > 0, 'nothing installed');
    for (const f of files) {
      const head = readFileSync(path.join(dir, 'extensions', f), 'utf8').split('\n')[0];
      assert.match(head, /managed by coding\/config\/agents\/pi\.sh/, `${f} lacks the marker`);
    }
  });
});

test('a user-authored extension of the same name is left alone', () => {
  withTempDir((dir) => {
    installExtensions(dir);
    const [name] = readdirSync(path.join(dir, 'extensions'));
    const mine = '// my own extension, do not touch\n';
    writeFileSync(path.join(dir, 'extensions', name), mine);
    installExtensions(dir);
    assert.equal(readFileSync(path.join(dir, 'extensions', name), 'utf8'), mine);
  });
});

test('our own previously-installed extension IS refreshed', () => {
  // The guard must not freeze our own file: an outdated copy of an extension we
  // ship is exactly what the installer exists to replace.
  withTempDir((dir) => {
    installExtensions(dir);
    const [name] = readdirSync(path.join(dir, 'extensions'));
    const target = path.join(dir, 'extensions', name);
    const fresh = readFileSync(target, 'utf8');
    writeFileSync(target, '// managed by coding/config/agents/pi.sh\n// stale copy\n');
    installExtensions(dir);
    assert.equal(readFileSync(target, 'utf8'), fresh);
  });
});
