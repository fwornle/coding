/**
 * Appliers (A3, .planning/source-alignment.md): carry out accepted findings.
 *
 * Accepting a `source-edit` changeset in the viewer only records the
 * decision. `align apply` then does what the configured action says, on the
 * machine that holds the credentials (confcli's token, git's push rights,
 * gh's login) — never inside the KB:
 *
 *   comment         Confluence footer comment with both quotes   (confcli comment)
 *   edit            replace the text in the page's storage XHTML (confcli get / update)
 *   pull-request    one branch + PR per source: the edits applied to the files (git, gh)
 *   draft-pr        the same, opened as a draft
 *   issue           one issue per finding in the source's repo   (gh issue create)
 *   change-request  a Markdown file per source for its owner     (<workdir>/exports/)
 *   none            recorded as skipped
 *
 * The action is the one configured NOW (effectiveActions: the KB's settings,
 * else align.yaml), not the one the finding was submitted with — that is what
 * the config button is for.
 *
 * An edit that cannot be placed (the quote is not in the file or page as it
 * is now) is recorded as failed, with the reason, and is listed in the PR
 * body for doing by hand; the applier never falls back to a different action
 * on its own. Each attempt is recorded on the changeset (km-core ≥ 0.2.4
 * `outcomes`) and in <workdir>/applied.json, so an edit is carried out once:
 * done and skipped edits are never retried, failed ones only with `retry`.
 */

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { actionFor } from './config.mjs';
import { changeRequests, SOURCE } from './changesets.mjs';
import { normalise } from './quotes.mjs';

export const BY = 'align';

