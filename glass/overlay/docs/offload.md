# Offload Easy Calls

Let an OpenAI-compatible endpoint of your own answer the easy calls of your agents —
opt-in, off by default, switched in the UI at any time.

=== "⚡ Quick (~3 min)"

    ## What it does

    By default glass only measures: every call goes, unchanged, to the provider your agent
    chose. With offload on, **easy chat calls** of the agents you pick — session titles,
    summaries, one-line questions — are answered by an endpoint you name instead: a model
    server on this machine, or one on your network.

    Whenever that endpoint is unreachable, busy, too slow or fails before it answers, the
    call goes to the agent's own provider **exactly as before**, with the agent's own login.
    Your GitHub, OpenAI or Anthropic credentials never reach the endpoint.

    The **Routing** tab says how that went: who served each call, how often a call fell back
    and why (endpoint down, busy, too slow, or an error — named the way coding's fallback chain
    names them), and how much of the prompt came from cache.

    ## Switch it on

    1. `glass ui` → the **Offload** pill top right (or Token Usage → **Settings**, or the dashed
       **Your endpoint — not set up** node in **Models → Flow**).
    2. Enter the endpoint's **URL** (e.g. `http://host:8000/v1`) and, if it needs one, its
       **API key**. A bare `http://host:8000` means `http://host:8000/v1`. **Test** checks it
       and lists its models; it also asks the endpoint's `/health`, so a gateway that lists
       models while its model server is down fails the test. When it fails, it shows the
       endpoint's own message — *backend unavailable* is a server that is down, not a wrong
       address.
    3. Pick a model for the **small** band (and more bands if you want) from the list the
       endpoint gave. Next to each band, **thinking** switches the model's reasoning on or
       off for that band. A reasoning model such as qwen3.8-27b thinks first by default. With
       thinking off it answers a short prompt in ~0.2 s, so for small calls untick it.
       If the endpoint also serves a model that reads images, pick it as the **Image model**:
       a turn that carries images (a screenshot, a picture) then goes to it instead of staying
       with the agent's provider. It usually has a smaller context, so give it its own
       **max input tokens**, and **max images** per request.
    4. Tick the **agents** — opencode, pi, copilot — and **Offload easy calls**. **Save**.

    ![The offload settings](images/ui-offload-dialog.png)

    The dialog edits `~/.config/llm-offload/offload.json` — this machine's offload settings,
    the same file coding's LLM Routing dialog edits on its **Offload** tab, so where both are
    installed they always agree. A hand edit of that file works the same way.
    It applies to the next call: no restart, no relaunch of the agent. Switch it off the same
    way, or from the endpoint's node in **Models → Flow**:

    ![Models flow with the endpoint as an account: opencode's easy calls go to m-small and are answered by Team Box (green); the endpoint's card, open, holds the switch](images/ui-models-flow-offload.png)

    While it is on for a session's agent, the status line counts **`[L:n]`** — calls your
    endpoint answered — and **`[D:n]`** — calls the classifier judged easier than their model
    (when you turn that on). Both are hidden at 0.

    **Next:** what moves and what does not, and the limits — open the deep dive.

=== "📚 Deep Dive (full)"

    --8<-- "_tiers/offload.deep.md"
