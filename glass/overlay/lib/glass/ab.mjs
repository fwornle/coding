// lib/glass/ab.mjs — `glass ab`: one coding agent, one prompt, two or more models.
//
// An experiment is a list of variants (a label and the provider/model the agent
// is pointed at) run `repeats` times each. Every round runs each variant once, in
// a fresh random order, so drift over the run (a warming cache, a busy server,
// the network) falls on every variant alike rather than on whichever ran last.
//
// Each trial is a glass session of its own: its calls are rows of the token DB
// under the session's task id, which the experiment file records — that is the
// join. The file lives at <data>/ab/<id>/experiment.json and is rewritten after
// every trial, so the UI and `glass ab report` read a running experiment too.
//
// Result quality is whatever the `--check` command says (its exit code). There is
// no LLM judge: a pass rate is only as good as the check.
//
// An optional `--before-trial` command runs before every trial (to put a server on
// the variant's weights, to clear its cache). When it fails, the trial is recorded
// as failed with that reason and neither the agent nor the check runs.
//
// This module is the part without side effects on the machine (apart from the
// experiment files): the schedule, the store, the orchestration loop with the
// trial runner injected, and the report. ab-cli.mjs runs real agents.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const AB_AGENTS = Object.freeze(['pi', 'opencode', 'claude', 'copilot']);
const ID = /^ab-[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/;
const LABEL = /^[A-Za-z0-9._-]{1,40}$/;

// ── variants and the agents' command lines ──

/**
 * `label=provider/model`. The model may hold slashes of its own
 * (`local-llama/Qwen/Qwen3.5-4B` → provider local-llama, model Qwen/Qwen3.5-4B).
 * claude and copilot take a bare model (`label=model`): they have no providers.
 * Two variants may name the same provider/model: only the label must differ
 * (one server whose weights a --before-trial hook switches per variant).
 */
export function parseVariant(spec, agent) {
  const m = /^([^=]+)=(.+)$/.exec(String(spec || ''));
  if (!m) throw new Error(`--variant ${spec}: expected label=provider/model`);
  const label = m[1].trim();
  if (!LABEL.test(label)) throw new Error(`--variant ${spec}: the label may use letters, digits, '.', '_' and '-' (at most 40)`);
  const target = m[2].trim();
  if (agent === 'claude' || agent === 'copilot') return { label, provider: '', model: target };
  const slash = target.indexOf('/');
  if (slash <= 0 || slash === target.length - 1) throw new Error(`--variant ${spec}: ${agent} needs provider/model`);
  return { label, provider: target.slice(0, slash), model: target.slice(slash + 1) };
}

/**
 * The agent's non-interactive command line for one trial. Each runs unattended
 * in a throwaway copy of the repository, so each is given the permission flag
 * it needs to act without asking: a prompt nobody can answer would hang the run.
 */
export function agentArgs(agent, { provider, model }, prompt, extra = []) {
  switch (agent) {
    case 'pi': return ['-p', '--no-session', '--approve', '--provider', provider, '--model', model, ...extra, prompt];
    case 'opencode': return ['run', '-m', `${provider}/${model}`, '--dangerously-skip-permissions', ...extra, prompt];
    case 'claude': return ['-p', prompt, '--model', model, '--permission-mode', 'acceptEdits', ...extra];
    case 'copilot': return ['-p', prompt, '--model', model, '--allow-all-tools', '--no-ask-user', ...extra];
    default: throw new Error(`glass ab: unknown agent "${agent}" (one of ${AB_AGENTS.join(', ')})`);
  }
}

// ── schedule ──

/** A small seeded PRNG (mulberry32): the same seed, the same order. */
export function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Rounds × variants, each round in its own shuffled order; trial numbers from 1. */
export function schedule(variants, repeats, random = Math.random) {
  const plan = [];
  for (let round = 1; round <= repeats; round++) {
    const order = variants.map((v) => v.label);
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    for (const variant of order) plan.push({ n: plan.length + 1, round, variant });
  }
  return plan;
}

// ── the experiment store ──

export const abDir = (dataDir) => path.join(dataDir, 'ab');
export const isExperimentId = (id) => typeof id === 'string' && ID.test(id);

export function experimentId(now = new Date(), rand = crypto.randomBytes(3).toString('hex')) {
  const p = (n) => String(n).padStart(2, '0');
  const day = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}`;
  const time = `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `ab-${day}-${time}-${rand}`;
}

