/**
 * Snapshots: every source's items as text, pinned to a version.
 *
 * An item is { source, sourceKind, id, title, locator, url, version, text }.
 *   confluence  `confcli get <id>` — its default output keeps code blocks (the
 *               2026-12-11 snapshot's converter lost them, and a third of the
 *               change requests then asked for text the pages already had)
 *   pack/mkdocs/code
 *               `git show <ref>:<path>` — the committed file at a resolved commit,
 *               never the working tree, so a finding's locator stays valid
 *
 * A snapshot is written to <workdir>/snapshots/<id>/ (items.jsonl + meta.json),
 * so a check can be re-run, and re-judged, without fetching again.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const MAX_BYTES = 400_000; // a bigger file is generated or vendored, not documentation

/** `**` / `*` / `?` glob → RegExp over a repo-relative path. */
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*';
      i += glob[i + 2] === '/' ? 2 : 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function parseConfcliGet(output) {
  const lines = output.split('\n');
  const head = {};
  let body = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = /^(Page|ID|Space|Version|URL|Path):\s+(.*)$/.exec(lines[i]);
    if (m) head[m[1]] = m[2].trim();
    if (lines[i].startsWith('--- Content')) { body = i + 1; break; }
  }
  if (!head.ID || body < 0) return null;
  return {
    id: head.ID, title: head.Page ?? '', space: head.Space ?? '', version: head.Version ?? '',
    url: head.URL ?? '', path: head.Path ?? '', text: lines.slice(body).join('\n').trim(),
  };
}

const defaultRun = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120_000, ...opts });

/** Page ids under `root` (root first, breadth-first), through `confcli children --raw --all`. */
export function confluenceTree(root, { run = defaultRun, limit = 2000 } = {}) {
  const out = [String(root)];
  for (let i = 0; i < out.length && out.length < limit; i++) {
    let kids = [];
    try {
      kids = (JSON.parse(run('confcli', ['children', out[i], '--raw', '--all'])).results ?? []).map((r) => String(r.id));
    } catch { /* a page without children (or unreadable) ends that branch */ }
    for (const k of kids) if (!out.includes(k)) out.push(k);
  }
  return out;
}

export function confluenceItems(source, { run = defaultRun, onError = () => {} } = {}) {
  const ids = [...new Set([...(source.pages ?? []).map(String), ...(source.roots ?? []).flatMap((r) => confluenceTree(r, { run }))])];
  const items = [];
  for (const id of ids) {
    let page;
    try { page = parseConfcliGet(run('confcli', ['get', id])); } catch (err) { onError(`confluence ${id}: ${err.message.split('\n')[0]}`); continue; }
    if (!page) { onError(`confluence ${id}: unparsable confcli output`); continue; }
    items.push({
      source: source.id, sourceKind: 'confluence', id: `confluence:${page.id}`, title: page.title,
      locator: { pageId: page.id, version: page.version, space: page.space, path: page.path },
      url: page.url, version: page.version, text: page.text,
    });
  }
  return items;
}

export function gitItems(source, { run = defaultRun } = {}) {
  const git = (...args) => run('git', ['-C', source.repo, ...args]);
  const commit = git('rev-parse', `${source.ref}^{commit}`).trim();
  const remote = (() => { try { return git('remote', 'get-url', 'origin').trim(); } catch { return ''; } })();
  const web = remote.replace(/^git@([^:]+):/, 'https://$1/').replace(/\.git$/, '');
  const include = (source.include ?? ['**/*']).map(globToRegExp);
  const exclude = (source.exclude ?? []).map(globToRegExp);
  const files = git('ls-tree', '-r', '--name-only', commit).split('\n').filter(Boolean)
    .filter((f) => include.some((r) => r.test(f)) && !exclude.some((r) => r.test(f)));
  const items = [];
  for (const file of files) {
    const text = git('show', `${commit}:${file}`);
    if (Buffer.byteLength(text) > MAX_BYTES || text.includes('\u0000')) continue;
    items.push({
      source: source.id, sourceKind: source.kind, id: `${source.id}:${file}`, title: file,
      locator: { repo: web || source.repo, commit, path: file },
      url: web ? `${web}/blob/${commit}/${file}` : '', version: commit, text,
    });
  }
  return { commit, items };
}

/** Snapshot every source in the config; returns { id, dir, items, errors }. */
export function takeSnapshot(cfg, { run = defaultRun, now = new Date() } = {}) {
  const id = now.toISOString().replace(/[:.]/g, '-');
  const dir = path.join(cfg.workdir, 'snapshots', id);
  const errors = [];
  const items = [];
  const versions = {};
  for (const s of cfg.sources) {
    if (s.kind === 'confluence') {
      const got = confluenceItems(s, { run, onError: (e) => errors.push(e) });
      items.push(...got);
      versions[s.id] = `${got.length} pages`;
    } else {
      const { commit, items: got } = gitItems(s, { run });
      items.push(...got);
      versions[s.id] = commit;
    }
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'items.jsonl'), items.map((i) => JSON.stringify(i)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ id, takenAt: now.toISOString(), versions, errors, count: items.length }, null, 2));
  return { id, dir, items, errors };
}

export function readSnapshot(cfg, id) {
  const root = path.join(cfg.workdir, 'snapshots');
  const pick = id ?? fs.readdirSync(root).filter((d) => fs.existsSync(path.join(root, d, 'meta.json'))).sort().at(-1);
  if (!pick) throw new Error(`no snapshot in ${root}; run \`align snapshot\` first`);
  const dir = path.join(root, pick);
  const items = fs.readFileSync(path.join(dir, 'items.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { id: pick, dir, items, meta: JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) };
}
