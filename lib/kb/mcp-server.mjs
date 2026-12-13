#!/usr/bin/env node
/**
 * `knowledge` MCP server (KM roadmap P2) — the seven lib/kb/access.mjs
 * operations as MCP tools, over stdio.
 *
 * NOT registered by default. Every tool schema an agent is offered costs tokens
 * in every context window, and whether agents use these tools at all is what
 * the evaluation (P4) has to show first. Hook injection is the default path
 * (it also comes through here from an agent box: the `coding/inject` method);
 * the `kb` CLI + /kb skill reach the same operations at no per-session cost.
 * Opt in per launch with CODING_KB_MCP=1 (scripts/generate-docker-mcp-config.sh),
 * or wire it into a kgbench arm (`kb mcp-entry` prints the server entry).
 *
 * stdio rather than an HTTP service: nothing runs unless an agent starts it,
 * the session's cwd is the scope (the repo → its teams), and kgbench already
 * relays stdio servers into its box.
 *
 * Protocol: newline-delimited JSON-RPC 2.0 (MCP stdio transport). Only
 * initialize, ping, tools/list and tools/call are needed; tools/list fits one
 * page, so no client can lose tools to an ignored `nextCursor`.
 * stdout carries the protocol only; diagnostics go to stderr.
 */

import readline from 'node:readline';

import { createKbAccess, KbError, FEEDBACK_VERDICTS, PROPOSE_KINDS } from './access.mjs';
import { isMainModule } from '../utils/esm-cli.js';

export const SERVER_NAME = 'knowledge';
/** The non-tool method the knowledge-injection hook uses through a box's relay. */
export const INJECT_METHOD = 'coding/inject';
const SERVER_VERSION = '0.1.0';
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const kbProp = { type: 'string', enum: ['all', 'coding', 'okb'], description: 'Which KB (default all in scope).' };
const idProp = { type: 'string', description: 'A cite (kb://<kb>/<type>/<id>) or an entity id.' };

/** Tool table. Descriptions are kept short on purpose: they are paid for in every context. */
export const TOOLS = [
  {
    name: 'kb_search',
    op: 'search',
    description: 'Search the coding KB and the OKB (operational knowledge). Ranked, cited hits.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        kb: kbProp,
        type: { type: 'string', description: 'Entity type filter, e.g. Insight, Component, Symptom.' },
        category: { type: 'string', enum: ['System', 'Workflow', 'Execution', 'Data', 'Failure', 'Knowledge', 'Organization'], description: 'Shared category across both KBs.' },
        layer: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      required: ['query'],
    },
  },
  {
    name: 'kb_get',
    op: 'get',
    description: 'One entity: description, provenance, trust signals, relations by type.',
    inputSchema: { type: 'object', properties: { id: idProp, kb: kbProp }, required: ['id'] },
  },
  {
    name: 'kb_traverse',
    op: 'traverse',
    description: 'Neighbours of an entity by relation type and direction, depth 1-2.',
    inputSchema: {
      type: 'object',
      properties: {
        id: idProp,
        kb: kbProp,
        relationType: { type: 'string' },
        direction: { type: 'string', enum: ['out', 'in', 'both'] },
        depth: { type: 'integer', minimum: 1, maximum: 2 },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      required: ['id'],
    },
  },
  {
    name: 'kb_retrieve',
    op: 'retrieve',
    description: 'Evidence pack for a question: search, expand one hop, rank, cut to a token budget. Cite what you use.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, kb: kbProp, budget: { type: 'integer', minimum: 200, maximum: 12000 } },
      required: ['query'],
    },
  },
  {
    name: 'kb_rca_lookup',
    op: 'rcaLookup',
    description: 'Failure patterns, root causes and resolutions for a symptom (OKB).',
    inputSchema: {
      type: 'object',
      properties: {
        symptom: { type: 'string' },
        pipeline: { type: 'string', description: 'Domain, e.g. raas or kpifw.' },
        limit: { type: 'integer', minimum: 1, maximum: 20 },
      },
      required: ['symptom'],
    },
  },
  {
    name: 'kb_feedback',
    op: 'feedback',
    description: 'Mark a KB item you used, or found wrong or stale.',
    inputSchema: {
      type: 'object',
      properties: { id: idProp, verdict: { type: 'string', enum: FEEDBACK_VERDICTS }, note: { type: 'string' } },
      required: ['id', 'verdict'],
    },
  },
  {
    name: 'kb_propose',
    op: 'propose',
    description: 'Propose a KB change (held for human review, never applied directly).',
    inputSchema: {
      type: 'object',
      properties: {
        kb: { type: 'string', enum: ['coding', 'okb'] },
        kind: { type: 'string', enum: PROPOSE_KINDS },
        rationale: { type: 'string' },
        entities: {
          type: 'array',
          items: {
            type: 'object',
            properties: { id: { type: 'string' }, name: { type: 'string' }, entityType: { type: 'string' }, description: { type: 'string' } },
            required: ['name', 'entityType'],
          },
        },
        relations: {
          type: 'array',
          description: 'from/to: entity id, cite, or the name of an entity in this proposal.',
          items: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, type: { type: 'string' } }, required: ['from', 'to', 'type'] },
        },
        deletes: { type: 'array', items: { type: 'string' } },
        evidence: { type: 'array', items: { type: 'string' } },
      },
      required: ['rationale'],
    },
  },
];

