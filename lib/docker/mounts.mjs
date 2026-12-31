/**
 * Make the host side of every bind mount in coding's compose files exist,
 * owned by the user, BEFORE `docker compose up` — so a first start behaves the
 * same on macOS, Linux, WSL and Windows instead of depending on what the
 * Docker engine happens to do with a missing source.
 *
 * Why this exists: compose binds ~40 host paths into coding-services, and a
 * fresh install (a release tree, or a clone not at ~/Agentic/coding) lacks
 * several of them. A Linux / WSL engine then creates each missing source as an
 * EMPTY, ROOT-OWNED directory, which broke first starts three ways:
 *
 *   1. A nested mountpoint under a read-only bind (/workspace/coding/.codegraph
 *      under `~/Agentic:/workspace:ro`) cannot be created at all:
 *      "mkdirat …: read-only file system", and the container never starts.
 *   2. A read-only cache bind (var/cache/fastembed → /coding/local_cache)
 *      hides the model the image pre-warmed: the embedding-listener tries to
 *      download into a read-only directory (EROFS) and crash-loops.
 *   3. A build output the host never produced (the health dashboard's dist/)
 *      is served empty, and the root-owned directory then blocks the build
 *      that would fill it.
 *
 * What it does, for every bind of every service (from `docker compose config`,
 * so it follows the compose file rather than a copy of it):
 *   - a missing DIRECTORY source is created as the user; a missing FILE source
 *     is reported (creating it would hand the container an empty file or, worse,
 *     a directory where code is expected);
 *   - a bind nested inside another bind gets its mountpoint created inside the
 *     parent's source, so Docker never has to (and cannot, when it is :ro);
 *   - an EMPTY read-only source a Linux engine left root-owned is given back to
 *     the user (only the host writes a :ro source, so nothing is lost);
 *   - a cache the image ships (SEEDS) is copied out of the image into its host
 *     source with `docker cp`, which writes as the calling user everywhere;
 *   - content a bind cannot work without (REQUIRED) is checked and reported
 *     with the command that produces it.
 *
 *   - the caches and the workflow files an older version kept in `<repo>/.data`
 *     are moved to the data home first, so the container finds them there;
 *
 * It never fails the caller: anything it cannot fix becomes a warning naming
 * the path and the fix, and `docker compose up` still runs and reports its own
 * errors. All paths go through node:path, so Windows sources (C:\… or the
 * /c/… spelling Git Bash hands out) work like POSIX ones.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { execFile } from 'node:child_process';

import { moveCaches, moveWorkflowData } from '../runtime/move-out-of-repo.mjs';

/** The services image compose builds (kept in step with compose.mjs). */
export const SERVICES_IMAGE = 'docker-coding-services:latest';

/**
 * Caches the image carries that a read-only bind would otherwise hide. The
 * Dockerfile pre-warms /coding/local_cache with the embedding model; the bind
 * keeps the model on the host so it survives image rebuilds on a network that
 * cannot reach the model host.
 */
export const SEEDS = [
  { target: '/coding/local_cache', what: 'the embedding model (fastembed)' },
];

/** Bind content without which a service cannot work, and how to produce it. */
export const REQUIRED = [
  {
    target: '/coding/integrations/system-health-dashboard/dist',
    file: 'index.html',
    what: 'the health dashboard build',
    fix: (repo) => `npm --prefix "${path.join(repo, 'integrations', 'system-health-dashboard')}" run build`,
  },
];

/** Marker recording which image a seeded cache came from (re-seed on a new image). */
export const SEED_MARKER = '.seeded-from-image';

/** Run a command; resolves { ok, stdout, stderr } and never rejects. */
export function runQuiet(cmd, args, { timeout = 60_000, env } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...(env ? { env } : {}) }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout || '', stderr: stderr || (err ? err.message : '') });
    });
  });
}

