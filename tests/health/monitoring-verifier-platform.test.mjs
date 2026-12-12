/**
 * The monitoring verifier asks the PLATFORM's service manager about the
 * health-coordinator daemon (lib/features/daemons.mjs), not launchd.
 *
 * It used to run `launchctl list` and look for a plist in ~/Library on every
 * platform, so on Linux/WSL steps 1 and 5 always failed and the launcher
 * blocked every session, with the coordinator up and its systemd unit active.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import MonitoringVerifier from '../../scripts/monitoring-verifier.js';

function fakeDaemons({ platform, running = [], installed = [] }) {
  return {
    platform: () => platform,
    listRunning: async () => new Set(running),
    isInstalled: async (name) => installed.includes(name),
    restartHint: (name) => `restart ${name}`,
  };
}

function verifier(daemons) {
  const v = new MonitoringVerifier({ projectPath: '/tmp', daemons });
  v.log = v.success = v.error = v.warn = () => {};
  return v;
}

describe('monitoring verifier: health-coordinator daemon, per platform', () => {
  for (const platform of ['macos', 'linux', 'windows']) {
    test(`${platform}: running + installed passes steps 1 and 5`, async () => {
      const v = verifier(fakeDaemons({ platform, running: ['health-coordinator'], installed: ['health-coordinator'] }));
      assert.equal(await v.verifySystemWatchdog(), true);
      assert.equal(await v.verifyRecoveryTest(), true);
    });
  }

  test('linux: a stopped daemon fails step 1 and names the command that starts it', async () => {
    const v = verifier(fakeDaemons({ platform: 'linux', installed: ['health-coordinator'] }));
    assert.equal(await v.verifySystemWatchdog(), false);
    assert.match(v.results.systemWatchdog.details, /restart health-coordinator/);
  });

  test('linux: a daemon that was never installed fails step 5 and points at repair', async () => {
    const v = verifier(fakeDaemons({ platform: 'linux', running: ['health-coordinator'] }));
    assert.equal(await v.verifyRecoveryTest(), false);
    assert.match(v.results.recoveryTest.details, /coding-features repair/);
  });

  test('no message on Linux mentions launchd', async () => {
    const v = verifier(fakeDaemons({ platform: 'linux' }));
    await v.verifySystemWatchdog();
    await v.verifyRecoveryTest();
    assert.doesNotMatch(JSON.stringify(v.results), /launchd|LaunchAgents|plist/);
  });
});
