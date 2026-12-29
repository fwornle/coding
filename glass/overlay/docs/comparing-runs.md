# Comparing Runs (A/B)

Run the same task on two models — a base model and a fine-tuned one, say — or with two
agents, and compare what each cost, how fast it answered and whether it got the job done.

=== "⚡ Quick (~3 min)"

    ## Two models, one agent: `glass ab`

    ```sh
    glass ab run --agent pi \
      --variant base=local-llama/Qwen/Qwen3.5-4B \
      --variant tuned=my-server/my-lora-adapter \
      --prompt "Fix the failing test in cart.py" \
      --check "python -m pytest -q" --repeats 3
    ```

    `--agent` is `pi`, `opencode`, `claude` or `copilot`. Each variant is the model as that
    agent names it: `label=provider/model` for pi (its `models.json`) and opencode (its
    config), just `label=model` for claude and copilot:

    ```sh
    glass ab run --agent copilot \
      --variant sonnet=claude-sonnet-5.5 --variant haiku=claude-haiku-5.5 \
      --prompt "Fix the failing test in cart.py" --check "python -m pytest -q" --repeats 3
    ```

    A variant can be any model the agent can already use with your setup. For a model you
    serve yourself (a local llama-server, Ollama, a LoRA fine-tune), the agent decides
    whether glass sees the calls:

    | Agent | How it reaches your server | Measured |
    |---|---|---|
    | pi, opencode | a provider with a plain-HTTP base URL (pi: `models.json`; opencode: its global or project config); glass relays it | every call |
    | claude | `ANTHROPIC_BASE_URL` set to an Anthropic-compatible server (Ollama ≥ 0.14, for example) before `glass ab` starts; glass forwards there | every call |
    | copilot | a BYOK provider on plain HTTP, set with `COPILOT_PROVIDER_BASE_URL`; glass relays it | every call (a model saved in copilot's `providers.json` instead is not relayed: its trials count as **unmeasured**) |

    Claude Code's first request is over 10,000 tokens: give the server a context
    window large enough for it (Ollama: `OLLAMA_CONTEXT_LENGTH`), or the prompt is cut.

    glass runs every variant once per round, in a random order, each
    trial in a fresh copy of the repository (your uncommitted changes included), then runs
    `--check` in that copy: exit code 0 is a pass. At the end it prints the comparison:

    ```text
                            base                         tuned
    pass rate (--check)     60 % (3/5)                   100 % (5/5)
    wall time mean ± sd     1212 ms ± 49 ms              910 ms ± 117 ms
    call latency p50 / p95  368 ms / 399 ms              382 ms / 404 ms
    TTFT p50                165 ms (15 streamed)         180 ms (10 streamed)
    tokens out / trial      420                          280
    …
    ```

    `glass ui` → **A/B** shows where the run is while it runs: trials done of planned and
    the time left at the pace so far, the running trial's step (copy → switch model →
    agent → check) with its model calls so far, a bar per trial with each step to scale,
    and — from what was measured — where the time goes and what would shorten it. Below,
    the same table, every trial linked to its session. `glass ab report latest --csv`
    gives one row per trial for a spreadsheet.

    The pass rate is only as good as your `--check`. glass grades nothing itself; the
    check can run tests, or call a model that grades the answer against a reference.

    ## When the answer exists somewhere

    An agent with tools reads whatever it can reach, and a leaked answer is a correct
    answer: the pass rate cannot tell it from a model that knows. When the answer
    exists somewhere — an answer key, a questions file with golden answers, the
    training data — name it:

    ```sh
    glass ab run --agent pi --variant base=local-llama/qwen --variant tuned=local-llama/qwen \
      --prompt "How does the polyline comparer match points? Write ANSWER.md." \
      --check "grep -q EgoLinesComparer ANSWER.md" \
      --exclude "configs/qa_*.yaml" --leak-file ~/Downloads/qa_answers.yaml --leak-term EgoLinesComparer \
      --confine
    ```

    | Option | What it does |
    |---|---|
    | `--exclude <glob>` | removes matching paths from every trial's copy |
    | `--leak-file <file>`, `--leak-term <text>` | what must not reach the model. The copies get no git history, a copy that still contains it refuses the run, and every model call of every trial is scanned: a trial whose model was **sent** it is **contaminated** and stays out of the pass rate |
    | `--confine` | also runs the agent in a file-system sandbox (macOS, Linux with bubblewrap): it sees its copy, its own installation and login, and nothing else of the machine |
    | `--box` | runs the agent in a container instead — coding's agent box, the same on macOS, Windows and Linux: its copy, a fresh home with its login only, and a network whose only way out is glass. Needs Docker or Podman and the box image (`coding box build`). Each trial gets 2 CPUs, 4g and 4096 processes (`CODING_BOX_CPUS`/`_MEMORY`/`_PIDS`), recorded with the experiment |
    | `--box-allow <host>` | with `--box`, one more host the agent may connect to. By default: the model hosts glass measures, the agent's login hosts and the HTTPS providers in its config |
    | `--check-on-host` | with `--box`, runs the `--check` on your machine. By default it runs in a box too, because the agent may have changed what it starts; that box has no network, and the image has Node, npm, git, make and Python 3, but not pytest |

    ![Each trial's agent runs in a box holding its copy and its login; your machine — the answer key, your home, other repositories, session history — stays outside; the only way out is a gate to glass, which scans every model call.](images/glass-ab-isolation.png)

    The scan watches what the model receives, not what it writes: a model that knows the
    answer, writes it and reads its file back is not contaminated. It works the same for
    every agent and on every platform, because every call passes through glass: it is
    what makes the pass rate trustworthy. `--confine` adds prevention where the platform
    has a sandbox; where it has none (Windows, containers without user namespaces) the
    agent runs unconfined, with a warning, and the scan still holds. `--box` is the
    sandbox that runs everywhere Docker does.
    [The deep dive](#keeping-the-answer-out) has the details.

    ## One server, two weights: `--before-trial`

    A base model and its LoRA fine-tune can share one llama-server: load the adapter
    switched off, and let a hook put the server on each trial's weights first.

    ```sh
    llama-server -m base.gguf --lora tuned.gguf --lora-init-without-apply \
      --slot-save-path ./slots --cache-ram 0 --port 8080

    glass ab run --agent pi \
      --variant base=local-llama/qwen --variant tuned=local-llama/qwen \
      --before-trial "node lora-scale.mjs" \
      --prompt "Fix the failing test in cart.py" --check "python -m pytest -q" --repeats 3
    ```

    The hook runs before every trial, in the trial's copy, with `GLASS_AB_VARIANT` (the
    label), `GLASS_AB_TRIAL`, `GLASS_AB_MODEL` and `GLASS_AB_EXPERIMENT` set. Here it sets
    the adapter's scale (`POST /lora-adapters`, 1 for `tuned`, 0 for `base`) **and erases
    every slot's prompt cache** (`POST /slots/<id>?action=erase`): a request without its
    own `lora` field takes the global scale but keeps the slot's cached tokens, which were
    computed under the other weights. A hook that exits non-zero fails its trial — no
    agent, no check. [The deep dive](#one-server-two-weights) has the script.

    ## Two agents, by hand

    ```sh
    P="Read cart.js and cart.test.js, run 'node cart.test.js', and suggest one improvement."
    glass claude -p "$P"
    glass opencode run --model github-copilot/claude-haiku-5.5 "$P"
    ```

    Then `glass ui` → **Sessions**: both runs side by side — calls, tokens, model — and
    **Context** on each row for the window and cache comparison.

    ![Four agents, one task](images/ui-sessions-one-task.png)

=== "📚 Deep Dive (full)"

    --8<-- "_tiers/comparing-runs.deep.md"