/**
 * A source path as this host's filesystem spells it. On Windows, Git Bash can
 * hand compose `/c/Users/…`, which node would read as `C:\c\Users\…`.
 */
export function hostPath(p, platform = process.platform) {
  const s = String(p);
  if (platform === 'win32') {
    const m = /^\/([a-zA-Z])(\/.*)?$/.exec(s);
    if (m) return path.win32.normalize(`${m[1].toUpperCase()}:${m[2] || '\\'}`);
  }
  return s;
}

/**
 * Whether a MISSING source names a file rather than a directory. Compose does
 * not say; the mounts here follow a simple convention: files have an extension
 * that starts with a letter (server.js, embedding-config.json, .env), while
 * directories do not (.data, .git, dist, 8.4.1).
 */
export function looksLikeFile(p) {
  const base = path.basename(String(p).replace(/[\\/]+$/, ''));
  return /^\.env(\..+)?$/.test(base) || /^[^.].*\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(base);
}

/** Bind mounts of every service in `docker compose config --format json` output. */
export function bindsFromConfig(config, platform = process.platform) {
  const binds = [];
  for (const [service, def] of Object.entries(config?.services ?? {})) {
    for (const v of def?.volumes ?? []) {
      if (v?.type !== 'bind' || !v.source || !v.target) continue;
      binds.push({ service, source: hostPath(v.source, platform), target: path.posix.normalize(v.target), readOnly: !!v.read_only });
    }
  }
  return binds;
}

/** The deepest OTHER bind of the same service whose target contains `bind`'s. */
export function parentBind(bind, binds) {
  let best = null;
  for (const b of binds) {
    if (b === bind || b.service !== bind.service) continue;
    const rel = path.posix.relative(b.target, bind.target);
    if (!rel || rel.startsWith('..') || path.posix.isAbsolute(rel)) continue;
    if (!best || b.target.length > best.target.length) best = b;
  }
  return best;
}

const stat = (fsx, p) => { try { return fsx.statSync(p); } catch { return null; } };
const isEmptyDir = (fsx, p) => { try { return fsx.readdirSync(p).filter((e) => e !== SEED_MARKER).length === 0; } catch { return false; } };
const errText = (err) => (err?.code ? `${err.code}` : String(err?.message || err));

/**
 * Prepare every bind source. Never throws.
 * @returns {Promise<{ workflow: string[], moved: string[], left: string[], created: string[], reclaimed: string[], seeded: string[], warnings: string[] }>}
 */