/** The trial's own directory (agent and check output, its working copy while it runs). */
export function trialDir(dataDir, id, trial) {
  return path.join(abDir(dataDir), id, 'trials', `${String(trial.n).padStart(3, '0')}-${trial.variant}`);
}

/** Written whole and renamed into place: a reader never sees half a file. */
export function saveExperiment(dataDir, exp) {
  const dir = path.join(abDir(dataDir), exp.id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'experiment.json');
  const tmp = `${file}.${process.pid}.part`;
  fs.writeFileSync(tmp, `${JSON.stringify(exp, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return file;
}

export function readExperiment(dataDir, id) {
  if (!isExperimentId(id)) return null;
  try { return JSON.parse(fs.readFileSync(path.join(abDir(dataDir), id, 'experiment.json'), 'utf8')); } catch { return null; }
}

/** Every experiment, newest first. */
export function listExperiments(dataDir) {
  let names = [];
  try { names = fs.readdirSync(abDir(dataDir)).filter(isExperimentId); } catch { return []; }
  return names.map((id) => readExperiment(dataDir, id)).filter(Boolean)
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
}

/** How a trial that ran ended, in one word or two: what the per-trial table's columns add up to. */
export function trialResult(t) {
  if (t.leak?.contaminated === true) return 'contaminated';
  if (t.timed_out === true) return 'timed out';
  if (agentFailed(t)) return 'agent failed';
  if (!t.check) return 'finished';
  return t.check.passed === true ? 'passed' : 'failed';
}

/**
 * Whose call a task id is, for the routing views: task id → { id, label, variant, trial } of
 * every trial that ran, and of the running ones (`live`: open sessions with their `ab` tag).
 * With what a call's details show: `trials` planned, the `model` under test as the agent
 * names it, the trial's `result` (trialResult, or 'running') and its agent's `wallMs`.
 */
export function trialsByTask(dataDir, live = []) {
  const out = new Map();
  const experiments = new Map();
  const entry = (id, variant, trial, result, wallMs) => {
    const e = experiments.get(id);
    const v = e?.variants?.find((x) => x.label === variant);
    return {
      id, label: e?.label || '', variant, trial, trials: e?.plan?.length ?? null,
      model: v ? [v.provider, v.model].filter(Boolean).join('/') : '', result, wallMs,
    };
  };
  for (const e of listExperiments(dataDir)) {
    experiments.set(e.id, e);
    for (const t of e.trials || []) if (t.task_id) out.set(t.task_id, entry(e.id, t.variant, t.n, trialResult(t), t.wall_ms ?? null));
  }
  for (const s of live) if (s.ab) out.set(s.taskId, entry(s.ab.experiment, s.ab.variant, s.ab.trial, 'running', null));
  return out;
}

const pidAlive = (pid) => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
};

/** 'running' only while the `glass ab run` that writes it is alive; else 'interrupted'. */
export function effectiveStatus(exp, alive = pidAlive) {
  return exp.status === 'running' && !alive(exp.pid) ? 'interrupted' : exp.status;
}

// ── orchestration ──

/**
 * Run every planned trial in order. `runTrial(trial, variant, exp)` does one —
 * workspace, session, agent, check — and resolves to its result; what it throws
 * is recorded on the trial as `error` (and logged), never dropped: a variant
 * whose agent cannot start must show up as failures, not as fewer trials.
 * The experiment is saved after every trial, and `current` names the running trial and
 * its step (`progress(phase, extra)`, the runner's fourth argument, moves it on).
 * An aborted signal stops the loop
 * between trials (the running one is the runner's to stop).
 */
export async function runExperiment(exp, { runTrial, save, signal = null, log = () => {}, now = () => new Date() }) {
  const byLabel = new Map(exp.variants.map((v) => [v.label, v]));
  exp.status = 'running';
  save(exp);
  for (const planned of exp.plan) {
    if (signal?.aborted) break;
    if (exp.trials.some((t) => t.n === planned.n)) continue;
    const variant = byLabel.get(planned.variant);
    const started = now().toISOString();
    log(`trial ${planned.n}/${exp.plan.length} · round ${planned.round} · ${variant.label} (${variant.provider ? `${variant.provider}/` : ''}${variant.model})`);
    // What runs now, for a reader of the experiment (the A/B page): the trial and its step.
    exp.current = { n: planned.n, round: planned.round, variant: planned.variant, started_at: started, phase: 'preparing', phase_at: started };
    save(exp);
    const progress = (phase, extra = {}) => {
      exp.current = { ...exp.current, ...extra, phase, phase_at: now().toISOString() };
      save(exp);
    };
    let result;
    try {
      result = await runTrial(planned, variant, exp, progress);
    } catch (err) {
      result = { error: String(err?.message || err) };
      log(`  ✗ ${result.error}`);
    }
    delete exp.current;
    exp.trials.push({ ...planned, started_at: started, ended_at: now().toISOString(), ...result });
    save(exp);
  }
  delete exp.current;
  exp.status = signal?.aborted ? 'aborted' : 'done';
  exp.finished_at = now().toISOString();
  save(exp);
  return exp;
}

// ── statistics ──

const nums = (xs) => xs.filter((x) => typeof x === 'number' && Number.isFinite(x));

export function mean(xs) {
  const v = nums(xs);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

/** Sample standard deviation (n − 1): repeats are few, and a sample. null below 2 values. */
export function stddev(xs) {
  const v = nums(xs);
  if (v.length < 2) return null;
  const m = mean(v);
  return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (v.length - 1));
}

/** Percentile by linear interpolation between closest ranks (p in 0..100). */
export function percentile(xs, p) {
  const v = nums(xs).sort((a, b) => a - b);
  if (!v.length) return null;
  const at = (p / 100) * (v.length - 1);
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return v[lo] + (v[hi] - v[lo]) * (at - lo);
}

// ── the report ──

const has = (db, col) => db.prepare("SELECT COUNT(*) AS c FROM pragma_table_info('token_usage') WHERE name = ?").get(col).c === 1;

/**
 * The calls of the given sessions, by task id. Columns a token DB from before
 * them does not have read as null (not measured), never 0.
 */
export function callsByTask(db, taskIds) {
  const out = new Map(taskIds.map((t) => [t, []]));
  if (!db || !taskIds.length) return out;
  const col = (name, fallback = 'NULL') => (has(db, name) ? name : fallback);
  const marks = taskIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT task_id, timestamp, model, provider, input_tokens AS input, output_tokens AS output,
           ${col('cache_read_tokens', '0')} AS cache_read, ${col('reasoning_tokens', '0')} AS reasoning,
           latency_ms, ${col('ttft_ms')} AS ttft_ms, ${col('tool_calls')} AS tool_calls,
           ${col('call_kind', "''")} AS call_kind
    FROM token_usage WHERE task_id IN (${marks}) ORDER BY timestamp
  `).all(...taskIds);
  for (const r of rows) out.get(r.task_id)?.push(r);
  return out;
}

