// the sealed box (glass ab --box, kgbench --box, experiment-run --box): the container's command line, the login it gets, and nothing more.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BOX_HOME, MCP_RELAY_IN_BOX, boxPath, boxSupport, boxedCommand, bridgeAddress, engineReach, stageHostConfig, startBoxNet, toBoxUrls } from '../lib/sealed-box/box.mjs';
import { claudeAccount, stage, writeBack } from '../lib/sealed-box/stage.mjs';
import { experimentFromArgs } from '../lib/glass/ab-cli.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-box-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('host paths and loopback URLs as the box sees them', () => {
  assert.equal(boxPath('/Users/me/x', 'darwin'), '/Users/me/x');
  assert.equal(boxPath('C:\\Users\\me\\x', 'win32'), '/c/Users/me/x');
  assert.equal(toBoxUrls('http://127.0.0.1:12445'), 'http://host.docker.internal:12445');
  assert.equal(toBoxUrls('http://glass:t%2Fk@127.0.0.1:12445'), 'http://glass:t%2Fk@host.docker.internal:12445');
  assert.equal(toBoxUrls('{"a":"http://localhost:1/relay/x","b":"https://api.example.com"}'), '{"a":"http://host.docker.internal:1/relay/x","b":"https://api.example.com"}');
  assert.equal(toBoxUrls('http://127.0.0.10:1'), 'http://127.0.0.10:1', 'only loopback itself');
});

test('support: docker, the image, and a login volume for the agents that need one', () => {
  const answers = (map) => (bin, args) => map[args.slice(0, 2).join(' ')] ?? { status: 0, stdout: '' };
  assert.match(boxSupport({ agent: 'copilot', env: {}, run: answers({}) }).reason, /COPILOT_GITHUB_TOKEN/);
  const none = boxSupport({ agent: 'pi', run: () => ({ error: new Error('spawn ENOENT') }) }).reason;
  assert.match(none, /no container engine is running or installed — install and start Docker or Podman/);
  assert.match(none, /docker: not installed.*podman: not installed/, 'both engines tried, both named');
  assert.match(boxSupport({ agent: 'pi', run: answers({ 'image inspect': { status: 1 } }) }).reason, /coding box build/);
  assert.match(boxSupport({ agent: 'claude', env: {}, run: answers({ 'volume inspect': { status: 1 } }) }).reason, /coding --claude --box/);
  const pi = boxSupport({ agent: 'pi', run: answers({ 'volume inspect': { status: 1 } }) });
  assert.equal(pi.ok, true);
  assert.equal(pi.volume, null, 'pi needs no login from the volume');
  assert.equal(boxSupport({ agent: 'copilot', env: { COPILOT_GITHUB_TOKEN: 't' }, run: answers({}) }).volume, 'coding-box-home');
  // the engine detected, and the sealed limits it will apply
  assert.equal(pi.engine.bin, 'docker');
  assert.deepEqual(pi.limits.applied, { cpus: 2, memory: '4g', pids: 4096 });
});

test('support on podman: the engine is podman, rootless keeps your uid, limits follow its controllers', () => {
  const podman = (bin, args) => {
    if (bin === 'docker') return { error: new Error('spawn docker ENOENT') };
    if (args[0] === '--version') return { status: 0, stdout: 'podman version 6.2.1\n' };
    if (args[0] === 'info') return { status: 0, stdout: 'linux|8|16000000000|true|false|[memory pids]\n' };
    return { status: 0, stdout: '' };
  };
  const s = boxSupport({ agent: 'pi', run: podman, env: {} });
  assert.equal(s.ok, true);
  assert.equal(s.engine.bin, 'podman');
  assert.equal(s.engine.rootless, true);
  assert.deepEqual(s.limits.applied, { cpus: null, memory: '4g', pids: 4096 }, 'no cpu controller delegated: no CPU limit');
  assert.match(s.limits.notes.join(' '), /no cpu cgroup controller/);
  const dir = path.join(tmp, 'podman-trial');
  const work = path.join(dir, 'work');
  fs.mkdirSync(work, { recursive: true });
  const cmd = boxedCommand({
    agent: 'pi', args: [], env: {}, baseEnv: {}, work, dir, name: 'n', box: s, net: { network: 'n', ip: '1.2.3.4' }, platform: 'linux',
  });
  assert.equal(cmd.bin, 'podman');
  assert.match(cmd.args.join(' '), /--userns keep-id --user 0:0/);
  assert.match(cmd.args.join(' '), /--memory 4g --memory-swap 4g --pids-limit 4096/);
});

