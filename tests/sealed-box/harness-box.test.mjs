// The sealed box under the two matrix harnesses: kgbench --box and experiment-run --box.
// No Docker here: every seam that would reach it is injected. What is checked is what each
// harness hands the box, and that a box is always taken down.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { MCP_RELAY_IN_BOX } from '../../lib/sealed-box/box.mjs';
import { startStdioRelay, connectStdio } from '../../lib/sealed-box/mcp-relay.mjs';
import { BOX_KEEP_ENV, openBoxSession } from '../../lib/sealed-box/session.mjs';
import { boxMcpConfig, createKgbenchBox, mcpNeeds } from '../../lib/kgbench/box.mjs';
import { runAgent } from '../../lib/kgbench/runner.mjs';
import { buildSuperviseArgv } from '../../lib/kgbench/kgbench-executor.mjs';
import { buildRunArgv } from '../../lib/experiments/run-launch.mjs';
import { runCell } from '../../lib/experiments/experiment-runner.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-box-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const GRAPHIFY = { type: 'http', url: 'http://localhost:3851/mcp' };
const CODEGRAPH = { command: 'docker', args: ['exec', '-i', 'coding-services', 'codegraph', 'serve', '--mcp', '-p', '/tmp/idx'] };
const ARMS = [
  { id: 'grep', allowedTools: ['Grep', 'Read'], mcpConfig: { mcpServers: {} } },
  { id: 'graphify', allowedTools: ['Read', 'mcp__graphify__query_graph'], mcpConfig: { mcpServers: { graphify: GRAPHIFY } } },
  { id: 'hybrid', allowedTools: ['Read', 'Grep', 'mcp__graphify__get_node', 'mcp__codegraph__search'], mcpConfig: { mcpServers: { graphify: GRAPHIFY, codegraph: CODEGRAPH } } },
];

test('kgbench: what the gate must offer — the loopback HTTP servers with the tools granted, and each stdio server once', () => {
  const needs = mcpNeeds(ARMS);
  assert.deepEqual(needs.http, [{ port: 3851, path: '/mcp', tools: ['get_node', 'query_graph'] }]);
  assert.equal(needs.stdio.length, 1);
  assert.deepEqual([needs.stdio[0].command, ...needs.stdio[0].args], [CODEGRAPH.command, ...CODEGRAPH.args]);
  assert.deepEqual(mcpNeeds([{ id: 'x', allowedTools: [], mcpConfig: { mcpServers: { far: { type: 'http', url: 'https://mcp.example.com/x' } } } }]).http, [],
    'a server not on this host is not relayed');
});

test('kgbench: an arm\'s MCP config as the box sees it — the gate for URLs, the relay client for commands', () => {
  const key = JSON.stringify([CODEGRAPH.command, ...CODEGRAPH.args]);
  const boxed = boxMcpConfig(ARMS[2].mcpConfig, new Map([[key, 40123]]));
  assert.deepEqual(boxed.mcpServers.graphify, { type: 'http', url: 'http://host.docker.internal:3851/mcp' });
  assert.deepEqual(boxed.mcpServers.codegraph, { command: 'node', args: [MCP_RELAY_IN_BOX, '40123'] });
  assert.throws(() => boxMcpConfig(ARMS[2].mcpConfig, new Map()), /no relay for MCP server codegraph/);
});

test('kgbench: the box set-up starts a relay per stdio server, opens one session, and closes both', async () => {
  const relays = [];
  const opened = [];
  const stopped = [];
  const { arms, box } = await createKgbenchBox({
    runId: 'Run_1', agents: ['claude', 'opencode'], arms: ARMS, proxyPort: '12435',
    startRelay: async ({ command }) => { relays.push(command); return { port: 40001, close: () => stopped.push('relay') }; },
    open: async (o) => { opened.push(o); return { describe: { image: 'img', engine: 'Docker Desktop', forwarded_ports: [12435] }, stop: () => stopped.push('session'), command: () => null, routeEnv: async (a, e) => e }; },
  });
  assert.deepEqual(relays, ['docker']);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].id, 'kgbench-Run_1');
  assert.deepEqual(opened[0].stdio, [40001]);
  assert.deepEqual(opened[0].mcp, [{ port: 3851, path: '/mcp', tools: ['get_node', 'query_graph'] }]);
  assert.deepEqual(arms.find((a) => a.id === 'hybrid').mcpConfig.mcpServers.codegraph.args, [MCP_RELAY_IN_BOX, '40001']);
  assert.deepEqual(box.describe.mcp_stdio_relays, [[CODEGRAPH.command, ...CODEGRAPH.args].join(' ')]);
  box.stop();
  assert.deepEqual(stopped.sort(), ['relay', 'session']);

  // a session that cannot open takes the relays it needed with it
  const closed = [];
  await assert.rejects(createKgbenchBox({
    runId: 'r', agents: ['copilot'], arms: ARMS, proxyPort: 1,
    startRelay: async () => ({ port: 1, close: () => closed.push(1) }),
    open: async () => { throw new Error('--box cannot run here — copilot: no token'); },
  }), /copilot: no token/);
  assert.deepEqual(closed, [1]);
});