export async function prepareMounts({
  fileArgs, codingRepo, env = process.env, platform = process.platform, run = runQuiet, fsx = fs,
  uid = typeof process.getuid === 'function' ? process.getuid() : undefined,
  gid = typeof process.getgid === 'function' ? process.getgid() : undefined,
  image = SERVICES_IMAGE,
} = {}) {
  const out = { workflow: [], moved: [], left: [], created: [], reclaimed: [], seeded: [], warnings: [] };
  const cfg = await run('docker', ['compose', ...fileArgs, 'config', '--format', 'json'], { env });
  let config;
  try {
    if (!cfg.ok) throw new Error(cfg.stderr.trim().split('\n').pop() || 'docker compose config failed');
    config = JSON.parse(cfg.stdout);
  } catch (err) {
    out.warnings.push(`cannot read the compose configuration, mounts not prepared: ${err.message}`);
    return out;
  }
  const binds = bindsFromConfig(config, platform);
  // Parents first, so a nested mountpoint lands in a directory that exists.
  binds.sort((a, b) => a.target.split('/').length - b.target.split('/').length);

  // Both places come from the compose file: whoever renders it with another data
  // home (a test, a sandbox) moves nothing into the real one.
  const sourceOf = (target) => binds.find((b) => b.target === target)?.source;
  const checkout = sourceOf('/workspace/coding');
  const dataDir = checkout && path.join(checkout, '.data');
  const dataHome = sourceOf('/coding/data');
  if (dataDir && dataHome) {
    const caches = moveCaches({ dataDir, dataHome, env: {} });
    out.moved.push(...caches.moved);
    out.left.push(...caches.left);
    out.warnings.push(...caches.failed.map((f) => `cannot move the cache ${f}; it will be rebuilt`));
    try {
      out.workflow.push(...moveWorkflowData({ dataDir, dataHome, env: {} }));
    } catch (err) {
      out.warnings.push(`cannot move the workflow files out of ${dataDir}: ${errText(err)}`);
    }
  }

  let imageId = null;
  const imageReady = async () => {
    if (imageId === null) {
      const r = await run('docker', ['image', 'inspect', '--format', '{{.Id}}', image], { env });
      imageId = r.ok ? r.stdout.trim() : '';
    }
    return imageId;
  };

  const mkdir = (dir, why) => {
    if (stat(fsx, dir)) return true;
    try {
      fsx.mkdirSync(dir, { recursive: true });
      out.created.push(`${dir} (${why})`);
      return true;
    } catch (err) {
      out.warnings.push(`cannot create ${dir} (${why}): ${errText(err)}`);
      return false;
    }
  };

  // A Linux engine creates a missing source as root. An EMPTY one bound
  // read-only holds nothing the container wrote, so handing it back is safe.
  const reclaim = async (dir) => {
    if (uid === undefined || uid === 0 || platform === 'win32') return;
    const st = stat(fsx, dir);
    if (!st?.isDirectory() || st.uid !== 0 || !isEmptyDir(fsx, dir)) return;
    if (!(await imageReady())) {
      out.warnings.push(`${dir} is owned by root (Docker created it); fix with: sudo chown ${uid}:${gid} "${dir}"`);
      return;
    }
    const r = await run('docker', ['run', '--rm', '--network', 'none', '--entrypoint', 'chown', '-v', `${dir}:/d`, image, `${uid}:${gid}`, '/d'], { env });
    if (r.ok) out.reclaimed.push(dir);
    else out.warnings.push(`${dir} is owned by root and could not be reclaimed; fix with: sudo chown ${uid}:${gid} "${dir}"`);
  };

  for (const bind of binds) {
    // 1. The source itself.
    const st = stat(fsx, bind.source);
    if (!st) {
      if (looksLikeFile(bind.source)) {
        out.warnings.push(`missing file ${bind.source} (mounted at ${bind.target} in ${bind.service})`);
        continue;
      }
      mkdir(bind.source, `mount source for ${bind.target}`);
    } else if (bind.readOnly) {
      await reclaim(bind.source);
    }

    // 2. Its mountpoint inside an enclosing bind.
    const parent = parentBind(bind, binds);
    if (!parent || !stat(fsx, parent.source)?.isDirectory()) continue;
    const segments = path.posix.relative(parent.target, bind.target).split('/');
    const mountpoint = path.join(parent.source, ...segments);
    if (stat(fsx, mountpoint)) continue;
    const isDir = stat(fsx, bind.source)?.isDirectory() ?? !looksLikeFile(bind.source);
    const why = `mountpoint for ${bind.target} inside ${parent.target}${parent.readOnly ? ' (read-only)' : ''}`;
    if (isDir) {
      mkdir(mountpoint, why);
    } else if (mkdir(path.dirname(mountpoint), why)) {
      try {
        fsx.writeFileSync(mountpoint, '', { flag: 'wx' });
        out.created.push(`${mountpoint} (${why})`);
      } catch (err) {
        if (err?.code !== 'EEXIST') out.warnings.push(`cannot create ${mountpoint} (${why}): ${errText(err)}`);
      }
    }
  }

  // 3. Caches the image ships, copied into their host source.
  for (const seed of SEEDS) {
    const bind = binds.find((b) => b.target === seed.target);
    if (!bind || !stat(fsx, bind.source)?.isDirectory()) continue;
    await seedFromImage({ bind, seed, out, run, fsx, env, image, imageReady });
  }

  // 4. Content a bind cannot work without.
  for (const req of REQUIRED) {
    const bind = binds.find((b) => b.target === req.target);
    if (!bind || stat(fsx, path.join(bind.source, req.file))) continue;
    out.warnings.push(`${req.what} is missing (${path.join(bind.source, req.file)}); build it with: ${req.fix(codingRepo || '.')}`);
  }
  return out;
}