test('the command line: the copy, a fresh home, the login volume, the gate — and none of the host env', () => {
  const dir = path.join(tmp, 'trial');
  const work = path.join(dir, 'work');
  fs.mkdirSync(path.join(work, 'sub'), { recursive: true });
  const ca = path.join(tmp, 'ca.pem');
  fs.writeFileSync(ca, 'x');
  const ext = path.join(tmp, 'ext.js');
  fs.writeFileSync(ext, '');
  const baseEnv = { PATH: '/usr/bin', HOME: '/Users/me', SECRET_TOKEN: 's3cret', LANG: 'en_US.UTF-8' };
  const env = {
    ...baseEnv, GLASS_TASK_ID: 't1', HTTPS_PROXY: 'http://glass:tok@127.0.0.1:12445', NODE_EXTRA_CA_CERTS: ca,
    GLASS_PI_RELAYS: '{"local-llama":"http://127.0.0.1:12445/relay/tok/local-llama"}', PWD: work, TMPDIR: '/var/folders/x',
  };
  const { bin, args, env: dockerEnv } = boxedCommand({
    agent: 'pi', args: ['-e', ext, '--add-dir', tmp, '-p', 'hello'], env, baseEnv, work, cwd: path.join(work, 'sub'), dir, name: 'glass-ab-x-1', argFiles: [ext],
    box: { image: 'img:1', volume: 'vol', uid: 501, gid: 20 }, net: { network: 'net1', ip: '10.0.0.2' }, read: [ca], piDir: path.join(dir, 'pi-agent'),
    platform: 'darwin', stager: '/glass/lib/sealed-box/stage.mjs',
  });
  assert.equal(bin, 'docker');
  const s = args.join(' ');
  // no capability beyond the entrypoint's, no new privileges (a support built by hand: Docker, no limits)
  assert.match(s, /--cap-drop ALL --cap-add CHOWN --cap-add SETUID --cap-add SETGID --cap-add DAC_READ_SEARCH --security-opt no-new-privileges/);
  assert.ok(!s.includes('--userns'), 'docker: no user namespace flag');
  assert.match(s, /--network net1 --add-host host\.docker\.internal:10\.0\.0\.2/);
  assert.match(s, new RegExp(`--tmpfs ${BOX_HOME}:rw,exec,mode=0700`));
  assert.match(s, /-e CODING_BOX_UID=501 -e CODING_BOX_GID=20/);
  assert.ok(args.includes(`${work}:${work}`), 'the copy, read-write, at its own path');
  assert.ok(args.includes('vol:/mnt/glass-ab/login'), 'the login volume, not as the home');
  assert.ok(args.includes(`${ca}:${ca}:ro`));
  assert.ok(args.includes(`${ext}:${ext}:ro`), 'a file glass names in the arguments is mounted read-only');
  assert.ok(!args.includes(`${tmp}:${tmp}:ro`) && !args.includes(`${tmp}:${tmp}`), 'a path in the user\'s arguments is not: the box sees its copy only');
  // values travel in the docker client's env, named by -e KEY: never on a command line
  const passed = args.filter((a, i) => args[i - 1] === '-e' && !a.includes('='));
  assert.equal(dockerEnv.HTTPS_PROXY, 'http://glass:tok@host.docker.internal:12445');
  assert.equal(dockerEnv.GLASS_PI_RELAYS, '{"local-llama":"http://host.docker.internal:12445/relay/tok/local-llama"}');
  assert.equal(dockerEnv.PI_CODING_AGENT_DIR, path.join(dir, 'pi-agent'));
  assert.equal(dockerEnv.PWD, path.join(work, 'sub'));
  for (const k of ['HTTPS_PROXY', 'GLASS_PI_RELAYS', 'PI_CODING_AGENT_DIR', 'PWD', 'LANG', 'GLASS_TASK_ID']) assert.ok(passed.includes(k), `${k} goes in`);
  for (const k of ['SECRET_TOKEN', 'PATH', 'HOME', 'TMPDIR']) assert.ok(!passed.includes(k), `${k} stays on the host`);
  assert.ok(!args.some((a) => /tok@/.test(a)), 'no token on the command line');
  assert.ok(!args.some((a) => a.startsWith('/Users/me')), 'no mount of the home directory');
  const tail = args.slice(args.indexOf('-w'));
  assert.deepEqual(tail, ['-w', path.join(work, 'sub'), 'img:1', 'node', '/opt/glass-ab/stage.mjs', '--agent', 'pi', '--login', '/mnt/glass-ab/login',
    '--host', '/mnt/glass-ab/host', '--', 'pi', '-e', ext, '--add-dir', tmp, '-p', 'hello']);

  const withToken = { ...baseEnv, COPILOT_GITHUB_TOKEN: 'ghu_x', GH_HOST: 'ghe.example' };
  const cp = boxedCommand({
    agent: 'copilot', args: [], env: withToken, baseEnv: withToken, work, dir, name: 'n',
    box: { image: 'img', volume: null, uid: 1, gid: 1 }, net: { network: 'n', ip: '1.2.3.4' },
  });
  assert.ok(cp.args.includes('COPILOT_GITHUB_TOKEN') && cp.args.includes('GH_HOST'), 'a login given by env goes in, though it is the host\'s own');
  assert.ok(!cp.args.some((a) => a.includes('ghu_x')));
  const claudeCmd = boxedCommand({
    agent: 'claude', args: ['-p', 'x'], env: { ...baseEnv, ANTHROPIC_BASE_URL: 'http://127.0.0.1:12445' }, baseEnv, work, dir, name: 'n',
    box: { image: 'img', volume: null, uid: 1, gid: 1 }, net: { network: 'n', ip: '1.2.3.4' }, platform: 'win32',
  });
  const claude = claudeCmd.args;
  assert.equal(claudeCmd.env.ANTHROPIC_BASE_URL, 'http://host.docker.internal:12445');
  assert.equal(claudeCmd.env.HTTPS_PROXY, 'http://host.docker.internal:3128', "claude's login refresh: the gate's allow-listed proxy");
  assert.ok(claude.includes(`-w`) && claude[claude.indexOf('-w') + 1] === boxPath(work, 'win32'));
  assert.ok(!claude.some((a) => a.endsWith(':/mnt/glass-ab/login')), 'no volume, no login mount');
});

