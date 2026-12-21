Configure cloud and local LLM providers for semantic analysis workflows.

![LLM Mode Control](../images/llm-mode-control.png)

---

## Overview

The coding infrastructure uses LLMs for:

- **Knowledge extraction** (UKB workflows)
- **Semantic classification** (LSL content routing)
- **Continuous learning** (real-time session analysis)
- **Code analysis** (pattern recognition)

They differ enormously in volume: the background services make far more calls than you do
interactively, which is why their routing matters more for cost than the model you chat with.

You can use subscription providers, cloud APIs, local models, or a combination:

| Mode | Providers | Cost | Privacy | Speed |
|------|-----------|------|---------|-------|
| **Subscription** | Claude Code, Copilot | **$0** | Uses existing subscription | Fast (CLI / HTTP) |
| **Cloud** | Groq, OpenAI, Anthropic API | $$$ | Data sent externally | Fast (API) |
| **Local** | Qwen on the on-prem cluster or this laptop; DMR/llama.cpp | Free | Data stays local | Varies |
| **Mock** | Simulated | Free | N/A | Instant |

The ordering principle is simple — **spend nothing before spending something**. Subscription
accounts are flat rate, so work served there has no marginal cost; metered APIs are the fallback
for when a subscription cannot serve the request, whether through quota exhaustion or a missing
capability.

Local runners sit alongside both. They are free and private, and their cost is latency: a laptop
generating at a few tokens a second is entirely reasonable for a turn you are sitting in front of
and a poor choice for a queue of background jobs, which is why scope is configurable per target
rather than globally.

## Provider ids name accounts

This is the single most common source of confusion in cost analysis. A provider id identifies
**the account that gets billed**, not the company that makes the model. Two providers can serve
the identical model at completely different cost — a flat-rate subscription and a metered API key
are completely different money — so a bare model name is never enough to answer "what did this
cost". Always write `<provider>/<model>`.

## Routing and fallback files

Two YAML files in the `rapid-llm-proxy` repo decide where every call goes:
`config/llm-routing.yaml` maps a piece of work to a provider, a model and a complexity band, and
`config/llm-fallback.yaml` gives each provider an ordered list of what to try when it cannot
serve. Both hot-reload on save, and a file that will not parse aborts proxy startup rather than
being half-applied — not knowing where calls should go is not a state to serve around.

Edit them from **Token Usage → Settings** on the dashboard, which validates before writing and
preserves the comments in both files, or edit the YAML directly. Full detail on how a route
resolves is in [LLM Routing](../architecture/llm-routing.md); the provider layer underneath is
[LLM Architecture](../architecture/llm-architecture.md).

---

## Subscription Providers (Zero Cost)

### Claude Code (Recommended - Zero Cost)

Route requests through your existing Claude max subscription.

**Setup:**

```bash
# 1. Install Claude Code
# Download from: https://claude.ai/downloads

# 2. Verify installation
claude --version

# 3. Authenticate
claude login

# 4. Test
claude --print --silent "Say hello"
```

**No environment variables needed** - uses CLI directly.

**Supported Models:**

Provider id `claude-code-max`: `claude-haiku-5.5` (small band), `claude-sonnet-5` (medium),
`claude-opus-5` (high).

**Features:**
- ✅ Zero per-token cost
- ✅ Automatic quota tracking
- ✅ Exponential backoff on exhaustion
- ✅ Seamless fallback to API providers

### GitHub Copilot (the default provider)

Route requests through your GitHub Copilot subscription via **direct HTTP POST** to the Copilot API. Provider id `gh-copilot`. It is the routing default for both foreground chat and background work, and every `bg-*` route in `llm-routing.yaml` names it, because it scales well with parallel calls.

**Setup:**

The Copilot provider reads OAuth tokens automatically from `~/.local/share/opencode/auth.json` (populated by OpenCode on login). No manual setup required if you use OpenCode.

```bash
# Verify auth tokens exist
cat ~/.local/share/opencode/auth.json | jq '.github_token | length'

# If missing, launch OpenCode to trigger OAuth flow
opencode
```

