Every LLM call made anywhere in coding — your conversation with a coding agent, and every
background cognitive service in the container — goes through the llm-proxy on `:12435`, and
the proxy decides where it goes from **two YAML files**. Nothing else routes. There are no
hardcoded provider chains, no policy hidden in startup scripts, and no heuristics that
quietly reorder things.

![LLM routing architecture](../images/llm-routing-architecture.png)

| File | Answers |
|------|---------|
| `config/llm-routing.yaml` | Which **provider** and **model** serves a given piece of work |
| `config/llm-fallback.yaml` | What happens when that provider **can't** |

Both live in the `rapid-llm-proxy` repo, next to the code that obeys them.

---

## Naming: providers are accounts, not companies

A provider id names the **account that gets billed**, not the company that owns the model.
`claude-code-max` (personal Max subscription) and `anthropic-api` (metered API key) both
serve Claude models and are emphatically not the same thing — one is flat-rate, the other
is per-token.

This matters because it used to be collapsed. The dashboard normalized `claude-code` →
`anthropic`, which merged subscription traffic with API-key traffic under one label, so the
By Provider pie could read *"anthropic 100%"* and tell you nothing about where the money
went. Model names alone have the same problem: `claude-sonnet-5` on the corporate Copilot
contract and `claude-sonnet-5` on a metered key are different money.

So a model is **always** written `<provider>/<model>`:

```
claude-code-max/claude-opus-5     personal Max subscription
gh-copilot/claude-sonnet-5        corporate Copilot contract
groq/openai/gpt-oss-120b          Groq API key
```

That form is used identically in the proxy logs, in `token_usage.provider`, on the
dashboard, and here.

### The catalogue

| Provider id | Account | Tools? | Notes |
|---|---|---|---|
| `claude-code-max` | `anthropic-subscription` | no | The only provider that can serve **foreground Claude Code** |
| `gh-copilot` | `copilot-subscription` | yes | Corporate contract, enterprise endpoint |
| `groq` | `groq-api` | no | Fast and cheap; no Claude models |
| `openai` | `openai-api` | yes | |
| `anthropic-api` | `anthropic-api` | yes | Metered — distinct from `claude-code-max` |
| `gaia` | `corporate-api` | — | Declared for completeness; **disabled**, no implementation yet |

### `available_models` — the catalogue, separate from the choice

Each provider declares two different things, and the distinction matters:

```yaml
gh-copilot:
  available_models:            # everything this ACCOUNT can serve
    - claude-haiku-4.5
    - claude-sonnet-4.6
    - claude-sonnet-5
    - gpt-4o
    - gpt-4o-mini
  models:                      # which of them each BAND currently picks
    small:  claude-haiku-4.5
    medium: claude-sonnet-4.6
    high:   claude-sonnet-5
```

`models` is a **choice out of** `available_models`. A band naming a model outside the
catalogue **fails validation at boot**, with a message naming the key — so a stale id is
caught the moment a vendor retires it, rather than as a `400` on the next call. It is also
what lets the dashboard offer *alternatives* for a band: without a catalogue there is
nothing to choose from.

These lists are what each account **verifiably serves**, taken from 30 days of `token_usage`
plus a catalogue probe — not from a vendor page. Notably the Copilot leg rejects every
`opus` id with `400 The requested model is not supported`, so none is listed under
`gh-copilot`. The Copilot CLI's *own* BYOK path does serve opus, but that is a different
catalogue reached by a different route — **do not copy ids between the two**.

The field is optional, and an **empty list constrains nothing**, so a provider can be
declared before anyone has probed it. `gaia` is exactly that case. Without that escape
hatch, adding the field to one provider would break every other.

---

## How a route is chosen

Lookup is **three steps, in order**. No wildcards, no scoring, no tie-breaks:

1. `routes["<job>/<agent>"]` — foreground, where the agent matters
2. `routes["<job>"]` — background, where it doesn't
3. `defaults[<class>]` — class is `fg-chat` for `fg-*` jobs, `background` otherwise

`job` is `fg-chat` for a coding-agent conversation, or `bg-<service>` for a background
service (the `process` field the caller sends to `/api/complete`).

The route picks a **provider**. The **complexity band** then picks the model from *that
provider's own table*:

```yaml
routes:
  fg-chat/claude:        { provider: claude-code-max, complexity: high }
  bg-observation-writer: { provider: gh-copilot,      complexity: small }

providers:
  gh-copilot:
    models: { small: claude-haiku-4.5, medium: claude-sonnet-4.6, high: claude-sonnet-5 }
  claude-code-max:
    models: { small: claude-haiku-4.5, medium: claude-sonnet-5,   high: claude-opus-5 }
```

Deriving the model this way — rather than pinning `provider` *and* `model` per row — is what
makes fallback safe. When `bg-observation-writer` falls from `gh-copilot` to
`claude-code-max`, it lands on *that* provider's `small` model. The old scheme carried the
pinned model across "similar" providers and could hand Groq a Claude model id.

### `complexity: from-caller`

Three routes use it: `fg-chat/opencode`, `fg-chat/pi` and `fg-chat/copilot`. OpenCode and pi
pick their own model per call — a strong one for the agentic loop, a cheap one for titles —
and flattening that to a single band would make every cheap call expensive. The caller
supplies the band; if it sends none, the class default applies. **The provider is still ours
to decide.**

`fg-chat/copilot` is `from-caller` so that the three agents you reach for on corporate do not
differ in *policy* by which one you launched. In practice it still resolves to
`defaults.fg-chat` (**high**): the Copilot CLI cannot set request headers and does not send
`reasoning_effort`, so it has no per-turn seam to declare a band through. The day it sends
one, it participates with no config change.