const sum = (rows, k) => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
// null when no call reported the value at all (an older daemon, a buffered body).
const sumMeasured = (rows, k) => (rows.some((r) => r[k] !== null && r[k] !== undefined) ? sum(rows, k) : null);
const agentFailed = (t) => Boolean(t.error) || t.timed_out === true || (typeof t.agent_exit === 'number' && t.agent_exit !== 0);

/** One trial with its measured facts — a row of the per-trial table. */
export function trialFacts(t, calls = []) {
  return {
    n: t.n, round: t.round, variant: t.variant, task_id: t.task_id || null,
    started_at: t.started_at || null, ended_at: t.ended_at || null, wall_ms: t.wall_ms ?? null,
    total_ms: t.started_at && t.ended_at ? Date.parse(t.ended_at) - Date.parse(t.started_at) : null,
    agent_exit: t.agent_exit ?? null, timed_out: Boolean(t.timed_out), error: t.error || null,
    agent_failed: agentFailed(t),
    before_trial: t.before_trial ? { exit: t.before_trial.exit ?? null, wall_ms: t.before_trial.wall_ms ?? null, timed_out: Boolean(t.before_trial.timed_out), passed: t.before_trial.exit === 0 && !t.before_trial.timed_out } : null,
    check: t.check ? { exit: t.check.exit ?? null, passed: t.check.passed === true, wall_ms: t.check.wall_ms ?? null, timed_out: Boolean(t.check.timed_out) } : null,
    output_tps: outputRate(calls),
    // The leak scan's verdict (ab-leak.mjs): true, false, or null when there was no scan
    // or it gave no verdict. A contaminated trial's check result is kept but not counted.
    contaminated: t.leak ? (typeof t.leak.contaminated === 'boolean' ? t.leak.contaminated : null) : null,
    leak_hits: t.leak?.hits || [],
    calls: calls.length,
    models: [...new Set(calls.map((c) => c.model))],
    input: sum(calls, 'input'), output: sum(calls, 'output'), reasoning: sum(calls, 'reasoning'), cache_read: sum(calls, 'cache_read'),
    tool_calls: sumMeasured(calls, 'tool_calls'),
    turns: calls.filter((c) => c.call_kind === 'main').length,
    latency_p50_ms: percentile(calls.map((c) => c.latency_ms), 50),
    ttft_p50_ms: percentile(calls.map((c) => c.ttft_ms), 50),
  };
}

