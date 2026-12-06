# Prompt Caching, End to End

Why cache-write is zero for some agents, why the cache-read band sits on a floor and then
jumps — and why neither is a bug.

=== "⚡ Quick (~3 min)"

    ## The one-sentence model

    Caching never stores your *text*. It stores the **provider's computation over a stable
    prefix** of the prompt, so the next request beginning with the same prefix skips
    re-computing it. Everything else follows from that.

    ## Why there is a prefix at all

    An LLM API is **stateless**. Every turn re-sends the whole conversation — system
    instructions, tool definitions, all prior messages, then the new input. The front of that
    barely changes between turns; history only grows at the end. That unchanging front is the
    only thing that can be cached.

    A prefix runs from the very start. The first token that differs ends the reusable span — so
    changing something in the middle makes everything after it fresh again.

    ## Why agents differ

    Your prompt reaches a provider over one of two API formats, and **the two have different
    caching capabilities**. Which one is used depends on the provider your work routed to, not on
    anything you chose.

    That is the whole explanation for cache-write being 0 on one agent and not another.

    ## When reading totals

    `total_tokens` counts fresh input plus output. **Cache reads and writes are additive**, in
    their own columns. For a cache-heavy foreground session the raw total can understate real
    consumption by more than two orders of magnitude — always add the cache columns back.

=== "📚 Full"

    --8<-- "_tiers/measurement/prompt-caching.deep.md"