**No environment variables or CLI tools needed** — uses direct HTTP to the Copilot API.

**Supported Models:**

- `claude-haiku-5.5` (small band)
- `claude-sonnet-5` (medium band)
- `claude-opus-5` (high band)

**Features:**
- ✅ Zero per-token cost
- ✅ **Parallelism-optimized** (0.77s effective @10 concurrent)
- ✅ Shared quota tracking
- ✅ Automatic rotation on exhaustion
- ✅ Work and personal subscriptions supported

---

## Worker Pool Tuning (claude-code)

When a `claude-code` request can't use the fast direct-OAuth path and falls back to the CLI, the proxy serves it from a **warm worker pool** (v7.3) instead of cold-spawning `claude -p` every time — dropping steady-state fallback latency from ~10-14s to ~2-3s. This applies to `claude-code` only; `copilot` uses direct HTTP and is never pooled. See [LLM Proxy Bridge → Claude CLI Worker Pool](../integrations/llm-cli-proxy.md#claude-cli-worker-pool-v73) for the architecture.

The pool ships with safe defaults — most operators never need to touch it. Tune these env vars on the proxy host when you want to trade RAM for latency, bound prompt-pool memory, or harden against a crash-storming key:

| Env var | Default | Purpose |
|---------|---------|---------|
| `LLM_PROXY_WORKER_POOL_SIZE` | 2 | Max persistent workers per (model × prompt) key |
| `LLM_PROXY_WORKER_PROMPT_CAP` | 8 | LRU cap on distinct prompt-pools |
| `LLM_PROXY_WORKER_MAX_REQUESTS` | 50 | Requests before a worker recycles |
| `LLM_PROXY_WORKER_MAX_INPUT_TOKENS` | 150000 | Cumulative input tokens before recycle |
| `LLM_PROXY_WORKER_REQUEST_TIMEOUT_MS` | 120000 | Per-request timeout |
| `LLM_PROXY_WORKER_IDLE_MS` | 1800000 | Idle window before eviction (30 min) |
| `LLM_PROXY_WORKER_CRASH_THRESHOLD` | 3 | Crashes within the window before cooldown |
| `LLM_PROXY_WORKER_CRASH_WINDOW_MS` | 60000 | Crash-counting window |
| `LLM_PROXY_DISABLE_WORKER_POOL` | (unset) | Set to `1` to bypass the pool entirely (overflow only) |

**Tuning notes:**

- **Quiet hosts**: leave `LLM_PROXY_WORKER_IDLE_MS` at 30 min — idle workers evict themselves and free RAM; the next request transparently respawns one.
- **High prompt diversity**: raise `LLM_PROXY_WORKER_PROMPT_CAP` if many distinct (model × prompt) pairings thrash the LRU; lower it to cap memory.
- **Recycling**: `LLM_PROXY_WORKER_MAX_REQUESTS` and `LLM_PROXY_WORKER_MAX_INPUT_TOKENS` proactively retire long-lived workers before they accumulate state; lower them if you observe drift.
- **Crash storms**: if a key keeps crashing, the pool routes it to cold one-shot overflow after `LLM_PROXY_WORKER_CRASH_THRESHOLD` crashes within `LLM_PROXY_WORKER_CRASH_WINDOW_MS`, avoiding a spawn→crash→respawn loop.
- **Escape hatch**: set `LLM_PROXY_DISABLE_WORKER_POOL=1` to disable pooling entirely and force every fallback through the original cold one-shot CLI path — useful for isolating pool behaviour during debugging.


---

## Cloud API Providers

### Groq

Provider id `groq`. The first metered fallback after the subscriptions in `gh-copilot`'s chain,
for foreground calls only.

```env
# .env
GROQ_API_KEY=gsk_...
```

**Supported Models:**

- `llama-3.1-8b-instant` (small band)
- `llama-3.3-70b-versatile` (medium band)
- `openai/gpt-oss-120b` (high band)

### Anthropic API

Provider id `anthropic-api`: the metered key, billed per token, unlike `claude-code-max`.

```env
# .env
ANTHROPIC_API_KEY=sk-ant-...
```

**Supported Models:**

