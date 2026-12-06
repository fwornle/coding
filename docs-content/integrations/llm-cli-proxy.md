# LLM Proxy Bridge

The one path every LLM call takes — which is what makes routing, fallback and token
accounting possible at all.

=== "⚡ Quick (~3 min)"

    ## What it is

    An HTTP service on the host at **port 12435**. Containers cannot reach host credentials or
    CLI tools, so without it every containerised workload would fall through to paid API
    providers. The bridge lets them use subscription accounts instead, at no marginal cost.

    ## The endpoint

    ```
    POST http://localhost:12435/api/complete
    ```

    **Not** the OpenAI-shaped `/v1/chat/completions`. Body is
    `{ process, messages, complexity? }`; the response is `{ content, provider, model, tokens,
    latencyMs }` — not OpenAI-wrapped, and `provider` is the **account** id.

    ## The port that trips everyone

    **12435 is the proxy. 3033 is the Health API.** Posting a completion to 3033 returns
    `Cannot POST /api/complete` — a bare 404 that names nothing.

    ## Health

    ```bash
    curl -s localhost:12435/health | jq '.networkMode, .egress'
    ```

    ## After changing its source

    Its `dist/` is gitignored and the runtime imports the compiled output, so edits to `src/`
    do not reach the running daemon until you rebuild and restart it.

=== "📚 Full"

    --8<-- "_tiers/integrations/llm-cli-proxy.deep.md"