test('session: refused as a whole when any agent cannot be boxed; nothing started', async () => {
  const nets = [];
  await assert.rejects(openBoxSession({
    id: 'x', agents: ['claude', 'copilot'], proxyPort: 12435,
    support: ({ agent }) => (agent === 'copilot' ? { ok: false, reason: 'export COPILOT_GITHUB_TOKEN' } : { ok: true, image: 'i', volume: 'v', uid: 1, gid: 1 }),
    startNet: async (o) => { nets.push(o); return { stop() {} }; },
  }), /--box cannot run here — copilot: export COPILOT_GITHUB_TOKEN/);
  assert.equal(nets.length, 0);
});

test('session: one network per agent with the proxy port; a command per process, its container removed after', async () => {
  const nets = [];
  const docker = [];
  const work = path.join(tmp, 'tree');
  fs.mkdirSync(work, { recursive: true });
  const session = await openBoxSession({
    id: 'Exp-R1', agents: ['claude', 'claude', 'pi'], proxyPort: '12435', home: path.join(tmp, 'nohome'),
    support: () => ({ ok: true, image: 'img', volume: 'vol', uid: 501, gid: 20 }),
    startNet: async (o) => { nets.push(o); return { network: `net-${o.agent}`, ip: '10.0.0.2', engine: 'Docker Desktop', stop: () => docker.push(['net-stop', o.agent]) }; },
    run: (bin, args) => { docker.push(args); return { status: 0, stdout: args.includes('--export') ? '{".claude/.credentials.json":"{}"}' : '' }; },
  });
  assert.deepEqual(nets.map((n) => [n.id, n.agent, n.llm, n.ports]), [['exp-r1-claude', 'claude', [12435], undefined], ['exp-r1-pi', 'pi', [12435], undefined]],
    'the proxy through the gate\'s model-route filter, never its whole port');

  const hostEnv = { PATH: '/usr/bin', ANTHROPIC_BASE_URL: 'http://127.0.0.1:12435', SECRET: 's' };
  const cmd = session.command({ agent: 'claude', args: ['-p', 'x'], env: { ...hostEnv, TASK_ID: 't1' }, cwd: work, baseEnv: hostEnv });
  assert.equal(cmd.bin, 'docker');
  const passed = cmd.args.filter((a, i) => cmd.args[i - 1] === '-e' && !a.includes('='));
  assert.ok(passed.includes('ANTHROPIC_BASE_URL'), 'routing the harness set goes in even when the host shell has the same value');
  assert.equal(cmd.env.ANTHROPIC_BASE_URL, 'http://host.docker.internal:12435');
  assert.ok(!passed.includes('SECRET') && !passed.includes('PATH'), 'the host\'s own env stays out');
  assert.ok(cmd.args.includes(`${work}:${work}`), 'the tree, at its own path');
  assert.ok(!cmd.args.some((a) => a.startsWith('vol:')), 'the login volume never enters a box an agent runs in');
  assert.ok(cmd.args.some((a) => a.endsWith(':/mnt/glass-ab/login')), 'its own login, copied, does');
  assert.ok(cmd.args.includes('--network') && cmd.args[cmd.args.indexOf('--network') + 1] === 'net-claude');
  assert.ok(BOX_KEEP_ENV.includes('COPILOT_PROVIDER_BASE_URL') && BOX_KEEP_ENV.includes('CODING_KNOWLEDGE_INJECTION'));
  cmd.cleanup();
  assert.deepEqual(docker.at(-1), ['rm', '-f', cmd.name]);
  assert.throws(() => session.command({ agent: 'opencode', args: [], env: {}, cwd: work }), /not opened in this session/);

  const live = session.command({ agent: 'pi', args: [], env: {}, cwd: work, baseEnv: {} });
  session.stop();
  assert.ok(docker.some((a) => a[0] === 'rm' && a[2] === live.name), 'a container still running at stop is removed');
  assert.deepEqual(docker.filter((a) => a[0] === 'net-stop').map((a) => a[1]), ['claude', 'pi']);
});

