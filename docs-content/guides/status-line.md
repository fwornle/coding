# Status Line

The tmux bar is on screen the whole time you work. Learning to read it turns most "is
something broken?" questions into a glance.

=== "⚡ Quick (~3 min)"

    ## What a badge is telling you

    **The emoji is the label; the dot is the state.** The leading emoji says what the badge is
    about and never changes; the tinted `●` after it says how that thing is doing.

    <span class="statusline">[🏥<span class="sl-green">●</span>] [AX<span class="sl-green">●</span><span class="sl-under">C</span><span class="sl-green">●</span>] [🔒72%<span class="sl-amber">●</span>7] [📚<span class="sl-green">●</span>] [N:OPEN P:AUTO] [🧠<span class="sl-green">●</span>] <span class="gauge gauge-ok">███░░░░░  47%</span> [📋8-9] 08:20</span>

    | Segment | Means |
    |---------|-------|
    | `[🏥●]` | Overall system health |
    | `[AX●C●]` | Active sessions per project — your pane's project is underlined |
    | `[🔒72%●7]` | Constraint compliance; `●N` in amber appears when there are violations |
    | `[📚●]` | Knowledge pipeline freshness |
    | `[N:OPEN P:AUTO]` | Where this machine is, and how it gets out — one bracket, because you read them together |
    | `[🧠●]` | Proxy semantic readiness |
    | `███░░░░░ 47%` | How full **this pane's** conversation context is |
    | `[📋8-9]` | Session logging time window |
    | `[⬆ 8.0.2]` | A newer release of `coding` is out — shown only then |

    Each badge belongs to a feature, and a feature you have switched off contributes no badge
    at all — see [Composing What Runs](features.md).

    ## A tinted bar means the agent is in the box

    The bar's own background says where the agent runs:

    | Bar background | The agent runs |
    |----------------|----------------|
    | **Dark blue** | in the [agent box](../core-systems/agent-box.md) (`coding --box`, or the box is your default) |
    | **Dark green** | in the strict box (`--strict-box`): the host's web UIs are hidden too |
    | **Your terminal's normal background** | on the host (`--no-box`) |

    Set `CODING_BOX_STATUS_STYLE` or `CODING_BOX_STRICT_STATUS_STYLE` to any tmux style to
    pick a different tint.

    ## The badges are clickable

    Clicking a badge opens the thing it describes. Health, constraints, observations and
    sessions open their dashboard page — reusing the browser tab you already have open — and a
    project bubble opens **that** project's repository page (not the underlined one). The
    network badge, `[🧠●]` and the gauge open a **popup** over your pane, dismissed with any key,
    that answers the question the badge raises: where your traffic goes, why the semantic badge
    is the colour it is, and the context in tokens rather than a percentage.

    The clock is deliberately inert. Every action but one is read-only — a stray click cannot
    restart, toggle or write anything. The exception is `[⬆ x.y.z]`, which exists to install the
    release it names; its popup shows `coding update` running.

    ## Absences, zeros and colours

    `[LSL●]` appears only when session logging for **this pane** is unhealthy — no badge means it
    is fine. `[L:n]` and `[D:n]` (local executions, prompt downgrades) are hidden at zero.

    The context gauge has no brackets and no emoji — a tinted background separates it — and it
    describes the agent in *this* pane, not the system. A pane that has just started shows its
    **zero position**, an empty trough at `0%`, until the agent first reports; a gauge that is
    absent altogether means the agent has no readable context store at all.

    Red is reserved. Knowledge-pipeline staleness *fades* through a green ramp rather than going
    red, so "getting old" and "actually broken" never look the same.

=== "📚 Full"

    --8<-- "_tiers/guides/status-line.deep.md"
