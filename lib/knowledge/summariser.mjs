/**
 * Which projects this machine summarises.
 *
 * Machines that share a project's knowledge all receive its raw observations.
 * If each one digests them, every digest exists once per machine and is paid
 * for once per machine. So a repo's entry in ~/.coding/repos.yaml may say
 * `summarise: elsewhere`: this machine still records and shares observations
 * there, another one turns them into digests and insights. No entry = here.
 */
import { createRequire } from 'node:module';
import { readRegistry } from '../history/repo-link.mjs';

const teamsConfig = createRequire(import.meta.url)('../teams/config.cjs');

/**
 * Project ids another machine summarises. Throws on an unreadable registry:
 * the caller is about to spend LLM calls, and must not guess.
 */
export function projectsSummarisedElsewhere(opts = {}) {
  const out = new Set();
  for (const [repo, entry] of Object.entries(readRegistry(opts).repos)) {
    if (entry?.summarise === 'elsewhere') out.add(teamsConfig.projectIdFor(repo, opts));
  }
  return out;
}

/** Predicate over an entity's metadata; reads the registry once. */
export function summarisedHere(opts = {}) {
  const elsewhere = projectsSummarisedElsewhere(opts);
  return (metadata) => !elsewhere.has(metadata?.project || metadata?.team);
}
