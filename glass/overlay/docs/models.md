# Models & Accounts

Which models your agents used, which account answered each call, and which calls were the
agent's own loop rather than side requests.

=== "⚡ Quick (~2 min)"

    ## What the agents chose, who answered

    Open `glass ui` → **Models**. One row per agent, model, account and kind for the chosen
    time window (24 h, 7 days, 30 days, all), with sessions, calls and tokens:

    ![Model mix over 24 hours on a machine that also runs coding: coding's background services by name, next to Claude Code's main calls to the Claude subscription](images/ui-models.png)

    | Column | Meaning |
    |---|---|
    | Kind | **main** — the agent's loop (the call carried tool definitions); **side** — a call without tools: a session title, a summary, an intent check; **subagent** — a Claude Code sub-agent |
    | Answered by | The account that served the call (GitHub Copilot, Anthropic, OpenAI, or the account an LLM proxy names); **Nothing answered** when a router tried every account in its fallback chain and each one failed |
    | Via | The host the call went to — the agent's own API host, or a proxy it is configured to use |

    The page counts the same accounts as Token Usage. An account switched off there is left
    out here too, and the **Accounts** button beside the time window says so (`Accounts · 1
    hidden`). Click it to change which accounts count; the choice applies to every view.

    A model that spent no tokens in the window, because every call to it failed (a retired
    model id, say), leaves the flow and the table. The note under the table counts those
    calls and names the model.

    The headline says how many calls were side calls and what share of the tokens they
    took. Above, OpenCode asked a small model for a session title in both of its sessions.

    With coding installed, its kgbench benchmark runs agents too. Those calls are filed
    under `kgbench-<agent>` (for example `kgbench-opencode`) with the background services,
    one session per benchmark cell, so they are not counted as sessions of yours.

    ## The same calls as flow

    Above the table, **Flow** draws the window's calls from the agent, to the model it
    chose, to the account that answered. Edge thickness is tokens; dashed edges are side
    calls. Hover a node to isolate its paths.

    ![Models flow over 30 days: claude, copilot, pi, opencode and coding's background services, to models grouped by vendor (Anthropic and OpenAI folded), to the Claude subscription and GitHub Copilot; the offload endpoint, not set up, is a dashed node](images/ui-models-flow.png)

    By default there is no decision in the middle: every edge is a choice the agent made,
    and glass forwarded the call to the host the agent addressed. With
    [offload](offload.md) on, your endpoint is an account too — its calls in green — and a
    click on its node opens the switch.

    For **one session**, open **Sessions** and select its row: the same columns appear in a
    Models card above the session's timeline, with its calls one by one.

    ![Models card of an OpenCode session: two models answered by GitHub Copilot, and one side call answered by the offload endpoint](images/ui-session-models.png)

    Unless [offload](offload.md) is on, every model on this card is one the agent chose, and
    every call went to the agent's own provider. **Next:** what filled the main calls —
    [Context Window](context-window.md).

=== "📚 Deep Dive (full)"

    --8<-- "_tiers/models.deep.md"