const defaultRun = (cmd, args, { cwd, input } = {}) => {
  const r = spawnSync(cmd, args, { cwd, input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.error) return { code: 127, stdout: '', stderr: r.error.message };
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

const must = (r, what) => {
  if (r.code !== 0) throw new Error(`${what}: ${(r.stderr || r.stdout || `exit ${r.code}`).trim().split('\n').slice(-3).join(' ')}`);
  return r.stdout;
};

const oneLine = (s, n = 90) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

const xml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ---------------------------------------------------------------- ledger

const ledgerFile = (cfg) => path.join(cfg.workdir, 'applied.json');

export function readLedger(cfg) {
  try { return JSON.parse(fs.readFileSync(ledgerFile(cfg), 'utf8')); } catch { return {}; }
}

function writeLedger(cfg, ledger) {
  fs.mkdirSync(cfg.workdir, { recursive: true });
  const f = ledgerFile(cfg);
  fs.writeFileSync(`${f}.tmp`, `${JSON.stringify(ledger, null, 2)}\n`);
  fs.renameSync(`${f}.tmp`, f);
}

/** The last recorded outcome of edit `i` of `cs`, from the KB or the ledger. */
function lastOutcome(cs, i, ledger) {
  // an outcome for the whole changeset (edit -1) stands for each of its edits
  const kb = (cs.outcomes ?? []).filter((o) => o.edit === i).at(-1) ?? (cs.outcomes ?? []).filter((o) => o.edit === -1).at(-1);
  const local = ledger[cs.id]?.[i] ?? ledger[cs.id]?.[-1];
  if (!kb) return local ?? null;
  if (!local) return kb;
  return local.at > kb.at ? local : kb;
}

// ---------------------------------------------------------------- plan

/**
 * What `apply` would do: one task per accepted edit still to carry out.
 * An accepted finding with no edits (undecided) gets one `none` task at
 * index -1, so it is recorded once and not reported again.
 */
export function planApply(cfg, changesets, { actions = cfg.actions, ledger = {}, retry = false, only = null } = {}) {
  const tasks = [];
  const settled = [];
  const conf = { ...cfg, actions };
  for (const cs of changesets) {
    if (cs.source !== SOURCE || cs.status !== 'accepted') continue;
    const edits = cs.sourceEdits ?? [];
    const kind = cs.finding?.kind;
    const items = edits.length
      ? edits.map((e, i) => ({ i, e, action: actionFor(conf, e.target.kind, kind) }))
      : [{ i: -1, e: null, action: 'none' }];
    for (const { i, e, action } of items) {
      if (only && e && e.target.source !== only) continue;
      const last = lastOutcome(cs, i, ledger);
      if (last && (last.status !== 'failed' || !retry)) { settled.push({ cs, i, last }); continue; }
      tasks.push({ cs, i, edit: e, action, source: e?.target.source ?? null });
    }
  }
  return { tasks, settled };
}

// ---------------------------------------------------------------- texts

function otherSide(cs, e) {
  return (cs.finding?.sides ?? []).find((s) => s.source !== e.target.source) ?? null;
}

function headline(cs) {
  const f = cs.finding ?? {};
  return `${f.priority ?? ''} ${f.kind ?? 'finding'}${f.topic ? ` (${f.topic})` : ''}`.trim();
}

/** Markdown for one edit: what is there, what to put there, and why. */
export function editMarkdown(cs, e) {
  const f = cs.finding ?? {};
  const o = otherSide(cs, e);
  const q = (s) => `> ${String(s).replace(/\n/g, '\n> ')}`;
  return [
    `**${headline(cs)}** in [${e.target.title ?? e.target.itemId}](${e.target.url || '#'})`,
    '',
    e.current ? `Now:\n\n${q(e.current)}` : 'Now: (not there)',
    '',
    `Proposed:\n\n${q(e.proposed || '(no text proposed)')}`,
    '',
    ...(o ? [`Because ${o.source} says ([${o.title ?? o.itemId}](${o.url || '#'})):\n\n${q(o.quote || '(nothing)')}`, ''] : []),
    ...(f.supports?.reason ? [`Judge: ${f.supports.reason}`, ''] : []),
    `Accepted by ${cs.review?.by ?? 'unknown'}${cs.review?.note ? ` — ${cs.review.note}` : ''}. Changeset \`${cs.id}\`, finding \`${f.id ?? '?'}\`.`,
  ].join('\n');
}

/** The same as Confluence storage XHTML (for a page comment). */
export function editStorage(cs, e) {
  const f = cs.finding ?? {};
  const o = otherSide(cs, e);
  const quote = (s) => `<blockquote><p>${xml(s).replace(/\n/g, '<br/>')}</p></blockquote>`;
  const link = (title, url) => (url ? `<a href="${xml(url)}">${xml(title)}</a>` : xml(title));
  return [
    `<p><strong>Source alignment: ${xml(headline(cs))}</strong></p>`,
    e.current ? `<p>This page says:</p>${quote(e.current)}` : '<p>This page does not say:</p>',
    `<p>Proposed:</p>${quote(e.proposed || '(no text proposed)')}`,
    ...(o ? [`<p>Because ${link(o.title ?? o.itemId, o.url)} (${xml(o.source)}) says:</p>${quote(o.quote || '(nothing)')}`] : []),
    ...(f.supports?.reason ? [`<p><em>${xml(f.supports.reason)}</em></p>`] : []),
    `<p>Accepted in review by ${xml(cs.review?.by ?? 'unknown')}${cs.review?.note ? ` — ${xml(cs.review.note)}` : ''}. Changeset ${xml(cs.id)}.</p>`,
  ].join('');
}

// ---------------------------------------------------------------- placing an edit

/**
 * `text` with `current` replaced by `proposed`. Tries, in order: the quote
 * verbatim (exactly once); the lines the quote was found on at the snapshot
 * (`original`, exactly once in `text`) when the quote covers them. An
 * addition (`current` empty) goes after `afterLines` of `original` when that
 * block is still there, else at the end. Returns { text, how } or { error }.
 */
export function placeEdit(text, { current, proposed, original = null, lines = null }) {
  if (!current) {
    if (original && lines) {
      const block = original.split('\n').slice(lines[0] - 1, lines[1]).join('\n');
      const at = text.indexOf(block);
      if (block && at >= 0 && text.indexOf(block, at + 1) < 0) {
        const end = at + block.length;
        return { text: `${text.slice(0, end)}\n\n${proposed}${text.slice(end)}`, how: 'added after the quoted lines' };
      }
    }
    return { text: `${text.replace(/\s*$/, '')}\n\n${proposed}\n`, how: 'added at the end — move it to where it belongs' };
  }
  const first = text.indexOf(current);
  if (first >= 0) {
    if (text.indexOf(current, first + 1) >= 0) return { error: 'the quote occurs more than once; not guessing which' };
    return { text: text.slice(0, first) + proposed + text.slice(first + current.length), how: 'replaced the quote' };
  }
  if (original && lines) {
    const block = original.split('\n').slice(lines[0] - 1, lines[1]).join('\n');
    const at = text.indexOf(block);
    if (block && at >= 0 && text.indexOf(block, at + 1) < 0 && normalise(block) === normalise(current)) {
      return { text: text.slice(0, at) + proposed + text.slice(at + block.length), how: 'replaced the quoted lines' };
    }
    if (block && at >= 0) return { error: `the quote is not verbatim in the file and covers only part of lines ${lines[0]}–${lines[1]}` };
  }
  return { error: 'the quote is not in the file as it is now (changed since the snapshot?)' };
}

// ---------------------------------------------------------------- appliers

const pathOf = (e) => (e.target.locator?.path ?? e.target.itemId.slice(e.target.source.length + 1));

function sourceCfg(cfg, id) {
  const s = cfg.sources.find((x) => x.id === id);
  if (!s) throw new Error(`source ${id} is not in this align.yaml`);
  return s;
}

function baseBranch(repo, source, run) {
  if (source.base) return source.base;
  const r = run('git', ['-C', repo, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim().replace(/^origin\//, '') : 'main';
}

const lastUrl = (out) => (String(out).match(/https?:\/\/\S+/g) ?? []).at(-1) ?? '';

/** One branch + PR for a source: every task's edit applied to the files. */
async function applyPullRequest(cfg, source, tasks, { run, draft, now }) {
  const repo = source.repo;
  const base = baseBranch(repo, source, run);
  must(run('git', ['-C', repo, 'fetch', '--quiet', 'origin', base]), `git fetch ${base}`);
  const stamp = now.toISOString().slice(0, 16).replace(/[-:T]/g, '');
  // a random suffix: two runs in the same minute must not collide on the branch name
  const branch = `align/${source.id}-${stamp}-${randomUUID().slice(0, 8)}`;
  const wt = path.join(cfg.workdir, 'worktrees', branch.replace(/\//g, '-'));
  fs.rmSync(wt, { recursive: true, force: true });
  must(run('git', ['-C', repo, 'worktree', 'add', '--quiet', '-b', branch, wt, `origin/${base}`]), 'git worktree add');
  const results = [];
  try {
    for (const t of tasks) {
      const file = pathOf(t.edit);
      const abs = path.join(wt, file);
      if (!fs.existsSync(abs)) { results.push({ t, status: 'failed', error: `${file} is not on ${base}` }); continue; }
      const commit = t.edit.target.locator?.commit;
      const shown = commit ? run('git', ['-C', repo, 'show', `${commit}:${file}`]) : { code: 1 };
      const placed = placeEdit(fs.readFileSync(abs, 'utf8'), {
        current: t.edit.current, proposed: t.edit.proposed,
        original: shown.code === 0 ? shown.stdout : null, lines: t.edit.target.locator?.lines ?? null,
      });
      if (placed.error) { results.push({ t, status: 'failed', error: `${file}: ${placed.error}` }); continue; }
      fs.writeFileSync(abs, placed.text);
      results.push({ t, status: 'done', how: placed.how, file });
    }
    const done = results.filter((r) => r.status === 'done');
    if (!done.length) return results.map((r) => ({ ...r, error: `${r.error}; no PR opened` }));
    must(run('git', ['-C', wt, 'add', '--', ...new Set(done.map((r) => r.file))]), 'git add');
    const title = `docs: source alignment — ${done.length} accepted change${done.length === 1 ? '' : 's'}`;
    const body = prBody(done, results.filter((r) => r.status === 'failed'));
    must(run('git', ['-C', wt, 'commit', '--quiet', '-F', '-'], { input: `${title}\n\n${done.map((r) => `- ${r.file}: ${headline(r.t.cs)} (${r.how})`).join('\n')}\n` }), 'git commit');
    must(run('git', ['-C', wt, 'push', '--quiet', '-u', 'origin', branch]), 'git push');
    const pr = must(run('gh', ['pr', 'create', '--base', base, '--head', branch, '--title', title, '--body-file', '-', ...(draft ? ['--draft'] : [])], { cwd: wt, input: body }), 'gh pr create');
    const url = lastUrl(pr);
    return results.map((r) => ({ ...r, ref: url, ...(r.status === 'failed' ? { error: `${r.error}; listed in the PR for doing by hand` } : {}) }));
  } finally {
    run('git', ['-C', repo, 'worktree', 'remove', '--force', wt]);
  }
}

function prBody(done, failed) {
  const out = ['Changes accepted in source-alignment review (`align apply`). Each one quotes the source it was checked against.', ''];
  for (const r of done) out.push(`### ${r.file} — ${r.how}`, '', editMarkdown(r.t.cs, r.t.edit), '');
  if (failed.length) {
    out.push('## Not applied automatically — please do these by hand', '');
    for (const r of failed) out.push(`### ${pathOf(r.t.edit)}: ${r.error}`, '', editMarkdown(r.t.cs, r.t.edit), '');
  }
  return out.join('\n');
}

async function applyIssue(cfg, source, t, { run }) {
  const title = `[align] ${headline(t.cs)} in ${t.edit.target.title ?? pathOf(t.edit)}: ${oneLine(t.cs.finding?.supports?.reason || t.edit.proposed, 70)}`;
  const out = must(run('gh', ['issue', 'create', '--title', title, '--body-file', '-'], { cwd: source.repo, input: `${editMarkdown(t.cs, t.edit)}\n` }), 'gh issue create');
  return { t, status: 'done', ref: lastUrl(out) };
}

const pageIdOf = (e) => String(e.target.locator?.pageId ?? e.target.itemId.replace(/^.*:/, ''));

async function applyComment(cfg, t, { run }) {
  const pageId = pageIdOf(t.edit);
  const out = must(run('confcli', ['comment', pageId, '--storage', '--raw', '--body', editStorage(t.cs, t.edit)]), `confcli comment ${pageId}`);
  let ref = '';
  try {
    const d = JSON.parse(out);
    ref = d?._links?.webui ? `${d._links.base ?? ''}${d._links.webui}` : (t.edit.target.url || '');
  } catch { ref = lastUrl(out) || t.edit.target.url || ''; }
  return { t, status: 'done', ref };
}

/** Replace the text in the page's storage XHTML; text that spans markup is not placed. */
async function applyPageEdit(cfg, t, { run }) {
  const pageId = pageIdOf(t.edit);
  if (!t.edit.current) return { t, status: 'failed', error: 'an addition has no place in the page to go; use comment or change-request for it' };
  const page = JSON.parse(must(run('confcli', ['get', pageId, '--raw', '--expand', 'body.storage,version']), `confcli get ${pageId}`));
  const storage = page?.body?.storage?.value ?? '';
  const placed = placeEdit(storage, { current: xml(t.edit.current).replace(/&quot;/g, '"'), proposed: xml(t.edit.proposed).replace(/&quot;/g, '"') });
  if (placed.error) return { t, status: 'failed', error: `page ${pageId}: ${placed.error.replace('file', 'page')} (formatting inside the text also prevents it)` };
  const tmp = path.join(os.tmpdir(), `align-page-${pageId}-${process.pid}.xhtml`);
  fs.writeFileSync(tmp, placed.text);
  try {
    const out = must(run('confcli', ['update', pageId, '--storage', '--file', tmp, '--raw', '--comment', `Source alignment: ${headline(t.cs)} (changeset ${t.cs.id})`]), `confcli update ${pageId}`);
    let ref = t.edit.target.url || '';
    try { const d = JSON.parse(out); ref = `${d._links?.base ?? ''}${d._links?.webui ?? ''}` || ref; if (d.version?.number) ref += `${ref.includes('?') ? '&' : '?'}version=${d.version.number}`; } catch { /* plain output */ }
    return { t, status: 'done', ref };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function applyChangeRequests(cfg, tasks, { now }) {
  const dir = path.join(cfg.workdir, 'exports', now.toISOString().slice(0, 10));
  fs.mkdirSync(dir, { recursive: true });
  const bySource = new Map();
  for (const t of tasks) {
    if (!bySource.has(t.source)) bySource.set(t.source, []);
    bySource.get(t.source).push(t);
  }
  const results = [];
  for (const [source, ts] of bySource) {
    // changeRequests() groups by source; hand it only the edits being exported.
    const docs = changeRequests(ts.map((t) => ({ ...t.cs, sourceEdits: [{ ...t.edit, action: 'change-request' }] })));
    const file = path.join(dir, `${source}.md`);
    const prior = fs.existsSync(file) ? `${fs.readFileSync(file, 'utf8')}\n` : '';
    fs.writeFileSync(file, prior + docs[source]);
    for (const t of ts) results.push({ t, status: 'done', ref: file });
  }
  return results;
}

// ---------------------------------------------------------------- run

/**
 * Carry out `tasks` (from planApply). `record(cs, outcome)` stores each
 * result (the KB); the ledger is written either way. Returns the results.
 */
export async function runApply(cfg, tasks, { run = defaultRun, record = async () => {}, now = new Date(), log = () => {} } = {}) {
  const ledger = readLedger(cfg);
  const results = [];
  const save = async (r) => {
    const o = { edit: r.t.i, action: r.t.action, status: r.status, ...(r.ref ? { ref: r.ref } : {}), ...(r.error ? { error: r.error } : {}), by: BY, at: new Date().toISOString() };
    ledger[r.t.cs.id] = { ...(ledger[r.t.cs.id] ?? {}), [r.t.i]: o };
    writeLedger(cfg, ledger);
    try { await record(r.t.cs, o); } catch (err) { r.recordError = err.message; log(`  warn: outcome of ${r.t.cs.id} not recorded in the KB: ${err.message}`); }
    results.push(r);
  };
  const failAll = async (ts, err) => { for (const t of ts) await save({ t, status: 'failed', error: err.message }); };

  const by = (pred) => tasks.filter(pred);
  for (const t of by((x) => x.action === 'none')) await save({ t, status: 'skipped', error: t.i < 0 ? 'undecided: no edit was proposed' : 'action none' });

  const cr = by((x) => x.action === 'change-request');
  if (cr.length) for (const r of applyChangeRequests(cfg, cr, { now })) await save(r);

  for (const draft of [false, true]) {
    const prs = by((x) => x.action === (draft ? 'draft-pr' : 'pull-request'));
    const sources = [...new Set(prs.map((t) => t.source))];
    for (const id of sources) {
      const ts = prs.filter((t) => t.source === id);
      try {
        const source = sourceCfg(cfg, id);
        if (source.kind === 'confluence') throw new Error(`${draft ? 'draft-pr' : 'pull-request'} is for git sources; ${id} is Confluence`);
        log(`${draft ? 'draft PR' : 'PR'} for ${id}: ${ts.length} edit(s)`);
        for (const r of await applyPullRequest(cfg, source, ts, { run, draft, now })) await save(r);
      } catch (err) { await failAll(ts, err); }
    }
  }

  for (const t of by((x) => x.action === 'issue')) {
    try {
      const source = sourceCfg(cfg, t.source);
      if (source.kind === 'confluence') throw new Error(`issue is for git sources; ${t.source} is Confluence`);
      await save(await applyIssue(cfg, source, t, { run }));
    } catch (err) { await save({ t, status: 'failed', error: err.message }); }
  }

  for (const t of by((x) => x.action === 'comment' || x.action === 'edit')) {
    try {
      if (t.edit.target.kind !== 'confluence') throw new Error(`${t.action} is for Confluence pages; ${t.source} is ${t.edit.target.kind}`);
      await save(t.action === 'comment' ? await applyComment(cfg, t, { run }) : await applyPageEdit(cfg, t, { run }));
    } catch (err) { await save({ t, status: 'failed', error: err.message }); }
  }
  return results;
}
