// lib/glass/offload-store.mjs — the opt-in offload's settings, owner-only, in this
// machine's shared offload directory (home.mjs offloadHome: ~/.config/llm-offload).
//
//   offload.json   what the UI / `glass offload` set (normalizeOffloadConfig shape)
//   .env           the endpoint's key (keys.mjs), apart from the settings so no read
//                  of them can carry it
//
// SHARED WITH CODING. Coding's proxy reads the same two files for its cluster
// target (proxy-bridge/offload-settings.mjs), so offload set up in glass is the
// offload coding runs with, and the other way round. The store itself is the
// proxy's (createOffloadSettings); this module adds only what is glass's: the
// earlier GLASS_HOME/offload.json moved in once, and which key the target uses.
//
// One secret, one name: when the target is a gateway of the cluster in cluster.json
// (a node's host on its gatewayPort), the key is CLUSTER_OPS_KEY — the Cluster page's
// key for the same gateways — and OFFLOAD_KEY, which is for any other endpoint, is not
// used. A leftover OFFLOAD_KEY is folded into it: moved when CLUSTER_OPS_KEY is unset,
// removed when it holds the same secret, and left in place (and reported) when it
// holds another.
//
// Read per call through an mtime check: the UI's PATCH, coding's dashboard and a
// hand edit of the file all apply to the next model call — no daemon restart, no
// agent relaunch. Nothing here knows any endpoint; with no file, offload is off.
import fs from 'node:fs';
import path from 'node:path';

import { createOffloadSettings } from '../../proxy/proxy-bridge/offload-settings.mjs';
import { offloadHome } from './home.mjs';
import { createKeyStore, KEY_NAMES } from './keys.mjs';

/** Whether `url` is a gateway of the cluster `c` (createClusterStore().getConfig()). */
export function isClusterGateway(url, c) {
  if (!c?.configured || !url) return false;
  let u;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `http://${url}`); } catch { return false; }
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return port === c.gatewayPort && c.nodes.some((n) => String(n.host).toLowerCase() === host);
}

/**
 * @param {string} home GLASS_HOME
 * @param {{ cluster?: ReturnType<import('./cluster.mjs').createClusterStore>, env?: NodeJS.ProcessEnv, platform?: string }} [o]
 */
export function createOffloadStore(home, { cluster = null, env = process.env, platform = process.platform } = {}) {
  const settings = createOffloadSettings({ dir: offloadHome(home, env), platform });
  const keys = cluster?.keys ?? createKeyStore(home, { env, platform });

  // GLASS_HOME/offload.json, from before the settings were shared: moved in once.
  // When the shared file exists already (coding wrote it, or another glass), it
  // wins and the old one is only removed.
  const legacy = path.join(home, 'offload.json');
  if (fs.existsSync(legacy)) {
    try {
      if (!settings.exists()) settings.replace(JSON.parse(fs.readFileSync(legacy, 'utf8')));
      fs.rmSync(legacy);
    } catch { /* unreadable: left for the user; the shared file (or none) applies */ }
  }

  const { getConfig, update, file } = settings;

  /** 'ops' when the target is one of cluster.json's gateways, else 'offload'. */
  const keySource = () => (cluster && isClusterGateway(getConfig().target.url, cluster.getConfig()) ? 'ops' : 'offload');

  /** A leftover OFFLOAD_KEY for a cluster target: moved into CLUSTER_OPS_KEY, or dropped as a copy. */
  function fold() {
    const own = keys.read('offload');
    if (!own.key) return '';
    const c = keys.read('ops');
    if (c.problem) return '';
    if (!c.key) { keys.write('ops', own.key); keys.write('offload', ''); return ''; }
    if (c.key === own.key) { keys.write('offload', ''); return ''; }
    return `${KEY_NAMES.offload} holds another key than ${KEY_NAMES.ops} and is not used for a cluster gateway — remove it`;
  }

  /** The key the target is called with, the variable that holds it, and why it cannot be used. */
  function keyState() {
    const source = keySource();
    const leftover = source === 'ops' ? fold() : '';
    const k = keys.read(source);
    return { key: k.key, file: k.name, path: k.file, problem: k.problem || leftover };
  }

  const getKey = () => keyState().key;

  /** '' removes the key — from the variable the target's key lives in. */
  const setKey = (key) => keys.write(keySource(), key);

  return { getConfig, update, getKey, setKey, keyState, hasKey: () => Boolean(getKey()), file, keyFile: keys.sharedFile, dir: settings.dir };
}
