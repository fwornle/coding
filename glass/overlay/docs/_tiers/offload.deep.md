## Which calls move

A call is offloaded only when every one of these holds; the first that fails keeps it on
the agent's own provider, and the reason is recorded on the call's row:

| Gate | Why |
|---|---|
| Offload is on, for this agent | Off is the default; each agent is switched separately. |
| An endpoint is set and **reachable** | It is probed every 60 s while offload is on: it must list its models, and its `/health` (next to `/v1`) must not answer with an error — a gateway whose model server is down is not reachable. An unreachable endpoint costs no call a timeout. |
| It is a chat call (`/chat/completions`) | The Responses API is not translated. |
| The turn carries no tool results yet | A turn inside a tool loop can look trivial and is not. |
| Its **band** is ticked and has a model | small / medium / high, from the call's reasoning effort, else the model the agent picked: mini / nano / haiku / flash → small, opus / pro → high, anything else → medium. |
| It is small enough | At most **Largest call** input tokens (default 3,000): an agent's first turn with all its tools is 20–28k tokens, which a shared server takes long to start on. |
| The endpoint is not busy | At most **Calls at once** (default 1) in flight; another call goes to its provider instead of queueing. |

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

The request body the agent sent, with the model replaced by the one you chose for its band,
plus your endpoint key. None of the agent's headers are copied — no login, no organisation
or editor headers. The endpoint key goes to the endpoint only, never to a provider.

## Where it is kept

| File | Content |
|---|---|
| `~/.glass/offload.json` | the settings (owner-only) |
| `~/.glass/.env` `OFFLOAD_KEY` | the endpoint key (the file is owner-only); no API returns it. When the endpoint is a gateway of the [cluster](cluster.md) — a node's host on its `gatewayPort` — the key is `CLUSTER_OPS_KEY` instead: one secret, one name. An `OFFLOAD_KEY` left beside it is moved into `CLUSTER_OPS_KEY` when that is unset, removed when it holds the same key, and reported when it holds another |

An endpoint on a private address (loopback, `10.x`, `172.16–31.x`, `192.168.x`, a single
label or `.local` name) is reached directly; any other through your egress proxy, like the
model hosts.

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
| `PATCH /api/offload` | change settings (only the fields sent) |
| `PUT /api/offload/key` | set (`{"key": "…"}`) or clear (`{"key": ""}`) the key — `CLUSTER_OPS_KEY` for a cluster gateway, which the Cluster page reads too, else `OFFLOAD_KEY` |
| `POST /api/offload/test` | probe the endpoint now |
| `GET /api/routing?hours=N&limit=M` | the router's decisions call by call (the newest M), with the telemetry fields above, and per-outcome counts over the whole window |
| `GET /api/routing/stats?hours=N` | per-target counts (`local`, `cloud`, `none`), fallback share and reasons, cache figures — over the same window |

Writes need the header `x-glass-ui: 1` and a JSON body, and are refused from any other web
origin — a page in your browser cannot change them.