test('session: copilot is wired to the proxy\'s BYOK seam in a box — its own route is closed there', async () => {
  const session = await openBoxSession({
    id: 'x', agents: ['copilot'], proxyPort: 1,
    support: () => ({ ok: true, image: 'i', volume: null, uid: 1, gid: 1 }),
    startNet: async () => ({ stop() {} }),
  });
  const routed = { COPILOT_PROVIDER_BASE_URL: 'http://127.0.0.1:12435/v1/copilot/t/x' };
  assert.equal(await session.routeEnv('copilot', routed), routed, 'already routed: unchanged');
  const claudeEnv = { A: 1 };
  assert.equal(await session.routeEnv('claude', claudeEnv), claudeEnv);
  session.stop();
});

test('mcp relay: a stdio server on the host, its bytes carried over TCP both ways, one process per connection', async () => {
  const relay = await startStdioRelay({ command: process.execPath, args: ['-e', 'process.stdin.on("data", (d) => process.stdout.write(`echo:${d}`))'] });
  try {
    const got = await new Promise((resolve, reject) => {
      const sock = net.connect(relay.port, '127.0.0.1');
      sock.on('error', reject);
      sock.once('data', (d) => { resolve(String(d)); sock.end(); });
      sock.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
    });
    assert.equal(got, 'echo:{"jsonrpc":"2.0","id":1,"method":"ping"}\n');

    // the box side: stdin → socket → stdout, through the same relay
    const { PassThrough } = await import('node:stream');
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const out = new Promise((resolve) => stdout.once('data', (d) => resolve(String(d))));
    let exited = null;
    const sock = connectStdio(relay.port, { host: '127.0.0.1', stdin, stdout, exit: (c) => { exited = c; } });
    stdin.write('hi\n');
    assert.equal(await out, 'echo:hi\n');
    sock.destroy();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(exited, 0);
  } finally {
    relay.close();
  }
});

test('kgbench runAgent: in a box the command is the box\'s, the answer is read from the mounted tree, the container removed', async () => {
  const cwd = path.join(tmp, 'cell');
  fs.mkdirSync(cwd, { recursive: true });
  const calls = [];
  let cleaned = 0;
  const box = {
    command(o) {
      calls.push(o);
      // stands in for `docker run …`: the agent writes its answer into the mounted tree
      return {
        bin: process.execPath, args: ['-e', 'require("fs").writeFileSync(".ans.md", "the answer")'], env: { ...process.env },
        name: 'kgbench-x-pi-1', cleanup: () => { cleaned += 1; },
      };
    },
  };
  const agent = { id: 'pi', binary: '/host/only/pi', elicitation: 'answer-file', answerFile: '.ans.md', model: 'm', argv: ({ prompt }) => ['-p', prompt] };
  const arm = { id: 'grep', model: 'm', timeoutMs: 30_000, allowedTools: [], mcpConfig: { mcpServers: {} } };
  const r = await runAgent({ prompt: 'q', arm, cwd, env: { PATH: process.env.PATH }, agent, box });
  assert.equal(r.outcome, 'ok', JSON.stringify(r));
  assert.match(r.answer ?? r.result ?? '', /the answer/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].agent, 'pi');
  assert.equal(calls[0].cwd, cwd);
  assert.deepEqual(calls[0].args, ['-p', 'q']);
  assert.equal(calls[0].env.CODING_KNOWLEDGE_INJECTION, '0', 'the cell env, not the host\'s');
  assert.equal(cleaned, 1);
});

