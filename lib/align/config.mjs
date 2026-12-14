/**
 * align.yaml — what to compare, how to judge, what accepting a finding does.
 *
 * sources:            things that hold statements
 *   - id: confluence-raas
 *     kind: confluence          # pages fetched with confcli (full text, code blocks kept)
 *     pages: ['1761176449']     # and/or
 *     roots: ['1761176057']     # a page and everything below it
 *   - id: pack-raas
 *     kind: pack                # a git checkout, read at `ref` (never the working tree)
 *     repo: ~/Agentic/_work/knowledge-pack-raas-foundations
 *     ref: main
 *     include: ['content/**\/*.md']
 *   - id: reprocessing
 *     kind: code
 *     repo: ~/Agentic/_work/reprocessing
 *     ref: 64b9d22f1
 *     include: ['**\/*.java', '**\/*.yaml']
 *
 * checks:             which source is read against which
 *   - target: pack-raas
 *     against: [confluence-raas, reprocessing]
 *
 * precedence:         which side a proposal SHOULD change when the judge cannot tell.
 *                     Never hides a finding; the first matching rule wins.
 *   - topic: behaviour          # behaviour | decision | concept | reference | any
 *     prefer: code
 *     reason: the code is what runs
 *
 * actions:            what accepting a finding does, per target source kind and kind
 *   confluence: { default: comment, contradiction: change-request }
 *   pack:       { default: pull-request }
 *   code:       { default: issue }
 *
 * kb:                 where findings go for review (A2), optional
 *   url: http://localhost:8090  # a km-core API (≥ 0.2.3) with a curation gate: OKM, obs-api
 *
 * judge:
 *   process: source-alignment   # proxy route
 *   complexity: high
 *   readings: 2                 # 1 = extraction only; 2 = each finding re-read with sides swapped
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const yaml = require('../features/vendor/js-yaml.cjs');

export const SOURCE_KINDS = ['confluence', 'pack', 'mkdocs', 'code'];
export const FINDING_KINDS = ['contradiction', 'outdated', 'missing-here', 'only-here', 'code-finding'];
export const TOPICS = ['behaviour', 'decision', 'concept', 'reference', 'any'];
export const ACTIONS = ['edit', 'comment', 'change-request', 'pull-request', 'issue', 'draft-pr', 'none'];

const DEFAULT_ACTIONS = {
  confluence: { default: 'comment' },
  pack: { default: 'pull-request' },
  mkdocs: { default: 'pull-request' },
  code: { default: 'issue' },
};

const expandHome = (p) => (typeof p === 'string' && p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

/** Problems with a parsed config, as readable strings (empty = valid). */
export function validateConfig(cfg) {
  const errs = [];
  if (!cfg || typeof cfg !== 'object') return ['config is not a mapping'];
  const ids = new Set();
  if (!Array.isArray(cfg.sources) || cfg.sources.length === 0) errs.push('sources: at least one source');
  for (const [i, s] of (cfg.sources ?? []).entries()) {
    const where = `sources[${i}]${s?.id ? ` (${s.id})` : ''}`;
    if (!s?.id) errs.push(`${where}: id required`);
    else if (ids.has(s.id)) errs.push(`${where}: duplicate id`);
    else ids.add(s.id);
    if (!SOURCE_KINDS.includes(s?.kind)) errs.push(`${where}: kind must be one of ${SOURCE_KINDS.join(', ')}`);
    if (s?.kind === 'confluence' && !(s.pages?.length || s.roots?.length)) errs.push(`${where}: pages or roots required`);
    if (s?.kind && s.kind !== 'confluence' && !s.repo) errs.push(`${where}: repo required`);
  }
  if (!Array.isArray(cfg.checks) || cfg.checks.length === 0) errs.push('checks: at least one check');
  for (const [i, c] of (cfg.checks ?? []).entries()) {
    if (!ids.has(c?.target)) errs.push(`checks[${i}]: target "${c?.target}" is not a source id`);
    for (const a of c?.against ?? []) if (!ids.has(a)) errs.push(`checks[${i}]: against "${a}" is not a source id`);
    if (!c?.against?.length) errs.push(`checks[${i}]: against needs at least one source`);
  }
  for (const [i, r] of (cfg.precedence ?? []).entries()) {
    if (r.topic && !TOPICS.includes(r.topic)) errs.push(`precedence[${i}]: topic must be one of ${TOPICS.join(', ')}`);
    if (!r.prefer || !(SOURCE_KINDS.includes(r.prefer) || ids.has(r.prefer))) errs.push(`precedence[${i}]: prefer must be a source kind or id`);
  }
  for (const [kind, map] of Object.entries(cfg.actions ?? {})) {
    if (!SOURCE_KINDS.includes(kind)) errs.push(`actions.${kind}: not a source kind`);
    for (const [fk, act] of Object.entries(map ?? {})) {
      if (fk !== 'default' && !FINDING_KINDS.includes(fk)) errs.push(`actions.${kind}.${fk}: not a finding kind`);
      if (!ACTIONS.includes(act)) errs.push(`actions.${kind}.${fk}: action must be one of ${ACTIONS.join(', ')}`);
    }
  }
  if (cfg.kb !== undefined && !/^https?:\/\/\S+$/.test(String(cfg.kb?.url ?? ''))) errs.push('kb.url: an http(s) URL');
  const readings = cfg.judge?.readings;
  if (readings !== undefined && readings !== 1 && readings !== 2) errs.push('judge.readings: 1 or 2');
  return errs;
}

