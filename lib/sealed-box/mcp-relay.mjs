// lib/sealed-box/mcp-relay.mjs — a stdio MCP server on the host, reached from a sealed box.
//
// Some MCP servers are a command the agent starts, not a URL: codegraph is
// `docker exec -i coding-services codegraph serve --mcp …`. No box can run that (it has no
// Docker socket, by design). So the host runs it instead, one process per connection, and
// the box gets a stand-in command that carries its stdin and stdout over TCP:
//
//   host:  startStdioRelay({ command, args })  → { port, close }   (127.0.0.1, any free port)
//   gate:  --forward <port>                                         (box.mjs startBoxNet stdio)
//   box:   node MCP_RELAY_IN_BOX <port>                             (this file, as its own main)
//
// The bytes are passed through unchanged: MCP over stdio is newline-delimited JSON-RPC, and
// a TCP stream preserves it. The box can start exactly the command the host bound to that
// port, with the arguments the host chose: nothing it sends can change either.
//
// Node builtins only: this file is mounted into the box on its own.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

/**
 * Serve `command args` on 127.0.0.1: each connection gets its own process, its stdin fed
 * from the connection and its stdout written back. stderr goes to `log`.
 *
 * The relay runs in the caller's event loop. While a box may connect, the caller must not
 * block it (spawnSync, execFileSync of anything slow): the kernel still accepts the
 * connection into the backlog, so the box's client sees a connected socket that never
 * answers, and its MCP client times out with nothing logged anywhere.
 * @returns {Promise<{ port: number, close: () => void }>}
 */
export function startStdioRelay({ command, args = [], env = process.env, cwd = undefined, log = () => {}, spawnFn = spawn }) {
  const children = new Set();
  const server = net.createServer((socket) => {
    const child = spawnFn(command, args, { env, ...(cwd ? { cwd } : {}), stdio: ['pipe', 'pipe', 'pipe'] });
    children.add(child);
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
    child.stderr.on('data', (d) => log(String(d)));
    const end = () => {
      children.delete(child);
      try { child.kill('SIGTERM'); } catch { /* gone */ }
      socket.destroy();
    };
    socket.on('close', end);
    socket.on('error', end);
    child.on('exit', () => { children.delete(child); socket.end(); });
    child.on('error', (err) => { log(`${command}: ${err.message}`); end(); });
    child.stdin.on('error', () => {}); // the server went away mid-write: the exit handler ends it
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      close() {
        for (const c of children) { try { c.kill('SIGTERM'); } catch { /* gone */ } }
        server.close();
      },
    }));
  });
}

/** In the box: stdin → host.docker.internal:<port> → stdout. Exits when either side ends. */
export function connectStdio(port, { host = 'host.docker.internal', stdin = process.stdin, stdout = process.stdout, exit = process.exit } = {}) {
  const socket = net.connect(Number(port), host);
  stdin.pipe(socket);
  socket.pipe(stdout);
  socket.on('error', (err) => { process.stderr.write(`mcp-relay: ${host}:${port}: ${err.message}\n`); exit(1); });
  socket.on('close', () => exit(0));
  stdin.on('end', () => socket.end());
  return socket;
}

// Run as its own main (mounted into the box alone, so no isMainModule import): both sides by
// their real path, so a symlinked release dir or /var → /private/var still matches.
const isMain = () => {
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
};
if (isMain()) {
  const port = process.argv[2];
  if (!/^\d+$/.test(port || '')) {
    process.stderr.write('usage: node mcp-relay.mjs <port>\n');
    process.exit(2);
  }
  connectStdio(port);
}
