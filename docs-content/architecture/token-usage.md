# Token Usage Dashboard

Where the tokens went: per process, per model, per account, over any window you choose.

=== "⚡ Quick (~3 min)"

    ## Open it

    [localhost:3032/token-usage](http://localhost:3032/token-usage). Every LLM call that goes
    through the proxy is logged with its provider, model, calling process, token counts, latency
    and a prompt preview.

    ## The tabs

    | Tab | Answers |
    |-----|---------|
    | **Overview** | Who is consuming — a treemap by process, plus donuts by provider and model |
    | **Evolution** | How consumption changes over time, stacked by process, model, provider or in/out |
    | **Cost** | What the month costs per account, in € or $ |
    | **Trials** | Whether a cheaper model would do for a background process, judged on its real calls |
    | **Classes** | What kind of job each of your turns was (fix, build, explain, …) and what each kind costs |
    | **Recent Calls** | The last 50 calls, individually |
    | **Routing** | Which band and provider each process is routed to |

    A time-window dropdown (1h through All time) drives every number on the page at once.

    ## Read totals with the cache columns added back

    `total_tokens` counts fresh input plus output. Cache reads and writes are **additive** and
    live in their own columns, so the raw total can understate real consumption by orders of
    magnitude on a cache-heavy session. The dashboard's own helper adds them back — do the same
    in any query you write.

    ## One quick query

    ```bash
    sqlite3 "$(bin/coding-data-home --var)"/llm-proxy/token-usage.db \
      "SELECT process, SUM(total_tokens) AS total FROM token_usage \
       GROUP BY process ORDER BY total DESC LIMIT 10"
    ```

=== "📚 Full"

    --8<-- "_tiers/architecture/token-usage.deep.md"
