'use strict';
/**
 * The main checkout of `dir`: a linked git worktree's .git is a FILE naming
 * <main>/.git/worktrees/<name>, whose `commondir` leads back to <main>/.git.
 *
 * Anything else comes back unchanged: a plain checkout (.git is a directory),
 * a submodule (its gitdir under .git/modules has no `commondir`), a
 * subdirectory, or no git at all.
 *
 * Read from disk, not `git`, because callers run it per observation and inside
 * the statusline's synchronous require().
 */
const fs = require('node:fs');
const path = require('node:path');

function mainCheckout(dir) {
  try {
    const gitdir = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(path.join(dir, '.git'), 'utf8'))?.[1].trim();
    if (!gitdir) return dir;
    const abs = path.resolve(dir, gitdir);
    const common = path.resolve(abs, fs.readFileSync(path.join(abs, 'commondir'), 'utf8').trim());
    return path.dirname(common);
  } catch {
    return dir;
  }
}

module.exports = { mainCheckout };
