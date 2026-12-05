/**
 * Release notes. coding's extract writes what a release changes into
 * EXTRACTED.json as `release` (coding's merged PRs since the previous release);
 * the release workflow turns that into the release's body with notesMarkdown, and
 * `glass release-notes` reads the bodies of the last releases back through gh.
 */
import { newer } from './update.mjs';
import { printReleases } from '../release/release-notes.mjs';

export { parseLast } from '../release/release-notes.mjs';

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
  const read = releases.map((r) => {
    const view = exec('gh', ['release', 'view', r.tagName, '--repo', repo, '--json', 'body', '-q', '.body']);
    return view.status === 0
      ? { tag: r.tagName, publishedAt: r.publishedAt, body: view.stdout }
      : { tag: r.tagName, publishedAt: r.publishedAt, error: (view.stderr || '').trim() };
  });
  printReleases(read, { product: 'glass', version, out, err, trim: (lines) => lines.filter((l) => l.trim() !== INSTALL_LINE) });
  return 0;
}
