/**
 * Contract test for the dashboard's offload-gate mirror.
 *
 * `src/components/llm-routing/offload-gates.ts` duplicates the offload block of
 * rapid-llm-proxy's `resolveRoute()`. The duplicate exists for one reason: the
 * diagram must answer "what WOULD happen" for a policy the operator is editing
 * and has not saved, which `/api/llm/routing/resolve` cannot know about.
 *
 * A duplicate of routing logic is exactly the thing this codebase argues against
 * everywhere else, so it is allowed only while something proves it still agrees
 * with the original. That is this file: for EVERY route in the live config, it
 * asks the proxy and the mirror the same question and requires the same answer —
 * the provider that ends up serving, and whether the offload moved it.
 *
 * Fixtures would not do here. The failure this guards against is the proxy
 * changing and the mirror not following, and a fixture written today would agree
 * with a mirror written today forever.
 *
 * Skips when the proxy is not running, so a CI box without the daemon reports
 * "skipped", not "passed".
 */

import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { loadRoutingModules } from '../helpers/dashboard-ts.mjs';

const PORT = process.env.LLM_CLI_PROXY_PORT || '12435';
const BASE = `http://127.0.0.1:${PORT}`;

let gates = null;
let config = null;
let reachable = false;

/**
 * Transpile the TS module so node can import it.
 *
 * Was an absolute `/Users/Q284340/...` require. That never crashed, which is
 * precisely how it hid: the call sits inside the try/catch below, which maps
 * ANY failure to "proxy not reachable", so on every machine but one this file
 * reported a clean SKIP while testing nothing. Shared resolution now finds
 * esbuild via the root devDependency, so a skip here means what it says.
 */
async function loadGates() {
  return loadRoutingModules({
    names: ['offload-gates'],
    entry: 'offload-gates',
    prefix: 'gates-',
  });
}

