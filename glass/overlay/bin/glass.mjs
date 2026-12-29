#!/usr/bin/env node
// bin/glass.mjs — entry point. `glass daemon` sets the measurement environment
// before importing anything that reads it; every other command is lib/glass/cli.mjs.
import net from 'node:net';
import { glassHome, glassPort, daemonEnv } from '../lib/glass/home.mjs';

const argv = process.argv.slice(2);

/**
 * Whether something holds the port. A daemon too busy to answer /health in time looks
 * down to every running session, and each starts another one: those must leave before
 * they open the databases, or they slow down the one that is working.
 */
const portTaken = (port) => new Promise((resolve) => {
  const s = net.connect({ port, host: '127.0.0.1' });
  const done = (taken) => { s.destroy(); resolve(taken); };
  s.once('connect', () => done(true));
  s.once('error', () => done(false));
  s.setTimeout(1000, () => done(true)); // its queue is full
});

if (argv[0] === 'daemon') {
  if (await portTaken(glassPort())) {
    process.stderr.write(`glass daemon: port ${glassPort()} is in use\n`);
    process.exit(1);
  }
  const home = glassHome();
  Object.assign(process.env, daemonEnv(home));
  const { startDaemon, guardRejections } = await import('../lib/glass/daemon.mjs');
  guardRejections((l) => process.stdout.write(`${new Date().toISOString()} ERROR ${l}\n`));
  const idleMin = Number(process.env.GLASS_IDLE_MIN) || 30;
  const retentionDays = Number(process.env.GLASS_RETENTION_DAYS) || 7;
  try {
    const d = await startDaemon({ home, port: glassPort(), idleMs: idleMin * 60_000, retentionDays });
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => d.close());
    await d.closed;
    process.exit(0);
  } catch (err) {
    process.stderr.write(`glass daemon: ${err.code === 'EADDRINUSE' ? `port ${glassPort()} is in use` : err.stack || err}\n`);
    process.exit(1);
  }
} else {
  const { main } = await import('../lib/glass/cli.mjs');
  process.exitCode = await main(argv);
}
