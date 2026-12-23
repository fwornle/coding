## Which calls move

A call is offloaded only when every one of these holds; the first that fails keeps it on
the agent's own provider, and the reason is recorded on the call's row:

| Gate | Why |
|---|---|
| Offload is on, for this agent | Off is the default; each agent is switched separately. |
| An endpoint is set and **reachable** | It is probed every 60 s while offload is on: it must list its models, and its `/health` (next to `/v1`) must not answer with an error — a gateway whose model server is down is not reachable. An unreachable endpoint costs no call a timeout. |
| It is a call chat/completions can express | A Responses API call (Copilot uses that API for some models) is translated both ways. One that uses a hosted tool such as `web_search`, a stored conversation or an input file stays on the provider (`wire_unsupported`). |
| The turn carries no tool results yet | A turn inside a tool loop can look trivial and is not. |
| Its **band** is ticked and has a model | small / medium / high, from the call's reasoning effort, else the model the agent picked: mini / nano / haiku / flash → small, opus / pro → high, anything else → medium. |
| Its images, if any, have a model | A text model answers a request carrying an image with an error. A turn whose current part carries images goes to the **Image model** — the endpoint's model that also reads images, as a rule the same weights with a vision encoder on a smaller context — and stays on the provider when none is set (`has_images`), when it carries more than **Max images** (`too_many_images`), or when the endpoint lists that model as not loaded (a fallback). Images from earlier turns are not a reason to stay: a text model gets each as a line of text, the image model gets them up to **Max images** and, past that, the earlier ones as text. |
| It is small enough | At most its band's **Max input tokens**, and for a turn with images also the image model's own **Max input tokens** (default 3,000 for every band): an agent's first turn with all its tools is 20–28k tokens, which a shared server takes long to start on. The answer must start within the band's **Answer within** (default 8 s), else the agent's provider answers. |
| The endpoint is not busy | At most **Calls at once per server** (default 1) in flight; another call goes to its provider instead of queueing. When the endpoint is a vLLM router (it lists its live servers at `/engines`), a model served by two of them takes twice as many, and a model none of them has stays on the provider. |

With **Ask the endpoint…** on, a first turn whose model suggests medium or high is shown to
the endpoint's small model with a three-line rubric; a "small" verdict lowers its band —
never raises it. Code, paths, long or multi-step requests are never asked about.

In practice this moves an agent's **side calls and short first turns**, not its tool loop.
It saves paid tokens, not time: a self-hosted model usually answers in seconds where the
paid provider takes one.

## Which agents

| Agent | How its calls reach glass | Offloaded |
|---|---|---|
| opencode | by its configuration (the relay) | yes |
| pi | intercepted (HTTPS_PROXY); plain-HTTP providers by the relay | yes — glass answers in place of the provider |
| Copilot CLI | intercepted (HTTPS_PROXY) | yes — glass answers in place of the provider |
| Claude Code | `ANTHROPIC_BASE_URL` | no — it speaks the Anthropic wire, which the endpoint does not |

For pi and Copilot CLI, offload means glass answers on a connection it intercepted. That is
why it is per agent and off until you tick it.

## When the endpoint fails

The endpoint has until **Answer within** (default 8 s) to send its first byte. Until that
byte reaches the agent, any failure — connection refused, an error status, the time limit —
sends the original request, unchanged, to the provider the agent addressed, with the
agent's own credentials. The row records the failed attempt (`attempt_trail`). After the
first byte the answer is the endpoint's: an error then reaches the agent like any provider
error.

## What the endpoint receives

The request body the agent sent, with the model replaced by the one you chose for its band
— the image model when the turn carries images — plus your endpoint key. If the band has a **thinking** setting, glass also sets
`chat_template_kwargs.enable_thinking` to that value. Any other `chat_template_kwargs` the
agent sent are kept; for `enable_thinking`, your setting wins. A band without a setting goes
out unchanged, so the model's default applies. None of the agent's headers are copied — no login, no organisation
or editor headers. The endpoint key goes to the endpoint only, never to a provider.

## Where it is kept