const listed = TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));

/**
 * Handle one JSON-RPC message. Returns the response object, or null for a notification.
 * @param {object} msg
 * @param {{access: ReturnType<typeof createKbAccess>}} ctx
 */
export async function handleMessage(msg, { access }) {
  const isNotification = msg.id === undefined || msg.id === null;
  const reply = (result) => (isNotification ? null : { jsonrpc: '2.0', id: msg.id, result });
  const fail = (code, message) => (isNotification ? null : { jsonrpc: '2.0', id: msg.id, error: { code, message } });

  switch (msg.method) {
    case 'initialize': {
      const asked = msg.params?.protocolVersion;
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions: 'Coding KB + OKB. Results carry `cite` ids: quote them for what you rely on.',
      });
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: listed });
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === msg.params?.name);
      if (!tool) return fail(-32602, `unknown tool: ${msg.params?.name}`);
      try {
        const result = await access[tool.op](msg.params?.arguments ?? {});
        return reply({ content: [{ type: 'text', text: JSON.stringify(result, null, 1) }] });
      } catch (err) {
        // A tool-level failure is a result the agent can read and act on, not a protocol error.
        const text = err instanceof KbError ? `${err.code}: ${err.message}` : `error: ${err.message}`;
        return reply({ content: [{ type: 'text', text }], isError: true });
      }
    }
    case INJECT_METHOD: {
      // Not a tool: the injection hook's channel out of an agent box (see access.inject).
      try {
        return reply(await access.inject(msg.params ?? {}));
      } catch (err) {
        return fail(-32000, err instanceof KbError ? `${err.code}: ${err.message}` : err.message);
      }
    }
    default:
      return fail(-32601, `method not found: ${msg.method}`);
  }
}

/** Serve on stdin/stdout until stdin closes. */
export function serve({ input = process.stdin, output = process.stdout, access = createKbAccess() } = {}) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const pending = new Set();
  const send = (obj) => { if (obj) output.write(`${JSON.stringify(obj)}\n`); };
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
      return;
    }
    const batch = Array.isArray(msg) ? msg : [msg];
    for (const m of batch) {
      const p = handleMessage(m, { access }).then(send, (err) => {
        process.stderr.write(`[knowledge-mcp] ${err.stack || err.message}\n`);
        send({ jsonrpc: '2.0', id: m.id ?? null, error: { code: -32603, message: err.message } });
      });
      pending.add(p);
      p.finally(() => pending.delete(p));
    }
  });
  return new Promise((resolve) => rl.on('close', () => Promise.allSettled([...pending]).then(resolve)));
}

/**
 * `--cwd <dir>`: scope as if started in <dir>. A box's relay runs this on the
 * HOST (lib/sealed-box/mcp-relay.mjs), where the session's own cwd is not the
 * process's; the host fixes the argument, so the box cannot widen its scope.
 */
export function cwdFromArgv(argv = process.argv.slice(2)) {
  const i = argv.indexOf('--cwd');
  return i >= 0 && argv[i + 1] ? argv[i + 1] : process.cwd();
}

if (isMainModule(import.meta.url)) {
  serve({ access: createKbAccess({ cwd: cwdFromArgv() }) }).then(() => process.exit(0));
}
