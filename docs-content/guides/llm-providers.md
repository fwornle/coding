# LLM Providers

Which backends can serve the project's LLM work, what each costs, and how to add or
troubleshoot one.

=== "⚡ Quick (~3 min)"

    ## Four kinds of provider

    | Kind | Cost | Privacy | Notes |
    |------|------|---------|-------|
    | **Subscription** | none marginal | Uses your existing account | Preferred — flat rate |
    | **Cloud API** | per token | Data leaves the machine | Fallback |
    | **Local** | free | Data stays local | Speed varies with hardware |
    | **Mock** | free | n/a | Tests and single-stepping |

    Subscriptions are tried first, so most background work costs nothing per token.

    ## Provider means account

    Write `<provider>/<model>`, never a bare model name. A flat-rate subscription and a metered
    API key can serve the identical model and are completely different money.

    ## Where the configuration lives

    Two version-controlled YAMLs in the proxy repo — one deciding provider and model, one
    deciding what happens when that provider cannot. Both hot-reload on save.

    Edit them in the dashboard at **Token Usage → Settings**, or by hand.

    ## Why did this call go where it went

    ```bash
    curl -s 'localhost:12435/api/llm/routing/resolve?job=bg-observation-writer' | jq -r .summary
    ```

    ## Free local runs

    Point work at a local model runner and it costs nothing and leaves nothing. Expect a large
    latency difference — fine for a turn you are watching, usually wrong for high-volume
    background work.

=== "📚 Full"

    --8<-- "_tiers/guides/llm-providers.deep.md"