This is the *only* caller input to routing. `body.provider` and `body.subscription` are
deliberately ignored: a caller that can re-route itself is a caller that can quietly move
spend onto a different account.

#### How a caller spells the band

`proxy-bridge/caller-complexity.mjs` accepts three spellings, strongest first:

| Signal | Who sends it |
|---|---|
| `complexity` on the body | every background service, and the internal `/api/complete` callers |
| `x-complexity` request header | a client that can set headers but not body fields |
| `reasoning_effort` on the body | any OpenAI-shaped client — this is how **pi** does it |

The third is the one that made `fg-chat/pi` work. pi has no `complexity` field and no way to
add one per turn, so it sent nothing, every turn fell to `defaults.fg-chat` (**high**), and
nothing pi did was ever eligible for the semantic offload — "how many r's in strawberry" was
answered by `gh-copilot/claude-sonnet-5` while the local Qwen sat idle (2026-08-28).

pi *does* put its per-turn thinking level on the wire as OpenAI's `reasoning_effort`.
`config/agents/pi.sh` gives its model a `thinkingLevelMap` that maps pi's level names onto
band names, so the value that arrives **is** the band and neither side keeps a private table
that can drift:

| pi thinking level | band | effect |
|---|---|---|
| `off` / `minimal` / `low` | `small` | eligible for the offload → free local model |
| `medium` | `medium` | stays on the route's provider |
| `high` | `high` | stays on the route's provider |
| `xhigh` / `max` | *(hidden)* | no band above `high` exists to map them to |

So **lowering pi's thinking level is what routes a cheap turn to the local model.** The raw
OpenAI words (`low`, `minimal`, `xhigh`, …) are accepted too, for a client with no such map.

Everything above is a field the caller set **on purpose** — no prompt content is involved, and
`GET /api/llm/routing/resolve?…&complexity=<band>` reproduces the decision exactly.

### OpenCode declares with `--variant`

opencode has the same seam under a different name. `models.<id>.variants` entries are read off
the **user message each turn**, and `reasoningEffort` reaches the wire as `reasoning_effort`:

| opencode variant | wire | band |
|---|---|---|
| `--variant cheap` | `reasoning_effort: low` | `small` → offload-eligible |
| `--variant standard` | `reasoning_effort: medium` | `medium` |
| `--variant deep` | `reasoning_effort: high` | `high` |
| *(none)* | *(no field sent)* | falls to `defaults.fg-chat` → `high` |

Verified on a capture endpoint 2026-08-30, not inferred from the resulting band. Select with the
`--variant` flag, the TUI variant picker / `variantCycle` keybinding, or the
`provider/model/variant` model string. Older comments claiming opencode sends an `x-complexity`
header were wrong — it has no `headers` key on its provider block and never sent one.

### A model the user picked: `honor_model_choice`

The band seams above are for when nobody chose a model. When someone did — in pi's `/model`,
opencode's picker, Copilot CLI's `/model <id>` — the route serves that model:

```yaml
fg-chat/pi:
  provider: gh-copilot
  complexity: from-caller
  honor_model_choice: true
```

`honor_model_choice: true` is set on the three OpenAI-wire agent routes — `fg-chat/pi`,
`fg-chat/opencode` and `fg-chat/copilot`.