- `claude-haiku-5.5` (small band)
- `claude-sonnet-5` (medium band)
- `claude-opus-5` (high band)

### OpenAI

GPT models and embeddings.

```env
# .env
OPENAI_API_KEY=sk-...
```

**Supported Models:**

- `gpt-4o-mini` (small band)
- `gpt-4o` (medium and high bands)

Google Gemini and GitHub Models appear only in the SDK's standalone defaults
(`config/llm-providers.yaml`); the proxy's catalogue does not list them, so no call is routed there.

---

## Local Models (DMR/llama.cpp)

Run models locally for zero cost and complete privacy.

### Architecture

```mermaid
flowchart LR
    subgraph Host
        A[Coding Services] --> B[DMR Port 12434]
    end

    subgraph Docker
        B --> C[llama.cpp Server]
        C --> D[Local Model]
    end
```

### Docker Model Runner (DMR)

DMR provides an OpenAI-compatible API for local models.

**Setup:**

1. **Configure Port** (in `.env.ports`):

   ```env
   DMR_PORT=12434
   DMR_HOST=localhost
   ```

2. **Start DMR** (via Docker):

   ```bash
   # DMR is included in docker-compose.yml
   # Starts automatically with: coding
   ```

3. **Verify Connection**:

   ```bash
   curl http://localhost:12434/v1/models
   ```

### llama.cpp Direct

For non-Docker setups or custom configurations.

**Build llama.cpp:**

```bash
git clone https://github.com/ggerganov/llama.cpp
cd llama.cpp
make -j
```

**Start Server:**

```bash
./llama-server \
  --model /path/to/model.gguf \
  --host 0.0.0.0 \
  --port 12434 \
  --ctx-size 4096
```

### Recommended Local Models

| Model | Size | RAM Required | Use Case |
|-------|------|--------------|----------|
| `llama-3.2-3b` | 2GB | 4GB | Fast, development |
| `llama-3.2-8b` | 5GB | 8GB | Balanced |
| `llama-3.1-70b-q4` | 40GB | 48GB | Production quality |
| `codellama-34b` | 20GB | 24GB | Code-focused |

### Model Download

```bash
# Using Hugging Face CLI
huggingface-cli download TheBloke/Llama-2-7B-GGUF \
  llama-2-7b.Q4_K_M.gguf \
  --local-dir ./models

# Or via DMR (if supported)
curl -X POST http://localhost:12434/v1/models/pull \
  -d '{"model": "llama-3.2-3b"}'
```

---

## How a call finds its provider

Every call, from an agent's foreground conversation to a background service, goes through the
`rapid-llm-proxy` daemon on `:12435`. Two files in that repo decide where it goes, and nothing else
does:

| File | Decides |
|------|---------|
| `config/llm-routing.yaml` | The provider catalogue, and for each piece of work (a *route*, e.g. `bg-wave-analysis-wave1`) the provider and complexity band |
| `config/llm-fallback.yaml` | Each provider's ordered fallback chain, and which failures trigger it |

There are no tiers and no global priority list. A route names one provider and a band
(`small`, `medium` or `high`); the provider's catalogue entry turns the band into a model id. Work
with no route of its own takes `defaults`: `gh-copilot` at `high` for foreground chat and at
`medium` for background work.

!!! note "`config/llm-providers.yaml` does not route anything"
    Its `provider_priority` and `task_tiers` tables configure the `@rapid/llm-proxy` SDK only when
    it runs embedded **without** the proxy (`LLM_PROXY_ONLY=0`). In the normal deployment they are
    inert. The file says so in its header.

### Fallback

When the chosen provider fails with one of `quota_exhausted`, `provider_unavailable`,
`network_error`, `timeout` or `gateway_5xx`, the proxy retries it once, then walks its chain:

| Provider | Falls back to, in order |
|----------|-------------------------|
| `gh-copilot` | `claude-code-max` (public network only) → `groq` (foreground only) → `openai` (foreground only) → `anthropic-api` (foreground only) |
| `claude-code-max` | `gh-copilot` |
| `anthropic-api` | `claude-code-max` (public network only) → `gh-copilot` |
| `groq` | `openai` (foreground only) |
| `openai` | `groq` (foreground only) |
| `qwen-local` | `gh-copilot` → `claude-code-max` (public network only) |