/**
 * Per variant: trials, agent failures, the check's pass rate, wall time
 * mean ± sd, call latency p50/p95 and TTFT p50 over all its calls, and the
 * per-trial means of tokens, calls, tool calls and turns. `models` is what the
 * rows say answered — the check that a variant really ran on its model.
 */
export function experimentReport(exp, callsOf = new Map()) {
  const trials = exp.trials.map((t) => trialFacts(t, callsOf.get(t.task_id) || []));
  const variants = exp.variants.map((v) => {
    const mine = trials.filter((t) => t.variant === v.label);
    const calls = mine.flatMap((t) => callsOf.get(t.task_id) || []);
    const checked = mine.filter((t) => t.check && t.contaminated !== true);
    const passed = checked.filter((t) => t.check.passed).length;
    const per = (k) => mean(mine.map((t) => t[k]));
    return {
      label: v.label, provider: v.provider, model: v.model,
      models: [...new Set(calls.map((c) => c.model))],
      trials: mine.length,
      planned: exp.plan.filter((p) => p.variant === v.label).length,
      agent_failures: mine.filter((t) => t.agent_failed).length,
      unmeasured: mine.filter((t) => !t.calls).length,
      contaminated: mine.filter((t) => t.contaminated === true).length,
      checked: checked.length, passed,
      pass_rate: checked.length ? passed / checked.length : null,
      wall_ms: { mean: mean(mine.map((t) => t.wall_ms)), sd: stddev(mine.map((t) => t.wall_ms)) },
      latency_ms: { p50: percentile(calls.map((c) => c.latency_ms), 50), p95: percentile(calls.map((c) => c.latency_ms), 95) },
      ttft_ms: { p50: percentile(calls.map((c) => c.ttft_ms), 50), n: nums(calls.map((c) => c.ttft_ms)).length },
      per_trial: {
        input: per('input'), output: per('output'), reasoning: per('reasoning'), cache_read: per('cache_read'),
        calls: per('calls'), tool_calls: per('tool_calls'), turns: per('turns'),
      },
      totals: {
        calls: calls.length, input: sum(calls, 'input'), output: sum(calls, 'output'),
        reasoning: sum(calls, 'reasoning'), cache_read: sum(calls, 'cache_read'), tool_calls: sumMeasured(calls, 'tool_calls'),
      },
    };
  });
  // the running trial's calls count too: its generation speed is known before it ends
  const allCalls = [...exp.trials.map((t) => t.task_id), exp.current?.task_id].flatMap((id) => (id && callsOf.get(id)) || []);
  return {
    id: exp.id, label: exp.label || '', agent: exp.agent, prompt: exp.prompt, check: exp.check || null,
    before_trial: exp.before_trial || null,
    kept_out: keptOut(exp),
    repo: exp.repo, repeats: exp.repeats, seed: exp.seed, status: exp.status,
    created_at: exp.created_at, finished_at: exp.finished_at || null,
    timeout_s: exp.timeout_s ?? null,
    variants, trials,
    current: exp.status === 'running' && exp.current ? currentTrial(exp.current, callsOf.get(exp.current.task_id) || []) : null,
    progress: progressOf(exp, trials),
    advice: speedAdvice(exp, trials, allCalls),
  };
}

