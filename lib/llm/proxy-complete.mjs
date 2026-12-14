/**
 * One model call through rapid-llm-proxy (POST /api/complete).
 *
 * Shared by the callers that only need "messages in, text out" — the job-class
 * teacher and source alignment — so they do not each carry a copy, and so a
 * standalone extraction (lib/align) does not pull in a caller's own closure.
 * No dependencies beyond Node's fetch.
 *
 * URL precedence (CLAUDE.md): RAPID_LLM_PROXY_URL → LLM_CLI_PROXY_URL →
 * LLM_PROXY_URL → http://localhost:${LLM_CLI_PROXY_PORT ?? 12435}. Cost is set
 * by `complexity` (the band of the `bg-<process>` route); `taskType` does
 * nothing, so it is not sent.
 */

export function proxyBaseUrl(env = process.env) {
  return (env.RAPID_LLM_PROXY_URL || env.LLM_CLI_PROXY_URL || env.LLM_PROXY_URL
    || `http://localhost:${env.LLM_CLI_PROXY_PORT ?? '12435'}`).replace(/\/$/, '');
}

/**
 * A `complete(messages) → text` function. Retries `attempts` times with a
 * growing pause; the last error is thrown.
 */
export function proxyComplete({
  process: proc,
  complexity = 'high',
  timeoutMs = 120_000,
  attempts = 3,
  base = proxyBaseUrl(),
  fetchImpl = fetch,
} = {}) {
  if (!proc) throw new Error('proxyComplete needs a process name (it picks the route)');
  return async (messages) => {
    let last;
    for (let i = 0; i < attempts; i++) {
      try {
        const r = await fetchImpl(`${base}/api/complete`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ process: proc, messages, complexity }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 160)}`);
        return (await r.json()).content;
      } catch (err) {
        last = err;
        if (i < attempts - 1) await new Promise((res) => setTimeout(res, 2000 * (i + 1)));
      }
    }
    throw last;
  };
}