| File | Content |
|---|---|
| `~/.config/llm-offload/offload.json` | the settings (owner-only) — the file behind the **Offload easy calls** dialog, and behind coding's **Offload** tab: one file per machine, so glass and coding never disagree. A hand edit applies to the next call of both. An earlier `~/.glass/offload.json` is moved here once (when the shared file exists already, it wins) |
| `~/.config/llm-offload/.env` `OFFLOAD_KEY` | the endpoint key (the file is owner-only, shared with coding); no API returns it. A key still in `~/.glass/.env` is moved here the first time it is read. When the endpoint is a gateway of the [cluster](cluster.md) — a node's host on its `gatewayPort` — the key is `CLUSTER_OPS_KEY` instead: one secret, one name. An `OFFLOAD_KEY` left beside it is moved into `CLUSTER_OPS_KEY` when that is unset, removed when it holds the same key, and reported when it holds another |

An endpoint on a private address (loopback, `10.x`, `172.16–31.x`, `192.168.x`, a single
label or `.local` name) is reached directly; any other through your egress proxy, like the
model hosts.

### The settings file

```json title="~/.config/llm-offload/offload.json"
{
  "enabled": true,
  "agents": { "opencode": true, "pi": false, "copilot": true },
  "target": {
    "name": "gpu-box",
    "url": "http://gpu-box.example:8000/v1",
    "models": { "small": "qwen3.8-27b", "medium": "qwen3.8-27b", "high": "" },
    "thinking": { "small": false },
    "vision": { "model": "qwen3.8-27b-vl", "maxInputTokens": 48000, "maxImages": 8 }
  },
  "bands": ["small"],
  "classifier": false,
  "maxInputTokens": { "small": 30000, "medium": 30000, "high": 60000 },
  "maxInFlight": 1,
  "timeoutMs": { "small": 15000, "medium": 30000, "high": 60000 }
}
```

`maxInputTokens` and `timeoutMs` are per band — a high-band prompt is larger and its answer
longer than a title's. A single number (an older file) applies to every band; a `PATCH`
merges a map per band.

`target.vision` names the image model and its own limits: `maxInputTokens` (default
48,000 — its context less room for the answer; the band's limit applies as well) and
`maxImages` (default 8). An empty `model` means the endpoint takes text only. Before an
image turn goes out, the model list the endpoint's `/v1/models` gives is checked: a model
marked `"loaded": false` is not serving, and the call goes to the provider at once instead
of waiting out the band's time.

`target.thinking` is set per band. Only `true` or `false` counts; a band left out keeps the
model's default. A `PATCH /api/offload` merges `target.models` and `target.thinking` per band
and `target.vision` per key,
and `null` for a band's thinking clears it. Any other unknown key is dropped, and numbers are
kept within bounds.

**Choosing the limits.** Measured 2026-12-18 on one NVIDIA RTX PRO 4500 serving qwen3.8-27b (NVFP4) under vLLM,
thinking off). Cold prefill: 8.7k tokens in 1.8 s, 17k in 4.3 s, 26k in 7.1 s, 52k in 20.4 s.
A cached repeat takes 0.5–1.0 s, decode runs at ~95 tok/s, and four concurrent 8.7k cold calls
finish in 7 s wall. On that box, **Max input tokens** 30,000 with **Answer within** 30 s fits
an agent's first turn with its tools (20–28k) in a cold prefill of under 10 s, with room for
the answer. The built-in defaults (3,000 / 8 s) suit a slower, shared or unknown server. With
thinking on, the reasoning comes before the first byte and counts against **Answer within**.

**A prompt that cannot prefill in time stays on the provider.** Before a turn's first call
goes to the endpoint, glass predicts its prefill from the curve above (t ≈ 0.17·k +
0.0043·k² seconds for k thousand tokens) times a speed it learns from the endpoint. When
the prediction is over four fifths of the band's **Answer within**, the call is kept with
the reason `too_slow` (routing telemetry) and goes to the provider at once, rather than
waiting the whole budget for a timeout and going there anyway. With Max input tokens
100,000 and Answer within 20 s, a cold prompt above about 45,000 tokens is kept this way.

**A prompt the endpoint already holds prefills only its new part.** vLLM keeps the prompts
it served in its prefix cache. When the endpoint served the same session within the last
15 minutes, and the new prompt extends that one in the same conversation, glass counts
that part as cached. It predicts the prefill as cold(total) − cold(cached): the new tokens
still attend to the whole context. The `too_slow` reason then names the cached part
(`~70000 input tokens (~65000 cached on local) need …`). A compaction starts a new
conversation, so its first prompt is judged cold. A call judged warm that times out means
the cache was evicted: glass forgets the session's cached prompt and does not count the
timeout against the endpoint's speed.