/** Output tokens per second of generation (call time after the first token), over calls that report both. */
export function outputRate(calls) {
  let tokens = 0;
  let ms = 0;
  for (const c of calls) {
    const out = Number(c.output) || 0;
    const gen = (Number(c.latency_ms) || 0) - (Number(c.ttft_ms) || 0);
    if (out > 0 && gen > 0) { tokens += out; ms += gen; }
  }
  return ms > 0 && tokens >= 20 ? tokens / (ms / 1000) : null;
}

/** The running trial: its step, and the calls its session has made so far. */
function currentTrial(cur, calls) {
  return {
    n: cur.n, round: cur.round, variant: cur.variant, phase: cur.phase,
    started_at: cur.started_at, phase_at: cur.phase_at, task_id: cur.task_id || null,
    calls: calls.length, input: sum(calls, 'input'), output: sum(calls, 'output'),
    last_call_at: calls.length ? calls[calls.length - 1].timestamp ?? null : null,
    output_tps: outputRate(calls),
  };
}

/** Trials done of planned, the mean trial time, and what remains at that pace. */
function progressOf(exp, trials) {
  const done = trials.length;
  const planned = exp.plan.length;
  const trialMs = mean(trials.map((t) => t.total_ms));
  let remainingMs = null;
  if (trialMs !== null && exp.status === 'running') {
    const elapsed = exp.current?.started_at ? Math.max(0, Date.now() - Date.parse(exp.current.started_at)) : 0;
    const left = planned - done - (exp.current ? 1 : 0);
    remainingMs = left * trialMs + (exp.current ? Math.max(trialMs - elapsed, 0) : 0);
  }
  return { done, planned, trial_ms: trialMs, remaining_ms: remainingMs };
}

const pct = (x) => `${Math.round(x * 100)} %`;
const secs = (ms) => (ms >= 120_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`);

/**
 * Where the experiment's time goes, and what would shorten it — read from what was
 * measured, so a hint appears only when the data shows the cause. Each: { key, text }.
 */
export function speedAdvice(exp, trials, calls) {
  const advice = [];
  const total = trials.reduce((a, t) => a + (t.total_ms || 0), 0);
  const rate = outputRate(calls);
  const out = sum(calls, 'output');
  if (rate !== null && rate < 25 && out >= 500) {
    const local = exp.variants.some((v) => /llama|local|ollama|lmstudio/i.test(`${v.provider}`));
    advice.push({
      key: 'generation',
      text: `The model generates ≈${rate.toFixed(1)} tokens/s: the ${out.toLocaleString('en-US')} output tokens so far took ${secs(out / rate * 1000)} of call time. `
        + (local
          ? 'On a local llama.cpp server, generation speed is set by memory bandwidth: a quantised GGUF (Q8_0 ≈2×, Q4_K_M ≈3–4× faster than F16) or a GPU with more bandwidth shortens every call. Give every variant the same quantisation.'
          : 'A faster endpoint or a smaller model shortens every call.'),
    });
  }
  if (!trials.length || !total) return advice;
  const timedOut = trials.filter((t) => t.timed_out);
  if (timedOut.length) {
    const lost = timedOut.reduce((a, t) => a + (t.wall_ms || 0), 0);
    const others = trials.filter((t) => !t.timed_out && t.wall_ms).map((t) => t.wall_ms).sort((a, b) => a - b);
    const typical = others.length ? others[Math.floor(others.length / 2)] : null;
    advice.push({
      key: 'timeouts',
      text: `${timedOut.length} trial(s) ran until --timeout (${exp.timeout_s} s): ${pct(lost / total)} of the time so far. `
        + (typical ? `The other agent runs took ${secs(typical)} at the median; an agent still going long after that is usually looping, and a --timeout of about ${secs(Math.max(4 * typical, 60_000))} bounds it.` : 'A lower --timeout bounds a looping agent.'),
    });
  }
  const before = trials.reduce((a, t) => a + (t.before_trial?.wall_ms || 0), 0);
  if (before / total >= 0.15) {
    advice.push({ key: 'before-trial', text: `The --before-trial hook (switching the model) takes ${pct(before / total)} of the time, ${secs(before / trials.length)} per trial. It runs before every trial, so its own speed is what to shorten.` });
  }
  const check = trials.reduce((a, t) => a + (t.check?.wall_ms || 0), 0);
  if (check / total >= 0.15) {
    advice.push({ key: 'check', text: `The --check takes ${pct(check / total)} of the time, ${secs(check / trials.length)} per trial.` });
  }
  const perTrial = trials.map((t) => t.calls).filter((n) => n > 0).sort((a, b) => a - b);
  if (perTrial.length >= 3) {
    const median = perTrial[Math.floor(perTrial.length / 2)];
    const loop = trials.filter((t) => t.calls >= Math.max(10, 3 * median));
    if (loop.length) {
      advice.push({ key: 'loops', text: `${loop.map((t) => `Trial ${t.n} made ${t.calls} calls`).join(', ')}, against a median of ${median}: the agent repeated itself. Its calls, not the model's speed, cost that time.` });
    }
  }
  return advice;
}

