#!/usr/bin/env node
/**
 * Was a failed release run failed by GitHub, or by us?
 *
 * GitHub cancels a hosted-runner job that no runner picks up within 15 minutes.
 * That limit is GitHub's, not a `timeout-minutes` (raising one does nothing), and
 * since 2026-11 it hits macOS jobs whenever the hosted macOS pool is short. Such a
 * job ends `cancelled` with no runner and no steps, the release run ends `failure`,
 * and `publish` is skipped although no test failed. Re-running the failed jobs is
 * the fix (.github/workflows/release-retry.yml does it).
 *
 * This decides from the jobs of a run's latest attempt:
 *   rerun   every job that did not pass was starved (and at least one was)
 *   failed  some job really failed: never retried, a red test stays red
 *   ok      nothing failed
 *
 * CLI: reads the GitHub jobs API JSON ({ jobs: [...] }) on stdin, prints the
 * verdict on the first line and the starved job names after it.
 */
import { pathToFileURL } from 'node:url';

/** Cancelled before any runner took it: no runner name, no step ever ran. */
export function isStarved(job) {
  return job.conclusion === 'cancelled' && !job.runner_name && !(job.steps ?? []).length;
}

export function classify(jobs) {
  const starved = [];
  const failed = [];
  for (const job of jobs) {
    if (job.conclusion === 'success' || job.conclusion === 'skipped' || job.conclusion === 'neutral') continue;
    (isStarved(job) ? starved : failed).push(job.name);
  }
  if (failed.length) return { verdict: 'failed', starved, failed };
  return { verdict: starved.length ? 'rerun' : 'ok', starved, failed };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  const { verdict, starved, failed } = classify(JSON.parse(input).jobs ?? []);
  process.stdout.write([verdict, ...starved, ...failed.map((n) => `failed: ${n}`)].join('\n') + '\n');
}
