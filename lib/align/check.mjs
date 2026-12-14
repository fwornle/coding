/**
 * Run the configured checks over a snapshot and build the findings document
 * (.planning/source-alignment.md, "Findings format").
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { actionFor, precedenceChange } from './config.mjs';
import { extractMessages, matchMessages, parseExtract, parseMatch, parseReread, rereadMessages } from './judge.mjs';
import { locateQuote, normalise } from './quotes.mjs';
import { buildIndex, contextFor } from './retrieve.mjs';

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

export function findingId(kind, targetId, otherId, targetQuote, otherQuote) {
  return createHash('sha256')
    .update([kind, targetId, otherId ?? '', normalise(targetQuote).slice(0, 80), normalise(otherQuote).slice(0, 80)].join('\u0000'))
    .digest('hex').slice(0, 16);
}

const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);

/** Content hash of one snapshot item: what a judgment of it depends on. */
export const itemHash = (item) => sha(item.text ?? '');

// The prompts and the parsers are part of what a judgment depends on: a
// changed prompt re-judges everything, without anyone bumping a version.
const PROMPTS = sha(fs.readFileSync(new URL('./judge.mjs', import.meta.url), 'utf8'));

/**
 * The key of one check unit (a target and the context it was read against):
 * changes when either text, the context chosen, the judge settings or the
 * prompts change. Same key → the stored answers are still valid.
 */
export function unitKey(cfg, target, context) {
  const j = cfg.judge ?? {};
  return sha(JSON.stringify([PROMPTS, j.process ?? null, j.complexity ?? null, j.readings ?? null,
    [target.id, itemHash(target)], context.map((c) => [c.id, itemHash(c)])]));
}

/** Web link to the quoted lines, where the source has one. */
function lineUrl(item, lines) {
  if (!item.url || !lines) return item.url;
  return item.sourceKind === 'confluence' ? item.url : `${item.url}#L${lines[0]}${lines[1] !== lines[0] ? `-L${lines[1]}` : ''}`;
}

function side(role, item, quote) {
  const at = locateQuote(item.text, quote);
  return {
    role, source: item.source, sourceKind: item.sourceKind, itemId: item.id, title: item.title,
    locator: { ...item.locator, ...(at.lines ? { lines: at.lines } : {}) },
    url: lineUrl(item, at.lines), quote, quoteVerified: at.found,
  };
}

/** Build one finding from reading 1 (and reading 2, when it ran). */
export function buildFinding(cfg, f, target, other, reread, dependsOn = null) {
  const t = side('target', target, f.targetQuote);
  const o = other ? side('other', other, f.otherQuote) : null;
  const sides = o ? [t, o] : [t];
  const bySide = { target: t, other: o };

  const sideOf = (who) => (who === 'undecided' || !bySide[who] ? 'undecided' : bySide[who].source);
  let supports = { side: sideOf(f.supports), reason: f.reason, by: 'judge' };
  const second = reread && reread !== 'pending' && reread.real ? reread.supports : null;
  // agree: both readings decided the same side. Both decided, opposite
  // sides → undecided. Only one decided → its side, marked as such.
  const agree = reread && reread !== 'pending' ? reread.real && second === f.supports && second !== 'undecided' : null;
  if (second && second !== f.supports) {
    if (f.supports !== 'undecided' && second !== 'undecided') {
      supports = { side: 'undecided', reason: `readings disagree: ${f.reason} / ${reread.reason}`, by: 'judge' };
    } else {
      const decided = f.supports !== 'undecided' ? f.supports : second;
      supports = { side: sideOf(decided), reason: decided === f.supports ? f.reason : reread.reason, by: 'one-reading' };
    }
  }

  // undecided: the judge's `change` names no side worth following; only precedence may
  let change = supports.side === 'undecided' ? [] : f.change === 'both' ? sides.map((s) => s.source) : f.change && bySide[f.change] ? [bySide[f.change].source] : [];
  if (supports.side === 'undecided' && o) {
    const p = precedenceChange(cfg, f.topic, sides);
    if (p) {
      change = [p.change];
      supports = { ...supports, by: 'precedence', reason: `${supports.reason} — ${p.reason}` };
    }
  }
  const proposal = change.map((src) => {
    const s = sides.find((x) => x.source === src);
    return { source: src, sourceKind: s.sourceKind, itemId: s.itemId, current: s.quote, proposed: f.proposedText, action: actionFor(cfg, s.sourceKind, f.kind) };
  });

  return {
    id: findingId(f.kind, target.id, other?.id, f.targetQuote, f.otherQuote),
    rawId: findingId(f.kind, target.id, other?.id, f.targetQuote, f.otherQuote),
    kind: f.kind, topic: f.topic, priority: f.priority, sides, supports, proposal,
    readings: {
      first: { supports: f.supports, reason: f.reason },
      second: reread === undefined ? null : reread === 'pending' ? 'pending' : reread,
      agree,
    },
    dismissed: reread && reread !== 'pending' ? !reread.real : false,
    ...(dependsOn ? { dependsOn } : {}),
  };
}