/** What the experiment kept away from its trials (null: nothing). */
export function keptOut(exp) {
  const exclude = exp.exclude || [];
  if (!exp.leak && !exclude.length && !exp.confine && !exp.confine_unavailable && !exp.box) return null;
  return {
    exclude, confine: Boolean(exp.confine), confine_unavailable: exp.confine_unavailable || null,
    box: exp.box ? { image: exp.box.image, volume: exp.box.volume || null } : null,
    leak_terms: exp.leak?.terms ?? 0, leak_files: (exp.leak?.files || []).map((f) => path.basename(f)),
  };
}

/** One line of the experiment list. */
export function experimentSummary(exp) {
  return {
    id: exp.id, label: exp.label || '', agent: exp.agent, status: exp.status, created_at: exp.created_at,
    finished_at: exp.finished_at || null, repeats: exp.repeats, check: Boolean(exp.check), before_trial: Boolean(exp.before_trial),
    variants: exp.variants.map((v) => ({ label: v.label, provider: v.provider, model: v.model })),
    trials: exp.trials.length, planned: exp.plan.length,
  };
}

// ── formatting ──

const dash = '—';
const fmtMs = (ms) => (ms === null || ms === undefined ? dash : ms >= 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
const fmtN = (x, digits = 0) => (x === null || x === undefined ? dash : Number(x).toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits }));
const fmtPct = (x) => (x === null || x === undefined ? dash : `${Math.round(x * 100)} %`);

/** The metric rows of the comparison table: [label, value of a variant]. */
export const METRICS = Object.freeze([
  ['model', (v) => `${v.provider ? `${v.provider}/` : ''}${v.model}`],
  ['answered by', (v) => (v.models.length ? v.models.join(', ') : dash)],
  ['trials', (v) => `${v.trials}${v.trials < v.planned ? ` of ${v.planned}` : ''}`],
  ['agent failures', (v) => String(v.agent_failures)],
  ['unmeasured trials', (v) => String(v.unmeasured)],
  ['contaminated trials', (v) => String(v.contaminated), (r) => Boolean(r.kept_out && (r.kept_out.leak_terms || r.kept_out.leak_files.length))],
  ['pass rate (--check)', (v) => (v.checked ? `${fmtPct(v.pass_rate)} (${v.passed}/${v.checked})` : dash)],
  ['wall time mean ± sd', (v) => (v.wall_ms.mean === null ? dash : `${fmtMs(v.wall_ms.mean)}${v.wall_ms.sd === null ? '' : ` ± ${fmtMs(v.wall_ms.sd)}`}`)],
  ['call latency p50 / p95', (v) => `${fmtMs(v.latency_ms.p50)} / ${fmtMs(v.latency_ms.p95)}`],
  ['TTFT p50', (v) => (v.ttft_ms.n ? `${fmtMs(v.ttft_ms.p50)} (${v.ttft_ms.n} streamed)` : dash)],
  ['tokens in / trial', (v) => fmtN(v.per_trial.input)],
  ['cache read / trial', (v) => fmtN(v.per_trial.cache_read)],
  ['tokens out / trial', (v) => fmtN(v.per_trial.output)],
  ['  of which reasoning', (v) => fmtN(v.per_trial.reasoning)],
  ['calls / trial', (v) => fmtN(v.per_trial.calls, 1)],
  ['tool calls / trial', (v) => fmtN(v.per_trial.tool_calls, 1)],
  ['turns / trial', (v) => fmtN(v.per_trial.turns, 1)],
]);

function table(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  return rows.map((r) => r.map((c, i) => String(c).padEnd(widths[i])).join('  ').trimEnd()).join('\n');
}

