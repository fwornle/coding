# glass

Token measurement and context-window insight for coding agents — GitHub Copilot CLI,
OpenCode, pi and Claude Code. Put `glass` in front of the agent you already use; glass
records every model call and shows where your tokens go.

**New to glass?** [See the overview](overview.md): what it can do for you,
how it works, and your first measured run. [Connectivity](connectivity.md) shows every
path a call takes to the model and how each failure is recovered. Both decks are also the
buttons in the header.

[Watch it explained in 2:15](video.md){ .md-button }

=== "⚡ Quick (~3 min)"

    ## What glass gives you

    - **Token measurement** — every model call's input, output and cache tokens, per agent,
      per session, per model, with no change to how you work.
    - **Model mix** — which models each agent used, which account answered, and which calls
      were the agent's loop or a side call (a title, a summary) on a small model.
    - **Context-window analysis** — what filled the window on each turn (system prompt,
      tools, history, your input) and how much the provider served from its prompt cache.
    - **A status line** — context gauge and session tokens live in your terminal.
    - **Run comparisons** — the same task with two agents or models, side by side.
    - **Offload, opt-in** — easy calls answered by a model server you name, switched in the UI;
      anything it cannot answer goes to your own provider as before.

    ```sh
    glass claude          # or: glass copilot · glass opencode · glass pi
    glass ui              # open the dashboards
    ```

    ![Token Usage overview](images/ui-token-usage-overview.png)

    Everything stays on your machine. **Next:** [install glass](getting-started.md).

=== "📚 Deep Dive (full)"

    --8<-- "_tiers/index.deep.md"