The paid API keys (`groq`, `openai`, `anthropic-api`) serve only foreground calls (`fg-`
jobs). A background job that Copilot and the subscription cannot serve fails and runs again
on its next trigger. It never reaches a metered key, and it does not wait out three more
providers' timeouts first.

A request that carries tools only lands on a provider that can serve tool calls
(`enforce_capabilities`), so `claude-code-max`, whose CLI runs without tools, is skipped for it.

### Local offload

`semantic_routing` sends `small`-band work to a free local model when one is reachable:
`qwen-local` (the on-prem cluster, corporate network only) for foreground and background work,
and `qwen-laptop` (this machine, public network), which is declared but switched off. Anything
the offload cannot serve continues down the normal route.

[LLM Routing](../architecture/llm-routing.md) has the full resolution order, the classifier
that picks a band for foreground chat, per-provider timeouts and the editing rules.

---

## Debug runs

```bash
semantic workflow run wave-analysis --team coding --debug
```

runs the knowledge workflow with mocked LLM calls, single-stepped from the dashboard. There is
no `ukb` shell command: saying "ukb debug" in an agent chat is resolved by the `/semantic` skill
to the line above.

There is no environment switch for routing. Older pages described `SEMANTIC_LLM_MODE`,
`SEMANTIC_LLM_PROVIDER`, `UKB_LLM_PROVIDER`, `LEARNING_LLM_PROVIDER` and
`LSL_CLASSIFIER_PROVIDER`; nothing reads them. To move a piece of work to another provider, edit
its route in `llm-routing.yaml`, and check the result with the resolve endpoint below.

---

## Cost

Costs are shown in the dashboard's **Cost** tab, from the proxy's token log:

```bash
curl -s localhost:12435/api/token-usage/cost | jq '.rows[:3]'
```

Each row is one month × provider × model × process, with call and token counts. Subscription
providers (`claude-code-max`, `gh-copilot`) cost nothing per token; what a metered provider
costs is calculated from the tab's billing rules. There is no monthly budget cap and no
automatic switch to local models when spending rises. [Token Usage](../architecture/token-usage.md)
covers the data and the billing rules.

---

## Troubleshooting

### Ask the proxy what it would do

Start here when a provider misbehaves. The resolve endpoint makes the same decision the request
path makes:

```bash
curl -s 'localhost:12435/api/llm/routing/resolve?job=<job>' | jq -r .summary
curl -s 'localhost:12435/api/llm/routing/resolve?job=<job>&tools=true' | jq .skipped
```

The `skipped` array names each dropped provider **and why**, which distinguishes the two cases
that look identical from outside: a configuration problem you fix by editing YAML, and a runtime
problem you fix with a login or a VPN connection.

If routing looks right and calls still fail, check egress rather than routing — on a corporate
network with direct egress every off-premises provider fails identically while the routing
decision was correct.

### DMR Not Responding

```bash
# Check if DMR is running
curl http://localhost:12434/health

# Check Docker container
docker ps | grep dmr

# View logs
docker logs coding-dmr
```

### Model Not Found

```bash
# List available models
curl http://localhost:12434/v1/models

# Pull model (if DMR supports)
curl -X POST http://localhost:12434/v1/models/pull \
  -d '{"model": "llama-3.2-3b"}'
```

### Slow Local Inference

- Use smaller quantized models (Q4_K_M)
- Increase context size only if needed
- Ensure GPU acceleration is enabled
- Check available RAM

### Provider Timeout

Timeouts are set per provider in `llm-routing.yaml`; see
[Per-provider timeouts](../architecture/llm-routing.md#per-provider-timeouts). A timeout counts as
a failure, so the call retries once and then moves down the provider's fallback chain.

---

## Related Documentation

- [Health Dashboard](health-dashboard.md) - Workflow debug controls
- [Knowledge Workflows](knowledge-workflows.md) - UKB system details
- [Configuration](../getting-started/configuration.md) - API keys setup