/** The report as text: the header, metrics × variants, then one line per trial. */
export function formatReport(r) {
  const lines = [
    `${r.id}${r.label ? ` · ${r.label}` : ''} · ${r.agent} · ${r.status} · ${r.repeats} round(s)${r.seed !== undefined ? ` · seed ${r.seed}` : ''}`,
    `prompt: ${r.prompt.length > 100 ? `${r.prompt.slice(0, 97)}…` : r.prompt}`,
    `check:  ${r.check || '(none — no pass rate)'}`,
    ...(r.before_trial ? [`before: ${r.before_trial}`] : []),
    ...(r.kept_out ? [`kept out: ${keptOutLine(r.kept_out)}`] : []),
    '',
    table([['', ...r.variants.map((v) => v.label)], ...METRICS.filter(([, , when]) => !when || when(r)).map(([name, f]) => [name, ...r.variants.map(f)])]),
    '',
    table([
      ['trial', 'round', 'variant', 'agent', 'check', 'wall', 'calls', 'in', 'out', 'tools', 'task'],
      ...r.trials.map((t) => [
        t.n, t.round, t.variant,
        t.before_trial && !t.before_trial.passed ? 'skipped' : t.error ? 'error' : t.timed_out ? 'timeout' : t.agent_exit === null ? dash : `exit ${t.agent_exit}`,
        t.contaminated ? 'void (leak)' : t.check ? (t.check.passed ? 'pass' : t.check.timed_out ? 'timeout' : `fail ${t.check.exit}`) : dash,
        fmtMs(t.wall_ms), t.calls, fmtN(t.input), fmtN(t.output), t.tool_calls ?? dash, t.task_id || dash,
      ]),
    ]),
  ];
  for (const t of r.trials.filter((x) => x.error)) lines.push(`  trial ${t.n}: ${t.error}`);
  for (const t of r.trials.filter((x) => x.contaminated)) {
    lines.push(`  trial ${t.n}: contaminated — its model was sent ${t.leak_hits.filter((h) => !h.weak).map((h) => (h.kind === 'term' ? `leak term ${h.term}` : `${h.file} (${h.windows} passages)`)).join(', ')}`);
  }
  if (r.advice?.length) {
    lines.push('', 'where the time goes:');
    for (const a of r.advice) lines.push(`  · ${a.text}`);
  }
  lines.push('', `Quality is the --check exit code (glass grades nothing itself; the check may run tests or a judge)${r.kept_out?.leak_terms || r.kept_out?.leak_files?.length ? ', without contaminated trials' : ''}. Means are per trial; latency and TTFT over all calls.`);
  return lines.join('\n');
}

function keptOutLine(k) {
  return [
    k.exclude.length ? `--exclude ${k.exclude.join(' ')}` : '',
    k.leak_terms ? `${k.leak_terms} leak term(s)` : '',
    k.leak_files.length ? `leak file(s) ${k.leak_files.join(', ')}` : '',
    k.confine ? 'agent confined' : '',
    k.confine_unavailable ? `not confined (${k.confine_unavailable})` : '',
    k.box ? `agent in a box (${k.box.image})` : '',
  ].filter(Boolean).join(' · ');
}

const csvCell = (v) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** One CSV row per trial, with its variant's model: the shape a spreadsheet or pandas wants. */
export function reportCsv(r) {
  const head = ['experiment', 'trial', 'round', 'variant', 'provider', 'model', 'answered_by', 'task_id', 'wall_ms', 'agent_exit',
    'timed_out', 'error', 'check_exit', 'check_passed', 'calls', 'input', 'output', 'reasoning', 'cache_read', 'tool_calls',
    'turns', 'latency_p50_ms', 'ttft_p50_ms', 'before_trial_exit', 'contaminated'];
  const byLabel = new Map(r.variants.map((v) => [v.label, v]));
  const rows = r.trials.map((t) => {
    const v = byLabel.get(t.variant) || {};
    return [r.id, t.n, t.round, t.variant, v.provider, v.model, t.models.join(' '), t.task_id, t.wall_ms, t.agent_exit,
      t.timed_out, t.error, t.check?.exit, t.check ? t.check.passed : '', t.calls, t.input, t.output, t.reasoning,
      t.cache_read, t.tool_calls, t.turns, t.latency_p50_ms, t.ttft_p50_ms, t.before_trial?.exit, t.contaminated];
  });
  return [head, ...rows].map((row) => row.map(csvCell).join(',')).join('\n');
}
