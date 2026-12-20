/**
 * lib/network/location-probe.mjs — the N / P facts behind [N:… P:…], shared by
 * the health coordinator and glass. Probes run against injected primitives.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import {
  classifyLocation, observeLocation, networkBadge, networkBadgeTmux, countFunctionalFailures, publishedFunctional,
  readProxyEnabledByUser, probePacResolves, probeProxyFunctional, probeKerberosTicket, requestKerberosTicket, networkProbeIntervalMs, AWAY_NETWORK_PROBE_INTERVAL_MS, probeVpnConnected, isWsl, FUNCTIONAL_FAIL_THRESHOLD, PROXY_PROBE_HOST,
} from '../../lib/network/location-probe.mjs';

describe('classifyLocation', () => {
  it('the Cisco CLI is definitive', () => {
    assert.equal(classifyLocation({ vpnConnected: true, pacResolved: false, onPhysicalCN: false }), 'vpn');
  });
  it('PAC resolves fast → corporate, slow → vpn, not at all → open', () => {
    assert.equal(classifyLocation({ vpnConnected: false, pacResolved: true, onPhysicalCN: true }), 'corporate');
    assert.equal(classifyLocation({ vpnConnected: false, pacResolved: true, onPhysicalCN: false }), 'vpn');
    assert.equal(classifyLocation({ vpnConnected: false, pacResolved: false, onPhysicalCN: false }), 'open');
  });
});

describe('observeLocation', () => {
  it('measures latency only when PAC resolves and the CLI said nothing', async () => {
    let latencyAsked = 0;
    const onSite = async () => { latencyAsked++; return true; };
    assert.equal((await observeLocation({ vpn: async () => true, pac: async () => true, onSite })).observed, 'vpn');
    assert.equal((await observeLocation({ vpn: async () => false, pac: async () => false, onSite })).observed, 'open');
    assert.equal(latencyAsked, 0);
    assert.equal((await observeLocation({ vpn: async () => false, pac: async () => true, onSite })).observed, 'corporate');
    assert.equal(latencyAsked, 1);
  });
});

describe('networkBadge', () => {
  it('N labels and the three P states', () => {
    const up = { proxy_running: true, proxy_functional: true };
    assert.equal(networkBadge({ location: 'corporate', ...up, proxy_enabled_by_user: true }).text, 'N:CN P:ON');
    assert.equal(networkBadge({ location: 'open', ...up }).text, 'N:OPEN P:AUTO');
    assert.equal(networkBadge({ location: 'home', ...up }).n, 'OPEN');
    assert.equal(networkBadge({ location: 'vpn', proxy_running: true, proxy_functional: false }).text, 'N:VPN P:OFF');
    assert.equal(networkBadge(null).text, 'N:?? P:OFF');
  });
  it('warns on CN / VPN without a working proxy only', () => {
    assert.equal(networkBadge({ location: 'vpn' }).warn, true);
    assert.equal(networkBadge({ location: 'open' }).warn, false);
    assert.equal(networkBadge({ location: 'corporate', proxy_running: true, proxy_functional: true }).warn, false);
  });
  it('tmux: the P half is greyed out on OPEN only, where traffic leaves directly', () => {
    const up = { proxy_running: true, proxy_functional: true };
    assert.equal(networkBadgeTmux(networkBadge({ location: 'open', ...up, proxy_enabled_by_user: true })),
      '[N:OPEN #[fg=colour244]P:ON#[fg=default]]');
    assert.equal(networkBadgeTmux(networkBadge({ location: 'home', proxy_running: false })),
      '[N:OPEN #[fg=colour244]P:OFF#[fg=default]]', 'P:OFF does not matter there either');
    const probed = { last_probe_end: '2026-11-18T08:00:00.000Z', internet_reachable: false };
    assert.equal(networkBadgeTmux(networkBadge({ location: 'open', ...up, ...probed })),
      '[N:OPEN #[fg=colour244]P:AUTO#[fg=default] OFFLINE]', 'the tail keeps the normal colour');
    assert.equal(networkBadgeTmux(networkBadge({ location: 'vpn', ...up, proxy_enabled_by_user: true })), '[N:VPN P:ON]', 'on VPN it matters');
    assert.equal(networkBadgeTmux(networkBadge({ location: 'corporate', proxy_running: false })), '[N:CN P:OFF]');
    assert.ok(networkBadgeTmux(networkBadge({ location: 'open', ...up })).startsWith('[N:'), 'still clickable');
  });
  it('WAIT for the minute after a network change, on any network (2026-11-18)', () => {
    const now = Date.parse('2026-11-18T07:54:43.000Z');
    const probed = { last_probe_end: '2026-11-18T07:54:43.000Z', internet_reachable: false };
    const vpn = networkBadge({ location: 'vpn', proxy_running: false, proxy_functional: false, kerberos_ticket: false, ...probed, last_network_change_at: now - 20_000 }, now);
    assert.equal(vpn.text, 'N:VPN P:OFF WAIT', 'a VPN coming up over a new hotspot: waiting, not a ticket or proxy fault');
    assert.equal(vpn.settling, true);
    assert.equal(vpn.warn, true);
    const open = networkBadge({ location: 'open', proxy_running: true, proxy_functional: true, ...probed, last_network_change_at: now - 5_000 }, now);
    assert.equal(open.text, 'N:OPEN P:AUTO WAIT');
    assert.equal(open.offline, false, 'not OFFLINE while it settles');
    const later = networkBadge({ location: 'open', proxy_running: true, proxy_functional: true, ...probed, last_network_change_at: now - 61_000 }, now);
    assert.equal(later.text, 'N:OPEN P:AUTO OFFLINE', 'a minute on, still nothing: that is OFFLINE');
    assert.equal(networkBadge({ location: 'vpn', proxy_running: true, proxy_functional: true, internet_reachable: true, last_probe_end: probed.last_probe_end, last_network_change_at: now - 5_000 }, now).text,
      'N:VPN P:AUTO', 'a change that already forwards shows nothing extra');
  });
  it('OFFLINE off the corporate network when a completed probe found no internet (2026-10-24)', () => {
    const probed = { last_probe_end: '2026-10-24T16:46:00.728Z' };
    const b = networkBadge({ location: 'open', proxy_running: true, proxy_functional: true, internet_reachable: false, ...probed });
    assert.equal(b.text, 'N:OPEN P:AUTO OFFLINE');
    assert.equal(b.offline, true);
    assert.equal(b.warn, true);
    assert.equal(networkBadge({ location: 'open', internet_reachable: false }).offline, false, 'before the first probe it is only the default');
    assert.equal(networkBadge({ location: 'open', internet_reachable: null, ...probed }).offline, false, 'null = not judged');
    const cn = networkBadge({ location: 'corporate', proxy_running: true, proxy_functional: false, internet_reachable: false, kerberos_ticket: false, ...probed });
    assert.equal(cn.text, 'N:CN P:OFF K:NO', 'on CN no direct egress is normal — the ticket is the finding');
  });
  it('K:NO on CN / VPN without a Kerberos ticket — the proxy cannot authenticate', () => {
    const up = { proxy_running: true, proxy_functional: true };
    const b = networkBadge({ location: 'corporate', ...up, kerberos_ticket: false });
    assert.equal(b.text, 'N:CN P:AUTO K:NO');
    assert.equal(b.warn, true);
    assert.equal(networkBadge({ location: 'vpn', ...up, kerberos_ticket: true }).text, 'N:VPN P:AUTO');
    assert.equal(networkBadge({ location: 'vpn', ...up, kerberos_ticket: null }).text, 'N:VPN P:AUTO', 'unknown is not shown');
    assert.equal(networkBadge({ location: 'open', ...up, kerberos_ticket: false }).text, 'N:OPEN P:AUTO', 'off the corporate network it does not matter');
  });
});

describe('functional debounce', () => {
  it('a miss holds the previous value until the threshold confirms it', () => {
    let failures = 0;
    let functional = true;
    for (let i = 1; i <= FUNCTIONAL_FAIL_THRESHOLD; i++) {
      failures = countFunctionalFailures({ raw: false, portListening: true, failures });
      const confirmed = failures >= FUNCTIONAL_FAIL_THRESHOLD;
      functional = publishedFunctional({ raw: false, confirmed, portListening: true, previous: functional });
      assert.equal(functional, i < FUNCTIONAL_FAIL_THRESHOLD, `tick ${i}`);
    }
    assert.equal(countFunctionalFailures({ raw: true, portListening: true, failures }), 0);
  });
  it('a dead port is not debounced, and does not count', () => {
    assert.equal(publishedFunctional({ raw: false, confirmed: false, portListening: false, previous: true }), false);
    assert.equal(countFunctionalFailures({ raw: false, portListening: false, failures: 2 }), 2);
  });
});

describe('probes', () => {
  it('px toggle: an uncommented http_proxy= line in ~/.bash_profile', () => {
    assert.equal(readProxyEnabledByUser({ home: '/h', readFile: () => 'x=1\nhttp_proxy=http://127.0.0.1:3128\n' }), true);
    assert.equal(readProxyEnabledByUser({ home: '/h', readFile: () => '#http_proxy=http://127.0.0.1:3128\n' }), false);
    assert.equal(readProxyEnabledByUser({ home: '/h', readFile: () => { throw new Error('ENOENT'); } }), false);
  });
  it('PAC: dig first; getaddrinfo only when there is no dig', async () => {
    const dig = (out, err) => (file, args, opts, cb) => cb(err || null, out);
    assert.equal(await probePacResolves({ execFile: dig('10.1.2.3\n') }), true);
    assert.equal(await probePacResolves({ execFile: dig('') , lookup: async () => ({ address: '1.1.1.1' }) }), false, 'dig ran: its answer stands');
    assert.equal(await probePacResolves({ host: '', execFile: () => assert.fail('no dig'), lookup: () => assert.fail('no lookup') }), false, 'no corporate host configured: nothing is probed');
    const noDig = Object.assign(new Error('missing'), { code: 'ENOENT' });
    assert.equal(await probePacResolves({ execFile: dig('', noDig), lookup: async () => ({ address: '10.1.2.3' }) }), true);
    assert.equal(await probePacResolves({ execFile: dig('', noDig), lookup: async () => { throw new Error('NXDOMAIN'); } }), false);
  });
  it('proxy functional: a CONNECT tunnel to a host the proxy must carry, nothing sent through it', async () => {
    const net = await import('node:net');
    const answer = (statusLine) => {
      const seen = [];
      const srv = net.createServer((c) => c.once('data', (d) => { seen.push(String(d).split('\r\n')[0]); c.end(statusLine ? `${statusLine}\r\n\r\n` : ''); }));
      return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, seen, port: srv.address().port })));
    };
    assert.equal(PROXY_PROBE_HOST, 'api.github.com', 'not captive.apple.com: on CN that passes while every tunnel is refused');
    for (const [line, ok] of [['HTTP/1.1 200 Connection established', true], ['HTTP/1.1 502 Bad Gateway', false],
      ['HTTP/1.1 407 Proxy Authentication Required', false], [null, false]]) {
      const { srv, seen, port } = await answer(line);
      assert.equal(await probeProxyFunctional({ port }), ok, String(line));
      assert.deepEqual(seen, ['CONNECT api.github.com:443 HTTP/1.1']);
      srv.close();
    }
    assert.equal(await probeProxyFunctional({ port: 1, timeoutMs: 500 }), false, 'nothing listening');
  });
  it('Kerberos: klist -s exit 0 = ticket; non-zero = none; no klist / Windows = unknown', async () => {
    const klist = (err) => (file, args, opts, cb) => { assert.deepEqual([file, args], ['klist', ['-s']]); cb(err); };
    assert.equal(await probeKerberosTicket({ execFile: klist(null), platform: 'darwin' }), true);
    assert.equal(await probeKerberosTicket({ execFile: klist(Object.assign(new Error('exit 1'), { code: 1 })), platform: 'darwin' }), false);
    assert.equal(await probeKerberosTicket({ execFile: klist(Object.assign(new Error('missing'), { code: 'ENOENT' })), platform: 'linux' }), null);
    assert.equal(await probeKerberosTicket({ execFile: () => assert.fail('not run'), platform: 'win32' }), null);
  });
  it('console probes start hidden: no window flashes from the console-less daemon on Windows', async () => {
    const seen = [];
    const spy = (out) => (file, args, opts, cb) => { seen.push([file, opts.windowsHide]); cb(null, out); };
    await probePacResolves({ execFile: spy('10.1.2.3\n') });
    assert.deepEqual(seen, [['dig', true]]);
  });
  it('VPN CLI: "state: Connected" on stdout; no CLI for the platform → false', async () => {
    const fake = (text) => () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.kill = () => {};
      setImmediate(() => { child.stdout.emit('data', text); child.emit('close', 0); });
      return child;
    };
    assert.equal(await probeVpnConnected({ platform: 'darwin', spawn: fake('>> state: Connected\n'), timeoutMs: 50 }), true);
    assert.equal(await probeVpnConnected({ platform: 'darwin', spawn: fake('>> state: Disconnected\n'), timeoutMs: 50 }), false);
    assert.equal(await probeVpnConnected({ platform: 'aix', spawn: () => assert.fail('no spawn') }), false);
  });
  it('VPN CLI that ignores SIGTERM: settles at the deadline from its output, then SIGKILL', async () => {
    // 2026-12-19: `vpn state` ignored SIGTERM for 8 h and the probe, waiting for 'close', never resolved.
    const stuck = (text) => {
      const signals = [];
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.kill = (sig = 'SIGTERM') => { signals.push(sig); if (sig === 'SIGKILL') setImmediate(() => { child.emit('exit', null, sig); child.emit('close', null, sig); }); };
      setImmediate(() => { if (text) child.stdout.emit('data', text); });
      return { spawn: () => child, signals };
    };
    const a = stuck('>> state: Connected\n');
    const t0 = Date.now();
    assert.equal(await probeVpnConnected({ platform: 'darwin', spawn: a.spawn, timeoutMs: 30, killGraceMs: 20 }), true);
    assert.ok(Date.now() - t0 < 1000, 'resolved at the deadline, not on exit');
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(a.signals, ['SIGTERM', 'SIGKILL']);
    const b = stuck('');
    assert.equal(await probeVpnConnected({ platform: 'darwin', spawn: b.spawn, timeoutMs: 30, killGraceMs: 20 }), false);
  });
  it('VPN CLI that exits on its own is not signalled', async () => {
    const signals = [];
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = (sig = 'SIGTERM') => { signals.push(sig); };
    setImmediate(() => { child.stdout.emit('data', '>> state: Connected\n'); child.emit('exit', 0); child.emit('close', 0); });
    assert.equal(await probeVpnConnected({ platform: 'darwin', spawn: () => child, timeoutMs: 30, killGraceMs: 20 }), true);
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(signals, []);
  });
  it('VPN CLI on WSL: the Windows host\'s client, through interop', async () => {
    const seen = [];
    const spy = (bin) => { seen.push(bin); const c = new EventEmitter(); c.stdout = new EventEmitter(); c.kill = () => {}; setImmediate(() => c.emit('close', 0)); return c; };
    await probeVpnConnected({ platform: 'linux', wsl: true, spawn: spy, timeoutMs: 50 });
    await probeVpnConnected({ platform: 'linux', wsl: false, spawn: spy, timeoutMs: 50 });
    assert.deepEqual(seen, ['/mnt/c/Program Files (x86)/Cisco/Cisco Secure Client/vpncli.exe', '/opt/cisco/secureclient/bin/vpn']);
    assert.equal(isWsl({ platform: 'linux', release: '5.15.167.4-microsoft-standard-WSL2', env: {} }), true);
    assert.equal(isWsl({ platform: 'linux', release: '6.8.0-45-generic', env: { WSL_DISTRO_NAME: 'Ubuntu' } }), true);
    assert.equal(isWsl({ platform: 'linux', release: '6.8.0-45-generic', env: {} }), false);
    assert.equal(isWsl({ platform: 'darwin', release: '25.6.0', env: { WSL_DISTRO_NAME: 'x' } }), false);
  });
});

describe('requestKerberosTicket — asks the SSO extension, never waits for it', () => {
  const fake = (listOut, listErr = null) => {
    const calls = [];
    const fn = (cmd, args, opts, cb) => {
      calls.push([cmd, ...args]);
      if (args[0] === '-l') return cb(listErr, listOut);
      // the refresh itself: never call back, as a 12s request would not yet have
    };
    fn.calls = calls;
    return fn;
  };

  it('requests a refresh for every configured realm and resolves without waiting', async () => {
    const ex = fake('[\n  "EUROPE.EXAMPLE.CORP"\n]');
    assert.deepEqual(await requestKerberosTicket({ execFile: ex, platform: 'darwin' }), ['EUROPE.EXAMPLE.CORP']);
    assert.deepEqual(ex.calls[1], ['app-sso', '-a', 'EUROPE.EXAMPLE.CORP', '-R', '-q']);
  });

  it('does nothing where there is no extension or no realm', async () => {
    assert.deepEqual(await requestKerberosTicket({ execFile: fake('', new Error('ENOENT')), platform: 'darwin' }), []);
    assert.deepEqual(await requestKerberosTicket({ execFile: fake('[]'), platform: 'darwin' }), []);
    assert.deepEqual(await requestKerberosTicket({ execFile: fake('not json'), platform: 'darwin' }), []);
  });

  it('is macOS only', async () => {
    const ex = fake('["R"]');
    assert.deepEqual(await requestKerberosTicket({ execFile: ex, platform: 'linux' }), []);
    assert.equal(ex.calls.length, 0);
  });
});

describe('networkProbeIntervalMs — faster only while the corporate path is broken', () => {
  it('15 s when everything works, wherever you are', () => {
    assert.equal(networkProbeIntervalMs({ location: 'vpn', proxy_functional: true, kerberos_ticket: true }), 15_000);
    assert.equal(networkProbeIntervalMs({ location: 'open', proxy_functional: true }), 15_000);
  });
  it('5 s on CN / VPN while the local proxy does not forward', () => {
    assert.equal(networkProbeIntervalMs({ location: 'vpn', proxy_functional: false, kerberos_ticket: true }), 5_000);
    assert.equal(networkProbeIntervalMs({ location: 'corporate', proxy_functional: false }), 5_000);
  });
  it('5 s on CN / VPN while the Kerberos ticket is missing', () => {
    assert.equal(networkProbeIntervalMs({ location: 'vpn', proxy_functional: true, kerberos_ticket: false }), 5_000);
  });
  it('off the corporate network a broken local proxy is no reason to hurry', () => {
    assert.equal(networkProbeIntervalMs({ location: 'open', proxy_functional: false, kerberos_ticket: false }), 15_000);
    assert.equal(networkProbeIntervalMs({}), 15_000);
  });
  it('every 5 min while nobody is at the machine, broken or not', () => {
    assert.equal(AWAY_NETWORK_PROBE_INTERVAL_MS, 300_000);
    assert.equal(networkProbeIntervalMs({ location: 'open', proxy_functional: true }, { away: true }), 300_000);
    assert.equal(networkProbeIntervalMs({ location: 'vpn', proxy_functional: false }, { away: true }), 300_000);
    assert.equal(networkProbeIntervalMs({ location: 'vpn', proxy_functional: false }, { away: false }), 5_000);
  });
});
