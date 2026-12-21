# LLM Routing

Every LLM call made anywhere in coding goes through the proxy on `:12435`, and two YAML files
decide where it lands.

=== "⚡ Quick (~3 min)"

    ## Two files decide everything

    Your conversation with a coding agent, and every background cognitive service, reaches the
    llm-proxy on `:12435`. The proxy routes from **two version-controlled YAMLs** in the
    `rapid-llm-proxy` repo. Nothing else routes — no hardcoded chains, no policy hidden in
    startup scripts.

    | File | Answers |
    |------|---------|
    | `config/llm-routing.yaml` | Which **provider** and **model** serves a given piece of work |
    | `config/llm-fallback.yaml` | What happens when that provider **can't** |

    Both hot-reload on save. No restart.

    ## Always write provider/model

    A provider id names the **account that gets billed**, not the company that owns the model.
    `claude-code-max` (flat-rate Max subscription) and `anthropic-api` (metered key) both serve
    Claude models and are emphatically different money. So never write a bare model name:

    ```
    claude-code-max/claude-opus-5     personal Max subscription
    gh-copilot/claude-sonnet-5        corporate Copilot contract
    groq/openai/gpt-oss-120b          Groq API key
    ```

    The same form is used in the proxy logs, in `token_usage.provider`, and on the dashboard.

    ## Demoted, or the standard model

    pi, opencode and copilot start on `proxy-auto`, which leaves the choice to the proxy. Each
    such turn is either **demoted** to the local cluster or answered by ONE **standard model**
    (`proxy_auto.standard_model`, default `claude-opus-5.5`; per machine under **Token Usage →
    Settings → Offload**). A model you pick in the agent answers as picked and is never demoted.

    **Token Usage → Routing** opens with one line per agent — demoted, standard, picked — and
    the reason calls stayed off the cluster most often, then every call with its verdict and
    one plain reason. glass's Routing page shows the same view.

    ## Why did this call go there?

    Ask the proxy. It replays the decision the request path makes:

    ```bash
    curl -s 'localhost:12435/api/llm/routing/resolve?job=bg-observation-writer' | jq -r .summary
    # bg-observation-writer (step 2) -> gh-copilot/claude-haiku-4.5 > claude-code-max/claude-haiku-4.5 > …
    ```

    Add `&tools=true` to apply the capability gate, or `&network=corporate` to evaluate the
    other network without moving the laptop.

    An agent stuck on `Copilot API error (413)` sent more than Copilot's **5 MiB** per
    request, usually many screenshots read back. The proxy drops the oldest images first to
    stay under it; **Full → Request size limits** explains how.

    ## Change it safely

    **Token Usage → Settings** on the [dashboard](http://localhost:3032/token-usage), or edit
    the YAML by hand. Saves are validated before they are written, and a config that will not
    parse aborts proxy startup rather than being half-applied.

    ## Where to go next

    **Full** explains how a route and a model are actually chosen, when work is offloaded to a
    local model, and what happens when a provider fails — including the measurements behind
    each default.

=== "📚 Full"

    --8<-- "_tiers/architecture/llm-routing.deep.md"
