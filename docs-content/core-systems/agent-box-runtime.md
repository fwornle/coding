# Engine, Logs & Measured Runs

What the [agent box](agent-box.md) runs on, and how its sessions are logged and measured.

=== "⚡ Quick (~3 min)"

    ## What you need to know

    | Question | Answer |
    |---|---|
    | **Which engine?** | Docker if it answers, else Podman. `CODING_CONTAINER_ENGINE` picks one |
    | **On native Linux?** | Prefer rootless Podman: root in the box is then not root on the host |
    | **How much may it use?** | 75% of the engine's memory, 4096 processes. `CODING_BOX_MEMORY`, `CODING_BOX_CPUS` and `CODING_BOX_PIDS` change that |
    | **Are boxed sessions logged?** | Yes, for all four agents. The Observations tab marks them **▣ box** or **▣ strict** |
    | **Can I measure in the box?** | Yes: `glass ab run --box` gives each trial its own box, without your history |

=== "📚 Full"

    --8<-- "_tiers/core-systems/agent-box-runtime.deep.md"
