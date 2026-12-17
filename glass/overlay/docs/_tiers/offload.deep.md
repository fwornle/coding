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

Every call the router looked at (an agent with offload on) is one row with four facts.
They are read from `GET /api/routing` (call by call) and `GET /api/routing/stats` (totals).

| Field | Where it comes from | Values |
|---|---|---|
| `sessionId` | the row's `task_id` — the glass session | the session id; empty for a call not bound to one |
| `target` | who served the call: `attempt_trail.target` | `local` (the endpoint), `cloud` (the agent's own provider), `none` (nothing answered) |
| `fallbackReason` | `attempt_trail.fallbackReason`, set when local was a candidate and did not serve the call | `local_unreachable`, `local_busy`, `local_timeout`, `local_error`; empty otherwise |
| `cachedTokens` | `cache_read_tokens`, when `attempt_trail.cacheReported` is true | a number, or **null** when the backend sent no `cached_tokens` |

### How the routing target is defined

There are two targets, and only one of them is configured:

| Target | Defined by | Recorded as |
|---|---|---|
| `local` | `target` in `~/.glass/offload.json` (the **Offload** dialog): `name`, `url` and `models` (one model id per band) | `provider` = the name in lower case, limited to `a-z 0-9 . _ -`, 40 characters (`local` when empty); `upstream` = the endpoint; `offloaded_from` = the provider the agent addressed |
| `cloud` | nothing: it is the provider the agent addressed, with the agent's own login | the row's own `provider` and `upstream` |

The choice is made per call by `decide()` in `proxy/proxy-bridge/offload.mjs`, before anything
is sent:

1. It walks the gates of [Which calls move](#which-calls-move) in a fixed order. The first
   gate that fails keeps the call on `cloud`.
2. The band comes from the call (`callerBand()`), optionally lowered by the classifier. The
   settings `bands` (default `small`) and `agents` say which bands and agents may go local.
3. If every gate passes, `decide()` returns `offload: true` and the model
   `target.models[band]`. The request body is sent to `<url>/chat/completions` with that model.
4. `serve()` then tries the endpoint. If it answers, the target is `local`. If it fails
   before the first byte, `openai-passthrough.mjs` forwards the held original request to the
   agent's provider, and the target is `cloud`.

`attempt_trail.target` is who **served** the call, not who was asked first: `local`, `cloud`,
or `none` when neither answered. A call the router never looked at (offload off for the
agent, Claude Code) has no `target`.

### How the fallback reason is determined

A fallback is a call that `local` was meant to serve and did not. Its reason is one code,
`fallbackReason`, set by one of three mechanisms; the endpoint's own words are kept beside it
(`attempts[].error`, `offloadSkipped`).

**1. A gate in `decide()`** (the call never reaches the endpoint). Two gates are fallbacks:

| Gate | Code |
|---|---|
| The last health probe failed (or has not run for this URL), and the call passed the band, model and size gates | `local_unreachable` |
| `maxInFlight` calls are already running | `local_busy` |

Every other gate has a code that is *not* a fallback (the table below).

**2. A failure in `serve()`** (the endpoint was tried, before its first byte):

| What happened | Code |
|---|---|
| The time limit **Answer within** ran out | `local_timeout` |
| HTTP 429 | `local_busy` |
| HTTP 503 with a `Retry-After` header, or a body that says overload, busy, capacity, queue, too many or rate limit | `local_busy` |
| Any other 503, HTTP 502 or 504 (a gateway whose backend is down) | `local_unreachable` |
| Connection refused, reset or not resolved (no HTTP status) | `local_unreachable` |
| Any other HTTP error status (400, 401, 404, 500, …) | `local_error` |

The status rules are `classifyLocalFailure()`. The 503 split is a heuristic: only the wording
of the answer tells *busy* from *down*. After the first byte an error is the agent's to see
and is not a fallback.

**3. The turn's memory** (a call inside a tool loop). The first call of a turn stores its
outcome and `fallbackReason`. A later call of the same turn stays on `cloud` with the skip
code `turn_kept` and repeats that reason, so a turn whose first call fell back counts as
fallback on every call.

The reason is written into the row by `offloadRowFields()` and `stampTrail()`
(`proxy-bridge/routing-trail.mjs`); a code outside the lists is dropped rather than stored.

| Code | Kind |
|---|---|
| `local_unreachable`, `local_busy`, `local_timeout`, `local_error` | fallback reasons |
| `offload_off`, `agent_off`, `agent_not_offloadable`, `no_endpoint`, `wire_unsupported`, `request_unreadable` | skip: offload does not apply to this call |
| `band_not_offloaded`, `no_model`, `too_large` | skip: the call is not one to offload |
| `session_promoted`, `turn_unknown`, `turn_kept` | skip: an earlier decision of the session or turn stands |

A skip code is stored as `skipCode` and is not a fallback.

**Local down.** While the endpoint is unreachable every call stays on `cloud`, but only a call
that would otherwise have gone local counts as a fallback. `decide()` still applies the band,
model and size gates first: a `high` band or an oversized call keeps its own skip code
(`band_not_offloaded`, `too_large`) and is not a fallback; a call that passes them is
`local_unreachable`. The classifier cannot run while the endpoint is down, so a call it
might have lowered into a ticked band is counted as kept by policy. The session's record is
not updated by decisions taken while the endpoint is down.

**A call nothing answered.** When the provider is unreachable too, or answers an error
status, the agent still gets that error, and the call is written with `target` `none`, zero
tokens and `attempt_trail.finalStatus` (`cloud_unreachable`, `cloud_http_<status>`). The row
has `unserved: true`; its `outcome` stays what the route made it (`failed` or `kept`). It
is a row with no tokens, so it adds none to any token sum; views that count calls count it.

**Cached tokens.** `cacheReported` is true only when the response carried
`prompt_tokens_details.cached_tokens` (`input_tokens_details` on the Responses wire). A
backend that does not send it gives `cachedTokens: null`,
while `cache_read_tokens` still reads 0 as it always has. The statistics count such calls
in `notReportedCalls` and leave them out of the cache ratio.

**Statistics** (`/api/routing/stats?hours=24`):

- `requests` — calls per target.
- `fallback` — `events`, `candidates` (the calls local served plus the events),
  `pctOfCandidates` and `pctOfRequests`.
- `reasons` — events per reason code; they add up to `fallback.events`.
- `cache.local` / `cache.cloud` — `calls`, `reportedCalls`, `notReportedCalls`,
  `cachedTokens`, `freshInputTokens` and `hitRatio` = cached / (cached + fresh input).
- Rows written before these fields existed are counted as `legacy` and left out.

The same from SQL (`~/.glass/data/llm-proxy/token-usage.db`):

```sql
SELECT json_extract(attempt_trail,'$.target') AS target, COUNT(*) AS calls
FROM token_usage
WHERE json_valid(attempt_trail) AND json_extract(attempt_trail,'$.target') IS NOT NULL
GROUP BY target;

SELECT json_extract(attempt_trail,'$.fallbackReason') AS reason, COUNT(*) AS n
FROM token_usage
WHERE json_valid(attempt_trail) AND json_extract(attempt_trail,'$.fallbackReason') IS NOT NULL
GROUP BY reason;
```

**A consistent row** (`telemetryProblems()` in `lib/glass/routing.mjs`): `target` is one of
the three; `fallbackReason` is set exactly when the call is a fallback; local never serves a
fallback; `finalStatus` is set exactly when `target` is `none`; an unserved call has no
tokens; `cachedTokens` is set exactly when `cacheReported` is true.

**Tested against mock backends** (`tests/routing-telemetry.test.mjs`, 24 tests): the real
passthrough, offloader and token DB, with a mock Local and a mock Cloud on loopback. They
cover local success (non-streamed, streamed), cache reported, absent and 0, local down
(health probe, connection refused), local busy (503 + `Retry-After`, 429, in-flight limit),
a gateway answering 503 for a dead backend, a 500, a timeout, fallback to the cloud,
cloud answering an error status, both unavailable, a call kept by policy, and the totals
over all of them.

## API

The UI's calls, on `http://127.0.0.1:12445`:

| Call | Does |
|---|---|
| `GET /api/offload` | settings (without the key), whether a key is set, reachability, counts |
| `PATCH /api/offload` | change settings (only the fields sent) |
| `PUT /api/offload/key` | set (`{"key": "…"}`) or clear (`{"key": ""}`) the key — `CLUSTER_OPS_KEY` for a cluster gateway, which the Cluster page reads too, else `OFFLOAD_KEY` |
| `POST /api/offload/test` | probe the endpoint now |
| `GET /api/routing?hours=N&limit=M` | the router's decisions call by call, with the telemetry fields above |
| `GET /api/routing/stats?hours=N` | per-target counts, fallback share and reasons, cache figures |

Writes need the header `x-glass-ui: 1` and a JSON body, and are refused from any other web
origin — a page in your browser cannot change them.
