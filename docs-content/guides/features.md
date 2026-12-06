# Composing What Runs

`coding` is twelve features, not one system. Some people want the whole stack; some want the
LLM proxy and nothing else; some cannot run Docker at all. Rather than forking the install,
you choose a tier and switch parts on or off.

=== "⚡ Quick (~3 min)"

    ## The features

    | id | what it is | Docker |
    |----|------------|--------|
    | `lsl` | Verbatim session transcripts, per repo in `<repo>/.coding/history/` | no |
    | `lsl-redirect` | Route tools-infrastructure turns into the tools repo (developer only) | no |
    | `observations` | The observation → digest → insight pipeline | no |
    | `knowledge` | Semantic analysis, UKB workflows, the knowledge graph, VKB | **yes** |
    | `codegraph` | The graphify code knowledge graph and its MCP endpoint | **yes** |
    | `constraints` | Guardrail rules checked before every tool call | **yes** |
    | `llm-proxy` | Provider routing, fallback and token accounting | no |
    | `performance` | Per-task measurement, experiments, the kgbench benchmark | no |
    | `teams` | Share learning with a team | no |
    | `cluster` | The on-prem GPU cluster tab | no |
    | `health` | Health coordinator, auto-healing, the monitoring dashboard | no |
    | `statusline` | The tmux / agent status line | no |

    Two settings sit beside them: `run` (where agents run — `auto`, `box`, `strict-box`, `host`)
    and `agents` (which agents `coding` offers). A feature whose dependency is off is switched
    off too; a dependency is never switched on for you.

    ## Install tiers

    The installer always asks (an unattended run takes `harness`) and writes the choice to
    `~/.coding/features.yaml`. Each tier includes the one before:

    | tier | adds | Docker |
    |------|------|--------|
    | `harness` (default) | launcher, `statusline`, `health`, `llm-proxy` | **no** |
    | `learning` | `lsl`, `observations`, `knowledge`, `teams` | yes |
    | `learning-perf` | `performance` | yes |
    | `everything` | `constraints`, `codegraph`, `cluster` | yes |

    ## Change it from the terminal

    ```bash
    coding-features                    # what is on, and why
    coding-features set knowledge off  # one feature
    coding-features profile learning   # a tier or profile
    coding-features explain knowledge  # why is this off?
    ```

    A feature switched on after install is set up by `coding-features repair`.

    ## Or from the dashboard

    **Health → Features** ([localhost:3032/features](http://localhost:3032/features)) edits the
    same settings and shows when each change takes effect. Nothing happens until
    **Save & apply**.

    ![The Features editor](../images/features-editor.png)

=== "📚 Full"

    --8<-- "_tiers/guides/features.deep.md"
