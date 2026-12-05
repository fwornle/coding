/**
 * Release notes on the command line, shared by `coding release-notes` and
 * `glass release-notes`: the argument (`-n N`) and the printout. Each caller
 * fetches its own releases (coding through GitHub's API with curl, glass through
 * gh) and says which lines of its release bodies are boilerplate.
 */

/** `-n N` / `--last N` (default 5). Returns null for anything else. */
export function parseLast(args, fallback = 5) {
  if (!args.length) return fallback;
  if (args.length === 2 && ['-n', '--last'].includes(args[0]) && /^[1-9]\d*$/.test(args[1])) return Number(args[1]);
  return null;
}

/**
 * Print releases newest first, the installed `version` marked, each body indented.
 *
 * @param {{tag: string, publishedAt?: string, body?: string, error?: string}[]} releases
 * @param {object} o
 * @param {string} o.product                    the name in each header (coding, glass)
 * @param {string} [o.version]                  the installed version
 * @param {(lines: string[]) => string[]} [o.trim]  drop a body's boilerplate
 */
export function printReleases(releases, { product, version, out, err = out, trim = (l) => l }) {
  for (const [i, r] of releases.entries()) {
    const v = r.tag.replace(/^v/, '');
    if (i) out('');
    out(`${product} ${v} · ${String(r.publishedAt || '').slice(0, 10)}${v === version ? '  (installed)' : ''}`);
    if (r.error) {
      err(`  could not read the notes of ${r.tag}: ${r.error}`);
      continue;
    }
    const body = trim(String(r.body || '').replace(/\r/g, '').split('\n'));
    while (body.length && !body[0].trim()) body.shift();
    while (body.length && !body[body.length - 1].trim()) body.pop();
    for (const line of body) out(line ? `  ${line}` : '');
  }
}
