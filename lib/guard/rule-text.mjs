/**
 * What the guard's OWN rules require, in words — the approval page shows it
 * under "Rule it would break". Rules from the constraint monitor arrive with
 * their text (the hook sends `ruleText`); the svc and vcs rules the daemon
 * files itself had none, so the page said "the guard has no description of
 * this rule" for exactly the calls it gates hardest.
 */

const SVC = {
  up: 'Starting coding-services (docker compose up -d coding-services) creates or recreates the container from the current image and compose configuration. Every service in it restarts.',
  rebuild: 'Rebuilding coding-services builds its image from the current coding checkout (docker compose build) and recreates the container from it. Every service in it restarts, and the build takes several minutes.',
};

/** @returns {string|null} the description of a guard rule, or null for one it does not own */
export function guardRuleText(rule) {
  if (typeof rule !== 'string') return null;
  const svc = /^svc:(\w+)$/.exec(rule);
  if (svc) return SVC[svc[1]] ?? null;
  const remote = /^vcs:remote (.+)$/.exec(rule);
  if (remote) {
    return `git and gh in an agent box reach only the remotes pinned for its workspace. Approving pins ${remote[1]}: the box can then fetch from it and push to it.`;
  }
  if (/^gh:/.test(rule)) {
    return `gh in an agent box runs a fixed set of read-only commands on its own repository; anything else needs your approval. Approving lets the box run ${rule.slice(3)} (the command is shown below).`;
  }
  return null;
}