/**
 * Copy the image's copy of `seed.target` into the host source, adding only the
 * entries the host lacks, once per image (SEED_MARKER holds the image id).
 * `docker cp` writes files as the calling user on every platform.
 */
async function seedFromImage({ bind, seed, out, run, fsx, env, image, imageReady }) {
  const marker = path.join(bind.source, SEED_MARKER);
  const id = await imageReady();
  if (!id) {
    if (isEmptyDir(fsx, bind.source)) {
      out.warnings.push(`${seed.what} is missing from ${bind.source} and there is no ${image} image to copy it from yet; build it with: coding-compose build coding-services`);
    }
    return;
  }
  let seededFrom = '';
  try { seededFrom = fsx.readFileSync(marker, 'utf8').trim(); } catch { /* never seeded */ }
  if (seededFrom === id) return;

  const name = `coding-seed-${process.pid}-${Date.now()}`;
  let tmp;
  try {
    tmp = fsx.mkdtempSync(path.join(path.dirname(bind.source), '.seed-'));
  } catch (err) {
    out.warnings.push(`cannot stage ${seed.what} next to ${bind.source}: ${errText(err)}`);
    return;
  }
  try {
    const created = await run('docker', ['create', '--name', name, image], { env });
    if (!created.ok) {
      out.warnings.push(`cannot read ${seed.what} from ${image}: ${created.stderr.trim()}`);
      return;
    }
    const copied = await run('docker', ['cp', `${name}:${seed.target}/.`, tmp], { env, timeout: 10 * 60_000 });
    await run('docker', ['rm', '-f', name], { env });
    if (!copied.ok) {
      out.warnings.push(`cannot copy ${seed.what} out of ${image}: ${copied.stderr.trim()}`);
      return;
    }
    const entries = fsx.readdirSync(tmp).filter((e) => e !== SEED_MARKER);
    for (const entry of entries) {
      const dest = path.join(bind.source, entry);
      if (stat(fsx, dest)) continue;
      fsx.renameSync(path.join(tmp, entry), dest);
      out.seeded.push(dest);
    }
    if (entries.length > 0) fsx.writeFileSync(marker, `${id}\n`);
    else if (isEmptyDir(fsx, bind.source)) {
      out.warnings.push(`${seed.what} is missing: neither ${bind.source} nor the ${image} image has it (the image build could not download it); rebuild with network access: coding-compose build coding-services`);
    }
  } catch (err) {
    out.warnings.push(`cannot seed ${seed.what} into ${bind.source}: ${errText(err)}`);
  } finally {
    try { fsx.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

/** Human-readable lines for a prepareMounts() result (empty when nothing happened). */
export function describePrepared({ workflow = [], moved = [], left = [], created, reclaimed, seeded, warnings }) {
  return [
    ...(workflow.length ? [`moved the workflow files to var/workflow in the data home: ${workflow.join(', ')}`] : []),
    ...moved.map((m) => `moved the cache ${m} to var/cache in the data home`),
    ...left.map((l) => `${l} was not moved: var/cache in the data home already has files, and those are used now`),
    ...created.map((c) => `created ${c}`),
    ...reclaimed.map((r) => `reclaimed ${r} from root (Docker had created it)`),
    ...(seeded.length ? [`copied ${seeded.length} cache entr${seeded.length === 1 ? 'y' : 'ies'} out of the image: ${seeded.join(', ')}`] : []),
    ...warnings.map((w) => `warning: ${w}`),
  ];
}
