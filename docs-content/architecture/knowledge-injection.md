# Knowledge Context Injection

Every prompt you type is answered with the project's accumulated knowledge already in
context — retrieved, ranked and budgeted, without you asking for it.

=== "⚡ Quick (~3 min)"

    ## What it does

    When you send a prompt, the system searches everything it has learned — observations,
    digests, insights and knowledge-graph entities — and injects the most relevant pieces as
    invisible context before the agent answers. All four agents get it, through their own native
    hook mechanisms.

    | Agent | When knowledge arrives |
    |-------|------------------------|
    | Claude | Every prompt |
    | Copilot | Session start, **plus** every turn |
    | OpenCode, Pi | Session start |

    ## The budget

    Claude asks for up to 3,000 tokens per prompt; the session-start adapters ask for 1,000.
    The first 300 are reserved for working memory (project structure, current milestone, known
    blockers) and the rest goes to retrieved material — enough for about three complete
    insights.

    ## It never blocks you

    Every adapter is **fail-open**: a 4.5-second HTTP timeout and a 5-second absolute ceiling, and
    any error exits cleanly with no output. If retrieval is down, you get an ordinary
    conversation rather than a hung prompt.

    ## Checking what was injected

    The dashboard's **Performance → context explainer** shows, per turn, what was selected, what
    was dropped and at which stage. That funnel is the thing to look at when the answer is "why
    did it not know that?"

    ## Trusted, cited, and askable

    Every entity carries a **trust score** (authority, freshness, verification, confirmations);
    ranking scales by it and nothing below 0.35 is injected. Every injected item ends with a
    `cite: kb://<kb>/<type>/<id>` line plus its source, which `kb get` resolves. For more than
    the injection gave, `kb search` / `kb retrieve` ask both KBs directly; the same tools are
    an opt-in MCP server (`CODING_KB_MCP=1`). **📚 Full** has the details.

=== "📚 Full"

    --8<-- "_tiers/architecture/knowledge-injection.deep.md"
