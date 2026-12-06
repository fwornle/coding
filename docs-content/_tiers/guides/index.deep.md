Comprehensive reference guides with detailed explanations, complete configurations, and visual walkthroughs.

The [Core Systems](../core-systems/index.md) pages explain what each system *is*. These guides
are about *doing* something with them — adding an agent, chasing a failure, changing a
provider — and so carry complete configurations and worked examples rather than overviews.

<div class="thumbnail-grid">

<a href="agent-integration/" class="thumbnail-card">
  <img src="../images/agent-integration-flow.png" alt="Agent Integration">
  <div class="card-content">
    <h3>Agent Integration</h3>
    <p>Add a new coding agent with a single config file — config reference, hooks, API contract</p>
  </div>
</a>

<a href="network-configuration/" class="thumbnail-card">
  <img src="../images/network-aware-agent-selection.png" alt="Network Configuration">
  <div class="card-content">
    <h3>Network Configuration</h3>
    <p>Corporate VPN and proxy detection, and how each agent's API traffic is routed on either network</p>
  </div>
</a>

<a href="status-line/" class="thumbnail-card">
  <img src="../images/status-line-display.png" alt="Status Line">
  <div class="card-content">
    <h3>Status Line Guide</h3>
    <p>Complete emoji reference and configuration</p>
  </div>
</a>

<a href="health-dashboard/" class="thumbnail-card">
  <img src="../images/health-monitor.png" alt="Health Dashboard">
  <div class="card-content">
    <h3>Health Dashboard</h3>
    <p>6-layer protection architecture, 9-class system design, and UKB workflow monitoring</p>
  </div>
</a>

<a href="llm-providers/" class="thumbnail-card">
  <img src="../images/llm-mode-control.png" alt="LLM Providers">
  <div class="card-content">
    <h3>LLM Providers</h3>
    <p>Cloud and local providers for semantic analysis — mock/local/public modes, fallback, per-agent overrides</p>
  </div>
</a>

<a href="constraint-testing/" class="thumbnail-card">
  <img src="../images/constraint-testing-architecture.png" alt="Constraint Testing">
  <div class="card-content">
    <h3>Constraint Testing</h3>
    <p>18 constraints with detection status, automated testing framework, and hook configuration</p>
  </div>
</a>

<a href="../ci/" class="thumbnail-card">
  <img src="../images/ci-workflows.png" alt="Continuous Integration">
  <div class="card-content">
    <h3>Continuous Integration</h3>
    <p>Four GitHub Actions workflows — what each one proves, and how to read a red run</p>
  </div>
</a>

<a href="vkb-visualization/" class="thumbnail-card">
  <img src="../images/vkb-cli-architecture.png" alt="VKB Visualization">
  <div class="card-content">
    <h3>VKB Visualization</h3>
    <p>Interactive knowledge graph exploration, CLI commands, and HTTP API endpoints</p>
  </div>
</a>

<a href="knowledge-workflows/" class="thumbnail-card">
  <img src="../images/ukb-architecture.png" alt="Knowledge Workflows">
  <div class="card-content">
    <h3>Knowledge Workflows</h3>
    <p>14-agent UKB system, continuous learning, and SmartOrchestrator coordination</p>
  </div>
</a>

</div>

## When to Use These Guides

| Guide | Use When... |
|-------|-------------|
| **[Composing What Runs](features.md)** | Deciding which of the twelve features to run — presets, dependencies, and what a pared-down install costs you |
| **[Agent Integration](agent-integration.md)** | Adding a new AI coding assistant to the system — the config contract, hooks and API |
| **[Network Configuration](network-configuration.md)** | Working behind a corporate proxy or VPN, or an agent's API traffic is being routed unexpectedly |
| **[Status Line](status-line.md)** | Decoding the tmux status bar — every indicator, and how to configure it |
| **[Health Dashboard](health-dashboard.md)** | A service is unhealthy, or you want to understand the supervision architecture |
| **[LLM Providers](llm-providers.md)** | Adding, switching, or troubleshooting a cloud or local LLM provider |
| **[Constraint Testing](constraint-testing.md)** | Adding new constraints, debugging detection, testing enforcement, or one is firing when it should not |
| **[VKB Visualization](vkb-visualization.md)** | Exploring knowledge graphs or integrating VKB programmatically |
| **[Knowledge Workflows](knowledge-workflows.md)** | Understanding how knowledge is captured, processed, and stored |
| **[Continuous Integration](../ci/README.md)** | A CI run went red, or you need to know what a green one actually proves |
| **[Skills System](skills-system.md)** | Writing a skill, or working out why one did not trigger |

## Two that pay off early

**Status Line.** It is on screen the entire time you work, and it reports health, cost and
logging state continuously. Learning to read it turns most "is something broken?" questions
into a glance.

**Health Dashboard.** When something *is* broken, this is where the answer is. It also
explains the layered supervision model, which is what makes an unresponsive-but-alive process
detectable at all.

## Quick Links

- [Getting Started](../getting-started/index.md) - Initial setup and configuration
- [Core Systems](../core-systems/index.md) - Overview of LSL, UKB/VKB, Constraints
- [Architecture](../architecture/index.md) - System architecture and data flow
- [Troubleshooting](../reference/troubleshooting.md) - Common issues and solutions