/**
 * Finding identity across runs. A finding's raw id hashes the judge's quotes,
 * and a fresh judgment words them differently, so the same issue would come
 * back under a new id (a duplicate in review, a false "resolved"). So:
 *   1. same raw id as an earlier finding → that finding's id (carried forward);
 *   2. otherwise ask the judge whether it covers an open earlier finding of the
 *      same kind on the same items; the first it covers gives its id, further
 *      ones are listed in `covers` (folded in: neither resolved nor new).
 * Each earlier finding is claimed once. A failed call leaves the finding new.
 */
async function matchPrevious(findings, previous, { complete, pending, log }) {
  const prev = (previous?.findings ?? []).filter((f) => !f.dismissed);
  const byRaw = new Map(prev.map((f) => [f.rawId ?? f.id, f]));
  const claimed = new Set();
  const out = [];
  for (const f of findings) {
    const p = byRaw.get(f.rawId);
    if (p && !claimed.has(p.id)) { f.id = p.id; claimed.add(p.id); }
  }
  const items = (f) => f.sides.map((s) => s.itemId).join('|');
  for (const f of findings) {
    if (f.dismissed || claimed.has(f.id) || !complete) continue;
    const cands = prev.filter((p) => !claimed.has(p.id) && p.kind === f.kind && items(p) === items(f));
    for (const p of cands) {
      let r;
      try {
        r = parseMatch(await complete(matchMessages(p, f)));
      } catch (err) {
        pending.push({ target: f.sides[0].itemId, stage: 'match', error: err.message });
        break;
      }
      if (r.same) {
        claimed.add(p.id);
        if (!f.matched) {
          log(`same issue as ${p.id}: ${f.rawId} (${r.reason})`);
          out.push({ id: p.id, rawId: f.rawId, reason: r.reason });
          f.id = p.id;
          f.matched = { from: f.rawId, reason: r.reason };
        } else {
          // folded in: the earlier finding is covered by this one, not resolved
          log(`${p.id} is covered by ${f.id} (${r.reason})`);
          out.push({ id: p.id, coveredBy: f.id, reason: r.reason });
          (f.covers ??= []).push(p.id);
        }
      }
    }
  }
  return out;
}

/**
 * Run every check. `complete(messages) → text` is injected (proxy, recorded
 * answers, or a test double). Returns the findings document.
 *
 * Incremental: each unit (target + context) records its key and the model's
 * raw answers. A unit of `previous` with the same key and no failed call is
 * not asked again; its answers are parsed anew and its findings rebuilt, so
 * config changes (precedence, actions) still apply. `full` asks everything.
 */
