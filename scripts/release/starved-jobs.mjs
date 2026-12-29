#!/usr/bin/env node
/**
 * Do the cross-platform jobs of a release run allow publishing?
 *
 * GitHub cancels a hosted-runner job that no runner picks up within 15 minutes.
 * That limit is GitHub's, not a `timeout-minutes` (raising one does nothing), and
 * since 2026-11 it hits macOS jobs whenever the hosted macOS pool is short. Such a
 * job ends `cancelled` with no runner and no steps: it tested nothing, so it says
 * nothing about the release. The `gates` job of release.yml asks this script.
 *
 *   ok               every job passed
 *   ok-without-macos the only jobs that did not pass are macOS jobs that never started
 *   failed           anything else, including no jobs at all or one still running
 *
 * CLI: reads the GitHub jobs API JSON ({ jobs: [...] }) on stdin, looks at the
 * `lite / ` jobs, prints the verdict and the jobs behind it, exits 1 on `failed`.
 */
import { isMainModule } from '../../lib/utils/esm-cli.js';

/** GitHub's queue limit is 15 min; a job cancelled sooner was cancelled by someone. */
const QUEUE_LIMIT_MS = 14 * 60 * 1000;

/** Cancelled by the queue limit: no runner name, no step ever ran. */
export function isStarved(job) {
  return job.conclusion === 'cancelled' && !job.runner_name && !(job.steps ?? []).length
    && Date.parse(job.completed_at) - Date.parse(job.created_at) >= QUEUE_LIMIT_MS;
}

export function classify(jobs) {
  const starved = [];
  const failed = [];
  for (const job of jobs) {
    if (job.conclusion === 'success') continue;
    (isStarved(job) && job.name.includes('macos') ? starved : failed).push(job.name);
  }
  // An empty list is no evidence: a run cancelled in the queue has no jobs, and
  // reading that as a pass reported 8.10.0 as released when it was not.
  if (failed.length || !jobs.length) return { verdict: 'failed', starved, failed };
  return { verdict: starved.length ? 'ok-without-macos' : 'ok', starved, failed };
}

if (isMainModule(import.meta.url)) {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  const lite = (JSON.parse(input).jobs ?? []).filter((j) => j.name.startsWith('lite / '));
  const { verdict, starved, failed } = classify(lite);
  process.stdout.write([
    `Cross-platform gate: ${verdict} (${lite.length} jobs)`,
    ...starved.map((n) => `- NOT CHECKED, GitHub had no runner: ${n}`),
    ...failed.map((n) => `- failed: ${n}`),
  ].join('\n') + '\n');
  if (verdict === 'failed') process.exitCode = 1;
}