test('experiment runCell: in a box the agent is launched through the box command; the container removed even on a throw', async () => {
  const launches = [];
  const routed = [];
  let cleaned = 0;
  const box = {
    async routeEnv(agent, env, o) { routed.push([agent, o.taskId]); return { ...env, ROUTED: '1' }; },
    command(o) { return { bin: 'docker', args: ['run', 'img', o.agent, ...o.args], env: { ...o.env, BOXED: '1' }, name: 'n', cleanup: () => { cleaned += 1; } }; },
  };
  const common = {
    cell: { agent: 'claude', model: 'sonnet', framework: 'straight', env: 'default' }, rep: 0, expId: 'exp-b', goal: 'g', snapshotId: 's',
    restore: async () => ({ worktree: '/tmp/fake-wt', sandboxDataDir: '/tmp/fake-wt/.data' }),
    runMeasurement: async () => 0,
    configureRouting: async (_a, env) => env,
    captureRepoState: () => new Set(),
    box,
  };
  await runCell({ ...common, spawnAgent: async (o) => { launches.push(o); return 'complete'; } });
  assert.equal(launches[0].bin, 'docker');
  assert.deepEqual(launches[0].argv.slice(0, 4), ['run', 'img', 'claude', '-p']);
  assert.equal(launches[0].env.BOXED, '1');
  assert.equal(launches[0].env.ROUTED, '1');
  assert.equal(routed[0][0], 'claude');
  assert.equal(cleaned, 1);
  await runCell({ ...common, spawnAgent: async () => { throw new Error('spawn docker ENOENT'); } }).catch(() => {});
  assert.equal(cleaned, 2, 'removed although the launch threw');
});

test('launchers: kgbench boxes by default; box:false asks for the host, as a switch', () => {
  const base = { run_id: 'r1', set: 'coding-v1' };
  // no flag: kgbench-run's default (the box), or the setting a resumed run started with
  assert.ok(!buildSuperviseArgv(base, 's').includes('--box') && !buildSuperviseArgv(base, 's').includes('--no-box'));
  assert.ok(buildSuperviseArgv({ ...base, box: true }, 's').includes('--box'));
  assert.ok(buildSuperviseArgv({ ...base, box: false }, 's').includes('--no-box'));
  assert.ok(!buildSuperviseArgv({ ...base, box: false }, 's').includes('--box'));
  assert.ok(!buildRunArgv('spec.yaml', 'r1', '/d', {}, 's').includes('--box'));
  assert.ok(buildRunArgv('spec.yaml', 'r1', '/d', { box: true }, 's').includes('--box'));
});

test('kgbench-supervise.sh: --box, --box-image and --box-home reach every pass and survive the detach re-exec', { skip: process.platform === 'win32' }, () => {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const script = path.join(repo, 'scripts', 'kgbench-supervise.sh');
  const bin = path.join(tmp, 'fakebin');
  const argsFile = path.join(tmp, 'node-args');
  fs.mkdirSync(bin, { recursive: true });
  // stands in for node: records the runner's arguments, succeeds; anything else is the real node
  fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\ncase "$1" in scripts/*) ;; *) exec ${JSON.stringify(process.execPath)} "$@" ;; esac\nprintf '%s\\n' "$@" >> ${JSON.stringify(argsFile)}\nexit 0\n`, { mode: 0o755 });
  const runId = `boxtest-${process.pid}`;
  const r = spawnSync(script, ['--run-id', runId, '--set', 'coding-v1', '--reps', '1', '--agents', 'claude,opencode', '--box', '--box-image', 'img:2', '--box-home', 'vol2'], {
    encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, KGBENCH_SUPERVISED: '1', CODING_DATA_HOME: path.join(tmp, 'data-home') }, timeout: 30_000,
  });
  assert.equal(r.status, 0, r.stderr);
  const args = fs.readFileSync(argsFile, 'utf8').trim().split('\n');
  assert.equal(args[0], 'scripts/kgbench-run.mjs');
  assert.ok(args.includes('--box'));
  assert.equal(args[args.indexOf('--box-image') + 1], 'img:2');
  assert.equal(args[args.indexOf('--box-home') + 1], 'vol2');
  // the detach re-exec (not run here: it backgrounds) must carry the same flags
  const text = fs.readFileSync(script, 'utf8');
  const start = text.indexOf('KGBENCH_SUPERVISED=1 nohup');
  const reexec = text.slice(start, text.indexOf('disown', start));
  assert.match(reexec, /\$\{BOX:\+--box\}/);
  assert.match(reexec, /--box-image "\$BOX_IMAGE"/);
  assert.ok(fs.existsSync(path.join(tmp, 'data-home', 'var', 'kgbench', 'runs', runId, 'supervise.status')), 'the run is in the runtime folder');
});