export async function runChecks(cfg, snapshot, { complete, previous = null, full = false, concurrency = 4, now = new Date(), log = () => {} } = {}) {
  const findings = [];
  const pending = [];
  const checked = [];
  const prior = new Map(full ? [] : (previous?.checked ?? []).filter((u) => u.key && u.complete && u.answers).map((u) => [u.key, u]));
  for (const check of cfg.checks) {
    const targets = snapshot.items.filter((i) => i.source === check.target);
    const candidates = snapshot.items.filter((i) => check.against.includes(i.source));
    const index = buildIndex([...targets, ...candidates]);
    log(`check ${check.target} against ${check.against.join(', ')}: ${targets.length} targets, ${candidates.length} candidates`);
    await pool(targets, concurrency, async (target) => {
      const ctx = contextFor(index, target, candidates);
      const context = ctx.ids.map((id) => index.byId.get(id));
      const key = unitKey(cfg, target, context);
      const items = Object.fromEntries([target, ...context].map((i) => [i.id, itemHash(i)]));
      const reuse = prior.get(key);
      const unit = { target: target.id, context: ctx.ids, key, items, reused: !!reuse, complete: true, answers: { extract: null, rereads: [] } };
      checked.push(unit);
      if (context.length === 0) return;
      const fail = (stage, err) => { unit.complete = false; pending.push({ target: target.id, stage, error: err.message }); };
      let extracted;
      try {
        const text = reuse ? reuse.answers.extract : await complete(extractMessages(target, context));
        unit.answers.extract = text;
        extracted = parseExtract(text, ctx.ids);
      } catch (err) {
        fail('extract', err);
        return;
      }
      for (const [n, f] of extracted.entries()) {
        const other = f.otherId ? index.byId.get(f.otherId) : null;
        let reread;
        if (cfg.judge.readings === 2 && other) {
          try {
            const stored = reuse?.answers.rereads?.[n];
            let text = stored;
            if (typeof text !== 'string') {
              const t = locateQuote(target.text, f.targetQuote);
              const o = locateQuote(other.text, f.otherQuote);
              text = await complete(rereadMessages({
                kind: f.kind, other, otherQuote: f.otherQuote, otherLines: o.lines, target, targetQuote: f.targetQuote, targetLines: t.lines,
              }));
            }
            unit.answers.rereads[n] = text;
            reread = parseReread(text, f.kind);
          } catch (err) {
            reread = 'pending';
            fail('reread', err);
          }
        }
        const dependsOn = { unit: key, items: Object.fromEntries([target, other].filter(Boolean).map((i) => [i.id, items[i.id]])) };
        findings.push(buildFinding(cfg, f, target, other, reread, dependsOn));
      }
    });
  }

  const matches = await matchPrevious(findings, previous, { complete, pending, log });
  const before = new Map((previous?.findings ?? []).map((f) => [f.id, f]));
  for (const f of findings) f.status = before.has(f.id) ? 'still-open' : 'new';
  const now_ = new Set(findings.map((f) => f.id));
  const targetsNow = new Set(checked.map((c) => c.target));
  const covered = new Set(findings.flatMap((f) => f.covers ?? []));
  const resolved = (previous?.findings ?? [])
    .filter((f) => !now_.has(f.id) && !covered.has(f.id) && !f.dismissed && targetsNow.has(f.sides[0].itemId))
    .map((f) => ({ ...f, status: 'resolved' }));

  const reused = checked.filter((u) => u.reused).length;
  return {
    run: {
      id: now.toISOString().replace(/[:.]/g, '-'), startedAt: now.toISOString(), snapshot: snapshot.id, judge: cfg.judge,
      units: { total: checked.length, reused, judged: checked.filter((u) => !u.reused && u.context.length).length, full: !!full },
    },
    checked, pending, findings, resolved, matches,
  };
}

export function writeRun(cfg, doc) {
  const dir = path.join(cfg.workdir, 'runs', doc.run.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'findings.json'), JSON.stringify(doc, null, 2));
  return dir;
}

export function readRun(cfg, id) {
  const file = path.join(cfg.workdir, 'runs', id, 'findings.json');
  if (!fs.existsSync(file)) throw new Error(`no run ${id} in ${path.join(cfg.workdir, 'runs')}`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function latestRun(cfg) {
  const root = path.join(cfg.workdir, 'runs');
  if (!fs.existsSync(root)) return null;
  const last = fs.readdirSync(root).filter((d) => fs.existsSync(path.join(root, d, 'findings.json'))).sort().at(-1);
  return last ? JSON.parse(fs.readFileSync(path.join(root, last, 'findings.json'), 'utf8')) : null;
}