| Requested id | Who answers | Band, classifier, offload |
|---|---|---|
| in **gh-copilot**'s live catalogue | gh-copilot, that model | not applied |
| in the live catalogue of an offload target usable **on this network** (the cluster on corporate) | that target, that model; gh-copilot is the first fallback | not applied; no size or foreground gate |
| `proxy-auto` (the agents' default), or anything no catalogue lists | the route, as before | applied as before |

The catalogues are **live**: the proxy keeps the list Copilot's `/models` returns at start
and every 30 minutes (`COPILOT_CATALOGUE_MS`), chat models the account may use only, and each
local endpoint's list from its 60 s reprobe. Until a provider has answered once, its declared
`available_models` stand in. A model the provider stopped listing is no longer honoured — the
call is routed by band instead of failing.

`GET /v1/models` on the proxy returns exactly what can be picked: gh-copilot's list, then each
offload target this network allows and that is up, `owned_by` naming the provider. coding
feeds it to every agent:

| Agent | Picker | Default |
|---|---|---|
| pi | `rapid-proxy-pi/*` — the `coding-model-discovery` extension reads `/v1/models` at each start and `/reload` | `rapid-proxy-pi/proxy-auto`, passed as `--model` on every launch so a resumed session does not restore an earlier pick (your own `--model` wins) |
| opencode | `rapid-proxy/*` — read at launch into `OPENCODE_CONFIG_CONTENT` | `rapid-proxy/proxy-auto`, set in `OPENCODE_CONFIG_CONTENT` over your `opencode.json` (`CODING_OPENCODE_MODEL` overrides) |
| copilot | BYOK shows one model; `/model <id>` switches to any listed id | `COPILOT_MODEL=proxy-auto`, token limits of the routed model (`COPILOT_PROVIDER_MODEL_ID`) |
| claude | `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1`; the proxy forwards its Anthropic-wire `/v1/models` to Anthropic | Claude Code's own |

`fg-chat/claude` needs no flag: its passthrough already sends Claude Code's pick to Anthropic
unchanged, and only an Anthropic-wire provider can answer it — the cluster cannot.

`GET /api/llm/routing/resolve?…&model=<id>` shows a pick as `modelChoice`, checked against the
same live catalogues, and the offload's skip reason reads `caller chose model "<id>"`. A pick of
a cluster model carries `offloaded_from` on its row, as an offload does. This replaced opencode's Sol-only `model_profiles` entry: any
listed model is now a choice, at every band.

### The standard model: `proxy_auto`

A turn an agent sends as `proxy-auto` ends one of two ways: the offload **demotes** it to the
cluster, or ONE **standard model** answers it, whatever band it declared:

```yaml
proxy_auto:
  standard_model: claude-opus-5.5
```

The band still decides whether a turn may be demoted; it no longer picks between haiku,
sonnet and opus on the paid account. A picked model answers as picked (above); background
routes and `fg-chat/claude` keep their band models; a fallback hop takes its provider's band
model. The model must be served by the provider of every route with `honor_model_choice`, or
the config is refused at boot. Without the block the band table answers, as before.

Per machine, the dashboard overrides it: **Token Usage → Settings → Offload → Standard model**
(the same form glass shows) writes `standardModel` into `~/.config/llm-offload/offload.json`
through `PATCH /api/llm/offload`, which refuses a model the provider does not list. A bad
override in the file costs only itself; the rest of the file still applies.

### The prompt classifier (`classifier:`, ships OFF)

`from-caller` only helps when the caller declares something *useful*, and measurement showed two
of the three agents did not: over one session on 2026-08-30, pi sent `medium` on all 11 turns
(its slider's resting position) and opencode declared nothing on all 22. "How many r's in
strawberry" ran on `gh-copilot/claude-sonnet-4.6` for that reason and no other.

So there **is** a classifier now, and it is constrained so the reproducibility argument above
still holds:

- **Downgrade-only** — it may lower a band, never raise one. The config's band stays a ceiling.
- **Attributed** — a lowered band reports `complexitySource: 'classifier'`, never `'caller'`,
  on the row and in `/resolve`.
- **Reproducible** — `/api/llm/routing/resolve?…&classified=true` replays the decision from the
  config alone, with no prompt.
- **Scoped** — `from-caller` routes only. Background services choose their bands deliberately
  and `fg-chat/claude` is a pinned-`high` passthrough, so neither is ever second-guessed.

Cost is bounded by two free stages before any call: a turn already carrying tool results is
never classified (74% of in-scope captured turns), then a cheap veto drops anything with code,
paths or multi-step phrasing. `impl: http` is the injection point for your own service.

**It is `enabled: false` and stays that way until `node scripts/eval-prompt-classifier.mjs`
clears its gate.** The gate is *precision on `small`* — the only metric that matters, since
downgrade-only means a wrong `medium`/`high` costs nothing and only a wrong `small` spends a
real turn on a weaker model. As of 2026-08-30 the local-llm rubric measures **78% against a 90%
bar**, so it is off.

---

## Semantic offload: network-scoped, and opt-in per target

`semantic_routing` moves any call whose resolved band is in `offload_bands` to a **local,
unmetered** endpoint, inserting the route's own provider as the first fallback.

There are **two** such endpoints, because there is no one machine that is always reachable —
and each carries its own switch:

```yaml
semantic_routing:
  enabled: true
  offload_bands: [ small ]
  targets:
    - provider: qwen-local     # the on-prem RTX PRO 4500 cluster, 10/8
      require_network: corporate
      enabled: true
      scope: [ fg, bg ]        # fast enough for both
    - provider: qwen-laptop    # llama.cpp on this laptop, 127.0.0.1:8081
      require_network: public
      enabled: false           # last resort — see the latency note below
      scope: [ fg ]            # never background — see the same note
```

| Target | What it is | Network | Serves |
|---|---|---|---|
| `qwen-local` | on-prem RTX PRO 4500 cluster | corporate only | foreground and background |
| `qwen-laptop` | llama.cpp on this laptop, `127.0.0.1:8081` | public only | foreground only, **off by default** |

Three switches gate every offload, and each defaults safe: `offload_bands` (how hard a call
may be — a target may narrow this list, never widen it), `scope` (who may be waiting on it)
and `enabled` (whether work is actually sent there).

Ordered; the first **enabled** entry whose network matches wins; an entry with no
`require_network` matches everywhere. Two entries claiming one network is refused at boot —
the second could never be reached, and whoever wrote it believes it can.

**`scope` defaults to `[ fg, bg ]`** — foreground conversation, background service, or both.
`offload_bands` says how *hard* a call may be to qualify; `scope` says *who may be waiting on
it*. The band alone cannot express "cheap, but only when someone is watching", and that gap is
what made the laptop target all-or-nothing: enabled for the sake of interactive turns, it took
`bg-observation-writer` and `bg-auto-measure-title` — the two highest-volume services on the
machine — with it.

It is declared per target rather than globally because it is a property of the **endpoint**,
not of the policy: how much latency a box adds is the thing that decides what it may serve. An
RTX PRO 4500 rack is quick enough that a `small` foreground turn served there is not a worse
conversation. A laptop generating at 3-6 tok/s is not, for anything unattended.

A call skipped on scope says so specifically — `target "qwen-laptop" serves scope [fg] and
this is bg work` — rather than reusing "no offload target for this network". The two have
opposite fixes: one wants a target declared, the other wants an existing one widened.

**`enabled` defaults to `false`.** Declaring a target says where an offload *could* go;
enabling it says work should actually be sent there. Keeping those apart is the point:
adding a target used to be sufficient to start serving traffic from it, which is how the
laptop endpoint took a day of background work nobody had asked it to take. An off target is
kept in the parsed config rather than dropped, so the dashboard can list it and switch it
back on, and `offloadSkipped` names it as `(off)` — "no target for this network" and "the
target for this network is switched off" are different operator errors.

Switch a target on or off in **Token Usage → Settings → Routing** (a checkbox beside each
target) or in the YAML directly. The dashboard's PATCH writes the `enabled` field
surgically when the target list is otherwise unchanged, so the prose explaining *why* a
target is set the way it is survives the save; only adding, removing or reordering targets
rewrites the sequence and drops their inline notes.

`enabled: true` with no target enabled is a **warning, not a boot failure**. Switching the
last one off is a single click, and a click must never leave the proxy unable to start;
everything simply routes by the pre-offload rules and says so on every resolve.

Until 2026-08-28 this block held a single `local_provider` with a single `require_network:
corporate`. Off the VPN there was therefore no local target *at all*, and every `small` call
went back to a paid account — silently, because "the local provider is unreachable" and
"there is no local provider here" produced the same non-event. `offloadSkipped` now says
which of the two it was. The old `local_provider` / `require_network` keys are refused by
name rather than half-honoured.

**Both targets fail closed.** Each is re-probed every 60s (`/models`, no tokens) and dropped
from every chain while unreachable, so a stopped `llama-server` or an off-VPN cluster costs
nothing beyond falling back to the provider the route named.

A target is **not probed at all on a network it does not serve**. The routing guard already
refuses to send work to `qwen-local` off corporate, so a probe there could only produce a
`false` the router is contractually going to ignore — and it would open a connection to a
private-range address, carrying the corporate bearer token, on whatever network the laptop
happens to be on. `10.143.242.184` is not ours at a cafe, and something there may well answer.
The endpoint is marked unavailable without being touched, which is the honest state anyway.

### The cluster's endpoint and key

`qwen-local` calls a gateway of the on-prem cluster with **`CLUSTER_OPS_KEY`**. One copy per
machine: the shared offload key file `~/.config/llm-offload/.env`, which glass reads too. The
proxy looks there first (`CLUSTER_OPS_KEY_FILE` still wins over both), then at the variable
its application's env file set — coding's launcher (`scripts/llm-proxy-service.sh`) names
`coding/.env` (`LLM_PROXY_ENV_FILE`). Setting the key in either dashboard writes the shared
file and removes the copy from `coding/.env`; glass moves one left in `~/.glass/.env`.
Rotating the key is one edit for both tools.

Set the endpoint URL and the key in the dashboard: **LLM Routing → Offload · this machine**,
or **Offload settings** on the Cluster tab (the same dialog), or glass's **Offload easy
calls**. The URL is saved in the shared settings; the key applies to the next call.

> **Why `qwen-laptop` ships switched off.** Reachability is not usability, and the probe
> above can only establish the first: the laptop answers `/models` on loopback in
> milliseconds and then generates an order of magnitude slower than the account it
> displaces. Measured 2026-08-29 over the 66 calls it served:
>
> | | calls | mean latency | worst |
> |---|---|---|---|
> | `qwen-laptop` | 66 | **47.0s** | **932s** (a 59-token `bg-observation-writer` call) |
> | `gh-copilot` | 3045 | 5.4s | — |
>
> Worse, the 48 calls that gave up (`Qwen laptop API timed out after 120000ms`) paid **92s on
> average before the real provider was even tried** — the offload made those calls slower
> than not having it. `offload_bands` was global and `scope` did not exist, so all of this
> landed on the highest-volume background services (`bg-observation-writer`,
> `bg-auto-measure-title`), not only on interactive turns, and a 50s call sits uncomfortably
> close to the ETM's 60s `isProcessing` watchdog.
>
> `scope: [ fg ]` is what makes turning it back **on** safe: switching the target off stopped
> the damage by stopping everything, which is a blunt instrument for a problem that was
> entirely on one side of the fg/bg line. Foreground is the case that survives the latency —
> you are sitting there, you can see it working, and you chose the trade when you enabled it.
> Nothing chose it on behalf of the background services.
>
> Free is not the only axis. Turn it on for a session where cost genuinely beats latency —
> an unmetered laptop doing bulk cheap work off-VPN is a real case — and turn it back off.
>
> **Know before you enable it:** off-VPN the foreground agent is `coding --claude`, and
> `fg-chat/claude` can never be offloaded — it arrives on the Anthropic wire protocol at
> `/v1/messages`, and no local provider carries `fg_transport`. With claude this target is
> therefore reachable only from a `coding --opencode` / `--pi` / `--copilot` session run
> off-VPN.

---

## Per-provider timeouts

`providers.<id>.timeout_ms` caps how long the dispatcher waits for that endpoint
before the fallback chain takes over. Omitted means the 120s default.

```yaml
providers:
  qwen-laptop:
    impl: qwen-laptop
    timeout_ms: 20000
```

It is a property of the **endpoint**, not of the request. 120s is a reasonable
ceiling for a metered account working on a hard prompt. It is the wrong ceiling
for a semantic-offload target, where three things are true at once: the call was
sent there *because* it was small and cheap, the provider its route names is
sitting first in the fallback chain answering in ~5s, and the endpoint is a
single local process that can wedge. Waiting two minutes to discover that makes
the offload strictly worse than never having offloaded — measured on 2026-08-29,
48 such calls hit the ceiling and averaged **92s before the real provider was
even tried**, against a 5.4s direct call.

A value below 1000 is refused at boot on the assumption it was meant as seconds:
`timeout_ms: 20` would abort after 20ms and take the endpoint offline in a way
that reads as "the endpoint is broken".

## Request size limits

GitHub Copilot's API takes at most **5 MiB** (5,242,880 bytes) per request and answers
anything larger with `413 Request Entity Too Large`. Tokens are not the problem: images
are. An agent that checks its own work by taking screenshots and reading them back
(pi after a UI change, say) resends every one of them, as base64, on every turn. A
screenshot is 0.2–1.3 MB, so after a dozen or so the request is over the limit, at
perhaps 30 % of the context window, and every later turn fails the same way. The agent
reports `Copilot API error (413)` and `Retry failed after 3 attempts`, and the session
looks hung.

So before a call goes to a provider with a known limit, the dispatcher
(`dispatchCompletion` in `proxy-bridge/server.mjs`) fits it:

- **Oldest images go first.** Each dropped image is replaced by a note, *image omitted:
  an earlier image, dropped to keep the request under the provider's size limit*, so the
  model still sees one was there. Images are dropped until the messages and tools fit,
  with 64 KiB left for the provider's own framing, and no more.
- **The images the model has not seen are kept.** Everything after its last reply (the
  screenshot it just asked for) is sent whatever its size.
- **A 413 is retried once.** If a provider still answers 413, the call goes once more
  without any image the model has already seen. With nothing left to drop, the 413
  reaches the agent as it came.

The log names each trim:

```text
[llm-proxy] gh-copilot: request over 5242880 bytes — dropped 3 earlier image(s), now 4909231 bytes
```

The limits are `REQUEST_BYTE_LIMITS` in `server.mjs`; only `copilot` has one, measured
against the API (5,240,000 bytes pass; 5,250,000 get 413). glass applies the same rule
to the Copilot calls it forwards (`proxy-bridge/openai-passthrough.mjs`). A call
offloaded to a text-only target is a separate case: there every image from an earlier
turn is replaced, whatever the size, because the target cannot read any of them.

---

## What `total_tokens` counts

`input_tokens` is **fresh (uncached) prompt tokens** and `total_tokens` is
`input + output`, on every provider. Prompt-cache traffic lives in
`cache_read_tokens` / `cache_write_tokens` and is **additive** to those.

This has to be stated because the two wires disagree and the column cannot
express both:

| | fresh prompt | cache reads |
|---|---|---|
| Anthropic | `usage.input_tokens` | `cache_read_input_tokens` — a separate, additive counter |
| OpenAI | — | `prompt_tokens` already **contains** them; `cached_tokens` is a breakdown |

The proxy recorded each provider's number verbatim, so one column held two
conventions and could not be summed across providers. `openAIFreshInputTokens()`
in `src/usage-cache.ts` now subtracts `cached_tokens` from `prompt_tokens` at the
parse boundary, making the OpenAI leg agree with the Anthropic one.

> **What it cost before the fix.** Over 24h on 2026-08-29 the dashboard reported
> intensively-used foreground Opus-5 at **726K** tokens — its 320.8M of cache
> reads were excluded — while a background classifier reported **51.9M** with its
> cache hits counted in full. A 450× understatement of the former, which inverted
> which of the two dominated the day and made a background job look like the
> largest consumer on the machine.

Two consequences for anyone reading these rows:

- **To display consumption, add the cache columns back.** `total_tokens` alone
  answers "what did we newly send and receive", not "what did this cost us".
  The dashboard's `allTokens()` helper is the canonical form.
- **Historical rows were repaired** by `scripts/backfill-openai-wire-cache-split.mjs`,
  which touches only providers served by the OpenAI HTTP leg and refuses to run
  twice (the correction is not self-marking — 3.4% of corrected rows still match
  the pattern that selected them, so re-running would subtract again).

---

## Fallback

`llm-fallback.yaml` gives each provider an ordered list of what to try next.

```yaml
chains:
  gh-copilot:
    - provider: claude-code-max
      when: { network: [public] }   # claude-code is firewall-blocked inside corporate/CN
    - provider: groq
    - provider: openai
      when: { traffic: [fg] }       # paid keys: foreground jobs only
```

- A candidate whose **guard** doesn't hold is skipped — not an error, the chain continues.
  Two guards exist: `network` (`public` | `corporate`) and `traffic` (`fg` | `bg`; an `fg-`
  job is `fg`, every other job is `bg`). `openai` and `anthropic-api` are guarded
  `traffic: [fg]`: a background job nobody is waiting on fails rather than spending money.
- Chains are **flat, not recursive**: falling back from A to B does not then consult B's own
  chain. One route means one visible list of at most a few attempts, not a graph to trace.
- Only the failure classes listed in `retry_on` advance the chain. A 400 for a malformed
  request, a 401, or a content-policy refusal surfaces to the caller verbatim — retrying a
  caller's bug across three providers just burns three quotas and hides the bug.

### Sensors are not policy

`detectNetworkMode()` still exists, but it is a **sensor**: it reports `public` or
`corporate` and decides nothing. The `when:` guards are the policy. Previously the sensor
was wired straight into a chain-order ternary, which is why "why did this call go there?"
had no answerable form.

### Tool capability

A request carrying `tools[]` may only land on a provider whose `capabilities.tools` is true.
With `enforce_capabilities: true`, a tools-bearing request with no capable provider **fails
loudly** rather than landing somewhere that silently drops the tools and returns prose.

> This is the mechanism behind the August 2026 outage: `gh-copilot` was the *only*
> tools-capable provider, so a single exhausted quota collapsed every agent chain to nothing
> at once. The gate is still correct — silently stripping tools is worse. The fix is to keep
> **more than one** capable provider in the config, not to turn the gate off.

---

## Foreground Claude

`fg-chat/claude` is special, and the config says so explicitly.

Claude Code speaks the **Anthropic wire protocol**. The proxy forwards those requests
verbatim to `api.anthropic.com` (`/v1/messages`) rather than selecting a provider — so only
a provider marked `fg_transport: anthropic-passthrough` can serve it. Today that is
`claude-code-max` alone.

A practical consequence: foreground Claude can **never** be offloaded to a local model, on
any network — no local provider carries `fg_transport`.

Routing it anywhere else is refused **loudly**:

```
HTTP 501  ROUTE_NOT_IMPLEMENTED
foreground claude is routed to "gh-copilot" by defaults.fg-chat, but this endpoint
is an Anthropic-protocol passthrough and "gh-copilot" has no fg_transport.
```

The config validator catches the explicit case at boot, so a `fg-chat/claude` route naming a
transport-less provider will not even load. The 501 covers the subtler case where claude
falls through to a `defaults.fg-chat` that points elsewhere.

**Why not just make it work:** serving foreground Claude Code on an OpenAI-shaped provider
needs a full Anthropic↔OpenAI bridge — request/response translation, SSE re-framing, and
`tool_use` ↔ `tool_calls` mapping. That is a separate piece of work. Until it exists, the
combination is refused rather than silently ignored, which is what the old passthrough did:
it never read the config at all, so the config could say one thing while the route did
another.

---

## Editing it

### From the dashboard

**Token Usage → Settings** at [localhost:3032](http://localhost:3032/token-usage).

![LLM Routing settings — Routing tab](../images/llm-routing-settings.png)

Foreground routes are separated from background services; the *Resolves to* column derives
`<provider>/<model>` live as you change the provider or band.

![LLM Routing settings — Fallback tab](../images/llm-routing-fallback.png)

Saves are sent as a **patch of only what changed** and applied through the YAML document
API, so the extensive comments in both files survive editing. The proxy **validates before
writing** — a rejected save leaves both files byte-identical and returns a message naming
the offending key.

Provider badges show reachability (`unreachable`, `disabled`) separately from configuration.
A provider being logged out is a *runtime fact*, never a routing decision — conflating the
two is how "is it configured?" and "is it working?" became the same question.

### The Flow tab — config against reality

The two tables above are exact, but answering *"what goes where"* from them means holding
35 route rows and 5 chains in your head at once. The **Flow** tab draws the same data — it
is the same payload, not a second source of truth.

![LLM Routing — Flow: the four agents and the folded background services, through the offload decision, to the accounts](../images/llm-routing-flow.png)

Two things are kept deliberately distinct, because conflating them is the failure mode this
whole page exists to avoid:

| | Means | Drawn as |
|---|---|---|
| **Config** | Where a call is **declared** to go | Solid edges, always drawn — even for a provider that has served nothing |
| **Traffic** | Where calls **actually went** | Edge thickness and the per-account token totals, from `token_usage` over the page's window |

So a thick edge to a provider no route names means work is **arriving by fallback** — for
example while the Copilot quota is exhausted: `gh-copilot` stays the declared target of
nearly every route and serves nothing, while `claude-code-max` carries the traffic through
the chain. Neither table shows this.

Reading it:

- The middle column is the proxy's **offload decision**: each caller's edge lands on the
  gate that decided it, and each gate's exit goes to the account that serves it. Gates no
  route reaches fold into one row.
- The background routes are grouped by **where the proxy sends them** — the gate, the
  account and the band. The groups start **folded into one "N background services" node**,
  with an edge to every gate any of them reaches; click it to show each group, and click
  the dashed header to fold them again (remembered in this browser). Hover a group for its
  member list. Folding changes the drawing only: the gate counts are the same either way.
- The four foreground routes stay individual, because there the **agent identity is the
  route key**.
- Caller cards have a faint colour by kind, the same as glass's Models flow: **coding
  agents** sky, **background services** purple, the catch-all **defaults** grey. A dashed
  **also in glass** band marks the callers and accounts glass also measures.
- Accounts are ordered subscriptions → metered keys → disabled, the config's own grouping,
  and the one that answers *who is paying*.
- Dashed edges are fallback chains; dotted are chains with a guard.
- Account tooltips carry `available_models` — everything that account can serve, not just
  the three bands currently pointed at it.

The graph reads the **unsaved drafts**, so it is a live preview: change a provider on the
Routing tab and the edge moves before you press Save.

If `token_usage` is unreachable the graph still draws the configuration, just unweighted,
with a note saying so. A flow diagram that renders nothing because a metrics call failed
would be worse than one that renders the config alone.

### Per machine: `llm-routing.machine.yaml`

`llm-routing.yaml` is the team's file and travels with every commit. Some offload settings
describe *this machine* instead: where it reaches the cluster, which of the cluster's models
each band uses today, whether a band thinks first, and how much foreground work it trusts
the cluster with. Those go in rapid-llm-proxy's **gitignored**
`config/llm-routing.machine.yaml`, applied over the team file. It may set only these keys:

```yaml
providers:
  qwen-local:                         # a provider the team file declares
    base_url: http://10.143.241.206:8000/v1
    available_models: [qwen3.8-27b]   # replaces the list
    models: { small: qwen3.8-27b }    # per band, merged with the team's
    thinking: { small: false, medium: false }  # per band; false → enable_thinking=false
    timeout_ms: 60000                 # or per band, as in the team file
semantic_routing:
  enabled: true
  offload_bands: [small, medium]
  targets:
    qwen-local:                       # a target the team file lists
      enabled: true
      scope: [fg, bg]
      offload_bands: { small: [fg, bg] }
      foreground:                     # merged per key
        max_input_tokens: 30000
        timeout_ms: 30000
        max_in_flight: 1
```

It can never add a provider, a target or a route, and never changes an account, an impl or
`require_network`. The merged result is validated like the team file, so a band model the
provider does not list, or a `timeout_ms` that looks like seconds, is refused.

**Shared with glass: `~/.config/llm-offload/offload.json`.** For the cluster target
(`qwen-local`) the settings that glass also has — on/off, endpoint URL, per band the model,
thinking on/off, whether the band is offloaded, its max input tokens and timeout, plus calls
at once — come from this machine's shared offload file (rapid-llm-proxy
`proxy-bridge/offload-settings.mjs`; `$LLM_OFFLOAD_HOME` moves the directory). The proxy lays
it over the team file and `llm-routing.machine.yaml`, and for those settings it wins: glass
reads the same file, so the two can never disagree. What only coding has stays in the routing
files — which kinds of work (fg, bg) a band serves, `require_network`, other targets, the
team-wide switch. A band the shared file adds that the target did not list serves foreground
work only; a band without a model is not offloaded; no band switches the target off. A shared
file the config refuses is not applied, and says why (`sharedOffload.error` on
`GET /api/llm/routing`). `foreground.max_input_tokens` and `timeout_ms` accept a number or a
per-band mapping (`{ small: 15000, high: 60000, default: 30000 }`).

**In the dashboard.** The LLM Routing dialog (Token Usage → Settings, or **Offload
settings** on the Cluster tab) opens on its **Offload · this machine** tab: glass's
**Offload easy calls** form, the same component (`glass-ui/offload.tsx`), over the same
file through `GET/PATCH /api/llm/offload`, `PUT /api/llm/offload/key` and
`POST /api/llm/offload/test` — glass's `/api/offload` contract. What only coding has is
added: a **Serves** column (fg / bg per band) and a warning when the team-wide switch is off
or the target's network is not this machine's. glass's agent picks and classifier are shown
marked *glass only*. Routing, Fallback and Flow follow as team-wide tabs. On a machine with
no shared file yet the tab shows what coding runs with, and the first Save writes exactly
that plus the edit.

**A broken overlay does not break calls.** If the file does not load (bad YAML, a key outside
the list, a value the team config refuses), the proxy keeps serving the last config that
loaded, or the team config without the overlay. The error appears in the dialog, on
`GET /api/llm/routing` as `machine.error`, and on the proxy's `/health` as
`routingConfig.machineOverlay.error`. Before this, one bad value made every call answer 500.

**The defaults behind the limits.** Measured 2026-12-18 on turing2 (RTX PRO 4500,
qwen3.8-27b NVFP4, thinking off):

| Input (cold prefill) | Time |
|---|---|
| 8.7k tokens | 1.8 s |
| 17k | 4.3 s |
| 26k | 7.1 s |
| 52k | 20.4 s |
| cached repeat | 0.5–1.0 s |
| decode | ~95 tok/s |
| 4 concurrent 8.7k cold calls | 7 s wall |

So `max_input_tokens: 30000` with `timeout_ms: 30000` leaves room for a cold prefill
(~8 s at 30k) plus a few hundred tokens of answer. The team's 3000 / 15 s were set on the
retired V100 deployment. Thinking off matters as much as size: qwen3.8-27b thinks by default,
and with thinking off it answers a short prompt in ~0.2 s.

### By hand

Edit the YAML directly. The proxy reloads on mtime change; no restart needed. A team config
that will not parse **aborts proxy startup** rather than being partially applied — not knowing
where any call should go is not something to serve around. The machine overlay is the
exception: a broken `llm-routing.machine.yaml` is reported and left out (see above).

---

## Runbook: why did this call go there?

Ask the proxy. It answers with the same decision the request path makes:

```bash
curl -s 'localhost:12435/api/llm/routing/resolve?job=bg-observation-writer' | jq -r .summary
# bg-observation-writer (step 2) -> gh-copilot/claude-haiku-4.5 > claude-code-max/claude-haiku-4.5 > groq/llama-3.1-8b-instant > openai/gpt-4o-mini
```

Useful parameters:

| Parameter | Effect |
|---|---|
| `job`, `agent` | The lookup key — e.g. `job=fg-chat&agent=opencode` |
| `complexity` | Only meaningful on a `from-caller` route |
| `tools=true` | Applies the capability gate; shows which providers get dropped and why |
| `network=corporate` | Evaluates guards for the *other* network without moving the laptop |

The full response includes `skipped[]` with a stated reason per dropped provider, and
`chain[].available` marking runtime reachability.

The proxy logs the same string on every request:

```
[llm-proxy] route bg-observation-writer (step 2) -> gh-copilot/claude-haiku-4.5 > … [network=public]
[llm-proxy] gh-copilot: QUOTA_EXHAUSTED: … [quota_exhausted] — falling back to claude-code-max/claude-haiku-4.5
```

### Diagnosing a surprise

1. **`/api/llm/routing/resolve`** — did the route resolve where you expected? The
   `matchedKey` and `step` tell you which of the three lookup steps fired. A `step: 3` means
   no rule matched and you got a class default.
2. **Check `skipped[]`** before assuming a bug. A guard or the capability gate may have
   removed the provider you expected, and it says which.
3. **Reproduce with `tools[]`.** A curl reproduction of an *agent* call that omits `tools[]`
   is not equivalent — it takes a different chain and can succeed where the agent fails,
   making the agent's problem look like an agent-side bug. Always include them.
4. **Read the log line.** `fallbackFrom` in the response body and the `[<failure_class>]` tag
   in the log say exactly why the chain advanced.

### After the fact: what routing actually did

**Was it demoted, and if not, why not?** One verdict and one reason per call, computed by
the proxy's `routing-decision.mjs` from the row — the dashboards never re-read the trail:

| Verdict | Meaning |
|---|---|
| Demoted | served by the cluster |
| Standard | not demoted; the standard model (or the route's own model) answered |
| Picked | a model picked in the agent — never demoted |
| Fallback | meant for the cluster, which could not serve it |
| Failed | nothing answered |

The reason is one of a fixed set — model picked, has images, prompt too large, too slow to
prefill, cluster busy, band not demoted, scope, route opts out, no cluster on this network,
tool-loop call, cluster unreachable or erroring, Claude Code wire — with its numbers
(`~110305 > 100000 tokens`). `GET /api/token-usage/decisions?hours=&agent=&verdict=&kind=fg|bg|all&except=`
serves it with per-agent totals; it lives in the shared `usage-api.mjs`, so glass's daemon
serves the same answer at the same path. **Token Usage → Routing** opens with it (the same
component glass's Routing page shows), and Recent Calls has a Verdict column.

The rest of this section is the record that verdict is read from.

`/resolve` answers what routing *would* do. For what it *did*, every `token_usage` row
carries the decision that produced it — `route_key`, `route_band`, `route_step`,
`offloaded_from`, `chain_position` (0 = the route's own provider served it, >0 = that many
fallback hops in) and `attempt_trail`, a JSON record of the candidates that failed or were
never tried. The trail stores error *classes*, never messages.

The classes are one vocabulary for every routed call — `FAILURE_CLASSES` and
`classifyFailure()` in the proxy's `routing-trail.mjs`, re-exported by `routing-config.mjs`,
whose `retry_on` is checked against them. glass's offload router names its endpoint's
failures with the same classes. One class only that router produces, because it needs the
HTTP answer itself: `overloaded` (a 429 from a self-hosted endpoint, a 503 with `Retry-After`
or overload wording) — busy, not down.

A row also carries routing telemetry in its trail when it says something: `target` (`local`
when a self-hosted model served the call, `cloud` for a hosted provider) and `fallbackReason`
(the class of the route's first provider's failure). An ordinary call a hosted provider
answered at the first try keeps an empty trail and counts as `cloud`. A call **nothing
answered** — every candidate failed — is written too: zero tokens, `target` `none`,
`finalStatus` `chain_exhausted` and every attempt's class. The totals over all of it
(calls per target, fallback share and classes, cache hit) are `GET /api/routing/stats` on
obs-api and glass's daemon, shown above the Routing list on the Cluster page.

```bash
curl -s 'localhost:12435/api/llm/routing/behaviour?hours=24' | jq
```

It returns per-route call/token counts split by the provider that actually served, the
fallback edges that were really taken with their error classes, the skipped candidates
separated into `config` (fix by editing a YAML file) and `runtime` (fix by a login or a
VPN), and the reasons the semantic offload declined to move work.

The dashboard renders all of it at **Token Usage → Routing** — configuration and observed
behaviour side by side, with a per-call table whose rows expand into the full trail. That
tab is read-only; editing stays in **Token Usage → Settings**.

Two things to know when reading those numbers:

- **`routing_source`.** `live` was observed at dispatch. `backfill` was reconstructed
  afterwards by `scripts/backfill-routing-decisions.mjs`, which resolves against *today's*
  config and is therefore wrong wherever routing has since changed. Reconstructed rows are
  badged in the UI and only ever carry `route_key`/`route_band`/`route_step` — the
  fallback and offload fields are genuinely unrecoverable and are left empty rather than
  filled with a plausible zero.
- **`unrecorded_calls`.** Rows predating the columns entirely. They are excluded from every
  figure rather than counted as "went to plan", and the count is reported so you can see
  what share of the window the percentages actually cover.

---

## What this replaced

Routing used to be spread across nine surfaces. Recording them, because most of the
confusion came from the ones that *looked* authoritative and weren't:

| Surface | Was it consulted? |
|---|---|
| `config/llm-providers.yaml` (`provider_priority`, `network_overrides`, …) | **No** — `server.mjs` contains no YAML parsing. It configures the SDK's standalone path only. |
| `.data/llm-proxy/llm-settings.json` → `processOverrides` | Yes — the *de facto* config, 26 entries, all pinned to one provider |
| Hardcoded in `server.mjs` | Yes, and it silently overruled the overrides |
| `scripts/configure-wave-analysis-routing.sh` | Yes — 250 lines of shell+python that PUT policy at startup |
| `scripts/launch-agent-common.sh` | Yes — two *different* hardcoded models for the same agent |
| `lib/experiments/agent-routing.mjs` | Yes, for experiment cells |
| `~/.config/opencode/opencode.json` | Yes — opencode's own default |
| `integrations/semantic-analysis/config/model-tiers.yaml` | **No** — dead since a merge |

Five mechanisms inside `server.mjs` decided routing invisibly: a network-dependent
`preferenceOrder`, a hardcoded `{ copilot: true }` capability map, a `CLAUDE_FAMILY` set that
carried models across providers, a reachability heuristic that reordered the chain, and
substring matching on `body.subscription`. The first two became config keys. The last three
were **deleted** — an unreachable provider is just a failed attempt that advances the chain,
which the fallback config already describes.

`lib/experiments/agent-routing.mjs` deliberately still does **not** read the routing config.
An experiment cell's model is part of its identity: the variant name and composite `task_id`
key off the spec model so `task_hash` stays constant and runs stay comparable. If it followed
live config, editing a rule mid-campaign would change which model a cell launches on while
its recorded identity stayed the same. Reproducibility wins over config unification there.

---

## See also

- [Token Usage](./token-usage.md) — how per-call rows are captured and attributed
- **LLM Architecture** (`architecture/llm-architecture.md`, docs site) — provider
  implementations, the Claude worker pool, and the per-agent transports each provider uses
- [Gas City & Other Launchers](../guides/gas-city.md) — the same routing for agents a
  launcher such as Gas City starts (`bin/coding-proxy-exec`)