before(async () => {
  try {
    const r = await fetch(`${BASE}/api/llm/routing`, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return;
    config = await r.json();
    gates = await loadGates();
    reachable = true;
  } catch {
    reachable = false;
  }
});

describe('offload-gates mirrors the proxy', () => {
  test('the defaults pseudo-routes keep their job class', async (t) => {
    if (!gates) gates = await loadGates();
    assert.equal(gates.jobClassOf('defaults.fg-chat'), 'fg-chat');
    assert.equal(gates.jobClassOf('defaults.background'), 'background');
    assert.equal(gates.jobClassOf('fg-chat/pi'), 'fg-chat');
    assert.equal(gates.jobClassOf('bg-consolidator-insight'), 'background');
  });


  test('every live route resolves identically in both', async (t) => {
    if (!reachable) return t.skip('proxy not reachable on :12435');

    const policy = config.semanticRouting;
    // fg_transport is not in the trimmed provider catalogue the API returns, and
    // only claude-code-max has ever carried one. Naming it explicitly is honest
    // about the limit; getting it wrong can only UNDER-report gate 5.
    const hasFgTransport = (id) => id === 'claude-code-max';

    const entries = [
      ...Object.entries(config.routes).map(([k, v]) => ({ key: k, entry: v })),
      // The mirror gets the key the page passes (`defaults.<cls>`, as in
      // token-usage-flow-tab.tsx); the proxy is asked the question that reaches
      // that default. Passing the mirror 'fg-chat' instead hid a jobClassOf()
      // that read `defaults.fg-chat` as background.
      ...Object.entries(config.defaults).map(([cls, v]) => ({
        key: `defaults.${cls}`, job: cls === 'fg-chat' ? 'fg-chat' : 'bg-__unrouted__', entry: v,
      })),
    ];

    const disagreements = [];
    for (const network of ['public', 'corporate']) {
      for (const { key, job, entry } of entries) {
        const isFg = key.startsWith('fg-chat');
        const qs = new URLSearchParams({ job: job ?? (isFg ? 'fg-chat' : key), network });
        if (isFg && key.includes('/')) qs.set('agent', key.split('/')[1]);
        // `from-caller` routes need a concrete band before either side can decide;
        // supply one so the comparison is of the OFFLOAD logic, not of defaulting.
        const band = entry.complexity === 'from-caller' ? 'small' : entry.complexity;
        if (entry.complexity === 'from-caller') qs.set('complexity', 'small');

        const res = await fetch(`${BASE}/api/llm/routing/resolve?${qs}`);
        const proxy = await res.json();

        const mine = gates.evaluateOffload(policy, entry, key, band, network, hasFgTransport);

        if (mine.provider !== proxy.route.provider
            || (mine.offloadedFrom ?? null) !== (proxy.route.offloadedFrom ?? null)) {
          disagreements.push(
            `${network} ${key}: mirror says ${mine.provider}`
            + `${mine.offloadedFrom ? ` (offloaded from ${mine.offloadedFrom})` : ''}`
            + `, proxy says ${proxy.route.provider}`
            + `${proxy.route.offloadedFrom ? ` (offloaded from ${proxy.route.offloadedFrom})` : ''}`
            + `${proxy.route.offloadSkipped ? ` — ${proxy.route.offloadSkipped}` : ''}`);
        }
      }
    }

    assert.deepEqual(disagreements, [],
      `the diagram would draw a different decision than the proxy makes:\n  ${disagreements.join('\n  ')}`);
  });

  test('every reason the proxy is currently emitting maps to a rung', async (t) => {
    if (!reachable) return t.skip('proxy not reachable on :12435');
    const r = await fetch(`${BASE}/api/llm/routing/behaviour?hours=168`);
    const b = await r.json();
    const unclassified = (b.offloadSkips ?? [])
      .filter((s) => gates.rungOfReason(s.reason) === 'unclassified')
      .map((s) => `${s.reason} (×${s.count})`);
    // Not a hard failure of the UI — unclassified renders as its own visible row
    // rather than being silently folded into a neighbour — but it means the proxy
    // has grown a reason string this file has not been taught.
    assert.deepEqual(unclassified, [],
      `offloadSkips reasons with no rung:\n  ${unclassified.join('\n  ')}`);
  });

  test('the ladder is ordered as the proxy short-circuits', async (t) => {
    if (!reachable) return t.skip('proxy not reachable on :12435');
    // Band BEFORE target, and target fusing network-match with enabled, are the
    // two orderings a tidier-looking ladder would get wrong — and would then
    // blame the wrong gate for real recorded calls.
    assert.deepEqual(gates.GATES.map((g) => g.id),
      ['considered', 'route-allows', 'band', 'target', 'target-band', 'scope', 'transport', 'offloaded']);
  });

  test('a target that narrows its bands is refused at its own rung, not the policy rung', async (t) => {
    if (!reachable) return t.skip('proxy not reachable on :12435');
    // Added 2026-09-02 with per-target `offload_bands`. The two band gates are
    // easy to conflate and must not be: rung 2 means "widen the policy", rung 4
    // means "widen THIS endpoint, or declare another for this network". Before
    // targets could narrow, only one of them was reachable.
    const policy = {
      enabled: true,
      offloadBands: ['small', 'medium'],
      targets: [{
        provider: 'qwen-laptop', requireNetwork: 'public', enabled: true,
        scope: ['fg', 'bg'], offloadBands: ['small'],
      }],
    };
    const entry = { provider: 'gh-copilot', complexity: 'from-caller' };
    const never = () => false;

    const small = gates.evaluateOffload(policy, entry, 'fg-chat/pi', 'small', 'public', never);
    assert.equal(small.rung, gates.RUNG_OFFLOADED);
    assert.equal(small.provider, 'qwen-laptop');

    const medium = gates.evaluateOffload(policy, entry, 'fg-chat/pi', 'medium', 'public', never);
    assert.equal(medium.rung, 4, 'the target-band rung, not the policy-band rung');
    assert.match(medium.reason, /takes bands \[small\]/);
    assert.equal(gates.rungOfReason(medium.reason), 4);

    // And the policy rung still answers for a band the policy itself excludes.
    const high = gates.evaluateOffload(policy, entry, 'fg-chat/pi', 'high', 'public', never);
    assert.equal(high.rung, 2);
    assert.equal(gates.rungOfReason(high.reason), 2);
  });

  test('a per-band scope refuses at the scope rung, in the proxy\'s words', async (t) => {
    if (!reachable) return t.skip('proxy not reachable on :12435');
    // Added 2026-12-19. `offload_bands: {small: [fg, bg], medium: [fg]}` arrives
    // as offloadBands + bandScopes; the mirror read only the target's `scope`,
    // so it offloaded medium background work the proxy keeps (18 routes on
    // corporate) and could not classify the proxy's reason for keeping it.
    const policy = {
      enabled: true,
      offloadBands: ['small', 'medium'],
      targets: [{
        provider: 'qwen-local', requireNetwork: 'corporate', enabled: true,
        scope: ['fg', 'bg'], offloadBands: ['small', 'medium'],
        bandScopes: { small: ['fg', 'bg'], medium: ['fg'] },
      }],
    };
    const never = () => false;
    const bg = { provider: 'claude-code-max', complexity: 'medium' };

    const mediumBg = gates.evaluateOffload(policy, bg, 'bg-okm-default', 'medium', 'corporate', never);
    assert.equal(mediumBg.rung, 5);
    assert.equal(mediumBg.reason,
      'target "qwen-local" serves medium work for scope [fg] and this is bg work (bg-okm-default)');
    assert.equal(gates.rungOfReason(mediumBg.reason), 5);

    const smallBg = gates.evaluateOffload(policy, { ...bg, complexity: 'small' }, 'bg-okm-default', 'small', 'corporate', never);
    assert.equal(smallBg.rung, gates.RUNG_OFFLOADED);

    const mediumFg = gates.evaluateOffload(policy, { provider: 'gh-copilot', complexity: 'from-caller' }, 'fg-chat/pi', 'medium', 'corporate', never);
    assert.equal(mediumFg.rung, gates.RUNG_OFFLOADED);
  });

  test('every classifier note the proxy is emitting is a string the panel can draw', async (t) => {
    if (!reachable) return t.skip('proxy not reachable on :12435');
    const r = await fetch(`${BASE}/api/llm/routing/behaviour?hours=168`);
    const b = await r.json();
    // The field is optional on the wire (a proxy predating it sends none), so an
    // absent array is a pass and an array of malformed entries is not. This is
    // the aggregate whose absence hid the 2026-09-02 outage.
    for (const n of b.classifierNotes ?? []) {
      assert.equal(typeof n.note, 'string');
      assert.ok(n.note.length > 0, 'a blank note would render as an empty row');
      assert.ok(Number.isInteger(n.count) && n.count > 0);
    }
  });
});