/** Parse, validate and fill defaults. Throws with every problem listed. */
export function parseConfig(text, { baseDir = process.cwd() } = {}) {
  const cfg = yaml.load(text) ?? {};
  const errs = validateConfig(cfg);
  if (errs.length) throw new Error(`invalid align config:\n  - ${errs.join('\n  - ')}`);
  return {
    workdir: path.resolve(baseDir, expandHome(cfg.workdir ?? '.align')),
    sources: cfg.sources.map((s) => ({ include: ['**/*'], ref: 'HEAD', ...s, ...(s.repo ? { repo: path.resolve(baseDir, expandHome(s.repo)) } : {}) })),
    checks: cfg.checks,
    precedence: cfg.precedence ?? [],
    actions: Object.fromEntries(SOURCE_KINDS.map((k) => [k, { ...DEFAULT_ACTIONS[k], ...(cfg.actions?.[k] ?? {}) }])),
    judge: { process: 'source-alignment', complexity: 'high', readings: 2, ...(cfg.judge ?? {}) },
    kb: cfg.kb ? { url: String(cfg.kb.url).replace(/\/$/, '') } : null,
  };
}

export function loadConfig(file) {
  return parseConfig(fs.readFileSync(file, 'utf8'), { baseDir: path.dirname(path.resolve(file)) });
}

/** The action accepting a finding of `kind` on a `sourceKind` source runs. */
export function actionFor(cfg, sourceKind, kind) {
  const map = cfg.actions[sourceKind] ?? {};
  return map[kind] ?? map.default ?? 'none';
}

/**
 * The side a proposal should change when the judge left it undecided: the
 * first precedence rule whose topic matches names the side to KEEP; the other
 * side changes. Returns the source id to change, or null (stay undecided).
 */
export function precedenceChange(cfg, topic, sides) {
  for (const r of cfg.precedence) {
    if (r.topic && r.topic !== 'any' && r.topic !== topic) continue;
    const keep = sides.find((s) => s.source === r.prefer || s.sourceKind === r.prefer);
    const change = sides.find((s) => s !== keep);
    if (keep && change) return { change: change.source, reason: r.reason ?? `precedence: prefer ${r.prefer}` };
  }
  return null;
}
