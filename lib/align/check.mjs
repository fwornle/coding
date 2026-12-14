/**
 * Run the configured checks over a snapshot and build the findings document
 * (.planning/source-alignment.md, "Findings format").
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { actionFor, precedenceChange } from './config.mjs';
import { extractMessages, parseExtract, parseReread, rereadMessages } from './judge.mjs';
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
export function buildFinding(cfg, f, target, other, reread) {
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

  let change = f.change === 'both' ? sides.map((s) => s.source) : f.change && bySide[f.change] ? [bySide[f.change].source] : [];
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
    kind: f.kind, topic: f.topic, priority: f.priority, sides, supports, proposal,
    readings: {
      first: { supports: f.supports, reason: f.reason },
      second: reread === undefined ? null : reread === 'pending' ? 'pending' : reread,
      agree,
    },
    dismissed: reread && reread !== 'pending' ? !reread.real : false,
  };
}

/**
 * Run every check. `complete(messages) → text` is injected (proxy, recorded
 * answers, or a test double). Returns the findings document.
 */
export async function runChecks(cfg, snapshot, { complete, previous = null, concurrency = 4, now = new Date(), log = () => {} } = {}) {
  const findings = [];
  const pending = [];
  const checked = [];
  for (const check of cfg.checks) {
    const targets = snapshot.items.filter((i) => i.source === check.target);
    const candidates = snapshot.items.filter((i) => check.against.includes(i.source));
    const index = buildIndex([...targets, ...candidates]);
    log(`check ${check.target} against ${check.against.join(', ')}: ${targets.length} targets, ${candidates.length} candidates`);
    await pool(targets, concurrency, async (target) => {
      const ctx = contextFor(index, target, candidates);
      const context = ctx.ids.map((id) => index.byId.get(id));
      checked.push({ target: target.id, context: ctx.ids });
      if (context.length === 0) return;
      let extracted;
      try {
        extracted = parseExtract(await complete(extractMessages(target, context)), ctx.ids);
      } catch (err) {
        pending.push({ target: target.id, stage: 'extract', error: err.message });
        return;
      }
      for (const f of extracted) {
        const other = f.otherId ? index.byId.get(f.otherId) : null;
        let reread;
        if (cfg.judge.readings === 2 && other) {
          try {
            const t = locateQuote(target.text, f.targetQuote);
            const o = locateQuote(other.text, f.otherQuote);
            reread = parseReread(await complete(rereadMessages({
              kind: f.kind, other, otherQuote: f.otherQuote, otherLines: o.lines, target, targetQuote: f.targetQuote, targetLines: t.lines,
            })), f.kind);
          } catch (err) {
            reread = 'pending';
            pending.push({ target: target.id, stage: 'reread', error: err.message });
          }
        }
        findings.push(buildFinding(cfg, f, target, other, reread));
      }
    });
  }

  const before = new Map((previous?.findings ?? []).map((f) => [f.id, f]));
  for (const f of findings) f.status = before.has(f.id) ? 'still-open' : 'new';
  const now_ = new Set(findings.map((f) => f.id));
  const targetsNow = new Set(checked.map((c) => c.target));
  const resolved = (previous?.findings ?? [])
    .filter((f) => !now_.has(f.id) && !f.dismissed && targetsNow.has(f.sides[0].itemId))
    .map((f) => ({ ...f, status: 'resolved' }));

  return {
    run: { id: now.toISOString().replace(/[:.]/g, '-'), startedAt: now.toISOString(), snapshot: snapshot.id, judge: cfg.judge },
    checked, pending, findings, resolved,
  };
}

export function writeRun(cfg, doc) {
  const dir = path.join(cfg.workdir, 'runs', doc.run.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'findings.json'), JSON.stringify(doc, null, 2));
  return dir;
}

export function latestRun(cfg) {
  const root = path.join(cfg.workdir, 'runs');
  if (!fs.existsSync(root)) return null;
  const last = fs.readdirSync(root).filter((d) => fs.existsSync(path.join(root, d, 'findings.json'))).sort().at(-1);
  return last ? JSON.parse(fs.readFileSync(path.join(root, last, 'findings.json'), 'utf8')) : null;
}
