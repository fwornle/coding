/**
 * Release notes. coding's extract writes what a release changes into
 * EXTRACTED.json as `release` (coding's merged PRs since the previous release);
 * the release workflow turns that into the release's body with notesMarkdown, and
 * `glass release-notes` reads the bodies of the last releases back through gh.
 */
import { newer } from './update.mjs';

const INSTALL_LINE = 'Install: see README.md (Node >= 22.13, no build step, no registry access needed).';

/** A release body from an EXTRACTED.json: summary, changes, the commits it came from. */
export function notesMarkdown(extracted) {
  const r = extracted.release;
  const lines = [];
  if (r?.summary) lines.push(r.summary, '');
  if (r?.changes?.length) {
    lines.push(`Changes since ${r.since.version}:`);
    for (const c of r.changes) lines.push(`- ${c.title} (${c.ref})`);
    lines.push('');
  }
  lines.push('Extracted from:');
  for (const [name, s] of Object.entries(extracted.sources || {})) lines.push(`- ${name}@${String(s.sha).slice(0, 8)}`);
  lines.push('', INSTALL_LINE);
  return lines.join('\n');
}

/** `-n N` / `--last N` (default 5). Returns null for anything else. */
export function parseLast(args, fallback = 5) {
  if (!args.length) return fallback;
  if (args.length === 2 && ['-n', '--last'].includes(args[0]) && /^[1-9]\d*$/.test(args[1])) return Number(args[1]);
  return null;
}

/**
 * Print the notes of the newest `last` releases of `repo`, or with `after`, of
 * those newer than that version (the ones an update just brought in), the
 * installed `version` marked.
 *
 * @param {object} o
 * @param {(cmd: string, args: string[]) => {status?: number, stdout?: string, stderr?: string, error?: Error}} o.exec
 * @param {(stderr: string, host: string) => string} [o.hint]  what to try when gh failed
 * @returns {number} exit code
 */
export function showReleaseNotes({ exec, repo, version, out, err, last = 5, after = null, hint = () => '' }) {
  const host = repo.split('/')[0];
  const list = exec('gh', ['release', 'list', '--repo', repo, '--limit', String(after ? 100 : last), '--json', 'tagName,publishedAt']);
  if (list.error?.code === 'ENOENT') {
    err(`glass release-notes needs the GitHub CLI (gh); the notes are on https://${repo}/releases`);
    return 1;
  }
  if (list.status !== 0) {
    err(`glass: could not list the releases of ${repo}: ${(list.stderr || '').trim()}`);
    const h = hint(list.stderr || '', host);
    if (h) err(h);
    return 1;
  }
  let releases = JSON.parse(list.stdout || '[]');
  if (after) releases = releases.filter((r) => newer(r.tagName, after)).slice(0, last);
  for (const [i, r] of releases.entries()) {
    const v = r.tagName.replace(/^v/, '');
    const view = exec('gh', ['release', 'view', r.tagName, '--repo', repo, '--json', 'body', '-q', '.body']);
    if (i) out('');
    out(`glass ${v} · ${String(r.publishedAt || '').slice(0, 10)}${v === version ? '  (installed)' : ''}`);
    if (view.status !== 0) {
      err(`  could not read the notes of ${r.tagName}: ${(view.stderr || '').trim()}`);
      continue;
    }
    const body = (view.stdout || '').replace(/\r/g, '').split('\n').filter((l) => l.trim() !== INSTALL_LINE);
    while (body.length && !body[body.length - 1].trim()) body.pop();
    for (const line of body) out(line ? `  ${line}` : '');
  }
  return 0;
}
