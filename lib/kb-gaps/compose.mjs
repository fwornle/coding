/**
 * Findings → proposal text, via rapid-llm-proxy (`POST /api/complete`,
 * process `kb-gap-miner`). The model may decline (`{"skip": "<why>"}`) when the
 * evidence holds nothing durable — a one-off debugging session is not
 * knowledge, and saying so is cheaper than a rejected review.
 */

const PROXY = (env) => (env.RAPID_LLM_PROXY_URL || env.LLM_CLI_PROXY_URL || env.LLM_PROXY_URL || `http://localhost:${env.LLM_CLI_PROXY_PORT ?? '12435'}`).replace(/\/+$/, '').replace(/\/api\/complete$/, '');

const ADD_SYSTEM = `You maintain a software team's knowledge base. From the evidence of coding sessions, write ONE reusable knowledge item ("Insight") that would have answered the question directly next time.

Rules:
- Use only facts present in the evidence. No guesses, no advice the evidence does not support.
- Durable knowledge only: how something works, where it lives, why it is built that way, a pitfall and its fix. Not a narrative of the session.
- Name files, commands, routes and config keys exactly as they appear in the evidence.
- If the evidence holds nothing durable (a one-off, a chat, an unfinished investigation), decline.

Reply with JSON only, one of:
{"name": "<title, max 80 chars>", "description": "## Purpose\\n...\\n\\n## Details\\n...\\n\\n## Where\\n- <files/commands>"}
{"skip": "<one sentence why>"}
Keep the description under 250 words.`;

const UPDATE_SYSTEM = `You maintain a software team's knowledge base. An existing item has been reported as wrong, outdated, or pointing at things that no longer exist. Rewrite its description so it is correct according to the evidence.

Rules:
- Keep everything the evidence does not dispute. Change only what the evidence shows is wrong or gone.
- Where a file moved and the evidence names the new path, use it. Where something is gone with no replacement, remove the claim, or say it was removed.
- Do not invent facts. If the evidence is not enough to say what is right, decline.

Reply with JSON only, one of:
{"description": "<the full corrected description>", "change": "<one sentence: what changed and why>"}
{"skip": "<one sentence why>"}`;

/** First JSON object in a model reply. */
export function parseReply(text) {
  const s = String(text ?? '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('no JSON object in reply');
  return JSON.parse(s.slice(start, end + 1));
}

export function composeMessages(finding) {
  if (finding.kind === 'add') {
    return [
      { role: 'system', content: ADD_SYSTEM },
      { role: 'user', content: `Project: ${finding.project ?? 'unknown'}\nWhy this was flagged: ${finding.detector}\n\nEvidence:\n${JSON.stringify(finding.context, null, 1).slice(0, 14000)}` },
    ];
  }
  const t = finding.target;
  return [
    { role: 'system', content: UPDATE_SYSTEM },
    {
      role: 'user',
      content: `Item: ${t.name} (${t.entityType})\n\nCurrent description:\n${String(t.description ?? '').slice(0, 8000)}\n\nWhy it was flagged: ${finding.detector}\n\nEvidence:\n${JSON.stringify({ evidence: finding.evidence, ...finding.context }, null, 1).slice(0, 8000)}`,
    },
  ];
}

/**
 * @returns {Promise<{name?: string, description?: string, change?: string, skip?: string, model?: string}>}
 */
export async function composeProposal(finding, { env = process.env, fetchImpl = fetch, cfg = {} } = {}) {
  const body = { process: cfg.process ?? 'kb-gap-miner', complexity: cfg.complexity ?? 'medium', messages: composeMessages(finding) };
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchImpl(`${PROXY(env)}/api/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(cfg.timeoutMs ?? 90000),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(`proxy HTTP ${res.status}: ${j?.error ?? ''}`);
      const out = parseReply(j.content);
      if (!out.skip && !out.description) throw new Error('reply has neither description nor skip');
      return { ...out, model: j.model ?? 'unknown' };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}