test('staging: the login only — never history, sessions or project state — and a refreshed token written back', () => {
  const login = path.join(tmp, 'volume');
  const home = path.join(tmp, 'home');
  const host = path.join(tmp, 'host');
  const put = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  put(path.join(login, '.claude/.credentials.json'), '{"token":"a"}');
  put(path.join(login, '.claude.json'), JSON.stringify({ oauthAccount: { email: 'me' }, projects: { '/w': { history: ['the answer'] } }, history: ['x'] }));
  put(path.join(login, '.claude/history.jsonl'), 'the answer');
  put(path.join(login, '.claude/projects/-w/s.jsonl'), 'the answer');
  put(path.join(login, '.claude/file-history/f'), 'the answer');
  put(path.join(login, '.copilot/session-state/s/events.jsonl'), 'the answer');
  put(path.join(login, '.local/share/opencode/opencode.db'), 'the answer');
  put(path.join(host, 'opencode/opencode.json'), '{"provider":{}}');

  const copied = stage({ agent: 'claude', login, host, home });
  const files = (d) => fs.readdirSync(d, { recursive: true }).filter((f) => fs.statSync(path.join(d, f)).isFile()).sort();
  assert.deepEqual(files(home), ['.claude.json', path.join('.claude', '.credentials.json'), path.join('.config', 'opencode', 'opencode.json')]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')), { oauthAccount: { email: 'me' } });
  assert.doesNotMatch(claudeAccount('{"projects":{"a":1},"userID":"u"}'), /projects/);

  assert.deepEqual(writeBack({ agent: 'claude', login, home, copied }), [], 'unchanged: nothing written');
  fs.writeFileSync(path.join(home, '.claude/.credentials.json'), '{"token":"b"}');
  assert.deepEqual(writeBack({ agent: 'claude', login, home, copied }), ['.claude/.credentials.json'], 'the box-side path, on every host');
  assert.equal(fs.readFileSync(path.join(login, '.claude/.credentials.json'), 'utf8'), '{"token":"b"}');
  fs.writeFileSync(path.join(home, '.claude/.credentials.json'), '{"tok');
  assert.deepEqual(writeBack({ agent: 'claude', login, home, copied }), [], 'never a half-written file');

  const piHome = path.join(tmp, 'home-pi');
  stage({ agent: 'pi', login, host: path.join(tmp, 'none'), home: piHome });
  assert.deepEqual(fs.existsSync(piHome) ? files(piHome) : [], [], 'pi takes nothing from the volume');
});

test("the host's provider config: pi's agent dir without its sessions, opencode's config with loopback URLs for the box", () => {
  const home = path.join(tmp, 'hosthome');
  const pi = path.join(home, '.pi', 'agent');
  fs.mkdirSync(path.join(pi, 'sessions', 'x'), { recursive: true });
  fs.writeFileSync(path.join(pi, 'sessions', 'x', 's.jsonl'), 'the answer');
  fs.writeFileSync(path.join(pi, 'models.json'), '{"providers":{"rapid-proxy-pi":{"baseUrl":"http://127.0.0.1:12435/v1"}}}');
  fs.writeFileSync(path.join(pi, 'auth.json'), '{}');
  fs.mkdirSync(path.join(pi, 'install', 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(pi, 'install', 'node_modules', 'big.node'), 'host binary');
  fs.mkdirSync(path.join(pi, 'extensions', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(pi, 'extensions', 'a.ts'), '');
  const dir = path.join(tmp, 'staged');
  const { piDir } = stageHostConfig('pi', { env: {}, home, dir });
  assert.deepEqual(fs.readdirSync(piDir).sort(), ['auth.json', 'extensions', 'models.json'], 'no sessions, no installation');
  assert.deepEqual(fs.readdirSync(path.join(piDir, 'extensions')), ['a.ts']);
  assert.match(fs.readFileSync(path.join(piDir, 'models.json'), 'utf8'), /http:\/\/host\.docker\.internal:12435\/v1/, "pi's providers: the box's way to the host");
  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), '{"provider":{"p":{"options":{"baseURL":"http://127.0.0.1:12435/v1"}}}}');
  fs.mkdirSync(path.join(home, '.local', 'share', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(home, '.local', 'share', 'opencode', 'auth.json'), '{"github-copilot":{}}');
  stageHostConfig('opencode', { env: {}, home, dir });
  assert.match(fs.readFileSync(path.join(dir, 'host', 'opencode', 'opencode.json'), 'utf8'), /host\.docker\.internal:12435/);
  const login = path.join(tmp, 'oc-volume');
  fs.mkdirSync(path.join(login, '.local', 'share', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(login, '.local', 'share', 'opencode', 'auth.json'), '{"volume":{}}');
  const boxHome = path.join(tmp, 'oc-home');
  const copied = stage({ agent: 'opencode', login, host: path.join(dir, 'host'), home: boxHome });
  assert.equal(fs.readFileSync(path.join(boxHome, '.local', 'share', 'opencode', 'auth.json'), 'utf8'), '{"github-copilot":{}}', "the host's login wins");
  fs.writeFileSync(path.join(boxHome, '.local', 'share', 'opencode', 'auth.json'), '{"github-copilot":{"refreshed":1}}');
  assert.deepEqual(writeBack({ agent: 'opencode', login, home: boxHome, copied }), [], "the host's login is never written into the volume");
});

test('the command line: --box with its image and volume; not together with --confine', () => {
  const base = ['--agent', 'pi', '--variant', 'a=p/m', '--variant', 'b=p/n', '--prompt', 'x'];
  const dflt = { image: 'coding-agent-box:latest', volume: 'coding-box-home' };
  assert.deepEqual(experimentFromArgs(base).box, dflt, 'the box is the default');
  assert.deepEqual(experimentFromArgs([...base, '--box']).box, dflt);
  assert.equal(experimentFromArgs([...base, '--no-box']).box, null, '--no-box: on this machine');
  assert.equal(experimentFromArgs([...base, '--confine']).box, null, '--confine is the other confinement: no box');
  assert.deepEqual(experimentFromArgs([...base, '--box-image', 'i:2', '--box-home', 'v2']).box, { image: 'i:2', volume: 'v2' });
  assert.throws(() => experimentFromArgs([...base, '--box', '--confine']), /give one/);
  assert.throws(() => experimentFromArgs([...base, '--box-image', 'i:2', '--confine']), /give one/);
  assert.throws(() => experimentFromArgs([...base, '--box', '--no-box']), /give one/);
});

test('reaching the host: by the engine, not the OS — a desktop engine reaches its loopback, a native one gets a forwarder', () => {
  const said = (os) => () => ({ status: 0, stdout: `${os}\n` });
  for (const os of ['Docker Desktop', 'Rancher Desktop WSL Distribution', 'OrbStack']) assert.equal(engineReach({ run: said(os) }).forward, false, os);
  for (const os of ['Ubuntu 24.04.1 LTS', 'Debian GNU/Linux 12 (bookworm)', '']) assert.equal(engineReach({ run: said(os) }).forward, true, os || 'unknown');
});

test("the bridge's address: from the network when it names one, else from its interface", () => {
  const nics = () => ({ docker0: [{ family: 'IPv4', address: '172.18.0.1' }], br0: [{ family: 'IPv6', address: 'fe80::1' }, { family: 'IPv4', address: '10.9.0.1' }] });
  assert.equal(bridgeAddress({ run: () => ({ status: 0, stdout: '172.17.0.1,172.17.0.0/16 |docker0' }), interfaces: nics }), '172.17.0.1');
  assert.equal(bridgeAddress({ run: () => ({ status: 0, stdout: ',172.18.0.0/16 |docker0' }), interfaces: nics }), '172.18.0.1', 'IPAM with a subnet only: the interface');
  assert.equal(bridgeAddress({ run: () => ({ status: 0, stdout: ',10.9.0.0/16 |br0' }), interfaces: nics }), '10.9.0.1');
  assert.equal(bridgeAddress({ run: () => ({ status: 0, stdout: ',172.18.0.0/16 |docker0' }), interfaces: () => ({ lo: [] }) }), '172.18.0.1', 'a bridge with no container yet: the subnet\'s first host');
  assert.equal(bridgeAddress({ run: () => ({ status: 1, stdout: '' }), interfaces: () => ({}) }), null);
});

test('the gate: the ports, MCP relays and stdio relay ports the caller names — and the relay client mounted only then', async () => {
  const calls = [];
  const run = (bin, args) => {
    calls.push(args);
    if (args[0] === 'inspect') return { status: 0, stdout: '10.1.0.2\n' };
    if (args[0] === 'logs') return { status: 0, stdout: '{"ready":true}\n', stderr: '' };
    return { status: 0, stdout: '' };
  };
  const net = await startBoxNet({
    id: 'kg-1', agent: 'claude', image: 'img', ports: [12435], mcp: [{ port: 3851, path: '/mcp', tools: ['get_node', 'query_graph'] }], stdio: [40001],
    env: {}, run, reach: { engine: 'Docker Desktop', forward: false },
  });
  const gate = calls.find((a) => a[0] === 'run').join(' ');
  assert.match(gate, /--forward 12435 --forward 40001 --mcp 3851:\/mcp:get_node,query_graph --connect 3128/);
  assert.deepEqual(net.mcpPorts, [40001]);

  const dir = path.join(tmp, 'gate-trial');
  const work = path.join(dir, 'work');
  fs.mkdirSync(work, { recursive: true });
  const box = { image: 'img', volume: null, uid: 1, gid: 1 };
  const host = { PATH: '/usr/bin', ANTHROPIC_BASE_URL: 'http://127.0.0.1:12435' };
  const withRelay = boxedCommand({ agent: 'claude', args: [], env: host, baseEnv: host, work, dir, name: 'n', box, net, keep: ['ANTHROPIC_BASE_URL'], mcpRelay: '/x/mcp-relay.mjs' });
  assert.ok(withRelay.args.includes(`/x/mcp-relay.mjs:${MCP_RELAY_IN_BOX}:ro`));
  assert.ok(withRelay.args.includes('ANTHROPIC_BASE_URL'), 'kept: the host has the same value, the harness set it on purpose');
  const plain = boxedCommand({ agent: 'claude', args: [], env: host, baseEnv: host, work, dir, name: 'n', box, net: { network: 'n', ip: '1.2.3.4' }, mcpRelay: '/x/mcp-relay.mjs' });
  assert.ok(!plain.args.some((a) => a.includes(MCP_RELAY_IN_BOX)), 'no stdio relay: no client mounted');
  assert.ok(!plain.args.includes('ANTHROPIC_BASE_URL'), 'not kept: the host\'s own value stays out');
});