The learned speed: a first streamed byte moves it towards what the endpoint showed, and a
timeout on a prompt big enough for prefill to matter proves the endpoint at least that
slow and raises it at once. A timeout on a small prompt (a busy or unreachable endpoint)
teaches nothing. Calls inside an offloaded turn's tool loop are not gated: they reuse the
turn's cache. The speed lives in the daemon and starts again from the curve when it
restarts.

## In the UI and the rows

Rows the endpoint answered carry its name as the account, `offloaded_from` = the provider
the agent addressed, and the band. Models → Flow draws them in green to the endpoint's
node; the node is dashed while offload is off or has no calls in the window, and a click
on it opens its card with the switch. With no endpoint set up, a dashed **Your endpoint —
not set up** node stands in its place; a click on it opens the settings.

## Routing telemetry

Every routed call is one row with four facts — the calls glass's offload router looked at
(an agent with offload on) and, where coding's figures are included, the calls coding's
proxy routed through its fallback chain. They are read from `GET /api/routing` (call by
call) and `GET /api/routing/stats` (totals), and shown as totals above the **Routing** list.

| Field | Where it comes from | Values |
|---|---|---|
| `sessionId` | the row's `task_id` — the glass session | the session id; empty for a call not bound to one |
| `target` | who served the call: `attempt_trail.target` | `local` (a self-hosted endpoint: your offload endpoint, or a cluster model of coding's chain), `cloud` (a hosted provider), `none` (nothing answered) |
| `fallbackReason` | why the provider meant to serve the call did not: `attempt_trail.fallbackReason` | a failure class (below); empty when it answered |
| `cachedTokens` | `cache_read_tokens`, when the row's `cache_reported` column is 1 | a number, or **null** when the response carried no cached count |

### One vocabulary for failures

A failure is named with the same **failure classes** wherever it happens — the offload
router trying your endpoint, or coding's chain trying a provider. They are the classes
`retry_on` in `llm-fallback.yaml` is written in, defined once in
`proxy-bridge/routing-trail.mjs` (`classifyFailure()`):

| Class | Means |
|---|---|
| `network_error` | the connection failed: refused, reset, not resolved; or the health probe found the endpoint down |
| `timeout` | the provider was reached and did not answer in time (**Answer within** for the endpoint) |
| `gateway_5xx` | 500, 502, 503 or 504 — a gateway whose backend is down, or a server error |
| `overloaded` | the provider said *busy*, not *down*: a 429 from a self-hosted endpoint, a 503 with a `Retry-After` header or overload wording, or the endpoint at its in-flight limit |
| `quota_exhausted` | a hosted provider refused on quota or rate grounds |
| `provider_unavailable` | not configured or not signed in (401, 403) |
| `content_filtered` | the provider's content filter refused the prompt |
| `error` | anything else — a genuine client or model error |

`overloaded` needs the HTTP answer itself, so only a caller holding it produces it (the
offload router does). The 503 split is a heuristic: only the wording tells *busy* from
*down*. A row stores the class, never the provider's message — a message can echo request
content.

### How the target and the fallback are decided

The offload router decides per call with `decide()` in `proxy/proxy-bridge/offload.mjs`,
before anything is sent, walking the gates of [Which calls move](#which-calls-move); the
first gate that fails keeps the call on `cloud`.

- A gate that is policy (offload off, a band not ticked, a call too large, …) keeps the call
  with a **skip code** (`skipCode`) and is not a fallback.
- Two gates are fallbacks, because local was meant to serve the call: the endpoint is down
  (the class of the health probe's own failure, usually `network_error`) and the endpoint is
  at its in-flight limit (`overloaded`).
- If every gate passes, `serve()` tries the endpoint. If it answers, the target is `local`;
  if it fails before its first byte, the original request goes to the agent's provider, the
  target is `cloud` and the fallback reason is the failure's class.
- Inside a tool loop, a call follows its turn's first call and repeats its reason, so a turn
  whose first call fell back counts as fallback on every call.

While the endpoint is down, the band, model and size gates still run first: a `high` band or
an oversized call keeps its skip code and is not a fallback. The classifier cannot run then,
so a call it might have lowered into a ticked band counts as kept by policy.

| Skip code | Means |
|---|---|
| `offload_off`, `agent_off`, `agent_not_offloadable`, `no_endpoint`, `wire_unsupported`, `request_unreadable` | offload does not apply to this call |
| `band_not_offloaded`, `no_model`, `too_large` | the call is not one to offload |
| `has_images`, `too_many_images` | the turn carries images, and no image model is set or it carries more than **Max images** |
| `session_promoted`, `turn_unknown`, `turn_kept` | an earlier decision of the session or turn stands |

Coding's chain records the same: a call a self-hosted model served has `target` `local`; a
call whose route's first provider failed has the class of that failure. An ordinary call a
hosted provider answered at the first try keeps an empty trail, and counts as `cloud`.

**A call nothing answered.** When every candidate failed, the call is still written: zero
tokens, `target` `none` and `attempt_trail.finalStatus` — `cloud_unreachable` or
`cloud_http_<status>` for the offload router, `chain_exhausted` for coding's chain. The row
has `unserved: true`; it adds nothing to a token sum, and views that count calls count it.

**Cached tokens.** The `cache_reported` column says whether the response carried a cached
count at all (`prompt_tokens_details.cached_tokens`, `input_tokens_details` on the Responses
wire, `cache_read_input_tokens` on Anthropic's). A backend that sends none gives
`cachedTokens: null` while `cache_read_tokens` still reads 0; the totals count such calls
apart and leave them out of the cache ratio. Rows written before the column read *unknown*.

**Older rows.** Rows written before these fields carry the same facts derived from what they
did record: an offloaded call was served `local`, anything else `cloud`; the fallback reason
is the first failed attempt's class (older free-text errors are classified the same way), or
the router's kept reason when it was the endpoint being down or busy. They are marked
`derived: true`. Rows reconstructed afterwards by coding's backfill were never observed and
are left out of the totals.

**Statistics** (`/api/routing/stats?hours=24`):

- `requests` — calls per target.
- `fallback` — `events`, `candidates` (the calls local served plus the events),
  `pctOfCandidates` and `pctOfRequests`.
- `reasons` — events per failure class; they add up to `fallback.events`.
- `cache.local` / `cache.cloud` — `calls`, `reportedCalls`, `notReportedCalls`,
  `unknownCalls`, `cachedTokens`, `freshInputTokens` and `hitRatio` = cached / (cached + fresh
  input), over reporting calls only.
- `recorded`, `derived`, `backfilled` — how many rows the totals rest on and how.

The same from SQL (`~/.glass/data/llm-proxy/token-usage.db`):

```sql
SELECT json_extract(attempt_trail,'$.fallbackReason') AS reason, COUNT(*) AS n
FROM token_usage
WHERE json_valid(attempt_trail) AND json_extract(attempt_trail,'$.fallbackReason') IS NOT NULL
GROUP BY reason;

SELECT cache_reported, COUNT(*) FROM token_usage GROUP BY cache_reported;
```

**A consistent row** (`telemetryProblems()` in `lib/glass/routing.mjs`): `target` is one of
the three; `fallbackReason`, when set, is a failure class; local never serves a recorded
fallback; `finalStatus` is set exactly when `target` is `none`; an unserved call has no
tokens; `cachedTokens` is set only when the response reported a cached count.

## API

The UI's calls, on `http://127.0.0.1:12445`:

| Call | Does |
|---|---|
| `GET /api/offload` | settings (without the key), whether a key is set, reachability, counts |
| `PATCH /api/offload` | change settings (only the fields sent; `target.models` / `target.thinking` per band) |
| `PUT /api/offload/key` | set (`{"key": "…"}`) or clear (`{"key": ""}`) the key — `CLUSTER_OPS_KEY` for a cluster gateway, which the Cluster page reads too, else `OFFLOAD_KEY` |
| `POST /api/offload/test` | probe the endpoint now |
| `GET /api/routing?hours=N&limit=M` | the router's decisions call by call (the newest M), with the telemetry fields above, and per-outcome counts over the whole window |
| `GET /api/routing/stats?hours=N` | per-target counts (`local`, `cloud`, `none`), fallback share and reasons, cache figures — over the same window |

Writes need the header `x-glass-ui: 1` and a JSON body, and are refused from any other web
origin — a page in your browser cannot change them.
